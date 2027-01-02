/**
 * Unified `PcbPatch` protocol, offline physical validator, inverse-patch undo generator,
 * and problem-fingerprint 3-strike circuit breaker for the Block-First Level 3 PCB path.
 *
 * Every mutation engine (Macro Tetris block packing, Rust ROUTE3D/BUS_PLAN/TUNE_*,
 * Library 5 scripts, or direct agent refinements) emits a standard `PcbPatch`.
 * Nothing touches the live EasyEDA Pro canvas before passing locked-ref + physical validation.
 */
import crypto from 'node:crypto';
import type { PcbConstraints } from '@eda-pi/protocol';
import { boxInsideBoardPolygonNm, convexPolyInsideBoardPolygonNm } from './boardGeometry.js';
import {
  checkPatchAgainstDesignRules,
  resolveEffectiveDesignRules,
  type EffectiveDesignRules,
} from './designRules.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import { mirrorBoundsY, moveBox } from './pose.js';
import { clear, contains, EDGE, expand, NM, type Body, type Scene } from './scene.js';

export interface PcbPartMoveOp {
  ref: string;
  id?: string;
  xMm: number;
  yMm: number;
  rotationDeg?: number;
  /** Copper side: 1 = Top, 2 = Bottom. Omit to preserve current layer. */
  layer?: 1 | 2;
}

export interface PcbTrackAddOp {
  net: string;
  layer: number;
  widthMm: number;
  /** Polyline vertices in mm (length >= 2). Each adjacent pair becomes one track segment. */
  pointsMm: Array<[number, number]>;
  lock?: boolean;
}

export interface PcbViaAddOp {
  net: string;
  xMm: number;
  yMm: number;
  holeMm: number;
  diameterMm: number;
}

export interface PcbViaModifyOp {
  id: string;
  holeMm: number;
  diameterMm: number;
  net?: string;
}

export interface PcbPourAddOp {
  net: string;
  layer: number;
  polygonMm: Array<[number, number]>;
  fillMethod?: 'solid' | 'grid';
  preserveSilos?: boolean;
  pourName?: string;
  priority?: number;
  lineWidthMm?: number;
}

export interface PcbFillAddOp {
  net?: string;
  layer: number;
  polygonMm: Array<[number, number]>;
  fillMode?: 'solid' | 'grid';
  lineWidthMm?: number;
}

export interface PcbRegionAddOp {
  /** Copper layer (1, 2, 15..44) or 12 (MULTI = all copper layers). */
  layer: number;
  /** Closed polygon ring in mm (>= 3 vertices). */
  polygonMm: Array<[number, number]>;
  /**
   * EasyEDA Pro EPCB_PrimitiveRegionRuleType values:
   * 2=NO_COMPONENTS, 5=NO_WIRES, 6=NO_FILLS, 7=NO_POURS, 8=NO_INNER_ELECTRICAL_LAYERS, 9=FOLLOW_REGION_RULE.
   * Defaults to [6, 7, 8] (prohibit copper pours / fills / inner planes).
   */
  ruleTypes?: number[];
  regionName?: string;
  lineWidthMm?: number;
  lock?: boolean;
}

export interface PcbDesignatorMoveOp {
  ref: string;
  xMm: number;
  yMm: number;
  rotationDeg?: number;
  fontSizeMm?: number;
  lineWidthMm?: number;
  /** EasyEDA align mode (5 = CENTER recommended to avoid anchor offset drift). */
  alignMode?: number;
  mirror?: boolean;
  visible?: boolean;
  /** Allowed silkscreen/assembly layer: 3=TopSilk, 4=BottomSilk, 9=TopAssembly, 10=BottomAssembly. */
  layer?: 3 | 4 | 9 | 10;
}

export type PcbSilkLayerId = 3 | 4 | 9 | 10 | 13;

export interface PcbSilkTextAddOp {
  layer: PcbSilkLayerId;
  xMm: number;
  yMm: number;
  text: string;
  fontSizeMm?: number;
  lineWidthMm?: number;
  rotationDeg?: number;
  /** EasyEDA align mode (default 5 = CENTER). */
  alignMode?: number;
  mirror?: boolean;
  reverse?: boolean;
  expansionMm?: number;
  fontFamily?: string;
  lock?: boolean;
  /** Optional managed metadata tag (e.g. 'pin_label' | 'nameplate' | 'polarity' | 'svg_text'). */
  tag?: string;
}

export interface PcbSilkTextModifyOp {
  id: string;
  layer?: PcbSilkLayerId;
  xMm?: number;
  yMm?: number;
  text?: string;
  fontSizeMm?: number;
  lineWidthMm?: number;
  rotationDeg?: number;
  alignMode?: number;
  mirror?: boolean;
  reverse?: boolean;
  expansionMm?: number;
  fontFamily?: string;
}

export interface PcbSilkPolylineAddOp {
  layer: PcbSilkLayerId;
  pointsMm: Array<[number, number]>;
  closed?: boolean;
  lineWidthMm?: number;
  lock?: boolean;
  tag?: string;
}

export interface PcbSilkFillAddOp {
  layer: PcbSilkLayerId;
  /** One or more closed polygon rings in mm (supports nonzero holes via ComplexPolygon). */
  polygonsMm: Array<Array<[number, number]>>;
  lineWidthMm?: number;
  lock?: boolean;
  tag?: string;
}

export interface PcbSilkObjectAddOp {
  layer: 3 | 4 | 13;
  topLeftXMm: number;
  topLeftYMm: number;
  widthMm: number;
  heightMm: number;
  rotationDeg?: number;
  mirror?: boolean;
  /** Data URI image payload (e.g. `data:image/png;base64,...`). */
  dataUri: string;
  fileName?: string;
  lock?: boolean;
  tag?: string;
}

export interface PcbPatch {
  label?: string;
  source?: 'block_pack' | 'library_tool' | 'sandbox_script' | 'agent_direct' | 'undo';
  moveParts?: PcbPartMoveOp[];
  addTracks?: PcbTrackAddOp[];
  deleteTrackIds?: string[];
  addVias?: PcbViaAddOp[];
  modifyVias?: PcbViaModifyOp[];
  deleteViaIds?: string[];
  addPours?: PcbPourAddOp[];
  deletePourIds?: string[];
  addFills?: PcbFillAddOp[];
  deleteFillIds?: string[];
  addRegions?: PcbRegionAddOp[];
  deleteRegionIds?: string[];
  rebuildCopper?: boolean;
  moveDesignators?: PcbDesignatorMoveOp[];
  addSilkTexts?: PcbSilkTextAddOp[];
  modifySilkTexts?: PcbSilkTextModifyOp[];
  deleteSilkTextIds?: string[];
  addSilkPolylines?: PcbSilkPolylineAddOp[];
  deleteSilkPolylineIds?: string[];
  addSilkFills?: PcbSilkFillAddOp[];
  deleteSilkFillIds?: string[];
  addSilkObjects?: PcbSilkObjectAddOp[];
  deleteSilkObjectIds?: string[];
}

export interface PcbPatchValidationOptions {
  /** Additional locked designators (e.g. from `.eda-agent/pcb-constraints.yaml`). */
  lockedRefs?: Iterable<string>;
  /** Minimum part-to-part clearance in mm (default 0.20 mm). */
  minClearanceMm?: number;
  /** Minimum board-edge clearance in mm (default EDGE = 0.50 mm). */
  edgeClearanceMm?: number;
  /** Enforce that every moved part lies inside boardPolygon/board bounds (default true). */
  enforceBoardContainment?: boolean;
  /** Skip collision check ONLY for verified undo restores of pre-existing canvas states. */
  skipCollisionCheck?: boolean;
  /** Allow placing vias directly inside SMD/PTH pads (default false: strict Via-in-Pad DFM ban). */
  allowViaInPad?: boolean;
  /** Check moved component pads against surviving (undeleted) foreign tracks & vias (default true). */
  checkMovedPartsAgainstSurvivingCopper?: boolean;
  /** Hard-forbid ANY copper/component/outline/pour/via mutation (enforced for `pcb_silkscreen`). */
  silkscreenOnly?: boolean;
  /** Maximum operations allowed in one patch (default 4000). */
  maxOps?: number;
  /** Optional resolved effective design rules floor (P0-1). Auto-resolved from `scene.editorRules` when omitted. */
  effectiveRules?: EffectiveDesignRules | null;
  /** Optional project constraints for resolving effective design rules when `effectiveRules` is omitted. */
  constraints?: PcbConstraints | null;
  /** Optional workspace directory for cached `.eda-agent/pcb-editor-rules.json` lookup. */
  workspaceDir?: string;
  /** Explicitly opt out of the editor DRC minimum width/via floor (default false). */
  allowRuleUnderEditor?: boolean;
}

export interface PcbPatchValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  summary: {
    moveParts: number;
    addTrackSegments: number;
    deleteTracks: number;
    addVias: number;
    modifyVias?: number;
    deleteVias: number;
    addPours: number;
    deletePours: number;
    addFills: number;
    deleteFills: number;
    addRegions?: number;
    deleteRegions?: number;
    moveDesignators: number;
    addSilkTexts?: number;
    modifySilkTexts?: number;
    deleteSilkTexts?: number;
    addSilkPolylines?: number;
    deleteSilkPolylines?: number;
    addSilkFills?: number;
    deleteSilkFills?: number;
    addSilkObjects?: number;
    deleteSilkObjects?: number;
    rebuildCopper: boolean;
    totalOps: number;
  };
  /** Pre-computed inverse move/designator patch (created primitive IDs are appended post-write). */
  inversePatch: PcbPatch;
  transformedBoundsByRef: Record<string, BoundsNm>;
}

export function normalizeRefKey(ref: string): string {
  return String(ref ?? '').trim().toUpperCase();
}

export function normalizeAngleDeg(deg: number): number {
  const r = ((Math.round(deg) % 360) + 360) % 360;
  return r === 360 ? 0 : r;
}

export function isValidCopperLayer(layer: number): boolean {
  return layer === 1 || layer === 2 || (Number.isInteger(layer) && layer >= 15 && layer <= 44);
}

/**
 * Compute exact transformed bounds for a component moved to `(xMm, yMm, rotationDeg, layer)`.
 * Uses EasyEDA Pro's Y-up CCW convention for arbitrary angles (exact 90° steps via `moveBox`,
 * general angle via 4-corner rotation around insertion point + optional Y-mirror `M_y` when flipping side).
 */
export interface ObbMm {
  cx: number;
  cy: number;
  halfW: number;
  halfH: number;
  /** CCW rotation angle in degrees (Y-up coordinate system), normalized to [0, 360). */
  angleDeg: number;
}

export interface ObbPairCollisionMtv {
  colliding: boolean;
  intersecting: boolean;
  distanceMm: number;
  /** Minimum translation vector pushing OBB A clear of OBB B (including `gapMm`). */
  mtvXMm: number;
  mtvYMm: number;
  approxOverlapAreaMm2: number;
}

export function isNonCardinalAngleDeg(deg: number): boolean {
  const norm = normalizeAngleDeg(deg);
  const rem = norm % 90;
  return rem > 0.05 && 90 - rem > 0.05;
}

