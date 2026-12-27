import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import {
  clearSymbolGeometryCache,
  getSymbolGeometry,
  parseEsymGeometry,
} from '../dist/tools/edaGeometry.js';
import {
  connectSchematicNets,
  editSchematicPrimitives,
  placeSchematicComponents,
  pruneDeadStubSegmentsFromPolyline,
} from '../dist/tools/edaSchematicWriteService.js';
import { commitSchBlockSandbox, sandboxSchBlock } from '../dist/tools/schBlockSandbox.js';
import { renderSchematicPage } from '../dist/tools/edaInspectService.js';
import { auditSchematic } from '../dist/tools/edaAuditTidyService.js';
import { runDraftJudgeAdvisor } from '../dist/tools/schNeuralAdvisor.js';

const loader = register({ namespace: 'sch-t5-fixes' });
after(() => loader.unregister());
const loadAsset = async (name) => {
  const m = await loader.import('../../agent-assets/extensions/eda-tools/' + name + '.ts', import.meta.url);
  return m.default ?? m;
};
const schBlocks = await loadAsset('schBlocks');
const { registerSchScript } = await loadAsset('schScriptAgent');

// ===========================================================================
// 1. P0 #1: EasyEDA Pro 3.0 Format A `.esym` + Extension Library Fallback + Sandbox Guard
// ===========================================================================

test('P0-1a: parseEsymGeometry parses EasyEDA Pro 3.0 Format A JSON arrays & getSymbolGeometry resolves extension library', async () => {
  clearSymbolGeometryCache();
  const FORMAT_A_CD4511_ESYM = [
    '["DOCTYPE","SYMBOL","1.1"]',
    '["HEAD",{"originX":0,"originY":0,"version":"2","symbolType":2}]',
    '["PART","CD4511.1",{"BBOX":[-40,-50,40,50]}]',
    '["RECT","r1",-40,-50,40,50,0,0,0,"st1",0]',
    '["PIN","p1",1,1,-50,30,10,0,null,0,0,1]',
    '["ATTR","a1","p1","NUMBER","1",0,1,-45,30,0,"st1",0]',
    '["ATTR","a2","p1","NAME","B",0,1,-35,30,0,"st1",0]',
    '["PIN","p13",1,1,50,30,10,180,null,0,0,1]',
    '["ATTR","a3","p13","NUMBER","13",0,1,45,30,0,"st1",0]',
    '["ATTR","a4","p13","NAME","a",0,1,35,30,0,"st1",0]',
    '["PIN","p16",1,1,0,60,10,270,null,0,0,1]',
    '["ATTR","a5","p16","NUMBER","16",0,1,0,55,90,"st1",0]',
    '["ATTR","a6","p16","NAME","VDD",0,1,0,45,90,"st1",0]',
    '["PIN","p8",1,1,0,-60,10,90,null,0,0,1]',
    '["ATTR","a7","p8","NUMBER","8",0,1,0,-55,90,"st1",0]',
    '["ATTR","a8","p8","NAME","VSS",0,1,0,-45,90,"st1",0]',
  ].join('\n');

  const geom = parseEsymGeometry('sym-cd4511', FORMAT_A_CD4511_ESYM);
  assert.ok(geom, 'Format A esym must parse');
  assert.equal(geom.pins.length, 4);
  const p1 = geom.pins.find((p) => p.pinNumber === '1');
  const p13 = geom.pins.find((p) => p.pinNumber === '13');
  const p16 = geom.pins.find((p) => p.pinNumber === '16');
  const p8 = geom.pins.find((p) => p.pinNumber === '8');
  assert.deepEqual({ x: p1.x, y: p1.y, rot: p1.rotation, side: p1.side }, { x: -50, y: 30, rot: 180, side: 'left' });
  assert.deepEqual({ x: p13.x, y: p13.y, rot: p13.rotation, side: p13.side }, { x: 50, y: 30, rot: 0, side: 'right' });
  assert.deepEqual({ x: p16.x, y: p16.y, rot: p16.rotation, side: p16.side }, { x: 0, y: 60, rot: 90, side: 'top' });
  assert.deepEqual({ x: p8.x, y: p8.y, rot: p8.rotation, side: p8.side }, { x: 0, y: -60, rot: 270, side: 'bottom' });

  // Extension library simulation: lib_Symbol.getGeometry returns undefined, getDocumentSource succeeds on symbolLibraryUuid
  const bridge = {
    async callEda(method, args) {
      if (method === 'lib_Symbol.getGeometry') return undefined;
      if (method === 'lib_Symbol.getDocumentSource' && args[0] === 'sym-ext-cd4511' && args[1] === 'ext-sym-lib') {
        return FORMAT_A_CD4511_ESYM;
      }
      return undefined;
    },
  };
  const resolved = await getSymbolGeometry(bridge, 'sym-ext-cd4511', 'ext-sym-lib', undefined, ['dev-lib-3']);
  assert.ok(resolved, 'Extension library symbol must resolve via getDocumentSource Format A');
  assert.equal(resolved.pins.length, 4);
});

