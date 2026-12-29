/**
 * Precision DFM & post-route micro-surgery tools for the PCB Script Tool Library:
 * - `route.gloss_tracks`: collision-verified 90° -> 45° chamfering, micro-jog/stub collapse
 *   (including `45° -> micro-vertical -> 90°`), collinear merging, and dangling-stub pruning.
 * - `route.ripup_nets`: atomic net/glob/region copper rip-up back to ratlines (undoable, lock-safe).
 * - `via.nudge_off_pad`: push pad-grazing / Via-in-Pad vias safely clear of SMD/PTH pads and
 *   atomically reconnect all incident traces to the new via center (via-first v4.1 connectivity).
 * - `via.add`: precision single/batch via placement with pad/track/via/cutout clearance verification,
 *   optional concentric auto-nudge, optional octilinear pad-to-via fanout bridge, and auto copper rebuild.
 * - `via.stitch_gnd`: post-pour GND island stitching — consumes live unrouted ratlines (or explicit
 *   refs/pads), places collision-free off-pad GND stitching vias with short octilinear fanout bridges
 *   (sharing a single via across nearby adjacent pads when clean), and rebuilds copper pours atomically.
 *
 * Every tool emits a standard `PcbPatch` validated by `validatePcbPatchOffline` and applied atomically.
 */
import type { PcbConstraints } from '@eda-pi/protocol';
import { pointInOrOnPolygonNm } from './boardGeometry.js';
import { resolveNetRoutingRule } from './localStageService.js';
import type { BoundsNm } from './padBounds.js';
import type { PcbPatch, PcbTrackAddOp, PcbViaAddOp } from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { computeTwoPinSmdBodyGapNm } from './rustCoreBridge.js';
import { EDGE, expand, type Scene, type SceneTrack } from './scene.js';

export interface RegionMmFilter {
  min_x: number;
  min_y: number;
  max_x: number;
  max_y: number;
}

const r4 = (v: number): number => Math.round(v * 1e4) / 1e4;
const nmToMm = (n: number): number => r4(n / 1e6);
const mmToNm = (m: number): number => Math.round(m * 1e6);

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function matchesNetPatternList(net: string, patterns: ReadonlyArray<string>): boolean {
  if (!patterns.length) return true;
  const trimmed = String(net ?? '').trim();
  for (const pat of patterns) {
    const p = String(pat ?? '').trim();
    if (!p) continue;
    if (p === '*') return true;
    if (p.includes('*') || p.includes('?')) {
      if (globToRegex(p).test(trimmed)) return true;
    } else if (trimmed.toUpperCase() === p.toUpperCase()) {
      return true;
    }
  }
  return false;
}

function parseRegionNm(raw: unknown): BoundsNm | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const minX = Number(o.min_x ?? o.minX ?? o.x1);
  const minY = Number(o.min_y ?? o.minY ?? o.y1);
  const maxX = Number(o.max_x ?? o.maxX ?? o.x2);
  const maxY = Number(o.max_y ?? o.maxY ?? o.y2);
  if (![minX, minY, maxX, maxY].every(Number.isFinite)) return null;
  return {
    minXNm: mmToNm(Math.min(minX, maxX)),
    minYNm: mmToNm(Math.min(minY, maxY)),
    maxXNm: mmToNm(Math.max(minX, maxX)),
    maxYNm: mmToNm(Math.max(minY, maxY)),
  };
}

function boxOverlaps(a: BoundsNm, b: BoundsNm): boolean {
  return a.maxXNm >= b.minXNm && a.minXNm <= b.maxXNm && a.maxYNm >= b.minYNm && a.minYNm <= b.maxYNm;
}

function pointInBox(p: PointNm, b: BoundsNm, padNm = 0): boolean {
  return (
    p.xNm >= b.minXNm - padNm &&
    p.xNm <= b.maxXNm + padNm &&
    p.yNm >= b.minYNm - padNm &&
    p.yNm <= b.maxYNm + padNm
  );
}

function segmentIntersectsBox(a: PointNm, b: PointNm, box: BoundsNm): boolean {
  if (Math.max(a.xNm, b.xNm) < box.minXNm || Math.min(a.xNm, b.xNm) > box.maxXNm) return false;
  if (Math.max(a.yNm, b.yNm) < box.minYNm || Math.min(a.yNm, b.yNm) > box.maxYNm) return false;
  if (pointInBox(a, box) || pointInBox(b, box)) return true;
  // Liang-Barsky exact parametric clipping
  const dx = b.xNm - a.xNm;
  const dy = b.yNm - a.yNm;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a.xNm - box.minXNm],
    [dx, box.maxXNm - a.xNm],
    [-dy, a.yNm - box.minYNm],
    [dy, box.maxYNm - a.yNm],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

function pointToSegmentDistSq(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 0) {
    const dx = px - ax;
    const dy = py - ay;
    return dx * dx + dy * dy;
  }
  let t = ((px - ax) * vx + (py - ay) * vy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const cx = ax + t * vx;
  const cy = ay + t * vy;
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy;
}

