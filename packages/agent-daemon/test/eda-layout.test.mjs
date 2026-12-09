import test from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeLayoutCollisions,
  computeSheetSafeArea,
  computeSheetSafeAreaLive,
  fetchSheetFrameMeasurement,
  formatCompactSymbolSummary,
  matchSheetPresetKey,
  parseEsymGeometry,
  routeOrthogonalWire,
  solveOriginForPinAlign,
  transformLocalPoint,
} from '../dist/tools/edaGeometry.js';
import {
  analyzeHorizontalPinCrowding,
  classifyPowerOrGroundNet,
  computeSuggestedPreviewStart,
  connectSchematicNets,
  editSchematicPrimitives,
  flagRotationAlongWire,
  placeSchematicComponents,
  portRotationAlongWire,
} from '../dist/tools/edaSchematicWriteService.js';

// Empirical `.esym` sample captured from live EasyEDA Pro TPS63031DSKR (C15516)
const SAMPLE_TPS63031_ESYM = [
  '{"type":"PART","id":"TPS63031DSKR.1"}||{"BBOX":[-40,-40,40,40]}|',
  '{"type":"RECT","id":"r1"}||{"dotX1":-40,"dotY1":40,"dotX2":40,"dotY2":-40}|',
  '{"type":"PIN","id":"e3"}||{"x":-60,"y":-30,"length":20,"rotation":0}|',
  '{"type":"ATTR","id":"a1"}||{"parentId":"e3","key":"Pin Number","value":"1"}|',
  '{"type":"ATTR","id":"a2"}||{"parentId":"e3","key":"Pin Name","value":"VOUT"}|',
  '{"type":"PIN","id":"e7"}||{"x":-60,"y":-20,"length":20,"rotation":0}|',
  '{"type":"ATTR","id":"a3"}||{"parentId":"e7","key":"Pin Number","value":"2"}|',
  '{"type":"ATTR","id":"a4"}||{"parentId":"e7","key":"Pin Name","value":"L2"}|',
  '{"type":"PIN","id":"e19"}||{"x":-60,"y":10,"length":20,"rotation":0}|',
  '{"type":"ATTR","id":"a5"}||{"parentId":"e19","key":"Pin Number","value":"5"}|',
  '{"type":"ATTR","id":"a6"}||{"parentId":"e19","key":"Pin Name","value":"VIN"}|',
].join('\n');

test('parseEsymGeometry flips Y-axis and converts pin outward rotation accurately', () => {
  const geom = parseEsymGeometry('sym-u3', SAMPLE_TPS63031_ESYM);
  assert.ok(geom);
  assert.deepEqual(geom.bodyBBox, { minX: -40, minY: -40, maxX: 40, maxY: 40 });
  assert.deepEqual(geom.fullBBox, { minX: -60, minY: -40, maxX: 40, maxY: 40 });

  const pin1 = geom.pins.find((p) => p.pinNumber === '1');
  assert.ok(pin1);
  // Placed at (580, 420) => actual pin1 is (520, 450, rot=180)
  assert.equal(pin1.x, -60);
  assert.equal(pin1.y, 30);
  assert.equal(pin1.rotation, 180);
  assert.equal(pin1.side, 'left');

  const pin5 = geom.pins.find((p) => p.pinNumber === '5');
  assert.ok(pin5);
  assert.equal(pin5.x, -60);
  assert.equal(pin5.y, -10);
});

test('solveOriginForPinAlign solves exact component anchor across 0/90/180/270 rotations', () => {
  // Horizontal capacitor: pin1=(-20,0), pin2=(20,0)
  for (const rot of [0, 90, 180, 270]) {
    const desired = { x: 350, y: 365 }; // half-grid 5-mil coordinate!
    const origin = solveOriginForPinAlign(-20, 0, desired.x, desired.y, rot, false);
    const actual = transformLocalPoint(-20, 0, origin.x, origin.y, rot, false);
    assert.deepEqual(actual, desired, `failed at rotation=${rot}`);
  }

  // Verify 270° places pin1 (-20,0) at TOP (+20) and pin2 (20,0) at BOTTOM (-20)
  const origin270 = solveOriginForPinAlign(-20, 0, 600, 500, 270, false);
  assert.deepEqual(origin270, { x: 600, y: 480 });
  const pin2World = transformLocalPoint(20, 0, origin270.x, origin270.y, 270, false);
  assert.deepEqual(pin2World, { x: 600, y: 460 });
});

test('computeSheetSafeArea detects A4 title block and analyzeLayoutCollisions flags real issues', () => {
  const safe = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } }],
    { showTitleBlock: true },
  );
  assert.equal(safe.has_sheet, true);
  assert.equal(safe.page_size, 'A4');
  assert.ok(safe.title_block_bbox);
  assert.ok(safe.recommended_main_area);

  const warnings = analyzeLayoutCollisions(
    [
      // U1 and U3 crowding each other (gap = 10)
      {
        ref: 'U1',
        primitiveId: 'p1',
        x: 450,
        y: 340,
        rotation: 0,
        mirror: false,
        bodyBBox: { minX: 410, minY: 255, maxX: 490, maxY: 425 },
        fullBBox: { minX: 390, minY: 255, maxX: 510, maxY: 425 },
        pinCount: 17,
      },
      {
        ref: 'U3',
        primitiveId: 'p2',
        x: 580,
        y: 420,
        rotation: 0,
        mirror: false,
        bodyBBox: { minX: 540, minY: 380, maxX: 620, maxY: 460 },
        fullBBox: { minX: 520, minY: 380, maxX: 640, maxY: 460 },
        pinCount: 11,
      },
      // R1 invading title block in bottom-right
      {
        ref: 'R1',
        primitiveId: 'p3',
        x: 600,
        y: 120,
        rotation: 0,
        mirror: false,
        bodyBBox: { minX: 590, minY: 112, maxX: 610, maxY: 128 },
        fullBBox: { minX: 580, minY: 112, maxX: 620, maxY: 128 },
        pinCount: 2,
      },
    ],
    safe,
    [{ x: 420, y: 340, text: 'Note overlapping U1' }],
  );

  assert.ok(warnings.some((w) => w.includes('U1') && w.includes('U3')));
  assert.ok(warnings.some((w) => w.includes('标题栏') && w.includes('R1')));
  assert.ok(warnings.some((w) => w.includes('注释文字压住器件') && w.includes('U1')));
});

test('routeOrthogonalWire keeps collinear clean, detours around IC bodies, and never touches unrelated pins', () => {
  // 1. Facing collinear pins -> direct straight wire
  const straight = routeOrthogonalWire(
    { x: 350, y: 365, rotation: 0, hasPinDirection: true },
    { x: 390, y: 365, rotation: 180, hasPinDirection: true },
  );
  assert.deepEqual(straight, [350, 365, 390, 365]);

  // 2. Blocking IC body in the middle -> must detour around bodyBBox (400..500, 300..400)
  const obstacle = { minX: 400, minY: 300, maxX: 500, maxY: 400 };
  const detour = routeOrthogonalWire(
    { x: 360, y: 350, rotation: 180, hasPinDirection: true },
    { x: 540, y: 350, rotation: 0, hasPinDirection: true },
    { bodyObstacles: [obstacle] },
  );
  assert.ok(Array.isArray(detour[0]), 'detour should be multi-segment polyline');
  // Every segment must NOT strictly cut through obstacle interior
  for (const [x1, y1, x2, y2] of detour) {
    const minX = Math.min(x1, x2);
    const maxX = Math.max(x1, x2);
    const minY = Math.min(y1, y2);
    const maxY = Math.max(y1, y2);
    const cuts = maxX > obstacle.minX && minX < obstacle.maxX && maxY > obstacle.minY && minY < obstacle.maxY;
    assert.equal(cuts, false, `segment [${x1},${y1},${x2},${y2}] cut through obstacle!`);
  }

  // 3. Same-side pins with an unrelated pin strictly in between -> must detour outward instead of shorting!
  const avoidMidPin = routeOrthogonalWire(
    { x: 390, y: 320, rotation: 180, hasPinDirection: true },
    { x: 390, y: 300, rotation: 180, hasPinDirection: true },
    { forbiddenPins: [{ x: 390, y: 310 }] },
  );
  assert.ok(Array.isArray(avoidMidPin[0]), 'must detour around unrelated intermediate pin');
  const passesForbidden = avoidMidPin.some(
    ([x1, y1, x2, y2]) =>
      x1 === 390 && x2 === 390 && Math.min(y1, y2) <= 310 && Math.max(y1, y2) >= 310,
  );
  assert.equal(passesForbidden, false, 'wire touched unrelated intermediate pin!');
});

