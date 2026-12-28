import test from 'node:test';
import assert from 'node:assert/strict';
import { connectSchematicNets, extractRawWireSegments, readPhysicalPinGroups } from '../dist/tools/edaSchematicWriteService.js';
import { pointOnSegment, routeOrthogonalWire, segmentIntersectsRect, segmentsCrossInterior } from '../dist/tools/edaGeometry.js';

// Pin tips from the P1_Power_In placement and edit receipts, in sheet coordinates.
const pins = {
  J1: [
    ...['B1','B4','B5','B6','B7','B8','B9','B12'].map((n,i) => [n,370,[970,940,930,920,910,900,890,860][i],180]),
    ...['A1','A4','A5','A6','A7','A8','A9','A12'].map((n,i) => [n,460,[860,890,900,910,920,930,940,970][i],0]),
    ['0',410,1000,90,20], ['0',420,1000,90,20], ['0',410,830,270,20], ['0',420,830,270,20],
  ],
  U2: [['1',760,940,180],['2',760,910,180],['3',760,880,180],['4',890,880,0],['5',890,910,0],['6',890,940,0]],
  R2: [['2',290,890,270],['1',290,930,90]],
  R1: [['2',560,860,270],['1',560,900,90]],
  D1: [['2',700,760,270],['1',700,790,90]],
  C1: [['2',780,750,270],['1',780,790,90]],
  F1: [['1',920,790,180],['2',990,790,0]],
  R3: [['2',1070,750,270],['1',1070,790,90]],
  D2: [['1',1070,685,270],['2',1070,725,90]],
};
const vbus = { net: 'VBUS_CONN', pins: ['J1.A4','J1.A9','J1.B4','J1.B9','D1.1','C1.1','F1.1','U2.5'] };
const led = { net: 'PWR_LED_NODE', pins: ['R3.2','D2.2'] };
const usb = [
  { net: 'USB_DP', pins: ['J1.A6','J1.B6','U2.1','U2.6'] },
  { net: 'USB_DM', pins: ['J1.A7','J1.B7','U2.3','U2.4'] },
];
const cc = [{ net: 'CC1', pins: ['J1.A5','R1.1'] }, { net: 'CC2', pins: ['J1.B5','R2.1'] }];
const ground = { net: 'GND', pins: ['J1.A1','J1.A12','J1.B1','J1.B12','D1.2','C1.2','U2.2','R1.2','R2.2','D2.1'] };

function fixture(layout = pins, existing = []) {
  const wires = [...existing], symbols = [], points = {};
  const comps = Object.keys(layout).map(ref => ({ primitiveId: ref, componentType: 'part', designator: ref }));
  const byRef = {};
  for (const [ref, list] of Object.entries(layout)) {
    byRef[ref] = list.map(([pinNumber,x,y,rotation,pinLength]) =>
      points[ref + '.' + pinNumber] = { pinNumber, x, y, rotation, pinLength });
  }
  const bridge = { async callEda(method, args) {
    switch (method) {
      case 'dmt_Schematic.getCurrentSchematicPageInfo': return { name: 'P1', uuid: 'p1' };
      case 'dmt_Schematic.getAllSchematicPagesInfo': return [{ name: 'P1', uuid: 'p1' }];
      case 'sch_PrimitiveComponent.getAll': return [...comps, ...symbols];
      case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId': return byRef[args[0]];
      case 'sch_PrimitiveWire.getAll': return wires;
      case 'sch_PrimitiveWire.create': {
        const w = { primitiveId: 'w' + wires.length, line: args[0], net: args[1] };
        wires.push(w);
        return w;
      }
      case 'sch_PrimitiveComponent.createNetFlag':
      case 'sch_PrimitiveComponent.createNetPort': {
        const [,net,x,y] = args;
        const s = { primitiveId: 's' + symbols.length, componentType: method.endsWith('Flag') ? 'netflag' : 'netport', net, x, y };
        symbols.push(s);
        return s;
      }
      default: return [];
    }
  } };
  const connect = input => connectSchematicNets(bridge, { ...input, use_draft_judge: false });
  const segs = () => wires.flatMap(w => extractRawWireSegments(w.line));
  // Independent flood fill. A clean X crossing has no endpoint in common.
  function reachable(pin) {
    const found = [points[pin]], all = segs(), left = new Set(all);
    for (let i = 0; i < found.length; i++) {
      for (const seg of left) {
        if (!pointOnSegment(found[i], ...seg)) continue;
        left.delete(seg);
        found.push(...seg);
        for (const other of left) for (const p of other) if (pointOnSegment(p, ...seg)) found.push(p);
      }
    }
    return pt => all.some(seg => !left.has(seg) && pointOnSegment(pt, ...seg));
  }
  return { bridge, connect, points, wires, symbols, segs, reachable };
}

