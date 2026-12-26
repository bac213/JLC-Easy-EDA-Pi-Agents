/**
 * Pure browser/Node-safe PCB board outline geometry utilities.
 *
 * Zero Node.js imports so this module can be safely bundled into EasyEDA Pro
 * canvas scripts (`capture.iife.js`, `applyOutline.iife.js`) as well as used
 * by daemon services (`macroFloorplanAdvisor.ts`, `floorplanService.ts`,
 * `macroWorkOrder.ts`, `rustCoreBridge.ts`).
 */
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';

export const NM_PER_MIL = 25400;
export const MIL_PER_MM = 1_000_000 / NM_PER_MIL; // ~39.37007874015748

export type BoardOutlineKind = 'rect' | 'rounded_rect' | 'polygon';

export type BoardOutlineShape = 'rect' | 'rounded_rect' | 'chamfered_rect';

export interface ParsedOutlinePathNm {
  points: PointNm[];
  closed: boolean;
  kind: BoardOutlineKind;
  cornerRadiusMm?: number;
}

export interface StitchedBoardOutlineNm {
  outer: PointNm[];
  holes: PointNm[][];
  bbox: BoundsNm;
  areaMm2: number;
  kind: BoardOutlineKind;
  cornerRadiusMm?: number;
  allClosed: boolean;
}

export interface BoardSizeRecommendation {
  label: string;
  widthMm: number;
  heightMm: number;
  cornerMm: number;
  rationale: string;
}

function milToNm(mil: number): number {
  return Math.round(mil * NM_PER_MIL);
}

export function mmToMil(mm: number): number {
  return Math.round(mm * MIL_PER_MM * 1000) / 1000;
}

function dedupeConsecutivePoints(pts: PointNm[], epsNm = 5_000): PointNm[] {
  const out: PointNm[] = [];
  for (const pt of pts) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev.xNm - pt.xNm) > epsNm || Math.abs(prev.yNm - pt.yNm) > epsNm) {
      out.push(pt);
    }
  }
  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.abs(first.xNm - last.xNm) <= epsNm && Math.abs(first.yNm - last.yNm) <= epsNm) {
      out.pop();
    }
  }
  return out;
}

function rotateAround(pt: PointNm, cxNm: number, cyNm: number, deg: number): PointNm {
  if (!deg || Math.abs(deg % 360) < 1e-6) return pt;
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dx = pt.xNm - cxNm;
  const dy = pt.yNm - cyNm;
  return {
    xNm: Math.round(cxNm + dx * c - dy * s),
    yNm: Math.round(cyNm + dx * s + dy * c),
  };
}

function sampleArcSweep(
  p0: PointNm,
  p1: PointNm,
  sweepDeg: number,
  arcStepDeg = 12,
): PointNm[] {
  if (!Number.isFinite(sweepDeg) || Math.abs(sweepDeg) < 1e-3) return [p1];
  const dx = p1.xNm - p0.xNm;
  const dy = p1.yNm - p0.yNm;
  const chord = Math.hypot(dx, dy);
  if (chord < 1_000) return [p1];
  const sweepRad = (sweepDeg * Math.PI) / 180;
  const half = sweepRad / 2;
  const sinHalf = Math.sin(half);
  if (Math.abs(sinHalf) < 1e-5) return [p1];
  const radius = chord / (2 * Math.abs(sinHalf));
  const mx = 0.5 * (p0.xNm + p1.xNm);
  const my = 0.5 * (p0.yNm + p1.yNm);
  const h = (chord / (2 * Math.tan(half)));
  const nx = -dy / chord;
  const ny = dx / chord;
  // EasyEDA ARC sweep angle follows right-hand CCW sign convention
  const cx = mx + nx * h;
  const cy = my + ny * h;
  const a0 = Math.atan2(p0.yNm - cy, p0.xNm - cx);
  const steps = Math.max(2, Math.min(48, Math.ceil(Math.abs(sweepDeg) / Math.max(3, arcStepDeg))));
  const out: PointNm[] = [];
  for (let i = 1; i <= steps; i++) {
    const a = a0 + (sweepRad * i) / steps;
    out.push({
      xNm: Math.round(cx + radius * Math.cos(a)),
      yNm: Math.round(cy + radius * Math.sin(a)),
    });
  }
  out[out.length - 1] = p1;
  return out;
}

export function parseEasyEdaLineSegmentNm(
  startXMil: number,
  startYMil: number,
  endXMil: number,
  endYMil: number,
): ParsedOutlinePathNm | null {
  if (![startXMil, startYMil, endXMil, endYMil].every(Number.isFinite)) return null;
  const p0 = { xNm: milToNm(startXMil), yNm: milToNm(startYMil) };
  const p1 = { xNm: milToNm(endXMil), yNm: milToNm(endYMil) };
  if (Math.hypot(p1.xNm - p0.xNm, p1.yNm - p0.yNm) < 1_000) return null;
  return { points: [p0, p1], closed: false, kind: 'polygon' };
}

export function parseEasyEdaArcSegmentNm(
  startXMil: number,
  startYMil: number,
  endXMil: number,
  endYMil: number,
  arcAngleDeg: number,
  arcStepDeg = 12,
): ParsedOutlinePathNm | null {
  if (![startXMil, startYMil, endXMil, endYMil, arcAngleDeg].every(Number.isFinite)) return null;
  const p0 = { xNm: milToNm(startXMil), yNm: milToNm(startYMil) };
  const p1 = { xNm: milToNm(endXMil), yNm: milToNm(endYMil) };
  const pts = [p0, ...sampleArcSweep(p0, p1, arcAngleDeg, arcStepDeg)];
  const closed = pts.length >= 3 && Math.hypot(p0.xNm - p1.xNm, p0.yNm - p1.yNm) <= 150_000;
  return { points: closed ? dedupeConsecutivePoints(pts) : pts, closed, kind: 'polygon' };
}

/**
 * Parse an EasyEDA Pro `TPCB_PolygonSourceArray` (in mil units) into nm vertices.
 * Supports:
 *   - `['R', left, top, width, height, rotDeg, cornerRadius]` (plain, rounded, or rotated rect)
 *   - `['CIRCLE', cx, cy, radius]`
 *   - Vertex/arc sequence `[x0, y0, 'L', x1, y1, ..., 'ARC', angleDeg, xk, yk, ...]`
 */