test('formatCompactSymbolSummary generates 2-pin rotate_hint cleanly', () => {
  const capSummary = formatCompactSymbolSummary({
    symbolUuid: 'cap',
    bodyBBox: { minX: -10, minY: -8, maxX: 10, maxY: 8 },
    fullBBox: { minX: -20, minY: -8, maxX: 20, maxY: 8 },
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
    twoPinOrientation: 'horizontal',
  });
  assert.equal(capSummary.default_orientation, 'horizontal');
  assert.match(capSummary.rotate_hint ?? '', /270°竖直\(1上\/2下\)/);
});

// ============================================================================
// End-to-End Mock Bridge Test for eda_sch_place, eda_sch_connect, eda_sch_edit
// ============================================================================

function createMockBridge() {
  let seq = 1;
  const placedComps = new Map();
  const createdWires = [];
  const createdFlags = [];
  const createdPorts = [];
  const createdRects = [];
  const createdTexts = [];

  const SYMBOLS = {
    'sym-ic': {
      uuid: 'sym-ic',
      bodyBBox: { minX: -40, minY: -60, maxX: 40, maxY: 60 },
      fullBBox: { minX: -60, minY: -60, maxX: 60, maxY: 60 },
      pins: [
        { pinId: 'p1', pinNumber: '1', pinName: 'IN', x: -60, y: 25, rotation: 180, side: 'left', length: 20 },
        { pinId: 'p2', pinNumber: '2', pinName: 'ILIM', x: -60, y: 5, rotation: 180, side: 'left', length: 20 },
        { pinId: 'p3', pinNumber: '3', pinName: 'GND1', x: -60, y: -35, rotation: 180, side: 'left', length: 20 },
        { pinId: 'p4', pinNumber: '4', pinName: 'GND2', x: -60, y: -45, rotation: 180, side: 'left', length: 20 },
        { pinId: 'p5', pinNumber: '5', pinName: 'OUT', x: 60, y: 25, rotation: 0, side: 'right', length: 20 },
      ],
    },
    'sym-2pin': {
      uuid: 'sym-2pin',
      bodyBBox: { minX: -10, minY: -8, maxX: 10, maxY: 8 },
      fullBBox: { minX: -20, minY: -8, maxX: 20, maxY: 8 },
      pins: [
        { pinId: 'p1', pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
        { pinId: 'p2', pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
      ],
    },
    'sym-ldo': {
      uuid: 'sym-ldo',
      bodyBBox: { minX: -30, minY: -25, maxX: 30, maxY: 25 },
      fullBBox: { minX: -40, minY: -25, maxX: 40, maxY: 25 },
      pins: [
        { pinId: 'p1', pinNumber: '1', pinName: 'VIN', x: -40, y: 10, rotation: 180, side: 'left', length: 10 },
        { pinId: 'p2', pinNumber: '2', pinName: 'VSS', x: -40, y: 0, rotation: 180, side: 'left', length: 10 },
        { pinId: 'p3', pinNumber: '3', pinName: 'CE', x: -40, y: -10, rotation: 180, side: 'left', length: 10 },
        { pinId: 'p4', pinNumber: '4', pinName: 'NC', x: 40, y: -10, rotation: 0, side: 'right', length: 10 },
        { pinId: 'p5', pinNumber: '5', pinName: 'VOUT', x: 40, y: 10, rotation: 0, side: 'right', length: 10 },
      ],
    },
  };

  const DEVICES = {
    C10001: { uuid: 'dev-ic', libraryUuid: 'lib-sys', symbolUuid: 'sym-ic', name: 'MOCK_IC', otherProperty: { 'Supplier Part': 'C10001' } },
    C20002: { uuid: 'dev-r', libraryUuid: 'lib-sys', symbolUuid: 'sym-2pin', name: 'MOCK_R', otherProperty: { 'Supplier Part': 'C20002' } },
    C30003: { uuid: 'dev-c', libraryUuid: 'lib-sys', symbolUuid: 'sym-2pin', name: 'MOCK_C', otherProperty: { 'Supplier Part': 'C30003' } },
    C40004: { uuid: 'dev-ldo', libraryUuid: 'lib-sys', symbolUuid: 'sym-ldo', name: 'MOCK_LDO', otherProperty: { 'Supplier Part': 'C40004' } },
  };

  const DEV_BY_UUID = Object.fromEntries(Object.values(DEVICES).map((d) => [d.uuid, d]));

  const bridge = {
    createdWires,
    createdFlags,
    createdPorts,
    createdRects,
    createdTexts,
    placedComps,
    async callEda(method, args = []) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'page-1', name: 'P1', showTitleBlock: true, titleBlockData: { 'Page Size': { value: 'A4' } } };
      }
      if (method === 'lib_Device.getByLcscIds') {
        return (args[0] || []).map((id) => DEVICES[id]).filter(Boolean);
      }
      if (method === 'lib_Symbol.getGeometry') {
        return SYMBOLS[args[0]];
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'e1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
          ...Array.from(placedComps.values()),
          ...createdFlags.map((f) => ({
            primitiveId: f.id,
            componentType: 'netflag',
            net: f.net,
            x: f.x,
            y: f.y,
            rotation: f.rot,
          })),
        ];
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        const ids = Array.isArray(args[0]) ? args[0] : [args[0]];
        for (const id of ids) {
          placedComps.delete(id);
          const idx = createdFlags.findIndex((f) => f.id === id);
          if (idx >= 0) createdFlags.splice(idx, 1);
        }
        return true;
      }
      if (method === 'sch_PrimitiveComponent.create') {
        const [devRef, x, y, _sub, rotation, mirror, addIntoBom, addIntoPcb] = args;
        const pid = `c${seq++}`;
        const dev = DEV_BY_UUID[devRef.uuid];
        // Model real EasyEDA Pro SDK quirk: create() interprets rotation CLOCKWISE (90 <-> 270 inverted vs stored CCW rotation!)
        const storedRotation = (((360 - (rotation ?? 0)) % 360) + 360) % 360;
        placedComps.set(pid, {
          primitiveId: pid,
          componentType: 'part',
          designator: `U?${seq}`,
          x,
          y,
          rotation: storedRotation,
          mirror: Boolean(mirror),
          addIntoBom,
          addIntoPcb,
          otherProperty: { ...(dev?.otherProperty || {}) },
          _symbolUuid: dev?.symbolUuid,
        });
        return { primitiveId: pid, rotation: storedRotation };
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, patch] = args;
        const c = placedComps.get(pid);
        if (c) Object.assign(c, patch);
        const f = createdFlags.find((item) => item.id === pid);
        if (f && typeof patch?.rotation === 'number') f.rot = patch.rotation;
        const p = createdPorts.find((item) => item.id === pid);
        if (p && typeof patch?.rotation === 'number') p.rot = patch.rotation;
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const c = placedComps.get(args[0]);
        if (!c) return [];
        const sym = SYMBOLS[c._symbolUuid];
        return sym.pins.map((p) => {
          const w = transformLocalPoint(p.x, p.y, c.x, c.y, c.rotation, c.mirror);
          return {
            pinNumber: p.pinNumber,
            pinName: p.pinName,
            x: w.x,
            y: w.y,
            rotation: (p.rotation + c.rotation) % 360,
          };
        });
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return createdWires.map((w) => ({ primitiveId: w.id, id: w.id, line: w.line, net: w.net }));
      }
      if (method === 'sch_PrimitiveWire.delete') {
        const ids = new Set(Array.isArray(args[0]) ? args[0] : [args[0]]);
        for (let i = createdWires.length - 1; i >= 0; i--) {
          if (ids.has(createdWires[i].id)) createdWires.splice(i, 1);
        }
        return true;
      }
      if (method === 'sch_PrimitiveWire.create') {
        const wid = `w${seq++}`;
        createdWires.push({ id: wid, line: args[0], net: args[1] });
        return { primitiveId: wid };
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const fid = `f${seq++}`;
        // Faithfully model EasyEDA Pro CW rotation on createNetFlag (90 <-> 270 inverted vs stored CCW rotation!)
        const storedRot = (((360 - (args[4] ?? 0)) % 360) + 360) % 360;
        createdFlags.push({ id: fid, ident: args[0], net: args[1], x: args[2], y: args[3], rot: storedRot, rawCreateRot: args[4] });
        return { primitiveId: fid, rotation: storedRot };
      }
      if (method === 'sch_PrimitiveComponent.createNetPort') {
        const pid = `np${seq++}`;
        // Faithfully model EasyEDA Pro CW rotation on createNetPort (90 <-> 270 inverted vs stored CCW rotation!)
        const storedRot = (((360 - (args[4] ?? 0)) % 360) + 360) % 360;
        createdPorts.push({ id: pid, dir: args[0], net: args[1], x: args[2], y: args[3], rot: storedRot, rawCreateRot: args[4] });
        return { primitiveId: pid, rotation: storedRot };
      }
      if (method === 'sch_PrimitiveRectangle.create') {
        const rid = `rect${seq++}`;
        createdRects.push({ id: rid, x: args[0], y: args[1], width: args[2], height: args[3], color: args[6] });
        return { primitiveId: rid };
      }
      if (method === 'sch_PrimitiveText.create') {
        const tid = `txt${seq++}`;
        createdTexts.push({ id: tid, x: args[0], y: args[1], text: args[2], color: args[4] });
        return { primitiveId: tid };
      }
      return undefined;
    },
  };
  return bridge;
}

