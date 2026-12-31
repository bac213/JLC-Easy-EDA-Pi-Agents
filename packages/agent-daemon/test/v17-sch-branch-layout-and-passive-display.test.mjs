import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolvePassiveDisplayName,
  placeSchematicComponents,
  connectSchematicNets,
  shouldAutoLabelLocalDirectNet,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  compileDraftBlueprintWithJudge,
  autoOrient2PinSlots,
} from '../dist/tools/schNeuralAdvisor.js';
import {
  sandboxSchBlock,
  commitSchBlockSandbox,
  clearSchSandboxCache,
} from '../dist/tools/schBlockSandbox.js';
import {
  planHomingAndReflow,
  tidySchematic,
} from '../dist/tools/edaAuditTidyService.js';
import {
  classifySchNetCanonical,
} from '../dist/tools/schNetClassifier.js';
import {
  estimateComponentTextBBoxes,
  bboxesOverlap,
  mergeBBoxes,
  transformLocalBBox,
} from '../dist/tools/edaGeometry.js';
const loadExt = async (name) => {
  const m = await import('../../agent-assets/extensions/eda-tools/' + name + '.ts');
  return m.default ?? m;
};

// ============================================================================
// 1. Passive display value hygiene (replace `={制造商编号}` / MPN with value)
// ============================================================================

test('1. resolvePassiveDisplayName replaces ={制造商编号} / raw MPN with concise value on passives only', () => {
  // R1 (C25905): LCSC defaults name to ={制造商编号}, blueprint supplies value: "5.1k"
  assert.equal(
    resolvePassiveDisplayName(
      'R1',
      { name: '={制造商编号}', manufacturerId: '0402WGF5101TCE' },
      { name: '0402WGF5101TCE', description: '5.1KΩ(5101) ±1% 编带' },
      '5.1k',
    ),
    '5.1kΩ',
  );

  // R6 (C21190): literal MPN in name, blueprint supplies "1k"
  assert.equal(
    resolvePassiveDisplayName(
      'R6',
      { name: '0603WAF1001T5E', manufacturerId: '0603WAF1001T5E' },
      { name: '0603WAF1001T5E', description: '1KΩ ±5%' },
      '1k',
    ),
    '1kΩ',
  );

  // FB1 (C88971): no blueprint value, extracts impedance from device description
  assert.equal(
    resolvePassiveDisplayName(
      'FB1',
      { name: '={制造商编号}', manufacturerId: 'BLM18AG221SN1D' },
      { name: 'BLM18AG221SN1D', description: '220Ω@100MHz ±25%' },
      undefined,
    ),
    '220Ω@100MHz',
  );

  // C1 (C307331): otherProperty.Value already has clean "100nF" -> binds universal ={Value}
  assert.equal(
    resolvePassiveDisplayName(
      'C1',
      { name: '={制造商编号}', manufacturerId: 'CL05B104KB54PNC', otherProperty: { Value: '100nF' } },
      { name: 'CL05B104KB54PNC', defaultValue: '100nF' },
      '100nF',
    ),
    '={Value}',
  );

  // Already clean ={Value} or already clean short value -> untouched
  assert.equal(
    resolvePassiveDisplayName('R4', { name: '={Value}', otherProperty: { Value: '100kΩ' } }, {}, '100k'),
    undefined,
  );
  assert.equal(
    resolvePassiveDisplayName('R5', { name: '10kΩ' }, {}, '10k'),
    undefined,
  );

  // Non-passive IC/CONN/Diodes -> NEVER touched
  assert.equal(
    resolvePassiveDisplayName('U1', { name: '={制造商编号}', manufacturerId: 'CD4060BM96' }, { name: 'CD4060BM96' }, undefined),
    undefined,
  );
  assert.equal(
    resolvePassiveDisplayName('D2', { name: '={制造商编号}', manufacturerId: '1N4148WS' }, { name: '1N4148WS' }, undefined),
    undefined,
  );
});

// ============================================================================
// 2. Pin-branch layout, leaf switch attachment & port-separated logical blocks
// ============================================================================

function make2PinHorizGeom(id) {
  return {
    symbolUuid: id,
    bodyBBox: { minX: -10, minY: -6, maxX: 10, maxY: 6 },
    fullBBox: { minX: -20, minY: -6, maxX: 20, maxY: 6 },
    twoPinOrientation: 'horizontal',
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
  };
}

function makeSw4Geom(id) {
  return {
    symbolUuid: id,
    bodyBBox: { minX: -10, minY: -11, maxX: 10, maxY: 6 },
    fullBBox: { minX: -20, minY: -11, maxX: 20, maxY: 6 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 5, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: -20, y: -5, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '3', pinName: '3', x: 20, y: 5, rotation: 0, side: 'right', length: 10 },
      { pinNumber: '4', pinName: '4', x: 20, y: -5, rotation: 0, side: 'right', length: 10 },
    ],
  };
}

function makeDipGeom(id, leftPins, rightPins) {
  const halfH = Math.max(leftPins.length, rightPins.length) * 5 + 7;
  const pins = [];
  leftPins.forEach(([num, name, y]) => {
    pins.push({ pinNumber: num, pinName: name, x: -40, y, rotation: 180, side: 'left', length: 10 });
  });
  rightPins.forEach(([num, name, y]) => {
    pins.push({ pinNumber: num, pinName: name, x: 40, y, rotation: 0, side: 'right', length: 10 });
  });
  return {
    symbolUuid: id,
    bodyBBox: { minX: -30, minY: -halfH, maxX: 30, maxY: halfH },
    fullBBox: { minX: -40, minY: -halfH, maxX: 40, maxY: halfH },
    pins,
  };
}

