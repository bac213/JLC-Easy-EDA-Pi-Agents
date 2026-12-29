import type { EdaBridge } from '../../bridge/edaBridge.js';
import {
  type BBox,
  type CanvasOccupancySummary,
  computeAnchoredTextBBox,
  dirVectorFromRotation,
  getSymbolGeometry,
  mapEdaTextAlignMode,
  normalizeRotation90,
  type PlacedObstacle,
  type Point2D,
  type ResolvedComponentTextLabel,
  resolveShortFlagRef,
  roundHalf,
  type RouteEndpoint,
  SCHEMATIC_GRID,
  type SheetSafeArea,
  type SymbolGeometry,
  type SymbolTextAnchor,
  transformLocalBBox,
  transformLocalPoint,
} from '../edaGeometry.js';
import { fetchAllSchematicComponents } from '../edaInspectService.js';
import type { DraftNetInput } from '../schNeuralAdvisor.js';

export const LCSC_SYSTEM_LIBRARY_UUID = '0819f05c4eef4c71ace90d822a990e87';
export const SHORT_CIRCUIT_FLAG_LCSC = 'SHORT_FLAG';
export const SHORT_CIRCUIT_FLAG_UUID = 'SHORT_CIRCUIT_FLAG';
const LCSC_ID_RE = /^C\d{3,}$/i;

/**
 * Empirically calibrated 2-pin horizontal geometry for EasyEDA Pro's native Short-Circuit Flag
 * (`◇`, `short_symbol` via `createShortCircuitFlag`):
 *   - Live EasyEDA Pro measured pins at rot=0°: pin 1 = (-10, 0) left (len=5), pin 2 = (+10, 0) right (len=5)
 *   - Diamond body `[-5..5, -4..4]`, full span `20×8` (`[-10..10, -4..4]`)
 *   - Zero BOM / zero PCB footprint (EasyEDA Pro's raw `get()` boilerplate `addIntoBom/addIntoPcb` flags are inert).
 */
export const SHORT_CIRCUIT_FLAG_GEOMETRY: SymbolGeometry = {
  symbolUuid: SHORT_CIRCUIT_FLAG_UUID,
  bodyBBox: { minX: -5, minY: -4, maxX: 5, maxY: 4 },
  fullBBox: { minX: -10, minY: -4, maxX: 10, maxY: 4 },
  pins: [
    { pinNumber: '1', pinName: '1', x: -10, y: 0, rotation: 180, side: 'left', length: 5 },
    { pinNumber: '2', pinName: '2', x: 10, y: 0, rotation: 0, side: 'right', length: 5 },
  ],
};

export function isShortFlagSpec(spec?: {
  short_flag?: boolean;
  lcsc?: string;
  eda_device_uuid?: string;
}): boolean {
  if (!spec) return false;
  if (spec.short_flag === true) return true;
  if (typeof spec.lcsc === 'string' && spec.lcsc.trim().toUpperCase() === SHORT_CIRCUIT_FLAG_LCSC) return true;
  if (
    typeof spec.eda_device_uuid === 'string' &&
    spec.eda_device_uuid.trim().toUpperCase() === SHORT_CIRCUIT_FLAG_UUID
  ) {
    return true;
  }
  return false;
}

export function buildShortFlagResolvedDevice(): ResolvedDeviceInfo {
  return {
    uuid: SHORT_CIRCUIT_FLAG_UUID,
    libraryUuid: 'native',
    symbolUuid: SHORT_CIRCUIT_FLAG_UUID,
    name: 'SHORT',
    defaultValue: 'SHORT',
    description: 'EasyEDA Pro native Short-Circuit Flag (zero-BOM net tie)',
    geometry: SHORT_CIRCUIT_FLAG_GEOMETRY,
    isShortFlag: true,
  };
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

export function snapGrid(n: number, grid = SCHEMATIC_GRID): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round(n / grid) * grid;
}

/**
 * Compute target world pin coordinates for `align`, enforcing 0.1-inch (10-unit) grid spacing
 * AND automatically offsetting perpendicular pins by ±20 units (2 grid cells) when `gap > 0`
 * and the caller omitted the perpendicular offset — so vertical shunt parts (pull-down R / TVS / C)
 * hang cleanly below a horizontal trunk rail (clean T-branch instead of flush pin-tip collision & U-bridge!).
 */