test('T1 retry connects each MST physically, keeps USB separate and clears J1 shell legs', async () => {
  const f = fixture();
  const nets = [...cc,...usb,vbus,led];
  const r = await f.connect({ nets, ports: usb.map(n => ({ net: n.net, pin: n.pins.at(-1), dir: 'BI' })),
    flags: [{ net: 'VBUS_5V', pins: ['F1.2','R3.1'] },ground] });
  assert.deepEqual(r.errors ?? [], []);
  for (const n of nets) {
    const hit = f.reachable(n.pins[0]);
    for (const p of n.pins) assert.ok(hit(f.points[p]), n.net + ' missing ' + p);
    for (const other of [...nets,ground]) if (other !== n) {
      for (const p of other.pins) assert.ok(!hit(f.points[p]), n.net + ' shorts ' + p);
    }
  }
  const readback = await readPhysicalPinGroups(f.bridge, 'p1', Object.keys(pins));
  assert.equal(new Set(vbus.pins.map(p => readback.groups[p])).size, 1);
  assert.ok(readback.groups['U2.5'] >= 0);
  for (const [a,b] of f.segs()) {
    assert.ok(!segmentIntersectsRect(a,b,{ minX:380,maxX:450,minY:850,maxY:980 }));
    for (const x of [410,420]) assert.ok(!segmentIntersectsRect(a,b,{ minX:x-0.5,maxX:x+0.5,minY:980,maxY:1000 }));
  }
});

test('T1 multi-device ports and ground have a local symbol for every physical island', async () => {
  const f = fixture();
  const r = await f.connect({ ports: usb, flags: [ground] });
  assert.deepEqual(r.errors ?? [], []);
  for (const n of [...usb,ground]) for (const pin of n.pins) {
    const touched = f.symbols.filter(f.reachable(pin)).map(s => s.net);
    assert.deepEqual([...new Set(touched)], [n.net], pin);
  }
  assert.ok(f.segs().every(([a,b]) => Math.hypot(a.x-b.x,a.y-b.y) < 250));
});

test('T1 short local vertical tie stays connected without oversized rotated text', async () => {
  const f = fixture();
  await f.connect({ nets: [led] });
  assert.ok(f.reachable('R3.2')(f.points['D2.2']));
  assert.ok(!f.wires.some(w => w.net === led.net && w.line[0] === w.line[2]));
});

test('named three-pin trees can connect directly or via T junction', async () => {
  for (const [middle, third] of [[180,[230,150,270]],[90,[300,100,180]]]) {
    const f = fixture({ R1: [['1',100,100,0]], R2: [['1',200,100,middle]], R3: [['1',...third]] });
    const r = await f.connect({ nets: [{ net: 'TEST', pins: ['R1.1','R2.1','R3.1'] }] });
    assert.deepEqual(r.errors ?? [], []);
    assert.ok(f.reachable('R1.1')(f.points['R3.1']), JSON.stringify(f.wires));
  }
});

