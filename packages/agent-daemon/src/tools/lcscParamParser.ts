/**
 * 立创官方参数解析、基准 SI 单位归一化与强品类系列元数据提取。
 *
 * 设计约束（来自 989 颗真实立创样本审计）：
 * 1. 同一 param_code 存在多单位混用（V/mV、uA/mA、pF/nF/uF、Ω/kΩ/MΩ），必须统一到基准单位。
 * 2. 约 14% 参数为区间值（1.25V~37V、2.3V~3.6V、-40℃~+125℃），拆成 value_min / value_max。
 * 3. 单参数可含多个工况点（160mV@(100mA)；320mV@(200mA)、900mΩ@10V；1.1Ω@4.5V），拆成多行 point_idx。
 * 4. 噪声存在不同量纲（uVrms vs %Vout），保留 canonical_unit 区分量纲避免误比。
 * 5. 拓扑比值（如 输入数/输出数 = 8/2）以 value_min=8, value_max=2, canonical_unit='in/out' 结构化。
 * 6. 品类强隔离：series_id 必带 catalog_code 前缀，RT9013 (011501 LDO) 与 9013 (010503 BJT) 永不混并。
 */

import type { LcscOfficialAttr } from './lcscOfficial.js';

export interface ParsedAttrPoint {
  paramCode: string;
  pointIdx: number;
  paramName: string;
  canonicalKey: string;
  valueText: string;
  valueMin: number | null;
  valueMax: number | null;
  canonicalUnit: string;
  rawUnit: string;
  condText: string;
  condNum: number | null;
  condUnit: string;
}

export interface SeriesMetadata {
  isPassive: boolean;
  normalizedModel: string;
  /** 官方 paramList 中的“系列”字段（如 74CBTLV / 74LVC / 74HC） */
  officialSeries: string;
  /** 宽系列前缀，服务于选型雷达槽位 A（如 RT90 / ME62 / XC62 / TLV7 / STM32F1） */
  brandPrefix: string;
  /** 子型号去重核（同款不同封装/厂家的去重粒度，如 RT9013 / ME6211 / 74CBTLV3257 / 1117） */
  subSeries: string;
  /** 品类强隔离系列 ID：`catalogCode|subSeries`（被动件为空串，不进系列向量库） */
  seriesId: string;
}

export interface NormalizedQuantity {
  min: number;
  max: number;
  canonicalUnit: string;
  rawUnit: string;
}

// 被动件及基础发光件品类前缀：直接关闭系列向量与分族，走 SQL 参数近邻
const PASSIVE_CATALOG_PREFIXES = ['0101', '0102', '0103', '0126'];

export function isPassiveCatalog(catalogCode: string): boolean {
  const c = String(catalogCode || '').trim();
  return PASSIVE_CATALOG_PREFIXES.some((p) => c.startsWith(p));
}

// 高频品类别名 → catalogCode 前缀（供 LLM 传参便利）
export const CATALOG_ALIASES: Record<string, string[]> = {
  ldo: ['011501'],
  regulator: ['011501', '011504', '011502'],
  dcdc: ['011504', '011502'],
  buck: ['011504', '011502'],
  boost: ['011504', '011502'],
  charger: ['011508'],
  battery: ['011508'],
  vref: ['011506'],
  mlcc: ['010201'],
  cap: ['010201', '0102'],
  capacitor: ['010201', '0102'],
  res: ['010106', '0101'],
  resistor: ['010106', '0101'],
  inductor: ['0103'],
  bead: ['01171512'],
  ferrite: ['01171512'],
  diode: ['0104'],
  schottky: ['010405'],
  zener: ['010401'],
  tvs: ['010525'],
  esd: ['010525'],
  mosfet: ['010510'],
  mos: ['010510'],
  bjt: ['010503'],
  opamp: ['013701'],
  amp: ['013701'],
  adc: ['01171004'],
  switch: ['013209', '01170828'],
  analogswitch: ['01170828'],
  mux: ['013209', '01170828'],
  buffer: ['013214'],
  levelshifter: ['013207'],
  mcu: ['013047'],
  eeprom: ['013402'],
  usb: ['01170801'],
  rs485: ['01170803'],
  opto: ['01174505'],
  rtc: ['013306'],
  clock: ['013311'],
  pll: ['013311'],
  tcxo: ['011118'],
  oscillator: ['011110', '011118'],
  xo: ['011110', '011118'],
  crystal: ['011114', '011110', '011118'],
  led: ['012605'],
};

export function resolveCatalogPrefixes(input?: string): string[] {
  const raw = String(input ?? '').trim();
  if (!raw) return [];
  if (/^\d{2,}$/.test(raw)) return [raw];
  const lower = raw.toLowerCase().replace(/[\s_-]+/g, '');
  if (CATALOG_ALIASES[lower]) return CATALOG_ALIASES[lower];
  for (const [alias, codes] of Object.entries(CATALOG_ALIASES)) {
    if (lower.includes(alias)) return codes;
  }
  return [];
}

