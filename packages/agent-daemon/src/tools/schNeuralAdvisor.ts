/**
 * Schematic Neural Advisor — integrates `Draft` (`SchLayoutGPS v3.5`, `oxme.draft.v2`) and
 * `Draft-Judge` (`SchCriticGNN v4`, `oxme.draft_judge.v1`).
 *
 * Feature construction & output decoding strictly mirror `E:\oxme\src\core\draft\v4_sch_features.py`:
 *   - `sch_schema.py`         : 12 component categories, universal power/GND/neg-rail net classifier,
 *                               5 pin-axis intents, 3 net policies, 6 critic defect modes
 *   - `v4_sch_features.py`    : bipartite Component+Net graph -> `node_feats[N,52]` (44 base + 8 label/flag occupancy),
 *                               `pin_side_feats[N,12]`, `adj[8,N,N]`, 12-grid symmetric spacing decoding
 *   - `extract_critic_graph_v4`: placed Component geometry graph (canonical Y-down mm, canonical text bboxes,
 *                               pin-pitch-normalized body size, pin-endpoint-aware `wtb`, sheet-centered grid residual)
 *                               -> `geom_node_feats[N,36]`, `geom_adj[5,N,N]`
 *   - `sch_compiler.py`       : acyclic block merge, flow ordering, slot spacing decoding, Top-K worst component ranking
 *
 * Coordinate conversion contract:
 *   EasyEDA Pro schematic uses 10-mil units with +X right, +Y UP (1 unit = 0.254 mm, 10 units = 2.54 mm = SCH_GRID_MM).
 *   `Draft` uses symbol-intrinsic pin sides (L/R/T/B) and is 100% placement-coordinate invariant (G5 invariant).
 *   `Draft-Judge` was trained in canonical Y-down mm (+X right, +Y DOWN), so EasyEDA (x, y) converts as:
 *     `x_mm = x_eda * 0.254`, `y_mm = -y_eda * 0.254`, `dir_dy_ydown = -dir_dy_eda`.
 *
 * Graceful degradation: never throws; returns `null` whenever ORT / Python / model weights are unavailable,
 * allowing deterministic schematic placement, audit, and tidy services to proceed unimpeded.
 */

import {
  getNeuralModelRegistry,
  type NeuralModelRegistry,
} from '../ml/modelRegistry.js';
import {
  dirVectorFromRotation,
  estimateDraftComponentEnvelope,
  mergeBBoxes,
  normalizeRotation90,
  roundHalf,
  transformLocalBBox,
  transformLocalPoint,
  type BBox,
  type PinSide,
  type PlacedObstacle,
  type Point2D,
  type SheetSafeArea,
  type SymbolGeometry,
} from './edaGeometry.js';

// ---------------------------------------------------------------------------
// Schema Constants (1:1 with `tools/pcb-sch-lab/src/sch_schema.py`)
// ---------------------------------------------------------------------------

export const SCH_CATEGORIES = [
  'IC',
  'R',
  'C',
  'L',
  'FB',
  'XTAL',
  'TVS',
  'D',
  'Q',
  'CONN',
  'SW',
  'OTHER',
] as const;
export type SchCategory = (typeof SCH_CATEGORIES)[number];

const SCH_CAT_TO_IDX: Record<SchCategory, number> = {
  IC: 0,
  R: 1,
  C: 2,
  L: 3,
  FB: 4,
  XTAL: 5,
  TVS: 6,
  D: 7,
  Q: 8,
  CONN: 9,
  SW: 10,
  OTHER: 11,
};

export const PIN_AXIS_CLASSES = [
  'horizontal_signal_flow',
  'vertical_to_power_up',
  'vertical_to_gnd_down',
  'bridge_between_pins',
  'vertical_signal_flow',
] as const;
export type PinAxisIntent = (typeof PIN_AXIS_CLASSES)[number];

export const NET_POLICY_CLASSES = [
  'direct_wire',
  'net_label',
  'local_power_flag',
] as const;
export type NetConnectionPolicy = (typeof NET_POLICY_CLASSES)[number];

export const ATTACH_SIDES = ['L', 'R', 'T', 'B'] as const;
export type AttachSide = (typeof ATTACH_SIDES)[number];

export const CRITIC_DEFECT_MODES = [
  'power_gnd_inverted',
  'signal_backflow',
  'torn_wire_vs_label',
  'wire_through_body_or_4way_cross',
  'label_text_or_flag_collision',
  'symmetry_or_alignment_broken',
] as const;
export type CriticDefectMode = (typeof CRITIC_DEFECT_MODES)[number];

export const SCH_NODE_FEAT_DIM_V3 = 44;
export const SCH_NODE_FEAT_DIM = 52;
export const SCH_PIN_SIDE_DIM = 12;
export const SCH_NUM_RELATIONS = 8;
export const CRITIC_NODE_FEAT_DIM = 36;
export const CRITIC_NUM_RELATIONS = 5;
export const SCH_GRID_MM = 2.54;
export const V4_SLOT_MAX_GRIDS = 12.0;
export const EDA_UNIT_TO_MM = 0.254; // 1 EasyEDA 10-mil schematic unit = 0.254 mm

// Canonical Draft v3.5 & Draft-Judge v4 Train-Serve feature constants (bit-aligned with oxme v4_sch_features.py)
const CANON_REF_VAL_H_MM = 1.6;
const CANON_REF_VAL_CHAR_W_MM = 0.92;
const CANON_REF_VAL_MIN_W_MM = 2.5;
const CANON_VERT_2PIN_PAD_X_MM = 0.6;
const CANON_VERT_2PIN_HALF_DY_MM = 0.9;
const CANON_HORIZ_PAD_Y_MM = 0.5;

const CANON_SIG_LABEL_H_MM = 1.8;
const CANON_SIG_LABEL_CHAR_W_MM = 1.15;
const CANON_SIG_LABEL_BASE_W_MM = 2.5;
const CANON_SIG_LABEL_MIN_W_MM = 3.5;

const CANON_PWR_FLAG_OFFSET_MM = 2.4;
const CANON_PWR_FLAG_H_MM = 1.6;
const CANON_PWR_FLAG_CHAR_W_MM = 0.9;
const CANON_PWR_FLAG_MIN_W_MM = 2.5;
const CANON_PWR_SYMBOL_CLEARANCE_MM = 3.8;
const CANON_GND_SYMBOL_H_MM = 3.8;

const V4_AUTO_NET_RE = /^(?:Net-?\(|unconnected-|N\$\d+|_\d+|NET_?\d+|anon_?\d+|\$N\d+|UNNAMED)/i;

function cleanV4LabelText(name: string): string {
  let s = String(name ?? '').trim();
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1).trim();
  if (s.startsWith('{') && s.endsWith('}')) s = s.slice(1, -1).trim();
  return s;
}

function isExplicitSignalNetNameV4(name: string): boolean {
  const s = cleanV4LabelText(name);
  if (s.length < 2) return false;
  return !V4_AUTO_NET_RE.test(s);
}

function estimateSignalLabelWidthMm(netName: string): number {
  const s = cleanV4LabelText(netName);
  if (!s) return 0;
  return Math.round(Math.max(CANON_SIG_LABEL_MIN_W_MM, s.length * CANON_SIG_LABEL_CHAR_W_MM + CANON_SIG_LABEL_BASE_W_MM) * 1000) / 1000;
}

function estimatePowerFlagWidthMm(railName: string): number {
  const s = cleanV4LabelText(railName) || 'PWR';
  return Math.round(Math.max(CANON_PWR_FLAG_MIN_W_MM, s.length * CANON_PWR_FLAG_CHAR_W_MM) * 1000) / 1000;
}

import {
  classifySchNetCanonical,
  cleanSchNetName,
  isLocalSeriesRailNet,
} from './schNetClassifier.js';
export { cleanSchNetName };

// Universal Net & Component Classifiers (backed by single-source `schNetClassifier.ts`)
const BUS_PROTO_RE =
  /(sda|scl|mosi|miso|sck|sclk|nss|cs|spi|i2c|uart|tx|rx|usb|dp|dm|d\+|d-|can|rs485|eth|rgmii|rmii|mdio|hdmi|mipi|lvds|gpio|pa\d|pb\d|pc\d|pd\d|pe\d|clk|clock|xtal|osc|rst|reset|nrst|boot|swdio|swclk|jtag|tdo|tdi|tms|tck|pwm|adc|dac|irq|int|en$|enable|pgood|fault|led)/i;

export function classifySchNet(netName: string): { isPower: boolean; isGnd: boolean; isNegRail: boolean } {
  const res = classifySchNetCanonical(netName);
  return { isPower: res.isPower, isGnd: res.isGnd, isNegRail: res.isNegRail };
}

export function classifySchComponent(ref: string, value: string, libId: string, pinCount: number): SchCategory {
  const r = ref.trim().toUpperCase();
  const v = value.trim().toUpperCase();
  const lid = libId.trim().toUpperCase();
  const lidTail = lid.includes(':') ? lid.slice(lid.lastIndexOf(':') + 1) : lid;

  if (r.startsWith('FB') || lid.includes('FERRITE') || lid.includes('BEAD') || lidTail.slice(0, 4).includes('FB')) {
    if (r.startsWith('FB') || r.startsWith('L') || r.startsWith('B')) return 'FB';
  }
  if ((r.startsWith('Y') || r.startsWith('X')) && !r.startsWith('XFR')) {
    if (lid.includes('XTAL') || lid.includes('CRYSTAL') || lid.includes('OSC') || lid.includes('RESONATOR') || r.startsWith('Y')) {
      return 'XTAL';
    }
  }
  if (lid.includes('CRYSTAL') || lid.includes('XTAL')) return 'XTAL';
  if (lid.includes('TVS') || lid.includes('ESD') || r.startsWith('TVS')) return 'TVS';
  if (r.startsWith('R') && !r.startsWith('REF')) return 'R';
  if (r.startsWith('C') && !r.startsWith('CN')) return 'C';
  if (r.startsWith('L') && !r.startsWith('LED')) return 'L';
  if (r.startsWith('D') || r.startsWith('LED')) {
    if (v.includes('TVS') || v.includes('ESD') || v.includes('PESD') || v.includes('USBLC') || v.includes('TPD')) {
      return 'TVS';
    }
    return 'D';
  }
  if (r.startsWith('Q') || lid.includes('MOSFET') || lid.includes('TRANSISTOR') || lid.includes('BJT')) return 'Q';
  if (
    r.startsWith('J') || r.startsWith('P') || r.startsWith('CN') || r.startsWith('CON') ||
    lid.includes('CONN') || lid.includes('HEADER')
  ) {
    return 'CONN';
  }
  if (
    (r.startsWith('SW') || r.startsWith('S') || r.startsWith('BT') || r.startsWith('K')) &&
    (lid.includes('SW') || lid.includes('SWITCH') || lid.includes('BUTTON') || r.startsWith('SW'))
  ) {
    return 'SW';
  }
  if (r.startsWith('U') || r.startsWith('IC') || pinCount >= 5) {
    if (lid.includes('CONN') || lid.includes('HEADER')) return 'CONN';
    return 'IC';
  }
  if (lid.includes('DEVICE:R') || lid.endsWith(':R')) return 'R';
  if (lid.includes('DEVICE:C') || lid.endsWith(':C')) return 'C';
  if (lid.includes('DEVICE:L') || lid.endsWith(':L')) return 'L';
  if (pinCount >= 4) return 'IC';
  return 'OTHER';
}

const SI_MULT: Record<string, number> = {
  p: 1e-12, n: 1e-9, u: 1e-6, 'µ': 1e-6, 'μ': 1e-6,
  m: 1e-3, k: 1e3, K: 1e3, M: 1e6, meg: 1e6, G: 1e9,
};
const VAL_RE = /([0-9]+(?:\.[0-9]+)?)\s*(p|n|u|µ|μ|m|k|K|M|meg|G)?\s*(ohm|Ω|R|F|H)?/i;
const RKM_RE = /^([0-9]+)([rRkKmMuUnNpP])([0-9]*)$/;

export function parseSchValueFeatures(category: SchCategory, value: string): [number, number, number] {
  const v = value.trim();
  if (!v || v === '~' || v === 'DNP' || v === 'NC') return [0, 0, 0];

  const mr = RKM_RE.exec(v);
  if (mr && (category === 'R' || category === 'C' || category === 'L')) {
    const [, a, sym, b] = mr;
    const num = Number(b ? `${a}.${b}` : a);
    const mult = sym === 'r' || sym === 'R' ? 1.0 : (SI_MULT[sym] ?? 1.0);
    const val = num * mult;
    if (val > 0) {
      const lv = Math.log10(val);
      const kind = category === 'R' ? 0.25 : category === 'C' ? 0.5 : 0.75;
      return [1.0, Math.max(-1.0, Math.min(1.0, lv / 12.0)), kind];
    }
  }

  const m = VAL_RE.exec(v);
  if (m && (category === 'R' || category === 'C' || category === 'L' || category === 'FB')) {
    const num = Number(m[1]);
    const pref = m[2] ?? '';
    const unit = (m[3] ?? '').toLowerCase();
    let mult = SI_MULT[pref] ?? 1.0;
    if (category === 'C' && pref === '' && unit === 'f') mult = 1.0;
    else if (category === 'C' && pref === '' && num >= 1.0) mult = 1e-6;
    const val = num * mult;
    if (val > 0) {
      const lv = Math.log10(val);
      const kind = category === 'R' ? 0.25 : category === 'C' ? 0.5 : 0.75;
      return [1.0, Math.max(-1.0, Math.min(1.0, lv / 12.0)), kind];
    }
  }
  return [0, 0, 0];
}

export function isPolarizedSchComponent(category: SchCategory, value: string, libId: string): boolean {
  if (category === 'D' || category === 'Q' || category === 'IC') return true;
  const lid = libId.toUpperCase();
  const v = value.toUpperCase();
  return category === 'C' && (lid.includes('CP') || lid.includes('POL') || lid.includes('ELEC') || lid.includes('TANT') || v.includes('+'));
}

export function isExplicitSchNetName(netName: string): boolean {
  if (!netName) return false;
  const s = netName.trim();
  if (!s || s.startsWith('$')) return false;
  const low = s.toLowerCase();
  return !low.startsWith('net-(') && !low.startsWith('unconnected-');
}

export function isBusProtocolSchNet(netName: string): boolean {
  if (!isExplicitSchNetName(netName)) return false;
  return BUS_PROTO_RE.test(cleanSchNetName(netName));
}

function normalizeElecType(dir?: string): string {
  const s = (dir ?? '').trim().toLowerCase();
  if (!s) return 'passive';
  if (s.includes('power') && s.includes('out')) return 'power_out';
  if (s.includes('power') || s === 'pwr') return 'power_in';
  if (s === 'in' || s === 'input') return 'input';
  if (s === 'out' || s === 'output') return 'output';
  if (s.includes('tri') || s.includes('tristate')) return 'tri_state';
  if (s.includes('open_col') || s.includes('opencol')) return 'open_collector';
  if (s.includes('open_emit') || s.includes('openemit')) return 'open_emitter';
  if (s.includes('bi') || s === 'io') return 'bidirectional';
  return 'passive';
}

function pinSideToCode(side: PinSide | AttachSide | undefined): AttachSide {
  if (side === 'L' || side === 'left') return 'L';
  if (side === 'R' || side === 'right') return 'R';
  if (side === 'T' || side === 'top') return 'T';
  if (side === 'B' || side === 'bottom') return 'B';
  return 'L';
}

function sigmoid(x: number): number {
  const c = Math.max(-15, Math.min(15, x));
  return 1 / (1 + Math.exp(-c));
}

function softmax(arr: readonly number[]): number[] {
  let max = -Infinity;
  for (const v of arr) if (v > max) max = v;
  const exps = arr.map((v) => Math.exp(Math.max(-40, v - max)));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => e / sum);
}

export function decodeSlotSpacingMm(t: number, maxGrids = V4_SLOT_MAX_GRIDS): number {
  const tc = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0.5));
  return SCH_GRID_MM * Math.ceil(Math.max(2, maxGrids * tc));
}

// ---------------------------------------------------------------------------
// Draft (`SchLayoutGPS v3`) Input/Output Contracts & Builder
// ---------------------------------------------------------------------------

export interface DraftPinInput {
  number: string;
  name?: string;
  side: PinSide | AttachSide;
  elecType?: string;
  netName?: string;
}

export interface DraftComponentInput {
  ref: string;
  value?: string;
  libId?: string;
  /** Symbol body width in mm (or pass `geometry` from EasyEDA to auto-convert 10-mil -> mm) */
  bodyWidthMm?: number;
  bodyHeightMm?: number;
  geometry?: SymbolGeometry;
  isMultiUnit?: boolean;
  pins?: DraftPinInput[];
}

export type DraftNetPinSpec = string | { ref: string; pin: string };

export interface DraftNetInput {
  name: string;
  /** Pairs of `{ ref, pin }` OR EasyEDA pin strings like `"U1.5"` / `"J1.A4B9"` */
  pins: DraftNetPinSpec[];
}

export interface NormalizedDraftNet {
  name: string;
  pins: Array<{ ref: string; pin: string }>;
}

/**
 * Parse a single pin reference (`"U1.5"`, `"J1.A4B9"`, `"U1:5"`, or `{ ref, pin }`) into `{ ref, pin }`.
 */
export function parseDraftNetPinSpec(spec: unknown): { ref: string; pin: string } | null {
  if (typeof spec === 'string') {
    const trimmed = spec.trim();
    if (!trimmed) return null;
    const dotIdx = trimmed.indexOf('.');
    const colonIdx = trimmed.indexOf(':');
    const sepIdx =
      dotIdx > 0 && colonIdx > 0
        ? Math.min(dotIdx, colonIdx)
        : dotIdx > 0
          ? dotIdx
          : colonIdx > 0
            ? colonIdx
            : -1;
    if (sepIdx <= 0 || sepIdx >= trimmed.length - 1) return null;
    const ref = trimmed.slice(0, sepIdx).trim();
    const pin = trimmed.slice(sepIdx + 1).trim();
    return ref && pin ? { ref, pin } : null;
  }
  if (spec && typeof spec === 'object') {
    const o = spec as Record<string, unknown>;
    const ref = typeof o.ref === 'string' ? o.ref.trim() : typeof o.designator === 'string' ? o.designator.trim() : '';
    const rawPin = o.pin ?? o.pinNumber ?? o.number;
    const pin = rawPin !== undefined && rawPin !== null ? String(rawPin).trim() : '';
    return ref && pin ? { ref, pin } : null;
  }
  return null;
}

/**
 * Normalize `draft_nets` accepting both tool-schema string arrays (`["U1.5", "R1.1"]`)
 * and structured `{ ref, pin }` arrays without throwing on malformed entries.
 */
export function normalizeDraftNets(rawNets?: readonly DraftNetInput[]): NormalizedDraftNet[] {
  if (!Array.isArray(rawNets) || rawNets.length === 0) return [];
  const out: NormalizedDraftNet[] = [];
  for (const en of rawNets) {
    if (!en || typeof en !== 'object') continue;
    const name = typeof en.name === 'string' ? en.name.trim() : '';
    if (!name || !Array.isArray(en.pins)) continue;
    const pins: Array<{ ref: string; pin: string }> = [];
    for (const rawPin of en.pins) {
      const parsed = parseDraftNetPinSpec(rawPin);
      if (parsed) pins.push(parsed);
    }
    if (pins.length > 0) out.push({ name, pins });
  }
  return out;
}

export type WeaveRole =
  | 'anchor'
  | 'downstream_ic'
  | 'shunt_decouple'
  | 'shunt_pullup'
  | 'shunt_pulldown'
  | 'divider_hi'
  | 'divider_lo'
  | 'local_fb'
  | 'remote_fb'
  | 'series_rail_top'
  | 'series_rail_bottom'
  | 'series_passive'
  | 'general';

export interface DraftSlotAlignHint {
  my_pin: string;
  to: string;
  gap: number;
  offset_x?: number;
  offset_y?: number;
}

export interface DraftPlannedSlot {
  ref: string;
  x: number;
  y: number;
  rotation: 0 | 90 | 180 | 270;
  block_id: number;
  micro_block_id?: number;
  role?: WeaveRole;
  anchor_ref?: string;
  align_hint?: DraftSlotAlignHint;
  pose_note?: string;
}

export interface DraftMicroBlockPlan {
  micro_block_id: number;
  logical_block_id: number;
  label: string;
  anchor?: string;
  refs: string[];
  placements: DraftPlannedSlot[];
}

export interface DraftWiringGuide {
  power_flags: Array<{ net: string; pins: string[]; chain_wire?: boolean; hint?: string }>;
  direct_wires: Array<{ net: string; pins: string[]; confidence: number }>;
  net_ports: Array<{ net: string; pins: string[]; confidence: number; reason?: string }>;
}

export interface DraftJudgeAlert {
  ref: string;
  defect: CriticDefectMode;
  score: number;
  fix_hint: string;
  suggested_rotation_delta?: 180;
}

export interface LiveDraftJudgeFeedback {
  model: 'Draft-Judge';
  readability_score: number;
  readability_index: number;
  status: 'clean' | 'minor' | 'needs_attention' | 'partial_wiring';
  latency_ms: number;
  alerts: DraftJudgeAlert[];
  wiring_advisories?: string[];
  note?: string;
}

export interface DraftCompiledBlueprint {
  model: 'Draft' | 'Draft+Draft-Judge';
  version: string;
  provider: string;
  latency_ms: number;
  micro_blocks: DraftMicroBlockPlan[];
  suggested_slots: DraftPlannedSlot[];
  wiring_guide: DraftWiringGuide;
  virtual_judge?: {
    readability_score: number;
    readability_index: number;
    candidates_evaluated: number;
    selected_variant: string;
    refinements_accepted: number;
    residual_alerts: DraftJudgeAlert[];
  };
  prior: DraftLayoutPrior;
}

export interface DraftComponentPrior {
  ref: string;
  category: SchCategory;
  block_id: number;
  flow_rank_x: number;
  rail_level_y: number;
  pin_axis_intent: PinAxisIntent;
  pin_axis_confidence: number;
  polarity_flip: boolean;
  suggest_mirror_x: boolean;
  /** Concrete EasyEDA Pro recommended rotation (0|90|180|270) verified against real pin polarity when available */
  suggested_rotation_deg: 0 | 90 | 180 | 270;
  attach_side: AttachSide;
  slot_offset_eda: { dx: number; dy: number };
  slot_spacing_eda: { x: number; y: number };
  weave_role?: WeaveRole;
  anchor_ref?: string;
  pose_note?: string;
}

export interface DraftNetPrior {
  net: string;
  policy: NetConnectionPolicy;
  confidence: number;
  probs: { direct_wire: number; net_label: number; local_power_flag: number };
  label_vs_wire_margin: number;
}

export interface DraftBlockSummary {
  block_id: number;
  refs: string[];
  mean_flow_x: number;
  mean_rail_y: number;
}

export interface DraftLayoutPrior {
  model: 'Draft';
  model_id: 'draft';
  version: string;
  provider: string;
  latency_ms: number;
  blocks: DraftBlockSummary[];
  /** Components ordered left->right (primary `flow_rank_x`), top->bottom (secondary `-rail_level_y`) */
  flow_order: string[];
  components: DraftComponentPrior[];
  nets: DraftNetPrior[];
}

interface InternalDraftComp {
  idx: number;
  ref: string;
  value: string;
  libId: string;
  category: SchCategory;
  isPolarized: boolean;
  isMultiUnit: boolean;
  valFeats: [number, number, number];
  libBodyWMm: number;
  libBodyHMm: number;
  defaultOrientation?: 'horizontal' | 'vertical';
  geometry?: SymbolGeometry;
  pins: Array<{
    number: string;
    name?: string;
    libSide: AttachSide;
    elecType: string;
    netName: string;
    lx?: number;
    ly?: number;
    localRot?: number;
  }>;
  libPinSideFracs: [number, number, number, number];
  libPinElecFracs: [number, number, number, number];
}

interface InternalDraftNet {
  netId: number;
  name: string;
  isPower: boolean;
  isGnd: boolean;
  isNegRail: boolean;
  pinRefs: Array<{ ci: number; pinNum: string }>;
  compIndices: number[];
}

export interface DraftBuiltTensors {
  nComps: number;
  nNets: number;
  nTotal: number;
  nodeFeatDim: number;
  nodeFeats: Float32Array;
  pinSideFeats: Float32Array;
  adj: Float32Array;
  comps: InternalDraftComp[];
  nets: InternalDraftNet[];
}

/**
 * Build bit-aligned `Draft` (`SchLayoutGPS v3.5` 52-dim / legacy `v3` 44-dim) tensors
 * from platform-independent component & net specs.
 */
