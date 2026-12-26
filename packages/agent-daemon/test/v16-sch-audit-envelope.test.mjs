import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SHEET_PRESETS,
  bboxesOverlap,
  computeSheetSafeArea,
  countWireCrossingSites,
  detectPinExitBends,
  estimateComponentTextBBoxes,
  estimateDraftComponentEnvelope,
  estimateSchematicTextBBox,
} from '../dist/tools/edaGeometry.js';
import {
  analyzeElectricalIntent,
  computeSchematicAuditVerdict,
  detectUnnamedVoltagePowerRails,
} from '../dist/tools/edaAuditTidyService.js';
import {
  compileDraftBlueprintWithJudge,
  planOrthogonalSlotsFromDraft,
} from '../dist/tools/schNeuralAdvisor.js';

function makeNetlist(components) {
  const nets = new Map();
  for (const c of components) {
    for (const p of c.pins) {
      const net = (p.net || '').trim();
      if (!net) continue;
      const arr = nets.get(net) ?? [];
      arr.push({
        designator: c.designator,
        pin: p.pin,
        pinName: p.name ?? '',
        dnp: Boolean(c.dnp),
      });
      nets.set(net, arr);
    }
  }
  return {
    components: components.map((c) => ({
      designator: c.designator,
      part: c.part ?? '',
      value: c.value ?? '',
      description: c.description ?? '',
      lcsc: c.lcsc ?? '',
      dnp: Boolean(c.dnp),
      pins: c.pins.map((p) => ({ number: p.pin, name: p.name ?? '', net: p.net ?? '' })),
    })),
    nets,
  };
}

test('1. Module B1: A-series title block presets calibrated to measured 700x180 EasyEDA Pro TABLE size', () => {
  for (const key of ['A4', 'A3', 'A2', 'A1', 'A0']) {
    assert.equal(SHEET_PRESETS[key].titleBlockWidth, 700, `${key} titleBlockWidth`);
    assert.equal(SHEET_PRESETS[key].titleBlockHeight, 180, `${key} titleBlockHeight`);
  }
  const safeA4 = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, width: 1170, height: 825 }],
    { showTitleBlock: true, titleBlockData: { Width: { value: 1170 }, Height: { value: 825 } } },
  );
  assert.ok(safeA4.title_block_bbox);
  assert.equal(safeA4.title_block_bbox.maxX - safeA4.title_block_bbox.minX, 700);
  assert.equal(safeA4.title_block_bbox.maxY - safeA4.title_block_bbox.minY, 180);
});

test('2. Module B2: single-source schematic text & Draft component envelope scale with text and flags', () => {
  const shortTxt = estimateSchematicTextBBox(100, 200, 'R1', 10);
  const longTxt = estimateSchematicTextBBox(100, 200, 'VREF_PRECISION_1V0', 10);
  assert.ok(longTxt.maxX - longTxt.minX > shortTxt.maxX - shortTxt.minX);

  const body = { minX: 95, minY: 185, maxX: 105, maxY: 215 };
  const full = { minX: 95, minY: 175, maxX: 105, maxY: 225 };
  const txtBoxes = estimateComponentTextBBoxes(body, full, 2, 'C15', '100nF/50V');
  assert.equal(txtBoxes.length, 1);
  assert.ok(txtBoxes[0].maxX > body.maxX + 34, 'long value widens vertical passive text box');

  const envNoFlag = estimateDraftComponentEnvelope(body, full, 2, { refText: 'C15', valueText: '100nF' });
  const envWithFlags = estimateDraftComponentEnvelope(body, full, 2, {
    refText: 'C15',
    valueText: '100nF',
    hasPowerFlag: true,
    hasGndFlag: true,
  });
  assert.ok(envWithFlags.maxY >= envNoFlag.maxY + 24);
  assert.ok(envWithFlags.minY <= envNoFlag.minY - 24);
});