export function parseEasyEdaPolygonSourceNm(
  src: unknown,
  arcStepDeg = 12,
): ParsedOutlinePathNm | null {
  if (!Array.isArray(src) || src.length < 4) return null;

  if (src[0] === 'R') {
    if (src.length < 5) return null;
    const x = Number(src[1]);
    const y = Number(src[2]);
    const w = Number(src[3]);
    const h = Number(src[4]);
    const rotDeg = src.length >= 6 ? Number(src[5]) : 0;
    const rawR = src.length >= 7 ? Number(src[6]) : 0;
    if (
      ![x, y, w, h, rotDeg, rawR].every(Number.isFinite) ||
      w <= 0 ||
      h <= 0 ||
      rawR < 0
    ) {
      return null;
    }
    const left = milToNm(x);
    const top = milToNm(y);
    const right = milToNm(x + w);
    const bottom = milToNm(y - h);
    const cx = 0.5 * (left + right);
    const cy = 0.5 * (bottom + top);

    const maxR = Math.min(w, h) * 0.5;
    const rMil = Math.min(rawR, maxR);
    const rNm = milToNm(rMil);
    const hasRot = Math.abs(rotDeg % 360) > 1e-4;

    if (rNm <= 5_000) {
      const corners: PointNm[] = [
        { xNm: left, yNm: bottom },
        { xNm: right, yNm: bottom },
        { xNm: right, yNm: top },
        { xNm: left, yNm: top },
      ].map((pt) => (hasRot ? rotateAround(pt, cx, cy, rotDeg) : pt));
      return {
        points: corners,
        closed: true,
        kind: hasRot ? 'polygon' : 'rect',
      };
    }

    const segs = Math.max(4, Math.min(16, Math.ceil(90 / Math.max(5, arcStepDeg))));
    const pts: PointNm[] = [];
    const cornersSpec: Array<{ cx: number; cy: number; a0: number; a1: number }> = [
      // Bottom-left -> Bottom-right -> Top-right -> Top-left (CCW)
      { cx: left + rNm, cy: bottom + rNm, a0: Math.PI, a1: 1.5 * Math.PI },
      { cx: right - rNm, cy: bottom + rNm, a0: 1.5 * Math.PI, a1: 2.0 * Math.PI },
      { cx: right - rNm, cy: top - rNm, a0: 0, a1: 0.5 * Math.PI },
      { cx: left + rNm, cy: top - rNm, a0: 0.5 * Math.PI, a1: Math.PI },
    ];
    for (const c of cornersSpec) {
      for (let i = 0; i <= segs; i++) {
        const a = c.a0 + ((c.a1 - c.a0) * i) / segs;
        const pt = {
          xNm: Math.round(c.cx + rNm * Math.cos(a)),
          yNm: Math.round(c.cy + rNm * Math.sin(a)),
        };
        pts.push(hasRot ? rotateAround(pt, cx, cy, rotDeg) : pt);
      }
    }
    return {
      points: dedupeConsecutivePoints(pts),
      closed: true,
      kind: hasRot ? 'polygon' : 'rounded_rect',
      cornerRadiusMm: Math.round((rNm / 1e6) * 1000) / 1000,
    };
  }

  if (src[0] === 'CIRCLE') {
    const cx = Number(src[1]);
    const cy = Number(src[2]);
    const r = Number(src[3]);
    if (![cx, cy, r].every(Number.isFinite) || r <= 0) return null;
    const cxNm = milToNm(cx);
    const cyNm = milToNm(cy);
    const rNm = milToNm(r);
    const segs = Math.max(16, Math.min(64, Math.ceil(360 / Math.max(5, arcStepDeg))));
    const pts: PointNm[] = [];
    for (let i = 0; i < segs; i++) {
      const a = (2 * Math.PI * i) / segs;
      pts.push({
        xNm: Math.round(cxNm + rNm * Math.cos(a)),
        yNm: Math.round(cyNm + rNm * Math.sin(a)),
      });
    }
    return { points: dedupeConsecutivePoints(pts), closed: true, kind: 'polygon' };
  }

  // General polyline source: [x0, y0, 'L', x1, y1, ..., 'ARC'|'CARC', angle, xk, yk, 'C', cx1, cy1, cx2, cy2, xk, yk, 'Q', cx, cy, xk, yk, ...]
  if (typeof src[0] !== 'number' || typeof src[1] !== 'number') return null;
  const x0 = Number(src[0]);
  const y0 = Number(src[1]);
  if (!Number.isFinite(x0) || !Number.isFinite(y0)) return null;
  const rawPts: PointNm[] = [{ xNm: milToNm(x0), yNm: milToNm(y0) }];
  let mode: 'L' | 'ARC' | 'CARC' | 'C' | 'Q' = 'L';
  let idx = 2;
  while (idx < src.length) {
    const tok = src[idx];
    if (tok === 'L' || tok === 'ARC' || tok === 'CARC' || tok === 'C' || tok === 'Q') {
      mode = tok;
      idx += 1;
      continue;
    }
    if (mode === 'ARC' || mode === 'CARC') {
      if (idx + 2 >= src.length) break;
      const angle = Number(src[idx]);
      const nx = Number(src[idx + 1]);
      const ny = Number(src[idx + 2]);
      idx += 3;
      if (![angle, nx, ny].every(Number.isFinite)) return null;
      const target = { xNm: milToNm(nx), yNm: milToNm(ny) };
      rawPts.push(...sampleArcSweep(rawPts[rawPts.length - 1], target, angle, arcStepDeg));
      mode = 'L';
      continue;
    }
    if (mode === 'C') {
      // EasyEDA cubic Bezier: 6 numbers [cx1, cy1, cx2, cy2, endX, endY]
      if (idx + 5 >= src.length) return null;
      const cx1 = Number(src[idx]);
      const cy1 = Number(src[idx + 1]);
      const cx2 = Number(src[idx + 2]);
      const cy2 = Number(src[idx + 3]);
      const nx = Number(src[idx + 4]);
      const ny = Number(src[idx + 5]);
      idx += 6;
      if (![cx1, cy1, cx2, cy2, nx, ny].every(Number.isFinite)) return null;
      const p0 = rawPts[rawPts.length - 1];
      const p1 = { xNm: milToNm(cx1), yNm: milToNm(cy1) };
      const p2 = { xNm: milToNm(cx2), yNm: milToNm(cy2) };
      const p3 = { xNm: milToNm(nx), yNm: milToNm(ny) };
      const steps = 8;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const xNm = Math.round(u * u * u * p0.xNm + 3 * u * u * t * p1.xNm + 3 * u * t * t * p2.xNm + t * t * t * p3.xNm);
        const yNm = Math.round(u * u * u * p0.yNm + 3 * u * u * t * p1.yNm + 3 * u * t * t * p2.yNm + t * t * t * p3.yNm);
        rawPts.push({ xNm, yNm });
      }
      mode = 'L';
      continue;
    }
    if (mode === 'Q') {
      // EasyEDA quadratic Bezier: 4 numbers [cx, cy, endX, endY]
      if (idx + 3 >= src.length) return null;
      const cx = Number(src[idx]);
      const cy = Number(src[idx + 1]);
      const nx = Number(src[idx + 2]);
      const ny = Number(src[idx + 3]);
      idx += 4;
      if (![cx, cy, nx, ny].every(Number.isFinite)) return null;
      const p0 = rawPts[rawPts.length - 1];
      const p1 = { xNm: milToNm(cx), yNm: milToNm(cy) };
      const p2 = { xNm: milToNm(nx), yNm: milToNm(ny) };
      const steps = 6;
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        const u = 1 - t;
        const xNm = Math.round(u * u * p0.xNm + 2 * u * t * p1.xNm + t * t * p2.xNm);
        const yNm = Math.round(u * u * p0.yNm + 2 * u * t * p1.yNm + t * t * p2.yNm);
        rawPts.push({ xNm, yNm });
      }
      mode = 'L';
      continue;
    }
    // Line vertex pair
    if (idx + 1 >= src.length) break;
    const nx = Number(src[idx]);
    const ny = Number(src[idx + 1]);
    idx += 2;
    if (![nx, ny].every(Number.isFinite)) return null;
    rawPts.push({ xNm: milToNm(nx), yNm: milToNm(ny) });
  }

  if (rawPts.length < 2) return null;
  const first = rawPts[0];
  const last = rawPts[rawPts.length - 1];
  const closed = rawPts.length >= 3 && Math.hypot(first.xNm - last.xNm, first.yNm - last.yNm) <= 150_000;
  const cleaned = dedupeConsecutivePoints(rawPts);
  if (cleaned.length < (closed ? 3 : 2)) return null;
  return {
    points: cleaned,
    closed,
    kind: closed && isAxisAlignedRectPolygon(cleaned) ? 'rect' : 'polygon',
  };
}