test('readback keeps disjoint same-name tuples and interior X crossings separate, joins T taps', async () => {
  const layout = { U1: [['1',0,0,0],['2',50,0,0],['3',20,20,0],['4',5,20,0],['5',90,0,0]] };
  const f = fixture(layout, [
    { line: [0,0,30,0, 40,0,50,0], net: 'SAME' },
    { line: [20,0,20,20], net: 'SAME' }, { line: [5,-10,5,20], net: 'SAME' },
  ]);
  const { groups } = await readPhysicalPinGroups(f.bridge, 'p1', ['U1']);
  assert.equal(groups['U1.1'], groups['U1.3']);
  assert.notEqual(groups['U1.1'], groups['U1.2']);
  assert.notEqual(groups['U1.1'], groups['U1.4']);
  assert.equal(groups['U1.5'], undefined);
});

test('no candidate for bus or individual stubs rejects before any unsafe bridge write', async () => {
  const wall = { U1: [['1',100,100,0],['2',100,110,0]], J1: [['1',103,100,180],['2',103,110,180]] };
  for (const kind of ['flags','ports']) {
    const f = fixture(wall);
    const r = await f.connect({ [kind]: [{ net: kind === 'flags' ? 'GND' : 'USB_DP', pins: ['U1.1','U1.2'] }] });
    assert.ok(r.errors?.length, JSON.stringify(r));
    assert.equal(f.wires.length, 0);
    assert.equal(f.symbols.length, 0);
  }
});

test('a forced segment through a 20-unit shell pin or an occupied foreign trunk is rejected', async () => {
  const f = fixture(pins, [{ primitiveId: 'old', net: 'USB_DP', line: [350,860,350,970] }]);
  for (const [from,to] of [['390,990','440,990'],['350,890','350,930']]) {
    const r = await f.connect({ wires: [{ from, to, style: 'direct', net: 'TEST' }] });
    assert.ok(r.errors?.length, JSON.stringify(r));
    assert.equal(f.wires.length, 1);
  }
});

test('a port cannot claim a pin on a different named rail', async () => {
  const f = fixture({ U1: [['1',100,100,0]] }, [{ primitiveId: 'old', net: 'VDD_3V3', line: [100,100,180,100] }]);
  const r = await f.connect({ ports: [{ net: 'TEST_PORT', pin: 'U1.1', stub: 10 }] });
  assert.ok(r.errors?.length, JSON.stringify(r));
  assert.equal(f.symbols.length, 0);
  assert.equal(f.wires.length, 1);
});

test('captured T1 merged-wire tuples expose USB/GND short and four VBUS islands', async () => {
  const oldLines = [
    [560,900,460,900],
    [370,930,290,930],
    [350,920,370,920,350,920,350,970,350,970,370,970,350,990,350,970,480,990,350,990,480,990,480,940,480,940,760,940,480,910,480,940,460,910,480,910,460,910,370,910,350,910,370,910,350,910,350,860,350,860,370,860,350,810,350,860,500,810,350,810,500,920,500,810,460,920,500,920,500,920,610,920,610,920,610,880,610,880,760,880,350,910,350,915,330,915,350,915,350,920,350,915,760,910,480,910],
    [370,890,340,890,340,890,340,940,370,940,340,940],
    [490,890,490,950,490,950,470,950,470,950,470,940,470,940,460,940,460,890,490,890],
    [780,790,780,800,780,800,700,800,700,800,700,790,920,790,780,790],
    [1070,725,1070,750],
    [920,940,890,940],
    [920,880,890,880],
    [1070,790,990,790,1070,810,1070,790],
    [510,860,460,860,510,970,510,860,510,970,460,970,530,970,510,970],
    [700,665,700,760,780,665,700,665,780,665,780,750,1070,665,780,665,1070,665,1070,685,700,665,680,665,680,655,680,665,560,665,680,665,560,665,560,860,290,665,560,665,290,665,290,890],
  ];
  const f = fixture(pins, oldLines.map((line,i) => ({ primitiveId: 'old' + i, line })));
  const { groups } = await readPhysicalPinGroups(f.bridge, 'p1', Object.keys(pins));
  assert.equal(groups['J1.B6'], groups['J1.B7']);
  assert.equal(groups['J1.B6'], groups['U2.2']);
  assert.equal(groups['U2.5'], undefined);
  const islands = Map.groupBy(vbus.pins, p => groups[p]);
  assert.deepEqual([...islands.values()], [
    ['J1.A4','J1.A9'], ['J1.B4','J1.B9'], ['D1.1','C1.1','F1.1'], ['U2.5'],
  ]);
});

