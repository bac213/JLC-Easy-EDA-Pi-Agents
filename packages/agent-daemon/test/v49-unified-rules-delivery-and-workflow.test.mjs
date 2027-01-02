import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';

import { buildOffloadedJsonSummary } from '../../agent-assets/extensions/eda-tools/offload.ts';
import { classifyNetHeuristic } from '../dist/pcb/briefStore.js';
import {
  assertCallerRoutingParamsRespectRules,
  resolveEffectiveDesignRules,
  saveEditorRulesCache,
} from '../dist/pcb/designRules.js';
import { resolveNetRoutingRule } from '../dist/pcb/localStageService.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { extractEditorDesignRulesFromConfig } from '../dist/pcb/scene.js';
import {
  classifyBlockBranches,
  inspectBlockDelivery,
} from '../dist/pcb/block-first/blockDelivery.js';
import {
  observeLiveEndpointDrift,
  readEngineeringLedger,
  recordBlockDeliveryInLedger,
  summarizeIntraBlockDebt,
} from '../dist/pcb/block-first/engineeringLedger.js';
import {
  discoverCrossBlockPowerRails,
  runPowerReturnTrial,
} from '../dist/pcb/block-first/powerReturnTrial.js';
import {
  controlConfig,
  controlReceipt,
  createControl,
  decide,
  failedTrial,
  nextTrial,
  sandboxSnapshot,
  selectLayoutBoundPriorityNets,
} from '../dist/pcb/block-first/sandboxController.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { measureRouting } from '../dist/pcb/block-first/routingMetrics.js';
import {
  synthesizeIcBusBankBlock,
  synthesizePassiveArrayBlock,
} from '../dist/pcb/blockSynthesizer.js';
import { mmToMil, parseEasyEdaPolygonSourceNm } from '../dist/pcb/boardGeometry.js';

const tmpDirs = [];
function makeTmp(prefix = 'pcb-v49-') {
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
    target: { project: 'proj-v49', pcb: 'pcb-v49', tab: 't1' },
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
    ...(opts.editorRules ? { editorRules: opts.editorRules } : {}),
    ...(opts.decoupling ? { decoupling: opts.decoupling } : {}),
    parts,
  };
}

