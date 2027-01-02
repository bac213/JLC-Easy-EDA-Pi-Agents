// Research replay for the 230 x 160 mm radio clock. Input files are read as data only.
// Run after building agent-daemon and eda-core. See docs/PCB-QIMENG-TRIALS.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parse } from 'yaml';
import { transformBlockVariant } from '../dist/pcb/moduleBlock.js';
import { transformBodyToPose } from '../dist/pcb/regionRework.js';
import { findEdaCoreBinary } from '../dist/pcb/rust-bridge/worker.js';
import { applyPatchToSceneInMemory } from '../dist/pcb/localDifftest.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { boundaryPairs, inversePlacement, rowOrder } from './pcb-inverse-placement.mjs';
import { matchTerminals, screenPlacement, selectTrial, translateGroup, trial } from './pcb-layout-trials.mjs';

const { values } = parseArgs({ options: {
  project: { type: 'string' }, session: { type: 'string' }, pins: { type: 'string' },
  stage: { type: 'string', default: 'stg_mycc7ies_90b3bf' },
  suite: { type: 'string', default: 'screen' },
  batch: { type: 'string', default: 'open' },
  window: { type: 'string', default: '0' },
} });
const suites = ['screen', 'ablation', 'bus', 'control', 'decoder', 'repeat', 'feedback', 'refine', 'check76', 'split', 'inverse', 'replay', 'trees', 'topology','capacity','escape'];
const suite = values.suite;
assert(values.project && values.session && values.pins && suites.includes(suite),
  'Expected --project <workspace> --session <session.jsonl> --pins <offload.yaml> [--suite ' + suites.join('|') + ']');
const ws = path.join(values.project, '.eda-agent');
const readYaml = file => parse(fs.readFileSync(file, 'utf8'));
const lines = fs.readFileSync(values.session, 'utf8').trim().split('\n');
const receipts = lines.map(line => JSON.parse(line).message)
  .filter(m => m?.role === 'toolResult' && m.toolName === 'eda_pcb_block_pack')
  .map(m => m.details);
const d = receipts.find(r => r?.staged_id === values.stage && r.ok && r.validation_ok);
assert(d?.placed_blocks.length === 6, 'Cannot find this validated six-block layout');
const boardBounds = { minXNm: 0, minYNm: -160e6, maxXNm: 230e6, maxYNm: 0 };
const blocks = d.placed_blocks.map(entry => {
  assert(/^[A-Za-z0-9_-]+$/.test(entry.block_id));
  const block = JSON.parse(fs.readFileSync(path.join(ws, 'pcb-blocks', entry.block_id + '.json'), 'utf8'));
  const variant = block.variants.find(v => v.variantId === entry.variant_id);
  assert(variant, 'Missing variant of ' + entry.block_id);
  const placed = transformBlockVariant(block, variant, ...entry.origin_mm, entry.rotation_deg);
  for (const key of ['minX', 'minY', 'maxX', 'maxY']) {
    assert(Math.abs(placed.aabb[key] - entry.aabb_mm[key]) < 0.002, 'Archive AABB mismatch');
  }
  return placed;
});
const decoder = blocks.find(b => b.blockId === 'T3-decoder');
const raw = readYaml(values.pins).analysis.partsOnNetVcc;
assert.equal(raw.length, 71);
const nm = mm => Math.round(mm * 1e6);
const box = r => ({ minXNm: nm(r.minX), minYNm: nm(r.minY), maxXNm: nm(r.maxX), maxYNm: nm(r.maxY) });
const partMap = new Map(raw.map(p => [p.id, p]));
const parts = blocks.flatMap(block => block.partsWorld.map(pos => {
  const source = partMap.get(pos.id);
  const rect = block.collisionRects.find(r => r.kind === 'part' && r.ref === pos.ref);
  assert(rect, 'Missing body for ' + pos.ref);
  const bounds = box(rect);
  const base = {
    id: pos.id, ref: pos.ref, layer: pos.layer, rotation: pos.rotationDeg,
    xNm: nm(pos.xMm), yNm: nm(pos.yMm), bounds, frame: bounds,
    fixed: !!source?.locked, addIntoBom: true, pins: [], holes: [],
  };
  if (!source) return base;
  assert(source.ref === pos.ref && !source.holes.length, 'Part or hole mismatch for ' + pos.ref);
  // Reuse the engine's actual rotation/mirror semantics, not an origin approximation.
  const original = {
    ...base, bounds: box(source.boundsMm), frame: box(source.boundsMm),
    xNm: nm(source.xMm), yNm: nm(source.yMm), layer: source.layer, rotation: source.rotationDeg,
    pins: source.pins.map(pin => ({
      id: pos.ref + '.' + pin.number, number: pin.number, net: pin.net, layer: pin.layer,
      xNm: nm(pin.xMm), yNm: nm(pin.yMm), bounds: box(pin.boundsMm),
    })),
  };
  return { ...base, pins: transformBodyToPose(original, pos).pins };
}));
assert.equal(new Set(parts.map(p => p.ref)).size, 207);
assert.equal(parts.filter(p => p.pins.length > 0).length, 71);
assert.equal(parts.flatMap(p => p.pins).length, 691);
const scene = {
  target: { project: 'clock-replay', pcb: 'offline', tab: 'offline' }, selected: [], board: boardBounds,
  boardAreaMm2: d.metrics.boardAreaMm2, parts, obstacles: [], tracks: [], vias: [], pours: [], silk: [],
  copperLayers: [1, 2, 15, 16].map(id => ({ id, name: String(id), signal: true })),
};
const circuits = fs.readdirSync(path.join(ws, 'modules')).sort()
  .map(id => readYaml(path.join(ws, 'modules', id, 'circuit.yaml')).nets);
