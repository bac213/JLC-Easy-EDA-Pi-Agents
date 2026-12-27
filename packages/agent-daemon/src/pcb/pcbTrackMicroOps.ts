/**
 * Precision DFM & post-route micro-surgery tools for the PCB Script Tool Library:
 * - `route.gloss_tracks`: collision-verified 90° -> 45° chamfering, micro-jog/stub collapse
 *   (including `45° -> micro-vertical -> 90°`), collinear merging, and dangling-stub pruning.
 * - `route.ripup_nets`: atomic net/glob/region copper rip-up back to ratlines (undoable, lock-safe).
 * - `via.nudge_off_pad`: push pad-grazing / Via-in-Pad vias safely clear of SMD/PTH pads and
 *   atomically reconnect all incident traces to the new via center (via-first v4.1 connectivity).
 *
 * Every tool emits a standard `PcbPatch` validated by `validatePcbPatchOffline` and applied atomically.
 */
import type { PcbConstraints } from '@eda-pi/protocol';
import { pointInOrOnPolygonNm } from './boardGeometry.js';
import { resolveNetRoutingRule } from './localStageService.js';
import type { BoundsNm } from './padBounds.js';
import type { PcbPatch, PcbTrackAddOp, PcbViaAddOp } from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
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
}

function buildForeignContext(
  scene: Scene,
  net: string,
  ignoreViaIds: ReadonlySet<string> = new Set(),
  ignoreTrackIds: ReadonlySet<string> = new Set(),
): ForeignGeometryContext {
  const netUpper = net.trim().toUpperCase();
  const foreignPads: ForeignGeometryContext['foreignPads'] = [];
  for (const part of scene.parts) {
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
  return { scene, foreignPads, foreignObstacles, foreignTracks };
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

export interface GlossTracksResult {
  patch: PcbPatch;
  glossedChains: number;
  chamferedCorners: number;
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
  const chamferMm = Math.max(0.15, Math.min(1.0, Number(params.chamfer_mm ?? 0.4) || 0.4));
  const chamferNm = mmToNm(chamferMm);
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

    // 4. Gloss each chain with strict foreign collision verification
    for (const chain of chains) {
      if (regionNm && !chain.pts.some((p) => pointInBox(p, regionNm))) continue;
      let pts = chain.pts.slice();
      let changed = false;
      const widthNm = chain.widthNm;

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

      // Pass B: Convert interior 90° sharp orthogonal corners into crisp 45° chamfers
      let j = 0;
      while (j + 2 < pts.length) {
        const a = pts[j];
        const corner = pts[j + 1];
        const b = pts[j + 2];
        if (isRightAngleOrtho(a, corner, b)) {
          const len1 = Math.hypot(corner.xNm - a.xNm, corner.yNm - a.yNm);
          const len2 = Math.hypot(b.xNm - corner.xNm, b.yNm - corner.yNm);
          const maxCut = Math.min(chamferNm, len1 * 0.45, len2 * 0.45);
          const trialCuts = [maxCut, maxCut * 0.65, 180_000].filter((c) => c >= 120_000 && c <= maxCut + 1);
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
      }

      if (changed && pts.length >= 2) {
        for (const ei of chain.edgeIndices) {
          deleteTrackIds.push(active[ei].id);
        }
        addTracks.push({
          net,
          layer,
          widthMm: nmToMm(widthNm),
          pointsMm: pts.map((p) => [nmToMm(p.xNm), nmToMm(p.yNm)]),
        });
        glossedChains++;
        affectedNetSet.add(net);
      }
    }
  }

  return {
    patch: {
      label: `gloss-${glossedChains}-chains-${chamferedCorners}m-${collapsedJogs}j`,
      source: 'library_tool',
      ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
      ...(addTracks.length ? { addTracks } : {}),
    },
    glossedChains,
    chamferedCorners,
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

  // Collect ALL physical pads (both same-net and foreign — Via-in-Pad ban applies to ALL SMD/PTH pads!)
  const allPads: Array<{ label: string; bounds: BoundsNm }> = [];
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      allPads.push({ label: `${part.ref}.${pin.number}`, bounds: pin.bounds });
    }
  }

  const measureWorstPadGap = (center: PointNm, viaRadiusNm: number): { gapNm: number; padLabel: string } => {
    let worstGap = Infinity;
    let worstLabel = '';
    for (const pad of allPads) {
      const distToBox = pointToBoxDistNm(center, pad.bounds);
      const gap = distToBox - viaRadiusNm;
      if (gap < worstGap) {
        worstGap = gap;
        worstLabel = pad.label;
      }
    }
    return { gapNm: worstGap, padLabel: worstLabel };
  };

  const allVias = (scene.obstacles ?? []).filter((o) => o.type === 'Via' && Boolean(o.id));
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
    const worst = measureWorstPadGap(center, radiusNm);
    if (worst.gapNm >= minPadClearanceNm - 1_000) continue;

    // Resolve via hole/diameter honoring constraints & existing outer copper diameter
    const rule = resolveNetRoutingRule(v.net, { constraints });
    const diamMm = r4(diamNm / 1e6);
    const holeMm = r4(Math.min(rule.viaHoleMm, Math.max(0.15, diamMm - 0.12)));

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

        const padCheck = measureWorstPadGap(candPt, radiusNm);
        if (padCheck.gapNm < minPadClearanceNm) continue;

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
