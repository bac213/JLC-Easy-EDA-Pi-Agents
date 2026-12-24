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
import type { Body, Scene } from './scene.js';

export interface ColorBlockRenderResult {
  pngBase64: string;
  widthPx: number;
  heightPx: number;
  netLegend: Array<{ id: number; net: string; category: string; color: string }>;
  blockLegend?: Array<{
    blockId: string;
    color: string;
    rot: number;
    fillRatio: number;
    aabbMm: string;
  }>;
}

const GND_RE = /^(gnd|agnd|dgnd|pgnd|vss|avss|dvss|gnd\d*|0v|earth|chassis)$/i;
const PWR_RE = /^(\+?\d+(\.\d+)?v\d*|\+?\dv\d+|vcc|vdd|vdda|vddd|vbus|vin|vout|vbat|vsys|avdd|dvdd|pwr|3v3|5v|12v|1v8|2v5)/i;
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
  ctx.fillText('mm', 8, plotTop - 16);
  ctx.restore();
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
 */
export async function renderLocalBlockColorPng(args: {
  block: ModuleBlock;
  variant?: ModuleBlockVariant;
  scene: Scene;
  lockedRefs?: ReadonlySet<string>;
  extraAlerts?: ReadonlyArray<BlockJudgeAlert>;
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const variant =
      args.variant ??
      args.block.variants.find((v) => v.variantId === args.block.activeVariantId) ??
      args.block.variants[0];
    if (!variant || variant.partsRel.length === 0) return null;

    const widthPx = 960;
    const heightPx = 760;
    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');

    // Clean drafting background
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, widthPx, heightPx);

    const plotLeft = 56;
    const plotTop = 48;
    const plotRight = widthPx - 28;
    const plotBottom = heightPx - 88;
    const plotW = plotRight - plotLeft;
    const plotH = plotBottom - plotTop;

    const padMarginMm = Math.max(1.8, Math.max(variant.aabb.width, variant.aabb.height) * 0.14);
    const minX = variant.aabb.minX - padMarginMm;
    const maxX = variant.aabb.maxX + padMarginMm;
    const minY = variant.aabb.minY - padMarginMm;
    const maxY = variant.aabb.maxY + padMarginMm;
    const spanX = Math.max(4, maxX - minX);
    const spanY = Math.max(4, maxY - minY);
    const scale = Math.min(plotW / spanX, plotH / spanY);
    const cxMm = (minX + maxX) / 2;
    const cyMm = (minY + maxY) / 2;
    const toPxX = (xMm: number) => plotLeft + plotW / 2 + (xMm - cxMm) * scale;
    const toPxY = (yMm: number) => plotTop + plotH / 2 - (yMm - cyMm) * scale;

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
      ? ` | Route=${variant.previewRoute.routedConns}/${variant.previewRoute.totalConns} ${variant.previewRoute.viaCount}via`
      : '';
    ctx.fillText(
      `BLOCK ${args.block.blockId} [${args.block.strategy}]  ${variant.aabb.width.toFixed(1)}×${variant.aabb.height.toFixed(1)}mm  fill=${Math.round(variant.fillRatio * 100)}%${judgePart}${routePart}`,
      plotLeft,
      18,
    );

    // Drafting area fill & mm rulers
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(plotLeft, plotTop, plotW, plotH);
    drawRulers(ctx, plotLeft, plotTop, plotW, plotH, minX, maxX, minY, maxY, toPxX, toPxY);

    // Resolve body lookup & transformed physical pads + footprint NPTH holes
    const partByRef = new Map<string, Body>();
    for (const p of args.scene.parts) partByRef.set(normalizeRefKey(p.ref), p);
    const anchorKey = args.block.anchorRef ? normalizeRefKey(args.block.anchorRef) : '';

    // Collect non-GND net numbering (prioritized by functional importance)
    const portSignalClass = new Map<string, string>();
    for (const pt of variant.ports) {
      if (pt.signalClass) portSignalClass.set(pt.net, pt.signalClass);
    }

    const netPadCoords = new Map<string, Array<{ xMm: number; yMm: number; ref: string }>>();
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
        const origRot = normalizeAngleDeg(body.rotation);
        const flipped = rel.layer !== body.layer;
        const effRot = flipped
          ? (((rel.rotationDeg + origRot) % 360) + 360) % 360
          : (((rel.rotationDeg - origRot) % 360) + 360) % 360;
        const rad = (effRot * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        for (const pin of body.pins) {
          let lx = (pin.xNm - body.xNm) / 1e6;
          const ly = (pin.yNm - body.yNm) / 1e6;
          if (flipped) lx = -lx;
          const pxMm = rel.xMm + lx * cos - ly * sin;
          const pyMm = rel.yMm + lx * sin + ly * cos;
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
            arr.push({ xMm: pxMm, yMm: pyMm, ref: rel.ref });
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

    // 1. Draw semi-transparent true rotated OBB component outlines so tilted parts & under-body routing stay crystal clear
    for (const rp of renderedParts) {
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
        ctx.setLineDash([5, 3]);
      } else {
        ctx.fillStyle = 'rgba(220, 252, 231, 0.42)';
        ctx.strokeStyle = '#15803D';
        ctx.lineWidth = 2;
      }
      ctx.fillRect(-w / 2, -h / 2, w, h);
      ctx.strokeRect(-w / 2, -h / 2, w, h);
      ctx.restore();
    }

    // 1b. Draw footprint-internal NPTH positioning holes / slots / cutouts (true rotated orientation)
    for (const rp of renderedParts) {
      for (const hole of rp.holes) {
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

    // 2. Draw exact rotated physical pad rectangles (SMD filled rect; PTH copper rect + inner dark drill circle)
    for (const rp of renderedParts) {
      for (const pad of rp.pads) {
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

    // 3. Draw real physical-width Rust ROUTE3D preview copper traces + vias (when available)
    const previewRoute = variant.previewRoute;
    const previewRoutedNets = new Set<string>();
    const unresolvedNets = new Set<string>((previewRoute?.unresolved ?? []).map((u) => u.net));
    if (previewRoute && previewRoute.tracks.length > 0) {
      const longestSegByNet = new Map<string, { len: number; x: number; y: number }>();
      // Draw Bottom-layer traces first, then Inner layers (15..20), then Top-layer traces on top
      const layerDrawOrder = (l: number) => (l === 2 ? 0 : l >= 15 ? 1 + (l - 15) : 100);
      const orderedTracks = [...previewRoute.tracks].sort((a, b) => layerDrawOrder(a.layer) - layerDrawOrder(b.layer));
      for (const tr of orderedTracks) {
        previewRoutedNets.add(tr.net);
        const meta = netMetaByName.get(tr.net);
        const color = meta?.color ?? '#0284C7';
        const isInner = tr.layer >= 15 && tr.layer <= 44;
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
        ctx.globalAlpha = tr.layer === 2 ? 0.68 : isInner ? 0.78 : 0.86;
        if (tr.layer === 2) {
          ctx.setLineDash([Math.max(5, strokePx * 1.4), Math.max(3, strokePx * 0.9)]);
        } else if (isInner) {
          // Dash-dot pattern distinguishes inner copper layers (Inner1..Inner6 = L15..L20)
          ctx.setLineDash([Math.max(8, strokePx * 2.0), Math.max(2.5, strokePx * 0.7), Math.max(2, strokePx * 0.6), Math.max(2.5, strokePx * 0.7)]);
        }
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
        if (tr.layer === 2 || isInner) {
          ctx.setLineDash([]);
          ctx.strokeStyle = isInner ? '#FEF08A' : '#FFFFFF';
          ctx.lineWidth = Math.max(0.8, strokePx * 0.22);
          ctx.globalAlpha = 0.7;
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

      // Draw preview vias (copper ring + dark drill center)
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

      // Crisp white-pill net numbers placed on each preview-routed net's longest copper segment
      for (const [net, seg] of longestSegByNet.entries()) {
        const meta = netMetaByName.get(net);
        if (meta && seg.len >= 16) {
          drawPillBadge(ctx, seg.x, seg.y, String(meta.id), meta.color);
        }
      }
    }

    // 3b. Draw internal non-GND MST flylines ONLY for nets without full preview routing
    for (const [net, meta] of netMetaByName.entries()) {
      const hasFullPreview = previewRoutedNets.has(net) && !unresolvedNets.has(net);
      if (hasFullPreview) continue;
      const pads = netPadCoords.get(net);
      if (!pads || pads.length < 2) continue;
      const pts = pads.map((p) => ({ x: toPxX(p.xMm), y: toPxY(p.yMm), ref: p.ref }));
      const edges = computeMstEdges(pts);
      ctx.save();
      ctx.strokeStyle = unresolvedNets.has(net) ? '#FF006E' : meta.color;
      ctx.lineWidth = meta.category === 'power' ? 2.4 : 1.9;
      ctx.setLineDash(unresolvedNets.has(net) ? [4, 4] : meta.dashed ? [7, 4] : []);
      let longestLen = -1;
      let badgePt: { x: number; y: number } | null = null;
      for (const [u, v] of edges) {
        const a = pts[u];
        const b = pts[v];
        ctx.beginPath();
        if (a.ref === b.ref) {
          // Gentle curved arc for unrouted same-part dual pads (avoids misleading straight bar over intermediate pins)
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

    // 4. Draw external boundary port exit arrows anchored cleanly onto the block's OUTER exit edge (never covering interior pads!)
    const usedPortSlots: Array<{ x: number; y: number }> = [];
    for (const port of variant.ports) {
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

    // 5. Highlight collisions & clearance violations using exact OBB SAT + Euclidean clearance (zero AABB false positives on tilted parts!)
    const rects = variant.collisionRects;
    const intraGapMm = 0.15;
    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i];
        const b = rects[j];
        const la = a.layer ?? 3;
        const lb = b.layer ?? 3;
        if ((la === 1 && lb === 2) || (la === 2 && lb === 1)) continue;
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

    const alerts = [...(variant.judgeAlerts ?? []), ...(args.extraAlerts ?? [])];
    const alertsByRef = new Map<string, BlockJudgeAlert[]>();
    for (const al of alerts) {
      const k = normalizeRefKey(al.ref);
      const arr = alertsByRef.get(k) ?? [];
      arr.push(al);
      alertsByRef.set(k, arr);
    }
    for (const rp of renderedParts) {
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

    // 6. Component designator labels (adaptive size + greedy overlap nudge for tiny 0402 parts)
    const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    for (const rp of renderedParts) {
      const b = rp.rel.localBoundsMm;
      let cx = toPxX((b.minX + b.maxX) / 2);
      let cy = toPxY((b.minY + b.maxY) / 2);
      const boxW = Math.abs(toPxX(b.maxX) - toPxX(b.minX));
      const boxH = Math.abs(toPxY(b.minY) - toPxY(b.maxY));
      const label = rp.rel.layer === 2 ? `${rp.ref}[B]` : rp.ref;
      const fontSize = rp.isAnchor ? 16 : Math.min(boxW, boxH) >= 34 ? 13 : 11;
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
      drawHaloText(ctx, label, cx, cy, `bold ${fontSize}px sans-serif`, '#0F172A', 3.5);
    }

    // 7. Bottom compact legend bar
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(0, heightPx - 74, widthPx, 74);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, heightPx - 74);
    ctx.lineTo(widthPx, heightPx - 74);
    ctx.stroke();

    // Row 1: Functional color key
    let lx = 18;
    const ly1 = heightPx - 54;
    const keyItems: Array<[string, string]> = [
      ['#D32F2F', 'PWR'],
      ['#1565C0', 'CLK/DIFF'],
      ['#00838F', 'BUS'],
      ['#8E24AA', 'ANA/RF'],
      ['#EF6C00', 'IO'],
      ['#334155', 'GND(pad)'],
      ['#1E293B', 'NPTH(hole)'],
      ['#FF006E', 'ALERT/COLLISION'],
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

    // Row 2: Numbered net legend (including resolved physical copper widths when previewRoute is active)
    const widthByNet = variant.previewRoute?.netWidthsMm ?? {};
    const legendStr = netLegend
      .slice(0, 20)
      .map((n) => {
        const w = widthByNet[n.net];
        return w !== undefined ? `${n.id}:${n.net}(${w}mm)` : `${n.id}:${n.net}`;
      })
      .join('  ');
    ctx.fillStyle = '#334155';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      legendStr ? `Nets: ${legendStr}` : 'Nets: (no internal non-GND signal nets)',
      18,
      heightPx - 24,
      widthPx - 36,
    );

    const pngBase64 = canvas.toBuffer('image/png').toString('base64');
    return { pngBase64, widthPx, heightPx, netLegend };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderLocalBlockColorPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * Render Stage 2 Macro non-rectangular Tetris packing as a crisp multimodal color-block PNG.
 * Paints ONLY exact compound `collisionRects[]` (never fake AABBs!), mounting holes/cutouts,
 * bundled inter-block flylines with counts (`×4`), and magenta collision highlights.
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
}): Promise<ColorBlockRenderResult | null> {
  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const widthPx = 1040;
    const heightPx = 800;
    const canvas = createCanvas(widthPx, heightPx);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#E2E8F0';
    ctx.fillRect(0, 0, widthPx, heightPx);

    const plotLeft = 58;
    const plotTop = 50;
    const plotRight = widthPx - 28;
    const plotBottom = heightPx - 92;
    const plotW = plotRight - plotLeft;
    const plotH = plotBottom - plotTop;

    let minX = args.boardBoundsNm.minXNm / 1e6;
    let minY = args.boardBoundsNm.minYNm / 1e6;
    let maxX = args.boardBoundsNm.maxXNm / 1e6;
    let maxY = args.boardBoundsNm.maxYNm / 1e6;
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
    const scale = Math.min(plotW / Math.max(10, maxX - minX), plotH / Math.max(10, maxY - minY));
    const cxMm = (minX + maxX) / 2;
    const cyMm = (minY + maxY) / 2;
    const toPxX = (xMm: number) => plotLeft + plotW / 2 + (xMm - cxMm) * scale;
    const toPxY = (yMm: number) => plotTop + plotH / 2 - (yMm - cyMm) * scale;

    // Header
    const bw = (args.boardBoundsNm.maxXNm - args.boardBoundsNm.minXNm) / 1e6;
    const bh = (args.boardBoundsNm.maxYNm - args.boardBoundsNm.minYNm) / 1e6;
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 15px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      `MACRO PACK  Board ${bw.toFixed(1)}×${bh.toFixed(1)}mm  Blocks=${args.placedBlocks.length}${args.headerNote ? `  | ${args.headerNote}` : ''}`,
      plotLeft,
      19,
    );

    // Outer drafting viewport
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(plotLeft, plotTop, plotW, plotH);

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

    drawRulers(ctx, plotLeft, plotTop, plotW, plotH, minX, maxX, minY, maxY, toPxX, toPxY);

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

    // 3. Static obstacles (locked/unblocked parts — draw exact rotated OBB when tilted)
    for (const obs of args.staticObstacles ?? []) {
      const obb = obs.obb ?? aabbToObbMm(obs);
      const cxPx = toPxX(obb.cx);
      const cyPx = toPxY(obb.cy);
      const w = Math.max(4, obb.halfW * 2 * scale);
      const h = Math.max(4, obb.halfH * 2 * scale);
      ctx.save();
      ctx.translate(cxPx, cyPx);
      if (isNonCardinalAngleDeg(obb.angleDeg)) {
        ctx.rotate((-obb.angleDeg * Math.PI) / 180);
      }
      ctx.fillStyle = '#CBD5E1';
      ctx.strokeStyle = '#64748B';
      ctx.lineWidth = 1.4;
      ctx.fillRect(-w / 2, -h / 2, w, h);
      ctx.strokeRect(-w / 2, -h / 2, w, h);
      ctx.restore();
      if (obs.ref && w >= 18) {
        drawHaloText(ctx, obs.ref, cxPx, cyPx, 'bold 10px sans-serif', '#475569', 2.5);
      }
    }

    // 4. Paint ONLY true compound `collisionRects[]` for each block (NEVER fake AABB!)
    const blockLegend: NonNullable<ColorBlockRenderResult['blockLegend']> = [];
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      const pal = BLOCK_PALETTE[i % BLOCK_PALETTE.length];
      blockLegend.push({
        blockId: pb.blockId,
        color: pal.stroke,
        rot: pb.rotationDeg,
        fillRatio: pb.fillRatio,
        aabbMm: `${pb.aabb.width.toFixed(1)}×${pb.aabb.height.toFixed(1)}mm`,
      });

      // Faint AABB guide corner ticks only if non-rectangular (fillRatio < 0.85) so concavity is obvious
      if (pb.fillRatio < 0.85) {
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

      let anchorRectIdx = 0;
      let bestRectArea = -1;
      for (let ri = 0; ri < pb.collisionRects.length; ri++) {
        const r = pb.collisionRects[ri];
        const a = (r.maxX - r.minX) * (r.maxY - r.minY);
        if (a > bestRectArea) {
          bestRectArea = a;
          anchorRectIdx = ri;
        }
      }

      for (let ri = 0; ri < pb.collisionRects.length; ri++) {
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
        if (rc.layer === 2) ctx.setLineDash([5, 3]);
        ctx.fillRect(-w / 2, -h / 2, w, h);
        ctx.strokeRect(-w / 2, -h / 2, w, h);
        ctx.restore();
        if (ri !== anchorRectIdx && rc.ref && Math.max(w, h) >= 24 && Math.min(w, h) >= 14) {
          drawHaloText(ctx, rc.ref, cxPx, cyPx, 'bold 10px sans-serif', '#334155', 2.5);
        }
      }

      // 4b. Render verified inherited intra-block copper traces & vias inside this block
      const localTracksWorld = pb.localTracksWorld ?? [];
      const localViasWorld = pb.localViasWorld ?? [];
      if (localTracksWorld.length > 0 || localViasWorld.length > 0) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // Bottom layer first, Top layer on top
        const sortedTracks = [...localTracksWorld].sort(
          (a, b) => (a.layer === 2 ? 0 : 1) - (b.layer === 2 ? 0 : 1),
        );
        for (const tr of sortedTracks) {
          if (tr.pointsMm.length < 2) continue;
          const isBot = tr.layer === 2;
          ctx.strokeStyle = isBot ? '#2563EB' : '#DC2626';
          ctx.globalAlpha = isBot ? 0.55 : 0.72;
          ctx.lineWidth = Math.max(1.2, tr.widthMm * scale);
          ctx.beginPath();
          tr.pointsMm.forEach(([px, py], idx) => {
            const x = toPxX(px);
            const y = toPxY(py);
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          });
          ctx.stroke();
        }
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

    // 5. Bundled inter-block flylines (shared non-GND ports aggregated by block pair)
    const netToBlocks = new Map<
      string,
      Array<{ bIdx: number; xMm: number; yMm: number; signalClass?: string }>
    >();
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      for (const pt of pb.ports) {
        if (!pt.net || isGndNet(pt.net)) continue;
        const arr = netToBlocks.get(pt.net) ?? [];
        arr.push({ bIdx: i, xMm: pt.worldXMm, yMm: pt.worldYMm, signalClass: pt.signalClass });
        netToBlocks.set(pt.net, arr);
      }
    }

    const pairBundles = new Map<
      string,
      {
        aIdx: number;
        bIdx: number;
        nets: string[];
        bestCat: NetCategory;
        bestPrio: number;
        ax: number;
        ay: number;
        bx: number;
        by: number;
        bestDist: number;
      }
    >();

    for (const [net, entries] of netToBlocks.entries()) {
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const e1 = entries[i];
          const e2 = entries[j];
          if (e1.bIdx === e2.bIdx) continue;
          const lo = Math.min(e1.bIdx, e2.bIdx);
          const hi = Math.max(e1.bIdx, e2.bIdx);
          const key = `${lo}:${hi}`;
          const cat = classifyNetCategory(net, e1.signalClass ?? e2.signalClass);
          const prio = NET_CATEGORY_STYLE[cat].priority;
          const dist = Math.hypot(e1.xMm - e2.xMm, e1.yMm - e2.yMm);
          const cur = pairBundles.get(key);
          if (!cur) {
            pairBundles.set(key, {
              aIdx: lo,
              bIdx: hi,
              nets: [net],
              bestCat: cat,
              bestPrio: prio,
              ax: e1.xMm,
              ay: e1.yMm,
              bx: e2.xMm,
              by: e2.yMm,
              bestDist: dist,
            });
          } else {
            if (!cur.nets.includes(net)) cur.nets.push(net);
            if (prio > cur.bestPrio) {
              cur.bestPrio = prio;
              cur.bestCat = cat;
            }
            if (dist < cur.bestDist) {
              cur.bestDist = dist;
              cur.ax = e1.xMm;
              cur.ay = e1.yMm;
              cur.bx = e2.xMm;
              cur.by = e2.yMm;
            }
          }
        }
      }
    }

    const netLegend: ColorBlockRenderResult['netLegend'] = [];
    let bundleIdx = 0;
    for (const b of pairBundles.values()) {
      bundleIdx++;
      const style = NET_CATEGORY_STYLE[b.bestCat];
      const x1 = toPxX(b.ax);
      const y1 = toPxY(b.ay);
      const x2 = toPxX(b.bx);
      const y2 = toPxY(b.by);
      ctx.save();
      ctx.strokeStyle = style.color;
      ctx.lineWidth = Math.min(5, 1.8 + b.nets.length * 0.6);
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
      const label = b.nets.length > 1 ? `[${bundleIdx}]×${b.nets.length}` : `[${bundleIdx}]`;
      drawPillBadge(ctx, (x1 + x2) / 2, (y1 + y2) / 2, label, style.color);
      netLegend.push({
        id: bundleIdx,
        net:
          b.nets.length > 2
            ? `${b.nets[0]},${b.nets[1]}+${b.nets.length - 2}`
            : b.nets.join(','),
        category: style.label,
        color: style.color,
      });
    }

    // 6. Highlight inter-block collisions & board violations in fluorescent magenta
    const gapMm = args.interBlockGapMm ?? 1.0;
    const edgeMm = args.edgeClearanceMm ?? 0.5;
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
      if (!chk.inside) {
        const ax1 = toPxX(pb.aabb.minX);
        const ay1 = toPxY(pb.aabb.maxY);
        ctx.save();
        ctx.strokeStyle = '#FF006E';
        ctx.lineWidth = 3.5;
        ctx.strokeRect(ax1, ay1, toPxX(pb.aabb.maxX) - ax1, toPxY(pb.aabb.minY) - ay1);
        ctx.restore();
        drawPillBadge(ctx, (ax1 + toPxX(pb.aabb.maxX)) / 2, ay1 - 8, 'OUT', '#FF006E', '#FFFFFF', '#FF006E');
      }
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
        if (mtv.colliding) {
          const ox1 = Math.max(pb.aabb.minX, other.aabb.minX);
          const oy1 = Math.max(pb.aabb.minY, other.aabb.minY);
          const ox2 = Math.min(pb.aabb.maxX, other.aabb.maxX);
          const oy2 = Math.min(pb.aabb.maxY, other.aabb.maxY);
          const cx = toPxX((ox1 + ox2) / 2);
          const cy = toPxY((oy1 + oy2) / 2);
          drawPillBadge(ctx, cx, cy, 'COLLIDE', '#FF006E', '#FFFFFF', '#FF006E');
        }
      }
    }

    // 7. Block ID badges anchored on largest real sub-rect (never floating in hollow ring hole!)
    for (let i = 0; i < args.placedBlocks.length; i++) {
      const pb = args.placedBlocks[i];
      const pal = BLOCK_PALETTE[i % BLOCK_PALETTE.length];
      let anchorRect = pb.collisionRects[0];
      let bestArea = -1;
      for (const rc of pb.collisionRects) {
        const area = (rc.maxX - rc.minX) * (rc.maxY - rc.minY);
        if (area > bestArea) {
          bestArea = area;
          anchorRect = rc;
        }
      }
      const lx = anchorRect ? toPxX((anchorRect.minX + anchorRect.maxX) / 2) : toPxX(pb.originXMm);
      const ly = anchorRect ? toPxY((anchorRect.minY + anchorRect.maxY) / 2) : toPxY(pb.originYMm);
      const tag = `${pb.blockId}${pb.rotationDeg ? ` ${pb.rotationDeg}°` : ''}`;
      drawPillBadge(ctx, lx, ly, tag, pal.stroke, '#FFFFFF', pal.badge);
    }

    // 8. Bottom legend bar
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, heightPx - 78, widthPx, 78);
    ctx.strokeStyle = '#CBD5E1';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, heightPx - 78);
    ctx.lineTo(widthPx, heightPx - 78);
    ctx.stroke();

    let bx = 18;
    const by1 = heightPx - 56;
    const maxLegendX = widthPx - 24;
    for (const item of blockLegend) {
      const label = `${item.blockId}(${item.rot}° ${Math.round(item.fillRatio * 100)}%)`;
      ctx.font = 'bold 11px sans-serif';
      const entryW = 22 + ctx.measureText(label).width + 10;
      if (bx + entryW > maxLegendX) {
        ctx.fillStyle = '#64748B';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText('...', bx, by1);
        break;
      }
      ctx.fillStyle = item.color;
      ctx.fillRect(bx, by1 - 6, 12, 12);
      ctx.fillStyle = '#0F172A';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 16, by1);
      bx += entryW;
    }

    const bundleStr = netLegend
      .slice(0, 8)
      .map((n) => `[${n.id}]${n.net}`)
      .join('  ');
    ctx.fillStyle = '#334155';
    ctx.font = '12px sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(
      bundleStr ? `Inter-block bundles: ${bundleStr}` : 'Inter-block bundles: (none)',
      18,
      heightPx - 24,
      widthPx - 36,
    );

    const pngBase64 = canvas.toBuffer('image/png').toString('base64');
    return { pngBase64, widthPx, heightPx, netLegend, blockLegend };
  } catch (err) {
    console.warn('[blockVisualRenderer] renderMacroPackColorPng failed:', err instanceof Error ? err.message : String(err));
    return null;
  }
}
