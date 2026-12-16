import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'pcb-m5c' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const { createPcbLayout } = await use('layoutService');
const { capture } = await use('pcbCapture');
const { apply } = await use('pcbApply');
const { auditClearanceWithRustWorker, shutdownRustWorker } = await use('rustCoreBridge');
const { buildRelaxedProposal } = await use('relaxedPlan');
const { measure } = await use('placementQuality');
const { clearNetlistCache, queryNetlist } = await loader.import(
  '../src/tools/edaInspectService.ts',
  import.meta.url,
);

test.after(() => {
  shutdownRustWorker();
});

function makeRelaxedFixture() {
  const state = {
    project: 'p-rel',
    pcb: 'pcb-rel',
    tab: 't-rel',
    selection: ['U1'],
    parts: [
      { id: 'U1', x: 0, y: 0, rot: 0, n1: 'SIG1', n2: 'SIG2', w: 220, h: 220, locked: false, group: 0 },
      { id: 'C1', x: 1850, y: 0, rot: 0, n1: 'SIG1', n2: 'GND', w: 50, h: 26, locked: false, group: 0 },
      { id: 'C2', x: 1960, y: 0, rot: 0, n1: 'SIG1', n2: 'GND', w: 110, h: 60, locked: false, group: 0 },
      { id: 'R1', x: 1850, y: 120, rot: 0, n1: 'SIG2', n2: 'GND', w: 60, h: 30, locked: false, group: 0 },
    ],
    log: [],
    snapshot: null,
  };
  let seq = 0;

  const partBox = (p) => {
    const hw = (p.rot % 180 ? p.h : p.w) / 2;
    const hh = (p.rot % 180 ? p.w : p.h) / 2;
    return { left: p.x - hw, right: p.x + hw, bottom: p.y - hh, top: p.y + hh };
  };
  const pinPos = (p, i) => {
    const off = i === 0 ? -p.w * 0.35 : p.w * 0.35;
    const rad = (p.rot * Math.PI) / 180;
    const x = p.x + Math.round(off * Math.cos(rad));
    const y = p.y + Math.round(off * Math.sin(rad));
    return { x, y, net: i === 0 ? p.n1 : p.n2, num: String(i + 1) };
  };
  const docSource = () =>
    [
      `{"type":"DOCHEAD"}||{"uuid":"${state.pcb}","docType":"PCB","seq":${++seq}}|`,
      ...state.parts.map(
        (p) =>
          `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":${p.group},"partitionId":"","locked":${p.locked},"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.id}\\"}"}}|`,
      ),
    ].join('\n');

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: state.project,
        uuid: state.pcb,
        tabId: state.tab,
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({ uuid: state.pcb, parentProjectUuid: state.project }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => state.selection.slice(),
    },
    sys_FileManager: { getDocumentSource: async () => docSource() },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => 'edge',
          getState_LineWidth: () => 10,
          getState_Polygon: () => ({ getSource: () => ['R', -1500, 1500, 3000, 3000, 0, 0] }),
        },
      ],
    },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        state.parts.map((p) => ({
          getState_PrimitiveId: () => p.id,
          getState_Designator: () => p.id,
          getState_Name: () => p.id,
          getState_Layer: () => 1,
          getState_Rotation: () => p.rot,
          getState_X: () => p.x,
          getState_Y: () => p.y,
          getState_PrimitiveLock: () => p.locked,
          getState_AddIntoBom: () => true,
          getState_UniqueId: () => p.id,
          getState_Pads: () => [
            { primitiveId: 'p1', padNumber: '1', net: p.n1 },
            { primitiveId: 'p2', padNumber: '2', net: p.n2 },
          ],
        })),
      get: async (id) => {
        const p = state.parts.find((c) => c.id === id);
        if (!p) return null;
        return {
          getState_PrimitiveId: () => p.id,
          getState_Designator: () => p.id,
          getState_PrimitiveLock: () => p.locked,
          getState_Layer: () => 1,
          getState_Rotation: () => p.rot,
          getState_X: () => p.x,
          getState_Y: () => p.y,
        };
      },
      modify: async (id, patch) => {
        const p = state.parts.find((c) => c.id === id);
        state.log.push(id);
        p.x = patch.x;
        p.y = patch.y;
        if (patch.rotation !== undefined) p.rot = patch.rotation;
      },
    },
    pcb_Primitive: {
      findPrimitives: async () => {
        const items = [
          {
            primitiveId: 'edge',
            type: 'Polyline',
            layerId: 11,
            net: '',
            locked: false,
            bbox: { left: -1505, right: 1505, bottom: -1505, top: 1505 },
          },
        ];
        for (const p of state.parts) {
          items.push({
            primitiveId: p.id,
            type: 'Component',
            layerId: 1,
            net: '',
            locked: p.locked,
            bbox: partBox(p),
          });
          for (const i of [0, 1]) {
            const pin = pinPos(p, i);
            items.push({
              primitiveId: `${p.id}p${i + 1}`,
              componentId: p.id,
              type: 'ComponentPad',
              layerId: 1,
              net: pin.net,
              locked: p.locked,
              bbox: { left: pin.x - 10, right: pin.x + 10, bottom: pin.y - 10, top: pin.y + 10 },
            });
          }
        }
        return { total: items.length, items, hasMore: false };
      },
    },
    pcb_Document: {
      beginCommandGroup: async () => {
        state.snapshot = structuredClone(state.parts);
        state.log.push('begin');
        return { groupId: 'g-rel' };
      },
      commitCommandGroup: async () => {
        state.log.push('commit');
        return true;
      },
      rollbackCommandGroup: async () => {
        state.parts = structuredClone(state.snapshot);
        state.log.push('rollback');
        return true;
      },
    },
  };

  const cli = {
    async callCliCommand(cmd, args) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'gui', status: 'alive', headless: false, title: 'Board' }];
      }
      if (cmd === 'invoke') {
        if (args.code.includes('piLayout.capture(')) return capture(eda, args.args);
        if (args.code.includes('piLayout.apply(')) return apply(eda, args.args);
      }
      throw new Error(`Unexpected CLI cmd: ${cmd}`);
    },
  };

  return { state, service: createPcbLayout(cli, (fn) => fn()) };
}