// 跨品类语义槽位映射（优先 paramCode 精确表，再按 paramName 规则归类）
const PARAM_CODE_CANONICAL: Record<string, string> = {
  param_13303: 'polarity',
  param_13305_n: 'vin',
  param_13306_s: 'vout',
  param_13311_n: 'iout',
  param_13310_n: 'iq',
  param_13309_nt: 'dropout',
  param_13312_nt: 'psrr',
  param_13313: 'noise',
  param_13316: 'features',
  param_13317_st: 'temp_range',
  param_10849: 'output_type',
  param_13304_n: 'channel_count',
  param_10951_n: 'capacitance',
  param_10952_s: 'tolerance',
  param_10953_n: 'voltage_rating',
  param_10954: 'temp_coeff',
  param_10835_n: 'resistance',
  param_15050_s: 'io_ratio',
  param_34561: 'series',
  param_15167: 'series',
  param_19066: 'polarity',
  param_13427_nt: 'vrwm',
  param_13428_nt: 'vbr',
  param_13432_nt: 'vclamp',
  param_13431_nt: 'ipp',
  param_13433_nt: 'ppp',
  param_13430_n: 'ir',
  param_29941_n: 'cj',
  param_11381_n: 'id',
  param_11382_n: 'pd',
  param_11383_nt: 'rdson',
  param_11384_n: 'vgs_th',
  param_11386_n: 'ciss',
  param_13460: 'dcdc_mode',
  param_13461: 'sync_rect',
  param_13463: 'topology',
  param_13056: 'cpu_core',
};

const PARAM_NAME_RULES: Array<[RegExp, string]> = [
  [/压差|dropout/i, 'dropout'],
  [/纹波抑制|psrr/i, 'psrr'],
  [/噪声|noise/i, 'noise'],
  [/静态电流|待机电流|quiescent\s*current|standby\s*current|supply\s*current|current\s*-\s*supply|\biq\b/i, 'iq'],
  [/输出电压|output\s*voltage|\bvout\b/i, 'vout'],
  [/输出电流|output\s*current|\biout\b/i, 'iout'],
  [/反向工作电压|反向截止电压|反向关断电压|reverse\s*stand-?off|vrwm/i, 'vrwm'],
  [/工作电压|输入电压|供电电压|voltage\s*-\s*supply|single\s*supply|supply\s*voltage|input\s*voltage|\bvin\b/i, 'vin'],
  [/额定电压|直流反向耐压|漏源电压|drain\s*to\s*source\s*voltage|voltage\s*rating|voltage\s*-\s*rated|\bvds\b|\bvr\b/i, 'voltage_rating'],
  [/击穿电压|breakdown\s*voltage|\bvbr\b/i, 'vbr'],
  [/钳位电压|clamping\s*voltage|vclamp/i, 'vclamp'],
  [/正向压降|forward\s*voltage|\bvf\b/i, 'vf'],
  [/反向漏?电流|reverse\s*(?:leakage|current)|\bir\b/i, 'ir'],
  [/整流电流|平均整流|rectified\s*current/i, 'if_avg'],
  [/峰值脉冲电流|peak\s*pulse\s*current|ipp/i, 'ipp'],
  [/峰值脉冲功率|peak\s*pulse\s*power|ppp/i, 'ppp'],
  [/导通电阻|rds\(on\)|rdson/i, 'rdson'],
  [/阈值电压|gate\s*threshold|vgs\(th\)/i, 'vgs_th'],
  [/栅极电压|栅源电压|vgs_max|\bvgs\b(?!\s*\(th\))/i, 'vgs_max'],
  [/连续漏极电流|continuous\s*drain|\bid\b/i, 'id'],
  [/静电保护|esd\s*protection|\besd\b/i, 'esd'],
  [/耗散功率|额定功率|功率|power\s*dissipation|power\s*\(watts\)|rated\s*power|\bpd\b/i, 'pd'],
  [/输入电容|input\s*capacitance|ciss/i, 'ciss'],
  [/结电容|junction\s*capacitance|\bcj\b/i, 'cj'],
  [/容值|电容值|capacitance/i, 'capacitance'],
  [/阻值|电阻值|resistance/i, 'resistance'],
  [/电感值|感值|inductance/i, 'inductance'],
  [/饱和电流|saturation\s*current|isat/i, 'isat'],
  [/额定电流|温升电流|rated\s*current|current\s*rating|rated_current|\birms\b/i, 'rated_current'],
  [/直流电阻|dc\s*resistance|\bdcr\b/i, 'dcr'],
  [/精度|容差|^误差$|tolerance/i, 'tolerance'],
  [/温度系数|介质|temperature\s*coeff|dielectric/i, 'temp_coeff'],
  [/工作温度|operating\s*temp/i, 'temp_range'],
  [/输入数\/输出数|io_ratio/i, 'io_ratio'],
  [/传播延迟|propagation\s*delay|\btpd\b/i, 'tpd'],
  [/功能特性|^features$/i, 'features'],
  [/^系列$|^series$/i, 'series'],
  [/拓扑结构|^topology$/i, 'topology'],
  [/功能类型|^function$/i, 'dcdc_mode'],
  [/同步整流|synchronous\s*rectifier/i, 'sync_rect'],
  [/cpu内核|cpu\s*core/i, 'cpu_core'],
  [/主频|cpu\s*maximum\s*speed/i, 'cpu_speed'],
  [/程序存储容量|program\s*storage\s*size/i, 'flash_size'],
  [/^ram容量$|ram\s*size/i, 'ram_size'],
  [/gpio数|number\s*of\s*i\/o/i, 'io_count'],
  [/增益带宽积|gain\s*bandwidth/i, 'gbw'],
  [/压摆率|slew\s*rate/i, 'slew_rate'],
  [/输入失调电压|input\s*offset\s*voltage|\bvos\b/i, 'vos'],
  [/共模抑制比|\bcmrr\b/i, 'cmrr'],
  [/分辨率|resolution\s*\(bits\)/i, 'resolution_bits'],
  [/采样率|sampling\s*rate/i, 'sampling_rate'],
  [/^接口$|^interface$/i, 'interface'],
  [/极性|沟道类型|^类型$|^type$|output\s*configuration|channel\s*type|polarity/i, 'polarity'],
  [/通道数|输出通道数|number\s*of\s*(?:channels|outputs|gates|circuits|elements)/i, 'channel_count'],
  [/输出类型|output\s*type/i, 'output_type'],
  [/数据速率|波特率|data\s*rate/i, 'data_rate'],
  [/频率稳定度|常温频差|frequency\s*stability|freq_stability/i, 'freq_stability'],
  [/频率|frequency/i, 'frequency'],
];

