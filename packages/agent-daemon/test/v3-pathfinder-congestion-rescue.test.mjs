import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'pcb-v3-pf' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const { route3DWithRustWorker, parseRoute3DFrame, shutdownRustWorker } = await use('rustCoreBridge');
const {
  extractCongestionHotspots,
  evaluatePlacementRescueGate,
  evaluateCopperReleaseGate,
  buildGlobalGuideDeltaV1,
  applyGlobalGuideDeltaV1,
  buildGuideDeltaV2,
  applyGuideDeltaV2,
  lowerGuidesV2ToRouteHints,
} = await use('congestionRescue');
const { formatVoxelMapForLlm } = await use('voxelPlanService');

// Uses default production release `eda-core-cli.exe`!

test.after(() => {
  shutdownRustWorker();
});

function box(cx, cy, hw, hh) {
  return {
    minXNm: cx - hw,
    minYNm: cy - hh,
    maxXNm: cx + hw,
    maxYNm: cy + hh,
  };
}

test('Rust ROUTE3D IPC: legal 1.43x parallel tracks finish in 1 pass without false congestion', async () => {
  const window = { minXNm: 0, minYNm: 0, maxXNm: 6_000_000, maxYNm: 4_000_000 };
  const p1a = { xNm: 1_000_000, yNm: 1_500_000 };
  const p1b = { xNm: 5_000_000, yNm: 1_500_000 };
  const p2a = { xNm: 1_000_000, yNm: 2_000_000 };
  const p2b = { xNm: 5_000_000, yNm: 2_000_000 };

  const res = await route3DWithRustWorker(
    {
      gridNm: 100_000,
      trackWidthNm: 200_000,
      clearanceNm: 150_000,
      viaHoleNm: 250_000,
      viaDiameterNm: 450_000,
      allowVias: false,
      layers: [1],
      window,
      usable: window,
      obstacles: [],
      existingLines: [],
      pads: [
        { id: 'P1A', net: 'N1', layer: 1, center: p1a, bounds: box(p1a.xNm, p1a.yNm, 120_000, 120_000) },
        { id: 'P1B', net: 'N1', layer: 1, center: p1b, bounds: box(p1b.xNm, p1b.yNm, 120_000, 120_000) },
        { id: 'P2A', net: 'N2', layer: 1, center: p2a, bounds: box(p2a.xNm, p2a.yNm, 120_000, 120_000) },
        { id: 'P2B', net: 'N2', layer: 1, center: p2b, bounds: box(p2b.xNm, p2b.yNm, 120_000, 120_000) },
      ],
      connections: [
        {
          id: 'N1_c', net: 'N1', fromLayer: 1, toLayer: 1, fromPt: p1a, toPt: p1b,
          fromBounds: box(p1a.xNm, p1a.yNm, 120_000, 120_000),
          toBounds: box(p1b.xNm, p1b.yNm, 120_000, 120_000),
          priority: 10,
        },
        {
          id: 'N2_c', net: 'N2', fromLayer: 1, toLayer: 1, fromPt: p2a, toPt: p2b,
          fromBounds: box(p2a.xNm, p2a.yNm, 120_000, 120_000),
          toBounds: box(p2b.xNm, p2b.yNm, 120_000, 120_000),
          priority: 10,
        },
      ],
    },
  );

  assert.equal(res.unresolved.length, 0);
  assert.equal(res.iterationsUsed, 1);
  assert.equal(res.congestionV2, undefined);
  assert.ok(res.verification && res.verification.complete && res.verification.conflicts === 0 && res.verification.spacingPass);

  const gate = evaluatePlacementRescueGate({
    totalConnections: 2,
    unresolved: res.unresolved,
    congestionV2: res.congestionV2,
    verification: res.verification,
    parts: [],
  });
  assert.equal(gate.state, 'verified_clean');
});