test('P0-1b: sandboxSchBlock rejects unresolved symbols cleanly instead of forging fake 2-pin boxes', async () => {
  const cached = {
    blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
    normalizedNets: [{ name: 'SEG_A', pins: ['U13.13', 'DS1.7'] }],
    slotByRef: new Map([
      ['U13', { ref: 'U13', x: 300, y: 300, rotation: 0 }],
      ['DS1', { ref: 'DS1', x: 500, y: 300, rotation: 0 }],
    ]),
    geomByRef: new Map(), // Missing both U13 & DS1!
    specByRef: new Map(),
    deviceByRef: new Map(),
    pageName: 'T5_Display',
    pageUuid: 'pg-t5',
    createdAt: Date.now(),
  };

  const res = await sandboxSchBlock({
    target_page: 'T5_Display',
    block_id: 1,
    refs: ['U13', 'DS1'],
    work: [{ name: 'SEG_A', kind: 'nets', pins: ['U13.13', 'DS1.7'] }],
    cached_blueprint: cached,
  });

  assert.equal(res.ok, false);
  assert.deepEqual(res.unresolved_symbols, ['U13', 'DS1']);
  assert.match(res.error ?? '', /符号几何不可用/);
  assert.ok(!res.issues.some((s) => s.includes('未找到端点')), 'Must NEVER emit fake missing-pin defects');
});

// ===========================================================================
// 2. P0 #2: Explicit coordinate snap transparency (requested_xy / snapped_delta)
// ===========================================================================

test('P0-2: placeSchematicComponents reports requested_xy & snapped_delta when half-grid symbol shifts (400,300)->(405,305)', async () => {
  clearSymbolGeometryCache();
  let createdX = 0;
  let createdY = 0;
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'lib_Device.getByLcscIds') {
        return [
          {
            uuid: 'dev-u14',
            libraryUuid: 'lib-sys',
            name: 'CD4511',
            supplierId: 'C123456',
            symbol: { uuid: 'sym-halfgrid-u14', libraryUuid: 'lib-sym-ext', name: 'CD4511' },
          },
        ];
      }
      if (method === 'lib_Symbol.getGeometry') {
        return {
          bodyBBox: { minX: -35, minY: -45, maxX: 35, maxY: 45 },
          fullBBox: { minX: -45, minY: -45, maxX: 45, maxY: 45 },
          pins: [
            { pinNumber: '1', pinName: 'B', x: -45, y: 15, rotation: 180, side: 'left', length: 10 },
            { pinNumber: '2', pinName: 'C', x: -45, y: 5, rotation: 180, side: 'left', length: 10 },
            { pinNumber: '13', pinName: 'a', x: 45, y: 15, rotation: 0, side: 'right', length: 10 },
          ],
        };
      }
      if (method === 'sch_PrimitiveComponent.create') {
        createdX = args[1];
        createdY = args[2];
        return { primitiveId: 'pid-u14', x: createdX, y: createdY, rotation: 0 };
      }
      if (method === 'sch_PrimitiveComponent.modify') return true;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: 'B', x: createdX - 45, y: createdY + 15, rotation: 180 },
          { pinNumber: '2', pinName: 'C', x: createdX - 45, y: createdY + 5, rotation: 180 },
          { pinNumber: '13', pinName: 'a', x: createdX + 45, y: createdY + 15, rotation: 0 },
        ];
      }
      return undefined;
    },
  };

  const res = await placeSchematicComponents(bridge, {
    components: [{ ref: 'U14', lcsc: 'C123456', x: 400, y: 300, rotation: 0 }],
    use_draft_prior: false,
  });

  assert.equal(res.ok, true);
  assert.equal(res.placed.length, 1);
  assert.equal(res.placed[0].x, 405);
  assert.equal(res.placed[0].y, 305);
  assert.deepEqual(res.placed[0].requested_xy, [400, 300]);
  assert.deepEqual(res.placed[0].snapped_delta, [5, 5]);
  assert.match(res.placed[0].snap_reason ?? '', /400,300.*405,305/);
});

// ===========================================================================
// 3. P0 #3: Modify NetPort cleanup + Delete collinear merged-wire stub pruning
// ===========================================================================

test('P0-3a: pruneDeadStubSegmentsFromPolyline splits single merged collinear wire at interior surviving anchor', () => {
  // EasyEDA merged `[Pin1(100,200) -> Pin2(160,200)]` + `[Pin2(160,200) -> DeletedFlag(200,200)]` into 1 segment!
  const merged = [[{ x: 100, y: 200 }, { x: 200, y: 200 }]];
  const deadTips = [{ x: 200, y: 200 }];
  const surviving = [{ x: 100, y: 200 }, { x: 160, y: 200 }];

  const { kept, prunedCount } = pruneDeadStubSegmentsFromPolyline(merged, deadTips, surviving);
  assert.equal(prunedCount, 1);
  assert.equal(kept.length, 1);
  assert.deepEqual(kept[0], [{ x: 100, y: 200 }, { x: 160, y: 200 }]);
});