export function polygonBoundsNm(poly: ReadonlyArray<PointNm>): BoundsNm {
  let minXNm = Infinity;
  let minYNm = Infinity;
  let maxXNm = -Infinity;
  let maxYNm = -Infinity;
  for (const p of poly) {
    if (p.xNm < minXNm) minXNm = p.xNm;
    if (p.yNm < minYNm) minYNm = p.yNm;
    if (p.xNm > maxXNm) maxXNm = p.xNm;
    if (p.yNm > maxYNm) maxYNm = p.yNm;
  }
  return { minXNm, minYNm, maxXNm, maxYNm };
}

/** Signed polygon area in mm² (>0 = CCW, <0 = CW). */
export function signedPolygonAreaMm2(poly: ReadonlyArray<PointNm>): number {
  const n = poly.length;
  if (n < 3) return 0;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    acc += (a.xNm / 1e6) * (b.yNm / 1e6) - (b.xNm / 1e6) * (a.yNm / 1e6);
  }
  return 0.5 * acc;
}

export function polygonAreaMm2(poly: ReadonlyArray<PointNm>): number {
  return Math.abs(signedPolygonAreaMm2(poly));
}

export function ensureCcwPolygon(poly: ReadonlyArray<PointNm>): PointNm[] {
  const copy = poly.map((p) => ({ xNm: p.xNm, yNm: p.yNm }));
  return signedPolygonAreaMm2(copy) < 0 ? copy.reverse() : copy;
}

/** True iff the polygon is an axis-aligned 4-corner rectangle matching its own bbox. */
export function isAxisAlignedRectPolygon(poly: ReadonlyArray<PointNm>, tolNm = 15_000): boolean {
  if (poly.length !== 4) return false;
  const bb = polygonBoundsNm(poly);
  if (bb.maxXNm - bb.minXNm <= tolNm || bb.maxYNm - bb.minYNm <= tolNm) return false;
  const area = polygonAreaMm2(poly);
  const bbArea = ((bb.maxXNm - bb.minXNm) / 1e6) * ((bb.maxYNm - bb.minYNm) / 1e6);
  if (Math.abs(area - bbArea) > Math.max(0.05, bbArea * 1e-3)) return false;
  return poly.every(
    (p) =>
      (Math.abs(p.xNm - bb.minXNm) <= tolNm || Math.abs(p.xNm - bb.maxXNm) <= tolNm) &&
      (Math.abs(p.yNm - bb.minYNm) <= tolNm || Math.abs(p.yNm - bb.maxYNm) <= tolNm),
  );
}

function pointOnSegmentNm(pt: PointNm, a: PointNm, b: PointNm): boolean {
  const ax = BigInt(a.xNm);
  const ay = BigInt(a.yNm);
  const bx = BigInt(b.xNm);
  const by = BigInt(b.yNm);
  const px = BigInt(pt.xNm);
  const py = BigInt(pt.yNm);
  const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
  if (cross !== 0n) return false;
  const minX = ax < bx ? ax : bx;
  const maxX = ax > bx ? ax : bx;
  const minY = ay < by ? ay : by;
  const maxY = ay > by ? ay : by;
  return px >= minX && px <= maxX && py >= minY && py <= maxY;
}

/** Exact BigInt point-in-polygon (ray casting) with exact boundary inclusion. */
export function pointInOrOnPolygonNm(pt: PointNm, poly: ReadonlyArray<PointNm>): boolean {
  const n = poly.length;
  if (n < 3) return false;
  let inside = false;
  const px = BigInt(pt.xNm);
  const py = BigInt(pt.yNm);
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const a = poly[j];
    const b = poly[i];
    if (pointOnSegmentNm(pt, a, b)) return true;
    const ay = BigInt(a.yNm);
    const by = BigInt(b.yNm);
    if ((ay > py) !== (by > py)) {
      const ax = BigInt(a.xNm);
      const bx = BigInt(b.xNm);
      const dy = by - ay;
      const lhs = (px - ax) * dy;
      const rhs = (bx - ax) * (py - ay);
      const crosses = dy > 0n ? lhs < rhs : lhs > rhs;
      if (crosses) inside = !inside;
    }
  }
  return inside;
}

export function pointStrictlyInsidePolygonNm(pt: PointNm, poly: ReadonlyArray<PointNm>): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    if (pointOnSegmentNm(pt, poly[j], poly[i])) return false;
  }
  return pointInOrOnPolygonNm(pt, poly);
}

function orientSignNm(a: PointNm, b: PointNm, c: PointNm): -1 | 0 | 1 {
  const v =
    BigInt(b.xNm - a.xNm) * BigInt(c.yNm - a.yNm) -
    BigInt(b.yNm - a.yNm) * BigInt(c.xNm - a.xNm);
  return v > 0n ? 1 : v < 0n ? -1 : 0;
}

export function segmentsProperlyIntersectNm(
  a: PointNm,
  b: PointNm,
  c: PointNm,
  d: PointNm,
): boolean {
  if (
    Math.max(a.xNm, b.xNm) < Math.min(c.xNm, d.xNm) ||
    Math.max(c.xNm, d.xNm) < Math.min(a.xNm, b.xNm) ||
    Math.max(a.yNm, b.yNm) < Math.min(c.yNm, d.yNm) ||
    Math.max(c.yNm, d.yNm) < Math.min(a.yNm, b.yNm)
  ) {
    return false;
  }
  const o1 = orientSignNm(a, b, c);
  const o2 = orientSignNm(a, b, d);
  const o3 = orientSignNm(c, d, a);
  const o4 = orientSignNm(c, d, b);
  return o1 !== 0 && o2 !== 0 && o1 !== o2 && o3 !== 0 && o4 !== 0 && o3 !== o4;
}