test('Rust ROUTE3D IPC: 8-round PathFinder breaks corridor deadlock & emits congestionV2 on unroutable tunnel', async () => {
  // 1) Deadlocked corridor resolved cleanly via PathFinder
  const win1 = { minXNm: 0, minYNm: 0, maxXNm: 10_000_000, maxYNm: 8_000_000 };
  const sFrom = { xNm: 3_500_000, yNm: 3_000_000 };
  const sTo = { xNm: 6_500_000, yNm: 3_000_000 };
  const lFrom = { xNm: 1_500_000, yNm: 1_500_000 };
  const lTo = { xNm: 8_500_000, yNm: 1_500_000 };

  const solved = await route3DWithRustWorker(
    {
      gridNm: 100_000,
      trackWidthNm: 200_000,
      clearanceNm: 150_000,
      viaHoleNm: 250_000,
      viaDiameterNm: 450_000,
      allowVias: false,
      layers: [1],
      window: win1,
      usable: win1,
      obstacles: [
        { layer: 1, net: '', bounds: { minXNm: 0, minYNm: 3_600_000, maxXNm: 2_800_000, maxYNm: 8_000_000 } },
        { layer: 1, net: '', bounds: { minXNm: 7_200_000, minYNm: 3_600_000, maxXNm: 10_000_000, maxYNm: 8_000_000 } },
        { layer: 1, net: '', bounds: { minXNm: 4_700_000, minYNm: 3_600_000, maxXNm: 5_300_000, maxYNm: 5_400_000 } },
        { layer: 1, net: '', bounds: { minXNm: 4_700_000, minYNm: 0, maxXNm: 5_300_000, maxYNm: 2_500_000 } },
      ],
      existingLines: [],
      pads: [
        { id: 'SA', net: 'SHORT', layer: 1, center: sFrom, bounds: box(sFrom.xNm, sFrom.yNm, 150_000, 150_000) },
        { id: 'SB', net: 'SHORT', layer: 1, center: sTo, bounds: box(sTo.xNm, sTo.yNm, 150_000, 150_000) },
        { id: 'LA', net: 'LONG', layer: 1, center: lFrom, bounds: box(lFrom.xNm, lFrom.yNm, 150_000, 150_000) },
        { id: 'LB', net: 'LONG', layer: 1, center: lTo, bounds: box(lTo.xNm, lTo.yNm, 150_000, 150_000) },
      ],
      connections: [
        {
          id: 'SHORT_c', net: 'SHORT', fromLayer: 1, toLayer: 1, fromPt: sFrom, toPt: sTo,
          fromBounds: box(sFrom.xNm, sFrom.yNm, 150_000, 150_000),
          toBounds: box(sTo.xNm, sTo.yNm, 150_000, 150_000),
          priority: 10,
        },
        {
          id: 'LONG_c', net: 'LONG', fromLayer: 1, toLayer: 1, fromPt: lFrom, toPt: lTo,
          fromBounds: box(lFrom.xNm, lFrom.yNm, 150_000, 150_000),
          toBounds: box(lTo.xNm, lTo.yNm, 150_000, 150_000),
          priority: 10,
        },
      ],
    },
  );
  assert.equal(solved.unresolved.length, 0);
  assert.ok(solved.iterationsUsed >= 2);
  assert.ok(solved.verification && solved.verification.complete && solved.verification.conflicts === 0);

  // 2) Truly unroutable 1-track bottleneck -> must stream congestionV2 RLE back to TS -> triggers Stage 3 nudge gate
  const win2 = { minXNm: 0, minYNm: 0, maxXNm: 8_000_000, maxYNm: 6_000_000 };
  const a0 = { xNm: 1_500_000, yNm: 2_500_000 };
  const a1 = { xNm: 6_500_000, yNm: 2_500_000 };
  const b0 = { xNm: 1_500_000, yNm: 3_500_000 };
  const b1 = { xNm: 6_500_000, yNm: 3_500_000 };
  const jammed = await route3DWithRustWorker(
    {
      gridNm: 100_000,
      trackWidthNm: 200_000,
      clearanceNm: 150_000,
      viaHoleNm: 250_000,
      viaDiameterNm: 450_000,
      allowVias: false,
      layers: [1],
      window: win2,
      usable: win2,
      obstacles: [
        { layer: 1, net: '', bounds: { minXNm: 3_600_000, minYNm: 0, maxXNm: 4_400_000, maxYNm: 2_550_000 } },
        { layer: 1, net: '', bounds: { minXNm: 3_600_000, minYNm: 3_450_000, maxXNm: 4_400_000, maxYNm: 6_000_000 } },
      ],
      existingLines: [],
      pads: [
        { id: 'A0', net: 'NA', layer: 1, center: a0, bounds: box(a0.xNm, a0.yNm, 150_000, 150_000) },
        { id: 'A1', net: 'NA', layer: 1, center: a1, bounds: box(a1.xNm, a1.yNm, 150_000, 150_000) },
        { id: 'B0', net: 'NB', layer: 1, center: b0, bounds: box(b0.xNm, b0.yNm, 150_000, 150_000) },
        { id: 'B1', net: 'NB', layer: 1, center: b1, bounds: box(b1.xNm, b1.yNm, 150_000, 150_000) },
      ],
      connections: [
        {
          id: 'NA_c', net: 'NA', fromLayer: 1, toLayer: 1, fromPt: a0, toPt: a1,
          fromBounds: box(a0.xNm, a0.yNm, 150_000, 150_000),
          toBounds: box(a1.xNm, a1.yNm, 150_000, 150_000),
          priority: 10,
        },
        {
          id: 'NB_c', net: 'NB', fromLayer: 1, toLayer: 1, fromPt: b0, toPt: b1,
          fromBounds: box(b0.xNm, b0.yNm, 150_000, 150_000),
          toBounds: box(b1.xNm, b1.yNm, 150_000, 150_000),
          priority: 10,
        },
      ],
    },
  );
  assert.equal(jammed.unresolved.length, 1);
  assert.ok(jammed.verification && jammed.verification.complete && jammed.verification.conflicts === 0);
  assert.ok(jammed.congestionV2 && jammed.congestionV2.runs.length > 0);
  assert.equal(jammed.congestionV2.complete, true);
  assert.ok(jammed.congestionV2.runs.some((r) => r.overflow > 0));
  assert.ok(jammed.congestionV2.runs.some((r) => (r.endpointSeed ?? 0) > 0));

  const hotspots = extractCongestionHotspots(jammed.congestionV2);
  assert.ok(hotspots.length >= 1);

  const gate = evaluatePlacementRescueGate({
    totalConnections: 2,
    unresolved: jammed.unresolved,
    congestionV2: jammed.congestionV2,
    parts: [
      {
        ref: 'R_BLOCK',
        layer: 1,
        boundsNm: { minXNm: 3_600_000, minYNm: 3_450_000, maxXNm: 4_400_000, maxYNm: 4_400_000 },
        moveable: true,
      },
    ],
  });
  assert.equal(gate.state, 'suggest_part_nudge');
  assert.equal(gate.nudgeProposals.length, 1);
  assert.equal(gate.nudgeProposals[0].ref, 'R_BLOCK');
});