test('E2E: preview_only -> batch place with align -> multi-pin bus trunk flags & vertical cap bus -> edit align', async () => {
  const bridge = createMockBridge();

  // 1. Preview geometry before placement
  const prev = await placeSchematicComponents(bridge, {
    preview_only: true,
    components: [
      { ref: 'U1', lcsc: 'C10001' },
      { ref: 'R1', lcsc: 'C20002' },
    ],
  });
  assert.equal(prev.ok, true);
  assert.equal(prev.preview_only, true);
  assert.equal(prev.canvas.page_size, 'A4');
  assert.equal(prev.symbols.length, 2);
  assert.equal(bridge.placedComps.size, 0, 'preview_only must not touch canvas');

  // 2. Place U1 + R1 aligned to U1.2 (same batch!) + C1 & C2 vertical caps aligned right of U1.5
  const placeRes = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400 },
      {
        ref: 'R1',
        lcsc: 'C20002',
        rotation: 0,
        align: { my_pin: '2', to: 'U1.2', gap: 50 }, // U1.2 is at (340, 405) facing 180° -> R1.2 must land at (290, 405)!
      },
      {
        ref: 'C1',
        lcsc: 'C30003',
        rotation: 270, // pin1 top, pin2 bottom
        align: { my_pin: '1', to: 'U1.5', gap: 60 }, // U1.5 is at (460, 425) facing 0° -> C1.1 at (520, 425), C1.2 at (520, 385)
      },
      {
        ref: 'C2',
        lcsc: 'C30003',
        rotation: 270,
        align: { my_pin: '1', to: 'C1.1', offset_x: 60 }, // C2.1 at (580, 425), C2.2 at (580, 385)
      },
    ],
  });

  assert.equal(placeRes.ok, true);
  assert.equal(placeRes.placed_count, 4);

  const r1 = placeRes.placed.find((p) => p.ref === 'R1');
  // Pin-first 0.1-inch (10-unit) grid snap shifted U1 by +5 in Y so all pins land on pure 10-grid (410, 430)!
  assert.ok(r1.pins.some((s) => s.includes('2@(290,410,0°)')), `expected R1.2@(290,410), got ${r1.pins}`);

  const c1 = placeRes.placed.find((p) => p.ref === 'C1');
  const c2 = placeRes.placed.find((p) => p.ref === 'C2');
  // Perpendicular align (horizontal U1.5@430 -> vertical C1.1 pointing UP) automatically drops 20 units to y=410!
  assert.ok(c1.pins.some((s) => s.includes('1@(520,410,90°)')), `expected C1.1@(520,410), got ${c1.pins}`);
  assert.ok(c2.pins.some((s) => s.includes('1@(580,410,90°)')), `expected C2.1@(580,410), got ${c2.pins}`);
  assert.equal(placeRes.layout_warnings, undefined, `unexpected layout warnings: ${placeRes.layout_warnings}`);

  // 3. Connect: straight wire R1.2->U1.2 + horizontal bus flag for U1.3 & U1.4 GND + vertical cap bus for C1.2 & C2.2 GND
  const connRes = await connectSchematicNets(bridge, {
    wires: [{ from: 'R1.2', to: 'U1.2' }],
    flags: [
      { pins: ['U1.3', 'U1.4'], net: 'GND' },
      { pins: ['C1.1', 'C2.1'], net: 'VDD_3V3' },
      { pins: ['C1.2', 'C2.2'], net: 'GND' },
    ],
  });
  assert.equal(connRes.ok, true);
  // Only 3 flags total (1 for U1.3+U1.4 GND trunk, 1 for C1.1+C2.1 VDD_3V3 rail, 1 for C1.2+C2.2 GND rail)!
  assert.equal(connRes.created.flags, 3);
  assert.deepEqual(bridge.createdWires[0].line, [290, 410, 340, 410]);

  // Verify C1+C2 shared VDD_3V3 rail flag sits centered at midX=550, above C1/C2 top (410 + 20 + 10 = 440)
  const vddFlag = bridge.createdFlags.find((f) => f.net === 'VDD_3V3');
  assert.deepEqual({ x: vddFlag.x, y: vddFlag.y, rot: vddFlag.rot }, { x: 550, y: 440, rot: 0 });

  // Verify C1+C2 shared GND rail flag sits centered at midX=550, below C1/C2 bottom (370 - 20 - 10 = 340)
  const capGndFlag = bridge.createdFlags.find((f) => f.net === 'GND' && f.x === 550);
  assert.deepEqual({ x: capGndFlag.x, y: capGndFlag.y, rot: capGndFlag.rot }, { x: 550, y: 340, rot: 0 });

  // 4. Modify existing R1 via `align` to shift gap from 50 -> 80
  const editRes = await editSchematicPrimitives(bridge, {
    action: 'modify',
    updates: [{ designator: 'R1', align: { my_pin: '2', to: 'U1.2', gap: 80 } }],
  });
  assert.equal(editRes.ok, true);
  assert.ok(editRes.modified[0].pins.some((s) => s.includes('2@(260,410,0°)')));
});

test('classifyPowerOrGroundNet accurately separates power/ground rails from control/sense signals', () => {
  // Power rails
  for (const n of ['VDD_3V3', 'VBUS_5V', 'VBAT', 'SYS_IN', '+5V', '3V3', 'D3V3', 'VIN', 'PWR_5V', 'MCU_VDD']) {
    assert.equal(classifyPowerOrGroundNet(n), 'VCC', `expected ${n} -> VCC`);
  }
  // Ground rails
  assert.equal(classifyPowerOrGroundNet('GND'), 'GND');
  assert.equal(classifyPowerOrGroundNet('DGND'), 'GND');
  assert.equal(classifyPowerOrGroundNet('AGND'), 'AGND');
  assert.equal(classifyPowerOrGroundNet('PGND'), 'PGND');

  // Ordinary / control / sense signals MUST NOT be misclassified as power
  for (const s of ['VBUS_DET', 'VBAT_ADC', 'PWR_EN', 'VDD_EN', 'PGOOD', 'VOUT_FB', 'I2C_SDA', 'CC1', 'SW_A']) {
    assert.equal(classifyPowerOrGroundNet(s), null, `expected signal ${s} -> null`);
  }
});

test('eda_sch_connect enforces power/ground symbol guardrails and avoids flag/port collisions', async () => {
  const bridge = createMockBridge();

  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400 },
      { ref: 'R1', lcsc: 'C20002', rotation: 0, align: { my_pin: '2', to: 'U1.1', gap: 60 } },
      // Vertical cap with GND on top (pin1 at top, rot=90°) to test upside-down GND warning
      { ref: 'C1', lcsc: 'C30003', rotation: 270, x: 560, y: 420 },
    ],
  });

  const res = await connectSchematicNets(bridge, {
    wires: [
      // Misusing wire.net on a power rail -> should strip blue text label and emit style_corrections
      { from: 'R1.2', to: 'U1.1', net: 'VBUS_5V' },
    ],
    flags: [
      // Misusing type='NET' on SYS_IN -> must auto-upgrade to Power symbol
      { pin: 'U1.5', net: 'SYS_IN', type: 'NET' },
      // Adjacent pins U1.3 (y=365) and U1.4 (y=355) -> U1.3 GND at stub=20 would smash into U1.4, so stub auto-extends!
      { pin: 'U1.3', net: 'GND' },
      // Upside-down GND on top of C1 -> should warn
      { pin: 'C1.1', net: 'GND' },
    ],
    ports: [
      // Misusing NetPort for GND and VDD_3V3 -> MUST NOT create any NetPort, auto-convert to standard flags!
      { pin: 'R1.1', net: 'GND', dir: 'BI' },
      { pin: 'C1.2', net: 'VDD_3V3', dir: 'OUT', rotation: 90 },
      // Legitimate signal port with inward-pointing rotation (180° on a 0° right-facing pin) -> auto-fix to 0°!
      { pin: 'U1.2', net: 'I2C_SDA', dir: 'BI', rotation: 0 },
    ],
  });

  assert.equal(res.ok, true);

  // 1. Wire VBUS_5V text label was stripped
  assert.equal(bridge.createdWires[0].net, undefined);

  // 2. ONLY I2C_SDA became a NetPort (GND & VDD_3V3 were intercepted and turned into standard flags!)
  assert.equal(bridge.createdPorts.length, 1);
  assert.equal(bridge.createdPorts[0].net, 'I2C_SDA');
  // U1.2 faces 180° left, caller wrongly passed rotation=0° (inward!), auto-fixed to 180°!
  assert.equal(bridge.createdPorts[0].rot, 180);

  // 3. SYS_IN, GND(U1.3), GND(C1.1), GND(R1.1), VDD_3V3(C1.2) all became standard Power/Ground flags
  const sysFlag = bridge.createdFlags.find((f) => f.net === 'SYS_IN');
  assert.equal(sysFlag?.ident, 'Power');
  const vddFlag = bridge.createdFlags.find((f) => f.net === 'VDD_3V3');
  assert.equal(vddFlag?.ident, 'Power');
  const r1GndFlag = bridge.createdFlags.find((f) => f.net === 'GND' && f.y === 430);
  assert.equal(r1GndFlag?.ident, 'Ground');
  // R1 is a 2-pin horizontal resistor with pin1 facing 180° left -> auto horizontal GND (rot=270°)
  assert.equal(r1GndFlag?.rot, 270);

  // 4. Verify style_corrections and upside-down GND style_warnings are present
  assert.ok(Array.isArray(res.style_corrections) && res.style_corrections.length >= 4);
  assert.ok(Array.isArray(res.style_warnings) && res.style_warnings.some((w) => w.includes('倒立')));
});

