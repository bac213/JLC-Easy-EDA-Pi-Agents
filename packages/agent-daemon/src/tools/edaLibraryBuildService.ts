import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { EdaBridge } from '../bridge/edaBridge.js';
import { clearSymbolGeometryCache, type BBox } from './edaGeometry.js';

export const MM_TO_MIL = 1000 / 25.4; // 39.37007874015748
export const MIL_TO_MM = 0.0254;
export const SCH_GRID_STEP = 10; // 100 mil = 2.54 mm
export const MIN_PAD_CLEARANCE_MM = 0.127; // 5 mil (JLCPCB standard baseline)
export const MIN_ANNULAR_RING_MM = 0.127; // 5 mil
export const HARD_MIN_DRILL_MM = 0.15;
export const RECOMMENDED_MIN_DRILL_MM = 0.3;

export type SymbolPinSideInput = 'left' | 'right' | 'top' | 'bottom';

export type SymbolPinElectricalType =
  | 'IN'
  | 'OUT'
  | 'BI'
  | 'Passive'
  | 'Open Collector'
  | 'Open Emitter'
  | 'Power'
  | 'Ground'
  | 'HIZ'
  | 'Terminator'
  | 'Undefined';

export type SymbolPinShape = 'None' | 'Inverted' | 'Clock' | 'Inverted Clock';

export interface SymbolPinSpec {
  number: string;
  name: string;
  side?: SymbolPinSideInput;
  electrical_type?: SymbolPinElectricalType;
  shape?: SymbolPinShape;
  group?: string;
  nc?: boolean;
}

export interface SymbolBuildSpec {
  name?: string;
  designator_prefix?: string;
  pins: SymbolPinSpec[];
  pin_length?: number;
  pin_spacing?: number;
  group_gap?: number;
  body_label?: string;
}

export interface PlannedSymbolPin {
  number: string;
  name: string;
  side: SymbolPinSideInput;
  /** Outer wire connection endpoint X (10-mil units, strictly multiple of 10) */
  x: number;
  /** Outer wire connection endpoint Y (10-mil units, strictly multiple of 10) */
  y: number;
  /** SCH_PrimitivePin.create rotation (outward direction in EasyEDA Pro v4.1+: left=180, right=0, top=90, bottom=270) */
  createRotation: 0 | 90 | 180 | 270;
  /** Outward wire direction (left=180, right=0, top=90, bottom=270) */
  outwardRotation: 0 | 90 | 180 | 270;
  length: number;
  electricalType: SymbolPinElectricalType;
  shape: SymbolPinShape;
  nc: boolean;
}

export interface PlannedSymbolLayout {
  bodyBBox: BBox;
  /** SCH_PrimitiveRectangle.create args: (topLeftX, topLeftY, width, height) */
  rect: { topLeftX: number; topLeftY: number; width: number; height: number };
  pins: PlannedSymbolPin[];
  bodyLabel?: { x: number; y: number; text: string };
}

export interface CustomPadSpec {
  number: string;
  type: 'smd' | 'pth' | 'npth';
  shape?: 'rect' | 'round' | 'oval';
  x_mm: number;
  y_mm: number;
  width_mm: number;
  height_mm: number;
  rotation?: number;
  corner_radius_mm?: number;
  hole_diameter_mm?: number;
  slot_length_mm?: number;
  slot_width_mm?: number;
  layer?: 'top' | 'bottom' | 'multi';
}

export interface HeaderArraySpec {
  count: number;
  rows?: number;
  pitch_mm: number;
  row_spacing_mm?: number;
  pad_diameter_mm?: number;
  drill_mm?: number;
  start_x_mm?: number;
  start_y_mm?: number;
  direction?: 'x' | 'y';
  pad1_square?: boolean;
  start_pin_number?: number;
  pin_numbers?: string[];
  /** Numbering order when rows === 2: 'zig_zag' (1,2,3,4 alternating rows) or 'dip' (down row1, back row2) */
  numbering?: 'zig_zag' | 'dip' | 'sequential';
}

export interface MountingHoleSpec {
  x_mm: number;
  y_mm: number;
  drill_mm: number;
  pad_diameter_mm?: number;
  plated?: boolean;
  number?: string;
}

export interface SilkscreenOutlineSpec {
  width_mm: number;
  height_mm: number;
  center_x_mm?: number;
  center_y_mm?: number;
  line_width_mm?: number;
}

export interface CustomFootprintSpec {
  pads?: CustomPadSpec[];
  header_array?: HeaderArraySpec;
  mounting_holes?: MountingHoleSpec[];
  silkscreen_outline?: SilkscreenOutlineSpec;
  pin1_marker?: { x_mm: number; y_mm: number; radius_mm?: number };
  silkscreen_label?: string;
  allow_offcenter_origin?: boolean;
}

export interface FootprintBuildSpec {
  mode: 'reuse' | 'wizard' | 'custom';
  /** Tier 1: reuse an existing system/project/personal footprint */
  footprint_uuid?: string;
  footprint_library_uuid?: string;
  /** Optional custom name for Tier 2 / Tier 3 */
  name?: string;
  /** Tier 2: EasyEDA Pro native 17-family IPC wizard params (ALL dimensions in mm) */
  wizard_params?: Record<string, unknown>;
  /** Tier 3: Declarative millimeter custom pads, header arrays, mounting holes, silkscreen */
  custom?: CustomFootprintSpec;
  /** Allow additional exposed/thermal pads (e.g. EP, EPAD) or shield pins */
  allow_extra_thermal_pads?: boolean;
  /** Optional explicit pin->pad mapping aliases (e.g. { "GND": ["9", "EP"] }) */
  pin_pad_aliases?: Record<string, string[]>;
  /** Minimum pad clearance override (never lower than 0.127mm unless explicitly waived) */
  min_clearance_mm?: number;
  allow_offcenter_origin?: boolean;
}

export interface DeviceEvidenceSpec {
  category: 'ic' | 'module' | 'connector' | 'other';
  datasheet_path?: string;
  pinout_page?: number;
  land_pattern_page?: number;
  source_note?: string;
  human_confirmed?: boolean;
}

export interface BuildCustomDeviceInput {
  device_name: string;
  mpn?: string;
  manufacturer?: string;
  description?: string;
  designator_prefix?: string;
  symbol: SymbolBuildSpec;
  footprint: FootprintBuildSpec;
  evidence: DeviceEvidenceSpec;
  overwrite?: boolean;
  also_copy_to_personal?: boolean;
  other_property?: Record<string, string | number | boolean>;
  /** Optional task/ref hint recorded into manifest for S4 audit traceability */
  task_id?: string;
  ref?: string;
}

export interface NormalizedFootprintPad {
  padNumber: string;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  rotation: number;
  plated: boolean;
  hasHole: boolean;
  holeDiameterMm?: number;
  slotLengthMm?: number;
  slotWidthMm?: number;
  layerIds: number[];
  bboxMm: BBox;
  isMechanical?: boolean;
}

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  message: string;
}

export interface FootprintManufacturingReport {
  ok: boolean;
  pad_count: number;
  electrical_pad_count: number;
  mechanical_hole_count: number;
  min_clearance_mm: number | null;
  min_clearance_pair: [string, string] | null;
  span_x_mm: number;
  span_y_mm: number;
  centroid_mm: { x: number; y: number };
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
}

export interface CustomLibraryManifestEntry {
  device_name: string;
  device_uuid: string;
  library_uuid: string;
  symbol_name: string;
  symbol_uuid: string;
  symbol_library_uuid: string;
  footprint_name: string;
  footprint_uuid: string;
  footprint_library_uuid: string;
  tier: 1 | 2 | 3;
  category: 'ic' | 'module' | 'connector' | 'other';
  mpn?: string;
  manufacturer?: string;
  designator_prefix: string;
  task_id?: string;
  ref?: string;
  pin_count: number;
  pad_count: number;
  min_clearance_mm: number | null;
  datasheet_path?: string;
  pinout_page?: number;
  land_pattern_page?: number;
  source_note?: string;
  render_symbol_path?: string;
  render_footprint_path?: string;
  personal_device_uuid?: string;
  personal_library_uuid?: string;
  human_confirmed: boolean;
  requires_human_review: boolean;
  created_at: string;
  updated_at: string;
}

export interface CustomLibraryManifest {
  version: 1;
  updated_at: string;
  entries: CustomLibraryManifestEntry[];
}

export interface SearchFootprintResultItem {
  uuid: string;
  library_uuid: string;
  library_scope: 'system' | 'project' | 'personal';
  name: string;
  description?: string;
  pad_count?: number;
  electrical_pad_count?: number;
  body_size_mm?: { width: number; height: number };
  full_size_mm?: { width: number; height: number };
  estimated_pitch_mm?: number | null;
  has_thermal_pad?: boolean;
  pad_numbers_preview?: string[];
}

export interface SearchLibraryFootprintsInput {
  query: string;
  scope?: 'system' | 'project' | 'personal' | 'all';
  limit?: number;
  include_geometry?: boolean;
}

export interface SearchLibraryFootprintsResult {
  ok: boolean;
  query: string;
  scope: string;
  count: number;
  footprints: SearchFootprintResultItem[];
  warnings?: string[];
  error?: string;
}

export interface InspectLibraryItemInput {
  kind: 'device' | 'symbol' | 'footprint';
  uuid: string;
  library_uuid?: string;
  render_png?: boolean;
  project_dir?: string;
}

export interface InspectLibraryItemResult {
  ok: boolean;
  kind: 'device' | 'symbol' | 'footprint';
  uuid: string;
  library_uuid?: string;
  item?: Record<string, unknown>;
  symbol_geometry?: Record<string, unknown>;
  footprint_geometry?: Record<string, unknown>;
  manufacturing?: FootprintManufacturingReport;
  render_symbol_path?: string;
  render_footprint_path?: string;
  error?: string;
}

export interface BuildCustomDeviceResult {
  ok: boolean;
  reused_existing?: boolean;
  device_name: string;
  device_uuid?: string;
  library_uuid?: string;
  symbol_uuid?: string;
  footprint_uuid?: string;
  footprint_library_uuid?: string;
  tier?: 1 | 2 | 3;
  category?: 'ic' | 'module' | 'connector' | 'other';
  pin_count?: number;
  pad_count?: number;
  manufacturing?: FootprintManufacturingReport;
  render_symbol_path?: string;
  render_footprint_path?: string;
  personal_device_uuid?: string;
  personal_library_uuid?: string;
  requires_human_review?: boolean;
  manifest_path?: string;
  warnings?: string[];
  validation_errors?: ValidationIssue[];
  error?: string;
}

const VALID_WIZARD_TYPES = new Set([
  'Axial',
  'BGA',
  'Chip',
  'ChipArray',
  'Radial',
  'DFN-4',
  'DIP',
  'E-Cap',
  'Header-H',
  'Header-V',
  'QFN',
  'QFP',
  'SOD',
  'SOIC_SOP',
  'SOT23',
  'SOT223',
  'TO-DPAK',
]);

function round3(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? 0 : r;
}

function snapGrid(n: number, step = SCH_GRID_STEP): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n / step) * step;
  return Object.is(r, -0) ? 0 : r;
}

function ceilGrid(n: number, step = SCH_GRID_STEP): number {
  if (!Number.isFinite(n)) return step;
  return Math.ceil(n / step) * step;
}

export function sanitizeLibrarySlug(raw: string): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-.]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || 'custom_device';
}

function normalizePinType(raw?: string): SymbolPinElectricalType {
  const map: Record<string, SymbolPinElectricalType> = {
    in: 'IN',
    input: 'IN',
    out: 'OUT',
    output: 'OUT',
    bi: 'BI',
    bidir: 'BI',
    bidirectional: 'BI',
    io: 'BI',
    passive: 'Passive',
    oc: 'Open Collector',
    'open collector': 'Open Collector',
    open_collector: 'Open Collector',
    oe: 'Open Emitter',
    'open emitter': 'Open Emitter',
    open_emitter: 'Open Emitter',
    power: 'Power',
    pwr: 'Power',
    power_in: 'Power',
    power_out: 'Power',
    ground: 'Ground',
    gnd: 'Ground',
    hiz: 'HIZ',
    terminator: 'Terminator',
    undefined: 'Undefined',
    nc: 'Undefined',
  };
  if (!raw) return 'Undefined';
  return map[raw.trim().toLowerCase()] ?? 'Undefined';
}

function normalizePinShape(raw?: string): SymbolPinShape {
  const map: Record<string, SymbolPinShape> = {
    none: 'None',
    inverted: 'Inverted',
    dot: 'Inverted',
    clock: 'Clock',
    clk: 'Clock',
    'inverted clock': 'Inverted Clock',
    inverted_clock: 'Inverted Clock',
  };
  if (!raw) return 'None';
  return map[raw.trim().toLowerCase()] ?? 'None';
}

const POWER_POS_NAME_RE =
  /^(?:VCC|VDD|VIN|VBUS|VBAT|VSYS|AVDD|DVDD|PVDD|IOVDD|VDDIO|VREF|VP|V\+|3V3|5V|12V|24V|1V8|2V5|\+\d)/i;
const GROUND_NAME_RE =
  /^(?:GND|VSS|AGND|DGND|PGND|CGND|SGND|AVSS|DVSS|EP|EPAD|THERMAL|PAD|SHIELD|CASE|GND_\w+|VSS_\w+)$/i;
const OUTPUT_NAME_RE =
  /^(?:OUT|VOUT|SW|LX|TX|TXD|MOSI|SDO|MISO|PWM|DRV|GATE|LED|DO|DOUT|Q\d*|Y\d*|INT|IRQ|ALERT|PG|PGOOD|STAT|RDY|BUSY|DAC)/i;

