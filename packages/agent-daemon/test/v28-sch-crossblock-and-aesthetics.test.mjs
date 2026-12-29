import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileDraftBlueprintWithJudge } from '../dist/tools/sch-neural/draftJudge.js';
import { autoOrient2PinSlots } from '../dist/tools/sch-neural/slotPlanner.js';
import { clearSchSandboxCache, sandboxSchBlock } from '../dist/tools/schBlockSandbox.js';

const schBlocks = await import('../../agent-assets/extensions/eda-tools/schBlocks.ts');

function rectGeom(pins, halfW = 30, halfH = 30) {
  const xs = pins.map((p) => p.x);
  const ys = pins.map((p) => p.y);
  const bodyBBox = { minX: -halfW, minY: -halfH, maxX: halfW, maxY: halfH };
  const fullBBox = {
    minX: Math.min(bodyBBox.minX, ...xs),
    minY: Math.min(bodyBBox.minY, ...ys),
    maxX: Math.max(bodyBBox.maxX, ...xs),
    maxY: Math.max(bodyBBox.maxY, ...ys),
  };
  return { pins, bodyBBox, fullBBox };
}

function twoPinHoriz(pin1Name = '1', pin2Name = '2') {
  return rectGeom(
    [
      { pinNumber: '1', pinName: pin1Name, x: -20, y: 0, rotation: 180, side: 'left' },
      { pinNumber: '2', pinName: pin2Name, x: 20, y: 0, rotation: 0, side: 'right' },
    ],
    10,
    5,
  );
}

test('schBlocks.schedule hard-blocks cross-logical-module physical fly-wires even when listed in direct_nets', () => {
  const preview = {
    ok: true,
    preview_only: true,
    page: 'P1',
    draft_plan: {
      micro_blocks: [
        { logical_block_id: 1, refs: ['J2'] },
        { logical_block_id: 2, refs: ['U2', 'Q1'] },
      ],
      wiring_guide: {
        power_flags: [{ net: 'GND_BAT' }, { net: 'VBAT_1S' }],
        net_ports: [{ net: 'EXT_SIG' }],
      },
    },
  };
  const parts = [
    { ref: 'J2', lcsc: 'C3029440' },
    { ref: 'U2', lcsc: 'C181096' },
    { ref: 'Q1', lcsc: 'C2830320' },
  ];
  const nets = [
    { name: 'GND_BAT', pins: ['J2.2', 'Q1.1', 'U2.6'] },
    { name: 'VBAT_1S', pins: ['J2.1', 'U2.5'] },
    { name: 'EXT_SIG', pins: ['J2.3', 'U2.2'] },
    { name: 'PROT_OD', pins: ['U2.1', 'Q1.6'] },
  ];

  // Agent mistakenly dumps cross-module GND_BAT & EXT_SIG into direct_nets!
  const q = schBlocks.schedule(preview, parts, nets, ['GND_BAT', 'EXT_SIG', 'PROT_OD']);
  expect(q).toBeTruthy();
  expect(q.plan.autoDecoupledNets).toEqual(['GND_BAT', 'EXT_SIG']);

  // Batch 0 (J2) must get local flags for GND_BAT/VBAT_1S and local port for EXT_SIG, zero deferred_nets!
  const b0 = q.plan.batches[0];
  expect(b0.deferred).toEqual([]);
  expect(b0.work.find((w) => w.name === 'GND_BAT')?.kind).toBe('flags');
  expect(b0.work.find((w) => w.name === 'EXT_SIG')?.kind).toBe('ports');

  // Batch 1 (U2 + Q1) keeps intra-block PROT_OD as direct wire, and local flags/ports for cross-block nets
  const b1 = q.plan.batches[1];
  expect(b1.work.find((w) => w.name === 'PROT_OD')?.kind).toBe('nets');
  expect(b1.work.find((w) => w.name === 'GND_BAT')?.kind).toBe('flags');
  expect(b1.work.find((w) => w.name === 'EXT_SIG')?.kind).toBe('ports');
});

