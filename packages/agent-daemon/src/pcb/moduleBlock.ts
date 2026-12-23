/**
 * Non-Rectangular `ModuleBlock` Data Contract & Exact Compound Geometry Kernel.
 *
 * Architectural invariant:
 * Macro packing NEVER uses a block's outer AABB for collision avoidance.
 * Every `ModuleBlockVariant` carries exact per-component/corridor `collisionRects[]`
 * so L-shaped, T-shaped, U-shaped, stepped, and hollow-ring blocks interlock like
 * Tetris pieces and wrap cleanly around mounting holes and irregular board cutouts.
 */
import { boxInsideBoardPolygonNm, convexPolyInsideBoardPolygonNm } from './boardGeometry.js';
import type { BoundsNm } from './padBounds.js';
import {
  aabbToObbMm,
  computeMovedPartBoundsNm,
  computeObbPairCollisionMtvMm,
  isNonCardinalAngleDeg,
  normalizeAngleDeg,
  normalizeRefKey,
  obbAabbMm,
  obbCornersNm,
  pointInObbMm,
  type ObbMm,
  type PcbPatch,
} from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { EDGE, type Body, type Scene } from './scene.js';

export type CardinalSide = 'N' | 'S' | 'E' | 'W';
export type BlockRotationDeg = 0 | 90 | 180 | 270;

export interface BlockRectMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  /** Exact Oriented Bounding Box for arbitrary-angle rotated components (e.g. radial LEDs at 36°/72°). */
  obb?: ObbMm;
  ref?: string;
  /** 1 = Top, 2 = Bottom, 3 = Both/Through-hole. */
  layer?: number;
  kind?: 'part' | 'corridor';
}

export interface BlockAabbMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface BlockPortSpec {
  net: string;
  side: CardinalSide;
  localXMm: number;
  localYMm: number;
  signalClass?: string;
  priority?: 'critical' | 'high' | 'normal' | 'low';
  pins?: string[];
}

export interface BlockPartRel {
  ref: string;
  id?: string;
  /** Component insertion point relative to block local origin (0, 0). */
  xMm: number;
  yMm: number;
  rotationDeg: number;
  layer: 1 | 2;
  /** Tight placement bounds in local block coordinates (mm). */
  localBoundsMm: { minX: number; minY: number; maxX: number; maxY: number };
  /** Exact rotated OBB in local block coordinates when component is placed at a non-cardinal angle. */
  localObbMm?: ObbMm;
}

export interface BlockLocalTrack {
  net: string;
  layer: number;
  widthMm: number;
  pointsMm: Array<[number, number]>;
}

export interface BlockLocalVia {
  net: string;
  xMm: number;
  yMm: number;
  holeMm: number;
  diameterMm: number;
}

export interface BlockJudgeAlert {
  code: string;
  ref: string;
  severity: 'error' | 'warn';
  message: string;
  suggestedAction?: string;
}

export interface BlockPreviewRouteTrack {
  net: string;
  layer: number;
  widthMm: number;
  aMm: [number, number];
  bMm: [number, number];
}

export interface BlockPreviewRouteVia {
  net: string;
  xMm: number;
  yMm: number;
  holeMm: number;
  diameterMm: number;
}

export interface BlockPreviewRoute {
  engine: 'rust-3d';
  routedConns: number;
  totalConns: number;
  viaCount: number;
  totalWirelengthMm: number;
  durationMs: number;
  /** Actual resolved copper width (mm) used per routed net. */
  netWidthsMm: Record<string, number>;
  tracks: BlockPreviewRouteTrack[];
  vias: BlockPreviewRouteVia[];
  unresolved: Array<{ net: string; reason: string }>;
}

export interface ModuleBlockVariant {
  variantId: string;
  label: string;
  /** Exact compound silhouette — every Macro collision check runs piecewise on these rects! */
  collisionRects: BlockRectMm[];
  /** Outer bounding box used ONLY for O(1) broad-phase skip & display framing. */
  aabb: BlockAabbMm;
  /** Sum of non-overlapping real component areas (mm²). */
  realAreaMm2: number;
  /** `realAreaMm2 / aabbAreaMm2` (e.g. ~0.45-0.65 for L/T/ring blocks). */
  fillRatio: number;
  /** External interface ports located on the real concave/convex boundary. */
  ports: BlockPortSpec[];
  partsRel: BlockPartRel[];
  localTracks?: BlockLocalTrack[];
  localVias?: BlockLocalVia[];
  /** Millisecond Rust ROUTE3D sandbox preview routing (real pad bounds + NPTH holes + per-net copper widths). */
  previewRoute?: BlockPreviewRoute;
  intraBlockCollisions: number;
  judgeScore?: number;
  judgeAlertCount?: number;
  judgeSummary?: string;
  judgeAlerts?: BlockJudgeAlert[];
}