function inferPinSide(pin: SymbolPinSpec, electricalType: SymbolPinElectricalType): SymbolPinSideInput {
  if (pin.side === 'left' || pin.side === 'right' || pin.side === 'top' || pin.side === 'bottom') {
    return pin.side;
  }
  const nm = pin.name.trim();
  if (electricalType === 'Ground' || GROUND_NAME_RE.test(nm)) return 'bottom';
  if (electricalType === 'Power' || POWER_POS_NAME_RE.test(nm)) return 'top';
  if (
    electricalType === 'OUT' ||
    electricalType === 'Open Collector' ||
    electricalType === 'Open Emitter' ||
    OUTPUT_NAME_RE.test(nm)
  ) {
    return 'right';
  }
  return 'left';
}

/**
 * Pure deterministic functional schematic symbol layout planner.
 * Guarantees:
 * - Every pin tip and rectangle corner lies strictly on the 10-mil grid (multiples of 10).
 * - Functional grouping (left=input/ctrl/bus, right=output/drive, top=power, bottom=ground) with visual group gaps.
 * - Body auto-sized to prevent pin-name text collisions across left<->right and top<->bottom.
 * - Outward pin orientation strictly verified for EasyEDA Pro SCH_PrimitivePin.create.
 */
export function planFunctionalSymbolLayout(spec: SymbolBuildSpec): PlannedSymbolLayout {
  if (!Array.isArray(spec.pins) || spec.pins.length === 0) {
    throw new Error('符号至少需要 1 个引脚定义 (symbol.pins 不能为空)');
  }

  const pinLength = Math.max(10, snapGrid(spec.pin_length ?? 20, SCH_GRID_STEP));
  const pinSpacing = Math.max(10, snapGrid(spec.pin_spacing ?? 10, SCH_GRID_STEP));
  const groupGap = Math.max(0, snapGrid(spec.group_gap ?? 10, SCH_GRID_STEP));

  interface BucketPin {
    pin: SymbolPinSpec;
    electricalType: SymbolPinElectricalType;
    shape: SymbolPinShape;
    side: SymbolPinSideInput;
    nc: boolean;
    group: string;
  }

  const buckets: Record<SymbolPinSideInput, BucketPin[]> = {
    left: [],
    right: [],
    top: [],
    bottom: [],
  };

  for (const p of spec.pins) {
    const number = String(p.number ?? '').trim();
    const name = String(p.name ?? '').trim() || number;
    if (!number) {
      throw new Error(`发现空引脚编号 (name="${name}")`);
    }
    const electricalType = normalizePinType(p.electrical_type);
    const shape = normalizePinShape(p.shape);
    const nc = p.nc === true || /^NC(?:\d*)$/i.test(name);
    const side = inferPinSide({ ...p, number, name }, electricalType);
    buckets[side].push({
      pin: { ...p, number, name },
      electricalType,
      shape,
      side,
      nc,
      group: (p.group ?? '').trim(),
    });
  }

  // Build slot offsets along each edge (preserving user order, adding groupGap when `group` changes)
  const buildEdgeOffsets = (items: BucketPin[]): { offsets: number[]; span: number } => {
    if (items.length === 0) return { offsets: [], span: 0 };
    const raw: number[] = [];
    let cursor = 0;
    for (let i = 0; i < items.length; i++) {
      if (i > 0) {
        cursor += pinSpacing;
        if (groupGap > 0 && items[i].group && items[i - 1].group && items[i].group !== items[i - 1].group) {
          cursor += groupGap;
        }
      }
      raw.push(cursor);
    }
    const span = raw[raw.length - 1] - raw[0];
    // Center around 0, snapped to 10-grid
    const mid = snapGrid(span / 2, SCH_GRID_STEP);
    return { offsets: raw.map((v) => snapGrid(v - mid, SCH_GRID_STEP)), span };
  };

  const leftSlots = buildEdgeOffsets(buckets.left);
  const rightSlots = buildEdgeOffsets(buckets.right);
  const topSlots = buildEdgeOffsets(buckets.top);
  const bottomSlots = buildEdgeOffsets(buckets.bottom);

  const maxLeftNameChars = buckets.left.reduce((m, b) => Math.max(m, b.pin.name.length), 0);
  const maxRightNameChars = buckets.right.reduce((m, b) => Math.max(m, b.pin.name.length), 0);
  const maxTopNameChars = buckets.top.reduce((m, b) => Math.max(m, b.pin.name.length), 0);
  const maxBottomNameChars = buckets.bottom.reduce((m, b) => Math.max(m, b.pin.name.length), 0);

  // Width: accommodate left+right pin labels + center gap AND top/bottom pin spans
  const charUnit = 5.5; // ~55mil per character at default symbol pin font
  const horizontalLabelNeed = (maxLeftNameChars + maxRightNameChars) * charUnit + 30;
  const topBottomSpanNeed = Math.max(topSlots.span, bottomSlots.span) + 40;
  const minBodyW = Math.max(60, horizontalLabelNeed, topBottomSpanNeed);
  const halfW = ceilGrid(minBodyW / 2, SCH_GRID_STEP);

  // Height: accommodate left/right pin spans AND top+bottom pin labels
  const verticalSpanNeed = Math.max(leftSlots.span, rightSlots.span) + 40;
  const verticalLabelNeed = (maxTopNameChars + maxBottomNameChars) * charUnit + 30;
  const minBodyH = Math.max(40, verticalSpanNeed, verticalLabelNeed);
  const halfH = ceilGrid(minBodyH / 2, SCH_GRID_STEP);

  const bodyBBox: BBox = {
    minX: -halfW,
    maxX: halfW,
    minY: -halfH,
    maxY: halfH,
  };

  const plannedPins: PlannedSymbolPin[] = [];

  // Left pins: ordered top-to-bottom (higher Y first), tip at bodyMinX - pinLength, outward rotation = 180 (stem extends right into body)
  for (let i = 0; i < buckets.left.length; i++) {
    const b = buckets.left[i];
    const y = snapGrid(-leftSlots.offsets[i], SCH_GRID_STEP);
    plannedPins.push({
      number: b.pin.number,
      name: b.pin.name,
      side: 'left',
      x: bodyBBox.minX - pinLength,
      y,
      createRotation: 180,
      outwardRotation: 180,
      length: pinLength,
      electricalType: b.electricalType,
      shape: b.shape,
      nc: b.nc,
    });
  }

  // Right pins: ordered top-to-bottom, tip at bodyMaxX + pinLength, outward rotation = 0 (stem extends left into body)
  for (let i = 0; i < buckets.right.length; i++) {
    const b = buckets.right[i];
    const y = snapGrid(-rightSlots.offsets[i], SCH_GRID_STEP);
    plannedPins.push({
      number: b.pin.number,
      name: b.pin.name,
      side: 'right',
      x: bodyBBox.maxX + pinLength,
      y,
      createRotation: 0,
      outwardRotation: 0,
      length: pinLength,
      electricalType: b.electricalType,
      shape: b.shape,
      nc: b.nc,
    });
  }

  // Top pins: ordered left-to-right, tip at bodyMaxY + pinLength, outward rotation = 90 (stem extends down into body)
  for (let i = 0; i < buckets.top.length; i++) {
    const b = buckets.top[i];
    const x = snapGrid(topSlots.offsets[i], SCH_GRID_STEP);
    plannedPins.push({
      number: b.pin.number,
      name: b.pin.name,
      side: 'top',
      x,
      y: bodyBBox.maxY + pinLength,
      createRotation: 90,
      outwardRotation: 90,
      length: pinLength,
      electricalType: b.electricalType,
      shape: b.shape,
      nc: b.nc,
    });
  }

  // Bottom pins: ordered left-to-right, tip at bodyMinY - pinLength, outward rotation = 270 (stem extends up into body)
  for (let i = 0; i < buckets.bottom.length; i++) {
    const b = buckets.bottom[i];
    const x = snapGrid(bottomSlots.offsets[i], SCH_GRID_STEP);
    plannedPins.push({
      number: b.pin.number,
      name: b.pin.name,
      side: 'bottom',
      x,
      y: bodyBBox.minY - pinLength,
      createRotation: 270,
      outwardRotation: 270,
      length: pinLength,
      electricalType: b.electricalType,
      shape: b.shape,
      nc: b.nc,
    });
  }

  const labelText = (spec.body_label ?? spec.name ?? '').trim();

  return {
    bodyBBox,
    rect: {
      topLeftX: bodyBBox.minX,
      topLeftY: bodyBBox.maxY,
      width: bodyBBox.maxX - bodyBBox.minX,
      height: bodyBBox.maxY - bodyBBox.minY,
    },
    pins: plannedPins,
    ...(labelText ? { bodyLabel: { x: 0, y: 0, text: labelText } } : {}),
  };
}

/**
 * Expand declarative Tier-3 custom footprint spec (including header_array & mounting_holes)
 * into normalized millimeter pad records ready for pre-flight validation and EasyEDA mil rendering.
 */
export function expandCustomFootprintPads(spec: CustomFootprintSpec): {
  pads: CustomPadSpec[];
  normalized: NormalizedFootprintPad[];
} {
  const out: CustomPadSpec[] = [];

  if (Array.isArray(spec.pads)) {
    for (const p of spec.pads) {
      out.push({ ...p, number: String(p.number ?? '').trim() });
    }
  }

  if (spec.header_array) {
    const h = spec.header_array;
    const count = Math.max(1, Math.trunc(h.count));
    const rows = Math.max(1, Math.trunc(h.rows ?? 1));
    const cols = Math.ceil(count / rows);
    const pitch = Number(h.pitch_mm);
    const rowSpacing = Number(h.row_spacing_mm ?? pitch);
    const drill = Number(h.drill_mm ?? (pitch >= 2.5 ? 1.0 : pitch >= 1.9 ? 0.8 : 0.65));
    const padDia = Number(h.pad_diameter_mm ?? Math.max(drill + 0.6, Math.min(pitch - 0.35, drill + 0.8)));
    const dir = h.direction === 'y' ? 'y' : 'x';
    const startPin = Math.trunc(h.start_pin_number ?? 1);
    const numbering = h.numbering ?? (rows > 1 ? 'zig_zag' : 'sequential');

    // Default centered at (0, 0) unless explicit start_x_mm / start_y_mm provided
    const spanPrimary = (cols - 1) * pitch;
    const spanSecondary = (rows - 1) * rowSpacing;
    const startX = h.start_x_mm !== undefined ? h.start_x_mm : dir === 'x' ? -spanPrimary / 2 : -spanSecondary / 2;
    const startY = h.start_y_mm !== undefined ? h.start_y_mm : dir === 'x' ? -spanSecondary / 2 : -spanPrimary / 2;

    for (let idx = 0; idx < count; idx++) {
      let col: number;
      let row: number;
      if (rows === 1) {
        col = idx;
        row = 0;
      } else if (numbering === 'dip') {
        if (idx < cols) {
          col = idx;
          row = 0;
        } else {
          col = cols - 1 - (idx - cols);
          row = 1;
        }
      } else if (numbering === 'zig_zag') {
        col = Math.floor(idx / rows);
        row = idx % rows;
      } else {
        row = Math.floor(idx / cols);
        col = idx % cols;
      }

      const xMm = dir === 'x' ? startX + col * pitch : startX + row * rowSpacing;
      const yMm = dir === 'x' ? startY + row * rowSpacing : startY + col * pitch;
      const padNum =
        Array.isArray(h.pin_numbers) && h.pin_numbers[idx] != null
          ? String(h.pin_numbers[idx]).trim()
          : String(startPin + idx);

      out.push({
        number: padNum,
        type: 'pth',
        shape: idx === 0 && h.pad1_square !== false ? 'rect' : 'round',
        x_mm: round3(xMm),
        y_mm: round3(yMm),
        width_mm: round3(padDia),
        height_mm: round3(padDia),
        hole_diameter_mm: round3(drill),
        layer: 'multi',
      });
    }
  }

  if (Array.isArray(spec.mounting_holes)) {
    for (let i = 0; i < spec.mounting_holes.length; i++) {
      const mh = spec.mounting_holes[i];
      const plated = mh.plated === true;
      const drill = Number(mh.drill_mm);
      const outer = Number(mh.pad_diameter_mm ?? (plated ? drill + 1.0 : drill));
      out.push({
        number: (mh.number ?? (plated ? `MH${i + 1}` : '')).trim(),
        type: plated ? 'pth' : 'npth',
        shape: 'round',
        x_mm: round3(mh.x_mm),
        y_mm: round3(mh.y_mm),
        width_mm: round3(outer),
        height_mm: round3(outer),
        hole_diameter_mm: round3(drill),
        layer: 'multi',
      });
    }
  }

  const normalized = out.map((p) => normalizeCustomPadToMm(p));
  return { pads: out, normalized };
}

function rotatedRectBBox(cx: number, cy: number, w: number, h: number, rotDeg: number): BBox {
  const rad = ((rotDeg || 0) * Math.PI) / 180;
  const c = Math.abs(Math.cos(rad));
  const s = Math.abs(Math.sin(rad));
  const halfW = (w * c + h * s) / 2;
  const halfH = (w * s + h * c) / 2;
  return {
    minX: round3(cx - halfW),
    maxX: round3(cx + halfW),
    minY: round3(cy - halfH),
    maxY: round3(cy + halfH),
  };
}

