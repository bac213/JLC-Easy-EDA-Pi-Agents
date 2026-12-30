/**
 * Zero-dependency SVG -> PCB Silkscreen Compiler (`svgToSilk.ts`).
 *
 * Compiles inline `<svg>` documents (paths with M/L/H/V/C/S/Q/T/A/Z, circles, ellipses,
 * rects, lines, polylines, polygons, texts, and nested `<g transform="...">`) into:
 * - **`mode: "vector"` (default, JLCPCB free standard silkscreen)**:
 *   - Native EasyEDA `addSilkPolylines` (clamped to `ssl_w >= 0.15 mm`),
 *   - Native EasyEDA `addSilkFills` (supports dark fills + nested light/white cutout holes via `nonzero` winding),
 *   - Native EasyEDA `addSilkTexts` (`fontSizeMm >= 0.80 mm`, `lineWidthMm >= 0.15 mm`),
 *   - Exact SVG Y-down -> PCB Y-up transform + automatic horizontal mirroring on Bottom Silkscreen (`layer = 4`).
 * - **`mode: "color_image"` (optional JLCPCB color silkscreen)**:
 *   - Rasterizes the SVG (using `@napi-rs/canvas`) to a transparent-background PNG data URI
 *     and emits `addSilkObjects` (`eda.pcb_PrimitiveObject.create`).
 */
import type {
  PcbPatch,
  PcbSilkFillAddOp,
  PcbSilkObjectAddOp,
  PcbSilkPolylineAddOp,
  PcbSilkTextAddOp,
} from '../pcbPatch.js';
import type { Scene } from '../scene.js';
import {
  buildSideObstacles,
  findEmptyRectsOnSide,
  rectHeight,
  rectInside,
  rectOverlaps,
  rectWidth,
} from './emptyRects.js';
import { round3, round4, sideToSilkLayer, type EmptyRectCandidate, type RectMm, type SilkSide } from './types.js';

export type SvgSilkMode = 'vector' | 'color_image';

export interface SvgToSilkOptions {
  svg: string;
  side?: SilkSide | 'auto';
  mode?: SvgSilkMode;
  /** Target center X in mm. Omit alongside yMm to auto-place in largest clean blank zone. */
  xMm?: number;
  /** Target center Y in mm. */
  yMm?: number;
  /** Target width in mm (aspect-ratio preserved unless both widthMm & heightMm fit inside box). */
  widthMm?: number;
  /** Target height in mm. */
  heightMm?: number;
  /** Optional additional clockwise/CCW PCB rotation in degrees (default 0). */
  rotationDeg?: number;
  /** Minimum silkscreen stroke width clamp in mm (JLCPCB ssl_w default 0.15 mm). */
  minStrokeWidthMm?: number;
  /** Curve discretization chord tolerance in mm (default 0.035 mm). */
  chordToleranceMm?: number;
  /** Max emitted vector primitives (polylines + fills + texts) to keep canvas fast (default 360). */
  maxPrimitives?: number;
  /** File name metadata when mode === 'color_image'. */
  fileName?: string;
  /** Extra occupied boxes on target side to avoid during auto-placement. */
  extraOccupiedBoxes?: ReadonlyArray<RectMm>;
  /** Tag label recorded on emitted primitives. */
  tag?: string;
}

export interface SvgCompileResult {
  patch: PcbPatch;
  side: SilkSide;
  layer: 3 | 4;
  mode: SvgSilkMode;
  targetBoxMm: RectMm;
  viewBox: { minX: number; minY: number; width: number; height: number };
  stats: {
    polylines: number;
    fills: number;
    texts: number;
    objects: number;
    clampedThinStrokes: number;
    simplifiedVertices: number;
    totalVertices: number;
  };
  collisions: {
    padHits: number;
    holeHits: number;
    outOfBoard: boolean;
  };
  usedEmptyRect?: EmptyRectCandidate;
  warnings: string[];
}

// ---------------------------------------------------------------------------
// 2D Affine Transform Matrix `[a, b, c, d, e, f]` matching SVG matrix(a,b,c,d,e,f)
// x' = a*x + c*y + e,  y' = b*x + d*y + f
// ---------------------------------------------------------------------------

type Mat2D = [number, number, number, number, number, number];
const IDENTITY: Mat2D = [1, 0, 0, 1, 0, 0];

function mulMat(m1: Mat2D, m2: Mat2D): Mat2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m: Mat2D, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function matScaleApprox(m: Mat2D): number {
  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  return (sx + sy) * 0.5;
}