function cross2d(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(a: PointNm, b: PointNm, c: PointNm, d: PointNm): boolean {
  if (
    Math.max(a.xNm, b.xNm) < Math.min(c.xNm, d.xNm) ||
    Math.max(c.xNm, d.xNm) < Math.min(a.xNm, b.xNm) ||
    Math.max(a.yNm, b.yNm) < Math.min(c.yNm, d.yNm) ||
    Math.max(c.yNm, d.yNm) < Math.min(a.yNm, b.yNm)
  ) {
    return false;
  }
  const d1 = cross2d(c.xNm, c.yNm, d.xNm, d.yNm, a.xNm, a.yNm);
  const d2 = cross2d(c.xNm, c.yNm, d.xNm, d.yNm, b.xNm, b.yNm);
  const d3 = cross2d(a.xNm, a.yNm, b.xNm, b.yNm, c.xNm, c.yNm);
  const d4 = cross2d(a.xNm, a.yNm, b.xNm, b.yNm, d.xNm, d.yNm);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (d1 === 0 && pointToSegmentDistSq(a.xNm, a.yNm, c.xNm, c.yNm, d.xNm, d.yNm) === 0) return true;
  if (d2 === 0 && pointToSegmentDistSq(b.xNm, b.yNm, c.xNm, c.yNm, d.xNm, d.yNm) === 0) return true;
  if (d3 === 0 && pointToSegmentDistSq(c.xNm, c.yNm, a.xNm, a.yNm, b.xNm, b.yNm) === 0) return true;
  if (d4 === 0 && pointToSegmentDistSq(d.xNm, d.yNm, a.xNm, a.yNm, b.xNm, b.yNm) === 0) return true;
  return false;
}

function segmentToSegmentDistNm(a: PointNm, b: PointNm, c: PointNm, d: PointNm): number {
  if (segmentsIntersect(a, b, c, d)) return 0;
  const dSq = Math.min(
    pointToSegmentDistSq(a.xNm, a.yNm, c.xNm, c.yNm, d.xNm, d.yNm),
    pointToSegmentDistSq(b.xNm, b.yNm, c.xNm, c.yNm, d.xNm, d.yNm),
    pointToSegmentDistSq(c.xNm, c.yNm, a.xNm, a.yNm, b.xNm, b.yNm),
    pointToSegmentDistSq(d.xNm, d.yNm, a.xNm, a.yNm, b.xNm, b.yNm),
  );
  return Math.sqrt(dSq);
}

function pointToBoxDistNm(p: PointNm, b: BoundsNm): number {
  const dx = p.xNm < b.minXNm ? b.minXNm - p.xNm : p.xNm > b.maxXNm ? p.xNm - b.maxXNm : 0;
  const dy = p.yNm < b.minYNm ? b.minYNm - p.yNm : p.yNm > b.maxYNm ? p.yNm - b.maxYNm : 0;
  return Math.hypot(dx, dy);
}

function layerOverlaps(a: number, b: number): boolean {
  if (a === b) return true;
  return a === 0 || a === 12 || a === 3 || b === 0 || b === 12 || b === 3;
}

function pointInsideUsableBoard(scene: Scene, pt: PointNm, marginNm: number): boolean {
  const usable = expand(scene.board, -marginNm);
  if (!pointInBox(pt, usable)) return false;
  if (scene.boardPolygon && scene.boardPolygon.length >= 3) {
    if (!pointInOrOnPolygonNm(pt, scene.boardPolygon)) return false;
  }
  return true;
}

interface ForeignGeometryContext {
  scene: Scene;
  foreignPads: Array<{ layer: number; net: string; bounds: BoundsNm }>;
  foreignObstacles: Array<{ id: string; type: string; layer: number; net: string; bounds: BoundsNm }>;
  foreignTracks: SceneTrack[];
  bodyKeepouts: Array<{ layer: 1 | 2; bounds: BoundsNm }>;
}

function buildForeignContext(
  scene: Scene,
  net: string,
  ignoreViaIds: ReadonlySet<string> = new Set(),
  ignoreTrackIds: ReadonlySet<string> = new Set(),
): ForeignGeometryContext {
  const netUpper = net.trim().toUpperCase();
  const foreignPads: ForeignGeometryContext['foreignPads'] = [];
  const bodyKeepouts: ForeignGeometryContext['bodyKeepouts'] = [];
  for (const part of scene.parts) {
    const gap = computeTwoPinSmdBodyGapNm(part);
    if (gap) bodyKeepouts.push({ layer: gap.layer, bounds: gap.keepoutBox });
    for (const pin of part.pins) {
      if ((pin.net ?? '').trim().toUpperCase() === netUpper) continue;
      foreignPads.push({ layer: pin.layer, net: pin.net, bounds: pin.bounds });
    }
    for (const h of part.holes ?? []) {
      if (h.net && h.net.trim().toUpperCase() === netUpper && h.kind === 'copper') continue;
      foreignPads.push({ layer: h.kind === 'copper' ? h.layer : 12, net: h.net ?? '', bounds: h.bounds });
    }
  }
  const foreignObstacles = (scene.obstacles ?? []).filter((o) => {
    if (o.id && ignoreViaIds.has(o.id)) return false;
    if (o.type === 'Pour' || o.type === 'Poured') return false;
    if ((o.net ?? '').trim().toUpperCase() === netUpper && o.type === 'Via') return false;
    return (o.net ?? '').trim().toUpperCase() !== netUpper;
  });
  const foreignTracks = (scene.tracks ?? []).filter((t) => {
    if (t.id && ignoreTrackIds.has(t.id)) return false;
    return (t.net ?? '').trim().toUpperCase() !== netUpper;
  });
  return { scene, foreignPads, foreignObstacles, foreignTracks, bodyKeepouts };
}

function isSegmentClear(
  ctx: ForeignGeometryContext,
  a: PointNm,
  b: PointNm,
  layer: number,
  widthNm: number,
  clearanceNm: number,
): boolean {
  const halfW = Math.ceil(widthNm / 2);
  const inflate = halfW + clearanceNm;
  if (!pointInsideUsableBoard(ctx.scene, a, Math.max(halfW + 150_000, 200_000))) return false;
  if (!pointInsideUsableBoard(ctx.scene, b, Math.max(halfW + 150_000, 200_000))) return false;

  for (const bk of ctx.bodyKeepouts) {
    if (bk.layer === layer && segmentIntersectsBox(a, b, bk.bounds)) return false;
  }
  for (const pad of ctx.foreignPads) {
    if (!layerOverlaps(pad.layer, layer)) continue;
    if (segmentIntersectsBox(a, b, expand(pad.bounds, inflate))) return false;
  }
  for (const obs of ctx.foreignObstacles) {
    if (!layerOverlaps(obs.layer, layer)) continue;
    if (segmentIntersectsBox(a, b, expand(obs.bounds, inflate))) return false;
  }
  for (const tr of ctx.foreignTracks) {
    if (!layerOverlaps(tr.layer, layer)) continue;
    const req = halfW + Math.ceil(tr.widthNm / 2) + clearanceNm;
    if (segmentToSegmentDistNm(a, b, tr.a, tr.b) < req - 1) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 1. `route.ripup_nets`
// ---------------------------------------------------------------------------

export interface RipupNetsResult {
  patch: PcbPatch;
  deletedTracks: number;
  deletedVias: number;
  summaryByNet: Record<string, { tracks: number; vias: number }>;
}

export function buildRipupNetsPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
): RipupNetsResult {
  const netPatterns = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (netPatterns.length === 0) {
    throw new Error('route.ripup_nets 必须显式指定非空 nets[]（支持通配符如 "MIN_T_*"），禁止空参误清全板');
  }
  const regionNm = parseRegionNm(params.region_mm);
  const layerFilter = Array.isArray(params.layers)
    ? new Set((params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1))
    : null;
  const includeVias =
    typeof params.include_vias === 'boolean'
      ? params.include_vias
      : layerFilter === null;

  const deleteTrackIds: string[] = [];
  const deleteViaIds: string[] = [];
  const summaryByNet: Record<string, { tracks: number; vias: number }> = {};

  for (const tr of scene.tracks ?? []) {
    if (!tr.id) continue;
    if (!matchesNetPatternList(tr.net, netPatterns)) continue;
    if (layerFilter && !layerFilter.has(tr.layer)) continue;
    if (regionNm && !segmentIntersectsBox(tr.a, tr.b, regionNm)) continue;
    deleteTrackIds.push(tr.id);
    const key = tr.net || '(no-net)';
    const prev = summaryByNet[key] ?? { tracks: 0, vias: 0 };
    summaryByNet[key] = { tracks: prev.tracks + 1, vias: prev.vias };
  }

  if (includeVias) {
    for (const obs of scene.obstacles ?? []) {
      if (obs.type !== 'Via' || !obs.id) continue;
      if (!matchesNetPatternList(obs.net, netPatterns)) continue;
      if (regionNm && !boxOverlaps(obs.bounds, regionNm)) continue;
      deleteViaIds.push(obs.id);
      const key = obs.net || '(no-net)';
      const prev = summaryByNet[key] ?? { tracks: 0, vias: 0 };
      summaryByNet[key] = { tracks: prev.tracks, vias: prev.vias + 1 };
    }
  }

  return {
    patch: {
      label: `ripup-${Object.keys(summaryByNet).length}-nets`,
      source: 'library_tool',
      ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
      ...(deleteViaIds.length ? { deleteViaIds } : {}),
    },
    deletedTracks: deleteTrackIds.length,
    deletedVias: deleteViaIds.length,
    summaryByNet,
  };
}

// ---------------------------------------------------------------------------
// 2. `route.gloss_tracks`
// ---------------------------------------------------------------------------

export type TrackCornerStyle = 'chamfer45' | 'bezier';

export function parseTrackCornerStyle(
  raw: unknown,
  fallback: TrackCornerStyle | 'none' = 'chamfer45',
): TrackCornerStyle | 'none' {
  if (typeof raw !== 'string') return fallback;
  const norm = raw.trim().toLowerCase();
  if (norm === 'bezier' || norm === 'curve' || norm === 'curved' || norm === 'arc' || norm === 'smooth') {
    return 'bezier';
  }
  if (norm === 'chamfer45' || norm === 'chamfer' || norm === '45' || norm === 'miter' || norm === 'octilinear') {
    return 'chamfer45';
  }
  if (norm === 'none' || norm === 'off' || norm === 'false' || norm === 'raw') {
    return 'none';
  }
  return fallback;
}

export interface GlossTracksResult {
  patch: PcbPatch;
  cornerStyle: TrackCornerStyle;
  glossedChains: number;
  chamferedCorners: number;
  smoothedCurves: number;
  collapsedJogs: number;
  removedStubs: number;
  removedDuplicates: number;
  affectedNets: string[];
}

function ptKey(p: PointNm): string {
  // Quantize to 10 um so minor floating-point round-trips still stitch reliably
  return `${Math.round(p.xNm / 10_000)},${Math.round(p.yNm / 10_000)}`;
}

function samePt(a: PointNm, b: PointNm): boolean {
  return Math.abs(a.xNm - b.xNm) <= 10_000 && Math.abs(a.yNm - b.yNm) <= 10_000;
}

function isCollinear3(a: PointNm, b: PointNm, c: PointNm): boolean {
  const v1x = b.xNm - a.xNm;
  const v1y = b.yNm - a.yNm;
  const v2x = c.xNm - b.xNm;
  const v2y = c.yNm - b.yNm;
  const len1 = Math.hypot(v1x, v1y);
  const len2 = Math.hypot(v2x, v2y);
  if (len1 < 1 || len2 < 1) return true;
  const cross = Math.abs(v1x * v2y - v1y * v2x);
  const dot = v1x * v2x + v1y * v2y;
  // Same direction within ~0.5 deg (never collapse a 180 deg foldback)
  return dot > 0 && cross <= len1 * len2 * 0.01;
}

function hasAcuteAngle(pts: ReadonlyArray<PointNm>): boolean {
  for (let i = 0; i + 2 < pts.length; i++) {
    const v1x = pts[i + 1].xNm - pts[i].xNm;
    const v1y = pts[i + 1].yNm - pts[i].yNm;
    const v2x = pts[i + 2].xNm - pts[i + 1].xNm;
    const v2y = pts[i + 2].yNm - pts[i + 1].yNm;
    if (v1x * v2x + v1y * v2y < -1) return true;
  }
  return false;
}

function isRightAngleOrtho(a: PointNm, b: PointNm, c: PointNm): boolean {
  const dx1 = b.xNm - a.xNm;
  const dy1 = b.yNm - a.yNm;
  const dx2 = c.xNm - b.xNm;
  const dy2 = c.yNm - b.yNm;
  const leg1H = Math.abs(dy1) <= 10_000 && Math.abs(dx1) > 20_000;
  const leg1V = Math.abs(dx1) <= 10_000 && Math.abs(dy1) > 20_000;
  const leg2H = Math.abs(dy2) <= 10_000 && Math.abs(dx2) > 20_000;
  const leg2V = Math.abs(dx2) <= 10_000 && Math.abs(dy2) > 20_000;
  return (leg1H && leg2V) || (leg1V && leg2H);
}

function isDiag45(a: PointNm, b: PointNm): boolean {
  const dx = Math.abs(b.xNm - a.xNm);
  const dy = Math.abs(b.yNm - a.yNm);
  return dx > 20_000 && dy > 20_000 && Math.abs(dx - dy) <= Math.max(25_000, Math.min(dx, dy) * 0.08);
}

function isOrthoSeg(a: PointNm, b: PointNm): boolean {
  const dx = Math.abs(b.xNm - a.xNm);
  const dy = Math.abs(b.yNm - a.yNm);
  return (dx <= 10_000 && dy > 10_000) || (dy <= 10_000 && dx > 10_000);
}

/**
 * Collapse a 4-vertex `45° -> micro-ortho-stub -> 90° ortho` pattern (like MIN_T_Q1)
 * or symmetric `ortho -> micro-ortho-stub -> 45°` by extending the 45° segment directly
 * to meet the orthogonal trunk cleanly at 135°.
 */
function tryCollapse45MicroStub90(
  p0: PointNm,
  p1: PointNm,
  p2: PointNm,
  p3: PointNm,
  maxJogNm: number,
): PointNm[] | null {
  const midLen = Math.hypot(p2.xNm - p1.xNm, p2.yNm - p1.yNm);
  if (midLen > maxJogNm || midLen < 5_000) return null;

  // Case A: p0->p1 is 45°, p1->p2 is micro-ortho, p2->p3 is perpendicular ortho (forming 90° at p2)
  if (isDiag45(p0, p1) && isRightAngleOrtho(p1, p2, p3)) {
    const sx = Math.sign(p1.xNm - p0.xNm);
    const sy = Math.sign(p1.yNm - p0.yNm);
    const p23Horiz = Math.abs(p3.yNm - p2.yNm) <= 10_000;
    let q: PointNm | null = null;
    if (p23Horiz) {
      const dy = p2.yNm - p1.yNm;
      if (Math.sign(dy) === sy) {
        const qx = p1.xNm + sx * Math.abs(dy);
        if ((qx - p2.xNm) * (p3.xNm - qx) >= -10_000 && Math.abs(qx - p3.xNm) > 20_000) {
          q = { xNm: Math.round(qx), yNm: p2.yNm };
        }
      }
    } else {
      const dx = p2.xNm - p1.xNm;
      if (Math.sign(dx) === sx) {
        const qy = p1.yNm + sy * Math.abs(dx);
        if ((qy - p2.yNm) * (p3.yNm - qy) >= -10_000 && Math.abs(qy - p3.yNm) > 20_000) {
          q = { xNm: p2.xNm, yNm: Math.round(qy) };
        }
      }
    }
    if (q) {
      const cand = [p0, q, p3];
      if (!hasAcuteAngle(cand)) return cand;
    }
  }

  // Case B (mirror): p0->p1 is ortho, p1->p2 is perpendicular micro-ortho (90° at p1), p2->p3 is 45°
  if (isRightAngleOrtho(p0, p1, p2) && isDiag45(p2, p3)) {
    const rev = tryCollapse45MicroStub90(p3, p2, p1, p0, maxJogNm);
    if (rev) return rev.reverse();
  }

  // Case C: small Z-step (`H -> micro-V -> H` or `V -> micro-H -> V`) -> smooth 45° ramp
  if (isOrthoSeg(p0, p1) && isRightAngleOrtho(p0, p1, p2) && isRightAngleOrtho(p1, p2, p3)) {
    const p01Horiz = Math.abs(p1.yNm - p0.yNm) <= 10_000;
    const p23Horiz = Math.abs(p3.yNm - p2.yNm) <= 10_000;
    if (p01Horiz === p23Horiz) {
      const d1 = p01Horiz ? p1.xNm - p0.xNm : p1.yNm - p0.yNm;
      const d3 = p01Horiz ? p3.xNm - p2.xNm : p3.yNm - p2.yNm;
      if (Math.sign(d1) === Math.sign(d3) && Math.sign(d1) !== 0) {
        const step = Math.round(midLen);
        const half = Math.round(step / 2);
        if (Math.abs(d1) > half + 40_000 && Math.abs(d3) > half + 40_000) {
          const s = Math.sign(d1);
          const q1: PointNm = p01Horiz
            ? { xNm: p1.xNm - s * half, yNm: p1.yNm }
            : { xNm: p1.xNm, yNm: p1.yNm - s * half };
          const q2: PointNm = p01Horiz
            ? { xNm: p2.xNm + s * (step - half), yNm: p2.yNm }
            : { xNm: p2.xNm, yNm: p2.yNm + s * (step - half) };
          const cand = [p0, q1, q2, p3];
          if (!hasAcuteAngle(cand)) return cand;
        }
      }
    }
  }
  return null;
}

function interiorAngleDeg(a: PointNm, corner: PointNm, b: PointNm): number {
  const ux = a.xNm - corner.xNm;
  const uy = a.yNm - corner.yNm;
  const vx = b.xNm - corner.xNm;
  const vy = b.yNm - corner.yNm;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu < 1 || lv < 1) return 180;
  const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
  return (Math.acos(cos) * 180) / Math.PI;
}

/**
 * Sample a tangent-continuous quadratic Bezier curve `B(t) = (1-t)^2 P0 + 2(1-t)t C + t^2 P1`
 * from `p0` to `p1` with control vertex `corner`.
 * Every interior chord angle stays >= 150 deg (zero acid traps) and strictly inside convex hull `P0-C-P1`.
 */
export function sampleQuadraticBezierCorner(
  p0: PointNm,
  corner: PointNm,
  p1: PointNm,
  segments = 6,
): PointNm[] {
  const n = Math.max(3, Math.min(12, Math.round(segments)));
  const out: PointNm[] = [p0];
  for (let k = 1; k < n; k++) {
    const t = k / n;
    const om = 1 - t;
    const pt: PointNm = {
      xNm: Math.round(om * om * p0.xNm + 2 * om * t * corner.xNm + t * t * p1.xNm),
      yNm: Math.round(om * om * p0.yNm + 2 * om * t * corner.yNm + t * t * p1.yNm),
    };
    if (!samePt(out[out.length - 1], pt)) out.push(pt);
  }
  if (!samePt(out[out.length - 1], p1)) out.push(p1);
  return out;
}

interface SmoothChainOptions {
  cornerStyle: TrackCornerStyle;
  chamferNm: number;
  bezierRadiusNm: number;
  bezierSegments: number;
  maxJogNm: number;
  layer: number;
  widthNm: number;
  clearanceNm: number;
  foreignCtx: ForeignGeometryContext;
}

function smoothChainPoints(
  inputPts: ReadonlyArray<PointNm>,
  opts: SmoothChainOptions,
): {
  pts: PointNm[];
  changed: boolean;
  chamferedCorners: number;
  smoothedCurves: number;
  collapsedJogs: number;
} {
  let pts = inputPts.slice();
  let changed = false;
  let chamferedCorners = 0;
  let smoothedCurves = 0;
  let collapsedJogs = 0;
  const { cornerStyle, chamferNm, bezierRadiusNm, bezierSegments, maxJogNm, layer, widthNm, clearanceNm, foreignCtx } = opts;

  const simplifyCollinearLocal = (arr: PointNm[]): PointNm[] => {
    if (arr.length <= 2) return arr;
    const out: PointNm[] = [arr[0]];
    for (let i = 1; i < arr.length - 1; i++) {
      if (samePt(out[out.length - 1], arr[i])) continue;
      if (isCollinear3(out[out.length - 1], arr[i], arr[i + 1])) {
        changed = true;
        continue;
      }
      out.push(arr[i]);
    }
    if (!samePt(out[out.length - 1], arr[arr.length - 1])) out.push(arr[arr.length - 1]);
    return out;
  };

  pts = simplifyCollinearLocal(pts);

  // Pass A: Collapse `45° -> micro-stub -> 90°` and small Z-jogs
  let i = 0;
  while (i + 3 < pts.length) {
    const cand = tryCollapse45MicroStub90(pts[i], pts[i + 1], pts[i + 2], pts[i + 3], maxJogNm);
    if (cand) {
      let ok = true;
      for (let s = 0; s + 1 < cand.length; s++) {
        if (!isSegmentClear(foreignCtx, cand[s], cand[s + 1], layer, widthNm, clearanceNm)) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const nextPts = [...pts.slice(0, i), ...cand, ...pts.slice(i + 4)];
        if (!hasAcuteAngle(nextPts)) {
          pts = simplifyCollinearLocal(nextPts);
          changed = true;
          collapsedJogs++;
          continue;
        }
      }
    }
    i++;
  }

  // Pass B: Corner smoothing — crisp 45° miter (`chamfer45`) OR smooth quadratic Bezier curves (`bezier`)
  let j = 0;
  while (j + 2 < pts.length) {
    const a = pts[j];
    const corner = pts[j + 1];
    const b = pts[j + 2];
    const len1 = Math.hypot(corner.xNm - a.xNm, corner.yNm - a.yNm);
    const len2 = Math.hypot(b.xNm - corner.xNm, b.yNm - corner.yNm);

    if (cornerStyle === 'chamfer45') {
      if (isRightAngleOrtho(a, corner, b)) {
        const maxCut = Math.min(chamferNm, len1 * 0.45, len2 * 0.45);
        const trialCuts = [maxCut, maxCut * 0.65, maxCut * 0.4, 150_000].filter(
          (c) => c >= 100_000 && c <= maxCut + 1,
        );
        let mitered = false;
        for (const cut of trialCuts) {
          const pCut: PointNm = {
            xNm: Math.round(corner.xNm + ((a.xNm - corner.xNm) / len1) * cut),
            yNm: Math.round(corner.yNm + ((a.yNm - corner.yNm) / len1) * cut),
          };
          const qCut: PointNm = {
            xNm: Math.round(corner.xNm + ((b.xNm - corner.xNm) / len2) * cut),
            yNm: Math.round(corner.yNm + ((b.yNm - corner.yNm) / len2) * cut),
          };
          if (isSegmentClear(foreignCtx, pCut, qCut, layer, widthNm, clearanceNm)) {
            const nextPts = [...pts.slice(0, j + 1), pCut, qCut, ...pts.slice(j + 2)];
            if (!hasAcuteAngle(nextPts)) {
              pts = simplifyCollinearLocal(nextPts);
              changed = true;
              chamferedCorners++;
              mitered = true;
              j += 2;
              break;
            }
          }
        }
        if (mitered) continue;
      }
      j++;
      continue;
    }

    // `bezier` mode: smooth both ~90° corners and ~135° bends (interior angle 85°..145°).
    // Angles > 145° (such as existing Bezier chords) are left untouched so re-running is 100% idempotent!
    const angleDeg = interiorAngleDeg(a, corner, b);
    if (angleDeg >= 85 && angleDeg <= 145 && len1 >= 220_000 && len2 >= 220_000) {
      const isRightLike = angleDeg <= 105;
      const maxFrac = isRightLike ? 0.45 : 0.36;
      const segs = isRightLike ? bezierSegments : Math.max(3, Math.round(bezierSegments * 0.67));
      const maxCut = Math.min(bezierRadiusNm, len1 * maxFrac, len2 * maxFrac);
      const trialCuts = [maxCut, maxCut * 0.72, maxCut * 0.48, maxCut * 0.28, 120_000].filter(
        (c) => c >= 100_000 && c <= maxCut + 1,
      );
      let curved = false;
      for (const cut of trialCuts) {
        const p0: PointNm = {
          xNm: Math.round(corner.xNm + ((a.xNm - corner.xNm) / len1) * cut),
          yNm: Math.round(corner.yNm + ((a.yNm - corner.yNm) / len1) * cut),
        };
        const p1: PointNm = {
          xNm: Math.round(corner.xNm + ((b.xNm - corner.xNm) / len2) * cut),
          yNm: Math.round(corner.yNm + ((b.yNm - corner.yNm) / len2) * cut),
        };
        const maxSegsByLen = Math.max(3, Math.floor((cut * 1.45) / 40_000));
        const effSegs = Math.min(segs, maxSegsByLen);
        const curvePts = sampleQuadraticBezierCorner(p0, corner, p1, effSegs);
        if (curvePts.length < 3) continue;
        let allClear = true;
        for (let s = 0; s + 1 < curvePts.length; s++) {
          if (!isSegmentClear(foreignCtx, curvePts[s], curvePts[s + 1], layer, widthNm, clearanceNm)) {
            allClear = false;
            break;
          }
        }
        if (!allClear) continue;
        const nextPts = [...pts.slice(0, j + 1), ...curvePts, ...pts.slice(j + 2)];
        if (!hasAcuteAngle(nextPts)) {
          pts = simplifyCollinearLocal(nextPts);
          changed = true;
          chamferedCorners++;
          smoothedCurves++;
          curved = true;
          j += curvePts.length;
          break;
        }
      }
      if (curved) continue;
    }
    j++;
  }

  return { pts, changed, chamferedCorners, smoothedCurves, collapsedJogs };
}

export interface SmoothRoutedTracksInput {
  scene: Scene;
  routedTracks: ReadonlyArray<{
    net: string;
    layer: number;
    widthNm: number;
    a: PointNm;
    b: PointNm;
  }>;
  routedVias?: ReadonlyArray<{ net: string; xNm: number; yNm: number; diameterNm: number }>;
  cornerStyle: TrackCornerStyle;
  chamferMm?: number;
  bezierRadiusMm?: number;
  bezierSegments?: number;
  maxJogMm?: number;
  defaultClearanceMm?: number;
  constraints?: PcbConstraints | null;
  lockTracks?: boolean;
}

export interface SmoothRoutedTracksResult {
  addTracks: PcbTrackAddOp[];
  smoothedChains: number;
  smoothedCorners: number;
  smoothedCurves: number;
  collapsedJogs: number;
}

/**
 * Automatic post-route track smoothing for freshly-routed Rust 3D tracks (`route.rust_3d`):
 * reconstructs per-(net, layer) unbranched chains (pinning pads, existing/new vias, T-junctions,
 * and existing same-net track touchpoints) and runs collision-verified `chamfer45` or `bezier`
 * corner smoothing against BOTH existing board copper AND all other newly-routed nets!
 */
export function smoothRoutedTracksInMemory(args: SmoothRoutedTracksInput): SmoothRoutedTracksResult {
  const {
    scene,
    routedTracks,
    routedVias = [],
    cornerStyle,
    constraints,
    lockTracks = false,
  } = args;
  if (routedTracks.length === 0) {
    return { addTracks: [], smoothedChains: 0, smoothedCorners: 0, smoothedCurves: 0, collapsedJogs: 0 };
  }

  const chamferNm = mmToNm(Math.max(0.15, Math.min(1.2, args.chamferMm ?? 0.45)));
  const bezierRadiusNm = mmToNm(Math.max(0.18, Math.min(1.8, args.bezierRadiusMm ?? 0.6)));
  const bezierSegments = Math.max(3, Math.min(12, Math.round(args.bezierSegments ?? 6)));
  const maxJogNm = mmToNm(Math.max(0.05, Math.min(0.6, args.maxJogMm ?? 0.28)));
  const defaultClearanceMm = Math.max(0.09, Math.min(0.5, args.defaultClearanceMm ?? 0.15));

  // Build synthetic scene including newly routed tracks & vias so foreign-net clearance checks
  // protect EVERY other newly routed net from smoothed chords!
  const augmentedTracks: SceneTrack[] = [
    ...(scene.tracks ?? []),
    ...routedTracks.map((t, idx) => ({
      id: `__new_tr_${idx}`,
      net: t.net,
      layer: t.layer,
      widthNm: t.widthNm,
      a: t.a,
      b: t.b,
    })),
  ];
  const augmentedObstacles = [
    ...(scene.obstacles ?? []),
    ...routedVias.map((v, idx) => {
      const vr = Math.round(v.diameterNm / 2);
      return {
        id: `__new_via_${idx}`,
        type: 'Via',
        net: v.net,
        layer: 12,
        bounds: { minXNm: v.xNm - vr, minYNm: v.yNm - vr, maxXNm: v.xNm + vr, maxYNm: v.yNm + vr },
      };
    }),
  ];
  const augScene: Scene = { ...scene, tracks: augmentedTracks, obstacles: augmentedObstacles };

  // Pre-index anchor pads, vias, and existing same-net track endpoints per net
  const anchorPadsByNet = new Map<string, Array<{ layer: number; bounds: BoundsNm }>>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (!pin.net) continue;
      const k = pin.net.trim().toUpperCase();
      const arr = anchorPadsByNet.get(k) ?? [];
      arr.push({ layer: pin.layer, bounds: pin.bounds });
      anchorPadsByNet.set(k, arr);
    }
  }
  const anchorViasByNet = new Map<string, Array<{ center: PointNm; radiusNm: number }>>();
  for (const obs of augmentedObstacles) {
    if (obs.type !== 'Via' || !obs.net) continue;
    const k = obs.net.trim().toUpperCase();
    const arr = anchorViasByNet.get(k) ?? [];
    arr.push({
      center: {
        xNm: Math.round((obs.bounds.minXNm + obs.bounds.maxXNm) / 2),
        yNm: Math.round((obs.bounds.minYNm + obs.bounds.maxYNm) / 2),
      },
      radiusNm: Math.round(Math.max(obs.bounds.maxXNm - obs.bounds.minXNm, obs.bounds.maxYNm - obs.bounds.minYNm) / 2),
    });
    anchorViasByNet.set(k, arr);
  }
  const existingTracksByNetLayer = new Map<string, SceneTrack[]>();
  for (const tr of scene.tracks ?? []) {
    const k = `${(tr.net ?? '').trim().toUpperCase()}\0${tr.layer}`;
    const arr = existingTracksByNetLayer.get(k) ?? [];
    arr.push(tr);
    existingTracksByNetLayer.set(k, arr);
  }

  const isEndpointAnchored = (netUpper: string, layer: number, pt: PointNm): boolean => {
    for (const pad of anchorPadsByNet.get(netUpper) ?? []) {
      if (layerOverlaps(pad.layer, layer) && pointInBox(pt, pad.bounds, 120_000)) return true;
    }
    for (const v of anchorViasByNet.get(netUpper) ?? []) {
      if (Math.hypot(pt.xNm - v.center.xNm, pt.yNm - v.center.yNm) <= v.radiusNm + 120_000) return true;
    }
    for (const et of existingTracksByNetLayer.get(`${netUpper}\0${layer}`) ?? []) {
      const d = Math.sqrt(pointToSegmentDistSq(pt.xNm, pt.yNm, et.a.xNm, et.a.yNm, et.b.xNm, et.b.yNm));
      if (d <= Math.ceil(et.widthNm / 2) + 80_000) return true;
    }
    return false;
  };

  // Group newly routed tracks by (net, layer)
  const byNetLayer = new Map<string, Array<{ net: string; layer: number; widthNm: number; a: PointNm; b: PointNm }>>();
  for (const tr of routedTracks) {
    if (samePt(tr.a, tr.b)) continue;
    const k = `${tr.net}\0${tr.layer}`;
    const arr = byNetLayer.get(k) ?? [];
    arr.push(tr);
    byNetLayer.set(k, arr);
  }

  const addTracks: PcbTrackAddOp[] = [];
  let smoothedChains = 0;
  let smoothedCorners = 0;
  let smoothedCurves = 0;
  let collapsedJogs = 0;

  for (const [, group] of byNetLayer) {
    const net = group[0].net;
    const layer = group[0].layer;
    const netUpper = net.trim().toUpperCase();
    const rule = resolveNetRoutingRule(net, { constraints });
    const clearanceNm = mmToNm(Math.max(defaultClearanceMm, rule.clearanceMm));
    const foreignCtx = buildForeignContext(augScene, net);

    const adj = new Map<string, Set<number>>();
    const ptOfKey = new Map<string, PointNm>();
    for (let idx = 0; idx < group.length; idx++) {
      const tr = group[idx];
      const ka = ptKey(tr.a);
      const kb = ptKey(tr.b);
      if (!ptOfKey.has(ka)) ptOfKey.set(ka, tr.a);
      if (!ptOfKey.has(kb)) ptOfKey.set(kb, tr.b);
      if (!adj.has(ka)) adj.set(ka, new Set());
      if (!adj.has(kb)) adj.set(kb, new Set());
      adj.get(ka)!.add(idx);
      adj.get(kb)!.add(idx);
    }

    const isPinned = (k: string): boolean => {
      const edges = adj.get(k);
      if (!edges || edges.size !== 2) return true;
      const pt = ptOfKey.get(k)!;
      if (isEndpointAnchored(netUpper, layer, pt)) return true;
      const [e1, e2] = [...edges];
      if (Math.abs(group[e1].widthNm - group[e2].widthNm) > 5_000) return true;
      return false;
    };

    const visited = new Array<boolean>(group.length).fill(false);
    const emitChain = (pts: PointNm[], widthNm: number) => {
      if (pts.length < 2) return;
      addTracks.push({
        net,
        layer,
        widthMm: r4(widthNm / 1e6),
        pointsMm: pts.map((p) => [r4(p.xNm / 1e6), r4(p.yNm / 1e6)]),
        ...(lockTracks ? { lock: true } : {}),
      });
    };

    const walk = (startKey: string, firstEdge: number) => {
      const pts: PointNm[] = [ptOfKey.get(startKey)!];
      let curKey = startKey;
      let curEdge: number | undefined = firstEdge;
      const widthNm = group[firstEdge].widthNm;
      let edgeCount = 0;
      while (curEdge !== undefined && !visited[curEdge]) {
        visited[curEdge] = true;
        edgeCount++;
        const tr = group[curEdge];
        const nextPt = ptKey(tr.a) === curKey ? tr.b : tr.a;
        pts.push(nextPt);
        curKey = ptKey(nextPt);
        if (isPinned(curKey)) break;
        const nextEdges = [...(adj.get(curKey) ?? [])].filter((ei) => !visited[ei]);
        curEdge = nextEdges[0];
      }
      if (edgeCount >= 2) {
        const res = smoothChainPoints(pts, {
          cornerStyle,
          chamferNm,
          bezierRadiusNm,
          bezierSegments,
          maxJogNm,
          layer,
          widthNm,
          clearanceNm,
          foreignCtx,
        });
        if (res.changed) {
          smoothedChains++;
          smoothedCorners += res.chamferedCorners;
          smoothedCurves += res.smoothedCurves;
          collapsedJogs += res.collapsedJogs;
        }
        emitChain(res.pts, widthNm);
      } else {
        emitChain(pts, widthNm);
      }
    };

    // Walk all chains starting from pinned endpoints first, then any unvisited closed loops
    for (const [k, edges] of adj) {
      if (!isPinned(k)) continue;
      for (const ei of edges) {
        if (!visited[ei]) walk(k, ei);
      }
    }
    for (let ei = 0; ei < group.length; ei++) {
      if (!visited[ei]) {
        walk(ptKey(group[ei].a), ei);
      }
    }
  }

  return { addTracks, smoothedChains, smoothedCorners, smoothedCurves, collapsedJogs };
}