test('P0-3b: editSchematicPrimitives(modify) cleans up NetPorts attached to moved IC & delete cascades exclusive wires', async () => {
  const deletedCompIds = [];
  const deletedWireIds = [];
  const modifiedWires = [];
  const comps = [
    { primitiveId: 'pid-u13', designator: 'U13', componentType: 'part', x: 400, y: 300, rotation: 0 },
    { primitiveId: 'pid-r1', designator: 'R1', componentType: 'part', x: 600, y: 300, rotation: 0 },
    // NetPort whose origin is at (320,320) while its electrical pin touches wire end at (330,320)
    { primitiveId: 'pid-port1', net: 'HOUR_T_Q0', componentType: 'NetPort', x: 320, y: 320, rotation: 0 },
    // Already-detached orphan NetPort sitting 40 units from moved U13 pin (360,310)
    { primitiveId: 'pid-port2', net: 'HOUR_T_Q1', componentType: 'netport', x: 330, y: 310, rotation: 0 },
    // Unrelated port attached to unmoved R1
    { primitiveId: 'pid-port-keep', net: 'OTHER_NET', componentType: 'netport', x: 650, y: 300, rotation: 0 },
  ];
  const wires = [
    { primitiveId: 'w-port1', net: 'HOUR_T_Q0', line: [360, 320, 330, 320] },
    { primitiveId: 'w-keep', net: 'OTHER_NET', line: [620, 300, 650, 300] },
  ];
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveWire.getAll') return wires;
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const pid = args[0];
        if (pid === 'pid-u13') return [{ pinNumber: '7', x: 360, y: 320, rotation: 180 }, { pinNumber: '1', x: 360, y: 310, rotation: 180 }];
        if (pid === 'pid-r1') return [{ pinNumber: '2', x: 620, y: 300, rotation: 0 }];
        if (pid === 'pid-port1') return [{ pinNumber: '1', x: 330, y: 320, rotation: 0 }];
        if (pid === 'pid-port2') return [{ pinNumber: '1', x: 330, y: 310, rotation: 0 }];
        if (pid === 'pid-port-keep') return [{ pinNumber: '1', x: 650, y: 300, rotation: 180 }];
        return [];
      }
      if (method === 'sch_PrimitiveWire.delete') {
        deletedWireIds.push(...args[0]);
        return true;
      }
      if (method === 'sch_PrimitiveWire.modify') {
        modifiedWires.push(args);
        return true;
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        deletedCompIds.push(...args[0]);
        return true;
      }
      if (method === 'sch_PrimitiveComponent.modify') return true;
      return undefined;
    },
  };

  const modRes = await editSchematicPrimitives(bridge, {
    action: 'modify',
    updates: [{ designator: 'U13', x: 450, y: 300 }],
    use_draft_judge: false,
  });

  assert.equal(modRes.ok, true);
  assert.ok(deletedCompIds.includes('pid-port1'), 'Attached NetPort must be cleaned on modify');
  assert.ok(deletedCompIds.includes('pid-port2'), 'Nearby orphan NetPort must be cleaned on modify');
  assert.ok(!deletedCompIds.includes('pid-port-keep'), 'Unrelated NetPort on unmoved R1 must survive');
  assert.equal(modRes.cleaned_stale_ports, 2);

  // Now test delete(designators=['R1']) cascades exclusive wire + exclusive port!
  deletedCompIds.length = 0;
  deletedWireIds.length = 0;
  const delRes = await editSchematicPrimitives(bridge, {
    action: 'delete',
    designators: ['R1'],
  });
  assert.equal(delRes.ok, true);
  assert.ok(deletedWireIds.includes('w-keep'), 'Exclusive wire attached to deleted R1 must cascade-delete');
  assert.ok(deletedCompIds.includes('pid-port-keep'), 'Orphaned exclusive NetPort attached to deleted R1 must cascade-delete');
});

// ===========================================================================
// 4. P1 #4 & #7: Flag `at` + forced `orientation`, upright U13 3/4 bus, label collision omission
// ===========================================================================

test('P1-4 & P1-7: flags honor `at` + forced `orientation`, U13 3/4 rises upright, and overlapping wire labels omit cleanly', async () => {
  const createdFlags = [];
  const createdWires = [];
  let seq = 1;
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'pid-u13', designator: 'U13', componentType: 'part', x: 400, y: 400, rotation: 0 },
          { primitiveId: 'pid-ds1', designator: 'DS1', componentType: 'part', x: 640, y: 400, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'pid-u13') {
          return [
            { pinNumber: '1', pinName: 'B', x: 350, y: 430, rotation: 180 },
            { pinNumber: '2', pinName: 'C', x: 350, y: 420, rotation: 180 },
            { pinNumber: '3', pinName: 'LT#', x: 350, y: 410, rotation: 180 },
            { pinNumber: '4', pinName: 'BI#', x: 350, y: 400, rotation: 180 },
            { pinNumber: '13', pinName: 'a', x: 450, y: 420, rotation: 0 },
            { pinNumber: '12', pinName: 'b', x: 450, y: 415, rotation: 0 },
          ];
        }
        if (args[0] === 'pid-ds1') {
          return [
            { pinNumber: '7', pinName: 'A', x: 590, y: 420, rotation: 180 },
            { pinNumber: '6', pinName: 'B', x: 590, y: 415, rotation: 180 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.create') {
        const id = `w_${seq++}`;
        createdWires.push({ id, line: args[0], net: args[1] });
        return { primitiveId: id };
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const id = `f_${seq++}`;
        const storedRot = (360 - args[4]) % 360;
        createdFlags.push({ id, ident: args[0], net: args[1], x: args[2], y: args[3], rotation: storedRot });
        return { primitiveId: id, rotation: storedRot };
      }
      return undefined;
    },
  };

  const res = await connectSchematicNets(bridge, {
    flags: [
      // U13 pins 3 & 4 (with pins 1 & 2 sitting right above them on left side) -> must rise upright rot=0° (NOT sideways rot=90°!)
      { pins: ['U13.3', 'U13.4'], net: 'VDD_5V' },
      // Explicit coordinate anchor + forced orientation="down" on GND and "up" on VDD_5V
      { at: '300,250', net: 'GND', orientation: 'down' },
      { at: '300,520', net: 'VDD_5V', orientation: 'up' },
    ],
    wires: [
      // Two super-close horizontal wires explicitly opted into show_label:true (y=420 and y=415, only 5 units apart!) -> second label overlaps first!
      { from: 'U13.13', to: 'DS1.7', net: 'I2C_SCL', show_label: true },
      { from: 'U13.12', to: 'DS1.6', net: 'I2C_SDA', show_label: true },
    ],
    use_draft_judge: false,
  });

  assert.equal(res.ok, true);
  const u13Vdd = createdFlags.find((f) => f.net === 'VDD_5V' && f.x !== 300);
  assert.ok(u13Vdd, 'U13.3/4 VDD_5V flag must be created');
  assert.equal(u13Vdd.rotation, 0, `U13.3/4 VDD_5V must stand upright (rot=0°), got rot=${u13Vdd.rotation}°`);
  assert.ok(u13Vdd.y > 430, `U13.3/4 VDD_5V must rise above pin 1 (y=430), got y=${u13Vdd.y}`);

  const atGnd = createdFlags.find((f) => f.x === 300 && f.y === 250);
  const atVdd = createdFlags.find((f) => f.x === 300 && f.y === 520);
  assert.ok(atGnd && atGnd.rotation === 0, 'at="300,250" GND orientation="down" must land at (300,250) rot=0°');
  assert.ok(atVdd && atVdd.rotation === 0, 'at="300,520" VDD_5V orientation="up" must land at (300,520) rot=0°');

  // Overlap guard: I2C_SCL printed, colliding I2C_SDA omitted and explicitly reported!
  const printedBusLabels = createdWires.map((w) => w.net).filter(Boolean);
  assert.deepEqual(printedBusLabels, ['I2C_SCL']);
  assert.ok(
    Array.isArray(res.omitted_wire_labels) && res.omitted_wire_labels.some((o) => o.net === 'I2C_SDA'),
    'Colliding I2C_SDA wire label must be reported in omitted_wire_labels',
  );
});

