import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import {
  clearSymbolGeometryCache,
  computeSheetSafeArea,
  parseEsymGeometry,
} from '../dist/tools/edaGeometry.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  getSchematicPageSummary,
  isTitleBlockDataReady,
  runDrcCheck,
} from '../dist/tools/edaInspectService.js';
import {
  connectSchematicNets,
  editSchematicPrimitives,
  placeSchematicComponents,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  discoverClusters,
  tidySchematic,
} from '../dist/tools/edaAuditTidyService.js';
import { sandboxSchBlock } from '../dist/tools/schBlockSandbox.js';
import { planOrthogonalSlotsFromDraft } from '../dist/tools/schNeuralAdvisor.js';

const loader = register({ namespace: 'sch-t1-v20-fixes' });
after(() => loader.unregister());
await loader.import('../../agent-assets/extensions/eda-tools/offload.ts', import.meta.url);
const schSlimMod = await loader.import('../../agent-assets/extensions/eda-tools/schSlim.ts', import.meta.url);

// Reusable symbol geometries
const PMOS_3PIN_GEOM = {
  bodyBBox: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
  fullBBox: { minX: -30, minY: -20, maxX: 30, maxY: 20 },
  pins: [
    { pinNumber: '1', pinName: 'G', x: -30, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'S', x: 30, y: 10, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '3', pinName: 'D', x: 30, y: -10, rotation: 0, side: 'right', length: 10 },
  ],
};

const LDO_5PIN_GEOM = {
  bodyBBox: { minX: -30, minY: -30, maxX: 30, maxY: 30 },
  fullBBox: { minX: -40, minY: -30, maxX: 40, maxY: 30 },
  pins: [
    { pinNumber: '1', pinName: 'VIN', x: -40, y: 20, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'GND', x: -40, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '3', pinName: 'EN', x: -40, y: -20, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '4', pinName: 'NC', x: 40, y: -20, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '5', pinName: 'VOUT', x: 40, y: 20, rotation: 0, side: 'right', length: 10 },
  ],
};