test('agent-style device-local symbols leave the deferred VBUS route possible in the next call', async () => {
  const f = fixture();
  const byRef = n => [...Map.groupBy(n.pins, p => p.split('.')[0]).values()].map(pins => ({ net: n.net, pins }));
  const first = await f.connect({
    nets: cc, ports: usb.flatMap(byRef), flags: byRef({ ...ground, pins: ground.pins.slice(0, -1) }),
  });
  assert.deepEqual(first.errors ?? [], []);
  for (const n of usb) for (const p of n.pins) {
    assert.deepEqual([...new Set(f.symbols.filter(f.reachable(p)).map(s => s.net))], [n.net], p);
  }
  const second = await f.connect({ nets: [vbus,led], flags: [
    { net: 'GND', pin: 'D2.1' }, { net: 'VBUS_5V', pin: 'F1.2' }, { net: 'VBUS_5V', pin: 'R3.1' },
  ] });
  assert.deepEqual(second.errors ?? [], []);
  const hit = f.reachable('U2.5');
  for (const p of vbus.pins) assert.ok(hit(f.points[p]), p);
  for (const other of [...usb,ground]) for (const p of other.pins) assert.ok(!hit(f.points[p]), p);
});

test('readPhysicalPinGroups treats distinct sub-parts as one logical ref and still catches real duplicates', async () => {
  const comps = [
    { primitiveId: 'u8a', componentType: 'part', designator: 'U8', subPartName: 'LM358.1' },
    { primitiveId: 'u8b', componentType: 'part', designator: 'U8', subPartName: 'LM358.2' },
    { primitiveId: 'r1a', componentType: 'part', designator: 'R1' },
    { primitiveId: 'r1b', componentType: 'part', designator: 'R1' },
  ];
  const pinsByPid = {
    u8a: [{ pinNumber: '4', x: 100, y: 100, rotation: 270 }, { pinNumber: '1', x: 140, y: 120, rotation: 0 }],
    u8b: [{ pinNumber: '4', x: 300, y: 100, rotation: 270 }, { pinNumber: '7', x: 340, y: 120, rotation: 0 }],
    r1a: [{ pinNumber: '1', x: 500, y: 100, rotation: 0 }],
    r1b: [{ pinNumber: '1', x: 600, y: 100, rotation: 0 }],
  };
  const wires = [
    { primitiveId: 'w1', line: [100, 100, 100, 80] },
    { primitiveId: 'w2', line: [300, 100, 300, 80] },
  ];
  const bridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { name: 'P1', uuid: 'p1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ name: 'P1', uuid: 'p1' }];
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsByPid[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return wires;
      return [];
    },
  };
  const readback = await readPhysicalPinGroups(bridge, 'p1', ['U8', 'R1']);
  assert.equal(readback.refs.filter(r => r === 'U8').length, 1);
  assert.equal(readback.refs.filter(r => r === 'R1').length, 2);
  assert.equal(readback.groups['U8.4'], -1);
  assert.ok(Number.isInteger(readback.groups['U8.1:4']) && readback.groups['U8.1:4'] >= 0);
  assert.ok(Number.isInteger(readback.groups['U8.2:4']) && readback.groups['U8.2:4'] >= 0);
  assert.notEqual(readback.groups['U8.1:4'], readback.groups['U8.2:4']);
});