// ===========================================================================
// 5. P1 #5 & #6: Channel block integrity (10 parts in 1 block) + cosmetic edit & auto-verify submit
// ===========================================================================

test('P1-5 & P1-6: 10-part display channel stays in 1 batch; cosmetic edit stays verify & final-recheck auto-verifies on submit', async () => {
  // 10-part channel: U13 + DS1 + R11..R17 + C21 -> schBlocks.schedule accepts up to 14 parts in 1 batch!
  const refs = ['U13', 'DS1', 'R11', 'R12', 'R13', 'R14', 'R15', 'R16', 'R17', 'C21'];
  const parts = refs.map((ref) => ({ ref, lcsc: 'C1000' }));
  const nets = [
    { name: 'VDD_5V', pins: ['U13.16', 'C21.1'] },
    { name: 'GND', pins: ['U13.8', 'DS1.3', 'C21.2'] },
    ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].flatMap((seg, i) => [
      { name: `SEG_${seg}_OUT`, pins: [`U13.${13 - i}`, `R${11 + i}.1`] },
      { name: `SEG_${seg}_MID`, pins: [`R${11 + i}.2`, `DS1.${i + 1}`] },
    ]),
  ];
  const previewRes = {
    ok: true,
    preview_only: true,
    draft_plan: {
      micro_blocks: [{ micro_block_id: 1, logical_block_id: 1, refs }],
      wiring_guide: { power_flags: [{ net: 'VDD_5V' }, { net: 'GND' }], net_ports: [] },
    },
  };
  const q = schBlocks.schedule(previewRes, parts, nets);
  assert.ok(q, '10-part cohesive display channel must schedule cleanly');
  assert.equal(q.plan.batches.length, 1, 'All 10 channel parts must land in ONE batch');
  assert.deepEqual(q.plan.batches[0].deferred, [], 'Zero segments may be deferred to another block');

  // Test schScriptAgent cosmetic mutation & beforeSubmit auto-verify
  const dir = mkdtempSync(path.join(tmpdir(), 'sch-t5-'));
  mkdirSync(path.join(dir, '.eda-agent', 'modules', 'T5'), { recursive: true });
  writeFileSync(
    path.join(dir, '.eda-agent', 'modules', 'T5', 'circuit.yaml'),
    [
      'task_id: T5',
      'components:',
      '  - { ref: U1, lcsc: C1 }',
      '  - { ref: R1, lcsc: C2 }',
      'nets:',
      '  SIG: [U1.1, R1.1]',
      '  GND: [U1.2, R1.2]',
    ].join('\n'),
  );
  const handlers = new Map();
  const pi = {
    appendEntry() {},
    on(name, fn) { handlers.set(name, fn); },
  };
  const liveClean = () => ({
    ok: true,
    netlist_source: 'schematic',
    physical: { name: 'P1', uuid: 'pg-u', refs: ['U1', 'R1'], groups: { 'U1.1': 1, 'R1.1': 1, 'U1.2': 2, 'R1.2': 3 } },
    components: [
      { designator: 'U1', page: 'P1', pins: [{ pin: '1', net: 'SIG' }, { pin: '2', net: 'GND' }] },
      { designator: 'R1', page: 'P1', pins: [{ pin: '1', net: 'SIG' }, { pin: '2', net: 'GND' }] },
    ],
  });
  const post = async (url) => {
    if (url === '/api/eda/sch/place') {
      return {
        ok: true,
        preview_only: true,
        placed: [{ ref: 'U1' }, { ref: 'R1' }],
        draft_plan: {
          micro_blocks: [{ logical_block_id: 1, refs: ['U1', 'R1'] }],
          wiring_guide: { power_flags: [{ net: 'GND' }], net_ports: [] },
        },
      };
    }
    if (url === '/api/eda/sch/connect') return { ok: true, created: { wires: 1, flags: 2 } };
    if (url === '/api/eda/inspect/netlist') return liveClean();
    return { ok: true };
  };

  const api = registerSchScript(pi, post, 'P1', 'pg-u', 'T5');
  const ctx = { cwd: dir, page: 'P1' };
  await api.place({ preview_only: true }, ctx);
  await api.place({ block_action: 'place', block_id: 1 }, ctx);
  const conn = await api.connect({ wires: [{ from: 'U1.1', to: 'R1.1', net: 'SIG' }], flags: [{ pins: ['U1.2', 'R1.2'], net: 'GND' }] }, ctx);
  assert.equal(conn.block.phase, 'verify');

  // Cosmetic delete of a region_box rectangle MUST keep phase='verify' without invalidating!
  const cosmetic = await api.mutate('/api/eda/sch/edit', { action: 'delete', rect_ids: ['rect-1'] }, 5000, ctx);
  assert.equal(cosmetic.block.phase, 'verify', 'Deleting only rect_ids must NOT regress phase to review');

  // Real post-completion wire edit puts queue in recheck (phase='review', no open electrical_issues)
  const realEdit = await api.mutate('/api/eda/sch/edit', { action: 'modify', wire_updates: [{ wire_id: 'w1', net: '' }] }, 5000, ctx);
  assert.equal(realEdit.block.phase, 'review');

  // beforeSubmit auto-verifies live clean netlist and lets submit_artifact pass directly without redundant `reviewed`!
  const blocked = await api.beforeSubmit(ctx);
  assert.equal(blocked, undefined, 'Clean post-edit final recheck must auto-verify and allow submit_artifact');
});