export function obbCornersMm(obb: ObbMm, padMm = 0): Array<[number, number]> {
  const hw = Math.max(0.01, obb.halfW + padMm);
  const hh = Math.max(0.01, obb.halfH + padMm);
  const rad = (obb.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const ux = c * hw;
  const uy = s * hw;
  const vx = -s * hh;
  const vy = c * hh;
  return [
    [obb.cx - ux - vx, obb.cy - uy - vy],
    [obb.cx + ux - vx, obb.cy + uy - vy],
    [obb.cx + ux + vx, obb.cy + uy + vy],
    [obb.cx - ux + vx, obb.cy - uy + vy],
  ];
}

export function obbCornersNm(obb: ObbMm, padNm = 0): Array<{ xNm: number; yNm: number }> {
  return obbCornersMm(obb, padNm / 1e6).map(([x, y]) => ({
    xNm: Math.round(x * 1e6),
    yNm: Math.round(y * 1e6),
  }));
}

export function obbAabbMm(obb: ObbMm): { minX: number; minY: number; maxX: number; maxY: number } {
  const rad = (obb.angleDeg * Math.PI) / 180;
  const ac = Math.abs(Math.cos(rad));
  const as = Math.abs(Math.sin(rad));
  const ex = obb.halfW * ac + obb.halfH * as;
  const ey = obb.halfW * as + obb.halfH * ac;
  return {
    minX: obb.cx - ex,
    minY: obb.cy - ey,
    maxX: obb.cx + ex,
    maxY: obb.cy + ey,
  };
}

export function aabbToObbMm(b: { minX: number; minY: number; maxX: number; maxY: number }): ObbMm {
  return {
    cx: (b.minX + b.maxX) * 0.5,
    cy: (b.minY + b.maxY) * 0.5,
    halfW: Math.max(0.01, (b.maxX - b.minX) * 0.5),
    halfH: Math.max(0.01, (b.maxY - b.minY) * 0.5),
    angleDeg: 0,
  };
}

export function pointInObbMm(x: number, y: number, obb: ObbMm, tolMm = 0): boolean {
  const dx = x - obb.cx;
  const dy = y - obb.cy;
  const rad = (obb.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const lx = dx * c + dy * s;
  const ly = -dx * s + dy * c;
  return Math.abs(lx) <= obb.halfW + tolMm + 1e-6 && Math.abs(ly) <= obb.halfH + tolMm + 1e-6;
}

function closestPointOnSegment2D(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): [number, number] {
  const abx = bx - ax;
  const aby = by - ay;
  const len2 = abx * abx + aby * aby;
  if (len2 <= 1e-12) return [ax, ay];
  const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / len2));
  return [ax + abx * t, ay + aby * t];
}

/**
 * Exact 2D OBB-vs-OBB clearance & Minimum Translation Vector (SAT + exact Euclidean edge distance).
 * - O(1) AABB broad-phase skip.
 * - 4-axis Separating Axis Theorem (exact for arbitrary tilt angles like 36°/72° LED rings).
 * - Exact polygon-to-polygon Euclidean distance when non-intersecting within `gapMm` (zero corner inflation).
 */
export function computeObbPairCollisionMtvMm(
  a: ObbMm,
  b: ObbMm,
  gapMm: number,
): ObbPairCollisionMtv {
  const ab = obbAabbMm(a);
  const bb = obbAabbMm(b);
  if (
    ab.maxX + gapMm <= bb.minX + 1e-6 ||
    bb.maxX + gapMm <= ab.minX + 1e-6 ||
    ab.maxY + gapMm <= bb.minY + 1e-6 ||
    bb.maxY + gapMm <= ab.minY + 1e-6
  ) {
    return { colliding: false, intersecting: false, distanceMm: gapMm, mtvXMm: 0, mtvYMm: 0, approxOverlapAreaMm2: 0 };
  }

  const radA = (a.angleDeg * Math.PI) / 180;
  const cA = Math.cos(radA);
  const sA = Math.sin(radA);
  const radB = (b.angleDeg * Math.PI) / 180;
  const cB = Math.cos(radB);
  const sB = Math.sin(radB);

  const dx = a.cx - b.cx;
  const dy = a.cy - b.cy;

  const axes: Array<[number, number]> = [
    [cA, sA],
    [-sA, cA],
    [cB, sB],
    [-sB, cB],
  ];

  let maxSep = -Infinity;
  let bestAxisX = 1;
  let bestAxisY = 0;

  for (const [ax, ay] of axes) {
    const centerDist = Math.abs(dx * ax + dy * ay);
    const projA =
      a.halfW * Math.abs(cA * ax + sA * ay) + a.halfH * Math.abs(-sA * ax + cA * ay);
    const projB =
      b.halfW * Math.abs(cB * ax + sB * ay) + b.halfH * Math.abs(-sB * ax + cB * ay);
    const sep = centerDist - (projA + projB);
    if (sep >= gapMm - 1e-6) {
      return { colliding: false, intersecting: false, distanceMm: sep, mtvXMm: 0, mtvYMm: 0, approxOverlapAreaMm2: 0 };
    }
    if (sep > maxSep) {
      maxSep = sep;
      const sign = dx * ax + dy * ay >= 0 ? 1 : -1;
      bestAxisX = ax * sign;
      bestAxisY = ay * sign;
    }
  }

  // Case 1: Strictly intersecting (all 4 SAT axes overlap)
  if (maxSep <= 0) {
    const push = -maxSep + gapMm;
    const minSpan = Math.min(a.halfW * 2, a.halfH * 2, b.halfW * 2, b.halfH * 2);
    return {
      colliding: true,
      intersecting: true,
      distanceMm: 0,
      mtvXMm: bestAxisX * push,
      mtvYMm: bestAxisY * push,
      approxOverlapAreaMm2: Math.max(0.01, push * Math.max(0.1, minSpan)),
    };
  }

  // Case 2: Separated along >= 1 axis with 0 < sep < gapMm -> exact Euclidean polygon-to-polygon distance
  const ptsA = obbCornersMm(a);
  const ptsB = obbCornersMm(b);
  let bestDist2 = Infinity;
  let pushDirX = bestAxisX;
  let pushDirY = bestAxisY;

  for (let i = 0; i < 4; i++) {
    const [pax, pay] = ptsA[i];
    for (let j = 0; j < 4; j++) {
      const [b0x, b0y] = ptsB[j];
      const [b1x, b1y] = ptsB[(j + 1) % 4];
      const [qx, qy] = closestPointOnSegment2D(pax, pay, b0x, b0y, b1x, b1y);
      const vx = pax - qx;
      const vy = pay - qy;
      const d2 = vx * vx + vy * vy;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        if (d2 > 1e-12) {
          const d = Math.sqrt(d2);
          pushDirX = vx / d;
          pushDirY = vy / d;
        }
      }
    }
  }
  for (let j = 0; j < 4; j++) {
    const [pbx, pby] = ptsB[j];
    for (let i = 0; i < 4; i++) {
      const [a0x, a0y] = ptsA[i];
      const [a1x, a1y] = ptsA[(i + 1) % 4];
      const [qx, qy] = closestPointOnSegment2D(pbx, pby, a0x, a0y, a1x, a1y);
      const vx = qx - pbx;
      const vy = qy - pby;
      const d2 = vx * vx + vy * vy;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        if (d2 > 1e-12) {
          const d = Math.sqrt(d2);
          pushDirX = vx / d;
          pushDirY = vy / d;
        }
      }
    }
  }

  const dist = Math.sqrt(bestDist2);
  if (dist >= gapMm - 1e-5) {
    return { colliding: false, intersecting: false, distanceMm: dist, mtvXMm: 0, mtvYMm: 0, approxOverlapAreaMm2: 0 };
  }
  const push = gapMm - dist;
  const minSpan = Math.min(a.halfW * 2, a.halfH * 2, b.halfW * 2, b.halfH * 2);
  return {
    colliding: true,
    intersecting: false,
    distanceMm: dist,
    mtvXMm: pushDirX * push,
    mtvYMm: pushDirY * push,
    approxOverlapAreaMm2: Math.max(0.001, push * Math.max(0.1, minSpan)),
  };
}

/**
 * Recover a part's unrotated local bounding box (centered in part-local frame at `part.rotation = 0`)
 * so rotating an already-tilted component (e.g. a 36° LED from a live capture) NEVER double-inflates its box!
 */
function recoverLocalBoxAtPartZeroNm(part: Body, subBox: BoundsNm): BoundsNm {
  const origRot = normalizeAngleDeg(part.rotation);
  const rawCx = (subBox.minXNm + subBox.maxXNm) * 0.5 - part.xNm;
  const rawCy = (subBox.minYNm + subBox.maxYNm) * 0.5 - part.yNm;
  const bw = Math.max(10_000, subBox.maxXNm - subBox.minXNm);
  const bh = Math.max(10_000, subBox.maxYNm - subBox.minYNm);

  if (!isNonCardinalAngleDeg(origRot)) {
    return {
      minXNm: subBox.minXNm - part.xNm,
      minYNm: subBox.minYNm - part.yNm,
      maxXNm: subBox.maxXNm - part.xNm,
      maxYNm: subBox.maxYNm - part.yNm,
    };
  }

  // Rotate center back by -origRot into component's intrinsic 0° frame
  const radInv = (-origRot * Math.PI) / 180;
  const ci = Math.cos(radInv);
  const si = Math.sin(radInv);
  const lcx = rawCx * ci - rawCy * si;
  const lcy = rawCx * si + rawCy * ci;

  // Analytically invert AABB inflation: Bw = W|c| + H|s|, Bh = W|s| + H|c|
  const ac = Math.abs(Math.cos((origRot * Math.PI) / 180));
  const as = Math.abs(Math.sin((origRot * Math.PI) / 180));
  const det = ac * ac - as * as; // cos(2*theta)
  let w0 = bw;
  let h0 = bh;
  if (Math.abs(det) > 0.15) {
    const solvedW = (bw * ac - bh * as) / det;
    const solvedH = (bh * ac - bw * as) / det;
    const diag = Math.hypot(bw, bh);
    if (solvedW > 10_000 && solvedH > 10_000 && Math.hypot(solvedW, solvedH) <= diag * 1.01) {
      w0 = solvedW;
      h0 = solvedH;
    }
  } else if (subBox === part.bounds && part.pins.length >= 2) {
    // Near 45° fallback: derive exact unrotated span from rotated pins
    let minPx = Infinity;
    let maxPx = -Infinity;
    let minPy = Infinity;
    let maxPy = -Infinity;
    for (const p of part.pins) {
      const dx = p.xNm - part.xNm;
      const dy = p.yNm - part.yNm;
      const rx = dx * ci - dy * si;
      const ry = dx * si + dy * ci;
      const padR = Math.min(p.bounds.maxXNm - p.bounds.minXNm, p.bounds.maxYNm - p.bounds.minYNm) * 0.5;
      if (rx - padR < minPx) minPx = rx - padR;
      if (rx + padR > maxPx) maxPx = rx + padR;
      if (ry - padR < minPy) minPy = ry - padR;
      if (ry + padR > maxPy) maxPy = ry + padR;
    }
    if (Number.isFinite(minPx) && maxPx > minPx && maxPy > minPy) {
      w0 = Math.min(bw, Math.max(maxPx - minPx, bw * 0.45));
      h0 = Math.min(bh, Math.max(maxPy - minPy, bh * 0.45));
    }
  }

  return {
    minXNm: Math.round(lcx - w0 * 0.5),
    minYNm: Math.round(lcy - h0 * 0.5),
    maxXNm: Math.round(lcx + w0 * 0.5),
    maxYNm: Math.round(lcy + h0 * 0.5),
  };
}

