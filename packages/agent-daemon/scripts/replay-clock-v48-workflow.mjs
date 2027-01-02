// Offline radio-clock study. No editor connection, live writes or persistent checkpoints.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clockInput } from './whole-board-input.mjs';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';
import { packNonRectModuleBlocksWithMacroPrior as pack } from '../dist/pcb/blockMacroPacker.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { applyPatchToSceneInMemory as apply } from '../dist/pcb/localDifftest.js';
import { appendCopper, routeJoint } from '../dist/pcb/block-first/jointEscape.js';
import { checkPackConnectivity } from '../dist/pcb/block-first/packConnectivity.js';
import { digest } from '../dist/pcb/block-first/routingMetrics.js';
import { discoverCrossBlockPowerRails, runPowerReturnTrial } from '../dist/pcb/block-first/powerReturnTrial.js';
import { controlConfig, createControl, nextTrial, decide, failedTrial, controlReceipt } from '../dist/pcb/block-first/sandboxController.js';

const [root, style = 'macro_prior', prior = ''] = process.argv.slice(2);
assert(root && ['macro_prior', 'compact_flow'].includes(style), 'Expected snapshot directory, optional style and comma-separated prior signal names');
const cfg = clockInput(path.resolve(root));
const { clear: scene, expected, layers, brief, constraints } = cfg;
const dir = path.join(root, '.eda-agent', 'pcb-blocks');
const blocks = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
  .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
const owner = new Map(blocks.flatMap(b => b.refs.map(r => [r, b.blockId])));
const owners = n => [...new Set(expected.get(n).map(pin => {
  const id = owner.get(pin.slice(0, pin.lastIndexOf('.')));
  assert(id, 'Unassigned ' + pin);
  return id;
}))].sort();
const nets = cfg.nets.filter(n => owners(n).length > 1).sort();
assert.equal(nets.length, 50);
const learned = [...new Set(prior.split(',').filter(Boolean))].sort();
assert(learned.every(n => nets.includes(n)), 'Priority signals must belong to this comparison');
const budget = { signal: 19500, power: 10500, repair: 7000, local: 44000 };
const options = { edgeClearanceMm: 2 };
const groups = names => names.map(net => ({ net, pins: expected.get(net) }));

// Hypothetical repeated failures exercise the actual scheduler, without claiming solver results.
function schedule(cause) {
  const config = controlConfig({}, { nets, layers }, options, [], blocks.map(b => b.blockId), { scene, blocks });
  let c = createControl('clock-simulation', config);
  const ctx = { board: scene.board, boardOutlineKind: scene.boardOutlineKind, outlineMissing: scene.outlineMissing };
  for (;;) {
    const plan = nextTrial(c, ctx);
    if (!plan) break;
    c = decide(c, plan, {
      ...failedTrial('repeat', cause), blocker_candidates: ['C9'],
      reshape_target: { blockId: 'T3-decoder', mode: 'wider_street' },
    });
  }
  return { cause, limit: config.limit, budget_ms: config.joint.budget_ms,
    actions: c.history.map(t => t.plan.kind), next: controlReceipt(c, false, ctx).next };
}