const names = [...new Set(circuits.flatMap(n => Object.keys(n)))].filter(n => n.startsWith('DEC1_'));
const reference = Object.fromEntries(names.map(n => [n, circuits.flatMap(map => map[n] ?? [])]));
const { accepted, excluded } = matchTerminals(scene, reference, names);
const bus = accepted.filter(net => /^DEC1_[AB]\d+$/.test(net));
const controls = ['DEC1_CLK64', 'DEC1_FSTART_N', 'DEC1_SYM0', 'DEC1_SYM1'];
assert(accepted.length === 52 && bus.length === 26 && controls.every(n => accepted.includes(n)));
const peripherals = readYaml(path.join(ws, 'pcb-brief.yaml')).decoupling_and_peripherals;
const part = ref => scene.parts.find(p => p.ref === ref);
function group(i) {
  const ref = 'U' + i;
  const cap = peripherals.find(p => p.target_ic === ref && p.verified && p.role === 'decoupling');
  assert.equal(cap?.ref, 'C' + (18 + i));
  return [ref, cap.ref];
}

function reverseRow(first, last) {
  const axis2 = part('U' + first).xNm + part('U' + last).xNm;
  const moves = [];
  for (let i = first; i <= last; i++) {
    const dx = (axis2 - 2 * part('U' + i).xNm) / 1e6;
    if (dx !== 0) moves.push(...translateGroup(scene, group(i), dx, 0));
  }
  return moves;
}
const hypotheses = {
  baseline: [],
  turn: decoder.partsWorld.map(p => ({
    ref: p.ref, xMm: 2 * decoder.originXMm - p.xMm, yMm: 2 * decoder.originYMm - p.yMm,
    rotationDeg: (180 + p.rotationDeg) % 360,
  })),
  row3: reverseRow(9, 11), row5: reverseRow(7, 11), row6: reverseRow(6, 11),
};
// Refine the hypothesis to the two bus source chips. Sweep the open band
// below the buttons, keeping both bypass groups in their original poses.
for (const x of [76, 84, 92, 100, 104, 106]) {
  hypotheses['p' + x] = translateGroup(scene, [...group(10), ...group(11)],
    x - part('U10').xNm / 1e6, -70.95 - part('U10').yNm / 1e6);
}
const guard = {
  nets: bus, guards: ['DEC1_CLK64', 'DEC1_TICK', 'DEC1_FSTART', 'DEC1_FSTART_N'],
  frozen: ['U5', 'X1', 'U21', 'C21', 'C22', 'R28', 'R29'],
};
const screen = Object.fromEntries(Object.entries(hypotheses).map(([id, moves]) =>
  [id, screenPlacement(scene, moves, guard)]));