function pointInPolygon2xBigInt(
  px2: bigint,
  py2: bigint,
  poly: ReadonlyArray<PointNm>,
): [boolean, boolean] {
  const n = poly.length;
  if (n < 3) return [false, false];
  let inside = false;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const ax = BigInt(Math.round(a.xNm)) * 2n;
    const ay = BigInt(Math.round(a.yNm)) * 2n;
    const bx = BigInt(Math.round(b.xNm)) * 2n;
    const by = BigInt(Math.round(b.yNm)) * 2n;
    const cross = (bx - ax) * (py2 - ay) - (by - ay) * (px2 - ax);
    const minX = ax < bx ? ax : bx;
    const maxX = ax > bx ? ax : bx;
    const minY = ay < by ? ay : by;
    const maxY = ay > by ? ay : by;
    if (cross === 0n && px2 >= minX && px2 <= maxX && py2 >= minY && py2 <= maxY) {
      return [true, false];
    }
    if ((ay > py2) !== (by > py2)) {
      const dy = by - ay;
      const lhs = (px2 - ax) * dy;
      const rhs = (py2 - ay) * (bx - ax);
      if ((dy > 0n && lhs < rhs) || (dy < 0n && lhs > rhs)) {
        inside = !inside;
      }
    }
  }
  return [inside, inside];
}

/**
 * Exact rational Liang-Barsky test: does closed segment `(p, q)` intersect the OPEN
 * rectangle `(x0, x1) × (y0, y1)`? Zero floating-point, zero division, exact `BigInt`.
 */
function segIntersectsOpenBoxBigInt(
  p: PointNm,
  q: PointNm,
  x0: bigint,
  y0: bigint,
  x1: bigint,
  y1: bigint,
): boolean {
  const px = BigInt(Math.round(p.xNm));
  const py = BigInt(Math.round(p.yNm));
  const qx = BigInt(Math.round(q.xNm));
  const qy = BigInt(Math.round(q.yNm));

  let loN = 0n;
  let loD = 1n;
  let loOpen = false;
  let hiN = 1n;
  let hiD = 1n;
  let hiOpen = false;

  const axes: ReadonlyArray<[bigint, bigint, bigint, bigint]> = [
    [px, qx - px, x0, x1],
    [py, qy - py, y0, y1],
  ];
  for (const [pa, da, loB, hiB] of axes) {
    if (da === 0n) {
      if (pa <= loB || pa >= hiB) return false;
      continue;
    }
    let aN: bigint;
    let bN: bigint;
    let den: bigint;
    if (da > 0n) {
      aN = loB - pa;
      bN = hiB - pa;
      den = da;
    } else {
      aN = pa - hiB;
      bN = pa - loB;
      den = -da;
    }
    const cmpLo = aN * loD - loN * den;
    if (cmpLo > 0n) {
      loN = aN;
      loD = den;
      loOpen = true;
    } else if (cmpLo === 0n) {
      loOpen = true;
    }
    const cmpHi = bN * hiD - hiN * den;
    if (cmpHi < 0n) {
      hiN = bN;
      hiD = den;
      hiOpen = true;
    } else if (cmpHi === 0n) {
      hiOpen = true;
    }
  }
  const lhs = loN * hiD;
  const rhs = hiN * loD;
  return lhs < rhs || (lhs === rhs && !loOpen && !hiOpen);
}

function segmentsTouchOrIntersectNm(a: PointNm, b: PointNm, c: PointNm, d: PointNm): boolean {
  if (segmentsProperlyIntersectNm(a, b, c, d)) return true;
  const onSeg = (p: PointNm, q: PointNm, r: PointNm): boolean => {
    const ax = BigInt(Math.round(p.xNm));
    const ay = BigInt(Math.round(p.yNm));
    const bx = BigInt(Math.round(q.xNm));
    const by = BigInt(Math.round(q.yNm));
    const rx = BigInt(Math.round(r.xNm));
    const ry = BigInt(Math.round(r.yNm));
    const cross = (bx - ax) * (ry - ay) - (by - ay) * (rx - ax);
    return (
      cross === 0n &&
      rx >= (ax < bx ? ax : bx) &&
      rx <= (ax > bx ? ax : bx) &&
      ry >= (ay < by ? ay : by) &&
      ry <= (ay > by ? ay : by)
    );
  };
  return onSeg(a, b, c) || onSeg(a, b, d) || onSeg(c, d, a) || onSeg(c, d, b);
}

function isSimplePolygonNm(poly: ReadonlyArray<PointNm>): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = poly[j];
      const d = poly[(j + 1) % n];
      if (segmentsTouchOrIntersectNm(a, b, c, d)) return false;
    }
  }
  return true;
}

// Intersect adjacent inward-offset edges. A change of topology (pinched neck,
// disappearing edge, multiple islands) needs a polygon clipper, never a bbox pour.
export function insetBoardOutlineNm(outline: readonly PointNm[], insetNm: number): PointNm[] {
  if (!Number.isFinite(insetNm) || insetNm <= 0) throw new Error('无效的铺铜内缩距离');
  const pts: PointNm[] = [];
  for (const { xNm, yNm } of outline) {
    if (!Number.isSafeInteger(xNm) || !Number.isSafeInteger(yNm)) throw new Error('板框顶点坐标无效');
    const prev = pts[pts.length - 1];
    if (!prev || xNm !== prev.xNm || yNm !== prev.yNm) pts.push({ xNm, yNm });
  }
  const last = pts[pts.length - 1];
  if (last && last.xNm === pts[0].xNm && last.yNm === pts[0].yNm) pts.pop();
  const outer = ensureCcwPolygon(pts);
  if (!(signedPolygonAreaMm2(outer) > 0) || !isSimplePolygonNm(outer)) throw new Error('板框多边形退化或自交');
  const n = outer.length;
  const normals = outer.map((a, i) => {
    const b = outer[(i + 1) % n];
    const dx = b.xNm - a.xNm;
    const dy = b.yNm - a.yNm;
    const len = Math.hypot(dx, dy);
    return { x: -dy / len, y: dx / len };
  });
  const invalid = '板框过小或内缩后轮廓发生折返或自交，请减小铺铜内缩距离';
  const inner = outer.map((p, i) => {
    const u = normals[(i + n - 1) % n];
    const v = normals[i];
    const denom = 1 + u.x * v.x + u.y * v.y;
    if (denom < 1e-9) throw new Error(invalid);
    return {
      xNm: Math.round(p.xNm + (u.x + v.x) * insetNm / denom),
      yNm: Math.round(p.yNm + (u.y + v.y) * insetNm / denom),
    };
  });
  if (!(signedPolygonAreaMm2(inner) > 0) || !isSimplePolygonNm(inner) ||
      !pointStrictlyInsidePolygonNm(inner[0], outer)) throw new Error(invalid);
  const distanceToEdge = (p: PointNm, a: PointNm, b: PointNm) => {
    const dx = b.xNm - a.xNm;
    const dy = b.yNm - a.yNm;
    const px = p.xNm - a.xNm;
    const py = p.yNm - a.yNm;
    const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
    return Math.hypot(px - t * dx, py - t * dy);
  };
  for (let i = 0; i < n; i++) {
    const a = inner[i], b = inner[(i + 1) % n];
    if ((b.xNm - a.xNm) * normals[i].y - (b.yNm - a.yNm) * normals[i].x <= 0) throw new Error(invalid);
    for (let j = 0; j < n; j++) {
      const c = outer[j], d = outer[(j + 1) % n];
      // Check both directions, including concave corners. Allow 2 nm for dual-endpoint integer rounding.
      if (segmentsProperlyIntersectNm(a, b, c, d) || distanceToEdge(a, c, d) < insetNm - 2 ||
          distanceToEdge(c, a, b) < insetNm - 2) throw new Error(invalid);
    }
  }
  return inner;
}