test('wall-free right/top draft desk allows flags and shared power rail above A4 top border without false crowding', async () => {
  const f = fixture({
    F1: [['1', 920, 900, 180], ['2', 990, 900, 0]],
    R3: [['2', 1070, 860, 270], ['1', 1070, 900, 90]],
    R2: [['2', 290, 890, 270], ['1', 290, 930, 90]],
  });
  const r = await f.connect({
    flags: [
      { net: 'VBUS_5V', pins: ['F1.2', 'R3.1'] },
      { net: 'GND', pin: 'R2.2' },
    ],
  });
  assert.deepEqual(r.errors ?? [], []);
  assert.equal((r.style_warnings ?? []).filter(w => w.includes('空间拥挤告警')).length, 0);
  const vbusFlags = f.symbols.filter(s => s.net === 'VBUS_5V');
  assert.equal(vbusFlags.length, 1, 'F1.2 + R3.1 should share one horizontal VBUS_5V rail on draft desk');
  assert.ok(f.reachable('F1.2')(f.points['R3.1']));
});

test('three-pin net with a short vertical edge attaches its label to the longer horizontal edge', async () => {
  const f = fixture({
    R1: [['2', 200, 325, 270], ['1', 200, 365, 90]],
    R2: [['1', 200, 300, 90], ['2', 200, 260, 270]],
    U1: [['3', 350, 300, 180]],
  });
  const r = await f.connect({ nets: [{ net: 'DIV_MID_NODE', show_label: true, pins: ['R1.2', 'R2.1', 'U1.3'] }] });
  assert.deepEqual(r.errors ?? [], []);
  assert.ok(f.reachable('R1.2')(f.points['U1.3']));
  assert.ok(
    f.wires.some(w => w.net === 'DIV_MID_NODE' && Math.abs(w.line[0] - w.line[2]) >= 100),
    `expected horizontal wire to carry DIV_MID_NODE, got ${JSON.stringify(f.wires)}`,
  );
});

test('re-labeling an already physically connected pin pair does not self-tap a 10-unit stub', async () => {
  const f = fixture(
    { R1: [['1', 200, 300, 0]], R2: [['1', 300, 300, 180]] },
    [{ primitiveId: 'w0', line: [200, 300, 300, 300] }],
  );
  const r = await f.connect({ wires: [{ from: 'R1.1', to: 'R2.1', net: 'SIG_A' }] });
  assert.deepEqual(r.errors ?? [], []);
  const added = f.wires.slice(1);
  assert.ok(added.every(w => {
    const segs = extractRawWireSegments(w.line);
    const first = segs[0][0], last = segs.at(-1)[1];
    return Math.hypot(first.x - 200, first.y - 300) <= 0.5 && Math.hypot(last.x - 300, last.y - 300) <= 0.5;
  }), `unexpected short self-tap stub: ${JSON.stringify(added)}`);
});

test('flag placement avoids overlapping a nearby 20-unit unrelated pin shank', async () => {
  // R1.2 points right at (390,490); J1 has a 20-unit vertical shell pin shank at x=415, y=480..500.
  // Default stub=20 would park the GND flag body across x=410..420 right on J1.0's pin shank.
  const f = fixture({
    R1: [['1', 350, 490, 180], ['2', 390, 490, 0]],
    J1: [['0', 415, 500, 90, 20], ['1', 415, 450, 270, 10]],
  });
  const r = await f.connect({ flags: [{ net: 'GND', pin: 'R1.2' }] });
  assert.deepEqual(r.errors ?? [], []);
  const fl = f.symbols.find(s => s.net === 'GND');
  assert.ok(fl);
  assert.ok(!(fl.x >= 405 && fl.x <= 425 && fl.y >= 475 && fl.y <= 505),
    `flag should avoid J1.0 20-unit pin shank at x=415, y=480..500, got (${fl.x},${fl.y})`);
});

