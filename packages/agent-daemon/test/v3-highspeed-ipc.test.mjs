import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'pcb-v3-hs-ipc' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const {
  tuneSingleWithRustWorker,
  tuneDiffPairWithRustWorker,
  diagnoseBusWindowWithRustWorker,
  shutdownRustWorker,
} = await use('rustCoreBridge');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_OPT = process.env.EDA_CORE_TEST_BIN ? { binPath: process.env.EDA_CORE_TEST_BIN } : {};

test.after(() => {
  shutdownRustWorker();
});

test('V3.2 Rust IPC TUNE_SINGLE: vaults non-monotonically around isolated cavity island', async () => {
  const res = await tuneSingleWithRustWorker(
    {
      net: 'DQ0',
      start: { xNm: 1_000_000, yNm: 0 },
      end: { xNm: 11_000_000, yNm: 0 },
      targetLenNm: 16_000_000,
      tolNm: 250_000,
      maxCandidates: 12_000,
      zone: {
        bounds: { minXNm: 0, minYNm: -6_000_000, maxXNm: 12_000_000, maxYNm: 6_000_000 },
        layer: 1,
        refPlaneId: 2,
        widthNm: 200_000,
        selfGapNm: 200_000,
        obstacleClearanceNm: 150_000,
        miterNm: 150_000,
        stepNm: 250_000,
        heightStepNm: 100_000,
        obstacles: [
          { minXNm: 4_800_000, minYNm: 1_000_000, maxXNm: 7_200_000, maxYNm: 2_000_000 },
          { minXNm: 0, minYNm: -6_000_000, maxXNm: 12_000_000, maxYNm: -400_000 },
        ],
      },
    },
    BIN_OPT,
  );
  assert.ok(res.points.length >= 6);
  assert.ok(res.bumpsPlaced >= 1);
  assert.ok(res.totalLenLoNm >= 15_750_000 && res.totalLenHiNm <= 16_250_000);
  assert.ok(res.points.some((p) => p.yNm > 2_200_000), 'must vault above island at y=2.0mm');
});

test('V3.2 Rust IPC TUNE_DIFF: concentric 45-deg miter matches target with ~0 skew and >=90% coupling', async () => {
  const res = await tuneDiffPairWithRustWorker(
    {
      pairName: 'USB_DP_DM',
      posNet: 'USB_P',
      negNet: 'USB_N',
      posStart: { xNm: 1_000_000, yNm: 0 },
      posEnd: { xNm: 11_000_000, yNm: 0 },
      negStart: { xNm: 1_000_000, yNm: 400_000 },
      negEnd: { xNm: 11_000_000, yNm: 400_000 },
      targetLenNm: 13_600_000,
      tolNm: 150_000,
      maxSkewMm: 0.05,
      minEdgeGapMm: 0.15,
      maxEdgeGapMm: 0.25,
      minParallelRatio: 0.9,
      maxUncoupledSpanMm: 1.0,
      maxCandidates: 6000,
      zone: {
        bounds: { minXNm: 0, minYNm: -6_000_000, maxXNm: 12_000_000, maxYNm: 6_000_000 },
        layer: 1,
        refPlaneId: 2,
        widthNm: 200_000,
        selfGapNm: 200_000,
        obstacleClearanceNm: 150_000,
        miterNm: 150_000,
        stepNm: 250_000,
        heightStepNm: 100_000,
        obstacles: [],
      },
    },
    BIN_OPT,
  );
  assert.equal(res.commitReady, true);
  assert.ok(res.deltaLenMm < 0.005, `expected ~0 skew, got ${res.deltaLenMm}`);
  assert.ok(res.parallelRatio >= 0.9, `expected >=0.90 coupling, got ${res.parallelRatio}`);
  assert.ok(res.posPoints.length >= 6 && res.negPoints.length >= 6);
});

