/**
 * Platform-independent EasyEDA Pro `Scene` -> Subcircuit GNN subgraph extractor,
 * Hybrid Rule+GNN fusion layer, and Stage 1 / Stage 3 advisory summarizers.
 *
 * STRICT ZERO-LEAKAGE GUARANTEE:
 * Never feeds global passive placement coordinates or semantic net-name strings
 * (beyond universal `isPower` / `isGnd` flags) to the ONNX model. IC pin local
 * coordinates are recovered strictly by unrotating `(pin - body)` into the IC's
 * intrinsic footprint frame.
 */

import {
  inferSubcircuitGnnWithRustWorker,
  type RustGnnPairInput,
} from './rustCoreBridge.js';
import type { Body, Scene } from './scene.js';

export const COMP_CATEGORIES = [
  'IC',
  'R',
  'C',
  'L',
  'FB',
  'XTAL',
  'TVS',
  'CONN',
  'OTHER',
] as const;
export type CompCategory = (typeof COMP_CATEGORIES)[number];

const COMP_CAT_TO_IDX: Record<CompCategory, number> = {
  IC: 0,
  R: 1,
  C: 2,
  L: 3,
  FB: 4,
  XTAL: 5,
  TVS: 6,
  CONN: 7,
  OTHER: 8,
};

export const ROLE_CLASSES = [
  'hf_decoupling',
  'bulk_decoupling',
  'rc_lc_filter_feed',
  'diff_pair_leg',
  'diff_bridge_cap',
  'xtal_load_cap',
  'dcdc_power_loop',
  'esd_protection',
  'pull_bias_series',
  'other',
] as const;
export type SubcircuitRole = (typeof ROLE_CLASSES)[number];

const PASSIVE_CATS = new Set<CompCategory>(['R', 'C', 'L', 'FB', 'XTAL', 'TVS']);
const NODE_FEAT_DIM = 32;

// ---------------------------------------------------------------------------
// Universal Net & Component Classification (exact port of tools/pcb-gnn-lab/src/schema.py)
// ---------------------------------------------------------------------------

const GND_EXACT = new Set([
  'gnd', 'agnd', 'dgnd', 'pgnd', 'sgnd', 'cgnd', 'egnd', 'fgnd', 'hgnd', 'lgnd',
  'vss', 'avss', 'dvss', 'pvss', 'gnda', 'gndd', 'gndp', 'gnds', 'gnd_a', 'gnd_d',
  'gnd_p', 'gnd_iso', 'gnd_pwr', 'gnd_ref', 'gnd_earth', 'earth', 'chassis',
  '0v', '0v0', 'com', 'gnd1', 'gnd2', 'gnd3', 'gnd_usb', 'gnd_audio', 'gnd_ana',
  'gnd_dig', 'vssa', 'vssd', 'vss_a', 'vss_d', 'gnd_hv', 'gnd_lv', 'gnd_sys',
  'gnd_bat', 'bat-', 'vbat-', 'vin-', 'vout-', 'pgnd1', 'pgnd2',
]);

const GND_RE =
  /(^|[/_.\-\s])(gnd|agnd|dgnd|pgnd|sgnd|vss|avss|dvss|pvss|vssa|vssd|earth|chassis|0v)([0-9a-z]*$|[/_.\-\s])/i;

const PWR_RE =
  /(^|[/_.\-\s])(vcc[0-9a-z]*|vdd[0-9a-z]*|avdd[0-9a-z]*|dvdd[0-9a-z]*|pvdd[0-9a-z]*|iovdd[0-9a-z]*|avcc[0-9a-z]*|dvcc[0-9a-z]*|vdda[0-9a-z]*|vddd[0-9a-z]*|vddio[0-9a-z]*|vddcore[0-9a-z]*|vbat[0-9a-z]*|batt[0-9a-z]*|bat\+|vbus[0-9a-z]*|vin[0-9a-z]*|vout[0-9a-z]*|vsys[0-9a-z]*|vreg[0-9a-z]*|vref[0-9a-z]*|vcca[0-9a-z]*|vccb[0-9a-z]*|vcore[0-9a-z]*|vaux[0-9a-z]*|vusb[0-9a-z]*|vled[0-9a-z]*|vmot[0-9a-z]*|vdrv[0-9a-z]*|vpp|vee|avss_n|pwr[0-9a-z]*|power[0-9a-z]*|rail[0-9a-z]*|5v[0-9a-z]*|3v3[0-9a-z]*|3\.3v[0-9a-z]*|1v8[0-9a-z]*|1\.8v[0-9a-z]*|2v5[0-9a-z]*|2\.5v[0-9a-z]*|1v2[0-9a-z]*|1\.2v[0-9a-z]*|1v5[0-9a-z]*|12v[0-9a-z]*|24v[0-9a-z]*|9v[0-9a-z]*|15v[0-9a-z]*|48v[0-9a-z]*|a3v3|d3v3|a5v|d5v|\+[0-9]+(\.[0-9]+)?v[0-9a-z]*|\-[0-9]+(\.[0-9]+)?v[0-9a-z]*|\+3v3[0-9a-z]*|\+5v[0-9a-z]*|\+12v[0-9a-z]*|\+1v8[0-9a-z]*|\+2v5[0-9a-z]*|\-5v[0-9a-z]*|\-12v[0-9a-z]*|\-15v[0-9a-z]*)($|[/_.\-\s])/i;

const NON_PWR_SIGNAL_RE =
  /(det|sense|en|enable|pg|pgood|ok|fault|stat|flag|irq|int|rst|reset|clk|scl|sda|mosi|miso|tx|rx|pwm|adc|dac|led|btn|sw$|sw_|lx$|boot|bst)/i;

// Fix 1 (v2): V_<domain> power-rail patterns & strict sense/control negative guards (exact port of schema_v2.py)
const V_NON_PWR_PREFIX_RE =
  /^v_?(?:sense|det|detect|mon|monitor|fb|feedback|div|divider|adc|dac|en|enable|pg|pgood|ok|fault|stat|status|flag|irq|int|rst|reset|clk|pwm|comp|sw|lx|boot|bst|test|meas|read|chk|check|ctrl|ctl|sig)(?:_|$|[0-9])/i;

const NON_PWR_TAIL_RE =
  /(?:_|-|\/)(?:sense|det|detect|mon|monitor|fb|feedback|div|divider|adc|en|enable|pg|pgood|fault|stat|status|flag|irq|int|rst|reset|clk|pwm|ok|chk|check|ctrl|ctl|comp|boot|bst|meas)(?:[0-9]*)$/i;

const V_DOMAIN_PWR_RE =
  /(?:^|[/_.\-\s])v_(?:imu|ana|analog|dig|digital|io|bat|batt|sys|ref|bus|mem|core|aux|rf|mcu|cpu|fpga|sensor|led|drv|driver|logic|audio|aud|amp|dac|codec|motor|mot|usb|ext|int|main|reg|ldo|pwr|power|vcc|vdd|rail|out|in|hv|lv|pos|neg|cam|disp|lcd|oled|sd|eth|can|gps|gnss|lora|ble|wifi|ser|servo|iso|buck|boost|chg|5v\d*|3v3\d*|3\.3v?|1v8\d*|1\.8v?|2v5\d*|2\.5v?|1v2\d*|1\.2v?|1v5\d*|12v\d*|24v\d*|9v\d*|15v\d*|48v\d*)(?:_[0-9a-z]+)*(?:$|[/_.\-\s])/i;

const MID_NON_PWR_SEG_RE = /(?:^|_)(?:sense|det|mon|fb|div|adc|pgood|fault|irq|pwm)(?:_|$)/i;