test('2. Draft pin-branch planner keeps RC columns aligned, attaches SW1/SW2 leaves, and separates port-coupled ICs', async () => {
  const geomByRef = new Map();
  const addComp = (ref, value, libId, geom) => {
    geomByRef.set(ref, geom);
    return { ref, value, libId, geometry: geom };
  };

  const j1Geom = {
    symbolUuid: 'J1',
    bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 40 },
    fullBBox: { minX: -50, minY: -30, maxX: 50, maxY: 40 },
    pins: [
      { pinNumber: 'B12', pinName: 'GND', x: -50, y: 20, rotation: 180, side: 'left', length: 20 },
      { pinNumber: 'B9', pinName: 'VBUS', x: -50, y: 10, rotation: 180, side: 'left', length: 20 },
      { pinNumber: 'A5', pinName: 'CC1', x: -50, y: 0, rotation: 180, side: 'left', length: 20 },
      { pinNumber: 'B5', pinName: 'CC2', x: -50, y: -10, rotation: 180, side: 'left', length: 20 },
      { pinNumber: 'A9', pinName: 'VBUS', x: -50, y: -20, rotation: 180, side: 'left', length: 20 },
      { pinNumber: 'A12', pinName: 'GND', x: -50, y: -30, rotation: 180, side: 'left', length: 20 },
      { pinNumber: '7', pinName: 'EH', x: 50, y: 0, rotation: 0, side: 'right', length: 20 },
    ],
  };

  const u1Geom = makeDipGeom(
    'U1',
    [['1','Q12',35],['2','Q13',25],['3','Q14',15],['4','Q6',5],['5','Q5',-5],['6','Q7',-15],['7','Q4',-25],['8','VSS',-35]],
    [['16','VDD',35],['15','Q10',25],['14','Q8',15],['13','Q9',5],['12','RESET',-5],['11','PHII',-15],['10','PHIO#',-25],['9','PHIO',-35]],
  );
  const u2Geom = makeDipGeom(
    'U2',
    [['1','1R#D',30],['2','1D',20],['3','1CP',10],['4','1S#D',0],['5','1Q',-10],['6','1Q#',-20],['7','GND',-30]],
    [['14','VCC',30],['13','2R#D',20],['12','2D',10],['11','2CP',0],['10','2S#D',-10],['9','2Q',-20],['8','2Q#',-30]],
  );
  const u3Geom = makeDipGeom(
    'U3',
    [['1','1A',30],['2','1Y',20],['3','2A',10],['4','2Y',0],['5','3A',-10],['6','3Y',-20],['7','GND',-30]],
    [['14','VCC',30],['13','6A',20],['12','6Y',10],['11','5A',0],['10','5Y',-10],['9','4A',-20],['8','4Y',-30]],
  );

  const components = [
    addComp('J1', 'TYPE-C 6P(073)', 'TYPE-C 6P(073)', j1Geom),
    addComp('U1', 'CD4060BM96', 'CD4060BM96', u1Geom),
    addComp('U2', '74HC74D,653', '74HC74D,653', u2Geom),
    addComp('U3', '74HC14D,653', '74HC14D,653', u3Geom),
    addComp('Y1', '32.768kHz', 'X206032768KGB2SC', make2PinHorizGeom('Y1')),
    addComp('SW1', 'KH-6X6X6H-TJ', 'KH-6X6X6H-TJ', makeSw4Geom('SW1')),
    addComp('SW2', 'KH-6X6X6H-TJ', 'KH-6X6X6H-TJ', makeSw4Geom('SW2')),
    addComp('D1', 'KT-0603R', 'KT-0603R', make2PinHorizGeom('D1')),
    addComp('D2', '1N4148WS', '1N4148WS', make2PinHorizGeom('D2')),
    addComp('D3', 'PTVS5V0S1UR', 'PTVS5V0S1UR', make2PinHorizGeom('D3')),
    addComp('FB1', '220Ω@100MHz', 'BLM18AG221SN1D', make2PinHorizGeom('FB1')),
    addComp('R1', '5.1k', 'R0402', make2PinHorizGeom('R1')),
    addComp('R2', '5.1k', 'R0402', make2PinHorizGeom('R2')),
    addComp('R3', '1k', 'R0603', make2PinHorizGeom('R3')),
    addComp('R4', '100k', 'R0402', make2PinHorizGeom('R4')),
    addComp('R5', '10k', 'R0402', make2PinHorizGeom('R5')),
    addComp('R6', '1k', 'R0603', make2PinHorizGeom('R6')),
    addComp('R7', '10k', 'R0402', make2PinHorizGeom('R7')),
    addComp('R8', '1k', 'R0603', make2PinHorizGeom('R8')),
    addComp('R9', '10M', 'R0402', make2PinHorizGeom('R9')),
    addComp('R10', '1M', 'R0402', make2PinHorizGeom('R10')),
    addComp('C1', '100nF', 'C0402', make2PinHorizGeom('C1')),
    addComp('C2', '10uF', 'C0603', make2PinHorizGeom('C2')),
    addComp('C3', '100nF', 'C0402', make2PinHorizGeom('C3')),
    addComp('C4', '100nF', 'C0402', make2PinHorizGeom('C4')),
    addComp('C5', '100nF', 'C0402', make2PinHorizGeom('C5')),
    addComp('C6', '100nF', 'C0402', make2PinHorizGeom('C6')),
    addComp('C7', '1uF', 'C0603', make2PinHorizGeom('C7')),
    addComp('C8', '1uF', 'C0603', make2PinHorizGeom('C8')),
    addComp('C9', '1uF', 'C0603', make2PinHorizGeom('C9')),
    addComp('C10', '22pF', 'C0402', make2PinHorizGeom('C10')),
    addComp('C11', '22pF', 'C0402', make2PinHorizGeom('C11')),
  ];

  const nets = [
    { name: 'VBUS_5V', pins: ['J1.A9','J1.B9','D3.1','C1.1','FB1.1'] },
    { name: 'VDD_5V', pins: ['FB1.2','U1.16','U2.14','U2.4','U2.10','U3.14','R3.1','R4.1','R5.1','R7.1','D2.1','C2.1','C3.1','C4.1','C5.1','C6.1'] },
    { name: 'GND', pins: ['J1.A12','J1.B12','J1.7','R1.2','R2.2','D3.2','C1.2','C2.2','C3.2','C4.2','C5.2','C6.2','U1.8','U2.7','U2.11','U2.12','U3.7','U3.11','U3.13','SW1.3','SW1.4','SW2.3','SW2.4','D1.2','C7.2','C8.2','C9.2','C10.2','C11.2'] },
    { name: 'CC1', pins: ['J1.A5','R1.1'] },
    { name: 'CC2', pins: ['J1.B5','R2.1'] },
    { name: 'LED_PWR', pins: ['R3.2','D1.1'] },
    { name: 'XTAL_IN', pins: ['U1.11','R9.1','Y1.1','C10.1'] },
    { name: 'XTAL_OUT', pins: ['U1.10','R9.2','R10.2'] },
    { name: 'XTAL_MID', pins: ['Y1.2','R10.1','C11.1'] },
    { name: 'CLK_2HZ', pins: ['U1.3','U2.3'] },
    { name: 'DIV2_FB', pins: ['U2.2','U2.6'] },
    { name: 'CLK_1HZ', pins: ['U2.5'] },
    { name: 'SYS_RST_NODE', pins: ['U3.1','R4.2','C7.1','D2.2'] },
    { name: 'SYS_RST', pins: ['U3.2','U3.3','U1.12'] },
    { name: 'SYS_RST_N', pins: ['U3.4','U2.1','U2.13'] },
    { name: 'SET_MIN_NODE', pins: ['U3.5','R5.2','C8.1','R6.1'] },
    { name: 'SET_MIN_SW', pins: ['R6.2','SW1.1','SW1.2'] },
    { name: 'SET_MIN', pins: ['U3.6'] },
    { name: 'SET_HOUR_NODE', pins: ['U3.9','R7.2','C9.1','R8.1'] },
    { name: 'SET_HOUR_SW', pins: ['R8.2','SW2.1','SW2.2'] },
    { name: 'SET_HOUR', pins: ['U3.8'] },
  ];

  const safeArea = {
    has_sheet: true,
    page_size: 'A3',
    show_title_block: false,
    show_border: true,
    sheet_size: { width: 1655, height: 1170 },
    sheet_bbox: { minX: 0, minY: 0, maxX: 1655, maxY: 1170 },
    drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
    recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 },
  };

  const compiled = await compileDraftBlueprintWithJudge({
    components,
    nets,
    safeArea,
    existingObstacles: [],
    geomByRef,
  });
  assert.ok(compiled, 'Draft blueprint should compile cleanly');

  const slot = new Map(compiled.suggested_slots.map((s) => [s.ref, s]));
  // 1. U1, U2, U3 must NOT be fused into a single 24-part block
  assert.notEqual(slot.get('U1').block_id, slot.get('U2').block_id);
  assert.notEqual(slot.get('U2').block_id, slot.get('U3').block_id);
  assert.notEqual(slot.get('U1').block_id, slot.get('U3').block_id);

  // 2. SW1 & SW2 must attach as functional leaves right beside R6 & R8 (NOT 800 units away!)
  const dist = (a, b) => Math.hypot(slot.get(a).x - slot.get(b).x, slot.get(a).y - slot.get(b).y);
  assert.ok(dist('R6', 'SW1') <= 200, `SW1 should sit beside R6, got dist=${dist('R6', 'SW1')}`);
  assert.ok(dist('R8', 'SW2') <= 200, `SW2 should sit beside R8, got dist=${dist('R8', 'SW2')}`);
  assert.ok(slot.get('SW1').x < slot.get('R6').x && slot.get('R6').x < slot.get('U3').x, 'SW1 -> R6 -> U3 left ordering');
  assert.ok(slot.get('SW2').x > slot.get('R8').x && slot.get('R8').x > slot.get('U3').x, 'U3 -> R8 -> SW2 right ordering');
  assert.equal(slot.get('SW1').rotation, 180, 'Left-side SW1 should flip 180° so pins 1/2 face right toward R6');
  assert.equal(slot.get('SW2').rotation, 0, 'Right-side SW2 should keep 0° so pins 1/2 face left toward R8');

  // 3. All 3 RC branches (R4/C7, R5/C8, R7/C9) must form aligned vertical columns (dx === 0, pullup above pulldown)
  for (const [up, dn] of [['R4', 'C7'], ['R5', 'C8'], ['R7', 'C9']]) {
    assert.equal(slot.get(up).x, slot.get(dn).x, `${up}/${dn} should share identical X column`);
    assert.ok(slot.get(up).y > slot.get(dn).y, `${up} should sit above ${dn}`);
  }

  // 4. U3 left branches (SYS_RST_NODE vs SET_MIN_NODE) must stay in non-overlapping Y lanes
  const topBranchMinY = Math.min(slot.get('R4').y, slot.get('C7').y, slot.get('D2').y);
  const botBranchMaxY = Math.max(slot.get('R5').y, slot.get('C8').y, slot.get('R6').y, slot.get('SW1').y);
  assert.ok(topBranchMinY > botBranchMaxY + 40, `SYS_RST_NODE (${topBranchMinY}) must stay cleanly above SET_MIN_NODE (${botBranchMaxY})`);

  // 5. J1 CC1/CC2 zero-crossing staircase: lower pin R2(CC2) closer to J1 than upper pin R1(CC1)
  assert.ok(slot.get('R2').x > slot.get('R1').x && slot.get('R2').x < slot.get('J1').x);

  // 6. U2 must NOT invade J1/R2 block
  assert.ok(dist('U2', 'R2') >= 200, `U2 should not crowd R2, got dist=${dist('U2', 'R2')}`);

  // 7. C2..C6 decoupling caps align cleanly on one horizontal row
  const capYs = ['C2', 'C3', 'C4', 'C5', 'C6'].map((r) => slot.get(r).y);
  assert.equal(new Set(capYs).size, 1, `C2..C6 should share one Y row, got ${capYs}`);

  // 8. LED_PWR is NOT misclassified as power rail -> R3 stacks vertically above D1 and LED_PWR is direct_wire!
  assert.equal(classifySchNetCanonical('LED_PWR').isPower, false, 'LED_PWR must not be classified as a power rail');
  assert.equal(slot.get('R3').x, slot.get('D1').x, 'R3 and D1 should stack vertically at identical X');
  assert.ok(slot.get('R3').y > slot.get('D1').y, 'R3 (pull-up) should sit above D1 (LED to GND)');

  // 9. Inter-block signals ALWAYS use NetPorts; intra-block 2-4 part nets & same-side self-loops use direct_wires!
  const portNetNames = new Set(compiled.wiring_guide.net_ports.map((p) => p.net));
  const wireNetNames = new Set(compiled.wiring_guide.direct_wires.map((w) => w.net));
  for (const interNet of ['CLK_2HZ', 'SYS_RST', 'SYS_RST_N', 'CLK_1HZ', 'SET_MIN', 'SET_HOUR']) {
    assert.ok(portNetNames.has(interNet), `Inter-block / page-port net ${interNet} must use NetPort`);
  }
  for (const localNet of ['CC1', 'CC2', 'LED_PWR', 'DIV2_FB', 'SYS_RST_NODE', 'SET_MIN_NODE', 'SET_HOUR_NODE', 'XTAL_IN', 'XTAL_OUT', 'XTAL_MID']) {
    assert.ok(wireNetNames.has(localNet), `Intra-block net ${localNet} must use direct_wires (not NetPort), got ports=${[...portNetNames]}`);
    assert.equal(portNetNames.has(localNet), false, `Intra-block net ${localNet} must NOT be promoted to NetPort`);
  }

  // 10. Bottom-Left First-Quadrant expected slots (strictly positive x>=40, y>=40, sep>=100)
  //     AND zero backwards 180° 2-pin wrap on R6, R10, Y1!
  const blockBBoxes = new Map();
  for (const sl of compiled.suggested_slots) {
    const g = geomByRef.get(sl.ref);
    const b = transformLocalBBox(g.fullBBox, sl.x, sl.y, sl.rotation, false);
    assert.ok(b.minX >= 30 && b.minY >= 30, `First-quadrant slot ${sl.ref} must stay positive, got [${b.minX}, ${b.minY}]`);
    const prev = blockBBoxes.get(sl.block_id);
    blockBBoxes.set(sl.block_id, prev ? mergeBBoxes([prev, b]) : b);
  }
  const blkEntries = [...blockBBoxes.entries()];
  assert.ok(blkEntries.length >= 4, `Expected >= 4 independent blocks, got ${blkEntries.length}`);
  for (let i = 0; i < blkEntries.length; i++) {
    for (let j = i + 1; j < blkEntries.length; j++) {
      const a = blkEntries[i][1];
      const b = blkEntries[j][1];
      const gapX = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
      const gapY = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
      const sep = Math.max(gapX, gapY);
      assert.ok(sep >= 95, `Bottom-left sheet blocks ${blkEntries[i][0]} and ${blkEntries[j][0]} must maintain breathing gap (sep>=95), got ${sep}`);
    }
  }

  // Verify post-placement 2-pin orientation eliminated backwards pretzels on R6, R10, Y1
  const pinX = (ref, pinNum) => {
    const s = slot.get(ref);
    const gp = geomByRef.get(ref).pins.find((p) => p.pinNumber === pinNum);
    const rad = (s.rotation * Math.PI) / 180;
    return Math.round(s.x + gp.x * Math.cos(rad) - gp.y * Math.sin(rad));
  };
  assert.ok(pinX('R6', '2') < pinX('R6', '1'), 'R6.2 (SW1) must face LEFT and R6.1 (U3) must face RIGHT (no pretzel)');
  assert.ok(pinX('R10', '2') < pinX('R10', '1'), 'R10.2 (U1.10) must face LEFT and R10.1 (C11) must face RIGHT (no pretzel)');
  assert.ok(pinX('Y1', '1') < pinX('Y1', '2'), 'Y1.1 (U1.11) must face LEFT and Y1.2 (C11) must face RIGHT (no pretzel)');

  const clusters = blkEntries.map(([bid, bb]) => ({
    id: `blk_${bid}`,
    title: `B${bid}`,
    contentBBox: bb,
  }));
  const packed = planHomingAndReflow(clusters, safeArea, { mode: 'reflow', moduleGap: 95 });
  assert.equal(packed.sheet_overflow, false, 'All 5 T1 blocks must pack cleanly back into A3 without overflow');
});

