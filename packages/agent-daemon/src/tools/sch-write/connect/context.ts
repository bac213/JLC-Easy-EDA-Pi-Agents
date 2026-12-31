import type { EdaBridge } from '../../../bridge/edaBridge.js';
import {
  type BBox,
  bboxesOverlap,
  computeSheetSafeAreaLive,
  dirVectorFromRotation,
  estimateComponentTextBBoxes,
  normalizeRotation90,
  type PlacedObstacle,
  type Point2D,
  pointOnSegment,
  roundHalf,
  type RouteEndpoint,
  SCHEMATIC_GRID,
  type SheetSafeArea,
} from '../../edaGeometry.js';
import { ensureTargetSchematicPage, fetchAllSchematicWires } from '../../edaInspectService.js';
import { classifyPowerOrGroundNet } from '../../schNetClassifier.js';
import {
  collectPageGeometryContext,
  extractRawWireSegments,
  lookupPinInMap,
  parseCoordEndpoint,
  parsePinRef,
  type PinLocation,
  str,
} from '../geometryAndDevices.js';
import {
  type ConnectSchematicInput,
  estimateFlagBBox,
  estimatePortBBox,
  expandMultiPinSignalNets,
  type FlagSpecInput,
  inferPortWireDir,
  netPortDeviceHidesName,
  type normalizeManualWireChains,
  type PortSpecInput,
  type WireSpecInput,
} from '../wireNormalize.js';

export interface TrackedWireSegment {
  a: Point2D;
  b: Point2D;
  net?: string;
  groupId?: number;
}

export interface CreatedFlagEntry {
  id: string;
  net: string;
  x: number;
  y: number;
  rotation: number;
  source?: string;
}

export interface FlagVisualEntry {
  label: string;
  ownerCompId?: string;
  anchor?: Point2D;
  box: BBox;
}

export interface AllFlagVisualEntry {
  label?: string;
  id?: string;
  anchor?: Point2D;
  box: BBox;
}

export interface PortVisualEntry {
  net: string;
  ownerCompId?: string;
  anchor?: Point2D;
  box: BBox;
}

export interface AllPortVisualEntry {
  net?: string;
  id?: string;
  anchor?: Point2D;
  box: BBox;
}

export interface CreatedWireSegVisualEntry {
  a: Point2D;
  b: Point2D;
  ownerCompIds: Set<string>;
}

export interface EarlyTruncatedTrunkTip {
  origTip: Point2D;
  tapPt: Point2D;
}

export interface ExistingCanvasFlag {
  primitiveId: string;
  net: string;
  x: number;
  y: number;
}

export interface UsedFlagBoxEntry {
  id?: string;
  anchor?: Point2D;
  box: BBox;
}

export interface PinLegEntry {
  box: BBox;
  tip: Point2D;
}

export interface PinExitGate {
  pinX: number;
  pinY: number;
  x: number;
  y: number;
  axis: 'H' | 'V';
}

export interface PendingFlagTask {
  net: string;
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  resolved: RouteEndpoint[];
  rawRefs: string[];
  stub?: number;
  rotation?: number;
  bend_y?: number;
  lockOrientation?: boolean;
  forcedDir?: 0 | 90 | 180 | 270;
  explicitGroup: boolean;
  /** Axis of the target wire segment when anchored via `on_wire` (prevents vertical wire piercing upright power T-bar). */
  onWireAxis?: 'H' | 'V';
  /** True when coalesced into a vertical multi-pin power/GND rail along one horizontal side of a single IC/connector. */
  isMultiPinSideRail?: boolean;
}

export interface PreparedSinglePort {
  idx: number;
  ep: RouteEndpoint;
  startPt: Point2D;
  baseEps: Point2D[];
  minDist: number;
  net: string;
  dir: 'IN' | 'OUT' | 'BI';
  wireDir: 0 | 90 | 180 | 270;
  requestedStub: number;
  primId: string;
}

