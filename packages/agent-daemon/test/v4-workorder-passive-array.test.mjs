import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'v4-workorder-passive-array' });
test.after(() => loader.unregister());
const usePcb = (name) => loader.import('../src/pcb/' + name + '.ts', import.meta.url);

const {
  validateWorkOrderPartition,
  reconcileBriefVsPcb,
  regionAreaMm2,
} = await usePcb('macroWorkOrder');

const {
  extractPassiveChannels,
  planPassiveArrayLayout,
  isToroidPart,
  rotateOffset,
} = await usePcb('passiveArrayPlacer');

// ============================================================================
// Realistic Component Builders & 8-Channel SDR BPF Golden Fixture
// ============================================================================

/**
 * Physically authentic TI SN74CBT3253CPWR (TSSOP-16, 0.65 mm pitch, CCW pin numbering).
 * Standard 0° orientation: Pin 1 at SE (+2.9, -2.275) -> Pin 8 at NE (+2.9, +2.275) ->
 * Pin 9 at NW (-2.9, +2.275) -> Pin 16 at SW (-2.9, -2.275), so 1A(7)/2A(9) face North.
 * Passing `rotatePinTable180 = true` builds the alternate library 0° convention (Pin 1 at NW).
 */
function makeSn74cbt3253(ref, pinNets, { rotatePinTable180 = false } = {}) {
  const pitch = 0.65;
  const colX = 2.9;
  const yRows = Array.from({ length: 8 }, (_, k) => (-3.5 + k) * pitch); // S -> N

  const pinMeta = [
    // East column S -> N: pins 1..8
    { number: '1', name: '1OE#', dx: +colX, dy: yRows[0] },
    { number: '2', name: 'S1', dx: +colX, dy: yRows[1] },
    { number: '3', name: '1B4', dx: +colX, dy: yRows[2] },
    { number: '4', name: '1B3', dx: +colX, dy: yRows[3] },
    { number: '5', name: '1B2', dx: +colX, dy: yRows[4] },
    { number: '6', name: '1B1', dx: +colX, dy: yRows[5] },
    { number: '7', name: '1A', dx: +colX, dy: yRows[6] },
    { number: '8', name: 'GND', dx: +colX, dy: yRows[7] },
    // West column N -> S: pins 9..16
    { number: '9', name: '2A', dx: -colX, dy: yRows[7] },
    { number: '10', name: '2B1', dx: -colX, dy: yRows[6] },
    { number: '11', name: '2B2', dx: -colX, dy: yRows[5] },
    { number: '12', name: '2B3', dx: -colX, dy: yRows[4] },
    { number: '13', name: '2B4', dx: -colX, dy: yRows[3] },
    { number: '14', name: 'S0', dx: -colX, dy: yRows[2] },
    { number: '15', name: '2OE#', dx: -colX, dy: yRows[1] },
    { number: '16', name: 'VCC', dx: -colX, dy: yRows[0] },
  ];

  const pins = pinMeta.map((m) => {
    const pos = rotatePinTable180 ? rotateOffset(m.dx, m.dy, 180) : { x: m.dx, y: m.dy };
    return {
      number: m.number,
      name: m.name,
      net: pinNets[m.number] ?? '',
      dxMm: pos.x,
      dyMm: pos.y,
    };
  });

  return {
    ref,
    footprint: 'TSSOP-16_L5.0-W4.4-P0.65-LS6.4',
    value: 'SN74CBT3253CPWR',
    widthMm: 6.4,
    heightMm: 5.2,
    role: 'switch',
    addIntoBom: true,
    pins,
  };
}

function makeTwoPin(ref, net1, net2, opts = {}) {
  const widthMm = opts.widthMm ?? 2.0;
  const heightMm = opts.heightMm ?? 1.2;
  const span = opts.pinSpanMm ?? widthMm * 0.72;
  return {
    ref,
    footprint: opts.footprint ?? '0603',
    value: opts.value ?? '',
    widthMm,
    heightMm,
    role: opts.role ?? (ref.startsWith('L') ? 'inductor' : ref.startsWith('C') ? 'capacitor' : 'resistor'),
    isToroid: opts.isToroid,
    diameterMm: opts.diameterMm,
    dnp: opts.dnp,
    addIntoBom: opts.addIntoBom ?? (opts.dnp ? false : true),
    pins: [
      { number: '1', net: net1, dxMm: -span / 2, dyMm: 0 },
      { number: '2', net: net2, dxMm: +span / 2, dyMm: 0 },
    ],
  };
}

/**
 * Builds the complete 8-channel SDR BPF real-circuit fixture (based on V4 Ch.4):
 * - U9 (input switch) + U10 (output switch): SN74CBT3253CPWR 16-pin real pinout
 * - 4 x T50-2 13mm toroid 5th-order LC bands (L2, L4, L6, L8) on U9.2B1..2B4 <-> U10.1B1..1B4
 * - 4 x SMD 5th-order LC bands (L10, L12, L14, L16) on U9.1B1..1B4 <-> U10.2B1..2B4
 * - 8 x grey DNP compatible alternate inductors (L3, L5, L7, L9, L11, L13, L15, L17)
 * - Active VCC power pockets for U9 (FB1/C72) and U10 (FB2/C76)
 * - DNP RC decoupling & power-option groups (R24/C73-75, R28/C77-79), with R24 bridging A5V/A3V3
 * - ANT North in, BPF_OUT South out, A5V & BPF_S0/S1/OE1/OE2 East in
 */