test('6-state Placement Rescue gate covers all remaining evidence states & delta_v1 round-trips losslessly', () => {
  const sampleHm = {
    originXNm: 0,
    originYNm: 0,
    pitchNm: 100_000,
    shapeZyx: [1, 40, 40],
    layers: [1],
    round: 8,
    runs: [{ z: 0, y: 20, x0: 15, len: 5, overflow: 1, history: 48, age: 3 }],
  };

  // 1. unroutable_hard_pin
  const pinBlocked = evaluatePlacementRescueGate({
    totalConnections: 4,
    unresolved: [{ connId: 'c1', net: 'SDA', reason: '[BlockedAnchor] 起点焊盘出口封堵' }],
    congestionV2: sampleHm,
    parts: [],
  });
  assert.equal(pinBlocked.state, 'unroutable_hard_pin');

  // 2. retry_guide_only (budget timeout)
  const budgetOnly = evaluatePlacementRescueGate({
    totalConnections: 4,
    unresolved: [{ connId: 'c2', net: 'CLK', reason: '[BudgetExceeded] 达到上限' }],
    congestionV2: sampleHm,
    parts: [],
  });
  assert.equal(budgetOnly.state, 'retry_guide_only');

  // 3. deferred_insufficient_evidence (no heatmap)
  const noEvidence = evaluatePlacementRescueGate({
    totalConnections: 4,
    unresolved: [{ connId: 'c3', net: 'SIG', reason: '[NoPath] 同层路径阻挡' }],
    parts: [],
  });
  assert.equal(noEvidence.state, 'deferred_insufficient_evidence');

  // 4. escalate_floorplan (high unresolved ratio hitting fixed anchor)
  const escalate = evaluatePlacementRescueGate({
    totalConnections: 2,
    unresolved: [{ connId: 'c4', net: 'BUS0', reason: '[NoPath] 拥塞' }],
    congestionV2: sampleHm,
    parts: [
      {
        ref: 'U1',
        layer: 1,
        boundsNm: { minXNm: 1_200_000, minYNm: 1_800_000, maxXNm: 2_400_000, maxYNm: 2_600_000 },
        moveable: false,
        isAnchor: true,
      },
    ],
  });
  assert.equal(escalate.state, 'escalate_floorplan');

  // 5. delta_v1 deterministic diff + lossless apply
  const prev = [
    { net: 'ADC_P', layer: 1, kind: 'corridor', boundsNm: box(1_000_000, 1_000_000, 500_000, 200_000) },
    { net: 'MCLK', layer: 2, kind: 'keepout', boundsNm: box(3_000_000, 2_000_000, 300_000, 300_000) },
  ];
  const next = [
    { net: 'ADC_P', layer: 1, kind: 'corridor', boundsNm: box(1_000_000, 1_000_000, 500_000, 200_000) },
    { net: 'ADC_N', layer: 1, kind: 'corridor', boundsNm: box(1_000_000, 1_600_000, 500_000, 200_000) },
  ];
  const delta = buildGlobalGuideDeltaV1(prev, next);
  assert.equal(delta.schema, 'delta_v1');
  assert.equal(delta.unchangedCount, 1);
  assert.equal(delta.removedKeys.length, 1);
  assert.ok(delta.removedKeys[0].startsWith('MCLK|2|keepout'));
  assert.equal(delta.upserted.length, 1);
  assert.ok(delta.upserted[0].key.startsWith('ADC_N|1|corridor'));

  const applied = applyGlobalGuideDeltaV1(prev, delta);
  assert.deepEqual(applied, [...next].sort((a, b) => a.net.localeCompare(b.net)));
});

