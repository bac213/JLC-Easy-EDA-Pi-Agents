// Extracted from jlcOrderDfmCore.ts
import type { Scene } from '../scene.js';

// 1. Official Types & Shared Constants (from easyeda/eext-jlc-order-dfm-checker)
// ============================================================================

export type CheckResultType = 'success' | 'warning' | 'error';

export type DfmSeverity = 'blocker' | 'warn' | 'info';

export interface ViolationCoord {
  /** X coordinate in mm (Scene-based evaluation) or mil (raw EDA canvas script). */
  x: number;
  /** Y coordinate in mm (Scene-based evaluation) or mil (raw EDA canvas script). */
  y: number;
  /** Primitive ID or composite element identifier. */
  id: string;
  /** Human-readable violation reason. */
  reason: string;
  /** Element type (pad / via / line / string / component / spacing / etc.). */
  type: string;
  /** Optional EDA primitive type enum for canvas locate. */
  locateType?: string;
  /** Optional resolved component reference designator. */
  ref?: string;
  /** Optional resolved electrical net name. */
  net?: string;
  /** Optional fine-grained severity override (e.g., blocker vs warn vs info). */
  severity?: DfmSeverity;
  /** Optional specific sub-rule code for fine-grained repair ticket grouping. */
  ruleCode?: string;
}

export interface CheckResult {
  number: number;
  item: string;
  code?: string;
  description?: string;
  actualValue: string;
  standardValue: string;
  result: CheckResultType;
  violations?: ViolationCoord[];
}

export interface PcbDfmResult {
  timestamp: number;
  results: CheckResult[];
  passed: boolean;
  errorCount: number;
  warningCount: number;
}

export interface SmtDfmResult {
  timestamp: number;
  standard: SmtStandard;
  results: CheckResult[];
  passed: boolean;
  errorCount: number;
  warningCount: number;
}

export interface SizeByLayers {
  minLayers: number;
  max: { width: number; length: number };
}

export interface TraceSpecByCopper {
  copperOz: number;
  minWidth: number;
  minSpacing: number;
  multiLayerMinWidth?: number;
  multiLayerMinSpacing?: number;
}

export interface ViaSpec {
  throughHole?: { min: number; max: number };
  blindHole?: { min: number; max: number };
  buriedHole?: { min: number; max: number };
  minPadOuter?: number;
}

export interface ViaSpecByLayers {
  minLayers: number;
  spec: ViaSpec;
}

export interface MaterialStandard {
  name: string;
  layerCount: { min: number; max: number };
  minSize: { width: number; length: number };
  maxSize: { width: number; length: number };
  maxSizeByLayers?: SizeByLayers[];
  thicknessRange: { min: number; max: number };
  thicknessValues?: number[];
  thicknessDescription?: string;
  outerCopperThickness: number[];
  outerCopperThicknessByLayers?: Array<{ minLayers: number; values: number[] }>;
  innerCopperThickness?: number[];
  viaTypes: ('through' | 'blind')[];
  viaSpec?: ViaSpec;
  viaSpecsByLayers?: ViaSpecByLayers[];
  drillNote?: string;
  slotWithCopperByLayers?: Array<{ minLayers: number; width: number; length: number }>;
  slotWithCopperMinSize?: { width: number; length: number };
  slotWithoutCopperMinWidth: number;
  traceSpecsByCopper?: TraceSpecByCopper[];
  minTraceWidth?: number;
  minTraceSpacing?: number;
  minPadToLineSpacing: number;
  minBgaPadToLineSpacing: number;
}

export type SmtStandard = 'economy' | 'standard';

export interface SmtStandardConfig {
  name: string;
  solderingSides: ('top' | 'bottom' | 'both')[];
  layerCounts: number[];
  thicknessRange: { min: number; max: number };
  sizeRange: { minWidth: number; maxWidth: number; minLength: number; maxLength: number };
  minPackage: string;
  icPinPitchMin: number;
  bgaPitchMin: number;
}