test('3. Module B3: S-22 pin-exit bend detector & objective 90-degree wire crossing telemetry', () => {
  // Pin facing RIGHT (rot=0) at (100, 100):
  // - Clean straight-out trunk + branch does NOT trigger S-22
  const cleanBends = detectPinExitBends(
    [{ designator: 'U1', pinNumber: '1', x: 100, y: 100, rotation: 0 }],
    [
      {
        primitiveId: 'w1',
        segments: [
          [{ x: 100, y: 100 }, { x: 120, y: 100 }],
          [{ x: 120, y: 100 }, { x: 120, y: 140 }],
        ],
      },
    ],
  );
  assert.equal(cleanBends.length, 0);

  // - Immediate 90° bend right at pin tip AND reverse wire along pin body DO trigger S-22
  const badBends = detectPinExitBends(
    [
      { designator: 'U1', pinNumber: '2', x: 100, y: 100, rotation: 0 },
      { designator: 'U1', pinNumber: '3', x: 100, y: 120, rotation: 0 },
    ],
    [
      { primitiveId: 'w_perp', segments: [[{ x: 100, y: 100 }, { x: 100, y: 140 }]] },
      { primitiveId: 'w_rev', segments: [[{ x: 100, y: 120 }, { x: 80, y: 120 }]] },
    ],
  );
  assert.equal(badBends.length, 2);
  assert.equal(badBends.find((b) => b.pin === '2')?.reason, 'perpendicular_at_tip');
  assert.equal(badBends.find((b) => b.pin === '3')?.reason, 'reverse_along_pin');

  // Clean 90° interior crossing is counted objectively and NEVER fails verdict
  const crossStats = countWireCrossingSites([
    { primitiveId: 'wA', net: 'SIG_A', segments: [[{ x: 100, y: 200 }, { x: 200, y: 200 }]] },
    { primitiveId: 'wB', net: 'SIG_B', segments: [[{ x: 150, y: 150 }, { x: 150, y: 250 }]] },
  ]);
  assert.equal(crossStats.crossing_sites, 1);
  assert.equal(crossStats.total_wire_segments, 2);
});

