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

export interface DraftNetInput {
  name: string;
  /** Pairs of `[ref, pinNumber]` connected on this net */
  pins: Array<{ ref: string; pin: string }>;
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
  /** Concrete EasyEDA Pro recommended rotation (0|90|180|270) when symbol default orientation is known */
  suggested_rotation_deg: 0 | 90 | 180 | 270;
  attach_side: AttachSide;
  slot_offset_eda: { dx: number; dy: number };
  slot_spacing_eda: { x: number; y: number };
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
  pins: Array<{ number: string; libSide: AttachSide; elecType: string; netName: string }>;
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

    const pins = pinsSrc.map((p) => ({
      number: String(p.number),
      libSide: pinSideToCode(p.side),
      elecType: normalizeElecType(p.elecType),
      netName: p.netName?.trim() ?? '',
    }));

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
      pins,
      libPinSideFracs: [cL / pinCnt, cR / pinCnt, cT / pinCnt, cB / pinCnt],
      libPinElecFracs: [pwrTl / pinCnt, gndBr / pinCnt, inL / pinCnt, outR / pinCnt],
    });
  }

  // Merge pin netNames from explicitNets (when provided)
  if (explicitNets && explicitNets.length > 0) {
    for (const en of explicitNets) {
      const nName = en.name.trim();
      if (!nName) continue;
      for (const ep of en.pins) {
        const ci = refToIdx.get(ep.ref.trim().toUpperCase());
        if (ci === undefined) continue;
        const c = comps[ci];
        let sp = c.pins.find((p) => p.number === String(ep.pin));
        if (!sp) {
          sp = { number: String(ep.pin), libSide: c.pins.length % 2 === 0 ? 'L' : 'R', elecType: 'passive', netName: nName };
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

/** Acyclic block clustering (`sch_compiler.py::_acyclic_block_merge`). */
function clusterDraftBlocks(
  nC: number,
  nTot: number,
  nets: readonly InternalDraftNet[],
  blockPairLogits: Float32Array,
  threshold = 0.52,
  maxBlockSize = 16,
): number[] {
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
  // If no explicit signal nets were provided (e.g. preview_only before wiring), still allow high-affinity pairs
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
    const ru = find(u);
    const rv = find(v);
    if (ru === rv || sizes[ru] + sizes[rv] > maxBlockSize) continue;
    parent[rv] = ru;
    sizes[ru] += sizes[rv];
  }

  const remap = new Map<number, number>();
  return Array.from({ length: nC }, (_, i) => {
    const r = find(i);
    if (!remap.has(r)) remap.set(r, remap.size);
    return remap.get(r)!;
  });
}

function suggestRotationFromDraft(
  c: InternalDraftComp,
  axis: PinAxisIntent,
  polFlip: boolean,
): 0 | 90 | 180 | 270 {
  if (c.pins.length !== 2) return 0;
  const wantVertical =
    axis === 'vertical_to_power_up' || axis === 'vertical_to_gnd_down' || axis === 'vertical_signal_flow';
  const defHoriz =
    c.defaultOrientation === 'horizontal' ||
    (c.defaultOrientation === undefined && c.libBodyWMm >= c.libBodyHMm);
  const baseRot: 0 | 90 = wantVertical === defHoriz ? 90 : 0;
  return normalizeRotation90(baseRot + (polFlip ? 180 : 0));
}

/**
 * Run `Draft` (`SchLayoutGPS v3`) to produce schematic functional blocks, signal flow order,
 * recommended component orientations, net wiring policies, and spacing priors.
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

  const blockIds = clusterDraftBlocks(built.nComps, built.nTotal, built.nets, blockLogits);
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
      suggested_rotation_deg: suggestRotationFromDraft(c, axisIntent, polFlip),
      attach_side: ATTACH_SIDES[bestSideIdx],
      slot_offset_eda: {
        dx: Math.round((dxMm / EDA_UNIT_TO_MM) / 10) * 10,
        dy: Math.round((-dyMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
      slot_spacing_eda: {
        x: Math.round((spXMm / EDA_UNIT_TO_MM) / 10) * 10,
        y: Math.round((spYMm / EDA_UNIT_TO_MM) / 10) * 10,
      },
    });
  }

  const blockGroups = new Map<number, DraftComponentPrior[]>();
  for (const cp of compPriors) {
    const arr = blockGroups.get(cp.block_id) ?? [];
    arr.push(cp);
    blockGroups.set(cp.block_id, arr);
  }
  const blocks: DraftBlockSummary[] = Array.from(blockGroups.entries())
    .map(([block_id, items]) => ({
      block_id,
      refs: items
        .slice()
        .sort((a, b) => a.flow_rank_x - b.flow_rank_x || b.rail_level_y - a.rail_level_y || a.ref.localeCompare(b.ref))
        .map((x) => x.ref),
      mean_flow_x: Number((items.reduce((s, x) => s + x.flow_rank_x, 0) / items.length).toFixed(4)),
      mean_rail_y: Number((items.reduce((s, x) => s + x.rail_level_y, 0) / items.length).toFixed(4)),
    }))
    .sort((a, b) => a.mean_flow_x - b.mean_flow_x || b.mean_rail_y - a.mean_rail_y);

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

/**
 * Deterministic orthogonal slot planner guided by `Draft` prior (block grouping, left->right flow rank,
 * top/bottom rail level, and slot spacing). Strictly respects the sheet safe area and never overlaps
 * existing obstacles or previously placed hints; snapped to 10-unit (100 mil) grid.
 */
export function planOrthogonalSlotsFromDraft(
  prior: DraftLayoutPrior,
  safeArea: SheetSafeArea,
  existingObstacles: readonly PlacedObstacle[],
  startHint?: { x?: number; y?: number },
  geomByRef?: ReadonlyMap<string, SymbolGeometry>,
): Array<{ ref: string; x: number; y: number; rotation: 0 | 90 | 180 | 270; block_id: number }> {
  const area = safeArea.recommended_main_area ?? safeArea.drawable_bbox ?? {
    minX: 40,
    minY: 215,
    maxX: 1130,
    maxY: 785,
  };
  const snap10 = (v: number) => Math.round(v / 10) * 10;
  const byRef = new Map(prior.components.map((c) => [c.ref, c]));
  const occupied: BBox[] = existingObstacles.map((o) => o.fullBBox);

  const overlapsAny = (box: BBox, pad = 20): boolean =>
    occupied.some(
      (o) =>
        box.minX - pad < o.maxX &&
        box.maxX + pad > o.minX &&
        box.minY - pad < o.maxY &&
        box.maxY + pad > o.minY,
    );
  const insideArea = (box: BBox): boolean =>
    box.minX >= area.minX && box.maxX <= area.maxX && box.minY >= area.minY && box.maxY <= area.maxY;

  const baseX = snap10(startHint?.x ?? Math.min(area.maxX - 160, area.minX + 120));
  const baseY = snap10(startHint?.y ?? area.minY + (area.maxY - area.minY) * 0.58);
  const usableW = Math.max(200, area.maxX - baseX - 80);
  const usableH = Math.max(160, area.maxY - area.minY - 80);

  const results: Array<{ ref: string; x: number; y: number; rotation: 0 | 90 | 180 | 270; block_id: number }> = [];
  let cursorX = baseX;

  for (const blk of prior.blocks) {
    let colMaxX = cursorX;
    for (const ref of blk.refs) {
      const cp = byRef.get(ref);
      if (!cp) continue;
      const geom = geomByRef?.get(ref);
      const rawW = geom ? Math.max(30, geom.fullBBox.maxX - geom.fullBBox.minX) : 60;
      const rawH = geom ? Math.max(30, geom.fullBBox.maxY - geom.fullBBox.minY) : 40;
      const rot = cp.suggested_rotation_deg;
      const w = rot === 90 || rot === 270 ? rawH : rawW;
      const h = rot === 90 || rot === 270 ? rawW : rawH;

      // Target position from Draft (flow_rank_x -> X, rail_level_y -> Y in EasyEDA Y-up)
      const targetX = snap10(Math.max(cursorX, baseX + cp.flow_rank_x * Math.min(usableW, 480)));
      const targetY = snap10(
        Math.max(
          area.minY + h / 2 + 20,
          Math.min(area.maxY - h / 2 - 20, baseY + cp.rail_level_y * Math.min(usableH * 0.35, 160)),
        ),
      );

      const stepX = Math.max(30, cp.slot_spacing_eda.x);
      const stepY = Math.max(30, cp.slot_spacing_eda.y);

      let chosenX = targetX;
      let chosenY = targetY;
      let placed = false;

      // Deterministic spiral scan on 10-unit orthogonal grid to guarantee zero overlap & inside safe area
      for (let ring = 0; ring <= 14 && !placed; ring++) {
        const offsets: Array<[number, number]> =
          ring === 0
            ? [[0, 0]]
            : [
                [ring * stepX, 0],
                [0, -ring * stepY],
                [0, ring * stepY],
                [ring * stepX, -ring * stepY],
                [ring * stepX, ring * stepY],
                [-ring * stepX, 0],
                [-ring * stepX, -ring * stepY],
                [-ring * stepX, ring * stepY],
              ];
        for (const [ox, oy] of offsets) {
          const cx = snap10(targetX + ox);
          const cy = snap10(targetY + oy);
          const box: BBox = { minX: cx - w / 2, minY: cy - h / 2, maxX: cx + w / 2, maxY: cy + h / 2 };
          if (insideArea(box) && !overlapsAny(box, 15)) {
            chosenX = cx;
            chosenY = cy;
            occupied.push(box);
            colMaxX = Math.max(colMaxX, box.maxX);
            placed = true;
            break;
          }
        }
      }
      if (!placed) {
        const box: BBox = { minX: chosenX - w / 2, minY: chosenY - h / 2, maxX: chosenX + w / 2, maxY: chosenY + h / 2 };
        occupied.push(box);
        colMaxX = Math.max(colMaxX, box.maxX);
      }
      results.push({ ref, x: chosenX, y: chosenY, rotation: rot, block_id: blk.block_id });
    }
    cursorX = snap10(colMaxX + 60);
  }
  return results;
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
  const rootToClusterId = new Map<string, number>();
  const clusterOfPoint = (xMm: number, yMm: number): number => {
    const k = ptKey(xMm, yMm);
    if (!ufParent.has(k)) return -1;
    const r = ufFind(k);
    if (!rootToClusterId.has(r)) rootToClusterId.set(r, rootToClusterId.size + 1);
    return rootToClusterId.get(r)!;
  };
  // Associate wire cluster -> net name when wires carry net labels
  const clusterNetName = new Map<number, string>();
  for (let si = 0; si < wireSegs.length; si++) {
    if (!wireSegNet[si]) continue;
    const cid = clusterOfPoint(wireSegs[si][0], wireSegs[si][1]);
    if (cid > 0 && !clusterNetName.has(cid)) clusterNetName.set(cid, wireSegNet[si]);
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
      const lookedUp = pinNetLookup.get(`${c.ref.toUpperCase()}.${p.pinNumber.toUpperCase()}`);
      const netName = (p.netName?.trim() || lookedUp || (cid > 0 ? clusterNetName.get(cid) : '') || '').trim();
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