export interface ModuleBlock {
  blockId: string;
  title?: string;
  strategy: string;
  refs: string[];
  anchorRef?: string;
  edgePreference?: CardinalSide | null;
  /** Hard-pinned world pose (zero drift during Macro packing, e.g. mechanical connectors). */
  pinnedWorldPosMm?: {
    xMm: number;
    yMm: number;
    rotationDeg?: BlockRotationDeg;
  } | null;
  domain?: 'analog' | 'digital' | 'power' | 'rf' | 'io' | 'neutral';
  heatWeight?: number;
  activeVariantId: string;
  variants: ModuleBlockVariant[];
  /** Transparent status of Micro neural synthesis when `block.ic_star_micro` ran. */
  microStatus?: 'neural_winner' | 'fallback_compact' | 'not_applicable';
  microFallbackReason?: string;
  createdAt: string;
}

export interface PlacedModuleBlock {
  blockId: string;
  variantId: string;
  strategy: string;
  originXMm: number;
  originYMm: number;
  rotationDeg: BlockRotationDeg;
  pinned: boolean;
  edgePreference: CardinalSide | null;
  collisionRects: BlockRectMm[];
  aabb: BlockAabbMm;
  realAreaMm2: number;
  fillRatio: number;
  ports: Array<BlockPortSpec & { worldXMm: number; worldYMm: number }>;
  partsWorld: Array<{
    ref: string;
    id?: string;
    xMm: number;
    yMm: number;
    rotationDeg: number;
    layer: 1 | 2;
  }>;
  localTracksWorld: BlockLocalTrack[];
  localViasWorld: BlockLocalVia[];
}

const r4 = (n: number) => Math.round(n * 10000) / 10000;

export function rotatePointCcwMm(
  x: number,
  y: number,
  rotDeg: BlockRotationDeg,
): [number, number] {
  switch (rotDeg) {
    case 90:
      return [r4(-y), r4(x)];
    case 180:
      return [r4(-x), r4(-y)];
    case 270:
      return [r4(y), r4(-x)];
    default:
      return [r4(x), r4(y)];
  }
}

export function rotateSideCcw(side: CardinalSide, rotDeg: BlockRotationDeg): CardinalSide {
  const ring: CardinalSide[] = ['E', 'N', 'W', 'S'];
  const idx = ring.indexOf(side);
  const steps = (rotDeg / 90) % 4;
  return ring[(idx + steps) % 4];
}

export function rotateRectCcwMm(rect: BlockRectMm, rotDeg: BlockRotationDeg): BlockRectMm {
  if (rect.obb) {
    const [rcx, rcy] = rotatePointCcwMm(rect.obb.cx, rect.obb.cy, rotDeg);
    const nextAngle = normalizeAngleDeg(rect.obb.angleDeg + rotDeg);
    const nextObb: ObbMm = {
      cx: rcx,
      cy: rcy,
      halfW: rect.obb.halfW,
      halfH: rect.obb.halfH,
      angleDeg: nextAngle,
    };
    const ab = obbAabbMm(nextObb);
    return {
      minX: r4(ab.minX),
      minY: r4(ab.minY),
      maxX: r4(ab.maxX),
      maxY: r4(ab.maxY),
      obb: nextObb,
      ...(rect.ref ? { ref: rect.ref } : {}),
      ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
      ...(rect.kind ? { kind: rect.kind } : {}),
    };
  }
  const [x1, y1] = rotatePointCcwMm(rect.minX, rect.minY, rotDeg);
  const [x2, y2] = rotatePointCcwMm(rect.maxX, rect.maxY, rotDeg);
  return {
    minX: Math.min(x1, x2),
    minY: Math.min(y1, y2),
    maxX: Math.max(x1, x2),
    maxY: Math.max(y1, y2),
    ...(rect.ref ? { ref: rect.ref } : {}),
    ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
    ...(rect.kind ? { kind: rect.kind } : {}),
  };
}

export function translateRectMm(rect: BlockRectMm, dx: number, dy: number): BlockRectMm {
  return {
    minX: r4(rect.minX + dx),
    minY: r4(rect.minY + dy),
    maxX: r4(rect.maxX + dx),
    maxY: r4(rect.maxY + dy),
    ...(rect.obb
      ? {
          obb: {
            ...rect.obb,
            cx: r4(rect.obb.cx + dx),
            cy: r4(rect.obb.cy + dy),
          },
        }
      : {}),
    ...(rect.ref ? { ref: rect.ref } : {}),
    ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
    ...(rect.kind ? { kind: rect.kind } : {}),
  };
}

export function computeAabbMm(rects: ReadonlyArray<BlockRectMm>): BlockAabbMm {
  if (rects.length === 0) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const rc of rects) {
    if (rc.minX < minX) minX = rc.minX;
    if (rc.minY < minY) minY = rc.minY;
    if (rc.maxX > maxX) maxX = rc.maxX;
    if (rc.maxY > maxY) maxY = rc.maxY;
  }
  return {
    minX: r4(minX),
    minY: r4(minY),
    maxX: r4(maxX),
    maxY: r4(maxY),
    width: r4(Math.max(0, maxX - minX)),
    height: r4(Math.max(0, maxY - minY)),
  };
}

/**
 * Exact union area of axis-aligned rectangles via vertical sweep-line (exact for overlapping rects).
 */
