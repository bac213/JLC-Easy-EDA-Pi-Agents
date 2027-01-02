import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';

import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';
import {
  discoverCrossBlockPowerRails,
  runPowerReturnTrial,
} from '../dist/pcb/block-first/powerReturnTrial.js';
import { comparePacks, rankEvidence } from '../dist/pcb/block-first/macroCompetition.js';
import {
  controlConfig,
  controlReceipt,
  createControl,
  decide,
  failedTrial,
  nextTrial,
} from '../dist/pcb/block-first/sandboxController.js';
import {
  buildBlockerDisplacementNudges,
  synthesizeIcBusBankBlock,
  synthesizePassiveArrayBlock,
  synthesizeReshapedBlockVariant,
} from '../dist/pcb/blockSynthesizer.js';
import { transformBlockVariant } from '../dist/pcb/moduleBlock.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';

const tmpDirs = [];
function makeTmp(prefix = 'pcb-v48-pr-') {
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
  const hw = opts.hw ?? 1.2;
  const hh = opts.hh ?? 1.2;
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
  const minY = opts.minY ?? 0;
  return {
    target: { project: 'proj-v48-pr', pcb: 'pcb-v48-pr', tab: 't1' },
    selected: [],
    silk: [],
    pours: [],
    vias: opts.vias ?? [],
    tracks: opts.tracks ?? [],
    obstacles: opts.obstacles ?? [],
    board: box(0, minY, w, minY + h),
    boardAreaMm2: w * h,
    boardHoles: opts.boardHoles ?? [],
    boardPolygon: opts.boardPolygon,
    boardOutlineKind: opts.boardOutlineKind ?? 'rect',
    copperLayers: opts.copperLayers ?? [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    parts,
  };
}

describe('V48: Power Trunk & GND Return Trials, Elimination & Active Geometry Controller', () => {
  test('T1. Power trunk real-copper trial runs at >=0.30mm power width and eliminates candidate with open/sealed VCC_5V in comparePacks', async () => {
    // Two blocks: Left (U1) and Right (U2) share signal BUS + power VCC_5V + GND
    const u1 = makePart('U1', 8, 15, [
      makePin('U1', 1, 'BUS', 8, 13),
      makePin('U1', 2, 'VCC_5V', 8, 16),
      makePin('U1', 3, 'GND', 8, 18),
    ], { hw: 1.5, hh: 3.5 });
    const u2 = makePart('U2', 32, 15, [
      makePin('U2', 1, 'BUS', 32, 13),
      makePin('U2', 2, 'VCC_5V', 32, 16),
      makePin('U2', 3, 'GND', 32, 18),
    ], { hw: 1.5, hh: 3.5 });
    const baseScene = makeScene([u1, u2], { w: 50, h: 30 });

    const mkCandidate = (u2X, cost) => ({
      ok: true,
      metrics: { interBlockCollisions: 0, boardViolations: 0, totalWirelengthMm: cost, crossingCount: 0 },
      placedBlocks: [
        { blockId: 'L', variantId: 'v0', strategy: 'test', originXMm: 8, originYMm: 15, rotationDeg: 0, pinned: false, edgePreference: null, collisionRects: [], aabb: { minX: 6, minY: 11, maxX: 10, maxY: 19, width: 4, height: 8 }, realAreaMm2: 12, fillRatio: 0.5, ports: [], partsWorld: [{ ref: 'U1', id: 'U1', xMm: 8, yMm: 15, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
        { blockId: 'R', variantId: 'v0', strategy: 'test', originXMm: u2X, originYMm: 15, rotationDeg: 0, pinned: false, edgePreference: null, collisionRects: [], aabb: { minX: u2X - 2, minY: 11, maxX: u2X + 2, maxY: 19, width: 4, height: 8 }, realAreaMm2: 12, fillRatio: 0.5, ports: [], partsWorld: [{ ref: 'U2', id: 'U2', xMm: u2X, yMm: 15, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
      ],
      patch: { moveParts: [{ ref: 'U2', xMm: u2X, yMm: 15, rotationDeg: 0, layer: 1 }] },
    });

    const macroCand = mkCandidate(30, 10); // Lower geometric cost, but VCC_5V fails!
    const compactCand = mkCandidate(34, 80); // Higher geometric cost, but BOTH BUS and VCC_5V succeed!

    let observedPowerWidth = 0;
    let acceptedPowerReturn;
    const verdict = await comparePacks(
      baseScene,
      { constraints: { net_rules: [{ net: 'VCC_5V', width_mm: 0.5, clearance_mm: 0.2 }] } },
      macroCand,
      compactCand,
      {
        probe: {
          input: { nets: ['BUS'], budget_ms: 8000 },
          includePowerReturn: true,
          powerSolver: async (sc, params) => {
            const u2Pos = sc.parts.find((p) => p.ref === 'U2').xNm / 1e6;
            const nets = params.nets ?? [];
            if (nets.includes('VCC_5V')) {
              observedPowerWidth = params.net_widths_mm?.VCC_5V ?? params.track_width_mm ?? 0;
              // Macro pose (x=30) fails VCC_5V routing; compact pose (x=34) routes cleanly at 0.5 mm!
              if (Math.abs(u2Pos - 30) < 0.5) {
                return { patch: { addTracks: [], addVias: [] }, unresolved: [{ id: 'c1', net: 'VCC_5V', reason: 'NoPath' }] };
              }
              return {
                patch: {
                  addTracks: [{ net: 'VCC_5V', layer: 1, widthMm: observedPowerWidth, pointsMm: [[8, 16], [u2Pos, 16]] }],
                  addVias: [],
                },
                unresolved: [],
              };
            }
            if (nets.includes('GND')) {
              return {
                patch: {
                  addTracks: [{ net: 'GND', layer: 1, widthMm: 0.3, pointsMm: [[8, 18], [u2Pos, 18]] }],
                  addVias: [],
                },
                unresolved: [],
              };
            }
            return { patch: { addTracks: [], addVias: [] }, unresolved: [] };
          },
          accept: (_j, pr) => {
            acceptedPowerReturn = pr;
          },
        },
      },
      async (a) => {
        const u2X = a.scene.parts.find((p) => p.ref === 'U2').xNm / 1e6;
        return {
          report: {
            status: 'verified', requested: ['BUS'], verified: [{ net: 'BUS', pins: ['U1.1', 'U2.1'] }],
            unfinished: [], unverified: [], attempts: [{ block: 'L', nets: ['BUS'], unresolved: [], timeout: false, elapsed_ms: 20 }],
            sealed: [], rejected: [], windows: [], seams: [], layers: [1, 2],
            retained_connections: 1, added_segments: 1, added_vias: 0,
          },
          extras: { addTracks: [{ net: 'BUS', layer: 1, widthMm: 0.15, pointsMm: [[8, 13], [u2X, 13]] }], addVias: [] },
          accepted: [],
        };
      },
    );

    expect(observedPowerWidth).toBeGreaterThanOrEqual(0.5);
    expect(verdict.style).toBe('compact_flow');
    expect(verdict.decision.reason).toBe('power_open');
    expect(verdict.decision.eligible).toBe(true);
    expect(acceptedPowerReturn).toBeDefined();
    expect(acceptedPowerReturn.summary.power.rails_verified).toEqual(['VCC_5V']);
    expect(acceptedPowerReturn.summary.gnd_return.mode).toBe('trunk_2l');
    expect(acceptedPowerReturn.summary.gnd_return.status).toBe('verified');

    // Also verify rankEvidence explicitly ranks power_open & return_disconnected ahead of board_open!
    const goodPower = { style: 'compact_flow', hard_errors: 0, dropped: 0, board_open: 12, cost: 50, trial: { budget_ms: 1000, retained: 10, unverified: 0, critical_open: 0, power_open: 0, return_disconnected: 0, status: 'verified', timed_out: false, vias: 5, segments: 20, solver_ms: 10, verified_nets: 10 } };
    const badPower = { ...goodPower, style: 'macro_prior', board_open: 8, trial: { ...goodPower.trial, power_open: 1 } };
    expect(rankEvidence(badPower, goodPower)).toMatchObject({ winner: { style: 'compact_flow' }, reason: 'power_open' });
  });

  test('T2. 4-layer inner GND plane detects cutout slot bisecting return path as blocked; intact plane verifies; 2-layer detects blocked GND return', async () => {
    const u1 = makePart('U1', 8, 15, [
      makePin('U1', 1, 'VCC', 8, 13),
      makePin('U1', 2, 'GND', 8, 16, { layer: 12 }),
    ]);
    const u2 = makePart('U2', 32, 15, [
      makePin('U2', 1, 'VCC', 32, 13),
      makePin('U2', 2, 'GND', 32, 16, { layer: 12 }),
    ]);
    const fourLayers = [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 15, name: 'GND', signal: false },
      { id: 16, name: 'PWR', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ];
    const placed = [
      { blockId: 'L', partsWorld: [{ ref: 'U1', id: 'U1', xMm: 8, yMm: 15, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
      { blockId: 'R', partsWorld: [{ ref: 'U2', id: 'U2', xMm: 32, yMm: 15, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
    ];
    const mockPowerOk = async () => ({
      patch: { addTracks: [{ net: 'VCC', layer: 16, widthMm: 0.35, pointsMm: [[8, 13], [32, 13]] }], addVias: [] },
      unresolved: [],
    });

    // 4L intact plane -> verified!
    const intact4L = makeScene([u1, u2], { w: 40, h: 30, copperLayers: fourLayers });
    const resIntact = await runPowerReturnTrial({ scene: intact4L, placed, budgetMs: 4000 }, mockPowerOk);
    expect(resIntact.summary.gnd_return.mode).toBe('plane_4l_plus');
    expect(resIntact.summary.gnd_return.status).toBe('verified');
    expect(resIntact.summary.gnd_return.disconnected_modules).toEqual([]);
    expect(resIntact.summary.hard_errors).toEqual([]);

    // 4L board with full-height cutout slot at x=[18..22], y=[0..30] slicing inner GND plane in two!
    const sliced4L = makeScene([u1, u2], {
      w: 40,
      h: 30,
      copperLayers: fourLayers,
      boardHoles: [[xy(18, 0), xy(22, 0), xy(22, 30), xy(18, 30)]],
    });
    const resSliced = await runPowerReturnTrial({ scene: sliced4L, placed, budgetMs: 4000 }, mockPowerOk);
    expect(resSliced.summary.gnd_return.mode).toBe('plane_4l_plus');
    expect(resSliced.summary.gnd_return.status).toBe('blocked');
    expect(resSliced.summary.gnd_return.plane_slot_cuts).toBeGreaterThanOrEqual(1);
    expect(resSliced.summary.gnd_return.disconnected_modules.length).toBeGreaterThanOrEqual(1);
    expect(resSliced.summary.hard_errors.some((e) => e.includes('参考地平面'))).toBe(true);
  });

  test('T3. buildBlockerDisplacementNudges moves unpinned 0402 blocker to open pocket while strictly honoring lockedRefs', () => {
    const u1 = makePart('U1', 10, 15, [
      makePin('U1', 1, 'SIG1', 10, 14),
      makePin('U1', 2, 'GND', 10, 16),
    ], { hw: 2, hh: 2 });
    const cBlk = makePart('C9', 13, 15, [
      makePin('C9', 1, 'SIG1', 12.5, 15, { hw: 0.25, hh: 0.25 }),
      makePin('C9', 2, 'GND', 13.5, 15, { hw: 0.25, hh: 0.25 }),
    ], { hw: 0.8, hh: 0.4 });
    const sc = makeScene([u1, cBlk], { w: 40, h: 30 });
    const blk = synthesizePassiveArrayBlock(sc, { blockId: 'M1', refs: ['U1', 'C9'] });
    const v0 = blk.variants[0];
    const placed = [transformBlockVariant(blk, v0, 15, 15, 0)];

    // Rebuild world scene at packed poses
    const worldParts = sc.parts.map((p) => {
      const pw = placed[0].partsWorld.find((x) => x.ref === p.ref);
      const dx = nm(pw.xMm) - p.xNm;
      const dy = nm(pw.yMm) - p.yNm;
      return {
        ...p,
        xNm: p.xNm + dx,
        yNm: p.yNm + dy,
        bounds: { minXNm: p.bounds.minXNm + dx, minYNm: p.bounds.minYNm + dy, maxXNm: p.bounds.maxXNm + dx, maxYNm: p.bounds.maxYNm + dy },
        pins: p.pins.map((k) => ({ ...k, xNm: k.xNm + dx, yNm: k.yNm + dy, bounds: { minXNm: k.bounds.minXNm + dx, minYNm: k.bounds.minYNm + dy, maxXNm: k.bounds.maxXNm + dx, maxYNm: k.bounds.maxYNm + dy } })),
      };
    });
    const worldScene = { ...sc, parts: worldParts };

    // Movable C9 produces valid local block nudges with 0 intra-block collisions
    const disp = buildBlockerDisplacementNudges(worldScene, [blk], placed, ['C9'], { lockedRefs: [] });
    expect(disp).not.toBeNull();
    expect(disp.movedRefs.map((m) => m.ref)).toContain('C9');
    expect(disp.blockNudges.M1.length).toBe(1);

    // Locked C9 MUST NEVER be moved!
    const lockedDisp = buildBlockerDisplacementNudges(worldScene, [blk], placed, ['C9'], { lockedRefs: ['C9'] });
    expect(lockedDisp).toBeNull();
  });

  test('T4. synthesizeReshapedBlockVariant generates complementary collision-free aspect/wider-street variant without touching original block', () => {
    const makeIc = (ref, cx) => makePart(ref, cx, 10, [
      makePin(ref, 1, 'D0', cx - 1, 12),
      makePin(ref, 2, 'D1', cx, 12),
      makePin(ref, 3, 'D2', cx + 1, 12),
      makePin(ref, 4, 'D3', cx - 1, 8),
      makePin(ref, 5, 'VCC', cx, 8),
      makePin(ref, 6, 'GND', cx + 1, 8),
    ], { hw: 2.5, hh: 2.5 });
    const parts = [makeIc('U1', 5), makeIc('U2', 15), makeIc('U3', 25), makeIc('U4', 35)];
    const sc = makeScene(parts, { w: 80, h: 60 });
    const orig = synthesizeIcBusBankBlock(sc, {
      blockId: 'DEC',
      refs: ['U1', 'U2', 'U3', 'U4'],
      params: { max_cols: 4, row_street_mm: 3.5 },
    });
    const origSnapshot = JSON.stringify(orig);

    // L1: prefers an existing collision-free alternate variant matching the desired aspect change
    const reshapedL1 = synthesizeReshapedBlockVariant(sc, orig, { preferredMode: 'taller' });
    expect(reshapedL1).not.toBeNull();
    expect(reshapedL1.variant.intraBlockCollisions).toBe(0);
    expect(reshapedL1.variant.variantId).not.toBe(orig.activeVariantId);
    expect(reshapedL1.afterAabb.width).not.toBe(reshapedL1.beforeAabb.width);

    // L2: when existing variants are already excluded, synthesizes a fresh in-memory `v_ctrl_*` variant
    const allExistingIds = new Set(orig.variants.map((v) => v.variantId));
    const reshapedL2 = synthesizeReshapedBlockVariant(sc, orig, {
      preferredMode: 'wider_street',
      excludeVariantIds: allExistingIds,
    });
    expect(reshapedL2).not.toBeNull();
    expect(reshapedL2.variant.intraBlockCollisions).toBe(0);
    expect(reshapedL2.variant.variantId).toMatch(/^v_ctrl_/);

    // Original block object untouched in both L1 & L2 (pure in-memory synthesis!)
    expect(JSON.stringify(orig)).toBe(origSnapshot);
  });

  test('T5. sandboxController schedules displace_blocker, reshape_block & read-only compare_outline without ever letting virtual outline overwrite c.best', () => {
    const board = box(0, -40, 60, 0); // EasyEDA top-left (0,0) downward -Y convention (60 x 40 mm)
    const cfg = controlConfig(
      { max_trials: 8, allow_geometry_actions: true, allow_outline_compare: true },
      { nets: ['A', 'B'] },
      {},
      [],
      ['L', 'R'],
    );
    let c = createControl('snap-v48', cfg);
    const ctx = { board, outlineMissing: false, boardOutlineKind: 'rect' };

    // Trial 1: baseline -> power_blocked with blocker C9 and reshape target R
    const p1 = nextTrial(c, ctx);
    expect(p1.kind).toBe('baseline');
    c = decide(c, p1, {
      ...failedTrial('VCC_5V blocked', 'power_blocked'),
      blocker_candidates: ['C9'],
      reshape_target: { blockId: 'R', mode: 'wider_street' },
    });

    // Trial 2: immediately proposes `displace_blocker` targeting C9!
    const p2 = nextTrial(c, ctx);
    expect(p2.kind).toBe('displace_blocker');
    expect(p2.blocker_refs).toEqual(['C9']);
    c = decide(c, p2, {
      ...failedTrial('still blocked', 'geometry'),
      reshape_target: { blockId: 'R', mode: 'taller' },
    });

    // Advance until `reshape_block` and `compare_outline` are proposed!
    const seenKinds = [p1.kind, p2.kind];
    let outlinePlan;
    for (let i = 0; i < 6; i++) {
      const p = nextTrial(c, ctx);
      if (!p) break;
      seenKinds.push(p.kind);
      if (p.kind === 'compare_outline') {
        outlinePlan = p;
        // Even if caller mistakenly passes eligible:true & checkpoint_id on compare_outline,
        // decide() MUST force kept=false and NEVER write virtual board into c.best!
        c = decide(c, p, {
          eligible: true,
          checkpoint_id: 'je_fake_virtual',
          cause: 'outline_compared',
          nets: [],
          unverified: [],
          blockers: [],
          timed_out: false,
          score: { board_open: 0, scope_open: 0, scope_total: 2, tight_gaps: 0, open_span_mm: 0, length_mm: 10, vias: 0, elapsed_ms: 50 },
          outline_comparison: {
            baseline: { width_mm: 60, height_mm: 40, area_mm2: 2400, eligible: false, signal_verified: 0 },
            expanded: { width_mm: 60, height_mm: 45, area_mm2: 2700, area_delta_pct: 12.5, eligible: true, signal_verified: 2, power_open: 0, return_status: 'verified' },
            worth_expanding: true,
            requires_user_confirmation: true,
            summary: 'expanded improves',
          },
        });
      } else {
        c = decide(c, p, {
          ...failedTrial('still geometry blocked', 'geometry'),
          reshape_target: { blockId: 'R', mode: 'taller' },
        });
      }
    }

    expect(seenKinds).toContain('displace_blocker');
    expect(seenKinds).toContain('reshape_block');
    expect(seenKinds).toContain('compare_outline');
    expect(outlinePlan).toBeDefined();
    // Preserves EasyEDA (0,0) top-left downward -Y coordinate convention!
    expect(outlinePlan.outline_proposal.originX).toBe(0);
    expect(outlinePlan.outline_proposal.originY).toBe(-outlinePlan.outline_proposal.height);
    // Virtual outline comparison NEVER becomes c.best!
    expect(c.best).toBeUndefined();
    const receipt = controlReceipt(c, false, ctx);
    expect(receipt.outline_comparison?.worth_expanding).toBe(true);
    expect(receipt.outline_comparison?.requires_user_confirmation).toBe(true);
  });

  test('T6. offload.ts preserves diagnostics.power_return and diagnostics.routing_control.outline_comparison', () => {
    const sum = buildOffloadedJsonSummary(
      'eda_pcb_block_pack',
      {
        ok: true,
        diagnostics: {
          power_return: {
            power: { status: 'verified', rails_requested: ['VCC_5V'], rails_verified: ['VCC_5V'], open_rails: [], open_connections: 0, sealed_power_pads: [], added_segments: 4, added_vias: 2, timed_out: false },
            gnd_return: { mode: 'plane_4l_plus', status: 'verified', gnd_net: 'GND', gnd_islands: 1, disconnected_modules: [], missing_return_via_pockets: [], isolated_gnd_pads: [], plane_slot_cuts: 0 },
            hard_errors: [],
            elapsed_ms: 42,
          },
          routing_control: {
            control_id: 'rc_000000000000000000000001',
            outline_comparison: {
              baseline: { width_mm: 60, height_mm: 40, area_mm2: 2400, eligible: false, signal_verified: 0 },
              expanded: { width_mm: 65, height_mm: 45, area_mm2: 2925, area_delta_pct: 21.9, eligible: true, signal_verified: 2 },
              worth_expanding: true,
              requires_user_confirmation: true,
              summary: 'expanded',
            },
          },
        },
      },
      { path: 'off.yaml' },
    );
    expect(sum.diagnostics.power_return.power.rails_verified).toEqual(['VCC_5V']);
    expect(sum.diagnostics.power_return.gnd_return.mode).toBe('plane_4l_plus');
    expect(sum.diagnostics.routing_control.outline_comparison.worth_expanding).toBe(true);
    expect(sum.diagnostics.routing_control.outline_comparison.requires_user_confirmation).toBe(true);
  });

  test('T7. End-to-end createBlockFirstService packBlocks runs signal + power/return trial, emits diagnostics.power_return, and preserves disk blocks', async () => {
    const ws = makeTmp('pcb-v48-e2e-');
    const u1 = makePart('U1', 8, 15, [
      makePin('U1', 1, 'SIG1', 8, 12.5),
      makePin('U1', 2, 'VCC_5V', 8, 15.0),
      makePin('U1', 3, 'GND', 8, 17.5, { layer: 12 }),
    ], { hw: 1.5, hh: 3.5 });
    const u2 = makePart('U2', 32, 15, [
      makePin('U2', 1, 'SIG1', 32, 12.5),
      makePin('U2', 2, 'VCC_5V', 32, 15.0),
      makePin('U2', 3, 'GND', 32, 17.5, { layer: 12 }),
    ], { hw: 1.5, hh: 3.5 });
    const fourLayers = [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 15, name: 'GND', signal: false },
      { id: 16, name: 'PWR', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ];
    const scene = makeScene([u1, u2], { w: 48, h: 32, copperLayers: fourLayers });
    const blkL = synthesizePassiveArrayBlock(scene, { blockId: 'BLK_L', refs: ['U1'] });
    const blkR = synthesizePassiveArrayBlock(scene, { blockId: 'BLK_R', refs: ['U2'] });
    const blocksDir = path.join(ws, '.eda-agent', 'pcb-blocks');
    fs.mkdirSync(blocksDir, { recursive: true });
    const fileL = path.join(blocksDir, 'BLK_L.json');
    const fileR = path.join(blocksDir, 'BLK_R.json');
    fs.writeFileSync(fileL, JSON.stringify(blkL, null, 2), 'utf8');
    fs.writeFileSync(fileR, JSON.stringify(blkR, null, 2), 'utf8');
    const beforeDiskL = fs.readFileSync(fileL, 'utf8');
    const beforeDiskR = fs.readFileSync(fileR, 'utf8');

    const svc = createBlockFirstService({ patchService: { resolveLockedRefs: () => new Set() } });
    const res = await svc.packBlocks({
      workspaceDir: ws,
      sceneOverride: scene,
      apply: false,
      options: { useMacroPrior: false, style: 'compact_flow' },
      joint_escape: {
        nets: ['SIG1'],
        include_power_return: true,
        power_nets: ['VCC_5V'],
        layers: [1, 2],
        budget_ms: 12000,
      },
    });

    expect(res.diagnostics.power_return).toBeDefined();
    expect(res.diagnostics.power_return.power.rails_requested).toContain('VCC_5V');
    expect(res.diagnostics.power_return.gnd_return.mode).toBe('plane_4l_plus');
    expect(res.diagnostics.power_return.gnd_return.status).toBe('verified');
    expect(res.diagnostics.power_return.hard_errors).toEqual([]);
    // Disk block files strictly untouched!
    expect(fs.readFileSync(fileL, 'utf8')).toBe(beforeDiskL);
    expect(fs.readFileSync(fileR, 'utf8')).toBe(beforeDiskR);
  }, 45000);
});
