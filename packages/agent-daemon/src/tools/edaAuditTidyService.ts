import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCircuitYaml, parsePlanYaml, type CircuitYaml, type PlanYaml } from '@eda-pi/protocol';
import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  bboxGap,
  bboxesOverlap,
  computeSheetSafeAreaLive,
  expandBBox,
  mergeBBoxes,
  normalizeRotation90,
  pointOnSegment,
  roundHalf,
  type BBox,
  type PlacedObstacle,
  type Point2D,
  type SheetSafeArea,
} from './edaGeometry.js';
import {
  clearNetlistCache,
  getParsedNetlist,
  runDrcCheck,
  type ParsedNetlist,
} from './edaInspectService.js';
import {
  classifyPowerOrGroundNet,
  collectPageGeometryContext,
  ensureTargetSchematicPage,
  estimateFlagBBox,
  estimatePortBBox,
  extractRawWireSegments,
  inferPortWireDir,
  type PinLocation,
} from './edaSchematicWriteService.js';

// ============================================================================
// Basic Helpers
// ============================================================================

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function snapGrid(n: number, grid = 5): number {
  if (!Number.isFinite(n)) return 0;
  return roundHalf(Math.round(n / grid) * grid);
}

const AUTO_NET_RE = /^\$\d+N\d+$/i;
const INTENTIONAL_SINGLE_PIN_RE = /^(NC|N\/C|DNC|TP\d*|TEST|UNCONNECTED|FLOAT)/i;

/** Shift a raw EasyEDA wire/polygon `line` coordinate array by (dx, dy) preserving nesting */
export function shiftWireLine(line: unknown, dx: number, dy: number): unknown {
  if (!Array.isArray(line)) return line;
  if (line.length === 0) return [];
  if (typeof line[0] === 'number') {
    const nums = line as number[];
    const out: number[] = [];
    for (let i = 0; i < nums.length; i += 2) {
      if (i + 1 < nums.length) {
        out.push(roundHalf(nums[i] + dx), roundHalf(nums[i + 1] + dy));
      } else {
        out.push(nums[i]);
      }
    }
    return out;
  }
  return (line as unknown[]).map((sub) => shiftWireLine(sub, dx, dy));
}

function segmentListBBox(segs: Array<[Point2D, Point2D]>): BBox | undefined {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [a, b] of segs) {
    minX = Math.min(minX, a.x, b.x);
    minY = Math.min(minY, a.y, b.y);
    maxX = Math.max(maxX, a.x, b.x);
    maxY = Math.max(maxY, a.y, b.y);
  }
  if (!Number.isFinite(minX)) return undefined;
  return {
    minX: roundHalf(minX),
    minY: roundHalf(minY),
    maxX: roundHalf(maxX),
    maxY: roundHalf(maxY),
  };
}

function shiftBBox(b: BBox, dx: number, dy: number): BBox {
  return {
    minX: roundHalf(b.minX + dx),
    minY: roundHalf(b.minY + dy),
    maxX: roundHalf(b.maxX + dx),
    maxY: roundHalf(b.maxY + dy),
  };
}

function estimateTextBBox(x: number, y: number, content: string, fontSize = 10): BBox {
  const lines = content.split(/\r?\n/);
  const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 1);
  const charW = Math.max(4, fontSize * 0.58);
  const lineH = Math.max(10, fontSize * 1.35);
  const w = Math.min(480, Math.max(15, maxLen * charW));
  const h = Math.max(10, lines.length * lineH);
  return {
    minX: roundHalf(x),
    minY: roundHalf(y - h * 0.2),
    maxX: roundHalf(x + w),
    maxY: roundHalf(y + h * 0.9),
  };
}

export function levenshteinDistance(a: string, b: string): number {
  const s = a.toUpperCase();
  const t = b.toUpperCase();
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j];
  }
  return prev[n];
}