export function buildGlossTracksPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  constraints?: PcbConstraints | null,
): GlossTracksResult {
  const netPatterns = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const layerFilter = Array.isArray(params.layers)
    ? new Set((params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1))
    : null;
  const regionNm = parseRegionNm(params.region_mm);
  const parsedStyle = parseTrackCornerStyle(params.corner_style ?? params.style, 'chamfer45');
  const cornerStyle: TrackCornerStyle = parsedStyle === 'bezier' ? 'bezier' : 'chamfer45';
  const chamferMm = Math.max(0.15, Math.min(1.2, Number(params.chamfer_mm ?? 0.45) || 0.45));
  const chamferNm = mmToNm(chamferMm);
  const bezierRadiusMm = Math.max(0.18, Math.min(1.8, Number(params.bezier_radius_mm ?? 0.6) || 0.6));
  const bezierRadiusNm = mmToNm(bezierRadiusMm);
  const bezierSegments = Math.max(3, Math.min(12, Math.round(Number(params.bezier_segments ?? 6) || 6)));
  const maxJogMm = Math.max(0.05, Math.min(0.6, Number(params.max_jog_mm ?? 0.28) || 0.28));
  const maxJogNm = mmToNm(maxJogMm);
  const defaultClearanceMm = Math.max(0.09, Math.min(0.5, Number(params.clearance_mm ?? 0.15) || 0.15));
  const removeDangling = params.remove_dangling_stubs !== false;

  const allTracks = (scene.tracks ?? []).filter((t) => Boolean(t.id));
  // Group tracks by (net, layer)
  const byNetLayer = new Map<string, SceneTrack[]>();
  for (const tr of allTracks) {
    if (netPatterns.length > 0 && !matchesNetPatternList(tr.net, netPatterns)) continue;
    if (layerFilter && !layerFilter.has(tr.layer)) continue;
    const k = `${tr.net}\0${tr.layer}`;
    const arr = byNetLayer.get(k) ?? [];
    arr.push(tr);
    byNetLayer.set(k, arr);
  }

  // Pre-index same-net anchor boxes (pads + vias) per net
  const anchorPadsByNet = new Map<string, Array<{ layer: number; bounds: BoundsNm }>>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (!pin.net) continue;
      const key = pin.net.trim().toUpperCase();
      const arr = anchorPadsByNet.get(key) ?? [];
      arr.push({ layer: pin.layer, bounds: pin.bounds });
      anchorPadsByNet.set(key, arr);
    }
  }
  const anchorViasByNet = new Map<string, Array<{ center: PointNm; radiusNm: number }>>();
  for (const obs of scene.obstacles ?? []) {
    if (obs.type !== 'Via' || !obs.net) continue;
    const key = obs.net.trim().toUpperCase();
    const arr = anchorViasByNet.get(key) ?? [];
    arr.push({
      center: {
        xNm: Math.round((obs.bounds.minXNm + obs.bounds.maxXNm) / 2),
        yNm: Math.round((obs.bounds.minYNm + obs.bounds.maxYNm) / 2),
      },
      radiusNm: Math.round(Math.max(obs.bounds.maxXNm - obs.bounds.minXNm, obs.bounds.maxYNm - obs.bounds.minYNm) / 2),
    });
    anchorViasByNet.set(key, arr);
  }

  const isEndpointAnchored = (netUpper: string, layer: number, pt: PointNm): boolean => {
    for (const pad of anchorPadsByNet.get(netUpper) ?? []) {
      if (layerOverlaps(pad.layer, layer) && pointInBox(pt, pad.bounds, 120_000)) return true;
    }
    for (const v of anchorViasByNet.get(netUpper) ?? []) {
      if (Math.hypot(pt.xNm - v.center.xNm, pt.yNm - v.center.yNm) <= v.radiusNm + 120_000) return true;
    }
    return false;
  };

  const deleteTrackIds: string[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const affectedNetSet = new Set<string>();
  let glossedChains = 0;
  let chamferedCorners = 0;
  let smoothedCurves = 0;
  let collapsedJogs = 0;
  let removedStubs = 0;
  let removedDuplicates = 0;

  for (const [, group] of byNetLayer) {
    if (group.length === 0) continue;
    const net = group[0].net;
    const layer = group[0].layer;
    const netUpper = net.trim().toUpperCase();
    const rule = resolveNetRoutingRule(net, { constraints });
    const clearanceNm = mmToNm(Math.max(defaultClearanceMm, rule.clearanceMm));
    const foreignCtx = buildForeignContext(scene, net);

    // 1. Deduplicate zero-length or exact duplicate segments
    const seenSegKeys = new Set<string>();
    const active: SceneTrack[] = [];
    for (const tr of group) {
      if (regionNm && !segmentIntersectsBox(tr.a, tr.b, regionNm)) {
        active.push(tr);
        continue;
      }
      if (samePt(tr.a, tr.b)) {
        deleteTrackIds.push(tr.id);
        removedDuplicates++;
        affectedNetSet.add(net);
        continue;
      }
      const ka = ptKey(tr.a);
      const kb = ptKey(tr.b);
      const segKey = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
      if (seenSegKeys.has(segKey)) {
        deleteTrackIds.push(tr.id);
        removedDuplicates++;
        affectedNetSet.add(net);
        continue;
      }
      seenSegKeys.add(segKey);
      active.push(tr);
    }

    // 2. Build adjacency & prune dead dangling stubs (optional, default true)
    const adj = new Map<string, Set<number>>();
    const ptOfKey = new Map<string, PointNm>();
    const alive = new Array<boolean>(active.length).fill(true);
    const addEdgeToAdj = (idx: number) => {
      const tr = active[idx];
      const ka = ptKey(tr.a);
      const kb = ptKey(tr.b);
      if (!ptOfKey.has(ka)) ptOfKey.set(ka, tr.a);
      if (!ptOfKey.has(kb)) ptOfKey.set(kb, tr.b);
      if (!adj.has(ka)) adj.set(ka, new Set());
      if (!adj.has(kb)) adj.set(kb, new Set());
      adj.get(ka)!.add(idx);
      adj.get(kb)!.add(idx);
    };
    for (let i = 0; i < active.length; i++) addEdgeToAdj(i);

    if (removeDangling) {
      let pruned = true;
      while (pruned) {
        pruned = false;
        for (const [k, edgeSet] of adj) {
          if (edgeSet.size !== 1) continue;
          const pt = ptOfKey.get(k)!;
          if (isEndpointAnchored(netUpper, layer, pt)) continue;
          const [edgeIdx] = edgeSet;
          const tr = active[edgeIdx];
          if (!alive[edgeIdx]) continue;
          if (regionNm && !segmentIntersectsBox(tr.a, tr.b, regionNm)) continue;
          alive[edgeIdx] = false;
          deleteTrackIds.push(tr.id);
          removedStubs++;
          affectedNetSet.add(net);
          adj.get(ptKey(tr.a))?.delete(edgeIdx);
          adj.get(ptKey(tr.b))?.delete(edgeIdx);
          pruned = true;
        }
      }
    }

    // 3. Extract maximal unbranched chains of same-width tracks between pinned nodes
    const isPinnedNode = (k: string): boolean => {
      const edges = adj.get(k);
      if (!edges || edges.size !== 2) return true;
      const pt = ptOfKey.get(k)!;
      if (isEndpointAnchored(netUpper, layer, pt)) return true;
      const [e1, e2] = [...edges];
      if (Math.abs(active[e1].widthNm - active[e2].widthNm) > 5_000) return true;
      if (regionNm && !pointInBox(pt, regionNm)) return true;
      return false;
    };

    const visitedEdge = new Array<boolean>(active.length).fill(false);
    const chains: Array<{ edgeIndices: number[]; pts: PointNm[]; widthNm: number }> = [];

    const walkChain = (startKey: string, firstEdge: number) => {
      const edgeIndices: number[] = [];
      const pts: PointNm[] = [ptOfKey.get(startKey)!];
      let curKey = startKey;
      let curEdge: number | undefined = firstEdge;
      const widthNm = active[firstEdge].widthNm;
      while (curEdge !== undefined && !visitedEdge[curEdge] && alive[curEdge]) {
        visitedEdge[curEdge] = true;
        edgeIndices.push(curEdge);
        const tr = active[curEdge];
        const ka = ptKey(tr.a);
        const nextPt = ka === curKey ? tr.b : tr.a;
        const nextKey = ptKey(nextPt);
        pts.push(nextPt);
        curKey = nextKey;
        if (isPinnedNode(curKey)) break;
        const nextEdges = [...(adj.get(curKey) ?? [])].filter((ei) => !visitedEdge[ei] && alive[ei]);
        curEdge = nextEdges[0];
      }
      if (edgeIndices.length >= 2) {
        chains.push({ edgeIndices, pts, widthNm });
      }
    };

    for (const [k, edges] of adj) {
      if (!isPinnedNode(k)) continue;
      for (const ei of edges) {
        if (!visitedEdge[ei] && alive[ei]) walkChain(k, ei);
      }
    }

    // 4. Gloss each chain with strict foreign collision verification (auto-45° or quadratic Bezier)
    for (const chain of chains) {
      if (regionNm && !chain.pts.some((p) => pointInBox(p, regionNm))) continue;
      const widthNm = chain.widthNm;
      const smoothed = smoothChainPoints(chain.pts, {
        cornerStyle,
        chamferNm,
        bezierRadiusNm,
        bezierSegments,
        maxJogNm,
        layer,
        widthNm,
        clearanceNm,
        foreignCtx,
      });

      if (smoothed.changed && smoothed.pts.length >= 2) {
        chamferedCorners += smoothed.chamferedCorners;
        smoothedCurves += smoothed.smoothedCurves;
        collapsedJogs += smoothed.collapsedJogs;
        for (const ei of chain.edgeIndices) {
          deleteTrackIds.push(active[ei].id);
        }
        addTracks.push({
          net,
          layer,
          widthMm: nmToMm(widthNm),
          pointsMm: smoothed.pts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
        });
        glossedChains++;
        affectedNetSet.add(net);
      }
    }
  }

  return {
    patch: {
      label: `gloss-${cornerStyle}-${glossedChains}-chains-${chamferedCorners}c-${collapsedJogs}j`,
      source: 'library_tool',
      ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
      ...(addTracks.length ? { addTracks } : {}),
    },
    cornerStyle,
    glossedChains,
    chamferedCorners,
    smoothedCurves,
    collapsedJogs,
    removedStubs,
    removedDuplicates,
    affectedNets: [...affectedNetSet],
  };
}