test('eda_sch_connect auto-coalesces adjacent same-net pins and supports L-bend squeezed-pin avoidance', async () => {
  const bridge = createMockBridge();

  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400 },
      { ref: 'R1', lcsc: 'C20002', rotation: 0, x: 240, y: 425 },
      { ref: 'R2', lcsc: 'C20002', rotation: 0, x: 240, y: 395 },
    ],
  });

  // Draw wires from U1.1 (y=425) and U1.3 (y=365) while U1.2 (y=405) gets explicit bend_y=-40,
  // AND pass U1.3 + U1.4 as TWO SEPARATE GND flags -> must auto-coalesce into ONE GND symbol!
  const res = await connectSchematicNets(bridge, {
    wires: [{ from: 'R1.2', to: 'U1.1' }],
    flags: [
      { pin: 'U1.3', net: 'GND' },
      { pin: 'U1.4', net: 'GND' },
      { pin: 'U1.2', net: 'GND', bend_y: -40 },
    ],
  });

  assert.equal(res.ok, true);
  // U1.3 + U1.4 were auto-coalesced into 1 GND flag, plus 1 explicit bend_y flag on U1.2 => exactly 2 GND flags total!
  assert.equal(res.created.flags, 2);

  // Verify U1.2 explicit L-bend placed GND at (340 - 20, 410 - 40) = (320, 370) pointing DOWN (rot=0)
  const bentFlag = bridge.createdFlags.find((f) => f.x === 320 && f.y === 370);
  assert.ok(bentFlag, `expected L-bend GND at (320,370), got ${JSON.stringify(bridge.createdFlags)}`);
  assert.equal(bentFlag.rot, 0);

  // Verify U1.3+U1.4 coalesced trunk bus placed ONE GND below minY(360) - 20 = 340
  const busGnd = bridge.createdFlags.find((f) => f.y === 340);
  assert.ok(busGnd, `expected coalesced bus GND at y=340, got ${JSON.stringify(bridge.createdFlags)}`);
  assert.equal(busGnd.rot, 0);
  // Verify canvas_occupancy is returned for next micro-block planning
  assert.ok(res.canvas_occupancy?.occupied_bbox);
  assert.ok(res.canvas_occupancy?.next_right_origin);
});

test('eda_sch_place enforces micro-block batch limit (<=8), connect-first pacing, and dry-run collision blocking', async () => {
  const bridge = createMockBridge();

  // 1. >8 components in one batch -> blocked before touching canvas
  const tooMany = await placeSchematicComponents(bridge, {
    components: Array.from({ length: 9 }, (_, i) => ({
      ref: `R${i + 1}`,
      lcsc: 'C20002',
      x: 100 + i * 80,
      y: 600,
    })),
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.blocked_by_pacing, true);
  assert.equal(bridge.placedComps.size, 0);

  // 2. Dry-run collision blocking: overlapping body & title-block invasion both blocked with ZERO canvas pollution!
  const overlapBatch = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 300, y: 500 },
      { ref: 'C1', lcsc: 'C30003', x: 300, y: 500 }, // directly on top of U1!
    ],
  });
  assert.equal(overlapBatch.ok, false);
  assert.equal(overlapBatch.blocked_by_collision, true);
  assert.equal(bridge.placedComps.size, 0, 'dry-run blocker must leave canvas untouched');

  const titleBlockBatch = await placeSchematicComponents(bridge, {
    components: [{ ref: 'C9', lcsc: 'C30003', x: 600, y: 120 }], // inside A4 title block
  });
  assert.equal(titleBlockBatch.ok, false);
  assert.equal(titleBlockBatch.blocked_by_collision, true);
  assert.ok(titleBlockBatch.collisions.some((c) => c.includes('标题栏')));
  assert.equal(bridge.placedComps.size, 0);

  // 3. Place clean micro-block 1 (4 components) -> succeeds and returns canvas_occupancy
  const block1 = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 300, y: 500 },
      { ref: 'R1', lcsc: 'C20002', align: { my_pin: '2', to: 'U1.1', gap: 60 } },
      { ref: 'R2', lcsc: 'C20002', align: { my_pin: '2', to: 'U1.2', gap: 60 } },
      { ref: 'C1', lcsc: 'C30003', rotation: 270, align: { my_pin: '1', to: 'U1.5', gap: 60 } },
    ],
  });
  assert.equal(block1.ok, true);
  assert.equal(block1.placed_count, 4);
  assert.ok(block1.canvas_occupancy?.next_right_origin);

  // 4. Attempting to dump block 2 (3 components) BEFORE wiring block 1 (wires===0) -> blocked!
  const block2Premature = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U2', lcsc: 'C10001', x: 700, y: 500 },
      { ref: 'C2', lcsc: 'C30003', x: 840, y: 500 },
      { ref: 'C3', lcsc: 'C30003', x: 920, y: 500 },
    ],
  });
  assert.equal(block2Premature.ok, false);
  assert.equal(block2Premature.blocked_by_pacing, true);
  assert.equal(bridge.placedComps.size, 4);

  // 5. After connecting block 1, placing block 2 at generous whitespace succeeds!
  await connectSchematicNets(bridge, {
    wires: [{ from: 'R1.2', to: 'U1.1' }],
    flags: [{ pins: ['U1.3', 'U1.4'], net: 'GND' }],
  });
  const block2Ok = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U2', lcsc: 'C10001', x: 700, y: 500 },
      { ref: 'C2', lcsc: 'C30003', x: 840, y: 500 },
      { ref: 'C3', lcsc: 'C30003', x: 920, y: 500 },
    ],
  });
  assert.equal(block2Ok.ok, true);
  assert.equal(block2Ok.placed_count, 3);
});

test('eda_sch_connect coalesces adjacent pins even with varied stubs AND deduplicates repeated flags across calls', async () => {
  const bridge = createMockBridge();

  await placeSchematicComponents(bridge, {
    components: [{ ref: 'U1', lcsc: 'C10001', x: 400, y: 400 }],
  });

  // 1. Pass varied stubs on adjacent U1.3 + U1.4 GND -> must STILL coalesce into ONE GND flag!
  //    Also place VBUS_5V on U1.1 at stub=15.
  const first = await connectSchematicNets(bridge, {
    flags: [
      { pin: 'U1.3', net: 'GND', stub: 15 },
      { pin: 'U1.4', net: 'GND', stub: 30 },
      { pin: 'U1.1', net: 'VBUS_5V', stub: 15 },
    ],
  });
  assert.equal(first.ok, true);
  assert.equal(first.created.flags, 2, 'U1.3+U1.4 with varied stubs must coalesce into 1 GND + 1 VBUS_5V');
  assert.equal(bridge.createdFlags.filter((f) => f.net === 'VBUS_5V').length, 1);

  // 2. Re-run connect on U1.1 with VBUS_5V at stub=55 WITHOUT deleting the old flag -> old flag auto-replaced!
  const second = await connectSchematicNets(bridge, {
    flags: [{ pin: 'U1.1', net: 'VBUS_5V', stub: 55 }],
  });
  assert.equal(second.ok, true);
  const vbusFlags = bridge.createdFlags.filter((f) => f.net === 'VBUS_5V');
  assert.equal(vbusFlags.length, 1, 'duplicate VBUS_5V on same pin must be replaced in-place');
  assert.equal(vbusFlags[0].x, 340 - 55);
  assert.ok(second.style_corrections?.some((s) => s.includes('自动去重')));
});

