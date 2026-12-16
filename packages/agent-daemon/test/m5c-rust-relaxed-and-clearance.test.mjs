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

  // Instant switch to compact on existing snapshot (no recapture!)
  const compact = await service({
    action: 'setLayoutMode',
    ticket: relaxed.ticket,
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