async function study(workspaceDir) {
  const p = await pack(scene, blocks, { ...options, brief, constraints, assemblySides: constraints.assembly_sides,
    style, legalizeOnly: false });
  assert(p.ok && p.macroPrior.styleChosen === style, 'Expected requested feasible placement');
  const placed = p.placedBlocks;
  const world = apply(scene, p.patch);
  const context = { placed, brief, constraints, layers, workspaceDir };
  const { rails } = discoverCrossBlockPowerRails({ ...context, scene: world });
  const requested = [...nets, ...rails.keys()];
  const rows = [];
  const report = {
    snapshot: cfg.summary.snapshot, style, layout: digest(placed.map(b => b.partsWorld)),
    board_kind: scene.boardOutlineKind, parts: scene.parts.length, blocks: blocks.length, layers,
    empty_board_open: cfg.summary.non_ground, signal_nets: nets.length,
    rails: [...rails].map(([net, r]) => ({ net, pads: expected.get(net).length, anchors: r.anchorPins })),
    budget_ms: budget, schedule_simulations: ['geometry', 'power_blocked'].map(schedule), rows,
  };

  const signal = (s, targets = nets, budget_ms = budget.signal, priority = []) =>
    routeJoint({ ...context, scene: s, nets: targets, budget_ms, expected, contour: true,
      ...(priority.length ? { first_nets: Object.fromEntries(placed.map(b => [b.blockId, priority])) } : {}) });
  const power = s => runPowerReturnTrial({ ...context, scene: s, budgetMs: budget.power });

  // Always remeasure the merged patch against the original unmasked terminals.
  function inspect(name, pr, sig, extra) {
    let patch = appendCopper(appendCopper(p.patch, pr.powerCopper), sig.extras);
    if (extra) patch = appendCopper(patch, extra.extras);
    const localVerified = (extra?.report.verified ?? []).filter(g => !requested.includes(g.net));
    const required = [...groups(requested), ...localVerified];
    const { report: full, candidate } = checkPackConnectivity({ scene, patch, placed, required, rules: { constraints } });
    const promised = [...sig.report.verified, ...pr.verifiedPowerGroups, ...(extra?.report.verified ?? [])];
    const audit = checkPackConnectivity({ scene, patch, placed, required: promised, rules: { constraints } });
    const valid = validatePcbPatchOffline(scene, patch, { minClearanceMm: .15 });
    const byBlock = {};
    for (const [net, count] of candidate.after.open) {
      const key = owners(net).join('+');
      const b = byBlock[key] ??= { signal: 0, other: 0 };
      b[cfg.nets.includes(net) ? 'signal' : 'other'] += count;
    }
    const { addTrackSegments: segments, addVias: vias, totalOps: ops } = valid.summary;
    const row = {
      name, patch: digest(patch), board_open: full.after,
      signal_whole: nets.filter(n => !full.failed_nets.includes(n)).length,
      rail_whole: [...rails.keys()].filter(n => !full.failed_nets.includes(n)),
      rail_anchors: pr.summary.power.rails_verified, power_timeout: pr.summary.power.timed_out,
      plane_probe: pr.summary.gnd_return.status, power_errors: pr.summary.hard_errors,
      failed_nets: full.failed_nets, requested_connections: full.required_connections,
      retained_connections: full.retained_connections, signal_ms: sig.report.search_budget?.elapsed_ms,
      power_ms: pr.summary.elapsed_ms, segments, vias, ops, by_block_open: byBlock,
      shorts: full.shorts, sealed: full.sealed, protected_hits: full.protected_hits,
      errors: [...valid.errors, ...audit.errors, ...pr.summary.hard_errors],
      ...(extra ? { extra: { requested: extra.report.requested.length, verified: extra.report.verified.length,
        unverified: extra.report.unverified.length, elapsed_ms: extra.report.search_budget?.elapsed_ms } } : {}),
    };
    rows.push(row);
    return { state: candidate.after, row };
  }

  const sig = await signal(world);
  inspect('signal_then_power', await power(apply(world, sig.extras)), sig);
  const pr = await power(world);
  const powered = apply(world, pr.powerCopper);
  const ordinary = await signal(powered);
  let chosen = ordinary;
  let current = inspect('power_then_signal', pr, ordinary);
  const failed = current.row.failed_nets.filter(n => nets.includes(n));
  if (failed.length && !current.row.errors.length) {
    report.priority = failed;
    const patchOnly = await signal(current.state.scene, failed, budget.repair);
    inspect('append_failed_nets', pr, ordinary, patchOnly);
    const retry = await signal(powered, nets, budget.signal, failed);
    const reordered = inspect('restart_signals_with_priority', pr, retry);
    if (!reordered.row.errors.length && reordered.row.board_open < current.row.board_open) {
      chosen = retry;
      current = reordered;
    }
  }

  // Prior observations are an independent replay, never mixed into the current failure list.
  if (learned.length) {
    report.prior_priority = learned;
    const replay = await signal(powered, nets, budget.signal, learned);
    const previous = inspect('restart_signals_with_prior', pr, replay);
    if (!previous.row.errors.length && (current.row.errors.length || previous.row.board_open < current.row.board_open)) {
      chosen = replay;
      current = previous;
    }
  }

  // Never treat a cumulative patch beyond the editor transaction limit as one valid write.
  // Check both proposed stages in order, then audit the final graph against all promised pads.
  if (!current.row.errors.length && !current.row.failed_nets.length) {
    const remaining = [...current.state.open.keys()].filter(n => cfg.nets.includes(n) && owners(n).length === 1).sort();
    if (remaining.length) {
      const s = current.state.scene;
      const local = await signal(s, remaining, budget.local);
      const next = inspect('local_cumulative_diagnostic_only', pr, chosen, local);
      const v = validatePcbPatchOffline(s, local.extras, { minClearanceMm: .15 });
      const { report: check, errors, candidate } = checkPackConnectivity({ scene: s, patch: local.extras,
        placed, required: [...groups(requested), ...local.report.verified], rules: { constraints } });
      report.sequential_preview = {
        first: current.row.name, second_ops: v.summary.totalOps,
        valid_second_patch: v.ok, errors: [...v.errors, ...errors], board_open: check.after,
        promised: check.required_connections, retained: check.retained_connections,
        reopened: candidate.reopened, shorts: check.shorts, sealed: check.sealed, protected_hits: check.protected_hits,
        unverified: local.report.unverified, elapsed_ms: local.report.search_budget?.elapsed_ms,
      };
      assert.equal(check.after, next.row.board_open);
      assert.equal(next.row.ops, current.row.ops + v.summary.totalOps);
    }
  }
  return report;
}

const parent = path.resolve(os.tmpdir());
const tmp = fs.mkdtempSync(path.join(parent, 'clock-v48-study-'));
try {
  for (const name of ['pcb-brief.yaml', 'pcb-constraints.yaml', 'modules', 'pcb-blocks']) {
    fs.cpSync(path.join(root, '.eda-agent', name), path.join(tmp, '.eda-agent', name), { recursive: true });
  }
  console.log(JSON.stringify(await study(tmp), null, 2));
} finally {
  await shutdownNeuralModels({ force: true });
  if (path.dirname(tmp) === parent && path.basename(tmp).startsWith('clock-v48-study-'))
    fs.rmSync(tmp, { recursive: true, force: true });
}
