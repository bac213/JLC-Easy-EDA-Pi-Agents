/**
 * Fast deterministic multi-layer 2D spatial obstacle index (`BoardObstacleIndex`).
 *
 * Pure read-only spatial query engine (2.5mm uniform grid default) over a `Scene`:
 * - Pads (rotated OBB + drill holes + NPTH / SMD / THT layer semantics)
 * - Tracks (exact segments + fallback Line/Track/Arc obstacles + copper fills/embedded copper)
 * - Vias (board vias + footprint thermal vias, outer diameter & drill wall)
 * - Board cutouts, footprint slots/NPTH holes (native 0.30mm / 11.8mil rule), and M2-M4+ mounting holes (+1.30mm keepout)
 * - Keepout regions (respecting prohibit types: track / via / component / copper / pour / all)
 * - Component OBB bodies (exact SAT + Euclidean edge distance)
 * - Exact polygon/rect board outline edges
 * - Protected nets & protected primitive IDs (e.g. planar coils / locked traces)
 */
import { isAxisAlignedRectPolygon } from './boardGeometry.js';
import {
  bodyCurrentObbMm,
  computeMovedPartBoundsNm,
  computeObbPairCollisionMtvMm,
  isNonCardinalAngleDeg,
  isValidCopperLayer,
  normalizeAngleDeg,
  normalizeRefKey,
  obbAabbMm,
  obbCornersMm,
  pointInObbMm,
  type ObbMm,
} from './pcbPatch.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import type { Body, Pin, Scene } from './scene.js';

// ---------------------------------------------------------------------------
// Public Contract Types
// ---------------------------------------------------------------------------

export interface ObstacleHit {
  kind: 'pad' | 'track' | 'via' | 'region' | 'outline' | 'hole' | 'part_body' | 'protected';
  id?: string;
  ref?: string;
  pin?: string;
  net?: string;
  layer?: number;
  xMm: number;
  yMm: number;
  gapMm: number;
  requiredMm: number;
  reason: string;
}

export interface ObstacleCheckResult {
  ok: boolean;
  minGapMm: number;
  hits: ObstacleHit[];
}

export interface PadEscapeCheckResult {
  padKey: string;
  ref: string;
  pin: string;
  net: string;
  layer: number;
  xMm: number;
  yMm: number;
  widestClearanceMm: number;
  openDirections: number;
  blocked: boolean;
  blockers: ObstacleHit[];
}

export interface ViaPocket {
  xMm: number;
  yMm: number;
  minClearanceMm: number;
  distToAnchorMm?: number;
}

export interface ViaPairPocket {
  a: { xMm: number; yMm: number };
  b: { xMm: number; yMm: number };
  pitchMm: number;
  orientation: 'horizontal' | 'vertical';
  minClearanceMm: number;
  distToAnchorMm?: number;
}

export interface ViaPocketsResult {
  ok: true;
  scannedCount: number;
  pockets: ViaPocket[];
  pairPockets: ViaPairPocket[];
  durationMs: number;
}

export interface ExtraTrackObstacleInput {
  id?: string;
  net: string;
  layer: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
}

export interface ExtraViaObstacleInput {
  id?: string;
  net: string;
  xMm: number;
  yMm: number;
  diameterMm: number;
  holeMm: number;
}

export interface BoardObstacleIndexOptions {
  cellMm?: number;
  protectedNets?: Iterable<string>;
  protectedPrimitiveIds?: Iterable<string>;
  extraTracks?: ReadonlyArray<ExtraTrackObstacleInput>;
  extraVias?: ReadonlyArray<ExtraViaObstacleInput>;
  excludeTrackIds?: ReadonlySet<string>;
  excludeViaIds?: ReadonlySet<string>;
}

export interface CheckSegmentInput {
  layer: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  net: string;
  clearanceMm?: number;
  edgeClearanceMm?: number;
  slotClearanceMm?: number;
  ignorePadKeys?: ReadonlySet<string>;
}

export interface CheckViaInput {
  xMm: number;
  yMm: number;
  diameterMm: number;
  holeMm: number;
  net: string;
  layers?: readonly number[];
  clearanceMm?: number;
  holeGapMm?: number;
  edgeClearanceMm?: number;
  slotClearanceMm?: number;
  enforceSolderDam?: boolean;
}

export interface CheckPlacementObbInput {
  ref: string;
  obb: { cxMm: number; cyMm: number; wMm: number; hMm: number; angleDeg: number };
  layer: number;
  clearanceMm?: number;
  edgeClearanceMm?: number;
  holeKeepoutMm?: number;
  ignoreRefs?: ReadonlySet<string>;
}

export interface CheckPadEscapeInput {
  ref: string;
  pin: string;
  net: string;
  layer: number;
  xMm: number;
  yMm: number;
  wMm: number;
  hMm: number;
  requiredCorridorMm: number;
  clearanceMm: number;
}

export interface MinSegmentClearanceInput {
  layer: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  net: string;
  searchRadiusMm?: number;
  ignorePadKeys?: ReadonlySet<string>;
}

export interface FindViaPocketsInput {
  bboxMm: [number, number, number, number];
  net?: string;
  layers?: readonly number[];
  diameterMm: number;
  holeMm: number;
  clearanceMm: number;
  strideMm?: number;
  nearMm?: [number, number];
  findPairs?: boolean;
  pairPitchMm?: number;
  limit?: number;
}

export interface FindPartPocketsInput {
  ref: string;
  nearMm?: [number, number];
  radiusMm?: number;
  strideMm?: number;
  anglesDeg?: readonly number[];
  layer?: 1 | 2;
  clearanceMm?: number;
  edgeClearanceMm?: number;
  holeKeepoutMm?: number;
  ignoreRefs?: ReadonlySet<string>;
  minMoveMm?: number;
  limit?: number;
  obbSizeMm?: { wMm: number; hMm: number };
  targetAnchorsByNet?: ReadonlyMap<string, ReadonlyArray<{ xMm: number; yMm: number; layer?: number }>>;
}

export interface PartPocket {
  label: 'P1' | 'P2' | 'P3' | string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  minClearanceMm: number;
  distToOriginMm: number;
  affinityScore: number;
  reason: string;
  wMm?: number;
  hMm?: number;
  layer?: number;
  gndInPour?: boolean;
  nearestAnchorSummary?: string;
}

// ---------------------------------------------------------------------------
// Internal Indexed Types & Constants
// ---------------------------------------------------------------------------

interface AabbMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

type ProhibitKind = 'track' | 'via' | 'component' | 'copper' | 'pour' | 'all';

interface IndexedPad {
  id: string;
  key: string;
  keyUpper: string;
  ref: string;
  refUpper: string;
  pin: string;
  net: string;
  netUpper: string;
  layer: number;
  isThroughHole: boolean;
  xMm: number;
  yMm: number;
  obb: ObbMm;
  aabb: AabbMm;
  holeRadiusMm: number;
  metallized: boolean;
  isExposedPad: boolean;
  isTwoPinPassive: boolean;
  isProtected: boolean;
  stamp: number;
}

interface IndexedTrack {
  id: string;
  net: string;
  netUpper: string;
  layer: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  halfWMm: number;
  aabb: AabbMm;
  isProtected: boolean;
  stamp: number;
}

interface IndexedVia {
  id: string;
  ref?: string;
  net: string;
  netUpper: string;
  xMm: number;
  yMm: number;
  diameterMm: number;
  radiusMm: number;
  holeMm: number;
  holeRadiusMm: number;
  aabb: AabbMm;
  isProtected: boolean;
  stamp: number;
}

interface IndexedCopperShape {
  id: string;
  ref?: string;
  label: string;
  net: string;
  netUpper: string;
  layer: number;
  isAllLayers: boolean;
  aabb: AabbMm;
  polygonMm?: ReadonlyArray<[number, number]>;
  isProtected: boolean;
  stamp: number;
}

interface IndexedRegion {
  id: string;
  name: string;
  layer: number;
  isAllLayers: boolean;
  prohibits: ReadonlySet<ProhibitKind>;
  aabb: AabbMm;
  polygonMm?: ReadonlyArray<[number, number]>;
  stamp: number;
}

interface IndexedHole {
  id: string;
  ref?: string;
  refUpper?: string;
  kind: 'cutout' | 'slot' | 'npth' | 'board_hole';
  aabb: AabbMm;
  cxMm: number;
  cyMm: number;
  circleRadiusMm?: number;
  polygonMm?: ReadonlyArray<[number, number]>;
  stamp: number;
}

interface IndexedMountingHole {
  id: string;
  ref?: string;
  refUpper?: string;
  cxMm: number;
  cyMm: number;
  outerRadiusMm: number;
  holeRadiusMm: number;
}

interface IndexedBody {
  id: string;
  ref: string;
  refUpper: string;
  layer: number;
  hasThroughHole: boolean;
  obb: ObbMm;
  aabb: AabbMm;
  stamp: number;
}

interface IndexedPour {
  id: string;
  net: string;
  netUpper: string;
  layer: number;
  aabb: AabbMm;
}

type ObstacleRuntimeMeta = Scene['obstacles'][number] & {
  ruleTypes?: ReadonlyArray<number>;
  prohibitTypes?: ReadonlyArray<string>;
  polygonMm?: ReadonlyArray<[number, number]>;
  regionName?: string;
};

const EPS = 1e-4;
const DEFAULT_CELL_MM = 2.5;
const DEFAULT_CLEARANCE_MM = 0.15;
const DEFAULT_HOLE_GAP_MM = 0.20;
const DEFAULT_SLOT_CLEARANCE_MM = 0.30; // EasyEDA Pro V4 11.8 mil native rule
const DEFAULT_EDGE_CLEARANCE_MM = 0.25;
const DEFAULT_PLACEMENT_CLEARANCE_MM = 0.25;
const DEFAULT_PLACEMENT_EDGE_MM = 0.30;
const DEFAULT_MOUNTING_HOLE_KEEPOUT_MM = 1.30; // ~50 mil screw-head keepout
const P4_PASSIVE_DAM_MM = 0.145; // ~5.8 mil
const P4_SMD_DAM_MM = 0.095; // ~3.8 mil
const PAD_ESCAPE_RAY_MM = 1.5;

const GND_NET_RE = /^(?:[adp]?gnd|ground|vss|agnd|dgnd|pgnd)(?:[_-]?\d+)?$/i;
const TWO_PIN_PASSIVE_REF_RE = /^(?:R|C|L|D|FB|LED)\d+$/i;
const MOUNTING_HOLE_REF_RE = /^(?:H|MH|HOLE|MTH|MTG)\d*$/i;
const EPAD_PIN_NAME_RE = /^(?:EP|EPAD|PAD|THERMAL|GND_EP|DAP)$/i;

const COMPASS_DIRS: ReadonlyArray<{ name: string; dx: number; dy: number }> = [
  { name: 'E', dx: 1, dy: 0 },
  { name: 'NE', dx: Math.SQRT1_2, dy: Math.SQRT1_2 },
  { name: 'N', dx: 0, dy: 1 },
  { name: 'NW', dx: -Math.SQRT1_2, dy: Math.SQRT1_2 },
  { name: 'W', dx: -1, dy: 0 },
  { name: 'SW', dx: -Math.SQRT1_2, dy: -Math.SQRT1_2 },
  { name: 'S', dx: 0, dy: -1 },
  { name: 'SE', dx: Math.SQRT1_2, dy: -Math.SQRT1_2 },
];

// ---------------------------------------------------------------------------
// Geometry Helpers (Pure 2D, mm units)
// ---------------------------------------------------------------------------

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function normNet(net?: string | null): string {
  return String(net ?? '').trim().toUpperCase();
}

function cellKey(ix: number, iy: number): number {
  return (ix + 1_000_000) * 2_000_001 + (iy + 1_000_000);
}

function aabbsDisjoint(a: AabbMm, b: AabbMm, margin = 0): boolean {
  return (
    a.maxX + margin < b.minX ||
    b.maxX + margin < a.minX ||
    a.maxY + margin < b.minY ||
    b.maxY + margin < a.minY
  );
}

function boundsNmToAabbMm(b: { minXNm: number; minYNm: number; maxXNm: number; maxYNm: number }): AabbMm {
  return {
    minX: b.minXNm / 1e6,
    minY: b.minYNm / 1e6,
    maxX: b.maxXNm / 1e6,
    maxY: b.maxYNm / 1e6,
  };
}

function polygonAabbMm(poly: ReadonlyArray<[number, number]>): AabbMm {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function closestPointOnSegMm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { x: number; y: number; dist: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) {
    return { x: ax, y: ay, dist: Math.hypot(px - ax, py - ay) };
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const qx = ax + t * dx;
  const qy = ay + t * dy;
  return { x: qx, y: qy, dist: Math.hypot(px - qx, py - qy) };
}

function distPointToSegMm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function segSegDistWithPointMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): { dist: number; x: number; y: number } {
  // Check intersection first
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  const qpx = cx - ax;
  const qpy = cy - ay;

  if (Math.abs(denom) > 1e-12) {
    const t = (qpx * sY - qpy * sX) / denom;
    const u = (qpx * rY - qpy * rX) / denom;
    if (t >= -1e-9 && t <= 1 + 1e-9 && u >= -1e-9 && u <= 1 + 1e-9) {
      const tc = Math.max(0, Math.min(1, t));
      return { dist: 0, x: ax + tc * rX, y: ay + tc * rY };
    }
  } else {
    // Parallel / collinear check
    const cross = qpx * rY - qpy * rX;
    if (Math.abs(cross) <= 1e-9) {
      const rLen2 = rX * rX + rY * rY;
      if (rLen2 > 1e-12) {
        const t0 = ((cx - ax) * rX + (cy - ay) * rY) / rLen2;
        const t1 = ((dx - ax) * rX + (dy - ay) * rY) / rLen2;
        const lo = Math.max(0, Math.min(t0, t1));
        const hi = Math.min(1, Math.max(t0, t1));
        if (lo <= hi + 1e-9) {
          const mid = 0.5 * (lo + hi);
          return { dist: 0, x: ax + mid * rX, y: ay + mid * rY };
        }
      }
    }
  }

  let best = closestPointOnSegMm(ax, ay, cx, cy, dx, dy);
  let bestX = 0.5 * (ax + best.x);
  let bestY = 0.5 * (ay + best.y);
  let bestDist = best.dist;

  const c2 = closestPointOnSegMm(bx, by, cx, cy, dx, dy);
  if (c2.dist < bestDist) {
    bestDist = c2.dist;
    bestX = 0.5 * (bx + c2.x);
    bestY = 0.5 * (by + c2.y);
  }
  const c3 = closestPointOnSegMm(cx, cy, ax, ay, bx, by);
  if (c3.dist < bestDist) {
    bestDist = c3.dist;
    bestX = 0.5 * (cx + c3.x);
    bestY = 0.5 * (cy + c3.y);
  }
  const c4 = closestPointOnSegMm(dx, dy, ax, ay, bx, by);
  if (c4.dist < bestDist) {
    bestDist = c4.dist;
    bestX = 0.5 * (dx + c4.x);
    bestY = 0.5 * (dy + c4.y);
  }
  return { dist: bestDist, x: bestX, y: bestY };
}

function signedDistPointToLocalBoxMm(lx: number, ly: number, hw: number, hh: number): number {
  const ex = Math.abs(lx) - hw;
  const ey = Math.abs(ly) - hh;
  if (ex > 0 || ey > 0) {
    return Math.hypot(Math.max(0, ex), Math.max(0, ey));
  }
  return Math.max(ex, ey); // negative penetration depth
}

function signedDistPointToAabbMm(px: number, py: number, b: AabbMm): number {
  const cx = 0.5 * (b.minX + b.maxX);
  const cy = 0.5 * (b.minY + b.maxY);
  const hw = 0.5 * (b.maxX - b.minX);
  const hh = 0.5 * (b.maxY - b.minY);
  return signedDistPointToLocalBoxMm(px - cx, py - cy, hw, hh);
}