function canonicalizeCcwPolygon(pts: ReadonlyArray<PointNm>): PointNm[] {
  const ccw = ensureCcwPolygon(pts);
  if (ccw.length <= 1) return ccw;
  let bestIdx = 0;
  for (let i = 1; i < ccw.length; i++) {
    const cur = ccw[i];
    const best = ccw[bestIdx];
    if (cur.xNm < best.xNm || (cur.xNm === best.xNm && cur.yNm < best.yNm)) {
      bestIdx = i;
    }
  }
  if (bestIdx === 0) return ccw;
  return [...ccw.slice(bestIdx), ...ccw.slice(0, bestIdx)];
}

/**
 * Exact O(|outer| + sum|holes|) check using the connected-open-box Jordan theorem
 * (ported verbatim from `packages/eda-core/src/pcb_legalize.rs::box_inside_board_polygon`).
 * Immune to flush-hole, triangular-hole, and concave U-notch counterexamples.
 */
export function boxInsideBoardPolygonNm(
  b: BoundsNm,
  outer: ReadonlyArray<PointNm>,
  holes: ReadonlyArray<ReadonlyArray<PointNm>> = [],
  edgeMarginNm = 0,
): boolean {
  if (outer.length < 3) return true;
  const margin = Math.round(edgeMarginNm);
  const minX = Math.round(b.minXNm) - margin;
  const minY = Math.round(b.minYNm) - margin;
  const maxX = Math.round(b.maxXNm) + margin;
  const maxY = Math.round(b.maxYNm) + margin;
  if (
    !Number.isFinite(minX) ||
    !Number.isFinite(minY) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxY) ||
    minX > maxX ||
    minY > maxY
  ) {
    return false;
  }

  const x0 = BigInt(minX);
  const y0 = BigInt(minY);
  const x1 = BigInt(maxX);
  const y1 = BigInt(maxY);
  const cx2 = x0 + x1;
  const cy2 = y0 + y1;

  if (x0 < x1 && y0 < y1) {
    const [, centerStrictInOuter] = pointInPolygon2xBigInt(cx2, cy2, outer);
    if (!centerStrictInOuter) return false;
    for (let i = 0; i < outer.length; i++) {
      if (segIntersectsOpenBoxBigInt(outer[i], outer[(i + 1) % outer.length], x0, y0, x1, y1)) {
        return false;
      }
    }
    for (const hole of holes) {
      if (hole.length < 3) continue;
      const [, centerStrictInHole] = pointInPolygon2xBigInt(cx2, cy2, hole);
      if (centerStrictInHole) return false;
      for (let i = 0; i < hole.length; i++) {
        if (segIntersectsOpenBoxBigInt(hole[i], hole[(i + 1) % hole.length], x0, y0, x1, y1)) {
          return false;
        }
      }
    }
    return true;
  }

  // Degenerate point or 1D segment fallback
  const p0: PointNm = { xNm: minX, yNm: minY };
  const p1: PointNm = { xNm: maxX, yNm: maxY };
  const [midInOuter] = pointInPolygon2xBigInt(cx2, cy2, outer);
  if (!pointInOrOnPolygonNm(p0, outer) || !pointInOrOnPolygonNm(p1, outer) || !midInOuter) {
    return false;
  }
  const notSamePt = p0.xNm !== p1.xNm || p0.yNm !== p1.yNm;
  if (notSamePt) {
    for (let i = 0; i < outer.length; i++) {
      if (segmentsProperlyIntersectNm(outer[i], outer[(i + 1) % outer.length], p0, p1)) return false;
    }
  }
  for (const hole of holes) {
    if (hole.length < 3) continue;
    const [, midStrictInHole] = pointInPolygon2xBigInt(cx2, cy2, hole);
    if (pointStrictlyInsidePolygonNm(p0, hole) || pointStrictlyInsidePolygonNm(p1, hole) || midStrictInHole) {
      return false;
    }
    if (notSamePt) {
      for (let i = 0; i < hole.length; i++) {
        if (segmentsProperlyIntersectNm(hole[i], hole[(i + 1) % hole.length], p0, p1)) return false;
      }
    }
  }
  return true;
}

/**
 * Exact Jordan containment check for an arbitrary convex 2D polygon (such as a rotated
 * component OBB inflated outward by `edgeMarginNm` along its local axes) inside `outer`
 * and completely outside every interior cutout `holes`.
 */
export function convexPolyInsideBoardPolygonNm(
  polyNm: ReadonlyArray<PointNm>,
  outer: ReadonlyArray<PointNm>,
  holes: ReadonlyArray<ReadonlyArray<PointNm>> = [],
): boolean {
  if (outer.length < 3 || polyNm.length < 3) return true;

  // 1. Center + every vertex of `polyNm` must lie strictly inside `outer` and outside all `holes`
  let sx = 0n;
  let sy = 0n;
  for (const pt of polyNm) {
    const px = BigInt(Math.round(pt.xNm));
    const py = BigInt(Math.round(pt.yNm));
    sx += px;
    sy += py;
    const [, strictInOuter] = pointInPolygon2xBigInt(px * 2n, py * 2n, outer);
    if (!strictInOuter) return false;
    for (const hole of holes) {
      if (hole.length < 3) continue;
      const [inOrOnHole] = pointInPolygon2xBigInt(px * 2n, py * 2n, hole);
      if (inOrOnHole) return false;
    }
  }
  const nBig = BigInt(polyNm.length);
  const cx2 = (sx * 2n) / nBig;
  const cy2 = (sy * 2n) / nBig;
  const [, centerInOuter] = pointInPolygon2xBigInt(cx2, cy2, outer);
  if (!centerInOuter) return false;
  for (const hole of holes) {
    if (hole.length < 3) continue;
    const [centerInHole] = pointInPolygon2xBigInt(cx2, cy2, hole);
    if (centerInHole) return false;
  }

  // 2. No edge of `polyNm` may touch or intersect any edge of `outer` or any `hole`
  for (let i = 0; i < polyNm.length; i++) {
    const a = polyNm[i];
    const b = polyNm[(i + 1) % polyNm.length];
    for (let j = 0; j < outer.length; j++) {
      if (segmentsTouchOrIntersectNm(a, b, outer[j], outer[(j + 1) % outer.length])) {
        return false;
      }
    }
    for (const hole of holes) {
      if (hole.length < 3) continue;
      for (let j = 0; j < hole.length; j++) {
        if (segmentsTouchOrIntersectNm(a, b, hole[j], hole[(j + 1) % hole.length])) {
          return false;
        }
      }
    }
  }

  // 3. No vertex of any `hole` (or concave reflex vertex of `outer`) may lie inside `polyNm`
  for (const hole of holes) {
    if (hole.length < 3) continue;
    const hv = hole[0];
    const [hvInPoly] = pointInPolygon2xBigInt(
      BigInt(Math.round(hv.xNm)) * 2n,
      BigInt(Math.round(hv.yNm)) * 2n,
      polyNm,
    );
    if (hvInPoly) return false;
  }
  return true;
}

