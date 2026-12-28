import type { CircuitYaml } from '@eda-pi/protocol';
import {
  bboxGap,
  bboxesOverlap,
  expandBBox,
  mergeBBoxes,
  pointOnSegment,
  type BBox,
  type PlacedObstacle,
  type Point2D,
} from '../edaGeometry.js';
import { classifyPowerOrGroundNet, type PinLocation } from '../edaSchematicWriteService.js';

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