export interface ConnectCtx {
  bridge: EdaBridge;
  input: ConnectSchematicInput;
  pageCheck: Awaited<ReturnType<typeof ensureTargetSchematicPage>>;
  wires: WireSpecInput[];
  flags: FlagSpecInput[];
  ports: PortSpecInput[];
  noConnectPins: string[];
  pageCtx: Awaited<ReturnType<typeof collectPageGeometryContext>>;
  pinMap: Map<string, PinLocation>;
  obstacles: PlacedObstacle[];
  allPins: PinLocation[];
  safeArea: SheetSafeArea;
  sheetDrawable: BBox | undefined;
  sheetTitleBlock: BBox | undefined;
  hasRightTopDraftDeskParts: boolean;

  wireIds: string[];
  flagIds: string[];
  createdFlags: CreatedFlagEntry[];
  portIds: string[];
  errors: string[];
  styleCorrections: string[];
  styleWarnings: string[];
  upsideDownGndRefs: string[];
  upsideDownVccRefs: string[];

  drawnWires: TrackedWireSegment[];
  createdFlagVisuals: FlagVisualEntry[];
  allFlagVisuals: AllFlagVisualEntry[];
  createdPortVisuals: PortVisualEntry[];
  allPortVisuals: AllPortVisualEntry[];
  createdWireSegVisuals: CreatedWireSegVisualEntry[];
  earlyTruncatedTrunkTips: EarlyTruncatedTrunkTip[];
  existingWiresById: Map<string, Array<[Point2D, Point2D]>>;
  placedWireLabelBoxes: Array<{ net: string; box: BBox }>;
  omittedWireLabels: Array<{ net: string; reason: string }>;
  usedFlagBoxes: UsedFlagBoxEntry[];
  existingCanvasFlags: ExistingCanvasFlag[];

  localTies: Set<string>;
  signalNetLocalTies: Set<string>;
  labeledBatchNets: Set<string>;
  labeledBatchGroupNets: Set<string>;
  batchGroupHasHoriz: Set<number>;

  portBindingApplied: Set<'OUT' | 'BI'>;
  portBindingWarnings: string[];
  portBindingPromise: Promise<{ applied: Array<'OUT' | 'BI'>; warnings: string[] }> | null;

  allPinPoints: Point2D[];
  pinLegEntries: PinLegEntry[];
  pinLegs: BBox[];
  allPinExitGates: PinExitGate[];
  pinCountByPrim: Map<string, number>;
  pinByCoordKey: Map<string, PinLocation>;
  sidePinIndexMap: Map<string, number>;
  pinsByCompSide: Map<string, PinLocation[]>;
  textSoftBoxes: BBox[];
  flaggedPowerNetsUpper: Set<string>;

  chainNorm: ReturnType<typeof normalizeManualWireChains> | null;
  pendingFlagTasks: PendingFlagTask[];
  coalescedFlagTasks: PendingFlagTask[];
  signalPorts: PortSpecInput[];
  /** Reserved inner corridor width (from pin tips) per `${primitiveId}:${rot}` horizontal side for vertical power/GND rails. */
  reservedPowerRailCorridorBySide: Map<string, number>;
  /** Coord keys (`x,y`) of flag pins still waiting to be placed in Stage 3 (guards local-gap rail flag placement). */
  pendingFlagPinCoordKeys: Set<string>;
}

export const samePt = (a: Point2D, b: Point2D): boolean =>
  Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5;

export function computeWireLabelBox(seg: [Point2D, Point2D], labelText: string): BBox {
  const isVert = Math.abs(seg[0].x - seg[1].x) <= 0.5;
  const midX = (seg[0].x + seg[1].x) / 2;
  const midY = (seg[0].y + seg[1].y) / 2;
  if (isVert) {
    const halfH = Math.max(15, labelText.length * 3.1);
    return { minX: midX - 11, maxX: midX - 1, minY: midY - halfH, maxY: midY + halfH };
  }
  const halfW = Math.max(15, labelText.length * 3.1);
  return { minX: midX - halfW, maxX: midX + halfW, minY: midY + 1, maxY: midY + 11 };
}

export function isBoxInsideSheet(ctx: ConnectCtx, box: BBox): boolean {
  if (ctx.sheetDrawable) {
    if (box.minX < ctx.sheetDrawable.minX + 2 || box.minY < ctx.sheetDrawable.minY + 2) {
      return false;
    }
    if (
      !ctx.hasRightTopDraftDeskParts &&
      (box.maxX > ctx.sheetDrawable.maxX - 2 || box.maxY > ctx.sheetDrawable.maxY - 2)
    ) {
      return false;
    }
  }
  if (ctx.sheetTitleBlock && bboxesOverlap(box, ctx.sheetTitleBlock, true)) {
    return false;
  }
  return true;
}

