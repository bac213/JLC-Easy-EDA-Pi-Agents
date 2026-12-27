import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseCircuitYaml,
  parsePlanYaml,
  stringifyCircuitYaml,
  type CircuitYaml,
  type PlanYaml,
} from '@eda-pi/protocol';
import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  bboxGap,
  bboxesOverlap,
  computeSheetSafeAreaLive,
  countWireCrossingSites,
  detectPinExitBends,
  estimateSchematicTextBBox,
  expandBBox,
  mergeBBoxes,
  normalizeRotation90,
  pointOnSegment,
  roundHalf,
  segmentIntersectsRect,
  SHEET_PRESETS,
  type BBox,
  type PinExitBendIssue,
  type PlacedObstacle,
  type Point2D,
  type SheetSafeArea,
  type WireCrossingStats,
} from './edaGeometry.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  getParsedNetlist,
  isTitleBlockDataReady,
  resolveSourcePageIdentity,
  runDrcCheck,
  waitForSchematicDocsConsistent,
  type ParsedNetlist,
} from './edaInspectService.js';
import { getLessonSkillStore } from './lessonSkillStore.js';
import {
  classifyPowerOrGroundNet,
  collectPageGeometryContext,
  ensureNameShowingNetPortBindings,
  ensureTargetSchematicPage,
  estimateFlagBBox,
  estimatePortBBox,
  extractRawWireSegments,
  inferPortWireDir,
  moveOrModifyNetFlagOrPort,
  netPortDeviceHidesName,
  type PinLocation,
} from './edaSchematicWriteService.js';
import {
  runDraftJudgeAdvisor,
  translateDraftJudgeAlerts,
  type DraftJudgeAlert,
  type DraftJudgeComponentInput,
  type DraftJudgePageInput,
  type DraftJudgeReport,
} from './schNeuralAdvisor.js';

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

export type TidyGroupBy = 'physical' | 'frame' | 'net' | 'proximity';

export interface DiscoverClustersInput {
  obstacles: PlacedObstacle[];
  pins: PinLocation[];
  wires: PageWireItem[];
  flagsAndPorts: PageFlagPortItem[];
  rectangles: PageRectItem[];
  texts: PageTextItem[];
  polygons: PagePolygonItem[];
  blueprintModules?: BlueprintModuleRef[];
  groupBy?: TidyGroupBy;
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
    groupBy = 'physical',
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