/**
 * Exact OBB representation of an existing unmoved `Body` at its current pose on the captured scene.
 */
export function bodyCurrentObbMm(part: Body): ObbMm {
  const origRot = normalizeAngleDeg(part.rotation);
  if (!isNonCardinalAngleDeg(origRot)) {
    return aabbToObbMm({
      minX: part.bounds.minXNm / 1e6,
      minY: part.bounds.minYNm / 1e6,
      maxX: part.bounds.maxXNm / 1e6,
      maxY: part.bounds.maxYNm / 1e6,
    });
  }
  const local0 = recoverLocalBoxAtPartZeroNm(part, part.bounds);
  const cxLocal = (local0.minXNm + local0.maxXNm) * 0.5;
  const cyLocal = (local0.minYNm + local0.maxYNm) * 0.5;
  const rad = (origRot * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return {
    cx: (part.xNm + cxLocal * c - cyLocal * s) / 1e6,
    cy: (part.yNm + cxLocal * s + cyLocal * c) / 1e6,
    halfW: Math.max(0.05, ((local0.maxXNm - local0.minXNm) * 0.5) / 1e6),
    halfH: Math.max(0.05, ((local0.maxYNm - local0.minYNm) * 0.5) / 1e6),
    angleDeg: origRot,
  };
}

/**
 * Compute exact transformed sub-box OBB (for rotated pads, holes, or component body)
 * using the exact non-commutative flip+rotation rule of EasyEDA Pro!
 */
export function transformPartSubObbMm(
  part: Body,
  subBox: BoundsNm,
  targetXMm: number,
  targetYMm: number,
  targetRotationDeg?: number,
  targetLayer?: 1 | 2,
): ObbMm {
  const nextLayer = targetLayer ?? (part.layer === 2 ? 2 : 1);
  const flipped = nextLayer !== part.layer;
  const origRot = normalizeAngleDeg(part.rotation);
  const nextRot = targetRotationDeg !== undefined ? normalizeAngleDeg(targetRotationDeg) : origRot;

  const wasNonCardinal = isNonCardinalAngleDeg(origRot);
  let localBox = wasNonCardinal
    ? recoverLocalBoxAtPartZeroNm(part, subBox)
    : {
        minXNm: subBox.minXNm - part.xNm,
        minYNm: subBox.minYNm - part.yNm,
        maxXNm: subBox.maxXNm - part.xNm,
        maxYNm: subBox.maxYNm - part.yNm,
      };
  if (flipped) {
    localBox = mirrorBoundsY(localBox);
  }

  const effRot = wasNonCardinal
    ? nextRot
    : flipped
      ? (((nextRot + origRot) % 360) + 360) % 360
      : (((nextRot - origRot) % 360) + 360) % 360;

  const lcx = ((localBox.minXNm + localBox.maxXNm) * 0.5) / 1e6;
  const lcy = ((localBox.minYNm + localBox.maxYNm) * 0.5) / 1e6;
  const halfW0 = Math.max(0.01, ((localBox.maxXNm - localBox.minXNm) * 0.5) / 1e6);
  const halfH0 = Math.max(0.01, ((localBox.maxYNm - localBox.minYNm) * 0.5) / 1e6);

  const rad = (effRot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = targetXMm + lcx * cos - lcy * sin;
  const cy = targetYMm + lcx * sin + lcy * cos;

  if (Math.abs(effRot) < 0.05 || Math.abs(effRot - 360) < 0.05 || Math.abs(effRot - 180) < 0.05) {
    return { cx, cy, halfW: halfW0, halfH: halfH0, angleDeg: 0 };
  }
  if (Math.abs(effRot - 90) < 0.05 || Math.abs(effRot - 270) < 0.05) {
    return { cx, cy, halfW: halfH0, halfH: halfW0, angleDeg: 0 };
  }
  return { cx, cy, halfW: halfW0, halfH: halfH0, angleDeg: normalizeAngleDeg(effRot) };
}

export function computeMovedPartBoundsNm(
  part: Body,
  targetXMm: number,
  targetYMm: number,
  targetRotationDeg?: number,
  targetLayer?: 1 | 2,
): { bounds: BoundsNm; obb: ObbMm; rotationDeg: number; layer: number; flipped: boolean } {
  const nextXNm = Math.round(targetXMm * 1e6);
  const nextYNm = Math.round(targetYMm * 1e6);
  const nextLayer = targetLayer ?? (part.layer === 2 ? 2 : 1);
  const flipped = nextLayer !== part.layer;
  const origRot = normalizeAngleDeg(part.rotation);
  const nextRot = targetRotationDeg !== undefined ? normalizeAngleDeg(targetRotationDeg) : origRot;
  const obb = transformPartSubObbMm(part, part.bounds, targetXMm, targetYMm, nextRot, nextLayer);
  // Exact non-commutative composition (EasyEDA Pro native Bottom = R(rot) * M_y):
  // Unflipped: R(nextRot - origRot) * R(origRot) * F = R(nextRot) * F
  // Flipped across X-axis (M_y): R(nextRot) * M_y * R(-origRot) * (R(origRot) * F) = R(nextRot + origRot) * M_y * localBox
  const effRot = flipped
    ? (((nextRot + origRot) % 360) + 360) % 360
    : (((nextRot - origRot) % 360) + 360) % 360;

  if (!isNonCardinalAngleDeg(origRot) && (effRot === 0 || effRot === 90 || effRot === 180 || effRot === 270)) {
    let localBox: BoundsNm = {
      minXNm: part.bounds.minXNm - part.xNm,
      minYNm: part.bounds.minYNm - part.yNm,
      maxXNm: part.bounds.maxXNm - part.xNm,
      maxYNm: part.bounds.maxYNm - part.yNm,
    };
    if (flipped) {
      localBox = mirrorBoundsY(localBox);
    }
    const worldBefore: BoundsNm = {
      minXNm: part.xNm + localBox.minXNm,
      minYNm: part.yNm + localBox.minYNm,
      maxXNm: part.xNm + localBox.maxXNm,
      maxYNm: part.yNm + localBox.maxYNm,
    };
    const bounds = moveBox(
      worldBefore,
      { xNm: part.xNm, yNm: part.yNm },
      {
        dxNm: nextXNm - part.xNm,
        dyNm: nextYNm - part.yNm,
        ...(effRot !== 0 ? { turn: effRot as 90 | 180 | 270 } : {}),
      },
    );
    return { bounds, obb, rotationDeg: nextRot, layer: nextLayer, flipped };
  }

  // Tight AABB derived from exact OBB corners (never double-inflates previously tilted parts!)
  const aabb = obbAabbMm(obb);
  return {
    bounds: {
      minXNm: Math.round(aabb.minX * 1e6),
      minYNm: Math.round(aabb.minY * 1e6),
      maxXNm: Math.round(aabb.maxX * 1e6),
      maxYNm: Math.round(aabb.maxY * 1e6),
    },
    obb,
    rotationDeg: nextRot,
    layer: nextLayer,
    flipped,
  };
}

/**
 * Transform an arbitrary child sub-box (e.g. pad `bounds` or footprint drill `hole.bounds`)
 * using the exact same non-commutative flip+rotation rule as `computeMovedPartBoundsNm`.
 */
export function transformPartSubBoxNm(
  part: Body,
  subBox: BoundsNm,
  targetXMm: number,
  targetYMm: number,
  targetRotationDeg?: number,
  targetLayer?: 1 | 2,
): BoundsNm {
  const nextXNm = Math.round(targetXMm * 1e6);
  const nextYNm = Math.round(targetYMm * 1e6);
  const nextLayer = targetLayer ?? (part.layer === 2 ? 2 : 1);
  const flipped = nextLayer !== part.layer;
  const origRot = normalizeAngleDeg(part.rotation);
  const nextRot = targetRotationDeg !== undefined ? normalizeAngleDeg(targetRotationDeg) : origRot;
  const effRot = flipped
    ? (((nextRot + origRot) % 360) + 360) % 360
    : (((nextRot - origRot) % 360) + 360) % 360;

  let localBox: BoundsNm = {
    minXNm: subBox.minXNm - part.xNm,
    minYNm: subBox.minYNm - part.yNm,
    maxXNm: subBox.maxXNm - part.xNm,
    maxYNm: subBox.maxYNm - part.yNm,
  };
  if (flipped) {
    localBox = mirrorBoundsY(localBox);
  }
  if (effRot === 0 || effRot === 90 || effRot === 180 || effRot === 270) {
    const worldBefore: BoundsNm = {
      minXNm: part.xNm + localBox.minXNm,
      minYNm: part.yNm + localBox.minYNm,
      maxXNm: part.xNm + localBox.maxXNm,
      maxYNm: part.yNm + localBox.maxYNm,
    };
    return moveBox(
      worldBefore,
      { xNm: part.xNm, yNm: part.yNm },
      {
        dxNm: nextXNm - part.xNm,
        dyNm: nextYNm - part.yNm,
        ...(effRot !== 0 ? { turn: effRot as 90 | 180 | 270 } : {}),
      },
    );
  }
  const rad = (effRot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners: Array<[number, number]> = [
    [localBox.minXNm, localBox.minYNm],
    [localBox.maxXNm, localBox.minYNm],
    [localBox.maxXNm, localBox.maxYNm],
    [localBox.minXNm, localBox.maxYNm],
  ];
  let minXNm = Infinity;
  let minYNm = Infinity;
  let maxXNm = -Infinity;
  let maxYNm = -Infinity;
  for (const [lx, ly] of corners) {
    const rx = nextXNm + Math.round(lx * cos - ly * sin);
    const ry = nextYNm + Math.round(lx * sin + ly * cos);
    if (rx < minXNm) minXNm = rx;
    if (ry < minYNm) minYNm = ry;
    if (rx > maxXNm) maxXNm = rx;
    if (ry > maxYNm) maxYNm = ry;
  }
  return { minXNm, minYNm, maxXNm, maxYNm };
}

function hasThroughHoleFeature(part: Body): boolean {
  return (
    part.pins.some((p) => p.layer === 12 || p.layer === 3 || (p.layer !== 1 && p.layer !== 2)) ||
    (part.holes ?? []).some((h) => h.kind !== 'copper')
  );
}

function collectPartThruSubObbs(
  part: Body,
  xMm: number,
  yMm: number,
  rotationDeg: number,
  layer: 1 | 2,
): ObbMm[] {
  const out: ObbMm[] = [];
  for (const pin of part.pins) {
    if (pin.layer === 12 || pin.layer === 3 || (pin.layer !== 1 && pin.layer !== 2)) {
      out.push(transformPartSubObbMm(part, pin.bounds, xMm, yMm, rotationDeg, layer));
    }
  }
  for (const h of part.holes ?? []) {
    if (h.kind === 'copper') continue;
    out.push(transformPartSubObbMm(part, h.bounds, xMm, yMm, rotationDeg, layer));
  }
  return out;
}

export function countPatchOperations(patch: PcbPatch): PcbPatchValidationResult['summary'] {
  const moveParts = Array.isArray(patch.moveParts) ? patch.moveParts.length : 0;
  const addTrackSegments = Array.isArray(patch.addTracks)
    ? patch.addTracks.reduce(
        (acc, t) => acc + (Array.isArray(t?.pointsMm) && t.pointsMm.length >= 2 ? t.pointsMm.length - 1 : 0),
        0,
      )
    : 0;
  const deleteTracks = Array.isArray(patch.deleteTrackIds) ? patch.deleteTrackIds.length : 0;
  const addVias = Array.isArray(patch.addVias) ? patch.addVias.length : 0;
  const modifyVias = Array.isArray(patch.modifyVias) ? patch.modifyVias.length : 0;
  const deleteVias = Array.isArray(patch.deleteViaIds) ? patch.deleteViaIds.length : 0;
  const addPours = Array.isArray(patch.addPours) ? patch.addPours.length : 0;
  const deletePours = Array.isArray(patch.deletePourIds) ? patch.deletePourIds.length : 0;
  const addFills = Array.isArray(patch.addFills) ? patch.addFills.length : 0;
  const deleteFills = Array.isArray(patch.deleteFillIds) ? patch.deleteFillIds.length : 0;
  const addRegions = Array.isArray(patch.addRegions) ? patch.addRegions.length : 0;
  const deleteRegions = Array.isArray(patch.deleteRegionIds) ? patch.deleteRegionIds.length : 0;
  const moveDesignators = Array.isArray(patch.moveDesignators) ? patch.moveDesignators.length : 0;
  const addSilkTexts = Array.isArray(patch.addSilkTexts) ? patch.addSilkTexts.length : 0;
  const modifySilkTexts = Array.isArray(patch.modifySilkTexts) ? patch.modifySilkTexts.length : 0;
  const deleteSilkTexts = Array.isArray(patch.deleteSilkTextIds) ? patch.deleteSilkTextIds.length : 0;
  const addSilkPolylines = Array.isArray(patch.addSilkPolylines) ? patch.addSilkPolylines.length : 0;
  const deleteSilkPolylines = Array.isArray(patch.deleteSilkPolylineIds) ? patch.deleteSilkPolylineIds.length : 0;
  const addSilkFills = Array.isArray(patch.addSilkFills) ? patch.addSilkFills.length : 0;
  const deleteSilkFills = Array.isArray(patch.deleteSilkFillIds) ? patch.deleteSilkFillIds.length : 0;
  const addSilkObjects = Array.isArray(patch.addSilkObjects) ? patch.addSilkObjects.length : 0;
  const deleteSilkObjects = Array.isArray(patch.deleteSilkObjectIds) ? patch.deleteSilkObjectIds.length : 0;
  const rebuildCopper = patch.rebuildCopper === true;
  const totalOps =
    moveParts +
    addTrackSegments +
    deleteTracks +
    addVias +
    modifyVias +
    deleteVias +
    addPours +
    deletePours +
    addFills +
    deleteFills +
    addRegions +
    deleteRegions +
    moveDesignators +
    addSilkTexts +
    modifySilkTexts +
    deleteSilkTexts +
    addSilkPolylines +
    deleteSilkPolylines +
    addSilkFills +
    deleteSilkFills +
    addSilkObjects +
    deleteSilkObjects +
    (rebuildCopper ? 1 : 0);
  return {
    moveParts,
    addTrackSegments,
    deleteTracks,
    addVias,
    ...(modifyVias > 0 ? { modifyVias } : {}),
    deleteVias,
    addPours,
    deletePours,
    addFills,
    deleteFills,
    ...(addRegions > 0 ? { addRegions } : {}),
    ...(deleteRegions > 0 ? { deleteRegions } : {}),
    moveDesignators,
    ...(addSilkTexts > 0 ? { addSilkTexts } : {}),
    ...(modifySilkTexts > 0 ? { modifySilkTexts } : {}),
    ...(deleteSilkTexts > 0 ? { deleteSilkTexts } : {}),
    ...(addSilkPolylines > 0 ? { addSilkPolylines } : {}),
    ...(deleteSilkPolylines > 0 ? { deleteSilkPolylines } : {}),
    ...(addSilkFills > 0 ? { addSilkFills } : {}),
    ...(deleteSilkFills > 0 ? { deleteSilkFills } : {}),
    ...(addSilkObjects > 0 ? { addSilkObjects } : {}),
    ...(deleteSilkObjects > 0 ? { deleteSilkObjects } : {}),
    rebuildCopper,
    totalOps,
  };
}

/**
 * Validate a `PcbPatch` strictly offline against a captured `Scene`:
 * 1. Zero mutation of `PrimitiveLock === true` or `lockedRefs`.
 * 2. Finite numeric parameters, valid copper layers, bounded op counts.
 * 3. Exact board-polygon / hole containment and pairwise component clearance checks.
 * 4. Emits an exact `inversePatch` for rollback snapshots.
 */
const EDGE_OVERHANG_REF_RE = /^(?:J|CN|CON|USB|JK|SW|BTN|KEY|ANT|RF)\d*$/i;
const EDGE_OVERHANG_NAME_RE =
  /(?:TYPE[\s_-]?C|USB|HDMI|RJ45|ETHERNET|AUDIO|JACK|PJ-?3\d{2}|HEADPHONE|EARPHONE|MICRO[\s_-]?SD|TF[\s_-]?CARD|SD[\s_-]?CARD|CARD[\s_-]?SLOT|BARREL|DC[\s_-]?JACK|SMA|BNC|RP-?SMA|WROOM|WROVER|ESP32|ESP8266|NRF52|PCB[\s_-]?ANT|ANTENNA|BLUETOOTH|BLE[\s_-]?MOD|TACTILE|SLIDE[\s_-]?SW|TOGGLE|ENCODER)/i;
const BATTERY_HOLDER_RE = /(?:BATT|BATTERY|HOLDER|CELL|18650|CR2032|BH-?AA|AA[\s_-]?HOLDER|AAA[\s_-]?HOLDER)/i;
export const MAX_EDGE_OVERHANG_MM = 4.0;
const MAX_EDGE_OVERHANG_NM = Math.round(MAX_EDGE_OVERHANG_MM * 1e6);
const EDGE_OVERHANG_PAD_CLEARANCE_NM = 200_000; // 0.20 mm JLCPCB pad-to-board-edge minimum

/**
 * Identify board-edge mating connectors, side switches, and PCB-antenna modules whose
 * mechanical front lip / barrel / antenna nose is physically designed to sit flush (`0 mm`)
 * or protrude cleanly across the outer PCB edge while keeping all copper pads safely inside.
 * Note: IEEE/IPC `BT*` designators denote battery holders (NOT RF antennas) unless their name
 * explicitly declares a Bluetooth/antenna module.
 */
export function isBoardEdgeOverhangPart(part: Pick<Body, 'ref' | 'name'>): boolean {
  const ref = String(part.ref ?? '').trim();
  const name = String(part.name ?? '').trim();
  if (/^BT\d*$/i.test(ref) && (!name || BATTERY_HOLDER_RE.test(name) || !EDGE_OVERHANG_NAME_RE.test(name))) {
    return false;
  }
  return EDGE_OVERHANG_REF_RE.test(ref) || (Boolean(name) && EDGE_OVERHANG_NAME_RE.test(name));
}

function obbToBoundsNm(obb: ObbMm): BoundsNm {
  const ab = obbAabbMm(obb);
  return {
    minXNm: Math.round(ab.minX * 1e6),
    minYNm: Math.round(ab.minY * 1e6),
    maxXNm: Math.round(ab.maxX * 1e6),
    maxYNm: Math.round(ab.maxY * 1e6),
  };
}

export function validatePcbPatchOffline(
  scene: Scene,
  patch: PcbPatch,
  opts: PcbPatchValidationOptions = {},
): PcbPatchValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const summary = countPatchOperations(patch);
  const maxOps = Math.max(1, Number.isFinite(opts.maxOps) ? opts.maxOps! : 4000);
  const gapNm = Math.max(0, Math.round((Number.isFinite(opts.minClearanceMm) ? opts.minClearanceMm! : 0.2) * 1e6));
  const edgeNm = Math.max(0, Math.round((Number.isFinite(opts.edgeClearanceMm) ? opts.edgeClearanceMm! : EDGE / 1e6) * 1e6));
  const enforceBoard = opts.enforceBoardContainment !== false;
  const skipCollision = opts.skipCollisionCheck === true && patch.source === 'undo';

  if (summary.totalOps === 0) {
    errors.push('PcbPatch 为空：未包含任何有效写操作');
  }
  if (summary.totalOps > maxOps) {
    errors.push(`PcbPatch 操作总数 ${summary.totalOps} 超出上限 ${maxOps}`);
  }

  // Hard copper-immutability gate for `pcb_silkscreen` (silkscreen/assembly layers only)
  if (opts.silkscreenOnly === true) {
    const forbiddenCopperOps: string[] = [];
    if (summary.moveParts > 0) forbiddenCopperOps.push(`moveParts(${summary.moveParts})`);
    if (summary.addTrackSegments > 0) forbiddenCopperOps.push(`addTracks(${summary.addTrackSegments})`);
    if (summary.deleteTracks > 0) forbiddenCopperOps.push(`deleteTrackIds(${summary.deleteTracks})`);
    if (summary.addVias > 0) forbiddenCopperOps.push(`addVias(${summary.addVias})`);
    if ((summary.modifyVias ?? 0) > 0) forbiddenCopperOps.push(`modifyVias(${summary.modifyVias})`);
    if (summary.deleteVias > 0) forbiddenCopperOps.push(`deleteViaIds(${summary.deleteVias})`);
    if (summary.addPours > 0) forbiddenCopperOps.push(`addPours(${summary.addPours})`);
    if (summary.deletePours > 0) forbiddenCopperOps.push(`deletePourIds(${summary.deletePours})`);
    if (summary.addFills > 0) forbiddenCopperOps.push(`addFills(${summary.addFills})`);
    if (summary.deleteFills > 0) forbiddenCopperOps.push(`deleteFillIds(${summary.deleteFills})`);
    if ((summary.addRegions ?? 0) > 0) forbiddenCopperOps.push(`addRegions(${summary.addRegions})`);
    if ((summary.deleteRegions ?? 0) > 0) forbiddenCopperOps.push(`deleteRegionIds(${summary.deleteRegions})`);
    if (summary.rebuildCopper) forbiddenCopperOps.push('rebuildCopper');
    if (forbiddenCopperOps.length > 0) {
      errors.push(
        `铜皮不可变硬锁拦截 (silkscreenOnly)：禁止执行电气/器件/铜皮操作 [${forbiddenCopperOps.join(', ')}]`,
      );
    }
  }

  const lockedSet = new Set<string>();
  if (opts.lockedRefs) {
    for (const r of opts.lockedRefs) {
      const k = normalizeRefKey(r);
      if (k) lockedSet.add(k);
    }
  }
  const partByRef = new Map<string, Body>();
  const partById = new Map<string, Body>();
  for (const p of scene.parts) {
    partByRef.set(normalizeRefKey(p.ref), p);
    partById.set(p.id, p);
  }

  const inverseMoves: PcbPartMoveOp[] = [];
  const seenMoveIds = new Set<string>();
  const movedState = new Map<
    string,
    { part: Body; op: PcbPartMoveOp; bounds: BoundsNm; obb: ObbMm; layer: number; thru: boolean }
  >();
  const transformedBoundsByRef: Record<string, BoundsNm> = {};

  for (const op of patch.moveParts ?? []) {
    if (!op || typeof op !== 'object') {
      errors.push('moveParts 包含非法空元素');
      continue;
    }
    const key = normalizeRefKey(op.ref);
    const part = (op.id ? partById.get(op.id) : undefined) ?? partByRef.get(key);
    if (!part) {
      errors.push(`moveParts 目标器件不存在：${op.ref}`);
      continue;
    }
    if (seenMoveIds.has(part.id)) {
      errors.push(`moveParts 重复移动同一器件：${part.ref}`);
      continue;
    }
    seenMoveIds.add(part.id);
    if (part.fixed || lockedSet.has(normalizeRefKey(part.ref))) {
      const reasonTag = lockedSet.has(normalizeRefKey(part.ref))
        ? 'pcb-constraints.yaml locked_refs'
        : part.fixedReason === 'group_or_reuse'
          ? '嘉立创编组/复用块成员'
          : part.fixedReason === 'child_lock'
            ? '封装子图元 PrimitiveLock'
            : part.fixedReason === 'child_copper'
              ? '封装内嵌铜皮/散热过孔'
              : 'PrimitiveLock';
      errors.push(`硬安全阀拦截：禁止移动已锁定器件 ${part.ref}（来源：${reasonTag}）`);
      continue;
    }
    if (!Number.isFinite(op.xMm) || !Number.isFinite(op.yMm)) {
      errors.push(`器件 ${part.ref} 目标坐标非有限数`);
      continue;
    }
    if (op.rotationDeg !== undefined && !Number.isFinite(op.rotationDeg)) {
      errors.push(`器件 ${part.ref} 旋转角非有限数`);
      continue;
    }
    if (op.layer !== undefined && op.layer !== 1 && op.layer !== 2) {
      errors.push(`器件 ${part.ref} 目标层别必须为 1 (Top) 或 2 (Bottom)`);
      continue;
    }

    const moved = computeMovedPartBoundsNm(part, op.xMm, op.yMm, op.rotationDeg, op.layer);
    movedState.set(part.id, {
      part,
      op,
      bounds: moved.bounds,
      obb: moved.obb,
      layer: moved.layer,
      thru: hasThroughHoleFeature(part),
    });
    transformedBoundsByRef[part.ref] = moved.bounds;

    inverseMoves.push({
      ref: part.ref,
      id: part.id,
      xMm: Math.round((part.xNm / 1e6) * 10000) / 10000,
      yMm: Math.round((part.yNm / 1e6) * 10000) / 10000,
      rotationDeg: normalizeAngleDeg(part.rotation),
      layer: part.layer === 2 ? 2 : 1,
    });
  }

  // Board containment & pairwise clearance on all moved parts
  const usableBoard = expand(scene.board, -edgeNm);
  const usePoly =
    Array.isArray(scene.boardPolygon) &&
    scene.boardPolygon.length >= 3 &&
    (scene.boardOutlineKind !== 'rect' || (scene.boardHoles?.length ?? 0) > 0);
  const movedList = [...movedState.values()];

  const gapMm = gapNm / 1e6;
  const otherObbCache = new Map<string, ObbMm>();
  const getOtherObb = (part: Body): ObbMm => {
    let obb = otherObbCache.get(part.id);
    if (!obb) {
      obb = bodyCurrentObbMm(part);
      otherObbCache.set(part.id, obb);
    }
    return obb;
  };
  const movedThruCache = new Map<string, ObbMm[]>();
  const getMovedThruObbs = (item: { part: Body; op: PcbPartMoveOp; layer: number; thru: boolean }): ObbMm[] => {
    if (!item.thru) return [];
    let list = movedThruCache.get(item.part.id);
    if (!list) {
      list = collectPartThruSubObbs(
        item.part,
        item.op.xMm,
        item.op.yMm,
        item.op.rotationDeg ?? item.part.rotation,
        item.layer === 2 ? 2 : 1,
      );
      movedThruCache.set(item.part.id, list);
    }
    return list;
  };
  const otherThruCache = new Map<string, ObbMm[]>();
  const getOtherThruObbs = (part: Body): ObbMm[] => {
    if (!hasThroughHoleFeature(part)) return [];
    let list = otherThruCache.get(part.id);
    if (!list) {
      list = collectPartThruSubObbs(
        part,
        part.xNm / 1e6,
        part.yNm / 1e6,
        part.rotation,
        part.layer === 2 ? 2 : 1,
      );
      otherThruCache.set(part.id, list);
    }
    return list;
  };
  const oppositeSideHitsThru = (
    obbA: ObbMm,
    thruA: ObbMm[],
    obbB: ObbMm,
    thruB: ObbMm[],
  ): boolean => {
    for (const tb of thruB) {
      if (computeObbPairCollisionMtvMm(obbA, tb, gapMm).colliding) return true;
    }
    for (const ta of thruA) {
      if (computeObbPairCollisionMtvMm(ta, obbB, gapMm).colliding) return true;
    }
    for (const ta of thruA) {
      for (const tb of thruB) {
        if (computeObbPairCollisionMtvMm(ta, tb, gapMm).colliding) return true;
      }
    }
    return false;
  };

  for (const item of movedList) {
    if (enforceBoard) {
      const allowOverhang = isBoardEdgeOverhangPart(item.part) && item.part.pins.length > 0;
      let boardOk: boolean;
      if (allowOverhang) {
        // Board-edge connectors / RF antenna modules may sit flush (0 mm) or overhang the OUTER board
        // outline by up to MAX_EDGE_OVERHANG_MM (4.0 mm), provided:
        // 1) Mechanical body stays within outer envelope + MAX_EDGE_OVERHANG_NM (never floating off-board);
        // 2) Every copper pad stays strictly inside the board outline by >= min(edgeNm, 0.20 mm) & clear of holes;
        // 3) Mechanical body never intrudes into interior mounting holes / board cutouts.
        const padEdgeNm = Math.min(edgeNm, EDGE_OVERHANG_PAD_CLEARANCE_NM);
        const usablePadRect = expand(scene.board, -padEdgeNm);
        const maxOuterRect = expand(scene.board, MAX_EDGE_OVERHANG_NM);
        let ok = contains(maxOuterRect, item.bounds);
        if (ok && (scene.boardHoles?.length ?? 0) > 0) {
          const outerHoleGuardPoly: PointNm[] = [
            { xNm: maxOuterRect.minXNm, yNm: maxOuterRect.minYNm },
            { xNm: maxOuterRect.maxXNm, yNm: maxOuterRect.minYNm },
            { xNm: maxOuterRect.maxXNm, yNm: maxOuterRect.maxYNm },
            { xNm: maxOuterRect.minXNm, yNm: maxOuterRect.maxYNm },
          ];
          ok = isNonCardinalAngleDeg(item.obb.angleDeg)
            ? convexPolyInsideBoardPolygonNm(obbCornersNm(item.obb, padEdgeNm), outerHoleGuardPoly, scene.boardHoles!)
            : boxInsideBoardPolygonNm(item.bounds, outerHoleGuardPoly, scene.boardHoles!, padEdgeNm);
        }
        if (ok) {
          for (const pin of item.part.pins) {
            const padObb = transformPartSubObbMm(
              item.part,
              pin.bounds,
              item.op.xMm,
              item.op.yMm,
              item.op.rotationDeg ?? item.part.rotation,
              item.layer === 2 ? 2 : 1,
            );
            const padBounds = obbToBoundsNm(padObb);
            if (!contains(usablePadRect, padBounds)) {
              ok = false;
              break;
            }
            if (usePoly) {
              const padInPoly = isNonCardinalAngleDeg(padObb.angleDeg)
                ? convexPolyInsideBoardPolygonNm(obbCornersNm(padObb, padEdgeNm), scene.boardPolygon!, scene.boardHoles ?? [])
                : boxInsideBoardPolygonNm(padBounds, scene.boardPolygon!, scene.boardHoles ?? [], padEdgeNm);
              if (!padInPoly) {
                ok = false;
                break;
              }
            }
          }
        }
        boardOk = ok;
      } else {
        const inRect = contains(usableBoard, item.bounds);
        const inPoly = !usePoly
          ? true
          : isNonCardinalAngleDeg(item.obb.angleDeg)
            ? convexPolyInsideBoardPolygonNm(obbCornersNm(item.obb, edgeNm), scene.boardPolygon!, scene.boardHoles ?? [])
            : boxInsideBoardPolygonNm(item.bounds, scene.boardPolygon!, scene.boardHoles ?? [], edgeNm);
        boardOk = inRect && inPoly;
      }
      if (!boardOk) {
        errors.push(
          allowOverhang
            ? `板边接口器件 ${item.part.ref} 焊盘越出板框安全铜距（需留 ≥ 0.2 mm）、悬出超限（> ${MAX_EDGE_OVERHANG_MM} mm）或侵入安装孔/挖槽`
            : `器件 ${item.part.ref} 越出板框安全边界（需留板边 ${Math.round(edgeNm / 1000) / 1000} mm）或侵入挖槽`,
        );
      }
    }

    // Skip collision checks only for 0-pin non-BOM mechanical/graphic items; moved DNP footprints
    // with real copper pads (e.g. J2 CR2032, Y1 crystal, C28 trim cap) MUST be collision-checked!
    const itemIsNonElec = item.part.addIntoBom === false && item.part.pins.length === 0;
    if (skipCollision || itemIsNonElec) continue;
    // Check against unmoved parts on colliding layers (exact OBB clearance for tilted parts!)
    for (const other of scene.parts) {
      if (movedState.has(other.id)) continue;
      if (other.addIntoBom === false && !other.fixed) {
        const otherInBoard =
          other.pins.length > 0 &&
          other.bounds.maxXNm > scene.board.minXNm &&
          other.bounds.minXNm < scene.board.maxXNm &&
          other.bounds.maxYNm > scene.board.minYNm &&
          other.bounds.minYNm < scene.board.maxYNm;
        if (!otherInBoard) continue;
      }
      const otherThru = hasThroughHoleFeature(other);
      const sameSide = item.layer === other.layer || item.layer === 3 || other.layer === 3;
      if (!sameSide && !item.thru && !otherThru) continue;
      if (!clear(item.bounds, other.bounds, gapNm)) {
        if (sameSide) {
          const useObb = isNonCardinalAngleDeg(item.obb.angleDeg) || isNonCardinalAngleDeg(other.rotation);
          if (!useObb || computeObbPairCollisionMtvMm(item.obb, getOtherObb(other), gapMm).colliding) {
            errors.push(`器件 ${item.part.ref} 与未移动器件 ${other.ref} 发生碰撞或间距不足`);
          }
        } else if (
          oppositeSideHitsThru(item.obb, getMovedThruObbs(item), getOtherObb(other), getOtherThruObbs(other))
        ) {
          errors.push(`器件 ${item.part.ref} 与异面通孔器件 ${other.ref} 的穿板焊盘/过孔禁区发生碰撞或间距不足`);
        }
      }
    }
  }

  // Pairwise check among moved parts (exact OBB clearance for tilted parts, including moved DNP footprints!)
  if (!skipCollision) {
    for (let i = 0; i < movedList.length; i++) {
      const a = movedList[i];
      if (a.part.addIntoBom === false && a.part.pins.length === 0) continue;
      for (let j = i + 1; j < movedList.length; j++) {
        const b = movedList[j];
        if (b.part.addIntoBom === false && b.part.pins.length === 0) continue;
        const sameSide = a.layer === b.layer || a.layer === 3 || b.layer === 3;
        if (!sameSide && !a.thru && !b.thru) continue;
        if (!clear(a.bounds, b.bounds, gapNm)) {
          if (sameSide) {
            const useObb = isNonCardinalAngleDeg(a.obb.angleDeg) || isNonCardinalAngleDeg(b.obb.angleDeg);
            if (!useObb || computeObbPairCollisionMtvMm(a.obb, b.obb, gapMm).colliding) {
              errors.push(`器件 ${a.part.ref} 与 ${b.part.ref} 碰撞或间距小于 ${(gapNm / 1e6).toFixed(2)} mm`);
            }
          } else if (
            oppositeSideHitsThru(a.obb, getMovedThruObbs(a), b.obb, getMovedThruObbs(b))
          ) {
            errors.push(
              `器件 ${a.part.ref} 与异面通孔器件 ${b.part.ref} 的穿板焊盘/过孔禁区碰撞或间距小于 ${(gapNm / 1e6).toFixed(2)} mm`,
            );
          }
        }
      }
    }
  }

  // Check moved electrical part pads against surviving (undeleted) foreign tracks & vias on live routed boards
  if (!skipCollision && movedList.length > 0 && opts.checkMovedPartsAgainstSurvivingCopper !== false) {
    const deletedTrackIdSet = new Set(
      (patch.deleteTrackIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean),
    );
    const deletedViaIdSet = new Set(
      (patch.deleteViaIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean),
    );
    const survivingTracks = (scene.tracks ?? []).filter((tr) => !deletedTrackIdSet.has(tr.id));
    const survivingVias = (scene.obstacles ?? []).filter(
      (o) => o.type === 'Via' && !deletedViaIdSet.has(o.id),
    );
    if (survivingTracks.length > 0 || survivingVias.length > 0) {
      const pointToLocalBoxDistMm = (lx: number, ly: number, hw: number, hh: number): number => {
        const ex = Math.max(0, Math.abs(lx) - hw);
        const ey = Math.max(0, Math.abs(ly) - hh);
        return Math.hypot(ex, ey);
      };
      const segToLocalBoxDistMm = (
        ax: number,
        ay: number,
        bx: number,
        by: number,
        hw: number,
        hh: number,
      ): number => {
        // Liang-Barsky clip against [-hw, hw] x [-hh, hh]
        const dx = bx - ax;
        const dy = by - ay;
        let t0 = 0;
        let t1 = 1;
        const planes: Array<[number, number]> = [
          [-dx, ax + hw],
          [dx, hw - ax],
          [-dy, ay + hh],
          [dy, hh - ay],
        ];
        let intersects = true;
        for (const [p, q] of planes) {
          if (Math.abs(p) < 1e-12) {
            if (q < 0) {
              intersects = false;
              break;
            }
          } else {
            const r = q / p;
            if (p < 0) {
              if (r > t1) {
                intersects = false;
                break;
              }
              if (r > t0) t0 = r;
            } else {
              if (r < t0) {
                intersects = false;
                break;
              }
              if (r < t1) t1 = r;
            }
          }
        }
        if (intersects && t0 <= t1) return 0;
        // Minimum of endpoints-to-box & box-corners-to-segment
        let best = Math.min(
          pointToLocalBoxDistMm(ax, ay, hw, hh),
          pointToLocalBoxDistMm(bx, by, hw, hh),
        );
        const lenSq = dx * dx + dy * dy;
        const corners: Array<[number, number]> = [
          [-hw, -hh],
          [hw, -hh],
          [hw, hh],
          [-hw, hh],
        ];
        for (const [cx, cy] of corners) {
          const t = lenSq > 1e-12 ? Math.max(0, Math.min(1, ((cx - ax) * dx + (cy - ay) * dy) / lenSq)) : 0;
          const d = Math.hypot(cx - (ax + t * dx), cy - (ay + t * dy));
          if (d < best) best = d;
        }
        return best;
      };
      const segToObbDistMm = (ax: number, ay: number, bx: number, by: number, obb: ObbMm): number => {
        const rad = (-obb.angleDeg * Math.PI) / 180;
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        const lax = (ax - obb.cx) * c - (ay - obb.cy) * s;
        const lay = (ax - obb.cx) * s + (ay - obb.cy) * c;
        const lbx = (bx - obb.cx) * c - (by - obb.cy) * s;
        const lby = (bx - obb.cx) * s + (by - obb.cy) * c;
        return segToLocalBoxDistMm(lax, lay, lbx, lby, obb.halfW, obb.halfH);
      };

      const HARD_COPPER_PAD_GAP_MM = 0.08;
      for (const item of movedList) {
        if (item.part.pins.length === 0) continue;
        // Skip parts that barely moved (< 0.01 mm, same rot & layer) so pre-existing board quirks aren't re-flagged
        const unchanged =
          Math.abs(item.op.xMm * 1e6 - item.part.xNm) < 10_000 &&
          Math.abs(item.op.yMm * 1e6 - item.part.yNm) < 10_000 &&
          (item.op.rotationDeg === undefined || Math.abs(item.op.rotationDeg - item.part.rotation) < 0.01) &&
          item.layer === item.part.layer;
        if (unchanged) continue;

        for (const pin of item.part.pins) {
          const padObb = transformPartSubObbMm(
            item.part,
            pin.bounds,
            item.op.xMm,
            item.op.yMm,
            item.op.rotationDeg,
            item.op.layer,
          );
          const effPinLayer = pin.layer === 12 || pin.layer === 3 ? 12 : item.layer === 2 ? 2 : 1;
          const padNet = (pin.net ?? '').trim();
          const padBoundR = Math.hypot(padObb.halfW, padObb.halfH);

          for (const tr of survivingTracks) {
            if (effPinLayer !== 12 && tr.layer !== effPinLayer) continue;
            const trNet = (tr.net ?? '').trim();
            if (padNet && trNet && padNet === trNet) continue;
            const ax = tr.a.xNm / 1e6;
            const ay = tr.a.yNm / 1e6;
            const bx = tr.b.xNm / 1e6;
            const by = tr.b.yNm / 1e6;
            const halfW = tr.widthNm / 2e6;
            const reach = padBoundR + halfW + HARD_COPPER_PAD_GAP_MM;
            if (
              Math.max(ax, bx) < padObb.cx - reach ||
              Math.min(ax, bx) > padObb.cx + reach ||
              Math.max(ay, by) < padObb.cy - reach ||
              Math.min(ay, by) > padObb.cy + reach
            ) {
              continue;
            }
            if (segToObbDistMm(ax, ay, bx, by, padObb) < halfW + HARD_COPPER_PAD_GAP_MM) {
              errors.push(
                `器件 ${item.part.ref} 挪动后焊盘 ${pin.number}(${padNet || 'NC'}) 与未删除的异网导线(${trNet || 'NC'}, L${tr.layer}) 碰撞/短路（请先拆线或改用 place.rework_region）`,
              );
              break;
            }
          }

          if (opts.allowViaInPad !== true) {
            for (const via of survivingVias) {
              const vcx = (via.bounds.minXNm + via.bounds.maxXNm) / 2e6;
              const vcy = (via.bounds.minYNm + via.bounds.maxYNm) / 2e6;
              const vr = Math.max(via.bounds.maxXNm - via.bounds.minXNm, via.bounds.maxYNm - via.bounds.minYNm) / 2e6;
              const viaNet = (via.net ?? '').trim();
              const reqDist = padNet && viaNet && padNet === viaNet ? Math.max(0.1, vr - 0.02) : vr + HARD_COPPER_PAD_GAP_MM;
              if (Math.abs(vcx - padObb.cx) > padBoundR + reqDist || Math.abs(vcy - padObb.cy) > padBoundR + reqDist) {
                continue;
              }
              const rad = (-padObb.angleDeg * Math.PI) / 180;
              const c = Math.cos(rad);
              const s = Math.sin(rad);
              const lx = (vcx - padObb.cx) * c - (vcy - padObb.cy) * s;
              const ly = (vcy - padObb.cy) * c + (vcx - padObb.cx) * s;
              if (pointToLocalBoxDistMm(lx, ly, padObb.halfW, padObb.halfH) < reqDist) {
                errors.push(
                  `器件 ${item.part.ref} 挪动后焊盘 ${pin.number} 压在未删除的既有过孔(${viaNet || 'NC'}) 上（请先拆孔或改用 place.rework_region）`,
                );
                break;
              }
            }
          }
        }
      }
    }
  }

  // P0-1: Hard unified editor design-rule floor check (`addTracks`, `addVias`, `modifyVias`)
  const effRules =
    opts.effectiveRules ??
    (scene.editorRules || opts.workspaceDir
      ? resolveEffectiveDesignRules(scene, opts.constraints, opts.workspaceDir)
      : undefined);
  if (effRules?.hasEditorRules && opts.allowRuleUnderEditor !== true) {
    const ruleCheck = checkPatchAgainstDesignRules(patch, effRules, { allowRuleUnderEditor: false });
    if (!ruleCheck.ok) {
      errors.push(...ruleCheck.violations);
    }
  }

  // Validate tracks
  for (let idx = 0; idx < (patch.addTracks ?? []).length; idx++) {
    const tr = patch.addTracks![idx];
    if (!tr || typeof tr.net !== 'string' || !tr.net.trim()) {
      errors.push(`addTracks[${idx}] 缺少有效网络名 net`);
      continue;
    }
    if (!isValidCopperLayer(tr.layer)) {
      errors.push(`addTracks[${idx}] (${tr.net}) 非法铜层 ${tr.layer}`);
    }
    if (!Number.isFinite(tr.widthMm) || tr.widthMm < 0.08 || tr.widthMm > 20) {
      errors.push(`addTracks[${idx}] (${tr.net}) 线宽 ${tr.widthMm} mm 超出合法范围 [0.08, 20]`);
    }
    if (!Array.isArray(tr.pointsMm) || tr.pointsMm.length < 2) {
      errors.push(`addTracks[${idx}] (${tr.net}) 至少需要 2 个路径点`);
      continue;
    }
    for (const pt of tr.pointsMm) {
      if (!Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
        errors.push(`addTracks[${idx}] (${tr.net}) 存在非法坐标点`);
        break;
      }
    }
  }

  // Validate vias (including strict Via-in-Pad ban unless explicitly enabled)
  const validVias = (patch.addVias ?? []).filter(
    (v) =>
      v &&
      typeof v.net === 'string' &&
      v.net.trim() &&
      Number.isFinite(v.xMm) &&
      Number.isFinite(v.yMm) &&
      Number.isFinite(v.holeMm) &&
      Number.isFinite(v.diameterMm),
  );
  const padCheckList: Array<{ ref: string; pin: string; obb: ObbMm }> = [];
  if (validVias.length > 0 && opts.allowViaInPad !== true) {
    for (const part of scene.parts) {
      const moved = movedState.get(part.id);
      const effBounds = moved ? moved.bounds : part.bounds;
      const inBoard =
        effBounds.maxXNm > scene.board.minXNm &&
        effBounds.minXNm < scene.board.maxXNm &&
        effBounds.maxYNm > scene.board.minYNm &&
        effBounds.minYNm < scene.board.maxYNm;
      if (part.addIntoBom === false && (part.pins.length === 0 || !inBoard)) continue;
      for (const pin of part.pins) {
        const obb = moved
          ? transformPartSubObbMm(
              part,
              pin.bounds,
              moved.op.xMm,
              moved.op.yMm,
              moved.op.rotationDeg,
              moved.op.layer,
            )
          : aabbToObbMm({
              minX: pin.bounds.minXNm / 1e6,
              minY: pin.bounds.minYNm / 1e6,
              maxX: pin.bounds.maxXNm / 1e6,
              maxY: pin.bounds.maxYNm / 1e6,
            });
        padCheckList.push({ ref: part.ref, pin: pin.number, obb });
      }
    }
  }
  const pointToObbDistMm = (px: number, py: number, obb: ObbMm): number => {
    const rad = (-obb.angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const dx = px - obb.cx;
    const dy = py - obb.cy;
    const lx = dx * c - dy * s;
    const ly = dx * s + dy * c;
    const ex = Math.max(0, Math.abs(lx) - obb.halfW);
    const ey = Math.max(0, Math.abs(ly) - obb.halfH);
    return Math.hypot(ex, ey);
  };
  for (let idx = 0; idx < (patch.addVias ?? []).length; idx++) {
    const v = patch.addVias![idx];
    if (!v || typeof v.net !== 'string' || !v.net.trim()) {
      errors.push(`addVias[${idx}] 缺少有效网络名 net`);
      continue;
    }
    if (!Number.isFinite(v.xMm) || !Number.isFinite(v.yMm)) {
      errors.push(`addVias[${idx}] (${v.net}) 坐标非有限数`);
      continue;
    }
    if (!Number.isFinite(v.holeMm) || !Number.isFinite(v.diameterMm) || v.holeMm < 0.1 || v.diameterMm <= v.holeMm || v.diameterMm > 4.0) {
      errors.push(`addVias[${idx}] (${v.net}) 孔径/外径规格非法 (${v.holeMm}/${v.diameterMm} mm)`);
      continue;
    }
    if (opts.allowViaInPad !== true && padCheckList.length > 0) {
      const viaClearMm = Math.max(v.holeMm * 0.5, v.diameterMm * 0.5 - 0.02);
      for (const pad of padCheckList) {
        if (pointToObbDistMm(v.xMm, v.yMm, pad.obb) < viaClearMm) {
          errors.push(
            `禁止盘中孔（Via-in-Pad）：addVias[${idx}] (${v.net} @ ${v.xMm.toFixed(2)},${v.yMm.toFixed(2)}) 与器件 ${pad.ref} 焊盘 ${pad.pin} 重叠`,
          );
          break;
        }
      }
    }
  }

  for (let idx = 0; idx < (patch.modifyVias ?? []).length; idx++) {
    const mv = patch.modifyVias![idx];
    if (!mv || typeof mv.id !== 'string' || !mv.id.trim()) {
      errors.push(`modifyVias[${idx}] 缺少有效过孔图元 id`);
      continue;
    }
    if (
      !Number.isFinite(mv.holeMm) ||
      !Number.isFinite(mv.diameterMm) ||
      mv.holeMm < 0.1 ||
      mv.holeMm > 3.0 ||
      mv.diameterMm > 4.0 ||
      mv.diameterMm < mv.holeMm + 0.1 - 1e-6
    ) {
      errors.push(
        `modifyVias[${idx}] (${mv.id}) 过孔内外径非法 (${mv.holeMm}/${mv.diameterMm} mm；须满足 0.10≤内径≤3.00 且 外径≥内径+0.10 mm)`,
      );
    }
  }

  // Validate pours & fills
  for (let idx = 0; idx < (patch.addPours ?? []).length; idx++) {
    const p = patch.addPours![idx];
    if (!p || typeof p !== 'object') {
      errors.push(`addPours[${idx}] 为非法空对象`);
      continue;
    }
    if (typeof p.net !== 'string' || !p.net.trim()) {
      errors.push(`addPours[${idx}] 缺少有效铺铜网络 net`);
    }
    if (!isValidCopperLayer(p.layer)) {
      errors.push(`addPours[${idx}] 非法铜层 ${p.layer}`);
    }
    if (!Array.isArray(p.polygonMm) || p.polygonMm.length < 3) {
      errors.push(`addPours[${idx}] 铺铜多边形至少需要 3 个顶点`);
    } else if (p.polygonMm.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]))) {
      errors.push(`addPours[${idx}] 铺铜多边形包含非法坐标`);
    }
  }
  for (let idx = 0; idx < (patch.addFills ?? []).length; idx++) {
    const f = patch.addFills![idx];
    if (!f || typeof f !== 'object') {
      errors.push(`addFills[${idx}] 为非法空对象`);
      continue;
    }
    if (!isValidCopperLayer(f.layer)) {
      errors.push(`addFills[${idx}] 非法铜层 ${f.layer}`);
    }
    if (!Array.isArray(f.polygonMm) || f.polygonMm.length < 3) {
      errors.push(`addFills[${idx}] 静态填充区域至少需要 3 个顶点`);
    } else if (f.polygonMm.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]))) {
      errors.push(`addFills[${idx}] 静态填充多边形包含非法坐标`);
    }
  }

  const VALID_REGION_RULE_TYPES = new Set<number>([2, 5, 6, 7, 8, 9]);
  for (let idx = 0; idx < (patch.addRegions ?? []).length; idx++) {
    const r = patch.addRegions![idx];
    if (!r || typeof r !== 'object') {
      errors.push(`addRegions[${idx}] 为非法空对象`);
      continue;
    }
    if (!isValidCopperLayer(r.layer) && r.layer !== 12) {
      errors.push(`addRegions[${idx}] 非法禁止/约束区域层 ${r.layer}（仅允许铜层或 12=MULTI）`);
    }
    if (!Array.isArray(r.polygonMm) || r.polygonMm.length < 3) {
      errors.push(`addRegions[${idx}] 区域多边形至少需要 3 个顶点`);
    } else if (r.polygonMm.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]))) {
      errors.push(`addRegions[${idx}] 区域多边形包含非法坐标`);
    }
    if (r.ruleTypes !== undefined) {
      if (!Array.isArray(r.ruleTypes) || r.ruleTypes.length === 0 || r.ruleTypes.some((rt) => !VALID_REGION_RULE_TYPES.has(rt))) {
        errors.push(`addRegions[${idx}] ruleTypes 非法（仅允许 [2,5,6,7,8,9] 子集）`);
      }
    }
  }

  // Validate designator moves: hard-reject moving designator of any locked part!
  const VALID_SILK_LAYERS = new Set<number>([3, 4, 9, 10, 13]);
  const VALID_DESIGNATOR_LAYERS = new Set<number>([3, 4, 9, 10]);
  const VALID_SILK_OBJECT_LAYERS = new Set<number>([3, 4, 13]);
  const silkById = new Map<string, Scene['silk'][number]>();
  for (const s of scene.silk ?? []) {
    if (s.id) silkById.set(s.id, s);
  }

  for (const dm of patch.moveDesignators ?? []) {
    if (!dm || typeof dm !== 'object' || typeof dm.ref !== 'string' || !dm.ref.trim() || !Number.isFinite(dm.xMm) || !Number.isFinite(dm.yMm)) {
      errors.push(`moveDesignators 参数非法：${dm?.ref ?? '?'}`);
      continue;
    }
    if (dm.rotationDeg !== undefined && !Number.isFinite(dm.rotationDeg)) {
      errors.push(`moveDesignators 旋转角非法：${dm.ref}`);
      continue;
    }
    if (dm.layer !== undefined && !VALID_DESIGNATOR_LAYERS.has(dm.layer)) {
      errors.push(`moveDesignators 非法目标层 (${dm.layer})：${dm.ref}，仅允许丝印/装配层 [3,4,9,10]`);
      continue;
    }
    if (dm.fontSizeMm !== undefined && (!Number.isFinite(dm.fontSizeMm) || dm.fontSizeMm < 0.4 || dm.fontSizeMm > 25)) {
      errors.push(`moveDesignators 字号越界 (${dm.fontSizeMm}mm)：${dm.ref}`);
      continue;
    }
    if (dm.lineWidthMm !== undefined && (!Number.isFinite(dm.lineWidthMm) || dm.lineWidthMm < 0.1 || dm.lineWidthMm > 5)) {
      errors.push(`moveDesignators 笔画线宽越界 (${dm.lineWidthMm}mm)：${dm.ref}`);
      continue;
    }
    if (dm.alignMode !== undefined && (!Number.isInteger(dm.alignMode) || dm.alignMode < 1 || dm.alignMode > 9)) {
      errors.push(`moveDesignators 对齐模式非法 (${dm.alignMode})：${dm.ref}`);
      continue;
    }
    const key = normalizeRefKey(dm.ref);
    const part = partByRef.get(key);
    if (part && (part.fixed || lockedSet.has(key))) {
      errors.push(`硬安全阀拦截：禁止移动已锁定器件 ${part.ref} 的位号丝印`);
    } else if (!part) {
      warnings.push(`moveDesignators 目标位号 ${dm.ref} 未在当前快照器件表中找到`);
    }
  }

  // Validate free silkscreen texts (add/modify/delete)
  for (let idx = 0; idx < (patch.addSilkTexts ?? []).length; idx++) {
    const t = patch.addSilkTexts![idx];
    if (!t || typeof t !== 'object') {
      errors.push(`addSilkTexts[${idx}] 为非法空对象`);
      continue;
    }
    if (!VALID_SILK_LAYERS.has(t.layer)) {
      errors.push(`addSilkTexts[${idx}] 非法丝印层 ${t.layer}（仅允许 3/4/9/10/13）`);
    }
    if (!Number.isFinite(t.xMm) || !Number.isFinite(t.yMm)) {
      errors.push(`addSilkTexts[${idx}] 坐标非有限数`);
    }
    if (typeof t.text !== 'string' || !t.text.trim()) {
      errors.push(`addSilkTexts[${idx}] 文本内容不能为空`);
    }
    if (t.fontSizeMm !== undefined && (!Number.isFinite(t.fontSizeMm) || t.fontSizeMm < 0.4 || t.fontSizeMm > 50)) {
      errors.push(`addSilkTexts[${idx}] 字号越界 (${t.fontSizeMm}mm)`);
    } else if (t.fontSizeMm !== undefined && t.fontSizeMm < 0.8) {
      warnings.push(`addSilkTexts[${idx}] "${t.text}" 字高 ${t.fontSizeMm.toFixed(2)}mm 小于嘉立创推荐最小值 0.80mm`);
    }
    if (t.lineWidthMm !== undefined && (!Number.isFinite(t.lineWidthMm) || t.lineWidthMm < 0.1 || t.lineWidthMm > 10)) {
      errors.push(`addSilkTexts[${idx}] 线宽越界 (${t.lineWidthMm}mm)`);
    } else if (t.lineWidthMm !== undefined && t.lineWidthMm < 0.15) {
      warnings.push(`addSilkTexts[${idx}] "${t.text}" 线宽 ${t.lineWidthMm.toFixed(2)}mm 小于嘉立创推荐最小值 0.15mm`);
    }
    if (t.rotationDeg !== undefined && !Number.isFinite(t.rotationDeg)) {
      errors.push(`addSilkTexts[${idx}] 旋转角非有限数`);
    }
    if (t.alignMode !== undefined && (!Number.isInteger(t.alignMode) || t.alignMode < 1 || t.alignMode > 9)) {
      errors.push(`addSilkTexts[${idx}] alignMode 非法 (${t.alignMode})`);
    }
  }

  for (let idx = 0; idx < (patch.modifySilkTexts ?? []).length; idx++) {
    const m = patch.modifySilkTexts![idx];
    if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !m.id.trim()) {
      errors.push(`modifySilkTexts[${idx}] 缺少有效图元 id`);
      continue;
    }
    if (m.layer !== undefined && !VALID_SILK_LAYERS.has(m.layer)) {
      errors.push(`modifySilkTexts[${idx}] 非法丝印层 ${m.layer}`);
    }
    if (m.xMm !== undefined && !Number.isFinite(m.xMm)) errors.push(`modifySilkTexts[${idx}] xMm 非法`);
    if (m.yMm !== undefined && !Number.isFinite(m.yMm)) errors.push(`modifySilkTexts[${idx}] yMm 非法`);
    if (m.fontSizeMm !== undefined && (!Number.isFinite(m.fontSizeMm) || m.fontSizeMm < 0.4 || m.fontSizeMm > 50)) {
      errors.push(`modifySilkTexts[${idx}] 字号越界 (${m.fontSizeMm}mm)`);
    }
    if (m.lineWidthMm !== undefined && (!Number.isFinite(m.lineWidthMm) || m.lineWidthMm < 0.1 || m.lineWidthMm > 10)) {
      errors.push(`modifySilkTexts[${idx}] 线宽越界 (${m.lineWidthMm}mm)`);
    }
    const existing = silkById.get(m.id);
    if (existing?.locked) {
      errors.push(`硬安全阀拦截：禁止修改已锁定丝印文本 ${m.id}`);
    }
  }

  for (const id of [
    ...(patch.deleteSilkTextIds ?? []),
    ...(patch.deleteSilkPolylineIds ?? []),
    ...(patch.deleteSilkFillIds ?? []),
    ...(patch.deleteSilkObjectIds ?? []),
  ]) {
    if (typeof id !== 'string' || !id.trim()) {
      errors.push('丝印删除列表包含空图元 ID');
      continue;
    }
    const existing = silkById.get(id);
    if (existing?.locked) {
      errors.push(`硬安全阀拦截：禁止删除已锁定丝印图元 ${id}`);
    }
  }

  // Validate silkscreen vector polylines
  for (let idx = 0; idx < (patch.addSilkPolylines ?? []).length; idx++) {
    const pl = patch.addSilkPolylines![idx];
    if (!pl || typeof pl !== 'object') {
      errors.push(`addSilkPolylines[${idx}] 为非法空对象`);
      continue;
    }
    if (!VALID_SILK_LAYERS.has(pl.layer)) {
      errors.push(`addSilkPolylines[${idx}] 非法丝印层 ${pl.layer}（仅允许 3/4/9/10/13）`);
    }
    if (!Array.isArray(pl.pointsMm) || pl.pointsMm.length < 2) {
      errors.push(`addSilkPolylines[${idx}] 至少需要 2 个顶点`);
    } else if (pl.pointsMm.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]))) {
      errors.push(`addSilkPolylines[${idx}] 包含非法坐标`);
    }
    if (pl.lineWidthMm !== undefined && (!Number.isFinite(pl.lineWidthMm) || pl.lineWidthMm < 0.1 || pl.lineWidthMm > 10)) {
      errors.push(`addSilkPolylines[${idx}] 线宽越界 (${pl.lineWidthMm}mm)`);
    }
  }

  // Validate silkscreen vector solid fills
  for (let idx = 0; idx < (patch.addSilkFills ?? []).length; idx++) {
    const sf = patch.addSilkFills![idx];
    if (!sf || typeof sf !== 'object') {
      errors.push(`addSilkFills[${idx}] 为非法空对象`);
      continue;
    }
    if (!VALID_SILK_LAYERS.has(sf.layer)) {
      errors.push(`addSilkFills[${idx}] 非法丝印层 ${sf.layer}（仅允许 3/4/9/10/13）`);
    }
    if (!Array.isArray(sf.polygonsMm) || sf.polygonsMm.length === 0) {
      errors.push(`addSilkFills[${idx}] 至少需要 1 个闭合多边形环`);
    } else {
      for (const ring of sf.polygonsMm) {
        if (
          !Array.isArray(ring) ||
          ring.length < 3 ||
          ring.some((pt) => !Array.isArray(pt) || pt.length !== 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1]))
        ) {
          errors.push(`addSilkFills[${idx}] 包含非法多边形环（需至少 3 个有限坐标点）`);
          break;
        }
      }
    }
  }

  // Validate silkscreen embedded image objects (e.g. color silkscreen PNG)
  for (let idx = 0; idx < (patch.addSilkObjects ?? []).length; idx++) {
    const obj = patch.addSilkObjects![idx];
    if (!obj || typeof obj !== 'object') {
      errors.push(`addSilkObjects[${idx}] 为非法空对象`);
      continue;
    }
    if (!VALID_SILK_OBJECT_LAYERS.has(obj.layer)) {
      errors.push(`addSilkObjects[${idx}] 非法图层 ${obj.layer}（仅允许 3/4/13）`);
    }
    if (
      !Number.isFinite(obj.topLeftXMm) ||
      !Number.isFinite(obj.topLeftYMm) ||
      !Number.isFinite(obj.widthMm) ||
      !Number.isFinite(obj.heightMm) ||
      obj.widthMm <= 0 ||
      obj.heightMm <= 0
    ) {
      errors.push(`addSilkObjects[${idx}] 坐标或尺寸非法`);
    }
    if (typeof obj.dataUri !== 'string' || !/^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(obj.dataUri)) {
      errors.push(`addSilkObjects[${idx}] dataUri 必须为合法 data:image/*;base64,... 字符串`);
    }
  }

  return {
    ok: errors.length === 0,
    errors: errors.slice(0, 40),
    warnings,
    summary,
    inversePatch: {
      label: `undo:${patch.label ?? 'patch'}`,
      source: 'undo',
      ...(inverseMoves.length ? { moveParts: inverseMoves } : {}),
      ...(patch.rebuildCopper || (patch.addPours?.length ?? 0) > 0 ? { rebuildCopper: true } : {}),
    },
    transformedBoundsByRef,
  };
}

