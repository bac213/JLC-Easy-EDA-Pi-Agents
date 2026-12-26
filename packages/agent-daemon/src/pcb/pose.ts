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
// point. EasyEDA Pro's native Bottom layer (`layer = 2`) mirrors Y about origin
// BEFORE CCW rotation: `A_EDA(rot, 2) = R(rot) * M_y` (verified 15/15 on live
// v4.1 boards; equivalent to `R(rot + 180°) * M_x` in the 3-CAD / Paper 7 model
// protocol). When flipping Top <-> Bottom (`flipY = true`), mirror Y first.
export function movePoint(p: PointNm, origin: PointNm, m: Motion, flipY = false): PointNm {
  const x = p.xNm - origin.xNm;
  const rawY = p.yNm - origin.yNm;
  const y = flipY ? -rawY : rawY;
  const u = origin.xNm + m.dxNm, v = origin.yNm + m.dyNm;
  switch (m.turn) {
    case 90: return { xNm:u-y, yNm:v+x };
    case 180: return { xNm:u-x, yNm:v-y };
    case 270: return { xNm:u+y, yNm:v-x };
    case undefined: return { xNm:u+x, yNm:v+y };
    default: throw Error('非法旋转');
  }
}
export function moveBox(b: BoundsNm, origin: PointNm, m: Motion, flipY = false): BoundsNm {
  const a = movePoint({xNm:b.minXNm,yNm:b.minYNm},origin,m,flipY);
  const z = movePoint({xNm:b.maxXNm,yNm:b.maxYNm},origin,m,flipY);
  return { minXNm:Math.min(a.xNm,z.xNm), maxXNm:Math.max(a.xNm,z.xNm),
    minYNm:Math.min(a.yNm,z.yNm), maxYNm:Math.max(a.yNm,z.yNm) };
}

export interface PartRelativeTransform {
  flipped: boolean;
  effRotDeg: number;
  cos: number;
  sin: number;
}

function exactCosSinDeg(deg: number): [number, number] {
  const d = ((deg % 360) + 360) % 360;
  if (d === 0) return [1, 0];
  if (d === 90) return [0, 1];
  if (d === 180) return [-1, 0];
  if (d === 270) return [0, -1];
  const rad = (d * Math.PI) / 180;
  return [Math.cos(rad), Math.sin(rad)];
}

/**
 * Exact relative transform mapping EasyEDA Pro native offsets from
 * `(origLayer, origRotDeg)` to `(targetLayer, targetRotDeg)` under
 * `A_EDA(rot, 1) = R(rot)` and `A_EDA(rot, 2) = R(rot) * M_y`.
 * Apply `M_y` (`dy -> -dy`) first when `flipped` is true, then CCW rotate by `effRotDeg`.
 */
export function computePartRelativeTransform(
  origLayer: number,
  origRotDeg: number,
  targetLayer: 1 | 2,
  targetRotDeg: number,
): PartRelativeTransform {
  const orig = ((origRotDeg % 360) + 360) % 360;
  const next = ((targetRotDeg % 360) + 360) % 360;
  const flipped = targetLayer !== (origLayer === 2 ? 2 : 1);
  // Dihedral identity: R(next) * M_y * R(-orig) = R(next + orig) * M_y
  const effRotDeg = flipped ? (next + orig) % 360 : (((next - orig) % 360) + 360) % 360;
  const [cos, sin] = exactCosSinDeg(effRotDeg);
  return { flipped, effRotDeg, cos, sin };
}

export function transformPartOffset(
  dx: number,
  dy: number,
  xf: PartRelativeTransform,
): [number, number] {
  const ly = xf.flipped ? -dy : dy;
  return [dx * xf.cos - ly * xf.sin, dx * xf.sin + ly * xf.cos];
}

export function mirrorBoundsY(b: BoundsNm): BoundsNm {
  return {
    minXNm: b.minXNm,
    minYNm: -b.maxYNm,
    maxXNm: b.maxXNm,
    maxYNm: -b.minYNm,
  };
}

export function pose(c: Body, m: Motion): Body {
  const nextLayer = m.layer ?? (c.layer === 2 ? 2 : 1);
  const flipped = nextLayer !== c.layer;
  const turnDeg = m.turn ?? 0;
  // Dihedral identity: R(turnDeg) * M_y * R(origRot) = R(turnDeg - origRot) * M_y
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