const CAP_2PIN_GEOM = {
  bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  fullBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
  pins: [
    { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
  ],
};

const SW_4PIN_GEOM = {
  bodyBBox: { minX: -20, minY: -15, maxX: 20, maxY: 15 },
  fullBBox: { minX: -30, minY: -15, maxX: 30, maxY: 15 },
  pins: [
    { pinNumber: '1', pinName: '1', x: -30, y: 10, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: '2', x: -30, y: -10, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '3', pinName: '3', x: 30, y: 10, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '4', pinName: '4', x: 30, y: -10, rotation: 0, side: 'right', length: 10 },
  ],
};

const MCU_6PIN_GEOM = {
  bodyBBox: { minX: -30, minY: -35, maxX: 30, maxY: 35 },
  fullBBox: { minX: -40, minY: -35, maxX: 40, maxY: 35 },
  pins: [
    { pinNumber: '1', pinName: 'VDD', x: -40, y: 20, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'GND', x: -40, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '3', pinName: 'KEY_BTN', x: -40, y: -20, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '4', pinName: 'TX', x: 40, y: 20, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '5', pinName: 'RX', x: 40, y: 0, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '6', pinName: 'LED', x: 40, y: -20, rotation: 0, side: 'right', length: 10 },
  ],
};

const TP_1PIN_RIGHT_GEOM = {
  bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  fullBBox: { minX: -10, minY: -10, maxX: 20, maxY: 10 },
  pins: [
    { pinNumber: '1', pinName: '1', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
  ],
};

const TP_1PIN_LEFT_GEOM = {
  bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  fullBBox: { minX: -20, minY: -10, maxX: 10, maxY: 10 },
  pins: [
    { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
  ],
};

function makePriorComp(ref, suggested_rotation_deg, block_id, extra = {}) {
  return {
    ref,
    category: ref.startsWith('Q')
      ? 'Q'
      : ref.startsWith('U')
        ? 'IC'
        : ref.startsWith('R')
          ? 'R'
          : ref.startsWith('C')
            ? 'C'
            : ref.startsWith('SW')
              ? 'SW'
              : 'OTHER',
    block_id,
    flow_x: 0.5,
    flow_y: 0.5,
    suggested_rotation_deg,
    spacing_mm: 10,
    ...extra,
  };
}

// ===========================================================================
// 1. schNeuralAdvisor: Q1 MOSFET stays multi-pin anchor -> R1 placed beside Q1.G
//    while 4-pin tactile switch SW1 remains a leaf on MCU branch
// ===========================================================================

test('1.1: isTwoTerminalLeafMultiPin keeps 3-pin MOSFET Q1 as anchor so R1 parks beside Q1.G (while SW1 stays leaf)', () => {
  const safeA3 = computeSheetSafeArea([], {
    showTitleBlock: false,
    titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } },
  });

  const prior = {
    model: 'test-prior',
    latency_ms: 1,
    blocks: [
      { block_id: 1, refs: ['Q1', 'R1'] },
      { block_id: 2, refs: ['U2', 'SW1'] },
    ],
    components: [
      makePriorComp('Q1', 0, 1),
      makePriorComp('R1', 270, 1),
      makePriorComp('U2', 0, 2),
      makePriorComp('SW1', 0, 2),
    ],
    nets: [
      { net: 'VBAT_RAW', policy: 'local_power_flag', confidence: 0.9, probs: { direct_wire: 0.05, net_label: 0.05, local_power_flag: 0.9 }, label_vs_wire_margin: 0 },
      { net: 'VBAT_PROT', policy: 'local_power_flag', confidence: 0.9, probs: { direct_wire: 0.05, net_label: 0.05, local_power_flag: 0.9 }, label_vs_wire_margin: 0 },
      { net: 'Q1_GATE', policy: 'direct_wire', confidence: 0.95, probs: { direct_wire: 0.95, net_label: 0.03, local_power_flag: 0.02 }, label_vs_wire_margin: -2 },
      { net: 'GND', policy: 'local_power_flag', confidence: 0.99, probs: { direct_wire: 0.0, net_label: 0.01, local_power_flag: 0.99 }, label_vs_wire_margin: 0 },
      { net: 'KEY_BTN', policy: 'direct_wire', confidence: 0.95, probs: { direct_wire: 0.95, net_label: 0.03, local_power_flag: 0.02 }, label_vs_wire_margin: -2 },
      { net: 'VDD_SYS', policy: 'local_power_flag', confidence: 0.99, probs: { direct_wire: 0.0, net_label: 0.01, local_power_flag: 0.99 }, label_vs_wire_margin: 0 },
    ],
  };

  const geomByRef = new Map([
    ['Q1', PMOS_3PIN_GEOM],
    ['R1', CAP_2PIN_GEOM],
    ['U2', MCU_6PIN_GEOM],
    ['SW1', SW_4PIN_GEOM],
  ]);

  const slots = planOrthogonalSlotsFromDraft(prior, safeA3, [], undefined, geomByRef, {
    components: [
      { ref: 'Q1', value: 'AO3401A', geometry: PMOS_3PIN_GEOM },
      { ref: 'R1', value: '100k', geometry: CAP_2PIN_GEOM },
      { ref: 'U2', value: 'MCU', geometry: MCU_6PIN_GEOM },
      { ref: 'SW1', value: 'TS-1187A', geometry: SW_4PIN_GEOM },
    ],
    nets: [
      { name: 'VBAT_RAW', pins: ['Q1.3'] },
      { name: 'VBAT_PROT', pins: ['Q1.2'] },
      { name: 'Q1_GATE', pins: ['Q1.1', 'R1.1'] },
      { name: 'GND', pins: ['R1.2', 'U2.2', 'SW1.3', 'SW1.4'] },
      { name: 'KEY_BTN', pins: ['U2.3', 'SW1.1', 'SW1.2'] },
      { name: 'VDD_SYS', pins: ['U2.1'] },
    ],
  });

  const q1 = slots.find((s) => s.ref === 'Q1');
  const r1 = slots.find((s) => s.ref === 'R1');
  const u2 = slots.find((s) => s.ref === 'U2');
  const sw1 = slots.find((s) => s.ref === 'SW1');
  assert.ok(q1 && r1 && u2 && sw1, 'All 4 components must be planned');
  assert.equal(r1.role, 'shunt_pulldown', `R1 must be recognized as shunt_pulldown anchored to Q1, got ${JSON.stringify(r1)}`);
  assert.equal(r1.anchor_ref, 'Q1', `R1 anchor_ref must be Q1, got ${r1.anchor_ref}`);
  assert.ok(r1.x < q1.x, `R1 (x=${r1.x}) must sit left of Q1.G (x=${q1.x})`);
  assert.ok(q1.x - r1.x <= 160, `R1 must stay immediately beside Q1.G (dx=${q1.x - r1.x})`);
  assert.ok(Math.abs(r1.y - q1.y) <= 80, `R1 must sit near Q1.G vertically (dy=${r1.y - q1.y})`);

  // 4-pin tactile switch SW1 must STILL be treated as a leaf anchored to U2's left KEY_BTN branch!
  assert.equal(sw1.anchor_ref, 'U2', `4-pin tactile switch SW1 must remain a leaf anchored to U2, got ${JSON.stringify(sw1)}`);
  assert.ok(sw1.x < u2.x, `SW1 (x=${sw1.x}) should sit on U2's left KEY_BTN branch (U2.x=${u2.x})`);
});

// ===========================================================================
// 2. schNeuralAdvisor: U1 + 6 decoupling caps C2..C7 sit at exact same Y
// ===========================================================================

test('1.2: decoupleByAnchor clears host U1 envBox text/flags so all 6 caps C2..C7 align on exact same Y', () => {
  const safeA3 = computeSheetSafeArea([], {
    showTitleBlock: false,
    titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } },
  });

  const capRefs = ['C2', 'C3', 'C4', 'C5', 'C6', 'C7'];
  const prior = {
    model: 'test-prior',
    latency_ms: 1,
    blocks: [{ block_id: 1, refs: ['U1', ...capRefs] }],
    components: [
      makePriorComp('U1', 0, 1),
      ...capRefs.map((ref) => makePriorComp(ref, 270, 1)),
    ],
    nets: [
      { net: 'VBAT_PROT', policy: 'local_power_flag', confidence: 0.99, probs: { direct_wire: 0, net_label: 0.01, local_power_flag: 0.99 }, label_vs_wire_margin: 0 },
      { net: 'VDD_SYS', policy: 'local_power_flag', confidence: 0.99, probs: { direct_wire: 0, net_label: 0.01, local_power_flag: 0.99 }, label_vs_wire_margin: 0 },
      { net: 'GND', policy: 'local_power_flag', confidence: 0.99, probs: { direct_wire: 0, net_label: 0.01, local_power_flag: 0.99 }, label_vs_wire_margin: 0 },
    ],
  };

  const geomByRef = new Map([
    ['U1', LDO_5PIN_GEOM],
    ...capRefs.map((ref) => [ref, CAP_2PIN_GEOM]),
  ]);

  const slots = planOrthogonalSlotsFromDraft(prior, safeA3, [], undefined, geomByRef, {
    decouplePlacement: 'below_bank',
    components: [
      { ref: 'U1', value: 'RT9078-30GJ5', geometry: LDO_5PIN_GEOM },
      ...capRefs.map((ref) => ({ ref, value: '10uF', geometry: CAP_2PIN_GEOM })),
    ],
    nets: [
      { name: 'VBAT_PROT', pins: ['U1.1', 'U1.3'] },
      { name: 'VDD_SYS', pins: ['U1.5', ...capRefs.map((r) => `${r}.1`)] },
      { name: 'GND', pins: ['U1.2', ...capRefs.map((r) => `${r}.2`)] },
    ],
  });

  const u1 = slots.find((s) => s.ref === 'U1');
  const caps = capRefs.map((r) => slots.find((s) => s.ref === r));
  assert.ok(u1 && caps.every(Boolean), 'U1 and C2..C7 must all be planned');
  const ys = caps.map((c) => c.y);
  assert.equal(
    new Set(ys).size,
    1,
    `All 6 decoupling caps C2..C7 must share identical horizontal Y (zero stair-stepping), got ys=${JSON.stringify(ys)}`,
  );
  // Every cap sits cleanly below U1's bottom text+flag envelope (U1.y - 30 body - 14 text - 24 gndFlag = U1.y - 68)
  assert.ok(
    caps[0].y + 44 <= u1.y - 68,
    `Cap row top envelope (y=${caps[0].y} + 44) must clear U1 envBox.minY (${u1.y - 68})`,
  );
});

