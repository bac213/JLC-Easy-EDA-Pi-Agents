// Extracted from schNeuralAdvisor.ts
import type { PinSide } from '../edaGeometry.js';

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

export const SCH_CAT_TO_IDX: Record<SchCategory, number> = {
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
export const CANON_REF_VAL_H_MM = 1.6;
export const CANON_REF_VAL_CHAR_W_MM = 0.92;
export const CANON_REF_VAL_MIN_W_MM = 2.5;
export const CANON_VERT_2PIN_PAD_X_MM = 0.6;
export const CANON_VERT_2PIN_HALF_DY_MM = 0.9;
export const CANON_HORIZ_PAD_Y_MM = 0.5;

export const CANON_SIG_LABEL_H_MM = 1.8;
const CANON_SIG_LABEL_CHAR_W_MM = 1.15;
const CANON_SIG_LABEL_BASE_W_MM = 2.5;
export const CANON_SIG_LABEL_MIN_W_MM = 3.5;

export const CANON_PWR_FLAG_OFFSET_MM = 2.4;
export const CANON_PWR_FLAG_H_MM = 1.6;
const CANON_PWR_FLAG_CHAR_W_MM = 0.9;
export const CANON_PWR_FLAG_MIN_W_MM = 2.5;
export const CANON_PWR_SYMBOL_CLEARANCE_MM = 3.8;
export const CANON_GND_SYMBOL_H_MM = 3.8;

const V4_AUTO_NET_RE = /^(?:Net-?\(|unconnected-|N\$\d+|_\d+|NET_?\d+|anon_?\d+|\$N\d+|UNNAMED)/i;

function cleanV4LabelText(name: string): string {
  let s = String(name ?? '').trim();
  const slash = s.lastIndexOf('/');
  if (slash >= 0) s = s.slice(slash + 1).trim();
  if (s.startsWith('{') && s.endsWith('}')) s = s.slice(1, -1).trim();
  return s;
}

export function isExplicitSignalNetNameV4(name: string): boolean {
  const s = cleanV4LabelText(name);
  if (s.length < 2) return false;
  return !V4_AUTO_NET_RE.test(s);
}

export function estimateSignalLabelWidthMm(netName: string): number {
  const s = cleanV4LabelText(netName);
  if (!s) return 0;
  return Math.round(Math.max(CANON_SIG_LABEL_MIN_W_MM, s.length * CANON_SIG_LABEL_CHAR_W_MM + CANON_SIG_LABEL_BASE_W_MM) * 1000) / 1000;
}

export function estimatePowerFlagWidthMm(railName: string): number {
  const s = cleanV4LabelText(railName) || 'PWR';
  return Math.round(Math.max(CANON_PWR_FLAG_MIN_W_MM, s.length * CANON_PWR_FLAG_CHAR_W_MM) * 1000) / 1000;
}

import {
  classifySchNetCanonical,
  cleanSchNetName,
  isLocalSeriesRailNet,
} from '../schNetClassifier.js';
export { cleanSchNetName, isLocalSeriesRailNet };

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

export function normalizeElecType(dir?: string): string {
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

export function pinSideToCode(side: PinSide | AttachSide | undefined): AttachSide {
  if (side === 'L' || side === 'left') return 'L';
  if (side === 'R' || side === 'right') return 'R';
  if (side === 'T' || side === 'top') return 'T';
  if (side === 'B' || side === 'bottom') return 'B';
  return 'L';
}

export function sigmoid(x: number): number {
  const c = Math.max(-15, Math.min(15, x));
  return 1 / (1 + Math.exp(-c));
}

export function softmax(arr: readonly number[]): number[] {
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