export function computeRectsUnionAreaMm2(rects: ReadonlyArray<BlockRectMm>): number {
  if (rects.length === 0) return 0;
  const cardinalRects = rects.filter((rc) => !rc.obb);
  const tiltedRects = rects.filter((rc) => Boolean(rc.obb));
  let area = 0;
  if (cardinalRects.length > 0) {
    const xs = [...new Set(cardinalRects.flatMap((rc) => [rc.minX, rc.maxX]))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < xs.length; i++) {
      const x0 = xs[i];
      const x1 = xs[i + 1];
      const dx = x1 - x0;
      if (dx <= 1e-6) continue;
      const yIntervals: Array<[number, number]> = [];
      for (const rc of cardinalRects) {
        if (rc.minX <= x0 + 1e-7 && rc.maxX >= x1 - 1e-7 && rc.maxY > rc.minY) {
          yIntervals.push([rc.minY, rc.maxY]);
        }
      }
      if (yIntervals.length === 0) continue;
      yIntervals.sort((a, b) => a[0] - b[0]);
      let curStart = yIntervals[0][0];
      let curEnd = yIntervals[0][1];
      let coveredY = 0;
      for (let j = 1; j < yIntervals.length; j++) {
        const [s, e] = yIntervals[j];
        if (s <= curEnd) {
          if (e > curEnd) curEnd = e;
        } else {
          coveredY += curEnd - curStart;
          curStart = s;
          curEnd = e;
        }
      }
      coveredY += curEnd - curStart;
      area += dx * coveredY;
    }
  }
  for (const rc of tiltedRects) {
    area += 4 * rc.obb!.halfW * rc.obb!.halfH;
  }
  return r4(area);
}

/**
 * Rigid-body transform of a `ModuleBlockVariant` by `(originXMm, originYMm, rotDeg)`.
 * Transforms every sub-rect, port, component pose, and optional internal track/via identically.
 */
export function transformBlockVariant(
  block: ModuleBlock,
  variant: ModuleBlockVariant,
  originXMm: number,
  originYMm: number,
  rotationDeg: BlockRotationDeg,
): PlacedModuleBlock {
  const collisionRects = variant.collisionRects.map((rc) =>
    translateRectMm(rotateRectCcwMm(rc, rotationDeg), originXMm, originYMm),
  );
  const aabb = computeAabbMm(collisionRects);
  const ports = variant.ports.map((pt) => {
    const [rx, ry] = rotatePointCcwMm(pt.localXMm, pt.localYMm, rotationDeg);
    return {
      ...pt,
      side: rotateSideCcw(pt.side, rotationDeg),
      worldXMm: r4(originXMm + rx),
      worldYMm: r4(originYMm + ry),
    };
  });
  const partsWorld = variant.partsRel.map((p) => {
    const [rx, ry] = rotatePointCcwMm(p.xMm, p.yMm, rotationDeg);
    return {
      ref: p.ref,
      ...(p.id ? { id: p.id } : {}),
      xMm: r4(originXMm + rx),
      yMm: r4(originYMm + ry),
      rotationDeg: normalizeAngleDeg(p.rotationDeg + rotationDeg),
      layer: p.layer,
    };
  });
  const localTracksWorld: BlockLocalTrack[] = (variant.localTracks ?? []).map((tr) => ({
    ...tr,
    pointsMm: tr.pointsMm.map(([px, py]) => {
      const [rx, ry] = rotatePointCcwMm(px, py, rotationDeg);
      return [r4(originXMm + rx), r4(originYMm + ry)] as [number, number];
    }),
  }));
  const localViasWorld: BlockLocalVia[] = (variant.localVias ?? []).map((v) => {
    const [rx, ry] = rotatePointCcwMm(v.xMm, v.yMm, rotationDeg);
    return {
      ...v,
      xMm: r4(originXMm + rx),
      yMm: r4(originYMm + ry),
    };
  });

  return {
    blockId: block.blockId,
    variantId: variant.variantId,
    strategy: block.strategy,
    originXMm: r4(originXMm),
    originYMm: r4(originYMm),
    rotationDeg,
    pinned: Boolean(block.pinnedWorldPosMm),
    edgePreference: block.edgePreference ?? null,
    collisionRects,
    aabb,
    realAreaMm2: variant.realAreaMm2,
    fillRatio: variant.fillRatio,
    ports,
    partsWorld,
    localTracksWorld,
    localViasWorld,
  };
}

export interface NonRectOverlapResult {
  colliding: boolean;
  collidingPairs: number;
  overlapAreaMm2: number;
  /** Minimum translation vector to push block A away from block B. */
  mtvXMm: number;
  mtvYMm: number;
}

/**
 * Exact non-rectangular compound collision & rigid-body Minimum Translation Vector (MTV).
 * - O(1) AABB broad-phase skip when blocks are cleanly separated.
 * - Piecewise sub-rect narrow-phase so L/T/U/ring blocks interlock cleanly in empty concavities!
 */