export function isPointInsideSheet(ctx: ConnectCtx, x: number, y: number): boolean {
  if (ctx.sheetDrawable) {
    if (x < ctx.sheetDrawable.minX + 5 || y < ctx.sheetDrawable.minY + 5) {
      return false;
    }
    if (!ctx.hasRightTopDraftDeskParts && (x > ctx.sheetDrawable.maxX - 5 || y > ctx.sheetDrawable.maxY - 5)) {
      return false;
    }
  }
  if (
    ctx.sheetTitleBlock &&
    x >= ctx.sheetTitleBlock.minX &&
    x <= ctx.sheetTitleBlock.maxX &&
    y >= ctx.sheetTitleBlock.minY &&
    y <= ctx.sheetTitleBlock.maxY
  ) {
    return false;
  }
  return true;
}

export function resolveEndpoint(ctx: ConnectCtx, spec: string): RouteEndpoint | null {
  const coord = parseCoordEndpoint(spec);
  if (coord) return coord;
  const hit = lookupPinInMap(ctx.pinMap, spec);
  if (!hit) return null;
  return { x: hit.x, y: hit.y, rotation: hit.rotation, hasPinDirection: true };
}

/**
 * Resolve a flag pin reference; if a plain designator.pin (e.g. `U8.8`) matches multiple sub-parts
 * of the SAME multi-part component (`U8.1` and `U8.2` both having pin `8`), return ALL sub-part
 * endpoints so each sub-unit receives its own clean local power flag (preventing `NUMBERTOPIN` DRC
 * errors and ugly cross-sheet vertical wires).
 */
export function resolveFlagEndpoints(ctx: ConnectCtx, spec: string): RouteEndpoint[] {
  const coord = parseCoordEndpoint(spec);
  if (coord) return [coord];
  const cleaned = spec.trim();
  if (!cleaned.includes(':')) {
    const parsed = parsePinRef(cleaned);
    if (parsed) {
      const hits =
        ctx.pageCtx.pinMapAll.get(`${parsed.designator}.${parsed.pin}`) ??
        ctx.pageCtx.pinMapAll.get(`${parsed.designator}.${parsed.pin.toUpperCase()}`);
      if (hits && hits.length > 1) {
        const uniqByPid = new Map<string, PinLocation>();
        for (const h of hits) {
          if (!uniqByPid.has(h.primitiveId)) uniqByPid.set(h.primitiveId, h);
        }
        if (uniqByPid.size > 1) {
          return Array.from(uniqByPid.values()).map((h) => ({
            x: h.x,
            y: h.y,
            rotation: h.rotation,
            hasPinDirection: true,
          }));
        }
      }
    }
  }
  const single = resolveEndpoint(ctx, cleaned);
  return single ? [single] : [];
}

export function recordWireLine(
  ctx: ConnectCtx,
  line: number[] | number[][],
  ownerNet?: string,
  groupId?: number,
  ownerCompIds?: Set<string>,
): void {
  const netUp = ownerNet?.trim().toUpperCase() || undefined;
  for (const [sa, sb] of extractRawWireSegments(line)) {
    ctx.drawnWires.push({ a: sa, b: sb, net: netUp, ...(groupId !== undefined ? { groupId } : {}) });
    if (ownerCompIds) {
      ctx.createdWireSegVisuals.push({ a: sa, b: sb, ownerCompIds });
    }
  }
}