export function resolveCanonicalKey(paramCode: string, paramName: string): string {
  const code = String(paramCode || '').trim();
  if (code && PARAM_CODE_CANONICAL[code]) return PARAM_CODE_CANONICAL[code];
  const name = String(paramName || '').trim();
  for (const [re, key] of PARAM_NAME_RULES) {
    if (re.test(name)) return key;
  }
  return code || name;
}

// 单位 → [基准单位, 换算倍率]
const UNIT_TABLE: Record<string, [string, number]> = {
  // Voltage → V
  uvrms: ['Vrms', 1e-6],
  nvrms: ['Vrms', 1e-9],
  mvrms: ['Vrms', 1e-3],
  vrms: ['Vrms', 1],
  nv: ['V', 1e-9],
  uv: ['V', 1e-6],
  mv: ['V', 1e-3],
  v: ['V', 1],
  kv: ['V', 1e3],
  // Noise relative
  '%vout': ['%Vout', 1],
  // Current → A
  pa: ['A', 1e-12],
  na: ['A', 1e-9],
  ua: ['A', 1e-6],
  ma: ['A', 1e-3],
  a: ['A', 1],
  ka: ['A', 1e3],
  // Resistance → Ω（注意：MΩ 大小写特例由 normalizeUnitLookup 先行拦截，不在此表放重复键）
  'uω': ['Ω', 1e-6],
  'mω': ['Ω', 1e-3],
  'ω': ['Ω', 1],
  'kω': ['Ω', 1e3],
  uohm: ['Ω', 1e-6],
  mohm: ['Ω', 1e-3],
  ohm: ['Ω', 1],
  kohm: ['Ω', 1e3],
  r: ['Ω', 1],
  kr: ['Ω', 1e3],
  mr: ['Ω', 1e6],
  // Capacitance → F
  ff: ['F', 1e-15],
  pf: ['F', 1e-12],
  nf: ['F', 1e-9],
  uf: ['F', 1e-6],
  mf: ['F', 1e-3],
  f: ['F', 1],
  // Inductance → H
  nh: ['H', 1e-9],
  uh: ['H', 1e-6],
  mh: ['H', 1e-3],
  h: ['H', 1],
  // Power → W
  uw: ['W', 1e-6],
  mw: ['W', 1e-3],
  w: ['W', 1],
  kw: ['W', 1e3],
  // Frequency → Hz
  hz: ['Hz', 1],
  khz: ['Hz', 1e3],
  mhz: ['Hz', 1e6],
  ghz: ['Hz', 1e9],
  // Time → s
  ps: ['s', 1e-12],
  ns: ['s', 1e-9],
  us: ['s', 1e-6],
  ms: ['s', 1e-3],
  s: ['s', 1],
  // Decibel / Temp / Percent / ppm
  db: ['dB', 1],
  '℃': ['℃', 1],
  '°c': ['℃', 1],
  c: ['℃', 1],
  '%': ['%', 1],
  ppb: ['ppm', 1e-3],
  ppm: ['ppm', 1],
  'ppm/℃': ['ppm/℃', 1],
};