// ===========================================================================
// 6. P2 #8 & #9: region_box auto_fit + exclude_refs, Draft-Judge denoising, render refs[]
// ===========================================================================

test('P2-8: region_box auto_fit encloses owned wires & excludes neighboring exclude_refs', async () => {
  let createdRect = null;
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'p-u13', designator: 'U13', componentType: 'part', x: 300, y: 400, rotation: 0 },
          { primitiveId: 'p-colon', designator: 'D_COLON', componentType: 'part', x: 430, y: 400, rotation: 0 },
          // Foreign flag attached to D_COLON (must NOT be absorbed into U13's box!)
          { primitiveId: 'f-colon', net: 'GND', componentType: 'netflag', x: 430, y: 360, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [
          // Owned wire extending above U13 to y=470
          { primitiveId: 'w-u13', net: 'SEG_A', line: [300, 420, 300, 470] },
          // Foreign wire on D_COLON
          { primitiveId: 'w-col', net: 'GND', line: [430, 380, 430, 360] },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'p-u13') return [{ pinNumber: '1', x: 300, y: 420, rotation: 90 }, { pinNumber: '2', x: 300, y: 380, rotation: 270 }];
        if (args[0] === 'p-colon') return [{ pinNumber: '1', x: 430, y: 420, rotation: 90 }, { pinNumber: '2', x: 430, y: 380, rotation: 270 }];
        return [];
      }
      if (method === 'sch_PrimitiveRectangle.create') {
        createdRect = { x: args[0], y: args[1], w: args[2], h: args[3] };
        return { primitiveId: 'rect-new' };
      }
      if (method === 'sch_PrimitiveText.create') return { primitiveId: 'txt-new' };
      return undefined;
    },
  };

  const res = await placeSchematicComponents(bridge, {
    region_box: {
      auto_fit: true,
      refs: ['U13'],
      exclude_refs: ['D_COLON'],
      margin: 50,
      title: '小时十位显示',
      description: 'CD4511 译码 + 共阴数码管',
    },
  });

  assert.equal(res.ok, true);
  assert.ok(createdRect, 'region_box rectangle must be created');
  // Must enclose owned wire top (y=470 -> ry >= 480)
  assert.ok(createdRect.y >= 480, `Box top ry=${createdRect.y} must enclose owned wire up to y=470`);
  // Must NOT encroach over excluded D_COLON (whose fullBBox minX ~ 422)
  assert.ok(
    createdRect.x + createdRect.w <= 420,
    `Box right edge ${createdRect.x + createdRect.w} must stay clear of excluded D_COLON (x=430)`,
  );
});

test('P2-9a: runDraftJudgeAdvisor with minDefectProb suppresses <0.15 false power_gnd_inverted noise', async () => {
  const fakeRegistry = {
    getManifestEntry: () => ({ version: 'v4-test' }),
    async inferModel() {
      // Logits: all modes ~ -3.2 (sigmoid ~ 0.039), with power_gnd_inverted slightly highest at 0.047!
      return {
        ok: true,
        providerUsed: 'cpu',
        latencyMs: 1,
        outputs: {
          readability_score: { data: new Float32Array([0.8]) },
          node_defect_logits: {
            data: new Float32Array([
              -3.0, -3.5, -3.5, -3.5, -3.5, -3.5,
              -3.1, -3.6, -3.6, -3.6, -3.6, -3.6,
            ]),
          },
        },
      };
    },
  };

  const cleanPage = {
    components: [
      {
        ref: 'C1',
        x: 300,
        y: 300,
        bodyBBox: { minX: 290, minY: 280, maxX: 310, maxY: 320 },
        fullBBox: { minX: 290, minY: 270, maxX: 310, maxY: 330 },
        pins: [
          { designator: 'C1', pinNumber: '1', x: 300, y: 330, rotation: 90, netName: 'VDD_5V' },
          { designator: 'C1', pinNumber: '2', x: 300, y: 270, rotation: 270, netName: 'GND' },
        ],
      },
      {
        ref: 'R1',
        x: 400,
        y: 300,
        bodyBBox: { minX: 380, minY: 290, maxX: 420, maxY: 310 },
        fullBBox: { minX: 370, minY: 290, maxX: 430, maxY: 310 },
        pins: [
          { designator: 'R1', pinNumber: '1', x: 370, y: 300, rotation: 180, netName: 'SIG' },
          { designator: 'R1', pinNumber: '2', x: 430, y: 300, rotation: 0, netName: 'GND' },
        ],
      },
    ],
    wires: [],
    flagsAndPorts: [{ kind: 'netflag', net: 'GND', x: 300, y: 250, rotation: 0 }],
  };

  const filtered = await runDraftJudgeAdvisor(cleanPage, { topK: 5, minDefectProb: 0.12, registry: fakeRegistry });
  assert.ok(filtered);
  assert.deepEqual(filtered.top_k_worst, [], 'Clean board with <0.05 probabilities must emit empty top_k_worst');

  // Unfiltered mode still attaches objective evidence explaining why power_gnd_inverted was low-confidence
  const raw = await runDraftJudgeAdvisor(cleanPage, { topK: 5, registry: fakeRegistry });
  assert.ok(raw && raw.top_k_worst.length === 2);
  assert.ok(raw.top_k_worst[0].evidence, 'power_gnd_inverted item must carry objective geometric evidence');
});

