import { milToNm, type PlacementCapture, type PlacementIr } from './placementIr.js';
import { padBounds } from './padBounds.js';

type CapturedPad = PlacementCapture['pads'][number] & {
  shape?: { kind: string; width: number; height: number };
  bbox?: { minX: number; minY: number; maxX: number; maxY: number };
};

// This projection is for preview. The editor can round both center and dimensions
// before returning a shape: even an outward-rounded calculation is not DRC.
export function buildPadBounds(ir: PlacementIr, capture: { pads: CapturedPad[] }) {
  const rows = new Map(capture.pads.map(p => [p.id, p]));
  if (rows.size !== capture.pads.length) throw new Error('Duplicate bounds ID');
  const result = ir.components.flatMap(component => component.pads.map(pad => {
    const raw = rows.get(pad.id);
    if (!raw || !!raw.shape === !!raw.bbox || milToNm(raw.x) !== pad.xNm || milToNm(raw.y) !== pad.yNm) {
      throw new Error('Missing or inconsistent geometry: ' + pad.id);
    }
    rows.delete(pad.id);
    const { shape, bbox } = raw;
    if (bbox && (![bbox.minX, bbox.minY, bbox.maxX, bbox.maxY].every(Number.isFinite) ||
                 bbox.minX >= bbox.maxX || bbox.minY >= bbox.maxY)) {
      throw new Error('Invalid editor bounds: ' + pad.id);
    }
    const box = bbox ? {
      minXNm: Math.floor(bbox.minX * 25400), minYNm: Math.floor(bbox.minY * 25400),
      maxXNm: Math.ceil(bbox.maxX * 25400), maxYNm: Math.ceil(bbox.maxY * 25400),
    } : shape && padBounds({ ...pad, shape: {
      kind: shape.kind, widthNm: milToNm(shape.width), heightNm: milToNm(shape.height),
    } });
    if (!box || !Object.values(box).every(Number.isSafeInteger) ||
        box.minXNm >= box.maxXNm || box.minYNm >= box.maxYNm) {
      throw new Error('Invalid pad bounds: ' + pad.id);
    }
    return { id: pad.id, componentId: component.id, source: bbox ? 'official' as const : 'shape' as const, ...box };
  }));
  if (rows.size) throw new Error('Unexpected pad bounds');
  return result;
}
