import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  bboxesOverlap,
  checkHardPlacementCollisions,
  computeCanvasOccupancy,
  computeSheetSafeAreaLive,
  dirVectorFromRotation,
  discoverSymbolSubParts,
  estimateComponentTextBBoxes,
  expandBBox,
  formatCompactSymbolSummary,
  getSymbolGeometry,
  mergeBBoxes,
  normalizeRotation90,
  pointOnSegment,
  resolveSubPartShorthand,
  roundHalf,
  routeOrthogonalWire,
  SCHEMATIC_GRID,
  segmentIntersectsRect,
  segmentsCollinearOverlap,
  segmentsFormUnintendedJunction,
  snapOriginToPinGrid,
  solveOriginForPinAlign,
  transformLocalBBox,
  transformLocalPoint,
  type BBox,
  type CanvasOccupancySummary,
  type CompactSymbolGeometrySummary,
  type PlacedObstacle,
  type Point2D,
  type RouteEndpoint,
  type SheetSafeArea,
  type SymbolGeometry,
} from './edaGeometry.js';
import {
  clearNetlistCache,
  configureSchematicPageProperties,
  DEFAULT_NEW_PAGE_PROPERTIES,
  ensureOrCreateSchematicPage,
  ensureTargetSchematicPage,
  fetchAllSchematicComponents,
  fetchAllSchematicWires,
  isTitleBlockDataReady,
  renameSchematicPageVerified,
  resolveSourcePageIdentity,
  waitForProjectTreeReady,
  waitForSchematicDocsConsistent,
  waitForSchematicPageInTree,
  type SchematicPagePropertiesInput,
} from './edaInspectService.js';
import {
  checkManualPlacementPolarity,
  compileDraftBlueprintWithJudge,
  evaluateLiveDraftJudgeFeedback,
  normalizeDraftNets,
  planOrthogonalSlotsFromDraft,
  runDraftAdvisor,
  type DraftCompiledBlueprint,
  type DraftComponentInput,
  type DraftJudgeComponentInput,
  type DraftJudgeFlagPortInput,
  type DraftJudgePageInput,
  type DraftLayoutPrior,
  type DraftNetInput,
  type DraftPlannedSlot,
  type LiveDraftJudgeFeedback,
  type NormalizedDraftNet,
} from './schNeuralAdvisor.js';
import { classifyPowerOrGroundNet, classifySchNetCanonical } from './schNetClassifier.js';
export { classifyPowerOrGroundNet, ensureTargetSchematicPage };

const LCSC_SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';
const LCSC_ID_RE = /^C\d{3,}$/i;

// ---------------------------------------------------------------------------
// Page-scoped Draft+Draft-Judge Blueprint Cache (bridges preview_only -> place -> connect)
// ---------------------------------------------------------------------------

export interface CachedPageDraftBlueprint {
  blueprint: DraftCompiledBlueprint;
  normalizedNets: NormalizedDraftNet[];
  slotByRef: Map<string, DraftPlannedSlot>;
  deviceByRef?: Map<string, ResolvedDeviceInfo>;
  geomByRef?: Map<string, SymbolGeometry>;
  specByRef?: Map<string, PlaceComponentInput>;
  safeArea?: SheetSafeArea;
  pageName?: string;
  pageUuid?: string;
  createdAt: number;
}

const MAX_CACHED_DRAFT_PAGES = 16;
const draftBlueprintCache = new Map<string, CachedPageDraftBlueprint>();

export function resolveDraftPageCacheKey(pageCheck: { pageUuid?: string; pageName?: string }, targetPage?: string): string {
  const k = (pageCheck.pageUuid || pageCheck.pageName || targetPage || 'default').trim().toLowerCase();
  return k || 'default';
}

function storeCachedDraftBlueprint(
  key: string,
  blueprint: DraftCompiledBlueprint,
  normalizedNets: NormalizedDraftNet[],
  extras?: {
    deviceByRef?: Map<string, ResolvedDeviceInfo>;
    geomByRef?: Map<string, SymbolGeometry>;
    specByRef?: Map<string, PlaceComponentInput>;
    safeArea?: SheetSafeArea;
    pageName?: string;
    pageUuid?: string;
    aliasKeys?: string[];
  },
): void {
  if (draftBlueprintCache.size >= MAX_CACHED_DRAFT_PAGES && !draftBlueprintCache.has(key)) {
    const oldestKey = draftBlueprintCache.keys().next().value;
    if (oldestKey !== undefined) draftBlueprintCache.delete(oldestKey);
  }
  const slotByRef = new Map(blueprint.suggested_slots.map((s) => [s.ref.toUpperCase(), s]));
  const entry: CachedPageDraftBlueprint = {
    blueprint,
    normalizedNets,
    slotByRef,
    deviceByRef: extras?.deviceByRef,
    geomByRef: extras?.geomByRef,
    specByRef: extras?.specByRef,
    safeArea: extras?.safeArea,
    pageName: extras?.pageName,
    pageUuid: extras?.pageUuid,
    createdAt: Date.now(),
  };
  draftBlueprintCache.set(key, entry);
  for (const ak of extras?.aliasKeys ?? []) {
    const norm = ak.trim().toLowerCase();
    if (norm && norm !== key) draftBlueprintCache.set(norm, entry);
  }
}

export function getCachedDraftBlueprint(pageKey: string): CachedPageDraftBlueprint | undefined {
  const norm = pageKey.trim().toLowerCase() || 'default';
  const exact = draftBlueprintCache.get(norm);
  if (exact) return exact;
  for (const entry of draftBlueprintCache.values()) {
    if (entry.pageName?.trim().toLowerCase() === norm || entry.pageUuid?.trim().toLowerCase() === norm) {
      return entry;
    }
  }
  return undefined;
}

export function clearDraftBlueprintCache(): void {
  draftBlueprintCache.clear();
}

/**
 * Build a lightweight `DraftJudgePageInput` directly from live canvas obstacles/pins + wires + netflags/netports
 * without invoking slow `sch_Netlist.getNetlist` RPCs.
 */
function buildLiveDraftJudgePageInput(
  obstacles: readonly PlacedObstacle[],
  allPins: readonly PinLocation[],
  rawComps: readonly Record<string, unknown>[],
  rawWires: readonly Record<string, unknown>[],
): DraftJudgePageInput {
  const rawByPid = new Map<string, Record<string, unknown>>();
  for (const rc of rawComps) {
    const pid = str(rc.primitiveId);
    if (pid) rawByPid.set(pid, rc);
  }

  const pinsByPid = new Map<string, PinLocation[]>();
  const pinsByRef = new Map<string, PinLocation[]>();
  for (const p of allPins) {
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

  const components: DraftJudgeComponentInput[] = obstacles.map((ob) => {
    const rc = rawByPid.get(ob.primitiveId);
    const compSub =
      rc?.component && typeof rc.component === 'object'
        ? (rc.component as Record<string, unknown>)
        : undefined;
    const rawPins = pinsByPid.get(ob.primitiveId) ?? pinsByRef.get(ob.ref.toUpperCase()) ?? [];
    return {
      ref: ob.ref,
      value: str(rc?.value) || str(compSub?.name) || str(rc?.name),
      libId: str(compSub?.name) || str(rc?.name),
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

  const wires: Array<{ net?: string; segments: Array<[Point2D, Point2D]> }> = [];
  for (const rw of rawWires) {
    const segs = extractRawWireSegments(rw.line);
    if (segs.length > 0) {
      wires.push({ ...(str(rw.net) ? { net: str(rw.net) } : {}), segments: segs });
    }
  }

  const flagsAndPorts: DraftJudgeFlagPortInput[] = [];
  for (const rc of rawComps) {
    const ct = str(rc.componentType).toLowerCase();
    if (ct !== 'netflag' && ct !== 'netport') continue;
    const compSub =
      rc.component && typeof rc.component === 'object'
        ? (rc.component as Record<string, unknown>)
        : undefined;
    const net = str(rc.net) || str(rc.name) || str(compSub?.name);
    const fx = roundHalf(Number(rc.x ?? 0));
    const fy = roundHalf(Number(rc.y ?? 0));
    const rot = normalizeRotation90(Number(rc.rotation ?? 0));
    const halfW = Math.max(15, Math.min(70, (net.length || 3) * 4));
    flagsAndPorts.push({
      kind: ct === 'netflag' ? 'netflag' : 'netport',
      net,
      x: fx,
      y: fy,
      rotation: rot,
      componentName: str(compSub?.name) || str(rc.name),
      textBBox: { minX: fx - halfW, minY: fy - 10, maxX: fx + halfW, maxY: fy + 10 },
    });
  }

  return { components, wires, flagsAndPorts };
}

function formatCompactLiveJudgePayload(fb: LiveDraftJudgeFeedback): Record<string, unknown> {
  if (fb.status === 'clean' && fb.alerts.length === 0 && !(fb.wiring_advisories?.length)) {
    return {
      readability_index: fb.readability_index,
      status: 'clean',
    };
  }
  return {
    readability_index: fb.readability_index,
    status: fb.status,
    ...(fb.alerts.length > 0 ? { alerts: fb.alerts } : {}),
    ...(fb.wiring_advisories && fb.wiring_advisories.length > 0
      ? { wiring_advisories: fb.wiring_advisories }
      : {}),
  };
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

function snapGrid(n: number, grid = SCHEMATIC_GRID): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n / grid) * grid;
}

/**
 * Compute target world pin coordinates for `align`, enforcing 0.1-inch (10-unit) grid spacing
 * AND automatically offsetting perpendicular pins by ±20 units (2 grid cells) when `gap > 0`
 * and the caller omitted the perpendicular offset — so vertical shunt parts (pull-down R / TVS / C)
 * hang cleanly below a horizontal trunk rail (clean T-branch instead of flush pin-tip collision & U-bridge!).
 */
function computeAlignDesiredPin(
  targetPin: { x: number; y: number; rotation: number },
  align: PinAlignSpec,
  myWorldPinRotation?: number,
): { x: number; y: number } {
  const vec = dirVectorFromRotation(targetPin.rotation);
  const rawGap = typeof align.gap === 'number' && Number.isFinite(align.gap) ? align.gap : 0;
  const gap = rawGap !== 0 ? snapGrid(rawGap, SCHEMATIC_GRID) : 0;
  const hasExplicitOx = typeof align.offset_x === 'number' && Number.isFinite(align.offset_x);
  const hasExplicitOy = typeof align.offset_y === 'number' && Number.isFinite(align.offset_y);
  let ox = hasExplicitOx ? snapGrid(align.offset_x!, SCHEMATIC_GRID) : 0;
  let oy = hasExplicitOy ? snapGrid(align.offset_y!, SCHEMATIC_GRID) : 0;

  if (gap > 0 && myWorldPinRotation !== undefined) {
    const myVec = dirVectorFromRotation(myWorldPinRotation);
    const perpendicular = Math.abs(vec.dx * myVec.dx + vec.dy * myVec.dy) < 0.01;
    if (perpendicular) {
      if (Math.abs(vec.dx) > 0.5 && !hasExplicitOy) {
        // Horizontal trunk -> vertical component pin: drop 20 below rail if myPin points UP, raise 20 above if DOWN
        oy = myVec.dy > 0.5 ? -20 : 20;
      } else if (Math.abs(vec.dy) > 0.5 && !hasExplicitOx) {
        ox = myVec.dx > 0.5 ? -20 : 20;
      }
    }
  }

  return {
    x: roundHalf(targetPin.x + vec.dx * gap + ox),
    y: roundHalf(targetPin.y + vec.dy * gap + oy),
  };
}

function normalizeLcscId(raw: string): string {
  const s = raw.trim().toUpperCase();
  return /^\d{3,}$/.test(s) ? `C${s}` : s;
}

/**
 * Parse wire geometry returned by EasyEDA Pro `sch_PrimitiveWire.getAll()` or created by `routeOrthogonalWire`.
 * Handles nested `number[][]` segments, EasyEDA Pro's flat 4-tuple segment lists `[x1,y1,x2,y2,x3,y3,x4,y4,...]`,
 * and flat polylines `[x1,y1,x2,y2,x3,y3]`.
 */
export function extractRawWireSegments(line: unknown): Array<[Point2D, Point2D]> {
  if (!Array.isArray(line) || line.length === 0) return [];
  const out: Array<[Point2D, Point2D]> = [];
  const pushSeg = (x1: number, y1: number, x2: number, y2: number) => {
    if (!Number.isFinite(x1) || !Number.isFinite(y1) || !Number.isFinite(x2) || !Number.isFinite(y2)) return;
    if (Math.abs(x1 - x2) < 0.01 && Math.abs(y1 - y2) < 0.01) return;
    out.push([
      { x: roundHalf(x1), y: roundHalf(y1) },
      { x: roundHalf(x2), y: roundHalf(y2) },
    ]);
  };

  if (Array.isArray(line[0])) {
    for (const seg of line as unknown[]) {
      if (!Array.isArray(seg) || seg.length < 4) continue;
      if (seg.length === 4) {
        pushSeg(Number(seg[0]), Number(seg[1]), Number(seg[2]), Number(seg[3]));
      } else {
        for (let i = 0; i + 3 < seg.length; i += 2) {
          pushSeg(Number(seg[i]), Number(seg[i + 1]), Number(seg[i + 2]), Number(seg[i + 3]));
        }
      }
    }
    return out;
  }

  const nums = (line as unknown[]).map(Number);
  if (nums.length === 4) {
    pushSeg(nums[0], nums[1], nums[2], nums[3]);
    return out;
  }
  if (nums.length >= 8 && nums.length % 4 === 0) {
    // EasyEDA Pro stores merged multi-branch wires as flat 4-number axis-aligned segment tuples
    let allTuplesAxisAligned = true;
    for (let i = 0; i < nums.length; i += 4) {
      if (Math.abs(nums[i] - nums[i + 2]) > 0.5 && Math.abs(nums[i + 1] - nums[i + 3]) > 0.5) {
        allTuplesAxisAligned = false;
        break;
      }
    }
    if (allTuplesAxisAligned) {
      for (let i = 0; i < nums.length; i += 4) {
        pushSeg(nums[i], nums[i + 1], nums[i + 2], nums[i + 3]);
      }
      return out;
    }
  }
  for (let i = 0; i + 3 < nums.length; i += 2) {
    pushSeg(nums[i], nums[i + 1], nums[i + 2], nums[i + 3]);
  }
  return out;
}

function extractDeviceLcsc(item: Record<string, unknown>): string {
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const propOther =
    item.property &&
    typeof item.property === 'object' &&
    (item.property as Record<string, unknown>).otherProperty &&
    typeof (item.property as Record<string, unknown>).otherProperty === 'object'
      ? ((item.property as Record<string, unknown>).otherProperty as Record<string, unknown>)
      : null;
  for (const c of [
    item.supplierId,
    item.lcscId,
    other?.['Supplier Part'],
    other?.['LCSC Part'],
    propOther?.['Supplier Part'],
    propOther?.['LCSC Part'],
  ]) {
    if (typeof c === 'string' && LCSC_ID_RE.test(c.trim())) {
      return normalizeLcscId(c);
    }
  }
  return '';
}

function extractSymbolRef(item: Record<string, unknown>): { symbolUuid?: string; symbolLibraryUuid?: string } {
  const sym = item.symbol && typeof item.symbol === 'object' ? (item.symbol as Record<string, unknown>) : null;
  const assoc =
    item.association && typeof item.association === 'object'
      ? (item.association as Record<string, unknown>)
      : null;
  const assocSym =
    assoc?.symbol && typeof assoc.symbol === 'object' ? (assoc.symbol as Record<string, unknown>) : null;
  const assocSymbols = Array.isArray(assoc?.symbols)
    ? (assoc!.symbols as Array<Record<string, unknown>>).filter((s) => s && typeof s === 'object')
    : [];
  const primaryAssocSym =
    assocSymbols.find((s) => s.isPrimary === true && typeof s.uuid === 'string' && s.uuid.trim()) ??
    assocSymbols.find((s) => typeof s.uuid === 'string' && s.uuid.trim()) ??
    null;
  const other =
    item.otherProperty && typeof item.otherProperty === 'object'
      ? (item.otherProperty as Record<string, unknown>)
      : null;
  const propOther =
    item.property &&
    typeof item.property === 'object' &&
    (item.property as Record<string, unknown>).otherProperty &&
    typeof (item.property as Record<string, unknown>).otherProperty === 'object'
      ? ((item.property as Record<string, unknown>).otherProperty as Record<string, unknown>)
      : null;

  let symbolUuid = '';
  for (const cand of [
    sym?.uuid,
    primaryAssocSym?.uuid,
    assocSym?.uuid,
    item.symbolUuid,
    assoc?.symbolUuid,
    other?.['Symbol'],
    propOther?.['Symbol'],
  ]) {
    if (typeof cand === 'string' && cand.trim()) {
      symbolUuid = cand.trim();
      break;
    }
  }

  let symbolLibraryUuid = '';
  for (const cand of [
    sym?.libraryUuid,
    primaryAssocSym?.libraryUuid,
    assocSym?.libraryUuid,
    item.symbolLibraryUuid,
    assoc?.symbolLibraryUuid,
  ]) {
    if (typeof cand === 'string' && cand.trim()) {
      symbolLibraryUuid = cand.trim();
      break;
    }
  }

  return {
    ...(symbolUuid ? { symbolUuid } : {}),
    ...(symbolLibraryUuid ? { symbolLibraryUuid } : {}),
  };
}

function extractSymbolUuid(item: Record<string, unknown>): string {
  return extractSymbolRef(item).symbolUuid ?? '';
}

export interface PinLocation {
  designator: string;
  primitiveId: string;
  pinPrimitiveId?: string;
  pinLength?: number;
  pinNumber: string;
  pinName: string;
  x: number;
  y: number;
  rotation: number;
}

async function fetchPinsForPrimitive(
  bridge: EdaBridge,
  primitiveId: string,
  designator: string,
): Promise<PinLocation[]> {
  try {
    const raw = (await bridge.callEda(
      'sch_PrimitiveComponent.getAllPinsByPrimitiveId',
      [primitiveId],
      6000,
    )) as Array<Record<string, unknown>> | undefined;
    if (!Array.isArray(raw)) return [];
    return raw.map((p) => ({
      designator,
      primitiveId,
      pinPrimitiveId: str(p.primitiveId ?? p.pinId) || undefined,
      pinLength: Number(p.pinLength ?? p.length) || undefined,
      pinNumber: str(p.pinNumber ?? p.number),
      pinName: str(p.pinName ?? p.name),
      x: roundHalf(typeof p.x === 'number' ? p.x : Number(p.x ?? 0)),
      y: roundHalf(typeof p.y === 'number' ? p.y : Number(p.y ?? 0)),
      rotation: normalizeRotation90(typeof p.rotation === 'number' ? p.rotation : Number(p.rotation ?? 0)),
    }));
  } catch {
    return [];
  }
}

function extractSubPartUnitIndex(subPartName?: string): number | null {
  if (!subPartName) return null;
  const m = /\.(\d+)$/.exec(subPartName.trim());
  if (m) return Number(m[1]);
  const ml = /\.([A-Z])$/i.exec(subPartName.trim());
  if (ml) return ml[1].toUpperCase().charCodeAt(0) - 64;
  return null;
}

function registerPinsInMap(
  pinMap: Map<string, PinLocation>,
  pins: PinLocation[],
  opts?: { subPartName?: string; pinMapAll?: Map<string, PinLocation[]> },
): void {
  const unitIdx = extractSubPartUnitIndex(opts?.subPartName);
  const unitLetter = unitIdx && unitIdx >= 1 && unitIdx <= 26 ? String.fromCharCode(64 + unitIdx) : undefined;
  const pushAll = (key: string, pin: PinLocation) => {
    if (!opts?.pinMapAll) return;
    const arr = opts.pinMapAll.get(key) ?? [];
    if (!arr.some((p) => p.primitiveId === pin.primitiveId && p.pinNumber === pin.pinNumber)) {
      arr.push(pin);
      opts.pinMapAll.set(key, arr);
    }
  };

  for (const pin of pins) {
    const des = pin.designator.toUpperCase();
    const pid = pin.primitiveId;
    if (pin.pinNumber) {
      const numUp = pin.pinNumber.toUpperCase();
      pinMap.set(`${des}.${pin.pinNumber}`, pin);
      pinMap.set(`${des}.${numUp}`, pin);
      pushAll(`${des}.${pin.pinNumber}`, pin);
      pushAll(`${des}.${numUp}`, pin);
      if (pid) {
        pinMap.set(`${pid.toUpperCase()}.${pin.pinNumber}`, pin);
        pinMap.set(`${pid.toUpperCase()}.${numUp}`, pin);
      }
      if (unitIdx) {
        pinMap.set(`${des}.${unitIdx}:${pin.pinNumber}`, pin);
        pinMap.set(`${des}.${unitIdx}:${numUp}`, pin);
      }
      if (unitLetter) {
        pinMap.set(`${des}${unitLetter}.${pin.pinNumber}`, pin);
        pinMap.set(`${des}${unitLetter}.${numUp}`, pin);
      }
    }
    if (pin.pinName) {
      const nameUp = pin.pinName.toUpperCase();
      if (!pinMap.has(`${des}.${nameUp}`)) {
        pinMap.set(`${des}.${nameUp}`, pin);
      }
      pushAll(`${des}.${nameUp}`, pin);
      if (unitIdx && !pinMap.has(`${des}.${unitIdx}:${nameUp}`)) {
        pinMap.set(`${des}.${unitIdx}:${nameUp}`, pin);
      }
      if (unitLetter && !pinMap.has(`${des}${unitLetter}.${nameUp}`)) {
        pinMap.set(`${des}${unitLetter}.${nameUp}`, pin);
      }
    }
  }
}

function lookupPinInMap(pinMap: Map<string, PinLocation>, spec: string): PinLocation | null {
  const cleaned = spec.trim();
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx > 0 && colonIdx < cleaned.length - 1) {
    const left = cleaned.slice(0, colonIdx).trim().toUpperCase();
    const right = cleaned.slice(colonIdx + 1).trim();
    return (
      pinMap.get(`${left}:${right}`) ??
      pinMap.get(`${left}:${right.toUpperCase()}`) ??
      pinMap.get(`${left}.${right}`) ??
      pinMap.get(`${left}.${right.toUpperCase()}`) ??
      null
    );
  }
  const parsed = parsePinRef(cleaned);
  if (!parsed) return null;
  return (
    pinMap.get(`${parsed.designator}.${parsed.pin}`) ??
    pinMap.get(`${parsed.designator}.${parsed.pin.toUpperCase()}`) ??
    null
  );
}

function findLocalPinInGeom(geom: SymbolGeometry | undefined, pinQuery: string) {
  if (!geom) return undefined;
  const q = pinQuery.trim();
  const qUp = q.toUpperCase();
  return (
    geom.pins.find((p) => p.pinNumber === q) ??
    geom.pins.find((p) => p.pinNumber.toUpperCase() === qUp) ??
    geom.pins.find((p) => p.pinName.toUpperCase() === qUp)
  );
}

function findPlacedPin(pins: PinLocation[], pinQuery: string): PinLocation | undefined {
  const q = pinQuery.trim();
  const qUp = q.toUpperCase();
  return (
    pins.find((p) => p.pinNumber === q) ??
    pins.find((p) => p.pinNumber.toUpperCase() === qUp) ??
    pins.find((p) => p.pinName.toUpperCase() === qUp)
  );
}

function formatCompactPin(p: PinLocation): string {
  const label = p.pinName && p.pinName !== p.pinNumber ? `${p.pinNumber}(${p.pinName})` : p.pinNumber;
  return `${label}@(${p.x},${p.y},${p.rotation}°)`;
}

function parseCoordEndpoint(spec: string): RouteEndpoint | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(spec);
  if (!m) return null;
  return { x: roundHalf(Number(m[1])), y: roundHalf(Number(m[2])), rotation: 0, hasPinDirection: false };
}

function parsePinRef(spec: string): { designator: string; pin: string } | null {
  const cleaned = spec.trim();
  const idx = cleaned.indexOf('.');
  if (idx <= 0 || idx === cleaned.length - 1) return null;
  return {
    designator: cleaned.slice(0, idx).trim().toUpperCase(),
    pin: cleaned.slice(idx + 1).trim(),
  };
}

function inferBBoxesFromPins(
  cx: number,
  cy: number,
  pins: PinLocation[],
): { bodyBBox: BBox; fullBBox: BBox } {
  if (pins.length === 0) {
    const b = { minX: cx - 20, minY: cy - 20, maxX: cx + 20, maxY: cy + 20 };
    return { bodyBBox: b, fullBBox: b };
  }
  const fullXs = pins.map((p) => p.x);
  const fullYs = pins.map((p) => p.y);
  const fullBBox: BBox = {
    minX: Math.min(...fullXs),
    minY: Math.min(...fullYs),
    maxX: Math.max(...fullXs),
    maxY: Math.max(...fullYs),
  };

  // Shrink along outward pin direction to approximate body
  const bodyXs: number[] = [];
  const bodyYs: number[] = [];
  for (const p of pins) {
    const v = dirVectorFromRotation(p.rotation);
    const shrink = pins.length <= 2 ? 10 : 15;
    bodyXs.push(p.x - v.dx * shrink);
    bodyYs.push(p.y - v.dy * shrink);
  }
  const minX = Math.min(...bodyXs);
  const maxX = Math.max(...bodyXs);
  const minY = Math.min(...bodyYs);
  const maxY = Math.max(...bodyYs);
  const bodyBBox: BBox = {
    minX: minX === maxX ? minX - 8 : minX,
    minY: minY === maxY ? minY - 8 : minY,
    maxX: minX === maxX ? maxX + 8 : maxX,
    maxY: minY === maxY ? maxY + 8 : maxY,
  };
  return { bodyBBox, fullBBox };
}

export interface ResolvedDeviceInfo {
  uuid: string;
  libraryUuid: string;
  symbolUuid?: string;
  symbolLibraryUuid?: string;
  name?: string;
  defaultValue?: string;
  description?: string;
  otherProperty?: Record<string, unknown>;
  geometry?: SymbolGeometry;
  /** Full search item from EasyEDA Pro (required by sch_PrimitiveComponent.create for project-library devices on v4.1.x). */
  rawDeviceItem?: Record<string, unknown>;
}

function extractDeviceOtherProperty(item: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!item || typeof item !== 'object') return undefined;
  if (item.otherProperty && typeof item.otherProperty === 'object') {
    return item.otherProperty as Record<string, unknown>;
  }
  if (
    item.property &&
    typeof item.property === 'object' &&
    (item.property as Record<string, unknown>).otherProperty &&
    typeof (item.property as Record<string, unknown>).otherProperty === 'object'
  ) {
    return (item.property as Record<string, unknown>).otherProperty as Record<string, unknown>;
  }
  return undefined;
}

function extractDeviceDefaultValue(item: Record<string, unknown> | undefined): string | undefined {
  const op = extractDeviceOtherProperty(item);
  if (!op) return undefined;
  const raw = str(op.Value ?? op.value).trim();
  return raw || undefined;
}

const PASSIVE_REF_RE = /^(?:R|RN|RP|C|L|FB|RT|RV|PTC|NTC)\d+/i;
const MPN_NAME_FORMULA_RE = /^=\{(?:制造商编号|Manufacturer\s*Part|MPN|Manufacturer\s*Id|器件名称?|Device(?:\s*Name)?|型号)\}$/i;
const VALUE_NAME_FORMULA_RE = /^=\{(?:Value|阻值|Resistance|容值|Capacitance|感值|Inductance|阻抗(?:@频率)?|Impedance(?:\s*@\s*Frequency)?)\}$/i;
const CLEAN_PASSIVE_VALUE_RE = /^(?:\d+(?:\.\d+)?\s*(?:[pnuµμmkMG]?(?:F|H|Ω|ohm)|[kMGRr])(?:\s*@\s*\d+(?:\.\d+)?\s*[kMG]?Hz)?|\d+[RKM]\d+|\d+(?:\.\d+)?[kMG])$/i;
const PASSIVE_VALUE_PROP_KEYS = [
  'Value',
  'value',
  '阻值',
  'Resistance',
  '容值',
  'Capacitance',
  '感值',
  'Inductance',
  '阻抗@频率',
  'Impedance @ Frequency',
  '阻抗',
  'Impedance',
] as const;

function formatConcisePassiveValue(ref: string, raw: string): string {
  const cleaned = sanitizePassiveDisplayValue(ref, raw).trim();
  if (!cleaned) return '';
  // Normalize resistor bare units like "5.1k" -> "5.1kΩ", "100" -> "100Ω", "5.1KΩ" -> "5.1kΩ"
  if (/^(?:R|RN|RP)\d+/i.test(ref.trim())) {
    if (/^\d+(?:\.\d+)?KΩ$/i.test(cleaned)) return cleaned.replace(/KΩ$/i, 'kΩ');
    if (/^\d+(?:\.\d+)?[kM]$/i.test(cleaned)) {
      const unit = cleaned.slice(-1);
      return `${cleaned.slice(0, -1)}${unit === 'K' ? 'k' : unit}Ω`;
    }
    if (/^\d+(?:\.\d+)?$/.test(cleaned)) return `${cleaned}Ω`;
  }
  return cleaned;
}

function extractPassiveValueFromDescription(ref: string, desc: string): string | undefined {
  const s = desc.trim();
  if (!s) return undefined;
  // Ferrite bead / impedance: e.g. "220Ω@100MHz ±25%" or "600Ω@100MHz"
  const impMatch = s.match(/\b(\d+(?:\.\d+)?\s*[kM]?Ω\s*@\s*\d+(?:\.\d+)?\s*[kMG]?Hz)\b/i);
  if (impMatch) return impMatch[1].replace(/\s+/g, '');
  // Capacitance / Inductance / Resistance leading value token (strips "(5101)", "±1%", "50V", etc.)
  const valMatch = s.match(/\b(\d+(?:\.\d+)?\s*(?:[pnuµμm]?F|[pnuµμm]?H|[mkMG]?Ω|[kM]ohm))\b/i);
  if (valMatch) {
    return formatConcisePassiveValue(ref, valMatch[1].replace(/\s+/g, '').replace(/ohm$/i, 'Ω'));
  }
  return undefined;
}

/**
 * For passive components (R/C/L/FB/etc.), EasyEDA Pro's LCSC library frequently sets the
 * schematic display `name` to `={制造商编号}` (or the raw manufacturer part number like
 * `0402WGF5101TCE` / `0603WAF1001T5E` / `BLM18AG221SN1D`). Resolve a clean electrical value
 * display `name` (preferring an existing `={Value}`/`={阻值}`/`={Resistance}` property binding,
 * else the concise electrical value from blueprint `value` or device description) without
 * mutating BOM/supplier/manufacturer fields.
 */
export function resolvePassiveDisplayName(
  ref: string,
  created: Record<string, unknown> | undefined,
  dev: { name?: string; defaultValue?: string; description?: string; otherProperty?: Record<string, unknown> } | undefined,
  specValue?: string,
): string | undefined {
  if (!PASSIVE_REF_RE.test(ref.trim())) return undefined;
  const rawName = str(created?.name);
  // Already cleanly bound to a value formula or already a concise electrical value (not an MPN)
  if (rawName && (VALUE_NAME_FORMULA_RE.test(rawName) || CLEAN_PASSIVE_VALUE_RE.test(rawName))) {
    return undefined;
  }
  const mpn = str(created?.manufacturerId ?? created?.manufacturerPart);
  const devName = str(dev?.name);
  const looksLikeMpn =
    !rawName ||
    MPN_NAME_FORMULA_RE.test(rawName) ||
    (Boolean(mpn) && rawName.toUpperCase() === mpn.toUpperCase()) ||
    (Boolean(devName) && rawName.toUpperCase() === devName.toUpperCase() && !CLEAN_PASSIVE_VALUE_RE.test(rawName)) ||
    (/^[A-Z0-9]{5,}[A-Z0-9._-]*$/i.test(rawName) && !CLEAN_PASSIVE_VALUE_RE.test(rawName));
  if (!looksLikeMpn) return undefined;

  // 1. Prefer universal `={Value}` binding when placed component already has a clean `Value` property;
  //    for other keys (Resistance/阻值/etc.) emit the formatted literal value directly so it renders
  //    identically across Chinese and English EasyEDA Pro UI locales.
  const createdOp = extractDeviceOtherProperty(created);
  if (createdOp) {
    const valProp = str(createdOp.Value ?? createdOp.value);
    if (valProp && CLEAN_PASSIVE_VALUE_RE.test(valProp.replace(/\s+/g, ''))) {
      return createdOp.Value !== undefined ? '={Value}' : '={value}';
    }
    for (const k of PASSIVE_VALUE_PROP_KEYS) {
      const v = str(createdOp[k]);
      if (v && CLEAN_PASSIVE_VALUE_RE.test(v.replace(/\s+/g, ''))) {
        return formatConcisePassiveValue(ref, v);
      }
    }
  }

  // 2. Otherwise choose a concise literal value (library defaultValue -> blueprint value -> device description)
  const devOp = dev?.otherProperty;
  const fromDevOp = devOp
    ? PASSIVE_VALUE_PROP_KEYS.map((k) => str(devOp[k])).find((v) => v && CLEAN_PASSIVE_VALUE_RE.test(v.replace(/\s+/g, '')))
    : undefined;
  const candidates = [
    dev?.defaultValue,
    fromDevOp,
    specValue ? formatConcisePassiveValue(ref, specValue) : undefined,
    extractPassiveValueFromDescription(ref, str(dev?.description) || str(created?.description)),
  ];
  for (const cand of candidates) {
    const c = str(cand);
    if (c && (!mpn || c.toUpperCase() !== mpn.toUpperCase())) {
      return formatConcisePassiveValue(ref, c);
    }
  }
  return undefined;
}

function sanitizePassiveDisplayValue(ref: string, rawValue: string): string {
  const trimmed = rawValue.trim();
  if (!trimmed || !/^(R|C|L|FB)\d+/i.test(ref.trim())) return trimmed;
  // Strip trailing secondary spec tokens (voltage, dielectric, tolerance, tempco, power) from passive Value
  const tokens = trimmed.split(/[\s,;/]+/).filter(Boolean);
  if (tokens.length <= 1) return trimmed;
  const secondarySpecRe =
    /^(?:\d+(?:\.\d+)?(?:m?V|kV|m?W)|±?\d+(?:\.\d+)?%|X[578][RSTU]|C0G|NP0|Y5V|±?\d+ppm(?:\/[°℃]C)?|0201|0402|0603|0805|1206|1210)$/i;
  const kept: string[] = [tokens[0]];
  for (let i = 1; i < tokens.length; i++) {
    if (secondarySpecRe.test(tokens[i])) continue;
    kept.push(tokens[i]);
  }
  return kept.join(' ').trim() || tokens[0];
}

const LCSC_BATCH_CHUNK_SIZE = 15;

async function fetchDevicesByLcscIdsChunked(
  bridge: EdaBridge,
  lcscIds: string[],
  timeoutMs: number,
  rpcErrorsOut?: string[],
): Promise<Array<Record<string, unknown>>> {
  if (lcscIds.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  const fetchChunk = async (chunk: string[], allowSplitRetry: boolean): Promise<void> => {
    try {
      const found = (await bridge.callEda('lib_Device.getByLcscIds', [chunk], timeoutMs)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(found)) {
        out.push(...found);
      }
    } catch (err) {
      if (allowSplitRetry) {
        if (chunk.length > 3) {
          const mid = Math.ceil(chunk.length / 2);
          await fetchChunk(chunk.slice(0, mid), false);
          await fetchChunk(chunk.slice(mid), false);
          return;
        }
        // Single retry for transient timeout/busy contention under multi-subsession load
        await new Promise((r) => setTimeout(r, 300));
        await fetchChunk(chunk, false);
        return;
      }
      if (rpcErrorsOut) {
        rpcErrorsOut.push(
          `lib_Device.getByLcscIds([${chunk.join(',')}]) 失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  };
  for (let i = 0; i < lcscIds.length; i += LCSC_BATCH_CHUNK_SIZE) {
    const chunk = lcscIds.slice(i, i + LCSC_BATCH_CHUNK_SIZE);
    await fetchChunk(chunk, true);
  }
  return out;
}

async function resolveDevicesAndGeometries(
  bridge: EdaBridge,
  specs: Array<{ lcsc?: string; eda_device_uuid?: string; library_uuid?: string; sub_part?: string }>,
): Promise<{
  byLcsc: Map<string, ResolvedDeviceInfo>;
  byDeviceUuid: Map<string, ResolvedDeviceInfo>;
  lcscRpcErrors: string[];
}> {
  const byLcsc = new Map<string, ResolvedDeviceInfo>();
  const byDeviceUuid = new Map<string, ResolvedDeviceInfo>();
  const lcscRpcErrors: string[] = [];

  const lcscIds = Array.from(
    new Set(
      specs
        .map((s) => (s.lcsc ? normalizeLcscId(s.lcsc) : ''))
        .filter((c) => LCSC_ID_RE.test(c)),
    ),
  );

  if (lcscIds.length > 0) {
    const found = await fetchDevicesByLcscIdsChunked(bridge, lcscIds, 20000, lcscRpcErrors);
    for (const item of found) {
      const code = extractDeviceLcsc(item);
      const uuid = str(item.uuid);
      const libraryUuid = str(item.libraryUuid) || LCSC_SYSTEM_LIBRARY_UUID;
      const symRef = extractSymbolRef(item);
      if (code && uuid) {
        const info: ResolvedDeviceInfo = {
          uuid,
          libraryUuid,
          symbolUuid: symRef.symbolUuid,
          symbolLibraryUuid: symRef.symbolLibraryUuid,
          name: str(item.name),
          defaultValue: extractDeviceDefaultValue(item),
          description: str(item.description) || undefined,
          otherProperty: extractDeviceOtherProperty(item),
        };
        byLcsc.set(code, info);
        byDeviceUuid.set(uuid, info);
      }
    }
  }

  // Resolve symbolUuid for specs specified solely via eda_device_uuid
  const directDevLookups: Array<{ uuid: string; libraryUuid: string }> = [];
  for (const s of specs) {
    const devUuid = s.eda_device_uuid?.trim();
    if (!devUuid || byDeviceUuid.has(devUuid)) continue;
    directDevLookups.push({
      uuid: devUuid,
      libraryUuid: s.library_uuid?.trim() || LCSC_SYSTEM_LIBRARY_UUID,
    });
  }

  // Lazy-loaded project-library index for EasyEDA Pro v4.1.x custom devices:
  // lib_Device.get(uuid, 'project' | projUuid) throws on project-library devices, AND
  // sch_PrimitiveComponent.create requires the full ILIB_DeviceSearchItem from lib_Device.search('', 'project')!
  let projectLibItemsCache: Array<Record<string, unknown>> | null = null;
  const loadProjectLibItems = async (): Promise<Array<Record<string, unknown>>> => {
    if (projectLibItemsCache !== null) return projectLibItemsCache;
    try {
      const raw = (await bridge.callEda(
        'lib_Device.search',
        ['', 'project', [], undefined, 200, 1],
        8000,
      )) as unknown;
      projectLibItemsCache = Array.isArray(raw)
        ? raw.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
        : [];
    } catch {
      try {
        const raw = (await bridge.callEda('lib_Device.search', ['', 'project'], 8000)) as unknown;
        projectLibItemsCache = Array.isArray(raw)
          ? raw.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
          : [];
      } catch {
        projectLibItemsCache = [];
      }
    }
    return projectLibItemsCache;
  };

  await Promise.all(
    directDevLookups.map(async (d) => {
      let item: Record<string, unknown> | undefined;
      const isProjectHint = d.libraryUuid === 'project';
      if (!isProjectHint) {
        try {
          item = (await bridge.callEda('lib_Device.get', [d.uuid, d.libraryUuid], 6000)) as
            | Record<string, unknown>
            | undefined;
        } catch {
          item = undefined;
        }
      }
      if (item) {
        const symRef = extractSymbolRef(item);
        byDeviceUuid.set(d.uuid, {
          uuid: d.uuid,
          libraryUuid: d.libraryUuid,
          symbolUuid: symRef.symbolUuid,
          symbolLibraryUuid: symRef.symbolLibraryUuid,
          name: str(item.name) || undefined,
          defaultValue: extractDeviceDefaultValue(item),
          description: str(item.description) || undefined,
          otherProperty: extractDeviceOtherProperty(item),
        });
        return;
      }

      // Fallback: check Project Library via lib_Device.search('', 'project')
      const projItems = await loadProjectLibItems();
      const projHit = projItems.find((p) => str(p.uuid) === d.uuid);
      if (projHit) {
        const symRef = extractSymbolRef(projHit);
        const resolvedLibUuid = str(projHit.libraryUuid) || d.libraryUuid;
        byDeviceUuid.set(d.uuid, {
          uuid: d.uuid,
          libraryUuid: resolvedLibUuid,
          symbolUuid: symRef.symbolUuid,
          // EasyEDA Pro v4.1.x: lib_Symbol.getGeometry(symUuid, concreteProjUuid) returns null,
          // whereas literal 'project' returns the real pin geometry immediately.
          symbolLibraryUuid: 'project',
          name: str(projHit.name) || undefined,
          defaultValue: extractDeviceDefaultValue(projHit),
          description: str(projHit.description) || undefined,
          otherProperty: extractDeviceOtherProperty(projHit),
          rawDeviceItem: projHit,
        });
        return;
      }

      byDeviceUuid.set(d.uuid, { uuid: d.uuid, libraryUuid: d.libraryUuid });
    }),
  );

  // Fetch symbol geometries in parallel (cached in edaGeometry); enrich via lib_Device.get when symbolUuid/geometry missing
  const uniqueInfos = new Set<ResolvedDeviceInfo>([...byLcsc.values(), ...byDeviceUuid.values()]);
  await Promise.all(
    Array.from(uniqueInfos).map(async (info) => {
      if (!info.symbolUuid && !info.rawDeviceItem) {
        try {
          const detail = (await bridge.callEda('lib_Device.get', [info.uuid, info.libraryUuid], 6000)) as
            | Record<string, unknown>
            | undefined;
          if (detail) {
            const symRef = extractSymbolRef(detail);
            if (symRef.symbolUuid) info.symbolUuid = symRef.symbolUuid;
            if (symRef.symbolLibraryUuid) info.symbolLibraryUuid = symRef.symbolLibraryUuid;
          }
        } catch {
          // Non-fatal
        }
      }
      if (!info.symbolUuid) return;
      const fallbackLibs = info.rawDeviceItem
        ? ['project', info.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID]
        : [info.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID, 'project'];
      info.geometry = await getSymbolGeometry(
        bridge,
        info.symbolUuid,
        info.symbolLibraryUuid || info.libraryUuid,
        undefined,
        fallbackLibs,
      );
      // If still unresolved (e.g. device libraryUuid differed from actual symbol libraryUuid), inspect lib_Device.get
      if (!info.geometry && !info.symbolLibraryUuid && !info.rawDeviceItem) {
        try {
          const detail = (await bridge.callEda('lib_Device.get', [info.uuid, info.libraryUuid], 6000)) as
            | Record<string, unknown>
            | undefined;
          const symRef = detail ? extractSymbolRef(detail) : {};
          const nextSymUuid = symRef.symbolUuid || info.symbolUuid;
          const nextSymLib = symRef.symbolLibraryUuid;
          if (nextSymLib && nextSymLib !== info.libraryUuid) {
            info.symbolUuid = nextSymUuid;
            info.symbolLibraryUuid = nextSymLib;
            info.geometry = await getSymbolGeometry(bridge, nextSymUuid, nextSymLib, undefined, [
              info.libraryUuid,
              LCSC_SYSTEM_LIBRARY_UUID,
            ]);
          }
        } catch {
          // Non-fatal
        }
      }
    }),
  );

  return { byLcsc, byDeviceUuid, lcscRpcErrors };
}

/**
 * Collect obstacles (bodyBBox + fullBBox) and all pin locations for all placed parts on the current page.
 */
export async function collectPageGeometryContext(
  bridge: EdaBridge,
  rawCompsInput?: Array<Record<string, unknown>>,
): Promise<{
  rawComps: Array<Record<string, unknown>>;
  obstacles: PlacedObstacle[];
  pinMap: Map<string, PinLocation>;
  pinMapAll: Map<string, PinLocation[]>;
  allPins: PinLocation[];
}> {
  const rawComps = rawCompsInput ?? (await fetchAllSchematicComponents(bridge));
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const partComps = comps.filter((c) => str(c.componentType) === 'part');

  const pinMap = new Map<string, PinLocation>();
  const pinMapAll = new Map<string, PinLocation[]>();
  const allPins: PinLocation[] = [];
  const obstacles: PlacedObstacle[] = [];

  // Resolve symbol geometries via LCSC batch lookup where available (fast & cached)
  const lcscList = Array.from(
    new Set(partComps.map((c) => extractDeviceLcsc(c)).filter((id) => LCSC_ID_RE.test(id))),
  );
  const geomByLcsc = new Map<string, SymbolGeometry>();
  if (lcscList.length > 0) {
    const found = await fetchDevicesByLcscIdsChunked(bridge, lcscList, 8000);
    if (found.length > 0) {
      await Promise.all(
        found.map(async (item) => {
          const code = extractDeviceLcsc(item);
          const symRef = extractSymbolRef(item);
          const libUuid = str(item.libraryUuid) || LCSC_SYSTEM_LIBRARY_UUID;
          if (code && symRef.symbolUuid) {
            const g = await getSymbolGeometry(
              bridge,
              symRef.symbolUuid,
              symRef.symbolLibraryUuid || libUuid,
              undefined,
              [libUuid, LCSC_SYSTEM_LIBRARY_UUID],
            );
            if (g) geomByLcsc.set(code, g);
          }
        }),
      );
    }
  }

  await Promise.all(
    partComps.map(async (c) => {
      const pid = str(c.primitiveId);
      const des = str(c.designator) || pid;
      const cx = roundHalf(Number(c.x ?? 0));
      const cy = roundHalf(Number(c.y ?? 0));
      const rot = normalizeRotation90(Number(c.rotation ?? 0));
      const mirror = Boolean(c.mirror);
      const pins = await fetchPinsForPrimitive(bridge, pid, des);
      registerPinsInMap(pinMap, pins, { subPartName: str(c.subPartName) || undefined, pinMapAll });
      for (const p of pins) allPins.push(p);

      const lcsc = extractDeviceLcsc(c);
      const geom = lcsc ? geomByLcsc.get(lcsc) : undefined;
      let bodyBBox: BBox;
      let fullBBox: BBox;
      if (geom) {
        for (const pin of pins) {
          if (pin.pinLength) continue;
          const local = geom.pins.find(lp => {
            const pos = transformLocalPoint(lp.x, lp.y, cx, cy, rot, mirror);
            return lp.pinNumber === pin.pinNumber && Math.hypot(pos.x - pin.x, pos.y - pin.y) <= 0.5;
          });
          if (local) pin.pinLength = local.length;
        }
        bodyBBox = transformLocalBBox(geom.bodyBBox, cx, cy, rot, mirror);
        fullBBox = transformLocalBBox(geom.fullBBox, cx, cy, rot, mirror);
      } else {
        const inferred = inferBBoxesFromPins(cx, cy, pins);
        bodyBBox = inferred.bodyBBox;
        fullBBox = inferred.fullBBox;
      }

      const op = extractDeviceOtherProperty(c);
      const rawName = str(c.name);
      const mpnText = str(c.manufacturerId ?? c.manufacturerPart);
      const displayValue =
        str(op?.Value ?? op?.value) ||
        (rawName && !rawName.startsWith('={') ? rawName : '') ||
        (MPN_NAME_FORMULA_RE.test(rawName) ? mpnText : '') ||
        undefined;

      obstacles.push({
        ref: des,
        primitiveId: pid,
        x: cx,
        y: cy,
        rotation: rot,
        mirror,
        bodyBBox,
        fullBBox,
        pinCount: pins.length,
        ...(displayValue ? { displayValue } : {}),
      });
    }),
  );

  return { rawComps: comps, obstacles, pinMap, pinMapAll, allPins };
}

// ============================================================================
// 1. eda_sch_place: Preview geometry OR place components (absolute / pin-aligned)
//    + auto-fit region box + notes + collision/safe-area diagnostics
// ============================================================================

export interface PinAlignSpec {
  /** Which pin on the component being placed (pin number or pin name, e.g. "2", "1", "A") */
  my_pin: string;
  /** Target anchor pin on an already-placed or earlier-in-batch component (e.g. "U1.12") */
  to: string;
  /** Distance to step outward along the target pin's direction (10-mil units, e.g. 50 or 60) */
  gap?: number;
  /** Additional X offset from the target pin (10-mil units) */
  offset_x?: number;
  /** Additional Y offset from the target pin (10-mil units) */
  offset_y?: number;
}

export interface PlaceComponentInput {
  ref: string;
  lcsc?: string;
  eda_device_uuid?: string;
  library_uuid?: string;
  x?: number;
  y?: number;
  align?: PinAlignSpec;
  rotation?: number;
  mirror?: boolean;
  value?: string;
  /** Only set true when intentionally overriding an LCSC library device's canonical Value (overriding may trigger EasyEDA ATTRMATCHCODE DRC warning) */
  force_value?: boolean;
  dnp?: boolean;
  add_into_pcb?: boolean;
  sub_part?: string;
}

export interface PlaceSchematicInput {
  target_page?: string;
  /** When true, resolves and returns sheet safe area + each component's symbol dimensions/pin sides WITHOUT modifying the canvas */
  preview_only?: boolean;
  /** Optional toggle for `Draft` (SchLayoutGPS v3) neural layout prior (default: auto on preview_only & auto-layout; degrades silently when ORT is unavailable) */
  use_draft_prior?: boolean;
  /** Optional tentative net connections to enrich `Draft` block clustering, signal flow & wire-vs-label policy predictions */
  draft_nets?: DraftNetInput[];
  components?: PlaceComponentInput[];
  region_box?: {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
    auto_fit?: boolean;
    /** Optional list of already-placed designators on the page (e.g. ["U3","R20","C20","C21","C22"]) to wrap in one module box */
    refs?: string[];
    /** Optional designators to explicitly exclude/avoid encroaching on when computing auto_fit bounds */
    exclude_refs?: string[];
    margin?: number;
    title?: string;
    /** Optional concise 1-line module description rendered neatly under the title bar */
    description?: string;
    color?: string;
    /** When true, delete any existing overlapping or same-title rectangle frame and its header texts before creating the new box */
    replace?: boolean;
  };
  notes?: Array<{ x: number; y: number; text: string; color?: string }>;
}

export interface PlacedItemResult {
  ref: string;
  lcsc?: string;
  primitive_id: string;
  x: number;
  y: number;
  rotation: number;
  requested_xy?: [number, number];
  snapped_delta?: [number, number];
  snap_reason?: string;
  dnp?: boolean;
  bbox?: [number, number, number, number];
  pins: string[];
}

export interface SuggestedStartHint {
  x?: number;
  y?: number;
  suggest_new_page?: boolean;
  note: string;
}

/**
 * Provide a ready-to-use starting coordinate for the next micro-block during preview_only,
 * so the Script agent can start placing immediately instead of deriving global coordinates from scratch.
 */
export function computeSuggestedPreviewStart(
  safeArea: SheetSafeArea,
  occupancy?: CanvasOccupancySummary,
  plannedComponentCount?: number,
): SuggestedStartHint {
  if (occupancy) {
    const pick =
      occupancy.next_right_origin ??
      occupancy.next_above_origin ??
      occupancy.next_below_origin ??
      occupancy.next_left_origin;
    if (pick) {
      return {
        x: snapGrid(pick[0], 10),
        y: snapGrid(pick[1], 10),
        note: '页内已有器件，请直接从此宽敞起点继续开启当前微子块（2~5 颗）并连线；施工期为无墙无限草稿桌，不必为了塞进当前图框挤压器件，全部连线完工后可调用 eda_sch_tidy(operations=["reflow"]) 自动扩图幅并整块排齐。',
      };
    }
    // Wall-free infinite draft desk fallback: never force cramming when current sheet box is full!
    const ob = occupancy.occupied_bbox;
    return {
      x: snapGrid(ob[2] + 280, 10),
      y: snapGrid(ob[3] - Math.min(200, (ob[3] - ob[1]) * 0.25), 10),
      note: '当前图框已较满，已为你分配右侧无墙草稿区起点继续舒展画图（严禁挤压器件！），全部连线完工后调用 eda_sch_tidy(operations=["reflow"]) 会自动升级图幅并整块平移居中排齐。',
    };
  }
  const area =
    safeArea.recommended_main_area ??
    safeArea.drawable_bbox ?? { minX: 40, minY: 40, maxX: 1615, maxY: 1130 };
  const x = snapGrid(Math.min(area.maxX - 160, area.minX + 120), 10);
  // Release top 40% of canvas on multi-block pages (>10 parts -> 0.80*H instead of 0.58*H)!
  const yRatio = typeof plannedComponentCount === 'number' && plannedComponentCount > 10 ? 0.80 : 0.65;
  const y = snapGrid(area.minY + (area.maxY - area.minY) * yRatio, 10);
  return {
    x,
    y,
    note: '空白页推荐第 1 个微子块主干器件起步坐标（已释放顶部画布区域）：直接落笔当前 2~5 颗并连线，无需为了省空间挤成一团；完工后可由 eda_sch_tidy(operations=["reflow"]) 整块排齐。',
  };
}

export interface HorizontalPinCrowdingInfo {
  isCrowded: boolean;
  hasTightAbove: boolean;
  hasTightBelow: boolean;
  isTopBoundaryPin: boolean;
  isBottomBoundaryPin: boolean;
  bendCandidates: number[];
}

/**
 * Analyze whether a horizontal IC/connector pin (left/right side) is tightly neighbored
 * by other pins on the same side (pitch <= 15). Horizontal Power/GND flags span ±12 vertically,
 * so crowded horizontal pins should prefer a clean vertical L-bend toward open space:
 * - Topmost boundary pin (`!hasTightAbove && hasTightBelow`, e.g. USB-C `A1B12` or IC top `GND`):
 *   escape UPWARD (+20/+30) into open space above instead of crossing downward through VBUS/signal rails!
 * - Bottommost boundary pin: escape DOWNWARD (-20/-30) into open space below for GND, or UPWARD for VCC.
 * - Middle sandwiched pin: clear the contiguous neighbor pin cluster (VCC UP / GND DOWN).
 */
export function analyzeHorizontalPinCrowding(
  pinY: number,
  sameSidePinYs: number[],
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
): HorizontalPinCrowdingInfo {
  const others = sameSidePinYs
    .filter((y) => Math.abs(y - pinY) > 0.5)
    .sort((a, b) => a - b);
  const above = others.filter((y) => y > pinY);
  const below = others.filter((y) => y < pinY).reverse();

  const hasTightAbove = above.length > 0 && above[0] - pinY <= 15;
  const hasTightBelow = below.length > 0 && pinY - below[0] <= 15;
  const isCrowded = hasTightAbove || hasTightBelow;
  const isTopBoundaryPin = !hasTightAbove && hasTightBelow && above.length === 0;
  const isBottomBoundaryPin = hasTightAbove && !hasTightBelow && below.length === 0;

  let maxClusterAbove = pinY;
  for (const y of above) {
    if (y - maxClusterAbove <= 20 && y - pinY <= 45) {
      maxClusterAbove = y;
    } else {
      break;
    }
  }

  let minClusterBelow = pinY;
  for (const y of below) {
    if (minClusterBelow - y <= 20 && pinY - y <= 45) {
      minClusterBelow = y;
    } else {
      break;
    }
  }

  const minUp = Math.min(110, Math.max(30, snapGrid(maxClusterAbove + 20 - pinY, 10)));
  const minDown = -Math.min(110, Math.max(30, snapGrid(pinY - (minClusterBelow - 20), 10)));

  let raw: number[];
  if (kind === 'VCC') {
    // Strictly keep VCC upright (dy > 0, rot=0° pointing UP) — never auto-flip VCC upside-down!
    raw = [minUp, minUp + 20, 30, 50, 70, 90, 110];
  } else if (isTopBoundaryPin) {
    // Top-edge GND pin with open space above & dense signal/power rails directly below:
    // keep positive candidates for upward escape when downward is blocked by long wires,
    // while tryAutoLBend first tests upright downward clearance outside short port arrays.
    raw = [20, 30, 40, minUp, minDown, -30];
  } else if (isBottomBoundaryPin) {
    raw = [-20, -30, -40, minDown, -50, -70, -90];
  } else {
    // Strictly keep middle GND pins upright (dy < 0, rot=0° pointing DOWN) — never auto-flip GND upside-down!
    raw = [minDown, minDown - 20, -30, -50, -70, -90, -110];
  }

  const bendCandidates: number[] = [];
  for (const d of raw) {
    if (Math.abs(d) < 20 || Math.abs(d) > 120) continue;
    if (!bendCandidates.includes(d)) bendCandidates.push(d);
  }

  return { isCrowded, hasTightAbove, hasTightBelow, isTopBoundaryPin, isBottomBoundaryPin, bendCandidates };
}

export async function placeSchematicComponents(
  bridge: EdaBridge,
  input: PlaceSchematicInput,
) {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const comps = Array.isArray(input.components) ? input.components : [];
  const { byLcsc, byDeviceUuid, lcscRpcErrors } = await resolveDevicesAndGeometries(bridge, comps);

  const lookupDevice = (spec: PlaceComponentInput): ResolvedDeviceInfo | undefined => {
    const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
    if (lcsc && byLcsc.has(lcsc)) return byLcsc.get(lcsc);
    if (spec.eda_device_uuid?.trim() && byDeviceUuid.has(spec.eda_device_uuid.trim())) {
      return byDeviceUuid.get(spec.eda_device_uuid.trim());
    }
    return undefined;
  };

  // --- Preview-only mode: return canvas safe area + suggested start + symbol geometry without writing canvas ---
  if (input.preview_only) {
    const previewCtx = await collectPageGeometryContext(bridge);
    let safeArea = await computeSheetSafeAreaLive(
      bridge,
      previewCtx.rawComps,
      pageCheck.pageInfo,
    );
    const errors: string[] = [...lcscRpcErrors];
    const previews: Array<{
      ref: string;
      lcsc?: string;
      eda_device_uuid?: string;
      geometry?: CompactSymbolGeometrySummary;
    }> = [];
    const draftInputs: DraftComponentInput[] = [];
    const previewGeomMap = new Map<string, SymbolGeometry>();
    const previewDevMap = new Map<string, ResolvedDeviceInfo>();
    const previewSpecMap = new Map<string, PlaceComponentInput>();
    let maxSymbolPinCount = 0;

    for (const spec of comps) {
      const ref = str(spec.ref);
      const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
      const dev = lookupDevice(spec);
      if (!dev) {
        errors.push(`${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}）`);
        continue;
      }
      const subParts = dev.symbolUuid
        ? await discoverSymbolSubParts(bridge, dev.symbolUuid, dev.symbolLibraryUuid || dev.libraryUuid, [
            dev.libraryUuid,
          ])
        : [];
      const resolvedSubPart = resolveSubPartShorthand(spec.sub_part, subParts, dev.name);
      let geom = dev.geometry;
      if (resolvedSubPart && dev.symbolUuid) {
        geom =
          (await getSymbolGeometry(
            bridge,
            dev.symbolUuid,
            dev.symbolLibraryUuid || dev.libraryUuid,
            resolvedSubPart,
            [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
          )) ?? geom;
      }
      if (geom && geom.pins.length > maxSymbolPinCount) {
        maxSymbolPinCount = geom.pins.length;
      }
      const resolvedRef = ref || dev.name || dev.uuid;
      previews.push({
        ref: resolvedRef,
        ...(lcsc ? { lcsc } : {}),
        eda_device_uuid: dev.uuid,
        ...(subParts.length > 1 ? { sub_parts: subParts } : {}),
        ...(geom ? { geometry: formatCompactSymbolSummary(geom) } : {}),
      });
      if (geom) {
        previewGeomMap.set(resolvedRef, geom);
        previewGeomMap.set(resolvedRef.toUpperCase(), geom);
      }
      previewDevMap.set(resolvedRef.toUpperCase(), geom ? { ...dev, geometry: geom } : dev);
      previewSpecMap.set(resolvedRef.toUpperCase(), { ...spec, ref: resolvedRef });
      draftInputs.push({
        ref: resolvedRef,
        value: spec.value ?? dev.name,
        libId: dev.name,
        geometry: geom,
      });
    }

    // Only pre-enlarge blank sheets to A2 up front when the page is genuinely massive (>=48 parts / >=48-pin IC)
    // or when Draft is explicitly disabled on a >=20-part page. Standard 20~47 part modules stay on A3 during
    // spread-out wall-free drafting and let final `eda_sch_tidy(reflow_modules)` pick A3 vs A2 from REAL wired bboxes!
    const titleBlockReady = isTitleBlockDataReady(pageCheck.pageInfo ?? null, safeArea);
    let autoEnlargedSheet: string | undefined;
    const isSmallSheet = !safeArea.page_size || /^(A4|A3|Letter|Legal)$/i.test(safeArea.page_size);
    const shouldPreEnlargeA2 =
      titleBlockReady &&
      (comps.length >= 48 ||
        maxSymbolPinCount >= 48 ||
        (input.use_draft_prior === false && comps.length >= 20));
    if (previewCtx.obstacles.length === 0 && isSmallSheet && shouldPreEnlargeA2) {
      try {
        const enlarged = await configureSchematicPageProperties(
          bridge,
          pageCheck.pageName || input.target_page,
          { page_size: 'A2', show_title_block: false },
        );
        if (enlarged.ok) {
          autoEnlargedSheet = 'A2';
          if (enlarged.canvas) {
            safeArea = enlarged.canvas;
          } else {
            const refreshedCtx = await collectPageGeometryContext(bridge);
            safeArea = await computeSheetSafeAreaLive(bridge, refreshedCtx.rawComps, pageCheck.pageInfo);
          }
        }
      } catch {
        // Non-fatal: continue on current sheet size
      }
    }

    const occupancy = computeCanvasOccupancy(previewCtx.obstacles, safeArea);
    const suggestedStart = computeSuggestedPreviewStart(safeArea, occupancy, comps.length);

    // Optional `Draft + Draft-Judge` pre-write blueprint compiler (degrades gracefully if ORT unavailable,
    // while surfacing unexpected schema/runtime warnings instead of swallowing bugs silently!)
    let draftBlueprint: DraftCompiledBlueprint | undefined;
    let draftPriorPayload:
      | (DraftLayoutPrior & {
          suggested_slots: DraftPlannedSlot[];
        })
      | undefined;
    let draftPriorWarning: string | undefined;
    const wantDraftPreview =
      input.use_draft_prior === true
        ? draftInputs.length >= 1
        : input.use_draft_prior !== false && draftInputs.length >= 2;
    if (wantDraftPreview) {
      try {
        const compiled = await compileDraftBlueprintWithJudge({
          components: draftInputs,
          nets: input.draft_nets,
          safeArea,
          existingObstacles: previewCtx.obstacles,
          startHint: suggestedStart,
          geomByRef: previewGeomMap,
        });
        if (compiled) {
          draftBlueprint = compiled;
          draftPriorPayload = { ...compiled.prior, suggested_slots: compiled.suggested_slots };
          const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
          storeCachedDraftBlueprint(pageKey, compiled, normalizeDraftNets(input.draft_nets), {
            deviceByRef: previewDevMap,
            geomByRef: previewGeomMap,
            specByRef: previewSpecMap,
            safeArea,
            pageName: pageCheck.pageName || input.target_page,
            pageUuid: pageCheck.pageUuid,
            aliasKeys: [pageCheck.pageName ?? '', pageCheck.pageUuid ?? '', input.target_page ?? ''],
          });
        }
      } catch (err) {
        draftPriorWarning = `Draft 神经先验计算异常（已降级为确定性预查）: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const draftPlanSummary = draftBlueprint
      ? {
          model: draftBlueprint.model,
          latency_ms: draftBlueprint.latency_ms,
          ...(draftBlueprint.virtual_judge ? { virtual_judge: draftBlueprint.virtual_judge } : {}),
          micro_blocks: draftBlueprint.micro_blocks,
          wiring_guide: draftBlueprint.wiring_guide,
          usage_hint:
            '按 micro_blocks 逐块施工：落件时可省略 x/y/rotation 自动继承本页缓存的 Draft+Draft-Judge 已校验坐标与正立极性朝向（也可手写 x/y/align 微调），每块放完立刻 eda_sch_connect 连线并查看实时 Draft-Judge 反馈。',
        }
      : undefined;

    const curPageSizeUp = (safeArea.page_size ?? '').trim().toUpperCase();
    const isNonA3Page = Boolean(curPageSizeUp) && curPageSizeUp !== 'A3';
    const tbBboxStr = safeArea.title_block_bbox
      ? ` [${safeArea.title_block_bbox.minX},${safeArea.title_block_bbox.minY},${safeArea.title_block_bbox.maxX},${safeArea.title_block_bbox.maxY}]`
      : '';
    let pageStateWarning: string | undefined;
    if (!titleBlockReady) {
      pageStateWarning = `本页为 ${safeArea.page_size ?? 'A4'}${safeArea.show_title_block !== false ? ' 且明细表开启' : ''}，且立创 titleBlockData 为空（update_page 不可用）；请勿重试 update_page，直接按当前图幅安全区排布并避开 title_block_bbox${tbBboxStr}。`;
    } else if (isNonA3Page || safeArea.show_title_block === true) {
      pageStateWarning = `当前图页为 ${safeArea.page_size ?? '未知'}，明细表${safeArea.show_title_block === true ? `已开启（请避开 title_block_bbox${tbBboxStr}）` : '已关闭'}；若需切回 A3 并关闭明细表可调用一次 eda_sch_edit(action="update_page")。`;
    }

    return {
      ok: errors.length === 0 || previews.length > 0,
      preview_only: true,
      page: pageCheck.pageName || undefined,
      ...(autoEnlargedSheet ? { auto_enlarged_sheet: autoEnlargedSheet } : {}),
      title_block_ready: titleBlockReady,
      ...(pageStateWarning ? { page_state_warning: pageStateWarning } : {}),
      canvas: safeArea,
      suggested_start: suggestedStart,
      ...(occupancy ? { canvas_occupancy: occupancy } : {}),
      symbols: previews,
      ...(draftPlanSummary ? { draft_plan: draftPlanSummary } : {}),
      ...(draftPriorPayload ? { draft_prior: draftPriorPayload } : {}),
      ...(draftPriorWarning ? { draft_prior_warning: draftPriorWarning } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      tip: autoEnlargedSheet
        ? `【大页已自动设为 ${autoEnlargedSheet}，禁止脑内一次心算全页坐标】请按功能子块每批仅摆放 5~10 颗器件 → 立刻调用 eda_sch_connect 连线并处理告警 → 再按 canvas_occupancy 开下一子块（无需担心 A3 放不下或强依赖 reflow_modules）。`
        : draftPlanSummary
          ? '【Draft+Draft-Judge 蓝图已就绪】请按功能子块每批 5~10 颗逐块落位（可省略 x/y/rotation 继承缓存坐标，也可微调）→ 立刻调 eda_sch_connect 连线（多脚信号网可用 nets，多脚电源/地用 flags.pins）→ 处理完本块再开下一块。'
          : '【按子块快落笔、禁全局脑算】请从 suggested_start 起步，本轮只放第 1 个功能子块（5~10 颗）→ 立刻 eda_sch_connect 连线 → 再按返回的 canvas_occupancy 开下一子块，严禁一口气先放完 20+ 颗再连线！',
    };
  }

  // --- Placement mode: No hard batch/pacing gate (non-blocking aesthetic review reminder only) + dry-run collision blocker ---
  const SOFT_AESTHETIC_BATCH_THRESHOLD = 8;

  // Fetch existing page context + wire count once for align anchors, dry-run collision check, and soft aesthetic reminder
  const [preCtx, preWiresRaw] = await Promise.all([
    collectPageGeometryContext(bridge),
    bridge.callEda('sch_PrimitiveWire.getAll', [], 8000).catch(() => []),
  ]);
  const existingPartCount = preCtx.obstacles.length;
  const existingWireCount = Array.isArray(preWiresRaw) ? preWiresRaw.length : 0;
  const preSafeArea = await computeSheetSafeAreaLive(bridge, preCtx.rawComps, pageCheck.pageInfo);
  const preOccupancy = computeCanvasOccupancy(preCtx.obstacles, preSafeArea);

  const aestheticReviewReminders: string[] = [];
  if (comps.length > SOFT_AESTHETIC_BATCH_THRESHOLD) {
    aestheticReviewReminders.push(
      `本批一次摆放了 ${comps.length} 颗器件（已全量放行）；连线后请结合 Draft-Judge 与渲染图复核版面是否舒展美观、间距是否充裕、无导线穿件或丝印压盖。`,
    );
  }
  if (existingPartCount >= 4 && existingWireCount === 0 && comps.length > 2) {
    aestheticReviewReminders.push(
      `当前页已有 ${existingPartCount} 颗器件尚未连线，继续批量摆件已放行；请尽快连线并复核整体走线美观度与走廊留白。`,
    );
  }

  // Optional `Draft` blueprint adoption when caller omits explicit (x, y) & align:
  // 1) Prefer page-cached `Draft+Draft-Judge` full-page blueprint from `preview_only` (re-legalizing if live obstacles conflict!)
  // 2) Fallback to fresh `Draft` inference on the current batch when cache misses.
  const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
  const cachedDraft = getCachedDraftBlueprint(pageKey);
  const activeDraftNetsForCheck: DraftNetInput[] | undefined =
    input.draft_nets && input.draft_nets.length > 0
      ? input.draft_nets
      : cachedDraft?.normalizedNets;

  let activeComps: PlaceComponentInput[] = comps;
  let placementDraftPrior: DraftLayoutPrior | undefined;
  const adoptedDraftRefs: string[] = [];
  const manualPolarityWarnings: string[] = [];
  const hasAutoPlacedComps = comps.some(
    (c) => !c.align && !(typeof c.x === 'number' && typeof c.y === 'number'),
  );

  // Helper: re-legalize a cached Draft slot against current live obstacles on the 10-unit grid
  const legalizeCachedSlot = (
    slot: DraftPlannedSlot,
    geom: SymbolGeometry | undefined,
    extraBoxes: readonly BBox[],
  ): { x: number; y: number } => {
    const area = preSafeArea.recommended_main_area ?? preSafeArea.drawable_bbox;
    const tb = preSafeArea.show_title_block === false ? undefined : preSafeArea.title_block_bbox;
    const allObs = [...preCtx.obstacles.map((o) => o.fullBBox), ...extraBoxes];
    const overlaps = (b: BBox, pad: number) =>
      (tb ? b.minX - 15 < tb.maxX && b.maxX + 15 > tb.minX && b.minY - 15 < tb.maxY && b.maxY + 15 > tb.minY : false) ||
      allObs.some(
        (o) => b.minX - pad < o.maxX && b.maxX + pad > o.minX && b.minY - pad < o.maxY && b.maxY + pad > o.minY,
      );
    const inArea = (b: BBox) =>
      !area || (b.minX >= area.minX && b.maxX <= area.maxX && b.minY >= area.minY && b.maxY <= area.maxY);
    const makeBox = (cx: number, cy: number): BBox =>
      geom
        ? transformLocalBBox(geom.fullBBox, cx, cy, slot.rotation, false)
        : { minX: cx - 30, minY: cy - 20, maxX: cx + 30, maxY: cy + 20 };

    if (inArea(makeBox(slot.x, slot.y)) && !overlaps(makeBox(slot.x, slot.y), 15)) {
      return { x: slot.x, y: slot.y };
    }
    for (let ring = 1; ring <= 14; ring++) {
      const step = ring * 40;
      const dirs: Array<[number, number]> = [
        [step, 0],
        [0, -step],
        [0, step],
        [-step, 0],
        [step, -step],
        [step, step],
        [-step, -step],
        [-step, step],
      ];
      for (const [ox, oy] of dirs) {
        const cx = snapGrid(slot.x + ox, SCHEMATIC_GRID);
        const cy = snapGrid(slot.y + oy, SCHEMATIC_GRID);
        const b = makeBox(cx, cy);
        if (inArea(b) && !overlaps(b, 15)) return { x: cx, y: cy };
      }
    }
    return { x: slot.x, y: slot.y };
  };

  if (comps.length > 0 && (hasAutoPlacedComps || input.use_draft_prior === true) && input.use_draft_prior !== false) {
    try {
      const autoGeomMap = new Map<string, SymbolGeometry>();
      for (const spec of comps) {
        const ref = str(spec.ref) || '(未命名)';
        const dev = lookupDevice(spec);
        let geom = dev?.geometry;
        if (dev && spec.sub_part && dev.symbolUuid) {
          geom =
            (await getSymbolGeometry(
              bridge,
              dev.symbolUuid,
              dev.symbolLibraryUuid || dev.libraryUuid,
              spec.sub_part,
              [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
            )) ?? geom;
        }
        if (geom) autoGeomMap.set(ref, geom);
      }

      // First try adopting verified slots from the page-cached Draft+Draft-Judge blueprint
      const adoptedBoxes: BBox[] = [];
      let unresolvedAutoCount = 0;
      if (hasAutoPlacedComps && cachedDraft) {
        const liveObstacleByRef = new Map(preCtx.obstacles.map((o) => [o.ref.toUpperCase(), o]));
        activeComps = comps.map((spec) => {
          if (spec.align || (typeof spec.x === 'number' && typeof spec.y === 'number')) return spec;
          const refKey = str(spec.ref).toUpperCase();
          const cachedSlot = cachedDraft.slotByRef.get(refKey);
          if (!cachedSlot) {
            unresolvedAutoCount++;
            return spec;
          }
          // Anchor-follow translation: if this satellite's anchor was already moved on the live canvas
          // (e.g. via `eda_sch_tidy` or `eda_sch_edit`), shift the cached slot by the anchor's delta!
          let effectiveSlot = cachedSlot;
          if (cachedSlot.anchor_ref) {
            const ancKey = cachedSlot.anchor_ref.toUpperCase();
            const origAnc = cachedDraft.slotByRef.get(ancKey);
            const liveAnc = liveObstacleByRef.get(ancKey);
            if (origAnc && liveAnc) {
              const dx = roundHalf(liveAnc.x - origAnc.x);
              const dy = roundHalf(liveAnc.y - origAnc.y);
              if (Math.abs(dx) >= 10 || Math.abs(dy) >= 10) {
                effectiveSlot = {
                  ...cachedSlot,
                  x: snapGrid(cachedSlot.x + dx, SCHEMATIC_GRID),
                  y: snapGrid(cachedSlot.y + dy, SCHEMATIC_GRID),
                };
              }
            }
          }
          const geom = autoGeomMap.get(str(spec.ref));
          const pos = legalizeCachedSlot(effectiveSlot, geom, adoptedBoxes);
          const rot = typeof spec.rotation === 'number' ? spec.rotation : effectiveSlot.rotation;
          adoptedBoxes.push(
            geom
              ? transformLocalBBox(geom.fullBBox, pos.x, pos.y, normalizeRotation90(rot), Boolean(spec.mirror))
              : { minX: pos.x - 30, minY: pos.y - 20, maxX: pos.x + 30, maxY: pos.y + 20 },
          );
          adoptedDraftRefs.push(str(spec.ref));
          return { ...spec, x: pos.x, y: pos.y, rotation: rot };
        });
      } else if (hasAutoPlacedComps) {
        unresolvedAutoCount = comps.filter((c) => !c.align && !(typeof c.x === 'number' && typeof c.y === 'number')).length;
      }

      // Fallback: run fresh Draft advisor on the current batch if any auto-placed parts missed cache or explicitly requested
      if (unresolvedAutoCount > 0 || input.use_draft_prior === true) {
        const autoDraftInputs: DraftComponentInput[] = comps.map((spec) => {
          const ref = str(spec.ref) || '(未命名)';
          const dev = lookupDevice(spec);
          return {
            ref,
            value: spec.value ?? dev?.name,
            libId: dev?.name,
            geometry: autoGeomMap.get(ref),
          };
        });
        const prior = await runDraftAdvisor(autoDraftInputs, activeDraftNetsForCheck);
        if (prior) {
          placementDraftPrior = prior;
          if (unresolvedAutoCount > 0) {
            const startHint = computeSuggestedPreviewStart(preSafeArea, preOccupancy, autoDraftInputs.length);
            const slots = planOrthogonalSlotsFromDraft(prior, preSafeArea, preCtx.obstacles, startHint, autoGeomMap, {
              components: autoDraftInputs,
              nets: activeDraftNetsForCheck,
            });
            const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
            activeComps = activeComps.map((spec) => {
              if (spec.align || (typeof spec.x === 'number' && typeof spec.y === 'number')) return spec;
              const slot = slotByRef.get(str(spec.ref).toUpperCase());
              if (!slot) return spec;
              adoptedDraftRefs.push(str(spec.ref));
              return {
                ...spec,
                x: slot.x,
                y: slot.y,
                rotation: typeof spec.rotation === 'number' ? spec.rotation : slot.rotation,
              };
            });
          }
        }
      }
    } catch {
      // Graceful degradation: fall back to original specs
    }
  }

  // Zero-cost polarity check on any manually placed 2-pin part (catches upside-down VCC/GND before connecting!)
  if (activeDraftNetsForCheck && activeDraftNetsForCheck.length > 0) {
    for (const spec of activeComps) {
      const ref = str(spec.ref);
      if (!ref) continue;
      const dev = lookupDevice(spec);
      const geom = dev?.geometry;
      const rot = typeof spec.rotation === 'number' ? spec.rotation : 0;
      const w = checkManualPlacementPolarity(ref, geom, rot, Boolean(spec.mirror), activeDraftNetsForCheck);
      if (w) manualPolarityWarnings.push(w);
    }
  }

  // Dry-run placement simulation in memory BEFORE mutating the canvas -> block severe overlaps & title-block invasions cleanly!
  if (activeComps.length > 0) {
    const virtualPinMap = new Map<string, PinLocation>(preCtx.pinMap);
    const proposedObstacles: PlacedObstacle[] = [];

    for (const spec of activeComps) {
      const ref = str(spec.ref) || '(未命名)';
      const dev = lookupDevice(spec);
      if (!dev) continue;
      let geom = dev.geometry;
      if (spec.sub_part && dev.symbolUuid) {
        geom =
          (await getSymbolGeometry(
            bridge,
            dev.symbolUuid,
            dev.symbolLibraryUuid || dev.libraryUuid,
            spec.sub_part,
            [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
          )) ?? geom;
      }
      if (!geom) continue;

      const rot = normalizeRotation90(typeof spec.rotation === 'number' ? spec.rotation : 0);
      const mirror = Boolean(spec.mirror);
      let vx: number | undefined;
      let vy: number | undefined;

      if (spec.align) {
        const targetPin = lookupPinInMap(virtualPinMap, spec.align.to);
        const localPin = findLocalPinInGeom(geom, spec.align.my_pin);
        if (targetPin && localPin) {
          const myPinRot = normalizeRotation90(
            (mirror && (localPin.rotation === 0 || localPin.rotation === 180)
              ? (localPin.rotation + 180) % 360
              : localPin.rotation) + rot,
          );
          const desired = computeAlignDesiredPin(targetPin, spec.align, myPinRot);
          const solved = solveOriginForPinAlign(
            localPin.x,
            localPin.y,
            desired.x,
            desired.y,
            rot,
            mirror,
          );
          vx = solved.x;
          vy = solved.y;
        }
      } else if (typeof spec.x === 'number' && typeof spec.y === 'number') {
        const snapped = snapOriginToPinGrid(
          snapGrid(spec.x, SCHEMATIC_GRID),
          snapGrid(spec.y, SCHEMATIC_GRID),
          geom,
          rot,
          mirror,
          SCHEMATIC_GRID,
        );
        vx = snapped.x;
        vy = snapped.y;
      }

      if (vx === undefined || vy === undefined) continue;

      proposedObstacles.push({
        ref,
        primitiveId: `virtual-${ref}`,
        x: vx,
        y: vy,
        rotation: rot,
        mirror,
        bodyBBox: transformLocalBBox(geom.bodyBBox, vx, vy, rot, mirror),
        fullBBox: transformLocalBBox(geom.fullBBox, vx, vy, rot, mirror),
        pinCount: geom.pins.length,
      });

      const vPins: PinLocation[] = geom.pins.map((p) => {
        const wp = transformLocalPoint(p.x, p.y, vx!, vy!, rot, mirror);
        const mirroredLocalRot =
          mirror && (p.rotation === 0 || p.rotation === 180)
            ? (p.rotation + 180) % 360
            : p.rotation;
        return {
          designator: ref,
          primitiveId: `virtual-${ref}`,
          pinNumber: p.pinNumber,
          pinName: p.pinName,
          x: wp.x,
          y: wp.y,
          rotation: normalizeRotation90(mirroredLocalRot + rot),
        };
      });
      registerPinsInMap(virtualPinMap, vPins);
    }

    const hardCollisions = checkHardPlacementCollisions(preCtx.obstacles, proposedObstacles, preSafeArea);
    // Also block placing a new component body directly on top of an existing wire (e.g. D3 straddling VBUS!)
    if (Array.isArray(preWiresRaw) && preWiresRaw.length > 0) {
      const existingWireSegs: Array<[Point2D, Point2D]> = [];
      for (const rw of preWiresRaw as Array<Record<string, unknown>>) {
        for (const seg of extractRawWireSegments(rw.line)) {
          existingWireSegs.push(seg);
        }
      }
      if (existingWireSegs.length > 0) {
        for (const prop of proposedObstacles) {
          const hit = existingWireSegs.find(([wa, wb]) => segmentIntersectsRect(wa, wb, prop.bodyBBox));
          if (hit) {
            hardCollisions.push(
              `压在已有导线上: ${prop.ref} 本体 [${prop.bodyBBox.minX}..${prop.bodyBBox.maxX}, ${prop.bodyBBox.minY}..${prop.bodyBBox.maxY}] 压住了现有导线 (${hit[0].x},${hit[0].y})->(${hit[1].x},${hit[1].y})！请将器件错开至少 20~40 单位以避开导线通道`,
            );
          }
        }
      }
    }
    if (hardCollisions.length > 0) {
      return {
        ok: false,
        blocked_by_collision: true,
        collisions: hardCollisions,
        canvas: preSafeArea,
        ...(preOccupancy ? { canvas_occupancy: preOccupancy } : {}),
        error:
          '写前碰撞预检未通过，已拦截本次写入（画布未被修改）。原理图画布免费，请根据 collisions 大方拉开间距（大器件净空 >= 120~180、避开标题栏）或改用 align / canvas_occupancy 推荐起点后重试！',
      };
    }
  }

  // Identify which designators are referenced by `align.to` for in-batch chained pin readbacks
  const alignTargetRefs = new Set<string>();
  for (const s of activeComps) {
    if (s.align?.to) {
      const parsed = parsePinRef(s.align.to);
      if (parsed) alignTargetRefs.add(parsed.designator);
    }
  }

  const sessionPinMap = new Map<string, PinLocation>(preCtx.pinMap);
  const knownPartPids = new Set<string>(
    preCtx.rawComps.map((c) => str(c.primitiveId)).filter(Boolean),
  );

  const placed: PlacedItemResult[] = [];
  const placedPinCache = new Map<string, PinLocation[]>();
  const placedGeomMap = new Map<string, SymbolGeometry>();
  const placedMetaMap = new Map<string, { x: number; y: number; rotation: number; mirror: boolean }>();
  const errors: string[] = [...lcscRpcErrors];
  const valueNotices: string[] = [];

  for (const spec of activeComps) {
    const ref = str(spec.ref);
    const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
    const rotation = normalizeRotation90(typeof spec.rotation === 'number' ? spec.rotation : 0);
    const mirror = Boolean(spec.mirror);
    const dnp = Boolean(spec.dnp);
    const addIntoBom = !dnp;
    const addIntoPcb = spec.add_into_pcb !== false;

    const dev = lookupDevice(spec);
    if (!dev) {
      errors.push(
        `${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}, eda_device_uuid=${spec.eda_device_uuid ?? '无'}）`,
      );
      continue;
    }

    const subPartsForPlace =
      spec.sub_part && dev.symbolUuid
        ? await discoverSymbolSubParts(bridge, dev.symbolUuid, dev.symbolLibraryUuid || dev.libraryUuid, [
            dev.libraryUuid,
          ])
        : [];
    const resolvedSubPart = resolveSubPartShorthand(spec.sub_part, subPartsForPlace, dev.name);
    let geom = dev.geometry;
    if (resolvedSubPart && dev.symbolUuid) {
      geom =
        (await getSymbolGeometry(
          bridge,
          dev.symbolUuid,
          dev.symbolLibraryUuid || dev.libraryUuid,
          resolvedSubPart,
          [dev.libraryUuid, LCSC_SYSTEM_LIBRARY_UUID],
        )) ?? geom;
    }

    let x: number;
    let y: number;
    let desiredAlignPin: { myPin: string; x: number; y: number } | undefined;
    let explicitRequestedXY: [number, number] | undefined;
    let explicitSnapDelta: [number, number] | undefined;
    let explicitSnapReason: string | undefined;

    if (spec.align) {
      const targetPin = lookupPinInMap(sessionPinMap, spec.align.to);
      if (!targetPin) {
        errors.push(
          `${ref || lcsc}: align.to "${spec.align.to}" 未找到目标引脚（请确保目标器件已摆在画布上或位于本批次更靠前位置）`,
        );
        continue;
      }
      const localPin = findLocalPinInGeom(geom, spec.align.my_pin);
      const myPinRot = localPin
        ? normalizeRotation90(
            (mirror && (localPin.rotation === 0 || localPin.rotation === 180)
              ? (localPin.rotation + 180) % 360
              : localPin.rotation) + rotation,
          )
        : undefined;
      const desired = computeAlignDesiredPin(targetPin, spec.align, myPinRot);
      const desiredX = desired.x;
      const desiredY = desired.y;
      desiredAlignPin = { myPin: spec.align.my_pin, x: desiredX, y: desiredY };

      if (localPin) {
        const solved = solveOriginForPinAlign(localPin.x, localPin.y, desiredX, desiredY, rotation, mirror);
        x = solved.x;
        y = solved.y;
      } else {
        // Fallback: place at desired point, then closed-loop pin readback corrects exact offset
        x = desiredX;
        y = desiredY;
      }
    } else if (typeof spec.x === 'number' && typeof spec.y === 'number') {
      const reqX = roundHalf(spec.x);
      const reqY = roundHalf(spec.y);
      if (geom) {
        // Pass raw (roundHalf) origin directly to snapOriginToPinGrid so already-pin-snapped
        // half-grid origins (e.g. x=225 for a 5-mil-offset symbol) are 100% idempotent instead of drifting +10!
        const snapped = snapOriginToPinGrid(
          reqX,
          reqY,
          geom,
          rotation,
          mirror,
          SCHEMATIC_GRID,
        );
        x = snapped.x;
        y = snapped.y;
        if (Math.abs(x - reqX) > 0.01 || Math.abs(y - reqY) > 0.01) {
          explicitRequestedXY = [reqX, reqY];
          explicitSnapDelta = [roundHalf(x - reqX), roundHalf(y - reqY)];
          explicitSnapReason = `半格符号原点吸附：已从 (${reqX},${reqY}) 调整为 (${x},${y}) 以使全部引脚落于 10 格交点`;
        }
      } else {
        x = snapGrid(spec.x, SCHEMATIC_GRID);
        y = snapGrid(spec.y, SCHEMATIC_GRID);
        if (Math.abs(x - reqX) > 0.01 || Math.abs(y - reqY) > 0.01) {
          explicitRequestedXY = [reqX, reqY];
          explicitSnapDelta = [roundHalf(x - reqX), roundHalf(y - reqY)];
          explicitSnapReason = `10 格栅格吸附：已从 (${reqX},${reqY}) 调整为 (${x},${y})`;
        }
      }
    } else {
      errors.push(`${ref || lcsc}: 必须提供坐标 (x, y) 或对齐参数 align`);
      continue;
    }

    try {
      // EasyEDA Pro SDK quirk (empirically verified on live EasyEDA Pro):
      // sch_PrimitiveComponent.create(..., rot) takes CLOCKWISE degrees (so create(270) stores c.rotation=90
      // and create(90) stores c.rotation=270), whereas getAll().rotation, modify({ rotation }), and our CCW
      // geometry engine are all COUNTER-CLOCKWISE in +Y-up schematic coordinates.
      const edaCreateRotation = normalizeRotation90((360 - rotation) % 360);
      let created: Record<string, unknown> | undefined;
      try {
        created = (await bridge.callEda(
          'sch_PrimitiveComponent.create',
          [
            dev.rawDeviceItem ?? { uuid: dev.uuid, libraryUuid: dev.libraryUuid },
            x,
            y,
            resolvedSubPart || undefined,
            edaCreateRotation,
            mirror,
            addIntoBom,
            addIntoPcb,
          ],
          25000,
        )) as Record<string, unknown> | undefined;
      } catch (createErr) {
        const msg = createErr instanceof Error ? createErr.message : String(createErr);
        // Large symbols (e.g. 64-pin MCUs) can finish rendering slightly after CLI invoke times out,
        // leaving an unnamed `U?` ghost at (x, y) that blocks retries. Check the canvas and adopt it!
        if (/REQUEST_TIMEOUT|timed\s*out|超时/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 400));
          const afterRaw = await fetchAllSchematicComponents(bridge, { types: ['part'] }).catch(() => undefined);
          if (Array.isArray(afterRaw)) {
            const ghost = afterRaw.find((c) => {
              if (str(c.componentType).toLowerCase() !== 'part') return false;
              const cpid = str(c.primitiveId);
              if (!cpid || knownPartPids.has(cpid)) return false;
              const cx = Number(c.x ?? NaN);
              const cy = Number(c.y ?? NaN);
              const nearPos = Number.isFinite(cx) && Number.isFinite(cy) && Math.abs(cx - x) <= 20 && Math.abs(cy - y) <= 20;
              const compUuid =
                c.component && typeof c.component === 'object'
                  ? str((c.component as Record<string, unknown>).uuid)
                  : '';
              const sameDev = Boolean(compUuid && compUuid === dev.uuid);
              const rawDes = str(c.designator);
              const looksUnnamed = !rawDes || rawDes.includes('?') || rawDes.toUpperCase() === ref.toUpperCase();
              return nearPos && (sameDev || looksUnnamed);
            });
            if (ghost) {
              created = ghost;
            }
          }
        }
        if (!created) {
          throw createErr;
        }
      }

      const pid = str(created?.primitiveId);
      if (!pid) {
        errors.push(`${ref}: sch_PrimitiveComponent.create 未返回 primitiveId`);
        continue;
      }
      knownPartPids.add(pid);

      // Self-heal if a future EasyEDA SDK release or mock bridge interprets create() as CCW directly
      if (
        typeof created?.rotation === 'number' &&
        normalizeRotation90(Number(created.rotation)) !== rotation
      ) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation }], 8000);
      }

      const finalRef = ref || str(created?.designator) || pid;

      // Separate modify calls for designator & Value to avoid EasyEDA cmdKey quirk.
      // Guardrail: when placing an LCSC/library device that ALREADY carries a canonical short `Value`
      // (e.g. "100nF", "10uF", "5.1kΩ"), preserve the library's official Value unless `force_value: true`
      // — overwriting it with spec-bloated strings like "100nF 50V X7R" triggers EasyEDA ATTRMATCHCODE
      // DRC warnings AND causes wide silkscreen text overlaps across neighboring passives.
      if (ref) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: ref }], 8000);
      }
      if (spec.value?.trim()) {
        const libDefaultVal = dev.defaultValue || extractDeviceDefaultValue(created);
        if (libDefaultVal && !spec.force_value) {
          if (spec.value.trim() !== libDefaultVal) {
            valueNotices.push(
              `${finalRef}: 保留嘉立创库规范短值 "${libDefaultVal}"（未覆写 "${spec.value.trim()}"，防叠字及 ATTRMATCHCODE 警告；确需强改可传 force_value:true）`,
            );
          }
        } else {
          const valToWrite = spec.force_value
            ? spec.value.trim()
            : sanitizePassiveDisplayValue(finalRef, spec.value.trim());
          try {
            await bridge.callEda(
              'sch_PrimitiveComponent.modify',
              [pid, { otherProperty: { Value: valToWrite } }],
              8000,
            );
          } catch {
            // Non-fatal
          }
        }
      }

      // Passive display name hygiene: replace LCSC library's `={制造商编号}` / raw MPN display
      // (e.g. `0402WGF5101TCE`, `0603WAF1001T5E`, `BLM18AG221SN1D`) with a concise electrical value
      // (`={Value}` / `={阻值}` / `5.1kΩ` / `220Ω@100MHz`) while leaving BOM/supplier/MPN untouched.
      const passiveDisplayName = resolvePassiveDisplayName(finalRef, created, dev, spec.value);
      if (passiveDisplayName) {
        try {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { name: passiveDisplayName }], 8000);
        } catch {
          // Non-fatal
        }
      }

      // Immediately read back pins if this component used `align` (closed-loop 0-error check)
      // OR if a subsequent component in this batch aligns to this component.
      const needsImmediatePins = Boolean(desiredAlignPin) || alignTargetRefs.has(finalRef.toUpperCase());
      if (needsImmediatePins) {
        let actualPins = await fetchPinsForPrimitive(bridge, pid, finalRef);
        if (desiredAlignPin) {
          const hit = findPlacedPin(actualPins, desiredAlignPin.myPin);
          if (hit) {
            const dx = roundHalf(desiredAlignPin.x - hit.x);
            const dy = roundHalf(desiredAlignPin.y - hit.y);
            if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
              x = roundHalf(x + dx);
              y = roundHalf(y + dy);
              await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { x, y }], 8000);
              actualPins = await fetchPinsForPrimitive(bridge, pid, finalRef);
            }
          } else {
            errors.push(`${finalRef}: align.my_pin "${desiredAlignPin.myPin}" 未匹配到实际引脚，已按近似坐标放置`);
          }
        }
        placedPinCache.set(pid, actualPins);
        registerPinsInMap(sessionPinMap, actualPins);
      }

      if (geom) placedGeomMap.set(pid, geom);
      placedMetaMap.set(pid, { x, y, rotation, mirror });

      placed.push({
        ref: finalRef,
        ...(lcsc ? { lcsc } : {}),
        primitive_id: pid,
        x,
        y,
        rotation,
        ...(explicitRequestedXY && !adoptedDraftRefs.includes(ref)
          ? {
              requested_xy: explicitRequestedXY,
              snapped_delta: explicitSnapDelta,
              snap_reason: explicitSnapReason,
            }
          : {}),
        ...(dnp ? { dnp: true } : {}),
        pins: [],
      });
    } catch (err) {
      errors.push(`${ref || lcsc}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Batch-read remaining pins in parallel
  await Promise.all(
    placed.map(async (item) => {
      const pins =
        placedPinCache.get(item.primitive_id) ??
        (await fetchPinsForPrimitive(bridge, item.primitive_id, item.ref));
      placedPinCache.set(item.primitive_id, pins);
      item.pins = pins.map(formatCompactPin);

      const geom = placedGeomMap.get(item.primitive_id);
      const meta = placedMetaMap.get(item.primitive_id);
      const box =
        geom && meta
          ? transformLocalBBox(geom.fullBBox, meta.x, meta.y, meta.rotation, meta.mirror)
          : inferBBoxesFromPins(item.x, item.y, pins).fullBBox;
      item.bbox = [box.minX, box.minY, box.maxX, box.maxY];
    }),
  );

  // Draw optional module framing box (supports explicit coords, auto_fit on current batch, OR auto_fit on existing `refs`!)
  let regionRectId: string | undefined;
  let regionTitleId: string | undefined;
  let regionDescId: string | undefined;
  const replacedRectIds: string[] = [];
  const replacedTextIds: string[] = [];
  if (input.region_box) {
    const rb = input.region_box;
    let rx: number | undefined = typeof rb.x === 'number' ? snapGrid(rb.x, 5) : undefined;
    let ry: number | undefined = typeof rb.y === 'number' ? snapGrid(rb.y, 5) : undefined;
    let rw: number | undefined = typeof rb.width === 'number' ? Math.max(40, snapGrid(rb.width, 5)) : undefined;
    let rh: number | undefined = typeof rb.height === 'number' ? Math.max(40, snapGrid(rb.height, 5)) : undefined;

    if (rb.auto_fit || rx === undefined || ry === undefined || rw === undefined || rh === undefined) {
      const excludeSet = new Set(
        (Array.isArray(rb.exclude_refs) ? rb.exclude_refs : [])
          .map((r) => r.trim().toUpperCase())
          .filter(Boolean),
      );
      const obsByRef = new Map<string, BBox>();
      for (const o of preCtx.obstacles) {
        obsByRef.set(o.ref.toUpperCase(), o.fullBBox);
      }
      for (const p of placed) {
        if (p.bbox) {
          obsByRef.set(p.ref.toUpperCase(), { minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
        }
      }

      const targetRefSet = new Set<string>();
      const targetBoxes: BBox[] = [];
      if (Array.isArray(rb.refs) && rb.refs.length > 0) {
        for (const rawR of rb.refs) {
          const r = rawR.trim().toUpperCase();
          if (!r || excludeSet.has(r)) continue;
          const b = obsByRef.get(r);
          if (b) {
            targetRefSet.add(r);
            targetBoxes.push(b);
          }
        }
      }
      if (targetBoxes.length === 0) {
        for (const p of placed) {
          const r = p.ref.toUpperCase();
          if (excludeSet.has(r)) continue;
          if (p.bbox) {
            targetRefSet.add(r);
            targetBoxes.push({ minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
          }
        }
      }

      const union = mergeBBoxes(targetBoxes);
      if (union) {
        // Gather exact pin coordinates for target refs vs foreign refs so we ONLY fold in wires, flags & ports
        // that belong to `targetRefSet` (never swallowing a neighboring module's flags/ports like the colon LEDs!).
        const targetPinPts: Point2D[] = [];
        const foreignPinPts: Point2D[] = [];
        for (const p of preCtx.allPins) {
          const r = p.designator.toUpperCase();
          if (targetRefSet.has(r)) targetPinPts.push({ x: p.x, y: p.y });
          else foreignPinPts.push({ x: p.x, y: p.y });
        }
        for (const item of placed) {
          const r = item.ref.toUpperCase();
          const pins = placedPinCache.get(item.primitive_id) ?? [];
          for (const p of pins) {
            if (targetRefSet.has(r)) targetPinPts.push({ x: p.x, y: p.y });
            else foreignPinPts.push({ x: p.x, y: p.y });
          }
        }

        const ptNear = (pt: Point2D, list: Point2D[], tol = 1.0) =>
          list.some((q) => Math.abs(pt.x - q.x) <= tol && Math.abs(pt.y - q.y) <= tol);
        const segHitsList = (segs: Array<[Point2D, Point2D]>, list: Point2D[], tol = 1.0) =>
          list.some((pt) => segs.some(([a, b]) => pointOnSegment(pt, a, b, tol)));

        // Include live canvas wires belonging solely to `targetRefSet` (propagate along bends stopping at foreign pins)
        let visualUnion: BBox = { ...union };
        const ownedWireSegs: Array<[Point2D, Point2D]> = [];
        try {
          const liveWires = await fetchAllSchematicWires(bridge).catch(() => []);
          const wireList = (Array.isArray(liveWires) ? liveWires : [])
            .map((w) => extractRawWireSegments(w.line))
            .filter((segs) => segs.length > 0);
          const ownedIdx = new Set<number>();
          for (let i = 0; i < wireList.length; i++) {
            const segs = wireList[i];
            if (segHitsList(segs, targetPinPts) && !segHitsList(segs, foreignPinPts)) {
              ownedIdx.add(i);
            }
          }
          let grown = true;
          while (grown) {
            grown = false;
            const frontier: Point2D[] = [];
            for (const i of ownedIdx) {
              for (const [a, b] of wireList[i]) {
                if (!ptNear(a, foreignPinPts)) frontier.push(a);
                if (!ptNear(b, foreignPinPts)) frontier.push(b);
              }
            }
            if (frontier.length === 0) break;
            for (let i = 0; i < wireList.length; i++) {
              if (ownedIdx.has(i)) continue;
              const segs = wireList[i];
              if (segHitsList(segs, foreignPinPts)) continue;
              if (segHitsList(segs, frontier)) {
                ownedIdx.add(i);
                grown = true;
              }
            }
          }
          for (const i of ownedIdx) {
            for (const seg of wireList[i]) {
              ownedWireSegs.push(seg);
              const sbox: BBox = {
                minX: Math.min(seg[0].x, seg[1].x),
                minY: Math.min(seg[0].y, seg[1].y),
                maxX: Math.max(seg[0].x, seg[1].x),
                maxY: Math.max(seg[0].y, seg[1].y),
              };
              visualUnion = mergeBBoxes([visualUnion, sbox]) ?? visualUnion;
            }
          }
        } catch {
          // Non-fatal: continue with parts + flags/ports union
        }

        // Fold in ONLY netflags/netports attached to `targetRefSet` (via pins or owned wires, or strictly closer
        // to target parts than any foreign part within 65 units) using real symbol+label bounding boxes!
        const foreignBoxes: BBox[] = [];
        const excludedBoxes: BBox[] = [];
        for (const [r, b] of obsByRef.entries()) {
          if (targetRefSet.has(r)) continue;
          foreignBoxes.push(b);
          if (excludeSet.has(r)) excludedBoxes.push(b);
        }
        const distPtToBox = (pt: Point2D, b: BBox): number => {
          const dx = Math.max(b.minX - pt.x, 0, pt.x - b.maxX);
          const dy = Math.max(b.minY - pt.y, 0, pt.y - b.maxY);
          return Math.hypot(dx, dy);
        };

        const liveCompsForBox =
          placed.length > 0
            ? await fetchAllSchematicComponents(bridge, { types: ['netflag', 'netport'] }).catch(() => preCtx.rawComps)
            : preCtx.rawComps;
        for (const raw of liveCompsForBox) {
          const cType = str(raw.componentType).toLowerCase();
          if (cType !== 'netflag' && cType !== 'netport') continue;
          const fx = Number(raw.x);
          const fy = Number(raw.y);
          if (!Number.isFinite(fx) || !Number.isFinite(fy)) continue;
          const pt: Point2D = { x: roundHalf(fx), y: roundHalf(fy) };
          if (ptNear(pt, foreignPinPts)) continue;
          const attachedToOwned =
            ptNear(pt, targetPinPts) ||
            ownedWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0));
          let belongsToTarget = attachedToOwned;
          if (!belongsToTarget && ownedWireSegs.length === 0) {
            const dTarget = Math.min(...targetBoxes.map((b) => distPtToBox(pt, b)));
            const dForeign =
              foreignBoxes.length > 0 ? Math.min(...foreignBoxes.map((b) => distPtToBox(pt, b))) : Infinity;
            if (dTarget <= 65 && dTarget + 5 < dForeign) {
              belongsToTarget = true;
            }
          }
          if (!belongsToTarget) continue;

          const rot = normalizeRotation90(Number(raw.rotation ?? 0));
          const netName = str(raw.net) || str(raw.name);
          let fbox: BBox;
          if (cType === 'netport') {
            const subComp =
              raw.component && typeof raw.component === 'object'
                ? (raw.component as Record<string, unknown>)
                : undefined;
            const compName = str(subComp?.name || raw.name);
            const pDir = inferPortWireDir(compName, rot);
            fbox = estimatePortBBox(pDir, pt.x, pt.y, netPortDeviceHidesName(compName) ? undefined : netName);
          } else {
            const railKind = classifyPowerOrGroundNet(netName) ?? 'GND';
            fbox = estimateFlagBBox(railKind, pt.x, pt.y, rot, netName);
          }
          visualUnion = mergeBBoxes([visualUnion, fbox]) ?? visualUnion;
        }

        const margin = typeof rb.margin === 'number' && Number.isFinite(rb.margin) ? Math.max(20, rb.margin) : 45;
        const flagPad = 20;
        let minXBound = Math.min(union.minX - margin, visualUnion.minX - flagPad);
        let minYBound = Math.min(union.minY - margin, visualUnion.minY - flagPad);
        let maxXBound = Math.max(union.maxX + margin, visualUnion.maxX + flagPad);
        let maxYBound = Math.max(union.maxY + margin, visualUnion.maxY + flagPad);

        // Trim padding margins away from any explicitly excluded refs (and prevent unnecessary overlap!)
        const clampBoxes = excludedBoxes.length > 0 ? excludedBoxes : [];
        for (const eb of clampBoxes) {
          const yOverlaps = eb.maxY > minYBound && eb.minY < maxYBound;
          const xOverlaps = eb.maxX > minXBound && eb.minX < maxXBound;
          if (yOverlaps && eb.minX >= visualUnion.maxX + 10 && maxXBound > eb.minX - 10) {
            maxXBound = Math.max(visualUnion.maxX + 10, eb.minX - 10);
          }
          if (yOverlaps && eb.maxX <= visualUnion.minX - 10 && minXBound < eb.maxX + 10) {
            minXBound = Math.min(visualUnion.minX - 10, eb.maxX + 10);
          }
          if (xOverlaps && eb.minY >= visualUnion.maxY + 10 && maxYBound > eb.minY - 10) {
            maxYBound = Math.max(visualUnion.maxY + 10, eb.minY - 10);
          }
          if (xOverlaps && eb.maxY <= visualUnion.minY - 10 && minYBound < eb.maxY + 10) {
            minYBound = Math.min(visualUnion.minY - 10, eb.maxY + 10);
          }
        }

        rx = snapGrid(minXBound, 10);
        ry = snapGrid(maxYBound, 10); // EasyEDA sch_PrimitiveRectangle expects topLeftY (maxY)
        rw = Math.max(80, snapGrid(maxXBound - rx, 10));
        rh = Math.max(80, snapGrid(ry - snapGrid(minYBound, 10), 10));
      }
    }

    if (rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined) {
      try {
        if (rb.replace === true) {
          const newBox: BBox = {
            minX: rx,
            minY: roundHalf(ry - rh),
            maxX: roundHalf(rx + rw),
            maxY: ry,
          };
          const reqTitle = rb.title?.trim() ?? '';
          const [rawRectsRes, rawTextsRes] = await Promise.all([
            bridge.callEda('sch_PrimitiveRectangle.getAll', [], 8000).catch(() => []),
            bridge.callEda('sch_PrimitiveText.getAll', [], 8000).catch(() => []),
          ]);
          const existingRects = Array.isArray(rawRectsRes)
            ? (rawRectsRes as Array<Record<string, unknown>>)
            : [];
          const existingTexts = (Array.isArray(rawTextsRes) ? (rawTextsRes as Array<Record<string, unknown>>) : [])
            .map((t) => ({
              id: str(t.primitiveId),
              content: (str(t.content) || str(t.text)).trim(),
              x: Number(t.x),
              y: Number(t.y),
            }))
            .filter((t) => Boolean(t.id) && Number.isFinite(t.x) && Number.isFinite(t.y));

          const rectIdsToDel = new Set<string>();
          const textIdsToDel = new Set<string>();
          for (const r of existingRects) {
            const rid = str(r.primitiveId);
            const rtx = Number(r.topLeftX);
            const rty = Number(r.topLeftY);
            const rrw = Number(r.width);
            const rrh = Number(r.height);
            if (!rid || !Number.isFinite(rtx) || !Number.isFinite(rty) || !Number.isFinite(rrw) || !Number.isFinite(rrh)) {
              continue;
            }
            const rBox: BBox = {
              minX: roundHalf(rtx),
              minY: roundHalf(rty - rrh),
              maxX: roundHalf(rtx + rrw),
              maxY: roundHalf(rty),
            };
            const headerTexts = existingTexts.filter(
              (t) =>
                t.x >= rBox.minX - 10 &&
                t.x <= rBox.maxX &&
                t.y >= rBox.maxY - 5 &&
                t.y <= rBox.maxY + 42,
            );
            const overlapsTarget = bboxesOverlap(rBox, newBox, false);
            const sameTitle =
              Boolean(reqTitle) && headerTexts.some((t) => t.content === reqTitle);
            if (overlapsTarget || sameTitle) {
              rectIdsToDel.add(rid);
              for (const ht of headerTexts) textIdsToDel.add(ht.id);
            }
          }
          if (rectIdsToDel.size > 0) {
            const ids = Array.from(rectIdsToDel);
            await bridge.callEda('sch_PrimitiveRectangle.delete', [ids], 8000).catch(() => {});
            replacedRectIds.push(...ids);
          }
          if (textIdsToDel.size > 0) {
            const ids = Array.from(textIdsToDel);
            await bridge.callEda('sch_PrimitiveText.delete', [ids], 8000).catch(() => {});
            replacedTextIds.push(...ids);
          }
        }
        const rect = (await bridge.callEda(
          'sch_PrimitiveRectangle.create',
          [rx, ry, rw, rh, 0, 0, rb.color || '#2563EB', 'none', 1, 1],
          8000,
        )) as Record<string, unknown> | undefined;
        regionRectId = str(rect?.primitiveId) || undefined;
        const hasDesc = Boolean(rb.description?.trim());
        // Fixed clean spacing above the top border line `ry` so title/description never touch the dashed frame
        if (rb.title?.trim()) {
          const titleY = hasDesc ? ry + 30 : ry + 14;
          const txt = (await bridge.callEda(
            'sch_PrimitiveText.create',
            [rx + 10, titleY, rb.title.trim(), 0, rb.color || '#2563EB', null, 12, true],
            8000,
          )) as Record<string, unknown> | undefined;
          regionTitleId = str(txt?.primitiveId) || undefined;
        }
        if (hasDesc) {
          const descTxt = (await bridge.callEda(
            'sch_PrimitiveText.create',
            [rx + 10, ry + 12, rb.description!.trim(), 0, '#475569', null, 9, false],
            8000,
          )) as Record<string, unknown> | undefined;
          regionDescId = str(descTxt?.primitiveId) || undefined;
        }
      } catch (err) {
        errors.push(`region_box: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const noteIds: string[] = [];
  const placedNotes: Array<{ x: number; y: number; text: string }> = [];
  if (Array.isArray(input.notes)) {
    for (const n of input.notes) {
      if (!n.text?.trim()) continue;
      const nx = snapGrid(n.x, 5);
      const ny = snapGrid(n.y, 5);
      try {
        const txt = (await bridge.callEda(
          'sch_PrimitiveText.create',
          [nx, ny, n.text.trim(), 0, n.color || null],
          8000,
        )) as Record<string, unknown> | undefined;
        const tid = str(txt?.primitiveId);
        if (tid) noteIds.push(tid);
        placedNotes.push({ x: nx, y: ny, text: n.text.trim() });
      } catch (err) {
        errors.push(`note "${n.text.slice(0, 20)}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Run lightweight layout collision & sheet-boundary check + occupancy guidance on the updated page
  let layoutWarnings: string[] = [];
  let safeArea = undefined;
  let canvasOccupancy: CanvasOccupancySummary | undefined = undefined;
  try {
    const pageCtx = await collectPageGeometryContext(bridge);
    safeArea = await computeSheetSafeAreaLive(bridge, pageCtx.rawComps, pageCheck.pageInfo);
    const focusRefs = new Set(placed.map((p) => p.ref));
    layoutWarnings = analyzeLayoutCollisions(pageCtx.obstacles, safeArea, placedNotes, focusRefs);
    canvasOccupancy = computeCanvasOccupancy(pageCtx.obstacles, safeArea);
  } catch {
    // Non-fatal
  }

  if (manualPolarityWarnings.length > 0) {
    layoutWarnings = [...manualPolarityWarnings, ...layoutWarnings];
  }

  clearNetlistCache();

  return {
    ok: errors.length === 0 || placed.length > 0,
    page: pageCheck.pageName || undefined,
    placed_count: placed.length,
    placed,
    ...(adoptedDraftRefs.length > 0 ? { adopted_draft_slots: Array.from(new Set(adoptedDraftRefs)) } : {}),
    ...(regionRectId ? { region_rect_id: regionRectId } : {}),
    ...(regionTitleId ? { region_title_id: regionTitleId } : {}),
    ...(regionDescId ? { region_description_id: regionDescId } : {}),
    ...(replacedRectIds.length > 0 ? { replaced_rect_ids: replacedRectIds } : {}),
    ...(replacedTextIds.length > 0 ? { replaced_text_ids: replacedTextIds } : {}),
    ...(noteIds.length > 0 ? { note_ids: noteIds } : {}),
    ...(canvasOccupancy ? { canvas_occupancy: canvasOccupancy } : {}),
    ...(placementDraftPrior ? { draft_prior: placementDraftPrior } : {}),
    ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
    ...(aestheticReviewReminders.length > 0
      ? { aesthetic_review_reminder: aestheticReviewReminders.join(' ') }
      : {}),
    ...(valueNotices.length > 0 ? { value_notices: valueNotices } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ============================================================================
// 2. eda_sch_connect: Obstacle-aware orthogonal wires + multi-pin bus trunk flags/ports
// ============================================================================

export interface WireSpecInput {
  from: string;
  to: string;
  net?: string;
  /** Optional override for displaying the blue wire net name on this wire (default: false — all wires render as clean unnamed green wires; net names live on NetPort/NetFlag symbols unless explicitly set true). */
  show_label?: boolean;
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface FlagSpecInput {
  /** Single pin ref, e.g. 'U1.2' */
  pin?: string;
  /** Multiple pins to bus-trunk together with ONE shared Power/GND/NET symbol, e.g. ['J1.1','J1.2','J1.3','J1.4','J1.B1A12'] */
  pins?: string[];
  /** Explicit coordinate anchor `"x,y"` (places the power/ground symbol directly at `(x,y)`, default `stub=0`) */
  at?: string;
  /** Existing wire primitiveId to tap onto (places the symbol on the midpoint of that wire's longest segment, default `stub=0`) */
  on_wire?: string;
  net: string;
  type?: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  stub?: number;
  /** Optional vertical L-bend after horizontal stub (+Y upward for VCC/top GND, -Y downward for GND), e.g. -50 or 40 */
  bend_y?: number;
  /** Explicit forced symbol orientation ('up' | 'down' | 'left' | 'right'); strictly honored without auto-override! */
  orientation?: 'up' | 'down' | 'left' | 'right';
  rotation?: number;
}

function orientationToWireDir(o?: string): 0 | 90 | 180 | 270 | undefined {
  const k = typeof o === 'string' ? o.trim().toLowerCase() : '';
  if (k === 'right') return 0;
  if (k === 'up') return 90;
  if (k === 'left') return 180;
  if (k === 'down') return 270;
  return undefined;
}

export interface PortSpecInput {
  /** Single pin ref */
  pin?: string;
  /** Multiple pins sharing one trunk & port */
  pins?: string[];
  net: string;
  dir?: 'IN' | 'OUT' | 'BI';
  stub?: number;
  rotation?: number;
}

export interface SignalNetSpecInput {
  /** Optional signal net name (e.g. 'CC1', 'I2C_SDA'); omitted for unnamed local multi-pin nets */
  net?: string;
  /** Optional override for displaying the blue wire net name on this wire (default: false — all wires render as clean unnamed green wires unless explicitly set true). */
  show_label?: boolean;
  /** 2+ pin refs (or coordinate endpoints) to connect into one shared trunk & T-junction net */
  pins: string[];
}

/**
 * Decide whether a physical wire should automatically display its blue net-name text on the canvas.
 * Policy: ALL wires default to unnamed clean green lines (`false`). Network identity is conveyed by
 * `NetPort` / `NetFlag` symbols; callers that genuinely need an on-wire label must pass `show_label: true`.
 */
export function shouldAutoLabelLocalDirectNet(_netName: string): boolean {
  return false;
}

export interface ConnectSchematicInput {
  target_page?: string;
  wires?: WireSpecInput[];
  /** Declarative multi-pin signal nets (3+ pins routed cleanly as one MST trunk + T-junctions without hand-split bare coords) */
  nets?: SignalNetSpecInput[];
  flags?: FlagSpecInput[];
  ports?: PortSpecInput[];
  /** Pins intentionally left unconnected (marks official EasyEDA Pro No-Connect X via SCH_SourcePin.setNoConnect / sch_PrimitivePin.modify) */
  no_connect?: string[];
  /** Optional toggle for live post-connect `Draft-Judge` micro-critic (default: true; degrades silently if ORT unavailable) */
  use_draft_judge?: boolean;
}

function inferFlagType(net: string, explicit?: FlagSpecInput['type']): 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET' {
  const railKind = classifyPowerOrGroundNet(net);
  if (explicit) {
    // Enforce schematic standard: Power/GND rails must NEVER be downgraded to plain NET text labels
    if (explicit === 'NET' && railKind) return railKind;
    return explicit;
  }
  return railKind ?? 'NET';
}

export function estimateFlagBBox(
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  fx: number,
  fy: number,
  rot: number,
  netName?: string,
): BBox {
  const deg = normalizeRotation90(rot);
  // Verified on live EasyEDA Pro:
  // Ground: 0° points DOWN, 90° points RIGHT, 180° points UP, 270° points LEFT
  // Power:  0° points UP,   90° points LEFT,  180° points DOWN, 270° points RIGHT
  if (kind === 'VCC') {
    const nameLen = str(netName).trim().length;
    // Power label (e.g. "VBUS_5V", "VDD_3V3") is centered above the T-bar (~6 units/char)
    const halfW = nameLen > 0 ? Math.max(12, Math.ceil(nameLen * 3.2) + 4) : 12;
    const reach = nameLen > 0 ? Math.max(24, Math.ceil(nameLen * 5.5) + 14) : 24;
    if (deg === 0) return { minX: fx - halfW, minY: fy - 2, maxX: fx + halfW, maxY: fy + 24 };
    if (deg === 180) return { minX: fx - halfW, minY: fy - 24, maxX: fx + halfW, maxY: fy + 2 };
    if (deg === 90) return { minX: fx - reach, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
    return { minX: fx - 2, minY: fy - 12, maxX: fx + reach, maxY: fy + 12 };
  }
  if (deg === 0) return { minX: fx - 12, minY: fy - 24, maxX: fx + 12, maxY: fy + 2 };
  if (deg === 180) return { minX: fx - 12, minY: fy - 2, maxX: fx + 12, maxY: fy + 24 };
  if (deg === 90) return { minX: fx - 2, minY: fy - 12, maxX: fx + 24, maxY: fy + 12 };
  return { minX: fx - 24, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
}

/**
 * Measured on live EasyEDA Pro with the name-showing `OUT` / `BI` devices (region render, 3.57 px/unit):
 * - the port body ends ~40 units from the pin origin along wireDir and is ±5.3 units tall;
 * - the net name is drawn BEYOND the body and rotates WITH the port (still along wireDir):
 *   it starts 45 units out for OUT (40 for BI), advances ~5.92 units per character
 *   (26 uppercase chars = 153 units wide) and stays within ±3.1 units, i.e. inside the body height.
 * So the avoidance box has to grow with the net name, otherwise long names run into neighbouring
 * ports, pins and component bodies. Without a name the historical 50-unit body box is kept.
 */
const PORT_BODY_REACH = 50;
const PORT_NAME_START = 45;
const PORT_NAME_CHAR_WIDTH = 6;

/** EDA's default `Netport-OUT` / `Netport-BI` devices draw no net name; every other port device does. */
export function netPortDeviceHidesName(componentName: string): boolean {
  return /^netport-(out|bi)$/i.test(componentName.trim());
}

export function estimatePortBBox(wireDir: number, px: number, py: number, netName?: string): BBox {
  const dir = normalizeRotation90(wireDir);
  const nameLen = str(netName).length;
  const reach =
    nameLen > 0
      ? Math.max(PORT_BODY_REACH, PORT_NAME_START + PORT_NAME_CHAR_WIDTH * nameLen)
      : PORT_BODY_REACH;
  // Real EasyEDA Pro NetPort pentagon/diamond is ~50 units long along wireDir and ~9 units tall (±4.5),
  // so two adjacent 10-mil pitch pins (e.g. UART_TX & UART_RX) sit cleanly parallel without falsely colliding!
  if (dir === 0) return { minX: px - 2, minY: py - 4.5, maxX: px + reach, maxY: py + 4.5 };
  if (dir === 180) return { minX: px - reach, minY: py - 4.5, maxX: px + 2, maxY: py + 4.5 };
  if (dir === 90) return { minX: px - 4.5, minY: py - 2, maxX: px + 4.5, maxY: py + reach };
  return { minX: px - 4.5, minY: py - reach, maxX: px + 4.5, maxY: py + 2 };
}


export function inferPortWireDir(componentName: string, storedRot: number): 0 | 90 | 180 | 270 {
  const rot = normalizeRotation90(storedRot);
  // Empirically verified on live EasyEDA Pro:
  // Netport-IN has its pin on the RIGHT (body extending LEFT) at storedRot=0 — 180° opposite to OUT/BI!
  if (/netport-in\b/i.test(componentName)) {
    return normalizeRotation90(rot + 180);
  }
  return rot;
}

function segIntersectsBox(a: Point2D, b: Point2D, box: BBox): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX > box.minX && minX < box.maxX && maxY > box.minY && minY < box.maxY;
}

export function flagIdentFromKind(kind: 'VCC' | 'GND' | 'AGND' | 'PGND'): 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' {
  if (kind === 'AGND') return 'AnalogGround';
  if (kind === 'PGND') return 'ProtectGround';
  if (kind === 'GND') return 'Ground';
  return 'Power';
}

/**
 * Compute EasyEDA Pro stored (CCW) rotation so a Power/Ground symbol extends strictly
 * ALONG `wireDir` (0=right, 90=up, 180=left, 270=down) outward from the wire endpoint.
 * Verified on live EasyEDA Pro via getAllPinsByPrimitiveId:
 *   Ground: 0°=down(270), 90°=right(0), 180°=up(90), 270°=left(180)  => (wireDir + 90) % 360
 *   Power:  0°=up(90),   90°=left(180), 180°=down(270), 270°=right(0) => (wireDir + 270) % 360
 */
export function flagRotationAlongWire(
  kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
  wireDir: number,
): 0 | 90 | 180 | 270 {
  const dir = normalizeRotation90(wireDir);
  return kind === 'VCC' ? normalizeRotation90(dir + 270) : normalizeRotation90(dir + 90);
}

/**
 * Compute EasyEDA Pro stored (CCW) rotation so a NetPort (`IN`/`OUT`/`BI`) extends strictly
 * ALONG `wireDir` (0=right, 90=up, 180=left, 270=down) outward from the wire endpoint.
 * Verified on live EasyEDA Pro via getAllPinsByPrimitiveId:
 *   Netport-BI / Netport-OUT: 0°=right(0), 90°=up(90), 180°=left(180), 270°=down(270) => wireDir
 *   Netport-IN:               0°=left(180), 90°=down(270), 180°=right(0), 270°=up(90) => (wireDir + 180) % 360
 */
export function portRotationAlongWire(
  dir: 'IN' | 'OUT' | 'BI',
  wireDir: number,
): 0 | 90 | 180 | 270 {
  const d = normalizeRotation90(wireDir);
  return dir === 'IN' ? normalizeRotation90(d + 180) : d;
}

function snapBetween(val: number, minVal: number, maxVal: number, grid = 5): number {
  const snapped = snapGrid(val, grid);
  if (snapped >= minVal - 0.01 && snapped <= maxVal + 0.01) return snapped;
  return roundHalf(val);
}

/**
 * EasyEDA Pro ships several "network port" library devices per direction, and the DEFAULT bindings
 * (`Netport-OUT` / `Netport-BI`) render the port WITHOUT its net name — only IN showed a name.
 * Verified on live EasyEDA Pro:
 * - devices named exactly `OUT` / `BI` (description `netport-out` / `netport-bi`, system library
 *   0819f05c4eef4c71ace90d822a990e87) render the net name AND keep the same arrow / hexagon shape;
 * - `sch_PrimitiveComponent.getAllPinsByPrimitiveId` reports identical pin offset/direction
 *   (stored rot 0 -> pin rot 180, stored rot 270 -> pin rot 90), so `portRotationAlongWire`,
 *   `inferPortWireDir` and `estimatePortBBox` stay valid;
 * - `sch_PrimitiveComponent.setNetPortComponentUuid_<DIR>` needs the FULL `lib_Device.search` entry:
 *   a bare `{ libraryUuid, uuid }` fails with "获取器件详情失败".
 * The binding is an EDA-side global default per direction, so it is re-applied before creating ports
 * instead of relying on a one-off setting surviving an EDA restart.
 */
const NAME_VISIBLE_NETPORT_KEYWORDS = ['网络端口', 'netport-out', 'netport-bi', 'Netport'];

let nameVisibleNetPortDevices: Partial<Record<'OUT' | 'BI', Record<string, unknown>>> | null = null;

async function resolveNameVisibleNetPortDevices(
  bridge: EdaBridge,
): Promise<Partial<Record<'OUT' | 'BI', Record<string, unknown>>>> {
  if (nameVisibleNetPortDevices) return nameVisibleNetPortDevices;
  const byUuid = new Map<string, Record<string, unknown>>();
  for (const keyword of NAME_VISIBLE_NETPORT_KEYWORDS) {
    try {
      const raw = (await bridge.callEda('lib_Device.search', [keyword], 8000)) as unknown;
      const wrapped = raw as Record<string, unknown> | undefined;
      const list = Array.isArray(raw)
        ? (raw as unknown[])
        : Array.isArray(wrapped?.data)
          ? (wrapped?.data as unknown[])
          : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const uuid = str(rec.uuid);
        if (uuid) byUuid.set(uuid, rec);
      }
    } catch {
      // Non-fatal: one keyword may fail; keep hits from the other keywords
    }
  }
  const pick = (dir: 'OUT' | 'BI'): Record<string, unknown> | undefined => {
    const descRe = dir === 'OUT' ? /netport-?out/i : /netport-?bi/i;
    return [...byUuid.values()].find(
      (it) =>
        (str(it.symbolName) === dir || str(it.name) === dir) && descRe.test(str(it.description)),
    );
  };
  const resolved = { OUT: pick('OUT'), BI: pick('BI') };
  // Cache only a complete resolution, so a partial/offline library is retried on the next call.
  if (resolved.OUT && resolved.BI) nameVisibleNetPortDevices = resolved;
  return resolved;
}

/**
 * Point EasyEDA Pro's OUT / BI net-port defaults at the name-showing devices.
 * Never throws: a failure only downgrades to "port keeps EDA's current default device".
 */
export async function ensureNameShowingNetPortBindings(
  bridge: EdaBridge,
  dirs: Array<'OUT' | 'BI'>,
): Promise<{ applied: Array<'OUT' | 'BI'>; warnings: string[] }> {
  const applied: Array<'OUT' | 'BI'> = [];
  const warnings: string[] = [];
  const wanted = Array.from(new Set(dirs));
  if (wanted.length === 0) return { applied, warnings };
  const devices = await resolveNameVisibleNetPortDevices(bridge);
  for (const dir of wanted) {
    const entry = devices[dir];
    if (!entry) {
      warnings.push(
        `未找到名称可见的 ${dir} 端口器件（lib_Device.search 未命中），本次 ${dir} 端口沿用 EDA 当前默认器件，网络名可能不显示`,
      );
      continue;
    }
    try {
      await bridge.callEda(`sch_PrimitiveComponent.setNetPortComponentUuid_${dir}`, [entry], 8000);
      applied.push(dir);
    } catch (err) {
      warnings.push(
        `绑定名称可见的 ${dir} 端口器件失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return { applied, warnings };
}

export interface ManualWireSpec {
  from: string;
  to: string;
  net?: string;
  show_label?: boolean;
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface BatchWireNetGroupResult {
  existingGroup: number[];
  batchGroup: number[];
  groupNet: Map<number, string>;
}

/**
 * Order-independent batch-level net grouping (Union-Find) across:
 *   - existing canvas wire segments
 *   - all incoming batch wire specs (including shared endpoints AND interior T-junctions on orthogonal segments)
 *   - incoming batch flag / port anchors
 * Eliminates array-order sensitivity (e.g. drawing 4 EH stubs before their vertical bus) and false same-net short alarms.
 */
export function buildBatchWireNetGroups(
  existingWires: ReadonlyArray<{ a: Point2D; b: Point2D; net?: string }>,
  batchWires: ReadonlyArray<{
    fromEp: Point2D | null;
    toEp: Point2D | null;
    fromIsBareCoord?: boolean;
    toIsBareCoord?: boolean;
    net?: string;
  }>,
  batchAnchors: ReadonlyArray<{ pt: Point2D; net?: string }> = [],
): BatchWireNetGroupResult {
  const E = existingWires.length;
  const B = batchWires.length;
  const N = E + B;
  const parent = Array.from({ length: N }, (_, i) => i);
  const compNet = new Map<number, string>();

  const normNet = (n?: string) => {
    const t = n?.trim().toUpperCase();
    return t ? t : undefined;
  };
  for (let i = 0; i < E; i++) {
    const n = normNet(existingWires[i].net);
    if (n) compNet.set(i, n);
  }
  for (let i = 0; i < B; i++) {
    const n = normNet(batchWires[i].net);
    if (n) compNet.set(E + i, n);
  }

  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r];
    let c = x;
    while (parent[c] !== r) {
      const nxt = parent[c];
      parent[c] = r;
      c = nxt;
    }
    return r;
  };

  const tryUnion = (u: number, v: number): boolean => {
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return true;
    const nu = compNet.get(ru);
    const nv = compNet.get(rv);
    if (nu && nv && nu !== nv) return false;
    parent[rv] = ru;
    if (!nu && nv) compNet.set(ru, nv);
    compNet.delete(rv);
    return true;
  };

  const assignNet = (u: number, net: string): void => {
    const r = find(u);
    if (!compNet.has(r)) compNet.set(r, net);
  };

  const ptEq = (a: Point2D, b: Point2D, eps = 0.5) =>
    Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
  const isOrtho = (a: Point2D, b: Point2D) =>
    Math.abs(a.x - b.x) <= 0.5 || Math.abs(a.y - b.y) <= 0.5;

  interface NodeSeg {
    a: Point2D;
    b: Point2D;
    ortho: boolean;
    isExisting: boolean;
    aBare: boolean;
    bBare: boolean;
    pureCoordOrtho: boolean;
  }

  const segs: Array<NodeSeg | null> = [];
  for (let i = 0; i < E; i++) {
    const w = existingWires[i];
    segs.push({
      a: w.a,
      b: w.b,
      ortho: isOrtho(w.a, w.b),
      isExisting: true,
      aBare: false,
      bBare: false,
      pureCoordOrtho: false,
    });
  }
  for (let i = 0; i < B; i++) {
    const bw = batchWires[i];
    if (!bw.fromEp || !bw.toEp) {
      segs.push(null);
      continue;
    }
    const ortho = isOrtho(bw.fromEp, bw.toEp);
    const aBare = Boolean(bw.fromIsBareCoord);
    const bBare = Boolean(bw.toIsBareCoord);
    segs.push({
      a: bw.fromEp,
      b: bw.toEp,
      ortho,
      isExisting: false,
      aBare,
      bBare,
      pureCoordOrtho: ortho && aBare && bBare,
    });
  }

  // 1. Same explicit net name across all existing + batch wires
  const firstByNet = new Map<string, number>();
  for (let i = 0; i < N; i++) {
    const n = compNet.get(find(i));
    if (!n) continue;
    const prev = firstByNet.get(n);
    if (prev === undefined) firstByNet.set(n, i);
    else tryUnion(prev, i);
  }

  // 2. Geometric connectivity (strictly distinguishing intentional endpoints/T-taps from accidental foreign-wire pass-throughs!):
  //    - Existing <-> Existing: connected if any endpoint lands on the other segment
  //    - Existing <-> Batch: connected ONLY when a BATCH endpoint touches the existing segment (never when a batch wire
  //      merely slices over an existing foreign wire's endpoints from outside!)
  //    - Batch <-> Batch: connected if they share an endpoint, OR a BARE-COORDINATE endpoint of one lands on a
  //      PURE-COORDINATE orthogonal bus segment of the other (never merging unrouted pin-to-pin chords like USB-C D+/D-!)
  for (let i = 0; i < N; i++) {
    const si = segs[i];
    if (!si) continue;
    for (let j = i + 1; j < N; j++) {
      const sj = segs[j];
      if (!sj) continue;

      if (si.isExisting && sj.isExisting) {
        const touch =
          pointOnSegment(si.a, sj.a, sj.b, 0.5) ||
          pointOnSegment(si.b, sj.a, sj.b, 0.5) ||
          pointOnSegment(sj.a, si.a, si.b, 0.5) ||
          pointOnSegment(sj.b, si.a, si.b, 0.5);
        if (touch) tryUnion(i, j);
      } else if (si.isExisting && !sj.isExisting) {
        if (pointOnSegment(sj.a, si.a, si.b, 0.5) || pointOnSegment(sj.b, si.a, si.b, 0.5)) {
          tryUnion(i, j);
        }
      } else if (!si.isExisting && sj.isExisting) {
        if (pointOnSegment(si.a, sj.a, sj.b, 0.5) || pointOnSegment(si.b, sj.a, sj.b, 0.5)) {
          tryUnion(i, j);
        }
      } else {
        const shareEp =
          ptEq(si.a, sj.a) || ptEq(si.a, sj.b) || ptEq(si.b, sj.a) || ptEq(si.b, sj.b);
        const bareTapOnBus =
          (sj.pureCoordOrtho &&
            ((si.aBare && pointOnSegment(si.a, sj.a, sj.b, 0.5)) ||
              (si.bBare && pointOnSegment(si.b, sj.a, sj.b, 0.5)))) ||
          (si.pureCoordOrtho &&
            ((sj.aBare && pointOnSegment(sj.a, si.a, si.b, 0.5)) ||
              (sj.bBare && pointOnSegment(sj.b, si.a, si.b, 0.5))));
        if (shareEp || bareTapOnBus) {
          tryUnion(i, j);
        }
      }
    }
  }

  // 3. Batch flag/port anchors propagate explicit nets and connect wires sharing the same anchor
  for (const anc of batchAnchors) {
    const aNet = normNet(anc.net);
    const touching: number[] = [];
    for (let i = 0; i < N; i++) {
      const si = segs[i];
      if (!si) continue;
      const hits = si.ortho
        ? pointOnSegment(anc.pt, si.a, si.b, 0.5)
        : ptEq(anc.pt, si.a) || ptEq(anc.pt, si.b);
      if (!hits) continue;
      const rNet = compNet.get(find(i));
      if (aNet && rNet && rNet !== aNet) continue;
      touching.push(i);
    }
    if (touching.length > 0) {
      for (let k = 1; k < touching.length; k++) tryUnion(touching[0], touching[k]);
      if (aNet) {
        assignNet(touching[0], aNet);
        const prev = firstByNet.get(aNet);
        if (prev === undefined) firstByNet.set(aNet, touching[0]);
        else tryUnion(prev, touching[0]);
      }
    }
  }

  const existingGroup = Array.from({ length: E }, (_, i) => find(i));
  const batchGroup = Array.from({ length: B }, (_, i) => find(E + i));
  const groupNet = new Map<number, string>();
  for (let i = 0; i < N; i++) {
    const r = find(i);
    const n = compNet.get(r);
    if (n) groupNet.set(r, n);
  }
  return { existingGroup, batchGroup, groupNet };
}

/**
 * Expand declarative multi-pin signal nets (`nets: [{ net, pins }]`) into a minimum-spanning-tree
 * list of wire pairs ordered from closest pins outward so A* routes one shared trunk + clean T-junctions.
 */
export function expandMultiPinSignalNets(
  nets: ReadonlyArray<SignalNetSpecInput>,
  resolveEndpoint: (spec: string) => Point2D | null,
): { wires: WireSpecInput[]; errors: string[] } {
  const wires: WireSpecInput[] = [];
  const errors: string[] = [];

  for (const spec of nets) {
    const netName = spec.net?.trim() || undefined;
    const rawPins = Array.from(
      new Set((Array.isArray(spec.pins) ? spec.pins : []).map((p) => String(p).trim()).filter(Boolean)),
    );
    if (rawPins.length < 2) continue;

    const resolved: Array<{ ref: string; pt: Point2D }> = [];
    for (const ref of rawPins) {
      const pt = resolveEndpoint(ref);
      if (!pt) {
        errors.push(`nets(${netName ?? rawPins.join(',')}): 未找到端点 "${ref}"`);
        continue;
      }
      resolved.push({ ref, pt });
    }
    if (resolved.length < 2) continue;

    // Prim's MST over Manhattan distance starting from the left-most (then top-most) pin
    let startIdx = 0;
    for (let i = 1; i < resolved.length; i++) {
      if (
        resolved[i].pt.x < resolved[startIdx].pt.x - 0.5 ||
        (Math.abs(resolved[i].pt.x - resolved[startIdx].pt.x) <= 0.5 && resolved[i].pt.y > resolved[startIdx].pt.y)
      ) {
        startIdx = i;
      }
    }
    const inTree = new Set<number>([startIdx]);
    const mstEdges: Array<{ u: number; v: number }> = [];
    while (inTree.size < resolved.length) {
      let bestU = -1;
      let bestV = -1;
      let bestDist = Infinity;
      for (const u of inTree) {
        for (let v = 0; v < resolved.length; v++) {
          if (inTree.has(v)) continue;
          const d =
            Math.abs(resolved[u].pt.x - resolved[v].pt.x) +
            Math.abs(resolved[u].pt.y - resolved[v].pt.y);
          if (d < bestDist) {
            bestDist = d;
            bestU = u;
            bestV = v;
          }
        }
      }
      if (bestU < 0 || bestV < 0) break;
      inTree.add(bestV);
      mstEdges.push({ u: bestU, v: bestV });
    }
    // Attach the net label to the edge with the widest horizontal span (breaking ties by
    // Manhattan length) so 3+ pin nets never attach their only label onto a short vertical stub.
    let labelEdgeIdx = 0;
    if (netName && mstEdges.length > 1) {
      let bestDx = -1;
      let bestSpan = -1;
      for (let i = 0; i < mstEdges.length; i++) {
        const a = resolved[mstEdges[i].u].pt;
        const b = resolved[mstEdges[i].v].pt;
        const dx = Math.abs(b.x - a.x);
        const span = dx + Math.abs(b.y - a.y);
        if (dx > bestDx + 0.5 || (Math.abs(dx - bestDx) <= 0.5 && span > bestSpan + 0.5)) {
          bestDx = dx;
          bestSpan = span;
          labelEdgeIdx = i;
        }
      }
    }
    for (let i = 0; i < mstEdges.length; i++) {
      const { u, v } = mstEdges[i];
      wires.push({
        from: resolved[u].ref,
        to: resolved[v].ref,
        ...(netName && i === labelEdgeIdx
          ? {
              net: netName,
              ...(spec.show_label !== undefined ? { show_label: spec.show_label } : {}),
            }
          : {}),
      });
    }
  }
  return { wires, errors };
}

/**
 * Iteratively prune dead leaf stub segments rooted at `deadTips` (e.g. a deleted flag/port anchor or an
 * over-extended bare-coord trunk tip) from a multi-segment polyline, stopping at the first junction
 * (degree >= 2) or any surviving anchor.
 */
export function pruneDeadStubSegmentsFromPolyline(
  segs: ReadonlyArray<[Point2D, Point2D]>,
  deadTips: ReadonlyArray<Point2D>,
  survivingAnchors: ReadonlyArray<Point2D>,
  eps = 0.8,
): { kept: Array<[Point2D, Point2D]>; prunedCount: number } {
  const ptEq = (a: Point2D, b: Point2D) => Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
  const ptKey = (p: Point2D) => `${roundHalf(p.x)},${roundHalf(p.y)}`;
  const isSurviving = (p: Point2D) => survivingAnchors.some((a) => ptEq(p, a));

  // Step 1: Split EasyEDA-merged collinear segments at ALL interior junctions/anchors/deadTips so a single
  // merged rail `[Pin1 -> Pin2 -> DeletedFlag]` cleanly splits into `[Pin1 -> Pin2]` + `[Pin2 -> DeletedFlag]`!
  const splitCandidates: Point2D[] = [];
  for (const p of survivingAnchors) splitCandidates.push({ x: roundHalf(p.x), y: roundHalf(p.y) });
  for (const p of deadTips) splitCandidates.push({ x: roundHalf(p.x), y: roundHalf(p.y) });
  for (const [a, b] of segs) {
    splitCandidates.push({ x: roundHalf(a.x), y: roundHalf(a.y) });
    splitCandidates.push({ x: roundHalf(b.x), y: roundHalf(b.y) });
  }

  let active: Array<[Point2D, Point2D]> = [];
  for (const [rawA, rawB] of segs) {
    const a: Point2D = { x: roundHalf(rawA.x), y: roundHalf(rawA.y) };
    const b: Point2D = { x: roundHalf(rawB.x), y: roundHalf(rawB.y) };
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.05) continue;
    const interior: Array<{ pt: Point2D; t: number }> = [];
    for (const c of splitCandidates) {
      if (ptEq(c, a) || ptEq(c, b)) continue;
      if (!pointOnSegment(c, a, b, eps)) continue;
      const t = ((c.x - a.x) * (b.x - a.x) + (c.y - a.y) * (b.y - a.y)) / (len * len);
      if (t > 0.001 && t < 0.999) {
        if (!interior.some((it) => ptEq(it.pt, c))) {
          interior.push({ pt: c, t });
        }
      }
    }
    if (interior.length === 0) {
      active.push([a, b]);
    } else {
      interior.sort((u, v) => u.t - v.t);
      let prev = a;
      for (const it of interior) {
        if (!ptEq(prev, it.pt)) active.push([prev, it.pt]);
        prev = it.pt;
      }
      if (!ptEq(prev, b)) active.push([prev, b]);
    }
  }

  const currentDead: Point2D[] = deadTips
    .map((t) => ({ x: roundHalf(t.x), y: roundHalf(t.y) }))
    .filter((t) => !isSurviving(t));
  let prunedCount = 0;

  let changed = true;
  while (changed && active.length > 0 && currentDead.length > 0) {
    changed = false;
    // Compute degree of every vertex (including interior T-junction touches from other active segments)
    const vertexDegree = (pt: Point2D, skipIdx: number): number => {
      let deg = 0;
      for (let i = 0; i < active.length; i++) {
        if (i === skipIdx) continue;
        const [a, b] = active[i];
        if (ptEq(pt, a) || ptEq(pt, b) || pointOnSegment(pt, a, b, eps)) {
          deg++;
        }
      }
      return deg;
    };

    const nextActive: Array<[Point2D, Point2D]> = [];
    const nextDead: Point2D[] = [];
    const seenDead = new Set<string>(currentDead.map(ptKey));

    for (let i = 0; i < active.length; i++) {
      const [a, b] = active[i];
      const aDead = currentDead.some((d) => ptEq(a, d)) && !isSurviving(a) && vertexDegree(a, i) === 0;
      const bDead = currentDead.some((d) => ptEq(b, d)) && !isSurviving(b) && vertexDegree(b, i) === 0;
      if (aDead || bDead) {
        // Also ensure no surviving anchor lies strictly inside this leaf segment
        const hasInteriorAnchor = survivingAnchors.some(
          (anc) => !ptEq(anc, a) && !ptEq(anc, b) && pointOnSegment(anc, a, b, eps),
        );
        if (!hasInteriorAnchor) {
          prunedCount++;
          changed = true;
          const other = aDead ? b : a;
          if (!isSurviving(other) && !seenDead.has(ptKey(other))) {
            seenDead.add(ptKey(other));
            nextDead.push(other);
          }
          continue;
        }
      }
      nextActive.push([a, b]);
    }
    active = nextActive;
    for (const nd of nextDead) currentDead.push(nd);
  }

  return { kept: active, prunedCount };
}

export interface ObjectiveVisualOverlapInput {
  obstacles: ReadonlyArray<{
    primitiveId: string;
    ref: string;
    pinCount: number;
    bodyBBox: BBox;
    fullBBox: BBox;
  }>;
  createdFlags: ReadonlyArray<{ label: string; ownerCompId?: string; box: BBox }>;
  createdPorts: ReadonlyArray<{ net: string; ownerCompId?: string; box: BBox }>;
  allPorts: ReadonlyArray<{ net?: string; id?: string; box: BBox }>;
  createdWireSegs: ReadonlyArray<{ a: Point2D; b: Point2D; ownerCompIds: ReadonlySet<string> }>;
}

/**
 * Objective visual-box overlap detector (reports facts without silently mutating geometry):
 *   1. Newly created flags/ports overlapping foreign component ref/value text boxes
 *   2. Newly drawn wire segments slicing through foreign 2-pin passive text boxes
 *   3. Newly created NetPorts touching/overlapping another NetPort
 */
export function detectObjectiveVisualOverlaps(input: ObjectiveVisualOverlapInput): string[] {
  const warnings: string[] = [];
  const compTextBoxes: Array<{ primitiveId: string; ref: string; boxes: BBox[]; isTwoPin: boolean }> = [];

  for (const obs of input.obstacles) {
    if (obs.pinCount === 2) {
      compTextBoxes.push({
        primitiveId: obs.primitiveId,
        ref: obs.ref,
        isTwoPin: true,
        boxes: estimateComponentTextBBoxes(obs.bodyBBox, obs.fullBBox, obs.pinCount, obs.ref),
      });
    }
  }

  for (const fl of input.createdFlags) {
    for (const ct of compTextBoxes) {
      if (fl.ownerCompId && ct.primitiveId === fl.ownerCompId) continue;
      if (ct.boxes.some((tb) => bboxesOverlap(fl.box, tb, true))) {
        warnings.push(
          `视觉压字告警: 旗标 ${fl.label} 与邻近器件 ${ct.ref} 的位号/参数文字区重叠，请将器件或旗标拉开 >= 30~40 格。`,
        );
        break;
      }
    }
  }

  for (const po of input.createdPorts) {
    for (const ct of compTextBoxes) {
      if (po.ownerCompId && ct.primitiveId === po.ownerCompId) continue;
      if (ct.boxes.some((tb) => bboxesOverlap(po.box, tb, true))) {
        warnings.push(
          `视觉压字告警: 端口 '${po.net}' 与器件 ${ct.ref} 的文字区重叠，建议调整端口方向或将 ${ct.ref} 拉开 40~60 格。`,
        );
        break;
      }
    }
    const expanded = expandBBox(po.box, 1);
    for (const other of input.allPorts) {
      if (other.box === po.box) continue;
      if (bboxesOverlap(expanded, other.box, true)) {
        warnings.push(
          `端口拥挤告警: 端口 '${po.net}' 与相邻端口${other.net ? ` '${other.net}'` : ''} 贴边或重叠，请错开引脚引出长度或拉开间距。`,
        );
        break;
      }
    }
  }

  const reportedWireTextRefs = new Set<string>();
  for (const ws of input.createdWireSegs) {
    if (Math.hypot(ws.b.x - ws.a.x, ws.b.y - ws.a.y) < 12) continue;
    for (const ct of compTextBoxes) {
      if (!ct.isTwoPin || ws.ownerCompIds.has(ct.primitiveId) || reportedWireTextRefs.has(ct.ref)) continue;
      if (ct.boxes.some((tb) => segmentIntersectsRect(ws.a, ws.b, tb))) {
        reportedWireTextRefs.add(ct.ref);
        warnings.push(
          `视觉压字告警: 新建导线 (${ws.a.x},${ws.a.y})->(${ws.b.x},${ws.b.y}) 穿过了器件 ${ct.ref} 的参数文字区，建议将 ${ct.ref} 或走线错开 30~40 格。`,
        );
      }
    }
  }

  return Array.from(new Set(warnings));
}

/**
 * Clean up hand-split manual `"x,y"` coordinate wire chains inside a single `eda_sch_connect` batch:
 * 1. Snap unanchored off-grid bare coordinates (e.g. `840,512` / `865,255`) consistently onto the 10-grid
 *    when obstacle/short-free, eliminating 2~5 unit stairstep micro-jogs against the 10-grid router.
 * 2. Fold perpendicular pin-drop corners (`Prev -> W` + `W -> Pin` where `W` sits directly above/below a
 *    horizontal pin or left/right of a vertical pin) onto the pin's outward lead coordinate (10 or 20 units
 *    along the pin axis), eliminating 180° hairpin backtracks (`990,512 -> 990,510 -> 970,510 -> 970,490`)
 *    and collapsing redundant overshoot stubs (`870,450 -> 870,260 -> 870,280`).
 */
export interface SnappedWireAxisSegment {
  axis: 'x' | 'y';
  oldVal: number;
  newVal: number;
  spanMin: number;
  spanMax: number;
  net?: string;
}

export function normalizeManualWireChains(
  wires: ManualWireSpec[],
  ctx: {
    resolveEndpoint: (spec: string) => RouteEndpoint | null;
    anchoredPoints: Point2D[];
    bodyObstacles: BBox[];
    forbiddenPins: Point2D[];
    existingWires: Array<{ a: Point2D; b: Point2D; net?: string }>;
  },
): {
  wires: ManualWireSpec[];
  corrections: string[];
  remappedCoords: Map<string, Point2D>;
  snappedSegments: SnappedWireAxisSegment[];
} {
  if (wires.length === 0) {
    return { wires, corrections: [], remappedCoords: new Map(), snappedSegments: [] };
  }

  const fmtCoord = (x: number, y: number) => `${roundHalf(x)},${roundHalf(y)}`;
  const ptEq = (a: Point2D, b: Point2D, eps = 0.5) =>
    Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;

  const isAnchored = (p: Point2D): boolean => {
    for (const ap of ctx.anchoredPoints) {
      if (ptEq(p, ap, 0.5)) return true;
    }
    for (const fp of ctx.forbiddenPins) {
      if (ptEq(p, fp, 0.5)) return true;
    }
    for (const w of ctx.existingWires) {
      if (pointOnSegment(p, w.a, w.b, 0.5)) return true;
    }
    return false;
  };

  const segmentBlocked = (
    a: Point2D,
    b: Point2D,
    allowedEndpoints: Point2D[],
    myNetUp?: string,
  ): boolean => {
    if (Math.hypot(a.x - b.x, a.y - b.y) < 0.01) return false;
    for (const obs of ctx.bodyObstacles) {
      const touchesAllowed = allowedEndpoints.some(
        (p) => p.x >= obs.minX - 1 && p.x <= obs.maxX + 1 && p.y >= obs.minY - 1 && p.y <= obs.maxY + 1,
      );
      if (!touchesAllowed && segmentIntersectsRect(a, b, obs)) return true;
    }
    for (const fp of ctx.forbiddenPins) {
      if (allowedEndpoints.some((p) => ptEq(p, fp, 0.5))) continue;
      if (pointOnSegment(fp, a, b, 0.5)) return true;
    }
    for (const ew of ctx.existingWires) {
      if (myNetUp && ew.net && ew.net.toUpperCase() === myNetUp) continue;
      const touchesAllowed = allowedEndpoints.some((p) => pointOnSegment(p, ew.a, ew.b, 0.5));
      if (touchesAllowed) {
        if (segmentsCollinearOverlap(a, b, ew.a, ew.b)) return true;
        continue;
      }
      if (segmentsFormUnintendedJunction(a, b, ew.a, ew.b)) return true;
    }
    return false;
  };

  interface WorkingWire {
    from: string;
    to: string;
    fromCoord: Point2D | null;
    toCoord: Point2D | null;
    origFromPt: Point2D | null;
    origToPt: Point2D | null;
    fromEp: RouteEndpoint | null;
    toEp: RouteEndpoint | null;
    net?: string;
    show_label?: boolean;
    style?: 'L_HV' | 'L_VH' | 'direct';
    dropped?: boolean;
  }

  const working: WorkingWire[] = wires.map((w) => {
    const fc = parseCoordEndpoint(w.from);
    const tc = parseCoordEndpoint(w.to);
    return {
      from: w.from,
      to: w.to,
      fromCoord: fc ? { x: fc.x, y: fc.y } : null,
      toCoord: tc ? { x: tc.x, y: tc.y } : null,
      origFromPt: fc ? { x: fc.x, y: fc.y } : null,
      origToPt: tc ? { x: tc.x, y: tc.y } : null,
      fromEp: ctx.resolveEndpoint(w.from),
      toEp: ctx.resolveEndpoint(w.to),
      net: w.net,
      show_label: w.show_label,
      style: w.style,
    };
  });

  const corrections: string[] = [];
  const remappedCoords = new Map<string, Point2D>();
  const snappedSegments: SnappedWireAxisSegment[] = [];

  // Build connected components of working wires that share bare coordinate endpoints
  const coordKey = (p: Point2D) => `${roundHalf(p.x)},${roundHalf(p.y)}`;
  const activeIndices = () => working.map((_, idx) => idx).filter((idx) => !working[idx].dropped);

  const buildCoordAdjacency = () => {
    const map = new Map<string, number[]>();
    for (const idx of activeIndices()) {
      const w = working[idx];
      if (w.fromCoord) {
        const k = coordKey(w.fromCoord);
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        arr.push(idx);
      }
      if (w.toCoord) {
        const k = coordKey(w.toCoord);
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        arr.push(idx);
      }
    }
    return map;
  };

  // ---- Pass 1: Per-net-group 10-grid alignment (via order-independent Batch Union-Find, preserving T-junctions!) ----
  const activeIdxList = activeIndices();
  const normUf = buildBatchWireNetGroups(
    [],
    activeIdxList.map((idx) => ({
      fromEp: working[idx].fromEp,
      toEp: working[idx].toEp,
      fromIsBareCoord: Boolean(working[idx].fromCoord),
      toIsBareCoord: Boolean(working[idx].toCoord),
      net: working[idx].net,
    })),
    [],
  );
  const chainMap = new Map<number, number[]>();
  for (let pos = 0; pos < activeIdxList.length; pos++) {
    const g = normUf.batchGroup[pos];
    let arr = chainMap.get(g);
    if (!arr) {
      arr = [];
      chainMap.set(g, arr);
    }
    arr.push(activeIdxList[pos]);
  }
  const chains: number[][] = Array.from(chainMap.values());

  for (let ci = 0; ci < chains.length; ci++) {
    const comp = chains[ci];
    if (comp.some((idx) => working[idx].style === 'direct')) continue;
    const pinnedX = new Set<number>();
    const pinnedY = new Set<number>();
    const offX = new Set<number>();
    const offY = new Set<number>();

    for (const idx of comp) {
      const w = working[idx];
      const eps: Array<{ coord: Point2D | null; ep: RouteEndpoint | null }> = [
        { coord: w.fromCoord, ep: w.fromEp },
        { coord: w.toCoord, ep: w.toEp },
      ];
      // Pin axes shared with real pin endpoints or anchored coords so we never bend pin-aligned segments
      for (const { coord, ep } of eps) {
        if (!ep) continue;
        if (!coord || isAnchored(coord)) {
          pinnedX.add(roundHalf(ep.x));
          pinnedY.add(roundHalf(ep.y));
        }
      }
    }
    for (const idx of comp) {
      const w = working[idx];
      for (const coord of [w.fromCoord, w.toCoord]) {
        if (!coord || isAnchored(coord)) continue;
        if (Math.abs(coord.x - Math.round(coord.x / SCHEMATIC_GRID) * SCHEMATIC_GRID) > 0.05 && !pinnedX.has(coord.x)) {
          offX.add(coord.x);
        }
        if (Math.abs(coord.y - Math.round(coord.y / SCHEMATIC_GRID) * SCHEMATIC_GRID) > 0.05 && !pinnedY.has(coord.y)) {
          offY.add(coord.y);
        }
      }
    }

    // Collect bare coords belonging to OTHER chains so snapping never collides two unrelated chains
    const otherChainCoords: Point2D[] = [];
    for (let oi = 0; oi < chains.length; oi++) {
      if (oi === ci) continue;
      for (const idx of chains[oi]) {
        const w = working[idx];
        if (w.fromCoord) otherChainCoords.push(w.fromCoord);
        if (w.toCoord) otherChainCoords.push(w.toCoord);
      }
    }

    const trySnapAxis = (axis: 'x' | 'y', oldVal: number) => {
      const cands = Array.from(
        new Set([
          Math.round(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
          Math.floor(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
          Math.ceil(oldVal / SCHEMATIC_GRID) * SCHEMATIC_GRID,
        ]),
      ).filter((v) => Math.abs(v - oldVal) > 0.05);

      for (const cand of cands) {
        let ok = true;
        for (const idx of comp) {
          const w = working[idx];
          if (!w.fromEp || !w.toEp) continue;
          const a = { ...w.fromEp };
          const b = { ...w.toEp };
          let touched = false;
          if (w.fromCoord && !isAnchored(w.fromCoord) && Math.abs(a[axis] - oldVal) <= 0.05) {
            a[axis] = cand;
            touched = true;
          }
          if (w.toCoord && !isAnchored(w.toCoord) && Math.abs(b[axis] - oldVal) <= 0.05) {
            b[axis] = cand;
            touched = true;
          }
          if (!touched) continue;
          // Reject if any moved point lands on another chain's waypoint
          if (
            (w.fromCoord && otherChainCoords.some((oc) => ptEq(a, oc, 0.5))) ||
            (w.toCoord && otherChainCoords.some((oc) => ptEq(b, oc, 0.5)))
          ) {
            ok = false;
            break;
          }
          const allowed: Point2D[] = [];
          if (!w.fromCoord) allowed.push(w.fromEp);
          if (!w.toCoord) allowed.push(w.toEp);
          if (segmentBlocked(a, b, allowed, w.net?.trim().toUpperCase())) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;

        const otherAxis: 'x' | 'y' = axis === 'x' ? 'y' : 'x';
        for (const idx of comp) {
          const w = working[idx];
          // Record pre-snap bare bus segments along `axis === oldVal` so same-batch flags `at` mid-segment sync too
          if (
            w.fromEp &&
            w.toEp &&
            Math.abs(w.fromEp[axis] - oldVal) <= 0.5 &&
            Math.abs(w.toEp[axis] - oldVal) <= 0.5
          ) {
            snappedSegments.push({
              axis,
              oldVal,
              newVal: cand,
              spanMin: Math.min(w.fromEp[otherAxis], w.toEp[otherAxis]),
              spanMax: Math.max(w.fromEp[otherAxis], w.toEp[otherAxis]),
              ...(w.net ? { net: w.net } : {}),
            });
          }
          if (w.fromCoord && !isAnchored(w.fromCoord) && Math.abs(w.fromCoord[axis] - oldVal) <= 0.05) {
            w.fromCoord[axis] = cand;
            if (w.fromEp) w.fromEp[axis] = cand;
            w.from = fmtCoord(w.fromCoord.x, w.fromCoord.y);
          }
          if (w.toCoord && !isAnchored(w.toCoord) && Math.abs(w.toCoord[axis] - oldVal) <= 0.05) {
            w.toCoord[axis] = cand;
            if (w.toEp) w.toEp[axis] = cand;
            w.to = fmtCoord(w.toCoord.x, w.toCoord.y);
          }
        }
        corrections.push(`栅格规整: 裸坐标轴 ${axis}=${oldVal} 已对齐 10 栅格 ${axis}=${cand}，消除微台阶`);
        return;
      }
    };

    for (const ox of offX) trySnapAxis('x', ox);
    for (const oy of offY) trySnapAxis('y', oy);
  }

  // ---- Pass 2: Fold perpendicular pin-drop corners onto pin outward lead (eliminating 180° hairpins) ----
  const findCollinearOutwardTrunkLength = (pin: RouteEndpoint, vx: number, vy: number): number => {
    let maxLen = 0;
    const considerSeg = (a: Point2D, b: Point2D) => {
      let other: Point2D | null = null;
      if (ptEq(a, pin, 0.5)) other = b;
      else if (ptEq(b, pin, 0.5)) other = a;
      else if (pointOnSegment(pin, a, b, 0.5)) {
        const dA = (a.x - pin.x) * vx + (a.y - pin.y) * vy;
        const dB = (b.x - pin.x) * vx + (b.y - pin.y) * vy;
        if (dA > maxLen) maxLen = dA;
        if (dB > maxLen) maxLen = dB;
        return;
      }
      if (!other) return;
      const along = (other.x - pin.x) * vx + (other.y - pin.y) * vy;
      const perp = Math.abs((other.x - pin.x) * vy - (other.y - pin.y) * vx);
      if (perp <= 0.5 && along > maxLen) maxLen = along;
    };
    for (const ew of ctx.existingWires) considerSeg(ew.a, ew.b);
    for (const idx of activeIndices()) {
      const w = working[idx];
      if (w.fromEp && w.toEp) considerSeg(w.fromEp, w.toEp);
    }
    return maxLen;
  };

  const adj = buildCoordAdjacency();
  for (const [wKey, incident] of adj.entries()) {
    if (incident.length !== 2) continue;
    const [idxA, idxB] = incident;
    const wA = working[idxA];
    const wB = working[idxB];
    if (wA.dropped || wB.dropped) continue;
    if (wA.style === 'direct' || wB.style === 'direct') continue;
    const netA = (wA.net ?? '').trim().toUpperCase();
    const netB = (wB.net ?? '').trim().toUpperCase();
    if (netA && netB && netA !== netB) continue;

    // Identify which wire is W <-> Pin and which is Prev <-> W
    const getOtherEnd = (w: WorkingWire, key: string) => {
      if (w.fromCoord && coordKey(w.fromCoord) === key) {
        return { wSide: 'from' as const, wPt: w.fromCoord, otherCoord: w.toCoord, otherEp: w.toEp, otherSpec: w.to };
      }
      if (w.toCoord && coordKey(w.toCoord) === key) {
        return { wSide: 'to' as const, wPt: w.toCoord, otherCoord: w.fromCoord, otherEp: w.fromEp, otherSpec: w.from };
      }
      return null;
    };
    const endA = getOtherEnd(wA, wKey);
    const endB = getOtherEnd(wB, wKey);
    if (!endA || !endB || !endA.otherEp || !endB.otherEp) continue;
    if (isAnchored(endA.wPt)) continue;

    let pinWireIdx = -1;
    let prevWireIdx = -1;
    let pinEnd: typeof endA | null = null;
    let prevEnd: typeof endA | null = null;
    if (endA.otherEp.hasPinDirection && !endB.otherEp.hasPinDirection) {
      pinWireIdx = idxA;
      prevWireIdx = idxB;
      pinEnd = endA;
      prevEnd = endB;
    } else if (endB.otherEp.hasPinDirection && !endA.otherEp.hasPinDirection) {
      pinWireIdx = idxB;
      prevWireIdx = idxA;
      pinEnd = endB;
      prevEnd = endA;
    } else {
      continue;
    }

    const W = pinEnd.wPt;
    if (!pinEnd.otherEp || !prevEnd.otherEp) continue;
    const Pin: RouteEndpoint = pinEnd.otherEp;
    const Prev: RouteEndpoint = prevEnd.otherEp;
    const v = dirVectorFromRotation(Pin.rotation);
    const myNetUp = netA || netB || undefined;

    let newW: Point2D | null = null;
    let leadPtOnPinAxis: Point2D | null = null;

    if (Math.abs(v.dx) > 0.5) {
      // Horizontal pin: W is directly above/below Pin, Prev approaches horizontally into W
      if (
        Math.abs(W.x - Pin.x) <= 0.5 &&
        Math.abs(W.y - Pin.y) >= SCHEMATIC_GRID - 0.5 &&
        Math.abs(Prev.y - W.y) <= 0.5 &&
        Math.abs(Prev.x - W.x) >= SCHEMATIC_GRID - 0.5
      ) {
        const trunkLen = findCollinearOutwardTrunkLength(Pin, v.dx, 0);
        const leadDist = trunkLen >= 40 ? 20 : SCHEMATIC_GRID;
        const targetX = roundHalf(Pin.x + v.dx * leadDist);
        newW = { x: targetX, y: W.y };
        leadPtOnPinAxis = { x: targetX, y: Pin.y };
      }
    } else if (Math.abs(v.dy) > 0.5) {
      // Vertical pin: W is directly left/right of Pin, Prev approaches vertically into W
      if (
        Math.abs(W.y - Pin.y) <= 0.5 &&
        Math.abs(W.x - Pin.x) >= SCHEMATIC_GRID - 0.5 &&
        Math.abs(Prev.x - W.x) <= 0.5 &&
        Math.abs(Prev.y - W.y) >= SCHEMATIC_GRID - 0.5
      ) {
        const trunkLen = findCollinearOutwardTrunkLength(Pin, 0, v.dy);
        const leadDist = trunkLen >= 40 ? 20 : SCHEMATIC_GRID;
        const targetY = roundHalf(Pin.y + v.dy * leadDist);
        newW = { x: W.x, y: targetY };
        leadPtOnPinAxis = { x: Pin.x, y: targetY };
      }
    }

    if (!newW || !leadPtOnPinAxis) continue;

    // Validate both the adjusted approach segment (Prev -> newW) and the perpendicular drop (newW -> leadPtOnPinAxis)
    const allowed: Point2D[] = [Pin];
    if (!prevEnd.otherCoord) allowed.push(Prev);
    if (
      segmentBlocked(Prev, newW, allowed, myNetUp) ||
      segmentBlocked(newW, leadPtOnPinAxis, allowed, myNetUp)
    ) {
      continue;
    }

    const oldWStr = `(${W.x},${W.y})`;
    const newWStr = fmtCoord(newW.x, newW.y);
    const pinWire = working[pinWireIdx];
    const prevWire = working[prevWireIdx];

    // Update W -> newW on pinWire
    if (pinEnd.wSide === 'from') {
      pinWire.from = newWStr;
      pinWire.fromCoord = { ...newW };
      pinWire.fromEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
    } else {
      pinWire.to = newWStr;
      pinWire.toCoord = { ...newW };
      pinWire.toEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
    }

    // If Prev === newW (the pullback collapsed Prev -> W to zero length!), drop prevWire
    // AND check if Prev had an overshooting collinear predecessor (e.g. (870,450)->(870,260) overshooting Y202.1@y=280)
    if (ptEq(Prev, newW, 0.5)) {
      prevWire.dropped = true;
      if (prevEnd.otherCoord && !isAnchored(prevEnd.otherCoord)) {
        const prevKey = coordKey(prevEnd.otherCoord);
        const prevInc = (adj.get(prevKey) ?? []).filter((i) => i !== prevWireIdx && !working[i].dropped);
        if (prevInc.length === 1) {
          const ppWire = working[prevInc[0]];
          const ppEnd = getOtherEnd(ppWire, prevKey);
          if (ppEnd?.otherEp && ppWire.style !== 'direct') {
            const PP = ppEnd.otherEp;
            const horizPinOvershoot =
              Math.abs(v.dx) > 0.5 &&
              Math.abs(PP.x - newW.x) <= 0.5 &&
              (PP.y - Pin.y) * (newW.y - Pin.y) < -1;
            const vertPinOvershoot =
              Math.abs(v.dy) > 0.5 &&
              Math.abs(PP.y - newW.y) <= 0.5 &&
              (PP.x - Pin.x) * (newW.x - Pin.x) < -1;
            if (
              (horizPinOvershoot || vertPinOvershoot) &&
              !segmentBlocked(PP, leadPtOnPinAxis, [Pin, ...(ppEnd.otherCoord ? [] : [PP])], myNetUp)
            ) {
              // Replace PP -> Prev + newW -> Pin with direct PP -> Pin (eliminates bottom overshoot U-hook!)
              ppWire.dropped = true;
              const ppSpec = ppEnd.otherSpec;
              if (pinEnd.wSide === 'from') {
                pinWire.from = ppSpec;
                pinWire.fromCoord = ppEnd.otherCoord ? { ...ppEnd.otherCoord } : null;
                pinWire.fromEp = { ...PP };
              } else {
                pinWire.to = ppSpec;
                pinWire.toCoord = ppEnd.otherCoord ? { ...ppEnd.otherCoord } : null;
                pinWire.toEp = { ...PP };
              }
              corrections.push(
                `坐标链顺向收口: 已折叠过冲回勾拐点 ${oldWStr}→(${newW.x},${newW.y})，直接从 ${ppSpec} 顺向接入 ${pinEnd.otherSpec}`,
              );
              continue;
            }
          }
        }
      }
      corrections.push(
        `坐标链顺向收口: 拐点 ${oldWStr} 已提前收口至 (${newW.x},${newW.y}) 接入 ${pinEnd.otherSpec}，消除发卡回勾`,
      );
    } else {
      // Shift prevWire's W endpoint to newW
      if (prevEnd.wSide === 'from') {
        prevWire.from = newWStr;
        prevWire.fromCoord = { ...newW };
        prevWire.fromEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
      } else {
        prevWire.to = newWStr;
        prevWire.toCoord = { ...newW };
        prevWire.toEp = { x: newW.x, y: newW.y, rotation: 0, hasPinDirection: false };
      }
      corrections.push(
        `坐标链顺向收口: 拐点 ${oldWStr} 已调整至 (${newW.x},${newW.y}) 顺向接入 ${pinEnd.otherSpec}，消除 180° 回勾`,
      );
    }
  }

  for (const w of working) {
    if (w.origFromPt && w.fromCoord && !ptEq(w.origFromPt, w.fromCoord, 0.05)) {
      remappedCoords.set(coordKey(w.origFromPt), { x: roundHalf(w.fromCoord.x), y: roundHalf(w.fromCoord.y) });
    }
    if (w.origToPt && w.toCoord && !ptEq(w.origToPt, w.toCoord, 0.05)) {
      remappedCoords.set(coordKey(w.origToPt), { x: roundHalf(w.toCoord.x), y: roundHalf(w.toCoord.y) });
    }
  }

  const out: ManualWireSpec[] = working
    .filter((w) => !w.dropped)
    .map((w) => ({
      from: w.from,
      to: w.to,
      ...(w.net !== undefined ? { net: w.net } : {}),
      ...(w.show_label !== undefined ? { show_label: w.show_label } : {}),
      ...(w.style !== undefined ? { style: w.style } : {}),
    }));

  return { wires: out, corrections, remappedCoords, snappedSegments };
}

/** Read live pins and wire geometry while the caller holds the canvas lock.
 * Use only observed segments, with all names stripped. A clean X isn't a junction,
 * and identically labelled disjoint wires must remain separate physical islands. */
export async function readPhysicalPinGroups(bridge: EdaBridge, target: string, refs: string[]) {
  const page = await ensureTargetSchematicPage(bridge, target);
  if (!page.ok || !page.pageUuid || ![page.pageName, page.pageUuid].some(
    v => v?.toLowerCase() === target.trim().toLowerCase())) throw Error(page.error || '无法确认验收图页。');
  const wanted = new Set(refs.map(r => r.trim().toUpperCase()));
  const [comps, wires] = await Promise.all([fetchAllSchematicComponents(bridge), fetchAllSchematicWires(bridge)]);
  const parts = comps.filter(c => c.componentType === 'part' && wanted.has(str(c.designator).toUpperCase()));
  const pins: Array<PinLocation & { subPartName?: string }> = [];
  for (let i = 0; i < parts.length; i += 12) {
    const batch = await Promise.all(parts.slice(i, i + 12).map(async c => {
      const subPartName = str(c.subPartName) || undefined;
      const list = await fetchPinsForPrimitive(bridge, str(c.primitiveId), str(c.designator));
      return list.map(p => ({ ...p, subPartName }));
    }));
    for (const group of batch) {
      if (!group.length) throw Error('器件引脚回读不完整，请重新验收。');
      pins.push(...group);
    }
  }
  const segments = wires.flatMap(w => extractRawWireSegments(w.line).map(([a,b]) => ({ a, b })));
  const { existingGroup } = buildBatchWireNetGroups(segments, []);
  const groups: Record<string, number> = {};
  const setGroup = (k: string, gid: number) => {
    groups[k] = groups[k] !== undefined && groups[k] !== gid ? -1 : gid;
  };
  for (const pin of pins) {
    const idx = segments.findIndex(s => pointOnSegment(pin, s.a, s.b));
    if (idx < 0) continue;
    const gid = existingGroup[idx];
    const des = pin.designator.toUpperCase();
    const num = pin.pinNumber.toUpperCase();
    setGroup(`${des}.${num}`, gid);
    const unitIdx = extractSubPartUnitIndex(pin.subPartName);
    if (unitIdx) {
      setGroup(`${des}.${unitIdx}:${num}`, gid);
      if (unitIdx >= 1 && unitIdx <= 26) {
        setGroup(`${des}${String.fromCharCode(64 + unitIdx)}.${num}`, gid);
      }
    }
  }
  // Distinct non-empty subPartName units (e.g. dual op-amp U8.1 + U8.2) represent ONE logical
  // component on the sheet, whereas repeated empty or identical subPartName indicates a real duplicate.
  const logicalRefs: string[] = [];
  const seenUnitsByDes = new Map<string, Set<string>>();
  for (const c of parts) {
    const des = str(c.designator);
    const desUp = des.toUpperCase();
    const subUp = str(c.subPartName).toUpperCase();
    const seen = seenUnitsByDes.get(desUp);
    if (!seen) {
      seenUnitsByDes.set(desUp, new Set([subUp]));
      logicalRefs.push(des);
    } else if (subUp && !seen.has('') && !seen.has(subUp)) {
      seen.add(subUp);
    } else {
      logicalRefs.push(des);
    }
  }
  const active = await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000) as { uuid?: string };
  if (active?.uuid !== page.pageUuid) throw Error('回读期间图页发生切换，需重新验收。');
  return { name: page.pageName, uuid: page.pageUuid, refs: logicalRefs, groups };
}

export async function connectSchematicNets(
  bridge: EdaBridge,
  input: ConnectSchematicInput,
) {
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
  const isBoxInsideSheet = (box: BBox): boolean => {
    if (sheetDrawable) {
      if (box.minX < sheetDrawable.minX + 2 || box.minY < sheetDrawable.minY + 2) {
        return false;
      }
      if (
        !hasRightTopDraftDeskParts &&
        (box.maxX > sheetDrawable.maxX - 2 || box.maxY > sheetDrawable.maxY - 2)
      ) {
        return false;
      }
    }
    if (sheetTitleBlock && bboxesOverlap(box, sheetTitleBlock, true)) {
      return false;
    }
    return true;
  };
  const isPointInsideSheet = (x: number, y: number): boolean => {
    if (sheetDrawable) {
      if (x < sheetDrawable.minX + 5 || y < sheetDrawable.minY + 5) {
        return false;
      }
      if (!hasRightTopDraftDeskParts && (x > sheetDrawable.maxX - 5 || y > sheetDrawable.maxY - 5)) {
        return false;
      }
    }
    if (
      sheetTitleBlock &&
      x >= sheetTitleBlock.minX &&
      x <= sheetTitleBlock.maxX &&
      y >= sheetTitleBlock.minY &&
      y <= sheetTitleBlock.maxY
    ) {
      return false;
    }
    return true;
  };

  const resolveEndpoint = (spec: string): RouteEndpoint | null => {
    const coord = parseCoordEndpoint(spec);
    if (coord) return coord;
    const hit = lookupPinInMap(pinMap, spec);
    if (!hit) return null;
    return { x: hit.x, y: hit.y, rotation: hit.rotation, hasPinDirection: true };
  };

  /**
   * Resolve a flag pin reference; if a plain designator.pin (e.g. `U8.8`) matches multiple sub-parts
   * of the SAME multi-part component (`U8.1` and `U8.2` both having pin `8`), return ALL sub-part
   * endpoints so each sub-unit receives its own clean local power flag (preventing `NUMBERTOPIN` DRC
   * errors and ugly cross-sheet vertical wires).
   */
  const resolveFlagEndpoints = (spec: string): RouteEndpoint[] => {
    const coord = parseCoordEndpoint(spec);
    if (coord) return [coord];
    const cleaned = spec.trim();
    if (!cleaned.includes(':')) {
      const parsed = parsePinRef(cleaned);
      if (parsed) {
        const hits =
          pageCtx.pinMapAll.get(`${parsed.designator}.${parsed.pin}`) ??
          pageCtx.pinMapAll.get(`${parsed.designator}.${parsed.pin.toUpperCase()}`);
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
    const single = resolveEndpoint(cleaned);
    return single ? [single] : [];
  };

  const wireIds: string[] = [];
  const flagIds: string[] = [];
  const createdFlags: Array<{
    id: string;
    net: string;
    x: number;
    y: number;
    rotation: number;
    source?: string;
  }> = [];
  const portIds: string[] = [];
  const errors: string[] = [];
  const styleCorrections: string[] = [];
  const styleWarnings: string[] = [];
  const upsideDownGndRefs: string[] = [];
  const upsideDownVccRefs: string[] = [];

  // Track drawn wire segments (pre-loaded from existing canvas wires for cross-call micro-block short protection!),
  // placed flag footprints, and existing canvas netflags for collision & duplicate-flag prevention.
  interface TrackedWireSegment {
    a: Point2D;
    b: Point2D;
    net?: string;
    groupId?: number;
  }
  const drawnWires: TrackedWireSegment[] = [];
  const createdFlagVisuals: Array<{ label: string; ownerCompId?: string; box: BBox }> = [];
  const createdPortVisuals: Array<{ net: string; ownerCompId?: string; box: BBox }> = [];
  const allPortVisuals: Array<{ net?: string; id?: string; box: BBox }> = [];
  const createdWireSegVisuals: Array<{ a: Point2D; b: Point2D; ownerCompIds: Set<string> }> = [];
  const earlyTruncatedTrunkTips: Array<{ origTip: Point2D; tapPt: Point2D }> = [];

  // Expand declarative multi-pin signal nets (`nets: [{ net, pins }]`) into MST wire pairs before routing
  if (signalNetSpecs.length > 0) {
    const expanded = expandMultiPinSignalNets(signalNetSpecs, resolveEndpoint);
    if (expanded.errors.length > 0) errors.push(...expanded.errors);
    if (expanded.wires.length > 0) wires.push(...expanded.wires);
  }
  const existingWiresById = new Map<string, Array<[Point2D, Point2D]>>();
  const placedWireLabelBoxes: Array<{ net: string; box: BBox }> = [];
  const omittedWireLabels: Array<{ net: string; reason: string }> = [];
  const computeWireLabelBox = (seg: [Point2D, Point2D], labelText: string): BBox => {
    const isVert = Math.abs(seg[0].x - seg[1].x) <= 0.5;
    const midX = (seg[0].x + seg[1].x) / 2;
    const midY = (seg[0].y + seg[1].y) / 2;
    if (isVert) {
      const halfH = Math.max(15, labelText.length * 3.1);
      return { minX: midX - 11, maxX: midX - 1, minY: midY - halfH, maxY: midY + halfH };
    }
    const halfW = Math.max(15, labelText.length * 3.1);
    return { minX: midX - halfW, maxX: midX + halfW, minY: midY + 1, maxY: midY + 11 };
  };
  try {
    const existingRawWires = await fetchAllSchematicWires(bridge);
    if (Array.isArray(existingRawWires)) {
      for (const rw of existingRawWires) {
        const wId = str(rw.primitiveId || rw.id);
        const wNetRaw = str(rw.net);
        const wNet = wNetRaw.toUpperCase() || undefined;
        const segs = extractRawWireSegments(rw.line);
        if (wId && segs.length > 0) existingWiresById.set(wId, segs);
        for (const [sa, sb] of segs) {
          drawnWires.push({ a: sa, b: sb, net: wNet });
        }
        if (wNetRaw && !wNetRaw.startsWith('$') && segs.length > 0) {
          const horiz = segs.filter(([a, b]) => Math.abs(a.y - b.y) <= 0.5);
          const pick = (horiz.length > 0 ? horiz : segs).reduce((best, cur) =>
            Math.hypot(cur[0].x - cur[1].x, cur[0].y - cur[1].y) >
            Math.hypot(best[0].x - best[1].x, best[0].y - best[1].y)
              ? cur
              : best,
          );
          placedWireLabelBoxes.push({ net: wNetRaw, box: computeWireLabelBox(pick, wNetRaw) });
        }
      }
    }
  } catch {
    return { ok: false, error: '无法读取现场导线，已停止连线以防与既有网络短接。' };
  }

  const usedFlagBoxes: Array<{ id?: string; anchor?: Point2D; box: BBox }> = [];
  const existingCanvasFlags: Array<{ primitiveId: string; net: string; x: number; y: number }> = [];
  for (const c of pageCtx.rawComps) {
    const cType = str(c.componentType);
    const pid = str(c.primitiveId);
    if (!pid) continue;
    const cx = roundHalf(Number(c.x ?? 0));
    const cy = roundHalf(Number(c.y ?? 0));
    const crot = normalizeRotation90(Number(c.rotation ?? 0));
    if (cType === 'netflag') {
      const fNet = (str(c.net) || str(c.name)).toUpperCase();
      if (fNet) existingCanvasFlags.push({ primitiveId: pid, net: fNet, x: cx, y: cy });
      const railKind = classifyPowerOrGroundNet(fNet) ?? 'GND';
      usedFlagBoxes.push({ id: pid, anchor: { x: cx, y: cy }, box: estimateFlagBBox(railKind, cx, cy, crot, fNet) });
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
      usedFlagBoxes.push({
        id: pid,
        anchor: { x: cx, y: cy },
        box: portBox,
      });
      allPortVisuals.push({ id: pid, net: portNet || undefined, box: portBox });
    }
  }

  const recordWireLine = (
    line: number[] | number[][],
    ownerNet?: string,
    groupId?: number,
    ownerCompIds?: Set<string>,
  ) => {
    const netUp = ownerNet?.trim().toUpperCase() || undefined;
    for (const [sa, sb] of extractRawWireSegments(line)) {
      drawnWires.push({ a: sa, b: sb, net: netUp, ...(groupId !== undefined ? { groupId } : {}) });
      if (ownerCompIds) {
        createdWireSegVisuals.push({ a: sa, b: sb, ownerCompIds });
      }
    }
  };

  const localTies = new Set<string>();
  const signalNetLocalTies = new Set<string>();
  const namedRequests = [...signalNetSpecs, ...(input.wires ?? []), ...flags, ...ports];
  for (const spec of [...signalNetSpecs, ...(input.wires ?? [])]) {
    const name = spec.net?.trim().toUpperCase();
    const endpoints = 'pins' in spec ? spec.pins : [spec.from, spec.to];
    if (name && Array.isArray(endpoints) && endpoints.length >= 2 && endpoints.every(p => resolveEndpoint(p)?.hasPinDirection) &&
        !drawnWires.some(w => w.net === name) && !existingCanvasFlags.some(f => f.net === name) &&
        !allPortVisuals.some(p => p.net?.toUpperCase() === name) &&
        namedRequests.filter(s => s.net?.trim().toUpperCase() === name).length === 1) {
      localTies.add(name);
      if ('pins' in spec) signalNetLocalTies.add(name);
    }
  }

  const labeledBatchNets = new Set<string>();
  const labeledBatchGroupNets = new Set<string>();
  const batchGroupHasHoriz = new Set<number>();

  const createWireSeg = async (
    line: number[] | number[][],
    netLabel?: string,
    ownerNet?: string,
    groupId?: number,
    ownerCompIds?: Set<string>,
    explicitShowLabel?: boolean,
  ) => {
    let trimmedLabel = netLabel?.trim() || undefined;
    const upperLabel = trimmedLabel?.toUpperCase();
    const isLocalTie = Boolean(upperLabel && ownerCompIds?.size && localTies.has(upperLabel));

    // Normalize both `number[][]` and multi-point flat `number[]` polylines into discrete 4-number segments
    // so EasyEDA Pro NEVER stamps the same wire net name onto every sub-segment (3x duplicates / 90° vertical text!).
    const normalizedSegs: number[][] = Array.isArray(line[0])
      ? (line as number[][]).filter((s) => Array.isArray(s) && s.length >= 4)
      : extractRawWireSegments(line).map(([a, b]) => [a.x, a.y, b.x, b.y]);

    // Global default: wires display ZERO net-name text on the canvas.
    // Even multi-segment `wires`, bare-coord segments, or key bus names stay clean green wires
    // unless the caller explicitly opts in with `show_label: true`.
    if (explicitShowLabel !== true) {
      trimmedLabel = undefined;
    }

    // Per-island deduplication: EasyEDA Pro merges all touching segments in the same physical `groupId`
    // into one compound wire — stamping the same net label onto multiple segments stacks N duplicate
    // `名称` attributes onto that single wire! Only allow ONE horizontal label per (groupId, net) island
    // even when `show_label: true` is repeated across segments of the same wire.
    const groupLabelKey =
      trimmedLabel && upperLabel && groupId !== undefined ? `${groupId}:${upperLabel}` : undefined;
    if (trimmedLabel) {
      if (groupLabelKey && labeledBatchGroupNets.has(groupLabelKey)) {
        trimmedLabel = undefined;
      } else if (
        groupLabelKey &&
        groupId !== undefined &&
        batchGroupHasHoriz.has(groupId) &&
        normalizedSegs.length > 0 &&
        normalizedSegs.every((s) => Math.abs(s[3] - s[1]) > 0.5)
      ) {
        // Purely vertical segment inside a group that also has horizontal segments: skip vertical 90°-rotated
        // text so the horizontal trunk segment receives the single clean label instead of a vertical stub.
        trimmedLabel = undefined;
      }
    }

    // Even with explicit `show_label: true`, print a purely local tie at most once per net per batch.
    if (trimmedLabel && isLocalTie && upperLabel && labeledBatchNets.has(upperLabel)) {
      trimmedLabel = undefined;
    }

    // Inter-label overlap guard: if an explicitly labeled wire's net label box would collide with
    // an already-printed label on a neighboring wire, omit the colliding label cleanly and report it
    // in `omitted_wire_labels` + `style_corrections`.
    if (trimmedLabel && normalizedSegs.length > 0) {
      let pickSeg: [Point2D, Point2D] | undefined;
      let bestHorizLen = -1;
      for (const s of normalizedSegs) {
        const dx = Math.abs(s[2] - s[0]);
        const dy = Math.abs(s[3] - s[1]);
        if (dy <= 0.5 && dx > bestHorizLen) {
          bestHorizLen = dx;
          pickSeg = [
            { x: s[0], y: s[1] },
            { x: s[2], y: s[3] },
          ];
        }
      }
      if (!pickSeg) {
        const s0 = normalizedSegs[0];
        pickSeg = [
          { x: s0[0], y: s0[1] },
          { x: s0[2], y: s0[3] },
        ];
      }
      const candBox = computeWireLabelBox(pickSeg, trimmedLabel);
      const hitLabel = placedWireLabelBoxes.find(
        (existing) => existing.net.toUpperCase() !== upperLabel && bboxesOverlap(candBox, existing.box, true),
      );
      if (hitLabel) {
        const omittedName = trimmedLabel;
        omittedWireLabels.push({
          net: omittedName,
          reason: `与邻近导线网名 '${hitLabel.net}' 标签重叠，已保留物理连线并自动省略`,
        });
        styleCorrections.push(
          `网名防压字: 导线 '${omittedName}' 的标签与已标网名 '${hitLabel.net}' 重叠，已保留物理连线并自动省略显示。`,
        );
        trimmedLabel = undefined;
      } else {
        placedWireLabelBoxes.push({ net: trimmedLabel, box: candBox });
      }
    }

    if (trimmedLabel && upperLabel) {
      labeledBatchNets.add(upperLabel);
      if (groupLabelKey) {
        labeledBatchGroupNets.add(groupLabelKey);
      }
    }

    // Readability lock: when ANY multi-segment polyline carries a wire net label, split into per-segment
    // creates and attach the label ONLY to the single longest HORIZONTAL segment so EasyEDA Pro never
    // stamps duplicate labels on stubs/risers or rotates text 90° vertically across parallel wires!
    if (trimmedLabel && normalizedSegs.length > 1) {
      let bestHorizIdx = -1;
      let bestHorizLen = -1;
      let bestAnyIdx = 0;
      let bestAnyLen = -1;
      for (let i = 0; i < normalizedSegs.length; i++) {
        const s = normalizedSegs[i];
        const dx = Math.abs(s[2] - s[0]);
        const dy = Math.abs(s[3] - s[1]);
        const len = Math.hypot(dx, dy);
        if (len > bestAnyLen) {
          bestAnyLen = len;
          bestAnyIdx = i;
        }
        if (dy <= 0.5 && dx > bestHorizLen) {
          bestHorizLen = dx;
          bestHorizIdx = i;
        }
      }
      const targetIdx = bestHorizIdx >= 0 ? bestHorizIdx : bestAnyIdx;
      for (let i = 0; i < normalizedSegs.length; i++) {
        const seg = normalizedSegs[i];
        const labelForSeg = i === targetIdx ? trimmedLabel : undefined;
        const res = (await bridge.callEda(
          'sch_PrimitiveWire.create',
          labelForSeg ? [seg, labelForSeg] : [seg],
          8000,
        )) as Record<string, unknown> | undefined;
        const wid = str(res?.primitiveId);
        if (!wid) throw Error('导线创建未返回图元 ID，请回读已写入的线段。');
        wireIds.push(wid);
      }
      recordWireLine(line, ownerNet || trimmedLabel, groupId, ownerCompIds);
      if (bestHorizIdx >= 0) {
        const minComfortableWidth = Math.max(25, Math.min(90, trimmedLabel.length * 5));
        if (bestHorizLen < minComfortableWidth) {
          styleWarnings.push(
            `导线标签较挤: 网络 '${trimmedLabel}' 所在水平导线长仅 ${Math.round(bestHorizLen)}，若压字建议拉大两侧器件水平间距（>= 60~80）。`,
          );
        }
      }
      return;
    }

    const res = (await bridge.callEda(
      'sch_PrimitiveWire.create',
      trimmedLabel ? [line, trimmedLabel] : [line],
      8000,
    )) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (!wid) throw Error('导线创建未返回图元 ID，请回读现场。');
    wireIds.push(wid);
    recordWireLine(line, ownerNet || trimmedLabel, groupId, ownerCompIds);
  };

  const resolveAlignedFlagRot = (
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    wireDir: number,
    explicit: number | undefined,
    hasWireDir: boolean,
    label?: string,
    net?: string,
    lockExplicit = false,
  ): 0 | 90 | 180 | 270 => {
    if (lockExplicit && typeof explicit === 'number' && Number.isFinite(explicit)) {
      return normalizeRotation90(explicit);
    }
    if (!hasWireDir) {
      return typeof explicit === 'number' && Number.isFinite(explicit)
        ? normalizeRotation90(explicit)
        : 0;
    }
    const natural = flagRotationAlongWire(kind, wireDir);
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
      const req = normalizeRotation90(explicit);
      if (req !== natural) {
        styleCorrections.push(
          `方向自动对齐: ${label ?? net ?? kind} 指定的 rotation=${req}° 未顺着导线出口方向(${normalizeRotation90(wireDir)}°)，已自动调整为顺线朝外 ${natural}°（若需强制指定朝向请传 orientation:"up"|"down"|"left"|"right"）。`,
        );
      }
    }
    return natural;
  };

  const createFlagAt = async (
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    net: string,
    fx: number,
    fy: number,
    rot: number,
    sourceLabel?: string,
    allowTopEscape = false,
  ) => {
    const rx = roundHalf(fx);
    const ry = roundHalf(fy);
    const desiredRot = normalizeRotation90(rot);
    // Empirically verified on live EasyEDA Pro:
    // sch_PrimitiveComponent.createNetFlag(..., rot) takes CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)!
    const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
    const fRes = (await bridge.callEda(
      'sch_PrimitiveComponent.createNetFlag',
      [flagIdentFromKind(kind), net, rx, ry, edaCreateRot, false],
      8000,
    )) as Record<string, unknown> | undefined;
    const fid = str(fRes?.primitiveId);
    if (fid && typeof fRes?.rotation === 'number' && normalizeRotation90(fRes.rotation) !== desiredRot) {
      try {
        await bridge.callEda('sch_PrimitiveComponent.modify', [fid, { rotation: desiredRot }], 6000);
      } catch {
        // Non-fatal readback self-heal
      }
    }
    if (fid) {
      flagIds.push(fid);
      createdFlags.push({
        id: fid,
        net: net.trim(),
        x: rx,
        y: ry,
        rotation: desiredRot,
        ...(sourceLabel ? { source: sourceLabel } : {}),
      });
      existingCanvasFlags.push({ primitiveId: fid, net: net.trim().toUpperCase(), x: rx, y: ry });
    }
    const fbox = estimateFlagBBox(kind, rx, ry, desiredRot, net);
    usedFlagBoxes.push({ id: fid || undefined, anchor: { x: rx, y: ry }, box: fbox });
    const srcOwner = sourceLabel ? pinByCoordKey.get(`${rx},${ry}`)?.primitiveId ?? obstacles.find((o) => o.ref.toUpperCase() === sourceLabel.split('.')[0].toUpperCase())?.primitiveId : undefined;
    createdFlagVisuals.push({
      label: sourceLabel ? `${sourceLabel}(${net.trim()})` : net.trim(),
      ownerCompId: srcOwner,
      box: fbox,
    });
    if (kind !== 'VCC' && desiredRot === 180 && sourceLabel && !allowTopEscape) {
      upsideDownGndRefs.push(sourceLabel);
    } else if (kind === 'VCC' && desiredRot === 180 && sourceLabel) {
      upsideDownVccRefs.push(sourceLabel);
    }
  };

  // Name-showing OUT/BI port devices: applied once per call, right before the first port is created.
  const portBindingApplied = new Set<'OUT' | 'BI'>();
  const portBindingWarnings: string[] = [];
  let portBindingPromise: Promise<{ applied: Array<'OUT' | 'BI'>; warnings: string[] }> | null = null;
  const ensurePortBinding = async (dir: 'IN' | 'OUT' | 'BI') => {
    if (dir === 'IN') return;
    if (!portBindingPromise) {
      portBindingPromise = ensureNameShowingNetPortBindings(bridge, ['OUT', 'BI']);
    }
    const res = await portBindingPromise;
    for (const d of res.applied) portBindingApplied.add(d);
    for (const w of res.warnings) portBindingWarnings.push(w);
  };

  const createPortAt = async (
    dir: 'IN' | 'OUT' | 'BI',
    net: string,
    px: number,
    py: number,
    rot: number,
    wireDir: number,
  ) => {
    const rx = roundHalf(px);
    const ry = roundHalf(py);
    const desiredRot = normalizeRotation90(rot);
    try {
      await ensurePortBinding(dir);
    } catch {
      // Non-fatal: keep EDA's current default port device
    }
    // Empirically verified on live EasyEDA Pro:
    // sch_PrimitiveComponent.createNetPort(..., rot) also takes CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)!
    const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
    const pRes = (await bridge.callEda(
      'sch_PrimitiveComponent.createNetPort',
      [dir, net, rx, ry, edaCreateRot, false],
      8000,
    )) as Record<string, unknown> | undefined;
    const pid = str(pRes?.primitiveId);
    if (pid && typeof pRes?.rotation === 'number' && normalizeRotation90(pRes.rotation) !== desiredRot) {
      try {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation: desiredRot }], 6000);
      } catch {
        // Non-fatal readback self-heal
      }
    }
    if (pid) portIds.push(pid);
    const pbox = estimatePortBBox(wireDir, rx, ry, net);
    usedFlagBoxes.push({ id: pid || undefined, anchor: { x: rx, y: ry }, box: pbox });
    createdPortVisuals.push({
      net: net.trim(),
      ownerCompId: pinByCoordKey.get(`${rx},${ry}`)?.primitiveId,
      box: pbox,
    });
    allPortVisuals.push({ id: pid || undefined, net: net.trim(), box: pbox });
  };

  // 1. Obstacle-aware orthogonal pin-to-pin wires
  const allPinPoints: Point2D[] = allPins.map((p) => ({ x: p.x, y: p.y }));
  // A pin exit gate protects the outward grid cell. Protect the inward leg
  // separately, including off-grid legs. Leave the tip itself available for taps.
  const bodyById = new Map(obstacles.map(o => [o.primitiveId, o.bodyBBox]));
  const pinLegEntries: Array<{ box: BBox; tip: Point2D }> = [];
  const pinLegs: BBox[] = [];
  const allPinExitGates: Array<{ pinX: number; pinY: number; x: number; y: number; axis: 'H' | 'V' }> = [];
  for (const p of allPins) {
    const v = dirVectorFromRotation(p.rotation);
    if (v.dx !== 0 || v.dy !== 0) {
      const body = bodyById.get(p.primitiveId);
      const gap = !body ? 0 : v.dx > 0 ? p.x - body.maxX : v.dx < 0 ? body.minX - p.x
        : v.dy > 0 ? p.y - body.maxY : body.minY - p.y;
      const length = p.pinLength ?? gap;
      if (Number.isFinite(length) && length > 0.5) {
        const x = p.x - v.dx * length, y = p.y - v.dy * length;
        const box: BBox = {
          minX: Math.min(x, p.x) - Math.abs(v.dy) * 0.5, maxX: Math.max(x, p.x) + Math.abs(v.dy) * 0.5,
          minY: Math.min(y, p.y) - Math.abs(v.dx) * 0.5, maxY: Math.max(y, p.y) + Math.abs(v.dx) * 0.5,
        };
        pinLegs.push(box);
        pinLegEntries.push({ box, tip: { x: p.x, y: p.y } });
      }
      allPinExitGates.push({
        pinX: p.x,
        pinY: p.y,
        x: roundHalf(p.x + v.dx * SCHEMATIC_GRID),
        y: roundHalf(p.y + v.dy * SCHEMATIC_GRID),
        axis: v.dx !== 0 ? 'H' : 'V',
      });
    }
  }
  const pinCountByPrim = new Map<string, number>();
  for (const o of obstacles) pinCountByPrim.set(o.primitiveId, o.pinCount);
  const pinByCoordKey = new Map<string, PinLocation>();
  for (const p of allPins) pinByCoordKey.set(`${p.x},${p.y}`, p);

  // Pre-build per-component per-side pin ordering so both crowded-pin auto L-bend AND adjacent same-net coalescing share it!
  const sidePinIndexMap = new Map<string, number>();
  const pinsByCompSide = new Map<string, PinLocation[]>();
  for (const p of allPins) {
    const key = `${p.primitiveId}:${normalizeRotation90(p.rotation)}`;
    const list = pinsByCompSide.get(key) ?? [];
    list.push(p);
    pinsByCompSide.set(key, list);
  }
  for (const [key, list] of pinsByCompSide.entries()) {
    const rot = Number(key.split(':')[1] ?? 0);
    const vec = dirVectorFromRotation(rot);
    list.sort((a, b) => (vec.dx !== 0 ? a.y - b.y : a.x - b.x));
    list.forEach((p, idx) => {
      sidePinIndexMap.set(`${p.primitiveId}:${rot}:${p.x},${p.y}`, idx);
    });
  }

  // Physical flood fill only. Same-name islands and planned UF edges are not T-tap targets.
  const collectConnectedWireIndices = (seedPt: Point2D): Set<number> => {
    const visited = new Set<number>();
    if (drawnWires.length === 0) return visited;
    const queue: number[] = [];
    for (let i = 0; i < drawnWires.length; i++) {
      const dw = drawnWires[i];
      if (pointOnSegment(seedPt, dw.a, dw.b, 0.5)) {
        visited.add(i);
        queue.push(i);
      }
    }
    while (queue.length > 0) {
      const idx = queue.shift()!;
      const cur = drawnWires[idx];
      for (let j = 0; j < drawnWires.length; j++) {
        if (visited.has(j)) continue;
        const nxt = drawnWires[j];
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
  };

  const arePointsConnectedByDrawnWires = (aPt: Point2D, bPt: Point2D): boolean => {
    const comp = collectConnectedWireIndices(aPt);
    for (const idx of comp) {
      const seg = drawnWires[idx];
      if (pointOnSegment(bPt, seg.a, seg.b, 0.5)) return true;
    }
    return false;
  };

  // Deduplicate ONLY same-net flags that are actually wire-connected to (or coincident with) `ep`
  // AND not wired to any other component pin — prevents deleting an unrelated neighbor's GND/VCC flag across empty air!
  const deduplicateExistingPinFlags = async (
    ep: RouteEndpoint,
    net: string,
    sourceLabel?: string,
  ) => {
    const netUp = net.trim().toUpperCase();
    const vec = dirVectorFromRotation(ep.rotation);
    const toDelete: Array<{ primitiveId: string; net: string; x: number; y: number }> = [];
    for (const f of existingCanvasFlags) {
      if (f.net !== netUp) continue;
      const dx = f.x - ep.x;
      const dy = f.y - ep.y;
      const along = dx * vec.dx + dy * vec.dy;
      const perp = Math.abs(dx * vec.dy - dy * vec.dx);
      if (along >= 0 && along <= 90 && perp <= 1) {
        const fPt: Point2D = { x: f.x, y: f.y };
        const directlyAttached = samePt(fPt, ep) || arePointsConnectedByDrawnWires(ep, fPt);
        if (!directlyAttached) continue;
        const sharedWithOtherPin = allPinPoints.some(
          (pt) => !samePt(pt, ep) && (samePt(pt, fPt) || arePointsConnectedByDrawnWires(pt, fPt)),
        );
        if (!sharedWithOtherPin) {
          toDelete.push(f);
        }
      }
    }
    if (toDelete.length === 0) return;
    const ids = toDelete.map((d) => d.primitiveId);
    try {
      await bridge.callEda('sch_PrimitiveComponent.delete', [ids], 6000);
      for (const delId of ids) {
        const idx = existingCanvasFlags.findIndex((f) => f.primitiveId === delId);
        if (idx >= 0) existingCanvasFlags.splice(idx, 1);
        const bIdx = usedFlagBoxes.findIndex((b) => b.id === delId);
        if (bIdx >= 0) usedFlagBoxes.splice(bIdx, 1);
      }
      styleCorrections.push(
        `自动去重: 替换了 ${sourceLabel ?? '引脚'} 上原有的 ${ids.length} 个重复 '${net}' 旗标，避免同一引脚叠放多个相同电源/地符号。`,
      );
    } catch {
      // Non-fatal
    }
  };

  // Soft penalty boxes around silkscreen ref/value text so A* routes around labels cleanly
  // (vertical 2-pin right-side text, horizontal 2-pin top/bottom ref/value text, and multi-pin bottom model text)
  const textSoftBoxes: BBox[] = [];
  for (const obs of obstacles) {
    if (obs.pinCount === 2) {
      const isVert = obs.fullBBox.maxY - obs.fullBBox.minY > obs.fullBBox.maxX - obs.fullBBox.minX;
      if (isVert) {
        textSoftBoxes.push({
          minX: obs.bodyBBox.maxX + 2,
          maxX: obs.bodyBBox.maxX + 36,
          minY: obs.bodyBBox.minY,
          maxY: obs.bodyBBox.maxY,
        });
      } else {
        const cx = (obs.bodyBBox.minX + obs.bodyBBox.maxX) / 2;
        textSoftBoxes.push(
          {
            minX: cx - 20,
            maxX: cx + 20,
            minY: obs.bodyBBox.maxY + 1,
            maxY: obs.bodyBBox.maxY + 14,
          },
          {
            minX: cx - 26,
            maxX: cx + 26,
            minY: obs.bodyBBox.minY - 14,
            maxY: obs.bodyBBox.minY - 1,
          },
        );
      }
    } else if (obs.pinCount >= 3) {
      textSoftBoxes.push({
        minX: obs.bodyBBox.minX - 6,
        maxX: obs.bodyBBox.maxX + 40,
        minY: obs.bodyBBox.minY - 14,
        maxY: obs.bodyBBox.minY - 1,
      });
    }
  }

  // Track which power/ground nets already have (or will have in this call) a dedicated netflag on this page
  const flaggedPowerNetsUpper = new Set<string>(existingCanvasFlags.map((f) => f.net));
  for (const fl of flags) {
    const fn = fl.net?.trim().toUpperCase();
    if (fn) flaggedPowerNetsUpper.add(fn);
  }
  const INTERMEDIATE_LOCAL_RAIL_SUFFIX_RE =
    /(?:_IN|_RAW|_PRE|_FILT|_PROT|_UNREG|_SW|_LX|_BOOT|_BST|_MID|_STAGE\d*|_FUSED|_UNFUSED)$/i;

  // Pre-normalize hand-split `"x,y"` coordinate wire chains (10-grid snap + hairpin corner pullback)
  const anchoredFlagPortCoords: Point2D[] = [];
  for (const fl of flags) {
    for (const ps of [fl.pin, ...(fl.pins ?? [])]) {
      if (!ps) continue;
      const cp = parseCoordEndpoint(ps);
      if (cp) anchoredFlagPortCoords.push({ x: cp.x, y: cp.y });
    }
  }
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const cp = parseCoordEndpoint(ps);
      if (cp) anchoredFlagPortCoords.push({ x: cp.x, y: cp.y });
    }
  }
  const chainNorm = normalizeManualWireChains(wires, {
    resolveEndpoint,
    anchoredPoints: anchoredFlagPortCoords,
    bodyObstacles: obstacles.map((o) => o.bodyBBox),
    forbiddenPins: allPinPoints,
    existingWires: drawnWires,
  });
  if (chainNorm.corrections.length > 0) {
    styleCorrections.push(...chainNorm.corrections);
  }

  // Sync same-batch bare `flags.at` coordinates whenever `normalizeManualWireChains` snapped
  // a matching bare wire endpoint or bus axis to the 10-grid (eliminates 5-grid wire/flag disconnects!).
  const remapBatchBareFlagCoord = (
    rawPt: Point2D,
    net?: string,
  ): { x: number; y: number; changed: boolean } => {
    const key = `${roundHalf(rawPt.x)},${roundHalf(rawPt.y)}`;
    const direct = chainNorm.remappedCoords.get(key);
    if (direct) {
      return { x: direct.x, y: direct.y, changed: true };
    }
    let x = roundHalf(rawPt.x);
    let y = roundHalf(rawPt.y);
    let changed = false;
    const netUp = net?.trim().toUpperCase() ?? '';
    for (const seg of chainNorm.snappedSegments) {
      if (seg.net && netUp && seg.net.trim().toUpperCase() !== netUp) continue;
      if (seg.axis === 'x') {
        if (Math.abs(x - seg.oldVal) <= 0.5 && y >= seg.spanMin - 0.5 && y <= seg.spanMax + 0.5) {
          x = seg.newVal;
          changed = true;
        }
      } else {
        if (Math.abs(y - seg.oldVal) <= 0.5 && x >= seg.spanMin - 0.5 && x <= seg.spanMax + 0.5) {
          y = seg.newVal;
          changed = true;
        }
      }
    }
    return { x, y, changed };
  };

  // Order-independent Batch Union-Find across existing canvas wires + all incoming wires + flag/port anchors
  const batchAnchors: Array<{ pt: Point2D; net?: string }> = [];
  for (const fl of flags) {
    if (fl.at?.trim()) {
      const cp = parseCoordEndpoint(fl.at.trim());
      if (cp) {
        const synced = remapBatchBareFlagCoord(cp, fl.net);
        batchAnchors.push({ pt: { x: synced.x, y: synced.y }, net: fl.net });
      }
    }
    for (const ps of [fl.pin, ...(fl.pins ?? [])]) {
      if (!ps) continue;
      for (const ep of resolveFlagEndpoints(ps)) {
        batchAnchors.push({ pt: { x: ep.x, y: ep.y }, net: fl.net });
      }
    }
  }
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const ep = resolveEndpoint(ps);
      if (ep) batchAnchors.push({ pt: { x: ep.x, y: ep.y }, net: po.net });
    }
  }
  const resolvedBatchForUf = chainNorm.wires.map((w) => ({
    fromEp: resolveEndpoint(w.from),
    toEp: resolveEndpoint(w.to),
    fromIsBareCoord: Boolean(parseCoordEndpoint(w.from)),
    toIsBareCoord: Boolean(parseCoordEndpoint(w.to)),
    net: w.net,
  }));
  const batchNetGroups = buildBatchWireNetGroups(drawnWires, resolvedBatchForUf, batchAnchors);
  for (let wi = 0; wi < resolvedBatchForUf.length; wi++) {
    const item = resolvedBatchForUf[wi];
    if (item.fromEp && item.toEp && Math.abs(item.fromEp.y - item.toEp.y) <= 0.5 && Math.abs(item.fromEp.x - item.toEp.x) > 0.5) {
      batchGroupHasHoriz.add(batchNetGroups.batchGroup[wi]);
    }
  }
  for (let i = 0; i < batchNetGroups.existingGroup.length; i++) {
    drawnWires[i].groupId = batchNetGroups.existingGroup[i];
    if (!drawnWires[i].net) {
      const gn = batchNetGroups.groupNet.get(batchNetGroups.existingGroup[i]);
      if (gn) drawnWires[i].net = gn;
    }
  }

  // Track which batch physical islands already receive a matching NetPort in this call (or on canvas)
  // so we don't paint a duplicate wire text label right next to an identical NetPort (e.g. STG11_OUT)!
  const portedBatchGroupNets = new Set<string>();
  const portEndpointsByNet = new Map<string, Point2D[]>();
  const addPortPt = (netRaw: string | undefined, pt: Point2D) => {
    const nu = netRaw?.trim().toUpperCase();
    if (!nu || classifyPowerOrGroundNet(nu)) return;
    const arr = portEndpointsByNet.get(nu) ?? [];
    arr.push(pt);
    portEndpointsByNet.set(nu, arr);
  };
  for (const po of ports) {
    for (const ps of [po.pin, ...(po.pins ?? [])]) {
      if (!ps) continue;
      const ep = resolveEndpoint(ps);
      if (ep) addPortPt(po.net, ep);
    }
  }
  for (const fb of usedFlagBoxes) {
    if (!fb.anchor) continue;
    const pv = allPortVisuals.find((p) => p.id && p.id === fb.id);
    if (pv?.net) addPortPt(pv.net, fb.anchor);
  }
  if (portEndpointsByNet.size > 0) {
    for (let wi = 0; wi < resolvedBatchForUf.length; wi++) {
      const gid = batchNetGroups.batchGroup[wi];
      const item = resolvedBatchForUf[wi];
      const candNets = [item.net?.trim().toUpperCase(), batchNetGroups.groupNet.get(gid)].filter(
        (n): n is string => Boolean(n),
      );
      for (const nu of candNets) {
        const pts = portEndpointsByNet.get(nu);
        if (!pts) continue;
        if (
          pts.some(
            (pt) =>
              (item.fromEp && Math.abs(pt.x - item.fromEp.x) <= 0.5 && Math.abs(pt.y - item.fromEp.y) <= 0.5) ||
              (item.toEp && Math.abs(pt.x - item.toEp.x) <= 0.5 && Math.abs(pt.y - item.toEp.y) <= 0.5),
          )
        ) {
          portedBatchGroupNets.add(`${gid}:${nu}`);
        }
      }
    }
  }

  for (let wi = 0; wi < chainNorm.wires.length; wi++) {
    const w = chainNorm.wires[wi];
    const p1 = resolveEndpoint(w.from);
    const p2 = resolveEndpoint(w.to);
    if (!p1) {
      errors.push(`wire ${w.from} -> ${w.to}: 未找到起点 "${w.from}"`);
      continue;
    }
    if (!p2) {
      errors.push(`wire ${w.from} -> ${w.to}: 未找到终点 "${w.to}"`);
      continue;
    }
    const myGroupId = batchNetGroups.batchGroup[wi];
    const ufNetUp = batchNetGroups.groupNet.get(myGroupId);

    // Standard guardrail: do NOT attach blue NET text labels onto global power/GND wires (clutters pins; use Power/GND flags!)
    // Exception: preserve explicit wire labels on local intermediate power nodes (e.g. VBUS_IN before a fuse,
    // VIN_RAW before filtering) when no matching VCC flag exists for that net on the page.
    // Also omit redundant wire text labels when an identical NetPort is already attached to this exact physical island!
    const rawWireNet = w.net?.trim() || undefined;
    let wireNetLabel = rawWireNet;
    if (wireNetLabel) {
      const netUp = wireNetLabel.toUpperCase();
      const railKind = classifyPowerOrGroundNet(wireNetLabel);
      if (railKind) {
        const isLocalIntermediatePower =
          railKind === 'VCC' &&
          INTERMEDIATE_LOCAL_RAIL_SUFFIX_RE.test(netUp) &&
          !flaggedPowerNetsUpper.has(netUp);
        if (!isLocalIntermediatePower) {
          styleCorrections.push(
            `规范纠偏: 导线 (${w.from}->${w.to}) 上的电源/地网络 '${wireNetLabel}' 已省略普通导线网络标签（避免压字）；电源与地请统一用 flags 挂标准 ${railKind} 符号。`,
          );
          wireNetLabel = undefined;
        }
      } else if (portedBatchGroupNets.has(`${myGroupId}:${netUp}`)) {
        styleCorrections.push(
          `去重优化: 网络 '${wireNetLabel}' 已在本物理连通组挂接同名网络端口 (NetPort)，已省略导线重复网名标签避免叠字。`,
        );
        wireNetLabel = undefined;
      }
    }

    // Anti-redundant U-loop guard: ONLY skip when BOTH endpoints are real component pins already
    // physically connected by existing wires (never skip explicit coordinate corridor segments!).
    if (
      !wireNetLabel &&
      w.style !== 'direct' &&
      p1.hasPinDirection &&
      p2.hasPinDirection &&
      arePointsConnectedByDrawnWires(p1, p2)
    ) {
      styleCorrections.push(
        `防自环跳过: ${w.from} 与 ${w.to} 已存在物理连通导线，已跳过重复拉线以避免产生冗余 U 形并联环。`,
      );
      continue;
    }

    // Pad component body obstacles slightly (+4) AND include placed netflag/netport bboxes
    // so new wires never slice through Power/GND flags or NetPorts!
    const bodyObstacles: BBox[] = obstacles.map((obs) => {
      const padded = expandBBox(obs.bodyBBox, 4);
      const containsEp =
        (p1.x >= padded.minX && p1.x <= padded.maxX && p1.y >= padded.minY && p1.y <= padded.maxY) ||
        (p2.x >= padded.minX && p2.x <= padded.maxX && p2.y >= padded.minY && p2.y <= padded.maxY);
      return containsEp ? obs.bodyBBox : padded;
    });
    for (const fb of usedFlagBoxes) {
      const box = fb.box;
      const touchesEp =
        (p1.x >= box.minX - 1 && p1.x <= box.maxX + 1 && p1.y >= box.minY - 1 && p1.y <= box.maxY + 1) ||
        (p2.x >= box.minX - 1 && p2.x <= box.maxX + 1 && p2.y >= box.minY - 1 && p2.y <= box.maxY + 1);
      if (!touchesEp) {
        bodyObstacles.push(box);
      }
    }

    // Order-independent same-net set: combines live endpoint connectivity + Batch Union-Find group!
    // Never treats same-batch T-junctioned stubs (e.g. J1.1..4 drawn before vertical bus) as foreign obstacles!
    bodyObstacles.push(...pinLegs);
    const wireNetUp = rawWireNet?.toUpperCase() || ufNetUp;
    const p1SameNet = collectConnectedWireIndices(p1);
    const p2SameNet = collectConnectedWireIndices(p2);
    const sameNetAll = new Set<number>([...p1SameNet, ...p2SameNet]);
    const endpointNets = new Set([wireNetUp, ...Array.from(sameNetAll, i => drawnWires[i].net)]
      .filter((n): n is string => !!n && !n.startsWith('$')));
    if (endpointNets.size > 1) {
      errors.push(`wire ${w.from} -> ${w.to}: 端点已属于不同网络 ${[...endpointNets].join(' / ')}，拒绝短接。`);
      continue;
    }
    for (let i = 0; i < drawnWires.length; i++) {
      if (drawnWires[i].groupId === myGroupId || (wireNetUp && drawnWires[i].net === wireNetUp)) sameNetAll.add(i);
    }

    const avoidWires: Array<[Point2D, Point2D]> = [];
    for (let i = 0; i < drawnWires.length; i++) {
      if (sameNetAll.has(i)) continue;
      avoidWires.push([drawnWires[i].a, drawnWires[i].b]);
    }

    // Honest geometry boundary:
    // 1. Explicit pure-coordinate orthogonal segments (`x1,y1 -> x2,y2`) are ALWAYS drawn as exact direct
    //    segments (never silently detoured 10 mil sideways by A* to break intentional T-junctions!).
    // 2. Parallel same-direction pins aligned perpendicular to their axis (e.g. vertical shunt caps C8.1 -> C9.1
    //    both pointing up 90° on the same horizontal rail y=705) automatically use `style: 'direct'` when
    //    body/pin/wire-clear — BOTH for explicit `direct` and default `nets` (`style === undefined`) —
    //    so parallel decoupling caps NEVER get mangled into upward U-arch detours!
    // 3. Diagonal or body-backtracking `direct` wires off a pin still downgrade safely to orthogonal routing.
    let effectiveStyle: 'L_HV' | 'L_VH' | 'direct' | undefined = w.style;
    const isFromBareCoord = Boolean(parseCoordEndpoint(w.from));
    const isToBareCoord = Boolean(parseCoordEndpoint(w.to));
    const rawSpan = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const rawCollinear = Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01;
    const isParallelAlignedPinRail = (() => {
      if (!(rawSpan > 0.01 && rawCollinear && p1.hasPinDirection && p2.hasPinDirection)) return false;
      const p1Rot = normalizeRotation90(p1.rotation);
      const p2Rot = normalizeRotation90(p2.rotation);
      if (p1Rot !== p2Rot) return false;
      const horizBetweenVertPins = Math.abs(p1.y - p2.y) < 0.01 && (p1Rot === 90 || p1Rot === 270);
      const vertBetweenHorizPins = Math.abs(p1.x - p2.x) < 0.01 && (p1Rot === 0 || p1Rot === 180);
      if (!horizBetweenVertPins && !vertBetweenHorizPins) return false;
      if (
        obstacles.some((o) => {
          const ownsEnd =
            pinByCoordKey.get(`${p1.x},${p1.y}`)?.primitiveId === o.primitiveId ||
            pinByCoordKey.get(`${p2.x},${p2.y}`)?.primitiveId === o.primitiveId;
          return !ownsEnd && segmentIntersectsRect(p1, p2, o.bodyBBox);
        })
      ) {
        return false;
      }
      if (
        allPinPoints.some(
          (fp) =>
            (Math.abs(fp.x - p1.x) > 0.5 || Math.abs(fp.y - p1.y) > 0.5) &&
            (Math.abs(fp.x - p2.x) > 0.5 || Math.abs(fp.y - p2.y) > 0.5) &&
            pointOnSegment(fp, p1, p2, 0.5),
        )
      ) {
        return false;
      }
      if (avoidWires.some(([wa, wb]) => segmentsFormUnintendedJunction(p1, p2, wa, wb, 0.5))) {
        return false;
      }
      if (
        pinLegEntries.some((entry) => {
          const isEndTip =
            (Math.abs(entry.tip.x - p1.x) <= 0.5 && Math.abs(entry.tip.y - p1.y) <= 0.5) ||
            (Math.abs(entry.tip.x - p2.x) <= 0.5 && Math.abs(entry.tip.y - p2.y) <= 0.5);
          return !isEndTip && segmentIntersectsRect(p1, p2, entry.box);
        })
      ) {
        return false;
      }
      return true;
    })();
    if (isFromBareCoord && isToBareCoord && rawCollinear && rawSpan > 0.01) {
      effectiveStyle = 'direct';
    } else if (isParallelAlignedPinRail && (effectiveStyle === undefined || effectiveStyle === 'direct')) {
      effectiveStyle = 'direct';
    } else if (effectiveStyle === 'direct' && rawSpan > 0.01 && (p1.hasPinDirection || p2.hasPinDirection)) {
      const d1Raw = p1.hasPinDirection
        ? (p2.x - p1.x) * dirVectorFromRotation(p1.rotation).dx +
          (p2.y - p1.y) * dirVectorFromRotation(p1.rotation).dy
        : 1;
      const d2Raw = p2.hasPinDirection
        ? (p1.x - p2.x) * dirVectorFromRotation(p2.rotation).dx +
          (p1.y - p2.y) * dirVectorFromRotation(p2.rotation).dy
        : 1;
      if (!rawCollinear || d1Raw < -0.01 || d2Raw < -0.01 || (d1Raw <= 0.01 && d2Raw <= 0.01)) {
        effectiveStyle = undefined;
        styleCorrections.push(
          `顺向出线保护: ${w.from} -> ${w.to} 的 style='direct' 会向器件本体回折或斜连，已自动改为正交路由（日常请留空 style 由引擎自动避障）。`,
        );
      }
    }

    // Choose routing direction to tap existing trunk cleanly:
    // - If p2 already sits on a trunk (e.g. J1.B4A9 -> D1.1 where J1.A4B9 -> D1.1 is already drawn), route p1 -> p2's trunk!
    // - Else if p1 already sits on a trunk and p2 is a fresh leaf (e.g. R1.1 -> D2.1 after J1.A5 -> R1.1), route p2 -> p1's trunk!
    let routeStart = p1;
    let routeEnd = p2;
    let targetTrunkSegments: Array<[Point2D, Point2D]> = [];
    let bareTrunkTipEnd: Point2D | null = null;
    if (effectiveStyle !== 'direct' && effectiveStyle !== 'L_HV' && effectiveStyle !== 'L_VH') {
      const p2OnlyTrunks = Array.from(p2SameNet).filter((i) => !p1SameNet.has(i));
      const p1OnlyTrunks = Array.from(p1SameNet).filter((i) => !p2SameNet.has(i));
      if (p2OnlyTrunks.length > 0) {
        targetTrunkSegments = p2OnlyTrunks.map((i) => [drawnWires[i].a, drawnWires[i].b]);
        if (isToBareCoord) bareTrunkTipEnd = { x: p2.x, y: p2.y };
      } else if (p1OnlyTrunks.length > 0) {
        routeStart = p2;
        routeEnd = p1;
        targetTrunkSegments = p1OnlyTrunks.map((i) => [drawnWires[i].a, drawnWires[i].b]);
        if (isFromBareCoord) bareTrunkTipEnd = { x: p1.x, y: p1.y };
      }
    }

    try {
      const labelWidthHint =
        w.show_label === true && wireNetLabel
          ? Math.max(40, Math.min(90, wireNetLabel.length * 5.5))
          : 0;
      const pinExitGuards = allPinExitGates
        .filter(
          (g) =>
            (Math.abs(g.pinX - p1.x) > 0.5 || Math.abs(g.pinY - p1.y) > 0.5) &&
            (Math.abs(g.pinX - p2.x) > 0.5 || Math.abs(g.pinY - p2.y) > 0.5),
        )
        .map((g) => ({ x: g.x, y: g.y, axis: g.axis }));

      const line = routeOrthogonalWire(routeStart, routeEnd, {
        style: effectiveStyle,
        bodyObstacles,
        forbiddenPins: allPinPoints,
        forbiddenPinExits: pinExitGuards,
        avoidWireSegments: avoidWires,
        targetTrunkSegments,
        softPenaltyBoxes: textSoftBoxes,
        preferHorizontalForLabelWidth: labelWidthHint,
      });

      // Instant 0ms local physical short check (catches Pass-2 fallback OR manual `style:'direct'` collinear/T-junction shorts immediately!)
      const newSegs = extractRawWireSegments(line);
      let detectedShortHint: string | null = null;
      for (const [sa, sb] of newSegs) {
        for (const [wa, wb] of avoidWires) {
          if (segmentsFormUnintendedJunction(sa, sb, wa, wb, 0.5)) {
            detectedShortHint = `与异网既有导线 (${wa.x},${wa.y})-(${wb.x},${wb.y}) 共线重叠或误 T 接`;
            break;
          }
        }
        if (detectedShortHint) break;
        for (const fp of allPinPoints) {
          if (
            (Math.abs(fp.x - p1.x) <= 0.5 && Math.abs(fp.y - p1.y) <= 0.5) ||
            (Math.abs(fp.x - p2.x) <= 0.5 && Math.abs(fp.y - p2.y) <= 0.5)
          ) {
            continue;
          }
          if (pointOnSegment(fp, sa, sb, 0.5)) {
            detectedShortHint = `擦碰无关引脚 (${fp.x},${fp.y})`;
            break;
          }
        }
        if (detectedShortHint) break;
      }

      if (detectedShortHint) throw Error(`短路拦截: ${detectedShortHint}，已拒绝落线。`);
      if (newSegs.some(([a,b]) => pinLegs.some(box => segmentIntersectsRect(a,b,box)) ||
          obstacles.some(o => segmentIntersectsRect(a,b,o.bodyBBox)))) {
        throw Error('无安全通道，路径穿过引脚腿或器件本体，已拒绝落线。');
      }
      const first = newSegs[0]?.[0];
      const last = newSegs.at(-1)?.[1];
      if (!first || Math.hypot(first.x - routeStart.x, first.y - routeStart.y) > 0.5 ||
          !last || !(Math.hypot(last.x - routeEnd.x, last.y - routeEnd.y) <= 0.5 ||
          targetTrunkSegments.some(([a,b]) => pointOnSegment(last,a,b)))) {
        throw Error('路径未到达终点或其物理干线，已拒绝落线。');
      }

      // Track if `targetTrunkSegments` tapped early before a bare-coord trunk tip (e.g. U2.2 tapping at x=1130 instead of x=1150)
      if (bareTrunkTipEnd && newSegs.length > 0) {
        const lastPt = newSegs[newSegs.length - 1][1];
        const touchesOrigTip = newSegs.some(
          ([sa, sb]) =>
            (Math.abs(sa.x - bareTrunkTipEnd!.x) <= 0.5 && Math.abs(sa.y - bareTrunkTipEnd!.y) <= 0.5) ||
            (Math.abs(sb.x - bareTrunkTipEnd!.x) <= 0.5 && Math.abs(sb.y - bareTrunkTipEnd!.y) <= 0.5),
        );
        if (!touchesOrigTip) {
          earlyTruncatedTrunkTips.push({ origTip: bareTrunkTipEnd, tapPt: lastPt });
        }
      }

      const wireOwnerComps = new Set<string>();
      const c1 = pinByCoordKey.get(`${p1.x},${p1.y}`)?.primitiveId;
      const c2 = pinByCoordKey.get(`${p2.x},${p2.y}`)?.primitiveId;
      if (c1) wireOwnerComps.add(c1);
      if (c2) wireOwnerComps.add(c2);

      await createWireSeg(line, wireNetLabel, rawWireNet || ufNetUp, myGroupId, wireOwnerComps, w.show_label);
    } catch (err) {
      errors.push(`wire ${w.from} -> ${w.to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const samePt = (a: Point2D, b: Point2D) => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5;

  const collectOwnNetWireSet = (eps: Point2D[], myNetUp?: string): Set<number> => {
    const own = new Set<number>();
    for (const ep of eps) {
      for (const idx of collectConnectedWireIndices(ep)) {
        const net = drawnWires[idx].net;
        if (!myNetUp || !net || net.startsWith('$') || net === myNetUp) own.add(idx);
      }
    }
    return own;
  };

  // Helper: check whether segment [a, b] would short onto a foreign wire (collinear overlap OR perpendicular T-junction/endpoint touch!)
  // Uses full connected-component same-net membership so own-net bus wires (e.g. C28.1-C29.1) NEVER falsely trigger `短路风险`!
  const segmentHitsForeignWire = (
    eps: Point2D[],
    a: Point2D,
    b: Point2D,
    myNet?: string,
  ): boolean => {
    const myNetUp = myNet?.trim().toUpperCase();
    const ownSet = collectOwnNetWireSet(eps, myNetUp);
    for (let i = 0; i < drawnWires.length; i++) {
      if (ownSet.has(i)) continue;
      const w = drawnWires[i];
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (segmentsFormUnintendedJunction(a, b, w.a, w.b)) return true;
    }
    return false;
  };

  // Helper: check whether an orthogonal segment [a, b] crosses over a foreign wire (even a clean X-crossing),
  // so boundary flags like top-edge GND (J1.A1B12) can prefer a zero-crossing escape into open sky above VBUS!
  const segmentCrossesForeignWire = (
    eps: Point2D[],
    a: Point2D,
    b: Point2D,
    myNet?: string,
  ): boolean => {
    const myNetUp = myNet?.trim().toUpperCase();
    const ownSet = collectOwnNetWireSet(eps, myNetUp);
    const isH = Math.abs(a.y - b.y) <= 0.5;
    const isV = Math.abs(a.x - b.x) <= 0.5;
    if (!isH && !isV) return false;
    const aMinX = Math.min(a.x, b.x);
    const aMaxX = Math.max(a.x, b.x);
    const aMinY = Math.min(a.y, b.y);
    const aMaxY = Math.max(a.y, b.y);
    for (let i = 0; i < drawnWires.length; i++) {
      if (ownSet.has(i)) continue;
      const w = drawnWires[i];
      if (myNetUp && w.net && w.net === myNetUp) continue;
      const wH = Math.abs(w.a.y - w.b.y) <= 0.5;
      const wV = Math.abs(w.a.x - w.b.x) <= 0.5;
      if (isV && wH) {
        const x = a.x;
        const y = w.a.y;
        const wMinX = Math.min(w.a.x, w.b.x);
        const wMaxX = Math.max(w.a.x, w.b.x);
        if (x > wMinX + 0.5 && x < wMaxX - 0.5 && y > aMinY + 0.5 && y < aMaxY - 0.5) return true;
      } else if (isH && wV) {
        const y = a.y;
        const x = w.a.x;
        const wMinY = Math.min(w.a.y, w.b.y);
        const wMaxY = Math.max(w.a.y, w.b.y);
        if (y > wMinY + 0.5 && y < wMaxY - 0.5 && x > aMinX + 0.5 && x < aMaxX - 0.5) return true;
      }
    }
    return false;
  };

  // Helper: check whether an anchor point (fx, fy) directly causes a hard short (lands outside sheet, inside body, on unrelated pin, or on a foreign wire)
  const hasHardAnchorShort = (
    eps: Point2D[],
    fx: number,
    fy: number,
    myNet?: string,
  ): boolean => {
    if (!isPointInsideSheet(fx, fy)) return true;
    const pt: Point2D = { x: fx, y: fy };
    for (const obs of obstacles) {
      if (fx > obs.bodyBBox.minX + 0.5 && fx < obs.bodyBBox.maxX - 0.5 && fy > obs.bodyBBox.minY + 0.5 && fy < obs.bodyBBox.maxY - 0.5) {
        return true;
      }
    }
    for (const p of allPinPoints) {
      if (eps.some((ep) => samePt(p, ep))) continue;
      if (samePt(p, pt)) return true;
    }
    const myNetUp = myNet?.trim().toUpperCase();
    const ownSet = collectOwnNetWireSet(eps, myNetUp);
    for (let i = 0; i < drawnWires.length; i++) {
      if (ownSet.has(i)) continue;
      const w = drawnWires[i];
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (pointOnSegment(pt, w.a, w.b, 0.5)) return true;
    }
    return false;
  };

  // Helper: detect whether placing a flag/port at (px, py) with body `box` lands INLINE on an existing wire
  // physically attached to `ep`. A separate same-name island cannot host its branch.
  // Foreign wires are intentionally excluded here so they are handled by short-circuit avoidance instead of T-branching.
  const findOwnInlineWireHit = (
    ep: RouteEndpoint,
    px: number,
    py: number,
    box: BBox,
    myNet?: string,
  ): TrackedWireSegment | undefined => {
    const pt: Point2D = { x: px, y: py };
    const myNetUp = myNet?.trim().toUpperCase();
    let fallbackPtHit: TrackedWireSegment | undefined;
    let fallbackEpBoxHit: TrackedWireSegment | undefined;
    let fallbackBoxHit: TrackedWireSegment | undefined;
    const connected = collectConnectedWireIndices(ep);
    for (const [i, w] of drawnWires.entries()) {
      const touchesEp = pointOnSegment(ep, w.a, w.b, 0.5);
      if (myNetUp && w.net && !w.net.startsWith('$') && w.net !== myNetUp) continue;
      if (!connected.has(i)) continue;
      if (pointOnSegment(pt, w.a, w.b, 0.5)) {
        if (touchesEp) return w;
        if (!fallbackPtHit) fallbackPtHit = w;
        continue;
      }
      if (segIntersectsBox(w.a, w.b, box)) {
        if (touchesEp && !fallbackEpBoxHit) fallbackEpBoxHit = w;
        else if (!fallbackBoxHit) fallbackBoxHit = w;
      }
    }
    return fallbackPtHit ?? fallbackEpBoxHit ?? fallbackBoxHit;
  };

  // Helper: detect if a coordinate endpoint sits at the FREE OPEN TIP of a single wire stub
  // (not inline mid-wire and not a multi-way junction). Returns outward continuation direction (0/90/180/270) or null.
  const inferOpenWireTipDirection = (pt: Point2D, myNet?: string): number | null => {
    const myNetUp = myNet?.trim().toUpperCase();
    const incomingDirs = new Set<number>();
    for (const w of drawnWires) {
      if (!pointOnSegment(pt, w.a, w.b, 0.5)) continue;
      if (myNetUp && w.net && w.net !== myNetUp) return null;
      const atA = samePt(pt, w.a);
      const atB = samePt(pt, w.b);
      if (!atA && !atB) {
        // Strictly inside segment interior -> inline on through-wire, NOT a free tip
        return null;
      }
      const other = atA ? w.b : w.a;
      const dx = other.x - pt.x;
      const dy = other.y - pt.y;
      if (Math.hypot(dx, dy) <= 0.5) continue;
      let dirToOther: number;
      if (Math.abs(dx) >= Math.abs(dy)) {
        dirToOther = dx > 0 ? 0 : 180;
      } else {
        dirToOther = dy > 0 ? 90 : 270;
      }
      incomingDirs.add(dirToOther);
    }
    if (incomingDirs.size !== 1) return null;
    const onlyIn = Array.from(incomingDirs)[0];
    return normalizeRotation90((onlyIn + 180) % 360);
  };

  // Helper: check whether placing a Power/GND symbol at (fx, fy) goes outside sheet or collides with nearby bodies, text boxes, other pins, wires, or flags
  const hasFlagCollision = (
    epOrList: Point2D | Point2D[],
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    fx: number,
    fy: number,
    flagRot: number,
    myNet?: string,
    allowTouchingOpenTipAt?: Point2D,
    checkComponentText = true,
  ): boolean => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    const fbox = estimateFlagBBox(kind, fx, fy, flagRot, myNet);
    // 0. Must stay inside sheet drawable area & outside title block (prevents OBJECTOUTSIDESHEET!)
    if (!isBoxInsideSheet(fbox)) return true;
    // 1. Overlaps another flag/port symbol
    if (usedFlagBoxes.some((b) => bboxesOverlap(fbox, b.box, true))) return true;
    // 2. Cuts into any component body or unrelated pin leg shank
    if (obstacles.some((o) => bboxesOverlap(fbox, o.bodyBBox, true))) return true;
    if (pinLegEntries.some((leg) => !eps.some((ep) => samePt(ep, leg.tip)) && bboxesOverlap(fbox, leg.box, true))) {
      return true;
    }
    // 2b. Overlaps Ref/Value silkscreen text boxes of foreign components (e.g. R1 value text) or own horizontal 2-pin component (e.g. FB1)
    if (checkComponentText) {
      const ownerCompIds = new Set<string>();
      for (const ep of eps) {
        const m = pinByCoordKey.get(`${ep.x},${ep.y}`);
        if (m) ownerCompIds.add(m.primitiveId);
      }
      for (const o of obstacles) {
        const isOwner = ownerCompIds.has(o.primitiveId);
        const isOwnHoriz2Pin =
          isOwner &&
          o.pinCount === 2 &&
          o.fullBBox.maxX - o.fullBBox.minX >= o.fullBBox.maxY - o.fullBBox.minY;
        if (isOwner && !isOwnHoriz2Pin) continue;
        const textBoxes = estimateComponentTextBBoxes(
          o.bodyBBox,
          o.fullBBox,
          o.pinCount,
          o.ref,
          o.displayValue,
        );
        if (textBoxes.some((tb) => bboxesOverlap(fbox, tb, true))) return true;
      }
    }
    // 3. Smashes onto any unrelated component pin (e.g. adjacent 10-mil pitch pin below/above!)
    for (const pt of allPinPoints) {
      if (eps.some((ep) => samePt(pt, ep))) continue;
      if (pt.x >= fbox.minX && pt.x <= fbox.maxX && pt.y >= fbox.minY && pt.y <= fbox.maxY) {
        return true;
      }
    }
    // 4. Never place a flag inline on ANY existing wire (even same-net!) or slicing a foreign wire.
    //    When capping a free open stub tip (allowTouchingOpenTipAt), permit the stub wire whose endpoint IS that tip
    //    as long as the wire extends strictly AWAY from the flag body (does not cut across the symbol interior).
    const myNetUp = myNet?.trim().toUpperCase();
    for (const w of drawnWires) {
      if (allowTouchingOpenTipAt && (samePt(allowTouchingOpenTipAt, w.a) || samePt(allowTouchingOpenTipAt, w.b))) {
        const other = samePt(allowTouchingOpenTipAt, w.a) ? w.b : w.a;
        const innerBox: BBox = {
          minX: fbox.minX + 3,
          minY: fbox.minY + 3,
          maxX: fbox.maxX - 3,
          maxY: fbox.maxY - 3,
        };
        const cutsInterior =
          innerBox.minX < innerBox.maxX &&
          innerBox.minY < innerBox.maxY &&
          segIntersectsBox(w.a, w.b, innerBox);
        const otherInsideFlag =
          other.x >= fbox.minX + 1 &&
          other.x <= fbox.maxX - 1 &&
          other.y >= fbox.minY + 1 &&
          other.y <= fbox.maxY - 1;
        if (!cutsInterior && !otherInsideFlag) {
          continue;
        }
      }
      if (pointOnSegment({ x: fx, y: fy }, w.a, w.b, 0.5)) return true;
      if (segIntersectsBox(w.a, w.b, fbox)) return true;
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
    }
    return false;
  };

  // Helper: identify a foreign component (body or horizontal 2-pin silkscreen) blocking a NetPort at (px, py)
  const findBlockingPartForPort = (
    epOrList: Point2D | Point2D[],
    wireDir: number,
    px: number,
    py: number,
    myNet?: string,
  ): string | null => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    const pbox = estimatePortBBox(wireDir, px, py, myNet);
    const ownerCompIds = new Set<string>();
    for (const ep of eps) {
      const m = pinByCoordKey.get(`${ep.x},${ep.y}`);
      if (m) ownerCompIds.add(m.primitiveId);
    }
    for (const o of obstacles) {
      if (bboxesOverlap(pbox, o.bodyBBox, true)) {
        return ownerCompIds.has(o.primitiveId) ? null : o.ref;
      }
      // Also guard foreign horizontal 2-pin silkscreen Ref/Value boxes (e.g. C303 Ref text sitting right below CAN_TX!)
      if (!ownerCompIds.has(o.primitiveId) && o.pinCount === 2) {
        const isVert = o.fullBBox.maxY - o.fullBBox.minY > o.fullBBox.maxX - o.fullBBox.minX;
        if (!isVert) {
          const cx = (o.bodyBBox.minX + o.bodyBBox.maxX) / 2;
          const topRefBox: BBox = {
            minX: cx - 16,
            maxX: cx + 16,
            minY: o.bodyBBox.maxY + 1,
            maxY: o.bodyBBox.maxY + 12,
          };
          const botValBox: BBox = {
            minX: cx - 22,
            maxX: cx + 22,
            minY: o.bodyBBox.minY - 12,
            maxY: o.bodyBBox.minY - 1,
          };
          if (bboxesOverlap(pbox, topRefBox, true) || bboxesOverlap(pbox, botValBox, true)) {
            return o.ref;
          }
        }
      }
    }
    return null;
  };

  // Helper: check whether placing a NetPort at (px, py) along wireDir goes outside sheet or collides with obstacles/pins/wires/flags
  const hasPortCollision = (
    epOrList: Point2D | Point2D[],
    wireDir: number,
    px: number,
    py: number,
    myNet?: string,
  ): boolean => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    const pbox = estimatePortBBox(wireDir, px, py, myNet);
    if (!isBoxInsideSheet(pbox)) return true;
    if (usedFlagBoxes.some((b) => bboxesOverlap(pbox, b.box, true))) return true;
    for (const o of obstacles) {
      if (bboxesOverlap(pbox, o.bodyBBox, true)) return true;
    }
    if (pinLegEntries.some((leg) => !eps.some((ep) => samePt(ep, leg.tip)) && bboxesOverlap(pbox, leg.box, true))) {
      return true;
    }
    if (findBlockingPartForPort(eps, wireDir, px, py, myNet)) return true;
    for (const pt of allPinPoints) {
      if (eps.some((ep) => samePt(pt, ep))) continue;
      if (pt.x >= pbox.minX && pt.x <= pbox.maxX && pt.y >= pbox.minY && pt.y <= pbox.maxY) {
        return true;
      }
    }
    for (const w of drawnWires) {
      if (pointOnSegment({ x: px, y: py }, w.a, w.b, 0.5)) return true;
      if (segIntersectsBox(w.a, w.b, pbox)) return true;
    }
    return false;
  };

  // Helper: T-branch a Power/GND flag cleanly perpendicular OFF an existing wire (never inline on the wire!)
  const tryTBranchFlagOffWire = async (
    ep: RouteEndpoint,
    wire: TrackedWireSegment,
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    sourceLabel?: string,
  ): Promise<boolean> => {
    const vec = dirVectorFromRotation(ep.rotation);
    const isHoriz = Math.abs(wire.a.y - wire.b.y) <= 0.5;
    const isVert = Math.abs(wire.a.x - wire.b.x) <= 0.5;

    if (isHoriz) {
      const wy = wire.a.y;
      const wMinX = Math.min(wire.a.x, wire.b.x);
      const wMaxX = Math.max(wire.a.x, wire.b.x);
      // Prefer aligning directly with an existing vertical branch/corner touching this horizontal wire
      // (e.g. U1.SYS vertical line meeting L1.2's horizontal wire at (630,680)) to form a clean single-dot "+" cross!
      const myNetUp = net.trim().toUpperCase();
      const alignedJunctionXs: number[] = [];
      for (const dw of drawnWires) {
        if (Math.abs(dw.a.x - dw.b.x) > 0.5) continue; // vertical segments only
        if (dw.net && myNetUp && dw.net !== myNetUp) continue;
        const vx = dw.a.x;
        if (vx < wMinX - 0.5 || vx > wMaxX + 0.5) continue;
        if (Math.abs(dw.a.y - wy) <= 0.5 || Math.abs(dw.b.y - wy) <= 0.5) {
          const rx = roundHalf(vx);
          if (!alignedJunctionXs.includes(rx)) alignedJunctionXs.push(rx);
        }
      }
      const midX = snapBetween((wMinX + wMaxX) / 2, wMinX, wMaxX, SCHEMATIC_GRID);
      const tapCandidates = Array.from(
        new Set(
          [
            ...alignedJunctionXs,
            snapBetween(ep.x + vec.dx * 20, wMinX, wMaxX, SCHEMATIC_GRID),
            midX,
            snapBetween(midX + 20, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(midX - 20, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(ep.x + vec.dx * 30, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(ep.x + vec.dx * 10, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(ep.x, wMinX, wMaxX, SCHEMATIC_GRID),
          ].filter((tx) => tx >= wMinX - 0.5 && tx <= wMaxX + 0.5),
        ),
      );
      const uprightDyList = kind === 'VCC' ? [40, 30, 50, 60] : [-40, -30, -50, -60];
      const fallbackDyList = kind === 'VCC' ? [-30, -40] : [30, 40];
      const tryHorizTBranchPass = async (dyChoices: number[], avoidLabelCut: boolean): Promise<boolean> => {
        for (const tapX of tapCandidates) {
          const tapPt: Point2D = { x: tapX, y: wy };
          if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
          for (const dy of dyChoices) {
            const tipY = roundHalf(wy + dy);
            const branchRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
            const eps = [ep, tapPt];
            if (
              segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net) &&
              (!avoidLabelCut || !segmentCutsUsedFlagOrPort(eps, tapPt, { x: tapX, y: tipY })) &&
              !hasFlagCollision(eps, kind, tapX, tipY, branchRot, net)
            ) {
              await createWireSeg([tapX, wy, tapX, tipY], undefined, net);
              await createFlagAt(kind, net, tapX, tipY, branchRot, sourceLabel);
              styleCorrections.push(
                `避线分支: ${sourceLabel ?? '引脚'}(${net}) 外延方向已有直连导线，禁止将符号直接压在线上，已自动垂直 T 形引出分支。`,
              );
              return true;
            }
          }
        }
        return false;
      };
      if (await tryHorizTBranchPass(uprightDyList, true)) return true;
      if (await tryHorizTBranchPass(uprightDyList, false)) return true;
      if (await tryHorizTBranchPass(fallbackDyList, false)) return true;
    } else if (isVert) {
      const wx = wire.a.x;
      const wMinY = Math.min(wire.a.y, wire.b.y);
      const wMaxY = Math.max(wire.a.y, wire.b.y);
      const myNetUp = net.trim().toUpperCase();
      const alignedJunctionYs: number[] = [];
      for (const dw of drawnWires) {
        if (Math.abs(dw.a.y - dw.b.y) > 0.5) continue; // horizontal segments only
        if (dw.net && myNetUp && dw.net !== myNetUp) continue;
        const hy = dw.a.y;
        if (hy < wMinY - 0.5 || hy > wMaxY + 0.5) continue;
        if (Math.abs(dw.a.x - wx) <= 0.5 || Math.abs(dw.b.x - wx) <= 0.5) {
          const ry = roundHalf(hy);
          if (!alignedJunctionYs.includes(ry)) alignedJunctionYs.push(ry);
        }
      }
      const midY = snapBetween((wMinY + wMaxY) / 2, wMinY, wMaxY, SCHEMATIC_GRID);
      const tapCandidates = Array.from(
        new Set(
          [
            ...alignedJunctionYs,
            snapBetween(ep.y + vec.dy * 20, wMinY, wMaxY, SCHEMATIC_GRID),
            midY,
            snapBetween(ep.y + vec.dy * 30, wMinY, wMaxY, SCHEMATIC_GRID),
            snapBetween(ep.y + vec.dy * 10, wMinY, wMaxY, SCHEMATIC_GRID),
            snapBetween(ep.y, wMinY, wMaxY, SCHEMATIC_GRID),
          ].filter((ty) => ty >= wMinY - 0.5 && ty <= wMaxY + 0.5),
        ),
      );
      const dxList = [30, -30, 40, -40, 50, -50];
      for (const tapY of tapCandidates) {
        const tapPt: Point2D = { x: wx, y: tapY };
        if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        for (const dx of dxList) {
          const tipX = roundHalf(wx + dx);
          const branchRot = flagRotationAlongWire(kind, dx > 0 ? 0 : 180);
          const eps = [ep, tapPt];
          if (
            segmentClearForStub(eps, tapPt, { x: tipX, y: tapY }, net) &&
            !hasFlagCollision(eps, kind, tipX, tapY, branchRot, net)
          ) {
            await createWireSeg([wx, tapY, tipX, tapY], undefined, net);
            await createFlagAt(kind, net, tipX, tapY, branchRot, sourceLabel);
            styleCorrections.push(
              `避线分支: ${sourceLabel ?? '引脚'}(${net}) 外延方向已有直连导线，禁止将符号直接压在线上，已自动水平 T 形引出分支。`,
            );
            return true;
          }
        }
      }
    }
    return false;
  };

  // Helper: T-branch a NetPort cleanly OFF an existing wire (prefers horizontal readable orientation!)
  const tryTBranchPortOffWire = async (
    ep: RouteEndpoint,
    wire: TrackedWireSegment,
    dir: 'IN' | 'OUT' | 'BI',
    net: string,
  ): Promise<boolean> => {
    const vec = dirVectorFromRotation(ep.rotation);
    const isHoriz = Math.abs(wire.a.y - wire.b.y) <= 0.5;
    const isVert = Math.abs(wire.a.x - wire.b.x) <= 0.5;

    if (isHoriz) {
      const wy = wire.a.y;
      const wMinX = Math.min(wire.a.x, wire.b.x);
      const wMaxX = Math.max(wire.a.x, wire.b.x);
      const midX = snapBetween((wMinX + wMaxX) / 2, wMinX, wMaxX, 5);
      const tapCandidates = Array.from(
        new Set(
          [
            midX,
            snapBetween(ep.x + vec.dx * 20, wMinX, wMaxX, 5),
            snapBetween(ep.x + vec.dx * 10, wMinX, wMaxX, 5),
            snapBetween(ep.x, wMinX, wMaxX, 5),
          ].filter((tx) => tx >= wMinX - 0.5 && tx <= wMaxX + 0.5),
        ),
      );
      const dyList = [30, -30, 40, -40, 50, -50];
      const elbowDirs: Array<1 | -1> = vec.dx < 0 ? [-1, 1] : [1, -1];

      // Pass 1: perpendicular T-branch + 20-unit horizontal elbow -> horizontal, highly readable NetPort!
      // Try strictly zero-crossing branches first so lower signals (e.g. CANL) never hop across upper sibling wires (CANH)!
      for (const forbidCross of [true, false]) {
        for (const tapX of tapCandidates) {
          const tapPt: Point2D = { x: tapX, y: wy };
          if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
          const eps = [ep, tapPt];
          for (const dy of dyList) {
            const tipY = roundHalf(wy + dy);
            if (!segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net)) continue;
            if (forbidCross && segmentCrossesForeignWire(eps, tapPt, { x: tapX, y: tipY }, net)) continue;
            for (const ex of elbowDirs) {
              const tipX = roundHalf(tapX + ex * 20);
              const horizDir: 0 | 180 = ex > 0 ? 0 : 180;
              const elbowPts = [...eps, { x: tapX, y: tipY }];
              if (
                segmentClearForStub(elbowPts, { x: tapX, y: tipY }, { x: tipX, y: tipY }, net) &&
                (!forbidCross ||
                  !segmentCrossesForeignWire(elbowPts, { x: tapX, y: tipY }, { x: tipX, y: tipY }, net)) &&
                !hasPortCollision(elbowPts, horizDir, tipX, tipY, net)
              ) {
                await createWireSeg(
                  [
                    [tapX, wy, tapX, tipY],
                    [tapX, tipY, tipX, tipY],
                  ],
                  undefined,
                  net,
                );
                await createPortAt(dir, net, tipX, tipY, portRotationAlongWire(dir, horizDir), horizDir);
                styleCorrections.push(
                  `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动 T 形引出独立分支放置。`,
                );
                return true;
              }
            }
          }
        }
      }

      // Pass 2: pure vertical T-branch fallback (zero-crossing first)
      for (const forbidCross of [true, false]) {
        for (const tapX of tapCandidates) {
          const tapPt: Point2D = { x: tapX, y: wy };
          if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
          const eps = [ep, tapPt];
          for (const dy of dyList) {
            const tipY = roundHalf(wy + dy);
            const vDir: 90 | 270 = dy > 0 ? 90 : 270;
            if (
              segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net) &&
              (!forbidCross || !segmentCrossesForeignWire(eps, tapPt, { x: tapX, y: tipY }, net)) &&
              !hasPortCollision(eps, vDir, tapX, tipY, net)
            ) {
              await createWireSeg([tapX, wy, tapX, tipY], undefined, net);
              await createPortAt(dir, net, tapX, tipY, portRotationAlongWire(dir, vDir), vDir);
              styleCorrections.push(
                `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动垂直 T 形引出独立分支放置。`,
              );
              return true;
            }
          }
        }
      }
    } else if (isVert) {
      const wx = wire.a.x;
      const wMinY = Math.min(wire.a.y, wire.b.y);
      const wMaxY = Math.max(wire.a.y, wire.b.y);
      const midY = snapBetween((wMinY + wMaxY) / 2, wMinY, wMaxY, 5);
      const tapCandidates = Array.from(
        new Set(
          [
            midY,
            snapBetween(ep.y + vec.dy * 20, wMinY, wMaxY, 5),
            snapBetween(ep.y + vec.dy * 10, wMinY, wMaxY, 5),
            snapBetween(ep.y, wMinY, wMaxY, 5),
          ].filter((ty) => ty >= wMinY - 0.5 && ty <= wMaxY + 0.5),
        ),
      );
      const dxList = [-30, 30, -40, 40, -50, 50];
      for (const forbidCross of [true, false]) {
        for (const tapY of tapCandidates) {
          const tapPt: Point2D = { x: wx, y: tapY };
          if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
          const eps = [ep, tapPt];
          for (const dx of dxList) {
            const tipX = roundHalf(wx + dx);
            const hDir: 0 | 180 = dx > 0 ? 0 : 180;
            if (
              segmentClearForStub(eps, tapPt, { x: tipX, y: tapY }, net) &&
              (!forbidCross || !segmentCrossesForeignWire(eps, tapPt, { x: tipX, y: tapY }, net)) &&
              !hasPortCollision(eps, hDir, tipX, tapY, net)
            ) {
              await createWireSeg([wx, tapY, tipX, tapY], undefined, net);
              await createPortAt(dir, net, tipX, tapY, portRotationAlongWire(dir, hDir), hDir);
              styleCorrections.push(
                `避线分支: 端口 '${net}' 禁止直接压在导线上，已自动水平 T 形引出独立分支放置。`,
              );
              return true;
            }
          }
        }
      }
    }
    return false;
  };

  // Helper: check whether an orthogonal segment touches an unrelated pin, cuts a component body, or shorts a foreign wire
  const segmentClearForStub = (
    epOrList: Point2D | Point2D[],
    a: Point2D,
    b: Point2D,
    myNet?: string,
  ): boolean => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    if (pinLegs.some(leg => segmentIntersectsRect(a, b, leg))) return false;
    if (!isPointInsideSheet(b.x, b.y)) return false;
    for (const obs of obstacles) {
      if (segIntersectsBox(a, b, obs.bodyBBox)) return false;
    }
    for (const pt of allPinPoints) {
      if (eps.some((ep) => samePt(pt, ep))) continue;
      if (pointOnSegment(pt, a, b, 0.5)) return false;
    }
    if (segmentHitsForeignWire(eps, a, b, myNet)) return false;
    return true;
  };

  // Helper: check whether an orthogonal segment [a, b] slices through any existing flag/NetPort body or text label
  // (e.g. J405.2 vertical wire cutting through J405.1's VBUS_5V text, or R403.1 wire cutting through BSL_UART_TX text).
  const segmentCutsUsedFlagOrPort = (
    epOrList: Point2D | Point2D[],
    a: Point2D,
    b: Point2D,
  ): boolean => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    for (const entry of usedFlagBoxes) {
      if (entry.anchor && eps.some((ep) => samePt(ep, entry.anchor!))) continue;
      if (segIntersectsBox(a, b, entry.box)) return true;
    }
    return false;
  };

  const checkSymbolNet = (ep: Point2D, net: string) => {
    for (const i of collectConnectedWireIndices(ep)) {
      const other = drawnWires[i].net;
      if (other && !other.startsWith('$') && other !== net.trim().toUpperCase()) {
        throw Error(`引脚 (${ep.x},${ep.y}) 已接入 ${other}，拒绝与 ${net} 短接。`);
      }
    }
  };

  // Helper: place single-pin flag strictly aligned ALONG final wire direction, with explicit/auto L-bend, sheet bounds, and short-proof avoidance
  const placeSinglePinFlag = async (
    ep: RouteEndpoint,
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
    stubOpt?: number,
    rotOpt?: number,
    sourceLabel?: string,
    bendYOpt?: number,
    lockOrientation = false,
    forcedDir?: 0 | 90 | 180 | 270,
  ) => {
    const effectiveDir = !ep.hasPinDirection && forcedDir !== undefined ? forcedDir : ep.rotation;
    const vec = dirVectorFromRotation(effectiveDir);
    let stubLen =
      typeof stubOpt === 'number' && Number.isFinite(stubOpt)
        ? stubOpt <= 0
          ? 0
          : Math.max(5, snapGrid(stubOpt, 5))
        : kind === 'NET'
          ? 50
          : !ep.hasPinDirection
            ? 0
            : 20;

    // Explicit coordinate anchor (`at: "x,y"` / `on_wire`) with optional forced orientation:
    // place cleanly at the requested coordinate (or short stub along `forcedDir`) without flying away!
    if (!ep.hasPinDirection && kind !== 'NET') {
      const anchorDir =
        forcedDir !== undefined
          ? forcedDir
          : stubLen === 0
            ? (inferOpenWireTipDirection(ep, net) ?? (kind === 'VCC' ? 90 : 270))
            : effectiveDir;
      const anchorRot =
        lockOrientation && forcedDir !== undefined
          ? flagRotationAlongWire(kind, forcedDir)
          : resolveAlignedFlagRot(kind, anchorDir, rotOpt, true, sourceLabel, net, lockOrientation);
      const anchorVec = dirVectorFromRotation(anchorDir);
      const tx = roundHalf(ep.x + anchorVec.dx * stubLen);
      const ty = roundHalf(ep.y + anchorVec.dy * stubLen);
      if (stubLen > 0) {
        if (!segmentClearForStub(ep, ep, { x: tx, y: ty }, net) || hasHardAnchorShort([ep], tx, ty, net)) {
          throw Error(`坐标锚点 (${ep.x},${ep.y}) 沿方向 ${anchorDir}° 引出 stub=${stubLen} 受阻，已拒绝落线。`);
        }
        await createWireSeg([ep.x, ep.y, tx, ty], undefined, net);
      }
      await createFlagAt(kind, net, tx, ty, anchorRot, sourceLabel, anchorDir === 90);
      return;
    }

    // Explicit `orientation: "up" | "down"` on a horizontal pin without explicit `bend_y`:
    // synthesize a clean vertical L-bend in that requested direction so VCC points strictly UP / GND points strictly DOWN!
    if (
      lockOrientation &&
      forcedDir !== undefined &&
      (forcedDir === 90 || forcedDir === 270) &&
      vec.dx !== 0 &&
      bendYOpt === undefined &&
      kind !== 'NET'
    ) {
      bendYOpt = forcedDir === 90 ? 30 : -30;
    }

    if (kind === 'NET') {
      // Collision-safe stub length for NET-label fallback so a 50-unit vertical wire NEVER
      // punches straight into a neighboring component pin below/above (preventing T3 DAC_AGND-style shorts)!
      const netStubCandidates = Array.from(
        new Set([stubLen, 30, 20, 10].filter((s) => s > 0 && s <= stubLen)),
      );
      let safeStub: number | undefined;
      for (const cand of netStubCandidates) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        if (segmentClearForStub(ep, ep, { x: cx, y: cy }, net)) {
          safeStub = cand;
          break;
        }
      }
      if (safeStub === undefined) throw Error('网络标签无安全引出通道，已拒绝落线。');
      const sx = roundHalf(ep.x + vec.dx * safeStub);
      const sy = roundHalf(ep.y + vec.dy * safeStub);
      await createWireSeg([ep.x, ep.y, sx, sy], net, net);
      return;
    }

    // Replace any pre-existing duplicate same-net flag sitting along this pin's outward ray (prevents double GND / double VBUS!)
    await deduplicateExistingPinFlags(ep, net, sourceLabel);

    // Helper: try clean vertical L-bend avoidance for squeezed horizontal pins or near-border pins.
    // Keeps Power strictly upright (UP, rot=0°), middle/bottom Ground upright (DOWN, rot=0°) outside adjacent ports,
    // and lets top-boundary GND (e.g. U302.8 STB, J402.1, USB-C top GND) escape cleanly upward (rot=180°) with zero crossings!
    const tryAutoLBend = async (
      customBendCandidates?: number[],
      preferredCornerStubs?: number[],
      allowTopGndEscape = false,
      allowLooseFallback = true,
    ): Promise<boolean> => {
      if (vec.dx === 0 || !ep.hasPinDirection) return false;
      const wantUp = lockOrientation && forcedDir !== undefined ? forcedDir === 90 : kind === 'VCC';
      const baseBends =
        customBendCandidates && customBendCandidates.length > 0
          ? customBendCandidates.filter((d) => Math.abs(d) <= 80)
          : wantUp
            ? [20, 30, 40, 50, 70, 80]
            : [-20, -30, -40, -50, -70, -80];
      const uprightBends = wantUp
        ? baseBends.filter((d) => d > 0)
        : baseBends.filter((d) => d < 0);
      const effectiveUpright =
        uprightBends.length > 0
          ? uprightBends
          : wantUp
            ? [20, 30, 40, 50, 70, 80]
            : [-20, -30, -40, -50, -70, -80];
      const baseStubs =
        preferredCornerStubs && preferredCornerStubs.length > 0
          ? preferredCornerStubs.filter((s) => s <= 80)
          : [20, 30, 40, 50, 10];
      // Cap cornerStubs at <= 80 units so a crowded pin NEVER flings a power flag 150~200 grids away!
      const cornerStubs = Array.from(
        new Set([...baseStubs, 20, 30, 40, 50, 10, 60, 70, 80]),
      );

      const attempt = async (
        bends: number[],
        forbidForeignCross: boolean,
        forbidBoxCut: boolean,
        checkCompText = true,
      ): Promise<boolean> => {
        for (const cornerStub of cornerStubs) {
          const cornerX = roundHalf(ep.x + vec.dx * cornerStub);
          if (!isPointInsideSheet(cornerX, ep.y)) continue;
          const cornerPt: Point2D = { x: cornerX, y: ep.y };
          if (!segmentClearForStub(ep, ep, cornerPt, net)) continue;
          if (forbidBoxCut && segmentCutsUsedFlagOrPort(ep, ep, cornerPt)) continue;
          if (forbidForeignCross && segmentCrossesForeignWire([ep], ep, cornerPt, net)) continue;
          for (const dy of bends) {
            const tipY = roundHalf(ep.y + dy);
            const tipPt: Point2D = { x: cornerX, y: tipY };
            if (!isPointInsideSheet(cornerX, tipY)) continue;
            const vOk = segmentClearForStub(ep, cornerPt, tipPt, net);
            if (!vOk) continue;
            if (forbidBoxCut && segmentCutsUsedFlagOrPort(ep, cornerPt, tipPt)) continue;
            if (forbidForeignCross && segmentCrossesForeignWire([ep], cornerPt, tipPt, net)) continue;

            const bendRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
            if (!hasFlagCollision(ep, kind, cornerX, tipY, bendRot, net, undefined, checkCompText)) {
              await createWireSeg(
                [
                  [ep.x, ep.y, cornerX, ep.y],
                  [cornerX, ep.y, cornerX, tipY],
                ],
                undefined,
                net,
              );
              await createFlagAt(kind, net, cornerX, tipY, bendRot, sourceLabel, (allowTopGndEscape || vec.dx !== 0) && dy > 0);
              return true;
            }
          }
        }
        return false;
      };

      const upBends = allowTopGndEscape && kind !== 'VCC' ? baseBends.filter((d) => d > 0) : [];

      // Pass 1 (top-boundary GND, e.g. U302.8 / J402.1 / USB-C top GND): clean short upward 180° escape into open sky!
      if (upBends.length > 0 && (await attempt(upBends, true, true, true))) return true;

      // Pass 2: Strictly upright (VCC UP / middle-or-bottom GND DOWN), zero foreign-wire crossings, zero label/port cuts!
      if (await attempt(effectiveUpright, true, true, true)) return true;

      // Pass 2b (top-boundary GND): prefer upward escape with a clean X-crossing over drilling DOWN across 4+ lower pins!
      if (upBends.length > 0 && (await attempt(upBends, false, true, true))) return true;

      // Pass 3: Strictly upright, allow clean X-crossing over foreign wire while keeping zero label/port/text cuts
      if (await attempt(effectiveUpright, false, true, true)) return true;

      // Pass 4: Last resort upright (zero hard electrical collisions)
      if (allowLooseFallback && (await attempt(effectiveUpright, false, false, false))) return true;

      return false;
    };

    // Case 1: Explicit vertical L-bend requested (e.g. bend_y: -50 for U2.2 GND, bend_y: 40 for U2.5 VBUS)
    // Always verify wire clearance & flag collision! If the requested bend crosses a foreign wire or collides
    // with an existing flag/corridor (e.g. top-edge GND bending down across VBUS into R1), auto-flip to the
    // open opposite side (+bend_y) or fallback to tryAutoLBend instead of stacking/shorting!
    if (typeof bendYOpt === 'number' && Number.isFinite(bendYOpt) && Math.abs(bendYOpt) >= 5 && vec.dx !== 0) {
      const snappedBendY = snapGrid(bendYOpt, SCHEMATIC_GRID) || (bendYOpt > 0 ? SCHEMATIC_GRID : -SCHEMATIC_GRID);
      const cornerX = roundHalf(ep.x + vec.dx * Math.max(10, stubLen));
      const cornerPt: Point2D = { x: cornerX, y: ep.y };
      const myNetUpForBend = net.trim().toUpperCase();
      // Detect if [ep -> cornerPt] ALREADY runs along an existing same-net/unlabeled rail wire touching `ep`:
      // if so, we T-branch cleanly off `cornerPt` vertically without duplicating the horizontal rail or misclassifying it as a foreign wire!
      let horizAlreadyOnOwnRail = false;
      if (arePointsConnectedByDrawnWires(ep, cornerPt)) {
        const compIndices = collectConnectedWireIndices(ep);
        let hasForeignLabel = false;
        for (const ci of compIndices) {
          const wNet = drawnWires[ci].net;
          if (wNet && myNetUpForBend && wNet !== myNetUpForBend) {
            hasForeignLabel = true;
            break;
          }
        }
        if (!hasForeignLabel) {
          horizAlreadyOnOwnRail = true;
        }
      }
      const tryExplicitBend = async (dy: number, forbidCrossings: boolean): Promise<boolean> => {
        const tipY = roundHalf(ep.y + dy);
        const bendWireDir = dy > 0 ? 90 : 270;
        const bendRot = resolveAlignedFlagRot(kind, bendWireDir, rotOpt, true, sourceLabel, net, lockOrientation);
        if (!isPointInsideSheet(cornerX, ep.y) || !isPointInsideSheet(cornerX, tipY)) return false;
        const bendEps: Point2D[] = horizAlreadyOnOwnRail ? [ep, cornerPt] : [ep];
        const hOk = horizAlreadyOnOwnRail || segmentClearForStub(ep, ep, cornerPt, net);
        const vOk = segmentClearForStub(bendEps, cornerPt, { x: cornerX, y: tipY }, net);
        const fOk = !hasFlagCollision(bendEps, kind, cornerX, tipY, bendRot, net);
        if (!hOk || !vOk || !fOk) return false;
        if (
          forbidCrossings &&
          ((!horizAlreadyOnOwnRail && segmentCrossesForeignWire([ep], ep, cornerPt, net)) ||
            segmentCrossesForeignWire(bendEps, cornerPt, { x: cornerX, y: tipY }, net))
        ) {
          return false;
        }
        if (horizAlreadyOnOwnRail) {
          await createWireSeg([cornerX, ep.y, cornerX, tipY], undefined, net);
        } else {
          await createWireSeg(
            [
              [ep.x, ep.y, cornerX, ep.y],
              [cornerX, ep.y, cornerX, tipY],
            ],
            undefined,
            net,
          );
        }
        // Multi-pin horizontal pins escaping cleanly upward into open space are intentional, not upside-down passives
        const isMultiPinTopEscape = dy > 0 && Boolean(pinByCoordKey.get(`${ep.x},${ep.y}`));
        await createFlagAt(kind, net, cornerX, tipY, bendRot, sourceLabel, isMultiPinTopEscape);
        return true;
      };

      // Pass 1: requested bend_y with zero collisions & zero foreign-wire crossings
      if (await tryExplicitBend(snappedBendY, true)) {
        return;
      }
      // Pass 2: flip to opposite vertical side if it achieves zero collisions & zero crossings
      // (skip flipping when caller explicitly locked orientation, e.g. orientation="up"/"down"!)
      if (!lockOrientation && (await tryExplicitBend(-snappedBendY, true))) {
        styleCorrections.push(
          `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 指定的 bend_y=${snappedBendY} 会穿越邻近导线或与已有旗标碰撞，已自动翻转至空旷侧 bend_y=${-snappedBendY}（零交叉）。`,
        );
        return;
      }
      // Pass 3: if neither side is zero-crossing, still honor requested bend_y if it has zero hard collisions
      if (await tryExplicitBend(snappedBendY, false)) {
        return;
      }
      // Try auto L-bend rescue with safe stubs
      const pinMetaForBend = pinByCoordKey.get(`${ep.x},${ep.y}`);
      const sidePinsForBend = pinMetaForBend
        ? (pinsByCompSide.get(`${pinMetaForBend.primitiveId}:${normalizeRotation90(ep.rotation)}`) ?? [])
        : [];
      const crowdingForBend =
        sidePinsForBend.length > 1
          ? analyzeHorizontalPinCrowding(ep.y, sidePinsForBend.map((p) => p.y), kind)
          : null;
      const staggeredBendStubs = Array.from(
        new Set([
          Math.max(10, stubLen),
          stubLen + 20,
          stubLen + 40,
          stubLen + 60,
          stubLen + 80,
          stubLen + 100,
          20,
          30,
          40,
          50,
          60,
          80,
          100,
          120,
          10,
        ]),
      );
      if (
        await tryAutoLBend(
          crowdingForBend?.bendCandidates ?? [snappedBendY, -snappedBendY, 30, -30, 50, -50, 70, -70],
          staggeredBendStubs,
          Boolean(crowdingForBend?.isTopBoundaryPin),
        )
      ) {
        styleCorrections.push(
          `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen}, bend_y=${snappedBendY} 发生碰撞，已自动阶梯错列调整至无冲突空旷位置。`,
        );
        return;
      }

      // Safe fallback 1: try pure straight-outward staggered stub (no vertical leg that could merge into another net's vertical bus!)
      const straightRot = resolveAlignedFlagRot(kind, ep.rotation, rotOpt, true, sourceLabel, net);
      for (const sCand of [20, 30, 40, 50, 60, 80, 100, 120]) {
        const sx = roundHalf(ep.x + vec.dx * sCand);
        const sy = roundHalf(ep.y + vec.dy * sCand);
        if (
          segmentClearForStub(ep, ep, { x: sx, y: sy }, net) &&
          !hasHardAnchorShort([ep], sx, sy, net) &&
          !hasFlagCollision(ep, kind, sx, sy, straightRot, net)
        ) {
          await createWireSeg([ep.x, ep.y, sx, sy], undefined, net);
          await createFlagAt(kind, net, sx, sy, straightRot, sourceLabel);
          styleCorrections.push(
            `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 的 bend_y=${snappedBendY} 竖向通道已被异网占用，已改为水平错列直出 stub=${sCand} 防短路。`,
          );
          return;
        }
      }

      // Last resort: ONLY place at requested (cornerX, tipY) if the wire itself is electrically short-free!
      const tipY = roundHalf(ep.y + snappedBendY);
      const bendWireDir = snappedBendY > 0 ? 90 : 270;
      const bendRot = resolveAlignedFlagRot(kind, bendWireDir, rotOpt, true, sourceLabel, net);
      const reqBendEps: Point2D[] = horizAlreadyOnOwnRail ? [ep, cornerPt] : [ep];
      const reqBendElecSafe =
        (horizAlreadyOnOwnRail || segmentClearForStub(ep, ep, cornerPt, net)) &&
        segmentClearForStub(reqBendEps, cornerPt, { x: cornerX, y: tipY }, net) &&
        !hasHardAnchorShort(reqBendEps, cornerX, tipY, net);
      if (!reqBendElecSafe) {
        errors.push(
          `短路拦截: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen}, bend_y=${snappedBendY} 会与已有异网竖线/引脚在 x=${cornerX} 共线短路，已拒绝落线；请删掉旧残线或传不同 stub 错开列宽。`,
        );
        return;
      }
      await createWireSeg(
        [
          [ep.x, ep.y, cornerX, ep.y],
          [cornerX, ep.y, cornerX, tipY],
        ],
        undefined,
        net,
      );
      await createFlagAt(
        kind,
        net,
        cornerX,
        tipY,
        bendRot,
        sourceLabel,
        snappedBendY > 0 && Boolean(pinMetaForBend),
      );
      styleWarnings.push(
        `旗标碰撞警告: ${sourceLabel ?? '引脚'}(${net}) 在 (${cornerX},${tipY}) 放置的符号可能与已有旗标/导线重叠，请删除重复旗标或合并为 pins:[...]。`,
      );
      return;
    }

    // Free open stub-tip cap (e.g. coordinate "610,550" with stub:0 at the top end of an existing vertical tap wire):
    // cap cleanly along the stub's outward direction (e.g. VCC pointing UP at 90°) instead of mis-triggering horizontal T-branching!
    if (!ep.hasPinDirection && stubLen === 0) {
      const openTipDir = inferOpenWireTipDirection(ep, net);
      if (openTipDir !== null) {
        const tipRot = resolveAlignedFlagRot(kind, openTipDir, rotOpt, true, sourceLabel, net);
        if (!hasFlagCollision(ep, kind, ep.x, ep.y, tipRot, net, ep)) {
          await createFlagAt(kind, net, ep.x, ep.y, tipRot, sourceLabel, openTipDir === 90);
          return;
        }
      }
    }

    // Straight-outward flag rotation strictly follows the pin/stub wire exit direction (0/90/180/270)
    // unless caller explicitly locked `orientation`!
    const hasWireDir = ep.hasPinDirection || stubLen > 0;
    const flagRot = resolveAlignedFlagRot(kind, ep.rotation, rotOpt, hasWireDir, sourceLabel, net, lockOrientation);

    // Guardrail: NEVER place a Power/GND symbol directly INLINE on top of an existing same-net/pin wire
    // (e.g. C10.1 -> U2.4 horizontal wire with VDD_3V3 stub=10) -> T-branch cleanly perpendicular off the wire!
    const initX = roundHalf(ep.x + vec.dx * stubLen);
    const initY = roundHalf(ep.y + vec.dy * stubLen);
    const inlineHit = findOwnInlineWireHit(ep, initX, initY, estimateFlagBBox(kind, initX, initY, flagRot, net), net);
    if (inlineHit && (await tryTBranchFlagOffWire(ep, inlineHit, net, kind, sourceLabel))) {
      return;
    }

    // Case 2: Explicit stub requested — honor it if electrically safe & inside sheet, otherwise auto-correct to prevent shorts/out-of-sheet!
    if (stubOpt !== undefined) {
      const reqX = roundHalf(ep.x + vec.dx * stubLen);
      const reqY = roundHalf(ep.y + vec.dy * stubLen);
      const reqSegOk = stubLen === 0 || segmentClearForStub(ep, ep, { x: reqX, y: reqY }, net);
      const reqAnchorOk = !hasHardAnchorShort([ep], reqX, reqY, net) &&
        !segmentCutsUsedFlagOrPort(ep, ep, { x: reqX, y: reqY });
      if (reqSegOk && reqAnchorOk) {
        if (stubLen > 0) await createWireSeg([ep.x, ep.y, reqX, reqY], undefined, net);
        await createFlagAt(kind, net, reqX, reqY, flagRot, sourceLabel);
        return;
      }

      // Requested explicit stub would collide with a foreign wire, unrelated pin, component body, or leave the sheet!
      const altStubs = [10, 20, 30, 50, 60, 80].filter((s) => s !== stubLen);
      let rescuedStub: number | null = null;
      for (const cand of altStubs) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        if (segmentClearForStub(ep, ep, { x: cx, y: cy }, net) && !hasFlagCollision(ep, kind, cx, cy, flagRot, net)) {
          rescuedStub = cand;
          break;
        }
      }
      if (rescuedStub === null) {
        if (await tryAutoLBend()) {
          styleCorrections.push(
            `短路防护: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen} 会与其它网络导线/引脚碰撞或越出图框，已自动改为 L 形避让走线。`,
          );
          return;
        }
        for (const cand of altStubs) {
          const cx = roundHalf(ep.x + vec.dx * cand);
          const cy = roundHalf(ep.y + vec.dy * cand);
          if (segmentClearForStub(ep, ep, { x: cx, y: cy }, net) && !hasHardAnchorShort([ep], cx, cy, net)) {
            rescuedStub = cand;
            break;
          }
        }
      }
      if (rescuedStub !== null) {
        styleCorrections.push(
          `短路防护: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen} 会与其它网络导线/引脚碰撞或越出图框，已自动调整为 stub=${rescuedStub}。`,
        );
        stubLen = rescuedStub;
      } else {
        styleWarnings.push(
          `短路风险: ${sourceLabel ?? '引脚'}(${net}) 周围已被其它导线围死或紧贴图框边，stub=${stubLen} 可能短路或越界，请拉大器件间距或使用 bend_y 拐弯。`,
        );
      }
    } else {
      // Case 3: Auto-avoidance when stub is not locked
      // 3a. Horizontal pins (0° / 180°): prefer a clean vertical L-bend yielding UPRIGHT flags
      //     (VCC UP rot=0°, GND/AGND/PGND DOWN rot=0°; top-boundary GND may escape UP rot=180°),
      //     trying multiple safe horizontal stubs (20, 30, 40, 50, ...) before falling back to sideways!
      //     Skip for uncrowded pins when caller explicitly supplied `rotation` or locked a horizontal `orientation`.
      const horizontalPinEligible =
        vec.dx !== 0 &&
        ep.hasPinDirection &&
        !(lockOrientation && (forcedDir === 0 || forcedDir === 180));
      if (horizontalPinEligible) {
        const pinMeta = pinByCoordKey.get(`${ep.x},${ep.y}`);
        const sideKey = pinMeta ? `${pinMeta.primitiveId}:${normalizeRotation90(ep.rotation)}` : '';
        const sidePins = sideKey ? (pinsByCompSide.get(sideKey) ?? []) : [];
        const crowding =
          sidePins.length > 1
            ? analyzeHorizontalPinCrowding(
                ep.y,
                sidePins.map((p) => p.y),
                kind,
              )
            : null;
        const preferVerticalLBend = Boolean(crowding?.isCrowded) || rotOpt === undefined;
        if (preferVerticalLBend) {
          const defaultBends =
            lockOrientation && forcedDir === 90
              ? [20, 30, 40, 50, 70, 80]
              : lockOrientation && forcedDir === 270
                ? [-20, -30, -40, -50, -70, -80]
                : kind === 'VCC'
                  ? [20, 30, 40, 50, 70, 80]
                  : [-20, -30, -40, -50, -70, -80];
          const bendCandidates = crowding ? crowding.bendCandidates : defaultBends;
          const cornerStubs = [20, 30, 40, 50, 60, 80, 10];
          const allowTopGnd =
            Boolean(crowding?.isTopBoundaryPin) &&
            !(lockOrientation && forcedDir === 270);
          if (
            await tryAutoLBend(
              bendCandidates,
              cornerStubs,
              allowTopGnd,
              Boolean(crowding?.isCrowded),
            )
          ) {
            return;
          }
        }
      }

      // 3b. Downward (270°) pins carrying a positive VCC rail (e.g. P-MOSFET Q2.S or IC bottom VDD):
      //     before falling back to an inverted 180° downward power symbol, try a clean orthogonal
      //     side-hook (short drop 10~30 -> horizontal jog clearing owner body -> vertical riser UP
      //     with upright rot=0° VCC). Never disturb negative rails (-5V/VEE), explicit `rotation`,
      //     locked non-up `orientation` (e.g. orientation="down"), or upside-down vertical 2-pin
      //     passives (which should be rotated 180° rather than wrapped in a U-turn).
      const epRotNorm = normalizeRotation90(ep.rotation);
      const userLockedUp = lockOrientation && forcedDir === 90;
      const userLockedNonUp = lockOrientation && forcedDir !== 90;
      const userExplicitRot = !lockOrientation && rotOpt !== undefined;
      const isNegRail = classifySchNetCanonical(net).isNegRail;
      const pinMetaDown =
        epRotNorm === 270 && kind === 'VCC' ? pinByCoordKey.get(`${ep.x},${ep.y}`) : undefined;
      const ownerObsDown = pinMetaDown
        ? obstacles.find((o) => o.primitiveId === pinMetaDown.primitiveId)
        : undefined;
      const isVertical2PinPassive = Boolean(
        ownerObsDown &&
          ownerObsDown.pinCount === 2 &&
          ownerObsDown.fullBBox.maxY - ownerObsDown.fullBBox.minY >
            ownerObsDown.fullBBox.maxX - ownerObsDown.fullBBox.minX,
      );
      const downwardVccEligible =
        ep.hasPinDirection &&
        epRotNorm === 270 &&
        kind === 'VCC' &&
        !userExplicitRot &&
        !userLockedNonUp &&
        (!isNegRail || userLockedUp) &&
        (!isVertical2PinPassive || userLockedUp);
      if (downwardVccEligible) {
        const tryDownwardVccUprightHook = async (): Promise<boolean> => {
          const flagHalfW = Math.max(12, Math.ceil(net.trim().length * 3.2) + 4);
          const bodyMinX = ownerObsDown ? ownerObsDown.bodyBBox.minX : ep.x - 15;
          const bodyMaxX = ownerObsDown ? ownerObsDown.bodyBBox.maxX : ep.x + 15;
          const bodyMaxY = ownerObsDown ? ownerObsDown.bodyBBox.maxY : ep.y + 30;
          const rightClear = Math.max(0, bodyMaxX - ep.x);
          const leftClear = Math.max(0, ep.x - bodyMinX);
          const sideDirs: Array<1 | -1> = rightClear <= leftClear ? [1, -1] : [-1, 1];
          const dropLens = [10, 20, 30];
          const upRot = flagRotationAlongWire(kind, 90); // 0° upright VCC

          const attemptHook = async (
            forbidForeignCross: boolean,
            forbidBoxCut: boolean,
            checkCompText: boolean,
          ): Promise<boolean> => {
            for (const dropLen of dropLens) {
              const dropY = roundHalf(ep.y - dropLen);
              const dropPt: Point2D = { x: ep.x, y: dropY };
              if (!isPointInsideSheet(dropPt.x, dropPt.y)) continue;
              if (!segmentClearForStub(ep, ep, dropPt, net)) continue;
              if (forbidBoxCut && segmentCutsUsedFlagOrPort(ep, ep, dropPt)) continue;
              if (forbidForeignCross && segmentCrossesForeignWire([ep], ep, dropPt, net)) continue;

              const aboveBodyRise = Math.max(20, Math.ceil((bodyMaxY + 10 - dropY) / 10) * 10);
              const rises = Array.from(
                new Set(
                  [20, 30, 10, 40, 50, 60, aboveBodyRise, aboveBodyRise + 10].filter(
                    (r) => r >= 10 && r <= 140,
                  ),
                ),
              );

              for (const dirX of sideDirs) {
                const edgeClear = dirX > 0 ? rightClear : leftClear;
                const minClearSide = Math.ceil((edgeClear + flagHalfW + 10) / 10) * 10;
                const sideDists = Array.from(
                  new Set(
                    [30, 40, 50, 60, 70, 80, minClearSide, minClearSide + 10, minClearSide + 20].filter(
                      (d) => d >= 20 && d <= 120,
                    ),
                  ),
                ).sort((a, b) => a - b);

                for (const sideDist of sideDists) {
                  const sideX = roundHalf(ep.x + dirX * sideDist);
                  const cornerPt: Point2D = { x: sideX, y: dropY };
                  if (!isPointInsideSheet(cornerPt.x, cornerPt.y)) continue;
                  if (!segmentClearForStub(ep, dropPt, cornerPt, net)) continue;
                  if (forbidBoxCut && segmentCutsUsedFlagOrPort(ep, dropPt, cornerPt)) continue;
                  if (forbidForeignCross && segmentCrossesForeignWire([ep], dropPt, cornerPt, net)) continue;

                  for (const rise of rises) {
                    const tipY = roundHalf(dropY + rise);
                    const tipPt: Point2D = { x: sideX, y: tipY };
                    if (!isPointInsideSheet(tipPt.x, tipPt.y)) continue;
                    if (!segmentClearForStub(ep, cornerPt, tipPt, net)) continue;
                    if (forbidBoxCut && segmentCutsUsedFlagOrPort(ep, cornerPt, tipPt)) continue;
                    if (forbidForeignCross && segmentCrossesForeignWire([ep], cornerPt, tipPt, net)) continue;

                    const fbox = estimateFlagBBox(kind, sideX, tipY, upRot, net);
                    if (segIntersectsBox(ep, dropPt, fbox) || segIntersectsBox(dropPt, cornerPt, fbox)) continue;
                    if (!hasFlagCollision(ep, kind, sideX, tipY, upRot, net, undefined, checkCompText)) {
                      await createWireSeg(
                        [
                          [ep.x, ep.y, dropPt.x, dropPt.y],
                          [dropPt.x, dropPt.y, cornerPt.x, cornerPt.y],
                          [cornerPt.x, cornerPt.y, tipPt.x, tipPt.y],
                        ],
                        undefined,
                        net,
                      );
                      await createFlagAt(kind, net, sideX, tipY, upRot, sourceLabel, false);
                      return true;
                    }
                  }
                }
              }
            }
            return false;
          };

          if (await attemptHook(true, true, true)) return true;
          if (await attemptHook(false, true, true)) return true;
          if (await attemptHook(false, true, false)) return true;
          return false;
        };

        if (await tryDownwardVccUprightHook()) {
          return;
        }
      }

      const baseX = roundHalf(ep.x + vec.dx * stubLen);
      const baseY = roundHalf(ep.y + vec.dy * stubLen);
      if (
        (stubLen === 0 ||
          (segmentClearForStub(ep, ep, { x: baseX, y: baseY }, net) &&
            !segmentCutsUsedFlagOrPort(ep, ep, { x: baseX, y: baseY }))) &&
        !hasFlagCollision(ep, kind, baseX, baseY, flagRot, net)
      ) {
        if (stubLen > 0) await createWireSeg([ep.x, ep.y, baseX, baseY], undefined, net);
        await createFlagAt(kind, net, baseX, baseY, flagRot, sourceLabel);
        return;
      }

      // Try clean L-bend UP (VCC) / DOWN (GND) first for horizontal pins squeezed between adjacent signal lines or near sheet edge
      if (await tryAutoLBend()) {
        return;
      }

      // Honest straight-outward search (10 -> 30 -> 40 -> 60 -> 80).
      // Vertical pins are NEVER silently contorted into ugly sideways Z-cranks: if straight placement
      // cannot clear nearby wires/ports/text, keep straight geometry and report an objective crowding warning
      // so the agent widens component spacing instead of hiding crowding behind a crank handle.
      let chosen = stubLen;
      let clear = false;
      for (const candidate of [10, 30, 40, 60, 80]) {
        const cx = roundHalf(ep.x + vec.dx * candidate);
        const cy = roundHalf(ep.y + vec.dy * candidate);
        if (
          segmentClearForStub(ep, ep, { x: cx, y: cy }, net) &&
          !segmentCutsUsedFlagOrPort(ep, ep, { x: cx, y: cy }) &&
          !hasFlagCollision(ep, kind, cx, cy, flagRot, net)
        ) {
          chosen = candidate;
          clear = true;
          break;
        }
      }
      if (!clear) {
        for (const candidate of [10, 30, 40, 60, 80]) {
          const cx = roundHalf(ep.x + vec.dx * candidate);
          const cy = roundHalf(ep.y + vec.dy * candidate);
          if (
            segmentClearForStub(ep, ep, { x: cx, y: cy }, net) &&
            !hasFlagCollision(ep, kind, cx, cy, flagRot, net)
          ) {
            chosen = candidate;
            clear = true;
            if (segmentCutsUsedFlagOrPort(ep, ep, { x: cx, y: cy }) && sourceLabel) {
              styleWarnings.push(
                `导线穿字提示: ${sourceLabel}(${net}) 引线穿过已有网络端口/旗标文字区，建议微调器件位置避免遮挡文字。`,
              );
            }
            break;
          }
        }
      }
      if (!clear) {
        // Second pass: at least guarantee zero hard electrical shorts & inside sheet border even if flag text is snug
        for (const candidate of [10, 20, 30, 40, 60, 80]) {
          const cx = roundHalf(ep.x + vec.dx * candidate);
          const cy = roundHalf(ep.y + vec.dy * candidate);
          if (segmentClearForStub(ep, ep, { x: cx, y: cy }, net) && !hasHardAnchorShort([ep], cx, cy, net)) {
            chosen = candidate;
            break;
          }
        }
      }
      stubLen = chosen;
      if (!clear && sourceLabel) {
        styleWarnings.push(
          `空间拥挤告警: ${sourceLabel}(${net}) 正前方空间拥挤，符号可能贴近相邻导线/端口/文字，建议将邻近器件拉开 40~60 格（勿靠拗线迁就）。`,
        );
      }
    }

    const sx = roundHalf(ep.x + vec.dx * stubLen);
    const sy = roundHalf(ep.y + vec.dy * stubLen);
    if ((stubLen > 0 && !segmentClearForStub(ep, ep, { x: sx, y: sy }, net)) ||
        hasHardAnchorShort([ep], sx, sy, net)) throw Error('旗标无安全引出通道，已拒绝落线。');
    if (stubLen > 0) {
      await createWireSeg([ep.x, ep.y, sx, sy], undefined, net);
    }
    await createFlagAt(kind, net, sx, sy, flagRot, sourceLabel);
  };

  // A matching direction alone is not a bus. Split by symbol and adjacent side pins.
  // Retain the explicit, aligned shunt decoupling/protection row convention (e.g. D1 TVS + C1/C2 or 6-cap bank C2..C7).
  const localGroups = (eps: RouteEndpoint[], rot: number, allowCapRow: boolean) => {
    const horizontal = rot === 0 || rot === 180;
    const along = (p: Point2D) => horizontal ? p.y : p.x;
    const meta = (p: Point2D) => pinByCoordKey.get(`${p.x},${p.y}`);
    const sorted = [...eps].sort((a, b) => along(a) - along(b));
    if (allowCapRow && !horizontal && sorted.length >= 2) {
      const isCapRowCandidate = (p: Point2D): boolean => {
        const m = meta(p);
        const des = m?.designator ?? '';
        const obs = m?.primitiveId ? obstacles.find((o) => o.primitiveId === m.primitiveId) : undefined;
        return /^(?:C|D|TVS|ESD|Z)\d/i.test(des) && (!obs || obs.pinCount === 2);
      };
      if (
        sorted.every(
          (p, i) =>
            isCapRowCandidate(p) &&
            Math.abs(p.y - sorted[0].y) <= 20 &&
            (!i || p.x - sorted[i - 1].x <= 100),
        ) &&
        sorted.at(-1)!.x - sorted[0].x <= 640
      ) {
        return [sorted];
      }
      // Also extract aligned cap-row clusters when non-cap pins (e.g. R1.2) or other Y rows share the same flag list
      const capCands = sorted.filter(isCapRowCandidate);
      if (capCands.length >= 2) {
        const yBands: RouteEndpoint[][] = [];
        for (const p of capCands) {
          const band = yBands.find((b) => Math.abs(p.y - b[0].y) <= 20);
          if (band) band.push(p);
          else yBands.push([p]);
        }
        const capGroups: RouteEndpoint[][] = [];
        const claimed = new Set<RouteEndpoint>();
        for (const band of yBands) {
          band.sort((a, b) => a.x - b.x);
          let run: RouteEndpoint[] = [];
          const flushRun = () => {
            if (run.length >= 2) {
              capGroups.push(run);
              for (const r of run) claimed.add(r);
            }
            run = [];
          };
          for (const p of band) {
            if (
              run.length === 0 ||
              (p.x - run[run.length - 1].x <= 100 && p.x - run[0].x <= 640)
            ) {
              run.push(p);
            } else {
              flushRun();
              run.push(p);
            }
          }
          flushRun();
        }
        if (capGroups.length > 0) {
          const groups: RouteEndpoint[][] = [...capGroups];
          const last = new Map<string, { group: RouteEndpoint[]; idx: number }>();
          for (const ep of sorted) {
            if (claimed.has(ep)) continue;
            const id = meta(ep)?.primitiveId;
            const idx = sidePinIndexMap.get(`${id}:${rot}:${ep.x},${ep.y}`);
            const prev = id && last.get(id);
            if (prev && idx === prev.idx + 1) {
              prev.group.push(ep);
              prev.idx = idx;
            } else {
              const group = [ep];
              groups.push(group);
              if (id && idx !== undefined) last.set(id, { group, idx });
            }
          }
          return groups;
        }
      }
    }
    const groups: RouteEndpoint[][] = [];
    const last = new Map<string, { group: RouteEndpoint[]; idx: number }>();
    for (const ep of sorted) {
      const id = meta(ep)?.primitiveId;
      const idx = sidePinIndexMap.get(`${id}:${rot}:${ep.x},${ep.y}`);
      const prev = id && last.get(id);
      if (prev && idx === prev.idx + 1) {
        prev.group.push(ep);
        prev.idx = idx;
      } else {
        const group = [ep];
        groups.push(group);
        if (id && idx !== undefined) last.set(id, { group, idx });
      }
    }
    return groups;
  };

  // Validate the complete candidate (drops, trunk, tee, anchor and symbol) before
  // the first bridge write. Exhaustion returns false so callers can use local stubs.
  const trySharedBus = async (
    group: RouteEndpoint[], rot: number, net: string,
    symbol: { flag: PendingFlagTask['kind']; source: string } | { port: 'IN' | 'OUT' | 'BI' },
    stub?: number, rotation?: number,
    lockOrientation = false,
    forcedDir?: 0 | 90 | 180 | 270,
  ): Promise<boolean> => {
    const vec = dirVectorFromRotation(rot);
    const horiz = vec.dx !== 0;
    const sign = vec.dx || vec.dy;
    const axial = group.map(p => horiz ? p.x : p.y);
    const lateral = group.map(p => horiz ? p.y : p.x);
    const edge = sign > 0 ? Math.max(...axial) : Math.min(...axial);
    const lo = Math.min(...lateral), hi = Math.max(...lateral);
    const mid = snapBetween((lo + hi) / 2, lo, hi, 5);
    const port = 'port' in symbol;
    const kind = !port ? symbol.flag : undefined;
    const clear = (a: Point2D, b: Point2D) => segmentClearForStub(group, a, b, net) &&
      !segmentCutsUsedFlagOrPort(group, a, b);
    const ownerPid = pinByCoordKey.get(`${group[0].x},${group[0].y}`)?.primitiveId;
    const sameSidePins = ownerPid
      ? allPins.filter((p) => p.primitiveId === ownerPid && normalizeRotation90(p.rotation) === rot)
      : [];
    for (const step of new Set([Math.max(10, stub ?? (port ? 30 : 20)), 20, 30, 40, 50, 60, 10, 5])) {
      const axis = roundHalf(edge + sign * step);
      const at = (n: number) => horiz ? { x: axis, y: n } : { x: n, y: axis };
      const bus: [Point2D, Point2D][] = group.map((p, i) => [p, at(lateral[i])]);
      if (hi > lo) bus.push([at(lo), at(hi)]);
      if (!bus.every(([a,b]) => clear(a,b))) continue;
      const tees: Array<[Point2D, number, number]> = [];
      if (horiz && kind && kind !== 'NET') {
        const up = forcedDir !== undefined ? forcedDir === 90 : kind === 'VCC';
        const wantVert = forcedDir === undefined || forcedDir === 90 || forcedDir === 270;
        if (wantVert) {
          const blockingPins = sameSidePins.filter((p) => (up ? p.y > hi : p.y < lo));
          if (blockingPins.length === 0) {
            tees.push([at(up ? hi : lo), up ? 90 : 270, 20]);
            tees.push([at(up ? hi : lo), up ? 90 : 270, 30]);
          } else {
            // Pins sit above/below on the same IC edge (e.g. U13 pins 3/4 VDD with pins 1/2 above):
            // prefer a clean vertical riser clearing those sibling pins upright rather than laying VCC sideways (rot=90°)!
            const farthestY = up
              ? Math.max(...blockingPins.map((p) => p.y))
              : Math.min(...blockingPins.map((p) => p.y));
            const baseReach = Math.ceil((Math.abs(farthestY - (up ? hi : lo)) + 20) / 10) * 10;
            if (baseReach <= 90) {
              tees.push([at(up ? hi : lo), up ? 90 : 270, baseReach]);
              if (baseReach + 10 <= 90) tees.push([at(up ? hi : lo), up ? 90 : 270, baseReach + 10]);
            }
          }
        }
      }
      if (kind === 'NET') {
        tees.push([at(horiz ? mid : hi), horiz ? rot : 0, Math.max(50, net.length * 6)]);
      } else if (!lockOrientation || forcedDir === undefined || forcedDir === rot) {
        for (const pos of new Set([mid, hi, lo])) tees.push([at(pos), rot, horiz || port ? 20 : 10]);
      }
      for (const [from, dir, len] of tees) {
        const v = dirVectorFromRotation(dir);
        const tip = { x: roundHalf(from.x + v.dx * len), y: roundHalf(from.y + v.dy * len) };
        if (!clear(from, tip) || hasHardAnchorShort(group, tip.x, tip.y, net)) continue;
        const candFlagRot =
          !port && kind && kind !== 'NET'
            ? lockOrientation && forcedDir !== undefined
              ? flagRotationAlongWire(kind, forcedDir)
              : flagRotationAlongWire(kind, dir)
            : 0;
        if (port ? hasPortCollision(group, dir, tip.x, tip.y, net)
          : kind && kind !== 'NET' && hasFlagCollision(group, kind, tip.x, tip.y, candFlagRot, net)) continue;
        for (const [a,b] of bus) await createWireSeg([a.x,a.y,b.x,b.y], undefined, net);
        await createWireSeg([from.x,from.y,tip.x,tip.y], kind === 'NET' ? net : undefined, net);
        if ('port' in symbol) {
          await createPortAt(symbol.port, net, tip.x, tip.y, resolveAlignedPortRotation(symbol.port, dir, rotation, true, net), dir);
        } else if (symbol.flag !== 'NET') {
          const aligned = resolveAlignedFlagRot(symbol.flag, dir, rotation, true, symbol.source, net, lockOrientation);
          await createFlagAt(symbol.flag, net, tip.x, tip.y, aligned, symbol.source, dir === 90);
        }
        return true;
      }
    }
    styleCorrections.push(`网络 '${net}' 共用通道受阻，已拆为独立引出。`);
    return false;
  };

  // Helper: place flag(s) across resolved pin list (supports mixed horizontal-feeder + vertical-cap-row shared rail!)
  const placeFlagEndpoints = async (
    resolved: RouteEndpoint[],
    rawRefs: string[],
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
    stubOpt?: number,
    rotOpt?: number,
    bendYOpt?: number,
    lockOrientation = false,
    forcedDir?: 0 | 90 | 180 | 270,
  ) => {
    const label = rawRefs.join(',');
    for (const ep of resolved) checkSymbolNet(ep, net);
    if (resolved.length === 1) {
      await placeSinglePinFlag(resolved[0], net, kind, stubOpt, rotOpt, label, bendYOpt, lockOrientation, forcedDir);
      return;
    }

    const byRot = new Map<number, RouteEndpoint[]>();
    for (const ep of resolved) {
      const r = normalizeRotation90(ep.rotation);
      const arr = byRot.get(r) ?? [];
      arr.push(ep);
      byRot.set(r, arr);
    }

    // Shared horizontal rail fast-path (e.g. L2.2(0° right) + C9.1/C10.1/C11.1/TP4.1(90° up) -> ONE continuous rail + 1 flag!):
    // Eliminates shattering a local filter/power chain into 3 isolated power flags.
    if (kind === 'VCC' && byRot.size === 2 && byRot.has(90) && (byRot.has(0) || byRot.has(180))) {
      const vertUp = byRot.get(90)!;
      const horizDir: 0 | 180 = byRot.has(0) ? 0 : 180;
      const horizGroup = byRot.get(horizDir)!;
      if (horizGroup.length === 1 && vertUp.length >= 1) {
        const feeder = horizGroup[0];
        const minVx = Math.min(...vertUp.map((g) => g.x));
        const maxVx = Math.max(...vertUp.map((g) => g.x));
        const maxVy = Math.max(...vertUp.map((g) => g.y));
        const minVy = Math.min(...vertUp.map((g) => g.y));
        const feederOnCorrectSide =
          (horizDir === 0 && feeder.x < minVx - 0.5) || (horizDir === 180 && feeder.x > maxVx + 0.5);
        const yCloseEnough = feeder.y >= minVy - 20 && feeder.y <= maxVy + 80;
        const row = [feeder.x, ...vertUp.map(p => p.x)].sort((a,b) => a-b);
        const compactRow = row.at(-1)! - row[0] <= 640 && row.every((x,i) => !i || x - row[i-1] <= 100);
        if (feederOnCorrectSide && yCloseEnough && compactRow && maxVy - minVy <= 20) {
          const trunkY = roundHalf(feeder.y >= maxVy ? feeder.y : maxVy + 20);
          const railMinX = Math.min(feeder.x, minVx);
          const railMaxX = Math.max(feeder.x, maxVx);
          const outerX = horizDir === 0 ? maxVx : minVx;
          const feederCornerX = roundHalf(feeder.x + (horizDir === 0 ? 10 : -10));
          const feederNeedsStep = Math.abs(feeder.y - trunkY) > 0.5;
          const trunkStartX = feederNeedsStep ? feederCornerX : feeder.x;
          const railStartX = Math.min(trunkStartX, minVx);
          const railEndX = Math.max(trunkStartX, maxVx);

          const feederOk = !feederNeedsStep
            ? true
            : segmentClearForStub(resolved, feeder, { x: feederCornerX, y: feeder.y }, net) &&
              segmentClearForStub(resolved, { x: feederCornerX, y: feeder.y }, { x: feederCornerX, y: trunkY }, net);
          const trunkOk = segmentClearForStub(
            resolved,
            { x: railStartX, y: trunkY },
            { x: railEndX, y: trunkY },
            net,
          );
          const dropsOk = vertUp.every(
            (ep) =>
              Math.abs(ep.y - trunkY) <= 0.5 ||
              segmentClearForStub(resolved, ep, { x: ep.x, y: trunkY }, net),
          );
          const flagTipY = roundHalf(trunkY + 20);
          const flagRot = resolveAlignedFlagRot(kind, 90, rotOpt, true, label, net);
          const flagOk =
            segmentClearForStub(resolved, { x: outerX, y: trunkY }, { x: outerX, y: flagTipY }, net) &&
            !hasFlagCollision(resolved, kind, outerX, flagTipY, flagRot, net);

          if (feederOk && trunkOk && dropsOk && flagOk && isPointInsideSheet(railMinX, trunkY) && isPointInsideSheet(railMaxX, flagTipY)) {
            if (feederNeedsStep) {
              await createWireSeg(
                [
                  [feeder.x, feeder.y, feederCornerX, feeder.y],
                  [feederCornerX, feeder.y, feederCornerX, trunkY],
                ],
                undefined,
                net,
              );
            }
            if (railEndX - railStartX > 0.01) {
              await createWireSeg([railStartX, trunkY, railEndX, trunkY], undefined, net);
            }
            for (const ep of vertUp) {
              if (Math.abs(ep.y - trunkY) > 0.5) {
                await createWireSeg([ep.x, ep.y, ep.x, trunkY], undefined, net);
              }
            }
            await createWireSeg([outerX, trunkY, outerX, flagTipY], undefined, net);
            await createFlagAt(kind, net, outerX, flagTipY, flagRot, label);
            return;
          }
        }
      }
    }

    for (const [rot, side] of byRot) {
      const groups = localGroups(side, rot, true);
      // For horizontal-exit multi-pin sides, order unmerged individual pins along their escape direction
      // so inner lanes never create nested crossings (VCC high-Y first; GND low-Y first).
      if (rot === 0 || rot === 180) {
        groups.sort((ga, gb) => {
          const ya = ga.reduce((s, p) => s + p.y, 0) / ga.length;
          const yb = gb.reduce((s, p) => s + p.y, 0) / gb.length;
          return kind === 'VCC' ? yb - ya : ya - yb;
        });
      }
      for (const grp of groups) {
        const source = grp.map(ep => rawRefs[resolved.indexOf(ep)]).join(',');
        if (grp.length > 1 && await trySharedBus(grp, rot, net, { flag: kind, source }, stubOpt, rotOpt, lockOrientation, forcedDir)) continue;
        const orderedEps =
          rot === 0 || rot === 180
            ? [...grp].sort((a, b) => (kind === 'VCC' ? b.y - a.y : a.y - b.y))
            : grp;
        for (const ep of orderedEps) {
          await placeSinglePinFlag(ep, net, kind, stubOpt, rotOpt, rawRefs[resolved.indexOf(ep)], bendYOpt, lockOrientation, forcedDir);
        }
      }
    }
  };

  // Normalize all flag requests (including Power/GND intercepted from `ports`) and auto-coalesce adjacent same-net pins
  interface PendingFlagTask {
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
  }

  const pendingFlagTasks: PendingFlagTask[] = [];

  for (const f of flags) {
    const net = str(f.net);
    if (!net) {
      errors.push(`flag ${f.pin ?? f.at ?? f.on_wire ?? (f.pins ?? []).join(',')}: 缺少 net 名称`);
      continue;
    }
    const railKind = classifyPowerOrGroundNet(net);
    if (f.type === 'NET' && railKind) {
      styleCorrections.push(
        `规范纠偏: 电源/地网络 '${net}' 不应使用普通网络标签 (type='NET')，已自动改为标准 ${railKind} 电源/地符号。`,
      );
    }
    const kind = inferFlagType(net, f.type);
    if (kind === 'NET' && !f.type) {
      styleWarnings.push(
        `网络 '${net}' 未命中标准电源/地命名规范（如 VDD_*/AVDD_*/VEE_*/GND/AGND_*），已按导线网名标号处理；若为电源/地请改用规范名或显式传 type='VCC'|'GND'|'AGND'|'PGND'。`,
      );
    }
    const forcedDir = orientationToWireDir(f.orientation);
    const lockOrientation = forcedDir !== undefined;
    const effectiveRot =
      lockOrientation && kind !== 'NET' && forcedDir !== undefined
        ? flagRotationAlongWire(kind, forcedDir)
        : f.rotation;

    // Support explicit coordinate anchor (`at: "x,y"`) or wire anchor (`on_wire: "<wire_id>"`)
    if (f.at?.trim() || f.on_wire?.trim()) {
      let anchorEp: RouteEndpoint | null = null;
      let anchorLabel = '';
      if (f.at?.trim()) {
        const rawEp = parseCoordEndpoint(f.at.trim());
        anchorLabel = f.at.trim();
        if (!rawEp) {
          errors.push(`flag (${net}): at "${f.at}" 不是合法坐标格式 "x,y"`);
          continue;
        }
        const synced = remapBatchBareFlagCoord(rawEp, net);
        if (synced.changed) {
          anchorEp = { ...rawEp, x: synced.x, y: synced.y };
          anchorLabel = `${synced.x},${synced.y}`;
          styleCorrections.push(
            `旗标坐标同步: '${net}' at (${rawEp.x},${rawEp.y}) 已随同批导线 10 栅格规整同步至 (${synced.x},${synced.y})，防断网悬空。`,
          );
        } else {
          anchorEp = rawEp;
        }
      } else if (f.on_wire?.trim()) {
        const wid = f.on_wire.trim();
        const segs = existingWiresById.get(wid);
        if (!segs || segs.length === 0) {
          errors.push(`flag (${net}): on_wire "${wid}" 未找到对应导线`);
          continue;
        }
        const bestSeg = segs.reduce((best, cur) =>
          Math.hypot(cur[0].x - cur[1].x, cur[0].y - cur[1].y) >
          Math.hypot(best[0].x - best[1].x, best[0].y - best[1].y)
            ? cur
            : best,
        );
        const mx = snapGrid((bestSeg[0].x + bestSeg[1].x) / 2, 5);
        const my = snapGrid((bestSeg[0].y + bestSeg[1].y) / 2, 5);
        anchorEp = { x: mx, y: my, rotation: forcedDir ?? 0, hasPinDirection: false };
        anchorLabel = `wire:${wid}@(${mx},${my})`;
      }
      if (anchorEp) {
        pendingFlagTasks.push({
          net,
          kind,
          resolved: [anchorEp],
          rawRefs: [anchorLabel],
          stub: f.stub ?? 0,
          rotation: effectiveRot,
          bend_y: f.bend_y,
          lockOrientation,
          forcedDir,
          explicitGroup: false,
        });
      }
      continue;
    }

    const rawRefs = Array.from(
      new Set([...(f.pin ? [f.pin] : []), ...(Array.isArray(f.pins) ? f.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      errors.push(`flag (${net}): 必须提供 pin、pins、at 或 on_wire`);
      continue;
    }

    const resolved: RouteEndpoint[] = [];
    const validRefs: string[] = [];
    let multiSubPartExpanded = false;
    for (const refStr of rawRefs) {
      const eps = resolveFlagEndpoints(refStr);
      if (eps.length === 0) {
        errors.push(`flag ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else if (eps.length > 1) {
        // Multi-part component sharing the same designator+pin (e.g. U8.1 & U8.2 both having pin 8):
        // emit one independent local flag task per sub-part so they stay locally decoupled without cross-sheet long wires!
        multiSubPartExpanded = true;
        for (const ep of eps) {
          pendingFlagTasks.push({
            net,
            kind,
            resolved: [ep],
            rawRefs: [refStr],
            stub: f.stub,
            rotation: effectiveRot,
            bend_y: f.bend_y,
            lockOrientation,
            forcedDir,
            explicitGroup: false,
          });
        }
      } else {
        resolved.push(eps[0]);
        validRefs.push(refStr);
      }
    }
    if (resolved.length === 0) continue;

    pendingFlagTasks.push({
      net,
      kind,
      resolved,
      rawRefs: validRefs,
      stub: f.stub,
      rotation: effectiveRot,
      bend_y: f.bend_y,
      lockOrientation,
      forcedDir,
      explicitGroup: !multiSubPartExpanded && resolved.length > 1,
    });
  }

  // Intercept Power/GND mistakenly placed in `ports` early so they can also coalesce cleanly with `flags`!
  const signalPorts: PortSpecInput[] = [];
  for (const p of ports) {
    const net = str(p.net);
    if (!net) {
      errors.push(`port ${p.pin ?? (p.pins ?? []).join(',')}: 缺少 net 名称`);
      continue;
    }
    const railKind = classifyPowerOrGroundNet(net);
    if (!railKind) {
      signalPorts.push(p);
      continue;
    }

    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      errors.push(`port (${net}): 必须提供 pin 或 pins`);
      continue;
    }
    const resolved: RouteEndpoint[] = [];
    const validRefs: string[] = [];
    for (const refStr of rawRefs) {
      const ep = resolveEndpoint(refStr);
      if (!ep) {
        errors.push(`port ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else {
        resolved.push(ep);
        validRefs.push(refStr);
      }
    }
    if (resolved.length === 0) continue;

    styleCorrections.push(
      `规范纠偏: 电源/地网络 '${net}' 不应使用跨页端口 (NetPort)，已自动转为标准 ${railKind} 电源/地符号（全局天然跨页互通；ports 仅用于跨页普通信号线）。`,
    );
    pendingFlagTasks.push({
      net,
      kind: railKind,
      resolved,
      rawRefs: validRefs,
      explicitGroup: resolved.length > 1,
    });
  }

  // Auto-coalesce consecutive same-component, same-side, same-net pins (even with varied `stub` or default `rotation: 0`!)
  const coalescedTasks: PendingFlagTask[] = [];
  interface MergeEntry {
    ep: RouteEndpoint;
    ref: string;
    sideIdx: number;
    taskIdx: number;
    stub?: number;
    rotation?: number;
  }
  const bucketMap = new Map<
    string,
    { net: string; kind: PendingFlagTask['kind']; customRotation?: number; entries: MergeEntry[] }
  >();
  const consumedTaskIndices = new Set<number>();

  pendingFlagTasks.forEach((task, taskIdx) => {
    // Skip auto-merge when explicit custom bend_y or forced orientation was specified
    if (task.bend_y !== undefined || task.lockOrientation) {
      return;
    }
    const metas = task.resolved.map((ep) => pinByCoordKey.get(`${ep.x},${ep.y}`));
    if (metas.some((m) => !m)) return;
    const primId = metas[0]!.primitiveId;
    const rot = normalizeRotation90(task.resolved[0].rotation);
    if (metas.some((m, i) => m!.primitiveId !== primId || normalizeRotation90(task.resolved[i].rotation) !== rot)) {
      return;
    }
    // Check if explicit multi-pin spans non-adjacent pins (e.g. J1.A4B9 + J1.B4A9); keep explicit non-adjacent groups intact
    const sideIndices = task.resolved.map(
      (ep) => sidePinIndexMap.get(`${primId}:${rot}:${ep.x},${ep.y}`) ?? -999,
    );
    if (sideIndices.some((i) => i < 0)) return;
    if (task.explicitGroup) {
      const sortedIdx = [...sideIndices].sort((a, b) => a - b);
      const isContiguous = sortedIdx.every((v, i) => i === 0 || v - sortedIdx[i - 1] <= 1);
      if (!isContiguous) return;
    }

    // Since all pin-attached flags auto-align along the final wire exit direction, coalesce adjacent same-component,
    // same-side, same-net pins regardless of any caller-supplied `rotation`!
    const normTaskRot =
      typeof task.rotation === 'number' && Number.isFinite(task.rotation)
        ? normalizeRotation90(task.rotation)
        : undefined;
    const bucketKey = `${primId}:${rot}:${task.kind}:${task.net.toUpperCase()}`;
    const bucket = bucketMap.get(bucketKey) ?? {
      net: task.net,
      kind: task.kind,
      entries: [],
    };
    task.resolved.forEach((ep, i) => {
      bucket.entries.push({
        ep,
        ref: task.rawRefs[i],
        sideIdx: sideIndices[i],
        taskIdx,
        stub: task.stub,
        rotation: normTaskRot,
      });
    });
    bucketMap.set(bucketKey, bucket);
    consumedTaskIndices.add(taskIdx);
  });

  // Push non-consumed tasks unchanged
  pendingFlagTasks.forEach((task, idx) => {
    if (!consumedTaskIndices.has(idx)) coalescedTasks.push(task);
  });

  // Split each component-side-net bucket into contiguous adjacent runs!
  for (const bucket of bucketMap.values()) {
    // Deduplicate identical pin coordinates
    const bySideIdx = new Map<number, MergeEntry>();
    for (const e of bucket.entries) {
      if (!bySideIdx.has(e.sideIdx)) bySideIdx.set(e.sideIdx, e);
    }
    const sorted = Array.from(bySideIdx.values()).sort((a, b) => a.sideIdx - b.sideIdx);
    let run: MergeEntry[] = [];
    const flushRun = () => {
      if (run.length === 0) return;
      coalescedTasks.push({
        net: bucket.net,
        kind: bucket.kind,
        resolved: run.map((r) => r.ep),
        rawRefs: run.map((r) => r.ref),
        // Preserve custom stub/rotation for an unmerged single pin; use unified clean trunk when >=2 adjacent pins coalesced
        ...(run.length === 1 && run[0].stub !== undefined ? { stub: run[0].stub } : {}),
        ...(run.length === 1 && run[0].rotation !== undefined
          ? { rotation: run[0].rotation }
          : bucket.customRotation !== undefined
            ? { rotation: bucket.customRotation }
            : {}),
        explicitGroup: run.length > 1,
      });
      run = [];
    };
    for (const item of sorted) {
      if (run.length === 0 || item.sideIdx === run[run.length - 1].sideIdx + 1) {
        run.push(item);
      } else {
        flushRun();
        run.push(item);
      }
    }
    flushRun();
  }

  // 2. Cross-sheet / inter-block signal NetPorts FIRST (Power/GND already intercepted above)
  // Placing signal NetPorts before Power/GND flags ensures multi-pin connectors (e.g. 2x10 BoosterPack
  // headers J401/J402) lock down clean parallel signal ports first, and sandwiched/boundary Power/GND
  // flags then see all port label boxes in `usedFlagBoxes` and route cleanly outside them!
  const resolveAlignedPortRotation = (
    dir: 'IN' | 'OUT' | 'BI',
    wireDir: number,
    explicit: number | undefined,
    hasWireDir: boolean,
    net: string,
  ): 0 | 90 | 180 | 270 => {
    if (!hasWireDir) {
      return typeof explicit === 'number' && Number.isFinite(explicit)
        ? normalizeRotation90(explicit)
        : 0;
    }
    const natural = portRotationAlongWire(dir, wireDir);
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
      const req = normalizeRotation90(explicit);
      if (req !== natural) {
        styleCorrections.push(
          `方向自动对齐: 端口 '${net}'(${dir}) 指定的 rotation=${req}° 未顺着导线出口方向(${normalizeRotation90(wireDir)}°)，已自动调整为顺线朝外 ${natural}°（防端口倒转/扎件）。`,
        );
      }
    }
    return natural;
  };

  // Helper: detect when a pin already has a collinear own-net wire running straight outward along `vec`
  // to an L-corner (e.g. pull-up resistor R306 T-tapping off U301.1's horizontal wire at (840, 380))
  // rather than terminating on another component's pin (e.g. J1.B6 -> D1.1).
  // Allows a NetPort on that pin to continue straight horizontally past the pull-up corner instead of
  // detouring vertically!
  const findCollinearOwnWireContinuation = (
    ep: RouteEndpoint,
    vec: { dx: number; dy: number },
    myNet?: string,
  ): { farTip: Point2D; farDist: number } | null => {
    const myNetUp = myNet?.trim().toUpperCase();
    const isHoriz = Math.abs(vec.dx) > 0.5;
    let cur: Point2D = { x: ep.x, y: ep.y };
    let farDist = 0;
    for (let hop = 0; hop < 8; hop++) {
      let bestNext: Point2D | null = null;
      let bestDist = farDist;
      for (const w of drawnWires) {
        if (myNetUp && w.net && w.net !== myNetUp) continue;
        if (!pointOnSegment(cur, w.a, w.b, 0.5)) continue;
        const wHoriz = Math.abs(w.a.y - w.b.y) <= 0.5;
        const wVert = Math.abs(w.a.x - w.b.x) <= 0.5;
        if (isHoriz ? !wHoriz : !wVert) continue;
        for (const end of [w.a, w.b]) {
          const proj = (end.x - ep.x) * vec.dx + (end.y - ep.y) * vec.dy;
          if (proj <= farDist + 0.5) continue;
          // Reject if any unrelated component pin sits on this collinear segment (e.g. J1.B6 -> D1.1)
          const hitsOtherPin = allPinPoints.some(
            (pt) => !samePt(pt, ep) && pointOnSegment(pt, cur, end, 0.5),
          );
          if (hitsOtherPin) return null;
          if (proj > bestDist) {
            bestDist = proj;
            bestNext = { x: roundHalf(end.x), y: roundHalf(end.y) };
          }
        }
      }
      if (!bestNext) break;
      cur = bestNext;
      farDist = bestDist;
    }
    if (farDist <= 0.5) return null;
    // Double-check the far tip itself is NOT an unrelated component pin or inside a component body
    if (allPinPoints.some((pt) => !samePt(pt, ep) && samePt(pt, cur))) return null;
    return { farTip: cur, farDist };
  };

  // Pre-compute shared parallel stub lengths for same-component, same-side single-pin NetPorts
  // so adjacent ports (e.g. UART_TX & UART_RX, SPI_CS & SPI_MISO) always line up cleanly parallel!
  interface PreparedSinglePort {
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
  const parallelGroupStubByPortIdx = new Map<number, number>();
  const singlePortsBySide = new Map<string, PreparedSinglePort[]>();
  const STRAIGHT_PORT_STUB_CANDIDATES = [30, 20, 10, 40, 50, 60, 80, 90, 100, 110, 120, 140, 160, 180, 200];

  signalPorts.forEach((p, idx) => {
    const net = str(p.net);
    const dir = p.dir === 'IN' || p.dir === 'OUT' || p.dir === 'BI' ? p.dir : 'BI';
    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length !== 1) return;
    const ep = resolveEndpoint(rawRefs[0]);
    if (!ep || !ep.hasPinDirection) return;
    const meta = pinByCoordKey.get(`${ep.x},${ep.y}`);
    if (!meta) return;
    const wireDir = normalizeRotation90(ep.rotation);
    const requestedStub =
      typeof p.stub === 'number' && Number.isFinite(p.stub)
        ? p.stub <= 0
          ? 0
          : Math.max(5, snapGrid(p.stub, 5))
        : 30;
    const vec = dirVectorFromRotation(wireDir);
    const cont = findCollinearOwnWireContinuation(ep, vec, net);
    const rx = roundHalf(ep.x + vec.dx * requestedStub);
    const ry = roundHalf(ep.y + vec.dy * requestedStub);
    if (!cont && findOwnInlineWireHit(ep, rx, ry, estimatePortBBox(wireDir, rx, ry, net), net)) return;

    const groupKey = `${meta.primitiveId}:${wireDir}`;
    const arr = singlePortsBySide.get(groupKey) ?? [];
    arr.push({
      idx,
      ep,
      startPt: cont ? cont.farTip : ep,
      baseEps: cont ? [ep, cont.farTip] : [ep],
      minDist: cont ? Math.ceil((cont.farDist + 10) / 10) * 10 : 0,
      net,
      dir,
      wireDir,
      requestedStub,
      primId: meta.primitiveId,
    });
    singlePortsBySide.set(groupKey, arr);
  });

  for (const grp of singlePortsBySide.values()) {
    if (grp.length < 2) continue;
    const vec = dirVectorFromRotation(grp[0].wireDir);
    const maxReq = Math.max(...grp.map((g) => Math.max(g.requestedStub, g.minDist)));
    const minRequired = Math.max(...grp.map((g) => g.minDist));
    const candidates = Array.from(new Set([maxReq, ...STRAIGHT_PORT_STUB_CANDIDATES])).filter(
      (c) => c >= minRequired,
    );
    let picked: number | null = null;
    // Pass 1: prefer zero foreign-wire crossings when straight horizontal alignment is available
    for (const cand of candidates) {
      const allClearNoCross = grp.every((item) => {
        const cx = roundHalf(item.ep.x + vec.dx * cand);
        const cy = roundHalf(item.ep.y + vec.dy * cand);
        const needSeg = Math.hypot(cx - item.startPt.x, cy - item.startPt.y) > 0.5;
        return (
          (!needSeg ||
            (segmentClearForStub(item.baseEps, item.startPt, { x: cx, y: cy }, item.net) &&
              !segmentCrossesForeignWire(item.baseEps, item.startPt, { x: cx, y: cy }, item.net))) &&
          !hasPortCollision(item.baseEps, item.wireDir, cx, cy, item.net)
        );
      });
      if (allClearNoCross) {
        picked = cand;
        break;
      }
    }
    // Pass 2: allow clean perpendicular X-crossing past a vertical pull-up wire (e.g. R307 at x=800)
    // so adjacent horizontal ports (SPI_CS & SPI_MISO) stay cleanly aligned instead of Z-jogging or rotating 90°!
    if (picked === null) {
      for (const cand of candidates) {
        const allClear = grp.every((item) => {
          const cx = roundHalf(item.ep.x + vec.dx * cand);
          const cy = roundHalf(item.ep.y + vec.dy * cand);
          const needSeg = Math.hypot(cx - item.startPt.x, cy - item.startPt.y) > 0.5;
          return (
            (!needSeg || segmentClearForStub(item.baseEps, item.startPt, { x: cx, y: cy }, item.net)) &&
            !hasPortCollision(item.baseEps, item.wireDir, cx, cy, item.net)
          );
        });
        if (allClear) {
          picked = cand;
          break;
        }
      }
    }
    if (picked !== null) {
      for (const item of grp) parallelGroupStubByPortIdx.set(item.idx, picked);
    }
  }

  // Track foreign components whose body/silkscreen crowded a signal NetPort corridor (e.g. horizontal C303 too close to U302)
  const portBlockerMap = new Map<string, { dirDesc: string; nets: Set<string> }>();
  const recordPortCorridorBlocker = (blockerRef: string | null, wireDir: number, net: string) => {
    if (!blockerRef) return;
    const dirDesc =
      wireDir === 0
        ? '右移 +40~60'
        : wireDir === 180
          ? '左移 -40~60'
          : wireDir === 90
            ? '上移 +40~60'
            : '下移 -40~60';
    const existing = portBlockerMap.get(blockerRef);
    if (existing) {
      existing.nets.add(net);
    } else {
      portBlockerMap.set(blockerRef, { dirDesc, nets: new Set([net]) });
    }
  };

  // Reusable collision-safe, inline-wire-aware single-pin NetPort placer (also used by multi-pin port fallback!)
  const placeSingleSignalPort = async (
    ep: RouteEndpoint,
    dir: 'IN' | 'OUT' | 'BI',
    net: string,
    stubOpt?: number,
    rotOpt?: number,
    alignedStub?: number,
  ) => {
    const vec = dirVectorFromRotation(ep.rotation);
    const wireDir = normalizeRotation90(ep.rotation);
    const normalStub =
      typeof stubOpt === 'number' && Number.isFinite(stubOpt)
        ? stubOpt <= 0
          ? 0
          : Math.max(5, snapGrid(stubOpt, 5))
        : 30;
    const requestedStub = alignedStub !== undefined ? alignedStub : normalStub;
    let stubLen = requestedStub;
    const hasWireDir = ep.hasPinDirection || stubLen > 0;
    const safeRot = resolveAlignedPortRotation(dir, wireDir, rotOpt, hasWireDir, net);

    // Detect if a pull-up / T-branch L-corner already extends straight outward from `ep` along `vec`
    // (without hitting another component's pin) — if so, continue straight outward past the corner!
    const cont = ep.hasPinDirection ? findCollinearOwnWireContinuation(ep, vec, net) : null;
    const startPt: Point2D = cont ? cont.farTip : ep;
    const baseEps: Point2D[] = cont ? [ep, cont.farTip] : [ep];
    const minDist = cont ? Math.ceil((cont.farDist + 10) / 10) * 10 : 0;

    // Guardrail: NEVER place a NetPort directly INLINE on top of an existing pin-to-pin wire (e.g. J1.B6 -> D1.1)
    // -> automatically T-branch cleanly off the wire!
    const reqPx = roundHalf(ep.x + vec.dx * stubLen);
    const reqPy = roundHalf(ep.y + vec.dy * stubLen);
    const inlinePortHit = findOwnInlineWireHit(
      ep,
      reqPx,
      reqPy,
      estimatePortBBox(wireDir, reqPx, reqPy, net),
      net,
    );
    if (!cont && inlinePortHit && (await tryTBranchPortOffWire(ep, inlinePortHit, dir, net))) {
      return;
    }

    // Collision & sheet-boundary check for single-pin NetPort
    const reqNeedSeg = Math.hypot(reqPx - startPt.x, reqPy - startPt.y) > 0.5;
    const reqOk =
      stubLen >= minDist &&
      (!reqNeedSeg || segmentClearForStub(baseEps, startPt, { x: reqPx, y: reqPy }, net)) &&
      !hasPortCollision(baseEps, wireDir, reqPx, reqPy, net);
    let foundClear = reqOk;
    if (!foundClear && ep.hasPinDirection) {
      const candidates = [30, 20, 10, 40, 50, 60, 80, 90, 100, 110, 120, 140, 160, 180, 200].filter(
        (c) => c !== stubLen && c >= minDist,
      );
      // Pass 1: zero-crossing straight stubs
      for (const cand of candidates) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        const needSeg = Math.hypot(cx - startPt.x, cy - startPt.y) > 0.5;
        if (
          (!needSeg ||
            (segmentClearForStub(baseEps, startPt, { x: cx, y: cy }, net) &&
              !segmentCrossesForeignWire(baseEps, startPt, { x: cx, y: cy }, net))) &&
          !hasPortCollision(baseEps, wireDir, cx, cy, net)
        ) {
          stubLen = cand;
          foundClear = true;
          break;
        }
      }
      // Pass 2: straight stubs allowed to cleanly X-cross perpendicular wires (avoids Z-jogging across neighbor pins
      // or rotating horizontal IC signal ports 90° vertical!)
      if (!foundClear) {
        for (const cand of candidates) {
          const cx = roundHalf(ep.x + vec.dx * cand);
          const cy = roundHalf(ep.y + vec.dy * cand);
          const needSeg = Math.hypot(cx - startPt.x, cy - startPt.y) > 0.5;
          if (
            (!needSeg || segmentClearForStub(baseEps, startPt, { x: cx, y: cy }, net)) &&
            !hasPortCollision(baseEps, wireDir, cx, cy, net)
          ) {
            stubLen = cand;
            foundClear = true;
            break;
          }
        }
      }
    }

    // If straight continuation past a collinear L-corner was still blocked, fall back to T-branching off the wire
    if (!foundClear && cont && inlinePortHit && (await tryTBranchPortOffWire(ep, inlinePortHit, dir, net))) {
      return;
    }

    // If straight ray is blocked (e.g. facing straight into an opposite component body like U4.2 <-> R30.1!),
    // automatically L-bend or Z-jog into open space on strict 10-grid coordinates (zero-crossing first so adjacent
    // ports like CAN_RX never hop across sibling CAN_TX!).
    if (!foundClear && ep.hasPinDirection) {
      recordPortCorridorBlocker(
        findBlockingPartForPort(
          baseEps,
          wireDir,
          roundHalf(ep.x + vec.dx * normalStub),
          roundHalf(ep.y + vec.dy * normalStub),
          net,
        ),
        wireDir,
        net,
      );
      const cornerStubs = [20, 10, 30];
      for (const forbidCross of [true, false]) {
        for (const cs of cornerStubs) {
          const cx = roundHalf(ep.x + vec.dx * cs);
          const cy = roundHalf(ep.y + vec.dy * cs);
          if (!segmentClearForStub(ep, ep, { x: cx, y: cy }, net)) continue;
          if (forbidCross && segmentCrossesForeignWire([ep], ep, { x: cx, y: cy }, net)) continue;
          const cornerPt: Point2D = { x: cx, y: cy };
          const eps = [ep, cornerPt];
          if (vec.dy !== 0) {
            // Vertical pin blocked -> bend horizontally left/right for a super-readable horizontal NetPort!
            for (const dx of [30, -30, 40, -40, 50, -50]) {
              const tx = roundHalf(cx + dx);
              const hDir: 0 | 180 = dx > 0 ? 0 : 180;
              if (
                segmentClearForStub(eps, cornerPt, { x: tx, y: cy }, net) &&
                (!forbidCross || !segmentCrossesForeignWire(eps, cornerPt, { x: tx, y: cy }, net)) &&
                !hasPortCollision(eps, hDir, tx, cy, net)
              ) {
                await createWireSeg(
                  [
                    [ep.x, ep.y, cx, cy],
                    [cx, cy, tx, cy],
                  ],
                  undefined,
                  net,
                );
                await createPortAt(dir, net, tx, cy, portRotationAlongWire(dir, hDir), hDir);
                styleCorrections.push(
                  `防撞避让: 端口 '${net}' 正前方被器件/导线阻挡，已自动 L 形侧向引出（防端口扎入器件本体）。`,
                );
                return;
              }
            }
          } else if (vec.dx !== 0) {
            // Prefer a clean 10-grid horizontal Z-jog (out -> vertical offset ±20/±30 -> horizontal stub + horizontal NetPort)
            // so adjacent 10-unit-pitch pins fan out horizontally without symbols colliding or hopping over sibling wires!
            const hDir: 0 | 180 = vec.dx > 0 ? 0 : 180;
            for (const dy of [-20, 20, -30, 30, -40, 40]) {
              const ty = roundHalf(cy + dy);
              const jogPt: Point2D = { x: cx, y: ty };
              const tx = roundHalf(cx + vec.dx * 20);
              const zEps = [ep, cornerPt, jogPt];
              if (
                segmentClearForStub(eps, cornerPt, jogPt, net) &&
                (!forbidCross || !segmentCrossesForeignWire(eps, cornerPt, jogPt, net)) &&
                segmentClearForStub(zEps, jogPt, { x: tx, y: ty }, net) &&
                (!forbidCross || !segmentCrossesForeignWire(zEps, jogPt, { x: tx, y: ty }, net)) &&
                !hasPortCollision(zEps, hDir, tx, ty, net)
              ) {
                await createWireSeg(
                  [
                    [ep.x, ep.y, cx, cy],
                    [cx, cy, cx, ty],
                    [cx, ty, tx, ty],
                  ],
                  undefined,
                  net,
                );
                await createPortAt(dir, net, tx, ty, portRotationAlongWire(dir, hDir), hDir);
                styleCorrections.push(
                  `防撞避让: 端口 '${net}' 邻近端口/障碍拥挤，已自动 Z 形水平错层展开（防端口文字贴合）。`,
                );
                return;
              }
            }
            for (const dy of [30, -30, 40, -40, 50, -50]) {
              const ty = roundHalf(cy + dy);
              const vDir: 90 | 270 = dy > 0 ? 90 : 270;
              if (
                segmentClearForStub(eps, cornerPt, { x: cx, y: ty }, net) &&
                (!forbidCross || !segmentCrossesForeignWire(eps, cornerPt, { x: cx, y: ty }, net)) &&
                !hasPortCollision(eps, vDir, cx, ty, net)
              ) {
                await createWireSeg(
                  [
                    [ep.x, ep.y, cx, cy],
                    [cx, cy, cx, ty],
                  ],
                  undefined,
                  net,
                );
                await createPortAt(dir, net, cx, ty, portRotationAlongWire(dir, vDir), vDir);
                styleCorrections.push(
                  `防撞避让: 端口 '${net}' 正前方被器件/导线阻挡，已自动 L 形垂直引出（防端口扎入器件本体）。`,
                );
                return;
              }
            }
          }
        }
      }
    }

    // If the port was forced to squeeze short (<=10) or jump far (>=100) because a foreign component sits right
    // in front of its default corridor (e.g. horizontal C303 at x=900 blocking U302's CAN_TX/CAN_RX), name it!
    if (ep.hasPinDirection && ((normalStub >= 20 && stubLen <= 10) || stubLen >= 100)) {
      recordPortCorridorBlocker(
        findBlockingPartForPort(
          baseEps,
          wireDir,
          roundHalf(ep.x + vec.dx * normalStub),
          roundHalf(ep.y + vec.dy * normalStub),
          net,
        ),
        wireDir,
        net,
      );
    }

    const px = roundHalf(ep.x + vec.dx * stubLen);
    const py = roundHalf(ep.y + vec.dy * stubLen);
    if (!foundClear && (hasHardAnchorShort(baseEps, px, py, net) ||
        !segmentClearForStub(baseEps, startPt, { x: px, y: py }, net))) {
      throw Error('端口无安全引出通道，已拒绝落线。');
    }
    if (Math.hypot(px - startPt.x, py - startPt.y) > 0.5) {
      await createWireSeg([startPt.x, startPt.y, px, py], undefined, net);
    }
    await createPortAt(dir, net, px, py, safeRot, wireDir);
  };

  for (let pIdx = 0; pIdx < signalPorts.length; pIdx++) {
    const p = signalPorts[pIdx];
    const net = str(p.net);
    const dir = p.dir === 'IN' || p.dir === 'OUT' || p.dir === 'BI' ? p.dir : 'BI';
    const rawRefs = Array.from(
      new Set([...(p.pin ? [p.pin] : []), ...(Array.isArray(p.pins) ? p.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      errors.push(`port (${net}): 必须提供 pin 或 pins`);
      continue;
    }

    const resolved: RouteEndpoint[] = [];
    for (const refStr of rawRefs) {
      const ep = resolveEndpoint(refStr);
      if (!ep) {
        errors.push(`port ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else {
        resolved.push(ep);
      }
    }
    if (resolved.length === 0) continue;

    try {
      for (const ep of resolved) checkSymbolNet(ep, net);
      if (resolved.length === 1) {
        await placeSingleSignalPort(
          resolved[0],
          dir,
          net,
          p.stub,
          p.rotation,
          parallelGroupStubByPortIdx.get(pIdx),
        );
      } else {
        const byRot = new Map<number, RouteEndpoint[]>();
        for (const ep of resolved) {
          const r = normalizeRotation90(ep.rotation);
          const arr = byRot.get(r) ?? [];
          arr.push(ep);
          byRot.set(r, arr);
        }

        // Special smart case: 2 nearby pins with DIFFERENT directions (e.g. U4.2 DOWN + R30.1 UP for ONEWIRE_DQ!) ->
        // connect them with ONE clean wire and T-branch ONE single readable NetPort sideways instead of stabbing 2 ports into each other!
        if (resolved.length === 2 && byRot.size === 2) {
          const [epA, epB] = resolved;
          const dist = Math.hypot(epA.x - epB.x, epA.y - epB.y);
          const aId = pinByCoordKey.get(`${epA.x},${epA.y}`)?.primitiveId;
          const bId = pinByCoordKey.get(`${epB.x},${epB.y}`)?.primitiveId;
          const faces = (p: RouteEndpoint, target: RouteEndpoint) => {
            const v = dirVectorFromRotation(p.rotation);
            return v.dx * (target.x - p.x) + v.dy * (target.y - p.y) > 0;
          };
          if (dist <= 220 && aId && bId && aId !== bId && faces(epA, epB) && faces(epB, epA)) {
            const wireNetUp = net.toUpperCase();
            const bodyObstacles = obstacles.map((obs) => {
              const padded = expandBBox(obs.bodyBBox, 4);
              const containsEp =
                (epA.x >= padded.minX && epA.x <= padded.maxX && epA.y >= padded.minY && epA.y <= padded.maxY) ||
                (epB.x >= padded.minX && epB.x <= padded.maxX && epB.y >= padded.minY && epB.y <= padded.maxY);
              return containsEp ? obs.bodyBBox : padded;
            });
            const avoidWires: Array<[Point2D, Point2D]> = drawnWires
              .filter(
                (seg) =>
                  !(seg.net && seg.net === wireNetUp) &&
                  !pointOnSegment(epA, seg.a, seg.b, 0.5) &&
                  !pointOnSegment(epB, seg.a, seg.b, 0.5),
              )
              .map((seg) => [seg.a, seg.b]);
            const line = routeOrthogonalWire(epA, epB, {
              bodyObstacles: [...bodyObstacles, ...pinLegs],
              forbiddenPins: allPinPoints,
              avoidWireSegments: avoidWires,
            });
            const segs = extractRawWireSegments(line);
            if (!segs.length || !segs.every(([a,b]) => segmentClearForStub(resolved, a, b, net) &&
                !segmentCutsUsedFlagOrPort(resolved, a, b))) {
              for (const ep of resolved) await placeSingleSignalPort(ep, dir, net, p.stub, p.rotation);
              continue;
            }
            await createWireSeg(line, undefined, net);
            // Pick the longest segment of the connecting wire to T-branch ONE clean NetPort off it
            let bestSeg: TrackedWireSegment | undefined;
            let bestLen = -1;
            for (const [sa, sb] of segs) {
              const len = Math.abs(sb.x - sa.x) + Math.abs(sb.y - sa.y);
              if (len > bestLen) {
                bestLen = len;
                bestSeg = { a: sa, b: sb, net: wireNetUp };
              }
            }
            if (bestSeg && (await tryTBranchPortOffWire(epA, bestSeg, dir, net))) {
              continue;
            }
            // Fallback: single collision-safe port on epA
            await placeSingleSignalPort(epA, dir, net, p.stub, p.rotation);
            continue;
          }
        }

        for (const [rot, side] of byRot) {
          for (const grp of localGroups(side, rot, false)) {
            if (grp.length > 1 && await trySharedBus(grp, rot, net, { port: dir }, p.stub, p.rotation)) continue;
            for (const ep of grp) await placeSingleSignalPort(ep, dir, net, p.stub, p.rotation);
          }
        }
      }
    } catch (err) {
      errors.push(`port ${rawRefs.join(',')} (${net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const [ref, info] of portBlockerMap.entries()) {
    const netList = Array.from(info.nets).slice(0, 4).join('、');
    styleWarnings.push(
      `端口走廊拥挤告警: 端口 ${netList} 正前方被器件 ${ref} 阻挡（已临时回缩/避让）；建议调用 eda_sch_edit(action="modify", cleanup_wires=true) 将 ${ref} 沿外侧${info.dirDesc}（距 IC 引脚 >= 140 留足端口体+文字宽度）或改竖放至 IC 上/下方。`,
    );
  }

  // 3. Execute all coalesced Power / GND / Net-label flag tasks (aware of all signal NetPorts placed above).
  //    Order boundary-pin tasks (top/bottom edge pins on horizontal IC/connector sides, e.g. J1.B12/A12 GND)
  //    ahead of interior pins on the same side so boundary pins claim the innermost short escape without crossing!
  const taskBoundaryPriority = (task: PendingFlagTask): number => {
    if (task.kind === 'NET') return 2;
    let hasBoundary = false;
    for (const ep of task.resolved) {
      const r = normalizeRotation90(ep.rotation);
      if (r !== 0 && r !== 180) continue;
      const meta = pinByCoordKey.get(`${ep.x},${ep.y}`);
      if (!meta) continue;
      const sidePins = pinsByCompSide.get(`${meta.primitiveId}:${r}`) ?? [];
      if (sidePins.length < 3) continue;
      const crowding = analyzeHorizontalPinCrowding(
        ep.y,
        sidePins.map((p) => p.y),
        task.kind,
      );
      if (crowding.isTopBoundaryPin || crowding.isBottomBoundaryPin) {
        hasBoundary = true;
        break;
      }
    }
    return hasBoundary ? 0 : 1;
  };
  const orderedFlagTasks = coalescedTasks
    .map((task, idx) => ({ task, idx, prio: taskBoundaryPriority(task) }))
    .sort((a, b) => a.prio - b.prio || a.idx - b.idx)
    .map((x) => x.task);

  for (const task of orderedFlagTasks) {
    try {
      await placeFlagEndpoints(
        task.resolved,
        task.rawRefs,
        task.net,
        task.kind,
        task.stub,
        task.rotation,
        task.bend_y,
        task.lockOrientation,
        task.forcedDir,
      );
    } catch (err) {
      errors.push(`flag ${task.rawRefs.join(',')} (${task.net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Rigid power/GND orientation nagging removed: horizontal flags, upward GND, and downward
  // negative/op-amp supply flags are all valid schematic conventions.
  void upsideDownGndRefs;
  void upsideDownVccRefs;

  // Auto-trim over-extended bare-coordinate trunk tails when `targetTrunkSegments` tapped earlier on the trunk
  // (e.g. `+5V` horizontal bus extended to (1150,1040) while U2.2 tapped cleanly at (1130,1040)).
  if (earlyTruncatedTrunkTips.length > 0) {
    try {
      const deadTips = earlyTruncatedTrunkTips
        .map((t) => t.origTip)
        .filter(
          (pt) =>
            !allPinPoints.some((p) => samePt(p, pt)) &&
            !existingCanvasFlags.some((f) => samePt(f, pt)) &&
            !usedFlagBoxes.some((fb) => fb.anchor != null && samePt(fb.anchor, pt)),
        );
      if (deadTips.length > 0) {
        const liveWires = await fetchAllSchematicWires(bridge);
        const liveAnchors: Point2D[] = [
          ...allPinPoints,
          ...existingCanvasFlags.map((f) => ({ x: f.x, y: f.y })),
          ...usedFlagBoxes.filter((fb) => fb.anchor != null).map((fb) => fb.anchor!),
        ];
        let trimmedTailCount = 0;
        for (const rw of liveWires) {
          const wid = str(rw.primitiveId);
          const segs = extractRawWireSegments(rw.line);
          if (!wid || segs.length < 2) continue;
          if (!deadTips.some((dt) => segs.some(([a, b]) => samePt(a, dt) || samePt(b, dt)))) continue;
          const { kept, prunedCount } = pruneDeadStubSegmentsFromPolyline(segs, deadTips, liveAnchors, 0.8);
          if (prunedCount > 0 && kept.length > 0) {
            const newLine = kept.map(([a, b]) => [a.x, a.y, b.x, b.y]);
            try {
              await bridge.callEda('sch_PrimitiveWire.modify', [wid, { line: newLine }], 8000);
              trimmedTailCount += prunedCount;
            } catch {
              try {
                await bridge.callEda('sch_PrimitiveWire.delete', [[wid]], 8000);
                const wNetStr = str(rw.net);
                await bridge.callEda('sch_PrimitiveWire.create', wNetStr ? [newLine, wNetStr] : [newLine], 8000);
                trimmedTailCount += prunedCount;
              } catch {
                // Non-fatal
              }
            }
          }
        }
        if (trimmedTailCount > 0) {
          // Refresh tracked `drawnWires` so the subsequent dangling-tail check reflects the trimmed wires
          const refreshedWires = await fetchAllSchematicWires(bridge).catch(() => null);
          if (Array.isArray(refreshedWires)) {
            drawnWires.length = 0;
            for (const rw of refreshedWires) {
              const wNet = str(rw.net).toUpperCase() || undefined;
              for (const [sa, sb] of extractRawWireSegments(rw.line)) {
                drawnWires.push({ a: sa, b: sb, net: wNet });
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Objective visual-box overlap check: report real text/port collisions honestly without silently distorting wires
  const objectiveVisualWarnings = detectObjectiveVisualOverlaps({
    obstacles,
    createdFlags: createdFlagVisuals,
    createdPorts: createdPortVisuals,
    allPorts: allPortVisuals,
    createdWireSegs: createdWireSegVisuals,
  });
  if (objectiveVisualWarnings.length > 0) {
    styleWarnings.push(...objectiveVisualWarnings);
  }

  // Non-blocking warning when newly created physical wires bridge across distinct module region boxes
  // (explicit direct-wire exemptions stay allowed, while nudging toward NetPort decoupling).
  if (createdWireSegVisuals.length > 0) {
    try {
      const rawRects = await bridge.callEda('sch_PrimitiveRectangle.getAll', [], 5000).catch(() => []);
      if (Array.isArray(rawRects) && rawRects.length >= 2) {
        const modBoxes: BBox[] = [];
        for (const r of rawRects as Array<Record<string, unknown>>) {
          const tx = Number(r.topLeftX);
          const ty = Number(r.topLeftY);
          const rw = Number(r.width);
          const rh = Number(r.height);
          if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
          if (Math.abs(rw) < 60 || Math.abs(rh) < 60) continue;
          modBoxes.push({
            minX: Math.min(tx, tx + rw),
            maxX: Math.max(tx, tx + rw),
            minY: Math.min(ty, ty - rh),
            maxY: Math.max(ty, ty - rh),
          });
        }
        const leafBoxes = modBoxes.filter(
          (b, i) =>
            !modBoxes.some(
              (other, j) =>
                j !== i &&
                other.minX > b.minX &&
                other.maxX < b.maxX &&
                other.minY > b.minY &&
                other.maxY < b.maxY,
            ),
        );
        if (leafBoxes.length >= 2) {
          const hitBoxIdx = (pt: Point2D): number =>
            leafBoxes.findIndex((b) => pt.x >= b.minX && pt.x <= b.maxX && pt.y >= b.minY && pt.y <= b.maxY);
          const warnedPairs = new Set<string>();
          for (const seg of createdWireSegVisuals) {
            const bi = hitBoxIdx(seg.a);
            const bj = hitBoxIdx(seg.b);
            if (bi >= 0 && bj >= 0 && bi !== bj) {
              const pairKey = bi < bj ? `${bi}:${bj}` : `${bj}:${bi}`;
              if (!warnedPairs.has(pairKey)) {
                warnedPairs.add(pairKey);
                styleWarnings.push(
                  '跨模块飞线提示: 检测到物理导线跨越了不同功能模块外框，建议改用同名 NetPort（IN/OUT/BI）解耦模块，并留足模块框间距。',
                );
              }
            }
          }
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Detect unlabeled blind dangling coordinate wire tails created in this call (e.g. `Q3.1 -> 880,600` when taps end at 820)
  const coordWireCandidates: Point2D[] = [];
  for (const w of wires) {
    if (w.net?.trim()) continue;
    const c1 = parseCoordEndpoint(w.from);
    const c2 = parseCoordEndpoint(w.to);
    if (c1) coordWireCandidates.push({ x: c1.x, y: c1.y });
    if (c2) coordWireCandidates.push({ x: c2.x, y: c2.y });
  }
  if (coordWireCandidates.length > 0 && drawnWires.length > 0) {
    const reportedStubs = new Set<string>();
    for (const pt of coordWireCandidates) {
      const key = `${pt.x},${pt.y}`;
      if (reportedStubs.has(key)) continue;
      if (allPinPoints.some((p) => samePt(p, pt))) continue;
      if (existingCanvasFlags.some((f) => samePt(f, pt))) continue;
      if (usedFlagBoxes.some((fb) => fb.anchor != null && samePt(fb.anchor, pt))) continue;
      let touchCount = 0;
      let onInterior = false;
      for (const dw of drawnWires) {
        if (samePt(dw.a, pt) || samePt(dw.b, pt)) {
          touchCount++;
        } else if (pointOnSegment(pt, dw.a, dw.b, 0.5)) {
          onInterior = true;
        }
      }
      if (touchCount === 1 && !onInterior) {
        reportedStubs.add(key);
        styleWarnings.push(
          `悬空线尾告警: 无标签导线端点 (${pt.x},${pt.y}) 未连接任何引脚/旗标/端口，存在悬空残线，请截短至最近 T 节点或删改。`,
        );
      }
    }
  }

  // Process intentional No-Connect (NC) pins via official SCH_SourcePin.setNoConnect (v4.1.116+) or sch_PrimitivePin.modify fallback
  const markedNoConnect: string[] = [];
  if (noConnectPins.length > 0) {
    const srcId = await resolveSourcePageIdentity(bridge, pageCheck.pageName || input.target_page);
    const sourcePinGeomCache = new Map<string, Array<Record<string, unknown>>>();

    for (const refSpec of noConnectPins) {
      const pin = lookupPinInMap(pinMap, refSpec);
      if (!pin) {
        errors.push(`no_connect ${refSpec}: 未找到目标引脚`);
        continue;
      }

      let done = false;
      // 1. Prefer official SCH_SourcePin.setNoConnect (requires pinId from getGeometry or pinPrimitiveId)
      if (srcId) {
        try {
          let pinId = pin.pinPrimitiveId;
          if (!pinId || !pinId.includes('-')) {
            let geomPins = sourcePinGeomCache.get(pin.primitiveId);
            if (!geomPins) {
              const pg = (await bridge.callEda(
                'sch_SourcePin.getGeometry',
                [
                  {
                    projectId: srcId.projectId,
                    schematicName: srcId.schematicName,
                    pageName: srcId.pageName,
                    primitiveId: pin.primitiveId,
                  },
                ],
                6000,
              )) as Record<string, unknown> | undefined;
              geomPins = pg && pg.ok === true && Array.isArray(pg.value)
                ? (pg.value as Array<Record<string, unknown>>)
                : [];
              sourcePinGeomCache.set(pin.primitiveId, geomPins);
            }
            const hit =
              geomPins.find((gp) => str(gp.pinNumber).toUpperCase() === pin.pinNumber.toUpperCase()) ??
              geomPins.find((gp) => str(gp.pinName).toUpperCase() === pin.pinName.toUpperCase());
            if (hit && str(hit.pinId)) pinId = str(hit.pinId);
          }

          if (pinId) {
            const ncRes = (await bridge.callEda(
              'sch_SourcePin.setNoConnect',
              [
                {
                  projectId: srcId.projectId,
                  schematicName: srcId.schematicName,
                  pageName: srcId.pageName,
                  primitiveId: pin.primitiveId,
                  pinId,
                  noConnect: true,
                },
              ],
              6000,
            )) as Record<string, unknown> | undefined;
            if (ncRes && ncRes.ok === true) {
              done = true;
            }
          }
        } catch {
          // Fall through to canvas pin modify below
        }
      }

      // 2. Fallback: canvas API sch_PrimitivePin.modify(pinPrimitiveId, { noConnected: true })
      if (!done && pin.pinPrimitiveId) {
        try {
          await bridge.callEda('sch_PrimitivePin.modify', [pin.pinPrimitiveId, { noConnected: true }], 6000);
          done = true;
        } catch (err) {
          errors.push(
            `no_connect ${refSpec}: 标记非连接(NC)失败 (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      } else if (!done) {
        errors.push(`no_connect ${refSpec}: 无法解析引脚 ID 以设置非连接(NC)标记`);
      }

      if (done) {
        markedNoConnect.push(`${pin.designator}.${pin.pinNumber}`);
      }
    }
    if (markedNoConnect.length > 0) {
      await waitForSchematicDocsConsistent(bridge, 8000);
    }
  }

  const uniqueWireIds = Array.from(new Set(wireIds));
  if (wireIds.length > uniqueWireIds.length) {
    styleCorrections.push(
      `导线自动合并: 本次共写入 ${wireIds.length} 段导线，立创 EDA 已按物理连通性合并为 ${uniqueWireIds.length} 个复合导线图元（全部连接均已生效，请勿因 wires 计数较小而重复补画）。`,
    );
  }
  const uniqueFlagIds = Array.from(new Set(flagIds));
  const uniquePortIds = Array.from(new Set(portIds));
  const uniqueCorrections = Array.from(new Set(styleCorrections)).slice(0, 12);
  const uniqueWarnings = Array.from(new Set(styleWarnings)).slice(0, 8);
  const canvasOccupancy = computeCanvasOccupancy(obstacles, safeArea);

  // Live `Draft-Judge` micro-critic (~2ms CPU): runs immediately after wiring a micro-block so polarity,
  // wire-through-body, or flag/port collision defects are caught right away instead of after full-page drawing!
  let liveDraftJudge: Record<string, unknown> | undefined;
  const createdTotal = uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length;
  if (input.use_draft_judge !== false && obstacles.length >= 2 && createdTotal > 0) {
    try {
      const [postCompsRaw, postWiresRaw] = await Promise.all([
        fetchAllSchematicComponents(bridge).catch(() => pageCtx.rawComps),
        fetchAllSchematicWires(bridge).catch(() => []),
      ]);
      const compsArr = Array.isArray(postCompsRaw) ? (postCompsRaw as Array<Record<string, unknown>>) : pageCtx.rawComps;
      const wiresArr = Array.isArray(postWiresRaw) ? (postWiresRaw as Array<Record<string, unknown>>) : [];
      if (wiresArr.length > 0) {
        const livePage = buildLiveDraftJudgePageInput(obstacles, allPins, compsArr, wiresArr);
        const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
        const cachedGuide = getCachedDraftBlueprint(pageKey)?.blueprint.wiring_guide;
        const fb = await evaluateLiveDraftJudgeFeedback(livePage, {
          topK: 5,
          alertThreshold: 0.58,
          wiringGuide: cachedGuide,
        });
        if (fb) {
          liveDraftJudge = formatCompactLiveJudgePayload(fb);
          const hasObjectiveVisualIssue = uniqueWarnings.some((w) =>
            /^(?:视觉压字告警|空间拥挤告警|端口拥挤告警|悬空线尾告警|物理短路告警)/.test(w),
          );
          if (hasObjectiveVisualIssue && liveDraftJudge.status === 'clean') {
            liveDraftJudge.status = 'needs_attention';
            liveDraftJudge.note = '已检出客观视觉压字/拥挤/残线告警（见 style_warnings），请挪宽器件或调整端口方向后再继续。';
          }
        }
      }
    } catch {
      // Non-fatal: deterministic connect result proceeds unaffected
    }
  }

  clearNetlistCache();

  return {
    ok:
      errors.length === 0 ||
      uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length + markedNoConnect.length > 0,
    page: pageCheck.pageName || undefined,
    created: {
      wires: uniqueWireIds.length,
      ...(wireIds.length > uniqueWireIds.length ? { wire_segments_written: wireIds.length } : {}),
      flags: uniqueFlagIds.length,
      ports: uniquePortIds.length,
      ...(markedNoConnect.length > 0 ? { no_connects: markedNoConnect.length } : {}),
    },
    ...(uniqueWireIds.length > 0 ? { wire_ids: uniqueWireIds } : {}),
    ...(uniqueFlagIds.length > 0 ? { flag_ids: uniqueFlagIds } : {}),
    ...(createdFlags.length > 0 ? { created_flags: createdFlags } : {}),
    ...(uniquePortIds.length > 0 ? { port_ids: uniquePortIds } : {}),
    ...(markedNoConnect.length > 0 ? { no_connect_pins: markedNoConnect } : {}),
    ...(canvasOccupancy ? { canvas_occupancy: canvasOccupancy } : {}),
    ...(liveDraftJudge ? { draft_judge: liveDraftJudge } : {}),
    ...(uniqueCorrections.length > 0 ? { style_corrections: uniqueCorrections } : {}),
    ...(omittedWireLabels.length > 0 ? { omitted_wire_labels: omittedWireLabels.slice(0, 12) } : {}),
    ...(portBindingApplied.size > 0 || portBindingWarnings.length > 0
      ? {
          port_binding: {
            ...(portBindingApplied.size > 0
              ? { name_visible_devices: Array.from(portBindingApplied) }
              : {}),
            ...(portBindingWarnings.length > 0
              ? { warnings: Array.from(new Set(portBindingWarnings)).slice(0, 4) }
              : {}),
          },
        }
      : {}),
    ...(uniqueWarnings.length > 0 ? { style_warnings: uniqueWarnings } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ============================================================================
// 3. eda_sch_edit: Modify (supports pin align, netflag/netport recreate & wire net labels!), delete, or switch/create/rename/delete schematic pages
// ============================================================================

export function inferNetFlagIdentification(raw: Record<string, unknown>, net: string): string {
  const other =
    raw.otherProperty && typeof raw.otherProperty === 'object'
      ? (raw.otherProperty as Record<string, unknown>)
      : {};
  const desc = [
    str((raw.component as Record<string, unknown> | undefined)?.name),
    str((raw.symbol as Record<string, unknown> | undefined)?.name),
    str(other['Description']),
  ]
    .join(' ')
    .toLowerCase();
  if (desc.includes('analogground') || desc.includes('agnd')) return 'AnalogGround';
  if (desc.includes('protectground') || desc.includes('pgnd') || desc.includes('chassis')) {
    return 'ProtectGround';
  }
  if (desc.includes('ground') || desc.includes('gnd')) return 'Ground';
  if (desc.includes('power') || desc.includes('vcc')) return 'Power';
  const upper = net.trim().toUpperCase();
  if (/^AGND|GNDA/.test(upper)) return 'AnalogGround';
  if (/^PGND|GNDP|CHASSIS|PE$/.test(upper)) return 'ProtectGround';
  if (/GND|VSS|COM$/.test(upper)) return 'Ground';
  return 'Power';
}

export function inferNetPortDirection(raw: Record<string, unknown>): 'IN' | 'OUT' | 'BI' {
  const other =
    raw.otherProperty && typeof raw.otherProperty === 'object'
      ? (raw.otherProperty as Record<string, unknown>)
      : {};
  const desc = [
    str((raw.component as Record<string, unknown> | undefined)?.name),
    str((raw.symbol as Record<string, unknown> | undefined)?.name),
    str(other['Description']),
  ]
    .join(' ')
    .toUpperCase();
  if (/\bOUT\b|NETPORT[-_ ]?OUT/.test(desc)) return 'OUT';
  if (/\bIN\b|NETPORT[-_ ]?IN/.test(desc)) return 'IN';
  return 'BI';
}

/**
 * EasyEDA Pro's `sch_PrimitiveComponent.modify()` strictly rejects `netflag` and `netport`
 * primitives ("仅当器件类型为元件时允许使用该函数进行修改").
 * Safely move/rotate/rename a netflag or netport by creating the replacement first, then deleting the old primitive.
 */
export async function moveOrModifyNetFlagOrPort(
  bridge: EdaBridge,
  raw: Record<string, unknown>,
  patch: { x?: number; y?: number; rotation?: number; mirror?: boolean; net?: string },
  opts: { skipPortBindingEnsure?: boolean } = {},
): Promise<{
  ok: boolean;
  oldPrimitiveId: string;
  newPrimitiveId: string;
  x: number;
  y: number;
  rotation: number;
  net: string;
  error?: string;
  warning?: string;
}> {
  const oldPid = str(raw.primitiveId);
  const compType = str(raw.componentType).toLowerCase();
  const nx = roundHalf(typeof patch.x === 'number' ? patch.x : Number(raw.x ?? 0));
  const ny = roundHalf(typeof patch.y === 'number' ? patch.y : Number(raw.y ?? 0));
  const desiredRot = normalizeRotation90(
    typeof patch.rotation === 'number' ? patch.rotation : Number(raw.rotation ?? 0),
  );
  const mirror = typeof patch.mirror === 'boolean' ? patch.mirror : Boolean(raw.mirror);
  const net = (patch.net?.trim() || str(raw.net) || str(raw.name)).trim();
  if (!oldPid || !net) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: '缺少 primitiveId 或网络名，无法重建旗标/端口',
    };
  }

  // EasyEDA Pro createNetFlag / createNetPort take CLOCKWISE degrees (90 <-> 270 inverted vs stored CCW)
  const edaCreateRot = normalizeRotation90((360 - desiredRot) % 360);
  let createdRes: Record<string, unknown> | undefined;
  let bindingWarning: string | undefined;
  try {
    if (compType === 'netport') {
      const dir = inferNetPortDirection(raw);
      if (dir !== 'IN' && !opts.skipPortBindingEnsure) {
        // Recreating a port would otherwise fall back to EDA's name-hiding default device.
        const ensured = await ensureNameShowingNetPortBindings(bridge, [dir]);
        bindingWarning = ensured.warnings[0];
      }
      createdRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetPort',
        [dir, net, nx, ny, edaCreateRot, mirror],
        8000,
      )) as Record<string, unknown> | undefined;
    } else {
      const ident = inferNetFlagIdentification(raw, net);
      createdRes = (await bridge.callEda(
        'sch_PrimitiveComponent.createNetFlag',
        [ident, net, nx, ny, edaCreateRot, mirror],
        8000,
      )) as Record<string, unknown> | undefined;
    }
  } catch (err) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const newPid = str(createdRes?.primitiveId);
  if (!newPid) {
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: `${compType} 重建未返回 primitiveId`,
    };
  }

  try {
    await bridge.callEda('sch_PrimitiveComponent.delete', [[oldPid]], 8000);
  } catch (err) {
    // Roll back newly created duplicate if deleting old failed
    await bridge.callEda('sch_PrimitiveComponent.delete', [[newPid]], 6000).catch(() => {});
    return {
      ok: false,
      oldPrimitiveId: oldPid,
      newPrimitiveId: '',
      x: nx,
      y: ny,
      rotation: desiredRot,
      net,
      error: `删除旧 ${compType}(${oldPid}) 失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    ok: true,
    oldPrimitiveId: oldPid,
    newPrimitiveId: newPid,
    x: nx,
    y: ny,
    rotation: desiredRot,
    net,
    ...(bindingWarning ? { warning: bindingWarning } : {}),
  };
}

export interface EditSchematicInput {
  role?: string;
  action:
    | 'modify'
    | 'delete'
    | 'switch_page'
    | 'create_page'
    | 'rename_page'
    | 'delete_page'
    | 'update_page';
  target_page?: string;
  /** When action='modify' moves/rotates already-wired components, auto-delete orphaned old wires & flags/ports attached to their old pin positions (default: true). */
  cleanup_wires?: boolean;
  /** When action='delete' deletes components/flags/ports, also cascade-delete their exclusive wires/stubs & orphaned flags/ports (default: true). */
  cascade_exclusive?: boolean;
  updates?: Array<{
    designator?: string;
    primitive_id?: string;
    new_designator?: string;
    x?: number;
    y?: number;
    align?: PinAlignSpec;
    rotation?: number;
    mirror?: boolean;
    value?: string;
    net?: string;
    dnp?: boolean;
    add_into_pcb?: boolean;
  }>;
  wire_updates?: Array<{
    wire_id: string;
    net?: string;
    line?: number[] | number[][];
  }>;
  text_updates?: Array<{
    text_id: string;
    x?: number;
    y?: number;
    content?: string;
    rotation?: number;
    color?: string;
    font_size?: number;
    bold?: boolean;
  }>;
  designators?: string[];
  primitive_ids?: string[];
  wire_ids?: string[];
  text_ids?: string[];
  rect_ids?: string[];
  page_name?: string;
  new_page_name?: string;
  page_properties?: SchematicPagePropertiesInput;
  force?: boolean;
  /** Optional toggle for live post-edit `Draft-Judge` micro-critic when wires remain intact (default: true) */
  use_draft_judge?: boolean;
}

export async function editSchematicPrimitives(
  bridge: EdaBridge,
  input: EditSchematicInput,
) {
  if (input.action === 'switch_page') {
    const target = input.page_name || input.target_page;
    if (!target) return { ok: false, error: 'switch_page 必须提供 page_name 或 target_page' };
    return ensureTargetSchematicPage(bridge, target);
  }

  if (input.action === 'update_page') {
    const target = (input.target_page || input.page_name || '').trim() || undefined;
    const configured = await configureSchematicPageProperties(
      bridge,
      target,
      input.page_properties ?? {},
    );
    if (!configured.ok) {
      return {
        ok: false,
        action: 'update_page',
        ...(configured.page_uuid ? { page_uuid: configured.page_uuid } : {}),
        ...(configured.page_name ? { page_name: configured.page_name } : {}),
        error: configured.error ?? '修改图页属性失败',
      };
    }
    return {
      ok: true,
      action: 'update_page',
      ...(configured.page_uuid ? { page_uuid: configured.page_uuid } : {}),
      ...(configured.page_name ? { page_name: configured.page_name } : {}),
      applied_keys: configured.applied_keys,
      ...(configured.page_size ? { page_size: configured.page_size } : {}),
      ...(configured.width !== undefined ? { width: configured.width } : {}),
      ...(configured.height !== undefined ? { height: configured.height } : {}),
      ...(configured.show_title_block !== undefined
        ? { show_title_block: configured.show_title_block }
        : {}),
      ...(configured.show_border !== undefined ? { show_border: configured.show_border } : {}),
      ...(configured.canvas ? { canvas: configured.canvas } : {}),
      ...(configured.warning ? { warning: configured.warning } : {}),
    };
  }

  if (input.action === 'create_page') {
    if (input.page_name?.trim()) {
      const provisioned = await ensureOrCreateSchematicPage(
        bridge,
        input.page_name.trim(),
        input.page_properties,
      );
      if (!provisioned.ok) {
        return {
          ok: false,
          action: 'create_page',
          ...(provisioned.pageUuid ? { page_uuid: provisioned.pageUuid } : {}),
          error: provisioned.error ?? `创建并命名原理图页 "${input.page_name.trim()}" 失败`,
        };
      }
      return {
        ok: true,
        action: 'create_page',
        page_uuid: provisioned.pageUuid,
        page_name: provisioned.pageName,
        ...(provisioned.action ? { provisioned_action: provisioned.action } : {}),
        ...(provisioned.pageConfig ? { page_config: provisioned.pageConfig } : {}),
        ...(provisioned.renameWarning ? { warning: provisioned.renameWarning } : {}),
      };
    }

    const cur = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
      | Record<string, unknown>
      | undefined;
    let schematicUuid = str(cur?.parentSchematicUuid);
    if (!schematicUuid) {
      const all = (await bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000)) as
        | Array<Record<string, unknown>>
        | undefined;
      schematicUuid = str(all?.[0]?.uuid);
    }
    if (!schematicUuid) {
      return { ok: false, error: '未找到所属原理图（Schematic），无法新建原理图页' };
    }
    const newPageUuid = str(
      await bridge.callEda('dmt_Schematic.createSchematicPage', [schematicUuid], 10000),
    );
    if (!newPageUuid) {
      return { ok: false, error: 'dmt_Schematic.createSchematicPage 未返回新页 UUID' };
    }
    const settled = await waitForSchematicPageInTree(bridge, newPageUuid, 3500);
    await bridge.callEda('dmt_EditorControl.openDocument', [newPageUuid], 10000).catch(() => {});
    await bridge
      .callEda('dmt_EditorControl.waitForDocumentReady', [newPageUuid, 8000], 9000)
      .catch(() => {});
    const defaultProps: SchematicPagePropertiesInput = {
      ...DEFAULT_NEW_PAGE_PROPERTIES,
      ...(input.page_properties ?? {}),
    };
    let pageConfig:
      | {
          applied: boolean;
          page_size?: string;
          width?: number;
          height?: number;
          show_title_block?: boolean;
          warning?: string;
        }
      | undefined;
    try {
      const cfg = await configureSchematicPageProperties(bridge, newPageUuid, defaultProps, {
        skipPageSwitch: true,
      });
      pageConfig = cfg.ok
        ? {
            applied: true,
            ...(cfg.page_size ? { page_size: cfg.page_size } : {}),
            ...(cfg.width !== undefined ? { width: cfg.width } : {}),
            ...(cfg.height !== undefined ? { height: cfg.height } : {}),
            ...(cfg.show_title_block !== undefined ? { show_title_block: cfg.show_title_block } : {}),
            ...(cfg.warning ? { warning: cfg.warning } : {}),
          }
        : { applied: false, warning: cfg.error };
    } catch (err) {
      pageConfig = { applied: false, warning: err instanceof Error ? err.message : String(err) };
    }
    clearNetlistCache();
    return {
      ok: true,
      action: 'create_page',
      page_uuid: newPageUuid,
      ...(settled.name ? { page_name: settled.name } : {}),
      ...(pageConfig ? { page_config: pageConfig } : {}),
    };
  }

  if (input.action === 'rename_page') {
    const newName = (input.new_page_name || input.page_name || '').trim();
    if (!newName) return { ok: false, error: 'rename_page 必须提供 new_page_name（或 page_name）' };
    const allPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    const pages = Array.isArray(allPages) ? allPages : [];
    let targetInfo: Record<string, unknown> | undefined;
    const targetName = (input.target_page || '').trim();
    if (targetName) {
      targetInfo = pages.find(
        (p) =>
          str(p.uuid) === targetName ||
          str(p.name).toLowerCase() === targetName.toLowerCase(),
      );
      if (!targetInfo) {
        return { ok: false, error: `未找到原理图页 "${targetName}"` };
      }
    } else {
      targetInfo = (await bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 6000)) as
        | Record<string, unknown>
        | undefined;
    }
    const pageUuid = str(targetInfo?.uuid);
    if (!pageUuid) return { ok: false, error: '无法确定要改名的原理图页 UUID' };
    const oldName = str(targetInfo?.name);
    const renamed = await renameSchematicPageVerified(bridge, pageUuid, newName);
    if (!renamed.ok) {
      return {
        ok: false,
        action: 'rename_page',
        page_uuid: pageUuid,
        old_name: oldName || undefined,
        actual_name: renamed.actualName,
        error: renamed.error,
      };
    }
    clearNetlistCache();
    return {
      ok: true,
      action: 'rename_page',
      page_uuid: pageUuid,
      old_name: oldName || undefined,
      new_name: renamed.actualName || newName,
    };
  }

  if (input.action === 'delete_page') {
    const targetName = (input.page_name || input.target_page || '').trim();
    if (!targetName) return { ok: false, error: 'delete_page 必须提供 page_name 或 target_page' };
    const allPages = (await bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000)) as
      | Array<Record<string, unknown>>
      | undefined;
    const pages = Array.isArray(allPages) ? allPages : [];
    if (pages.length <= 1) {
      return { ok: false, error: '工程仅剩 1 张原理图页，禁止删除最后一张页（请用 rename_page 复用改名）' };
    }
    const targetInfo = pages.find(
      (p) =>
        str(p.uuid) === targetName ||
        str(p.name).toLowerCase() === targetName.toLowerCase(),
    );
    if (!targetInfo || !str(targetInfo.uuid)) {
      return { ok: false, error: `未找到原理图页 "${targetName}"` };
    }
    const pageUuid = str(targetInfo.uuid);
    if (input.force && input.role === 'audit') {
      return {
        ok: false,
        error: '权限限制：审计角色 (audit) 仅允许删除空白原理图页，禁止使用 force: true 强删非空页。',
      };
    }
    if (!input.force) {
      // Safety check: open target page and verify it has 0 parts and 0 wires before deleting
      await bridge.callEda('dmt_EditorControl.openDocument', [pageUuid], 8000).catch(() => {});
      const [cRes, wRes] = await Promise.allSettled([
        fetchAllSchematicComponents(bridge, { types: ['part'] }),
        fetchAllSchematicWires(bridge),
      ]);
      const partCount =
        cRes.status === 'fulfilled' && Array.isArray(cRes.value)
          ? (cRes.value as Array<Record<string, unknown>>).filter((c) => str(c.componentType) === 'part').length
          : 0;
      const wireCount = wRes.status === 'fulfilled' && Array.isArray(wRes.value) ? wRes.value.length : 0;
      if (partCount > 0 || wireCount > 0) {
        return {
          ok: false,
          error: `原理图页 "${str(targetInfo.name)}" 非空（含 ${partCount} 个器件、${wireCount} 条导线），已拦截误删；如确需删除请传 force: true`,
        };
      }
    }
    await bridge.callEda('dmt_Schematic.deleteSchematicPage', [pageUuid], 8000);
    await waitForProjectTreeReady(bridge, 8000);
    clearNetlistCache();
    return {
      ok: true,
      action: 'delete_page',
      deleted_page_uuid: pageUuid,
      deleted_page_name: str(targetInfo.name),
    };
  }

  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) return { ok: false, error: pageCheck.error };

  const rawComps = await fetchAllSchematicComponents(bridge);
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const pidByDes = new Map<string, string>();
  const compByPid = new Map<string, Record<string, unknown>>();
  for (const c of comps) {
    const other =
      c.otherProperty && typeof c.otherProperty === 'object'
        ? (c.otherProperty as Record<string, unknown>)
        : {};
    const des = (str(c.designator) || str(other['Designator'])).toUpperCase();
    const pid = str(c.primitiveId);
    if (pid) compByPid.set(pid, c);
    if (des && pid) pidByDes.set(des, pid);
  }

  if (input.action === 'modify') {
    const updates = Array.isArray(input.updates) ? input.updates : [];
    const wireUpdates = Array.isArray(input.wire_updates) ? input.wire_updates : [];
    const textUpdates = Array.isArray(input.text_updates) ? input.text_updates : [];
    const strayDeleteCount =
      (Array.isArray(input.primitive_ids) ? input.primitive_ids.length : 0) +
      (Array.isArray(input.wire_ids) ? input.wire_ids.length : 0);
    const strayDeleteMsg =
      strayDeleteCount > 0
        ? `参数误用: action='modify' 不会删除顶层 primitive_ids/wire_ids（共传入 ${strayDeleteCount} 项）；删除图元或导线请单独调用 action='delete'。`
        : null;
    if (updates.length === 0 && wireUpdates.length === 0 && textUpdates.length === 0) {
      if (strayDeleteMsg) {
        return { ok: false, error: strayDeleteMsg, errors: [strayDeleteMsg] };
      }
      return { ok: false, error: 'modify 必须提供 updates、wire_updates 或 text_updates 数组' };
    }
    const modified: Array<{
      ref: string;
      primitive_id: string;
      old_primitive_id?: string;
      x?: number;
      y?: number;
      rotation?: number;
      net?: string;
      pins?: string[];
    }> = [];
    const wireModified: Array<{ wire_id: string; net?: string }> = [];
    const textModified: Array<{ text_id: string; x?: number; y?: number; content?: string }> = [];
    const errors: string[] = [];
    if (strayDeleteMsg) {
      errors.push(strayDeleteMsg);
    }

    // Lazily inspect page text primitives when text_updates is provided OR when any updates[].primitive_id
    // is not a component/flag/port (so moving a note/title via updates=[{primitive_id, x, y}] works seamlessly!).
    const hasUnknownPidInUpdates = updates.some(
      (u) => Boolean(u.primitive_id?.trim()) && !compByPid.has(u.primitive_id!.trim()),
    );
    const textByPid = new Map<string, Record<string, unknown>>();
    if (textUpdates.length > 0 || hasUnknownPidInUpdates) {
      try {
        const rawTexts = (await bridge.callEda('sch_PrimitiveText.getAll', [], 6000)) as
          | Array<Record<string, unknown>>
          | undefined;
        if (Array.isArray(rawTexts)) {
          for (const t of rawTexts) {
            const tid = str(t.primitiveId);
            if (tid) textByPid.set(tid, t);
          }
        }
      } catch {
        // Non-fatal: individual text modify calls will still report errors if unreachable
      }
    }

    // Resolve which PART components will actually move/rotate/mirror BEFORE touching the canvas,
    // so we can automatically clean up orphaned wires & netflags left frozen at their old pin coordinates!
    // NOTE: Do NOT add netflag/netport/text to movedPidSet — moving them should NOT delete wires!
    const willMoveUpdate = (u: NonNullable<EditSchematicInput['updates']>[number]): boolean =>
      Boolean(u.align) ||
      typeof u.x === 'number' ||
      typeof u.y === 'number' ||
      typeof u.rotation === 'number' ||
      typeof u.mirror === 'boolean';

    const movedPidSet = new Set<string>();
    for (const u of updates) {
      if (!willMoveUpdate(u)) continue;
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      if (!pid) continue;
      const existing = compByPid.get(pid);
      if (!existing) continue;
      const compType = str(existing.componentType).toLowerCase();
      if (compType === 'netflag' || compType === 'netport') continue;
      movedPidSet.add(pid);
    }

    let cleanedStaleWires = 0;
    let cleanedStaleFlags = 0;
    let cleanedStalePorts = 0;
    const deletedWireIds: string[] = [];
    const deletedFlagIds: string[] = [];
    const deletedFlags: Array<{ primitiveId: string; net?: string; x?: number; y?: number }> = [];
    if (input.cleanup_wires !== false && movedPidSet.size > 0) {
      try {
        const rawWires = await fetchAllSchematicWires(bridge);
        const wireRecords = (Array.isArray(rawWires) ? rawWires : [])
          .map((w) => ({
            id: str(w.primitiveId || w.id),
            segs: extractRawWireSegments(w.line),
          }))
          .filter((w) => w.id && w.segs.length > 0);

        const rawFlagOrPortComps = comps.filter((c) => {
          const t = str(c.componentType).toLowerCase();
          return (t === 'netflag' || t === 'netport') && Boolean(str(c.primitiveId));
        });

        // Include BOTH origin (c.x, c.y) AND actual pin endpoints of each netflag/netport so NetPorts whose
        // symbol origin differs from their electrical tip are never missed!
        const flagOrPortComps = await Promise.all(
          rawFlagOrPortComps.map(async (c) => {
            const id = str(c.primitiveId);
            const kind = str(c.componentType).toLowerCase() === 'netport' ? ('netport' as const) : ('netflag' as const);
            const x = roundHalf(Number(c.x ?? 0));
            const y = roundHalf(Number(c.y ?? 0));
            const net = str(c.net) || undefined;
            const pts: Point2D[] = [{ x, y }];
            try {
              const fpPins = await fetchPinsForPrimitive(bridge, id, net || id);
              for (const p of fpPins) {
                if (!pts.some((q) => Math.abs(q.x - p.x) <= 0.5 && Math.abs(q.y - p.y) <= 0.5)) {
                  pts.push({ x: p.x, y: p.y });
                }
              }
            } catch {
              // Origin point alone is sufficient on mock/older bridges
            }
            return { id, kind, net, x, y, pts };
          }),
        );

        if (wireRecords.length > 0 || flagOrPortComps.length > 0) {
          const partComps = comps.filter(
            (c) => str(c.componentType).toLowerCase() === 'part' && Boolean(str(c.primitiveId)),
          );
          const movedOldPinPts: Point2D[] = [];
          const unmovedPinPts: Point2D[] = [];

          await Promise.all(
            partComps.map(async (c) => {
              const pid = str(c.primitiveId);
              const des = str(c.designator) || pid;
              const pins = await fetchPinsForPrimitive(bridge, pid, des);
              const targetArr = movedPidSet.has(pid) ? movedOldPinPts : unmovedPinPts;
              for (const p of pins) targetArr.push({ x: p.x, y: p.y });
            }),
          );

          const isNearAny = (pt: Point2D, list: Point2D[], tol = 1.0) =>
            list.some((q) => Math.abs(pt.x - q.x) <= tol && Math.abs(pt.y - q.y) <= tol);
          const anyPtNear = (pts: Point2D[], list: Point2D[], tol = 1.0) =>
            pts.some((pt) => isNearAny(pt, list, tol));
          const wireTouchesPt = (segs: Array<[Point2D, Point2D]>, pt: Point2D, tol = 1.0) =>
            segs.some(([a, b]) => pointOnSegment(pt, a, b, tol));
          const wireTouchesAny = (segs: Array<[Point2D, Point2D]>, pts: Point2D[], tol = 1.0) =>
            pts.some((pt) => wireTouchesPt(segs, pt, tol));

          const staleWireIds = new Set<string>();
          for (const w of wireRecords) {
            if (movedOldPinPts.some((pt) => wireTouchesPt(w.segs, pt))) {
              staleWireIds.add(w.id);
            }
          }

          // Propagate along wire bends / stub junctions that do NOT land on an unmoved component pin
          let changed = true;
          while (changed) {
            changed = false;
            const stalePts: Point2D[] = [];
            for (const w of wireRecords) {
              if (!staleWireIds.has(w.id)) continue;
              for (const [a, b] of w.segs) {
                if (!isNearAny(a, unmovedPinPts)) stalePts.push(a);
                if (!isNearAny(b, unmovedPinPts)) stalePts.push(b);
              }
            }
            if (stalePts.length === 0) break;
            for (const w of wireRecords) {
              if (staleWireIds.has(w.id)) continue;
              if (stalePts.some((pt) => wireTouchesPt(w.segs, pt))) {
                staleWireIds.add(w.id);
                changed = true;
              }
            }
          }

          const survivingWires = wireRecords.filter((w) => !staleWireIds.has(w.id));
          const staleWires = wireRecords.filter((w) => staleWireIds.has(w.id));
          const staleFlagIds: string[] = [];
          const staleFlagDetails: Array<{ primitiveId: string; net?: string; x?: number; y?: number }> = [];

          for (const fp of flagOrPortComps) {
            if (anyPtNear(fp.pts, unmovedPinPts)) continue;
            if (survivingWires.some((w) => wireTouchesAny(w.segs, fp.pts))) continue;
            const attachedToMoved =
              anyPtNear(fp.pts, movedOldPinPts) || staleWires.some((w) => wireTouchesAny(w.segs, fp.pts));
            // Also catch already-disconnected orphan ports/flags sitting immediately next to moved pins
            // (e.g. caller deleted stub wires right before calling modify to relocate the IC!)
            const orphanNearMoved =
              !attachedToMoved &&
              fp.pts.some((pt) =>
                movedOldPinPts.some((mp) => Math.hypot(pt.x - mp.x, pt.y - mp.y) <= 65),
              ) &&
              !fp.pts.some((pt) =>
                unmovedPinPts.some((up) => Math.hypot(pt.x - up.x, pt.y - up.y) <= 45),
              );
            if (attachedToMoved || orphanNearMoved) {
              staleFlagIds.push(fp.id);
              staleFlagDetails.push({
                primitiveId: fp.id,
                ...(fp.net ? { net: fp.net } : {}),
                x: fp.x,
                y: fp.y,
              });
              if (fp.kind === 'netport') cleanedStalePorts++;
            }
          }

          if (staleWireIds.size > 0) {
            const ids = Array.from(staleWireIds);
            await bridge.callEda('sch_PrimitiveWire.delete', [ids], 8000);
            cleanedStaleWires = ids.length;
            deletedWireIds.push(...ids);
          }
          if (staleFlagIds.length > 0) {
            await bridge.callEda('sch_PrimitiveComponent.delete', [staleFlagIds], 8000);
            cleanedStaleFlags = staleFlagIds.length;
            deletedFlagIds.push(...staleFlagIds);
            deletedFlags.push(...staleFlagDetails);
          }
        }
      } catch {
        // Non-fatal: continue with modify even if cleanup readback fails
      }
    }

    // Preload pin map if any update uses `align`
    const hasAlign = updates.some((u) => Boolean(u.align));
    const alignPinMap = new Map<string, PinLocation>();
    if (hasAlign) {
      const needed = new Set<string>();
      for (const u of updates) {
        if (u.align?.to) {
          const parsed = parsePinRef(u.align.to);
          if (parsed) needed.add(parsed.designator);
        }
      }
      await Promise.all(
        Array.from(needed).map(async (des) => {
          const pid = pidByDes.get(des);
          if (!pid) return;
          const pins = await fetchPinsForPrimitive(bridge, pid, des);
          registerPinsInMap(alignPinMap, pins);
        }),
      );
    }

    for (const u of updates) {
      const pid =
        u.primitive_id?.trim() ||
        (u.designator ? pidByDes.get(u.designator.trim().toUpperCase()) : undefined);
      if (!pid) {
        errors.push(`未找到目标器件 (${u.designator ?? u.primitive_id ?? '未指定'})`);
        continue;
      }
      const existing = compByPid.get(pid);
      if (!existing && textByPid.has(pid)) {
        const textPatch: Record<string, unknown> = {};
        if (typeof u.x === 'number') textPatch.x = roundHalf(u.x);
        if (typeof u.y === 'number') textPatch.y = roundHalf(u.y);
        if (typeof u.rotation === 'number') textPatch.rotation = normalizeRotation90(u.rotation);
        if (typeof u.value === 'string' && u.value.trim()) textPatch.content = u.value.trim();
        if (Object.keys(textPatch).length > 0) {
          try {
            await bridge.callEda('sch_PrimitiveText.modify', [pid, textPatch], 8000);
            textModified.push({
              text_id: pid,
              ...(typeof textPatch.x === 'number' ? { x: textPatch.x as number } : {}),
              ...(typeof textPatch.y === 'number' ? { y: textPatch.y as number } : {}),
              ...(typeof textPatch.content === 'string' ? { content: textPatch.content } : {}),
            });
          } catch (err) {
            errors.push(`text ${pid}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        continue;
      }
      const compType = str(existing?.componentType).toLowerCase();
      if (existing && (compType === 'netflag' || compType === 'netport')) {
        const mv = await moveOrModifyNetFlagOrPort(bridge, existing, {
          x: u.x,
          y: u.y,
          rotation: u.rotation,
          mirror: u.mirror,
          net: u.net,
        });
        if (!mv.ok) {
          errors.push(`${str(existing.net) || pid}: ${mv.error ?? '旗标/端口更新失败'}`);
        } else {
          modified.push({
            ref: `${compType}:${mv.net}`,
            primitive_id: mv.newPrimitiveId,
            old_primitive_id: mv.oldPrimitiveId,
            x: mv.x,
            y: mv.y,
            rotation: mv.rotation,
            net: mv.net,
          });
        }
        continue;
      }

      const curX = roundHalf(Number(existing?.x ?? 0));
      const curY = roundHalf(Number(existing?.y ?? 0));
      if (input.role === 'audit') {
        const forbiddenBomFields: string[] = [];
        if (u.new_designator?.trim()) forbiddenBomFields.push('new_designator');
        if (u.value?.trim()) forbiddenBomFields.push('value');
        if (typeof u.dnp === 'boolean') forbiddenBomFields.push('dnp');
        if (typeof u.add_into_pcb === 'boolean') forbiddenBomFields.push('add_into_pcb');
        if (forbiddenBomFields.length > 0) {
          errors.push(
            `权限限制：审计角色 (audit) 严禁修改 BOM 器件属性 (${forbiddenBomFields.join(', ')})，目标=${u.designator || pid}；全工程规范重编号请使用 eda_sch_tidy(operations=["reannotate"])。`,
          );
          continue;
        }
      }
      const baseProps: Record<string, unknown> = {};
      if (u.new_designator?.trim()) baseProps.designator = u.new_designator.trim();
      if (typeof u.x === 'number') baseProps.x = roundHalf(u.x);
      if (typeof u.y === 'number') baseProps.y = roundHalf(u.y);
      if (typeof u.rotation === 'number') baseProps.rotation = normalizeRotation90(u.rotation);
      if (typeof u.mirror === 'boolean') baseProps.mirror = u.mirror;
      if (typeof u.dnp === 'boolean') {
        const nextBom = !u.dnp;
        if (existing?.addIntoBom !== nextBom) baseProps.addIntoBom = nextBom;
      }
      if (typeof u.add_into_pcb === 'boolean' && existing?.addIntoPcb !== u.add_into_pcb) {
        baseProps.addIntoPcb = u.add_into_pcb;
      }

      try {
        if (Object.keys(baseProps).length > 0) {
          await bridge.callEda('sch_PrimitiveComponent.modify', [pid, baseProps], 8000);
        }
        if (u.value?.trim()) {
          await bridge.callEda(
            'sch_PrimitiveComponent.modify',
            [pid, { otherProperty: { Value: u.value.trim() } }],
            8000,
          );
        }

        const ref = u.new_designator?.trim() || u.designator?.trim() || str(existing?.designator) || pid;
        let finalX = typeof baseProps.x === 'number' ? (baseProps.x as number) : curX;
        let finalY = typeof baseProps.y === 'number' ? (baseProps.y as number) : curY;
        let finalPins: PinLocation[] | undefined;

        // Closed-loop pin alignment for `modify` updates
        if (u.align) {
          const targetPin = lookupPinInMap(alignPinMap, u.align.to);
          if (!targetPin) {
            errors.push(`${ref}: align.to "${u.align.to}" 未找到目标引脚`);
          } else {
            const vec = dirVectorFromRotation(targetPin.rotation);
            const gap = typeof u.align.gap === 'number' && Number.isFinite(u.align.gap) ? u.align.gap : 0;
            const ox = typeof u.align.offset_x === 'number' && Number.isFinite(u.align.offset_x) ? u.align.offset_x : 0;
            const oy = typeof u.align.offset_y === 'number' && Number.isFinite(u.align.offset_y) ? u.align.offset_y : 0;
            const desiredX = roundHalf(targetPin.x + vec.dx * gap + ox);
            const desiredY = roundHalf(targetPin.y + vec.dy * gap + oy);

            finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
            const myHit = findPlacedPin(finalPins, u.align.my_pin);
            if (!myHit) {
              errors.push(`${ref}: align.my_pin "${u.align.my_pin}" 未找到`);
            } else {
              const dx = roundHalf(desiredX - myHit.x);
              const dy = roundHalf(desiredY - myHit.y);
              if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
                finalX = roundHalf(finalX + dx);
                finalY = roundHalf(finalY + dy);
                await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { x: finalX, y: finalY }], 8000);
                finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
              }
            }
          }
        }

        const moved =
          Boolean(u.align) ||
          typeof u.x === 'number' ||
          typeof u.y === 'number' ||
          typeof u.rotation === 'number' ||
          typeof u.mirror === 'boolean';
        if (moved && !finalPins) {
          finalPins = await fetchPinsForPrimitive(bridge, pid, ref);
        }
        if (finalPins) {
          registerPinsInMap(alignPinMap, finalPins);
        }

        const finalRotation =
          typeof baseProps.rotation === 'number'
            ? (baseProps.rotation as number)
            : typeof existing?.rotation === 'number'
              ? normalizeRotation90(existing.rotation)
              : undefined;

        modified.push({
          ref,
          primitive_id: pid,
          ...(moved ? { x: finalX, y: finalY } : {}),
          ...(moved && finalRotation !== undefined ? { rotation: finalRotation } : {}),
          ...(finalPins ? { pins: finalPins.map(formatCompactPin) } : {}),
        });
      } catch (err) {
        errors.push(`${u.designator ?? pid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Process wire_updates (e.g., attaching/renaming a wire net label via sch_PrimitiveWire.modify)
    for (const wu of wireUpdates) {
      const wid = (wu.wire_id || '').trim();
      if (!wid) {
        errors.push('wire_updates 缺少 wire_id');
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (typeof wu.net === 'string') patch.net = wu.net.trim();
      if (wu.line !== undefined) patch.line = wu.line;
      if (Object.keys(patch).length === 0) continue;
      try {
        await bridge.callEda('sch_PrimitiveWire.modify', [wid, patch], 8000);
        wireModified.push({ wire_id: wid, ...(typeof patch.net === 'string' ? { net: patch.net } : {}) });
      } catch (err) {
        errors.push(`wire ${wid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Process explicit text_updates (moving/editing notes & region titles via sch_PrimitiveText.modify)
    for (const tu of textUpdates) {
      const tid = (tu.text_id || '').trim();
      if (!tid) {
        errors.push('text_updates 缺少 text_id');
        continue;
      }
      const patch: Record<string, unknown> = {};
      if (typeof tu.x === 'number') patch.x = roundHalf(tu.x);
      if (typeof tu.y === 'number') patch.y = roundHalf(tu.y);
      if (typeof tu.content === 'string') patch.content = tu.content;
      if (typeof tu.rotation === 'number') patch.rotation = normalizeRotation90(tu.rotation);
      if (typeof tu.color === 'string') patch.textColor = tu.color;
      if (typeof tu.font_size === 'number') patch.fontSize = tu.font_size;
      if (typeof tu.bold === 'boolean') patch.bold = tu.bold;
      if (Object.keys(patch).length === 0) continue;
      try {
        await bridge.callEda('sch_PrimitiveText.modify', [tid, patch], 8000);
        textModified.push({
          text_id: tid,
          ...(typeof patch.x === 'number' ? { x: patch.x as number } : {}),
          ...(typeof patch.y === 'number' ? { y: patch.y as number } : {}),
          ...(typeof patch.content === 'string' ? { content: patch.content } : {}),
        });
      } catch (err) {
        errors.push(`text ${tid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Post-modify layout collision & spacing check so moving parts closer triggers immediate warnings
    let layoutWarnings: string[] = [];
    const movedRefs = new Set(
      modified
        .filter((m) => typeof m.x === 'number' && !m.ref.startsWith('netflag:') && !m.ref.startsWith('netport:'))
        .map((m) => m.ref),
    );
    if (movedRefs.size > 0) {
      try {
        const [postCtx, postWiresRaw] = await Promise.all([
          collectPageGeometryContext(bridge),
          fetchAllSchematicWires(bridge).catch(() => []),
        ]);
        const postSafeArea = await computeSheetSafeAreaLive(bridge, postCtx.rawComps, pageCheck.pageInfo);
        layoutWarnings = analyzeLayoutCollisions(postCtx.obstacles, postSafeArea, [], movedRefs);
        if (Array.isArray(postWiresRaw) && postWiresRaw.length > 0) {
          const segs: Array<[Point2D, Point2D]> = [];
          for (const rw of postWiresRaw as Array<Record<string, unknown>>) {
            for (const s of extractRawWireSegments(rw.line)) segs.push(s);
          }
          for (const obs of postCtx.obstacles) {
            if (!movedRefs.has(obs.ref)) continue;
            const hit = segs.find(([wa, wb]) => segmentIntersectsRect(wa, wb, obs.bodyBBox));
            if (hit) {
              layoutWarnings.push(
                `移动后压住导线: ${obs.ref} 本体压住了现有导线 (${hit[0].x},${hit[0].y})->(${hit[1].x},${hit[1].y})，请挪开器件或重布该导线`,
              );
            }
          }
        }
      } catch {
        // Non-fatal
      }
    }

    // Live `Draft-Judge` micro-critic after wire/flag/text edits (skipped when stale wires were stripped by a part move,
    // since the caller will immediately re-connect those parts next!)
    let liveDraftJudge: Record<string, unknown> | undefined;
    const totalModified = modified.length + wireModified.length + textModified.length;
    if (
      input.use_draft_judge !== false &&
      cleanedStaleWires === 0 &&
      totalModified > 0 &&
      (wireModified.length > 0 || modified.length > 0)
    ) {
      try {
        const [postCtx, postWiresRaw] = await Promise.all([
          collectPageGeometryContext(bridge),
          fetchAllSchematicWires(bridge).catch(() => []),
        ]);
        const wiresArr = Array.isArray(postWiresRaw) ? (postWiresRaw as Array<Record<string, unknown>>) : [];
        if (postCtx.obstacles.length >= 2 && wiresArr.length > 0) {
          const livePage = buildLiveDraftJudgePageInput(
            postCtx.obstacles,
            postCtx.allPins,
            postCtx.rawComps,
            wiresArr,
          );
          const pageKey = resolveDraftPageCacheKey(pageCheck, input.target_page);
          const cachedGuide = getCachedDraftBlueprint(pageKey)?.blueprint.wiring_guide;
          const fb = await evaluateLiveDraftJudgeFeedback(livePage, {
            topK: 5,
            alertThreshold: 0.58,
            wiringGuide: cachedGuide,
          });
          if (fb) liveDraftJudge = formatCompactLiveJudgePayload(fb);
        }
      } catch {
        // Non-fatal
      }
    }

    clearNetlistCache();
    return {
      ok: errors.length === 0 || totalModified > 0,
      action: 'modify',
      modified_count: totalModified,
      modified,
      ...(wireModified.length > 0 ? { wire_modified: wireModified } : {}),
      ...(textModified.length > 0 ? { text_modified: textModified } : {}),
      ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
      ...(liveDraftJudge ? { draft_judge: liveDraftJudge } : {}),
      ...(cleanedStaleWires > 0 || cleanedStaleFlags > 0
        ? {
            cleaned_stale_wires: cleanedStaleWires,
            cleaned_stale_flags: cleanedStaleFlags,
            ...(cleanedStalePorts > 0 ? { cleaned_stale_ports: cleanedStalePorts } : {}),
            ...(deletedWireIds.length > 0 ? { deleted_wire_ids: deletedWireIds } : {}),
            ...(deletedFlagIds.length > 0 ? { deleted_flag_ids: deletedFlagIds } : {}),
            ...(deletedFlags.length > 0 ? { deleted_flags: deletedFlags } : {}),
            notice: `移动/旋转器件时已自动清理遗留的 ${cleanedStaleWires} 条旧导线与 ${cleanedStaleFlags} 个旧旗标/端口（含 ${cleanedStalePorts} 个旧 NetPort，防悬空残线与重复端口），请对已移动器件重新调用 eda_sch_connect 连线。`,
          }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  if (input.action === 'delete') {
    if (input.role === 'audit') {
      if ((input.designators ?? []).length > 0) {
        return {
          ok: false,
          error: `权限限制：审计角色 (audit) 可删改导线/旗标/端口/注释/外框以重布版面，但严禁删除 BOM 器件（designators=${(input.designators ?? []).join(',')}）。`,
        };
      }
      const blockedPartPids: string[] = [];
      for (const rawPid of input.primitive_ids ?? []) {
        const pid = rawPid.trim();
        if (!pid) continue;
        const c = compByPid.get(pid);
        const ct = str(c?.componentType).toLowerCase();
        if (ct !== 'netflag' && ct !== 'netport') {
          blockedPartPids.push(c ? `${str(c.designator) || pid}(${ct || 'part'})` : pid);
        }
      }
      if (blockedPartPids.length > 0) {
        return {
          ok: false,
          error: `权限限制：审计角色 (audit) 禁止删除真实 BOM 器件（${blockedPartPids.join(', ')}），仅允许删除导线、文本、外框及 netflag/netport 旗标端口以重布走线。`,
        };
      }
    }

    const compIds = new Set<string>(
      (input.primitive_ids ?? []).map((id) => id.trim()).filter(Boolean),
    );
    for (const des of input.designators ?? []) {
      const pid = pidByDes.get(des.trim().toUpperCase());
      if (pid) compIds.add(pid);
    }
    const wireIds = Array.from(new Set((input.wire_ids ?? []).map((id) => id.trim()).filter(Boolean)));
    const textIds = Array.from(new Set((input.text_ids ?? []).map((id) => id.trim()).filter(Boolean)));
    const rectIds = Array.from(new Set((input.rect_ids ?? []).map((id) => id.trim()).filter(Boolean)));

    const deleted = { components: 0, wires: 0, texts: 0, rects: 0 };
    const errors: string[] = [];

    // When cascade_exclusive !== false (default), deleting netflag/netport OR part primitives also auto-cleans
    // dedicated dead-end stub wires, trims EasyEDA-merged collinear tails back to the nearest surviving pin/T-junction,
    // and removes orphaned exclusive flags/ports attached solely to deleted parts!
    const deletedDeadTips: Point2D[] = [];
    const deletedPartPids: string[] = [];
    if (input.cascade_exclusive !== false) {
      for (const cid of compIds) {
        const c = compByPid.get(cid);
        if (!c) continue;
        const ct = str(c.componentType).toLowerCase();
        if (ct === 'netflag' || ct === 'netport') {
          const fx = Number(c.x);
          const fy = Number(c.y);
          if (Number.isFinite(fx) && Number.isFinite(fy)) {
            deletedDeadTips.push({ x: roundHalf(fx), y: roundHalf(fy) });
          }
          try {
            const fpPins = await fetchPinsForPrimitive(bridge, cid, str(c.net) || cid);
            for (const p of fpPins) deletedDeadTips.push({ x: p.x, y: p.y });
          } catch {
            // Origin point is enough on older/mock bridges
          }
        } else if (ct === 'part') {
          deletedPartPids.push(cid);
        }
      }
      if (deletedPartPids.length > 0) {
        await Promise.all(
          deletedPartPids.map(async (cid) => {
            try {
              const pins = await fetchPinsForPrimitive(bridge, cid, str(compByPid.get(cid)?.designator) || cid);
              for (const p of pins) deletedDeadTips.push({ x: p.x, y: p.y });
            } catch {
              // Non-fatal
            }
          }),
        );
      }
    }
    let cleanedFlagStubWires = 0;
    let trimmedFlagStubPolylines = 0;
    let cleanedOrphanFlagsForParts = 0;
    const prunedPolylineUpdates: Array<{ id: string; line: number[][]; net: string }> = [];
    if (deletedDeadTips.length > 0) {
      try {
        const rawWires = await fetchAllSchematicWires(bridge);
        const explicitDelWires = new Set(wireIds);
        const allWireRecords = rawWires
          .map((w) => ({
            id: str(w.primitiveId),
            net: str(w.net),
            segs: extractRawWireSegments(w.line),
          }))
          .filter((w) => w.id && w.segs.length > 0 && !explicitDelWires.has(w.id));

        const touchesDeletedTip = (segs: Array<[Point2D, Point2D]>): boolean =>
          deletedDeadTips.some((fp) => segs.some(([a, b]) => pointOnSegment(fp, a, b, 0.8)));

        const candidateStubWires = allWireRecords.filter((w) => touchesDeletedTip(w.segs));
        if (candidateStubWires.length > 0) {
          // Gather surviving anchors (surviving flags/ports + pins of surviving parts)
          const survivingAnchors: Point2D[] = [];
          const survivingPartPids: string[] = [];
          const survivingFlagOrPorts: Array<{ id: string; pts: Point2D[] }> = [];
          for (const c of comps) {
            const cid = str(c.primitiveId);
            if (!cid || compIds.has(cid)) continue;
            const ct = str(c.componentType).toLowerCase();
            if (ct === 'netflag' || ct === 'netport') {
              const x = Number(c.x);
              const y = Number(c.y);
              const pts: Point2D[] = [];
              if (Number.isFinite(x) && Number.isFinite(y)) {
                const pt = { x: roundHalf(x), y: roundHalf(y) };
                pts.push(pt);
                survivingAnchors.push(pt);
              }
              survivingFlagOrPorts.push({ id: cid, pts });
            } else if (ct !== 'sheet' && ct !== 'drawing') {
              survivingPartPids.push(cid);
            }
          }
          // Only fetch pins of surviving parts whose rough bbox is near candidate stub wires
          let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
          for (const w of candidateStubWires) {
            for (const [a, b] of w.segs) {
              minX = Math.min(minX, a.x, b.x);
              minY = Math.min(minY, a.y, b.y);
              maxX = Math.max(maxX, a.x, b.x);
              maxY = Math.max(maxY, a.y, b.y);
            }
          }
          const nearPartPids = survivingPartPids.filter((cid) => {
            const c = compByPid.get(cid);
            const cx = Number(c?.x ?? 0);
            const cy = Number(c?.y ?? 0);
            return cx >= minX - 240 && cx <= maxX + 240 && cy >= minY - 240 && cy <= maxY + 240;
          });
          const survivingPartPinPts: Point2D[] = [];
          await Promise.all(
            nearPartPids.map(async (cid) => {
              const pins = await fetchPinsForPrimitive(bridge, cid, str(compByPid.get(cid)?.designator));
              for (const p of pins) {
                survivingAnchors.push({ x: p.x, y: p.y });
                survivingPartPinPts.push({ x: p.x, y: p.y });
              }
            }),
          );

          const otherWires = allWireRecords.filter((w) => !touchesDeletedTip(w.segs));
          const otherWireEndpoints: Point2D[] = [];
          for (const ow of otherWires) {
            for (const [oa, ob] of ow.segs) {
              otherWireEndpoints.push(oa, ob);
            }
          }

          // When deleting a part, propagate exclusive stub wires touching ONLY the deleted part + its exclusive flag/port
          const cascadeWireIds = new Set<string>();
          for (const cand of candidateStubWires) {
            // Count distinct surviving anchors touching this wire
            const hitAnchorKeys = new Set<string>();
            for (const ap of survivingAnchors) {
              if (cand.segs.some(([a, b]) => pointOnSegment(ap, a, b, 0.8))) {
                hitAnchorKeys.add(`${roundHalf(ap.x)},${roundHalf(ap.y)}`);
              }
            }
            // Count distinct non-candidate wires touched by this wire
            let touchedOtherWireCount = 0;
            for (const ow of otherWires) {
              const touches = cand.segs.some(([a, b]) =>
                ow.segs.some(([c, d]) => segmentsFormUnintendedJunction(a, b, c, d, 0.8)),
              );
              if (touches) touchedOtherWireCount++;
            }

            // Case A: purely a dead-end stub (<=1 surviving anchor/other wire) -> delete whole wire!
            if (touchedOtherWireCount + hitAnchorKeys.size <= 1) {
              wireIds.push(cand.id);
              cascadeWireIds.add(cand.id);
              cleanedFlagStubWires++;
              continue;
            }

            // Case B: shared or EasyEDA-merged rail (even 1 merged collinear segment!) touching >=2 surviving anchors
            // or 1 surviving anchor + 1 other wire -> split at interior anchors & prune ONLY dead leaf tails!
            const { kept, prunedCount } = pruneDeadStubSegmentsFromPolyline(
              cand.segs,
              deletedDeadTips,
              [...survivingAnchors, ...otherWireEndpoints],
              0.8,
            );
            if (prunedCount > 0) {
              if (kept.length === 0) {
                wireIds.push(cand.id);
                cascadeWireIds.add(cand.id);
                cleanedFlagStubWires++;
              } else {
                prunedPolylineUpdates.push({
                  id: cand.id,
                  line: kept.map(([a, b]) => [a.x, a.y, b.x, b.y]),
                  net: cand.net,
                });
              }
            }
          }

          // When deleting parts, also cascade-remove any flag/port that was EXCLUSIVELY attached to the deleted parts
          if (deletedPartPids.length > 0 && survivingFlagOrPorts.length > 0) {
            const delWireIdSet = new Set(wireIds);
            const remainingWireSegs: Array<[Point2D, Point2D]> = [];
            for (const w of allWireRecords) {
              if (delWireIdSet.has(w.id)) continue;
              const pruned = prunedPolylineUpdates.find((u) => u.id === w.id);
              if (pruned) {
                for (const seg of extractRawWireSegments(pruned.line)) remainingWireSegs.push(seg);
              } else {
                for (const seg of w.segs) remainingWireSegs.push(seg);
              }
            }
            const deletedWireSegs: Array<[Point2D, Point2D]> = [];
            for (const w of candidateStubWires) {
              if (cascadeWireIds.has(w.id)) {
                for (const seg of w.segs) deletedWireSegs.push(seg);
              }
            }
            for (const fp of survivingFlagOrPorts) {
              if (compIds.has(fp.id)) continue;
              const hitsSurvivingPin = fp.pts.some((pt) =>
                survivingPartPinPts.some((sp) => Math.abs(sp.x - pt.x) <= 1.0 && Math.abs(sp.y - pt.y) <= 1.0),
              );
              if (hitsSurvivingPin) continue;
              const hitsRemainingWire = fp.pts.some((pt) =>
                remainingWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0)),
              );
              if (hitsRemainingWire) continue;
              const wasAttachedToDeleted =
                fp.pts.some((pt) =>
                  deletedDeadTips.some((dt) => Math.abs(dt.x - pt.x) <= 1.0 && Math.abs(dt.y - pt.y) <= 1.0),
                ) ||
                fp.pts.some((pt) => deletedWireSegs.some(([a, b]) => pointOnSegment(pt, a, b, 1.0)));
              if (wasAttachedToDeleted) {
                compIds.add(fp.id);
                cleanedOrphanFlagsForParts++;
              }
            }
          }
        }
      } catch {
        // Non-fatal: continue deleting explicitly requested primitives
      }
    }

    if (prunedPolylineUpdates.length > 0) {
      for (const upd of prunedPolylineUpdates) {
        try {
          await bridge.callEda('sch_PrimitiveWire.modify', [upd.id, { line: upd.line }], 8000);
          trimmedFlagStubPolylines++;
        } catch {
          try {
            await bridge.callEda('sch_PrimitiveWire.delete', [[upd.id]], 8000);
            await bridge.callEda('sch_PrimitiveWire.create', upd.net ? [upd.line, upd.net] : [upd.line], 8000);
            trimmedFlagStubPolylines++;
          } catch {
            // Non-fatal
          }
        }
      }
    }

    if (wireIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveWire.delete', [wireIds], 8000);
        deleted.wires = wireIds.length;
      } catch (err) {
        errors.push(`wires: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (compIds.size > 0) {
      try {
        await bridge.callEda('sch_PrimitiveComponent.delete', [Array.from(compIds)], 8000);
        deleted.components = compIds.size;
      } catch (err) {
        errors.push(`components: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (textIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveText.delete', [textIds], 8000);
        deleted.texts = textIds.length;
      } catch (err) {
        errors.push(`texts: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (rectIds.length > 0) {
      try {
        await bridge.callEda('sch_PrimitiveRectangle.delete', [rectIds], 8000);
        deleted.rects = rectIds.length;
      } catch (err) {
        errors.push(`rects: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    clearNetlistCache();
    return {
      ok: errors.length === 0,
      action: 'delete',
      deleted,
      ...(cleanedFlagStubWires > 0 || trimmedFlagStubPolylines > 0 || cleanedOrphanFlagsForParts > 0
        ? {
            ...(cleanedFlagStubWires > 0 ? { cleaned_flag_stub_wires: cleanedFlagStubWires } : {}),
            ...(trimmedFlagStubPolylines > 0 ? { trimmed_flag_stub_polylines: trimmedFlagStubPolylines } : {}),
            ...(cleanedOrphanFlagsForParts > 0 ? { cleaned_orphan_flags: cleanedOrphanFlagsForParts } : {}),
            notice: `删除图元时已自动级联清理 ${cleanedFlagStubWires} 条独占引线、回剪 ${trimmedFlagStubPolylines} 处合并残桩${cleanedOrphanFlagsForParts > 0 ? `并清理 ${cleanedOrphanFlagsForParts} 个孤立旗标/端口` : ''}，避免残留悬空线尾。`,
          }
        : {}),
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  return { ok: false, error: `未知 action: ${input.action}` };
}