test('M3: Rust relaxed layout engine solves, preserves mode across toggle, toggles relaxed<->compact, and confirms cleanly to EasyEDA Pro', async () => {
  const { state, service } = makeRelaxedFixture();

  const initial = await service({
    action: 'preview',
    session: 'gui',
    compare: true,
    discover: true,
    layoutMode: 'relaxed',
  });
  assert.equal(initial.layoutMode, 'relaxed');
  assert.ok(initial.relaxedMetrics);
  // Parallel C1/C2 on SIG1 appear in scope.links awaiting confirmation; toggle them in and confirm relaxed mode persists
  const t1 = await service({ action: 'toggle', ticket: initial.ticket, ref: 'C1' });
  const relaxed = await service({ action: 'toggle', ticket: t1.ticket, ref: 'C2' });
  assert.equal(relaxed.layoutMode, 'relaxed');
  assert.ok(relaxed.relaxedMetrics);
  assert.equal(relaxed.review.moves.length, 3);
  assert.equal(relaxed.relaxedMetrics.crossings, 0);

  // Verify small HF cap C1 is closer to U1 than bulk cap C2 on the shared net SIG1
  const c1Move = relaxed.review.moves.find((m) => m.ref === 'C1');
  const c2Move = relaxed.review.moves.find((m) => m.ref === 'C2');
  assert.ok(c1Move && c2Move);
  assert.ok(c1Move.mm <= c2Move.mm + 0.2, `expected small C1 (${c1Move.mm}mm) <= bulk C2 (${c2Move.mm}mm)`);

  // Both ticket reuse and undo must recover the same relaxed guides and poses.
  assert.deepEqual(service.getTicketContext(relaxed.ticket).review, relaxed.review);
  const edit = await service({
    action: 'adjust', stage: true, ticket: relaxed.ticket,
    edit: { kind: 'move', ref: 'C2', rightMm: 1, upMm: 0 },
  });
  const undo = await service({ action: 'adjust', stage: true, ticket: edit.ticket, edit: { kind: 'undo' } });
  assert.deepEqual(undo.review, relaxed.review);

  // Instant switch to compact on existing snapshot (no recapture!)
  const compact = await service({
    action: 'setLayoutMode',
    ticket: undo.ticket,
    layoutMode: 'compact',
  });
  assert.equal(compact.layoutMode, 'compact');
  assert.equal(compact.review.moves.length, 3);

  // Switch back to relaxed and confirm real write to EasyEDA Pro!
  const relaxedAgain = await service({
    action: 'setLayoutMode',
    ticket: compact.ticket,
    layoutMode: 'relaxed',
  });
  assert.equal(relaxedAgain.layoutMode, 'relaxed');

  state.selection = []; // user deselected in EasyEDA Pro
  const receipt = await service({
    action: 'confirm',
    ticket: relaxedAgain.ticket,
    choice: relaxedAgain.translation ? 'best' : undefined,
  });
  assert.equal(receipt.count, 3);
  assert.equal(state.log[0], 'begin');
  assert.equal(state.log.at(-1), 'commit');
});