/**
 * Stitch closed polylines and open Line/Arc/Polyline segments on Layer 11 into
 * one outer board boundary polygon and zero or more interior cutout holes.
 */
export function stitchOutlinePathsToLoopsNm(
  paths: ReadonlyArray<ParsedOutlinePathNm>,
  tolNm = 150_000,
): StitchedBoardOutlineNm | null {
  const loops: Array<{ points: PointNm[]; kind: BoardOutlineKind; cornerRadiusMm?: number }> = [];
  const openSegs: PointNm[][] = [];

  for (const p of paths) {
    if (p.closed && p.points.length >= 3) {
      loops.push({ points: dedupeConsecutivePoints(p.points), kind: p.kind, cornerRadiusMm: p.cornerRadiusMm });
    } else if (p.points.length >= 2) {
      openSegs.push(p.points.slice());
    }
  }

  let allClosed = true;
  if (openSegs.length > 0) {
    const used = new Array<boolean>(openSegs.length).fill(false);
    const dist = (a: PointNm, b: PointNm) => Math.hypot(a.xNm - b.xNm, a.yNm - b.yNm);

    for (let startIdx = 0; startIdx < openSegs.length; startIdx++) {
      if (used[startIdx]) continue;
      used[startIdx] = true;
      const chain = openSegs[startIdx].slice();

      let extended = true;
      while (extended) {
        extended = false;
        const head = chain[0];
        const tail = chain[chain.length - 1];
        const gapHeadTail = dist(head, tail);
        if (chain.length >= 3 && gapHeadTail <= tolNm) {
          // Before closing, check whether an unused short closing segment bridges tail -> head more tightly
          let bridgeIdx = -1;
          let bridgeReverse = false;
          let bridgeCost = gapHeadTail;
          for (let i = 0; i < openSegs.length; i++) {
            if (used[i]) continue;
            const seg = openSegs[i];
            const s0 = seg[0];
            const s1 = seg[seg.length - 1];
            const fwd = dist(tail, s0) + dist(s1, head);
            if (fwd < bridgeCost - 1) {
              bridgeCost = fwd;
              bridgeIdx = i;
              bridgeReverse = false;
            }
            const rev = dist(tail, s1) + dist(s0, head);
            if (rev < bridgeCost - 1) {
              bridgeCost = rev;
              bridgeIdx = i;
              bridgeReverse = true;
            }
          }
          if (bridgeIdx >= 0) {
            used[bridgeIdx] = true;
            const seg = bridgeReverse ? openSegs[bridgeIdx].slice().reverse() : openSegs[bridgeIdx].slice();
            chain.push(...seg.slice(1));
          }
          break;
        }

        let bestIdx = -1;
        let bestDist = tolNm + 1;
        let reverse = false;
        let prepend = false;

        for (let i = 0; i < openSegs.length; i++) {
          if (used[i]) continue;
          const seg = openSegs[i];
          const s0 = seg[0];
          const s1 = seg[seg.length - 1];
          const dTail0 = dist(tail, s0);
          if (dTail0 < bestDist) {
            bestDist = dTail0;
            bestIdx = i;
            reverse = false;
            prepend = false;
          }
          const dTail1 = dist(tail, s1);
          if (dTail1 < bestDist) {
            bestDist = dTail1;
            bestIdx = i;
            reverse = true;
            prepend = false;
          }
          const dHead1 = dist(head, s1);
          if (dHead1 < bestDist) {
            bestDist = dHead1;
            bestIdx = i;
            reverse = false;
            prepend = true;
          }
          const dHead0 = dist(head, s0);
          if (dHead0 < bestDist) {
            bestDist = dHead0;
            bestIdx = i;
            reverse = true;
            prepend = true;
          }
        }

        if (bestIdx >= 0 && bestDist <= tolNm) {
          used[bestIdx] = true;
          const seg = reverse ? openSegs[bestIdx].slice().reverse() : openSegs[bestIdx].slice();
          if (prepend) {
            chain.unshift(...seg.slice(0, -1));
          } else {
            chain.push(...seg.slice(1));
          }
          extended = true;
        }
      }

      const closed = chain.length >= 3 && dist(chain[0], chain[chain.length - 1]) <= tolNm;
      if (closed) {
        const cleaned = dedupeConsecutivePoints(chain);
        if (cleaned.length >= 3) {
          loops.push({
            points: cleaned,
            kind: isAxisAlignedRectPolygon(cleaned) ? 'rect' : 'polygon',
          });
        }
      } else {
        allClosed = false;
      }
    }
  }

  const validLoops = loops
    .map((l) => {
      const pts = canonicalizeCcwPolygon(l.points);
      return {
        ...l,
        points: pts,
        areaMm2: polygonAreaMm2(pts),
      };
    })
    .filter((l) => l.areaMm2 >= 0.5)
    .sort((a, b) => {
      if (Math.abs(b.areaMm2 - a.areaMm2) > 1e-6) return b.areaMm2 - a.areaMm2;
      const a0 = a.points[0];
      const b0 = b.points[0];
      return a0.xNm - b0.xNm || a0.yNm - b0.yNm;
    });

  if (validLoops.length === 0) return null;
  const outerLoop = validLoops[0];
  if (outerLoop.areaMm2 < 10.0) return null;
  if (!isSimplePolygonNm(outerLoop.points)) return null;

  const holes: PointNm[][] = [];
  for (let i = 1; i < validLoops.length; i++) {
    const candidate = validLoops[i];
    if (!isSimplePolygonNm(candidate.points)) return null;
    // Reject duplicate / coincident outer outlines instead of turning 100% of the board into a hole
    if (candidate.areaMm2 >= outerLoop.areaMm2 * 0.98) return null;
    // Every hole vertex must lie in-or-on outerLoop and no hole edge may properly cross outerLoop
    if (!candidate.points.every((pt) => pointInOrOnPolygonNm(pt, outerLoop.points))) {
      return null;
    }
    let crossesOuter = false;
    for (let hi = 0; hi < candidate.points.length && !crossesOuter; hi++) {
      const ha = candidate.points[hi];
      const hb = candidate.points[(hi + 1) % candidate.points.length];
      for (let oi = 0; oi < outerLoop.points.length; oi++) {
        if (
          segmentsProperlyIntersectNm(
            ha,
            hb,
            outerLoop.points[oi],
            outerLoop.points[(oi + 1) % outerLoop.points.length],
          )
        ) {
          crossesOuter = true;
          break;
        }
      }
    }
    if (crossesOuter) return null;
    const cx = Math.round(candidate.points.reduce((s, p) => s + p.xNm, 0) / candidate.points.length);
    const cy = Math.round(candidate.points.reduce((s, p) => s + p.yNm, 0) / candidate.points.length);
    const interiorWitness =
      pointStrictlyInsidePolygonNm({ xNm: cx, yNm: cy }, outerLoop.points) ||
      candidate.points.some((pt) => pointStrictlyInsidePolygonNm(pt, outerLoop.points));
    if (!interiorWitness) return null;
    holes.push(candidate.points);
  }

  const bbox = polygonBoundsNm(outerLoop.points);
  const netAreaMm2 = Math.max(
    1.0,
    outerLoop.areaMm2 - holes.reduce((s, h) => s + polygonAreaMm2(h), 0),
  );
  const kind: BoardOutlineKind =
    holes.length > 0
      ? 'polygon'
      : outerLoop.kind === 'rounded_rect'
        ? 'rounded_rect'
        : isAxisAlignedRectPolygon(outerLoop.points)
          ? 'rect'
          : 'polygon';

  return {
    outer: outerLoop.points,
    holes,
    bbox,
    areaMm2: Math.round(netAreaMm2 * 100) / 100,
    kind,
    ...(outerLoop.cornerRadiusMm ? { cornerRadiusMm: outerLoop.cornerRadiusMm } : {}),
    allClosed,
  };
}

