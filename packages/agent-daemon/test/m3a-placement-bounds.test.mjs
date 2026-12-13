import assert from 'node:assert/strict';
import test from 'node:test';
import { tsImport } from 'tsx/esm/api';
import { readPlacement } from '../scripts/pcb-placement.mjs';

const { buildPlacementIr } = await tsImport('../src/pcb/placementIr.ts', import.meta.url);
const { buildPadBounds } = await tsImport('../src/pcb/placementBounds.ts', import.meta.url);
const target = { project: 'p', pcb: 'b', tab: 't' };
const part = { id: 'u', type: 'Component', ref: 'U1', locked: false, layer: 1, rotation: 0, x: 0, y: 0 };
const mock = states => Object.fromEntries(Object.entries(states).map(([k, v]) => ['getState_' + k, () => v]));
function fixture() {
  const calls = [];
  const pins = [
    { Pad: ['RECT', 10, 20, 0], Layer: 2, Rotation: -90 },
    { Pad: ['ELLIPSE', 1.575, 62], Hole: ['ROUND', 40.158], Layer: 12 },
    { Pad: ['POLYGON', []] },
    { Pad: ['RECT', 10, 20, 0], SpecialPad: [[1, 0, []]] },
  ];
  const parts = [mock({ Pads: pins.map((_, i) => ({ primitiveId: String(i), padNumber: String(i), net: 'A' })) })];
  const eda = {
    pcb_PrimitiveComponent: { getAll: () => parts }, pcb_PrimitiveVia: { getAll: () => [] },
    pcb_PrimitivePad: { get: ids => ids.map((id, i) => mock({ PrimitiveId: id, X: 0, Y: 0, Rotation: 0, Layer: 1,
      Net: 'A', PadNumber: String(i), Hole: null, SpecialPad: [], ...pins[i] })) },
    pcb_Primitive: { getPrimitivesBBox: ([id]) => {
      calls.push(id);
      return { minX: -31, maxX: 31, minY: -31, maxY: 31 };
    } },
  };
  return { calls, capture: (same = true) => readPlacement(eda, parts, () => part, true, () => same) };
}

test('bulk projection uses board rotation once; holes, polygons and special pads use individual official boxes', async () => {
  const { calls, capture } = fixture();
  const frame = await capture();
  const boxes = buildPadBounds(buildPlacementIr(target, [], frame), frame);
  assert.deepEqual(calls, ['u1', 'u2', 'u3']);
  assert.deepEqual(boxes.map(b => b.source), ['shape', 'official', 'official', 'official']);
  assert.equal(boxes[0].maxXNm, 254000);
  assert.equal(boxes[0].maxYNm, 127000);
  assert.equal(boxes[1].maxXNm - boxes[1].minXNm, 62 * 25400);
});

test('bounds read rejects a changed tab before issuing fallback queries', async () => {
  const { calls, capture } = fixture();
  await assert.rejects(capture(false), /PCB changed/);
  assert.deepEqual(calls, []);
});

test('missing, ambiguous or degenerate boxes cannot be silently used', async () => {
  const frame = await fixture().capture();
  const ir = buildPlacementIr(target, [], frame);
  for (const change of [p => { delete p.bbox; }, p => { p.bbox.minX = 35; }, p => { p.bbox.minX = null; },
    p => { p.shape = { kind: 'RECT', width: 10, height: 20 }; }, p => { p.x = 2; }]) {
    const modified = structuredClone(frame);
    change(modified.pads[1]);
    assert.throws(() => buildPadBounds(ir, modified));
  }
});