test('M3: Rust clearance auditor detects overlap and returns exact 10-mil free-slot offsets via persistent worker', async () => {
  const conflicts = await auditClearanceWithRustWorker({
    usable: { minXNm: -10_000_000, minYNm: -10_000_000, maxXNm: 10_000_000, maxYNm: 10_000_000 },
    gapNm: 300_000,
    gridNm: 50_800,
    fixed: [
      { label: 'U1', bounds: { minXNm: -2_000_000, minYNm: -2_000_000, maxXNm: 2_000_000, maxYNm: 2_000_000 } },
    ],
    obstacles: [],
    parts: [
      {
        ref: 'C1',
        envelope: { minXNm: 1_900_000, minYNm: -300_000, maxXNm: 2_900_000, maxYNm: 300_000 },
        solid: { minXNm: 1_900_000, minYNm: -300_000, maxXNm: 2_900_000, maxYNm: 300_000 },
      },
    ],
  });
  assert.ok(conflicts);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].ref, 'C1');
  assert.ok(conflicts[0].collidesWith.includes('U1'));
  assert.ok(conflicts[0].nearestFreeOffsetsMm.length >= 1);
});

test('M3+: Rust relaxed layout rotates MLCC canTurnCap vertical on bottom edge, aligns inner edges flush, and has mixedAxes === 0', async () => {
  const mkRect = (cx, cy, hw, hh) => ({
    minXNm: cx - hw,
    minYNm: cy - hh,
    maxXNm: cx + hw,
    maxYNm: cy + hh,
  });
  const mkTwoPin = (id, ref, cx, cy, n1, n2, silkOffsetNm = 0) => {
    const hw = 700_000;
    const hh = 400_000;
    const frame = {
      minXNm: cx - hw + silkOffsetNm,
      minYNm: cy - hh,
      maxXNm: cx + hw + silkOffsetNm,
      maxYNm: cy + hh,
    };
    return {
      id,
      ref,
      name: ref.startsWith('C') ? '100nF' : '100R',
      layer: 1,
      rotation: 0,
      fixed: false,
      addIntoBom: true,
      xNm: cx,
      yNm: cy,
      frame,
      bounds: frame,
      pins: [
        { id: `${id}-1`, number: '1', net: n1, layer: 1, xNm: cx - 450_000, yNm: cy, bounds: mkRect(cx - 450_000, cy, 180_000, 220_000) },
        { id: `${id}-2`, number: '2', net: n2, layer: 1, xNm: cx + 450_000, yNm: cy, bounds: mkRect(cx + 450_000, cy, 180_000, 220_000) },
      ],
    };
  };

  const anchor = {
    id: 'IC1',
    ref: 'CODER',
    name: 'CODER',
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: 0,
    yNm: 0,
    frame: mkRect(0, 0, 3_500_000, 3_500_000),
    bounds: mkRect(0, 0, 3_500_000, 3_500_000),
    pins: [
      { id: 'ic-1', number: '1', net: 'S1', layer: 1, xNm: -2_000_000, yNm: -3_300_000, bounds: mkRect(-2_000_000, -3_300_000, 150_000, 200_000) },
      { id: 'ic-2', number: '2', net: 'ADC_Q-', layer: 1, xNm: -700_000, yNm: -3_300_000, bounds: mkRect(-700_000, -3_300_000, 150_000, 200_000) },
      { id: 'ic-3', number: '3', net: 'ADC_Q+', layer: 1, xNm: 700_000, yNm: -3_300_000, bounds: mkRect(700_000, -3_300_000, 150_000, 200_000) },
      { id: 'ic-4', number: '4', net: 'S4', layer: 1, xNm: 2_000_000, yNm: -3_300_000, bounds: mkRect(2_000_000, -3_300_000, 150_000, 200_000) },
    ],
  };

  // C85 & C88 have a 60 nm MLCC silkscreen offset (triggering canTurnCap, NOT strict canTurn!)
  // R22 & R21 are a horizontal resistor pair on ADC_Q- / ADC_Q+ that must stand vertical side-by-side.
  const c85 = mkTwoPin('c85', 'C85', 22_000_000, 0, 'S1', 'GND', 60);
  const c88 = mkTwoPin('c88', 'C88', 22_000_000, 2_000_000, 'S4', 'GND', 60);
  const r22 = mkTwoPin('r22', 'R22', 22_000_000, 4_000_000, 'ADC_Q-', 'GND', 0);
  const r21 = mkTwoPin('r21', 'R21', 22_000_000, 6_000_000, 'ADC_Q+', 'GND', 0);

  const scene = {
    target: { project: 'p1', pcb: 'b1', tab: 't1' },
    selected: ['IC1', 'c85', 'c88', 'r22', 'r21'],
    board: mkRect(0, 0, 18_000_000, 18_000_000),
    outlineId: 'out',
    silk: [],
    obstacles: [],
    parts: [anchor, c85, c88, r22, r21],
  };

  const built = await buildRelaxedProposal(scene, []);
  assert.ok(built, 'relaxed proposal built');
  assert.equal(built.plan.moves.length, 4);

  const q = measure(scene, built.plan);
  assert.equal(q.crossings, 0, 'zero flyline crossings');
  assert.equal(q.mixedAxes, 0, 'all bottom-edge parts share the exact vertical orientation');

  // Verify C85 and C88 actually rotated 90/270 deg (NOT stuck horizontal!)
  for (const ref of ['C85', 'C88', 'R22', 'R21']) {
    const m = built.plan.moves.find((x) => x.ref === ref);
    assert.ok(m, `move present for ${ref}`);
    assert.ok(m.turn === 90 || m.turn === 270, `expected ${ref} rotated vertical, got turn=${m.turn}`);
  }
});

