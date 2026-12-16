import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'pcb-m4d' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const { createPcbLayout } = await use('layoutService');
const { capture } = await use('pcbCapture');
const { apply } = await use('pcbApply');
const { copper } = await use('pcbCopperCapture');

function makeFixture() {
  const state = {
    project: 'p1',
    pcb: 'pcb1',
    tab: 't1',
    selection: ['U1'],
    parts: [
      { id: 'U1', x: 0, y: 0, rot: 0, n1: 'SIG1', n2: 'SIG2', w: 200, h: 200, locked: false, group: 0 },
      { id: 'R1', x: 1800, y: 0, rot: 0, n1: 'SIG1', n2: 'GND', w: 60, h: 30, locked: false, group: 0 },
      { id: 'C1', x: 1950, y: 0, rot: 0, n1: 'SIG2', n2: 'GND', w: 60, h: 30, locked: false, group: 0 },
      { id: 'R9', x: -1200, y: 800, rot: 0, n1: 'OTHER1', n2: 'OTHER2', w: 60, h: 30, locked: false, group: 0 },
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
    sys_FileManager: {
      getDocumentSource: async () => docSource(),
    },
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
      getAllPinsByPrimitiveId: async (id) => {
        const p = state.parts.find((c) => c.id === id);
        if (!p) return [];
        return [0, 1].map((i) => {
          const pin = pinPos(p, i);
          return {
            getState_PrimitiveId: () => `${p.id}p${i + 1}`,
            getState_PadNumber: () => pin.num,
            getState_Net: () => pin.net,
            getState_Layer: () => 1,
            getState_X: () => pin.x,
            getState_Y: () => pin.y,
            getState_Hole: () => null,
            getState_SpecialPad: () => [],
            getState_Rotation: () => 0,
            getState_Pad: () => ['RECT', 20, 20],
          };
        });
      },
      modify: async (id, patch) => {
        const p = state.parts.find((c) => c.id === id);
        assert.ok(p);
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
    pcb_PrimitiveLine: { getAll: async () => [] },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({
        config: {
          Physics: {
            Track: { default: { isSetDefault: true, unit: 'mm', form: { status: 1, data: { 1: { minValue: 0.1, defaultValue: 0.15, maxValue: 1 } } } } },
          },
          Spacing: {
            'Safe Spacing': {
              default: {
                isSetDefault: true,
                unit: 'mm',
                status: 0,
                column: ['Track'],
                row: ['SMD Pad', 'Track', 'Board Outline'],
                tables: { 1: { status: 1, content: [[0.15], [0.12], [0.3]] } },
              },
            },
          },
        },
      }),
      getNetByNetRules: async () => ({ 'Safe Spacing': [], 'Creepage Distance': [] }),
      getRegionRules: async () => [],
      getAllNetClasses: async () => [],
      getAllEqualLengthNetGroups: async () => [],
      getAllPadPairGroups: async () => [],
      getAllDifferentialPairs: async () => [],
      getNetRules: async () => [
        { type: 'net', name: 'SIG1', Track: 'default', 'Safe Spacing': 'default' },
        { type: 'net', name: 'SIG2', Track: 'default', 'Safe Spacing': 'default' },
        { type: 'net', name: 'GND', Track: 'default', 'Safe Spacing': 'default' },
      ],
    },
    pcb_Document: {
      beginCommandGroup: async () => {
        state.snapshot = structuredClone(state.parts);
        state.log.push('begin');
        return { groupId: 'g1' };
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
        if (args.code.includes('piLayout.copper(')) return copper(eda, args.args);
      }
      throw new Error(`Unexpected CLI cmd: ${cmd}`);
    },
  };

  const service = createPcbLayout(cli, (fn) => fn());
  return { state, eda, service };
}

test('M1: deselecting or changing UI selection in EasyEDA Pro does NOT invalidate copper preview or confirm write', async () => {
  const { state, service } = makeFixture();
  const preview = await service({ action: 'preview', session: 'gui', compare: true, discover: true });
  assert.ok(preview.ticket);
  assert.equal(preview.review.moves.length, 2);

  // User clicks blank canvas or inspects another component while Agent is running
  state.selection = [];
  const copperRes = await service({ action: 'copper', ticket: preview.ticket, choice: 'best' });
  assert.ok(copperRes.copperDigest);

  state.selection = ['R9'];
  const receipt = await service({
    action: 'confirm',
    ticket: preview.ticket,
    choice: preview.translation ? 'best' : undefined,
  });
  assert.equal(receipt.count, 2);
  assert.deepEqual(state.log[0], 'begin');
  assert.equal(state.log.at(-1), 'commit');
  // Real coordinates in EasyEDA Pro actually moved!
  assert.notEqual(state.parts.find((p) => p.id === 'R1').x, 1800);
  assert.notEqual(state.parts.find((p) => p.id === 'C1').x, 1950);
});

test('M1: multi-step non-Klotski adopted proposal writes cleanly to EasyEDA Pro on confirm (no legacy snapEdit replay failure)', async () => {
  const { state, service } = makeFixture();
  const preview = await service({ action: 'preview', session: 'gui', compare: true, discover: true });

  // Step 1: non-Klotski staging — move R1 directly onto C1 (temporary overlap allowed!)
  const ctx = service.getTicketContext(preview.ticket);
  const r1 = ctx.review.moves.find((m) => m.ref === 'R1');
  const c1 = ctx.review.moves.find((m) => m.ref === 'C1');
  const dxToC1 = ((c1.bounds.minXNm + c1.bounds.maxXNm) - (r1.bounds.minXNm + r1.bounds.maxXNm)) / 2e6;
  const dyToC1 = ((c1.bounds.minYNm + c1.bounds.maxYNm) - (r1.bounds.minYNm + r1.bounds.maxYNm)) / 2e6;

  const step1 = await service.simulateTicketEdit(preview.ticket, {
    kind: 'move',
    ref: 'R1',
    rightMm: dxToC1,
    upMm: dyToC1,
  });
  assert.equal(step1.readyToAdopt, false);
  assert.ok(step1.pendingCollisions.length > 0);

  // Step 2: move C1 away to resolve overlap -> 0 collisions!
  const step2 = await service.simulateTicketEdit(
    preview.ticket,
    { kind: 'move', ref: 'C1', rightMm: 0, upMm: 4.5 },
    undefined,
    step1.plan,
  );
  assert.equal(step2.readyToAdopt, true);
  assert.equal(step2.pendingCollisions.length, 0);

  // Adopt multi-step final pose atomically into workbench ticket
  const adopted = service.adoptProposalPlan(preview.ticket, step2.plan, step2.edit);
  assert.ok(adopted.ticket);

  // User also deselected in EasyEDA Pro before confirming
  state.selection = [];
  const receipt = await service({
    action: 'confirm',
    ticket: adopted.ticket,
    choice: adopted.translation ? 'best' : undefined,
  });
  assert.equal(receipt.count, 2);
  assert.equal(state.log.at(-1), 'commit');
});

test('M1: real canvas drift preserves ticket (no silent destruction) and rebindProposal recovers + writes cleanly', async () => {
  const { state, service } = makeFixture();
  const preview = await service({ action: 'preview', session: 'gui', compare: true, discover: true });

  // Simulate an Agent multi-step adjustment that we do NOT want to lose
  const sim = await service.simulateTicketEdit(preview.ticket, {
    kind: 'move',
    ref: 'R1',
    rightMm: 0,
    upMm: 3.0,
  });
  assert.equal(sim.readyToAdopt, true);
  const adopted = service.adoptProposalPlan(preview.ticket, sim.plan, sim.edit);
  const expectedR1Y = adopted.review.moves.find((m) => m.ref === 'R1').bounds.minYNm;

  // User actually moves unrelated component R9 on the live board -> real board drift!
  state.parts.find((p) => p.id === 'R9').x += 20;

  // Confirm rejects cleanly without writing AND keeps ticket alive!
  await assert.rejects(
    service({
      action: 'confirm',
      ticket: adopted.ticket,
      choice: adopted.translation ? 'best' : undefined,
    }),
    /重新核验/,
  );
  assert.deepEqual(state.log, []);

  // Rebind preserves the Agent's exact R1 target pose on the drifted canvas!
  const rebound = await service({
    action: 'rebindProposal',
    ticket: adopted.ticket,
    choice: adopted.translation ? 'best' : undefined,
  });
  assert.ok(rebound.ticket);
  assert.equal(rebound.review.moves.find((m) => m.ref === 'R1').bounds.minYNm, expectedR1Y);

  // Confirm now succeeds and writes to EasyEDA Pro!
  const receipt = await service({
    action: 'confirm',
    ticket: rebound.ticket,
    choice: rebound.translation ? 'best' : undefined,
  });
  assert.equal(receipt.count, 2);
  assert.equal(state.log.at(-1), 'commit');
});