export function buildDraftTensors(
  rawComps: readonly DraftComponentInput[],
  explicitNets?: readonly DraftNetInput[],
  opts: { nodeFeatDim?: number } = {},
): DraftBuiltTensors {
  const nodeFeatDim = opts.nodeFeatDim === SCH_NODE_FEAT_DIM_V3 ? SCH_NODE_FEAT_DIM_V3 : SCH_NODE_FEAT_DIM;
  const refToIdx = new Map<string, number>();
  const comps: InternalDraftComp[] = [];

  for (const rc of rawComps) {
    const ref = rc.ref.trim();
    if (!ref) continue;
    const idx = comps.length;
    refToIdx.set(ref.toUpperCase(), idx);

    const geom = rc.geometry;
    const pinsSrc: DraftPinInput[] =
      rc.pins && rc.pins.length > 0
        ? rc.pins
        : geom
          ? geom.pins.map((p) => ({
              number: p.pinNumber,
              name: p.pinName,
              side: p.side,
              elecType: p.direction,
            }))
          : [];

    const geomPinByNum = new Map<string, { x: number; y: number; rotation: number; name?: string }>();
    if (geom) {
      for (const gp of geom.pins) {
        geomPinByNum.set(gp.pinNumber.toUpperCase(), {
          x: gp.x,
          y: gp.y,
          rotation: gp.rotation,
          name: gp.pinName,
        });
      }
    }

    const pins = pinsSrc.map((p) => {
      const pNum = String(p.number);
      const gp = geomPinByNum.get(pNum.toUpperCase());
      return {
        number: pNum,
        ...(p.name || gp?.name ? { name: p.name ?? gp?.name } : {}),
        libSide: pinSideToCode(p.side),
        elecType: normalizeElecType(p.elecType),
        netName: p.netName?.trim() ?? '',
        ...(gp ? { lx: gp.x, ly: gp.y, localRot: gp.rotation } : {}),
      };
    });

    const value = (rc.value ?? '').trim();
    const libId = (rc.libId ?? '').trim();
    const category = classifySchComponent(ref, value, libId, pins.length);
    const valFeats = parseSchValueFeatures(category, value);
    const isPolarized = isPolarizedSchComponent(category, value, libId);

    const libBodyWMm =
      rc.bodyWidthMm ??
      (geom ? Math.max(2.54, (geom.bodyBBox.maxX - geom.bodyBBox.minX) * EDA_UNIT_TO_MM) : pins.length >= 4 ? 15.24 : 5.08);
    const libBodyHMm =
      rc.bodyHeightMm ??
      (geom ? Math.max(2.54, (geom.bodyBBox.maxY - geom.bodyBBox.minY) * EDA_UNIT_TO_MM) : pins.length >= 4 ? 20.32 : 2.54);

    const pinCnt = Math.max(1, pins.length);
    let cL = 0, cR = 0, cT = 0, cB = 0;
    let pwrTl = 0, gndBr = 0, inL = 0, outR = 0;
    for (const sp of pins) {
      if (sp.libSide === 'L') cL++;
      else if (sp.libSide === 'R') cR++;
      else if (sp.libSide === 'T') cT++;
      else cB++;

      if (sp.elecType.includes('power') && (sp.libSide === 'T' || sp.libSide === 'L')) pwrTl++;
      if (sp.elecType.includes('power') && (sp.libSide === 'B' || sp.libSide === 'R')) gndBr++;
      if ((sp.elecType === 'input' || sp.elecType === 'tri_state') && sp.libSide === 'L') inL++;
      if (
        (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') &&
        sp.libSide === 'R'
      ) {
        outR++;
      }
    }

    comps.push({
      idx,
      ref,
      value,
      libId,
      category,
      isPolarized,
      isMultiUnit: Boolean(rc.isMultiUnit),
      valFeats,
      libBodyWMm,
      libBodyHMm,
      defaultOrientation: geom?.twoPinOrientation,
      ...(geom ? { geometry: geom } : {}),
      pins,
      libPinSideFracs: [cL / pinCnt, cR / pinCnt, cT / pinCnt, cB / pinCnt],
      libPinElecFracs: [pwrTl / pinCnt, gndBr / pinCnt, inL / pinCnt, outR / pinCnt],
    });
  }

  // Merge pin netNames from normalized explicitNets (accepts both "U1.5" strings and { ref, pin } objects)
  const normalizedNets = normalizeDraftNets(explicitNets);
  if (normalizedNets.length > 0) {
    for (const en of normalizedNets) {
      const nName = en.name;
      for (const ep of en.pins) {
        const ci = refToIdx.get(ep.ref.toUpperCase());
        if (ci === undefined) continue;
        const c = comps[ci];
        const epPinUp = ep.pin.toUpperCase();
        let sp =
          c.pins.find((p) => p.number.toUpperCase() === epPinUp) ??
          c.pins.find((p) => p.name && p.name.toUpperCase() === epPinUp);
        if (!sp) {
          sp = { number: ep.pin, libSide: c.pins.length % 2 === 0 ? 'L' : 'R', elecType: 'passive', netName: nName };
          c.pins.push(sp);
        } else if (!sp.netName) {
          sp.netName = nName;
        }
      }
    }
  }

  // Build deduplicated net table
  const netMap = new Map<string, InternalDraftNet>();
  for (const c of comps) {
    for (const sp of c.pins) {
      const nName = sp.netName.trim();
      if (!nName) continue;
      let net = netMap.get(nName);
      if (!net) {
        const cls = classifySchNet(nName);
        net = {
          netId: netMap.size,
          name: nName,
          isPower: cls.isPower,
          isGnd: cls.isGnd,
          isNegRail: cls.isNegRail,
          pinRefs: [],
          compIndices: [],
        };
        netMap.set(nName, net);
      }
      net.pinRefs.push({ ci: c.idx, pinNum: sp.number });
      if (!net.compIndices.includes(c.idx)) net.compIndices.push(c.idx);
    }
  }
  const nets = Array.from(netMap.values());

  const nC = comps.length;
  const nN = nets.length;
  const nTot = Math.max(1, nC + nN);

  const icSet = new Set(comps.filter((c) => c.pins.length >= 3).map((c) => c.idx));
  const bigIcSet = new Set(comps.filter((c) => c.pins.length >= 4).map((c) => c.idx));
  const connSet = new Set(comps.filter((c) => c.category === 'CONN').map((c) => c.idx));
  const netTouchesIc = nets.map((n) => n.compIndices.some((ci) => bigIcSet.has(ci)));
  const netTouchesConn = nets.map((n) => n.compIndices.some((ci) => connSet.has(ci)));
  const netIcDeg = nets.map((n) => n.compIndices.filter((ci) => bigIcSet.has(ci)).length);

  const netIcLrFrac = new Float32Array(nN);
  const netIcTbFrac = new Float32Array(nN);
  const netIcSidesByComp: Array<Map<number, Set<AttachSide>>> = nets.map(() => new Map());

  for (let ni = 0; ni < nN; ni++) {
    let lr = 0, tb = 0, mp = 0;
    for (const { ci, pinNum } of nets[ni].pinRefs) {
      if (!icSet.has(ci)) continue;
      const sp = comps[ci].pins.find((p) => p.number === pinNum);
      if (!sp) continue;
      mp++;
      let sset = netIcSidesByComp[ni].get(ci);
      if (!sset) {
        sset = new Set();
        netIcSidesByComp[ni].set(ci, sset);
      }
      sset.add(sp.libSide);
      if (sp.libSide === 'L' || sp.libSide === 'R') lr++;
      else tb++;
    }
    if (mp > 0) {
      netIcLrFrac[ni] = lr / mp;
      netIcTbFrac[ni] = tb / mp;
    }
  }

  const nodeFeats = new Float32Array(nTot * nodeFeatDim);
  const pinSideFeats = new Float32Array(nTot * SCH_PIN_SIDE_DIM);

  // Component nodes [0..nC-1]
  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const base = ci * nodeFeatDim;
    nodeFeats[base + 0] = 1.0;
    nodeFeats[base + 2 + (SCH_CAT_TO_IDX[c.category] ?? SCH_CAT_TO_IDX.OTHER)] = 1.0;

    const nPins = Math.max(1, c.pins.length);
    let pwrPins = 0, gndPins = 0, sigPins = 0, icLinks = 0, connLinks = 0;
    let lrHits = 0, tbHits = 0, expHits = 0, busHits = 0;
    const pinNetObjs: Array<InternalDraftNet | undefined> = [];

    for (const sp of c.pins) {
      const no = sp.netName ? netMap.get(sp.netName) : undefined;
      pinNetObjs.push(no);
      if (!no) continue;
      if (no.isGnd || no.isNegRail) gndPins++;
      else if (no.isPower) pwrPins++;
      else sigPins++;
      if (netTouchesIc[no.netId]) icLinks++;
      if (netTouchesConn[no.netId]) connLinks++;
      lrHits += netIcLrFrac[no.netId];
      tbHits += netIcTbFrac[no.netId];
      if (isExplicitSchNetName(no.name)) expHits += 1;
      if (isBusProtocolSchNet(no.name)) busHits += 1;
    }

    nodeFeats[base + 14] = sigPins / nPins;
    nodeFeats[base + 15] = pwrPins > 0 ? 1.0 : 0.0;
    nodeFeats[base + 16] = gndPins > 0 ? 1.0 : 0.0;
    nodeFeats[base + 17] = Math.log1p(nPins) / 5.0;
    nodeFeats[base + 18] = c.pins.length === 2 ? 1.0 : 0.0;
    nodeFeats[base + 19] = c.pins.length >= 3 ? 1.0 : 0.0;
    nodeFeats[base + 20] = c.isPolarized ? 1.0 : 0.0;
    nodeFeats[base + 21] = c.valFeats[0];
    nodeFeats[base + 22] = c.valFeats[1];
    nodeFeats[base + 23] = c.valFeats[2];
    nodeFeats[base + 24] = Math.min(c.ref.length, 12) / 12.0;
    nodeFeats[base + 25] = Math.min(c.value.length, 16) / 16.0;
    nodeFeats[base + 26] = Math.min(pwrPins + gndPins, 4) / 4.0;
    const perimGrid = Math.max(1.0, (c.libBodyWMm + c.libBodyHMm) / SCH_GRID_MM);
    nodeFeats[base + 27] = Math.min(4.0, nPins / perimGrid) / 4.0;

    if (c.pins.length === 2) {
      const no0 = pinNetObjs[0];
      const no1 = pinNetObjs[1];
      if (no0) {
        nodeFeats[base + 28] = no0.isPower && !no0.isNegRail ? 1.0 : 0.0;
        nodeFeats[base + 29] = no0.isGnd || no0.isNegRail ? 1.0 : 0.0;
      }
      if (no1) {
        nodeFeats[base + 30] = no1.isPower && !no1.isNegRail ? 1.0 : 0.0;
        nodeFeats[base + 31] = no1.isGnd || no1.isNegRail ? 1.0 : 0.0;
      }
    }

    nodeFeats[base + 32] = icLinks / nPins;
    nodeFeats[base + 33] = connLinks / nPins;

    let isBridgeCand = 0.0;
    let asymSig = 0.0;
    let sameIcVertBridge = 0.0;
    let sameIcHorizBridge = 0.0;
    if (c.pins.length === 2 && pinNetObjs[0] && pinNetObjs[1]) {
      const no0 = pinNetObjs[0];
      const no1 = pinNetObjs[1];
      if ((no0.isPower && no1.isGnd) || (no1.isPower && no0.isGnd)) {
        asymSig = 1.0;
      } else if (!no0.isPower && !no0.isGnd && !no1.isPower && !no1.isGnd && no0.netId !== no1.netId) {
        const s1Set = new Set(no1.compIndices);
        const sharedIcs = no0.compIndices.filter((x) => s1Set.has(x) && icSet.has(x));
        if (sharedIcs.length > 0) {
          isBridgeCand = 1.0;
          for (const icI of sharedIcs) {
            const s0 = netIcSidesByComp[no0.netId].get(icI);
            const s1 = netIcSidesByComp[no1.netId].get(icI);
            if (s0 && s1) {
              if ((s0.has('L') && s1.has('L')) || (s0.has('R') && s1.has('R'))) sameIcVertBridge = 1.0;
              if ((s0.has('T') && s1.has('T')) || (s0.has('B') && s1.has('B'))) sameIcHorizBridge = 1.0;
            }
          }
        }
        const d0 = netIcDeg[no0.netId];
        const d1 = netIcDeg[no1.netId];
        if (d0 !== d1) asymSig = d0 > d1 ? 0.5 : -0.5;
      }
    }

    nodeFeats[base + 34] = isBridgeCand;
    nodeFeats[base + 35] = asymSig;
    nodeFeats[base + 36] = lrHits / nPins;
    nodeFeats[base + 37] = tbHits / nPins;
    nodeFeats[base + 38] = sameIcVertBridge;
    nodeFeats[base + 39] = sameIcHorizBridge;
    nodeFeats[base + 40] = expHits / nPins;
    nodeFeats[base + 41] = busHits / nPins;
    nodeFeats[base + 42] = c.category === 'CONN' ? 0.15 : c.category === 'IC' ? 0.55 : 0.5;
    nodeFeats[base + 43] = pwrPins > 0 && gndPins === 0 ? 1.0 : gndPins > 0 && pwrPins === 0 ? -1.0 : 0.0;

    // Draft v3.5 (`oxme.draft.v2`) dims 44..51: deterministic netlist-only label width & power/GND flag occupancy
    if (nodeFeatDim >= SCH_NODE_FEAT_DIM) {
      const sideSigW = [0.0, 0.0, 0.0, 0.0]; // L, R, T, B in mm
      let maxSigW = 0.0;
      let maxPwrW = 0.0;
      let pwrOccPinCnt = 0;
      let gndOccPinCnt = 0;
      for (let pi = 0; pi < c.pins.length; pi++) {
        const sp = c.pins[pi];
        const no = pinNetObjs[pi];
        if (!no) continue;
        const sIdx = sp.libSide === 'L' ? 0 : sp.libSide === 'R' ? 1 : sp.libSide === 'T' ? 2 : 3;
        if (no.isGnd || no.isNegRail) {
          gndOccPinCnt++;
        } else if (no.isPower) {
          pwrOccPinCnt++;
          maxPwrW = Math.max(maxPwrW, estimatePowerFlagWidthMm(no.name));
        } else if (isExplicitSignalNetNameV4(no.name)) {
          const lw = estimateSignalLabelWidthMm(no.name);
          if (lw > sideSigW[sIdx]) sideSigW[sIdx] = lw;
          if (lw > maxSigW) maxSigW = lw;
        }
      }
      for (let si = 0; si < 4; si++) {
        nodeFeats[base + 44 + si] = Math.min(1.5, sideSigW[si] / 25.4);
      }
      nodeFeats[base + 48] = Math.min(1.5, maxSigW / 25.4);
      if (pwrOccPinCnt > 0) {
        const pwrOccMm = Math.max(CANON_PWR_FLAG_MIN_W_MM, maxPwrW) + CANON_PWR_SYMBOL_CLEARANCE_MM;
        nodeFeats[base + 49] = Math.min(1.5, (pwrOccMm + Math.min(pwrOccPinCnt - 1, 3) * 2.0) / 25.4);
      }
      if (gndOccPinCnt > 0) {
        nodeFeats[base + 50] = Math.min(1.0, 0.28 + Math.min(gndOccPinCnt, 4) * 0.18);
      }
      const bwOcc = Math.max(2.54, c.libBodyWMm || 0.0);
      const bhOcc = Math.max(2.54, c.libBodyHMm || 0.0);
      let effW: number;
      let effH: number;
      if (c.pins.length <= 2) {
        effW = bwOcc + maxSigW + (pwrOccPinCnt > 0 ? maxPwrW * 0.5 : 0.0);
        effH =
          bhOcc +
          (pwrOccPinCnt > 0 ? CANON_PWR_SYMBOL_CLEARANCE_MM : 0.0) +
          (gndOccPinCnt > 0 ? CANON_GND_SYMBOL_H_MM : 0.0) +
          CANON_REF_VAL_H_MM;
      } else {
        effW = bwOcc + sideSigW[0] + sideSigW[1] + (pwrOccPinCnt > 0 ? maxPwrW * 0.4 : 0.0);
        effH =
          bhOcc +
          sideSigW[2] * 0.5 +
          sideSigW[3] * 0.5 +
          (pwrOccPinCnt > 0 ? CANON_PWR_SYMBOL_CLEARANCE_MM : 0.0) +
          (gndOccPinCnt > 0 ? CANON_GND_SYMBOL_H_MM : 0.0) +
          2.0 * CANON_REF_VAL_H_MM;
      }
      const areaRatio = (effW * effH) / Math.max(bwOcc * bhOcc, 2.0);
      nodeFeats[base + 51] = Math.min(1.5, Math.log1p(Math.max(0.0, areaRatio - 1.0)) / 3.0);
    }

    const pb = ci * SCH_PIN_SIDE_DIM;
    pinSideFeats[pb + 0] = c.libPinSideFracs[0];
    pinSideFeats[pb + 1] = c.libPinSideFracs[1];
    pinSideFeats[pb + 2] = c.libPinSideFracs[2];
    pinSideFeats[pb + 3] = c.libPinSideFracs[3];
    pinSideFeats[pb + 4] = Math.min(c.libBodyWMm / 50.0, 2.0);
    pinSideFeats[pb + 5] = Math.min(c.libBodyHMm / 50.0, 2.0);
    pinSideFeats[pb + 6] = c.isMultiUnit ? 1.0 : 0.0;
    pinSideFeats[pb + 7] = c.libPinElecFracs[0];
    pinSideFeats[pb + 8] = c.libPinElecFracs[1];
    pinSideFeats[pb + 9] = c.libPinElecFracs[2];
    pinSideFeats[pb + 10] = c.libPinElecFracs[3];
    pinSideFeats[pb + 11] = Math.min(10.0, Math.max(0.1, c.libBodyHMm / Math.max(c.libBodyWMm, 1.0))) / 10.0;
  }

  // Net nodes [nC..nC+nN-1]
  for (let ni = 0; ni < nN; ni++) {
    const net = nets[ni];
    const u = nC + ni;
    const deg = Math.max(1, net.pinRefs.length);
    const base = u * nodeFeatDim;
    const isSig = !net.isPower && !net.isGnd;

    nodeFeats[base + 1] = 1.0;
    nodeFeats[base + 14] = isSig ? 1.0 : 0.0;
    nodeFeats[base + 15] = net.isPower && !net.isNegRail ? 1.0 : 0.0;
    nodeFeats[base + 16] = net.isGnd || net.isNegRail ? 1.0 : 0.0;
    nodeFeats[base + 17] = Math.log1p(deg) / 5.0;
    nodeFeats[base + 24] = Math.min(net.name.length, 16) / 16.0;
    nodeFeats[base + 26] = ((net.isPower || net.isGnd ? 1.0 : 0.0) * Math.min(deg, 16)) / 16.0;
    nodeFeats[base + 27] = Math.min(deg, 32) / 32.0;
    nodeFeats[base + 32] = netTouchesIc[ni] ? 1.0 : 0.0;
    nodeFeats[base + 33] = netTouchesConn[ni] ? 1.0 : 0.0;
    nodeFeats[base + 36] = netIcLrFrac[ni];
    nodeFeats[base + 37] = netIcTbFrac[ni];
    nodeFeats[base + 38] = isExplicitSchNetName(net.name) ? 1.0 : 0.0;
    nodeFeats[base + 39] = isBusProtocolSchNet(net.name) ? 1.0 : 0.0;
    nodeFeats[base + 40] = net.compIndices.length >= 2 && netIcDeg[ni] >= 2 ? 1.0 : 0.0;
    nodeFeats[base + 41] = Math.min(1.0, netIcDeg[ni] / 3.0);
    nodeFeats[base + 42] = net.compIndices.every((ci) => comps[ci].pins.length <= 2) ? 1.0 : 0.0;
    nodeFeats[base + 43] = net.isPower && !net.isNegRail ? 1.0 : net.isGnd || net.isNegRail ? -1.0 : 0.0;

    const sideCnt = [0, 0, 0, 0];
    const elecCnt = [0, 0, 0, 0];
    let mpTot = 0;
    const compPinCounts: number[] = [];
    for (const { ci, pinNum } of net.pinRefs) {
      compPinCounts.push(comps[ci].pins.length);
      const sp = comps[ci].pins.find((p) => p.number === pinNum);
      if (sp) {
        if (comps[ci].pins.length >= 3) {
          mpTot++;
          const sIdx = sp.libSide === 'L' ? 0 : sp.libSide === 'R' ? 1 : sp.libSide === 'T' ? 2 : 3;
          sideCnt[sIdx] += 1;
        }
        if (sp.elecType.includes('power')) elecCnt[0] += 1;
        else if (sp.elecType === 'input' || sp.elecType === 'tri_state') elecCnt[1] += 1;
        else if (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') elecCnt[2] += 1;
        else elecCnt[3] += 1;
      }
    }
    const pb = u * SCH_PIN_SIDE_DIM;
    if (mpTot > 0) {
      for (let k = 0; k < 4; k++) pinSideFeats[pb + k] = sideCnt[k] / mpTot;
    }
    for (let k = 0; k < 4; k++) pinSideFeats[pb + 4 + k] = elecCnt[k] / deg;
    if (compPinCounts.length > 0) {
      const meanP = compPinCounts.reduce((a, b) => a + b, 0) / compPinCounts.length;
      const minP = Math.min(...compPinCounts);
      const maxP = Math.max(...compPinCounts);
      pinSideFeats[pb + 8] = Math.min(1.0, meanP / 32.0);
      pinSideFeats[pb + 9] = Math.min(1.0, minP / 32.0);
      pinSideFeats[pb + 10] = Math.min(1.0, maxP / 32.0);
    }
    pinSideFeats[pb + 11] = net.compIndices.length >= 5 ? 1.0 : 0.0;
  }

  // 8-relation adjacency [8, nTot, nTot]
  const adj = new Float32Array(SCH_NUM_RELATIONS * nTot * nTot);
  const setMax = (rel: number, r: number, col: number, val: number) => {
    const idx = (rel * nTot + r) * nTot + col;
    if (val > adj[idx]) adj[idx] = val;
  };

  const compDeg = comps.map((c) => Math.max(1, c.pins.length));
  const netDeg = nets.map((n) => Math.max(1, n.pinRefs.length));

  for (let ni = 0; ni < nN; ni++) {
    const net = nets[ni];
    const u = nC + ni;
    const relMain = net.isGnd || net.isNegRail ? 2 : net.isPower ? 1 : 0;
    for (const { ci, pinNum } of net.pinRefs) {
      const w = 1.0 / Math.sqrt(compDeg[ci] * netDeg[ni]);
      setMax(relMain, ci, u, w);
      setMax(relMain, u, ci, w);

      const cObj = comps[ci];
      const sp = cObj.pins.find((p) => p.number === pinNum);
      if (cObj.pins.length >= 3 && sp) {
        const relHv = sp.libSide === 'L' || sp.libSide === 'R' ? 4 : 5;
        setMax(relHv, ci, u, w);
        setMax(relHv, u, ci, w);
      }

      let relDir: number;
      if (cObj.pins.length === 2) {
        relDir = cObj.pins[0].number === pinNum ? 6 : 7;
      } else if (sp && (sp.elecType === 'output' || sp.elecType === 'power_out' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter')) {
        relDir = 7;
      } else if (sp && sp.elecType === 'input') {
        relDir = 6;
      } else {
        relDir = !sp || sp.libSide === 'L' || sp.libSide === 'T' ? 6 : 7;
      }
      setMax(relDir, ci, u, w);
      setMax(relDir, u, ci, w);
    }

    if (relMain === 0 && net.compIndices.length >= 2 && net.compIndices.length <= 6) {
      const wCc = 1.0 / Math.max(1, net.compIndices.length - 1);
      for (let a = 0; a < net.compIndices.length; a++) {
        for (let b = a + 1; b < net.compIndices.length; b++) {
          const ca = net.compIndices[a];
          const cb = net.compIndices[b];
          setMax(3, ca, cb, wCc);
          setMax(3, cb, ca, wCc);
        }
      }
    }
  }

  return { nComps: nC, nNets: nN, nTotal: nTot, nodeFeatDim, nodeFeats, pinSideFeats, adj, comps, nets };
}

interface WeavePatternInfo {
  role: WeaveRole;
  anchorIdx?: number;
  anchorRef?: string;
  anchorPinNumber?: string;
  anchorPinSide?: AttachSide;
  pairIdx?: number;
  signalNet?: string;
  powerNet?: string;
}

function pinSideAfterRotation(
  lx: number,
  ly: number,
  localRot: number | undefined,
  rot: 0 | 90 | 180 | 270,
): AttachSide {
  if (localRot !== undefined) {
    const r = normalizeRotation90(localRot + rot);
    if (r === 180) return 'L';
    if (r === 0) return 'R';
    if (r === 90) return 'T';
    return 'B';
  }
  const pt = transformLocalPoint(lx, ly, 0, 0, rot, false);
  if (Math.abs(pt.x) >= Math.abs(pt.y)) return pt.x < 0 ? 'L' : 'R';
  return pt.y >= 0 ? 'T' : 'B';
}

function getLocalPinCoords2Pin(c: InternalDraftComp): [{ x: number; y: number }, { x: number; y: number }] | null {
  if (c.pins.length !== 2) return null;
  const [p0, p1] = c.pins;
  if (
    typeof p0.lx === 'number' &&
    typeof p0.ly === 'number' &&
    typeof p1.lx === 'number' &&
    typeof p1.ly === 'number' &&
    (Math.abs(p1.lx - p0.lx) > 0.1 || Math.abs(p1.ly - p0.ly) > 0.1)
  ) {
    return [
      { x: p0.lx, y: p0.ly },
      { x: p1.lx, y: p1.ly },
    ];
  }
  const defHoriz =
    c.defaultOrientation === 'horizontal' ||
    (c.defaultOrientation === undefined &&
      (p0.libSide === 'L' || p0.libSide === 'R' || c.libBodyWMm >= c.libBodyHMm));
  if (defHoriz) {
    return p0.libSide === 'R'
      ? [{ x: 20, y: 0 }, { x: -20, y: 0 }]
      : [{ x: -20, y: 0 }, { x: 20, y: 0 }];
  }
  return p0.libSide === 'B'
    ? [{ x: 0, y: -20 }, { x: 0, y: 20 }]
    : [{ x: 0, y: 20 }, { x: 0, y: -20 }];
}

/**
 * Extract local Weave schematic patterns (shunt decoupling, pull-up/pull-down,
 * voltage dividers, feedback bridges, LED/resistor series rail chains, and series passives)
 * directly ported & enhanced from `tools/pcb-sch-lab/src/sch_compiler.py`.
 */
function extractWeavePatterns(
  comps: readonly InternalDraftComp[],
  nets: readonly InternalDraftNet[],
): Map<number, WeavePatternInfo> {
  const patterns = new Map<number, WeavePatternInfo>();
  const nC = comps.length;
  const netByName = new Map(nets.map((n) => [n.name, n]));

  const compSigNets: InternalDraftNet[][] = Array.from({ length: nC }, () => []);
  const compPwrNets: InternalDraftNet[][] = Array.from({ length: nC }, () => []);
  const compHasPwr = new Array<boolean>(nC).fill(false);
  const compHasGnd = new Array<boolean>(nC).fill(false);

  for (const net of nets) {
    for (const ci of net.compIndices) {
      if (ci < 0 || ci >= nC) continue;
      if (net.isGnd || net.isNegRail) {
        compHasGnd[ci] = true;
      } else if (net.isPower) {
        compHasPwr[ci] = true;
        compPwrNets[ci].push(net);
      } else {
        compSigNets[ci].push(net);
      }
    }
  }

  // Functional 2-terminal multi-pin leaves (e.g. 4-pin tactile switches SW1/SW2 with 1 signal net + GND/PWR):
  // never promote these to top-level IC anchors — keep them attached right on their signal pin branch!
  // Never misclassify 3-terminal transistors/MOSFETs (`Q`) or any active device touching >= 3 distinct nets!
  const isTwoTerminalLeafMultiPin = (ci: number): boolean => {
    const c = comps[ci];
    if (!c || c.pins.length < 3 || c.pins.length > 6) return false;
    if (c.category === 'IC' || c.category === 'CONN' || c.category === 'XTAL' || c.category === 'Q') return false;
    const distinctNetCount =
      compSigNets[ci].length + compPwrNets[ci].length + (compHasGnd[ci] ? 1 : 0);
    if (distinctNetCount > 2) return false;
    return compSigNets[ci].length === 1 && (compHasPwr[ci] || compHasGnd[ci]);
  };

  const multiPinIndices = comps
    .filter((c) => c.pins.length >= 3 && !isTwoTerminalLeafMultiPin(c.idx))
    .map((c) => c.idx);
  const multiPinSet = new Set(multiPinIndices);

  const findAnchorPinOnNet = (
    anchorIdx: number,
    netName: string,
  ): { pinNumber?: string; pinSide?: AttachSide } => {
    const anc = comps[anchorIdx];
    if (!anc) return {};
    const hit = anc.pins.find((p) => p.netName === netName);
    return hit ? { pinNumber: hit.number, pinSide: hit.libSide } : {};
  };

  // 1. Local & remote feedback bridges (2-pin R/C between two signal nets of an IC)
  for (const c of comps) {
    const ci = c.idx;
    if (c.pins.length !== 2 || (c.category !== 'R' && c.category !== 'C')) continue;
    if (compHasPwr[ci] || compHasGnd[ci] || compSigNets[ci].length !== 2) continue;
    const [n0, n1] = compSigNets[ci];
    const ics0 = n0.compIndices.filter((x) => multiPinSet.has(x));
    const ics1 = n1.compIndices.filter((x) => multiPinSet.has(x));
    const common = ics0.filter((x) => ics1.includes(x)).sort((a, b) => comps[b].pins.length - comps[a].pins.length);
    if (common.length > 0) {
      const anc = common[0];
      const ap = findAnchorPinOnNet(anc, n0.name);
      patterns.set(ci, {
        role: 'local_fb',
        anchorIdx: anc,
        anchorRef: comps[anc].ref,
        anchorPinNumber: ap.pinNumber,
        anchorPinSide: ap.pinSide ?? 'T',
        signalNet: n0.name,
      });
    }
  }

  // 2. Voltage dividers: (R_hi, R_lo) sharing midpoint connected to an IC pin
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length < 2 || net.compIndices.length > 4) continue;
    const rHi: number[] = [];
    const rLo: number[] = [];
    const ics: number[] = [];
    for (const ci of net.compIndices) {
      if (patterns.has(ci)) continue;
      const c = comps[ci];
      if (c.pins.length >= 3) {
        ics.push(ci);
      } else if (c.pins.length === 2 && c.category === 'R') {
        if (compHasGnd[ci] && !compHasPwr[ci]) rLo.push(ci);
        else if (compHasPwr[ci] && !compHasGnd[ci]) rHi.push(ci);
        else if (compSigNets[ci].length === 2) rHi.push(ci);
      }
    }
    if (rHi.length === 1 && rLo.length === 1 && ics.length === 1 && rHi[0] !== rLo[0]) {
      const anc = ics[0];
      const ap = findAnchorPinOnNet(anc, net.name);
      patterns.set(rHi[0], {
        role: 'divider_hi',
        anchorIdx: anc,
        anchorRef: comps[anc].ref,
        anchorPinNumber: ap.pinNumber,
        anchorPinSide: ap.pinSide ?? 'R',
        pairIdx: rLo[0],
        signalNet: net.name,
      });
      patterns.set(rLo[0], {
        role: 'divider_lo',
        anchorIdx: anc,
        anchorRef: comps[anc].ref,
        anchorPinNumber: ap.pinNumber,
        anchorPinSide: ap.pinSide ?? 'R',
        pairIdx: rHi[0],
        signalNet: net.name,
      });
    }
  }

  // 3. Series-to-rail 2-part branch (e.g. VDD -> R3 -> LED_A -> D2 -> GND power indicator)
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length !== 2) continue;
    const [a, b] = net.compIndices;
    if (patterns.has(a) || patterns.has(b)) continue;
    if (comps[a].pins.length !== 2 || comps[b].pins.length !== 2) continue;
    const aIsTop = compHasPwr[a] && !compHasGnd[a] && compSigNets[a].length === 1;
    const bIsBot = compHasGnd[b] && !compHasPwr[b] && compSigNets[b].length === 1;
    const bIsTop = compHasPwr[b] && !compHasGnd[b] && compSigNets[b].length === 1;
    const aIsBot = compHasGnd[a] && !compHasPwr[a] && compSigNets[a].length === 1;
    if (aIsTop && bIsBot) {
      patterns.set(a, { role: 'series_rail_top', pairIdx: b, signalNet: net.name, powerNet: compPwrNets[a][0]?.name });
      patterns.set(b, { role: 'series_rail_bottom', pairIdx: a, signalNet: net.name });
    } else if (bIsTop && aIsBot) {
      patterns.set(b, { role: 'series_rail_top', pairIdx: a, signalNet: net.name, powerNet: compPwrNets[b][0]?.name });
      patterns.set(a, { role: 'series_rail_bottom', pairIdx: b, signalNet: net.name });
    }
  }

  // 4. Shunt decoupling caps/TVS (across power & GND), pull-ups, pull-downs, and series passives
  for (const c of comps) {
    const ci = c.idx;
    if (patterns.has(ci) || c.pins.length !== 2) continue;

    if (compHasPwr[ci] && compHasGnd[ci]) {
      // Match to the multi-pin IC sharing the exact same power rail (prefer IC over CONN, then higher pin count)
      const myPwrNames = new Set(compPwrNets[ci].map((n) => n.name));
      let bestAnchor = -1;
      let bestScore = -1;
      let matchedPwrNet = compPwrNets[ci][0]?.name;

      for (const ancIdx of multiPinIndices) {
        const anc = comps[ancIdx];
        const shared = compPwrNets[ancIdx].find((n) => myPwrNames.has(n.name));
        if (!shared) continue;
        // Prefer real ICs (LDO/MCU) over connectors, and prefer power_in/power_out pin match
        const isIc = anc.category === 'IC' ? 1000 : anc.category === 'CONN' ? 200 : 500;
        const score = isIc + Math.min(200, anc.pins.length * 4);
        if (score > bestScore) {
          bestScore = score;
          bestAnchor = ancIdx;
          matchedPwrNet = shared.name;
        }
      }
      if (bestAnchor >= 0 && matchedPwrNet) {
        const ap = findAnchorPinOnNet(bestAnchor, matchedPwrNet);
        patterns.set(ci, {
          role: 'shunt_decouple',
          anchorIdx: bestAnchor,
          anchorRef: comps[bestAnchor].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          powerNet: matchedPwrNet,
        });
      }
      continue;
    }

    if ((compHasPwr[ci] || compHasGnd[ci]) && compSigNets[ci].length === 1) {
      const snet = compSigNets[ci][0];
      const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
      if (ancCands.length > 0) {
        ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
        const anc = ancCands[0];
        const ap = findAnchorPinOnNet(anc, snet.name);
        patterns.set(ci, {
          role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: snet.name,
          powerNet: compPwrNets[ci][0]?.name,
        });
      }
      continue;
    }

    if (!compHasPwr[ci] && !compHasGnd[ci] && compSigNets[ci].length >= 1) {
      // Series passive (R/L/FB/D/C) connected to a multi-pin anchor on one side
      let bestAnc = -1;
      let bestSig = '';
      for (const snet of compSigNets[ci]) {
        const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
        if (ancCands.length > 0) {
          ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
          bestAnc = ancCands[0];
          bestSig = snet.name;
          break;
        }
      }
      if (bestAnc >= 0) {
        const ap = findAnchorPinOnNet(bestAnc, bestSig);
        patterns.set(ci, {
          role: 'series_passive',
          anchorIdx: bestAnc,
          anchorRef: comps[bestAnc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: bestSig,
        });
      }
    }
  }

  // 4b. Direct 1-hop leaf switches/shunts (e.g. 4-pin tactile switch directly on MCU GPIO + GND)
  //     and 2-hop series branch leaves (e.g. SW1 -> R6 -> U3.5, SW2 -> R8 -> U3.9, C11 -> R10/Y1 -> U1.10)
  for (const c of comps) {
    const ci = c.idx;
    if (patterns.has(ci)) continue;
    const isLeafMulti = isTwoTerminalLeafMultiPin(ci);
    if (!isLeafMulti && c.pins.length !== 2) continue;
    if (!(compHasPwr[ci] || compHasGnd[ci]) || compSigNets[ci].length !== 1) continue;

    const snet = compSigNets[ci][0];
    // 1-hop direct to primary multi-pin anchor (for leaf switches skipped by the 2-pin loop)
    if (isLeafMulti) {
      const ancCands = snet.compIndices.filter((x) => multiPinSet.has(x));
      if (ancCands.length > 0) {
        ancCands.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
        const anc = ancCands[0];
        const ap = findAnchorPinOnNet(anc, snet.name);
        patterns.set(ci, {
          role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
          anchorIdx: anc,
          anchorRef: comps[anc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide,
          signalNet: snet.name,
          powerNet: compPwrNets[ci][0]?.name,
        });
        continue;
      }
    }

    // 2-hop: leaf attached through a series_passive or XTAL to a primary anchor
    const seriesPeers = snet.compIndices.filter((x) => {
      if (x === ci) return false;
      const xp = patterns.get(x);
      return Boolean(xp && xp.anchorIdx !== undefined && (xp.role === 'series_passive' || comps[x]?.category === 'XTAL'));
    });
    if (seriesPeers.length > 0) {
      // Prefer explicit series_passive resistor over crystal when both share the intermediate node
      seriesPeers.sort((a, b) => {
        const aIsRes = comps[a]?.category === 'R' ? 0 : 1;
        const bIsRes = comps[b]?.category === 'R' ? 0 : 1;
        return aIsRes - bIsRes || a - b;
      });
      const midIdx = seriesPeers[0];
      const midPat = patterns.get(midIdx)!;
      patterns.set(ci, {
        role: compHasPwr[ci] ? 'shunt_pullup' : 'shunt_pulldown',
        anchorIdx: midPat.anchorIdx,
        anchorRef: midPat.anchorRef,
        anchorPinNumber: midPat.anchorPinNumber,
        anchorPinSide: midPat.anchorPinSide,
        pairIdx: midIdx,
        signalNet: midPat.signalNet ?? snet.name,
        powerNet: compPwrNets[ci][0]?.name,
      });
    }
  }

  // Also tag multi-pin parts: crystals ('XTAL') attached to an IC become satellites of that IC;
  // other multi-pin parts are anchors / downstream ICs.
  for (const ancIdx of multiPinIndices) {
    if (patterns.has(ancIdx)) continue;
    const c = comps[ancIdx];
    if (c.category === 'XTAL') {
      // Attach crystal to the largest IC sharing its signal nets
      let bestIc = -1;
      let bestSig = '';
      for (const snet of compSigNets[ancIdx]) {
        const ics = snet.compIndices.filter((x) => x !== ancIdx && multiPinSet.has(x) && comps[x].category !== 'XTAL');
        if (ics.length > 0) {
          ics.sort((a, b) => comps[b].pins.length - comps[a].pins.length || a - b);
          bestIc = ics[0];
          bestSig = snet.name;
          break;
        }
      }
      if (bestIc >= 0) {
        const ap = findAnchorPinOnNet(bestIc, bestSig);
        patterns.set(ancIdx, {
          role: 'downstream_ic',
          anchorIdx: bestIc,
          anchorRef: comps[bestIc].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'L',
          signalNet: bestSig,
        });
        continue;
      }
    }
    patterns.set(ancIdx, {
      role: c.category === 'TVS' ? 'downstream_ic' : 'anchor',
    });
  }

  // If a load capacitor (shunt_pulldown) shares its signal net with a multi-pin crystal (XTAL), attach it directly to the crystal!
  for (const [ci, pinfo] of patterns.entries()) {
    if (pinfo.role !== 'shunt_pulldown' || !pinfo.signalNet || pinfo.pairIdx !== undefined) continue;
    const snet = netByName.get(pinfo.signalNet);
    if (!snet) continue;
    const xtalIdx = snet.compIndices.find((x) => x !== ci && comps[x]?.category === 'XTAL');
    if (xtalIdx !== undefined) {
      if (comps[xtalIdx].pins.length >= 3) {
        const ap = findAnchorPinOnNet(xtalIdx, pinfo.signalNet);
        patterns.set(ci, {
          ...pinfo,
          anchorIdx: xtalIdx,
          anchorRef: comps[xtalIdx].ref,
          anchorPinNumber: ap.pinNumber,
          anchorPinSide: ap.pinSide ?? 'B',
        });
      } else {
        // 2-pin XTAL stays inside its IC's pin branch; pair load cap ONLY when it is on the far side of XTAL
        // (i.e. NOT already directly on the IC's signal net like C10 on XTAL_IN!)
        const xPat = patterns.get(xtalIdx);
        if (xPat?.anchorIdx !== undefined && pinfo.signalNet !== xPat.signalNet) {
          patterns.set(ci, {
            ...pinfo,
            anchorIdx: xPat.anchorIdx,
            anchorRef: xPat.anchorRef,
            anchorPinNumber: xPat.anchorPinNumber,
            anchorPinSide: xPat.anchorPinSide,
            pairIdx: xtalIdx,
            signalNet: xPat.signalNet ?? pinfo.signalNet,
          });
        }
      }
    }
  }

  // Silence unused lookup warning
  void netByName;
  return patterns;
}

/**
 * Symbol-invariant EasyEDA pose solver (G5 invariant in +X right / +Y up coordinates).
 * Uses real EasyEDA local pin coordinates and net power/GND roles to guarantee:
 *  - Vertical parts: Power pin strictly TOP (+Y), GND pin strictly BOTTOM (-Y)
 *  - Horizontal parts: Upstream pin LEFT (-X), downstream pin RIGHT (+X)
 */
function chooseSymbolInvariantPose(
  c: InternalDraftComp,
  axisIntent: PinAxisIntent,
  polFlip: boolean,
  pattern: WeavePatternInfo | undefined,
  netByName: ReadonlyMap<string, InternalDraftNet>,
  flowXByComp: readonly number[],
  bridgePreferVertical?: boolean,
): { rotation: 0 | 90 | 180 | 270; poseNote: string; polarityVerified: boolean } {
  if (c.pins.length !== 2) {
    // Orient functional 2-terminal leaf switches (e.g. 4-pin tactile buttons) so signal pins face their anchor/series resistor
    if (
      pattern &&
      (pattern.role === 'shunt_pulldown' || pattern.role === 'shunt_pullup') &&
      (pattern.anchorPinSide === 'L' || pattern.anchorPinSide === 'R')
    ) {
      const sigSides = new Set<AttachSide>();
      for (const sp of c.pins) {
        if (!sp.netName) continue;
        const n = netByName.get(sp.netName);
        if (n && !n.isPower && !n.isGnd && !n.isNegRail) sigSides.add(sp.libSide);
      }
      // On LEFT side of IC, signal pin should face RIGHT ('R') toward R_series/IC; if lib puts signal on 'L', flip 180°!
      if (pattern.anchorPinSide === 'L' && sigSides.has('L') && !sigSides.has('R')) {
        return { rotation: 180, poseNote: '按键水平翻转 180°（信号脚朝右对准支路，地脚朝左外引）', polarityVerified: true };
      }
      if (pattern.anchorPinSide === 'R' && sigSides.has('R') && !sigSides.has('L')) {
        return { rotation: 180, poseNote: '按键水平翻转 180°（信号脚朝左对准支路，地脚朝右外引）', polarityVerified: true };
      }
    }
    return { rotation: 0, poseNote: '多引脚器件保持默认正立 0°', polarityVerified: true };
  }

  const role = pattern?.role;
  let wantVertical: boolean;
  if (
    role === 'shunt_decouple' ||
    role === 'shunt_pullup' ||
    role === 'shunt_pulldown' ||
    role === 'divider_hi' ||
    role === 'divider_lo' ||
    role === 'series_rail_top' ||
    role === 'series_rail_bottom'
  ) {
    wantVertical = true;
  } else if (role === 'local_fb' || role === 'remote_fb' || role === 'series_passive') {
    wantVertical = Boolean(bridgePreferVertical);
  } else if (axisIntent === 'bridge_between_pins') {
    wantVertical = Boolean(bridgePreferVertical);
  } else {
    wantVertical =
      axisIntent === 'vertical_to_power_up' ||
      axisIntent === 'vertical_to_gnd_down' ||
      axisIntent === 'vertical_signal_flow';
  }

  const [p0, p1] = c.pins;
  const n0 = p0.netName ? netByName.get(p0.netName) : undefined;
  const n1 = p1.netName ? netByName.get(p1.netName) : undefined;
  const prioOf = (n: InternalDraftNet | undefined): number => {
    if (!n) return 0;
    if (n.isPower && !n.isNegRail) return 2;
    if (n.isGnd || n.isNegRail) return -2;
    return 0;
  };
  const pr0 = prioOf(n0);
  const pr1 = prioOf(n1);

  let pin0First: boolean;
  let polarityVerified = false;
  if (pr0 !== pr1) {
    pin0First = pr0 > pr1;
    polarityVerified = true;
  } else if (!wantVertical && n0 && n1) {
    // Horizontal signal component: lower mean neighbor flow_rank_x goes LEFT
    const meanFlow = (n: InternalDraftNet): number => {
      const peers = n.compIndices.filter((x) => x !== c.idx);
      if (peers.length === 0) return 0.5;
      return peers.reduce((s, x) => s + (flowXByComp[x] ?? 0.5), 0) / peers.length;
    };
    const f0 = meanFlow(n0);
    const f1 = meanFlow(n1);
    pin0First = Math.abs(f0 - f1) > 0.03 ? f0 < f1 : !polFlip;
    polarityVerified = Math.abs(f0 - f1) > 0.03;
  } else {
    pin0First = !polFlip;
  }

  const coords = getLocalPinCoords2Pin(c);
  if (!coords) {
    const defHoriz =
      c.defaultOrientation === 'horizontal' ||
      (c.defaultOrientation === undefined && c.libBodyWMm >= c.libBodyHMm);
    const baseRot: 0 | 90 = wantVertical === defHoriz ? 90 : 0;
    const rot = normalizeRotation90(baseRot + (pin0First ? 0 : 180));
    return {
      rotation: rot,
      poseNote: wantVertical ? `竖放 ${rot}°` : `横放 ${rot}°`,
      polarityVerified,
    };
  }

  const [lp0, lp1] = coords;
  let bestRot: 0 | 90 | 180 | 270 = 0;
  let bestScore = -1e9;
  const candidates: Array<0 | 90 | 180 | 270> = [0, 90, 180, 270];

  for (const rot of candidates) {
    const w0 = transformLocalPoint(lp0.x, lp0.y, 0, 0, rot, false);
    const w1 = transformLocalPoint(lp1.x, lp1.y, 0, 0, rot, false);
    const isVert = Math.abs(w1.y - w0.y) > Math.abs(w1.x - w0.x);
    if (isVert !== wantVertical) continue;

    // EasyEDA +Y UP: top pin has LARGER y; +X RIGHT: left pin has SMALLER x
    const okDir = wantVertical
      ? pin0First
        ? w0.y > w1.y
        : w1.y > w0.y
      : pin0First
        ? w0.x < w1.x
        : w1.x < w0.x;

    // Prefer clean text orientation (0° / 90° slightly preferred over 180° / 270° only on ties)
    const rotTie = rot === 0 ? 0.04 : rot === 90 ? 0.03 : rot === 270 ? 0.02 : 0.01;
    const score = (okDir ? 10 : 0) + rotTie;
    if (score > bestScore) {
      bestScore = score;
      bestRot = rot;
    }
  }

  const f0 = transformLocalPoint(lp0.x, lp0.y, 0, 0, bestRot, false);
  const f1 = transformLocalPoint(lp1.x, lp1.y, 0, 0, bestRot, false);
  const nativeVert = Math.abs(lp1.y - lp0.y) > Math.abs(lp1.x - lp0.x);
  const nativeTag = nativeVert ? `（该库符号原生竖放，rotation=${bestRot}°）` : '';
  const p0Tag = `${p0.number}脚${p0.netName ? `(${p0.netName})` : ''}`;
  const p1Tag = `${p1.number}脚${p1.netName ? `(${p1.netName})` : ''}`;
  const poseNote = wantVertical
    ? f0.y >= f1.y
      ? `竖放: ${p0Tag}朝上, ${p1Tag}朝下${nativeTag}`
      : `竖放: ${p1Tag}朝上, ${p0Tag}朝下${nativeTag}`
    : f0.x <= f1.x
      ? `横放: ${p0Tag}朝左, ${p1Tag}朝右${nativeTag}`
      : `横放: ${p1Tag}朝左, ${p0Tag}朝右${nativeTag}`;

  return { rotation: bestRot, poseNote, polarityVerified };
}

/**
 * Optional manual placement polarity check — rigid power/GND orientation enforcement is disabled so
 * agents and engineers can orient symbols freely according to schematic clarity.
 */
export function checkManualPlacementPolarity(
  _ref: string,
  _geom: SymbolGeometry | undefined,
  _rotation: number,
  _mirror: boolean,
  _nets?: readonly DraftNetInput[],
): string | null {
  return null;
}

/** Acyclic block clustering (`sch_compiler.py::_acyclic_block_merge`) + Weave anchor absorption. */
function clusterDraftBlocks(
  comps: readonly InternalDraftComp[],
  nTot: number,
  nets: readonly InternalDraftNet[],
  blockPairLogits: Float32Array,
  patterns: ReadonlyMap<number, WeavePatternInfo>,
  threshold = 0.52,
  maxBlockSize = 24,
  portPolicyNetNames?: ReadonlySet<string>,
): number[] {
  const nC = comps.length;
  if (nC <= 1) return nC === 1 ? [0] : [];
  const parent = Array.from({ length: nC }, (_, i) => i);
  const sizes = new Array<number>(nC).fill(1);
  const find = (u: number): number => {
    let x = u;
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const isPrimaryAnchor = (ci: number): boolean => {
    const p = patterns.get(ci);
    if (p?.role === 'anchor') return true;
    const c = comps[ci];
    return Boolean(c && c.pins.length >= 3 && c.category !== 'XTAL' && !p?.anchorIdx);
  };
  const union = (u: number, v: number, allowLarge = false) => {
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return;
    if (!allowLarge && sizes[ru] + sizes[rv] > maxBlockSize) return;
    parent[rv] = ru;
    sizes[ru] += sizes[rv];
  };

  // 1. High-affinity signal-connected component pairs from Draft's block_pair_logits.
  //    Never fuse two independent primary IC/CONN anchors solely across a NetPort-policy net
  //    (e.g. U1 CD4060 <-> U2 74HC74 via CLK_2HZ port, U2 <-> U3 via SYS_RST_N port):
  //    keeping port-coupled functional modules in distinct logical blocks prevents mega-block crowding!
  const pairs: Array<{ p: number; u: number; v: number }> = [];
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length > 10) continue;
    const isPortNet = Boolean(portPolicyNetNames?.has(net.name));
    for (let a = 0; a < net.compIndices.length; a++) {
      for (let b = a + 1; b < net.compIndices.length; b++) {
        const u = net.compIndices[a];
        const v = net.compIndices[b];
        if (isPortNet && isPrimaryAnchor(u) && isPrimaryAnchor(v)) continue;
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        pairs.push({ p: sigmoid(logit), u, v });
      }
    }
  }
  if (pairs.length === 0 && nC <= 24) {
    for (let u = 0; u < nC; u++) {
      for (let v = u + 1; v < nC; v++) {
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        const p = sigmoid(logit);
        if (p >= threshold) pairs.push({ p, u, v });
      }
    }
  }
  pairs.sort((a, b) => b.p - a.p || a.u - b.u || a.v - b.v);

  for (const { p, u, v } of pairs) {
    if (p < threshold) break;
    union(u, v, false);
  }

  // 2. Absorb Weave satellites into their anchor's block (so decoupling caps / pull-ups / dividers never fragment!)
  for (const [ci, pinfo] of patterns.entries()) {
    if (pinfo.anchorIdx !== undefined && pinfo.anchorIdx >= 0 && pinfo.anchorIdx < nC) {
      union(pinfo.anchorIdx, ci, true);
    }
    if (pinfo.pairIdx !== undefined && pinfo.pairIdx >= 0 && pinfo.pairIdx < nC) {
      union(ci, pinfo.pairIdx, true);
    }
  }

  // 3. Absorb 1-component power-only passive/inline orphans (e.g. fuses, ferrite beads, OR-ing diodes,
  //    power switches, rail filter caps whose non-GND connections are all power rails) into their
  //    highest-affinity neighbor block via Draft's own block_pair_logits (pure neural affinity).
  const powerNeighbors = Array.from({ length: nC }, () => new Set<number>());
  for (const net of nets) {
    if (!net.isPower || net.isGnd || net.isNegRail || net.compIndices.length > 12) continue;
    for (let a = 0; a < net.compIndices.length; a++) {
      for (let b = a + 1; b < net.compIndices.length; b++) {
        const u = net.compIndices[a];
        const v = net.compIndices[b];
        powerNeighbors[u].add(v);
        powerNeighbors[v].add(u);
      }
    }
  }
  for (let pass = 0; pass < 2; pass++) {
    const candidates: Array<{ score: number; p: number; u: number; v: number }> = [];
    for (let u = 0; u < nC; u++) {
      if (sizes[find(u)] !== 1) continue;
      // Never swallow an independent multi-pin IC or connector anchor; only absorb 2-pin passives / 2-3 pin inline switches/diodes
      const cu = comps[u];
      if (cu.category === 'IC' || cu.category === 'CONN' || cu.pins.length > 3) continue;
      let bestV = -1;
      let bestScore = -1;
      let bestP = -1;
      for (const v of powerNeighbors[u]) {
        const ru = find(u);
        const rv = find(v);
        if (ru === rv) continue;
        if (sizes[ru] + sizes[rv] > maxBlockSize) continue;
        const logit = 0.5 * (blockPairLogits[u * nTot + v] + blockPairLogits[v * nTot + u]);
        const p = sigmoid(logit);
        // Gently prefer absorbing into an established multi-part block over pairing two singletons
        const score = p + (sizes[rv] >= 2 ? 0.12 : 0);
        if (score > bestScore || (score === bestScore && v < bestV)) {
          bestScore = score;
          bestP = p;
          bestV = v;
        }
      }
      if (bestV >= 0) {
        candidates.push({ score: bestScore, p: bestP, u, v: bestV });
      }
    }
    if (candidates.length === 0) break;
    candidates.sort((a, b) => b.score - a.score || b.p - a.p || a.u - b.u || a.v - b.v);
    let mergedAny = false;
    for (const { u, v } of candidates) {
      if (sizes[find(u)] !== 1) continue;
      const before = sizes[find(v)];
      union(v, u, false);
      if (sizes[find(v)] > before) mergedAny = true;
    }
    if (!mergedAny) break;
  }

  const remap = new Map<number, number>();
  return Array.from({ length: nC }, (_, i) => {
    const r = find(i);
    if (!remap.has(r)) remap.set(r, remap.size);
    return remap.get(r)!;
  });
}

