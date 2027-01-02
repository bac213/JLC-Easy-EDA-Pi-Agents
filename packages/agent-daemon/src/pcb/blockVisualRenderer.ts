/**
 * Semantic Multimodal Color-Block PNG Renderer (`blockVisualRenderer.ts`).
 *
 * Replaces BPE-fragile ASCII grids with crisp, high-contrast `@napi-rs/canvas` PNGs
 * engineered specifically for multimodal Vision Encoders (ViT) AND human clarity:
 * - Zero vertical column drift: true 2D millimeter projection with top/left mm rulers.
 * - Bold white-halo component designators (`U1`, `C1`, `R1`) readable by VLM OCR.
 * - NO GND spiderweb: GND pads carry a dark charcoal ground marker instead of cluttering lines.
 * - High-contrast discrete functional net colors (8 well-separated semantic hues, never close HSV shades)
 *   paired with solid/dashed line styles + crisp white-pill numbered net badges (`1`, `2`, `3`) + legend.
 * - Fluorescent magenta `#FF006E` alert highlights for collisions and `Micro-Judge` defects.
 * - Macro view paints ONLY true compound `collisionRects[]` (never fake AABBs) and bundles
 *   inter-block nets into clean weighted arrows with net counts (`×4`).
 */
import type { BoundsNm } from './padBounds.js';
import {
  checkNonRectInsideBoard,
  computeNonRectPairOverlapMtv,
  type BlockJudgeAlert,
  type BlockRectMm,
  type ModuleBlock,
  type ModuleBlockVariant,
  type PlacedModuleBlock,
} from './moduleBlock.js';
import {
  aabbToObbMm,
  computeObbPairCollisionMtvMm,
  isNonCardinalAngleDeg,
  normalizeAngleDeg,
  normalizeRefKey,
  transformPartSubObbMm,
  type ObbMm,
} from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import type { Body, Scene } from './scene.js';
import type { RegionReworkVisualPayload } from './regionRework.js';

export interface ColorBlockRenderResult {
  pngBase64: string;
  widthPx: number;
  heightPx: number;
  netLegend: Array<{ id: number; net: string; category: string; color: string }>;
  renderedLayers?: number[];
  renderMode?: 'split' | 'single_layer' | 'all';
  blockLegend?: Array<{
    blockId: string;
    color: string;
    rot: number;
    fillRatio: number;
    aabbMm: string;
    sideTag?: 'T' | 'B' | 'T+B';
  }>;
  collisionLegend?: Array<{
    id: string;
    blockA: string;
    blockB: string;
    layer: 'top' | 'bottom' | 'both';
    overlapMm: string;
  }>;
  powerRailsSummary?: string;
}

export interface CopperLayerStyleMeta {
  layerId: number;
  code: string;
  title: string;
  shortTitle: string;
  accent: string;
  color: string;
  mutedColor: string;
  dash: number[];
  coreColor: string | null;
  isInner: boolean;
}

const COPPER_LAYER_TABLE: Record<number, CopperLayerStyleMeta> = {
  1: {
    layerId: 1,
    code: 'L1',
    title: 'TOP (L1 · Active)',
    shortTitle: 'TOP (L1)',
    accent: '#1D4ED8',
    color: '#DC2626',
    mutedColor: 'rgba(100,116,139,0.45)',
    dash: [],
    coreColor: null,
    isInner: false,
  },
  2: {
    layerId: 2,
    code: 'L2',
    title: 'BOTTOM (L2 · Thru-View)',
    shortTitle: 'BOTTOM (L2)',
    accent: '#7E22CE',
    color: '#2563EB',
    mutedColor: 'rgba(99,102,241,0.42)',
    dash: [4, 4],
    coreColor: '#FFFFFF',
    isInner: false,
  },
  15: {
    layerId: 15,
    code: 'L15',
    title: 'INNER1 (L15 · Mid)',
    shortTitle: 'INNER1 (L15)',
    accent: '#B45309',
    color: '#D97706',
    mutedColor: 'rgba(217,119,6,0.42)',
    dash: [7, 2.5, 2, 2.5],
    coreColor: '#FEF08A',
    isInner: true,
  },
  16: {
    layerId: 16,
    code: 'L16',
    title: 'INNER2 (L16 · Mid)',
    shortTitle: 'INNER2 (L16)',
    accent: '#047857',
    color: '#059669',
    mutedColor: 'rgba(5,150,105,0.42)',
    dash: [7, 2.5, 2, 2.5, 2, 2.5],
    coreColor: '#A7F3D0',
    isInner: true,
  },
  17: {
    layerId: 17,
    code: 'L17',
    title: 'INNER3 (L17 · Mid)',
    shortTitle: 'INNER3 (L17)',
    accent: '#6D28D9',
    color: '#7C3AED',
    mutedColor: 'rgba(124,58,237,0.42)',
    dash: [5, 3],
    coreColor: '#E9D5FF',
    isInner: true,
  },
  18: {
    layerId: 18,
    code: 'L18',
    title: 'INNER4 (L18 · Mid)',
    shortTitle: 'INNER4 (L18)',
    accent: '#0E7490',
    color: '#0891B2',
    mutedColor: 'rgba(8,145,178,0.42)',
    dash: [5, 3],
    coreColor: '#CFFAFE',
    isInner: true,
  },
  19: {
    layerId: 19,
    code: 'L19',
    title: 'INNER5 (L19 · Mid)',
    shortTitle: 'INNER5 (L19)',
    accent: '#BE185D',
    color: '#DB2777',
    mutedColor: 'rgba(219,39,119,0.42)',
    dash: [3, 3],
    coreColor: '#FCE7F3',
    isInner: true,
  },
  20: {
    layerId: 20,
    code: 'L20',
    title: 'INNER6 (L20 · Mid)',
    shortTitle: 'INNER6 (L20)',
    accent: '#4D7C0F',
    color: '#65A30D',
    mutedColor: 'rgba(101,163,13,0.42)',
    dash: [3, 3],
    coreColor: '#ECFCCB',
    isInner: true,
  },
};

export function getCopperLayerMeta(layerId: number): CopperLayerStyleMeta {
  const known = COPPER_LAYER_TABLE[layerId];
  if (known) return known;
  const idx = layerId >= 15 ? layerId - 14 : layerId;
  return {
    layerId,
    code: `L${layerId}`,
    title: `INNER${idx} (L${layerId} · Mid)`,
    shortTitle: `INNER${idx} (L${layerId})`,
    accent: '#475569',
    color: '#0284C7',
    mutedColor: 'rgba(71,85,105,0.42)',
    dash: [6, 3],
    coreColor: '#E2E8F0',
    isInner: layerId >= 15,
  };
}

/**
 * Parse a user/tool `render_layer` filter into a concrete EasyEDA Pro copper layer ID (`1 | 2 | 15..44`),
 * or `null` when default split-panel / all-layer rendering is requested.
 */
export function parseRenderLayerFilter(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    if (raw === 1 || raw === 2 || (raw >= 15 && raw <= 44)) return raw;
    return null;
  }
  const s = String(raw).trim().toLowerCase();
  if (!s || s === 'all' || s === 'split' || s === 'auto' || s === 'multi') return null;
  if (s === 'top' || s === 't' || s === 'l1' || s === '1' || s === 'top layer') return 1;
  if (s === 'bottom' || s === 'bot' || s === 'b' || s === 'l2' || s === '2' || s === 'bottom layer') return 2;
  const innerM = /^(?:inner|in|mid|midlayer|internal)[_\-\s]?(\d+)$/.exec(s);
  if (innerM) {
    const n = Number(innerM[1]);
    if (Number.isInteger(n) && n >= 1 && n <= 30) return 14 + n;
  }
  const lM = /^l?(\d+)$/.exec(s);
  if (lM) {
    const n = Number(lM[1]);
    if (n === 1 || n === 2 || (n >= 15 && n <= 44)) return n;
  }
  return null;
}

/** Sort copper layers in physical PCB stackup order: Top(1), Inner1..N(15..44), Bottom(2). */
export function sortCopperLayersStackup(layers: Iterable<number>): number[] {
  const uniq = [...new Set(layers)].filter((l) => l === 1 || l === 2 || (l >= 15 && l <= 44));
  const rank = (l: number) => (l === 1 ? 0 : l === 2 ? 10_000 : l);
  return uniq.sort((a, b) => rank(a) - rank(b));
}

function buildSplitPanelGrid(args: {
  layers: number[];
  singleMode: boolean;
  topOffsetPx: number;
  singlePlotH: number;
  rowPlotH: number;
  colGapPx?: number;
  rowGapPx?: number;
  leftMarginPx?: number;
  rightMarginPx?: number;
}): {
  widthPx: number;
  totalPlotsH: number;
  panels: Array<{
    layerId: number | null;
    mode: 'all' | 'layer';
    plotLeft: number;
    plotTop: number;
    plotW: number;
    plotH: number;
    title: string;
    accent: string;
  }>;
} {
  const leftM = args.leftMarginPx ?? 56;
  const rightM = args.rightMarginPx ?? 24;
  const colGap = args.colGapPx ?? 64;
  const rowGap = args.rowGapPx ?? 54;
  if (args.layers.length <= 1) {
    const widthPx = 960;
    const lid = args.layers[0] ?? null;
    const meta = lid !== null ? getCopperLayerMeta(lid) : null;
    return {
      widthPx,
      totalPlotsH: args.singlePlotH,
      panels: [
        {
          layerId: args.singleMode ? lid : lid,
          mode: lid !== null ? 'layer' : 'all',
          plotLeft: leftM,
          plotTop: args.topOffsetPx,
          plotW: widthPx - leftM - rightM,
          plotH: args.singlePlotH,
          title: meta ? meta.title : 'ALL LAYERS',
          accent: meta ? meta.accent : '#1D4ED8',
        },
      ],
    };
  }
  const widthPx = 1440;
  const cols = 2;
  const panelW = Math.floor((widthPx - leftM - rightM - colGap) / cols);
  const rows = Math.ceil(args.layers.length / cols);
  const plotH = rows === 1 ? args.singlePlotH : args.rowPlotH;
  const panels = args.layers.map((lid, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    const meta = getCopperLayerMeta(lid);
    return {
      layerId: lid,
      mode: 'layer' as const,
      plotLeft: leftM + c * (panelW + colGap),
      plotTop: args.topOffsetPx + r * (plotH + rowGap),
      plotW: panelW,
      plotH,
      title: meta.title,
      accent: meta.accent,
    };
  });
  const totalPlotsH = rows * plotH + Math.max(0, rows - 1) * rowGap;
  return { widthPx, totalPlotsH, panels };
}

const GND_RE = /^(gnd|agnd|dgnd|pgnd|vss|avss|dvss|gnd\d*|0v|earth|chassis)$/i;
const PWR_RE = /^([+-]?\d+(\.\d+)?v\d*|[+-]?\dv\d+|vcc|vdd|vee|vdda|vddd|avee|dvee|vbus|vin|vout|vbat|vsys|avdd|dvdd|pwr|3v3|5v|12v|1v8|2v5)/i;
const CLK_DIFF_RE = /(clk|clock|xtal|osc|mclk|bclk|sclk|lrclk|hse|lse|xin|xout|usb_d[pm]|d[+-]$|dp$|dm$|tx[pn]$|rx[pn]$|can[hl]$|lvds|diff)/i;
const BUS_RE = /(spi|i2c|uart|sda|scl|mosi|miso|txd|rxd|swdio|swclk|jtag|sdio|qspi|i2s|csn?|nss)/i;
const ANA_RF_RE = /(vref|adc|dac|ain|aout|ana|analog|rf|ant|mic|aud|spk|opamp|sense|if_|lo_)/i;

type NetCategory = 'power' | 'clock_diff' | 'bus' | 'analog_rf' | 'io';

const NET_CATEGORY_STYLE: Record<NetCategory, { color: string; label: string; priority: number }> = {
  power: { color: '#D32F2F', label: 'PWR', priority: 5 },
  clock_diff: { color: '#1565C0', label: 'CLK/DIFF', priority: 4 },
  analog_rf: { color: '#8E24AA', label: 'ANA/RF', priority: 3 },
  bus: { color: '#00838F', label: 'BUS', priority: 2 },
  io: { color: '#EF6C00', label: 'IO', priority: 1 },
};

const BLOCK_PALETTE: ReadonlyArray<{ fill: string; stroke: string; badge: string }> = [
  { fill: '#DBEAFE', stroke: '#1D4ED8', badge: '#1E40AF' }, // Blue
  { fill: '#DCFCE7', stroke: '#15803D', badge: '#166534' }, // Emerald
  { fill: '#FEF3C7', stroke: '#B45309', badge: '#92400E' }, // Amber
  { fill: '#F3E8FF', stroke: '#7E22CE', badge: '#6B21A8' }, // Purple
  { fill: '#CFFAFE', stroke: '#0E7490', badge: '#155E75' }, // Cyan
  { fill: '#FFE4E6', stroke: '#BE123C', badge: '#9F1239' }, // Rose
  { fill: '#ECFCCB', stroke: '#4D7C0F', badge: '#3F6212' }, // Lime
  { fill: '#FFEDD5', stroke: '#C2410C', badge: '#9A3412' }, // Orange
  { fill: '#E0E7FF', stroke: '#4338CA', badge: '#3730A3' }, // Indigo
  { fill: '#F1F5F9', stroke: '#334155', badge: '#1E293B' }, // Slate
];

const ALERT_SHORT_CODE: Record<string, string> = {
  rc_t_stub: 'T-STUB',
  decoupling_order_inverted: 'ORD',
  decoupling_pushed_far: 'FAR',
  diff_symmetry_broken: 'SYM',
  pad_polarity_flipped: 'FLIP',
  self_gnd_blocking: 'GND-BLK',
  clock_exit_blocked: 'CLK-BLK',
  misaligned: 'ALIGN',
  row_order_inverted: 'ORD-SWP',
};

function classifyNetCategory(net: string, signalClass?: string): NetCategory {
  if (signalClass === 'power_rail') return 'power';
  if (signalClass === 'clock' || signalClass === 'diff_pair') return 'clock_diff';
  if (signalClass === 'analog_sensitive' || signalClass === 'rf') return 'analog_rf';
  if (signalClass === 'bus') return 'bus';
  const clean = net.trim();
  if (PWR_RE.test(clean)) return 'power';
  if (CLK_DIFF_RE.test(clean)) return 'clock_diff';
  if (ANA_RF_RE.test(clean)) return 'analog_rf';
  if (BUS_RE.test(clean)) return 'bus';
  return 'io';
}

function isGndNet(net: string): boolean {
  return GND_RE.test(net.trim());
}

function niceTickStep(spanMm: number): number {
  const safeSpan = Number.isFinite(spanMm) && spanMm > 0 ? spanMm : 10;
  const raw = safeSpan / 10;
  const exp = Math.pow(10, Math.floor(Math.log10(Math.max(1e-3, raw))));
  const norm = raw / exp;
  if (norm <= 1.2) return exp;
  if (norm <= 2.5) return 2 * exp;
  if (norm <= 6) return 5 * exp;
  return 10 * exp;
}

function drawRulers(
  ctx: any,
  plotLeft: number,
  plotTop: number,
  plotW: number,
  plotH: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  toPxX: (xMm: number) => number,
  toPxY: (yMm: number) => number,
): void {
  const stepX = niceTickStep(maxX - minX);
  const stepY = niceTickStep(maxY - minY);

  // Subtle millimeter grid (bounded to <= 64 ticks to prevent DoS on extreme coordinates)
  ctx.save();
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  const startX = Math.ceil(minX / stepX) * stepX;
  for (let x = startX, c = 0; x <= maxX + 1e-6 && c < 64; x += stepX, c++) {
    const px = toPxX(x);
    if (px < plotLeft || px > plotLeft + plotW) continue;
    ctx.beginPath();
    ctx.moveTo(px, plotTop);
    ctx.lineTo(px, plotTop + plotH);
    ctx.stroke();
  }
  const startY = Math.ceil(minY / stepY) * stepY;
  for (let y = startY, c = 0; y <= maxY + 1e-6 && c < 64; y += stepY, c++) {
    const py = toPxY(y);
    if (py < plotTop || py > plotTop + plotH) continue;
    ctx.beginPath();
    ctx.moveTo(plotLeft, py);
    ctx.lineTo(plotLeft + plotW, py);
    ctx.stroke();
  }

  // Ruler borders
  ctx.strokeStyle = '#94A3B8';
  ctx.lineWidth = 1.2;
  ctx.strokeRect(plotLeft, plotTop, plotW, plotH);

  // Top X ruler labels
  ctx.fillStyle = '#475569';
  ctx.font = 'bold 11px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  for (let x = startX, c = 0; x <= maxX + 1e-6 && c < 64; x += stepX, c++) {
    const px = toPxX(x);
    if (px < plotLeft + 10 || px > plotLeft + plotW - 10) continue;
    ctx.beginPath();
    ctx.moveTo(px, plotTop - 5);
    ctx.lineTo(px, plotTop);
    ctx.stroke();
    ctx.fillText(`${Math.round(x * 10) / 10}`, px, plotTop - 6);
  }

  // Left Y ruler labels
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let y = startY, c = 0; y <= maxY + 1e-6 && c < 64; y += stepY, c++) {
    const py = toPxY(y);
    if (py < plotTop + 8 || py > plotTop + plotH - 8) continue;
    ctx.beginPath();
    ctx.moveTo(plotLeft - 5, py);
    ctx.lineTo(plotLeft, py);
    ctx.stroke();
    ctx.fillText(`${Math.round(y * 10) / 10}`, plotLeft - 7, py);
  }

  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillStyle = '#64748B';
  ctx.font = '10px sans-serif';
  ctx.fillText('mm', Math.max(8, plotLeft - 46), plotTop - 16);
  ctx.restore();
}

function drawPanelTitleBar(
  ctx: any,
  x: number,
  y: number,
  title: string,
  accentColor: string,
): void {
  ctx.save();
  ctx.fillStyle = accentColor;
  ctx.fillRect(x, y - 8, 4, 16);
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 13px sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(title, x + 10, y);
  ctx.restore();
}