/**
 * Convert mm coordinate to EasyEDA Pro native mil (exact rounding to 0.001 mil).
 */
export function mmToEasyEdaMil(mm: number): number {
  return Math.round(((mm * 1e6) / NM) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Lightweight Problem-Fingerprint 3-Strike Circuit Breaker (replaces heavy G5)
// ---------------------------------------------------------------------------

export interface CircuitBreakerEntry {
  fingerprint: string;
  category: string;
  attempts: number;
  stagnantStrikes: number;
  bestMetric: number;
  lastMetric: number;
  maxStrikes: number;
  tripped: boolean;
  lastSummary?: string;
  updatedAt: number;
}

export function computeProblemFingerprint(input: {
  stage: string;
  category: string;
  refs?: readonly string[];
  nets?: readonly string[];
}): string {
  const normRefs = [...new Set((input.refs ?? []).map(normalizeRefKey).filter(Boolean))].sort();
  const normNets = [...new Set((input.nets ?? []).map((n) => String(n ?? '').trim().toUpperCase()).filter(Boolean))].sort();
  const payload = JSON.stringify({
    s: input.stage.trim().toLowerCase(),
    c: input.category.trim().toLowerCase(),
    r: normRefs,
    n: normNets,
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Tracks consecutive non-improving fix attempts per `(workspace, problemFingerprint)`.
 * Default limit: 3 stagnant strikes -> trips and signals the agent to stop looping and ask the user.
 */
export class ProblemCircuitBreaker {
  private readonly entries = new Map<string, CircuitBreakerEntry>();

  recordAttempt(args: {
    workspaceKey: string;
    stage: string;
    category: string;
    refs?: readonly string[];
    nets?: readonly string[];
    /** Lower is better (e.g. DRC error count, collision count, unrouted count). */
    metric: number;
    summary?: string;
    maxStrikes?: number;
  }): CircuitBreakerEntry {
    const fingerprint = computeProblemFingerprint(args);
    const key = `${args.workspaceKey}::${fingerprint}`;
    const maxStrikes = Math.max(1, args.maxStrikes ?? 3);
    const prev = this.entries.get(key);
    const metric = Number.isFinite(args.metric) ? args.metric : Number.MAX_SAFE_INTEGER;

    if (!prev) {
      const next: CircuitBreakerEntry = {
        fingerprint,
        category: args.category,
        attempts: 1,
        stagnantStrikes: metric <= 0 ? 0 : 1,
        bestMetric: metric,
        lastMetric: metric,
        maxStrikes,
        tripped: false,
        lastSummary: args.summary,
        updatedAt: Date.now(),
      };
      this.entries.set(key, next);
      return next;
    }

    const improved = metric < prev.bestMetric;
    const bestMetric = improved ? metric : prev.bestMetric;
    const stagnantStrikes = metric <= 0 ? 0 : improved ? 0 : prev.stagnantStrikes + 1;
    const tripped = stagnantStrikes >= maxStrikes;
    const next: CircuitBreakerEntry = {
      ...prev,
      attempts: prev.attempts + 1,
      stagnantStrikes,
      bestMetric,
      lastMetric: metric,
      maxStrikes,
      tripped,
      lastSummary: args.summary ?? prev.lastSummary,
      updatedAt: Date.now(),
    };
    this.entries.set(key, next);
    return next;
  }

  getStatus(workspaceKey: string): CircuitBreakerEntry[] {
    const prefix = `${workspaceKey}::`;
    const out: CircuitBreakerEntry[] = [];
    for (const [k, v] of this.entries) {
      if (k.startsWith(prefix)) out.push(v);
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  reset(workspaceKey: string, fingerprint?: string): void {
    if (fingerprint) {
      this.entries.delete(`${workspaceKey}::${fingerprint}`);
      return;
    }
    const prefix = `${workspaceKey}::`;
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.entries.delete(k);
    }
  }
}
