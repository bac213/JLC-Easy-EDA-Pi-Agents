import assert from 'node:assert/strict';
import test from 'node:test';
import { componentDiff, referenceChain, snapshotCode, topologyCode } from '../scripts/pcb-snapshot.mjs';

import { analyzeTopology } from '../scripts/pcb-topology.mjs';

// Run the exact editor payload, without an installed CLI or a live project.
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const invoke = new AsyncFunction('eda', 'EDMT_EditorDocumentType', '__CLI__', snapshotCode);
const read = (eda, args = {}) => invoke(eda, { PCB: 3 }, { args });
const doc = { documentType: 3, uuid: 'b', parentProjectUuid: 'p', tabId: 't' };
const target = { project: 'p', pcb: 'b', tab: 't' };
const primitive = state => Object.fromEntries(Object.entries(state).map(([k, v]) => [`getState_${k}`, () => v]));
const component = (id, x) => primitive({ PrimitiveType: 'Component', PrimitiveId: id, Designator: 'C1',
  X: x, Y: 0, Rotation: 90, Layer: 1, PrimitiveLock: false });
const line = (id, x1, x2) => primitive({ PrimitiveType: 'Line', PrimitiveId: id, Net: 'D0', Layer: 1,
  StartX: x1, StartY: 0, EndX: x2, EndY: 0, LineWidth: 5 });

function editor(selection = []) {
  return {
    dmt_SelectControl: { getCurrentDocumentInfo: () => doc },
    dmt_Pcb: { getCurrentPcbInfo: () => doc },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: () => selection.map(p => p.getState_PrimitiveId()),
      getAllSelectedPrimitives: () => [...selection].reverse(),
      getCurrentMousePosition: () => undefined,
    },
  };
}

test('non-PCB, including footprint type 4, never invokes PCB methods', async () => {
  for (const documentType of [-1, 1, 4, 12]) {
    const eda = { dmt_SelectControl: { getCurrentDocumentInfo: () => ({ documentType }) } };
    assert.equal((await read(eda)).status, 'not_pcb');
    assert.equal((await read(eda, { target })).status, 'target_changed');
  }
});

test('pinned session payload rejects a different project, PCB, tab, or mismatched PCB API', async () => {
  for (const key of Object.keys(target)) {
    assert.equal((await read(editor(), { target: { ...target, [key]: 'other' } })).status, 'target_changed');
  }
  const eda = editor();
  eda.dmt_Pcb.getCurrentPcbInfo = () => ({ ...doc, parentProjectUuid: 'other' });
  assert.equal((await read(eda)).status, 'target_mismatch');
});

test('discard a mixed sample if the user switches tabs or changes selection during the read', async () => {
  const eda = editor([component('a', 0)]);
  let calls = 0;
  eda.dmt_SelectControl.getCurrentDocumentInfo = () => ++calls === 1 ? doc : { ...doc, tabId: 'other' };
  assert.deepEqual(await read(eda), { status: 'target_changed' });
  eda.dmt_SelectControl.getCurrentDocumentInfo = () => doc;
  eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId = () => ++calls === 3 ? ['a'] : [];
  assert.deepEqual(await read(eda), { status: 'selection_changed', target });
});

test('multi-selection order is irrelevant; empty selection and absent mouse are valid', async () => {
  const row = await read(editor([component('a', 0), component('b', 1)]));
  assert.equal(row.status, 'ok');
  assert.equal(row.selection.length, 2);
  assert.equal(row.selection[1].locked, false);
  assert.equal(row.mouse, null);
  assert.deepEqual((await read(editor())).selection, []);
});

test('track moves after deselection; reassigned IDs are not mistaken for moves', async () => {
  const eda = editor();
  const capture = async items => {
    eda.pcb_PrimitiveComponent = { getAll: () => items };
    return (await read(eda, { components: true })).components;
  };
  const before = await capture([component('a', 0), component('b', 2)]);
  const after = await capture([component('c', 2), component('a', 1)]);
  assert.deepEqual(componentDiff(before, after), {
    added: [after[0]], removed: [before[1]], changed: [{ before: before[0], after: after[1] }],
  });
});

test('failed optional API calls report unknown, not zero components or empty route', async () => {
  const row = await read(editor([line('a', 0, 1)]), { components: true, net: true });
  assert.deepEqual(row.warnings, ['net', 'components']);
  assert.equal(row.components, null);
  assert.equal(row.routes, null);
});