// ===========================================================================
// 3. edaSchematicWriteService: localGroups <= 640 merges 6 aligned caps C2..C7
// ===========================================================================

test('2.1: localGroups span <= 640 merges 6 parallel caps (span=400) into 1 VCC rail + 1 GND bus even alongside R1.2', async () => {
  const createdWires = [];
  const createdFlags = [];
  let seq = 1;
  const capXs = [120, 200, 280, 360, 440, 520]; // pitch 80, total span 400 (> 220, <= 640)
  const comps = [
    { primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 60, y: 600, rotation: 270 },
    ...capXs.map((x, i) => ({
      primitiveId: `pC${i + 2}`,
      componentType: 'part',
      designator: `C${i + 2}`,
      x,
      y: 440,
      rotation: 270,
    })),
  ];
  const pinsByPid = {
    pR1: [
      { pinNumber: '1', pinName: '1', x: 60, y: 620, rotation: 90 },
      { pinNumber: '2', pinName: '2', x: 60, y: 580, rotation: 270 },
    ],
    ...Object.fromEntries(
      capXs.map((x, i) => [
        `pC${i + 2}`,
        [
          { pinNumber: '1', pinName: '1', x, y: 460, rotation: 90 },
          { pinNumber: '2', pinName: '2', x, y: 420, rotation: 270 },
        ],
      ]),
    ),
  };

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg1', name: 'T1_Power', titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByPid[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${seq++}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const storedRot = (360 - Number(args[4] ?? 0)) % 360;
        const f = { primitiveId: `f${seq++}`, ident: args[0], net: args[1], x: args[2], y: args[3], rotation: storedRot };
        createdFlags.push(f);
        return f;
      }
      return true;
    },
  };

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    flags: [
      { net: 'VDD_SYS', pins: ['C2.1', 'C3.1', 'C4.1', 'C5.1', 'C6.1', 'C7.1'] },
      { net: 'GND', pins: ['R1.2', 'C2.2', 'C3.2', 'C4.2', 'C5.2', 'C6.2', 'C7.2'] },
    ],
  });

  assert.equal(res.ok, true, `connectSchematicNets failed: ${JSON.stringify(res.errors)}`);
  const vddFlags = createdFlags.filter((f) => f.net === 'VDD_SYS');
  const gndFlags = createdFlags.filter((f) => f.net === 'GND');
  assert.equal(vddFlags.length, 1, `6 parallel caps must coalesce to 1 VDD_SYS flag, got ${JSON.stringify(vddFlags)}`);
  assert.equal(vddFlags[0].rotation, 0, 'Coalesced VDD_SYS flag must point UP (rot=0)');
  assert.equal(gndFlags.length, 2, `GND must coalesce C2..C7 into 1 shared bus + 1 separate R1.2 flag, got ${JSON.stringify(gndFlags)}`);
  // Continuous horizontal trunk spanning x=120..520 above caps
  assert.ok(
    createdWires.some((w) => Array.isArray(w.line) && w.line[0] === 120 && w.line[2] === 520 && w.line[1] === w.line[3] && w.line[1] > 460),
    `Expected continuous horizontal VDD_SYS rail x=120..520, got ${JSON.stringify(createdWires)}`,
  );
});

// ===========================================================================
// 4. edaSchematicWriteService: same-batch wires 10-grid snap synced with flags.at
// ===========================================================================

test('2.2: same-batch wires 10-grid snap (y=555->560) syncs matching flags.at endpoints and mid-bus taps', async () => {
  const createdWires = [];
  const createdFlags = [];
  let seq = 1;
  const comps = [
    { primitiveId: 'pC1', componentType: 'part', designator: 'C1', x: 680, y: 600, rotation: 270 },
  ];
  const pinsByPid = {
    pC1: [
      { pinNumber: '1', pinName: '1', x: 680, y: 620, rotation: 90 },
      { pinNumber: '2', pinName: '2', x: 680, y: 580, rotation: 270 },
    ],
  };

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg1', name: 'P1', titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByPid[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${seq++}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const storedRot = (360 - Number(args[4] ?? 0)) % 360;
        const f = { primitiveId: `f${seq++}`, ident: args[0], net: args[1], x: args[2], y: args[3], rotation: storedRot };
        createdFlags.push(f);
        return f;
      }
      return true;
    },
  };

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    wires: [
      { from: 'C1.2', to: '680,555', net: 'GND' },
      { from: '520,555', to: '760,555', net: 'GND' },
    ],
    flags: [
      { net: 'GND', at: '680,555' },
      { net: 'GND', at: '600,555' },
    ],
  });

  assert.equal(res.ok, true, `connect failed: ${JSON.stringify(res.errors)}`);
  // Wire axis snapped from 555 -> 560
  const busWire = createdWires.find((w) => Array.isArray(w.line) && w.line[0] === 520 && w.line[2] === 760);
  assert.ok(busWire, `Expected snapped bus wire, got ${JSON.stringify(createdWires)}`);
  assert.equal(busWire.line[1], 560, `Expected y=555 snapped to 560, got ${busWire.line[1]}`);
  // BOTH endpoint flag (680,555) and mid-bus flag (600,555) MUST sync to y=560 (zero 5-grid gap!)
  assert.equal(createdFlags.length, 2);
  for (const fl of createdFlags) {
    assert.equal(fl.y, 560, `Flag at x=${fl.x} must sync to snapped wire y=560 (not 555), got y=${fl.y}`);
  }
  assert.ok(
    (res.style_corrections ?? []).some((s) => s.includes('旗标坐标同步')),
    `Expected 旗标坐标同步 notice, got ${JSON.stringify(res.style_corrections)}`,
  );
});

// ===========================================================================
// 5. edaSchematicWriteService: horizontal single-pin flags & intercepted ports
//    prioritize upright L-bend (rot=0°) for TP1/TP2/TP3/U1.3
// ===========================================================================