const ENTRY_POWER_RAIL_RE =
  /(?:^|[_-])(?:VBUS|VIN|DC[_-]?IN|USB|PWR[_-]?IN|AC[_-]?IN|5V[_-]?IN|12V[_-]?IN|24V[_-]?IN)(?:$|[_-]|\d)/i;
const ENTRY_CONN_NAME_RE = /(?:USB|TYPE[_-]?C|DC[_-]?JACK|BARREL|POWER[_-]?IN)/i;

/**
 * Order logical blocks left -> right respecting:
 *   1) Inter-block directed power/signal flow (e.g., USB-C power_out -> LDO power_in/power_out -> LED/MCU)
 *   2) Entry connector priority (`CONN` with low anchor `flow_rank_x`)
 *   3) Anchor minimum `flow_rank_x` (never distorted by high `flow_rank_x` of downstream satellites!)
 */
function orderLogicalBlocks(
  blockGroups: ReadonlyMap<number, DraftComponentPrior[]>,
  compsByRef: ReadonlyMap<string, InternalDraftComp>,
  nets: readonly InternalDraftNet[],
): DraftBlockSummary[] {
  const blockIds = Array.from(blockGroups.keys());
  const blockOfComp = new Map<number, number>();
  for (const [bid, items] of blockGroups.entries()) {
    for (const it of items) {
      const c = compsByRef.get(it.ref);
      if (c) blockOfComp.set(c.idx, bid);
    }
  }

  // Compute anchor-centric flow key per block
  const anchorFlow = new Map<number, number>();
  const isEntryConnBlock = new Map<number, boolean>();
  const entryPowerCompIndices = new Set<number>();
  for (const net of nets) {
    if (net.isPower && !net.isGnd && !net.isNegRail && ENTRY_POWER_RAIL_RE.test(net.name)) {
      for (const ci of net.compIndices) entryPowerCompIndices.add(ci);
    }
  }
  for (const [bid, items] of blockGroups.entries()) {
    const multiPin = items.filter(
      (it) => (compsByRef.get(it.ref)?.pins.length ?? 0) >= 3 && it.category !== 'XTAL',
    );
    const basis = multiPin.length > 0 ? multiPin : items;
    const minAnchorFx = Math.min(...basis.map((x) => x.flow_rank_x));
    anchorFlow.set(bid, minAnchorFx);
    const hasEntryConn = multiPin.some((it) => {
      if (it.category !== 'CONN') return false;
      if (it.flow_rank_x <= 0.35) return true;
      const comp = compsByRef.get(it.ref);
      if (!comp) return false;
      if (entryPowerCompIndices.has(comp.idx)) return true;
      return ENTRY_CONN_NAME_RE.test(`${comp.libId} ${comp.value}`);
    });
    isEntryConnBlock.set(bid, hasEntryConn);
  }

  // Infer directed inter-block edges from power_out -> power_in / output -> input
  const outEdges = new Map<number, Set<number>>(blockIds.map((b) => [b, new Set()]));
  const inDeg = new Map<number, number>(blockIds.map((b) => [b, 0]));
  for (const net of nets) {
    if (net.isGnd || net.isNegRail) continue;
    const producers = new Set<number>();
    const consumers = new Set<number>();
    for (const { ci, pinNum } of net.pinRefs) {
      const bid = blockOfComp.get(ci);
      if (bid === undefined) continue;
      const comp = Array.from(compsByRef.values()).find((x) => x.idx === ci);
      const sp = comp?.pins.find((p) => p.number === pinNum);
      if (!sp) continue;
      if (net.isPower) {
        if (sp.elecType === 'power_out' || (comp?.category === 'CONN' && isEntryConnBlock.get(bid))) {
          producers.add(bid);
        } else {
          consumers.add(bid);
        }
      } else {
        if (sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') {
          producers.add(bid);
        } else if (sp.elecType === 'input' || sp.elecType === 'tri_state') {
          consumers.add(bid);
        }
      }
    }
    for (const u of producers) {
      for (const v of consumers) {
        if (u === v) continue;
        // Avoid creating trivial 2-cycles
        if (outEdges.get(v)?.has(u)) continue;
        if (!outEdges.get(u)!.has(v)) {
          outEdges.get(u)!.add(v);
          inDeg.set(v, (inDeg.get(v) ?? 0) + 1);
        }
      }
    }
  }

  // Kahn topological sort with priority queue keyed by (entryConn, anchorMinFlowX, meanRailY)
  const rankKey = (bid: number): [number, number, number] => {
    const items = blockGroups.get(bid) ?? [];
    const meanRy = items.length > 0 ? items.reduce((s, x) => s + x.rail_level_y, 0) / items.length : 0;
    return [isEntryConnBlock.get(bid) ? 0 : 1, anchorFlow.get(bid) ?? 0.5, -meanRy];
  };
  const cmpBid = (a: number, b: number) => {
    const ka = rankKey(a);
    const kb = rankKey(b);
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2] || a - b;
  };

  const ready = blockIds.filter((b) => (inDeg.get(b) ?? 0) === 0).sort(cmpBid);
  const orderedIds: number[] = [];
  const visited = new Set<number>();
  while (ready.length > 0) {
    ready.sort(cmpBid);
    const u = ready.shift()!;
    if (visited.has(u)) continue;
    visited.add(u);
    orderedIds.push(u);
    for (const v of outEdges.get(u) ?? []) {
      const nextDeg = (inDeg.get(v) ?? 1) - 1;
      inDeg.set(v, nextDeg);
      if (nextDeg === 0 && !visited.has(v)) ready.push(v);
    }
  }
  for (const b of blockIds.slice().sort(cmpBid)) {
    if (!visited.has(b)) orderedIds.push(b);
  }

  return orderedIds.map((block_id) => {
    const items = blockGroups.get(block_id) ?? [];
    const hasLargeIc = items.some((it) => it.category === 'IC' && (compsByRef.get(it.ref)?.pins.length ?? 0) >= 16);
    // Inside a block: primary multi-pin anchors first (large >=16-pin MCU/DAC IC beats CONN so TF/OLED sockets
    // never steal the block anchor from the main MCU; for small power/interface blocks, CONN still leads left->right).
    const sortedItems = items.slice().sort((a, b) => {
      const pa = compsByRef.get(a.ref)?.pins.length ?? 0;
      const pb = compsByRef.get(b.ref)?.pins.length ?? 0;
      const rankOf = (it: DraftComponentPrior, pCnt: number): number => {
        if (hasLargeIc && it.category === 'IC' && pCnt >= 16) return 0;
        if (it.weave_role === 'anchor' && it.category === 'CONN') return hasLargeIc ? 1 : 0;
        if (it.weave_role === 'anchor' && pCnt >= 3) return hasLargeIc ? 1 : 1;
        if (it.weave_role === 'downstream_ic' && pCnt >= 3) return 2;
        if (it.weave_role === 'series_rail_top') return 3;
        if (it.weave_role === 'series_rail_bottom') return 4;
        return 5;
      };
      const ra = rankOf(a, pa);
      const rb = rankOf(b, pb);
      if (ra !== rb) return ra - rb;
      if (ra <= 2 && pa !== pb) return pb - pa;
      return a.flow_rank_x - b.flow_rank_x || b.rail_level_y - a.rail_level_y || a.ref.localeCompare(b.ref);
    });
    return {
      block_id,
      refs: sortedItems.map((x) => x.ref),
      mean_flow_x: Number((items.reduce((s, x) => s + x.flow_rank_x, 0) / Math.max(1, items.length)).toFixed(4)),
      mean_rail_y: Number((items.reduce((s, x) => s + x.rail_level_y, 0) / Math.max(1, items.length)).toFixed(4)),
    };
  });
}

/**
 * Run `Draft` (`SchLayoutGPS v3`) to produce schematic functional blocks, signal flow order,
 * Weave-aware polarity-verified orientations, net wiring policies, and spacing priors.
 * Returns `null` gracefully on any ORT/model unavailability.
 */
