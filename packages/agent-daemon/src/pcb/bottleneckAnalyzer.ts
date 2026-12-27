/**
 * Exact Multi-Layer Widest-Path Bottleneck & Blocker Analyzer (`bottleneckAnalyzer.ts`).
 *
 * Pure host-side 2D multi-layer grid widest-path solver (modified Dijkstra with binary max-heap
 * maximizing the minimum bottleneck clearance along any path between disconnected copper clusters
 * of a net across Top/Bottom + active inner routing layers).
 *
 * Used by:
 * - `analyze.bottleneck` tool for fast (<80 ms) quantitative routability diagnosis;
 * - `route.rust_3d` failure diagnostics to pinpoint the EXACT chokepoint `(xMm, yMm, layer)`
 *   and Top-6 closest foreign blocking objects (`pad`, `track`, `via`, `hole`, `obstacle`, `board_edge`).
 */
import { isAxisAlignedRectPolygon } from './boardGeometry.js';
import type { PointNm } from './peripheralTypes.js';
import {
  isSupportedCopperLayerId,
  resolveDefaultRoutingLayers,
  type Scene,
} from './scene.js';

export interface BottleneckAnalysisOptions {
  net: string;
  requiredClearanceMm?: number;
  minDrcClearanceMm?: number;
  trackWidthMm?: number;
  viaDiameterMm?: number;
  gridStepMm?: number;
  /** Optional explicit routing layers override (defaults to `resolveDefaultRoutingLayers(scene)`). */
  layers?: ReadonlyArray<number>;
  /** Optional board edge clearance hint in mm (default 0.25 mm). */
  edgeClearanceMm?: number;
}

export interface BottleneckBlocker {
  kind: 'pad' | 'track' | 'via' | 'hole' | 'obstacle' | 'board_edge';
  label: string;
  ref?: string;
  pin?: string;
  net?: string;
  layer: number;
  xMm: number;
  yMm: number;
  clearanceMm: number;
  location: 'chokepoint' | 'source_pad';
}

export interface BottleneckPoint {
  xMm: number;
  yMm: number;
  layer: number;
  clearanceMm: number;
}

export interface BottleneckClusterInfo {
  clusterId: number;
  padCount: number;
  pads: Array<{ ref: string; pin: string; xMm: number; yMm: number; layer: number }>;
  centroidMm: { xMm: number; yMm: number };
}

export type BottleneckStatus =
  | 'already_connected'
  | 'passable'
  | 'neckdown_possible'
  | 'hard_blocked'
  | 'insufficient_terminals';

export interface BottleneckAnalysisResult {
  ok: boolean;
  net: string;
  status: BottleneckStatus;
  widestClearanceMm: number;
  requiredClearanceMm: number;
  minDrcClearanceMm: number;
  trackWidthMm: number;
  viaDiameterMm: number;
  gridStepMm: number;
  layersAnalyzed: number[];
  clusterCount: number;
  sourceCluster?: BottleneckClusterInfo;
  targetCluster?: BottleneckClusterInfo;
  bottleneck: BottleneckPoint | null;
  usesVia: boolean;
  chokepointBlockers: BottleneckBlocker[];
  sourcePadBlockers: BottleneckBlocker[];
  blockers: BottleneckBlocker[];
  recommendation: string;
  durationMs: number;
}

interface BoxMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface NetTerminalPad {
  ref: string;
  pin: string;
  xMm: number;
  yMm: number;
  rawLayer: number;
  /** Layer indices into `activeLayers` touched by this pad. */
  layerIndices: number[];
  boundsMm: BoxMm;
}

interface NetCopperItem {
  kind: 'pad' | 'track' | 'via' | 'copper';
  padIndex?: number;
  layerIndices: number[];
  boundsMm: BoxMm;
  seg?: { ax: number; ay: number; bx: number; by: number; halfW: number };
  center?: { x: number; y: number };
}

interface ForeignObstacle {
  kind: 'pad' | 'track' | 'via' | 'hole' | 'obstacle';
  label: string;
  ref?: string;
  pin?: string;
  net?: string;
  /** `0` means all copper layers (THT pad, via, NPTH/slot/cutout, all-layer keepout). */
  layer: number;
  /** Layer indices into `activeLayers` blocked by this obstacle. */
  layerIndices: number[];
  shape: 'rect' | 'circle' | 'segment';
  aabb: BoxMm;
  cx: number;
  cy: number;
  radius?: number;
  ax?: number;
  ay?: number;
  bx?: number;
  by?: number;
  halfW?: number;
  isForeignPad: boolean;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;

const IMPASSABLE = -999;
const MAX_CELLS_PER_LAYER = 25_000;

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

function signedDistPointToRectMm(px: number, py: number, b: BoxMm): number {
  const dx = px < b.minX ? b.minX - px : px > b.maxX ? px - b.maxX : 0;
  const dy = py < b.minY ? b.minY - py : py > b.maxY ? py - b.maxY : 0;
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  return -Math.min(px - b.minX, b.maxX - px, py - b.minY, b.maxY - py);
}

function signedDistPointToObstacleMm(px: number, py: number, obs: ForeignObstacle): number {
  if (obs.shape === 'rect') {
    return signedDistPointToRectMm(px, py, obs.aabb);
  }
  if (obs.shape === 'circle') {
    return Math.hypot(px - obs.cx, py - obs.cy) - (obs.radius ?? 0);
  }
  return distPointToSegMm(px, py, obs.ax!, obs.ay!, obs.bx!, obs.by!) - (obs.halfW ?? 0);
}

function distBoxToBoxMm(a: BoxMm, b: BoxMm): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  const ovX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const ovY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  return -Math.min(ovX, ovY);
}

function distSegToBoxMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: BoxMm,
): number {
  // Fast check: endpoint inside box
  if (
    (ax >= box.minX && ax <= box.maxX && ay >= box.minY && ay <= box.maxY) ||
    (bx >= box.minX && bx <= box.maxX && by >= box.minY && by <= box.maxY)
  ) {
    return 0;
  }
  // Liang-Barsky segment-box intersection
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
    return true;
  };
  if (
    clip(-dx, ax - box.minX) &&
    clip(dx, box.maxX - ax) &&
    clip(-dy, ay - box.minY) &&
    clip(dy, box.maxY - ay) &&
    t0 <= t1
  ) {
    return 0;
  }
  // Otherwise min distance between endpoints->box and box corners->segment
  let best = Math.min(
    Math.max(0, signedDistPointToRectMm(ax, ay, box)),
    Math.max(0, signedDistPointToRectMm(bx, by, box)),
    distPointToSegMm(box.minX, box.minY, ax, ay, bx, by),
    distPointToSegMm(box.maxX, box.minY, ax, ay, bx, by),
    distPointToSegMm(box.maxX, box.maxY, ax, ay, bx, by),
    distPointToSegMm(box.minX, box.maxY, ax, ay, bx, by),
  );
  if (!Number.isFinite(best)) best = 0;
  return best;
}

function distSegToSegMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const cross = (ux: number, uy: number, vx: number, vy: number) => ux * vy - uy * vx;
  const d1 = cross(dx - cx, dy - cy, ax - cx, ay - cy);
  const d2 = cross(dx - cx, dy - cy, bx - cx, by - cy);
  const d3 = cross(bx - ax, by - ay, cx - ax, cy - ay);
  const d4 = cross(bx - ax, by - ay, dx - ax, dy - ay);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return 0;
  }
  return Math.min(
    distPointToSegMm(ax, ay, cx, cy, dx, dy),
    distPointToSegMm(bx, by, cx, cy, dx, dy),
    distPointToSegMm(cx, cy, ax, ay, bx, by),
    distPointToSegMm(dx, dy, ax, ay, bx, by),
  );
}

function distBoxToObstacleMm(box: BoxMm, obs: ForeignObstacle): number {
  if (obs.shape === 'rect') {
    return distBoxToBoxMm(box, obs.aabb);
  }
  if (obs.shape === 'circle') {
    return signedDistPointToRectMm(obs.cx, obs.cy, box) - (obs.radius ?? 0);
  }
  return distSegToBoxMm(obs.ax!, obs.ay!, obs.bx!, obs.by!, box) - (obs.halfW ?? 0);
}

function pointInPolygonFloat(px: number, py: number, poly: ReadonlyArray<[number, number]>): boolean {
  const n = poly.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersects = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function distPointToPolygonBoundaryMm(
  px: number,
  py: number,
  poly: ReadonlyArray<[number, number]>,
): number {
  let best = Infinity;
  const n = poly.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const d = distPointToSegMm(px, py, poly[j][0], poly[j][1], poly[i][0], poly[i][1]);
    if (d < best) best = d;
  }
  return best;
}

function boxesTouchOrOverlap(a: BoxMm, b: BoxMm, tol: number): boolean {
  return !(
    a.maxX + tol < b.minX ||
    b.maxX + tol < a.minX ||
    a.maxY + tol < b.minY ||
    b.maxY + tol < a.minY
  );
}

function copperItemsConnected(a: NetCopperItem, b: NetCopperItem, tolMm = 0.03): boolean {
  let sharedLayer = false;
  for (let i = 0; i < a.layerIndices.length && !sharedLayer; i++) {
    if (b.layerIndices.includes(a.layerIndices[i])) sharedLayer = true;
  }
  if (!sharedLayer) return false;
  if (!boxesTouchOrOverlap(a.boundsMm, b.boundsMm, tolMm)) return false;

  if (a.seg && b.seg) {
    return (
      distSegToSegMm(
        a.seg.ax,
        a.seg.ay,
        a.seg.bx,
        a.seg.by,
        b.seg.ax,
        b.seg.ay,
        b.seg.bx,
        b.seg.by,
      ) <=
      a.seg.halfW + b.seg.halfW + tolMm
    );
  }
  if (a.seg) {
    return distSegToBoxMm(a.seg.ax, a.seg.ay, a.seg.bx, a.seg.by, b.boundsMm) <= a.seg.halfW + tolMm;
  }
  if (b.seg) {
    return distSegToBoxMm(b.seg.ax, b.seg.ay, b.seg.bx, b.seg.by, a.boundsMm) <= b.seg.halfW + tolMm;
  }
  return distBoxToBoxMm(a.boundsMm, b.boundsMm) <= tolMm;
}

class WidestPathMaxHeap {
  private nodes: Int32Array;
  private clrs: Float32Array;
  private dists: Float32Array;
  public size = 0;

  constructor(initialCapacity = 1024) {
    this.nodes = new Int32Array(initialCapacity);
    this.clrs = new Float32Array(initialCapacity);
    this.dists = new Float32Array(initialCapacity);
  }

  private ensureCapacity(need: number) {
    if (need <= this.nodes.length) return;
    const nextCap = Math.max(need, this.nodes.length * 2);
    const nn = new Int32Array(nextCap);
    nn.set(this.nodes);
    this.nodes = nn;
    const nc = new Float32Array(nextCap);
    nc.set(this.clrs);
    this.clrs = nc;
    const nd = new Float32Array(nextCap);
    nd.set(this.dists);
    this.dists = nd;
  }

  private isBetter(i: number, j: number): boolean {
    const ci = this.clrs[i];
    const cj = this.clrs[j];
    if (Math.abs(ci - cj) > 1e-5) return ci > cj;
    return this.dists[i] < this.dists[j];
  }

  private swap(i: number, j: number) {
    const tn = this.nodes[i];
    this.nodes[i] = this.nodes[j];
    this.nodes[j] = tn;
    const tc = this.clrs[i];
    this.clrs[i] = this.clrs[j];
    this.clrs[j] = tc;
    const td = this.dists[i];
    this.dists[i] = this.dists[j];
    this.dists[j] = td;
  }

  push(node: number, clr: number, dist: number) {
    const idx = this.size++;
    this.ensureCapacity(this.size);
    this.nodes[idx] = node;
    this.clrs[idx] = clr;
    this.dists[idx] = dist;
    let cur = idx;
    while (cur > 0) {
      const parent = (cur - 1) >> 1;
      if (!this.isBetter(cur, parent)) break;
      this.swap(cur, parent);
      cur = parent;
    }
  }

  pop(): { node: number; clr: number; dist: number } {
    const topNode = this.nodes[0];
    const topClr = this.clrs[0];
    const topDist = this.dists[0];
    const last = --this.size;
    if (last > 0) {
      this.nodes[0] = this.nodes[last];
      this.clrs[0] = this.clrs[last];
      this.dists[0] = this.dists[last];
      let cur = 0;
      while (true) {
        const left = (cur << 1) + 1;
        const right = left + 1;
        let best = cur;
        if (left < last && this.isBetter(left, best)) best = left;
        if (right < last && this.isBetter(right, best)) best = right;
        if (best === cur) break;
        this.swap(cur, best);
        cur = best;
      }
    }
    return { node: topNode, clr: topClr, dist: topDist };
  }
}

/**
 * Exact 2D multi-layer widest-path bottleneck and blocker analysis for a target PCB net.
 */