// Physical flood fill only. Same-name islands and planned UF edges are not T-tap targets.
export function collectConnectedWireIndices(ctx: ConnectCtx, seedPt: Point2D): Set<number> {
  const visited = new Set<number>();
  if (ctx.drawnWires.length === 0) return visited;
  const queue: number[] = [];
  for (let i = 0; i < ctx.drawnWires.length; i++) {
    const dw = ctx.drawnWires[i];
    if (pointOnSegment(seedPt, dw.a, dw.b, 0.5)) {
      visited.add(i);
      queue.push(i);
    }
  }
  while (queue.length > 0) {
    const idx = queue.shift()!;
    const cur = ctx.drawnWires[idx];
    for (let j = 0; j < ctx.drawnWires.length; j++) {
      if (visited.has(j)) continue;
      const nxt = ctx.drawnWires[j];
      if (cur.net && nxt.net && cur.net !== nxt.net) continue;
      if (
        pointOnSegment(cur.a, nxt.a, nxt.b, 0.5) ||
        pointOnSegment(cur.b, nxt.a, nxt.b, 0.5) ||
        pointOnSegment(nxt.a, cur.a, cur.b, 0.5) ||
        pointOnSegment(nxt.b, cur.a, cur.b, 0.5)
      ) {
        visited.add(j);
        queue.push(j);
      }
    }
  }
  return visited;
}

export function arePointsConnectedByDrawnWires(ctx: ConnectCtx, aPt: Point2D, bPt: Point2D): boolean {
  const comp = collectConnectedWireIndices(ctx, aPt);
  for (const idx of comp) {
    const seg = ctx.drawnWires[idx];
    if (pointOnSegment(bPt, seg.a, seg.b, 0.5)) return true;
  }
  return false;
}

export function collectOwnNetWireSet(
  ctx: ConnectCtx,
  eps: Point2D[],
  myNetUp?: string,
): Set<number> {
  const own = new Set<number>();
  for (const ep of eps) {
    for (const idx of collectConnectedWireIndices(ctx, ep)) {
      const net = ctx.drawnWires[idx].net;
      if (!myNetUp || !net || net.startsWith('$') || net === myNetUp) own.add(idx);
    }
  }
  return own;
}

// Deduplicate ONLY same-net flags that are actually wire-connected to (or coincident with) `ep`
// AND not wired to any other component pin — prevents deleting an unrelated neighbor's GND/VCC flag across empty air!
export async function deduplicateExistingPinFlags(
  ctx: ConnectCtx,
  ep: RouteEndpoint,
  net: string,
  sourceLabel?: string,
): Promise<void> {
  const netUp = net.trim().toUpperCase();
  const vec = dirVectorFromRotation(ep.rotation);
  const toDelete: ExistingCanvasFlag[] = [];
  for (const f of ctx.existingCanvasFlags) {
    if (f.net !== netUp) continue;
    const dx = f.x - ep.x;
    const dy = f.y - ep.y;
    const along = dx * vec.dx + dy * vec.dy;
    const perp = Math.abs(dx * vec.dy - dy * vec.dx);
    if (along >= 0 && along <= 90 && perp <= 1) {
      const fPt: Point2D = { x: f.x, y: f.y };
      const directlyAttached = samePt(fPt, ep) || arePointsConnectedByDrawnWires(ctx, ep, fPt);
      if (!directlyAttached) continue;
      const sharedWithOtherPin = ctx.allPinPoints.some(
        (pt) => !samePt(pt, ep) && (samePt(pt, fPt) || arePointsConnectedByDrawnWires(ctx, pt, fPt)),
      );
      if (!sharedWithOtherPin) {
        toDelete.push(f);
      }
    }
  }
  if (toDelete.length === 0) return;
  const ids = toDelete.map((d) => d.primitiveId);
  try {
    await ctx.bridge.callEda('sch_PrimitiveComponent.delete', [ids], 6000);
    for (const delId of ids) {
      const idx = ctx.existingCanvasFlags.findIndex((f) => f.primitiveId === delId);
      if (idx >= 0) ctx.existingCanvasFlags.splice(idx, 1);
      const bIdx = ctx.usedFlagBoxes.findIndex((b) => b.id === delId);
      if (bIdx >= 0) ctx.usedFlagBoxes.splice(bIdx, 1);
    }
    ctx.styleCorrections.push(
      `自动去重: 替换了 ${sourceLabel ?? '引脚'} 上原有的 ${ids.length} 个重复 '${net}' 旗标，避免同一引脚叠放多个相同电源/地符号。`,
    );
  } catch {
    // Non-fatal
  }
}