function wrapLegendTokens(
  ctx: any,
  prefix: string,
  tokens: ReadonlyArray<string>,
  maxWidth: number,
  font = '12px sans-serif',
  sep = '  ',
): string[] {
  ctx.save();
  ctx.font = font;
  if (tokens.length === 0) {
    ctx.restore();
    return [prefix];
  }
  const lines: string[] = [];
  let current = prefix;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const joiner = current === prefix ? (prefix === '' || prefix.endsWith(' ') ? '' : ' ') : sep;
    const candidate = `${current}${joiner}${tok}`;
    if (current !== '' && current !== prefix && ctx.measureText(candidate).width > maxWidth) {
      lines.push(current);
      current = `    ${tok}`;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  ctx.restore();
  return lines;
}

function wrapBlockSwatchRows<T>(
  ctx: any,
  items: ReadonlyArray<T>,
  labelOf: (item: T) => string,
  maxWidth: number,
  font = 'bold 11px sans-serif',
): Array<Array<{ item: T; label: string; entryW: number }>> {
  ctx.save();
  ctx.font = font;
  const rows: Array<Array<{ item: T; label: string; entryW: number }>> = [];
  let row: Array<{ item: T; label: string; entryW: number }> = [];
  let rowW = 0;
  for (const item of items) {
    const label = labelOf(item);
    const entryW = 16 + ctx.measureText(label).width + 12;
    if (row.length > 0 && rowW + entryW > maxWidth) {
      rows.push(row);
      row = [];
      rowW = 0;
    }
    row.push({ item, label, entryW });
    rowW += entryW;
  }
  if (row.length > 0) rows.push(row);
  ctx.restore();
  return rows;
}

function drawPillBadge(
  ctx: any,
  cx: number,
  cy: number,
  text: string,
  borderColor: string,
  textColor = '#0F172A',
  bgColor = '#FFFFFF',
): void {
  ctx.save();
  ctx.font = 'bold 11px sans-serif';
  const tw = ctx.measureText(text).width;
  const pw = Math.max(18, tw + 8);
  const ph = 16;
  const rx = cx - pw / 2;
  const ry = cy - ph / 2;
  ctx.fillStyle = bgColor;
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(rx, ry, pw, ph, 7);
  } else {
    ctx.rect(rx, ry, pw, ph);
  }
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = textColor;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, cx, cy + 0.5);
  ctx.restore();
}

function drawHaloText(
  ctx: any,
  text: string,
  x: number,
  y: number,
  font = 'bold 14px sans-serif',
  fill = '#0F172A',
  haloWidth = 3.5,
): void {
  ctx.save();
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineWidth = haloWidth;
  ctx.strokeStyle = '#FFFFFF';
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fill;
  ctx.fillText(text, x, y);
  ctx.restore();
}

function drawHatchedRect(
  ctx: any,
  x: number,
  y: number,
  w: number,
  h: number,
  fill: string,
  hatchColor: string,
  stroke: string,
  maxW = 1200,
  maxH = 1000,
): void {
  const cx = Math.max(-20, Math.min(maxW, x));
  const cy = Math.max(-20, Math.min(maxH, y));
  const cw = Math.max(2, Math.min(maxW - cx + 20, w));
  const ch = Math.max(2, Math.min(maxH - cy + 20, h));
  ctx.save();
  ctx.fillStyle = fill;
  ctx.fillRect(cx, cy, cw, ch);
  ctx.beginPath();
  ctx.rect(cx, cy, cw, ch);
  ctx.clip();
  ctx.strokeStyle = hatchColor;
  ctx.lineWidth = 1.5;
  const step = 8;
  for (let d = -ch, iter = 0; d < cw + ch && iter < 400; d += step, iter++) {
    ctx.beginPath();
    ctx.moveTo(cx + d, cy);
    ctx.lineTo(cx + d - ch, cy + ch);
    ctx.stroke();
  }
  ctx.restore();
  ctx.save();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 2;
  ctx.strokeRect(cx, cy, cw, ch);
  ctx.restore();
}

/** O(n²) Prim's MST over 2D points (safe even for high-fanout power rails). */
function computeMstEdges(pts: ReadonlyArray<{ x: number; y: number }>): Array<[number, number]> {
  const n = pts.length;
  if (n < 2) return [];
  const inTree = new Uint8Array(n);
  const minDist = new Float64Array(n).fill(Infinity);
  const parent = new Int32Array(n).fill(-1);
  minDist[0] = 0;
  const edges: Array<[number, number]> = [];
  for (let step = 0; step < n; step++) {
    let u = -1;
    let bestD = Infinity;
    for (let i = 0; i < n; i++) {
      if (!inTree[i] && minDist[i] < bestD) {
        bestD = minDist[i];
        u = i;
      }
    }
    if (u < 0) break;
    inTree[u] = 1;
    if (parent[u] >= 0) edges.push([parent[u], u]);
    for (let v = 0; v < n; v++) {
      if (inTree[v]) continue;
      const d = Math.hypot(pts[u].x - pts[v].x, pts[u].y - pts[v].y);
      if (d < minDist[v]) {
        minDist[v] = d;
        parent[v] = u;
      }
    }
  }
  return edges;
}

/**
 * Render a local `ModuleBlock` active variant as a crisp multimodal color-block PNG.
 * Automatically renders side-by-side `TOP (L1) | BOTTOM (L2 · 透视同向)` dual panels when
 * the block contains BOTH Top (`layer === 1`) and Bottom (`layer === 2`) parts.
 */