test('2.3: horizontal single-pin flags (TP1/U1.3) and intercepted power ports (TP2/TP3) L-bend to upright rot=0°', async () => {
  const createdWires = [];
  const createdFlags = [];
  let seq = 1;
  const comps = [
    { primitiveId: 'pTP1', componentType: 'part', designator: 'TP1', x: 240, y: 600, rotation: 0 },
    { primitiveId: 'pTP2', componentType: 'part', designator: 'TP2', x: 520, y: 600, rotation: 0 },
    { primitiveId: 'pTP3', componentType: 'part', designator: 'TP3', x: 520, y: 500, rotation: 0 },
    { primitiveId: 'pU1', componentType: 'part', designator: 'U1', x: 800, y: 600, rotation: 0 },
  ];
  const pinsByPid = {
    pTP1: [{ pinNumber: '1', pinName: '1', x: 220, y: 600, rotation: 180 }],
    pTP2: [{ pinNumber: '1', pinName: '1', x: 540, y: 600, rotation: 0 }],
    pTP3: [{ pinNumber: '1', pinName: '1', x: 540, y: 500, rotation: 0 }],
    pU1: [
      { pinNumber: '1', pinName: 'VIN', x: 760, y: 620, rotation: 180 },
      { pinNumber: '2', pinName: 'GND', x: 760, y: 600, rotation: 180 },
      { pinNumber: '3', pinName: 'EN', x: 760, y: 580, rotation: 180 },
    ],
  };

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg1', name: 'T1_Power', titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByPid[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${seq++}`, line: args[0], net: args[1] ?? '' };
        createdWires.push(w);
        return w;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const storedRot = (360 - Number(args[4] ?? 0)) % 360;
        const f = { primitiveId: `f${seq++}`, ident: args[0], net: args[1], x: args[2], y: args[3], rotation: storedRot };
        createdFlags.push(f);
        return f;
      }
      return true;
    },
  };

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    flags: [
      { net: 'VBAT_PROT', pin: 'TP1.1' },
      { net: 'GND', pin: 'U1.2' },
    ],
    // Intercepted power/ground ports MUST also produce upright rot=0° L-bend flags!
    ports: [
      { net: 'VDD_SYS', pin: 'TP2.1', dir: 'OUT' },
      { net: 'GND', pin: 'TP3.1', dir: 'BI' },
    ],
  });

  assert.equal(res.ok, true, `connect failed: ${JSON.stringify(res.errors)}`);
  assert.equal(createdFlags.length, 4, `Expected 4 flags created, got ${JSON.stringify(createdFlags)}`);
  for (const fl of createdFlags) {
    assert.equal(
      fl.rotation,
      0,
      `Horizontal pin flag ${fl.net} at (${fl.x},${fl.y}) must be upright rot=0° via L-bend (never 90°/270°), got rot=${fl.rotation}`,
    );
  }
  const tp2Flag = createdFlags.find((f) => f.net === 'VDD_SYS');
  const tp3Flag = createdFlags.find((f) => f.net === 'GND' && f.x < 650);
  assert.ok(tp2Flag && tp2Flag.y > 600, `TP2 VDD_SYS should L-bend UP above y=600, got ${JSON.stringify(tp2Flag)}`);
  assert.ok(tp3Flag && tp3Flag.y < 500, `TP3 GND should L-bend DOWN below y=500, got ${JSON.stringify(tp3Flag)}`);
});

// ===========================================================================
// 6. schBlockSandbox: placements[].pins + quality checks (long detour,
//    misaligned cap row, sideways/inverted flags while allowing 180° GND)
// ===========================================================================