test('autoOrient2PinSlots fixes upside-down vertical power resistor (R8) AND rotates series LED (D2) to face neighbors', () => {
  const geomByRef = new Map([
    [
      'U1',
      rectGeom(
        [
          { pinNumber: '5', pinName: 'STDBY', x: 30, y: 0, rotation: 0, side: 'right' },
          { pinNumber: '4', pinName: 'VCC', x: 30, y: -20, rotation: 0, side: 'right' },
        ],
        20,
        30,
      ),
    ],
    ['R8', twoPinHoriz('1', '2')],
    ['C3', twoPinHoriz('1', '2')],
    ['D2', twoPinHoriz('A', 'K')], // pin 1 = A (left at rot=0), pin 2 = K (right at rot=0)
    ['R5', twoPinHoriz('1', '2')],
  ]);

  const slots = [
    { ref: 'U1', x: 400, y: 650, rotation: 0, value: 'TP4057' },
    // In EasyEDA (+Y up, CCW), rot=90 puts pin 1 (-20,0) at (0,-20) BOTTOM -> R8.1 (VBAT_1S) is upside-down!
    { ref: 'R8', x: 480, y: 750, rotation: 90, value: '1R' },
    // rot=270 puts pin 1 (-20,0) at (0,+20) TOP and pin 2 (+20,0) at (0,-20) BOTTOM (upright: C3.2 GND on bottom, R5.1 VBUS_5V on top)
    { ref: 'C3', x: 400, y: 750, rotation: 270, value: '10uF' },
    // D2 placed horizontally between U1 (left x=400) and R5 (right x=660) with rot=0 => A faces LEFT (away from R5!) and K faces RIGHT (away from U1!)
    { ref: 'D2', x: 560, y: 650, rotation: 0, value: 'KT-0805G' },
    { ref: 'R5', x: 660, y: 650, rotation: 270, value: '470R' },
  ];
  const nets = [
    { name: 'VBAT_1S', pins: ['R8.1'] },
    { name: 'VBAT_CAP_NODE', pins: ['R8.2', 'C3.1'] },
    { name: 'GND', pins: ['C3.2'] },
    { name: 'STDBY_N', pins: ['U1.5', 'D2.2'] },
    { name: 'STDBY_LED_A', pins: ['R5.2', 'D2.1'] },
    { name: 'VBUS_5V', pins: ['R5.1'] },
  ];

  const flipped = autoOrient2PinSlots(slots, nets, geomByRef);
  expect(flipped).toContain('R8');
  expect(flipped).toContain('D2');
  expect(slots.find((s) => s.ref === 'R8')?.rotation).toBe(270);
  expect(slots.find((s) => s.ref === 'D2')?.rotation).toBe(180);
});

