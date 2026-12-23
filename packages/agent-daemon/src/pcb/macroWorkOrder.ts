import { PcbSignalClassSchema, type PcbBrief, type PcbSignalClass } from '@eda-pi/protocol';
import type { Scene } from './scene.js';

// ============================================================================
// V4 Top-Down Macro Work Order Contracts
// ============================================================================

export type LocalSubArchetype =
  | 'ic_star'
  | 'passive_array'
  | 'power_loop'
  | 'hybrid_bank';

export type BoundaryEdge = 'N' | 'S' | 'E' | 'W';
export type BoundaryDirection = 'in' | 'out' | 'bi';
export type WorkOrderSignalClass = PcbSignalClass | 'rf';

export interface RegionBoxMm {
  minXMm: number;
  minYMm: number;
  maxXMm: number;
  maxYMm: number;
}

export interface BoundaryPortSpec {
  net: string;
  edge: BoundaryEdge;
  direction: BoundaryDirection;
  signalClass: WorkOrderSignalClass;
  isolationGroup?: string;
  preferredSpanMm?: [number, number];
  impedanceOhm?: number;
  note?: string;
}

export type ModuleSubUnitRole =
  | 'switch_spine'
  | 'filter_bank'
  | 'power_pocket'
  | 'ic_core'
  | 'power_stage'
  | 'connector_io'
  | 'custom';

export interface ModuleSubUnitSpec {
  unitId: string;
  name?: string;
  archetype: LocalSubArchetype;
  role?: ModuleSubUnitRole;
  refs: string[];
  anchorRefs?: string[];
  boundaryPortNets?: string[];
  notes?: string;
}

export interface LayoutGuidelineRef {
  lessonId: string;
  ruleSummary: string;
  severity: 'must' | 'caution';
  stage: 'floorplan' | 'layout' | 'review';
}

export interface ModuleWorkOrder {
  moduleId: string;
  name?: string;
  archetype: LocalSubArchetype;
  refs: string[];
  dnpRefs: string[];
  regionBox: RegionBoxMm;
  boundaryPorts: BoundaryPortSpec[];
  subUnits: ModuleSubUnitSpec[];
  layoutGuidelines: LayoutGuidelineRef[];
  rfKeepout?: boolean;
  isolationDomain?: string;
  powerDomains?: string[];
  minDensityFactor?: number;
  notes?: string;
}

// ============================================================================
// Geometry & Normalization Utilities (Aligned with Training Schema)
// ============================================================================

const EPS = 1e-6;

export type ReconcileStatus = 'not_run' | 'no_baseline' | 'failed' | 'passed';

export type AnyRegionBoxInput =
  | RegionBoxMm
  | { x: number; y: number; w: number; h: number }
  | [number, number, number, number];

const GND_EXACT = new Set([
  'gnd', 'agnd', 'dgnd', 'pgnd', 'sgnd', 'cgnd', 'egnd', 'fgnd', 'hgnd', 'lgnd',
  'vss', 'avss', 'dvss', 'pvss', 'gnda', 'gndd', 'gndp', 'gnds', 'gnd_a', 'gnd_d',
  'gnd_p', 'gnd_iso', 'gnd_pwr', 'gnd_ref', 'gnd_earth', 'earth', 'chassis',
  '0v', '0v0', 'com', 'gnd1', 'gnd2', 'gnd3', 'gnd_usb', 'gnd_audio', 'gnd_ana',
  'gnd_dig', 'vssa', 'vssd', 'vss_a', 'vss_d', 'gnd_hv', 'gnd_lv', 'gnd_sys',
  'gnd_bat', 'bat-', 'vbat-', 'vin-', 'vout-', 'pgnd1', 'pgnd2',
]);

export const GROUND_NET_RE =
  /(^|[/_.\-\s])(gnd|agnd|dgnd|pgnd|sgnd|vss|avss|dvss|pvss|vssa|vssd|earth|chassis|0v)([0-9a-z]*$|[/_.\-\s])/i;

export const POWER_RAIL_RE = new RegExp(
  '(^|[/_\\.\\-\\s])(' +
    'vcc[0-9a-z]*|vdd[0-9a-z]*|avdd[0-9a-z]*|dvdd[0-9a-z]*|pvdd[0-9a-z]*|iovdd[0-9a-z]*|' +
    'avcc[0-9a-z]*|dvcc[0-9a-z]*|vdda[0-9a-z]*|vddd[0-9a-z]*|vddio[0-9a-z]*|vddcore[0-9a-z]*|' +
    'vbat[0-9a-z]*|batt[0-9a-z]*|bat\\+|vbus[0-9a-z]*|vin[0-9a-z]*|vout[0-9a-z]*|vsys[0-9a-z]*|vreg[0-9a-z]*|' +
    'vref[0-9a-z]*|vcca[0-9a-z]*|vccb[0-9a-z]*|vcore[0-9a-z]*|vaux[0-9a-z]*|vusb[0-9a-z]*|' +
    'vled[0-9a-z]*|vmot[0-9a-z]*|vdrv[0-9a-z]*|vpp|vee|avss_n|' +
    'pwr[0-9a-z]*|power[0-9a-z]*|rail[0-9a-z]*|5v[0-9a-z]*|3v3[0-9a-z]*|3\\.3v[0-9a-z]*|' +
    '1v8[0-9a-z]*|1\\.8v[0-9a-z]*|2v5[0-9a-z]*|2\\.5v[0-9a-z]*|1v2[0-9a-z]*|1\\.2v[0-9a-z]*|' +
    '1v5[0-9a-z]*|12v[0-9a-z]*|24v[0-9a-z]*|9v[0-9a-z]*|15v[0-9a-z]*|48v[0-9a-z]*|' +
    'a3v3|d3v3|a5v|d5v|p3v3|p5v|\\+[0-9]+(\\.[0-9]+)?v[0-9a-z]*|\\-[0-9]+(\\.[0-9]+)?v[0-9a-z]*|' +
    '\\+3v3[0-9a-z]*|\\+5v[0-9a-z]*|\\+12v[0-9a-z]*|\\+1v8[0-9a-z]*|\\+2v5[0-9a-z]*|' +
    '\\-5v[0-9a-z]*|\\-12v[0-9a-z]*|\\-15v[0-9a-z]*' +
    ')($|[/_\\.\\-\\s])',
  'i',
);

const NON_PWR_SIGNAL_RE =
  /(det|sense|en|enable|pg|pgood|ok|fault|stat|flag|irq|int|rst|reset|clk|scl|sda|mosi|miso|tx|rx|pwm|adc|dac|led|btn|sw$|sw_|lx$|boot|bst)/i;

const NON_PWR_SUFFIX_RE =
  /(_en|_pg|_det|_fault|_stat|_sense|_ok|_irq|_rst|_clk|_pwm|_led)$/i;

const BOARD_POWER_RAIL_RE =
  /^(?:[adp]?vcc\w*|[adp]?vdd\w*|[adp]?[+-]?\d+(?:\.\d+)?v(?:\d+)?(?:_[a-z0-9]+)?|vbus\w*|vbat\w*|vin\w*|vout\w*|vsys\w*|vref\w*|avdd\w*|dvdd\w*|pvdd\w*|vcore\w*|vreg\w*|a\d+v\d*|d\d+v\d*|p\d+v\d*)$/i;

export function normalizeRef(ref: string): string {
  return String(ref ?? '').trim().toUpperCase();
}

export function normalizeNet(net: string): string {
  return String(net ?? '').trim();
}

