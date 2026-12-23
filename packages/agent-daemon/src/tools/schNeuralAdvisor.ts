/**
 * Schematic Neural Advisor — integrates `Draft` (`SchLayoutGPS v3`) and `Draft-Judge` (`SchCriticGNN v3`).
 *
 * Feature construction & output decoding strictly mirror `tools/pcb-sch-lab/src/`:
 *   - `sch_schema.py`         : 12 component categories, universal power/GND/neg-rail net classifier,
 *                               5 pin-axis intents, 3 net policies, 6 critic defect modes
 *   - `sch_dataset.py`        : bipartite Component+Net graph -> `node_feats[N,44]`, `pin_side_feats[N,12]`, `adj[8,N,N]`
 *   - `sch_critic_dataset.py` : placed Component geometry graph (canonical Y-down mm) -> `geom_node_feats[N,36]`, `geom_adj[5,N,N]`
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
  normalizeRotation90,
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

export const SCH_NODE_FEAT_DIM = 44;
export const SCH_PIN_SIDE_DIM = 12;
export const SCH_NUM_RELATIONS = 8;
export const CRITIC_NODE_FEAT_DIM = 36;
export const CRITIC_NUM_RELATIONS = 5;
export const SCH_GRID_MM = 2.54;
export const EDA_UNIT_TO_MM = 0.254; // 1 EasyEDA 10-mil schematic unit = 0.254 mm

// ---------------------------------------------------------------------------
// Universal Net & Component Classifiers (exact port of `sch_schema.py`)
// ---------------------------------------------------------------------------

const GND_EXACT = new Set([
  'gnd', 'agnd', 'dgnd', 'pgnd', 'sgnd', 'cgnd', 'egnd', 'fgnd', 'hgnd', 'lgnd',
  'vss', 'avss', 'dvss', 'pvss', 'gnda', 'gndd', 'gndp', 'gnds', 'gnd_a', 'gnd_d',
  'gnd_p', 'gnd_iso', 'gnd_pwr', 'gnd_ref', 'gnd_earth', 'earth', 'chassis',
  '0v', '0v0', 'com', 'gnd1', 'gnd2', 'gnd3', 'gnd_usb', 'gnd_audio', 'gnd_ana',
  'gnd_dig', 'vssa', 'vssd', 'vss_a', 'vss_d', 'gnd_hv', 'gnd_lv', 'gnd_sys',
  'gnd_bat', 'bat-', 'vbat-', 'vin-', 'vout-', 'pgnd1', 'pgnd2', 'gndpwr',
]);

const GND_RE =
  /(^|[/_.\-\s])(gnd|agnd|dgnd|pgnd|sgnd|vss|avss|dvss|pvss|vssa|vssd|earth|chassis|0v)([0-9a-z]*$|[/_.\-\s])/i;

const NEG_RAIL_RE =
  /(^|[/_.\s])(-[0-9]+(\.[0-9]+)?v[0-9a-z]*|vee[0-9a-z]*|avee[0-9a-z]*|vneg[0-9a-z]*|-vcc|-vdd)($|[/_.\s])/i;

const PWR_RE =
  /(^|[/_.\-\s])(vcc[0-9a-z]*|vdd[0-9a-z]*|avdd[0-9a-z]*|dvdd[0-9a-z]*|pvdd[0-9a-z]*|iovdd[0-9a-z]*|avcc[0-9a-z]*|dvcc[0-9a-z]*|vdda[0-9a-z]*|vddd[0-9a-z]*|vddio[0-9a-z]*|vddcore[0-9a-z]*|vbat[0-9a-z]*|batt[0-9a-z]*|bat\+|vbus[0-9a-z]*|vin[0-9a-z]*|vout[0-9a-z]*|vsys[0-9a-z]*|vreg[0-9a-z]*|vref[0-9a-z]*|vcca[0-9a-z]*|vccb[0-9a-z]*|vcore[0-9a-z]*|vaux[0-9a-z]*|vusb[0-9a-z]*|vled[0-9a-z]*|vmot[0-9a-z]*|vdrv[0-9a-z]*|vpp|vee|avss_n|pwr[0-9a-z]*|power[0-9a-z]*|rail[0-9a-z]*|5v[0-9a-z]*|3v3[0-9a-z]*|3\.3v[0-9a-z]*|1v8[0-9a-z]*|1\.8v[0-9a-z]*|2v5[0-9a-z]*|2\.5v[0-9a-z]*|1v2[0-9a-z]*|1\.2v[0-9a-z]*|1v5[0-9a-z]*|12v[0-9a-z]*|24v[0-9a-z]*|9v[0-9a-z]*|15v[0-9a-z]*|48v[0-9a-z]*|a3v3|d3v3|a5v|d5v|\+[0-9]+(\.[0-9]+)?v[0-9a-z]*|-[0-9]+(\.[0-9]+)?v[0-9a-z]*|\+3v3[0-9a-z]*|\+5v[0-9a-z]*|\+12v[0-9a-z]*|\+1v8[0-9a-z]*|\+2v5[0-9a-z]*|-5v[0-9a-z]*|-12v[0-9a-z]*|-15v[0-9a-z]*)($|[/_.\-\s])/i;

const NON_PWR_SIGNAL_RE =
  /(det|sense|en|enable|pg|pgood|ok|fault|stat|flag|irq|int|rst|reset|clk|scl|sda|mosi|miso|tx|rx|pwm|adc|dac|led|btn|sw$|sw_|lx$|boot|bst)/i;

const BUS_PROTO_RE =
  /(sda|scl|mosi|miso|sck|sclk|nss|cs|spi|i2c|uart|tx|rx|usb|dp|dm|d\+|d-|can|rs485|eth|rgmii|rmii|mdio|hdmi|mipi|lvds|gpio|pa\d|pb\d|pc\d|pd\d|pe\d|clk|clock|xtal|osc|rst|reset|nrst|boot|swdio|swclk|jtag|tdo|tdi|tms|tck|pwm|adc|dac|irq|int|en$|enable|pgood|fault|led)/i;

export function cleanSchNetName(name: string): string {
  if (!name) return '';
  const s = name.trim().replace(/^["']+|["']+$/g, '');
  const idx = s.lastIndexOf('/');
  if (idx >= 0 && idx < s.length - 1) return s.slice(idx + 1);
  return s;
}

export function classifySchNet(netName: string): { isPower: boolean; isGnd: boolean; isNegRail: boolean } {
  if (!netName) return { isPower: false, isGnd: false, isNegRail: false };
  const raw = netName.trim().replace(/^"+|"+$/g, '');
  const rawLow = raw.toLowerCase();
  if (!raw || rawLow.startsWith('unconnected-') || rawLow.startsWith('net-(') || raw.startsWith('$')) {
    return { isPower: false, isGnd: false, isNegRail: false };
  }
  const tail = cleanSchNetName(raw);
  const low = tail.toLowerCase();
  if (low === 'pwr_flag') return { isPower: false, isGnd: false, isNegRail: false };
  if (GND_EXACT.has(low) || GND_RE.test(tail)) {
    return { isPower: false, isGnd: true, isNegRail: false };
  }
  if (NEG_RAIL_RE.test(tail) && !NON_PWR_SIGNAL_RE.test(tail)) {
    return { isPower: true, isGnd: false, isNegRail: true };
  }
  if (/^[+-]\d+(\.\d+)?v/.test(low) || /^[+-]\dv\d/.test(low) || /^\+?batt?\d*$/.test(low)) {
    if (!NON_PWR_SIGNAL_RE.test(tail)) {
      return { isPower: true, isGnd: false, isNegRail: low.startsWith('-') };
    }
  }
  if (PWR_RE.test(tail)) {
    if (
      NON_PWR_SIGNAL_RE.test(tail) &&
      /(_en|_pg|_det|_fault|_stat|_sense|_ok|_irq|_rst|_clk|_pwm|_led)$/.test(low)
    ) {
      return { isPower: false, isGnd: false, isNegRail: false };
    }
    return { isPower: true, isGnd: false, isNegRail: false };
  }
  return { isPower: false, isGnd: false, isNegRail: false };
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

export function decodeSlotSpacingMm(t: number): number {
  const tc = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0.5));
  return SCH_GRID_MM * Math.ceil(Math.max(2, 8 * tc));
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
  power_flags: Array<{ net: string; pins: string[] }>;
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
  status: 'clean' | 'minor' | 'needs_attention';
  latency_ms: number;
  alerts: DraftJudgeAlert[];
  wiring_advisories?: string[];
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
  nodeFeats: Float32Array;
  pinSideFeats: Float32Array;
  adj: Float32Array;
  comps: InternalDraftComp[];
  nets: InternalDraftNet[];
}

/**
 * Build bit-aligned `Draft` (`SchLayoutGPS v3`) tensors from platform-independent component & net specs.
 */