function normalizeCustomPadToMm(p: CustomPadSpec): NormalizedFootprintPad {
  const layerIds =
    p.type === 'pth' || p.type === 'npth' || p.layer === 'multi'
      ? [1, 2, 12]
      : p.layer === 'bottom'
        ? [2]
        : [1];
  const hasHole = p.type === 'pth' || p.type === 'npth' || (p.hole_diameter_mm ?? 0) > 0 || (p.slot_length_mm ?? 0) > 0;
  const isMechanical = p.type === 'npth' || (!p.number && hasHole);
  return {
    padNumber: p.number,
    xMm: round3(p.x_mm),
    yMm: round3(p.y_mm),
    widthMm: round3(p.width_mm),
    heightMm: round3(p.height_mm),
    rotation: Number(p.rotation ?? 0),
    plated: p.type === 'pth' || (p.type === 'smd' && !hasHole),
    hasHole,
    ...(p.hole_diameter_mm != null ? { holeDiameterMm: round3(p.hole_diameter_mm) } : {}),
    ...(p.slot_length_mm != null ? { slotLengthMm: round3(p.slot_length_mm) } : {}),
    ...(p.slot_width_mm != null ? { slotWidthMm: round3(p.slot_width_mm) } : {}),
    layerIds,
    bboxMm: rotatedRectBBox(p.x_mm, p.y_mm, p.width_mm, p.height_mm, p.rotation ?? 0),
    isMechanical,
  };
}

/**
 * Convert native `lib_Footprint.getGeometry` pads (in mil) to normalized mm pads.
 */
export function normalizeNativeFootprintGeometryPads(rawGeom: Record<string, unknown>): NormalizedFootprintPad[] {
  const rawPads = Array.isArray(rawGeom.pads) ? (rawGeom.pads as Array<Record<string, unknown>>) : [];
  const out: NormalizedFootprintPad[] = [];
  for (const p of rawPads) {
    const padNumber = String(p.padNumber ?? '').trim();
    const xMm = round3(Number(p.x ?? 0) * MIL_TO_MM);
    const yMm = round3(Number(p.y ?? 0) * MIL_TO_MM);
    const widthMm = round3(Math.abs(Number(p.width ?? 0)) * MIL_TO_MM);
    const heightMm = round3(Math.abs(Number(p.height ?? 0)) * MIL_TO_MM);
    const rotation = Number(p.rotation ?? 0);
    const plated = p.plated !== false;
    const holeDiameterMm =
      typeof p.holeDiameter === 'number' && Number.isFinite(p.holeDiameter) && p.holeDiameter > 0
        ? round3(p.holeDiameter * MIL_TO_MM)
        : undefined;
    const slotObj = p.slotSize && typeof p.slotSize === 'object' ? (p.slotSize as Record<string, unknown>) : undefined;
    const slotLengthMm =
      slotObj && Number.isFinite(Number(slotObj.length)) ? round3(Number(slotObj.length) * MIL_TO_MM) : undefined;
    const slotWidthMm =
      slotObj && Number.isFinite(Number(slotObj.width)) ? round3(Number(slotObj.width) * MIL_TO_MM) : undefined;
    const hasHole = Boolean(holeDiameterMm || slotLengthMm || p.holeType);
    const layerIds = Array.isArray(p.layerIds)
      ? p.layerIds.map(Number).filter(Number.isFinite)
      : hasHole
        ? [1, 2, 12]
        : [1];
    const rawBbox = p.bbox && typeof p.bbox === 'object' ? (p.bbox as Record<string, unknown>) : undefined;
    const bboxMm: BBox =
      rawBbox &&
      [rawBbox.minX, rawBbox.minY, rawBbox.maxX, rawBbox.maxY].every((v) => Number.isFinite(Number(v)))
        ? {
            minX: round3(Math.min(Number(rawBbox.minX), Number(rawBbox.maxX)) * MIL_TO_MM),
            maxX: round3(Math.max(Number(rawBbox.minX), Number(rawBbox.maxX)) * MIL_TO_MM),
            minY: round3(Math.min(Number(rawBbox.minY), Number(rawBbox.maxY)) * MIL_TO_MM),
            maxY: round3(Math.max(Number(rawBbox.minY), Number(rawBbox.maxY)) * MIL_TO_MM),
          }
        : rotatedRectBBox(xMm, yMm, widthMm, heightMm, rotation);
    const isMechanical = !plated && hasHole;
    out.push({
      padNumber,
      xMm,
      yMm,
      widthMm,
      heightMm,
      rotation,
      plated,
      hasHole,
      ...(holeDiameterMm !== undefined ? { holeDiameterMm } : {}),
      ...(slotLengthMm !== undefined ? { slotLengthMm } : {}),
      ...(slotWidthMm !== undefined ? { slotWidthMm } : {}),
      layerIds,
      bboxMm,
      isMechanical,
    });
  }
  return out;
}

function layersShareCopper(a: number[], b: number[]): boolean {
  const expand = (ids: number[]): Set<number> => {
    const s = new Set<number>();
    for (const id of ids) {
      if (id === 12) {
        s.add(1);
        s.add(2);
        s.add(12);
      } else {
        s.add(id);
      }
    }
    return s;
  };
  const sa = expand(a);
  for (const id of expand(b)) {
    if (sa.has(id)) return true;
  }
  return false;
}

function bboxEdgeGapMm(a: BBox, b: BBox): number {
  const dx = Math.max(a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(a.minY - b.maxY, b.minY - a.maxY);
  if (dx < 0 && dy < 0) {
    // Overlapping: return negative penetration depth
    return round3(Math.max(dx, dy));
  }
  if (dx >= 0 && dy >= 0) {
    return round3(Math.hypot(dx, dy));
  }
  return round3(Math.max(dx, dy));
}

/**
 * Hard Gate #1: Evidence validation (no hallucinated IC pinouts or land patterns).
 */
export function validateEvidenceRequirement(
  input: BuildCustomDeviceInput,
  projectDir?: string,
): { issues: ValidationIssue[]; requiresHumanReview: boolean } {
  const issues: ValidationIssue[] = [];
  const ev = input.evidence;
  if (!ev || typeof ev !== 'object') {
    issues.push({
      code: 'evidence_missing',
      severity: 'error',
      message: '缺少 evidence 证据字段：请提供 Datasheet 路径/页码（IC/连接器）或公开模块规格摘要（淘宝模块）。',
    });
    return { issues, requiresHumanReview: true };
  }

  const tier: 1 | 2 | 3 =
    input.footprint.mode === 'reuse' ? 1 : input.footprint.mode === 'wizard' ? 2 : 3;
  const dsPath = (ev.datasheet_path ?? '').trim();
  const sourceNote = (ev.source_note ?? '').trim();
  const humanConfirmed = ev.human_confirmed === true;

  if (ev.category === 'ic' || ev.category === 'connector') {
    if (!humanConfirmed) {
      if (!dsPath) {
        issues.push({
          code: 'datasheet_required',
          severity: 'error',
          message:
            'A 类器件（IC/连接器）必须提供原厂 PDF 手册路径 evidence.datasheet_path（或先通过 ask_user 获用户确认并传 human_confirmed=true + source_note），禁止凭记忆盲画引脚与封装！',
        });
      } else if (projectDir) {
        const resolved = path.isAbsolute(dsPath) ? dsPath : path.resolve(projectDir, dsPath);
        if (!fsSync.existsSync(resolved)) {
          issues.push({
            code: 'datasheet_file_not_found',
            severity: 'error',
            message: `evidence.datasheet_path 文件不存在: ${dsPath}（请先用 fetch_datasheet 下载或请用户放入 .eda-agent/datasheets/）`,
          });
        }
      }
      if (!ev.pinout_page || ev.pinout_page < 1) {
        issues.push({
          code: 'pinout_page_required',
          severity: 'error',
          message: 'A 类器件必须填写 evidence.pinout_page（Datasheet 引脚定义表所在页码，>=1）。',
        });
      }
      if ((tier === 2 || tier === 3) && (!ev.land_pattern_page || ev.land_pattern_page < 1)) {
        issues.push({
          code: 'land_pattern_page_required',
          severity: 'error',
          message: `Tier ${tier} 自建封装必须填写 evidence.land_pattern_page（Datasheet 机械尺寸/推荐焊盘页码，>=1）。`,
        });
      }
    } else if (!sourceNote && !dsPath) {
      issues.push({
        code: 'human_confirmed_source_required',
        severity: 'error',
        message: 'human_confirmed=true 时仍需填写 evidence.source_note 说明用户确认的尺寸/引脚来源。',
      });
    }
  } else {
    // Class B: finished module (OLED, sensor breakout, radar/voice module) or other
    if (!sourceNote && !dsPath) {
      issues.push({
        code: 'module_source_required',
        severity: 'error',
        message:
          'B 类模块/其它器件必须提供 evidence.source_note（记录搜索富摘要/开源 Wiki/卖家规格来源与关键尺寸）或 datasheet_path。',
      });
    }
  }

  // Human review policy (Option A): Tier 3 custom footprints, Class B modules, or unconfirmed non-datasheet builds require user visual check.
  const requiresHumanReview =
    !humanConfirmed && (tier === 3 || ev.category === 'module' || ev.category === 'other' || !dsPath);

  return { issues, requiresHumanReview };
}

/**
 * Hard Gate #2: Pin <-> Pad 1:1 Consistency Check.
 */
export function validatePinPadMapping(
  symbolPins: Array<{ pinNumber: string; pinName?: string; nc?: boolean }>,
  footprintPads: NormalizedFootprintPad[],
  options?: {
    allowExtraThermalPads?: boolean;
    pinPadAliases?: Record<string, string[]>;
  },
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const seenPins = new Set<string>();
  const duplicatePins = new Set<string>();
  const activeSymbolPinNums = new Set<string>();

  for (const pin of symbolPins) {
    const num = String(pin.pinNumber ?? '').trim();
    if (!num) {
      issues.push({ code: 'empty_symbol_pin', severity: 'error', message: '符号存在空编号引脚' });
      continue;
    }
    const key = num.toUpperCase();
    if (seenPins.has(key)) {
      duplicatePins.add(num);
    } else {
      seenPins.add(key);
    }
    const isNc = pin.nc === true || /^NC(?:\d*)$/i.test(String(pin.pinName ?? '').trim());
    if (!isNc) {
      activeSymbolPinNums.add(key);
    }
  }

  for (const dup of duplicatePins) {
    issues.push({
      code: 'duplicate_symbol_pin',
      severity: 'error',
      message: `符号中存在重复引脚编号 "${dup}"（同一编号请勿重复创建，多电源/多地请按封装实际焊盘编号分别建脚）`,
    });
  }

  const electricalPadNums = new Set<string>();
  for (const pad of footprintPads) {
    if (pad.isMechanical) continue;
    const num = pad.padNumber.trim();
    if (!num) continue;
    if (/^(?:MH|NPTH|HOLE)\d*$/i.test(num) && !seenPins.has(num.toUpperCase())) continue;
    electricalPadNums.add(num.toUpperCase());
  }

  if (electricalPadNums.size === 0) {
    issues.push({
      code: 'footprint_no_electrical_pads',
      severity: 'error',
      message: '封装中未检测到任何带编号的电气焊盘，无法绑定器件！',
    });
    return issues;
  }

  const aliasMap = new Map<string, string[]>();
  for (const [k, v] of Object.entries(options?.pinPadAliases ?? {})) {
    aliasMap.set(
      k.trim().toUpperCase(),
      (Array.isArray(v) ? v : [v]).map((s) => String(s).trim().toUpperCase()).filter(Boolean),
    );
  }

  const mappedPads = new Set<string>();
  const missingPads: string[] = [];

  for (const pinKey of activeSymbolPinNums) {
    if (electricalPadNums.has(pinKey)) {
      mappedPads.add(pinKey);
      continue;
    }
    const aliases = aliasMap.get(pinKey) ?? [];
    const matchedAlias = aliases.filter((a) => electricalPadNums.has(a));
    if (matchedAlias.length > 0) {
      for (const m of matchedAlias) mappedPads.add(m);
      continue;
    }
    missingPads.push(pinKey);
  }

  if (missingPads.length > 0) {
    issues.push({
      code: 'symbol_pin_missing_in_footprint',
      severity: 'error',
      message: `符号引脚与封装焊盘不匹配：以下符号引脚在封装中找不到对应编号焊盘: ${missingPads.join(', ')}（封装现有焊盘: ${Array.from(electricalPadNums).slice(0, 32).join(', ')}）`,
    });
  }

  // Check orphan electrical pads in footprint
  const THERMAL_OR_SHIELD_RE = /^(?:EP|EPAD|THERMAL|TAB|SHIELD|S\d+|G\d+|CASE|0|PAD)$/i;
  const orphanPads: string[] = [];
  const thermalOrphans: string[] = [];
  for (const padKey of electricalPadNums) {
    if (mappedPads.has(padKey) || seenPins.has(padKey)) continue;
    if (options?.allowExtraThermalPads !== false && THERMAL_OR_SHIELD_RE.test(padKey)) {
      thermalOrphans.push(padKey);
    } else {
      orphanPads.push(padKey);
    }
  }

  if (thermalOrphans.length > 0) {
    issues.push({
      code: 'unmapped_thermal_pad',
      severity: 'warning',
      message: `封装包含未在符号中显式引出的散热/屏蔽焊盘: ${thermalOrphans.join(', ')}（如数据手册要求散热焊盘接地，强烈建议在符号底部增加对应引脚并接 GND）`,
    });
  }
  if (orphanPads.length > 0) {
    issues.push({
      code: 'unmapped_footprint_pad',
      severity: 'warning',
      message: `封装存在未映射到符号引脚的编号焊盘: ${orphanPads.join(', ')}（请确认是否为 NC 脚或漏建引脚）`,
    });
  }

  return issues;
}

/**
 * Hard Gate #3: Footprint physical manufacturing validation (JLCPCB DFM red lines).
 */
export function validateFootprintManufacturing(
  pads: NormalizedFootprintPad[],
  options?: {
    minClearanceMm?: number;
    allowOffcenterOrigin?: boolean;
  },
): FootprintManufacturingReport {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const minClearance = Math.max(MIN_PAD_CLEARANCE_MM, Number(options?.minClearanceMm ?? MIN_PAD_CLEARANCE_MM));

  const electricalPads = pads.filter((p) => !p.isMechanical);
  const mechanicalHoles = pads.filter((p) => p.isMechanical);

  if (pads.length === 0) {
    errors.push({
      code: 'empty_footprint',
      severity: 'error',
      message: '封装没有任何焊盘或孔位',
    });
    return {
      ok: false,
      pad_count: 0,
      electrical_pad_count: 0,
      mechanical_hole_count: 0,
      min_clearance_mm: null,
      min_clearance_pair: null,
      span_x_mm: 0,
      span_y_mm: 0,
      centroid_mm: { x: 0, y: 0 },
      errors,
      warnings,
    };
  }

  // 1. Per-pad dimension & annular ring checks
  for (const p of pads) {
    const label = p.padNumber || `(${p.xMm},${p.yMm})`;
    if (p.widthMm <= 0 || p.heightMm <= 0) {
      errors.push({
        code: 'invalid_pad_size',
        severity: 'error',
        message: `焊盘 "${label}" 尺寸非法: ${p.widthMm}×${p.heightMm}mm`,
      });
      continue;
    }
    if (p.hasHole) {
      const holeDia = p.holeDiameterMm ?? p.slotWidthMm ?? 0;
      if (holeDia > 0 && holeDia < HARD_MIN_DRILL_MM) {
        errors.push({
          code: 'drill_too_small',
          severity: 'error',
          message: `焊盘 "${label}" 钻孔直径 ${holeDia}mm 小于工艺下限 ${HARD_MIN_DRILL_MM}mm`,
        });
      } else if (holeDia > 0 && holeDia < RECOMMENDED_MIN_DRILL_MM) {
        warnings.push({
          code: 'drill_below_standard',
          severity: 'warning',
          message: `焊盘 "${label}" 钻孔直径 ${holeDia}mm 小于嘉立创标准免费下限 ${RECOMMENDED_MIN_DRILL_MM}mm`,
        });
      }
      if (p.plated && holeDia > 0) {
        const minOuter = Math.min(p.widthMm, p.heightMm);
        const annularRing = round3((minOuter - holeDia) / 2);
        if (annularRing < MIN_ANNULAR_RING_MM - 0.002) {
          errors.push({
            code: 'annular_ring_violation',
            severity: 'error',
            message: `通孔焊盘 "${label}" 焊环宽度仅 ${annularRing}mm（焊盘 ${minOuter}mm，钻孔 ${holeDia}mm），低于红线 ${MIN_ANNULAR_RING_MM}mm（外径至少需 >= 钻孔 + 0.254mm）`,
          });
        }
      }
    }
  }

  // 2. Pairwise pad-to-pad clearance check across distinct pad numbers sharing copper
  let minGap: number | null = null;
  let minPair: [string, string] | null = null;
  let clearanceErrorCount = 0;

  for (let i = 0; i < pads.length; i++) {
    const a = pads[i];
    if (a.isMechanical) continue;
    for (let j = i + 1; j < pads.length; j++) {
      const b = pads[j];
      if (b.isMechanical) continue;
      // Same electrical pad number (e.g. segmented EP / split pads) may intentionally touch
      if (a.padNumber && b.padNumber && a.padNumber.toUpperCase() === b.padNumber.toUpperCase()) {
        continue;
      }
      if (!layersShareCopper(a.layerIds, b.layerIds)) continue;
      const gap = bboxEdgeGapMm(a.bboxMm, b.bboxMm);
      const nameA = a.padNumber || `#${i + 1}`;
      const nameB = b.padNumber || `#${j + 1}`;
      if (minGap === null || gap < minGap) {
        minGap = gap;
        minPair = [nameA, nameB];
      }
      if (gap < 0) {
        if (clearanceErrorCount < 8) {
          errors.push({
            code: 'pad_overlap',
            severity: 'error',
            message: `焊盘 "${nameA}" 与 "${nameB}" 发生铜皮重叠（重叠深度 ${Math.abs(gap)}mm），会导致短路！`,
          });
        }
        clearanceErrorCount++;
      } else if (gap < minClearance - 0.002) {
        if (clearanceErrorCount < 8) {
          errors.push({
            code: 'pad_clearance_violation',
            severity: 'error',
            message: `焊盘 "${nameA}" 与 "${nameB}" 边缘净距仅 ${gap}mm，小于最小安全间距 ${minClearance}mm (5mil)！`,
          });
        }
        clearanceErrorCount++;
      }
    }
  }
  if (clearanceErrorCount > 8) {
    errors.push({
      code: 'pad_clearance_overflow',
      severity: 'error',
      message: `其余 ${clearanceErrorCount - 8} 对焊盘同样存在重叠或间距违规，请核对 pitch 与焊盘宽高`,
    });
  }

  // 3. Origin & span calculation
  const minX = Math.min(...pads.map((p) => p.bboxMm.minX));
  const maxX = Math.max(...pads.map((p) => p.bboxMm.maxX));
  const minY = Math.min(...pads.map((p) => p.bboxMm.minY));
  const maxY = Math.max(...pads.map((p) => p.bboxMm.maxY));
  const spanX = round3(maxX - minX);
  const spanY = round3(maxY - minY);
  const cx = round3((minX + maxX) / 2);
  const cy = round3((minY + maxY) / 2);
  const maxSpan = Math.max(spanX, spanY, 1);

  if (!options?.allowOffcenterOrigin && Math.hypot(cx, cy) > Math.max(1.0, maxSpan * 0.25)) {
    warnings.push({
      code: 'footprint_origin_offcenter',
      severity: 'warning',
      message: `封装焊盘几何中心位于 (${cx}, ${cy})mm，偏离封装原点 (0,0) 较远；如非刻意以 Pin1/板边为原点，建议将焊盘整体居中到 (0,0) 以避免 PCB 旋转偏心`,
    });
  }

  return {
    ok: errors.length === 0,
    pad_count: pads.length,
    electrical_pad_count: electricalPads.length,
    mechanical_hole_count: mechanicalHoles.length,
    min_clearance_mm: minGap,
    min_clearance_pair: minPair,
    span_x_mm: spanX,
    span_y_mm: spanY,
    centroid_mm: { x: cx, y: cy },
    errors,
    warnings,
  };
}

function estimatePitchMm(pads: NormalizedFootprintPad[]): number | null {
  const elec = pads.filter((p) => !p.isMechanical);
  if (elec.length < 2) return null;
  let minDist = Infinity;
  for (let i = 0; i < Math.min(elec.length, 64); i++) {
    for (let j = i + 1; j < Math.min(elec.length, 64); j++) {
      const d = Math.hypot(elec[i].xMm - elec[j].xMm, elec[i].yMm - elec[j].yMm);
      if (d > 0.15 && d < minDist) minDist = d;
    }
  }
  return Number.isFinite(minDist) ? round3(minDist) : null;
}

function extractSerializedBlobBuffer(raw: unknown): Buffer | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.__edaBlob === true && typeof obj.base64 === 'string' && obj.base64.length > 0) {
    return Buffer.from(obj.base64, 'base64');
  }
  if (obj.ok === true && obj.value) {
    return extractSerializedBlobBuffer(obj.value);
  }
  return null;
}