function normalizeUnitLookup(rawUnit: string, canonicalKey?: string): [string, number] | null {
  const trimmed = rawUnit.trim().replace(/µ|μ/g, 'u');
  if (!trimmed) return null;
  // 大小写敏感特例：MΩ (兆欧) vs mΩ (毫欧), MHz vs mHz
  if (trimmed === 'MΩ' || trimmed === 'Mohm' || trimmed === 'MOhm') return ['Ω', 1e6];
  if (trimmed === 'mΩ' || trimmed === 'mohm') return ['Ω', 1e-3];
  if (trimmed === 'MHz') return ['Hz', 1e6];
  if (trimmed === 'mHz') return ['Hz', 1e-3];
  if (trimmed === 'MW') return ['W', 1e6];
  if (trimmed === 'mW') return ['W', 1e-3];
  if (trimmed === 'MV') return ['V', 1e6];
  if (trimmed === 'mV') return ['V', 1e-3];
  if (trimmed === 'MA') return ['A', 1e6];
  if (trimmed === 'mA') return ['A', 1e-3];
  // 噪声参数里裸写的 uV / nV / mV 默认按 Vrms 归档（立创常把 40uVrms 简写为 40uV）
  const low = trimmed.toLowerCase();
  if (canonicalKey === 'noise' && (low === 'uv' || low === 'nv' || low === 'mv' || low === 'v')) {
    return UNIT_TABLE[`${low}rms`] ?? null;
  }
  // 电阻参数里常见简写：4.99k / 10K / 1M / 10m（省写 Ω）
  if (canonicalKey === 'resistance' || canonicalKey === 'dcr' || canonicalKey === 'rdson') {
    if (trimmed === 'k' || trimmed === 'K') return ['Ω', 1e3];
    if (trimmed === 'M') return ['Ω', 1e6];
    if (trimmed === 'm') return ['Ω', 1e-3];
  }
  return UNIT_TABLE[low] ?? null;
}

const SINGLE_QTY_RE = /^(±)?\s*([+-]?\d+(?:\.\d+)?)\s*([a-zA-ZΩ℃°%µμ/]+)?$/;
const RANGE_QTY_RE =
  /^([+-]?\d+(?:\.\d+)?)\s*([a-zA-ZΩ℃°%µμ/]+)?\s*[~～]\s*([+-]?\d+(?:\.\d+)?)\s*([a-zA-ZΩ℃°%µμ/]+)?$/;
const RATIO_RE = /^(\d+)\s*\/\s*(\d+)$/;

// 容差 / 温漂 / 频偏 / ESD 耐压类的 `±X` 在工程检索中均按“半宽绝对幅值”过滤（例如 `tolerance <= 1%`、
// `temp_coeff <= 50ppm/℃`、`freq_stability <= 1ppm`），因此存正幅值 `[X, X]`，避免 `[-10, 10]` 在
// `vMin <= 1` 时误匹配；而双极物理电压/电流范围（如 `Vgs = ±10V`、`双电源 = ±16V`、`Vout = ±12V`）
// 则保留有符号对称区间 `[-X, +X]`，以支持 `covers -8V` 与 `>= 10V` 双重检索。
const UNSIGNED_PM_KEYS = new Set(['tolerance', 'temp_coeff', 'freq_stability', 'esd']);
const UNSIGNED_PM_UNITS = new Set(['%', 'ppm', 'ppm/℃', 'dB', '℃']);

/**
 * 解析单值、范围值或比值，并换算为标准 SI 基准单位。
 * - `±X` 对容差/温漂/频偏/ESD（及 `%` / `ppm` / `ppm/℃` / `dB` / `℃`）存无符号半宽幅值 `[|X|, |X|]`；
 * - `±X` 对其余双极物理量（如 `Vgs = ±10V`、`Vout = ±12V`）存有符号对称区间 `[-|X|, +|X|]`。
 */