test('relaxed reserves the off-centre QFN pair and bridge before placing capacitor banks', async () => {
  const { drawing } = await use('layoutService');
  const { inspectEdit } = await use('placementEdit');
  const { previewCopperMaterialized } = await use('copperPreview3D');
  const { peripheralScope } = await use('peripheralScope');
  const box = (x, y, w, h) => ({ minXNm: x - w, maxXNm: x + w, minYNm: y - h, maxYNm: y + h });
  const pad = (ref, number, net, xNm, yNm, w, h) => ({
    id: ref + '.' + number, number: String(number), layer: 1, net, xNm, yNm, bounds: box(xNm, yNm, w, h),
  });
  const body = (ref, xNm, bounds, pins) => ({
    ref, id: ref, name: ref[0], layer: 1, xNm, yNm: 0, rotation: 0, addIntoBom: true, fixed: false,
    bounds, frame: bounds, pins,
  });
  const anchor = body('CODER', 0, box(0, 0, 3_780_000, 4_190_000),
    ['AGND', '$2N45', 'ADC_Q-', 'ADC_Q+', '$2N43', 'AGND'].map((net, i) =>
      pad('CODER', i + 2, net, -2_250_000 + i * 500_000, -3_427_476, 140_005, 349_999)));
  const parts = [anchor];
  function add(ref, a, b, halfWidth = 837_000) {
    const x = 35_000_000 + parts.length * 5_000_000;
    parts.push(body(ref, x, box(x, 0, 1_517_000, halfWidth), [
      pad(ref, 1, a, x - 700_000, 0, 400_000, 450_000),
      pad(ref, 2, b, x + 700_000, 0, 400_000, 450_000),
    ]));
  }
  add('R22', 'OUT-', 'ADC_Q-', 737_000);
  add('R21', 'OUT+', 'ADC_Q+', 737_000);
  add('C29', 'ADC_Q-', 'ADC_Q+');
  add('C30', 'OUT-', 'TAIL-');
  add('C28', 'OUT+', 'TAIL+');
  for (const [head, first, last, net] of [['C85', 'C83', 'C84', '$2N45'], ['C88', 'C86', 'C87', '$2N43']]) {
    add(head, net, 'AGND');
    add(first, net, 'AGND', 1_250_000);
    add(last, net, 'AGND', 1_250_000);
  }
  const scene = {
    selected: ['CODER'], parts, board: box(0, 0, 30_000_000, 30_000_000), obstacles: [],
    assembly: [{ ref: 'CODER', edges: [1, 1, 1, 1] }],
  };
  const toggled = peripheralScope(scene, []).scope.links.filter(l => !l.active).map(l => l.ref);
  const built = await buildRelaxedProposal(scene, toggled);
  assert.equal(built.plan.moves.length, 8);
  const guides = inspectEdit(scene, built.plan, [], []);
  assert.deepEqual(guides.unresolved, []);
  assert.equal(guides.channels[0].bridge.ref, 'C29');
  assert.deepEqual(built.channels, guides.channels);
  const view = drawing(scene, built.plan, guides);
  for (const [ref, net] of [['R22', 'ADC_Q-'], ['R21', 'ADC_Q+']]) {
    const move = view.moves.find(m => m.ref === ref);
    const local = view.routes.find(r => r.kind === 'local' && r.ref === ref);
    assert.equal(local.reason, undefined);
    assert.deepEqual(local.points.at(-1), { xNm: move.x, yNm: move.y });
    assert.ok(!view.routes.some(r => r.kind === 'exit' && r.net === net));
    assert.ok(view.routes.some(r => r.kind === 'exit' && r.ref === ref && !r.reason));
  }
  const evidence = {
    pads: parts.flatMap(b => b.pins.map(p => p.id)), lines: [], nets: anchor.pins.map(p => p.net),
    rules: { width: 254000, minWidth: 100000, maxWidth: 500000, pad: 152002, track: 101999, edge: 299720, other: 152002 },
  };
  const copper = await previewCopperMaterialized(scene, built.plan, view, evidence);
  assert.equal(copper.engine, 'rust-3d');
  assert.deepEqual(copper.segments.filter(s => s.status === 'unsupported'), []);
  for (const [from, to] of [['3', 'C85'], ['4', 'R22'], ['5', 'R21'], ['6', 'C88']]) {
    const segment = copper.segments.find(s => s.fromRef === 'CODER' && s.fromPin === from && s.toRef === to);
    const m = view.moves.find(m => m.ref === to);
    assert.deepEqual(segment.points[0], { xNm: m.tx, yNm: m.ty });
    assert.deepEqual(segment.points.at(-1), { xNm: m.x, yNm: m.y });
  }
  for (const [a, b] of [['C85', 'C83'], ['C88', 'C86']]) {
    assert.ok(copper.segments.some(s => s.fromRef === a && s.toRef === b));
  }
  const restricted = await previewCopperMaterialized(scene, built.plan, view, {
    ...evidence, nets: evidence.nets.filter(n => n !== 'ADC_Q-'), pads: evidence.pads.filter(p => p !== 'R21.2'),
  });
  const adc = restricted.segments.filter(s => s.net.startsWith('ADC_Q'));
  assert.equal(adc.length, 2);
  assert.ok(adc.every(s => s.status === 'unsupported'));
  assert.match(adc.find(s => s.toRef === 'R22').reason, /差分/);
  assert.match(adc.find(s => s.toRef === 'R21').reason, /焊盘/);
});