function signedDistPointToObbMm(px: number, py: number, obb: ObbMm): number {
  const dx = px - obb.cx;
  const dy = py - obb.cy;
  if (obb.angleDeg === 0) {
    return signedDistPointToLocalBoxMm(dx, dy, obb.halfW, obb.halfH);
  }
  const rad = (-obb.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const lx = dx * c - dy * s;
  const ly = dx * s + dy * c;
  return signedDistPointToLocalBoxMm(lx, ly, obb.halfW, obb.halfH);
}

function distSegToLocalBoxMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  hw: number,
  hh: number,
): number {
  // Fast endpoint containment check
  const da = signedDistPointToLocalBoxMm(ax, ay, hw, hh);
  const db = signedDistPointToLocalBoxMm(bx, by, hw, hh);
  if (da <= 0 || db <= 0) {
    return Math.min(da, db);
  }

  // Liang-Barsky clip against [-hw, hw] x [-hh, hh]
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    clip(-dx, ax + hw) &&
    clip(dx, hw - ax) &&
    clip(-dy, ay + hh) &&
    clip(dy, hh - ay) &&
    t0 <= t1
  ) {
    const mid = 0.5 * (t0 + t1);
    return Math.min(0, signedDistPointToLocalBoxMm(ax + mid * dx, ay + mid * dy, hw, hh));
  }

  let best = Math.min(da, db);
  const lenSq = dx * dx + dy * dy;
  const corners: ReadonlyArray<[number, number]> = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  for (let i = 0; i < 4; i++) {
    const [cx, cy] = corners[i];
    const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / lenSq)) : 0;
    const d = Math.hypot(cx - (ax + t * dx), cy - (ay + t * dy));
    if (d < best) best = d;
  }
  return best;
}

function distSegToObbMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  obb: ObbMm,
): number {
  if (obb.angleDeg === 0) {
    return distSegToLocalBoxMm(ax - obb.cx, ay - obb.cy, bx - obb.cx, by - obb.cy, obb.halfW, obb.halfH);
  }
  const rad = (-obb.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dax = ax - obb.cx;
  const day = ay - obb.cy;
  const dbx = bx - obb.cx;
  const dby = by - obb.cy;
  return distSegToLocalBoxMm(
    dax * c - day * s,
    dax * s + day * c,
    dbx * c - dby * s,
    dbx * s + dby * c,
    obb.halfW,
    obb.halfH,
  );
}

function distSegToAabbMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  b: AabbMm,
): number {
  const cx = 0.5 * (b.minX + b.maxX);
  const cy = 0.5 * (b.minY + b.maxY);
  return distSegToLocalBoxMm(ax - cx, ay - cy, bx - cx, by - cy, 0.5 * (b.maxX - b.minX), 0.5 * (b.maxY - b.minY));
}

function pointInPolygonMm(
  px: number,
  py: number,
  poly: ReadonlyArray<[number, number]>,
  eps = 1e-5,
): boolean {
  const n = poly.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (distPointToSegMm(px, py, xi, yi, xj, yj) <= eps) {
      return true;
    }
    const intersects =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distPointToPolygonBoundaryMm(
  px: number,
  py: number,
  poly: ReadonlyArray<[number, number]>,
): number {
  const n = poly.length;
  if (n < 2) return Infinity;
  let best = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const d = distPointToSegMm(px, py, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
    if (d < best) best = d;
  }
  return best;
}

function distSegToPolygonRegionMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  poly: ReadonlyArray<[number, number]>,
): number {
  if (pointInPolygonMm(ax, ay, poly, 0) || pointInPolygonMm(bx, by, poly, 0)) {
    return -Math.min(
      distPointToPolygonBoundaryMm(ax, ay, poly),
      distPointToPolygonBoundaryMm(bx, by, poly),
    );
  }
  const n = poly.length;
  let best = Infinity;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const res = segSegDistWithPointMm(ax, ay, bx, by, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
    if (res.dist < best) {
      best = res.dist;
      if (best <= 0) return 0;
    }
  }
  return best;
}

function distObbToPolygonRegionMm(
  obb: ObbMm,
  poly: ReadonlyArray<[number, number]>,
): number {
  const corners = obbCornersMm(obb);
  for (const [cx, cy] of corners) {
    if (pointInPolygonMm(cx, cy, poly, 0)) return -0.01;
  }
  if (pointInPolygonMm(obb.cx, obb.cy, poly, 0)) return -0.01;
  for (const [vx, vy] of poly) {
    if (pointInObbMm(vx, vy, obb, 0)) return -0.01;
  }
  let best = Infinity;
  const n = poly.length;
  for (let e = 0; e < 4; e++) {
    const [ax, ay] = corners[e];
    const [bx, by] = corners[(e + 1) % 4];
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const res = segSegDistWithPointMm(ax, ay, bx, by, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
      if (res.dist < best) {
        best = res.dist;
        if (best <= 0) return 0;
      }
    }
  }
  return best;
}

function parseProhibitTypes(obs: ObstacleRuntimeMeta): Set<ProhibitKind> {
  const out = new Set<ProhibitKind>();
  if (Array.isArray(obs.prohibitTypes) && obs.prohibitTypes.length > 0) {
    for (const raw of obs.prohibitTypes) {
      const tok = String(raw ?? '').trim().toUpperCase();
      if (tok === 'ALL') out.add('all');
      else if (tok === 'TRACK' || tok === 'WIRE' || tok === 'WIRES' || tok === 'NO_WIRES') {
        out.add('track');
      } else if (tok === 'VIA' || tok === 'VIAS' || tok === 'NO_VIAS') {
        out.add('via');
      } else if (tok === 'COMPONENT' || tok === 'COMPONENTS' || tok === 'NO_COMPONENTS') {
        out.add('component');
      } else if (tok === 'COPPER' || tok === 'FILL' || tok === 'FILLS' || tok === 'NO_FILLS') {
        out.add('copper');
      } else if (tok === 'POUR' || tok === 'POURS' || tok === 'NO_POURS') {
        out.add('pour');
      }
    }
    return out;
  }
  if (Array.isArray(obs.ruleTypes) && obs.ruleTypes.length > 0) {
    for (const rt of obs.ruleTypes) {
      if (rt === 2) out.add('component');
      else if (rt === 5) {
        out.add('track');
        out.add('via');
      } else if (rt === 6) {
        out.add('copper');
      } else if (rt === 7) {
        out.add('pour');
      } else if (rt === 8) {
        out.add('copper');
        out.add('pour');
      } else if (rt === 9) {
        out.add('all');
      }
    }
    return out;
  }
  if (obs.type === 'Keepout') {
    out.add('track');
    out.add('via');
    out.add('component');
    out.add('copper');
    out.add('pour');
    out.add('all');
  } else {
    // Bare EasyEDA Region obstacle without explicit ruleTypes
    out.add('track');
    out.add('via');
    out.add('copper');
    out.add('pour');
  }
  return out;
}

function buildPadObbMm(part: Body, pin: Pin): ObbMm {
  const b = boundsNmToAabbMm(pin.bounds);
  const cx = 0.5 * (b.minX + b.maxX);
  const cy = 0.5 * (b.minY + b.maxY);
  const bw = Math.max(0.01, b.maxX - b.minX);
  const bh = Math.max(0.01, b.maxY - b.minY);
  const rot = normalizeAngleDeg(part.rotation);
  if (!isNonCardinalAngleDeg(rot)) {
    return { cx, cy, halfW: 0.5 * bw, halfH: 0.5 * bh, angleDeg: 0 };
  }
  // Invert AABB inflation when part is tilted at a non-cardinal angle
  const rad = (rot * Math.PI) / 180;
  const ac = Math.abs(Math.cos(rad));
  const as = Math.abs(Math.sin(rad));
  const det = ac * ac - as * as;
  if (Math.abs(det) > 0.15) {
    const w0 = (bw * ac - bh * as) / det;
    const h0 = (bh * ac - bw * as) / det;
    const diag = Math.hypot(bw, bh);
    if (w0 > 0.02 && h0 > 0.02 && Math.hypot(w0, h0) <= diag * 1.01) {
      return { cx, cy, halfW: 0.5 * w0, halfH: 0.5 * h0, angleDeg: rot };
    }
  }
  return { cx, cy, halfW: 0.5 * bw, halfH: 0.5 * bh, angleDeg: 0 };
}

