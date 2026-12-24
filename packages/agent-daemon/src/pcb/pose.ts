import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import type { Body } from './scene.js';

export type Turn = 90 | 180 | 270;
export type Motion = { dxNm: number; dyNm: number; turn?: Turn; layer?: 1 | 2 };

// Deliberately narrow rotation support until asymmetric and bottom footprints
// have been exercised in the editor. Never infer pin interchangeability.
export function canTurn(c: Body) {
  return symmetric(c,2);
}

// Some populated MLCC outlines are centred ~50 nm away from perfectly
// symmetric copper. Only fitted capacitors tolerate up to 100 nm per axis.
// Rotate the actual unrounded boxes and pads about the insertion point.
export function canTurnCap(c:Body) {
  if(!/^C\d+$/i.test(c.ref) || c.addIntoBom!==true || !symmetric(c,200)) return false;
  const [a,b]=c.pins;
  return Math.abs(a.xNm+b.xNm-2*c.xNm)<=2 && Math.abs(a.yNm+b.yNm-2*c.yNm)<=2;
}

function symmetric(c:Body,outline:number) {
  if (c.fixed || c.layer !== 1 || c.pins.length !== 2 || ![0,90,180,270].includes(c.rotation)) return false;
  const [a,b] = c.pins;
  const opposite = (r: BoundsNm, s: BoundsNm, limit=2) => Math.abs(r.minXNm + s.maxXNm - 2*c.xNm) <= limit &&
    Math.abs(r.minYNm + s.maxYNm - 2*c.yNm) <= limit;
  return opposite(c.bounds,c.bounds,outline) && opposite(c.frame,c.frame,outline) &&
    opposite(a.bounds,b.bounds) && opposite(b.bounds,a.bounds) &&
    a.layer === 1 && b.layer === 1 && a.number !== b.number && ((a.xNm === b.xNm) !== (a.yNm === b.yNm));
}

// For a rotatable two-pad body, use the pad axis. Both pads may round to
// the same 1 nm offset from the origin, which would look like a diagonal.
export function facingTurn(c:Body,p:PointNm,x:number,y:number):Turn|0|undefined {
  const other=c.pins.find(q=>q.xNm!==p.xNm || q.yNm!==p.yNm);
  if(!other) return;
  const dx=Math.sign(p.xNm-other.xNm),dy=Math.sign(p.yNm-other.yNm);
  if(dx===x && dy===y) return 0;
  if(-dy===x && dx===y) return 90;
  if(-dx===x && -dy===y) return 180;
  if(dy===x && -dx===y) return 270;
}

// Editor coordinates: Y up; a positive rotation is CCW around the insertion
// point. When flipping Top <-> Bottom (`flipX = true`), mirror X about origin
// BEFORE applying `m.turn` to match EasyEDA Pro & Rust `pcb_legalize` (`R(k) * M`).
export function movePoint(p: PointNm, origin: PointNm, m: Motion, flipX = false): PointNm {
  const rawX = p.xNm - origin.xNm;
  const x = flipX ? -rawX : rawX;
  const y = p.yNm - origin.yNm;
  const u = origin.xNm + m.dxNm, v = origin.yNm + m.dyNm;
  switch (m.turn) {
    case 90: return { xNm:u-y, yNm:v+x };
    case 180: return { xNm:u-x, yNm:v-y };
    case 270: return { xNm:u+y, yNm:v-x };
    case undefined: return { xNm:u+x, yNm:v+y };
    default: throw Error('非法旋转');
  }
}
export function moveBox(b: BoundsNm, origin: PointNm, m: Motion, flipX = false): BoundsNm {
  const a = movePoint({xNm:b.minXNm,yNm:b.minYNm},origin,m,flipX);
  const z = movePoint({xNm:b.maxXNm,yNm:b.maxYNm},origin,m,flipX);
  return { minXNm:Math.min(a.xNm,z.xNm), maxXNm:Math.max(a.xNm,z.xNm),
    minYNm:Math.min(a.yNm,z.yNm), maxYNm:Math.max(a.yNm,z.yNm) };
}
export function pose(c: Body, m: Motion): Body {
  const nextLayer = m.layer ?? (c.layer === 2 ? 2 : 1);
  const flipped = nextLayer !== c.layer;
  const turnDeg = m.turn ?? 0;
  // Dihedral identity: R(turnDeg) * M * R(origRot) = R(turnDeg - origRot) * M
  const nextRot = flipped
    ? (((turnDeg - c.rotation) % 360) + 360) % 360
    : (((c.rotation + turnDeg) % 360) + 360) % 360;
  const flipCopperLayer = (ly: number) =>
    !flipped ? ly : ly === 1 ? 2 : ly === 2 ? 1 : ly;
  return {
    ...c,
    ...movePoint(c, c, m, flipped),
    layer: nextLayer,
    rotation: nextRot,
    frame: moveBox(c.frame, c, m, flipped),
    bounds: moveBox(c.bounds, c, m, flipped),
    pins: c.pins.map((p) => ({
      ...p,
      layer: p.layer === 12 || p.layer === 3 ? p.layer : flipCopperLayer(p.layer),
      ...movePoint(p, c, m, flipped),
      bounds: moveBox(p.bounds, c, m, flipped),
    })),
    ...(c.holes?.length
      ? {
          holes: c.holes.map((h) => ({
            ...h,
            layer: h.kind === 'copper' ? flipCopperLayer(h.layer) : h.layer,
            bounds: moveBox(h.bounds, c, m, flipped),
          })),
        }
      : {}),
  };
}