test('compileDraftBlueprintWithJudge clusters DW01 + 8205A in one block and anchors TVS D3 to Type-C J1', async () => {
  const geomByRef = new Map([
    [
      'J1',
      rectGeom(
        [
          { pinNumber: 'A4B9', pinName: 'VBUS', x: -35, y: 20, rotation: 180, side: 'left' },
          { pinNumber: 'A1B12', pinName: 'GND', x: -35, y: 30, rotation: 180, side: 'left' },
          { pinNumber: 'A5', pinName: 'CC1', x: -35, y: 0, rotation: 180, side: 'left' },
          { pinNumber: 'B5', pinName: 'CC2', x: -35, y: -10, rotation: 180, side: 'left' },
        ],
        25,
        40,
      ),
    ],
    [
      'U1',
      rectGeom(
        [
          { pinNumber: '1', pinName: 'CHRG', x: -40, y: 20, rotation: 180, side: 'left' },
          { pinNumber: '2', pinName: 'GND', x: -40, y: 0, rotation: 180, side: 'left' },
          { pinNumber: '3', pinName: 'BAT', x: -40, y: -20, rotation: 180, side: 'left' },
          { pinNumber: '4', pinName: 'VCC', x: 40, y: -20, rotation: 0, side: 'right' },
          { pinNumber: '5', pinName: 'STDBY', x: 40, y: 0, rotation: 0, side: 'right' },
          { pinNumber: '6', pinName: 'PROG', x: 40, y: 20, rotation: 0, side: 'right' },
        ],
        30,
        30,
      ),
    ],
    [
      'U2',
      rectGeom(
        [
          { pinNumber: '1', pinName: 'OD', x: -35, y: 10, rotation: 180, side: 'left' },
          { pinNumber: '2', pinName: 'CS', x: -35, y: 0, rotation: 180, side: 'left' },
          { pinNumber: '3', pinName: 'OC', x: -35, y: -10, rotation: 180, side: 'left' },
          { pinNumber: '5', pinName: 'VCC', x: 35, y: 0, rotation: 0, side: 'right' },
          { pinNumber: '6', pinName: 'GND', x: 35, y: 10, rotation: 0, side: 'right' },
        ],
        25,
        20,
      ),
    ],
    [
      'Q1',
      rectGeom(
        [
          { pinNumber: '1', pinName: 'S1', x: -35, y: 10, rotation: 180, side: 'left' },
          { pinNumber: '2', pinName: 'D1/D2', x: -35, y: 0, rotation: 180, side: 'left' },
          { pinNumber: '3', pinName: 'S2', x: -35, y: -10, rotation: 180, side: 'left' },
          { pinNumber: '4', pinName: 'G2', x: 35, y: -10, rotation: 0, side: 'right' },
          { pinNumber: '5', pinName: 'D1/D2', x: 35, y: 0, rotation: 0, side: 'right' },
          { pinNumber: '6', pinName: 'G1', x: 35, y: 10, rotation: 0, side: 'right' },
        ],
        25,
        20,
      ),
    ],
    ['D3', twoPinHoriz('C', 'A')],
    ['R1', twoPinHoriz()],
    ['R2', twoPinHoriz()],
    ['R6', twoPinHoriz()],
    ['R7', twoPinHoriz()],
    ['C5', twoPinHoriz()],
  ]);

  const components = [
    { ref: 'J1', value: 'TYPE-C 16PIN', libId: 'TYPE-C 16PIN', geometry: geomByRef.get('J1') },
    { ref: 'U1', value: 'TP4057-42', libId: 'TP4057', geometry: geomByRef.get('U1') },
    { ref: 'U2', value: 'DW01', libId: 'DW01', geometry: geomByRef.get('U2') },
    { ref: 'Q1', value: 'FS8205A', libId: 'FS8205A', geometry: geomByRef.get('Q1') },
    { ref: 'D3', value: 'PTVS5V0Z1USKYL', libId: 'PTVS5V0Z1USKYL', geometry: geomByRef.get('D3') },
    { ref: 'R1', value: '5.1k', geometry: geomByRef.get('R1') },
    { ref: 'R2', value: '5.1k', geometry: geomByRef.get('R2') },
    { ref: 'R6', value: '100', geometry: geomByRef.get('R6') },
    { ref: 'R7', value: '1k', geometry: geomByRef.get('R7') },
    { ref: 'C5', value: '100nF', geometry: geomByRef.get('C5') },
  ];
  const nets = [
    { name: 'VBUS_5V', pins: ['J1.A4B9', 'D3.1', 'U1.4'] },
    { name: 'GND', pins: ['J1.A1B12', 'D3.2', 'U1.2', 'R1.2', 'R2.2', 'R7.2', 'Q1.3'] },
    { name: 'VBAT_1S', pins: ['U1.3', 'R6.1'] },
    { name: 'GND_BAT', pins: ['U2.6', 'Q1.1', 'C5.2'] },
    { name: 'CC1', pins: ['J1.A5', 'R1.1'] },
    { name: 'CC2', pins: ['J1.B5', 'R2.1'] },
    { name: 'PROT_VCC', pins: ['R6.2', 'U2.5', 'C5.1'] },
    { name: 'PROT_CS', pins: ['U2.2', 'R7.1'] },
    { name: 'PROT_OD', pins: ['U2.1', 'Q1.6'] },
    { name: 'PROT_OC', pins: ['U2.3', 'Q1.4'] },
    { name: 'BATPROT_MID', pins: ['Q1.2', 'Q1.5'] },
  ];

  const bp = await compileDraftBlueprintWithJudge({
    components,
    nets,
    safeArea: {
      page_size: 'A3',
      show_title_block: false,
      drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
      recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1120 },
    },
    existingObstacles: [],
    geomByRef,
    enableVirtualJudge: false,
  });

  expect(bp).toBeTruthy();
  const blockOf = (ref) => bp.micro_blocks.find((mb) => mb.refs.includes(ref))?.logical_block_id;
  // DW01 (U2) and FS8205A (Q1) MUST share the SAME logical block!
  expect(blockOf('U2')).toBe(blockOf('Q1'));
  // TVS diode D3 MUST anchor to Type-C connector J1 instead of TP4057 U1!
  expect(blockOf('D3')).toBe(blockOf('J1'));
});