test('V3.2 Rust IPC BUS_DIAG: reproduces 2610.35601v1 Fig. 2 (3,1,4,2) bound=4 and catches diff polarity swap', async () => {
  const fig2 = await diagnoseBusWindowWithRustWorker(
    [
      { id: 'L1', net: 'L1', startRank: 0, endRank: 1, startLayer: 1, endLayer: 1 },
      { id: 'L2', net: 'L2', startRank: 1, endRank: 3, startLayer: 1, endLayer: 1 },
      { id: 'L3', net: 'L3', startRank: 2, endRank: 0, startLayer: 1, endLayer: 1 },
      { id: 'L4', net: 'L4', startRank: 3, endRank: 2, startLayer: 1, endLayer: 1 },
    ],
    [1, 2],
    BIN_OPT,
  );
  assert.equal(fig2.inversions.length, 3);
  assert.equal(fig2.lisLength, 2);
  assert.equal(fig2.twoLayerSameSideViaLowerBound, 4);
  assert.ok(
    fig2.mandatoryPrecedences.some(
      (p) => p.earlier[0] === 1 && p.earlier[1] === 2 && p.later[0] === 0 && p.later[1] === 2,
    ),
    'must enforce t23 < t13 precedence',
  );

  const pol = await diagnoseBusWindowWithRustWorker(
    [
      {
        id: 'DIFF_A',
        net: 'DIFF_A',
        startRank: 0,
        endRank: 0,
        startLayer: 1,
        endLayer: 1,
        isDiffPair: true,
        startPolarityCw: true,
        endPolarityCw: false,
      },
      { id: 'SE_B', net: 'SE_B', startRank: 1, endRank: 1, startLayer: 1, endLayer: 1 },
    ],
    [1, 2],
    BIN_OPT,
  );
  assert.deepEqual(pol.polaritySwapRequired, ['DIFF_A']);

  const rev3 = await diagnoseBusWindowWithRustWorker(
    [
      { id: 'L0', net: 'L0', startRank: 0, endRank: 2, startLayer: 1, endLayer: 1 },
      { id: 'L1', net: 'L1', startRank: 1, endRank: 1, startLayer: 1, endLayer: 1 },
      { id: 'L2', net: 'L2', startRank: 2, endRank: 0, startLayer: 1, endLayer: 1 },
    ],
    [1, 2],
    BIN_OPT,
  );
  assert.equal(rev3.inversions.length, 3);
  assert.equal(rev3.mandatoryPrecedences.length, 0);
  assert.deepEqual(rev3.disjunctiveTriples, [
    { middle: [0, 2], outerA: [0, 1], outerB: [1, 2] },
  ]);
});

test('V3.2+ Wave-4 S5 Rust IPC TUNE_SINGLE: solves asymmetric opposite-side split cavities', async () => {
  const res = await tuneSingleWithRustWorker(
    {
      net: 'SPLIT_CAV',
      start: { xNm: 1_000_000, yNm: 0 },
      end: { xNm: 11_000_000, yNm: 0 },
      targetLenNm: 15_297_056,
      tolNm: 5_000,
      maxCandidates: 50_000,
      zone: {
        bounds: { minXNm: 0, minYNm: -2_000_000, maxXNm: 12_000_000, maxYNm: 2_000_000 },
        layer: 1,
        refPlaneId: 2,
        widthNm: 200_000,
        selfGapNm: 200_000,
        obstacleClearanceNm: 150_000,
        miterNm: 150_000,
        stepNm: 250_000,
        heightStepNm: 100_000,
        obstacles: [
          { minXNm: 0, minYNm: 400_000, maxXNm: 2_400_000, maxYNm: 2_000_000 },
          { minXNm: 3_700_000, minYNm: 400_000, maxXNm: 12_000_000, maxYNm: 2_000_000 },
          { minXNm: 0, minYNm: -2_000_000, maxXNm: 7_400_000, maxYNm: -400_000 },
          { minXNm: 8_700_000, minYNm: -2_000_000, maxXNm: 12_000_000, maxYNm: -400_000 },
        ],
      },
    },
    BIN_OPT,
  );
  assert.equal(res.bumpsPlaced, 2);
  assert.ok(res.totalLenLoNm >= 15_292_056 && res.totalLenHiNm <= 15_302_056);
  assert.ok(res.points.some((p) => p.yNm > 1_000_000), 'must occupy upper cavity');
  assert.ok(res.points.some((p) => p.yNm < -1_000_000), 'must occupy lower cavity');
});