test('eda_sch_place compensates EasyEDA Pro CW create() rotation so 270° lands pin1-TOP / pin2-BOTTOM', async () => {
  const bridge = createMockBridge();
  const res = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'C1', lcsc: 'C30003', x: 300, y: 400, rotation: 270 },
      { ref: 'C2', lcsc: 'C30003', x: 380, y: 400, rotation: 90 },
    ],
  });
  assert.equal(res.ok, true);
  const c1 = Array.from(bridge.placedComps.values()).find((c) => c.designator === 'C1');
  const c2 = Array.from(bridge.placedComps.values()).find((c) => c.designator === 'C2');
  assert.equal(c1.rotation, 270);
  assert.equal(c2.rotation, 90);
  // C1 (rot=270 CCW): pin 1 at TOP (300,420), pin 2 at BOTTOM (300,380)
  assert.ok(res.placed[0].pins.some((p) => p.includes('1@(300,420,90°)')));
  assert.ok(res.placed[0].pins.some((p) => p.includes('2@(300,380,270°)')));
  // C2 (rot=90 CCW): pin 2 at TOP (380,420), pin 1 at BOTTOM (380,380)
  assert.ok(res.placed[1].pins.some((p) => p.includes('2@(380,420,90°)')));
  assert.ok(res.placed[1].pins.some((p) => p.includes('1@(380,380,270°)')));
});

test('eda_sch_edit(modify) auto-cleans orphaned wires & flags of moved components while preserving unmoved parts', async () => {
  const bridge = createMockBridge();
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400 },
      { ref: 'R1', lcsc: 'C20002', x: 240, y: 425 },
      { ref: 'C1', lcsc: 'C30003', x: 600, y: 400, rotation: 270 },
    ],
  });
  await connectSchematicNets(bridge, {
    wires: [{ from: 'R1.2', to: 'U1.1' }],
    flags: [
      { pins: ['U1.3', 'U1.4'], net: 'GND' },
      { pin: 'C1.2', net: 'GND' },
      { pin: 'C1.1', net: 'VDD_3V3' },
    ],
  });
  const wiresBefore = bridge.createdWires.length;
  const flagsBefore = bridge.createdFlags.length;
  assert.ok(wiresBefore >= 5);
  assert.equal(flagsBefore, 3);

  // Move U1 left by 80 (just like the live T1-power bug!) — C1 is unmoved!
  const editRes = await editSchematicPrimitives(bridge, {
    action: 'modify',
    updates: [{ designator: 'U1', x: 320, y: 400 }],
  });
  assert.equal(editRes.ok, true);
  assert.ok(editRes.cleaned_stale_wires >= 4, 'all wires attached to moved U1 must be cleaned');
  assert.equal(editRes.cleaned_stale_flags, 1, 'U1 GND flag must be cleaned');
  assert.ok(editRes.notice?.includes('自动清理'));
  // C1's two flags (GND + VDD_3V3) and its 2 stub wires must remain completely intact!
  assert.equal(bridge.createdFlags.length, 2);
  assert.ok(bridge.createdFlags.some((f) => f.net === 'VDD_3V3' && f.x === 600));
  assert.ok(bridge.createdFlags.some((f) => f.net === 'GND' && f.x === 600));
});

test('eda_sch_connect prevents bus-trunk drop shorts on rotated ICs AND guards explicit stubs against foreign-wire shorts', async () => {
  const bridge = createMockBridge();
  // Rotate U1 by 180° -> U1.3 & U1.4 (GND) are now at the TOP-RIGHT (460,435 & 460,445),
  // while U1.2 (ILIM) and U1.1 (IN) sit directly BELOW at (460,395) and (460,375)!
  // Also place R1 at (530,445) so R1.1 is at (510,445, facing 180° left) right across from U1.4's GND trunk at x=480!
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400, rotation: 180 },
      { ref: 'R1', lcsc: 'C20002', x: 540, y: 445, rotation: 0 },
    ],
  });

  // 1. Pass U1.3 & U1.4 separately WITH explicit default rotation: 0 -> must STILL coalesce into ONE GND bus,
  //    AND because U1.2 sits below U1.3, the bus must NOT drop down across U1.2 (must tee outward instead)!
  // 2. Pass R1.1 VBAT_CELL with explicit stub=40 (pointing left from x=520 -> x=480, straight onto U1's GND trunk at x=480!)
  //    -> Short-circuit guardrail MUST detect & auto-rescue stub so R1.1 does NOT short onto GND trunk at x=480!
  const res = await connectSchematicNets(bridge, {
    flags: [
      { pin: 'U1.3', net: 'GND', rotation: 0 },
      { pin: 'U1.4', net: 'GND', rotation: 0 },
      { pin: 'U1.2', net: 'VBUS_5V' },
      { pin: 'R1.1', net: 'VBAT_CELL', stub: 40 },
    ],
  });
  assert.equal(res.ok, true);
  // Coalesced U1.3 + U1.4 (both rotation: 0) into 1 GND flag
  const gndFlags = bridge.createdFlags.filter((f) => f.net === 'GND');
  assert.equal(gndFlags.length, 1, 'adjacent pins with default rotation: 0 must coalesce into 1 GND flag');
  // GND flag must NOT have dropped below y=435 into U1.2's corridor (y=395..415)
  assert.ok(gndFlags[0].y >= 435, `expected rotated-IC GND bus to tee outward (>=435), got y=${gndFlags[0].y}`);
  // R1.1 (x=520, y=445) explicit stub=40 would land at x=480 (on U1's GND trunk!) -> must be rescued!
  const vbatFlag = bridge.createdFlags.find((f) => f.net === 'VBAT_CELL');
  assert.ok(vbatFlag, 'VBAT_CELL flag should exist');
  assert.notEqual(vbatFlag.x, 480, 'VBAT_CELL flag must NOT short onto U1 GND trunk at x=480');
  assert.ok(
    res.style_corrections?.some((s) => s.includes('短路防护')),
    `expected 短路防护 correction, got: ${JSON.stringify(res.style_corrections)}`,
  );
});

test('wire-aligned flag & port rotation handles all 4 directions, Netport-IN 180° offset, CW create inversion, and wrong explicit rotations', async () => {
  // 1. Unit verify exact empirical EasyEDA Pro stored (CCW) rotation formulas
  assert.equal(flagRotationAlongWire('GND', 270), 0);   // wire DOWN -> GND points DOWN
  assert.equal(flagRotationAlongWire('GND', 0), 90);    // wire RIGHT -> GND points RIGHT
  assert.equal(flagRotationAlongWire('GND', 90), 180);  // wire UP -> GND points UP
  assert.equal(flagRotationAlongWire('GND', 180), 270); // wire LEFT -> GND points LEFT

  assert.equal(flagRotationAlongWire('VCC', 90), 0);    // wire UP -> Power points UP
  assert.equal(flagRotationAlongWire('VCC', 180), 90);  // wire LEFT -> Power points LEFT
  assert.equal(flagRotationAlongWire('VCC', 270), 180); // wire DOWN -> Power points DOWN
  assert.equal(flagRotationAlongWire('VCC', 0), 270);   // wire RIGHT -> Power points RIGHT

  // Netport-OUT / BI: storedRot === wireDir; Netport-IN: storedRot === (wireDir + 180) % 360
  assert.equal(portRotationAlongWire('OUT', 180), 180); // left pin -> OUT extends LEFT
  assert.equal(portRotationAlongWire('BI', 90), 90);    // top pin -> BI extends UP
  assert.equal(portRotationAlongWire('IN', 180), 0);    // left pin (like CH340C U2.3 RXD) -> IN extends LEFT (NOT 180° into IC!)
  assert.equal(portRotationAlongWire('IN', 0), 180);    // right pin -> IN extends RIGHT
  assert.equal(portRotationAlongWire('IN', 90), 270);   // top pin -> IN extends UP
  assert.equal(portRotationAlongWire('IN', 270), 90);   // bottom pin -> IN extends DOWN

  // 2. End-to-end check on CW-inverting mock bridge with wrong LLM-supplied rotations
  const bridge = createMockBridge();
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 500, y: 450 }, // U1.1/2/3/4 exit LEFT (180°), U1.5 exits RIGHT (0°)
      { ref: 'C1', lcsc: 'C30003', x: 700, y: 450, rotation: 270 }, // C1.1 exits UP (90°), C1.2 exits DOWN (270°)
    ],
  });

  const res = await connectSchematicNets(bridge, {
    flags: [
      // Wrong explicit rotation=180 on upward VCC (exact live T1 bug!) -> auto-aligned to storedRot=0 (UP)
      { pin: 'C1.1', net: 'VBUS_5V', rotation: 180 },
      // Wrong explicit rotation=90 on left GND -> auto-aligned to storedRot=270 (LEFT), raw create arg = 90!
      { pin: 'U1.1', net: 'GND', rotation: 90 },
      // Right-exiting VCC on U1.5 -> storedRot=270 (RIGHT), raw create arg = 90!
      { pin: 'U1.5', net: 'VDD_3V3', rotation: 90 },
    ],
    ports: [
      // Left-exiting Netport-IN (exact live T2 U2.3 UART_TX bug!) -> storedRot=0 (extends LEFT outward!)
      { pin: 'U1.2', net: 'UART_TX', dir: 'IN' },
      // Upward-exiting Netport-BI (exact live T1 D1.6 USB_DM CW-flip bug!) -> storedRot=90 (raw create arg = 270!)
      { pin: 'C1.2', net: 'USB_DM', dir: 'BI' },
    ],
  });
  assert.equal(res.ok, true);

  const vbus = bridge.createdFlags.find((f) => f.net === 'VBUS_5V');
  assert.equal(vbus?.rot, 0, 'upward VCC must store rot=0 (pointing UP)');

  const u1Gnd = bridge.createdFlags.find((f) => f.net === 'GND');
  assert.equal(u1Gnd?.rot, 270, 'left GND must store rot=270 (pointing LEFT, CW-compensated)');

  const u1Vdd = bridge.createdFlags.find((f) => f.net === 'VDD_3V3');
  assert.equal(u1Vdd?.rot, 270, 'right VCC must store rot=270 (pointing RIGHT, CW-compensated)');

  const uartTx = bridge.createdPorts.find((p) => p.net === 'UART_TX');
  assert.equal(uartTx?.rot, 0, 'left-exiting Netport-IN must store rot=0 (body extends LEFT outward, arrow pointing into pin)');

  const usbDm = bridge.createdPorts.find((p) => p.net === 'USB_DM');
  assert.equal(usbDm?.rot, 270, 'downward-exiting Netport-BI must store rot=270 (CW-compensated)');

  assert.ok(
    res.style_corrections?.some((s) => s.includes('方向自动对齐')),
    `expected 方向自动对齐 notice, got: ${JSON.stringify(res.style_corrections)}`,
  );
});