/** Strip hierarchical prefixes like '/Power/+3V3' -> '+3V3' (aligned with training schema.clean_net_name). */
export function cleanNetName(name: string): string {
  if (!name) return '';
  const s = String(name).trim().replace(/^["']+|["']+$/g, '');
  if (s.includes('/')) {
    const tail = s.slice(s.lastIndexOf('/') + 1);
    if (tail) return tail;
  }
  return s;
}

/** Classify a net name into (isPower, isGnd) matching training `schema.classify_net`. */
export function classifyNetPowerGround(net: string): { isPower: boolean; isGnd: boolean } {
  const raw = String(net ?? '').trim().replace(/^"+|"+$/g, '');
  if (!raw) return { isPower: false, isGnd: false };
  const rawLow = raw.toLowerCase();
  if (rawLow.startsWith('unconnected-') || rawLow.startsWith('net-(') || raw.startsWith('$')) {
    return { isPower: false, isGnd: false };
  }
  const tail = cleanNetName(raw);
  const low = tail.toLowerCase();
  if (GND_EXACT.has(low) || GROUND_NET_RE.test(tail)) {
    return { isPower: false, isGnd: true };
  }
  if (/^[+-]\d+(?:\.\d+)?v/.test(low) || /^[+-]\dv\d/.test(low) || /^\+?batt?\d*$/.test(low)) {
    if (!NON_PWR_SIGNAL_RE.test(tail)) {
      return { isPower: true, isGnd: false };
    }
  }
  if (POWER_RAIL_RE.test(tail)) {
    if (NON_PWR_SIGNAL_RE.test(tail) && NON_PWR_SUFFIX_RE.test(low)) {
      return { isPower: false, isGnd: false };
    }
    return { isPower: true, isGnd: false };
  }
  return { isPower: false, isGnd: false };
}

export function isGroundNet(net: string): boolean {
  return classifyNetPowerGround(net).isGnd;
}

/** Board-level power rail detector (supports hierarchical names like '/Power/+3V3' while keeping per-IC filtered nodes like 'U9_VCC' distinct). */
export function isPowerRailNet(net: string): boolean {
  const tail = cleanNetName(net);
  if (!tail || isGroundNet(tail)) return false;
  if (NON_PWR_SIGNAL_RE.test(tail) && NON_PWR_SUFFIX_RE.test(tail.toLowerCase())) return false;
  return BOARD_POWER_RAIL_RE.test(tail);
}

export function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

export function normalizeRegionBoxMm(input: AnyRegionBoxInput | null | undefined): RegionBoxMm {
  if (Array.isArray(input)) {
    const x = Number(input[0]);
    const y = Number(input[1]);
    const w = Number(input[2]);
    const h = Number(input[3]);
    return { minXMm: x, minYMm: y, maxXMm: x + w, maxYMm: y + h };
  }
  if (!input || typeof input !== 'object') {
    return { minXMm: NaN, minYMm: NaN, maxXMm: NaN, maxYMm: NaN };
  }
  if ('minXMm' in input || 'maxXMm' in input || 'minYMm' in input || 'maxYMm' in input) {
    const b = input as Partial<RegionBoxMm>;
    return {
      minXMm: Number(b.minXMm),
      minYMm: Number(b.minYMm),
      maxXMm: Number(b.maxXMm),
      maxYMm: Number(b.maxYMm),
    };
  }
  if ('minX' in input || 'maxX' in input || 'minY' in input || 'maxY' in input) {
    const b = input as { minX?: unknown; minY?: unknown; maxX?: unknown; maxY?: unknown };
    return {
      minXMm: Number(b.minX),
      minYMm: Number(b.minY),
      maxXMm: Number(b.maxX),
      maxYMm: Number(b.maxY),
    };
  }
  const xywh = input as {
    x?: unknown;
    y?: unknown;
    w?: unknown;
    h?: unknown;
    width?: unknown;
    height?: unknown;
  };
  const x = Number(xywh.x);
  const y = Number(xywh.y);
  const w = Number(xywh.w ?? xywh.width);
  const h = Number(xywh.h ?? xywh.height);
  return { minXMm: x, minYMm: y, maxXMm: x + w, maxYMm: y + h };
}

export function regionBoxMmToXYWH(box: RegionBoxMm): { x: number; y: number; w: number; h: number } {
  return {
    x: round3(box.minXMm),
    y: round3(box.minYMm),
    w: round3(box.maxXMm - box.minXMm),
    h: round3(box.maxYMm - box.minYMm),
  };
}

export function isValidRegionBox(box: RegionBoxMm | null | undefined): boolean {
  if (!box || typeof box !== 'object') return false;
  return (
    Number.isFinite(box.minXMm) &&
    Number.isFinite(box.minYMm) &&
    Number.isFinite(box.maxXMm) &&
    Number.isFinite(box.maxYMm) &&
    box.maxXMm > box.minXMm + EPS &&
    box.maxYMm > box.minYMm + EPS
  );
}

export function regionWidthMm(box: RegionBoxMm): number {
  return Math.max(0, box.maxXMm - box.minXMm);
}

export function regionHeightMm(box: RegionBoxMm): number {
  return Math.max(0, box.maxYMm - box.minYMm);
}

export function regionAreaMm2(box: RegionBoxMm): number {
  return regionWidthMm(box) * regionHeightMm(box);
}

/**
 * Compute signed edge-to-edge gap between two axis-aligned boxes.
 * Positive => separated by at least that distance along X or Y (Chebyshev gap).
 * Zero     => touching along an edge or corner.
 * Negative => strictly overlapping (negative of minimum penetration depth).
 */
export function signedBoxGapMm(a: RegionBoxMm, b: RegionBoxMm): number {
  const gapX = Math.max(b.minXMm - a.maxXMm, a.minXMm - b.maxXMm);
  const gapY = Math.max(b.minYMm - a.maxYMm, a.minYMm - b.maxYMm);
  return Math.max(gapX, gapY);
}

export interface BoardOutlineInput {
  minXMm?: number;
  minYMm?: number;
  maxXMm?: number;
  maxYMm?: number;
  widthMm?: number;
  heightMm?: number;
}

function resolveBoardOutline(outline: RegionBoxMm | BoardOutlineInput | null | undefined): RegionBoxMm {
  if (!outline || typeof outline !== 'object') {
    return { minXMm: NaN, minYMm: NaN, maxXMm: NaN, maxYMm: NaN };
  }
  const rec = outline as Record<string, unknown>;
  const hasMinMax =
    typeof rec.minXMm === 'number' &&
    typeof rec.minYMm === 'number' &&
    typeof rec.maxXMm === 'number' &&
    typeof rec.maxYMm === 'number';
  if (hasMinMax) {
    return {
      minXMm: rec.minXMm as number,
      minYMm: rec.minYMm as number,
      maxXMm: rec.maxXMm as number,
      maxYMm: rec.maxYMm as number,
    };
  }
  const hasWidthHeight = typeof rec.widthMm === 'number' && typeof rec.heightMm === 'number';
  if (hasWidthHeight) {
    const minXMm = typeof rec.minXMm === 'number' ? rec.minXMm : 0;
    const minYMm = typeof rec.minYMm === 'number' ? rec.minYMm : 0;
    const maxXMm = typeof rec.maxXMm === 'number' ? rec.maxXMm : minXMm + (rec.widthMm as number);
    const maxYMm = typeof rec.maxYMm === 'number' ? rec.maxYMm : minYMm + (rec.heightMm as number);
    return { minXMm, minYMm, maxXMm, maxYMm };
  }
  if (typeof rec.x === 'number' && typeof rec.y === 'number' && typeof rec.w === 'number' && typeof rec.h === 'number') {
    return {
      minXMm: rec.x,
      minYMm: rec.y,
      maxXMm: rec.x + rec.w,
      maxYMm: rec.y + rec.h,
    };
  }
  return { minXMm: NaN, minYMm: NaN, maxXMm: NaN, maxYMm: NaN };
}

// ============================================================================
// Mutually Exclusive Partition & Hard Boundary Validator
// ============================================================================

export interface BoardRefInfo {
  ref: string;
  dnp?: boolean;
  widthMm?: number;
  heightMm?: number;
  areaMm2?: number;
  footprint?: string;
  isToroid?: boolean;
}

export interface PartitionValidationOptions {
  /** Minimum clearance gap (mm) required between any two module regionBoxes. Default: 0. */
  minModuleGapMm?: number;
  /** Minimum inset margin (mm) from the board outline. Default: 0. */
  boardEdgeMarginMm?: number;
  /** Default density safety factor (regionArea >= sum(footprintArea) * factor). Default: 1.6. */
  densitySafetyFactor?: number;
  /** Optional override safety factor specifically for toroid/large-magnetic parts. Defaults to densitySafetyFactor. */
  toroidDensityFactor?: number;
  /** Optional external footprint areas (mm²) keyed by component ref (case-insensitive). */
  footprintAreasMm2?: Record<string, number> | Map<string, number>;
  /** Optional explicit board-level DNP refs when allBoardRefs is supplied as plain string[]. */
  boardDnpRefs?: Iterable<string>;
  /** Optional PCB netlist to verify boundaryPorts net existence and module ownership (P2-07). */
  pcbNets?: ReadonlyArray<PcbNetInput>;
  /** Optional PCB parts (with pins) to verify boundaryPorts net connectivity (P2-07). */
  pcbParts?: ReadonlyArray<PcbPartInput>;
}

export type PartitionIssueCode =
  | 'invalid_board_outline'
  | 'missing_board_baseline'
  | 'empty_work_orders'
  | 'duplicate_board_ref'
  | 'empty_module_refs'
  | 'duplicate_module_id'
  | 'invalid_region_box'
  | 'invalid_boundary_port'
  | 'invalid_port_signal_class'
  | 'duplicate_ref_in_module'
  | 'duplicate_ref_ownership'
  | 'dnp_ref_in_active_refs'
  | 'active_part_marked_dnp'
  | 'missing_board_ref'
  | 'unknown_ref_in_order'
  | 'subunit_ref_outside_module'
  | 'subunit_ref_duplicate'
  | 'region_overlap'
  | 'region_clearance_violation'
  | 'region_out_of_board'
  | 'region_area_insufficient'
  | 'part_exceeds_region_dimensions';

export interface PartitionValidationIssue {
  code: PartitionIssueCode;
  severity: 'error' | 'warning';
  moduleIds: string[];
  refs?: string[];
  message: string;
  details?: Record<string, number | string | boolean>;
}

export interface ModuleAreaBudget {
  moduleId: string;
  activePartCount: number;
  dnpPartCount: number;
  regionWidthMm: number;
  regionHeightMm: number;
  regionAreaMm2: number;
  footprintAreaMm2: number;
  densityFactor: number;
  requiredAreaMm2: number;
  utilizationRatio: number;
  fitsAreaBudget: boolean;
}

export interface WorkOrderPartitionReport {
  valid: boolean;
  status: ReconcileStatus;
  issues: PartitionValidationIssue[];
  missingRefs: string[];
  duplicateRefs: Array<{ ref: string; moduleIds: string[] }>;
  duplicateBoardRefs: string[];
  unknownRefs: Array<{ ref: string; moduleId: string }>;
  overlappingPairs: Array<{
    moduleA: string;
    moduleB: string;
    actualGapMm: number;
    requiredGapMm: number;
  }>;
  outOfBoardModules: string[];
  undersizedModules: string[];
  moduleBudgets: ModuleAreaBudget[];
  stats: {
    totalBoardRefs: number;
    activeBoardRefs: number;
    dnpBoardRefs: number;
    assignedActiveRefs: number;
    coverageRatio: number;
    moduleCount: number;
  };
}

const VALID_EDGES = new Set<BoundaryEdge>(['N', 'S', 'E', 'W']);
const VALID_DIRECTIONS = new Set<BoundaryDirection>(['in', 'out', 'bi']);
export const VALID_WORK_ORDER_SIGNAL_CLASSES: ReadonlySet<string> = new Set<string>([
  ...PcbSignalClassSchema.options,
  'rf',
]);

function lookupAreaMap(
  areas: PartitionValidationOptions['footprintAreasMm2'],
  normRef: string,
): number | undefined {
  if (!areas) return undefined;
  if (areas instanceof Map) {
    if (areas.has(normRef)) return areas.get(normRef);
    for (const [k, v] of areas.entries()) {
      if (normalizeRef(k) === normRef) return v;
    }
    return undefined;
  }
  if (normRef in areas) return areas[normRef];
  for (const [k, v] of Object.entries(areas)) {
    if (normalizeRef(k) === normRef) return v;
  }
  return undefined;
}

function partAreaMm2(info: BoardRefInfo | undefined, mapArea: number | undefined): number {
  if (info?.areaMm2 !== undefined && Number.isFinite(info.areaMm2) && info.areaMm2 > 0) {
    return info.areaMm2;
  }
  if (
    info?.widthMm !== undefined &&
    info?.heightMm !== undefined &&
    Number.isFinite(info.widthMm) &&
    Number.isFinite(info.heightMm) &&
    info.widthMm > 0 &&
    info.heightMm > 0
  ) {
    return info.widthMm * info.heightMm;
  }
  if (mapArea !== undefined && Number.isFinite(mapArea) && mapArea > 0) {
    return mapArea;
  }
  return 0;
}

/**
 * V4 Hard Partition & Boundary Validator.
 * Enforces:
 * 1. 100% coverage of all non-DNP board components (no missing parts).
 * 2. Strict mutual exclusion of `refs` across all work orders (0 duplicate ownership).
 * 3. Strict zero-overlap (and optional minimum gap) between every pair of `regionBox`.
 * 4. Every `regionBox` strictly inside `boardOutline` (respecting optional edge margin).
 * 5. Every `regionBox` area >= sum(real footprint area) * density safety factor, and fits every single part's dimensions.
 */
export function validateWorkOrderPartition(
  orders: ReadonlyArray<ModuleWorkOrder>,
  allBoardRefs: ReadonlyArray<string | BoardRefInfo>,
  boardOutline: RegionBoxMm | BoardOutlineInput,
  options: PartitionValidationOptions = {},
): WorkOrderPartitionReport {
  const minModuleGapMm = options.minModuleGapMm ?? 0;
  const boardEdgeMarginMm = options.boardEdgeMarginMm ?? 0;
  const baseDensityFactor = options.densitySafetyFactor ?? 1.6;
  const toroidDensityFactor = options.toroidDensityFactor ?? baseDensityFactor;
  const board = resolveBoardOutline(boardOutline);

  const issues: PartitionValidationIssue[] = [];
  const boardInfoByRef = new Map<string, BoardRefInfo>();
  const boardDisplayRef = new Map<string, string>();
  const explicitBoardDnp = new Set<string>();
  const explicitBoardActive = new Set<string>();
  const duplicateBoardRefs: string[] = [];
  let missingBaseline = false;

  const validBoardOutline = isValidRegionBox(board);
  if (!validBoardOutline) {
    issues.push({
      code: 'invalid_board_outline',
      severity: 'error',
      moduleIds: [],
      message: '板框 boardOutline 无效（必须包含有限数值且宽、高均严格大于 0）',
    });
  }

  if (!Array.isArray(orders) || orders.length === 0) {
    issues.push({
      code: 'empty_work_orders',
      severity: 'error',
      moduleIds: [],
      message: 'workOrders 为空，至少需要 1 份有效模块工单',
    });
  }

  if (options.boardDnpRefs) {
    for (const r of options.boardDnpRefs) {
      const nr = normalizeRef(r);
      if (nr) explicitBoardDnp.add(nr);
    }
  }

  if (!Array.isArray(allBoardRefs) || allBoardRefs.length === 0) {
    missingBaseline = true;
    issues.push({
      code: 'missing_board_baseline',
      severity: 'error',
      moduleIds: [],
      message: '缺少全板基准器件清单 boardRefs（空基线禁止返回 valid=true）',
    });
  } else {
    for (const item of allBoardRefs) {
      const info: BoardRefInfo = typeof item === 'string' ? { ref: item } : item;
      const nr = normalizeRef(info?.ref ?? '');
      if (!nr) continue;
      if (boardInfoByRef.has(nr)) {
        if (!duplicateBoardRefs.includes(info.ref.trim())) {
          duplicateBoardRefs.push(info.ref.trim());
        }
        issues.push({
          code: 'duplicate_board_ref',
          severity: 'error',
          moduleIds: [],
          refs: [info.ref.trim()],
          message: `全板基准清单 boardRefs 中存在重复位号 ${info.ref.trim()}，建索引前拒绝覆盖`,
        });
        continue;
      }
      boardInfoByRef.set(nr, info);
      boardDisplayRef.set(nr, info.ref.trim());
      if (info.dnp === true) {
        explicitBoardDnp.add(nr);
      } else if (info.dnp === false) {
        explicitBoardActive.add(nr);
      }
    }
    if (boardInfoByRef.size === 0) {
      missingBaseline = true;
      issues.push({
        code: 'missing_board_baseline',
        severity: 'error',
        moduleIds: [],
        message: 'boardRefs 中未包含任何有效位号（空基线禁止返回 valid=true）',
      });
    }
  }

  // Optional PCB netlist index for boundaryPorts validation (P2-07)
  const netToRefsUpper = new Map<string, Set<string>>();
  const hasNetlistBaseline = Boolean(
    (options.pcbNets && options.pcbNets.length > 0) ||
    (options.pcbParts && options.pcbParts.some((p) => (p.pins?.length ?? 0) > 0)),
  );
  if (hasNetlistBaseline) {
    for (const p of options.pcbParts ?? []) {
      const nr = normalizeRef(p.ref);
      if (!nr || !p.pins) continue;
      for (const pin of p.pins) {
        const netU = normalizeNet(pin.net).toUpperCase();
        if (!netU) continue;
        const set = netToRefsUpper.get(netU) ?? new Set<string>();
        set.add(nr);
        netToRefsUpper.set(netU, set);
      }
    }
    for (const netRec of options.pcbNets ?? []) {
      const netU = normalizeNet(netRec.name).toUpperCase();
      if (!netU) continue;
      const set = netToRefsUpper.get(netU) ?? new Set<string>();
      for (const r of netRec.refs ?? []) {
        const nr = normalizeRef(r);
        if (nr) set.add(nr);
      }
      for (const pinTok of netRec.pins ?? []) {
        const nr = normalizeRef(pinTok.split('.')[0] ?? '');
        if (nr) set.add(nr);
      }
      netToRefsUpper.set(netU, set);
    }
  }

  // Track order-declared DNP refs & module IDs & active ref ownership
  const seenModuleIds = new Set<string>();
  const refOwners = new Map<string, string[]>();
  const orderDeclaredDnp = new Set<string>();
  const unknownRefs: Array<{ ref: string; moduleId: string }> = [];
  const outOfBoardModules: string[] = [];
  const undersizedModules: string[] = [];
  const moduleBudgets: ModuleAreaBudget[] = [];

  for (const order of orders) {
    if (seenModuleIds.has(order.moduleId)) {
      issues.push({
        code: 'duplicate_module_id',
        severity: 'error',
        moduleIds: [order.moduleId],
        message: `重复的模块工单 ID: ${order.moduleId}`,
      });
    }
    seenModuleIds.add(order.moduleId);

    // RegionBox geometric validity & board containment
    const box = normalizeRegionBoxMm(order.regionBox as AnyRegionBoxInput);
    const validBox = isValidRegionBox(box);
    if (!validBox) {
      issues.push({
        code: 'invalid_region_box',
        severity: 'error',
        moduleIds: [order.moduleId],
        message: `模块 ${order.moduleId} 的 regionBox 无效（宽或高 <= 0 或含非有限值）`,
      });
    } else if (validBoardOutline) {
      const overLeft = board.minXMm + boardEdgeMarginMm - box.minXMm;
      const overRight = box.maxXMm - (board.maxXMm - boardEdgeMarginMm);
      const overBottom = board.minYMm + boardEdgeMarginMm - box.minYMm;
      const overTop = box.maxYMm - (board.maxYMm - boardEdgeMarginMm);
      if (overLeft > EPS || overRight > EPS || overBottom > EPS || overTop > EPS) {
        outOfBoardModules.push(order.moduleId);
        issues.push({
          code: 'region_out_of_board',
          severity: 'error',
          moduleIds: [order.moduleId],
          message: `模块 ${order.moduleId} 的 regionBox 越出板框边界（边距要求 ${boardEdgeMarginMm} mm）`,
          details: {
            overLeftMm: round3(Math.max(0, overLeft)),
            overRightMm: round3(Math.max(0, overRight)),
            overBottomMm: round3(Math.max(0, overBottom)),
            overTopMm: round3(Math.max(0, overTop)),
          },
        });
      }
    }

    // DNP & active refs checks within this module
    const moduleDnpSet = new Set<string>();
    for (const r of order.dnpRefs ?? []) {
      const nr = normalizeRef(r);
      if (!nr) continue;
      moduleDnpSet.add(nr);
      orderDeclaredDnp.add(nr);
      if (explicitBoardActive.has(nr)) {
        issues.push({
          code: 'active_part_marked_dnp',
          severity: 'error',
          moduleIds: [order.moduleId],
          refs: [r],
          message: `位号 ${r} 在全板清单中明确为装配器件 (dnp=false)，但被模块 ${order.moduleId} 放入 dnpRefs`,
        });
      }
    }

    const seenInModule = new Set<string>();
    for (const r of order.refs ?? []) {
      const nr = normalizeRef(r);
      if (!nr) continue;
      if (seenInModule.has(nr)) {
        issues.push({
          code: 'duplicate_ref_in_module',
          severity: 'error',
          moduleIds: [order.moduleId],
          refs: [r],
          message: `位号 ${r} 在模块 ${order.moduleId} 的 refs 中重复出现`,
        });
        continue;
      }
      seenInModule.add(nr);

      if (moduleDnpSet.has(nr) || explicitBoardDnp.has(nr)) {
        issues.push({
          code: 'dnp_ref_in_active_refs',
          severity: 'error',
          moduleIds: [order.moduleId],
          refs: [r],
          message: `DNP 位号 ${r} 被错误放入模块 ${order.moduleId} 的活跃 refs 白名单`,
        });
      }

      if (boardInfoByRef.size > 0 && !boardInfoByRef.has(nr)) {
        unknownRefs.push({ ref: r, moduleId: order.moduleId });
        issues.push({
          code: 'unknown_ref_in_order',
          severity: 'error',
          moduleIds: [order.moduleId],
          refs: [r],
          message: `模块 ${order.moduleId} 包含板级清单中不存在的位号 ${r}`,
        });
      }

      const owners = refOwners.get(nr) ?? [];
      owners.push(order.moduleId);
      refOwners.set(nr, owners);
    }

    if (seenInModule.size === 0 && moduleDnpSet.size === 0) {
      issues.push({
        code: 'empty_module_refs',
        severity: 'error',
        moduleIds: [order.moduleId],
        message: `模块 ${order.moduleId} 未声明任何位号 (refs 为空)`,
      });
    }

    // Boundary ports strict sanity + signalClass enum + netlist & span verification (P2-07 / V2-P2-05)
    for (const bp of order.boundaryPorts ?? []) {
      const bpNet = normalizeNet(bp?.net ?? '');
      if (
        !bpNet ||
        !VALID_EDGES.has(bp.edge) ||
        !VALID_DIRECTIONS.has(bp.direction)
      ) {
        issues.push({
          code: 'invalid_boundary_port',
          severity: 'error',
          moduleIds: [order.moduleId],
          message: `模块 ${order.moduleId} 存在非法边界端口定义（net='${bp?.net ?? ''}', edge='${bp?.edge ?? ''}', direction='${bp?.direction ?? ''}', signalClass='${bp?.signalClass ?? ''}'）`,
        });
        continue;
      }
      if (
        typeof bp.signalClass !== 'string' ||
        !VALID_WORK_ORDER_SIGNAL_CLASSES.has(bp.signalClass)
      ) {
        issues.push({
          code: 'invalid_port_signal_class',
          severity: 'error',
          moduleIds: [order.moduleId],
          message: `模块 ${order.moduleId} 边界端口 ${bpNet} 的 signalClass='${String(bp?.signalClass ?? '')}' 不在协议白名单枚举 (${Array.from(VALID_WORK_ORDER_SIGNAL_CLASSES).join(', ')}) 中`,
        });
        continue;
      }
      if (bp.preferredSpanMm !== undefined) {
        const span = bp.preferredSpanMm;
        const validSpanNumbers =
          Array.isArray(span) &&
          span.length === 2 &&
          Number.isFinite(span[0]) &&
          Number.isFinite(span[1]) &&
          span[0] <= span[1] + EPS;
        if (!validSpanNumbers) {
          issues.push({
            code: 'invalid_boundary_port',
            severity: 'error',
            moduleIds: [order.moduleId],
            message: `模块 ${order.moduleId} 边界端口 ${bpNet} 的 preferredSpanMm 非法（须为递增有限区间 [start, end]）`,
          });
        } else if (validBox) {
          const edgeLo = bp.edge === 'N' || bp.edge === 'S' ? box.minXMm : box.minYMm;
          const edgeHi = bp.edge === 'N' || bp.edge === 'S' ? box.maxXMm : box.maxYMm;
          if (span[0] < edgeLo - EPS || span[1] > edgeHi + EPS) {
            issues.push({
              code: 'invalid_boundary_port',
              severity: 'error',
              moduleIds: [order.moduleId],
              message: `模块 ${order.moduleId} 边界端口 ${bpNet} 的 preferredSpanMm [${span[0]}, ${span[1]}] 超出 ${bp.edge} 边范围 [${round3(edgeLo)}, ${round3(edgeHi)}]`,
            });
          }
        }
      }
      if (hasNetlistBaseline) {
        const netRefs = netToRefsUpper.get(bpNet.toUpperCase());
        if (!netRefs || netRefs.size === 0) {
          issues.push({
            code: 'invalid_boundary_port',
            severity: 'error',
            moduleIds: [order.moduleId],
            message: `模块 ${order.moduleId} 边界端口声明网络 ${bpNet} 不存在于实板 PCB 网表中`,
          });
        } else {
          let connectedToModule = false;
          for (const nr of seenInModule) {
            if (netRefs.has(nr)) {
              connectedToModule = true;
              break;
            }
          }
          if (!connectedToModule) {
            issues.push({
              code: 'invalid_boundary_port',
              severity: 'error',
              moduleIds: [order.moduleId],
              message: `模块 ${order.moduleId} 边界端口声明网络 ${bpNet} 未连接该模块内任何活动器件`,
            });
          }
        }
      }
    }

    // Sub-unit ownership & mutual exclusion checks within module
    const subUnitOwners = new Map<string, string>();
    for (const su of order.subUnits) {
      for (const r of su.refs) {
        const nr = normalizeRef(r);
        if (!nr) continue;
        if (!seenInModule.has(nr)) {
          issues.push({
            code: 'subunit_ref_outside_module',
            severity: 'error',
            moduleIds: [order.moduleId],
            refs: [r],
            message: `子单元 ${su.unitId} 引用了不在父工单 ${order.moduleId}.refs 中的位号 ${r}`,
          });
        }
        const prevUnit = subUnitOwners.get(nr);
        if (prevUnit && prevUnit !== su.unitId) {
          issues.push({
            code: 'subunit_ref_duplicate',
            severity: 'error',
            moduleIds: [order.moduleId],
            refs: [r],
            message: `位号 ${r} 同时归属于模块 ${order.moduleId} 的多个子单元（${prevUnit} 与 ${su.unitId}）`,
          });
        }
        subUnitOwners.set(nr, su.unitId);
      }
    }

    // Real footprint area & density safety factor budget check
    const rW = validBox ? regionWidthMm(box) : 0;
    const rH = validBox ? regionHeightMm(box) : 0;
    const rArea = rW * rH;
    let totalFootprintArea = 0;
    let totalRequiredArea = 0;

    for (const nr of seenInModule) {
      const info = boardInfoByRef.get(nr);
      const area = partAreaMm2(info, lookupAreaMap(options.footprintAreasMm2, nr));
      totalFootprintArea += area;
      const partFactor =
        order.minDensityFactor ??
        (info?.isToroid ? toroidDensityFactor : baseDensityFactor);
      totalRequiredArea += area * partFactor;

      if (
        validBox &&
        info?.widthMm !== undefined &&
        info?.heightMm !== undefined &&
        info.widthMm > 0 &&
        info.heightMm > 0
      ) {
        const partMin = Math.min(info.widthMm, info.heightMm);
        const partMax = Math.max(info.widthMm, info.heightMm);
        const boxMin = Math.min(rW, rH);
        const boxMax = Math.max(rW, rH);
        if (partMin > boxMin + EPS || partMax > boxMax + EPS) {
          issues.push({
            code: 'part_exceeds_region_dimensions',
            severity: 'error',
            moduleIds: [order.moduleId],
            refs: [info.ref],
            message: `器件 ${info.ref} 封装尺寸 (${round3(info.widthMm)}×${round3(info.heightMm)} mm) 超出模块 ${order.moduleId} 的 regionBox (${round3(rW)}×${round3(rH)} mm)`,
            details: {
              partWidthMm: round3(info.widthMm),
              partHeightMm: round3(info.heightMm),
              regionWidthMm: round3(rW),
              regionHeightMm: round3(rH),
            },
          });
        }
      }
    }

    const effectiveFactor =
      totalFootprintArea > EPS
        ? totalRequiredArea / totalFootprintArea
        : order.minDensityFactor ?? baseDensityFactor;
    const fitsArea = !validBox ? false : rArea + EPS >= totalRequiredArea;

    if (validBox && totalRequiredArea > EPS && !fitsArea) {
      undersizedModules.push(order.moduleId);
      issues.push({
        code: 'region_area_insufficient',
        severity: 'error',
        moduleIds: [order.moduleId],
        message: `模块 ${order.moduleId} 的 regionBox 面积 (${round3(rArea)} mm²) 小于内部真实封装总面积 (${round3(totalFootprintArea)} mm²) × 密度安全系数 (${round3(effectiveFactor)}) = ${round3(totalRequiredArea)} mm²`,
        details: {
          regionAreaMm2: round3(rArea),
          footprintAreaMm2: round3(totalFootprintArea),
          densityFactor: round3(effectiveFactor),
          requiredAreaMm2: round3(totalRequiredArea),
          deficitAreaMm2: round3(totalRequiredArea - rArea),
        },
      });
    }

    moduleBudgets.push({
      moduleId: order.moduleId,
      activePartCount: seenInModule.size,
      dnpPartCount: moduleDnpSet.size,
      regionWidthMm: round3(rW),
      regionHeightMm: round3(rH),
      regionAreaMm2: round3(rArea),
      footprintAreaMm2: round3(totalFootprintArea),
      densityFactor: round3(effectiveFactor),
      requiredAreaMm2: round3(totalRequiredArea),
      utilizationRatio: rArea > EPS ? round3(totalFootprintArea / rArea) : 0,
      fitsAreaBudget: fitsArea,
    });
  }

  // Cross-module mutual exclusion check
  const duplicateRefs: Array<{ ref: string; moduleIds: string[] }> = [];
  for (const [nr, owners] of refOwners.entries()) {
    if (owners.length > 1) {
      const disp = boardDisplayRef.get(nr) ?? nr;
      duplicateRefs.push({ ref: disp, moduleIds: owners });
      issues.push({
        code: 'duplicate_ref_ownership',
        severity: 'error',
        moduleIds: owners,
        refs: [disp],
        message: `位号 ${disp} 发生跨模块重复归属：同时出现在 ${owners.join(', ')}`,
      });
    }
  }

  // 100% coverage of all active (non-DNP) board refs
  const effectiveDnpSet = new Set<string>([...explicitBoardDnp]);
  for (const nr of orderDeclaredDnp) {
    if (!explicitBoardActive.has(nr)) {
      effectiveDnpSet.add(nr);
    }
  }

  const missingRefs: string[] = [];
  let activeBoardCount = 0;
  let dnpBoardCount = 0;

  for (const [nr] of boardInfoByRef.entries()) {
    if (effectiveDnpSet.has(nr)) {
      dnpBoardCount++;
      continue;
    }
    activeBoardCount++;
    if (!refOwners.has(nr)) {
      const disp = boardDisplayRef.get(nr) ?? nr;
      missingRefs.push(disp);
      issues.push({
        code: 'missing_board_ref',
        severity: 'error',
        moduleIds: [],
        refs: [disp],
        message: `全板非 DNP 器件 ${disp} 未被任何模块工单认领（漏件）`,
      });
    }
  }

  // Pairwise zero-overlap & minimum gap checks across all module regionBoxes
  const overlappingPairs: WorkOrderPartitionReport['overlappingPairs'] = [];
  for (let i = 0; i < orders.length; i++) {
    const a = orders[i];
    const boxA = normalizeRegionBoxMm(a.regionBox as AnyRegionBoxInput);
    if (!isValidRegionBox(boxA)) continue;
    for (let j = i + 1; j < orders.length; j++) {
      const b = orders[j];
      const boxB = normalizeRegionBoxMm(b.regionBox as AnyRegionBoxInput);
      if (!isValidRegionBox(boxB)) continue;
      const gap = signedBoxGapMm(boxA, boxB);
      if (gap < minModuleGapMm - EPS) {
        overlappingPairs.push({
          moduleA: a.moduleId,
          moduleB: b.moduleId,
          actualGapMm: round3(gap),
          requiredGapMm: round3(minModuleGapMm),
        });
        const isTrueOverlap = gap < -EPS;
        issues.push({
          code: isTrueOverlap ? 'region_overlap' : 'region_clearance_violation',
          severity: 'error',
          moduleIds: [a.moduleId, b.moduleId],
          message: isTrueOverlap
            ? `模块 ${a.moduleId} 与 ${b.moduleId} 的 regionBox 发生物理重叠（重叠深度 ${round3(-gap)} mm）`
            : `模块 ${a.moduleId} 与 ${b.moduleId} 的 regionBox 间距 (${round3(gap)} mm) 小于要求间隙 (${round3(minModuleGapMm)} mm)`,
          details: {
            actualGapMm: round3(gap),
            requiredGapMm: round3(minModuleGapMm),
          },
        });
      }
    }
  }

  const assignedActiveRefs = [...refOwners.keys()].filter(
    (nr) => !effectiveDnpSet.has(nr) && (boardInfoByRef.size === 0 || boardInfoByRef.has(nr)),
  ).length;
  const coverageRatio =
    activeBoardCount > 0 ? round3(assignedActiveRefs / activeBoardCount) : 0;

  const hasErrors = issues.some((it) => it.severity === 'error');
  const status: ReconcileStatus = missingBaseline
    ? 'no_baseline'
    : hasErrors
      ? 'failed'
      : 'passed';

  return {
    valid: !hasErrors,
    status,
    issues,
    missingRefs,
    duplicateRefs,
    duplicateBoardRefs,
    unknownRefs,
    overlappingPairs,
    outOfBoardModules,
    undersizedModules,
    moduleBudgets,
    stats: {
      totalBoardRefs: boardInfoByRef.size,
      activeBoardRefs: activeBoardCount,
      dnpBoardRefs: dnpBoardCount,
      assignedActiveRefs,
      coverageRatio,
      moduleCount: orders.length,
    },
  };
}

// ============================================================================
// 1-Second Deterministic SCH -> PCB Reconciler (Zero LLM Dependency)
// ============================================================================

export interface BriefPartExpectation {
  ref: string;
  expectedPackage?: string;
  expectedValue?: string;
  dnp?: boolean;
  expectedNets?: string[];
  role?: string;
}

export interface BriefModuleInput {
  moduleId: string;
  name?: string;
  refs: string[];
  dnpRefs?: string[];
  parts?: BriefPartExpectation[];
  expectedNets?: string[];
  powerDomains?: string[];
  isolationDomain?: string;
}

export interface PcbPinInput {
  number: string;
  net: string;
}

export interface PcbPartInput {
  ref: string;
  footprint?: string;
  name?: string;
  addIntoBom?: boolean;
  dnp?: boolean;
  pins?: PcbPinInput[];
  widthMm?: number;
  heightMm?: number;
}

export interface PcbNetInput {
  name: string;
  pins?: string[];
  refs?: string[];
}

export interface ReconcileOptions {
  /** Whether a PCB part with undefined addIntoBom & undefined dnp is treated as populated (default: true). */
  treatUnknownBomAsPopulated?: boolean;
  /** Whether package mismatches block floorplan readiness (default: false -> warning unless major size-class clash). */
  strictFootprintMatch?: boolean;
}

export interface FootprintMismatchItem {
  ref: string;
  moduleId: string;
  expectedPackage: string;
  actualFootprint: string;
  severity: 'blocker' | 'warning';
  reason: string;
}

export interface NetDriftItem {
  kind: 'missing_net' | 'renamed_net_suspected' | 'part_net_drift' | 'unexpected_power_domain';
  severity: 'blocker' | 'warning';
  moduleId: string;
  expectedNet?: string;
  actualNets?: string[];
  ref?: string;
  suspectedReplacement?: string;
  reason: string;
}

export interface DnpConflictItem {
  kind:
    | 'dnp_populated_in_pcb'
    | 'active_marked_dnp_in_pcb'
    | 'power_domain_short_risk'
    | 'unconfirmed_dnp_bom_flag';
  severity: 'blocker' | 'warning';
  ref: string;
  moduleId?: string;
  rails?: string[];
  reason: string;
}

export interface ReconcileQuestion {
  id: string;
  category:
    | 'missing_baseline'
    | 'duplicate_pcb_ref'
    | 'missing_ref'
    | 'unassigned_ref'
    | 'duplicate_brief_ref'
    | 'footprint_mismatch'
    | 'net_drift'
    | 'dnp_conflict'
    | 'power_short_risk';
  severity: 'blocker' | 'warning';
  targetRefs: string[];
  nets?: string[];
  question: string;
  suggestedActions: string[];
}

export interface BriefReconcileReport {
  readyForFloorplan: boolean;
  status: ReconcileStatus;
  blockerCount: number;
  warningCount: number;
  missingRefs: Array<{ ref: string; moduleId: string }>;
  unassignedRefs: Array<{ ref: string; footprint?: string; nets: string[] }>;
  duplicateBriefRefs: Array<{ ref: string; moduleIds: string[] }>;
  duplicatePcbRefs: Array<{ ref: string; count: number }>;
  footprintMismatches: FootprintMismatchItem[];
  netDrifts: NetDriftItem[];
  dnpConflicts: DnpConflictItem[];
  questions: ReconcileQuestion[];
  stats: {
    briefModuleCount: number;
    briefActiveRefCount: number;
    briefDnpRefCount: number;
    pcbPartCount: number;
    pcbNetCount: number;
    matchedActiveRefCount: number;
  };
}

const IMPERIAL_SMD_RE = /\b(0201|0402|0603|0805|1206|1210|1812|2010|2512)\b/;
const TOROID_PKG_RE = /(?:toroid|t\d+-\d+|ft\d+-\d+)/i;
const IC_FAMILY_RE = /\b(TSSOP|SSOP|SOIC|SOP|MSOP|QFN|DFN|LQFP|TQFP|QFP|BGA|SOT-?23|SOT-?223|SC-?70|DIP|TO-?\d+)\b/i;

function normalizePkgToken(raw: string): string {
  return raw.trim().toUpperCase().replace(/[\s_]+/g, '-');
}

function classifyPackageMismatch(
  expectedRaw: string,
  actualRaw: string,
): { matched: boolean; major: boolean; reason: string } {
  const exp = normalizePkgToken(expectedRaw);
  const act = normalizePkgToken(actualRaw);
  if (!exp || !act) return { matched: true, major: false, reason: '' };
  if (exp === act || act.includes(exp) || exp.includes(act)) {
    return { matched: true, major: false, reason: '' };
  }

  // Toroid vs non-toroid is a major macro-area mismatch!
  const expToroid = TOROID_PKG_RE.test(exp);
  const actToroid = TOROID_PKG_RE.test(act);
  if (expToroid !== actToroid) {
    return {
      matched: false,
      major: true,
      reason: `期望封装 ${expectedRaw} 与 PCB 实际封装 ${actualRaw} 存在磁环/非磁环跨级不匹配`,
    };
  }
  if (expToroid && actToroid) {
    const expCore = exp.match(/(?:T|FT)\d+-\d+/i)?.[0]?.toUpperCase();
    const actCore = act.match(/(?:T|FT)\d+-\d+/i)?.[0]?.toUpperCase();
    if (expCore && actCore && expCore === actCore) {
      return { matched: true, major: false, reason: '' };
    }
    return {
      matched: false,
      major: true,
      reason: `磁环型号不一致：期望 ${expectedRaw}，PCB 实际为 ${actualRaw}`,
    };
  }

  // Imperial SMD size codes (0402, 0603, 0805, 1206...)
  const expSmd = exp.replace(/^[RCL](?=\d{4}\b)/, '').match(IMPERIAL_SMD_RE)?.[1];
  const actSmd = act.replace(/^[RCL](?=\d{4}\b)/, '').match(IMPERIAL_SMD_RE)?.[1];
  if (expSmd && actSmd) {
    if (expSmd === actSmd) return { matched: true, major: false, reason: '' };
    return {
      matched: false,
      major: true,
      reason: `贴片尺寸封装不一致：期望 ${expSmd} (${expectedRaw})，PCB 实际为 ${actSmd} (${actualRaw})`,
    };
  }

  // IC package family + pin count (e.g. TSSOP-16 vs SOIC-16 or TSSOP-14)
  const expFam = exp.match(IC_FAMILY_RE)?.[1]?.replace(/-/g, '');
  const actFam = act.match(IC_FAMILY_RE)?.[1]?.replace(/-/g, '');
  if (expFam && actFam) {
    const expPins = exp.match(/(?:TSSOP|SSOP|SOIC|SOP|MSOP|QFN|DFN|LQFP|TQFP|QFP|BGA|DIP)-?(\d+)/i)?.[1];
    const actPins = act.match(/(?:TSSOP|SSOP|SOIC|SOP|MSOP|QFN|DFN|LQFP|TQFP|QFP|BGA|DIP)-?(\d+)/i)?.[1];
    if (expFam === actFam && (!expPins || !actPins || expPins === actPins)) {
      return { matched: true, major: false, reason: '' };
    }
    return {
      matched: false,
      major: true,
      reason: `IC 封装族或脚数不一致：期望 ${expectedRaw}，PCB 实际为 ${actualRaw}`,
    };
  }

  return {
    matched: false,
    major: false,
    reason: `封装名称不一致：期望 ${expectedRaw}，PCB 实际为 ${actualRaw}`,
  };
}

function isPcbPartDnp(part: PcbPartInput): boolean {
  return part.dnp === true || part.addIntoBom === false;
}

function isPcbPartExplicitlyFitted(part: PcbPartInput): boolean {
  return part.dnp === false || part.addIntoBom === true;
}

function collectPartNets(part: PcbPartInput, netIndexByRef: Map<string, Set<string>>): string[] {
  const out = new Set<string>();
  if (part.pins) {
    for (const p of part.pins) {
      const n = normalizeNet(p.net);
      if (n) out.add(n);
    }
  }
  const extra = netIndexByRef.get(normalizeRef(part.ref));
  if (extra) {
    for (const n of extra) out.add(n);
  }
  return [...out];
}

/**
 * Deterministic 1-second SCH -> PCB reconciliation (zero LLM calls).
 * Compares `pcb-brief` modules against the real converted PCB parts and netlist,
 * catching missing designators, unassigned new parts, footprint mismatches, net drift,
 * and DNP / cross-power-domain short-circuit risks (e.g., A5V <-> A3V3 compatible jumper).
 */
export function reconcileBriefVsPcb(
  briefModules: ReadonlyArray<BriefModuleInput>,
  pcbParts: ReadonlyArray<PcbPartInput>,
  pcbNets: ReadonlyArray<PcbNetInput> = [],
  options: ReconcileOptions = {},
): BriefReconcileReport {
  const treatUnknownBomAsPopulated = options.treatUnknownBomAsPopulated ?? true;
  const strictFootprintMatch = options.strictFootprintMatch ?? false;

  // 1. Build deterministic PCB indexes & reject duplicate PCB designators before indexing (P1-15)
  const pcbPartByRef = new Map<string, PcbPartInput>();
  const pcbRefCounts = new Map<string, { display: string; count: number }>();
  const pcbNetRefs = new Map<string, Set<string>>();
  const pcbRefNets = new Map<string, Set<string>>();

  for (const part of pcbParts ?? []) {
    const nr = normalizeRef(part?.ref ?? '');
    if (!nr) continue;
    const prevCount = pcbRefCounts.get(nr);
    if (prevCount) {
      prevCount.count += 1;
      continue; // Never silently overwrite existing PCB part entry!
    }
    pcbRefCounts.set(nr, { display: part.ref.trim(), count: 1 });
    pcbPartByRef.set(nr, part);
    if (part.pins) {
      for (const pin of part.pins) {
        const net = normalizeNet(pin.net);
        if (!net) continue;
        const rSet = pcbNetRefs.get(net) ?? new Set<string>();
        rSet.add(nr);
        pcbNetRefs.set(net, rSet);

        const nSet = pcbRefNets.get(nr) ?? new Set<string>();
        nSet.add(net);
        pcbRefNets.set(nr, nSet);
      }
    }
  }

  for (const netRec of pcbNets) {
    const net = normalizeNet(netRec.name);
    if (!net) continue;
    const rSet = pcbNetRefs.get(net) ?? new Set<string>();
    if (netRec.refs) {
      for (const r of netRec.refs) {
        const nr = normalizeRef(r);
        if (!nr) continue;
        rSet.add(nr);
        const nSet = pcbRefNets.get(nr) ?? new Set<string>();
        nSet.add(net);
        pcbRefNets.set(nr, nSet);
      }
    }
    if (netRec.pins) {
      for (const p of netRec.pins) {
        const refToken = p.split('.')[0];
        const nr = normalizeRef(refToken);
        if (!nr) continue;
        rSet.add(nr);
        const nSet = pcbRefNets.get(nr) ?? new Set<string>();
        nSet.add(net);
        pcbRefNets.set(nr, nSet);
      }
    }
    pcbNetRefs.set(net, rSet);
  }

  // Case-insensitive net lookup table for drift analysis
  const pcbNetLowerToCanonical = new Map<string, string>();
  for (const netName of pcbNetRefs.keys()) {
    pcbNetLowerToCanonical.set(netName.toUpperCase(), netName);
  }

  // 2. Index brief expectations
  const briefActiveOwners = new Map<string, string[]>();
  const briefDnpOwners = new Map<string, string[]>();
  const briefPartExpectations = new Map<string, { moduleId: string; spec: BriefPartExpectation }>();
  const displayRefByNorm = new Map<string, string>();

  const normalizedBriefModules: BriefModuleInput[] = (Array.isArray(briefModules) ? briefModules : [])
    .filter((m): m is BriefModuleInput => Boolean(m && typeof m === 'object'))
    .map((rawMod) => {
      const rec = rawMod as unknown as Record<string, unknown>;
      const moduleId = String(rawMod.moduleId ?? rec.id ?? '').trim() || 'unnamed';
      const refsSrc = Array.isArray(rawMod.refs)
        ? rawMod.refs
        : Array.isArray(rec.anchor_refs)
          ? (rec.anchor_refs as unknown[])
          : [];
      const dnpSrc = Array.isArray(rawMod.dnpRefs)
        ? rawMod.dnpRefs
        : Array.isArray(rec.dnp_refs)
          ? (rec.dnp_refs as unknown[])
          : [];
      const powerSrc = Array.isArray(rawMod.powerDomains)
        ? rawMod.powerDomains
        : Array.isArray(rec.power_domains)
          ? (rec.power_domains as unknown[])
          : undefined;
      return {
        ...rawMod,
        moduleId,
        refs: refsSrc.filter((x): x is string => typeof x === 'string'),
        dnpRefs: dnpSrc.filter((x): x is string => typeof x === 'string'),
        ...(powerSrc ? { powerDomains: powerSrc.filter((x): x is string => typeof x === 'string') } : {}),
      };
    });

  for (const mod of normalizedBriefModules) {
    for (const r of mod.refs) {
      const nr = normalizeRef(r);
      if (!nr) continue;
      displayRefByNorm.set(nr, r.trim());
      const list = briefActiveOwners.get(nr) ?? [];
      if (!list.includes(mod.moduleId)) list.push(mod.moduleId);
      briefActiveOwners.set(nr, list);
    }
    for (const r of mod.dnpRefs ?? []) {
      const nr = normalizeRef(r);
      if (!nr) continue;
      displayRefByNorm.set(nr, r.trim());
      const list = briefDnpOwners.get(nr) ?? [];
      if (!list.includes(mod.moduleId)) list.push(mod.moduleId);
      briefDnpOwners.set(nr, list);
    }
    for (const spec of Array.isArray(mod.parts) ? mod.parts : []) {
      if (!spec || typeof spec.ref !== 'string') continue;
      const nr = normalizeRef(spec.ref);
      if (!nr) continue;
      displayRefByNorm.set(nr, spec.ref.trim());
      briefPartExpectations.set(nr, { moduleId: mod.moduleId, spec });
      if (spec.dnp === true) {
        const list = briefDnpOwners.get(nr) ?? [];
        if (!list.includes(mod.moduleId)) list.push(mod.moduleId);
        briefDnpOwners.set(nr, list);
      } else if (!briefActiveOwners.has(nr) && !briefDnpOwners.has(nr)) {
        briefActiveOwners.set(nr, [mod.moduleId]);
      }
    }
  }

  const missingRefs: BriefReconcileReport['missingRefs'] = [];
  const unassignedRefs: BriefReconcileReport['unassignedRefs'] = [];
  const duplicateBriefRefs: BriefReconcileReport['duplicateBriefRefs'] = [];
  const duplicatePcbRefs: BriefReconcileReport['duplicatePcbRefs'] = [];
  const footprintMismatches: FootprintMismatchItem[] = [];
  const netDrifts: NetDriftItem[] = [];
  const dnpConflicts: DnpConflictItem[] = [];
  const questions: ReconcileQuestion[] = [];
  let qSeq = 1;
  const pushQuestion = (q: Omit<ReconcileQuestion, 'id'>) => {
    questions.push({ id: `Q${qSeq++}`, ...q });
  };

  // Baseline completeness gate (P1-15): empty briefModules, zero brief refs, or empty pcbParts cannot pass!
  const missingBaselineReasons: string[] = [];
  if (!Array.isArray(briefModules) || briefModules.length === 0) {
    missingBaselineReasons.push('briefModules 为空');
  } else if (briefActiveOwners.size === 0 && briefDnpOwners.size === 0) {
    missingBaselineReasons.push('briefModules 中无任何有效位号');
  }
  if (!Array.isArray(pcbParts) || pcbPartByRef.size === 0) {
    missingBaselineReasons.push('pcbParts 基准为空');
  }
  if (missingBaselineReasons.length > 0) {
    pushQuestion({
      category: 'missing_baseline',
      severity: 'blocker',
      targetRefs: [],
      question: `对账缺少完整基准输入（${missingBaselineReasons.join('；')}），禁止放行宏观布局。`,
      suggestedActions: ['补充完整的 pcb-brief 模块清单与实板 PCB 器件清单后重新对账'],
    });
  }

  for (const [, rec] of pcbRefCounts.entries()) {
    if (rec.count > 1) {
      duplicatePcbRefs.push({ ref: rec.display, count: rec.count });
      pushQuestion({
        category: 'duplicate_pcb_ref',
        severity: 'blocker',
        targetRefs: [rec.display],
        question: `PCB 器件清单中出现重复位号 ${rec.display}（共 ${rec.count} 次），建索引前已拒绝覆盖，请先在 PCB 中修正重复位号。`,
        suggestedActions: [`在 PCB 中重新编号消除重复位号 ${rec.display}`],
      });
    }
  }

  // 3. Duplicate ownership in brief
  for (const [nr, owners] of briefActiveOwners.entries()) {
    if (owners.length > 1) {
      const ref = displayRefByNorm.get(nr) ?? nr;
      duplicateBriefRefs.push({ ref, moduleIds: owners });
      pushQuestion({
        category: 'duplicate_brief_ref',
        severity: 'blocker',
        targetRefs: [ref],
        question: `位号 ${ref} 在 pcb-brief 中被同时分配给了多个模块 (${owners.join(', ')})，请确认唯一归属模块。`,
        suggestedActions: owners.map((m) => `归属到 ${m}`),
      });
    }
  }

  // 4. Missing active refs + DNP vs PCB population consistency
  let matchedActiveRefCount = 0;

  for (const [nr, owners] of briefActiveOwners.entries()) {
    const ref = displayRefByNorm.get(nr) ?? nr;
    const moduleId = owners[0];
    const pcbPart = pcbPartByRef.get(nr);
    if (!pcbPart) {
      missingRefs.push({ ref, moduleId });
      pushQuestion({
        category: 'missing_ref',
        severity: 'blocker',
        targetRefs: [ref],
        question: `pcb-brief 模块 ${moduleId} 期望装配位号 ${ref}，但转出的 PCB 中未找到该器件。它是否已被删除、重命名或改为 DNP？`,
        suggestedActions: [
          `确认 ${ref} 已删除并从 ${moduleId} 移除`,
          `补充 ${ref} 到原理图并重新转 PCB`,
          `将 ${ref} 标记为 DNP`,
        ],
      });
      continue;
    }

    matchedActiveRefCount++;

    if (isPcbPartDnp(pcbPart)) {
      dnpConflicts.push({
        kind: 'active_marked_dnp_in_pcb',
        severity: 'blocker',
        ref,
        moduleId,
        reason: `brief 将 ${ref} 归为模块 ${moduleId} 的装配器件，但 PCB 中该件标记为 DNP (addIntoBom=false)`,
      });
      pushQuestion({
        category: 'dnp_conflict',
        severity: 'blocker',
        targetRefs: [ref],
        question: `位号 ${ref} 在 pcb-brief 中为装配器件，但 PCB 中标记为不入 BOM (DNP)，请确认是否需要装配。`,
        suggestedActions: [
          `在 PCB 中恢复 ${ref} 入 BOM（装配）`,
          `将 ${ref} 移入 ${moduleId}.dnpRefs`,
        ],
      });
    }
  }

  // 5. Check brief DNP refs against PCB population & power-domain short risk
  const powerShortFlagged = new Set<string>();

  for (const [nr, owners] of briefDnpOwners.entries()) {
    const ref = displayRefByNorm.get(nr) ?? nr;
    const moduleId = owners[0];
    const pcbPart = pcbPartByRef.get(nr);
    if (!pcbPart) continue; // DNP omitted from PCB is clean!

    const partNets = collectPartNets(pcbPart, pcbRefNets);
    const powerRails = [...new Set(partNets.filter(isPowerRailNet))];

    if (isPcbPartExplicitlyFitted(pcbPart)) {
      dnpConflicts.push({
        kind: 'dnp_populated_in_pcb',
        severity: 'blocker',
        ref,
        moduleId,
        ...(powerRails.length >= 2 ? { rails: powerRails } : {}),
        reason: `brief 已将 ${ref} 标为 DNP 兼容件，但 PCB 仍将其设为入 BOM 装配状态 (addIntoBom=true)`,
      });
      pushQuestion({
        category: 'dnp_conflict',
        severity: 'blocker',
        targetRefs: [ref],
        ...(powerRails.length ? { nets: powerRails } : {}),
        question: `兼容/DNP 位号 ${ref}（模块 ${moduleId}）在 PCB 中仍处于装配状态，是否应设为不入 BOM (DNP) 以防误焊？`,
        suggestedActions: [
          `将 PCB 中 ${ref} 设为 addIntoBom=false (DNP)`,
          `确认 ${ref} 本次需要实际装配并移出 dnpRefs`,
        ],
      });
    } else if (!isPcbPartDnp(pcbPart) && treatUnknownBomAsPopulated) {
      dnpConflicts.push({
        kind: 'unconfirmed_dnp_bom_flag',
        severity: powerRails.length >= 2 ? 'blocker' : 'warning',
        ref,
        moduleId,
        ...(powerRails.length >= 2 ? { rails: powerRails } : {}),
        reason: `brief 标为 DNP 的位号 ${ref} 在 PCB 中缺少明确 addIntoBom=false 标记`,
      });
    }

    // Cross-power-domain short risk if DNP jumper bridges two distinct power rails and isn't excluded on PCB
    if (powerRails.length >= 2 && !isPcbPartDnp(pcbPart)) {
      powerShortFlagged.add(nr);
      dnpConflicts.push({
        kind: 'power_domain_short_risk',
        severity: 'blocker',
        ref,
        moduleId,
        rails: powerRails,
        reason: `兼容件 ${ref} 跨接两个独立电源域 (${powerRails.join(' ↔ ')}) 且在 PCB 中未标为 DNP，直接贴装将导致电源域短接！`,
      });
      pushQuestion({
        category: 'power_short_risk',
        severity: 'blocker',
        targetRefs: [ref],
        nets: powerRails,
        question: `高危电源短接风险：位号 ${ref} 连接了两个不同电源轨 (${powerRails.join(' 与 ')}) 且 PCB 中未设为 DNP，请立即确认排除该兼容件！`,
        suggestedActions: [
          `在 PCB 中将 ${ref} 明确标记为 DNP (addIntoBom=false)`,
          `在原理图中移除冲突电源选择件 ${ref}`,
        ],
      });
    }
  }

  // 6. Unassigned PCB parts & unflagged cross-power-domain short risks across ALL PCB parts
  for (const [nr, pcbPart] of pcbPartByRef.entries()) {
    const partNets = collectPartNets(pcbPart, pcbRefNets);
    const inBriefActive = briefActiveOwners.has(nr);
    const inBriefDnp = briefDnpOwners.has(nr);

    if (!inBriefActive && !inBriefDnp && !isPcbPartDnp(pcbPart)) {
      unassignedRefs.push({
        ref: pcbPart.ref,
        footprint: pcbPart.footprint,
        nets: partNets,
      });
      pushQuestion({
        category: 'unassigned_ref',
        severity: 'blocker',
        targetRefs: [pcbPart.ref],
        nets: partNets,
        question: `PCB 中出现未归属的新位号 ${pcbPart.ref}${pcbPart.footprint ? ` (${pcbPart.footprint})` : ''}，连接网络 [${partNets.join(', ') || '无'}]，请指定所属功能模块或标记为 DNP。`,
        suggestedActions: [
          ...normalizedBriefModules.slice(0, 4).map((m) => `分配到模块 ${m.moduleId}`),
          `标记 ${pcbPart.ref} 为 DNP 兼容件`,
        ],
      });
    }

    // Detect 2-pin passive/jumper bridging two distinct power rails without DNP exclusion!
    const isTwoPinBridge =
      (pcbPart.pins ? pcbPart.pins.length === 2 : partNets.length === 2) &&
      /^(?:R|L|FB|JP|SJ|J|0R)/i.test(pcbPart.ref);
    if (isTwoPinBridge && !isPcbPartDnp(pcbPart) && !powerShortFlagged.has(nr)) {
      const powerRails = [...new Set(partNets.filter(isPowerRailNet))];
      if (powerRails.length >= 2) {
        powerShortFlagged.add(nr);
        const modId = briefActiveOwners.get(nr)?.[0] ?? briefDnpOwners.get(nr)?.[0];
        dnpConflicts.push({
          kind: 'power_domain_short_risk',
          severity: 'blocker',
          ref: pcbPart.ref,
          moduleId: modId,
          rails: powerRails,
          reason: `两脚器件 ${pcbPart.ref} 同时连接独立电源域 (${powerRails.join(' ↔ ')}) 且未排除为 DNP，存在跨电源域短接风险`,
        });
        pushQuestion({
          category: 'power_short_risk',
          severity: 'blocker',
          targetRefs: [pcbPart.ref],
          nets: powerRails,
          question: `高危跨电源域短接风险：两脚器件 ${pcbPart.ref} 直接桥接了 ${powerRails.join(' 与 ')} 且未被标为 DNP，请确认它是否为二选一兼容电阻/磁珠并指定 DNP！`,
          suggestedActions: [
            `将 ${pcbPart.ref} 加入 dnpRefs 并在 PCB 中设为 addIntoBom=false`,
            `确认 ${pcbPart.ref} 为合法滤波磁珠/采样电阻（仅保留单一供电域）`,
          ],
        });
      }
    }
  }

  // 7. Footprint mismatches
  for (const [nr, { moduleId, spec }] of briefPartExpectations.entries()) {
    if (!spec.expectedPackage) continue;
    const pcbPart = pcbPartByRef.get(nr);
    if (!pcbPart || !pcbPart.footprint) continue;
    const check = classifyPackageMismatch(spec.expectedPackage, pcbPart.footprint);
    if (!check.matched) {
      const severity: 'blocker' | 'warning' =
        check.major || strictFootprintMatch ? 'blocker' : 'warning';
      footprintMismatches.push({
        ref: pcbPart.ref,
        moduleId,
        expectedPackage: spec.expectedPackage,
        actualFootprint: pcbPart.footprint,
        severity,
        reason: check.reason,
      });
      pushQuestion({
        category: 'footprint_mismatch',
        severity,
        targetRefs: [pcbPart.ref],
        question: `位号 ${pcbPart.ref}（模块 ${moduleId}）封装不匹配：brief 期望 ${spec.expectedPackage}，PCB 实际为 ${pcbPart.footprint}，请确认是否接受实板封装。`,
        suggestedActions: [
          `以 PCB 实际封装 ${pcbPart.footprint} 为准并重算宏观面积`,
          `回到原理图修改 ${pcbPart.ref} 封装为 ${spec.expectedPackage}`,
        ],
      });
    }
  }

  // 8. Net drift checks (module expectedNets + per-part expectedNets + powerDomains)
  for (const mod of normalizedBriefModules) {
    const modActiveNormRefs = new Set(mod.refs.map(normalizeRef).filter(Boolean));
    const modActualNets = new Set<string>();
    for (const nr of modActiveNormRefs) {
      const part = pcbPartByRef.get(nr);
      if (!part || isPcbPartDnp(part)) continue;
      for (const n of collectPartNets(part, pcbRefNets)) {
        modActualNets.add(n);
      }
    }

    for (const expNetRaw of mod.expectedNets ?? []) {
      const expNet = normalizeNet(expNetRaw);
      if (!expNet) continue;
      if (pcbNetRefs.has(expNet) || pcbNetLowerToCanonical.has(expNet.toUpperCase())) {
        continue;
      }
      // Look for a likely renamed net inside this module's actual nets
      const expUpper = expNet.toUpperCase();
      const candidate = [...modActualNets].find((n) => {
        const u = n.toUpperCase();
        return u.includes(expUpper) || expUpper.includes(u);
      });
      netDrifts.push({
        kind: candidate ? 'renamed_net_suspected' : 'missing_net',
        severity: 'blocker',
        moduleId: mod.moduleId,
        expectedNet: expNet,
        actualNets: [...modActualNets].slice(0, 12),
        ...(candidate ? { suspectedReplacement: candidate } : {}),
        reason: candidate
          ? `模块 ${mod.moduleId} 期望网络 ${expNet} 在 PCB 中缺失，疑似漂移/重命名为 ${candidate}`
          : `模块 ${mod.moduleId} 期望网络 ${expNet} 在 PCB 网表中不存在`,
      });
      pushQuestion({
        category: 'net_drift',
        severity: 'blocker',
        targetRefs: mod.refs.slice(0, 6),
        nets: candidate ? [expNet, candidate] : [expNet],
        question: candidate
          ? `网络漂移：模块 ${mod.moduleId} 期望网络 ${expNet} 在 PCB 中缺失，疑似改名为 ${candidate}，请确认映射关系。`
          : `网络缺失：模块 ${mod.moduleId} 期望网络 ${expNet} 未出现在 PCB 网表中，请核对原理图连线或网络标签。`,
        suggestedActions: candidate
          ? [`确认将 ${expNet} 映射到 PCB 网络 ${candidate}`, `回原理图修正网络名为 ${expNet}`]
          : [`回原理图检查并补齐网络 ${expNet}`, `从 pcb-brief 中移除废弃网络 ${expNet}`],
      });
    }

    // Unexpected power domains on active parts when module explicitly declares powerDomains
    if (mod.powerDomains && mod.powerDomains.length > 0) {
      const allowedPower = new Set(mod.powerDomains.map((p) => p.trim().toUpperCase()));
      for (const nr of modActiveNormRefs) {
        const part = pcbPartByRef.get(nr);
        if (!part || isPcbPartDnp(part)) continue;
        const partNets = collectPartNets(part, pcbRefNets);
        const unexpectedRails = partNets.filter(
          (n) => isPowerRailNet(n) && !allowedPower.has(n.toUpperCase()),
        );
        if (unexpectedRails.length > 0) {
          netDrifts.push({
            kind: 'unexpected_power_domain',
            severity: 'warning',
            moduleId: mod.moduleId,
            ref: part.ref,
            actualNets: unexpectedRails,
            reason: `器件 ${part.ref} 连接了模块 ${mod.moduleId} 声明电源域 [${mod.powerDomains.join(', ')}] 之外的电源轨 [${unexpectedRails.join(', ')}]`,
          });
        }
      }
    }
  }

  // Per-part expectedNets drift
  for (const [nr, { moduleId, spec }] of briefPartExpectations.entries()) {
    if (!spec.expectedNets || spec.expectedNets.length === 0 || spec.dnp) continue;
    const pcbPart = pcbPartByRef.get(nr);
    if (!pcbPart || isPcbPartDnp(pcbPart)) continue;
    const actualNets = collectPartNets(pcbPart, pcbRefNets);
    const actualUpper = new Set(actualNets.map((n) => n.toUpperCase()));
    const missingPartNets = spec.expectedNets.filter(
      (en) => !actualUpper.has(normalizeNet(en).toUpperCase()),
    );
    if (missingPartNets.length > 0) {
      netDrifts.push({
        kind: 'part_net_drift',
        severity: 'blocker',
        moduleId,
        ref: pcbPart.ref,
        expectedNet: missingPartNets.join(', '),
        actualNets,
        reason: `器件 ${pcbPart.ref} 期望连接网络 [${missingPartNets.join(', ')}]，但 PCB 实际引脚网络为 [${actualNets.join(', ')}]`,
      });
      pushQuestion({
        category: 'net_drift',
        severity: 'blocker',
        targetRefs: [pcbPart.ref],
        nets: [...missingPartNets, ...actualNets],
        question: `位号 ${pcbPart.ref} 引脚网络漂移：brief 期望 [${missingPartNets.join(', ')}]，PCB 实际为 [${actualNets.join(', ')}]，请核对。`,
        suggestedActions: [
          `以 PCB 实际网表为准更新 brief`,
          `回到原理图修正 ${pcbPart.ref} 的网络连接`,
        ],
      });
    }
  }

  const baselineBlockerCount = missingBaselineReasons.length > 0 ? 1 : 0;
  const blockerCount =
    baselineBlockerCount +
    duplicatePcbRefs.length +
    missingRefs.length +
    unassignedRefs.length +
    duplicateBriefRefs.length +
    footprintMismatches.filter((m) => m.severity === 'blocker').length +
    netDrifts.filter((d) => d.severity === 'blocker').length +
    dnpConflicts.filter((c) => c.severity === 'blocker').length;

  const warningCount =
    footprintMismatches.filter((m) => m.severity === 'warning').length +
    netDrifts.filter((d) => d.severity === 'warning').length +
    dnpConflicts.filter((c) => c.severity === 'warning').length;

  const status: ReconcileStatus =
    missingBaselineReasons.length > 0
      ? 'no_baseline'
      : blockerCount === 0
        ? 'passed'
        : 'failed';

  return {
    readyForFloorplan: status === 'passed',
    status,
    blockerCount,
    warningCount,
    missingRefs,
    unassignedRefs,
    duplicateBriefRefs,
    duplicatePcbRefs,
    footprintMismatches,
    netDrifts,
    dnpConflicts,
    questions,
    stats: {
      briefModuleCount: briefModules.length,
      briefActiveRefCount: briefActiveOwners.size,
      briefDnpRefCount: briefDnpOwners.size,
      pcbPartCount: pcbPartByRef.size,
      pcbNetCount: pcbNetRefs.size,
      matchedActiveRefCount,
    },
  };
}

// ============================================================================
// Unified Reconcile Suite & Cross-Protocol Coercion Helpers (P0-05 / P1-15)
// ============================================================================

export interface WorkOrderReconcileSuiteInput {
  briefModules?: BriefModuleInput[];
  pcbParts?: PcbPartInput[];
  pcbNets?: PcbNetInput[];
  reconcileOptions?: ReconcileOptions;
  workOrders?: ModuleWorkOrder[];
  boardRefs?: Array<string | BoardRefInfo>;
  boardOutline?: RegionBoxMm | BoardOutlineInput;
  partitionOptions?: PartitionValidationOptions;
}

/**
 * Project a validated `.eda-agent/pcb-brief.yaml` into deterministic `BriefModuleInput[]`,
 * merging `anchor_refs`, `refs`, `dnp_refs`, and `decoupling_and_peripherals` while cleanly
 * separating DNP components from active `refs` so live board reconcile never false-alarms.
 */
export function buildBriefModulesFromPcbBrief(brief: PcbBrief): BriefModuleInput[] {
  const globalDnp = new Set<string>();
  for (const r of brief.dnp_refs ?? []) {
    const nr = normalizeRef(r);
    if (nr) globalDnp.add(nr);
  }
  for (const m of brief.modules ?? []) {
    for (const r of m.dnp_refs ?? []) {
      const nr = normalizeRef(r);
      if (nr) globalDnp.add(nr);
    }
  }
  for (const p of brief.decoupling_and_peripherals ?? []) {
    if (p.dnp === true) {
      const nr = normalizeRef(p.ref);
      if (nr) globalDnp.add(nr);
    }
  }

  // First-seen owner map ONLY for assigning unowned `decoupling_and_peripherals`;
  // explicit cross-module duplicate declarations across `brief.modules[]` are preserved
  // so `reconcileBriefVsPcb` still catches genuine duplicate ownership!
  const explicitOwner = new Map<string, string>();
  const modActive = new Map<string, string[]>();
  const modDnp = new Map<string, string[]>();
  const modParts = new Map<string, NonNullable<BriefModuleInput['parts']>>();

  const addRefToModule = (modId: string, rawRef: string, forceDnp = false) => {
    const trimmed = rawRef.trim();
    const nr = normalizeRef(trimmed);
    if (!nr) return;
    const isDnp = forceDnp || globalDnp.has(nr);
    const targetMap = isDnp ? modDnp : modActive;
    const list = targetMap.get(modId) ?? [];
    if (!list.some((x) => normalizeRef(x) === nr)) list.push(trimmed);
    targetMap.set(modId, list);
  };

  for (const m of brief.modules ?? []) {
    modActive.set(m.id, []);
    modDnp.set(m.id, []);
    modParts.set(m.id, []);
    for (const r of m.dnp_refs ?? []) {
      const nr = normalizeRef(r);
      if (nr && !explicitOwner.has(nr)) explicitOwner.set(nr, m.id);
      addRefToModule(m.id, r, true);
    }
    for (const r of m.refs ?? []) {
      const nr = normalizeRef(r);
      if (nr && !explicitOwner.has(nr)) explicitOwner.set(nr, m.id);
      addRefToModule(m.id, r, false);
    }
    for (const r of m.anchor_refs ?? []) {
      const nr = normalizeRef(r);
      if (nr && !explicitOwner.has(nr)) explicitOwner.set(nr, m.id);
      addRefToModule(m.id, r, false);
    }
  }

  const splitPeripheralNets = (raw?: string): string[] => {
    if (!raw || typeof raw !== 'string') return [];
    return raw
      .split(/[/,;]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !/\s/.test(s));
  };

  for (const p of brief.decoupling_and_peripherals ?? []) {
    const nr = normalizeRef(p.ref);
    if (!nr) continue;
    // Respect explicit module ownership if the part is already declared in a module (e.g. U2 in T1-power
    // protecting U3 in T2-mcu); otherwise attach to target_ic's module.
    const owner = explicitOwner.get(nr) ?? explicitOwner.get(normalizeRef(p.target_ic));
    if (!owner) continue;
    if (!explicitOwner.has(nr)) {
      explicitOwner.set(nr, owner);
      addRefToModule(owner, p.ref, p.dnp === true);
    }
    const expNets = Array.from(
      new Set([...splitPeripheralNets(p.net), ...splitPeripheralNets(p.return_net)]),
    );
    const list = modParts.get(owner);
    if (list) {
      list.push({
        ref: p.ref.trim(),
        ...(p.value ? { expectedValue: p.value } : {}),
        ...(p.dnp !== undefined ? { dnp: p.dnp } : {}),
        ...(expNets.length > 0 ? { expectedNets: expNets } : {}),
        ...(p.role ? { role: p.role } : {}),
      });
    }
  }

  const netsByMod = new Map<string, Set<string>>();
  for (const bn of brief.nets ?? []) {
    const nName = bn.name?.trim();
    if (!nName) continue;
    for (const mid of bn.module_ids ?? []) {
      const s = netsByMod.get(mid) ?? new Set<string>();
      s.add(nName);
      netsByMod.set(mid, s);
    }
  }

  return (brief.modules ?? []).map((m) => ({
    moduleId: m.id,
    name: m.name,
    refs: modActive.get(m.id) ?? [],
    dnpRefs: modDnp.get(m.id) ?? [],
    ...(modParts.get(m.id)?.length ? { parts: modParts.get(m.id) } : {}),
    ...(netsByMod.get(m.id)?.size ? { expectedNets: Array.from(netsByMod.get(m.id)!) } : {}),
    powerDomains: m.power_domains ?? [],
    ...(m.isolation_note ? { isolationDomain: m.isolation_note } : {}),
  }));
}

/**
 * Project a live EasyEDA Pro `Scene` into authoritative reconcile baselines
 * (`pcbParts`, `pcbNets`, `boardRefs`, `boardOutline`) without asking the LLM to copy parts.
 */
export function buildPcbBaselineFromScene(scene: Scene): {
  pcbParts: PcbPartInput[];
  pcbNets: PcbNetInput[];
  boardRefs: BoardRefInfo[];
  boardOutline: RegionBoxMm;
} {
  const netPinsMap = new Map<string, string[]>();
  const pcbParts: PcbPartInput[] = [];
  const boardRefs: BoardRefInfo[] = [];

  for (const part of scene.parts) {
    const ref = part.ref.trim();
    if (!ref) continue;
    const widthMm = Math.round(((part.bounds.maxXNm - part.bounds.minXNm) / 1_000_000) * 1000) / 1000;
    const heightMm = Math.round(((part.bounds.maxYNm - part.bounds.minYNm) / 1_000_000) * 1000) / 1000;
    const pins: PcbPinInput[] = [];
    for (const pin of part.pins) {
      const net = (pin.net ?? '').trim();
      pins.push({ number: String(pin.number ?? ''), net });
      if (net) {
        const list = netPinsMap.get(net) ?? [];
        list.push(`${ref}.${pin.number}`);
        netPinsMap.set(net, list);
      }
    }
    pcbParts.push({
      ref,
      ...(part.name ? { name: part.name } : {}),
      ...(part.addIntoBom !== undefined ? { addIntoBom: part.addIntoBom } : {}),
      ...(part.addIntoBom === false ? { dnp: true } : {}),
      pins,
      widthMm,
      heightMm,
    });
    boardRefs.push({
      ref,
      ...(part.addIntoBom === false ? { dnp: true } : {}),
      widthMm,
      heightMm,
    });
  }

  const pcbNets: PcbNetInput[] = Array.from(netPinsMap.entries()).map(([name, pins]) => ({
    name,
    pins,
  }));

  const boardOutline: RegionBoxMm = {
    minXMm: Math.round((scene.board.minXNm / 1_000_000) * 1000) / 1000,
    minYMm: Math.round((scene.board.minYNm / 1_000_000) * 1000) / 1000,
    maxXMm: Math.round((scene.board.maxXNm / 1_000_000) * 1000) / 1000,
    maxYMm: Math.round((scene.board.maxYNm / 1_000_000) * 1000) / 1000,
  };

  return { pcbParts, pcbNets, boardRefs, boardOutline };
}

export interface WorkOrderReconcileSuiteResult {
  ok: boolean;
  status: ReconcileStatus;
  reconcileStatus: ReconcileStatus;
  partitionStatus: ReconcileStatus;
  reconcile: BriefReconcileReport | null;
  partition: WorkOrderPartitionReport | null;
  error?: string;
}

/**
 * Unified entry point for `/api/eda/pcb/workorder/reconcile` (P1-15):
 * Requires at least one complete baseline set and explicitly reports
 * `not_run` / `no_baseline` / `failed` / `passed` without false-positive `ok: true`.
 */
export function runWorkOrderReconcileSuite(
  input: WorkOrderReconcileSuiteInput,
): WorkOrderReconcileSuiteResult {
  const hasBriefAttempt = input.briefModules !== undefined || input.pcbParts !== undefined;
  const hasPartitionAttempt =
    input.workOrders !== undefined || input.boardRefs !== undefined || input.boardOutline !== undefined;

  if (!hasBriefAttempt && !hasPartitionAttempt) {
    return {
      ok: false,
      status: 'not_run',
      reconcileStatus: 'not_run',
      partitionStatus: 'not_run',
      reconcile: null,
      partition: null,
      error: '缺少完整对账输入：需提供 (briefModules + pcbParts) 或 (workOrders + boardRefs + boardOutline)',
    };
  }

  let reconcile: BriefReconcileReport | null = null;
  let reconcileStatus: ReconcileStatus = 'not_run';
  if (hasBriefAttempt) {
    if (!Array.isArray(input.briefModules) || !Array.isArray(input.pcbParts)) {
      reconcileStatus = 'no_baseline';
    } else {
      reconcile = reconcileBriefVsPcb(
        input.briefModules,
        input.pcbParts,
        input.pcbNets ?? [],
        input.reconcileOptions ?? {},
      );
      reconcileStatus = reconcile.status;
    }
  }

  let partition: WorkOrderPartitionReport | null = null;
  let partitionStatus: ReconcileStatus = 'not_run';
  if (hasPartitionAttempt) {
    if (
      !Array.isArray(input.workOrders) ||
      !Array.isArray(input.boardRefs) ||
      !input.boardOutline ||
      typeof input.boardOutline !== 'object'
    ) {
      partitionStatus = 'no_baseline';
    } else {
      partition = validateWorkOrderPartition(
        input.workOrders,
        input.boardRefs,
        input.boardOutline,
        {
          ...(input.partitionOptions ?? {}),
          ...(input.pcbNets && !input.partitionOptions?.pcbNets ? { pcbNets: input.pcbNets } : {}),
          ...(input.pcbParts && !input.partitionOptions?.pcbParts ? { pcbParts: input.pcbParts } : {}),
        },
      );
      partitionStatus = partition.status;
    }
  }

  const statuses = [reconcileStatus, partitionStatus].filter((s) => s !== 'not_run');
  if (statuses.length === 0) {
    return {
      ok: false,
      status: 'not_run',
      reconcileStatus,
      partitionStatus,
      reconcile,
      partition,
      error: '未能执行任何有效对账检查',
    };
  }
  const hasNoBaseline = statuses.includes('no_baseline');
  const hasFailed = statuses.includes('failed');
  const overallStatus: ReconcileStatus = hasNoBaseline
    ? 'no_baseline'
    : hasFailed
      ? 'failed'
      : 'passed';

  return {
    ok: overallStatus === 'passed',
    status: overallStatus,
    reconcileStatus,
    partitionStatus,
    reconcile,
    partition,
    ...(overallStatus !== 'passed'
      ? {
          error:
            overallStatus === 'no_baseline'
              ? '对账缺少完整基准输入（briefModules/pcbParts 或 workOrders/boardRefs/boardOutline 不完整或为空）'
              : '对账或工单分区校验未通过',
        }
      : {}),
  };
}

const SIDE_TO_EDGE: Record<string, BoundaryEdge> = {
  north: 'N',
  south: 'S',
  east: 'E',
  west: 'W',
  n: 'N',
  s: 'S',
  e: 'E',
  w: 'W',
};

/**
 * Safely normalize any raw `layoutGuidelines` entry (structured object, plain string,
 * or accidentally char-spread `{ "0": "P", "1": "r", ... }` object) into a clean
 * `LayoutGuidelineRef`. Never spreads a raw string into indexed character keys.
 */
export function normalizeLayoutGuidelineRef(
  raw: unknown,
  fallbackIndex = 0,
  defaultStage: LayoutGuidelineRef['stage'] = 'layout',
): LayoutGuidelineRef | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    return {
      lessonId: `inline-guideline-${fallbackIndex + 1}`,
      ruleSummary: trimmed,
      severity: 'caution',
      stage: defaultStage,
    };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const keys = Object.keys(rec);
  // Recover from legacy char-spread string objects: { "0": "P", "1": "r", ... }
  if (keys.length >= 4 && keys.every((k) => /^\d+$/.test(k))) {
    const joined = keys
      .map((k) => [Number(k), String(rec[k] ?? '')] as const)
      .sort((a, b) => a[0] - b[0])
      .map(([, ch]) => ch)
      .join('')
      .trim();
    if (!joined) return null;
    return {
      lessonId: `inline-guideline-${fallbackIndex + 1}`,
      ruleSummary: joined,
      severity: 'caution',
      stage: defaultStage,
    };
  }
  const summaryCandidate = String(
    rec.ruleSummary ?? rec.rule_summary ?? rec.summary ?? rec.rule ?? rec.text ?? rec.title ?? '',
  ).trim();
  const lessonIdCandidate = String(rec.lessonId ?? rec.lesson_id ?? rec.id ?? '').trim();
  const lessonId =
    lessonIdCandidate || (summaryCandidate ? `inline-guideline-${fallbackIndex + 1}` : '');
  if (!lessonId) return null;
  return {
    lessonId,
    ruleSummary: summaryCandidate,
    severity: rec.severity === 'caution' ? 'caution' : 'must',
    stage:
      rec.stage === 'floorplan' || rec.stage === 'review' || rec.stage === 'layout'
        ? rec.stage
        : defaultStage,
  };
}

/**
 * Normalize either a Macro `ModuleWorkOrder` or a Gate-style work order into canonical `ModuleWorkOrder`
 * without losing `archetype`/`subType`, `boundaryPorts`, `subUnits`, `dnpRefs`, `layoutGuidelines`, or isolation metadata.
 */
export function coerceMacroWorkOrder(raw: Record<string, unknown>): ModuleWorkOrder {
  const archetypeRaw = String(raw.archetype ?? raw.subType ?? 'ic_star').trim();
  const archetype: LocalSubArchetype =
    archetypeRaw === 'passive_array' ||
    archetypeRaw === 'power_loop' ||
    archetypeRaw === 'hybrid_bank' ||
    archetypeRaw === 'ic_star'
      ? archetypeRaw
      : 'ic_star';

  const regionBox = normalizeRegionBoxMm(raw.regionBox as AnyRegionBoxInput);
  const boundaryPorts: BoundaryPortSpec[] = [];
  if (Array.isArray(raw.boundaryPorts)) {
    for (const bp of raw.boundaryPorts) {
      if (!bp || typeof bp !== 'object') continue;
      const rec = bp as Record<string, unknown>;
      if (typeof rec.net === 'string') {
        const edge = SIDE_TO_EDGE[String(rec.edge ?? rec.side ?? 'N').trim().toLowerCase()] ?? 'N';
        const dirRaw = String(rec.direction ?? 'bi').trim().toLowerCase();
        const direction: BoundaryDirection =
          dirRaw === 'in' || dirRaw === 'out' ? dirRaw : 'bi';
        boundaryPorts.push({
          net: rec.net.trim(),
          edge,
          direction,
          signalClass: (typeof rec.signalClass === 'string' && rec.signalClass.trim()
            ? rec.signalClass.trim()
            : 'misc') as WorkOrderSignalClass,
          ...(typeof rec.isolationGroup === 'string' ? { isolationGroup: rec.isolationGroup } : {}),
          ...(Array.isArray(rec.preferredSpanMm) && rec.preferredSpanMm.length === 2
            ? { preferredSpanMm: [Number(rec.preferredSpanMm[0]), Number(rec.preferredSpanMm[1])] as [number, number] }
            : {}),
          ...(typeof rec.impedanceOhm === 'number' ? { impedanceOhm: rec.impedanceOhm } : {}),
          ...(typeof rec.note === 'string' ? { note: rec.note } : {}),
        });
      } else if (Array.isArray(rec.nets)) {
        const edge = SIDE_TO_EDGE[String(rec.side ?? rec.edge ?? 'north').trim().toLowerCase()] ?? 'N';
        const dirRaw = String(rec.direction ?? 'bidir').trim().toLowerCase();
        const direction: BoundaryDirection =
          dirRaw === 'in' || dirRaw === 'out' ? dirRaw : 'bi';
        const sigClass: WorkOrderSignalClass = dirRaw === 'power' ? 'power_rail' : 'misc';
        for (const n of rec.nets) {
          const netName = String(n ?? '').trim();
          if (!netName) continue;
          boundaryPorts.push({
            net: netName,
            edge,
            direction,
            signalClass: sigClass,
          });
        }
      }
    }
  }

  const subUnits: ModuleSubUnitSpec[] = [];
  if (Array.isArray(raw.subUnits)) {
    for (const su of raw.subUnits) {
      if (!su || typeof su !== 'object') continue;
      const rec = su as Record<string, unknown>;
      const unitId = String(rec.unitId ?? rec.id ?? '').trim();
      const suArchRaw = String(rec.archetype ?? rec.kind ?? 'ic_star').trim();
      const suArch: LocalSubArchetype =
        suArchRaw === 'passive_array' ||
        suArchRaw === 'power_loop' ||
        suArchRaw === 'hybrid_bank' ||
        suArchRaw === 'ic_star'
          ? suArchRaw
          : 'ic_star';
      subUnits.push({
        unitId,
        ...(typeof rec.name === 'string' ? { name: rec.name } : {}),
        archetype: suArch,
        ...(typeof rec.role === 'string' ? { role: rec.role as ModuleSubUnitRole } : {}),
        refs: Array.isArray(rec.refs) ? rec.refs.map(String) : [],
        ...(Array.isArray(rec.anchorRefs) ? { anchorRefs: rec.anchorRefs.map(String) } : {}),
        ...(Array.isArray(rec.boundaryPortNets)
          ? { boundaryPortNets: rec.boundaryPortNets.map(String) }
          : {}),
        ...(typeof rec.notes === 'string' ? { notes: rec.notes } : {}),
      });
    }
  }

  const layoutGuidelines: LayoutGuidelineRef[] = [];
  if (Array.isArray(raw.layoutGuidelines)) {
    for (let idx = 0; idx < raw.layoutGuidelines.length; idx++) {
      const norm = normalizeLayoutGuidelineRef(raw.layoutGuidelines[idx], idx, 'layout');
      if (norm) layoutGuidelines.push(norm);
    }
  } else if (Array.isArray(raw.lessonIds)) {
    for (const lid of raw.lessonIds) {
      const lessonId = String(lid ?? '').trim();
      if (!lessonId) continue;
      layoutGuidelines.push({
        lessonId,
        ruleSummary: '',
        severity: 'must',
        stage: 'layout',
      });
    }
  }

  return {
    moduleId: String(raw.moduleId ?? '').trim(),
    ...(typeof raw.name === 'string'
      ? { name: raw.name }
      : typeof raw.title === 'string'
        ? { name: raw.title }
        : {}),
    archetype,
    refs: Array.isArray(raw.refs) ? raw.refs.map(String) : [],
    dnpRefs: Array.isArray(raw.dnpRefs) ? raw.dnpRefs.map(String) : [],
    regionBox,
    boundaryPorts,
    subUnits,
    layoutGuidelines,
    ...(typeof raw.rfKeepout === 'boolean' ? { rfKeepout: raw.rfKeepout } : {}),
    ...(typeof raw.isolationDomain === 'string' ? { isolationDomain: raw.isolationDomain } : {}),
    ...(Array.isArray(raw.powerDomains) ? { powerDomains: raw.powerDomains.map(String) } : {}),
    ...(typeof raw.minDensityFactor === 'number' ? { minDensityFactor: raw.minDensityFactor } : {}),
    ...(typeof raw.notes === 'string' ? { notes: raw.notes } : {}),
  };
}