/**
 * Rasterize board valid interior onto a `gridSize × gridSize` (default 8×8)
 * occupancy matrix in `[0, 1]` matching `BoardFlow-HG v2.1` `b[0..63]` layout
 * (`row * gridSize + col`, row 0 = bottom `minY`, col 0 = left `minX`).
 */
export function rasterizeBoardOccupancyGrid(
  bbox: BoundsNm,
  outer?: ReadonlyArray<PointNm>,
  holes: ReadonlyArray<ReadonlyArray<PointNm>> = [],
  gridSize = 8,
): Float32Array {
  const out = new Float32Array(gridSize * gridSize);
  if (!outer || outer.length < 3 || (holes.length === 0 && isAxisAlignedRectPolygon(outer))) {
    out.fill(1.0);
    return out;
  }
  const spanX = bbox.maxXNm - bbox.minXNm;
  const spanY = bbox.maxYNm - bbox.minYNm;
  if (spanX <= 0 || spanY <= 0) {
    out.fill(1.0);
    return out;
  }
  const sub = 4;
  const totalSamples = sub * sub;
  for (let row = 0; row < gridSize; row++) {
    for (let col = 0; col < gridSize; col++) {
      let insideCnt = 0;
      for (let sy = 0; sy < sub; sy++) {
        const yNm = Math.round(bbox.minYNm + ((row + (sy + 0.5) / sub) / gridSize) * spanY);
        for (let sx = 0; sx < sub; sx++) {
          const xNm = Math.round(bbox.minXNm + ((col + (sx + 0.5) / sub) / gridSize) * spanX);
          const pt = { xNm, yNm };
          if (pointInOrOnPolygonNm(pt, outer) && !holes.some((h) => pointStrictlyInsidePolygonNm(pt, h))) {
            insideCnt += 1;
          }
        }
      }
      out[row * gridSize + col] = insideCnt / totalSamples;
    }
  }
  return out;
}

/**
 * Decompose exterior/cutout void regions within `bbox` (e.g. chamfered corners,
 * L-shape notches, interior board holes) into conservative axis-aligned keepout
 * rectangles that never encroach on valid board interior.
 * Returns `[]` for plain rectangles with no holes (zero overhead & bit-exact compat).
 */
export function buildBoardVoidObstaclesNm(
  bbox: BoundsNm,
  outer?: ReadonlyArray<PointNm>,
  holes: ReadonlyArray<ReadonlyArray<PointNm>> = [],
): BoundsNm[] {
  if (!outer || outer.length < 3 || (holes.length === 0 && isAxisAlignedRectPolygon(outer))) {
    return [];
  }
  const wNm = bbox.maxXNm - bbox.minXNm;
  const hNm = bbox.maxYNm - bbox.minYNm;
  if (wNm <= 500_000 || hNm <= 500_000) return [];

  /**
   * Exact zero-bleed cell classifier using the connected-open-box Jordan theorem:
   * - `'void'` iff the entire open cell `(x0,x1)×(y0,y1)` lies strictly outside `outer`
   *   OR strictly inside one of `holes` (guaranteed 0 nm encroachment on valid board interior!).
   * - `'board'` iff the entire open cell lies strictly inside `outer` and outside all `holes`.
   * - `'mixed'` iff a boundary/hole edge passes through the open cell (candidate for 2x2 refinement).
   */
  const classifyCell = (x0: number, y0: number, x1: number, y1: number): 'void' | 'board' | 'mixed' => {
    if (x0 >= x1 || y0 >= y1) return 'board';
    const bx0 = BigInt(x0);
    const by0 = BigInt(y0);
    const bx1 = BigInt(x1);
    const by1 = BigInt(y1);
    const cx2 = bx0 + bx1;
    const cy2 = by0 + by1;

    for (let i = 0; i < outer.length; i++) {
      if (segIntersectsOpenBoxBigInt(outer[i], outer[(i + 1) % outer.length], bx0, by0, bx1, by1)) {
        return 'mixed';
      }
    }
    const [inOuter] = pointInPolygon2xBigInt(cx2, cy2, outer);
    if (!inOuter) return 'void';

    for (const h of holes) {
      if (h.length < 3) continue;
      let holeCross = false;
      for (let i = 0; i < h.length; i++) {
        if (segIntersectsOpenBoxBigInt(h[i], h[(i + 1) % h.length], bx0, by0, bx1, by1)) {
          holeCross = true;
          break;
        }
      }
      if (holeCross) return 'mixed';
      const [, strictInHole] = pointInPolygon2xBigInt(cx2, cy2, h);
      if (strictInHole) return 'void';
    }
    return 'board';
  };

  const targetCellNm = Math.max(800_000, Math.round(Math.min(wNm, hNm) / 28));
  const cols = Math.max(4, Math.min(36, Math.ceil(wNm / targetCellNm)));
  const rows = Math.max(4, Math.min(36, Math.ceil(hNm / targetCellNm)));
  const cellW = wNm / cols;
  const cellH = hNm / rows;

  const grid: boolean[][] = Array.from({ length: rows }, () => new Array<boolean>(cols).fill(false));
  const mixedCells: BoundsNm[] = [];
  for (let r = 0; r < rows; r++) {
    const y0 = Math.round(bbox.minYNm + r * cellH);
    const y1 = Math.round(bbox.minYNm + (r + 1) * cellH);
    for (let c = 0; c < cols; c++) {
      const x0 = Math.round(bbox.minXNm + c * cellW);
      const x1 = Math.round(bbox.minXNm + (c + 1) * cellW);
      const cls = classifyCell(x0, y0, x1, y1);
      if (cls === 'void') {
        grid[r][c] = true;
      } else if (cls === 'mixed') {
        mixedCells.push({ minXNm: x0, minYNm: y0, maxXNm: x1, maxYNm: y1 });
      }
    }
  }

  // Merge contiguous horizontal void runs per row, then vertically across adjacent rows
  interface Strip {
    c0: number;
    c1: number;
    r0: number;
    r1: number;
  }
  const active = new Map<string, Strip>();
  const finished: Strip[] = [];

  for (let r = 0; r < rows; r++) {
    const nextActive = new Map<string, Strip>();
    let c = 0;
    while (c < cols) {
      if (!grid[r][c]) {
        c += 1;
        continue;
      }
      const c0 = c;
      while (c < cols && grid[r][c]) c += 1;
      const c1 = c;
      const key = `${c0}:${c1}`;
      const prev = active.get(key);
      if (prev && prev.r1 === r) {
        prev.r1 = r + 1;
        nextActive.set(key, prev);
      } else {
        nextActive.set(key, { c0, c1, r0: r, r1: r + 1 });
      }
    }
    for (const [k, s] of active.entries()) {
      if (!nextActive.has(k)) finished.push(s);
    }
    active.clear();
    for (const [k, s] of nextActive.entries()) active.set(k, s);
  }
  for (const s of active.values()) finished.push(s);

  const out: BoundsNm[] = finished.map((s) => ({
    minXNm: Math.round(bbox.minXNm + s.c0 * cellW),
    minYNm: Math.round(bbox.minYNm + s.r0 * cellH),
    maxXNm: Math.round(bbox.minXNm + s.c1 * cellW),
    maxYNm: Math.round(bbox.minYNm + s.r1 * cellH),
  }));

  // Adaptive 2-level quadtree refinement on mixed boundary cells (captures 2.5mm rounded/chamfered
  // corners and narrow HV slots with zero bleed, capped to keep obstacle count compact for solvers)
  const MAX_REFINED_OBSTACLES = 96;
  const MIN_SUB_NM = 400_000;
  const refineCell = (cell: BoundsNm, depth: number): void => {
    if (out.length >= MAX_REFINED_OBSTACLES || depth <= 0) return;
    const w = cell.maxXNm - cell.minXNm;
    const h = cell.maxYNm - cell.minYNm;
    if (w < MIN_SUB_NM * 2 || h < MIN_SUB_NM * 2) return;
    const xm = Math.round(0.5 * (cell.minXNm + cell.maxXNm));
    const ym = Math.round(0.5 * (cell.minYNm + cell.maxYNm));
    const quads: BoundsNm[] = [
      { minXNm: cell.minXNm, minYNm: cell.minYNm, maxXNm: xm, maxYNm: ym },
      { minXNm: xm, minYNm: cell.minYNm, maxXNm: cell.maxXNm, maxYNm: ym },
      { minXNm: cell.minXNm, minYNm: ym, maxXNm: xm, maxYNm: cell.maxYNm },
      { minXNm: xm, minYNm: ym, maxXNm: cell.maxXNm, maxYNm: cell.maxYNm },
    ];
    for (const q of quads) {
      if (out.length >= MAX_REFINED_OBSTACLES) break;
      const cls = classifyCell(q.minXNm, q.minYNm, q.maxXNm, q.maxYNm);
      if (cls === 'void') {
        out.push(q);
      } else if (cls === 'mixed' && depth > 1) {
        refineCell(q, depth - 1);
      }
    }
  };
  for (const mc of mixedCells) {
    if (out.length >= MAX_REFINED_OBSTACLES) break;
    refineCell(mc, 2);
  }
  return out;
}