function buildSdr8ChannelBpfFixture({
  regionBox = { minXMm: 0, minYMm: 0, maxXMm: 96, maxYMm: 58 },
  rotatePinTable180 = false,
} = {}) {
  const parts = [];
  const activeRefs = ['U9', 'U10'];
  const dnpRefs = [];

  // Bank wiring: U9.2B1..2B4 (pins 10..13) <-> U10.1B1..1B4 (pins 6..3) for 4 T50-2 toroid bands
  //              U9.1B1..1B4 (pins 6..3)   <-> U10.2B1..2B4 (pins 10..13) for 4 SMD bands
  const u9Nets = {
    '1': 'BPF_OE1',
    '2': 'BPF_S1',
    '3': 'SMD4_IN',
    '4': 'SMD3_IN',
    '5': 'SMD2_IN',
    '6': 'SMD1_IN',
    '7': 'ANT',
    '8': 'AGND',
    '9': 'ANT',
    '10': 'TOR1_IN',
    '11': 'TOR2_IN',
    '12': 'TOR3_IN',
    '13': 'TOR4_IN',
    '14': 'BPF_S0',
    '15': 'BPF_OE2',
    '16': 'U9_VCC',
  };
  const u10Nets = {
    '1': 'BPF_OE2',
    '2': 'BPF_S1',
    '3': 'TOR4_OUT',
    '4': 'TOR3_OUT',
    '5': 'TOR2_OUT',
    '6': 'TOR1_OUT',
    '7': 'BPF_OUT',
    '8': 'AGND',
    '9': 'BPF_OUT',
    '10': 'SMD1_OUT',
    '11': 'SMD2_OUT',
    '12': 'SMD3_OUT',
    '13': 'SMD4_OUT',
    '14': 'BPF_S0',
    '15': 'BPF_OE1',
    '16': 'U10_VCC',
  };

  parts.push(makeSn74cbt3253('U9', u9Nets, { rotatePinTable180 }));
  parts.push(makeSn74cbt3253('U10', u10Nets, { rotatePinTable180 }));

  // 4 x T50-2 Toroid 5th-order LC channels: L2, L4, L6, L8 (+ DNP compatible L3, L5, L7, L9)
  let capNum = 10;
  for (let b = 1; b <= 4; b++) {
    const lActive = `L${b * 2}`;
    const lDnp = `L${b * 2 + 1}`;
    const cIn = `C${capNum++}`;
    const cS1 = `C${capNum++}`;
    const cS2 = `C${capNum++}`;
    const cOut = `C${capNum++}`;

    const nIn = `TOR${b}_IN`;
    const n1 = `TOR${b}_N1`;
    const n2 = `TOR${b}_N2`;
    const nOut = `TOR${b}_OUT`;

    // Deliberately flip pin order on alternating channels to prove pad-reversal immunity!
    parts.push(makeTwoPin(cIn, b % 2 === 0 ? n1 : nIn, b % 2 === 0 ? nIn : n1, { footprint: '0603', value: '100pF' }));
    parts.push(makeTwoPin(cS1, b % 2 === 0 ? 'AGND' : n1, b % 2 === 0 ? n1 : 'AGND', { footprint: '0603', value: '220pF' }));
    parts.push(
      makeTwoPin(lActive, n1, n2, {
        footprint: 'IND-TH_T50-2',
        value: `T50-2_${b}`,
        widthMm: 13.0,
        heightMm: 7.0,
        diameterMm: 13.0,
        pinSpanMm: 10.0,
        isToroid: true,
        role: 'inductor',
      }),
    );
    parts.push(makeTwoPin(cS2, n2, 'AGND', { footprint: '0603', value: '220pF' }));
    parts.push(makeTwoPin(cOut, n2, nOut, { footprint: '0603', value: '100pF' }));

    // Grey DNP compatible SMD alternate inductor in parallel with the T50-2 toroid
    parts.push(
      makeTwoPin(lDnp, n1, n2, {
        footprint: '0805',
        value: 'DNP_ALT',
        widthMm: 2.4,
        heightMm: 1.5,
        dnp: true,
        addIntoBom: false,
        role: 'inductor',
      }),
    );

    activeRefs.push(cIn, cS1, lActive, cS2, cOut);
    dnpRefs.push(lDnp);
  }

  // 4 x SMD 5th-order LC channels: L10, L12, L14, L16 (+ DNP compatible L11, L13, L15, L17)
  for (let b = 1; b <= 4; b++) {
    const lActive = `L${8 + b * 2}`;
    const lDnp = `L${8 + b * 2 + 1}`;
    const cIn = `C${capNum++}`;
    const cS1 = `C${capNum++}`;
    const cS2 = `C${capNum++}`;
    const cOut = `C${capNum++}`;

    const nIn = `SMD${b}_IN`;
    const n1 = `SMD${b}_N1`;
    const n2 = `SMD${b}_N2`;
    const nOut = `SMD${b}_OUT`;

    parts.push(makeTwoPin(cIn, nIn, n1, { footprint: '0603', value: '47pF' }));
    parts.push(makeTwoPin(cS1, n1, 'AGND', { footprint: '0603', value: '82pF' }));
    parts.push(
      makeTwoPin(lActive, n1, n2, {
        footprint: '0805',
        value: `470nH`,
        widthMm: 2.4,
        heightMm: 1.5,
        role: 'inductor',
      }),
    );
    parts.push(makeTwoPin(cS2, 'AGND', n2, { footprint: '0603', value: '82pF' }));
    parts.push(makeTwoPin(cOut, n2, nOut, { footprint: '0603', value: '47pF' }));

    parts.push(
      makeTwoPin(lDnp, n1, n2, {
        footprint: '0603',
        value: 'DNP_ALT',
        widthMm: 2.0,
        heightMm: 1.2,
        dnp: true,
        addIntoBom: false,
        role: 'inductor',
      }),
    );

    activeRefs.push(cIn, cS1, lActive, cS2, cOut);
    dnpRefs.push(lDnp);
  }

  // Active VCC power pockets for U9 & U10: A5V -> FB -> VCC + 100nF || AGND
  parts.push(makeTwoPin('FB1', 'A5V', 'U9_VCC', { footprint: '0603', value: '600R@100MHz', role: 'bead' }));
  parts.push(makeTwoPin('C72', 'U9_VCC', 'AGND', { footprint: '0603', value: '100nF' }));
  parts.push(makeTwoPin('FB2', 'A5V', 'U10_VCC', { footprint: '0603', value: '600R@100MHz', role: 'bead' }));
  parts.push(makeTwoPin('C76', 'U10_VCC', 'AGND', { footprint: '0603', value: '100nF' }));
  activeRefs.push('FB1', 'C72', 'FB2', 'C76');

  // Grey DNP RC decoupling & power-domain compatibility options: R24/C73-75, R28/C77-79
  parts.push(makeTwoPin('R24', 'A5V', 'A3V3', { footprint: '0603', value: '0R_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C73', 'U9_VCC', 'AGND', { footprint: '0603', value: '10uF_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C74', 'U9_VCC', 'AGND', { footprint: '0603', value: '1nF_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C75', 'U9_VCC', 'AGND', { footprint: '0603', value: '100pF_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('R28', 'A5V', 'U10_VCC', { footprint: '0603', value: '10R_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C77', 'U10_VCC', 'AGND', { footprint: '0603', value: '10uF_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C78', 'U10_VCC', 'AGND', { footprint: '0603', value: '1nF_DNP', dnp: true, addIntoBom: false }));
  parts.push(makeTwoPin('C79', 'U10_VCC', 'AGND', { footprint: '0603', value: '100pF_DNP', dnp: true, addIntoBom: false }));
  dnpRefs.push('R24', 'C73', 'C74', 'C75', 'R28', 'C77', 'C78', 'C79');

  const workOrder = {
    moduleId: 'mod_bpf',
    name: '8-Channel HF SDR Band-Pass Filter Bank',
    archetype: 'hybrid_bank',
    refs: activeRefs,
    dnpRefs,
    regionBox,
    rfKeepout: true,
    isolationDomain: 'rf_analog',
    powerDomains: ['A5V', 'AGND'],
    boundaryPorts: [
      { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf', isolationGroup: 'rf_in', impedanceOhm: 50 },
      { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf', isolationGroup: 'rf_out', impedanceOhm: 50 },
      { net: 'A5V', edge: 'E', direction: 'in', signalClass: 'power_rail' },
      { net: 'BPF_S0', edge: 'E', direction: 'in', signalClass: 'reset_ctrl' },
      { net: 'BPF_S1', edge: 'E', direction: 'in', signalClass: 'reset_ctrl' },
      { net: 'BPF_OE1', edge: 'E', direction: 'in', signalClass: 'reset_ctrl' },
      { net: 'BPF_OE2', edge: 'E', direction: 'in', signalClass: 'reset_ctrl' },
    ],
    subUnits: [
      { unitId: 'bpf_spine', archetype: 'ic_star', role: 'switch_spine', refs: ['U9', 'U10'] },
      {
        unitId: 'bpf_filter_array',
        archetype: 'passive_array',
        role: 'filter_bank',
        refs: activeRefs.filter((r) => !['U9', 'U10', 'FB1', 'C72', 'FB2', 'C76'].includes(r)),
      },
      { unitId: 'bpf_u9_pwr', archetype: 'ic_star', role: 'power_pocket', refs: ['FB1', 'C72'] },
      { unitId: 'bpf_u10_pwr', archetype: 'ic_star', role: 'power_pocket', refs: ['FB2', 'C76'] },
    ],
    layoutGuidelines: [
      {
        lessonId: 'guideline-rf-toroid-orthogonal-bpf',
        ruleSummary: 'Adjacent T50-2 toroids must be rotated 90 deg orthogonally with >=3.0mm clearance; ANT north in, BPF_OUT south out.',
        severity: 'must',
        stage: 'layout',
      },
      {
        lessonId: 'pitfall-pcb-pad-reversal-belly-wrap',
        ruleSummary: 'Series passives follow straight signal progression without pad reversal; shunt caps align GND pads outward.',
        severity: 'must',
        stage: 'layout',
      },
    ],
  };

  return { workOrder, parts };
}

// ============================================================================
// Test 1: Full 8-Channel SDR BPF Golden Fixture (V4 Chapter 4 Verification)
// ============================================================================

test('1. 8-channel SDR BPF (U9/U10 SN74CBT3253 + 4x T50-2 + 4x SMD + 16 DNP): 0 crossings, 0 collisions, 90° orthogonal toroids, max ANT<->BPF_OUT isolation', () => {
  const { workOrder, parts } = buildSdr8ChannelBpfFixture({
    regionBox: { minXMm: 10, minYMm: 10, maxXMm: 106, maxYMm: 68 },
  });

  const res = planPassiveArrayLayout(workOrder, parts, [], {
    gridMm: 0.05,
    minClearanceMm: 0.6,
    minToroidClearanceMm: 3.0,
    edgeMarginMm: 0.8,
  });

  assert.equal(res.ok, true, `Expected layout OK, got: ${res.message}`);
  assert.ok(res.spinePose, 'Expected dual-switch spinePose');
  assert.equal(res.spinePose.inputDeviceRef, 'U9');
  assert.equal(res.spinePose.outputDeviceRef, 'U10');
  assert.equal(res.spinePose.inputRotationDeg, 0, 'U9 should orient 0° at North');
  assert.equal(res.spinePose.outputRotationDeg, 180, 'U10 should orient 180° at South');
  assert.equal(res.spinePose.wingGroupMixedCount, 0, 'Toroid & SMD groups must separate cleanly onto opposite wings');

  // Verify 8 channels: 4 large magnetic (West wing) + 4 SMD compact (East wing)
  assert.equal(res.metrics.channelCount, 8);
  assert.equal(res.metrics.largeMagneticChannelCount, 4);
  assert.equal(res.metrics.smdCompactChannelCount, 4);
  assert.equal(res.spinePose.leftWingChannels.length, 4);
  assert.equal(res.spinePose.rightWingChannels.length, 4);
  for (const route of res.channelRoutes) {
    if (route.packageGroup === 'large_magnetic') {
      assert.equal(route.wing, 'left', `Toroid channel ${route.channelId} should sit on left (West) wing`);
    } else {
      assert.equal(route.wing, 'right', `SMD channel ${route.channelId} should sit on right (East) wing`);
    }
  }

  // Zero crossings, zero collisions, zero clearance violations, 100% inside regionBox
  assert.equal(res.metrics.crossingCount, 0, 'Channel polylines must have 0 geometric crossings');
  assert.equal(res.metrics.topologicalCrossings, 0, 'Spine pose must have 0 topological crossings');
  assert.equal(res.metrics.collisionCount, 0, `Collisions found: ${JSON.stringify(res.collisions)}`);
  assert.equal(res.metrics.clearanceViolationCount, 0);
  assert.equal(res.metrics.outOfBoundsCount, 0, `Out of bounds: ${res.outOfBoundsRefs.join(', ')}`);

  // All 4 T50-2 toroids: 90° orthogonal between every adjacent pair + >= 3.0 mm magnetic edge gap
  assert.equal(res.metrics.toroidCount, 4);
  assert.equal(res.toroidAudit.length, 3, '4 adjacent toroids in a bank produce 3 adjacent pairs');
  for (const pair of res.toroidAudit) {
    assert.equal(pair.orthogonal, true, `Toroids ${pair.refA}(${pair.rotA}°) & ${pair.refB}(${pair.rotB}°) must be 90° orthogonal`);
    assert.equal(pair.angleDiffMod180, 90);
    assert.ok(pair.edgeGapMm >= 3.0 - 1e-3, `Toroid edge gap ${pair.edgeGapMm} mm < 3.0 mm`);
  }
  assert.equal(res.metrics.toroidOrthogonalAllPass, true);
  assert.ok(res.metrics.minToroidEdgeGapMm !== null && res.metrics.minToroidEdgeGapMm >= 3.0 - 1e-3);

  // ANT <-> BPF_OUT isolation maximized (ANT North of U9 center, BPF_OUT South of U10 center)
  const u9Placed = res.placements.find((p) => p.ref === 'U9');
  const u10Placed = res.placements.find((p) => p.ref === 'U10');
  assert.ok(u9Placed && u10Placed);
  assert.ok(u9Placed.yMm > u10Placed.yMm, 'U9 (input) must sit North of U10 (output)');
  const antPins = u9Placed.pins.filter((p) => p.net === 'ANT');
  const outPins = u10Placed.pins.filter((p) => p.net === 'BPF_OUT');
  assert.ok(antPins.every((p) => p.yMm > u9Placed.yMm), 'ANT pins must face North (away from U10)');
  assert.ok(outPins.every((p) => p.yMm < u10Placed.yMm), 'BPF_OUT pins must face South (away from U9)');
  assert.equal(res.metrics.portIsolationMm, res.metrics.maxAchievablePortIsolationMm);
  assert.ok(res.metrics.portIsolationMm > 50, `Expected high ANT<->BPF_OUT isolation, got ${res.metrics.portIsolationMm} mm`);

  // DNP desensitization: all 16 grey DNP parts excluded from active placement & signal graph
  assert.equal(res.metrics.excludedDnpCount, 16);
  const placedRefSet = new Set(res.placements.map((p) => p.ref));
  for (const dnp of workOrder.dnpRefs) {
    assert.equal(placedRefSet.has(dnp), false, `DNP part ${dnp} must NOT appear in active placements`);
  }
  // Every single active ref in workOrder.refs must be placed (46 active parts: 2 switches + 40 filter + 4 power pocket)
  assert.equal(res.placements.length, workOrder.refs.length);
  assert.equal(res.extracted.powerPockets.length, 2);

  // Straight-through series progression + outward-aligned shunt GND pads + integer grid alignment
  assert.equal(res.metrics.seriesPadReversals, 0, 'No series SMD passive should have reversed pads');
  assert.equal(res.metrics.shuntGndOutwardAligned, true, 'All shunt-to-GND caps must face GND outward');
  for (const pc of res.placements) {
    assert.ok(Math.abs(pc.xGrid * res.gridMm - pc.xMm) < 1e-5, `xGrid mismatch on ${pc.ref}`);
    assert.ok(Math.abs(pc.yGrid * res.gridMm - pc.yMm) < 1e-5, `yGrid mismatch on ${pc.ref}`);
  }
});

// ============================================================================
// Test 2: Undersized regionBox Honest Rejection + Tight Required Dimensions
// ============================================================================

test('2. Undersized regionBox rejects cleanly with exact requiredWidthMm/requiredHeightMm and succeeds once expanded to exact dimensions', () => {
  const { workOrder, parts } = buildSdr8ChannelBpfFixture({
    regionBox: { minXMm: 0, minYMm: 0, maxXMm: 52, maxYMm: 24 },
  });

  const failRes = planPassiveArrayLayout(workOrder, parts, [], {
    gridMm: 0.05,
    minClearanceMm: 0.6,
    minToroidClearanceMm: 3.0,
    edgeMarginMm: 0.8,
  });

  assert.equal(failRes.ok, false);
  assert.equal(failRes.failureCode, 'region_too_small');
  assert.equal(failRes.placements.length, 0, 'Must never cram or collide when box is undersized');
  assert.ok(failRes.requiredWidthMm > 52, `Expected requiredWidthMm > 52, got ${failRes.requiredWidthMm}`);
  assert.ok(failRes.requiredHeightMm > 24, `Expected requiredHeightMm > 24, got ${failRes.requiredHeightMm}`);
  assert.ok(failRes.deficitWidthMm > 0);
  assert.ok(failRes.deficitHeightMm > 0);

  // Expand regionBox to the EXACT requiredWidthMm x requiredHeightMm reported by the engine
  const expandedOrder = {
    ...workOrder,
    regionBox: {
      minXMm: 0,
      minYMm: 0,
      maxXMm: failRes.requiredWidthMm,
      maxYMm: failRes.requiredHeightMm,
    },
  };
  const passRes = planPassiveArrayLayout(expandedOrder, parts, [], {
    gridMm: 0.05,
    minClearanceMm: 0.6,
    minToroidClearanceMm: 3.0,
    edgeMarginMm: 0.8,
  });

  assert.equal(passRes.ok, true, `Exact-sized box should pass, got: ${passRes.message}`);
  assert.equal(passRes.metrics.collisionCount, 0);
  assert.equal(passRes.metrics.outOfBoundsCount, 0);
  assert.equal(passRes.metrics.crossingCount, 0);
  assert.equal(passRes.metrics.toroidOrthogonalAllPass, true);
});

// ============================================================================
// Test 3: dnpPolicy = 'keep_compatible_pad' Preserves Compatible Footprint Overlays
// ============================================================================

test('3. dnpPolicy=keep_compatible_pad binds parallel DNP inductors (L3..L17) to active twins without polluting signal flow or power rails', () => {
  const { workOrder, parts } = buildSdr8ChannelBpfFixture();

  const res = planPassiveArrayLayout(workOrder, parts, [], {
    dnpPolicy: 'keep_compatible_pad',
  });

  assert.equal(res.ok, true, res.message);
  assert.equal(res.extracted.compatibleDnpBindings.length, 8, 'All 8 parallel DNP inductors should bind to L2..L16');
  assert.equal(res.compatibleDnpPlacements.length, 8);
  assert.equal(res.metrics.crossingCount, 0);
  assert.equal(res.metrics.collisionCount, 0);

  // Check L3 is overlaid exactly on L2, while R24 (A5V/A3V3) is NOT overlaid or placed
  const l2 = res.placements.find((p) => p.ref === 'L2');
  const l3 = res.compatibleDnpPlacements.find((p) => p.ref === 'L3');
  assert.ok(l2 && l3);
  assert.equal(l3.xMm, l2.xMm);
  assert.equal(l3.yMm, l2.yMm);
  assert.equal(l3.isCompatibleDnpOverlay, true);
  assert.equal(
    res.compatibleDnpPlacements.some((p) => p.ref === 'R24'),
    false,
    'Unrelated DNP jumper R24 must never be placed or overlaid',
  );
});

// ============================================================================
// Test 4: 5th-Order Shunt-Inductor + Series-Inductor Dual-Toroid 2D Checkerboard
// ============================================================================

test('4. 5th-order LC chain with shunt toroid + series toroid (C_in1 -> L_shunt||GND -> C_in2 -> C_s1||GND -> L_ser -> C_s2||GND -> C_out) enforces 2D checkerboard 90° orthogonality & >=3mm gap', () => {
  // 2 parallel channels between J_IN (4-pin) and J_OUT (4-pin), each channel having 2 T50-2 toroids!
  const jIn = {
    ref: 'J1',
    widthMm: 4.0,
    heightMm: 6.0,
    role: 'connector',
    pins: [
      { number: '1', net: 'RF_IN', dxMm: 0, dyMm: +2.5 },
      { number: '2', net: 'CH1_IN', dxMm: -1.8, dyMm: +0.8 },
      { number: '3', net: 'CH2_IN', dxMm: -1.8, dyMm: -0.8 },
      { number: '4', net: 'AGND', dxMm: +1.8, dyMm: 0 },
    ],
  };
  const jOut = {
    ref: 'J2',
    widthMm: 4.0,
    heightMm: 6.0,
    role: 'connector',
    pins: [
      { number: '1', net: 'RF_OUT', dxMm: 0, dyMm: +2.5 },
      { number: '2', net: 'CH1_OUT', dxMm: +1.8, dyMm: +0.8 },
      { number: '3', net: 'CH2_OUT', dxMm: +1.8, dyMm: -0.8 },
      { number: '4', net: 'AGND', dxMm: -1.8, dyMm: 0 },
    ],
  };

  const parts = [jIn, jOut];
  const refs = ['J1', 'J2'];

  for (let ch = 1; ch <= 2; ch++) {
    const pfx = `CH${ch}`;
    const cIn1 = `C${ch}1`;
    const lShunt = `L${ch}1`;
    const cIn2 = `C${ch}2`;
    const cS1 = `C${ch}3`;
    const lSer = `L${ch}2`;
    const cS2 = `C${ch}4`;
    const cOut = `C${ch}5`;

    parts.push(
      makeTwoPin(cIn1, `${pfx}_IN`, `${pfx}_A`),
      makeTwoPin(lShunt, `${pfx}_A`, 'AGND', {
        footprint: 'TOROID_T50-2',
        widthMm: 13.0,
        heightMm: 7.0,
        diameterMm: 13.0,
        isToroid: true,
      }),
      makeTwoPin(cIn2, `${pfx}_A`, `${pfx}_B`),
      makeTwoPin(cS1, `${pfx}_B`, 'AGND'),
      makeTwoPin(lSer, `${pfx}_B`, `${pfx}_C`, {
        footprint: 'TOROID_T50-2',
        widthMm: 13.0,
        heightMm: 7.0,
        diameterMm: 13.0,
        isToroid: true,
      }),
      makeTwoPin(cS2, `${pfx}_C`, 'AGND'),
      makeTwoPin(cOut, `${pfx}_C`, `${pfx}_OUT`),
    );
    refs.push(cIn1, lShunt, cIn2, cS1, lSer, cS2, cOut);
  }

  const workOrder = {
    moduleId: 'mod_dual_toroid_5th',
    archetype: 'passive_array',
    refs,
    dnpRefs: [],
    regionBox: { minXMm: 0, minYMm: 0, maxXMm: 45, maxYMm: 65 },
    boundaryPorts: [
      { net: 'RF_IN', edge: 'N', direction: 'in', signalClass: 'rf' },
      { net: 'RF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
    ],
    subUnits: [],
    layoutGuidelines: [],
  };

  const extracted = extractPassiveChannels(workOrder, parts);
  assert.equal(extracted.channels.length, 2);
  for (const ch of extracted.channels) {
    assert.equal(ch.toroidRefs.length, 2, 'Each channel must extract both L_shunt and L_ser toroids');
    assert.equal(ch.seriesRefs.length, 4, 'C_in1, C_in2, L_ser, C_out');
    assert.equal(ch.shuntRefs.length, 3, 'L_shunt, C_s1, C_s2');
  }

  const res = planPassiveArrayLayout(workOrder, parts, [], { minToroidClearanceMm: 3.0 });
  assert.equal(res.ok, true, res.message);
  assert.equal(res.metrics.toroidCount, 4);
  assert.equal(res.metrics.crossingCount, 0);
  assert.equal(res.metrics.collisionCount, 0);

  // Must verify BOTH intra-channel (L11<->L12, L21<->L22) AND inter-channel (L11<->L21, L12<->L22) 90° orthogonality!
  const intra = res.toroidAudit.filter((a) => a.relation === 'intra_channel');
  const inter = res.toroidAudit.filter((a) => a.relation === 'inter_channel');
  assert.equal(intra.length, 2);
  assert.equal(inter.length, 2);
  for (const pair of res.toroidAudit) {
    assert.equal(pair.orthogonal, true, `${pair.relation} pair ${pair.refA}(${pair.rotA}°) vs ${pair.refB}(${pair.rotB}°) must be 90° orthogonal`);
    assert.ok(pair.edgeGapMm >= 3.0 - 1e-3, `Edge gap ${pair.edgeGapMm} mm < 3.0 mm`);
  }
  assert.ok(res.metrics.minToroidEdgeGapMm !== null && res.metrics.minToroidEdgeGapMm >= 3.0 - 1e-3);
});

// ============================================================================
// Test 5: Standalone Horizontal (W -> E) Passive Chain Without Dual Switches
// ============================================================================

test('5. Standalone W->E 5th-order LC chain lays out straight left-to-right with outward GND shunts and 0 pad reversals', () => {
  const parts = [
    makeTwoPin('C1', 'FILT_IN', 'N1', { footprint: '0603' }),
    makeTwoPin('C2', 'AGND', 'N1', { footprint: '0603' }), // intentionally reversed GND/sig pins
    makeTwoPin('L1', 'N2', 'N1', { footprint: '0805', widthMm: 2.4, heightMm: 1.5, role: 'inductor' }),
    makeTwoPin('C3', 'N2', 'AGND', { footprint: '0603' }),
    makeTwoPin('C4', 'N2', 'FILT_OUT', { footprint: '0603' }),
  ];

  const workOrder = {
    moduleId: 'mod_lpf_single',
    archetype: 'passive_array',
    refs: ['C1', 'C2', 'L1', 'C3', 'C4'],
    dnpRefs: [],
    regionBox: { minXMm: 0, minYMm: 0, maxXMm: 24, maxYMm: 12 },
    boundaryPorts: [
      { net: 'FILT_IN', edge: 'W', direction: 'in', signalClass: 'rf' },
      { net: 'FILT_OUT', edge: 'E', direction: 'out', signalClass: 'rf' },
    ],
    subUnits: [],
    layoutGuidelines: [],
  };

  assert.equal(isToroidPart(parts[2]), false, '0805 2.4mm inductor must not be flagged as toroid');
  const res = planPassiveArrayLayout(workOrder, parts);
  assert.equal(res.ok, true, res.message);
  assert.equal(res.metrics.collisionCount, 0);
  assert.equal(res.metrics.outOfBoundsCount, 0);
  assert.equal(res.metrics.seriesPadReversals, 0);
  assert.equal(res.metrics.shuntGndOutwardAligned, true);

  // Series progression strictly West -> East (increasing X)
  const c1 = res.placements.find((p) => p.ref === 'C1');
  const l1 = res.placements.find((p) => p.ref === 'L1');
  const c4 = res.placements.find((p) => p.ref === 'C4');
  assert.ok(c1.xMm < l1.xMm && l1.xMm < c4.xMm, `Expected C1.x < L1.x < C4.x, got ${c1.xMm}, ${l1.xMm}, ${c4.xMm}`);

  // Shunt caps C2 and C3 must have flush-aligned GND pads on the outward (-Y) rail
  const c2Gnd = res.placements.find((p) => p.ref === 'C2').pins.find((p) => p.net === 'AGND');
  const c3Gnd = res.placements.find((p) => p.ref === 'C3').pins.find((p) => p.net === 'AGND');
  assert.ok(Math.abs(c2Gnd.yMm - c3Gnd.yMm) < 0.06, `Expected flush-aligned shunt GND pads, got y=${c2Gnd.yMm} vs ${c3Gnd.yMm}`);
});

// ============================================================================
// Test 6: Spine Pose Solver Adapts Dynamically to Alternate Library Pinout (180°-flipped 0°)
// ============================================================================

test('6. Spine pose solver adapts dynamically to alternate library 0° footprint (Pin 1 at NW) -> finds U9(180°)/U10(0°) with 0 crossings & identical max isolation', () => {
  const { workOrder, parts } = buildSdr8ChannelBpfFixture({
    regionBox: { minXMm: 0, minYMm: 0, maxXMm: 96, maxYMm: 58 },
    rotatePinTable180: true,
  });

  const res = planPassiveArrayLayout(workOrder, parts);
  assert.equal(res.ok, true, res.message);
  assert.equal(res.spinePose.inputRotationDeg, 180, 'Alternate footprint requires U9=180° to face ANT North');
  assert.equal(res.spinePose.outputRotationDeg, 0, 'Alternate footprint requires U10=0° to face BPF_OUT South');
  assert.equal(res.metrics.crossingCount, 0);
  assert.equal(res.metrics.collisionCount, 0);
  assert.equal(res.metrics.toroidOrthogonalAllPass, true);
  assert.equal(res.metrics.portIsolationMm, res.metrics.maxAchievablePortIsolationMm);
});

// ============================================================================
// Test 7: validateWorkOrderPartition Clean Full-Board Multi-Module Pass
// ============================================================================

test('7. validateWorkOrderPartition accepts valid mutually exclusive full-board partition with real footprint areas & clearance gaps', () => {
  const boardOutline = { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 };

  const allBoardRefs = [
    // mod_bpf (4 toroids 13x7 + 2 switches 6.4x5.2 + 8 caps 2x1.2 + 2 DNP)
    { ref: 'U9', widthMm: 6.4, heightMm: 5.2 },
    { ref: 'U10', widthMm: 6.4, heightMm: 5.2 },
    { ref: 'L2', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'L4', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'L6', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'L8', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'L3', widthMm: 2.4, heightMm: 1.5, dnp: true },
    { ref: 'R24', widthMm: 2.0, heightMm: 1.2, dnp: true },
    // mod_qsd
    { ref: 'U11', widthMm: 5.0, heightMm: 5.0 },
    { ref: 'U12', widthMm: 6.0, heightMm: 5.0 },
    // mod_mcu
    { ref: 'U1', widthMm: 14.0, heightMm: 14.0 },
    { ref: 'Y1', widthMm: 3.2, heightMm: 2.5 },
    // mod_psu
    { ref: 'U2', widthMm: 6.0, heightMm: 6.0 },
    { ref: 'L1', widthMm: 6.0, heightMm: 6.0 },
  ];

  const orders = [
    {
      moduleId: 'mod_bpf',
      archetype: 'hybrid_bank',
      refs: ['U9', 'U10', 'L2', 'L4', 'L6', 'L8'],
      dnpRefs: ['L3', 'R24'],
      regionBox: { minXMm: 4, minYMm: 40, maxXMm: 76, maxYMm: 96 }, // 72x56 = 4032 mm² >> 430*2.0
      boundaryPorts: [{ net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' }],
      subUnits: [
        { unitId: 'spine', archetype: 'ic_star', refs: ['U9', 'U10'] },
        { unitId: 'toroids', archetype: 'passive_array', refs: ['L2', 'L4', 'L6', 'L8'] },
      ],
      layoutGuidelines: [],
      rfKeepout: true,
    },
    {
      moduleId: 'mod_qsd',
      archetype: 'ic_star',
      refs: ['U11', 'U12'],
      dnpRefs: [],
      regionBox: { minXMm: 4, minYMm: 4, maxXMm: 76, maxYMm: 36 }, // gap 4 mm south of mod_bpf
      boundaryPorts: [{ net: 'BPF_OUT', edge: 'N', direction: 'in', signalClass: 'rf' }],
      subUnits: [],
      layoutGuidelines: [],
    },
    {
      moduleId: 'mod_mcu',
      archetype: 'ic_star',
      refs: ['U1', 'Y1'],
      dnpRefs: [],
      regionBox: { minXMm: 80, minYMm: 40, maxXMm: 136, maxYMm: 96 }, // gap 4 mm east of mod_bpf
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
    {
      moduleId: 'mod_psu',
      archetype: 'power_loop',
      refs: ['U2', 'L1'],
      dnpRefs: [],
      regionBox: { minXMm: 80, minYMm: 4, maxXMm: 136, maxYMm: 36 },
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
  ];

  const report = validateWorkOrderPartition(orders, allBoardRefs, boardOutline, {
    minModuleGapMm: 2.0,
    boardEdgeMarginMm: 2.0,
    densitySafetyFactor: 1.8,
    toroidDensityFactor: 2.2,
  });

  assert.equal(report.valid, true, `Unexpected issues: ${JSON.stringify(report.issues)}`);
  assert.equal(report.stats.coverageRatio, 1);
  assert.equal(report.stats.activeBoardRefs, 12);
  assert.equal(report.stats.dnpBoardRefs, 2);
  assert.equal(report.missingRefs.length, 0);
  assert.equal(report.duplicateRefs.length, 0);
  assert.equal(report.overlappingPairs.length, 0);
  assert.equal(report.outOfBoardModules.length, 0);
  assert.equal(report.undersizedModules.length, 0);
});

// ============================================================================
// Test 8: validateWorkOrderPartition Blocks Duplicates, Missing Refs, Overlap, Out-of-Board, Undersized Box
// ============================================================================

test('8. validateWorkOrderPartition intercepts duplicate ownership, missing ref, overlapping boxes, out-of-board box, and undersized toroid box', () => {
  const boardOutline = { minXMm: 0, minYMm: 0, maxXMm: 100, maxYMm: 80 };
  const allBoardRefs = [
    { ref: 'U9', widthMm: 6.4, heightMm: 5.2 },
    { ref: 'L2', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'L4', widthMm: 13.0, heightMm: 7.0, isToroid: true },
    { ref: 'U11', widthMm: 5.0, heightMm: 5.0 },
    { ref: 'R99', widthMm: 2.0, heightMm: 1.2 }, // will be omitted -> missing_board_ref
  ];

  const badOrders = [
    {
      moduleId: 'mod_bpf',
      archetype: 'hybrid_bank',
      refs: ['U9', 'L2', 'L4'], // footprint area = 33.28 + 91 + 91 = 215.28 mm²; * 2.0 = 430.56 mm²
      dnpRefs: [],
      regionBox: { minXMm: 5, minYMm: 5, maxXMm: 23, maxYMm: 20 }, // 18x15 = 270 mm² < 430.56 mm²!
      boundaryPorts: [],
      subUnits: [{ unitId: 'bad_su', archetype: 'ic_star', refs: ['U9', 'U11'] }], // U11 outside mod_bpf!
      layoutGuidelines: [],
    },
    {
      moduleId: 'mod_qsd',
      archetype: 'ic_star',
      refs: ['U9', 'U11'], // U9 duplicated across mod_bpf & mod_qsd!
      dnpRefs: [],
      regionBox: { minXMm: 18, minYMm: 10, maxXMm: 105, maxYMm: 50 }, // overlaps mod_bpf AND sticks out past X=100!
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
  ];

  const report = validateWorkOrderPartition(badOrders, allBoardRefs, boardOutline, {
    minModuleGapMm: 1.0,
    densitySafetyFactor: 2.0,
  });

  assert.equal(report.valid, false);
  const codes = new Set(report.issues.map((i) => i.code));
  assert.ok(codes.has('duplicate_ref_ownership'), 'Must flag duplicate ownership of U9');
  assert.ok(codes.has('missing_board_ref'), 'Must flag missing active ref R99');
  assert.ok(codes.has('region_overlap'), 'Must flag overlapping regionBox between mod_bpf and mod_qsd');
  assert.ok(codes.has('region_out_of_board'), 'Must flag mod_qsd sticking outside board X=100');
  assert.ok(codes.has('region_area_insufficient'), 'Must flag mod_bpf area < real toroid footprint area * density factor');
  assert.ok(codes.has('subunit_ref_outside_module'), 'Must flag subUnit referencing ref outside parent module');

  assert.deepEqual(report.missingRefs, ['R99']);
  assert.equal(report.duplicateRefs[0].ref, 'U9');
  assert.deepEqual(report.duplicateRefs[0].moduleIds, ['mod_bpf', 'mod_qsd']);
  assert.equal(report.overlappingPairs.length, 1);
  assert.deepEqual(report.outOfBoardModules, ['mod_qsd']);
  assert.deepEqual(report.undersizedModules, ['mod_bpf']);
});

// ============================================================================
// Test 9: reconcileBriefVsPcb Catches Missing Refs, Unassigned Parts, Package Mismatch, Net Drift & A5V/A3V3 Short Risk
// ============================================================================

test('9. reconcileBriefVsPcb catches missing ref, unassigned new part, footprint mismatch, net drift, and A5V/A3V3 DNP short risk', () => {
  const briefModules = [
    {
      moduleId: 'mod_bpf',
      refs: ['U9', 'L2', 'C42'],
      dnpRefs: ['L3', 'R24'],
      expectedNets: ['ANT', 'BPF_OUT', 'A5V'],
      powerDomains: ['A5V', 'AGND'],
      parts: [
        { ref: 'L2', expectedPackage: 'T50-2' },
        { ref: 'U9', expectedPackage: 'TSSOP-16', expectedNets: ['ANT'] },
      ],
    },
  ];

  const pcbParts = [
    {
      ref: 'U9',
      footprint: 'TSSOP-16_L5.0-W4.4',
      addIntoBom: true,
      pins: [
        { number: '7', net: 'ANT' },
        { number: '10', net: 'TOR1_IN' },
        { number: '16', net: 'A5V' },
      ],
    },
    {
      ref: 'L2',
      footprint: '0603', // MAJOR MISMATCH: expected T50-2!
      addIntoBom: true,
      pins: [
        { number: '1', net: 'TOR1_IN' },
        { number: '2', net: 'BPF_OUT_RAW' },
      ],
    },
    // C42 is MISSING from pcbParts!
    {
      ref: 'L3',
      footprint: '0805',
      addIntoBom: false, // cleanly DNP
      pins: [
        { number: '1', net: 'TOR1_IN' },
        { number: '2', net: 'BPF_OUT_RAW' },
      ],
    },
    {
      ref: 'R24',
      footprint: '0603',
      addIntoBom: true, // DANGER: DNP compatible jumper NOT excluded -> shorts A5V to A3V3!
      pins: [
        { number: '1', net: 'A5V' },
        { number: '2', net: 'A3V3' },
      ],
    },
    {
      ref: 'R108', // UNASSIGNED new part on PCB!
      footprint: '0402',
      addIntoBom: true,
      pins: [
        { number: '1', net: 'BPF_S0' },
        { number: '2', net: 'AGND' },
      ],
    },
  ];

  const pcbNets = [
    { name: 'ANT', refs: ['U9'] },
    { name: 'TOR1_IN', refs: ['U9', 'L2', 'L3'] },
    { name: 'BPF_OUT_RAW', refs: ['L2', 'L3'] }, // renamed drift from BPF_OUT!
    { name: 'A5V', refs: ['U9', 'R24'] },
    { name: 'A3V3', refs: ['R24'] },
    { name: 'BPF_S0', refs: ['R108'] },
    { name: 'AGND', refs: ['R108'] },
  ];

  const report = reconcileBriefVsPcb(briefModules, pcbParts, pcbNets);

  assert.equal(report.readyForFloorplan, false);
  assert.ok(report.blockerCount >= 5);

  // Missing ref C42
  assert.equal(report.missingRefs.length, 1);
  assert.equal(report.missingRefs[0].ref, 'C42');

  // Unassigned new ref R108
  assert.equal(report.unassignedRefs.length, 1);
  assert.equal(report.unassignedRefs[0].ref, 'R108');

  // Footprint mismatch L2 (T50-2 vs 0603)
  assert.equal(report.footprintMismatches.length, 1);
  assert.equal(report.footprintMismatches[0].ref, 'L2');
  assert.equal(report.footprintMismatches[0].severity, 'blocker');

  // Net drift BPF_OUT -> suspected BPF_OUT_RAW
  const drift = report.netDrifts.find((d) => d.expectedNet === 'BPF_OUT');
  assert.ok(drift, 'Must detect BPF_OUT net drift');
  assert.equal(drift.kind, 'renamed_net_suspected');
  assert.equal(drift.suspectedReplacement, 'BPF_OUT_RAW');

  // DNP conflict & A5V/A3V3 cross-power-domain short risk on R24
  const shortRisk = report.dnpConflicts.find(
    (c) => c.ref === 'R24' && c.kind === 'power_domain_short_risk',
  );
  assert.ok(shortRisk, 'Must detect A5V <-> A3V3 power_domain_short_risk on R24');
  assert.deepEqual(shortRisk.rails.sort(), ['A3V3', 'A5V']);
  assert.ok(
    report.dnpConflicts.some((c) => c.ref === 'R24' && c.kind === 'dnp_populated_in_pcb'),
    'Must also flag R24 as populated despite brief dnpRefs',
  );

  // Actionable ask_user questions generated for every blocking category
  const qCats = new Set(report.questions.map((q) => q.category));
  assert.ok(qCats.has('missing_ref'));
  assert.ok(qCats.has('unassigned_ref'));
  assert.ok(qCats.has('footprint_mismatch'));
  assert.ok(qCats.has('net_drift'));
  assert.ok(qCats.has('power_short_risk'));
});

// ============================================================================
// Test 10: reconcileBriefVsPcb Clean Pass When DNP Parts Properly Excluded (< 1s deterministic)
// ============================================================================

test('10. reconcileBriefVsPcb returns readyForFloorplan=true when all active refs, footprints, nets match and DNP power jumper is excluded', () => {
  const briefModules = [
    {
      moduleId: 'mod_bpf',
      refs: ['U9', 'U10', 'L2', 'FB1', 'C72'],
      dnpRefs: ['L3', 'R24'],
      expectedNets: ['ANT', 'BPF_OUT', 'A5V', 'AGND'],
      powerDomains: ['A5V', 'U9_VCC', 'AGND'],
      parts: [
        { ref: 'U9', expectedPackage: 'TSSOP-16', expectedNets: ['ANT', 'U9_VCC'] },
        { ref: 'L2', expectedPackage: 'T50-2' },
        { ref: 'C72', expectedPackage: '0603' },
      ],
    },
  ];

  const pcbParts = [
    {
      ref: 'U9',
      footprint: 'TSSOP-16_L5.0-W4.4-P0.65',
      addIntoBom: true,
      pins: [
        { number: '7', net: 'ANT' },
        { number: '10', net: 'TOR1_IN' },
        { number: '16', net: 'U9_VCC' },
      ],
    },
    {
      ref: 'U10',
      footprint: 'TSSOP-16_L5.0-W4.4-P0.65',
      addIntoBom: true,
      pins: [
        { number: '6', net: 'TOR1_OUT' },
        { number: '7', net: 'BPF_OUT' },
        { number: '8', net: 'AGND' },
      ],
    },
    {
      ref: 'L2',
      footprint: 'IND-TH_T50-2',
      addIntoBom: true,
      pins: [
        { number: '1', net: 'TOR1_IN' },
        { number: '2', net: 'TOR1_OUT' },
      ],
    },
    {
      ref: 'FB1',
      footprint: '0603',
      addIntoBom: true,
      pins: [
        { number: '1', net: 'A5V' },
        { number: '2', net: 'U9_VCC' },
      ],
    },
    {
      ref: 'C72',
      footprint: 'CAP-SMD_0603',
      addIntoBom: true,
      pins: [
        { number: '1', net: 'U9_VCC' },
        { number: '2', net: 'AGND' },
      ],
    },
    {
      ref: 'L3',
      footprint: '0805',
      addIntoBom: false,
      pins: [
        { number: '1', net: 'TOR1_IN' },
        { number: '2', net: 'TOR1_OUT' },
      ],
    },
    {
      ref: 'R24',
      footprint: '0603',
      addIntoBom: false, // Properly marked DNP -> A5V/A3V3 short risk neutralized!
      pins: [
        { number: '1', net: 'A5V' },
        { number: '2', net: 'A3V3' },
      ],
    },
  ];

  const t0 = performance.now();
  const report = reconcileBriefVsPcb(briefModules, pcbParts);
  const elapsedMs = performance.now() - t0;

  assert.equal(report.readyForFloorplan, true, `Unexpected blockers: ${JSON.stringify(report.questions)}`);
  assert.equal(report.blockerCount, 0);
  assert.equal(report.warningCount, 0);
  assert.equal(report.dnpConflicts.length, 0);
  assert.equal(report.questions.length, 0);
  assert.equal(report.stats.matchedActiveRefCount, 5);
  assert.ok(elapsedMs < 200, `Deterministic reconcile should complete well under 200 ms, took ${elapsedMs.toFixed(2)} ms`);
});