export async function runDraftAdvisor(
  components: readonly DraftComponentInput[],
  nets?: readonly DraftNetInput[],
  opts: { registry?: NeuralModelRegistry } = {},
): Promise<DraftLayoutPrior | null> {
  if (!components.length) return null;
  const reg = opts.registry ?? getNeuralModelRegistry();
  const manifestNodeDim = reg.getManifestEntry('draft')?.inputs?.node_feats?.[1];
  const targetNodeDim = typeof manifestNodeDim === 'number' && manifestNodeDim === SCH_NODE_FEAT_DIM_V3
    ? SCH_NODE_FEAT_DIM_V3
    : SCH_NODE_FEAT_DIM;
  const slotMaxGrids = targetNodeDim >= SCH_NODE_FEAT_DIM ? V4_SLOT_MAX_GRIDS : 8.0;
  const built = buildDraftTensors(components, nets, { nodeFeatDim: targetNodeDim });
  if (built.nComps === 0) return null;

  const res = await reg.inferModel('draft', [
    { name: 'node_feats', shape: [built.nTotal, built.nodeFeatDim], data: built.nodeFeats },
    { name: 'adj', shape: [SCH_NUM_RELATIONS, built.nTotal, built.nTotal], data: built.adj },
    { name: 'pin_side_feats', shape: [built.nTotal, SCH_PIN_SIDE_DIM], data: built.pinSideFeats },
  ]);
  if (!res.ok) return null;

  const blockLogits = res.outputs.block_pair_logits?.data;
  const flowCoords = res.outputs.flow_coords?.data;
  const pinAxisLogits = res.outputs.pin_axis_logits?.data;
  const netPolicyLogits = res.outputs.net_policy_logits?.data;
  const slotPrior = res.outputs.slot_prior?.data;
  if (!blockLogits || !flowCoords || !pinAxisLogits || !netPolicyLogits || !slotPrior) return null;

  const netPriors: DraftNetPrior[] = [];
  const portPolicyNetNames = new Set<string>();
  for (let ni = 0; ni < built.nNets; ni++) {
    const net = built.nets[ni];
    const u = built.nComps + ni;
    const logits = [netPolicyLogits[u * 3 + 0], netPolicyLogits[u * 3 + 1], netPolicyLogits[u * 3 + 2]];
    const probs = softmax(logits);
    let bestK = 0;
    for (let k = 1; k < 3; k++) if (probs[k] > probs[bestK]) bestK = k;
    const policy = NET_POLICY_CLASSES[bestK];
    const labelVsWire = logits[1] - logits[0];
    if (!net.isPower && !net.isGnd && policy === 'net_label' && probs[1] >= 0.60 && labelVsWire > 0.2) {
      portPolicyNetNames.add(net.name);
    }
    netPriors.push({
      net: net.name,
      policy,
      confidence: Number(probs[bestK].toFixed(4)),
      probs: {
        direct_wire: Number(probs[0].toFixed(4)),
        net_label: Number(probs[1].toFixed(4)),
        local_power_flag: Number(probs[2].toFixed(4)),
      },
      label_vs_wire_margin: Number(labelVsWire.toFixed(4)),
    });
  }

  const patterns = extractWeavePatterns(built.comps, built.nets);
  const blockIds = clusterDraftBlocks(
    built.comps,
    built.nTotal,
    built.nets,
    blockLogits,
    patterns,
    0.52,
    24,
    portPolicyNetNames,
  );
  const netByName = new Map(built.nets.map((n) => [n.name, n]));
  const flowXByComp = Array.from({ length: built.nComps }, (_, ci) => flowCoords[ci * 2 + 0]);

  // Precompute same-IC-side bridge hints for 2-pin signal bridges
  const multiPinSet = new Set(
    built.comps
      .filter((c) => {
        const p = patterns.get(c.idx);
        return c.pins.length >= 3 && p?.role !== 'shunt_pulldown' && p?.role !== 'shunt_pullup';
      })
      .map((c) => c.idx),
  );
  const bridgeVertHint = new Map<number, boolean>();
  for (const c of built.comps) {
    if (c.pins.length !== 2) continue;
    const n0 = c.pins[0].netName ? netByName.get(c.pins[0].netName) : undefined;
    const n1 = c.pins[1].netName ? netByName.get(c.pins[1].netName) : undefined;
    if (!n0 || !n1 || n0.netId === n1.netId || n0.isPower || n0.isGnd || n1.isPower || n1.isGnd) continue;
    const sharedIcs = n0.compIndices.filter((x) => multiPinSet.has(x) && n1.compIndices.includes(x));
    for (const icI of sharedIcs) {
      const s0 = new Set(built.comps[icI].pins.filter((p) => p.netName === n0.name).map((p) => p.libSide));
      const s1 = new Set(built.comps[icI].pins.filter((p) => p.netName === n1.name).map((p) => p.libSide));
      if ((s0.has('L') && s1.has('L')) || (s0.has('R') && s1.has('R'))) {
        bridgeVertHint.set(c.idx, true);
        break;
      }
      if ((s0.has('T') && s1.has('T')) || (s0.has('B') && s1.has('B'))) {
        bridgeVertHint.set(c.idx, false);
        break;
      }
    }
  }

  const compPriors: DraftComponentPrior[] = [];
  for (let ci = 0; ci < built.nComps; ci++) {
    const c = built.comps[ci];
    const flowX = flowCoords[ci * 2 + 0];
    const railY = flowCoords[ci * 2 + 1];

    const axisSlice = Array.from(pinAxisLogits.subarray(ci * 8, ci * 8 + 5));
    const axisProbs = softmax(axisSlice);
    let bestAxisIdx = 0;
    for (let k = 1; k < 5; k++) if (axisProbs[k] > axisProbs[bestAxisIdx]) bestAxisIdx = k;
    const polFlip = pinAxisLogits[ci * 8 + 6] > pinAxisLogits[ci * 8 + 5];
    const sugMirror = pinAxisLogits[ci * 8 + 7] > 0;

    const sideSlice = Array.from(slotPrior.subarray(ci * 8, ci * 8 + 4));
    let bestSideIdx = 0;
    for (let k = 1; k < 4; k++) if (sideSlice[k] > sideSlice[bestSideIdx]) bestSideIdx = k;
    const dxMm = Math.max(-4, Math.min(4, slotPrior[ci * 8 + 4])) * 25.4;
    const dyMm = Math.max(-4, Math.min(4, slotPrior[ci * 8 + 5])) * 25.4;
    const spXMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 6], slotMaxGrids);
    const spYMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 7], slotMaxGrids);

    const axisIntent = PIN_AXIS_CLASSES[bestAxisIdx];
    const pinfo = patterns.get(ci);
    const pose = chooseSymbolInvariantPose(
      c,
      axisIntent,
      polFlip,
      pinfo,
      netByName,
      flowXByComp,
      bridgeVertHint.get(ci),
    );

    compPriors.push({
      ref: c.ref,
      category: c.category,
      block_id: blockIds[ci],
      flow_rank_x: Number(flowX.toFixed(4)),
      rail_level_y: Number(railY.toFixed(4)),
      pin_axis_intent: axisIntent,
      pin_axis_confidence: Number(axisProbs[bestAxisIdx].toFixed(4)),
      polarity_flip: polFlip,
      suggest_mirror_x: sugMirror,
      suggested_rotation_deg: pose.rotation,
      attach_side: pinfo?.anchorPinSide ?? ATTACH_SIDES[bestSideIdx],
      slot_offset_eda: {
        dx: Math.round((dxMm / EDA_UNIT_TO_MM) / 10) * 10,
        dy: Math.round((-dyMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
      slot_spacing_eda: {
        x: Math.round((spXMm / EDA_UNIT_TO_MM) / 10) * 10,
        y: Math.round((spYMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
      ...(pinfo?.role ? { weave_role: pinfo.role } : {}),
      ...(pinfo?.anchorRef ? { anchor_ref: pinfo.anchorRef } : {}),
      pose_note: pose.poseNote,
    });
  }

  const blockGroups = new Map<number, DraftComponentPrior[]>();
  for (const cp of compPriors) {
    const arr = blockGroups.get(cp.block_id) ?? [];
    arr.push(cp);
    blockGroups.set(cp.block_id, arr);
  }
  const compsByRef = new Map(built.comps.map((c) => [c.ref, c]));
  const blocks = orderLogicalBlocks(blockGroups, compsByRef, built.nets);

  const flowOrder = compPriors
    .slice()
    .sort((a, b) => a.flow_rank_x - b.flow_rank_x || b.rail_level_y - a.rail_level_y || a.ref.localeCompare(b.ref))
    .map((x) => x.ref);

  return {
    model: 'Draft',
    model_id: 'draft',
    version: reg.getManifestEntry('draft')?.version ?? 'v3',
    provider: res.providerUsed,
    latency_ms: res.latencyMs,
    blocks,
    flow_order: flowOrder,
    components: compPriors,
    nets: netPriors,
  };
}

export interface OrthogonalSlotPlannerOptions {
  /** Optional raw component + net specs to unlock exact anchor-pin alignment, port corridors & Weave grouping */
  components?: readonly DraftComponentInput[];
  nets?: readonly DraftNetInput[];
  /** Corridor scale multiplier (default 1.0; virtual Draft-Judge compares 1.0 vs 1.25) */
  corridorScale?: number;
  /** Where to place decoupling cap banks: 'beside_pin' (near VIN/VOUT) or 'below_bank' (aligned row under IC) */
  decouplePlacement?: 'beside_pin' | 'below_bank';
  /** Inter-block gap during drafting desk placement (default 220 so blocks wire in isolation before tidy pack-back) */
  blockGap?: number;
}

function bboxForPlacedSymbol(
  cx: number,
  cy: number,
  rot: 0 | 90 | 180 | 270,
  geom?: SymbolGeometry,
  fallbackW = 60,
  fallbackH = 40,
): BBox {
  if (geom) {
    return transformLocalBBox(geom.fullBBox, cx, cy, rot, false);
  }
  const w = rot === 90 || rot === 270 ? fallbackH : fallbackW;
  const h = rot === 90 || rot === 270 ? fallbackW : fallbackH;
  return { minX: cx - w / 2, minY: cy - h / 2, maxX: cx + w / 2, maxY: cy + h / 2 };
}

function worldPinForPlacedSymbol(
  cx: number,
  cy: number,
  rot: 0 | 90 | 180 | 270,
  pinNumber: string,
  geom?: SymbolGeometry,
): { x: number; y: number; rotation: 0 | 90 | 180 | 270; side: AttachSide } | null {
  if (!geom) return null;
  const up = pinNumber.trim().toUpperCase();
  const gp =
    geom.pins.find((p) => p.pinNumber.toUpperCase() === up) ??
    geom.pins.find((p) => p.pinName.toUpperCase() === up);
  if (!gp) return null;
  const pt = transformLocalPoint(gp.x, gp.y, cx, cy, rot, false);
  const wRot = normalizeRotation90(gp.rotation + rot);
  return {
    x: pt.x,
    y: pt.y,
    rotation: wRot,
    side: pinSideAfterRotation(gp.x, gp.y, gp.rotation, rot),
  };
}

/**
 * Post-placement 2-pin non-polarized orientation optimizer.
 * Given exact placed `(x, y)` coordinates within a block, tests `rot` vs `(rot + 180) % 360`
 * for symmetric 2-pin components (`R`, `C`, `L`, `FB`, `XTAL`, non-polarized) whose pins have
 * equal power/GND priority (e.g. series resistors `R6`/`R8`/`R10`, crystals `Y1`, feedback `R9`),
 * flipping 180° whenever that strictly brings pins closer to their connected neighbor pins —
 * completely eliminating backwards wrap-around pretzels!
 */
function optimizeBlock2PinOrientations(
  slots: DraftPlannedSlot[],
  compByRef: ReadonlyMap<string, InternalDraftComp>,
  netByName: ReadonlyMap<string, InternalDraftNet>,
  geomByRef?: ReadonlyMap<string, SymbolGeometry>,
  lockedRefs?: ReadonlySet<string>,
): string[] {
  const flipped: string[] = [];
  if (!geomByRef || slots.length < 2) return flipped;

  const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
  const compByIdx = new Map<number, InternalDraftComp>();
  for (const c of compByRef.values()) compByIdx.set(c.idx, c);

  const neighborCentroid = (net: InternalDraftNet, excludeRefUp: string): Point2D | null => {
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const { ci, pinNum } of net.pinRefs) {
      const peerComp = compByIdx.get(ci);
      if (!peerComp) continue;
      const peerUp = peerComp.ref.toUpperCase();
      if (peerUp === excludeRefUp) continue;
      const peerSlot = slotByRef.get(peerUp);
      if (!peerSlot) continue;
      const peerGeom = geomByRef.get(peerComp.ref) ?? geomByRef.get(peerUp);
      const wp = worldPinForPlacedSymbol(peerSlot.x, peerSlot.y, peerSlot.rotation, pinNum, peerGeom);
      if (wp) {
        sx += wp.x;
        sy += wp.y;
      } else {
        sx += peerSlot.x;
        sy += peerSlot.y;
      }
      count++;
    }
    return count > 0 ? { x: sx / count, y: sy / count } : null;
  };

  for (const sl of slots) {
    const refUp = sl.ref.toUpperCase();
    if (lockedRefs?.has(refUp)) continue;
    const comp = compByRef.get(sl.ref);
    const geom = geomByRef.get(sl.ref) ?? geomByRef.get(refUp);
    if (!comp || !geom || geom.pins.length !== 2 || comp.pins.length !== 2) continue;
    if (
      comp.category !== 'R' &&
      comp.category !== 'C' &&
      comp.category !== 'L' &&
      comp.category !== 'FB' &&
      comp.category !== 'XTAL'
    ) {
      continue;
    }
    if (isPolarizedSchComponent(comp.category, comp.value, comp.libId)) continue;

    const [p0, p1] = comp.pins;
    const n0 = p0.netName ? netByName.get(p0.netName) : undefined;
    const n1 = p1.netName ? netByName.get(p1.netName) : undefined;
    if (!n0 || !n1 || n0.name === n1.name) continue;
    // Never override power-UP / GND-DOWN polarity on power-to-signal or power-to-GND passives
    if (n0.isPower !== n1.isPower || n0.isGnd !== n1.isGnd || n0.isNegRail !== n1.isNegRail) continue;

    const c0 = neighborCentroid(n0, refUp);
    const c1 = neighborCentroid(n1, refUp);
    if (!c0 && !c1) continue;

    const evalCost = (rot: 0 | 90 | 180 | 270): number => {
      const wp0 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p0.number, geom);
      const wp1 = worldPinForPlacedSymbol(sl.x, sl.y, rot, p1.number, geom);
      if (!wp0 || !wp1) return 1e9;
      let cost = 0;
      if (c0) cost += Math.abs(wp0.x - c0.x) + Math.abs(wp0.y - c0.y);
      if (c1) cost += Math.abs(wp1.x - c1.x) + Math.abs(wp1.y - c1.y);
      return cost;
    };

    const curRot = normalizeRotation90(sl.rotation);
    const flipRot = normalizeRotation90(curRot + 180);
    const curCost = evalCost(curRot);
    const flipCost = evalCost(flipRot);
    if (flipCost + 5 < curCost) {
      sl.rotation = flipRot;
      sl.pose_note = `按邻居引脚朝向自动翻转 ${flipRot}°（消除绕背走线）`;
      flipped.push(sl.ref);
    }
  }
  return flipped;
}

/**
 * Public helper for `schBlockSandbox`: auto-orients non-polarized 2-pin passives in a block
 * based on exact neighbor pin positions (skipping any ref whose rotation was explicitly overridden).
 */
export function autoOrient2PinSlots(
  slots: Array<{ ref: string; x: number; y: number; rotation: 0 | 90 | 180 | 270; value?: string; libId?: string }>,
  nets: readonly DraftNetInput[],
  geomByRef: ReadonlyMap<string, SymbolGeometry>,
  lockedRefs?: ReadonlySet<string>,
): string[] {
  const built = buildDraftTensors(
    slots.map((s) => ({
      ref: s.ref,
      value: s.value ?? '',
      libId: s.libId ?? '',
      geometry: geomByRef.get(s.ref) ?? geomByRef.get(s.ref.toUpperCase()),
    })),
    nets,
  );
  const compByRef = new Map(built.comps.map((c) => [c.ref, c]));
  const netByName = new Map(built.nets.map((n) => [n.name, n]));
  const wrapped: DraftPlannedSlot[] = slots.map((s) => ({
    ref: s.ref,
    x: s.x,
    y: s.y,
    rotation: s.rotation,
    block_id: 0,
  }));
  const flipped = optimizeBlock2PinOrientations(wrapped, compByRef, netByName, geomByRef, lockedRefs);
  for (let i = 0; i < slots.length; i++) {
    slots[i].rotation = wrapped[i].rotation;
  }
  return flipped;
}

/**
 * Corridor-aware deterministic orthogonal slot planner guided by `Draft` prior.
 * Features:
 *  - Anchor-first macro ordering (left -> right by inlet/DAG flow, wrapping cleanly to lower rows on A3/A4)
 *  - Generous IC wiring corridors (`>= 160` + extra `+140` on NetPort-bearing sides)
 *  - Exact pin-side alignment with `±20` perpendicular T-branch offset & stagger for pull-ups/pull-downs/dividers
 *  - Aligned horizontal decoupling banks (beside VIN/VOUT pin or cleanly below large ICs)
 *  - Vertical rail stacking for LED+R indicator chains
 *  - Hard zero-overlap, title-block avoidance, and 10-unit (100-mil) grid snapping
 */
export function planOrthogonalSlotsFromDraft(
  prior: DraftLayoutPrior,
  safeArea: SheetSafeArea,
  existingObstacles: readonly PlacedObstacle[],
  startHint?: { x?: number; y?: number },
  geomByRef?: ReadonlyMap<string, SymbolGeometry>,
  opts: OrthogonalSlotPlannerOptions = {},
): DraftPlannedSlot[] {
  const area = safeArea.recommended_main_area ?? safeArea.drawable_bbox ?? {
    minX: 40,
    minY: 215,
    maxX: 1130,
    maxY: 785,
  };
  const titleBlock = safeArea.show_title_block === false ? undefined : safeArea.title_block_bbox;
  const snap10 = (v: number) => Math.round(v / 10) * 10;
  const scale = Math.max(0.85, Math.min(1.6, opts.corridorScale ?? 1.0));
  const decMode = opts.decouplePlacement ?? 'beside_pin';

  const byRef = new Map(prior.components.map((c) => [c.ref, c]));
  const existingBoxes: BBox[] = existingObstacles.map((o) => o.fullBBox);

  // Reconstruct lightweight net & pattern tables when components/nets are provided
  const built =
    opts.components && opts.components.length > 0
      ? buildDraftTensors(opts.components, opts.nets)
      : null;
  const patterns = built ? extractWeavePatterns(built.comps, built.nets) : new Map<number, WeavePatternInfo>();
  const compByRef = built ? new Map(built.comps.map((c) => [c.ref, c])) : new Map<string, InternalDraftComp>();
  const netByName = built ? new Map(built.nets.map((n) => [n.name, n])) : new Map<string, InternalDraftNet>();
  const netPolicyByName = new Map(prior.nets.map((n) => [n.net, n.policy]));

  // Single consistent predicate shared with `buildDraftWiringGuide`:
  // Only actual NetPort nets reserve NetPort corridors (never intra-block 2-4 part local wires or same-side self-loops!).
  const isNaturalPortNet = (
    net: InternalDraftNet,
    comps: readonly InternalDraftComp[],
    blockOfRef: ReadonlyMap<string, number>,
  ): boolean => {
    if (net.isPower || net.isGnd || net.isNegRail) return false;
    if (net.pinRefs.length <= 1) return true; // cross-page single-pin signal
    const blocks = new Set(net.compIndices.map((idx) => blockOfRef.get(comps[idx].ref)));
    if (blocks.size > 1) return true; // inter-block signal ALWAYS uses NetPort!
    if (net.compIndices.length === 1 && net.pinRefs.length >= 2) {
      // Same-IC multi-pin net: direct wire if on the SAME side (e.g. DIV2_FB on U2 left),
      // NetPort only if jumping across opposite sides of the IC (e.g. U3.6 left -> U3.11 right).
      const comp = comps[net.compIndices[0]];
      const sides = new Set(
        net.pinRefs
          .map(({ pinNum }) => comp.pins.find((p) => p.number === pinNum)?.libSide)
          .filter((s): s is AttachSide => Boolean(s)),
      );
      return sides.size >= 2;
    }
    return net.compIndices.length >= 5;
  };

  // Measure EXACT per-side NetPort corridor requirement from real port names on each (comp, side)
  const portBearingSides = new Map<string, Set<AttachSide>>();
  const portCorridorByCompSide = new Map<string, number>();
  if (built) {
    const blockOfRef = new Map(prior.components.map((c) => [c.ref, c.block_id]));
    for (const c of built.comps) {
      if (c.pins.length < 3) continue;
      const sides = new Set<AttachSide>();
      const maxLenBySide = new Map<AttachSide, number>();
      for (const sp of c.pins) {
        if (!sp.netName) continue;
        const net = netByName.get(sp.netName);
        if (!net || !isNaturalPortNet(net, built.comps, blockOfRef)) continue;
        sides.add(sp.libSide);
        const cur = maxLenBySide.get(sp.libSide) ?? 0;
        maxLenBySide.set(sp.libSide, Math.max(cur, net.name.length));
      }
      if (sides.size > 0) portBearingSides.set(c.ref, sides);
      for (const [side, maxLen] of maxLenBySide.entries()) {
        // Lead wire (25) + NetPort glyph+text (20 + maxLen * 7) + breathing clearance (25)
        portCorridorByCompSide.set(`${c.ref}:${side}`, snap10(45 + Math.min(20, maxLen) * 7 + 25));
      }
    }
  }

  const getPortCorridor = (ref: string, side: AttachSide): number =>
    portCorridorByCompSide.get(`${ref}:${side}`) ?? 0;

  const boxesOverlap = (a: BBox, b: BBox, pad: number): boolean =>
    a.minX - pad < b.maxX && a.maxX + pad > b.minX && a.minY - pad < b.maxY && a.maxY + pad > b.minY;

  // Single-source physical envelope including Ref/Value text, power/GND flags, AND exact side-specific NetPort reach!
  const envelopeForPlacedSymbol = (
    ref: string,
    cx: number,
    cy: number,
    rot: 0 | 90 | 180 | 270,
    geom?: SymbolGeometry,
  ): { fullBox: BBox; envBox: BBox } => {
    const fullBox = bboxForPlacedSymbol(cx, cy, rot, geom);
    const bodyBox = geom ? transformLocalBBox(geom.bodyBBox, cx, cy, rot, false) : fullBox;
    const comp = compByRef.get(ref);
    const pinCount = comp?.pins.length ?? geom?.pins.length ?? 2;
    let hasPowerFlag = false;
    let hasGndFlag = false;
    if (comp) {
      for (const sp of comp.pins) {
        if (!sp.netName) continue;
        const net = netByName.get(sp.netName);
        if (!net) continue;
        if (net.isGnd || net.isNegRail) hasGndFlag = true;
        else if (net.isPower) hasPowerFlag = true;
      }
    }
    const baseEnv = estimateDraftComponentEnvelope(bodyBox, fullBox, pinCount, {
      refText: ref,
      valueText: comp?.value,
      hasPowerFlag,
      hasGndFlag,
      maxLabelLen: 0,
    });
    // Expand ONLY the specific sides that actually carry NetPorts (zero blind symmetric bloat!)
    const leftPort = getPortCorridor(ref, 'L');
    const rightPort = getPortCorridor(ref, 'R');
    const topPort = getPortCorridor(ref, 'T');
    const botPort = getPortCorridor(ref, 'B');
    const envBox: BBox = {
      minX: roundHalf(baseEnv.minX - (leftPort > 0 ? Math.max(45, leftPort - 15) : 0)),
      maxX: roundHalf(baseEnv.maxX + (rightPort > 0 ? Math.max(45, rightPort - 15) : 0)),
      minY: roundHalf(baseEnv.minY - (botPort > 0 ? Math.max(30, botPort - 25) : 0)),
      maxY: roundHalf(baseEnv.maxY + (topPort > 0 ? Math.max(30, topPort - 25) : 0)),
    };
    return { fullBox, envBox };
  };

  // =========================================================================
  // PHASE 1: Local Block Synthesis around (0, 0) — zero sheet-wall distortion,
  //          compact intra-subcircuit pitch, exact pin-side port/flag corridors,
  //          and exact measured `localBBox` per logical block!
  // =========================================================================
  interface SynthesizedBlock {
    block_id: number;
    slots: DraftPlannedSlot[];
    localBBox: BBox;
    width: number;
    height: number;
  }

  const synthesizedBlocks: SynthesizedBlock[] = [];

  for (const blk of prior.blocks) {
    const blkRefs = blk.refs.filter((r) => byRef.has(r));
    if (blkRefs.length === 0) continue;

    const localOccupied: BBox[] = [];
    const localPlacedMap = new Map<
      string,
      { x: number; y: number; rotation: 0 | 90 | 180 | 270; box: BBox; envBox: BBox }
    >();
    const localBoxes: BBox[] = [];
    const localSlots: DraftPlannedSlot[] = [];

    const overlapsLocal = (box: BBox, pad: number): boolean =>
      localOccupied.some((o) => boxesOverlap(box, o, pad));

    const placeLocalFree = (
      ref: string,
      targetX: number,
      targetY: number,
      rot: 0 | 90 | 180 | 270,
      pad = 16,
      stepX = 30,
      stepY = 30,
    ): { x: number; y: number; box: BBox; envBox: BBox } => {
      const geom = geomByRef?.get(ref);
      const tx = snap10(targetX);
      const ty = snap10(targetY);
      const envPad = Math.max(10, Math.round(pad * 0.55));
      for (let ring = 0; ring <= 20; ring++) {
        const offsets: Array<[number, number]> =
          ring === 0
            ? [[0, 0]]
            : [
                [0, -ring * stepY],
                [0, ring * stepY],
                [ring * stepX, 0],
                [-ring * stepX, 0],
                [ring * stepX, -ring * stepY],
                [-ring * stepX, -ring * stepY],
                [ring * stepX, ring * stepY],
                [-ring * stepX, ring * stepY],
              ];
        for (const [ox, oy] of offsets) {
          const cx = snap10(tx + ox);
          const cy = snap10(ty + oy);
          const { fullBox, envBox } = envelopeForPlacedSymbol(ref, cx, cy, rot, geom);
          if (!overlapsLocal(envBox, envPad)) {
            localOccupied.push(envBox);
            return { x: cx, y: cy, box: fullBox, envBox };
          }
        }
      }
      const { fullBox, envBox } = envelopeForPlacedSymbol(ref, tx, ty, rot, geom);
      localOccupied.push(envBox);
      return { x: tx, y: ty, box: fullBox, envBox };
    };

    // Exclude multi-pin XTALs and functional 2-terminal leaf switches (SW1/SW2) from top-level anchors
    const multiPinRefs = blkRefs.filter((r) => {
      const c = compByRef.get(r);
      const g = geomByRef?.get(r);
      const cp = byRef.get(r);
      const pat = c ? patterns.get(c.idx) : undefined;
      if (pat?.anchorRef) return false;
      const isXtalSat = c?.category === 'XTAL' && Boolean(cp?.anchor_ref);
      return !isXtalSat && (c?.pins.length ?? g?.pins.length ?? 0) >= 3;
    });
    const satRefs = blkRefs.filter((r) => !multiPinRefs.includes(r));

    const countSidePowerPins = (ancRef: string, side: AttachSide): number => {
      const ancComp = compByRef.get(ancRef);
      if (!ancComp) return 0;
      let count = 0;
      for (const sp of ancComp.pins) {
        if (sp.libSide !== side || !sp.netName) continue;
        const n = netByName.get(sp.netName);
        if (n && (n.isPower || n.isGnd || n.isNegRail)) count++;
      }
      return count;
    };

    // 1. Place block's primary multi-pin anchor(s) around local (0, 0)
    let anchorCursorX = 0;
    for (let ai = 0; ai < multiPinRefs.length; ai++) {
      const ref = multiPinRefs[ai];
      const cp = byRef.get(ref)!;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const tmpBox = bboxForPlacedSymbol(0, 0, rot, geom);
      const halfW = (tmpBox.maxX - tmpBox.minX) / 2;

      let targetX = ai === 0 ? 0 : snap10(anchorCursorX + halfW);
      let targetY = 0;

      if (ai > 0 && built) {
        const myComp = compByRef.get(ref);
        const prevRef = multiPinRefs[ai - 1];
        const prevPlaced = localPlacedMap.get(prevRef);
        const prevGeom = geomByRef?.get(prevRef);
        if (myComp && prevPlaced) {
          const prevRightPort = getPortCorridor(prevRef, 'R');
          const sharedYs: number[] = [];
          const sharedOutDxs: number[] = [];
          const sharedOutDys: number[] = [];
          for (const sp of myComp.pins) {
            if (!sp.netName) continue;
            const net = netByName.get(sp.netName);
            if (!net || net.isPower || net.isGnd) continue;
            if (netPolicyByName.get(net.name) === 'net_label') continue;
            const prevComp = compByRef.get(prevRef);
            if (!prevComp) continue;
            for (const pp of prevComp.pins) {
              if (pp.netName === sp.netName) {
                const wp = worldPinForPlacedSymbol(prevPlaced.x, prevPlaced.y, prevPlaced.rotation, pp.number, prevGeom);
                if (wp) {
                  sharedYs.push(wp.y);
                  const pv = dirVectorFromRotation(wp.rotation);
                  sharedOutDxs.push(pv.dx);
                  sharedOutDys.push(pv.dy);
                }
              }
            }
          }
          const meanDx = sharedOutDxs.length > 0 ? sharedOutDxs.reduce((a, b) => a + b, 0) / sharedOutDxs.length : 1;
          const meanDy = sharedOutDys.length > 0 ? sharedOutDys.reduce((a, b) => a + b, 0) / sharedOutDys.length : 0;
          const gap = Math.max(snap10(130 * scale), prevRightPort + 40);
          if (meanDx < -0.5) {
            targetX = snap10(prevPlaced.box.minX - gap - halfW);
          } else if (meanDy < -0.5 && Math.abs(meanDx) < 0.3) {
            targetX = snap10(prevPlaced.x);
            targetY = snap10(prevPlaced.box.minY - Math.round(140 * scale));
          } else {
            targetX = snap10(prevPlaced.box.maxX + gap + halfW);
          }
          if (sharedYs.length > 0 && !(meanDy < -0.5 && Math.abs(meanDx) < 0.3)) {
            targetY = snap10(sharedYs.reduce((a, b) => a + b, 0) / sharedYs.length);
          }
        }
      }

      const placed = placeLocalFree(ref, targetX, targetY, rot, Math.round(28 * scale), 40, 40);
      localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
      localBoxes.push(placed.envBox);
      anchorCursorX = snap10(placed.box.maxX + Math.max(snap10(130 * scale), getPortCorridor(ref, 'R') + 40));
      localSlots.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role: cp.weave_role ?? (ai === 0 ? 'anchor' : 'downstream_ic'),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 2. Partition block satellites into decoupling caps, side-anchored pin branches, and special/standalone satellites
    const decoupleByAnchor = new Map<string, string[]>();
    const sideBranchBuckets = new Map<string, { ancRef: string; side: 'L' | 'R'; byNet: Map<string, string[]> }>();
    const nonBranchSats: string[] = [];

    for (const ref of satRefs) {
      const cp = byRef.get(ref)!;
      const sc = compByRef.get(ref);
      const pat = sc ? patterns.get(sc.idx) : undefined;
      const role = pat?.role ?? cp.weave_role ?? 'general';
      const ancRef = pat?.anchorRef ?? cp.anchor_ref;

      if (role === 'shunt_decouple' && ancRef && localPlacedMap.has(ancRef)) {
        const arr = decoupleByAnchor.get(ancRef) ?? [];
        arr.push(ref);
        decoupleByAnchor.set(ancRef, arr);
        continue;
      }

      const isBranchRole =
        role === 'shunt_pullup' ||
        role === 'shunt_pulldown' ||
        role === 'divider_hi' ||
        role === 'divider_lo' ||
        role === 'series_passive';
      if (isBranchRole && ancRef && localPlacedMap.has(ancRef)) {
        const ancPlaced = localPlacedMap.get(ancRef)!;
        const ancGeom = geomByRef?.get(ancRef);
        const ancPinWorld = pat?.anchorPinNumber
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, pat.anchorPinNumber, ancGeom)
          : null;
        const side: AttachSide = ancPinWorld?.side ?? pat?.anchorPinSide ?? cp.attach_side ?? 'R';
        if (side === 'L' || side === 'R') {
          const bKey = `${ancRef}:${side}`;
          let bucket = sideBranchBuckets.get(bKey);
          if (!bucket) {
            bucket = { ancRef, side, byNet: new Map() };
            sideBranchBuckets.set(bKey, bucket);
          }
          const netKey = pat?.signalNet ?? ref;
          const list = bucket.byNet.get(netKey) ?? [];
          list.push(ref);
          bucket.byNet.set(netKey, list);
          continue;
        }
      }

      nonBranchSats.push(ref);
    }

    const roleOrder: Record<string, number> = {
      downstream_ic: 0,
      series_passive: 1,
      divider_hi: 2,
      divider_lo: 3,
      shunt_pullup: 4,
      shunt_pulldown: 5,
      local_fb: 6,
      remote_fb: 7,
      series_rail_top: 8,
      series_rail_bottom: 9,
      general: 10,
    };
    nonBranchSats.sort((a, b) => {
      const ra = roleOrder[byRef.get(a)?.weave_role ?? 'general'] ?? 10;
      const rb = roleOrder[byRef.get(b)?.weave_role ?? 'general'] ?? 10;
      return ra - rb || a.localeCompare(b);
    });

    const ancBranchBoxes = new Map<string, BBox[]>();
    const trackAncBox = (ancRef: string, box: BBox) => {
      const arr = ancBranchBoxes.get(ancRef) ?? [];
      arr.push(box);
      ancBranchBoxes.set(ancRef, arr);
    };

    // 2a. Non-branch satellites (local_fb above IC or vertically beside same-side pins, LED+R vertical stack, XTAL, FB1)
    const sideFbReservedX = new Map<string, number>();
    let standaloneIdx = 0;
    for (const ref of nonBranchSats) {
      const cp = byRef.get(ref)!;
      const sc = compByRef.get(ref);
      const pat = sc ? patterns.get(sc.idx) : undefined;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const role = pat?.role ?? cp.weave_role ?? 'general';
      const ancRef = pat?.anchorRef ?? cp.anchor_ref;
      const ancPlaced = ancRef ? localPlacedMap.get(ancRef) : undefined;
      const ancGeom = ancRef ? geomByRef?.get(ancRef) : undefined;

      let targetX = 0;
      let targetY = 0;
      let placedSameSideFbKey: string | undefined;

      if (role === 'series_rail_top') {
        targetX = 0;
        targetY = 35;
      } else if (role === 'series_rail_bottom' && pat?.pairIdx !== undefined && built) {
        const topRef = built.comps[pat.pairIdx]?.ref;
        const topPlaced = topRef ? localPlacedMap.get(topRef) : undefined;
        if (topPlaced) {
          targetX = topPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(topPlaced.box.minY - 25 - (myH.maxY - myH.minY) / 2);
        } else {
          targetX = 0;
          targetY = -35;
        }
      } else if (role === 'divider_lo' && pat?.pairIdx !== undefined && built) {
        const hiRef = built.comps[pat.pairIdx]?.ref;
        const hiPlaced = hiRef ? localPlacedMap.get(hiRef) : undefined;
        if (hiPlaced) {
          targetX = hiPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(hiPlaced.box.minY - 25 - (myH.maxY - myH.minY) / 2);
        }
      } else if (ancPlaced && ancRef) {
        const ancPinNum = pat?.anchorPinNumber;
        const ancPinWorld = ancPinNum
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancPinNum, ancGeom)
          : null;
        const side: AttachSide = ancPinWorld?.side ?? pat?.anchorPinSide ?? cp.attach_side ?? 'R';
        const portCorr = getPortCorridor(ancRef, side);
        const gap = Math.max(snap10(60 * scale), portCorr);
        if (role === 'local_fb' || role === 'remote_fb') {
          // If this feedback bridge connects two pins on the SAME vertical side (L or R) of the IC
          // (e.g. Pierce oscillator 10M feedback R9 across U1.11 & U1.10), place it vertically right beside
          // those pins instead of throwing it across the top of the IC!
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const isVertBridge = (myBox0.maxY - myBox0.minY) > (myBox0.maxX - myBox0.minX);
          const ancComp = compByRef.get(ancRef);
          const bridgePinYs: number[] = [];
          const bridgeSides = new Set<AttachSide>();
          if (sc && ancComp && isVertBridge) {
            for (const sp of sc.pins) {
              if (!sp.netName) continue;
              const matchPin = ancComp.pins.find((ap) => ap.netName === sp.netName);
              if (!matchPin) continue;
              const wp = worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, matchPin.number, ancGeom);
              if (wp) {
                bridgePinYs.push(wp.y);
                bridgeSides.add(wp.side);
              }
            }
          }
          if (isVertBridge && bridgeSides.size === 1 && (bridgeSides.has('L') || bridgeSides.has('R'))) {
            const bSide: AttachSide = bridgeSides.has('L') ? 'L' : 'R';
            const bDir = bSide === 'L' ? -1 : 1;
            const bPortCorr = getPortCorridor(ancRef, bSide);
            const bGap = Math.max(snap10(55 * scale), bPortCorr);
            const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
            const edgeX = bDir < 0 ? ancPlaced.box.minX : ancPlaced.box.maxX;
            targetX = snap10(edgeX + bDir * (bGap + myHalfW));
            targetY =
              bridgePinYs.length >= 2
                ? snap10((Math.min(...bridgePinYs) + Math.max(...bridgePinYs)) / 2)
                : (ancPinWorld?.y ?? ancPlaced.y);
            placedSameSideFbKey = `${ancRef}:${bSide}`;
          } else {
            targetX = ancPlaced.x;
            targetY = snap10(ancPlaced.box.maxY + Math.round(55 * scale));
          }
        } else if (role === 'downstream_ic' && sc?.category === 'XTAL') {
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
          targetX = snap10(side === 'L' ? ancPlaced.box.minX - gap - myHalfW : ancPlaced.box.maxX + gap + myHalfW);
          targetY = snap10((ancPinWorld?.y ?? ancPlaced.y) + Math.round(40 * scale));
        } else {
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
          targetX = ancPlaced.x;
          targetY = side === 'T'
            ? snap10(ancPlaced.box.maxY + gap + myHalfH)
            : snap10(ancPlaced.box.minY - gap - myHalfH);
        }
      } else if (multiPinRefs.length > 0 && localPlacedMap.has(multiPinRefs[0])) {
        // Inline power-rail passive absorbed into an anchor block (e.g. FB1 ferrite bead on J1's VBUS_5V):
        // nest neatly directly above the block anchor instead of floating 250 units away!
        const mainAnc = localPlacedMap.get(multiPinRefs[0])!;
        targetX = snap10(mainAnc.x + standaloneIdx * snap10(80 * scale));
        targetY = snap10(mainAnc.box.maxY + Math.round(65 * scale));
        standaloneIdx++;
      } else {
        targetX = snap10(standaloneIdx * snap10(75 * scale));
        targetY = 0;
        standaloneIdx++;
      }

      const placed = placeLocalFree(ref, targetX, targetY, rot, Math.round(18 * scale), 30, 30);
      if (placedSameSideFbKey) {
        const isLeft = placedSameSideFbKey.endsWith(':L');
        const prev = sideFbReservedX.get(placedSameSideFbKey);
        const edge = isLeft ? placed.box.minX : placed.box.maxX;
        sideFbReservedX.set(
          placedSameSideFbKey,
          prev === undefined ? edge : (isLeft ? Math.min(prev, edge) : Math.max(prev, edge)),
        );
      }
      localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
      localBoxes.push(placed.envBox);
      if (ancRef) trackAncBox(ancRef, placed.envBox);
      localSlots.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role,
        ...(ancRef ? { anchor_ref: ancRef } : {}),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 2b. Compact, zero-overlap Per-Pin-Branch layout for L/R satellites (around local (0, 0))
    for (const { ancRef, side, byNet } of sideBranchBuckets.values()) {
      const ancPlaced = localPlacedMap.get(ancRef)!;
      const ancGeom = geomByRef?.get(ancRef);
      const dxDir = side === 'L' ? -1 : 1;
      const portCorr = getPortCorridor(ancRef, side);
      const pwrPinsOnSide = countSidePowerPins(ancRef, side);
      const pwrCorr = pwrPinsOnSide >= 3 ? 95 : pwrPinsOnSide >= 2 ? 80 : 0;
      // Tight on clean signal sides (~60), spacious ONLY where real NetPorts or stacked power/GND flags exist!
      const baseGap = Math.max(snap10(55 * scale), snap10(Math.max(portCorr, pwrCorr) * Math.min(1.12, scale)));
      const colStep = snap10(60 * scale);
      const seriesGap = snap10(40 * scale);
      const sideEdgeX = dxDir < 0 ? ancPlaced.box.minX : ancPlaced.box.maxX;

      interface PinBranchDesc {
        netKey: string;
        ancPinNum?: string;
        ancPinWorld: { x: number; y: number; rotation: 0 | 90 | 180 | 270; side: AttachSide } | null;
        baseY: number;
        railY: number;
        pullups: string[];
        pulldowns: string[];
        seriesParts: string[];
        farLeaves: Array<{ ref: string; pairedSeriesRef: string }>;
        aboveH: number;
        belowH: number;
        isSimplePulldown: boolean;
        isSimplePullup: boolean;
      }

      const branches: PinBranchDesc[] = [];
      for (const [netKey, bRefs] of byNet.entries()) {
        const seriesRefSet = new Set<string>();
        const seriesParts: string[] = [];
        for (const r of bRefs) {
          const sc = compByRef.get(r);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const role = pat?.role ?? byRef.get(r)?.weave_role ?? 'general';
          if (role === 'series_passive') {
            seriesRefSet.add(r);
            seriesParts.push(r);
          }
        }
        const pullups: string[] = [];
        const pulldowns: string[] = [];
        const farLeaves: Array<{ ref: string; pairedSeriesRef: string }> = [];
        let ancPinNum: string | undefined;
        for (const r of bRefs) {
          const sc = compByRef.get(r);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          if (!ancPinNum && pat?.anchorPinNumber) ancPinNum = pat.anchorPinNumber;
          if (seriesRefSet.has(r)) continue;
          const pairedRef = pat?.pairIdx !== undefined && built ? built.comps[pat.pairIdx]?.ref : undefined;
          if (pairedRef && seriesRefSet.has(pairedRef)) {
            farLeaves.push({ ref: r, pairedSeriesRef: pairedRef });
            continue;
          }
          const role = pat?.role ?? byRef.get(r)?.weave_role ?? 'general';
          if (role === 'shunt_pullup' || role === 'divider_hi') pullups.push(r);
          else pulldowns.push(r);
        }
        const catRank = (r: string) => {
          const cat = compByRef.get(r)?.category;
          return cat === 'R' ? 0 : cat === 'C' ? 1 : cat === 'D' ? 2 : 3;
        };
        pullups.sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
        pulldowns.sort((a, b) => catRank(a) - catRank(b) || a.localeCompare(b));
        seriesParts.sort((a, b) => a.localeCompare(b));

        const ancPinWorld = ancPinNum
          ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancPinNum, ancGeom)
          : null;
        const baseY = ancPinWorld?.y ?? ancPlaced.y;
        const hasVertFarLeaf = farLeaves.some((fl) => (compByRef.get(fl.ref)?.pins.length ?? 2) === 2);
        const aboveH = pullups.length > 0 ? Math.round(75 * scale) : Math.round(25 * scale);
        const belowH = pulldowns.length > 0 || hasVertFarLeaf ? Math.round(75 * scale) : Math.round(30 * scale);
        const isSimplePulldown =
          pullups.length === 0 && seriesParts.length === 0 && farLeaves.length === 0 && pulldowns.length === 1;
        const isSimplePullup =
          pulldowns.length === 0 && seriesParts.length === 0 && farLeaves.length === 0 && pullups.length === 1;

        branches.push({
          netKey,
          ancPinNum,
          ancPinWorld,
          baseY,
          railY: snap10(baseY),
          pullups,
          pulldowns,
          seriesParts,
          farLeaves,
          aboveH,
          belowH,
          isSimplePulldown,
          isSimplePullup,
        });
      }

      branches.sort((a, b) => b.baseY - a.baseY || a.netKey.localeCompare(b.netKey));
      const allSimplePulldown = branches.length >= 2 && branches.every((b) => b.isSimplePulldown);
      const allSimplePullup = branches.length >= 2 && branches.every((b) => b.isSimplePullup);

      // Cleanly center non-overlapping Y-lanes around the anchor pins' midpoint (no floor/ceiling distortion!)
      if (branches.length >= 2 && !allSimplePulldown && !allSimplePullup) {
        const seps: number[] = [];
        let totalSpan = 0;
        for (let bi = 1; bi < branches.length; bi++) {
          const minSep = snap10(branches[bi - 1].belowH + branches[bi].aboveH + 15);
          seps.push(minSep);
          totalSpan += minSep;
        }
        const midBaseY = (branches[0].baseY + branches[branches.length - 1].baseY) / 2;
        branches[0].railY = snap10(midBaseY + totalSpan / 2);
        for (let bi = 1; bi < branches.length; bi++) {
          branches[bi].railY = snap10(branches[bi - 1].railY - seps[bi - 1]);
        }
      }

      const emitLocalBranchPart = (
        ref: string,
        tx: number,
        ty: number,
      ): { x: number; y: number; box: BBox } => {
        const cp = byRef.get(ref)!;
        const sc = compByRef.get(ref);
        const pat = sc ? patterns.get(sc.idx) : undefined;
        const role = pat?.role ?? cp.weave_role ?? 'general';
        const rot = cp.suggested_rotation_deg;
        const placed = placeLocalFree(ref, tx, ty, rot, Math.round(16 * scale), 30, 30);
        localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
        localBoxes.push(placed.envBox);
        trackAncBox(ancRef, placed.envBox);
        localSlots.push({
          ref,
          x: placed.x,
          y: placed.y,
          rotation: rot,
          block_id: blk.block_id,
          role,
          anchor_ref: ancRef,
          ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
        });
        return { x: placed.x, y: placed.y, box: placed.box };
      };

      const fbOuterEdge = sideFbReservedX.get(`${ancRef}:${side}`);
      for (let bi = 0; bi < branches.length; bi++) {
        const br = branches[bi];
        const pinX = br.ancPinWorld?.x ?? sideEdgeX;
        let extraStairCol = 0;
        if (allSimplePulldown) extraStairCol = branches.length - 1 - bi;
        else if (allSimplePullup) extraStairCol = bi;

        // Guarantee nearest edge (including value/ref text envelope!) of the first column clears
        // the full port corridor AND any same-side vertical feedback bridge so pullup & pulldown share identical X!
        let firstInnerReach = 15;
        for (const candRef of [br.pullups[0], br.pulldowns[0], br.seriesParts[0]]) {
          if (!candRef) continue;
          const cRot = byRef.get(candRef)!.suggested_rotation_deg;
          const { envBox: env0 } = envelopeForPlacedSymbol(candRef, 0, 0, cRot, geomByRef?.get(candRef));
          const inner = dxDir < 0 ? Math.ceil(env0.maxX) : Math.ceil(-env0.minX);
          firstInnerReach = Math.max(firstInnerReach, inner + 10);
        }
        const rawStartX = snap10(pinX + dxDir * (baseGap + firstInnerReach + extraStairCol * colStep));
        const fbMinStartX =
          fbOuterEdge !== undefined
            ? snap10(fbOuterEdge + dxDir * (Math.round(45 * scale) + firstInnerReach + extraStairCol * colStep))
            : rawStartX;
        const branchStartX = dxDir < 0 ? Math.min(rawStartX, fbMinStartX) : Math.max(rawStartX, fbMinStartX);
        const shuntCols = Math.max(br.pullups.length, br.pulldowns.length);
        let outerEdgeX = branchStartX;

        // 1) Compact vertical shunt columns (pullup directly above pulldown at exact same X, dy ≈ 70!)
        for (let k = 0; k < shuntCols; k++) {
          const colX = snap10(branchStartX + dxDir * k * colStep);
          const upRef = br.pullups[k];
          const dnRef = br.pulldowns[k];
          if (upRef) {
            const box0 = bboxForPlacedSymbol(0, 0, byRef.get(upRef)!.suggested_rotation_deg, geomByRef?.get(upRef));
            const halfH = (box0.maxY - box0.minY) / 2;
            const p = emitLocalBranchPart(upRef, colX, snap10(br.railY + 15 + halfH));
            outerEdgeX = dxDir < 0 ? Math.min(outerEdgeX, p.box.minX) : Math.max(outerEdgeX, p.box.maxX);
          }
          if (dnRef) {
            const box0 = bboxForPlacedSymbol(0, 0, byRef.get(dnRef)!.suggested_rotation_deg, geomByRef?.get(dnRef));
            const halfH = (box0.maxY - box0.minY) / 2;
            const alignedX = upRef && localPlacedMap.has(upRef) ? localPlacedMap.get(upRef)!.x : colX;
            const p = emitLocalBranchPart(dnRef, alignedX, snap10(br.railY - 15 - halfH));
            outerEdgeX = dxDir < 0 ? Math.min(outerEdgeX, p.box.minX) : Math.max(outerEdgeX, p.box.maxX);
          }
        }

        // 2) Inline series passives (R6, R8, Y1, R10) right along the branch rail
        let seriesCursorX = shuntCols > 0 ? snap10(outerEdgeX + dxDir * seriesGap) : branchStartX;
        for (const sRef of br.seriesParts) {
          const box0 = bboxForPlacedSymbol(0, 0, byRef.get(sRef)!.suggested_rotation_deg, geomByRef?.get(sRef));
          const halfW = (box0.maxX - box0.minX) / 2;
          const p = emitLocalBranchPart(sRef, snap10(seriesCursorX + dxDir * halfW), br.railY);
          seriesCursorX = snap10((dxDir < 0 ? p.box.minX : p.box.maxX) + dxDir * seriesGap);
        }

        // 3) Far leaves paired with a series passive (SW1 outside R6, SW2 outside R8, C10/C11 below Y1/R10)
        for (const { ref: lRef, pairedSeriesRef } of br.farLeaves) {
          const sPlaced = localPlacedMap.get(pairedSeriesRef);
          const sc = compByRef.get(lRef);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const box0 = bboxForPlacedSymbol(0, 0, byRef.get(lRef)!.suggested_rotation_deg, geomByRef?.get(lRef));
          const halfW = (box0.maxX - box0.minX) / 2;
          const halfH = (box0.maxY - box0.minY) / 2;
          if ((sc?.pins.length ?? 2) >= 3 && sPlaced) {
            const sx = snap10((dxDir < 0 ? sPlaced.box.minX : sPlaced.box.maxX) + dxDir * (seriesGap + halfW));
            emitLocalBranchPart(lRef, sx, sPlaced.y);
          } else if (sPlaced) {
            const lx = snap10((dxDir < 0 ? sPlaced.box.minX : sPlaced.box.maxX) + dxDir * 10);
            const isUp = pat?.role === 'shunt_pullup';
            const ly = snap10(sPlaced.y + (isUp ? 15 + halfH : -15 - halfH));
            emitLocalBranchPart(lRef, lx, ly);
          } else {
            emitLocalBranchPart(lRef, snap10(seriesCursorX + dxDir * halfW), br.railY);
          }
        }
      }
    }

    // 3. Compact shunt decoupling / protection rows (keeps D3+C1 together under J1 and C2..C6 aligned under U1!)
    for (const [ancRef, capRefs] of decoupleByAnchor.entries()) {
      const ancPlaced = localPlacedMap.get(ancRef)!;
      const ancGeom = geomByRef?.get(ancRef);
      const useBelowBank = decMode === 'below_bank' || capRefs.length >= 2;

      if (useBelowBank) {
        const capGap = Math.max(18, Math.round(20 * scale));
        const maxCols = 6;
        // Measure each decoupling/protection part's real text+symbol envelope so long labels
        // (e.g. PTVS5V0S1UR,115 or 100nF) NEVER cause vertical stair-stepping!
        const rowPlans: Array<Array<{ ref: string; rot: 0 | 90 | 180 | 270; relX: number; env0: BBox }>> = [];
        let maxRowWidth = 0;
        for (let rIdx = 0; rIdx < capRefs.length; rIdx += maxCols) {
          const slice = capRefs.slice(rIdx, rIdx + maxCols);
          const rowItems: Array<{ ref: string; rot: 0 | 90 | 180 | 270; relX: number; env0: BBox }> = [];
          let cursor = 0;
          for (let i = 0; i < slice.length; i++) {
            const ref = slice[i];
            const rot = byRef.get(ref)!.suggested_rotation_deg;
            const { envBox: env0 } = envelopeForPlacedSymbol(ref, 0, 0, rot, geomByRef?.get(ref));
            const relX = i === 0 ? 0 : snap10(cursor - env0.minX + capGap);
            rowItems.push({ ref, rot, relX, env0 });
            cursor = relX + env0.maxX;
          }
          const rowMinX = rowItems[0].relX + rowItems[0].env0.minX;
          const rowMaxX = rowItems[rowItems.length - 1].relX + rowItems[rowItems.length - 1].env0.maxX;
          const rowCenter = (rowMinX + rowMaxX) / 2;
          for (const it of rowItems) it.relX = snap10(it.relX - rowCenter);
          maxRowWidth = Math.max(maxRowWidth, rowMaxX - rowMinX);
          rowPlans.push(rowItems);
        }

        const decPad = Math.round(14 * scale);
        const decEnvPad = Math.max(10, Math.round(decPad * 0.55));
        const ancEnv =
          ancPlaced.envBox ??
          envelopeForPlacedSymbol(ancRef, ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancGeom).envBox;
        const row0MaxTop =
          rowPlans[0] && rowPlans[0].length > 0
            ? Math.max(...rowPlans[0].map((it) => it.env0.maxY))
            : 25;
        const bankMinX = ancPlaced.x - maxRowWidth / 2 - 20;
        const bankMaxX = ancPlaced.x + maxRowWidth / 2 + 20;
        let clearBaseY = Math.min(ancPlaced.box.minY, ancEnv.minY);
        for (const bb of ancBranchBoxes.get(ancRef) ?? []) {
          if (bb.maxX + decEnvPad > bankMinX && bb.minX - decEnvPad < bankMaxX) {
            clearBaseY = Math.min(clearBaseY, bb.minY);
          }
        }
        // Clear any already-placed obstacle (including host IC text/flag envelope) overlapping this row's X span
        // so every cap in row 0 stays strictly level on the exact same horizontal Y with zero stair-stepping!
        for (const occ of localOccupied) {
          if (occ.maxX + decEnvPad > bankMinX && occ.minX - decEnvPad < bankMaxX) {
            clearBaseY = Math.min(clearBaseY, occ.minY);
          }
        }
        const railHeadroom = Math.round(10 * scale);
        const minClearFromEnv =
          Math.floor((clearBaseY - row0MaxTop - decEnvPad - railHeadroom) / 10) * 10;
        const legacyBaseY = snap10(ancPlaced.box.minY - Math.round(70 * scale));
        const bankBaseY = Math.min(legacyBaseY, minClearFromEnv);

        let curRowY = bankBaseY;
        for (let row = 0; row < rowPlans.length; row++) {
          if (row > 0) {
            const prevMaxBot = Math.max(...rowPlans[row - 1].map((it) => -it.env0.minY));
            const curMaxTop = Math.max(...rowPlans[row].map((it) => it.env0.maxY));
            const rowStep = Math.max(
              Math.round(95 * scale),
              Math.ceil((prevMaxBot + curMaxTop + decEnvPad + railHeadroom) / 10) * 10,
            );
            curRowY = snap10(curRowY - rowStep);
          }
          const ty = curRowY;
          for (const item of rowPlans[row]) {
            const { ref, rot, relX } = item;
            const cp = byRef.get(ref)!;
            const tx = snap10(ancPlaced.x + relX);
            const placed = placeLocalFree(ref, tx, ty, rot, decPad, 30, 30);
            localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
            localBoxes.push(placed.envBox);
            localSlots.push({
              ref,
              x: placed.x,
              y: placed.y,
              rotation: rot,
              block_id: blk.block_id,
              role: 'shunt_decouple',
              anchor_ref: ancRef,
              ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
            });
          }
        }
      } else {
        // Single shunt cap: place cleanly beside its matched power pin
        for (const ref of capRefs) {
          const cp = byRef.get(ref)!;
          const sc = compByRef.get(ref);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const side: AttachSide = pat?.anchorPinSide ?? 'L';
          const geom = geomByRef?.get(ref);
          const rot = cp.suggested_rotation_deg;
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
          const ancPinWorld = pat?.anchorPinNumber
            ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, pat.anchorPinNumber, ancGeom)
            : null;
          const sideCorr = Math.max(snap10(60 * scale), getPortCorridor(ancRef, side));
          const tx =
            side === 'L'
              ? snap10((ancPinWorld?.x ?? ancPlaced.box.minX) - sideCorr)
              : side === 'R'
                ? snap10((ancPinWorld?.x ?? ancPlaced.box.maxX) + sideCorr)
                : ancPlaced.x;
          const ty =
            side === 'L' || side === 'R'
              ? snap10((ancPinWorld?.y ?? ancPlaced.y) - 15 - myHalfH)
              : snap10(ancPlaced.box.minY - Math.round(75 * scale));
          const placed = placeLocalFree(ref, tx, ty, rot, Math.round(16 * scale), 30, 30);
          localPlacedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box, envBox: placed.envBox });
          localBoxes.push(placed.envBox);
          localSlots.push({
            ref,
            x: placed.x,
            y: placed.y,
            rotation: rot,
            block_id: blk.block_id,
            role: 'shunt_decouple',
            anchor_ref: ancRef,
            ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
          });
        }
      }
    }

    // Post-placement 2-pin non-polarized auto-orientation:
    // Now that exact (x, y) coordinates exist within this block, check every non-polarized 2-pin
    // signal passive (R/C/L/FB/XTAL — e.g. R6, R10, Y1) against the actual world pin positions of
    // its connected neighbors in the block. Flip 180° whenever that strictly eliminates wrap-around!
    if (built) {
      optimizeBlock2PinOrientations(localSlots, compByRef, netByName, geomByRef);
    }

    const localBBox = mergeBBoxes(localBoxes) ?? { minX: -40, minY: -40, maxX: 40, maxY: 40 };
    synthesizedBlocks.push({
      block_id: blk.block_id,
      slots: localSlots,
      localBBox,
      width: roundHalf(localBBox.maxX - localBBox.minX),
      height: roundHalf(localBBox.maxY - localBBox.minY),
    });
  }

  // =========================================================================
  // PHASE 2: Bottom-Left First-Quadrant Placement (+X right, then +Y UP!).
  //          EasyEDA Pro sheets anchor (0,0) at bottom-left and expand toward
  //          top-right (+X, +Y). Stacking Row 0 at bottom-left and growing UP
  //          guarantees strictly positive coordinates (zero bottom-wall clipping),
  //          clean breathing gaps between NetPort-decoupled blocks, and seamless
  //          A3 -> A2 enlargement without shifting already-landed blocks!
  // =========================================================================
  const results: DraftPlannedSlot[] = [];
  if (synthesizedBlocks.length === 0) return results;

  const blockGap = snap10(opts.blockGap ?? Math.round(105 * Math.min(1.1, scale)));
  const totalWidthSum = synthesizedBlocks.reduce((s, b) => s + b.width, 0) + Math.max(0, synthesizedBlocks.length - 1) * blockGap;

  // Start strictly inside the positive first quadrant, clear of any existing obstacles
  const baseMinX = snap10(
    startHint?.x ??
      (existingBoxes.length > 0
        ? Math.max(area.minX + 50, Math.max(...existingBoxes.map((b) => b.maxX)) + blockGap)
        : Math.max(60, area.minX + 25)),
  );
  const baseMinY = snap10(
    Math.max(90, area.minY + 50, titleBlock ? titleBlock.maxY + 40 : 90),
  );

  const availW = Math.max(900, area.maxX - baseMinX - 15);
  const targetRows = synthesizedBlocks.length <= 2 ? 1 : synthesizedBlocks.length <= 6 ? 2 : 3;
  const rowBudgetW = Math.max(availW, Math.ceil(totalWidthSum / targetRows) + 80);

  // Shelf-pack blocks into balanced rows using their EXACT measured widths & heights
  const rows: Array<{ blocks: SynthesizedBlock[]; height: number }> = [];
  let curRow: SynthesizedBlock[] = [];
  let curRowW = 0;
  let curRowH = 0;
  for (const sb of synthesizedBlocks) {
    const needW = curRow.length === 0 ? sb.width : curRowW + blockGap + sb.width;
    if (curRow.length > 0 && needW > rowBudgetW) {
      rows.push({ blocks: curRow, height: curRowH });
      curRow = [sb];
      curRowW = sb.width;
      curRowH = sb.height;
    } else {
      curRow.push(sb);
      curRowW = needW;
      curRowH = Math.max(curRowH, sb.height);
    }
  }
  if (curRow.length > 0) rows.push({ blocks: curRow, height: curRowH });

  let rowBottomY = baseMinY;
  for (const row of rows) {
    let cursorX = baseMinX;
    for (const sb of row.blocks) {
      // Vertically center shorter blocks within the row
      const rowCenterLift = snap10((row.height - sb.height) / 2);
      const targetMinX = cursorX;
      const targetMinY = rowBottomY + rowCenterLift;
      let shiftX = snap10(targetMinX - sb.localBBox.minX);
      let shiftY = snap10(targetMinY - sb.localBBox.minY);

      // Avoid title block if enabled on the sheet
      if (titleBlock) {
        const shiftedBox: BBox = {
          minX: sb.localBBox.minX + shiftX,
          minY: sb.localBBox.minY + shiftY,
          maxX: sb.localBBox.maxX + shiftX,
          maxY: sb.localBBox.maxY + shiftY,
        };
        if (boxesOverlap(shiftedBox, titleBlock, 20)) {
          shiftY = snap10(shiftY + (titleBlock.maxY + 30 - shiftedBox.minY));
        }
      }

      for (const sl of sb.slots) {
        results.push({
          ...sl,
          x: snap10(sl.x + shiftX),
          y: snap10(sl.y + shiftY),
        });
      }
      cursorX = snap10(cursorX + sb.width + blockGap);
    }
    // Extra +35 vertical headroom between rows so each block's dashed frame + Chinese title/subtitle never touch the row above!
    rowBottomY = snap10(rowBottomY + row.height + blockGap + 35);
  }

  return results;
}