export function analyzeNetBottleneck(
  scene: Scene,
  opts: BottleneckAnalysisOptions,
): BottleneckAnalysisResult {
  const started = Date.now();
  const rawNet = String(opts.net ?? '').trim();
  const requiredClearanceMm = Math.max(0.05, opts.requiredClearanceMm ?? 0.15);
  const minDrcClearanceMm = Math.max(0.05, opts.minDrcClearanceMm ?? 0.1);
  const trackWidthMm = Math.max(0.08, opts.trackWidthMm ?? 0.15);
  const trackHalfW = trackWidthMm * 0.5;
  const viaDiameterMm = Math.max(0.3, opts.viaDiameterMm ?? 0.5);
  const viaRadius = viaDiameterMm * 0.5;
  const requestedStepMm = Math.max(0.05, opts.gridStepMm ?? 0.15);
  const edgeClearanceMm = Math.max(0.1, opts.edgeClearanceMm ?? 0.25);

  // Resolve target net name (exact first, then case-insensitive fallback)
  let targetNet = rawNet;
  if (rawNet) {
    let hasExact = false;
    let ciMatch: string | null = null;
    const upper = rawNet.toUpperCase();
    for (const part of scene.parts) {
      for (const pin of part.pins) {
        if (!pin.net) continue;
        if (pin.net === rawNet) {
          hasExact = true;
          break;
        }
        if (!ciMatch && pin.net.trim().toUpperCase() === upper) {
          ciMatch = pin.net;
        }
      }
      if (hasExact) break;
    }
    if (!hasExact && ciMatch) targetNet = ciMatch;
  }

  // Active routing layers (Top 1, Bottom 2 + active signal inner layers)
  const layerList = resolveDefaultRoutingLayers(scene, { requestedLayers: opts.layers });
  const layerSet = new Set<number>(layerList);
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (pin.net === targetNet && isSupportedCopperLayerId(pin.layer)) {
        layerSet.add(pin.layer);
      }
    }
  }
  const activeLayers = [...layerSet].sort((a, b) => {
    const rank = (x: number) => (x === 1 ? 0 : x === 2 ? 1 : x);
    return rank(a) - rank(b);
  });
  const layerIndexById = new Map<number, number>();
  activeLayers.forEach((lid, idx) => layerIndexById.set(lid, idx));
  const allLayerIndices = activeLayers.map((_, idx) => idx);
  const resolveLayerIndices = (layerId: number): number[] => {
    if (layerId === 0 || layerId === 12 || layerId === 3) return allLayerIndices;
    const idx = layerIndexById.get(layerId);
    return idx !== undefined ? [idx] : [];
  };

  // 1. Gather all pads and existing copper on targetNet
  const netPads: NetTerminalPad[] = [];
  const copperItems: NetCopperItem[] = [];
  const exactTrackIds = new Set<string>();
  for (const tr of scene.tracks ?? []) exactTrackIds.add(tr.id);

  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (pin.net !== targetNet) continue;
      const layerIndices = resolveLayerIndices(pin.layer);
      if (layerIndices.length === 0) continue;
      const boundsMm: BoxMm = {
        minX: pin.bounds.minXNm / 1e6,
        minY: pin.bounds.minYNm / 1e6,
        maxX: pin.bounds.maxXNm / 1e6,
        maxY: pin.bounds.maxYNm / 1e6,
      };
      const padIndex = netPads.length;
      netPads.push({
        ref: part.ref,
        pin: pin.number,
        xMm: pin.xNm / 1e6,
        yMm: pin.yNm / 1e6,
        rawLayer: pin.layer,
        layerIndices,
        boundsMm,
      });
      copperItems.push({
        kind: 'pad',
        padIndex,
        layerIndices,
        boundsMm,
        center: { x: pin.xNm / 1e6, y: pin.yNm / 1e6 },
      });
    }
    // Same-net footprint thermal vias & embedded copper
    for (const hole of part.holes ?? []) {
      if (hole.net !== targetNet) continue;
      if (hole.kind !== 'via' && hole.kind !== 'copper') continue;
      const layerIndices = hole.kind === 'via' ? allLayerIndices : resolveLayerIndices(hole.layer);
      if (layerIndices.length === 0) continue;
      const boundsMm: BoxMm = {
        minX: hole.bounds.minXNm / 1e6,
        minY: hole.bounds.minYNm / 1e6,
        maxX: hole.bounds.maxXNm / 1e6,
        maxY: hole.bounds.maxYNm / 1e6,
      };
      copperItems.push({
        kind: hole.kind === 'via' ? 'via' : 'copper',
        layerIndices,
        boundsMm,
        center: { x: (boundsMm.minX + boundsMm.maxX) * 0.5, y: (boundsMm.minY + boundsMm.maxY) * 0.5 },
      });
    }
  }

  if (netPads.length < 2) {
    return {
      ok: false,
      net: targetNet || rawNet,
      status: 'insufficient_terminals',
      widestClearanceMm: 0,
      requiredClearanceMm,
      minDrcClearanceMm,
      trackWidthMm,
      viaDiameterMm,
      gridStepMm: requestedStepMm,
      layersAnalyzed: activeLayers,
      clusterCount: netPads.length,
      bottleneck: null,
      usesVia: false,
      chokepointBlockers: [],
      sourcePadBlockers: [],
      blockers: [],
      recommendation: `网络 "${targetNet || rawNet}" 仅找到 ${netPads.length} 个焊盘，无需跨焊盘瓶颈分析`,
      durationMs: Date.now() - started,
    };
  }

  for (const tr of scene.tracks ?? []) {
    if (tr.net !== targetNet) continue;
    const layerIndices = resolveLayerIndices(tr.layer);
    if (layerIndices.length === 0) continue;
    const ax = tr.a.xNm / 1e6;
    const ay = tr.a.yNm / 1e6;
    const bx = tr.b.xNm / 1e6;
    const by = tr.b.yNm / 1e6;
    const halfW = (tr.widthNm / 1e6) * 0.5;
    copperItems.push({
      kind: 'track',
      layerIndices,
      boundsMm: {
        minX: Math.min(ax, bx) - halfW,
        minY: Math.min(ay, by) - halfW,
        maxX: Math.max(ax, bx) + halfW,
        maxY: Math.max(ay, by) + halfW,
      },
      seg: { ax, ay, bx, by, halfW },
    });
  }

  for (const o of scene.obstacles ?? []) {
    if (o.net !== targetNet) continue;
    if (o.type === 'Pour' || o.type === 'Poured') continue;
    if (o.type === 'Line' && exactTrackIds.has(o.id)) continue;
    const isVia = o.type === 'Via';
    const layerIndices = isVia ? allLayerIndices : resolveLayerIndices(o.layer);
    if (layerIndices.length === 0) continue;
    const boundsMm: BoxMm = {
      minX: o.bounds.minXNm / 1e6,
      minY: o.bounds.minYNm / 1e6,
      maxX: o.bounds.maxXNm / 1e6,
      maxY: o.bounds.maxYNm / 1e6,
    };
    copperItems.push({
      kind: isVia ? 'via' : 'copper',
      layerIndices,
      boundsMm,
      center: { x: (boundsMm.minX + boundsMm.maxX) * 0.5, y: (boundsMm.minY + boundsMm.maxY) * 0.5 },
    });
  }

  // Group same-net copper items into connected components via Union-Find
  const ufParent = new Int32Array(copperItems.length);
  for (let i = 0; i < copperItems.length; i++) ufParent[i] = i;
  const ufFind = (x: number): number => {
    while (ufParent[x] !== x) {
      ufParent[x] = ufParent[ufParent[x]];
      x = ufParent[x];
    }
    return x;
  };
  const ufUnion = (a: number, b: number) => {
    const ra = ufFind(a);
    const rb = ufFind(b);
    if (ra !== rb) ufParent[rb] = ra;
  };
  for (let i = 0; i < copperItems.length; i++) {
    for (let j = i + 1; j < copperItems.length; j++) {
      if (copperItemsConnected(copperItems[i], copperItems[j])) {
        ufUnion(i, j);
      }
    }
  }

  // Extract only clusters that contain at least one pad
  const clusterMap = new Map<number, { items: NetCopperItem[]; pads: NetTerminalPad[] }>();
  for (let i = 0; i < copperItems.length; i++) {
    const root = ufFind(i);
    const item = copperItems[i];
    let entry = clusterMap.get(root);
    if (!entry) {
      entry = { items: [], pads: [] };
      clusterMap.set(root, entry);
    }
    entry.items.push(item);
    if (item.padIndex !== undefined) {
      entry.pads.push(netPads[item.padIndex]);
    }
  }
  const padClusters = [...clusterMap.values()].filter((c) => c.pads.length > 0);

  if (padClusters.length <= 1) {
    return {
      ok: true,
      net: targetNet,
      status: 'already_connected',
      widestClearanceMm: requiredClearanceMm,
      requiredClearanceMm,
      minDrcClearanceMm,
      trackWidthMm,
      viaDiameterMm,
      gridStepMm: requestedStepMm,
      layersAnalyzed: activeLayers,
      clusterCount: padClusters.length,
      bottleneck: null,
      usesVia: false,
      chokepointBlockers: [],
      sourcePadBlockers: [],
      blockers: [],
      recommendation: `网络 ${targetNet} 的全部 ${netPads.length} 个焊盘已通过既有导线/过孔连通，无未布通瓶颈`,
      durationMs: Date.now() - started,
    };
  }

  // Choose sourceCluster (isolated / smallest cluster) and targetCluster(s)
  const clusterCentroid = (pads: ReadonlyArray<NetTerminalPad>) => ({
    xMm: r4(pads.reduce((s, p) => s + p.xMm, 0) / pads.length),
    yMm: r4(pads.reduce((s, p) => s + p.yMm, 0) / pads.length),
  });

  // Sort clusters by padCount ascending, breaking ties by farthest distance to nearest other cluster
  const minDistToOtherCluster = (idx: number): number => {
    let best = Infinity;
    const padsA = padClusters[idx].pads;
    for (let j = 0; j < padClusters.length; j++) {
      if (j === idx) continue;
      for (const pa of padsA) {
        for (const pb of padClusters[j].pads) {
          const d = Math.hypot(pa.xMm - pb.xMm, pa.yMm - pb.yMm);
          if (d < best) best = d;
        }
      }
    }
    return best;
  };

  let srcClusterIdx = 0;
  let bestSrcScore = -Infinity;
  for (let i = 0; i < padClusters.length; i++) {
    // Prefer single/smallest disconnected island; break ties by farthest distance to rest of net
    const isolation = minDistToOtherCluster(i);
    const score = -padClusters[i].pads.length * 1000 + isolation;
    if (score > bestSrcScore) {
      bestSrcScore = score;
      srcClusterIdx = i;
    }
  }
  const sourceRaw = padClusters[srcClusterIdx];
  const otherClusters = padClusters.filter((_, i) => i !== srcClusterIdx);
  // Nearest other cluster for target metadata, while Dijkstra targets ALL other clusters' copper in window
  let primaryTargetRaw = otherClusters[0];
  let bestTargetDist = Infinity;
  for (const oc of otherClusters) {
    let dMin = Infinity;
    for (const pa of sourceRaw.pads) {
      for (const pb of oc.pads) {
        const d = Math.hypot(pa.xMm - pb.xMm, pa.yMm - pb.yMm);
        if (d < dMin) dMin = d;
      }
    }
    if (dMin < bestTargetDist) {
      bestTargetDist = dMin;
      primaryTargetRaw = oc;
    }
  }
  const allTargetItems: NetCopperItem[] = otherClusters.flatMap((c) => c.items);

  const sourceClusterInfo: BottleneckClusterInfo = {
    clusterId: 0,
    padCount: sourceRaw.pads.length,
    pads: sourceRaw.pads.slice(0, 12).map((p) => ({
      ref: p.ref,
      pin: p.pin,
      xMm: r4(p.xMm),
      yMm: r4(p.yMm),
      layer: p.rawLayer,
    })),
    centroidMm: clusterCentroid(sourceRaw.pads),
  };
  const targetClusterInfo: BottleneckClusterInfo = {
    clusterId: 1,
    padCount: primaryTargetRaw.pads.length,
    pads: primaryTargetRaw.pads.slice(0, 12).map((p) => ({
      ref: p.ref,
      pin: p.pin,
      xMm: r4(p.xMm),
      yMm: r4(p.yMm),
      layer: p.rawLayer,
    })),
    centroidMm: clusterCentroid(primaryTargetRaw.pads),
  };

  // 2. Define tight bounding window around source cluster + primary target endpoints (padded 6 mm, clamped to board)
  const boardMinX = scene.board.minXNm / 1e6;
  const boardMinY = scene.board.minYNm / 1e6;
  const boardMaxX = scene.board.maxXNm / 1e6;
  const boardMaxY = scene.board.maxYNm / 1e6;

  let winMinX = Infinity;
  let winMinY = Infinity;
  let winMaxX = -Infinity;
  let winMaxY = -Infinity;
  const expandWin = (b: BoxMm) => {
    if (b.minX < winMinX) winMinX = b.minX;
    if (b.minY < winMinY) winMinY = b.minY;
    if (b.maxX > winMaxX) winMaxX = b.maxX;
    if (b.maxY > winMaxY) winMaxY = b.maxY;
  };
  for (const item of sourceRaw.items) expandWin(item.boundsMm);

  // Include closest target items (all of primaryTargetRaw if compact, or nearest anchor items if board-wide net like GND)
  const srcCx = sourceClusterInfo.centroidMm.xMm;
  const srcCy = sourceClusterInfo.centroidMm.yMm;
  const nearTargetRadius = Math.max(15, bestTargetDist * 1.45 + 4);
  let addedAnyTarget = false;
  for (const item of allTargetItems) {
    const icx = (item.boundsMm.minX + item.boundsMm.maxX) * 0.5;
    const icy = (item.boundsMm.minY + item.boundsMm.maxY) * 0.5;
    if (Math.hypot(icx - srcCx, icy - srcCy) <= nearTargetRadius) {
      expandWin(item.boundsMm);
      addedAnyTarget = true;
    }
  }
  if (!addedAnyTarget) {
    for (const p of primaryTargetRaw.pads) expandWin(p.boundsMm);
  }

  const WINDOW_PAD_MM = 6.0;
  winMinX = Math.max(boardMinX, winMinX - WINDOW_PAD_MM);
  winMinY = Math.max(boardMinY, winMinY - WINDOW_PAD_MM);
  winMaxX = Math.min(boardMaxX, winMaxX + WINDOW_PAD_MM);
  winMaxY = Math.min(boardMaxY, winMaxY + WINDOW_PAD_MM);

  const winW = Math.max(0.5, winMaxX - winMinX);
  const winH = Math.max(0.5, winMaxY - winMinY);

  let gridStepMm = requestedStepMm;
  let cols = Math.max(3, Math.ceil(winW / gridStepMm) + 1);
  let rows = Math.max(3, Math.ceil(winH / gridStepMm) + 1);
  if (cols * rows > MAX_CELLS_PER_LAYER) {
    gridStepMm = Math.ceil(Math.sqrt((winW * winH) / (MAX_CELLS_PER_LAYER - 500)) * 100) / 100;
    gridStepMm = Math.max(requestedStepMm, gridStepMm);
  }
  // Phase-align the grid so the primary source pad center sits exactly on a grid vertex
  // (eliminates up to 0.5*gridStep quantization error around narrow-pitch IC escape pads).
  const anchorPad = sourceRaw.pads[0];
  winMinX = anchorPad.xMm - Math.floor((anchorPad.xMm - winMinX) / gridStepMm) * gridStepMm;
  winMinY = anchorPad.yMm - Math.floor((anchorPad.yMm - winMinY) / gridStepMm) * gridStepMm;
  cols = Math.max(3, Math.ceil((winMaxX - winMinX) / gridStepMm) + 1);
  rows = Math.max(3, Math.ceil((winMaxY - winMinY) / gridStepMm) + 1);
  const numCells = cols * rows;
  const numLayers = activeLayers.length;

  // 3. Collect all foreign obstacles overlapping the expanded window
  const obsMargin = Math.max(2.5, requiredClearanceMm + viaDiameterMm + 1.0);
  const obsWin: BoxMm = {
    minX: winMinX - obsMargin,
    minY: winMinY - obsMargin,
    maxX: winMaxX + obsMargin,
    maxY: winMaxY + obsMargin,
  };
  const foreignObstacles: ForeignObstacle[] = [];

  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (pin.net === targetNet) continue;
      const b: BoxMm = {
        minX: pin.bounds.minXNm / 1e6,
        minY: pin.bounds.minYNm / 1e6,
        maxX: pin.bounds.maxXNm / 1e6,
        maxY: pin.bounds.maxYNm / 1e6,
      };
      if (!boxesTouchOrOverlap(b, obsWin, 0)) continue;
      const isTht = pin.layer === 12 || pin.layer === 3;
      const lIndices = isTht ? allLayerIndices : resolveLayerIndices(pin.layer);
      if (lIndices.length === 0) continue;
      foreignObstacles.push({
        kind: 'pad',
        label: `${part.ref}.${pin.number}`,
        ref: part.ref,
        pin: pin.number,
        net: pin.net || 'NC',
        layer: isTht ? 0 : pin.layer,
        layerIndices: lIndices,
        shape: 'rect',
        aabb: b,
        cx: pin.xNm / 1e6,
        cy: pin.yNm / 1e6,
        isForeignPad: true,
      });
    }
    for (const hole of part.holes ?? []) {
      if (hole.net && hole.net === targetNet) continue;
      const b: BoxMm = {
        minX: hole.bounds.minXNm / 1e6,
        minY: hole.bounds.minYNm / 1e6,
        maxX: hole.bounds.maxXNm / 1e6,
        maxY: hole.bounds.maxYNm / 1e6,
      };
      if (!boxesTouchOrOverlap(b, obsWin, 0)) continue;
      const isCopper = hole.kind === 'copper';
      const lIndices = isCopper ? resolveLayerIndices(hole.layer) : allLayerIndices;
      if (lIndices.length === 0) continue;
      foreignObstacles.push({
        kind: hole.kind === 'via' ? 'via' : isCopper ? 'obstacle' : 'hole',
        label: `${part.ref}:${hole.kind.toUpperCase()}`,
        ref: part.ref,
        ...(hole.net ? { net: hole.net } : {}),
        layer: isCopper ? hole.layer : 0,
        layerIndices: lIndices,
        shape: 'rect',
        aabb: b,
        cx: (b.minX + b.maxX) * 0.5,
        cy: (b.minY + b.maxY) * 0.5,
        isForeignPad: false,
      });
    }
  }

  for (const tr of scene.tracks ?? []) {
    if (tr.net === targetNet) continue;
    const ax = tr.a.xNm / 1e6;
    const ay = tr.a.yNm / 1e6;
    const bx = tr.b.xNm / 1e6;
    const by = tr.b.yNm / 1e6;
    const halfW = (tr.widthNm / 1e6) * 0.5;
    const b: BoxMm = {
      minX: Math.min(ax, bx) - halfW,
      minY: Math.min(ay, by) - halfW,
      maxX: Math.max(ax, bx) + halfW,
      maxY: Math.max(ay, by) + halfW,
    };
    if (!boxesTouchOrOverlap(b, obsWin, 0)) continue;
    const lIndices = resolveLayerIndices(tr.layer);
    if (lIndices.length === 0) continue;
    foreignObstacles.push({
      kind: 'track',
      label: `Track(${tr.net || 'NC'})`,
      net: tr.net || 'NC',
      layer: tr.layer,
      layerIndices: lIndices,
      shape: 'segment',
      aabb: b,
      cx: (ax + bx) * 0.5,
      cy: (ay + by) * 0.5,
      ax,
      ay,
      bx,
      by,
      halfW,
      isForeignPad: false,
    });
  }

  for (const o of scene.obstacles ?? []) {
    if (o.net === targetNet) continue;
    if (o.type === 'Pour' || o.type === 'Poured') continue;
    if (o.type === 'Line' && exactTrackIds.has(o.id)) continue;
    const b: BoxMm = {
      minX: o.bounds.minXNm / 1e6,
      minY: o.bounds.minYNm / 1e6,
      maxX: o.bounds.maxXNm / 1e6,
      maxY: o.bounds.maxYNm / 1e6,
    };
    if (!boxesTouchOrOverlap(b, obsWin, 0)) continue;

    const cx = (b.minX + b.maxX) * 0.5;
    const cy = (b.minY + b.maxY) * 0.5;
    if (o.type === 'Via') {
      const radius = Math.max(b.maxX - b.minX, b.maxY - b.minY) * 0.5;
      foreignObstacles.push({
        kind: 'via',
        label: `Via(${o.net || 'NC'})`,
        net: o.net || 'NC',
        layer: 0,
        layerIndices: allLayerIndices,
        shape: 'circle',
        aabb: b,
        cx,
        cy,
        radius,
        isForeignPad: false,
      });
    } else if (o.type === 'BoardVoid' || o.type === 'Hole' || o.type === 'Cutout') {
      foreignObstacles.push({
        kind: 'hole',
        label: o.type === 'BoardVoid' ? 'BoardCutout' : o.type,
        layer: 0,
        layerIndices: allLayerIndices,
        shape: 'rect',
        aabb: b,
        cx,
        cy,
        isForeignPad: false,
      });
    } else if (o.type === 'Keepout' || o.layer === 11) {
      const lIndices = isSupportedCopperLayerId(o.layer)
        ? resolveLayerIndices(o.layer)
        : allLayerIndices;
      foreignObstacles.push({
        kind: 'obstacle',
        label: 'Keepout',
        layer: isSupportedCopperLayerId(o.layer) ? o.layer : 0,
        layerIndices: lIndices,
        shape: 'rect',
        aabb: b,
        cx,
        cy,
        isForeignPad: false,
      });
    } else {
      const isAll = o.layer === 0 || o.layer === 12 || o.layer === 3;
      const lIndices = isAll ? allLayerIndices : resolveLayerIndices(o.layer);
      if (lIndices.length === 0) continue;
      const isTrack = o.type === 'Line' || o.type === 'Track' || o.type === 'Arc';
      foreignObstacles.push({
        kind: isTrack ? 'track' : 'obstacle',
        label: isTrack ? `Track(${o.net || 'NC'})` : `${o.type}(${o.net || 'NC'})`,
        net: o.net || 'NC',
        layer: isAll ? 0 : o.layer,
        layerIndices: lIndices,
        shape: 'rect',
        aabb: b,
        cx,
        cy,
        isForeignPad: false,
      });
    }
  }

  // 4. Compute exact per-layer clearance field `clr[l][cell]` and through-via clearance `viaClr[cell]`
  const MAX_FIELD_CLEARANCE = Math.max(2.0, requiredClearanceMm + 1.0);
  const clr: Float32Array[] = Array.from({ length: numLayers }, () => new Float32Array(numCells));
  const viaClr = new Float32Array(numCells);

  const hasNonRectPoly =
    Boolean(scene.boardPolygon && scene.boardPolygon.length >= 3) &&
    !isAxisAlignedRectPolygon(scene.boardPolygon!);
  const polyMm: Array<[number, number]> | null = hasNonRectPoly
    ? scene.boardPolygon!.map((pt: PointNm) => [pt.xNm / 1e6, pt.yNm / 1e6])
    : null;
  const holesMm: Array<Array<[number, number]>> = (scene.boardHoles ?? [])
    .filter((h) => h.length >= 3)
    .map((h) => h.map((pt) => [pt.xNm / 1e6, pt.yNm / 1e6]));

  const computeBoardEdgeDistMm = (x: number, y: number): { inside: boolean; distMm: number } => {
    if (polyMm) {
      if (!pointInPolygonFloat(x, y, polyMm)) {
        return { inside: false, distMm: -distPointToPolygonBoundaryMm(x, y, polyMm) };
      }
      let d = distPointToPolygonBoundaryMm(x, y, polyMm);
      for (const hole of holesMm) {
        if (pointInPolygonFloat(x, y, hole)) {
          return { inside: false, distMm: -distPointToPolygonBoundaryMm(x, y, hole) };
        }
        const hd = distPointToPolygonBoundaryMm(x, y, hole);
        if (hd < d) d = hd;
      }
      return { inside: true, distMm: d };
    }
    if (x < boardMinX || x > boardMaxX || y < boardMinY || y > boardMaxY) {
      return { inside: false, distMm: -1 };
    }
    let d = Math.min(x - boardMinX, boardMaxX - x, y - boardMinY, boardMaxY - y);
    for (const hole of holesMm) {
      if (pointInPolygonFloat(x, y, hole)) {
        return { inside: false, distMm: -distPointToPolygonBoundaryMm(x, y, hole) };
      }
      const hd = distPointToPolygonBoundaryMm(x, y, hole);
      if (hd < d) d = hd;
    }
    return { inside: true, distMm: d };
  };

  for (let gy = 0; gy < rows; gy++) {
    const y = winMinY + gy * gridStepMm;
    const rowOff = gy * cols;
    for (let gx = 0; gx < cols; gx++) {
      const x = winMinX + gx * gridStepMm;
      const idx = rowOff + gx;
      const edge = computeBoardEdgeDistMm(x, y);
      if (!edge.inside) {
        for (let l = 0; l < numLayers; l++) clr[l][idx] = IMPASSABLE;
        viaClr[idx] = IMPASSABLE;
      } else {
        // Track copper edge clearance to board outline (shifted by extra edge margin only if edgeClearanceMm > requiredClearanceMm)
        const edgeShift = Math.max(0, edgeClearanceMm - minDrcClearanceMm);
        const cTrack = Math.min(MAX_FIELD_CLEARANCE, edge.distMm - trackHalfW - edgeShift);
        const cVia = Math.min(MAX_FIELD_CLEARANCE, edge.distMm - viaRadius - edgeShift);
        for (let l = 0; l < numLayers; l++) clr[l][idx] = cTrack;
        viaClr[idx] = cVia;
      }
    }
  }

  // Localized bounding-box stamping per foreign obstacle (fast O(local area))
  const stampPad = MAX_FIELD_CLEARANCE + Math.max(trackHalfW, viaRadius);
  for (const obs of foreignObstacles) {
    const gx0 = Math.max(0, Math.floor((obs.aabb.minX - stampPad - winMinX) / gridStepMm));
    const gx1 = Math.min(cols - 1, Math.ceil((obs.aabb.maxX + stampPad - winMinX) / gridStepMm));
    const gy0 = Math.max(0, Math.floor((obs.aabb.minY - stampPad - winMinY) / gridStepMm));
    const gy1 = Math.min(rows - 1, Math.ceil((obs.aabb.maxY + stampPad - winMinY) / gridStepMm));
    if (gx0 > gx1 || gy0 > gy1) continue;

    for (let gy = gy0; gy <= gy1; gy++) {
      const y = winMinY + gy * gridStepMm;
      const rowOff = gy * cols;
      for (let gx = gx0; gx <= gx1; gx++) {
        const idx = rowOff + gx;
        if (viaClr[idx] <= IMPASSABLE + 1) continue;
        const x = winMinX + gx * gridStepMm;
        const d = signedDistPointToObstacleMm(x, y, obs);

        const cTrack = d - trackHalfW;
        for (let k = 0; k < obs.layerIndices.length; k++) {
          const l = obs.layerIndices[k];
          if (cTrack < clr[l][idx]) clr[l][idx] = cTrack;
        }

        // Through-via traverses all layers; forbid Via-in-Pad on foreign pads
        let cVia = d - viaRadius;
        if (obs.isForeignPad && d <= viaRadius + 1e-4) {
          cVia = Math.min(cVia, -0.05);
        }
        if (cVia < viaClr[idx]) viaClr[idx] = cVia;
      }
    }
  }

  // 5. Mark source & target grid nodes and run Multi-Layer Widest-Path Dijkstra
  const totalNodes = numLayers * numCells;
  const isSource = new Uint8Array(totalNodes);
  const isTarget = new Uint8Array(totalNodes);

  const clampGx = (x: number) => Math.max(0, Math.min(cols - 1, Math.round((x - winMinX) / gridStepMm)));
  const clampGy = (y: number) => Math.max(0, Math.min(rows - 1, Math.round((y - winMinY) / gridStepMm)));

  const markCopperItems = (items: ReadonlyArray<NetCopperItem>, flags: Uint8Array) => {
    for (const item of items) {
      if (item.seg) {
        const len = Math.hypot(item.seg.bx - item.seg.ax, item.seg.by - item.seg.ay);
        const samples = Math.max(1, Math.ceil(len / (gridStepMm * 0.5)));
        for (let s = 0; s <= samples; s++) {
          const t = s / samples;
          const x = item.seg.ax + (item.seg.bx - item.seg.ax) * t;
          const y = item.seg.ay + (item.seg.by - item.seg.ay) * t;
          if (x < winMinX - gridStepMm || x > winMaxX + gridStepMm || y < winMinY - gridStepMm || y > winMaxY + gridStepMm) {
            continue;
          }
          const idx = clampGy(y) * cols + clampGx(x);
          for (const l of item.layerIndices) {
            if (clr[l][idx] > IMPASSABLE + 1) flags[l * numCells + idx] = 1;
          }
        }
      } else {
        const b = item.boundsMm;
        if (!boxesTouchOrOverlap(b, { minX: winMinX, minY: winMinY, maxX: winMaxX, maxY: winMaxY }, gridStepMm)) {
          continue;
        }
        const gx0 = Math.max(0, Math.ceil((b.minX - winMinX) / gridStepMm));
        const gx1 = Math.min(cols - 1, Math.floor((b.maxX - winMinX) / gridStepMm));
        const gy0 = Math.max(0, Math.ceil((b.minY - winMinY) / gridStepMm));
        const gy1 = Math.min(rows - 1, Math.floor((b.maxY - winMinY) / gridStepMm));
        let markedAny = false;
        for (let gy = gy0; gy <= gy1; gy++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const idx = gy * cols + gx;
            for (const l of item.layerIndices) {
              if (clr[l][idx] > IMPASSABLE + 1) {
                flags[l * numCells + idx] = 1;
                markedAny = true;
              }
            }
          }
        }
        if (!markedAny && item.center) {
          const idx = clampGy(item.center.y) * cols + clampGx(item.center.x);
          for (const l of item.layerIndices) {
            if (clr[l][idx] > IMPASSABLE + 1) flags[l * numCells + idx] = 1;
          }
        }
      }
    }
  };

  markCopperItems(sourceRaw.items, isSource);
  markCopperItems(allTargetItems, isTarget);

  const bestBottleneck = new Float32Array(totalNodes);
  bestBottleneck.fill(-Infinity);
  const bestDist = new Float32Array(totalNodes);
  bestDist.fill(Infinity);
  const parent = new Int32Array(totalNodes);
  parent.fill(-1);
  const visited = new Uint8Array(totalNodes);
  const heap = new WidestPathMaxHeap(Math.min(totalNodes, 4096));

  for (let u = 0; u < totalNodes; u++) {
    if (!isSource[u]) continue;
    const l = Math.floor(u / numCells);
    const idx = u - l * numCells;
    const startClr = clr[l][idx];
    bestBottleneck[u] = startClr;
    bestDist[u] = 0;
    heap.push(u, startClr, 0);
  }

  const dirs: ReadonlyArray<[number, number, number]> = [
    [1, 0, 1],
    [-1, 0, 1],
    [0, 1, 1],
    [0, -1, 1],
    [1, 1, Math.SQRT2],
    [1, -1, Math.SQRT2],
    [-1, 1, Math.SQRT2],
    [-1, -1, Math.SQRT2],
  ];

  let reachedTarget = -1;
  while (heap.size > 0) {
    const cur = heap.pop();
    const u = cur.node;
    if (visited[u]) continue;
    visited[u] = 1;

    if (isTarget[u]) {
      reachedTarget = u;
      break;
    }

    const l = Math.floor(u / numCells);
    const idx = u - l * numCells;
    const gy = Math.floor(idx / cols);
    const gx = idx - gy * cols;
    const curClr = cur.clr;
    const curDist = cur.dist;
    const layerClr = clr[l];
    const layerBase = l * numCells;

    // 8-connected planar moves on current layer
    for (let d = 0; d < 8; d++) {
      const dx = dirs[d][0];
      const dy = dirs[d][1];
      const nx = gx + dx;
      const ny = gy + dy;
      if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
      const nIdx = ny * cols + nx;
      const nCellClr = layerClr[nIdx];
      if (nCellClr <= IMPASSABLE + 1) continue;

      let stepClr = nCellClr;
      if (dx !== 0 && dy !== 0) {
        // Prevent diagonal tunneling through solid 1-cell corners
        const sideA = layerClr[gy * cols + nx];
        const sideB = layerClr[ny * cols + gx];
        const cornerCap = Math.max(sideA, sideB);
        if (cornerCap < stepClr) stepClr = cornerCap;
      }
      const nextBottleneck = curClr < stepClr ? curClr : stepClr;
      const nextDist = curDist + dirs[d][2] * gridStepMm;
      const v = layerBase + nIdx;
      if (
        !visited[v] &&
        (nextBottleneck > bestBottleneck[v] + 1e-5 ||
          (Math.abs(nextBottleneck - bestBottleneck[v]) <= 1e-5 && nextDist < bestDist[v] - 1e-5))
      ) {
        bestBottleneck[v] = nextBottleneck;
        bestDist[v] = nextDist;
        parent[v] = u;
        heap.push(v, nextBottleneck, nextDist);
      }
    }

    // Multi-layer via transitions allowed wherever viaClr >= minDrcClearanceMm
    const vClr = viaClr[idx];
    if (numLayers > 1 && vClr >= minDrcClearanceMm - 1e-5) {
      for (let l2 = 0; l2 < numLayers; l2++) {
        if (l2 === l) continue;
        const targetCellClr = clr[l2][idx];
        if (targetCellClr <= IMPASSABLE + 1) continue;
        const nextBottleneck = Math.min(curClr, vClr, targetCellClr);
        const nextDist = curDist + 0.5; // slight via tie-break penalty
        const v = l2 * numCells + idx;
        if (
          !visited[v] &&
          (nextBottleneck > bestBottleneck[v] + 1e-5 ||
            (Math.abs(nextBottleneck - bestBottleneck[v]) <= 1e-5 && nextDist < bestDist[v] - 1e-5))
        ) {
          bestBottleneck[v] = nextBottleneck;
          bestDist[v] = nextDist;
          parent[v] = u;
          heap.push(v, nextBottleneck, nextDist);
        }
      }
    }
  }

  // 6. Reconstruct optimal widest path & pinpoint the exact chokepoint cell
  let usesVia = false;
  let widestClearanceMm = IMPASSABLE;
  let bottleneckPoint: BottleneckPoint | null = null;
  let chokepointWasVia = false;

  if (reachedTarget >= 0) {
    widestClearanceMm = bestBottleneck[reachedTarget];
    const path: number[] = [];
    let cur = reachedTarget;
    while (cur >= 0) {
      path.push(cur);
      cur = parent[cur];
    }
    path.reverse();

    let minNodeClr = Infinity;
    let minGx = 0;
    let minGy = 0;
    let minLayerId = activeLayers[0];
    let minWasVia = false;

    for (let i = 0; i < path.length; i++) {
      const u = path[i];
      const l = Math.floor(u / numCells);
      const idx = u - l * numCells;
      const gy = Math.floor(idx / cols);
      const gx = idx - gy * cols;
      const cellClr = clr[l][idx];

      if (i > 0) {
        const prev = path[i - 1];
        const prevL = Math.floor(prev / numCells);
        if (prevL !== l) {
          usesVia = true;
          const vc = viaClr[idx];
          if (vc < minNodeClr) {
            minNodeClr = vc;
            minGx = gx;
            minGy = gy;
            minLayerId = 0;
            minWasVia = true;
          }
        }
      }

      if (cellClr < minNodeClr) {
        minNodeClr = cellClr;
        minGx = gx;
        minGy = gy;
        minLayerId = activeLayers[l];
        minWasVia = false;
      }
    }

    chokepointWasVia = minWasVia;
    bottleneckPoint = {
      xMm: r3(winMinX + minGx * gridStepMm),
      yMm: r3(winMinY + minGy * gridStepMm),
      layer: minLayerId,
      clearanceMm: r3(widestClearanceMm),
    };
  } else {
    // Disconnected board islands (e.g. completely severed by a cutout)
    const fallbackPad = sourceRaw.pads[0];
    widestClearanceMm = -1;
    bottleneckPoint = {
      xMm: r3(fallbackPad.xMm),
      yMm: r3(fallbackPad.yMm),
      layer: fallbackPad.rawLayer === 12 || fallbackPad.rawLayer === 3 ? activeLayers[0] : fallbackPad.rawLayer,
      clearanceMm: -1,
    };
  }

  // Helper: collect Top-6 closest foreign blocking objects around a query point or box
  const collectPointBlockers = (
    qx: number,
    qy: number,
    queryLayerId: number,
    radiusSub: number,
    location: 'chokepoint' | 'source_pad',
  ): BottleneckBlocker[] => {
    const byLabel = new Map<string, BottleneckBlocker>();
    const layerIdx = layerIndexById.get(queryLayerId);
    const matchAllLayers = queryLayerId === 0 || layerIdx === undefined;

    for (const obs of foreignObstacles) {
      if (!matchAllLayers && !obs.layerIndices.includes(layerIdx!)) continue;
      const d = signedDistPointToObstacleMm(qx, qy, obs) - radiusSub;
      const prev = byLabel.get(obs.label);
      if (!prev || d < prev.clearanceMm) {
        byLabel.set(obs.label, {
          kind: obs.kind,
          label: obs.label,
          ...(obs.ref ? { ref: obs.ref } : {}),
          ...(obs.pin ? { pin: obs.pin } : {}),
          ...(obs.net ? { net: obs.net } : {}),
          layer: obs.layer,
          xMm: r3(obs.cx),
          yMm: r3(obs.cy),
          clearanceMm: r3(d),
          location,
        });
      }
    }
    const edge = computeBoardEdgeDistMm(qx, qy);
    const edgeClr = edge.distMm - radiusSub;
    if (Number.isFinite(edgeClr)) {
      byLabel.set('BoardEdge', {
        kind: 'board_edge',
        label: 'BoardEdge',
        layer: 0,
        xMm: r3(qx),
        yMm: r3(qy),
        clearanceMm: r3(edgeClr),
        location,
      });
    }
    return [...byLabel.values()].sort((a, b) => a.clearanceMm - b.clearanceMm).slice(0, 6);
  };

  const collectPadBlockers = (pad: NetTerminalPad): BottleneckBlocker[] => {
    const byLabel = new Map<string, BottleneckBlocker>();
    for (const obs of foreignObstacles) {
      let shares = false;
      for (const l of pad.layerIndices) {
        if (obs.layerIndices.includes(l)) {
          shares = true;
          break;
        }
      }
      if (!shares) continue;
      const d = distBoxToObstacleMm(pad.boundsMm, obs);
      const prev = byLabel.get(obs.label);
      if (!prev || d < prev.clearanceMm) {
        byLabel.set(obs.label, {
          kind: obs.kind,
          label: obs.label,
          ...(obs.ref ? { ref: obs.ref } : {}),
          ...(obs.pin ? { pin: obs.pin } : {}),
          ...(obs.net ? { net: obs.net } : {}),
          layer: obs.layer,
          xMm: r3(obs.cx),
          yMm: r3(obs.cy),
          clearanceMm: r3(d),
          location: 'source_pad',
        });
      }
    }
    const edge = computeBoardEdgeDistMm(pad.xMm, pad.yMm);
    const padHalf = Math.min(pad.boundsMm.maxX - pad.boundsMm.minX, pad.boundsMm.maxY - pad.boundsMm.minY) * 0.5;
    if (Number.isFinite(edge.distMm)) {
      byLabel.set('BoardEdge', {
        kind: 'board_edge',
        label: 'BoardEdge',
        layer: 0,
        xMm: r3(pad.xMm),
        yMm: r3(pad.yMm),
        clearanceMm: r3(edge.distMm - padHalf),
        location: 'source_pad',
      });
    }
    return [...byLabel.values()].sort((a, b) => a.clearanceMm - b.clearanceMm).slice(0, 6);
  };

  const chokepointBlockers = bottleneckPoint
    ? collectPointBlockers(
        bottleneckPoint.xMm,
        bottleneckPoint.yMm,
        chokepointWasVia ? 0 : bottleneckPoint.layer,
        chokepointWasVia ? viaRadius : trackHalfW,
        'chokepoint',
      )
    : [];

  // Pick representative trapped source pad (closest to chokepoint)
  let repSourcePad = sourceRaw.pads[0];
  if (bottleneckPoint && sourceRaw.pads.length > 1) {
    let bestD = Infinity;
    for (const p of sourceRaw.pads) {
      const d = Math.hypot(p.xMm - bottleneckPoint.xMm, p.yMm - bottleneckPoint.yMm);
      if (d < bestD) {
        bestD = d;
        repSourcePad = p;
      }
    }
  }
  const sourcePadBlockers = collectPadBlockers(repSourcePad);

  // Merge Top-6 blockers overall (deduplicated by label, preferring tightest clearance)
  const mergedMap = new Map<string, BottleneckBlocker>();
  for (const b of [...chokepointBlockers, ...sourcePadBlockers]) {
    const prev = mergedMap.get(b.label);
    if (!prev || b.clearanceMm < prev.clearanceMm) {
      mergedMap.set(b.label, b);
    }
  }
  const blockers = [...mergedMap.values()]
    .sort((a, b) => a.clearanceMm - b.clearanceMm)
    .slice(0, 6);

  // 7. Determine final status & actionable engineering recommendation
  const wRounded = r3(widestClearanceMm);
  const topNames = blockers
    .slice(0, 3)
    .map((b) => `${b.label}(${b.clearanceMm}mm)`)
    .join('、');
  const locText = bottleneckPoint
    ? `(${bottleneckPoint.xMm}, ${bottleneckPoint.yMm}) ${bottleneckPoint.layer === 0 ? '换层过孔' : `L${bottleneckPoint.layer}`}`
    : '未知';

  let status: BottleneckStatus;
  let ok: boolean;
  let recommendation: string;

  if (widestClearanceMm >= requiredClearanceMm - 1e-4) {
    status = 'passable';
    ok = true;
    recommendation = `物理通道可通：实测最大瓶颈净距 ${wRounded} mm >= 约束要求 ${r3(requiredClearanceMm)} mm（瓶颈位于 ${locText}${usesVia ? '，需过孔换层' : ''}），建议调整布线顺序、局部重布或添加引导过孔。`;
  } else if (widestClearanceMm >= minDrcClearanceMm - 1e-4) {
    status = 'neckdown_possible';
    ok = false;
    recommendation = `可通过局部降距/收颈逃逸：当前约束要求 ${r3(requiredClearanceMm)} mm，实测瓶颈可通 ${wRounded} mm >= 最小工艺间距 ${r3(minDrcClearanceMm)} mm（瓶颈位于 ${locText}${topNames ? `，临近阻挡：${topNames}` : ''}）；建议在该处局部收颈或在规则允许范围内将局部净距放宽至 ${wRounded} mm。`;
  } else {
    status = 'hard_blocked';
    ok = false;
    recommendation = `硬堵死：最大可通净距 ${wRounded} mm < 最小规则 ${r3(minDrcClearanceMm)} mm（瓶颈位于 ${locText}${topNames ? `，核心阻挡：${topNames}` : ''}），建议调整背面叠件/挪开阻挡器件或拆移既有阻挡走线后再布线。`;
  }

  return {
    ok,
    net: targetNet,
    status,
    widestClearanceMm: wRounded,
    requiredClearanceMm: r3(requiredClearanceMm),
    minDrcClearanceMm: r3(minDrcClearanceMm),
    trackWidthMm: r3(trackWidthMm),
    viaDiameterMm: r3(viaDiameterMm),
    gridStepMm: r3(gridStepMm),
    layersAnalyzed: activeLayers,
    clusterCount: padClusters.length,
    sourceCluster: sourceClusterInfo,
    targetCluster: targetClusterInfo,
    bottleneck: bottleneckPoint,
    usesVia,
    chokepointBlockers,
    sourcePadBlockers,
    blockers,
    recommendation,
    durationMs: Date.now() - started,
  };
}