export type JlcMaterialKey = 'FR4' | 'HDI板' | '高频板' | '铝基板' | '铜基板';
export type JlcMaterialAlias = 'FR4' | 'HDI' | 'HIGH_FREQ' | 'ALUMINUM' | 'COPPER' | JlcMaterialKey;

export const JLC_MATERIAL_ALIASES: Record<string, JlcMaterialKey> = {
  FR4: 'FR4',
  'FR-4': 'FR4',
  HDI: 'HDI板',
  'HDI板': 'HDI板',
  HIGH_FREQ: '高频板',
  HIGHFREQ: '高频板',
  RF: '高频板',
  ROGERS: '高频板',
  PTFE: '高频板',
  '高频板': '高频板',
  ALUMINUM: '铝基板',
  ALUMINIUM: '铝基板',
  AL: '铝基板',
  '铝基板': '铝基板',
  COPPER: '铜基板',
  CU: '铜基板',
  '铜基板': '铜基板',
};

/**
 * Normalize English/Chinese material aliases to canonical JLCPCB keys while keeping
 * unknown custom strings intact so Check #1 (`板材类型`) can report unsupported substrates.
 */
export function normalizeJlcMaterialName(material?: string): string {
  const raw = (material ?? 'FR4').trim();
  if (!raw) return 'FR4';
  if (raw in JLC_MATERIAL_STANDARDS) return raw;
  const upper = raw.toUpperCase().replace(/\s+/g, '_');
  if (upper in JLC_MATERIAL_ALIASES) return JLC_MATERIAL_ALIASES[upper];
  return raw;
}

export const SHARED_DFM_STANDARDS = {
  minStringHeight: 0.8,
  minStringWidth: 0.15,
  minStringToCopperSpacing: 0.15,
  minPluginPadRingWithCopper: 0.15,
  minPluginPadRingWithoutCopper: 0.2,
  minBgaPadDiameter: 0.25,
};