// ---------------------------------------------------------------------------
// Pre-Write Virtual Draft-Judge Scoring, Micro-Block Builder & Live Alerts
// ---------------------------------------------------------------------------

function buildDraftWiringGuide(
  prior: DraftLayoutPrior,
  built: DraftBuiltTensors,
  slots: readonly DraftPlannedSlot[],
): DraftWiringGuide {
  const slotByRef = new Map(slots.map((s) => [s.ref.toUpperCase(), s]));
  const netPriorByName = new Map(prior.nets.map((n) => [n.net, n]));

  const powerFlags: DraftWiringGuide['power_flags'] = [];
  const directWires: DraftWiringGuide['direct_wires'] = [];
  const netPorts: DraftWiringGuide['net_ports'] = [];

  for (const net of built.nets) {
    const pinStrings = net.pinRefs.map(({ ci, pinNum }) => `${built.comps[ci].ref}.${pinNum}`);
    if (pinStrings.length === 0) continue;

    if (net.isPower || net.isGnd || net.isNegRail) {
      const ptsPwr = net.compIndices
        .map((ci) => slotByRef.get(built.comps[ci].ref.toUpperCase()))
        .filter((s): s is DraftPlannedSlot => Boolean(s));
      const pwrBlockSpan = new Set(ptsPwr.map((p) => p.block_id)).size;

      // Local series/filter midpoint node (e.g. FB1.2 -> L2.1 `AVDD_5V_MID`, or 2-pin local intermediate power node):
      // connect directly with a physical wire instead of splitting into isolated power flags!
      if (!net.isGnd && isLocalSeriesRailNet(net.name) && net.compIndices.length <= 3 && pwrBlockSpan <= 1) {
        directWires.push({ net: net.name, pins: pinStrings, confidence: 0.95 });
        continue;
      }

      // Single-block local power/filter chain (e.g. L2 -> C9..C11 -> TP4 or U1.5 / R2.2 / C1.1):
      // advise continuous rail wire with a single power symbol at the outer end instead of scattering flags!
      if (!net.isGnd && net.compIndices.length >= 2 && net.compIndices.length <= 6 && pwrBlockSpan <= 1) {
        powerFlags.push({
          net: net.name,
          pins: pinStrings,
          chain_wire: true,
          hint: '同子块功率/滤波链优先连成一根连续干线（合并传进 flags.pins 或物理直连），仅在干线外端挂 1 个电源符号',
        });
        continue;
      }

      powerFlags.push({ net: net.name, pins: pinStrings });
      continue;
    }

    const np = netPriorByName.get(net.name);
    const conf = np?.confidence ?? 0.7;

    // Single-pin external net on this page MUST be a NetPort (cross-page signal).
    // NOTE: Check `pinStrings.length <= 1` (NOT `net.compIndices.length <= 1`), so a 2-pin self-loop
    // on the same IC (e.g. `DIV2_FB = U2.2, U2.6`) is not misclassified as a 1-pin external port!
    if (pinStrings.length <= 1) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: 1,
        reason: '跨页/单端外部信号',
      });
      continue;
    }

    // Same-IC multi-pin net: direct wire if all pins share the SAME side (short U-loop like DIV2_FB),
    // NetPort if pins jump across opposite sides of the IC (avoids routing around the whole IC body).
    if (net.compIndices.length === 1 && pinStrings.length >= 2) {
      const comp = built.comps[net.compIndices[0]];
      const sides = new Set(
        net.pinRefs
          .map(({ pinNum }) => comp.pins.find((p) => p.number === pinNum)?.libSide)
          .filter((s): s is AttachSide => Boolean(s)),
      );
      if (sides.size >= 2) {
        netPorts.push({
          net: net.name,
          pins: pinStrings,
          confidence: 0.95,
          reason: '同 IC 跨两侧互连，用 NetPort 避免绕芯片外框长线',
        });
      } else {
        directWires.push({ net: net.name, pins: pinStrings, confidence: 0.95 });
      }
      continue;
    }

    // Check physical Manhattan distance between planned slots on this net
    const pts = net.compIndices
      .map((ci) => slotByRef.get(built.comps[ci].ref.toUpperCase()))
      .filter((s): s is DraftPlannedSlot => Boolean(s));
    let maxSpan = 0;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        maxSpan = Math.max(maxSpan, Math.abs(pts[i].x - pts[j].x) + Math.abs(pts[i].y - pts[j].y));
      }
    }
    const blockSpan = new Set(pts.map((p) => p.block_id)).size;

    // Inter-block signals ALWAYS use NetPorts (prevents long cross-block spaghetti wires, avoids bare
    // wire net labels overlapping nearby parts, and keeps every logical block independently reflowable!).
    // Within the SAME logical block, 2-4 component subcircuit nets ALWAYS use clean direct wires
    // (unless spanning an extreme distance >= 650 units inside a giant block).
    const preferPort =
      blockSpan > 1 ||
      net.compIndices.length >= 5 ||
      (np?.policy === 'net_label' && maxSpan >= 650);

    if (preferPort) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: conf,
        reason:
          blockSpan > 1
            ? '跨逻辑块信号统一用 NetPort 端口互联（防长线压字且保持各块独立可重排）'
            : '高扇出总线信号',
      });
    } else {
      directWires.push({ net: net.name, pins: pinStrings, confidence: conf });
    }
  }

  return {
    power_flags: powerFlags,
    direct_wires: directWires,
    net_ports: netPorts,
  };
}