test('Codex Round 1 audit regressions: single-cell centroid invariant to overflow, multi-cell corridor preserved, unverified conflict blocked', () => {
  // Regression 1 (Codex Audit #3): single-cell centroid MUST stay at (1050000, 1050000) whether overflow=0 or overflow=1!
  const hmOv0 = {
    originXNm: 0, originYNm: 0, pitchNm: 100_000, shapeZyx: [1, 20, 20], layers: [1], round: 2,
    runs: [{ z: 0, y: 10, x0: 10, len: 1, overflow: 0, history: 1, age: 1 }],
  };
  const hmOv1 = {
    originXNm: 0, originYNm: 0, pitchNm: 100_000, shapeZyx: [1, 20, 20], layers: [1], round: 2,
    runs: [{ z: 0, y: 10, x0: 10, len: 1, overflow: 1, history: 1, age: 1 }],
  };
  const hs0 = extractCongestionHotspots(hmOv0);
  const hs1 = extractCongestionHotspots(hmOv1);
  assert.deepEqual(hs0[0].centroidNm, { xNm: 1_050_000, yNm: 1_050_000 });
  assert.deepEqual(hs1[0].centroidNm, { xNm: 1_050_000, yNm: 1_050_000 });

  const partR1 = {
    ref: 'R1', layer: 1,
    boundsNm: { minXNm: 1_060_000, minYNm: 1_040_000, maxXNm: 1_080_000, maxYNm: 1_060_000 },
    moveable: true,
  };
  const g0 = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [{ connId: 'c1', net: 'N1', reason: '[NoPath]' }],
    congestionV2: hmOv0,
    parts: [partR1],
  });
  const g1 = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [{ connId: 'c1', net: 'N1', reason: '[NoPath]' }],
    congestionV2: hmOv1,
    parts: [partR1],
  });
  assert.equal(g0.nudgeProposals[0].dxNm, 500_000);
  assert.equal(g0.nudgeProposals[0].dyNm, 0);
  assert.equal(g1.nudgeProposals[0].dxNm, 500_000); // Must STILL push right, NOT flip downward!
  assert.equal(g1.nudgeProposals[0].dyNm, 0);

  // Pure endpoint heat (overflow=0) must NOT authorize nudge when requireOverflowForNudge=true
  const gStrict = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [{ connId: 'c1', net: 'N1', reason: '[NoPath]' }],
    congestionV2: hmOv0,
    parts: [partR1],
    requireOverflowForNudge: true,
  });
  assert.equal(gStrict.state, 'retry_guide_only');
  assert.equal(gStrict.nudgeProposals.length, 0);

  // Regression 2 (Codex Audit #2): multi-cell corridor on same (net, layer, kind) MUST NOT collapse 2 -> 1
  const multiCell = [
    { net: 'N', layer: 1, kind: 'corridor', boundsNm: { minXNm: 0, minYNm: 400_000, maxXNm: 100_000, maxYNm: 500_000 } },
    { net: 'N', layer: 1, kind: 'corridor', boundsNm: { minXNm: 300_000, minYNm: 100_000, maxXNm: 400_000, maxYNm: 200_000 } },
  ];
  const dMulti = buildGlobalGuideDeltaV1([], multiCell);
  assert.equal(dMulti.upserted.length, 2);
  const restored = applyGlobalGuideDeltaV1([], dMulti);
  assert.equal(restored.length, 2);

  // Regression 3 (Codex Audit #1): unresolved=[] with active overflow or finalConflictCount>0 MUST NOT return verified_clean
  const unverified = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [],
    congestionV2: hmOv1,
    parts: [],
  });
  assert.equal(unverified.state, 'deferred_insufficient_evidence');

  const conflicted = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [],
    finalConflictCount: 2,
    parts: [],
  });
  assert.equal(conflicted.state, 'retry_guide_only');

  // Regression 4 (Codex Round 2 §1.2 & §2.2):
  // (a) NaN / negative finalConflictCount must fail closed
  assert.equal(
    evaluatePlacementRescueGate({ totalConnections: 5, unresolved: [], finalConflictCount: -1, parts: [] }).state,
    'deferred_insufficient_evidence',
  );
  assert.equal(
    evaluatePlacementRescueGate({ totalConnections: 5, unresolved: [], finalConflictCount: Number.NaN, parts: [] }).state,
    'deferred_insufficient_evidence',
  );
  // (b) Truncated congestion/v2 (2049->2048) must NEVER authorize component nudge!
  const truncatedHm = { ...hmOv1, totalRuns: 2049, sentRuns: 2048, complete: false };
  const truncGate = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [{ connId: 'c1', net: 'N1', reason: '[NoPath]' }],
    congestionV2: truncatedHm,
    parts: [partR1],
  });
  assert.equal(truncGate.state, 'deferred_insufficient_evidence');
  assert.equal(truncGate.nudgeProposals.length, 0);
  // (c) E>0, O=0, H=255 pure endpoint heat near moveable part MUST yield 0 nudges when requireOverflowForNudge=true!
  const epOnlyHm = {
    originXNm: 0, originYNm: 0, pitchNm: 100_000, shapeZyx: [1, 20, 20], layers: [1], round: 3, complete: true,
    runs: [{ z: 0, y: 10, x0: 10, len: 1, overflow: 0, history: 255, age: 0, endpointSeed: 2 }],
  };
  const epGate = evaluatePlacementRescueGate({
    totalConnections: 5,
    unresolved: [{ connId: 'c1', net: 'N1', reason: '[NoPath]' }],
    congestionV2: epOnlyHm,
    parts: [partR1],
    requireOverflowForNudge: true,
  });
  assert.equal(epGate.nudgeProposals.length, 0);
});