export const JLC_MATERIAL_STANDARDS: Record<string, MaterialStandard> = {
  FR4: {
    name: 'FR4',
    layerCount: { min: 1, max: 64 },
    minSize: { width: 3, length: 3 },
    maxSize: { width: 656, length: 586 },
    maxSizeByLayers: [
      { minLayers: 6, max: { width: 656, length: 586 } },
      { minLayers: 4, max: { width: 663, length: 593 } },
      { minLayers: 2, max: { width: 670, length: 600 } },
      { minLayers: 1, max: { width: 606, length: 510 } },
    ],
    thicknessRange: { min: 0.4, max: 4.8 },
    outerCopperThickness: [1, 2, 2.5, 3.5, 4.5, 5, 6],
    outerCopperThicknessByLayers: [{ minLayers: 3, values: [1, 2] }],
    innerCopperThickness: [0.5, 1, 2],
    viaTypes: ['through'],
    viaSpecsByLayers: [
      { minLayers: 3, spec: { throughHole: { min: 0.15, max: 6.3 }, minPadOuter: 0.25 } },
      { minLayers: 2, spec: { throughHole: { min: 0.15, max: 6.3 }, minPadOuter: 0.25 } },
      { minLayers: 1, spec: { throughHole: { min: 0.3, max: 6.3 }, minPadOuter: 0.5 } },
    ],
    slotWithCopperByLayers: [
      { minLayers: 3, width: 0.35, length: 0.7 },
      { minLayers: 2, width: 0.5, length: 1.0 },
    ],
    slotWithoutCopperMinWidth: 1.0,
    traceSpecsByCopper: [
      { copperOz: 1, minWidth: 0.1, minSpacing: 0.1, multiLayerMinWidth: 0.09, multiLayerMinSpacing: 0.09 },
      { copperOz: 2, minWidth: 0.16, minSpacing: 0.16, multiLayerMinWidth: 0.15, multiLayerMinSpacing: 0.15 },
      { copperOz: 2.5, minWidth: 0.2, minSpacing: 0.2 },
      { copperOz: 3.5, minWidth: 0.25, minSpacing: 0.25 },
      { copperOz: 4.5, minWidth: 0.3, minSpacing: 0.3 },
      { copperOz: 5, minWidth: 0.35, minSpacing: 0.35 },
      { copperOz: 6, minWidth: 0.45, minSpacing: 0.45 },
    ],
    minPadToLineSpacing: 0.1,
    minBgaPadToLineSpacing: 0.09,
  },
  HDI板: {
    name: 'HDI板',
    layerCount: { min: 4, max: 32 },
    minSize: { width: 5, length: 5 },
    maxSize: { width: 576, length: 469 },
    thicknessRange: { min: 0.5, max: 2.4 },
    outerCopperThickness: [1],
    innerCopperThickness: [1],
    viaTypes: ['through', 'blind'],
    viaSpec: {
      throughHole: { min: 0.15, max: 6.3 },
      blindHole: { min: 0.075, max: 0.15 },
      buriedHole: { min: 0.15, max: 0.55 },
      minPadOuter: 0.25,
    },
    slotWithoutCopperMinWidth: 1.0,
    minTraceWidth: 0.075,
    minTraceSpacing: 0.075,
    minPadToLineSpacing: 0.15,
    minBgaPadToLineSpacing: 0.15,
  },
  高频板: {
    name: '高频板',
    layerCount: { min: 2, max: 2 },
    minSize: { width: 3, length: 3 },
    maxSize: { width: 590, length: 438 },
    thicknessValues: [0.51, 0.76, 1.52],
    thicknessRange: { min: 0.51, max: 1.52 },
    thicknessDescription: '罗杰斯板：0.51mm、0.76mm、1.52mm　　铁氟龙板：0.76mm、1.52mm',
    outerCopperThickness: [1],
    viaTypes: ['through'],
    viaSpec: { throughHole: { min: 0.15, max: 6.3 }, minPadOuter: 0.25 },
    drillNote: 'PTFE(铁氟龙)支持最小0.3mm钻孔',
    slotWithoutCopperMinWidth: 1.0,
    minTraceWidth: 0.1,
    minTraceSpacing: 0.1,
    minPadToLineSpacing: 0.15,
    minBgaPadToLineSpacing: 0.15,
  },
  铝基板: {
    name: '铝基板',
    layerCount: { min: 1, max: 1 },
    minSize: { width: 5, length: 5 },
    maxSize: { width: 602, length: 506 },
    thicknessValues: [0.8, 1.0, 1.2, 1.6],
    thicknessRange: { min: 0.8, max: 1.6 },
    outerCopperThickness: [1],
    viaTypes: ['through'],
    viaSpec: { throughHole: { min: 0.65, max: 6.3 }, minPadOuter: 1.05 },
    slotWithoutCopperMinWidth: 1.0,
    minTraceWidth: 0.1,
    minTraceSpacing: 0.1,
    minPadToLineSpacing: 0.15,
    minBgaPadToLineSpacing: 0.15,
  },
  铜基板: {
    name: '铜基板',
    layerCount: { min: 1, max: 2 },
    minSize: { width: 5, length: 5 },
    maxSize: { width: 480, length: 286 },
    thicknessValues: [1.0, 1.2, 1.6],
    thicknessRange: { min: 1.0, max: 1.6 },
    outerCopperThickness: [1],
    viaTypes: ['through'],
    viaSpec: { throughHole: { min: 0.3, max: 6.3 }, minPadOuter: 0.7 },
    viaSpecsByLayers: [
      { minLayers: 2, spec: { throughHole: { min: 0.3, max: 6.3 }, minPadOuter: 0.7 } },
      { minLayers: 1, spec: { throughHole: { min: 1.0, max: 6.3 }, minPadOuter: 0.7 } },
    ],
    slotWithoutCopperMinWidth: 1.0,
    minTraceWidth: 0.1,
    minTraceSpacing: 0.1,
    minPadToLineSpacing: 0.15,
    minBgaPadToLineSpacing: 0.15,
  },
};

export const JLC_SUPPORTED_MATERIALS = Object.keys(JLC_MATERIAL_STANDARDS);