// ---------------------------------------------------------------------------
// 3. `via.nudge_off_pad`
// ---------------------------------------------------------------------------

export interface NudgedViaReport {
  via_id: string;
  net: string;
  from_mm: [number, number];
  to_mm: [number, number];
  shift_mm: number;
  old_pad_gap_mm: number;
  new_pad_gap_mm: number;
  offending_pad: string;
  reconnected_tracks: number;
}

export interface SkippedViaReport {
  via_id: string;
  net: string;
  pos_mm: [number, number];
  old_pad_gap_mm: number;
  offending_pad: string;
  reason: string;
}

export interface NudgeViaOffPadResult {
  patch: PcbPatch;
  nudgedVias: NudgedViaReport[];
  skippedVias: SkippedViaReport[];
}

function buildOctilinearReconnect(a: PointNm, b: PointNm, ctx: ForeignGeometryContext, layer: number, widthNm: number, clearanceNm: number): PointNm[] | null {
  if (samePt(a, b)) return null;
  const dx = b.xNm - a.xNm;
  const dy = b.yNm - a.yNm;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);

  // 1. Direct orthogonal or 45° segment
  if (ax <= 10_000 || ay <= 10_000 || Math.abs(ax - ay) <= 15_000) {
    if (isSegmentClear(ctx, a, b, layer, widthNm, clearanceNm)) {
      return [a, b];
    }
  }

  // 2. Clean 2-segment octilinear (`straight + 45°` or `45° + straight`)
  const diag = Math.min(ax, ay);
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  const candidates: PointNm[][] = [];
  if (ax >= ay) {
    candidates.push([a, { xNm: a.xNm + sx * (ax - diag), yNm: a.yNm }, b]);
    candidates.push([a, { xNm: a.xNm + sx * diag, yNm: b.yNm }, b]);
  } else {
    candidates.push([a, { xNm: a.xNm, yNm: a.yNm + sy * (ay - diag) }, b]);
    candidates.push([a, { xNm: b.xNm, yNm: a.yNm + sy * diag }, b]);
  }
  // 3. Orthogonal L-bend fallbacks
  candidates.push([a, { xNm: b.xNm, yNm: a.yNm }, b]);
  candidates.push([a, { xNm: a.xNm, yNm: b.yNm }, b]);

  for (const path of candidates) {
    let ok = true;
    for (let i = 0; i + 1 < path.length; i++) {
      if (!isSegmentClear(ctx, path[i], path[i + 1], layer, widthNm, clearanceNm)) {
        ok = false;
        break;
      }
    }
    if (ok) return path;
  }
  return null;
}

export function buildNudgeViaOffPadPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  constraints?: PcbConstraints | null,
): NudgeViaOffPadResult {
  const netPatterns = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const viaIdSet = new Set(
    Array.isArray(params.via_ids)
      ? (params.via_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
      : [],
  );
  const minPadClearanceMm = Math.max(0.05, Math.min(0.6, Number(params.min_pad_clearance_mm ?? 0.15) || 0.15));
  const minPadClearanceNm = mmToNm(minPadClearanceMm);
  const maxShiftMm = Math.max(0.25, Math.min(2.5, Number(params.max_shift_mm ?? 1.2) || 1.2));
  const maxShiftNm = mmToNm(maxShiftMm);
  const clearanceMm = Math.max(0.09, Math.min(0.5, Number(params.clearance_mm ?? 0.15) || 0.15));
  const clearanceNm = mmToNm(clearanceMm);

  // Collect ALL physical pads + mechanical drill/slot keepouts (both same-net and foreign!
  // Both Via-in-Pad AND via-crowding-drill/slot-wall risks apply even when same net like GND beside J1.14!)
  const allPads: Array<{ label: string; bounds: BoundsNm }> = [];
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      allPads.push({ label: `${part.ref}.${pin.number}`, bounds: pin.bounds });
    }
  }
  const drillKeepouts = collectAllDrillKeepouts(scene);

  const measureWorstPadOrDrillViolation = (
    center: PointNm,
    viaRadiusNm: number,
    viaHoleRadiusNm: number,
  ): {
    violated: boolean;
    gapNm: number;
    padLabel: string;
  } => {
    let worstPadGap = Infinity;
    let worstPadLabel = '';
    for (const pad of allPads) {
      const distToBox = pointToBoxDistNm(center, pad.bounds);
      const gap = distToBox - viaRadiusNm;
      if (gap < worstPadGap) {
        worstPadGap = gap;
        worstPadLabel = pad.label;
      }
    }
    let worstDeficit = minPadClearanceNm - worstPadGap;
    let worstLabel = worstPadLabel;
    let reportedGap = worstPadGap;

    for (const dk of drillKeepouts) {
      const reqCopperGap = dk.isSlotOrLarge ? MIN_VIA_TO_SLOT_COPPER_NM : MIN_VIA_TO_PTH_COPPER_NM;
      const reqWallGap = dk.isSlotOrLarge ? MIN_VIA_TO_SLOT_DRILL_WALL_NM : MIN_VIA_TO_ROUND_DRILL_WALL_NM;
      const copperGap = pointToBoxDistNm(center, dk.copperBounds) - viaRadiusNm;
      const wallGap = pointToBoxDistNm(center, dk.holeBounds) - viaHoleRadiusNm;
      const deficit = Math.max(reqCopperGap - copperGap, reqWallGap - wallGap);
      if (deficit > worstDeficit) {
        worstDeficit = deficit;
        worstLabel = `${dk.label}${dk.isSlotOrLarge ? '(槽孔/大钻孔)' : '(钻孔)'}`;
        reportedGap = Math.min(copperGap, wallGap);
      }
    }

    return {
      violated: worstDeficit > 1_000,
      gapNm: reportedGap,
      padLabel: worstLabel,
    };
  };

  const allVias = (scene.obstacles ?? []).filter((o) => o.type === 'Via' && Boolean(o.id));
  const viaHoleById = new Map<string, number>();
  for (const sv of scene.vias ?? []) {
    if (sv.id && sv.holeNm > 0) viaHoleById.set(sv.id, sv.holeNm);
  }
  const candidates = allVias.filter((v) => {
    if (viaIdSet.size > 0 && !viaIdSet.has(v.id)) return false;
    if (netPatterns.length > 0 && !matchesNetPatternList(v.net, netPatterns)) return false;
    return true;
  });

  const deleteViaIds: string[] = [];
  const deleteTrackIds: string[] = [];
  const addVias: PcbViaAddOp[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const nudgedVias: NudgedViaReport[] = [];
  const skippedVias: SkippedViaReport[] = [];

  // Track already-claimed new via positions so two nudged vias never collide with each other
  const newlyPlacedVias: Array<{ center: PointNm; radiusNm: number; net: string }> = [];
  const consumedTrackIds = new Set<string>();

  for (const v of candidates) {
    const center: PointNm = {
      xNm: Math.round((v.bounds.minXNm + v.bounds.maxXNm) / 2),
      yNm: Math.round((v.bounds.minYNm + v.bounds.maxYNm) / 2),
    };
    const diamNm = Math.max(250_000, Math.round(Math.max(v.bounds.maxXNm - v.bounds.minXNm, v.bounds.maxYNm - v.bounds.minYNm)));
    const radiusNm = Math.round(diamNm / 2);

    // Resolve via hole/diameter honoring constraints & existing outer copper diameter
    const rule = resolveNetRoutingRule(v.net, { constraints });
    const diamMm = r4(diamNm / 1e6);
    const knownHoleNm = viaHoleById.get(v.id);
    const holeMm = knownHoleNm
      ? r4(knownHoleNm / 1e6)
      : r4(Math.min(rule.viaHoleMm, Math.max(0.15, diamMm - 0.12)));
    const holeRadiusNm = Math.round(mmToNm(holeMm) / 2);

    const worst = measureWorstPadOrDrillViolation(center, radiusNm, holeRadiusNm);
    if (!worst.violated) continue;

    // Find all incident same-net tracks touching this via
    const netUpper = (v.net ?? '').trim().toUpperCase();
    const incident = (scene.tracks ?? []).filter((tr) => {
      if (!tr.id || consumedTrackIds.has(tr.id)) return false;
      if ((tr.net ?? '').trim().toUpperCase() !== netUpper) return false;
      const da = Math.hypot(tr.a.xNm - center.xNm, tr.a.yNm - center.yNm);
      const db = Math.hypot(tr.b.xNm - center.xNm, tr.b.yNm - center.yNm);
      return da <= radiusNm + 80_000 || db <= radiusNm + 80_000;
    });

    const ignoreVias = new Set<string>([v.id]);
    const ignoreTracks = new Set<string>(incident.map((t) => t.id));
    const foreignCtx = buildForeignContext(scene, v.net, ignoreVias, ignoreTracks);

    // Search concentric rings for the closest legal off-pad via site that reconnects all incident tracks cleanly
    const anglesDeg = [0, 90, 180, 270, 45, 135, 225, 315, 22.5, 67.5, 112.5, 157.5, 202.5, 247.5, 292.5, 337.5];
    let bestPick: {
      pt: PointNm;
      shiftNm: number;
      padGapNm: number;
      reconnected: Array<{ layer: number; widthNm: number; pts: PointNm[] }>;
      score: number;
    } | null = null;

    for (let distNm = 200_000; distNm <= maxShiftNm; distNm += 100_000) {
      for (const deg of anglesDeg) {
        const rad = (deg * Math.PI) / 180;
        const candPt: PointNm = {
          xNm: Math.round((center.xNm + Math.cos(rad) * distNm) / 25_400) * 25_400,
          yNm: Math.round((center.yNm + Math.sin(rad) * distNm) / 25_400) * 25_400,
        };
        if (!pointInsideUsableBoard(scene, candPt, Math.max(EDGE, radiusNm + 200_000))) continue;

        const padCheck = measureWorstPadOrDrillViolation(candPt, radiusNm, holeRadiusNm);
        if (padCheck.violated) continue;

        // Check clearance against all other vias/obstacles & foreign tracks on EVERY layer
        let clearAll = true;
        const viaBox = expand({ minXNm: candPt.xNm, minYNm: candPt.yNm, maxXNm: candPt.xNm, maxYNm: candPt.yNm }, radiusNm + clearanceNm);
        for (const obs of foreignCtx.foreignObstacles) {
          if (boxOverlaps(viaBox, obs.bounds)) {
            clearAll = false;
            break;
          }
        }
        if (!clearAll) continue;
        // Also check same-net other vias so we don't stack two vias on top of each other
        for (const obs of scene.obstacles ?? []) {
          if (obs.type !== 'Via' || !obs.id || obs.id === v.id) continue;
          if (boxOverlaps(viaBox, obs.bounds)) {
            clearAll = false;
            break;
          }
        }
        if (!clearAll) continue;
        for (const nv of newlyPlacedVias) {
          if (Math.hypot(candPt.xNm - nv.center.xNm, candPt.yNm - nv.center.yNm) < radiusNm + nv.radiusNm + clearanceNm) {
            clearAll = false;
            break;
          }
        }
        if (!clearAll) continue;
        for (const tr of foreignCtx.foreignTracks) {
          const req = radiusNm + Math.ceil(tr.widthNm / 2) + clearanceNm;
          if (Math.sqrt(pointToSegmentDistSq(candPt.xNm, candPt.yNm, tr.a.xNm, tr.a.yNm, tr.b.xNm, tr.b.yNm)) < req) {
            clearAll = false;
            break;
          }
        }
        if (!clearAll) continue;

        // Reconnect every incident track cleanly to candPt
        const reconnected: Array<{ layer: number; widthNm: number; pts: PointNm[] }> = [];
        let extraBends = 0;
        let reconOk = true;
        for (const tr of incident) {
          const da = Math.hypot(tr.a.xNm - center.xNm, tr.a.yNm - center.yNm);
          const db = Math.hypot(tr.b.xNm - center.xNm, tr.b.yNm - center.yNm);
          const otherEnd = da <= db ? tr.b : tr.a;
          const path = buildOctilinearReconnect(otherEnd, candPt, foreignCtx, tr.layer, tr.widthNm, clearanceNm);
          if (!path) {
            reconOk = false;
            break;
          }
          extraBends += Math.max(0, path.length - 2);
          reconnected.push({ layer: tr.layer, widthNm: tr.widthNm, pts: path });
        }
        if (!reconOk) continue;

        const actualShift = Math.hypot(candPt.xNm - center.xNm, candPt.yNm - center.yNm);
        const cardinalBonus = deg % 90 === 0 ? 0 : deg % 45 === 0 ? 40_000 : 80_000;
        const score = actualShift + extraBends * 150_000 + cardinalBonus;
        if (!bestPick || score < bestPick.score) {
          bestPick = { pt: candPt, shiftNm: actualShift, padGapNm: padCheck.gapNm, reconnected, score };
        }
      }
      if (bestPick) break;
    }

    if (!bestPick) {
      skippedVias.push({
        via_id: v.id,
        net: v.net,
        pos_mm: [nmToMm(center.xNm), nmToMm(center.yNm)],
        old_pad_gap_mm: r4(worst.gapNm / 1e6),
        offending_pad: worst.padLabel,
        reason: `在 ${maxShiftMm} mm 半径内未找到同时满足焊盘净距 ≥ ${minPadClearanceMm} mm、异网净距 ≥ ${clearanceMm} mm 且重连无碰撞的合法过孔位`,
      });
      continue;
    }

    deleteViaIds.push(v.id);
    for (const tr of incident) {
      deleteTrackIds.push(tr.id);
      consumedTrackIds.add(tr.id);
    }
    addVias.push({
      net: v.net,
      xMm: nmToMm(bestPick.pt.xNm),
      yMm: nmToMm(bestPick.pt.yNm),
      holeMm,
      diameterMm: diamMm,
    });
    newlyPlacedVias.push({ center: bestPick.pt, radiusNm, net: v.net });
    for (const rec of bestPick.reconnected) {
      addTracks.push({
        net: v.net,
        layer: rec.layer,
        widthMm: nmToMm(rec.widthNm),
        pointsMm: rec.pts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
      });
    }
    nudgedVias.push({
      via_id: v.id,
      net: v.net,
      from_mm: [nmToMm(center.xNm), nmToMm(center.yNm)],
      to_mm: [nmToMm(bestPick.pt.xNm), nmToMm(bestPick.pt.yNm)],
      shift_mm: r4(bestPick.shiftNm / 1e6),
      old_pad_gap_mm: r4(worst.gapNm / 1e6),
      new_pad_gap_mm: r4(bestPick.padGapNm / 1e6),
      offending_pad: worst.padLabel,
      reconnected_tracks: bestPick.reconnected.length,
    });
  }

  return {
    patch: {
      label: `nudge-${nudgedVias.length}-vias-off-pad`,
      source: 'library_tool',
      ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
      ...(deleteViaIds.length ? { deleteViaIds } : {}),
      ...(addVias.length ? { addVias } : {}),
      ...(addTracks.length ? { addTracks } : {}),
    },
    nudgedVias,
    skippedVias,
  };
}

// ---------------------------------------------------------------------------
// 4. Shared Via Placement Safety Checker (`via.add` & `via.stitch_gnd`)
// ---------------------------------------------------------------------------

interface PadEntry {
  ref: string;
  pin: string;
  id: string;
  net: string;
  layer: number;
  isPth: boolean;
  center: PointNm;
  bounds: BoundsNm;
}

interface PlacedViaRecord {
  center: PointNm;
  radiusNm: number;
  net: string;
}

function collectAllScenePads(scene: Scene): PadEntry[] {
  const out: PadEntry[] = [];
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const isPth =
        pin.layer === 12 ||
        pin.layer === 3 ||
        (typeof pin.holeWidthNm === 'number' && pin.holeWidthNm > 0) ||
        (typeof pin.holeHeightNm === 'number' && pin.holeHeightNm > 0);
      out.push({
        ref: part.ref,
        pin: pin.number,
        id: pin.id,
        net: (pin.net ?? '').trim(),
        layer: pin.layer,
        isPth,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
      });
    }
  }
  return out;
}

function collectAllSceneVias(scene: Scene): Array<{ id: string; net: string; center: PointNm; radiusNm: number; bounds: BoundsNm }> {
  const byId = new Map<string, { id: string; net: string; center: PointNm; radiusNm: number; bounds: BoundsNm }>();
  for (const v of scene.vias ?? []) {
    const r = Math.max(125_000, Math.round(v.diameterNm / 2));
    byId.set(v.id, {
      id: v.id,
      net: (v.net ?? '').trim(),
      center: { xNm: v.xNm, yNm: v.yNm },
      radiusNm: r,
      bounds: expand({ minXNm: v.xNm, minYNm: v.yNm, maxXNm: v.xNm, maxYNm: v.yNm }, r),
    });
  }
  for (const o of scene.obstacles ?? []) {
    if (o.type !== 'Via' || !o.id || byId.has(o.id)) continue;
    const cx = Math.round((o.bounds.minXNm + o.bounds.maxXNm) / 2);
    const cy = Math.round((o.bounds.minYNm + o.bounds.maxYNm) / 2);
    const r = Math.max(125_000, Math.round(Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) / 2));
    byId.set(o.id, {
      id: o.id,
      net: (o.net ?? '').trim(),
      center: { xNm: cx, yNm: cy },
      radiusNm: r,
      bounds: o.bounds,
    });
  }
  return [...byId.values()];
}