test('V3.1 GuideDeltaV2: 65 round-trips (0..64 items), multi-cell preserve, and 10 fail-closed rejection invariants', () => {
  const mkGuide = (i, x0 = i * 100_000) => ({
    guideId: `g_${String(i).padStart(2, '0')}`,
    stageIndex: 0,
    itemIndex: i,
    scope: 'edge',
    edgeId: 'e1',
    net: 'N',
    kind: 'corridor',
    layer: 1,
    boundsNm: { minXNm: x0, minYNm: 0, maxXNm: x0 + 100_000, maxYNm: 100_000 },
  });
  const mkCtx = (s, mandatory = new Set()) => ({
    snapshotId: s.snapshotId,
    rulesHash: s.rulesHash,
    revision: s.revision,
    mandatory,
    validate: () => {},
    authorize: () => {},
  });

  // 1) 65 lossless round-trips (0..64 items in reversed input order)
  for (let n = 0; n <= 64; n++) {
    const base = { snapshotId: 'snap1', rulesHash: 'rh1', revision: 7, guides: [] };
    const target = Array.from({ length: n }, (_, i) => mkGuide(i));
    const delta = buildGuideDeltaV2(base, [...target].reverse());
    const next = applyGuideDeltaV2(base, delta, mkCtx(base));
    assert.equal(next.guides.length, n);
    assert.equal(next.revision, n === 0 ? 7 : 8);
    assert.deepEqual(next.guides, target);
  }

  // 2) Modify first cell of 2-cell corridor -> 1 upsert, 1 preserve, still 2 items
  const s0 = { snapshotId: 'snap1', rulesHash: 'rh1', revision: 7, guides: [mkGuide(0, 0), mkGuide(1, 300_000)] };
  const s1Target = [mkGuide(0, 50_000), mkGuide(1, 300_000)];
  const d1 = buildGuideDeltaV2(s0, s1Target);
  assert.equal(d1.upsert.length, 1);
  assert.deepEqual(d1.preserve, ['g_01']);
  const s1 = applyGuideDeltaV2(s0, d1, mkCtx(s0));
  assert.equal(s1.guides.length, 2);
  assert.equal(s1.revision, 8);

  // 3) 10 fail-closed rejection cases:
  // (a) Concurrent stale revision=7 race after s1 moved to revision=8
  assert.throws(() => applyGuideDeltaV2(s1, d1, mkCtx(s1)), /stale/);
  // (b) Snapshot mismatch
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, snapshotId: 'other' }, mkCtx(s0)), /stale/);
  // (c) rulesHash mismatch
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, rulesHash: 'other' }, mkCtx(s0)), /stale/);
  // (d) Duplicate preserve ID
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, preserve: ['g_01', 'g_01'] }, mkCtx(s0)), /duplicate/);
  // (e) Protected mandatory guide tampered/removed
  assert.throws(() => applyGuideDeltaV2(s0, d1, mkCtx(s0, new Set(['g_00']))), /protected/);
  // (f) Unknown remove ID
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, remove: ['g_99'] }, mkCtx(s0)), /bad-remove/);
  // (g) Preserve & upsert overlap
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, preserve: ['g_00', 'g_01'] }, mkCtx(s0)), /bad-preserve/);
  // (h) Omitted existing guide
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, preserve: [] }, mkCtx(s0)), /omitted/);
  // (i) Redundant identical upsert
  assert.throws(() => applyGuideDeltaV2(s0, { ...d1, upsert: [mkGuide(0, 0)] }, mkCtx(s0)), /redundant/);
  // (j) 65th item exceeds hard 64-guide ticket limit
  const baseEmpty = { snapshotId: 'snap1', rulesHash: 'rh1', revision: 0, guides: [] };
  const tooMany = Array.from({ length: 65 }, (_, i) => mkGuide(i));
  assert.throws(() => applyGuideDeltaV2(baseEmpty, buildGuideDeltaV2(baseEmpty, tooMany), mkCtx(baseEmpty)), /too-many/);
});