export const SMT_STANDARDS: Record<SmtStandard, SmtStandardConfig> = {
  economy: {
    name: '经济型',
    solderingSides: ['top', 'bottom'],
    layerCounts: [2, 4, 6],
    thicknessRange: { min: 0.8, max: 1.6 },
    sizeRange: { minWidth: 10, maxWidth: 470, minLength: 10, maxLength: 570 },
    minPackage: '0402',
    icPinPitchMin: 0.4,
    bgaPitchMin: 0.5,
  },
  standard: {
    name: '标准型',
    solderingSides: ['both'],
    layerCounts: [],
    thicknessRange: { min: 0.4, max: 6.0 },
    sizeRange: { minWidth: 70, maxWidth: 460, minLength: 70, maxLength: 510 },
    minPackage: '0201',
    icPinPitchMin: 0.35,
    bgaPitchMin: 0.3,
  },
};

export const COMMON_PACKAGES = [
  '01005',
  '0201',
  '0402',
  '0603',
  '0805',
  '1206',
  'SOT23',
  'SOT323',
  'SOT89',
  'DFN',
  'QFN',
  'SOP',
  'SSOP',
  'TSSOP',
  'QFP',
  'BGA',
  'LQFP',
];

export const EIA_PACKAGE_SIZES = ['01005', '0201', '0402', '0603', '0805', '1206'];

export const ITEM_DESCRIPTIONS: Record<string, string> = {
  板材类型: '板子使用的基材类型(如 FR-4、铝基板、高频板)',
  层数: '板子铜层的层数(单层、双层、四层等)',
  纵横尺寸: '板子纵向的最大距离和横向的最大距离',
  板厚: '板子成品的总厚度',
  外层铜厚: '板子最外层铜皮的厚度',
  内层铜厚: '多层板内部铜层的厚度',
  过孔类型: '过孔的导通方式(通孔、盲孔、埋孔)',
  钻孔直径: '过孔和焊盘上钻孔的直径',
  '过孔/焊盘外径': '过孔和焊盘外围铜圈的直径',
  有铜槽孔: '内壁有铜镀层的长条形槽孔',
  无铜槽孔: '内壁无铜镀层的长条形开槽',
  最小线宽: '板上走线的最细宽度',
  最小线距: '相邻走线之间的最短间距',
  '焊盘/过孔到线间距': '焊盘、过孔与相邻走线之间的间距',
  有铜插件焊盘焊环: '直插元件焊盘外围的铜环宽度(该层有铜连接)',
  无铜插件焊盘焊环: '直插元件焊盘外围的铜环宽度(该层无铜/隔离)',
  BGA焊盘: 'BGA 芯片底部锡球焊盘的直径与到线间距',
  丝印字符: '板上的丝印文字尺寸与丝印压焊盘核查',
  焊接面: '贴片元件焊接的面(顶层、底层或双面)',
  最小封装: '板上元件的最小贴片阻容封装尺寸(如 0402、0201)',
  最小IC引脚间距: 'IC 芯片相邻引脚之间的中心间距',
  BGA球径间距: 'BGA 芯片相邻锡球之间的中心间距',
  同网络焊盘间距: '同一网络(电气连通)的共面焊盘边到边距离',
  盘中孔与过孔焊盘间距: 'JLC-DFM 校准：盘中孔(2L/4L 阻断，6L+ 免费树脂塞孔自动降级 info)与异网过孔到焊盘间距',
  锐角拐线与裸线头: 'JLC-DFM 校准：锐角酸陷阱(<45° 阻断 / <85° 警告)与悬空走线裸线头',
  铜皮距板边与槽孔: 'JLC-DFM 校准：走线/过孔/焊盘距板框及内槽安全边距(兼容板边连接器外壳探出，焊盘仍须≥0.20mm)',
  装配碰撞与IPC2152载流: 'JLC-DFM 校准：同面器件体碰撞(<0.15mm)、装配留空/单面贴片约束与 IPC-2152 电源线颈缩宽度',
};