test('eda_sch_connect keeps flags inside sheet borders (no OBJECTOUTSIDESHEET) AND eda_sch_place blocks tight crowding', async () => {
  const bridge = createMockBridge();

  // 1. Placing a large IC right up against the left sheet border (x=80 -> pin at x=20 < db.minX+15=40) is blocked!
  const edgeBlocked = await placeSchematicComponents(bridge, {
    components: [{ ref: 'U1', lcsc: 'C10001', x: 80, y: 450 }],
  });
  assert.equal(edgeBlocked.ok, false);
  assert.equal(edgeBlocked.blocked_by_collision, true);
  assert.ok(edgeBlocked.collisions.some((c) => c.includes('贴边越界')));

  // 2. Placing two vertical passives nose-to-nose only 5 units apart (exact live T1 R2/C4 bug!) is blocked!
  const tightPassives = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'R2', lcsc: 'C20002', x: 200, y: 400, rotation: 270 },
      { ref: 'C4', lcsc: 'C30003', x: 200, y: 355, rotation: 270 }, // R2 minY=380, C4 maxY=375 -> dy=5!
    ],
  });
  assert.equal(tightPassives.ok, false);
  assert.equal(tightPassives.blocked_by_collision, true);
  assert.ok(tightPassives.collisions.some((c) => c.includes('纵向阻容顶头过挤')));

  // 3. Verify coord_system on preview_only AND place U1 near left safe border (x=115 -> left pins at x=55, db.minX=25)
  //    then connect left VBUS_5V -> auto-avoidance must NOT push flag outside drawable_bbox.minX=25 (no OBJECTOUTSIDESHEET)!
  const preview = await placeSchematicComponents(bridge, {
    preview_only: true,
    components: [{ ref: 'U1', lcsc: 'C10001' }],
  });
  assert.ok(preview.canvas?.coord_system?.includes('+Y 向上'));

  const okPlace = await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 115, y: 450 },
      { ref: 'C1', lcsc: 'C30003', x: 350, y: 450, rotation: 270 },
    ],
  });
  assert.equal(okPlace.ok, true);

  const conn = await connectSchematicNets(bridge, {
    flags: [{ pin: 'U1.1', net: 'VBUS_5V' }],
  });
  assert.equal(conn.ok, true);
  const flag = bridge.createdFlags.find((f) => f.net === 'VBUS_5V');
  assert.ok(flag && flag.x >= 30, `flag must stay inside A4 drawable_bbox (x>=30), got x=${flag?.x}`);

  // 4. Moving C1 right next to U1 via eda_sch_edit(modify) must surface layout_warnings!
  const jammed = await editSchematicPrimitives(bridge, {
    action: 'modify',
    updates: [{ designator: 'C1', x: 185, y: 450 }], // U1 maxX=175, C1 minX=177 -> gap=2!
  });
  assert.equal(jammed.ok, true);
  assert.ok(
    Array.isArray(jammed.layout_warnings) && jammed.layout_warnings.length > 0,
    `expected layout_warnings after crowding modify, got: ${JSON.stringify(jammed)}`,
  );
});

test('eda_sch_connect locks wire net labels to horizontal segments AND forbids placing flags/ports inline on existing wires', async () => {
  const bridge = createMockBridge();

  // U1 at (400, 400): U1.1@(340, 425, 180°), U1.2@(340, 405, 180°)
  // C10 horizontal at (240, 425): C10.2@(260, 425, 0°) -> directly facing U1.1 (exact C10.1 -> U2.4 scenario!)
  // R11 horizontal at (280, 325): R11.2@(300, 325, 0°) -> tall vertical jog (Δy=80 > Δx=40) to U1.2@(340, 405) (exact R11 -> U2.6 scenario!)
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 400, y: 400 },
      { ref: 'C10', lcsc: 'C30003', x: 240, y: 425, rotation: 0 },
      { ref: 'R11', lcsc: 'C20002', x: 280, y: 325, rotation: 0 },
    ],
  });

  const res = await connectSchematicNets(bridge, {
    wires: [
      { from: 'C10.2', to: 'U1.1' },
      { from: 'R11.2', to: 'U1.2', net: 'USB_DM_CH340' },
    ],
    flags: [
      // Attempting to place VDD_3V3 inline on the C10.2 -> U1.1 horizontal wire (exact Image 2 bug!)
      { pin: 'C10.2', net: 'VDD_3V3', stub: 10 },
    ],
    ports: [
      // Attempting to place a NetPort inline on the C10.2 -> U1.1 horizontal wire (e.g. J1.B6 -> D1.1)
      { pin: 'U1.1', net: 'TEST_PORT', dir: 'BI', stub: 10 },
    ],
  });
  assert.equal(res.ok, true);

  // 1. Wire net label 'USB_DM_CH340' MUST be attached ONLY to a horizontal wire segment (never a vertical segment!)
  const labeledWires = bridge.createdWires.filter((w) => w.net === 'USB_DM_CH340');
  assert.equal(labeledWires.length, 1, 'exactly one segment should carry USB_DM_CH340 net label');
  const [x1, y1, x2, y2] = labeledWires[0].line;
  assert.equal(y1, y2, `labeled segment must be horizontal (y1===y2), got [${x1},${y1},${x2},${y2}]`);
  assert.ok(Math.abs(x2 - x1) > 0, 'labeled horizontal segment must have non-zero width');

  // 2. VDD_3V3 flag MUST NOT sit inline on y=425; it must T-branch vertically UP (y > 425, rot=0 UP)!
  const vdd = bridge.createdFlags.find((f) => f.net === 'VDD_3V3');
  assert.ok(vdd, 'VDD_3V3 flag must be created');
  assert.ok(vdd.y > 425, `VDD_3V3 must T-branch UP off the y=425 wire, got (${vdd.x},${vdd.y})`);
  assert.equal(vdd.rot, 0, 'T-branched upward VDD_3V3 must point UP (rot=0)');

  // 3. TEST_PORT MUST NOT sit inline on y=425; it must T-branch cleanly off the wire (y !== 425)!
  const port = bridge.createdPorts.find((p) => p.net === 'TEST_PORT');
  assert.ok(port, 'TEST_PORT must be created');
  assert.notEqual(port.y, 425, `TEST_PORT must NOT sit inline on y=425 wire, got (${port.x},${port.y})`);

  // 4. Verify style_corrections explains the automatic T-branching
  assert.ok(
    res.style_corrections?.some((s) => s.includes('避线分支')),
    `expected 避线分支 correction, got: ${JSON.stringify(res.style_corrections)}`,
  );
});