  // 4b. Optional semantic grouping strategies (`frame` / `proximity` / `net`) so power pages
  //     keep framed blocks or decoupling cap banks together instead of shattering into isolated islands!
  if (groupBy === 'frame') {
    for (const rect of rectangles) {
      const inside: number[] = [];
      for (let ci = 0; ci < nComp; ci++) {
        const o = obstacles[ci];
        const cx = (o.bodyBBox.minX + o.bodyBBox.maxX) / 2;
        const cy = (o.bodyBBox.minY + o.bodyBBox.maxY) / 2;
        if (
          cx >= rect.bbox.minX - 2 &&
          cx <= rect.bbox.maxX + 2 &&
          cy >= rect.bbox.minY - 2 &&
          cy <= rect.bbox.maxY + 2
        ) {
          inside.push(ci);
        }
      }
      for (let i = 1; i < inside.length; i++) {
        uf.union(inside[0], inside[i]);
      }
    }
  } else if (groupBy === 'proximity' || groupBy === 'net') {
    // Infer each component's connected non-ground power rails (`classifyPowerOrGroundNet(net) === 'VCC'`)
    // from touching netflags/ports and labeled wires.
    const rootPowerRails = new Map<number, Set<string>>();
    const addRailToRoot = (root: number, rawNet: string) => {
      const net = rawNet.trim();
      if (!net) return;
      if (classifyPowerOrGroundNet(net) !== 'VCC') return;
      let s = rootPowerRails.get(root);
      if (!s) {
        s = new Set<string>();
        rootPowerRails.set(root, s);
      }
      s.add(net.toUpperCase());
    };
    for (let fi = 0; fi < nFp; fi++) {
      addRailToRoot(uf.find(fpNode(fi)), flagsAndPorts[fi].net);
    }
    for (let wi = 0; wi < nWire; wi++) {
      if (wires[wi].net) addRailToRoot(uf.find(wireNode(wi)), wires[wi].net);
    }
    const compPowerRails: Array<Set<string>> = Array.from({ length: nComp }, (_, ci) => {
      return rootPowerRails.get(uf.find(ci)) ?? new Set<string>();
    });
    const sharesNonGndPowerRail = (a: number, b: number): boolean => {
      const sa = compPowerRails[a];
      const sb = compPowerRails[b];
      if (sa.size === 0 || sb.size === 0) return false;
      for (const r of sa) {
        if (sb.has(r)) return true;
      }
      return false;
    };
    const isSmallPowerSatellite = (ci: number): boolean => {
      const o = obstacles[ci];
      return o.pinCount <= 2 || /^(?:C|D|TVS|ESD|Z|TP|FB|L|R)\d/i.test(o.ref);
    };
    const maxGap = groupBy === 'proximity' ? 160 : 320;
    for (let i = 0; i < nComp; i++) {
      for (let j = i + 1; j < nComp; j++) {
        if (uf.find(i) === uf.find(j)) continue;
        if (!sharesNonGndPowerRail(i, j)) continue;
        if (groupBy === 'proximity' && !isSmallPowerSatellite(i) && !isSmallPowerSatellite(j)) {
          continue;
        }
        const gap = bboxGap(obstacles[i].fullBBox, obstacles[j].fullBBox).dist;
        if (gap <= maxGap) {
          uf.union(i, j);
        }
      }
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
  // Always round usable sheet bounds strictly INWARD to the 10-grid so rounding never causes false overflows!
  const usableMinX = Math.ceil((db.minX + edgePad) / 10) * 10;
  const usableMaxX = Math.floor((db.maxX - edgePad) / 10) * 10;
  const usableMinY = Math.ceil((db.minY + edgePad) / 10) * 10;
  const usableMaxY = Math.floor((db.maxY - edgePad) / 10) * 10;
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
      // Round dy downward (never exceed usableMaxY) and dx inward so off-grid bbox edges never trip edgePad!
      let dx = Math.ceil((targetFramedMinX - fb.minX) / 10) * 10;
      if (fb.maxX + dx > row.maxXAllowed) {
        dx = Math.floor((row.maxXAllowed - fb.maxX) / 10) * 10;
      }
      const dy = Math.floor((targetFramedMaxY - fb.maxY) / 10) * 10;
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
  showTitleBlock = true,
): string {
  for (const preset of SHEET_SIZE_ORDER) {
    const fakeSafe: SheetSafeArea = {
      has_sheet: true,
      page_size: preset.name,
      show_title_block: showTitleBlock,
      drawable_bbox: { minX: 25, minY: 25, maxX: preset.width - 25, maxY: preset.height - 25 },
      ...(showTitleBlock
        ? {
            title_block_bbox: {
              minX: preset.width - 25 - 665,
              minY: 25,
              maxX: preset.width - 25,
              maxY: 190,
            },
          }
        : {}),
    };
    if (packRowsInSheet(items, fakeSafe, gap, padSide, padTop).fits) {
      return preset.name;
    }
  }
  return 'A0（或拆分为多张原理图页）';
}

/**
 * Order independent physical clusters in natural schematic reading flow (left -> right, top -> bottom):
 * power/signal inlets (connectors, VBUS/VBAT) -> charging/core ICs -> downstream regulators/peripherals.
 */
function orderClustersByElectricalFlow(
  clusters: DiscoveredCluster[],
  pageData: CollectedPagePrimitives,
): string[] {
  const fpById = new Map(pageData.flagsAndPorts.map((fp) => [fp.primitiveId, fp]));
  const obsById = new Map(pageData.obstacles.map((o) => [o.primitiveId, o]));
  const rankOf = (cl: DiscoveredCluster): [number, number, number] => {
    const hasConnector = cl.refs.some((r) => /^J\d+/i.test(r));
    const fps = cl.flagPortIds
      .map((id) => fpById.get(id))
      .filter((x): x is PageFlagPortItem => Boolean(x));
    const flagNets = fps.map((fp) => fp.net.toUpperCase());
    const hasInletPower = flagNets.some((n) => /^(VBUS|VIN|VBAT|DC_IN|PWR_IN|5V_IN)/.test(n));
    const hasMidPower = flagNets.some((n) => /^(VSYS|VCC_PRE|VCHG)/.test(n));
    const hasInPort = fps.some((fp) => fp.kind === 'netport' && fp.direction === 'IN');
    const hasOutPort = fps.some((fp) => fp.kind === 'netport' && fp.direction === 'OUT');
    const maxPins = cl.componentIds.reduce((m, id) => Math.max(m, obsById.get(id)?.pinCount ?? 0), 0);

    let tier = 2;
    if (hasConnector && hasInletPower) tier = 0;
    else if (hasConnector && !hasOutPort) tier = 0;
    else if (hasInletPower && hasMidPower) tier = 1;
    else if (hasInPort && !hasOutPort) tier = 1;
    else if (maxPins >= 16) tier = 2;
    else if (hasOutPort && !hasInPort) tier = 3;
    else if (hasConnector && hasOutPort) tier = 4;

    const yBand = -Math.round(cl.contentBBox.maxY / 300);
    return [tier, yBand, cl.contentBBox.minX];
  };
  return clusters
    .slice()
    .sort((a, b) => {
      const ra = rankOf(a);
      const rb = rankOf(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2] || a.id.localeCompare(b.id);
    })
    .map((c) => c.id);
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
  const suggestedSize = suggestSheetSizeForClusters(
    ordered,
    Math.max(80, requestedGap),
    padSide,
    padTop,
    safeArea.show_title_block !== false,
  );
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

  const overflowNotes: string[] = [
    `当前图幅 (${safeArea.page_size ?? 'A4'}) 无法在不叠图的前提下容纳本页全部 ${ordered.length} 个模块。`,
    `建议方案 A：调用 eda_sch_edit(action="update_page", page_properties={ page_size: "${suggestedSize}", show_title_block: false }) 将图幅放大至 ${suggestedSize} 并关闭明细表；`,
  ];
  if (splitCandidates.length > 0) {
    overflowNotes.push(
      `建议方案 B：将外设/独立模块 [${splitCandidates.join(', ')}] 拆分至新原理图页。`,
    );
  }

  return {
    ok: false,
    sheet_overflow: true,
    moves: [],
    used_gap: requestedGap,
    suggested_sheet_size: suggestedSize,
    suggested_split_clusters: splitCandidates,
    notes: overflowNotes,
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
      fetchAllSchematicWires(bridge).catch(() => []),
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
      const bbox = estimateFlagBBox(kind, x, y, rot);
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
      const bbox = estimatePortBBox(
        wireDir,
        x,
        y,
        netPortDeviceHidesName(compName) ? undefined : net,
      );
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
      bbox: estimateSchematicTextBBox(x, y, content, fontSize),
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

  // Wire-body intrusion detection: catch wires ending inside or cutting straight across a component body
  // (e.g., stale backwards stubs into an LED/resistor center such as LED20's [880,760 -> 860,760])
  const pinsByCompPid = new Map<string, Point2D[]>();
  for (const p of page.allPins) {
    const arr = pinsByCompPid.get(p.primitiveId) ?? [];
    arr.push({ x: p.x, y: p.y });
    pinsByCompPid.set(p.primitiveId, arr);
  }
  const wireIntrusionIssues: Array<{ wire_id: string; ref: string; net?: string; detail: string }> = [];
  const seenIntrusion = new Set<string>();
  const isStrictlyInsideBox = (pt: Point2D, box: BBox): boolean =>
    pt.x > box.minX + 1 && pt.x < box.maxX - 1 && pt.y > box.minY + 1 && pt.y < box.maxY - 1;
  const isOwnPin = (pt: Point2D, compPid: string): boolean => {
    const pts = pinsByCompPid.get(compPid);
    return Boolean(pts?.some((p) => Math.abs(p.x - pt.x) <= 0.5 && Math.abs(p.y - pt.y) <= 0.5));
  };
  for (const w of page.wires) {
    for (const [a, b] of w.segments) {
      for (const obs of page.obstacles) {
        const key = `${w.primitiveId}:${obs.ref}`;
        if (seenIntrusion.has(key)) continue;
        const aInside = isStrictlyInsideBox(a, obs.bodyBBox) && !isOwnPin(a, obs.primitiveId);
        const bInside = isStrictlyInsideBox(b, obs.bodyBBox) && !isOwnPin(b, obs.primitiveId);
        if (aInside || bInside) {
          seenIntrusion.add(key);
          const badPt = aInside ? a : b;
          wireIntrusionIssues.push({
            wire_id: w.primitiveId,
            ref: obs.ref,
            ...(w.net && !AUTO_NET_RE.test(w.net) ? { net: w.net } : {}),
            detail: `导线端点 (${badPt.x},${badPt.y}) 倒插侵入器件 ${obs.ref} 本体内部（非引脚点），建议删除该废段或重画`,
          });
          continue;
        }
        // Also detect wire segments slicing straight through a component body (e.g. VBUS slicing across D3!)
        const bw = obs.bodyBBox.maxX - obs.bodyBBox.minX;
        const bh = obs.bodyBBox.maxY - obs.bodyBBox.minY;
        const insetX = Math.min(1.5, bw * 0.2);
        const insetY = Math.min(1.5, bh * 0.2);
        const innerBody: BBox = {
          minX: obs.bodyBBox.minX + insetX,
          maxX: obs.bodyBBox.maxX - insetX,
          minY: obs.bodyBBox.minY + insetY,
          maxY: obs.bodyBBox.maxY - insetY,
        };
        if (
          innerBody.maxX > innerBody.minX &&
          innerBody.maxY > innerBody.minY &&
          segmentIntersectsRect(a, b, innerBody)
        ) {
          seenIntrusion.add(key);
          wireIntrusionIssues.push({
            wire_id: w.primitiveId,
            ref: obs.ref,
            ...(w.net && !AUTO_NET_RE.test(w.net) ? { net: w.net } : {}),
            detail: `导线线段 (${a.x},${a.y})->(${b.x},${b.y}) 直接横穿器件 ${obs.ref} 本体 [${obs.bodyBBox.minX}..${obs.bodyBBox.maxX}, ${obs.bodyBBox.minY}..${obs.bodyBBox.maxY}]，请挪开器件或删线重布`,
          });
        }
      }
    }
  }

  // Component body collisions
  const componentCollisions = analyzeLayoutCollisions(page.obstacles, page.safeArea);

  // Style warnings: vertical labeled wires, text-over-body, dangling blind wire stubs, missing frames
  // (Rigid power/GND flag orientation warnings removed so engineers/agents can orient rails naturally.)
  const styleWarnings: string[] = [];
  void classifyPowerOrGroundNet;
  const danglingWireStubs: Array<{ wire_id: string; x: number; y: number }> = [];
  {
    const allSegs: Array<{ wireId: string; hasLabel: boolean; a: Point2D; b: Point2D }> = [];
    for (const w of page.wires) {
      const hasLabel = Boolean(w.net && !AUTO_NET_RE.test(w.net));
      for (const [a, b] of w.segments) {
        if (Math.hypot(a.x - b.x, a.y - b.y) > 0.5) {
          allSegs.push({ wireId: w.primitiveId, hasLabel, a, b });
        }
      }
    }
    const anchorPts: Point2D[] = [
      ...page.allPins.map((p) => ({ x: p.x, y: p.y })),
      ...page.flagsAndPorts.map((fp) => ({ x: fp.x, y: fp.y })),
      ...page.standaloneNetLabels.map((lb) => ({ x: lb.x, y: lb.y })),
    ];
    const seenStubKey = new Set<string>();
    const nearEq = (p1: Point2D, p2: Point2D) => Math.abs(p1.x - p2.x) <= 0.6 && Math.abs(p1.y - p2.y) <= 0.6;
    for (const seg of allSegs) {
      if (seg.hasLabel) continue;
      for (const ep of [seg.a, seg.b]) {
        const key = `${roundHalf(ep.x)},${roundHalf(ep.y)}`;
        if (seenStubKey.has(key)) continue;
        if (anchorPts.some((ap) => nearEq(ap, ep))) continue;
        let deg = 0;
        let onInterior = false;
        for (const other of allSegs) {
          if (nearEq(other.a, ep) || nearEq(other.b, ep)) {
            deg++;
          } else if (pointOnSegment(ep, other.a, other.b, 0.6)) {
            onInterior = true;
          }
        }
        if (deg === 1 && !onInterior) {
          seenStubKey.add(key);
          danglingWireStubs.push({ wire_id: seg.wireId, x: roundHalf(ep.x), y: roundHalf(ep.y) });
          styleWarnings.push(`悬空线尾: 导线 ${seg.wireId} 端点 (${roundHalf(ep.x)},${roundHalf(ep.y)}) 未连接任何引脚/旗标/端口，请截短或删除`);
        }
      }
    }
  }
  const labeledWireNets: string[] = [];
  for (const w of page.wires) {
    if (!w.net || AUTO_NET_RE.test(w.net) || w.segments.length === 0) continue;
    labeledWireNets.push(w.net);
    const allVertical = w.segments.every(([a, b]) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) > 5);
    if (allVertical) {
      styleWarnings.push(`带名导线 "${w.net}" (${w.primitiveId}) 为纯竖线，易触发 90° 竖排遮挡标签`);
    }
  }
  if (labeledWireNets.length > 0) {
    const uniqLabeled = Array.from(new Set(labeledWireNets));
    styleWarnings.push(
      `线上显示网络名: 检测到 ${labeledWireNets.length} 条导线带有显式可见网名（${uniqLabeled.slice(0, 8).join(', ')}${uniqLabeled.length > 8 ? ' 等' : ''}）；默认建议保留纯绿线，网名由 NetPort/NetFlag 表达`,
    );
  }
  // Detect physical wires spanning between two distinct non-nested module frames (even without blueprints)
  {
    const moduleRects = page.rectangles.filter((r) => Math.abs(r.width) >= 60 && Math.abs(r.height) >= 60);
    const leafRects = moduleRects.filter(
      (r, i) =>
        !moduleRects.some(
          (other, j) =>
            j !== i &&
            other.bbox.minX > r.bbox.minX &&
            other.bbox.maxX < r.bbox.maxX &&
            other.bbox.minY > r.bbox.minY &&
            other.bbox.maxY < r.bbox.maxY,
        ),
    );
    if (leafRects.length >= 2) {
      const hitRectIds = (pt: Point2D): number[] => {
        const hits: number[] = [];
        for (let i = 0; i < leafRects.length; i++) {
          const b = leafRects[i].bbox;
          if (pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY) hits.push(i);
        }
        return hits;
      };
      const crossFrameNets = new Set<string>();
      for (const w of page.wires) {
        const touched = new Set<number>();
        for (const [a, b] of w.segments) {
          for (const hi of hitRectIds(a)) touched.add(hi);
          for (const hi of hitRectIds(b)) touched.add(hi);
        }
        if (touched.size >= 2) {
          crossFrameNets.add(w.net && !AUTO_NET_RE.test(w.net) ? w.net : w.primitiveId);
        }
      }
      if (crossFrameNets.size > 0) {
        const sample = Array.from(crossFrameNets).slice(0, 8).join(', ');
        styleWarnings.push(
          `跨模块飞线: 检测到 ${crossFrameNets.size} 条物理导线跨越了不同模块外框（${sample}${crossFrameNets.size > 8 ? ' 等' : ''}），建议改用同名 NetPort 解耦模块并留足框间距`,
        );
      }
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

  // Objective readability telemetry:
  // 1) Pin-exit sharp 90° bend / reverse lead-out right at pin tip (S-22)
  // 2) Interior 90° wire crossings (informational only — clean crossings are allowed when visually tidy)
  const pinExitBends: PinExitBendIssue[] = detectPinExitBends(page.allPins, page.wires);
  const wireCrossings: WireCrossingStats = countWireCrossingSites(page.wires);

  // Check if current sheet fits all clusters comfortably.
  // If every cluster already sits cleanly inside the sheet with zero overlaps, do NOT falsely report
  // sheet_overflow=true from a hypothetical wide-gap reflow preview!
  const needsReflowCheck =
    outOfSheetClusters.length > 0 ||
    clusterSpacingIssues.some((s) => s.severity === 'overlap');
  const reflowPreview: {
    sheet_overflow: boolean;
    suggested_sheet_size?: string;
    suggested_split_clusters?: string[];
  } = needsReflowCheck
    ? planHomingAndReflow(
        discovery.clusters.map((c) => ({ id: c.id, title: c.title, contentBBox: c.contentBBox })),
        page.safeArea,
        { mode: 'reflow', moduleGap: 110 },
      )
    : { sheet_overflow: false };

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
    dangling_wire_stubs: danglingWireStubs,
    orphan_rect_ids: discovery.orphanRects.map((r) => r.primitiveId),
    wire_intrusion_issues: wireIntrusionIssues,
    bridge_wire_warnings: discovery.bridgeWireWarnings,
    pin_exit_bends: pinExitBends.slice(0, 30),
    pin_exit_bends_count: pinExitBends.length,
    wire_crossings: wireCrossings,
    style_warnings: styleWarnings,
  };
}

// ============================================================================
// Public Tool 1: auditSchematic (Read-Only Comprehensive Page / Project Audit)
// ============================================================================

export interface ElectricalIntentIssue {
  code: 'E008' | 'E009' | 'E010' | 'E011' | 'I001' | 'I002' | 'I003' | 'I004';
  severity: 'error' | 'warning';
  net?: string;
  refs: string[];
  detail: string;
}

export interface AuditPageFlagRecord {
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  net: string;
  x: number;
  y: number;
}

export type SchematicAuditVerdict = 'passed' | 'passed_with_open_items' | 'incomplete';

const SHUNT_CLAMP_DIODE_RE = /(?:PESD|ESD|TVS|SMAJ|SMBJ|SMCJ|SMF|ZENER|BZT|BZV|MMBZ|BAV|1N4148|1N5819|SS14|SS34|BAT54|SCHOTTKY)/i;
const LED_PART_RE = /(?:^LED\d+|\bLED\b|KT-0603|KT-0805|GL0805|XL-1608|WS2812|0603[RGBWY]|0805[RGBWY])/i;
const POLARIZED_CAP_RE = /(?:ELEC|TANT|电解|钽电容|ALUM|CPOL)/i;
const ANODE_OR_POS_PIN_RE = /^(?:A|ANODE|\+|POS|POSITIVE)$/i;
const IC_SUPPLY_PIN_RE = /^(?:VCC|VDD|AVDD|DVDD|IOVDD|VDDIO|VSYS|VIN|VBAT|V\+|\+5V|\+3V3|\+3\.3V)$/i;
const STRICT_GND_PIN_RE = /^(?:GND|AGND|PGND|DGND|VSS|AVSS|DVSS|PVSS|GNDA|GNDP|0V)$/i;
const GROUND_NET_RE = /^(?:GND|AGND|PGND|DGND|VSS|GNDA|GNDP|0V)$/i;
const TWO_PIN_SHORT_EXEMPT_REF_RE = /^(?:TP|MH|H|FID|JP|NT|SJ)\d*$/i;
const TWO_PIN_SHORT_EXEMPT_PART_RE = /(?:JUMPER|NET.?TIE|SHORT|SHUNT|TEST.?POINT|FIDUCIAL)/i;
const OPTO_ISOLATOR_RE = /\b(?:PC817|EL817|LTV-?817|TLP185|TLP291|TLP521|6N137|HCPL|ADUM\d|ISO7\d|ISO6\d|CA-?IS\d|NSI8\d|SI86\d|OPTO|OPTOCOUPLER)\b|光耦|数字隔离/i;
const OPTO_PRI_PIN_RE = /^(?:A|K|ANODE|CATHODE|LED_?[AK]?|VDD1|VCC1|GND1|VSS1|IN1|VIN1|TX1|RX1)$/i;
const OPTO_SEC_PIN_RE = /^(?:C|E|COL|COLLECTOR|EMIT|EMITTER|VDD2|VCC2|GND2|VSS2|OUT2|VOUT2|TX2|RX2)$/i;
const TYPEC_CONN_RE = /(?:TYPE-?C|USB-?C|USBC)/i;
const TYPEC_CC_PIN_RE = /^CC[12]$/i;
const OPEN_DRAIN_PIN_RE = /^(?:N?FAULT|N?INT\d*|IRQ\d*|PGOOD|PG|I2C\d*_(?:SCL|SDA)|SCL\d*|SDA\d*)$/i;
const MCU_NRST_PIN_RE = /^(?:N?RST|RESET|NRESET|MCLR)$/i;
const EXPLICIT_VOLTAGE_TOKEN_RE = /(?:^|[_\-+\s])(?:\d+(?:\.\d+)?V|\d+V\d+|\d+_\d+V|V\d+(?:\.\d+)?|V\d+_\d+|\d+(?:\.\d+)?MV)(?:$|[_\-\sA-Z])/i;
const UNNAMED_REF_RAIL_RE = /^(?:VREF\+?$|AREF$|VREFP$|VREF_(?:ANA|DAC|ADC|INT|EXT)$)/i;

function isGroundNetName(netName: string): boolean {
  const n = netName.trim();
  return Boolean(n) && (GROUND_NET_RE.test(n) || classifyPowerOrGroundNet(n) === 'GND');
}

/**
 * Detect power/reference rails whose net names carry no explicit numeric voltage token (e.g. `VCC`, `VDD`,
 * `AVDD`, `VBAT`, `VREF`, `VIN`, `VOUT`) so review reports never silently assume rail voltages.
 */
export function detectUnnamedVoltagePowerRails(netlist: ParsedNetlist): string[] {
  const unnamed = new Set<string>();
  for (const [netName, pins] of netlist.nets.entries()) {
    const clean = netName.trim();
    if (!clean || AUTO_NET_RE.test(clean)) continue;
    if (!pins.some((p) => !p.dnp)) continue;
    const isSupplyOrRef = classifyPowerOrGroundNet(clean) === 'VCC' || UNNAMED_REF_RAIL_RE.test(clean);
    if (!isSupplyOrRef) continue;
    if (!EXPLICIT_VOLTAGE_TOKEN_RE.test(clean)) {
      unnamed.add(clean);
    }
  }
  return Array.from(unnamed).sort();
}

export function computeSchematicAuditVerdict(params: {
  netlistError?: string;
  drcRequested: boolean;
  drcChecked: boolean;
  drcErrors: number;
  drcWarnings: number;
  bpHardIssues: number;
  electricalIntentErrors: number;
  electricalIntentWarnings: number;
  outOfSheet: number;
  overlaps: number;
  wireIntrusions: number;
  officialOverlaps: number;
  danglingPorts: number;
  danglingWireStubs: number;
  orphanWires: number;
  pinExitBends: number;
  unnamedVoltageRails: readonly string[];
}): { verdict: SchematicAuditVerdict; blockers: string[]; open_items: string[] } {
  const blockers: string[] = [];
  const openItems: string[] = [];

  if (params.netlistError) blockers.push(`网表采集失败: ${params.netlistError}`);
  if (params.drcRequested && !params.drcChecked) blockers.push('官方 DRC 请求执行但未成功返回结果');
  if (params.drcErrors > 0) blockers.push(`官方 DRC 存在 ${params.drcErrors} 项错误`);
  if (params.bpHardIssues > 0) blockers.push(`蓝图对账存在 ${params.bpHardIssues} 项硬差异（缺件/连线不符）`);
  if (params.electricalIntentErrors > 0) blockers.push(`自动电气扫描检出 ${params.electricalIntentErrors} 项硬件错误（E008~E011/I001）`);
  if (params.outOfSheet > 0) blockers.push(`存在 ${params.outOfSheet} 个模块超出图幅或压占标题栏`);
  if (params.overlaps > 0) blockers.push(`存在 ${params.overlaps} 对重叠模块`);
  if (params.wireIntrusions > 0) blockers.push(`存在 ${params.wireIntrusions} 处导线穿件本体`);
  if (params.officialOverlaps > 0) blockers.push(`官方叠压检查报出 ${params.officialOverlaps} 处器件叠压`);

  if (!params.drcRequested) openItems.push('本轮跳过了官方 DRC（run_drc=false）');
  if (params.drcWarnings > 0) openItems.push(`官方 DRC 存在 ${params.drcWarnings} 项警告待分诊`);
  if (params.electricalIntentWarnings > 0) openItems.push(`自动电气扫描存在 ${params.electricalIntentWarnings} 项告警（I002~I004）待确认`);
  if (params.danglingPorts > 0) openItems.push(`存在 ${params.danglingPorts} 个疑似悬空 NetPort`);
  if (params.danglingWireStubs > 0) openItems.push(`存在 ${params.danglingWireStubs} 处无终点悬空线尾`);
  if (params.orphanWires > 0) openItems.push(`存在 ${params.orphanWires} 根孤立废线`);
  if (params.pinExitBends > 0) openItems.push(`存在 ${params.pinExitBends} 处引脚脚尖急折/反折（S-22）待核对`);
  if (params.unnamedVoltageRails.length > 0) {
    openItems.push(`以下电源轨未在网名中标明电压值，需核实额定电压与降额: [${params.unnamedVoltageRails.join(', ')}]`);
  }

  const verdict: SchematicAuditVerdict =
    blockers.length > 0 ? 'incomplete' : openItems.length > 0 ? 'passed_with_open_items' : 'passed';
  return { verdict, blockers, open_items: openItems };
}

/**
 * Pure deterministic electrical-intent gate:
 * - E008: Two or more strict Output pins driving the same net (bus / driver contention).
 * - E009: Non-DNP 2-pin component has both pins shorted onto the exact same net.
 * - E010: Power supply rail directly shorted to GND (on component pins or co-located flags).
 * - E011: Optocoupler / digital isolator primary & secondary sides share the same GND net (isolation defeat).
 * - I001: Polarized LED anode or electrolytic/tantalum '+' pin wired directly to GND (polarity reversal; TVS/ESD/Zener exempt).
 * - I002: Multi-pin IC (>=6 pins) supply rail has zero decoupling capacitors bridging that rail to GND.
 * - I003: USB Type-C connector CC1/CC2 missing pulldown resistor to GND (and not routed to a PD IC).
 * - I004: Typical open-drain pin (nFAULT/INT/IRQ/SCL/SDA/PGOOD) missing pull-up to VCC, or MCU NRST left floating.
 */
export function analyzeElectricalIntent(
  netlist: ParsedNetlist,
  pinDirectionMap?: Map<string, string>,
  pageFlags?: readonly AuditPageFlagRecord[],
): ElectricalIntentIssue[] {
  const issues: ElectricalIntentIssue[] = [];
  const compByDes = new Map(netlist.components.map((c) => [c.designator.toUpperCase(), c]));

  // E008: Multiple strict OUTPUT drivers on the same net
  if (pinDirectionMap && pinDirectionMap.size > 0) {
    for (const [netName, netPins] of netlist.nets.entries()) {
      if (classifyPowerOrGroundNet(netName)) continue;
      const active = netPins.filter((p) => !p.dnp);
      const outputDrivers: string[] = [];
      for (const p of active) {
        const key = `${p.designator.toUpperCase()}.${p.pin.toUpperCase()}`;
        const dir = (pinDirectionMap.get(key) ?? '').trim().toUpperCase();
        if (dir === 'OUT' || dir === 'OUTPUT') {
          outputDrivers.push(`${p.designator}.${p.pin}${p.pinName ? `(${p.pinName})` : ''}`);
        }
      }
      if (outputDrivers.length >= 2) {
        issues.push({
          code: 'E008',
          severity: 'error',
          net: netName,
          refs: Array.from(new Set(outputDrivers.map((s) => s.split('.')[0]))),
          detail: `多输出驱动冲突 (E008): 网络 "${netName}" 同时接了 ${outputDrivers.length} 个 OUTPUT 引脚 [${outputDrivers.join(', ')}]，可能造成输出对撼短路！请核对引脚方向或增加隔离/缓冲`,
        });
      }
    }
  }

  // I001: LED anode or polarized capacitor '+' tied directly to GND (exempting TVS/ESD/Zener/Schottky clamps)
  const seenI001 = new Set<string>();
  for (const [netName, netPins] of netlist.nets.entries()) {
    if (!GROUND_NET_RE.test(netName.trim())) continue;
    for (const p of netPins) {
      if (p.dnp) continue;
      const desUp = p.designator.toUpperCase();
      if (seenI001.has(desUp)) continue;
      const comp = compByDes.get(desUp);
      const descHay = `${desUp} ${comp?.part ?? ''} ${comp?.value ?? ''} ${comp?.description ?? ''}`;
      if (SHUNT_CLAMP_DIODE_RE.test(descHay)) continue;

      const pinNameClean = p.pinName.trim();
      const isLed = /^LED\d+$/i.test(desUp) || (/^D\d+$/i.test(desUp) && LED_PART_RE.test(descHay));
      if (isLed && ANODE_OR_POS_PIN_RE.test(pinNameClean)) {
        seenI001.add(desUp);
        issues.push({
          code: 'I001',
          severity: 'error',
          net: netName,
          refs: [p.designator],
          detail: `极性反接疑点 (I001): 发光二极管 ${p.designator} 的阳极引脚 ${p.pin}(${pinNameClean}) 直接接在了地网 "${netName}" 上，请核对是否接反！`,
        });
        continue;
      }

      const isCap = /^C\d+$/i.test(desUp);
      if (
        isCap &&
        (pinNameClean === '+' ||
          (POLARIZED_CAP_RE.test(descHay) && ANODE_OR_POS_PIN_RE.test(pinNameClean)))
      ) {
        seenI001.add(desUp);
        issues.push({
          code: 'I001',
          severity: 'error',
          net: netName,
          refs: [p.designator],
          detail: `极性反接疑点 (I001): 有极性电容 ${p.designator} 的正极引脚 ${p.pin}(${pinNameClean}) 直接接在了地网 "${netName}" 上，请核对是否接反！`,
        });
      }
    }
  }

  // I002: Multi-pin IC (>=6 pins) power rail missing any decoupling capacitor to GND
  const decoupledPowerNets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^C\d+$/i.test(comp.designator)) continue;
    const nets = comp.pins.map((p) => p.net.trim()).filter(Boolean);
    const hasGnd = nets.some((n) => GROUND_NET_RE.test(n) || classifyPowerOrGroundNet(n) === 'GND');
    if (!hasGnd) continue;
    for (const n of nets) {
      if (classifyPowerOrGroundNet(n) === 'VCC') {
        decoupledPowerNets.add(n.toUpperCase());
      }
    }
  }

  const missingDecouplingByNet = new Map<string, string[]>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^U\d+$/i.test(comp.designator) || comp.pins.length < 6) continue;
    for (const p of comp.pins) {
      const net = p.net.trim();
      if (!net || classifyPowerOrGroundNet(net) !== 'VCC') continue;
      if (!IC_SUPPLY_PIN_RE.test(p.name.trim())) continue;
      if (!decoupledPowerNets.has(net.toUpperCase())) {
        const list = missingDecouplingByNet.get(net) ?? [];
        if (!list.includes(comp.designator)) list.push(comp.designator);
        missingDecouplingByNet.set(net, list);
      }
    }
  }
  for (const [netName, icRefs] of missingDecouplingByNet.entries()) {
    issues.push({
      code: 'I002',
      severity: 'warning',
      net: netName,
      refs: icRefs,
      detail: `IC 电源轨缺去耦电容 (I002): 供电网络 "${netName}" 给 [${icRefs.join(', ')}] 供电，但未检出跨接在该电源轨与 GND 之间的去耦电容`,
    });
  }

  // E009: Non-DNP 2-pin component has both pins shorted onto the exact same net
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length !== 2) continue;
    const des = comp.designator.trim();
    const descHay = `${des} ${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    if (TWO_PIN_SHORT_EXEMPT_REF_RE.test(des) || TWO_PIN_SHORT_EXEMPT_PART_RE.test(descHay)) continue;
    const n0 = comp.pins[0].net.trim();
    const n1 = comp.pins[1].net.trim();
    if (n0 && n1 && n0.toUpperCase() === n1.toUpperCase()) {
      issues.push({
        code: 'E009',
        severity: 'error',
        net: n0,
        refs: [des],
        detail: `二端器件自短接 (E009): ${des} 的两个引脚 (${comp.pins[0].number}, ${comp.pins[1].number}) 均连在了同一网络 "${n0}" 上，请核对连线或网络名！`,
      });
    }
  }

  // E010: Direct power-to-ground short (on same component's supply+ground pins, or co-located/same-net VCC & GND flags)
  const seenE010Nets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length < 2) continue;
    const supplyNets = new Map<string, string[]>();
    const gndNets = new Map<string, string[]>();
    for (const p of comp.pins) {
      const net = p.net.trim();
      const pn = p.name.trim();
      if (!net || !pn) continue;
      const nUp = net.toUpperCase();
      if (IC_SUPPLY_PIN_RE.test(pn)) {
        const arr = supplyNets.get(nUp) ?? [];
        arr.push(`${p.number}(${pn})`);
        supplyNets.set(nUp, arr);
      } else if (STRICT_GND_PIN_RE.test(pn)) {
        const arr = gndNets.get(nUp) ?? [];
        arr.push(`${p.number}(${pn})`);
        gndNets.set(nUp, arr);
      }
    }
    for (const [nUp, sPins] of supplyNets.entries()) {
      const gPins = gndNets.get(nUp);
      if (!gPins) continue;
      if (seenE010Nets.has(`${comp.designator.toUpperCase()}:${nUp}`)) continue;
      seenE010Nets.add(`${comp.designator.toUpperCase()}:${nUp}`);
      issues.push({
        code: 'E010',
        severity: 'error',
        net: nUp,
        refs: [comp.designator],
        detail: `电源与地直接短接 (E010): 器件 ${comp.designator} 的供电引脚 [${sPins.join(', ')}] 与接地引脚 [${gPins.join(', ')}] 连在同一网络 "${nUp}" 上！`,
      });
    }
  }
  if (pageFlags && pageFlags.length >= 2) {
    const vccFlags = pageFlags.filter((f) => f.kind === 'VCC');
    const gndFlags = pageFlags.filter((f) => f.kind === 'GND' || f.kind === 'AGND' || f.kind === 'PGND');
    for (const vf of vccFlags) {
      for (const gf of gndFlags) {
        const sameSpot = Math.abs(vf.x - gf.x) <= 1 && Math.abs(vf.y - gf.y) <= 1;
        const sameNet = Boolean(vf.net && gf.net && vf.net.trim().toUpperCase() === gf.net.trim().toUpperCase());
        if (!sameSpot && !sameNet) continue;
        const key = `FLAG:${vf.net.toUpperCase()}:${gf.net.toUpperCase()}:${roundHalf(vf.x)},${roundHalf(vf.y)}`;
        if (seenE010Nets.has(key)) continue;
        seenE010Nets.add(key);
        issues.push({
          code: 'E010',
          severity: 'error',
          net: vf.net || gf.net,
          refs: [],
          detail: `电源与地旗标短接 (E010): 电源旗标 "${vf.net || 'VCC'}" 与地旗标 "${gf.net || gf.kind}" ${sameSpot ? `重合于 (${roundHalf(vf.x)},${roundHalf(vf.y)})` : '绑定至同一网络'}，将导致电源对地短路！`,
        });
      }
    }
  }

  // E011: Optocoupler / digital isolator primary & secondary sides share the same GND net
  for (const comp of netlist.components) {
    if (comp.dnp || comp.pins.length < 4) continue;
    const des = comp.designator.trim();
    const descHay = `${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    const hasOptoPinNames =
      comp.pins.some((p) => /^(?:A|ANODE|LED_?A)$/i.test(p.name.trim())) &&
      comp.pins.some((p) => /^(?:C|COL|COLLECTOR|E|EMIT|EMITTER)$/i.test(p.name.trim()));
    const isOptoOrIso = OPTO_ISOLATOR_RE.test(descHay) || (comp.pins.length === 4 && /^(?:U|OC|OP|ISO)\d+$/i.test(des) && hasOptoPinNames);
    if (!isOptoOrIso) continue;

    const priGnds = new Set<string>();
    const secGnds = new Set<string>();
    for (const p of comp.pins) {
      const net = p.net.trim();
      if (!net || !isGroundNetName(net)) continue;
      const pn = p.name.trim();
      const num = p.number.trim();
      const isPri = OPTO_PRI_PIN_RE.test(pn) || (comp.pins.length === 4 && (num === '1' || num === '2'));
      const isSec = OPTO_SEC_PIN_RE.test(pn) || (comp.pins.length === 4 && (num === '3' || num === '4'));
      if (isPri && !isSec) priGnds.add(net.toUpperCase());
      else if (isSec && !isPri) secGnds.add(net.toUpperCase());
    }
    for (const sharedGnd of priGnds) {
      if (secGnds.has(sharedGnd)) {
        issues.push({
          code: 'E011',
          severity: 'error',
          net: sharedGnd,
          refs: [des],
          detail: `隔离器件原副边共地 (E011): 光耦/隔离器 ${des} 的原边与副边共同接到了同一个地网 "${sharedGnd}"，隔离失效！请确认是否误用同一地符号。`,
        });
      }
    }
  }

  // Helper: check if a resistor on `netName` bridges to GND or VCC
  const netHasResistorTo = (netName: string, targetKind: 'GND' | 'VCC'): boolean => {
    const netUp = netName.trim().toUpperCase();
    const netPins = netlist.nets.get(netName) ?? Array.from(netlist.nets.entries()).find(([k]) => k.trim().toUpperCase() === netUp)?.[1];
    if (!netPins) return false;
    for (const np of netPins) {
      if (np.dnp) continue;
      const peer = compByDes.get(np.designator.toUpperCase());
      if (!peer || peer.dnp) continue;
      if (!/^(?:R|RN|RP)\d+$/i.test(peer.designator)) continue;
      for (const op of peer.pins) {
        const on = op.net.trim();
        if (!on || on.toUpperCase() === netUp) continue;
        if (targetKind === 'GND' && isGroundNetName(on)) return true;
        if (targetKind === 'VCC' && classifyPowerOrGroundNet(on) === 'VCC') return true;
      }
    }
    return false;
  };

  // I003: USB Type-C CC1/CC2 missing pulldown resistor to GND (and not routed to an active PD/USB IC)
  for (const comp of netlist.components) {
    if (comp.dnp) continue;
    const des = comp.designator.trim();
    const descHay = `${des} ${comp.part ?? ''} ${comp.value ?? ''} ${comp.description ?? ''}`;
    const ccPins = comp.pins.filter((p) => TYPEC_CC_PIN_RE.test(p.name.trim()));
    if (ccPins.length === 0) continue;
    if (!/^(?:J|USB|CN|CON|P)\d+$/i.test(des) && !TYPEC_CONN_RE.test(descHay)) continue;

    const badCcPins: string[] = [];
    for (const cp of ccPins) {
      const net = cp.net.trim();
      if (!net) {
        badCcPins.push(`${cp.number}(${cp.name.trim()})[悬空]`);
        continue;
      }
      if (netHasResistorTo(net, 'GND')) continue;
      const netPins = netlist.nets.get(net) ?? [];
      const hasPdOrControllerIc = netPins.some((np) => !np.dnp && np.designator.toUpperCase() !== des.toUpperCase() && /^U\d+$/i.test(np.designator));
      if (!hasPdOrControllerIc) {
        badCcPins.push(`${cp.number}(${cp.name.trim()})->${net}`);
      }
    }
    if (badCcPins.length > 0) {
      issues.push({
        code: 'I003',
        severity: 'warning',
        refs: [des],
        detail: `Type-C CC 脚缺下拉 (I003): ${des} 的 [${badCcPins.join(', ')}] 未检测到对 GND 下拉电阻（如 5.1kΩ）也未接入 PD 控制芯片，C-to-C 线供电可能无法出 5V！`,
      });
    }
  }

  // I004: Typical open-drain pins missing pull-up to VCC, or MCU NRST left floating
  const seenOpenDrainNets = new Set<string>();
  for (const comp of netlist.components) {
    if (comp.dnp || !/^U\d+$/i.test(comp.designator) || comp.pins.length < 4) continue;
    const des = comp.designator.trim();
    for (const p of comp.pins) {
      const pn = p.name.trim();
      const net = p.net.trim();
      if (!pn) continue;

      if (comp.pins.length >= 16 && MCU_NRST_PIN_RE.test(pn)) {
        const netPins = net ? (netlist.nets.get(net) ?? []).filter((x) => !x.dnp) : [];
        if (!net || netPins.length <= 1) {
          issues.push({
            code: 'I004',
            severity: 'warning',
            ...(net ? { net } : {}),
            refs: [des],
            detail: `MCU 复位脚悬空 (I004): ${des}.${p.number}(${pn}) 未连接外部上拉/去耦/复位电路，请核实芯片是否内置复位电路或有意留空。`,
          });
        }
        continue;
      }

      if (!net || !OPEN_DRAIN_PIN_RE.test(pn)) continue;
      if (classifyPowerOrGroundNet(net) || isGroundNetName(net)) continue;
      const nUp = net.toUpperCase();
      if (seenOpenDrainNets.has(nUp)) continue;
      const netPins = (netlist.nets.get(net) ?? []).filter((x) => !x.dnp);
      if (netPins.length < 2) continue;
      if (!netHasResistorTo(net, 'VCC')) {
        seenOpenDrainNets.add(nUp);
        issues.push({
          code: 'I004',
          severity: 'warning',
          net,
          refs: Array.from(new Set(netPins.map((x) => x.designator))),
          detail: `开漏/I2C 引脚缺上拉电阻 (I004): 网络 "${net}"（含 ${des}.${p.number} ${pn}）未检测到对电源轨的上拉电阻（若确认依赖 MCU 内部上拉或外部模块上拉可忽略）。`,
        });
      }
    }
  }

  return issues;
}

