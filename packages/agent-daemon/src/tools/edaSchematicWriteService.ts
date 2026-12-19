import type { EdaBridge } from '../bridge/edaBridge.js';
import {
  analyzeLayoutCollisions,
  bboxesOverlap,
  checkHardPlacementCollisions,
  computeCanvasOccupancy,
  computeSheetSafeAreaLive,
  dirVectorFromRotation,
  expandBBox,
  formatCompactSymbolSummary,
  getSymbolGeometry,
  mergeBBoxes,
  normalizeRotation90,
  pointOnSegment,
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
  ensureOrCreateSchematicPage,
  ensureTargetSchematicPage,
  renameSchematicPageVerified,
  resolveSourcePageIdentity,
  waitForProjectTreeReady,
  waitForSchematicDocsConsistent,
  waitForSchematicPageInTree,
} from './edaInspectService.js';
import {
  planOrthogonalSlotsFromDraft,
  runDraftAdvisor,
  type DraftComponentInput,
  type DraftLayoutPrior,
  type DraftNetInput,
} from './schNeuralAdvisor.js';
export { ensureTargetSchematicPage };

const LCSC_SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';
const LCSC_ID_RE = /^C\d{3,}$/i;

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

function extractSymbolUuid(item: Record<string, unknown>): string {
  const sym = item.symbol && typeof item.symbol === 'object' ? (item.symbol as Record<string, unknown>) : null;
  const assoc =
    item.association && typeof item.association === 'object'
      ? (item.association as Record<string, unknown>)
      : null;
  const assocSym =
    assoc?.symbol && typeof assoc.symbol === 'object' ? (assoc.symbol as Record<string, unknown>) : null;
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

  for (const cand of [
    item.symbolUuid,
    sym?.uuid,
    assoc?.symbolUuid,
    assocSym?.uuid,
    other?.['Symbol'],
    propOther?.['Symbol'],
  ]) {
    if (typeof cand === 'string' && cand.trim()) {
      return cand.trim();
    }
  }
  return '';
}

export interface PinLocation {
  designator: string;
  primitiveId: string;
  pinPrimitiveId?: string;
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

function registerPinsInMap(pinMap: Map<string, PinLocation>, pins: PinLocation[]): void {
  for (const pin of pins) {
    const des = pin.designator.toUpperCase();
    if (pin.pinNumber) {
      pinMap.set(`${des}.${pin.pinNumber}`, pin);
      pinMap.set(`${des}.${pin.pinNumber.toUpperCase()}`, pin);
    }
    if (pin.pinName && !pinMap.has(`${des}.${pin.pinName.toUpperCase()}`)) {
      pinMap.set(`${des}.${pin.pinName.toUpperCase()}`, pin);
    }
  }
}

function lookupPinInMap(pinMap: Map<string, PinLocation>, spec: string): PinLocation | null {
  const parsed = parsePinRef(spec);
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

interface ResolvedDeviceInfo {
  uuid: string;
  libraryUuid: string;
  symbolUuid?: string;
  name?: string;
  geometry?: SymbolGeometry;
}

const LCSC_BATCH_CHUNK_SIZE = 15;

async function fetchDevicesByLcscIdsChunked(
  bridge: EdaBridge,
  lcscIds: string[],
  timeoutMs: number,
): Promise<Array<Record<string, unknown>>> {
  if (lcscIds.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < lcscIds.length; i += LCSC_BATCH_CHUNK_SIZE) {
    const chunk = lcscIds.slice(i, i + LCSC_BATCH_CHUNK_SIZE);
    try {
      const found = (await bridge.callEda('lib_Device.getByLcscIds', [chunk], timeoutMs)) as
        | Array<Record<string, unknown>>
        | undefined;
      if (Array.isArray(found)) {
        out.push(...found);
      }
    } catch {
      // Per-chunk failure is non-fatal; callers handle unresolved items individually
    }
  }
  return out;
}

async function resolveDevicesAndGeometries(
  bridge: EdaBridge,
  specs: Array<{ lcsc?: string; eda_device_uuid?: string; library_uuid?: string; sub_part?: string }>,
): Promise<{
  byLcsc: Map<string, ResolvedDeviceInfo>;
  byDeviceUuid: Map<string, ResolvedDeviceInfo>;
}> {
  const byLcsc = new Map<string, ResolvedDeviceInfo>();
  const byDeviceUuid = new Map<string, ResolvedDeviceInfo>();

  const lcscIds = Array.from(
    new Set(
      specs
        .map((s) => (s.lcsc ? normalizeLcscId(s.lcsc) : ''))
        .filter((c) => LCSC_ID_RE.test(c)),
    ),
  );

  if (lcscIds.length > 0) {
    const found = await fetchDevicesByLcscIdsChunked(bridge, lcscIds, 10000);
    for (const item of found) {
      const code = extractDeviceLcsc(item);
      const uuid = str(item.uuid);
      const libraryUuid = str(item.libraryUuid) || LCSC_SYSTEM_LIBRARY_UUID;
      const symbolUuid = extractSymbolUuid(item) || undefined;
      if (code && uuid) {
        const info: ResolvedDeviceInfo = { uuid, libraryUuid, symbolUuid, name: str(item.name) };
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
  await Promise.all(
    directDevLookups.map(async (d) => {
      try {
        const item = (await bridge.callEda('lib_Device.get', [d.uuid, d.libraryUuid], 6000)) as
          | Record<string, unknown>
          | undefined;
        const symbolUuid = item ? extractSymbolUuid(item) || undefined : undefined;
        byDeviceUuid.set(d.uuid, {
          uuid: d.uuid,
          libraryUuid: d.libraryUuid,
          symbolUuid,
          name: item ? str(item.name) : undefined,
        });
      } catch {
        byDeviceUuid.set(d.uuid, { uuid: d.uuid, libraryUuid: d.libraryUuid });
      }
    }),
  );

  // Fetch symbol geometries in parallel (cached in edaGeometry)
  const uniqueInfos = new Set<ResolvedDeviceInfo>([...byLcsc.values(), ...byDeviceUuid.values()]);
  await Promise.all(
    Array.from(uniqueInfos).map(async (info) => {
      if (!info.symbolUuid) return;
      info.geometry = await getSymbolGeometry(bridge, info.symbolUuid, info.libraryUuid);
    }),
  );

  return { byLcsc, byDeviceUuid };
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
  allPins: PinLocation[];
}> {
  const rawComps =
    rawCompsInput ??
    (((await bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000)) as
      | Array<Record<string, unknown>>
      | undefined) ??
      []);
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const partComps = comps.filter((c) => str(c.componentType) === 'part');

  const pinMap = new Map<string, PinLocation>();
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
          const symUuid = extractSymbolUuid(item);
          const libUuid = str(item.libraryUuid) || LCSC_SYSTEM_LIBRARY_UUID;
          if (code && symUuid) {
            const g = await getSymbolGeometry(bridge, symUuid, libUuid);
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
      registerPinsInMap(pinMap, pins);
      for (const p of pins) allPins.push(p);

      const lcsc = extractDeviceLcsc(c);
      const geom = lcsc ? geomByLcsc.get(lcsc) : undefined;
      let bodyBBox: BBox;
      let fullBBox: BBox;
      if (geom) {
        bodyBBox = transformLocalBBox(geom.bodyBBox, cx, cy, rot, mirror);
        fullBBox = transformLocalBBox(geom.fullBBox, cx, cy, rot, mirror);
      } else {
        const inferred = inferBBoxesFromPins(cx, cy, pins);
        bodyBBox = inferred.bodyBBox;
        fullBBox = inferred.fullBBox;
      }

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
      });
    }),
  );

