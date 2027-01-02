// Offline radio-clock diagnostic. Read the captured scene and blocks, never apply a patch.
// node scripts/replay-clock-macro.mjs <snapshot> [--pack] with EDA_PI_HOME set to the model installation.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {getNeuralModelRegistry, shutdownNeuralModels} from '../dist/ml/modelRegistry.js';
import {physicalInputs, initialAssignments, planPhysical} from '../dist/pcb/block-first/physicalPlan.js';
import {digest} from '../dist/pcb/block-first/routingMetrics.js';
import {buildOrderedMacroInputs, runMacroFloorplanAdvisorDetailed} from '../dist/pcb/macroFloorplanAdvisor.js';
import {packNonRectModuleBlocksWithMacroPrior} from '../dist/pcb/blockMacroPacker.js';
import {emptyBoard} from './whole-board-input.mjs';
import {resolveDefaultRoutingLayers} from '../dist/pcb/scene.js';

assert(process.argv[2], 'Pass the radio-clock snapshot directory');
const root = path.resolve(process.argv[2]);
const read = f => JSON.parse(fs.readFileSync(f, 'utf8'));
const captured = read(path.join(root, 'scene.json'));
const scene = emptyBoard(captured);
const layers = resolveDefaultRoutingLayers(captured);
const dir = path.join(root, '.eda-agent', 'pcb-blocks');
const blocks = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => read(path.join(dir, f)));
assert.equal(scene.parts.length, 207);
assert.equal(blocks.length, 6);
const input = physicalInputs(root, undefined, scene.parts);
const {brief, constraints} = input;
const assignments = initialAssignments(brief, blocks.map(b => ({id:b.blockId, refs:b.refs})));
const plan = planPhysical({...input, assignments, layers});
const conflicts = plan.coverage.decoupling_conflicts;
const openings = plan.describe().orders.map(({id,opening}) => ({id,...opening}));
const opts = {brief, constraints, assemblySides:constraints.assembly_sides, lockedRefs:[]};
const moduleMap = Object.fromEntries(blocks.flatMap(b => b.refs.map(r => [r,b.blockId])));
const edgePreferences = Object.fromEntries(blocks.filter(b => b.edgePreference).map(b => [b.blockId,b.edgePreference]));
const registry = getNeuralModelRegistry();
function prepare(board, source = brief) {
  const config = {brief:source, moduleMap, edgePreferences, assemblySides:opts.assemblySides, lockedRefs:[]};
  const built = buildOrderedMacroInputs(board, config);
  assert(built, 'No macro inputs');
  const index = new Map(built.meta.refs.map((r,i) => [r,i]));
  assert.equal(index.size, built.meta.V, 'Non-unique component references');
  return {...built, board, config, index};
}
const original = prepare(scene);
const reverse = prepare({...scene, parts:[...scene.parts].reverse()});
const removed = prepare(scene, {...brief, decoupling_and_peripherals:
  brief.decoupling_and_peripherals.filter(p => p.ref !== 'C34')});
const rows = ['q_pred', 'pose_logits', 'halo_log_pred'];
const bytes = t => Buffer.from(t.data.buffer, t.data.byteOffset, t.data.byteLength);
const hash = t => createHash('sha256').update(bytes(t)).digest('hex');
async function predict(fixture) {
  const result = await registry.inferModel('macro', fixture.tensors);
  assert(result.ok, result.error);
  const hashes = Object.fromEntries(rows.map(n => [n,hash(result.outputs[n])]));
  return {fixture, result, hashes};
}
// Keep all outputs attached to their original reference while changing the refiner's row order.
function align({fixture, result}, target) {
  const outputs = {};
  for (const name of rows) {
    const t = result.outputs[name], data = t.data.slice();
    const width = data.length / fixture.meta.V;
    assert(Number.isInteger(width) && target.meta.V === fixture.meta.V);
    for (const [ref, i] of target.index) {
      const j = fixture.index.get(ref);
      assert(j !== undefined, 'Missing reference '+ref);
      data.set(t.data.subarray(j*width,(j+1)*width), i*width);
    }
    outputs[name] = {...t, data};
  }
  return {...result, outputs};
}
async function refine(target, prediction, refinerSteps) {
  let used = false;
  const replay = {isModelAvailable:async () => true, inferModel:async id => {
    assert.equal(id, 'macro');
    used = true;
    return align(prediction, target);
  }};
  const outcome = await runMacroFloorplanAdvisorDetailed(target.board, {...target.config, registry:replay, refinerSteps});
  assert(used && outcome.ok, outcome.reason);
  const parts = outcome.advice.componentPredictions;
  assert.deepEqual(parts.map(p => p.ref), target.meta.refs);
  return new Map(parts.map(p => [p.ref, p]));
}
function delta(a, b) {
  const mm = [...a].map(([r,p]) => Math.hypot(p.xMm-b.get(r).xMm,p.yMm-b.get(r).yMm));
  return {over_1mm:mm.filter(d => d>1).length, max_mm:+Math.max(...mm).toFixed(6)};
}
try {
  const {refs, decoupSprings, diagMm} = original.meta;
  const links = decoupSprings.map(s => [refs[s.capIdx], refs[s.icIdx]]);
  const stated = links.filter(([cap,ic]) => brief.decoupling_and_peripherals.some(p =>
    p.ref === cap && p.target_ic === ic && p.verified && p.role === 'decoupling'));
  const a = await predict(original), repeat = await predict(original), third = await predict(original);
  const b = await predict(reverse), noC34 = await predict(removed);
  const q = a.result.outputs.q_pred.data, q2 = align(b,original).outputs.q_pred.data;
  const raw = refs.map((_,i) => diagMm*Math.hypot(q[2*i]-q2[2*i], q[2*i+1]-q2[2*i+1]));
  const runs = [];
  for (const steps of [0,1,15]) {
    const base = await refine(original,a,steps);
    runs.push({steps,
      frozen_output_reorder:delta(base, await refine(reverse,a,steps)),
      fixed_order_swap_output:delta(base, await refine(original,b,steps)),
      reorder_and_infer:delta(base, await refine(reverse,b,steps)),
      remove_C34_label:delta(base, await refine(removed,noC34,steps))});
  }
  const report = {snapshot:digest([scene,blocks,brief,constraints]), parts:refs.length, conflicts, openings,
    provider:a.result.providerUsed, output_hashes:a.hashes,
    repeated_exactly:[repeat,third].every(x => rows.every(n => x.hashes[n] === a.hashes[n])),
    remove_C34_exact:rows.every(n => noC34.hashes[n] === a.hashes[n]),
    springs:links.length, stated_pairs:stated.length, C34:links.filter(([c]) => c === 'C34').length,
    C35:links.filter(([c]) => c === 'C35').length, max_raw_shift_mm:Math.max(...raw), runs};
  if (process.argv.includes('--pack')) {
    report.packs = [];
    for (const [label,board,useMacroPrior] of [['off',scene,false],['auto',scene,true],['reverse',reverse.board,true]]) {
      const p = await packNonRectModuleBlocksWithMacroPrior(board,blocks,{...opts,useMacroPrior},{layers});
      report.packs.push({label,ok:p.ok,layout:digest(p.placedBlocks.map(b => b.partsWorld)),...p.macroPrior});
    }
  }
  console.log(JSON.stringify(report,null,2));
} finally {
  await shutdownNeuralModels({force:true});
}