test('adjacent 10-mil pitch same-side NetPorts align perfectly parallel AND region_box(refs+description) wraps completed module', async () => {
  const bridge = createMockBridge();

  // U1 at (500, 450): U1.3@(440, 415, 180°) and U1.4@(440, 405, 180°) — exact 10-mil adjacent pitch like UART_TX/UART_RX!
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'U1', lcsc: 'C10001', x: 500, y: 450 },
      { ref: 'R1', lcsc: 'C20002', x: 640, y: 475, rotation: 0 },
    ],
  });

  // Pass unequal stubs (20 & 40) on adjacent 10-mil pins -> must align PARALLEL at the exact same X!
  const conn = await connectSchematicNets(bridge, {
    ports: [
      { pin: 'U1.3', net: 'UART_TX', dir: 'OUT', stub: 20 },
      { pin: 'U1.4', net: 'UART_RX', dir: 'IN', stub: 40 },
    ],
  });
  assert.equal(conn.ok, true);
  const tx = bridge.createdPorts.find((p) => p.net === 'UART_TX');
  const rx = bridge.createdPorts.find((p) => p.net === 'UART_RX');
  assert.ok(tx && rx, 'both UART_TX and UART_RX ports must be created');
  assert.equal(tx.x, rx.x, `adjacent 10-mil ports must align parallel at same X, got tx.x=${tx.x}, rx.x=${rx.x}`);
  assert.equal(tx.rot, 180, 'left-exiting OUT port storedRot=180');
  assert.equal(rx.rot, 0, 'left-exiting IN port storedRot=0');

  // Wrap completed module U1 + R1 in a region_box with title + description (no new components needed!)
  const boxRes = await placeSchematicComponents(bridge, {
    region_box: {
      auto_fit: true,
      refs: ['U1', 'R1'],
      title: 'T3: CH32V003 主控与最小系统',
      description: '内部 HSI 24MHz | 单线 SDI 调试 | 10k+100nF 复位',
    },
  });
  assert.equal(boxRes.ok, true);
  assert.ok(boxRes.region_rect_id, 'region rectangle must be created');
  assert.ok(boxRes.region_title_id, 'region title text must be created');
  assert.ok(boxRes.region_description_id, 'region description text must be created');
  assert.equal(bridge.createdRects.length, 1);
  assert.ok(bridge.createdRects[0].width >= 300, 'rect should wrap both U1 and R1 generously');
  assert.equal(bridge.createdTexts.length, 2);
});

test('multi-pin port with opposite-facing nearby pins connects with 1 wire + 1 sideways NetPort (no body stab) AND warns on upside-down VCC', async () => {
  const bridge = createMockBridge();

  // Exact T4 U4.2 (DOWN 270°) facing R30.1 (UP 90°) scenario:
  // C1 vertical at (500, 500): C1.1@(500,520,90° UP), C1.2@(500,480,270° DOWN)
  // R1 vertical at (500, 420): R1.1@(500,440,90° UP), R1.2@(500,400,270° DOWN)
  await placeSchematicComponents(bridge, {
    components: [
      { ref: 'C1', lcsc: 'C30003', x: 500, y: 500, rotation: 270 },
      { ref: 'R1', lcsc: 'C20002', x: 500, y: 420, rotation: 270 },
    ],
  });

  const conn = await connectSchematicNets(bridge, {
    flags: [
      // Upside-down VCC on downward R1.2 -> must warn about 上正下负!
      { pin: 'R1.2', net: 'VDD_3V3', type: 'VCC' },
    ],
    ports: [
      // Two opposite-facing pins (C1.2 DOWN + R1.1 UP, 40 units apart) in one `ports` entry!
      { pins: ['C1.2', 'R1.1'], net: 'ONEWIRE_DQ', dir: 'BI' },
    ],
  });
  assert.equal(conn.ok, true);

  // Must produce ONE clean sideways ONEWIRE_DQ port (NOT two ports stabbing into C1 & R1 bodies!)
  const dqPorts = bridge.createdPorts.filter((p) => p.net === 'ONEWIRE_DQ');
  assert.equal(dqPorts.length, 1, `expected 1 clean T-branched ONEWIRE_DQ port, got ${dqPorts.length}`);
  assert.notEqual(dqPorts[0].x, 500, `port must branch sideways off x=500, got (${dqPorts[0].x},${dqPorts[0].y})`);

  // Upside-down VCC warning must fire
  assert.ok(
    conn.style_warnings?.some((w) => w.includes('上正下负')),
    `expected 上正下负 warning for upside-down VCC, got: ${JSON.stringify(conn.style_warnings)}`,
  );
});

test('sheet frame measurement overrides wrong A4 metadata text (real A3 page regression)', async () => {
  // Live capture: frame measured 1655x1170 (A3) while otherProperty + titleBlockData still said "A4"
  const rawComps = [
    {
      primitiveId: 'e1',
      componentType: 'sheet',
      x: 0,
      y: 0,
      rotation: 0,
      component: {
        libraryUuid: '0819f05c4eef4c71ace90d822a990e87',
        uuid: '844f34e7e7014fee8bdcdc0859ad8f72',
        name: 'Sheet-Symbol_A4',
      },
      symbol: { uuid: '4ea6d73a768849fe9efbd0d02a9ff51e_sheet', libraryUuid: 'undefined', name: 'Sheet-Symbol_A4' },
      otherProperty: { 'Page Size': 'A4' },
    },
  ];
  const pageInfo = {
    showTitleBlock: true,
    titleBlockData: {
      'Page Size': { value: 'A4' },
      Symbol: { value: 'Sheet-Symbol_A4' },
      Device: { value: 'Sheet-Symbol_A4' },
    },
  };

  const bridge = {
    callEda: async (method, args) => {
      assert.equal(method, 'lib_Symbol.getGeometry');
      assert.deepEqual(args, ['4ea6d73a768849fe9efbd0d02a9ff51e_sheet', 'project']);
      return {
        uuid: args[0],
        bodyBBox: { minX: 0, minY: -1170, maxX: 1655, maxY: 0 },
        fullBBox: { minX: 0, minY: -1170, maxX: 1655, maxY: 0 },
        pins: [],
        textAnchors: [],
      };
    },
  };

  const frame = await fetchSheetFrameMeasurement(bridge, rawComps);
  assert.deepEqual(frame, { width: 1655, height: 1170, source: 'sheet_symbol_geometry' });

  const safe = await computeSheetSafeAreaLive(bridge, rawComps, pageInfo);
  assert.equal(safe.page_size, 'A3');
  assert.equal(safe.page_size_source, 'sheet_symbol_geometry');
  assert.equal(safe.estimated, false);
  assert.equal(safe.page_size_text, 'A4');
  assert.ok(safe.note && safe.note.includes('A4'), 'must explain the metadata mismatch');
  assert.deepEqual(safe.sheet_size, { width: 1655, height: 1170 });
  assert.deepEqual(safe.sheet_bbox, { minX: 0, minY: 0, maxX: 1655, maxY: 1170 });
  assert.deepEqual(safe.drawable_bbox, { minX: 25, minY: 25, maxX: 1630, maxY: 1145 });
});

test('sheet frame measurement falls back to metadata text when geometry is unavailable', async () => {
  const rawComps = [
    { componentType: 'sheet', x: 0, y: 0, symbol: { uuid: 'p1_sheet' }, otherProperty: { 'Page Size': 'A4' } },
  ];
  const bridge = {
    callEda: async () => {
      throw new Error('LIB_Symbol.getGeometry unavailable');
    },
  };

  const safe = await computeSheetSafeAreaLive(bridge, rawComps, { showTitleBlock: true });
  assert.equal(safe.page_size, 'A4');
  assert.equal(safe.page_size_source, 'title_block_text');
  assert.equal(safe.estimated, true);
  assert.equal(safe.sheet_size, undefined);
  assert.equal(safe.note, undefined);
  assert.deepEqual(safe.drawable_bbox, { minX: 25, minY: 25, maxX: 1145, maxY: 800 });
});

test('matchSheetPresetKey tolerates EDA rounding, accepts portrait, and rejects custom sizes', () => {
  assert.equal(matchSheetPresetKey(1655, 1170), 'A3');
  assert.equal(matchSheetPresetKey(1170, 825), 'A4');
  assert.equal(matchSheetPresetKey(825, 1170), 'A4');
  assert.equal(matchSheetPresetKey(2000, 1400), undefined);
});