function parseTransformAttr(raw?: string): Mat2D {
  if (!raw?.trim()) return IDENTITY;
  let acc: Mat2D = IDENTITY;
  const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(raw)) !== null) {
    const fn = match[1].toLowerCase();
    const nums = (match[2].match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? []).map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;
    let cur: Mat2D = IDENTITY;
    if (fn === 'translate' && nums.length >= 1) {
      cur = [1, 0, 0, 1, nums[0], nums[1] ?? 0];
    } else if (fn === 'scale' && nums.length >= 1) {
      cur = [nums[0], 0, 0, nums[1] ?? nums[0], 0, 0];
    } else if (fn === 'rotate' && nums.length >= 1) {
      const rad = (nums[0] * Math.PI) / 180;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      if (nums.length >= 3) {
        const cx = nums[1];
        const cy = nums[2];
        cur = mulMat([1, 0, 0, 1, cx, cy], mulMat([c, s, -s, c, 0, 0], [1, 0, 0, 1, -cx, -cy]));
      } else {
        cur = [c, s, -s, c, 0, 0];
      }
    } else if (fn === 'skewx' && nums.length >= 1) {
      cur = [1, 0, Math.tan((nums[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && nums.length >= 1) {
      cur = [1, Math.tan((nums[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === 'matrix' && nums.length >= 6) {
      cur = [nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]];
    }
    acc = mulMat(acc, cur);
  }
  return acc;
}

// ---------------------------------------------------------------------------
// Color Classification (ink vs light/white cutout vs transparent/none)
// ---------------------------------------------------------------------------

function parseColorRgb(raw?: string): { r: number; g: number; b: number; alpha: number } | null {
  if (!raw) return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === 'none' || s === 'transparent') return null;
  if (s === 'black' || s === 'currentcolor') return { r: 0, g: 0, b: 0, alpha: 1 };
  if (s === 'white') return { r: 255, g: 255, b: 255, alpha: 1 };
  if (s === 'red') return { r: 220, g: 38, b: 38, alpha: 1 };
  if (s === 'blue') return { r: 37, g: 99, b: 235, alpha: 1 };
  if (s === 'green') return { r: 22, g: 163, b: 74, alpha: 1 };
  if (s === 'yellow') return { r: 234, g: 179, b: 8, alpha: 1 };
  if (s === 'orange') return { r: 249, g: 115, b: 22, alpha: 1 };
  if (s === 'gray' || s === 'grey') return { r: 128, g: 128, b: 128, alpha: 1 };
  const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (hex3) {
    const h = hex3[1];
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
      alpha: 1,
    };
  }
  const hex6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (hex6) {
    const h = hex6[1];
    const a = hex6[2] ? parseInt(hex6[2], 16) / 255 : 1;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      alpha: a,
    };
  }
  const rgbm = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(s);
  if (rgbm) {
    return {
      r: Math.min(255, Number(rgbm[1])),
      g: Math.min(255, Number(rgbm[2])),
      b: Math.min(255, Number(rgbm[3])),
      alpha: rgbm[4] !== undefined ? Number(rgbm[4]) : 1,
    };
  }
  // Named CSS colors / url(...) fallback -> treat as visible ink
  return { r: 30, g: 30, b: 30, alpha: 1 };
}

function classifyPaint(raw?: string, opacity = 1): 'none' | 'ink' | 'light' {
  if (opacity <= 0.05) return 'none';
  const rgb = parseColorRgb(raw);
  if (!rgb || rgb.alpha <= 0.05) return 'none';
  const luma = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
  // Near-white fills act as background / cutout holes on monochrome silkscreen
  return luma >= 242 ? 'light' : 'ink';
}

// ---------------------------------------------------------------------------
// Curve Flattening & SVG Path Parser (M/L/H/V/C/S/Q/T/A/Z)
// ---------------------------------------------------------------------------

function flattenCubic(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  tolSvg: number,
  out: Array<[number, number]>,
  depth = 0,
): void {
  const dx = x3 - x0;
  const dy = y3 - y0;
  const d2 = Math.abs((x1 - x3) * dy - (y1 - y3) * dx);
  const d3 = Math.abs((x2 - x3) * dy - (y2 - y3) * dx);
  const denom = dx * dx + dy * dy;
  const maxErrSq = denom > 1e-12 ? ((d2 + d3) * (d2 + d3)) / denom : (x1 - x0) ** 2 + (y1 - y0) ** 2 + (x2 - x0) ** 2 + (y2 - y0) ** 2;
  if (depth >= 7 || maxErrSq <= tolSvg * tolSvg) {
    out.push([x3, y3]);
    return;
  }
  const x01 = (x0 + x1) * 0.5;
  const y01 = (y0 + y1) * 0.5;
  const x12 = (x1 + x2) * 0.5;
  const y12 = (y1 + y2) * 0.5;
  const x23 = (x2 + x3) * 0.5;
  const y23 = (y2 + y3) * 0.5;
  const x012 = (x01 + x12) * 0.5;
  const y012 = (y01 + y12) * 0.5;
  const x123 = (x12 + x23) * 0.5;
  const y123 = (y12 + y23) * 0.5;
  const xm = (x012 + x123) * 0.5;
  const ym = (y012 + y123) * 0.5;
  flattenCubic(x0, y0, x01, y01, x012, y012, xm, ym, tolSvg, out, depth + 1);
  flattenCubic(xm, ym, x123, y123, x23, y23, x3, y3, tolSvg, out, depth + 1);
}

function flattenQuad(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  tolSvg: number,
  out: Array<[number, number]>,
): void {
  const c1x = x0 + (2 / 3) * (x1 - x0);
  const c1y = y0 + (2 / 3) * (y1 - y0);
  const c2x = x2 + (2 / 3) * (x1 - x2);
  const c2y = y2 + (2 / 3) * (y1 - y2);
  flattenCubic(x0, y0, c1x, c1y, c2x, c2y, x2, y2, tolSvg, out, 0);
}

/** Exact SVG W3C F.6.5 elliptical arc endpoint-to-center discretization. */
function flattenSvgArc(
  x1: number,
  y1: number,
  rxRaw: number,
  ryRaw: number,
  xAxisRotDeg: number,
  largeArcFlag: number,
  sweepFlag: number,
  x2: number,
  y2: number,
  tolSvg: number,
  out: Array<[number, number]>,
): void {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-9) return;
  let rx = Math.abs(rxRaw);
  let ry = Math.abs(ryRaw);
  if (rx < 1e-9 || ry < 1e-9) {
    out.push([x2, y2]);
    return;
  }
  const phi = (xAxisRotDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx2 = (x1 - x2) * 0.5;
  const dy2 = (y1 - y2) * 0.5;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const rxSq = rx * rx;
  const rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const num = Math.max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq);
  const den = rxSq * y1pSq + rySq * x1pSq;
  const coef = (largeArcFlag === sweepFlag ? -1 : 1) * Math.sqrt(den > 1e-12 ? num / den : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const cosA = Math.max(-1, Math.min(1, len > 1e-12 ? dot / len : 1));
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(cosA);
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (!sweepFlag && dTheta > 0) dTheta -= 2 * Math.PI;
  else if (sweepFlag && dTheta < 0) dTheta += 2 * Math.PI;

  const maxR = Math.max(rx, ry);
  const stepAngle = maxR > tolSvg ? 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tolSvg / maxR))) : 0.35;
  const steps = Math.max(4, Math.min(72, Math.ceil(Math.abs(dTheta) / Math.max(0.08, stepAngle))));
  for (let i = 1; i <= steps; i++) {
    const t = theta1 + (dTheta * i) / steps;
    const ct = Math.cos(t);
    const st = Math.sin(t);
    out.push([
      cx + cosPhi * rx * ct - sinPhi * ry * st,
      cy + sinPhi * rx * ct + cosPhi * ry * st,
    ]);
  }
}

interface ParsedSubpath {
  points: Array<[number, number]>;
  closed: boolean;
}