export interface AuditSchematicInput {
  scope?: 'page' | 'project';
  page?: string;
  grid?: 'auto' | 5 | 10;
  compare_blueprints?: boolean;
  run_drc?: boolean;
  /** Optional toggle for `Draft-Judge` (SchCriticGNN v3) readability & Top-K worst component scoring (default: true; degrades silently when ORT is unavailable) */
  use_draft_judge?: boolean;
  cwd?: string;
}

function buildDraftJudgePageInput(
  pageData: CollectedPagePrimitives,
  parsedNetlist: ParsedNetlist | null,
): DraftJudgePageInput {
  const rawByPid = new Map<string, Record<string, unknown>>();
  for (const rc of pageData.rawComps) {
    const pid = str(rc.primitiveId);
    if (pid) rawByPid.set(pid, rc);
  }
  const pinsByPid = new Map<string, PinLocation[]>();
  const pinsByRef = new Map<string, PinLocation[]>();
  for (const p of pageData.allPins) {
    if (p.primitiveId) {
      const arr = pinsByPid.get(p.primitiveId) ?? [];
      arr.push(p);
      pinsByPid.set(p.primitiveId, arr);
    }
    const rKey = p.designator.toUpperCase();
    if (rKey) {
      const arr = pinsByRef.get(rKey) ?? [];
      arr.push(p);
      pinsByRef.set(rKey, arr);
    }
  }
  const nlCompByRef = new Map<string, { value?: string; part?: string }>();
  if (parsedNetlist) {
    for (const c of parsedNetlist.components) {
      nlCompByRef.set(c.designator.toUpperCase(), { value: c.value, part: c.part });
    }
  }

  const components: DraftJudgeComponentInput[] = pageData.obstacles.map((ob) => {
    const rc = rawByPid.get(ob.primitiveId);
    const nlInfo = nlCompByRef.get(ob.ref.toUpperCase());
    const compSub = rc?.component && typeof rc.component === 'object' ? (rc.component as Record<string, unknown>) : undefined;
    const rawPins = pinsByPid.get(ob.primitiveId) ?? pinsByRef.get(ob.ref.toUpperCase()) ?? [];
    return {
      ref: ob.ref,
      value: nlInfo?.value || str(rc?.value) || str(compSub?.name) || str(rc?.name),
      libId: nlInfo?.part || str(compSub?.name) || str(rc?.name),
      x: ob.x,
      y: ob.y,
      bodyBBox: ob.bodyBBox,
      fullBBox: ob.fullBBox,
      pins: rawPins.map((p) => ({
        designator: ob.ref,
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: p.x,
        y: p.y,
        rotation: p.rotation,
      })),
    };
  });

  return {
    components,
    wires: pageData.wires.map((w) => ({ net: w.net, segments: w.segments })),
    flagsAndPorts: pageData.flagsAndPorts.map((fp) => ({
      kind: fp.kind,
      net: fp.net,
      x: fp.x,
      y: fp.y,
      rotation: fp.rotation,
      componentName: fp.componentName,
      textBBox: fp.bbox,
    })),
    standaloneLabels: pageData.standaloneNetLabels.map((lb) => ({
      x: lb.x,
      y: lb.y,
      text: lb.text,
      bbox: estimateSchematicTextBBox(lb.x, lb.y, lb.text, 10),
    })),
    ...(parsedNetlist ? { netPins: parsedNetlist.nets } : {}),
  };
}

