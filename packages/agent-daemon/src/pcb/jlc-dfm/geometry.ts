// Extracted from jlcOrderDfmCore.ts
import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';

// 2. Pure Geometry Helpers (adapted from src/dfm/geometry.ts & pad-spacing.ts)
// ============================================================================

export interface Point {
  x: number;
  y: number;
}

export interface LineSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export const NM_PER_MM = 1_000_000;
export const MIL_TO_MM = 0.0254;
export const nmToMm = (v: number): number => v / NM_PER_MM;
export const round3 = (v: number): number => Math.round(v * 1000) / 1000;

export function distance(p1: Point, p2: Point): number {
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

export function pointToLineSegmentDistance(point: Point, line: LineSegment): number {
  const dx = line.x2 - line.x1;
  const dy = line.y2 - line.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-18) return Math.hypot(point.x - line.x1, point.y - line.y1);
  const t = Math.max(0, Math.min(1, ((point.x - line.x1) * dx + (point.y - line.y1) * dy) / len2));
  return Math.hypot(point.x - (line.x1 + t * dx), point.y - (line.y1 + t * dy));
}

/**
 * Exact 2D segment-to-segment minimum Euclidean distance (capsule / stadium geometry).
 */
export function segmentDistance(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
  p4x: number,
  p4y: number,
): number {
  const d1x = p2x - p1x;
  const d1y = p2y - p1y;
  const d2x = p4x - p3x;
  const d2y = p4y - p3y;
  const rx = p1x - p3x;
  const ry = p1y - p3y;
  const a = d1x * d1x + d1y * d1y;
  const e = d2x * d2x + d2y * d2y;
  const f = d2x * rx + d2y * ry;
  const EPS = 1e-12;
  let s: number;
  let t: number;
  if (a <= EPS && e <= EPS) return Math.hypot(rx, ry);
  if (a <= EPS) {
    s = 0;
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * rx + d1y * ry;
    if (e <= EPS) {
      t = 0;
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y;
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const cx1 = p1x + s * d1x;
  const cy1 = p1y + s * d1y;
  const cx2 = p3x + t * d2x;
  const cy2 = p3y + t * d2y;
  return Math.hypot(cx1 - cx2, cy1 - cy2);
}

export function lineToLineSegmentDistance(line1: LineSegment, line2: LineSegment): number {
  return segmentDistance(line1.x1, line1.y1, line1.x2, line1.y2, line2.x1, line2.y1, line2.x2, line2.y2);
}

export function isPointOnLineSegment(point: Point, line: LineSegment, tolerance = 1e-6): boolean {
  const minX = Math.min(line.x1, line.x2);
  const maxX = Math.max(line.x1, line.x2);
  const minY = Math.min(line.y1, line.y2);
  const maxY = Math.max(line.y1, line.y2);
  if (
    point.x < minX - tolerance ||
    point.x > maxX + tolerance ||
    point.y < minY - tolerance ||
    point.y > maxY + tolerance
  ) {
    return false;
  }
  const cross = (point.x - line.x1) * (line.y2 - line.y1) - (point.y - line.y1) * (line.x2 - line.x1);
  return Math.abs(cross) < tolerance;
}

export function calculatePadRingWidth(padDiameter: number, holeDiameter: number): number {
  if (!holeDiameter || holeDiameter <= 0) return 0;
  return (padDiameter - holeDiameter) / 2;
}

export function getBoundingCircleDiameter(width: number, height: number): number {
  return Math.hypot(width, height);
}

export function areLinesParallel(line1: LineSegment, line2: LineSegment, tolerance = 1e-6): boolean {
  const dx1 = line1.x2 - line1.x1;
  const dy1 = line1.y2 - line1.y1;
  const dx2 = line2.x2 - line2.x1;
  const dy2 = line2.y2 - line2.y1;
  return Math.abs(dx1 * dy2 - dy1 * dx2) < tolerance;
}

export function parallelLineDistance(line1: LineSegment, line2: LineSegment): number {
  return pointToLineSegmentDistance({ x: line1.x1, y: line1.y1 }, line2);
}

export function pointToBoxDistanceMm(px: number, py: number, minX: number, minY: number, maxX: number, maxY: number): number {
  const dx = px < minX ? minX - px : px > maxX ? px - maxX : 0;
  const dy = py < minY ? minY - py : py > maxY ? py - maxY : 0;
  return Math.hypot(dx, dy);
}

export function segmentToBoxDistanceMm(seg: LineSegment, minX: number, minY: number, maxX: number, maxY: number): number {
  if (
    (seg.x1 >= minX && seg.x1 <= maxX && seg.y1 >= minY && seg.y1 <= maxY) ||
    (seg.x2 >= minX && seg.x2 <= maxX && seg.y2 >= minY && seg.y2 <= maxY)
  ) {
    return 0;
  }
  const d1 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, minX, minY, maxX, minY);
  const d2 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, maxX, minY, maxX, maxY);
  const d3 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, maxX, maxY, minX, maxY);
  const d4 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, minX, maxY, minX, minY);
  return Math.min(d1, d2, d3, d4);
}

export function boxToBoxGapMm(a: BoundsNm, b: BoundsNm): number {
  const dx = Math.max(0, b.minXNm - a.maxXNm, a.minXNm - b.maxXNm);
  const dy = Math.max(0, b.minYNm - a.maxYNm, a.minYNm - b.maxYNm);
  if (dx > 0 || dy > 0) return nmToMm(Math.hypot(dx, dy));
  // Overlapping: negative penetration depth (smallest separation needed)
  const ox = Math.min(a.maxXNm, b.maxXNm) - Math.max(a.minXNm, b.minXNm);
  const oy = Math.min(a.maxYNm, b.maxYNm) - Math.max(a.minYNm, b.minYNm);
  return -nmToMm(Math.min(ox, oy));
}

export function buildLoopEdgesMm(poly: ReadonlyArray<PointNm>): LineSegment[] {
  const edges: LineSegment[] = [];
  if (poly.length < 2) return edges;
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    edges.push({
      x1: nmToMm(p1.xNm),
      y1: nmToMm(p1.yNm),
      x2: nmToMm(p2.xNm),
      y2: nmToMm(p2.yNm),
    });
  }
  return edges;
}

export function rectToPolygonNm(b: BoundsNm): PointNm[] {
  return [
    { xNm: b.minXNm, yNm: b.minYNm },
    { xNm: b.maxXNm, yNm: b.minYNm },
    { xNm: b.maxXNm, yNm: b.maxYNm },
    { xNm: b.minXNm, yNm: b.maxYNm },
  ];
}

export function minPointToEdgesDistanceMm(pt: Point, edges: readonly LineSegment[]): number {
  let best = Infinity;
  for (const e of edges) {
    const d = pointToLineSegmentDistance(pt, e);
    if (d < best) best = d;
  }
  return best;
}

export function minSegmentToEdgesDistanceMm(seg: LineSegment, edges: readonly LineSegment[]): number {
  let best = Infinity;
  for (const e of edges) {
    const d = lineToLineSegmentDistance(seg, e);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

export function minBoxToEdgesDistanceMm(b: BoundsNm, edges: readonly LineSegment[]): number {
  const minX = nmToMm(b.minXNm);
  const minY = nmToMm(b.minYNm);
  const maxX = nmToMm(b.maxXNm);
  const maxY = nmToMm(b.maxYNm);
  let best = Infinity;
  for (const e of edges) {
    const d = segmentToBoxDistanceMm(e, minX, minY, maxX, maxY);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

// ============================================================================