test('analyzeHorizontalPinCrowding & computeSuggestedPreviewStart support fast micro-block layout', () => {
  // SOT23-5 LDO left pins: +10 (VIN), 0 (VSS), -10 (CE)
  const gndMid = analyzeHorizontalPinCrowding(500, [510, 500, 490], 'GND');
  assert.equal(gndMid.isCrowded, true);
  assert.equal(gndMid.hasTightAbove, true);
  assert.equal(gndMid.hasTightBelow, true);
  assert.equal(gndMid.bendCandidates[0], -30, 'GND middle pin clears pin below (-10) by bending -30');

  const vccBot = analyzeHorizontalPinCrowding(490, [510, 500, 490], 'VCC');
  assert.equal(vccBot.isCrowded, true);
  assert.equal(vccBot.bendCandidates[0], 40, 'VCC bottom CE pin clears +20 cluster above by bending +40');

  const loneResPin = analyzeHorizontalPinCrowding(500, [500], 'GND');
  assert.equal(loneResPin.isCrowded, false);

  // Empty A4 sheet suggested start stays cleanly inside recommended_main_area on 10-grid
  const safe = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } }],
    { showTitleBlock: true },
  );
  const startEmpty = computeSuggestedPreviewStart(safe, undefined);
  assert.equal(startEmpty.x % 10, 0);
  assert.equal(startEmpty.y % 10, 0);
  assert.ok(startEmpty.x >= 100 && startEmpty.y >= 400);

  const startOverflow = computeSuggestedPreviewStart(safe, {
    occupied_bbox: [50, 220, 1080, 760],
    suggest_new_page: true,
    tip: 'full',
  });
  assert.equal(startOverflow.suggest_new_page, true);
});

test('E2E: crowded LDO sandwich pins auto L-bend (GND down / VCC up) without manual bend_y AND preview_only returns suggested_start', async () => {
  const bridge = createMockBridge();

  const prev = await placeSchematicComponents(bridge, {
    preview_only: true,
    components: [{ ref: 'U1', lcsc: 'C40004' }],
  });
  assert.equal(prev.ok, true);
  assert.ok(typeof prev.suggested_start?.x === 'number' && typeof prev.suggested_start?.y === 'number');

  // Place SOT23-5 LDO at (500, 500): left pins VIN@(460,510), VSS@(460,500), CE@(460,490)
  const placed = await placeSchematicComponents(bridge, {
    components: [{ ref: 'U1', lcsc: 'C40004', x: 500, y: 500 }],
  });
  assert.equal(placed.ok, true);

  // Connect VSS=GND and CE=VBUS_5V with NO manual bend_y / stub
  const conn = await connectSchematicNets(bridge, {
    flags: [
      { pin: 'U1.2', net: 'GND' },
      { pin: 'U1.3', net: 'VBUS_5V' },
    ],
  });
  assert.equal(conn.ok, true);

  const gndFlag = bridge.createdFlags.find((f) => f.net === 'GND');
  const vccFlag = bridge.createdFlags.find((f) => f.net === 'VBUS_5V');
  assert.ok(gndFlag && vccFlag, 'both GND and VBUS_5V flags should be created');
  // GND must auto-bend DOWN pointing down (rot=0), well below U1.3 (y=490)
  assert.equal(gndFlag.rot, 0, `GND should point straight DOWN (rot=0), got ${gndFlag.rot}`);
  assert.ok(gndFlag.y <= 470, `GND should sit below CE pin y=490, got y=${gndFlag.y}`);
  // VBUS_5V on CE must auto-bend UP pointing up (rot=0), well above U1.1 (y=510), on a distinct X lane from GND!
  assert.equal(vccFlag.rot, 0, `VBUS_5V should point straight UP (rot=0), got ${vccFlag.rot}`);
  assert.ok(vccFlag.y >= 530, `VBUS_5V should sit above VIN pin y=510, got y=${vccFlag.y}`);
  assert.notEqual(vccFlag.x, gndFlag.x, 'GND and VBUS_5V vertical drops must take separate X lanes (zero collinear short)');
});

test('top-boundary horizontal GND escapes UPWARD into open space, explicit bend_y flips on VBUS crossing, and aligned vertical D1 drops below rail cleanly', async () => {
  // 1. Unit check: top-boundary horizontal GND (e.g. J1.A1B12 at y=610 above VBUS y=600) escapes UPWARD (+20/+30)
  const topGnd = analyzeHorizontalPinCrowding(610, [610, 600, 590, 580, 510, 500], 'GND');
  assert.equal(topGnd.isCrowded, true);
  assert.equal(topGnd.isTopBoundaryPin, true);
  assert.ok(topGnd.bendCandidates[0] > 0, `top-boundary GND should prefer upward open space, got ${JSON.stringify(topGnd.bendCandidates)}`);

  // Bottom-boundary GND still escapes downward
  const botGnd = analyzeHorizontalPinCrowding(500, [610, 600, 590, 580, 510, 500], 'GND');
  assert.equal(botGnd.isBottomBoundaryPin, true);
  assert.ok(botGnd.bendCandidates[0] < 0);

  // 2. When vertical D1.1 is dropped 20 units below horizontal rail (y=580 vs rail y=600), route has clean vertical stem & zero square hat
  const d1Body = { minX: 320.5, minY: 540, maxX: 339.5, maxY: 570 };
  const segDropped = routeOrthogonalWire(
    { x: 200, y: 600, rotation: 0, hasPinDirection: true },
    { x: 330, y: 580, rotation: 90, hasPinDirection: true },
    { obstacles: [{ ref: 'D1', bodyBBox: d1Body }] },
  );
  const segs = Array.isArray(segDropped[0]) ? segDropped : [segDropped];
  assert.equal(segs.length, 2, `dropped D1.1 should connect with 1 clean L-bend (zero square hat), got ${JSON.stringify(segs)}`);
  assert.deepEqual(segs[0], [200, 600, 330, 600]);
  assert.deepEqual(segs[1], [330, 600, 330, 580]);

  // 3. E2E: explicit bend_y=-20 on top pin crossing VBUS auto-flips to +20 (open sky, zero crossings, no upside-down warning) & returns created_flags metadata
  const bridge = createMockBridge();
  await placeSchematicComponents(bridge, {
    components: [{ ref: 'U1', lcsc: 'C40004', x: 500, y: 500 }],
  });
  // U1 left pins: 1(VIN)@(460,510,180°), 2(VSS)@(460,500,180°), 3(CE)@(460,490,180°)
  // Pre-draw horizontal wire along y=500 (from U1.2 leftward to x=350) so bending DOWN from U1.1 crosses it!
  const conn = await connectSchematicNets(bridge, {
    wires: [{ from: 'U1.2', to: '350,500', net: 'VBUS' }],
    flags: [{ pin: 'U1.1', net: 'GND', stub: 40, bend_y: -20 }],
  });
  assert.equal(conn.ok, true);
  assert.ok(Array.isArray(conn.created_flags) && conn.created_flags.length === 1, 'should return structured created_flags');
  assert.equal(conn.created_flags[0].net, 'GND');
  assert.equal(conn.created_flags[0].source, 'U1.1');
  assert.ok(conn.created_flags[0].y > 510, `top pin GND crossing VBUS with bend_y=-20 should auto-flip upward, got y=${conn.created_flags[0].y}`);
  assert.ok(
    !(conn.style_warnings ?? []).some((w) => w.includes('倒立')),
    `multi-pin top horizontal GND escape should not emit false upside-down warning, got ${JSON.stringify(conn.style_warnings)}`,
  );
});

test('tryTBranchFlagOffWire aligns Power flag with existing perpendicular corner to form a single-dot + cross junction', async () => {
  const bridge = createMockBridge();
  // Place horizontal resistor R1 at (700, 680) so R1.1 is at (680, 680, 180° left) — same geometry as L1.2!
  await placeSchematicComponents(bridge, {
    components: [{ ref: 'R1', lcsc: 'C20002', rotation: 0, x: 700, y: 680 }],
  });
  // Wire vertical feed up to (630, 680) then horizontal into R1.1@(680, 680), then hang VSYS_RAW flag on R1.1
  const conn = await connectSchematicNets(bridge, {
    wires: [
      { from: '630,590', to: '630,680', net: 'VSYS_RAW' },
      { from: '630,680', to: 'R1.1', net: 'VSYS_RAW' },
    ],
    flags: [{ pin: 'R1.1', net: 'VSYS_RAW' }],
  });
  assert.equal(conn.ok, true);
  const vsysFlag = bridge.createdFlags.find((f) => f.net === 'VSYS_RAW');
  assert.ok(vsysFlag, 'VSYS_RAW power flag should be created');
  assert.equal(vsysFlag.x, 630, `VSYS_RAW should align straight above existing vertical corner x=630 (+ cross), got x=${vsysFlag.x}`);
  assert.ok(vsysFlag.y > 680, `VSYS_RAW should sit above rail y=680, got y=${vsysFlag.y}`);
});