export async function auditSchematic(bridge: EdaBridge, input: AuditSchematicInput = {}) {
  const scope = input.scope === 'project' ? 'project' : 'page';
  const gridMode: 'auto' | 5 | 10 = input.grid === 5 || input.grid === 10 ? input.grid : 'auto';
  const compareBlueprints = input.compare_blueprints !== false;
  const shouldRunDrc = input.run_drc !== false;

  // Always load workspace blueprints so discoverClusters keeps stable module grouping
  // even when compare_blueprints=false (which only skips blueprint vs netlist diffing).
  const blueprints = await loadWorkspaceBlueprints(input.cwd);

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
    draft_judge?: DraftJudgeReport;
  }> = [];
  const collectedPages: CollectedPagePrimitives[] = [];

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
      collectedPages.push(pageData);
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
        collectedPages.push(pageData);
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

  // Electrical checks: global parsed netlist + DRC + blueprint diff + electrical intent gates (E008/I001/I002)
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

  let blueprintsToCheck = blueprints;
  let skippedOtherPageModules: string[] = [];
  if (scope === 'page' && pageReports.length === 1 && blueprints.length > 0) {
    const pageRefs = new Set(
      pageReports[0].geometry.clusters.flatMap((c) => c.refs.map((r) => r.toUpperCase())),
    );
    const pageNameLow = pageReports[0].page.toLowerCase();
    const onPage = blueprints.filter(
      (bp) =>
        bp.refs.some((r) => pageRefs.has(r.toUpperCase())) ||
        (pageNameLow && bp.module.toLowerCase().includes(pageNameLow)),
    );
    if (onPage.length > 0) {
      blueprintsToCheck = onPage;
      const onPageIds = new Set(onPage.map((b) => b.taskId));
      skippedOtherPageModules = blueprints
        .filter((b) => !onPageIds.has(b.taskId))
        .map((b) => b.taskId);
    }
  }

  const blueprintDiff =
    compareBlueprints && parsedNetlist && blueprintsToCheck.length > 0
      ? {
          ...compareBlueprintsWithNetlist(blueprintsToCheck, parsedNetlist),
          ...(skippedOtherPageModules.length > 0
            ? { skipped_other_page_modules: skippedOtherPageModules }
            : {}),
        }
      : undefined;

  // Summarize key counts for crisp decision-making
  const totalOutOfSheet = pageReports.reduce((s, r) => s + r.geometry.out_of_sheet.length, 0);
  const totalOffGrid = pageReports.reduce((s, r) => s + r.geometry.off_grid.length, 0);
  const totalOverlaps = pageReports.reduce(
    (s, r) => s + r.geometry.cluster_spacing_issues.filter((x) => x.severity === 'overlap').length,
    0,
  );
  const totalOrphanWires = pageReports.reduce((s, r) => s + r.geometry.orphan_wire_ids.length, 0);
  const totalDanglingWireStubs = pageReports.reduce((s, r) => s + r.geometry.dangling_wire_stubs.length, 0);
  const totalWireIntrusions = pageReports.reduce((s, r) => s + r.geometry.wire_intrusion_issues.length, 0);
  const totalPinExitBends = pageReports.reduce((s, r) => s + r.geometry.pin_exit_bends_count, 0);
  const totalCrossingSites = pageReports.reduce((s, r) => s + r.geometry.wire_crossings.crossing_sites, 0);
  const totalWireSegments = pageReports.reduce((s, r) => s + r.geometry.wire_crossings.total_wire_segments, 0);
  const aggregateWireCrossings: WireCrossingStats = {
    crossing_sites: totalCrossingSites,
    total_wire_segments: totalWireSegments,
    crossing_ratio: totalWireSegments > 0 ? Number((totalCrossingSites / totalWireSegments).toFixed(4)) : 0,
  };
  const anyOverflow = pageReports.some((r) => r.geometry.sheet_overflow);

  const drcChecked = Boolean(drc && 'ok' in drc && drc.ok === true);
  const drcErrors = drc && 'error_count' in drc ? (drc.error_count ?? 0) : 0;
  const drcWarnings = drc && 'warning_count' in drc ? (drc.warning_count ?? 0) : 0;
  const bpHardIssues =
    (blueprintDiff?.missing_components.length ?? 0) + (blueprintDiff?.net_issues.length ?? 0);

  const pinDirectionMap = new Map<string, string>();
  const officialOverlaps: Array<{ page: string; overlaps: unknown[] }> = [];
  if (parsedNetlist) {
    // Opportunistically harvest official pin electrical directions (for E008) & official AABB overlaps via v4.1.91+ CLI APIs
    for (const pr of pageReports) {
      try {
        const srcId = await resolveSourcePageIdentity(bridge, pr.page);
        if (srcId) {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId: srcId.projectId,
                schematicName: srcId.schematicName,
                pageName: srcId.pageName,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            8000,
          )) as Record<string, unknown> | undefined;
          if (elemRes && elemRes.ok === true && Array.isArray(elemRes.value)) {
            const icComps = (elemRes.value as Array<Record<string, unknown>>).filter(
              (el) => str(el.type) === 'Component' && /^U\d+$/i.test(str(el.designator)),
            );
            await Promise.all(
              icComps.slice(0, 20).map(async (c) => {
                const pid = str(c.primitiveId);
                const des = str(c.designator).toUpperCase();
                if (!pid || !des) return;
                const pg = (await bridge.callEda(
                  'sch_SourcePin.getGeometry',
                  [
                    {
                      projectId: srcId.projectId,
                      schematicName: srcId.schematicName,
                      pageName: srcId.pageName,
                      primitiveId: pid,
                    },
                  ],
                  6000,
                )) as Record<string, unknown> | undefined;
                if (pg && pg.ok === true && Array.isArray(pg.value)) {
                  for (const pin of pg.value as Array<Record<string, unknown>>) {
                    const num = str(pin.pinNumber).toUpperCase();
                    const dir = str(pin.direction);
                    if (num && dir) pinDirectionMap.set(`${des}.${num}`, dir);
                  }
                }
              }),
            );
          }
        }
      } catch {
        // Older client or test mock without SourcePin.getGeometry — non-fatal
      }
    }
    try {
      const ov = (await bridge.callEda('sch_Document.checkComponentOverlaps', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (ov && Array.isArray(ov.overlaps) && ov.overlaps.length > 0) {
        officialOverlaps.push({
          page: pageReports[0]?.page ?? 'active',
          overlaps: ov.overlaps,
        });
      }
    } catch {
      // Older client or test mock without checkComponentOverlaps — non-fatal
    }
  }

  const allPageFlags: AuditPageFlagRecord[] = collectedPages.flatMap((pd) =>
    pd.flagsAndPorts
      .filter((fp) => fp.kind === 'netflag')
      .map((fp) => {
        const railKind = classifyPowerOrGroundNet(fp.net);
        const flagKind: AuditPageFlagRecord['kind'] =
          railKind === 'GND' || isGroundNetName(fp.net) || /gnd|vss/i.test(fp.componentName)
            ? 'GND'
            : railKind === 'VCC' || /power|vcc|vdd/i.test(fp.componentName)
              ? 'VCC'
              : 'NET';
        return {
          kind: flagKind,
          net: fp.net,
          x: fp.x,
          y: fp.y,
        };
      }),
  );
  const electricalIntentIssues = parsedNetlist
    ? analyzeElectricalIntent(parsedNetlist, pinDirectionMap, allPageFlags)
    : [];
  const electricalIntentErrors = electricalIntentIssues.filter((i) => i.severity === 'error').length;
  const electricalIntentWarnings = electricalIntentIssues.filter((i) => i.severity === 'warning').length;
  const unnamedVoltageRails = parsedNetlist ? detectUnnamedVoltagePowerRails(parsedNetlist) : [];
  const verdictInfo = computeSchematicAuditVerdict({
    netlistError,
    drcRequested: shouldRunDrc,
    drcChecked,
    drcErrors,
    drcWarnings,
    bpHardIssues,
    electricalIntentErrors,
    electricalIntentWarnings,
    outOfSheet: totalOutOfSheet,
    overlaps: totalOverlaps,
    wireIntrusions: totalWireIntrusions,
    officialOverlaps: officialOverlaps.length,
    danglingPorts: danglingPorts.length,
    danglingWireStubs: totalDanglingWireStubs,
    orphanWires: totalOrphanWires,
    pinExitBends: totalPinExitBends,
    unnamedVoltageRails,
  });

  // 挂载点 ④：按 BOM + 网名提取 ≤ 3 条针对性审图经验清单
  let lessonChecklist: Array<{ lesson_id: string; title: string; matched_by: string; check: string }> = [];
  if (parsedNetlist) {
    try {
      const nlComponents = parsedNetlist.components.map((c) => ({
        ref: c.designator,
        part: c.part || c.value,
        lcsc: c.lcsc,
      }));
      const nlNets: Record<string, string[]> = {};
      for (const [netName, pins] of parsedNetlist.nets.entries()) {
        nlNets[netName] = pins.map((p) => `${p.designator}.${p.pin}`);
      }
      lessonChecklist = getLessonSkillStore().matchAuditChecklist(
        { components: nlComponents, nets: nlNets },
        3,
      );
    } catch {
      lessonChecklist = [];
    }
  }

  // Optional `Draft-Judge` (SchCriticGNN v3) readability & Top-K worst component evaluation (graceful no-op when ORT unavailable)
  const useDraftJudge = input.use_draft_judge !== false;
  const pageJudgeReports: Array<{ page: string; report: DraftJudgeReport; alerts: DraftJudgeAlert[] }> = [];
  if (useDraftJudge && collectedPages.length > 0) {
    for (let i = 0; i < collectedPages.length; i++) {
      const pd = collectedPages[i];
      if (pd.obstacles.length === 0) continue;
      try {
        const judgeInput = buildDraftJudgePageInput(pd, parsedNetlist);
        const judge = await runDraftJudgeAdvisor(judgeInput, { topK: 5, minDefectProb: 0.12 });
        if (judge) {
          const alerts = translateDraftJudgeAlerts(judge, judgeInput, 0.58);
          if (pageReports[i]) pageReports[i].draft_judge = judge;
          pageJudgeReports.push({ page: pd.pageName, report: judge, alerts });
        }
      } catch {
        // Silent degradation to deterministic audit
      }
    }
  }
  const aggregateJudgeAlerts = pageJudgeReports
    .flatMap((x) => x.alerts.map((a) => ({ page: x.page, ...a })))
    .sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref))
    .slice(0, 8);
  const draftJudgeAggregate =
    pageJudgeReports.length > 0
      ? {
          model: 'Draft-Judge' as const,
          model_id: 'draft_judge' as const,
          pages_scored: pageJudgeReports.length,
          min_readability_score: Math.min(...pageJudgeReports.map((x) => x.report.readability_score)),
          mean_readability_score: Number(
            (
              pageJudgeReports.reduce((s, x) => s + x.report.readability_score, 0) /
              pageJudgeReports.length
            ).toFixed(4),
          ),
          min_readability_index: Math.min(...pageJudgeReports.map((x) => x.report.readability_index)),
          top_k_worst: pageJudgeReports
            .flatMap((x) => x.report.top_k_worst.map((w) => ({ page: x.page, ...w })))
            .sort((a, b) => b.defect_score - a.defect_score || a.ref.localeCompare(b.ref))
            .slice(0, 8),
          ...(aggregateJudgeAlerts.length > 0 ? { alerts: aggregateJudgeAlerts } : {}),
        }
      : undefined;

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
      audit_verdict: verdictInfo.verdict,
      ...(verdictInfo.blockers.length > 0 ? { blockers: verdictInfo.blockers } : {}),
      ...(verdictInfo.open_items.length > 0 ? { open_items: verdictInfo.open_items } : {}),
      drc_errors: drcErrors,
      drc_warnings: drcWarnings,
      blueprint_hard_issues: bpHardIssues,
      dangling_ports: danglingPorts.length,
      single_pin_nets: singlePinNets.length,
      out_of_sheet_clusters: totalOutOfSheet,
      off_grid_clusters: totalOffGrid,
      overlapping_cluster_pairs: totalOverlaps,
      orphan_wires: totalOrphanWires,
      dangling_wire_stubs: totalDanglingWireStubs,
      wire_intrusion_issues: totalWireIntrusions,
      pin_exit_bends: totalPinExitBends,
      wire_crossings: aggregateWireCrossings,
      electrical_intent_errors: electricalIntentErrors,
      electrical_intent_warnings: electricalIntentWarnings,
      ...(unnamedVoltageRails.length > 0 ? { unnamed_voltage_rails: unnamedVoltageRails } : {}),
      sheet_overflow: anyOverflow,
      recommended_tidy_ops: recommendedTidyOps,
      ...(draftJudgeAggregate ? { draft_judge_readability_score: draftJudgeAggregate.min_readability_score } : {}),
    },
    ...(draftJudgeAggregate ? { draft_judge: draftJudgeAggregate } : {}),
    pages: pageReports,
    electrical: {
      ...(netlistError ? { netlist_error: netlistError } : {}),
      drc,
      dangling_ports: danglingPorts,
      single_pin_nets: singlePinNets.slice(0, 40),
      ...(unnamedVoltageRails.length > 0 ? { unnamed_voltage_rails: unnamedVoltageRails } : {}),
      ...(electricalIntentIssues.length > 0 ? { electrical_intent_issues: electricalIntentIssues } : {}),
      ...(lessonChecklist.length > 0 ? { lesson_checklist: lessonChecklist } : {}),
      ...(officialOverlaps.length > 0 ? { official_overlaps: officialOverlaps } : {}),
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
  | 'clean_orphan_wires'
  | 'reannotate';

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
  /** Optional scope for `reannotate` operation: `'project'` (default when target_page omitted) or `'page'` */
  reannotate_scope?: 'page' | 'project';
  /** Optional toggle for `Draft-Judge` priority guidance during tidy/reflow (default: true; degrades silently when ORT is unavailable) */
  use_draft_judge?: boolean;
  /** When `reflow_modules` overflows the current sheet, automatically enlarge sheet size (A3->A2->A1) before packing instead of failing (default: true for reflow_modules) */
  auto_enlarge_sheet?: boolean;
  /** When `reflow_modules` runs on a single-module page, split into independent physical connected sub-blocks so every subcircuit can be neatly arranged (default: true for reflow_modules) */
  split_subclusters?: boolean;
  /** Optional cluster grouping strategy for reflow/moves: `'physical'` (default), `'frame'`, `'net'`, or `'proximity'` */
  group_by?: TidyGroupBy;
  cwd?: string;
}