function buildVirtualJudgePageInput(
  slots: readonly DraftPlannedSlot[],
  built: DraftBuiltTensors,
  geomByRef: ReadonlyMap<string, SymbolGeometry> | undefined,
  wiringGuide: DraftWiringGuide,
): DraftJudgePageInput {
  const compByRef = new Map(built.comps.map((c) => [c.ref.toUpperCase(), c]));
  const pinWorldByKey = new Map<string, { x: number; y: number; rotation: number }>();

  const components: DraftJudgeComponentInput[] = [];
  for (const s of slots) {
    const ic = compByRef.get(s.ref.toUpperCase());
    const geom = geomByRef?.get(s.ref);
    const bodyBox = geom
      ? transformLocalBBox(geom.bodyBBox, s.x, s.y, s.rotation, false)
      : bboxForPlacedSymbol(s.x, s.y, s.rotation, undefined, 40, 30);
    const fullBox = bboxForPlacedSymbol(s.x, s.y, s.rotation, geom);

    const pins: DraftJudgePinInput[] = [];
    if (geom && geom.pins.length > 0) {
      for (const gp of geom.pins) {
        const pt = transformLocalPoint(gp.x, gp.y, s.x, s.y, s.rotation, false);
        const wRot = normalizeRotation90(gp.rotation + s.rotation);
        const matched = ic?.pins.find((p) => p.number.toUpperCase() === gp.pinNumber.toUpperCase());
        pins.push({
          designator: s.ref,
          pinNumber: gp.pinNumber,
          pinName: gp.pinName,
          x: pt.x,
          y: pt.y,
          rotation: wRot,
          ...(matched?.netName ? { netName: matched.netName } : {}),
          ...(matched?.elecType ? { elecType: matched.elecType } : {}),
        });
        pinWorldByKey.set(`${s.ref.toUpperCase()}.${gp.pinNumber.toUpperCase()}`, {
          x: pt.x,
          y: pt.y,
          rotation: wRot,
        });
      }
    } else if (ic) {
      const coords = getLocalPinCoords2Pin(ic);
      for (let pi = 0; pi < ic.pins.length; pi++) {
        const sp = ic.pins[pi];
        const lx = coords ? coords[pi].x : sp.libSide === 'L' ? -20 : sp.libSide === 'R' ? 20 : 0;
        const ly = coords ? coords[pi].y : sp.libSide === 'T' ? 20 : sp.libSide === 'B' ? -20 : 0;
        const pt = transformLocalPoint(lx, ly, s.x, s.y, s.rotation, false);
        const baseRot = sp.libSide === 'L' ? 180 : sp.libSide === 'R' ? 0 : sp.libSide === 'T' ? 90 : 270;
        const wRot = normalizeRotation90(baseRot + s.rotation);
        pins.push({
          designator: s.ref,
          pinNumber: sp.number,
          x: pt.x,
          y: pt.y,
          rotation: wRot,
          ...(sp.netName ? { netName: sp.netName } : {}),
          elecType: sp.elecType,
        });
        pinWorldByKey.set(`${s.ref.toUpperCase()}.${sp.number.toUpperCase()}`, {
          x: pt.x,
          y: pt.y,
          rotation: wRot,
        });
      }
    }

    components.push({
      ref: s.ref,
      value: ic?.value,
      libId: ic?.libId,
      x: s.x,
      y: s.y,
      bodyBBox: bodyBox,
      fullBBox: fullBox,
      pins,
    });
  }

  const wires: Array<{ net?: string; segments: Array<[Point2D, Point2D]> }> = [];
  const flagsAndPorts: DraftJudgeFlagPortInput[] = [];
  const netPins = new Map<string, Array<{ designator: string; pin: string }>>();

  for (const net of built.nets) {
    netPins.set(
      net.name,
      net.pinRefs.map(({ ci, pinNum }) => ({ designator: built.comps[ci].ref, pin: pinNum })),
    );
  }

  // Virtual Manhattan L-wires for direct_wire nets
  for (const dw of wiringGuide.direct_wires) {
    const pts = dw.pins
      .map((ps) => pinWorldByKey.get(ps.toUpperCase()))
      .filter((p): p is { x: number; y: number; rotation: number } => Boolean(p));
    if (pts.length < 2) continue;
    const segs: Array<[Point2D, Point2D]> = [];
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (Math.abs(a.x - b.x) < 0.5 || Math.abs(a.y - b.y) < 0.5) {
        segs.push([{ x: a.x, y: a.y }, { x: b.x, y: b.y }]);
      } else {
        const mid: Point2D = { x: b.x, y: a.y };
        segs.push([{ x: a.x, y: a.y }, mid], [mid, { x: b.x, y: b.y }]);
      }
    }
    if (segs.length > 0) wires.push({ net: dw.net, segments: segs });
  }

  // Virtual upright Power flags (rot=0 -> UP) and downward GND flags (rot=0 -> DOWN)
  for (const pf of wiringGuide.power_flags) {
    const cls = classifySchNet(pf.net);
    const isGnd = cls.isGnd || cls.isNegRail;
    for (const ps of pf.pins) {
      const pt = pinWorldByKey.get(ps.toUpperCase());
      if (!pt) continue;
      const v = dirVectorFromRotation(pt.rotation);
      const stubX = pt.x + v.dx * 20;
      const stubY = pt.y + v.dy * 20;
      const fx = stubX;
      const fy = Math.abs(v.dy) > 0.5 ? stubY : stubY + (isGnd ? -20 : 20);
      wires.push({
        net: pf.net,
        segments:
          fx === stubX && fy === stubY
            ? [[{ x: pt.x, y: pt.y }, { x: fx, y: fy }]]
            : [
                [{ x: pt.x, y: pt.y }, { x: stubX, y: stubY }],
                [{ x: stubX, y: stubY }, { x: fx, y: fy }],
              ],
      });
      flagsAndPorts.push({
        kind: 'netflag',
        net: pf.net,
        x: fx,
        y: fy,
        rotation: 0,
        componentName: isGnd ? 'GND' : 'VCC',
      });
    }
  }

  // Virtual NetPorts for cross-block / external nets
  for (const np of wiringGuide.net_ports) {
    for (const ps of np.pins) {
      const pt = pinWorldByKey.get(ps.toUpperCase());
      if (!pt) continue;
      const v = dirVectorFromRotation(pt.rotation);
      const px = pt.x + v.dx * 30;
      const py = pt.y + v.dy * 30;
      wires.push({ net: np.net, segments: [[{ x: pt.x, y: pt.y }, { x: px, y: py }]] });
      flagsAndPorts.push({
        kind: 'netport',
        net: np.net,
        x: px,
        y: py,
        rotation: pt.rotation,
      });
    }
  }

  return { components, wires, flagsAndPorts, netPins };
}

function splitIntoMicroBlocks(
  prior: DraftLayoutPrior,
  slots: readonly DraftPlannedSlot[],
  maxMicroBlockSize = 8,
  nets?: readonly DraftNetInput[],
): DraftMicroBlockPlan[] {
  const cap = Math.max(2, Math.min(12, maxMicroBlockSize));
  const CHANNEL_ATOMIC_CAP = 14;
  const slotByRef = new Map(slots.map((s) => [s.ref, s]));
  const compByRef = new Map(prior.components.map((c) => [c.ref, c]));
  const microBlocks: DraftMicroBlockPlan[] = [];
  let mbSeq = 1;

  // Build ref -> connected non-power/gnd neighbor refs map so parallel channel passives
  // (e.g. 7 segment current-limiting resistors R11..R17 bridging U13 <-> DS1) stay atomic!
  const sigNeighborsByRef = new Map<string, Set<string>>();
  if (nets && nets.length > 0) {
    for (const n of nets) {
      const cls = classifySchNet(n.name);
      if (cls.isPower || cls.isGnd) continue;
      const netRefs = Array.from(
        new Set(
          (n.pins ?? [])
            .map((p) => String(p).split('.')[0]?.trim().toUpperCase())
            .filter(Boolean),
        ),
      );
      if (netRefs.length < 2 || netRefs.length > 8) continue;
      for (const r of netRefs) {
        let set = sigNeighborsByRef.get(r);
        if (!set) {
          set = new Set();
          sigNeighborsByRef.set(r, set);
        }
        for (const o of netRefs) {
          if (o !== r) set.add(o);
        }
      }
    }
  }

  for (const blk of prior.blocks) {
    const blkSlots = blk.refs.map((r) => slotByRef.get(r)).filter((s): s is DraftPlannedSlot => Boolean(s));
    if (blkSlots.length === 0) continue;

    const anchorSlot =
      blkSlots.find((s) => s.role === 'anchor') ??
      blkSlots.find((s) => s.role === 'series_rail_top') ??
      blkSlots[0];
    const anchorRef = anchorSlot.ref;

    // Cohesive functional channel rule: keep an entire logical channel (e.g. CD4511 + 7-seg display +
    // 7 segment resistors + 1 decoupling cap = 10 parts, up to 14 parts) in ONE micro-block so a
    // single signal/display channel is NEVER split in half with deferred_nets!
    const anchorCount = blkSlots.filter((s) => s.role === 'anchor' || s.role === 'downstream_ic').length;
    const isCohesiveChannel =
      blkSlots.length <= cap ||
      (blkSlots.length <= CHANNEL_ATOMIC_CAP && anchorCount <= 3);
    if (isCohesiveChannel) {
      const mbId = mbSeq++;
      for (const s of blkSlots) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label:
          blkSlots.length === 1
            ? `${anchorRef}`
            : `${anchorRef} 完整功能通道 (${blkSlots.length}颗)`,
        anchor: anchorRef,
        refs: blkSlots.map((s) => s.ref),
        placements: blkSlots,
      });
      continue;
    }

    // Large logical block (e.g. MCU + 18 passives): separate anchor+core, sub-anchors (e.g. XTAL+load caps),
    // atomic parallel channel bridges (e.g. R11..R17 connecting U13 <-> DS1), remaining signal clusters,
    // and decoupling bank so related parts never split across micro-blocks!
    const primaryAnchors = blkSlots.filter((s) => s.role === 'anchor');
    const subAnchors = blkSlots.filter((s) => s.role === 'downstream_ic');
    const decouples = blkSlots.filter((s) => s.role === 'shunt_decouple');
    const subAnchorRefSet = new Set(subAnchors.map((s) => s.ref));
    const blkRefUpSet = new Set(blkSlots.map((s) => s.ref.toUpperCase()));
    const anchorUpSet = new Set([...primaryAnchors, ...subAnchors].map((s) => s.ref.toUpperCase()));

    // Cohesive sub-anchor groups (e.g. Y1 crystal + C16 + C17 load caps, OR DS1 + R11..R17 segment bank!)
    const subAnchorGroups: DraftPlannedSlot[][] = [];
    const consumedBySub = new Set<DraftPlannedSlot>();
    for (const sa of subAnchors) {
      const saUp = sa.ref.toUpperCase();
      const children = blkSlots.filter((s) => {
        if (s === sa || decouples.includes(s) || primaryAnchors.includes(s) || subAnchors.includes(s)) return false;
        if (s.anchor_ref === sa.ref) return true;
        // Also pull in 2-pin passives bridging between primaryAnchor and this sub-anchor (e.g. R11..R17 between U13 & DS1)
        const neigh = sigNeighborsByRef.get(s.ref.toUpperCase());
        return Boolean(neigh && neigh.has(saUp) && Array.from(neigh).some((n) => n !== saUp && blkRefUpSet.has(n)));
      });
      if (children.length > 0) {
        const grp = [sa, ...children];
        subAnchorGroups.push(grp);
        for (const item of grp) consumedBySub.add(item);
      }
    }

    // Detect parallel bridge buses among remaining non-decouple satellites (2+ passives sharing the same anchor-pair)
    const remainingPool = blkSlots.filter(
      (s) =>
        !primaryAnchors.includes(s) &&
        !decouples.includes(s) &&
        !consumedBySub.has(s) &&
        (!s.anchor_ref || !subAnchorRefSet.has(s.anchor_ref)),
    );
    const parallelSignatureGroups = new Map<string, DraftPlannedSlot[]>();
    const ungroupedCoreSats: DraftPlannedSlot[] = [];
    for (const s of remainingPool) {
      const neigh = sigNeighborsByRef.get(s.ref.toUpperCase());
      const anchorHits = neigh ? Array.from(neigh).filter((n) => anchorUpSet.has(n)).sort() : [];
      if (anchorHits.length >= 2) {
        const sig = anchorHits.join('::');
        const arr = parallelSignatureGroups.get(sig) ?? [];
        arr.push(s);
        parallelSignatureGroups.set(sig, arr);
      } else {
        ungroupedCoreSats.push(s);
      }
    }
    const atomicParallelGroups: DraftPlannedSlot[][] = [];
    for (const grp of parallelSignatureGroups.values()) {
      if (grp.length >= 2) {
        atomicParallelGroups.push(grp);
      } else {
        ungroupedCoreSats.push(...grp);
      }
    }

    // Sub-block 1: Primary anchor + direct core satellites up to cap (plus fitting atomic parallel groups intact)
    const firstChunk: DraftPlannedSlot[] = [...primaryAnchors];
    const remainingSigs: DraftPlannedSlot[] = [];
    for (const grp of atomicParallelGroups) {
      if (firstChunk.length + grp.length <= CHANNEL_ATOMIC_CAP) {
        firstChunk.push(...grp);
      } else {
        subAnchorGroups.push(grp);
      }
    }
    for (const s of ungroupedCoreSats) {
      if (firstChunk.length < cap) firstChunk.push(s);
      else remainingSigs.push(s);
    }
    if (firstChunk.length > 0) {
      const mbId = mbSeq++;
      for (const s of firstChunk) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} 核心与主外围 (${firstChunk.length}颗)`,
        anchor: anchorRef,
        refs: firstChunk.map((s) => s.ref),
        placements: firstChunk,
      });
    }

    // Cohesive sub-anchor / parallel-channel micro-blocks (keep atomic up to CHANNEL_ATOMIC_CAP!)
    for (const grp of subAnchorGroups) {
      const step = grp.length <= CHANNEL_ATOMIC_CAP ? grp.length : cap;
      for (let i = 0; i < grp.length; i += step) {
        const chunk = grp.slice(i, i + step);
        const mbId = mbSeq++;
        for (const s of chunk) s.micro_block_id = mbId;
        const saRef = grp[0].ref;
        const isXtal = compByRef.get(saRef)?.category === 'XTAL';
        microBlocks.push({
          micro_block_id: mbId,
          logical_block_id: blk.block_id,
          label: `${anchorRef} ${isXtal ? `${saRef} 晶振支路` : `${saRef} 功能通道`} (${chunk.length}颗)`,
          anchor: saRef,
          refs: chunk.map((s) => s.ref),
          placements: chunk,
        });
      }
    }

    // Signal satellite sub-blocks grouped by spatial proximity (left->right, top->bottom)
    remainingSigs.sort((a, b) => a.x - b.x || b.y - a.y || a.ref.localeCompare(b.ref));
    for (let i = 0; i < remainingSigs.length; i += cap) {
      const chunk = remainingSigs.slice(i, i + cap);
      const mbId = mbSeq++;
      for (const s of chunk) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} 外围支路 ${Math.floor(i / cap) + 1} (${chunk.length}颗)`,
        anchor: anchorRef,
        refs: chunk.map((s) => s.ref),
        placements: chunk,
      });
    }

    // Decoupling bank sub-blocks (ordered row-by-row top->bottom, then left->right!)
    decouples.sort((a, b) => b.y - a.y || a.x - b.x || a.ref.localeCompare(b.ref));
    for (let i = 0; i < decouples.length; i += cap) {
      const chunk = decouples.slice(i, i + cap);
      const mbId = mbSeq++;
      for (const s of chunk) s.micro_block_id = mbId;
      const catHint = compByRef.get(chunk[0].ref)?.category === 'C' ? '退耦电容阵列' : '电源旁路阵列';
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label: `${anchorRef} ${catHint}${decouples.length > cap ? ` ${Math.floor(i / cap) + 1}` : ''} (${chunk.length}颗)`,
        anchor: anchorRef,
        refs: chunk.map((s) => s.ref),
        placements: chunk,
      });
    }
  }

  return microBlocks;
}

/**
 * Full pre-write SCH compiler: runs `Draft` (`SchLayoutGPS v3`) to get functional blocks,
 * Weave patterns, G5 polarity-verified poses, and wiring policies; generates 2-3 corridor
 * layout candidates; evaluates & locally refines them in memory with virtual `Draft-Judge`
 * (`SchCriticGNN v3`, ~2ms/eval) BEFORE touching the EasyEDA canvas!
 */
export async function compileDraftBlueprintWithJudge(params: {
  components: readonly DraftComponentInput[];
  nets?: readonly DraftNetInput[];
  safeArea: SheetSafeArea;
  existingObstacles: readonly PlacedObstacle[];
  startHint?: { x?: number; y?: number };
  geomByRef?: ReadonlyMap<string, SymbolGeometry>;
  registry?: NeuralModelRegistry;
  maxMicroBlockSize?: number;
  enableVirtualJudge?: boolean;
}): Promise<DraftCompiledBlueprint | null> {
  const t0 = Date.now();
  const prior = await runDraftAdvisor(params.components, params.nets, { registry: params.registry });
  if (!prior) return null;

  const built = buildDraftTensors(params.components, params.nets);
  const hasDecoupleCaps = prior.components.some((c) => c.weave_role === 'shunt_decouple');

  const variants: Array<{ name: string; opts: OrthogonalSlotPlannerOptions }> = [
    {
      name: 'standard_beside',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.0,
        decouplePlacement: 'beside_pin',
      },
    },
    {
      name: 'wide_corridor',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.25,
        decouplePlacement: hasDecoupleCaps ? 'beside_pin' : 'below_bank',
      },
    },
  ];
  if (hasDecoupleCaps) {
    variants.push({
      name: 'decouple_below_bank',
      opts: {
        components: params.components,
        nets: params.nets,
        corridorScale: 1.05,
        decouplePlacement: 'below_bank',
      },
    });
  }

  let bestSlots = planOrthogonalSlotsFromDraft(
    prior,
    params.safeArea,
    params.existingObstacles,
    params.startHint,
    params.geomByRef,
    variants[0].opts,
  );
  let bestVariant = variants[0].name;
  let bestGuide = buildDraftWiringGuide(prior, built, bestSlots);
  let bestJudge: DraftJudgeReport | null = null;
  let candidatesEvaluated = 0;
  let refinementsAccepted = 0;

  const wantJudge = params.enableVirtualJudge !== false && built.nComps >= 2 && built.nNets >= 1;
  if (wantJudge) {
    for (let vi = 0; vi < variants.length; vi++) {
      const v = variants[vi];
      const candSlots =
        vi === 0
          ? bestSlots
          : planOrthogonalSlotsFromDraft(
              prior,
              params.safeArea,
              params.existingObstacles,
              params.startHint,
              params.geomByRef,
              v.opts,
            );
      const candGuide = vi === 0 ? bestGuide : buildDraftWiringGuide(prior, built, candSlots);
      const vPage = buildVirtualJudgePageInput(candSlots, built, params.geomByRef, candGuide);
      const judge = await runDraftJudgeAdvisor(vPage, { topK: 5, registry: params.registry });
      if (!judge) break; // ORT / Draft-Judge unavailable -> cleanly skip virtual scoring
      candidatesEvaluated++;
      if (!bestJudge || judge.readability_score > bestJudge.readability_score + 0.01) {
        bestJudge = judge;
        bestSlots = candSlots;
        bestGuide = candGuide;
        bestVariant = v.name;
      }
    }

    // Bounded in-memory local refinement (max 6 moves, inspired by sch_compiler.py Slot 6)
    if (bestJudge && bestSlots.length >= 3) {
      const area = params.safeArea.recommended_main_area ?? params.safeArea.drawable_bbox ?? {
        minX: 40,
        minY: 215,
        maxX: 1130,
        maxY: 785,
      };
      const titleBlock = params.safeArea.show_title_block === false ? undefined : params.safeArea.title_block_bbox;
      const existingBoxes = params.existingObstacles.map((o) => o.fullBBox);
      const boxesOverlap = (a: BBox, b: BBox, pad: number) =>
        a.minX - pad < b.maxX && a.maxX + pad > b.minX && a.minY - pad < b.maxY && a.maxY + pad > b.minY;

      const isCollisionFree = (candSlots: readonly DraftPlannedSlot[], moveIdx: number): boolean => {
        const s = candSlots[moveIdx];
        const box = bboxForPlacedSymbol(s.x, s.y, s.rotation, params.geomByRef?.get(s.ref));
        if (
          box.minX < area.minX + 10 ||
          box.maxX > area.maxX - 10 ||
          box.minY < area.minY + 10 ||
          box.maxY > area.maxY - 10
        ) {
          return false;
        }
        if (titleBlock && boxesOverlap(box, titleBlock, 20)) return false;
        if (existingBoxes.some((eb) => boxesOverlap(box, eb, 25))) return false;
        for (let j = 0; j < candSlots.length; j++) {
          if (j === moveIdx) continue;
          const o = candSlots[j];
          const ob = bboxForPlacedSymbol(o.x, o.y, o.rotation, params.geomByRef?.get(o.ref));
          if (boxesOverlap(box, ob, 25)) return false;
        }
        return true;
      };

      const maxMoves = 6;
      for (let step = 0; step < maxMoves; step++) {
        const worst = bestJudge.top_k_worst.find((w) => w.defect_score >= 0.45);
        if (!worst) break;
        const moveIdx = bestSlots.findIndex((s) => s.ref.toUpperCase() === worst.ref.toUpperCase());
        if (moveIdx < 0) break;

        const orig = bestSlots[moveIdx];
        const nudges: Array<{ dx: number; dy: number }> =
          worst.primary_defect === 'signal_backflow'
            ? [
                { dx: 60, dy: 0 },
                { dx: -60, dy: 0 },
              ]
            : [
                { dx: 0, dy: -40 },
                { dx: 0, dy: 40 },
                { dx: 40, dy: 0 },
                { dx: -40, dy: 0 },
              ];

        let improved = false;
        for (const { dx, dy } of nudges) {
          const candSlots = bestSlots.map((s, idx) =>
            idx === moveIdx ? { ...s, x: Math.round((orig.x + dx) / 10) * 10, y: Math.round((orig.y + dy) / 10) * 10 } : s,
          );
          if (!isCollisionFree(candSlots, moveIdx)) continue;
          const vPage = buildVirtualJudgePageInput(candSlots, built, params.geomByRef, bestGuide);
          const candJudge = await runDraftJudgeAdvisor(vPage, { topK: 5, registry: params.registry });
          if (candJudge && candJudge.readability_score > bestJudge.readability_score + 0.02) {
            bestJudge = candJudge;
            bestSlots = candSlots;
            refinementsAccepted++;
            improved = true;
            break;
          }
        }
        if (!improved) break;
      }
    }
  }

  const microBlocks = splitIntoMicroBlocks(prior, bestSlots, params.maxMicroBlockSize ?? 8, params.nets);
  const residualAlerts = bestJudge ? translateDraftJudgeAlerts(bestJudge, undefined, 0.62) : [];

  return {
    model: bestJudge ? 'Draft+Draft-Judge' : 'Draft',
    version: prior.version,
    provider: prior.provider,
    latency_ms: Math.max(prior.latency_ms, Date.now() - t0),
    micro_blocks: microBlocks,
    suggested_slots: bestSlots,
    wiring_guide: bestGuide,
    ...(bestJudge
      ? {
          virtual_judge: {
            readability_score: bestJudge.readability_score,
            readability_index: bestJudge.readability_index,
            candidates_evaluated: candidatesEvaluated,
            selected_variant: bestVariant,
            refinements_accepted: refinementsAccepted,
            residual_alerts: residualAlerts,
          },
        }
      : {}),
    prior,
  };
}