test('eda_netlist_query falls back seamlessly to live PCB components & PCB JSON netlist on PCB tab', async () => {
  // Case 1: PCB live components fallback when sch_Netlist fails on documentType === 3
  clearNetlistCache();
  const bridgeComps = {
    supportsCli: () => true,
    callEda: async (method) => {
      if (method === 'sch_Netlist.getNetlist') throw new Error('not a schematic tab');
      return null;
    },
    evalScript: async () => ({
      ok: true,
      mode: 'pcb_components',
      projectId: 'proj-coder',
      pcbName: 'MainBoard',
      components: [
        {
          uniqueId: 'u-coder',
          designator: 'CODER',
          name: 'AK4621',
          value: 'AK4621',
          footprint: 'QFN-48',
          addIntoBom: true,
          pins: [
            { number: '10', name: '', net: '$2N45' },
            { number: '11', name: '', net: 'ADC_Q-' },
          ],
        },
        {
          uniqueId: 'u-r22',
          designator: 'R22',
          name: '100R',
          value: '100R',
          footprint: 'R0402',
          addIntoBom: true,
          pins: [
            { number: '1', name: '', net: 'ADC_Q-' },
            { number: '2', name: '', net: '$1N145' },
          ],
        },
      ],
    }),
  };

  const res1 = await queryNetlist(bridgeComps, {
    designators: ['CODER'],
    detail: 'full',
    include_neighbors: true,
    refresh: true,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.netlist_source, 'pcb_components');
  assert.equal(res1.pcb, 'MainBoard');
  assert.equal(res1.components_matched, 1);
  assert.equal(res1.components[0].page, 'PCB:MainBoard');
  const adcPin = res1.components[0].pins.find((p) => p.net === 'ADC_Q-');
  assert.ok(adcPin);
  assert.ok(adcPin.connected_to.includes('R22.1'));

  // Case 2: PCB JLCEDA JSON netlist fallback (preserves pin names!)
  clearNetlistCache();
  const bridgeJson = {
    supportsCli: () => true,
    callEda: async () => null,
    evalScript: async () => ({
      ok: true,
      mode: 'pcb_netlist',
      projectId: 'proj-coder',
      pcbName: 'MainBoard',
      raw: JSON.stringify({
        projectId: 'proj-coder',
        components: {
          'u-coder': {
            props: { Designator: 'CODER', Value: 'AK4621', 'Add into BOM': 'Yes' },
            pinInfoMap: { '11': { number: '11', name: 'AINL-', net: 'ADC_Q-' } },
          },
          'u-r22': {
            props: { Designator: 'R22', Value: '100R', 'Add into BOM': 'Yes' },
            pinInfoMap: {
              '1': { number: '1', name: '1', net: 'ADC_Q-' },
              '2': { number: '2', name: '2', net: '$1N145' },
            },
          },
        },
      }),
    }),
  };
  const res2 = await queryNetlist(bridgeJson, {
    designators: ['CODER'],
    detail: 'full',
    include_neighbors: true,
    refresh: true,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.netlist_source, 'pcb_netlist');
  assert.equal(res2.components[0].pins[0].name, 'AINL-');
  clearNetlistCache();
});

test('Unified topology: detectLocalFilterClusters captures 1R+1C, 1R+3C and 2C banks in HF-cap-first order', async () => {
  const { detectLocalFilterClusters } = await use('signalGroups');
  const mkBox = (w, h) => ({ minXNm: -w / 2, minYNm: -h / 2, maxXNm: w / 2, maxYNm: h / 2 });
  const mkPart = (id, ref, name, w, h, n1, n2) => ({
    id,
    ref,
    name,
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: 0,
    yNm: 0,
    frame: mkBox(w, h),
    bounds: mkBox(w, h),
    pins: [
      { id: `${id}-1`, number: '1', net: n1, layer: 1, xNm: 0, yNm: 0, bounds: mkBox(200_000, 200_000) },
      { id: `${id}-2`, number: '2', net: n2, layer: 1, xNm: 0, yNm: 0, bounds: mkBox(200_000, 200_000) },
    ],
  });
  const anchor = {
    id: 'ic',
    ref: 'CODER',
    name: 'AK4621',
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: 0,
    yNm: 0,
    frame: mkBox(7_000_000, 7_000_000),
    bounds: mkBox(7_000_000, 7_000_000),
    pins: [
      { id: 'ic-1', number: '1', net: '$T1', layer: 1, xNm: 0, yNm: 0, bounds: mkBox(200_000, 200_000) },
      { id: 'ic-2', number: '2', net: '$2N45', layer: 1, xNm: 0, yNm: 0, bounds: mkBox(200_000, 200_000) },
      { id: 'ic-3', number: '3', net: '$VCOM', layer: 1, xNm: 0, yNm: 0, bounds: mkBox(200_000, 200_000) },
    ],
  };
  const c89 = mkPart('c89', 'C89', '100nF', 1_000_000, 600_000, '$T1', 'AGND');
  const r32 = mkPart('r32', 'R32', '10R', 1_600_000, 900_000, '$T1', 'A3V3');
  const c85 = mkPart('c85', 'C85', '100nF', 1_200_000, 700_000, '$2N45', 'AGND');
  const c83 = mkPart('c83', 'C83', '10uF', 2_800_000, 1_800_000, '$2N45', 'AGND');
  const c84 = mkPart('c84', 'C84', '10uF', 3_000_000, 1_900_000, '$2N45', 'AGND');
  const r30 = mkPart('r30', 'R30', '10R', 1_600_000, 900_000, '$2N45', 'A5V_QSD');
  const c95 = mkPart('c95', 'C95', '100nF', 1_200_000, 700_000, '$VCOM', 'AGND');
  const c94 = mkPart('c94', 'C94', '10uF', 2_800_000, 1_800_000, '$VCOM', 'AGND');
  const allParts = [anchor, c89, r32, c85, c83, c84, r30, c95, c94];
  const byNet = new Map();
  for (const body of allParts) {
    for (const pin of body.pins) {
      const list = byNet.get(pin.net) ?? [];
      list.push({ body, pin });
      byNet.set(pin.net, list);
    }
  }
  const activeIds = new Set(allParts.filter((p) => p !== anchor).map((p) => p.id));
  const clusters = detectLocalFilterClusters(byNet, anchor, activeIds);
  assert.equal(clusters.length, 3);
  const t1 = clusters.find((c) => c.net === '$T1');
  const n45 = clusters.find((c) => c.net === '$2N45');
  const vcom = clusters.find((c) => c.net === '$VCOM');
  assert.deepEqual(t1?.orderedIds, ['c89', 'r32']);
  assert.deepEqual(n45?.orderedIds, ['c85', 'c83', 'c84', 'r30']);
  assert.deepEqual(vcom?.orderedIds, ['c95', 'c94']);
});

test('renderSchematicPage supports zero-tab-switch ref auto-crop from PCB tab', async () => {
  const { renderSchematicPage } = await loader.import('../src/tools/edaInspectService.ts', import.meta.url);
  let openedTab = false;
  let capturedRegion = null;
  const fakePngBase64 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64').toString('base64');

  const bridge = {
    callEda: async (method, args) => {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pcb-tab-1', documentType: 3 };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return null;
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-audio', name: 'P3_Audio_Codec', parentSchematicName: 'Schematic1' }];
      }
      if (method === 'dmt_Project.getCurrentProjectInfo') return { uuid: 'proj-sdr' };
      if (method === 'dmt_Schematic.getAllSchematicsInfo') {
        return [{ name: 'Schematic1', page: [{ uuid: 'pg-audio', name: 'P3_Audio_Codec' }] }];
      }
      if (method === 'sch_Document.getElementsInRegion') {
        return {
          ok: true,
          value: [
            { type: 'Component', primitiveId: 'e-coder', designator: 'CODER', x: 1000, y: 800, bbox: { minX: 900, minY: 650, maxX: 1100, maxY: 950 } },
            { type: 'Component', primitiveId: 'e-r30', designator: 'R30', x: 700, y: 780, bbox: { minX: 660, minY: 750, maxX: 740, maxY: 810 } },
            { type: 'Component', primitiveId: 'e-far', designator: 'R99', x: 4000, y: 3000, bbox: { minX: 3960, minY: 2970, maxX: 4040, maxY: 3030 } },
          ],
        };
      }
      if (method === 'sch_SourcePin.getGeometry') {
        return { ok: true, value: { pins: [{ x: 880, y: 780 }, { x: 1120, y: 820 }] } };
      }
      if (method === 'sch_Document.renderRegion') {
        capturedRegion = args[0].region;
        return { ok: true, value: { __edaBlob: true, mimeType: 'image/jpeg', base64: fakePngBase64 } };
      }
      if (method === 'dmt_EditorControl.openDocument') {
        openedTab = true;
      }
      return null;
    },
  };

  const res = await renderSchematicPage(bridge, {
    ref: 'CODER',
    neighbor_refs: ['R30', 'R99'],
    width: 1600,
  });
  assert.equal(res.ok, true);
  assert.equal(openedTab, false, 'ref auto-crop must NOT switch away from active PCB tab');
  assert.equal(res.resolved_ref, 'CODER');
  assert.equal(res.page, 'P3_Audio_Codec');
  assert.deepEqual(res.resolved_neighbors, ['R30'], 'distant R99 excluded so zoom stays sharp');
  assert.ok(capturedRegion && capturedRegion.minX < 660 && capturedRegion.maxX > 1120);

  // Also verify tolerant fallback: if model only passes `neighbor_refs` without `ref`, still succeeds on 1st call!
  const resFallback = await renderSchematicPage(bridge, {
    neighbor_refs: ['R30', 'CODER'],
    width: 1600,
  });
  assert.equal(resFallback.ok, true);
  assert.equal(openedTab, false);
  assert.equal(resFallback.resolved_ref, 'R30');
});