export function computeNonRectPairOverlapMtv(
  rectsA: ReadonlyArray<BlockRectMm>,
  aabbA: BlockAabbMm,
  rectsB: ReadonlyArray<BlockRectMm>,
  aabbB: BlockAabbMm,
  gapMm: number,
  opts: { layerAware?: boolean } = {},
): NonRectOverlapResult {
  // Broad-phase AABB skip (only skips when guaranteed disjoint!)
  if (
    aabbA.maxX + gapMm <= aabbB.minX + 1e-6 ||
    aabbB.maxX + gapMm <= aabbA.minX + 1e-6 ||
    aabbA.maxY + gapMm <= aabbB.minY + 1e-6 ||
    aabbB.maxY + gapMm <= aabbA.minY + 1e-6
  ) {
    return { colliding: false, collidingPairs: 0, overlapAreaMm2: 0, mtvXMm: 0, mtvYMm: 0 };
  }

  let collidingPairs = 0;
  let overlapAreaMm2 = 0;
  let bestPushX = 0;
  let bestPushY = 0;
  let maxPenetration = 0;
  let sumX = 0;
  let sumY = 0;
  let sumAbsX = 0;
  let sumAbsY = 0;
  let bestAltX = 0;
  let bestAltY = 0;
  let bestAltPen = 0;

  const layerAware = opts.layerAware === true;

  for (const ra of rectsA) {
    for (const rb of rectsB) {
      if (layerAware) {
        const la = ra.layer ?? 3;
        const lb = rb.layer ?? 3;
        if (la !== 3 && lb !== 3 && la !== lb) continue;
      }
      // Exact 4-direction AABB broad-phase pre-check
      const pushRight = rb.maxX + gapMm - ra.minX;
      const pushLeft = ra.maxX + gapMm - rb.minX;
      const pushUp = rb.maxY + gapMm - ra.minY;
      const pushDown = ra.maxY + gapMm - rb.minY;
      if (pushRight <= 1e-6 || pushLeft <= 1e-6 || pushUp <= 1e-6 || pushDown <= 1e-6) continue;

      let px = 0;
      let py = 0;
      let pen = 0;

      if (ra.obb || rb.obb) {
        // Exact 2D SAT + Euclidean OBB narrow-phase (zero AABB corner inflation for tilted parts!)
        const obbA = ra.obb ?? aabbToObbMm(ra);
        const obbB = rb.obb ?? aabbToObbMm(rb);
        const ov = computeObbPairCollisionMtvMm(obbA, obbB, gapMm);
        if (!ov.colliding) continue;
        collidingPairs++;
        overlapAreaMm2 += ov.approxOverlapAreaMm2;
        px = ov.mtvXMm;
        py = ov.mtvYMm;
        pen = Math.hypot(px, py);
      } else {
        collidingPairs++;
        const ovW = Math.min(ra.maxX, rb.maxX) - Math.max(ra.minX, rb.minX) + gapMm;
        const ovH = Math.min(ra.maxY, rb.maxY) - Math.max(ra.minY, rb.minY) + gapMm;
        overlapAreaMm2 += Math.max(0, ovW) * Math.max(0, ovH);

        const minXPush = pushRight <= pushLeft ? pushRight : -pushLeft;
        const minYPush = pushUp <= pushDown ? pushUp : -pushDown;
        const absX = Math.abs(minXPush);
        const absY = Math.abs(minYPush);

        if (absX <= absY) {
          px = minXPush;
          pen = absX;
          if (absY > bestAltPen) {
            bestAltPen = absY;
            bestAltY = minYPush;
          }
        } else {
          py = minYPush;
          pen = absY;
          if (absX > bestAltPen) {
            bestAltPen = absX;
            bestAltX = minXPush;
          }
        }
      }
      sumX += px;
      sumY += py;
      sumAbsX += Math.abs(px);
      sumAbsY += Math.abs(py);
      if (pen > maxPenetration) {
        maxPenetration = pen;
        bestPushX = px;
        bestPushY = py;
      }
    }
  }

  if (collidingPairs === 0) {
    return { colliding: false, collidingPairs: 0, overlapAreaMm2: 0, mtvXMm: 0, mtvYMm: 0 };
  }

  // Handle opposing multi-rect cancellation (e.g. trapped between both arms of a U-shape or hollow ring)
  let mtvXMm = Math.abs(sumX) > 1e-6 ? (Math.abs(bestPushX) >= Math.abs(sumX / collidingPairs) ? bestPushX : sumX / collidingPairs) : bestPushX;
  let mtvYMm = Math.abs(sumY) > 1e-6 ? (Math.abs(bestPushY) >= Math.abs(sumY / collidingPairs) ? bestPushY : sumY / collidingPairs) : bestPushY;
  if (sumAbsX > 1e-5 && Math.abs(sumX) < 0.25 * sumAbsX && Math.abs(bestAltY) > 1e-5) {
    mtvXMm = 0;
    mtvYMm = bestAltY;
  } else if (sumAbsY > 1e-5 && Math.abs(sumY) < 0.25 * sumAbsY && Math.abs(bestAltX) > 1e-5) {
    mtvYMm = 0;
    mtvXMm = bestAltX;
  }

  return {
    colliding: true,
    collidingPairs,
    overlapAreaMm2: r4(overlapAreaMm2),
    mtvXMm: r4(mtvXMm),
    mtvYMm: r4(mtvYMm),
  };
}

/**
 * Exact non-rectangular board containment: checks EVERY individual `collisionRect`
 * against the outer board polygon and inner cutouts/holes!
 * An L-shaped or hollow-ring block passes even if its AABB overlaps a mounting hole or board notch.
 */
