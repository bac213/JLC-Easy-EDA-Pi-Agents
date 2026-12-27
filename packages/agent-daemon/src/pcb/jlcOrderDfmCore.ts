/**
 * JLC Order DFM Headless Core & Local JLC-DFM Rule Calibration Engine
 *
 * Adapted from the official EasyEDA Pro extension `easyeda/eext-jlc-order-dfm-checker`
 * (https://github.com/easyeda/eext-jlc-order-dfm-checker):
 *
 *   Copyright 2024 JLCEDA <support[#]lceda.cn>
 *   Licensed under the Apache License, Version 2.0 (the "License");
 *   you may not use this file except in compliance with the License.
 *   You may obtain a copy of the License at
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 * Modifications for `@eda-pi/agent-daemon`:
 * - Ported JLCPCB material standards (`FR4`, `HDI板`, `高频板`, `铝基板`, `铜基板` + English aliases),
 *   SMT standards (`economy` / `standard`), shared DFM thresholds, capsule/stadium pad-spacing
 *   geometry, and all 18 PCB DFM + 7 SMT DFM checks into a 100% deterministic, zero-GUI-dialog
 *   evaluator operating directly on captured `Scene` snapshots.
 * - Added 4 supplemental checks calibrated dynamically from a locally installed JLC-DFM
 *   `rule/dfm_rule_config.json` (falling back to an embedded snapshot when JLC-DFM is absent):
 *   `jlc_via_in_pad`, `jlc_acute_angle_and_stub`, `jlc_copper_to_edge`, and
 *   `jlc_assembly_and_ipc2152`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { assemblyZone } from './assembly.js';
import { pointInOrOnPolygonNm } from './boardGeometry.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import type { Body, Pin, Scene, ScenePour, SceneTrack, SceneVia } from './scene.js';

// ============================================================================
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
// 2. Pure Geometry Helpers (adapted from src/dfm/geometry.ts & pad-spacing.ts)
// ============================================================================

export interface Point {
  x: number;
  y: number;
}

export interface LineSegment {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

const NM_PER_MM = 1_000_000;
const MIL_TO_MM = 0.0254;
const nmToMm = (v: number): number => v / NM_PER_MM;
const round3 = (v: number): number => Math.round(v * 1000) / 1000;

export function distance(p1: Point, p2: Point): number {
  return Math.hypot(p2.x - p1.x, p2.y - p1.y);
}

export function pointToLineSegmentDistance(point: Point, line: LineSegment): number {
  const dx = line.x2 - line.x1;
  const dy = line.y2 - line.y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-18) return Math.hypot(point.x - line.x1, point.y - line.y1);
  const t = Math.max(0, Math.min(1, ((point.x - line.x1) * dx + (point.y - line.y1) * dy) / len2));
  return Math.hypot(point.x - (line.x1 + t * dx), point.y - (line.y1 + t * dy));
}

/**
 * Exact 2D segment-to-segment minimum Euclidean distance (capsule / stadium geometry).
 */
export function segmentDistance(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  p3x: number,
  p3y: number,
  p4x: number,
  p4y: number,
): number {
  const d1x = p2x - p1x;
  const d1y = p2y - p1y;
  const d2x = p4x - p3x;
  const d2y = p4y - p3y;
  const rx = p1x - p3x;
  const ry = p1y - p3y;
  const a = d1x * d1x + d1y * d1y;
  const e = d2x * d2x + d2y * d2y;
  const f = d2x * rx + d2y * ry;
  const EPS = 1e-12;
  let s: number;
  let t: number;
  if (a <= EPS && e <= EPS) return Math.hypot(rx, ry);
  if (a <= EPS) {
    s = 0;
    t = Math.min(1, Math.max(0, f / e));
  } else {
    const c = d1x * rx + d1y * ry;
    if (e <= EPS) {
      t = 0;
      s = Math.min(1, Math.max(0, -c / a));
    } else {
      const b = d1x * d2x + d1y * d2y;
      const denom = a * e - b * b;
      s = denom !== 0 ? Math.min(1, Math.max(0, (b * f - c * e) / denom)) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = Math.min(1, Math.max(0, -c / a));
      } else if (t > 1) {
        t = 1;
        s = Math.min(1, Math.max(0, (b - c) / a));
      }
    }
  }
  const cx1 = p1x + s * d1x;
  const cy1 = p1y + s * d1y;
  const cx2 = p3x + t * d2x;
  const cy2 = p3y + t * d2y;
  return Math.hypot(cx1 - cx2, cy1 - cy2);
}

export function lineToLineSegmentDistance(line1: LineSegment, line2: LineSegment): number {
  return segmentDistance(line1.x1, line1.y1, line1.x2, line1.y2, line2.x1, line2.y1, line2.x2, line2.y2);
}

export function isPointOnLineSegment(point: Point, line: LineSegment, tolerance = 1e-6): boolean {
  const minX = Math.min(line.x1, line.x2);
  const maxX = Math.max(line.x1, line.x2);
  const minY = Math.min(line.y1, line.y2);
  const maxY = Math.max(line.y1, line.y2);
  if (
    point.x < minX - tolerance ||
    point.x > maxX + tolerance ||
    point.y < minY - tolerance ||
    point.y > maxY + tolerance
  ) {
    return false;
  }
  const cross = (point.x - line.x1) * (line.y2 - line.y1) - (point.y - line.y1) * (line.x2 - line.x1);
  return Math.abs(cross) < tolerance;
}

export function calculatePadRingWidth(padDiameter: number, holeDiameter: number): number {
  if (!holeDiameter || holeDiameter <= 0) return 0;
  return (padDiameter - holeDiameter) / 2;
}

export function getBoundingCircleDiameter(width: number, height: number): number {
  return Math.hypot(width, height);
}

export function areLinesParallel(line1: LineSegment, line2: LineSegment, tolerance = 1e-6): boolean {
  const dx1 = line1.x2 - line1.x1;
  const dy1 = line1.y2 - line1.y1;
  const dx2 = line2.x2 - line2.x1;
  const dy2 = line2.y2 - line2.y1;
  return Math.abs(dx1 * dy2 - dy1 * dx2) < tolerance;
}

export function parallelLineDistance(line1: LineSegment, line2: LineSegment): number {
  return pointToLineSegmentDistance({ x: line1.x1, y: line1.y1 }, line2);
}

function pointToBoxDistanceMm(px: number, py: number, minX: number, minY: number, maxX: number, maxY: number): number {
  const dx = px < minX ? minX - px : px > maxX ? px - maxX : 0;
  const dy = py < minY ? minY - py : py > maxY ? py - maxY : 0;
  return Math.hypot(dx, dy);
}

function segmentToBoxDistanceMm(seg: LineSegment, minX: number, minY: number, maxX: number, maxY: number): number {
  if (
    (seg.x1 >= minX && seg.x1 <= maxX && seg.y1 >= minY && seg.y1 <= maxY) ||
    (seg.x2 >= minX && seg.x2 <= maxX && seg.y2 >= minY && seg.y2 <= maxY)
  ) {
    return 0;
  }
  const d1 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, minX, minY, maxX, minY);
  const d2 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, maxX, minY, maxX, maxY);
  const d3 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, maxX, maxY, minX, maxY);
  const d4 = segmentDistance(seg.x1, seg.y1, seg.x2, seg.y2, minX, maxY, minX, minY);
  return Math.min(d1, d2, d3, d4);
}

function boxToBoxGapMm(a: BoundsNm, b: BoundsNm): number {
  const dx = Math.max(0, b.minXNm - a.maxXNm, a.minXNm - b.maxXNm);
  const dy = Math.max(0, b.minYNm - a.maxYNm, a.minYNm - b.maxYNm);
  if (dx > 0 || dy > 0) return nmToMm(Math.hypot(dx, dy));
  // Overlapping: negative penetration depth (smallest separation needed)
  const ox = Math.min(a.maxXNm, b.maxXNm) - Math.max(a.minXNm, b.minXNm);
  const oy = Math.min(a.maxYNm, b.maxYNm) - Math.max(a.minYNm, b.minYNm);
  return -nmToMm(Math.min(ox, oy));
}

function buildLoopEdgesMm(poly: ReadonlyArray<PointNm>): LineSegment[] {
  const edges: LineSegment[] = [];
  if (poly.length < 2) return edges;
  for (let i = 0; i < poly.length; i++) {
    const p1 = poly[i];
    const p2 = poly[(i + 1) % poly.length];
    edges.push({
      x1: nmToMm(p1.xNm),
      y1: nmToMm(p1.yNm),
      x2: nmToMm(p2.xNm),
      y2: nmToMm(p2.yNm),
    });
  }
  return edges;
}

function rectToPolygonNm(b: BoundsNm): PointNm[] {
  return [
    { xNm: b.minXNm, yNm: b.minYNm },
    { xNm: b.maxXNm, yNm: b.minYNm },
    { xNm: b.maxXNm, yNm: b.maxYNm },
    { xNm: b.minXNm, yNm: b.maxYNm },
  ];
}

function minPointToEdgesDistanceMm(pt: Point, edges: readonly LineSegment[]): number {
  let best = Infinity;
  for (const e of edges) {
    const d = pointToLineSegmentDistance(pt, e);
    if (d < best) best = d;
  }
  return best;
}