test('P2-9b: renderSchematicPage accepts refs[] group auto-crop covering distant members in one shot', async (t) => {
  let renderedRegion = null;
  const tmpOut = mkdtempSync(path.join(tmpdir(), 'sch-render-'));
  t.after(() => rmSync(tmpOut, { recursive: true, force: true }));
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg-1', tabId: 'tab-1' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1', parentSchematicName: 'Sch1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1', parentSchematicName: 'Sch1' }];
      if (method === 'dmt_Project.getCurrentProjectInfo') return { uuid: 'proj-1' };
      if (method === 'dmt_Schematic.getAllSchematicsInfo') return [{ name: 'Sch1', page: [{ uuid: 'pg-1' }] }];
      if (method === 'sch_Document.getElementsInRegion') {
        return {
          ok: true,
          value: [
            { type: 'Component', designator: 'U13', primitiveId: 'p-u13', x: 200, y: 400, bbox: { minX: 160, minY: 340, maxX: 240, maxY: 460 } },
            // Deliberately > 950 units away to verify explicit `refs[]` does NOT truncate group members!
            { type: 'Component', designator: 'DS1', primitiveId: 'p-ds1', x: 1300, y: 400, bbox: { minX: 1260, minY: 360, maxX: 1340, maxY: 440 } },
          ],
        };
      }
      if (method === 'sch_SourcePin.getGeometry') return { ok: true, value: { pins: [] } };
      if (method === 'sch_Document.renderRegion') {
        renderedRegion = args[0].region;
        return {
          ok: true,
          value: {
            __edaBlob: true,
            mimeType: 'image/png',
            base64:
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          },
        };
      }
      return undefined;
    },
  };

  const res = await renderSchematicPage(bridge, {
    page: 'P1',
    refs: ['U13', 'DS1'],
    margin: 120,
    cwd: tmpOut,
  });

  assert.equal(res.ok, true);
  assert.ok(renderedRegion, 'renderRegion must be invoked with auto-cropped group region');
  assert.ok(renderedRegion.minX <= 160 - 100 && renderedRegion.maxX >= 1340 + 100, `Expected full U13..DS1 span, got ${JSON.stringify(renderedRegion)}`);
});

// ===========================================================================
// 7. SCH regressions: 10x duplicate VBAT_PROT label, parallel cap U-arch, commit missing-part guard
// ===========================================================================

test('SCH-REG-1: explicit show_label:false & per-island dedup prevent 10x duplicate VBAT_PROT wire labels', async () => {
  const createdWires = [];
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveWire.create') {
        createdWires.push({ line: args[0], net: args[1] });
        return { primitiveId: `w-${createdWires.length}` };
      }
      return undefined;
    },
  };

  // Case A: 5 connected VBAT_PROT segments WITHOUT show_label -> 0 net labels stamped (global default-off)!
  const resHidden = await connectSchematicNets(bridge, {
    wires: [
      { from: '370,710', to: '470,710', net: 'VBAT_PROT' },
      { from: '470,710', to: '540,710', net: 'VBAT_PROT' },
      { from: '540,710', to: '610,710', net: 'VBAT_PROT' },
      { from: '510,750', to: '510,710', net: 'VBAT_PROT' },
      { from: '610,710', to: '610,690', net: 'VBAT_PROT' },
    ],
  });
  assert.equal(resHidden.ok, true);
  assert.equal(createdWires.length, 5);
  assert.equal(
    createdWires.filter((w) => Boolean(w.net)).length,
    0,
    `default wires must suppress ALL net labels even for multi-segment bare coords, got ${JSON.stringify(createdWires)}`,
  );

  // Case B: Same connected VBAT_PROT segments WITH explicit show_label:true -> AT MOST 1 horizontal label (never 5x, never vertical!)
  createdWires.length = 0;
  const resDedup = await connectSchematicNets(bridge, {
    wires: [
      { from: '510,750', to: '510,710', net: 'VBAT_PROT', show_label: true }, // vertical stub first!
      { from: '370,710', to: '470,710', net: 'VBAT_PROT', show_label: true },
      { from: '470,710', to: '540,710', net: 'VBAT_PROT', show_label: true },
      { from: '540,710', to: '610,710', net: 'VBAT_PROT', show_label: true },
      { from: '610,710', to: '610,690', net: 'VBAT_PROT', show_label: true },
    ],
  });
  assert.equal(resDedup.ok, true);
  const labeled = createdWires.filter((w) => Boolean(w.net));
  assert.equal(labeled.length, 1, `connected VBAT_PROT island must stamp AT MOST 1 label, got ${JSON.stringify(labeled)}`);
  assert.equal(labeled[0].line[1], labeled[0].line[3], `single label must sit on a HORIZONTAL trunk, got ${JSON.stringify(labeled[0])}`);
});