export function parseQuantity(raw: string, canonicalKey?: string): NormalizedQuantity | null {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;

  // 拓扑比值，如 输入数/输出数 = 8/2
  if (canonicalKey === 'io_ratio') {
    const rm = RATIO_RE.exec(cleaned);
    if (rm) {
      return {
        min: Number(rm[1]),
        max: Number(rm[2]),
        canonicalUnit: 'in/out',
        rawUnit: 'in/out',
      };
    }
  }

  // 范围值，如 -40℃~+125℃, 2.3V~3.6V, 1.25~37V
  const rangeMatch = RANGE_QTY_RE.exec(cleaned);
  if (rangeMatch) {
    const n1 = Number(rangeMatch[1]);
    const u1 = rangeMatch[2] || rangeMatch[4] || '';
    const n2 = Number(rangeMatch[3]);
    const u2 = rangeMatch[4] || rangeMatch[2] || '';
    if (!Number.isFinite(n1) || !Number.isFinite(n2)) return null;
    const m1 = u1 ? normalizeUnitLookup(u1, canonicalKey) : null;
    const m2 = u2 ? normalizeUnitLookup(u2, canonicalKey) : null;
    if (m1 && m2 && m1[0] === m2[0]) {
      const v1 = n1 * m1[1];
      const v2 = n2 * m2[1];
      return {
        min: Math.min(v1, v2),
        max: Math.max(v1, v2),
        canonicalUnit: m1[0],
        rawUnit: u2 || u1,
      };
    }
    if (!u1 && !u2) {
      return { min: Math.min(n1, n2), max: Math.max(n1, n2), canonicalUnit: '', rawUnit: '' };
    }
    return null;
  }

  // 单值或对称 ± 值，如 480mV, 1.3V, 8.5uVrms, 0.003%Vout, ±10%, ±10V, 100nF
  const singleMatch = SINGLE_QTY_RE.exec(cleaned);
  if (singleMatch) {
    const hasPlusMinus = Boolean(singleMatch[1]);
    const n = Number(singleMatch[2]);
    const rawUnit = singleMatch[3] || '';
    if (!Number.isFinite(n)) return null;
    if (!rawUnit) {
      const absN = Math.abs(n);
      const keepUnsigned = Boolean(canonicalKey && UNSIGNED_PM_KEYS.has(canonicalKey));
      return hasPlusMinus && !keepUnsigned
        ? { min: -absN, max: absN, canonicalUnit: '', rawUnit: '' }
        : { min: hasPlusMinus ? absN : n, max: hasPlusMinus ? absN : n, canonicalUnit: '', rawUnit: '' };
    }
    const mapped = normalizeUnitLookup(rawUnit, canonicalKey);
    if (!mapped) return null;
    const v = n * mapped[1];
    if (hasPlusMinus) {
      const absV = Math.abs(v);
      const keepUnsigned =
        (canonicalKey && UNSIGNED_PM_KEYS.has(canonicalKey)) || UNSIGNED_PM_UNITS.has(mapped[0]);
      if (keepUnsigned) {
        return { min: absV, max: absV, canonicalUnit: mapped[0], rawUnit };
      }
      return { min: -absV, max: absV, canonicalUnit: mapped[0], rawUnit };
    }
    return { min: v, max: v, canonicalUnit: mapped[0], rawUnit };
  }

  return null;
}

function splitAtCondition(segment: string): { main: string; condText: string } {
  const idx = segment.indexOf('@');
  if (idx < 0) return { main: segment.trim(), condText: '' };
  const main = segment.slice(0, idx).trim();
  let cond = segment.slice(idx + 1).trim();
  if (cond.startsWith('(') && cond.endsWith(')')) {
    cond = cond.slice(1, -1).trim();
  }
  return { main, condText: cond };
}

function parseConditionScalar(condText: string): { condNum: number | null; condUnit: string } {
  if (!condText) return { condNum: null, condUnit: '' };
  // 取第一个数值工况（如 "3.3V,50pF" → 3.3V，"500mA" → 0.5A，"10kHz" → 10000Hz）
  const firstPart = condText.split(/[,，]/)[0]?.trim() ?? '';
  const q = parseQuantity(firstPart);
  if (!q) return { condNum: null, condUnit: '' };
  return { condNum: q.min, condUnit: q.canonicalUnit };
}

/** 将一条立创原始参数拆解为一个或多个标准化工况点。 */
export function parseOfficialAttr(attr: LcscOfficialAttr): ParsedAttrPoint[] {
  const canonicalKey = resolveCanonicalKey(attr.code, attr.name);
  const raw = String(attr.value || '').trim();
  if (!raw || raw === '-' || raw === '--') return [];

  // 多工况点拆分：仅当分号切出的子段包含数值或 @ 时拆多行（功能特性等枚举保持单行）
  const parts =
    canonicalKey === 'features' || canonicalKey === 'series'
      ? [raw]
      : raw
          .split(/[；;]/)
          .map((s) => s.trim())
          .filter(Boolean);

  const shouldSplit =
    parts.length > 1 && parts.some((p) => /@/.test(p) || parseQuantity(splitAtCondition(p).main, canonicalKey) !== null);
  const segments = shouldSplit ? parts : [raw];

  const out: ParsedAttrPoint[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const { main, condText } = splitAtCondition(seg);
    const qty = parseQuantity(main, canonicalKey);
    const cond = parseConditionScalar(condText);
    out.push({
      paramCode: attr.code,
      pointIdx: i,
      paramName: attr.name,
      canonicalKey,
      valueText: seg,
      valueMin: qty ? qty.min : null,
      valueMax: qty ? qty.max : null,
      canonicalUnit: qty ? qty.canonicalUnit : '',
      rawUnit: qty ? qty.rawUnit : '',
      condText,
      condNum: cond.condNum,
      condUnit: cond.condUnit,
    });
  }
  return out;
}