export function getCustomLibManifestPath(projectDir: string): string {
  return path.join(projectDir, '.eda-agent', 'custom-lib', 'manifest.json');
}

export function readCustomLibraryManifestSync(projectDir: string): CustomLibraryManifest {
  const p = getCustomLibManifestPath(projectDir);
  try {
    if (fsSync.existsSync(p)) {
      const parsed = JSON.parse(fsSync.readFileSync(p, 'utf8')) as Partial<CustomLibraryManifest>;
      if (parsed && Array.isArray(parsed.entries)) {
        return {
          version: 1,
          updated_at: typeof parsed.updated_at === 'string' ? parsed.updated_at : new Date().toISOString(),
          entries: parsed.entries,
        };
      }
    }
  } catch {
    // ignore corrupted manifest and treat as empty
  }
  return { version: 1, updated_at: new Date().toISOString(), entries: [] };
}

export async function upsertCustomLibraryManifestEntry(
  projectDir: string,
  entry: CustomLibraryManifestEntry,
): Promise<string> {
  const manifestPath = getCustomLibManifestPath(projectDir);
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  const current = readCustomLibraryManifestSync(projectDir);
  const idx = current.entries.findIndex(
    (e) => e.device_uuid === entry.device_uuid || e.device_name.toLowerCase() === entry.device_name.toLowerCase(),
  );
  if (idx >= 0) {
    current.entries[idx] = { ...current.entries[idx], ...entry, created_at: current.entries[idx].created_at };
  } else {
    current.entries.push(entry);
  }
  current.updated_at = new Date().toISOString();
  await fs.writeFile(manifestPath, JSON.stringify(current, null, 2) + '\n', 'utf8');
  return manifestPath.replace(/\\/g, '/');
}

async function safeSearchLibraryItems(
  bridge: EdaBridge,
  apiPrefix: 'lib_Footprint' | 'lib_Symbol' | 'lib_Device',
  query: string,
  libraryUuid: string,
  limit = 50,
): Promise<Array<Record<string, unknown>>> {
  const q = query.trim();
  const buildArgs = (keyword: string): unknown[] =>
    apiPrefix === 'lib_Footprint'
      ? [keyword, libraryUuid, undefined, limit, 1]
      : [keyword, libraryUuid, [], undefined, limit, 1];

  // lib_Symbol.search throws on non-empty keywords in v4.1.x; project/personal libs may also reject keywords
  if (apiPrefix !== 'lib_Symbol' && q) {
    try {
      const res = await bridge.callEda(`${apiPrefix}.search`, buildArgs(q), 12000);
      if (Array.isArray(res) && res.length > 0) {
        return res as Array<Record<string, unknown>>;
      }
    } catch {
      // fall through to empty-keyword list + client-side filter
    }
  }

  try {
    const all = await bridge.callEda(`${apiPrefix}.search`, buildArgs(''), 12000);
    if (!Array.isArray(all)) return [];
    const items = all as Array<Record<string, unknown>>;
    if (!q) return items.slice(0, limit);
    const tokens = q.toLowerCase().split(/[\s,_-]+/).filter(Boolean);
    return items
      .filter((it) => {
        const hay = `${String(it.name ?? '')} ${String(it.description ?? '')}`.toLowerCase();
        return tokens.every((tk) => hay.includes(tk));
      })
      .slice(0, limit);
  } catch {
    return [];
  }
}

async function captureActiveEditorTabId(bridge: EdaBridge): Promise<string | null> {
  try {
    const res = await bridge.evalScript<{ activeTabId: string | null }>(
      `
      const tree = await eda.dmt_EditorControl.getSplitScreenTree();
      const walk = async (node) => {
        if (!node) return null;
        if (node.id) {
          const tabs = await eda.dmt_EditorControl.getTabsBySplitScreenId(node.id);
          if (Array.isArray(tabs)) {
            const active = tabs.find((t) => t && (t.isActive || t.active));
            if (active && active.tabId) return String(active.tabId);
            if (tabs[0] && tabs[0].tabId) return String(tabs[0].tabId);
          }
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) {
            const hit = await walk(ch);
            if (hit) return hit;
          }
        }
        return null;
      };
      return { activeTabId: await walk(tree) };
      `,
      {},
      6000,
    );
    return res?.activeTabId ?? null;
  } catch {
    return null;
  }
}

async function restoreEditorTab(bridge: EdaBridge, tabId: string | null): Promise<void> {
  if (!tabId) return;
  try {
    await bridge.callEda('dmt_EditorControl.activateDocument', [tabId], 5000);
  } catch {
    // non-fatal
  }
}

/**
 * Search EasyEDA Pro libraries for reusable standard footprints and optionally return
 * measured pad geometry (pad count, pitch, span, thermal pad) via `lib_Footprint.getGeometry`.
 */