export function buildDraftTensors(
  rawComps: readonly DraftComponentInput[],
  explicitNets?: readonly DraftNetInput[],
): DraftBuiltTensors {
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

  const nodeFeats = new Float32Array(nTot * SCH_NODE_FEAT_DIM);
  const pinSideFeats = new Float32Array(nTot * SCH_PIN_SIDE_DIM);

  // Component nodes [0..nC-1]
  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const base = ci * SCH_NODE_FEAT_DIM;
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
    const base = u * SCH_NODE_FEAT_DIM;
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

  return { nComps: nC, nNets: nN, nTotal: nTot, nodeFeats, pinSideFeats, adj, comps, nets };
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
  const multiPinIndices = comps.filter((c) => c.pins.length >= 3).map((c) => c.idx);
  const multiPinSet = new Set(multiPinIndices);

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

  // If a load capacitor (shunt_pulldown) shares its signal net with a crystal (XTAL), attach it directly to the crystal!
  for (const [ci, pinfo] of patterns.entries()) {
    if (pinfo.role !== 'shunt_pulldown' || !pinfo.signalNet) continue;
    const snet = netByName.get(pinfo.signalNet);
    if (!snet) continue;
    const xtalIdx = snet.compIndices.find((x) => x !== ci && comps[x]?.category === 'XTAL');
    if (xtalIdx !== undefined) {
      const ap = findAnchorPinOnNet(xtalIdx, pinfo.signalNet);
      patterns.set(ci, {
        ...pinfo,
        anchorIdx: xtalIdx,
        anchorRef: comps[xtalIdx].ref,
        anchorPinNumber: ap.pinNumber,
        anchorPinSide: ap.pinSide ?? 'B',
      });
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
  const p0Tag = `${p0.number}脚${p0.netName ? `(${p0.netName})` : ''}`;
  const p1Tag = `${p1.number}脚${p1.netName ? `(${p1.netName})` : ''}`;
  const poseNote = wantVertical
    ? f0.y >= f1.y
      ? `竖放: ${p0Tag}朝上, ${p1Tag}朝下`
      : `竖放: ${p1Tag}朝上, ${p0Tag}朝下`
    : f0.x <= f1.x
      ? `横放: ${p0Tag}朝左, ${p1Tag}朝右`
      : `横放: ${p1Tag}朝左, ${p0Tag}朝右`;

  return { rotation: bestRot, poseNote, polarityVerified };
}

/**
 * Instant zero-cost polarity check when the agent manually specifies rotation/mirror for a 2-pin part.
 * Returns a Chinese warning string if a 2-pin passive is placed upside-down (Power below GND / GND above signal).
 */
export function checkManualPlacementPolarity(
  ref: string,
  geom: SymbolGeometry | undefined,
  rotation: number,
  mirror: boolean,
  nets?: readonly DraftNetInput[],
): string | null {
  if (!geom || geom.pins.length !== 2 || !nets || nets.length === 0) return null;
  const norm = normalizeDraftNets(nets);
  const refUp = ref.trim().toUpperCase();
  const pinNet = new Map<string, string>();
  for (const en of norm) {
    for (const ep of en.pins) {
      if (ep.ref.toUpperCase() === refUp) {
        pinNet.set(ep.pin.toUpperCase(), en.name);
      }
    }
  }
  if (pinNet.size === 0) return null;

  const [gp0, gp1] = geom.pins;
  const n0Name = pinNet.get(gp0.pinNumber.toUpperCase()) ?? pinNet.get(gp0.pinName.toUpperCase()) ?? '';
  const n1Name = pinNet.get(gp1.pinNumber.toUpperCase()) ?? pinNet.get(gp1.pinName.toUpperCase()) ?? '';
  if (!n0Name && !n1Name) return null;

  const c0 = classifySchNet(n0Name);
  const c1 = classifySchNet(n1Name);
  const rot = normalizeRotation90(rotation);
  const w0 = transformLocalPoint(gp0.x, gp0.y, 0, 0, rot, mirror);
  const w1 = transformLocalPoint(gp1.x, gp1.y, 0, 0, rot, mirror);

  // Only flag vertical placements where polarity is clearly inverted (+Y is UP in EasyEDA!)
  if (Math.abs(w0.y - w1.y) <= Math.abs(w0.x - w1.x) + 1) return null;

  const p0Pwr = c0.isPower && !c0.isNegRail;
  const p1Pwr = c1.isPower && !c1.isNegRail;
  const p0Gnd = c0.isGnd || c0.isNegRail;
  const p1Gnd = c1.isGnd || c1.isNegRail;

  if ((p0Pwr && w0.y < w1.y - 1) || (p1Pwr && w1.y < w0.y - 1)) {
    const recRot = normalizeRotation90(rot + 180);
    return `${ref} 电源脚朝下倒立（${p0Pwr ? `${gp0.pinNumber}脚=${n0Name}` : `${gp1.pinNumber}脚=${n1Name}`} 位于下方）；建议改用 rotation=${recRot} 让电源脚朝上`;
  }
  if ((p0Gnd && !p1Gnd && w0.y > w1.y + 1) || (p1Gnd && !p0Gnd && w1.y > w0.y + 1)) {
    const recRot = normalizeRotation90(rot + 180);
    return `${ref} 接地脚朝上倒立（${p0Gnd ? `${gp0.pinNumber}脚=${n0Name}` : `${gp1.pinNumber}脚=${n1Name}`} 位于上方）；除非刻意做干线上方朝上 GND，建议改用 rotation=${recRot} 让地脚朝下`;
  }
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
  const union = (u: number, v: number, allowLarge = false) => {
    const ru = find(u);
    const rv = find(v);
    if (ru === rv) return;
    if (!allowLarge && sizes[ru] + sizes[rv] > maxBlockSize) return;
    parent[rv] = ru;
    sizes[ru] += sizes[rv];
  };

  // 1. High-affinity signal-connected component pairs from Draft's block_pair_logits
  const pairs: Array<{ p: number; u: number; v: number }> = [];
  for (const net of nets) {
    if (net.isPower || net.isGnd || net.compIndices.length > 10) continue;
    for (let a = 0; a < net.compIndices.length; a++) {
      for (let b = a + 1; b < net.compIndices.length; b++) {
        const u = net.compIndices[a];
        const v = net.compIndices[b];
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

  const remap = new Map<number, number>();
  return Array.from({ length: nC }, (_, i) => {
    const r = find(i);
    if (!remap.has(r)) remap.set(r, remap.size);
    return remap.get(r)!;
  });
}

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
  for (const [bid, items] of blockGroups.entries()) {
    const multiPin = items.filter(
      (it) => (compsByRef.get(it.ref)?.pins.length ?? 0) >= 3 && it.category !== 'XTAL',
    );
    const basis = multiPin.length > 0 ? multiPin : items;
    const minAnchorFx = Math.min(...basis.map((x) => x.flow_rank_x));
    anchorFlow.set(bid, minAnchorFx);
    const hasEntryConn = multiPin.some(
      (it) => it.category === 'CONN' && it.flow_rank_x <= 0.35,
    );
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
    // Inside a block: primary multi-pin anchors first (CONN -> largest IC -> downstream IC), then satellites
    const sortedItems = items.slice().sort((a, b) => {
      const pa = compsByRef.get(a.ref)?.pins.length ?? 0;
      const pb = compsByRef.get(b.ref)?.pins.length ?? 0;
      const rankOf = (it: DraftComponentPrior, pCnt: number): number => {
        if (it.weave_role === 'anchor' && it.category === 'CONN') return 0;
        if (it.weave_role === 'anchor' && pCnt >= 3) return 1;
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
  const built = buildDraftTensors(components, nets);
  if (built.nComps === 0) return null;

  const res = await reg.inferModel('draft', [
    { name: 'node_feats', shape: [built.nTotal, SCH_NODE_FEAT_DIM], data: built.nodeFeats },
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

  const patterns = extractWeavePatterns(built.comps, built.nets);
  const blockIds = clusterDraftBlocks(built.comps, built.nTotal, built.nets, blockLogits, patterns);
  const netByName = new Map(built.nets.map((n) => [n.name, n]));
  const flowXByComp = Array.from({ length: built.nComps }, (_, ci) => flowCoords[ci * 2 + 0]);

  // Precompute same-IC-side bridge hints for 2-pin signal bridges
  const multiPinSet = new Set(built.comps.filter((c) => c.pins.length >= 3).map((c) => c.idx));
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
    const spXMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 6]);
    const spYMm = decodeSlotSpacingMm(slotPrior[ci * 8 + 7]);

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

  const netPriors: DraftNetPrior[] = [];
  for (let ni = 0; ni < built.nNets; ni++) {
    const net = built.nets[ni];
    const u = built.nComps + ni;
    const logits = [netPolicyLogits[u * 3 + 0], netPolicyLogits[u * 3 + 1], netPolicyLogits[u * 3 + 2]];
    const probs = softmax(logits);
    let bestK = 0;
    for (let k = 1; k < 3; k++) if (probs[k] > probs[bestK]) bestK = k;
    netPriors.push({
      net: net.name,
      policy: NET_POLICY_CLASSES[bestK],
      confidence: Number(probs[bestK].toFixed(4)),
      probs: {
        direct_wire: Number(probs[0].toFixed(4)),
        net_label: Number(probs[1].toFixed(4)),
        local_power_flag: Number(probs[2].toFixed(4)),
      },
      label_vs_wire_margin: Number((logits[1] - logits[0]).toFixed(4)),
    });
  }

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
  const occupied: BBox[] = existingObstacles.map((o) => o.fullBBox);

  // Reconstruct lightweight net & pattern tables when components/nets are provided
  const built =
    opts.components && opts.components.length > 0
      ? buildDraftTensors(opts.components, opts.nets)
      : null;
  const patterns = built ? extractWeavePatterns(built.comps, built.nets) : new Map<number, WeavePatternInfo>();
  const compByRef = built ? new Map(built.comps.map((c) => [c.ref, c])) : new Map<string, InternalDraftComp>();
  const netByName = built ? new Map(built.nets.map((n) => [n.name, n])) : new Map<string, InternalDraftNet>();
  const netPolicyByName = new Map(prior.nets.map((n) => [n.net, n.policy]));

  // Detect which sides of each multi-pin component carry NetPort/label nets (needs >= 140 extra corridor!)
  const portBearingSides = new Map<string, Set<AttachSide>>();
  if (built) {
    const blockOfRef = new Map(prior.components.map((c) => [c.ref, c.block_id]));
    for (const c of built.comps) {
      if (c.pins.length < 3) continue;
      const sides = new Set<AttachSide>();
      for (const sp of c.pins) {
        if (!sp.netName) continue;
        const net = netByName.get(sp.netName);
        if (!net || net.isPower || net.isGnd) continue;
        const pol = netPolicyByName.get(net.name);
        const spansBlocks = new Set(net.compIndices.map((idx) => blockOfRef.get(built.comps[idx].ref))).size > 1;
        if (pol === 'net_label' || spansBlocks || net.compIndices.length === 1) {
          sides.add(sp.libSide);
        }
      }
      if (sides.size > 0) portBearingSides.set(c.ref, sides);
    }
  }

  const boxesOverlap = (a: BBox, b: BBox, pad: number): boolean =>
    a.minX - pad < b.maxX && a.maxX + pad > b.minX && a.minY - pad < b.maxY && a.maxY + pad > b.minY;

  const overlapsAny = (box: BBox, pad = 25): boolean => {
    if (titleBlock && boxesOverlap(box, titleBlock, 20)) return true;
    return occupied.some((o) => boxesOverlap(box, o, pad));
  };
  const insideArea = (box: BBox): boolean =>
    box.minX >= area.minX + 10 &&
    box.maxX <= area.maxX - 10 &&
    box.minY >= area.minY + 10 &&
    box.maxY <= area.maxY - 10;

  const usableW = Math.max(300, area.maxX - area.minX - 100);
  const usableH = Math.max(240, area.maxY - area.minY - 80);
  const startX = snap10(startHint?.x ?? Math.min(area.maxX - 240, area.minX + 140));
  const startY = snap10(startHint?.y ?? area.minY + usableH * 0.62);

  const placedMap = new Map<string, { x: number; y: number; rotation: 0 | 90 | 180 | 270; box: BBox }>();
  const results: DraftPlannedSlot[] = [];

  const placeAtNearestFree = (
    ref: string,
    targetX: number,
    targetY: number,
    rot: 0 | 90 | 180 | 270,
    pad: number,
    stepX = 40,
    stepY = 40,
  ): { x: number; y: number; box: BBox } => {
    const geom = geomByRef?.get(ref);
    const tx = snap10(targetX);
    const ty = snap10(targetY);

    for (let ring = 0; ring <= 24; ring++) {
      const offsets: Array<[number, number]> =
        ring === 0
          ? [[0, 0]]
          : [
              [0, -ring * stepY],
              [0, ring * stepY],
              [ring * stepX, 0],
              [ring * stepX, -ring * stepY],
              [ring * stepX, ring * stepY],
              [-ring * stepX, 0],
              [-ring * stepX, -ring * stepY],
              [-ring * stepX, ring * stepY],
            ];
      for (const [ox, oy] of offsets) {
        const cx = snap10(tx + ox);
        const cy = snap10(ty + oy);
        const box = bboxForPlacedSymbol(cx, cy, rot, geom);
        if (insideArea(box) && !overlapsAny(box, pad)) {
          occupied.push(box);
          return { x: cx, y: cy, box };
        }
      }
    }
    // Relax padding once before clamping
    const clampedX = snap10(Math.max(area.minX + 60, Math.min(area.maxX - 60, tx)));
    const clampedY = snap10(Math.max(area.minY + 60, Math.min(area.maxY - 60, ty)));
    const box = bboxForPlacedSymbol(clampedX, clampedY, rot, geom);
    occupied.push(box);
    return { x: clampedX, y: clampedY, box };
  };

  let cursorX = startX;
  let rowAnchorY = startY;
  let rowMinY = startY;

  for (const blk of prior.blocks) {
    // Wrap to a lower row cleanly if approaching right edge of safeArea
    if (cursorX > area.maxX - 280 && results.length > 0) {
      cursorX = snap10(area.minX + 140);
      rowAnchorY = snap10(Math.max(area.minY + 140, rowMinY - Math.round(160 * scale)));
    }

    const blkRefs = blk.refs.filter((r) => byRef.has(r));
    if (blkRefs.length === 0) continue;

    // Partition block members into: primary multi-pin anchors vs satellites (including XTAL attached to MCU)
    const multiPinRefs = blkRefs.filter((r) => {
      const c = compByRef.get(r);
      const g = geomByRef?.get(r);
      const cp = byRef.get(r);
      const isXtalSat = c?.category === 'XTAL' && Boolean(cp?.anchor_ref);
      return !isXtalSat && (c?.pins.length ?? g?.pins.length ?? 0) >= 3;
    });
    const satRefs = blkRefs.filter((r) => !multiPinRefs.includes(r));

    const blkBoxes: BBox[] = [];
    const blockStartX = cursorX;
    let anchorCursorX = cursorX;

    // 1. Place multi-pin anchors left -> right with spacious wiring corridors
    for (let ai = 0; ai < multiPinRefs.length; ai++) {
      const ref = multiPinRefs[ai];
      const cp = byRef.get(ref)!;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const tmpBox = bboxForPlacedSymbol(0, 0, rot, geom);
      const halfW = (tmpBox.maxX - tmpBox.minX) / 2;

      let targetX = snap10(anchorCursorX + halfW);
      let targetY = rowAnchorY;

      // If this anchor has left-side satellites (e.g. input caps, crystal, reset RC on left), leave generous left corridor!
      const leftSatCount = satRefs.filter((sr) => {
        const sc = compByRef.get(sr);
        const pat = sc ? patterns.get(sc.idx) : undefined;
        return pat?.anchorRef === ref && pat.anchorPinSide === 'L';
      }).length;
      if (ai === 0 && leftSatCount > 0) {
        const leftReserve = leftSatCount >= 3 ? 280 : 160;
        targetX = snap10(targetX + Math.round(leftReserve * scale));
      }

      // If this is a downstream multi-pin IC in the same block (e.g. U2 ESD fed by J1), align to shared pins!
      if (ai > 0 && built) {
        const myComp = compByRef.get(ref);
        const prevRef = multiPinRefs[ai - 1];
        const prevPlaced = placedMap.get(prevRef);
        const prevGeom = geomByRef?.get(prevRef);
        if (myComp && prevPlaced) {
          const prevPortSides = portBearingSides.get(prevRef);
          const extraPortGap = prevPortSides?.has('R') ? 80 : 0;
          targetX = snap10(prevPlaced.box.maxX + Math.round((160 + extraPortGap) * scale) + halfW);

          // Align vertically to mean Y of shared signal pins on previous anchor
          const sharedYs: number[] = [];
          for (const sp of myComp.pins) {
            if (!sp.netName) continue;
            const net = netByName.get(sp.netName);
            if (!net || net.isPower || net.isGnd) continue;
            const prevComp = compByRef.get(prevRef);
            if (!prevComp) continue;
            for (const pp of prevComp.pins) {
              if (pp.netName === sp.netName) {
                const wp = worldPinForPlacedSymbol(prevPlaced.x, prevPlaced.y, prevPlaced.rotation, pp.number, prevGeom);
                if (wp) sharedYs.push(wp.y);
              }
            }
          }
          if (sharedYs.length > 0) {
            targetY = snap10(sharedYs.reduce((a, b) => a + b, 0) / sharedYs.length);
          }
        }
      }

      const placed = placeAtNearestFree(ref, targetX, targetY, rot, Math.round(40 * scale), 50, 50);
      placedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box });
      blkBoxes.push(placed.box);
      anchorCursorX = snap10(placed.box.maxX + Math.round(160 * scale));
      results.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role: cp.weave_role ?? (ai === 0 ? 'anchor' : 'downstream_ic'),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 2. Partition satellites into decoupling caps vs signal/rail satellites
    const decoupleByAnchor = new Map<string, string[]>();
    const otherSats: string[] = [];
    for (const ref of satRefs) {
      const cp = byRef.get(ref)!;
      if (cp.weave_role === 'shunt_decouple' && cp.anchor_ref && placedMap.has(cp.anchor_ref)) {
        const arr = decoupleByAnchor.get(cp.anchor_ref) ?? [];
        arr.push(ref);
        decoupleByAnchor.set(cp.anchor_ref, arr);
      } else {
        otherSats.push(ref);
      }
    }

    // Order otherSats: downstream_ic (e.g. XTAL) before its load caps, divider_hi before divider_lo, series_rail_top before bottom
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
    otherSats.sort((a, b) => {
      const ra = roleOrder[byRef.get(a)?.weave_role ?? 'general'] ?? 10;
      const rb = roleOrder[byRef.get(b)?.weave_role ?? 'general'] ?? 10;
      return ra - rb || a.localeCompare(b);
    });

    // Track spatial Y/X coordinates of placed satellites per (anchorRef, side) so we only stagger colliding neighbors!
    const placedSideAnchors = new Map<string, number[]>();

    for (const ref of otherSats) {
      const cp = byRef.get(ref)!;
      const sc = compByRef.get(ref);
      const pat = sc ? patterns.get(sc.idx) : undefined;
      const geom = geomByRef?.get(ref);
      const rot = cp.suggested_rotation_deg;
      const role = pat?.role ?? cp.weave_role ?? 'general';
      const ancRef = pat?.anchorRef ?? cp.anchor_ref;
      const ancPlaced = ancRef ? placedMap.get(ancRef) : undefined;
      const ancGeom = ancRef ? geomByRef?.get(ancRef) : undefined;

      let targetX = snap10(blockStartX + 60);
      let targetY = rowAnchorY;
      let alignHint: DraftSlotAlignHint | undefined;

      if (role === 'series_rail_top') {
        targetX = snap10(cursorX + 40);
        targetY = snap10(rowAnchorY + 50);
      } else if (role === 'series_rail_bottom' && pat?.pairIdx !== undefined && built) {
        const topRef = built.comps[pat.pairIdx]?.ref;
        const topPlaced = topRef ? placedMap.get(topRef) : undefined;
        if (topPlaced) {
          targetX = topPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(topPlaced.box.minY - 30 - (myH.maxY - myH.minY) / 2);
        } else {
          targetX = snap10(cursorX + 40);
          targetY = snap10(rowAnchorY - 50);
        }
      } else if (role === 'divider_lo' && pat?.pairIdx !== undefined && built) {
        const hiRef = built.comps[pat.pairIdx]?.ref;
        const hiPlaced = hiRef ? placedMap.get(hiRef) : undefined;
        if (hiPlaced) {
          targetX = hiPlaced.x;
          const myH = bboxForPlacedSymbol(0, 0, rot, geom);
          targetY = snap10(hiPlaced.box.minY - 30 - (myH.maxY - myH.minY) / 2);
        }
      } else if (ancPlaced && ancRef) {
        const ancPinNum = pat?.anchorPinNumber;
        const ancPinWorld =
          ancPinNum ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ancPinNum, ancGeom) : null;
        const side: AttachSide = ancPinWorld?.side ?? pat?.anchorPinSide ?? cp.attach_side ?? 'R';
        const hasPortOnSide = portBearingSides.get(ancRef)?.has(side) ?? false;

        // Only stagger outward when another satellite on the same side is within 55 units along the perpendicular axis!
        const stagKey = `${ancRef}:${side}`;
        const prevCoords = placedSideAnchors.get(stagKey) ?? [];
        const refCoord = side === 'L' || side === 'R' ? (ancPinWorld?.y ?? ancPlaced.y) : (ancPinWorld?.x ?? ancPlaced.x);
        const nearCount = prevCoords.filter((v) => Math.abs(v - refCoord) < 55).length;
        prevCoords.push(refCoord);
        placedSideAnchors.set(stagKey, prevCoords);

        const baseGap = Math.round((hasPortOnSide ? 150 : role === 'downstream_ic' ? 110 : 70) * scale);
        const gap = snap10(baseGap + nearCount * Math.round(60 * scale));
        const dxDir = side === 'L' ? -1 : side === 'R' ? 1 : 0;
        const dyDir = side === 'T' ? 1 : side === 'B' ? -1 : 0;

        if (role === 'local_fb' || role === 'remote_fb') {
          targetX = ancPlaced.x;
          targetY = snap10(ancPlaced.box.maxY + Math.round(70 * scale));
        } else if (role === 'downstream_ic' && sc?.category === 'XTAL') {
          // Place crystal cleanly beside MCU's OSC pins with room underneath for its two load caps
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
          const sharedYs: number[] = [];
          const ancComp = compByRef.get(ancRef);
          if (ancComp) {
            for (const sp of sc.pins) {
              if (!sp.netName) continue;
              const n = netByName.get(sp.netName);
              if (!n || n.isPower || n.isGnd) continue;
              for (const ap of ancComp.pins) {
                if (ap.netName === sp.netName) {
                  const wp = worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, ap.number, ancGeom);
                  if (wp) sharedYs.push(wp.y);
                }
              }
            }
          }
          const meanY = sharedYs.length > 0 ? sharedYs.reduce((a, b) => a + b, 0) / sharedYs.length : (ancPinWorld?.y ?? ancPlaced.y);
          targetX = snap10(
            side === 'L'
              ? ancPlaced.box.minX - gap - myHalfW
              : ancPlaced.box.maxX + gap + myHalfW,
          );
          // Lift L/R-pinned crystal slightly above OSC rail so X1/X2 escape cleanly without wire-through-body
          targetY = snap10(meanY + Math.round(50 * scale));
        } else if (ancPinWorld) {
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;

          if (role === 'shunt_pulldown') {
            targetX = snap10(ancPinWorld.x + dxDir * gap);
            // Drop top pin 20 units below horizontal rail -> clean T-branch!
            targetY = snap10(ancPinWorld.y - 20 - myHalfH);
          } else if (role === 'shunt_pullup' || role === 'divider_hi') {
            targetX = snap10(ancPinWorld.x + dxDir * gap);
            targetY = snap10(ancPinWorld.y + 20 + myHalfH);
          } else {
            // series_passive inline along pin corridor
            targetX = snap10(ancPinWorld.x + dxDir * (gap + myHalfW));
            targetY = snap10(ancPinWorld.y + dyDir * (gap + myHalfH));
          }

          // Emit concrete ready-to-use align_hint referencing the exact matching pin!
          if (ancPinNum && sc && pat?.signalNet) {
            const myPin = sc.pins.find((p) => p.netName === pat.signalNet);
            if (myPin) {
              alignHint = {
                my_pin: myPin.number,
                to: `${ancRef}.${ancPinNum}`,
                gap,
              };
            }
          }
        } else {
          // Anchor exists without symbol pin coordinates -> place outside anchor bbox on attach side
          const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
          const myHalfW = (myBox0.maxX - myBox0.minX) / 2;
          const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
          if (side === 'L') {
            targetX = snap10(ancPlaced.box.minX - gap - myHalfW);
            targetY = snap10(ancPlaced.y + cp.rail_level_y * 60);
          } else if (side === 'R') {
            targetX = snap10(ancPlaced.box.maxX + gap + myHalfW);
            targetY = snap10(ancPlaced.y + cp.rail_level_y * 60);
          } else if (side === 'T') {
            targetX = snap10(ancPlaced.x + (nearCount - 0.5) * 70);
            targetY = snap10(ancPlaced.box.maxY + gap + myHalfH);
          } else {
            targetX = snap10(ancPlaced.x + (nearCount - 0.5) * 70);
            targetY = snap10(ancPlaced.box.minY - gap - myHalfH);
          }
        }
      } else {
        targetX = snap10(cursorX + cp.flow_rank_x * Math.min(usableW * 0.45, 240));
        targetY = snap10(
          Math.max(
            area.minY + 60,
            Math.min(area.maxY - 60, rowAnchorY + cp.rail_level_y * Math.min(usableH * 0.3, 140)),
          ),
        );
      }

      const placed = placeAtNearestFree(ref, targetX, targetY, rot, Math.round(25 * scale), 40, 40);
      placedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box });
      blkBoxes.push(placed.box);
      results.push({
        ref,
        x: placed.x,
        y: placed.y,
        rotation: rot,
        block_id: blk.block_id,
        role,
        ...(ancRef ? { anchor_ref: ancRef } : {}),
        ...(alignHint ? { align_hint: alignHint } : {}),
        ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
      });
    }

    // 3. Place decoupling cap banks cleanly (beside VIN/VOUT side for small ICs, or aligned bank below large ICs)
    for (const [ancRef, capRefs] of decoupleByAnchor.entries()) {
      const ancPlaced = placedMap.get(ancRef)!;
      const ancGeom = geomByRef?.get(ancRef);
      const useBelowBank = decMode === 'below_bank' || capRefs.length >= 4;

      if (useBelowBank) {
        const capSpacing = snap10(70 * scale);
        const bankCols = Math.min(6, capRefs.length);
        const bankWidth = (bankCols - 1) * capSpacing;
        const bankStartX = snap10(ancPlaced.x - bankWidth / 2);
        const bankBaseY = snap10(ancPlaced.box.minY - Math.round(110 * scale));

        for (let idx = 0; idx < capRefs.length; idx++) {
          const ref = capRefs[idx];
          const cp = byRef.get(ref)!;
          const rot = cp.suggested_rotation_deg;
          const col = idx % 6;
          const row = Math.floor(idx / 6);
          const tx = snap10(bankStartX + col * capSpacing);
          const ty = snap10(bankBaseY - row * Math.round(110 * scale));
          const placed = placeAtNearestFree(ref, tx, ty, rot, Math.round(25 * scale), 40, 40);
          placedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box });
          blkBoxes.push(placed.box);
          results.push({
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
      } else {
        // Group caps by their matched anchor pin side (L = input caps, R = output caps, T/B fallback)
        const bySide = new Map<AttachSide, string[]>();
        for (const ref of capRefs) {
          const sc = compByRef.get(ref);
          const pat = sc ? patterns.get(sc.idx) : undefined;
          const side: AttachSide = pat?.anchorPinSide ?? 'L';
          const arr = bySide.get(side) ?? [];
          arr.push(ref);
          bySide.set(side, arr);
        }

        for (const [side, sideCaps] of bySide.entries()) {
          const hasPort = portBearingSides.get(ancRef)?.has(side) ?? false;
          const baseOffset = Math.round((hasPort ? 150 : 70) * scale);
          const capStep = snap10(70 * scale);

          for (let idx = 0; idx < sideCaps.length; idx++) {
            const ref = sideCaps[idx];
            const cp = byRef.get(ref)!;
            const sc = compByRef.get(ref);
            const pat = sc ? patterns.get(sc.idx) : undefined;
            const geom = geomByRef?.get(ref);
            const rot = cp.suggested_rotation_deg;
            const myBox0 = bboxForPlacedSymbol(0, 0, rot, geom);
            const myHalfH = (myBox0.maxY - myBox0.minY) / 2;
            const ancPinWorld = pat?.anchorPinNumber
              ? worldPinForPlacedSymbol(ancPlaced.x, ancPlaced.y, ancPlaced.rotation, pat.anchorPinNumber, ancGeom)
              : null;

            let tx: number;
            let ty: number;
            if (side === 'L') {
              tx = snap10((ancPinWorld?.x ?? ancPlaced.box.minX) - baseOffset - idx * capStep);
              ty = snap10((ancPinWorld?.y ?? ancPlaced.y) - 20 - myHalfH);
            } else if (side === 'R') {
              tx = snap10((ancPinWorld?.x ?? ancPlaced.box.maxX) + baseOffset + idx * capStep);
              ty = snap10((ancPinWorld?.y ?? ancPlaced.y) - 20 - myHalfH);
            } else {
              tx = snap10(ancPlaced.x + (idx - (sideCaps.length - 1) / 2) * capStep);
              ty = snap10(ancPlaced.box.minY - Math.round(100 * scale));
            }

            let alignHint: DraftSlotAlignHint | undefined;
            if (pat?.anchorPinNumber && sc && pat.powerNet && (side === 'L' || side === 'R')) {
              const pwrPin = sc.pins.find((p) => p.netName === pat.powerNet);
              if (pwrPin) {
                alignHint = {
                  my_pin: pwrPin.number,
                  to: `${ancRef}.${pat.anchorPinNumber}`,
                  gap: snap10(baseOffset + idx * capStep),
                };
              }
            }

            const placed = placeAtNearestFree(ref, tx, ty, rot, Math.round(25 * scale), 40, 40);
            placedMap.set(ref, { x: placed.x, y: placed.y, rotation: rot, box: placed.box });
            blkBoxes.push(placed.box);
            results.push({
              ref,
              x: placed.x,
              y: placed.y,
              rotation: rot,
              block_id: blk.block_id,
              role: 'shunt_decouple',
              anchor_ref: ancRef,
              ...(alignHint ? { align_hint: alignHint } : {}),
              ...(cp.pose_note ? { pose_note: cp.pose_note } : {}),
            });
          }
        }
      }
    }

    if (blkBoxes.length > 0) {
      const blkMaxX = Math.max(...blkBoxes.map((b) => b.maxX));
      const blkMinY = Math.min(...blkBoxes.map((b) => b.minY));
      cursorX = snap10(Math.max(cursorX + 120, blkMaxX + Math.round(160 * scale)));
      rowMinY = Math.min(rowMinY, blkMinY);
    }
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
      powerFlags.push({ net: net.name, pins: pinStrings });
      continue;
    }

    const np = netPriorByName.get(net.name);
    const conf = np?.confidence ?? 0.7;

    // Single-pin external net on this page MUST be a NetPort (cross-page signal)
    if (net.compIndices.length <= 1) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: 1,
        reason: '跨页/单端外部信号',
      });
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

    const preferPort =
      (np?.policy === 'net_label' && maxSpan >= 280) ||
      (blockSpan > 1 && maxSpan >= 420 && net.compIndices.length >= 2) ||
      net.compIndices.length >= 5;

    if (preferPort) {
      netPorts.push({
        net: net.name,
        pins: pinStrings,
        confidence: conf,
        reason: blockSpan > 1 ? '跨子块远距信号，推荐用 NetPort 防长线交叉' : '高扇出总线信号',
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
  maxMicroBlockSize = 6,
): DraftMicroBlockPlan[] {
  const cap = Math.max(2, Math.min(8, maxMicroBlockSize));
  const slotByRef = new Map(slots.map((s) => [s.ref, s]));
  const compByRef = new Map(prior.components.map((c) => [c.ref, c]));
  const microBlocks: DraftMicroBlockPlan[] = [];
  let mbSeq = 1;

  for (const blk of prior.blocks) {
    const blkSlots = blk.refs.map((r) => slotByRef.get(r)).filter((s): s is DraftPlannedSlot => Boolean(s));
    if (blkSlots.length === 0) continue;

    const anchorSlot =
      blkSlots.find((s) => s.role === 'anchor') ??
      blkSlots.find((s) => s.role === 'series_rail_top') ??
      blkSlots[0];
    const anchorRef = anchorSlot.ref;

    if (blkSlots.length <= cap) {
      const mbId = mbSeq++;
      for (const s of blkSlots) s.micro_block_id = mbId;
      microBlocks.push({
        micro_block_id: mbId,
        logical_block_id: blk.block_id,
        label:
          blkSlots.length === 1
            ? `${anchorRef}`
            : `${anchorRef} 子块 (${blkSlots.length}颗)`,
        anchor: anchorRef,
        refs: blkSlots.map((s) => s.ref),
        placements: blkSlots,
      });
      continue;
    }

    // Large logical block (e.g. MCU + 18 passives): separate anchor+core, sub-anchors (e.g. XTAL+load caps),
    // remaining signal clusters, and decoupling bank so related parts never split across micro-blocks!
    const primaryAnchors = blkSlots.filter((s) => s.role === 'anchor');
    const subAnchors = blkSlots.filter((s) => s.role === 'downstream_ic');
    const decouples = blkSlots.filter((s) => s.role === 'shunt_decouple');
    const subAnchorRefSet = new Set(subAnchors.map((s) => s.ref));

    // Cohesive sub-anchor groups (e.g. Y1 crystal + C16 + C17 load caps stay in one micro-block!)
    const subAnchorGroups: DraftPlannedSlot[][] = [];
    const consumedBySub = new Set<DraftPlannedSlot>();
    for (const sa of subAnchors) {
      const children = blkSlots.filter(
        (s) => s !== sa && !decouples.includes(s) && s.anchor_ref === sa.ref,
      );
      if (children.length > 0) {
        const grp = [sa, ...children];
        subAnchorGroups.push(grp);
        for (const item of grp) consumedBySub.add(item);
      }
    }

    const coreSats = blkSlots.filter(
      (s) =>
        !primaryAnchors.includes(s) &&
        !decouples.includes(s) &&
        !consumedBySub.has(s) &&
        (!s.anchor_ref || !subAnchorRefSet.has(s.anchor_ref)),
    );

    // Sub-block 1: Primary anchor + direct core satellites up to cap
    const firstChunk: DraftPlannedSlot[] = [...primaryAnchors];
    const remainingSigs: DraftPlannedSlot[] = [];
    for (const s of coreSats) {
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

    // Cohesive sub-anchor micro-blocks (e.g. Y1 晶振与负载电容)
    for (const grp of subAnchorGroups) {
      for (let i = 0; i < grp.length; i += cap) {
        const chunk = grp.slice(i, i + cap);
        const mbId = mbSeq++;
        for (const s of chunk) s.micro_block_id = mbId;
        const saRef = grp[0].ref;
        const isXtal = compByRef.get(saRef)?.category === 'XTAL';
        microBlocks.push({
          micro_block_id: mbId,
          logical_block_id: blk.block_id,
          label: `${anchorRef} ${isXtal ? `${saRef} 晶振支路` : `${saRef} 子支路`} (${chunk.length}颗)`,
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

  const microBlocks = splitIntoMicroBlocks(prior, bestSlots, params.maxMicroBlockSize ?? 6);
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
    return {
      idx,
      ref: c.ref,
      value,
      category,
      xMm: c.x * EDA_UNIT_TO_MM,
      yMm: -c.y * EDA_UNIT_TO_MM,
      bodyBox: edaBoxToYDownMm(c.bodyBBox),
      fullBox: edaBoxToYDownMm(c.fullBBox),
      ...(c.refTextBBox ? { refTextBox: edaBoxToYDownMm(c.refTextBBox) } : {}),
      ...(c.valTextBBox ? { valTextBox: edaBoxToYDownMm(c.valTextBBox) } : {}),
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
    const tBox = fp.textBBox ? edaBoxToYDownMm(fp.textBBox) : undefined;
    if (tBox) allTextBoxes.push({ owner: -1, box: tBox });

    if (fp.kind === 'netflag') {
      const isGndFlag = cls.isGnd || cls.isNegRail || (fp.componentName ?? '').toLowerCase().includes('ground');
      // EasyEDA Pro verified convention:
      //   Ground flag: stored 0 -> down(270), 90 -> right(0), 180 -> up(90), 270 -> left(180) => (rot + 270) % 360
      //   Power flag:  stored 0 -> up(90), 90 -> left(180), 180 -> down(270), 270 -> right(0) => (rot + 90) % 360
      const edaOutAngle = normalizeRotation90(fp.rotation + (isGndFlag ? 270 : 90));
      const v = dirVectorFromRotation(edaOutAngle);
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
    }
  }
  for (const lb of page.standaloneLabels ?? []) {
    if (lb.text) labelNets.add(lb.text);
    if (lb.bbox) allTextBoxes.push({ owner: -1, box: edaBoxToYDownMm(lb.bbox) });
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
  for (let si = 0; si < wireSegs.length; si++) {
    const [x1, y1, x2, y2] = wireSegs[si];
    const ka = ptKey(x1, y1);
    const kb = ptKey(x2, y2);
    for (let ci = 0; ci < nC; ci++) {
      if (compPinPts[ci].has(ka) || compPinPts[ci].has(kb)) pinSegMap[ci].push(si);
    }
  }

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

  for (let ci = 0; ci < nC; ci++) {
    const c = comps[ci];
    const b = ci * CRITIC_NODE_FEAT_DIM;
    const bw = Math.max(1.0, c.bodyBox[2] - c.bodyBox[0]);
    const bh = Math.max(1.0, c.bodyBox[3] - c.bodyBox[1]);

    // [0..10]: Normalized sheet pos, size, orientation, category
    feats[b + 0] = (c.xMm - minX) / spanX;
    feats[b + 1] = (c.yMm - minY) / spanY;
    feats[b + 2] = Math.min(bw / 40.0, 2.0);
    feats[b + 3] = Math.min(bh / 40.0, 2.0);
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
    let wrongPwrFlag = 0, totPwrFlag = 0, inv2PinPwr = 0, pwrPinDown = 0, gndPinUp = 0;
    for (const sp of c.pins) {
      const nearPwrs = sp.clusterId > 0
        ? (pwrByCluster.get(sp.clusterId) ?? [])
        : pwrSymbols.filter((pw) => Math.hypot(pw.xMm - sp.xMm, pw.yMm - sp.yMm) <= 10.0);
      for (const pw of nearPwrs) {
        if (Math.hypot(pw.xMm - sp.xMm, pw.yMm - sp.yMm) > 35.0) continue;
        totPwrFlag++;
        if (pw.isGnd || pw.isNegRail) {
          if (!(pw.dirDy > 0.3 && Math.abs(pw.dirDy) >= Math.abs(pw.dirDx) * 0.8)) wrongPwrFlag++;
        } else if (pw.isPower) {
          if (!(pw.dirDy < -0.3 && Math.abs(pw.dirDy) >= Math.abs(pw.dirDx) * 0.8)) wrongPwrFlag++;
        }
      }
      const no = sp.netName ? netByName.get(sp.netName) : undefined;
      if (no) {
        if (no.isPower && !no.isNegRail && sp.outDy > 0.5) pwrPinDown++;
        if ((no.isGnd || no.isNegRail) && sp.outDy < -0.5) gndPinUp++;
      }
    }
    if (c.pins.length === 2) {
      const [p0, p1] = c.pins;
      const no0 = p0.netName ? netByName.get(p0.netName) : undefined;
      const no1 = p1.netName ? netByName.get(p1.netName) : undefined;
      if (no0 && no1) {
        const p0Pwr = no0.isPower && !no0.isNegRail;
        const p1Pwr = no1.isPower && !no1.isNegRail;
        const p0Gnd = no0.isGnd || no0.isNegRail;
        const p1Gnd = no1.isGnd || no1.isNegRail;
        if ((p0Pwr && p0.yMm > p1.yMm + 1.0) || (p1Pwr && p1.yMm > p0.yMm + 1.0)) inv2PinPwr = 1.0;
        if ((p0Gnd && p0.yMm < p1.yMm - 1.0) || (p1Gnd && p1.yMm < p0.yMm - 1.0)) inv2PinPwr = 1.0;
      }
    }
    feats[b + 11] = wrongPwrFlag / Math.max(1, totPwrFlag);
    feats[b + 12] = inv2PinPwr;
    feats[b + 13] = Math.min(1.0, pwrPinDown / Math.max(1, c.pins.length));
    feats[b + 14] = Math.min(1.0, gndPinUp / Math.max(1, c.pins.length));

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
    feats[b + 19] = Math.min(1.0, tornLbls / 3.0);
    feats[b + 20] = Math.min(1.0, longWires / 2.0);
    feats[b + 21] = lblNets / Math.max(1, totSigNets);
    feats[b + 22] = Math.min(1.0, Math.log1p(incWireLen) / 6.0);

    // [23..26]: Mode 3 Wire through body / overlap / 4-way / crossings
    let wtb = 0;
    for (const [x1, y1, x2, y2] of wireSegs) {
      if (compPinPts[ci].has(ptKey(x1, y1)) || compPinPts[ci].has(ptKey(x2, y2))) continue;
      if (segHitsBoxMm(x1, y1, x2, y2, c.bodyBox, 0.5)) wtb++;
    }
    let compOv = 0;
    for (let cj = 0; cj < nC; cj++) {
      if (cj !== ci && boxOverlapMm(c.bodyBox, comps[cj].bodyBox, 0.5)) compOv++;
    }
    const near4Way = fourWayPts.filter(([jx, jy]) => Math.hypot(jx - c.xMm, jy - c.yMm) < 28.0).length;
    const incCross = pinSegMap[ci].reduce((acc, si) => acc + segCrossCnt[si], 0);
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
    const gxRes = Math.abs(c.xMm - Math.round(c.xMm / 1.27) * 1.27);
    const gyRes = Math.abs(c.yMm - Math.round(c.yMm / 1.27) * 1.27);
    feats[b + 35] = Math.min(1.0, (gxRes + gyRes) / 1.27);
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
  opts: { topK?: number; registry?: NeuralModelRegistry } = {},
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

  const perComp: DraftJudgeWorstComponent[] = [];
  for (let ci = 0; ci < built.nComps; ci++) {
    let bestModeIdx = 0;
    let bestProb = -1;
    const probs = {} as Record<CriticDefectMode, number>;
    for (let m = 0; m < CRITIC_DEFECT_MODES.length; m++) {
      const p = sigmoid(defectLogits[ci * CRITIC_DEFECT_MODES.length + m]);
      const mode = CRITIC_DEFECT_MODES[m];
      probs[mode] = Number(p.toFixed(4));
      if (p > bestProb) {
        bestProb = p;
        bestModeIdx = m;
      }
      if (p >= 0.5) defectSummary[mode] += 1;
    }
    perComp.push({
      ref: built.refs[ci],
      defect_score: Number(bestProb.toFixed(4)),
      primary_defect: CRITIC_DEFECT_MODES[bestModeIdx],
      defect_probs: probs,
    });
  }

  perComp.sort((a, b) => b.defect_score - a.defect_score || a.ref.localeCompare(b.ref));
  const topK = Math.max(1, Math.min(opts.topK ?? 5, perComp.length));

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
 * Determine whether a `power_gnd_inverted` alert on `ref` is ONLY caused by a legitimate top-edge
 * upward 180° GND symbol (which our EasyEDA drawing spec explicitly permits) rather than an actual
 * upside-down 2-pin part or downward power symbol.
 */
function isLegitimateUpwardGndOnly(ref: string, page: DraftJudgePageInput): boolean {
  const comp = page.components.find((c) => c.ref.toUpperCase() === ref.toUpperCase());
  if (!comp) return false;

  // Check if any nearby power (non-GND) flag points DOWN -> ALWAYS a real defect!
  for (const fp of page.flagsAndPorts ?? []) {
    if (fp.kind !== 'netflag') continue;
    const cls = classifySchNet(fp.net);
    const isGnd = cls.isGnd || cls.isNegRail || (fp.componentName ?? '').toLowerCase().includes('ground');
    if (isGnd) continue;
    const nearComp = comp.pins.some((p) => Math.hypot(fp.x - p.x, fp.y - p.y) <= 100);
    if (!nearComp) continue;
    const pwrOut = normalizeRotation90(fp.rotation + 90);
    if (pwrOut === 270) return false; // downward power flag is strictly bad!
  }

  // Check if a 2-pin part has Power pin strictly below other pin -> ALWAYS a real defect!
  if (comp.pins.length === 2) {
    const [p0, p1] = comp.pins;
    const resolvePinNet = (p: DraftJudgePinInput): string => {
      if (p.netName) return p.netName;
      if (page.netPins) {
        for (const [net, entries] of page.netPins.entries()) {
          if (entries.some((e) => e.designator.toUpperCase() === comp.ref.toUpperCase() && e.pin.toUpperCase() === p.pinNumber.toUpperCase())) {
            return net;
          }
        }
      }
      // Also check nearby netflags directly on or stub-connected to this pin
      for (const fp of page.flagsAndPorts ?? []) {
        if (fp.kind === 'netflag' && Math.hypot(fp.x - p.x, fp.y - p.y) <= 60) {
          return fp.net;
        }
      }
      return '';
    };
    const c0 = classifySchNet(resolvePinNet(p0));
    const c1 = classifySchNet(resolvePinNet(p1));
    const p0Pwr = c0.isPower && !c0.isNegRail;
    const p1Pwr = c1.isPower && !c1.isNegRail;
    // EasyEDA +Y UP: power pin BELOW other pin is strictly bad
    if ((p0Pwr && p0.y < p1.y - 5) || (p1Pwr && p1.y < p0.y - 5)) return false;
    // Power + GND 2-pin cap upside down (GND above Power) is strictly bad
    const p0Gnd = c0.isGnd || c0.isNegRail;
    const p1Gnd = c1.isGnd || c1.isNegRail;
    if ((p0Pwr && p1Gnd && p1.y > p0.y + 5) || (p1Pwr && p0Gnd && p0.y > p1.y + 5)) return false;
  }

  // For multi-pin ICs/connectors with a top-edge GND pin (y >= top 25% of pins) and upward 180° GND flag -> legitimate!
  if (comp.pins.length >= 3) {
    const maxY = Math.max(...comp.pins.map((p) => p.y));
    const minY = Math.min(...comp.pins.map((p) => p.y));
    const topThreshold = maxY - Math.max(20, (maxY - minY) * 0.25);
    const hasTopUpGnd = (page.flagsAndPorts ?? []).some((fp) => {
      if (fp.kind !== 'netflag') return false;
      const cls = classifySchNet(fp.net);
      const isGnd = cls.isGnd || cls.isNegRail || (fp.componentName ?? '').toLowerCase().includes('ground');
      if (!isGnd) return false;
      const gndOut = normalizeRotation90(fp.rotation + 270);
      if (gndOut !== 90) return false; // pointing UP (180° GND)
      return comp.pins.some((p) => p.y >= topThreshold && Math.hypot(fp.x - p.x, fp.y - p.y) <= 80);
    });
    if (hasTopUpGnd) return true;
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
    if (w.primary_defect === 'power_gnd_inverted' && page && isLegitimateUpwardGndOnly(w.ref, page)) {
      continue;
    }

    const comp = page?.components.find((c) => c.ref.toUpperCase() === w.ref.toUpperCase());
    const isTwoPin = comp ? comp.pins.length === 2 : undefined;

    let fixHint: string;
    let suggestedRotDelta: 180 | undefined;
    switch (w.primary_defect) {
      case 'power_gnd_inverted':
        if (isTwoPin) {
          suggestedRotDelta = 180;
          fixHint = `${w.ref} 疑似电源/地上下倒置：请核对电源脚朝上、地脚朝下，可用 eda_sch_edit 旋转 180° 后重连`;
        } else {
          fixHint = `${w.ref} 周边电源/地符号朝向异常：确保电源符朝上正立（勿倒挂），地符常规朝下`;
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

  const status: LiveDraftJudgeFeedback['status'] =
    alerts.length > 0 || report.readability_index < 45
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
    ...(wiringAdvisories.length > 0 ? { wiring_advisories: wiringAdvisories.slice(0, 4) } : {}),
  };
}
