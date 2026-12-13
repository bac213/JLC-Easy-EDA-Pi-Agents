import assert from 'node:assert/strict';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { placementCode } from '../scripts/pcb-snapshot.mjs';

const { buildPlacementIr, milToNm, angleDeg } = await tsImport('../src/pcb/placementIr.ts', import.meta.url);
const target = { project: 'p', pcb: 'main', tab: 't' };
const part = (id, layer) => ({ id, type: 'Component', ref: id, x: -12, y: 25, rotation: 180, layer, locked: false,
  contacts: [{ id: 'e1', number: '1', net: 'A' }, { id: 'e2', number: '1', net: '' }] });
function fixture() {
  const parts = [part('C1', 2), part('C2', 1)];
  const pads = parts.flatMap(p => p.contacts.map(pin => ({ ...pin, id: p.id + pin.id,
    layer: p.layer, x: -22, y: 25, rotation: -90.00000000000001 })));
  parts[0].contacts.push({ id: 'v', number: 'v', net: 'GND' });
  const vias = [{ id: 'C1v', net: 'GND', x: 2, y: 3, diameter: 24, hole: 12 }];
  return { parts, pads, vias };
}

test('placement units handle negative coordinates, wrapped rotation and invalid values', () => {
  assert.equal(milToNm(1000), 25400000);
  assert.equal(milToNm(-0.1), -2540);
  assert.equal(angleDeg(-90.00000000000001), 270);
  assert.equal(angleDeg(359.9999999999), 0);
  for (const x of [NaN, Infinity, null, '1']) {
    assert.throws(() => milToNm(x));
    assert.throws(() => angleDeg(x));
  }
});

test('contacts scoped to component ID, same pin numbers retained, via not counted as pad', () => {
  const raw = fixture();
  const ir = buildPlacementIr(target, [raw.parts[0]], raw);
  assert.deepEqual(ir.selectedIds, ['C1']);
  assert.deepEqual(ir.components.flatMap(c => c.pads.map(p => p.id)), ['C1e1', 'C1e2', 'C2e1', 'C2e2']);
  const [a, b] = ir.components[0].pads;
  assert.equal(a.xNm, -22 * 25400); // Already in board space, including bottom-layer rotation.
  assert.equal(a.rotationDeg, 270);
  assert.equal(a.layer, 2);
  assert.equal(b.net, null);
  assert.equal(ir.vias[0].ownerId, 'C1');
});

test('hash ignores selection, tab and ordering; binds PCB identity, pose, pads and lock state', () => {
  const raw = fixture();
  const hash = buildPlacementIr(target, [raw.parts[0]], raw).placementHash;
  raw.parts.reverse(); raw.pads.reverse(); raw.parts[1].contacts.reverse();
  assert.equal(buildPlacementIr({ ...target, tab: 'other' }, [], raw).placementHash, hash);
  assert.notEqual(buildPlacementIr({ ...target, pcb: 'copy' }, [], raw).placementHash, hash);
  for (const change of [r => r.parts[0].x++, r => r.pads[0].y++, r => r.parts[0].locked = true]) {
    const modified = fixture(); change(modified);
    assert.notEqual(buildPlacementIr(target, [], modified).placementHash, hash);
  }
});

test('incomplete or conflicting pad, via and selection data cannot produce an IR', () => {
  for (const change of [r => r.pads.pop(), r => r.pads.push(r.pads[0]), r => r.pads[0].net = 'B',
    r => r.pads[0].number = '2', r => r.vias[0].net = 'A', r => r.parts[0].locked = null,
    r => r.parts.push(r.parts[0]), r => r.parts[0].contacts.push(r.parts[0].contacts[0])]) {
    const raw = fixture(); change(raw);
    assert.throws(() => buildPlacementIr(target, [], raw), /Placement IR/);
  }
  const raw = fixture();
  assert.throws(() => buildPlacementIr(target, [{ ...raw.parts[0], x: 55 }], raw), /stale selection/);
});

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const invoke = new AsyncFunction('eda', 'EDMT_EditorDocumentType', '__CLI__', placementCode);
const mock = states => Object.fromEntries(Object.entries(states).map(([k, v]) => ['getState_' + k, () => v]));
function editor(changing) {
  const doc = { documentType: 3, parentProjectUuid: 'p', uuid: 'main', tabId: 't' };
  let calls = 0;
  const ids = [], sizes = [];
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: () => doc }, dmt_Pcb: { getCurrentPcbInfo: () => doc },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: () => [], getAllSelectedPrimitives: () => [] },
    pcb_PrimitiveComponent: { getAll: () => [mock({ PrimitiveType: 'Component', PrimitiveId: 'c',
      Designator: 'C1', X: changing ? calls++ : 10, Y: 40, Rotation: 0, Layer: 1, PrimitiveLock: false,
      Pads: Array.from({ length: 514 }, (_, i) => ({ primitiveId: String(i), padNumber: String(i), net: 'A' })) })] },
    pcb_PrimitiveVia: { getAll: () => [mock({ PrimitiveId: 'c0', X: 0, Y: 0, Net: 'A', HoleDiameter: 10, Diameter: 20 })] },
    pcb_PrimitivePad: { get: keys => {
      sizes.push(keys.length); ids.push(...keys);
      return keys.reverse().map(k => mock({ PrimitiveId: k, Net: 'A', PadNumber: k.slice(1), X: 2, Y: 3, Layer: 1, Rotation: 0 }));
    } },
  };
  return { eda, ids, sizes };
}

test('actual serialized probe batches pads, ignores response order and excludes footprint vias', async () => {
  const { eda, sizes, ids } = editor(false);
  const frame = await invoke(eda, { PCB: 3 }, { args: { target } });
  assert.deepEqual(sizes, [512, 1]);
  assert.ok(!ids.includes('c0'));
  assert.equal(buildPlacementIr(frame.target, frame.selection, frame.placement).components[0].pads.length, 513);
});

test('component moved between bulk reads rejects the mixed capture', async () => {
  await assert.rejects(invoke(editor(true).eda, { PCB: 3 }, { args: { target } }), /changed during placement/);
});

test('placement topology drops embedded via contacts from both getter formats', async () => {
  const { readTopology } = await import('../scripts/pcb-topology.mjs');
  const part = pad => mock({ PrimitiveType: 'Component', PrimitiveId: 'c', Designator: 'P1', Pads: [pad] });
  const selected = part({ id: 'v', num: 'v', net: 'A' });
  const all = part({ primitiveId: 'v', padNumber: 'v', net: 'A' });
  assert.deepEqual(readTopology([selected], [all], [{ id: 'cv' }]).parts[0].pads, []);
});