export interface ReannotatePlanEntry {
  pageName: string;
  pageUuid: string;
  oldRef: string;
  newRef: string;
  prefix: string;
  primitiveIds: string[];
  anchorX: number;
  anchorY: number;
}

export interface ReannotateResult {
  ok: boolean;
  dry_run: boolean;
  scope: 'page' | 'project';
  total_components: number;
  renamed_count: number;
  ref_map: Record<string, string>;
  circuit_yamls_updated: string[];
  by_page: Array<{ page: string; total: number; renamed: number }>;
  warnings?: string[];
  error?: string;
}

async function syncReannotatedRefsToCircuitYamls(
  cwd: string | undefined,
  refMap: Record<string, string>,
): Promise<string[]> {
  if (!cwd || Object.keys(refMap).length === 0) return [];
  const modsDir = path.join(cwd, '.eda-agent', 'modules');
  let entries: string[];
  try {
    entries = await fs.readdir(modsDir);
  } catch {
    return [];
  }
  const upperMap = new Map<string, string>();
  for (const [oldRef, newRef] of Object.entries(refMap)) {
    if (oldRef !== newRef) upperMap.set(oldRef.toUpperCase(), newRef);
  }
  if (upperMap.size === 0) return [];

  const updatedPaths: string[] = [];
  for (const name of entries) {
    const circuitPath = path.join(modsDir, name, 'circuit.yaml');
    try {
      const raw = await fs.readFile(circuitPath, 'utf8');
      const parsed = parseCircuitYaml(raw);
      let changed = false;
      for (const comp of parsed.components) {
        const mapped = upperMap.get(comp.ref.trim().toUpperCase());
        if (mapped && mapped !== comp.ref) {
          comp.ref = mapped;
          changed = true;
        }
      }
      for (const [netName, eps] of Object.entries(parsed.nets)) {
        parsed.nets[netName] = eps.map((ep) => {
          const dot = ep.indexOf('.');
          if (dot <= 0) return ep;
          const refPart = ep.slice(0, dot).trim();
          const mapped = upperMap.get(refPart.toUpperCase());
          if (mapped && mapped !== refPart) {
            changed = true;
            return `${mapped}${ep.slice(dot)}`;
          }
          return ep;
        });
      }
      if (changed) {
        await fs.writeFile(circuitPath, stringifyCircuitYaml(parsed), 'utf8');
        updatedPaths.push(circuitPath.replace(/\\/g, '/'));
      }
    } catch {
      // Skip incomplete or unreadable module files
    }
  }
  return updatedPaths;
}