/** 解析来自用户/LLM 过滤器的数值字符串（如 "200mV"、"100nF"、"10kΩ"、"8/2"）。 */
export function parseFilterQuantity(raw: string | number, canonicalKey?: string): NormalizedQuantity | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return { min: raw, max: raw, canonicalUnit: '', rawUnit: '' };
  }
  return parseQuantity(String(raw ?? ''), canonicalKey);
}

// ------------------------------------------------------------------
// 强品类系列与宽前缀提取（取代脆弱的 5 行全品类正则）
// ------------------------------------------------------------------

const PACKAGING_SUFFIX_RE =
  /(?:,\d{3}|\/NOPB|-?TRG\d*|-?T&R|-?TR|-?TU|-?TA|-?R\d|\([A-Z0-9-]+\)|-G|-N|-F|-T|-E\d?)+$/gi;

export function stripPackagingSuffix(model: string): string {
  let s = String(model || '').toUpperCase().trim();
  // 去掉括号备注与 Nexperia ",215" / ",115" 卷带码
  s = s.replace(/\([^)]*\)/g, '').replace(/,\d{3}$/g, '').trim();
  s = s.replace(PACKAGING_SUFFIX_RE, '').trim();
  return s.replace(/[-/_]+$/g, '');
}

function extractPassiveSeriesFamily(
  cat: string,
  cleanModel: string,
): { brandPrefix: string; subSeries: string } {
  const m = cleanModel.toUpperCase();
  if (!m) return { brandPrefix: '', subSeries: '' };

  // 1. 贴片/采样/排阻电阻（0101*）：剥离阻值后缀，按厂家工程工艺系列聚合
  if (cat.startsWith('0101')) {
    // 厚声 UNI-ROYAL 经典命名：0402WGF4991TCE / 0603WAF1002T5E / 0805W8F1001T5E / 1206W4F...
    const uni = /^(0201|0402|0603|0805|1206|1210|2010|2512)(W[A-Z0-9]{1,2})/.exec(m);
    if (uni) {
      return { brandPrefix: uni[2], subSeries: `${uni[1]}${uni[2]}` };
    }
    // 国巨 / 富捷 / 光颉 / 松下 / 罗姆 / Susumu / Vishay / 旺诠等工程系列
    const resFam =
      /^(CRCW-?HP|CRCW|RCW|RCA|FRC|RTT|RVC|ERA|ERJ|ESR|WSL|STE|MRA|CRA|ARG|AR|RG|RC|RT|RL|AC|CR|LR|CS|WR|RN|RM|TR|SR|PR|HP)([A-Z]{0,2}\d{2,4})/.exec(
        m,
      );
    if (resFam) {
      const fam = resFam[1].replace(/-/g, '');
      const code = resFam[2];
      // 避免把 RCA032KFLF 中的 032 吞成 3 位：RCA03 / ERA3A / AR03 等按常见长度归整
      if ((fam === 'RCA' || fam === 'RTT' || fam === 'AR' || fam === 'ESR') && code.length > 2) {
        return { brandPrefix: fam, subSeries: `${fam}${code.slice(0, 2)}` };
      }
      return { brandPrefix: fam, subSeries: `${fam}${code}` };
    }
    const resAlpha = /^([A-Z]{2,5}\d{1,4})/.exec(m);
    if (resAlpha) {
      const sub = resAlpha[1];
      return { brandPrefix: sub.replace(/\d+$/, '') || sub.slice(0, 3), subSeries: sub };
    }
    const resHyphen = /^([A-Z0-9]{3,10})-[A-Z0-9]+/.exec(m);
    if (resHyphen && /[A-Z]/.test(resHyphen[1])) {
      return { brandPrefix: resHyphen[1], subSeries: resHyphen[1] };
    }
  }

  // 2. 电容（0102*）：MLCC / 车规 / 射频 / 钽 / 固态 / 薄膜按工艺家族聚合
  if (cat.startsWith('0102')) {
    // 村田 Murata：GRM155 / GCM155 / GJM155 / GRT188 / NFM21
    const murata = /^(GR[MJT]|GC[MJ]|GJ[M]|GA[23]|GNM|NFM)(\d{2,3})/.exec(m);
    if (murata) {
      return { brandPrefix: murata[1], subSeries: `${murata[1]}${murata[2]}` };
    }
    // 三星 Samsung MLCC：CL05A(X5R) / CL05B(X7R) / CL05C(C0G) / CL10B / CL21A / CL31B
    const samsung = /^(CL\d{2})([ABC]?)/.exec(m);
    if (samsung) {
      return { brandPrefix: samsung[1], subSeries: `${samsung[1]}${samsung[2]}` };
    }
    // 国巨 / 三环 / 富捷 / 风华 / TDK / 太诱 / AVX 钽 / 松下固态 / WIMA 薄膜
    const capFam =
      /^(TCC|FCC|CGA|CGJ|ECAS|POSCAP|CBB|MKP|MKT|TMK|UMK|EMK|LMK|JMK|GMK|CC|AC|VJ|KGM|TAJ|TPS|TPE|TPF|FN|FH|CT)(\d{1,4})?/.exec(
        m,
      );
    if (capFam) {
      const fam = capFam[1];
      const num = capFam[2] || '';
      const sub = num ? `${fam}${num}` : fam;
      return { brandPrefix: fam, subSeries: sub };
    }
    // TDK C1005 / C1608 / C2012 / C3216
    const tdk = /^(C(?:0603|1005|1608|2012|3216|3225|4532))/.exec(m);
    if (tdk) {
      return { brandPrefix: 'TDK-C', subSeries: tdk[1] };
    }
    const capGen = /^([A-Z]{2,5}\d{1,4})/.exec(m);
    if (capGen) {
      const sub = capGen[1];
      return { brandPrefix: sub.replace(/\d+$/, '') || sub.slice(0, 3), subSeries: sub };
    }
  }

  // 3. 电感（0103*）：高频射频 / 一体成型 / 绕线屏蔽功率 / 变压器
  if (cat.startsWith('0103')) {
    // 村田高频/功率：LQW15AN / LQW18AN / LQG15HS / LQG15HN / LQM18FN / LQH32CN / DLW21SN
    const murInd = /^(LQ[WGMPH]|DLW|DFE)(\d{2}[A-Z]{1,2})/.exec(m);
    if (murInd) {
      return { brandPrefix: `${murInd[1]}${murInd[2].slice(0, 2)}`, subSeries: `${murInd[1]}${murInd[2]}` };
    }
    // 顺络 / 长江 / 太诱 / Vishay / Coilcraft / Bourns / TDK 屏蔽与一体成型
    const indFam =
      /^(SWPA|MWSA|MWSD|IHLP|CDRH|SDCL|SCMI|CSAB|FNR|FXL|VHF|VLS|SPM|SRP|SRR|XAL|XEL|XFL|NR|SLF)(\d{3,6}[A-Z]?)/.exec(
        m,
      );
    if (indFam) {
      const fam = indFam[1];
      const size = indFam[2].replace(/[A-Z]$/, '');
      const keepS = fam === 'SWPA' || fam === 'FNR' ? (indFam[2].endsWith('S') ? 'S' : '') : '';
      return { brandPrefix: fam, subSeries: `${fam}${size.slice(0, 4)}${keepS}` };
    }
    // 带连字符系列（如 1210POC-223MRC → 1210POC，0603CS-10NX → 0603CS）
    const hyphenSeries = /^([A-Z0-9]{3,12})-[A-Z0-9]+/.exec(m);
    if (hyphenSeries && /[A-Z]/.test(hyphenSeries[1])) {
      return { brandPrefix: hyphenSeries[1], subSeries: hyphenSeries[1] };
    }
    const prefixSeries = /^([A-Z]{2,6}\d{2,4})/.exec(m);
    if (prefixSeries) {
      const sub = prefixSeries[1];
      return { brandPrefix: sub.replace(/\d+$/, '') || sub.slice(0, 4), subSeries: sub };
    }
  }

  // 4. 基础 LED（0126*）：按封装系列前缀聚合（如 19-217 / KT-0603 / XL-1608 / WS2812）
  const gen = /^([A-Z]{2,5}\d{2,4})/.exec(m) || /^([A-Z0-9]{2,8})-[A-Z0-9]+/.exec(m);
  if (gen && /[A-Z]/.test(gen[1])) {
    const sub = gen[1];
    return { brandPrefix: sub.replace(/\d+$/, '') || sub.slice(0, 3), subSeries: sub };
  }
  return { brandPrefix: '', subSeries: '' };
}