test('SCH-REG-2: default nets[] between parallel vertical shunt caps C8.1->C9.1 runs straight horizontally without upward U-arch', async () => {
  const createdWires = [];
  const parts = [
    { primitiveId: 'p-u1', designator: 'U1', componentType: 'part', x: 1005, y: 700, rotation: 0 },
    { primitiveId: 'p-c8', designator: 'C8', componentType: 'part', x: 1120, y: 685, rotation: 270 },
    { primitiveId: 'p-c9', designator: 'C9', componentType: 'part', x: 1190, y: 685, rotation: 270 },
    { primitiveId: 'p-tp2', designator: 'TP2', componentType: 'part', x: 1380, y: 705, rotation: 0 },
  ];
  const pinMap = {
    'p-u1': [
      { pinNumber: '1', x: 960, y: 710, rotation: 180 },
      { pinNumber: '2', x: 960, y: 700, rotation: 180 },
      { pinNumber: '3', x: 960, y: 690, rotation: 180 },
      { pinNumber: '4', x: 1050, y: 695, rotation: 0 },
      { pinNumber: '5', x: 1050, y: 705, rotation: 0 },
    ],
    'p-c8': [
      { pinNumber: '1', x: 1120, y: 705, rotation: 90 },
      { pinNumber: '2', x: 1120, y: 665, rotation: 270 },
    ],
    'p-c9': [
      { pinNumber: '1', x: 1190, y: 705, rotation: 90 },
      { pinNumber: '2', x: 1190, y: 665, rotation: 270 },
    ],
    'p-tp2': [{ pinNumber: '1', x: 1360, y: 705, rotation: 180 }],
  };
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-1', name: 'P1' }];
      if (method === 'sch_PrimitiveComponent.getAll') return parts;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinMap[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveWire.create') {
        createdWires.push(args[0]);
        return { primitiveId: `w-${createdWires.length}` };
      }
      return undefined;
    },
  };

  const res = await connectSchematicNets(bridge, {
    nets: [{ net: 'VDD_SYS', pins: ['U1.5', 'C8.1', 'C9.1', 'TP2.1'], show_label: false }],
  });
  assert.equal(res.ok, true);
  assert.ok(createdWires.length >= 3, `expected >=3 straight segments, got ${JSON.stringify(createdWires)}`);
  // Every single Y coordinate across U1.5 -> C8.1 -> C9.1 -> TP2.1 must stay strictly at y=705 (ZERO upward U-arch to y=720!)
  for (const line of createdWires) {
    for (let i = 1; i < line.length; i += 2) {
      assert.equal(line[i], 705, `unexpected U-arch detour off y=705 in wire ${JSON.stringify(line)}`);
    }
  }
});