function parseSvgPathData(d: string, tolSvg: number): ParsedSubpath[] {
  const tokens = d.match(/[a-zA-Z]|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? [];
  const subpaths: ParsedSubpath[] = [];
  let curPts: Array<[number, number]> = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastCmd = '';
  let lastCtrlX = 0;
  let lastCtrlY = 0;
  let idx = 0;
  let cmd = '';

  const flush = (closed: boolean) => {
    if (curPts.length >= 2) {
      subpaths.push({ points: curPts, closed });
    }
    curPts = [];
  };

  const hasNum = () => idx < tokens.length && !/^[a-zA-Z]$/.test(tokens[idx]);
  const nextNum = () => Number(tokens[idx++]);

  while (idx < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[idx])) {
      cmd = tokens[idx++];
    } else if (!cmd) {
      idx++;
      continue;
    }

    const isRel = cmd === cmd.toLowerCase();
    const upper = cmd.toUpperCase();

    if (upper === 'Z') {
      if (curPts.length > 0 && Math.hypot(x - startX, y - startY) > 1e-6) {
        curPts.push([startX, startY]);
      }
      x = startX;
      y = startY;
      flush(true);
      lastCmd = 'Z';
      cmd = '';
      continue;
    }

    if (upper === 'M') {
      if (!hasNum()) break;
      flush(false);
      const nx = nextNum() + (isRel ? x : 0);
      if (!hasNum()) break;
      const ny = nextNum() + (isRel ? y : 0);
      x = nx;
      y = ny;
      startX = x;
      startY = y;
      curPts = [[x, y]];
      lastCmd = 'M';
      // Subsequent coordinate pairs after M/m are implicit L/l
      cmd = isRel ? 'l' : 'L';
      continue;
    }

    if (upper === 'L') {
      if (!hasNum()) break;
      const nx = nextNum() + (isRel ? x : 0);
      if (!hasNum()) break;
      const ny = nextNum() + (isRel ? y : 0);
      x = nx;
      y = ny;
      curPts.push([x, y]);
      lastCmd = 'L';
    } else if (upper === 'H') {
      if (!hasNum()) break;
      x = nextNum() + (isRel ? x : 0);
      curPts.push([x, y]);
      lastCmd = 'H';
    } else if (upper === 'V') {
      if (!hasNum()) break;
      y = nextNum() + (isRel ? y : 0);
      curPts.push([x, y]);
      lastCmd = 'V';
    } else if (upper === 'C') {
      if (idx + 5 >= tokens.length) break;
      const x1 = nextNum() + (isRel ? x : 0);
      const y1 = nextNum() + (isRel ? y : 0);
      const x2 = nextNum() + (isRel ? x : 0);
      const y2 = nextNum() + (isRel ? y : 0);
      const nx = nextNum() + (isRel ? x : 0);
      const ny = nextNum() + (isRel ? y : 0);
      flattenCubic(x, y, x1, y1, x2, y2, nx, ny, tolSvg, curPts);
      lastCtrlX = x2;
      lastCtrlY = y2;
      x = nx;
      y = ny;
      lastCmd = 'C';
    } else if (upper === 'S') {
      if (idx + 3 >= tokens.length) break;
      const x1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * x - lastCtrlX : x;
      const y1 = lastCmd === 'C' || lastCmd === 'S' ? 2 * y - lastCtrlY : y;
      const x2 = nextNum() + (isRel ? x : 0);
      const y2 = nextNum() + (isRel ? y : 0);
      const nx = nextNum() + (isRel ? x : 0);
      const ny = nextNum() + (isRel ? y : 0);
      flattenCubic(x, y, x1, y1, x2, y2, nx, ny, tolSvg, curPts);
      lastCtrlX = x2;
      lastCtrlY = y2;
      x = nx;
      y = ny;
      lastCmd = 'S';
    } else if (upper === 'Q') {
      if (idx + 3 >= tokens.length) break;
      const x1 = nextNum() + (isRel ? x : 0);
      const y1 = nextNum() + (isRel ? y : 0);
      const nx = nextNum() + (isRel ? x : 0);
      const ny = nextNum() + (isRel ? y : 0);
      flattenQuad(x, y, x1, y1, nx, ny, tolSvg, curPts);
      lastCtrlX = x1;
      lastCtrlY = y1;
      x = nx;
      y = ny;
      lastCmd = 'Q';
    } else if (upper === 'T') {
      if (idx + 1 >= tokens.length) break;
      const x1 = lastCmd === 'Q' || lastCmd === 'T' ? 2 * x - lastCtrlX : x;
      const y1 = lastCmd === 'Q' || lastCmd === 'T' ? 2 * y - lastCtrlY : y;
      const nx = nextNum() + (isRel ? x : 0);
      const ny = nextNum() + (isRel ? y : 0);
      flattenQuad(x, y, x1, y1, nx, ny, tolSvg, curPts);
      lastCtrlX = x1;
      lastCtrlY = y1;
      x = nx;
      y = ny;
      lastCmd = 'T';
    } else if (upper === 'A') {
      if (idx + 6 >= tokens.length) break;
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const largeArc = nextNum() ? 1 : 0;
      const sweep = nextNum() ? 1 : 0;
      const nx = nextNum() + (isRel ? x : 0);
      const ny = nextNum() + (isRel ? y : 0);
      flattenSvgArc(x, y, rx, ry, rot, largeArc, sweep, nx, ny, tolSvg, curPts);
      x = nx;
      y = ny;
      lastCmd = 'A';
    } else {
      break;
    }
  }
  flush(false);
  return subpaths;
}

// ---------------------------------------------------------------------------
// Minimal Robust XML/SVG Element Parser + Style Inheritance
// ---------------------------------------------------------------------------

interface SvgStyleState {
  fill: string;
  stroke: string;
  strokeWidth: number;
  opacity: number;
  fillOpacity: number;
  strokeOpacity: number;
  fontSize: number;
  displayNone: boolean;
  matrix: Mat2D;
}

interface ExtractedSvgShape {
  subpaths: ParsedSubpath[];
  fillPaint: 'none' | 'ink' | 'light';
  strokePaint: 'none' | 'ink' | 'light';
  strokeWidthSvg: number;
  rawFill?: string;
  rawStroke?: string;
  isFullRect?: boolean;
}