// ---------------------------------------------------------------------------
// Draft-Judge (`SchCriticGNN v3`) Input/Output Contracts & Builder
// ---------------------------------------------------------------------------

export interface DraftJudgePinInput {
  designator: string;
  pinNumber: string;
  pinName?: string;
  /** EasyEDA schematic world coordinates (10-mil, +Y up) */
  x: number;
  y: number;
  /** Outward pin angle in EasyEDA (0=R, 90=U, 180=L, 270=D) */
  rotation: number;
  netName?: string;
  elecType?: string;
}

export interface DraftJudgeComponentInput {
  ref: string;
  value?: string;
  libId?: string;
  /** EasyEDA schematic world coordinates (10-mil, +Y up) */
  x: number;
  y: number;
  bodyBBox: BBox;
  fullBBox: BBox;
  refTextBBox?: BBox;
  valTextBBox?: BBox;
  pins: DraftJudgePinInput[];
}

export interface DraftJudgeFlagPortInput {
  kind: 'netflag' | 'netport' | 'other';
  net: string;
  x: number;
  y: number;
  /** EasyEDA stored CCW rotation */
  rotation: number;
  componentName?: string;
  textBBox?: BBox;
}

export interface DraftJudgePageInput {
  components: readonly DraftJudgeComponentInput[];
  wires: ReadonlyArray<{ net?: string; segments: ReadonlyArray<[Point2D, Point2D]> }>;
  flagsAndPorts?: readonly DraftJudgeFlagPortInput[];
  standaloneLabels?: ReadonlyArray<{ x: number; y: number; text: string; bbox?: BBox }>;
  /** Optional explicit net -> [{ref, pin}] map (e.g. from parsed netlist) */
  netPins?: ReadonlyMap<string, ReadonlyArray<{ designator: string; pin: string }>>;
}

export interface DraftJudgeWorstComponent {
  ref: string;
  defect_score: number;
  primary_defect: CriticDefectMode;
  defect_probs: Record<CriticDefectMode, number>;
  /** Optional objective geometric evidence explaining why this defect was flagged */
  evidence?: string;
}

export interface DraftJudgeReport {
  model: 'Draft-Judge';
  model_id: 'draft_judge';
  version: string;
  provider: string;
  latency_ms: number;
  component_count: number;
  /** Raw scalar aesthetic readability score from SchCriticGNN v3 (higher = more readable) */
  readability_score: number;
  /** Monotonic 0..100 readability index for human display: `round(sigmoid(score) * 100)` */
  readability_index: number;
  top_k_worst: DraftJudgeWorstComponent[];
  defect_summary: Record<CriticDefectMode, number>;
}

function qMm(v: number): number {
  return Math.round(v * 20); // 0.05 mm quantum (exact match with `sch_critic_dataset.py::_q`)
}

function boxOverlapMm(a: [number, number, number, number], b: [number, number, number, number], shrink = 0.2): boolean {
  return a[0] + shrink < b[2] && a[2] - shrink > b[0] && a[1] + shrink < b[3] && a[3] - shrink > b[1];
}

function segHitsBoxMm(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  box: [number, number, number, number],
  inset = 0.4,
): boolean {
  const bx0 = box[0] + inset;
  const by0 = box[1] + inset;
  const bx1 = box[2] - inset;
  const by1 = box[3] - inset;
  if (bx0 >= bx1 || by0 >= by1) return false;
  if (Math.abs(y1 - y2) < 0.05) {
    return by0 < y1 && y1 < by1 && Math.min(x1, x2) < bx1 && Math.max(x1, x2) > bx0;
  }
  if (Math.abs(x1 - x2) < 0.05) {
    return bx0 < x1 && x1 < bx1 && Math.min(y1, y2) < by1 && Math.max(y1, y2) > by0;
  }
  const sx0 = Math.min(x1, x2), sx1 = Math.max(x1, x2);
  const sy0 = Math.min(y1, y2), sy1 = Math.max(y1, y2);
  return sx0 < bx1 && sx1 > bx0 && sy0 < by1 && sy1 > by0;
}

function edaBoxToYDownMm(b: BBox): [number, number, number, number] {
  return [b.minX * EDA_UNIT_TO_MM, -b.maxY * EDA_UNIT_TO_MM, b.maxX * EDA_UNIT_TO_MM, -b.minY * EDA_UNIT_TO_MM];
}

function medianOf(nums: number[]): number {
  if (!nums.length) return 0;
  const s = nums.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : 0.5 * (s[m - 1] + s[m]);
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/** Deterministic Train-Serve bit-aligned `(refTextBox, valTextBox)` matching `oxme v4_sch_features.py`. */
function canonicalComponentTextBBoxesV4(
  bodyBox: [number, number, number, number],
  ref: string,
  value: string,
  pins: ReadonlyArray<{ xMm: number; yMm: number }>,
): [[number, number, number, number], [number, number, number, number]] {
  const [bx0, by0, bx1, by1] = bodyBox;
  const cx = 0.5 * (bx0 + bx1);
  const cy = 0.5 * (by0 + by1);
  const is2PinVert =
    pins.length === 2 &&
    Math.abs(pins[1].yMm - pins[0].yMm) > Math.abs(pins[1].xMm - pins[0].xMm);
  const h = CANON_REF_VAL_H_MM;
  const rTxt = (ref || 'U1').trim() || 'U1';
  const vTxt = (value || 'VAL').trim() || 'VAL';
  const rw = Math.max(CANON_REF_VAL_MIN_W_MM, rTxt.length * CANON_REF_VAL_CHAR_W_MM);
  const vw = Math.max(CANON_REF_VAL_MIN_W_MM, vTxt.length * CANON_REF_VAL_CHAR_W_MM);

  if (is2PinVert) {
    const x0 = bx1 + CANON_VERT_2PIN_PAD_X_MM;
    const ryc = cy - CANON_VERT_2PIN_HALF_DY_MM;
    const vyc = cy + CANON_VERT_2PIN_HALF_DY_MM;
    return [
      [round3(x0), round3(ryc - 0.5 * h), round3(x0 + rw), round3(ryc + 0.5 * h)],
      [round3(x0), round3(vyc - 0.5 * h), round3(x0 + vw), round3(vyc + 0.5 * h)],
    ];
  }
  const ryc = by0 - 0.5 * h - CANON_HORIZ_PAD_Y_MM;
  const vyc = by1 + 0.5 * h + CANON_HORIZ_PAD_Y_MM;
  return [
    [round3(cx - 0.5 * rw), round3(ryc - 0.5 * h), round3(cx + 0.5 * rw), round3(ryc + 0.5 * h)],
    [round3(cx - 0.5 * vw), round3(vyc - 0.5 * h), round3(cx + 0.5 * vw), round3(vyc + 0.5 * h)],
  ];
}

function canonicalPowerFlagTextBBoxV4(
  xMm: number,
  yMm: number,
  dirDx: number,
  dirDy: number,
  netName: string,
): [number, number, number, number] {
  const hasDir = Math.abs(dirDx) > 0.1 || Math.abs(dirDy) > 0.1;
  const tx = hasDir ? xMm + dirDx * CANON_PWR_FLAG_OFFSET_MM : xMm;
  const ty = hasDir ? yMm + dirDy * CANON_PWR_FLAG_OFFSET_MM : yMm - CANON_PWR_FLAG_OFFSET_MM;
  const w = estimatePowerFlagWidthMm(netName || 'PWR');
  const hh = 0.5 * CANON_PWR_FLAG_H_MM;
  return [round3(tx - 0.5 * w), round3(ty - hh), round3(tx + 0.5 * w), round3(ty + hh)];
}

function canonicalLabelTextBBoxV4(
  xMm: number,
  yMm: number,
  text: string,
  rotDeg = 0,
): [number, number, number, number] {
  const w = text.trim() ? estimateSignalLabelWidthMm(text) : CANON_SIG_LABEL_MIN_W_MM;
  const rot = ((rotDeg % 360) + 360) % 360;
  const hh = 0.5 * CANON_SIG_LABEL_H_MM;
  if (rot >= 135 && rot < 225) {
    return [round3(xMm - w), round3(yMm - hh), round3(xMm), round3(yMm + hh)];
  }
  if (rot >= 45 && rot < 135) {
    return [round3(xMm - hh), round3(yMm - w), round3(xMm + hh), round3(yMm)];
  }
  if (rot >= 225 && rot < 315) {
    return [round3(xMm - hh), round3(yMm), round3(xMm + hh), round3(yMm + w)];
  }
  return [round3(xMm), round3(yMm - hh), round3(xMm + w), round3(yMm + hh)];
}

function estimateSheetPinPitchMmV4(
  comps: ReadonlyArray<{ pins: ReadonlyArray<{ xMm: number; yMm: number }> }>,
  defaultMm = 2.54,
): number {
  const pitches: number[] = [];
  for (const c of comps) {
    if (c.pins.length < 3) continue;
    for (let i = 0; i < c.pins.length; i++) {
      let best = 1e9;
      const xi = c.pins[i].xMm;
      const yi = c.pins[i].yMm;
      for (let j = 0; j < c.pins.length; j++) {
        if (i === j) continue;
        const d = Math.hypot(c.pins[j].xMm - xi, c.pins[j].yMm - yi);
        if (d >= 0.8 && d <= 12.0 && d < best) best = d;
      }
      if (best < 12.0) pitches.push(best);
    }
  }
  if (pitches.length >= 4) {
    return Math.max(1.27, Math.min(6.0, medianOf(pitches)));
  }
  return defaultMm;
}

function sheetCenteredPinGridResidualV4(
  comps: ReadonlyArray<{ xMm: number; yMm: number; pins: ReadonlyArray<{ xMm: number; yMm: number }> }>,
  gridMm = 1.27,
): Float32Array {
  const nC = comps.length;
  const out = new Float32Array(nC);
  if (nC === 0) return out;

  const pts: Array<[number, number]> = [];
  for (const c of comps) {
    for (const p of c.pins) pts.push([p.xMm, p.yMm]);
  }
  if (pts.length === 0) {
    for (const c of comps) pts.push([c.xMm, c.yMm]);
  }

  const twoPi = 2 * Math.PI;
  let sumSinX = 0, sumCosX = 0, sumSinY = 0, sumCosY = 0;
  for (const [x, y] of pts) {
    const mx = ((x % gridMm) + gridMm) % gridMm;
    const my = ((y % gridMm) + gridMm) % gridMm;
    const ax = (twoPi * mx) / gridMm;
    const ay = (twoPi * my) / gridMm;
    sumSinX += Math.sin(ax);
    sumCosX += Math.cos(ax);
    sumSinY += Math.sin(ay);
    sumCosY += Math.cos(ay);
  }
  const ox = ((((Math.atan2(sumSinX, sumCosX) % twoPi) + twoPi) % twoPi) / twoPi) * gridMm;
  const oy = ((((Math.atan2(sumSinY, sumCosY) % twoPi) + twoPi) % twoPi) / twoPi) * gridMm;

  const raw: number[] = new Array(nC);
  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const cpts: Array<[number, number]> = c.pins.length > 0 ? c.pins.map((p) => [p.xMm, p.yMm]) : [[c.xMm, c.yMm]];
    const errs: number[] = [];
    for (const [x, y] of cpts) {
      const dx = (x - ox) / gridMm;
      const dy = (y - oy) / gridMm;
      errs.push(Math.min(1.0, Math.abs(dx - Math.round(dx)) + Math.abs(dy - Math.round(dy))));
    }
    raw[ci] = medianOf(errs);
  }
  const med = medianOf(raw);
  for (let ci = 0; ci < nC; ci++) {
    out[ci] = Math.max(0.0, Math.min(1.0, raw[ci] - med));
  }
  return out;
}