test('T3 STG9_K cross-row 1480x860 route cruises through open inter-row alley with zero crossings', () => {
  const obs = [];
  const avoid = [];
  for (const [ox, oy] of [[180,1190],[780,1190],[1380,1190],[180,510],[780,510]]) {
    obs.push({ minX: ox-14, minY: oy-19, maxX: ox+14, maxY: oy+19 });
    obs.push({ minX: ox+146, minY: oy-29, maxX: ox+194, maxY: oy-11 });
    obs.push({ minX: ox+266, minY: oy-34, maxX: ox+294, maxY: oy-6 });
    obs.push({ minX: ox+76, minY: oy-204, maxX: ox+104, maxY: oy-176 });
    obs.push({ minX: ox+78, minY: oy-245, maxX: ox+102, maxY: oy-215 });
    obs.push({ minX: ox+268, minY: oy-75, maxX: ox+292, maxY: oy-45 });
    obs.push({ minX: ox+266, minY: oy+196, maxX: ox+294, maxY: oy+244 });
    obs.push({ minX: ox+266, minY: oy+286, maxX: ox+294, maxY: oy+334 });
    obs.push({ minX: ox+260, minY: oy+350, maxX: ox+300, maxY: oy+375 });
    avoid.push([{ x: ox, y: oy-20 }, { x: ox+150, y: oy-20 }]);
    avoid.push([{ x: ox+90, y: oy-20 }, { x: ox+90, y: oy-170 }]);
    avoid.push([{ x: ox+190, y: oy-20 }, { x: ox+260, y: oy-20 }]);
    avoid.push([{ x: ox+90, y: oy-210 }, { x: ox+90, y: oy-230 }]);
    avoid.push([{ x: ox+280, y: oy-40 }, { x: ox+280, y: oy-60 }]);
  }
  obs.push({ minX: 175.5, minY: 1238, maxX: 184.5, maxY: 1320 }); // STG6_OUT vertical port
  avoid.push(
    [{ x: 460, y: 1210 }, { x: 780, y: 1210 }],
    [{ x: 1060, y: 1210 }, { x: 1380, y: 1210 }],
    [{ x: 460, y: 530 }, { x: 780, y: 530 }],
    [{ x: 460, y: 1190 }, { x: 460, y: 1390 }],
    [{ x: 1060, y: 1190 }, { x: 1060, y: 1390 }],
    [{ x: 180, y: 1210 }, { x: 180, y: 1260 }],
  );
  const line = routeOrthogonalWire(
    { x: 180, y: 530, rotation: 90, hasPinDirection: true },
    { x: 1660, y: 1190, rotation: 90, hasPinDirection: true },
    {
      targetTrunkSegments: [[{ x: 1660, y: 1190 }, { x: 1660, y: 1390 }]],
      bodyObstacles: obs,
      avoidWireSegments: avoid,
      preferHorizontalForLabelWidth: 40,
    },
  );
  const segs = extractRawWireSegments(line);
  assert.ok(segs.length >= 2 && segs.length <= 5, `expected clean corridor route, got ${JSON.stringify(line)}`);
  // Must NOT fall back to the ugly x=920 center-sheet vertical slash!
  assert.ok(!segs.some(([a, b]) => a.x === 920 && b.x === 920), `must not use x=920 fallback: ${JSON.stringify(line)}`);
  // Must achieve zero interior crossings across existing stage wires
  for (const [a, b] of segs) {
    for (const [wa, wb] of avoid) {
      assert.ok(!segmentsCrossInterior(a, b, wa, wb), `unexpected crossing on ${JSON.stringify([a,b])} vs ${JSON.stringify([wa,wb])}`);
    }
  }
});

test('T3 vertical 40-unit STG7_LA omits rotated text and port-named STG11_OUT omits duplicate wire label', async () => {
  const f = fixture({
    LED7: [['1', 460, 1390, 270], ['2', 460, 1450, 90]],
    R39: [['2', 460, 1490, 270], ['1', 460, 1530, 90]],
    LED11: [['1', 1060, 710, 270], ['2', 1060, 770, 90]],
    Q26: [['3', 1060, 510, 90], ['1', 1040, 490, 180], ['2', 1060, 470, 270]],
  });
  const r = await f.connect({
    nets: [
      { net: 'STG7_LA', pins: ['LED7.2', 'R39.2'] },
      { net: 'STG11_OUT', pins: ['Q26.3', 'LED11.1'] },
    ],
    ports: [{ net: 'STG11_OUT', pin: 'Q26.3', dir: 'OUT' }],
  });
  assert.deepEqual(r.errors ?? [], []);
  assert.ok(f.reachable('LED7.2')(f.points['R39.2']));
  assert.ok(f.reachable('Q26.3')(f.points['LED11.1']));
  assert.ok(!f.wires.some(w => w.net === 'STG7_LA'), `40-unit vertical STG7_LA should omit oversized rotated label`);
  assert.ok(!f.wires.some(w => w.net === 'STG11_OUT'), `STG11_OUT wire already named by NetPort should omit duplicate wire label`);
  assert.ok(f.symbols.some(s => s.net === 'STG11_OUT' && s.componentType === 'netport'));
});