function isPartExposedThermalPad(part: Body, pin: Pin, wMm: number, hMm: number): boolean {
  const minD = Math.min(wMm, hMm);
  const maxD = Math.max(wMm, hMm);
  if (minD >= 1.9 || maxD >= 2.4) return true;
  if (EPAD_PIN_NAME_RE.test(String(pin.number ?? '').trim())) return true;
  const refU = normalizeRefKey(part.ref);
  const netU = normNet(pin.net);
  if (
    refU.startsWith('U') &&
    GND_NET_RE.test(netU) &&
    minD >= 0.75 &&
    maxD >= 1.4 &&
    Math.hypot((pin.xNm - part.xNm) / 1e6, (pin.yNm - part.yNm) / 1e6) <= 0.4
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// BoardObstacleIndex
// ---------------------------------------------------------------------------

export class BoardObstacleIndex {
  private readonly cellMm: number;
  private readonly activeLayers: number[];
  private readonly protectedNets: Set<string>;
  private readonly protectedPrimitiveIds: Set<string>;

  private readonly boardAabb: AabbMm;
  private readonly outlinePts: Array<[number, number]>;
  private readonly outlineEdges: Array<[number, number, number, number]>;
  private readonly isAxisRectOutline: boolean;

  private readonly padsGrid = new Map<number, IndexedPad[]>();
  private readonly viasGrid = new Map<number, IndexedVia[]>();
  private readonly tracksByLayer = new Map<number, Map<number, IndexedTrack[]>>();
  private readonly copperShapesGrid = new Map<number, IndexedCopperShape[]>();
  private readonly regionsGrid = new Map<number, IndexedRegion[]>();
  private readonly holesGrid = new Map<number, IndexedHole[]>();
  private readonly bodiesGrid = new Map<number, IndexedBody[]>();

  private readonly allPads: IndexedPad[] = [];
  private readonly allVias: IndexedVia[] = [];
  private readonly allTracks: IndexedTrack[] = [];
  private readonly allRegions: IndexedRegion[] = [];
  private readonly allHoles: IndexedHole[] = [];
  private readonly allMountingHoles: IndexedMountingHole[] = [];
  private readonly allBodies: IndexedBody[] = [];
  private readonly allPours: IndexedPour[] = [];
  private readonly partsByRefUpper = new Map<string, Body>();

  private querySeq = 0;

  constructor(scene: Scene, opts?: BoardObstacleIndexOptions) {
    this.cellMm = Math.max(0.5, Number.isFinite(opts?.cellMm) ? opts!.cellMm! : DEFAULT_CELL_MM);
    this.protectedNets = new Set<string>();
    if (opts?.protectedNets) {
      for (const n of opts.protectedNets) {
        const u = normNet(n);
        if (u) this.protectedNets.add(u);
      }
    }
    this.protectedPrimitiveIds = new Set<string>();
    if (opts?.protectedPrimitiveIds) {
      for (const id of opts.protectedPrimitiveIds) {
        const s = String(id ?? '').trim();
        if (s) this.protectedPrimitiveIds.add(s);
      }
    }

    // Active copper layers
    const layerSet = new Set<number>();
    for (const l of scene.copperLayers ?? []) {
      if (isValidCopperLayer(l.id)) layerSet.add(l.id);
    }
    if (layerSet.size === 0) {
      layerSet.add(1);
      layerSet.add(2);
    }

    // Board outline & board holes
    this.boardAabb = boundsNmToAabbMm(scene.board);
    const hasCustomPoly =
      Array.isArray(scene.boardPolygon) &&
      scene.boardPolygon.length >= 3 &&
      !isAxisAlignedRectPolygon(scene.boardPolygon);
    if (hasCustomPoly) {
      this.outlinePts = scene.boardPolygon!.map((pt) => [pt.xNm / 1e6, pt.yNm / 1e6]);
      this.isAxisRectOutline = false;
    } else if (Array.isArray(scene.boardPolygon) && scene.boardPolygon.length >= 3) {
      this.outlinePts = scene.boardPolygon.map((pt) => [pt.xNm / 1e6, pt.yNm / 1e6]);
      this.isAxisRectOutline = true;
    } else {
      const b = this.boardAabb;
      this.outlinePts = [
        [b.minX, b.minY],
        [b.maxX, b.minY],
        [b.maxX, b.maxY],
        [b.minX, b.maxY],
      ];
      this.isAxisRectOutline = true;
    }
    this.outlineEdges = [];
    for (let i = 0; i < this.outlinePts.length; i++) {
      const p0 = this.outlinePts[i];
      const p1 = this.outlinePts[(i + 1) % this.outlinePts.length];
      this.outlineEdges.push([p0[0], p0[1], p1[0], p1[1]]);
    }

    // Board interior cutout polygons (`scene.boardHoles`)
    for (let i = 0; i < (scene.boardHoles ?? []).length; i++) {
      const rawHole = scene.boardHoles![i];
      if (!Array.isArray(rawHole) || rawHole.length < 3) continue;
      const polyMm: Array<[number, number]> = rawHole.map((pt) => [pt.xNm / 1e6, pt.yNm / 1e6]);
      const aabb = polygonAabbMm(polyMm);
      const hole: IndexedHole = {
        id: `__board_hole_${i}`,
        kind: 'board_hole',
        aabb,
        cxMm: 0.5 * (aabb.minX + aabb.maxX),
        cyMm: 0.5 * (aabb.minY + aabb.maxY),
        polygonMm: polyMm,
        stamp: 0,
      };
      this.addHole(hole);
    }

    const excludeTrackIds = opts?.excludeTrackIds;
    const excludeViaIds = opts?.excludeViaIds;

    // Index parts: pads, component OBB bodies, footprint holes/vias/embedded copper
    for (const part of scene.parts ?? []) {
      const partAabb = boundsNmToAabbMm(part.bounds);
      const overlapsBoard = !aabbsDisjoint(partAabb, this.boardAabb, 0.01);
      if (part.addIntoBom === false && (part.pins.length === 0 || !overlapsBoard)) {
        continue;
      }

      const refUpper = normalizeRefKey(part.ref);
      if (refUpper && !this.partsByRefUpper.has(refUpper)) {
        this.partsByRefUpper.set(refUpper, part);
      }
      const hasThru = part.pins.some((p) => p.layer === 12 || p.layer === 3 || (p.layer !== 1 && p.layer !== 2));
      const isTwoPinPassive = TWO_PIN_PASSIVE_REF_RE.test(part.ref) && part.pins.length === 2;
      const isMhRef = MOUNTING_HOLE_REF_RE.test(part.ref);

      // Component OBB body
      if (part.pins.length > 0 || part.addIntoBom !== false) {
        const obb = bodyCurrentObbMm(part);
        const bodyItem: IndexedBody = {
          id: part.id,
          ref: part.ref,
          refUpper,
          layer: part.layer === 2 ? 2 : 1,
          hasThroughHole: hasThru,
          obb,
          aabb: obbAabbMm(obb),
          stamp: 0,
        };
        this.allBodies.push(bodyItem);
        this.insertIntoGrid(this.bodiesGrid, bodyItem.aabb, bodyItem);
      }

      // Pads
      for (const pin of part.pins) {
        if (isValidCopperLayer(pin.layer)) layerSet.add(pin.layer);
        const obb = buildPadObbMm(part, pin);
        const aabb = obbAabbMm(obb);
        const wMm = obb.halfW * 2;
        const hMm = obb.halfH * 2;
        const holeWMm = (pin.holeWidthNm ?? 0) / 1e6;
        const holeHMm = (pin.holeHeightNm ?? 0) / 1e6;
        const holeDiaMm = Math.max(holeWMm, holeHMm);
        const holeRadiusMm = holeDiaMm * 0.5;
        const metallized = pin.metallized !== false;
        const isThroughHole =
          pin.layer === 12 ||
          pin.layer === 3 ||
          holeDiaMm > 0 ||
          (pin.layer !== 1 && pin.layer !== 2 && !(pin.layer >= 15 && pin.layer <= 44));
        const net = (pin.net ?? '').trim();
        const netUpper = normNet(net);

        // Non-plated mechanical hole pad -> index as hole obstacle + mounting hole
        if (!metallized && holeDiaMm > 0) {
          this.addHole({
            id: pin.id || `${part.ref}.${pin.number}:NPTH`,
            ref: part.ref,
            refUpper,
            kind: 'npth',
            aabb,
            cxMm: obb.cx,
            cyMm: obb.cy,
            circleRadiusMm: holeRadiusMm,
            stamp: 0,
          });
        }

        // Mounting hole detection (M2/M2.5/M3/M4+ screw head keepout)
        if (holeDiaMm >= 1.8 || (isMhRef && Math.max(holeDiaMm, Math.min(wMm, hMm)) >= 1.2)) {
          this.allMountingHoles.push({
            id: pin.id || `${part.ref}.${pin.number}`,
            ref: part.ref,
            refUpper,
            cxMm: obb.cx,
            cyMm: obb.cy,
            outerRadiusMm: Math.max(holeRadiusMm, Math.max(obb.halfW, obb.halfH)),
            holeRadiusMm: holeRadiusMm > 0 ? holeRadiusMm : Math.min(obb.halfW, obb.halfH),
          });
        }

        // Only plated / copper pads are copper obstacles
        if (metallized) {
          const padKey = `${part.ref}.${pin.number}`;
          const padItem: IndexedPad = {
            id: pin.id,
            key: padKey,
            keyUpper: `${refUpper}.${String(pin.number ?? '').trim().toUpperCase()}`,
            ref: part.ref,
            refUpper,
            pin: pin.number,
            net,
            netUpper,
            layer: isThroughHole ? 12 : pin.layer,
            isThroughHole,
            xMm: obb.cx,
            yMm: obb.cy,
            obb,
            aabb,
            holeRadiusMm,
            metallized,
            isExposedPad: isPartExposedThermalPad(part, pin, wMm, hMm),
            isTwoPinPassive,
            isProtected:
              (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
              (Boolean(pin.id) && this.protectedPrimitiveIds.has(pin.id)),
            stamp: 0,
          };
          this.allPads.push(padItem);
          this.insertIntoGrid(this.padsGrid, padItem.aabb, padItem);
        }
      }

      // Footprint-internal holes, thermal vias, and embedded copper
      for (const h of part.holes ?? []) {
        const hb = boundsNmToAabbMm(h.bounds);
        const hw = Math.max(0.01, hb.maxX - hb.minX);
        const hh = Math.max(0.01, hb.maxY - hb.minY);
        const cx = 0.5 * (hb.minX + hb.maxX);
        const cy = 0.5 * (hb.minY + hb.maxY);

        if (h.kind === 'via') {
          if (excludeViaIds?.has(h.id)) continue;
          const dia = Math.max(hw, hh);
          const holeD = Math.max(0.15, dia * 0.5);
          const net = (h.net ?? '').trim();
          const netUpper = normNet(net);
          this.addVia({
            id: h.id,
            ref: part.ref,
            net,
            netUpper,
            xMm: cx,
            yMm: cy,
            diameterMm: dia,
            radiusMm: dia * 0.5,
            holeMm: holeD,
            holeRadiusMm: holeD * 0.5,
            aabb: hb,
            isProtected:
              (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
              (Boolean(h.id) && this.protectedPrimitiveIds.has(h.id)),
            stamp: 0,
          });
        } else if (h.kind === 'copper') {
          const net = (h.net ?? '').trim();
          const netUpper = normNet(net);
          if (isValidCopperLayer(h.layer)) layerSet.add(h.layer);
          this.addCopperShape({
            id: h.id,
            ref: part.ref,
            label: `${part.ref}:COPPER`,
            net,
            netUpper,
            layer: h.layer,
            isAllLayers: h.layer === 12 || h.layer === 0,
            aabb: hb,
            isProtected:
              (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
              (Boolean(h.id) && this.protectedPrimitiveIds.has(h.id)),
            stamp: 0,
          });
        } else {
          // npth | slot | cutout
          const aspect = Math.max(hw, hh) / Math.max(0.01, Math.min(hw, hh));
          const isCircle = h.kind === 'npth' && aspect <= 1.15;
          const dia = Math.max(hw, hh);
          this.addHole({
            id: h.id,
            ref: part.ref,
            refUpper,
            kind: h.kind,
            aabb: hb,
            cxMm: cx,
            cyMm: cy,
            ...(isCircle ? { circleRadiusMm: dia * 0.5 } : {}),
            stamp: 0,
          });
          if (h.kind === 'npth' && (dia >= 1.8 || (isMhRef && dia >= 1.2))) {
            this.allMountingHoles.push({
              id: h.id,
              ref: part.ref,
              refUpper,
              cxMm: cx,
              cyMm: cy,
              outerRadiusMm: dia * 0.5,
              holeRadiusMm: dia * 0.5,
            });
          }
        }
      }
    }

    // Index exact scene tracks
    const indexedTrackIds = new Set<string>();
    for (const tr of scene.tracks ?? []) {
      if (excludeTrackIds?.has(tr.id)) continue;
      indexedTrackIds.add(tr.id);
      if (isValidCopperLayer(tr.layer)) layerSet.add(tr.layer);
      const x1 = tr.a.xNm / 1e6;
      const y1 = tr.a.yNm / 1e6;
      const x2 = tr.b.xNm / 1e6;
      const y2 = tr.b.yNm / 1e6;
      const widthMm = Math.max(0.05, tr.widthNm / 1e6);
      this.addTrackItem(tr.id, tr.net, tr.layer, x1, y1, x2, y2, widthMm);
    }

    // Index extra tracks
    if (opts?.extraTracks) {
      let extraSeq = 0;
      for (const tr of opts.extraTracks) {
        const id = tr.id ?? `__extra_tr_${++extraSeq}`;
        if (excludeTrackIds?.has(id)) continue;
        if (isValidCopperLayer(tr.layer)) layerSet.add(tr.layer);
        this.addTrackItem(id, tr.net, tr.layer, tr.x1Mm, tr.y1Mm, tr.x2Mm, tr.y2Mm, Math.max(0.05, tr.widthMm));
      }
    }

    // Index exact scene vias
    const indexedViaIds = new Set<string>();
    for (const v of scene.vias ?? []) {
      if (excludeViaIds?.has(v.id)) continue;
      indexedViaIds.add(v.id);
      const xMm = v.xNm / 1e6;
      const yMm = v.yNm / 1e6;
      const diameterMm = Math.max(0.15, v.diameterNm / 1e6);
      const holeMm = Math.max(0.1, v.holeNm / 1e6);
      const r = diameterMm * 0.5;
      const net = (v.net ?? '').trim();
      const netUpper = normNet(net);
      this.addVia({
        id: v.id,
        net,
        netUpper,
        xMm,
        yMm,
        diameterMm,
        radiusMm: r,
        holeMm,
        holeRadiusMm: holeMm * 0.5,
        aabb: { minX: xMm - r, minY: yMm - r, maxX: xMm + r, maxY: yMm + r },
        isProtected:
          (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
          (Boolean(v.id) && this.protectedPrimitiveIds.has(v.id)),
        stamp: 0,
      });
    }

    // Index extra vias
    if (opts?.extraVias) {
      let extraSeq = 0;
      for (const v of opts.extraVias) {
        const id = v.id ?? `__extra_via_${++extraSeq}`;
        if (excludeViaIds?.has(id)) continue;
        const diameterMm = Math.max(0.15, v.diameterMm);
        const holeMm = Math.max(0.1, v.holeMm);
        const r = diameterMm * 0.5;
        const net = (v.net ?? '').trim();
        const netUpper = normNet(net);
        this.addVia({
          id,
          net,
          netUpper,
          xMm: v.xMm,
          yMm: v.yMm,
          diameterMm,
          radiusMm: r,
          holeMm,
          holeRadiusMm: holeMm * 0.5,
          aabb: { minX: v.xMm - r, minY: v.yMm - r, maxX: v.xMm + r, maxY: v.yMm + r },
          isProtected:
            (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
            (Boolean(id) && this.protectedPrimitiveIds.has(id)),
          stamp: 0,
        });
      }
    }

    // Index copper pours (used for affinity / GND-in-pour scoring in findPartPockets; never block routing)
    const indexedPourIds = new Set<string>();
    for (const p of scene.pours ?? []) {
      const nu = normNet(p.net);
      if (!nu) continue;
      indexedPourIds.add(p.id);
      this.allPours.push({
        id: p.id,
        net: p.net,
        netUpper: nu,
        layer: p.layer,
        aabb: boundsNmToAabbMm(p.bounds),
      });
    }

    // Index scene.obstacles (vias/tracks fallback, keepout regions, fills, cutouts/holes)
    const hasBoardPolygon = Array.isArray(scene.boardPolygon) && scene.boardPolygon.length >= 3;
    for (const rawObs of scene.obstacles ?? []) {
      const o = rawObs as ObstacleRuntimeMeta;
      if (o.type === 'Pour' || o.type === 'Poured') {
        const nu = normNet(o.net);
        if (nu && !indexedPourIds.has(o.id)) {
          indexedPourIds.add(o.id);
          this.allPours.push({
            id: o.id,
            net: o.net,
            netUpper: nu,
            layer: o.layer,
            aabb: boundsNmToAabbMm(o.bounds),
          });
        }
        continue;
      }
      if (o.type === 'Line' && (indexedTrackIds.has(o.id) || excludeTrackIds?.has(o.id))) continue;
      if (o.type === 'Via' && (indexedViaIds.has(o.id) || excludeViaIds?.has(o.id))) continue;

      const aabb = boundsNmToAabbMm(o.bounds);
      const w = Math.max(0.01, aabb.maxX - aabb.minX);
      const h = Math.max(0.01, aabb.maxY - aabb.minY);
      const cx = 0.5 * (aabb.minX + aabb.maxX);
      const cy = 0.5 * (aabb.minY + aabb.maxY);

      if (o.type === 'Via') {
        const dia = Math.max(0.15, Math.max(w, h));
        const holeD = Math.max(0.1, dia * 0.5);
        const net = (o.net ?? '').trim();
        const netUpper = normNet(net);
        this.addVia({
          id: o.id,
          net,
          netUpper,
          xMm: cx,
          yMm: cy,
          diameterMm: dia,
          radiusMm: dia * 0.5,
          holeMm: holeD,
          holeRadiusMm: holeD * 0.5,
          aabb,
          isProtected:
            (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
            (Boolean(o.id) && this.protectedPrimitiveIds.has(o.id)),
          stamp: 0,
        });
      } else if (o.type === 'Hole' || o.type === 'Cutout' || o.type === 'BoardVoid') {
        if (o.type === 'BoardVoid' && hasBoardPolygon && o.id.startsWith('__board_void_')) {
          continue;
        }
        const aspect = Math.max(w, h) / Math.max(0.01, Math.min(w, h));
        const isCircle = o.type === 'Hole' && aspect <= 1.15;
        this.addHole({
          id: o.id,
          kind: o.type === 'Hole' ? 'npth' : 'cutout',
          aabb,
          cxMm: cx,
          cyMm: cy,
          ...(isCircle ? { circleRadiusMm: Math.max(w, h) * 0.5 } : {}),
          ...(Array.isArray(o.polygonMm) && o.polygonMm.length >= 3 ? { polygonMm: o.polygonMm } : {}),
          stamp: 0,
        });
        if (o.type === 'Hole' && Math.max(w, h) >= 1.8) {
          this.allMountingHoles.push({
            id: o.id,
            cxMm: cx,
            cyMm: cy,
            outerRadiusMm: Math.max(w, h) * 0.5,
            holeRadiusMm: Math.max(w, h) * 0.5,
          });
        }
      } else if (o.type === 'Region' || o.type === 'Keepout') {
        if (o.layer === 11) {
          this.addHole({
            id: o.id,
            kind: 'cutout',
            aabb,
            cxMm: cx,
            cyMm: cy,
            ...(Array.isArray(o.polygonMm) && o.polygonMm.length >= 3 ? { polygonMm: o.polygonMm } : {}),
            stamp: 0,
          });
          continue;
        }
        const prohibits = parseProhibitTypes(o);
        const reg: IndexedRegion = {
          id: o.id,
          name: o.regionName || o.id,
          layer: o.layer,
          isAllLayers: o.layer === 12 || o.layer === 0 || !isValidCopperLayer(o.layer),
          prohibits,
          aabb,
          ...(Array.isArray(o.polygonMm) && o.polygonMm.length >= 3 ? { polygonMm: o.polygonMm } : {}),
          stamp: 0,
        };
        this.allRegions.push(reg);
        this.insertIntoGrid(this.regionsGrid, reg.aabb, reg);
      } else if (o.type === 'Fill' || o.type === 'Line' || o.type === 'Track' || o.type === 'Arc' || o.type === 'Pad') {
        if (isValidCopperLayer(o.layer) || o.layer === 12 || o.layer === 0) {
          if (isValidCopperLayer(o.layer)) layerSet.add(o.layer);
          const net = (o.net ?? '').trim();
          const netUpper = normNet(net);
          this.addCopperShape({
            id: o.id,
            label: `${o.type}(${net || 'NC'})`,
            net,
            netUpper,
            layer: o.layer,
            isAllLayers: o.layer === 12 || o.layer === 0,
            aabb,
            ...(Array.isArray(o.polygonMm) && o.polygonMm.length >= 3 ? { polygonMm: o.polygonMm } : {}),
            isProtected:
              (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
              (Boolean(o.id) && this.protectedPrimitiveIds.has(o.id)),
            stamp: 0,
          });
        }
      }
    }

    this.activeLayers = [...layerSet].sort((a, b) => a - b);
  }

  // -------------------------------------------------------------------------
  // Grid Insertion Helpers
  // -------------------------------------------------------------------------

  private insertIntoGrid<T>(grid: Map<number, T[]>, aabb: AabbMm, item: T): void {
    const c = this.cellMm;
    const ix0 = Math.floor(aabb.minX / c);
    const ix1 = Math.floor(aabb.maxX / c);
    const iy0 = Math.floor(aabb.minY / c);
    const iy1 = Math.floor(aabb.maxY / c);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const key = cellKey(ix, iy);
        let bucket = grid.get(key);
        if (!bucket) {
          bucket = [];
          grid.set(key, bucket);
        }
        bucket.push(item);
      }
    }
  }

  private addTrackItem(
    id: string,
    netRaw: string,
    layer: number,
    x1Mm: number,
    y1Mm: number,
    x2Mm: number,
    y2Mm: number,
    widthMm: number,
  ): void {
    const halfWMm = widthMm * 0.5;
    const net = (netRaw ?? '').trim();
    const netUpper = normNet(net);
    const aabb: AabbMm = {
      minX: Math.min(x1Mm, x2Mm) - halfWMm,
      minY: Math.min(y1Mm, y2Mm) - halfWMm,
      maxX: Math.max(x1Mm, x2Mm) + halfWMm,
      maxY: Math.max(y1Mm, y2Mm) + halfWMm,
    };
    const item: IndexedTrack = {
      id,
      net,
      netUpper,
      layer,
      x1Mm,
      y1Mm,
      x2Mm,
      y2Mm,
      widthMm,
      halfWMm,
      aabb,
      isProtected:
        (Boolean(netUpper) && this.protectedNets.has(netUpper)) ||
        (Boolean(id) && this.protectedPrimitiveIds.has(id)),
      stamp: 0,
    };
    this.allTracks.push(item);
    let layerGrid = this.tracksByLayer.get(layer);
    if (!layerGrid) {
      layerGrid = new Map();
      this.tracksByLayer.set(layer, layerGrid);
    }
    this.insertIntoGrid(layerGrid, aabb, item);
  }

  private addVia(item: IndexedVia): void {
    this.allVias.push(item);
    this.insertIntoGrid(this.viasGrid, item.aabb, item);
  }

  private addCopperShape(item: IndexedCopperShape): void {
    this.insertIntoGrid(this.copperShapesGrid, item.aabb, item);
  }

  private addHole(item: IndexedHole): void {
    this.allHoles.push(item);
    this.insertIntoGrid(this.holesGrid, item.aabb, item);
  }

  // -------------------------------------------------------------------------
  // Protected Checks
  // -------------------------------------------------------------------------

  isProtectedNet(net: string): boolean {
    const u = normNet(net);
    return Boolean(u) && this.protectedNets.has(u);
  }

  isProtectedPrimitiveId(id: string): boolean {
    const s = String(id ?? '').trim();
    return Boolean(s) && this.protectedPrimitiveIds.has(s);
  }

  // -------------------------------------------------------------------------
  // Board Outline & Hole Distance Helpers
  // -------------------------------------------------------------------------

  private pointOutlineGapMm(px: number, py: number): number {
    if (this.isAxisRectOutline) {
      const b = this.boardAabb;
      const dx = Math.min(px - b.minX, b.maxX - px);
      const dy = Math.min(py - b.minY, b.maxY - py);
      if (dx >= 0 && dy >= 0) return Math.min(dx, dy);
      const outX = px < b.minX ? b.minX - px : px > b.maxX ? px - b.maxX : 0;
      const outY = py < b.minY ? b.minY - py : py > b.maxY ? py - b.maxY : 0;
      return -Math.hypot(outX, outY);
    }
    const edgeDist = distPointToPolygonBoundaryMm(px, py, this.outlinePts);
    return pointInPolygonMm(px, py, this.outlinePts, 1e-5) ? edgeDist : -edgeDist;
  }

  private segOutlineGapMm(ax: number, ay: number, bx: number, by: number): number {
    if (this.isAxisRectOutline) {
      const gA = this.pointOutlineGapMm(ax, ay);
      const gB = this.pointOutlineGapMm(bx, by);
      return Math.min(gA, gB);
    }
    const inA = pointInPolygonMm(ax, ay, this.outlinePts, 1e-5);
    const inB = pointInPolygonMm(bx, by, this.outlinePts, 1e-5);
    if (!inA || !inB) {
      return Math.min(this.pointOutlineGapMm(ax, ay), this.pointOutlineGapMm(bx, by));
    }
    let best = Infinity;
    for (const [ex1, ey1, ex2, ey2] of this.outlineEdges) {
      const res = segSegDistWithPointMm(ax, ay, bx, by, ex1, ey1, ex2, ey2);
      if (res.dist < best) best = res.dist;
    }
    return best;
  }

  private obbOutlineGapMm(obb: ObbMm): number {
    if (this.isAxisRectOutline && obb.angleDeg === 0) {
      const b = this.boardAabb;
      return Math.min(
        obb.cx - obb.halfW - b.minX,
        b.maxX - (obb.cx + obb.halfW),
        obb.cy - obb.halfH - b.minY,
        b.maxY - (obb.cy + obb.halfH),
      );
    }
    const corners = obbCornersMm(obb);
    let minCornerGap = Infinity;
    for (const [cx, cy] of corners) {
      const g = this.pointOutlineGapMm(cx, cy);
      if (g < minCornerGap) minCornerGap = g;
    }
    if (minCornerGap < 0) return minCornerGap;
    let best = minCornerGap;
    for (let e = 0; e < 4; e++) {
      const [ax, ay] = corners[e];
      const [bx, by] = corners[(e + 1) % 4];
      for (const [ex1, ey1, ex2, ey2] of this.outlineEdges) {
        const res = segSegDistWithPointMm(ax, ay, bx, by, ex1, ey1, ex2, ey2);
        if (res.dist < best) best = res.dist;
      }
    }
    return best;
  }

  private pointHoleDistMm(px: number, py: number, hole: IndexedHole): number {
    if (hole.circleRadiusMm !== undefined) {
      return Math.hypot(px - hole.cxMm, py - hole.cyMm) - hole.circleRadiusMm;
    }
    if (hole.polygonMm) {
      const d = distPointToPolygonBoundaryMm(px, py, hole.polygonMm);
      return pointInPolygonMm(px, py, hole.polygonMm, 0) ? -d : d;
    }
    return signedDistPointToAabbMm(px, py, hole.aabb);
  }

  private segHoleDistMm(ax: number, ay: number, bx: number, by: number, hole: IndexedHole): number {
    if (hole.circleRadiusMm !== undefined) {
      return distPointToSegMm(hole.cxMm, hole.cyMm, ax, ay, bx, by) - hole.circleRadiusMm;
    }
    if (hole.polygonMm) {
      return distSegToPolygonRegionMm(ax, ay, bx, by, hole.polygonMm);
    }
    return distSegToAabbMm(ax, ay, bx, by, hole.aabb);
  }

  private obbHoleDistMm(obb: ObbMm, hole: IndexedHole): number {
    if (hole.circleRadiusMm !== undefined) {
      return signedDistPointToObbMm(hole.cxMm, hole.cyMm, obb) - hole.circleRadiusMm;
    }
    if (hole.polygonMm) {
      return distObbToPolygonRegionMm(obb, hole.polygonMm);
    }
    const holeObb: ObbMm = {
      cx: hole.cxMm,
      cy: hole.cyMm,
      halfW: Math.max(0.01, 0.5 * (hole.aabb.maxX - hole.aabb.minX)),
      halfH: Math.max(0.01, 0.5 * (hole.aabb.maxY - hole.aabb.minY)),
      angleDeg: 0,
    };
    const mtv = computeObbPairCollisionMtvMm(obb, holeObb, 0.001);
    if (mtv.intersecting) return -Math.max(0.01, Math.hypot(mtv.mtvXMm, mtv.mtvYMm));
    if (mtv.colliding) return mtv.distanceMm;
    const distMtv = computeObbPairCollisionMtvMm(obb, holeObb, 100);
    return distMtv.distanceMm;
  }

  private normalizeIgnorePadSet(ignorePadKeys?: ReadonlySet<string>): Set<string> | null {
    if (!ignorePadKeys || ignorePadKeys.size === 0) return null;
    const out = new Set<string>();
    for (const k of ignorePadKeys) {
      const s = String(k ?? '').trim().toUpperCase();
      if (s) out.add(s);
    }
    return out.size > 0 ? out : null;
  }

  // -------------------------------------------------------------------------
  // 1. checkSegment
  // -------------------------------------------------------------------------

  checkSegment(seg: CheckSegmentInput): ObstacleCheckResult {
    const netU = normNet(seg.net);
    const layer = seg.layer;
    const ax = seg.x1Mm;
    const ay = seg.y1Mm;
    const bx = seg.x2Mm;
    const by = seg.y2Mm;
    const hw = Math.max(0, seg.widthMm * 0.5);
    const clr = Math.max(0, seg.clearanceMm ?? DEFAULT_CLEARANCE_MM);
    const edgeClr = seg.edgeClearanceMm !== undefined ? Math.max(0, seg.edgeClearanceMm) : DEFAULT_EDGE_CLEARANCE_MM;
    const rawSlotClr = seg.slotClearanceMm !== undefined ? Math.max(0, seg.slotClearanceMm) : DEFAULT_SLOT_CLEARANCE_MM;
    const slotClr = rawSlotClr > 0 ? Math.max(clr, rawSlotClr) : 0;
    const ignorePads = this.normalizeIgnorePadSet(seg.ignorePadKeys);

    const searchPad = hw + Math.max(clr, slotClr) + 0.05;
    const qBox: AabbMm = {
      minX: Math.min(ax, bx) - searchPad,
      minY: Math.min(ay, by) - searchPad,
      maxX: Math.max(ax, bx) + searchPad,
      maxY: Math.max(ay, by) + searchPad,
    };

    const hits: ObstacleHit[] = [];
    let minGap = Infinity;
    const stamp = ++this.querySeq;
    const c = this.cellMm;
    const ix0 = Math.floor(qBox.minX / c);
    const ix1 = Math.floor(qBox.maxX / c);
    const iy0 = Math.floor(qBox.minY / c);
    const iy1 = Math.floor(qBox.maxY / c);

    // 1. Pads
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.padsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const pad = bucket[i];
          if (pad.stamp === stamp) continue;
          pad.stamp = stamp;
          if (!pad.isThroughHole && pad.layer !== layer) continue;
          if (netU && pad.netUpper === netU) continue;
          if (ignorePads && ignorePads.has(pad.keyUpper)) continue;
          if (aabbsDisjoint(qBox, pad.aabb)) continue;
          const gap = distSegToObbMm(ax, ay, bx, by, pad.obb) - hw;
          if (gap < minGap) minGap = gap;
          if (gap < clr - EPS) {
            hits.push({
              kind: pad.isProtected ? 'protected' : 'pad',
              id: pad.id,
              ref: pad.ref,
              pin: pad.pin,
              net: pad.net,
              layer: pad.layer,
              xMm: r4(pad.xMm),
              yMm: r4(pad.yMm),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: pad.isProtected
                ? `导线(${seg.net || 'NC'})侵犯受保护焊盘 ${pad.key}(${pad.net || 'NC'})，净距 ${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm`
                : `导线(${seg.net || 'NC'})与异网焊盘 ${pad.key}(${pad.net || 'NC'}) 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 2. Vias (all layers)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.viasGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const via = bucket[i];
          if (via.stamp === stamp) continue;
          via.stamp = stamp;
          if (netU && via.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, via.aabb)) continue;
          const gap = distPointToSegMm(via.xMm, via.yMm, ax, ay, bx, by) - hw - via.radiusMm;
          if (gap < minGap) minGap = gap;
          if (gap < clr - EPS) {
            hits.push({
              kind: via.isProtected ? 'protected' : 'via',
              id: via.id,
              ...(via.ref ? { ref: via.ref } : {}),
              net: via.net,
              layer: 12,
              xMm: r4(via.xMm),
              yMm: r4(via.yMm),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: via.isProtected
                ? `导线(${seg.net || 'NC'})侵犯受保护过孔(${via.net || via.id})，净距 ${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm`
                : `导线(${seg.net || 'NC'})与异网过孔(${via.net || 'NC'})净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 3. Same-layer Tracks
    const layerTrackGrid = this.tracksByLayer.get(layer);
    if (layerTrackGrid) {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = layerTrackGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const tr = bucket[i];
            if (tr.stamp === stamp) continue;
            tr.stamp = stamp;
            if (netU && tr.netUpper === netU) continue;
            if (aabbsDisjoint(qBox, tr.aabb)) continue;
            const res = segSegDistWithPointMm(ax, ay, bx, by, tr.x1Mm, tr.y1Mm, tr.x2Mm, tr.y2Mm);
            const gap = res.dist - hw - tr.halfWMm;
            if (gap < minGap) minGap = gap;
            if (gap < clr - EPS) {
              hits.push({
                kind: tr.isProtected ? 'protected' : 'track',
                id: tr.id,
                net: tr.net,
                layer: tr.layer,
                xMm: r4(res.x),
                yMm: r4(res.y),
                gapMm: r4(gap),
                requiredMm: r4(clr),
                reason: tr.isProtected
                  ? `导线(${seg.net || 'NC'})侵犯受保护铜线(${tr.net || tr.id})，净距 ${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm`
                  : `导线(${seg.net || 'NC'})与同层异网导线(${tr.net || 'NC'})净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 4. Copper fills / fallback copper shapes on same layer
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.copperShapesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const cs = bucket[i];
          if (cs.stamp === stamp) continue;
          cs.stamp = stamp;
          if (!cs.isAllLayers && cs.layer !== layer) continue;
          if (netU && cs.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, cs.aabb)) continue;
          const rawDist = cs.polygonMm
            ? distSegToPolygonRegionMm(ax, ay, bx, by, cs.polygonMm)
            : distSegToAabbMm(ax, ay, bx, by, cs.aabb);
          const gap = rawDist - hw;
          if (gap < minGap) minGap = gap;
          if (gap < clr - EPS) {
            hits.push({
              kind: cs.isProtected ? 'protected' : 'track',
              id: cs.id,
              ...(cs.ref ? { ref: cs.ref } : {}),
              net: cs.net,
              layer: cs.layer,
              xMm: r4(0.5 * (cs.aabb.minX + cs.aabb.maxX)),
              yMm: r4(0.5 * (cs.aabb.minY + cs.aabb.maxY)),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: `导线(${seg.net || 'NC'})与${cs.isProtected ? '受保护铜皮' : '异网铜皮'} ${cs.label} 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 5. Keepout Regions (track / all)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.regionsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const reg = bucket[i];
          if (reg.stamp === stamp) continue;
          reg.stamp = stamp;
          if (!reg.isAllLayers && reg.layer !== layer) continue;
          if (!reg.prohibits.has('track') && !reg.prohibits.has('all')) continue;
          if (aabbsDisjoint(qBox, reg.aabb)) continue;
          const rawDist = reg.polygonMm
            ? distSegToPolygonRegionMm(ax, ay, bx, by, reg.polygonMm)
            : distSegToAabbMm(ax, ay, bx, by, reg.aabb);
          const gap = rawDist - hw;
          if (gap < minGap) minGap = gap;
          if (gap < -EPS) {
            hits.push({
              kind: 'region',
              id: reg.id,
              layer: reg.layer,
              xMm: r4(0.5 * (ax + bx)),
              yMm: r4(0.5 * (ay + by)),
              gapMm: r4(gap),
              requiredMm: 0,
              reason: `导线(${seg.net || 'NC'})侵入禁布区 ${reg.name}`,
            });
          }
        }
      }
    }

    // 6. Board cutouts, slots & NPTH holes
    if (slotClr > 0) {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = this.holesGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const hole = bucket[i];
            if (hole.stamp === stamp) continue;
            hole.stamp = stamp;
            if (aabbsDisjoint(qBox, hole.aabb)) continue;
            const gap = this.segHoleDistMm(ax, ay, bx, by, hole) - hw;
            if (gap < minGap) minGap = gap;
            if (gap < slotClr - EPS) {
              hits.push({
                kind: 'hole',
                id: hole.id,
                ...(hole.ref ? { ref: hole.ref } : {}),
                layer,
                xMm: r4(hole.cxMm),
                yMm: r4(hole.cyMm),
                gapMm: r4(gap),
                requiredMm: r4(slotClr),
                reason: `导线(${seg.net || 'NC'})距槽孔/挖槽 ${hole.id} 净距不足 (${gap.toFixed(3)}mm < ${slotClr.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 7. Board outline edge clearance
    if (edgeClr > 0) {
      const edgeGap = this.segOutlineGapMm(ax, ay, bx, by) - hw;
      if (edgeGap < minGap) minGap = edgeGap;
      if (edgeGap < edgeClr - EPS) {
        hits.push({
          kind: 'outline',
          layer,
          xMm: r4(0.5 * (ax + bx)),
          yMm: r4(0.5 * (ay + by)),
          gapMm: r4(edgeGap),
          requiredMm: r4(edgeClr),
          reason: `导线(${seg.net || 'NC'})距板边净距不足 (${edgeGap.toFixed(3)}mm < ${edgeClr.toFixed(3)}mm)`,
        });
      }
    }

    return {
      ok: hits.length === 0,
      minGapMm: Number.isFinite(minGap) ? r4(minGap) : 999,
      hits,
    };
  }

  // -------------------------------------------------------------------------
  // 2. checkVia
  // -------------------------------------------------------------------------

  checkVia(via: CheckViaInput): ObstacleCheckResult {
    const netU = normNet(via.net);
    const vx = via.xMm;
    const vy = via.yMm;
    const vr = Math.max(0.05, via.diameterMm * 0.5);
    const hr = Math.max(0.05, via.holeMm * 0.5);
    const clr = Math.max(0, via.clearanceMm ?? DEFAULT_CLEARANCE_MM);
    const holeGap = Math.max(0, via.holeGapMm ?? DEFAULT_HOLE_GAP_MM);
    const edgeClr = via.edgeClearanceMm !== undefined ? Math.max(0, via.edgeClearanceMm) : DEFAULT_EDGE_CLEARANCE_MM;
    const rawSlotClr = via.slotClearanceMm !== undefined ? Math.max(0, via.slotClearanceMm) : DEFAULT_SLOT_CLEARANCE_MM;
    const slotClr = rawSlotClr > 0 ? Math.max(clr, rawSlotClr) : 0;
    const enforceDam = via.enforceSolderDam === true;
    const layers = via.layers && via.layers.length > 0 ? via.layers : this.activeLayers;
    const layerSet = new Set<number>(layers);

    const searchR = vr + Math.max(clr, holeGap, slotClr, enforceDam ? P4_PASSIVE_DAM_MM : 0) + 0.5;
    const qBox: AabbMm = {
      minX: vx - searchR,
      minY: vy - searchR,
      maxX: vx + searchR,
      maxY: vy + searchR,
    };

    const hits: ObstacleHit[] = [];
    let minGap = Infinity;
    const stamp = ++this.querySeq;
    const c = this.cellMm;
    const ix0 = Math.floor(qBox.minX / c);
    const ix1 = Math.floor(qBox.maxX / c);
    const iy0 = Math.floor(qBox.minY / c);
    const iy1 = Math.floor(qBox.maxY / c);

    // 1. Pads
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.padsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const pad = bucket[i];
          if (pad.stamp === stamp) continue;
          pad.stamp = stamp;
          if (!pad.isThroughHole && !layerSet.has(pad.layer)) continue;
          if (aabbsDisjoint(qBox, pad.aabb)) continue;

          const padEdgeDist = signedDistPointToObbMm(vx, vy, pad.obb);
          const copperGap = padEdgeDist - vr;

          if (netU && pad.netUpper === netU) {
            // Same-net PTH drill wall check
            if (pad.holeRadiusMm > 0) {
              const wallGap = Math.hypot(vx - pad.xMm, vy - pad.yMm) - hr - pad.holeRadiusMm;
              if (wallGap < minGap) minGap = wallGap;
              if (wallGap < holeGap - EPS) {
                hits.push({
                  kind: 'hole',
                  id: pad.id,
                  ref: pad.ref,
                  pin: pad.pin,
                  net: pad.net,
                  layer: pad.layer,
                  xMm: r4(vx),
                  yMm: r4(vy),
                  gapMm: r4(wallGap),
                  requiredMm: r4(holeGap),
                  reason: `过孔(${via.net})与同网通孔焊盘 ${pad.key} 孔壁距不足 (${wallGap.toFixed(3)}mm < ${holeGap.toFixed(3)}mm)`,
                });
              }
            } else if (!pad.isExposedPad) {
              // Same-net SMD pad: enforce P4 solder-mask dam when requested, always block direct Via-in-Pad drill intrusion
              if (enforceDam) {
                const reqDam = pad.isTwoPinPassive ? P4_PASSIVE_DAM_MM : P4_SMD_DAM_MM;
                if (copperGap < minGap) minGap = copperGap;
                if (copperGap < reqDam - EPS) {
                  hits.push({
                    kind: 'pad',
                    id: pad.id,
                    ref: pad.ref,
                    pin: pad.pin,
                    net: pad.net,
                    layer: pad.layer,
                    xMm: r4(vx),
                    yMm: r4(vy),
                    gapMm: r4(copperGap),
                    requiredMm: r4(reqDam),
                    reason: `过孔(${via.net})与同网 SMD 焊盘 ${pad.key} 阻焊坝不足 (${copperGap.toFixed(3)}mm < ${reqDam.toFixed(3)}mm)`,
                  });
                }
              } else if (padEdgeDist < hr - EPS) {
                if (padEdgeDist - hr < minGap) minGap = padEdgeDist - hr;
                hits.push({
                  kind: 'pad',
                  id: pad.id,
                  ref: pad.ref,
                  pin: pad.pin,
                  net: pad.net,
                  layer: pad.layer,
                  xMm: r4(vx),
                  yMm: r4(vy),
                  gapMm: r4(padEdgeDist - hr),
                  requiredMm: 0,
                  reason: `禁止盘中孔（Via-in-Pad）：过孔(${via.net})钻孔侵入焊盘 ${pad.key}`,
                });
              }
            }
            continue;
          }

          // Foreign-net pad
          if (copperGap < minGap) minGap = copperGap;
          if (copperGap < clr - EPS) {
            hits.push({
              kind: pad.isProtected ? 'protected' : 'pad',
              id: pad.id,
              ref: pad.ref,
              pin: pad.pin,
              net: pad.net,
              layer: pad.layer,
              xMm: r4(vx),
              yMm: r4(vy),
              gapMm: r4(copperGap),
              requiredMm: r4(clr),
              reason: pad.isProtected
                ? `过孔(${via.net || 'NC'})侵犯受保护焊盘 ${pad.key}(${pad.net || 'NC'})，净距 ${copperGap.toFixed(3)}mm < ${clr.toFixed(3)}mm`
                : `过孔(${via.net || 'NC'})与异网焊盘 ${pad.key}(${pad.net || 'NC'})净距不足 (${copperGap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          } else if (pad.holeRadiusMm > 0) {
            const wallGap = Math.hypot(vx - pad.xMm, vy - pad.yMm) - hr - pad.holeRadiusMm;
            if (wallGap < minGap) minGap = wallGap;
            if (wallGap < holeGap - EPS) {
              hits.push({
                kind: 'hole',
                id: pad.id,
                ref: pad.ref,
                pin: pad.pin,
                net: pad.net,
                layer: pad.layer,
                xMm: r4(vx),
                yMm: r4(vy),
                gapMm: r4(wallGap),
                requiredMm: r4(holeGap),
                reason: `过孔(${via.net || 'NC'})与焊盘 ${pad.key} 孔壁距不足 (${wallGap.toFixed(3)}mm < ${holeGap.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 2. Vias
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.viasGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const ov = bucket[i];
          if (ov.stamp === stamp) continue;
          ov.stamp = stamp;
          if (aabbsDisjoint(qBox, ov.aabb)) continue;
          const dc = Math.hypot(vx - ov.xMm, vy - ov.yMm);
          const copperGap = dc - vr - ov.radiusMm;
          const wallGap = dc - hr - ov.holeRadiusMm;
          if (netU && ov.netUpper === netU) {
            // Skip exact self match when checking an existing via at identical coordinates in sceneAfter
            if (dc <= 1e-4) continue;
            if (wallGap < minGap) minGap = wallGap;
            if (wallGap < holeGap - EPS) {
              hits.push({
                kind: 'via',
                id: ov.id,
                net: ov.net,
                layer: 12,
                xMm: r4(vx),
                yMm: r4(vy),
                gapMm: r4(wallGap),
                requiredMm: r4(holeGap),
                reason: `过孔(${via.net})与同网过孔(${ov.id})孔壁距不足 (${wallGap.toFixed(3)}mm < ${holeGap.toFixed(3)}mm)`,
              });
            }
          } else {
            const effGap = Math.min(copperGap, wallGap);
            if (effGap < minGap) minGap = effGap;
            if (copperGap < clr - EPS || wallGap < holeGap - EPS) {
              const req = copperGap < clr - EPS ? clr : holeGap;
              const repGap = copperGap < clr - EPS ? copperGap : wallGap;
              hits.push({
                kind: ov.isProtected ? 'protected' : 'via',
                id: ov.id,
                net: ov.net,
                layer: 12,
                xMm: r4(vx),
                yMm: r4(vy),
                gapMm: r4(repGap),
                requiredMm: r4(req),
                reason: ov.isProtected
                  ? `过孔(${via.net || 'NC'})侵犯受保护过孔(${ov.net || ov.id})，净距 ${repGap.toFixed(3)}mm < ${req.toFixed(3)}mm`
                  : `过孔(${via.net || 'NC'})与异网过孔(${ov.net || 'NC'})净距/孔壁距不足 (${repGap.toFixed(3)}mm < ${req.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 3. Tracks across checked layers
    for (const lid of layers) {
      const layerGrid = this.tracksByLayer.get(lid);
      if (!layerGrid) continue;
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = layerGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const tr = bucket[i];
            if (tr.stamp === stamp) continue;
            tr.stamp = stamp;
            if (netU && tr.netUpper === netU) continue;
            if (aabbsDisjoint(qBox, tr.aabb)) continue;
            const gap = distPointToSegMm(vx, vy, tr.x1Mm, tr.y1Mm, tr.x2Mm, tr.y2Mm) - vr - tr.halfWMm;
            if (gap < minGap) minGap = gap;
            if (gap < clr - EPS) {
              hits.push({
                kind: tr.isProtected ? 'protected' : 'track',
                id: tr.id,
                net: tr.net,
                layer: tr.layer,
                xMm: r4(vx),
                yMm: r4(vy),
                gapMm: r4(gap),
                requiredMm: r4(clr),
                reason: tr.isProtected
                  ? `过孔(${via.net || 'NC'})侵犯受保护铜线(${tr.net || tr.id}, L${tr.layer})，净距 ${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm`
                  : `过孔(${via.net || 'NC'})与 L${tr.layer} 异网导线(${tr.net || 'NC'})净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 4. Copper shapes / fills
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.copperShapesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const cs = bucket[i];
          if (cs.stamp === stamp) continue;
          cs.stamp = stamp;
          if (!cs.isAllLayers && !layerSet.has(cs.layer)) continue;
          if (netU && cs.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, cs.aabb)) continue;
          const rawDist = cs.polygonMm
            ? (pointInPolygonMm(vx, vy, cs.polygonMm, 0)
                ? -distPointToPolygonBoundaryMm(vx, vy, cs.polygonMm)
                : distPointToPolygonBoundaryMm(vx, vy, cs.polygonMm))
            : signedDistPointToAabbMm(vx, vy, cs.aabb);
          const gap = rawDist - vr;
          if (gap < minGap) minGap = gap;
          if (gap < clr - EPS) {
            hits.push({
              kind: cs.isProtected ? 'protected' : 'track',
              id: cs.id,
              ...(cs.ref ? { ref: cs.ref } : {}),
              net: cs.net,
              layer: cs.layer,
              xMm: r4(vx),
              yMm: r4(vy),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: `过孔(${via.net || 'NC'})与${cs.isProtected ? '受保护铜皮' : '异网铜皮'} ${cs.label} 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 5. Keepout Regions (via / all)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.regionsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const reg = bucket[i];
          if (reg.stamp === stamp) continue;
          reg.stamp = stamp;
          if (!reg.isAllLayers && !layerSet.has(reg.layer)) continue;
          if (!reg.prohibits.has('via') && !reg.prohibits.has('all')) continue;
          if (aabbsDisjoint(qBox, reg.aabb)) continue;
          const rawDist = reg.polygonMm
            ? (pointInPolygonMm(vx, vy, reg.polygonMm, 0)
                ? -distPointToPolygonBoundaryMm(vx, vy, reg.polygonMm)
                : distPointToPolygonBoundaryMm(vx, vy, reg.polygonMm))
            : signedDistPointToAabbMm(vx, vy, reg.aabb);
          const gap = rawDist - vr;
          if (gap < minGap) minGap = gap;
          if (gap < -EPS) {
            hits.push({
              kind: 'region',
              id: reg.id,
              layer: reg.layer,
              xMm: r4(vx),
              yMm: r4(vy),
              gapMm: r4(gap),
              requiredMm: 0,
              reason: `过孔(${via.net || 'NC'})侵入过孔禁布区 ${reg.name}`,
            });
          }
        }
      }
    }

    // 6. Slots / Cutouts / NPTH holes
    if (slotClr > 0) {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = this.holesGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const hole = bucket[i];
            if (hole.stamp === stamp) continue;
            hole.stamp = stamp;
            if (aabbsDisjoint(qBox, hole.aabb)) continue;
            const gap = this.pointHoleDistMm(vx, vy, hole) - vr;
            if (gap < minGap) minGap = gap;
            if (gap < slotClr - EPS) {
              hits.push({
                kind: 'hole',
                id: hole.id,
                ...(hole.ref ? { ref: hole.ref } : {}),
                layer: 12,
                xMm: r4(vx),
                yMm: r4(vy),
                gapMm: r4(gap),
                requiredMm: r4(slotClr),
                reason: `过孔(${via.net || 'NC'})距槽孔/挖槽 ${hole.id} 净距不足 (${gap.toFixed(3)}mm < ${slotClr.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 7. Board outline edge clearance
    if (edgeClr > 0) {
      const edgeGap = this.pointOutlineGapMm(vx, vy) - vr;
      if (edgeGap < minGap) minGap = edgeGap;
      if (edgeGap < edgeClr - EPS) {
        hits.push({
          kind: 'outline',
          layer: 12,
          xMm: r4(vx),
          yMm: r4(vy),
          gapMm: r4(edgeGap),
          requiredMm: r4(edgeClr),
          reason: `过孔(${via.net || 'NC'})距板边净距不足 (${edgeGap.toFixed(3)}mm < ${edgeClr.toFixed(3)}mm)`,
        });
      }
    }

    return {
      ok: hits.length === 0,
      minGapMm: Number.isFinite(minGap) ? r4(minGap) : 999,
      hits,
    };
  }

  // -------------------------------------------------------------------------
  // 3. checkPlacementObb
  // -------------------------------------------------------------------------

  checkPlacementObb(req: CheckPlacementObbInput): ObstacleCheckResult {
    const refU = normalizeRefKey(req.ref);
    const ignoreRefs = new Set<string>([refU]);
    if (req.ignoreRefs) {
      for (const r of req.ignoreRefs) {
        const u = normalizeRefKey(r);
        if (u) ignoreRefs.add(u);
      }
    }

    const queryObb: ObbMm = {
      cx: req.obb.cxMm,
      cy: req.obb.cyMm,
      halfW: Math.max(0.01, req.obb.wMm * 0.5),
      halfH: Math.max(0.01, req.obb.hMm * 0.5),
      angleDeg: normalizeAngleDeg(req.obb.angleDeg),
    };
    const queryAabb = obbAabbMm(queryObb);
    const layer = req.layer === 2 ? 2 : 1;
    const clr = Math.max(0, req.clearanceMm ?? DEFAULT_PLACEMENT_CLEARANCE_MM);
    const edgeClr = req.edgeClearanceMm !== undefined ? Math.max(0, req.edgeClearanceMm) : DEFAULT_PLACEMENT_EDGE_MM;
    const holeKeepout = req.holeKeepoutMm !== undefined ? Math.max(0, req.holeKeepoutMm) : DEFAULT_MOUNTING_HOLE_KEEPOUT_MM;
    const slotClr = DEFAULT_SLOT_CLEARANCE_MM;

    // Determine whether target ref itself has through-hole pins
    let selfHasThru = false;
    for (const b of this.allBodies) {
      if (b.refUpper === refU) {
        selfHasThru = b.hasThroughHole;
        break;
      }
    }

    const expandM = Math.max(clr, slotClr, 1.5);
    const qBox: AabbMm = {
      minX: queryAabb.minX - expandM,
      minY: queryAabb.minY - expandM,
      maxX: queryAabb.maxX + expandM,
      maxY: queryAabb.maxY + expandM,
    };

    const hits: ObstacleHit[] = [];
    let minGap = Infinity;
    const stamp = ++this.querySeq;
    const c = this.cellMm;
    const ix0 = Math.floor(qBox.minX / c);
    const ix1 = Math.floor(qBox.maxX / c);
    const iy0 = Math.floor(qBox.minY / c);
    const iy1 = Math.floor(qBox.maxY / c);

    // 1. Existing component OBB bodies
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.bodiesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const other = bucket[i];
          if (other.stamp === stamp) continue;
          other.stamp = stamp;
          if (ignoreRefs.has(other.refUpper)) continue;
          const layersOverlap = selfHasThru || other.hasThroughHole || other.layer === layer;
          if (!layersOverlap) continue;
          if (aabbsDisjoint(qBox, other.aabb)) continue;

          const mtv = computeObbPairCollisionMtvMm(queryObb, other.obb, clr);
          const gap = mtv.intersecting
            ? -(Math.max(0.001, Math.hypot(mtv.mtvXMm, mtv.mtvYMm) - clr))
            : mtv.distanceMm;
          if (gap < minGap) minGap = gap;
          if (mtv.colliding || gap < clr - EPS) {
            hits.push({
              kind: 'part_body',
              id: other.id,
              ref: other.ref,
              layer: other.layer,
              xMm: r4(other.obb.cx),
              yMm: r4(other.obb.cy),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: `器件 ${req.ref} 与 ${other.ref} 封装碰撞或间距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 2. Board outline edge clearance
    if (edgeClr > 0) {
      const edgeGap = this.obbOutlineGapMm(queryObb);
      if (edgeGap < minGap) minGap = edgeGap;
      if (edgeGap < edgeClr - EPS) {
        hits.push({
          kind: 'outline',
          layer,
          xMm: r4(queryObb.cx),
          yMm: r4(queryObb.cy),
          gapMm: r4(edgeGap),
          requiredMm: r4(edgeClr),
          reason: `器件 ${req.ref} 距板边净距不足或越界 (${edgeGap.toFixed(3)}mm < ${edgeClr.toFixed(3)}mm)`,
        });
      }
    }

    // 3. Board cutouts & footprint slots
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.holesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const hole = bucket[i];
          if (hole.stamp === stamp) continue;
          hole.stamp = stamp;
          if (hole.refUpper && ignoreRefs.has(hole.refUpper)) continue;
          if (aabbsDisjoint(qBox, hole.aabb)) continue;
          const gap = this.obbHoleDistMm(queryObb, hole);
          if (gap < minGap) minGap = gap;
          if (gap < slotClr - EPS) {
            hits.push({
              kind: 'hole',
              id: hole.id,
              ...(hole.ref ? { ref: hole.ref } : {}),
              layer,
              xMm: r4(hole.cxMm),
              yMm: r4(hole.cyMm),
              gapMm: r4(gap),
              requiredMm: r4(slotClr),
              reason: `器件 ${req.ref} 侵入或过近槽孔/挖槽 ${hole.id} (${gap.toFixed(3)}mm < ${slotClr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 4. Mounting holes screw-head mechanical keepout (BOTH faces)
    if (holeKeepout > 0) {
      for (const mh of this.allMountingHoles) {
        if (mh.refUpper && ignoreRefs.has(mh.refUpper)) continue;
        const reach = mh.outerRadiusMm + holeKeepout;
        if (
          queryAabb.maxX + reach < mh.cxMm ||
          queryAabb.minX - reach > mh.cxMm ||
          queryAabb.maxY + reach < mh.cyMm ||
          queryAabb.minY - reach > mh.cyMm
        ) {
          continue;
        }
        const gap = signedDistPointToObbMm(mh.cxMm, mh.cyMm, queryObb) - mh.outerRadiusMm;
        if (gap < minGap) minGap = gap;
        if (gap < holeKeepout - EPS) {
          hits.push({
            kind: 'hole',
            id: mh.id,
            ...(mh.ref ? { ref: mh.ref } : {}),
            layer,
            xMm: r4(mh.cxMm),
            yMm: r4(mh.cyMm),
            gapMm: r4(gap),
            requiredMm: r4(holeKeepout),
            reason: `器件 ${req.ref} 侵入安装孔 ${mh.ref || mh.id} 螺丝头禁布环 (${gap.toFixed(3)}mm < ${holeKeepout.toFixed(3)}mm)`,
          });
        }
      }
    }

    // 5. Component keepout regions (`component` | `all`)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.regionsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const reg = bucket[i];
          if (reg.stamp === stamp) continue;
          reg.stamp = stamp;
          if (!reg.isAllLayers && reg.layer !== layer) continue;
          if (!reg.prohibits.has('component') && !reg.prohibits.has('all')) continue;
          if (aabbsDisjoint(qBox, reg.aabb)) continue;
          const gap = reg.polygonMm
            ? distObbToPolygonRegionMm(queryObb, reg.polygonMm)
            : (() => {
                const regObb: ObbMm = {
                  cx: 0.5 * (reg.aabb.minX + reg.aabb.maxX),
                  cy: 0.5 * (reg.aabb.minY + reg.aabb.maxY),
                  halfW: Math.max(0.01, 0.5 * (reg.aabb.maxX - reg.aabb.minX)),
                  halfH: Math.max(0.01, 0.5 * (reg.aabb.maxY - reg.aabb.minY)),
                  angleDeg: 0,
                };
                const mtv = computeObbPairCollisionMtvMm(queryObb, regObb, 0.001);
                return mtv.intersecting ? -Math.max(0.01, Math.hypot(mtv.mtvXMm, mtv.mtvYMm)) : mtv.distanceMm;
              })();
          if (gap < minGap) minGap = gap;
          if (gap < -EPS) {
            hits.push({
              kind: 'region',
              id: reg.id,
              layer: reg.layer,
              xMm: r4(queryObb.cx),
              yMm: r4(queryObb.cy),
              gapMm: r4(gap),
              requiredMm: 0,
              reason: `器件 ${req.ref} 侵入器件禁布区 ${reg.name}`,
            });
          }
        }
      }
    }

    return {
      ok: hits.length === 0,
      minGapMm: Number.isFinite(minGap) ? r4(minGap) : 999,
      hits,
    };
  }

  // -------------------------------------------------------------------------
  // 4. checkPadEscape
  // -------------------------------------------------------------------------

  checkPadEscape(pad: CheckPadEscapeInput): PadEscapeCheckResult {
    const padKey = `${pad.ref}.${pad.pin}`;
    const ignorePads = new Set<string>([padKey]);
    const clr = Math.max(0.05, pad.clearanceMm);
    // Support both conventions:
    // (A) requiredCorridorMm = traceWidth + 2*clearance (e.g. 0.45mm for 0.15/0.15)
    // (B) requiredCorridorMm = traceWidth (e.g. 0.15mm)
    const minPadDim = Math.max(0.08, Math.min(pad.wMm, pad.hMm));
    const probeWidthMm =
      pad.requiredCorridorMm > 2 * clr + 0.04
        ? Math.max(0.08, pad.requiredCorridorMm - 2 * clr)
        : Math.max(0.08, Math.min(pad.requiredCorridorMm, minPadDim));

    const probeLayers =
      pad.layer === 12 || pad.layer === 3 || !isValidCopperLayer(pad.layer)
        ? this.activeLayers
        : [pad.layer];

    const halfWPad = Math.max(0.05, pad.wMm * 0.5);
    const halfHPad = Math.max(0.05, pad.hMm * 0.5);
    let widestClearance = -Infinity;
    let openDirections = 0;
    const blockerMap = new Map<string, ObstacleHit>();

    const recordBlocker = (hit: ObstacleHit) => {
      const bKey = `${hit.kind}:${hit.net || ''}:${hit.ref || ''}:${hit.pin || ''}:${hit.id || ''}`;
      const existing = blockerMap.get(bKey);
      if (!existing || hit.gapMm < existing.gapMm) {
        blockerMap.set(bKey, { ...hit, requiredMm: r4(clr) });
      }
    };

    for (let dirIdx = 0; dirIdx < COMPASS_DIRS.length; dirIdx++) {
      const dir = COMPASS_DIRS[dirIdx];
      // Directional half-extent from pad center to pad edge along (dx, dy)
      const edgeReach = Math.hypot(dir.dx * halfWPad, dir.dy * halfHPad);
      const totalReach = edgeReach + PAD_ESCAPE_RAY_MM;
      const ex = pad.xMm + dir.dx * totalReach;
      const ey = pad.yMm + dir.dy * totalReach;

      let bestDirClr = -Infinity;
      let bestDirBlocker: ObstacleHit | undefined;

      for (const lid of probeLayers) {
        // Primary straight 1.5mm ray from pad center
        const straight = this.minSegmentClearance({
          layer: lid,
          x1Mm: pad.xMm,
          y1Mm: pad.yMm,
          x2Mm: ex,
          y2Mm: ey,
          widthMm: probeWidthMm,
          net: pad.net,
          searchRadiusMm: Math.max(1.5, clr + probeWidthMm + 0.5),
          ignorePadKeys: ignorePads,
        });

        let layerClr = straight.clearanceMm;
        let layerBlocker = straight.nearestBlocker;

        // If straight 1.5mm ray is blocked (e.g. a parallel horizontal bus running 0.9~1.4mm in front of
        // an SOP/QFP pin row), probe multi-depth short stubs followed by:
        //   (a) ±45° dogleg continuation, AND
        //   (b) ±90° L-turn parallel corridor escape (exiting past adjacent pad faces and turning along
        //       the unobstructed routing street in front of the IC row).
        // A truly sealed copper box still fails every stub/turn because its side walls block ±90° legs.
        if (layerClr < clr - EPS) {
          const dShort = Math.max(0.28, clr + probeWidthMm * 1.1);
          const dMid = Math.max(0.55, clr + probeWidthMm * 2.0);
          const dFar = Math.max(0.85, clr + probeWidthMm * 3.0);
          const stubDeltas = [dShort, dMid, dFar];
          let closestStubBlocker: ObstacleHit | undefined;
          let closestStubClr = Infinity;

          for (const dStub of stubDeltas) {
            if (layerClr >= clr - EPS) break;
            const stubReach = edgeReach + dStub;
            const mx = pad.xMm + dir.dx * stubReach;
            const my = pad.yMm + dir.dy * stubReach;
            const stub = this.minSegmentClearance({
              layer: lid,
              x1Mm: pad.xMm,
              y1Mm: pad.yMm,
              x2Mm: mx,
              y2Mm: my,
              widthMm: probeWidthMm,
              net: pad.net,
              searchRadiusMm: Math.max(1.2, clr + probeWidthMm + 0.4),
              ignorePadKeys: ignorePads,
            });
            if (stub.clearanceMm < clr - EPS) {
              if (stub.nearestBlocker && stub.clearanceMm < closestStubClr) {
                closestStubClr = stub.clearanceMm;
                closestStubBlocker = stub.nearestBlocker;
              }
              // Longer stubs along the same ray will also intersect this closer obstacle
              break;
            }
            const remLen45 = Math.max(0.85, totalReach - stubReach);
            const corridorLen90 = 1.4;
            for (const offset of [-1, 1, -2, 2]) {
              const turnDir = COMPASS_DIRS[(dirIdx + offset + 8) % 8];
              const legLen = Math.abs(offset) === 2 ? corridorLen90 : remLen45;
              const tx = mx + turnDir.dx * legLen;
              const ty = my + turnDir.dy * legLen;
              const leg2 = this.minSegmentClearance({
                layer: lid,
                x1Mm: mx,
                y1Mm: my,
                x2Mm: tx,
                y2Mm: ty,
                widthMm: probeWidthMm,
                net: pad.net,
                searchRadiusMm: Math.max(1.4, clr + probeWidthMm + 0.5),
                ignorePadKeys: ignorePads,
              });
              const bentClr = Math.min(stub.clearanceMm, leg2.clearanceMm);
              if (bentClr > layerClr) {
                layerClr = bentClr;
                layerBlocker = leg2.clearanceMm < stub.clearanceMm ? leg2.nearestBlocker : stub.nearestBlocker;
              }
              if (layerClr >= clr - EPS) break;
            }
          }

          if (layerClr < clr - EPS && closestStubBlocker && (!layerBlocker || closestStubClr <= layerClr + 1e-3)) {
            // Prefer the close-in blocker that actually seals the pad exit
            layerBlocker = closestStubBlocker;
          }
        }

        if (layerClr > bestDirClr) {
          bestDirClr = layerClr;
          bestDirBlocker = layerBlocker;
        }
      }

      if (bestDirClr > widestClearance) {
        widestClearance = bestDirClr;
      }
      if (bestDirClr >= clr - EPS) {
        openDirections += 1;
      } else if (bestDirBlocker) {
        recordBlocker(bestDirBlocker);
      }
    }

    const blockers = [...blockerMap.values()]
      .sort((a, b) => a.gapMm - b.gapMm)
      .slice(0, 12);

    const finalWidest = Number.isFinite(widestClearance) ? r4(widestClearance) : 0;
    const blocked = openDirections === 0 || finalWidest < clr - EPS;

    return {
      padKey,
      ref: pad.ref,
      pin: pad.pin,
      net: pad.net,
      layer: pad.layer,
      xMm: r4(pad.xMm),
      yMm: r4(pad.yMm),
      widestClearanceMm: finalWidest,
      openDirections,
      blocked,
      blockers,
    };
  }

  // -------------------------------------------------------------------------
  // 5. minSegmentClearance
  // -------------------------------------------------------------------------

  minSegmentClearance(seg: MinSegmentClearanceInput): { clearanceMm: number; nearestBlocker?: ObstacleHit } {
    const netU = normNet(seg.net);
    const layer = seg.layer;
    const ax = seg.x1Mm;
    const ay = seg.y1Mm;
    const bx = seg.x2Mm;
    const by = seg.y2Mm;
    const hw = Math.max(0, seg.widthMm * 0.5);
    const searchR = Math.max(0.5, seg.searchRadiusMm ?? 2.0);
    const ignorePads = this.normalizeIgnorePadSet(seg.ignorePadKeys);

    const padQ = hw + searchR;
    const qBox: AabbMm = {
      minX: Math.min(ax, bx) - padQ,
      minY: Math.min(ay, by) - padQ,
      maxX: Math.max(ax, bx) + padQ,
      maxY: Math.max(ay, by) + padQ,
    };

    let bestGap = searchR;
    let nearestBlocker: ObstacleHit | undefined;

    const consider = (gap: number, build: () => ObstacleHit) => {
      if (gap < bestGap) {
        bestGap = gap;
        nearestBlocker = build();
      }
    };

    const stamp = ++this.querySeq;
    const c = this.cellMm;
    const ix0 = Math.floor(qBox.minX / c);
    const ix1 = Math.floor(qBox.maxX / c);
    const iy0 = Math.floor(qBox.minY / c);
    const iy1 = Math.floor(qBox.maxY / c);

    // 1. Pads
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.padsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const pad = bucket[i];
          if (pad.stamp === stamp) continue;
          pad.stamp = stamp;
          if (!pad.isThroughHole && pad.layer !== layer) continue;
          if (netU && pad.netUpper === netU) continue;
          if (ignorePads && ignorePads.has(pad.keyUpper)) continue;
          if (aabbsDisjoint(qBox, pad.aabb)) continue;
          const gap = distSegToObbMm(ax, ay, bx, by, pad.obb) - hw;
          consider(gap, () => ({
            kind: pad.isProtected ? 'protected' : 'pad',
            id: pad.id,
            ref: pad.ref,
            pin: pad.pin,
            net: pad.net,
            layer: pad.layer,
            xMm: r4(pad.xMm),
            yMm: r4(pad.yMm),
            gapMm: r4(gap),
            requiredMm: 0,
            reason: `邻近焊盘 ${pad.key}(${pad.net || 'NC'})`,
          }));
        }
      }
    }

    // 2. Vias
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.viasGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const via = bucket[i];
          if (via.stamp === stamp) continue;
          via.stamp = stamp;
          if (netU && via.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, via.aabb)) continue;
          const gap = distPointToSegMm(via.xMm, via.yMm, ax, ay, bx, by) - hw - via.radiusMm;
          consider(gap, () => ({
            kind: via.isProtected ? 'protected' : 'via',
            id: via.id,
            ...(via.ref ? { ref: via.ref } : {}),
            net: via.net,
            layer: 12,
            xMm: r4(via.xMm),
            yMm: r4(via.yMm),
            gapMm: r4(gap),
            requiredMm: 0,
            reason: `邻近过孔(${via.net || 'NC'})`,
          }));
        }
      }
    }

    // 3. Same-layer Tracks
    const layerTrackGrid = this.tracksByLayer.get(layer);
    if (layerTrackGrid) {
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = layerTrackGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const tr = bucket[i];
            if (tr.stamp === stamp) continue;
            tr.stamp = stamp;
            if (netU && tr.netUpper === netU) continue;
            if (aabbsDisjoint(qBox, tr.aabb)) continue;
            const res = segSegDistWithPointMm(ax, ay, bx, by, tr.x1Mm, tr.y1Mm, tr.x2Mm, tr.y2Mm);
            const gap = res.dist - hw - tr.halfWMm;
            consider(gap, () => ({
              kind: tr.isProtected ? 'protected' : 'track',
              id: tr.id,
              net: tr.net,
              layer: tr.layer,
              xMm: r4(res.x),
              yMm: r4(res.y),
              gapMm: r4(gap),
              requiredMm: 0,
              reason: `邻近导线(${tr.net || 'NC'}, L${tr.layer})`,
            }));
          }
        }
      }
    }

    // 4. Copper fills / embedded copper
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.copperShapesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const cs = bucket[i];
          if (cs.stamp === stamp) continue;
          cs.stamp = stamp;
          if (!cs.isAllLayers && cs.layer !== layer) continue;
          if (netU && cs.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, cs.aabb)) continue;
          const rawDist = cs.polygonMm
            ? distSegToPolygonRegionMm(ax, ay, bx, by, cs.polygonMm)
            : distSegToAabbMm(ax, ay, bx, by, cs.aabb);
          const gap = rawDist - hw;
          consider(gap, () => ({
            kind: cs.isProtected ? 'protected' : 'track',
            id: cs.id,
            ...(cs.ref ? { ref: cs.ref } : {}),
            net: cs.net,
            layer: cs.layer,
            xMm: r4(0.5 * (cs.aabb.minX + cs.aabb.maxX)),
            yMm: r4(0.5 * (cs.aabb.minY + cs.aabb.maxY)),
            gapMm: r4(gap),
            requiredMm: 0,
            reason: `邻近铜皮 ${cs.label}`,
          }));
        }
      }
    }

    // 5. Keepout Regions (track / all)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.regionsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const reg = bucket[i];
          if (reg.stamp === stamp) continue;
          reg.stamp = stamp;
          if (!reg.isAllLayers && reg.layer !== layer) continue;
          if (!reg.prohibits.has('track') && !reg.prohibits.has('all')) continue;
          if (aabbsDisjoint(qBox, reg.aabb)) continue;
          const rawDist = reg.polygonMm
            ? distSegToPolygonRegionMm(ax, ay, bx, by, reg.polygonMm)
            : distSegToAabbMm(ax, ay, bx, by, reg.aabb);
          const gap = rawDist - hw;
          consider(gap, () => ({
            kind: 'region',
            id: reg.id,
            layer: reg.layer,
            xMm: r4(0.5 * (ax + bx)),
            yMm: r4(0.5 * (ay + by)),
            gapMm: r4(gap),
            requiredMm: 0,
            reason: `禁布区 ${reg.name}`,
          }));
        }
      }
    }

    // 6. Holes / cutouts
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.holesGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const hole = bucket[i];
          if (hole.stamp === stamp) continue;
          hole.stamp = stamp;
          if (aabbsDisjoint(qBox, hole.aabb)) continue;
          const gap = this.segHoleDistMm(ax, ay, bx, by, hole) - hw;
          consider(gap, () => ({
            kind: 'hole',
            id: hole.id,
            ...(hole.ref ? { ref: hole.ref } : {}),
            layer,
            xMm: r4(hole.cxMm),
            yMm: r4(hole.cyMm),
            gapMm: r4(gap),
            requiredMm: 0,
            reason: `槽孔/挖槽 ${hole.id}`,
          }));
        }
      }
    }

    // 7. Board outline
    const edgeGap = this.segOutlineGapMm(ax, ay, bx, by) - hw;
    consider(edgeGap, () => ({
      kind: 'outline',
      layer,
      xMm: r4(0.5 * (ax + bx)),
      yMm: r4(0.5 * (ay + by)),
      gapMm: r4(edgeGap),
      requiredMm: 0,
      reason: '板框边界',
    }));

    return {
      clearanceMm: r4(bestGap),
      ...(nearestBlocker ? { nearestBlocker } : {}),
    };
  }

  // -------------------------------------------------------------------------
  // 6. findViaPockets
  // -------------------------------------------------------------------------

  findViaPockets(req: FindViaPocketsInput): ViaPocketsResult {
    const t0 = performance.now();
    const x1 = Math.min(req.bboxMm[0], req.bboxMm[2]);
    const y1 = Math.min(req.bboxMm[1], req.bboxMm[3]);
    const x2 = Math.max(req.bboxMm[0], req.bboxMm[2]);
    const y2 = Math.max(req.bboxMm[1], req.bboxMm[3]);

    const diameterMm = Math.max(0.2, req.diameterMm);
    const holeMm = Math.max(0.1, Math.min(diameterMm - 0.05, req.holeMm));
    const clr = Math.max(0, req.clearanceMm);
    const net = (req.net ?? '').trim();
    const netU = normNet(net);
    const layers = req.layers && req.layers.length > 0 ? req.layers : this.activeLayers;
    const layerSet = new Set<number>(layers);
    const limit = Math.max(1, Math.min(2000, Math.round(req.limit ?? 100)));

    let stride = Math.max(0.05, Math.min(5.0, req.strideMm ?? 0.25));
    let nx = Math.max(1, Math.floor((x2 - x1) / stride) + 1);
    let ny = Math.max(1, Math.floor((y2 - y1) / stride) + 1);
    const MAX_LATTICE = 200_000;
    if (nx * ny > MAX_LATTICE) {
      const scale = Math.sqrt((nx * ny) / MAX_LATTICE);
      stride = r4(stride * scale);
      nx = Math.max(1, Math.floor((x2 - x1) / stride) + 1);
      ny = Math.max(1, Math.floor((y2 - y1) / stride) + 1);
    }

    // Fast conservative pre-filter bitmap
    const blocked = new Uint8Array(nx * ny);
    const vr = diameterMm * 0.5;
    const hr = holeMm * 0.5;

    const markBox = (ax: number, ay: number, bx: number, by: number) => {
      const axs = ax + 0.01;
      const ays = ay + 0.01;
      const bxs = bx - 0.01;
      const bys = by - 0.01;
      if (bxs < axs || bys < ays) return;
      const i1 = Math.max(0, Math.ceil((axs - x1) / stride));
      const i2 = Math.min(nx - 1, Math.floor((bxs - x1) / stride));
      const j1 = Math.max(0, Math.ceil((ays - y1) / stride));
      const j2 = Math.min(ny - 1, Math.floor((bys - y1) / stride));
      if (i1 > i2 || j1 > j2) return;
      for (let iy = j1; iy <= j2; iy++) {
        const rowOff = iy * nx;
        blocked.fill(1, rowOff + i1, rowOff + i2 + 1);
      }
    };

    const scanAabb: AabbMm = {
      minX: x1 - vr - clr - 1.0,
      minY: y1 - vr - clr - 1.0,
      maxX: x2 + vr + clr + 1.0,
      maxY: y2 + vr + clr + 1.0,
    };

    // Pre-mark foreign pads
    const padExpand = (vr + clr) * Math.SQRT1_2;
    for (const pad of this.allPads) {
      if (aabbsDisjoint(scanAabb, pad.aabb)) continue;
      if (netU && pad.netUpper === netU) continue;
      if (!pad.isThroughHole && !layerSet.has(pad.layer)) continue;
      if (pad.obb.angleDeg === 0) {
        markBox(
          pad.aabb.minX - padExpand,
          pad.aabb.minY - padExpand,
          pad.aabb.maxX + padExpand,
          pad.aabb.maxY + padExpand,
        );
      }
    }

    // Pre-mark vias
    for (const ov of this.allVias) {
      if (aabbsDisjoint(scanAabb, ov.aabb)) continue;
      const radExc =
        netU && ov.netUpper === netU
          ? hr + ov.holeRadiusMm + DEFAULT_HOLE_GAP_MM
          : Math.max(vr + ov.radiusMm + clr, hr + ov.holeRadiusMm + DEFAULT_HOLE_GAP_MM);
      const sq = radExc * Math.SQRT1_2;
      markBox(ov.xMm - sq, ov.yMm - sq, ov.xMm + sq, ov.yMm + sq);
    }

    // Pre-mark orthogonal foreign tracks
    for (const tr of this.allTracks) {
      if (!layerSet.has(tr.layer)) continue;
      if (netU && tr.netUpper === netU) continue;
      if (aabbsDisjoint(scanAabb, tr.aabb)) continue;
      if (Math.abs(tr.x1Mm - tr.x2Mm) < 0.01 || Math.abs(tr.y1Mm - tr.y2Mm) < 0.01) {
        const rTr = (vr + tr.halfWMm + clr) * Math.SQRT1_2;
        markBox(
          Math.min(tr.x1Mm, tr.x2Mm) - rTr,
          Math.min(tr.y1Mm, tr.y2Mm) - rTr,
          Math.max(tr.x1Mm, tr.x2Mm) + rTr,
          Math.max(tr.y1Mm, tr.y2Mm) + rTr,
        );
      }
    }

    // Pre-mark VIA/ALL keepout regions (rect-only conservative)
    for (const reg of this.allRegions) {
      if (reg.polygonMm) continue;
      if (!reg.isAllLayers && !layerSet.has(reg.layer)) continue;
      if (!reg.prohibits.has('via') && !reg.prohibits.has('all')) continue;
      if (aabbsDisjoint(scanAabb, reg.aabb)) continue;
      markBox(reg.aabb.minX - vr, reg.aabb.minY - vr, reg.aabb.maxX + vr, reg.aabb.maxY + vr);
    }

    const verified: ViaPocket[] = [];
    const nearMm = req.nearMm;
    const scannedCount = nx * ny;

    for (let iy = 0; iy < ny; iy++) {
      const vy = r4(y1 + iy * stride);
      const rowOff = iy * nx;
      for (let ix = 0; ix < nx; ix++) {
        if (blocked[rowOff + ix]) continue;
        const vx = r4(x1 + ix * stride);
        const chk = this.checkVia({
          xMm: vx,
          yMm: vy,
          diameterMm,
          holeMm,
          net,
          layers,
          clearanceMm: clr,
          enforceSolderDam: true,
        });
        if (!chk.ok) continue;
        verified.push({
          xMm: vx,
          yMm: vy,
          minClearanceMm: chk.minGapMm,
          ...(nearMm ? { distToAnchorMm: r4(Math.hypot(vx - nearMm[0], vy - nearMm[1])) } : {}),
        });
      }
    }

    if (nearMm) {
      verified.sort(
        (a, b) =>
          (a.distToAnchorMm ?? 0) - (b.distToAnchorMm ?? 0) ||
          b.minClearanceMm - a.minClearanceMm ||
          a.yMm - b.yMm ||
          a.xMm - b.xMm,
      );
    } else {
      verified.sort((a, b) => b.minClearanceMm - a.minClearanceMm || a.yMm - b.yMm || a.xMm - b.xMm);
    }

    const pairPockets: ViaPairPocket[] = [];
    if (req.findPairs === true && verified.length >= 2) {
      const minLegalPitch = Math.max(diameterMm + clr + 0.005, holeMm + DEFAULT_HOLE_GAP_MM + 0.005);
      const targetPitch = req.pairPitchMm !== undefined ? Math.max(minLegalPitch, req.pairPitchMm) : Math.max(minLegalPitch, diameterMm * 1.6);
      const tol = req.pairPitchMm !== undefined ? Math.max(stride * 0.85, 0.20) : Math.max(0.60, diameterMm);
      const minPitch = Math.max(minLegalPitch, targetPitch - tol);
      const maxPitch = targetPitch + tol;

      const pairCell = Math.max(maxPitch, 0.5);
      const buckets = new Map<number, ViaPocket[]>();
      for (const pt of verified) {
        const key = cellKey(Math.floor(pt.xMm / pairCell), Math.floor(pt.yMm / pairCell));
        let b = buckets.get(key);
        if (!b) {
          b = [];
          buckets.set(key, b);
        }
        b.push(pt);
      }

      const seenCenters = new Set<number>();
      const rawPairs: Array<{ sortKey: number; pitchErr: number; pair: ViaPairPocket }> = [];
      const dedupeStep = Math.max(stride, 0.25);

      for (const a of verified) {
        const gx = Math.floor(a.xMm / pairCell);
        const gy = Math.floor(a.yMm / pairCell);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const list = buckets.get(cellKey(gx + dx, gy + dy));
            if (!list) continue;
            for (const b of list) {
              if (b.xMm < a.xMm || (b.xMm === a.xMm && b.yMm <= a.yMm)) continue;
              const d = Math.hypot(b.xMm - a.xMm, b.yMm - a.yMm);
              if (d < minPitch - 0.005 || d > maxPitch + 0.005) continue;
              const angDeg = ((Math.atan2(b.yMm - a.yMm, b.xMm - a.xMm) * 180) / Math.PI + 180) % 180;
              let orientation: 'horizontal' | 'vertical' | null = null;
              if (angDeg <= 22.5 || angDeg >= 157.5) orientation = 'horizontal';
              else if (angDeg >= 67.5 && angDeg <= 112.5) orientation = 'vertical';
              if (!orientation) continue;

              const cx = 0.5 * (a.xMm + b.xMm);
              const cy = 0.5 * (a.yMm + b.yMm);
              const cKey = cellKey(Math.round(cx / dedupeStep), Math.round(cy / dedupeStep));
              if (seenCenters.has(cKey)) continue;
              seenCenters.add(cKey);

              const distAnchor = nearMm ? r4(Math.hypot(cx - nearMm[0], cy - nearMm[1])) : undefined;
              const minClr = r4(Math.min(a.minClearanceMm, b.minClearanceMm, d - diameterMm));
              rawPairs.push({
                sortKey: distAnchor ?? Math.abs(d - targetPitch),
                pitchErr: Math.abs(d - targetPitch),
                pair: {
                  a: { xMm: a.xMm, yMm: a.yMm },
                  b: { xMm: b.xMm, yMm: b.yMm },
                  pitchMm: r4(d),
                  orientation,
                  minClearanceMm: minClr,
                  ...(distAnchor !== undefined ? { distToAnchorMm: distAnchor } : {}),
                },
              });
            }
          }
        }
      }

      rawPairs.sort(
        (x, y) =>
          x.sortKey - y.sortKey ||
          x.pitchErr - y.pitchErr ||
          y.pair.minClearanceMm - x.pair.minClearanceMm,
      );
      for (let i = 0; i < Math.min(limit, rawPairs.length); i++) {
        pairPockets.push(rawPairs[i].pair);
      }
    }

    return {
      ok: true,
      scannedCount,
      pockets: verified.slice(0, limit),
      pairPockets,
      durationMs: r2(performance.now() - t0),
    };
  }

  // -------------------------------------------------------------------------
  // 7. findPartPockets
  // -------------------------------------------------------------------------

  /**
   * Scan candidate `(xMm, yMm, angleDeg)` empty placement pockets inside `nearMm ± radiusMm`
   * via `checkPlacementObb` (ignoring `ref` itself) and rank zero-collision pockets by
   * same-net pad/via/pour affinity + GND-in-pour bonus + clearance margin.
   */
  findPartPockets(req: FindPartPocketsInput): PartPocket[] {
    const refU = normalizeRefKey(req.ref);
    const part = this.partsByRefUpper.get(refU);
    const origXMm = part ? part.xNm / 1e6 : (req.nearMm?.[0] ?? 0);
    const origYMm = part ? part.yNm / 1e6 : (req.nearMm?.[1] ?? 0);
    const nearX = req.nearMm ? req.nearMm[0] : origXMm;
    const nearY = req.nearMm ? req.nearMm[1] : origYMm;

    const radiusMm = Math.max(0.5, Math.min(25.0, req.radiusMm ?? 5.0));
    let stride = Math.max(0.15, Math.min(2.5, req.strideMm ?? 0.4));
    const anglesDeg =
      req.anglesDeg && req.anglesDeg.length > 0
        ? [...new Set(req.anglesDeg.map((a) => normalizeAngleDeg(a)))]
        : [0, 90, 180, 270];
    const targetLayer: 1 | 2 = req.layer ?? (part?.layer === 2 ? 2 : 1);
    const clr = Math.max(0, req.clearanceMm ?? DEFAULT_PLACEMENT_CLEARANCE_MM);
    const edgeClr = req.edgeClearanceMm !== undefined ? Math.max(0, req.edgeClearanceMm) : DEFAULT_PLACEMENT_EDGE_MM;
    const holeKeepout =
      req.holeKeepoutMm !== undefined ? Math.max(0, req.holeKeepoutMm) : DEFAULT_MOUNTING_HOLE_KEEPOUT_MM;
    const minMoveMm = Math.max(0, req.minMoveMm ?? 0.25);
    const limit = Math.max(1, Math.min(20, Math.round(req.limit ?? 3)));

    const xMin = Math.max(this.boardAabb.minX + edgeClr, nearX - radiusMm);
    const xMax = Math.min(this.boardAabb.maxX - edgeClr, nearX + radiusMm);
    const yMin = Math.max(this.boardAabb.minY + edgeClr, nearY - radiusMm);
    const yMax = Math.min(this.boardAabb.maxY - edgeClr, nearY + radiusMm);
    if (xMin > xMax || yMin > yMax) return [];

    let nx = Math.max(1, Math.floor((xMax - xMin) / stride) + 1);
    let ny = Math.max(1, Math.floor((yMax - yMin) / stride) + 1);
    if (nx * ny > 2_500) {
      stride = r4(stride * Math.sqrt((nx * ny) / 2_500));
      nx = Math.max(1, Math.floor((xMax - xMin) / stride) + 1);
      ny = Math.max(1, Math.floor((yMax - yMin) / stride) + 1);
    }

    // Precompute same-net anchors (other pads, vias, track endpoints, pours) for each net on `part`
    const partNetsUpper = new Set<string>();
    for (const pin of part?.pins ?? []) {
      const nu = normNet(pin.net);
      if (nu) partNetsUpper.add(nu);
    }

    interface NetAnchor {
      xMm: number;
      yMm: number;
      kind: 'pad' | 'via' | 'track' | 'custom';
      label: string;
    }
    const anchorsByNet = new Map<string, NetAnchor[]>();
    const addAnchor = (nu: string, anchor: NetAnchor) => {
      let list = anchorsByNet.get(nu);
      if (!list) {
        list = [];
        anchorsByNet.set(nu, list);
      }
      list.push(anchor);
    };

    if (partNetsUpper.size > 0) {
      for (const pad of this.allPads) {
        if (pad.refUpper === refU || !pad.netUpper || !partNetsUpper.has(pad.netUpper)) continue;
        addAnchor(pad.netUpper, { xMm: pad.xMm, yMm: pad.yMm, kind: 'pad', label: pad.key });
      }
      for (const via of this.allVias) {
        if (!via.netUpper || !partNetsUpper.has(via.netUpper)) continue;
        addAnchor(via.netUpper, {
          xMm: via.xMm,
          yMm: via.yMm,
          kind: 'via',
          label: `${via.net}过孔`,
        });
      }
      for (const tr of this.allTracks) {
        if (!tr.netUpper || !partNetsUpper.has(tr.netUpper)) continue;
        addAnchor(tr.netUpper, { xMm: tr.x1Mm, yMm: tr.y1Mm, kind: 'track', label: `${tr.net}走线` });
        addAnchor(tr.netUpper, { xMm: tr.x2Mm, yMm: tr.y2Mm, kind: 'track', label: `${tr.net}走线` });
      }
      if (req.targetAnchorsByNet) {
        for (const [rawNet, pts] of req.targetAnchorsByNet.entries()) {
          const nu = normNet(rawNet);
          if (!nu || !partNetsUpper.has(nu)) continue;
          for (const pt of pts) {
            addAnchor(nu, { xMm: pt.xMm, yMm: pt.yMm, kind: 'custom', label: `${rawNet}锚点` });
          }
        }
      }
    }

    const poursByNetLayer = new Map<string, IndexedPour[]>();
    for (const pour of this.allPours) {
      if (pour.layer !== targetLayer || !partNetsUpper.has(pour.netUpper)) continue;
      let list = poursByNetLayer.get(pour.netUpper);
      if (!list) {
        list = [];
        poursByNetLayer.set(pour.netUpper, list);
      }
      list.push(pour);
    }

    // Precompute per-angle relative body OBB & pad offsets (zero trig inside scan loop)
    interface AngleTemplate {
      angleDeg: number;
      bodyOffsetX: number;
      bodyOffsetY: number;
      wMm: number;
      hMm: number;
      obbAngleDeg: number;
      pads: Array<{
        pin: string;
        net: string;
        netUpper: string;
        dxMm: number;
        dyMm: number;
        halfW: number;
        halfH: number;
        layer: number;
        isGnd: boolean;
      }>;
    }

    const templates: AngleTemplate[] = anglesDeg.map((ang) => {
      if (part) {
        const moved0 = computeMovedPartBoundsNm(part, 0, 0, ang, targetLayer);
        const xf = computePartRelativeTransform(part.layer, part.rotation, targetLayer, ang);
        const flipCopper = (ly: number) => (!xf.flipped ? ly : ly === 1 ? 2 : ly === 2 ? 1 : ly);
        const pads = part.pins.map((pin) => {
          const [odxNm, odyNm] = transformPartOffset(pin.xNm - part.xNm, pin.yNm - part.yNm, xf);
          const padW = Math.max(0.05, (pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6);
          const padH = Math.max(0.05, (pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6);
          const swapped = xf.effRotDeg === 90 || xf.effRotDeg === 270;
          const net = (pin.net ?? '').trim();
          const netUpper = normNet(net);
          return {
            pin: pin.number,
            net,
            netUpper,
            dxMm: odxNm / 1e6,
            dyMm: odyNm / 1e6,
            halfW: 0.5 * (swapped ? padH : padW),
            halfH: 0.5 * (swapped ? padW : padH),
            layer: pin.layer === 12 || pin.layer === 3 ? pin.layer : flipCopper(pin.layer),
            isGnd: GND_NET_RE.test(netUpper),
          };
        });
        return {
          angleDeg: ang,
          bodyOffsetX: moved0.obb.cx,
          bodyOffsetY: moved0.obb.cy,
          wMm: moved0.obb.halfW * 2,
          hMm: moved0.obb.halfH * 2,
          obbAngleDeg: moved0.obb.angleDeg,
          pads,
        };
      }
      const baseW = Math.max(0.4, req.obbSizeMm?.wMm ?? 1.6);
      const baseH = Math.max(0.4, req.obbSizeMm?.hMm ?? 0.8);
      const swapped = ang === 90 || ang === 270;
      return {
        angleDeg: ang,
        bodyOffsetX: 0,
        bodyOffsetY: 0,
        wMm: swapped ? baseH : baseW,
        hMm: swapped ? baseW : baseH,
        obbAngleDeg: ang % 90 === 0 ? 0 : ang,
        pads: [],
      };
    });

    const ignoreRefs = new Set<string>([refU]);
    if (req.ignoreRefs) {
      for (const r of req.ignoreRefs) {
        const u = normalizeRefKey(r);
        if (u) ignoreRefs.add(u);
      }
    }

    const candidates: PartPocket[] = [];
    const r2Sq = radiusMm * radiusMm;

    for (let iy = 0; iy < ny; iy++) {
      const y = r4(yMin + iy * stride);
      const dyNear = y - nearY;
      for (let ix = 0; ix < nx; ix++) {
        const x = r4(xMin + ix * stride);
        const dxNear = x - nearX;
        if (dxNear * dxNear + dyNear * dyNear > r2Sq + 1e-6) continue;

        const distOrigin = Math.hypot(x - origXMm, y - origYMm);
        if (minMoveMm > 0 && distOrigin < minMoveMm - 1e-4) continue;

        let bestAtCell: PartPocket | null = null;

        for (const tmpl of templates) {
          const chk = this.checkPlacementObb({
            ref: req.ref,
            obb: {
              cxMm: x + tmpl.bodyOffsetX,
              cyMm: y + tmpl.bodyOffsetY,
              wMm: tmpl.wMm,
              hMm: tmpl.hMm,
              angleDeg: tmpl.obbAngleDeg,
            },
            layer: targetLayer,
            clearanceMm: clr,
            edgeClearanceMm: edgeClr,
            holeKeepoutMm: holeKeepout,
            ignoreRefs,
          });
          if (!chk.ok) continue;

          // Verify rotated pads do not short/collide with existing foreign copper or sit on top of any via (Via-in-Pad ban)
          let padCopperCollision = false;
          let minCopperClr = chk.minGapMm;
          for (const p of tmpl.pads) {
            const pChk = this.checkPadCopperClearance({
              ref: req.ref,
              pin: p.pin,
              net: p.net,
              layer: p.layer,
              obb: {
                cx: x + p.dxMm,
                cy: y + p.dyMm,
                halfW: p.halfW,
                halfH: p.halfH,
                angleDeg: tmpl.obbAngleDeg,
              },
              clearanceMm: 0.12,
              forbidSameNetViaInPad: true,
            });
            if (!pChk.ok) {
              padCopperCollision = true;
              break;
            }
            if (pChk.minGapMm < minCopperClr) minCopperClr = pChk.minGapMm;
          }
          if (padCopperCollision) continue;

          // Compute affinity score
          let score = Math.min(12, Math.max(0, minCopperClr) * 4.0) - distOrigin * 1.1;
          let gndInPour = false;
          let bestAnchorNote = '';
          let bestAnchorDist = Infinity;
          let totalAnchorDist = 0;
          let anchorPinCount = 0;

          for (const p of tmpl.pads) {
            if (!p.netUpper) continue;
            const px = x + p.dxMm;
            const py = y + p.dyMm;

            // Check same-layer copper pour containment
            let inSameLayerPour = false;
            const netPours = poursByNetLayer.get(p.netUpper);
            if (netPours) {
              for (const pour of netPours) {
                if (
                  px >= pour.aabb.minX &&
                  px <= pour.aabb.maxX &&
                  py >= pour.aabb.minY &&
                  py <= pour.aabb.maxY
                ) {
                  inSameLayerPour = true;
                  break;
                }
              }
            }
            if (inSameLayerPour) {
              score += p.isGnd ? 28 : 22;
              if (p.isGnd) gndInPour = true;
              anchorPinCount++;
              continue;
            }

            // Shortest distance to nearest same-net pad/via/track/pour edge
            let minD = Infinity;
            let nearestLabel = '';
            let nearestKind: NetAnchor['kind'] | 'pour' = 'pad';
            const anchors = anchorsByNet.get(p.netUpper);
            if (anchors) {
              for (let ai = 0; ai < anchors.length; ai++) {
                const anc = anchors[ai];
                const d = Math.hypot(px - anc.xMm, py - anc.yMm);
                if (d < minD) {
                  minD = d;
                  nearestLabel = anc.label;
                  nearestKind = anc.kind;
                }
              }
            }
            if (netPours) {
              for (const pour of netPours) {
                const d = Math.max(0, signedDistPointToAabbMm(px, py, pour.aabb));
                if (d < minD) {
                  minD = d;
                  nearestLabel = `${p.net}铺铜`;
                  nearestKind = 'pour';
                }
              }
            }

            if (Number.isFinite(minD)) {
              anchorPinCount++;
              totalAnchorDist += minD;
              score += Math.max(-6, 20 - minD * 3.5);
              if (nearestKind === 'via' && minD <= 1.8) {
                score += 6;
              }
              if (!p.isGnd && minD < bestAnchorDist) {
                bestAnchorDist = minD;
                bestAnchorNote = `距${nearestLabel} ${minD.toFixed(2)}mm`;
              } else if (!bestAnchorNote && minD < bestAnchorDist) {
                bestAnchorDist = minD;
                bestAnchorNote = `距${nearestLabel} ${minD.toFixed(2)}mm`;
              }
            }
          }

          const reasonParts: string[] = [];
          if (bestAnchorNote) reasonParts.push(bestAnchorNote);
          if (gndInPour) reasonParts.push('GND焊盘落入同层铺铜');
          if (reasonParts.length === 0 && anchorPinCount > 0) {
            reasonParts.push(`同网锚点总距 ${totalAnchorDist.toFixed(2)}mm`);
          }
          reasonParts.push(`净距 ${minCopperClr.toFixed(2)}mm`);

          const pocket: PartPocket = {
            label: 'P1',
            xMm: x,
            yMm: y,
            angleDeg: tmpl.angleDeg,
            minClearanceMm: r4(minCopperClr),
            distToOriginMm: r4(distOrigin),
            affinityScore: r2(score),
            reason: reasonParts.join('，'),
            wMm: r4(tmpl.wMm),
            hMm: r4(tmpl.hMm),
            layer: targetLayer,
            gndInPour,
            ...(bestAnchorNote ? { nearestAnchorSummary: bestAnchorNote } : {}),
          };

          if (!bestAtCell || pocket.affinityScore > bestAtCell.affinityScore) {
            bestAtCell = pocket;
          }
        }

        if (bestAtCell) candidates.push(bestAtCell);
      }
    }

    candidates.sort(
      (a, b) =>
        b.affinityScore - a.affinityScore ||
        b.minClearanceMm - a.minClearanceMm ||
        a.distToOriginMm - b.distToOriginMm,
    );

    // Enforce spatial diversity so P1/P2/P3 represent distinct physical pockets
    const refMinDim =
      templates.length > 0 ? Math.min(templates[0].wMm, templates[0].hMm) : 0.8;
    const minSepMm = Math.max(0.8, refMinDim * 0.8);
    const selected: PartPocket[] = [];
    for (const cand of candidates) {
      if (selected.some((s) => Math.hypot(s.xMm - cand.xMm, s.yMm - cand.yMm) < minSepMm)) {
        continue;
      }
      selected.push({
        ...cand,
        label: `P${selected.length + 1}`,
      });
      if (selected.length >= limit) break;
    }

    return selected;
  }

  // -------------------------------------------------------------------------
  // Additive Helpers (for localDifftest moved-pad checks & diagnostics)
  // -------------------------------------------------------------------------

  /** Check whether a point `(xMm, yMm)` lands inside any existing same-layer copper pour of `net`. */
  isPointInSameLayerPour(net: string, layer: number, xMm: number, yMm: number): boolean {
    const nu = normNet(net);
    if (!nu) return false;
    for (const pour of this.allPours) {
      if (pour.layer === layer && pour.netUpper === nu) {
        if (
          xMm >= pour.aabb.minX &&
          xMm <= pour.aabb.maxX &&
          yMm >= pour.aabb.minY &&
          yMm <= pour.aabb.maxY
        ) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Check an existing/moved pad OBB against foreign copper (pads, tracks, vias, fills)
   * and protected copper on colliding layers.
   */
  checkPadCopperClearance(pad: {
    ref: string;
    pin: string;
    net: string;
    layer: number;
    obb: ObbMm;
    clearanceMm: number;
    forbidSameNetViaInPad?: boolean;
  }): ObstacleCheckResult {
    const netU = normNet(pad.net);
    const selfKeyU = `${normalizeRefKey(pad.ref)}.${String(pad.pin ?? '').trim().toUpperCase()}`;
    const isThru = pad.layer === 12 || pad.layer === 3 || !isValidCopperLayer(pad.layer);
    const clr = Math.max(0, pad.clearanceMm);
    const padAabb = obbAabbMm(pad.obb);
    const qBox: AabbMm = {
      minX: padAabb.minX - clr - 0.1,
      minY: padAabb.minY - clr - 0.1,
      maxX: padAabb.maxX + clr + 0.1,
      maxY: padAabb.maxY + clr + 0.1,
    };

    const hits: ObstacleHit[] = [];
    let minGap = Infinity;
    const stamp = ++this.querySeq;
    const c = this.cellMm;
    const ix0 = Math.floor(qBox.minX / c);
    const ix1 = Math.floor(qBox.maxX / c);
    const iy0 = Math.floor(qBox.minY / c);
    const iy1 = Math.floor(qBox.maxY / c);

    // 1. Foreign tracks on colliding layers
    const checkLayers = isThru ? this.activeLayers : [pad.layer];
    for (const lid of checkLayers) {
      const layerGrid = this.tracksByLayer.get(lid);
      if (!layerGrid) continue;
      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          const bucket = layerGrid.get(cellKey(ix, iy));
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i++) {
            const tr = bucket[i];
            if (tr.stamp === stamp) continue;
            tr.stamp = stamp;
            if (netU && tr.netUpper === netU) continue;
            if (aabbsDisjoint(qBox, tr.aabb)) continue;
            const gap = distSegToObbMm(tr.x1Mm, tr.y1Mm, tr.x2Mm, tr.y2Mm, pad.obb) - tr.halfWMm;
            if (gap < minGap) minGap = gap;
            if (gap < clr - EPS) {
              hits.push({
                kind: tr.isProtected ? 'protected' : 'track',
                id: tr.id,
                net: tr.net,
                layer: tr.layer,
                xMm: r4(pad.obb.cx),
                yMm: r4(pad.obb.cy),
                gapMm: r4(gap),
                requiredMm: r4(clr),
                reason: `焊盘 ${pad.ref}.${pad.pin}(${pad.net || 'NC'}) 与${tr.isProtected ? '受保护' : '异网'}导线(${tr.net || 'NC'}, L${tr.layer}) 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
              });
            }
          }
        }
      }
    }

    // 2. Foreign vias (plus optional same-net Via-in-Pad guard)
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.viasGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const via = bucket[i];
          if (via.stamp === stamp) continue;
          via.stamp = stamp;
          if (aabbsDisjoint(qBox, via.aabb)) continue;
          if (netU && via.netUpper === netU) {
            if (pad.forbidSameNetViaInPad === true) {
              const padEdgeDist = signedDistPointToObbMm(via.xMm, via.yMm, pad.obb);
              const viaClear = Math.max(via.holeRadiusMm, via.radiusMm - 0.02);
              if (padEdgeDist < viaClear - EPS) {
                const gap = padEdgeDist - viaClear;
                if (gap < minGap) minGap = gap;
                hits.push({
                  kind: 'via',
                  id: via.id,
                  net: via.net,
                  layer: 12,
                  xMm: r4(via.xMm),
                  yMm: r4(via.yMm),
                  gapMm: r4(gap),
                  requiredMm: 0,
                  reason: `禁止盘中孔（Via-in-Pad）：焊盘 ${pad.ref}.${pad.pin} 压在同网过孔(${via.net})上`,
                });
              }
            }
            continue;
          }
          const gap = signedDistPointToObbMm(via.xMm, via.yMm, pad.obb) - via.radiusMm;
          if (gap < minGap) minGap = gap;
          if (gap < clr - EPS) {
            hits.push({
              kind: via.isProtected ? 'protected' : 'via',
              id: via.id,
              net: via.net,
              layer: 12,
              xMm: r4(via.xMm),
              yMm: r4(via.yMm),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: `焊盘 ${pad.ref}.${pad.pin}(${pad.net || 'NC'}) 与${via.isProtected ? '受保护' : '异网'}过孔(${via.net || 'NC'}) 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    // 3. Foreign pads on other components
    const selfRefU = normalizeRefKey(pad.ref);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iy = iy0; iy <= iy1; iy++) {
        const bucket = this.padsGrid.get(cellKey(ix, iy));
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) {
          const op = bucket[i];
          if (op.stamp === stamp) continue;
          op.stamp = stamp;
          if (op.keyUpper === selfKeyU || op.refUpper === selfRefU) continue;
          if (!isThru && !op.isThroughHole && op.layer !== pad.layer) continue;
          if (netU && op.netUpper === netU) continue;
          if (aabbsDisjoint(qBox, op.aabb)) continue;
          const mtv = computeObbPairCollisionMtvMm(pad.obb, op.obb, clr);
          const gap = mtv.intersecting
            ? -Math.max(0.001, Math.hypot(mtv.mtvXMm, mtv.mtvYMm) - clr)
            : mtv.distanceMm;
          if (gap < minGap) minGap = gap;
          if (mtv.colliding || gap < clr - EPS) {
            hits.push({
              kind: op.isProtected ? 'protected' : 'pad',
              id: op.id,
              ref: op.ref,
              pin: op.pin,
              net: op.net,
              layer: op.layer,
              xMm: r4(op.xMm),
              yMm: r4(op.yMm),
              gapMm: r4(gap),
              requiredMm: r4(clr),
              reason: `焊盘 ${pad.ref}.${pad.pin}(${pad.net || 'NC'}) 与异网焊盘 ${op.key}(${op.net || 'NC'}) 净距不足 (${gap.toFixed(3)}mm < ${clr.toFixed(3)}mm)`,
            });
          }
        }
      }
    }

    return {
      ok: hits.length === 0,
      minGapMm: Number.isFinite(minGap) ? r4(minGap) : 999,
      hits,
    };
  }
}