export function checkSymbolNet(ctx: ConnectCtx, ep: Point2D, net: string): void {
  for (const i of collectConnectedWireIndices(ctx, ep)) {
    const other = ctx.drawnWires[i].net;
    if (other && !other.startsWith('$') && other !== net.trim().toUpperCase()) {
      throw Error(`引脚 (${ep.x},${ep.y}) 已接入 ${other}，拒绝与 ${net} 短接。`);
    }
  }
}

export async function initConnectContext(
  bridge: EdaBridge,
  input: ConnectSchematicInput,
): Promise<{ ok: false; error?: string } | { ok: true; ctx: ConnectCtx }> {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const wires: WireSpecInput[] = Array.isArray(input.wires) ? [...input.wires] : [];
  const signalNetSpecs = Array.isArray(input.nets) ? input.nets : [];
  const flags = Array.isArray(input.flags) ? input.flags : [];
  const ports = Array.isArray(input.ports) ? input.ports : [];
  const noConnectPins = Array.isArray(input.no_connect)
    ? input.no_connect.map((s) => str(s)).filter(Boolean)
    : [];

  // Collect full page geometry + pin lookup ONCE for both endpoint resolution & obstacle avoidance
  const pageCtx = await collectPageGeometryContext(bridge);
  const { pinMap, obstacles, allPins } = pageCtx;
  const safeArea = await computeSheetSafeAreaLive(bridge, pageCtx.rawComps, pageCheck.pageInfo);
  const sheetDrawable = safeArea.has_sheet ? safeArea.drawable_bbox : undefined;
  const sheetTitleBlock = safeArea.has_sheet ? safeArea.title_block_bbox : undefined;

  // Wall-free infinite draft desk support: if any component on the page sits outside the right/top sheet border
  // during active construction, allow flags & ports on the draft desk (+X / +Y) while strictly protecting the
  // left/bottom sheet origin border (minX/minY) and title block keepout!
  const hasRightTopDraftDeskParts = Boolean(
    sheetDrawable &&
      obstacles.some(
        (o) =>
          o.fullBBox.maxX > sheetDrawable.maxX - 40 ||
          o.fullBBox.maxY > sheetDrawable.maxY - 40,
      ),
  );

  const ctx: ConnectCtx = {
    bridge,
    input,
    pageCheck,
    wires,
    flags,
    ports,
    noConnectPins,
    pageCtx,
    pinMap,
    obstacles,
    allPins,
    safeArea,
    sheetDrawable,
    sheetTitleBlock,
    hasRightTopDraftDeskParts,
    wireIds: [],
    flagIds: [],
    createdFlags: [],
    portIds: [],
    errors: [],
    styleCorrections: [],
    styleWarnings: [],
    upsideDownGndRefs: [],
    upsideDownVccRefs: [],
    drawnWires: [],
    createdFlagVisuals: [],
    allFlagVisuals: [],
    createdPortVisuals: [],
    allPortVisuals: [],
    createdWireSegVisuals: [],
    earlyTruncatedTrunkTips: [],
    existingWiresById: new Map(),
    placedWireLabelBoxes: [],
    omittedWireLabels: [],
    usedFlagBoxes: [],
    existingCanvasFlags: [],
    localTies: new Set(),
    signalNetLocalTies: new Set(),
    labeledBatchNets: new Set(),
    labeledBatchGroupNets: new Set(),
    batchGroupHasHoriz: new Set(),
    portBindingApplied: new Set(),
    portBindingWarnings: [],
    portBindingPromise: null,
    allPinPoints: [],
    pinLegEntries: [],
    pinLegs: [],
    allPinExitGates: [],
    pinCountByPrim: new Map(),
    pinByCoordKey: new Map(),
    sidePinIndexMap: new Map(),
    pinsByCompSide: new Map(),
    textSoftBoxes: [],
    flaggedPowerNetsUpper: new Set(),
    chainNorm: null,
    pendingFlagTasks: [],
    coalescedFlagTasks: [],
    signalPorts: [],
    reservedPowerRailCorridorBySide: new Map(),
    pendingFlagPinCoordKeys: new Set(),
  };

  // Expand declarative multi-pin signal nets (`nets: [{ net, pins }]`) into MST wire pairs before routing
  if (signalNetSpecs.length > 0) {
    const expanded = expandMultiPinSignalNets(signalNetSpecs, (spec) => resolveEndpoint(ctx, spec));
    if (expanded.errors.length > 0) ctx.errors.push(...expanded.errors);
    if (expanded.wires.length > 0) ctx.wires.push(...expanded.wires);
  }

  try {
    const existingRawWires = await fetchAllSchematicWires(bridge);
    if (Array.isArray(existingRawWires)) {
      for (const rw of existingRawWires) {
        const wId = str(rw.primitiveId || rw.id);
        const wNetRaw = str(rw.net);
        const wNet = wNetRaw.toUpperCase() || undefined;
        const segs = extractRawWireSegments(rw.line);
        if (wId && segs.length > 0) ctx.existingWiresById.set(wId, segs);
        for (const [sa, sb] of segs) {
          ctx.drawnWires.push({ a: sa, b: sb, net: wNet });
        }
        if (wNetRaw && !wNetRaw.startsWith('$') && segs.length > 0) {
          const horiz = segs.filter(([a, b]) => Math.abs(a.y - b.y) <= 0.5);
          const pick = (horiz.length > 0 ? horiz : segs).reduce((best, cur) =>
            Math.hypot(cur[0].x - cur[1].x, cur[0].y - cur[1].y) >
            Math.hypot(best[0].x - best[1].x, best[0].y - best[1].y)
              ? cur
              : best,
          );
          ctx.placedWireLabelBoxes.push({ net: wNetRaw, box: computeWireLabelBox(pick, wNetRaw) });
        }
      }
    }
  } catch {
    return { ok: false, error: '无法读取现场导线，已停止连线以防与既有网络短接。' };
  }

  for (const c of pageCtx.rawComps) {
    const cType = str(c.componentType);
    const pid = str(c.primitiveId);
    if (!pid) continue;
    const cx = roundHalf(Number(c.x ?? 0));
    const cy = roundHalf(Number(c.y ?? 0));
    const crot = normalizeRotation90(Number(c.rotation ?? 0));
    if (cType === 'netflag') {
      const fNet = (str(c.net) || str(c.name)).toUpperCase();
      if (fNet) ctx.existingCanvasFlags.push({ primitiveId: pid, net: fNet, x: cx, y: cy });
      const railKind = classifyPowerOrGroundNet(fNet) ?? 'GND';
      const flagBox = estimateFlagBBox(railKind, cx, cy, crot, fNet);
      ctx.usedFlagBoxes.push({ id: pid, anchor: { x: cx, y: cy }, box: flagBox });
      ctx.allFlagVisuals.push({ id: pid, label: fNet || undefined, anchor: { x: cx, y: cy }, box: flagBox });
    } else if (cType === 'netport') {
      const subComp =
        c.component && typeof c.component === 'object' ? (c.component as Record<string, unknown>) : undefined;
      const portName = str(subComp?.name);
      const portDir = inferPortWireDir(portName, crot);
      const portNet = str(c.net) || str(c.name);
      const portBox = estimatePortBBox(
        portDir,
        cx,
        cy,
        netPortDeviceHidesName(portName) ? undefined : portNet,
      );
      ctx.usedFlagBoxes.push({
        id: pid,
        anchor: { x: cx, y: cy },
        box: portBox,
      });
      ctx.allPortVisuals.push({ id: pid, net: portNet || undefined, anchor: { x: cx, y: cy }, box: portBox });
    }
  }

  const namedRequests = [...signalNetSpecs, ...(input.wires ?? []), ...flags, ...ports];
  for (const spec of [...signalNetSpecs, ...(input.wires ?? [])]) {
    const name = spec.net?.trim().toUpperCase();
    const endpoints = 'pins' in spec ? spec.pins : [spec.from, spec.to];
    if (
      name &&
      Array.isArray(endpoints) &&
      endpoints.length >= 2 &&
      endpoints.every((p) => resolveEndpoint(ctx, p)?.hasPinDirection) &&
      !ctx.drawnWires.some((w) => w.net === name) &&
      !ctx.existingCanvasFlags.some((f) => f.net === name) &&
      !ctx.allPortVisuals.some((p) => p.net?.toUpperCase() === name) &&
      namedRequests.filter((s) => s.net?.trim().toUpperCase() === name).length === 1
    ) {
      ctx.localTies.add(name);
      if ('pins' in spec) ctx.signalNetLocalTies.add(name);
    }
  }

  // 1. Obstacle-aware orthogonal pin-to-pin wires
  ctx.allPinPoints.push(...allPins.map((p) => ({ x: p.x, y: p.y })));
  // A pin exit gate protects the outward grid cell. Protect the inward leg
  // separately, including off-grid legs. Leave the tip itself available for taps.
  const bodyById = new Map(obstacles.map((o) => [o.primitiveId, o.bodyBBox]));
  for (const p of allPins) {
    const v = dirVectorFromRotation(p.rotation);
    if (v.dx !== 0 || v.dy !== 0) {
      const body = bodyById.get(p.primitiveId);
      const gap = !body
        ? 0
        : v.dx > 0
          ? p.x - body.maxX
          : v.dx < 0
            ? body.minX - p.x
            : v.dy > 0
              ? p.y - body.maxY
              : body.minY - p.y;
      const length = p.pinLength ?? gap;
      if (Number.isFinite(length) && length > 0.5) {
        const x = p.x - v.dx * length;
        const y = p.y - v.dy * length;
        const box: BBox = {
          minX: Math.min(x, p.x) - Math.abs(v.dy) * 0.5,
          maxX: Math.max(x, p.x) + Math.abs(v.dy) * 0.5,
          minY: Math.min(y, p.y) - Math.abs(v.dx) * 0.5,
          maxY: Math.max(y, p.y) + Math.abs(v.dx) * 0.5,
        };
        ctx.pinLegs.push(box);
        ctx.pinLegEntries.push({ box, tip: { x: p.x, y: p.y } });
      }
      ctx.allPinExitGates.push({
        pinX: p.x,
        pinY: p.y,
        x: roundHalf(p.x + v.dx * SCHEMATIC_GRID),
        y: roundHalf(p.y + v.dy * SCHEMATIC_GRID),
        axis: v.dx !== 0 ? 'H' : 'V',
      });
    }
  }
  for (const o of obstacles) ctx.pinCountByPrim.set(o.primitiveId, o.pinCount);
  for (const p of allPins) ctx.pinByCoordKey.set(`${p.x},${p.y}`, p);

  // Pre-build per-component per-side pin ordering so both crowded-pin auto L-bend AND adjacent same-net coalescing share it!
  for (const p of allPins) {
    const key = `${p.primitiveId}:${normalizeRotation90(p.rotation)}`;
    const list = ctx.pinsByCompSide.get(key) ?? [];
    list.push(p);
    ctx.pinsByCompSide.set(key, list);
  }
  for (const [key, list] of ctx.pinsByCompSide.entries()) {
    const rot = Number(key.split(':')[1] ?? 0);
    const vec = dirVectorFromRotation(rot);
    list.sort((a, b) => (vec.dx !== 0 ? a.y - b.y : a.x - b.x));
    list.forEach((p, idx) => {
      ctx.sidePinIndexMap.set(`${p.primitiveId}:${rot}:${p.x},${p.y}`, idx);
    });
  }

  // Soft penalty boxes around silkscreen ref/value text so A* routes around labels cleanly
  // (single source of truth: live `sch_PrimitiveAttribute` > symbol `textAnchors` > fallback).
  for (const obs of obstacles) {
    const tboxes = estimateComponentTextBBoxes(
      obs.bodyBBox,
      obs.fullBBox,
      obs.pinCount,
      obs.ref,
      obs.displayValue,
      {
        originX: obs.x,
        originY: obs.y,
        rotation: obs.rotation,
        mirror: obs.mirror,
        textAnchors: obs.textAnchors,
        liveLabels: obs.textLabels,
        pins: obs.pins,
      },
    );
    for (const tb of tboxes) {
      ctx.textSoftBoxes.push(tb);
    }
  }

  // Track which power/ground nets already have (or will have in this call) a dedicated netflag on this page
  for (const f of ctx.existingCanvasFlags) ctx.flaggedPowerNetsUpper.add(f.net);
  for (const fl of flags) {
    const fn = fl.net?.trim().toUpperCase();
    if (fn) ctx.flaggedPowerNetsUpper.add(fn);
  }

  return { ok: true, ctx };
}