function cleanNetName(name: string): string {
  const s = name.trim().replace(/^["']|["']$/g, '');
  const slash = s.lastIndexOf('/');
  if (slash >= 0 && slash < s.length - 1) return s.slice(slash + 1);
  return s;
}

export function classifyGnnNet(netName: string): { isPower: boolean; isGnd: boolean } {
  if (!netName) return { isPower: false, isGnd: false };
  const raw = netName.trim().replace(/^["']|["']$/g, '');
  const rawLow = raw.toLowerCase();
  if (!raw || rawLow.startsWith('unconnected-') || rawLow.startsWith('net-(') || raw.startsWith('$')) {
    return { isPower: false, isGnd: false };
  }
  const tail = cleanNetName(raw);
  const low = tail.toLowerCase();
  if (GND_EXACT.has(low) || GND_RE.test(tail)) {
    if (NON_PWR_TAIL_RE.test(low) || V_NON_PWR_PREFIX_RE.test(low)) {
      return { isPower: false, isGnd: false };
    }
    return { isPower: false, isGnd: true };
  }
  if (V_NON_PWR_PREFIX_RE.test(low) || NON_PWR_TAIL_RE.test(low) || MID_NON_PWR_SEG_RE.test(low)) {
    return { isPower: false, isGnd: false };
  }
  if (/^[+-]\d+(\.\d+)?v/.test(low) || /^[+-]\dv\d/.test(low) || /^\+?batt?\d*$/.test(low)) {
    if (!NON_PWR_SIGNAL_RE.test(tail)) {
      return { isPower: true, isGnd: false };
    }
  }
  if (PWR_RE.test(tail)) {
    if (NON_PWR_SIGNAL_RE.test(tail) && /(_en|_pg|_det|_fault|_stat|_sense|_ok|_irq|_rst|_clk|_pwm|_led)$/.test(low)) {
      return { isPower: false, isGnd: false };
    }
    return { isPower: true, isGnd: false };
  }
  if (V_DOMAIN_PWR_RE.test(tail) || /^[+-]?v_?\d+(?:\.\d+)?v?$/.test(low)) {
    return { isPower: true, isGnd: false };
  }
  return { isPower: false, isGnd: false };
}

const IC_KEYWORDS = [
  'stm32', 'esp32', 'rp2040', 'nrf52', 'atmega', 'attiny', 'pic1', 'samd', 'lpc',
  'ak55', 'ak44', 'cs43', 'wm89', 'pcm', 'tlv320', 'es90', 'adau', 'max98', 'tpa',
  'opa', 'lm358', 'tl07', 'ne55', 'ina2', 'ads1', 'ad7', 'mcp', 'ltc', 'tps', 'lm25',
  'mp15', 'mp23', 'sy8', 'rt8', 'ap21', 'ams1117', 'ld1117', 'xc62', 'me62', 'bq2',
  'ch340', 'cp210', 'ft232', 'usb33', 'tusb', 'fusb', 'sn65', 'max485', 'tja105',
  '74hc', '74lvc', '74ahc', 'sn74', 'cd40', 'uln2', 'drv8', 'tmc22', 'l298',
  'w25q', 'at24', '24c', 'mx25', 'is25', 'fpga', 'ice40', 'ecp5', 'xc7', 'ep4',
  'mpu60', 'bmi', 'bme', 'bmp', 'lis3', 'lsm6', 'vl53', 'sht', 'bga', 'qfn', 'qfp',
  'lqfp', 'tqfp', 'tssop', 'msop', 'soic', 'sop-', 'ssop', 'dfn', 'wson', 'sot-23-5',
  'sot-23-6', 'sot-223', 'sot-363', 'sc70-5', 'sc70-6', 'codec', 'coder', 'dac', 'adc',
  'opamp', 'reg', 'ldo', 'buck', 'boost', 'pmic', 'mcu', 'driver', 'transceiver',
];

const TVS_KEYWORDS = [
  'tvs', 'esd', 'usblc', 'tpd', 'pesd', 'prtr', 'smbj', 'smaj', 'smcj', 'smf',
  'varistor', 'mov', 'sp05', 'srv05', 'nup', 'rclamp', 'uclamp', 'cdsot', 'bav99',
  'lesd', 'az5', 'we-tvs', 'dt1042', 'ip4220', 'sn65220', 'esd5', 'esd9', 'esda',
];

const FB_KEYWORDS = [
  'ferrite', 'bead', 'blm', 'mpz', 'mmz', 'bk1', 'gz1', 'gz2', 'hz0', 'mi0',
  'cbw', 'acm', 'dlw', 'cmf', 'choke', 'cmc', '600r@', '120r@', '1000r@', '1k@',
  '220r@', '300r@', '100mhz',
];

const XTAL_KEYWORDS = [
  'xtal', 'crystal', 'osc', 'resonator', 'tcxo', 'vcxo', 'abm', 'ecs-', 'fa-238',
  'tsx-', 'fc-135', '32.768', '32768', 'mhz', 'khz',
];

const CONN_KEYWORDS = [
  'usb', 'conn', 'header', 'pinheader', 'pinsocket', 'jst', 'molex', 'rj45',
  'hdmi', 'jack', 'barrel', 'sma', 'u.fl', 'ufl', 'bnc', 'terminal', 'screw',
  'sdcard', 'microsd', 'sim', 'fpc', 'ffc', 'swd', 'jtag', 'tag-connect', 'din',
  'xlr', 'trs', 'trrs', 'rca', 'db9', 'dsub', 'idc', 'shrouded', 'socket', 'plug',
  'sata', 'pcie', 'm.2', 'qwiic', 'stemma', 'grove',
];

const UNIT_SCALE_CAP: Record<string, number> = {
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  'µ': 1e-6,
  'μ': 1e-6,
  m: 1e-3,
};

const UNIT_SCALE_IND: Record<string, number> = {
  n: 1e-9,
  u: 1e-6,
  'µ': 1e-6,
  'μ': 1e-6,
  m: 1e-3,
};

export function parseCapacitanceF(value: string): number | null {
  if (!value) return null;
  const s = value.trim().replace(/,/g, '.');
  const m = s.match(/(?:(?<![a-z0-9])|(?<=cap))(\d+(?:\.\d+)?)\s*(p|n|u|µ|μ|m)(?:\s*f(?![a-z])|(?![a-z0-9]))/i);
  if (m && m.index !== undefined) {
    const num = Number(m[1]);
    const unit = m[2].toLowerCase();
    const tail = s.slice(m.index, m.index + m[0].length + 2);
    if (!(unit === 'm' && !/m\s*f(?![a-z])/i.test(tail))) {
      const val = num * (UNIT_SCALE_CAP[unit] ?? 0);
      if (val >= 1e-13 && val <= 1.0) return val;
    }
  }
  const m2 = s.match(/(?<![a-z0-9])(\d+)(p|n|u|µ|μ)(\d+)(?![a-z0-9])/i);
  if (m2) {
    const num = Number(`${m2[1]}.${m2[3]}`);
    const val = num * (UNIT_SCALE_CAP[m2[2].toLowerCase()] ?? 0);
    if (val >= 1e-13 && val <= 1.0) return val;
  }
  const m3 = s.match(/^(\d{2})(\d)$/);
  if (m3 && Number(m3[2]) <= 6) {
    const val = Number(m3[1]) * Math.pow(10, Number(m3[2])) * 1e-12;
    if (val >= 1e-12 && val <= 1e-3) return val;
  }
  return null;
}

export function parseResistanceOhm(value: string): number | null {
  if (!value) return null;
  const sMain = value.trim().replace(/,/g, '.').split('@')[0].trim();
  if (/^0(\.0+)?\s*(r|ohm|ohms|ω)?$/i.test(sMain)) return 0.01;
  const mEu = sMain.match(/(?<![a-z0-9])(\d+)(r|k|m)(\d+)(?![a-z0-9])/i);
  if (mEu) {
    const num = Number(`${mEu[1]}.${mEu[3]}`);
    const u = mEu[2];
    const scale = u === 'r' || u === 'R' ? 1 : u === 'k' || u === 'K' ? 1e3 : u === 'M' ? 1e6 : 1e-3;
    const val = num * scale;
    if (val >= 1e-4 && val <= 1e9) return val;
  }
  const m = sMain.match(/(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(m(?:r|ohm|ω)|meg|k|M|r|ohm|ohms|ω)(?![a-z])/i);
  if (m) {
    const num = Number(m[1]);
    const rawU = m[2];
    const uLow = rawU.toLowerCase();
    let scale = 1.0;
    if (uLow.startsWith('mr') || uLow.startsWith('mohm') || uLow.startsWith('mω')) scale = 1e-3;
    else if (uLow === 'meg' || rawU === 'M') scale = 1e6;
    else if (uLow === 'k') scale = 1e3;
    const val = num * scale;
    if (val === 0) return 0.01;
    if (val >= 1e-4 && val <= 1e9) return val;
  }
  const mPlain = sMain.match(/^(\d+(?:\.\d+)?)(?:\s*(?:1%|5%|0\.1%|1\/8w|1\/4w|0402|0603|0805))?$/i);
  if (mPlain) {
    const val = Number(mPlain[1]);
    if (val === 0) return 0.01;
    if (val >= 1e-3 && val <= 1e8) return val;
  }
  return null;
}

export function parseInductanceH(value: string): number | null {
  if (!value) return null;
  const s = value.trim().replace(/,/g, '.');
  const m = s.match(/(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(n|u|µ|μ|m)\s*h(?![a-z0-9])/i);
  if (m) {
    const val = Number(m[1]) * (UNIT_SCALE_IND[m[2].toLowerCase()] ?? 0);
    if (val >= 1e-10 && val <= 1.0) return val;
  }
  const m2 = s.match(/(?<![a-z0-9])(\d+)(n|u|µ|μ|r)(\d+)\s*h?(?![a-z0-9])/i);
  if (m2) {
    const unit = m2[2].toLowerCase();
    const scale = unit === 'r' ? 1e-6 : (UNIT_SCALE_IND[unit] ?? 0);
    const val = Number(`${m2[1]}.${m2[3]}`) * scale;
    if (val >= 1e-10 && val <= 1.0) return val;
  }
  return null;
}

export function parseFrequencyHz(value: string): number | null {
  if (!value) return null;
  const s = value.trim().replace(/,/g, '.');
  const m = s.match(/(?<![a-z0-9])(\d+(?:\.\d+)?)\s*(k|m|g)?\s*hz(?![a-z0-9])/i);
  if (m) {
    const u = (m[2] ?? '').toLowerCase();
    const scale = u === 'k' ? 1e3 : u === 'm' ? 1e6 : u === 'g' ? 1e9 : 1.0;
    const val = Number(m[1]) * scale;
    if (val >= 1.0 && val <= 1e11) return val;
  }
  return null;
}

function normLog10(val: number | null, offset: number, scale: number): [number, number] {
  if (val === null || val <= 0 || !Number.isFinite(val)) return [0, 0];
  const v = (Math.log10(val) + offset) / scale;
  return [1, Math.max(-3, Math.min(3, v))];
}

export function classifyGnnComponent(
  ref: string,
  value: string,
  pinCount: number,
  forceAnchorIc = false,
): CompCategory {
  if (forceAnchorIc && pinCount >= 4) return 'IC';
  const r = (ref || '').trim().toUpperCase();
  const v = (value || '').trim().toLowerCase();
  const prefixMatch = r.match(/^([A-Z_]+)/);
  const prefix = prefixMatch ? prefixMatch[1] : '';

  if (['FB', 'FL', 'EMI', 'CM', 'CMC', 'B'].includes(prefix)) {
    if (['FB', 'FL', 'CMC'].includes(prefix) || FB_KEYWORDS.some((k) => v.includes(k))) return 'FB';
  }
  if (['L', 'FB', 'E'].includes(prefix) && FB_KEYWORDS.some((k) => v.includes(k))) return 'FB';

  if (['TVS', 'ESD', 'RV', 'MOV', 'Z', 'VR'].includes(prefix)) {
    if (['TVS', 'ESD', 'MOV'].includes(prefix) || TVS_KEYWORDS.some((k) => v.includes(k))) return 'TVS';
  }
  if (TVS_KEYWORDS.some((k) => v.includes(k))) return 'TVS';

  if (['Y', 'X', 'XTAL', 'OSC', 'Q_XTAL'].includes(prefix)) {
    if (['Y', 'XTAL', 'OSC'].includes(prefix) || XTAL_KEYWORDS.some((k) => v.includes(k))) return 'XTAL';
  }

  if (['R', 'RN', 'RP', 'RT', 'RM', 'RES'].includes(prefix)) {
    return v.includes('varistor') ? 'TVS' : 'R';
  }
  if (['C', 'CP', 'CT', 'CAP'].includes(prefix)) return 'C';
  if (['L', 'IND'].includes(prefix)) return 'L';

  if (['J', 'P', 'CN', 'CON', 'CONN', 'USB', 'X', 'SK', 'JP', 'H', 'W'].includes(prefix)) {
    if (['J', 'CN', 'CON', 'CONN', 'USB'].includes(prefix) || CONN_KEYWORDS.some((k) => v.includes(k))) {
      return 'CONN';
    }
  }

  if (
    ['U', 'IC', 'A', 'CODER', 'CODEC', 'MCU', 'CPU', 'FPGA', 'DAC', 'ADC', 'REG', 'LDO', 'PMIC', 'AMP', 'OP'].includes(
      prefix,
    ) &&
    pinCount >= 3
  ) {
    return 'IC';
  }
  if (
    pinCount >= 5 &&
    !['Q', 'D', 'J', 'P', 'SW', 'S', 'K', 'T', 'RN', 'RP', 'CN'].includes(prefix) &&
    IC_KEYWORDS.some((k) => v.includes(k)) &&
    !['header', 'socket', 'connector', 'switch', 'button', 'jst', 'molex', 'terminal'].some((k) => v.includes(k))
  ) {
    return 'IC';
  }
  // Multi-pin fallback for custom non-standard IC refdes (e.g. QFN/SOIC/LQFP with >= 8 pins)
  if (
    pinCount >= 8 &&
    !['J', 'P', 'CN', 'CON', 'CONN', 'USB', 'SW', 'S', 'K', 'T', 'RN', 'RP'].includes(prefix)
  ) {
    return 'IC';
  }

  if (pinCount === 2) {
    if (parseCapacitanceF(value) !== null && v.includes('f')) return 'C';
    if (parseInductanceH(value) !== null && v.includes('h')) return 'L';
  }
  return 'OTHER';
}

// ---------------------------------------------------------------------------
// Scene -> Platform-Independent IR & Local Subgraph Builder
// ---------------------------------------------------------------------------

interface GnnPad {
  padNum: string;
  localX: number; // mm
  localY: number; // mm
  netId: number;
}

interface GnnComp {
  ref: string;
  value: string;
  category: CompCategory;
  pinCount: number;
  lengthMm: number;
  widthMm: number;
  capF: number | null;
  resOhm: number | null;
  indH: number | null;
  freqHz: number | null;
  pads: GnnPad[];
}

interface GnnNet {
  netId: number;
  name: string;
  isPower: boolean;
  isGnd: boolean;
  globalDegree: number;
  icCount: number;
  passiveCount: number;
  connCount: number;
}

interface IntrinsicPinInfo {
  icRef: string;
  padNum: string;
  netId: number;
  localX: number;
  localY: number;
  edgeRelPos: number;
  hasAdjGnd: boolean;
  hasAdjPwr: boolean;
  adjSigNetIds: Set<number>;
  distToNetMm: Map<number, number>;
}

export interface GnnCandidateMeta {
  passiveRef: string;
  passiveNodeIdx: number;
  icRef: string;
  icNodeIdx: number;
  pinNum: string;
  sharedNetId: number;
  sharedNetName: string;
  sharedNetNodeIdx: number;
  hopType: 1 | 2;
}

export interface SchComponentPlacement {
  ref: string;
  sheetId: string;
  x: number;
  y: number;
  sheetDiag?: number;
}

export interface ExtractedSubgraph {
  anchorRef: string;
  nodeKinds: Array<'comp' | 'net'>;
  nodeKeys: string[];
  compToIdx: Map<string, number>;
  netToIdx: Map<number, number>;
  nodeFeats: number[][];
  edges: Array<[number, number, number]>;
  pairs: RustGnnPairInput[];
  candidates: GnnCandidateMeta[];
  compsByRef: Map<string, GnnComp>;
  netsById: Map<number, GnnNet>;
  compToNets: Map<string, Set<number>>;
  netToComps: Map<number, string[]>;
  adjSigCoupled: Map<number, Set<number>>;
  hasSchematicCoords: boolean;
}

function unrotateToLocalMm(body: Body, pxNm: number, pyNm: number): [number, number] {
  const dx = (pxNm - body.xNm) / 1_000_000;
  const dy = (pyNm - body.yNm) / 1_000_000;
  const rot = Number.isFinite(body.rotation) ? body.rotation : 0;
  if (rot === 0) return [dx, dy];
  const rad = (-rot * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [dx * c - dy * s, dx * s + dy * c];
}

function estimateBodyDimsMm(body: Body, localPads: Array<[number, number]>): [number, number] {
  if (localPads.length >= 2) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let padW = 0;
    let padH = 0;
    for (let i = 0; i < localPads.length; i++) {
      const [lx, ly] = localPads[i];
      if (lx < minX) minX = lx;
      if (lx > maxX) maxX = lx;
      if (ly < minY) minY = ly;
      if (ly > maxY) maxY = ly;
      const p = body.pins[i];
      if (p) {
        padW += (p.bounds.maxXNm - p.bounds.minXNm) / 1_000_000;
        padH += (p.bounds.maxYNm - p.bounds.minYNm) / 1_000_000;
      }
    }
    const avgPad = Math.min(2.0, (padW + padH) / (2 * localPads.length));
    const spanX = Math.max(0.1, maxX - minX + avgPad);
    const spanY = Math.max(0.1, maxY - minY + avgPad);
    return [Math.max(spanX, spanY), Math.max(0.1, Math.min(spanX, spanY))];
  }
  const fw = Math.max(0.1, (body.frame.maxXNm - body.frame.minXNm) / 1_000_000);
  const fh = Math.max(0.1, (body.frame.maxYNm - body.frame.minYNm) / 1_000_000);
  return [Math.max(fw, fh), Math.max(0.1, Math.min(fw, fh))];
}

function buildSceneIndex(scene: Scene, anchorRefUpper?: string) {
  const netNameToId = new Map<string, number>();
  const allNetNames = new Set<string>();
  for (const part of scene.parts) {
    if (!part.ref) continue;
    for (const pin of part.pins) {
      if (pin.net?.trim()) allNetNames.add(pin.net.trim());
    }
  }
  let nextNetId = 1;
  for (const name of [...allNetNames].sort()) {
    netNameToId.set(name, nextNetId++);
  }

  const compsByRef = new Map<string, GnnComp>();
  const compToNets = new Map<string, Set<number>>();
  const netToComps = new Map<number, string[]>();
  const netIcPinCounts = new Map<number, Map<string, number>>();
  const netsById = new Map<number, GnnNet>();

  for (const [name, netId] of netNameToId) {
    const { isPower, isGnd } = classifyGnnNet(name);
    netsById.set(netId, {
      netId,
      name,
      isPower,
      isGnd,
      globalDegree: 0,
      icCount: 0,
      passiveCount: 0,
      connCount: 0,
    });
  }

  // Deduplicate refs deterministically
  const refCounts = new Map<string, number>();
  for (const p of scene.parts) {
    if (!p.ref) continue;
    const k = p.ref.toUpperCase();
    refCounts.set(k, (refCounts.get(k) ?? 0) + 1);
  }

  for (const part of scene.parts) {
    if (!part.ref) continue;
    const isAnchor = anchorRefUpper !== undefined && part.ref.toUpperCase() === anchorRefUpper;
    if (part.addIntoBom === false && !isAnchor) continue;
    if ((refCounts.get(part.ref.toUpperCase()) ?? 0) !== 1 && !isAnchor) continue;

    const value = part.name?.trim() ?? '';
    const distinctPins = new Set(part.pins.map((p) => p.number || p.id)).size || part.pins.length;
    const category = classifyGnnComponent(part.ref, value, distinctPins, isAnchor);
    const localCoords = part.pins.map((p) => unrotateToLocalMm(part, p.xNm, p.yNm));
    const [lengthMm, widthMm] = estimateBodyDimsMm(part, localCoords);

    const pads: GnnPad[] = part.pins.map((p, i) => ({
      padNum: p.number || String(i + 1),
      localX: localCoords[i][0],
      localY: localCoords[i][1],
      netId: p.net?.trim() ? (netNameToId.get(p.net.trim()) ?? 0) : 0,
    }));

    const comp: GnnComp = {
      ref: part.ref,
      value,
      category,
      pinCount: distinctPins,
      lengthMm,
      widthMm,
      capF: category === 'C' ? parseCapacitanceF(value) : null,
      resOhm: category === 'R' || category === 'FB' ? parseResistanceOhm(value) : null,
      indH: category === 'L' ? parseInductanceH(value) : null,
      freqHz: category === 'XTAL' ? parseFrequencyHz(value) : null,
      pads,
    };
    compsByRef.set(part.ref, comp);

    const seenNets = new Set<number>();
    const seenPinNet = new Set<string>();
    for (const pad of pads) {
      if (pad.netId <= 0) continue;
      seenNets.add(pad.netId);
      if (category === 'IC') {
        const key = `${pad.padNum}::${pad.netId}`;
        if (!seenPinNet.has(key)) {
          seenPinNet.add(key);
          let cmap = netIcPinCounts.get(pad.netId);
          if (!cmap) {
            cmap = new Map();
            netIcPinCounts.set(pad.netId, cmap);
          }
          cmap.set(part.ref, (cmap.get(part.ref) ?? 0) + 1);
        }
      }
    }
    compToNets.set(part.ref, seenNets);
    for (const nid of seenNets) {
      let arr = netToComps.get(nid);
      if (!arr) {
        arr = [];
        netToComps.set(nid, arr);
      }
      arr.push(part.ref);
      const ni = netsById.get(nid)!;
      ni.globalDegree += 1;
      if (category === 'IC') ni.icCount += 1;
      else if (PASSIVE_CATS.has(category)) ni.passiveCount += 1;
      else if (category === 'CONN') ni.connCount += 1;
    }
  }

  return { compsByRef, netsById, compToNets, netToComps, netIcPinCounts };
}

function computeIcIntrinsicPins(
  ic: GnnComp,
  netsById: Map<number, GnnNet>,
): Map<string, IntrinsicPinInfo> {
  const byPin = new Map<string, GnnPad[]>();
  for (let i = 0; i < ic.pads.length; i++) {
    const pad = ic.pads[i];
    const key = pad.padNum || `_${i}`;
    const list = byPin.get(key) ?? [];
    list.push(pad);
    byPin.set(key, list);
  }

  const pinCoords = new Map<string, [number, number, number]>();
  for (const [pnum, plist] of byPin) {
    const lx = plist.reduce((s, p) => s + p.localX, 0) / plist.length;
    const ly = plist.reduce((s, p) => s + p.localY, 0) / plist.length;
    const nid = plist.find((p) => p.netId > 0)?.netId ?? 0;
    pinCoords.set(pnum, [lx, ly, nid]);
  }
  if (!pinCoords.size) return new Map();

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [lx, ly] of pinCoords.values()) {
    if (lx < minX) minX = lx;
    if (lx > maxX) maxX = lx;
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  const halfW = Math.max(0.25, 0.5 * (maxX - minX));
  const halfH = Math.max(0.25, 0.5 * (maxY - minY));

  let perimPins: Array<[string, number, number, number]> = [];
  for (const [pnum, [lx, ly, nid]] of pinCoords) {
    if (pinCoords.size >= 6 && Math.abs(lx - cx) < 0.28 * halfW && Math.abs(ly - cy) < 0.28 * halfH) {
      continue;
    }
    perimPins.push([pnum, lx, ly, nid]);
  }
  if (perimPins.length < 2) {
    perimPins = [...pinCoords.entries()].map(([pnum, [lx, ly, nid]]) => [pnum, lx, ly, nid]);
  }

  const nnDists: number[] = [];
  for (let i = 0; i < perimPins.length; i++) {
    let best = 1e9;
    for (let j = 0; j < perimPins.length; j++) {
      if (i === j) continue;
      const d = Math.hypot(perimPins[i][1] - perimPins[j][1], perimPins[i][2] - perimPins[j][2]);
      if (d > 0.08 && d < best) best = d;
    }
    if (best < 1e8) nnDists.push(best);
  }
  nnDists.sort((a, b) => a - b);
  const pitch = nnDists.length ? nnDists[Math.floor(nnDists.length / 2)] : 1.27;
  const adjThresh = Math.max(pitch * 1.48, 0.7);

  const pinsByNet = new Map<number, Array<[number, number]>>();
  for (const [lx, ly, nid] of pinCoords.values()) {
    if (nid > 0) {
      const arr = pinsByNet.get(nid) ?? [];
      arr.push([lx, ly]);
      pinsByNet.set(nid, arr);
    }
  }

  const perimSet = new Set(perimPins.map((p) => p[0]));
  const result = new Map<string, IntrinsicPinInfo>();
  for (const [pnum, [lx, ly, nid]] of pinCoords) {
    const nx = Math.abs(lx - cx) / halfW;
    const ny = Math.abs(ly - cy) / halfH;
    const edgeRelPos = Math.min(1.0, Math.min(nx, ny));
    let hasAdjGnd = false;
    let hasAdjPwr = false;
    const adjSigNetIds = new Set<number>();

    for (const [otherPnum, [ox, oy, onid]] of pinCoords) {
      if (otherPnum === pnum || onid <= 0) continue;
      const d = Math.hypot(lx - ox, ly - oy);
      if (d < 0.08) continue;
      const ni = netsById.get(onid);
      if (!ni) continue;
      if (d <= Math.max(pitch * 2.1, 2.2)) {
        if (ni.isGnd) hasAdjGnd = true;
        else if (ni.isPower) hasAdjPwr = true;
      }
      if (
        perimSet.has(pnum) &&
        perimSet.has(otherPnum) &&
        d <= adjThresh &&
        onid !== nid &&
        !ni.isPower &&
        !ni.isGnd
      ) {
        const dx = Math.abs(lx - ox);
        const dy = Math.abs(ly - oy);
        if (dx <= 0.35 * d || dy <= 0.35 * d) {
          adjSigNetIds.add(onid);
        }
      }
    }

    const distToNetMm = new Map<number, number>();
    for (const [targetNid, pts] of pinsByNet) {
      let best = Infinity;
      for (const [tx, ty] of pts) {
        const d = Math.hypot(lx - tx, ly - ty);
        if (d < best) best = d;
      }
      distToNetMm.set(targetNid, best);
    }

    result.set(pnum, {
      icRef: ic.ref,
      padNum: pnum,
      netId: nid,
      localX: lx,
      localY: ly,
      edgeRelPos,
      hasAdjGnd,
      hasAdjPwr,
      adjSigNetIds,
      distToNetMm,
    });
  }
  return result;
}

function encodeCompNode(
  comp: GnnComp,
  compNets: Set<number>,
  netsById: Map<number, GnnNet>,
): number[] {
  const vec = new Array<number>(NODE_FEAT_DIM).fill(0);
  vec[COMP_CAT_TO_IDX[comp.category] ?? 8] = 1.0;
  vec[10] = comp.category === 'IC' && comp.pinCount >= 16 ? 1.0 : 0.0;
  const length = Math.max(0.1, comp.lengthMm);
  const width = Math.max(0.1, comp.widthMm);
  vec[11] = Math.log1p(length);
  vec[12] = Math.log1p(width);
  vec[13] = Math.min(length, width) / Math.max(length, width, 0.1);
  vec[14] = Math.log1p(Math.max(1, comp.pinCount));
  vec[15] = comp.pinCount === 2 ? 1.0 : 0.0;
  [vec[16], vec[17]] = normLog10(comp.capF, 9.0, 3.0);
  [vec[18], vec[19]] = normLog10(comp.resOhm, -2.0, 2.0);
  [vec[20], vec[21]] = normLog10(comp.indH, 6.0, 2.0);
  [vec[22], vec[23]] = normLog10(comp.freqHz, -7.0, 2.0);

  const degs: number[] = [];
  let touchesPwr = false;
  let touchesGnd = false;
  let touchesSig = false;
  let sigNetCnt = 0;
  for (const nid of compNets) {
    const ni = netsById.get(nid);
    if (!ni) continue;
    degs.push(ni.globalDegree);
    if (ni.isPower) touchesPwr = true;
    else if (ni.isGnd) touchesGnd = true;
    else {
      touchesSig = true;
      sigNetCnt += 1;
    }
  }
  vec[24] = touchesPwr ? 1.0 : 0.0;
  vec[25] = touchesGnd ? 1.0 : 0.0;
  vec[26] = degs.length ? Math.log1p(Math.max(...degs)) : 0.0;
  vec[27] = degs.length ? Math.log1p(Math.min(...degs)) : 0.0;
  vec[28] = Math.log1p(compNets.size);
  vec[29] = compNets.size > 0 && !touchesSig ? 1.0 : 0.0;
  vec[30] = touchesSig ? 1.0 : 0.0;
  vec[31] = comp.pinCount === 2 && sigNetCnt >= 2 ? 1.0 : 0.0;
  return vec;
}

function encodeNetNode(ni: GnnNet, localDeg: number): number[] {
  const vec = new Array<number>(NODE_FEAT_DIM).fill(0);
  vec[9] = 1.0;
  vec[24] = ni.isPower ? 1.0 : 0.0;
  vec[25] = ni.isGnd ? 1.0 : 0.0;
  vec[26] = Math.log1p(Math.max(0, ni.globalDegree));
  vec[27] = Math.log1p(Math.max(0, ni.icCount));
  vec[28] = Math.log1p(Math.max(0, ni.passiveCount));
  vec[29] = Math.log1p(Math.max(0, ni.connCount));
  vec[30] = Math.min(1.0, localDeg / Math.max(1.0, ni.globalDegree));
  vec[31] = ni.globalDegree === 2 ? 1.0 : 0.0;
  return vec;
}

export function extractIcSubgraphFromScene(
  scene: Scene,
  anchorRef: string,
  maxNodes = 96,
  maxPwrPassivesPerRail = 18,
  maxCompetingIcsPerRail = 6,
  schPlacements?: ReadonlyMap<string, SchComponentPlacement[]> | readonly SchComponentPlacement[] | null,
): ExtractedSubgraph | null {
  const anchorUpper = anchorRef.toUpperCase();
  const { compsByRef, netsById, compToNets, netToComps, netIcPinCounts } = buildSceneIndex(
    scene,
    anchorUpper,
  );
  const exactAnchorRef = [...compsByRef.keys()].find((r) => r.toUpperCase() === anchorUpper);
  if (!exactAnchorRef) return null;
  const anchor = compsByRef.get(exactAnchorRef)!;
  if (anchor.category !== 'IC') return null;

  const anchorNets = compToNets.get(exactAnchorRef);
  if (!anchorNets?.size) return null;

  const selectedComps: string[] = [exactAnchorRef];
  const selectedCompSet = new Set<string>([exactAnchorRef]);
  const selectedNets: number[] = [];
  const selectedNetSet = new Set<number>();

  const addComp = (ref: string): boolean => {
    if (selectedCompSet.has(ref) || !compsByRef.has(ref)) return false;
    if (selectedComps.length + selectedNets.length >= maxNodes) return false;
    selectedCompSet.add(ref);
    selectedComps.push(ref);
    return true;
  };
  const addNet = (nid: number): boolean => {
    if (nid <= 0 || selectedNetSet.has(nid) || !netsById.has(nid)) return false;
    if (selectedComps.length + selectedNets.length >= maxNodes) return false;
    selectedNetSet.add(nid);
    selectedNets.push(nid);
    return true;
  };

  // 1. Anchor's 1-hop nets (signal sorted by low degree, then power, then GND)
  const sortedAnchorNets = [...anchorNets].sort(
    (a, b) => (netsById.get(a)?.globalDegree ?? 999) - (netsById.get(b)?.globalDegree ?? 999) || a - b,
  );
  const sig1Hop: number[] = [];
  const pwr1Hop: number[] = [];
  const gnd1Hop: number[] = [];
  for (const nid of sortedAnchorNets) {
    const ni = netsById.get(nid);
    if (!ni) continue;
    if (ni.isGnd) gnd1Hop.push(nid);
    else if (ni.isPower) pwr1Hop.push(nid);
    else sig1Hop.push(nid);
  }
  for (const nid of sig1Hop) addNet(nid);
  for (const nid of pwr1Hop) addNet(nid);
  for (const nid of gnd1Hop) addNet(nid);

  // 2. 1-hop signal passives & neighbors
  const hop1Passives: string[] = [];
  for (const nid of sig1Hop) {
    const ni = netsById.get(nid)!;
    if (ni.globalDegree > 24) continue;
    const nbrs = netToComps.get(nid) ?? [];
    const passNb = nbrs.filter((r) => r !== exactAnchorRef && PASSIVE_CATS.has(compsByRef.get(r)!.category));
    const otherNb = nbrs.filter(
      (r) => r !== exactAnchorRef && ['CONN', 'OTHER'].includes(compsByRef.get(r)!.category),
    );
    const icNb = nbrs.filter((r) => r !== exactAnchorRef && compsByRef.get(r)!.category === 'IC');
    for (const r of passNb) {
      if (addComp(r)) hop1Passives.push(r);
    }
    for (const r of otherNb.slice(0, 4)) addComp(r);
    for (const r of icNb.slice(0, 2)) addComp(r);
  }

  // 3. 2-hop expansion through 1-hop passives
  for (const pref of hop1Passives) {
    const pcomp = compsByRef.get(pref)!;
    if (pcomp.pinCount > 4) continue;
    for (const farNid of compToNets.get(pref) ?? []) {
      if (selectedNetSet.has(farNid) || !netsById.has(farNid)) continue;
      const farNi = netsById.get(farNid)!;
      addNet(farNid);
      if (!farNi.isGnd && !farNi.isPower && farNi.globalDegree <= 14) {
        const nbrs = netToComps.get(farNid) ?? [];
        for (const r of nbrs) {
          if (selectedCompSet.has(r)) continue;
          const cat = compsByRef.get(r)!.category;
          if (PASSIVE_CATS.has(cat) || cat === 'CONN' || cat === 'OTHER') addComp(r);
        }
        for (const r of nbrs) {
          if (!selectedCompSet.has(r) && compsByRef.get(r)!.category === 'IC') {
            addComp(r);
            break;
          }
        }
      }
    }
  }

  // 4. Shared power-rail competing ICs + indicator passives + evenly subsampled power passives
  for (const nid of pwr1Hop) {
    const nbrs = netToComps.get(nid) ?? [];
    const competingIcs = nbrs
      .filter((r) => r !== exactAnchorRef && compsByRef.get(r)!.category === 'IC')
      .sort((a, b) => compsByRef.get(b)!.pinCount - compsByRef.get(a)!.pinCount || a.localeCompare(b));
    const addedIcs: string[] = [];
    for (const r of competingIcs.slice(0, maxCompetingIcsPerRail)) {
      if (addComp(r)) addedIcs.push(r);
    }
    for (const cic of addedIcs) {
      for (const cnid of compToNets.get(cic) ?? []) {
        const cni = netsById.get(cnid);
        if (!cni || cni.isPower || cni.isGnd || cni.globalDegree > 6) continue;
        for (const nb of netToComps.get(cnid) ?? []) {
          if (selectedCompSet.has(nb)) continue;
          if (['L', 'XTAL', 'FB'].includes(compsByRef.get(nb)!.category)) {
            if (addNet(cnid) || selectedNetSet.has(cnid)) addComp(nb);
          }
        }
      }
    }

    const pwrPassives = nbrs.filter(
      (r) => !selectedCompSet.has(r) && PASSIVE_CATS.has(compsByRef.get(r)!.category),
    );
    const pwrKey = (ref: string): [number, number, string] => {
      const c = compsByRef.get(ref)!;
      const cnets = compToNets.get(ref) ?? new Set<number>();
      const touchesG = [...cnets].some((n) => netsById.get(n)?.isGnd);
      const prio = c.category === 'C' && touchesG ? 0 : ['FB', 'L', 'R'].includes(c.category) ? 1 : 2;
      const valKey = c.capF && c.capF > 0 ? Math.log10(c.capF) : 0;
      return [prio, -Math.abs(valKey), ref];
    };
    pwrPassives.sort((a, b) => {
      const ka = pwrKey(a);
      const kb = pwrKey(b);
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2].localeCompare(kb[2]);
    });
    const chosen =
      pwrPassives.length > maxPwrPassivesPerRail
        ? Array.from(
            { length: maxPwrPassivesPerRail },
            (_, i) => pwrPassives[Math.floor((i * pwrPassives.length) / maxPwrPassivesPerRail)],
          )
        : pwrPassives;
    for (const r of chosen) addComp(r);
  }

  // 5. Ensure all GND nets touched by selected components are included
  for (const ref of [...selectedComps]) {
    for (const nid of compToNets.get(ref) ?? []) {
      if (netsById.get(nid)?.isGnd) addNet(nid);
    }
  }

  const nodeKinds: Array<'comp' | 'net'> = [
    ...selectedComps.map(() => 'comp' as const),
    ...selectedNets.map(() => 'net' as const),
  ];
  const nodeKeys: string[] = [...selectedComps, ...selectedNets.map((nid) => `NET:${nid}`)];
  const compToIdx = new Map<string, number>(selectedComps.map((r, i) => [r, i]));
  const netToIdx = new Map<number, number>(selectedNets.map((nid, j) => [nid, selectedComps.length + j]));
  const nNodes = nodeKinds.length;
  if (nNodes < 3) return null;

  // Build sparse edges [rel 0..3, u, v]
  const edges: Array<[number, number, number]> = [];
  const netLocalDeg = new Map<number, number>();
  for (const [ref, cidx] of compToIdx) {
    for (const nid of compToNets.get(ref) ?? []) {
      const nidx = netToIdx.get(nid);
      if (nidx === undefined) continue;
      const ni = netsById.get(nid)!;
      netLocalDeg.set(nid, (netLocalDeg.get(nid) ?? 0) + 1);
      const rel = ni.isGnd ? 2 : ni.isPower ? 1 : 0;
      edges.push([rel, cidx, nidx], [rel, nidx, cidx]);
    }
  }

  // Relation 3: intrinsic IC same-side adjacent signal pin coupling
  const localIcPins = new Map<string, Map<string, IntrinsicPinInfo>>();
  const adjSigCoupled = new Map<number, Set<number>>();
  for (const ref of selectedComps) {
    const comp = compsByRef.get(ref)!;
    if (comp.category !== 'IC') continue;
    const ipins = computeIcIntrinsicPins(comp, netsById);
    localIcPins.set(ref, ipins);
    for (const pinfo of ipins.values()) {
      const idx1 = netToIdx.get(pinfo.netId);
      if (idx1 === undefined) continue;
      for (const n2 of pinfo.adjSigNetIds) {
        const idx2 = netToIdx.get(n2);
        if (idx2 !== undefined && idx1 !== idx2) {
          edges.push([3, idx1, idx2], [3, idx2, idx1]);
          let s1 = adjSigCoupled.get(pinfo.netId);
          if (!s1) {
            s1 = new Set();
            adjSigCoupled.set(pinfo.netId, s1);
          }
          s1.add(n2);
        }
      }
    }
  }

  // Relation 4 (future-proof for v2.1 5-relation GraphGPS; ignored harmlessly by 4-relation v2 models):
  // Symmetric passive-pair edge linking two 2-pin passives with matching category/package/value on adjacent IC signal pins.
  const passiveRefs = selectedComps.filter((r) => {
    const c = compsByRef.get(r)!;
    return PASSIVE_CATS.has(c.category) && c.pinCount === 2;
  });
  for (let i = 0; i < passiveRefs.length; i++) {
    const rA = passiveRefs[i];
    const cA = compsByRef.get(rA)!;
    const idxA = compToIdx.get(rA)!;
    const sigNetsA = [...(compToNets.get(rA) ?? [])].filter((nid) => {
      const ni = netsById.get(nid);
      return ni && !ni.isGnd && !ni.isPower;
    });
    if (!sigNetsA.length) continue;
    for (let j = i + 1; j < passiveRefs.length; j++) {
      const rB = passiveRefs[j];
      const cB = compsByRef.get(rB)!;
      if (cA.category !== cB.category) continue;
      if (Math.abs(cA.lengthMm - cB.lengthMm) > 0.45 || Math.abs(cA.widthMm - cB.widthMm) > 0.35) continue;
      if (cA.resOhm !== null && cB.resOhm !== null) {
        if (Math.max(cA.resOhm, cB.resOhm) / Math.max(1e-6, Math.min(cA.resOhm, cB.resOhm)) > 1.25) continue;
      } else if (cA.capF !== null && cB.capF !== null) {
        if (Math.max(cA.capF, cB.capF) / Math.max(1e-15, Math.min(cA.capF, cB.capF)) > 1.25) continue;
      }
      const sigNetsB = [...(compToNets.get(rB) ?? [])].filter((nid) => {
        const ni = netsById.get(nid);
        return ni && !ni.isGnd && !ni.isPower;
      });
      let coupled = false;
      for (const nA of sigNetsA) {
        const adjSet = adjSigCoupled.get(nA);
        if (!adjSet) continue;
        for (const nB of sigNetsB) {
          if (nA !== nB && adjSet.has(nB)) {
            coupled = true;
            break;
          }
        }
        if (coupled) break;
      }
      if (coupled) {
        const idxB = compToIdx.get(rB)!;
        edges.push([4, idxA, idxB], [4, idxB, idxA]);
      }
    }
  }

  const nodeFeats: number[][] = new Array(nNodes);
  for (const [ref, cidx] of compToIdx) {
    nodeFeats[cidx] = encodeCompNode(compsByRef.get(ref)!, compToNets.get(ref) ?? new Set(), netsById);
  }
  for (const [nid, nidx] of netToIdx) {
    nodeFeats[nidx] = encodeNetNode(netsById.get(nid)!, netLocalDeg.get(nid) ?? 0);
  }

  // Candidate (passive, ic, pin) ownership pairs
  const totalIcPinsOnNet = new Map<number, number>();
  for (const [nid, cmap] of netIcPinCounts) {
    let sum = 0;
    for (const cnt of cmap.values()) sum += cnt;
    totalIcPinsOnNet.set(nid, sum);
  }
  const icPwrPinCount = new Map<string, number>();
  const icSigNetCount = new Map<string, number>();
  for (const [icRef, ipins] of localIcPins) {
    let pwrCnt = 0;
    const sigs = new Set<number>();
    for (const p of ipins.values()) {
      const ni = netsById.get(p.netId);
      if (!ni) continue;
      if (ni.isPower) pwrCnt += 1;
      else if (!ni.isGnd) sigs.add(p.netId);
    }
    icPwrPinCount.set(icRef, pwrCnt);
    icSigNetCount.set(icRef, sigs.size);
  }

  const netToLocalIcPins = new Map<number, Array<[string, IntrinsicPinInfo]>>();
  for (const [icRef, ipins] of localIcPins) {
    for (const pinfo of ipins.values()) {
      if (pinfo.netId > 0) {
        const arr = netToLocalIcPins.get(pinfo.netId) ?? [];
        arr.push([icRef, pinfo]);
        netToLocalIcPins.set(pinfo.netId, arr);
      }
    }
  }

  const pairs: RustGnnPairInput[] = [];
  const candidates: GnnCandidateMeta[] = [];
  const seenCand = new Set<string>();

  const addCandidate = (
    pref: string,
    icRef: string,
    pinfo: IntrinsicPinInfo,
    sharedNid: number,
    hopType: 1 | 2,
  ) => {
    const key = `${pref}::${icRef}::${pinfo.padNum}`;
    if (seenCand.has(key)) return;
    const nidx = netToIdx.get(sharedNid);
    if (nidx === undefined) return;
    seenCand.add(key);

    const pcomp = compsByRef.get(pref)!;
    const iccomp = compsByRef.get(icRef)!;
    const ni = netsById.get(sharedNid)!;
    const otherNets = [...(compToNets.get(pref) ?? [])].filter((n) => n !== sharedNid && netsById.has(n));

    let otherOnIc = false;
    let minOtherDist = 50.0;
    for (const onid of otherNets) {
      const d = pinfo.distToNetMm.get(onid);
      if (d !== undefined) {
        otherOnIc = true;
        if (d < minOtherDist) minOtherDist = d;
      }
    }
    const icPinsThisNet = netIcPinCounts.get(sharedNid)?.get(icRef) ?? 1;
    const totIcPins = Math.max(1, totalIcPinsOnNet.get(sharedNid) ?? icPinsThisNet);

    const feats = [
      hopType === 1 ? 1.0 : 0.0,
      Math.log1p(Math.max(1, iccomp.pinCount)),
      ni.isPower ? 1.0 : 0.0,
      Math.log1p(icSigNetCount.get(icRef) ?? 0),
      Math.log1p(Math.max(0, ni.globalDegree)),
      Math.log1p(Math.max(0, ni.icCount)),
      Math.log1p(Math.max(1, icPinsThisNet)),
      otherOnIc ? 1.0 : 0.0,
      Math.log1p(minOtherDist),
      pinfo.hasAdjGnd ? 1.0 : 0.0,
      pinfo.hasAdjPwr ? 1.0 : 0.0,
      pinfo.edgeRelPos,
      Math.log((Math.max(0.1, pcomp.lengthMm) + 0.1) / (Math.max(0.1, iccomp.lengthMm) + 0.1)),
      icPinsThisNet / totIcPins,
      Math.log1p(icPwrPinCount.get(icRef) ?? 0),
      ni.icCount === 1 ? 1.0 : 0.0,
      // Schematic proximity dims [16..19] filled below when verified schematic coordinates are provided
      0.0,
      0.0,
      0.0,
      0.0,
    ];
    pairs.push({
      passiveIdx: compToIdx.get(pref)!,
      icIdx: compToIdx.get(icRef)!,
      netIdx: nidx,
      feats,
    });
    candidates.push({
      passiveRef: pref,
      passiveNodeIdx: compToIdx.get(pref)!,
      icRef,
      icNodeIdx: compToIdx.get(icRef)!,
      pinNum: pinfo.padNum,
      sharedNetId: sharedNid,
      sharedNetName: ni.name,
      sharedNetNodeIdx: nidx,
      hopType,
    });
  };

  for (const pref of selectedComps) {
    const pcomp = compsByRef.get(pref)!;
    if (!PASSIVE_CATS.has(pcomp.category)) continue;
    const pnets = compToNets.get(pref) ?? new Set<number>();

    // 1-hop candidates on non-GND nets
    for (const nid of pnets) {
      const ni = netsById.get(nid);
      if (!ni || ni.isGnd || !netToIdx.has(nid)) continue;
      const matches = [...(netToLocalIcPins.get(nid) ?? [])].sort((a, b) => {
        const aNotAnchor = a[0] !== exactAnchorRef ? 1 : 0;
        const bNotAnchor = b[0] !== exactAnchorRef ? 1 : 0;
        if (aNotAnchor !== bNotAnchor) return aNotAnchor - bNotAnchor;
        const aNoGnd = a[1].hasAdjGnd ? 0 : 1;
        const bNoGnd = b[1].hasAdjGnd ? 0 : 1;
        if (aNoGnd !== bNoGnd) return aNoGnd - bNoGnd;
        return a[0].localeCompare(b[0]) || a[1].padNum.localeCompare(b[1].padNum);
      });
      const perIcCnt = new Map<string, number>();
      for (const [icRef, pinfo] of matches) {
        const cnt = perIcCnt.get(icRef) ?? 0;
        if (cnt >= 16) continue;
        perIcCnt.set(icRef, cnt + 1);
        addCandidate(pref, icRef, pinfo, nid, 1);
      }
    }

    // 2-hop candidates through a 2-pin passive on a low-deg signal net
    for (const nid of pnets) {
      const ni = netsById.get(nid);
      if (!ni || ni.isGnd || ni.isPower || ni.globalDegree > 8) continue;
      for (const midRef of netToComps.get(nid) ?? []) {
        if (midRef === pref || !compToIdx.has(midRef)) continue;
        const midComp = compsByRef.get(midRef)!;
        if (!PASSIVE_CATS.has(midComp.category) || midComp.pinCount > 4) continue;
        for (const farNid of compToNets.get(midRef) ?? []) {
          if (farNid === nid || !netToIdx.has(farNid)) continue;
          const farNi = netsById.get(farNid);
          if (!farNi || farNi.isGnd || farNi.isPower || farNi.globalDegree > 8) continue;
          for (const [icRef, pinfo] of netToLocalIcPins.get(farNid) ?? []) {
            addCandidate(pref, icRef, pinfo, farNid, 2);
          }
        }
      }
    }
  }

  // Fill optional schematic proximity dims [16..19] identically to graph_features_v2.py
  let hasSchematicCoords = false;
  if (schPlacements) {
    const schByRef = new Map<string, SchComponentPlacement[]>();
    if (schPlacements instanceof Map) {
      for (const [k, v] of schPlacements.entries()) {
        schByRef.set(String(k).toUpperCase(), [...v]);
      }
    } else {
      for (const item of schPlacements as readonly SchComponentPlacement[]) {
        const key = item.ref.toUpperCase();
        const arr = schByRef.get(key) ?? [];
        arr.push(item);
        schByRef.set(key, arr);
      }
    }

    const byPassive = new Map<string, number[]>();
    for (let k = 0; k < candidates.length; k++) {
      const pref = candidates[k].passiveRef;
      const arr = byPassive.get(pref) ?? [];
      arr.push(k);
      byPassive.set(pref, arr);
    }

    for (const [pref, ks] of byPassive) {
      const pPls = schByRef.get(pref.toUpperCase());
      if (!pPls?.length) continue;

      const candMetrics = new Map<number, { sameSheet: number; distNorm: number; sortTier: number; sortDist: number }>();
      const rankItems: Array<{ k: number; tier: number; dist: number }> = [];

      for (const k of ks) {
        const icPls = schByRef.get(candidates[k].icRef.toUpperCase());
        if (!icPls?.length) continue;
        let sameSheet = false;
        let bestDist = Infinity;
        let bestDiag = 363.7;
        for (const pp of pPls) {
          for (const ip of icPls) {
            if (pp.sheetId === ip.sheetId) {
              sameSheet = true;
              const d = Math.hypot(pp.x - ip.x, pp.y - ip.y);
              if (d < bestDist) {
                bestDist = d;
                bestDiag = Math.max(100.0, pp.sheetDiag ?? ip.sheetDiag ?? 1000.0);
              }
            }
          }
        }
        const distNorm = sameSheet ? Math.min(2.0, bestDist / Math.max(10.0, bestDiag * 0.25)) : 2.0;
        const tier = sameSheet ? 0 : 1;
        const sortDist = sameSheet ? Math.round(bestDist * 100) / 100 : 0;
        candMetrics.set(k, { sameSheet: sameSheet ? 1.0 : 0.0, distNorm, sortTier: tier, sortDist });
        rankItems.push({ k, tier, dist: sortDist });
      }

      if (!candMetrics.size) continue;
      rankItems.sort((a, b) => a.tier - b.tier || a.dist - b.dist);
      let curRank = 0;
      for (let idx = 0; idx < rankItems.length; idx++) {
        if (idx > 0 && (rankItems[idx].tier !== rankItems[idx - 1].tier || rankItems[idx].dist !== rankItems[idx - 1].dist)) {
          curRank = idx;
        }
        const k = rankItems[idx].k;
        const m = candMetrics.get(k)!;
        pairs[k].feats[16] = 1.0;
        pairs[k].feats[17] = m.sameSheet;
        pairs[k].feats[18] = m.distNorm;
        pairs[k].feats[19] = 1.0 / (1.0 + curRank);
        hasSchematicCoords = true;
      }
    }
  }

  return {
    anchorRef: exactAnchorRef,
    nodeKinds,
    nodeKeys,
    compToIdx,
    netToIdx,
    nodeFeats,
    edges,
    pairs,
    candidates,
    compsByRef,
    netsById,
    compToNets,
    netToComps,
    adjSigCoupled,
    hasSchematicCoords,
  };
}

// ---------------------------------------------------------------------------
// Hybrid Rule + GNN Guard Layer (crisp rules on xtal / esd / diff_bridge_cap)
// ---------------------------------------------------------------------------

function checkCrispRuleOverride(sg: ExtractedSubgraph, ref: string): SubcircuitRole | null {
  const comp = sg.compsByRef.get(ref);
  if (!comp) return null;

  // 1. ESD/TVS device (Rule F1 = 0.973 vs GNN 0.947 on 68-board test)
  if (comp.category === 'TVS') {
    return 'esd_protection';
  }

  const nets = [...(sg.compToNets.get(ref) ?? [])];
  if (comp.category === 'C' && comp.pinCount === 2 && nets.length === 2) {
    const n0 = sg.netsById.get(nets[0]);
    const n1 = sg.netsById.get(nets[1]);
    if (!n0 || !n1) return null;

    // 2. Crystal load cap (Rule F1 = 1.000 vs GNN 0.729 on 68-board test)
    const sigNet = n0.isGnd && !n1.isGnd && !n1.isPower ? n1 : n1.isGnd && !n0.isGnd && !n0.isPower ? n0 : null;
    if (sigNet && sigNet.globalDegree <= 6) {
      const touchesXtal = (sg.netToComps.get(sigNet.netId) ?? []).some(
        (nb) => sg.compsByRef.get(nb)?.category === 'XTAL',
      );
      const smallCap = comp.capF !== null ? comp.capF <= 220e-12 : comp.lengthMm <= 2.5;
      if (touchesXtal && smallCap) return 'xtal_load_cap';
    }

    // 3. Diff bridge cap bridging two adjacent non-power/non-gnd IC pins (Rule F1 = 0.848 vs GNN 0.727)
    if (!n0.isGnd && !n0.isPower && !n1.isGnd && !n1.isPower && n0.netId !== n1.netId) {
      if (sg.adjSigCoupled.get(n0.netId)?.has(n1.netId)) {
        return 'diff_bridge_cap';
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Public Stage 3 & Stage 1 Advisory APIs
// ---------------------------------------------------------------------------

export type PlacementOrientLabel = 'radial_inward' | 'radial_outward' | 'tangential';

const ORIENT_LABELS: readonly PlacementOrientLabel[] = [
  'radial_inward',
  'radial_outward',
  'tangential',
];

export interface GnnPlacementPrior {
  pred_dist_mm: number;
  orient: PlacementOrientLabel;
  chain_rank: number; // 0.0 innermost near IC pin -> 1.0 outermost
  same_layer_prob: number;
  /** Raw 6-dim Head-4 ONNX prior outputs `[log1p(dist), orient_logits(3), chain_logit, same_layer_logit]` for Micro. */
  raw_prior?: number[];
}

export interface GnnPassivePrediction {
  ref: string;
  role: SubcircuitRole;
  confidence: number;
  source: 'gnn' | 'rule_override';
  gnn_role?: SubcircuitRole;
  /** Full 10-class softmax role probability vector from Sense GNN (`ROLE_CLASSES` order) for Micro `cond_feats[50..59]`. */
  role_probs?: number[];
  top_owner?: { ic: string; pin: string; net: string; prob: number };
  placement_prior?: GnnPlacementPrior;
}

export interface GnnSharedRailSuggestion {
  ref: string;
  net: string;
  role: SubcircuitRole;
  candidates: Array<{ target_ic: string; target_pin: string; prob: number }>;
}

export interface GnnTemplatePrior {
  rank: number;
  template_id: string;
  family: string;
  score: number;
  ref_ic: string;
  source_repo: string;
  role_priors: Record<string, { dist_mm_median: number; radial_inward_pct?: number }>;
}

export interface AnchorGnnPrior {
  engine: 'rust_onnx_zero_dep';
  arch: string;
  schematic_used: boolean;
  anchor_ref: string;
  latency_ms: number;
  nodes: number;
  candidate_pairs: number;
  roles: GnnPassivePrediction[];
  shared_rail_suggestions: GnnSharedRailSuggestion[];
  top_templates: GnnTemplatePrior[];
}

function summarizeTemplateJson(
  hit: { rank: number; score: number; rawJson: string },
): GnnTemplatePrior | null {
  try {
    const parsed = JSON.parse(hit.rawJson) as Record<string, any>;
    const ic = parsed.ic ?? {};
    const perRole = (parsed.placement_stats?.per_role_placement ?? {}) as Record<string, any>;
    const rolePriors: GnnTemplatePrior['role_priors'] = {};
    for (const [role, info] of Object.entries(perRole)) {
      if (!info || typeof info.dist_mm_median !== 'number') continue;
      const orient = info.orient_dist as Record<string, number> | undefined;
      const radialIn =
        typeof orient?.radial_pin_facing_ic === 'number'
          ? Math.round(orient.radial_pin_facing_ic * 1000) / 10
          : undefined;
      rolePriors[role] = {
        dist_mm_median: Math.round(info.dist_mm_median * 100) / 100,
        ...(radialIn !== undefined ? { radial_inward_pct: radialIn } : {}),
      };
    }
    return {
      rank: hit.rank,
      template_id: String(parsed.template_id ?? ''),
      family: String(parsed.family ?? ''),
      score: Math.round(hit.score * 1000) / 1000,
      ref_ic: `${ic.value ?? '?'} (${ic.pin_count ?? '?'}p)`,
      source_repo: String(parsed.source_repo ?? ''),
      role_priors: rolePriors,
    };
  } catch {
    return null;
  }
}

/**
 * Run Rust zero-dep ONNX GraphGPS/GNN + 7-family template retrieval for a Stage 3 anchor IC.
 * Returns `null` gracefully if the Rust binary or ONNX assets are unavailable.
 */
export async function analyzeAnchorSubcircuitGnn(
  scene: Scene,
  anchorRef: string,
  opts: {
    focusRefs?: readonly string[];
    skippedRefs?: readonly string[];
    topK?: number;
    schPlacements?: ReadonlyMap<string, SchComponentPlacement[]> | readonly SchComponentPlacement[] | null;
    binPath?: string;
    modelDir?: string;
  } = {},
): Promise<AnchorGnnPrior | null> {
  const sg = extractIcSubgraphFromScene(scene, anchorRef, 96, 18, 6, opts.schPlacements);
  if (!sg) return null;

  const out = await inferSubcircuitGnnWithRustWorker(
    {
      nodeFeats: sg.nodeFeats,
      edges: sg.edges,
      pairs: sg.pairs,
      topK: opts.topK ?? 3,
    },
    { binPath: opts.binPath, modelDir: opts.modelDir },
  );
  if (!out) return null;

  const roleByIdx = new Map(out.roles.map((r) => [r.nodeIdx, r]));
  const priorByIdx = new Map(out.placementPriors.map((p) => [p.nodeIdx, p]));
  const ownersByPassive = new Map<string, Array<{ ic: string; pin: string; net: string; prob: number }>>();
  for (const own of out.ownership) {
    const meta = sg.candidates[own.pairIdx];
    if (!meta) continue;
    const arr = ownersByPassive.get(meta.passiveRef) ?? [];
    arr.push({
      ic: meta.icRef,
      pin: meta.pinNum,
      net: meta.sharedNetName,
      prob: Math.round(own.prob * 1000) / 1000,
    });
    ownersByPassive.set(meta.passiveRef, arr);
  }
  for (const arr of ownersByPassive.values()) {
    arr.sort((a, b) => b.prob - a.prob);
  }

  const focusSet = opts.focusRefs?.length
    ? new Set(opts.focusRefs.map((r) => r.toUpperCase()))
    : null;
  const skippedSet = opts.skippedRefs?.length
    ? new Set(opts.skippedRefs.map((r) => r.toUpperCase()))
    : new Set<string>();

  const roles: GnnPassivePrediction[] = [];
  const sharedRailSuggestions: GnnSharedRailSuggestion[] = [];

  for (const [ref, nidx] of sg.compToIdx) {
    const comp = sg.compsByRef.get(ref);
    if (!comp || !PASSIVE_CATS.has(comp.category)) continue;

    const rawRole = roleByIdx.get(nidx);
    const gnnRole = ROLE_CLASSES[rawRole?.classIdx ?? 9] ?? 'other';
    const gnnConf = Math.round((rawRole?.bestProb ?? 0) * 1000) / 1000;
    const override = checkCrispRuleOverride(sg, ref);
    const finalRole = override ?? gnnRole;
    const owners = ownersByPassive.get(ref) ?? [];
    const rawPrior = priorByIdx.get(nidx);
    const placementPrior: GnnPlacementPrior | undefined = rawPrior
      ? {
          pred_dist_mm: Math.round(rawPrior.predDistMm * 100) / 100,
          orient: ORIENT_LABELS[rawPrior.orientIdx] ?? 'tangential',
          chain_rank: Math.round(rawPrior.chainRankNorm * 1000) / 1000,
          same_layer_prob: Math.round(rawPrior.sameLayerProb * 1000) / 1000,
          ...(Array.isArray(rawPrior.raw) && rawPrior.raw.length >= 6
            ? { raw_prior: rawPrior.raw.slice(0, 6).map((v) => (Number.isFinite(v) ? v : 0)) }
            : {}),
        }
      : undefined;

    const inFocus = !focusSet || focusSet.has(ref.toUpperCase()) || skippedSet.has(ref.toUpperCase());
    if (inFocus) {
      roles.push({
        ref,
        role: finalRole,
        confidence: override ? 0.98 : gnnConf,
        source: override ? 'rule_override' : 'gnn',
        ...(override && override !== gnnRole ? { gnn_role: gnnRole } : {}),
        ...(Array.isArray(rawRole?.probs) && rawRole!.probs.length === ROLE_CLASSES.length
          ? { role_probs: rawRole!.probs.map((v) => (Number.isFinite(v) ? v : 0)) }
          : {}),
        ...(owners[0] ? { top_owner: owners[0] } : {}),
        ...(placementPrior ? { placement_prior: placementPrior } : {}),
      });
    }

    // Surface advisory ranked ownership for shared-power-rail decoupling caps
    const pnets = [...(sg.compToNets.get(ref) ?? [])];
    const pwrNet = pnets.map((n) => sg.netsById.get(n)).find((ni) => ni?.isPower);
    const hasGnd = pnets.some((n) => sg.netsById.get(n)?.isGnd);
    if (comp.category === 'C' && pwrNet && hasGnd && owners.length >= 1) {
      const touchesAnchor = owners.some((o) => o.ic.toUpperCase() === sg.anchorRef.toUpperCase());
      if (touchesAnchor || skippedSet.has(ref.toUpperCase())) {
        sharedRailSuggestions.push({
          ref,
          net: pwrNet.name,
          role: finalRole,
          candidates: owners.slice(0, 3).map((o) => ({
            target_ic: o.ic,
            target_pin: o.pin,
            prob: o.prob,
          })),
        });
      }
    }
  }

  roles.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));
  sharedRailSuggestions.sort((a, b) => a.ref.localeCompare(b.ref, 'en', { numeric: true }));

  const topTemplates = out.templates
    .map(summarizeTemplateJson)
    .filter((t): t is GnnTemplatePrior => t !== null);

  return {
    engine: 'rust_onnx_zero_dep',
    arch: out.modelInfo.arch,
    schematic_used: sg.hasSchematicCoords && out.modelInfo.pairFeatDim >= 20,
    anchor_ref: sg.anchorRef,
    latency_ms: Math.round((out.elapsedUs / 1000) * 100) / 100,
    nodes: sg.nodeFeats.length,
    candidate_pairs: sg.pairs.length,
    roles,
    shared_rail_suggestions: sharedRailSuggestions.slice(0, 20),
    top_templates: topTemplates,
  };
}

export interface BoardDecouplingGnnHint {
  ref: string;
  role: SubcircuitRole;
  confidence: number;
  schematic_used: boolean;
  top_owners: Array<{ target_ic: string; target_pin: string; prob: number }>;
}

/**
 * Stage 1 (`pcb_handoff`) board-wide advisory scan: runs the Rust ONNX GraphGPS/GNN on top multi-pin
 * ICs (optionally enriched with non-tab-switching schematic proximity coords) and aggregates ranked
 * `(target_ic, target_pin, prob)` suggestions for decoupling caps on shared power rails.
 * Purely advisory (never sets `verified: true`).
 */
export async function analyzeBoardDecouplingGnn(
  scene: Scene,
  opts: {
    maxIcs?: number;
    schPlacements?: ReadonlyMap<string, SchComponentPlacement[]> | readonly SchComponentPlacement[] | null;
    binPath?: string;
    modelDir?: string;
  } = {},
): Promise<Map<string, BoardDecouplingGnnHint>> {
  const hints = new Map<string, BoardDecouplingGnnHint>();
  const { compsByRef } = buildSceneIndex(scene);
  const ics = [...compsByRef.values()]
    .filter((c) => c.category === 'IC' && c.pinCount >= 4)
    .sort((a, b) => b.pinCount - a.pinCount || a.ref.localeCompare(b.ref))
    .slice(0, opts.maxIcs ?? 12);

  const ownerScores = new Map<string, Map<string, { target_ic: string; target_pin: string; prob: number }>>();
  const bestRole = new Map<string, { role: SubcircuitRole; confidence: number; schematicUsed: boolean }>();

  for (const ic of ics) {
    const prior = await analyzeAnchorSubcircuitGnn(scene, ic.ref, {
      topK: 0,
      schPlacements: opts.schPlacements,
      binPath: opts.binPath,
      modelDir: opts.modelDir,
    });
    if (!prior) break; // binary/model unavailable
    for (const r of prior.roles) {
      const key = r.ref.toUpperCase();
      const prev = bestRole.get(key);
      if (!prev || r.confidence > prev.confidence) {
        bestRole.set(key, { role: r.role, confidence: r.confidence, schematicUsed: prior.schematic_used });
      }
    }
    for (const s of prior.shared_rail_suggestions) {
      const key = s.ref.toUpperCase();
      let map = ownerScores.get(key);
      if (!map) {
        map = new Map();
        ownerScores.set(key, map);
      }
      for (const cand of s.candidates) {
        const ck = `${cand.target_ic.toUpperCase()}::${cand.target_pin}`;
        const prev = map.get(ck);
        if (!prev || cand.prob > prev.prob) {
          map.set(ck, cand);
        }
      }
    }
  }

  for (const [key, map] of ownerScores) {
    const ranked = [...map.values()].sort((a, b) => b.prob - a.prob).slice(0, 3);
    const rb = bestRole.get(key) ?? { role: 'hf_decoupling' as SubcircuitRole, confidence: 0, schematicUsed: false };
    hints.set(key, {
      ref: key,
      role: rb.role,
      confidence: rb.confidence,
      schematic_used: rb.schematicUsed,
      top_owners: ranked,
    });
  }
  return hints;
}