test('4. Module A fault injection: E009 catches 2-pin same-net short and exempts DNP / jumpers', () => {
  const nl = makeNetlist([
    {
      designator: 'R10',
      value: '10k',
      pins: [
        { pin: '1', name: '1', net: 'SIG_X' },
        { pin: '2', name: '2', net: 'SIG_X' },
      ],
    },
    {
      designator: 'R11',
      value: '0R',
      dnp: true,
      pins: [
        { pin: '1', name: '1', net: 'SIG_X' },
        { pin: '2', name: '2', net: 'SIG_X' },
      ],
    },
    {
      designator: 'JP1',
      part: 'Jumper_2P',
      pins: [
        { pin: '1', name: '1', net: 'GND' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const issues = analyzeElectricalIntent(nl);
  const e009 = issues.filter((i) => i.code === 'E009');
  assert.equal(e009.length, 1);
  assert.equal(e009[0].severity, 'error');
  assert.deepEqual(e009[0].refs, ['R10']);
});

test('5. Module A fault injection: E010 catches power-to-GND short on pins and co-located flags', () => {
  const nl = makeNetlist([
    {
      designator: 'U1',
      part: 'AMS1117-3.3',
      pins: [
        { pin: '1', name: 'GND', net: '+3V3' },
        { pin: '2', name: 'VOUT', net: '+3V3' },
        { pin: '3', name: 'VIN', net: '+3V3' },
      ],
    },
  ]);
  const issues = analyzeElectricalIntent(nl, undefined, [
    { kind: 'VCC', net: '+5V', x: 300, y: 400 },
    { kind: 'GND', net: 'GND', x: 300, y: 400 },
  ]);
  const e010 = issues.filter((i) => i.code === 'E010');
  assert.equal(e010.length, 2, 'must detect both pin-level and co-located flag-level power/GND shorts');
  assert.ok(e010.every((i) => i.severity === 'error'));
});

test('6. Module A fault injection: E011 catches optocoupler primary/secondary shared GND and clears when isolated', () => {
  const badNl = makeNetlist([
    {
      designator: 'U5',
      part: 'PC817C',
      pins: [
        { pin: '1', name: 'A', net: 'LED_A' },
        { pin: '2', name: 'K', net: 'GND' },
        { pin: '3', name: 'E', net: 'GND' },
        { pin: '4', name: 'C', net: 'FB_COMP' },
      ],
    },
  ]);
  const badIssues = analyzeElectricalIntent(badNl);
  assert.equal(badIssues.filter((i) => i.code === 'E011').length, 1);

  // Negative control: separate primary PGND vs secondary SGND
  const goodNl = makeNetlist([
    {
      designator: 'U5',
      part: 'PC817C',
      pins: [
        { pin: '1', name: 'A', net: 'LED_A' },
        { pin: '2', name: 'K', net: 'SGND' },
        { pin: '3', name: 'E', net: 'PGND' },
        { pin: '4', name: 'C', net: 'FB_COMP' },
      ],
    },
  ]);
  const goodIssues = analyzeElectricalIntent(goodNl);
  assert.equal(goodIssues.filter((i) => i.code === 'E011').length, 0);
});

test('7. Module A fault injection: I003 catches Type-C missing CC pulldown and clears with 5.1k resistors', () => {
  const badNl = makeNetlist([
    {
      designator: 'J1',
      part: 'TYPE-C-16P',
      pins: [
        { pin: 'A5', name: 'CC1', net: 'CC1_NET' },
        { pin: 'B5', name: 'CC2', net: '' },
        { pin: 'A9', name: 'VBUS', net: '+5V' },
        { pin: 'A12', name: 'GND', net: 'GND' },
      ],
    },
  ]);
  const badIssues = analyzeElectricalIntent(badNl);
  assert.equal(badIssues.filter((i) => i.code === 'I003').length, 1);

  const goodNl = makeNetlist([
    {
      designator: 'J1',
      part: 'TYPE-C-16P',
      pins: [
        { pin: 'A5', name: 'CC1', net: 'CC1' },
        { pin: 'B5', name: 'CC2', net: 'CC2' },
        { pin: 'A9', name: 'VBUS', net: '+5V' },
        { pin: 'A12', name: 'GND', net: 'GND' },
      ],
    },
    {
      designator: 'R1',
      value: '5.1k',
      pins: [
        { pin: '1', name: '1', net: 'CC1' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
    {
      designator: 'R2',
      value: '5.1k',
      pins: [
        { pin: '1', name: '1', net: 'CC2' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const goodIssues = analyzeElectricalIntent(goodNl);
  assert.equal(goodIssues.filter((i) => i.code === 'I003').length, 0);
});

test('8. Module A fault injection: I004 catches unpulled open-drain/I2C and floating MCU NRST', () => {
  const mcuPins = Array.from({ length: 16 }, (_, idx) => ({
    pin: String(idx + 1),
    name: idx === 0 ? 'VDD' : idx === 1 ? 'GND' : idx === 2 ? 'NRST' : idx === 3 ? 'I2C1_SDA' : `PA${idx}`,
    net: idx === 0 ? '+3V3' : idx === 1 ? 'GND' : idx === 2 ? '' : idx === 3 ? 'SDA_BUS' : `SIG${idx}`,
  }));
  const badNl = makeNetlist([
    { designator: 'U1', part: 'STM32G030', pins: mcuPins },
    {
      designator: 'U2',
      part: 'SHT30',
      pins: [
        { pin: '1', name: 'SDA', net: 'SDA_BUS' },
        { pin: '2', name: 'VDD', net: '+3V3' },
        { pin: '3', name: 'GND', net: 'GND' },
        { pin: '4', name: 'SCL', net: 'SCL_BUS' },
      ],
    },
    {
      designator: 'C1',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: '+3V3' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const badI004 = analyzeElectricalIntent(badNl).filter((i) => i.code === 'I004');
  assert.equal(badI004.length, 2, 'must catch both floating NRST and unpulled SDA_BUS');

  // Fix both: tie NRST to R_RST + add R_SDA pull-up to +3V3
  mcuPins[2].net = 'NRST_NET';
  const goodNl = makeNetlist([
    { designator: 'U1', part: 'STM32G030', pins: mcuPins },
    {
      designator: 'U2',
      part: 'SHT30',
      pins: [
        { pin: '1', name: 'SDA', net: 'SDA_BUS' },
        { pin: '2', name: 'VDD', net: '+3V3' },
        { pin: '3', name: 'GND', net: 'GND' },
        { pin: '4', name: 'SCL', net: 'SCL_BUS' },
      ],
    },
    {
      designator: 'R3',
      value: '4.7k',
      pins: [
        { pin: '1', name: '1', net: 'SDA_BUS' },
        { pin: '2', name: '2', net: '+3V3' },
      ],
    },
    {
      designator: 'R4',
      value: '10k',
      pins: [
        { pin: '1', name: '1', net: 'NRST_NET' },
        { pin: '2', name: '2', net: '+3V3' },
      ],
    },
    {
      designator: 'C1',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: '+3V3' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const goodI004 = analyzeElectricalIntent(goodNl).filter((i) => i.code === 'I004');
  assert.equal(goodI004.length, 0);
});

test('9. Module A: unnamed voltage power rails & 3-state verdict anti-greenwashing', () => {
  const nl = makeNetlist([
    {
      designator: 'C1',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: 'VCC' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
    {
      designator: 'C2',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: '+3V3' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
    {
      designator: 'C3',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: 'VREF' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
    {
      designator: 'C4',
      value: '100nF',
      pins: [
        { pin: '1', name: '1', net: 'VREF_1V0' },
        { pin: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  const unnamed = detectUnnamedVoltagePowerRails(nl);
  assert.deepEqual(unnamed, ['VCC', 'VREF']);

  const passed = computeSchematicAuditVerdict({
    drcRequested: true,
    drcChecked: true,
    drcErrors: 0,
    drcWarnings: 0,
    bpHardIssues: 0,
    electricalIntentErrors: 0,
    electricalIntentWarnings: 0,
    outOfSheet: 0,
    overlaps: 0,
    wireIntrusions: 0,
    officialOverlaps: 0,
    danglingPorts: 0,
    danglingWireStubs: 0,
    orphanWires: 0,
    pinExitBends: 0,
    unnamedVoltageRails: [],
  });
  assert.equal(passed.verdict, 'passed');

  const withOpen = computeSchematicAuditVerdict({
    drcRequested: true,
    drcChecked: true,
    drcErrors: 0,
    drcWarnings: 0,
    bpHardIssues: 0,
    electricalIntentErrors: 0,
    electricalIntentWarnings: 0,
    outOfSheet: 0,
    overlaps: 0,
    wireIntrusions: 0,
    officialOverlaps: 0,
    danglingPorts: 0,
    danglingWireStubs: 0,
    orphanWires: 0,
    pinExitBends: 0,
    unnamedVoltageRails: unnamed,
  });
  assert.equal(withOpen.verdict, 'passed_with_open_items');
  assert.ok(withOpen.open_items.some((x) => x.includes('VCC') && x.includes('VREF')));

  const incomplete = computeSchematicAuditVerdict({
    drcRequested: true,
    drcChecked: true,
    drcErrors: 0,
    drcWarnings: 0,
    bpHardIssues: 0,
    electricalIntentErrors: 1,
    electricalIntentWarnings: 0,
    outOfSheet: 0,
    overlaps: 0,
    wireIntrusions: 0,
    officialOverlaps: 0,
    danglingPorts: 0,
    danglingWireStubs: 0,
    orphanWires: 0,
    pinExitBends: 0,
    unnamedVoltageRails: [],
  });
  assert.equal(incomplete.verdict, 'incomplete');
  assert.ok(incomplete.blockers.length >= 1);
});

test('10. Module C: Draft slot planner respects unified text/flag envelope and >=100 inter-block breathing room', () => {
  const makeTwoPinGeom = (uuid) => ({
    symbolUuid: uuid,
    bodyBBox: { minX: -5, minY: -10, maxX: 5, maxY: 10 },
    fullBBox: { minX: -5, minY: -20, maxX: 5, maxY: 20 },
    twoPinOrientation: 'vertical',
    pins: [
      { pinNumber: '1', pinName: '1', x: 0, y: 20, rotation: 90, side: 'top' },
      { pinNumber: '2', pinName: '2', x: 0, y: -20, rotation: 270, side: 'bottom' },
    ],
  });
  const geomByRef = new Map([
    ['C1', makeTwoPinGeom('sym-c1')],
    ['C2', makeTwoPinGeom('sym-c2')],
    ['R1', makeTwoPinGeom('sym-r1')],
  ]);
  const prior = {
    model: 'Draft',
    model_id: 'draft',
    blocks: [
      { block_id: 0, refs: ['C1', 'C2'], mean_flow_x: 0.2 },
      { block_id: 1, refs: ['R1'], mean_flow_x: 0.8 },
    ],
    components: [
      {
        ref: 'C1',
        category: 'C',
        block_id: 0,
        flow_rank_x: 0.1,
        rail_level_y: 0,
        pin_axis_intent: 'vertical_to_power_up',
        pin_axis_confidence: 0.95,
        polarity_flip: false,
        suggest_mirror_x: false,
        suggested_rotation_deg: 0,
        attach_side: 'R',
        slot_offset_eda: { dx: 0, dy: 0 },
        slot_spacing_eda: { x: 40, y: 40 },
      },
      {
        ref: 'C2',
        category: 'C',
        block_id: 0,
        flow_rank_x: 0.2,
        rail_level_y: 0,
        pin_axis_intent: 'vertical_to_power_up',
        pin_axis_confidence: 0.95,
        polarity_flip: false,
        suggest_mirror_x: false,
        suggested_rotation_deg: 0,
        attach_side: 'R',
        slot_offset_eda: { dx: 0, dy: 0 },
        slot_spacing_eda: { x: 40, y: 40 },
      },
      {
        ref: 'R1',
        category: 'R',
        block_id: 1,
        flow_rank_x: 0.8,
        rail_level_y: 0,
        pin_axis_intent: 'vertical_to_power_up',
        pin_axis_confidence: 0.95,
        polarity_flip: false,
        suggest_mirror_x: false,
        suggested_rotation_deg: 0,
        attach_side: 'R',
        slot_offset_eda: { dx: 0, dy: 0 },
        slot_spacing_eda: { x: 40, y: 40 },
      },
    ],
    nets: [
      { net: '+5V', policy: 'local_power_flag', confidence: 0.95, is_power: true, is_gnd: false },
      { net: 'GND', policy: 'local_power_flag', confidence: 0.95, is_power: false, is_gnd: true },
    ],
  };
  const safeArea = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, width: 1655, height: 1170 }],
    { showTitleBlock: false, titleBlockData: { Width: { value: 1655 }, Height: { value: 1170 } } },
  );
  const components = [
    {
      ref: 'C1',
      value: '100uF/16V',
      geometry: geomByRef.get('C1'),
      pins: [
        { number: '1', netName: '+5V' },
        { number: '2', netName: 'GND' },
      ],
    },
    {
      ref: 'C2',
      value: '100nF/50V',
      geometry: geomByRef.get('C2'),
      pins: [
        { number: '1', netName: '+5V' },
        { number: '2', netName: 'GND' },
      ],
    },
    {
      ref: 'R1',
      value: '10kΩ',
      geometry: geomByRef.get('R1'),
      pins: [
        { number: '1', netName: '+5V' },
        { number: '2', netName: 'GND' },
      ],
    },
  ];
  const slots = planOrthogonalSlotsFromDraft(prior, safeArea, [], undefined, geomByRef, {
    components,
    nets: [
      { name: '+5V', pins: [{ ref: 'C1', pin: '1' }, { ref: 'C2', pin: '1' }, { ref: 'R1', pin: '1' }] },
      { name: 'GND', pins: [{ ref: 'C1', pin: '2' }, { ref: 'C2', pin: '2' }, { ref: 'R1', pin: '2' }] },
    ],
  });
  assert.equal(slots.length, 3);
  const byRef = new Map(slots.map((s) => [s.ref, s]));
  const c1 = byRef.get('C1');
  const c2 = byRef.get('C2');
  const r1 = byRef.get('R1');

  // Verify text+flag envelopes of C1 and C2 do NOT overlap!
  const envOf = (s, val) =>
    estimateDraftComponentEnvelope(
      { minX: s.x - 5, minY: s.y - 10, maxX: s.x + 5, maxY: s.y + 10 },
      { minX: s.x - 5, minY: s.y - 20, maxX: s.x + 5, maxY: s.y + 20 },
      2,
      { refText: s.ref, valueText: val, hasPowerFlag: true, hasGndFlag: true },
    );
  const eC1 = envOf(c1, '100uF/16V');
  const eC2 = envOf(c2, '100nF/50V');
  const eR1 = envOf(r1, '10kΩ');
  assert.equal(bboxesOverlap(eC1, eC2, true), false, 'intra-block text/flag envelopes must not overlap');
  assert.equal(bboxesOverlap(eC1, eR1, true), false);
  assert.equal(bboxesOverlap(eC2, eR1, true), false);

  // Inter-block separation between block 0 (C1,C2) and block 1 (R1) must be >= 100 units!
  const blk0MaxX = Math.max(eC1.maxX, eC2.maxX);
  assert.ok(eR1.minX - blk0MaxX >= 100, `expected inter-block gap >= 100, got ${eR1.minX - blk0MaxX}`);
});

test('11. Draft neural planner absorbs 1-part power orphans and anchors USB-C entry connector at Block #0', async () => {
  const safeArea = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, width: 2340, height: 1655 }],
    { showTitleBlock: false, titleBlockData: { Width: { value: 2340 }, Height: { value: 1655 } } },
  );
  const components = [
    {
      ref: 'J1',
      value: 'TYPE-C-16P',
      pins: [
        { number: 'A9', name: 'VBUS', netName: 'VBUS_5V' },
        { number: 'A5', name: 'CC1', netName: 'USB_CC1' },
        { number: 'B5', name: 'CC2', netName: 'USB_CC2' },
        { number: 'A12', name: 'GND', netName: 'GND' },
      ],
    },
    { ref: 'R1', value: '5.1k', pins: [{ number: '1', netName: 'USB_CC1' }, { number: '2', netName: 'GND' }] },
    { ref: 'R2', value: '5.1k', pins: [{ number: '1', netName: 'USB_CC2' }, { number: '2', netName: 'GND' }] },
    { ref: 'F1', value: '1A', pins: [{ number: '1', netName: 'VBUS_5V' }, { number: '2', netName: 'VBUS_FILT' }] },
    {
      ref: 'U1',
      value: 'RT9013-33GB',
      pins: [
        { number: '1', name: 'VIN', netName: 'VBUS_FILT' },
        { number: '2', name: 'GND', netName: 'GND' },
        { number: '3', name: 'EN', netName: 'LDO_EN' },
        { number: '5', name: 'VOUT', netName: 'VDD_3V3' },
      ],
    },
    { ref: 'R3', value: '10k', pins: [{ number: '1', netName: 'VBUS_FILT' }, { number: '2', netName: 'LDO_EN' }] },
    { ref: 'C1', value: '10uF', pins: [{ number: '1', netName: 'VBUS_FILT' }, { number: '2', netName: 'GND' }] },
    { ref: 'C2', value: '10uF', pins: [{ number: '1', netName: 'VDD_3V3' }, { number: '2', netName: 'GND' }] },
    { ref: 'FB1', value: '600R@100MHz', pins: [{ number: '1', netName: 'VDD_3V3' }, { number: '2', netName: 'AVDD_3V3' }] },
    { ref: 'C3', value: '10uF', pins: [{ number: '1', netName: 'AVDD_3V3' }, { number: '2', netName: 'GND' }] },
    { ref: 'C4', value: '100nF', pins: [{ number: '1', netName: 'AVDD_3V3' }, { number: '2', netName: 'GND' }] },
  ];
  const nets = [
    { name: 'VBUS_5V', pins: ['J1.A9', 'F1.1'] },
    { name: 'USB_CC1', pins: ['J1.A5', 'R1.1'] },
    { name: 'USB_CC2', pins: ['J1.B5', 'R2.1'] },
    { name: 'VBUS_FILT', pins: ['F1.2', 'U1.1', 'R3.1', 'C1.1'] },
    { name: 'LDO_EN', pins: ['U1.3', 'R3.2'] },
    { name: 'VDD_3V3', pins: ['U1.5', 'C2.1', 'FB1.1'] },
    { name: 'AVDD_3V3', pins: ['FB1.2', 'C3.1', 'C4.1'] },
    { name: 'GND', pins: ['J1.A12', 'R1.2', 'R2.2', 'U1.2', 'C1.2', 'C2.2', 'C3.2', 'C4.2'] },
  ];
  const compiled = await compileDraftBlueprintWithJudge({
    components,
    nets,
    safeArea,
    existingObstacles: [],
  });
  assert.ok(compiled, 'Draft+Draft-Judge should compile power chain');
  const singletons = compiled.prior.blocks.filter((b) => b.refs.length === 1);
  assert.equal(singletons.length, 0, `expected 0 power-only singletons, got ${JSON.stringify(singletons)}`);
  const j1Slot = compiled.suggested_slots.find((s) => s.ref === 'J1');
  assert.ok(j1Slot, 'J1 slot must exist');
  assert.equal(j1Slot.block_id, 0, `expected USB-C J1 to anchor Block #0, got block_id=${j1Slot.block_id}`);
});