// Mechanical drill-to-drill clearances enforced for ALL vias (even when SAME NET, e.g. GND via near J1.14 slot!)
const MIN_VIA_TO_ROUND_DRILL_WALL_NM = 450_000; // 0.45 mm drill-wall to round PTH/NPTH drill wall
const MIN_VIA_TO_SLOT_DRILL_WALL_NM = 550_000;  // 0.55 mm drill-wall to slotted / >=1.2mm mounting drill wall
const MIN_VIA_TO_PTH_COPPER_NM = 300_000;       // 0.30 mm via outer copper ring to round PTH pad edge
const MIN_VIA_TO_SLOT_COPPER_NM = 350_000;      // 0.35 mm via outer copper ring to slot/large PTH pad edge

export interface DrillKeepoutEntry {
  label: string;
  net: string;
  holeBounds: BoundsNm;
  copperBounds: BoundsNm;
  isSlotOrLarge: boolean;
}

/**
 * Collect ALL physical drill holes / slots / mounting holes on the board so via placement and
 * via-nudging strictly respect mechanical hole-wall-to-hole-wall clearance even on same-net copper!
 */
export function collectAllDrillKeepouts(scene: Scene): DrillKeepoutEntry[] {
  const out: DrillKeepoutEntry[] = [];
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      const rawHoleW = typeof pin.holeWidthNm === 'number' && pin.holeWidthNm > 0 ? pin.holeWidthNm : 0;
      const rawHoleH = typeof pin.holeHeightNm === 'number' && pin.holeHeightNm > 0 ? pin.holeHeightNm : rawHoleW;
      const isPth = pin.layer === 12 || pin.layer === 3 || rawHoleW > 0 || rawHoleH > 0;
      if (!isPth) continue;

      const padW = Math.max(0, pin.bounds.maxXNm - pin.bounds.minXNm);
      const padH = Math.max(0, pin.bounds.maxYNm - pin.bounds.minYNm);
      let holeW = rawHoleW;
      let holeH = rawHoleH;
      if (holeW <= 0 && holeH <= 0) {
        // Fallback when raw drill dims are absent on a layer-12 PTH pad: inset pad bbox by typical 0.20mm ring
        holeW = Math.max(300_000, padW - 400_000);
        holeH = Math.max(300_000, padH - 400_000);
      } else if (Math.abs(holeW - holeH) > 20_000 && padW > 0 && padH > 0) {
        // Align slot major/minor axis with the rotated physical pad bounding box!
        const holeWider = holeW > holeH;
        const padWider = padW > padH;
        if (holeWider !== padWider) {
          const tmp = holeW;
          holeW = holeH;
          holeH = tmp;
        }
      }

      const halfW = Math.round(holeW / 2);
      const halfH = Math.round(holeH / 2);
      const holeBounds: BoundsNm = {
        minXNm: pin.xNm - halfW,
        maxXNm: pin.xNm + halfW,
        minYNm: pin.yNm - halfH,
        maxYNm: pin.yNm + halfH,
      };
      const isSlotOrLarge =
        Math.abs(holeW - holeH) > 20_000 ||
        Math.max(holeW, holeH) >= 1_200_000 ||
        Math.max(padW, padH) >= 2_000_000;
      out.push({
        label: `${part.ref}.${pin.number}`,
        net: (pin.net ?? '').trim(),
        holeBounds,
        copperBounds: pin.bounds,
        isSlotOrLarge,
      });
    }

    for (const h of part.holes ?? []) {
      const w = Math.max(0, h.bounds.maxXNm - h.bounds.minXNm);
      const hh = Math.max(0, h.bounds.maxYNm - h.bounds.minYNm);
      if (w < 50_000 && hh < 50_000) continue;
      if (h.kind === 'copper') continue; // Copper-only keepouts (non-drilled) handled separately
      const isSlotOrLarge =
        h.kind === 'slot' ||
        Math.abs(w - hh) > 20_000 ||
        Math.max(w, hh) >= 1_200_000;
      out.push({
        label: `${part.ref}(${h.kind})`,
        net: (h.net ?? '').trim(),
        holeBounds: h.bounds,
        copperBounds: h.bounds,
        isSlotOrLarge,
      });
    }
  }
  return out;
}

function collectAllPartHoles(scene: Scene): Array<{ net: string; kind: string; bounds: BoundsNm }> {
  const out: Array<{ net: string; kind: string; bounds: BoundsNm }> = [];
  for (const part of scene.parts) {
    for (const h of part.holes ?? []) {
      out.push({ net: (h.net ?? '').trim(), kind: h.kind, bounds: h.bounds });
    }
  }
  return out;
}

function evaluateViaCandidate(args: {
  scene: Scene;
  candPt: PointNm;
  net: string;
  radiusNm: number;
  holeRadiusNm: number;
  minPadClearanceNm: number;
  clearanceNm: number;
  allowViaInPad: boolean;
  foreignCtx: ForeignGeometryContext;
  allPads: ReadonlyArray<PadEntry>;
  allPartHoles: ReadonlyArray<{ net: string; kind: string; bounds: BoundsNm }>;
  drillKeepouts: ReadonlyArray<DrillKeepoutEntry>;
  existingVias: ReadonlyArray<{ id: string; net: string; center: PointNm; radiusNm: number; bounds: BoundsNm }>;
  newlyPlacedVias: ReadonlyArray<PlacedViaRecord>;
  preferOpenLayer?: number;
}): { ok: boolean; minPadGapNm: number; oppositeHeadroomNm: number; reason?: string } {
  const {
    scene,
    candPt,
    net,
    radiusNm,
    holeRadiusNm,
    minPadClearanceNm,
    clearanceNm,
    allowViaInPad,
    foreignCtx,
    allPads,
    allPartHoles,
    drillKeepouts,
    existingVias,
    newlyPlacedVias,
    preferOpenLayer,
  } = args;
  const netUpper = net.trim().toUpperCase();

  if (!pointInsideUsableBoard(scene, candPt, Math.max(EDGE, radiusNm + 200_000))) {
    return { ok: false, minPadGapNm: -Infinity, oppositeHeadroomNm: 0, reason: '超出板框安全边距' };
  }
  for (const hole of scene.boardHoles ?? []) {
    if (hole.length < 3) continue;
    if (pointInOrOnPolygonNm(candPt, hole)) {
      return { ok: false, minPadGapNm: -Infinity, oppositeHeadroomNm: 0, reason: '落入板内挖槽/开孔' };
    }
    for (let i = 0; i < hole.length; i++) {
      const a = hole[i];
      const b = hole[(i + 1) % hole.length];
      if (Math.sqrt(pointToSegmentDistSq(candPt.xNm, candPt.yNm, a.xNm, a.yNm, b.xNm, b.yNm)) < holeRadiusNm + MIN_VIA_TO_SLOT_DRILL_WALL_NM) {
        return { ok: false, minPadGapNm: -Infinity, oppositeHeadroomNm: 0, reason: '距板内挖槽/开孔过近（须留足孔壁净距 ≥ 0.55 mm）' };
      }
    }
  }

  // Hard mechanical drill-to-drill guard (PTH / plated slots like USB-C J1.14 / NPTH / mounting holes).
  // ALWAYS enforced even when SAME NET and even when `allowViaInPad=true` (prevents drill breakout/cracking)!
  let minPadGapNm = Infinity;
  for (const dk of drillKeepouts) {
    const reqCopperGap = dk.isSlotOrLarge ? MIN_VIA_TO_SLOT_COPPER_NM : MIN_VIA_TO_PTH_COPPER_NM;
    const reqWallGap = dk.isSlotOrLarge ? MIN_VIA_TO_SLOT_DRILL_WALL_NM : MIN_VIA_TO_ROUND_DRILL_WALL_NM;
    const copperGap = pointToBoxDistNm(candPt, dk.copperBounds) - radiusNm;
    const wallGap = pointToBoxDistNm(candPt, dk.holeBounds) - holeRadiusNm;
    if (copperGap < minPadGapNm) minPadGapNm = copperGap;
    if (wallGap < reqWallGap || copperGap < reqCopperGap) {
      return {
        ok: false,
        minPadGapNm: Math.min(copperGap, wallGap),
        oppositeHeadroomNm: 0,
        reason: `距钻孔/槽孔 ${dk.label} 过近（孔壁净距 ${r4(wallGap / 1e6)} mm < ${r4(reqWallGap / 1e6)} mm 或铜环距 ${r4(copperGap / 1e6)} mm < ${r4(reqCopperGap / 1e6)} mm，同网亦须避让防破孔）`,
      };
    }
  }

  // Pad clearance (Via-in-Pad guard across all SMD/PTH pads unless explicitly allowed on same-net SMD pads)
  for (const pad of allPads) {
    const sameNet = pad.net.toUpperCase() === netUpper;
    if (allowViaInPad && sameNet && !pad.isPth) continue;
    const gap = pointToBoxDistNm(candPt, pad.bounds) - radiusNm;
    if (gap < minPadGapNm) minPadGapNm = gap;
    if (gap < minPadClearanceNm) {
      return { ok: false, minPadGapNm: gap, oppositeHeadroomNm: 0, reason: `距焊盘 ${pad.ref}.${pad.pin} 净距不足` };
    }
  }

  // Footprint copper keepouts / mechanical holes fallback
  for (const hole of allPartHoles) {
    if (hole.kind === 'copper' && hole.net.toUpperCase() === netUpper) continue;
    const gap = pointToBoxDistNm(candPt, hole.bounds) - radiusNm;
    if (gap < clearanceNm) {
      return { ok: false, minPadGapNm, oppositeHeadroomNm: 0, reason: '距封装定位孔/安装孔/禁布区过近' };
    }
  }

  // Foreign obstacles (including BoardVoid, regions, foreign vias)
  const viaBox = expand({ minXNm: candPt.xNm, minYNm: candPt.yNm, maxXNm: candPt.xNm, maxYNm: candPt.yNm }, radiusNm + clearanceNm);
  for (const obs of foreignCtx.foreignObstacles) {
    if (boxOverlaps(viaBox, obs.bounds)) {
      return { ok: false, minPadGapNm, oppositeHeadroomNm: 0, reason: `与异网图元/障碍 (${obs.type}) 碰撞` };
    }
  }

  // All existing vias (including same-net vias so we never stack overlapping drills)
  for (const ev of existingVias) {
    const minDist = radiusNm + ev.radiusNm + clearanceNm;
    if (Math.hypot(candPt.xNm - ev.center.xNm, candPt.yNm - ev.center.yNm) < minDist) {
      return { ok: false, minPadGapNm, oppositeHeadroomNm: 0, reason: '与既有过孔间距不足' };
    }
  }

  // Newly placed vias in this batch
  for (const nv of newlyPlacedVias) {
    const minDist = radiusNm + nv.radiusNm + clearanceNm;
    if (Math.hypot(candPt.xNm - nv.center.xNm, candPt.yNm - nv.center.yNm) < minDist) {
      return { ok: false, minPadGapNm, oppositeHeadroomNm: 0, reason: '与同批新增过孔间距不足' };
    }
  }

  // Foreign tracks on ALL copper layers
  let oppositeHeadroomNm = 3_000_000;
  for (const tr of foreignCtx.foreignTracks) {
    const dist = Math.sqrt(pointToSegmentDistSq(candPt.xNm, candPt.yNm, tr.a.xNm, tr.a.yNm, tr.b.xNm, tr.b.yNm));
    const req = radiusNm + Math.ceil(tr.widthNm / 2) + clearanceNm;
    if (dist < req) {
      return { ok: false, minPadGapNm, oppositeHeadroomNm: 0, reason: `与异网走线 (${tr.net || 'L' + tr.layer}) 间距不足` };
    }
    if (preferOpenLayer !== undefined && tr.layer === preferOpenLayer) {
      const gap = dist - radiusNm - Math.ceil(tr.widthNm / 2);
      if (gap < oppositeHeadroomNm) oppositeHeadroomNm = gap;
    }
  }

  return { ok: true, minPadGapNm, oppositeHeadroomNm };
}

function resolvePinByRef(
  allPads: ReadonlyArray<PadEntry>,
  refRaw: string,
  pinRaw?: string,
  netHint?: string,
): PadEntry | undefined {
  const refUp = refRaw.trim().toUpperCase();
  if (!refUp) return undefined;
  const partPads = allPads.filter((p) => p.ref.trim().toUpperCase() === refUp);
  if (partPads.length === 0) return undefined;
  if (pinRaw !== undefined && String(pinRaw).trim()) {
    const pinStr = String(pinRaw).trim().toUpperCase();
    const exact = partPads.find((p) => p.pin.trim().toUpperCase() === pinStr);
    if (exact) return exact;
  }
  if (netHint && netHint.trim()) {
    const netUp = netHint.trim().toUpperCase();
    const byNet = partPads.find((p) => p.net.toUpperCase() === netUp);
    if (byNet) return byNet;
  }
  return partPads.length === 1 ? partPads[0] : undefined;
}

// ---------------------------------------------------------------------------
// 5. `via.add` — Precision single/batch via placement with optional short pad bridge
// ---------------------------------------------------------------------------

export interface AddedViaReport {
  net: string;
  pos_mm: [number, number];
  hole_mm: number;
  diameter_mm: number;
  shifted_mm: number;
  pad_gap_mm: number;
  bridged_from?: string;
  bridge_layer?: number;
  bridge_width_mm?: number;
}