test('SCH-REG-3: commitSchBlockSandbox forwards eda_device_uuid alongside lcsc and refuses ok:true when any component fails to place', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sch-commit-guard-'));
  try {
    const symEsym = [
      '["PIN","p1",1,1,-20,0,10,0,null,0,0,1]',
      '["ATTR","a1","p1","NUMBER","1",0,1,-15,0,0,"st1",0]',
      '["PIN","p2",1,1,20,0,10,180,null,0,0,1]',
      '["ATTR","a2","p2","NUMBER","2",0,1,15,0,0,"st1",0]',
    ].join('\n');
    const geom = parseEsymGeometry('sym-2pin', symEsym);
    assert.ok(geom && geom.pins.length === 2);

    const cached = {
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
      normalizedNets: [{ name: 'VDD_SYS', pins: ['U1.2', 'C8.1'] }],
      slotByRef: new Map([
        ['U1', { ref: 'U1', x: 100, y: 300, rotation: 0 }],
        ['C8', { ref: 'C8', x: 220, y: 300, rotation: 0 }],
      ]),
      geomByRef: new Map([
        ['U1', geom],
        ['C8', geom],
      ]),
      specByRef: new Map([
        ['U1', { ref: 'U1', lcsc: 'C965902', eda_device_uuid: 'dev-u1-uuid', library_uuid: 'lib-ext', value: 'RT9078' }],
        ['C8', { ref: 'C8', lcsc: 'C45783', value: '10uF' }],
      ]),
      deviceByRef: new Map([
        ['U1', { uuid: 'dev-u1-uuid', libraryUuid: 'lib-ext', name: 'RT9078', supplierId: 'C965902', symbolUuid: 'sym-u1', geometry: geom }],
        ['C8', { uuid: 'dev-c8', libraryUuid: 'lib-sys', name: '10uF', supplierId: 'C45783', symbolUuid: 'sym-c8', geometry: geom }],
      ]),
      pageName: 'P1_Guard',
      pageUuid: 'pg-c1',
      createdAt: Date.now(),
    };

    const createCalls = [];
    const bridge = {
      async callEda(method, args) {
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-c1', name: 'P1_Guard' };
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-c1', name: 'P1_Guard' }];
        if (method === 'lib_Device.getByLcscIds') {
          // Simulate C965902 failing LCSC lookup while C45783 succeeds!
          const ids = Array.isArray(args[0]) ? args[0] : [];
          return ids
            .filter((id) => id === 'C45783')
            .map((id) => ({
              uuid: 'dev-c8',
              libraryUuid: 'lib-sys',
              name: '10uF',
              supplierId: id,
              symbol: { uuid: 'sym-c8', libraryUuid: 'lib-sys', name: '10uF' },
            }));
        }
        if (method === 'lib_Device.get') {
          // Direct UUID lookup still resolves dev-u1-uuid (proving commit forwarded eda_device_uuid alongside lcsc!)
          if (args[0] === 'dev-u1-uuid') {
            return {
              uuid: 'dev-u1-uuid',
              libraryUuid: 'lib-ext',
              name: 'RT9078',
              symbol: { uuid: 'sym-u1', libraryUuid: 'lib-ext', name: 'RT9078' },
            };
          }
          return undefined;
        }
        if (method === 'lib_Symbol.getGeometry') {
          return {
            bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
            pins: geom.pins,
          };
        }
        if (method === 'sch_PrimitiveComponent.getAll') return [];
        if (method === 'sch_PrimitiveWire.getAll') return [];
        if (method === 'sch_PrimitiveComponent.create') {
          createCalls.push(args[0]);
          // Simulate U1 failing to return primitiveId on EasyEDA Pro while C8 succeeds
          if (args[0]?.uuid === 'dev-u1-uuid') return undefined;
          return { primitiveId: 'prim-c8', x: args[1], y: args[2], rotation: 0 };
        }
        if (method === 'sch_PrimitiveComponent.modify') return { ok: true };
        if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
          return [
            { pinNumber: '1', x: 200, y: 300, rotation: 180 },
            { pinNumber: '2', x: 240, y: 300, rotation: 0 },
          ];
        }
        if (method === 'sch_PrimitiveRectangle.create') return { primitiveId: 'r-1' };
        if (method === 'sch_PrimitiveText.create') return { primitiveId: 't-1' };
        return undefined;
      },
    };

    const sb = await sandboxSchBlock({
      target_page: 'P1_Guard',
      block_id: 1,
      refs: ['U1', 'C8'],
      work: [{ name: 'VDD_SYS', kind: 'nets', pins: ['U1.2', 'C8.1'] }],
      overrides: [
        { ref: 'U1', x: 100, y: 300, rotation: 0 },
        { ref: 'C8', x: 220, y: 300, rotation: 0 },
      ],
      cached_blueprint: cached,
      cwd: dir,
    });
    assert.equal(sb.ok, true, `sandbox should succeed: ${JSON.stringify(sb)}`);

    const cm = await commitSchBlockSandbox(bridge, {
      target_page: 'P1_Guard',
      block_id: 1,
      refs: ['U1', 'C8'],
      cwd: dir,
    });
    assert.equal(cm.ok, false, 'commit MUST return ok:false when U1 fails to place instead of silently falling back');
    assert.match(cm.error ?? '', /缺失\s*U1/);
    assert.equal(cm.wires_created, 0, 'commit must abort wiring when any part is missing');
    assert.ok(
      createCalls.some((c) => c?.uuid === 'dev-u1-uuid'),
      `commit must forward eda_device_uuid alongside lcsc, got createCalls=${JSON.stringify(createCalls)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SCH-T2-AESTHETIC: connectSchematicNets & auditSchematic warn on cross-frame flying wires and visible wire net labels', async () => {
  const rectA = { primitiveId: 'r-a', topLeftX: 100, topLeftY: 600, width: 300, height: 300 };
  const rectB = { primitiveId: 'r-b', topLeftX: 500, topLeftY: 600, width: 300, height: 300 };
  const parts = [
    { primitiveId: 'p-u2', designator: 'U2', componentType: 'part', x: 250, y: 450, rotation: 0 },
    { primitiveId: 'p-j1', designator: 'J1', componentType: 'part', x: 650, y: 450, rotation: 0 },
  ];
  const pinsByPid = {
    'p-u2': [{ pinNumber: '1', pinName: 'SCL', x: 300, y: 450, rotation: 0 }],
    'p-j1': [{ pinNumber: '1', pinName: 'SCL', x: 600, y: 450, rotation: 180 }],
  };
  const createdWires = [];
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ uuid: 'pg-t2', name: 'P2' }];
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { documentType: 1, uuid: 'pg-t2', name: 'P2' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-t2', name: 'P2', schematicName: 'Schematic1', showTitleBlock: false, titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } } };
      }
      if (method === 'sch_Document.getCurrentPageInfo') return { uuid: 'pg-t2', name: 'P2', sheetSize: { width: 1655, height: 1170 } };
      if (method === 'sch_PrimitiveComponent.getAll') return parts;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByPid[args[0]] ?? [];
      if (method === 'sch_PrimitiveRectangle.getAll') return [rectA, rectB];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const rec = { primitiveId: `w-${createdWires.length + 1}`, line: args[0], net: args[1] };
        createdWires.push(rec);
        return rec;
      }
      return undefined;
    },
  };

  // Explicit exemption still connects, emits 0 wire labels by default, and surfaces a cross-frame warning
  const connRes = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    nets: [{ net: 'I2C_SCL', pins: ['U2.1', 'J1.1'] }],
  });
  assert.equal(connRes.ok, true);
  assert.equal(createdWires.filter((w) => Boolean(w.net)).length, 0, 'cross-frame wire must still default to 0 visible labels');
  assert.ok(
    (connRes.style_warnings ?? []).some((w) => w.includes('跨模块飞线提示')),
    `Expected non-blocking cross-frame warning, got ${JSON.stringify(connRes.style_warnings)}`,
  );

  // Audit flags both visible explicit wire net labels and multi-segment cross-frame flying wires
  createdWires.length = 0;
  createdWires.push({
    primitiveId: 'w-cross',
    net: 'OLED_EN_N',
    line: [300, 450, 300, 520, 600, 520, 600, 450],
  });
  const aud = await auditSchematic(bridge, { scope: 'page', page: 'P2', compare_blueprints: false, run_drc: false });
  const sw = aud.pages[0]?.geometry?.style_warnings ?? [];
  assert.ok(sw.some((w) => w.includes('线上显示网络名') && w.includes('OLED_EN_N')), `Expected visible wire label warning, got ${JSON.stringify(sw)}`);
  assert.ok(sw.some((w) => w.includes('跨模块飞线') && w.includes('OLED_EN_N')), `Expected cross-frame flying wire warning, got ${JSON.stringify(sw)}`);
});