/** 提取常见 IC 子型号核（供同款去重）与宽系列前缀（供选型雷达找同系列兄弟，如 RT90 / ME62 / 74CBTLV）。 */
export function extractSeriesMetadata(
  catalogCode: string,
  productModel: string,
  attrs: LcscOfficialAttr[] = [],
): SeriesMetadata {
  const cat = String(catalogCode || '').trim();
  const cleanModel = stripPackagingSuffix(productModel);

  if (!cat || isPassiveCatalog(cat)) {
    // 无源器件保留 isPassive=true（维持数值同值/耐压只升不降/基础库优先雷达）：
    // 绝不按 E96 单颗阻容值建向量，而是剥离具体阻值/容值/感值后缀后，按厂家工艺家族
    // （如 0402WGF / GRM155 / CL10B / SWPA4018S / 1210POC）聚合入 `parts_series` 与系列向量库；
    // 单颗具体阻容感值与耐压精确筛选仍严格走 SQL 数值索引（`parts_attrs`）。
    const fam = cat ? extractPassiveSeriesFamily(cat, cleanModel) : { brandPrefix: '', subSeries: '' };
    return {
      isPassive: true,
      normalizedModel: cleanModel,
      officialSeries: '',
      brandPrefix: fam.brandPrefix,
      subSeries: fam.subSeries || cleanModel,
      seriesId: cat && fam.subSeries ? `${cat}|${fam.subSeries}` : '',
    };
  }

  // 1. 优先读取官方 paramList 自带的“系列”字段（如 74CBTLV / 74LVC / 74HC）
  const officialSeriesAttr = attrs.find(
    (a) => a.code === 'param_34561' || a.code === 'param_15167' || a.name === '系列',
  );
  const officialSeries = officialSeriesAttr ? officialSeriesAttr.value.trim().toUpperCase() : '';

  // 2. 识别常见跨厂经典系列核 + 宽前缀
  let brandPrefix = '';
  let subSeries = '';

  // 2a) 74 逻辑/开关系列：74CBTLV3257 / SN74CB3Q3253 / SN74AVC2T245 / 74HC595
  const logic74 = /(74[A-Z0-9]{1,5}?)(\d{3,4})/.exec(cleanModel);
  if (logic74) {
    brandPrefix = officialSeries || logic74[1];
    subSeries = `${logic74[1]}${logic74[2]}`;
  }

  // 2b) 32位 MCU 系列：STM32F103 / GD32F407 / APM32F103 / PY32F002 / AT32F403 / CH32V003
  if (!subSeries) {
    const mcu = /([A-Z]{2,4}32[A-Z])(\d{3})/.exec(cleanModel);
    if (mcu) {
      brandPrefix = `${mcu[1]}${mcu[2].slice(0, 1)}`; // e.g. STM32F1, GD32F4
      subSeries = `${mcu[1]}${mcu[2]}`;               // e.g. STM32F103, STM32F100（不误并！）
    }
  }

  // 2c) 78/79 经典稳压器：L78M05 / L78L05 / MC78L12 / L7805
  if (!subSeries) {
    const reg78 = /(7[89][A-Z]?\d{2})/.exec(cleanModel);
    if (reg78) {
      brandPrefix = reg78[1].slice(0, 3); // 78M / 78L / 780
      subSeries = reg78[1];               // 78M05 / 78L05 / 7805
    }
  }

  // 2d) 1117 经典跨厂 LDO：AMS1117 / LD1117S33 / CJA1117B / TLV1117LV33 / LM1117
  if (!subSeries && /1117/.test(cleanModel)) {
    brandPrefix = '1117';
    subSeries = '1117';
  }

  // 2e) EEPROM 24Cxx / 25Qxx：AT24C02 / M24C64 / BL24C256 / W25Q128
  if (!subSeries) {
    const mem = /(24C\d{2,3}|25[QL]\d{2,3})/.exec(cleanModel);
    if (mem) {
      brandPrefix = mem[1].slice(0, 3); // 24C / 25Q
      subSeries = mem[1];               // 24C02 / 24C256 / 25Q128
    }
  }

  // 2f) 通用“厂商字母前缀 + 3~5 位系列数字”（如 RT9013 / RT9078 / RT9058 / ME6211 / XC6206 / LP5907 / SGM2019 / TLV75733 / CH340 / AP2112）
  if (!subSeries) {
    const std = /^([A-Z]{1,4})(\d{3,5})/.exec(cleanModel);
    if (std) {
      const letters = std[1];
      const digits = std[2];
      // 宽前缀取 字母 + 前 2 位数字（RT9013/RT9078/RT9058 → RT90；ME6211/ME6215 → ME62；XC6206/XC6220 → XC62）
      // 对 5 位带电压后两位（如 TLV75733 / TLV70233），subSeries 取前 3 位数字避免把 1.8V/3.3V 拆散
      brandPrefix = officialSeries || `${letters}${digits.slice(0, digits.length >= 4 ? 2 : 1)}`;
      subSeries = digits.length === 5 && /(33|18|28|50|25|12|15)$/.test(digits)
        ? `${letters}${digits.slice(0, 3)}`
        : `${letters}${digits}`;
    }
  }

  // 2g) 数字开头的经典分立件：1N4148 / 1N5819 / 2N7002 / BAV99 / BAS16 / BZX84
  if (!subSeries) {
    const disc = /^([0-9][A-Z]\d{3,4}|[A-Z]{2,5}\d{2,4})/.exec(cleanModel);
    if (disc) {
      subSeries = disc[1];
      brandPrefix = officialSeries || disc[1].replace(/\d+$/, '') || disc[1].slice(0, 3);
    }
  }

  if (!subSeries) {
    subSeries = cleanModel.replace(/[^A-Z0-9]/g, '').slice(0, 20) || cleanModel;
  }
  if (!brandPrefix) {
    brandPrefix = officialSeries || subSeries.slice(0, Math.min(4, subSeries.length));
  }

  return {
    isPassive: false,
    normalizedModel: cleanModel,
    officialSeries,
    brandPrefix,
    subSeries,
    seriesId: `${cat}|${subSeries}`,
  };
}