/**
 * Construct an EasyEDA Pro `TPCB_PolygonSourceArray` (mil units) for
 * rectangular, rounded-rectangle, or 45°-chamfered-rectangle board outlines.
 * Origin `(originXMm, originYMm)` is the top-left corner (EasyEDA convention:
 * board extends `+widthMm` in X and `-heightMm` in Y).
 */
export function buildOutlinePolygonSourceMil(spec: {
  shape: BoardOutlineShape;
  widthMm: number;
  heightMm: number;
  originXMm?: number;
  originYMm?: number;
  cornerMm?: number;
}): Array<'L' | 'R' | number> {
  const wMm = Math.max(5, spec.widthMm);
  const hMm = Math.max(5, spec.heightMm);
  const oxMm = Number.isFinite(spec.originXMm) ? spec.originXMm! : 0;
  const oyMm = Number.isFinite(spec.originYMm) ? spec.originYMm! : 0;
  const maxCorner = Math.min(wMm, hMm) * 0.45;
  const cMm =
    spec.shape === 'rect'
      ? 0
      : Math.max(0.2, Math.min(maxCorner, Number.isFinite(spec.cornerMm) ? spec.cornerMm! : 2.0));

  const x = mmToMil(oxMm);
  const y = mmToMil(oyMm);
  const w = mmToMil(wMm);
  const h = mmToMil(hMm);

  if (spec.shape === 'rect') {
    return ['R', x, y, w, h, 0, 0];
  }
  if (spec.shape === 'rounded_rect') {
    return ['R', x, y, w, h, 0, mmToMil(cMm)];
  }
  // 45° chamfered rectangle closed 8-vertex polyline (top-left origin, Y downward)
  const c = mmToMil(cMm);
  const x0 = x;
  const x1 = Math.round((x + w) * 1000) / 1000;
  const yTop = y;
  const yBot = Math.round((y - h) * 1000) / 1000;
  const r = (v: number) => Math.round(v * 1000) / 1000;
  return [
    r(x0 + c), yTop,
    'L',
    r(x1 - c), yTop,
    x1, r(yTop - c),
    x1, r(yBot + c),
    r(x1 - c), yBot,
    r(x0 + c), yBot,
    x0, r(yBot + c),
    x0, r(yTop - c),
    r(x0 + c), yTop,
  ];
}

/**
 * Recommend practical PCB rectangular sizes from total active footprint area
 * and largest single component span so PCB Orchestrator can proactively discuss
 * board dimensions with the user before drawing the outline.
 */
export function estimateRecommendedBoardSizesMm(
  totalFootprintAreaMm2: number,
  maxPartSpanMm = 10,
): BoardSizeRecommendation[] {
  const safeArea = Math.max(100, Number.isFinite(totalFootprintAreaMm2) ? totalFootprintAreaMm2 : 400);
  const minLong = Math.max(25, Math.ceil((maxPartSpanMm + 12) / 5) * 5);

  const pick = (factor: number, aspect: number, label: string, cornerMm: number, rationale: string) => {
    const target = safeArea * factor;
    let w = Math.ceil(Math.sqrt(target * aspect) / 5) * 5;
    let h = Math.ceil(Math.sqrt(target / aspect) / 5) * 5;
    if (w < minLong) {
      w = minLong;
      h = Math.max(25, Math.ceil(target / w / 5) * 5);
    }
    h = Math.max(25, h);
    return { label, widthMm: w, heightMm: h, cornerMm, rationale };
  };

  return [
    pick(2.4, 1.55, '紧凑型（建议圆角/倒角 2mm）', 2, '适合手板/紧凑外壳，留足走线与板边留空'),
    pick(3.2, 1.65, '舒适型（推荐默认，圆角/倒角 2.5mm）', 2.5, '散热敷铜、电源顺流与调试接口空间充裕'),
    pick(4.2, 1.5, '宽松调试型（圆角/倒角 3mm）', 3, '适合开发板/预留测试点与清晰丝印标注'),
  ];
}