test('V3.1 Production Wiring: lowerGuidesV2ToRouteHints and formatVoxelMapForLlm surface verification + rescue_gate', () => {
  const hints = lowerGuidesV2ToRouteHints([
    {
      guideId: 'g_via',
      scope: 'net',
      net: 'SIG_A',
      kind: 'via',
      stageIndex: 1,
      itemIndex: 0,
      pointNm: { xNm: 1_500_000.4, yNm: 2_500_000.6 },
    },
    {
      guideId: 'g_cor',
      scope: 'edge',
      edgeId: 'e1',
      net: 'SIG_B',
      kind: 'corridor',
      layer: 2,
      stageIndex: 0,
      itemIndex: 0,
      boundsNm: { minXNm: 3_000_000, minYNm: 4_000_000, maxXNm: 1_000_000, maxYNm: 2_000_000 },
    },
    {
      guideId: 'g_ko',
      scope: 'global',
      kind: 'keepout',
      layer: 1,
      stageIndex: 2,
      itemIndex: 0,
      boundsNm: { minXNm: 500_000, minYNm: 500_000, maxXNm: 1_500_000, maxYNm: 1_500_000 },
      allowNet: 'GND',
    },
  ]);
  assert.equal(hints.length, 3);
  assert.deepEqual(hints[0], {
    kind: 'corridor',
    net: 'SIG_B',
    layer: 2,
    bounds: { minXNm: 1_000_000, minYNm: 2_000_000, maxXNm: 3_000_000, maxYNm: 4_000_000 },
  });
  assert.deepEqual(hints[1], {
    kind: 'keepout',
    layer: 1,
    bounds: { minXNm: 500_000, minYNm: 500_000, maxXNm: 1_500_000, maxYNm: 1_500_000 },
    allowNet: 'GND',
  });
  assert.deepEqual(hints[2], {
    kind: 'via',
    net: 'SIG_A',
    xNm: 1_500_000,
    yNm: 2_500_001,
  });

  const formatted = formatVoxelMapForLlm(
    {
      cellNm: 500_000,
      cols: 4,
      rows: 2,
      originXNm: 0,
      originYNm: 0,
      topYNm: 1_000_000,
      legend: [],
      traceLegend: [],
      viaPockets: [],
      layerGrids: [{ layerId: 1, rows: ['....', '....'] }],
    },
    {
      proposedTracks: 2,
      proposedVias: 0,
      unresolved: [],
      proposedNets: ['SIG_A'],
      activeHintsCount: 3,
      verification: {
        expectedEdges: 2,
        connectedEdges: 2,
        complete: true,
        conflicts: 1,
        conflictsLowerBound: 1,
        spacingPass: false,
        checkedPairs: 12,
      },
      rescueGate: {
        state: 'retry_guide_only',
        unresolvedCount: 0,
        totalConnections: 2,
        hotspots: [
          {
            layer: 1,
            boundsNm: { minXNm: 1_000_000, minYNm: 1_000_000, maxXNm: 1_500_000, maxYNm: 1_500_000 },
            centroidNm: { xNm: 1_250_000, yNm: 1_250_000 },
            peakHistory: 18,
            totalHistory: 36,
            peakOverflow: 2,
            totalOverflow: 4,
            cellCount: 2,
          },
        ],
        nudgeProposals: [],
        guideActions: ['Reroute around hotspot #1'],
        reason: 'Post-polish verification detected 1 conflict(s).',
      },
    },
  );
  assert.equal(formatted.routing_summary.verification.complete, true);
  assert.equal(formatted.routing_summary.verification.conflicts, 1);
  assert.equal(formatted.routing_summary.verification.spacing_pass, false);
  assert.equal(formatted.routing_summary.rescue_gate.state, 'retry_guide_only');
  assert.equal(formatted.routing_summary.rescue_gate.hotspots.length, 1);
  assert.deepEqual(formatted.routing_summary.rescue_gate.hotspots[0].center_mm, [1.25, 1.25]);
});