test('3.1 & 3.2: sandboxSchBlock returns placements[].pins and flags long detours, misaligned caps & bad flag orientations', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'v20-sandbox-'));
  try {
    const baseCached = (slots, geoms, nets) => ({
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
      normalizedNets: nets,
      slotByRef: new Map(slots.map((s) => [s.ref, s])),
      geomByRef: new Map(geoms),
      specByRef: new Map(slots.map((s) => [s.ref, { ref: s.ref, value: s.value ?? '10uF' }])),
      deviceByRef: new Map(),
      pageName: 'T1_Power',
      pageUuid: 'pg-t1',
      createdAt: Date.now(),
    });

    // (a) Clean block returns exact placements[].pins
    const sbClean = await sandboxSchBlock({
      target_page: 'T1_Power',
      block_id: 1,
      refs: ['Q1', 'R1'],
      work: [
        { name: 'Q1_GATE', kind: 'nets', pins: ['Q1.1', 'R1.1'] },
        { name: 'GND', kind: 'flags', pins: ['R1.2'] },
        { name: 'VBAT_PROT', kind: 'flags', pins: ['Q1.2'] },
      ],
      cached_blueprint: baseCached(
        [
          { ref: 'Q1', x: 300, y: 400, rotation: 0, value: 'AO3401A' },
          { ref: 'R1', x: 200, y: 380, rotation: 270, value: '100k' },
        ],
        [
          ['Q1', PMOS_3PIN_GEOM],
          ['R1', CAP_2PIN_GEOM],
        ],
        [{ name: 'Q1_GATE', pins: ['Q1.1', 'R1.1'] }],
      ),
      cwd: dir,
    });
    assert.equal(sbClean.ok, true);
    assert.equal(sbClean.clean, true, `Clean block should have 0 issues, got ${JSON.stringify(sbClean.issues)}`);
    const q1Pl = sbClean.placements.find((p) => p.ref === 'Q1');
    assert.ok(q1Pl && Array.isArray(q1Pl.pins) && q1Pl.pins.length === 3, 'placements[].pins must list all 3 pins of Q1');
    const gPin = q1Pl.pins.find((p) => p.number === '1');
    assert.deepEqual(gPin, { number: '1', name: 'G', x: 270, y: 400, rotation: 180 });

    // (b) Overlong U-bend detour on 2-pin local net Q1_GATE (routedLen >= 420)
    const sbDetour = await sandboxSchBlock({
      target_page: 'T1_Power',
      block_id: 2,
      refs: ['Q1', 'R1'],
      work: [
        { name: 'Q1_GATE', kind: 'nets', pins: ['Q1.1', 'R1.1'] },
        { name: 'GND', kind: 'flags', pins: ['R1.2'] },
      ],
      wire_paths: [
        {
          net: 'Q1_GATE',
          points: [
            [270, 400],
            [270, 620],
            [520, 620],
            [520, 400],
          ],
        },
      ],
      cached_blueprint: baseCached(
        [
          { ref: 'Q1', x: 300, y: 400, rotation: 0, value: 'AO3401A' },
          { ref: 'R1', x: 520, y: 380, rotation: 270, value: '100k' },
        ],
        [
          ['Q1', PMOS_3PIN_GEOM],
          ['R1', CAP_2PIN_GEOM],
        ],
        [{ name: 'Q1_GATE', pins: ['Q1.1', 'R1.1'] }],
      ),
      cwd: dir,
    });
    assert.equal(sbDetour.clean, false, 'Long U-bend detour must mark clean=false');
    assert.ok(
      sbDetour.issues.some((s) => s.includes('绕线过长') && s.includes('Q1_GATE')),
      `Expected 绕线过长 for Q1_GATE, got ${JSON.stringify(sbDetour.issues)}`,
    );

    // (c) Misaligned 3+ decoupling cap row (C2,C3 at y=470, C4 dropped 30 grids to y=440 -> Δy=30)
    const sbMisalign = await sandboxSchBlock({
      target_page: 'T1_Power',
      block_id: 3,
      refs: ['C2', 'C3', 'C4'],
      work: [
        { name: 'VDD_SYS', kind: 'flags', pins: ['C2.1', 'C3.1', 'C4.1'] },
        { name: 'GND', kind: 'flags', pins: ['C2.2', 'C3.2', 'C4.2'] },
      ],
      cached_blueprint: baseCached(
        [
          { ref: 'C2', x: 200, y: 470, rotation: 270, value: '10uF' },
          { ref: 'C3', x: 280, y: 470, rotation: 270, value: '100nF' },
          { ref: 'C4', x: 360, y: 440, rotation: 270, value: '100nF' },
        ],
        [
          ['C2', CAP_2PIN_GEOM],
          ['C3', CAP_2PIN_GEOM],
          ['C4', CAP_2PIN_GEOM],
        ],
        [],
      ),
      cwd: dir,
    });
    assert.equal(sbMisalign.clean, false, 'Misaligned decoupling cap row must mark clean=false');
    assert.ok(
      sbMisalign.issues.some((s) => s.includes('同排电容失齐') && s.includes('Δy=30')),
      `Expected 同排电容失齐 (Δy=30), got ${JSON.stringify(sbMisalign.issues)}`,
    );

    // (d) Upside-down VCC (rot=180° on downward cap pin) MUST trigger 倒置电源符,
    //     while legal 180° upward GND on a top-boundary pin produces ZERO bad_flag_orient warning!
    const sbInvertedVcc = await sandboxSchBlock({
      target_page: 'T1_Power',
      block_id: 4,
      refs: ['C9'],
      work: [
        // C9 rot=90 -> pin 1 at bottom (270° DOWN) connected to VDD_SYS -> forces rot=180° inverted VCC!
        { name: 'VDD_SYS', kind: 'flags', pins: ['C9.1'] },
        { name: 'GND', kind: 'flags', pins: ['C9.2'] },
      ],
      auto_orient_2pin: false,
      cached_blueprint: baseCached(
        [{ ref: 'C9', x: 300, y: 400, rotation: 90, value: '100nF' }],
        [['C9', CAP_2PIN_GEOM]],
        [],
      ),
      cwd: dir,
    });
    assert.equal(sbInvertedVcc.clean, false);
    assert.ok(
      sbInvertedVcc.issues.some((s) => s.includes('倒置电源符') && s.includes('VDD_SYS')),
      `Expected 倒置电源符 for inverted VDD_SYS, got ${JSON.stringify(sbInvertedVcc.issues)}`,
    );
    assert.ok(
      !sbInvertedVcc.issues.some((s) => s.includes('横躺地符')),
      `180° upward GND must NOT trigger 横躺地符: ${JSON.stringify(sbInvertedVcc.issues)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 7. edaInspectService: update_page TypeError fallback ([showTb, {}]) +
//    empty titleBlockData openDocument retry & title_block_uninitialized
// ===========================================================================

test('4 & A.1: configureSchematicPageProperties retries [showTb, {}] on TypeError and reports non-retryable title_block_uninitialized', async () => {
  // (a) TypeError fallback when passing only show_title_block: false
  const modifyCalls = [];
  const bridgeA = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-a', name: 'P1', showTitleBlock: true, titleBlockData: { Size: { value: 'A3' } } };
      }
      if (method === 'dmt_Schematic.getSchematicPageInfo') {
        return { uuid: 'pg-a', name: 'P1', showTitleBlock: false, titleBlockData: { Size: { value: 'A3' } } };
      }
      if (method === 'dmt_Schematic.modifySchematicPageTitleBlock') {
        modifyCalls.push(args);
        if (args.length === 1) {
          throw new TypeError('Cannot convert undefined or null to object');
        }
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      return true;
    },
  };
  const resA = await configureSchematicPageProperties(
    bridgeA,
    undefined,
    { show_title_block: false },
    { skipPageSwitch: true },
  );
  assert.equal(resA.ok, true, `Expected fallback [false, {}] to succeed, got ${JSON.stringify(resA)}`);
  assert.equal(modifyCalls.length, 2);
  assert.deepEqual(modifyCalls[0], [false]);
  assert.deepEqual(modifyCalls[1], [false, {}]);

  // (b) Empty titleBlockData: {} tries openDocument once, then returns title_block_uninitialized + retryable:false
  let openedDoc = false;
  const bridgeB = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo' || method === 'dmt_Schematic.getSchematicPageInfo') {
        return { uuid: 'pg-empty', name: 'T1_Power', showTitleBlock: true, titleBlockData: {} };
      }
      if (method === 'dmt_EditorControl.openDocument') {
        openedDoc = args[0] === 'pg-empty';
        return 'tab-1';
      }
      if (method === 'dmt_EditorControl.waitForDocumentReady') return true;
      if (method === 'dmt_Schematic.modifySchematicPageTitleBlock') {
        throw new Error('错误：当前图页的明细表定义尚未就绪，无法校验明细项');
      }
      return true;
    },
  };
  const resB = await configureSchematicPageProperties(
    bridgeB,
    undefined,
    { page_size: 'A3', show_title_block: false },
    { skipPageSwitch: true },
  );
  assert.equal(openedDoc, true, 'Must attempt openDocument once when titleBlockData is {}');
  assert.equal(resB.ok, false);
  assert.equal(resB.title_block_uninitialized, true);
  assert.equal(resB.retryable, false);
  assert.match(resB.error ?? '', /请勿循环重试 update_page/);
});

// ===========================================================================
// 8. A.2 & A.3: tidySchematic dry_run refuses false A3 promise when
//    titleBlockData is {}, and preview_only warns early with title_block_ready
// ===========================================================================

test('A.2 & A.3: tidySchematic blocks false dry_run A3 promise & preview_only surfaces title_block_ready=false warning', async () => {
  assert.equal(isTitleBlockDataReady({ titleBlockData: {} }), false);
  assert.equal(isTitleBlockDataReady({ titleBlockData: { Size: { value: 'A4' } } }), true);
  assert.equal(isTitleBlockDataReady({ name: 'MockNoTbField' }), true);

  // Build 4 oversized components that overflow A4 (1165x825)
  const bigComps = [1, 2, 3, 4].map((i) => ({
    primitiveId: `pU${i}`,
    componentType: 'part',
    designator: `U${i}`,
    x: 200 + (i - 1) * 450,
    y: 450,
    rotation: 0,
  }));
  const tidyBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-a4', name: 'P1', showTitleBlock: true, titleBlockData: {} }];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-a4', name: 'P1', showTitleBlock: true, titleBlockData: {} };
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg-a4' };
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'sheet1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
          ...bigComps,
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const c = bigComps.find((x) => x.primitiveId === args[0]);
        if (!c) return [];
        // Wide 400x340 symbol so 4 clusters overflow A4 cleanly
        return [
          { pinNumber: '1', pinName: 'A', x: c.x - 200, y: c.y + 170, rotation: 180 },
          { pinNumber: '2', pinName: 'B', x: c.x + 200, y: c.y - 170, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      return true;
    },
  };

  const dryRes = await tidySchematic(tidyBridge, {
    target_page: 'P1',
    operations: ['reflow_modules'],
    dry_run: true,
    auto_enlarge_sheet: true,
    use_draft_judge: false,
  });
  assert.equal(dryRes.ok, false);
  assert.equal(dryRes.sheet_overflow, true);
  assert.equal(dryRes.auto_enlarge_available, false);
  assert.ok(dryRes.auto_enlarge_blocked_reason, 'Must explain why auto-enlarge is unavailable');
  assert.ok(!dryRes.notes.some((n) => n.includes('执行时将自动把图幅升级为')), 'dry_run must NOT promise A3 upgrade when titleBlockData is {}');
  assert.match(dryRes.error ?? '', /explicit_moves/);

  // A.3: preview_only reports title_block_ready=false + page_state_warning
  clearSymbolGeometryCache();
  const prevBridge = {
    async callEda(method) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-a4', name: 'P1', showTitleBlock: true, titleBlockData: {} }];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-a4', name: 'P1', showTitleBlock: true, titleBlockData: {} };
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg-a4' };
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [{ primitiveId: 'sheet1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } }];
      }
      if (method === 'lib_Device.getByLcscIds') {
        return [{ uuid: 'dev-r1', libraryUuid: 'lib-sys', name: '10k', supplierId: 'C25804', symbol: { uuid: 'sym-r1', libraryUuid: 'lib-sys' } }];
      }
      if (method === 'lib_Symbol.getGeometry') return CAP_2PIN_GEOM;
      return [];
    },
  };
  const prevRes = await placeSchematicComponents(prevBridge, {
    target_page: 'P1',
    preview_only: true,
    use_draft_prior: false,
    components: [{ ref: 'R1', lcsc: 'C25804' }],
  });
  assert.equal(prevRes.ok, true);
  assert.equal(prevRes.title_block_ready, false);
  assert.match(prevRes.page_state_warning ?? '', /update_page 不可用/);
  assert.match(prevRes.page_state_warning ?? '', /title_block_bbox/);

  const slimPrev = schSlimMod.slimSchPlaceResult(prevRes, schSlimMod.createSchSlimState(), { cwd: '' });
  assert.equal(slimPrev.title_block_ready, false);
  assert.match(String(slimPrev.page_state_warning ?? ''), /update_page 不可用/);
});

// ===========================================================================
// 9. B.1, B.2, B.3: summary lists rects + header text IDs, region_box replace
//    deletes old frame+headers, tidy explicit_moves translates rects + moved_rects
// ===========================================================================

test('B.1/B.2/B.3: summary enumerates rects, region_box(replace=true) cleans old frames, explicit_moves shifts rects', async () => {
  const deletedRectCalls = [];
  const deletedTextCalls = [];
  const modifiedRectCalls = [];
  const modifiedTextCalls = [];
  let seq = 1;

  const rects = [
    { primitiveId: 'rect_old', topLeftX: 100, topLeftY: 600, width: 300, height: 200 },
  ];
  const texts = [
    { primitiveId: 'txt_title', x: 110, y: 630, content: '电源输入与滤波' },
    { primitiveId: 'txt_desc', x: 110, y: 612, content: 'VBAT_RAW -> RT9078' },
  ];
  const comps = [
    { primitiveId: 'pU1', componentType: 'part', designator: 'U1', x: 250, y: 500, rotation: 0 },
  ];
  const pins = [
    { pinNumber: '1', pinName: 'VIN', x: 210, y: 520, rotation: 180 },
    { pinNumber: '2', pinName: 'GND', x: 210, y: 500, rotation: 180 },
    { pinNumber: '5', pinName: 'VOUT', x: 290, y: 520, rotation: 0 },
  ];

  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg1', name: 'P1', titleBlockData: { Size: { value: 'A3' } } }];
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg1', name: 'P1', titleBlockData: { Size: { value: 'A3' } } };
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg1' };
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pins;
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveRectangle.getAll') return rects;
      if (method === 'sch_PrimitiveText.getAll') return texts;
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_PrimitiveRectangle.delete') { deletedRectCalls.push(args[0]); return true; }
      if (method === 'sch_PrimitiveText.delete') { deletedTextCalls.push(args[0]); return true; }
      if (method === 'sch_PrimitiveRectangle.create') return { primitiveId: `rect_new_${seq++}` };
      if (method === 'sch_PrimitiveText.create') return { primitiveId: `txt_new_${seq++}` };
      if (method === 'sch_PrimitiveComponent.modify') return true;
      if (method === 'sch_PrimitiveRectangle.modify') { modifiedRectCalls.push(args); return true; }
      if (method === 'sch_PrimitiveText.modify') { modifiedTextCalls.push(args); return true; }
      return true;
    },
  };

  // B.1: getSchematicPageSummary returns counts.rects + rects[] with paired title/description IDs
  const summary = await getSchematicPageSummary(bridge, { target_page: 'P1', include_coords: true });
  assert.equal(summary.ok, true);
  assert.equal(summary.counts.rects, 1);
  assert.equal(summary.rects.length, 1);
  assert.equal(summary.rects[0].primitiveId, 'rect_old');
  assert.equal(summary.rects[0].title_text_id, 'txt_title');
  assert.equal(summary.rects[0].description_text_id, 'txt_desc');
  assert.equal(summary.rects[0].title, '电源输入与滤波');
  const slimSum = schSlimMod.slimSchematicSummaryResult(summary, schSlimMod.createSchSlimState(), { cwd: '', includeCoords: true });
  assert.equal(slimSum.rects?.length, 1);
  assert.equal(slimSum.rects[0].primitiveId, 'rect_old');

  // B.3: tidySchematic explicit_moves translates rectIds + frameHeaderTextIds and counts stats.moved_rects
  const tidyRes = await tidySchematic(bridge, {
    target_page: 'P1',
    operations: ['home_to_sheet'],
    explicit_moves: [{ cluster_id: 'cluster_1_U1', dx: 40, dy: -20 }],
    verify_netlist: false,
    use_draft_judge: false,
  });
  assert.equal(tidyRes.ok, true);
  assert.equal(tidyRes.stats.moved_rects, 1);
  assert.equal(modifiedRectCalls.length, 1);
  assert.deepEqual(modifiedRectCalls[0][1], { topLeftX: 140, topLeftY: 580, width: 300, height: 200 });
  assert.ok(modifiedTextCalls.some((c) => c[0] === 'txt_title' && c[1].x === 150 && c[1].y === 610));
  assert.ok(modifiedTextCalls.some((c) => c[0] === 'txt_desc' && c[1].x === 150 && c[1].y === 592));

  // B.2: region_box with replace=true deletes old overlapping frame + headers first
  const rbRes = await placeSchematicComponents(bridge, {
    target_page: 'P1',
    region_box: {
      auto_fit: true,
      refs: ['U1'],
      title: '电源输入与滤波',
      description: '新版说明',
      replace: true,
    },
  });
  assert.equal(rbRes.ok, true);
  assert.deepEqual(rbRes.replaced_rect_ids, ['rect_old']);
  assert.deepEqual(new Set(rbRes.replaced_text_ids), new Set(['txt_title', 'txt_desc']));
  assert.equal(deletedRectCalls.length, 1);
  assert.equal(deletedTextCalls.length, 1);
});

// ===========================================================================
// 10. C (P1-3): discoverClusters group_by: 'physical' | 'frame' | 'proximity' | 'net'
// ===========================================================================

test('C (P1-3): discoverClusters supports frame / proximity / net grouping without shattering power cap banks', () => {
  const obstacles = [
    { ref: 'U1', primitiveId: 'pU1', x: 200, y: 500, rotation: 0, mirror: false, bodyBBox: { minX: 170, minY: 470, maxX: 230, maxY: 530 }, fullBBox: { minX: 160, minY: 470, maxX: 240, maxY: 530 }, pinCount: 5 },
    { ref: 'C2', primitiveId: 'pC2', x: 160, y: 380, rotation: 270, mirror: false, bodyBBox: { minX: 150, minY: 370, maxX: 170, maxY: 390 }, fullBBox: { minX: 150, minY: 360, maxX: 170, maxY: 400 }, pinCount: 2 },
    { ref: 'C3', primitiveId: 'pC3', x: 240, y: 380, rotation: 270, mirror: false, bodyBBox: { minX: 230, minY: 370, maxX: 250, maxY: 390 }, fullBBox: { minX: 230, minY: 360, maxX: 250, maxY: 400 }, pinCount: 2 },
    // Far separate island on a DIFFERENT rail VBAT_RAW (outside rect, dist > 350)
    { ref: 'J1', primitiveId: 'pJ1', x: 800, y: 500, rotation: 0, mirror: false, bodyBBox: { minX: 770, minY: 470, maxX: 830, maxY: 530 }, fullBBox: { minX: 760, minY: 470, maxX: 840, maxY: 530 }, pinCount: 2 },
  ];
  const pins = [
    { designator: 'U1', primitiveId: 'pU1', pinNumber: '5', pinName: 'VOUT', x: 240, y: 520, rotation: 0 },
    { designator: 'C2', primitiveId: 'pC2', pinNumber: '1', pinName: '1', x: 160, y: 400, rotation: 90 },
    { designator: 'C3', primitiveId: 'pC3', pinNumber: '1', pinName: '1', x: 240, y: 400, rotation: 90 },
    { designator: 'J1', primitiveId: 'pJ1', pinNumber: '1', pinName: '1', x: 760, y: 500, rotation: 180 },
  ];
  const flagsAndPorts = [
    { primitiveId: 'fU1', kind: 'netflag', componentName: 'VCC', net: 'VDD_SYS', x: 240, y: 520, rotation: 0, bbox: { minX: 230, minY: 510, maxX: 250, maxY: 540 } },
    { primitiveId: 'fC2', kind: 'netflag', componentName: 'VCC', net: 'VDD_SYS', x: 160, y: 400, rotation: 0, bbox: { minX: 150, minY: 390, maxX: 170, maxY: 420 } },
    { primitiveId: 'fC3', kind: 'netflag', componentName: 'VCC', net: 'VDD_SYS', x: 240, y: 400, rotation: 0, bbox: { minX: 230, minY: 390, maxX: 250, maxY: 420 } },
    { primitiveId: 'fJ1', kind: 'netflag', componentName: 'VCC', net: 'VBAT_RAW', x: 760, y: 500, rotation: 0, bbox: { minX: 750, minY: 490, maxX: 770, maxY: 520 } },
  ];
  const rectangles = [
    { primitiveId: 'rLdo', topLeftX: 120, topLeftY: 560, width: 160, height: 220, bbox: { minX: 120, minY: 340, maxX: 280, maxY: 560 } },
  ];
  const baseInput = { obstacles, pins, wires: [], flagsAndPorts, rectangles, texts: [], polygons: [] };

  const phys = discoverClusters({ ...baseInput, groupBy: 'physical' });
  assert.equal(phys.clusters.length, 4, 'physical mode keeps 4 disjoint islands');

  const framed = discoverClusters({ ...baseInput, groupBy: 'frame' });
  assert.equal(framed.clusters.length, 2, 'frame mode unifies U1+C2+C3 inside rLdo while keeping J1 separate');
  const ldoCluster = framed.clusters.find((c) => c.refs.includes('U1'));
  assert.deepEqual(ldoCluster.refs, ['C2', 'C3', 'U1']);
  assert.deepEqual(ldoCluster.rectIds, ['rLdo']);

  const prox = discoverClusters({ ...baseInput, groupBy: 'proximity' });
  assert.equal(prox.clusters.length, 2, 'proximity mode merges nearby C2+C3+U1 sharing non-GND VDD_SYS');

  const byNet = discoverClusters({ ...baseInput, groupBy: 'net' });
  assert.equal(byNet.clusters.length, 2, 'net mode merges neighboring VDD_SYS cluster and keeps VBAT_RAW separate');
});

// ===========================================================================
// 11. E & F (P2-6 & P2-7): runDrcCheck refresh + coords + stale $1Nxx +
//     schSlim formatting; editSchematicPrimitives cleanup_wires detailed IDs
// ===========================================================================

test('E & F: runDrcCheck(refresh=true) enriches coords & stale $1Nxx nets, and edit cleanup_wires returns deleted IDs/details', async () => {
  clearNetlistCache();
  let netlistFetches = 0;
  const drcBridge = {
    async callEda(method) {
      if (method === 'sch_Drc.check') {
        return [
          {
            type: 'warning',
            rule: 'SinglePinNet',
            primitives: [
              { sheet: 'pg1', name: '$1N99', primitiveId: 'w_ghost' },
              { sheet: 'pg1', name: '$1N12', primitiveId: 'pR1' },
            ],
          },
        ];
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg1', name: 'T1_Power', parentSchematicName: 'SCH' }];
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [{ primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 320, y: 440 }];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [{ primitiveId: 'w_ghost', line: [100, 200, 140, 200], net: '' }];
      }
      if (method === 'sch_Netlist.getNetlist') {
        netlistFetches++;
        return JSON.stringify({
          components: {
            R1: { props: { Designator: 'R1' }, pinInfoMap: { '1': { net: '$1N12' } } },
          },
        });
      }
      if (method === 'dmt_Schematic.getCurrentSchematicInfo') return { uuid: 's1', name: 'SCH', page: [] };
      if (method === 'dmt_Schematic.getAllSchematicsInfo') return [];
      return [];
    },
  };

  const drcRes = await runDrcCheck(drcBridge, { target_page: 'T1_Power', refresh: true });
  assert.equal(drcRes.ok, true);
  assert.equal(netlistFetches, 1, 'refresh=true must fetch live netlist to check stale $1Nxx nets');
  const items = drcRes.warnings[0].items;
  const ghost = items.find((it) => it.name === '$1N99');
  const live = items.find((it) => it.name === '$1N12');
  assert.equal(ghost.x, 120);
  assert.equal(ghost.y, 200);
  assert.equal(ghost.stale_net_suspected, true);
  assert.equal(live.x, 320);
  assert.equal(live.y, 440);
  assert.equal(live.stale_net_suspected, undefined);
  assert.ok(drcRes.stale_net_notice, 'Must attach top-level stale_net_notice');

  const { slimDrcCheckResult } = schSlimMod;
  const slimDrc = slimDrcCheckResult(drcRes);
  assert.ok(
    Array.isArray(slimDrc.warnings) && slimDrc.warnings[0].includes('@(120,200)[stale_net?]'),
    `slimDrcCheckResult must render coords + stale tag, got ${JSON.stringify(slimDrc.warnings)}`,
  );
  assert.ok(slimDrc.stale_net_notice);

  // F (P2-7): editSchematicPrimitives(modify, cleanup_wires=true) returns deleted_wire_ids, deleted_flag_ids, deleted_flags
  const editBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg1', name: 'P1' };
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 300, y: 400, rotation: 270 },
          { primitiveId: 'fGnd1', componentType: 'netflag', net: 'GND', x: 300, y: 360, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'pR1') {
          return [
            { pinNumber: '1', pinName: '1', x: 300, y: 420, rotation: 90 },
            { pinNumber: '2', pinName: '2', x: 300, y: 380, rotation: 270 },
          ];
        }
        return [{ pinNumber: '1', pinName: 'GND', x: 300, y: 360, rotation: 0 }];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [{ primitiveId: 'wOld1', line: [300, 380, 300, 360], net: 'GND' }];
      }
      if (method === 'sch_PrimitiveText.getAll') return [];
      return true;
    },
  };

  const editRes = await editSchematicPrimitives(editBridge, {
    action: 'modify',
    cleanup_wires: true,
    use_draft_judge: false,
    updates: [{ designator: 'R1', x: 360, y: 400 }],
  });
  assert.equal(editRes.ok, true);
  assert.deepEqual(editRes.deleted_wire_ids, ['wOld1']);
  assert.deepEqual(editRes.deleted_flag_ids, ['fGnd1']);
  assert.deepEqual(editRes.deleted_flags, [{ primitiveId: 'fGnd1', net: 'GND', x: 300, y: 360 }]);
});