export async function runSchematicReannotation(
  bridge: EdaBridge,
  options: {
    targetPage?: string;
    targetPageUuid?: string;
    scope?: 'page' | 'project';
    dryRun: boolean;
    cwd?: string;
    autoRollback: boolean;
  },
): Promise<ReannotateResult> {
  const effectiveScope: 'page' | 'project' = options.scope ?? (options.targetPage ? 'page' : 'project');
  const warnings: string[] = [];

  let originalDocUuid = '';
  try {
    const curDoc = (await bridge.callEda('dmt_EditorControl.getCurrentDocumentInfo', [], 6000)) as
      | Record<string, unknown>
      | undefined;
    originalDocUuid = str(curDoc?.uuid);
  } catch {
    // Non-fatal
  }

  let pages: Array<{ name: string; uuid: string }> = [];
  try {
    const rawPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 8000)) as
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(rawPages)) {
      pages = rawPages
        .map((p, idx) => ({
          name: str(p.name) || `Page${idx + 1}`,
          uuid: str(p.uuid),
        }))
        .filter((p) => Boolean(p.uuid));
    }
  } catch {
    // Fallback to active page below
  }
  if (pages.length === 0) {
    pages = [{ name: options.targetPage || 'CurrentPage', uuid: options.targetPageUuid || originalDocUuid || '' }];
  }

  const normalizeMatch = (s?: string) => (s ?? '').trim().toLowerCase();
  const isTargetPage = (pg: { name: string; uuid: string }): boolean => {
    if (effectiveScope === 'project') return true;
    if (options.targetPageUuid && pg.uuid === options.targetPageUuid) return true;
    if (options.targetPage && normalizeMatch(pg.name) === normalizeMatch(options.targetPage)) return true;
    return pages.length === 1;
  };

  const restoreOriginalPage = async () => {
    if (!originalDocUuid) return;
    try {
      const curDoc = (await bridge.callEda('dmt_EditorControl.getCurrentDocumentInfo', [], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (str(curDoc?.uuid) !== originalDocUuid) {
        await bridge.callEda('dmt_EditorControl.openDocument', [originalDocUuid], 8000);
      }
    } catch {
      // Non-fatal
    }
  };

  interface LogicalPart {
    pageName: string;
    pageUuid: string;
    oldRef: string;
    prefix: string;
    oldNum: number;
    primitiveIds: string[];
    anchorX: number;
    anchorY: number;
  }

  const allPageParts: Array<{ page: { name: string; uuid: string }; parts: LogicalPart[]; inScope: boolean }> = [];
  let activeUuid = originalDocUuid;

  try {
    for (const pg of pages) {
      if (pg.uuid && pg.uuid !== activeUuid && pages.length > 1) {
        await bridge.callEda('dmt_EditorControl.openDocument', [pg.uuid], 8000);
        activeUuid = pg.uuid;
      }
      const rawComps = await fetchAllSchematicComponents(bridge, { types: ['part'] });
      const byRef = new Map<string, LogicalPart>();
      for (const c of Array.isArray(rawComps) ? rawComps : []) {
        if (str(c.componentType) !== 'part') continue;
        const pid = str(c.primitiveId);
        const ref = str(c.designator).trim();
        if (!pid || !ref) continue;
        const m = /^([A-Za-z]+)(\d+)$/.exec(ref);
        if (!m) continue;
        const prefix = m[1].toUpperCase();
        const oldNum = Number(m[2]);
        const cx = Number(c.x ?? 0);
        const cy = Number(c.y ?? 0);
        const key = ref.toUpperCase();
        const existing = byRef.get(key);
        if (existing) {
          existing.primitiveIds.push(pid);
          if (cx < existing.anchorX || (Math.abs(cx - existing.anchorX) <= 1 && cy > existing.anchorY)) {
            existing.anchorX = cx;
            existing.anchorY = cy;
          }
        } else {
          byRef.set(key, {
            pageName: pg.name,
            pageUuid: pg.uuid,
            oldRef: ref,
            prefix,
            oldNum,
            primitiveIds: [pid],
            anchorX: cx,
            anchorY: cy,
          });
        }
      }
      const parts = Array.from(byRef.values()).sort((a, b) => {
        const colA = Math.floor(a.anchorX / 60);
        const colB = Math.floor(b.anchorX / 60);
        if (colA !== colB) return colA - colB;
        if (Math.abs(a.anchorY - b.anchorY) > 10) return b.anchorY - a.anchorY;
        if (Math.abs(a.anchorX - b.anchorX) > 1) return a.anchorX - b.anchorX;
        return a.oldRef.localeCompare(b.oldRef);
      });
      allPageParts.push({ page: pg, parts, inScope: isTargetPage(pg) });
    }

    // Track numbers already occupied on out-of-scope pages (when scope='page')
    const lockedNumsByPrefix = new Map<string, Set<number>>();
    for (const grp of allPageParts) {
      if (grp.inScope) continue;
      for (const pt of grp.parts) {
        let set = lockedNumsByPrefix.get(pt.prefix);
        if (!set) {
          set = new Set<number>();
          lockedNumsByPrefix.set(pt.prefix, set);
        }
        set.add(pt.oldNum);
      }
    }

    const nextNumByPrefix = new Map<string, number>();
    const plan: ReannotatePlanEntry[] = [];
    const byPageSummary: Array<{ page: string; total: number; renamed: number }> = [];
    const refMap: Record<string, string> = {};
    let totalComponents = 0;

    for (const grp of allPageParts) {
      if (!grp.inScope) continue;
      let pageRenamed = 0;
      for (const pt of grp.parts) {
        totalComponents += 1;
        const locked = lockedNumsByPrefix.get(pt.prefix);
        let candidate = nextNumByPrefix.get(pt.prefix) ?? 1;
        while (locked?.has(candidate)) candidate += 1;
        nextNumByPrefix.set(pt.prefix, candidate + 1);
        const newRef = `${pt.prefix}${candidate}`;
        plan.push({
          pageName: pt.pageName,
          pageUuid: pt.pageUuid,
          oldRef: pt.oldRef,
          newRef,
          prefix: pt.prefix,
          primitiveIds: pt.primitiveIds,
          anchorX: pt.anchorX,
          anchorY: pt.anchorY,
        });
        if (pt.oldRef !== newRef) {
          refMap[pt.oldRef] = newRef;
          pageRenamed += 1;
        }
      }
      byPageSummary.push({ page: grp.page.name, total: grp.parts.length, renamed: pageRenamed });
    }

    const changedEntries = plan.filter((e) => e.oldRef !== e.newRef);

    if (options.dryRun || changedEntries.length === 0) {
      await restoreOriginalPage();
      return {
        ok: true,
        dry_run: options.dryRun,
        scope: effectiveScope,
        total_components: totalComponents,
        renamed_count: changedEntries.length,
        ref_map: refMap,
        circuit_yamls_updated: [],
        by_page: byPageSummary,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    // Two-phase collision-free rename across target page(s)
    const appliedHistory: Array<{ pageUuid: string; pid: string; oldRef: string }> = [];
    const entriesByPage = new Map<string, ReannotatePlanEntry[]>();
    for (const e of changedEntries) {
      const list = entriesByPage.get(e.pageUuid) ?? [];
      list.push(e);
      entriesByPage.set(e.pageUuid, list);
    }

    try {
      let tmpCounter = 1;
      const tmpByEntry = new Map<ReannotatePlanEntry, string>();
      // Phase A: oldRef -> unique temporary placeholder
      for (const [pgUuid, list] of entriesByPage.entries()) {
        if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
          await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
          activeUuid = pgUuid;
        }
        for (const e of list) {
          const tmpRef = `ZZTMP${tmpCounter++}`;
          tmpByEntry.set(e, tmpRef);
          for (const pid of e.primitiveIds) {
            await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: tmpRef }], 8000);
            appliedHistory.push({ pageUuid: pgUuid, pid, oldRef: e.oldRef });
          }
        }
      }
      // Phase B: temporary placeholder -> final newRef
      for (const [pgUuid, list] of entriesByPage.entries()) {
        if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
          await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
          activeUuid = pgUuid;
        }
        for (const e of list) {
          for (const pid of e.primitiveIds) {
            await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: e.newRef }], 8000);
          }
        }
      }
    } catch (renameErr) {
      if (options.autoRollback && appliedHistory.length > 0) {
        const byPg = new Map<string, Array<{ pid: string; oldRef: string }>>();
        for (const h of appliedHistory) {
          const arr = byPg.get(h.pageUuid) ?? [];
          arr.push({ pid: h.pid, oldRef: h.oldRef });
          byPg.set(h.pageUuid, arr);
        }
        for (const [pgUuid, items] of byPg.entries()) {
          try {
            if (pgUuid && pgUuid !== activeUuid && pages.length > 1) {
              await bridge.callEda('dmt_EditorControl.openDocument', [pgUuid], 8000);
              activeUuid = pgUuid;
            }
            for (const item of items) {
              await bridge.callEda('sch_PrimitiveComponent.modify', [item.pid, { designator: item.oldRef }], 6000);
            }
          } catch {
            // Best-effort rollback
          }
        }
      }
      await restoreOriginalPage();
      return {
        ok: false,
        dry_run: false,
        scope: effectiveScope,
        total_components: totalComponents,
        renamed_count: 0,
        ref_map: {},
        circuit_yamls_updated: [],
        by_page: byPageSummary,
        error: `位号重排执行失败${options.autoRollback ? '（已尝试回滚原位号）' : ''}: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`,
      };
    }

    await restoreOriginalPage();
    clearNetlistCache();

    // Sync renamed refs back into .eda-agent/modules/*/circuit.yaml atomically
    const updatedYamls = await syncReannotatedRefsToCircuitYamls(options.cwd, refMap);

    return {
      ok: true,
      dry_run: false,
      scope: effectiveScope,
      total_components: totalComponents,
      renamed_count: changedEntries.length,
      ref_map: refMap,
      circuit_yamls_updated: updatedYamls,
      by_page: byPageSummary,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    await restoreOriginalPage();
    return {
      ok: false,
      dry_run: options.dryRun,
      scope: effectiveScope,
      total_components: 0,
      renamed_count: 0,
      ref_map: {},
      circuit_yamls_updated: [],
      by_page: [],
      error: `位号重排准备异常: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

interface CanvasRollbackSnapshot {
  comps: Array<{ pid: string; x: number; y: number }>;
  recreatedFlagsPorts: Array<{ newPid: string; raw: Record<string, unknown> }>;
  createdWireIds: string[];
  texts: Array<{ pid: string; x: number; y: number }>;
  rects: Array<{ pid: string; topLeftX: number; topLeftY: number; width: number; height: number }>;
  polys: Array<{ pid: string; line: unknown }>;
  attrs: Array<{ pid: string; x: number; y: number }>;
  createdRectIds: string[];
  createdTextIds: string[];
  deletedWires: Array<{ segments: Array<[Point2D, Point2D]>; rawLine: unknown; net: string }>;
}

/**
 * Recreate a wire cleanly segment-by-segment at (dx, dy) while preserving its explicit net label.
 * EasyEDA Pro's `sch_PrimitiveWire.getAll()` returns merged multi-branch wires as flat [x1,y1,x2,y2,x3,y3,x4,y4]
 * arrays, AND calling `sch_PrimitiveWire.modify(wid, { line })` in-place strips `net` labels and causes
 * mid-flight auto-merges with unmoved wires (destroying primitiveIds and breaking rollback).
 * Recreating per-segment with `sch_PrimitiveWire.create([ax,ay,bx,by], net)` avoids both bugs completely.
 */
async function recreateWireFromSegments(
  bridge: EdaBridge,
  segments: Array<[Point2D, Point2D]>,
  rawLine: unknown,
  net: string,
  dx: number,
  dy: number,
): Promise<string[]> {
  const cleanNet = net && !AUTO_NET_RE.test(net) ? net.trim() : '';
  const createdIds: string[] = [];
  if (segments.length === 0) {
    const shifted = dx === 0 && dy === 0 ? rawLine : shiftWireLine(rawLine, dx, dy);
    const res = (await bridge
      .callEda('sch_PrimitiveWire.create', cleanNet ? [shifted, cleanNet] : [shifted], 8000)
      .catch(() => undefined)) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (wid) createdIds.push(wid);
    return createdIds;
  }

  // Pick the longest horizontal segment (or overall longest) to carry the wire's net label once
  let labelIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i];
    const len = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    const isHoriz = Math.abs(b.y - a.y) <= 0.5;
    const score = len + (isHoriz ? 1000 : 0);
    if (score > bestScore) {
      bestScore = score;
      labelIdx = i;
    }
  }

  for (let i = 0; i < segments.length; i++) {
    const [a, b] = segments[i];
    const segLine = [
      roundHalf(a.x + dx),
      roundHalf(a.y + dy),
      roundHalf(b.x + dx),
      roundHalf(b.y + dy),
    ];
    const segNet = i === labelIdx && cleanNet ? cleanNet : undefined;
    const res = (await bridge
      .callEda('sch_PrimitiveWire.create', segNet ? [segLine, segNet] : [segLine], 8000)
      .catch(() => undefined)) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (wid) createdIds.push(wid);
  }
  return createdIds;
}

async function restoreCanvasSnapshot(bridge: EdaBridge, snap: CanvasRollbackSnapshot): Promise<void> {
  if (snap.createdRectIds.length > 0) {
    await bridge.callEda('sch_PrimitiveRectangle.delete', [snap.createdRectIds], 8000).catch(() => {});
  }
  if (snap.createdTextIds.length > 0) {
    await bridge.callEda('sch_PrimitiveText.delete', [snap.createdTextIds], 8000).catch(() => {});
  }
  // Delete ALL shifted wires created during forward pass BEFORE recreating originals (prevents any auto-merge collision!)
  if (snap.createdWireIds.length > 0) {
    await bridge.callEda('sch_PrimitiveWire.delete', [snap.createdWireIds], 8000).catch(() => {});
  }
  for (const c of snap.comps) {
    await bridge.callEda('sch_PrimitiveComponent.modify', [c.pid, { x: c.x, y: c.y }], 6000).catch(() => {});
  }
  for (const fp of snap.recreatedFlagsPorts) {
    await moveOrModifyNetFlagOrPort(
      bridge,
      { ...fp.raw, primitiveId: fp.newPid },
      {
        x: roundHalf(Number(fp.raw.x ?? 0)),
        y: roundHalf(Number(fp.raw.y ?? 0)),
        rotation: normalizeRotation90(Number(fp.raw.rotation ?? 0)),
        mirror: Boolean(fp.raw.mirror),
        net: str(fp.raw.net) || str(fp.raw.name),
      },
    ).catch(() => {});
  }
  for (const dw of snap.deletedWires) {
    await recreateWireFromSegments(bridge, dw.segments, dw.rawLine, dw.net, 0, 0).catch(() => {});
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
  if (snap.deletedWires.length > 0 || snap.recreatedFlagsPorts.length > 0) {
    const synced = await waitForSchematicDocsConsistent(bridge, 10000);
    if (!synced) await new Promise((r) => setTimeout(r, 200));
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
  // For post-build `reflow_modules` on a single-task page (e.g. 7 independent power subcircuits on P1_Power),
  // discover independent physical connected sub-blocks instead of collapsing the entire page into 1 immovable blueprint monolith!
  const pageRefsSet = new Set(pageData.obstacles.map((o) => o.ref.toUpperCase()));
  const matchedBlueprintsOnPage = blueprints.filter((bp) =>
    bp.refs.some((r) => pageRefsSet.has(r.toUpperCase())),
  );
  const groupBy: TidyGroupBy =
    input.group_by === 'frame' || input.group_by === 'net' || input.group_by === 'proximity'
      ? input.group_by
      : 'physical';
  const shouldSplitSubclusters =
    (opSet.has('reflow_modules') &&
      input.split_subclusters !== false &&
      matchedBlueprintsOnPage.length <= 1) ||
    groupBy !== 'physical';
  const discovery = discoverClusters({
    obstacles: pageData.obstacles,
    pins: pageData.allPins,
    wires: pageData.wires,
    flagsAndPorts: pageData.flagsAndPorts,
    rectangles: pageData.rectangles,
    texts: pageData.texts,
    polygons: pageData.polygons,
    blueprintModules: shouldSplitSubclusters ? [] : blueprints,
    groupBy,
  });

  // Accumulate per-cluster total rigid-body shift (dx, dy)
  const totalShift = new Map<string, { dx: number; dy: number; reasons: string[] }>();
  for (const cl of discovery.clusters) {
    totalShift.set(cl.id, { dx: 0, dy: 0, reasons: [] });
  }

  const notes: string[] = [...discovery.bridgeWireWarnings];

  // Optional `Draft-Judge` readability scan to identify worst components, polish suggestions & cluster priority
  let tidyDraftJudge: DraftJudgeReport | undefined;
  let tidyPolishSuggestions: DraftJudgeAlert[] = [];
  let draftJudgeClusterOrder: string[] | undefined;
  const clusterDefectScore = new Map<string, { score: number; worstRefs: string[] }>();
  if (input.use_draft_judge !== false && pageData.obstacles.length > 0) {
    try {
      // Never issue an extra `sch_Netlist.getNetlist` RPC before `beforeFingerprint` — `buildDraftJudgePageInput`
      // infers pin nets cleanly from wire segments and net flags already in `pageData`.
      const judgeInput = buildDraftJudgePageInput(pageData, null);
      const judge = await runDraftJudgeAdvisor(judgeInput, { topK: 8 });
      if (judge) {
        tidyDraftJudge = judge;
        tidyPolishSuggestions = translateDraftJudgeAlerts(judge, judgeInput, 0.55);
        const worstByRef = new Map(judge.top_k_worst.map((w) => [w.ref.toUpperCase(), w]));
        for (const cl of discovery.clusters) {
          let maxScore = 0;
          const hitRefs: string[] = [];
          for (const r of cl.refs) {
            const w = worstByRef.get(r.toUpperCase());
            if (w) {
              if (w.defect_score > maxScore) maxScore = w.defect_score;
              hitRefs.push(`${w.ref}(${w.primary_defect})`);
            }
          }
          clusterDefectScore.set(cl.id, { score: maxScore, worstRefs: hitRefs });
        }
        const ranked = discovery.clusters
          .slice()
          .sort((a, b) => (clusterDefectScore.get(b.id)?.score ?? 0) - (clusterDefectScore.get(a.id)?.score ?? 0));
        if (ranked.length > 1 && (clusterDefectScore.get(ranked[0].id)?.score ?? 0) >= 0.45) {
          draftJudgeClusterOrder = ranked.map((c) => c.id);
          const topInfo = clusterDefectScore.get(ranked[0].id);
          notes.push(
            `Draft-Judge 审美优先队列（readability=${judge.readability_score}）：优先整修 ${ranked[0].id} [${(topInfo?.worstRefs ?? []).slice(0, 3).join(', ')}]`,
          );
        }
      }
    } catch {
      // Graceful degradation to pure deterministic tidy
    }
  }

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
  let enlargedSheetTo: string | undefined;
  let autoEnlargeAvailable: boolean | undefined;
  let autoEnlargeBlockedReason: string | undefined;
  let effectiveSafeArea: SheetSafeArea = pageData.safeArea;
  const titleBlockReady = isTitleBlockDataReady(target.pageInfo ?? null, effectiveSafeArea);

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

    const defaultReflowOrder =
      mode === 'reflow'
        ? shouldSplitSubclusters
          ? orderClustersByElectricalFlow(discovery.clusters, pageData)
          : draftJudgeClusterOrder
        : undefined;
    const effectiveGap =
      input.module_gap ?? (mode === 'reflow' && discovery.clusters.length >= 2 ? 95 : undefined);

    let plan = planHomingAndReflow(layoutBoxes, effectiveSafeArea, {
      mode,
      moduleGap: effectiveGap,
      clusterOrder: input.cluster_order ?? defaultReflowOrder,
      explicitMoves: input.explicit_moves,
    });
    notes.push(...plan.notes);

    // Wall-free draft desk payoff:
    // 1) When `reflow_modules` overflows the current sheet, auto-enlarge to the tightest standard sheet (A3 -> A2 -> A1 -> A0).
    // 2) When the current sheet is oversized (e.g. A2/A1 with huge empty margins) and all real post-wiring blocks
    //    fit cleanly inside A3 with generous breathing room (>= 95 gap), right-size back to A3 so no half-page desert remains!
    const allowAutoEnlarge = opSet.has('reflow_modules') && input.auto_enlarge_sheet !== false;
    const suggestedPresetKey = plan.suggested_sheet_size?.trim().toUpperCase();
    const currentSizeKey = (effectiveSafeArea.page_size ?? '').trim().toUpperCase();
    const canAutoRightSizeToA3 =
      allowAutoEnlarge &&
      !plan.sheet_overflow &&
      !(Array.isArray(input.explicit_moves) && input.explicit_moves.length > 0) &&
      (currentSizeKey === 'A2' || currentSizeKey === 'A1') &&
      'A3' in SHEET_PRESETS;
    const canAutoEnlargeTo =
      allowAutoEnlarge &&
      plan.sheet_overflow &&
      suggestedPresetKey &&
      suggestedPresetKey in SHEET_PRESETS
        ? suggestedPresetKey
        : canAutoRightSizeToA3
          ? 'A3'
          : undefined;

    if (canAutoEnlargeTo && !titleBlockReady) {
      autoEnlargeAvailable = false;
      autoEnlargeBlockedReason = `当前图页立创 titleBlockData 为空对象 {}（明细表定义尚未就绪），API 无法自动升级至 ${canAutoEnlargeTo} 或关闭明细表`;
      notes.push(
        `自动扩图不可用：当前图页立创 titleBlockData 未就绪，无法通过 API 升级至 ${canAutoEnlargeTo}；请改用 explicit_moves 在当前图幅安全区排布（避开右下角标题栏 title_block_bbox）或拆分模块至新页。`,
      );
    } else if (canAutoEnlargeTo) {
      const preset = SHEET_PRESETS[canAutoEnlargeTo];
      const nextSafeArea: SheetSafeArea = {
        ...effectiveSafeArea,
        has_sheet: true,
        page_size: canAutoEnlargeTo,
        show_title_block: false,
        sheet_size: { width: preset.width, height: preset.height },
        sheet_bbox: { minX: 0, minY: 0, maxX: preset.width, maxY: preset.height },
        drawable_bbox: {
          minX: preset.margin,
          minY: preset.margin,
          maxX: preset.width - preset.margin,
          maxY: preset.height - preset.margin,
        },
        recommended_main_area: {
          minX: preset.margin + 15,
          minY: preset.margin + 15,
          maxX: preset.width - preset.margin - 15,
          maxY: preset.height - preset.margin - 15,
        },
        title_block_bbox: undefined,
      };
      const enlargedPlan = planHomingAndReflow(layoutBoxes, nextSafeArea, {
        mode,
        moduleGap: effectiveGap,
        clusterOrder: input.cluster_order ?? defaultReflowOrder,
        explicitMoves: input.explicit_moves,
      });
      const meetsRightSizeBar =
        !enlargedPlan.sheet_overflow &&
        (!canAutoRightSizeToA3 || enlargedPlan.used_gap >= Math.min(90, effectiveGap ?? 95));
      if (meetsRightSizeBar) {
        const verb = canAutoRightSizeToA3 ? '收紧适配为' : '升级为';
        if (!dryRun) {
          const updRes = await configureSchematicPageProperties(
            bridge,
            pageData.pageName,
            { page_size: canAutoEnlargeTo, show_title_block: false },
            { skipPageSwitch: true },
          );
          if (updRes.ok) {
            enlargedSheetTo = canAutoEnlargeTo;
            effectiveSafeArea = updRes.canvas ?? nextSafeArea;
            plan = enlargedPlan;
            notes.push(
              `已自动将图幅从 ${pageData.safeArea.page_size ?? 'A4'} ${verb} ${canAutoEnlargeTo}（关闭明细表）并按呼吸感留白整块居中排齐。`,
            );
          } else {
            if (updRes.title_block_uninitialized) {
              autoEnlargeAvailable = false;
              autoEnlargeBlockedReason = updRes.error ?? '当前图页立创 titleBlockData 未就绪，无法 API 扩图';
            }
            notes.push(`尝试自动调整图幅至 ${canAutoEnlargeTo} 失败：${updRes.error ?? '未知错误'}`);
          }
        } else {
          enlargedSheetTo = canAutoEnlargeTo;
          effectiveSafeArea = nextSafeArea;
          plan = enlargedPlan;
          notes.push(
            `[dry_run] 执行时将自动把图幅${verb} ${canAutoEnlargeTo}（关闭明细表）并按呼吸感留白整块居中排齐。`,
          );
        }
      }
    }

    if (plan.sheet_overflow) {
      overflowInfo = {
        sheet_overflow: true,
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
      };
      const splitHint =
        (plan.suggested_split_clusters?.length ?? 0) > 0
          ? `，或调 ask_user 请用户确认拆分 [${(plan.suggested_split_clusters ?? []).join(', ')}] 至新页`
          : '';
      const overflowError =
        autoEnlargeAvailable === false
          ? `当前图幅 (${pageData.safeArea.page_size ?? 'A4'}) 装不下本页全部模块，且当前图页立创 titleBlockData 未就绪、无法通过 API 扩图；请改用 explicit_moves 在当前图幅安全区排布（避开右下角标题栏）或拆分模块至新页${splitHint}。`
          : `当前图幅 (${pageData.safeArea.page_size ?? 'A4'}) 装不下本页全部模块，已拒绝叠图压缩；可先调用 eda_sch_edit(action="update_page", page_properties={ page_size: "${plan.suggested_sheet_size}", show_title_block: false }) 放大图幅至 ${plan.suggested_sheet_size} 后重试${splitHint}。`;
      return {
        ok: false,
        dry_run: dryRun,
        page: pageData.pageName,
        sheet_size: pageData.safeArea.page_size,
        sheet_overflow: true,
        ...(autoEnlargeAvailable === false
          ? {
              auto_enlarge_available: false,
              ...(autoEnlargeBlockedReason ? { auto_enlarge_blocked_reason: autoEnlargeBlockedReason } : {}),
            }
          : {}),
        suggested_sheet_size: plan.suggested_sheet_size,
        suggested_split_clusters: plan.suggested_split_clusters,
        clusters: discovery.clusters.map((c) => ({
          id: c.id,
          refs: c.refs,
          content_bbox: c.contentBBox,
        })),
        notes,
        error: overflowError,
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
    const reannotatePreview = opSet.has('reannotate')
      ? await runSchematicReannotation(bridge, {
          targetPage: input.target_page,
          targetPageUuid: pageData.pageUuid || target.pageUuid,
          scope: input.reannotate_scope,
          dryRun: true,
          cwd: input.cwd,
          autoRollback,
        })
      : undefined;
    return {
      ok: reannotatePreview ? reannotatePreview.ok : true,
      dry_run: true,
      page: pageData.pageName,
      sheet_size: effectiveSafeArea.page_size,
      ...(enlargedSheetTo ? { would_enlarge_sheet_to: enlargedSheetTo } : {}),
      ...(autoEnlargeAvailable === false
        ? {
            auto_enlarge_available: false,
            ...(autoEnlargeBlockedReason ? { auto_enlarge_blocked_reason: autoEnlargeBlockedReason } : {}),
          }
        : {}),
      ...overflowInfo,
      planned_moves: plannedMoves,
      will_sync_frames: opSet.has('sync_frames') ? discovery.clusters.length : 0,
      will_clean_orphan_wires: orphanWireIdsToClean.length,
      will_clean_orphan_rects: opSet.has('sync_frames') ? discovery.orphanRects.length : 0,
      ...(reannotatePreview ? { reannotate_preview: reannotatePreview } : {}),
      ...(tidyDraftJudge
        ? {
            draft_judge: {
              ...tidyDraftJudge,
              ...(draftJudgeClusterOrder ? { prioritized_clusters: draftJudgeClusterOrder } : {}),
              ...(tidyPolishSuggestions.length > 0 ? { polish_suggestions: tidyPolishSuggestions } : {}),
            },
          }
        : {}),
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
    recreatedFlagsPorts: [],
    createdWireIds: [],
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
  let movedRects = 0;

  try {
    // Two-phase atomic wire translation:
    // Phase 0: Snapshot and batch-delete ALL wires belonging to moving clusters BEFORE shifting anything,
    // so EasyEDA Pro NEVER auto-merges a moving wire into an unmoved wire or strips wire net labels!
    const movingWireEntries: Array<{ w: PageWireItem; dx: number; dy: number }> = [];
    const movingWireIdSet = new Set<string>();
    for (const cl of discovery.clusters) {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) continue;
      for (const wid of cl.wireIds) {
        if (movingWireIdSet.has(wid)) continue;
        const w = wireByPid.get(wid);
        if (!w) continue;
        movingWireIdSet.add(wid);
        movingWireEntries.push({ w, dx: sh.dx, dy: sh.dy });
        snapshot.deletedWires.push({ segments: w.segments, rawLine: w.rawLine, net: w.net });
      }
    }
    if (movingWireIdSet.size > 0) {
      await bridge.callEda('sch_PrimitiveWire.delete', [Array.from(movingWireIdSet)], 10000);
    }

    // Helper: run async tasks in fixed-size parallel chunks so CliTransport coalesces same-tick calls into batch invokes
    const runChunked = async <T>(
      items: T[],
      chunkSize: number,
      fn: (item: T) => Promise<void>,
    ): Promise<void> => {
      for (let i = 0; i < items.length; i += chunkSize) {
        await Promise.all(items.slice(i, i + chunkSize).map(fn));
      }
    };

    // Ensure OUT/BI name-showing NetPort defaults ONCE up front instead of repeating per port
    const hasMovingNetPort = discovery.clusters.some((cl) => {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) return false;
      return cl.flagPortIds.some(
        (pid) => str(rawCompByPid.get(pid)?.componentType).toLowerCase() === 'netport',
      );
    });
    if (hasMovingNetPort) {
      await ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']).catch(() => {});
    }

    // 1. Apply rigid-body translation per cluster (components, flags/ports, labels, texts, rects, polys)
    for (const cl of discovery.clusters) {
      const sh = totalShift.get(cl.id)!;
      if (sh.dx === 0 && sh.dy === 0) continue;

      // Move part components in batched chunks
      const partJobs: Array<{ pid: string; ox: number; oy: number }> = [];
      for (const pid of cl.componentIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        snapshot.comps.push({ pid, x: ox, y: oy });
        partJobs.push({ pid, ox, oy });
      }
      await runChunked(partJobs, 25, async ({ pid, ox, oy }) => {
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          10000,
        );
        if (!res) modifyErrors.push(`器件 ${pid} 平移返回空`);
        else movedComponents++;
      });

      // Move flags, ports, and symbols in batched chunks
      // EasyEDA Pro rejects sch_PrimitiveComponent.modify() on netflag/netport ("仅当器件类型为元件时允许使用该函数进行修改"),
      // so recreate+delete them atomically while preserving net/rotation/mirror.
      const netFlagPortJobs: Array<{ pid: string; raw: Record<string, unknown>; ox: number; oy: number }> = [];
      const otherSymJobs: Array<{ pid: string; ox: number; oy: number }> = [];
      for (const pid of cl.flagPortIds) {
        const raw = rawCompByPid.get(pid);
        if (!raw) continue;
        const ox = roundHalf(Number(raw.x ?? 0));
        const oy = roundHalf(Number(raw.y ?? 0));
        const compType = str(raw.componentType).toLowerCase();
        if (compType === 'netflag' || compType === 'netport') {
          netFlagPortJobs.push({ pid, raw, ox, oy });
        } else {
          snapshot.comps.push({ pid, x: ox, y: oy });
          otherSymJobs.push({ pid, ox, oy });
        }
      }
      await runChunked(netFlagPortJobs, 20, async ({ pid, raw, ox, oy }) => {
        const mv = await moveOrModifyNetFlagOrPort(
          bridge,
          raw,
          { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) },
          { skipPortBindingEnsure: true },
        );
        if (mv.ok) {
          snapshot.recreatedFlagsPorts.push({ newPid: mv.newPrimitiveId, raw });
          movedFlagsPorts++;
        } else {
          modifyErrors.push(`旗标/端口 ${pid} 平移失败: ${mv.error ?? '未知错误'}`);
        }
      });
      await runChunked(otherSymJobs, 25, async ({ pid, ox, oy }) => {
        const res = await bridge.callEda(
          'sch_PrimitiveComponent.modify',
          [pid, { x: roundHalf(ox + sh.dx), y: roundHalf(oy + sh.dy) }],
          10000,
        );
        if (!res) modifyErrors.push(`符号 ${pid} 平移返回空`);
        else movedFlagsPorts++;
      });

      // Move standalone net labels, attached texts, rects, and polygons in parallel
      const cosmeticOps: Array<Promise<unknown>> = [];
      for (const attr of pageData.standaloneNetLabels) {
        if (bboxesOverlap(expandBBox(cl.contentBBox, 20), { minX: attr.x, minY: attr.y, maxX: attr.x, maxY: attr.y })) {
          snapshot.attrs.push({ pid: attr.primitiveId, x: attr.x, y: attr.y });
          cosmeticOps.push(
            bridge
              .callEda(
                'sch_PrimitiveAttribute.modify',
                [attr.primitiveId, { x: roundHalf(attr.x + sh.dx), y: roundHalf(attr.y + sh.dy) }],
                6000,
              )
              .catch(() => {}),
          );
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
        cosmeticOps.push(
          bridge
            .callEda(
              'sch_PrimitiveText.modify',
              [tid, { x: roundHalf(t.x + sh.dx), y: roundHalf(t.y + sh.dy) }],
              6000,
            )
            .catch(() => {}),
        );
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
          cosmeticOps.push(
            bridge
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
              .then((res) => {
                if (res !== false) movedRects++;
              })
              .catch(() => {}),
          );
        }
      }

      // Move attached polygons
      for (const polyId of cl.polygonIds) {
        const p = polyByPid.get(polyId);
        if (!p) continue;
        snapshot.polys.push({ pid: polyId, line: p.rawLine });
        const shiftedPoly = shiftWireLine(p.rawLine, sh.dx, sh.dy);
        cosmeticOps.push(
          bridge
            .callEda('sch_PrimitivePolygon.modify', [polyId, { line: shiftedPoly }], 6000)
            .catch(() => {}),
        );
      }
      if (cosmeticOps.length > 0) {
        await Promise.all(cosmeticOps);
      }
    }

    // Phase 2: Recreate shifted wires cleanly per-segment in batched chunks with original net labels preserved
    await runChunked(movingWireEntries, 20, async (entry) => {
      const created = await recreateWireFromSegments(
        bridge,
        entry.w.segments,
        entry.w.rawLine,
        entry.w.net,
        entry.dx,
        entry.dy,
      );
      if (created.length === 0) {
        modifyErrors.push(`导线 ${entry.w.primitiveId} 重建返回空`);
      } else {
        snapshot.createdWireIds.push(...created);
        movedWires++;
      }
    });

    // 2. Clean 0-pin orphan wires if requested
    let deletedOrphanWires = 0;
    const remainingOrphanWireIds = orphanWireIdsToClean.filter((wid) => !movingWireIdSet.has(wid));
    if (remainingOrphanWireIds.length > 0) {
      for (const wid of remainingOrphanWireIds) {
        const w = wireByPid.get(wid);
        if (w) snapshot.deletedWires.push({ segments: w.segments, rawLine: w.rawLine, net: w.net });
      }
      const okDel = await bridge
        .callEda('sch_PrimitiveWire.delete', [remainingOrphanWireIds], 8000)
        .catch(() => false);
      if (okDel) deletedOrphanWires = remainingOrphanWireIds.length;
    }

    // Wait for EasyEDA Pro's internal netlist graph to settle after wire/flag recreation before verifying
    if (movedWires > 0 || movedFlagsPorts > 0) {
      const synced = await waitForSchematicDocsConsistent(bridge, 12000);
      if (!synced) await new Promise((r) => setTimeout(r, 250));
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
        const pad = 45;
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

    // 5. Optional deterministic spatial Re-Annotate + atomic circuit.yaml sync (runs after geometric netlist guard!)
    let reannotateResult: ReannotateResult | undefined;
    if (opSet.has('reannotate')) {
      reannotateResult = await runSchematicReannotation(bridge, {
        targetPage: input.target_page,
        targetPageUuid: pageData.pageUuid || target.pageUuid,
        scope: input.reannotate_scope,
        dryRun: false,
        cwd: input.cwd,
        autoRollback,
      });
      if (!reannotateResult.ok) {
        return {
          ok: false,
          dry_run: false,
          page: pageData.pageName,
          sheet_size: pageData.safeArea.page_size,
          reannotate: reannotateResult,
          error: reannotateResult.error || '位号重排失败',
        };
      }
      if (reannotateResult.renamed_count > 0) {
        notes.push(
          `位号规整完成（scope=${reannotateResult.scope}）：共重排 ${reannotateResult.renamed_count} 颗器件，已同步更新 ${reannotateResult.circuit_yamls_updated.length} 份 circuit.yaml。`,
        );
      }
    }

    clearNetlistCache();

    // Post-tidy `Draft-Judge` re-evaluation when geometry actually changed -> reports before/after readability delta
    let afterTidyDraftJudge: DraftJudgeReport | undefined;
    let postTidyPolishSuggestions: DraftJudgeAlert[] = tidyPolishSuggestions;
    if (
      tidyDraftJudge &&
      input.use_draft_judge !== false &&
      movedComponents + movedWires + movedFlagsPorts > 0
    ) {
      try {
        const postPageData = await collectFullPagePrimitives(
          bridge,
          target.pageInfo ?? null,
          pageData.pageName,
          pageData.pageUuid,
        );
        if (postPageData.obstacles.length > 0) {
          const postJudgeInput = buildDraftJudgePageInput(postPageData, null);
          const postJudge = await runDraftJudgeAdvisor(postJudgeInput, { topK: 8 });
          if (postJudge) {
            afterTidyDraftJudge = postJudge;
            postTidyPolishSuggestions = translateDraftJudgeAlerts(postJudge, postJudgeInput, 0.55);
          }
        }
      } catch {
        // Non-fatal
      }
    }

    return {
      ok: true,
      dry_run: false,
      page: pageData.pageName,
      sheet_size: effectiveSafeArea.page_size,
      ...(enlargedSheetTo ? { enlarged_sheet_to: enlargedSheetTo } : {}),
      netlist_verified: Boolean(beforeFingerprint),
      netlist_equivalent: netlistDiff ? netlistDiff.equivalent : undefined,
      moves_applied: plannedMoves,
      stats: {
        moved_components: movedComponents,
        moved_wires: movedWires,
        moved_flags_ports: movedFlagsPorts,
        moved_rects: movedRects,
        frames_synced: framesSynced,
        deleted_orphan_wires: deletedOrphanWires,
        deleted_orphan_rects: deletedOrphanRects,
        ...(reannotateResult ? { reannotated_components: reannotateResult.renamed_count } : {}),
      },
      ...(reannotateResult ? { reannotate: reannotateResult } : {}),
      ...(modifyErrors.length > 0 ? { modify_errors: modifyErrors } : {}),
      ...(tidyDraftJudge
        ? {
            draft_judge: {
              ...(afterTidyDraftJudge ?? tidyDraftJudge),
              before_readability_index: tidyDraftJudge.readability_index,
              ...(afterTidyDraftJudge
                ? {
                    after_readability_index: afterTidyDraftJudge.readability_index,
                    readability_delta: Number(
                      (afterTidyDraftJudge.readability_index - tidyDraftJudge.readability_index).toFixed(1),
                    ),
                  }
                : {}),
              ...(draftJudgeClusterOrder ? { prioritized_clusters: draftJudgeClusterOrder } : {}),
              ...(postTidyPolishSuggestions.length > 0
                ? { polish_suggestions: postTidyPolishSuggestions }
                : {}),
            },
          }
        : {}),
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