interface ExtractedSvgText {
  text: string;
  x: number;
  y: number;
  fontSizeSvg: number;
  fillPaint: 'none' | 'ink' | 'light';
}

function parseAttributes(rawAttrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rawAttrs)) !== null) {
    out[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  }
  // Parse inline style="..." declarations
  if (out.style) {
    for (const decl of out.style.split(';')) {
      const colon = decl.indexOf(':');
      if (colon <= 0) continue;
      const k = decl.slice(0, colon).trim().toLowerCase();
      const v = decl.slice(colon + 1).trim();
      if (k && v && !(k in out)) out[k] = v;
    }
  }
  return out;
}

function numAttr(attrs: Record<string, string>, key: string, fallback = 0): number {
  const raw = attrs[key];
  if (!raw) return fallback;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

function sampleEllipse(cx: number, cy: number, rx: number, ry: number, steps = 32): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  const n = Math.max(12, Math.min(64, steps));
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
  }
  return pts;
}

function sampleRoundedRect(
  x: number,
  y: number,
  w: number,
  h: number,
  rxRaw: number,
  ryRaw: number,
): Array<[number, number]> {
  const rx = Math.max(0, Math.min(w * 0.5, rxRaw || ryRaw));
  const ry = Math.max(0, Math.min(h * 0.5, ryRaw || rxRaw));
  if (rx < 1e-4 && ry < 1e-4) {
    return [
      [x, y],
      [x + w, y],
      [x + w, y + h],
      [x, y + h],
    ];
  }
  const pts: Array<[number, number]> = [];
  const corner = (cx: number, cy: number, startRad: number, endRad: number) => {
    const segs = 6;
    for (let i = 0; i <= segs; i++) {
      const a = startRad + ((endRad - startRad) * i) / segs;
      pts.push([cx + rx * Math.cos(a), cy + ry * Math.sin(a)]);
    }
  };
  corner(x + w - rx, y + ry, -Math.PI / 2, 0);
  corner(x + w - rx, y + h - ry, 0, Math.PI / 2);
  corner(x + rx, y + h - ry, Math.PI / 2, Math.PI);
  corner(x + rx, y + ry, Math.PI, Math.PI * 1.5);
  return pts;
}

function parsePointsList(raw: string): Array<[number, number]> {
  const nums = (raw.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? []).map(Number);
  const pts: Array<[number, number]> = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    if (Number.isFinite(nums[i]) && Number.isFinite(nums[i + 1])) {
      pts.push([nums[i], nums[i + 1]]);
    }
  }
  return pts;
}

