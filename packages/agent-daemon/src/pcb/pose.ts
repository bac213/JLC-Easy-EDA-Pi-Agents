import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import type { Body } from './scene.js';

export type Turn = 90 | 180 | 270;
export type Motion = { dxNm: number; dyNm: number; turn?: Turn };

// Deliberately narrow rotation support until asymmetric and bottom footprints
// have been exercised in the editor. Never infer pin interchangeability.
export function canTurn(c: Body) {
  if (c.fixed || c.layer !== 1 || c.pins.length !== 2 || ![0,90,180,270].includes(c.rotation)) return false;
  const [a,b] = c.pins;
  const opposite = (r: BoundsNm, s: BoundsNm) => Math.abs(r.minXNm + s.maxXNm - 2*c.xNm) <= 2 &&
    Math.abs(r.minYNm + s.maxYNm - 2*c.yNm) <= 2;
  return opposite(c.bounds,c.bounds) && opposite(c.frame,c.frame) &&
    opposite(a.bounds,b.bounds) && opposite(b.bounds,a.bounds) &&
    a.layer === 1 && b.layer === 1 && a.number !== b.number && ((a.xNm === b.xNm) !== (a.yNm === b.yNm));
}

// Editor coordinates: Y up; a positive rotation is CCW around the insertion
// point. Apply the displacement AFTER rotation, including for remote text.
export function movePoint(p: PointNm, origin: PointNm, m: Motion): PointNm {
  const x = p.xNm - origin.xNm, y = p.yNm - origin.yNm;
  const u = origin.xNm + m.dxNm, v = origin.yNm + m.dyNm;
  switch (m.turn) {
    case 90: return { xNm:u-y, yNm:v+x };
    case 180: return { xNm:u-x, yNm:v-y };
    case 270: return { xNm:u+y, yNm:v-x };
    case undefined: return { xNm:p.xNm+m.dxNm, yNm:p.yNm+m.dyNm };
    default: throw Error('非法旋转');
  }
}
export function moveBox(b: BoundsNm, origin: PointNm, m: Motion): BoundsNm {
  const a = movePoint({xNm:b.minXNm,yNm:b.minYNm},origin,m);
  const z = movePoint({xNm:b.maxXNm,yNm:b.maxYNm},origin,m);
  return { minXNm:Math.min(a.xNm,z.xNm), maxXNm:Math.max(a.xNm,z.xNm),
    minYNm:Math.min(a.yNm,z.yNm), maxYNm:Math.max(a.yNm,z.yNm) };
}
export function pose(c: Body, m: Motion): Body {
  return { ...c, ...movePoint(c,c,m), rotation:m.turn ? (c.rotation+m.turn)%360 : c.rotation,
    frame:moveBox(c.frame,c,m), bounds:moveBox(c.bounds,c,m),
    pins:c.pins.map(p=>({...p,...movePoint(p,c,m),bounds:moveBox(p.bounds,c,m)})) };
}