export async function renderLocalBlockColorPng(args: {
  block: ModuleBlock;
  variant?: ModuleBlockVariant;
  scene: Scene;
  lockedRefs?: ReadonlySet<string>;
  extraAlerts?: ReadonlyArray<BlockJudgeAlert>;
  /** Optional single-layer filter (`1=Top, 2=Bottom, 15..20=Inner1..Inner6`); omit for default multi-layer split-panel. */
  renderLayer?: number | null;
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const variant =
      args.variant ??
      args.block.variants.find((v) => v.variantId === args.block.activeVariantId) ??
      args.block.variants[0];
    if (!variant || variant.partsRel.length === 0) return null;

    const singleRenderLayer = parseRenderLayerFilter(args.renderLayer);
    const hasTopParts = variant.partsRel.some((p) => p.layer === 1);
    const hasBottomParts = variant.partsRel.some((p) => p.layer === 2);
    const previewTracksAll = variant.previewRoute?.tracks ?? [];
    const activeLayerSet = new Set<number>();
    if (hasTopParts || previewTracksAll.some((t) => t.layer === 1)) activeLayerSet.add(1);
    if (hasBottomParts || previewTracksAll.some((t) => t.layer === 2)) activeLayerSet.add(2);
    for (const tr of previewTracksAll) {
      if (tr.layer >= 15 && tr.layer <= 44) activeLayerSet.add(tr.layer);
    }
    if (activeLayerSet.size === 0) activeLayerSet.add(hasBottomParts && !hasTopParts ? 2 : 1);
    const renderedLayers =
      singleRenderLayer !== null ? [singleRenderLayer] : sortCopperLayersStackup(activeLayerSet);
    const isMultiPanel = renderedLayers.length > 1;
    const isDualPanel = isMultiPanel;

    // Resolve body lookup & transformed physical pads + footprint NPTH holes
    const partByRef = new Map<string, Body>();
    for (const p of args.scene.parts) partByRef.set(normalizeRefKey(p.ref), p);
    const anchorKey = args.block.anchorRef ? normalizeRefKey(args.block.anchorRef) : '';

    // Collect non-GND net numbering (prioritized by functional importance)
    const portSignalClass = new Map<string, string>();
    for (const pt of variant.ports) {
      if (pt.signalClass) portSignalClass.set(pt.net, pt.signalClass);
    }

    const netPadCoords = new Map<
      string,
      Array<{ xMm: number; yMm: number; ref: string; partLayer: 1 | 2; isPth: boolean }>
    >();
    const renderedParts: Array<{
      ref: string;
      rel: (typeof variant.partsRel)[number];
      bodyObb: ObbMm;
      isAnchor: boolean;
      isLocked: boolean;
      pads: Array<{
        xMm: number;
        yMm: number;
        obb: ObbMm;
        isPth: boolean;
        holeWMm?: number;
        holeHMm?: number;
        net: string;
        number: string;
        gnd: boolean;
      }>;
      holes: Array<{
        kind: 'npth' | 'slot' | 'via' | 'cutout' | 'copper';
        obb: ObbMm;
      }>;
    }> = [];

    for (const rel of variant.partsRel) {
      const refKey = normalizeRefKey(rel.ref);
      const body = partByRef.get(refKey);
      const isAnchor = Boolean(anchorKey && refKey === anchorKey);
      const isLocked = Boolean(args.lockedRefs?.has(refKey) || body?.fixed);
      const pads: (typeof renderedParts)[number]['pads'] = [];
      const holes: (typeof renderedParts)[number]['holes'] = [];
      const bodyObb: ObbMm =
        rel.localObbMm ??
        (body
          ? transformPartSubObbMm(body, body.bounds, rel.xMm, rel.yMm, rel.rotationDeg, rel.layer)
          : aabbToObbMm(rel.localBoundsMm));
      if (body) {
        const xf = computePartRelativeTransform(body.layer, normalizeAngleDeg(body.rotation), rel.layer, rel.rotationDeg);
        for (const pin of body.pins) {
          const [ox, oy] = transformPartOffset((pin.xNm - body.xNm) / 1e6, (pin.yNm - body.yNm) / 1e6, xf);
          const pxMm = rel.xMm + ox;
          const pyMm = rel.yMm + oy;
          const padObb = transformPartSubObbMm(body, pin.bounds, rel.xMm, rel.yMm, rel.rotationDeg, rel.layer);
          const net = (pin.net ?? '').trim();
          const gnd = Boolean(net && isGndNet(net));
          const isPth = pin.layer === 12 || pin.layer === 3 || Boolean(pin.holeWidthNm && pin.holeWidthNm > 0);
          pads.push({
            xMm: pxMm,
            yMm: pyMm,
            obb: padObb,
            isPth,
            ...(pin.holeWidthNm ? { holeWMm: pin.holeWidthNm / 1e6 } : {}),
            ...(pin.holeHeightNm ? { holeHMm: pin.holeHeightNm / 1e6 } : {}),
            net,
            number: pin.number,
            gnd,
          });
          if (net && !gnd) {
            const arr = netPadCoords.get(net) ?? [];
            arr.push({ xMm: pxMm, yMm: pyMm, ref: rel.ref, partLayer: rel.layer, isPth });
            netPadCoords.set(net, arr);
          }
        }
        for (const hole of body.holes ?? []) {
          const holeObb = transformPartSubObbMm(body, hole.bounds, rel.xMm, rel.yMm, rel.rotationDeg, rel.layer);
          holes.push({
            kind: hole.kind,
            obb: holeObb,
          });
        }
      }
      renderedParts.push({ ref: rel.ref, rel, bodyObb, isAnchor, isLocked, pads, holes });
    }

    // Build stable numbered net legend (internal multi-pad nets + external port nets)
    const activeNets = [...new Set([...netPadCoords.keys(), ...variant.ports.map((p) => p.net)])]
      .filter((n) => n && !isGndNet(n))
      .map((net) => {
        const cat = classifyNetCategory(net, portSignalClass.get(net));
        return { net, cat, prio: NET_CATEGORY_STYLE[cat].priority };
      })
      .sort((a, b) => b.prio - a.prio || a.net.localeCompare(b.net))
      .slice(0, 24);

    const netMetaByName = new Map<
      string,
      { id: number; category: NetCategory; color: string; dashed: boolean }
    >();
    const catCounter = new Map<NetCategory, number>();
    const netLegend: ColorBlockRenderResult['netLegend'] = [];
    for (let i = 0; i < activeNets.length; i++) {
      const item = activeNets[i];
      const idxInCat = catCounter.get(item.cat) ?? 0;
      catCounter.set(item.cat, idxInCat + 1);
      const style = NET_CATEGORY_STYLE[item.cat];
      netMetaByName.set(item.net, {
        id: i + 1,
        category: item.cat,
        color: style.color,
        dashed: idxInCat % 2 === 1,
      });
      netLegend.push({ id: i + 1, net: item.net, category: style.label, color: style.color });
    }

    // Build split-panel (or single-layer) grid and measure dynamic bottom legend
    const showTitleBar = isMultiPanel || singleRenderLayer !== null;
    const grid = buildSplitPanelGrid({
      layers: renderedLayers,
      singleMode: singleRenderLayer !== null,
      topOffsetPx: showTitleBar ? 74 : 48,
      singlePlotH: isMultiPanel ? 560 : 624,
      rowPlotH: 430,
      colGapPx: 64,
      rowGapPx: 54,
      leftMarginPx: 56,
      rightMarginPx: 24,
    });
    const widthPx = grid.widthPx;
    const measureCtx = createCanvas(16, 16).getContext('2d');
    const widthByNet = variant.previewRoute?.netWidthsMm ?? {};
    const netTokens = netLegend.map((n) => {
      const w = widthByNet[n.net];
      return w !== undefined ? `${n.id}:${n.net}(${w}mm)` : `${n.id}:${n.net}`;
    });
    const netLines =
      netTokens.length > 0
        ? wrapLegendTokens(measureCtx, 'Nets:', netTokens, widthPx - 36, '12px sans-serif')
        : ['Nets: (no internal non-GND signal nets)'];

    const plotTop0 = showTitleBar ? 74 : 48;
    const legendTopGap = 14;
    const legendH = Math.max(isMultiPanel ? 90 : 76, 16 + 22 + netLines.length * 18 + 14);
    const heightPx = plotTop0 + grid.totalPlotsH + legendTopGap + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');

    // Clean drafting background
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    const panels = grid.panels;

    const padMarginMm = Math.max(1.8, Math.max(variant.aabb.width, variant.aabb.height) * 0.14);
    const minX = variant.aabb.minX - padMarginMm;
    const maxX = variant.aabb.maxX + padMarginMm;
    const minY = variant.aabb.minY - padMarginMm;
    const maxY = variant.aabb.maxY + padMarginMm;
    const spanX = Math.max(4, maxX - minX);
    const spanY = Math.max(4, maxY - minY);
    const scale = Math.min(panels[0].plotW / spanX, panels[0].plotH / spanY);
    const cxMm = (minX + maxX) / 2;
    const cyMm = (minY + maxY) / 2;

    // Header bar
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const judgePart =
      variant.judgeScore !== undefined
        ? ` | Judge=${variant.judgeScore.toFixed(2)} (${variant.judgeAlertCount ?? 0} alerts)`
        : '';
    const routePart = variant.previewRoute
      ? variant.previewRoute.error
        ? ` | Route=${variant.previewRoute.status ?? 'err'}(0/${variant.previewRoute.totalConns})`
        : ` | Route=${variant.previewRoute.routedConns}/${variant.previewRoute.totalConns} ${variant.previewRoute.viaCount}via`
      : '';
    const layerTag =
      singleRenderLayer !== null
        ? `  [SINGLE ${getCopperLayerMeta(singleRenderLayer).shortTitle}]`
        : renderedLayers.length > 2
          ? `  [SPLIT ${renderedLayers.map((l) => getCopperLayerMeta(l).code).join('+')}]`
          : isDualPanel
            ? '  [DUAL-SIDE T+B]'
            : hasBottomParts && !hasTopParts
              ? '  [BOTTOM L2 · Thru-View]'
              : '';
    ctx.fillText(
      `BLOCK ${args.block.blockId} [${args.block.strategy ?? 'block'}]${layerTag}  ${variant.aabb.width.toFixed(1)}×${variant.aabb.height.toFixed(1)}mm  fill=${Math.round(variant.fillRatio * 100)}%${judgePart}${routePart}`,
      panels[0].plotLeft,
      18,
    );

    const previewRoute = variant.previewRoute;
    const previewRoutedNets = new Set<string>((previewRoute?.tracks ?? []).map((t) => t.net));
    const unresolvedNets = new Set<string>((previewRoute?.unresolved ?? []).map((u) => u.net));

    const alerts = [...(variant.judgeAlerts ?? []), ...(args.extraAlerts ?? [])];
    const alertsByRef = new Map<string, BlockJudgeAlert[]>();
    for (const al of alerts) {
      const k = normalizeRefKey(al.ref);
      const arr = alertsByRef.get(k) ?? [];
      arr.push(al);
      alertsByRef.set(k, arr);
    }

    const renderPanel = (panel: (typeof panels)[number]) => {
      const { plotLeft, plotTop, plotW, plotH, layerId } = panel;
      const isInnerPanel = layerId !== null && layerId >= 15;
      const mode: 'all' | 'top' | 'bottom' | 'inner' =
        layerId === null ? 'all' : layerId === 1 ? 'top' : layerId === 2 ? 'bottom' : 'inner';
      const toPxX = (xMm: number) => plotLeft + plotW / 2 + (xMm - cxMm) * scale;
      const toPxY = (yMm: number) => plotTop + plotH / 2 - (yMm - cyMm) * scale;
      const activeLayer: 1 | 2 | null = mode === 'top' ? 1 : mode === 'bottom' ? 2 : null;
      const ghostLayer: 1 | 2 | 'all' | null =
        mode === 'inner' ? 'all' : mode === 'top' ? 2 : mode === 'bottom' ? 1 : null;

      if (showTitleBar && panel.title) {
        drawPanelTitleBar(ctx, plotLeft, plotTop - 28, panel.title, panel.accent);
      }

      // Drafting area fill & mm rulers
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(plotLeft, plotTop, plotW, plotH);
      drawRulers(ctx, plotLeft, plotTop, plotW, plotH, minX, maxX, minY, maxY, toPxX, toPxY);

      ctx.save();
      ctx.beginPath();
      ctx.rect(plotLeft, plotTop, plotW, plotH);
      ctx.clip();

      // 0. Draw opposite-side (or all-part for inner panels) faint dotted reference outlines
      if (ghostLayer !== null) {
        for (const rp of renderedParts) {
          if (ghostLayer !== 'all' && rp.rel.layer !== ghostLayer) continue;
          const obb = rp.bodyObb;
          const cxPx = toPxX(obb.cx);
          const cyPx = toPxY(obb.cy);
          const w = Math.max(8, obb.halfW * 2 * scale);
          const h = Math.max(8, obb.halfH * 2 * scale);
          ctx.save();
          ctx.translate(cxPx, cyPx);
          if (isNonCardinalAngleDeg(obb.angleDeg)) {
            ctx.rotate((-obb.angleDeg * Math.PI) / 180);
          }
          ctx.fillStyle = isInnerPanel ? 'rgba(226, 232, 240, 0.16)' : 'rgba(226, 232, 240, 0.22)';
          ctx.strokeStyle = '#CBD5E1';
          ctx.lineWidth = 1.2;
          ctx.setLineDash([3, 3]);
          ctx.fillRect(-w / 2, -h / 2, w, h);
          ctx.strokeRect(-w / 2, -h / 2, w, h);
          ctx.restore();
        }
      }

      // 1. Draw active-side semi-transparent true rotated OBB component outlines (skipped on inner copper panels)
      for (const rp of renderedParts) {
        if (isInnerPanel) continue;
        if (activeLayer !== null && rp.rel.layer !== activeLayer) continue;
        const obb = rp.bodyObb;
        const cxPx = toPxX(obb.cx);
        const cyPx = toPxY(obb.cy);
        const w = Math.max(8, obb.halfW * 2 * scale);
        const h = Math.max(8, obb.halfH * 2 * scale);

        ctx.save();
        ctx.translate(cxPx, cyPx);
        if (isNonCardinalAngleDeg(obb.angleDeg)) {
          ctx.rotate((-obb.angleDeg * Math.PI) / 180);
        }
        if (rp.isLocked) {
          ctx.fillStyle = 'rgba(226, 232, 240, 0.45)';
          ctx.strokeStyle = '#475569';
          ctx.lineWidth = 2.2;
        } else if (rp.isAnchor) {
          ctx.fillStyle = 'rgba(219, 234, 254, 0.35)';
          ctx.strokeStyle = '#1D4ED8';
          ctx.lineWidth = 2.4;
        } else if (rp.rel.layer === 2) {
          ctx.fillStyle = 'rgba(237, 233, 254, 0.42)';
          ctx.strokeStyle = '#6D28D9';
          ctx.lineWidth = 2;
          if (mode === 'all') ctx.setLineDash([5, 3]);
        } else {
          ctx.fillStyle = 'rgba(220, 252, 231, 0.42)';
          ctx.strokeStyle = '#15803D';
          ctx.lineWidth = 2;
        }
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
      }

      // 1b. Draw footprint-internal NPTH positioning holes / slots / cutouts (through-board holes appear on both panels)
      for (const rp of renderedParts) {
        for (const hole of rp.holes) {
          if (activeLayer !== null && hole.kind === 'copper' && rp.rel.layer !== activeLayer) continue;
          const obb = hole.obb;
          const hcx = toPxX(obb.cx);
          const hcy = toPxY(obb.cy);
          const hw = Math.max(5, obb.halfW * 2 * scale);
          const hh = Math.max(5, obb.halfH * 2 * scale);
          ctx.save();
          ctx.translate(hcx, hcy);
          if (isNonCardinalAngleDeg(obb.angleDeg)) {
            ctx.rotate((-obb.angleDeg * Math.PI) / 180);
          }
          ctx.fillStyle = hole.kind === 'copper' ? '#B45309' : '#1E293B';
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          if (hole.kind !== 'copper' && Math.abs(hw - hh) <= Math.max(hw, hh) * 0.25) {
            ctx.arc(0, 0, Math.max(3, Math.min(hw, hh) / 2), 0, Math.PI * 2);
          } else if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(-hw / 2, -hh / 2, hw, hh, hole.kind === 'copper' ? 2 : Math.min(hw, hh) / 2);
          } else {
            ctx.rect(-hw / 2, -hh / 2, hw, hh);
          }
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
      }

      // 2. Draw exact rotated physical pad rectangles (active SMD pads + all THT pads)
      for (const rp of renderedParts) {
        const isActivePart = !isInnerPanel && (activeLayer === null || rp.rel.layer === activeLayer);
        for (const pad of rp.pads) {
          if (!isActivePart && !pad.isPth) continue;
          const px = toPxX(pad.xMm);
          const py = toPxY(pad.yMm);
          const obb = pad.obb;
          const pcx = toPxX(obb.cx);
          const pcy = toPxY(obb.cy);
          const rw = Math.max(4.5, obb.halfW * 2 * scale);
          const rh = Math.max(4.5, obb.halfH * 2 * scale);
          const meta = pad.net ? netMetaByName.get(pad.net) : undefined;
          const padFill = pad.gnd ? '#334155' : meta ? meta.color : '#94A3B8';

          ctx.save();
          ctx.translate(pcx, pcy);
          if (isNonCardinalAngleDeg(obb.angleDeg)) {
            ctx.rotate((-obb.angleDeg * Math.PI) / 180);
          }
          ctx.fillStyle = padFill;
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1;
          ctx.beginPath();
          const cornerR = pad.isPth ? Math.min(rw, rh) * 0.42 : Math.min(2.2, Math.min(rw, rh) * 0.2);
          if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(-rw / 2, -rh / 2, rw, rh, cornerR);
          } else {
            ctx.rect(-rw / 2, -rh / 2, rw, rh);
          }
          ctx.fill();
          ctx.stroke();

          if (pad.isPth) {
            const drillW = pad.holeWMm ? Math.max(2.6, pad.holeWMm * scale) : Math.max(2.6, Math.min(rw, rh) * 0.52);
            const drillH = pad.holeHMm ? Math.max(2.6, pad.holeHMm * scale) : drillW;
            ctx.fillStyle = '#0F172A';
            ctx.beginPath();
            if (Math.abs(drillW - drillH) <= Math.max(drillW, drillH) * 0.2) {
              ctx.arc(0, 0, Math.min(drillW, drillH) / 2, 0, Math.PI * 2);
            } else if (typeof ctx.roundRect === 'function') {
              ctx.roundRect(-drillW / 2, -drillH / 2, drillW, drillH, Math.min(drillW, drillH) / 2);
            } else {
              ctx.rect(-drillW / 2, -drillH / 2, drillW, drillH);
            }
            ctx.fill();
          }
          ctx.restore();

          if (pad.gnd) {
            const r = Math.max(2.6, Math.min(5.5, Math.min(rw, rh) * 0.36));
            ctx.save();
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 1.1;
            ctx.beginPath();
            ctx.moveTo(px - r * 0.7, py + r * 0.25);
            ctx.lineTo(px + r * 0.7, py + r * 0.25);
            ctx.moveTo(px, py - r * 0.65);
            ctx.lineTo(px, py + r * 0.25);
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      // 3. Draw real physical-width Rust ROUTE3D preview copper traces + vias (strict per-layer isolation!)
      if (previewRoute && previewRoute.tracks.length > 0) {
        const longestSegByNet = new Map<string, { len: number; x: number; y: number }>();
        const panelTracks = previewRoute.tracks.filter((tr) => {
          if (layerId !== null) return tr.layer === layerId;
          return true;
        });
        const orderedTracks = [...panelTracks].sort((a, b) => {
          const rank = (l: number) => (l === 1 ? 100 : l === 2 ? 0 : l);
          return rank(a.layer) - rank(b.layer);
        });
        for (const tr of orderedTracks) {
          const meta = netMetaByName.get(tr.net);
          const lMeta = getCopperLayerMeta(tr.layer);
          const color = meta?.color ?? lMeta.color;
          const isInner = tr.layer >= 15 && tr.layer <= 44;
          const isDashedBottom = layerId === null && tr.layer === 2;
          const showCoreStripe = layerId === null ? (isDashedBottom || isInner) : isInner || tr.layer === 2;
          const ax = toPxX(tr.aMm[0]);
          const ay = toPxY(tr.aMm[1]);
          const bx = toPxX(tr.bMm[0]);
          const by = toPxY(tr.bMm[1]);
          const strokePx = Math.max(1.8, tr.widthMm * scale);

          ctx.save();
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.strokeStyle = color;
          ctx.lineWidth = strokePx;
          ctx.globalAlpha = isDashedBottom ? 0.72 : 0.88;
          if (layerId === null && lMeta.dash.length > 0) {
            ctx.setLineDash(lMeta.dash.map((v) => Math.max(2, v * Math.max(0.8, strokePx / 2.6))));
          }
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(bx, by);
          ctx.stroke();
          if (showCoreStripe && lMeta.coreColor) {
            ctx.setLineDash(tr.layer === 2 ? [4, 4] : lMeta.dash);
            ctx.strokeStyle = lMeta.coreColor;
            ctx.lineWidth = Math.max(0.9, strokePx * 0.28);
            ctx.globalAlpha = 0.82;
            ctx.beginPath();
            ctx.moveTo(ax, ay);
            ctx.lineTo(bx, by);
            ctx.stroke();
          }
          ctx.restore();

          const len = Math.hypot(bx - ax, by - ay);
          const curBest = longestSegByNet.get(tr.net);
          if (!curBest || len > curBest.len) {
            longestSegByNet.set(tr.net, { len, x: (ax + bx) / 2, y: (ay + by) / 2 });
          }
        }

        // Draw preview vias on both panels (through-vias align 1:1 horizontally across Top & Bottom!)
        for (const via of previewRoute.vias) {
          const vx = toPxX(via.xMm);
          const vy = toPxY(via.yMm);
          const outerR = Math.max(3.5, (via.diameterMm * scale) / 2);
          const innerR = Math.max(1.6, (via.holeMm * scale) / 2);
          const meta = netMetaByName.get(via.net);
          ctx.save();
          ctx.fillStyle = meta?.color ?? '#0284C7';
          ctx.strokeStyle = '#FFFFFF';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(vx, vy, outerR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#0F172A';
          ctx.beginPath();
          ctx.arc(vx, vy, innerR, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }

        for (const [net, seg] of longestSegByNet.entries()) {
          const meta = netMetaByName.get(net);
          if (meta && seg.len >= 16) {
            drawPillBadge(ctx, seg.x, seg.y, String(meta.id), meta.color);
          }
        }
      }

      // 3b. Draw internal non-GND MST flylines ONLY for nets without full preview routing (outer/all panels only)
      for (const [net, meta] of netMetaByName.entries()) {
        if (isInnerPanel) continue;
        const hasFullPreview = previewRoutedNets.has(net) && !unresolvedNets.has(net);
        if (hasFullPreview) continue;
        const pads = netPadCoords.get(net);
        if (!pads || pads.length < 2) continue;
        if (activeLayer !== null && !pads.some((p) => p.partLayer === activeLayer || p.isPth)) continue;
        const pts = pads.map((p) => ({
          x: toPxX(p.xMm),
          y: toPxY(p.yMm),
          ref: p.ref,
          onActive: activeLayer === null || p.partLayer === activeLayer || p.isPth,
        }));
        const edges = computeMstEdges(pts);
        ctx.save();
        ctx.strokeStyle = unresolvedNets.has(net) ? '#FF006E' : meta.color;
        let longestLen = -1;
        let badgePt: { x: number; y: number } | null = null;
        for (const [u, v] of edges) {
          const a = pts[u];
          const b = pts[v];
          if (activeLayer !== null && !a.onActive && !b.onActive) continue;
          const isCrossSide = activeLayer !== null && (!a.onActive || !b.onActive);
          ctx.lineWidth = isCrossSide ? 1.5 : meta.category === 'power' ? 2.4 : 1.9;
          ctx.globalAlpha = isCrossSide ? 0.45 : 1.0;
          ctx.setLineDash(
            unresolvedNets.has(net)
              ? [4, 4]
              : isCrossSide
                ? [3, 3]
                : meta.dashed
                  ? [7, 4]
                  : [],
          );
          ctx.beginPath();
          if (a.ref === b.ref) {
            const mx = (a.x + b.x) / 2;
            const my = (a.y + b.y) / 2;
            const dx = b.x - a.x;
            const dy = b.y - a.y;
            const len = Math.hypot(dx, dy) || 1;
            const bulge = Math.min(22, Math.max(10, len * 0.25));
            const cx = mx - (dy / len) * bulge;
            const cy = my + (dx / len) * bulge;
            ctx.moveTo(a.x, a.y);
            ctx.quadraticCurveTo(cx, cy, b.x, b.y);
          } else {
            ctx.moveTo(a.x, a.y);
            ctx.lineTo(b.x, b.y);
          }
          ctx.stroke();
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          if (len > longestLen) {
            longestLen = len;
            badgePt = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
          }
        }
        ctx.restore();
        if (badgePt && longestLen >= 18) {
          drawPillBadge(ctx, badgePt.x, badgePt.y, String(meta.id), unresolvedNets.has(net) ? '#FF006E' : meta.color);
        }
      }

      // 4. Draw external boundary port exit arrows anchored cleanly onto outer exit edge
      const usedPortSlots: Array<{ x: number; y: number }> = [];
      for (const port of variant.ports) {
        if (activeLayer !== null) {
          const pads = netPadCoords.get(port.net);
          if (pads && pads.length > 0 && !pads.some((p) => p.partLayer === activeLayer || p.isPth)) {
            continue;
          }
        }
        const meta = netMetaByName.get(port.net);
        const color = meta?.color ?? '#0284C7';
        const anchorXMm =
          port.side === 'E'
            ? variant.aabb.maxX
            : port.side === 'W'
              ? variant.aabb.minX
              : Math.max(variant.aabb.minX, Math.min(variant.aabb.maxX, port.localXMm));
        const anchorYMm =
          port.side === 'N'
            ? variant.aabb.maxY
            : port.side === 'S'
              ? variant.aabb.minY
              : Math.max(variant.aabb.minY, Math.min(variant.aabb.maxY, port.localYMm));
        let px = toPxX(anchorXMm);
        let py = toPxY(anchorYMm);
        for (const prev of usedPortSlots) {
          if (Math.hypot(px - prev.x, py - prev.y) < 18) {
            if (port.side === 'E' || port.side === 'W') py += 20;
            else px += 20;
          }
        }
        usedPortSlots.push({ x: px, y: py });
        const dx = port.side === 'E' ? 16 : port.side === 'W' ? -16 : 0;
        const dy = port.side === 'S' ? 16 : port.side === 'N' ? -16 : 0;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.moveTo(px, py);
        ctx.lineTo(px + dx, py + dy);
        ctx.stroke();
        ctx.restore();
        if (meta) {
          drawPillBadge(ctx, px + dx * 1.55, py + dy * 1.55, String(meta.id), color, '#FFFFFF', color);
        }
      }

      // 5. Highlight collisions & clearance violations on this panel's active layer
      const rects = variant.collisionRects;
      const intraGapMm = 0.15;
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const a = rects[i];
          const b = rects[j];
          const la = a.layer ?? 3;
          const lb = b.layer ?? 3;
          if ((la === 1 && lb === 2) || (la === 2 && lb === 1)) continue;
          if (activeLayer === 1 && (la === 2 || lb === 2)) continue;
          if (activeLayer === 2 && (la === 1 || lb === 1)) continue;
          const aabbHit = !(
            a.maxX + intraGapMm <= b.minX + 1e-6 ||
            b.maxX + intraGapMm <= a.minX + 1e-6 ||
            a.maxY + intraGapMm <= b.minY + 1e-6 ||
            b.maxY + intraGapMm <= a.minY + 1e-6
          );
          if (!aabbHit) continue;
          let hardOverlap = false;
          let centerXMm = (Math.max(a.minX, b.minX) + Math.min(a.maxX, b.maxX)) * 0.5;
          let centerYMm = (Math.max(a.minY, b.minY) + Math.min(a.maxY, b.maxY)) * 0.5;
          if (a.obb || b.obb) {
            const obbA = a.obb ?? aabbToObbMm(a);
            const obbB = b.obb ?? aabbToObbMm(b);
            const ov = computeObbPairCollisionMtvMm(obbA, obbB, intraGapMm);
            if (!ov.colliding) continue;
            hardOverlap = ov.intersecting;
            centerXMm = (obbA.cx + obbB.cx) * 0.5;
            centerYMm = (obbA.cy + obbB.cy) * 0.5;
          } else {
            const ox1 = Math.max(a.minX, b.minX);
            const oy1 = Math.max(a.minY, b.minY);
            const ox2 = Math.min(a.maxX, b.maxX);
            const oy2 = Math.min(a.maxY, b.maxY);
            hardOverlap = ox2 > ox1 + 0.01 && oy2 > oy1 + 0.01;
          }
          const ox1 = Math.max(a.minX, b.minX);
          const oy1 = Math.max(a.minY, b.minY);
          const ox2 = Math.min(a.maxX, b.maxX);
          const oy2 = Math.min(a.maxY, b.maxY);
          const hasBox = !a.obb && !b.obb && hardOverlap;
          const x1 = hasBox ? toPxX(ox1) : toPxX(centerXMm) - 6;
          const y1 = hasBox ? toPxY(oy2) : toPxY(centerYMm) - 6;
          const w = Math.max(10, hasBox ? toPxX(ox2) - x1 : 12);
          const h = Math.max(10, hasBox ? toPxY(oy1) - y1 : 12);
          drawHatchedRect(
            ctx,
            x1,
            y1,
            w,
            h,
            hardOverlap ? 'rgba(255,0,110,0.24)' : 'rgba(245,158,11,0.28)',
            hardOverlap ? '#FF006E' : '#D97706',
            hardOverlap ? '#FF006E' : '#D97706',
            widthPx,
            heightPx,
          );
        }
      }

      // 5b. Judge defect alerts on active parts
      for (const rp of renderedParts) {
        if (activeLayer !== null && rp.rel.layer !== activeLayer) continue;
        const hit = alertsByRef.get(normalizeRefKey(rp.ref));
        if (!hit || hit.length === 0) continue;
        const obb = rp.bodyObb;
        const b = rp.rel.localBoundsMm;
        const w = Math.max(14, obb.halfW * 2 * scale + 6);
        const h = Math.max(14, obb.halfH * 2 * scale + 6);
        ctx.save();
        ctx.translate(toPxX(obb.cx), toPxY(obb.cy));
        if (isNonCardinalAngleDeg(obb.angleDeg)) {
          ctx.rotate((-obb.angleDeg * Math.PI) / 180);
        }
        ctx.strokeStyle = '#FF006E';
        ctx.lineWidth = 3;
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
        const shortTag = ALERT_SHORT_CODE[hit[0].code] ?? hit[0].code.slice(0, 6).toUpperCase();
        drawPillBadge(ctx, toPxX((b.minX + b.maxX) / 2), toPxY(b.maxY) - 11, shortTag, '#FF006E', '#FFFFFF', '#FF006E');
      }

      // 6. Component designator labels (active side; faint muted labels on inner panels for spatial orientation)
      const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
      for (const rp of renderedParts) {
        if (!isInnerPanel && activeLayer !== null && rp.rel.layer !== activeLayer) continue;
        const b = rp.rel.localBoundsMm;
        let cx = toPxX((b.minX + b.maxX) / 2);
        let cy = toPxY((b.minY + b.maxY) / 2);
        const boxW = Math.abs(toPxX(b.maxX) - toPxX(b.minX));
        const boxH = Math.abs(toPxY(b.minY) - toPxY(b.maxY));
        const label = rp.rel.layer === 2 ? `${rp.ref}[B]` : rp.ref;
        const fontSize = isInnerPanel ? 10 : rp.isAnchor ? 16 : Math.min(boxW, boxH) >= 34 ? 13 : 11;
        const estW = label.length * fontSize * 0.65 + 4;
        const estH = fontSize + 4;
        const overlapsPlaced = (px: number, py: number) =>
          placedLabels.some(
            (pl) => !(px + estW / 2 <= pl.x1 || px - estW / 2 >= pl.x2 || py + estH / 2 <= pl.y1 || py - estH / 2 >= pl.y2),
          );
        if (overlapsPlaced(cx, cy)) {
          const offsets: Array<[number, number]> = [
            [0, -estH],
            [0, estH],
            [estW * 0.6, 0],
            [-estW * 0.6, 0],
          ];
          for (const [ox, oy] of offsets) {
            if (!overlapsPlaced(cx + ox, cy + oy)) {
              cx += ox;
              cy += oy;
              break;
            }
          }
        }
        placedLabels.push({ x1: cx - estW / 2, y1: cy - estH / 2, x2: cx + estW / 2, y2: cy + estH / 2 });
        drawHaloText(
          ctx,
          label,
          cx,
          cy,
          `${isInnerPanel ? '' : 'bold '}${fontSize}px sans-serif`,
          isInnerPanel ? '#64748B' : '#0F172A',
          isInnerPanel ? 2.5 : 3.5,
        );
      }

      ctx.restore();
    };

    for (const panel of panels) {
      renderPanel(panel);
    }

    // 7. Shared bottom multi-row legend bar (zero truncation)
    const legendY0 = heightPx - legendH;
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(0, legendY0, widthPx, legendH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, legendY0);
    ctx.lineTo(widthPx, legendY0);
    ctx.stroke();

    // Row 1: Functional color key
    let lx = 18;
    const ly1 = legendY0 + 18;
    const keyItems: Array<[string, string]> = [
      ['#D32F2F', 'PWR'],
      ['#1565C0', 'CLK/DIFF'],
      ['#00838F', 'BUS'],
      ['#8E24AA', 'ANA/RF'],
      ['#EF6C00', 'IO'],
      ['#334155', 'GND(pad)'],
      ['#1E293B', 'NPTH(hole)'],
      ['#FF006E', 'ALERT/COLLISION'],
      ...(isDualPanel ? ([['#CBD5E1', 'Ghost(Opp-Side)']] as Array<[string, string]>) : []),
    ];
    for (const [col, txt] of keyItems) {
      ctx.fillStyle = col;
      ctx.fillRect(lx, ly1 - 6, 12, 12);
      ctx.fillStyle = '#0F172A';
      ctx.font = 'bold 11px sans-serif';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(txt, lx + 16, ly1);
      lx += 24 + ctx.measureText(txt).width + 8;
    }

    // Row 2..N: Numbered net legend (un-truncated multi-row wrap)
    ctx.fillStyle = '#334155';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    let netY = legendY0 + 42;
    for (const line of netLines) {
      ctx.fillText(line, 18, netY);
      netY += 18;
    }

    const pngBase64 = canvas.toBuffer('image/png').toString('base64');
    return {
      pngBase64,
      widthPx,
      heightPx,
      netLegend,
      renderedLayers,
      renderMode: singleRenderLayer !== null ? 'single_layer' : isMultiPanel ? 'split' : 'all',
    };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderLocalBlockColorPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

const MACRO_LARGE_REF_RE = /^(?:U|IC|MCU|DSP|FPGA|SOC|J|CN|USB|P|CON|CONN|MOD|DISP|OLED|LCD|ANT|BAT|RLY|T|SW|KEY)\d/i;
const MACRO_BUNDLE_CATEGORY_PRIORITY: Record<NetCategory, number> = {
  clock_diff: 5,
  analog_rf: 4,
  bus: 3,
  io: 2,
  power: 1,
};
const MAX_LABELED_MACRO_BUNDLES = 16;

function computeBlockNetMstPairs(
  blockIndices: ReadonlyArray<number>,
  portsByBlock: Map<number, Array<{ xMm: number; yMm: number; signalClass?: string }>>,
): Array<{
  aIdx: number;
  bIdx: number;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dist: number;
  signalClass?: string;
}> {
  const n = blockIndices.length;
  if (n < 2) return [];
  const closestPair = (uIdx: number, vIdx: number) => {
    const puList = portsByBlock.get(uIdx) ?? [];
    const pvList = portsByBlock.get(vIdx) ?? [];
    let best = {
      ax: 0,
      ay: 0,
      bx: 0,
      by: 0,
      dist: Infinity,
      signalClass: undefined as string | undefined,
    };
    for (const pu of puList) {
      for (const pv of pvList) {
        const d = Math.hypot(pu.xMm - pv.xMm, pu.yMm - pv.yMm);
        if (d < best.dist) {
          best = {
            ax: pu.xMm,
            ay: pu.yMm,
            bx: pv.xMm,
            by: pv.yMm,
            dist: d,
            signalClass: pu.signalClass ?? pv.signalClass,
          };
        }
      }
    }
    return best;
  };

  const inTree = new Uint8Array(n);
  inTree[0] = 1;
  const out: Array<{
    aIdx: number;
    bIdx: number;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dist: number;
    signalClass?: string;
  }> = [];

  for (let step = 1; step < n; step++) {
    let bestU = -1;
    let bestV = -1;
    let bestEdge = {
      ax: 0,
      ay: 0,
      bx: 0,
      by: 0,
      dist: Infinity,
      signalClass: undefined as string | undefined,
    };
    for (let u = 0; u < n; u++) {
      if (!inTree[u]) continue;
      for (let v = 0; v < n; v++) {
        if (inTree[v]) continue;
        const e = closestPair(blockIndices[u], blockIndices[v]);
        if (e.dist < bestEdge.dist) {
          bestEdge = e;
          bestU = u;
          bestV = v;
        }
      }
    }
    if (bestU < 0 || bestV < 0) break;
    inTree[bestV] = 1;
    const lo = Math.min(blockIndices[bestU], blockIndices[bestV]);
    const hi = Math.max(blockIndices[bestU], blockIndices[bestV]);
    const swapped = blockIndices[bestU] > blockIndices[bestV];
    out.push({
      aIdx: lo,
      bIdx: hi,
      ax: swapped ? bestEdge.bx : bestEdge.ax,
      ay: swapped ? bestEdge.by : bestEdge.ay,
      bx: swapped ? bestEdge.ax : bestEdge.bx,
      by: swapped ? bestEdge.ay : bestEdge.by,
      dist: bestEdge.dist,
      signalClass: bestEdge.signalClass,
    });
  }
  return out;
}

/**
 * Render Stage 2 Macro non-rectangular Tetris packing as a crisp multimodal color-block PNG.
 * Paints ONLY exact compound `collisionRects[]` (never fake AABBs!), mounting holes/cutouts,
 * purified MST/bundled inter-block flylines (zero power spiderweb & zero orphan badges),
 * automatic side-by-side TOP/BOTTOM dual panels when double-sided, precise sub-rect magenta
 * collision overlays (`C1..CN`), and a dynamic un-truncated multi-row legend.
 */
export async function renderMacroPackColorPng(args: {
  boardBoundsNm: BoundsNm;
  boardPolygonNm?: ReadonlyArray<PointNm>;
  boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>;
  placedBlocks: ReadonlyArray<PlacedModuleBlock>;
  staticObstacles?: ReadonlyArray<BlockRectMm>;
  interBlockGapMm?: number;
  edgeClearanceMm?: number;
  headerNote?: string;
  /** Optional viewport clamp in board mm (adds ~4% margin and enables zoomed high-res detail). */
  zoomRegionMm?: { minXMm: number; minYMm: number; maxXMm: number; maxYMm: number };
  /** Show inherited intra-block local copper (defaults to `false` in full-board macro view; auto-`true` when zoomed in <= 40mm). */
  includeLocalCopper?: boolean;
  /** Show small passive refs inside macro blocks (defaults to `false` in full-board macro view; auto-`true` when zoomed in <= 40mm). */
  includePassiveRefs?: boolean;
  /** Optional single-layer filter (`1=Top, 2=Bottom, 15..20=Inner1..Inner6`); omit for default multi-layer split-panel. */
  renderLayer?: number | null;
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');

    const singleRenderLayer = parseRenderLayerFilter(args.renderLayer);
    const zr = args.zoomRegionMm;
    const hasZoom = Boolean(
      zr &&
        Number.isFinite(zr.minXMm) &&
        Number.isFinite(zr.maxXMm) &&
        Number.isFinite(zr.minYMm) &&
        Number.isFinite(zr.maxYMm) &&
        zr.maxXMm > zr.minXMm &&
        zr.maxYMm > zr.minYMm,
    );
    const rawZoomSpanMm = hasZoom ? Math.max(zr!.maxXMm - zr!.minXMm, zr!.maxYMm - zr!.minYMm) : Infinity;
    const isTightZoom = hasZoom && rawZoomSpanMm <= 40;
    const showLocalCopper = args.includeLocalCopper ?? (isTightZoom || singleRenderLayer !== null);
    const showPassiveRefs = args.includePassiveRefs ?? isTightZoom;

    // Classify per-block assembly sides by physical mounting body (ignoring THT `kind === 'hole'` sub-rects)
    const blockSideTags: Array<'T' | 'B' | 'T+B'> = args.placedBlocks.map((pb) => {
      const hasBot =
        pb.partsWorld.length > 0
          ? pb.partsWorld.some((p) => p.layer === 2)
          : pb.collisionRects.some((r) => r.kind !== 'hole' && r.layer === 2);
      const hasTop =
        pb.partsWorld.length > 0
          ? pb.partsWorld.some((p) => p.layer !== 2)
          : pb.collisionRects.some(
              (r) => r.kind !== 'hole' && (r.layer === undefined || r.layer === 1 || r.layer === 3 || r.layer === 12),
            );
      if (hasBot && hasTop) return 'T+B';
      if (hasBot) return 'B';
      return 'T';
    });
    const hasAnyTop = blockSideTags.some((s) => s === 'T' || s === 'T+B');
    const hasAnyBot = blockSideTags.some((s) => s === 'B' || s === 'T+B');
    const isDoubleSided = hasAnyTop && hasAnyBot;
    const localInnerLayers = new Set<number>();
    if (showLocalCopper) {
      for (const pb of args.placedBlocks) {
        for (const tr of pb.localTracksWorld ?? []) {
          if (tr.layer >= 15 && tr.layer <= 44) localInnerLayers.add(tr.layer);
        }
      }
    }
    const macroLayers =
      singleRenderLayer !== null
        ? [singleRenderLayer]
        : localInnerLayers.size > 0
          ? sortCopperLayersStackup([
              1,
              ...localInnerLayers,
              ...(hasAnyBot || args.placedBlocks.some((pb) => (pb.localTracksWorld ?? []).some((t) => t.layer === 2))
                ? [2]
                : []),
            ])
          : isDoubleSided && !hasZoom
            ? [1, 2]
            : [];
    const isDualPanel = macroLayers.length > 1;

    // Build block legend entries
    const blockLegend: NonNullable<ColorBlockRenderResult['blockLegend']> = args.placedBlocks.map((pb, i) => {
      const pal = BLOCK_PALETTE[i % BLOCK_PALETTE.length];
      return {
        blockId: pb.blockId,
        color: pal.stroke,
        rot: pb.rotationDeg,
        fillRatio: pb.fillRatio,
        aabbMm: `${pb.aabb.width.toFixed(1)}×${pb.aabb.height.toFixed(1)}mm`,
        ...(isDoubleSided ? { sideTag: blockSideTags[i] } : {}),
      };
    });

    // Aggregate inter-block connectivity:
    // - Global power nets (>= 3 blocks) omitted from flylines and summarized in footer (`powerRailsSummary`)
    // - 2-block power links rendered as thin dashed rose/crimson links with lower priority
    // - Non-power nets fanning out to >= 4 blocks bundled via MST instead of K_N spiderweb
    const netToBlockPorts = new Map<
      string,
      Map<number, Array<{ xMm: number; yMm: number; signalClass?: string }>>
    >();
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      for (const pt of pb.ports) {
        if (!pt.net || isGndNet(pt.net)) continue;
        let bMap = netToBlockPorts.get(pt.net);
        if (!bMap) {
          bMap = new Map();
          netToBlockPorts.set(pt.net, bMap);
        }
        const arr = bMap.get(i) ?? [];
        arr.push({ xMm: pt.worldXMm, yMm: pt.worldYMm, signalClass: pt.signalClass });
        bMap.set(i, arr);
      }
    }

    type PairBundleRecord = {
      aIdx: number;
      bIdx: number;
      nets: string[];
      bestCat: NetCategory;
      bestMacroPrio: number;
      hasSignalNet: boolean;
      ax: number;
      ay: number;
      bx: number;
      by: number;
      bestDist: number;
    };
    const pairBundles = new Map<string, PairBundleRecord>();
    const omittedPowerRails: Array<{ net: string; blockCount: number }> = [];

    const addPairEdge = (
      aIdx: number,
      bIdx: number,
      net: string,
      cat: NetCategory,
      ax: number,
      ay: number,
      bx: number,
      by: number,
      dist: number,
    ) => {
      const lo = Math.min(aIdx, bIdx);
      const hi = Math.max(aIdx, bIdx);
      const key = `${lo}:${hi}`;
      const macroPrio = MACRO_BUNDLE_CATEGORY_PRIORITY[cat];
      const cur = pairBundles.get(key);
      if (!cur) {
        pairBundles.set(key, {
          aIdx: lo,
          bIdx: hi,
          nets: [net],
          bestCat: cat,
          bestMacroPrio: macroPrio,
          hasSignalNet: cat !== 'power',
          ax: aIdx <= bIdx ? ax : bx,
          ay: aIdx <= bIdx ? ay : by,
          bx: aIdx <= bIdx ? bx : ax,
          by: aIdx <= bIdx ? by : ay,
          bestDist: dist,
        });
      } else {
        if (!cur.nets.includes(net)) cur.nets.push(net);
        if (cat !== 'power') cur.hasSignalNet = true;
        if (macroPrio > cur.bestMacroPrio) {
          cur.bestMacroPrio = macroPrio;
          cur.bestCat = cat;
        }
        if (dist < cur.bestDist) {
          cur.bestDist = dist;
          cur.ax = aIdx <= bIdx ? ax : bx;
          cur.ay = aIdx <= bIdx ? ay : by;
          cur.bx = aIdx <= bIdx ? bx : ax;
          cur.by = aIdx <= bIdx ? by : ay;
        }
      }
    };

    for (const [net, blockMap] of netToBlockPorts.entries()) {
      const bIds = [...blockMap.keys()].sort((a, b) => a - b);
      if (bIds.length < 2) continue;
      let firstSigClass: string | undefined;
      for (const pts of blockMap.values()) {
        for (const p of pts) {
          if (p.signalClass) {
            firstSigClass = p.signalClass;
            break;
          }
        }
        if (firstSigClass) break;
      }
      const cat = classifyNetCategory(net, firstSigClass);

      if (cat === 'power' && bIds.length >= 3) {
        omittedPowerRails.push({ net, blockCount: bIds.length });
        continue;
      }

      if (cat !== 'power' && bIds.length >= 4) {
        const mstEdges = computeBlockNetMstPairs(bIds, blockMap);
        for (const e of mstEdges) {
          addPairEdge(e.aIdx, e.bIdx, net, cat, e.ax, e.ay, e.bx, e.by, e.dist);
        }
        continue;
      }

      // 2-block power link or 2..3-block signal net: pick closest port pair per block pair
      for (let i = 0; i < bIds.length; i++) {
        for (let j = i + 1; j < bIds.length; j++) {
          const u = bIds[i];
          const v = bIds[j];
          const puList = blockMap.get(u) ?? [];
          const pvList = blockMap.get(v) ?? [];
          let bestDist = Infinity;
          let ax = 0;
          let ay = 0;
          let bx = 0;
          let by = 0;
          for (const pu of puList) {
            for (const pv of pvList) {
              const d = Math.hypot(pu.xMm - pv.xMm, pu.yMm - pv.yMm);
              if (d < bestDist) {
                bestDist = d;
                ax = pu.xMm;
                ay = pu.yMm;
                bx = pv.xMm;
                by = pv.yMm;
              }
            }
          }
          if (Number.isFinite(bestDist)) {
            addPairEdge(u, v, net, cat, ax, ay, bx, by, bestDist);
          }
        }
      }
    }

    omittedPowerRails.sort((a, b) => b.blockCount - a.blockCount || a.net.localeCompare(b.net));
    const powerRailsSummary =
      omittedPowerRails.length > 0
        ? `PWR rails omitted from flylines: ${omittedPowerRails.map((r) => `${r.net}(${r.blockCount})`).join(', ')}`
        : undefined;

    const sortedBundles = [...pairBundles.values()].sort(
      (a, b) =>
        b.bestMacroPrio - a.bestMacroPrio ||
        b.nets.length - a.nets.length ||
        a.bestDist - b.bestDist ||
        a.aIdx - b.aIdx ||
        a.bIdx - b.bIdx,
    );
    const labeledBundles = sortedBundles.slice(0, MAX_LABELED_MACRO_BUNDLES);
    const minorBundles = sortedBundles.slice(MAX_LABELED_MACRO_BUNDLES);

    const netLegend: ColorBlockRenderResult['netLegend'] = labeledBundles.map((b, idx) => {
      const style = NET_CATEGORY_STYLE[b.bestCat];
      const netStr =
        b.nets.length > 2 ? `${b.nets[0]},${b.nets[1]}+${b.nets.length - 2}` : b.nets.join(',');
      return {
        id: idx + 1,
        net: netStr,
        category: style.label,
        color: !b.hasSignalNet ? '#E11D48' : style.color,
      };
    });

    // Pre-compute precise sub-rect collision highlights & `collisionLegend`
    const gapMm = args.interBlockGapMm ?? 1.0;
    const edgeMm = args.edgeClearanceMm ?? 0.5;
    type SubCollisionBox = {
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
      layer: 'top' | 'bottom' | 'both';
    };
    type CollisionRecord = {
      id: string;
      blockA: string;
      blockB: string;
      layer: 'top' | 'bottom' | 'both';
      overlapMm: string;
      boxes: SubCollisionBox[];
      anchorXMm: number;
      anchorYMm: number;
    };
    const collisionRecords: CollisionRecord[] = [];
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      for (let j = i + 1; j < args.placedBlocks.length; j++) {
        const other = args.placedBlocks[j];
        const mtv = computeNonRectPairOverlapMtv(
          pb.collisionRects,
          pb.aabb,
          other.collisionRects,
          other.aabb,
          gapMm,
          { layerAware: true },
        );
        if (!mtv.colliding) continue;

        let hasTopHit = false;
        let hasBotHit = false;
        let bestHardArea = -1;
        let bestHardW = 0;
        let bestHardH = 0;
        let maxGapPen = 0;
        const boxes: SubCollisionBox[] = [];

        for (const ra of pb.collisionRects) {
          const la = ra.layer ?? 3;
          for (const rb of other.collisionRects) {
            const lb = rb.layer ?? 3;
            if (la !== 3 && lb !== 3 && la !== lb) continue;
            const pushR = rb.maxX + gapMm - ra.minX;
            const pushL = ra.maxX + gapMm - rb.minX;
            const pushU = rb.maxY + gapMm - ra.minY;
            const pushD = ra.maxY + gapMm - rb.minY;
            if (pushR <= 1e-6 || pushL <= 1e-6 || pushU <= 1e-6 || pushD <= 1e-6) continue;
            if (ra.obb || rb.obb) {
              const ov = computeObbPairCollisionMtvMm(ra.obb ?? aabbToObbMm(ra), rb.obb ?? aabbToObbMm(rb), gapMm);
              if (!ov.colliding) continue;
            }

            let boxLayer: 'top' | 'bottom' | 'both' = 'both';
            if (la === 1 || lb === 1) {
              hasTopHit = true;
              boxLayer = 'top';
            } else if (la === 2 || lb === 2) {
              hasBotHit = true;
              boxLayer = 'bottom';
            } else {
              hasTopHit = true;
              hasBotHit = true;
              boxLayer = 'both';
            }

            const ix1 = Math.max(ra.minX, rb.minX);
            const iy1 = Math.max(ra.minY, rb.minY);
            const ix2 = Math.min(ra.maxX, rb.maxX);
            const iy2 = Math.min(ra.maxY, rb.maxY);
            if (ix2 > ix1 + 0.01 && iy2 > iy1 + 0.01) {
              const w = ix2 - ix1;
              const h = iy2 - iy1;
              if (w * h > bestHardArea) {
                bestHardArea = w * h;
                bestHardW = w;
                bestHardH = h;
              }
              boxes.push({ minX: ix1, minY: iy1, maxX: ix2, maxY: iy2, layer: boxLayer });
            } else {
              const pen = Math.min(pushR, pushL, pushU, pushD);
              if (pen > maxGapPen) maxGapPen = pen;
              const cx = (ix1 + ix2) * 0.5;
              const cy = (iy1 + iy2) * 0.5;
              const halfX = Math.max(0.25, Math.abs(ix2 - ix1) * 0.5);
              const halfY = Math.max(0.25, Math.abs(iy2 - iy1) * 0.5);
              boxes.push({
                minX: cx - halfX,
                minY: cy - halfY,
                maxX: cx + halfX,
                maxY: cy + halfY,
                layer: boxLayer,
              });
            }
          }
        }

        const layer: 'top' | 'bottom' | 'both' =
          hasTopHit && hasBotHit ? 'both' : hasBotHit ? 'bottom' : 'top';
        if (boxes.length === 0) {
          const ox1 = Math.max(pb.aabb.minX, other.aabb.minX);
          const oy1 = Math.max(pb.aabb.minY, other.aabb.minY);
          const ox2 = Math.min(pb.aabb.maxX, other.aabb.maxX);
          const oy2 = Math.min(pb.aabb.maxY, other.aabb.maxY);
          const cx = (ox1 + ox2) * 0.5;
          const cy = (oy1 + oy2) * 0.5;
          boxes.push({
            minX: Math.min(ox1, ox2, cx - 0.3),
            minY: Math.min(oy1, oy2, cy - 0.3),
            maxX: Math.max(ox1, ox2, cx + 0.3),
            maxY: Math.max(oy1, oy2, cy + 0.3),
            layer,
          });
        }
        let anchorBox = boxes[0];
        let bestAnchorArea = -1;
        for (const bx of boxes) {
          const a = (bx.maxX - bx.minX) * (bx.maxY - bx.minY);
          if (a > bestAnchorArea) {
            bestAnchorArea = a;
            anchorBox = bx;
          }
        }
        const overlapMm =
          bestHardArea > 0
            ? `${bestHardW.toFixed(1)}×${bestHardH.toFixed(1)}mm`
            : `gap-${Math.max(0.05, maxGapPen).toFixed(2)}mm`;

        collisionRecords.push({
          id: `C${collisionRecords.length + 1}`,
          blockA: pb.blockId,
          blockB: other.blockId,
          layer,
          overlapMm,
          boxes,
          anchorXMm: (anchorBox.minX + anchorBox.maxX) * 0.5,
          anchorYMm: (anchorBox.minY + anchorBox.maxY) * 0.5,
        });
      }
    }

    const collisionLegend: NonNullable<ColorBlockRenderResult['collisionLegend']> = collisionRecords.map(
      ({ id, blockA, blockB, layer, overlapMm }) => ({ id, blockA, blockB, layer, overlapMm }),
    );

    const showTitleBar = isDualPanel || singleRenderLayer !== null;
    const macroGrid =
      macroLayers.length > 0
        ? buildSplitPanelGrid({
            layers: macroLayers,
            singleMode: singleRenderLayer !== null,
            topOffsetPx: showTitleBar ? 74 : 50,
            singlePlotH: isDualPanel ? 586 : 658,
            rowPlotH: 440,
            colGapPx: 64,
            rowGapPx: 54,
            leftMarginPx: 56,
            rightMarginPx: 24,
          })
        : {
            widthPx: 1040,
            totalPlotsH: 658,
            panels: [
              {
                layerId: null,
                mode: 'all' as const,
                plotLeft: 58,
                plotTop: 50,
                plotW: 1040 - 86,
                plotH: 658,
                title: '',
                accent: '#1D4ED8',
              },
            ],
          };
    // Measure dynamic multi-row bottom legend (ZERO truncation for all blocks & all labeled bundles!)
    const widthPx = macroGrid.widthPx;
    const measureCtx = createCanvas(16, 16).getContext('2d');
    const blockRows = wrapBlockSwatchRows(
      measureCtx,
      blockLegend,
      (item) =>
        `${item.blockId}${item.sideTag ? `[${item.sideTag}]` : ''}(${item.rot}° ${Math.round(item.fillRatio * 100)}%)`,
      widthPx - 36,
      'bold 11px sans-serif',
    );
    const bundleTokens = netLegend.map((n) => `[${n.id}]${n.net}`);
    const bundleLines =
      bundleTokens.length > 0
        ? wrapLegendTokens(measureCtx, 'Inter-block bundles:', bundleTokens, widthPx - 36, '12px sans-serif')
        : ['Inter-block bundles: (none)'];
    const powerLines =
      omittedPowerRails.length > 0
        ? wrapLegendTokens(
            measureCtx,
            'PWR rails omitted from flylines:',
            omittedPowerRails.map((r) => `${r.net}(${r.blockCount})`),
            widthPx - 36,
            '11.5px sans-serif',
            ', ',
          )
        : [];
    const collisionLines =
      collisionLegend.length > 0
        ? wrapLegendTokens(
            measureCtx,
            'Collisions:',
            collisionLegend.map(
              (c) =>
                `${c.id}: ${c.blockA}↔${c.blockB}(${c.layer === 'top' ? 'Top' : c.layer === 'bottom' ? 'Bot' : 'Both'} ${c.overlapMm})`,
            ),
            widthPx - 36,
            'bold 11.5px sans-serif',
          )
        : [];

    const rowHBlock = 19;
    const rowHText = 17;
    const neededLegendH =
      14 +
      Math.max(1, blockRows.length) * rowHBlock +
      4 +
      bundleLines.length * rowHText +
      (powerLines.length > 0 ? 4 + powerLines.length * rowHText : 0) +
      (collisionLines.length > 0 ? 4 + collisionLines.length * rowHText : 0) +
      10;

    const plotTop0 = showTitleBar ? 74 : 50;
    const legendTopGap = 14;
    const legendH = Math.max(isDualPanel ? 86 : 78, neededLegendH);
    const heightPx = plotTop0 + macroGrid.totalPlotsH + legendTopGap + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#E2E8F0';
    ctx.fillRect(0, 0, widthPx, heightPx);

    const panels = macroGrid.panels;

    // Compute world viewport bounds (either tight zoom clamp or full board + placed blocks)
    let minX = args.boardBoundsNm.minXNm / 1e6;
    let minY = args.boardBoundsNm.minYNm / 1e6;
    let maxX = args.boardBoundsNm.maxXNm / 1e6;
    let maxY = args.boardBoundsNm.maxYNm / 1e6;
    if (hasZoom && zr) {
      const spanX = zr.maxXMm - zr.minXMm;
      const spanY = zr.maxYMm - zr.minYMm;
      const padX = Math.max(0.4, spanX * 0.04);
      const padY = Math.max(0.4, spanY * 0.04);
      minX = zr.minXMm - padX;
      maxX = zr.maxXMm + padX;
      minY = zr.minYMm - padY;
      maxY = zr.maxYMm + padY;
    } else {
      for (const pb of args.placedBlocks) {
        if (pb.aabb.minX < minX) minX = pb.aabb.minX;
        if (pb.aabb.minY < minY) minY = pb.aabb.minY;
        if (pb.aabb.maxX > maxX) maxX = pb.aabb.maxX;
        if (pb.aabb.maxY > maxY) maxY = pb.aabb.maxY;
      }
      const pad = Math.max(3, Math.max(maxX - minX, maxY - minY) * 0.08);
      minX -= pad;
      maxX += pad;
      minY -= pad;
      maxY += pad;
    }
    const minSpan = hasZoom ? 2 : 10;
    const scale = Math.min(panels[0].plotW / Math.max(minSpan, maxX - minX), panels[0].plotH / Math.max(minSpan, maxY - minY));
    const cxMm = (minX + maxX) / 2;
    const cyMm = (minY + maxY) / 2;

    // Header
    const bw = (args.boardBoundsNm.maxXNm - args.boardBoundsNm.minXNm) / 1e6;
    const bh = (args.boardBoundsNm.maxYNm - args.boardBoundsNm.minYNm) / 1e6;
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const zoomTag = hasZoom && zr
      ? `MACRO ZOOM [${zr.minXMm.toFixed(1)}..${zr.maxXMm.toFixed(1)}, ${zr.minYMm.toFixed(1)}..${zr.maxYMm.toFixed(1)}mm]`
      : `MACRO PACK  Board ${bw.toFixed(1)}×${bh.toFixed(1)}mm`;
    const dualTag =
      singleRenderLayer !== null
        ? `  [SINGLE ${getCopperLayerMeta(singleRenderLayer).shortTitle}]`
        : macroLayers.length > 2
          ? `  [SPLIT ${macroLayers.map((l) => getCopperLayerMeta(l).code).join('+')}]`
          : isDualPanel
            ? '  [DUAL-SIDE TOP/BOT]'
            : '';
    ctx.fillText(
      `${zoomTag}${dualTag}  Blocks=${args.placedBlocks.length}${args.headerNote ? `  | ${args.headerNote}` : ''}`,
      panels[0].plotLeft,
      19,
    );

    // Pre-check board containment violations once
    const outOfBoardBlockSet = new Set<number>();
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      const chk = checkNonRectInsideBoard(
        pb.collisionRects,
        args.boardBoundsNm,
        args.boardPolygonNm,
        args.boardHolesNm,
        edgeMm,
        pb.pinned ? { allowPinnedOverhangMm: 4.0 } : undefined,
      );
      if (!chk.inside) outOfBoardBlockSet.add(i);
    }

    const renderMacroPanel = (panel: (typeof panels)[number]) => {
      const { plotLeft, plotTop, plotW, plotH, layerId } = panel;
      const mode: 'all' | 'top' | 'bottom' | 'inner' =
        layerId === null ? 'all' : layerId === 1 ? 'top' : layerId === 2 ? 'bottom' : 'inner';
      const plotRight = plotLeft + plotW;
      const plotBottom = plotTop + plotH;
      const toPxX = (xMm: number) => plotLeft + plotW / 2 + (xMm - cxMm) * scale;
      const toPxY = (yMm: number) => plotTop + plotH / 2 - (yMm - cyMm) * scale;
      const isRectActiveOnPanel = (layer?: number): boolean => {
        if (mode === 'all') return true;
        if (mode === 'inner') return layer === 3 || layer === 12;
        if (layer === undefined || layer === 3 || layer === 12) return true;
        return mode === 'top' ? layer === 1 : layer === 2;
      };

      if (showTitleBar && panel.title) {
        drawPanelTitleBar(ctx, plotLeft, plotTop - 28, panel.title, panel.accent);
      }

      // Outer drafting viewport
      ctx.fillStyle = '#F1F5F9';
      ctx.fillRect(plotLeft, plotTop, plotW, plotH);

      ctx.save();
      ctx.beginPath();
      ctx.rect(plotLeft, plotTop, plotW, plotH);
      ctx.clip();

      // 1. Board outline interior (clean white)
      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = '#0F172A';
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      if (args.boardPolygonNm && args.boardPolygonNm.length >= 3) {
        args.boardPolygonNm.forEach((pt, idx) => {
          const px = toPxX(pt.xNm / 1e6);
          const py = toPxY(pt.yNm / 1e6);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
      } else {
        const bx1 = toPxX(args.boardBoundsNm.minXNm / 1e6);
        const by1 = toPxY(args.boardBoundsNm.maxYNm / 1e6);
        const bx2 = toPxX(args.boardBoundsNm.maxXNm / 1e6);
        const by2 = toPxY(args.boardBoundsNm.minYNm / 1e6);
        ctx.rect(bx1, by1, bx2 - bx1, by2 - by1);
      }
      ctx.fill();
      ctx.stroke();
      ctx.restore();

      // 2. Mounting holes / cutouts (dark slate hatched)
      for (const hole of args.boardHolesNm ?? []) {
        if (hole.length < 3) continue;
        ctx.save();
        ctx.beginPath();
        let hMinX = Infinity;
        let hMinY = Infinity;
        let hMaxX = -Infinity;
        let hMaxY = -Infinity;
        hole.forEach((pt, idx) => {
          const px = toPxX(pt.xNm / 1e6);
          const py = toPxY(pt.yNm / 1e6);
          if (px < hMinX) hMinX = px;
          if (px > hMaxX) hMaxX = px;
          if (py < hMinY) hMinY = py;
          if (py > hMaxY) hMaxY = py;
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.fillStyle = '#475569';
        ctx.fill();
        ctx.clip();
        ctx.strokeStyle = '#94A3B8';
        ctx.lineWidth = 1.4;
        const chMinX = Math.max(plotLeft, hMinX);
        const chMaxX = Math.min(plotRight, hMaxX);
        const chMinY = Math.max(plotTop, hMinY);
        const chMaxY = Math.min(plotBottom, hMaxY);
        for (let d = -(chMaxY - chMinY), iter = 0; d < chMaxX - chMinX + (chMaxY - chMinY) && iter < 400; d += 7, iter++) {
          ctx.beginPath();
          ctx.moveTo(chMinX + d, chMinY);
          ctx.lineTo(chMinX + d - (chMaxY - chMinY), chMaxY);
          ctx.stroke();
        }
        ctx.restore();
        ctx.save();
        ctx.strokeStyle = '#0F172A';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        hole.forEach((pt, idx) => {
          const px = toPxX(pt.xNm / 1e6);
          const py = toPxY(pt.yNm / 1e6);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.stroke();
        ctx.restore();
      }

      // 3. Static obstacles (ghosted if on opposite side in dual-panel mode)
      for (const obs of args.staticObstacles ?? []) {
        const obb = obs.obb ?? aabbToObbMm(obs);
        const cxPx = toPxX(obb.cx);
        const cyPx = toPxY(obb.cy);
        const w = Math.max(4, obb.halfW * 2 * scale);
        const h = Math.max(4, obb.halfH * 2 * scale);
        const active = isRectActiveOnPanel(obs.layer);
        ctx.save();
        ctx.translate(cxPx, cyPx);
        if (isNonCardinalAngleDeg(obb.angleDeg)) {
          ctx.rotate((-obb.angleDeg * Math.PI) / 180);
        }
        if (active) {
          ctx.fillStyle = '#CBD5E1';
          ctx.strokeStyle = '#64748B';
          ctx.lineWidth = 1.4;
        } else {
          ctx.fillStyle = 'rgba(226, 232, 240, 0.22)';
          ctx.strokeStyle = '#CBD5E1';
          ctx.lineWidth = 1.1;
          ctx.setLineDash([3, 3]);
        }
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
        if (active && obs.ref && (showPassiveRefs ? w >= 18 : w >= 28)) {
          drawHaloText(ctx, obs.ref, cxPx, cyPx, 'bold 10px sans-serif', '#475569', 2.5);
        }
      }

      // 4a. In dual-panel mode, paint opposite-side block sub-rects FIRST as faint light-gray dotted reference outlines
      if (mode !== 'all') {
        for (let i = 0; i < args.placedBlocks.length; i++) {
          const pb = args.placedBlocks[i];
          for (const rc of pb.collisionRects) {
            if (isRectActiveOnPanel(rc.layer)) continue;
            const obb = rc.obb ?? aabbToObbMm(rc);
            const cxPx = toPxX(obb.cx);
            const cyPx = toPxY(obb.cy);
            const w = Math.max(5, obb.halfW * 2 * scale);
            const h = Math.max(5, obb.halfH * 2 * scale);
            ctx.save();
            ctx.translate(cxPx, cyPx);
            if (isNonCardinalAngleDeg(obb.angleDeg)) {
              ctx.rotate((-obb.angleDeg * Math.PI) / 180);
            }
            ctx.fillStyle = 'rgba(226, 232, 240, 0.22)';
            ctx.strokeStyle = '#CBD5E1';
            ctx.lineWidth = 1.2;
            ctx.setLineDash([3, 3]);
            ctx.fillRect(-w / 2, -h / 2, w, h);
            ctx.strokeRect(-w / 2, -h / 2, w, h);
            ctx.restore();
          }
        }
      }

      // 4b. Paint ONLY true compound `collisionRects[]` for each block (NEVER fake AABB!)
      for (let i = 0; i < args.placedBlocks.length; i++) {
        const pb = args.placedBlocks[i];
        const pal = BLOCK_PALETTE[i % BLOCK_PALETTE.length];
        const activeRectIndices: number[] = [];
        let anchorRectIdx = -1;
        let bestRectArea = -1;
        for (let ri = 0; ri < pb.collisionRects.length; ri++) {
          const r = pb.collisionRects[ri];
          if (!isRectActiveOnPanel(r.layer)) continue;
          activeRectIndices.push(ri);
          const a = (r.maxX - r.minX) * (r.maxY - r.minY);
          if (a > bestRectArea) {
            bestRectArea = a;
            anchorRectIdx = ri;
          }
        }
        if (activeRectIndices.length === 0) continue;

        // Faint AABB guide only if non-rectangular (fillRatio < 0.85) so concavity is obvious
        if (pb.fillRatio < 0.85 && mode === 'all') {
          ctx.save();
          ctx.strokeStyle = pal.stroke;
          ctx.globalAlpha = 0.25;
          ctx.setLineDash([4, 4]);
          ctx.lineWidth = 1;
          const ax1 = toPxX(pb.aabb.minX);
          const ay1 = toPxY(pb.aabb.maxY);
          ctx.strokeRect(ax1, ay1, toPxX(pb.aabb.maxX) - ax1, toPxY(pb.aabb.minY) - ay1);
          ctx.restore();
        }

        for (const ri of activeRectIndices) {
          const rc = pb.collisionRects[ri];
          const obb = rc.obb ?? aabbToObbMm(rc);
          const cxPx = toPxX(obb.cx);
          const cyPx = toPxY(obb.cy);
          const w = Math.max(5, obb.halfW * 2 * scale);
          const h = Math.max(5, obb.halfH * 2 * scale);
          ctx.save();
          ctx.translate(cxPx, cyPx);
          if (isNonCardinalAngleDeg(obb.angleDeg)) {
            ctx.rotate((-obb.angleDeg * Math.PI) / 180);
          }
          ctx.fillStyle = pal.fill;
          ctx.strokeStyle = pal.stroke;
          ctx.lineWidth = 2;
          if (mode === 'all' && rc.layer === 2) ctx.setLineDash([5, 3]);
          ctx.fillRect(-w / 2, -h / 2, w, h);
          ctx.strokeRect(-w / 2, -h / 2, w, h);
          ctx.restore();

          if (rc.ref && ri !== anchorRectIdx) {
            const allowRefText = showPassiveRefs
              ? Math.max(w, h) >= 20 && Math.min(w, h) >= 11
              : MACRO_LARGE_REF_RE.test(rc.ref) && Math.max(w, h) >= 34 && Math.min(w, h) >= 16;
            if (allowRefText) {
              drawHaloText(ctx, rc.ref, cxPx, cyPx, 'bold 10px sans-serif', '#334155', 2.5);
            }
          }
        }

        // 4c. Optional inherited intra-block copper traces & vias (disabled by default in full-board macro view; auto-enabled on tight zoom!)
        if (showLocalCopper) {
          const localTracksWorld = pb.localTracksWorld ?? [];
          const localViasWorld = pb.localViasWorld ?? [];
          if (localTracksWorld.length > 0 || localViasWorld.length > 0) {
            ctx.save();
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            const filteredTracks = localTracksWorld.filter((tr) => {
              if (layerId !== null) return tr.layer === layerId;
              return true;
            });
            const sortedTracks = [...filteredTracks].sort(
              (a, b) => (a.layer === 2 ? 0 : a.layer === 1 ? 100 : a.layer) - (b.layer === 2 ? 0 : b.layer === 1 ? 100 : b.layer),
            );
            for (const tr of sortedTracks) {
              if (tr.pointsMm.length < 2) continue;
              const lMeta = getCopperLayerMeta(tr.layer);
              ctx.strokeStyle = lMeta.color;
              ctx.globalAlpha = tr.layer === 2 ? (mode === 'bottom' ? 0.82 : 0.62) : 0.8;
              ctx.lineWidth = Math.max(1.2, tr.widthMm * scale);
              if (layerId === null && lMeta.dash.length > 0) ctx.setLineDash(lMeta.dash);
              else ctx.setLineDash([]);
              ctx.beginPath();
              tr.pointsMm.forEach(([px, py], idx) => {
                const x = toPxX(px);
                const y = toPxY(py);
                if (idx === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
              });
              ctx.stroke();
            }
            ctx.setLineDash([]);
            for (const v of localViasWorld) {
              const vx = toPxX(v.xMm);
              const vy = toPxY(v.yMm);
              const rOut = Math.max(2.2, (v.diameterMm * scale) / 2);
              const rHole = Math.max(1.0, (v.holeMm * scale) / 2);
              ctx.globalAlpha = 0.9;
              ctx.fillStyle = '#0F172A';
              ctx.beginPath();
              ctx.arc(vx, vy, rOut, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = '#FFFFFF';
              ctx.beginPath();
              ctx.arc(vx, vy, rHole, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.restore();
          }
        }
      }

      // 5. Purified bundled inter-block flylines (minor unlabeled links first, then top-16 labeled bundles)
      const bundleVisibleOnPanel = (b: PairBundleRecord): boolean => {
        if (mode === 'inner') return false;
        if (mode !== 'bottom') return true;
        return blockSideTags[b.aIdx] !== 'T' || blockSideTags[b.bIdx] !== 'T';
      };

      for (const b of minorBundles) {
        if (!bundleVisibleOnPanel(b)) continue;
        const style = NET_CATEGORY_STYLE[b.bestCat];
        ctx.save();
        ctx.strokeStyle = !b.hasSignalNet ? '#E11D48' : style.color;
        ctx.lineWidth = 1.2;
        ctx.globalAlpha = 0.28;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(toPxX(b.ax), toPxY(b.ay));
        ctx.lineTo(toPxX(b.bx), toPxY(b.by));
        ctx.stroke();
        ctx.restore();
      }

      for (let bi = 0; bi < labeledBundles.length; bi++) {
        const b = labeledBundles[bi];
        if (!bundleVisibleOnPanel(b)) continue;
        const bundleId = bi + 1;
        const isP2PPowerOnly = !b.hasSignalNet;
        const style = NET_CATEGORY_STYLE[b.bestCat];
        const strokeColor = isP2PPowerOnly ? '#E11D48' : style.color;
        const x1 = toPxX(b.ax);
        const y1 = toPxY(b.ay);
        const x2 = toPxX(b.bx);
        const y2 = toPxY(b.by);
        ctx.save();
        ctx.strokeStyle = strokeColor;
        if (isP2PPowerOnly) {
          ctx.lineWidth = 1.6;
          ctx.globalAlpha = 0.72;
          ctx.setLineDash([5, 4]);
        } else {
          ctx.lineWidth = Math.min(4.8, 1.8 + b.nets.length * 0.55);
          ctx.globalAlpha = 0.86;
        }
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();
        ctx.restore();
        const label = b.nets.length > 1 ? `[${bundleId}]×${b.nets.length}` : `[${bundleId}]`;
        drawPillBadge(ctx, (x1 + x2) / 2, (y1 + y2) / 2, label, strokeColor);
      }

      // 6. Highlight board outline violations (`OUT`) & precise sub-rect inter-block collisions (`C1..CN`)
      for (const idx of outOfBoardBlockSet) {
        const pb = args.placedBlocks[idx];
        if (mode === 'bottom' && blockSideTags[idx] === 'T') continue;
        if (mode === 'top' && blockSideTags[idx] === 'B') continue;
        const ax1 = toPxX(pb.aabb.minX);
        const ay1 = toPxY(pb.aabb.maxY);
        ctx.save();
        ctx.strokeStyle = '#FF006E';
        ctx.lineWidth = 3.2;
        ctx.strokeRect(ax1, ay1, toPxX(pb.aabb.maxX) - ax1, toPxY(pb.aabb.minY) - ay1);
        ctx.restore();
        drawPillBadge(ctx, (ax1 + toPxX(pb.aabb.maxX)) / 2, ay1 - 8, 'OUT', '#FF006E', '#FFFFFF', '#FF006E');
      }

      const badgeOffsets: ReadonlyArray<[number, number]> = [
        [20, -16],
        [-20, -16],
        [20, 16],
        [-20, 16],
      ];
      for (let ci = 0; ci < collisionRecords.length; ci++) {
        const rec = collisionRecords[ci];
        if (mode === 'top' && rec.layer === 'bottom') continue;
        if (mode === 'bottom' && rec.layer === 'top') continue;

        let drewBox = false;
        for (const bx of rec.boxes) {
          if (mode === 'top' && bx.layer === 'bottom') continue;
          if (mode === 'bottom' && bx.layer === 'top') continue;
          const x1 = toPxX(bx.minX);
          const y1 = toPxY(bx.maxY);
          const rawW = toPxX(bx.maxX) - x1;
          const rawH = toPxY(bx.minY) - y1;
          const w = Math.max(10, rawW);
          const h = Math.max(10, rawH);
          const cx = x1 + rawW * 0.5;
          const cy = y1 + rawH * 0.5;
          drawHatchedRect(
            ctx,
            cx - w * 0.5,
            cy - h * 0.5,
            w,
            h,
            'rgba(255,0,110,0.28)',
            '#FF006E',
            '#FF006E',
            widthPx,
            heightPx,
          );
          drewBox = true;
        }
        if (!drewBox) continue;

        const anchorPxX = toPxX(rec.anchorXMm);
        const anchorPxY = toPxY(rec.anchorYMm);
        const [ox, oy] = badgeOffsets[ci % badgeOffsets.length];
        const badgeX = Math.max(plotLeft + 18, Math.min(plotRight - 18, anchorPxX + ox));
        const badgeY = Math.max(plotTop + 12, Math.min(plotBottom - 12, anchorPxY + oy));
        ctx.save();
        ctx.strokeStyle = '#FF006E';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(anchorPxX, anchorPxY);
        ctx.lineTo(badgeX, badgeY);
        ctx.stroke();
        ctx.restore();
        drawPillBadge(ctx, badgeX, badgeY, rec.id, '#FF006E', '#FFFFFF', '#FF006E');
      }

      // 7. Block ID badges anchored on largest active sub-rect (never floating in hollow ring hole!)
      for (let i = 0; i < args.placedBlocks.length; i++) {
        const pb = args.placedBlocks[i];
        const sideTag = blockSideTags[i];
        if (mode === 'top' && sideTag === 'B') continue;
        if (mode === 'bottom' && sideTag === 'T') continue;
        const pal = BLOCK_PALETTE[i % BLOCK_PALETTE.length];
        let anchorRect: BlockRectMm | undefined;
        let bestArea = -1;
        for (const rc of pb.collisionRects) {
          if (!isRectActiveOnPanel(rc.layer)) continue;
          const area = (rc.maxX - rc.minX) * (rc.maxY - rc.minY);
          if (area > bestArea) {
            bestArea = area;
            anchorRect = rc;
          }
        }
        const lx = anchorRect ? toPxX((anchorRect.minX + anchorRect.maxX) / 2) : toPxX(pb.originXMm);
        const ly = anchorRect ? toPxY((anchorRect.minY + anchorRect.maxY) / 2) : toPxY(pb.originYMm);
        const rotStr = pb.rotationDeg ? ` ${pb.rotationDeg}°` : '';
        const sideStr = isDoubleSided ? ` [${sideTag}]` : '';
        const tag = `${pb.blockId}${rotStr}${sideStr}`;
        drawPillBadge(ctx, lx, ly, tag, pal.stroke, '#FFFFFF', pal.badge);
      }

      ctx.restore();

      // Draw crisp rulers & panel frame outside clip so ticks/numbers are never obscured
      drawRulers(ctx, plotLeft, plotTop, plotW, plotH, minX, maxX, minY, maxY, toPxX, toPxY);
    };

    for (const panel of panels) {
      renderMacroPanel(panel);
    }

    // 8. Dynamic un-truncated multi-row bottom legend bar
    const legendY0 = heightPx - legendH;
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, legendY0, widthPx, legendH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, legendY0);
    ctx.lineTo(widthPx, legendY0);
    ctx.stroke();

    let curY = legendY0 + 18;
    for (const row of blockRows) {
      let bx = 18;
      for (const cell of row) {
        ctx.fillStyle = cell.item.color;
        ctx.fillRect(bx, curY - 6, 12, 12);
        ctx.fillStyle = '#0F172A';
        ctx.font = 'bold 11px sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(cell.label, bx + 16, curY);
        bx += cell.entryW;
      }
      curY += rowHBlock;
    }

    curY += 4;
    ctx.fillStyle = '#334155';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (const line of bundleLines) {
      ctx.fillText(line, 18, curY);
      curY += rowHText;
    }

    if (powerLines.length > 0) {
      curY += 4;
      ctx.fillStyle = '#9F1239';
      ctx.font = '11.5px sans-serif';
      for (const line of powerLines) {
        ctx.fillText(line, 18, curY);
        curY += rowHText;
      }
    }

    if (collisionLines.length > 0) {
      curY += 4;
      ctx.fillStyle = '#BE123C';
      ctx.font = 'bold 11.5px sans-serif';
      for (const line of collisionLines) {
        ctx.fillText(line, 18, curY);
        curY += rowHText;
      }
    }

    const pngBase64 = canvas.toBuffer('image/png').toString('base64');
    return {
      pngBase64,
      widthPx,
      heightPx,
      netLegend,
      renderedLayers: macroLayers.length > 0 ? macroLayers : [1],
      renderMode: singleRenderLayer !== null ? 'single_layer' : macroLayers.length > 1 ? 'split' : 'all',
      blockLegend,
      collisionLegend,
      ...(powerRailsSummary ? { powerRailsSummary } : {}),
    };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderMacroPackColorPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Render an In-Situ Regional Rework Sandbox (`place.rework_region`) preview PNG.
 * Shows the zoomed surgical window + 3.5 mm live exterior context:
 * - Frozen exterior parts & surviving exterior copper tracks strictly filtered per copper layer;
 * - Cyan dashed `reworkBox` perimeter + gold diamonds at per-layer Boundary Anchor Terminals (`E_out`);
 * - Movable rework parts in high-contrast Top/Bottom colors with scaled pads & RefDes;
 * - Newly routed tracks (real physical widths, strict per-layer isolation) + surviving & new vias;
 * - Fluorescent magenta dashed ratlines for remaining unresolved connections & congestion hotspots.
 * Automatically renders strict per-layer split panels (`TOP L1 / INNER1 L15 / INNER2 L16 / BOTTOM L2`, 2-col grid)
 * so inner layers NEVER bleed onto TOP/BOTTOM, OR renders a single requested copper layer when `renderLayer` is set.
 */
export async function renderRegionReworkPng(args: {
  visual: RegionReworkVisualPayload;
  headerNote?: string;
  /** Optional single-layer filter (`1=Top, 2=Bottom, 15..20=Inner1..Inner6`); omit for default multi-layer split-panel. */
  renderLayer?: number | null;
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const { visual } = args;
    const { virtualScene, reworkBoxNm, movableRefKeys, boundaryAnchors, addedTracks, addedVias, unresolvedRatlines, hotspots } = visual;

    const singleRenderLayer = parseRenderLayerFilter(args.renderLayer);

    // Viewport: reworkBox + 3.5 mm real neighbor context, clamped softly to board + 1.5 mm
    const apronNm = 3_500_000;
    const viewMinX = Math.max(virtualScene.board.minXNm - 1_500_000, reworkBoxNm.minXNm - apronNm) / 1e6;
    const viewMaxX = Math.min(virtualScene.board.maxXNm + 1_500_000, reworkBoxNm.maxXNm + apronNm) / 1e6;
    const viewMinY = Math.max(virtualScene.board.minYNm - 1_500_000, reworkBoxNm.minYNm - apronNm) / 1e6;
    const viewMaxY = Math.min(virtualScene.board.maxYNm + 1_500_000, reworkBoxNm.maxYNm + apronNm) / 1e6;
    const spanX = Math.max(4, viewMaxX - viewMinX);
    const spanY = Math.max(4, viewMaxY - viewMinY);

    const viewBoxNm: BoundsNm = {
      minXNm: Math.round(viewMinX * 1e6),
      minYNm: Math.round(viewMinY * 1e6),
      maxXNm: Math.round(viewMaxX * 1e6),
      maxYNm: Math.round(viewMaxY * 1e6),
    };
    const boxHit = (b: BoundsNm) =>
      b.maxXNm >= viewBoxNm.minXNm &&
      b.minXNm <= viewBoxNm.maxXNm &&
      b.maxYNm >= viewBoxNm.minYNm &&
      b.minYNm <= viewBoxNm.maxYNm;
    const segHitsView = (axNm: number, ayNm: number, bxNm: number, byNm: number) =>
      Math.max(axNm, bxNm) >= viewBoxNm.minXNm &&
      Math.min(axNm, bxNm) <= viewBoxNm.maxXNm &&
      Math.max(ayNm, byNm) >= viewBoxNm.minYNm &&
      Math.min(ayNm, byNm) <= viewBoxNm.maxYNm;

    const visibleParts = virtualScene.parts.filter((p) => boxHit(p.bounds) && (p.addIntoBom !== false || p.pins.length > 0));
    const visibleExteriorTracks = (virtualScene.tracks ?? []).filter((tr) =>
      segHitsView(tr.a.xNm, tr.a.yNm, tr.b.xNm, tr.b.yNm),
    );
    const visibleExteriorVias = (virtualScene.vias ?? []).filter(
      (v) =>
        v.xNm >= viewBoxNm.minXNm &&
        v.xNm <= viewBoxNm.maxXNm &&
        v.yNm >= viewBoxNm.minYNm &&
        v.yNm <= viewBoxNm.maxYNm,
    );

    // Collect every active copper layer in viewport (Top=1, Inner1..6=15..20, Bottom=2) for default split-panel rendering!
    const activeLayerSet = new Set<number>();
    if (visibleParts.some((p) => p.layer !== 2)) activeLayerSet.add(1);
    if (visibleParts.some((p) => p.layer === 2 && movableRefKeys.has(normalizeRefKey(p.ref)))) activeLayerSet.add(2);
    for (const tr of addedTracks) activeLayerSet.add(tr.layer);
    for (const tr of visibleExteriorTracks) activeLayerSet.add(tr.layer);
    for (const anc of boundaryAnchors) activeLayerSet.add(anc.layer);
    for (const h of hotspots) activeLayerSet.add(h.layer);
    if (activeLayerSet.size === 0) activeLayerSet.add(1);

    const renderedLayers =
      singleRenderLayer !== null ? [singleRenderLayer] : sortCopperLayersStackup(activeLayerSet);
    const isMultiPanel = renderedLayers.length > 1;

    // Assign discrete semantic colors to active nets
    const activeNetSet = new Set<string>();
    for (const tr of addedTracks) if (tr.net && !isGndNet(tr.net)) activeNetSet.add(tr.net);
    for (const u of unresolvedRatlines) if (u.net && !isGndNet(u.net)) activeNetSet.add(u.net);
    for (const a of boundaryAnchors) if (a.net && !isGndNet(a.net)) activeNetSet.add(a.net);
    const activeNets = [...activeNetSet]
      .map((net) => ({ net, cat: classifyNetCategory(net) }))
      .sort((a, b) => NET_CATEGORY_STYLE[b.cat].priority - NET_CATEGORY_STYLE[a.cat].priority || a.net.localeCompare(b.net));
    const netColorByName = new Map<string, string>();
    const netLegend: ColorBlockRenderResult['netLegend'] = [];
    for (let i = 0; i < activeNets.length; i++) {
      const style = NET_CATEGORY_STYLE[activeNets[i].cat];
      netColorByName.set(activeNets[i].net, style.color);
      netLegend.push({ id: i + 1, net: activeNets[i].net, category: style.label, color: style.color });
    }

    const grid = buildSplitPanelGrid({
      layers: renderedLayers,
      singleMode: singleRenderLayer !== null,
      topOffsetPx: 74,
      singlePlotH: isMultiPanel ? 560 : 620,
      rowPlotH: 430,
      colGapPx: 64,
      rowGapPx: 54,
      leftMarginPx: 56,
      rightMarginPx: 24,
    });
    const widthPx = grid.widthPx;
    const measureCtx = createCanvas(16, 16).getContext('2d');
    const netLines =
      netLegend.length > 0
        ? wrapLegendTokens(
            measureCtx,
            'Rework Nets:',
            netLegend.map((n) => `${n.id}:${n.net}`),
            widthPx - 36,
            '12px sans-serif',
          )
        : ['Rework Nets: (geometry-only / no signal tracks)'];

    const plotTop0 = 74;
    const legendTopGap = 14;
    const legendH = Math.max(88, 38 + netLines.length * 18 + (visual.collisionErrors.length > 0 ? 22 : 0));
    const heightPx = plotTop0 + grid.totalPlotsH + legendTopGap + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    // Header
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const layerHeaderTag =
      singleRenderLayer !== null
        ? `Single Layer: ${getCopperLayerMeta(singleRenderLayer).shortTitle}`
        : `Layers(${renderedLayers.length}): ${renderedLayers.map((l) => getCopperLayerMeta(l).code).join(' | ')}`;
    const baseHeader =
      args.headerNote ??
      `In-Situ Rework Sandbox | Box (${(reworkBoxNm.minXNm / 1e6).toFixed(1)},${(reworkBoxNm.minYNm / 1e6).toFixed(1)})..(${(reworkBoxNm.maxXNm / 1e6).toFixed(1)},${(reworkBoxNm.maxYNm / 1e6).toFixed(1)}) mm | Unresolved: ${unresolvedRatlines.length}`;
    ctx.fillText(`${baseHeader} | ${layerHeaderTag}`, 16, 20);

    for (const panel of grid.panels) {
      const layerId = panel.layerId ?? 1;
      const lMeta = getCopperLayerMeta(layerId);
      const isInnerPanel = lMeta.isInner;
      drawPanelTitleBar(ctx, panel.plotLeft, panel.plotTop - 26, panel.title, panel.accent);

      const scale = Math.min((panel.plotW - 16) / spanX, (panel.plotH - 16) / spanY);
      const drawW = spanX * scale;
      const drawH = spanY * scale;
      const offX = panel.plotLeft + (panel.plotW - drawW) * 0.5;
      const offY = panel.plotTop + (panel.plotH - drawH) * 0.5;
      const toPxX = (xMm: number) => offX + (xMm - viewMinX) * scale;
      const toPxY = (yMm: number) => offY + (viewMaxY - yMm) * scale;

      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH);
      ctx.beginPath();
      ctx.rect(panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH);
      ctx.clip();

      // 1. Board outline
      ctx.strokeStyle = '#9333EA';
      ctx.lineWidth = 2.2;
      if (virtualScene.boardPolygon && virtualScene.boardPolygon.length >= 3) {
        ctx.beginPath();
        for (let i = 0; i < virtualScene.boardPolygon.length; i++) {
          const p = virtualScene.boardPolygon[i];
          const px = toPxX(p.xNm / 1e6);
          const py = toPxY(p.yNm / 1e6);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.stroke();
      } else {
        const bx = toPxX(virtualScene.board.minXNm / 1e6);
        const by = toPxY(virtualScene.board.maxYNm / 1e6);
        const bw = ((virtualScene.board.maxXNm - virtualScene.board.minXNm) / 1e6) * scale;
        const bh = ((virtualScene.board.maxYNm - virtualScene.board.minYNm) / 1e6) * scale;
        ctx.strokeRect(bx, by, bw, bh);
      }

      // 2. Congestion hotspots (strictly filtered to this panel's copper layer!)
      for (const h of hotspots) {
        if (h.layer !== layerId) continue;
        const hx = toPxX(h.boundsNm.minXNm / 1e6);
        const hy = toPxY(h.boundsNm.maxYNm / 1e6);
        const hw = Math.max(8, ((h.boundsNm.maxXNm - h.boundsNm.minXNm) / 1e6) * scale);
        const hh = Math.max(8, ((h.boundsNm.maxYNm - h.boundsNm.minYNm) / 1e6) * scale);
        drawHatchedRect(ctx, hx, hy, hw, hh, 'rgba(255,0,110,0.12)', 'rgba(255,0,110,0.45)', '#FF006E', widthPx, heightPx);
      }

      // 3. Frozen exterior surviving tracks (strictly filtered to `tr.layer === layerId`!)
      for (const tr of visibleExteriorTracks) {
        if (tr.layer !== layerId) continue;
        const ax = toPxX(tr.a.xNm / 1e6);
        const ay = toPxY(tr.a.yNm / 1e6);
        const bx = toPxX(tr.b.xNm / 1e6);
        const by = toPxY(tr.b.yNm / 1e6);
        ctx.save();
        ctx.strokeStyle = lMeta.mutedColor;
        ctx.lineWidth = Math.max(1.2, (tr.widthNm / 1e6) * scale);
        ctx.lineCap = 'round';
        if (lMeta.dash.length > 0) ctx.setLineDash(lMeta.dash);
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        ctx.restore();
      }

      // 4. Parts (on inner panels draw faint ghost bodies + THT pads only; on outer panels draw active-side vivid + opp-side faint)
      for (const part of visibleParts) {
        const isMovable = movableRefKeys.has(normalizeRefKey(part.ref));
        const isOnActiveSide =
          !isInnerPanel && ((layerId === 1 && part.layer !== 2) || (layerId === 2 && part.layer === 2));
        const px = toPxX(part.bounds.minXNm / 1e6);
        const py = toPxY(part.bounds.maxYNm / 1e6);
        const pw = Math.max(4, ((part.bounds.maxXNm - part.bounds.minXNm) / 1e6) * scale);
        const ph = Math.max(4, ((part.bounds.maxYNm - part.bounds.minYNm) / 1e6) * scale);

        ctx.save();
        if (!isMovable) {
          ctx.fillStyle = isOnActiveSide ? 'rgba(148,163,184,0.22)' : 'rgba(148,163,184,0.07)';
          ctx.strokeStyle = isInnerPanel ? '#CBD5E1' : '#64748B';
          ctx.lineWidth = isInnerPanel ? 0.9 : 1.2;
          ctx.setLineDash([4, 3]);
        } else if (!isOnActiveSide) {
          ctx.fillStyle = 'rgba(148,163,184,0.08)';
          ctx.strokeStyle = '#94A3B8';
          ctx.lineWidth = 1.0;
          ctx.setLineDash([3, 3]);
        } else if (part.layer === 2) {
          ctx.fillStyle = 'rgba(168,85,247,0.22)';
          ctx.strokeStyle = '#7E22CE';
          ctx.lineWidth = 1.8;
          ctx.setLineDash([5, 2]);
        } else if (part.pins.length >= 6) {
          ctx.fillStyle = 'rgba(59,130,246,0.22)';
          ctx.strokeStyle = '#1D4ED8';
          ctx.lineWidth = 2.0;
        } else {
          ctx.fillStyle = 'rgba(34,197,94,0.22)';
          ctx.strokeStyle = '#15803D';
          ctx.lineWidth = 1.6;
        }
        ctx.fillRect(px, py, pw, ph);
        ctx.strokeRect(px, py, pw, ph);
        ctx.restore();

        // Pads: strictly this panel's layer or through-hole (12 / 3)
        for (const pin of part.pins) {
          const isThru = pin.layer === 12 || pin.layer === 3 || Boolean(pin.holeWidthNm && pin.holeWidthNm > 0);
          const pinActive = isThru || (!isInnerPanel && ((layerId === 1 && pin.layer !== 2) || (layerId === 2 && pin.layer === 2)));
          if (!pinActive) continue;
          const bx = toPxX(pin.bounds.minXNm / 1e6);
          const by = toPxY(pin.bounds.maxYNm / 1e6);
          const bw = Math.max(2.5, ((pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6) * scale);
          const bh = Math.max(2.5, ((pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6) * scale);
          ctx.fillStyle = isGndNet(pin.net)
            ? '#334155'
            : isMovable
              ? netColorByName.get(pin.net) ?? '#DC2626'
              : '#94A3B8';
          ctx.fillRect(bx, by, bw, bh);
        }

        // RefDes label
        if (isOnActiveSide || (isInnerPanel && isMovable)) {
          drawHaloText(
            ctx,
            part.ref,
            px + pw * 0.5,
            py + ph * 0.5,
            isInnerPanel ? '10px sans-serif' : isMovable ? 'bold 11px sans-serif' : '10px sans-serif',
            isInnerPanel ? '#64748B' : isMovable ? '#0F172A' : '#475569',
            isInnerPanel ? 2 : 3,
          );
        }
      }

      // 5. Newly routed tracks (strictly `tr.layer === layerId`!)
      for (const tr of addedTracks) {
        if (tr.layer !== layerId) continue;
        const color = netColorByName.get(tr.net) ?? lMeta.color;
        const lw = Math.max(1.8, tr.widthMm * scale);
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        for (let i = 0; i < tr.pointsMm.length; i++) {
          const [x, y] = tr.pointsMm[i];
          if (i === 0) ctx.moveTo(toPxX(x), toPxY(y));
          else ctx.lineTo(toPxX(x), toPxY(y));
        }
        ctx.stroke();
        if (lMeta.coreColor) {
          ctx.strokeStyle = lMeta.coreColor;
          ctx.lineWidth = Math.max(1, lw * 0.3);
          ctx.setLineDash(lMeta.dash.length > 0 ? lMeta.dash : [4, 4]);
          ctx.stroke();
        }
        ctx.restore();
      }

      // 6a. Surviving exterior vias (muted slate ring so inner-layer stubs always show their via anchors!)
      for (const via of visibleExteriorVias) {
        const vx = toPxX(via.xNm / 1e6);
        const vy = toPxY(via.yNm / 1e6);
        const rOuter = Math.max(2.6, ((via.diameterNm / 1e6) * 0.5) * scale);
        const rInner = Math.max(1.1, ((via.holeNm / 1e6) * 0.5) * scale);
        ctx.save();
        ctx.fillStyle = 'rgba(100,116,139,0.75)';
        ctx.beginPath();
        ctx.arc(vx, vy, rOuter, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(vx, vy, rInner, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // 6b. Newly added vias (vivid amber ring with dark drill hole)
      for (const via of addedVias) {
        const vx = toPxX(via.xMm);
        const vy = toPxY(via.yMm);
        const rOuter = Math.max(3, (via.diameterMm * 0.5) * scale);
        const rInner = Math.max(1.4, (via.holeMm * 0.5) * scale);
        ctx.save();
        ctx.fillStyle = '#B45309';
        ctx.beginPath();
        ctx.arc(vx, vy, rOuter, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0F172A';
        ctx.beginPath();
        ctx.arc(vx, vy, rInner, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // 7. ReworkBox dashed cyan perimeter + gold Boundary Anchor diamonds (strictly `anc.layer === layerId`!)
      ctx.save();
      ctx.strokeStyle = '#0284C7';
      ctx.lineWidth = 2.0;
      ctx.setLineDash([7, 4]);
      const rbx = toPxX(reworkBoxNm.minXNm / 1e6);
      const rby = toPxY(reworkBoxNm.maxYNm / 1e6);
      const rbw = ((reworkBoxNm.maxXNm - reworkBoxNm.minXNm) / 1e6) * scale;
      const rbh = ((reworkBoxNm.maxYNm - reworkBoxNm.minYNm) / 1e6) * scale;
      ctx.strokeRect(rbx, rby, rbw, rbh);
      ctx.restore();

      for (const anc of boundaryAnchors) {
        if (anc.layer !== layerId) continue;
        const ax = toPxX(anc.pt.xNm / 1e6);
        const ay = toPxY(anc.pt.yNm / 1e6);
        ctx.save();
        ctx.fillStyle = '#F59E0B';
        ctx.strokeStyle = '#78350F';
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(ax, ay - 5);
        ctx.lineTo(ax + 5, ay);
        ctx.lineTo(ax, ay + 5);
        ctx.lineTo(ax - 5, ay);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }

      // 8. Remaining unresolved ratlines (magenta dashed — outer panels or single-layer mode)
      if (!isInnerPanel || singleRenderLayer !== null) {
        for (const ur of unresolvedRatlines) {
          ctx.save();
          ctx.strokeStyle = '#FF006E';
          ctx.lineWidth = 2.2;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(toPxX(ur.fromPt.xNm / 1e6), toPxY(ur.fromPt.yNm / 1e6));
          ctx.lineTo(toPxX(ur.toPt.xNm / 1e6), toPxY(ur.toPt.yNm / 1e6));
          ctx.stroke();
          ctx.restore();
        }
      }

      ctx.restore();
      drawRulers(ctx, panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH, viewMinX, viewMaxX, viewMinY, viewMaxY, toPxX, toPxY);
    }

    // Bottom legend
    const legendY0 = heightPx - legendH;
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, legendY0, widthPx, legendH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.beginPath();
    ctx.moveTo(0, legendY0);
    ctx.lineTo(widthPx, legendY0);
    ctx.stroke();

    ctx.fillStyle = '#334155';
    ctx.font = '11.5px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `Legend: Strict Per-Layer Split (${renderedLayers.map((l) => getCopperLayerMeta(l).shortTitle).join(' / ')}) | Dashed Cyan = Rework Box | Gold Diamond = Layer Anchor | Magenta Dashed = Unresolved`,
      18,
      legendY0 + 16,
    );
    let cy = legendY0 + 36;
    for (const line of netLines) {
      ctx.fillText(line, 18, cy);
      cy += 18;
    }
    if (visual.collisionErrors.length > 0) {
      ctx.fillStyle = '#BE123C';
      ctx.font = 'bold 11.5px sans-serif';
      ctx.fillText(`Collision/L1 Alerts: ${visual.collisionErrors.slice(0, 2).join(' | ')}`, 18, cy);
    }

    return {
      pngBase64: canvas.toBuffer('image/png').toString('base64'),
      widthPx,
      heightPx,
      netLegend,
      renderedLayers,
      renderMode: singleRenderLayer !== null ? 'single_layer' : isMultiPanel ? 'split' : 'all',
    };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderRegionReworkPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Dedicated Read-Only Multi-Layer Split-Panel & Single-Layer Copper Inspector (`analyze.render_layer`).
 *
 * Default: renders every active copper layer in physical stackup order (`L1, L15..L20, L2`) in a crisp
 * 2-column split grid with strict per-layer isolation.
 * Single-layer mode (`renderLayer: 1 | 2 | 15..20`): renders ONLY the requested copper layer at high resolution.
 */
export async function renderCopperLayerViewPng(args: {
  scene: Scene;
  /** Optional single-layer filter (`1=Top, 2=Bottom, 15..20=Inner1..Inner6`); omit for default multi-layer split-panel. */
  renderLayer?: number | null;
  /** Optional explicit layer list for split mode (e.g. `[15, 16]` to compare inner layers side-by-side). */
  layers?: number[];
  /** Optional viewport crop `[minXMm, minYMm, maxXMm, maxYMm]`. */
  bboxMm?: [number, number, number, number];
  /** Optional focus component refs (auto-computes padded viewport & highlights them). */
  refs?: string[];
  /** Optional highlighted nets (rendered vivid with pill badges; other nets muted). */
  nets?: string[];
  /** Show GND pours/fills as translucent tint on their owning copper layer (default: true). */
  includePours?: boolean;
  headerNote?: string;
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const { scene } = args;
    const singleRenderLayer = parseRenderLayerFilter(args.renderLayer);
    const focusRefKeys = new Set((args.refs ?? []).map((r) => normalizeRefKey(r)).filter(Boolean));
    const focusNetKeys = new Set((args.nets ?? []).map((n) => n.trim().toUpperCase()).filter(Boolean));
    const includePours = args.includePours !== false;

    // 1. Resolve viewport in mm
    let viewMinX = scene.board.minXNm / 1e6;
    let viewMaxX = scene.board.maxXNm / 1e6;
    let viewMinY = scene.board.minYNm / 1e6;
    let viewMaxY = scene.board.maxYNm / 1e6;
    if (args.bboxMm && args.bboxMm.length === 4 && args.bboxMm.every(Number.isFinite)) {
      viewMinX = Math.min(args.bboxMm[0], args.bboxMm[2]);
      viewMaxX = Math.max(args.bboxMm[0], args.bboxMm[2]);
      viewMinY = Math.min(args.bboxMm[1], args.bboxMm[3]);
      viewMaxY = Math.max(args.bboxMm[1], args.bboxMm[3]);
    } else if (focusRefKeys.size > 0 || focusNetKeys.size > 0) {
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const p of scene.parts) {
        const hitRef = focusRefKeys.has(normalizeRefKey(p.ref));
        const hitNet =
          focusNetKeys.size > 0 && p.pins.some((pin) => focusNetKeys.has((pin.net ?? '').trim().toUpperCase()));
        if (!hitRef && !hitNet) continue;
        x0 = Math.min(x0, p.bounds.minXNm / 1e6);
        y0 = Math.min(y0, p.bounds.minYNm / 1e6);
        x1 = Math.max(x1, p.bounds.maxXNm / 1e6);
        y1 = Math.max(y1, p.bounds.maxYNm / 1e6);
      }
      if (focusNetKeys.size > 0) {
        for (const tr of scene.tracks ?? []) {
          if (!focusNetKeys.has((tr.net ?? '').trim().toUpperCase())) continue;
          x0 = Math.min(x0, tr.a.xNm / 1e6, tr.b.xNm / 1e6);
          y0 = Math.min(y0, tr.a.yNm / 1e6, tr.b.yNm / 1e6);
          x1 = Math.max(x1, tr.a.xNm / 1e6, tr.b.xNm / 1e6);
          y1 = Math.max(y1, tr.a.yNm / 1e6, tr.b.yNm / 1e6);
        }
      }
      if (Number.isFinite(x0) && Number.isFinite(x1)) {
        const pad = Math.max(3.5, Math.max(x1 - x0, y1 - y0) * 0.14);
        viewMinX = Math.max(scene.board.minXNm / 1e6 - 2, x0 - pad);
        viewMaxX = Math.min(scene.board.maxXNm / 1e6 + 2, x1 + pad);
        viewMinY = Math.max(scene.board.minYNm / 1e6 - 2, y0 - pad);
        viewMaxY = Math.min(scene.board.maxYNm / 1e6 + 2, y1 + pad);
      }
    } else {
      const pad = Math.max(2, Math.max(viewMaxX - viewMinX, viewMaxY - viewMinY) * 0.04);
      viewMinX -= pad;
      viewMaxX += pad;
      viewMinY -= pad;
      viewMaxY += pad;
    }

    const spanX = Math.max(4, viewMaxX - viewMinX);
    const spanY = Math.max(4, viewMaxY - viewMinY);
    const viewBoxNm: BoundsNm = {
      minXNm: Math.round(viewMinX * 1e6),
      minYNm: Math.round(viewMinY * 1e6),
      maxXNm: Math.round(viewMaxX * 1e6),
      maxYNm: Math.round(viewMaxY * 1e6),
    };
    const boxHit = (b: BoundsNm) =>
      b.maxXNm >= viewBoxNm.minXNm &&
      b.minXNm <= viewBoxNm.maxXNm &&
      b.maxYNm >= viewBoxNm.minYNm &&
      b.minYNm <= viewBoxNm.maxYNm;
    const segHit = (ax: number, ay: number, bx: number, by: number) =>
      Math.max(ax, bx) >= viewBoxNm.minXNm &&
      Math.min(ax, bx) <= viewBoxNm.maxXNm &&
      Math.max(ay, by) >= viewBoxNm.minYNm &&
      Math.min(ay, by) <= viewBoxNm.maxYNm;

    const visibleParts = scene.parts.filter((p) => boxHit(p.bounds) && (p.addIntoBom !== false || p.pins.length > 0));
    const visibleTracks = (scene.tracks ?? []).filter((t) => segHit(t.a.xNm, t.a.yNm, t.b.xNm, t.b.yNm));
    const visibleVias = (scene.vias ?? []).filter(
      (v) =>
        v.xNm >= viewBoxNm.minXNm &&
        v.xNm <= viewBoxNm.maxXNm &&
        v.yNm >= viewBoxNm.minYNm &&
        v.yNm <= viewBoxNm.maxYNm,
    );
    const visiblePours = includePours
      ? (scene.pours ?? []).filter((p) => boxHit(p.bounds))
      : [];

    // 2. Resolve copper layers to render
    let renderedLayers: number[];
    if (singleRenderLayer !== null) {
      renderedLayers = [singleRenderLayer];
    } else if (Array.isArray(args.layers) && args.layers.length > 0) {
      renderedLayers = sortCopperLayersStackup(args.layers);
    } else {
      const layerSet = new Set<number>();
      for (const l of (scene.copperLayers ?? []) as ReadonlyArray<number | { id: number }>) {
        const lid = typeof l === 'number' ? l : l && typeof l.id === 'number' ? l.id : NaN;
        if (Number.isFinite(lid)) layerSet.add(lid);
      }
      for (const t of visibleTracks) layerSet.add(t.layer);
      for (const p of visiblePours) layerSet.add(p.layer);
      if (layerSet.size === 0) {
        layerSet.add(1);
        layerSet.add(2);
      }
      renderedLayers = sortCopperLayersStackup(layerSet);
    }
    if (renderedLayers.length === 0) renderedLayers = [1];

    // 3. Semantic colors for highlighted / top active nets
    const netCountMap = new Map<string, number>();
    for (const tr of visibleTracks) {
      const n = (tr.net ?? '').trim();
      if (!n || isGndNet(n)) continue;
      if (focusNetKeys.size > 0 && !focusNetKeys.has(n.toUpperCase())) continue;
      netCountMap.set(n, (netCountMap.get(n) ?? 0) + 1);
    }
    if (focusNetKeys.size > 0) {
      for (const n of args.nets ?? []) {
        const clean = n.trim();
        if (clean && !netCountMap.has(clean)) netCountMap.set(clean, 0);
      }
    }
    const topNets = [...netCountMap.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20);
    const netColorByUpper = new Map<string, { id: number; color: string }>();
    const netLegend: ColorBlockRenderResult['netLegend'] = [];
    for (let i = 0; i < topNets.length; i++) {
      const [net] = topNets[i];
      const cat = classifyNetCategory(net);
      const style = NET_CATEGORY_STYLE[cat];
      netColorByUpper.set(net.toUpperCase(), { id: i + 1, color: style.color });
      netLegend.push({ id: i + 1, net, category: style.label, color: style.color });
    }

    const isMultiPanel = renderedLayers.length > 1;
    const grid = buildSplitPanelGrid({
      layers: renderedLayers,
      singleMode: singleRenderLayer !== null,
      topOffsetPx: 74,
      singlePlotH: isMultiPanel ? 560 : 640,
      rowPlotH: 430,
      colGapPx: 64,
      rowGapPx: 54,
      leftMarginPx: 56,
      rightMarginPx: 24,
    });
    const widthPx = grid.widthPx;
    const measureCtx = createCanvas(16, 16).getContext('2d');
    const netLines =
      netLegend.length > 0
        ? wrapLegendTokens(
            measureCtx,
            focusNetKeys.size > 0 ? 'Focus Nets:' : 'Top Nets:',
            netLegend.map((n) => `${n.id}:${n.net}`),
            widthPx - 36,
            '12px sans-serif',
          )
        : ['Nets: (no signal tracks in viewport)'];

    const plotTop0 = 74;
    const legendTopGap = 14;
    const legendH = Math.max(82, 38 + netLines.length * 18);
    const heightPx = plotTop0 + grid.totalPlotsH + legendTopGap + legendH;

    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    // Header
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    const layerTag =
      singleRenderLayer !== null
        ? `SINGLE LAYER ${getCopperLayerMeta(singleRenderLayer).shortTitle}`
        : `SPLIT LAYERS (${renderedLayers.map((l) => getCopperLayerMeta(l).code).join(' | ')})`;
    const headerText =
      args.headerNote ??
      `PCB COPPER VIEW | ${layerTag} | Viewport (${viewMinX.toFixed(1)},${viewMinY.toFixed(1)})..(${viewMaxX.toFixed(1)},${viewMaxY.toFixed(1)}) mm | Tracks:${visibleTracks.length} Vias:${visibleVias.length}`;
    ctx.fillText(headerText, 16, 20);

    for (const panel of grid.panels) {
      const layerId = panel.layerId ?? 1;
      const lMeta = getCopperLayerMeta(layerId);
      const isInnerPanel = lMeta.isInner;
      const layerTracks = visibleTracks.filter((t) => t.layer === layerId);
      drawPanelTitleBar(
        ctx,
        panel.plotLeft,
        panel.plotTop - 26,
        `${panel.title}  [${layerTracks.length} segs]`,
        panel.accent,
      );

      const scale = Math.min((panel.plotW - 16) / spanX, (panel.plotH - 16) / spanY);
      const drawW = spanX * scale;
      const drawH = spanY * scale;
      const offX = panel.plotLeft + (panel.plotW - drawW) * 0.5;
      const offY = panel.plotTop + (panel.plotH - drawH) * 0.5;
      const toPxX = (xMm: number) => offX + (xMm - viewMinX) * scale;
      const toPxY = (yMm: number) => offY + (viewMaxY - yMm) * scale;

      ctx.save();
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH);
      ctx.beginPath();
      ctx.rect(panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH);
      ctx.clip();

      // 1. Board outline
      ctx.strokeStyle = '#9333EA';
      ctx.lineWidth = 2.0;
      if (scene.boardPolygon && scene.boardPolygon.length >= 3) {
        ctx.beginPath();
        scene.boardPolygon.forEach((p, idx) => {
          const px = toPxX(p.xNm / 1e6);
          const py = toPxY(p.yNm / 1e6);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.closePath();
        ctx.stroke();
      } else {
        ctx.strokeRect(
          toPxX(scene.board.minXNm / 1e6),
          toPxY(scene.board.maxYNm / 1e6),
          ((scene.board.maxXNm - scene.board.minXNm) / 1e6) * scale,
          ((scene.board.maxYNm - scene.board.minYNm) / 1e6) * scale,
        );
      }

      // 2. Translucent copper pours on this exact layer
      for (const pour of visiblePours) {
        if (pour.layer !== layerId) continue;
        ctx.save();
        ctx.fillStyle = lMeta.isInner ? 'rgba(217,119,6,0.09)' : layerId === 2 ? 'rgba(37,99,235,0.08)' : 'rgba(220,38,38,0.08)';
        ctx.strokeStyle = lMeta.mutedColor;
        ctx.lineWidth = 1.0;
        const rx = toPxX(pour.bounds.minXNm / 1e6);
        const ry = toPxY(pour.bounds.maxYNm / 1e6);
        const rw = ((pour.bounds.maxXNm - pour.bounds.minXNm) / 1e6) * scale;
        const rh = ((pour.bounds.maxYNm - pour.bounds.minYNm) / 1e6) * scale;
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
      }

      // 3. Parts & pads (strict layer visibility)
      const showRefLabels = visibleParts.length <= 45;
      for (const part of visibleParts) {
        const isFocusPart = focusRefKeys.has(normalizeRefKey(part.ref));
        const isOnActiveSide =
          !isInnerPanel && ((layerId === 1 && part.layer !== 2) || (layerId === 2 && part.layer === 2));
        const px = toPxX(part.bounds.minXNm / 1e6);
        const py = toPxY(part.bounds.maxYNm / 1e6);
        const pw = Math.max(3, ((part.bounds.maxXNm - part.bounds.minXNm) / 1e6) * scale);
        const ph = Math.max(3, ((part.bounds.maxYNm - part.bounds.minYNm) / 1e6) * scale);
        ctx.save();
        if (isFocusPart) {
          ctx.fillStyle = isOnActiveSide ? 'rgba(59,130,246,0.22)' : 'rgba(59,130,246,0.08)';
          ctx.strokeStyle = '#1D4ED8';
          ctx.lineWidth = isOnActiveSide ? 1.8 : 1.0;
          if (!isOnActiveSide) ctx.setLineDash([3, 3]);
        } else {
          ctx.fillStyle = isOnActiveSide ? 'rgba(148,163,184,0.16)' : 'rgba(148,163,184,0.05)';
          ctx.strokeStyle = isOnActiveSide ? '#94A3B8' : '#CBD5E1';
          ctx.lineWidth = isOnActiveSide ? 1.0 : 0.7;
          ctx.setLineDash([3, 3]);
        }
        ctx.fillRect(px, py, pw, ph);
        ctx.strokeRect(px, py, pw, ph);
        ctx.restore();

        for (const pin of part.pins) {
          const isThru = pin.layer === 12 || pin.layer === 3 || Boolean(pin.holeWidthNm && pin.holeWidthNm > 0);
          if (!isThru && (isInnerPanel || !isOnActiveSide)) continue;
          const bx = toPxX(pin.bounds.minXNm / 1e6);
          const by = toPxY(pin.bounds.maxYNm / 1e6);
          const bw = Math.max(2, ((pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6) * scale);
          const bh = Math.max(2, ((pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6) * scale);
          const netU = (pin.net ?? '').trim().toUpperCase();
          const hitNet = netColorByUpper.get(netU);
          ctx.fillStyle = isGndNet(pin.net)
            ? '#334155'
            : hitNet && (focusNetKeys.size === 0 || focusNetKeys.has(netU))
              ? hitNet.color
              : '#94A3B8';
          ctx.fillRect(bx, by, bw, bh);
        }

        if ((showRefLabels && isOnActiveSide) || isFocusPart) {
          drawHaloText(
            ctx,
            part.ref,
            px + pw * 0.5,
            py + ph * 0.5,
            isFocusPart ? 'bold 10.5px sans-serif' : '9.5px sans-serif',
            isInnerPanel ? '#64748B' : '#0F172A',
            2.2,
          );
        }
      }

      // 4. Copper tracks strictly on `layerId` (muted non-focus first, vivid focus/top-nets on top)
      const longestByNet = new Map<string, { len: number; x: number; y: number; id: number; color: string }>();
      for (const tr of layerTracks) {
        const netU = (tr.net ?? '').trim().toUpperCase();
        const isFocus = focusNetKeys.size === 0 || focusNetKeys.has(netU);
        const netMeta = netColorByUpper.get(netU);
        const ax = toPxX(tr.a.xNm / 1e6);
        const ay = toPxY(tr.a.yNm / 1e6);
        const bx = toPxX(tr.b.xNm / 1e6);
        const by = toPxY(tr.b.yNm / 1e6);
        const lw = Math.max(1.3, (tr.widthNm / 1e6) * scale);

        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = isFocus ? Math.max(1.8, lw) : lw;
        ctx.strokeStyle = isFocus
          ? focusNetKeys.size > 0 && netMeta
            ? netMeta.color
            : isGndNet(tr.net)
              ? '#475569'
              : lMeta.color
          : 'rgba(148,163,184,0.35)';
        ctx.globalAlpha = isFocus ? 0.92 : 0.55;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        if (isFocus && lMeta.coreColor) {
          ctx.strokeStyle = lMeta.coreColor;
          ctx.lineWidth = Math.max(0.8, lw * 0.26);
          ctx.setLineDash(lMeta.dash.length > 0 ? lMeta.dash : [4, 4]);
          ctx.stroke();
        }
        ctx.restore();

        if (isFocus && netMeta) {
          const len = Math.hypot(bx - ax, by - ay);
          const cur = longestByNet.get(netU);
          if (!cur || len > cur.len) {
            longestByNet.set(netU, { len, x: (ax + bx) * 0.5, y: (ay + by) * 0.5, id: netMeta.id, color: netMeta.color });
          }
        }
      }

      // 5. Through-vias
      for (const via of visibleVias) {
        const vx = toPxX(via.xNm / 1e6);
        const vy = toPxY(via.yNm / 1e6);
        const rOuter = Math.max(2.2, ((via.diameterNm / 1e6) * 0.5) * scale);
        const rInner = Math.max(1.0, ((via.holeNm / 1e6) * 0.5) * scale);
        const netU = (via.net ?? '').trim().toUpperCase();
        const isFocus = focusNetKeys.size === 0 || focusNetKeys.has(netU);
        ctx.save();
        ctx.fillStyle = isFocus ? '#B45309' : 'rgba(100,116,139,0.55)';
        ctx.beginPath();
        ctx.arc(vx, vy, rOuter, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#0F172A';
        ctx.beginPath();
        ctx.arc(vx, vy, rInner, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }

      // 6. Numbered pill badges on longest focus-net segments (when zoomed or nets focused)
      if (focusNetKeys.size > 0 || spanX <= 60) {
        for (const badge of longestByNet.values()) {
          if (badge.len >= 18) {
            drawPillBadge(ctx, badge.x, badge.y, String(badge.id), badge.color);
          }
        }
      }

      ctx.restore();
      drawRulers(ctx, panel.plotLeft, panel.plotTop, panel.plotW, panel.plotH, viewMinX, viewMaxX, viewMinY, viewMaxY, toPxX, toPxY);
    }

    // Bottom legend
    const legendY0 = heightPx - legendH;
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, legendY0, widthPx, legendH);
    ctx.strokeStyle = '#CBD5E1';
    ctx.beginPath();
    ctx.moveTo(0, legendY0);
    ctx.lineTo(widthPx, legendY0);
    ctx.stroke();

    ctx.fillStyle = '#334155';
    ctx.font = '11.5px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `Layers: ${renderedLayers.map((l) => `${getCopperLayerMeta(l).shortTitle}`).join(' | ')}  ·  Mode: ${singleRenderLayer !== null ? 'Single Layer' : 'Split Panel'}`,
      18,
      legendY0 + 16,
    );
    let cy = legendY0 + 36;
    for (const line of netLines) {
      ctx.fillText(line, 18, cy);
      cy += 18;
    }

    return {
      pngBase64: canvas.toBuffer('image/png').toString('base64'),
      widthPx,
      heightPx,
      netLegend,
      renderedLayers,
      renderMode: singleRenderLayer !== null ? 'single_layer' : isMultiPanel ? 'split' : 'all',
    };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderCopperLayerViewPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}