export async function searchLibraryFootprints(
  bridge: EdaBridge,
  input: SearchLibraryFootprintsInput,
): Promise<SearchLibraryFootprintsResult> {
  const query = String(input.query ?? '').trim();
  const scope = input.scope ?? 'system';
  const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 8)));
  const includeGeom = input.include_geometry !== false;
  const warnings: string[] = [];

  if (!query && scope === 'system') {
    return {
      ok: false,
      query,
      scope,
      count: 0,
      footprints: [],
      error: '搜索系统库封装时请提供关键字（如 "QFN-24-EP_L4.0-W4.0-P0.50"、"MSOP-10"、"SOT-23-6"）',
    };
  }

  const targets: Array<{ scope: 'system' | 'project' | 'personal'; uuid: string }> = [];
  const tryAdd = async (sc: 'system' | 'project' | 'personal', method: string) => {
    try {
      const uuid = await bridge.callEda(method, [], 6000);
      if (typeof uuid === 'string' && uuid.trim()) {
        targets.push({ scope: sc, uuid: uuid.trim() });
      }
    } catch (err) {
      warnings.push(`获取${sc}库 UUID 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  if (scope === 'project' || scope === 'all') await tryAdd('project', 'lib_LibrariesList.getProjectLibraryUuid');
  if (scope === 'system' || scope === 'all') await tryAdd('system', 'lib_LibrariesList.getSystemLibraryUuid');
  if (scope === 'personal' || scope === 'all') await tryAdd('personal', 'lib_LibrariesList.getPersonalLibraryUuid');

  if (targets.length === 0) {
    return {
      ok: false,
      query,
      scope,
      count: 0,
      footprints: [],
      warnings,
      error: '无法连接立创 EDA 专业版库服务或当前未打开工程',
    };
  }

  const results: SearchFootprintResultItem[] = [];
  const seen = new Set<string>();

  for (const t of targets) {
    const items = await safeSearchLibraryItems(bridge, 'lib_Footprint', query, t.uuid, limit);
    for (const raw of items) {
      const uuid = String(raw.uuid ?? '').trim();
      const libUuid = String(raw.libraryUuid ?? t.uuid).trim();
      if (!uuid || seen.has(`${libUuid}:${uuid}`)) continue;
      seen.add(`${libUuid}:${uuid}`);
      results.push({
        uuid,
        library_uuid: libUuid,
        library_scope: t.scope,
        name: String(raw.name ?? '').trim() || uuid,
        ...(typeof raw.description === 'string' && raw.description.trim()
          ? { description: raw.description.trim() }
          : {}),
      });
      if (results.length >= limit) break;
    }
    if (results.length >= limit) break;
  }

  if (includeGeom && results.length > 0) {
    await Promise.all(
      results.map(async (item) => {
        try {
          const rawGeom = (await bridge.callEda(
            'lib_Footprint.getGeometry',
            [item.uuid, item.library_uuid],
            6000,
          )) as Record<string, unknown> | undefined;
          if (!rawGeom || typeof rawGeom !== 'object') return;
          const pads = normalizeNativeFootprintGeometryPads(rawGeom);
          const elec = pads.filter((p) => !p.isMechanical);
          item.pad_count = pads.length;
          item.electrical_pad_count = elec.length;
          item.estimated_pitch_mm = estimatePitchMm(pads);
          item.has_thermal_pad = elec.some((p) => /^(?:EP|EPAD|THERMAL|0|TAB)$/i.test(p.padNumber));
          item.pad_numbers_preview = elec.slice(0, 20).map((p) => p.padNumber);

          const toSize = (box: unknown): { width: number; height: number } | undefined => {
            if (!box || typeof box !== 'object') return undefined;
            const b = box as Record<string, unknown>;
            const vals = [b.minX, b.maxX, b.minY, b.maxY].map(Number);
            if (!vals.every(Number.isFinite)) return undefined;
            return {
              width: round3(Math.abs(vals[1] - vals[0]) * MIL_TO_MM),
              height: round3(Math.abs(vals[3] - vals[2]) * MIL_TO_MM),
            };
          };
          item.body_size_mm = toSize(rawGeom.bodyBBox);
          item.full_size_mm = toSize(rawGeom.fullBBox);
        } catch {
          // non-fatal geometry enrichment error
        }
      }),
    );
  }

  return {
    ok: true,
    query,
    scope,
    count: results.length,
    footprints: results,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/**
 * Inspect an existing device, symbol, or footprint with geometry & optional PNG render export.
 */
export async function inspectLibraryItem(
  bridge: EdaBridge,
  input: InspectLibraryItemInput,
): Promise<InspectLibraryItemResult> {
  const uuid = String(input.uuid ?? '').trim();
  if (!uuid) {
    return { ok: false, kind: input.kind, uuid: '', error: '缺少 uuid' };
  }
  let libUuid = input.library_uuid?.trim();
  if (!libUuid) {
    const sys = await bridge.callEda('lib_LibrariesList.getSystemLibraryUuid', [], 5000).catch(() => undefined);
    libUuid = typeof sys === 'string' && sys.trim() ? sys.trim() : undefined;
  }

  const out: InspectLibraryItemResult = {
    ok: true,
    kind: input.kind,
    uuid,
    ...(libUuid ? { library_uuid: libUuid } : {}),
  };

  let symRef: { uuid: string; libraryUuid: string } | undefined;
  let fpRef: { uuid: string; libraryUuid: string } | undefined;

  try {
    if (input.kind === 'device') {
      let dev = (await bridge.callEda('lib_Device.get', libUuid ? [uuid, libUuid] : [uuid], 8000).catch(
        () => undefined,
      )) as Record<string, unknown> | undefined;
      if (!dev && libUuid === 'project') {
        const projInfo = (await bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000).catch(
          () => undefined,
        )) as { uuid?: unknown } | undefined;
        if (projInfo && typeof projInfo.uuid === 'string' && projInfo.uuid.trim()) {
          dev = (await bridge
            .callEda('lib_Device.get', [uuid, projInfo.uuid.trim()], 8000)
            .catch(() => undefined)) as Record<string, unknown> | undefined;
        }
      }
      // EasyEDA Pro v4.1.x quirk: lib_Device.get(uuid, 'project' | projUuid) throws on project-library
      // devices; fall back to lib_Device.search('', 'project') matched by uuid.
      let fromProjectSearch = false;
      if (!dev) {
        const projItems = await safeSearchLibraryItems(bridge, 'lib_Device', '', 'project', 200);
        const found = projItems.find((d) => String(d.uuid ?? '').trim() === uuid);
        if (found) {
          dev = found;
          fromProjectSearch = true;
        }
      }
      if (!dev) {
        return { ok: false, kind: 'device', uuid, library_uuid: libUuid, error: '未找到指定器件' };
      }
      out.item = dev;
      const assoc = (dev.association ?? {}) as Record<string, unknown>;
      const symObj = (assoc.symbol ?? dev.symbol ?? {}) as Record<string, unknown>;
      const fpObj = (assoc.footprint ?? dev.footprint ?? {}) as Record<string, unknown>;
      const symUuid = String(symObj.uuid ?? assoc.symbolUuid ?? dev.symbolUuid ?? '').trim();
      const symLib = fromProjectSearch
        ? 'project'
        : String(symObj.libraryUuid ?? dev.libraryUuid ?? libUuid ?? 'project').trim();
      const fpUuid = String(fpObj.uuid ?? assoc.footprintUuid ?? dev.footprintUuid ?? '').trim();
      const fpLib = fromProjectSearch
        ? 'project'
        : String(fpObj.libraryUuid ?? dev.libraryUuid ?? libUuid ?? 'project').trim();
      if (symUuid && symLib) symRef = { uuid: symUuid, libraryUuid: symLib };
      if (fpUuid && fpLib) fpRef = { uuid: fpUuid, libraryUuid: fpLib };
    } else if (input.kind === 'symbol') {
      const sym = (await bridge.callEda('lib_Symbol.get', libUuid ? [uuid, libUuid] : [uuid], 8000)) as
        | Record<string, unknown>
        | undefined;
      if (sym) out.item = sym;
      if (libUuid) symRef = { uuid, libraryUuid: libUuid };
    } else if (input.kind === 'footprint') {
      const fp = (await bridge.callEda('lib_Footprint.get', libUuid ? [uuid, libUuid] : [uuid], 8000)) as
        | Record<string, unknown>
        | undefined;
      if (fp) out.item = fp;
      if (libUuid) fpRef = { uuid, libraryUuid: libUuid };
    }

    if (symRef) {
      let sg = (await bridge.callEda('lib_Symbol.getGeometry', [symRef.uuid, symRef.libraryUuid], 6000).catch(
        () => undefined,
      )) as Record<string, unknown> | undefined;
      if (!sg && symRef.libraryUuid !== 'project') {
        sg = (await bridge.callEda('lib_Symbol.getGeometry', [symRef.uuid, 'project'], 6000).catch(
          () => undefined,
        )) as Record<string, unknown> | undefined;
        if (sg) symRef = { uuid: symRef.uuid, libraryUuid: 'project' };
      }
      if (sg) out.symbol_geometry = sg;
    }

    if (fpRef) {
      let fg = (await bridge.callEda('lib_Footprint.getGeometry', [fpRef.uuid, fpRef.libraryUuid], 6000).catch(
        () => undefined,
      )) as Record<string, unknown> | undefined;
      if (!fg && fpRef.libraryUuid !== 'project') {
        fg = (await bridge.callEda('lib_Footprint.getGeometry', [fpRef.uuid, 'project'], 6000).catch(
          () => undefined,
        )) as Record<string, unknown> | undefined;
        if (fg) fpRef = { uuid: fpRef.uuid, libraryUuid: 'project' };
      }
      if (fg) {
        out.footprint_geometry = fg;
        const pads = normalizeNativeFootprintGeometryPads(fg);
        out.manufacturing = validateFootprintManufacturing(pads, { allowOffcenterOrigin: true });
      }
    }

    if (input.render_png && input.project_dir) {
      const outDir = path.join(input.project_dir, '.eda-agent', 'custom-lib', 'inspect');
      await fs.mkdir(outDir, { recursive: true });
      const slug = sanitizeLibrarySlug(uuid.slice(0, 16));
      if (symRef) {
        const rawImg = await bridge
          .callEda(
            'lib_Symbol.getRenderImage',
            [{ symbolUuid: symRef.uuid, libraryUuid: symRef.libraryUuid, imageType: 'png' }],
            10000,
          )
          .catch(() => undefined);
        const buf = extractSerializedBlobBuffer(rawImg);
        if (buf && buf.length > 0) {
          const p = path.join(outDir, `${slug}_symbol.png`);
          await fs.writeFile(p, buf);
          out.render_symbol_path = p.replace(/\\/g, '/');
        }
      }
      if (fpRef) {
        const rawImg = await bridge
          .callEda(
            'lib_Footprint.getRenderImage',
            [{ footprintUuid: fpRef.uuid, libraryUuid: fpRef.libraryUuid }],
            10000,
          )
          .catch(() => undefined);
        const buf = extractSerializedBlobBuffer(rawImg);
        if (buf && buf.length > 0) {
          const p = path.join(outDir, `${slug}_footprint.png`);
          await fs.writeFile(p, buf);
          out.render_footprint_path = p.replace(/\\/g, '/');
        }
      }
    }

    return out;
  } catch (err) {
    return {
      ok: false,
      kind: input.kind,
      uuid,
      library_uuid: libUuid,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * End-to-end atomic custom device builder into the active EasyEDA Pro Project Library.
 * Enforces all 4 deterministic gates:
 * 1. Evidence source check (Datasheet PDF/pages or documented module spec)
 * 2. Pin <-> Pad 1:1 mapping check
 * 3. Footprint manufacturing check (0.127mm pad clearance & annular ring)
 * 4. Dual PNG render export + `.eda-agent/custom-lib/manifest.json` persistence
 */
export async function buildCustomDevice(
  bridge: EdaBridge,
  projectDir: string,
  input: BuildCustomDeviceInput,
): Promise<BuildCustomDeviceResult> {
  const deviceName = String(input.device_name ?? '').trim();
  if (!deviceName) {
    return { ok: false, device_name: '', error: '缺少 device_name' };
  }
  const tier: 1 | 2 | 3 =
    input.footprint?.mode === 'reuse' ? 1 : input.footprint?.mode === 'wizard' ? 2 : 3;
  const designatorPrefix = (input.designator_prefix ?? 'U').trim().replace(/[^A-Za-z]/g, '').toUpperCase() || 'U';
  const warnings: string[] = [];

  // ── Pre-flight Gate #1: Evidence check (0 EDA calls) ──────────────────────
  const evCheck = validateEvidenceRequirement(input, projectDir);
  const evErrors = evCheck.issues.filter((i) => i.severity === 'error');
  if (evErrors.length > 0) {
    return {
      ok: false,
      device_name: deviceName,
      tier,
      category: input.evidence?.category,
      validation_errors: evCheck.issues,
      error: `真源证据门禁拦截: ${evErrors.map((e) => e.message).join('；')}`,
    };
  }

  // ── Pre-flight Symbol layout plan (0 EDA calls) ───────────────────────────
  let symbolPlan: PlannedSymbolLayout;
  try {
    symbolPlan = planFunctionalSymbolLayout({
      ...input.symbol,
      name: input.symbol?.name || deviceName,
      designator_prefix: designatorPrefix,
    });
  } catch (err) {
    return {
      ok: false,
      device_name: deviceName,
      tier,
      error: `符号布局规划失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Check duplicate symbol pin numbers up front
  const prePinSeen = new Set<string>();
  const prePinDups: string[] = [];
  for (const p of symbolPlan.pins) {
    const k = p.number.toUpperCase();
    if (prePinSeen.has(k)) prePinDups.push(p.number);
    prePinSeen.add(k);
  }
  if (prePinDups.length > 0) {
    return {
      ok: false,
      device_name: deviceName,
      tier,
      validation_errors: [
        {
          code: 'duplicate_symbol_pin',
          severity: 'error',
          message: `符号中存在重复引脚编号: ${prePinDups.join(', ')}`,
        },
      ],
      error: `符号引脚编号重复: ${prePinDups.join(', ')}`,
    };
  }

  // ── Pre-flight Footprint parameter validation (0 EDA calls) ───────────────
  let expandedTier3: { pads: CustomPadSpec[]; normalized: NormalizedFootprintPad[] } | null = null;
  if (tier === 1) {
    if (!input.footprint.footprint_uuid?.trim()) {
      return {
        ok: false,
        device_name: deviceName,
        tier,
        error: 'Tier 1 (mode="reuse") 必须提供 footprint_uuid（请先调用 eda_lib_search_footprint 检索标准封装）',
      };
    }
  } else if (tier === 2) {
    const wp = input.footprint.wizard_params;
    const wType = wp && typeof wp.type === 'string' ? wp.type.trim() : '';
    if (!wp || !VALID_WIZARD_TYPES.has(wType)) {
      return {
        ok: false,
        device_name: deviceName,
        tier,
        error: `Tier 2 (mode="wizard") 必须提供合法的 wizard_params.type，支持 17 类标准封装: ${Array.from(VALID_WIZARD_TYPES).join(', ')}`,
      };
    }
  } else {
    if (!input.footprint.custom) {
      return {
        ok: false,
        device_name: deviceName,
        tier,
        error: 'Tier 3 (mode="custom") 必须提供 footprint.custom（pads / header_array / mounting_holes / silkscreen_outline）',
      };
    }
    expandedTier3 = expandCustomFootprintPads(input.footprint.custom);
    const preMfg = validateFootprintManufacturing(expandedTier3.normalized, {
      minClearanceMm: input.footprint.min_clearance_mm,
      allowOffcenterOrigin:
        input.footprint.allow_offcenter_origin ?? input.footprint.custom.allow_offcenter_origin ?? false,
    });
    const prePinPad = validatePinPadMapping(
      symbolPlan.pins.map((p) => ({ pinNumber: p.number, pinName: p.name, nc: p.nc })),
      expandedTier3.normalized,
      {
        allowExtraThermalPads: input.footprint.allow_extra_thermal_pads,
        pinPadAliases: input.footprint.pin_pad_aliases,
      },
    );
    const preHardErrors = [...preMfg.errors, ...prePinPad.filter((i) => i.severity === 'error')];
    if (preHardErrors.length > 0) {
      return {
        ok: false,
        device_name: deviceName,
        tier,
        manufacturing: preMfg,
        validation_errors: [...preMfg.errors, ...preMfg.warnings, ...prePinPad],
        error: `封装前置硬校验未通过（零画布污染已拦截）: ${preHardErrors.map((e) => e.message).join('；')}`,
      };
    }
  }

  // ── Resolve Project Library UUID ──────────────────────────────────────────
  const projectLibUuidRaw = await bridge
    .callEda('lib_LibrariesList.getProjectLibraryUuid', [], 8000)
    .catch((err) => {
      throw new Error(`获取工程库 UUID 失败: ${err instanceof Error ? err.message : String(err)}`);
    });
  const projectLibUuid = typeof projectLibUuidRaw === 'string' ? projectLibUuidRaw.trim() : '';
  if (!projectLibUuid) {
    return {
      ok: false,
      device_name: deviceName,
      tier,
      error: '当前立创 EDA 专业版未打开工程，无法获取工程库 UUID（请先打开目标工程）',
    };
  }

  const systemLibUuidRaw = await bridge
    .callEda('lib_LibrariesList.getSystemLibraryUuid', [], 6000)
    .catch(() => undefined);
  const systemLibUuid = typeof systemLibUuidRaw === 'string' ? systemLibUuidRaw.trim() : '';

  // EasyEDA Pro v4.1.x note: `getProjectLibraryUuid()` returns literal `'project'`, which works for
  // create/getGeometry/getRenderImage, whereas `openInEditor` and `lib_Device.delete` require the
  // concrete project UUID from `dmt_Project.getCurrentProjectInfo().uuid`!
  let editorProjectLibUuid = projectLibUuid;
  try {
    const projInfo = (await bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 6000)) as
      | { uuid?: unknown }
      | undefined;
    if (projInfo && typeof projInfo.uuid === 'string' && projInfo.uuid.trim()) {
      editorProjectLibUuid = projInfo.uuid.trim();
    }
  } catch {
    // fallback to projectLibUuid (e.g. in unit-test mocks without dmt_Project)
  }

  // ── Idempotency check in Project Library ──────────────────────────────────
  const existingDevices = await safeSearchLibraryItems(bridge, 'lib_Device', '', projectLibUuid, 200);
  const existingHit = existingDevices.find(
    (d) => String(d.name ?? '').trim().toLowerCase() === deviceName.toLowerCase(),
  );
  if (existingHit && !input.overwrite) {
    const existingUuid = String(existingHit.uuid ?? '').trim();
    const manifest = readCustomLibraryManifestSync(projectDir);
    const manifestEntry = manifest.entries.find(
      (e) => e.device_uuid === existingUuid || e.device_name.toLowerCase() === deviceName.toLowerCase(),
    );
    return {
      ok: true,
      reused_existing: true,
      device_name: deviceName,
      device_uuid: existingUuid,
      library_uuid: projectLibUuid,
      symbol_uuid: manifestEntry?.symbol_uuid ?? (String(existingHit.symbolUuid ?? '').trim() || undefined),
      footprint_uuid: manifestEntry?.footprint_uuid ?? (String(existingHit.footprintUuid ?? '').trim() || undefined),
      footprint_library_uuid: manifestEntry?.footprint_library_uuid ?? projectLibUuid,
      tier: manifestEntry?.tier ?? tier,
      category: manifestEntry?.category ?? input.evidence.category,
      pin_count: manifestEntry?.pin_count ?? symbolPlan.pins.length,
      pad_count: manifestEntry?.pad_count,
      render_symbol_path: manifestEntry?.render_symbol_path,
      render_footprint_path: manifestEntry?.render_footprint_path,
      requires_human_review: manifestEntry?.requires_human_review ?? evCheck.requiresHumanReview,
      warnings: [
        `工程库已存在同名器件 "${deviceName}" (uuid=${existingUuid})，已幂等复用；如需强制重建请传 overwrite=true`,
      ],
    };
  }

  // Snapshot active tab so we cleanly restore user workspace in `finally`
  let prevActiveTabId = await captureActiveEditorTabId(bridge);
  let createdFpUuid: string | undefined;
  let createdSymUuid: string | undefined;

  const cleanupOrphans = async () => {
    if (createdSymUuid) {
      const symToDel = createdSymUuid;
      createdSymUuid = undefined;
      await bridge
        .callEda('lib_Symbol.delete', [symToDel, editorProjectLibUuid], 6000)
        .catch(async () => {
          if (editorProjectLibUuid !== projectLibUuid) {
            await bridge.callEda('lib_Symbol.delete', [symToDel, projectLibUuid], 6000).catch(() => {});
          }
        });
    }
    if (createdFpUuid) {
      const fpToDel = createdFpUuid;
      createdFpUuid = undefined;
      await bridge
        .callEda('lib_Footprint.delete', [fpToDel, editorProjectLibUuid], 6000)
        .catch(async () => {
          if (editorProjectLibUuid !== projectLibUuid) {
            await bridge.callEda('lib_Footprint.delete', [fpToDel, projectLibUuid], 6000).catch(() => {});
          }
        });
    }
  };

  try {
    // ── Step 1: Resolve or build Footprint ──────────────────────────────────
    let fpUuid = '';
    let fpLibUuid = projectLibUuid;
    let fpName = (input.footprint.name ?? `${deviceName}_FP`).trim();
    const desc = (input.description ?? `${input.mpn || deviceName} (${input.evidence.category})`).trim();

    if (tier === 1) {
      fpUuid = input.footprint.footprint_uuid!.trim();
      fpLibUuid = (input.footprint.footprint_library_uuid?.trim() || systemLibUuid || projectLibUuid).trim();
      const fpItem = (await bridge.callEda('lib_Footprint.get', [fpUuid, fpLibUuid], 8000).catch(() => undefined)) as
        | Record<string, unknown>
        | undefined;
      if (fpItem && typeof fpItem.name === 'string' && fpItem.name.trim()) {
        fpName = fpItem.name.trim();
      }
    } else if (tier === 2) {
      const newFpUuidRaw = await bridge.callEda(
        'lib_Footprint.create',
        [projectLibUuid, fpName, [], desc],
        10000,
      );
      fpUuid = typeof newFpUuidRaw === 'string' ? newFpUuidRaw.trim() : '';
      if (!fpUuid) {
        throw new Error(`lib_Footprint.create 创建工程库封装 "${fpName}" 失败`);
      }
      createdFpUuid = fpUuid;
      fpLibUuid = projectLibUuid;

      const wizPayload: Record<string, unknown> = {
        footprintOrigin: 0, // PADS_CENTER
        footprintName: fpName,
        generate3D: false,
        ...(input.footprint.wizard_params ?? {}),
      };
      const wizRes = await bridge.evalScript<{ ok: boolean }>(
        `
        const { fpUuid, editorLibUuid, fallbackLibUuid, wizPayload } = __CLI__.args;
        let tabId = null;
        try {
          tabId = await eda.lib_Footprint.openInEditor(fpUuid, editorLibUuid);
        } catch {
          if (fallbackLibUuid && fallbackLibUuid !== editorLibUuid) {
            tabId = await eda.lib_Footprint.openInEditor(fpUuid, fallbackLibUuid);
          }
        }
        if (!tabId) throw new Error('lib_Footprint.openInEditor failed for ' + fpUuid);
        try {
          await eda.dmt_EditorControl.activateDocument(tabId);
          await eda.dmt_EditorControl.waitForDocumentReady(tabId, 12000);
          const ok = await eda.lib_Footprint.generateFootprintByWizard(wizPayload);
          if (!ok) return { ok: false };
          await eda.pcb_Document.save();
          return { ok: true };
        } finally {
          await eda.dmt_EditorControl.closeDocument(tabId).catch(() => {});
        }
        `,
        {
          fpUuid,
          editorLibUuid: editorProjectLibUuid,
          fallbackLibUuid: projectLibUuid,
          wizPayload,
        },
        25000,
      );
      if (!wizRes?.ok) {
        throw new Error(
          `lib_Footprint.generateFootprintByWizard 返回 false（请检查向导参数单位均为毫米 mm，且字段名符合 ${String(wizPayload.type)} 规范）`,
        );
      }
    } else {
      // Tier 3: Custom millimeter footprint
      const newFpUuidRaw = await bridge.callEda(
        'lib_Footprint.create',
        [projectLibUuid, fpName, [], desc],
        10000,
      );
      fpUuid = typeof newFpUuidRaw === 'string' ? newFpUuidRaw.trim() : '';
      if (!fpUuid) {
        throw new Error(`lib_Footprint.create 创建自定义封装 "${fpName}" 失败`);
      }
      createdFpUuid = fpUuid;
      fpLibUuid = projectLibUuid;

      const customSpec = input.footprint.custom!;
      const padsToDraw = expandedTier3!.pads.map((p) => {
        const xMil = round3(p.x_mm * MM_TO_MIL);
        const yMil = round3(p.y_mm * MM_TO_MIL);
        const wMil = round3(p.width_mm * MM_TO_MIL);
        const hMil = round3(p.height_mm * MM_TO_MIL);
        const crMil = round3((p.corner_radius_mm ?? 0) * MM_TO_MIL);
        const layer =
          p.type === 'pth' || p.type === 'npth' || p.layer === 'multi'
            ? 12
            : p.layer === 'bottom'
              ? 2
              : 1;
        let shapeArr: unknown[];
        if (p.shape === 'round') shapeArr = ['ELLIPSE', wMil, hMil];
        else if (p.shape === 'oval') shapeArr = ['OVAL', wMil, hMil];
        else shapeArr = ['RECT', wMil, hMil, crMil];

        let holeArr: unknown[] | null = null;
        if (p.slot_length_mm && p.slot_width_mm) {
          holeArr = ['SLOT', round3(p.slot_length_mm * MM_TO_MIL), round3(p.slot_width_mm * MM_TO_MIL)];
        } else if (p.hole_diameter_mm && p.hole_diameter_mm > 0) {
          holeArr = ['ROUND', round3(p.hole_diameter_mm * MM_TO_MIL)];
        }
        const metallization = p.type === 'pth';
        return {
          layer,
          padNumber: p.number,
          x: xMil,
          y: yMil,
          rotation: Number(p.rotation ?? 0),
          shape: shapeArr,
          hole: holeArr,
          metallization,
        };
      });

      const silk = customSpec.silkscreen_outline;
      const silkOutlineMil = silk
        ? {
            cx: round3((silk.center_x_mm ?? 0) * MM_TO_MIL),
            cy: round3((silk.center_y_mm ?? 0) * MM_TO_MIL),
            w: round3(silk.width_mm * MM_TO_MIL),
            h: round3(silk.height_mm * MM_TO_MIL),
            lw: round3((silk.line_width_mm ?? 0.15) * MM_TO_MIL),
          }
        : null;

      // Auto-place Pin-1 silkscreen dot near pad "1" if not explicitly specified
      let pin1DotMil: { x: number; y: number; r: number; lw: number } | null = null;
      if (customSpec.pin1_marker) {
        pin1DotMil = {
          x: round3(customSpec.pin1_marker.x_mm * MM_TO_MIL),
          y: round3(customSpec.pin1_marker.y_mm * MM_TO_MIL),
          r: round3((customSpec.pin1_marker.radius_mm ?? 0.35) * MM_TO_MIL),
          lw: round3(0.15 * MM_TO_MIL),
        };
      } else {
        const pad1 = expandedTier3!.pads.find((p) => p.number === '1') ?? expandedTier3!.pads[0];
        if (pad1) {
          pin1DotMil = {
            x: round3((pad1.x_mm - pad1.width_mm / 2 - 0.8) * MM_TO_MIL),
            y: round3(pad1.y_mm * MM_TO_MIL),
            r: round3(0.3 * MM_TO_MIL),
            lw: round3(0.15 * MM_TO_MIL),
          };
        }
      }

      await bridge.evalScript(
        `
        const { fpUuid, editorLibUuid, fallbackLibUuid, pads, silkOutline, pin1Dot, silkLabel } = __CLI__.args;
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const getPid = (obj) => {
          if (!obj || typeof obj !== 'object') return '';
          const direct = typeof obj.primitiveId === 'string' ? obj.primitiveId : '';
          if (direct.trim()) return direct.trim();
          if (typeof obj.getState_PrimitiveId === 'function') {
            try {
              const id = obj.getState_PrimitiveId();
              if (typeof id === 'string' && id.trim()) return id.trim();
            } catch {}
          }
          return '';
        };
        let tabId = null;
        try {
          tabId = await eda.lib_Footprint.openInEditor(fpUuid, editorLibUuid);
        } catch {
          if (fallbackLibUuid && fallbackLibUuid !== editorLibUuid) {
            tabId = await eda.lib_Footprint.openInEditor(fpUuid, fallbackLibUuid);
          }
        }
        if (!tabId) throw new Error('lib_Footprint.openInEditor failed for ' + fpUuid);
        try {
          await eda.dmt_EditorControl.activateDocument(tabId);
          await eda.dmt_EditorControl.waitForDocumentReady(tabId, 12000);
          // EasyEDA Pro v4.1.148+ quirk: waitForDocumentReady() can resolve before the library canvas worker
          // accepts primitive writes (returning empty {} without primitiveId). Settle, verify primitiveIds &
          // read-back pad count before saving, and retry cleanly with backoff if cold-mount dropped writes.
          const settleScheduleMs = [300, 600, 900, 1200];
          let verifiedPadCount = 0;
          let lastAttemptErr = '';
          for (let attempt = 0; attempt < settleScheduleMs.length; attempt++) {
            await sleep(settleScheduleMs[attempt]);
            try {
              const cur = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null);
              if (!cur || cur.uuid !== fpUuid) {
                await eda.dmt_EditorControl.activateDocument(tabId);
                await sleep(200);
              }
            } catch {}
            if (attempt > 0) {
              try {
                const oldPads = await eda.pcb_PrimitivePad.getAllPrimitiveId().catch(() => []);
                if (Array.isArray(oldPads) && oldPads.length > 0) {
                  await eda.pcb_PrimitivePad.delete(oldPads).catch(() => {});
                }
              } catch {}
            }
            let allPadsValid = true;
            for (const p of pads) {
              const created = await eda.pcb_PrimitivePad.create(
                p.layer,
                p.padNumber,
                p.x,
                p.y,
                p.rotation,
                p.shape,
                '',
                p.hole,
                0,
                0,
                0,
                p.metallization,
                0,
              );
              if (!getPid(created)) {
                allPadsValid = false;
                lastAttemptErr = 'pcb_PrimitivePad.create returned empty primitiveId for pad ' + p.padNumber;
                break;
              }
            }
            const padIds = await eda.pcb_PrimitivePad.getAllPrimitiveId().catch(() => []);
            verifiedPadCount = Array.isArray(padIds) ? padIds.length : 0;
            if (allPadsValid && verifiedPadCount >= pads.length) {
              break;
            }
            if (!lastAttemptErr) {
              lastAttemptErr = 'pad read-back mismatch: expected ' + pads.length + ', got ' + verifiedPadCount;
            }
          }
          if (verifiedPadCount < pads.length) {
            throw new Error('封装画布未就绪导致焊盘写入失败: ' + lastAttemptErr);
          }
          if (silkOutline) {
            const x1 = silkOutline.cx - silkOutline.w / 2;
            const y1 = silkOutline.cy - silkOutline.h / 2;
            const x2 = silkOutline.cx + silkOutline.w / 2;
            const y2 = silkOutline.cy + silkOutline.h / 2;
            const poly = eda.pcb_MathPolygon.createPolygon([x1, y1, 'L', x2, y1, x2, y2, x1, y2, x1, y1]);
            if (poly) {
              await eda.pcb_PrimitivePolyline.create('', 3, poly, silkOutline.lw, false);
            }
          }
          if (pin1Dot) {
            const dotPoly = eda.pcb_MathPolygon.createPolygon(['CIRCLE', pin1Dot.x, pin1Dot.y, pin1Dot.r]);
            if (dotPoly) {
              await eda.pcb_PrimitivePolyline.create('', 3, dotPoly, pin1Dot.lw, false);
            }
          }
          if (silkLabel && silkOutline) {
            try {
              await eda.pcb_PrimitiveString.create(
                3,
                silkOutline.cx,
                silkOutline.cy + silkOutline.h / 2 + 25,
                silkLabel,
                '',
                35,
                5,
                0,
                0,
                false,
                0,
                false,
                false,
              );
            } catch {
              // silkscreen text is optional aesthetic polish
            }
          }
          let saved = await eda.pcb_Document.save();
          if (saved === false) {
            await sleep(300);
            saved = await eda.pcb_Document.save();
          }
          if (saved === false) throw new Error('pcb_Document.save returned false for ' + fpUuid);
          await sleep(200);
          return { padCount: verifiedPadCount };
        } finally {
          await eda.dmt_EditorControl.closeDocument(tabId).catch(() => {});
        }
        `,
        {
          fpUuid,
          editorLibUuid: editorProjectLibUuid,
          fallbackLibUuid: projectLibUuid,
          pads: padsToDraw,
          silkOutline: silkOutlineMil,
          pin1Dot: pin1DotMil,
          silkLabel: customSpec.silkscreen_label?.trim() || '',
        },
        35000,
      );
    }

    // ── Read back real saved Footprint geometry & run Hard Gate #3 ───────────
    const fetchFpGeom = async (): Promise<Record<string, unknown> | undefined> => {
      let g = (await bridge.callEda('lib_Footprint.getGeometry', [fpUuid, fpLibUuid], 8000).catch(
        () => undefined,
      )) as Record<string, unknown> | undefined;
      if (!g && fpLibUuid === projectLibUuid) {
        g = (await bridge.callEda('lib_Footprint.getGeometry', [fpUuid, 'project'], 8000).catch(
          () => undefined,
        )) as Record<string, unknown> | undefined;
      }
      return g;
    };
    let rawFpGeom = await fetchFpGeom();
    if (!rawFpGeom) {
      await new Promise((r) => setTimeout(r, 350));
      rawFpGeom = await fetchFpGeom();
    }

    const measuredPads = rawFpGeom
      ? normalizeNativeFootprintGeometryPads(rawFpGeom)
      : expandedTier3
        ? expandedTier3.normalized
        : [];
    if (!rawFpGeom) {
      warnings.push('lib_Footprint.getGeometry 未返回实时数据，已使用预计算焊盘几何进行校验');
    }

    const mfgReport = validateFootprintManufacturing(measuredPads, {
      minClearanceMm: input.footprint.min_clearance_mm,
      allowOffcenterOrigin:
        input.footprint.allow_offcenter_origin ??
        input.footprint.custom?.allow_offcenter_origin ??
        tier === 1,
    });
    if (!mfgReport.ok) {
      await cleanupOrphans();
      return {
        ok: false,
        device_name: deviceName,
        tier,
        manufacturing: mfgReport,
        validation_errors: [...mfgReport.errors, ...mfgReport.warnings],
        error: `封装制程红线门禁未通过（已回滚封装）: ${mfgReport.errors.map((e) => e.message).join('；')}`,
      };
    }

    // ── Step 2: Check Pin <-> Pad 1:1 BEFORE creating Symbol (fail fast!) ───
    const preMappingIssues = validatePinPadMapping(
      symbolPlan.pins.map((p) => ({ pinNumber: p.number, pinName: p.name, nc: p.nc })),
      measuredPads,
      {
        allowExtraThermalPads: input.footprint.allow_extra_thermal_pads,
        pinPadAliases: input.footprint.pin_pad_aliases,
      },
    );
    const preMappingErrors = preMappingIssues.filter((i) => i.severity === 'error');
    if (preMappingErrors.length > 0) {
      await cleanupOrphans();
      return {
        ok: false,
        device_name: deviceName,
        tier,
        manufacturing: mfgReport,
        validation_errors: preMappingIssues,
        error: `Pin↔Pad 1:1 映射门禁拦截（已回滚封装）: ${preMappingErrors.map((e) => e.message).join('；')}`,
      };
    }

    // ── Step 3: Build Functional Schematic Symbol in Project Library ────────
    const symName = (input.symbol.name ?? `${deviceName}_SYM`).trim();
    const symUuidRaw = await bridge.callEda(
      'lib_Symbol.create',
      [projectLibUuid, symName, [], 2 /* ELIB_SymbolType.COMPONENT */, desc],
      10000,
    );
    const symUuid = typeof symUuidRaw === 'string' ? symUuidRaw.trim() : '';
    if (!symUuid) {
      await cleanupOrphans();
      throw new Error(`lib_Symbol.create 创建工程库符号 "${symName}" 失败`);
    }
    createdSymUuid = symUuid;

    // Run openInEditor -> activate -> waitReady -> settle -> draw -> read-back verify -> save -> close
    // atomically in one evalScript so EasyEDA Pro never loses active-tab focus or silently saves an empty
    // symbol when waitForDocumentReady() resolves before the symbol editor canvas finishes mounting (v4.1.148+).
    await bridge.evalScript(
      `
      const { symUuid, editorLibUuid, fallbackLibUuid, rect, pins } = __CLI__.args;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const getPid = (obj) => {
        if (!obj || typeof obj !== 'object') return '';
        const direct = typeof obj.primitiveId === 'string' ? obj.primitiveId : '';
        if (direct.trim()) return direct.trim();
        if (typeof obj.getState_PrimitiveId === 'function') {
          try {
            const id = obj.getState_PrimitiveId();
            if (typeof id === 'string' && id.trim()) return id.trim();
          } catch {}
        }
        return '';
      };
      let tabId = null;
      try {
        tabId = await eda.lib_Symbol.openInEditor(symUuid, editorLibUuid);
      } catch {
        if (fallbackLibUuid && fallbackLibUuid !== editorLibUuid) {
          tabId = await eda.lib_Symbol.openInEditor(symUuid, fallbackLibUuid);
        }
      }
      if (!tabId) throw new Error('lib_Symbol.openInEditor failed for ' + symUuid);
      try {
        await eda.dmt_EditorControl.activateDocument(tabId);
        await eda.dmt_EditorControl.waitForDocumentReady(tabId, 12000);
        const settleScheduleMs = [300, 600, 900, 1200];
        let verifiedPinCount = 0;
        let verifiedRectCount = 0;
        let lastAttemptErr = '';
        for (let attempt = 0; attempt < settleScheduleMs.length; attempt++) {
          await sleep(settleScheduleMs[attempt]);
          try {
            const cur = await eda.dmt_SelectControl.getCurrentDocumentInfo().catch(() => null);
            if (!cur || cur.uuid !== symUuid) {
              await eda.dmt_EditorControl.activateDocument(tabId);
              await sleep(200);
            }
          } catch {}
          if (attempt > 0) {
            try {
              const oldPins = await eda.sch_PrimitivePin.getAllPrimitiveId().catch(() => []);
              if (Array.isArray(oldPins) && oldPins.length > 0) {
                await eda.sch_PrimitivePin.delete(oldPins).catch(() => {});
              }
              const oldRects = await eda.sch_PrimitiveRectangle.getAllPrimitiveId().catch(() => []);
              if (Array.isArray(oldRects) && oldRects.length > 0) {
                await eda.sch_PrimitiveRectangle.delete(oldRects).catch(() => {});
              }
            } catch {}
          }
          const rectCreated = await eda.sch_PrimitiveRectangle.create(
            rect.topLeftX,
            rect.topLeftY,
            rect.width,
            rect.height,
            0,
            0,
            '#880000',
            '#FFFDF5',
            1,
          );
          let allValid = Boolean(getPid(rectCreated));
          if (!allValid) {
            lastAttemptErr = 'sch_PrimitiveRectangle.create returned empty primitiveId';
          }
          if (allValid) {
            for (const p of pins) {
              const created = await eda.sch_PrimitivePin.create(
                p.x,
                p.y,
                p.number,
                p.name,
                p.createRotation,
                p.length,
                null,
                p.shape,
                p.electricalType,
              );
              if (!getPid(created)) {
                allValid = false;
                lastAttemptErr = 'sch_PrimitivePin.create returned empty primitiveId for pin ' + p.number;
                break;
              }
            }
          }
          const pinIds = await eda.sch_PrimitivePin.getAllPrimitiveId().catch(() => []);
          const rectIds = await eda.sch_PrimitiveRectangle.getAllPrimitiveId().catch(() => []);
          verifiedPinCount = Array.isArray(pinIds) ? pinIds.length : 0;
          verifiedRectCount = Array.isArray(rectIds) ? rectIds.length : 0;
          if (allValid && verifiedPinCount >= pins.length && verifiedRectCount >= 1) {
            break;
          }
          if (!lastAttemptErr) {
            lastAttemptErr =
              'symbol read-back mismatch: pins=' +
              verifiedPinCount +
              '/' +
              pins.length +
              ', rects=' +
              verifiedRectCount +
              '/1';
          }
        }
        if (verifiedPinCount < pins.length || verifiedRectCount < 1) {
          throw new Error('符号画布未就绪导致图元写入失败: ' + lastAttemptErr);
        }
        let saved = await eda.sch_Document.save();
        if (saved === false) {
          await sleep(300);
          saved = await eda.sch_Document.save();
        }
        if (saved === false) throw new Error('sch_Document.save returned false for ' + symUuid);
        await sleep(200);
        return { pinCount: verifiedPinCount, rectCount: verifiedRectCount };
      } finally {
        await eda.dmt_EditorControl.closeDocument(tabId).catch(() => {});
      }
      `,
      {
        symUuid,
        editorLibUuid: editorProjectLibUuid,
        fallbackLibUuid: projectLibUuid,
        rect: symbolPlan.rect,
        pins: symbolPlan.pins,
      },
      35000,
    );

    // Read back real symbol geometry & cross-check saved pins vs saved pads (Hard Non-Empty Gate!)
    const fetchSymGeom = async (): Promise<Record<string, unknown> | undefined> => {
      let g = (await bridge.callEda('lib_Symbol.getGeometry', [symUuid, projectLibUuid], 8000).catch(
        () => undefined,
      )) as Record<string, unknown> | undefined;
      if (!g) {
        g = (await bridge.callEda('lib_Symbol.getGeometry', [symUuid, 'project'], 8000).catch(
          () => undefined,
        )) as Record<string, unknown> | undefined;
      }
      return g;
    };
    let rawSymGeom = await fetchSymGeom();
    if (!rawSymGeom || !Array.isArray(rawSymGeom.pins) || rawSymGeom.pins.length === 0) {
      await new Promise((r) => setTimeout(r, 350));
      rawSymGeom = await fetchSymGeom();
    }

    if (rawSymGeom && Array.isArray(rawSymGeom.pins) && rawSymGeom.pins.length > 0) {
      const savedPins = (rawSymGeom.pins as Array<Record<string, unknown>>).map((p) => ({
        pinNumber: String(p.pinNumber ?? '').trim(),
        pinName: String(p.pinName ?? '').trim(),
      }));
      const postMapping = validatePinPadMapping(savedPins, measuredPads, {
        allowExtraThermalPads: input.footprint.allow_extra_thermal_pads,
        pinPadAliases: input.footprint.pin_pad_aliases,
      });
      const postErrors = postMapping.filter((i) => i.severity === 'error');
      if (postErrors.length > 0) {
        await cleanupOrphans();
        return {
          ok: false,
          device_name: deviceName,
          tier,
          manufacturing: mfgReport,
          validation_errors: postMapping,
          error: `落盘后 Pin↔Pad 二次核验失败（已回滚符号与封装）: ${postErrors.map((e) => e.message).join('；')}`,
        };
      }
      for (const w of postMapping.filter((i) => i.severity === 'warning')) {
        warnings.push(w.message);
      }
    } else {
      // Fallback check: verify .esym document source actually persisted PIN records before rejecting as blank shell
      const rawSymDocSrc = await bridge
        .callEda('lib_Symbol.getDocumentSource', [symUuid, projectLibUuid], 8000)
        .catch(() =>
          bridge.callEda('lib_Symbol.getDocumentSource', [symUuid, 'project'], 8000).catch(() => undefined),
        );
      const persistedPinMatches =
        typeof rawSymDocSrc === 'string' ? (rawSymDocSrc.match(/"type"\s*:\s*"PIN"/g) ?? []).length : 0;
      if (persistedPinMatches < symbolPlan.pins.length) {
        await cleanupOrphans();
        return {
          ok: false,
          device_name: deviceName,
          tier,
          manufacturing: mfgReport,
          validation_errors: [
            {
              code: 'symbol_empty_after_save',
              severity: 'error',
              message: `新建符号 "${symName}" (${symUuid}) 保存后读回为空（getGeometry 无引脚，文档源码仅含 ${persistedPinMatches}/${symbolPlan.pins.length} 条 PIN 记录），已拒绝绑定并自动回滚符号与封装`,
            },
          ],
          error: `符号落盘非空硬门禁拦截（已回滚符号与封装）：符号 "${symName}" (${symUuid}) 未持久化任何有效引脚（预期 ${symbolPlan.pins.length} 脚，实测 ${persistedPinMatches} 脚），请重试 eda_lib_build_device`,
        };
      }
      warnings.push(
        `lib_Symbol.getGeometry 未返回引脚几何，但文档源码已核实含 ${persistedPinMatches} 条 PIN 记录，继续绑定器件`,
      );
      for (const w of preMappingIssues.filter((i) => i.severity === 'warning')) {
        warnings.push(w.message);
      }
    }

    for (const w of mfgReport.warnings) warnings.push(w.message);

    // ── Step 4: Bind Device into Project Library (delete old on overwrite) ──
    if (existingHit && input.overwrite) {
      const oldUuid = String(existingHit.uuid ?? '').trim();
      if (oldUuid) {
        await bridge
          .callEda('lib_Device.delete', [oldUuid, editorProjectLibUuid], 8000)
          .catch(async () => {
            if (editorProjectLibUuid !== projectLibUuid) {
              await bridge.callEda('lib_Device.delete', [oldUuid, projectLibUuid], 8000).catch(() => {});
            }
          });
      }
    }

    const deviceProperty: Record<string, unknown> = {
      name: deviceName,
      designator: designatorPrefix,
      addIntoBom: true,
      addIntoPcb: true,
      ...(input.manufacturer?.trim() ? { manufacturer: input.manufacturer.trim() } : {}),
      ...(input.mpn?.trim() ? { manufacturerId: input.mpn.trim() } : {}),
      ...(input.other_property && Object.keys(input.other_property).length > 0
        ? { otherProperty: input.other_property }
        : {}),
    };

    // EasyEDA Pro v4.1.x SDK requires singular `{ symbol, footprint }` with the concrete project UUID
    // for project-library items (the v5 `{ symbols, footprints }` array shape is silently ignored on v4.1
    // and leaves Footprint="" with a newly generated blank symbol!). Works for both project footprints
    // and cross-library system footprints (EasyEDA Pro copies system footprints into the project library).
    const devUuidRaw = await bridge.callEda(
      'lib_Device.create',
      [
        projectLibUuid,
        deviceName,
        [],
        {
          symbol: { uuid: symUuid, libraryUuid: editorProjectLibUuid },
          footprint: {
            uuid: fpUuid,
            libraryUuid: fpLibUuid === projectLibUuid ? editorProjectLibUuid : fpLibUuid,
          },
        },
        desc,
        deviceProperty,
      ],
      10000,
    );
    const deviceUuid = typeof devUuidRaw === 'string' ? devUuidRaw.trim() : '';
    if (!deviceUuid) {
      await cleanupOrphans();
      throw new Error(`lib_Device.create 绑定器件 "${deviceName}" 失败`);
    }

    // Post-create binding sanity check (guards against EasyEDA SDK version drift leaving empty symbol/footprint)
    const verifyDevs = await safeSearchLibraryItems(bridge, 'lib_Device', '', projectLibUuid, 200);
    const createdDevHit = verifyDevs.find((d) => String(d.uuid ?? '').trim() === deviceUuid);
    if (createdDevHit) {
      const otherProp =
        createdDevHit.otherProperty && typeof createdDevHit.otherProperty === 'object'
          ? (createdDevHit.otherProperty as Record<string, unknown>)
          : undefined;
      const boundSym = String(createdDevHit.symbolUuid ?? '').trim();
      const boundFp = String(createdDevHit.footprintUuid ?? '').trim();
      if (otherProp && otherProp.Footprint === '' && !boundFp) {
        await bridge.callEda('lib_Device.delete', [deviceUuid, editorProjectLibUuid], 6000).catch(() => {});
        await cleanupOrphans();
        throw new Error(
          `lib_Device.create 创建了未绑定封装的空器件 (deviceUuid=${deviceUuid}, symbolUuid=${boundSym || 'empty'}, footprintUuid=empty)，已自动回滚`,
        );
      }
      if (boundSym && boundSym !== symUuid) {
        warnings.push(`器件绑定后的 symbolUuid (${boundSym}) 与新建符号 (${symUuid}) 不一致，建议检查工程库`);
      }
    }

    // Optional backup copy to personal library
    let personalDeviceUuid: string | undefined;
    let personalLibUuid: string | undefined;
    if (input.also_copy_to_personal === true) {
      try {
        const pLibRaw = await bridge.callEda('lib_LibrariesList.getPersonalLibraryUuid', [], 5000);
        if (typeof pLibRaw === 'string' && pLibRaw.trim()) {
          personalLibUuid = pLibRaw.trim();
          const copied = await bridge.callEda(
            'lib_Device.copy',
            [deviceUuid, projectLibUuid, personalLibUuid, [], deviceName],
            10000,
          );
          if (typeof copied === 'string' && copied.trim()) {
            personalDeviceUuid = copied.trim();
          }
        } else {
          warnings.push('当前环境无可用个人库（离线/私有部署），已仅保存到当前工程库');
        }
      } catch (err) {
        warnings.push(`同步备份到个人库失败（不影响工程库正常使用）: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ── Step 5: Hard Gate #4 — Export Dual PNG Render Images ────────────────
    // Restore active tab before headless render calls so EasyEDA Pro's canvas worker is settled.
    await restoreEditorTab(bridge, prevActiveTabId);
    prevActiveTabId = null;

    const slug = sanitizeLibrarySlug(deviceName);
    const assetDir = path.join(projectDir, '.eda-agent', 'custom-lib', slug);
    await fs.mkdir(assetDir, { recursive: true });

    let renderSymbolPath: string | undefined;
    let renderFootprintPath: string | undefined;

    try {
      let symImgRaw = await bridge
        .callEda(
          'lib_Symbol.getRenderImage',
          [{ symbolUuid: symUuid, libraryUuid: projectLibUuid, imageType: 'png' }],
          20000,
        )
        .catch(async (firstErr) => {
          await new Promise((r) => setTimeout(r, 250));
          return bridge
            .callEda(
              'lib_Symbol.getRenderImage',
              [{ symbolUuid: symUuid, libraryUuid: projectLibUuid, imageType: 'png' }],
              20000,
            )
            .catch(() => {
              throw firstErr;
            });
        });
      const symBuf = extractSerializedBlobBuffer(symImgRaw);
      if (symBuf && symBuf.length > 0) {
        const p = path.join(assetDir, 'symbol.png');
        await fs.writeFile(p, symBuf);
        renderSymbolPath = p.replace(/\\/g, '/');
      }
    } catch (err) {
      warnings.push(`符号渲染图导出失败: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const fpImgRaw = await bridge.callEda(
        'lib_Footprint.getRenderImage',
        [{ footprintUuid: fpUuid, libraryUuid: fpLibUuid }],
        15000,
      );
      const fpBuf = extractSerializedBlobBuffer(fpImgRaw);
      if (fpBuf && fpBuf.length > 0) {
        const p = path.join(assetDir, 'footprint.png');
        await fs.writeFile(p, fpBuf);
        renderFootprintPath = p.replace(/\\/g, '/');
      }
    } catch (err) {
      warnings.push(`封装渲染图导出失败: ${err instanceof Error ? err.message : String(err)}`);
    }

    // ── Step 6: Persist Custom Library Manifest & clear geometry cache ──────
    const nowIso = new Date().toISOString();
    const manifestEntry: CustomLibraryManifestEntry = {
      device_name: deviceName,
      device_uuid: deviceUuid,
      library_uuid: projectLibUuid,
      symbol_name: symName,
      symbol_uuid: symUuid,
      symbol_library_uuid: projectLibUuid,
      footprint_name: fpName,
      footprint_uuid: fpUuid,
      footprint_library_uuid: fpLibUuid,
      tier,
      category: input.evidence.category,
      ...(input.mpn?.trim() ? { mpn: input.mpn.trim() } : {}),
      ...(input.manufacturer?.trim() ? { manufacturer: input.manufacturer.trim() } : {}),
      designator_prefix: designatorPrefix,
      ...(input.task_id?.trim() ? { task_id: input.task_id.trim() } : {}),
      ...(input.ref?.trim() ? { ref: input.ref.trim() } : {}),
      pin_count: symbolPlan.pins.length,
      pad_count: measuredPads.length,
      min_clearance_mm: mfgReport.min_clearance_mm,
      ...(input.evidence.datasheet_path?.trim() ? { datasheet_path: input.evidence.datasheet_path.trim() } : {}),
      ...(input.evidence.pinout_page ? { pinout_page: input.evidence.pinout_page } : {}),
      ...(input.evidence.land_pattern_page ? { land_pattern_page: input.evidence.land_pattern_page } : {}),
      ...(input.evidence.source_note?.trim() ? { source_note: input.evidence.source_note.trim() } : {}),
      ...(renderSymbolPath ? { render_symbol_path: renderSymbolPath } : {}),
      ...(renderFootprintPath ? { render_footprint_path: renderFootprintPath } : {}),
      ...(personalDeviceUuid ? { personal_device_uuid: personalDeviceUuid } : {}),
      ...(personalLibUuid ? { personal_library_uuid: personalLibUuid } : {}),
      human_confirmed: input.evidence.human_confirmed === true,
      requires_human_review: evCheck.requiresHumanReview,
      created_at: nowIso,
      updated_at: nowIso,
    };
    const manifestPath = await upsertCustomLibraryManifestEntry(projectDir, manifestEntry);
    clearSymbolGeometryCache();

    return {
      ok: true,
      reused_existing: false,
      device_name: deviceName,
      device_uuid: deviceUuid,
      library_uuid: projectLibUuid,
      symbol_uuid: symUuid,
      footprint_uuid: fpUuid,
      footprint_library_uuid: fpLibUuid,
      tier,
      category: input.evidence.category,
      pin_count: symbolPlan.pins.length,
      pad_count: measuredPads.length,
      manufacturing: mfgReport,
      ...(renderSymbolPath ? { render_symbol_path: renderSymbolPath } : {}),
      ...(renderFootprintPath ? { render_footprint_path: renderFootprintPath } : {}),
      ...(personalDeviceUuid ? { personal_device_uuid: personalDeviceUuid } : {}),
      ...(personalLibUuid ? { personal_library_uuid: personalLibUuid } : {}),
      requires_human_review: evCheck.requiresHumanReview,
      manifest_path: manifestPath,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  } catch (err) {
    await cleanupOrphans();
    return {
      ok: false,
      device_name: deviceName,
      tier,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await restoreEditorTab(bridge, prevActiveTabId);
  }
}