const digest = data => createHash('sha256').update(data).digest('hex').slice(0, 16);
const hash = () => digest(JSON.stringify({ scene, reference, hypotheses }));
const initial = hash();
const output = {
  suite, stage: values.stage, input: initial, worker: suite === 'screen' ? null : digest(fs.readFileSync(findEdaCoreBinary())),
  ...suite === 'screen' ? { accepted, excluded, screen, moves: hypotheses.p100 } : {},
  runs: [],
};
async function compare(ids, nets, options) {
  for (const id of ids) {
    // Only the ablation deliberately runs counterfactual controls failing
    // the port guard. Geometry errors are never bypassed.
    if (!screen[id].eligible && !(suite === 'ablation' && screen[id].hpwlMm)) continue;
    const result = await trial(scene, hypotheses[id], { nets, ...options });
    assert.equal(hash(), initial, 'The shared scene was modified');
    output.runs.push({ id, eligible: screen[id].eligible, ...options, nets: nets.length, ...result });
  }
}
const common = { layers: [1, 2, 16], guardExits: true, maskUnknown: true };
if (suite === 'ablation') {
  for (const guardExits of [false, true]) {
    await compare(['baseline', 'row3', 'row5', 'turn'], bus.filter(n => n.startsWith('DEC1_A')),
      { layers: [1, 2], maskUnknown: false, guardExits, timeoutMs: 8500 });
  }
}
if (suite === 'bus') await compare(Object.keys(hypotheses), bus, { ...common, timeoutMs: 13000 });
if (suite === 'control') await compare(['baseline', 'p92', 'p100'], [...bus, ...controls], { ...common, timeoutMs: 15000 });
if (suite === 'decoder') await compare(['baseline', 'p100'], accepted, { ...common, timeoutMs: 30000 });
// Fixed union of two exploratory decoder runs. Both alternatives receive the
// same scheduling hint. This is a follow-up experiment on the same data.
if (suite === 'feedback') {
  const priority = ['A0', 'FALL', 'GCLK5', 'GCLK7', 'POS4', 'SYM0', 'W0', 'W2', 'W3', 'W4']
    .map(s => 'DEC1_' + s);
  await compare(['baseline', 'p100'], accepted, { ...common, timeoutMs: 30000, priority });
}
if (suite === 'repeat') await compare(['p100', 'p92', 'baseline'], [...bus, ...controls], { ...common, timeoutMs: 15000 });
if (suite === 'check76') await compare(['p76'], [...bus, ...controls], { ...common, timeoutMs: 15000 });
if (suite === 'split') {
  const firstNets = accepted.filter(n => !bus.includes(n));
  await compare(['baseline', 'p100'], accepted, { ...common, timeoutMs: 30000, firstNets });
}
if (suite === 'refine') {
  // Shorter queue drawn from the residuals of the initial priority pass and
  // the baseline. Predeclare the same queue for both hypotheses.
  const priority = ['GCLK4', 'B0', 'POS6', 'A0'].map(s => 'DEC1_' + s);
  await compare(['baseline', 'p100'], accepted, { ...common, timeoutMs: 30000, priority });
}
async function wireFirst() {
  const refs = [...group(10), ...group(11)];
  const fixed = { ...scene, parts: parts.filter(p => !refs.includes(p.ref)) };
  const interfaces = accepted.filter(n => reference[n].some(id => refs.includes(id.split('.')[0])));
  const firstNets = accepted.filter(n => !interfaces.includes(n));
  assert.equal(firstNets.length, 25);
  let trunk;
  const started = Date.now();
  const branches = suite === 'trees' ? interfaces.filter(n => reference[n].filter(id =>
    !refs.includes(id.split('.')[0])).length >= 2) : [];
  const base = await trial(fixed, [], {
    ...common, nets:[...firstNets,...branches], timeoutMs:30000, firstNets:branches.length ? firstNets : undefined,
    onPass: receipt => { trunk = receipt; },
  });
  output.trunk = { firstNets, branches, ...base };
  if (base.status !== 'sample_pass') return;
  const trunkHash = () => digest(JSON.stringify(trunk.patch));
  output.trunk.hash = trunkHash();
  const spent = Date.now() - started;
  const input = applyPatchToSceneInMemory(scene, trunk.patch);
  const search = inversePlacement(input, { refs, nets: interfaces });
  output.search = { ...search, elapsedMs: Date.now() - started - spent };
  const proposals = { baseline: [], p100: hypotheses.p100 };
  search.choices.forEach((p, i) => { proposals['wave' + (i + 1)] = p.moves; });
  if (search.nearest && !search.choices.some(p => JSON.stringify(p.moves) === JSON.stringify(search.nearest.moves)))
    proposals.nearest = search.nearest.moves;
  output.screen = {};
  // The inverse experiment reuses identical copper even for the controls.
  // Charge its measured construction cost to every branch. The replay uses
  // the old 26 + 26 schedule from scratch on each proposed pose instead.
  const reuse = suite !== 'replay';
  const timeoutMs = 30000 - (reuse ? spent : 0);
  if (timeoutMs < 1800) { output.reason = 'insufficient_budget'; return; }
  for (const [id, moves] of Object.entries(proposals)) {
    const check = screenPlacement(scene, moves, guard);
    output.screen[id] = check;
    if (!check.eligible) continue;
    const options = { ...common, nets: accepted, timeoutMs,
      firstNets: reuse ? firstNets : accepted.filter(n => !bus.includes(n)) };
    let stage = 0;
    const result = await trial(scene, moves, options, async (s, opts) => {
      if (reuse && stage++ === 0) {
        assert.deepEqual(opts.nets, firstNets);
        return trunk;
      }
      return buildRoute3DPatchFromScene(s, opts);
    });
    assert.equal(hash(), initial);
    assert.equal(trunkHash(), output.trunk.hash);
    output.runs.push({ id, ...common, timeoutMs, prepaidMs: reuse ? spent : 0, nets: accepted.length, ...result });
  }
}
if (['inverse','replay','trees'].includes(suite)) {
  await wireFirst();
  output.selection = selectTrial(output.runs);
}
if (suite === 'topology') {
  const blockOf = new Map(blocks.flatMap(b => b.partsWorld.map(p => [p.ref,b.blockId])));
  output.pairs = boundaryPairs(circuits, blockOf, new Set(['VCC_5V','VCC_RTC','GND','RF1_VCC_MID'])).slice(0,10);
  // Freeze U10 at the earlier inverse result. The paired pose is the lowest
  // summed HPWL common legal center in the local 0.5 mm search. U11 and its
  // verified bypass cap rotate together. Net identities never change.
  function at(x, y, flip) {
    return [[10,124,-64,false],[11,x,y,flip]].flatMap(([i,u,v,original]) => {
      const [ref,cap] = group(i);
      if (original) return translateGroup(scene, [ref,cap], u-part(ref).xNm/1e6, v-part(ref).yNm/1e6);
      return [ref,cap].map(key => ({
        ref:key, xMm:u+(part(ref).xNm-part(key).xNm)/1e6, yMm:v+(part(ref).yNm-part(key).yNm)/1e6,
        rotationDeg:(part(key).rotation+180)%360,
      }));
    });
  }
  output.poses = {};
  const firstNets = accepted.filter(n=>!bus.includes(n));
  const options = { ...common,timeoutMs:30000,firstNets };
  for (const [id,moves] of Object.entries({ keep:at(145,-62,false), flip:at(145,-62,true), compact:at(137.5,-62,true) })) {
    const branch = applyPatchToSceneInMemory(scene,{moveParts:moves});
    const check = screenPlacement(scene,moves,guard);
    const rows = [['U10','U22'],['U11','U23'],['U11','U27']].map(([a,b])=>({a,b,order:rowOrder(branch,bus,a,b)}));
    output.poses[id] = { ...check,moves,rows };
    if (!check.eligible) continue;
    let breakout;
    const result = await trial(scene,moves,{ ...options,nets:accepted,onPass:({patch})=>{
      const categories = { A8_11:0, A12_13:0, A0_7:0, B:0, other:0 };
      for (const via of patch.addVias ?? []) {
        const key = /^DEC1_A(8|9|10|11)$/.test(via.net) ? 'A8_11' : /^DEC1_A1[23]$/.test(via.net)
          ? 'A12_13' : via.net.startsWith('DEC1_A') ? 'A0_7' : via.net.startsWith('DEC1_B') ? 'B' : 'other';
        categories[key]++;
      }
      breakout = categories;
    } });
    assert.equal(hash(), initial);
    output.runs.push({ id,...options,nets:accepted.length,...result,viaGroups:breakout });
  }
  output.selection = selectTrial(output.runs);
}
if (suite === 'capacity') {
  const { replayChannels } = await import('./replay-clock-channels.mjs');
  const { auditFaces } = await import('./pcb-channel-capacity.mjs');
  const right = blocks.find(b=>b.blockId==='T3b-decoder2');
  const display = blocks.find(b=>b.blockId==='T4-time-display');
  const declared=readYaml(path.join(ws,'pcb-brief.yaml')).modules;
  const outside=(id,peer,prefix)=>{
    const local = new Set(declared.find(m=>m.id===id).refs);
    const remote = new Set(declared.find(m=>m.id===peer).refs);
    return [...new Set(circuits.flatMap(m=>Object.keys(m)))].filter(n=>{
      if (!n.startsWith(prefix)) return false;
      const refs=circuits.flatMap(m=>m[n]??[]).map(pin=>pin.split('.')[0]);
      return refs.some(r=>local.has(r)) && refs.some(r=>remote.has(r));
    });
  };
  const decNets=outside(decoder.blockId,right.blockId,'DEC1_');
  const tmNets=outside(right.blockId,display.blockId,'TM_');
  output.facings = [auditFaces(decoder,right,decNets,'E','W'), auditFaces(right,display,tmNets,'N','S')];
  if (values.batch !== 'faces') {
    Object.assign(output, await replayChannels({
      scene,hypotheses,guard,accepted,bus,reference,batch:values.batch,
    }));
  }
  assert.equal(hash(),initial);
}
if (suite === 'escape') {
  const { replayEscape } = await import('./replay-clock-escape.mjs');
  const archived = blocks.map(b=>{
    const doc=JSON.parse(fs.readFileSync(path.join(ws,'pcb-blocks',b.blockId+'.json'),'utf8'));
    const v=doc.variants.find(t=>t.variantId===b.variantId);
    const {status='missing',routedConns,totalConns,gridMm,durationMs}=v.previewRoute??{};
    return {blockId:b.blockId,variant:b.variantId,pinned:d.placed_blocks.find(e=>e.block_id===b.blockId).pinned,
      status,routedConns,totalConns,gridMm,durationMs,
      tracks:b.localTracksWorld.length,vias:b.localViasWorld.length};
  });
  Object.assign(output, {archived,archivePatch:d.patch_summary}, await replayEscape({
    scene,blocks,circuits,hypotheses,accepted,bus,guard,batch:values.batch,project:values.project,window:Number(values.window),
    brief:readYaml(path.join(ws,'pcb-brief.yaml')),
    locked:readYaml(path.join(ws,'pcb-constraints.yaml')).locked_refs,
  }));
  assert.equal(hash(),initial);
}
console.log(JSON.stringify(output, null, 2));