export function checkNonRectInsideBoard(
  rects: ReadonlyArray<BlockRectMm>,
  boardBoundsNm: BoundsNm,
  boardPolygonNm?: ReadonlyArray<PointNm>,
  boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>,
  edgeClearanceMm = EDGE / 1e6,
): { inside: boolean; violatingRectCount: number; clampDxMm: number; clampDyMm: number } {
  const edgeNm = Math.round(edgeClearanceMm * 1e6);
  const minXMm = (boardBoundsNm.minXNm + edgeNm) / 1e6;
  const minYMm = (boardBoundsNm.minYNm + edgeNm) / 1e6;
  const maxXMm = (boardBoundsNm.maxXNm - edgeNm) / 1e6;
  const maxYMm = (boardBoundsNm.maxYNm - edgeNm) / 1e6;

  const hasPoly = Boolean(boardPolygonNm && boardPolygonNm.length >= 3);
  const holes = boardHolesNm ?? [];

  let violatingRectCount = 0;
  let clampPosX = 0;
  let clampNegX = 0;
  let clampPosY = 0;
  let clampNegY = 0;

  for (const rc of rects) {
    let ok = rc.minX >= minXMm - 1e-5 && rc.maxX <= maxXMm + 1e-5 && rc.minY >= minYMm - 1e-5 && rc.maxY <= maxYMm + 1e-5;
    if (rc.minX < minXMm) clampPosX = Math.max(clampPosX, minXMm - rc.minX);
    if (rc.maxX > maxXMm) clampNegX = Math.min(clampNegX, maxXMm - rc.maxX);
    if (rc.minY < minYMm) clampPosY = Math.max(clampPosY, minYMm - rc.minY);
    if (rc.maxY > maxYMm) clampNegY = Math.min(clampNegY, maxYMm - rc.maxY);

    if (ok && hasPoly) {
      if (rc.obb) {
        ok = convexPolyInsideBoardPolygonNm(obbCornersNm(rc.obb, edgeNm), boardPolygonNm!, holes);
      } else {
        const bNm: BoundsNm = {
          minXNm: Math.round(rc.minX * 1e6),
          minYNm: Math.round(rc.minY * 1e6),
          maxXNm: Math.round(rc.maxX * 1e6),
          maxYNm: Math.round(rc.maxY * 1e6),
        };
        ok = boxInsideBoardPolygonNm(bNm, boardPolygonNm!, holes, edgeNm);
      }
    }
    if (!ok) violatingRectCount++;
  }

  const clampDxMm = clampPosX > 0 && clampNegX < 0 ? (clampPosX + clampNegX) * 0.5 : clampPosX || clampNegX;
  const clampDyMm = clampPosY > 0 && clampNegY < 0 ? (clampPosY + clampNegY) * 0.5 : clampPosY || clampNegY;

  return {
    inside: violatingRectCount === 0,
    violatingRectCount,
    clampDxMm: r4(clampDxMm),
    clampDyMm: r4(clampDyMm),
  };
}

function classifyPortSideFromLocalPoint(
  px: number,
  py: number,
  aabb: BlockAabbMm,
): CardinalSide {
  const dW = Math.abs(px - aabb.minX);
  const dE = Math.abs(aabb.maxX - px);
  const dS = Math.abs(py - aabb.minY);
  const dN = Math.abs(aabb.maxY - py);
  const best = Math.min(dW, dE, dS, dN);
  if (best === dE) return 'E';
  if (best === dW) return 'W';
  if (best === dN) return 'N';
  return 'S';
}

const POWER_GND_RE = /^(?:gnd|agnd|dgnd|pgnd|vss|0v|earth)$/i;

/**
 * Construct a normalized, non-rectangular `ModuleBlockVariant` from placed local component poses.
 * - Normalizes origin `(0, 0)` to the centroid of the real `collisionRects[]`.
 * - Preserves every active component's exact tight rect as a separate `collisionRect` (NO AABB collapse!).
 * - Extracts real external boundary `ports[]` from pads whose nets connect outside `refs[]`.
 * - Counts any intra-block collisions.
 */