function parseSvgDocument(svgRaw: string): {
  viewBox?: { minX: number; minY: number; width: number; height: number };
  shapes: ExtractedSvgShape[];
  texts: ExtractedSvgText[];
} {
  // Strip comments, XML decl, and <defs>...</defs> / <style>...</style> / <title>...</title>
  const cleaned = svgRaw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<(defs|style|title|desc|metadata)\b[\s\S]*?<\/\1>/gi, '');

  let viewBox: { minX: number; minY: number; width: number; height: number } | undefined;
  const shapes: ExtractedSvgShape[] = [];
  const texts: ExtractedSvgText[] = [];

  const stack: Array<{ tag: string; style: SvgStyleState }> = [
    {
      tag: '__root',
      style: {
        fill: 'black',
        stroke: 'none',
        strokeWidth: 1,
        opacity: 1,
        fillOpacity: 1,
        strokeOpacity: 1,
        fontSize: 12,
        displayNone: false,
        matrix: IDENTITY,
      },
    },
  ];

  // Match opening/closing tags and capture `<text ...>content</text>` cleanly
  const tagRe = /<\/([a-zA-Z][\w:-]*)\s*>|<([a-zA-Z][\w:-]*)([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  let activeText: { style: SvgStyleState; x: number; y: number; startIdx: number } | null = null;

  while ((m = tagRe.exec(cleaned)) !== null) {
    const closeTag = m[1]?.toLowerCase();
    if (closeTag) {
      if (closeTag === 'text' && activeText) {
        const inner = cleaned
          .slice(activeText.startIdx, m.index)
          .replace(/<[^>]+>/g, '')
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .trim();
        if (inner && !activeText.style.displayNone) {
          const [tx, ty] = applyMat(activeText.style.matrix, activeText.x, activeText.y);
          const scale = matScaleApprox(activeText.style.matrix);
          texts.push({
            text: inner,
            x: tx,
            y: ty,
            fontSizeSvg: activeText.style.fontSize * Math.max(0.1, scale),
            fillPaint: classifyPaint(
              activeText.style.fill,
              activeText.style.opacity * activeText.style.fillOpacity,
            ),
          });
        }
        activeText = null;
      }
      while (stack.length > 1 && stack[stack.length - 1].tag !== closeTag) {
        stack.pop();
      }
      if (stack.length > 1) stack.pop();
      continue;
    }

    const tag = m[2].toLowerCase();
    const rawAttrs = m[3] ?? '';
    const selfClosing = m[4] === '/';
    const attrs = parseAttributes(rawAttrs);
    const parent = stack[stack.length - 1].style;

    const localMatrix = attrs.transform ? parseTransformAttr(attrs.transform) : IDENTITY;
    const style: SvgStyleState = {
      fill: attrs.fill ?? parent.fill,
      stroke: attrs.stroke ?? parent.stroke,
      strokeWidth: attrs['stroke-width'] !== undefined ? numAttr(attrs, 'stroke-width', parent.strokeWidth) : parent.strokeWidth,
      opacity: parent.opacity * (attrs.opacity !== undefined ? numAttr(attrs, 'opacity', 1) : 1),
      fillOpacity: attrs['fill-opacity'] !== undefined ? numAttr(attrs, 'fill-opacity', 1) : parent.fillOpacity,
      strokeOpacity: attrs['stroke-opacity'] !== undefined ? numAttr(attrs, 'stroke-opacity', 1) : parent.strokeOpacity,
      fontSize: attrs['font-size'] !== undefined ? numAttr(attrs, 'font-size', parent.fontSize) : parent.fontSize,
      displayNone:
        parent.displayNone ||
        attrs.display === 'none' ||
        attrs.visibility === 'hidden',
      matrix: mulMat(parent.matrix, localMatrix),
    };

    if (tag === 'svg' && !viewBox) {
      if (attrs.viewbox) {
        const vb = (attrs.viewbox.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? []).map(Number);
        if (vb.length >= 4 && vb[2] > 0 && vb[3] > 0) {
          viewBox = { minX: vb[0], minY: vb[1], width: vb[2], height: vb[3] };
        }
      }
      if (!viewBox) {
        const w = numAttr(attrs, 'width', 0);
        const h = numAttr(attrs, 'height', 0);
        if (w > 0 && h > 0) viewBox = { minX: 0, minY: 0, width: w, height: h };
      }
    }

    if (!style.displayNone) {
      const tolSvg = Math.max(0.15, (viewBox ? Math.max(viewBox.width, viewBox.height) : 200) / 500);
      const fillPaint = classifyPaint(style.fill, style.opacity * style.fillOpacity);
      const strokePaint = classifyPaint(style.stroke, style.opacity * style.strokeOpacity);
      const strokeW = Math.max(0.1, style.strokeWidth * Math.max(0.1, matScaleApprox(style.matrix)));
      let rawSubpaths: ParsedSubpath[] | null = null;
      let isFullRect = false;

      if (tag === 'path' && attrs.d) {
        rawSubpaths = parseSvgPathData(attrs.d, tolSvg);
      } else if (tag === 'line') {
        const x1 = numAttr(attrs, 'x1', 0);
        const y1 = numAttr(attrs, 'y1', 0);
        const x2 = numAttr(attrs, 'x2', 0);
        const y2 = numAttr(attrs, 'y2', 0);
        rawSubpaths = [{ points: [[x1, y1], [x2, y2]], closed: false }];
      } else if (tag === 'polyline' && attrs.points) {
        const pts = parsePointsList(attrs.points);
        if (pts.length >= 2) rawSubpaths = [{ points: pts, closed: false }];
      } else if (tag === 'polygon' && attrs.points) {
        const pts = parsePointsList(attrs.points);
        if (pts.length >= 3) rawSubpaths = [{ points: pts, closed: true }];
      } else if (tag === 'rect') {
        const x = numAttr(attrs, 'x', 0);
        const y = numAttr(attrs, 'y', 0);
        const w = numAttr(attrs, 'width', 0);
        const h = numAttr(attrs, 'height', 0);
        const rx = numAttr(attrs, 'rx', 0);
        const ry = numAttr(attrs, 'ry', 0);
        if (w > 0 && h > 0) {
          rawSubpaths = [{ points: sampleRoundedRect(x, y, w, h, rx, ry), closed: true }];
          if (viewBox && w >= viewBox.width * 0.9 && h >= viewBox.height * 0.9) {
            isFullRect = true;
          }
        }
      } else if (tag === 'circle') {
        const cx = numAttr(attrs, 'cx', 0);
        const cy = numAttr(attrs, 'cy', 0);
        const r = numAttr(attrs, 'r', 0);
        if (r > 0) {
          rawSubpaths = [{ points: sampleEllipse(cx, cy, r, r, Math.max(18, Math.round(r * 1.2))), closed: true }];
        }
      } else if (tag === 'ellipse') {
        const cx = numAttr(attrs, 'cx', 0);
        const cy = numAttr(attrs, 'cy', 0);
        const rx = numAttr(attrs, 'rx', 0);
        const ry = numAttr(attrs, 'ry', 0);
        if (rx > 0 && ry > 0) {
          rawSubpaths = [{ points: sampleEllipse(cx, cy, rx, ry, Math.max(20, Math.round(Math.max(rx, ry) * 1.2))), closed: true }];
        }
      } else if (tag === 'text' && !selfClosing) {
        activeText = {
          style,
          x: numAttr(attrs, 'x', 0),
          y: numAttr(attrs, 'y', 0),
          startIdx: tagRe.lastIndex,
        };
      }

      if (rawSubpaths && rawSubpaths.length > 0 && (fillPaint !== 'none' || strokePaint !== 'none')) {
        const transformed = rawSubpaths.map((sp) => ({
          closed: sp.closed,
          points: sp.points.map(([px, py]) => applyMat(style.matrix, px, py)),
        }));
        shapes.push({
          subpaths: transformed,
          fillPaint,
          strokePaint,
          strokeWidthSvg: strokeW,
          rawFill: style.fill,
          rawStroke: style.stroke,
          isFullRect,
        });
      }
    }

    if (!selfClosing) {
      stack.push({ tag, style });
    }
  }

  return { viewBox, shapes, texts };
}

// ---------------------------------------------------------------------------
// Polygon Geometry Helpers (RDP simplify, signed area, point-in-polygon)
// ---------------------------------------------------------------------------

function pointToSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function rdpSimplify(pts: ReadonlyArray<[number, number]>, eps: number): Array<[number, number]> {
  if (pts.length <= 2) return pts.map((p) => [p[0], p[1]]);
  let maxDist = -1;
  let splitIdx = 0;
  const [ax, ay] = pts[0];
  const [bx, by] = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = pointToSegDist(pts[i][0], pts[i][1], ax, ay, bx, by);
    if (d > maxDist) {
      maxDist = d;
      splitIdx = i;
    }
  }
  if (maxDist > eps) {
    const left = rdpSimplify(pts.slice(0, splitIdx + 1), eps);
    const right = rdpSimplify(pts.slice(splitIdx), eps);
    return [...left.slice(0, -1), ...right];
  }
  return [[ax, ay], [bx, by]];
}

function signedArea(ring: ReadonlyArray<[number, number]>): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = ring[i];
    const [x2, y2] = ring[(i + 1) % ring.length];
    a += x1 * y2 - x2 * y1;
  }
  return a * 0.5;
}