export function computeAlignDesiredPin(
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

export function normalizeLcscId(raw: string): string {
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

export async function fetchPinsForPrimitive(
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

export function extractSubPartUnitIndex(subPartName?: string): number | null {
  if (!subPartName) return null;
  const m = /\.(\d+)$/.exec(subPartName.trim());
  if (m) return Number(m[1]);
  const ml = /\.([A-Z])$/i.exec(subPartName.trim());
  if (ml) return ml[1].toUpperCase().charCodeAt(0) - 64;
  return null;
}

export function registerPinsInMap(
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

export function lookupPinInMap(pinMap: Map<string, PinLocation>, spec: string): PinLocation | null {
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

export function findLocalPinInGeom(geom: SymbolGeometry | undefined, pinQuery: string) {
  if (!geom) return undefined;
  const q = pinQuery.trim();
  const qUp = q.toUpperCase();
  return (
    geom.pins.find((p) => p.pinNumber === q) ??
    geom.pins.find((p) => p.pinNumber.toUpperCase() === qUp) ??
    geom.pins.find((p) => p.pinName.toUpperCase() === qUp)
  );
}

export function findPlacedPin(pins: PinLocation[], pinQuery: string): PinLocation | undefined {
  const q = pinQuery.trim();
  const qUp = q.toUpperCase();
  return (
    pins.find((p) => p.pinNumber === q) ??
    pins.find((p) => p.pinNumber.toUpperCase() === qUp) ??
    pins.find((p) => p.pinName.toUpperCase() === qUp)
  );
}

export function formatCompactPin(p: PinLocation): string {
  const label = p.pinName && p.pinName !== p.pinNumber ? `${p.pinNumber}(${p.pinName})` : p.pinNumber;
  return `${label}@(${p.x},${p.y},${p.rotation}°)`;
}

export function parseCoordEndpoint(spec: string): RouteEndpoint | null {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(spec);
  if (!m) return null;
  return { x: roundHalf(Number(m[1])), y: roundHalf(Number(m[2])), rotation: 0, hasPinDirection: false };
}

export function parsePinRef(spec: string): { designator: string; pin: string } | null {
  const cleaned = spec.trim();
  const idx = cleaned.indexOf('.');
  if (idx <= 0 || idx === cleaned.length - 1) return null;
  return {
    designator: cleaned.slice(0, idx).trim().toUpperCase(),
    pin: cleaned.slice(idx + 1).trim(),
  };
}

export function inferBBoxesFromPins(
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
  // Ensure `fullBBox` always encloses `bodyBBox` so vertical/horizontal 2-pin parts never have zero-width/zero-height fullBBox!
  const enclosedFullBBox: BBox = {
    minX: Math.min(fullBBox.minX, bodyBBox.minX),
    minY: Math.min(fullBBox.minY, bodyBBox.minY),
    maxX: Math.max(fullBBox.maxX, bodyBBox.maxX),
    maxY: Math.max(fullBBox.maxY, bodyBBox.maxY),
  };
  return { bodyBBox, fullBBox: enclosedFullBBox };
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
  /** True for EasyEDA Pro's native zero-BOM Short-Circuit Flag (`createShortCircuitFlag`). */
  isShortFlag?: boolean;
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

export function extractDeviceDefaultValue(item: Record<string, unknown> | undefined): string | undefined {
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

export function sanitizePassiveDisplayValue(ref: string, rawValue: string): string {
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

export async function resolveDevicesAndGeometries(
  bridge: EdaBridge,
  specs: Array<{
    lcsc?: string;
    eda_device_uuid?: string;
    library_uuid?: string;
    sub_part?: string;
    short_flag?: boolean;
  }>,
): Promise<{
  byLcsc: Map<string, ResolvedDeviceInfo>;
  byDeviceUuid: Map<string, ResolvedDeviceInfo>;
  lcscRpcErrors: string[];
}> {
  const byLcsc = new Map<string, ResolvedDeviceInfo>();
  const byDeviceUuid = new Map<string, ResolvedDeviceInfo>();
  const lcscRpcErrors: string[] = [];

  if (specs.some((s) => isShortFlagSpec(s))) {
    const sfDev = buildShortFlagResolvedDevice();
    byLcsc.set(SHORT_CIRCUIT_FLAG_LCSC, sfDev);
    byDeviceUuid.set(SHORT_CIRCUIT_FLAG_UUID, sfDev);
  }

  const lcscIds = Array.from(
    new Set(
      specs
        .filter((s) => !isShortFlagSpec(s))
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
    if (isShortFlagSpec(s)) continue;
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
      if (info.isShortFlag) return;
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
  const [rawComps, rawAttrsRes] = await Promise.all([
    rawCompsInput ? Promise.resolve(rawCompsInput) : fetchAllSchematicComponents(bridge),
    bridge.callEda('sch_PrimitiveAttribute.getAll', [], 6000).catch(() => []),
  ]);
  const comps = Array.isArray(rawComps) ? rawComps : [];
  const partComps = comps.filter((c) => {
    const ct = str(c.componentType).toLowerCase();
    return ct === 'part' || ct === 'short_symbol';
  });
  const attrsByParentPid = new Map<string, Array<Record<string, unknown>>>();
  if (Array.isArray(rawAttrsRes)) {
    for (const rawAttr of rawAttrsRes as Array<Record<string, unknown>>) {
      if (!rawAttr || typeof rawAttr !== 'object') continue;
      const parentPid = str(rawAttr.parentPrimitiveId);
      if (!parentPid) continue;
      const list = attrsByParentPid.get(parentPid) ?? [];
      list.push(rawAttr);
      attrsByParentPid.set(parentPid, list);
    }
  }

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
      const isShortSym = str(c.componentType).toLowerCase() === 'short_symbol';
      const des = str(c.designator) || (isShortSym ? resolveShortFlagRef(pid) : undefined) || pid;
      const cx = roundHalf(Number(c.x ?? 0));
      const cy = roundHalf(Number(c.y ?? 0));
      const rot = normalizeRotation90(Number(c.rotation ?? 0));
      const mirror = Boolean(c.mirror);
      let pins = await fetchPinsForPrimitive(bridge, pid, des);
      if (isShortSym && pins.length === 0) {
        pins = SHORT_CIRCUIT_FLAG_GEOMETRY.pins.map((lp) => {
          const wpt = transformLocalPoint(lp.x, lp.y, cx, cy, rot, mirror);
          const pinRot = normalizeRotation90(
            (mirror && (lp.rotation === 0 || lp.rotation === 180) ? (lp.rotation + 180) % 360 : lp.rotation) + rot,
          );
          return {
            designator: des,
            primitiveId: pid,
            pinNumber: lp.pinNumber,
            pinName: lp.pinName,
            x: wpt.x,
            y: wpt.y,
            rotation: pinRot,
            pinLength: lp.length,
          };
        });
      }
      registerPinsInMap(pinMap, pins, { subPartName: str(c.subPartName) || undefined, pinMapAll });
      // Also allow addressing a short_symbol by its raw primitiveId when a logical ref like SH1 is registered
      if (isShortSym && des !== pid && pins.length > 0) {
        registerPinsInMap(
          pinMap,
          pins.map((p) => ({ ...p, designator: pid })),
          { pinMapAll },
        );
      }
      for (const p of pins) allPins.push(p);

      const lcsc = extractDeviceLcsc(c);
      const geom = isShortSym ? SHORT_CIRCUIT_FLAG_GEOMETRY : lcsc ? geomByLcsc.get(lcsc) : undefined;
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

      const compAttrs = attrsByParentPid.get(pid) ?? [];
      const hasVisibleNameAttr = compAttrs.some(
        (a) => str(a.key).toLowerCase() === 'name' && a.valueVisible !== false,
      );
      const liveTextLabels: ResolvedComponentTextLabel[] = [];
      for (const a of compAttrs) {
        const keyRaw = str(a.key);
        const keyLow = keyRaw.toLowerCase();
        if (keyLow !== 'designator' && keyLow !== 'name' && keyLow !== 'value') continue;
        if (a.valueVisible === false) continue;
        if (a.valueVisible !== true && keyLow === 'value' && hasVisibleNameAttr) continue;
        const ax = Number(a.x);
        const ay = Number(a.y);
        if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue;
        let resolvedText = str(a.value);
        if (keyLow === 'designator') {
          resolvedText = resolvedText || des;
        } else if (resolvedText.startsWith('={') && resolvedText.endsWith('}')) {
          const propKey = resolvedText.slice(2, -1).trim();
          resolvedText =
            str(op?.[propKey]) ||
            (propKey.toLowerCase() === 'value' ? str(op?.Value ?? op?.value) : '') ||
            displayValue ||
            mpnText ||
            '';
        } else if (!resolvedText && keyLow === 'name') {
          resolvedText = displayValue || '';
        }
        if (!resolvedText) continue;
        const rotNum = Number(a.rotation ?? 0);
        const deg = Number.isFinite(rotNum) ? ((Math.round(rotNum) % 360) + 360) % 360 : 0;
        const align = mapEdaTextAlignMode(a.alignMode) ?? {
          alignHorizontal: 'left' as const,
          alignVertical: 'bottom' as const,
        };
        const fsRaw = Number(a.fontSize);
        const fontSize = Number.isFinite(fsRaw) && fsRaw > 0 ? fsRaw : 10;
        liveTextLabels.push({
          key: keyRaw,
          text: resolvedText,
          x: roundHalf(ax),
          y: roundHalf(ay),
          rotation: deg,
          alignHorizontal: align.alignHorizontal,
          alignVertical: align.alignVertical,
          ...(Number.isFinite(fsRaw) && fsRaw > 0 ? { fontSize: fsRaw } : {}),
          bbox: computeAnchoredTextBBox(
            roundHalf(ax),
            roundHalf(ay),
            resolvedText,
            align.alignHorizontal,
            align.alignVertical,
            fontSize,
            deg,
          ),
        });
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
        ...(displayValue ? { displayValue } : {}),
        ...(geom?.textAnchors && geom.textAnchors.length > 0 ? { textAnchors: geom.textAnchors } : {}),
        ...(liveTextLabels.length > 0 ? { textLabels: liveTextLabels } : {}),
        ...(pins.length > 0
          ? { pins: pins.map((p) => ({ x: p.x, y: p.y, rotation: p.rotation })) }
          : {}),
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
  /** Place as EasyEDA Pro's native zero-BOM 2-pin Short-Circuit Flag (`◇`, `createShortCircuitFlag`). */
  short_flag?: boolean;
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