function minSegmentToEdgesDistanceMm(seg: LineSegment, edges: readonly LineSegment[]): number {
  let best = Infinity;
  for (const e of edges) {
    const d = lineToLineSegmentDistance(seg, e);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

function minBoxToEdgesDistanceMm(b: BoundsNm, edges: readonly LineSegment[]): number {
  const minX = nmToMm(b.minXNm);
  const minY = nmToMm(b.minYNm);
  const maxX = nmToMm(b.maxXNm);
  const maxY = nmToMm(b.maxYNm);
  let best = Infinity;
  for (const e of edges) {
    const d = segmentToBoxDistanceMm(e, minX, minY, maxX, maxY);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

// ============================================================================
// 3. Local JLC-DFM Rule Calibration Loader (3-band danger / warn / ok)
// ============================================================================

export interface JlcDfmRuleBandMm {
  dangerMm: number;
  warnMm: number;
  okMm: number;
}

export interface JlcDfmRuleCalibration {
  source: 'installed_jlc_dfm' | 'embedded_snapshot';
  configPath?: string;
  line2edge: JlcDfmRuleBandMm;
  pad2edge: JlcDfmRuleBandMm;
  via2pad: JlcDfmRuleBandMm;
  line2line: JlcDfmRuleBandMm;
  lines: JlcDfmRuleBandMm;
  pth_ar: JlcDfmRuleBandMm;
  pth_2_pth: JlcDfmRuleBandMm;
  slot_width: JlcDfmRuleBandMm;
  comp2comp: JlcDfmRuleBandMm;
  comp2edge: JlcDfmRuleBandMm;
  comp2hole: JlcDfmRuleBandMm;
  ss2pad: JlcDfmRuleBandMm;
  c2c_size_ratio: { danger: number; warn: number; ok: number };
}

/**
 * Snapshot calibrated from SZJLC `jlc-dfm/rule/dfm_rule_config.json` (mil -> mm, 1 mil = 0.0254 mm).
 */
export const EMBEDDED_JLC_DFM_RULE_CALIBRATION: JlcDfmRuleCalibration = {
  source: 'embedded_snapshot',
  line2edge: { dangerMm: 6 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  pad2edge: { dangerMm: 5 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 16 * MIL_TO_MM },
  via2pad: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  line2line: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  lines: { dangerMm: 4 * MIL_TO_MM, warnMm: 5 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  pth_ar: { dangerMm: 4 * MIL_TO_MM, warnMm: 6 * MIL_TO_MM, okMm: 8 * MIL_TO_MM },
  pth_2_pth: { dangerMm: 7 * MIL_TO_MM, warnMm: 8 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  slot_width: { dangerMm: 24 * MIL_TO_MM, warnMm: 32 * MIL_TO_MM, okMm: 40 * MIL_TO_MM },
  comp2comp: { dangerMm: 8 * MIL_TO_MM, warnMm: 12 * MIL_TO_MM, okMm: 16 * MIL_TO_MM },
  comp2edge: { dangerMm: 20 * MIL_TO_MM, warnMm: 32 * MIL_TO_MM, okMm: 40 * MIL_TO_MM },
  comp2hole: { dangerMm: 8 * MIL_TO_MM, warnMm: 10 * MIL_TO_MM, okMm: 12 * MIL_TO_MM },
  ss2pad: { dangerMm: 5 * MIL_TO_MM, warnMm: 7 * MIL_TO_MM, okMm: 10 * MIL_TO_MM },
  c2c_size_ratio: { danger: 0.06, warn: 0.1, ok: 0.15 },
};

function parseRuleBandMilToMm(raw: unknown, fallback: JlcDfmRuleBandMm): JlcDfmRuleBandMm {
  if (!Array.isArray(raw) || raw.length < 3) return fallback;
  const [a, b, c] = raw.map(Number);
  if (![a, b, c].every((v) => Number.isFinite(v) && v >= 0)) return fallback;
  return { dangerMm: a * MIL_TO_MM, warnMm: b * MIL_TO_MM, okMm: c * MIL_TO_MM };
}

function parseRuleBandRatio(
  raw: unknown,
  fallback: { danger: number; warn: number; ok: number },
): { danger: number; warn: number; ok: number } {
  if (!Array.isArray(raw) || raw.length < 3) return fallback;
  const [a, b, c] = raw.map(Number);
  if (![a, b, c].every((v) => Number.isFinite(v) && v >= 0)) return fallback;
  return { danger: a, warn: b, ok: c };
}

function candidateJlcDfmRulePaths(opts?: {
  jlcDfmRulePath?: string;
  jlcDfmDir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const customEnvProvided = opts?.env !== undefined;
  const env = opts?.env ?? process.env;
  const out: string[] = [];
  if (opts?.jlcDfmRulePath?.trim()) {
    out.push(opts.jlcDfmRulePath.trim());
    // When caller explicitly pins a specific rule path alongside an isolated env, do not silently fall through to host defaults
    if (customEnvProvided) return out;
  }
  if (opts?.jlcDfmDir?.trim()) {
    out.push(path.join(opts.jlcDfmDir.trim(), 'rule', 'dfm_rule_config.json'));
  }
  const envPath = env.JLC_DFM_PATH?.trim();
  if (envPath) {
    if (envPath.toLowerCase().endsWith('.json')) {
      out.push(envPath);
    } else if (envPath.toLowerCase().endsWith('.exe')) {
      out.push(path.join(path.dirname(envPath), 'rule', 'dfm_rule_config.json'));
    } else {
      out.push(path.join(envPath, 'rule', 'dfm_rule_config.json'));
    }
  }
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) {
    out.push(path.join(localAppData, 'Programs', 'SZJLC', 'jlc-dfm', 'rule', 'dfm_rule_config.json'));
  }
  if (!customEnvProvided) {
    const home = os.homedir();
    if (home) {
      out.push(path.join(home, 'AppData', 'Local', 'Programs', 'SZJLC', 'jlc-dfm', 'rule', 'dfm_rule_config.json'));
    }
    out.push(
      'C:\\Program Files\\SZJLC\\jlc-dfm\\rule\\dfm_rule_config.json',
      'C:\\Program Files (x86)\\SZJLC\\jlc-dfm\\rule\\dfm_rule_config.json',
    );
  }
  return [...new Set(out)];
}

export function loadJlcDfmRuleCalibration(opts?: {
  jlcDfmRulePath?: string;
  jlcDfmDir?: string;
  env?: NodeJS.ProcessEnv;
}): JlcDfmRuleCalibration {
  for (const p of candidateJlcDfmRulePaths(opts)) {
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<
        string,
        { ranges?: Record<string, { range?: unknown }> }
      >;
      const sig = parsed.jlc_analysis_signal_outer?.ranges ?? {};
      const drill = parsed.jlc_analysis_drill?.ranges ?? {};
      const smt = parsed.jlc_analysis_smt?.ranges ?? {};
      const ss = parsed.jlc_analysis_ss?.ranges ?? {};
      const base = EMBEDDED_JLC_DFM_RULE_CALIBRATION;
      return {
        source: 'installed_jlc_dfm',
        configPath: p,
        line2edge: parseRuleBandMilToMm(sig.line2edge?.range, base.line2edge),
        pad2edge: parseRuleBandMilToMm(sig.pad2edge?.range, base.pad2edge),
        via2pad: parseRuleBandMilToMm(sig.via2pad?.range, base.via2pad),
        line2line: parseRuleBandMilToMm(sig.line2line?.range, base.line2line),
        lines: parseRuleBandMilToMm(sig.lines?.range, base.lines),
        pth_ar: parseRuleBandMilToMm(sig.pth_ar?.range, base.pth_ar),
        pth_2_pth: parseRuleBandMilToMm(drill.pth_2_pth?.range, base.pth_2_pth),
        slot_width: parseRuleBandMilToMm(drill.slot_width?.range, base.slot_width),
        comp2comp: parseRuleBandMilToMm(smt.comp2comp?.range, base.comp2comp),
        comp2edge: parseRuleBandMilToMm(smt.comp2edge?.range, base.comp2edge),
        comp2hole: parseRuleBandMilToMm(smt.comp2hole?.range, base.comp2hole),
        ss2pad: parseRuleBandMilToMm(ss.ss2pad?.range, base.ss2pad),
        c2c_size_ratio: parseRuleBandRatio(smt.c2c_size?.range, base.c2c_size_ratio),
      };
    } catch {
      /* try next candidate */
    }
  }
  return { ...EMBEDDED_JLC_DFM_RULE_CALIBRATION };
}

// ============================================================================
// 4. IPC-2152 Conservative Current-Carrying Trace Width Helper
// ============================================================================

/**
 * Compute conservative IPC-2152 / IPC-2221 trace width (mm) for a given DC current (mA),
 * copper weight (oz), internal/external layer, and allowable temperature rise (°C).
 *
 * Uses the standard power-law cross-section fit `A_mil2 = (I / (k * dT^0.44))^(1/0.725)`
 * with conservative air-cooled coefficients (`k_ext = 0.048`, `k_int = 0.024`) and copper
 * thickness `1.378 mil/oz`.
 */
export function ipc2152MinTraceWidthMm(
  currentMa: number,
  copperOz = 1,
  isInternal = false,
  tempRiseC = 10,
): number {
  if (!Number.isFinite(currentMa) || currentMa <= 0) return 0;
  const amps = currentMa / 1000;
  const dT = Math.max(1, Number.isFinite(tempRiseC) ? tempRiseC : 10);
  const oz = Math.max(0.5, Number.isFinite(copperOz) ? copperOz : 1);
  const k = isInternal ? 0.024 : 0.048;
  const areaMil2 = Math.pow(amps / (k * Math.pow(dT, 0.44)), 1 / 0.725);
  const thicknessMil = oz * 1.378;
  const widthMil = areaMil2 / thicknessMil;
  return round3(widthMil * MIL_TO_MM);
}

// ============================================================================
// 5. Scene-Based Evaluation Helpers & Heuristics
// ============================================================================

export interface LiveDfmCanvasMetadata {
  outerCopperOz?: number;
  innerCopperOz?: number;
  silkTexts?: Array<{
    id: string;
    xMm: number;
    yMm: number;
    fontSizeMm: number;
    lineWidthMm: number;
    text?: string;
  }>;
  blindViaIds?: string[];
  buriedViaIds?: string[];
}

export interface JlcOrderDfmOptions {
  /** Material name or English alias ('FR4' | 'HDI' | 'HIGH_FREQ' | 'ALUMINUM' | 'COPPER' | Chinese names). */
  material?: string;
  /** Finished board thickness in mm (default 1.6). */
  board_thickness_mm?: number;
  /** Outer copper thickness in oz (default 1). */
  outer_copper_oz?: number;
  /** Inner copper thickness in oz (default 0.5). */
  inner_copper_oz?: number;
  /** Override detected copper layer count. */
  layer_count_override?: number;
  /** Include 7 official SMT DFM checks (default true). */
  include_smt?: boolean;
  /** SMT process tier: 'economy' (default) or 'standard'. */
  smt_standard?: SmtStandard;
  /** Optional same-net pad edge-to-edge minimum spacing threshold in mm (> 0 enables check). */
  check_same_net_pad_spacing_mm?: number;
  /** Allow via-in-pad on 2L/4L boards (downgrades to info + cost trigger; 6L+ auto-info). */
  allow_via_in_pad?: boolean;
  /** Optional pcb-brief.yaml contract for IPC-2152 power rail checks. */
  brief?: PcbBrief | null;
  /** Optional pcb-constraints.yaml for assembly clearances, assembly_sides, and net_rules. */
  constraints?: PcbConstraints | null;
  /** Optional explicit path to JLC-DFM `dfm_rule_config.json`. */
  jlcDfmRulePath?: string;
  /** Optional JLC-DFM installation directory. */
  jlcDfmDir?: string;
  /** Optional ambient temperature rise budget (°C) for IPC-2152 (default 10). */
  ambient_temp_rise_c?: number;
  /** Optional explicit refs treated as board-edge connectors (overhanging body permitted). */
  edge_connector_refs?: string[];
  /** Optional read-only metadata enriched from live EasyEDA Pro canvas. */
  liveMetadata?: LiveDfmCanvasMetadata;
}

export interface JlcOrderDfmEvaluation {
  timestamp: number;
  material: string;
  layerCount: number;
  boardSizeMm: { width: number; height: number };
  boardThicknessMm: number;
  outerCopperOz: number;
  innerCopperOz: number;
  smtStandard?: SmtStandard;
  calibration: JlcDfmRuleCalibration;
  pcbResult: PcbDfmResult;
  smtResult?: SmtDfmResult;
  sameNetPadResult?: CheckResult;
  supplementalResults: CheckResult[];
}

interface PadEntry {
  id: string;
  ref: string;
  partName: string;
  partIsBga: boolean;
  partIsEdgeConnector: boolean;
  partDnp: boolean;
  partRotation: number;
  pinNumber: string;
  net: string;
  layer: number;
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  bounds: BoundsNm;
  holeWidthMm: number;
  holeHeightMm: number;
  isSlot: boolean;
  isDrilled: boolean;
  metallized: boolean;
}

interface ViaEntry {
  id: string;
  net: string;
  xMm: number;
  yMm: number;
  holeMm: number;
  diameterMm: number;
  kind: 'through' | 'blind' | 'buried';
  fromFootprintRef?: string;
}

interface TrackEntry {
  id: string;
  net: string;
  layer: number;
  widthMm: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

const EDGE_CONNECTOR_REF_RE = /^(?:J|CN|CON|USB|P|X|SW|BTN|KEY|JACK|ANT|SMA|ETH|RJ|HDMI|SD|TF|SIM|DC|PWR)\d*/i;
const EDGE_CONNECTOR_NAME_RE =
  /USB|TYPE[-_]?C|RJ45|HDMI|SMA|JACK|CONN|HEADER|MICRO[-_]?SD|TF[-_]?CARD|SIM|SWITCH|BUTTON|TACT|DC[-_]?JACK|ANT|PH2|XH2|JST|PINHDR|TERMINAL|BARREL|DP|VGA|DVI|XLR|BNC|FPC|FFC/i;

function isBoardEdgeConnector(part: Body, explicitRefs: Set<string>): boolean {
  if (explicitRefs.has(part.ref.toUpperCase())) return true;
  if (EDGE_CONNECTOR_REF_RE.test(part.ref.trim())) return true;
  if (part.name && EDGE_CONNECTOR_NAME_RE.test(part.name)) return true;
  return false;
}

function isBgaPart(part: Body): boolean {
  const label = `${part.name ?? ''}/${part.uniqueId ?? ''}`;
  if (/BGA|WLCSP|FBGA|TFBGA|LFBGA|VFBGA|UFBGA/i.test(label)) return true;
  if (part.pins.length < 16) return false;
  // Detect dense 2D SMD circular grid (>= 4 distinct X rows & >= 4 distinct Y cols)
  const smdPins = part.pins.filter((p) => (p.layer === 1 || p.layer === 2) && !p.holeWidthNm);
  if (smdPins.length < 16) return false;
  const roundKey = (v: number) => Math.round(v / 100_000); // 0.1mm buckets
  const xs = new Set(smdPins.map((p) => roundKey(p.xNm)));
  const ys = new Set(smdPins.map((p) => roundKey(p.yNm)));
  if (xs.size < 4 || ys.size < 4) return false;
  let circularCount = 0;
  for (const p of smdPins) {
    const w = p.bounds.maxXNm - p.bounds.minXNm;
    const h = p.bounds.maxYNm - p.bounds.minYNm;
    if (w > 0 && h > 0 && Math.max(w, h) / Math.min(w, h) <= 1.2 && w <= 700_000) {
      circularCount++;
    }
  }
  return circularCount >= smdPins.length * 0.85;
}

function inferCopperLayerCount(scene: Scene, override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 1) {
    return Math.round(override);
  }
  if (scene.copperLayers && scene.copperLayers.length > 0) {
    return scene.copperLayers.length;
  }
  const layers = new Set<number>();
  for (const t of scene.tracks ?? []) {
    if (t.layer === 1 || t.layer === 2 || (t.layer >= 15 && t.layer <= 44)) layers.add(t.layer);
  }
  for (const o of scene.obstacles ?? []) {
    if (o.layer === 1 || o.layer === 2 || (o.layer >= 15 && o.layer <= 44)) layers.add(o.layer);
  }
  for (const p of scene.parts) {
    if (p.layer === 1 || p.layer === 2) layers.add(p.layer);
  }
  const hasInner = [...layers].some((l) => l >= 15);
  if (hasInner) {
    const innerCount = [...layers].filter((l) => l >= 15).length;
    return Math.max(4, 2 + innerCount);
  }
  return 2;
}

function extractScenePads(scene: Scene, explicitEdgeRefs: Set<string>): PadEntry[] {
  const out: PadEntry[] = [];
  for (const part of scene.parts) {
    const partIsBga = isBgaPart(part);
    const partIsEdgeConnector = isBoardEdgeConnector(part, explicitEdgeRefs);
    const partDnp = part.addIntoBom === false;
    for (const pin of part.pins) {
      const wMm = nmToMm(Math.max(0, pin.bounds.maxXNm - pin.bounds.minXNm));
      const hMm = nmToMm(Math.max(0, pin.bounds.maxYNm - pin.bounds.minYNm));
      const holeW = pin.holeWidthNm ? nmToMm(pin.holeWidthNm) : 0;
      const holeH = pin.holeHeightNm ? nmToMm(pin.holeHeightNm) : holeW;
      const isDrilled = holeW > 0 || holeH > 0;
      const isSlot = isDrilled && Math.abs(holeW - holeH) > 0.02;
      const metallized = pin.metallized !== false;
      out.push({
        id: pin.id,
        ref: part.ref,
        partName: part.name ?? '',
        partIsBga,
        partIsEdgeConnector,
        partDnp,
        partRotation: part.rotation ?? 0,
        pinNumber: pin.number,
        net: (pin.net ?? '').trim(),
        layer: pin.layer,
        xMm: nmToMm(pin.xNm),
        yMm: nmToMm(pin.yNm),
        widthMm: wMm,
        heightMm: hMm,
        bounds: pin.bounds,
        holeWidthMm: holeW,
        holeHeightMm: holeH,
        isSlot,
        isDrilled,
        metallized,
      });
    }
  }
  return out;
}

function extractSceneVias(scene: Scene, liveMeta?: LiveDfmCanvasMetadata): ViaEntry[] {
  const blindIds = new Set(liveMeta?.blindViaIds ?? []);
  const buriedIds = new Set(liveMeta?.buriedViaIds ?? []);
  const out: ViaEntry[] = [];
  const rawVias: SceneVia[] = Array.isArray((scene as { vias?: SceneVia[] }).vias)
    ? ((scene as { vias?: SceneVia[] }).vias as SceneVia[])
    : [];
  const seenIds = new Set<string>();
  for (const v of rawVias) {
    if (!v) continue;
    seenIds.add(v.id);
    // Official EPCB_PrimitiveViaType: 0 = VIA (through), 1 = BLIND (blind/buried), 2 = SUTURE (stitching through)
    let kind: 'through' | 'blind' | 'buried' = 'through';
    if (buriedIds.has(v.id)) kind = 'buried';
    else if (blindIds.has(v.id) || v.viaType === 1) kind = 'blind';
    out.push({
      id: v.id,
      net: (v.net ?? '').trim(),
      xMm: nmToMm(v.xNm),
      yMm: nmToMm(v.yNm),
      holeMm: nmToMm(v.holeNm),
      diameterMm: nmToMm(v.diameterNm),
      kind,
    });
  }
  // Fallback: if scene.vias was not populated, synthesize approximate via entries from obstacles of type 'Via'
  if (rawVias.length === 0) {
    for (const o of scene.obstacles ?? []) {
      if (o.type !== 'Via' || seenIds.has(o.id)) continue;
      const wMm = nmToMm(o.bounds.maxXNm - o.bounds.minXNm);
      const hMm = nmToMm(o.bounds.maxYNm - o.bounds.minYNm);
      const diaMm = Math.max(wMm, hMm);
      if (diaMm <= 0) continue;
      out.push({
        id: o.id,
        net: (o.net ?? '').trim(),
        xMm: nmToMm((o.bounds.minXNm + o.bounds.maxXNm) / 2),
        yMm: nmToMm((o.bounds.minYNm + o.bounds.maxYNm) / 2),
        holeMm: round3(diaMm * 0.5),
        diameterMm: round3(diaMm),
        kind: buriedIds.has(o.id) ? 'buried' : blindIds.has(o.id) ? 'blind' : 'through',
      });
    }
  }
  // Also include footprint-embedded thermal vias (BodyHole kind === 'via')
  for (const part of scene.parts) {
    for (const h of part.holes ?? []) {
      if (h.kind !== 'via') continue;
      const wMm = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
      const hMm = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
      const diaMm = Math.max(wMm, hMm);
      if (diaMm <= 0) continue;
      out.push({
        id: h.id,
        net: (h.net ?? '').trim(),
        xMm: nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2),
        yMm: nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2),
        holeMm: round3(Math.max(0.15, diaMm * 0.5)),
        diameterMm: round3(diaMm),
        kind: 'through',
        fromFootprintRef: part.ref,
      });
    }
  }
  return out;
}

function extractSceneTracks(scene: Scene): TrackEntry[] {
  const rawTracks: SceneTrack[] = Array.isArray(scene.tracks) ? scene.tracks : [];
  const out: TrackEntry[] = [];
  for (const t of rawTracks) {
    const x1 = nmToMm(t.a.xNm);
    const y1 = nmToMm(t.a.yNm);
    const x2 = nmToMm(t.b.xNm);
    const y2 = nmToMm(t.b.yNm);
    const w = nmToMm(t.widthNm);
    out.push({
      id: t.id,
      net: (t.net ?? '').trim(),
      layer: t.layer,
      widthMm: w,
      x1,
      y1,
      x2,
      y2,
      minX: Math.min(x1, x2) - w / 2,
      minY: Math.min(y1, y2) - w / 2,
      maxX: Math.max(x1, x2) + w / 2,
      maxY: Math.max(y1, y2) + w / 2,
    });
  }
  return out;
}

function extractScenePours(scene: Scene): ScenePour[] {
  const direct = (scene as { pours?: ScenePour[] }).pours;
  if (Array.isArray(direct) && direct.length > 0) return direct;
  const out: ScenePour[] = [];
  for (const o of scene.obstacles ?? []) {
    if (o.type === 'Pour' || o.type === 'Poured') {
      out.push({ id: o.id, net: o.net, layer: o.layer, bounds: o.bounds });
    }
  }
  return out;
}

function padCoversCopperLayer(padLayer: number, copperLayer: number): boolean {
  if (padLayer === 12) return true; // Multi-layer PTH spans all copper layers
  return padLayer === copperLayer;
}

function padsShareOuterLayer(layerA: number, layerB: number): boolean {
  if (layerA === 12) return layerB === 1 || layerB === 2 || layerB === 12;
  if (layerB === 12) return layerA === 1 || layerA === 2;
  return layerA === layerB;
}

function fitsDimensionPair(w: number, h: number, minW: number, minL: number, maxW: number, maxL: number): boolean {
  const shortBoard = Math.min(w, h);
  const longBoard = Math.max(w, h);
  const shortMin = Math.min(minW, minL);
  const longMin = Math.max(minW, minL);
  const shortMax = Math.min(maxW, maxL);
  const longMax = Math.max(maxW, maxL);
  return shortBoard >= shortMin - 1e-6 && longBoard >= longMin - 1e-6 && shortBoard <= shortMax + 1e-6 && longBoard <= longMax + 1e-6;
}

// ============================================================================
// 6. All 18 Official PCB DFM Checks + 7 Official SMT DFM Checks + Same-Net Pad
//    + 4 Calibrated JLC-DFM Supplemental Checks (100% Pure & Deterministic)
// ============================================================================

function attachDescription(r: CheckResult): CheckResult {
  if (!r.description) r.description = ITEM_DESCRIPTIONS[r.item] ?? '';
  return r;
}

function run18PcbChecks(
  scene: Scene,
  material: string,
  standard: MaterialStandard | undefined,
  layerCount: number,
  boardWidthMm: number,
  boardHeightMm: number,
  boardThicknessMm: number,
  outerCopperOz: number,
  innerCopperOz: number,
  pads: PadEntry[],
  vias: ViaEntry[],
  tracks: TrackEntry[],
  calibration: JlcDfmRuleCalibration,
  liveMeta?: LiveDfmCanvasMetadata,
): CheckResult[] {
  const results: CheckResult[] = [];

  // #1 板材类型
  {
    const ok = Boolean(standard);
    results.push(
      attachDescription({
        number: 1,
        code: 'jlc_pcb_material',
        item: '板材类型',
        actualValue: material,
        standardValue: JLC_SUPPORTED_MATERIALS.join(' / '),
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_material',
                  reason: `不支持的板材类型 "${material}"（支持：${JLC_SUPPORTED_MATERIALS.join(' / ')}）`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // Fallback standard to FR4 for subsequent numeric thresholds if custom material was unsupported
  const std = standard ?? JLC_MATERIAL_STANDARDS.FR4;

  // #2 层数
  {
    const ok = layerCount >= std.layerCount.min && layerCount <= std.layerCount.max;
    results.push(
      attachDescription({
        number: 2,
        code: 'jlc_pcb_layer_count',
        item: '层数',
        actualValue: `${layerCount}层`,
        standardValue: `${std.layerCount.min}-${std.layerCount.max}层`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_layers',
                  reason: `层数 ${layerCount} 超出 ${std.name} 支持范围 (${std.layerCount.min}-${std.layerCount.max}层)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #3 纵横尺寸
  {
    const maxSz = resolveMaxSize(std, layerCount);
    const ok =
      boardWidthMm > 0 &&
      boardHeightMm > 0 &&
      fitsDimensionPair(boardWidthMm, boardHeightMm, std.minSize.width, std.minSize.length, maxSz.width, maxSz.length);
    results.push(
      attachDescription({
        number: 3,
        code: 'jlc_pcb_board_size',
        item: '纵横尺寸',
        actualValue: `${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm`,
        standardValue: `${std.minSize.width}x${std.minSize.length} - ${maxSz.width}x${maxSz.length}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: scene.outlineId || 'board_outline',
                  reason: `板框尺寸 ${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm 超出 ${std.name} ${layerCount}层范围 (${std.minSize.width}x${std.minSize.length} ~ ${maxSz.width}x${maxSz.length}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #4 板厚
  {
    const ok = std.thicknessValues
      ? std.thicknessValues.some((v) => Math.abs(v - boardThicknessMm) <= 0.02)
      : boardThicknessMm >= std.thicknessRange.min - 1e-6 && boardThicknessMm <= std.thicknessRange.max + 1e-6;
    const stdVal =
      std.thicknessDescription ??
      (std.thicknessValues
        ? std.thicknessValues.map((v) => `${v}mm`).join(' / ')
        : `${std.thicknessRange.min}-${std.thicknessRange.max}mm`);
    results.push(
      attachDescription({
        number: 4,
        code: 'jlc_pcb_board_thickness',
        item: '板厚',
        actualValue: `${boardThicknessMm}mm`,
        standardValue: stdVal,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'board_thickness',
                  reason: `板厚 ${boardThicknessMm}mm 不符合 ${std.name} 工艺范围 (${stdVal})`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #5 外层铜厚
  {
    const allowedOuter = resolveOuterCopper(std, layerCount);
    const ok = allowedOuter.some((v) => Math.abs(v - outerCopperOz) <= 0.05);
    results.push(
      attachDescription({
        number: 5,
        code: 'jlc_pcb_outer_copper',
        item: '外层铜厚',
        actualValue: `${outerCopperOz}oz`,
        standardValue: `${allowedOuter.join('/')}oz`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                  y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                  id: 'outer_copper',
                  reason: `外层铜厚 ${outerCopperOz}oz 不在 ${std.name} ${layerCount}层支持列表 (${allowedOuter.join('/')}oz)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // #6 内层铜厚
  {
    if (layerCount <= 2) {
      results.push(
        attachDescription({
          number: 6,
          code: 'jlc_pcb_inner_copper',
          item: '内层铜厚',
          actualValue: '无内层',
          standardValue: '无内层',
          result: 'success',
        }),
      );
    } else {
      const allowedInner = std.innerCopperThickness ?? [0.5, 1, 2];
      const ok = allowedInner.some((v) => Math.abs(v - innerCopperOz) <= 0.05);
      results.push(
        attachDescription({
          number: 6,
          code: 'jlc_pcb_inner_copper',
          item: '内层铜厚',
          actualValue: `${innerCopperOz}oz`,
          standardValue: `${allowedInner.join('/')}oz`,
          result: ok ? 'success' : 'error',
          ...(ok
            ? {}
            : {
                violations: [
                  {
                    x: nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2),
                    y: nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2),
                    id: 'inner_copper',
                    reason: `内层铜厚 ${innerCopperOz}oz 不在 ${std.name} 支持列表 (${allowedInner.join('/')}oz)`,
                    type: 'board',
                    severity: 'blocker',
                  },
                ],
              }),
        }),
      );
    }
  }

  // #7 过孔类型
  {
    const supportsBlind = std.viaTypes.includes('blind');
    let through = 0;
    let blind = 0;
    let buried = 0;
    const violations: ViolationCoord[] = [];
    for (const v of vias) {
      if (v.kind === 'through') {
        through++;
      } else {
        if (v.kind === 'blind') blind++;
        else buried++;
        if (!supportsBlind) {
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            net: v.net || undefined,
            reason: `${v.kind === 'blind' ? '盲孔' : '埋孔'} 当前板材 ${std.name} 不支持`,
            type: 'via',
            locateType: 'Via',
            severity: 'blocker',
          });
        }
      }
    }
    const summaryParts: string[] = [];
    if (through > 0) summaryParts.push(`通孔 ${through}`);
    if (blind > 0) summaryParts.push(`盲孔 ${blind}`);
    if (buried > 0) summaryParts.push(`埋孔 ${buried}`);
    results.push(
      attachDescription({
        number: 7,
        code: 'jlc_pcb_via_type',
        item: '过孔类型',
        actualValue:
          summaryParts.length > 0
            ? `${summaryParts.join(' + ')}${violations.length > 0 ? ' (当前板材不支持盲埋孔)' : ''}`
            : '无过孔',
        standardValue: supportsBlind ? '通孔/盲埋孔' : '仅通孔',
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #8 钻孔直径 (包含过孔 + 圆孔焊盘)
  {
    const viaSpec = resolveViaSpec(std, layerCount);
    const isHdi = std.name === 'HDI板';
    let minD = viaSpec?.throughHole?.min ?? 0.15;
    const maxD = viaSpec?.throughHole?.max ?? 6.3;
    const supportsMicroHole = std.name === 'FR4' && layerCount >= 2 && layerCount <= 12 && boardThicknessMm <= 1.0;
    if (supportsMicroHole) minD = 0.1;

    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    let maxActual = -Infinity;
    let holeCount = 0;

    for (const v of vias) {
      if (v.holeMm <= 0) continue;
      holeCount++;
      minActual = Math.min(minActual, v.holeMm);
      maxActual = Math.max(maxActual, v.holeMm);
      const lo = isHdi ? (v.kind === 'blind' ? 0.075 : 0.15) : minD;
      const hi = isHdi ? (v.kind === 'blind' ? 0.15 : v.kind === 'buried' ? 0.55 : 6.3) : maxD;
      if (v.holeMm < lo - 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔钻孔直径 ${v.holeMm.toFixed(3)}mm 小于最小值 ${lo}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      } else if (v.holeMm > hi + 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔钻孔直径 ${v.holeMm.toFixed(3)}mm 大于最大值 ${hi}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      }
    }

    for (const p of pads) {
      if (!p.isDrilled || p.isSlot) continue;
      const d = p.holeWidthMm;
      if (d <= 0) continue;
      holeCount++;
      minActual = Math.min(minActual, d);
      maxActual = Math.max(maxActual, d);
      if (d < minD - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 钻孔直径 ${d.toFixed(3)}mm 小于最小值 ${minD}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      } else if (d > maxD + 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 钻孔直径 ${d.toFixed(3)}mm 大于最大值 ${maxD}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    const noteSuffix = std.drillNote ? ` (${std.drillNote})` : supportsMicroHole ? ' (≤1mm板厚支持0.1mm微孔)' : '';
    results.push(
      attachDescription({
        number: 8,
        code: 'jlc_pcb_hole_diameter',
        item: '钻孔直径',
        actualValue: holeCount === 0 ? '无钻孔' : `${minActual.toFixed(3)}-${maxActual.toFixed(3)}mm (${holeCount}孔)`,
        standardValue: `${minD}-${maxD}mm${noteSuffix}`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #9 过孔/焊盘外径 (排除 BGA 焊盘，归第17项)
  {
    const viaSpec = resolveViaSpec(std, layerCount);
    const minOuter = viaSpec?.minPadOuter ?? 0.25;
    const isHdi = std.name === 'HDI板';
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    let checked = 0;

    for (const v of vias) {
      if (v.diameterMm <= 0) continue;
      checked++;
      minActual = Math.min(minActual, v.diameterMm);
      const reqOuter = isHdi ? v.holeMm + (v.kind === 'through' ? 0.1 : 0.15) : minOuter;
      if (v.diameterMm < reqOuter - 1e-4) {
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔外径 ${v.diameterMm.toFixed(3)}mm 小于最小值 ${reqOuter.toFixed(3)}mm`,
          type: 'via',
          locateType: 'Via',
          severity: 'blocker',
        });
      }
    }

    for (const p of pads) {
      if (p.partIsBga) continue;
      const outer = Math.max(p.widthMm, p.heightMm);
      if (outer <= 0) continue;
      checked++;
      minActual = Math.min(minActual, outer);
      if (outer < minOuter - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber} 外径 ${outer.toFixed(3)}mm 小于最小值 ${minOuter}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    results.push(
      attachDescription({
        number: 9,
        code: 'jlc_pcb_via_pad_outer',
        item: '过孔/焊盘外径',
        actualValue: checked === 0 ? '无过孔/焊盘' : `最小${minActual.toFixed(3)}mm`,
        standardValue: isHdi ? '通孔≥内径+0.1mm / 盲埋孔≥内径+0.15mm' : `最小${minOuter}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #10 有铜槽孔
  {
    const slotSpec = resolveSlotWithCopper(std, layerCount);
    const minW = slotSpec?.width ?? 0.5;
    const minL = slotSpec?.length ?? 1.0;
    const violations: ViolationCoord[] = [];
    const slotSizes: string[] = [];

    for (const p of pads) {
      if (!p.isSlot || !p.metallized) continue;
      const sw = Math.min(p.holeWidthMm, p.holeHeightMm);
      const sl = Math.max(p.holeWidthMm, p.holeHeightMm);
      slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
      if (sw < minW - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `有铜槽孔 ${p.ref}.${p.pinNumber} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
      if (sl < minL - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `有铜槽孔 ${p.ref}.${p.pinNumber} 槽长 ${sl.toFixed(3)}mm 小于最小值 ${minL}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind !== 'slot' || !h.net) continue;
        const w = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
        const l = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
        const sw = Math.min(w, l);
        const sl = Math.max(w, l);
        slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
        const cx = nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2);
        const cy = nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2);
        if (sw < minW - 1e-4 || sl < minL - 1e-4) {
          violations.push({
            x: round3(cx),
            y: round3(cy),
            id: h.id,
            ref: part.ref,
            net: h.net,
            reason: `有铜槽孔 ${part.ref} (${sw.toFixed(3)}x${sl.toFixed(3)}mm) 小于最小 ${minW}x${minL}mm`,
            type: 'slot',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 10,
        code: 'jlc_pcb_slot_with_copper',
        item: '有铜槽孔',
        actualValue: slotSizes.length > 0 ? `${slotSizes.length}个(${slotSizes.slice(0, 4).join(', ')})` : '无槽孔',
        standardValue: `最小槽宽${minW}mm, 槽长${minL}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #11 无铜槽孔
  {
    const minW = std.slotWithoutCopperMinWidth;
    const violations: ViolationCoord[] = [];
    const slotSizes: string[] = [];

    for (const p of pads) {
      if (!p.isSlot || p.metallized) continue;
      const sw = Math.min(p.holeWidthMm, p.holeHeightMm);
      const sl = Math.max(p.holeWidthMm, p.holeHeightMm);
      slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
      if (sw < minW - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          reason: `无铜槽孔 ${p.ref}.${p.pinNumber} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
          type: 'pad',
          severity: 'blocker',
        });
      }
    }
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind !== 'slot' || h.net) continue;
        const w = nmToMm(h.bounds.maxXNm - h.bounds.minXNm);
        const l = nmToMm(h.bounds.maxYNm - h.bounds.minYNm);
        const sw = Math.min(w, l);
        const sl = Math.max(w, l);
        slotSizes.push(`${sw.toFixed(2)}x${sl.toFixed(2)}mm`);
        if (sw < minW - 1e-4) {
          violations.push({
            x: round3(nmToMm((h.bounds.minXNm + h.bounds.maxXNm) / 2)),
            y: round3(nmToMm((h.bounds.minYNm + h.bounds.maxYNm) / 2)),
            id: h.id,
            ref: part.ref,
            reason: `无铜槽孔 ${part.ref} 槽宽 ${sw.toFixed(3)}mm 小于最小值 ${minW}mm`,
            type: 'slot',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 11,
        code: 'jlc_pcb_slot_without_copper',
        item: '无铜槽孔',
        actualValue: slotSizes.length > 0 ? `${slotSizes.length}个(${slotSizes.slice(0, 4).join(', ')})` : '无槽孔',
        standardValue: `最小槽宽${minW}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #12 最小线宽
  const traceSpec = resolveMinTrace(std, outerCopperOz, layerCount);
  {
    const minWidth = traceSpec.width;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    for (const t of tracks) {
      if (t.widthMm <= 0) continue;
      if (t.widthMm < minActual) minActual = t.widthMm;
      if (t.widthMm < minWidth - 1e-4) {
        violations.push({
          x: round3((t.x1 + t.x2) / 2),
          y: round3((t.y1 + t.y2) / 2),
          id: t.id,
          net: t.net || undefined,
          reason: `线宽 ${t.widthMm.toFixed(3)}mm 小于最小值 ${minWidth}mm`,
          type: 'line',
          locateType: 'Line',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 12,
        code: 'jlc_pcb_min_trace_width',
        item: '最小线宽',
        actualValue: minActual === Infinity ? '无走线' : `最小${minActual.toFixed(3)}mm`,
        standardValue: std.traceSpecsByCopper
          ? `最小${minWidth}mm (${layerCount >= 3 ? '多层板' : '单双面板'}/${outerCopperOz}oz)`
          : `最小${minWidth}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #13 最小线距 (同层异网走线边到边距离)
  {
    const minSpacing = traceSpec.spacing;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;
    const byLayer = new Map<number, TrackEntry[]>();
    for (const t of tracks) {
      const list = byLayer.get(t.layer);
      if (list) list.push(t);
      else byLayer.set(t.layer, [t]);
    }
    for (const group of byLayer.values()) {
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        for (let j = i + 1; j < group.length; j++) {
          const b = group[j];
          if (a.net && b.net && a.net === b.net) continue;
          // Fast AABB prefilter
          if (
            a.maxX + minSpacing < b.minX ||
            b.maxX + minSpacing < a.minX ||
            a.maxY + minSpacing < b.minY ||
            b.maxY + minSpacing < a.minY
          ) {
            continue;
          }
          const centerDist = segmentDistance(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2);
          const edgeGap = centerDist - (a.widthMm + b.widthMm) / 2;
          if (edgeGap < minActual) minActual = edgeGap;
          if (edgeGap < minSpacing - 1e-4) {
            violations.push({
              x: round3((a.x1 + a.x2 + b.x1 + b.x2) / 4),
              y: round3((a.y1 + a.y2 + b.y1 + b.y2) / 4),
              id: a.id,
              net: a.net || b.net || undefined,
              reason: `异网线距 ${Math.max(0, edgeGap).toFixed(3)}mm${edgeGap < 0 ? '(短路重叠)' : ''} 小于最小值 ${minSpacing}mm (${a.net || a.id} ↔ ${b.net || b.id})`,
              type: 'spacing',
              locateType: 'Line',
              severity: 'blocker',
            });
          }
        }
      }
    }
    results.push(
      attachDescription({
        number: 13,
        code: 'jlc_pcb_min_trace_spacing',
        item: '最小线距',
        actualValue:
          minActual === Infinity
            ? tracks.length < 2
              ? '无异网同层走线对'
              : `≥${minSpacing}mm`
            : `最小${Math.max(0, minActual).toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
        standardValue: `最小${minSpacing}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #14 焊盘/过孔到线间距 (异网同层)
  {
    const minPadLine = std.minPadToLineSpacing;
    const violations: ViolationCoord[] = [];
    let minActual = Infinity;

    for (const p of pads) {
      if (p.partIsBga) continue; // BGA pads checked in #17 with minBgaPadToLineSpacing
      const pMinX = nmToMm(p.bounds.minXNm);
      const pMinY = nmToMm(p.bounds.minYNm);
      const pMaxX = nmToMm(p.bounds.maxXNm);
      const pMaxY = nmToMm(p.bounds.maxYNm);
      for (const t of tracks) {
        if (!padCoversCopperLayer(p.layer, t.layer)) continue;
        if (p.net && t.net && p.net === t.net) continue;
        if (
          t.maxX + minPadLine < pMinX ||
          pMaxX + minPadLine < t.minX ||
          t.maxY + minPadLine < pMinY ||
          pMaxY + minPadLine < t.minY
        ) {
          continue;
        }
        const dBox = segmentToBoxDistanceMm({ x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 }, pMinX, pMinY, pMaxX, pMaxY);
        const gap = dBox - t.widthMm / 2;
        if (gap < minActual) minActual = gap;
        if (gap < minPadLine - 1e-4) {
          violations.push({
            x: round3(p.xMm),
            y: round3(p.yMm),
            id: p.id,
            ref: p.ref,
            net: t.net || p.net || undefined,
            reason: `焊盘 ${p.ref}.${p.pinNumber}(${p.net || '无网'}) 到异网走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于最小值 ${minPadLine}mm`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'blocker',
          });
        }
      }
    }

    for (const v of vias) {
      const vr = v.diameterMm / 2;
      for (const t of tracks) {
        if (v.net && t.net && v.net === t.net) continue;
        if (
          t.maxX + vr + minPadLine < v.xMm ||
          v.xMm + vr + minPadLine < t.minX ||
          t.maxY + vr + minPadLine < v.yMm ||
          v.yMm + vr + minPadLine < t.minY
        ) {
          continue;
        }
        const dCenter = pointToLineSegmentDistance({ x: v.xMm, y: v.yMm }, { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 });
        const gap = dCenter - vr - t.widthMm / 2;
        if (gap < minActual) minActual = gap;
        if (gap < minPadLine - 1e-4) {
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            net: v.net || t.net || undefined,
            reason: `过孔(${v.net || v.id}) 到异网走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于最小值 ${minPadLine}mm`,
            type: 'via',
            locateType: 'Via',
            severity: 'blocker',
          });
        }
      }
    }

    results.push(
      attachDescription({
        number: 14,
        code: 'jlc_pcb_pad_to_line_spacing',
        item: '焊盘/过孔到线间距',
        actualValue:
          minActual === Infinity
            ? tracks.length === 0
              ? '无走线'
              : `≥${minPadLine}mm`
            : `最小${Math.max(0, minActual).toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
        standardValue: `最小${minPadLine}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #15 有铜插件焊盘焊环
  {
    const isMulti = layerCount >= 3;
    const ideal = isMulti ? 0.2 : 0.25;
    const limit = isMulti ? 0.15 : 0.18;
    const violations: ViolationCoord[] = [];
    let minRing = Infinity;
    let count = 0;

    for (const p of pads) {
      if (!p.isDrilled || !p.metallized) continue;
      const holeRef = Math.min(p.holeWidthMm, p.holeHeightMm);
      const outerRef = Math.min(p.widthMm, p.heightMm);
      if (holeRef <= 0 || outerRef <= 0) continue;
      const ring = (outerRef - holeRef) / 2;
      count++;
      if (ring < minRing) minRing = ring;
      if (ring < ideal - 1e-4) {
        const isErr = ring < limit - 1e-4;
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: isErr
            ? `有铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于极限 ${limit}mm`
            : `有铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于建议 ${ideal}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: isErr ? 'blocker' : 'warn',
        });
      }
    }

    const resType: CheckResultType =
      count === 0 ? 'success' : minRing < limit - 1e-4 ? 'error' : minRing < ideal - 1e-4 ? 'warning' : 'success';
    results.push(
      attachDescription({
        number: 15,
        code: 'jlc_pcb_plugin_pad_ring_copper',
        item: '有铜插件焊盘焊环',
        actualValue: count === 0 ? '无插件焊盘' : `最小${minRing.toFixed(3)}mm`,
        standardValue: `建议≥${ideal} / 极限${limit}mm(${isMulti ? '多层板' : '双面板'})`,
        result: resType,
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #16 无铜插件焊盘焊环
  {
    const ideal = 0.45;
    const violations: ViolationCoord[] = [];
    let minRing = Infinity;
    let count = 0;

    for (const p of pads) {
      if (!p.isDrilled || p.metallized) continue;
      const holeRef = Math.min(p.holeWidthMm, p.holeHeightMm);
      const outerRef = Math.min(p.widthMm, p.heightMm);
      if (holeRef <= 0 || outerRef <= 0) continue;
      const ring = (outerRef - holeRef) / 2;
      // Pure mechanical NPTH mounting peg (no copper ring and no electrical net) is not a solder pad
      if (ring <= 0.01 && !p.net) continue;
      count++;
      if (ring < minRing) minRing = ring;
      if (ring < ideal - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `无铜插件焊盘 ${p.ref}.${p.pinNumber} 焊环 ${ring.toFixed(3)}mm 小于建议 ${ideal}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      }
    }

    results.push(
      attachDescription({
        number: 16,
        code: 'jlc_pcb_plugin_pad_ring_nocopper',
        item: '无铜插件焊盘焊环',
        actualValue: count === 0 ? '无无铜插件焊盘' : `最小${minRing.toFixed(3)}mm`,
        standardValue: `建议≥${ideal}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #17 BGA焊盘 (直径 >= 0.20mm error / >= 0.25mm shared standard warn, 且 BGA 焊盘到线间距)
  {
    const minHardDia = 0.2;
    const minRecDia = SHARED_DFM_STANDARDS.minBgaPadDiameter;
    const minBgaLine = layerCount >= 3 ? Math.min(0.09, std.minBgaPadToLineSpacing) : Math.max(0.1, std.minBgaPadToLineSpacing);
    const bgaPads = pads.filter((p) => p.partIsBga);
    const violations: ViolationCoord[] = [];
    let minDia = Infinity;
    let minLineGap = Infinity;

    for (const p of bgaPads) {
      const mx = Math.max(p.widthMm, p.heightMm);
      const mn = Math.min(p.widthMm, p.heightMm);
      const dia = mn > 0 && mx / mn > 2 ? mn : mx;
      if (dia <= 0) continue;
      if (dia < minDia) minDia = dia;
      if (dia < minHardDia - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 直径 ${dia.toFixed(3)}mm 小于极限 ${minHardDia}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'blocker',
        });
      } else if (dia < minRecDia - 1e-4) {
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 直径 ${dia.toFixed(3)}mm 小于推荐 ${minRecDia}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: 'warn',
        });
      }

      const pr = dia / 2;
      for (const t of tracks) {
        if (!padCoversCopperLayer(p.layer, t.layer)) continue;
        if (p.net && t.net && p.net === t.net) continue;
        if (
          t.maxX + pr + minBgaLine < p.xMm ||
          p.xMm + pr + minBgaLine < t.minX ||
          t.maxY + pr + minBgaLine < p.yMm ||
          p.yMm + pr + minBgaLine < t.minY
        ) {
          continue;
        }
        const dCenter = pointToLineSegmentDistance({ x: p.xMm, y: p.yMm }, { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 });
        const gap = dCenter - pr - t.widthMm / 2;
        if (gap < minLineGap) minLineGap = gap;
        if (gap < minBgaLine - 1e-4) {
          violations.push({
            x: round3(p.xMm),
            y: round3(p.yMm),
            id: p.id,
            ref: p.ref,
            net: t.net || p.net || undefined,
            reason: `BGA 焊盘 ${p.ref}.${p.pinNumber} 到走线(${t.net || t.id}) 间距 ${Math.max(0, gap).toFixed(3)}mm 小于 ${minBgaLine}mm`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'blocker',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    results.push(
      attachDescription({
        number: 17,
        code: 'jlc_pcb_bga_pad',
        item: 'BGA焊盘',
        actualValue:
          bgaPads.length === 0
            ? '无BGA焊盘'
            : `最小直径${minDia.toFixed(3)}mm${minLineGap < Infinity ? `, 最小到线${Math.max(0, minLineGap).toFixed(3)}mm` : ''}`,
        standardValue: `最小直径${minHardDia}mm(推荐≥${minRecDia}mm), 焊盘到线≥${minBgaLine}mm`,
        result: hasBlocker ? 'error' : violations.length > 0 ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // #18 丝印字符 (字高/线宽 + 丝印压焊盘)
  {
    const minHeight = SHARED_DFM_STANDARDS.minStringHeight;
    const minStroke = SHARED_DFM_STANDARDS.minStringWidth;
    const ss2padDanger = calibration.ss2pad.dangerMm;
    const violations: ViolationCoord[] = [];
    let checkedText = 0;
    let minFontMm = Infinity;
    let minStrokeMm = Infinity;
    let silkOverPadCount = 0;

    if (liveMeta?.silkTexts && liveMeta.silkTexts.length > 0) {
      for (const st of liveMeta.silkTexts) {
        if (st.fontSizeMm <= 0) continue;
        checkedText++;
        minFontMm = Math.min(minFontMm, st.fontSizeMm);
        if (st.lineWidthMm > 0) minStrokeMm = Math.min(minStrokeMm, st.lineWidthMm);
        if (st.fontSizeMm < minHeight - 1e-4 || (st.lineWidthMm > 0 && st.lineWidthMm < minStroke - 1e-4)) {
          violations.push({
            x: round3(st.xMm),
            y: round3(st.yMm),
            id: st.id,
            reason: `丝印字符${st.text ? ` "${st.text}"` : ''} 高度${st.fontSizeMm.toFixed(3)}/粗细${st.lineWidthMm.toFixed(3)}mm 小于标准 ${minHeight}/${minStroke}mm`,
            type: 'string',
            locateType: 'String',
            severity: 'warn',
          });
        }
      }
    } else {
      for (const ink of scene.silk) {
        if (ink.type === 'String' || ink.type === 'Attribute') {
          const w = nmToMm(ink.bounds.maxXNm - ink.bounds.minXNm);
          const h = nmToMm(ink.bounds.maxYNm - ink.bounds.minYNm);
          const charHeight = Math.min(w, h);
          if (charHeight > 0) {
            checkedText++;
            minFontMm = Math.min(minFontMm, charHeight);
            if (charHeight < minHeight - 1e-4) {
              violations.push({
                x: round3(nmToMm((ink.bounds.minXNm + ink.bounds.maxXNm) / 2)),
                y: round3(nmToMm((ink.bounds.minYNm + ink.bounds.maxYNm) / 2)),
                id: ink.id,
                ref: ink.owner || undefined,
                reason: `丝印字符(${ink.owner || ink.id}) 外包高度 ${charHeight.toFixed(3)}mm 小于最小 ${minHeight}mm`,
                type: 'string',
                locateType: ink.type,
                severity: 'warn',
              });
            }
          }
        }
      }
    }

    // Silkscreen over exposed pads (same side: layer 3 -> top 1, layer 4 -> bottom 2)
    for (const ink of scene.silk) {
      const targetCopper = ink.layer === 4 ? 2 : 1;
      for (const p of pads) {
        if (p.partDnp) continue;
        if (!padCoversCopperLayer(p.layer, targetCopper)) continue;
        const gap = boxToBoxGapMm(ink.bounds, p.bounds);
        if (gap < ss2padDanger) {
          silkOverPadCount++;
          if (silkOverPadCount <= 25) {
            violations.push({
              x: round3(p.xMm),
              y: round3(p.yMm),
              id: ink.id,
              ref: p.ref,
              net: p.net || undefined,
              reason: `丝印(${ink.owner || ink.id}) 距焊盘 ${p.ref}.${p.pinNumber} 过近(${Math.max(0, gap).toFixed(3)}mm < ${ss2padDanger.toFixed(2)}mm，制板将被掏空)`,
              type: 'string',
              severity: 'warn',
            });
          }
          break;
        }
      }
    }

    const actualParts: string[] = [];
    if (checkedText > 0) {
      actualParts.push(
        `检查${checkedText}个字符,最小高度${minFontMm.toFixed(3)}${minStrokeMm < Infinity ? `/粗细${minStrokeMm.toFixed(3)}` : ''}mm`,
      );
    } else {
      actualParts.push('无丝印字符');
    }
    if (silkOverPadCount > 0) actualParts.push(`丝印压/近焊盘${silkOverPadCount}处`);

    results.push(
      attachDescription({
        number: 18,
        code: 'jlc_pcb_silkscreen',
        item: '丝印字符',
        actualValue: actualParts.join('；'),
        standardValue: `高度≥${minHeight}mm, 粗细≥${minStroke}mm, 距焊盘≥${SHARED_DFM_STANDARDS.minStringToCopperSpacing}mm`,
        result: violations.length > 0 ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

function minPairDistanceMmByLayer(coords: Array<{ xMm: number; yMm: number; layer: number }>): number {
  let minD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      if (coords[i].layer !== coords[j].layer) continue;
      const d = Math.hypot(coords[i].xMm - coords[j].xMm, coords[i].yMm - coords[j].yMm);
      if (d > 1e-4 && d < minD) minD = d;
    }
  }
  return minD;
}

function minPairDistanceMm(coords: Array<{ xMm: number; yMm: number }>): number {
  let minD = Infinity;
  for (let i = 0; i < coords.length; i++) {
    for (let j = i + 1; j < coords.length; j++) {
      const d = Math.hypot(coords[i].xMm - coords[j].xMm, coords[i].yMm - coords[j].yMm);
      if (d > 1e-4 && d < minD) minD = d;
    }
  }
  return minD;
}

function run7SmtChecks(
  scene: Scene,
  smtStdKey: SmtStandard,
  layerCount: number,
  boardWidthMm: number,
  boardHeightMm: number,
  boardThicknessMm: number,
  pads: PadEntry[],
): CheckResult[] {
  const smtStd = SMT_STANDARDS[smtStdKey];
  const results: CheckResult[] = [];
  const boardCenterX = round3(nmToMm((scene.board.minXNm + scene.board.maxXNm) / 2));
  const boardCenterY = round3(nmToMm((scene.board.minYNm + scene.board.maxYNm) / 2));

  // SMT #1 焊接面
  {
    let hasTop = false;
    let hasBot = false;
    const bottomSmdRefs = new Set<string>();
    for (const p of pads) {
      if (p.partDnp) continue;
      if (p.layer === 1) hasTop = true;
      else if (p.layer === 2) {
        hasBot = true;
        bottomSmdRefs.add(p.ref);
      }
    }
    const isDual = hasTop && hasBot;
    const supportDual = smtStd.solderingSides.includes('both');
    const actual = isDual ? 'TOP + BOT（双面）' : hasTop ? 'TOP（单面）' : hasBot ? 'BOT（单面）' : '无贴片焊盘';
    const fail = isDual && !supportDual;
    const violations: ViolationCoord[] = fail
      ? [...bottomSmdRefs].slice(0, 12).map((ref) => {
          const part = scene.parts.find((pt) => pt.ref === ref);
          return {
            x: part ? round3(nmToMm(part.xNm)) : boardCenterX,
            y: part ? round3(nmToMm(part.yNm)) : boardCenterY,
            id: part?.id ?? ref,
            ref,
            reason: `SMT ${smtStd.name}仅支持单面贴片，器件 ${ref} 位于背面 (BOT)`,
            type: 'component',
            severity: 'blocker',
          };
        })
      : [];
    results.push(
      attachDescription({
        number: 1,
        code: 'jlc_smt_soldering_sides',
        item: '焊接面',
        actualValue: actual,
        standardValue: supportDual ? '支持双面' : '仅支持单面',
        result: fail ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #2 层数
  {
    const ok = smtStd.layerCounts.length === 0 || smtStd.layerCounts.includes(layerCount);
    results.push(
      attachDescription({
        number: 2,
        code: 'jlc_smt_layer_count',
        item: '层数',
        actualValue: `${layerCount}层`,
        standardValue: `支持${smtStd.layerCounts.length > 0 ? smtStd.layerCounts.join('/') : '无限制'}层`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: 'smt_layers',
                  reason: `SMT ${smtStd.name}仅支持 ${smtStd.layerCounts.join('/')} 层，当前为 ${layerCount} 层`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #3 板厚
  {
    const ok =
      boardThicknessMm >= smtStd.thicknessRange.min - 1e-6 &&
      boardThicknessMm <= smtStd.thicknessRange.max + 1e-6;
    results.push(
      attachDescription({
        number: 3,
        code: 'jlc_smt_board_thickness',
        item: '板厚',
        actualValue: `${boardThicknessMm}mm`,
        standardValue: `${smtStd.thicknessRange.min}-${smtStd.thicknessRange.max}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: 'smt_thickness',
                  reason: `板厚 ${boardThicknessMm}mm 超出 SMT ${smtStd.name}范围 (${smtStd.thicknessRange.min}-${smtStd.thicknessRange.max}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #4 纵横尺寸
  {
    const sr = smtStd.sizeRange;
    const ok = fitsDimensionPair(boardWidthMm, boardHeightMm, sr.minWidth, sr.minLength, sr.maxWidth, sr.maxLength);
    results.push(
      attachDescription({
        number: 4,
        code: 'jlc_smt_board_size',
        item: '纵横尺寸',
        actualValue: `${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm`,
        standardValue: `${sr.minWidth}x${sr.minLength} - ${sr.maxWidth}x${sr.maxLength}mm`,
        result: ok ? 'success' : 'error',
        ...(ok
          ? {}
          : {
              violations: [
                {
                  x: boardCenterX,
                  y: boardCenterY,
                  id: scene.outlineId || 'smt_board_size',
                  reason: `板框尺寸 ${boardWidthMm.toFixed(2)}x${boardHeightMm.toFixed(2)}mm 超出 SMT ${smtStd.name}范围 (${sr.minWidth}x${sr.minLength} ~ ${sr.maxWidth}x${sr.maxLength}mm)`,
                  type: 'board',
                  severity: 'blocker',
                },
              ],
            }),
      }),
    );
  }

  // SMT #5 最小封装
  {
    let smallestPkg: string | null = null;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false) continue;
      const fpText = `${part.name ?? ''} ${part.uniqueId ?? ''}`;
      const pkg = normalizeEiaPackage(fpText);
      if (!pkg) continue;
      if (smallestPkg === null || isPackageSmaller(pkg, smallestPkg)) smallestPkg = pkg;
      if (isPackageSmaller(pkg, smtStd.minPackage)) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} 封装 ${pkg} 小于 SMT ${smtStd.name}最小封装 ${smtStd.minPackage}`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 5,
        code: 'jlc_smt_min_package',
        item: '最小封装',
        actualValue: smallestPkg ?? '无贴片阻容封装',
        standardValue: `最小${smtStd.minPackage}`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #6 最小IC引脚间距 (不含 BGA)
  {
    let minPitch = Infinity;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false || part.pins.length < 4 || isBgaPart(part)) continue;
      const coords = part.pins.map((p) => ({ xMm: nmToMm(p.xNm), yMm: nmToMm(p.yNm), layer: p.layer }));
      const pitch = minPairDistanceMmByLayer(coords);
      if (!Number.isFinite(pitch)) continue;
      const pitchRounded = Math.round(pitch * 1000) / 1000;
      if (pitchRounded < minPitch) minPitch = pitchRounded;
      if (pitchRounded < smtStd.icPinPitchMin - 0.005) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} IC 引脚间距 ${pitchRounded.toFixed(3)}mm 小于 SMT ${smtStd.name}最小 ${smtStd.icPinPitchMin}mm`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 6,
        code: 'jlc_smt_ic_pin_pitch',
        item: '最小IC引脚间距',
        actualValue: Number.isFinite(minPitch) ? `最小${minPitch.toFixed(3)}mm` : '无IC器件',
        standardValue: `最小${smtStd.icPinPitchMin}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // SMT #7 BGA球径间距
  {
    let minPitch = Infinity;
    const violations: ViolationCoord[] = [];
    for (const part of scene.parts) {
      if (part.addIntoBom === false || !isBgaPart(part) || part.pins.length < 2) continue;
      const coords = part.pins.map((p) => ({ xMm: nmToMm(p.xNm), yMm: nmToMm(p.yNm) }));
      const rawPitch = minPairDistanceMm(coords);
      if (!Number.isFinite(rawPitch)) continue;
      // Round to 0.01mm matching official checker to prevent 0.499mm false positive on 0.50mm pitch BGA
      const pitch = Math.round(rawPitch * 100) / 100;
      if (pitch < minPitch) minPitch = pitch;
      if (pitch < smtStd.bgaPitchMin) {
        violations.push({
          x: round3(nmToMm(part.xNm)),
          y: round3(nmToMm(part.yNm)),
          id: part.id,
          ref: part.ref,
          reason: `位号 ${part.ref} BGA 球间距 ${pitch.toFixed(2)}mm 小于 SMT ${smtStd.name}最小 ${smtStd.bgaPitchMin}mm`,
          type: 'component',
          locateType: 'Component',
          severity: 'blocker',
        });
      }
    }
    results.push(
      attachDescription({
        number: 7,
        code: 'jlc_smt_bga_pitch',
        item: 'BGA球径间距',
        actualValue: Number.isFinite(minPitch) ? `最小${minPitch.toFixed(2)}mm` : '无BGA器件',
        standardValue: `最小${smtStd.bgaPitchMin}mm`,
        result: violations.length > 0 ? 'error' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

/**
 * Same-net coplanar pad edge-to-edge spacing check using stadium/capsule geometry
 * (ported from `src/dfm/pad-spacing.ts`).
 */
function runSameNetPadSpacingCheck(pads: PadEntry[], minSpacingMm: number): CheckResult {
  const groups = new Map<string, PadEntry[]>();
  for (const p of pads) {
    if (!p.net || p.widthMm <= 0 || p.heightMm <= 0) continue;
    const g = groups.get(p.net);
    if (g) g.push(p);
    else groups.set(p.net, [p]);
  }

  const violations: ViolationCoord[] = [];
  let minActual = Infinity;

  for (const grp of groups.values()) {
    for (let i = 0; i < grp.length; i++) {
      const a = grp[i];
      const ra = Math.min(a.widthMm, a.heightMm) / 2;
      const halfA = (Math.max(a.widthMm, a.heightMm) - Math.min(a.widthMm, a.heightMm)) / 2;
      const aLongX = a.widthMm >= a.heightMm;
      const uax = aLongX ? 1 : 0;
      const uay = aLongX ? 0 : 1;

      for (let j = i + 1; j < grp.length; j++) {
        const b = grp[j];
        if (!padsShareOuterLayer(a.layer, b.layer)) continue;
        const rb = Math.min(b.widthMm, b.heightMm) / 2;
        const halfB = (Math.max(b.widthMm, b.heightMm) - Math.min(b.widthMm, b.heightMm)) / 2;
        const dx = a.xMm - b.xMm;
        const dy = a.yMm - b.yMm;
        const reach = halfA + halfB + ra + rb + minSpacingMm;
        if (Math.abs(dx) > reach || Math.abs(dy) > reach) continue;

        let edge: number;
        if (halfA <= 1e-6 && halfB <= 1e-6) {
          edge = Math.hypot(dx, dy) - ra - rb;
        } else {
          const bLongX = b.widthMm >= b.heightMm;
          const ubx = bLongX ? 1 : 0;
          const uby = bLongX ? 0 : 1;
          edge =
            segmentDistance(
              a.xMm - uax * halfA,
              a.yMm - uay * halfA,
              a.xMm + uax * halfA,
              a.yMm + uay * halfA,
              b.xMm - ubx * halfB,
              b.yMm - uby * halfB,
              b.xMm + ubx * halfB,
              b.yMm + uby * halfB,
            ) -
            ra -
            rb;
        }

        if (edge < minActual) minActual = edge;
        if (edge < minSpacingMm - 1e-4) {
          violations.push({
            x: round3((a.xMm + b.xMm) / 2),
            y: round3((a.yMm + b.yMm) / 2),
            id: a.id,
            ref: a.ref,
            net: a.net,
            reason: `同网络(${a.net})焊盘间距 ${edge.toFixed(3)}mm < ${minSpacingMm}mm${edge < 0 ? '(重叠)' : ''} (${a.ref}.${a.pinNumber} ↔ ${b.ref}.${b.pinNumber})`,
            type: 'pad',
            locateType: 'ComponentPad',
            severity: 'warn',
          });
        }
      }
    }
  }

  return attachDescription({
    number: 1,
    code: 'jlc_same_net_pad_spacing',
    item: '同网络焊盘间距',
    actualValue:
      minActual === Infinity
        ? '无同网络同层焊盘对'
        : `最小 ${minActual.toFixed(3)}mm${minActual < 0 ? '(重叠)' : ''}`,
    standardValue: `≥${minSpacingMm}mm(手动设置)`,
    result: violations.length > 0 ? 'error' : 'success',
    ...(violations.length > 0 ? { violations } : {}),
  });
}

// ----------------------------------------------------------------------------
// 4 Calibrated Supplemental Checks from Local JLC-DFM Rule Config
// ----------------------------------------------------------------------------

function runSupplementalJlcDfmChecks(
  scene: Scene,
  layerCount: number,
  outerCopperOz: number,
  innerCopperOz: number,
  pads: PadEntry[],
  vias: ViaEntry[],
  tracks: TrackEntry[],
  pours: ScenePour[],
  calibration: JlcDfmRuleCalibration,
  opts: JlcOrderDfmOptions,
): CheckResult[] {
  const results: CheckResult[] = [];
  const allowVip = opts.allow_via_in_pad === true;
  const freeVippo6L = layerCount >= 6;

  // S1: jlc_via_in_pad (hole_on_pad + calibrated via2pad)
  {
    const violations: ViolationCoord[] = [];
    const via2padDanger = calibration.via2pad.dangerMm;
    const via2padWarn = calibration.via2pad.warnMm;
    let vipCount = 0;
    let via2padCount = 0;

    for (const v of vias) {
      const vr = v.diameterMm / 2;
      const hr = v.holeMm / 2;
      for (const p of pads) {
        if (p.partDnp || p.isDrilled) continue; // Only SMD pads
        if (p.layer !== 1 && p.layer !== 2) continue;
        const pMinX = nmToMm(p.bounds.minXNm);
        const pMinY = nmToMm(p.bounds.minYNm);
        const pMaxX = nmToMm(p.bounds.maxXNm);
        const pMaxY = nmToMm(p.bounds.maxYNm);
        const distToPad = pointToBoxDistanceMm(v.xMm, v.yMm, pMinX, pMinY, pMaxX, pMaxY);

        // Via-in-pad: drill hole overlaps or center sits inside SMD pad
        if (distToPad < hr + 0.01) {
          vipCount++;
          const isThermalEpFootprintVia =
            Boolean(v.fromFootprintRef) &&
            v.fromFootprintRef === p.ref &&
            p.widthMm >= 1.8 &&
            p.heightMm >= 1.8;
          const severity: DfmSeverity = freeVippo6L
            ? 'info'
            : allowVip
              ? 'info'
              : isThermalEpFootprintVia
                ? 'warn'
                : 'blocker';
          const suffix = freeVippo6L
            ? '（6层及以上嘉立创免费树脂塞孔 VIPPO，自动降级 info）'
            : allowVip
              ? '（已显式允许盘中孔，2L/4L 需额外树脂塞孔费用）'
              : isThermalEpFootprintVia
                ? '（封装散热焊盘内过孔，2L/4L 建议塞孔或盖油防漏锡）'
                : '（2L/4L 默认阻断：焊锡易沿过孔流走造成虚焊，请移出焊盘或升 6 层免费盘中孔）';
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            ref: p.ref,
            net: v.net || p.net || undefined,
            reason: `盘中孔：过孔 ${v.id}(Ø${v.holeMm.toFixed(2)}/${v.diameterMm.toFixed(2)}mm) 落在 ${p.ref}.${p.pinNumber} 贴片焊盘上${suffix}`,
            type: 'via',
            locateType: 'Via',
            severity,
            ruleCode: 'jlc_via_in_pad',
          });
          continue;
        }

        // Different-net via-to-pad clearance
        if (v.net && p.net && v.net === p.net) continue;
        const edgeGap = distToPad - vr;
        if (edgeGap < via2padWarn - 1e-4) {
          via2padCount++;
          const sev: DfmSeverity = edgeGap < via2padDanger - 1e-4 ? 'blocker' : 'warn';
          violations.push({
            x: round3(v.xMm),
            y: round3(v.yMm),
            id: v.id,
            ref: p.ref,
            net: v.net || p.net || undefined,
            reason: `异网过孔 ${v.id} 距焊盘 ${p.ref}.${p.pinNumber} 间距 ${Math.max(0, edgeGap).toFixed(3)}mm < ${(sev === 'blocker' ? via2padDanger : via2padWarn).toFixed(3)}mm`,
            type: 'via',
            locateType: 'Via',
            severity: sev,
            ruleCode: 'jlc_via_to_pad_clearance',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 101,
        code: 'jlc_via_in_pad',
        item: '盘中孔与过孔焊盘间距',
        actualValue:
          vipCount === 0 && via2padCount === 0
            ? '无盘中孔及过孔焊盘间距风险'
            : `盘中孔 ${vipCount} 处${via2padCount > 0 ? `, 过孔距焊盘过近 ${via2padCount} 处` : ''}`,
        standardValue: freeVippo6L
          ? `6L+ 免费 VIPPO 盘中孔(info)；异网过孔距焊盘≥${via2padWarn.toFixed(2)}mm`
          : `禁止非塞孔盘中孔；异网过孔距焊盘≥${via2padWarn.toFixed(2)}mm`,
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S2: jlc_acute_angle_and_stub (acute_line + line_stub)
  {
    const violations: ViolationCoord[] = [];
    let acuteBlockerCount = 0;
    let acuteWarnCount = 0;
    let stubCount = 0;

    // Group tracks by (layer, net) and bucket endpoints on 0.025mm grid
    const byLayerNet = new Map<string, TrackEntry[]>();
    for (const t of tracks) {
      const len = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
      if (len < 1e-4) continue;
      const key = `${t.layer}::${t.net}`;
      const list = byLayerNet.get(key);
      if (list) list.push(t);
      else byLayerNet.set(key, [t]);
    }

    const snapKey = (x: number, y: number): string => `${Math.round(x * 40)},${Math.round(y * 40)}`; // 0.025mm

    const isEndpointAnchored = (pt: Point, layer: number, net: string, trackWidthMm: number, selfId: string, peers: TrackEntry[]): boolean => {
      const tol = trackWidthMm / 2 + 0.06;
      // 1. Anchored to a same-net pad (or any pad if net is empty)
      for (const p of pads) {
        if (!padCoversCopperLayer(p.layer, layer)) continue;
        if (net && p.net && p.net !== net) continue;
        const d = pointToBoxDistanceMm(
          pt.x,
          pt.y,
          nmToMm(p.bounds.minXNm),
          nmToMm(p.bounds.minYNm),
          nmToMm(p.bounds.maxXNm),
          nmToMm(p.bounds.maxYNm),
        );
        if (d <= tol) return true;
      }
      // 2. Anchored to a same-net via
      for (const v of vias) {
        if (net && v.net && v.net !== net) continue;
        if (Math.hypot(pt.x - v.xMm, pt.y - v.yMm) <= v.diameterMm / 2 + tol) return true;
      }
      // 3. Anchored to a same-net copper pour on this layer
      for (const pour of pours) {
        if (pour.layer !== layer) continue;
        if (net && pour.net && pour.net !== net) continue;
        const d = pointToBoxDistanceMm(
          pt.x,
          pt.y,
          nmToMm(pour.bounds.minXNm),
          nmToMm(pour.bounds.minYNm),
          nmToMm(pour.bounds.maxXNm),
          nmToMm(pour.bounds.maxYNm),
        );
        if (d <= tol) return true;
      }
      // 4. T-junction onto interior of another same-net track segment
      for (const other of peers) {
        if (other.id === selfId) continue;
        const d = pointToLineSegmentDistance(pt, { x1: other.x1, y1: other.y1, x2: other.x2, y2: other.y2 });
        if (d <= (trackWidthMm + other.widthMm) / 2 + 0.03) return true;
      }
      return false;
    };

    for (const peers of byLayerNet.values()) {
      interface AdjEdge {
        track: TrackEntry;
        vx: number;
        vy: number;
        x: number;
        y: number;
      }
      const vertexMap = new Map<string, AdjEdge[]>();
      const addNode = (x: number, y: number, ox: number, oy: number, track: TrackEntry) => {
        const dx = ox - x;
        const dy = oy - y;
        const len = Math.hypot(dx, dy);
        if (len < 1e-5) return;
        const k = snapKey(x, y);
        const arr = vertexMap.get(k);
        const edge: AdjEdge = { track, vx: dx / len, vy: dy / len, x, y };
        if (arr) arr.push(edge);
        else vertexMap.set(k, [edge]);
      };

      for (const t of peers) {
        addNode(t.x1, t.y1, t.x2, t.y2, t);
        addNode(t.x2, t.y2, t.x1, t.y1, t);
      }

      // Acute angle detection at every shared junction
      for (const edges of vertexMap.values()) {
        if (edges.length < 2) continue;
        for (let i = 0; i < edges.length; i++) {
          for (let j = i + 1; j < edges.length; j++) {
            const a = edges[i];
            const b = edges[j];
            if (a.track.id === b.track.id) continue;
            const dot = Math.max(-1, Math.min(1, a.vx * b.vx + a.vy * b.vy));
            const angleDeg = (Math.acos(dot) * 180) / Math.PI;
            if (angleDeg < 85 && angleDeg > 1) {
              const isSevere = angleDeg < 45;
              if (isSevere) acuteBlockerCount++;
              else acuteWarnCount++;
              violations.push({
                x: round3(a.x),
                y: round3(a.y),
                id: a.track.id,
                net: a.track.net || undefined,
                reason: `锐角拐线 ${angleDeg.toFixed(1)}°${isSevere ? ' (<45° 酸陷阱阻断)' : ' (<85° 建议改 135°/钝角)'}，网络 ${a.track.net || '未命名'}`,
                type: 'line',
                locateType: 'Line',
                severity: isSevere ? 'blocker' : 'warn',
                ruleCode: 'jlc_acute_angle',
              });
            }
          }
        }
      }

      // Dangling track stub detection
      for (const t of peers) {
        const k1 = snapKey(t.x1, t.y1);
        const k2 = snapKey(t.x2, t.y2);
        const deg1 = (vertexMap.get(k1)?.length ?? 0);
        const deg2 = (vertexMap.get(k2)?.length ?? 0);
        const open1 = deg1 <= 1 && !isEndpointAnchored({ x: t.x1, y: t.y1 }, t.layer, t.net, t.widthMm, t.id, peers);
        const open2 = deg2 <= 1 && !isEndpointAnchored({ x: t.x2, y: t.y2 }, t.layer, t.net, t.widthMm, t.id, peers);
        if (open1 || open2) {
          stubCount++;
          const bothFloating = open1 && open2;
          const pt = open1 ? { x: t.x1, y: t.y1 } : { x: t.x2, y: t.y2 };
          const segLen = Math.hypot(t.x2 - t.x1, t.y2 - t.y1);
          violations.push({
            x: round3(pt.x),
            y: round3(pt.y),
            id: t.id,
            net: t.net || undefined,
            reason: bothFloating
              ? `悬空孤立走线段(两端未连接，长 ${segLen.toFixed(2)}mm)，网络 ${t.net || '未命名'}`
              : `裸线头/悬空分支(长 ${segLen.toFixed(2)}mm)，网络 ${t.net || '未命名'}`,
            type: 'line',
            locateType: 'Line',
            severity: bothFloating ? 'blocker' : 'warn',
            ruleCode: 'jlc_track_stub',
          });
        }
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 102,
        code: 'jlc_acute_angle_and_stub',
        item: '锐角拐线与裸线头',
        actualValue:
          acuteBlockerCount + acuteWarnCount + stubCount === 0
            ? '无锐角拐线与裸线头'
            : `锐角(<45°:${acuteBlockerCount}, <85°:${acuteWarnCount}) / 裸线头:${stubCount}`,
        standardValue: '拐角≥85°(严禁<45°酸陷阱)，无悬空裸线头',
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S3: jlc_copper_to_edge (tracks/vias/pads vs board outline polygon & board holes/slots; respects edge connector body overhang)
  {
    const outerPoly =
      scene.boardPolygon && scene.boardPolygon.length >= 3 ? scene.boardPolygon : rectToPolygonNm(scene.board);
    const holePolys: PointNm[][] = [...(scene.boardHoles ?? [])];
    // Include mechanical NPTH cutouts from parts
    for (const part of scene.parts) {
      for (const h of part.holes ?? []) {
        if (h.kind === 'cutout' || h.kind === 'npth' || (h.kind === 'slot' && !h.net)) {
          holePolys.push(rectToPolygonNm(h.bounds));
        }
      }
    }
    const outerEdges = buildLoopEdgesMm(outerPoly);
    const holeEdgeSets = holePolys.map((poly) => ({ poly, edges: buildLoopEdgesMm(poly) }));

    const lineDanger = Math.max(0.15, calibration.line2edge.dangerMm);
    const lineWarn = Math.max(0.2, calibration.line2edge.warnMm);
    const padDanger = Math.max(0.2, calibration.pad2edge.dangerMm); // Copper pad clearance >= 0.20mm
    const padWarn = Math.max(0.3, calibration.pad2edge.warnMm);
    const viaDanger = 0.25;
    const viaWarn = 0.35;

    const violations: ViolationCoord[] = [];
    let minCopperEdge = Infinity;

    // Tracks vs outer outline & board holes
    for (const t of tracks) {
      const seg: LineSegment = { x1: t.x1, y1: t.y1, x2: t.x2, y2: t.y2 };
      const outA = !pointInOrOnPolygonNm({ xNm: Math.round(t.x1 * NM_PER_MM), yNm: Math.round(t.y1 * NM_PER_MM) }, outerPoly);
      const outB = !pointInOrOnPolygonNm({ xNm: Math.round(t.x2 * NM_PER_MM), yNm: Math.round(t.y2 * NM_PER_MM) }, outerPoly);
      let minD = outA || outB ? 0 : minSegmentToEdgesDistanceMm(seg, outerEdges) - t.widthMm / 2;
      for (const h of holeEdgeSets) {
        const dHole = minSegmentToEdgesDistanceMm(seg, h.edges) - t.widthMm / 2;
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < lineWarn - 1e-4) {
        const sev: DfmSeverity = minD < lineDanger - 1e-4 ? 'blocker' : 'warn';
        violations.push({
          x: round3((t.x1 + t.x2) / 2),
          y: round3((t.y1 + t.y2) / 2),
          id: t.id,
          net: t.net || undefined,
          reason: `走线(${t.net || t.id}) 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(sev === 'blocker' ? lineDanger : lineWarn).toFixed(2)}mm`,
          type: 'line',
          locateType: 'Line',
          severity: sev,
          ruleCode: 'jlc_line_to_edge',
        });
      }
    }

    // Vias vs outer outline & board holes
    for (const v of vias) {
      const pt: Point = { x: v.xMm, y: v.yMm };
      const insideOuter = pointInOrOnPolygonNm(
        { xNm: Math.round(v.xMm * NM_PER_MM), yNm: Math.round(v.yMm * NM_PER_MM) },
        outerPoly,
      );
      let minD = insideOuter ? minPointToEdgesDistanceMm(pt, outerEdges) - v.diameterMm / 2 : -1;
      for (const h of holeEdgeSets) {
        const dHole = minPointToEdgesDistanceMm(pt, h.edges) - v.diameterMm / 2;
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < viaWarn - 1e-4) {
        const sev: DfmSeverity = minD < viaDanger - 1e-4 ? 'blocker' : 'warn';
        violations.push({
          x: round3(v.xMm),
          y: round3(v.yMm),
          id: v.id,
          net: v.net || undefined,
          ref: v.fromFootprintRef,
          reason: `过孔(${v.net || v.id}) 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(sev === 'blocker' ? viaDanger : viaWarn).toFixed(2)}mm`,
          type: 'via',
          locateType: 'Via',
          severity: sev,
          ruleCode: 'jlc_via_to_edge',
        });
      }
    }

    // Pads vs outer outline & board holes (board-edge connector body overhang is allowed,
    // while copper pad edge clearance is still strictly checked >= 0.20mm!)
    for (const p of pads) {
      if (p.partDnp) continue;
      // Ignore pure non-metallized mechanical mounting peg holes
      if (p.isDrilled && !p.metallized && !p.net) continue;
      const corners: PointNm[] = [
        { xNm: p.bounds.minXNm, yNm: p.bounds.minYNm },
        { xNm: p.bounds.maxXNm, yNm: p.bounds.minYNm },
        { xNm: p.bounds.maxXNm, yNm: p.bounds.maxYNm },
        { xNm: p.bounds.minXNm, yNm: p.bounds.maxYNm },
      ];
      const allInside = corners.every((c) => pointInOrOnPolygonNm(c, outerPoly));
      let minD = allInside ? minBoxToEdgesDistanceMm(p.bounds, outerEdges) : -0.01;
      for (const h of holeEdgeSets) {
        // Don't flag a component's own internal NPTH peg against its own pads unless overlapping
        const dHole = minBoxToEdgesDistanceMm(p.bounds, h.edges);
        if (dHole < minD) minD = dHole;
      }
      if (minD < minCopperEdge) minCopperEdge = minD;
      if (minD < padWarn - 1e-4) {
        const isBlocker = minD < padDanger - 1e-4;
        // Board-edge connector copper pad is checked strictly at >= 0.20mm (no spurious warn between 0.20 and 0.30mm)
        if (!isBlocker && p.partIsEdgeConnector) continue;
        violations.push({
          x: round3(p.xMm),
          y: round3(p.yMm),
          id: p.id,
          ref: p.ref,
          net: p.net || undefined,
          reason: `焊盘 ${p.ref}.${p.pinNumber}${p.partIsEdgeConnector ? '(板边连接器铜焊盘)' : ''} 距板边/槽孔 ${Math.max(0, minD).toFixed(3)}mm < ${(isBlocker ? padDanger : padWarn).toFixed(2)}mm`,
          type: 'pad',
          locateType: 'ComponentPad',
          severity: isBlocker ? 'blocker' : 'warn',
          ruleCode: 'jlc_pad_to_edge',
        });
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 103,
        code: 'jlc_copper_to_edge',
        item: '铜皮距板边与槽孔',
        actualValue:
          minCopperEdge === Infinity
            ? '无板内铜皮'
            : `最小铜皮距板边 ${Math.max(0, minCopperEdge).toFixed(3)}mm`,
        standardValue: `走线≥${lineDanger.toFixed(2)}mm, 焊盘≥${padDanger.toFixed(2)}mm, 过孔≥${viaDanger.toFixed(2)}mm (允许板边连接器外壳探出)`,
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  // S4: jlc_assembly_and_ipc2152 (same-side body collision, assembly_clearances, assembly_sides, IPC-2152 power-rail neck width)
  {
    const violations: ViolationCoord[] = [];
    const activeParts = scene.parts.filter((p) => p.addIntoBom !== false);
    const bodyCollisionDangerMm = 0.15;
    const bodyCollisionWarnMm = Math.max(0.2, calibration.comp2comp.dangerMm);
    const c2cDangerRatio = calibration.c2c_size_ratio.danger;

    // 4a. Same-side component body collision (<0.15mm blocker, <0.20mm / c2c_size ratio warn)
    for (let i = 0; i < activeParts.length; i++) {
      const a = activeParts[i];
      const aw = nmToMm(a.bounds.maxXNm - a.bounds.minXNm);
      const ah = nmToMm(a.bounds.maxYNm - a.bounds.minYNm);
      for (let j = i + 1; j < activeParts.length; j++) {
        const b = activeParts[j];
        if (a.layer !== b.layer) continue;
        const gap = boxToBoxGapMm(a.bounds, b.bounds);
        const bw = nmToMm(b.bounds.maxXNm - b.bounds.minXNm);
        const bh = nmToMm(b.bounds.maxYNm - b.bounds.minYNm);
        const maxRefSpan = Math.max(aw, ah, bw, bh, 1);
        const inflationRatio = gap / maxRefSpan;
        if (gap < bodyCollisionDangerMm - 1e-4) {
          violations.push({
            x: round3(nmToMm((a.xNm + b.xNm) / 2)),
            y: round3(nmToMm((a.yNm + b.yNm) / 2)),
            id: `${a.id}:${b.id}`,
            ref: a.ref,
            reason: `同面器件体碰撞：${a.ref} ↔ ${b.ref} 间距 ${gap.toFixed(3)}mm < ${bodyCollisionDangerMm}mm${gap < 0 ? '(重叠)' : ''}`,
            type: 'component',
            locateType: 'Component',
            severity: 'blocker',
            ruleCode: 'jlc_body_collision',
          });
        } else if (gap < bodyCollisionWarnMm - 1e-4 && inflationRatio < c2cDangerRatio) {
          violations.push({
            x: round3(nmToMm((a.xNm + b.xNm) / 2)),
            y: round3(nmToMm((a.yNm + b.yNm) / 2)),
            id: `${a.id}:${b.id}`,
            ref: a.ref,
            reason: `器件间距偏小(c2c_size)：${a.ref} ↔ ${b.ref} 间距 ${gap.toFixed(3)}mm < ${bodyCollisionWarnMm.toFixed(2)}mm`,
            type: 'component',
            locateType: 'Component',
            severity: 'warn',
            ruleCode: 'jlc_body_collision',
          });
        }
      }
    }

    // 4b. pcb-constraints.yaml `assembly_clearances`
    const mergedAssembly: Array<{ ref: string; edges: number[] }> = [
      ...(scene.assembly ?? []),
      ...(opts.constraints?.assembly_clearances ?? []).map((a) => ({ ref: a.ref, edges: [...a.edges_mm] })),
    ];
    if (mergedAssembly.length > 0) {
      const asmHolder = { assembly: mergedAssembly };
      for (const part of activeParts) {
        const zone = assemblyZone(asmHolder, part);
        if (!zone) continue;
        for (const other of activeParts) {
          if (other === part || other.layer !== part.layer) continue;
          const gap = boxToBoxGapMm(zone.bounds, other.bounds);
          if (gap < -1e-4) {
            violations.push({
              x: round3(nmToMm(other.xNm)),
              y: round3(nmToMm(other.yNm)),
              id: other.id,
              ref: other.ref,
              reason: `器件 ${other.ref} 侵入 ${part.ref} 已登记的装配留空区(侵入 ${Math.abs(gap).toFixed(2)}mm)`,
              type: 'component',
              locateType: 'Component',
              severity: 'blocker',
              ruleCode: 'jlc_assembly_clearance',
            });
          }
        }
      }
    }

    // 4c. pcb-constraints.yaml `assembly_sides === 'single_top'`
    if (opts.constraints?.assembly_sides === 'single_top') {
      for (const part of activeParts) {
        if (part.layer === 2) {
          violations.push({
            x: round3(nmToMm(part.xNm)),
            y: round3(nmToMm(part.yNm)),
            id: part.id,
            ref: part.ref,
            reason: `器件 ${part.ref} 位于背面(Bottom)，违反 pcb-constraints.yaml assembly_sides="single_top" 单面贴片约束`,
            type: 'component',
            locateType: 'Component',
            severity: 'blocker',
            ruleCode: 'jlc_assembly_single_top',
          });
        }
      }
    }

    // 4d. IPC-2152 power-rail neck-width check from pcb-brief.yaml & pcb-constraints.yaml
    const powerNetReq = new Map<string, { currentMa?: number; ruleWidthMm?: number; label: string }>();
    for (const n of opts.brief?.nets ?? []) {
      const key = n.name.trim().toUpperCase();
      if (!key) continue;
      if (n.current_ma || n.trace_width_mm || n.signal_class === 'power_rail') {
        const prev = powerNetReq.get(key);
        powerNetReq.set(key, {
          currentMa: Math.max(prev?.currentMa ?? 0, n.current_ma ?? 0) || undefined,
          ruleWidthMm: Math.max(prev?.ruleWidthMm ?? 0, n.trace_width_mm ?? 0) || undefined,
          label: n.name,
        });
      }
    }
    for (const r of opts.constraints?.net_rules ?? []) {
      const key = r.net.trim().toUpperCase();
      if (!key || !r.width_mm) continue;
      const prev = powerNetReq.get(key);
      powerNetReq.set(key, {
        currentMa: prev?.currentMa,
        ruleWidthMm: Math.max(prev?.ruleWidthMm ?? 0, r.width_mm),
        label: prev?.label ?? r.net,
      });
    }

    const tempRiseC = opts.ambient_temp_rise_c ?? 10;
    for (const [netKey, req] of powerNetReq.entries()) {
      const netTracks = tracks.filter((t) => t.net.trim().toUpperCase() === netKey);
      if (netTracks.length === 0) continue;
      // Find narrowest track segment on this power/constrained net
      let worstTrack: TrackEntry | null = null;
      let worstRequired = 0;
      for (const t of netTracks) {
        const isInternal = t.layer >= 15;
        const oz = isInternal ? innerCopperOz : outerCopperOz;
        const ipcWidth = req.currentMa ? ipc2152MinTraceWidthMm(req.currentMa, oz, isInternal, tempRiseC) : 0;
        const required = Math.max(req.ruleWidthMm ?? 0, ipcWidth);
        if (required <= 0) continue;
        if (t.widthMm < required - 0.005) {
          if (!worstTrack || t.widthMm / required < worstTrack.widthMm / Math.max(worstRequired, 1e-6)) {
            worstTrack = t;
            worstRequired = required;
          }
        }
      }
      if (worstTrack && worstRequired > 0) {
        const ratio = worstTrack.widthMm / worstRequired;
        const sev: DfmSeverity = ratio < 0.85 ? 'blocker' : 'warn';
        const currStr = req.currentMa ? `${req.currentMa}mA IPC-2152(ΔT=${tempRiseC}°C)` : 'net_rules';
        violations.push({
          x: round3((worstTrack.x1 + worstTrack.x2) / 2),
          y: round3((worstTrack.y1 + worstTrack.y2) / 2),
          id: worstTrack.id,
          net: req.label,
          reason: `电源/载流网络 ${req.label} 颈缩线宽 ${worstTrack.widthMm.toFixed(3)}mm < 要求 ${worstRequired.toFixed(3)}mm (${currStr})`,
          type: 'line',
          locateType: 'Line',
          severity: sev,
          ruleCode: 'jlc_ipc2152_neck_width',
        });
      }
    }

    const hasBlocker = violations.some((v) => v.severity === 'blocker');
    const hasWarn = violations.some((v) => v.severity === 'warn');
    results.push(
      attachDescription({
        number: 104,
        code: 'jlc_assembly_and_ipc2152',
        item: '装配碰撞与IPC2152载流',
        actualValue:
          violations.length === 0
            ? '装配间距、单面约束与电源载流线宽均满足要求'
            : `检出 ${violations.length} 处装配/载流异常`,
        standardValue: '同面器件间距≥0.15mm，满足装配留空/单面约束与 IPC-2152 载流线宽',
        result: hasBlocker ? 'error' : hasWarn ? 'warning' : 'success',
        ...(violations.length > 0 ? { violations } : {}),
      }),
    );
  }

  return results;
}

/**
 * Pure, deterministic, zero-GUI-dialog evaluator running all 18 official JLCPCB PCB DFM checks,
 * 7 official SMT DFM checks (when `include_smt !== false`), optional same-net pad spacing check,
 * and 4 JLC-DFM calibrated supplemental checks directly on a `Scene` snapshot.
 */
export function evaluateJlcOrderDfmOnScene(
  scene: Scene,
  options: JlcOrderDfmOptions = {},
): JlcOrderDfmEvaluation {
  const timestamp = Date.now();
  const material = normalizeJlcMaterialName(options.material);
  const standard = JLC_MATERIAL_STANDARDS[material];
  const layerCount = inferCopperLayerCount(scene, options.layer_count_override);
  const boardWidthMm = round3(nmToMm(Math.max(0, scene.board.maxXNm - scene.board.minXNm)));
  const boardHeightMm = round3(nmToMm(Math.max(0, scene.board.maxYNm - scene.board.minYNm)));
  const boardThicknessMm =
    typeof options.board_thickness_mm === 'number' && Number.isFinite(options.board_thickness_mm) && options.board_thickness_mm > 0
      ? options.board_thickness_mm
      : 1.6;
  const outerCopperOz =
    typeof options.outer_copper_oz === 'number' && Number.isFinite(options.outer_copper_oz) && options.outer_copper_oz > 0
      ? options.outer_copper_oz
      : (options.liveMetadata?.outerCopperOz ?? 1);
  const innerCopperOz =
    typeof options.inner_copper_oz === 'number' && Number.isFinite(options.inner_copper_oz) && options.inner_copper_oz > 0
      ? options.inner_copper_oz
      : (options.liveMetadata?.innerCopperOz ?? 0.5);

  const calibration = loadJlcDfmRuleCalibration({
    jlcDfmRulePath: options.jlcDfmRulePath,
    jlcDfmDir: options.jlcDfmDir,
  });

  const explicitEdgeRefs = new Set((options.edge_connector_refs ?? []).map((r) => r.trim().toUpperCase()));
  const pads = extractScenePads(scene, explicitEdgeRefs);
  const vias = extractSceneVias(scene, options.liveMetadata);
  const tracks = extractSceneTracks(scene);
  const pours = extractScenePours(scene);

  const pcbChecks = run18PcbChecks(
    scene,
    material,
    standard,
    layerCount,
    boardWidthMm,
    boardHeightMm,
    boardThicknessMm,
    outerCopperOz,
    innerCopperOz,
    pads,
    vias,
    tracks,
    calibration,
    options.liveMetadata,
  );

  const pcbErrors = pcbChecks.filter((r) => r.result === 'error').length;
  const pcbWarns = pcbChecks.filter((r) => r.result === 'warning').length;
  const pcbResult: PcbDfmResult = {
    timestamp,
    results: pcbChecks,
    passed: pcbErrors === 0,
    errorCount: pcbErrors,
    warningCount: pcbWarns,
  };

  let smtResult: SmtDfmResult | undefined;
  const includeSmt = options.include_smt !== false;
  const smtStdKey: SmtStandard = options.smt_standard === 'standard' ? 'standard' : 'economy';
  if (includeSmt) {
    const smtChecks = run7SmtChecks(
      scene,
      smtStdKey,
      layerCount,
      boardWidthMm,
      boardHeightMm,
      boardThicknessMm,
      pads,
    );
    const smtErrors = smtChecks.filter((r) => r.result === 'error').length;
    const smtWarns = smtChecks.filter((r) => r.result === 'warning').length;
    smtResult = {
      timestamp,
      standard: smtStdKey,
      results: smtChecks,
      passed: smtErrors === 0,
      errorCount: smtErrors,
      warningCount: smtWarns,
    };
  }

  let sameNetPadResult: CheckResult | undefined;
  if (
    typeof options.check_same_net_pad_spacing_mm === 'number' &&
    Number.isFinite(options.check_same_net_pad_spacing_mm) &&
    options.check_same_net_pad_spacing_mm > 0
  ) {
    sameNetPadResult = runSameNetPadSpacingCheck(pads, options.check_same_net_pad_spacing_mm);
  }

  const supplementalResults = runSupplementalJlcDfmChecks(
    scene,
    layerCount,
    outerCopperOz,
    innerCopperOz,
    pads,
    vias,
    tracks,
    pours,
    calibration,
    options,
  );

  return {
    timestamp,
    material,
    layerCount,
    boardSizeMm: { width: boardWidthMm, height: boardHeightMm },
    boardThicknessMm,
    outerCopperOz,
    innerCopperOz,
    ...(includeSmt ? { smtStandard: smtStdKey } : {}),
    calibration,
    pcbResult,
    ...(smtResult ? { smtResult } : {}),
    ...(sameNetPadResult ? { sameNetPadResult } : {}),
    supplementalResults,
  };
}

/** Alias matching specification contract naming. */
export const evaluateJlcOrderDfmFromScene = evaluateJlcOrderDfmOnScene;

// ============================================================================
// 7. Headless Live EasyEDA Pro Read-Only Probe Script Generator
// ============================================================================

/**
 * Generates a zero-dialog, strictly read-only EasyEDA Pro CLI invoke script body that:
 * 1) Probes official native `eda.pcb_Dfm.getDfmAvailability()` and, if available, runs `checkDfm()`.
 * 2) Collects lightweight read-only silkscreen text font metrics & blind-via IDs to enrich L2 checks.
 *
 * Compatible with `pcbPatchService.runCliScript({ readOnly: true })` (uses only `get*`/`check*`/`getState_*`
 * methods and dot-property access, with zero global/host references).
 */
export function buildHeadlessJlcOrderDfmScript(opts?: {
  probeNativeDfm?: boolean;
  collectLiveMetadata?: boolean;
}): string {
  const probeNative = opts?.probeNativeDfm !== false;
  const collectMeta = opts?.collectLiveMetadata !== false;
  return `
const out = {
  nativeDfm: { available: false, buildType: 'unknown', reason: 'not_probed', checked: false, issues: [] },
  liveMetadata: { silkTexts: [], blindViaIds: [], buriedViaIds: [] },
};

if (${probeNative ? 'true' : 'false'}) {
  try {
    const dfmNs = eda.pcb_Dfm;
    if (!dfmNs || typeof dfmNs.getDfmAvailability !== 'function') {
      out.nativeDfm = {
        available: false,
        buildType: 'public_without_pcb_dfm',
        reason: 'eda.pcb_Dfm.getDfmAvailability is not exposed in this EasyEDA Pro build',
        checked: false,
        issues: [],
      };
    } else {
      const avail = await dfmNs.getDfmAvailability();
      const isAvail = Boolean(avail && (avail === true || avail.available === true || avail.isAvailable === true));
      const buildType = String((avail && (avail.buildType || avail.edition || avail.channel)) || (isAvail ? 'native_dfm_enabled' : 'public'));
      const reason = String((avail && (avail.reason || avail.message)) || (isAvail ? 'available' : 'unavailable_in_current_build'));
      out.nativeDfm = { available: isAvail, buildType, reason, checked: false, issues: [] };
      if (isAvail && typeof dfmNs.checkDfm === 'function') {
        try {
          const rawCheck = await dfmNs.checkDfm();
          out.nativeDfm.checked = true;
          if (Array.isArray(rawCheck)) {
            out.nativeDfm.issues = rawCheck.slice(0, 200);
          } else if (rawCheck && typeof rawCheck === 'object') {
            const list = rawCheck.issues || rawCheck.items || rawCheck.violations || rawCheck.results || [];
            out.nativeDfm.issues = Array.isArray(list) ? list.slice(0, 200) : [];
          }
        } catch (checkErr) {
          out.nativeDfm.reason = 'checkDfm_error: ' + String(checkErr && checkErr.message ? checkErr.message : checkErr);
        }
      }
    }
  } catch (probeErr) {
    out.nativeDfm = {
      available: false,
      buildType: 'probe_error',
      reason: String(probeErr && probeErr.message ? probeErr.message : probeErr),
      checked: false,
      issues: [],
    };
  }
}

if (${collectMeta ? 'true' : 'false'}) {
  const milToMm = (m) => Number(m) * 0.0254;
  try {
    const texts = [];
    if (eda.pcb_PrimitiveString && typeof eda.pcb_PrimitiveString.getAll === 'function') {
      const strings = (await eda.pcb_PrimitiveString.getAll()) || [];
      for (const s of strings) {
        const fsMil = Number(s.getState_FontSize ? s.getState_FontSize() : 0) || 0;
        const lwMil = Number(s.getState_LineWidth ? s.getState_LineWidth() : 0) || 0;
        if (fsMil <= 0) continue;
        texts.push({
          id: String(s.getState_PrimitiveId ? s.getState_PrimitiveId() : ''),
          xMm: milToMm(s.getState_X ? s.getState_X() : 0),
          yMm: milToMm(s.getState_Y ? s.getState_Y() : 0),
          fontSizeMm: milToMm(fsMil),
          lineWidthMm: milToMm(lwMil),
          text: String(s.getState_Text ? s.getState_Text() : '').slice(0, 32),
        });
        if (texts.length >= 400) break;
      }
    }
    if (eda.pcb_PrimitiveAttribute && typeof eda.pcb_PrimitiveAttribute.getAll === 'function') {
      const attrs = (await eda.pcb_PrimitiveAttribute.getAll()) || [];
      for (const a of attrs) {
        const key = String(a.getState_Key ? a.getState_Key() : '');
        if (key !== 'Designator') continue;
        const fsMil = Number(a.getState_FontSize ? a.getState_FontSize() : 0) || 0;
        const lwMil = Number(a.getState_LineWidth ? a.getState_LineWidth() : 0) || 0;
        if (fsMil <= 0) continue;
        texts.push({
          id: String(a.getState_PrimitiveId ? a.getState_PrimitiveId() : ''),
          xMm: milToMm(a.getState_X ? a.getState_X() : 0),
          yMm: milToMm(a.getState_Y ? a.getState_Y() : 0),
          fontSizeMm: milToMm(fsMil),
          lineWidthMm: milToMm(lwMil),
          text: String(a.getState_Value ? a.getState_Value() : '').slice(0, 32),
        });
        if (texts.length >= 600) break;
      }
    }
    out.liveMetadata.silkTexts = texts;
  } catch {}
  try {
    if (eda.pcb_PrimitiveVia && typeof eda.pcb_PrimitiveVia.getAll === 'function') {
      const vias = (await eda.pcb_PrimitiveVia.getAll()) || [];
      for (const v of vias) {
        const vt = v.getState_ViaType ? Number(v.getState_ViaType()) : 0;
        const bRule = v.getState_DesignRuleBlindViaName ? v.getState_DesignRuleBlindViaName() : null;
        if (vt === 1 || bRule) {
          const id = String(v.getState_PrimitiveId ? v.getState_PrimitiveId() : '');
          if (id) out.liveMetadata.blindViaIds.push(id);
        }
      }
    }
  } catch {}
}

return out;
`.trim();
}