export function resolveMaxSize(s: MaterialStandard, layerCount: number): { width: number; length: number } {
  if (s.maxSizeByLayers && s.maxSizeByLayers.length > 0) {
    const applicable = s.maxSizeByLayers.filter((e) => layerCount >= e.minLayers);
    if (applicable.length > 0) {
      return applicable.slice().sort((a, b) => b.minLayers - a.minLayers)[0].max;
    }
    return s.maxSizeByLayers.slice().sort((a, b) => a.minLayers - b.minLayers)[0].max;
  }
  return s.maxSize;
}

export function resolveViaSpec(s: MaterialStandard, layerCount: number): ViaSpec | undefined {
  if (s.viaSpecsByLayers && s.viaSpecsByLayers.length > 0) {
    const applicable = s.viaSpecsByLayers.filter((e) => layerCount >= e.minLayers);
    if (applicable.length > 0) {
      return applicable.slice().sort((a, b) => b.minLayers - a.minLayers)[0].spec;
    }
    return s.viaSpecsByLayers.slice().sort((a, b) => a.minLayers - b.minLayers)[0].spec;
  }
  return s.viaSpec;
}

export function resolveSlotWithCopper(
  s: MaterialStandard,
  layerCount: number,
): { width: number; length: number } | undefined {
  if (s.slotWithCopperByLayers && s.slotWithCopperByLayers.length > 0) {
    const applicable = s.slotWithCopperByLayers.filter((e) => layerCount >= e.minLayers);
    if (applicable.length > 0) {
      const hit = applicable.slice().sort((a, b) => b.minLayers - a.minLayers)[0];
      return { width: hit.width, length: hit.length };
    }
    const fallback = s.slotWithCopperByLayers.slice().sort((a, b) => a.minLayers - b.minLayers)[0];
    return { width: fallback.width, length: fallback.length };
  }
  return s.slotWithCopperMinSize;
}

export function resolveMinTrace(
  s: MaterialStandard,
  copperOz: number,
  layerCount = 0,
): { width: number; spacing: number } {
  if (s.traceSpecsByCopper && s.traceSpecsByCopper.length > 0) {
    const upward = s.traceSpecsByCopper
      .filter((e) => e.copperOz >= copperOz)
      .slice()
      .sort((a, b) => a.copperOz - b.copperOz);
    const tier =
      upward.length > 0
        ? upward[0]
        : s.traceSpecsByCopper.slice().sort((a, b) => b.copperOz - a.copperOz)[0];
    const isMulti = layerCount >= 3;
    const width = isMulti && tier.multiLayerMinWidth != null ? tier.multiLayerMinWidth : tier.minWidth;
    const spacing = isMulti && tier.multiLayerMinSpacing != null ? tier.multiLayerMinSpacing : tier.minSpacing;
    return { width, spacing };
  }
  return { width: s.minTraceWidth ?? 0, spacing: s.minTraceSpacing ?? 0 };
}

export function resolveOuterCopper(s: MaterialStandard, layerCount: number): number[] {
  if (s.outerCopperThicknessByLayers && s.outerCopperThicknessByLayers.length > 0) {
    const applicable = s.outerCopperThicknessByLayers.filter((e) => layerCount >= e.minLayers);
    if (applicable.length > 0) {
      return applicable.slice().sort((a, b) => b.minLayers - a.minLayers)[0].values;
    }
  }
  return s.outerCopperThickness;
}

export function isPackageSmaller(pkg1: string, pkg2: string): boolean {
  const idx1 = COMMON_PACKAGES.indexOf(pkg1);
  const idx2 = COMMON_PACKAGES.indexOf(pkg2);
  return idx1 >= 0 && idx2 >= 0 && idx1 < idx2;
}

export function normalizeEiaPackage(fpName: string): string | null {
  if (!fpName) return null;
  const s = fpName.toUpperCase().replace(/[^0-9A-Z]/g, '');
  for (const pkg of [...EIA_PACKAGE_SIZES].sort((a, b) => b.length - a.length)) {
    if (s.includes(pkg)) return pkg;
  }
  return null;
}

// ============================================================================

export function attachDescription(r: CheckResult): CheckResult {
  if (!r.description) r.description = ITEM_DESCRIPTIONS[r.item] ?? '';
  return r;
}