test('Wave-3 S4 实测 A & B: strict OK_ROUTE3D frame counts, scope conservation, and missing VERIFY_V1 rejection', () => {
  // 1) 实测 B: declared unresolved=1 in header yet missing UNRESOLVED line MUST throw!
  assert.throws(
    () => parseRoute3DFrame(['OK_ROUTE3D 0 0 1 1024 2'], 5),
    /Inconsistent ROUTE3D frame counts/,
  );

  // 2) 实测 A: 2-net scope narrowed to 1 net (unsupportedCount=1) -> NEVER verifiedForScope!
  const partialScope = evaluateCopperReleaseGate({
    engine: 'rust-3d',
    requestedConnections: 1,
    routedConnections: 1,
    unsupportedCount: 1,
    unresolvedCount: 0,
    proposedStrokesCount: 2,
    verification: {
      expectedEdges: 1,
      connectedEdges: 1,
      complete: true,
      conflicts: 0,
      conflictsLowerBound: 0,
      spacingPass: true,
      checkedPairs: 7,
    },
  });
  assert.equal(partialScope.verifiedForScope, false);
  assert.ok(partialScope.reasons.includes('unsupported:1'));

  // 3) 实测 A: empty scope (0 strokes) -> NEVER verifiedForScope AND NEVER canIssueCombinedDigest!
  const emptyScope = evaluateCopperReleaseGate({
    engine: 'rust-3d',
    requestedConnections: 0,
    routedConnections: 0,
    unsupportedCount: 2,
    unresolvedCount: 0,
    proposedStrokesCount: 0,
    verification: {
      expectedEdges: 0,
      connectedEdges: 0,
      complete: true,
      conflicts: 0,
      conflictsLowerBound: 0,
      spacingPass: true,
      checkedPairs: 0,
    },
  });
  assert.equal(emptyScope.verifiedForScope, false);
  assert.equal(emptyScope.canIssueCombinedDigest, false);

  // 4) 实测 B: rust-3d frame missing VERIFY_V1 -> NEVER verifiedForScope AND NEVER canIssueCombinedDigest!
  const missingVerify = evaluateCopperReleaseGate({
    engine: 'rust-3d',
    requestedConnections: 2,
    routedConnections: 2,
    unsupportedCount: 0,
    unresolvedCount: 0,
    proposedStrokesCount: 4,
  });
  assert.equal(missingVerify.verifiedForScope, false);
  assert.equal(missingVerify.canIssueCombinedDigest, false);
  assert.ok(missingVerify.reasons.includes('missing_verify_v1_frame'));

  // 5) Rescue gate rejects expectedEdges/connectedEdges mismatch against requested totalConnections!
  const mismatchGate = evaluatePlacementRescueGate({
    totalConnections: 2,
    unresolved: [],
    parts: [],
    verification: {
      expectedEdges: 1,
      connectedEdges: 1,
      complete: true,
      conflicts: 0,
      conflictsLowerBound: 0,
      spacingPass: true,
      checkedPairs: 7,
    },
  });
  assert.equal(mismatchGate.state, 'deferred_insufficient_evidence');
});