function wireSegmentCrossesBodyV4(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  bodyBox: [number, number, number, number],
  compPins: ReadonlyArray<{ xMm: number; yMm: number }>,
  pinTolMm = 0.6,
): boolean {
  for (const p of compPins) {
    if (
      (Math.abs(x1 - p.xMm) <= pinTolMm && Math.abs(y1 - p.yMm) <= pinTolMm) ||
      (Math.abs(x2 - p.xMm) <= pinTolMm && Math.abs(y2 - p.yMm) <= pinTolMm)
    ) {
      return false;
    }
  }
  const [bx0, by0, bx1, by1] = bodyBox;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= 1.2 || bh <= 1.2) return false;
  const sx = Math.min(1.0, Math.max(0.35, 0.2 * bw));
  const sy = Math.min(1.0, Math.max(0.35, 0.2 * bh));
  const ix0 = bx0 + sx, iy0 = by0 + sy, ix1 = bx1 - sx, iy1 = by1 - sy;
  if (ix1 <= ix0 || iy1 <= iy0) return false;
  if (Math.max(x1, x2) < ix0 || Math.min(x1, x2) > ix1 || Math.max(y1, y2) < iy0 || Math.min(y1, y2) > iy1) {
    return false;
  }
  let t0 = 0.0;
  let t1 = 1.0;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const pq: Array<[number, number]> = [
    [-dx, x1 - ix0],
    [dx, ix1 - x1],
    [-dy, y1 - iy0],
    [dy, iy1 - y1],
  ];
  for (const [p, q] of pq) {
    if (Math.abs(p) < 1e-9) {
      if (q < 0.0) return false;
    } else {
      const r = q / p;
      if (p < 0.0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/**
 * Build bit-aligned `Draft-Judge` (`SchCriticGNN v3`) tensors in canonical Y-down mm coordinates.
 */
export function buildDraftJudgeTensors(page: DraftJudgePageInput): {
  nComps: number;
  refs: string[];
  geomNodeFeats: Float32Array;
  geomAdj: Float32Array;
} {
  const nC = page.components.length;
  if (nC === 0) {
    return {
      nComps: 0,
      refs: [],
      geomNodeFeats: new Float32Array(CRITIC_NODE_FEAT_DIM),
      geomAdj: new Float32Array(CRITIC_NUM_RELATIONS),
    };
  }

  // Convert components & pins to canonical Y-down mm
  const pinNetLookup = new Map<string, string>();
  if (page.netPins) {
    for (const [netName, entries] of page.netPins.entries()) {
      for (const e of entries) {
        pinNetLookup.set(`${e.designator.toUpperCase()}.${e.pin.toUpperCase()}`, netName);
      }
    }
  }

  interface KPin {
    number: string;
    xMm: number;
    yMm: number;
    outDx: number;
    outDy: number; // canonical Y-down
    elecType: string;
    netName: string;
    clusterId: number;
  }
  interface KComp {
    idx: number;
    ref: string;
    value: string;
    category: SchCategory;
    xMm: number;
    yMm: number;
    bodyBox: [number, number, number, number];
    fullBox: [number, number, number, number];
    refTextBox?: [number, number, number, number];
    valTextBox?: [number, number, number, number];
    pins: KPin[];
  }

  // Flatten wire segments to canonical Y-down mm and union-find wire clusters
  const wireSegs: Array<[number, number, number, number]> = [];
  const wireSegNet: string[] = [];
  for (const w of page.wires) {
    for (const [a, b] of w.segments) {
      wireSegs.push([a.x * EDA_UNIT_TO_MM, -a.y * EDA_UNIT_TO_MM, b.x * EDA_UNIT_TO_MM, -b.y * EDA_UNIT_TO_MM]);
      wireSegNet.push((w.net ?? '').trim());
    }
  }

  // Point -> cluster union-find over wire endpoints so pins & power flags share wireClusterId
  const ptKey = (xMm: number, yMm: number) => `${qMm(xMm)},${qMm(yMm)}`;
  const ufParent = new Map<string, string>();
  const ufFind = (k: string): string => {
    let cur = k;
    while (ufParent.has(cur) && ufParent.get(cur) !== cur) cur = ufParent.get(cur)!;
    let c2 = k;
    while (ufParent.has(c2) && ufParent.get(c2) !== cur) {
      const nxt = ufParent.get(c2)!;
      ufParent.set(c2, cur);
      c2 = nxt;
    }
    return cur;
  };
  const ufUnion = (a: string, b: string) => {
    if (!ufParent.has(a)) ufParent.set(a, a);
    if (!ufParent.has(b)) ufParent.set(b, b);
    const ra = ufFind(a), rb = ufFind(b);
    if (ra !== rb) ufParent.set(rb, ra);
  };
  const endpointDegree = new Map<string, number>();
  for (const [x1, y1, x2, y2] of wireSegs) {
    const ka = ptKey(x1, y1);
    const kb = ptKey(x2, y2);
    ufUnion(ka, kb);
    endpointDegree.set(ka, (endpointDegree.get(ka) ?? 0) + 1);
    endpointDegree.set(kb, (endpointDegree.get(kb) ?? 0) + 1);
  }
  // Union T-junctions: if a wire endpoint, pin, or flag/port lies on the interior of an orthogonal wire segment, connect it!
  const pointOnSeg = (px: number, py: number, s: [number, number, number, number]): boolean => {
    const [x1, y1, x2, y2] = s;
    const tol = 0.25;
    if (Math.abs(x1 - x2) <= tol && Math.abs(px - x1) <= tol) {
      return py >= Math.min(y1, y2) - tol && py <= Math.max(y1, y2) + tol;
    }
    if (Math.abs(y1 - y2) <= tol && Math.abs(py - y1) <= tol) {
      return px >= Math.min(x1, x2) - tol && px <= Math.max(x1, x2) + tol;
    }
    return false;
  };

  const attachPointToWires = (xMm: number, yMm: number): string => {
    const k = ptKey(xMm, yMm);
    if (ufParent.has(k)) return k;
    for (const seg of wireSegs) {
      if (pointOnSeg(xMm, yMm, seg)) {
        ufUnion(k, ptKey(seg[0], seg[1]));
        break;
      }
    }
    return k;
  };

  // Pre-attach pins, flags/ports, and standalone labels to wire clusters BEFORE building clusterNetName
  for (const c of page.components) {
    for (const p of c.pins) {
      attachPointToWires(p.x * EDA_UNIT_TO_MM, -p.y * EDA_UNIT_TO_MM);
    }
  }
  const pointNetName = new Map<string, string>();
  for (const fp of page.flagsAndPorts ?? []) {
    const fxMm = fp.x * EDA_UNIT_TO_MM;
    const fyMm = -fp.y * EDA_UNIT_TO_MM;
    const k = attachPointToWires(fxMm, fyMm);
    const n = (fp.net ?? '').trim();
    if (n && !pointNetName.has(k)) pointNetName.set(k, n);
  }
  for (const lb of page.standaloneLabels ?? []) {
    const lxMm = lb.x * EDA_UNIT_TO_MM;
    const lyMm = -lb.y * EDA_UNIT_TO_MM;
    const k = attachPointToWires(lxMm, lyMm);
    const n = (lb.text ?? '').trim();
    if (n && !pointNetName.has(k)) pointNetName.set(k, n);
  }

  const rootToClusterId = new Map<string, number>();
  const clusterOfPoint = (xMm: number, yMm: number): number => {
    const k = ptKey(xMm, yMm);
    if (!ufParent.has(k)) return -1;
    const r = ufFind(k);
    if (!rootToClusterId.has(r)) rootToClusterId.set(r, rootToClusterId.size + 1);
    return rootToClusterId.get(r)!;
  };
  // Associate wire cluster -> net name from explicit wire labels AND attached flags/ports/standalone labels
  const clusterNetName = new Map<number, string>();
  for (let si = 0; si < wireSegs.length; si++) {
    if (!wireSegNet[si]) continue;
    const cid = clusterOfPoint(wireSegs[si][0], wireSegs[si][1]);
    if (cid > 0 && !clusterNetName.has(cid)) clusterNetName.set(cid, wireSegNet[si]);
  }
  for (const [k, nName] of pointNetName.entries()) {
    if (!ufParent.has(k)) continue;
    const r = ufFind(k);
    if (!rootToClusterId.has(r)) rootToClusterId.set(r, rootToClusterId.size + 1);
    const cid = rootToClusterId.get(r)!;
    if (cid > 0 && !clusterNetName.has(cid)) clusterNetName.set(cid, nName);
  }

  const comps: KComp[] = page.components.map((c, idx) => {
    const value = (c.value ?? '').trim();
    const libId = (c.libId ?? '').trim();
    const category = classifySchComponent(c.ref, value, libId, c.pins.length);
    const pins: KPin[] = c.pins.map((p) => {
      const xMm = p.x * EDA_UNIT_TO_MM;
      const yMm = -p.y * EDA_UNIT_TO_MM;
      const v = dirVectorFromRotation(p.rotation);
      const cid = clusterOfPoint(xMm, yMm);
      const pk = ptKey(xMm, yMm);
      const lookedUp = pinNetLookup.get(`${c.ref.toUpperCase()}.${p.pinNumber.toUpperCase()}`);
      const netName = (
        p.netName?.trim() ||
        lookedUp ||
        pointNetName.get(pk) ||
        (cid > 0 ? clusterNetName.get(cid) : '') ||
        ''
      ).trim();
      return {
        number: p.pinNumber,
        xMm,
        yMm,
        outDx: v.dx,
        outDy: -v.dy, // EasyEDA +Y up -> canonical +Y down
        elecType: normalizeElecType(p.elecType),
        netName,
        clusterId: cid,
      };
    });
    const bodyBox = edaBoxToYDownMm(c.bodyBBox);
    const [canonRefBox, canonValBox] = canonicalComponentTextBBoxesV4(bodyBox, c.ref, value, pins);
    return {
      idx,
      ref: c.ref,
      value,
      category,
      xMm: c.x * EDA_UNIT_TO_MM,
      yMm: -c.y * EDA_UNIT_TO_MM,
      bodyBox,
      fullBox: edaBoxToYDownMm(c.fullBBox),
      // Draft-Judge v4 (`force_all_cads=True`): unconditionally use canonical text bboxes for exact Train-Serve parity
      refTextBox: canonRefBox,
      valTextBox: canonValBox,
      pins,
    };
  });

  // Convert power flags & netports
  interface KPwr {
    xMm: number;
    yMm: number;
    dirDx: number;
    dirDy: number; // canonical Y-down: dy < 0 = UP, dy > 0 = DOWN
    isPower: boolean;
    isGnd: boolean;
    isNegRail: boolean;
    clusterId: number;
    textBox?: [number, number, number, number];
  }
  const pwrSymbols: KPwr[] = [];
  const labelNets = new Set<string>();
  const allTextBoxes: Array<{ owner: number; box: [number, number, number, number] }> = [];

  for (const c of comps) {
    if (c.refTextBox) allTextBoxes.push({ owner: c.idx, box: c.refTextBox });
    if (c.valTextBox) allTextBoxes.push({ owner: c.idx, box: c.valTextBox });
  }

  for (const fp of page.flagsAndPorts ?? []) {
    const xMm = fp.x * EDA_UNIT_TO_MM;
    const yMm = -fp.y * EDA_UNIT_TO_MM;
    const cls = classifySchNet(fp.net);
    const cid = clusterOfPoint(xMm, yMm);

    if (fp.kind === 'netflag') {
      const isGndFlag = cls.isGnd || cls.isNegRail || (fp.componentName ?? '').toLowerCase().includes('ground');
      // EasyEDA Pro verified convention:
      //   Ground flag: stored 0 -> down(270), 90 -> right(0), 180 -> up(90), 270 -> left(180) => (rot + 270) % 360
      //   Power flag:  stored 0 -> up(90), 90 -> left(180), 180 -> down(270), 270 -> right(0) => (rot + 90) % 360
      const edaOutAngle = normalizeRotation90(fp.rotation + (isGndFlag ? 270 : 90));
      const v = dirVectorFromRotation(edaOutAngle);
      const tBox = canonicalPowerFlagTextBBoxV4(xMm, yMm, v.dx, -v.dy, fp.net);
      allTextBoxes.push({ owner: -1, box: tBox });
      pwrSymbols.push({
        xMm,
        yMm,
        dirDx: v.dx,
        dirDy: -v.dy,
        isPower: cls.isPower || !isGndFlag,
        isGnd: cls.isGnd || isGndFlag,
        isNegRail: cls.isNegRail,
        clusterId: cid,
        textBox: tBox,
      });
    } else if (fp.kind === 'netport' && fp.net) {
      labelNets.add(fp.net);
      const tBox = canonicalLabelTextBBoxV4(xMm, yMm, fp.net, fp.rotation);
      allTextBoxes.push({ owner: -1, box: tBox });
    } else if (fp.textBBox) {
      allTextBoxes.push({ owner: -1, box: edaBoxToYDownMm(fp.textBBox) });
    }
  }
  for (const lb of page.standaloneLabels ?? []) {
    if (lb.text) labelNets.add(lb.text);
    const lxMm = lb.x * EDA_UNIT_TO_MM;
    const lyMm = -lb.y * EDA_UNIT_TO_MM;
    allTextBoxes.push({ owner: -1, box: canonicalLabelTextBBoxV4(lxMm, lyMm, lb.text, 0) });
  }

  // Build net summaries with inferred policy ('direct_wire' | 'net_label' | 'local_power_flag')
  interface KNet {
    name: string;
    isPower: boolean;
    isGnd: boolean;
    isNegRail: boolean;
    compIndices: number[];
    clusterIds: Set<number>;
    policy: NetConnectionPolicy;
  }
  const netByName = new Map<string, KNet>();
  for (const c of comps) {
    for (const sp of c.pins) {
      if (!sp.netName) continue;
      let kn = netByName.get(sp.netName);
      if (!kn) {
        const cls = classifySchNet(sp.netName);
        kn = {
          name: sp.netName,
          isPower: cls.isPower,
          isGnd: cls.isGnd,
          isNegRail: cls.isNegRail,
          compIndices: [],
          clusterIds: new Set(),
          policy: 'direct_wire',
        };
        netByName.set(sp.netName, kn);
      }
      if (!kn.compIndices.includes(c.idx)) kn.compIndices.push(c.idx);
      if (sp.clusterId > 0) kn.clusterIds.add(sp.clusterId);
    }
  }
  for (const kn of netByName.values()) {
    if (kn.isPower || kn.isGnd) kn.policy = 'local_power_flag';
    else if (labelNets.has(kn.name) || kn.clusterIds.size > 1) kn.policy = 'net_label';
    else kn.policy = 'direct_wire';
  }

  const compNets: KNet[][] = comps.map(() => []);
  for (const kn of netByName.values()) {
    for (const ci of kn.compIndices) compNets[ci].push(kn);
  }

  // H/V wire segments, junctions, 4-way points, crossings
  const hSegs: Array<[number, number, number, number]> = [];
  const vSegs: Array<[number, number, number, number]> = [];
  const hByY = new Map<number, Array<[number, number]>>();
  const vByX = new Map<number, Array<[number, number]>>();
  for (let si = 0; si < wireSegs.length; si++) {
    const [x1, y1, x2, y2] = wireSegs[si];
    const qx1 = qMm(x1), qy1 = qMm(y1), qx2 = qMm(x2), qy2 = qMm(y2);
    if (Math.abs(qy1 - qy2) <= 1 && Math.abs(qx1 - qx2) >= 2) {
      const ym = Math.floor((qy1 + qy2) / 2);
      const lo = Math.min(qx1, qx2), hi = Math.max(qx1, qx2);
      hSegs.push([ym, lo, hi, si]);
      const arr = hByY.get(ym) ?? [];
      arr.push([lo, hi]);
      hByY.set(ym, arr);
    } else if (Math.abs(qx1 - qx2) <= 1 && Math.abs(qy1 - qy2) >= 2) {
      const xm = Math.floor((qx1 + qx2) / 2);
      const lo = Math.min(qy1, qy2), hi = Math.max(qy1, qy2);
      vSegs.push([xm, lo, hi, si]);
      const arr = vByX.get(xm) ?? [];
      arr.push([lo, hi]);
      vByX.set(xm, arr);
    }
  }

  const juncSet = new Set<string>();
  const fourWayPts: Array<[number, number]> = [];
  for (const [k, deg] of endpointDegree.entries()) {
    if (deg < 3) continue;
    juncSet.add(k);
    const [qjx, qjy] = k.split(',').map(Number);
    let hasL = false, hasR = false, hasU = false, hasD = false;
    for (const dy of [-1, 0, 1]) {
      for (const [x0, x1] of hByY.get(qjy + dy) ?? []) {
        if (x0 <= qjx - 4 && x1 >= qjx - 1) hasL = true;
        if (x1 >= qjx + 4 && x0 <= qjx + 1) hasR = true;
      }
    }
    for (const dx of [-1, 0, 1]) {
      for (const [y0, y1] of vByX.get(qjx + dx) ?? []) {
        if (y0 <= qjy - 4 && y1 >= qjy - 1) hasU = true;
        if (y1 >= qjy + 4 && y0 <= qjy + 1) hasD = true;
      }
    }
    if (hasL && hasR && hasU && hasD) fourWayPts.push([qjx / 20, qjy / 20]);
  }

  const segCrossCnt = new Int32Array(wireSegs.length);
  for (const [vx, vy0, vy1, vsi] of vSegs) {
    for (const [hy, hx0, hx1, hsi] of hSegs) {
      if (hy > vy0 + 2 && hy < vy1 - 2 && hx0 + 2 < vx && vx < hx1 - 2) {
        let isJunc = false;
        for (const dx of [-1, 0, 1]) {
          for (const dy of [-1, 0, 1]) {
            if (juncSet.has(`${vx + dx},${hy + dy}`)) isJunc = true;
          }
        }
        if (!isJunc) {
          segCrossCnt[vsi] += 1;
          segCrossCnt[hsi] += 1;
        }
      }
    }
  }

  const compPinPts: Array<Set<string>> = comps.map((c) => new Set(c.pins.map((sp) => ptKey(sp.xMm, sp.yMm))));
  const pinSegMap: number[][] = comps.map(() => []);
  const clusterCrossCnt = new Map<number, number>();
  const clusterWireLen = new Map<number, number>();
  for (let si = 0; si < wireSegs.length; si++) {
    const [x1, y1, x2, y2] = wireSegs[si];
    const ka = ptKey(x1, y1);
    const kb = ptKey(x2, y2);
    for (let ci = 0; ci < nC; ci++) {
      if (compPinPts[ci].has(ka) || compPinPts[ci].has(kb)) pinSegMap[ci].push(si);
    }
    const cid = clusterOfPoint(x1, y1) || clusterOfPoint(x2, y2);
    if (cid > 0) {
      clusterCrossCnt.set(cid, (clusterCrossCnt.get(cid) ?? 0) + segCrossCnt[si]);
      clusterWireLen.set(cid, (clusterWireLen.get(cid) ?? 0) + Math.abs(x2 - x1) + Math.abs(y2 - y1));
    }
  }
  // Identify global power/GND clusters so per-component corridor crossing aggregation focuses on signal spaghetti
  const pwrClusterSet = new Set<number>();
  for (const kn of netByName.values()) {
    if (kn.isPower || kn.isGnd) {
      for (const cid of kn.clusterIds) pwrClusterSet.add(cid);
    }
  }
  const compSigClusters: Array<Set<number>> = comps.map((c) => {
    const set = new Set<number>();
    for (const sp of c.pins) {
      if (sp.clusterId > 0 && !pwrClusterSet.has(sp.clusterId)) set.add(sp.clusterId);
    }
    return set;
  });

  const pwrByCluster = new Map<number, KPwr[]>();
  for (const pw of pwrSymbols) {
    if (pw.clusterId > 0) {
      const arr = pwrByCluster.get(pw.clusterId) ?? [];
      arr.push(pw);
      pwrByCluster.set(pw.clusterId, arr);
    }
  }

  const peerGroups = new Map<string, number[]>();
  for (const c of comps) {
    const key = `${c.category}:${c.pins.length}`;
    const arr = peerGroups.get(key) ?? [];
    arr.push(c.idx);
    peerGroups.set(key, arr);
  }

  const minX = Math.min(...comps.map((c) => c.xMm));
  const maxX = Math.max(...comps.map((c) => c.xMm));
  const minY = Math.min(...comps.map((c) => c.yMm));
  const maxY = Math.max(...comps.map((c) => c.yMm));
  const spanX = Math.max(25.4, maxX - minX);
  const spanY = Math.max(25.4, maxY - minY);

  const feats = new Float32Array(nC * CRITIC_NODE_FEAT_DIM);
  const adj = new Float32Array(CRITIC_NUM_RELATIONS * nC * nC);
  const sheetPinPitchMm = estimateSheetPinPitchMmV4(comps);
  const bodyNormSpanMm = 15.75 * sheetPinPitchMm; // 40.0 mm when pitch == 2.54 mm
  const gridExcessV4 = sheetCenteredPinGridResidualV4(comps, 1.27);

  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const b = ci * CRITIC_NODE_FEAT_DIM;
    const bw = Math.max(1.0, c.bodyBox[2] - c.bodyBox[0]);
    const bh = Math.max(1.0, c.bodyBox[3] - c.bodyBox[1]);

    // [0..10]: Normalized sheet pos, pitch-normalized size, orientation, category
    feats[b + 0] = (c.xMm - minX) / spanX;
    feats[b + 1] = (c.yMm - minY) / spanY;
    feats[b + 2] = Math.min(bw / bodyNormSpanMm, 2.0);
    feats[b + 3] = Math.min(bh / bodyNormSpanMm, 2.0);
    if (c.pins.length === 2) {
      const dxp = Math.abs(c.pins[1].xMm - c.pins[0].xMm);
      const dyp = Math.abs(c.pins[1].yMm - c.pins[0].yMm);
      feats[b + 4] = dxp >= dyp ? 1.0 : 0.0;
      feats[b + 5] = dyp > dxp ? 1.0 : 0.0;
    } else {
      feats[b + 4] = bw >= bh ? 1.0 : 0.0;
      feats[b + 5] = bh > bw ? 1.0 : 0.0;
    }
    feats[b + 6] = Math.log1p(c.pins.length) / 5.0;
    feats[b + 7] = c.category === 'IC' ? 1.0 : 0.0;
    feats[b + 8] = c.category === 'R' ? 1.0 : 0.0;
    feats[b + 9] = c.category === 'C' ? 1.0 : 0.0;
    feats[b + 10] = c.category === 'CONN' || c.category === 'D' || c.category === 'Q' || c.category === 'L' ? 1.0 : 0.0;

    // [11..14]: Mode 0 Power/GND orientation
    // Do NOT rigidly penalize sideways (90°/270°) flags, upward GND, or downward negative/bottom IC power flags.
    // Only flag genuinely upside-down 2-pin positive-supply-below-GND parts (e.g. C1 with GND on top, +3V3 below).
    let inv2PinPwr = 0, pwrPinDown = 0, gndPinUp = 0;
    if (c.pins.length === 2) {
      const [p0, p1] = c.pins;
      const no0 = p0.netName ? netByName.get(p0.netName) : undefined;
      const no1 = p1.netName ? netByName.get(p1.netName) : undefined;
      if (no0 && no1) {
        const p0Pwr = no0.isPower && !no0.isNegRail;
        const p1Pwr = no1.isPower && !no1.isNegRail;
        const p0Gnd = no0.isGnd;
        const p1Gnd = no1.isGnd;
        if ((p0Pwr && p1Gnd && p0.yMm > p1.yMm + 1.0) || (p1Pwr && p0Gnd && p1.yMm > p0.yMm + 1.0)) {
          inv2PinPwr = 1.0;
          pwrPinDown = 1;
          gndPinUp = 1;
        }
      }
    }
    feats[b + 12] = inv2PinPwr;
    feats[b + 13] = Math.min(1.0, pwrPinDown / Math.max(1, c.pins.length));
    feats[b + 14] = Math.min(1.0, gndPinUp / Math.max(1, c.pins.length));
    feats[b + 11] = Math.min(1.0, 0.5 * (feats[b + 13] + feats[b + 14]) + 0.5 * inv2PinPwr);

    // [15..18]: Mode 1 Signal flow & backflow
    let inputFromRight = 0, outputToLeft = 0, totSigPins = 0;
    const dxToSigNeighbors: number[] = [];
    for (const sp of c.pins) {
      const no = sp.netName ? netByName.get(sp.netName) : undefined;
      if (!no || no.isPower || no.isGnd) continue;
      totSigPins++;
      const otherXs = no.compIndices.filter((cj) => cj !== ci).map((cj) => comps[cj].xMm);
      if (otherXs.length > 0) {
        const meanOx = otherXs.reduce((a, x) => a + x, 0) / otherXs.length;
        dxToSigNeighbors.push(meanOx - c.xMm);
        if ((sp.elecType === 'input' || sp.elecType === 'tri_state') && meanOx > c.xMm + 5.0) inputFromRight++;
        if ((sp.elecType === 'output' || sp.elecType === 'open_collector' || sp.elecType === 'open_emitter') && meanOx < c.xMm - 5.0) outputToLeft++;
        if (sp.outDx > 0.5 && meanOx < c.xMm - 5.0) outputToLeft++;
        if (sp.outDx < -0.5 && meanOx > c.xMm + 5.0) inputFromRight++;
      }
    }
    feats[b + 15] = inputFromRight / Math.max(1, totSigPins);
    feats[b + 16] = outputToLeft / Math.max(1, totSigPins);
    feats[b + 17] =
      dxToSigNeighbors.length > 0
        ? Math.max(-1.0, Math.min(1.0, (dxToSigNeighbors.reduce((a, x) => a + x, 0) / dxToSigNeighbors.length) / 50.0))
        : 0.0;
    feats[b + 18] = c.category === 'CONN' && c.xMm > minX + 0.75 * spanX && feats[b + 17] < -0.2 ? 1.0 : 0.0;

    // [19..22]: Mode 2 Torn wire vs label & long wires
    let tornLbls = 0, longWires = 0, totSigNets = 0, lblNets = 0, incWireLen = 0;
    for (const net of compNets[ci]) {
      if (net.isPower || net.isGnd) continue;
      totSigNets++;
      const dists = net.compIndices.filter((cj) => cj !== ci).map((cj) => Math.hypot(comps[cj].xMm - c.xMm, comps[cj].yMm - c.yMm));
      if (net.policy === 'net_label') {
        lblNets++;
        if (net.compIndices.length >= 2 && net.compIndices.length <= 4 && dists.length > 0 && Math.min(...dists) < 52.0) {
          tornLbls++;
        }
      } else if (net.policy === 'direct_wire') {
        if (dists.length > 0 && Math.max(...dists) > 85.0) longWires++;
      }
    }
    for (const si of pinSegMap[ci]) {
      const [x1, y1, x2, y2] = wireSegs[si];
      incWireLen += Math.abs(x2 - x1) + Math.abs(y2 - y1);
    }
    let clusterSigLen = 0;
    for (const cid of compSigClusters[ci]) {
      clusterSigLen += clusterWireLen.get(cid) ?? 0;
    }
    incWireLen = Math.max(incWireLen, clusterSigLen);
    feats[b + 19] = Math.min(1.0, tornLbls / 3.0);
    feats[b + 20] = Math.min(1.0, longWires / 2.0);
    feats[b + 21] = lblNets / Math.max(1, totSigNets);
    feats[b + 22] = Math.min(1.0, Math.log1p(incWireLen) / 6.0);

    // [23..26]: Mode 3 Pin-endpoint-aware wire-through-body / overlap / 4-way / crossings
    let wtb = 0;
    for (const [x1, y1, x2, y2] of wireSegs) {
      if (wireSegmentCrossesBodyV4(x1, y1, x2, y2, c.bodyBox, c.pins)) wtb++;
    }
    let compOv = 0;
    for (let cj = 0; cj < nC; cj++) {
      if (cj !== ci && boxOverlapMm(c.bodyBox, comps[cj].bodyBox, 0.5)) compOv++;
    }
    const near4Way = fourWayPts.filter(([jx, jy]) => Math.hypot(jx - c.xMm, jy - c.yMm) < 28.0).length;
    const pinCross = pinSegMap[ci].reduce((acc, si) => acc + segCrossCnt[si], 0);
    let clusterCross = 0;
    for (const cid of compSigClusters[ci]) {
      clusterCross += clusterCrossCnt.get(cid) ?? 0;
    }
    const incCross = Math.max(pinCross, clusterCross);
    feats[b + 23] = Math.min(1.0, wtb / 3.0);
    feats[b + 24] = Math.min(1.0, compOv / 2.0);
    feats[b + 25] = Math.min(1.0, near4Way / 2.0);
    feats[b + 26] = Math.min(1.0, incCross / 4.0);

    // [27..30]: Mode 4 Text / flag collision & crowding
    let txtCol = 0;
    const ownTboxes = [c.refTextBox, c.valTextBox].filter((x): x is [number, number, number, number] => Boolean(x));
    for (const tb of ownTboxes) {
      for (let cj = 0; cj < nC; cj++) {
        if (cj !== ci && boxOverlapMm(tb, comps[cj].bodyBox, 0.3)) txtCol++;
      }
      for (const ot of allTextBoxes) {
        if (ot.owner !== ci && boxOverlapMm(tb, ot.box, 0.3)) txtCol++;
      }
      for (const [x1, y1, x2, y2] of wireSegs) {
        if (segHitsBoxMm(x1, y1, x2, y2, tb, 0.15)) txtCol++;
      }
    }
    let pwrCol = 0;
    for (const sp of c.pins) {
      for (const pw of pwrByCluster.get(sp.clusterId) ?? []) {
        if (Math.hypot(pw.xMm - sp.xMm, pw.yMm - sp.yMm) > 20.0 || !pw.textBox) continue;
        for (const other of comps) {
          if (boxOverlapMm(pw.textBox, other.bodyBox, 0.3)) pwrCol++;
        }
      }
    }
    let minGap = 25.0;
    for (let cj = 0; cj < nC; cj++) {
      if (cj === ci) continue;
      const gx = Math.max(0, Math.max(c.bodyBox[0] - comps[cj].bodyBox[2], comps[cj].bodyBox[0] - c.bodyBox[2]));
      const gy = Math.max(0, Math.max(c.bodyBox[1] - comps[cj].bodyBox[3], comps[cj].bodyBox[1] - c.bodyBox[3]));
      minGap = Math.min(minGap, Math.hypot(gx, gy));
    }
    feats[b + 27] = Math.min(1.0, txtCol / 4.0);
    feats[b + 28] = Math.min(1.0, pwrCol / 2.0);
    feats[b + 29] = Math.max(0, Math.min(2.0, minGap / 10.0)) / 2.0;
    feats[b + 30] = Math.min(1.0, (c.ref.length + c.value.length) / 24.0);

    // [31..35]: Mode 5 Peer alignment & grid residual
    const peers = (peerGroups.get(`${c.category}:${c.pins.length}`) ?? []).filter((pj) => pj !== ci);
    if (peers.length > 0) {
      let nearPeers = peers.filter((pj) => Math.hypot(comps[pj].xMm - c.xMm, comps[pj].yMm - c.yMm) < 48.0);
      if (nearPeers.length === 0) {
        nearPeers = peers
          .slice()
          .sort((a, d) => Math.hypot(comps[a].xMm - c.xMm, comps[a].yMm - c.yMm) - Math.hypot(comps[d].xMm - c.xMm, comps[d].yMm - c.yMm))
          .slice(0, 2);
      }
      const myIsH = feats[b + 4] > 0.5;
      let mis = 0;
      const alignErrs: number[] = [];
      for (const pj of nearPeers) {
        const pc = comps[pj];
        const peerIsH =
          pc.pins.length === 2
            ? Math.abs(pc.pins[1].xMm - pc.pins[0].xMm) >= Math.abs(pc.pins[1].yMm - pc.pins[0].yMm)
            : pc.bodyBox[2] - pc.bodyBox[0] >= pc.bodyBox[3] - pc.bodyBox[1];
        if (peerIsH !== myIsH) mis += 1;
        alignErrs.push(Math.min(Math.abs(pc.xMm - c.xMm), Math.abs(pc.yMm - c.yMm)));
      }
      feats[b + 31] = mis / Math.max(1, nearPeers.length);
      feats[b + 32] = Math.min(1.0, Math.min(...alignErrs) / 10.0);
      feats[b + 33] = Math.min(1.0, medianOf(alignErrs) / 15.0);
      feats[b + 34] = 1.0;
    }
    feats[b + 35] = gridExcessV4[ci];
  }

  // 5-relation geometric adjacency [5, nC, nC]
  const setAdjMax = (rel: number, u: number, v: number, val: number) => {
    const idx = (rel * nC + u) * nC + v;
    if (val > adj[idx]) adj[idx] = val;
  };
  for (const kn of netByName.values()) {
    if (kn.compIndices.length < 2 || kn.compIndices.length > 12) continue;
    const relIdx = kn.policy === 'net_label' ? 1 : 0;
    const w = 1.0 / Math.max(1, kn.compIndices.length - 1);
    for (let a = 0; a < kn.compIndices.length; a++) {
      for (let b = a + 1; b < kn.compIndices.length; b++) {
        setAdjMax(relIdx, kn.compIndices[a], kn.compIndices[b], w);
        setAdjMax(relIdx, kn.compIndices[b], kn.compIndices[a], w);
      }
    }
  }
  for (let ci = 0; ci < nC; ci++) {
    const dists: Array<[number, number]> = [];
    for (let cj = 0; cj < nC; cj++) {
      if (cj === ci) continue;
      const d = Math.hypot(comps[cj].xMm - comps[ci].xMm, comps[cj].yMm - comps[ci].yMm);
      dists.push([d, cj]);
      if (boxOverlapMm(comps[ci].fullBox, comps[cj].fullBox, 0.0)) {
        setAdjMax(3, ci, cj, 1.0);
        setAdjMax(3, cj, ci, 1.0);
      }
      if (comps[ci].category === comps[cj].category && comps[ci].pins.length === comps[cj].pins.length && d < 45.0) {
        setAdjMax(4, ci, cj, 1.0);
        setAdjMax(4, cj, ci, 1.0);
      }
    }
    dists.sort((a, b) => a[0] - b[0]);
    for (const [d, cj] of dists.slice(0, 4)) {
      const wk = Math.exp(-d / 35.0);
      setAdjMax(2, ci, cj, wk);
      setAdjMax(2, cj, ci, wk);
    }
  }

  return { nComps: nC, refs: comps.map((c) => c.ref), geomNodeFeats: feats, geomAdj: adj };
}

/**
 * Run `Draft-Judge` (`SchCriticGNN v3`) to score schematic page readability and localize Top-K worst
 * components with defect mode attribution. Returns `null` gracefully when ORT is unavailable.
 */
export async function runDraftJudgeAdvisor(
  page: DraftJudgePageInput,
  opts: { topK?: number; minDefectProb?: number; registry?: NeuralModelRegistry } = {},
): Promise<DraftJudgeReport | null> {
  if (page.components.length === 0) return null;
  const reg = opts.registry ?? getNeuralModelRegistry();
  const built = buildDraftJudgeTensors(page);
  if (built.nComps === 0) return null;

  const res = await reg.inferModel('draft_judge', [
    { name: 'geom_node_feats', shape: [built.nComps, CRITIC_NODE_FEAT_DIM], data: built.geomNodeFeats },
    { name: 'geom_adj', shape: [CRITIC_NUM_RELATIONS, built.nComps, built.nComps], data: built.geomAdj },
  ]);
  if (!res.ok) return null;

  const scoreOut = res.outputs.readability_score?.data;
  const defectLogits = res.outputs.node_defect_logits?.data;
  if (!scoreOut || !defectLogits || defectLogits.length < built.nComps * CRITIC_DEFECT_MODES.length) return null;

  const rawScore = Number(scoreOut[0]);
  const defectSummary: Record<CriticDefectMode, number> = {
    power_gnd_inverted: 0,
    signal_backflow: 0,
    torn_wire_vs_label: 0,
    wire_through_body_or_4way_cross: 0,
    label_text_or_flag_collision: 0,
    symmetry_or_alignment_broken: 0,
  };

  const minProb = typeof opts.minDefectProb === 'number' && Number.isFinite(opts.minDefectProb) ? opts.minDefectProb : 0;
  const compByRefUpper = new Map(page.components.map((c) => [c.ref.toUpperCase(), c]));
  const perComp: DraftJudgeWorstComponent[] = [];
  for (let ci = 0; ci < built.nComps; ci++) {
    const ref = built.refs[ci];
    const comp = compByRefUpper.get(ref.toUpperCase());
    const probs = {} as Record<CriticDefectMode, number>;
    const modeScores: Array<{ mode: CriticDefectMode; prob: number }> = [];
    for (let m = 0; m < CRITIC_DEFECT_MODES.length; m++) {
      const p = sigmoid(defectLogits[ci * CRITIC_DEFECT_MODES.length + m]);
      const mode = CRITIC_DEFECT_MODES[m];
      probs[mode] = Number(p.toFixed(4));
      modeScores.push({ mode, prob: p });
      if (p >= 0.5) defectSummary[mode] += 1;
    }
    modeScores.sort((a, b) => b.prob - a.prob);

    // Suppress low-probability (< 0.15) false `power_gnd_inverted` noise on properly oriented flags/parts
    let picked = modeScores[0];
    if (
      picked.mode === 'power_gnd_inverted' &&
      picked.prob < 0.15 &&
      !isGenuinelyInvertedTwoPinCap(comp, page)
    ) {
      if (minProb > 0) {
        const nextReal = modeScores.find((x) => x.mode !== 'power_gnd_inverted' && x.prob >= minProb);
        if (!nextReal) continue;
        picked = nextReal;
      }
    }

    if (minProb > 0 && picked.prob < minProb) continue;

    // Attach objective geometric evidence when reporting `power_gnd_inverted` so the agent can verify immediately
    let evidence: string | undefined;
    if (picked.mode === 'power_gnd_inverted' && comp) {
      const nearFlags = (page.flagsAndPorts ?? [])
        .filter((fp) => fp.kind === 'netflag' && comp.pins.some((p) => Math.hypot(fp.x - p.x, fp.y - p.y) <= 60))
        .slice(0, 3);
      if (isGenuinelyInvertedTwoPinCap(comp, page)) {
        evidence = `2 脚竖放件电源脚低于地脚（${comp.ref} 实际上下倒置）`;
      } else if (nearFlags.length > 0) {
        evidence = `邻近旗标: ${nearFlags.map((f) => `${f.net}@(${f.x},${f.y}) rot=${f.rotation}°`).join(', ')}`;
      } else {
        evidence = '未检出实际倒置的 2 脚件或旗标（神经低置信先验）';
      }
    }

    perComp.push({
      ref,
      defect_score: Number(picked.prob.toFixed(4)),
      primary_defect: picked.mode,
      defect_probs: probs,
      ...(evidence ? { evidence } : {}),
    });
  }

  perComp.sort((a, b) => b.defect_score - a.defect_score || a.ref.localeCompare(b.ref));
  const topK = Math.max(0, Math.min(opts.topK ?? 5, perComp.length));

  return {
    model: 'Draft-Judge',
    model_id: 'draft_judge',
    version: reg.getManifestEntry('draft_judge')?.version ?? 'v3',
    provider: res.providerUsed,
    latency_ms: res.latencyMs,
    component_count: built.nComps,
    readability_score: Number(rawScore.toFixed(4)),
    readability_index: Math.round(sigmoid(rawScore) * 1000) / 10,
    top_k_worst: perComp.slice(0, topK),
    defect_summary: defectSummary,
  };
}

/**
 * Check whether a 2-pin vertical part is genuinely upside-down (positive power pin strictly below GND pin).
 * All other symbol/flag orientations (horizontal flags, upward GND, downward negative rails, IC pins)
 * are allowed without forced orientation alerts.
 */
function isGenuinelyInvertedTwoPinCap(comp: DraftJudgeComponentInput | undefined, page?: DraftJudgePageInput): boolean {
  if (!comp || comp.pins.length !== 2) return false;
  const [p0, p1] = comp.pins;
  if (Math.abs(p0.y - p1.y) <= Math.abs(p0.x - p1.x) + 1) return false;
  const resolvePinNet = (p: DraftJudgePinInput): string => {
    if (p.netName) return p.netName;
    if (page?.netPins) {
      for (const [net, entries] of page.netPins.entries()) {
        if (entries.some((e) => e.designator.toUpperCase() === comp.ref.toUpperCase() && e.pin.toUpperCase() === p.pinNumber.toUpperCase())) {
          return net;
        }
      }
    }
    for (const fp of page?.flagsAndPorts ?? []) {
      if (fp.kind === 'netflag' && Math.hypot(fp.x - p.x, fp.y - p.y) <= 45) {
        return fp.net;
      }
    }
    return '';
  };
  const c0 = classifySchNet(resolvePinNet(p0));
  const c1 = classifySchNet(resolvePinNet(p1));
  const p0Pwr = c0.isPower && !c0.isNegRail;
  const p1Pwr = c1.isPower && !c1.isNegRail;
  return (p0Pwr && c1.isGnd && p0.y < p1.y - 5) || (p1Pwr && c0.isGnd && p1.y < p0.y - 5);
}

/** Check whether a component already has at least one wire or flag attached (avoid noisy alerts on unwired parts mid-build). */
function componentHasAnyConnection(comp: DraftJudgeComponentInput | undefined, page?: DraftJudgePageInput): boolean {
  if (!comp || !page) return true;
  for (const p of comp.pins) {
    for (const w of page.wires) {
      for (const [a, b] of w.segments) {
        if (Math.hypot(a.x - p.x, a.y - p.y) <= 2 || Math.hypot(b.x - p.x, b.y - p.y) <= 2) return true;
      }
    }
    for (const fp of page.flagsAndPorts ?? []) {
      if (Math.hypot(fp.x - p.x, fp.y - p.y) <= 35) return true;
    }
  }
  return false;
}

/**
 * Translate a `DraftJudgeReport` into concise, actionable Chinese fix hints for S3/S4 agents.
 */
export function translateDraftJudgeAlerts(
  report: DraftJudgeReport,
  page?: DraftJudgePageInput,
  threshold = 0.58,
): DraftJudgeAlert[] {
  const alerts: DraftJudgeAlert[] = [];
  for (const w of report.top_k_worst) {
    if (w.defect_score < threshold) continue;

    const comp = page?.components.find((c) => c.ref.toUpperCase() === w.ref.toUpperCase());

    // Suppress rigid power/GND flag orientation alerts; only keep genuinely upside-down 2-pin Power-below-GND parts.
    if (w.primary_defect === 'power_gnd_inverted') {
      if (page && !isGenuinelyInvertedTwoPinCap(comp, page)) continue;
    }

    // Suppress partial-build alignment noise on components that have not been wired yet.
    if (w.primary_defect === 'symmetry_or_alignment_broken' && page && !componentHasAnyConnection(comp, page)) {
      continue;
    }

    const isTwoPin = comp ? comp.pins.length === 2 : undefined;

    let fixHint: string;
    let suggestedRotDelta: 180 | undefined;
    switch (w.primary_defect) {
      case 'power_gnd_inverted':
        if (isTwoPin) {
          suggestedRotDelta = 180;
          fixHint = `${w.ref} 电源脚与地脚上下倒置（电源在下方、地在上），如非刻意布局可用 eda_sch_edit 旋转 180°`;
        } else {
          continue;
        }
        break;
      case 'wire_through_body_or_4way_cross':
        fixHint = `${w.ref} 周边存在导线穿件、器件重叠或四向十字交叉：适当拉宽走线走廊（>=140）或微调相邻器件坐标后重连`;
        break;
      case 'label_text_or_flag_collision':
        fixHint = `${w.ref} 旗标/端口文字或丝印与器件碰撞：增大水平 gap（同侧有 NetPort 时 >=140）或将旗标移至空侧`;
        break;
      case 'signal_backflow':
        fixHint = `${w.ref} 局部信号流疑似右→左倒流：建议按左输入→右输出微调上下游左右相对位置`;
        break;
      case 'torn_wire_vs_label':
        fixHint = `${w.ref} 近距相连节点被拆成孤立端口/标签（或长距跨区拉飞线）：同子块近距优先导线直连，跨子块远距改用 NetPort`;
        break;
      case 'symmetry_or_alignment_broken':
        fixHint = `${w.ref} 与同类并行阻容/排件未对齐或朝向不统一：对齐同行/同列 10 格坐标与一致旋转角`;
        break;
    }

    alerts.push({
      ref: w.ref,
      defect: w.primary_defect,
      score: w.defect_score,
      fix_hint: fixHint,
      ...(suggestedRotDelta ? { suggested_rotation_delta: suggestedRotDelta } : {}),
    });
  }
  return alerts;
}

/**
 * Lightweight live `Draft-Judge` micro-critic for S3 active construction (`eda_sch_connect` / `eda_sch_edit`)
 * and `eda_sch_tidy` component-level polish suggestions.
 */
export async function evaluateLiveDraftJudgeFeedback(
  page: DraftJudgePageInput,
  opts: {
    topK?: number;
    alertThreshold?: number;
    wiringGuide?: DraftWiringGuide;
    registry?: NeuralModelRegistry;
  } = {},
): Promise<LiveDraftJudgeFeedback | null> {
  if (page.components.length === 0) return null;
  const report = await runDraftJudgeAdvisor(page, {
    topK: opts.topK ?? 5,
    registry: opts.registry,
  });
  if (!report) return null;

  const threshold = opts.alertThreshold ?? 0.58;
  const alerts = translateDraftJudgeAlerts(report, page, threshold);

  // Optional advisory check against cached Draft wiring_guide (zero blocking)
  const wiringAdvisories: string[] = [];
  if (opts.wiringGuide && page.flagsAndPorts && page.flagsAndPorts.length > 0) {
    const portsByNet = new Map<string, DraftJudgeFlagPortInput[]>();
    for (const fp of page.flagsAndPorts) {
      if (fp.kind !== 'netport' || !fp.net) continue;
      const key = fp.net.toUpperCase();
      const arr = portsByNet.get(key) ?? [];
      arr.push(fp);
      portsByNet.set(key, arr);
    }
    for (const dw of opts.wiringGuide.direct_wires) {
      if (dw.confidence < 0.75) continue;
      const ports = portsByNet.get(dw.net.toUpperCase());
      if (ports && ports.length >= 2) {
        const minDist = Math.min(
          ...ports.flatMap((a, i) =>
            ports.slice(i + 1).map((b) => Math.hypot(a.x - b.x, a.y - b.y)),
          ),
        );
        if (minDist < 220) {
          wiringAdvisories.push(
            `网络 ${dw.net} 两端仅相距约 ${Math.round(minDist)} 单位，Draft 推荐同块物理导线直连（可去掉多余 NetPort）`,
          );
        }
      }
    }
  }

  // Avoid falsely marking partially-wired pages as `needs_attention` OR showing contradictory low score + `clean`
  const wiredCount = page.components.filter((c) => componentHasAnyConnection(c, page)).length;
  const isPartiallyWired = page.components.length >= 4 && wiredCount < page.components.length * 0.7;
  const status: LiveDraftJudgeFeedback['status'] =
    alerts.length > 0
      ? 'needs_attention'
      : isPartiallyWired
        ? 'partial_wiring'
        : report.readability_index < 45
          ? 'needs_attention'
          : report.readability_index < 62
            ? 'minor'
            : 'clean';

  return {
    model: 'Draft-Judge',
    readability_score: report.readability_score,
    readability_index: report.readability_index,
    status,
    latency_ms: report.latency_ms,
    alerts,
    ...(isPartiallyWired && alerts.length === 0
      ? { note: `当前仅连线 ${wiredCount}/${page.components.length} 颗器件（施工中），待主要连线完工后 readability_index 才反映最终版面质量。` }
      : {}),
    ...(wiringAdvisories.length > 0 ? { wiring_advisories: wiringAdvisories.slice(0, 4) } : {}),
  };
}