// ============================================================================
// 3. Flag boundary-first ordering, top-edge GND escape, text-box collision & dedup
// ============================================================================

test('3. connectSchematicNets escapes J1.B12 GND upward, avoids component text boxes, and never deletes neighbor GND flag', async () => {
  const wires = [];
  const flags = [];
  const deletedIds = [];
  let seq = 1;

  // Live canvas with J1 (6 left pins), R1 with long text, U2.12 facing R2.2's existing GND flag!
  const parts = [
    {
      primitiveId: 'p_J1', componentType: 'part', designator: 'J1', x: 560, y: 910, rotation: 0,
      pins: [
        { pinNumber: 'B12', pinName: 'GND', x: 510, y: 930, rotation: 180 },
        { pinNumber: 'B9', pinName: 'VBUS', x: 510, y: 920, rotation: 180 },
        { pinNumber: 'A5', pinName: 'CC1', x: 510, y: 910, rotation: 180 },
        { pinNumber: 'B5', pinName: 'CC2', x: 510, y: 900, rotation: 180 },
        { pinNumber: 'A9', pinName: 'VBUS', x: 510, y: 890, rotation: 180 },
        { pinNumber: 'A12', pinName: 'GND', x: 510, y: 880, rotation: 180 },
        { pinNumber: '7', pinName: 'EH', x: 610, y: 910, rotation: 0 },
      ],
    },
    {
      primitiveId: 'p_R1', componentType: 'part', designator: 'R1', name: '0402WGF5101TCE',
      x: 380, y: 870, rotation: 270,
      pins: [
        { pinNumber: '1', pinName: '1', x: 380, y: 890, rotation: 90 },
        { pinNumber: '2', pinName: '2', x: 380, y: 850, rotation: 270 },
      ],
    },
    {
      primitiveId: 'p_U2', componentType: 'part', designator: 'U2', x: 230, y: 730, rotation: 0,
      pins: [
        { pinNumber: '12', pinName: '2D', x: 280, y: 740, rotation: 0 },
        { pinNumber: '7', pinName: 'GND', x: 180, y: 700, rotation: 180 },
      ],
    },
    {
      primitiveId: 'p_R2', componentType: 'part', designator: 'R2', name: '5.1kΩ',
      x: 350, y: 780, rotation: 270,
      pins: [
        { pinNumber: '1', pinName: '1', x: 350, y: 800, rotation: 90 },
        { pinNumber: '2', pinName: '2', x: 350, y: 760, rotation: 270 },
      ],
    },
  ];
  // Pre-existing GND flag wired to R2.2 at (350, 740) — lies 70 units straight right of U2.12@(280, 740)!
  const existingFlags = [
    { primitiveId: 'f_R2_gnd', componentType: 'netflag', net: 'GND', name: 'GND', x: 350, y: 740, rotation: 0 },
  ];
  const existingWires = [
    { primitiveId: 'w_R2_gnd', line: [350, 760, 350, 740], net: 'GND' },
  ];

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg1', name: 'P1' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg1', name: 'P1', schematicName: 'Schematic1' };
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg1', name: 'P1', sheetSize: { width: 1655, height: 1170 } };
      if (method === 'sch_PrimitiveComponent.getAll') return [...parts, ...existingFlags, ...flags];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const p = parts.find((x) => x.primitiveId === args[0]);
        return p ? p.pins : [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [...existingWires, ...wires];
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w_${seq++}`, line: args[0], net: args[1] || '' };
        wires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const f = { primitiveId: `f_${seq++}`, componentType: 'netflag', kind: args[0], net: args[1], name: args[1], x: args[2], y: args[3], rotation: args[4] ?? 0 };
        flags.push(f);
        return f;
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        const ids = Array.isArray(args[0]) ? args[0] : [args[0]];
        deletedIds.push(...ids);
        return true;
      }
      return undefined;
    },
  };

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    nets: [{ net: 'CC1', pins: ['J1.A5', 'R1.1'] }],
    flags: [
      { net: 'VBUS_5V', pins: ['J1.A9', 'J1.B9'] },
      { net: 'GND', pins: ['J1.A12', 'J1.B12', 'J1.7'] },
      { net: 'GND', pin: 'U2.12' },
    ],
  });

  assert.equal(res.ok, true);
  // 1. Neighbor R2.2's GND flag at (350, 740) MUST NOT be deleted by U2.12's dedup!
  assert.ok(!deletedIds.includes('f_R2_gnd'), `U2.12 must not delete neighbor R2.2 GND flag; deleted=${deletedIds}`);

  // 2. Top-boundary J1.B12 (y=930) MUST escape UPWARD (y > 930), NOT downward through 5 pins into R1!
  const b12Flag = (res.created_flags || []).find((f) => f.source === 'J1.B12');
  assert.ok(b12Flag, 'J1.B12 flag should be created');
  assert.ok(b12Flag.y > 930, `J1.B12 top-boundary GND must escape upward (y>930), got y=${b12Flag.y}`);

  // 3. J1.B9 (y=920) VBUS_5V must claim an inner X (>= J1.A9's X) so no nested crossing occurs!
  const b9Flag = (res.created_flags || []).find((f) => f.source === 'J1.B9');
  const a9Flag = (res.created_flags || []).find((f) => f.source === 'J1.A9');
  assert.ok(b9Flag && a9Flag, 'Both J1.B9 and J1.A9 VBUS_5V flags should be created');
  assert.ok(b9Flag.x >= a9Flag.x, `Upper pin J1.B9 (x=${b9Flag.x}) should stay inner/closer to J1 than lower pin J1.A9 (x=${a9Flag.x})`);

  // 4. No created flag overlaps R1's 0402WGF5101TCE text box!
  const r1TextBoxes = estimateComponentTextBBoxes(
    { minX: 372, minY: 850, maxX: 388, maxY: 890 },
    { minX: 372, minY: 850, maxX: 388, maxY: 890 },
    2,
    'R1',
    '0402WGF5101TCE',
  );
  for (const cf of res.created_flags || []) {
    const fbox = { minX: cf.x - 10, minY: cf.y - 10, maxX: cf.x + 10, maxY: cf.y + 10 };
    for (const tb of r1TextBoxes) {
      assert.equal(bboxesOverlap(fbox, tb, false), false, `Flag ${cf.source} at (${cf.x},${cf.y}) overlaps R1 text box`);
    }
  }
});

// ============================================================================
// 4. schBlocks forwards `value` & schScriptAgent allows custom coords in place
// ============================================================================

test('4. lockedInput forwards blueprint value and block_action=place accepts custom coordinate overrides', async (t) => {
  const blocks = await loadExt('schBlocks');
  const { registerSchScript } = await loadExt('schScriptAgent');

  const cwd = mkdtempSync(join(tmpdir(), 'v17-sch-blocks-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.eda-agent', 'modules', 'T1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'circuit.yaml'),
    JSON.stringify({
      task_id: 'T1',
      components: [
        { ref: 'U1', lcsc: 'C32699' },
        { ref: 'R1', lcsc: 'C25905', value: '5.1k' },
      ],
      nets: { GND: ['U1.1', 'R1.2'], SIG: ['U1.2', 'R1.1'] },
    }),
  );

  const locked = blocks.lockedInput(cwd, 'T1');
  assert.equal(locked.components.find((c) => c.ref === 'R1')?.value, '5.1k');

  const history = [];
  const calls = [];
  const pi = {
    on() {},
    appendEntry(customType, data) { history.push({ type: 'custom', customType, data }); },
  };
  const post = async (url, body) => {
    calls.push({ url, body });
    if (body.preview_only) {
      return {
        ok: true, preview_only: true, page: 'P1',
        draft_plan: {
          micro_blocks: [{ logical_block_id: 1, refs: ['U1', 'R1'] }],
          wiring_guide: { power_flags: [{ net: 'GND' }] },
        },
      };
    }
    if (url.endsWith('/place')) return { ok: true, placed: body.components };
    return { ok: true };
  };
  const api = registerSchScript(pi, post, 'P1', 'uuid', 'T1');
  const ctx = { cwd, page: 'P1' };

  await api.place({ preview_only: true }, ctx);

  // Rejects mismatched LCSC even with block_action='place' + components
  const badLcsc = await api.place(
    { block_action: 'place', block_id: 1, components: [{ ref: 'R1', lcsc: 'C99999', x: 900, y: 800 }] },
    ctx,
  );
  assert.equal(badLcsc.ok, false);

  // Accepts custom coordinates + rotation on block_action='place' and preserves locked LCSC & value!
  const placed = await api.place(
    {
      block_action: 'place',
      block_id: 1,
      components: [
        { ref: 'U1', x: 1100, y: 900, rotation: 0 },
        { ref: 'R1', x: 1300, y: 900, rotation: 270 },
      ],
    },
    ctx,
  );
  assert.equal(placed.ok, true);
  assert.equal(placed.block.phase, 'connect');
  const placeCall = calls.find((c) => c.url.endsWith('/place') && !c.body.preview_only);
  assert.ok(placeCall);
  const r1Sent = placeCall.body.components.find((c) => c.ref === 'R1');
  assert.equal(r1Sent.x, 1300);
  assert.equal(r1Sent.y, 900);
  assert.equal(r1Sent.lcsc, 'C25905');
  assert.equal(r1Sent.value, '5.1k');
});

// ============================================================================
// 5. Anchor-follow cached Draft slot translation + passive display name modify
// ============================================================================

test('5. placeSchematicComponents translates cached satellite slots when anchor moved AND replaces MPN passive name', async () => {
  const liveParts = [];
  const modifiedNames = [];
  let seq = 1;

  const devU1 = {
    uuid: 'dev-u1',
    libraryUuid: 'lib-sys',
    name: 'U_TEST',
    supplierId: 'C10001',
    symbolUuid: 'sym-u1',
  };
  const devR1 = {
    uuid: 'dev-r1',
    libraryUuid: 'lib-sys',
    name: '0402WGF5101TCE',
    supplierId: 'C25905',
    description: '5.1KΩ(5101) ±1%',
    symbolUuid: 'sym-r1',
  };

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg-af-1', name: 'P_AnchorFollow' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-af-1', name: 'P_AnchorFollow', schematicName: 'Schematic1' };
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg-af-1', name: 'P_AnchorFollow', sheetSize: { width: 1655, height: 1170 } };
      if (method === 'lib_Device.getByLcscIds') return [devU1, devR1];
      if (method === 'lib_Symbol.getGeometry') {
        const symId = args[0];
        if (symId === 'sym-u1') {
          return {
            bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 },
            fullBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 },
            pins: [
              { pinNumber: '1', pinName: 'IN', x: -40, y: 10, rotation: 180, length: 10 },
              { pinNumber: '2', pinName: 'GND', x: -40, y: -10, rotation: 180, length: 10 },
              { pinNumber: '3', pinName: 'OUT', x: 40, y: 0, rotation: 0, length: 10 },
            ],
          };
        }
        return {
          bodyBBox: { minX: -10, minY: -6, maxX: 10, maxY: 6 },
          fullBBox: { minX: -20, minY: -6, maxX: 20, maxY: 6 },
          pins: [
            { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, length: 10 },
            { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, length: 10 },
          ],
        };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return liveParts;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const p = liveParts.find((x) => x.primitiveId === args[0]);
        return p ? p.pins : [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveComponent.create') {
        const [devArg, x, y, _sub, rot] = args;
        const pid = `pid_${seq++}`;
        const isR = devArg.uuid === 'dev-r1';
        const rec = {
          primitiveId: pid,
          componentType: 'part',
          designator: isR ? 'R1' : 'U1',
          name: isR ? '={制造商编号}' : 'U_TEST',
          manufacturerId: isR ? '0402WGF5101TCE' : 'U_TEST',
          x,
          y,
          rotation: rot ?? 0,
          pins: isR
            ? [
                { pinNumber: '1', pinName: '1', x, y: y + 20, rotation: 90 },
                { pinNumber: '2', pinName: '2', x, y: y - 20, rotation: 270 },
              ]
            : [
                { pinNumber: '1', pinName: 'IN', x: x - 40, y: y + 10, rotation: 180 },
                { pinNumber: '2', pinName: 'GND', x: x - 40, y: y - 10, rotation: 180 },
                { pinNumber: '3', pinName: 'OUT', x: x + 40, y, rotation: 0 },
              ],
        };
        liveParts.push(rec);
        return rec;
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, patch] = args;
        const rec = liveParts.find((x) => x.primitiveId === pid);
        if (rec && patch) {
          if (patch.designator) rec.designator = patch.designator;
          if (patch.name) {
            rec.name = patch.name;
            modifiedNames.push({ pid, ref: rec.designator, name: patch.name });
          }
          if (typeof patch.x === 'number') rec.x = patch.x;
          if (typeof patch.y === 'number') rec.y = patch.y;
        }
        return rec;
      }
      return undefined;
    },
  };

  // 1. Preview caches Draft blueprint (U1 anchor + R1 satellite anchored to U1)
  const prev = await placeSchematicComponents(bridge, {
    preview_only: true,
    components: [
      { ref: 'U1', lcsc: 'C10001' },
      { ref: 'R1', lcsc: 'C25905', value: '5.1k' },
    ],
    draft_nets: [
      { name: 'SIG_IN', pins: ['U1.1', 'R1.1'] },
      { name: 'GND', pins: ['U1.2', 'R1.2'] },
    ],
  });
  assert.equal(prev.ok, true);
  assert.ok(prev.draft_plan?.micro_blocks?.length >= 1);
  const allPlanned = prev.draft_plan.micro_blocks.flatMap((mb) => mb.placements);
  const u1Orig = allPlanned.find((p) => p.ref === 'U1');
  const r1Orig = allPlanned.find((p) => p.ref === 'R1');
  assert.ok(u1Orig && r1Orig && r1Orig.anchor_ref === 'U1');

  // 2. Place U1 shifted by (+300, +100) in first quadrant from its cached Draft coordinate (simulating user/tidy move)
  const shiftedU1X = u1Orig.x + 300;
  const shiftedU1Y = u1Orig.y + 100;
  const p1 = await placeSchematicComponents(bridge, {
    components: [{ ref: 'U1', lcsc: 'C10001', x: shiftedU1X, y: shiftedU1Y, rotation: 0 }],
  });
  assert.equal(p1.ok, true);

  // 3. Place R1 WITHOUT explicit coordinates -> must follow U1's (+300, +100) shift AND normalize display name to '5.1kΩ'!
  const p2 = await placeSchematicComponents(bridge, {
    components: [{ ref: 'R1', lcsc: 'C25905', value: '5.1k' }],
  });
  assert.equal(p2.ok, true);
  const r1Placed = p2.placed.find((p) => p.ref === 'R1');
  assert.ok(r1Placed);
  assert.equal(r1Placed.x, r1Orig.x + 300, `R1 should shift +300 with U1 (${r1Orig.x} -> ${r1Orig.x + 300}), got ${r1Placed.x}`);
  assert.equal(r1Placed.y, r1Orig.y + 100, `R1 should shift +100 with U1 (${r1Orig.y} -> ${r1Orig.y + 100}), got ${r1Placed.y}`);
  assert.ok(
    modifiedNames.some((m) => m.ref === 'R1' && m.name === '5.1kΩ'),
    `R1 display name should be normalized from ={制造商编号} to 5.1kΩ; got ${JSON.stringify(modifiedNames)}`,
  );
});

// ============================================================================
// 6. tidySchematic right-sizes oversized A2 sheet back to A3 when blocks fit
// ============================================================================

test('6. tidySchematic reflow_modules right-sizes an oversized A2 sheet back to A3 when real blocks fit comfortably', async () => {
  const parts = [
    {
      primitiveId: 'p_U1', componentType: 'part', designator: 'U1', x: 300, y: 1200, rotation: 0,
      pins: [
        { pinNumber: '1', pinName: 'IN', x: 260, y: 1210, rotation: 180 },
        { pinNumber: '2', pinName: 'OUT', x: 340, y: 1210, rotation: 0 },
      ],
    },
    {
      primitiveId: 'p_U2', componentType: 'part', designator: 'U2', x: 1800, y: 400, rotation: 0,
      pins: [
        { pinNumber: '1', pinName: 'IN', x: 1760, y: 410, rotation: 180 },
        { pinNumber: '2', pinName: 'OUT', x: 1840, y: 410, rotation: 0 },
      ],
    },
  ];
  const sheetPrim = {
    primitiveId: 'sheet_a2',
    componentType: 'sheet',
    x: 0,
    y: 0,
    otherProperty: { Size: 'A2', Width: 2339, Height: 1655 },
  };
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg-a2', name: 'P_OversizedA2' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return {
          uuid: 'pg-a2',
          name: 'P_OversizedA2',
          schematicName: 'Schematic1',
          showTitleBlock: false,
          titleBlockData: { Size: { value: 'A2' }, Width: { value: 2339 }, Height: { value: 1655 }, Border: { value: '1' } },
        };
      }
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg-a2', name: 'P_OversizedA2', sheetSize: { width: 2339, height: 1655 } };
      if (method === 'sch_PrimitiveComponent.getAll') return [sheetPrim, ...parts];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const p = parts.find((x) => x.primitiveId === args[0]);
        return p ? p.pins : [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      return undefined;
    },
  };

  const res = await tidySchematic(bridge, {
    operations: ['reflow_modules'],
    auto_enlarge_sheet: true,
    dry_run: true,
    verify_netlist: false,
  });

  assert.equal(res.ok, true);
  assert.equal(
    res.would_enlarge_sheet_to,
    'A3',
    `Oversized A2 sheet with 2 compact blocks should right-size to A3, got ${JSON.stringify({ would: res.would_enlarge_sheet_to, enlarged: res.sheet_enlarged_to })}`,
  );
  assert.equal(res.sheet_overflow, false);
});

// ============================================================================
// 7. Per-Block Local Sandbox (real A* routing + PNG + 2-pin auto-flip) & 1:1 Commit
// ============================================================================

test('7. sandboxSchBlock auto-flips backwards 2-pin R6, renders PNG with real A* wires, and commitSchBlockSandbox lands 1:1', async () => {
  clearSchSandboxCache();

  const liveParts = [];
  const liveWires = [];
  const liveFlags = [];
  const livePorts = [];
  const liveRects = [];
  const liveTexts = [];
  let seq = 1;

  const devU = { uuid: 'dev-u-sb', libraryUuid: 'lib-sys', name: 'U_SB', supplierId: 'C10011', symbolUuid: 'sym-u-sb' };
  const devR = { uuid: 'dev-r-sb', libraryUuid: 'lib-sys', name: '0603WAF1001T5E', supplierId: 'C21190', description: '1KΩ ±5%', symbolUuid: 'sym-r-sb' };
  const devSw = { uuid: 'dev-sw-sb', libraryUuid: 'lib-sys', name: 'SW_SB', supplierId: 'C2837516', symbolUuid: 'sym-sw-sb' };

  const geomU = {
    bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 },
    fullBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 },
    pins: [
      { pinNumber: '1', pinName: 'IN', x: -40, y: 0, rotation: 180, length: 10 },
      { pinNumber: '2', pinName: 'GND', x: -40, y: -20, rotation: 180, length: 10 },
      { pinNumber: '3', pinName: 'OUT', x: 40, y: 0, rotation: 0, length: 10 },
    ],
  };
  const geomR = {
    bodyBBox: { minX: -10, minY: -6, maxX: 10, maxY: 6 },
    fullBBox: { minX: -20, minY: -6, maxX: 20, maxY: 6 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, length: 10 },
    ],
  };
  const geomSw = {
    bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
    fullBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 5, rotation: 180, length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 5, rotation: 0, length: 10 },
    ],
  };

  const buildPinsWorld = (geom, x, y, rot) => {
    const rad = (rot * Math.PI) / 180;
    const c = Math.round(Math.cos(rad));
    const s = Math.round(Math.sin(rad));
    return geom.pins.map((p) => ({
      pinNumber: p.pinNumber,
      pinName: p.pinName,
      x: x + p.x * c - p.y * s,
      y: y + p.x * s + p.y * c,
      rotation: ((p.rotation + rot) % 360 + 360) % 360,
    }));
  };

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-sb-1', name: 'P_Sandbox' }];
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg-sb-1', name: 'P_Sandbox' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-sb-1', name: 'P_Sandbox', schematicName: 'Schematic1', showTitleBlock: false, titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg-sb-1', name: 'P_Sandbox', sheetSize: { width: 1655, height: 1170 } };
      if (method === 'lib_Device.getByLcscIds') return [devU, devR, devSw];
      if (method === 'lib_Symbol.getGeometry') {
        if (args[0] === 'sym-u-sb') return geomU;
        if (args[0] === 'sym-r-sb') return geomR;
        return geomSw;
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'sheet_a3', componentType: 'sheet', x: 0, y: 0, otherProperty: { Size: 'A3', Width: 1655, Height: 1170 } },
          ...liveParts,
          ...liveFlags,
          ...livePorts,
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return liveParts.find((p) => p.primitiveId === args[0])?.pins ?? [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return liveWires;
      if (method === 'sch_PrimitiveComponent.create') {
        const [devArg, x, y, _sub, edaRot] = args;
        const pid = `lp_${seq++}`;
        const isR = devArg.uuid === 'dev-r-sb';
        const isSw = devArg.uuid === 'dev-sw-sb';
        const geom = isR ? geomR : isSw ? geomSw : geomU;
        // Mirror real EasyEDA Pro SDK: create() receives CW degrees and stores CCW degrees
        const storedRot = ((360 - (edaRot ?? 0)) % 360 + 360) % 360;
        const rec = {
          primitiveId: pid,
          componentType: 'part',
          designator: isR ? 'R6' : isSw ? 'SW1' : 'U3',
          name: isR ? '={制造商编号}' : devArg.name,
          manufacturerId: devArg.name,
          x,
          y,
          rotation: storedRot,
          pins: buildPinsWorld(geom, x, y, storedRot),
        };
        liveParts.push(rec);
        return rec;
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, patch] = args;
        const rec = liveParts.find((p) => p.primitiveId === pid);
        if (rec && patch) Object.assign(rec, patch);
        return rec;
      }
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `lw_${seq++}`, line: args[0], net: args[1] || '' };
        liveWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const f = { primitiveId: `lf_${seq++}`, componentType: 'netflag', kind: args[0], net: args[1], x: args[2], y: args[3], rotation: (360 - args[4]) % 360 };
        liveFlags.push(f);
        return f;
      }
      if (method === 'sch_PrimitiveComponent.createNetPort') {
        const pt = { primitiveId: `lpt_${seq++}`, componentType: 'netport', dir: args[0], net: args[1], x: args[2], y: args[3], rotation: (360 - args[4]) % 360 };
        livePorts.push(pt);
        return pt;
      }
      if (method === 'sch_PrimitiveRectangle.create') {
        const r = { primitiveId: `lr_${seq++}`, args };
        liveRects.push(r);
        return r;
      }
      if (method === 'sch_PrimitiveText.create') {
        const t = { primitiveId: `lt_${seq++}`, text: args[2], x: args[0], y: args[1] };
        liveTexts.push(t);
        return t;
      }
      return undefined;
    },
  };

  // 1. Preview caches real symbol geometries & Draft plan
  const prev = await placeSchematicComponents(bridge, {
    preview_only: true,
    components: [
      { ref: 'U3', lcsc: 'C10011' },
      { ref: 'R6', lcsc: 'C21190', value: '1k' },
      { ref: 'SW1', lcsc: 'C2837516' },
    ],
    draft_nets: [
      { name: 'NODE_IN', pins: ['U3.1', 'R6.1'] },
      { name: 'SW_NET', pins: ['R6.2', 'SW1.2'] },
      { name: 'GND', pins: ['U3.2', 'SW1.1'] },
      { name: 'OUT_SIG', pins: ['U3.3'] },
    ],
  });
  assert.equal(prev.ok, true);

  // 2. Run per-block local sandbox (zero writes to liveParts/liveWires!)
  const sb = await sandboxSchBlock({
    target_page: 'P_Sandbox',
    block_id: 1,
    refs: ['U3', 'R6', 'SW1'],
    overrides: [
      { ref: 'U3', x: 500, y: 200 },
      { ref: 'R6', x: 360, y: 200 }, // R6.1->U3(right), R6.2->SW1(left) => MUST auto-flip to 180°!
      { ref: 'SW1', x: 220, y: 200 },
    ],
  });
  assert.equal(sb.ok, true);
  assert.equal(sb.clean, true, `Sandbox should be clean, got issues=${JSON.stringify(sb.issues)}`);
  assert.equal(liveParts.length, 0, 'Sandbox must NOT mutate live EasyEDA canvas');
  assert.equal(sb.placements.find((p) => p.ref === 'R6')?.rotation, 180, 'R6 must auto-flip 180° to face SW1(left) and U3(right)');
  assert.ok(sb.counts.wires >= 2, 'Sandbox must run real A* wire router');
  assert.ok(sb.counts.flags >= 2, 'Sandbox must run real GND flag placer');
  assert.ok(sb.counts.ports >= 1, 'Sandbox must run real NetPort placer');
  assert.ok(typeof sb.preview_png_base64 === 'string' && sb.preview_png_base64.length > 500, 'Sandbox must render valid PNG base64');

  // 3. Atomic 1:1 commit onto live EasyEDA Pro bridge with module title & functional description!
  const cm = await commitSchBlockSandbox(bridge, {
    target_page: 'P_Sandbox',
    block_id: 1,
    block_title: '按键消抖模块',
    block_description: 'SW1 + 1kΩ 限流消抖输入至 U3',
  });
  assert.equal(cm.ok, true, `commitSchBlockSandbox failed: ${JSON.stringify(cm)}`);
  assert.equal(
    cm.committed_mode,
    'exact_sandbox',
    `expected exact_sandbox; sb=${JSON.stringify(sb.placements)} live=${JSON.stringify(liveParts.map((p) => ({ d: p.designator, x: p.x, y: p.y, rot: p.rotation, pins: p.pins })))}`,
  );
  assert.equal(cm.frame_drawn, true);
  assert.equal(cm.block_title, '按键消抖模块');
  assert.equal(liveParts.length, 3);
  assert.equal(liveWires.length, sb.counts.wires);
  assert.equal(liveFlags.length, sb.counts.flags);
  assert.equal(livePorts.length, sb.counts.ports);
  assert.equal(liveRects.length, 1, 'Commit must automatically draw dashed module rectangle');
  assert.ok(liveTexts.some((t) => t.text === '按键消抖模块'), 'Commit must render module title text');
  assert.ok(liveTexts.some((t) => t.text === 'SW1 + 1kΩ 限流消抖输入至 U3'), 'Commit must render 1-line module description text');
  const r6LiveName = liveParts.find((p) => p.designator === 'R6')?.name;
  assert.ok(
    r6LiveName === '1kΩ' || r6LiveName === '={Value}',
    `Committed passive R6 must replace ={制造商编号} with concise value or ={Value}, got ${r6LiveName}`,
  );
});

// ============================================================================
// 8. schScriptAgent block_action="sandbox" -> "commit" workflow & BOM guard
// ============================================================================

test('8. schScriptAgent supports block_action=sandbox (with BOM guard) followed by block_action=commit', async (t) => {
  const { registerSchScript } = await loadExt('schScriptAgent');

  const cwd = mkdtempSync(join(tmpdir(), 'v17-sch-sandbox-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const dir = join(cwd, '.eda-agent', 'modules', 'T1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'circuit.yaml'),
    JSON.stringify({
      task_id: 'T1',
      components: [
        { ref: 'U1', lcsc: 'C32699' },
        { ref: 'R1', lcsc: 'C25905', value: '5.1k' },
      ],
      nets: { GND: ['U1.1', 'R1.2'], SIG: ['U1.2', 'R1.1'] },
    }),
  );

  const calls = [];
  const pi = { on() {}, appendEntry() {} };
  const post = async (url, body) => {
    calls.push({ url, body });
    if (body.preview_only) {
      return {
        ok: true, preview_only: true, page: 'P1',
        draft_plan: {
          micro_blocks: [{ logical_block_id: 1, refs: ['U1', 'R1'] }],
          wiring_guide: { power_flags: [{ net: 'GND' }], direct_wires: [{ net: 'SIG' }] },
        },
      };
    }
    if (url === '/api/eda/sch/block-sandbox') {
      return { ok: true, block_id: 1, clean: true, issues: [], preview_png_base64: 'iVBORw0KGgo=' };
    }
    if (url === '/api/eda/sch/block-commit') {
      return { ok: true, block_id: 1, placed_count: 2, wires_created: 1, flags_created: 2, ports_created: 0 };
    }
    if (url === '/api/eda/inspect/netlist') {
      return {
        ok: true,
        netlist_source: 'schematic',
        physical: {
          uuid: 'uuid',
          name: 'P1',
          refs: ['U1', 'R1'],
          groups: { 'U1.1': 0, 'R1.2': 1, 'U1.2': 2, 'R1.1': 2 },
        },
        components: [
          { designator: 'U1', page: 'P1', pins: [{ pin: '1', net: 'GND' }, { pin: '2', net: 'SIG' }] },
          { designator: 'R1', page: 'P1', pins: [{ pin: '1', net: 'SIG' }, { pin: '2', net: 'GND' }] },
        ],
      };
    }
    return { ok: true };
  };

  const api = registerSchScript(pi, post, 'P1', 'uuid', 'T1');
  const ctx = { cwd, page: 'P1' };

  const p = await api.place({ preview_only: true }, ctx);
  assert.equal(p.ok, true);
  assert.ok(p.block.next.includes('block_action="sandbox"'));

  // Rejects LCSC tampering inside sandbox override
  const bad = await api.place(
    { block_action: 'sandbox', block_id: 1, components: [{ ref: 'R1', lcsc: 'C99999', x: 200, y: 200 }] },
    ctx,
  );
  assert.equal(bad.ok, false);

  // Valid sandbox call returns PNG without advancing progress
  const sb = await api.place(
    { block_action: 'sandbox', block_id: 1, components: [{ ref: 'R1', x: 200, y: 200, rotation: 180 }] },
    ctx,
  );
  assert.equal(sb.ok, true);
  assert.equal(sb.preview_png_base64, 'iVBORw0KGgo=');
  assert.equal(sb.block.phase, 'place');

  // Valid commit lands block and advances to verify phase!
  const cm = await api.place({ block_action: 'commit', block_id: 1 }, ctx);
  assert.equal(cm.ok, true, `commitSchBlockSandbox failed: ${JSON.stringify(cm)}`);
  assert.equal(cm.block.phase, 'verify');
  assert.ok(calls.some((c) => c.url === '/api/eda/sch/block-sandbox'));
  assert.ok(calls.some((c) => c.url === '/api/eda/sch/block-commit'));
});

// ============================================================================
// 9. Smart Wire Net-Name Policy: Silent Local Ties vs Key Direct Buses + No 3x Repeat
// ============================================================================

test('9. All wires default to clean unnamed green lines (even key buses), and explicit show_label:true stamps at most 1 horizontal label', async () => {
  // 1. Unit check classifier: ALL nets default to unnamed (false)
  for (const net of ['HOUR_T_F_OUT', 'HOUR_T_G_OUT', 'HOUR_T_F_MID', 'HOUR_T_A_MID', 'SET_MIN_NODE', 'XTAL_MID', 'LED_K', 'RC_FILT', 'I2C_SCL', 'I2C_SDA', 'CLK_1HZ', 'SPI_MOSI', 'UART_TX', 'USB_DP', 'CC1', 'SYS_RST', 'PWM_OUT', 'VBUS_SENSE', 'OLED_EN_N', 'SWD_SWDIO', 'MCU_NRST', 'BOOT0']) {
    assert.equal(shouldAutoLabelLocalDirectNet(net), false, `wire net ${net} must default to unnamed`);
  }

  // 2. End-to-end connectSchematicNets: 3-segment L/Z wires for ordinary ties vs key bus + explicit show_label override
  const createdWires = [];
  let seq = 1;
  const parts = [
    {
      primitiveId: 'p_u13',
      componentType: 'part',
      designator: 'U13',
      x: 200,
      y: 300,
      rotation: 0,
      pins: [
        { pinNumber: '15', pinName: 'f', x: 240, y: 320, rotation: 0 },
        { pinNumber: '14', pinName: 'g', x: 240, y: 310, rotation: 0 },
        { pinNumber: '13', pinName: 'SCL', x: 240, y: 300, rotation: 0 },
        { pinNumber: '12', pinName: 'EX', x: 240, y: 290, rotation: 0 },
      ],
    },
    {
      primitiveId: 'p_r16',
      componentType: 'part',
      designator: 'R16',
      x: 420,
      y: 380,
      rotation: 0,
      pins: [
        { pinNumber: '1', pinName: '1', x: 400, y: 380, rotation: 180 },
        { pinNumber: '2', pinName: '2', x: 440, y: 380, rotation: 0 },
      ],
    },
    {
      primitiveId: 'p_r17',
      componentType: 'part',
      designator: 'R17',
      x: 420,
      y: 340,
      rotation: 0,
      pins: [
        { pinNumber: '1', pinName: '1', x: 400, y: 340, rotation: 180 },
        { pinNumber: '2', pinName: '2', x: 440, y: 340, rotation: 0 },
      ],
    },
    {
      primitiveId: 'p_u2',
      componentType: 'part',
      designator: 'U2',
      x: 520,
      y: 260,
      rotation: 0,
      pins: [
        { pinNumber: '1', pinName: 'SCL', x: 480, y: 260, rotation: 180 },
        { pinNumber: '2', pinName: 'EX', x: 480, y: 240, rotation: 180 },
      ],
    },
    {
      primitiveId: 'p_ds1',
      componentType: 'part',
      designator: 'DS1',
      x: 620,
      y: 380,
      rotation: 0,
      pins: [{ pinNumber: '9', pinName: 'F', x: 580, y: 380, rotation: 180 }],
    },
  ];
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-lbl', name: 'P_Label' }];
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg-lbl', name: 'P_Label' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-lbl', name: 'P_Label', schematicName: 'Schematic1', showTitleBlock: false, titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg-lbl', name: 'P_Label', sheetSize: { width: 1655, height: 1170 } };
      if (method === 'sch_PrimitiveComponent.getAll') return parts;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return parts.find((p) => p.primitiveId === args[0])?.pins ?? [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const rec = { primitiveId: `w_${seq++}`, line: args[0], net: args[1] };
        createdWires.push(rec);
        return rec;
      }
      return undefined;
    },
  };

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    nets: [
      { net: 'HOUR_T_F_OUT', pins: ['U13.15', 'R16.1'] },
      { net: 'HOUR_T_F_MID', pins: ['R16.2', 'DS1.9'] },
      { net: 'I2C_SCL', pins: ['U13.13', 'U2.1'] },
      { net: 'CUSTOM_SIG', show_label: true, pins: ['U13.12', 'U2.2'] },
      { net: 'CLK_1HZ', show_label: false, pins: ['U13.14', 'R17.1'] },
    ],
  });
  assert.equal(res.ok, true, `connect failed: ${JSON.stringify(res.errors)}`);

  const labeled = createdWires.filter((w) => typeof w.net === 'string' && w.net.length > 0);
  // ALL wires without explicit show_label:true (including key buses like I2C_SCL) MUST stay clean unnamed green lines!
  assert.equal(labeled.filter((w) => w.net === 'HOUR_T_F_OUT').length, 0, 'HOUR_T_F_OUT must be clean unnamed wire');
  assert.equal(labeled.filter((w) => w.net === 'HOUR_T_F_MID').length, 0, 'HOUR_T_F_MID must be clean unnamed wire');
  assert.equal(labeled.filter((w) => w.net === 'I2C_SCL').length, 0, 'I2C_SCL must default to clean unnamed wire');
  assert.equal(labeled.filter((w) => w.net === 'CLK_1HZ').length, 0, 'show_label=false must suppress CLK_1HZ');

  // Explicit show_label=true CUSTOM_SIG MUST appear EXACTLY ONCE on a horizontal segment!
  const customLabels = labeled.filter((w) => w.net === 'CUSTOM_SIG');
  assert.equal(customLabels.length, 1, `show_label=true CUSTOM_SIG must appear once, got ${JSON.stringify(customLabels)}`);
  assert.equal(customLabels[0].line.length, 4, 'labeled segment must be a single 4-number segment (not flat polyline)');
  assert.ok(Math.abs(customLabels[0].line[1] - customLabels[0].line[3]) <= 0.5, 'CUSTOM_SIG label must sit on a horizontal segment');

  // 3. Verify sandboxSchBlock wire_paths splits multi-point polylines per segment & never stamps 3x!
  clearSchSandboxCache();
  const cachedBp = {
    pageKey: 'P_WP',
    pageName: 'P_WP',
    pageUuid: 'pg-wp',
    safeArea: { minX: 40, minY: 40, maxX: 1615, maxY: 1130, width: 1655, height: 1170, size: 'A3' },
    slotByRef: new Map([
      ['U13', { ref: 'U13', x: 200, y: 300, rotation: 0, block_id: 1, category: 'IC' }],
      ['R16', { ref: 'R16', x: 420, y: 380, rotation: 0, block_id: 1, category: 'R' }],
      ['U2', { ref: 'U2', x: 520, y: 260, rotation: 0, block_id: 1, category: 'IC' }],
    ]),
    specByRef: new Map([
      ['U13', { ref: 'U13', value: 'CD4511' }],
      ['R16', { ref: 'R16', value: '360Ω' }],
      ['U2', { ref: 'U2', value: 'MCU' }],
    ]),
    deviceByRef: new Map([
      ['U13', { uuid: 'd-u13', libraryUuid: 'lib', name: 'CD4511', defaultValue: 'CD4511' }],
      ['R16', { uuid: 'd-r16', libraryUuid: 'lib', name: '360R', defaultValue: '360Ω' }],
      ['U2', { uuid: 'd-u2', libraryUuid: 'lib', name: 'MCU', defaultValue: 'MCU' }],
    ]),
    geomByRef: new Map([
      ['U13', { bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 }, fullBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 }, pins: [{ pinNumber: '15', pinName: 'f', x: 40, y: 20, rotation: 0 }, { pinNumber: '13', pinName: 'CLK', x: 40, y: 0, rotation: 0 }] }],
      ['R16', { bodyBBox: { minX: -10, minY: -6, maxX: 10, maxY: 6 }, fullBBox: { minX: -20, minY: -6, maxX: 20, maxY: 6 }, pins: [{ pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180 }, { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0 }] }],
      ['U2', { bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 }, fullBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 }, pins: [{ pinNumber: '1', pinName: 'CLK', x: -40, y: 0, rotation: 180 }] }],
    ]),
    normalizedNets: [],
    createdAt: Date.now(),
  };
  const sb = await sandboxSchBlock({
    target_page: 'P_WP',
    block_id: 1,
    refs: ['U13', 'R16', 'U2'],
    cached_blueprint: cachedBp,
    auto_orient_2pin: false,
    work: [
      { name: 'HOUR_T_F_OUT', kind: 'nets', pins: ['U13.15', 'R16.1'] },
      { name: 'CLK_1HZ', kind: 'nets', pins: ['U13.13', 'U2.1'] },
    ],
    wire_paths: [
      { net: 'HOUR_T_F_OUT', points: [[240, 320], [260, 320], [260, 380], [400, 380]] },
      { net: 'CLK_1HZ', points: [[240, 300], [270, 300], [270, 260], [480, 260]] },
      { net: 'I2C_SCL', show_label: true, points: [[240, 280], [280, 280], [280, 240], [480, 240]] },
    ],
  });
  assert.equal(sb.ok, true, `sandbox failed: ${sb.error}`);
  const { getSchBlockSandboxSnapshot } = await import('../dist/tools/schBlockSandbox.js');
  const snap = getSchBlockSandboxSnapshot('P_WP', 1);
  assert.ok(snap, 'sandbox snapshot must exist');
  // 3 segments per wire_path * 3 = 9 discrete 4-number segments
  assert.equal(snap.wires.length, 9, `expected 9 discrete segments, got ${snap.wires.length}`);
  assert.equal(snap.wires.filter((w) => w.net === 'HOUR_T_F_OUT').length, 0, 'wire_paths HOUR_T_F_OUT must have 0 labels');
  assert.equal(snap.wires.filter((w) => w.net === 'CLK_1HZ').length, 0, 'wire_paths CLK_1HZ must default to 0 labels');
  const sclSegs = snap.wires.filter((w) => w.net === 'I2C_SCL');
  assert.equal(sclSegs.length, 1, `explicit show_label=true wire_path must stamp label on ONLY 1 horizontal segment, got ${JSON.stringify(sclSegs)}`);
  assert.deepEqual(sclSegs[0].line, [280, 240, 480, 240], 'I2C_SCL label must land on the longest horizontal segment');
});

test('10. autoOrient2PinSlots breaks same-side L1 ties via signed pin-axis alignment (no pretzel when both centroids lie left of Y1)', () => {
  const geomByRef = new Map([
    ['U1', makeDipGeom('U1', [['1', 'Q12', 10]], [['11', 'PHII', -15]])],
    ['C11', make2PinHorizGeom('C11')],
    ['Y1', make2PinHorizGeom('Y1')],
  ]);
  const slots = [
    { ref: 'U1', x: 240, y: 1060, rotation: 0, value: 'CD4060', libId: 'CD4060' },
    { ref: 'C11', x: 640, y: 910, rotation: 270, value: '22pF', libId: 'C0402' },
    // Both neighbor centroids (U1.11 at x=280, C11.1 at x=640) lie strictly LEFT of Y1 (x=680):
    // L1 sum is identical for 0° and 180°, so signed pin-axis alignment must flip Y1 from 180° -> 0°.
    { ref: 'Y1', x: 680, y: 1140, rotation: 180, value: '32.768kHz', libId: 'X206032768KGB2SC' },
  ];
  const nets = [
    { name: 'XTAL_IN', pins: ['U1.11', 'Y1.1'] },
    { name: 'XTAL_MID', pins: ['Y1.2', 'C11.1'] },
  ];
  const flipped = autoOrient2PinSlots(slots, nets, geomByRef, new Set(['U1', 'C11']));
  assert.deepEqual(flipped, ['Y1'], 'Y1 must flip 180° -> 0° on same-side L1 tie');
  assert.equal(slots.find((s) => s.ref === 'Y1').rotation, 0);
});
