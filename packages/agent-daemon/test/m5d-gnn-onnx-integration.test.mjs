import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyzeAnchorSubcircuitGnn,
  analyzeBoardDecouplingGnn,
  classifyGnnComponent,
  classifyGnnNet,
  extractIcSubgraphFromScene,
} from '../dist/pcb/gnnSubcircuit.js';
import { getRustCoreStatus, shutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';

const MM = 1_000_000;

function makePad(id, number, net, xMm, yMm, wMm = 0.5, hMm = 0.5) {
  return {
    id,
    number,
    net,
    layer: 1,
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    bounds: {
      minXNm: Math.round((xMm - wMm / 2) * MM),
      minYNm: Math.round((yMm - hMm / 2) * MM),
      maxXNm: Math.round((xMm + wMm / 2) * MM),
      maxYNm: Math.round((yMm + hMm / 2) * MM),
    },
  };
}

function makeTwoPin(ref, name, n1, n2, cxMm, cyMm, lenMm = 1.6, widMm = 0.8) {
  const dx = lenMm / 2 - 0.25;
  return {
    id: `id_${ref}`,
    ref,
    name,
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: Math.round(cxMm * MM),
    yNm: Math.round(cyMm * MM),
    frame: {
      minXNm: Math.round((cxMm - lenMm / 2) * MM),
      minYNm: Math.round((cyMm - widMm / 2) * MM),
      maxXNm: Math.round((cxMm + lenMm / 2) * MM),
      maxYNm: Math.round((cyMm + widMm / 2) * MM),
    },
    bounds: {
      minXNm: Math.round((cxMm - lenMm / 2) * MM),
      minYNm: Math.round((cyMm - widMm / 2) * MM),
      maxXNm: Math.round((cxMm + lenMm / 2) * MM),
      maxYNm: Math.round((cyMm + widMm / 2) * MM),
    },
    pins: [
      makePad(`${ref}_1`, '1', n1, cxMm - dx, cyMm, 0.5, widMm),
      makePad(`${ref}_2`, '2', n2, cxMm + dx, cyMm, 0.5, widMm),
    ],
  };
}

function makeQfn48(ref, name, cxMm, cyMm, pinNets) {
  const pins = [];
  const pitch = 0.5;
  const sideOffset = 3.5;
  // 12 pins per side: left(1..12), bottom(13..24), right(25..36), top(37..48)
  for (let i = 0; i < 12; i++) {
    const off = (i - 5.5) * pitch;
    pins.push(makePad(`${ref}_p${i + 1}`, String(i + 1), pinNets[i + 1] ?? '', cxMm - sideOffset, cyMm - off, 0.7, 0.28));
  }
  for (let i = 0; i < 12; i++) {
    const off = (i - 5.5) * pitch;
    pins.push(makePad(`${ref}_p${i + 13}`, String(i + 13), pinNets[i + 13] ?? '', cxMm + off, cyMm - sideOffset, 0.28, 0.7));
  }
  for (let i = 0; i < 12; i++) {
    const off = (i - 5.5) * pitch;
    pins.push(makePad(`${ref}_p${i + 25}`, String(i + 25), pinNets[i + 25] ?? '', cxMm + sideOffset, cyMm + off, 0.7, 0.28));
  }
  for (let i = 0; i < 12; i++) {
    const off = (i - 5.5) * pitch;
    pins.push(makePad(`${ref}_p${i + 37}`, String(i + 37), pinNets[i + 37] ?? '', cxMm - off, cyMm + sideOffset, 0.28, 0.7));
  }
  pins.push(makePad(`${ref}_p49`, '49', 'AGND', cxMm, cyMm, 4.0, 4.0));
  return {
    id: `id_${ref}`,
    ref,
    name,
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: Math.round(cxMm * MM),
    yNm: Math.round(cyMm * MM),
    frame: {
      minXNm: Math.round((cxMm - 3.85) * MM),
      minYNm: Math.round((cyMm - 3.85) * MM),
      maxXNm: Math.round((cxMm + 3.85) * MM),
      maxYNm: Math.round((cyMm + 3.85) * MM),
    },
    bounds: {
      minXNm: Math.round((cxMm - 3.85) * MM),
      minYNm: Math.round((cyMm - 3.85) * MM),
      maxXNm: Math.round((cxMm + 3.85) * MM),
      maxYNm: Math.round((cyMm + 3.85) * MM),
    },
    pins,
  };
}

function buildCoderAudioScene() {
  const coderPins = {
    1: 'AGND',
    2: '$2N45',
    3: '$1N143',
    4: '$1N144',
    5: 'AGND',
    6: '$1N145',
    7: '$1N146',
    8: '$2N44',
    14: '$2N30',
    16: '$2N9',
    17: '+3V3',
    18: 'DGND',
    19: '$2N42',
    26: '$2N61',
    27: '$2N62',
    40: '$2N50',
    44: '$2N51',
    45: '+3V3',
    46: 'AGND',
  };
  const mcuPins = {
    1: '+3V3',
    2: 'DGND',
    5: '$XTAL_IN',
    6: '$XTAL_OUT',
    16: '+3V3',
    17: 'DGND',
    20: '$2N9_FAR',
    24: '$2N62',
    25: '$2N61',
    32: '+3V3',
    33: 'DGND',
  };
  const ldo = {
    id: 'id_U_LDO',
    ref: 'U_LDO',
    name: 'AMS1117-3.3',
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: Math.round(50 * MM),
    yNm: Math.round(50 * MM),
    frame: { minXNm: 48 * MM, minYNm: 48 * MM, maxXNm: 52 * MM, maxYNm: 52 * MM },
    bounds: { minXNm: 48 * MM, minYNm: 48 * MM, maxXNm: 52 * MM, maxYNm: 52 * MM },
    pins: [
      makePad('ldo_1', '1', '+5V', 48.5, 50),
      makePad('ldo_2', '2', 'DGND', 50, 50),
      makePad('ldo_3', '3', '+3V3', 51.5, 50),
      makePad('ldo_4', '4', '+3V3', 51.5, 51),
      makePad('ldo_5', '5', '+3V3', 50, 51.5),
    ],
  };

  // All passives deliberately placed at arbitrary unrelated board-edge coords (zero coordinate signal!)
  const parts = [
    makeQfn48('CODER', 'AK5552VN', 20, 20, coderPins),
    makeQfn48('U_MCU', 'STM32F405', 45, 20, mcuPins),
    ldo,
    // RC filter chain 1 ($2N45): A5V -> R30 -> $2N45 -> C85(100nF), C83(22uF), C84(22uF) -> CODER.2
    makeTwoPin('R30', '10R', 'A5V', '$2N45', 80, 10, 1.6, 0.8),
    makeTwoPin('C85', '100nF', '$2N45', 'AGND', 82, 10, 1.6, 0.8),
    makeTwoPin('C83', '22uF', '$2N45', 'AGND', 84, 10, 3.2, 1.6),
    makeTwoPin('C84', '22uF', '$2N45', 'AGND', 86, 10, 3.2, 1.6),
    // RC filter chain 2 ($2N44)
    makeTwoPin('R31', '10R', 'A5V', '$2N44', 80, 14, 1.6, 0.8),
    makeTwoPin('C88', '100nF', '$2N44', 'AGND', 82, 14, 1.6, 0.8),
    makeTwoPin('C86', '4.7uF', '$2N44', 'AGND', 84, 14, 2.5, 1.3),
    // Diff pair 1 + bridge cap C22 directly across CODER.3/4
    makeTwoPin('R21', '100R', '$1N143', '$EXT_INP1', 80, 18, 1.6, 0.8),
    makeTwoPin('R22', '100R', '$1N144', '$EXT_INN1', 82, 18, 1.6, 0.8),
    makeTwoPin('C22', '1nF', '$1N143', '$1N144', 84, 18, 1.6, 0.8),
    // VCOM bypass bank ($2N42)
    makeTwoPin('C94', '100nF', '$2N42', 'AGND', 80, 22, 1.6, 0.8),
    makeTwoPin('C95', '4.7uF', '$2N42', 'AGND', 82, 22, 2.5, 1.3),
    // Shared +3V3 rail decoupling caps (multi-IC competing: CODER, U_MCU, U_LDO)
    makeTwoPin('C_DVDD_HF', '100nF', '+3V3', 'DGND', 80, 26, 1.6, 0.8),
    makeTwoPin('C_DVDD_BULK', '10uF', '+3V3', 'DGND', 82, 26, 3.2, 1.6),
    // Series clock resistor
    makeTwoPin('R29', '33R', '$2N9', '$2N9_FAR', 80, 30, 1.6, 0.8),
    // Crystal + load cap on U_MCU + ESD TVS to test Hybrid Rule+GNN guard overrides
    makeTwoPin('Y1', '16MHz', '$XTAL_IN', '$XTAL_OUT', 80, 34, 3.2, 2.5),
    makeTwoPin('C_XTAL1', '18pF', '$XTAL_IN', 'DGND', 82, 34, 1.6, 0.8),
    makeTwoPin('D_ESD1', 'USBLC6-2SC6', '$1N143', 'AGND', 84, 34, 3.0, 2.8),
  ];

  return {
    target: { project: 'proj', pcb: 'pcb_test', tab: 'tab1' },
    selected: ['id_CODER'],
    board: { minXNm: 0, minYNm: 0, maxXNm: 100 * MM, maxYNm: 80 * MM },
    outlineId: 'outline_1',
    silk: [],
    parts,
    obstacles: [],
  };
}

test('M5d: Rust core reports packaged ONNX + 526-template assets available', () => {
  const status = getRustCoreStatus();
  assert.equal(status.available, true, 'eda-core-cli binary should be built');
  assert.equal(status.gnnModelAvailable, true, 'subcircuit_gnn.onnx should be located');
  assert.equal(status.gnnTemplatesAvailable, true, 'templates.jsonl + template_index.bin should be located');
});

test('M5d: Schema classifiers match v2 training contract on anonymous LCEDA nets, V_* rails & sense guards', () => {
  assert.deepEqual(classifyGnnNet('$2N45'), { isPower: false, isGnd: false });
  assert.deepEqual(classifyGnnNet('A5V'), { isPower: true, isGnd: false });
  assert.deepEqual(classifyGnnNet('+3V3'), { isPower: true, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_IMU'), { isPower: true, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_ANA'), { isPower: true, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_3V3_DIG'), { isPower: true, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_SENSE'), { isPower: false, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_DET'), { isPower: false, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_FB'), { isPower: false, isGnd: false });
  assert.deepEqual(classifyGnnNet('V_DIV_1'), { isPower: false, isGnd: false });
  assert.deepEqual(classifyGnnNet('AGND'), { isPower: false, isGnd: true });
  assert.equal(classifyGnnComponent('CODER', 'AK5552VN', 49), 'IC');
  assert.equal(classifyGnnComponent('D_ESD1', 'USBLC6-2SC6', 2), 'TVS');
  assert.equal(classifyGnnComponent('Y1', '16MHz', 2), 'XTAL');
});

test('M5d: Stage 3 anchor GraphGPS v2 inference + Head 4 physical priors + 1750-template retrieval on CODER scene', async (t) => {
  t.after(() => shutdownRustWorker());
  const scene = buildCoderAudioScene();
  const sg = extractIcSubgraphFromScene(scene, 'CODER');
  assert.ok(sg, 'should extract CODER subgraph');
  assert.ok(sg.nodeFeats.length >= 20, `expected >=20 nodes, got ${sg.nodeFeats.length}`);
  assert.equal(sg.pairs[0].feats.length, 20, 'v2 pair_feats should have 20 dims');

  const prior = await analyzeAnchorSubcircuitGnn(scene, 'CODER', { topK: 3 });
  assert.ok(prior, 'Rust ONNX inference should return AnchorGnnPrior');
  assert.equal(prior.engine, 'rust_onnx_zero_dep');
  assert.ok(prior.arch.startsWith('gps_v2'), `expected gps_v2* arch, got ${prior.arch}`);
  assert.equal(prior.schematic_used, false);
  assert.ok(prior.latency_ms < 80, `expected fast CPU inference, got ${prior.latency_ms}ms`);

  const byRef = new Map(prior.roles.map((r) => [r.ref, r]));
  // Anonymous RC filter feed & HF/Bulk caps predicted accurately by pure GraphGPS without net names or coords!
  assert.equal(byRef.get('R30')?.role, 'rc_lc_filter_feed');
  assert.equal(byRef.get('R30')?.source, 'gnn');
  assert.equal(byRef.get('C85')?.role, 'hf_decoupling');
  assert.equal(byRef.get('C83')?.role, 'bulk_decoupling');
  assert.equal(byRef.get('C84')?.role, 'bulk_decoupling');
  assert.equal(byRef.get('R31')?.role, 'rc_lc_filter_feed');
  assert.equal(byRef.get('C88')?.role, 'hf_decoupling');
  assert.equal(byRef.get('C94')?.role, 'hf_decoupling');
  assert.equal(byRef.get('C95')?.role, 'bulk_decoupling');

  // v2 Head 4 physical placement prior preserves inward-to-outward HF -> Bulk -> RC Feed chain ordering!
  const pC85 = byRef.get('C85')?.placement_prior;
  const pC83 = byRef.get('C83')?.placement_prior;
  const pR30 = byRef.get('R30')?.placement_prior;
  assert.ok(pC85 && pC83 && pR30, 'Head 4 placement_prior should be populated for v2 GraphGPS');
  assert.ok(
    pC85.pred_dist_mm < pR30.pred_dist_mm,
    `HF cap C85 (${pC85.pred_dist_mm}mm) should be closer than RC feed R30 (${pR30.pred_dist_mm}mm)`,
  );
  assert.ok(
    pC85.chain_rank < pC83.chain_rank && pC83.chain_rank < pR30.chain_rank,
    `Expected monotonic chain_rank C85(${pC85.chain_rank}) < C83(${pC83.chain_rank}) < R30(${pR30.chain_rank})`,
  );
  assert.ok(pC85.same_layer_prob > 0.7, `expected same_layer_prob > 0.7, got ${pC85.same_layer_prob}`);

  // Hybrid crisp rule overrides trigger cleanly on diff_bridge_cap & esd_protection
  assert.equal(byRef.get('C22')?.role, 'diff_bridge_cap');
  assert.equal(byRef.get('C22')?.source, 'rule_override');
  assert.equal(byRef.get('D_ESD1')?.role, 'esd_protection');
  assert.equal(byRef.get('D_ESD1')?.source, 'rule_override');

  // Top-3 templates retrieved from 1,750-template 7-family index with real placement priors
  assert.equal(prior.top_templates.length, 3);
  assert.ok(prior.top_templates[0].score >= prior.top_templates[1].score);
  assert.ok(prior.top_templates[0].score > 0.65);

  // Shared +3V3 rail suggestions populated
  const sharedRefs = new Set(prior.shared_rail_suggestions.map((s) => s.ref));
  assert.ok(sharedRefs.has('C_DVDD_HF'), 'should surface shared-rail suggestion for C_DVDD_HF');
  assert.ok(sharedRefs.has('C_DVDD_BULK'), 'should surface shared-rail suggestion for C_DVDD_BULK');

  // Also check U_MCU anchor triggers crisp rule override for xtal_load_cap
  const mcuPrior = await analyzeAnchorSubcircuitGnn(scene, 'U_MCU', { topK: 2 });
  assert.ok(mcuPrior);
  const mcuByRef = new Map(mcuPrior.roles.map((r) => [r.ref, r]));
  assert.equal(mcuByRef.get('C_XTAL1')?.role, 'xtal_load_cap');
  assert.equal(mcuByRef.get('C_XTAL1')?.source, 'rule_override');
});

test('M5d: Stage 1 board-wide decoupling GNN advisory scan responds to schematic proximity coordinates', async (t) => {
  t.after(() => shutdownRustWorker());
  const scene = buildCoderAudioScene();
  const hintsPure = await analyzeBoardDecouplingGnn(scene);
  assert.ok(hintsPure.has('C_DVDD_HF'), 'Stage 1 should rank C_DVDD_HF');
  assert.ok(hintsPure.has('C_DVDD_BULK'), 'Stage 1 should rank C_DVDD_BULK');
  assert.equal(hintsPure.get('C_DVDD_BULK').role, 'bulk_decoupling');
  assert.equal(hintsPure.get('C_DVDD_BULK').schematic_used, false);

  // Place C_DVDD_HF right next to U_MCU on sheet_mcu, while CODER sits on sheet_audio -> schematic flips ownership to U_MCU!
  const schPlacements = [
    { ref: 'U_MCU', sheetId: 'sheet_mcu', x: 500, y: 500, sheetDiag: 2000 },
    { ref: 'C_DVDD_HF', sheetId: 'sheet_mcu', x: 525, y: 515, sheetDiag: 2000 },
    { ref: 'CODER', sheetId: 'sheet_audio', x: 500, y: 500, sheetDiag: 2000 },
    { ref: 'U_LDO', sheetId: 'sheet_pwr', x: 500, y: 500, sheetDiag: 2000 },
    { ref: 'C_DVDD_BULK', sheetId: 'sheet_pwr', x: 520, y: 510, sheetDiag: 2000 },
  ];
  const hintsSch = await analyzeBoardDecouplingGnn(scene, { schPlacements });
  const hfSch = hintsSch.get('C_DVDD_HF');
  const bulkSch = hintsSch.get('C_DVDD_BULK');
  assert.ok(hfSch && bulkSch);
  assert.equal(hfSch.schematic_used, true);
  assert.equal(hfSch.top_owners[0].target_ic, 'U_MCU', 'Schematic proximity should rank U_MCU #1 for C_DVDD_HF');
  assert.equal(bulkSch.top_owners[0].target_ic, 'U_LDO', 'Schematic proximity should rank U_LDO #1 for C_DVDD_BULK');
});