export function findSimilarNetName(
  target: string,
  candidates: string[],
  maxDist = 2,
): string | undefined {
  const up = target.trim().toUpperCase();
  if (!up || up.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = maxDist + 1;
  for (const cand of candidates) {
    const cu = cand.trim().toUpperCase();
    if (!cu || cu === up || AUTO_NET_RE.test(cu)) continue;
    if (Math.abs(cu.length - up.length) > maxDist) continue;
    const d = levenshteinDistance(up, cu);
    if (d > 0 && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

// ============================================================================
// Netlist Invariance Fingerprint & Diff
// ============================================================================

export interface PinConnectivityEntry {
  explicitNet: string | null;
  peers: string[]; // Canonical sorted list of all REF.PIN in this net
}

export interface NetlistFingerprint {
  /** key = "REF.PIN" (upper-cased) -> connectivity entry */
  pins: Record<string, PinConnectivityEntry>;
  componentCount: number;
}

export interface NetlistDiffResult {
  equivalent: boolean;
  disconnected: Array<{ pin: string; beforePeers: string[]; afterPeers: string[] }>;
  shorted: Array<{ pin: string; addedPeers: string[] }>;
  renamedExplicitNets: Array<{ pin: string; beforeNet: string | null; afterNet: string | null }>;
  missingPins: string[];
  addedPins: string[];
}

export function computeNetlistFingerprint(netlist: ParsedNetlist): NetlistFingerprint {
  const pins: Record<string, PinConnectivityEntry> = {};
  const netMembers = new Map<string, string[]>();

  for (const comp of netlist.components) {
    const des = comp.designator.trim().toUpperCase();
    for (const p of comp.pins) {
      const key = `${des}.${p.number.trim().toUpperCase()}`;
      const net = p.net.trim();
      if (net) {
        let arr = netMembers.get(net);
        if (!arr) {
          arr = [];
          netMembers.set(net, arr);
        }
        arr.push(key);
      }
    }
  }
  for (const arr of netMembers.values()) {
    arr.sort();
  }

  for (const comp of netlist.components) {
    const des = comp.designator.trim().toUpperCase();
    for (const p of comp.pins) {
      const key = `${des}.${p.number.trim().toUpperCase()}`;
      const net = p.net.trim();
      const explicitNet = net && !AUTO_NET_RE.test(net) ? net.toUpperCase() : null;
      const peers = net ? (netMembers.get(net) ?? [key]) : [key];
      pins[key] = { explicitNet, peers };
    }
  }

  return { pins, componentCount: netlist.components.length };
}

export function diffNetlistFingerprints(
  before: NetlistFingerprint,
  after: NetlistFingerprint,
): NetlistDiffResult {
  const disconnected: NetlistDiffResult['disconnected'] = [];
  const shorted: NetlistDiffResult['shorted'] = [];
  const renamedExplicitNets: NetlistDiffResult['renamedExplicitNets'] = [];
  const missingPins: string[] = [];
  const addedPins: string[] = [];

  for (const [pin, bEntry] of Object.entries(before.pins)) {
    const aEntry = after.pins[pin];
    if (!aEntry) {
      missingPins.push(pin);
      continue;
    }
    const bSet = new Set(bEntry.peers);
    const aSet = new Set(aEntry.peers);
    const lost = bEntry.peers.filter((p) => !aSet.has(p));
    const gained = aEntry.peers.filter((p) => !bSet.has(p));
    if (lost.length > 0) {
      disconnected.push({ pin, beforePeers: bEntry.peers, afterPeers: aEntry.peers });
    }
    if (gained.length > 0) {
      shorted.push({ pin, addedPeers: gained });
    }
    if (bEntry.explicitNet !== aEntry.explicitNet) {
      renamedExplicitNets.push({
        pin,
        beforeNet: bEntry.explicitNet,
        afterNet: aEntry.explicitNet,
      });
    }
  }

  for (const pin of Object.keys(after.pins)) {
    if (!(pin in before.pins)) addedPins.push(pin);
  }

  const equivalent =
    disconnected.length === 0 &&
    shorted.length === 0 &&
    renamedExplicitNets.length === 0 &&
    missingPins.length === 0 &&
    addedPins.length === 0;

  return {
    equivalent,
    disconnected,
    shorted,
    renamedExplicitNets,
    missingPins,
    addedPins,
  };
}

// ============================================================================
// Rigid-Body Cluster Discovery (Union-Find over Physical Wiring + Blueprints)
// ============================================================================

export interface PageWireItem {
  primitiveId: string;
  net: string;
  rawLine: unknown;
  segments: Array<[Point2D, Point2D]>;
  bbox?: BBox;
}

export interface PageFlagPortItem {
  primitiveId: string;
  kind: 'netflag' | 'netport' | 'other';
  componentName: string;
  net: string;
  direction?: 'IN' | 'OUT' | 'BI';
  x: number;
  y: number;
  rotation: number;
  bbox: BBox;
}

export interface PageRectItem {
  primitiveId: string;
  topLeftX: number;
  topLeftY: number;
  width: number;
  height: number;
  bbox: BBox;
}

export interface PageTextItem {
  primitiveId: string;
  content: string;
  x: number;
  y: number;
  fontSize: number;
  bbox: BBox;
}

export interface PagePolygonItem {
  primitiveId: string;
  rawLine: unknown;
  bbox?: BBox;
}

export interface BlueprintModuleRef {
  taskId: string;
  module: string;
  title?: string;
  refs: string[];
  circuit: CircuitYaml;
}

export interface DiscoverClustersInput {
  obstacles: PlacedObstacle[];
  pins: PinLocation[];
  wires: PageWireItem[];
  flagsAndPorts: PageFlagPortItem[];
  rectangles: PageRectItem[];
  texts: PageTextItem[];
  polygons: PagePolygonItem[];
  blueprintModules?: BlueprintModuleRef[];
}

export interface DiscoveredCluster {
  id: string;
  taskIds: string[];
  title: string;
  description?: string;
  refs: string[];
  componentIds: string[];
  wireIds: string[];
  flagPortIds: string[];
  rectIds: string[];
  frameHeaderTextIds: string[];
  textIds: string[];
  polygonIds: string[];
  pins: PinLocation[];
  /** Bounding box of circuit content (components + wires + flags/ports + non-frame texts) */
  contentBBox: BBox;
  /** Bounding box including attached frame rectangles */
  fullBBox: BBox;
}

export interface ClusterDiscoveryResult {
  clusters: DiscoveredCluster[];
  orphanWires: PageWireItem[];
  orphanRects: PageRectItem[];
  pageNotes: PageTextItem[];
  bridgeWireWarnings: string[];
}

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(x: number): number {
    let r = x;
    while (this.parent[r] !== r) r = this.parent[r];
    let cur = x;
    while (cur !== r) {
      const next = this.parent[cur];
      this.parent[cur] = r;
      cur = next;
    }
    return r;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function wireTouchesWire(w1: PageWireItem, w2: PageWireItem, eps = 1.5): boolean {
  if (w1.bbox && w2.bbox && !bboxesOverlap(expandBBox(w1.bbox, eps), w2.bbox)) {
    return false;
  }
  for (const [a1, a2] of w1.segments) {
    for (const [b1, b2] of w2.segments) {
      if (
        pointOnSegment(a1, b1, b2, eps) ||
        pointOnSegment(a2, b1, b2, eps) ||
        pointOnSegment(b1, a1, a2, eps) ||
        pointOnSegment(b2, a1, a2, eps)
      ) {
        return true;
      }
    }
  }
  return false;
}

function pointTouchesWire(pt: Point2D, w: PageWireItem, eps = 1.5): boolean {
  if (w.bbox && !bboxesOverlap(expandBBox(w.bbox, eps), { minX: pt.x, minY: pt.y, maxX: pt.x, maxY: pt.y })) {
    return false;
  }
  for (const [a, b] of w.segments) {
    if (pointOnSegment(pt, a, b, eps)) return true;
  }
  return false;
}

export function discoverClusters(input: DiscoverClustersInput): ClusterDiscoveryResult {
  const {
    obstacles,
    pins,
    wires,
    flagsAndPorts,
    rectangles,
    texts,
    polygons,
    blueprintModules = [],
  } = input;

  const nComp = obstacles.length;
  const nWire = wires.length;
  const nFp = flagsAndPorts.length;
  const totalNodes = nComp + nWire + nFp;
  const uf = new UnionFind(totalNodes);

  const compIdxByPid = new Map<string, number>();
  const compIdxByRef = new Map<string, number>();
  obstacles.forEach((o, i) => {
    compIdxByPid.set(o.primitiveId, i);
    compIdxByRef.set(o.ref.toUpperCase(), i);
  });

  const wireNode = (i: number) => nComp + i;
  const fpNode = (i: number) => nComp + nWire + i;

  // 1. Connect wires to touching component pins
  for (let wi = 0; wi < nWire; wi++) {
    const w = wires[wi];
    for (const p of pins) {
      const ci = compIdxByPid.get(p.primitiveId);
      if (ci === undefined) continue;
      if (pointTouchesWire({ x: p.x, y: p.y }, w, 1.5)) {
        uf.union(wireNode(wi), ci);
      }
    }
  }

  // 2. Connect touching wires to each other
  for (let i = 0; i < nWire; i++) {
    for (let j = i + 1; j < nWire; j++) {
      if (wireTouchesWire(wires[i], wires[j], 1.5)) {
        uf.union(wireNode(i), wireNode(j));
      }
    }
  }

  // 3. Connect flags/ports/symbols to touching pins or wires
  for (let fi = 0; fi < nFp; fi++) {
    const fp = flagsAndPorts[fi];
    const pt: Point2D = { x: fp.x, y: fp.y };
    let linked = false;
    for (const p of pins) {
      if (Math.hypot(p.x - pt.x, p.y - pt.y) <= 1.5) {
        const ci = compIdxByPid.get(p.primitiveId);
        if (ci !== undefined) {
          uf.union(fpNode(fi), ci);
          linked = true;
        }
      }
    }
    for (let wi = 0; wi < nWire; wi++) {
      if (pointTouchesWire(pt, wires[wi], 1.5)) {
        uf.union(fpNode(fi), wireNode(wi));
        linked = true;
      }
    }
    // If a netflag/netport is unattached by 0..3 units, keep it standalone unless very close to a pin
    if (!linked) {
      for (const p of pins) {
        if (Math.hypot(p.x - pt.x, p.y - pt.y) <= 3.0) {
          const ci = compIdxByPid.get(p.primitiveId);
          if (ci !== undefined) {
            uf.union(fpNode(fi), ci);
            break;
          }
        }
      }
    }
  }

  // Record physical roots BEFORE blueprint union so we can detect cross-module physical bridge wires
  const refToBlueprint = new Map<string, BlueprintModuleRef>();
  for (const bm of blueprintModules) {
    for (const r of bm.refs) {
      refToBlueprint.set(r.toUpperCase(), bm);
    }
  }

  const physRootToTaskIds = new Map<number, Set<string>>();
  for (let ci = 0; ci < nComp; ci++) {
    const bm = refToBlueprint.get(obstacles[ci].ref.toUpperCase());
    if (!bm) continue;
    const root = uf.find(ci);
    let s = physRootToTaskIds.get(root);
    if (!s) {
      s = new Set();
      physRootToTaskIds.set(root, s);
    }
    s.add(bm.taskId);
  }

  const bridgeWireWarnings: string[] = [];
  for (const tasks of physRootToTaskIds.values()) {
    if (tasks.size > 1) {
      const list = Array.from(tasks).sort();
      bridgeWireWarnings.push(
        `模块 ${list.join(' + ')} 之间存在跨模块直连物理导线，已自动合并为联合刚体平移以防断线；建议后续改用同名 NetPort 解耦模块。`,
      );
    }
  }

  // 4. Union components belonging to the same blueprint module
  for (const bm of blueprintModules) {
    const presentIdxs: number[] = [];
    for (const r of bm.refs) {
      const ci = compIdxByRef.get(r.toUpperCase());
      if (ci !== undefined) presentIdxs.push(ci);
    }
    for (let i = 1; i < presentIdxs.length; i++) {
      uf.union(presentIdxs[0], presentIdxs[i]);
    }
  }

  // 5. Group nodes by union-find root
  const compByRoot = new Map<number, number[]>();
  const wireByRoot = new Map<number, number[]>();
  const fpByRoot = new Map<number, number[]>();

  for (let ci = 0; ci < nComp; ci++) {
    const r = uf.find(ci);
    let arr = compByRoot.get(r);
    if (!arr) {
      arr = [];
      compByRoot.set(r, arr);
    }
    arr.push(ci);
  }
  for (let wi = 0; wi < nWire; wi++) {
    const r = uf.find(wireNode(wi));
    let arr = wireByRoot.get(r);
    if (!arr) {
      arr = [];
      wireByRoot.set(r, arr);
    }
    arr.push(wi);
  }
  for (let fi = 0; fi < nFp; fi++) {
    const r = uf.find(fpNode(fi));
    let arr = fpByRoot.get(r);
    if (!arr) {
      arr = [];
      fpByRoot.set(r, arr);
    }
    arr.push(fi);
  }

  // Orphan wires: roots that have NO components and NO flags/ports
  const orphanWires: PageWireItem[] = [];
  for (const [root, wIdxs] of wireByRoot.entries()) {
    if (!compByRoot.has(root) && !fpByRoot.has(root)) {
      for (const wi of wIdxs) orphanWires.push(wires[wi]);
    }
  }

  // Build clusters for every root that has at least one component
  const pinsByCompPid = new Map<string, PinLocation[]>();
  for (const p of pins) {
    let arr = pinsByCompPid.get(p.primitiveId);
    if (!arr) {
      arr = [];
      pinsByCompPid.set(p.primitiveId, arr);
    }
    arr.push(p);
  }

  const rootList = Array.from(compByRoot.keys());
  const clusters: DiscoveredCluster[] = [];
  const clusterByRoot = new Map<number, DiscoveredCluster>();

  let unmappedSeq = 1;
  for (const root of rootList) {
    const cIdxs = compByRoot.get(root) ?? [];
    const wIdxs = wireByRoot.get(root) ?? [];
    const fIdxs = fpByRoot.get(root) ?? [];

    const refs = cIdxs.map((i) => obstacles[i].ref).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const taskSet = new Set<string>();
    const modNames: string[] = [];
    for (const r of refs) {
      const bm = refToBlueprint.get(r.toUpperCase());
      if (bm && !taskSet.has(bm.taskId)) {
        taskSet.add(bm.taskId);
        modNames.push(bm.title || bm.module || bm.taskId);
      }
    }
    const taskIds = Array.from(taskSet).sort();
    const id =
      taskIds.length > 0
        ? taskIds.join('+')
        : `cluster_${unmappedSeq++}_${refs.slice(0, 2).join('_')}`;
    const title =
      modNames.length > 0
        ? `${taskIds.join('+')} ${modNames.join(' / ')}`
        : `模块 (${refs.slice(0, 4).join(', ')}${refs.length > 4 ? '...' : ''})`;

    const clusterPins: PinLocation[] = [];
    const boxes: BBox[] = [];
    for (const ci of cIdxs) {
      const o = obstacles[ci];
      boxes.push(o.fullBBox);
      for (const p of pinsByCompPid.get(o.primitiveId) ?? []) clusterPins.push(p);
    }
    for (const wi of wIdxs) {
      const wb = wires[wi].bbox;
      if (wb) boxes.push(wb);
    }
    for (const fi of fIdxs) {
      boxes.push(flagsAndPorts[fi].bbox);
    }

    const contentBBox = mergeBBoxes(boxes) ?? { minX: 0, minY: 0, maxX: 40, maxY: 40 };

    const cluster: DiscoveredCluster = {
      id,
      taskIds,
      title,
      refs,
      componentIds: cIdxs.map((i) => obstacles[i].primitiveId),
      wireIds: wIdxs.map((i) => wires[i].primitiveId),
      flagPortIds: fIdxs.map((i) => flagsAndPorts[i].primitiveId),
      rectIds: [],
      frameHeaderTextIds: [],
      textIds: [],
      polygonIds: [],
      pins: clusterPins,
      contentBBox,
      fullBBox: { ...contentBBox },
    };
    clusters.push(cluster);
    clusterByRoot.set(root, cluster);
  }

  // 6. Assign rectangles to clusters (or mark orphan rects)
  const orphanRects: PageRectItem[] = [];
  const rectOwner = new Map<string, DiscoveredCluster>();
  for (const rect of rectangles) {
    const insideCounts = new Map<DiscoveredCluster, number>();
    let totalInside = 0;
    for (let ci = 0; ci < nComp; ci++) {
      const o = obstacles[ci];
      const cx = (o.bodyBBox.minX + o.bodyBBox.maxX) / 2;
      const cy = (o.bodyBBox.minY + o.bodyBBox.maxY) / 2;
      if (cx >= rect.bbox.minX && cx <= rect.bbox.maxX && cy >= rect.bbox.minY && cy <= rect.bbox.maxY) {
        totalInside++;
        const cl = clusterByRoot.get(uf.find(ci));
        if (cl) insideCounts.set(cl, (insideCounts.get(cl) ?? 0) + 1);
      }
    }
    if (totalInside === 0) {
      orphanRects.push(rect);
      continue;
    }
    // Find dominant cluster (>= 80% of components inside this rect)
    let bestCluster: DiscoveredCluster | undefined;
    let bestCnt = 0;
    for (const [cl, cnt] of insideCounts.entries()) {
      if (cnt > bestCnt) {
        bestCnt = cnt;
        bestCluster = cl;
      }
    }
    if (bestCluster && bestCnt / totalInside >= 0.8) {
      bestCluster.rectIds.push(rect.primitiveId);
      bestCluster.fullBBox = mergeBBoxes([bestCluster.fullBBox, rect.bbox]) ?? bestCluster.fullBBox;
      rectOwner.set(rect.primitiveId, bestCluster);
    }
  }

  // 7. Assign texts to clusters (distinguishing frame header title/desc texts vs normal notes vs page notes)
  const pageNotes: PageTextItem[] = [];
  for (const txt of texts) {
    let assignedCluster: DiscoveredCluster | undefined;
    let isFrameHeader = false;

    // Check if text is a frame header sitting right above an owned rectangle's top-left corner
    for (const rect of rectangles) {
      const owner = rectOwner.get(rect.primitiveId);
      if (!owner) continue;
      const nearTopEdge =
        txt.x >= rect.bbox.minX - 10 &&
        txt.x <= rect.bbox.maxX &&
        txt.y >= rect.bbox.maxY - 5 &&
        txt.y <= rect.bbox.maxY + 42;
      if (nearTopEdge) {
        assignedCluster = owner;
        isFrameHeader = true;
        break;
      }
      const insideRect =
        txt.x >= rect.bbox.minX &&
        txt.x <= rect.bbox.maxX &&
        txt.y >= rect.bbox.minY &&
        txt.y <= rect.bbox.maxY;
      if (insideRect) {
        assignedCluster = owner;
        break;
      }
    }

    // Otherwise check proximity to cluster contentBBox (within 40 units)
    if (!assignedCluster && clusters.length > 0) {
      let bestDist = Infinity;
      let secondDist = Infinity;
      let bestCl: DiscoveredCluster | undefined;
      for (const cl of clusters) {
        const g = bboxGap(txt.bbox, cl.contentBBox);
        if (g.dist < bestDist) {
          secondDist = bestDist;
          bestDist = g.dist;
          bestCl = cl;
        } else if (g.dist < secondDist) {
          secondDist = g.dist;
        }
      }
      if (bestCl && bestDist <= 40 && (secondDist - bestDist >= 15 || bestDist <= 15)) {
        assignedCluster = bestCl;
      }
    }

    if (assignedCluster) {
      if (isFrameHeader) {
        assignedCluster.frameHeaderTextIds.push(txt.primitiveId);
      } else {
        assignedCluster.textIds.push(txt.primitiveId);
        assignedCluster.contentBBox =
          mergeBBoxes([assignedCluster.contentBBox, txt.bbox]) ?? assignedCluster.contentBBox;
      }
      assignedCluster.fullBBox =
        mergeBBoxes([assignedCluster.fullBBox, txt.bbox]) ?? assignedCluster.fullBBox;
    } else {
      pageNotes.push(txt);
    }
  }

  // 8. Assign decorative polygons near a cluster
  for (const poly of polygons) {
    if (!poly.bbox) continue;
    let bestDist = Infinity;
    let bestCl: DiscoveredCluster | undefined;
    for (const cl of clusters) {
      const g = bboxGap(poly.bbox, cl.fullBBox);
      if (g.dist < bestDist) {
        bestDist = g.dist;
        bestCl = cl;
      }
    }
    if (bestCl && bestDist <= 30) {
      bestCl.polygonIds.push(poly.primitiveId);
      bestCl.contentBBox = mergeBBoxes([bestCl.contentBBox, poly.bbox]) ?? bestCl.contentBBox;
      bestCl.fullBBox = mergeBBoxes([bestCl.fullBBox, poly.bbox]) ?? bestCl.fullBBox;
    }
  }

  // Stable deterministic ordering (top-to-bottom, then left-to-right)
  clusters.sort((a, b) => {
    const ay = (a.contentBBox.minY + a.contentBBox.maxY) / 2;
    const by = (b.contentBBox.minY + b.contentBBox.maxY) / 2;
    if (Math.abs(ay - by) > 100) return by - ay;
    return a.contentBBox.minX - b.contentBBox.minX;
  });

  return {
    clusters,
    orphanWires,
    orphanRects,
    pageNotes,
    bridgeWireWarnings,
  };
}

// ============================================================================
// Pin-First Electrical Grid Alignment
// ============================================================================

export interface GridAlignmentPlan {
  dx: number;
  dy: number;
  effectiveGridX: number;
  effectiveGridY: number;
  offGridPinCountBefore: number;
  offGridPinCountAfter: number;
}

function posMod(v: number, g: number): number {
  const r = ((v % g) + g) % g;
  return Math.abs(r - g) < 1e-4 ? 0 : Math.round(r * 100) / 100;
}

function solveAxisGridShift(
  coords: number[],
  mode: 'auto' | 5 | 10,
): { delta: number; effectiveGrid: number; offBefore: number; offAfter: number } {
  if (coords.length === 0) {
    return { delta: 0, effectiveGrid: mode === 'auto' ? 10 : mode, offBefore: 0, offAfter: 0 };
  }

  const evaluateGrid = (g: number) => {
    const residueCounts = new Map<number, number>();
    let offBefore = 0;
    for (const c of coords) {
      const r = posMod(c, g);
      if (r > 0.01 && Math.abs(r - g) > 0.01) offBefore++;
      const bucket = Math.round(r * 2) / 2; // 0.5 resolution
      residueCounts.set(bucket, (residueCounts.get(bucket) ?? 0) + 1);
    }
    // Check if residues are uniform (all pins share one residue modulo g)
    let bestResidue = 0;
    let bestCount = -1;
    let bestShift = 0;
    for (const [res, cnt] of residueCounts.entries()) {
      const shift = res <= g / 2 ? -res : g - res;
      if (cnt > bestCount || (cnt === bestCount && Math.abs(shift) < Math.abs(bestShift))) {
        bestCount = cnt;
        bestResidue = res;
        bestShift = roundHalf(shift);
      }
    }
    const uniform = residueCounts.size === 1;
    let offAfter = 0;
    for (const c of coords) {
      const r = posMod(c + bestShift, g);
      if (r > 0.01 && Math.abs(r - g) > 0.01) offAfter++;
    }
    return {
      g,
      uniform,
      delta: offAfter < offBefore ? bestShift : 0,
      offBefore,
      offAfter: offAfter < offBefore ? offAfter : offBefore,
      bestResidue,
    };
  };

  if (mode === 10 || mode === 5) {
    const res = evaluateGrid(mode);
    return {
      delta: res.delta,
      effectiveGrid: mode,
      offBefore: res.offBefore,
      offAfter: res.offAfter,
    };
  }

  // mode === 'auto': prefer grid=10 if all pins share uniform mod-10 residue;
  // otherwise if symbol has half-grid pins (mixed 0 & 5 mod 10), gracefully use grid=5!
  const g10 = evaluateGrid(10);
  if (g10.uniform) {
    return {
      delta: g10.delta,
      effectiveGrid: 10,
      offBefore: g10.offBefore,
      offAfter: g10.offAfter,
    };
  }
  const g5 = evaluateGrid(5);
  return {
    delta: g5.delta,
    effectiveGrid: 5,
    offBefore: g5.offBefore,
    offAfter: g5.offAfter,
  };
}

export function computePinFirstGridOffset(
  clusterPins: Array<{ x: number; y: number }>,
  mode: 'auto' | 5 | 10 = 'auto',
): GridAlignmentPlan {
  const xs = clusterPins.map((p) => p.x);
  const ys = clusterPins.map((p) => p.y);
  const ax = solveAxisGridShift(xs, mode);
  const ay = solveAxisGridShift(ys, mode);
  return {
    dx: ax.delta,
    dy: ay.delta,
    effectiveGridX: ax.effectiveGrid,
    effectiveGridY: ay.effectiveGrid,
    offGridPinCountBefore: Math.max(ax.offBefore, ay.offBefore),
    offGridPinCountAfter: Math.max(ax.offAfter, ay.offAfter),
  };
}

// ============================================================================
// Out-of-Sheet Homing & Generous 2D Macro Reflow Planner
// ============================================================================

export interface ClusterLayoutBox {
  id: string;
  title: string;
  contentBBox: BBox;
}

export interface PlannedClusterMove {
  cluster_id: string;
  dx: number;
  dy: number;
  before_bbox: BBox;
  after_bbox: BBox;
  reason: string;
}

export interface ReflowPlanResult {
  ok: boolean;
  sheet_overflow: boolean;
  moves: PlannedClusterMove[];
  used_gap: number;
  suggested_sheet_size?: string;
  suggested_split_clusters?: string[];
  notes: string[];
}

// A4 = 1170x825 (official), A3 = 1655x1170 (measured live); kept in sync with edaGeometry SHEET_PRESETS.
const SHEET_SIZE_ORDER: Array<{ name: string; width: number; height: number }> = [
  { name: 'A4', width: 1170, height: 825 },
  { name: 'A3', width: 1655, height: 1170 },
  { name: 'A2', width: 2335, height: 1650 },
  { name: 'A1', width: 3305, height: 2335 },
  { name: 'A0', width: 4675, height: 3305 },
];

function isRectValidInSheet(box: BBox, safeArea: SheetSafeArea, edgePad = 15): boolean {
  if (!safeArea.has_sheet || !safeArea.drawable_bbox) return true;
  const db = safeArea.drawable_bbox;
  if (
    box.minX < db.minX + edgePad ||
    box.maxX > db.maxX - edgePad ||
    box.minY < db.minY + edgePad ||
    box.maxY > db.maxY - edgePad
  ) {
    return false;
  }
  if (safeArea.title_block_bbox) {
    const tb = expandBBox(safeArea.title_block_bbox, 15);
    if (bboxesOverlap(box, tb)) return false;
  }
  return true;
}

function framedClusterBBox(content: BBox, padSide: number, padTop: number): BBox {
  return {
    minX: roundHalf(content.minX - padSide),
    minY: roundHalf(content.minY - padSide),
    maxX: roundHalf(content.maxX + padSide),
    maxY: roundHalf(content.maxY + padTop),
  };
}

function packRowsInSheet(
  items: ClusterLayoutBox[],
  safeArea: SheetSafeArea,
  gap: number,
  padSide: number,
  padTop: number,
  edgePad = 15,
): { fits: boolean; placements: Map<string, { dx: number; dy: number; after: BBox }> } {
  const db = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1140, maxY: 800 };
  const usableMinX = snapGrid(db.minX + edgePad, 10);
  const usableMaxX = snapGrid(db.maxX - edgePad, 10);
  const usableMinY = snapGrid(db.minY + edgePad, 10);
  const usableMaxY = snapGrid(db.maxY - edgePad, 10);
  const tb = safeArea.title_block_bbox ? expandBBox(safeArea.title_block_bbox, 15) : undefined;

  type PlacedRowItem = {
    item: ClusterLayoutBox;
    framedW: number;
    framedH: number;
    targetMinX: number;
    targetMaxY: number;
  };

  const rows: Array<{ yTop: number; height: number; maxXAllowed: number; entries: PlacedRowItem[] }> = [];
  let curTopY = usableMaxY;
  let curX = usableMinX;
  let rowHeight = 0;
  let curRowEntries: PlacedRowItem[] = [];

  const getRowMaxX = (rowTopY: number, neededH: number): number => {
    if (!tb) return usableMaxX;
    const rowBottomY = rowTopY - neededH;
    if (rowBottomY < tb.maxY) {
      return Math.min(usableMaxX, snapGrid(tb.minX - 10, 10));
    }
    return usableMaxX;
  };

  for (const item of items) {
    const fb = framedClusterBBox(item.contentBBox, padSide, padTop);
    const w = roundHalf(fb.maxX - fb.minX);
    const h = roundHalf(fb.maxY - fb.minY);

    let maxXAllowed = getRowMaxX(curTopY, Math.max(rowHeight, h));
    if (curRowEntries.length > 0 && curX + w > maxXAllowed) {
      // Flush current row
      rows.push({ yTop: curTopY, height: rowHeight, maxXAllowed, entries: curRowEntries });
      curTopY = snapGrid(curTopY - rowHeight - gap, 10);
      curX = usableMinX;
      rowHeight = 0;
      curRowEntries = [];
      maxXAllowed = getRowMaxX(curTopY, h);
    }

    // Check if item fits at curX, curTopY
    if (curX + w > maxXAllowed || curTopY - h < usableMinY) {
      return { fits: false, placements: new Map() };
    }

    curRowEntries.push({
      item,
      framedW: w,
      framedH: h,
      targetMinX: curX,
      targetMaxY: curTopY,
    });
    curX = snapGrid(curX + w + gap, 10);
    rowHeight = Math.max(rowHeight, h);
  }

  if (curRowEntries.length > 0) {
    rows.push({
      yTop: curTopY,
      height: rowHeight,
      maxXAllowed: getRowMaxX(curTopY, rowHeight),
      entries: curRowEntries,
    });
  }

  // Vertically center rows nicely inside the upper zone if there is spare room and all rows stay valid
  const placements = new Map<string, { dx: number; dy: number; after: BBox }>();
  const allBoxes: BBox[] = [];
  for (const row of rows) {
    // Center row horizontally within its allowed width if generous spare room exists
    const rowRight =
      row.entries.length > 0
        ? row.entries[row.entries.length - 1].targetMinX +
          row.entries[row.entries.length - 1].framedW
        : usableMinX;
    const freeX = Math.max(0, row.maxXAllowed - rowRight);
    const centerShiftX = snapGrid(freeX / 2, 10);

    for (const e of row.entries) {
      const fb = framedClusterBBox(e.item.contentBBox, padSide, padTop);
      // Vertically center shorter items in the same row
      const rowCenterDrop = snapGrid((row.height - e.framedH) / 2, 10);
      const targetFramedMinX = e.targetMinX + centerShiftX;
      const targetFramedMaxY = e.targetMaxY - rowCenterDrop;
      const dx = snapGrid(targetFramedMinX - fb.minX, 10);
      const dy = snapGrid(targetFramedMaxY - fb.maxY, 10);
      const afterContent = shiftBBox(e.item.contentBBox, dx, dy);
      const afterFramed = framedClusterBBox(afterContent, padSide, padTop);
      if (!isRectValidInSheet(afterFramed, safeArea, edgePad - 5)) {
        return { fits: false, placements: new Map() };
      }
      placements.set(e.item.id, { dx, dy, after: afterContent });
      allBoxes.push(afterFramed);
    }
  }

  // Optional gentle vertical centering if entire packed union stays above title block
  const union = mergeBBoxes(allBoxes);
  if (union) {
    const floorY = tb && union.maxX > tb.minX ? tb.maxY + 10 : usableMinY;
    const freeY = Math.max(0, union.minY - floorY);
    const shiftDown = snapGrid(freeY / 2, 10);
    if (shiftDown >= 20) {
      let allSafe = true;
      for (const [, p] of placements.entries()) {
        const cand = framedClusterBBox(shiftBBox(p.after, 0, -shiftDown), padSide, padTop);
        if (!isRectValidInSheet(cand, safeArea, edgePad - 5)) {
          allSafe = false;
          break;
        }
      }
      if (allSafe) {
        for (const [id, p] of placements.entries()) {
          placements.set(id, {
            dx: p.dx,
            dy: p.dy - shiftDown,
            after: shiftBBox(p.after, 0, -shiftDown),
          });
        }
      }
    }
  }

  return { fits: true, placements };
}

function suggestSheetSizeForClusters(
  items: ClusterLayoutBox[],
  gap: number,
  padSide: number,
  padTop: number,
): string {
  for (const preset of SHEET_SIZE_ORDER) {
    const fakeSafe: SheetSafeArea = {
      has_sheet: true,
      page_size: preset.name,
      drawable_bbox: { minX: 25, minY: 25, maxX: preset.width - 25, maxY: preset.height - 25 },
      title_block_bbox: {
        minX: preset.width - 25 - 665,
        minY: 25,
        maxX: preset.width - 25,
        maxY: 190,
      },
    };
    if (packRowsInSheet(items, fakeSafe, gap, padSide, padTop).fits) {
      return preset.name;
    }
  }
  return 'A0（或拆分为多张原理图页）';
}

export function planHomingAndReflow(
  clusters: ClusterLayoutBox[],
  safeArea: SheetSafeArea,
  options: {
    mode: 'home_only' | 'reflow';
    moduleGap?: number;
    framePadSide?: number;
    framePadTop?: number;
    clusterOrder?: string[];
    explicitMoves?: Array<{ cluster_id: string; dx: number; dy: number }>;
  },
): ReflowPlanResult {
  const requestedGap = Math.max(40, options.moduleGap ?? 110);
  const padSide = options.framePadSide ?? 35;
  const padTop = options.framePadTop ?? 55;
  const notes: string[] = [];

  if (clusters.length === 0) {
    return { ok: true, sheet_overflow: false, moves: [], used_gap: requestedGap, notes: ['当前页无器件模块'] };
  }

  // Handle explicit manual moves first if caller specified them
  if (Array.isArray(options.explicitMoves) && options.explicitMoves.length > 0) {
    const byId = new Map(clusters.map((c) => [c.id, c]));
    const moves: PlannedClusterMove[] = [];
    for (const em of options.explicitMoves) {
      const cl = byId.get(em.cluster_id);
      if (!cl) {
        notes.push(`未找到模块岛 ${em.cluster_id}，已跳过`);
        continue;
      }
      const dx = snapGrid(em.dx, 5);
      const dy = snapGrid(em.dy, 5);
      if (dx === 0 && dy === 0) continue;
      const after = shiftBBox(cl.contentBBox, dx, dy);
      if (!isRectValidInSheet(framedClusterBBox(after, padSide, padTop), safeArea, 10)) {
        notes.push(`警告：显式移动 ${em.cluster_id} 后可能靠近或超出图框边界`);
      }
      moves.push({
        cluster_id: cl.id,
        dx,
        dy,
        before_bbox: cl.contentBBox,
        after_bbox: after,
        reason: '显式指定刚体平移',
      });
    }
    return { ok: true, sheet_overflow: false, moves, used_gap: requestedGap, notes };
  }

  // Reorder if clusterOrder provided
  let ordered = [...clusters];
  if (Array.isArray(options.clusterOrder) && options.clusterOrder.length > 0) {
    const rank = new Map(options.clusterOrder.map((id, i) => [id.toLowerCase(), i]));
    ordered.sort((a, b) => {
      const ra = rank.get(a.id.toLowerCase()) ?? 9999;
      const rb = rank.get(b.id.toLowerCase()) ?? 9999;
      return ra - rb;
    });
  }

  if (options.mode === 'home_only') {
    // Identify valid stationary clusters vs violating clusters (out-of-sheet / hit title block / overlapping)
    const framedBoxes = new Map<string, BBox>();
    for (const c of ordered) {
      framedBoxes.set(c.id, framedClusterBBox(c.contentBBox, padSide, padTop));
    }

    const badIds = new Set<string>();
    for (const c of ordered) {
      const fb = framedBoxes.get(c.id)!;
      if (!isRectValidInSheet(fb, safeArea, 10)) {
        badIds.add(c.id);
      }
    }
    for (let i = 0; i < ordered.length; i++) {
      for (let j = i + 1; j < ordered.length; j++) {
        const a = ordered[i];
        const b = ordered[j];
        if (bboxesOverlap(expandBBox(a.contentBBox, 20), expandBBox(b.contentBBox, 20))) {
          badIds.add(b.id);
        }
      }
    }

    if (badIds.size === 0) {
      return {
        ok: true,
        sheet_overflow: false,
        moves: [],
        used_gap: requestedGap,
        notes: ['全部模块均在安全图框内且无重叠，无需出页归位。'],
      };
    }

    // Try minimal-disturbance homing for ONLY the bad clusters around stationary ones
    const stationaryBoxes: BBox[] = ordered
      .filter((c) => !badIds.has(c.id))
      .map((c) => framedBoxes.get(c.id)!);

    const db = safeArea.drawable_bbox ?? { minX: 25, minY: 25, maxX: 1140, maxY: 800 };
    const minimalMoves: PlannedClusterMove[] = [];
    let minimalOk = true;

    for (const c of ordered.filter((x) => badIds.has(x.id))) {
      const fb = framedBoxes.get(c.id)!;
      const w = fb.maxX - fb.minX;
      const h = fb.maxY - fb.minY;
      const origCx = (fb.minX + fb.maxX) / 2;
      const origCy = (fb.minY + fb.maxY) / 2;

      let bestCand: { dx: number; dy: number; dist: number; afterFramed: BBox } | undefined;
      const step = 30;
      for (let y = snapGrid(db.maxY - 15, 10); y - h >= db.minY + 15; y -= step) {
        for (let x = snapGrid(db.minX + 15, 10); x + w <= db.maxX - 15; x += step) {
          const dx = snapGrid(x - fb.minX, 10);
          const dy = snapGrid(y - fb.maxY, 10);
          const candFramed = shiftBBox(fb, dx, dy);
          if (!isRectValidInSheet(candFramed, safeArea, 10)) continue;
          const collides = stationaryBoxes.some((sb) =>
            bboxesOverlap(expandBBox(candFramed, 25), sb),
          );
          if (collides) continue;
          const cx = (candFramed.minX + candFramed.maxX) / 2;
          const cy = (candFramed.minY + candFramed.maxY) / 2;
          const dist = Math.hypot(cx - origCx, cy - origCy);
          if (!bestCand || dist < bestCand.dist) {
            bestCand = { dx, dy, dist, afterFramed: candFramed };
          }
        }
      }

      if (!bestCand) {
        minimalOk = false;
        break;
      }
      stationaryBoxes.push(bestCand.afterFramed);
      minimalMoves.push({
        cluster_id: c.id,
        dx: bestCand.dx,
        dy: bestCand.dy,
        before_bbox: c.contentBBox,
        after_bbox: shiftBBox(c.contentBBox, bestCand.dx, bestCand.dy),
        reason: '出页/撞标题栏/重叠模块刚体归位',
      });
    }

    if (minimalOk) {
      return {
        ok: true,
        sheet_overflow: false,
        moves: minimalMoves,
        used_gap: requestedGap,
        notes: [`已对 ${minimalMoves.length} 个越界或碰撞模块规划最小扰动刚体归位。`],
      };
    }

    // Fall through to full reflow check if stationary layout left no slot
    notes.push('局部空位不足以直接塞回越界模块，已尝试全页宽松重排测算。');
  }

  // Full reflow mode: try generous gap first, step down gently before declaring overflow
  const gapCandidates = Array.from(new Set([requestedGap, 90, 65, 45])).filter(
    (g) => g <= requestedGap,
  );
  for (const gap of gapCandidates) {
    const packed = packRowsInSheet(ordered, safeArea, gap, padSide, padTop);
    if (packed.fits) {
      const moves: PlannedClusterMove[] = [];
      for (const c of ordered) {
        const p = packed.placements.get(c.id);
        if (!p) continue;
        if (p.dx === 0 && p.dy === 0) continue;
        moves.push({
          cluster_id: c.id,
          dx: p.dx,
          dy: p.dy,
          before_bbox: c.contentBBox,
          after_bbox: p.after,
          reason: options.mode === 'reflow' ? `整页宽松版面重排 (gap=${gap})` : `整页联动归位 (gap=${gap})`,
        });
      }
      if (gap < requestedGap) {
        notes.push(`按默认间距 ${requestedGap} 较紧凑，已自适应调整至 ${gap} 以完整容纳入当前 ${safeArea.page_size ?? 'A4'} 图幅。`);
      }
      return {
        ok: true,
        sheet_overflow: false,
        moves,
        used_gap: gap,
        notes,
      };
    }
  }

  // Genuine sheet overflow — NEVER cram/overlap!
  const suggestedSize = suggestSheetSizeForClusters(ordered, Math.max(80, requestedGap), padSide, padTop);
  // Suggest splitting out trailing/peripheral clusters until remaining clusters fit
  const splitCandidates: string[] = [];
  const remaining = [...ordered];
  while (remaining.length > 1) {
    const popped = remaining.pop()!;
    splitCandidates.push(popped.id);
    if (packRowsInSheet(remaining, safeArea, 80, padSide, padTop).fits) {
      break;
    }
  }

  return {
    ok: false,
    sheet_overflow: true,
    moves: [],
    used_gap: requestedGap,
    suggested_sheet_size: suggestedSize,
    suggested_split_clusters: splitCandidates,
    notes: [
      `当前图幅 (${safeArea.page_size ?? 'A4'}) 无法在不叠图的前提下容纳本页全部 ${ordered.length} 个模块。`,
      `建议方案 A：将图幅放大至 ${suggestedSize}；`,
      `建议方案 B：将外设/独立模块 [${splitCandidates.join(', ')}] 拆分至新原理图页。`,
    ],
  };
}

// ============================================================================
// Blueprint vs Live Netlist Diff
// ============================================================================

export interface BlueprintDiffResult {
  modules_checked: number;
  missing_components: Array<{ task_id: string; ref: string; part?: string; value?: string }>;
  dnp_mismatches: Array<{ task_id: string; ref: string; expected_dnp: boolean; actual_dnp: boolean }>;
  net_issues: Array<{
    task_id: string;
    blueprint_net: string;
    kind: 'disconnected' | 'split' | 'shorted';
    detail: string;
  }>;
}

export function compareBlueprintsWithNetlist(
  blueprints: BlueprintModuleRef[],
  netlist: ParsedNetlist,
): BlueprintDiffResult {
  const compByRef = new Map(netlist.components.map((c) => [c.designator.trim().toUpperCase(), c]));
  const pinToLiveNet = new Map<string, string>();
  for (const c of netlist.components) {
    const des = c.designator.trim().toUpperCase();
    for (const p of c.pins) {
      pinToLiveNet.set(`${des}.${p.number.trim().toUpperCase()}`, p.net.trim());
    }
  }

  const missing_components: BlueprintDiffResult['missing_components'] = [];
  const dnp_mismatches: BlueprintDiffResult['dnp_mismatches'] = [];
  const net_issues: BlueprintDiffResult['net_issues'] = [];

  for (const bm of blueprints) {
    const dnpRefs = new Set<string>();
    for (const comp of bm.circuit.components) {
      const refUp = comp.ref.trim().toUpperCase();
      if (comp.dnp) dnpRefs.add(refUp);
      const live = compByRef.get(refUp);
      if (!live) {
        missing_components.push({
          task_id: bm.taskId,
          ref: comp.ref,
          part: comp.part,
          value: comp.value,
        });
        continue;
      }
      if (Boolean(comp.dnp) !== Boolean(live.dnp)) {
        dnp_mismatches.push({
          task_id: bm.taskId,
          ref: comp.ref,
          expected_dnp: Boolean(comp.dnp),
          actual_dnp: Boolean(live.dnp),
        });
      }
    }

    // Check net connectivity (equivalence-class based so auto-named internal nets pass cleanly)
    const liveNetToBpNets = new Map<string, Set<string>>();
    for (const [bpNet, pinSpecs] of Object.entries(bm.circuit.nets ?? {})) {
      const activeSpecs = pinSpecs
        .map((s) => s.trim().toUpperCase())
        .filter((s) => {
          const ref = s.split('.')[0];
          return ref && !dnpRefs.has(ref) && compByRef.has(ref);
        });
      if (activeSpecs.length < 2) continue;

      const observedNets = new Map<string, string[]>();
      const unconnected: string[] = [];
      for (const spec of activeSpecs) {
        const ln = pinToLiveNet.get(spec);
        if (!ln) {
          unconnected.push(spec);
        } else {
          let arr = observedNets.get(ln);
          if (!arr) {
            arr = [];
            observedNets.set(ln, arr);
          }
          arr.push(spec);
        }
      }

      if (unconnected.length > 0) {
        net_issues.push({
          task_id: bm.taskId,
          blueprint_net: bpNet,
          kind: 'disconnected',
          detail: `引脚未连接任何网络: ${unconnected.join(', ')}`,
        });
      }
      if (observedNets.size > 1) {
        const groups = Array.from(observedNets.entries())
          .map(([n, ps]) => `${n}[${ps.join(',')}]`)
          .join(' vs ');
        net_issues.push({
          task_id: bm.taskId,
          blueprint_net: bpNet,
          kind: 'split',
          detail: `预期同网引脚分散在多个网络中: ${groups}`,
        });
      } else if (observedNets.size === 1) {
        const onlyLiveNet = Array.from(observedNets.keys())[0];
        let bpSet = liveNetToBpNets.get(onlyLiveNet);
        if (!bpSet) {
          bpSet = new Set();
          liveNetToBpNets.set(onlyLiveNet, bpSet);
        }
        bpSet.add(bpNet);
      }
    }

    for (const [liveNet, bpSet] of liveNetToBpNets.entries()) {
      if (bpSet.size > 1) {
        net_issues.push({
          task_id: bm.taskId,
          blueprint_net: Array.from(bpSet).join(' + '),
          kind: 'shorted',
          detail: `蓝图中彼此独立的多条网络在原理图上被短接到同一网络 "${liveNet}"！`,
        });
      }
    }
  }

  return {
    modules_checked: blueprints.length,
    missing_components,
    dnp_mismatches,
    net_issues,
  };
}

// ============================================================================
// Workspace Blueprint Loader
// ============================================================================

async function loadWorkspaceBlueprints(cwd?: string): Promise<BlueprintModuleRef[]> {
  if (!cwd) return [];
  const modsDir = path.join(cwd, '.eda-agent', 'modules');
  const planPath = path.join(cwd, '.eda-agent', 'plan.yaml');
  const titleByTaskId = new Map<string, string>();
  try {
    const rawPlan = await fs.readFile(planPath, 'utf8');
    const plan: PlanYaml = parsePlanYaml(rawPlan);
    for (const t of plan.tasks) {
      titleByTaskId.set(t.id, t.title);
    }
  } catch {
    // Optional: projects without plan.yaml are fully supported
  }

  let entries: string[];
  try {
    entries = await fs.readdir(modsDir);
  } catch {
    return [];
  }

  const out: BlueprintModuleRef[] = [];
  for (const name of entries) {
    const circuitPath = path.join(modsDir, name, 'circuit.yaml');
    try {
      const text = await fs.readFile(circuitPath, 'utf8');
      const circuit = parseCircuitYaml(text);
      out.push({
        taskId: circuit.task_id || name,
        module: circuit.module || name,
        title: titleByTaskId.get(circuit.task_id || name),
        refs: circuit.components.map((c) => c.ref),
        circuit,
      });
    } catch {
      // Skip incomplete or malformed directories
    }
  }
  return out;
}

// ============================================================================
// Live Page Snapshot Collector
// ============================================================================

interface CollectedPagePrimitives {
  pageName: string;
  pageUuid: string;
  pageInfo: Record<string, unknown> | null;
  safeArea: SheetSafeArea;
  rawComps: Array<Record<string, unknown>>;
  obstacles: PlacedObstacle[];
  allPins: PinLocation[];
  wires: PageWireItem[];
  flagsAndPorts: PageFlagPortItem[];
  rectangles: PageRectItem[];
  texts: PageTextItem[];
  polygons: PagePolygonItem[];
  standaloneNetLabels: Array<{ primitiveId: string; x: number; y: number; text: string }>;
}

async function collectFullPagePrimitives(
  bridge: EdaBridge,
  pageInfo: Record<string, unknown> | null,
  pageName: string,
  pageUuid: string,
): Promise<CollectedPagePrimitives> {
  const [geomCtx, rawWiresRes, rawRectsRes, rawTextsRes, rawPolysRes, rawAttrsRes] =
    await Promise.all([
      collectPageGeometryContext(bridge),
      bridge.callEda('sch_PrimitiveWire.getAll', [], 10000).catch(() => []),
      bridge.callEda('sch_PrimitiveRectangle.getAll', [], 8000).catch(() => []),
      bridge.callEda('sch_PrimitiveText.getAll', [], 8000).catch(() => []),
      bridge.callEda('sch_PrimitivePolygon.getAll', [], 8000).catch(() => []),
      bridge.callEda('sch_PrimitiveAttribute.getAll', [], 8000).catch(() => []),
    ]);

  const rawWires = Array.isArray(rawWiresRes) ? (rawWiresRes as Array<Record<string, unknown>>) : [];
  const wires: PageWireItem[] = [];
  for (const w of rawWires) {
    const pid = str(w.primitiveId);
    if (!pid) continue;
    const segments = extractRawWireSegments(w.line);
    wires.push({
      primitiveId: pid,
      net: str(w.net),
      rawLine: w.line,
      segments,
      bbox: segmentListBBox(segments),
    });
  }

  const flagsAndPorts: PageFlagPortItem[] = [];
  for (const c of geomCtx.rawComps) {
    const cType = str(c.componentType);
    if (cType === 'part' || cType === 'sheet') continue;
    const pid = str(c.primitiveId);
    if (!pid) continue;
    const x = roundHalf(Number(c.x ?? 0));
    const y = roundHalf(Number(c.y ?? 0));
    const rot = normalizeRotation90(Number(c.rotation ?? 0));
    const net = str(c.net);
    const compSub = c.component && typeof c.component === 'object' ? (c.component as Record<string, unknown>) : undefined;
    const compName = str(compSub?.name || c.name);

    if (cType === 'netflag') {
      const kind = classifyPowerOrGroundNet(net) ?? (compName.toLowerCase().includes('ground') ? 'GND' : 'VCC');
      const bbox = estimateFlagBBox(kind, rot, x, y);
      flagsAndPorts.push({
        primitiveId: pid,
        kind: 'netflag',
        componentName: compName,
        net,
        x,
        y,
        rotation: rot,
        bbox,
      });
    } else if (cType === 'netport') {
      const wireDir = inferPortWireDir(compName, rot);
      const low = compName.toLowerCase();
      const direction: 'IN' | 'OUT' | 'BI' = low.includes('in')
        ? 'IN'
        : low.includes('out')
          ? 'OUT'
          : 'BI';
      const bbox = estimatePortBBox(wireDir, x, y);
      flagsAndPorts.push({
        primitiveId: pid,
        kind: 'netport',
        componentName: compName,
        net,
        direction,
        x,
        y,
        rotation: rot,
        bbox,
      });
    } else {
      flagsAndPorts.push({
        primitiveId: pid,
        kind: 'other',
        componentName: compName || cType,
        net,
        x,
        y,
        rotation: rot,
        bbox: { minX: x - 12, minY: y - 12, maxX: x + 12, maxY: y + 12 },
      });
    }
  }

  const rawRects = Array.isArray(rawRectsRes) ? (rawRectsRes as Array<Record<string, unknown>>) : [];
  const rectangles: PageRectItem[] = [];
  for (const r of rawRects) {
    const pid = str(r.primitiveId);
    const tx = Number(r.topLeftX);
    const ty = Number(r.topLeftY);
    const rw = Number(r.width);
    const rh = Number(r.height);
    if (!pid || !Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
    rectangles.push({
      primitiveId: pid,
      topLeftX: roundHalf(tx),
      topLeftY: roundHalf(ty),
      width: roundHalf(rw),
      height: roundHalf(rh),
      bbox: {
        minX: roundHalf(tx),
        minY: roundHalf(ty - rh),
        maxX: roundHalf(tx + rw),
        maxY: roundHalf(ty),
      },
    });
  }

  const rawTexts = Array.isArray(rawTextsRes) ? (rawTextsRes as Array<Record<string, unknown>>) : [];
  const texts: PageTextItem[] = [];
  for (const t of rawTexts) {
    const pid = str(t.primitiveId);
    const x = Number(t.x);
    const y = Number(t.y);
    const content = str(t.content);
    if (!pid || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    const fontSize = Number.isFinite(Number(t.fontSize)) && Number(t.fontSize) > 0 ? Number(t.fontSize) : 10;
    texts.push({
      primitiveId: pid,
      content,
      x: roundHalf(x),
      y: roundHalf(y),
      fontSize,
      bbox: estimateTextBBox(x, y, content, fontSize),
    });
  }

  const rawPolys = Array.isArray(rawPolysRes) ? (rawPolysRes as Array<Record<string, unknown>>) : [];
  const polygons: PagePolygonItem[] = [];
  for (const p of rawPolys) {
    const pid = str(p.primitiveId);
    if (!pid) continue;
    const segs = extractRawWireSegments(p.line);
    polygons.push({
      primitiveId: pid,
      rawLine: p.line,
      bbox: segmentListBBox(segs),
    });
  }

  const rawAttrs = Array.isArray(rawAttrsRes) ? (rawAttrsRes as Array<Record<string, unknown>>) : [];
  const standaloneNetLabels: Array<{ primitiveId: string; x: number; y: number; text: string }> = [];
  for (const a of rawAttrs) {
    const pid = str(a.primitiveId);
    const parentPid = str(a.parentPrimitiveId);
    const key = str(a.key).toLowerCase();
    const x = Number(a.x);
    const y = Number(a.y);
    if (!pid || parentPid || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (key.includes('net') || str(a.primitiveType).toLowerCase().includes('netlabel')) {
      standaloneNetLabels.push({ primitiveId: pid, x: roundHalf(x), y: roundHalf(y), text: str(a.value) });
    }
  }

  const occupiedBBox = mergeBBoxes([
    ...geomCtx.obstacles.map((o) => o.fullBBox),
    ...wires.map((w) => w.bbox).filter((b): b is BBox => Boolean(b)),
    ...flagsAndPorts.map((f) => f.bbox),
  ]);
  const safeArea = await computeSheetSafeAreaLive(bridge, geomCtx.rawComps, pageInfo, occupiedBBox);

  return {
    pageName,
    pageUuid,
    pageInfo,
    safeArea,
    rawComps: geomCtx.rawComps,
    obstacles: geomCtx.obstacles,
    allPins: geomCtx.allPins,
    wires,
    flagsAndPorts,
    rectangles,
    texts,
    polygons,
    standaloneNetLabels,
  };
}

// ============================================================================
// Page Geometry Diagnostic Helper
// ============================================================================

function inspectPageGeometry(
  page: CollectedPagePrimitives,
  discovery: ClusterDiscoveryResult,
  gridMode: 'auto' | 5 | 10,
) {
  const outOfSheetClusters: Array<{
    cluster_id: string;
    refs: string[];
    reason: string;
    bbox: BBox;
  }> = [];

  for (const cl of discovery.clusters) {
    if (!page.safeArea.has_sheet || !page.safeArea.drawable_bbox) continue;
    const db = page.safeArea.drawable_bbox;
    const b = cl.contentBBox;
    const reasons: string[] = [];
    if (b.minX < db.minX) reasons.push(`超左边界 (${b.minX} < ${db.minX})`);
    if (b.maxX > db.maxX) reasons.push(`超右边界 (${b.maxX} > ${db.maxX})`);
    if (b.minY < db.minY) reasons.push(`超底边界 (${b.minY} < ${db.minY})`);
    if (b.maxY > db.maxY) reasons.push(`超顶边界 (${b.maxY} > ${db.maxY})`);
    if (page.safeArea.title_block_bbox && bboxesOverlap(b, page.safeArea.title_block_bbox)) {
      reasons.push('侵入右下角标题栏');
    }
    if (reasons.length > 0) {
      outOfSheetClusters.push({
        cluster_id: cl.id,
        refs: cl.refs,
        reason: reasons.join('；'),
        bbox: b,
      });
    }
  }

  // Pin-first grid diagnostics per cluster
  const offGridClusters: Array<{
    cluster_id: string;
    recommended_dx: number;
    recommended_dy: number;
    off_grid_pins: number;
    effective_grid: string;
  }> = [];

  for (const cl of discovery.clusters) {
    const plan = computePinFirstGridOffset(cl.pins, gridMode);
    if (plan.offGridPinCountBefore > 0 || plan.dx !== 0 || plan.dy !== 0) {
      offGridClusters.push({
        cluster_id: cl.id,
        recommended_dx: plan.dx,
        recommended_dy: plan.dy,
        off_grid_pins: plan.offGridPinCountBefore,
        effective_grid: `${plan.effectiveGridX}/${plan.effectiveGridY}`,
      });
    }
  }

  // Inter-cluster overlaps & tight spacing
  const clusterSpacingIssues: Array<{
    pair: [string, string];
    gap: number;
    severity: 'overlap' | 'tight';
  }> = [];
  for (let i = 0; i < discovery.clusters.length; i++) {
    for (let j = i + 1; j < discovery.clusters.length; j++) {
      const a = discovery.clusters[i];
      const b = discovery.clusters[j];
      const g = bboxGap(a.contentBBox, b.contentBBox);
      if (g.dist <= 0) {
        clusterSpacingIssues.push({ pair: [a.id, b.id], gap: g.dist, severity: 'overlap' });
      } else if (g.dist < 80) {
        clusterSpacingIssues.push({ pair: [a.id, b.id], gap: g.dist, severity: 'tight' });
      }
    }
  }

  // Component body collisions
  const componentCollisions = analyzeLayoutCollisions(page.obstacles, page.safeArea);

  // Style warnings: upside-down VCC/GND, vertical labeled wires, text-over-body, missing frames
  const styleWarnings: string[] = [];
  for (const fp of page.flagsAndPorts) {
    if (fp.kind !== 'netflag') continue;
    const powerKind = classifyPowerOrGroundNet(fp.net);
    if (powerKind === 'VCC' && fp.rotation === 180) {
      styleWarnings.push(`电源旗标 ${fp.net} (${fp.primitiveId}) 在 (${fp.x},${fp.y}) 朝下倒置，建议遵守「上正下负」`);
    }
    if ((powerKind === 'GND' || powerKind === 'AGND' || powerKind === 'PGND') && fp.rotation === 180) {
      styleWarnings.push(`地旗标 ${fp.net} (${fp.primitiveId}) 在 (${fp.x},${fp.y}) 朝上倒置，建议遵守「上正下负」`);
    }
  }
  for (const w of page.wires) {
    if (!w.net || AUTO_NET_RE.test(w.net) || w.segments.length === 0) continue;
    const allVertical = w.segments.every(([a, b]) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) > 5);
    if (allVertical) {
      styleWarnings.push(`带名导线 "${w.net}" (${w.primitiveId}) 为纯竖线，易触发 90° 竖排遮挡标签`);
    }
  }
  for (const txt of page.texts) {
    for (const obs of page.obstacles) {
      if (bboxesOverlap(txt.bbox, obs.bodyBBox)) {
        styleWarnings.push(`文字 "${txt.content.slice(0, 20)}" 与器件 ${obs.ref} 本体叠压`);
        break;
      }
    }
  }
  const unframedClusters = discovery.clusters.filter((c) => c.rectIds.length === 0).map((c) => c.id);
  if (unframedClusters.length > 0 && discovery.clusters.length > 0) {
    styleWarnings.push(`以下模块尚无外框与说明标注: ${unframedClusters.join(', ')}`);
  }

  // Check if current sheet fits all clusters comfortably
  const reflowPreview = planHomingAndReflow(
    discovery.clusters.map((c) => ({ id: c.id, title: c.title, contentBBox: c.contentBBox })),
    page.safeArea,
    { mode: 'reflow', moduleGap: 110 },
  );

  return {
    sheet_size: page.safeArea.page_size ?? 'UNKNOWN',
    drawable_bbox: page.safeArea.drawable_bbox,
    title_block_bbox: page.safeArea.title_block_bbox,
    occupied_bbox: page.safeArea.occupied_bbox,
    sheet_overflow: reflowPreview.sheet_overflow,
    ...(reflowPreview.suggested_sheet_size ? { suggested_sheet_size: reflowPreview.suggested_sheet_size } : {}),
    ...(reflowPreview.suggested_split_clusters ? { suggested_split_clusters: reflowPreview.suggested_split_clusters } : {}),
    cluster_count: discovery.clusters.length,
    clusters: discovery.clusters.map((c) => ({
      id: c.id,
      title: c.title,
      refs: c.refs,
      wire_count: c.wireIds.length,
      flag_port_count: c.flagPortIds.length,
      has_frame: c.rectIds.length > 0,
      content_bbox: c.contentBBox,
    })),
    out_of_sheet: outOfSheetClusters,
    off_grid: offGridClusters,
    cluster_spacing_issues: clusterSpacingIssues,
    component_warnings: componentCollisions,
    orphan_wire_ids: discovery.orphanWires.map((w) => w.primitiveId),
    orphan_rect_ids: discovery.orphanRects.map((r) => r.primitiveId),
    bridge_wire_warnings: discovery.bridgeWireWarnings,
    style_warnings: styleWarnings,
  };
}

// ============================================================================
// Public Tool 1: auditSchematic (Read-Only Comprehensive Page / Project Audit)
// ============================================================================

export interface AuditSchematicInput {
  scope?: 'page' | 'project';
  page?: string;
  grid?: 'auto' | 5 | 10;
  compare_blueprints?: boolean;
  run_drc?: boolean;
  cwd?: string;
}

export async function auditSchematic(bridge: EdaBridge, input: AuditSchematicInput = {}) {
  const scope = input.scope === 'project' ? 'project' : 'page';
  const gridMode: 'auto' | 5 | 10 = input.grid === 5 || input.grid === 10 ? input.grid : 'auto';
  const compareBlueprints = input.compare_blueprints !== false;
  const shouldRunDrc = input.run_drc !== false;

  const blueprints = compareBlueprints ? await loadWorkspaceBlueprints(input.cwd) : [];

  // Remember original active tab so we can restore it after scanning multiple pages
  let originalDocUuid = '';
  try {
    const curDoc = (await bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 5000)) as
      | Record<string, unknown>
      | undefined;
    originalDocUuid = str(curDoc?.uuid);
  } catch {
    /* ignore */
  }

  const pageReports: Array<{
    page: string;
    page_uuid: string;
    geometry: ReturnType<typeof inspectPageGeometry>;
  }> = [];

  // Track NetPorts across visited pages for cross-page orphan port detection
  const portOccurrences = new Map<
    string,
    Array<{ page: string; direction: string; primitiveId: string; x: number; y: number }>
  >();

  try {
    if (scope === 'page') {
      const target = await ensureTargetSchematicPage(bridge, input.page);
      if (!target.ok) return { ok: false, error: target.error };
      const pageData = await collectFullPagePrimitives(
        bridge,
        target.pageInfo ?? null,
        target.pageName || 'CurrentPage',
        target.pageUuid || '',
      );
      const discovery = discoverClusters({
        obstacles: pageData.obstacles,
        pins: pageData.allPins,
        wires: pageData.wires,
        flagsAndPorts: pageData.flagsAndPorts,
        rectangles: pageData.rectangles,
        texts: pageData.texts,
        polygons: pageData.polygons,
        blueprintModules: blueprints,
      });
      for (const fp of pageData.flagsAndPorts) {
        if (fp.kind !== 'netport' || !fp.net) continue;
        const key = fp.net.toUpperCase();
        const arr = portOccurrences.get(key) ?? [];
        arr.push({
          page: pageData.pageName,
          direction: fp.direction ?? 'BI',
          primitiveId: fp.primitiveId,
          x: fp.x,
          y: fp.y,
        });
        portOccurrences.set(key, arr);
      }
      pageReports.push({
        page: pageData.pageName,
        page_uuid: pageData.pageUuid,
        geometry: inspectPageGeometry(pageData, discovery, gridMode),
      });
    } else {
      // Project scope: visit all schematic pages cleanly
      const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
        | Array<Record<string, unknown>>
        | undefined;
      const pages = Array.isArray(rawPages) ? rawPages : [];
      if (pages.length === 0) {
        return { ok: false, error: '当前工程未找到任何原理图页' };
      }

      for (const pInfo of pages) {
        const pUuid = str(pInfo.uuid);
        const pName = str(pInfo.name) || pUuid;
        const sw = await ensureTargetSchematicPage(bridge, pUuid || pName);
        if (!sw.ok) continue;
        const pageData = await collectFullPagePrimitives(bridge, pInfo, pName, pUuid);
        const discovery = discoverClusters({
          obstacles: pageData.obstacles,
          pins: pageData.allPins,
          wires: pageData.wires,
          flagsAndPorts: pageData.flagsAndPorts,
          rectangles: pageData.rectangles,
          texts: pageData.texts,
          polygons: pageData.polygons,
          blueprintModules: blueprints,
        });
        for (const fp of pageData.flagsAndPorts) {
          if (fp.kind !== 'netport' || !fp.net) continue;
          const key = fp.net.toUpperCase();
          const arr = portOccurrences.get(key) ?? [];
          arr.push({
            page: pageData.pageName,
            direction: fp.direction ?? 'BI',
            primitiveId: fp.primitiveId,
            x: fp.x,
            y: fp.y,
          });
          portOccurrences.set(key, arr);
        }
        pageReports.push({
          page: pageData.pageName,
          page_uuid: pageData.pageUuid,
          geometry: inspectPageGeometry(pageData, discovery, gridMode),
        });
      }
    }
  } finally {
    if (originalDocUuid && scope === 'project') {
      try {
        await bridge.callEda('dmt_EditorControl.openDocument', [originalDocUuid], 8000);
      } catch {
        /* non-fatal */
      }
    }
  }

  // Electrical checks: global parsed netlist + DRC + blueprint diff
  let parsedNetlist: ParsedNetlist | null = null;
  let netlistError: string | undefined;
  try {
    parsedNetlist = await getParsedNetlist(bridge, true);
  } catch (err) {
    netlistError = err instanceof Error ? err.message : String(err);
  }

  const drc = shouldRunDrc ? await runDrcCheck(bridge, { strict: true }) : undefined;

  const singlePinNets: Array<{ net: string; pin: string; suggestion?: string }> = [];
  const allNetNames = parsedNetlist ? Array.from(parsedNetlist.nets.keys()) : [];
  if (parsedNetlist) {
    for (const [netName, netPins] of parsedNetlist.nets.entries()) {
      if (AUTO_NET_RE.test(netName)) continue;
      if (INTENTIONAL_SINGLE_PIN_RE.test(netName)) continue;
      const activePins = netPins.filter((p) => !p.dnp);
      if (activePins.length === 1) {
        const only = activePins[0];
        if (INTENTIONAL_SINGLE_PIN_RE.test(only.pinName)) continue;
        singlePinNets.push({
          net: netName,
          pin: `${only.designator}.${only.pin}${only.pinName ? `(${only.pinName})` : ''}`,
          suggestion: findSimilarNetName(netName, allNetNames, 2),
        });
      }
    }
  }

  // Dangling NetPorts (only check globally or warn clearly when scope === 'project'; on 'page' check against full netlist!)
  const danglingPorts: Array<{
    net: string;
    page: string;
    direction: string;
    suggestion?: string;
  }> = [];
  for (const [netUp, occs] of portOccurrences.entries()) {
    if (occs.length === 1) {
      // On single-page scope, verify against full-project netlist: if net has >= 2 pins across project, it's NOT dangling!
      const livePins = parsedNetlist
        ? Array.from(parsedNetlist.nets.entries()).find(([n]) => n.toUpperCase() === netUp)?.[1]
        : undefined;
      const activeCount = livePins ? livePins.filter((p) => !p.dnp).length : 0;
      if (scope === 'project' || activeCount <= 1) {
        danglingPorts.push({
          net: netUp,
          page: occs[0].page,
          direction: occs[0].direction,
          suggestion: findSimilarNetName(netUp, allNetNames, 2),
        });
      }
    }
  }

  const blueprintDiff =
    compareBlueprints && parsedNetlist && blueprints.length > 0
      ? compareBlueprintsWithNetlist(blueprints, parsedNetlist)
      : undefined;

  // Summarize key counts for crisp decision-making
  const totalOutOfSheet = pageReports.reduce((s, r) => s + r.geometry.out_of_sheet.length, 0);
  const totalOffGrid = pageReports.reduce((s, r) => s + r.geometry.off_grid.length, 0);
  const totalOverlaps = pageReports.reduce(
    (s, r) => s + r.geometry.cluster_spacing_issues.filter((x) => x.severity === 'overlap').length,
    0,
  );
  const totalOrphanWires = pageReports.reduce((s, r) => s + r.geometry.orphan_wire_ids.length, 0);
  const anyOverflow = pageReports.some((r) => r.geometry.sheet_overflow);

  const drcErrors = drc && 'error_count' in drc ? (drc.error_count ?? 0) : 0;
  const drcWarnings = drc && 'warning_count' in drc ? (drc.warning_count ?? 0) : 0;
  const bpHardIssues =
    (blueprintDiff?.missing_components.length ?? 0) + (blueprintDiff?.net_issues.length ?? 0);

  const recommendedTidyOps: string[] = [];
  if (totalOutOfSheet > 0 || totalOverlaps > 0) recommendedTidyOps.push('home_to_sheet');
  if (totalOverlaps > 0) recommendedTidyOps.push('reflow_modules');
  if (totalOffGrid > 0) recommendedTidyOps.push('snap_grid');
  if (totalOrphanWires > 0) recommendedTidyOps.push('clean_orphan_wires');
  if (pageReports.some((r) => r.geometry.clusters.some((c) => !c.has_frame))) {
    recommendedTidyOps.push('sync_frames');
  }

  return {
    ok: true,
    scope,
    pages_audited: pageReports.length,
    summary: {
      drc_errors: drcErrors,
      drc_warnings: drcWarnings,
      blueprint_hard_issues: bpHardIssues,
      dangling_ports: danglingPorts.length,
      single_pin_nets: singlePinNets.length,
      out_of_sheet_clusters: totalOutOfSheet,
      off_grid_clusters: totalOffGrid,
      overlapping_cluster_pairs: totalOverlaps,
      orphan_wires: totalOrphanWires,
      sheet_overflow: anyOverflow,
      recommended_tidy_ops: recommendedTidyOps,
    },
    pages: pageReports,
    electrical: {
      ...(netlistError ? { netlist_error: netlistError } : {}),
      drc,
      dangling_ports: danglingPorts,
      single_pin_nets: singlePinNets.slice(0, 40),
      ...(blueprintDiff ? { blueprint_diff: blueprintDiff } : {}),
    },
  };
}

// ============================================================================
// Public Tool 2: tidySchematic (Topology-Preserving Geometric Engine + Rollback)
// ============================================================================

export type TidyOperation =
  | 'home_to_sheet'
  | 'reflow_modules'
  | 'snap_grid'
  | 'sync_frames'
  | 'clean_orphan_wires';

export interface TidySchematicInput {
  target_page?: string;
  operations?: TidyOperation[];
  dry_run?: boolean;
  grid?: 'auto' | 5 | 10;
  module_gap?: number;
  cluster_order?: string[];
  explicit_moves?: Array<{ cluster_id: string; dx: number; dy: number }>;
  frame_descriptions?: Record<string, { title?: string; description?: string; color?: string }>;
  verify_netlist?: boolean;
  auto_rollback?: boolean;
  cwd?: string;
}

interface CanvasRollbackSnapshot {
  comps: Array<{ pid: string; x: number; y: number }>;
  wires: Array<{ pid: string; line: unknown }>;
  texts: Array<{ pid: string; x: number; y: number }>;
  rects: Array<{ pid: string; topLeftX: number; topLeftY: number; width: number; height: number }>;
  polys: Array<{ pid: string; line: unknown }>;
  attrs: Array<{ pid: string; x: number; y: number }>;
  createdRectIds: string[];
  createdTextIds: string[];
  deletedWires: Array<{ line: unknown; net: string }>;
}

async function restoreCanvasSnapshot(bridge: EdaBridge, snap: CanvasRollbackSnapshot): Promise<void> {
  if (snap.createdRectIds.length > 0) {
    await bridge.callEda('sch_PrimitiveRectangle.delete', [snap.createdRectIds], 8000).catch(() => {});
  }
  if (snap.createdTextIds.length > 0) {
    await bridge.callEda('sch_PrimitiveText.delete', [snap.createdTextIds], 8000).catch(() => {});
  }
  for (const dw of snap.deletedWires) {
    await bridge.callEda('sch_PrimitiveWire.create', [dw.line, dw.net || undefined], 6000).catch(() => {});
  }
  for (const c of snap.comps) {
    await bridge.callEda('sch_PrimitiveComponent.modify', [c.pid, { x: c.x, y: c.y }], 6000).catch(() => {});
  }
  for (const w of snap.wires) {
    await bridge.callEda('sch_PrimitiveWire.modify', [w.pid, { line: w.line }], 6000).catch(() => {});
  }
  for (const t of snap.texts) {
    await bridge.callEda('sch_PrimitiveText.modify', [t.pid, { x: t.x, y: t.y }], 6000).catch(() => {});
  }
  for (const r of snap.rects) {
    await bridge
      .callEda(
        'sch_PrimitiveRectangle.modify',
        [r.pid, { topLeftX: r.topLeftX, topLeftY: r.topLeftY, width: r.width, height: r.height }],
        6000,
      )
      .catch(() => {});
  }
  for (const p of snap.polys) {
    await bridge.callEda('sch_PrimitivePolygon.modify', [p.pid, { line: p.line }], 6000).catch(() => {});
  }
  for (const a of snap.attrs) {
    await bridge.callEda('sch_PrimitiveAttribute.modify', [a.pid, { x: a.x, y: a.y }], 6000).catch(() => {});
  }
  clearNetlistCache();
}

export async function tidySchematic(bridge: EdaBridge, input: TidySchematicInput = {}) {
  const ops: TidyOperation[] =
    Array.isArray(input.operations) && input.operations.length > 0
      ? input.operations
      : ['home_to_sheet', 'snap_grid'];
  const opSet = new Set<TidyOperation>(ops);
  const dryRun = input.dry_run === true;
  const gridMode: 'auto' | 5 | 10 = input.grid === 5 || input.grid === 10 ? input.grid : 'auto';
  const verifyNetlist = input.verify_netlist !== false;
  const autoRollback = input.auto_rollback !== false;

  const target = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!target.ok) return { ok: false, error: target.error };

  const blueprints = await loadWorkspaceBlueprints(input.cwd);
  const pageData = await collectFullPagePrimitives(
    bridge,
    target.pageInfo ?? null,
    target.pageName || 'CurrentPage',
    target.pageUuid || '',
  );
  const discovery = discoverClusters({
    obstacles: pageData.obstacles,
    pins: pageData.allPins,
    wires: pageData.wires,
    flagsAndPorts: pageData.flagsAndPorts,
    rectangles: pageData.rectangles,
    texts: pageData.texts,
    polygons: pageData.polygons,
    blueprintModules: blueprints,
  });

  // Accumulate per-cluster total rigid-body shift (dx, dy)
  const totalShift = new Map<string, { dx: number; dy: number; reasons: string[] }>();
  for (const cl of discovery.clusters) {
    totalShift.set(cl.id, { dx: 0, dy: 0, reasons: [] });
  }

  const notes: string[] = [...discovery.bridgeWireWarnings];

  // Phase 1: Pin-First Grid Alignment (cluster-coherent rigid snap)
  if (opSet.has('snap_grid')) {
    for (const cl of discovery.clusters) {
      const gp = computePinFirstGridOffset(cl.pins, gridMode);
      if (gp.dx !== 0 || gp.dy !== 0) {
        const entry = totalShift.get(cl.id)!;
        entry.dx = roundHalf(entry.dx + gp.dx);
        entry.dy = roundHalf(entry.dy + gp.dy);
        entry.reasons.push(
          `Pin-First 栅格对齐 (${gp.dx >= 0 ? '+' : ''}${gp.dx}, ${gp.dy >= 0 ? '+' : ''}${gp.dy}, grid=${gp.effectiveGridX}/${gp.effectiveGridY})`,
        );
      }
    }
  }

  // Phase 2: Out-of-Sheet Homing or Full Macro Reflow (using post-grid-snap bboxes)
  let overflowInfo: {
    sheet_overflow: boolean;
    suggested_sheet_size?: string;
    suggested_split_clusters?: string[];
  } = { sheet_overflow: false };

  if (opSet.has('reflow_modules') || opSet.has('home_to_sheet') || (input.explicit_moves?.length ?? 0) > 0) {
    const mode: 'home_only' | 'reflow' = opSet.has('reflow_modules') ? 'reflow' : 'home_only';
    const layoutBoxes: ClusterLayoutBox[] = discovery.clusters.map((cl) => {
      const sh = totalShift.get(cl.id)!;
      return {
        id: cl.id,
        title: cl.title,
        contentBBox: shiftBBox(cl.contentBBox, sh.dx, sh.dy),
      };
    });

    const plan = planHomingAndReflow(layoutBoxes, pageData.safeArea, {
      mode,
      moduleGap: input.module_gap,
      clusterOrder: input.cluster_order,
      explicitMoves: input.explicit_moves,
    });
    notes.push(...plan.notes);

    if (plan.sheet_overflow) {
      overflowInfo = {
        sheet_overflow: true,
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
      };
      // Do NOT cram! Return cleanly so audit agent can ask user via ask_user
      return {
        ok: false,
        dry_run: dryRun,
        page: pageData.pageName,
        sheet_size: pageData.safeArea.page_size,
        sheet_overflow: true,
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
        clusters: discovery.clusters.map((c) => ({
          id: c.id,
          refs: c.refs,
          content_bbox: c.contentBBox,
        })),
        notes,
        error: `当前图幅 (${pageData.safeArea.page_size ?? 'A4'}) 装不下本页全部模块，已拒绝叠图压缩；请调 ask_user 请用户选择放大图幅至 ${plan.suggested_sheet_size} 或拆分 [${(plan.suggested_split_clusters ?? []).join(', ')}] 至新页。`,
      };
    }

    for (const m of plan.moves) {
      const entry = totalShift.get(m.cluster_id);
      if (!entry) continue;
      entry.dx = roundHalf(entry.dx + m.dx);
      entry.dy = roundHalf(entry.dy + m.dy);
      entry.reasons.push(m.reason);
    }
  }

  // Build planned summary
  const plannedMoves = discovery.clusters
    .map((cl) => {
      const sh = totalShift.get(cl.id)!;
      return {
        cluster_id: cl.id,
        title: cl.title,
        refs: cl.refs,
        dx: sh.dx,
        dy: sh.dy,
        before_bbox: cl.contentBBox,
        after_bbox: shiftBBox(cl.contentBBox, sh.dx, sh.dy),
        reasons: sh.reasons,
      };
    })
    .filter((m) => m.dx !== 0 || m.dy !== 0);

  const orphanWireIdsToClean = opSet.has('clean_orphan_wires')
    ? discovery.orphanWires.map((w) => w.primitiveId)
    : [];

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      page: pageData.pageName,
      sheet_size: pageData.safeArea.page_size,
      ...overflowInfo,
      planned_moves: plannedMoves,
      will_sync_frames: opSet.has('sync_frames') ? discovery.clusters.length : 0,
      will_clean_orphan_wires: orphanWireIdsToClean.length,
      will_clean_orphan_rects: opSet.has('sync_frames') ? discovery.orphanRects.length : 0,
      notes,
    };
  }

  // ---- APPLY PHASE WITH NETLIST INVARIANCE GUARD & SNAPSHOT ROLLBACK ----

  let beforeFingerprint: NetlistFingerprint | null = null;
  if (verifyNetlist) {
    try {
      const nl = await getParsedNetlist(bridge, true);
      beforeFingerprint = computeNetlistFingerprint(nl);
    } catch (err) {
      notes.push(`前置网表快照获取失败（将跳过网表 Diff 门禁）: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const snapshot: CanvasRollbackSnapshot = {
    comps: [],
    wires: [],
    texts: [],
    rects: [],
    polys: [],
    attrs: [],
    createdRectIds: [],
    createdTextIds: [],
    deletedWires: [],
  };

  const rawCompByPid = new Map<string, Record<string, unknown>>();
  for (const c of pageData.rawComps) {
    const pid = str(c.primitiveId);
    if (pid) rawCompByPid.set(pid, c);
  }
  const wireByPid = new Map(pageData.wires.map((w) => [w.primitiveId, w]));
  const textByPid = new Map(pageData.texts.map((t) => [t.primitiveId, t]));
  const rectByPid = new Map(pageData.rectangles.map((r) => [r.primitiveId, r]));
  const polyByPid = new Map(pageData.polygons.map((p) => [p.primitiveId, p]));

  const modifyErrors: string[] = [];
  let movedComponents = 0;
  let movedWires = 0;
  let movedFlagsPorts = 0;

  try {
    // 1. Apply rigid-body translation per cluster
    for (const cl of discovery.clusters) {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) continue;

      // Move part components
      for (const pid of cl.componentIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        snapshot.comps.push({ pid, x: ox, y: oy });
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          8000,
        );
        if (!res) modifyErrors.push(`器件 ${pid} 平移返回空`);
        else movedComponents++;
      }

      // Move flags, ports, and symbols
      for (const pid of cl.flagPortIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        snapshot.comps.push({ pid, x: ox, y: oy });
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          8000,
        );
        if (!res) modifyErrors.push(`旗标/端口 ${pid} 平移返回空`);
        else movedFlagsPorts++;
      }

      // Move wires
      for (const wid of cl.wireIds) {
        const w = wireByPid.get(wid);
        if (!w) continue;
        snapshot.wires.push({ pid: wid, line: w.rawLine });
        const shiftedLine = shiftWireLine(w.rawLine, sh.dx, sh.dy);
        const res = await bridge.callEda('sch_PrimitiveWire.modify', [wid, { line: shiftedLine }], 8000);
        if (!res) modifyErrors.push(`导线 ${wid} 平移返回空`);
        else movedWires++;
      }

      // Move standalone net labels inside cluster bbox
      for (const attr of pageData.standaloneNetLabels) {
        if (bboxesOverlap(expandBBox(cl.contentBBox, 20), { minX: attr.x, minY: attr.y, maxX: attr.x, maxY: attr.y })) {
          snapshot.attrs.push({ pid: attr.primitiveId, x: attr.x, y: attr.y });
          await bridge
            .callEda(
              'sch_PrimitiveAttribute.modify',
              [attr.primitiveId, { x: roundHalf(attr.x + sh.dx), y: roundHalf(attr.y + sh.dy) }],
              6000,
            )
            .catch(() => {});
        }
      }

      // Move attached texts (if sync_frames will replace frame headers, skip moving old headers)
      const textIdsToMove = opSet.has('sync_frames')
        ? cl.textIds
        : [...cl.textIds, ...cl.frameHeaderTextIds];
      for (const tid of textIdsToMove) {
        const t = textByPid.get(tid);
        if (!t) continue;
        snapshot.texts.push({ pid: tid, x: t.x, y: t.y });
        await bridge
          .callEda(
            'sch_PrimitiveText.modify',
            [tid, { x: roundHalf(t.x + sh.dx), y: roundHalf(t.y + sh.dy) }],
            6000,
          )
          .catch(() => {});
      }

      // Move existing rectangles if NOT redrawing frames via sync_frames
      if (!opSet.has('sync_frames')) {
        for (const rid of cl.rectIds) {
          const r = rectByPid.get(rid);
          if (!r) continue;
          snapshot.rects.push({
            pid: rid,
            topLeftX: r.topLeftX,
            topLeftY: r.topLeftY,
            width: r.width,
            height: r.height,
          });
          await bridge
            .callEda(
              'sch_PrimitiveRectangle.modify',
              [
                rid,
                {
                  topLeftX: roundHalf(r.topLeftX + sh.dx),
                  topLeftY: roundHalf(r.topLeftY + sh.dy),
                  width: r.width,
                  height: r.height,
                },
              ],
              6000,
            )
            .catch(() => {});
        }
      }

      // Move attached polygons
      for (const polyId of cl.polygonIds) {
        const p = polyByPid.get(polyId);
        if (!p) continue;
        snapshot.polys.push({ pid: polyId, line: p.rawLine });
        const shiftedPoly = shiftWireLine(p.rawLine, sh.dx, sh.dy);
        await bridge
          .callEda('sch_PrimitivePolygon.modify', [polyId, { line: shiftedPoly }], 6000)
          .catch(() => {});
      }
    }

    // 2. Clean 0-pin orphan wires if requested
    let deletedOrphanWires = 0;
    if (orphanWireIdsToClean.length > 0) {
      for (const wid of orphanWireIdsToClean) {
        const w = wireByPid.get(wid);
        if (w) snapshot.deletedWires.push({ line: w.rawLine, net: w.net });
      }
      const okDel = await bridge
        .callEda('sch_PrimitiveWire.delete', [orphanWireIdsToClean], 8000)
        .catch(() => false);
      if (okDel) deletedOrphanWires = orphanWireIdsToClean.length;
    }

    // 3. Verify Netlist Invariance BEFORE decorating frames (so electrical correctness is checked first!)
    let netlistDiff: NetlistDiffResult | undefined;
    if (beforeFingerprint) {
      clearNetlistCache();
      const afterNl = await getParsedNetlist(bridge, true);
      const afterFp = computeNetlistFingerprint(afterNl);
      netlistDiff = diffNetlistFingerprints(beforeFingerprint, afterFp);
      if (!netlistDiff.equivalent) {
        if (autoRollback) {
          await restoreCanvasSnapshot(bridge, snapshot);
        }
        return {
          ok: false,
          rolled_back: autoRollback,
          page: pageData.pageName,
          planned_moves: plannedMoves,
          netlist_diff: netlistDiff,
          modify_errors: modifyErrors,
          error: autoRollback
            ? '网表不变量门禁触发：检测到整修后电气连接发生变化，已自动回滚全部坐标以保护电路拓扑！'
            : '网表不变量门禁触发：检测到整修后电气连接发生变化（未启用自动回滚）。',
        };
      }
    }

    // 4. Sync / redraw crisp module frames + title/description (purely non-electrical cosmetics)
    let framesSynced = 0;
    let deletedOrphanRects = 0;
    if (opSet.has('sync_frames')) {
      // Remove stale empty orphan rectangles
      if (discovery.orphanRects.length > 0) {
        const ids = discovery.orphanRects.map((r) => r.primitiveId);
        const del = await bridge.callEda('sch_PrimitiveRectangle.delete', [ids], 8000).catch(() => false);
        if (del) deletedOrphanRects = ids.length;
      }

      const db = pageData.safeArea.drawable_bbox;
      for (const cl of discovery.clusters) {
        // Delete old cluster frame rects & matched old header texts before drawing clean new ones
        if (cl.rectIds.length > 0) {
          await bridge.callEda('sch_PrimitiveRectangle.delete', [cl.rectIds], 8000).catch(() => {});
        }
        if (cl.frameHeaderTextIds.length > 0) {
          await bridge.callEda('sch_PrimitiveText.delete', [cl.frameHeaderTextIds], 8000).catch(() => {});
        }

        const sh = totalShift.get(cl.id)!;
        const afterContent = shiftBBox(cl.contentBBox, sh.dx, sh.dy);
        const pad = 35;
        let rx = snapGrid(afterContent.minX - pad, 10);
        let ry = snapGrid(afterContent.maxY + pad, 10);
        let rw = Math.max(80, snapGrid(afterContent.maxX - afterContent.minX + pad * 2, 10));
        let rh = Math.max(80, snapGrid(afterContent.maxY - afterContent.minY + pad * 2, 10));
        if (db) {
          rx = Math.max(snapGrid(db.minX + 10, 10), rx);
          ry = Math.min(snapGrid(db.maxY - 35, 10), ry);
          if (rx + rw > db.maxX - 10) rw = Math.max(60, snapGrid(db.maxX - 10 - rx, 10));
          if (ry - rh < db.minY + 10) rh = Math.max(60, snapGrid(ry - (db.minY + 10), 10));
        }

        const customMeta = input.frame_descriptions?.[cl.id];
        const color = customMeta?.color || '#2563EB';
        const title = customMeta?.title?.trim() || cl.title;
        const desc = customMeta?.description?.trim() || cl.description || '';

        const rectRes = (await bridge
          .callEda(
            'sch_PrimitiveRectangle.create',
            [rx, ry, rw, rh, 0, 0, color, 'none', 1, 1],
            8000,
          )
          .catch(() => undefined)) as Record<string, unknown> | undefined;
        if (rectRes && str(rectRes.primitiveId)) {
          snapshot.createdRectIds.push(str(rectRes.primitiveId));
          framesSynced++;
        }

        if (title) {
          const titleY = desc ? ry + 26 : ry + 12;
          const tRes = (await bridge
            .callEda(
              'sch_PrimitiveText.create',
              [rx + 10, titleY, title, 0, color, null, 12, true],
              8000,
            )
            .catch(() => undefined)) as Record<string, unknown> | undefined;
          if (tRes && str(tRes.primitiveId)) snapshot.createdTextIds.push(str(tRes.primitiveId));
        }
        if (desc) {
          const dRes = (await bridge
            .callEda(
              'sch_PrimitiveText.create',
              [rx + 10, ry + 10, desc, 0, '#475569', null, 9, false],
              8000,
            )
            .catch(() => undefined)) as Record<string, unknown> | undefined;
          if (dRes && str(dRes.primitiveId)) snapshot.createdTextIds.push(str(dRes.primitiveId));
        }
      }
    }

    clearNetlistCache();

    return {
      ok: true,
      dry_run: false,
      page: pageData.pageName,
      sheet_size: pageData.safeArea.page_size,
      netlist_verified: Boolean(beforeFingerprint),
      netlist_equivalent: netlistDiff ? netlistDiff.equivalent : undefined,
      moves_applied: plannedMoves,
      stats: {
        moved_components: movedComponents,
        moved_wires: movedWires,
        moved_flags_ports: movedFlagsPorts,
        frames_synced: framesSynced,
        deleted_orphan_wires: deletedOrphanWires,
        deleted_orphan_rects: deletedOrphanRects,
      },
      ...(modifyErrors.length > 0 ? { modify_errors: modifyErrors } : {}),
      notes,
    };
  } catch (err) {
    if (autoRollback) {
      await restoreCanvasSnapshot(bridge, snapshot);
    }
    return {
      ok: false,
      rolled_back: autoRollback,
      page: pageData.pageName,
      error: `版面整修执行异常${autoRollback ? '（已自动回滚）' : ''}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