function pointInRing(pt: [number, number], ring: ReadonlyArray<[number, number]>): boolean {
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function ringBounds(pts: ReadonlyArray<[number, number]>): RectMm {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

async function renderSvgToPngDataUri(
  shapes: ExtractedSvgShape[],
  texts: ExtractedSvgText[],
  vb: { minX: number; minY: number; width: number; height: number },
  widthMm: number,
  heightMm: number,
): Promise<string> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const pxPerMm = Math.min(24, Math.max(10, Math.round(480 / Math.max(widthMm, heightMm, 1))));
  const cw = Math.max(64, Math.min(1024, Math.round(widthMm * pxPerMm)));
  const ch = Math.max(64, Math.min(1024, Math.round(heightMm * pxPerMm)));
  const canvas = createCanvas(cw, ch);
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, cw, ch);

  const sx = cw / Math.max(vb.width, 1e-3);
  const sy = ch / Math.max(vb.height, 1e-3);
  const scale = Math.min(sx, sy);
  const ox = (cw - vb.width * scale) * 0.5 - vb.minX * scale;
  const oy = (ch - vb.height * scale) * 0.5 - vb.minY * scale;

  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const sh of shapes) {
    if (sh.isFullRect && sh.fillPaint === 'light') continue;
    ctx.beginPath();
    for (const sp of sh.subpaths) {
      if (sp.points.length < 2) continue;
      ctx.moveTo(sp.points[0][0] * scale + ox, sp.points[0][1] * scale + oy);
      for (let i = 1; i < sp.points.length; i++) {
        ctx.lineTo(sp.points[i][0] * scale + ox, sp.points[i][1] * scale + oy);
      }
      if (sp.closed) ctx.closePath();
    }
    if (sh.fillPaint !== 'none' && sh.rawFill && sh.rawFill !== 'none') {
      ctx.fillStyle = sh.rawFill;
      ctx.fill();
    }
    if (sh.strokePaint !== 'none' && sh.rawStroke && sh.rawStroke !== 'none') {
      ctx.strokeStyle = sh.rawStroke;
      ctx.lineWidth = Math.max(1.2, sh.strokeWidthSvg * scale);
      ctx.stroke();
    }
  }
  for (const t of texts) {
    if (t.fillPaint === 'none') continue;
    ctx.fillStyle = t.fillPaint === 'light' ? '#ffffff' : '#111111';
    ctx.font = `bold ${Math.max(10, Math.round(t.fontSizeSvg * scale))}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(t.text, t.x * scale + ox, t.y * scale + oy);
  }
  const buf = canvas.toBuffer('image/png');
  return `data:image/png;base64,${buf.toString('base64')}`;
}

// ---------------------------------------------------------------------------
// Public Compiler Entrypoint
// ---------------------------------------------------------------------------

export async function compileSvgToSilkPatch(
  scene: Scene,
  options: SvgToSilkOptions,
): Promise<SvgCompileResult> {
  const svgRaw = String(options.svg ?? '').trim();
  if (!svgRaw || !svgRaw.includes('<')) {
    throw new Error('silk.draw_svg 需要有效的 <svg> 字符串内容');
  }

  const parsed = parseSvgDocument(svgRaw);
  if (parsed.shapes.length === 0 && parsed.texts.length === 0) {
    throw new Error('SVG 中未解析到任何可绘制的图形元素（path/circle/ellipse/rect/line/polygon/polyline/text）');
  }

  // Resolve viewBox (fallback to exact parsed geometry bounds)
  let vb = parsed.viewBox;
  if (!vb) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const sh of parsed.shapes) {
      for (const sp of sh.subpaths) {
        for (const [px, py] of sp.points) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
      }
    }
    for (const t of parsed.texts) {
      minX = Math.min(minX, t.x - t.fontSizeSvg);
      maxX = Math.max(maxX, t.x + t.fontSizeSvg);
      minY = Math.min(minY, t.y - t.fontSizeSvg);
      maxY = Math.max(maxY, t.y + t.fontSizeSvg);
    }
    if (!Number.isFinite(minX)) {
      vb = { minX: 0, minY: 0, width: 100, height: 100 };
    } else {
      vb = {
        minX,
        minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
      };
    }
  }

  const aspect = vb.width / Math.max(vb.height, 1e-3);
  const warnings: string[] = [];
  const mode: SvgSilkMode = options.mode === 'color_image' ? 'color_image' : 'vector';
  const minStrokeMm = Math.max(0.15, options.minStrokeWidthMm ?? 0.15);
  const maxPrimitives = Math.max(20, Math.min(800, options.maxPrimitives ?? 360));
  const tag = options.tag?.trim() || 'svg_art';

  // Resolve side + target bounding box (auto blank-space placement if xMm/yMm omitted)
  let side: SilkSide;
  let usedEmptyRect: EmptyRectCandidate | undefined;
  let cxMm: number;
  let cyMm: number;
  let targetW: number;
  let targetH: number;

  const explicitPos = Number.isFinite(options.xMm) && Number.isFinite(options.yMm);
  if (explicitPos) {
    side = options.side === 'bottom' ? 'bottom' : 'top';
    cxMm = options.xMm!;
    cyMm = options.yMm!;
    if (Number.isFinite(options.widthMm) && Number.isFinite(options.heightMm)) {
      targetW = Math.max(2, options.widthMm!);
      targetH = Math.max(2, options.heightMm!);
    } else if (Number.isFinite(options.widthMm)) {
      targetW = Math.max(2, options.widthMm!);
      targetH = targetW / aspect;
    } else if (Number.isFinite(options.heightMm)) {
      targetH = Math.max(2, options.heightMm!);
      targetW = targetH * aspect;
    } else {
      targetW = 14;
      targetH = targetW / aspect;
    }
  } else {
    const reqSides: SilkSide[] =
      options.side === 'top'
        ? ['top']
        : options.side === 'bottom'
          ? ['bottom']
          : ['bottom', 'top']; // Auto prefers bottom silkscreen first (usually cleaner canvas)
    let bestCandidate: EmptyRectCandidate | undefined;
    for (const s of reqSides) {
      const obs = buildSideObstacles(scene, s);
      const extra = s === options.side || reqSides.length === 1 ? (options.extraOccupiedBoxes ?? []) : [];
      const rects = findEmptyRectsOnSide(obs, extra, {
        minWidthMm: 4,
        minHeightMm: 4,
        marginMm: 0.45,
        maxResults: 3,
      });
      if (rects[0] && (!bestCandidate || rects[0].areaMm2 > bestCandidate.areaMm2)) {
        bestCandidate = rects[0];
      }
    }
    if (bestCandidate) {
      usedEmptyRect = bestCandidate;
      side = bestCandidate.side;
      cxMm = bestCandidate.cxMm;
      cyMm = bestCandidate.cyMm;
      const availW = Math.max(2, bestCandidate.widthMm - 0.6);
      const availH = Math.max(2, bestCandidate.heightMm - 0.6);
      const desiredW = Number.isFinite(options.widthMm) ? Math.min(availW, Math.max(2, options.widthMm!)) : availW;
      const desiredH = Number.isFinite(options.heightMm) ? Math.min(availH, Math.max(2, options.heightMm!)) : availH;
      const fitScale = Math.min(desiredW / vb.width, desiredH / vb.height);
      targetW = vb.width * fitScale;
      targetH = vb.height * fitScale;
    } else {
      side = options.side === 'bottom' ? 'bottom' : 'top';
      const boardObs = buildSideObstacles(scene, side);
      cxMm = (boardObs.usable.minX + boardObs.usable.maxX) * 0.5;
      cyMm = (boardObs.usable.minY + boardObs.usable.maxY) * 0.5;
      targetW = Number.isFinite(options.widthMm) ? Math.max(2, options.widthMm!) : Math.min(12, rectWidth(boardObs.usable) * 0.4);
      targetH = targetW / aspect;
      warnings.push(`未在 ${side} 面找到完全无器件的大块空白区，已居中定位至 (${round3(cxMm)}, ${round3(cyMm)})，请结合丝印预演图微调坐标。`);
    }
  }

  const layer = sideToSilkLayer(side);
  const targetBoxMm: RectMm = {
    minX: round3(cxMm - targetW * 0.5),
    minY: round3(cyMm - targetH * 0.5),
    maxX: round3(cxMm + targetW * 0.5),
    maxY: round3(cyMm + targetH * 0.5),
  };

  // SVG -> PCB coordinate mapper (flip Y because SVG is Y-down and EasyEDA PCB is Y-up;
  // horizontally mirror around cxMm when placed on Bottom Silkscreen layer 4).
  const scale = Math.min(targetW / vb.width, targetH / vb.height);
  const drawnW = vb.width * scale;
  const drawnH = vb.height * scale;
  const rotRad = ((((options.rotationDeg ?? 0) % 360) + 360) % 360) * (Math.PI / 180);
  const cosR = Math.cos(rotRad);
  const sinR = Math.sin(rotRad);
  const mirrorX = side === 'bottom' ? -1 : 1;

  const mapSvgPt = (sx: number, sy: number): [number, number] => {
    const lx0 = (sx - vb.minX) * scale - drawnW * 0.5;
    const ly0 = drawnH * 0.5 - (sy - vb.minY) * scale; // Y-up!
    // Apply CCW rotation in the viewer's face frame first, then flip X into Top-View board coords on Bottom L4
    // so flipping the physical PCB over produces the exact intended CCW rotation and non-reversed artwork.
    const rx = lx0 * cosR - ly0 * sinR;
    const ry = lx0 * sinR + ly0 * cosR;
    return [round4(cxMm + rx * mirrorX), round4(cyMm + ry)];
  };

  const addSilkPolylines: PcbSilkPolylineAddOp[] = [];
  const addSilkFills: PcbSilkFillAddOp[] = [];
  const addSilkTexts: PcbSilkTextAddOp[] = [];
  const addSilkObjects: PcbSilkObjectAddOp[] = [];

  let clampedThinStrokes = 0;
  let simplifiedVertices = 0;
  let totalVertices = 0;

  if (mode === 'color_image') {
    const dataUri = await renderSvgToPngDataUri(parsed.shapes, parsed.texts, vb, targetW, targetH);
    addSilkObjects.push({
      layer,
      topLeftXMm: round4(cxMm - drawnW * 0.5),
      topLeftYMm: round4(cyMm + drawnH * 0.5),
      widthMm: round4(drawnW),
      heightMm: round4(drawnH),
      rotationDeg: options.rotationDeg ?? 0,
      // EasyEDA Pro Layer 4 natively mirrors bottom silkscreen objects when `mirror = false`
      mirror: false,
      dataUri,
      fileName: options.fileName?.trim() || `${tag}.png`,
      tag,
    });
  } else {
    const baseTolMm = Math.max(0.02, Math.min(0.15, options.chordToleranceMm ?? 0.035));
    const darkFills: Array<{ rings: Array<Array<[number, number]>>; box: RectMm }> = [];
    // Support BOTH black-on-white SVGs (dark=ink, white-inside-dark=cutout) AND white-on-transparent
    // PCB silkscreen SVGs (`stroke="#fff"` / `fill="#fff"` with zero dark shapes)!
    const hasDarkInk =
      parsed.shapes.some((s) => (!s.isFullRect && s.fillPaint === 'ink') || s.strokePaint === 'ink') ||
      parsed.texts.some((t) => t.fillPaint === 'ink');
    const isInkPaint = (p: 'none' | 'ink' | 'light'): boolean =>
      hasDarkInk ? p === 'ink' : p === 'ink' || p === 'light';

    for (const sh of parsed.shapes) {
      if (sh.isFullRect && sh.fillPaint === 'light') continue;

      // 1. Handle fills (ink solid shapes, plus white cutout holes inside prior dark fills!)
      if (isInkPaint(sh.fillPaint)) {
        const closedRings: Array<Array<[number, number]>> = [];
        for (const sp of sh.subpaths) {
          if (sp.points.length < 3) continue;
          const mapped = sp.points.map(([px, py]) => mapSvgPt(px, py));
          const simp = rdpSimplify(mapped, baseTolMm);
          // Drop duplicate closing vertex for ring storage
          if (
            simp.length >= 2 &&
            Math.hypot(simp[0][0] - simp[simp.length - 1][0], simp[0][1] - simp[simp.length - 1][1]) < 1e-4
          ) {
            simp.pop();
          }
          if (simp.length >= 3 && Math.abs(signedArea(simp)) > 0.005) {
            // Normalize outer ring CCW (positive signed area)
            if (signedArea(simp) < 0) simp.reverse();
            closedRings.push(simp);
            simplifiedVertices += mapped.length - simp.length;
            totalVertices += simp.length;
          }
        }
        if (closedRings.length > 0) {
          darkFills.push({ rings: closedRings, box: ringBounds(closedRings[0]) });
        }
      } else if (hasDarkInk && sh.fillPaint === 'light' && darkFills.length > 0) {
        // Light/white inner shapes (e.g. eye white or wheel hub cutout) become opposite-winding holes inside enclosing dark fill
        for (const sp of sh.subpaths) {
          if (sp.points.length < 3) continue;
          const mapped = sp.points.map(([px, py]) => mapSvgPt(px, py));
          const simp = rdpSimplify(mapped, baseTolMm);
          if (
            simp.length >= 2 &&
            Math.hypot(simp[0][0] - simp[simp.length - 1][0], simp[0][1] - simp[simp.length - 1][1]) < 1e-4
          ) {
            simp.pop();
          }
          if (simp.length < 3 || Math.abs(signedArea(simp)) <= 0.005) continue;
          const samplePt = simp[0];
          for (let i = darkFills.length - 1; i >= 0; i--) {
            if (pointInRing(samplePt, darkFills[i].rings[0])) {
              // Opposite (CW) winding for nonzero fill-rule hole
              if (signedArea(simp) > 0) simp.reverse();
              darkFills[i].rings.push(simp);
              break;
            }
          }
        }
      }

      // 2. Handle strokes -> PCB polylines with JLCPCB `ssl_w` minimum line width clamping
      if (isInkPaint(sh.strokePaint)) {
        const rawStrokeMm = sh.strokeWidthSvg * scale;
        const lineWidthMm = round3(Math.max(minStrokeMm, rawStrokeMm));
        if (rawStrokeMm < minStrokeMm - 1e-4) clampedThinStrokes++;
        for (const sp of sh.subpaths) {
          if (sp.points.length < 2) continue;
          const mapped = sp.points.map(([px, py]) => mapSvgPt(px, py));
          const simp = rdpSimplify(mapped, baseTolMm);
          if (simp.length >= 2) {
            simplifiedVertices += mapped.length - simp.length;
            totalVertices += simp.length;
            addSilkPolylines.push({
              layer,
              pointsMm: simp,
              closed: sp.closed,
              lineWidthMm,
              tag,
            });
          }
        }
      }
    }

    for (const df of darkFills) {
      addSilkFills.push({
        layer,
        polygonsMm: df.rings,
        lineWidthMm: minStrokeMm,
        tag,
      });
    }

    // 3. Handle SVG `<text>` elements
    for (const t of parsed.texts) {
      if (!isInkPaint(t.fillPaint)) continue;
      const [tx, ty] = mapSvgPt(t.x, t.y);
      const fsMm = round3(Math.max(0.8, t.fontSizeSvg * scale));
      addSilkTexts.push({
        layer,
        xMm: tx,
        yMm: ty,
        text: t.text,
        fontSizeMm: fsMm,
        lineWidthMm: round3(Math.max(0.15, fsMm * 0.15)),
        rotationDeg: options.rotationDeg ?? 0,
        alignMode: 5,
        // EasyEDA Pro Layer 4 natively mirrors bottom text when `mirror = false`
        mirror: false,
        tag: `${tag}_text`,
      });
    }

    // Enforce primitive budget cap to prevent EasyEDA canvas overload
    const totalCount = addSilkPolylines.length + addSilkFills.length + addSilkTexts.length;
    if (totalCount > maxPrimitives) {
      const dropCount = totalCount - maxPrimitives;
      warnings.push(`SVG 编译图元总数 (${totalCount}) 超出上限 ${maxPrimitives}，已裁剪末尾 ${dropCount} 条次要折线以保证落盘流畅。`);
      const keepPoly = Math.max(0, maxPrimitives - addSilkFills.length - addSilkTexts.length);
      addSilkPolylines.splice(keepPoly);
    }
  }

  // Pre-flight pad/hole/board collision check on target box & strokes
  const obs = buildSideObstacles(scene, side);
  const outOfBoard = !rectInside(targetBoxMm, obs.board, 0.05);
  let padHits = 0;
  let holeHits = 0;
  if (mode === 'color_image') {
    for (const p of obs.pads) {
      if (rectOverlaps(targetBoxMm, p.box, 0.15)) padHits++;
    }
    for (const h of obs.holes) {
      if (rectOverlaps(targetBoxMm, h.box, 0.15)) holeHits++;
    }
  } else {
    const primBoxes: RectMm[] = [
      ...addSilkPolylines.map((pl) => ringBounds(pl.pointsMm)),
      ...addSilkFills.map((sf) => ringBounds(sf.polygonsMm[0])),
    ];
    for (const p of obs.pads) {
      if (primBoxes.some((b) => rectOverlaps(b, p.box, 0.15))) padHits++;
    }
    for (const h of obs.holes) {
      if (primBoxes.some((b) => rectOverlaps(b, h.box, 0.15))) holeHits++;
    }
  }
  if (padHits > 0) warnings.push(`SVG 图案与 ${padHits} 处露铜焊盘距离 <0.15mm（制板时压盘处丝印会被掏空），建议微调坐标或缩小尺寸。`);
  if (holeHits > 0) warnings.push(`SVG 图案与 ${holeHits} 处钻孔/过孔距离 <0.15mm。`);
  if (outOfBoard) warnings.push('SVG 图案边界超出板框范围，请向板内微移或缩小尺寸。');

  const patch: PcbPatch = {
    label: `silk-svg-${tag}-${side}`,
    source: 'library_tool',
    ...(addSilkPolylines.length ? { addSilkPolylines } : {}),
    ...(addSilkFills.length ? { addSilkFills } : {}),
    ...(addSilkTexts.length ? { addSilkTexts } : {}),
    ...(addSilkObjects.length ? { addSilkObjects } : {}),
  };

  return {
    patch,
    side,
    layer,
    mode,
    targetBoxMm,
    viewBox: vb,
    stats: {
      polylines: addSilkPolylines.length,
      fills: addSilkFills.length,
      texts: addSilkTexts.length,
      objects: addSilkObjects.length,
      clampedThinStrokes,
      simplifiedVertices,
      totalVertices,
    },
    collisions: {
      padHits,
      holeHits,
      outOfBoard,
    },
    ...(usedEmptyRect ? { usedEmptyRect } : {}),
    warnings,
  };
}