test('single selected trace can recover the same-net endpoint chain independent of segment order', async () => {
  const a = line('a', 0, 1);
  const eda = editor([a]);
  eda.pcb_Net = { getAllPrimitivesByNet: () => [{ pcbItemPrimitiveType: 'Track' }] };
  eda.pcb_PrimitiveLine = { getAll: name => name === 'D0' ? [line('b', 2, 1), a, line('c', 3, 2)] : [] };
  eda.pcb_PrimitiveArc = { getAll: () => [] };
  eda.pcb_PrimitiveVia = { getAll: () => [] };
  const row = await read(eda, { net: true });
  assert.deepEqual(referenceChain(row.routes), [[0, 0], [1, 0], [2, 0], [3, 0]]);
});

test('never present a branch, cycle, disconnected net, via, arc or layer change as one reference chain', () => {
  const segment = (x, y) => ({ type: 'Line', layer: 1, net: 'A', start: [x, 0], end: [y, 0] });
  const route = [segment(0, 1), segment(1, 2)];
  for (const extra of [segment(1, 3), segment(2, 0), segment(3, 4), { type: 'Via' }, { type: 'Arc' },
    { ...segment(2, 3), layer: 2 }, { ...segment(2, 3), net: 'B' }]) {
    assert.equal(referenceChain([...route, extra]), null);
  }
  assert.equal(referenceChain([...route, segment(3, 4), segment(4, 5), segment(5, 3)]), null);
});

const invokeTopology = new AsyncFunction('eda', 'EDMT_EditorDocumentType', '__CLI__', topologyCode);
function device(id, nets, batch = false) {
  const pads = nets.map((net, i) => batch ? { padNumber: String(i + 1), net } : { num: String(i + 1), net });
  return { ...component(id, 0), getState_Designator: () => id,
    getState_OtherProperty: () => ({ Footprint: 'example' }), getState_Pads: () => batch ? pads.reverse() : pads };
}

test('pin numbers are explicit, not array offsets; shared supplies do not establish ownership', async () => {
  const devices = { U1: ['GND', 'A', 'B', 'D3V3', '5V_AUD'], C1: ['A', 'B'], C2: ['D3V3', 'GND'], C3: ['5V_AUD', 'GND'] };
  const eda = editor(Object.entries(devices).map(([id, nets]) => device(id, nets)));
  let calls = 0;
  eda.pcb_PrimitiveComponent = { getAll() {
    calls++;
    return [...Object.entries(devices).map(([id, nets]) => device(id, nets, true)), device('J1', ['A', 'unrelated'], true)];
  } };
  const frame = await invokeTopology(eda, { PCB: 3 }, { args: { components: true } });
  assert.equal(calls, 1);
  assert.deepEqual(frame.warnings, []);
  const analysis = analyzeTopology(frame.topology);
  assert.equal(analysis.parts[0].footprint, 'example');
  assert.deepEqual(analysis.candidates.map(p => [p.ref, p.contacts.map(c => c.pin)]), [['C1', ['2', '3']]]);
  assert.deepEqual(analysis.unresolved.map(p => p.ref).sort(), ['C2', 'C3']);
  assert.deepEqual(frame.topology.outside[0].pads, [{ num: '1', net: 'A' }]);
});

test('inconsistent pin maps fail the topology check instead of guessing', async () => {
  const eda = editor([device('U1', ['A', 'B'])]);
  eda.pcb_PrimitiveComponent = { getAll: () => [device('U1', ['B', 'A'], true)] };
  const frame = await invokeTopology(eda, { PCB: 3 }, { args: {} });
  assert.deepEqual(frame.warnings, ['topology']);
  assert.equal(frame.topology, null);
});

test('an ambiguous IC neighbour is not assigned just because the other IC is outside the selection', async () => {
  const eda = editor([device('U1', ['SIG']), device('R1', ['SIG', ''])]);
  eda.pcb_PrimitiveComponent = { getAll: () => [device('U1', ['SIG']), device('R1', ['SIG', '']), device('U2', ['SIG'])] };
  const frame = await invokeTopology(eda, { PCB: 3 }, { args: {} });
  const result = analyzeTopology(frame.topology);
  assert.deepEqual(result.candidates, []);
  assert.equal(result.nets.length, 1);
});