test('sandboxSchBlock routes upward connector GND pin (J2.3) via downward upright hook and keeps J2 frame clear of right-side text', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v28-j2-'));
  clearSchSandboxCache('pg-v28-j2');
  const j2Geom = rectGeom(
    [
      { pinNumber: '1', pinName: '1', x: -20, y: 5, rotation: 180, side: 'left' },
      { pinNumber: '2', pinName: '2', x: -20, y: -5, rotation: 180, side: 'left' },
      { pinNumber: '3', pinName: '3', x: 10, y: 25, rotation: 90, side: 'top' },
      { pinNumber: '4', pinName: '4', x: 10, y: -25, rotation: 270, side: 'bottom' },
    ],
    20,
    15,
  );
  try {
    const res = await sandboxSchBlock({
      target_page: 'P1_Charge_USB',
      block_id: 1,
      refs: ['J2'],
      block_title: '电池座 J2',
      work: [
        { name: 'VBAT_1S', kind: 'flags', pins: ['J2.1'] },
        { name: 'GND_BAT', kind: 'flags', pins: ['J2.2'] },
        { name: 'GND', kind: 'flags', pins: ['J2.3', 'J2.4'] },
      ],
      overrides: [{ ref: 'J2', x: 180, y: 195, rotation: 0 }],
      cached_blueprint: {
        pageKey: 'pg-v28-j2',
        pageName: 'P1_Charge_USB',
        safeArea: {
          page_size: 'A3',
          show_title_block: false,
          drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
          recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1120 },
        },
        blueprint: {
          micro_blocks: [{ micro_block_id: 1, logical_block_id: 1, label: 'J2', anchor: 'J2', refs: ['J2'], placements: [] }],
          suggested_slots: [{ ref: 'J2', x: 180, y: 195, rotation: 0, block_id: 1 }],
          wiring_guide: { power_flags: [{ net: 'VBAT_1S', pins: ['J2.1'] }, { net: 'GND_BAT', pins: ['J2.2'] }, { net: 'GND', pins: ['J2.3', 'J2.4'] }], direct_wires: [], net_ports: [] },
        },
        slotByRef: new Map([['J2', { ref: 'J2', x: 180, y: 195, rotation: 0, block_id: 1 }]]),
        normalizedNets: [
          { name: 'VBAT_1S', pins: ['J2.1'] },
          { name: 'GND_BAT', pins: ['J2.2'] },
          { name: 'GND', pins: ['J2.3', 'J2.4'] },
        ],
        geomByRef: new Map([['J2', j2Geom]]),
        specByRef: new Map([['J2', { ref: 'J2', lcsc: 'C3029440', value: 'WAFER-PH2.0-2PWB' }]]),
      },
      cwd: tmpDir,
    });
    expect(res.ok).toBe(true);
    expect(res.clean).toBe(true);
    // J2's right-side text "WAFER-PH2.0-2PWB" starts at x=204 and spans ~96 units -> ~300;
    // bbox maxX must cover it so the blue dashed frame never slices through the value label!
    expect(res.bbox[2]).toBeGreaterThanOrEqual(290);
  } finally {
    clearSchSandboxCache('pg-v28-j2');
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('555 + MOSFET + 6-LED bus array separates cleanly into 2 cohesive blocks with zero deferred_nets and horizontal gate R12', async () => {
  const ledGeom = rectGeom(
    [
      { pinNumber: '1', pinName: 'K', x: 20, y: 0, rotation: 0, side: 'right' },
      { pinNumber: '2', pinName: 'A', x: -20, y: 0, rotation: 180, side: 'left' },
    ],
    10,
    10,
  );
  const geomByRef = new Map([
    [
      'U3',
      rectGeom(
        [
          { pinNumber: '1', pinName: 'GND', x: -50, y: 15, rotation: 180, side: 'left' },
          { pinNumber: '2', pinName: 'TRIGER#', x: -50, y: 5, rotation: 180, side: 'left' },
          { pinNumber: '3', pinName: 'OUTPUT', x: -50, y: -5, rotation: 180, side: 'left' },
          { pinNumber: '4', pinName: 'RESET#', x: -50, y: -15, rotation: 180, side: 'left' },
          { pinNumber: '5', pinName: 'CV', x: 50, y: -15, rotation: 0, side: 'right' },
          { pinNumber: '6', pinName: 'TH', x: 50, y: -5, rotation: 0, side: 'right' },
          { pinNumber: '7', pinName: 'DC', x: 50, y: 5, rotation: 0, side: 'right' },
          { pinNumber: '8', pinName: 'V+', x: 50, y: 15, rotation: 0, side: 'right' },
        ],
        40,
        25,
      ),
    ],
    [
      'Q2',
      rectGeom(
        [
          { pinNumber: '1', pinName: 'G', x: -25, y: 0, rotation: 180, side: 'left' },
          { pinNumber: '2', pinName: 'S', x: 10, y: -20, rotation: 270, side: 'bottom' },
          { pinNumber: '3', pinName: 'D', x: 10, y: 20, rotation: 90, side: 'top' },
        ],
        15,
        10,
      ),
    ],
    ...['D4', 'D5', 'D6', 'D7', 'D8', 'D9'].map((r) => [r, ledGeom]),
    ...[
      'R9', 'R10', 'R11', 'R12', 'R13', 'R14',
      'R15', 'R16', 'R17', 'R18', 'R19', 'R20',
      'C6', 'C7', 'C8', 'C9', 'C10', 'C11',
    ].map((r) => [r, twoPinHoriz()]),
  ]);

  const components = [
    { ref: 'U3', value: 'LMC555CMX/NOPB', libId: 'LMC555' },
    { ref: 'Q2', value: 'AO3400A', libId: 'AO3400A' },
    ...['D4', 'D5', 'D6', 'D7', 'D8', 'D9'].map((ref) => ({ ref, value: 'NCD0805R1', libId: 'NCD0805R1' })),
    { ref: 'R9', value: '2.2k' }, { ref: 'R10', value: '240k' }, { ref: 'R11', value: '18k' },
    { ref: 'R12', value: '1k' }, { ref: 'R13', value: '100k' }, { ref: 'R14', value: '4.7R' },
    ...['R15', 'R16', 'R17', 'R18', 'R19', 'R20'].map((ref) => ({ ref, value: '120R' })),
    { ref: 'C6', value: '10uF' }, { ref: 'C7', value: '10nF' }, { ref: 'C8', value: '22uF' },
    { ref: 'C9', value: '22uF' }, { ref: 'C10', value: '100nF' }, { ref: 'C11', value: '10uF' },
  ].map((c) => ({ ...c, geometry: geomByRef.get(c.ref) }));

  const nets = [
    { name: 'VDD_SYS', pins: ['U3.8', 'U3.4', 'R9.1', 'C10.1', 'C11.1', 'R15.1', 'R16.1', 'R17.1', 'R18.1', 'R19.1', 'R20.1'] },
    { name: 'GND', pins: ['U3.1', 'C6.2', 'C7.2', 'C8.2', 'C9.2', 'C10.2', 'C11.2', 'R13.2', 'R14.2'] },
    { name: 'TIM_DIS_NODE', pins: ['R9.2', 'R10.1', 'U3.7'] },
    { name: 'TIM_THR_NODE', pins: ['R10.2', 'U3.2', 'U3.6', 'C6.1'] },
    { name: 'CV_NODE', pins: ['U3.5', 'C7.1'] },
    { name: 'TIMER_OUT', pins: ['U3.3', 'R11.1'] },
    { name: 'ENV_FILT', pins: ['R11.2', 'C8.1', 'C9.1', 'R12.1'] },
    { name: 'Q2_GATE', pins: ['R12.2', 'R13.1', 'Q2.1'] },
    { name: 'LED_A1', pins: ['R15.2', 'D4.2'] },
    { name: 'LED_A2', pins: ['R16.2', 'D5.2'] },
    { name: 'LED_A3', pins: ['R17.2', 'D6.2'] },
    { name: 'LED_A4', pins: ['R18.2', 'D7.2'] },
    { name: 'LED_A5', pins: ['R19.2', 'D8.2'] },
    { name: 'LED_A6', pins: ['R20.2', 'D9.2'] },
    { name: 'LED_K', pins: ['D4.1', 'D5.1', 'D6.1', 'D7.1', 'D8.1', 'D9.1', 'Q2.3'] },
    { name: 'Q2_SRC_NODE', pins: ['Q2.2', 'R14.1'] },
  ];

  const bp = await compileDraftBlueprintWithJudge({
    components,
    nets,
    safeArea: {
      page_size: 'A3',
      show_title_block: false,
      drawable_bbox: { minX: 25, minY: 25, maxX: 1630, maxY: 1145 },
      recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1120 },
    },
    existingObstacles: [],
    geomByRef,
    enableVirtualJudge: false,
  });

  const q = schBlocks.schedule(
    { ok: true, preview_only: true, page: 'P2_Breath_555', draft_plan: bp },
    components.map((c) => ({ ref: c.ref, lcsc: 'C1', value: c.value })),
    nets,
    [],
  );

  expect(q).toBeTruthy();
  // No block may leave R15/R16 separated from D4/D5, and zero deferred_nets!
  for (const b of q.plan.batches) {
    expect(b.deferred).toEqual([]);
  }
  const batchIdxOf = (ref) => q.plan.batches.findIndex((b) => b.refs.includes(ref));
  expect(batchIdxOf('R15')).toBe(batchIdxOf('D4'));
  expect(batchIdxOf('R16')).toBe(batchIdxOf('D5'));
  expect(batchIdxOf('R19')).toBe(batchIdxOf('D8'));
  expect(batchIdxOf('R20')).toBe(batchIdxOf('D9'));
  expect(batchIdxOf('U3')).toBe(batchIdxOf('R9'));
  expect(batchIdxOf('U3')).toBe(batchIdxOf('R10'));
  expect(batchIdxOf('U3')).toBe(batchIdxOf('C6'));
  expect(batchIdxOf('Q2')).toBe(batchIdxOf('R14'));
  expect(batchIdxOf('D4')).not.toBe(batchIdxOf('U3'));
});
