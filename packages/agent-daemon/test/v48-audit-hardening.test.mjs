import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { PcbBriefSchema } from '@eda-pi/protocol';

import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';
import { EdaStallDetector } from '../../agent-assets/extensions/eda-tools/advisor/register.ts';
import {
  confirmLanding,
  hasLandingChecks,
  observeLanding,
  prepareLanding,
  reconcileLanding,
  requireLandingResolved,
} from '../dist/pcb/block-first/landingMonitor.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { applyPcbBoardOutline } from '../dist/pcb/layout/captureAndOutline.js';
import { inheritCopper } from '../dist/pcb/block-first/copperBudget.js';
import { routeJoint } from '../dist/pcb/block-first/jointEscape.js';
import { planPorts } from '../dist/pcb/block-first/jointPorts.js';
import { joinReports, jointPoseOptions } from '../dist/pcb/block-first/jointCheckpoint.js';
import { physicalInputs, planPhysical } from '../dist/pcb/block-first/physicalPlan.js';
import { mergePromises, readPhysical, writePhysical } from '../dist/pcb/block-first/physicalState.js';
import { channelDemand } from '../dist/pcb/block-first/channelDemand.js';
import { powerChannels } from '../dist/pcb/block-first/powerChannels.js';
import {
  controlConfig,
  costSamples,
  createControl,
  decide,
  failedTrial,
  nextTrial,
} from '../dist/pcb/block-first/sandboxController.js';
import { rankEvidence } from '../dist/pcb/block-first/macroCompetition.js';
import { routingReceipt } from '../dist/pcb/block-first/routingController.js';
import { boardProgress, measureRouting, routingStamp } from '../dist/pcb/block-first/routingMetrics.js';
import { runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import { auditIcStreetDensity, synthesizeIcBusBankBlock } from '../dist/pcb/blockSynthesizer.js';
import { buildOrderedMacroInputs } from '../dist/pcb/macroFloorplanAdvisor.js';
import { maskedMacroRetry } from '../dist/ml/modelRegistry.js';

const tmpDirs = [];
function makeTmp(prefix = 'pcb-v48-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const nm = (mm) => Math.round(mm * 1e6);
const xy = (x, y) => ({ xNm: nm(x), yNm: nm(y) });
const box = (x1, y1, x2, y2) => ({ minXNm: nm(x1), minYNm: nm(y1), maxXNm: nm(x2), maxYNm: nm(y2) });

function makePin(ref, number, net, x, y, opts = {}) {
  const hw = opts.hw ?? 0.3;
  const hh = opts.hh ?? 0.3;
  return {
    id: `${ref}.${number}`,
    number: String(number),
    net,
    layer: opts.layer ?? 1,
    ...xy(x, y),
    bounds: box(x - hw, y - hh, x + hw, y + hh),
  };
}

function makePart(ref, x, y, pins, opts = {}) {
  const hw = opts.hw ?? 1.0;
  const hh = opts.hh ?? 1.0;
  return {
    id: opts.id ?? ref,
    ref,
    name: opts.name ?? ref,
    layer: opts.layer ?? 1,
    rotation: opts.rotation ?? 0,
    fixed: Boolean(opts.fixed),
    addIntoBom: opts.addIntoBom ?? true,
    ...xy(x, y),
    bounds: box(x - hw, y - hh, x + hw, y + hh),
    frame: box(x - hw, y - hh, x + hw, y + hh),
    pins,
    holes: opts.holes ?? [],
  };
}

function makeScene(parts, opts = {}) {
  const w = opts.w ?? 60;
  const h = opts.h ?? 40;
  return {
    target: { project: 'proj-v48', pcb: 'pcb-v48', tab: 't1' },
    selected: [],
    silk: [],
    pours: [],
    vias: opts.vias ?? [],
    tracks: opts.tracks ?? [],
    obstacles: opts.obstacles ?? [],
    board: box(0, 0, w, h),
    boardAreaMm2: w * h,
    boardHoles: opts.boardHoles ?? [],
    boardPolygon: opts.boardPolygon,
    copperLayers: opts.copperLayers ?? [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    parts,
  };
}

describe('v48: Audit Hardening Regressions (P0 + P1)', () => {
  test('1. offload.ts preserves all eda_pcb_block_pack diagnostics, seams, physical_plan orders/terminal_review & block.delivery', () => {
    const packPayload = {
      ok: true,
      macro_prior: {
        used: true,
        selected: true,
        status: 'ok',
        styleChosen: 'macro_prior',
        decision: { mode: 'paired_joint', selected: 'macro_prior', eligible: true, reason: 'board_open', candidates: [{ style: 'macro_prior', eligible: true }] },
      },
      physical_plan: {
        phase: 'draft',
        plan_revision: 'rev1',
        eligible: true,
        coverage: {
          ok: false,
          missing: ['U9'],
          terminal_review: { unmatched: ['N1'], unaccounted_pcb: ['$8'], aliases: [] },
          decoupling_conflicts: [{ ref: 'C34', reason: 'capacitor_not_on_rail' }],
        },
        orders: [{ block_id: 'B1', refs: ['U1', 'U2'], opening: { need_mm: 2.4 } }],
        assignments: { B1: ['U1', 'U2'] },
      },
      diagnostics: {
        collisions: [{ a: 'B1', b: 'B2' }],
        board_violations: [{ block: 'B1', reason: 'edge' }],
        side_utilization: { top: 0.4, bottom: 0.1 },
        displacements: [{ blockId: 'B1', displacement_mm: 1.5 }],
        inherited_copper_dropped: [{ net: 'SIG1', reason: 'gap' }],
        auto_nudged_blocks: [{ blockId: 'B2', dxMm: 0.25 }],
        allocated_streets: [{ pair: ['B1', 'B2'], streetMm: 3.5 }],
        joint_escape: {
          status: 'partial',
          requested: ['A'],
          verified: [],
          unfinished: ['A'],
          unverified: [],
          seams: [{ blocks: ['B1', 'B2'], axis: 'x', line_mm: 20 }],
          sealed: [],
          rejected: [],
          windows: [],
          attempts: [],
        },
      },
    };
    const sum = buildOffloadedJsonSummary('eda_pcb_block_pack', packPayload, { path: 'x.yaml' });
    expect(sum.diagnostics.collisions_count).toBe(1);
    expect(sum.diagnostics.board_violations_count).toBe(1);
    expect(sum.diagnostics.side_utilization).toEqual({ top: 0.4, bottom: 0.1 });
    expect(sum.diagnostics.displacements_count).toBe(1);
    expect(sum.diagnostics.inherited_copper_dropped_count).toBe(1);
    expect(sum.diagnostics.auto_nudged_blocks).toHaveLength(1);
    expect(sum.diagnostics.allocated_streets).toHaveLength(1);
    expect(sum.diagnostics.joint_escape.seams_count).toBe(1);
    expect(sum.diagnostics.joint_escape.seams[0].line_mm).toBe(20);
    expect(sum.macro_prior_keys).toBeUndefined();
    expect(sum.physical_plan.coverage.terminal_review.unmatched).toEqual(['N1']);
    expect(sum.physical_plan.orders_count).toBe(1);

    const buildSum = buildOffloadedJsonSummary(
      'eda_pcb_block_build',
      {
        ok: true,
        block: {
          block_id: 'B1',
          ref_count: 4,
          delivery: { variant_id: 'v1', local_groups: [{ net: 'A' }], open_local: ['B'], unverified: [], exits: ['C'] },
        },
      },
      { path: 'b.yaml' },
    );
    expect(buildSum.block.delivery.open_local).toEqual(['B']);
    expect(buildSum.block.delivery.exits).toEqual(['C']);
  });

  test('2. advisor EdaStallDetector tracks eda_pcb_block_pack routing_control stalls and avoids literal undefined strategy', () => {
    const det = new EdaStallDetector();
    det.observeToolResult({
      toolName: 'eda_pcb_block_pack',
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          routing_global: { outcome: 'preview' },
          diagnostics: { routing_control: { stalled_rounds: 3 } },
        }),
      }],
    });
    expect(det.getPendingStallReason()).toContain('沙箱控制器连续 3 轮');

    det.reset();
    det.observeToolResult({
      toolName: 'eda_pcb_tool_run',
      input: { tool_id: 'route.rust_3d' },
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          routing_global: { outcome: 'applied', stalled_rounds: 3 },
        }),
      }],
    });
    expect(det.getPendingStallReason()).not.toContain('undefined');
  });

  test('3. landingMonitor tolerates ±12.7nm mil round-trip across .xxx5mm boundary, recovers corrupted JSON, and blocks undo & outline writes', async () => {
    const dir = makeTmp();
    const u1 = makePart('U1', 12.3455, 10, [makePin('U1', 1, 'A', 12.3455, 10)], { rotation: 90 });
    const u2 = makePart('U2', 24, 10, [makePin('U2', 1, 'A', 24, 10)]);
    const before = makeScene([u1, u2]);
    const trackExpected = { id: 't1', net: 'A', layer: 1, widthNm: 150_000, a: xy(12.3455, 10), b: xy(24, 10) };
    const expected = { ...before, tracks: [trackExpected] };

    // Simulate EasyEDA mil round-trip jitter (-8 nm crossing the 12.3455 mm -> 12345 µm boundary + 0.004° rotation jitter)
    const u1Jitter = makePart('U1', 12.345492, 10, [makePin('U1', 1, 'A', 12.345492, 10)], { rotation: 90.004 });
    const trackJitter = {
      id: 'new-id',
      net: 'A',
      layer: 1,
      widthNm: 150_000,
      a: { xNm: 12_345_492, yNm: 10_000_000 },
      b: xy(24, 10),
    };
    const actualJitter = { ...before, parts: [u1Jitter, u2], tracks: [trackJitter] };

    const pending = prepareLanding(dir, before, expected, 'rc_1', 'stg_1');
    const chk = await confirmLanding(dir, before, pending, 'cp_1', async () => actualJitter);
    expect(chk.status).toBe('matched');
    expect(hasLandingChecks(dir)).toBe(false);

    // Corrupted JSON record: requireLandingResolved fails closed, reconcileLanding clears with accept_observed_stamp
    prepareLanding(dir, before, expected, 'rc_2');
    const holdDir = path.join(dir, '.eda-agent', 'pcb-landing-check');
    const holdFile = path.join(holdDir, fs.readdirSync(holdDir)[0]);
    fs.writeFileSync(holdFile, '{ truncated json', 'utf8');
    expect(() => requireLandingResolved(dir, before)).toThrow(/损坏/);
    const holdRes = reconcileLanding(dir, before);
    expect(holdRes.status).toBe('hold');
    const cleared = reconcileLanding(dir, before, holdRes.actual.stamp);
    expect(cleared.status).toBe('acknowledged');
    expect(hasLandingChecks(dir)).toBe(false);

    // Active hold blocks both undoCheckpoint AND applyPcbBoardOutline!
    prepareLanding(dir, before, expected, 'rc_3');
    const cli = {
      async callCliCommand(cmd) {
        if (cmd === 'session.list') return [{ sessionId: 's1', title: 'PCB', headless: false, status: 'alive' }];
        return { scene: before, stamp: 's1' };
      },
    };
    const svc = createPcbPatchService(cli, (fn) => fn());
    const undoRes = await svc.undoCheckpoint({ workspaceDir: dir });
    expect(undoRes.ok).toBe(false);
    expect(undoRes.error).toMatch(/reconcile_landing|暂停/);
    await expect(
      applyPcbBoardOutline(cli, (fn) => fn(), { shape: 'rect', widthMm: 50, heightMm: 40, workspaceDir: dir }),
    ).rejects.toThrow(/reconcile_landing|暂停/);
  });

  test('4. copperBudget respects optional live-write maxTotalOps cap atomically per whole net', () => {
    const s = makeScene([]);
    const strip = (net, n, y) => ({
      net,
      layer: 1,
      widthMm: 0.15,
      pointsMm: Array.from({ length: n + 1 }, (_, i) => [2 + (40 * i) / n, y]),
    });
    const bs = [
      { blockId: 'L', partsWorld: [], localTracksWorld: [strip('A', 60, 5), strip('B', 60, 15)], localViasWorld: [] },
      { blockId: 'R', partsWorld: [], localTracksWorld: [strip('B', 20, 20)], localViasWorld: [] },
    ];
    const res = inheritCopper({ placedBlocks: bs, scene: s, boardBoundsNm: s.board, clearanceMm: 0.15 }, 4800, 100);
    expect(res.summary.totalTrackSegments).toBe(60);
    expect(res.summary.budget.deferred).toEqual(['B']);
    expect(res.placedBlocks.flatMap((b) => b.localTracksWorld.map((t) => t.net))).toEqual(['A']);
  });

  test('5. jointPorts avoids scene.tracks & enforces 0.30mm edge clearance; jointCheckpoint locks poses & evicts stale verified nets', () => {
    const u1 = makePart('U1', 5, 10, [makePin('U1', 1, 'BUS', 5, 10)]);
    const u2 = makePart('U2', 25, 10, [makePin('U2', 1, 'BUS', 25, 10)]);
    const s = makeScene([u1, u2], {
      tracks: [
        // Foreign track running straight down x=15 across the middle seam!
        { id: 'tr_block', net: 'FOREIGN', layer: 1, widthNm: 200_000, a: xy(15, 0), b: xy(15, 40) },
      ],
    });
    const placed = [
      { blockId: 'L', partsWorld: [{ ref: 'U1', id: 'U1', xMm: 5, yMm: 10, layer: 1, rotationDeg: 0 }] },
      { blockId: 'R', partsWorld: [{ ref: 'U2', id: 'U2', xMm: 25, yMm: 10, layer: 1, rotationDeg: 0 }] },
    ];
    const ports = planPorts({ scene: s, placed, nets: ['BUS'] });
    // Because x=15 is blocked from y=0..40 by FOREIGN track, all 3 windows at x=15 must be blocked!
    expect(ports.seams.length).toBe(0);
    expect(ports.unverified[0]?.reason).toBe('window_blocked');

    // jointPoseOptions keeps useMacroPrior=false & legalizeOnly=true even when control.options has useMacroPrior=true
    const cp = {
      epoch: 'e1',
      stamp: 'st1',
      control: { id: 'rc_1', semantic: 'sem1', options: { useMacroPrior: true, legalizeOnly: false, edgeClearanceMm: 2 } },
      poses: [{ blockId: 'L', variantId: 'v2', originXMm: 5, originYMm: 10, rotationDeg: 0 }],
      bundles: [],
      required: [],
      report: {
        status: 'verified', requested: ['A'], verified: [{ net: 'A', pins: ['U1.1', 'U2.1'] }],
        unfinished: [], unverified: [], attempts: [], sealed: [], rejected: [], windows: [], seams: [],
        layers: [1, 2], retained_connections: 1, added_segments: 1, added_vias: 0,
      },
    };
    const poseOpts = jointPoseOptions(cp);
    expect(poseOpts.useMacroPrior).toBe(false);
    expect(poseOpts.legalizeOnly).toBe(true);
    expect(poseOpts.edgeClearanceMm).toBe(2);

    // joinReports evicts stale prev.verified when next re-requests 'A' and fails it
    const joined = joinReports(cp.report, {
      ...cp.report,
      status: 'blocked',
      requested: ['A'],
      verified: [],
      unfinished: ['A'],
      retained_connections: 0,
      added_segments: 0,
    });
    expect(joined.verified).toHaveLength(0);
    expect(joined.unfinished).toEqual(['A']);
  });

  test('6. jointEscape preserves valid nets when one participant has 0 remaining ops & uses joint_escape localCopperSource', async () => {
    const u1 = makePart('U1', 5, 10, [makePin('U1', 1, 'GOOD', 5, 10)]);
    const u2 = makePart('U2', 20, 10, [makePin('U2', 1, 'GOOD', 20, 10)]);
    const u3 = makePart('U3', 35, 25, [makePin('U3', 1, 'BAD', 35, 25)]);
    const u4 = makePart('U4', 45, 25, [makePin('U4', 1, 'BAD', 45, 25)]);
    const s = makeScene([u1, u2, u3, u4]);
    const placed = [
      { blockId: 'B1', partsWorld: [{ ref: 'U1', id: 'U1', xMm: 5, yMm: 10, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
      { blockId: 'B2', partsWorld: [{ ref: 'U2', id: 'U2', xMm: 20, yMm: 10, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
      { blockId: 'B3', partsWorld: [
        { ref: 'U3', id: 'U3', xMm: 35, yMm: 25, layer: 1, rotationDeg: 0 },
        { ref: 'U4', id: 'U4', xMm: 45, yMm: 25, layer: 1, rotationDeg: 0 },
      ], localTracksWorld: [], localViasWorld: [] },
    ];
    const res = await routeJoint(
      { scene: s, placed, nets: ['GOOD', 'BAD'], budget_ms: 5000, via: { holeMm: 0.25, diameterMm: 0.45 } },
      async (localScene, opts) => {
        if (opts.nets.includes('BAD')) {
          return { patch: { addTracks: [], addVias: [] }, unresolved: [{ net: 'BAD', reason: 'NoPath' }] };
        }
        const pads = localScene.parts.flatMap((p) => p.pins.filter((k) => k.net === 'GOOD'));
        if (pads.length >= 2) {
          return {
            patch: {
              addTracks: [{
                net: 'GOOD',
                layer: 1,
                widthMm: 0.15,
                pointsMm: [[pads[0].xNm / 1e6, pads[0].yNm / 1e6], [pads[1].xNm / 1e6, pads[1].yNm / 1e6]],
              }],
              addVias: [],
            },
            unresolved: [],
          };
        }
        return { patch: { addTracks: [], addVias: [] }, unresolved: [] };
      },
    );
    expect(res.report.verified.map((g) => g.net)).toEqual(['GOOD']);
    expect(res.accepted.every((b) => b.localCopperSource === 'joint_escape')).toBe(true);
  });

  test('7. physicalPlan fallback ignores extra unassigned mounting holes without crashing; channelDemand isolates HV clearance; powerChannels rejects dotless pins', () => {
    const dir = makeTmp();
    fs.mkdirSync(path.join(dir, '.eda-agent'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.eda-agent', 'pcb-brief.yaml'),
      `project_name: test
modules:
  - id: M1
    name: M1
    refs: [U1, U2]
`,
      'utf8',
    );
    const parts = [
      makePart('U1', 5, 5, [makePin('U1', 1, 'SIG', 5, 5)]),
      makePart('U2', 15, 5, [makePin('U2', 1, 'SIG', 15, 5)]),
      makePart('H1', 2, 2, [makePin('H1', 1, 'GND', 2, 2)]), // Unassigned grounded mounting hole!
    ];
    const inputs = physicalInputs(dir, undefined, parts);
    const plan = planPhysical(inputs);
    expect(plan.coverage.extra).toEqual(['H1']);

    // mergePromises normalizes mixed-case pin names cleanly
    const merged = mergePromises(
      [{ net: 'SIG', pins: ['u1.1', 'U2.1'] }],
      [{ net: 'SIG', pins: ['U1.1', 'U3.1'] }],
    );
    expect(merged).toEqual([{ net: 'SIG', pins: ['U1.1', 'U2.1', 'U3.1'] }]);

    // Stale .lock file recovery in writePhysical
    const lockPath = path.join(dir, '.eda-agent', 'pcb-physical-plan.json.lock');
    fs.writeFileSync(lockPath, 'stale', 'utf8');
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(lockPath, old, old);
    const st0 = readPhysical(dir);
    expect(() => writePhysical(dir, st0, { revision: 'rev-recovered' })).not.toThrow();

    // channelDemand: 1 HV net (2.0mm clearance) must NOT inflate 10 normal signals by 20 mm
    const cd = channelDemand(
      { constraints: { net_rules: [{ net: 'HV_*', clearance_mm: 2.0, width_mm: 0.3 }] } },
      [1],
    );
    const open = cd.opening(['HV_1', 'S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9']);
    expect(open.need_mm).toBeLessThan(9.0);

    // powerChannels rejects dotless pin "U11" instead of slicing to "U1"
    expect(() =>
      powerChannels({
        owner: new Map([['U1', 'M1']]),
        groups: new Map([['SIG', ['U11']]]),
        rails: [],
        signals: ['SIG'],
        ground: [],
        sensitive: [],
        dims: { width_mm: 0.15, clearance_mm: 0.15, layers: [{ id: 1, reserved_mm: 0 }] },
      }),
    ).toThrow(/无归属/);
  });

  test('8. sandboxController persists inset_blocks & keeps starved 0ms timeouts; macroCompetition ranks board_open ahead of dropped; routingController keeps prior valid official DRC', () => {
    const cfg = controlConfig({ max_trials: 4 }, { nets: ['A', 'B'] }, {}, [], ['L', 'R']);
    let c = createControl('snap', cfg);
    // Trial 1 fails with single-style boundary error (no macro decision!)
    c = decide(c, nextTrial(c), { ...failedTrial('C32 距板边不足', 'geometry'), boundary: true });
    const t2 = nextTrial(c);
    expect(t2.kind).toBe('inset_blocks');
    expect(t2.options.edgeClearanceMm).toBe(2);
    // Trial 2 clears boundary but times out -> Trial 3 must STILL keep edgeClearanceMm: 2!
    c = decide(c, t2, { ...failedTrial('timeout', 'timeout'), timed_out: true, boundary: false, nets: ['B'] });
    const t3 = nextTrial(c);
    expect(t3.options.edgeClearanceMm).toBe(2);

    // Starved timeout attempt (elapsed_ms === 0) is kept in costSamples for 1.35x boost
    const samples = costSamples({
      attempts: [{ block: 'L', units: 20, elapsed_ms: 0, timeout: true, nets: ['A'], unresolved: ['A'] }],
    });
    expect(samples).toEqual([{ block: 'L', units: 20, elapsed_ms: 0, timeout: true }]);

    // macroCompetition ranks board_open ahead of dropped_copper
    const betterRoute = { style: 'macro_prior', hard_errors: 0, dropped: 1, board_open: 10, cost: 50 };
    const worseRoute = { style: 'compact_flow', hard_errors: 0, dropped: 0, board_open: 50, cost: 50 };
    expect(rankEvidence(betterRoute, worseRoute).winner.style).toBe('macro_prior');

    // routingController clears stale `official` on incomplete DRC read while preserving `best_official`
    const dir = makeTmp();
    const s = makeScene([makePart('U1', 5, 5, [makePin('U1', 1, 'A', 5, 5)]), makePart('U2', 15, 5, [makePin('U2', 1, 'A', 15, 5)])]);
    const validOfficial = {
      complete: true,
      unroutedCount: 1,
      byNet: { A: 1 },
      drcSummary: { complete: true, errorCount: 0, passed: true, byType: {} },
    };
    const r1 = routingReceipt({
      scene: s, workspaceDir: dir, tool: 'cli.drc_ratlines_read', outcome: 'snapshot',
      lockedRefs: () => [], blocks: () => [], official: validOfficial,
    });
    expect(r1.routing_global.official.non_gnd).toBe(1);
    expect(r1.routing_global.best_official.non_gnd).toBe(1);
    const r2 = routingReceipt({
      scene: s, workspaceDir: dir, tool: 'cli.drc_ratlines_read', outcome: 'snapshot',
      lockedRefs: () => [], blocks: () => [], official: { complete: false, drcSummary: { complete: false } },
    });
    expect(r2.routing_global.official).toBeNull();
    expect(r2.routing_global.best_official.non_gnd).toBe(1);

    // routingStamp is invariant to pin order; boardProgress ignores out-of-board DNP
    const pA = makePart('U1', 5, 5, [makePin('U1', 1, 'A', 5, 5), makePin('U1', 2, 'B', 6, 5)]);
    const pARev = makePart('U1', 5, 5, [makePin('U1', 2, 'B', 6, 5), makePin('U1', 1, 'A', 5, 5)]);
    expect(routingStamp(makeScene([pA]))).toBe(routingStamp(makeScene([pARev])));

    const dnpOffBoard = makePart('DNP1', -50, -50, [makePin('DNP1', 1, 'A', -50, -50)], { addIntoBom: false });
    const sDnp = makeScene([makePart('U1', 5, 5, [makePin('U1', 1, 'A', 5, 5)]), makePart('U2', 15, 5, [makePin('U2', 1, 'A', 15, 5)]), dnpOffBoard]);
    expect(boardProgress(measureRouting(sDnp)).non_gnd_required).toBe(1);
  });

  test('9. localDifftest catches D1 shorts from modifyVias and foreign pads enclosed inside addFills', () => {
    const u1 = makePart('U1', 10, 10, [makePin('U1', 1, 'SIG_A', 10, 10)]);
    const s = makeScene([u1], {
      vias: [{ id: 'v1', net: 'SIG_B', xNm: nm(11.0), yNm: nm(10), holeNm: nm(0.3), diameterNm: nm(0.5) }],
    });
    // Expanding v1 diameter to 2.0mm shorts against U1.1 (at x=10, hw=0.3 -> gap < 0)
    const dtVia = runLocalPatchDifftest({
      scene: s,
      patch: { modifyVias: [{ id: 'v1', diameterMm: 2.0, holeMm: 0.8 }] },
    });
    expect(dtVia.d1NewShorts.length).toBeGreaterThan(0);

    // Copper fill enclosing U1.1 (at 10,10) completely inside [8..12] × [8..12] with foreign net SIG_B!
    const dtFill = runLocalPatchDifftest({
      scene: makeScene([u1]),
      patch: {
        addFills: [{
          net: 'SIG_B',
          layer: 1,
          polygonMm: [[8, 8], [12, 8], [12, 12], [8, 12]],
        }],
      },
    });
    expect(dtFill.d1NewShorts.length).toBeGreaterThan(0);
  });

  test('10. blockSynthesizer spreads shared-VCC caps evenly, skips bottom caps under DIP, fixes col-vs-row audit; advisor trims brief; modelRegistry matches generalized Gemm', () => {
    const makeDip = (ref, cx) => makePart(ref, cx, 10, [
      makePin(ref, 1, 'VCC', cx - 1, 12, { layer: 12 }),
      makePin(ref, 2, 'GND', cx, 12, { layer: 12 }),
      makePin(ref, 3, 'S1', cx + 1, 12, { layer: 12 }),
      makePin(ref, 4, 'S2', cx - 1, 8, { layer: 12 }),
      makePin(ref, 5, 'S3', cx, 8, { layer: 12 }),
      makePin(ref, 6, 'S4', cx + 1, 8, { layer: 12 }),
    ], { hw: 3, hh: 3 });
    const parts = [
      makeDip('U1', 10),
      makeDip('U2', 25),
      makeDip('U3', 40),
      makePart('C1', 5, 5, [makePin('C1', 1, 'VCC', 4.5, 5), makePin('C1', 2, 'GND', 5.5, 5)], { hw: 0.8, hh: 0.4 }),
      makePart('C2', 6, 5, [makePin('C2', 1, 'VCC', 5.5, 5), makePin('C2', 2, 'GND', 6.5, 5)], { hw: 0.8, hh: 0.4 }),
      makePart('C3', 7, 5, [makePin('C3', 1, 'VCC', 6.5, 5), makePin('C3', 2, 'GND', 7.5, 5)], { hw: 0.8, hh: 0.4 }),
    ];
    const blk = synthesizeIcBusBankBlock(makeScene(parts), {
      blockId: 'BANK',
      refs: parts.map((p) => p.ref),
      allowBottomPassives: true,
      preferBottomDecaps: true,
    });
    const rel = blk.variants[0].partsRel;
    // DIP through-hole ICs must NOT receive bottom-layer SMD caps underneath their pins!
    for (const cRef of ['C1', 'C2', 'C3']) {
      expect(rel.find((p) => p.ref === cRef).layer).toBe(1);
    }
    // Shared-VCC caps C1/C2/C3 must spread across U1/U2/U3 instead of piling all onto U1!
    const cXs = ['C1', 'C2', 'C3'].map((r) => rel.find((p) => p.ref === r).xMm);
    expect(Math.max(...cXs) - Math.min(...cXs)).toBeGreaterThan(5);

    // auditIcStreetDensity: tight col gap (0.8mm) + 1 moderate row gap (2.5mm) must NOT trigger row<2.0 false alarm
    const audit = auditIcStreetDensity([
      { ref: 'U1', layer: 1, pinCount: 16, boundsMm: { minX: 10, minY: 20, maxX: 20, maxY: 26 }, nonGndNetCount: 8 },
      { ref: 'U2', layer: 1, pinCount: 16, boundsMm: { minX: 20.8, minY: 20, maxX: 30.8, maxY: 26 }, nonGndNetCount: 8 },
      { ref: 'U3', layer: 1, pinCount: 16, boundsMm: { minX: 10, minY: 11.5, maxX: 20, maxY: 17.5 }, nonGndNetCount: 8 },
    ], { boardAreaMm2: 10000, occupiedAreaMm2: 500 });
    expect(audit.shouldRelaxLayout).toBe(false);

    // macroFloorplanAdvisor trims whitespace in brief decoupling strings
    const mParts = [
      makePart('U1', 6, 10, [makePin('U1', 1, 'VCC', 6, 10), makePin('U1', 2, 'GND', 6, 10.5)]),
      makePart('C1', 12, 10, [makePin('C1', 1, 'VCC', 12, 10), makePin('C1', 2, 'GND', 12, 10.5)]),
    ];
    const mIn = buildOrderedMacroInputs(makeScene(mParts), {
      moduleMap: { U1: 'g', C1: 'g' },
      brief: {
        modules: [],
        nets: [],
        decoupling_and_peripherals: [
          { ref: 'C1', target_ic: 'U1', net: ' VCC ', target_pin: ' 1 ', return_net: ' GND ', verified: true, role: 'decoupling' },
        ],
      },
    });
    expect(mIn.meta.decoupSprings).toHaveLength(1);

    // maskedMacroRetry supports generalized hidden width (128 instead of hardcoded 64)
    const retry = maskedMacroRetry(
      mIn.tensors,
      "Name:'/model/cross_prop/l1_edge/Gemm' Status Message: GEMM: Dimension mismatch, W: {128,9} K: 10 N:128",
    );
    expect(retry).toBeDefined();
    expect(retry.find((t) => t.name === 'sch_edge_index').shape).toEqual([2, 1]);
  });
});