describe('V49: Unified Design Rules, Branch-Level Delivery, Staged Rollback & Programmatic Workflow', () => {
  test('T1 (P0-1). Unified editor design rule floor extracts EasyEDA config, hard-rejects under-rule traces/vias, and invalidates snapshots on rule change', () => {
    const rawEasyEdaConfig = {
      config: {
        Physics: {
          Track: {
            default: {
              isSetDefault: true,
              unit: 'mm',
              form: { data: { '1': { minValue: 0.127, defaultValue: 0.15, maxValue: 5.0 } } },
            },
          },
          Via: {
            default: {
              isSetDefault: true,
              unit: 'mm',
              form: {
                holeMinValue: 0.3,
                holeDefaultValue: 0.3,
                minValue: 0.5,
                defaultValue: 0.6,
              },
            },
          },
        },
        Spacing: {
          'Safe Spacing': {
            isSetDefault: true,
            unit: 'mm',
            row: ['Track', 'SMD Pad', 'Board Outline'],
            column: ['Track'],
            tables: { '1': { content: [[0.15], [0.15], [0.3]] } },
          },
        },
      },
    };
    const extracted = extractEditorDesignRulesFromConfig(rawEasyEdaConfig);
    expect(extracted).toBeDefined();
    expect(extracted.minTrackWidthMm).toBe(0.127);
    expect(extracted.minViaHoleMm).toBe(0.3);
    expect(extracted.minViaDiameterMm).toBe(0.5);
    expect(extracted.minClearanceMm).toBe(0.15);

    const ws = makeTmp('v49-rules-');
    saveEditorRulesCache(ws, extracted);
    const scWithRules = makeScene([makePart('U1', 10, 10, [makePin('U1', 1, 'SIG1', 10, 10)])], {
      editorRules: extracted,
    });
    const eff = resolveEffectiveDesignRules(scWithRules, null, ws);
    expect(eff.hasEditorRules).toBe(true);
    expect(eff.minTrackWidthMm).toBe(0.127);
    expect(eff.minViaHoleMm).toBe(0.3);
    expect(eff.minViaDiameterMm).toBe(0.5);

    // resolveNetRoutingRule enforces editor floor even when caller tries to pass 0.10mm / 0.20/0.40mm!
    const netRule = resolveNetRoutingRule('SIG1', {
      effectiveRules: eff,
      defaultWidthMm: 0.1,
      defaultViaHoleMm: 0.2,
      defaultViaDiameterMm: 0.4,
    });
    expect(netRule.widthMm).toBeGreaterThanOrEqual(0.127);
    expect(netRule.viaHoleMm).toBeGreaterThanOrEqual(0.3);
    expect(netRule.viaDiameterMm).toBeGreaterThanOrEqual(0.5);

    // Explicit caller under-rule parameters throw a clear hard error!
    expect(() =>
      assertCallerRoutingParamsRespectRules({ track_width_mm: 0.1, via_hole_mm: 0.2, via_diameter_mm: 0.4 }, eff),
    ).toThrow(/实板生效设计规则/);

    // Offline patch validator hard-rejects under-rule traces & vias (prevents 4,283 Track Error + 476 Via Size!)
    const badPatch = validatePcbPatchOffline(
      scWithRules,
      {
        addTracks: [{ net: 'SIG1', layer: 1, widthMm: 0.1, pointsMm: [[10, 10], [20, 10]] }],
        addVias: [{ net: 'SIG1', xMm: 20, yMm: 10, holeMm: 0.2, diameterMm: 0.4 }],
      },
      { minClearanceMm: 0.15 },
    );
    expect(badPatch.ok).toBe(false);
    expect(badPatch.errors.some((e) => e.includes('最小线宽 0.127'))).toBe(true);
    expect(badPatch.errors.some((e) => e.includes('最小过孔 0.300/0.500'))).toBe(true);

    // Compliant patch passes cleanly
    const goodPatch = validatePcbPatchOffline(
      scWithRules,
      {
        addTracks: [{ net: 'SIG1', layer: 1, widthMm: 0.15, pointsMm: [[10, 10], [20, 10]] }],
        addVias: [{ net: 'SIG1', xMm: 20, yMm: 10, holeMm: 0.3, diameterMm: 0.5 }],
      },
      { minClearanceMm: 0.15 },
    );
    expect(goodPatch.ok).toBe(true);

    // Rule change invalidates sandboxSnapshot automatically!
    const scTighter = { ...scWithRules, editorRules: { ...extracted, minTrackWidthMm: 0.2 } };
    expect(sandboxSnapshot(scWithRules, [], [], {}, null, null, 'e1')).not.toBe(
      sandboxSnapshot(scTighter, [], [], {}, null, null, 'e1'),
    );
  });

  test('T2 (P0-2). Branch-level 4-tier classification, 3-level gate (forbidding timeout pass), rule violation stripping & ledger debt handoff', () => {
    // Model all real radio-clock topologies in one concise module:
    //  - TM_LOAD_N: short 2.65mm pull-up R38.1<->U61.13 (must_local) + remote pad RN4.7 (joint_plan)
    //  - DEC1_B10: 4 local pads split into a compact cluster (prefer_local) + remote pad (joint_plan)
    //  - TM1_EQ8_N & TM1_HRC20N: two >90mm long internal spans sharing outlier U46 (joint_plan + outlier_refs=['U46'])
    //  - VCC_5V: verified decoupling pair U61.14<->C1.1 (must_local) + global trunk (global)
    const u61 = makePart('U61', 10, 10, [
      makePin('U61', 13, 'TM_LOAD_N', 10, 10),
      makePin('U61', 14, 'VCC_5V', 10, 12),
      makePin('U61', 1, 'DEC1_B10', 14, 12),
      makePin('U61', 2, 'TM1_EQ8_N', 10, 8),
      makePin('U61', 3, 'TM1_HRC20N', 11.5, 8),
    ]);
    const r38 = makePart('R38', 12.6, 10, [
      makePin('R38', 1, 'TM_LOAD_N', 12.65, 10),
      makePin('R38', 2, 'VCC_5V', 13.6, 10),
    ], { hw: 0.6, hh: 0.4 });
    const c1 = makePart('C1', 10, 14, [
      makePin('C1', 1, 'VCC_5V', 10, 13.6),
      makePin('C1', 2, 'GND', 10, 14.4),
    ], { hw: 0.6, hh: 0.4 });
    const u25 = makePart('U25', 18, 10, [makePin('U25', 4, 'DEC1_B10', 18, 10)]);
    const u46 = makePart('U46', 110, 10, [
      makePin('U46', 1, 'TM1_EQ8_N', 110, 8),
      makePin('U46', 2, 'TM1_HRC20N', 111, 8),
    ]);
    const remoteRn4 = makePart('RN4', 150, 30, [
      makePin('RN4', 7, 'TM_LOAD_N', 150, 30),
      makePin('RN4', 8, 'DEC1_B10', 151, 30),
      makePin('RN4', 9, 'VCC_5V', 152, 30),
    ]);

    const editorRules = {
      source: 'easyeda_drc',
      unit: 'mm',
      minTrackWidthMm: 0.127,
      minViaHoleMm: 0.3,
      minViaDiameterMm: 0.5,
      minClearanceMm: 0.15,
    };
    const sc = makeScene([u61, r38, c1, u25, u46, remoteRn4], {
      w: 180,
      h: 50,
      editorRules,
      decoupling: [{ ref: 'C1', targetIc: 'U61', targetPin: 'U61.14', net: 'VCC_5V' }],
    });

    const partsRel = [u61, r38, c1, u25, u46].map((p) => ({
      ref: p.ref,
      id: p.id,
      xMm: p.xNm / 1e6,
      yMm: p.yNm / 1e6,
      rotationDeg: 0,
      layer: 1,
      localBoundsMm: {
        minX: p.bounds.minXNm / 1e6,
        minY: p.bounds.minYNm / 1e6,
        maxX: p.bounds.maxXNm / 1e6,
        maxY: p.bounds.maxYNm / 1e6,
      },
    }));
    const mkBlock = (localTracks, previewRoute) => ({
      blockId: 'M_MIX',
      refs: ['U61', 'R38', 'C1', 'U25', 'U46'],
      activeVariantId: 'v0',
      variants: [
        {
          variantId: 'v0',
          label: 'v0',
          partsRel,
          collisionRects: [],
          aabb: { minX: 8, minY: 6, maxX: 112, maxY: 16, width: 104, height: 10 },
          realAreaMm2: 200,
          fillRatio: 0.5,
          intraBlockCollisions: 0,
          ports: [],
          localTracks,
          localVias: [],
          localCopperSource: localTracks.length ? 'preview_route' : 'none',
          ...(previewRoute ? { previewRoute } : {}),
        },
      ],
    });

    // 1. Branch classification separates all 4 responsibilities on mixed nets & flags U46 outlier!
    const cls = classifyBlockBranches(sc, mkBlock([]));
    expect(cls.branches.some((b) => b.net === 'TM_LOAD_N' && b.responsibility === 'must_local')).toBe(true);
    expect(cls.branches.some((b) => b.net === 'TM_LOAD_N' && b.responsibility === 'joint_plan')).toBe(true);
    expect(cls.branches.some((b) => b.net === 'DEC1_B10' && b.responsibility === 'prefer_local')).toBe(true);
    expect(cls.branches.some((b) => b.net === 'VCC_5V' && b.responsibility === 'must_local')).toBe(true);
    expect(cls.branches.some((b) => b.net === 'VCC_5V' && b.responsibility === 'global')).toBe(true);
    expect(cls.branches.some((b) => b.net === 'TM1_EQ8_N' && b.responsibility === 'joint_plan' && b.reason === 'long_internal_span')).toBe(true);
    expect(cls.outlierRefs).toContain('U46');

    // 2. Preview timeout with unfinished `must_local` MUST NOT claim L2 `local_routing_complete`!
    const timedOutDelivery = inspectBlockDelivery(sc, mkBlock([], { status: 'timeout' }));
    expect(timedOutDelivery.stage).toBe('geometry_complete');
    expect(timedOutDelivery.must_local_groups.open.length).toBeGreaterThan(0);
    expect(timedOutDelivery.deferred_branches.some((d) => d.reason === 'preview_timeout')).toBe(true);
    expect(timedOutDelivery.metrics.unexplained_open_count).toBe(0);

    // 3. Under-rule 0.10mm track on TM_LOAD_N is stripped as rule_violation & NEVER counts as L2 pass!
    const underRuleDelivery = inspectBlockDelivery(
      sc,
      mkBlock([
        { net: 'TM_LOAD_N', layer: 1, widthMm: 0.1, pointsMm: [[10, 10], [12.65, 10]] },
        { net: 'VCC_5V', layer: 1, widthMm: 0.3, pointsMm: [[10, 12], [10, 13.6]] },
      ]),
    );
    expect(underRuleDelivery.rule_violations.length).toBeGreaterThan(0);
    expect(underRuleDelivery.stage).toBe('geometry_complete');

    // 4. Compliant must_local tracks pass L2 `local_routing_complete` while still recording deferred joint_plan/prefer_local debt!
    const goodDelivery = inspectBlockDelivery(
      sc,
      mkBlock([
        { net: 'TM_LOAD_N', layer: 1, widthMm: 0.15, pointsMm: [[10, 10], [12.65, 10]] },
        { net: 'VCC_5V', layer: 1, widthMm: 0.3, pointsMm: [[10, 12], [10, 13.6]] },
      ]),
      { physicalOrder: { opening: { signal: 4, power: 1, ground: 1, sensitive: 0, need_mm: 5.0 } } },
    );
    expect(goodDelivery.stage).toBe('local_routing_complete');
    expect(goodDelivery.metrics.must_local_pct).toBe(100);
    expect(goodDelivery.rule_violations).toEqual([]);
    expect(goodDelivery.exit_channel_audit.required_mm).toBe(5);
    expect(goodDelivery.exit_channel_audit.status).toBe('sufficient');

    // 5. EngineeringLedger persists deferred debt & outlier_refs for Stage 2/3 takeover
    const ws = makeTmp('v49-ledger-');
    recordBlockDeliveryInLedger(ws, 'M_MIX', timedOutDelivery, resolveEffectiveDesignRules(sc));
    const debt = summarizeIntraBlockDebt(readEngineeringLedger(ws));
    expect(debt.total_deferred_connections).toBeGreaterThan(0);
    expect(debt.must_local_open_count).toBeGreaterThan(0);
    expect(debt.by_block[0].outlier_refs).toContain('U46');
  });

  test('T3 (P0-3). Power trunk vs full-net separation, critical-only & missing rail hard errors, 2L saved_copper_verified persistence, and COLON1_DP fix', async () => {
    // 1. COLON1_DP / COLON2_DP are NOT misclassified as diff_pair, while USB_DP & paired LANE0_DP/LANE0_DN remain diff_pair!
    const clockNetSet = new Set(['COLON1_DP', 'COLON2_DP', 'USB_DP', 'LANE0_DP', 'LANE0_DN']);
    expect(classifyNetHeuristic('COLON1_DP', clockNetSet).signal_class).toBe('gpio');
    expect(classifyNetHeuristic('COLON2_DP', clockNetSet).signal_class).toBe('gpio');
    expect(classifyNetHeuristic('USB_DP', clockNetSet).signal_class).toBe('diff_pair');
    expect(classifyNetHeuristic('LANE0_DP', clockNetSet).signal_class).toBe('diff_pair');

    // 2. Trunk (2 anchors) connected, but 3rd pad on VCC_5V left open -> trunk_verified=true, full_verified=false, critical fails!
    const u1 = makePart('U1', 8, 15, [
      makePin('U1', 1, 'VCC_5V', 8, 13),
      makePin('U1', 2, 'GND', 8, 17, { layer: 12 }),
    ]);
    const u2 = makePart('U2', 32, 15, [
      makePin('U2', 1, 'VCC_5V', 32, 13),
      makePin('U2', 2, 'GND', 32, 17, { layer: 12 }),
    ]);
    const cTail = makePart('C99', 38, 25, [
      makePin('C99', 1, 'VCC_5V', 38, 25),
      makePin('C99', 2, 'GND', 38, 27, { layer: 12 }),
    ], { hw: 0.6, hh: 0.4 });
    const fourLayers = [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 15, name: 'GND', signal: false },
      { id: 16, name: 'PWR', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ];
    const scPartial = makeScene([u1, u2, cTail], { w: 48, h: 32, copperLayers: fourLayers });
    const placed = [
      { blockId: 'L', partsWorld: [{ ref: 'U1', id: 'U1', xMm: 8, yMm: 15, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
      { blockId: 'R', partsWorld: [{ ref: 'U2', id: 'U2', xMm: 32, yMm: 15, layer: 1, rotationDeg: 0 }, { ref: 'C99', id: 'C99', xMm: 38, yMm: 25, layer: 1, rotationDeg: 0 }], localTracksWorld: [], localViasWorld: [] },
    ];
    // Solver connects ONLY U1.1 <-> U2.1 (the 2 anchor pads via L16 + vias), leaving C99.1 open!
    const trunkOnlyRes = await runPowerReturnTrial(
      { scene: scPartial, placed, criticalPowerNets: ['VCC_5V'], budgetMs: 4000 },
      async () => ({
        patch: {
          addTracks: [{ net: 'VCC_5V', layer: 1, widthMm: 0.35, pointsMm: [[8, 13], [32, 13]] }],
          addVias: [],
        },
        unresolved: [],
      }),
    );
    expect(trunkOnlyRes.summary.power.trunk_verified_rails).toEqual(['VCC_5V']);
    expect(trunkOnlyRes.summary.power.full_verified_rails).toEqual([]);
    expect(trunkOnlyRes.summary.power.full_open_connections).toBe(1);
    expect(trunkOnlyRes.summary.power.rail_details[0]).toMatchObject({
      net: 'VCC_5V',
      total_pads: 3,
      anchor_pads: 2,
      trunk_verified: true,
      full_verified: false,
      full_open_connections: 1,
    });
    expect(trunkOnlyRes.summary.hard_errors.some((e) => e.includes('整网未全通'))).toBe(true);
    expect(trunkOnlyRes.summary.gnd_return.evidence_level).toBe('plane_geometry_probe');

    // 3. Passing ONLY critical_power_nets: ['MISSING_RAIL'] MUST produce hard_error (never skip as 0 gap!)
    const missingCrit = await runPowerReturnTrial(
      { scene: scPartial, placed, criticalPowerNets: ['MISSING_RAIL'], budgetMs: 4000 },
      async () => ({ patch: { addTracks: [], addVias: [] }, unresolved: [] }),
    );
    expect(missingCrit.summary.power.unverified_rails).toEqual([{ net: 'MISSING_RAIL', reason: 'missing_from_scene' }]);
    expect(missingCrit.summary.hard_errors.some((e) => e.includes('MISSING_RAIL'))).toBe(true);

    // 4. Reproduces probe-v48-checkpoints.mjs: `critical-only` ('CUSTOM') + 2L GND copper persisted & replayed!
    const ws = makeTmp('v49-ckpt-');
    const pL = makePart('U1', 8, 15, [
      makePin('U1', 1, 'SIG1', 8, 12.5),
      makePin('U1', 2, 'CUSTOM', 8, 15),
      makePin('U1', 3, 'GND', 8, 17.5, { layer: 12 }),
    ], { hw: 1.5, hh: 3.5 });
    const pR = makePart('U2', 32, 15, [
      makePin('U2', 1, 'SIG1', 32, 12.5),
      makePin('U2', 2, 'CUSTOM', 32, 15),
      makePin('U2', 3, 'GND', 32, 17.5, { layer: 12 }),
    ], { hw: 1.5, hh: 3.5 });
    const sc2L = makeScene([pL, pR], { w: 48, h: 32 }); // 2-layer board!
    const dir = path.join(ws, '.eda-agent', 'pcb-blocks');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'BLK_L.json'), JSON.stringify(synthesizePassiveArrayBlock(sc2L, { blockId: 'BLK_L', refs: ['U1'] })));
    fs.writeFileSync(path.join(dir, 'BLK_R.json'), JSON.stringify(synthesizePassiveArrayBlock(sc2L, { blockId: 'BLK_R', refs: ['U2'] })));

    const svc = createBlockFirstService({ patchService: { resolveLockedRefs: () => new Set() } });
    const preview = await svc.packBlocks({
      workspaceDir: ws,
      sceneOverride: sc2L,
      apply: false,
      include_local_copper_visual: false,
      options: { useMacroPrior: false, style: 'compact_flow' },
      joint_escape: {
        nets: ['SIG1'],
        include_power_return: true,
        // Notice: ONLY critical_power_nets passed, NO power_nets!
        critical_power_nets: ['CUSTOM'],
        layers: [1, 2],
        budget_ms: 12000,
      },
    });
    expect(preview.ok).toBe(true);
    expect(preview.diagnostics.power_return.power.rails_requested).toContain('CUSTOM');
    expect(preview.diagnostics.power_return.power.full_verified_rails).toContain('CUSTOM');
    expect(preview.diagnostics.power_return.gnd_return.evidence_level).toBe('saved_copper_verified');
    const previewCustomSegs = (preview.patch.addTracks ?? []).filter((t) => t.net === 'CUSTOM').length;
    const previewGndSegs = (preview.patch.addTracks ?? []).filter((t) => t.net === 'GND').length;
    expect(previewCustomSegs).toBeGreaterThan(0);
    expect(previewGndSegs).toBeGreaterThan(0);

    // Replay checkpoint must carry the EXACT same CUSTOM & GND segments!
    const ckptId = preview.diagnostics.joint_escape.checkpoint_id;
    expect(ckptId).toBeDefined();
    const replay = await svc.packBlocks({
      workspaceDir: ws,
      sceneOverride: sc2L,
      apply: false,
      include_local_copper_visual: false,
      joint_escape_id: ckptId,
    });
    expect(replay.ok).toBe(true);
    expect((replay.patch.addTracks ?? []).filter((t) => t.net === 'CUSTOM').length).toBe(previewCustomSegs);
    expect((replay.patch.addTracks ?? []).filter((t) => t.net === 'GND').length).toBe(previewGndSegs);
  }, 45000);

  test('T4 (P1-1). physicalPlan opening demand directly expands Stage 1 IC bus bank routing streets & column gaps', () => {
    const makeIc = (ref, cx, nets) =>
      makePart(
        ref,
        cx,
        10,
        nets.map((n, i) => makePin(ref, i + 1, n, cx - 1 + (i % 3), i < 3 ? 12 : 8)),
        { hw: 2.5, hh: 2.5 },
      );
    const parts = [
      makeIc('U1', 5, ['N1', 'N2', 'N3', 'N4', 'VCC', 'GND']),
      makeIc('U2', 15, ['N1', 'N2', 'N5', 'N6', 'VCC', 'GND']),
      makeIc('U3', 25, ['N3', 'N4', 'N7', 'N8', 'VCC', 'GND']),
      makeIc('U4', 35, ['N5', 'N6', 'N7', 'N8', 'VCC', 'GND']),
    ];
    const sc = makeScene(parts, { w: 80, h: 60 });

    const tightBlock = synthesizeIcBusBankBlock(sc, {
      blockId: 'DEC',
      refs: ['U1', 'U2', 'U3', 'U4'],
      params: { rows: 2 },
      physicalOrder: { opening: { signal: 2, power: 0, ground: 0, sensitive: 0, need_mm: 0.6 } },
    });
    const wideBlock = synthesizeIcBusBankBlock(sc, {
      blockId: 'DEC',
      refs: ['U1', 'U2', 'U3', 'U4'],
      params: { rows: 2 },
      physicalOrder: { opening: { signal: 24, power: 2, ground: 1, sensitive: 0, need_mm: 9.0 } },
    });

    const tightV = tightBlock.variants.find((v) => v.variantId === tightBlock.activeVariantId);
    const wideV = wideBlock.variants.find((v) => v.variantId === wideBlock.activeVariantId);
    expect(wideV.aabb.height).toBeGreaterThan(tightV.aabb.height + 1.5);
    expect(wideV.aabb.width).toBeGreaterThan(tightV.aabb.width + 0.5);
  });

  test('T5 (P1-2). Layout-bound failure memory prevents cross-layout pollution, schedules power_first -> rollback_and_reorder, and detects silent endpoint drift', () => {
    const cfg = controlConfig(
      { max_trials: 8, allow_geometry_actions: true, allow_outline_compare: true },
      { nets: ['N1', 'N2', 'N3', 'N4', 'N5', 'N6'] },
      {},
      [],
      ['L', 'R'],
    );
    let c = createControl('snap-v49-rb', cfg);

    // Trial 1 (signal_first on Layout A): power incomplete (no seal) -> next trial MUST be `power_first`!
    const p1 = nextTrial(c);
    expect(p1.kind).toBe('baseline');
    c = decide(c, p1, {
      eligible: true,
      checkpoint_id: 'je_sig_1',
      layout_fingerprint: 'layout_A',
      order_mode: 'signal_first',
      cause: 'power_incomplete',
      nets: ['VCC_5V'],
      unverified: [],
      blockers: [],
      timed_out: false,
      power_return: {
        power: { status: 'partial', rails_requested: ['VCC_5V'], rails_verified: [], open_rails: ['VCC_5V'], open_connections: 1, verified_connections: 103, trunk_verified_rails: ['VCC_5V'], trunk_open_connections: 0, full_verified_rails: [], full_open_rails: ['VCC_5V'], full_open_connections: 1, unverified_rails: [], rail_details: [], sealed_power_pads: [], rejected: [], added_segments: 10, added_vias: 2, elapsed_ms: 50, timed_out: false },
        gnd_return: { mode: 'plane_4l_plus', status: 'verified', evidence_level: 'plane_geometry_probe', modules_checked: 2, gnd_islands: 1, disconnected_modules: [], missing_return_via_pockets: [], isolated_gnd_pads: [], plane_slot_cuts: 0, added_segments: 0, added_vias: 0, persisted_segments: 0, persisted_vias: 0, elapsed_ms: 5, timed_out: false },
        hard_errors: [],
        elapsed_ms: 55,
      },
      score: { board_open: 443, scope_open: 0, scope_total: 6, power_open: 1, return_disconnected: 0, tight_gaps: 0, open_span_mm: 5, length_mm: 50, vias: 10, elapsed_ms: 500 },
    });

    const p2 = nextTrial(c);
    expect(p2.kind).toBe('power_first');
    expect(p2.joint.order_mode).toBe('power_first');

    // Trial 2 (power_first on Layout A): power_done saved (`je_pwr_A`), but N5 & N6 fail due to order conflict!
    c = decide(c, p2, {
      eligible: true,
      checkpoint_id: 'je_pf_A',
      power_checkpoint_id: 'je_pwr_A',
      layout_fingerprint: 'layout_A',
      order_mode: 'power_first',
      cause: 'order_conflict',
      nets: ['N5', 'N6'],
      real_failed_nets: ['N5', 'N6'],
      timeout_unattempted_nets: ['N4'],
      unverified: [],
      blockers: [],
      timed_out: false,
      score: { board_open: 456, scope_open: 2, scope_total: 6, power_open: 0, return_disconnected: 0, tight_gaps: 0, open_span_mm: 10, length_mm: 55, vias: 12, elapsed_ms: 500 },
    });

    // Trial 3 MUST be `rollback_and_reorder` pointing to `je_pwr_A`, promoting ONLY real_failed_nets ['N5', 'N6'] (NOT timeout skip N4)!
    const p3 = nextTrial(c);
    expect(p3.kind).toBe('rollback_and_reorder');
    expect(p3.rollback_to_checkpoint_id).toBe('je_pwr_A');
    expect(p3.joint.first_nets.L).toEqual(['N5', 'N6']);

    // Layout isolation proof: asking for priority nets on a DIFFERENT layout_B returns [] (never copies layout_A's N5/N6!)
    expect(selectLayoutBoundPriorityNets(c, 'layout_A', cfg.joint.nets)).toEqual(['N5', 'N6']);
    expect(selectLayoutBoundPriorityNets(c, 'layout_B', cfg.joint.nets)).toEqual([]);

    // Silent endpoint drift proof: both snapshots have 1 open non-GND net, yet SUt1 reopened while TM_MMU2 closed!
    const ws = makeTmp('v49-drift-');
    const scBase = makeScene([
      makePart('U1', 5, 10, [makePin('U1', 1, 'SUt1', 5, 10), makePin('U1', 2, 'TM_MMU2', 5, 14)]),
      makePart('U2', 20, 10, [makePin('U2', 1, 'SUt1', 20, 10), makePin('U2', 2, 'TM_MMU2', 20, 14)]),
    ]);
    const sc1 = { ...scBase, tracks: [{ id: 't1', net: 'SUt1', layer: 1, widthNm: nm(0.15), a: xy(5, 10), b: xy(20, 10) }] };
    const sc2 = { ...scBase, tracks: [{ id: 't2', net: 'TM_MMU2', layer: 1, widthNm: nm(0.15), a: xy(5, 14), b: xy(20, 14) }] };
    const m1 = measureRouting(sc1, true);
    const m2 = measureRouting(sc2, true);
    expect(m1.metrics.non_gnd).toBe(1);
    expect(m2.metrics.non_gnd).toBe(1);
    observeLiveEndpointDrift(ws, m1, { persist: true });
    const drift = observeLiveEndpointDrift(ws, m2, { persist: true });
    expect(drift.reopened_endpoints.length).toBe(1);
    expect(drift.reopened_endpoints[0].net).toBe('SUt1');
  });

  test('T6 (P1-3). Root-cause scheduler reaches reshape_block & rounded_rect compare_outline without order-swap stall, and auto-triggers route_intra_block once cross-block passes', () => {
    // Reproduces replay-clock-v48-workflow.mjs rounded_rect geometry failure simulation!
    const roundedPoly = parseEasyEdaPolygonSourceNm([
      'R',
      mmToMil(0),
      mmToMil(0),
      mmToMil(120),
      mmToMil(80),
      0,
      mmToMil(4),
    ]).points;
    const board = box(0, -80, 120, 0);
    const ctx = {
      board,
      outlineMissing: false,
      boardOutlineKind: 'rounded_rect',
      boardPolygon: roundedPoly,
      boardHoles: [[xy(10, -10), xy(14, -10), xy(14, -14), xy(10, -14)]],
    };
    const cfg = controlConfig(
      { max_trials: 5, allow_geometry_actions: true, allow_outline_compare: true },
      { nets: ['A', 'B', 'C'] },
      { edgeClearanceMm: 2 },
      [],
      ['T3-decoder', 'T4-display'],
    );
    let c = createControl('snap-v49-round', { ...cfg, autoRounds: true });
    const actions = [];
    let outlineProp;
    for (let i = 0; i < 5; i++) {
      const p = nextTrial(c, ctx);
      if (!p) break;
      actions.push(p.kind);
      if (p.kind === 'compare_outline') outlineProp = p.outline_proposal;
      c = decide(c, p, {
        ...failedTrial('geometry congested', 'geometry'),
        reshape_target: { blockId: 'T3-decoder', mode: 'wider_street' },
      });
    }
    // Geometry failure MUST go straight to reshape_block & rounded_rect compare_outline — ZERO wasted change_order/reverse_priority!
    expect(actions).toContain('reshape_block');
    expect(actions).toContain('compare_outline');
    expect(actions).not.toContain('change_order');
    expect(actions).not.toContain('reverse_priority');
    expect(outlineProp.kind).toBe('rounded_rect');
    expect(outlineProp.cornerRadiusMm).toBeCloseTo(4, 0);
    expect(outlineProp.preserveHoles).toBe(true);
    expect(outlineProp.originY).toBe(-outlineProp.height);

    // Cross-block + power 100% done with remaining intra-block non-GND opens -> auto-schedules `route_intra_block`!
    let c2 = createControl('snap-v49-intra', { ...cfg, autoRounds: true });
    const b1 = nextTrial(c2, ctx);
    c2 = decide(c2, b1, {
      eligible: true,
      stage: 'cross_block',
      checkpoint_id: 'je_cross_done',
      layout_fingerprint: 'fp_clock',
      cause: 'verified',
      nets: [],
      unverified: [],
      blockers: [],
      timed_out: false,
      intra_block_plan: {
        total_open_non_gnd: 442,
        candidate_nets: ['SEG1_A', 'SEG1_B', 'DEC_X1'],
        by_block: [{ blockId: 'T4-display', nets: ['SEG1_A', 'SEG1_B'], open_connections: 179 }],
      },
      score: { board_open: 442, scope_open: 0, scope_total: 3, power_open: 0, return_disconnected: 0, tight_gaps: 0, open_span_mm: 20, length_mm: 100, vias: 10, elapsed_ms: 500 },
    });
    const b2 = nextTrial(c2, ctx);
    expect(b2).toBeDefined();
    expect(b2.kind).toBe('route_intra_block');
    expect(b2.parent_checkpoint_id).toBe('je_cross_done');
    expect(b2.intra_block_nets).toEqual(['DEC_X1', 'SEG1_A', 'SEG1_B']);

    // Verify offload.ts preserves V49 fields cleanly
    const off = buildOffloadedJsonSummary(
      'eda_pcb_block_pack',
      {
        ok: true,
        diagnostics: {
          power_return: {
            power: { status: 'verified', rails_requested: ['VCC_5V'], rails_verified: ['VCC_5V'], trunk_verified_rails: ['VCC_5V'], trunk_open_connections: 0, full_verified_rails: ['VCC_5V'], full_open_connections: 0, open_rails: [], open_connections: 0, sealed_power_pads: [], added_segments: 4, added_vias: 1, timed_out: false },
            gnd_return: { mode: 'trunk_2l', status: 'verified', evidence_level: 'saved_copper_verified', gnd_net: 'GND', gnd_islands: 1, disconnected_modules: [], missing_return_via_pockets: [], isolated_gnd_pads: [], plane_slot_cuts: 0, persisted_segments: 2, persisted_vias: 0 },
            hard_errors: [],
            elapsed_ms: 12,
          },
          routing_control: controlReceipt(c2, false, ctx),
        },
      },
      { path: 'off.yaml' },
    );
    expect(off.diagnostics.power_return.power.full_verified_rails).toEqual(['VCC_5V']);
    expect(off.diagnostics.power_return.gnd_return.evidence_level).toBe('saved_copper_verified');
    expect(off.diagnostics.routing_control.next).toBe('route_intra_block');
    expect(off.diagnostics.routing_control.intra_block_plan.total_open_non_gnd).toBe(442);
  });
});
