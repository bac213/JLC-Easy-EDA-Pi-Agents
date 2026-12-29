import fs from 'node:fs/promises';
import path from 'node:path';
import { parseCircuitYaml, parsePlanYaml, type PlanYaml } from '@eda-pi/protocol';
import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  bboxGap,
  bboxesOverlap,
  computeSheetSafeAreaLive,
  countWireCrossingSites,
  detectPinExitBends,
  estimateSchematicTextBBox,
  mergeBBoxes,
  normalizeRotation90,
  pointOnSegment,
  roundHalf,
  segmentIntersectsRect,
  type BBox,
  type PinExitBendIssue,
  type PlacedObstacle,
  type Point2D,
  type SheetSafeArea,
  type WireCrossingStats,
} from '../edaGeometry.js';
import { fetchAllSchematicWires, type ParsedNetlist } from '../edaInspectService.js';
import {
  classifyPowerOrGroundNet,
  collectPageGeometryContext,
  estimateFlagBBox,
  estimatePortBBox,
  extractRawWireSegments,
  inferPortWireDir,
  netPortDeviceHidesName,
  type PinLocation,
} from '../edaSchematicWriteService.js';
import type {
  BlueprintModuleRef,
  ClusterDiscoveryResult,
  PageFlagPortItem,
  PagePolygonItem,
  PageRectItem,
  PageTextItem,
  PageWireItem,
} from './clusterDiscovery.js';
import { computePinFirstGridOffset, planHomingAndReflow } from './gridAndReflow.js';
import { AUTO_NET_RE, segmentListBBox, str } from './helpers.js';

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

  // Build project-wide alias equivalence classes from `short_flag` 2-pin bridges and `net_aliases`
  // so intentional net-tie aliases never trigger false `shorted` / `missing_components` in `eda_sch_audit`.
  const aliasParent = new Map<string, string>();
  const findAlias = (n: string): string => {
    const k = n.trim().toUpperCase();
    let cur = k;
    while (aliasParent.has(cur) && aliasParent.get(cur) !== cur) {
      cur = aliasParent.get(cur)!;
    }
    aliasParent.set(k, cur);
    return cur;
  };
  const unionAlias = (a: string, b: string) => {
    const ra = findAlias(a);
    const rb = findAlias(b);
    if (ra && rb && ra !== rb) aliasParent.set(rb, ra);
  };
  for (const bm of blueprints) {
    const shortRefs = new Set<string>();
    for (const comp of bm.circuit.components) {
      const isSf =
        comp.short_flag === true ||
        (comp.lcsc ?? '').trim().toUpperCase() === 'SHORT_FLAG' ||
        (comp.eda_device_uuid ?? '').trim().toUpperCase() === 'SHORT_CIRCUIT_FLAG';
      if (isSf) shortRefs.add(comp.ref.trim().toUpperCase());
    }
    if (shortRefs.size > 0) {
      const netsByShortRef = new Map<string, string[]>();
      for (const [bpNet, pinSpecs] of Object.entries(bm.circuit.nets ?? {})) {
        for (const ps of pinSpecs) {
          const refUp = ps.trim().split('.')[0]?.toUpperCase();
          if (refUp && shortRefs.has(refUp)) {
            const arr = netsByShortRef.get(refUp) ?? [];
            arr.push(bpNet);
            netsByShortRef.set(refUp, arr);
          }
        }
      }
      for (const linkedNets of netsByShortRef.values()) {
        for (let i = 1; i < linkedNets.length; i++) unionAlias(linkedNets[0], linkedNets[i]);
      }
    }
    for (const [primary, aliases] of Object.entries(bm.circuit.net_aliases ?? {})) {
      for (const alias of aliases ?? []) {
        if (alias?.trim()) unionAlias(primary, alias);
      }
    }
  }

  for (const bm of blueprints) {
    const dnpRefs = new Set<string>();
    for (const comp of bm.circuit.components) {
      const refUp = comp.ref.trim().toUpperCase();
      const isSf =
        comp.short_flag === true ||
        (comp.lcsc ?? '').trim().toUpperCase() === 'SHORT_FLAG' ||
        (comp.eda_device_uuid ?? '').trim().toUpperCase() === 'SHORT_CIRCUIT_FLAG';
      if (isSf) continue;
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
      const distinctAliasGroups = new Set(Array.from(bpSet).map((n) => findAlias(n)));
      if (distinctAliasGroups.size > 1) {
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

export async function loadWorkspaceBlueprints(cwd?: string): Promise<BlueprintModuleRef[]> {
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

export interface CollectedPagePrimitives {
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

export async function collectFullPagePrimitives(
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
    } else if (cType === 'short_symbol') {
      const isVert = rot === 90 || rot === 270;
      flagsAndPorts.push({
        primitiveId: pid,
        kind: 'other',
        componentName: compName || 'short_symbol',
        net,
        x,
        y,
        rotation: rot,
        bbox: isVert
          ? { minX: x - 4, minY: y - 10, maxX: x + 4, maxY: y + 10 }
          : { minX: x - 10, minY: y - 4, maxX: x + 10, maxY: y + 4 },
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

export function inspectPageGeometry(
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