export function buildModuleBlockVariantFromPoses(args: {
  scene: Scene;
  variantId: string;
  label: string;
  poses: ReadonlyArray<{
    ref: string;
    xMm: number;
    yMm: number;
    rotationDeg: number;
    layer?: 1 | 2;
  }>;
  localTracks?: BlockLocalTrack[];
  localVias?: BlockLocalVia[];
  /** Keep incoming local `(0, 0)` origin without re-centering (used by `nudges` & auto-polish so untouched parts stay stationary). */
  preserveOrigin?: boolean;
  /** Explicit ports declared by a sandbox script (`blockBuilder.build({ ports })`), merged over auto-inferred external ports. */
  explicitPorts?: ReadonlyArray<BlockPortSpec>;
  intraGapMm?: number;
  netMeta?: Record<string, { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }>;
  judgeScore?: number;
  judgeAlertCount?: number;
  judgeSummary?: string;
  judgeAlerts?: BlockJudgeAlert[];
}): ModuleBlockVariant {
  const partByRef = new Map<string, Body>();
  for (const p of args.scene.parts) {
    partByRef.set(normalizeRefKey(p.ref), p);
  }
  const blockRefSet = new Set(args.poses.map((p) => normalizeRefKey(p.ref)));

  // Determine which nets connect to at least one part OUTSIDE this block (external boundary ports)
  const externalNets = new Set<string>();
  for (const p of args.scene.parts) {
    if (blockRefSet.has(normalizeRefKey(p.ref))) continue;
    for (const pin of p.pins) {
      if (pin.net && !POWER_GND_RE.test(pin.net.trim())) {
        externalNets.add(pin.net);
      }
    }
  }

  // First pass: compute raw local bounds & pin coordinates
  const rawParts: Array<{
    body: Body;
    xMm: number;
    yMm: number;
    rotationDeg: number;
    layer: 1 | 2;
    boundsMm: { minX: number; minY: number; maxX: number; maxY: number };
    obbMm?: ObbMm;
    pinsMm: Array<{ net: string; pin: string; xMm: number; yMm: number }>;
  }> = [];

  for (const item of args.poses) {
    const body = partByRef.get(normalizeRefKey(item.ref));
    if (!body) continue;
    const layer: 1 | 2 = item.layer === 1 || item.layer === 2 ? item.layer : body.layer === 2 ? 2 : 1;
    const rotDeg = normalizeAngleDeg(item.rotationDeg);
    const moved = computeMovedPartBoundsNm(body, item.xMm, item.yMm, rotDeg, layer);
    const boundsMm = {
      minX: r4(moved.bounds.minXNm / 1e6),
      minY: r4(moved.bounds.minYNm / 1e6),
      maxX: r4(moved.bounds.maxXNm / 1e6),
      maxY: r4(moved.bounds.maxYNm / 1e6),
    };
    const obbMm: ObbMm | undefined = isNonCardinalAngleDeg(moved.obb.angleDeg)
      ? {
          cx: r4(moved.obb.cx),
          cy: r4(moved.obb.cy),
          halfW: r4(moved.obb.halfW),
          halfH: r4(moved.obb.halfH),
          angleDeg: r4(moved.obb.angleDeg),
        }
      : undefined;

    // Transform each pin with the exact same non-commutative flip+rotation rule as computeMovedPartBoundsNm
    const origRot = normalizeAngleDeg(body.rotation);
    const flipped = layer !== body.layer;
    const effRot = flipped
      ? (((rotDeg + origRot) % 360) + 360) % 360
      : (((rotDeg - origRot) % 360) + 360) % 360;
    const rad = (effRot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const pinsMm = body.pins.map((pin) => {
      let lx = (pin.xNm - body.xNm) / 1e6;
      const ly = (pin.yNm - body.yNm) / 1e6;
      if (flipped) lx = -lx;
      const rx = item.xMm + lx * cos - ly * sin;
      const ry = item.yMm + lx * sin + ly * cos;
      return { net: pin.net, pin: pin.number, xMm: r4(rx), yMm: r4(ry) };
    });

    rawParts.push({ body, xMm: item.xMm, yMm: item.yMm, rotationDeg: rotDeg, layer, boundsMm, ...(obbMm ? { obbMm } : {}), pinsMm });
  }

  // Normalize centroid to (0, 0) unless `preserveOrigin` is requested (e.g. incremental `nudges`)
  const rawRects: BlockRectMm[] = rawParts.map((rp) => ({
    ...rp.boundsMm,
    ...(rp.obbMm ? { obb: rp.obbMm } : {}),
    ref: rp.body.ref,
    layer: rp.body.pins.some((p) => p.layer === 12 || p.layer === 3) ? 3 : rp.layer,
    kind: 'part',
  }));
  const rawAabb = computeAabbMm(rawRects);
  const cx = args.preserveOrigin ? 0 : r4((rawAabb.minX + rawAabb.maxX) * 0.5);
  const cy = args.preserveOrigin ? 0 : r4((rawAabb.minY + rawAabb.maxY) * 0.5);

  const collisionRects: BlockRectMm[] = rawRects.map((rc) => translateRectMm(rc, -cx, -cy));
  const aabb = computeAabbMm(collisionRects);
  const realAreaMm2 = computeRectsUnionAreaMm2(collisionRects);
  const aabbArea = Math.max(1e-4, aabb.width * aabb.height);
  const fillRatio = r4(Math.min(1, realAreaMm2 / aabbArea));

  const partsRel: BlockPartRel[] = rawParts.map((rp) => ({
    ref: rp.body.ref,
    id: rp.body.id,
    xMm: r4(rp.xMm - cx),
    yMm: r4(rp.yMm - cy),
    rotationDeg: rp.rotationDeg,
    layer: rp.layer,
    localBoundsMm: {
      minX: r4(rp.boundsMm.minX - cx),
      minY: r4(rp.boundsMm.minY - cy),
      maxX: r4(rp.boundsMm.maxX - cx),
      maxY: r4(rp.boundsMm.maxY - cy),
    },
    ...(rp.obbMm
      ? {
          localObbMm: {
            ...rp.obbMm,
            cx: r4(rp.obbMm.cx - cx),
            cy: r4(rp.obbMm.cy - cy),
          },
        }
      : {}),
  }));

  // Count intra-block collisions (exact OBB clearance for tilted parts + layer compatibility)
  const intraGap = Math.max(0, args.intraGapMm ?? 0.15);
  let intraBlockCollisions = 0;
  for (let i = 0; i < collisionRects.length; i++) {
    const a = collisionRects[i];
    for (let j = i + 1; j < collisionRects.length; j++) {
      const b = collisionRects[j];
      const la = a.layer ?? 3;
      const lb = b.layer ?? 3;
      if (la !== 3 && lb !== 3 && la !== lb) continue;
      if (
        !(
          a.maxX + intraGap <= b.minX + 1e-6 ||
          b.maxX + intraGap <= a.minX + 1e-6 ||
          a.maxY + intraGap <= b.minY + 1e-6 ||
          b.maxY + intraGap <= a.minY + 1e-6
        )
      ) {
        if (a.obb || b.obb) {
          if (computeObbPairCollisionMtvMm(a.obb ?? aabbToObbMm(a), b.obb ?? aabbToObbMm(b), intraGap).colliding) {
            intraBlockCollisions++;
          }
        } else {
          intraBlockCollisions++;
        }
      }
    }
  }

  // Extract real boundary ports (average pin location per external net, located on actual block geometry!)
  const netPinCoords = new Map<string, Array<{ x: number; y: number; pinLabel: string }>>();
  for (const rp of rawParts) {
    for (const pin of rp.pinsMm) {
      if (!pin.net || !externalNets.has(pin.net)) continue;
      (netPinCoords.get(pin.net) ?? (() => {
        const arr: Array<{ x: number; y: number; pinLabel: string }> = [];
        netPinCoords.set(pin.net, arr);
        return arr;
      })()).push({
        x: r4(pin.xMm - cx),
        y: r4(pin.yMm - cy),
        pinLabel: `${rp.body.ref}.${pin.pin}`,
      });
    }
  }

  const portMap = new Map<string, BlockPortSpec>();
  for (const [net, pts] of netPinCoords) {
    const avgX = r4(pts.reduce((s, p) => s + p.x, 0) / pts.length);
    const avgY = r4(pts.reduce((s, p) => s + p.y, 0) / pts.length);
    const meta = args.netMeta?.[net];
    portMap.set(net.trim().toUpperCase(), {
      net,
      side: classifyPortSideFromLocalPoint(avgX, avgY, aabb),
      localXMm: avgX,
      localYMm: avgY,
      ...(meta?.signal_class ? { signalClass: meta.signal_class } : {}),
      ...(meta?.priority ? { priority: meta.priority } : {}),
      pins: pts.slice(0, 8).map((p) => p.pinLabel),
    });
  }
  for (const ep of args.explicitPorts ?? []) {
    const key = ep.net.trim().toUpperCase();
    if (!key) continue;
    const prev = portMap.get(key);
    const meta = args.netMeta?.[ep.net];
    const lx = r4(ep.localXMm - cx);
    const ly = r4(ep.localYMm - cy);
    portMap.set(key, {
      net: ep.net.trim(),
      side: ep.side ?? prev?.side ?? classifyPortSideFromLocalPoint(lx, ly, aabb),
      localXMm: lx,
      localYMm: ly,
      ...(ep.signalClass ?? prev?.signalClass ?? meta?.signal_class
        ? { signalClass: ep.signalClass ?? prev?.signalClass ?? meta?.signal_class }
        : {}),
      ...(ep.priority ?? prev?.priority ?? meta?.priority
        ? { priority: ep.priority ?? prev?.priority ?? meta?.priority }
        : {}),
      ...(ep.pins?.length ? { pins: ep.pins } : prev?.pins?.length ? { pins: prev.pins } : {}),
    });
  }
  const ports: BlockPortSpec[] = [...portMap.values()].sort((a, b) => a.net.localeCompare(b.net));

  const localTracks = args.localTracks?.map((tr) => ({
    ...tr,
    pointsMm: tr.pointsMm.map(([x, y]) => [r4(x - cx), r4(y - cy)] as [number, number]),
  }));
  const localVias = args.localVias?.map((v) => ({
    ...v,
    xMm: r4(v.xMm - cx),
    yMm: r4(v.yMm - cy),
  }));

  return {
    variantId: args.variantId,
    label: args.label,
    collisionRects,
    aabb,
    realAreaMm2,
    fillRatio,
    ports,
    partsRel,
    ...(localTracks?.length ? { localTracks } : {}),
    ...(localVias?.length ? { localVias } : {}),
    intraBlockCollisions,
    ...(args.judgeScore !== undefined ? { judgeScore: args.judgeScore } : {}),
    ...(args.judgeAlertCount !== undefined ? { judgeAlertCount: args.judgeAlertCount } : {}),
    ...(args.judgeSummary ? { judgeSummary: args.judgeSummary } : {}),
    ...(args.judgeAlerts?.length ? { judgeAlerts: args.judgeAlerts } : {}),
  };
}

/**
 * Compile a set of packed `PlacedModuleBlock`s into a single unified `PcbPatch`
 * (rigid-body moving all components + optionally writing verified internal local tracks/vias).
 */
export function compilePlacedBlocksToPcbPatch(
  placedBlocks: ReadonlyArray<PlacedModuleBlock>,
  opts: { label?: string; includeLocalCopper?: boolean } = {},
): PcbPatch {
  const moveParts: NonNullable<PcbPatch['moveParts']> = [];
  const addTracks: NonNullable<PcbPatch['addTracks']> = [];
  const addVias: NonNullable<PcbPatch['addVias']> = [];
  const seen = new Set<string>();

  for (const pb of placedBlocks) {
    for (const p of pb.partsWorld) {
      const k = normalizeRefKey(p.ref);
      if (seen.has(k)) continue;
      seen.add(k);
      moveParts.push({
        ref: p.ref,
        ...(p.id ? { id: p.id } : {}),
        xMm: p.xMm,
        yMm: p.yMm,
        rotationDeg: p.rotationDeg,
        layer: p.layer,
      });
    }
    if (opts.includeLocalCopper) {
      for (const tr of pb.localTracksWorld) {
        addTracks.push({
          net: tr.net,
          layer: tr.layer,
          widthMm: tr.widthMm,
          pointsMm: tr.pointsMm,
        });
      }
      for (const v of pb.localViasWorld) {
        addVias.push({
          net: v.net,
          xMm: v.xMm,
          yMm: v.yMm,
          holeMm: v.holeMm,
          diameterMm: v.diameterMm,
        });
      }
    }
  }

  return {
    label: opts.label ?? `macro-pack-${placedBlocks.length}-blocks`,
    source: 'block_pack',
    moveParts,
    ...(addTracks.length ? { addTracks } : {}),
    ...(addVias.length ? { addVias } : {}),
  };
}

/**
 * Render a TRUE-SILHOUETTE ASCII visualization of placed non-rectangular blocks.
 * Each block paints ONLY its real `collisionRects[]` (never its fake AABB!), so L/T/U/ring
 * Tetris interlocking and mounting-hole wraparound are directly visible to user and LLM.
 */
export function renderNonRectBlocksAscii(args: {
  boardBoundsNm: BoundsNm;
  boardPolygonNm?: ReadonlyArray<PointNm>;
  boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>;
  placedBlocks: ReadonlyArray<PlacedModuleBlock>;
  maxCols?: number;
  maxRows?: number;
}): { ascii: string; legend: Array<{ symbol: string; blockId: string; rot: number; fillRatio: number; aabbMm: string }> } {
  const minX = args.boardBoundsNm.minXNm / 1e6;
  const minY = args.boardBoundsNm.minYNm / 1e6;
  const maxX = args.boardBoundsNm.maxXNm / 1e6;
  const maxY = args.boardBoundsNm.maxYNm / 1e6;
  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);

  const cols = Math.max(24, Math.min(args.maxCols ?? 56, 72));
  const rows = Math.max(10, Math.min(args.maxRows ?? 24, Math.round((cols * bh) / (bw * 2.0))));
  const symbols = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const legend: Array<{ symbol: string; blockId: string; rot: number; fillRatio: number; aabbMm: string }> = [];

  const blockEntries = args.placedBlocks.map((pb, idx) => {
    const sym = symbols[idx % symbols.length];
    legend.push({
      symbol: sym,
      blockId: pb.blockId,
      rot: pb.rotationDeg,
      fillRatio: pb.fillRatio,
      aabbMm: `${pb.aabb.width.toFixed(1)}x${pb.aabb.height.toFixed(1)}mm`,
    });
    return { pb, sym };
  });

  const hasPoly = Boolean(args.boardPolygonNm && args.boardPolygonNm.length >= 3);
  const lines: string[] = [];
  for (let row = 0; row < rows; row++) {
    // Top row corresponds to maxY (standard North-up map)
    const y = maxY - ((row + 0.5) / rows) * bh;
    let line = '';
    for (let col = 0; col < cols; col++) {
      const x = minX + ((col + 0.5) / cols) * bw;
      let ch = '.';
      if (hasPoly) {
        const ptBox: BoundsNm = {
          minXNm: Math.round((x - 0.05) * 1e6),
          minYNm: Math.round((y - 0.05) * 1e6),
          maxXNm: Math.round((x + 0.05) * 1e6),
          maxYNm: Math.round((y + 0.05) * 1e6),
        };
        if (!boxInsideBoardPolygonNm(ptBox, args.boardPolygonNm!, args.boardHolesNm ?? [], 0)) {
          ch = '#';
        }
      }
      let hitCount = 0;
      let hitSym = '';
      for (const { pb, sym } of blockEntries) {
        if (x < pb.aabb.minX || x > pb.aabb.maxX || y < pb.aabb.minY || y > pb.aabb.maxY) continue;
        for (const rc of pb.collisionRects) {
          const hit = rc.obb
            ? pointInObbMm(x, y, rc.obb)
            : x >= rc.minX && x <= rc.maxX && y >= rc.minY && y <= rc.maxY;
          if (hit) {
            hitCount++;
            hitSym = sym;
            break;
          }
        }
      }
      if (hitCount > 1) ch = 'X';
      else if (hitCount === 1) ch = hitSym;
      line += ch;
    }
    lines.push(line);
  }

  return {
    ascii: lines.join('\n'),
    legend,
  };
}