test('T1 SEED_BASE_NODE multi-segment local tie omits crowded label overlapping C7 body/text', async () => {
  const f = fixture({
    R9: [['2', 1340, 660, 270], ['1', 1340, 700, 90]],
    C7: [['1', 1420, 740, 90], ['2', 1420, 710, 270]],
    Q5: [['3', 1500, 720, 90], ['1', 1480, 700, 180], ['2', 1500, 680, 270]],
  });
  const r = await f.connect({
    nets: [{ net: 'SEED_BASE_NODE', pins: ['Q5.1', 'R9.1', 'C7.2'] }],
  });
  assert.deepEqual(r.errors ?? [], []);
  assert.ok(f.reachable('Q5.1')(f.points['R9.1']), 'Q5.1 must reach R9.1');
  assert.ok(f.reachable('Q5.1')(f.points['C7.2']), 'Q5.1 must reach C7.2');
  assert.ok(!f.wires.some(w => w.net === 'SEED_BASE_NODE'),
    `14-char SEED_BASE_NODE on tight 70u jog beside C7 must omit colliding label`);
});

test('T1 shunt protection row D1(TVS)+C1+C2 with 10-unit Δy shares one VBUS_5V flag rail', async () => {
  const f = fixture({
    D1: [['2', 460, 1220, 270], ['1', 460, 1250, 90]],
    C1: [['2', 560, 1220, 270], ['1', 560, 1260, 90]],
    C2: [['2', 660, 1230, 270], ['1', 660, 1260, 90]],
  });
  const r = await f.connect({
    flags: [{ net: 'VBUS_5V', pins: ['D1.1', 'C1.1', 'C2.1'], type: 'VCC' }],
  });
  assert.deepEqual(r.errors ?? [], []);
  const vbusFlags = f.symbols.filter(s => s.componentType === 'netflag' && s.net === 'VBUS_5V');
  assert.equal(vbusFlags.length, 1, `D1+C1+C2 shunt row should coalesce to 1 shared VBUS_5V flag, got ${vbusFlags.length}`);
  assert.ok(f.reachable('D1.1')(f.points['C1.1']) && f.reachable('D1.1')(f.points['C2.1']),
    'all 3 shunt pins must be physically bridged onto the shared VBUS_5V rail');
});

test('T1 merged unnamed wire reports wire_segments_written and merge notice so Agent never double-draws', async () => {
  const f = fixture({
    D1: [['2', 460, 1220, 270], ['1', 460, 1250, 90]],
    C1: [['2', 560, 1220, 270], ['1', 560, 1260, 90]],
    C2: [['2', 660, 1230, 270], ['1', 660, 1260, 90]],
  });
  const origCall = f.bridge.callEda;
  f.bridge.callEda = async (m, a = []) => {
    const res = await origCall(m, a);
    if (m === 'sch_PrimitiveWire.create') {
      return { ...(res || {}), primitiveId: 'merged_vbus_trunk' };
    }
    return res;
  };
  const r = await f.connect({
    nets: [{ pins: ['D1.1', 'C1.1', 'C2.1'] }],
  });
  assert.deepEqual(r.errors ?? [], []);
  assert.equal(r.created.wires, 1);
  assert.ok((r.created.wire_segments_written ?? 0) >= 2, `expected wire_segments_written >= 2, got ${JSON.stringify(r.created)}`);
  assert.ok((r.style_corrections ?? []).some(s => s.includes('导线自动合并')),
    `expected merge notice in style_corrections: ${JSON.stringify(r.style_corrections)}`);
});