export interface AddViasResult {
  patch: PcbPatch;
  placedVias: AddedViaReport[];
  skippedVias: Array<{ net: string; target: string; reason: string }>;
}

export function buildAddViasPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  constraints?: PcbConstraints | null,
): AddViasResult {
  const defaultNet = typeof params.net === 'string' && params.net.trim() ? params.net.trim() : '';
  const minPadClearanceMm = Math.max(0.05, Math.min(0.6, Number(params.min_pad_clearance_mm ?? 0.15) || 0.15));
  const minPadClearanceNm = mmToNm(minPadClearanceMm);
  const clearanceMm = Math.max(0.09, Math.min(0.5, Number(params.clearance_mm ?? 0.15) || 0.15));
  const clearanceNm = mmToNm(clearanceMm);
  const allowViaInPad = params.allow_via_in_pad === true;
  const rawAutoNudge = params.auto_nudge_mm !== undefined ? Number(params.auto_nudge_mm) : undefined;
  const defaultAutoNudgeMm =
    rawAutoNudge !== undefined && Number.isFinite(rawAutoNudge) ? Math.max(0, Math.min(3.5, rawAutoNudge)) : 0.8;

  const rawItems: Array<Record<string, unknown>> = [];
  if (Array.isArray(params.vias) && params.vias.length > 0) {
    for (const item of params.vias) {
      if (item && typeof item === 'object') rawItems.push(item as Record<string, unknown>);
    }
  } else if (
    Number.isFinite(Number(params.x_mm ?? params.xMm)) ||
    (typeof params.ref === 'string' && params.ref.trim())
  ) {
    rawItems.push(params);
  }

  if (rawItems.length === 0) {
    throw new Error('via.add 缺少有效过孔目标：请传 vias: [{ net, x_mm, y_mm }] 或 { net, ref, pin }（也可直接顶层传 x_mm/y_mm 或 ref/pin）');
  }

  const allPads = collectAllScenePads(scene);
  const existingVias = collectAllSceneVias(scene);
  const allPartHoles = collectAllPartHoles(scene);
  const drillKeepouts = collectAllDrillKeepouts(scene);
  const foreignCtxCache = new Map<string, ForeignGeometryContext>();
  const getForeignCtx = (net: string) => {
    const key = net.trim().toUpperCase();
    let ctx = foreignCtxCache.get(key);
    if (!ctx) {
      ctx = buildForeignContext(scene, net);
      foreignCtxCache.set(key, ctx);
    }
    return ctx;
  };

  const addVias: PcbViaAddOp[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const newlyPlacedVias: PlacedViaRecord[] = [];
  const placedVias: AddedViaReport[] = [];
  const skippedVias: Array<{ net: string; target: string; reason: string }> = [];

  const anglesDeg = [0, 90, 180, 270, 45, 135, 225, 315, 22.5, 67.5, 112.5, 157.5, 202.5, 247.5, 292.5, 337.5];

  for (let idx = 0; idx < rawItems.length; idx++) {
    const item = rawItems[idx];
    const refStr = typeof item.ref === 'string' ? item.ref.trim() : '';
    const pinStr = item.pin !== undefined ? String(item.pin).trim() : undefined;
    const hintNet = typeof item.net === 'string' && item.net.trim() ? item.net.trim() : defaultNet;
    const pad = refStr ? resolvePinByRef(allPads, refStr, pinStr, hintNet) : undefined;
    const net = hintNet || pad?.net || '';

    const rawX = Number(item.x_mm ?? item.xMm);
    const rawY = Number(item.y_mm ?? item.yMm);
    const hasCoords = Number.isFinite(rawX) && Number.isFinite(rawY);
    const targetDesc = refStr
      ? `${refStr}${pinStr ? `.${pinStr}` : ''}${hasCoords ? `@(${r4(rawX)},${r4(rawY)})` : ''}`
      : hasCoords
        ? `(${r4(rawX)},${r4(rawY)})`
        : `#${idx + 1}`;

    if (refStr && !pad) {
      skippedVias.push({ net: net || '(unknown)', target: targetDesc, reason: `未在实板找到目标焊盘 ${refStr}${pinStr ? `.${pinStr}` : ''}` });
      continue;
    }
    if (!net) {
      skippedVias.push({ net: '(empty)', target: targetDesc, reason: '缺少网络名 net（且无法从焊盘推断）' });
      continue;
    }
    if (!hasCoords && !pad) {
      skippedVias.push({ net, target: targetDesc, reason: '缺少坐标 (x_mm, y_mm) 或锚定焊盘 ref/pin' });
      continue;
    }

    const rule = resolveNetRoutingRule(net, { constraints });
    const reqHole = Number(item.hole_mm ?? item.holeMm ?? params.hole_mm ?? params.holeMm);
    const reqDiam = Number(item.diameter_mm ?? item.diameterMm ?? params.diameter_mm ?? params.diameterMm);
    const holeMm = Number.isFinite(reqHole) && reqHole > 0 ? r4(reqHole) : rule.viaHoleMm;
    const diameterMm =
      Number.isFinite(reqDiam) && reqDiam > 0
        ? r4(reqDiam)
        : r4(Math.max(rule.viaDiameterMm, holeMm + 0.15));
    if (diameterMm < holeMm + 0.1 - 1e-6) {
      throw new Error(
        `via.add 规格非法 (${targetDesc})：外径 ${diameterMm} mm 必须至少比钻孔内径 ${holeMm} mm 大 0.10 mm（单边焊环 ≥ 0.05 mm）`,
      );
    }
    const radiusNm = Math.round(mmToNm(diameterMm) / 2);
    const holeRadiusNm = Math.round(mmToNm(holeMm) / 2);
    const foreignCtx = getForeignCtx(net);

    const bridgeFromPad =
      typeof item.bridge_from_pad === 'boolean'
        ? item.bridge_from_pad
        : typeof params.bridge_from_pad === 'boolean'
          ? params.bridge_from_pad
          : Boolean(pad);
    const reqBridgeLayer = Number(item.bridge_layer ?? params.bridge_layer);
    const bridgeLayer =
      reqBridgeLayer === 1 || reqBridgeLayer === 2 || (reqBridgeLayer >= 15 && reqBridgeLayer <= 44)
        ? reqBridgeLayer
        : pad && (pad.layer === 1 || pad.layer === 2)
          ? pad.layer
          : 1;
    const reqBridgeW = Number(item.bridge_width_mm ?? params.bridge_width_mm);
    const bridgeWidthMm =
      Number.isFinite(reqBridgeW) && reqBridgeW >= 0.1
        ? r4(Math.min(1.5, reqBridgeW))
        : /^(?:[adp]?gnd|vss)$/i.test(net)
          ? 0.25
          : r4(Math.min(0.4, Math.max(0.15, rule.widthMm)));
    const bridgeWidthNm = mmToNm(bridgeWidthMm);
    const preferOpenLayer = bridgeLayer === 1 ? 2 : bridgeLayer === 2 ? 1 : undefined;

    const anchorPt: PointNm = hasCoords
      ? { xNm: mmToNm(rawX), yNm: mmToNm(rawY) }
      : { xNm: pad!.center.xNm, yNm: pad!.center.yNm };

    const tryCandidate = (candPt: PointNm) => {
      const ev = evaluateViaCandidate({
        scene,
        candPt,
        net,
        radiusNm,
        holeRadiusNm,
        minPadClearanceNm,
        clearanceNm,
        allowViaInPad,
        foreignCtx,
        allPads,
        allPartHoles,
        drillKeepouts,
        existingVias,
        newlyPlacedVias,
        preferOpenLayer,
      });
      if (!ev.ok) return { ok: false as const, reason: ev.reason ?? '碰撞' };

      let bridgePts: PointNm[] | null = null;
      if (bridgeFromPad && pad) {
        if (!samePt(pad.center, candPt)) {
          bridgePts = buildOctilinearReconnect(pad.center, candPt, foreignCtx, bridgeLayer, bridgeWidthNm, clearanceNm);
          if (!bridgePts) {
            return { ok: false as const, reason: `焊盘 ${pad.ref}.${pad.pin} 到过孔无无碰撞 0/45/90° 短桥路径` };
          }
        }
      }
      return { ok: true as const, ev, bridgePts };
    };

    let chosen: { pt: PointNm; padGapNm: number; shiftNm: number; bridgePts: PointNm[] | null } | null = null;
    let firstRejectReason = '';

    // 1. Try exact requested coordinates first when explicitly provided
    if (hasCoords) {
      const exactRes = tryCandidate(anchorPt);
      if (exactRes.ok) {
        chosen = { pt: anchorPt, padGapNm: exactRes.ev.minPadGapNm, shiftNm: 0, bridgePts: exactRes.bridgePts };
      } else {
        firstRejectReason = exactRes.reason;
      }
    }

    // 2. Concentric search when nudging from explicit point or searching around anchor pad
    const itemAutoNudge = item.auto_nudge_mm !== undefined ? Number(item.auto_nudge_mm) : undefined;
    const searchMaxMm =
      itemAutoNudge !== undefined && Number.isFinite(itemAutoNudge)
        ? Math.max(0, Math.min(3.5, itemAutoNudge))
        : hasCoords
          ? defaultAutoNudgeMm
          : Math.max(2.0, defaultAutoNudgeMm);
    const searchMaxNm = mmToNm(searchMaxMm);

    if (!chosen && searchMaxNm > 0) {
      const startDistNm = hasCoords ? 150_000 : Math.max(400_000, radiusNm + minPadClearanceNm + 200_000);
      let bestScore = Infinity;
      for (let distNm = startDistNm; distNm <= searchMaxNm; distNm += 150_000) {
        for (const deg of anglesDeg) {
          const rad = (deg * Math.PI) / 180;
          const candPt: PointNm = {
            xNm: Math.round((anchorPt.xNm + Math.cos(rad) * distNm) / 25_400) * 25_400,
            yNm: Math.round((anchorPt.yNm + Math.sin(rad) * distNm) / 25_400) * 25_400,
          };
          const res = tryCandidate(candPt);
          if (!res.ok) continue;
          const actualDist = Math.hypot(candPt.xNm - anchorPt.xNm, candPt.yNm - anchorPt.yNm);
          const cardinalBonus = deg % 90 === 0 ? 0 : deg % 45 === 0 ? 40_000 : 90_000;
          const bendPenalty = res.bridgePts ? Math.max(0, res.bridgePts.length - 2) * 120_000 : 0;
          const openBonus = Math.min(res.ev.oppositeHeadroomNm, 1_500_000) * 0.15;
          const score = actualDist + cardinalBonus + bendPenalty - openBonus;
          if (score < bestScore) {
            bestScore = score;
            chosen = { pt: candPt, padGapNm: res.ev.minPadGapNm, shiftNm: actualDist, bridgePts: res.bridgePts };
          }
        }
        if (chosen) break;
      }
    }

    if (!chosen) {
      skippedVias.push({
        net,
        target: targetDesc,
        reason: firstRejectReason
          ? `${firstRejectReason}，且在 ${searchMaxMm} mm 避让半径内未找到合规过孔位`
          : `在 ${searchMaxMm} mm 半径内未找到同时满足焊盘/异网净距与短桥连通的合规过孔位`,
      });
      continue;
    }

    addVias.push({
      net,
      xMm: nmToMm(chosen.pt.xNm),
      yMm: nmToMm(chosen.pt.yNm),
      holeMm,
      diameterMm,
    });
    newlyPlacedVias.push({ center: chosen.pt, radiusNm, net });
    if (chosen.bridgePts && chosen.bridgePts.length >= 2) {
      addTracks.push({
        net,
        layer: bridgeLayer,
        widthMm: bridgeWidthMm,
        pointsMm: chosen.bridgePts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
      });
    }
    placedVias.push({
      net,
      pos_mm: [nmToMm(chosen.pt.xNm), nmToMm(chosen.pt.yNm)],
      hole_mm: holeMm,
      diameter_mm: diameterMm,
      shifted_mm: r4(chosen.shiftNm / 1e6),
      pad_gap_mm: Number.isFinite(chosen.padGapNm) ? r4(chosen.padGapNm / 1e6) : 99,
      ...(pad && chosen.bridgePts ? { bridged_from: `${pad.ref}.${pad.pin}`, bridge_layer: bridgeLayer, bridge_width_mm: bridgeWidthMm } : {}),
    });
  }

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const rebuildCopper =
    params.rebuild_copper === false ? false : params.rebuild_copper === true || (sceneHasPours && addVias.length > 0);

  return {
    patch: {
      label: `add-${addVias.length}-vias`,
      source: 'library_tool',
      ...(addVias.length ? { addVias } : {}),
      ...(addTracks.length ? { addTracks } : {}),
      ...(rebuildCopper ? { rebuildCopper: true } : {}),
    },
    placedVias,
    skippedVias,
  };
}

// ---------------------------------------------------------------------------
// 6. `via.stitch_gnd` — Post-pour GND island auto-stitching vias + short bridges + copper rebuild
// ---------------------------------------------------------------------------

export interface StitchRatlineHint {
  net?: string;
  startId?: string;
  endId?: string;
  start?: { x: number; y: number };
  end?: { x: number; y: number };
}

export interface StitchedPadReport {
  pad: string;
  via_pos_mm: [number, number];
  reused_via: boolean;
  bridge_layer: number;
  bridge_width_mm: number;
  bridge_len_mm: number;
}

export interface StitchGndViasResult {
  patch: PcbPatch;
  net: string;
  targetPadCount: number;
  viasPlaced: number;
  bridgesAdded: number;
  stitchedPads: StitchedPadReport[];
  skippedPads: Array<{ pad: string; reason: string }>;
}

const MIL_TO_NM = 25_400;

export function buildStitchGndViasPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  constraints?: PcbConstraints | null,
  liveRatlines?: ReadonlyArray<StitchRatlineHint>,
): StitchGndViasResult {
  const net = typeof params.net === 'string' && params.net.trim() ? params.net.trim() : 'GND';
  const netUpper = net.toUpperCase();
  const minPadClearanceMm = Math.max(0.05, Math.min(0.6, Number(params.min_pad_clearance_mm ?? 0.15) || 0.15));
  const minPadClearanceNm = mmToNm(minPadClearanceMm);
  const clearanceMm = Math.max(0.09, Math.min(0.5, Number(params.clearance_mm ?? 0.15) || 0.15));
  const clearanceNm = mmToNm(clearanceMm);
  const maxOffsetMm = Math.max(0.6, Math.min(5.0, Number(params.max_offset_mm ?? 2.5) || 2.5));
  const maxOffsetNm = mmToNm(maxOffsetMm);
  const shareViaRadiusMm = Math.max(0.5, Math.min(3.5, Number(params.share_via_radius_mm ?? 1.8) || 1.8));
  const shareViaRadiusNm = mmToNm(shareViaRadiusMm);
  const maxVias = Math.max(1, Math.min(64, Math.floor(Number(params.max_vias ?? 24) || 24)));
  const bridgeWidthMm = r4(Math.max(0.15, Math.min(0.6, Number(params.bridge_width_mm ?? 0.25) || 0.25)));
  const bridgeWidthNm = mmToNm(bridgeWidthMm);

  const rule = resolveNetRoutingRule(net, { constraints });
  const reqHole = Number(params.hole_mm ?? params.holeMm);
  const reqDiam = Number(params.diameter_mm ?? params.diameterMm);
  const holeMm = Number.isFinite(reqHole) && reqHole > 0 ? r4(reqHole) : rule.viaHoleMm;
  const diameterMm =
    Number.isFinite(reqDiam) && reqDiam > 0
      ? r4(reqDiam)
      : r4(Math.max(rule.viaDiameterMm, holeMm + 0.15));
  if (diameterMm < holeMm + 0.1 - 1e-6) {
    throw new Error(
      `via.stitch_gnd 规格非法：外径 ${diameterMm} mm 必须至少比钻孔内径 ${holeMm} mm 大 0.10 mm（单边焊环 ≥ 0.05 mm）`,
    );
  }
  const radiusNm = Math.round(mmToNm(diameterMm) / 2);
  const holeRadiusNm = Math.round(mmToNm(holeMm) / 2);

  const allPads = collectAllScenePads(scene);
  const netPads = allPads.filter((p) => p.net.toUpperCase() === netUpper);
  const existingVias = collectAllSceneVias(scene);
  const sameNetVias = existingVias.filter((v) => v.net.toUpperCase() === netUpper);
  const allPartHoles = collectAllPartHoles(scene);
  const drillKeepouts = collectAllDrillKeepouts(scene);
  const foreignCtx = buildForeignContext(scene, net);

  // Build quick lookup from pad ID (and component+pad composite ID) to PadEntry
  const padById = new Map<string, PadEntry>();
  for (const part of scene.parts) {
    for (const p of netPads) {
      if (p.ref === part.ref) {
        padById.set(p.id, p);
        padById.set(`${part.id}${p.id}`, p);
      }
    }
  }

  const findNearestNetPad = (ptNm: PointNm, maxDistNm = 600_000): PadEntry | undefined => {
    let best: PadEntry | undefined;
    let bestD = maxDistNm;
    for (const p of netPads) {
      const d = Math.hypot(p.center.xNm - ptNm.xNm, p.center.yNm - ptNm.yNm);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return best;
  };

  // Resolve target pads from explicit params.pads / params.refs OR live ratlines
  const targetPads: PadEntry[] = [];
  const targetPadKeys = new Set<string>();
  const addTargetPad = (p: PadEntry | undefined) => {
    if (!p) return;
    const key = `${p.ref.toUpperCase()}.${p.pin.toUpperCase()}`;
    if (targetPadKeys.has(key)) return;
    targetPadKeys.add(key);
    targetPads.push(p);
  };

  const hasExplicitPads = Array.isArray(params.pads) && params.pads.length > 0;
  const hasExplicitRefs = Array.isArray(params.refs) && params.refs.length > 0;

  if (hasExplicitPads) {
    for (const raw of params.pads as unknown[]) {
      if (typeof raw === 'string' && raw.includes('.')) {
        const [r, pin] = raw.split('.', 2);
        addTargetPad(resolvePinByRef(netPads, r, pin, net));
      } else if (raw && typeof raw === 'object') {
        const o = raw as Record<string, unknown>;
        if (typeof o.ref === 'string') {
          addTargetPad(resolvePinByRef(netPads, o.ref, o.pin !== undefined ? String(o.pin) : undefined, net));
        }
      }
    }
  }
  if (hasExplicitRefs) {
    for (const rawRef of params.refs as unknown[]) {
      const refUp = String(rawRef ?? '').trim().toUpperCase();
      if (!refUp) continue;
      for (const p of netPads) {
        if (p.ref.trim().toUpperCase() === refUp) addTargetPad(p);
      }
    }
  }

  if (!hasExplicitPads && !hasExplicitRefs) {
    const ratList: ReadonlyArray<StitchRatlineHint> = Array.isArray(params.ratlines)
      ? (params.ratlines as StitchRatlineHint[])
      : (liveRatlines ?? []);
    const matchingRats = ratList.filter((r) => String(r?.net ?? '').trim().toUpperCase() === netUpper);

    // Check which pads already have vertical layer continuity (PTH or existing same-net via within 1.1 mm)
    const hasVerticalAnchor = (p: PadEntry): boolean => {
      if (p.isPth) return true;
      return sameNetVias.some((v) => Math.hypot(v.center.xNm - p.center.xNm, v.center.yNm - p.center.yNm) <= 1_100_000);
    };

    for (const rat of matchingRats) {
      const resolveEnd = (idRaw?: string, ptMil?: { x: number; y: number }): PadEntry | undefined => {
        if (idRaw && padById.has(idRaw)) return padById.get(idRaw);
        if (ptMil && Number.isFinite(ptMil.x) && Number.isFinite(ptMil.y)) {
          return findNearestNetPad({ xNm: Math.round(ptMil.x * MIL_TO_NM), yNm: Math.round(ptMil.y * MIL_TO_NM) });
        }
        return undefined;
      };
      const pStart = resolveEnd(rat.startId, rat.start);
      const pEnd = resolveEnd(rat.endId, rat.end);
      const startAnchored = pStart ? hasVerticalAnchor(pStart) : true;
      const endAnchored = pEnd ? hasVerticalAnchor(pEnd) : true;

      if (pStart && !startAnchored) addTargetPad(pStart);
      if (pEnd && !endAnchored) addTargetPad(pEnd);
      // If both endpoints looked anchored (e.g. PTH pad on an isolated pour island), include the first SMD or both
      if (startAnchored && endAnchored) {
        if (pStart && !pStart.isPth) addTargetPad(pStart);
        else if (pEnd && !pEnd.isPth) addTargetPad(pEnd);
        else if (pStart) addTargetPad(pStart);
      }
    }
  }

  const addVias: PcbViaAddOp[] = [];
  const addTracks: PcbTrackAddOp[] = [];
  const newlyPlacedVias: PlacedViaRecord[] = [];
  const stitchedPads: StitchedPadReport[] = [];
  const skippedPads: Array<{ pad: string; reason: string }> = [];
  const anglesDeg = [0, 90, 180, 270, 45, 135, 225, 315, 22.5, 67.5, 112.5, 157.5, 202.5, 247.5, 292.5, 337.5];

  const pathLengthMm = (pts: ReadonlyArray<PointNm>): number => {
    let total = 0;
    for (let i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i].xNm - pts[i - 1].xNm, pts[i].yNm - pts[i - 1].yNm);
    }
    return r4(total / 1e6);
  };

  for (const pad of targetPads) {
    const padLabel = `${pad.ref}.${pad.pin}`;
    const bridgeLayer = pad.layer === 2 ? 2 : 1;
    const oppositeLayer = bridgeLayer === 1 ? 2 : 1;

    // 1. First check if an already-placed stitching via in this batch is within shareViaRadiusNm and reachable cleanly
    let reusedVia: { via: PlacedViaRecord; pts: PointNm[]; lenMm: number } | null = null;
    for (const nv of newlyPlacedVias) {
      const d = Math.hypot(nv.center.xNm - pad.center.xNm, nv.center.yNm - pad.center.yNm);
      if (d > shareViaRadiusNm) continue;
      const pts = buildOctilinearReconnect(pad.center, nv.center, foreignCtx, bridgeLayer, bridgeWidthNm, clearanceNm);
      if (!pts) continue;
      const lenMm = pathLengthMm(pts);
      if (!reusedVia || lenMm < reusedVia.lenMm) {
        reusedVia = { via: nv, pts, lenMm };
      }
    }
    if (reusedVia) {
      addTracks.push({
        net,
        layer: bridgeLayer,
        widthMm: bridgeWidthMm,
        pointsMm: reusedVia.pts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
      });
      stitchedPads.push({
        pad: padLabel,
        via_pos_mm: [nmToMm(reusedVia.via.center.xNm), nmToMm(reusedVia.via.center.yNm)],
        reused_via: true,
        bridge_layer: bridgeLayer,
        bridge_width_mm: bridgeWidthMm,
        bridge_len_mm: reusedVia.lenMm,
      });
      continue;
    }

    if (addVias.length >= maxVias) {
      skippedPads.push({ pad: padLabel, reason: `已达到单次最大过孔数上限 max_vias=${maxVias}` });
      continue;
    }

    // 2. Search concentric rings around pad for closest legal via site biased toward open opposite-layer copper plane
    const padHalfSpan = Math.max(
      (pad.bounds.maxXNm - pad.bounds.minXNm) / 2,
      (pad.bounds.maxYNm - pad.bounds.minYNm) / 2,
    );
    const startDistNm = Math.max(450_000, Math.round(padHalfSpan + radiusNm + minPadClearanceNm + 50_000));

    let bestPick: { pt: PointNm; pts: PointNm[]; score: number; lenMm: number } | null = null;
    for (let distNm = startDistNm; distNm <= maxOffsetNm; distNm += 150_000) {
      for (const deg of anglesDeg) {
        const rad = (deg * Math.PI) / 180;
        const candPt: PointNm = {
          xNm: Math.round((pad.center.xNm + Math.cos(rad) * distNm) / 25_400) * 25_400,
          yNm: Math.round((pad.center.yNm + Math.sin(rad) * distNm) / 25_400) * 25_400,
        };
        const ev = evaluateViaCandidate({
          scene,
          candPt,
          net,
          radiusNm,
          holeRadiusNm,
          minPadClearanceNm,
          clearanceNm,
          allowViaInPad: false,
          foreignCtx,
          allPads,
          allPartHoles,
          drillKeepouts,
          existingVias,
          newlyPlacedVias,
          preferOpenLayer: oppositeLayer,
        });
        if (!ev.ok) continue;

        const pts = buildOctilinearReconnect(pad.center, candPt, foreignCtx, bridgeLayer, bridgeWidthNm, clearanceNm);
        if (!pts) continue;

        const actualDist = Math.hypot(candPt.xNm - pad.center.xNm, candPt.yNm - pad.center.yNm);
        const cardinalBonus = deg % 90 === 0 ? 0 : deg % 45 === 0 ? 40_000 : 100_000;
        const bendPenalty = Math.max(0, pts.length - 2) * 140_000;
        // Strongly reward landing in wide-open opposite-side plane so copper pour floods cleanly into the via!
        const openBonus = Math.min(ev.oppositeHeadroomNm, 2_000_000) * 0.25;
        const score = actualDist + cardinalBonus + bendPenalty - openBonus;
        if (!bestPick || score < bestPick.score) {
          bestPick = { pt: candPt, pts, score, lenMm: pathLengthMm(pts) };
        }
      }
      if (bestPick) break;
    }

    if (!bestPick) {
      skippedPads.push({
        pad: padLabel,
        reason: `在 ${maxOffsetMm} mm 半径内未找到同时满足焊盘/异网净距 ≥ ${clearanceMm} mm 且短桥无碰撞的缝合过孔位`,
      });
      continue;
    }

    addVias.push({
      net,
      xMm: nmToMm(bestPick.pt.xNm),
      yMm: nmToMm(bestPick.pt.yNm),
      holeMm,
      diameterMm,
    });
    newlyPlacedVias.push({ center: bestPick.pt, radiusNm, net });
    addTracks.push({
      net,
      layer: bridgeLayer,
      widthMm: bridgeWidthMm,
      pointsMm: bestPick.pts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
    });
    stitchedPads.push({
      pad: padLabel,
      via_pos_mm: [nmToMm(bestPick.pt.xNm), nmToMm(bestPick.pt.yNm)],
      reused_via: false,
      bridge_layer: bridgeLayer,
      bridge_width_mm: bridgeWidthMm,
      bridge_len_mm: bestPick.lenMm,
    });
  }

  const rebuildCopper = params.rebuild_copper === false ? false : addVias.length > 0 || addTracks.length > 0;
  return {
    patch: {
      label: `stitch-${net}-${addVias.length}-vias`,
      source: 'library_tool',
      ...(addVias.length ? { addVias } : {}),
      ...(addTracks.length ? { addTracks } : {}),
      ...(rebuildCopper ? { rebuildCopper: true } : {}),
    },
    net,
    targetPadCount: targetPads.length,
    viasPlaced: addVias.length,
    bridgesAdded: addTracks.length,
    stitchedPads,
    skippedPads,
  };
}