  return { rawComps: comps, obstacles, pinMap, allPins };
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
    margin?: number;
    title?: string;
    /** Optional concise 1-line module description rendered neatly under the title bar */
    description?: string;
    color?: string;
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
): SuggestedStartHint {
  if (occupancy) {
    if (occupancy.suggest_new_page) {
      return {
        suggest_new_page: true,
        note: '当前页净空已较满，建议直接调用 eda_sch_edit(action="create_page") 新建原理图页后再起步。',
      };
    }
    const pick =
      occupancy.next_right_origin ??
      occupancy.next_above_origin ??
      occupancy.next_below_origin;
    if (pick) {
      return {
        x: snapGrid(pick[0], 10),
        y: snapGrid(pick[1], 10),
        note: '页内已有器件，请直接从此净空起点开启当前 1 个微子块（2~5 颗）并连线，勿提前脑算后续子块坐标。',
      };
    }
  }
  const area =
    safeArea.recommended_main_area ??
    safeArea.drawable_bbox ?? { minX: 40, minY: 215, maxX: 1130, maxY: 785 };
  const x = snapGrid(Math.min(area.maxX - 160, area.minX + 120), 10);
  const y = snapGrid(area.minY + (area.maxY - area.minY) * 0.58, 10);
  return {
    x,
    y,
    note: '空白页推荐第 1 个微子块主干器件起步坐标：直接落笔当前 2~5 颗并连线，严禁在第一笔前心算全模块所有子块坐标。',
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

  const minUp = Math.min(70, Math.max(30, snapGrid(maxClusterAbove + 20 - pinY, 10)));
  const minDown = -Math.min(70, Math.max(30, snapGrid(pinY - (minClusterBelow - 20), 10)));

  let raw: number[];
  if (kind === 'VCC') {
    raw = [minUp, minUp + 20, 30, 50, 70, minDown, -30];
  } else if (isTopBoundaryPin) {
    // Top-edge GND pin with open space above & dense signal/power rails directly below:
    // escape cleanly UPWARD (+20/+30) with zero crossings!
    raw = [20, 30, 40, minUp, minDown, -30];
  } else if (isBottomBoundaryPin) {
    raw = [-20, -30, -40, minDown, minUp, 30];
  } else {
    raw = [minDown, minDown - 20, -30, -50, -70, minUp, 30];
  }

  const bendCandidates: number[] = [];
  for (const d of raw) {
    if (Math.abs(d) < 20 || Math.abs(d) > 80) continue;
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
  const { byLcsc, byDeviceUuid } = await resolveDevicesAndGeometries(bridge, comps);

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
    const safeArea = await computeSheetSafeAreaLive(
      bridge,
      previewCtx.rawComps,
      pageCheck.pageInfo,
    );
    const occupancy = computeCanvasOccupancy(previewCtx.obstacles, safeArea);
    const suggestedStart = computeSuggestedPreviewStart(safeArea, occupancy);
    const errors: string[] = [];
    const previews: Array<{
      ref: string;
      lcsc?: string;
      eda_device_uuid?: string;
      geometry?: CompactSymbolGeometrySummary;
    }> = [];
    const draftInputs: DraftComponentInput[] = [];
    const previewGeomMap = new Map<string, SymbolGeometry>();

    for (const spec of comps) {
      const ref = str(spec.ref);
      const lcsc = spec.lcsc ? normalizeLcscId(spec.lcsc) : undefined;
      const dev = lookupDevice(spec);
      if (!dev) {
        errors.push(`${ref || '(未命名)'}: 无法解析器件（lcsc=${lcsc ?? '无'}）`);
        continue;
      }
      let geom = dev.geometry;
      if (spec.sub_part && dev.symbolUuid) {
        geom = (await getSymbolGeometry(bridge, dev.symbolUuid, dev.libraryUuid, spec.sub_part)) ?? geom;
      }
      const resolvedRef = ref || dev.name || dev.uuid;
      previews.push({
        ref: resolvedRef,
        ...(lcsc ? { lcsc } : {}),
        eda_device_uuid: dev.uuid,
        ...(geom ? { geometry: formatCompactSymbolSummary(geom) } : {}),
      });
      if (geom) previewGeomMap.set(resolvedRef, geom);
      draftInputs.push({
        ref: resolvedRef,
        value: spec.value ?? dev.name,
        libId: dev.name,
        geometry: geom,
      });
    }

    // Optional `Draft` (SchLayoutGPS v3) layout prior — strictly advisory, silently skipped if ORT unavailable
    let draftPriorPayload:
      | (DraftLayoutPrior & {
          suggested_slots: Array<{ ref: string; x: number; y: number; rotation: 0 | 90 | 180 | 270; block_id: number }>;
        })
      | undefined;
    const wantDraftPreview =
      input.use_draft_prior === true
        ? draftInputs.length >= 1
        : input.use_draft_prior !== false && draftInputs.length >= 2;
    if (wantDraftPreview) {
      try {
        const prior = await runDraftAdvisor(draftInputs, input.draft_nets);
        if (prior) {
          const suggestedSlots = planOrthogonalSlotsFromDraft(
            prior,
            safeArea,
            previewCtx.obstacles,
            suggestedStart,
            previewGeomMap,
          );
          draftPriorPayload = { ...prior, suggested_slots: suggestedSlots };
        }
      } catch {
        // Graceful degradation: deterministic preview proceeds unaffected
      }
    }

    return {
      ok: errors.length === 0 || previews.length > 0,
      preview_only: true,
      page: pageCheck.pageName || undefined,
      canvas: safeArea,
      suggested_start: suggestedStart,
      ...(occupancy ? { canvas_occupancy: occupancy } : {}),
      symbols: previews,
      ...(draftPriorPayload ? { draft_prior: draftPriorPayload } : {}),
      ...(errors.length > 0 ? { errors } : {}),
      tip: '【快落笔、禁全局脑算】请直接从 suggested_start 起步，本轮只规划并摆放第 1 个微子块（2~5 颗）→ 立刻 eda_sch_connect 连线（服务端对夹缝电源/地脚会自动向上/向下 L 形避让）→ 再按返回的 canvas_occupancy 开下一子块。同侧被隔开的电源使能脚（如 LDO 的 CE）直接单独挂同名电源符即可，勿为省符号绕线或反复心算坐标！',
    };
  }

  // --- Placement mode: Micro-block batch limit + connect-first pacing gate + dry-run collision blocker ---
  const MAX_MICRO_BLOCK_BATCH = 8;
  if (comps.length > MAX_MICRO_BLOCK_BATCH) {
    return {
      ok: false,
      blocked_by_pacing: true,
      error: `拒绝单次摆放 ${comps.length} 颗器件（微子块单批上限 ${MAX_MICRO_BLOCK_BATCH} 颗）！请按紧耦合微子块分步施工：先只摆 1 个功能小块（如 Type-C + ESD + R1/R2 共 4 颗）并调用 eda_sch_connect 连好线，再摆下一块。原理图画布免费，请大方拉开间距！`,
    };
  }

  // Fetch existing page context + wire count once for pacing gate, align anchors, and dry-run collision check
  const [preCtx, preWiresRaw] = await Promise.all([
    collectPageGeometryContext(bridge),
    bridge.callEda('sch_PrimitiveWire.getAll', [], 8000).catch(() => []),
  ]);
  const existingPartCount = preCtx.obstacles.length;
  const existingWireCount = Array.isArray(preWiresRaw) ? preWiresRaw.length : 0;
  const preSafeArea = await computeSheetSafeAreaLive(bridge, preCtx.rawComps, pageCheck.pageInfo);
  const preOccupancy = computeCanvasOccupancy(preCtx.obstacles, preSafeArea);

  if (existingPartCount >= 4 && existingWireCount === 0 && comps.length > 2) {
    return {
      ok: false,
      blocked_by_pacing: true,
      ...(preOccupancy ? { canvas_occupancy: preOccupancy } : {}),
      error: `当前页已有 ${existingPartCount} 颗已放置器件但尚未连线（导线数=0），已拦截继续批量摆放新子块！请先调用 eda_sch_connect 完成当前微子块的连线、电源/地符号与网络端口，再开启下一个微子块（仅需为当前子块补 1~2 颗阻容时可直接补放）。`,
    };
  }

  // Optional `Draft` auto-layout guidance when caller omits explicit (x, y) & align (never bypasses collision/grid checks!)
  let activeComps: PlaceComponentInput[] = comps;
  let placementDraftPrior: DraftLayoutPrior | undefined;
  const hasAutoPlacedComps = comps.some(
    (c) => !c.align && !(typeof c.x === 'number' && typeof c.y === 'number'),
  );
  if (comps.length > 0 && (hasAutoPlacedComps || input.use_draft_prior === true) && input.use_draft_prior !== false) {
    try {
      const autoDraftInputs: DraftComponentInput[] = [];
      const autoGeomMap = new Map<string, SymbolGeometry>();
      for (const spec of comps) {
        const ref = str(spec.ref) || '(未命名)';
        const dev = lookupDevice(spec);
        let geom = dev?.geometry;
        if (dev && spec.sub_part && dev.symbolUuid) {
          geom = (await getSymbolGeometry(bridge, dev.symbolUuid, dev.libraryUuid, spec.sub_part)) ?? geom;
        }
        if (geom) autoGeomMap.set(ref, geom);
        autoDraftInputs.push({
          ref,
          value: spec.value ?? dev?.name,
          libId: dev?.name,
          geometry: geom,
        });
      }
      const prior = await runDraftAdvisor(autoDraftInputs, input.draft_nets);
      if (prior) {
        placementDraftPrior = prior;
        if (hasAutoPlacedComps) {
          const startHint = computeSuggestedPreviewStart(preSafeArea, preOccupancy);
          const slots = planOrthogonalSlotsFromDraft(prior, preSafeArea, preCtx.obstacles, startHint, autoGeomMap);
          const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
          activeComps = comps.map((spec) => {
            if (spec.align || (typeof spec.x === 'number' && typeof spec.y === 'number')) return spec;
            const slot = slotByRef.get(str(spec.ref).toUpperCase());
            if (!slot) return spec;
            return {
              ...spec,
              x: slot.x,
              y: slot.y,
              rotation: typeof spec.rotation === 'number' ? spec.rotation : slot.rotation,
            };
          });
        }
      }
    } catch {
      // Graceful degradation: fall back to original specs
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
        geom = (await getSymbolGeometry(bridge, dev.symbolUuid, dev.libraryUuid, spec.sub_part)) ?? geom;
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
        return {
          designator: ref,
          primitiveId: `virtual-${ref}`,
          pinNumber: p.pinNumber,
          pinName: p.pinName,
          x: wp.x,
          y: wp.y,
          rotation: normalizeRotation90(p.rotation + rot),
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

  const placed: PlacedItemResult[] = [];
  const placedPinCache = new Map<string, PinLocation[]>();
  const placedGeomMap = new Map<string, SymbolGeometry>();
  const placedMetaMap = new Map<string, { x: number; y: number; rotation: number; mirror: boolean }>();
  const errors: string[] = [];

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

    let geom = dev.geometry;
    if (spec.sub_part && dev.symbolUuid) {
      geom = (await getSymbolGeometry(bridge, dev.symbolUuid, dev.libraryUuid, spec.sub_part)) ?? geom;
    }

    let x: number;
    let y: number;
    let desiredAlignPin: { myPin: string; x: number; y: number } | undefined;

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
      if (geom) {
        const snapped = snapOriginToPinGrid(
          snapGrid(spec.x, SCHEMATIC_GRID),
          snapGrid(spec.y, SCHEMATIC_GRID),
          geom,
          rotation,
          mirror,
          SCHEMATIC_GRID,
        );
        x = snapped.x;
        y = snapped.y;
      } else {
        x = snapGrid(spec.x, SCHEMATIC_GRID);
        y = snapGrid(spec.y, SCHEMATIC_GRID);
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
      const created = (await bridge.callEda(
        'sch_PrimitiveComponent.create',
        [
          { uuid: dev.uuid, libraryUuid: dev.libraryUuid },
          x,
          y,
          spec.sub_part || undefined,
          edaCreateRotation,
          mirror,
          addIntoBom,
          addIntoPcb,
        ],
        10000,
      )) as Record<string, unknown> | undefined;

      const pid = str(created?.primitiveId);
      if (!pid) {
        errors.push(`${ref}: sch_PrimitiveComponent.create 未返回 primitiveId`);
        continue;
      }

      // Self-heal if a future EasyEDA SDK release or mock bridge interprets create() as CCW directly
      if (
        typeof created?.rotation === 'number' &&
        normalizeRotation90(Number(created.rotation)) !== rotation
      ) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { rotation }], 8000);
      }

      const finalRef = ref || str(created?.designator) || pid;

      // Separate modify calls for designator & Value to avoid EasyEDA cmdKey quirk
      if (ref) {
        await bridge.callEda('sch_PrimitiveComponent.modify', [pid, { designator: ref }], 8000);
      }
      if (spec.value?.trim()) {
        try {
          await bridge.callEda(
            'sch_PrimitiveComponent.modify',
            [pid, { otherProperty: { Value: spec.value.trim() } }],
            8000,
          );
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
  if (input.region_box) {
    const rb = input.region_box;
    let rx: number | undefined = typeof rb.x === 'number' ? snapGrid(rb.x, 5) : undefined;
    let ry: number | undefined = typeof rb.y === 'number' ? snapGrid(rb.y, 5) : undefined;
    let rw: number | undefined = typeof rb.width === 'number' ? Math.max(40, snapGrid(rb.width, 5)) : undefined;
    let rh: number | undefined = typeof rb.height === 'number' ? Math.max(40, snapGrid(rb.height, 5)) : undefined;

    if (rb.auto_fit || rx === undefined || ry === undefined || rw === undefined || rh === undefined) {
      const targetBoxes: BBox[] = [];
      if (Array.isArray(rb.refs) && rb.refs.length > 0) {
        const refSet = new Set(rb.refs.map((r) => r.trim().toUpperCase()).filter(Boolean));
        const obsByRef = new Map<string, BBox>();
        for (const o of preCtx.obstacles) {
          obsByRef.set(o.ref.toUpperCase(), o.fullBBox);
        }
        for (const p of placed) {
          if (p.bbox) {
            obsByRef.set(p.ref.toUpperCase(), { minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
          }
        }
        for (const r of refSet) {
          const b = obsByRef.get(r);
          if (b) targetBoxes.push(b);
        }
      }
      if (targetBoxes.length === 0) {
        for (const p of placed) {
          if (p.bbox) {
            targetBoxes.push({ minX: p.bbox[0], minY: p.bbox[1], maxX: p.bbox[2], maxY: p.bbox[3] });
          }
        }
      }
      const union = mergeBBoxes(targetBoxes);
      if (union) {
        // Also fold in nearby netflags/netports (within 90 units of parts union) so Power/GND text labels
        // (e.g. VSYS_RAW above L1, Q1 GND below Q1) are comfortably enclosed instead of sliced by the dashed frame!
        const expandedSearch: BBox = {
          minX: union.minX - 90,
          minY: union.minY - 90,
          maxX: union.maxX + 90,
          maxY: union.maxY + 90,
        };
        let visualUnion: BBox = { ...union };
        for (const raw of preCtx.rawComps) {
          const cType = str(raw.componentType).toLowerCase();
          if (cType !== 'netflag' && cType !== 'netport') continue;
          const fx = Number(raw.x);
          const fy = Number(raw.y);
          if (!Number.isFinite(fx) || !Number.isFinite(fy)) continue;
          if (
            fx < expandedSearch.minX ||
            fx > expandedSearch.maxX ||
            fy < expandedSearch.minY ||
            fy > expandedSearch.maxY
          ) {
            continue;
          }
          const fbox: BBox = { minX: fx - 25, minY: fy - 25, maxX: fx + 25, maxY: fy + 25 };
          visualUnion = mergeBBoxes([visualUnion, fbox]) ?? visualUnion;
        }
        const margin = typeof rb.margin === 'number' && Number.isFinite(rb.margin) ? Math.max(25, rb.margin) : 55;
        const flagPad = 20;
        const minXBound = Math.min(union.minX - margin, visualUnion.minX - flagPad);
        const minYBound = Math.min(union.minY - margin, visualUnion.minY - flagPad);
        const maxXBound = Math.max(union.maxX + margin, visualUnion.maxX + flagPad);
        const maxYBound = Math.max(union.maxY + margin, visualUnion.maxY + flagPad);
        rx = snapGrid(minXBound, 10);
        ry = snapGrid(maxYBound, 10); // EasyEDA sch_PrimitiveRectangle expects topLeftY (maxY)
        rw = Math.max(80, snapGrid(maxXBound - rx, 10));
        rh = Math.max(80, snapGrid(ry - snapGrid(minYBound, 10), 10));
      }
    }

    if (rx !== undefined && ry !== undefined && rw !== undefined && rh !== undefined) {
      try {
        const rect = (await bridge.callEda(
          'sch_PrimitiveRectangle.create',
          [rx, ry, rw, rh, 0, 0, rb.color || '#2563EB', 'none', 1, 1],
          8000,
        )) as Record<string, unknown> | undefined;
        regionRectId = str(rect?.primitiveId) || undefined;
        const hasDesc = Boolean(rb.description?.trim());
        if (rb.title?.trim()) {
          const titleY = hasDesc ? ry + 26 : ry + 12;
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
            [rx + 10, ry + 10, rb.description!.trim(), 0, '#475569', null, 9, false],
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

  clearNetlistCache();

  return {
    ok: errors.length === 0 || placed.length > 0,
    page: pageCheck.pageName || undefined,
    placed_count: placed.length,
    placed,
    ...(regionRectId ? { region_rect_id: regionRectId } : {}),
    ...(regionTitleId ? { region_title_id: regionTitleId } : {}),
    ...(regionDescId ? { region_description_id: regionDescId } : {}),
    ...(noteIds.length > 0 ? { note_ids: noteIds } : {}),
    ...(canvasOccupancy ? { canvas_occupancy: canvasOccupancy } : {}),
    ...(placementDraftPrior ? { draft_prior: placementDraftPrior } : {}),
    ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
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
  style?: 'L_HV' | 'L_VH' | 'direct';
}

export interface FlagSpecInput {
  /** Single pin ref, e.g. 'U1.2' */
  pin?: string;
  /** Multiple pins to bus-trunk together with ONE shared Power/GND/NET symbol, e.g. ['J1.1','J1.2','J1.3','J1.4','J1.B1A12'] */
  pins?: string[];
  net: string;
  type?: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET';
  stub?: number;
  /** Optional vertical L-bend after horizontal stub (+Y upward for VCC/top GND, -Y downward for GND), e.g. -50 or 40 */
  bend_y?: number;
  rotation?: number;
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

export interface ConnectSchematicInput {
  target_page?: string;
  wires?: WireSpecInput[];
  flags?: FlagSpecInput[];
  ports?: PortSpecInput[];
  /** Pins intentionally left unconnected (marks official EasyEDA Pro No-Connect X via SCH_SourcePin.setNoConnect / sch_PrimitivePin.modify) */
  no_connect?: string[];
}

const SIGNAL_SUFFIX_RE =
  /(?:_|^)(?:EN|EN\d*|DET|SENSE|SNS|ADC|MON|FB|PG|PGOOD|GOOD|OK|FLT|FAULT|INT|IRQ|RST|RESET|KEY|BTN|SW|CTRL|SEL|FLAG|STAT|CHG|NTC|TS|UVLO|OVP|OCP|PWM|CLK|SCL|SDA|TX|RX|MOSI|MISO|CS|CE|SHDN|SYNC|MODE|LIM|ILIM|ISET|TMR|ITERM)$/i;

/**
 * Strictly classify whether a net name represents a Power or Ground rail.
 * Returns null for ordinary signal nets (including control/sense signals like VBUS_DET, PWR_EN, VBAT_ADC).
 */
export function classifyPowerOrGroundNet(net: string): 'VCC' | 'GND' | 'AGND' | 'PGND' | null {
  const up = net.trim().toUpperCase();
  if (!up) return null;

  if (/^(AGND|AVSS|GNDA|GND_A|GND_ANA|ANALOG_GND)$/.test(up)) return 'AGND';
  if (/^(PGND|PE|EARTH|CHASSIS|SHIELD|GNDP|GND_P|GND_PWR|POWER_GND)$/.test(up)) return 'PGND';
  if (/^(GND|DGND|SGND|VSS|GNDD|GND_.*|.*_GND)$/.test(up)) return 'GND';

  // Exclude control / detect / feedback / sense signal names before matching power rail patterns
  if (SIGNAL_SUFFIX_RE.test(up)) return null;

  if (/^[+-]?\d+(?:\.\d+)?V\d*$/.test(up) || /^[+-]?[ADP]?\d+V\d+$/.test(up)) {
    return 'VCC';
  }
  if (
    /^[+-]?(?:VCC|VDD|VBUS|VBAT|VIN|VOUT|VSYS|VCORE|VPP|VEE|VUSB|VCHG|VPWR|BATT|VBATT|SYS_IN|SYS_PWR|SYS_5V|SYS_3V3|PWR_IN|PWR_OUT|PWR_5V|PWR_3V3|POWER)(?:$|[_0-9A-Z])/.test(
      up,
    )
  ) {
    return 'VCC';
  }
  if (/(?:_VCC|_VDD|_VBUS|_VBAT|_VSYS|_PWR|_POWER|_3V3|_5V|_1V8|_2V5|_12V|_24V|_3\.3V|_5\.0V)$/.test(up)) {
    return 'VCC';
  }

  return null;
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
): BBox {
  const deg = normalizeRotation90(rot);
  // Verified on live EasyEDA Pro:
  // Ground: 0° points DOWN, 90° points RIGHT, 180° points UP, 270° points LEFT
  // Power:  0° points UP,   90° points LEFT,  180° points DOWN, 270° points RIGHT
  if (kind === 'VCC') {
    if (deg === 0) return { minX: fx - 12, minY: fy - 2, maxX: fx + 12, maxY: fy + 24 };
    if (deg === 180) return { minX: fx - 12, minY: fy - 24, maxX: fx + 12, maxY: fy + 2 };
    if (deg === 90) return { minX: fx - 24, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
    return { minX: fx - 2, minY: fy - 12, maxX: fx + 24, maxY: fy + 12 };
  }
  if (deg === 0) return { minX: fx - 12, minY: fy - 24, maxX: fx + 12, maxY: fy + 2 };
  if (deg === 180) return { minX: fx - 12, minY: fy - 2, maxX: fx + 12, maxY: fy + 24 };
  if (deg === 90) return { minX: fx - 2, minY: fy - 12, maxX: fx + 24, maxY: fy + 12 };
  return { minX: fx - 24, minY: fy - 12, maxX: fx + 2, maxY: fy + 12 };
}

export function estimatePortBBox(wireDir: number, px: number, py: number): BBox {
  const dir = normalizeRotation90(wireDir);
  // Real EasyEDA Pro NetPort pentagon/diamond is ~50 units long along wireDir and ~9 units tall (±4.5),
  // so two adjacent 10-mil pitch pins (e.g. UART_TX & UART_RX) sit cleanly parallel without falsely colliding!
  if (dir === 0) return { minX: px - 2, minY: py - 4.5, maxX: px + 50, maxY: py + 4.5 };
  if (dir === 180) return { minX: px - 50, minY: py - 4.5, maxX: px + 2, maxY: py + 4.5 };
  if (dir === 90) return { minX: px - 4.5, minY: py - 2, maxX: px + 4.5, maxY: py + 50 };
  return { minX: px - 4.5, minY: py - 50, maxX: px + 4.5, maxY: py + 2 };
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

function flagIdentFromKind(kind: 'VCC' | 'GND' | 'AGND' | 'PGND'): 'Power' | 'Ground' | 'AnalogGround' | 'ProtectGround' {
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

export async function connectSchematicNets(
  bridge: EdaBridge,
  input: ConnectSchematicInput,
) {
  const pageCheck = await ensureTargetSchematicPage(bridge, input.target_page);
  if (!pageCheck.ok) {
    return { ok: false, error: pageCheck.error };
  }

  const wires = Array.isArray(input.wires) ? input.wires : [];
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

  const isBoxInsideSheet = (box: BBox): boolean => {
    if (sheetDrawable) {
      if (
        box.minX < sheetDrawable.minX + 2 ||
        box.maxX > sheetDrawable.maxX - 2 ||
        box.minY < sheetDrawable.minY + 2 ||
        box.maxY > sheetDrawable.maxY - 2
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
      if (
        x < sheetDrawable.minX + 5 ||
        x > sheetDrawable.maxX - 5 ||
        y < sheetDrawable.minY + 5 ||
        y > sheetDrawable.maxY - 5
      ) {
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
  }
  const drawnWires: TrackedWireSegment[] = [];
  try {
    const existingRawWires = (await bridge.callEda('sch_PrimitiveWire.getAll', [], 8000)) as
      | Array<Record<string, unknown>>
      | undefined;
    if (Array.isArray(existingRawWires)) {
      for (const rw of existingRawWires) {
        const wNet = str(rw.net).toUpperCase() || undefined;
        for (const [sa, sb] of extractRawWireSegments(rw.line)) {
          drawnWires.push({ a: sa, b: sb, net: wNet });
        }
      }
    }
  } catch {
    // Non-fatal: proceed with in-call wire tracking
  }

  const usedFlagBoxes: Array<{ id?: string; box: BBox }> = [];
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
      usedFlagBoxes.push({ id: pid, box: estimateFlagBBox(railKind, cx, cy, crot) });
    } else if (cType === 'netport') {
      const subComp =
        c.component && typeof c.component === 'object' ? (c.component as Record<string, unknown>) : undefined;
      const portName = str(subComp?.name);
      const portDir = inferPortWireDir(portName, crot);
      usedFlagBoxes.push({ id: pid, box: estimatePortBBox(portDir, cx, cy) });
    }
  }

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
        // Ensure no other component pin lies strictly closer to this flag on the same ray
        const blockedByOtherPin = allPinPoints.some((pt) => {
          if (Math.abs(pt.x - ep.x) <= 0.5 && Math.abs(pt.y - ep.y) <= 0.5) return false;
          const pdx = pt.x - ep.x;
          const pdy = pt.y - ep.y;
          const palong = pdx * vec.dx + pdy * vec.dy;
          const pperp = Math.abs(pdx * vec.dy - pdy * vec.dx);
          return pperp <= 1 && palong > 0 && palong < along;
        });
        if (!blockedByOtherPin) {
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

  const recordWireLine = (line: number[] | number[][], ownerNet?: string) => {
    const netUp = ownerNet?.trim().toUpperCase() || undefined;
    for (const [sa, sb] of extractRawWireSegments(line)) {
      drawnWires.push({ a: sa, b: sb, net: netUp });
    }
  };

  const createWireSeg = async (line: number[] | number[][], netLabel?: string, ownerNet?: string) => {
    const trimmedLabel = netLabel?.trim() || undefined;
    // Readability lock: when a multi-segment polyline carries a wire net label, attach the label
    // ONLY to the longest HORIZONTAL segment so EasyEDA Pro never rotates the text 90° vertically
    // across neighboring parallel wires/labels!
    if (trimmedLabel && Array.isArray(line[0])) {
      const segs = line as number[][];
      let bestHorizIdx = -1;
      let bestHorizLen = -1;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        if (!Array.isArray(s) || s.length < 4) continue;
        const dx = Math.abs(s[2] - s[0]);
        const dy = Math.abs(s[3] - s[1]);
        if (dy <= 0.5 && dx > bestHorizLen) {
          bestHorizLen = dx;
          bestHorizIdx = i;
        }
      }
      if (bestHorizIdx >= 0) {
        for (let i = 0; i < segs.length; i++) {
          const seg = segs[i];
          const labelForSeg = i === bestHorizIdx ? trimmedLabel : undefined;
          const res = (await bridge.callEda(
            'sch_PrimitiveWire.create',
            labelForSeg ? [seg, labelForSeg] : [seg],
            8000,
          )) as Record<string, unknown> | undefined;
          const wid = str(res?.primitiveId);
          if (wid) wireIds.push(wid);
        }
        recordWireLine(line, ownerNet || trimmedLabel);
        const minComfortableWidth = Math.max(25, Math.min(90, trimmedLabel.length * 5));
        if (bestHorizLen < minComfortableWidth) {
          styleWarnings.push(
            `导线标签较挤: 网络 '${trimmedLabel}' 所在水平导线长仅 ${Math.round(bestHorizLen)}，若压字建议拉大两侧器件水平间距（>= 60~80）。`,
          );
        }
        return;
      }
    }

    const res = (await bridge.callEda(
      'sch_PrimitiveWire.create',
      trimmedLabel ? [line, trimmedLabel] : [line],
      8000,
    )) as Record<string, unknown> | undefined;
    const wid = str(res?.primitiveId);
    if (wid) wireIds.push(wid);
    recordWireLine(line, ownerNet || trimmedLabel);
  };

  const resolveAlignedFlagRot = (
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    wireDir: number,
    explicit: number | undefined,
    hasWireDir: boolean,
    label?: string,
    net?: string,
  ): 0 | 90 | 180 | 270 => {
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
          `方向自动对齐: ${label ?? net ?? kind} 指定的 rotation=${req}° 未顺着导线出口方向(${normalizeRotation90(wireDir)}°)，已自动调整为顺线朝外 ${natural}°（请留空 rotation 由引擎顺线自动对齐）。`,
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
    usedFlagBoxes.push({ id: fid || undefined, box: estimateFlagBBox(kind, rx, ry, desiredRot) });
    if (kind !== 'VCC' && desiredRot === 180 && sourceLabel && !allowTopEscape) {
      upsideDownGndRefs.push(sourceLabel);
    } else if (kind === 'VCC' && desiredRot === 180 && sourceLabel) {
      upsideDownVccRefs.push(sourceLabel);
    }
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
    usedFlagBoxes.push({ id: pid || undefined, box: estimatePortBBox(wireDir, rx, ry) });
  };

  // 1. Obstacle-aware orthogonal pin-to-pin wires
  const allPinPoints: Point2D[] = allPins.map((p) => ({ x: p.x, y: p.y }));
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

  // Helper: collect all wire segment indices electrically connected to `seedPt` (plus matching explicit `matchNet`)
  // Used for:
  // 1) Anti-redundant U-loop detection (skipping duplicate parallel wires when p1 & p2 are already connected)
  // 2) Same-net trunk identification (never treating same-net trunk wires as foreign +80000 obstacles!)
  // 3) Automatic semi-way T-junction trunk tapping (eliminating parallel "double-track railway" VBUS wires!)
  const collectConnectedWireIndices = (seedPt: Point2D, matchNetUp?: string): Set<number> => {
    const visited = new Set<number>();
    if (drawnWires.length === 0) return visited;
    const queue: number[] = [];
    for (let i = 0; i < drawnWires.length; i++) {
      const dw = drawnWires[i];
      if (
        pointOnSegment(seedPt, dw.a, dw.b, 0.5) ||
        (matchNetUp && dw.net && dw.net === matchNetUp)
      ) {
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

  // Soft penalty boxes around vertical 2-pin passives' right-hand value/ref silkscreen text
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
      }
    }
  }

  for (const w of wires) {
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

    // Standard guardrail: do NOT attach blue NET text labels onto power/GND wires (clutters pins; use Power/GND flags!)
    const rawWireNet = w.net?.trim() || undefined;
    let wireNetLabel = rawWireNet;
    if (wireNetLabel) {
      const railKind = classifyPowerOrGroundNet(wireNetLabel);
      if (railKind) {
        styleCorrections.push(
          `规范纠偏: 导线 (${w.from}->${w.to}) 上的电源/地网络 '${wireNetLabel}' 已省略普通导线网络标签（避免压字）；电源与地请统一用 flags 挂标准 ${railKind} 符号。`,
        );
        wireNetLabel = undefined;
      }
    }

    // Anti-redundant U-loop guard: if p1 and p2 are already physically connected by existing wires
    // and no new net label is being requested, skip drawing a duplicate parallel detour wire.
    if (!wireNetLabel && w.style !== 'direct' && arePointsConnectedByDrawnWires(p1, p2)) {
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

    // Exclude ALL wire segments in the same connected component as p1 or p2 (or same explicit net)
    // from avoidWires, and feed the existing same-net trunk into A* as multi-target T-junction tap goals!
    const wireNetUp = rawWireNet?.toUpperCase();
    const p1SameNet = collectConnectedWireIndices(p1, wireNetUp);
    const p2SameNet = collectConnectedWireIndices(p2, wireNetUp);
    const sameNetAll = new Set<number>([...p1SameNet, ...p2SameNet]);

    const avoidWires: Array<[Point2D, Point2D]> = [];
    for (let i = 0; i < drawnWires.length; i++) {
      if (sameNetAll.has(i)) continue;
      avoidWires.push([drawnWires[i].a, drawnWires[i].b]);
    }

    // Choose routing direction to tap existing trunk cleanly:
    // - If p2 already sits on a trunk (e.g. J1.B4A9 -> D1.1 where J1.A4B9 -> D1.1 is already drawn), route p1 -> p2's trunk!
    // - Else if p1 already sits on a trunk and p2 is a fresh leaf (e.g. R1.1 -> D2.1 after J1.A5 -> R1.1), route p2 -> p1's trunk!
    let routeStart = p1;
    let routeEnd = p2;
    let targetTrunkSegments: Array<[Point2D, Point2D]> = [];
    if (w.style !== 'direct' && w.style !== 'L_HV' && w.style !== 'L_VH') {
      if (p2SameNet.size > 0) {
        targetTrunkSegments = Array.from(p2SameNet).map((i) => [drawnWires[i].a, drawnWires[i].b]);
      } else if (p1SameNet.size > 0) {
        routeStart = p2;
        routeEnd = p1;
        targetTrunkSegments = Array.from(p1SameNet).map((i) => [drawnWires[i].a, drawnWires[i].b]);
      }
    }

    try {
      const labelWidthHint = wireNetLabel ? Math.max(40, Math.min(90, wireNetLabel.length * 5.5)) : 0;
      const line = routeOrthogonalWire(routeStart, routeEnd, {
        style: w.style,
        bodyObstacles,
        forbiddenPins: allPinPoints,
        avoidWireSegments: avoidWires,
        targetTrunkSegments,
        softPenaltyBoxes: textSoftBoxes,
        preferHorizontalForLabelWidth: labelWidthHint,
      });
      await createWireSeg(line, wireNetLabel, rawWireNet);
    } catch (err) {
      errors.push(`wire ${w.from} -> ${w.to}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const samePt = (a: Point2D, b: Point2D) => Math.abs(a.x - b.x) <= 0.5 && Math.abs(a.y - b.y) <= 0.5;

  // Helper: check whether segment [a, b] would short onto a foreign wire (collinear overlap OR perpendicular T-junction/endpoint touch!)
  const segmentHitsForeignWire = (
    eps: Point2D[],
    a: Point2D,
    b: Point2D,
    myNet?: string,
  ): boolean => {
    const myNetUp = myNet?.trim().toUpperCase();
    for (const w of drawnWires) {
      if (myNetUp && w.net && w.net === myNetUp) continue;
      const touchesSelfPin = eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5));
      if (touchesSelfPin) {
        if (segmentsCollinearOverlap(a, b, w.a, w.b)) return true;
        continue;
      }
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
    const isH = Math.abs(a.y - b.y) <= 0.5;
    const isV = Math.abs(a.x - b.x) <= 0.5;
    if (!isH && !isV) return false;
    const aMinX = Math.min(a.x, b.x);
    const aMaxX = Math.max(a.x, b.x);
    const aMinY = Math.min(a.y, b.y);
    const aMaxY = Math.max(a.y, b.y);
    for (const w of drawnWires) {
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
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
    for (const w of drawnWires) {
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
      if (pointOnSegment(pt, w.a, w.b, 0.5)) return true;
    }
    return false;
  };

  // Helper: detect whether placing a flag/port at (px, py) with body `box` lands INLINE on an existing wire
  // attached to `ep` or the same net (e.g. C10.1 -> U2.4 or J1.B6 -> D1.1!) — NEVER sit inline on a wire!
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
    for (const w of drawnWires) {
      const belongsToPinOrNet =
        pointOnSegment(ep, w.a, w.b, 0.5) || Boolean(myNetUp && w.net && w.net === myNetUp);
      if (!belongsToPinOrNet) continue;
      if (pointOnSegment(pt, w.a, w.b, 0.5)) return w;
      if (segIntersectsBox(w.a, w.b, box)) return w;
    }
    return undefined;
  };

  // Helper: check whether placing a Power/GND symbol at (fx, fy) goes outside sheet or collides with nearby bodies, other pins, wires, or flags
  const hasFlagCollision = (
    epOrList: Point2D | Point2D[],
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND',
    fx: number,
    fy: number,
    flagRot: number,
    myNet?: string,
  ): boolean => {
    const eps = Array.isArray(epOrList) ? epOrList : [epOrList];
    const fbox = estimateFlagBBox(kind, fx, fy, flagRot);
    // 0. Must stay inside sheet drawable area & outside title block (prevents OBJECTOUTSIDESHEET!)
    if (!isBoxInsideSheet(fbox)) return true;
    // 1. Overlaps another flag/port symbol
    if (usedFlagBoxes.some((b) => bboxesOverlap(fbox, b.box, true))) return true;
    // 2. Cuts into any component body
    if (obstacles.some((o) => bboxesOverlap(fbox, o.bodyBBox, true))) return true;
    // 3. Smashes onto any unrelated component pin (e.g. adjacent 10-mil pitch pin below/above!)
    for (const pt of allPinPoints) {
      if (eps.some((ep) => samePt(pt, ep))) continue;
      if (pt.x >= fbox.minX && pt.x <= fbox.maxX && pt.y >= fbox.minY && pt.y <= fbox.maxY) {
        return true;
      }
    }
    // 4. Never place a flag inline on ANY existing wire (even same-net!) or slicing a foreign wire
    const myNetUp = myNet?.trim().toUpperCase();
    for (const w of drawnWires) {
      if (pointOnSegment({ x: fx, y: fy }, w.a, w.b, 0.5)) return true;
      if (segIntersectsBox(w.a, w.b, fbox)) return true;
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
    }
    return false;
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
    const pbox = estimatePortBBox(wireDir, px, py);
    if (!isBoxInsideSheet(pbox)) return true;
    if (usedFlagBoxes.some((b) => bboxesOverlap(pbox, b.box, true))) return true;
    if (obstacles.some((o) => bboxesOverlap(pbox, o.bodyBBox, true))) return true;
    for (const pt of allPinPoints) {
      if (eps.some((ep) => samePt(pt, ep))) continue;
      if (pt.x >= pbox.minX && pt.x <= pbox.maxX && pt.y >= pbox.minY && pt.y <= pbox.maxY) {
        return true;
      }
    }
    const myNetUp = myNet?.trim().toUpperCase();
    for (const w of drawnWires) {
      if (pointOnSegment({ x: px, y: py }, w.a, w.b, 0.5)) return true;
      if (segIntersectsBox(w.a, w.b, pbox)) return true;
      if (myNetUp && w.net && w.net === myNetUp) continue;
      if (eps.some((ep) => pointOnSegment(ep, w.a, w.b, 0.5))) continue;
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
            snapBetween(ep.x + vec.dx * 30, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(ep.x + vec.dx * 10, wMinX, wMaxX, SCHEMATIC_GRID),
            snapBetween(ep.x, wMinX, wMaxX, SCHEMATIC_GRID),
          ].filter((tx) => tx >= wMinX - 0.5 && tx <= wMaxX + 0.5),
        ),
      );
      const dyList = kind === 'VCC' ? [40, 30, 50, 60, -30, -40] : [-40, -30, -50, -60, 30, 40];
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        for (const dy of dyList) {
          const tipY = roundHalf(wy + dy);
          const branchRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
          const eps = [ep, tapPt];
          if (
            segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net) &&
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
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dy of dyList) {
          const tipY = roundHalf(wy + dy);
          if (!segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net)) continue;
          for (const ex of elbowDirs) {
            const tipX = roundHalf(tapX + ex * 20);
            const horizDir: 0 | 180 = ex > 0 ? 0 : 180;
            const elbowPts = [...eps, { x: tapX, y: tipY }];
            if (
              segmentClearForStub(elbowPts, { x: tapX, y: tipY }, { x: tipX, y: tipY }, net) &&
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

      // Pass 2: pure vertical T-branch fallback
      for (const tapX of tapCandidates) {
        const tapPt: Point2D = { x: tapX, y: wy };
        if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dy of dyList) {
          const tipY = roundHalf(wy + dy);
          const vDir: 90 | 270 = dy > 0 ? 90 : 270;
          if (
            segmentClearForStub(eps, tapPt, { x: tapX, y: tipY }, net) &&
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
      for (const tapY of tapCandidates) {
        const tapPt: Point2D = { x: wx, y: tapY };
        if (allPinPoints.some((p) => !samePt(p, ep) && samePt(p, tapPt))) continue;
        const eps = [ep, tapPt];
        for (const dx of dxList) {
          const tipX = roundHalf(wx + dx);
          const hDir: 0 | 180 = dx > 0 ? 0 : 180;
          if (
            segmentClearForStub(eps, tapPt, { x: tipX, y: tapY }, net) &&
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

  // Helper: place single-pin flag strictly aligned ALONG final wire direction, with explicit/auto L-bend, sheet bounds, and short-proof avoidance
  const placeSinglePinFlag = async (
    ep: RouteEndpoint,
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
    stubOpt?: number,
    rotOpt?: number,
    sourceLabel?: string,
    bendYOpt?: number,
  ) => {
    const vec = dirVectorFromRotation(ep.rotation);
    let stubLen =
      typeof stubOpt === 'number' && Number.isFinite(stubOpt)
        ? stubOpt <= 0
          ? 0
          : Math.max(5, snapGrid(stubOpt, 5))
        : kind === 'NET'
          ? 50
          : 20;

    if (kind === 'NET') {
      const sx = roundHalf(ep.x + vec.dx * stubLen);
      const sy = roundHalf(ep.y + vec.dy * stubLen);
      await createWireSeg([ep.x, ep.y, sx, sy], net, net);
      return;
    }

    // Replace any pre-existing duplicate same-net flag sitting along this pin's outward ray (prevents double GND / double VBUS!)
    await deduplicateExistingPinFlags(ep, net, sourceLabel);

    // Helper: try clean vertical L-bend avoidance for squeezed horizontal pins or near-border pins
    const tryAutoLBend = async (
      customBendCandidates?: number[],
      preferredCornerStubs?: number[],
      allowTopGndEscape = false,
    ): Promise<boolean> => {
      if (vec.dx === 0 || !ep.hasPinDirection) return false;
      const bendCandidates =
        customBendCandidates && customBendCandidates.length > 0
          ? customBendCandidates
          : kind === 'VCC'
            ? [30, 50, 70, -30]
            : [-30, -50, -70, 30];
      const cornerStubs =
        preferredCornerStubs && preferredCornerStubs.length > 0
          ? preferredCornerStubs
          : [20, 10, 30, 40];
      for (const cornerStub of cornerStubs) {
        const cornerX = roundHalf(ep.x + vec.dx * cornerStub);
        if (!isPointInsideSheet(cornerX, ep.y)) continue;
        if (!segmentClearForStub(ep, ep, { x: cornerX, y: ep.y }, net)) continue;
        for (const dy of bendCandidates) {
          const tipY = roundHalf(ep.y + dy);
          const bendRot = flagRotationAlongWire(kind, dy > 0 ? 90 : 270);
          const vOk = segmentClearForStub(ep, { x: cornerX, y: ep.y }, { x: cornerX, y: tipY }, net);
          if (vOk && !hasFlagCollision(ep, kind, cornerX, tipY, bendRot, net)) {
            await createWireSeg(
              [
                [ep.x, ep.y, cornerX, ep.y],
                [cornerX, ep.y, cornerX, tipY],
              ],
              undefined,
              net,
            );
            await createFlagAt(kind, net, cornerX, tipY, bendRot, sourceLabel, allowTopGndEscape && dy > 0);
            return true;
          }
        }
      }
      return false;
    };

    // Case 1: Explicit vertical L-bend requested (e.g. bend_y: -50 for U2.2 GND, bend_y: 40 for U2.5 VBUS)
    // Always verify wire clearance & flag collision! If the requested bend crosses a foreign wire or collides
    // with an existing flag/corridor (e.g. top-edge GND bending down across VBUS into R1), auto-flip to the
    // open opposite side (+bend_y) or fallback to tryAutoLBend instead of stacking/shorting!
    if (typeof bendYOpt === 'number' && Number.isFinite(bendYOpt) && Math.abs(bendYOpt) >= 5 && vec.dx !== 0) {
      const snappedBendY = snapGrid(bendYOpt, SCHEMATIC_GRID) || (bendYOpt > 0 ? SCHEMATIC_GRID : -SCHEMATIC_GRID);
      const cornerX = roundHalf(ep.x + vec.dx * Math.max(10, stubLen));
      const tryExplicitBend = async (dy: number, forbidCrossings: boolean): Promise<boolean> => {
        const tipY = roundHalf(ep.y + dy);
        const bendWireDir = dy > 0 ? 90 : 270;
        const bendRot = resolveAlignedFlagRot(kind, bendWireDir, rotOpt, true, sourceLabel, net);
        if (!isPointInsideSheet(cornerX, ep.y) || !isPointInsideSheet(cornerX, tipY)) return false;
        const hOk = segmentClearForStub(ep, ep, { x: cornerX, y: ep.y }, net);
        const vOk = segmentClearForStub(ep, { x: cornerX, y: ep.y }, { x: cornerX, y: tipY }, net);
        const fOk = !hasFlagCollision(ep, kind, cornerX, tipY, bendRot, net);
        if (!hOk || !vOk || !fOk) return false;
        if (
          forbidCrossings &&
          (segmentCrossesForeignWire([ep], ep, { x: cornerX, y: ep.y }, net) ||
            segmentCrossesForeignWire([ep], { x: cornerX, y: ep.y }, { x: cornerX, y: tipY }, net))
        ) {
          return false;
        }
        await createWireSeg(
          [
            [ep.x, ep.y, cornerX, ep.y],
            [cornerX, ep.y, cornerX, tipY],
          ],
          undefined,
          net,
        );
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
      // (e.g. top-edge GND bend_y=-20 crossing VBUS -> +20 open sky!)
      if (await tryExplicitBend(-snappedBendY, true)) {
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
      if (
        await tryAutoLBend(
          crowdingForBend?.bendCandidates ?? [snappedBendY, -snappedBendY, 30, -30, 50, -50],
          [Math.max(10, stubLen), 20, 30, 40, 10],
          Boolean(crowdingForBend?.isTopBoundaryPin),
        )
      ) {
        styleCorrections.push(
          `旗标避让: ${sourceLabel ?? '引脚'}(${net}) 指定的 stub=${stubLen}, bend_y=${snappedBendY} 发生碰撞，已自动调整至无冲突空旷位置。`,
        );
        return;
      }

      // Last resort: place as requested but emit explicit warning so stacked flags / wire crossings are visible
      const tipY = roundHalf(ep.y + snappedBendY);
      const bendWireDir = snappedBendY > 0 ? 90 : 270;
      const bendRot = resolveAlignedFlagRot(kind, bendWireDir, rotOpt, true, sourceLabel, net);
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

    // Straight-outward flag rotation strictly follows the pin/stub wire exit direction (0/90/180/270)
    const hasWireDir = ep.hasPinDirection || stubLen > 0;
    const flagRot = resolveAlignedFlagRot(kind, ep.rotation, rotOpt, hasWireDir, sourceLabel, net);

    // Guardrail: NEVER place a Power/GND symbol directly INLINE on top of an existing same-net/pin wire
    // (e.g. C10.1 -> U2.4 horizontal wire with VDD_3V3 stub=10) -> T-branch cleanly perpendicular off the wire!
    const initX = roundHalf(ep.x + vec.dx * stubLen);
    const initY = roundHalf(ep.y + vec.dy * stubLen);
    const inlineHit = findOwnInlineWireHit(ep, initX, initY, estimateFlagBBox(kind, initX, initY, flagRot), net);
    if (inlineHit && (await tryTBranchFlagOffWire(ep, inlineHit, net, kind, sourceLabel))) {
      return;
    }

    // Case 2: Explicit stub requested — honor it if electrically safe & inside sheet, otherwise auto-correct to prevent shorts/out-of-sheet!
    if (stubOpt !== undefined) {
      const reqX = roundHalf(ep.x + vec.dx * stubLen);
      const reqY = roundHalf(ep.y + vec.dy * stubLen);
      const reqSegOk = stubLen === 0 || segmentClearForStub(ep, ep, { x: reqX, y: reqY }, net);
      const reqAnchorOk = !hasHardAnchorShort([ep], reqX, reqY, net);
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
      // 3a. Crowded / sandwiched horizontal IC pin (adjacent same-side pin within <= 15 units):
      //     prefer clean vertical L-bend (VCC UP / GND DOWN) clear of neighbor pin cluster FIRST,
      //     so sideways Power/GND flags never encroach on adjacent pins/ports!
      if (vec.dx !== 0 && ep.hasPinDirection) {
        const pinMeta = pinByCoordKey.get(`${ep.x},${ep.y}`);
        if (pinMeta) {
          const sideKey = `${pinMeta.primitiveId}:${normalizeRotation90(ep.rotation)}`;
          const sidePins = pinsByCompSide.get(sideKey) ?? [];
          const crowding = analyzeHorizontalPinCrowding(
            ep.y,
            sidePins.map((p) => p.y),
            kind,
          );
          if (
            crowding.isCrowded &&
            (await tryAutoLBend(
              crowding.bendCandidates,
              crowding.isTopBoundaryPin || crowding.isBottomBoundaryPin ? [20, 30, 40, 10] : [10, 20, 30, 40],
              crowding.isTopBoundaryPin,
            ))
          ) {
            return;
          }
        }
      }

      const baseX = roundHalf(ep.x + vec.dx * stubLen);
      const baseY = roundHalf(ep.y + vec.dy * stubLen);
      if (
        (stubLen === 0 || segmentClearForStub(ep, ep, { x: baseX, y: baseY }, net)) &&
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

      // Otherwise try straight outward extensions (10, 30, 40, 60, 80) checking wire, flag, AND sheet-boundary safety
      let chosen = stubLen;
      let clear = false;
      for (const candidate of [10, 30, 40, 60, 80]) {
        const cx = roundHalf(ep.x + vec.dx * candidate);
        const cy = roundHalf(ep.y + vec.dy * candidate);
        if (
          segmentClearForStub(ep, ep, { x: cx, y: cy }, net) &&
          !hasFlagCollision(ep, kind, cx, cy, flagRot, net)
        ) {
          chosen = candidate;
          clear = true;
          break;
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
          `旗标拥挤: ${sourceLabel}(${net}) 周围空间较紧，符号可能靠近相邻导线/引脚，建议用 bend_y 拐弯避让或合并汇流。`,
        );
      }
    }

    const sx = roundHalf(ep.x + vec.dx * stubLen);
    const sy = roundHalf(ep.y + vec.dy * stubLen);
    if (stubLen > 0) {
      await createWireSeg([ep.x, ep.y, sx, sy], undefined, net);
    }
    await createFlagAt(kind, net, sx, sy, flagRot, sourceLabel);
  };

  // Helper: place multi-pin shared trunk + ONE flag/net-label per same-side pin group (short-proof & side-aware!)
  const placeBusGroupFlag = async (
    group: RouteEndpoint[],
    pinRot: number,
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
    stubOpt?: number,
    rotOpt?: number,
    sourceLabel?: string,
  ) => {
    const vec = dirVectorFromRotation(pinRot);
    let stubLen =
      typeof stubOpt === 'number' && Number.isFinite(stubOpt)
        ? roundHalf(Math.max(10, stubOpt))
        : 20;

    if (vec.dx !== 0) {
      // Horizontal pins -> vertical trunk bus; verify EVERY branch + trunk is clear of foreign wires/pins/bodies!
      const minY = Math.min(...group.map((g) => g.y));
      const maxY = Math.max(...group.map((g) => g.y));
      const midY = snapBetween((minY + maxY) / 2, minY, maxY, 5);
      const baseEdgeX =
        vec.dx < 0 ? Math.min(...group.map((g) => g.x)) : Math.max(...group.map((g) => g.x));

      const stubCandidates =
        stubOpt !== undefined
          ? [stubLen, 10, 20, 30, 40, 50].filter((v, i, arr) => arr.indexOf(v) === i)
          : [20, 30, 40, 50, 60];

      for (const candStub of stubCandidates) {
        const candX = roundHalf(baseEdgeX + vec.dx * candStub);
        if (!isPointInsideSheet(candX, midY)) continue;
        const branchesOk = group.every((ep) =>
          segmentClearForStub(group, ep, { x: candX, y: ep.y }, net),
        );
        const trunkOk =
          maxY - minY <= 0.01 ||
          segmentClearForStub(group, { x: candX, y: minY }, { x: candX, y: maxY }, net);
        if (branchesOk && trunkOk) {
          stubLen = candStub;
          break;
        }
      }

      const trunkX = roundHalf(baseEdgeX + vec.dx * stubLen);
      for (const ep of group) {
        await createWireSeg([ep.x, ep.y, trunkX, ep.y], undefined, net);
      }
      if (maxY - minY > 0.01) {
        await createWireSeg([trunkX, minY, trunkX, maxY], undefined, net);
      }

      if (kind === 'NET') {
        await createWireSeg([trunkX, midY, roundHalf(trunkX + vec.dx * 50), midY], net, net);
        return;
      }

      // Detect whether the same component has OTHER unrelated pins directly below minY or above maxY
      // (e.g. J1 rotated 180° has SHELL4..1 at the TOP and B4A9 VBUS right below — never drop GND across VBUS!)
      const groupPrimIds = new Set(
        group
          .map((ep) => pinByCoordKey.get(`${ep.x},${ep.y}`)?.primitiveId)
          .filter((id): id is string => Boolean(id)),
      );
      let hasLowerSameSidePins = false;
      let hasUpperSameSidePins = false;
      for (const p of allPins) {
        if (!groupPrimIds.has(p.primitiveId)) continue;
        if (normalizeRotation90(p.rotation) !== pinRot) continue;
        if (group.some((ep) => samePt(p, ep))) continue;
        if (p.y < minY - 0.5 && p.y >= minY - 40) hasLowerSameSidePins = true;
        if (p.y > maxY + 0.5 && p.y <= maxY + 40) hasUpperSameSidePins = true;
      }

      interface BusFlagCandidate {
        from: Point2D;
        to: Point2D;
        wireDir: 0 | 90 | 180 | 270;
        rot: 0 | 90 | 180 | 270;
      }
      const candidates: BusFlagCandidate[] = [];
      const horizWireDir: 0 | 180 = vec.dx > 0 ? 0 : 180;
      const horizAlignedRot = flagRotationAlongWire(kind, horizWireDir);
      const teeYs = Array.from(new Set([midY, maxY, minY]));

      if (kind === 'VCC') {
        if (!hasUpperSameSidePins) {
          candidates.push({
            from: { x: trunkX, y: maxY },
            to: { x: trunkX, y: roundHalf(maxY + 20) },
            wireDir: 90,
            rot: flagRotationAlongWire(kind, 90),
          });
        }
        for (const ty of teeYs) {
          candidates.push({
            from: { x: trunkX, y: ty },
            to: { x: roundHalf(trunkX + vec.dx * 20), y: ty },
            wireDir: horizWireDir,
            rot: horizAlignedRot,
          });
        }
      } else {
        if (!hasLowerSameSidePins) {
          candidates.push({
            from: { x: trunkX, y: minY },
            to: { x: trunkX, y: roundHalf(minY - 20) },
            wireDir: 270,
            rot: flagRotationAlongWire(kind, 270),
          });
        }
        // When lower pins exist (e.g. J1 rotated 180°), tee horizontally outward so we never slash across lower pins!
        for (const ty of teeYs) {
          candidates.push({
            from: { x: trunkX, y: ty },
            to: { x: roundHalf(trunkX + vec.dx * 20), y: ty },
            wireDir: horizWireDir,
            rot: horizAlignedRot,
          });
        }
      }

      let chosen: BusFlagCandidate | null = null;
      for (const cand of candidates) {
        if (
          segmentClearForStub(group, cand.from, cand.to, net) &&
          !hasFlagCollision(group, kind, cand.to.x, cand.to.y, cand.rot, net)
        ) {
          chosen = cand;
          break;
        }
      }
      if (!chosen) {
        for (const cand of candidates) {
          if (
            segmentClearForStub(group, cand.from, cand.to, net) &&
            !hasHardAnchorShort(group, cand.to.x, cand.to.y, net)
          ) {
            chosen = cand;
            break;
          }
        }
      }
      if (!chosen) {
        chosen = candidates[0] ?? {
          from: { x: trunkX, y: midY },
          to: { x: roundHalf(trunkX + vec.dx * 20), y: midY },
          wireDir: horizWireDir,
          rot: horizAlignedRot,
        };
      }

      const finalBusRot = resolveAlignedFlagRot(kind, chosen.wireDir, rotOpt, true, sourceLabel, net);
      await createWireSeg([chosen.from.x, chosen.from.y, chosen.to.x, chosen.to.y], undefined, net);
      await createFlagAt(kind, net, chosen.to.x, chosen.to.y, finalBusRot, sourceLabel);
    } else {
      // Vertical pins (e.g. a row of vertical decoupling caps!) -> horizontal trunk bus
      const minX = Math.min(...group.map((g) => g.x));
      const maxX = Math.max(...group.map((g) => g.x));
      const baseEdgeY =
        vec.dy > 0 ? Math.max(...group.map((g) => g.y)) : Math.min(...group.map((g) => g.y));

      const stubCandidates =
        stubOpt !== undefined
          ? [stubLen, 10, 20, 30, 40, 50].filter((v, i, arr) => arr.indexOf(v) === i)
          : [20, 30, 40, 50, 60];

      for (const candStub of stubCandidates) {
        const candY = roundHalf(baseEdgeY + vec.dy * candStub);
        if (!isPointInsideSheet(roundHalf((minX + maxX) / 2), candY)) continue;
        const branchesOk = group.every((ep) =>
          segmentClearForStub(group, ep, { x: ep.x, y: candY }, net),
        );
        const trunkOk =
          maxX - minX <= 0.01 ||
          segmentClearForStub(group, { x: minX, y: candY }, { x: maxX, y: candY }, net);
        if (branchesOk && trunkOk) {
          stubLen = candStub;
          break;
        }
      }

      const trunkY = roundHalf(baseEdgeY + vec.dy * stubLen);
      const midX = snapBetween((minX + maxX) / 2, minX, maxX, 5);

      for (const ep of group) {
        await createWireSeg([ep.x, ep.y, ep.x, trunkY], undefined, net);
      }
      if (maxX - minX > 0.01) {
        await createWireSeg([minX, trunkY, maxX, trunkY], undefined, net);
      }

      if (kind === 'NET') {
        await createWireSeg([maxX, trunkY, roundHalf(maxX + 50), trunkY], net, net);
      } else if (kind === 'VCC') {
        const extDir = vec.dy < 0 ? -1 : 1;
        const tipY = roundHalf(trunkY + extDir * 10);
        const wireDir = extDir > 0 ? 90 : 270;
        const rot = resolveAlignedFlagRot(kind, wireDir, rotOpt, true, sourceLabel, net);
        await createWireSeg([midX, trunkY, midX, tipY], undefined, net);
        await createFlagAt(kind, net, midX, tipY, rot, sourceLabel);
      } else {
        const extDir = vec.dy > 0 ? 1 : -1;
        const tipY = roundHalf(trunkY + extDir * 10);
        const wireDir = extDir > 0 ? 90 : 270;
        const rot = resolveAlignedFlagRot(kind, wireDir, rotOpt, true, sourceLabel, net);
        await createWireSeg([midX, trunkY, midX, tipY], undefined, net);
        await createFlagAt(kind, net, midX, tipY, rot, sourceLabel);
      }
    }
  };

  // Helper: place flag(s) across resolved pin list (auto-grouping by outward direction)
  const placeFlagEndpoints = async (
    resolved: RouteEndpoint[],
    rawRefs: string[],
    net: string,
    kind: 'VCC' | 'GND' | 'AGND' | 'PGND' | 'NET',
    stubOpt?: number,
    rotOpt?: number,
    bendYOpt?: number,
  ) => {
    const label = rawRefs.join(',');
    if (resolved.length === 1) {
      await placeSinglePinFlag(resolved[0], net, kind, stubOpt, rotOpt, label, bendYOpt);
      return;
    }
    const byRot = new Map<number, RouteEndpoint[]>();
    for (const ep of resolved) {
      const r = normalizeRotation90(ep.rotation);
      const arr = byRot.get(r) ?? [];
      arr.push(ep);
      byRot.set(r, arr);
    }
    for (const [rot, grp] of byRot.entries()) {
      if (grp.length === 1) {
        await placeSinglePinFlag(grp[0], net, kind, stubOpt, rotOpt, label, bendYOpt);
      } else {
        await placeBusGroupFlag(grp, rot, net, kind, stubOpt, rotOpt, label);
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
    explicitGroup: boolean;
  }

  const pendingFlagTasks: PendingFlagTask[] = [];

  for (const f of flags) {
    const net = str(f.net);
    if (!net) {
      errors.push(`flag ${f.pin ?? (f.pins ?? []).join(',')}: 缺少 net 名称`);
      continue;
    }
    const railKind = classifyPowerOrGroundNet(net);
    if (f.type === 'NET' && railKind) {
      styleCorrections.push(
        `规范纠偏: 电源/地网络 '${net}' 不应使用普通网络标签 (type='NET')，已自动改为标准 ${railKind} 电源/地符号。`,
      );
    }
    const kind = inferFlagType(net, f.type);
    const rawRefs = Array.from(
      new Set([...(f.pin ? [f.pin] : []), ...(Array.isArray(f.pins) ? f.pins : [])].map((s) => s.trim()).filter(Boolean)),
    );
    if (rawRefs.length === 0) {
      errors.push(`flag (${net}): 必须提供 pin 或 pins`);
      continue;
    }

    const resolved: RouteEndpoint[] = [];
    const validRefs: string[] = [];
    for (const refStr of rawRefs) {
      const ep = resolveEndpoint(refStr);
      if (!ep) {
        errors.push(`flag ${refStr} (${net}): 未找到引脚 "${refStr}"`);
      } else {
        resolved.push(ep);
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
      rotation: f.rotation,
      bend_y: f.bend_y,
      explicitGroup: resolved.length > 1,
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
    // Only skip auto-merge when explicit custom bend_y was specified
    if (task.bend_y !== undefined) {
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

  // 2. Execute all coalesced Power / GND / Net-label flag tasks
  for (const task of coalescedTasks) {
    try {
      await placeFlagEndpoints(
        task.resolved,
        task.rawRefs,
        task.net,
        task.kind,
        task.stub,
        task.rotation,
        task.bend_y,
      );
    } catch (err) {
      errors.push(`flag ${task.rawRefs.join(',')} (${task.net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3. Cross-sheet / inter-block signal NetPorts (Power/GND already intercepted above)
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

  // Pre-compute shared parallel stub lengths for same-component, same-side single-pin NetPorts
  // so adjacent ports (e.g. UART_TX & UART_RX, OLED_SCL & OLED_SDA) always line up cleanly parallel!
  interface PreparedSinglePort {
    idx: number;
    ep: RouteEndpoint;
    net: string;
    dir: 'IN' | 'OUT' | 'BI';
    wireDir: 0 | 90 | 180 | 270;
    requestedStub: number;
    primId: string;
  }
  const parallelGroupStubByPortIdx = new Map<number, number>();
  const singlePortsBySide = new Map<string, PreparedSinglePort[]>();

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
    const rx = roundHalf(ep.x + vec.dx * requestedStub);
    const ry = roundHalf(ep.y + vec.dy * requestedStub);
    if (findOwnInlineWireHit(ep, rx, ry, estimatePortBBox(wireDir, rx, ry), net)) return;

    const groupKey = `${meta.primitiveId}:${wireDir}`;
    const arr = singlePortsBySide.get(groupKey) ?? [];
    arr.push({ idx, ep, net, dir, wireDir, requestedStub, primId: meta.primitiveId });
    singlePortsBySide.set(groupKey, arr);
  });

  for (const grp of singlePortsBySide.values()) {
    if (grp.length < 2) continue;
    const vec = dirVectorFromRotation(grp[0].wireDir);
    const maxReq = Math.max(...grp.map((g) => g.requestedStub));
    const candidates = Array.from(new Set([maxReq, 30, 40, 20, 50, 60, 80]));
    for (const cand of candidates) {
      const allClear = grp.every((item) => {
        const cx = roundHalf(item.ep.x + vec.dx * cand);
        const cy = roundHalf(item.ep.y + vec.dy * cand);
        return (
          (cand === 0 || segmentClearForStub(item.ep, item.ep, { x: cx, y: cy }, item.net)) &&
          !hasPortCollision(item.ep, item.wireDir, cx, cy, item.net)
        );
      });
      if (allClear) {
        for (const item of grp) parallelGroupStubByPortIdx.set(item.idx, cand);
        break;
      }
    }
  }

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
    const requestedStub =
      alignedStub !== undefined
        ? alignedStub
        : typeof stubOpt === 'number' && Number.isFinite(stubOpt)
          ? stubOpt <= 0
            ? 0
            : Math.max(5, snapGrid(stubOpt, 5))
          : 30;
    let stubLen = requestedStub;
    const hasWireDir = ep.hasPinDirection || stubLen > 0;
    const safeRot = resolveAlignedPortRotation(dir, wireDir, rotOpt, hasWireDir, net);

    // Guardrail: NEVER place a NetPort directly INLINE on top of an existing same-net/pin wire (e.g. J1.B6 -> D1.1)
    // -> automatically T-branch cleanly off the wire!
    const reqPx = roundHalf(ep.x + vec.dx * stubLen);
    const reqPy = roundHalf(ep.y + vec.dy * stubLen);
    const inlinePortHit = findOwnInlineWireHit(ep, reqPx, reqPy, estimatePortBBox(wireDir, reqPx, reqPy), net);
    if (inlinePortHit && (await tryTBranchPortOffWire(ep, inlinePortHit, dir, net))) {
      return;
    }

    // Collision & sheet-boundary check for single-pin NetPort
    const reqOk =
      (stubLen === 0 || segmentClearForStub(ep, ep, { x: reqPx, y: reqPy }, net)) &&
      !hasPortCollision(ep, wireDir, reqPx, reqPy, net);
    let foundClear = reqOk;
    if (!foundClear && ep.hasPinDirection) {
      const candidates = [30, 20, 40, 50, 60, 80, 10].filter((c) => c !== stubLen);
      for (const cand of candidates) {
        const cx = roundHalf(ep.x + vec.dx * cand);
        const cy = roundHalf(ep.y + vec.dy * cand);
        if (
          segmentClearForStub(ep, ep, { x: cx, y: cy }, net) &&
          !hasPortCollision(ep, wireDir, cx, cy, net)
        ) {
          stubLen = cand;
          foundClear = true;
          break;
        }
      }
    }

    // If straight ray is blocked (e.g. facing straight into an opposite component body like U4.2 <-> R30.1!),
    // automatically L-bend sideways into open space so the port NEVER stabs a component body!
    if (!foundClear && ep.hasPinDirection) {
      const cornerStubs = [15, 20, 10];
      for (const cs of cornerStubs) {
        const cx = roundHalf(ep.x + vec.dx * cs);
        const cy = roundHalf(ep.y + vec.dy * cs);
        if (!segmentClearForStub(ep, ep, { x: cx, y: cy }, net)) continue;
        const cornerPt: Point2D = { x: cx, y: cy };
        const eps = [ep, cornerPt];
        if (vec.dy !== 0) {
          // Vertical pin blocked -> bend horizontally left/right for a super-readable horizontal NetPort!
          for (const dx of [30, -30, 40, -40, 50, -50]) {
            const tx = roundHalf(cx + dx);
            const hDir: 0 | 180 = dx > 0 ? 0 : 180;
            if (
              segmentClearForStub(eps, cornerPt, { x: tx, y: cy }, net) &&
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
          // Prefer a clean horizontal Z-jog (out -> vertical offset ±20/±30 -> horizontal stub + horizontal NetPort)
          // so adjacent 10-unit-pitch pins (e.g. I2C_SCL / I2C_SDA) fan out horizontally without symbols colliding!
          const hDir: 0 | 180 = vec.dx > 0 ? 0 : 180;
          for (const dy of [-20, 20, -30, 30, -40, 40]) {
            const ty = roundHalf(cy + dy);
            const jogPt: Point2D = { x: cx, y: ty };
            const tx = roundHalf(cx + vec.dx * 25);
            const zEps = [ep, cornerPt, jogPt];
            if (
              segmentClearForStub(eps, cornerPt, jogPt, net) &&
              segmentClearForStub(zEps, jogPt, { x: tx, y: ty }, net) &&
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

    const px = roundHalf(ep.x + vec.dx * stubLen);
    const py = roundHalf(ep.y + vec.dy * stubLen);
    if (stubLen > 0) {
      await createWireSeg([ep.x, ep.y, px, py], undefined, net);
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
          if (dist <= 220) {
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
              bodyObstacles,
              forbiddenPins: allPinPoints,
              avoidWireSegments: avoidWires,
            });
            await createWireSeg(line, undefined, net);
            const segs = extractRawWireSegments(line);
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

        for (const [rot, grp] of byRot.entries()) {
          const vec = dirVectorFromRotation(rot);
          const wireDir = normalizeRotation90(rot);
          const stubLen =
            typeof p.stub === 'number' && Number.isFinite(p.stub)
              ? Math.max(10, snapGrid(p.stub, 5))
              : 30;
          const safeRot = resolveAlignedPortRotation(dir, wireDir, p.rotation, true, net);
          if (grp.length === 1) {
            await placeSingleSignalPort(grp[0], dir, net, p.stub, p.rotation);
          } else if (vec.dx !== 0) {
            const trunkX =
              vec.dx < 0
                ? roundHalf(Math.min(...grp.map((g) => g.x)) - stubLen)
                : roundHalf(Math.max(...grp.map((g) => g.x)) + stubLen);
            const minY = Math.min(...grp.map((g) => g.y));
            const maxY = Math.max(...grp.map((g) => g.y));
            const midY = snapBetween((minY + maxY) / 2, minY, maxY, 5);
            for (const ep of grp) await createWireSeg([ep.x, ep.y, trunkX, ep.y], undefined, net);
            if (maxY - minY > 0.01) await createWireSeg([trunkX, minY, trunkX, maxY], undefined, net);
            const tipX = roundHalf(trunkX + vec.dx * 20);
            await createWireSeg([trunkX, midY, tipX, midY], undefined, net);
            await createPortAt(dir, net, tipX, midY, safeRot, wireDir);
          } else {
            const trunkY =
              vec.dy > 0
                ? roundHalf(Math.max(...grp.map((g) => g.y)) + stubLen)
                : roundHalf(Math.min(...grp.map((g) => g.y)) - stubLen);
            const minX = Math.min(...grp.map((g) => g.x));
            const maxX = Math.max(...grp.map((g) => g.x));
            const midX = snapBetween((minX + maxX) / 2, minX, maxX, 5);
            for (const ep of grp) await createWireSeg([ep.x, ep.y, ep.x, trunkY], undefined, net);
            if (maxX - minX > 0.01) await createWireSeg([minX, trunkY, maxX, trunkY], undefined, net);
            const tipY = roundHalf(trunkY + vec.dy * 20);
            await createWireSeg([midX, trunkY, midX, tipY], undefined, net);
            await createPortAt(dir, net, midX, tipY, safeRot, wireDir);
          }
        }
      }
    } catch (err) {
      errors.push(`port ${rawRefs.join(',')} (${net}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (upsideDownGndRefs.length > 0) {
    const uniq = Array.from(new Set(upsideDownGndRefs)).slice(0, 8);
    styleWarnings.push(
      `画风提示: ${uniq.join('、')} 的 GND 引脚朝上导致地符号倒立；请遵守「上正下负」，将对地电容/下拉电阻摆在电源/信号线下方（上接电源/信号、下挂朝下 GND）。`,
    );
  }
  if (upsideDownVccRefs.length > 0) {
    const uniq = Array.from(new Set(upsideDownVccRefs)).slice(0, 8);
    styleWarnings.push(
      `画风提示: ${uniq.join('、')} 的电源符号朝下倒立；请遵守「上正下负」，调整器件朝向使电源在上方朝上、地符号在下方朝下。`,
    );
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
  const uniqueFlagIds = Array.from(new Set(flagIds));
  const uniquePortIds = Array.from(new Set(portIds));
  const uniqueCorrections = Array.from(new Set(styleCorrections)).slice(0, 12);
  const uniqueWarnings = Array.from(new Set(styleWarnings)).slice(0, 8);
  const canvasOccupancy = computeCanvasOccupancy(obstacles, safeArea);

  clearNetlistCache();

  return {
    ok:
      errors.length === 0 ||
      uniqueWireIds.length + uniqueFlagIds.length + uniquePortIds.length + markedNoConnect.length > 0,
    page: pageCheck.pageName || undefined,
    created: {
      wires: uniqueWireIds.length,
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
    ...(uniqueCorrections.length > 0 ? { style_corrections: uniqueCorrections } : {}),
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
): Promise<{
  ok: boolean;
  oldPrimitiveId: string;
  newPrimitiveId: string;
  x: number;
  y: number;
  rotation: number;
  net: string;
  error?: string;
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
  try {
    if (compType === 'netport') {
      const dir = inferNetPortDirection(raw);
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
  };
}

export interface EditSchematicInput {
  role?: string;
  action: 'modify' | 'delete' | 'switch_page' | 'create_page' | 'rename_page' | 'delete_page';
  target_page?: string;
  /** When action='modify' moves/rotates already-wired components, auto-delete orphaned old wires & flags attached to their old pin positions (default: true). */
  cleanup_wires?: boolean;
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
  designators?: string[];
  primitive_ids?: string[];
  wire_ids?: string[];
  text_ids?: string[];
  rect_ids?: string[];
  page_name?: string;
  new_page_name?: string;
  force?: boolean;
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

  if (input.action === 'create_page') {
    if (input.page_name?.trim()) {
      const provisioned = await ensureOrCreateSchematicPage(bridge, input.page_name.trim());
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
    clearNetlistCache();
    return {
      ok: true,
      action: 'create_page',
      page_uuid: newPageUuid,
      ...(settled.name ? { page_name: settled.name } : {}),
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
        bridge.callEda('sch_PrimitiveComponent.getAll', [], 8000),
        bridge.callEda('sch_PrimitiveWire.getAll', [], 6000),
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

  const rawComps = (await bridge.callEda('sch_PrimitiveComponent.getAll', [], 10000)) as
    | Array<Record<string, unknown>>
    | undefined;
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const pidByDes = new Map<string, string>();
  const compByPid = new Map<string, Record<string, unknown>>();
  for (const c of comps) {
    const des = str(c.designator).toUpperCase();
    const pid = str(c.primitiveId);
    if (pid) compByPid.set(pid, c);
    if (des && pid) pidByDes.set(des, pid);
  }

  if (input.action === 'modify') {
    const updates = Array.isArray(input.updates) ? input.updates : [];
    const wireUpdates = Array.isArray(input.wire_updates) ? input.wire_updates : [];
    if (updates.length === 0 && wireUpdates.length === 0) {
      return { ok: false, error: 'modify 必须提供 updates 或 wire_updates 数组' };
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
    const errors: string[] = [];

    // Resolve which PART components will actually move/rotate/mirror BEFORE touching the canvas,
    // so we can automatically clean up orphaned wires & netflags left frozen at their old pin coordinates!
    // NOTE: Do NOT add netflag/netport to movedPidSet — rotating or adjusting a flag/port should NOT delete its attached wire!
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
      const compType = str(existing?.componentType).toLowerCase();
      if (compType === 'netflag' || compType === 'netport') continue;
      movedPidSet.add(pid);
    }

    let cleanedStaleWires = 0;
    let cleanedStaleFlags = 0;
    if (input.cleanup_wires !== false && movedPidSet.size > 0) {
      try {
        const rawWires = (await bridge.callEda('sch_PrimitiveWire.getAll', [], 8000)) as
          | Array<Record<string, unknown>>
          | undefined;
        const wireRecords = (Array.isArray(rawWires) ? rawWires : [])
          .map((w) => ({
            id: str(w.primitiveId || w.id),
            segs: extractRawWireSegments(w.line),
          }))
          .filter((w) => w.id && w.segs.length > 0);

        const flagOrPortComps = comps
          .filter((c) => {
            const t = str(c.componentType);
            return (t === 'netflag' || t === 'netport') && Boolean(str(c.primitiveId));
          })
          .map((c) => ({
            id: str(c.primitiveId),
            pt: { x: roundHalf(Number(c.x ?? 0)), y: roundHalf(Number(c.y ?? 0)) },
          }));

        if (wireRecords.length > 0 || flagOrPortComps.length > 0) {
          const partComps = comps.filter((c) => str(c.componentType) === 'part' && Boolean(str(c.primitiveId)));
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

          const isNearAny = (pt: Point2D, list: Point2D[]) =>
            list.some((q) => Math.abs(pt.x - q.x) <= 0.5 && Math.abs(pt.y - q.y) <= 0.5);
          const wireTouchesPt = (segs: Array<[Point2D, Point2D]>, pt: Point2D) =>
            segs.some(([a, b]) => pointOnSegment(pt, a, b, 0.5));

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

          for (const fp of flagOrPortComps) {
            if (isNearAny(fp.pt, unmovedPinPts)) continue;
            if (survivingWires.some((w) => wireTouchesPt(w.segs, fp.pt))) continue;
            const attachedToMoved =
              isNearAny(fp.pt, movedOldPinPts) || staleWires.some((w) => wireTouchesPt(w.segs, fp.pt));
            if (attachedToMoved) {
              staleFlagIds.push(fp.id);
            }
          }

          if (staleWireIds.size > 0) {
            await bridge.callEda('sch_PrimitiveWire.delete', [Array.from(staleWireIds)], 8000);
            cleanedStaleWires = staleWireIds.size;
          }
          if (staleFlagIds.length > 0) {
            await bridge.callEda('sch_PrimitiveComponent.delete', [staleFlagIds], 8000);
            cleanedStaleFlags = staleFlagIds.length;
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

        modified.push({
          ref,
          primitive_id: pid,
          ...(moved ? { x: finalX, y: finalY } : {}),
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
          bridge.callEda('sch_PrimitiveWire.getAll', [], 8000).catch(() => []),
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

    clearNetlistCache();
    return {
      ok: errors.length === 0 || modified.length + wireModified.length > 0,
      action: 'modify',
      modified_count: modified.length + wireModified.length,
      modified,
      ...(wireModified.length > 0 ? { wire_modified: wireModified } : {}),
      ...(layoutWarnings.length > 0 ? { layout_warnings: layoutWarnings } : {}),
      ...(cleanedStaleWires > 0 || cleanedStaleFlags > 0
        ? {
            cleaned_stale_wires: cleanedStaleWires,
            cleaned_stale_flags: cleanedStaleFlags,
            notice: `移动/旋转器件时已自动清理遗留的 ${cleanedStaleWires} 条旧导线与 ${cleanedStaleFlags} 个旧旗标/端口（防悬空残线与穿件短路），请对已移动器件重新调用 eda_sch_connect 连线。`,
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
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  return { ok: false, error: `未知 action: ${input.action}` };
}
