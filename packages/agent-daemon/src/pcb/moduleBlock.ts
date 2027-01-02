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
  isBoardEdgeOverhangPart,
  isNonCardinalAngleDeg,
  normalizeAngleDeg,
  normalizeRefKey,
  obbAabbMm,
  obbCornersNm,
  pointInObbMm,
  transformPartSubObbMm,
  type ObbMm,
  type PcbPatch,
} from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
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
  /** Base component designator shared by body + THT pin/hole sub-rects of a mixed SMD+THT part. */
  ownerRef?: string;
  /** 1 = Top, 2 = Bottom, 3 = Both/Through-hole. */
  layer?: number;
  kind?: 'part' | 'corridor' | 'hole';
  /** True for board-edge mating connectors / side switches / PCB-antenna modules allowed to sit flush or overhang outer edge. */
  allowEdgeOverhang?: boolean;
}

export interface BlockIntraCollisionPair {
  refA: string;
  refB: string;
  layer: 'top' | 'bottom' | 'both';
  overlapAreaMm2: number;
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
  budgetMs?:number;
  engine: 'rust-3d';
  /** Execution outcome: `'ok'` (default when omitted) or explicit diagnostic state on failure/timeout. */
  status?: 'ok' | 'timeout' | 'error' | 'unavailable';
  /** Explicit diagnostic reason when preview routing failed, timed out, or binary was unavailable. */
  error?: string;
  /** Voxel grid pitch (mm) used for this preview route run. */
  gridMm?: number;
  routedConns: number;
  totalConns: number;
  viaCount: number;
  totalWirelengthMm: number;
  durationMs: number;
  /** Actual resolved copper width (mm) used per routed net. */
  netWidthsMm: Record<string, number>;
  /** Actual resolved via `{ holeMm, diameterMm }` used per routed net. */
  netViasMm?: Record<string, { holeMm: number; diameterMm: number }>;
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
  /** Provenance of `localTracks` / `localVias`: automatic sandbox `preview_route`, explicit `script`, or `joint_escape`. */
  localCopperSource?: 'preview_route' | 'script' | 'joint_escape';
  /** Millisecond Rust ROUTE3D sandbox preview routing (real pad bounds + NPTH holes + per-net copper widths). */
  previewRoute?: BlockPreviewRoute;
  intraBlockCollisions: number;
  intraBlockCollisionPairs?: BlockIntraCollisionPair[];
  judgeScore?: number;
  judgeAlertCount?: number;
  judgeSummary?: string;
  judgeAlerts?: BlockJudgeAlert[];
}

export interface ModuleBlock {
  delivery?: import('./block-first/blockDelivery.js').BlockDelivery;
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
  localCopperSource?: ModuleBlockVariant['localCopperSource'];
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
      ...(rect.ownerRef ? { ownerRef: rect.ownerRef } : {}),
      ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
      ...(rect.kind ? { kind: rect.kind } : {}),
      ...(rect.allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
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
    ...(rect.ownerRef ? { ownerRef: rect.ownerRef } : {}),
    ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
    ...(rect.kind ? { kind: rect.kind } : {}),
    ...(rect.allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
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
    ...(rect.ownerRef ? { ownerRef: rect.ownerRef } : {}),
    ...(rect.layer !== undefined ? { layer: rect.layer } : {}),
    ...(rect.kind ? { kind: rect.kind } : {}),
    ...(rect.allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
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
  const tiltedBodiesByOwner = new Map<string, BlockRectMm[]>();
  for (const rc of tiltedRects) {
    if (rc.kind === 'hole') continue;
    const owner = getCollisionRectOwnerKey(rc);
    if (!owner) continue;
    const arr = tiltedBodiesByOwner.get(owner);
    if (arr) arr.push(rc);
    else tiltedBodiesByOwner.set(owner, [rc]);
  }
  for (const rc of tiltedRects) {
    if (rc.kind === 'hole') {
      const owner = getCollisionRectOwnerKey(rc);
      const bodies = owner ? tiltedBodiesByOwner.get(owner) : undefined;
      if (bodies?.some((b) => b.obb && pointInObbMm(rc.obb!.cx, rc.obb!.cy, b.obb))) {
        continue;
      }
    }
    area += 4 * rc.obb!.halfW * rc.obb!.halfH;
  }
  return r4(area);
}

/**
 * Normalize the owning component key for a `BlockRectMm` so body + THT sub-rects
 * belonging to the same physical component (e.g. `J1` and `J1:THT.S1`) never self-collide.
 */
export function getCollisionRectOwnerKey(rect: Pick<BlockRectMm, 'ownerRef' | 'ref'>): string {
  const raw = rect.ownerRef ?? rect.ref ?? '';
  if (!raw) return '';
  const colonIdx = raw.indexOf(':');
  const base = colonIdx >= 0 ? raw.slice(0, colonIdx) : raw;
  return normalizeRefKey(base);
}

/**
 * Emit exact layer-aware collision rects for one component at `(xMm, yMm, rotationDeg, layer)`:
 * - Pure SMD component: 1 rect on `layer` (`1` or `2`).
 * - Standalone 0-pin through-board mounting hole: 1 rect on `layer: 3` (blocks both sides).
 * - Any pinned THT or mixed SMD+THT component (e.g. AA battery holder `BT1`, USB-C `J1`,
 *   7-segment display `DS1`, tact switch `SW4`, relay, header):
 *   1 main body rect on assembly `layer` (`1` = Top or `2` = Bottom) PLUS tight `layer: 3`
 *   (`kind: 'hole'`) sub-rects ONLY for each THT pin (`pin.layer === 12 || 3`) and each
 *   through-board mechanical hole (`body.holes` excluding single-layer `copper`).
 *   This physically models real double-sided PCBs: mounting a bulky 58×47mm THT battery holder
 *   on Bottom (`layer: 2`) frees ~99.6% of the Top area above it for SMD components while still
 *   protecting every protruding THT solder pad & mounting hole on BOTH sides!
 */
export function buildPartCollisionRectsMm(
  body: Body,
  xMm: number,
  yMm: number,
  rotationDeg: number,
  layer: 1 | 2,
  precomputed?: { boundsMm: { minX: number; minY: number; maxX: number; maxY: number }; obbMm?: ObbMm },
): BlockRectMm[] {
  const rotDeg = normalizeAngleDeg(rotationDeg);
  let boundsMm = precomputed?.boundsMm;
  let obbMm = precomputed?.obbMm;
  if (!boundsMm) {
    const moved = computeMovedPartBoundsNm(body, xMm, yMm, rotDeg, layer);
    boundsMm = {
      minX: r4(moved.bounds.minXNm / 1e6),
      minY: r4(moved.bounds.minYNm / 1e6),
      maxX: r4(moved.bounds.maxXNm / 1e6),
      maxY: r4(moved.bounds.maxYNm / 1e6),
    };
    obbMm = isNonCardinalAngleDeg(moved.obb.angleDeg)
      ? {
          cx: r4(moved.obb.cx),
          cy: r4(moved.obb.cy),
          halfW: r4(moved.obb.halfW),
          halfH: r4(moved.obb.halfH),
          angleDeg: r4(moved.obb.angleDeg),
        }
      : undefined;
  }

  const allowEdgeOverhang = isBoardEdgeOverhangPart(body);
  const thtPins = body.pins.filter((p) => p.layer === 12 || p.layer === 3);
  const thruHoles = (body.holes ?? []).filter((h) => h.kind !== 'copper');
  const hasThtFeatures = thtPins.length > 0 || thruHoles.length > 0;
  const isStandaloneMountingHole = body.pins.length === 0 && thruHoles.length > 0;

  if (!hasThtFeatures || isStandaloneMountingHole) {
    return [
      {
        ...boundsMm,
        ...(obbMm ? { obb: obbMm } : {}),
        ref: body.ref,
        ownerRef: body.ref,
        layer: isStandaloneMountingHole ? 3 : layer,
        kind: 'part',
        ...(allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
      },
    ];
  }

  const out: BlockRectMm[] = [
    {
      ...boundsMm,
      ...(obbMm ? { obb: obbMm } : {}),
      ref: body.ref,
      ownerRef: body.ref,
      layer,
      kind: 'part',
      ...(allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
    },
  ];

  const emitSubThruRect = (subBox: BoundsNm, subRef: string) => {
    const subObbRaw = transformPartSubObbMm(body, subBox, xMm, yMm, rotDeg, layer);
    const subAabb = obbAabbMm(subObbRaw);
    const subObb: ObbMm | undefined = isNonCardinalAngleDeg(subObbRaw.angleDeg)
      ? {
          cx: r4(subObbRaw.cx),
          cy: r4(subObbRaw.cy),
          halfW: r4(subObbRaw.halfW),
          halfH: r4(subObbRaw.halfH),
          angleDeg: r4(subObbRaw.angleDeg),
        }
      : undefined;
    out.push({
      minX: r4(subAabb.minX),
      minY: r4(subAabb.minY),
      maxX: r4(subAabb.maxX),
      maxY: r4(subAabb.maxY),
      ...(subObb ? { obb: subObb } : {}),
      ref: subRef,
      ownerRef: body.ref,
      layer: 3,
      kind: 'hole',
      ...(allowEdgeOverhang ? { allowEdgeOverhang: true } : {}),
    });
  };

  for (const pin of thtPins) {
    emitSubThruRect(pin.bounds, `${body.ref}:THT.${pin.number}`);
  }
  for (let hi = 0; hi < thruHoles.length; hi++) {
    const h = thruHoles[hi];
    emitSubThruRect(
      h.bounds,
      `${body.ref}:${h.kind.toUpperCase()}${thruHoles.length > 1 ? `.${hi + 1}` : ''}`,
    );
  }
  return out;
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
    localCopperSource: variant.localCopperSource,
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
  opts?: { allowPinnedOverhangMm?: number },
): { inside: boolean; violatingRectCount: number; clampDxMm: number; clampDyMm: number } {
  const edgeNm = Math.round(edgeClearanceMm * 1e6);
  const minXMm = (boardBoundsNm.minXNm + edgeNm) / 1e6;
  const minYMm = (boardBoundsNm.minYNm + edgeNm) / 1e6;
  const maxXMm = (boardBoundsNm.maxXNm - edgeNm) / 1e6;
  const maxYMm = (boardBoundsNm.maxYNm - edgeNm) / 1e6;
  const overhangMm = Math.max(0, opts?.allowPinnedOverhangMm ?? 0);

  const hasPoly = Boolean(boardPolygonNm && boardPolygonNm.length >= 3);
  const holes = boardHolesNm ?? [];

  let violatingRectCount = 0;
  let clampPosX = 0;
  let clampNegX = 0;
  let clampPosY = 0;
  let clampNegY = 0;

  for (const rc of rects) {
    const canFlushOrOverhang = Boolean(rc.allowEdgeOverhang);
    const effMinX = canFlushOrOverhang ? (boardBoundsNm.minXNm / 1e6) - overhangMm : minXMm;
    const effMinY = canFlushOrOverhang ? (boardBoundsNm.minYNm / 1e6) - overhangMm : minYMm;
    const effMaxX = canFlushOrOverhang ? (boardBoundsNm.maxXNm / 1e6) + overhangMm : maxXMm;
    const effMaxY = canFlushOrOverhang ? (boardBoundsNm.maxYNm / 1e6) + overhangMm : maxYMm;
    let ok =
      rc.minX >= effMinX - 1e-5 &&
      rc.maxX <= effMaxX + 1e-5 &&
      rc.minY >= effMinY - 1e-5 &&
      rc.maxY <= effMaxY + 1e-5;
    if (rc.minX < effMinX) clampPosX = Math.max(clampPosX, effMinX - rc.minX);
    if (rc.maxX > effMaxX) clampNegX = Math.min(clampNegX, effMaxX - rc.maxX);
    if (rc.minY < effMinY) clampPosY = Math.max(clampPosY, effMinY - rc.minY);
    if (rc.maxY > effMaxY) clampNegY = Math.min(clampNegY, effMaxY - rc.maxY);

    if (ok && canFlushOrOverhang && overhangMm > 0) {
      // Pinned overhang connector: still strictly guard against interior mounting holes/cutouts!
      if (holes.length > 0) {
        const outerGuardPoly: PointNm[] = [
          { xNm: Math.round(effMinX * 1e6), yNm: Math.round(effMinY * 1e6) },
          { xNm: Math.round(effMaxX * 1e6), yNm: Math.round(effMinY * 1e6) },
          { xNm: Math.round(effMaxX * 1e6), yNm: Math.round(effMaxY * 1e6) },
          { xNm: Math.round(effMinX * 1e6), yNm: Math.round(effMaxY * 1e6) },
        ];
        const holeGuardNm = Math.min(edgeNm, 200_000);
        if (rc.obb) {
          ok = convexPolyInsideBoardPolygonNm(obbCornersNm(rc.obb, holeGuardNm), outerGuardPoly, holes);
        } else {
          const bNm: BoundsNm = {
            minXNm: Math.round(rc.minX * 1e6),
            minYNm: Math.round(rc.minY * 1e6),
            maxXNm: Math.round(rc.maxX * 1e6),
            maxYNm: Math.round(rc.maxY * 1e6),
          };
          ok = boxInsideBoardPolygonNm(bNm, outerGuardPoly, holes, holeGuardNm);
        }
      }
    } else if (ok && hasPoly) {
      const polyEdgeNm = canFlushOrOverhang ? 0 : edgeNm;
      if (rc.obb) {
        ok = convexPolyInsideBoardPolygonNm(obbCornersNm(rc.obb, polyEdgeNm), boardPolygonNm!, holes);
      } else {
        const bNm: BoundsNm = {
          minXNm: Math.round(rc.minX * 1e6),
          minYNm: Math.round(rc.minY * 1e6),
          maxXNm: Math.round(rc.maxX * 1e6),
          maxYNm: Math.round(rc.maxY * 1e6),
        };
        ok = boxInsideBoardPolygonNm(bNm, boardPolygonNm!, holes, polyEdgeNm);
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

    // Transform each pin with EasyEDA Pro's exact native M_y flip+rotation rule
    const xf = computePartRelativeTransform(body.layer, normalizeAngleDeg(body.rotation), layer, rotDeg);
    const pinsMm = body.pins.map((pin) => {
      const [ox, oy] = transformPartOffset((pin.xNm - body.xNm) / 1e6, (pin.yNm - body.yNm) / 1e6, xf);
      return { net: pin.net, pin: pin.number, xMm: r4(item.xMm + ox), yMm: r4(item.yMm + oy) };
    });

    rawParts.push({ body, xMm: item.xMm, yMm: item.yMm, rotationDeg: rotDeg, layer, boundsMm, ...(obbMm ? { obbMm } : {}), pinsMm });
  }

  // Normalize centroid to (0, 0) unless `preserveOrigin` is requested (e.g. incremental `nudges`).
  // Mixed SMD+THT packages (e.g. USB-C connectors) emit their main body on assembly layer only
  // plus tight `layer: 3` rects for each THT pin and NPTH/slot hole.
  const rawRects: BlockRectMm[] = [];
  for (const rp of rawParts) {
    rawRects.push(
      ...buildPartCollisionRectsMm(rp.body, rp.xMm, rp.yMm, rp.rotationDeg, rp.layer, {
        boundsMm: rp.boundsMm,
        obbMm: rp.obbMm,
      }),
    );
  }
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

  // Count intra-block collisions (exact OBB clearance for tilted parts + layer compatibility).
  // Never collide two sub-rects belonging to the same physical component (e.g. J1 body vs J1:THT.S1).
  const intraGap = Math.max(0, args.intraGapMm ?? 0.15);
  let intraBlockCollisions = 0;
  const intraBlockCollisionPairs: BlockIntraCollisionPair[] = [];
  for (let i = 0; i < collisionRects.length; i++) {
    const a = collisionRects[i];
    const ownerA = getCollisionRectOwnerKey(a);
    for (let j = i + 1; j < collisionRects.length; j++) {
      const b = collisionRects[j];
      const ownerB = getCollisionRectOwnerKey(b);
      if (ownerA && ownerB && ownerA === ownerB) continue;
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
        let overlapArea = 0;
        let hit = false;
        if (a.obb || b.obb) {
          const ov = computeObbPairCollisionMtvMm(
            a.obb ?? aabbToObbMm(a),
            b.obb ?? aabbToObbMm(b),
            intraGap,
          );
          if (ov.colliding) {
            hit = true;
            overlapArea = ov.approxOverlapAreaMm2;
          }
        } else {
          hit = true;
          const ovW = Math.max(0, Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + intraGap);
          const ovH = Math.max(0, Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + intraGap);
          overlapArea = ovW * ovH;
        }
        if (hit) {
          intraBlockCollisions++;
          const colLayer: 'top' | 'bottom' | 'both' =
            la === 3 && lb === 3 ? 'both' : la === 2 || lb === 2 ? 'bottom' : 'top';
          intraBlockCollisionPairs.push({
            refA: a.ref ?? `rect_${i}`,
            refB: b.ref ?? `rect_${j}`,
            layer: colLayer,
            overlapAreaMm2: r4(overlapArea),
          });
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
    ...(intraBlockCollisionPairs.length > 0 ? { intraBlockCollisionPairs } : {}),
    ...(args.judgeScore !== undefined ? { judgeScore: args.judgeScore } : {}),
    ...(args.judgeAlertCount !== undefined ? { judgeAlertCount: args.judgeAlertCount } : {}),
    ...(args.judgeSummary ? { judgeSummary: args.judgeSummary } : {}),
    ...(args.judgeAlerts?.length ? { judgeAlerts: args.judgeAlerts } : {}),
  };
}

/**
 * Bridge completely-routed intra-block `previewRoute` segments & vias into compact
 * `localTracks` / `localVias` ready for rigid-body Stage 2/3 inheritance.
 *
 * Atomicity invariant:
 * Any net with an entry in `previewRoute.unresolved` is EXCLUDED completely so half-routed
 * intra-block stubs are never inherited into the real board; Stage 3 `route.rust_3d` will
 * cleanly route those nets from scratch.
 */
export function previewRouteToLocalCopper(
  previewRoute: BlockPreviewRoute | null | undefined,
): { localTracks: BlockLocalTrack[]; localVias: BlockLocalVia[] } {
  if (!previewRoute || !previewRoute.tracks.length) {
    return { localTracks: [], localVias: [] };
  }
  const unresolvedNets = new Set(
    (previewRoute.unresolved ?? []).map((u) => String(u.net ?? '').trim()).filter(Boolean),
  );
  const ptKey = (p: [number, number]) => `${Math.round(p[0] * 1000)},${Math.round(p[1] * 1000)}`;
  const samePt = (a: [number, number], b: [number, number]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1]) <= 2e-3;
  const isCollinear = (a: [number, number], b: [number, number], c: [number, number]) => {
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const vx = c[0] - b[0];
    const vy = c[1] - b[1];
    const lu = Math.hypot(ux, uy);
    const lv = Math.hypot(vx, vy);
    if (lu < 1e-6 || lv < 1e-6) return true;
    const cross = Math.abs(ux * vy - uy * vx) / (lu * lv);
    const dot = (ux * vx + uy * vy) / (lu * lv);
    return cross < 1e-3 && dot > 0.999;
  };

  // Group clean segments by (net, layer, widthMm) and chain contiguous paths into polylines
  const groups = new Map<
    string,
    { net: string; layer: number; widthMm: number; segs: Array<[[number, number], [number, number]]> }
  >();
  for (const tr of previewRoute.tracks) {
    const net = String(tr.net ?? '').trim();
    if (!net || unresolvedNets.has(net)) continue;
    if (Math.hypot(tr.bMm[0] - tr.aMm[0], tr.bMm[1] - tr.aMm[1]) < 1e-4) continue;
    const layer = tr.layer === 2 ? 2 : tr.layer >= 15 && tr.layer <= 44 ? tr.layer : 1;
    const widthMm = r4(Math.max(0.08, Math.min(20, tr.widthMm)));
    const key = `${net}\0${layer}\0${widthMm}`;
    let g = groups.get(key);
    if (!g) {
      g = { net, layer, widthMm, segs: [] };
      groups.set(key, g);
    }
    g.segs.push([
      [r4(tr.aMm[0]), r4(tr.aMm[1])],
      [r4(tr.bMm[0]), r4(tr.bMm[1])],
    ]);
  }

  const localTracks: BlockLocalTrack[] = [];
  for (const g of groups.values()) {
    const used = new Uint8Array(g.segs.length);
    // Degree count to avoid chaining blindly through T-junctions in ways that duplicate vertices
    const degree = new Map<string, number>();
    for (const [a, b] of g.segs) {
      degree.set(ptKey(a), (degree.get(ptKey(a)) ?? 0) + 1);
      degree.set(ptKey(b), (degree.get(ptKey(b)) ?? 0) + 1);
    }
    for (let i = 0; i < g.segs.length; i++) {
      if (used[i]) continue;
      used[i] = 1;
      const chain: Array<[number, number]> = [g.segs[i][0], g.segs[i][1]];
      let extended = true;
      while (extended) {
        extended = false;
        const tail = chain[chain.length - 1];
        if ((degree.get(ptKey(tail)) ?? 0) <= 2) {
          for (let j = 0; j < g.segs.length; j++) {
            if (used[j]) continue;
            const [sa, sb] = g.segs[j];
            if (samePt(tail, sa)) {
              used[j] = 1;
              chain.push(sb);
              extended = true;
              break;
            }
            if (samePt(tail, sb)) {
              used[j] = 1;
              chain.push(sa);
              extended = true;
              break;
            }
          }
        }
        const head = chain[0];
        if ((degree.get(ptKey(head)) ?? 0) <= 2) {
          for (let j = 0; j < g.segs.length; j++) {
            if (used[j]) continue;
            const [sa, sb] = g.segs[j];
            if (samePt(head, sb)) {
              used[j] = 1;
              chain.unshift(sa);
              extended = true;
              break;
            }
            if (samePt(head, sa)) {
              used[j] = 1;
              chain.unshift(sb);
              extended = true;
              break;
            }
          }
        }
      }
      // Simplify strictly collinear interior vertices while preserving every bend
      const simplified: Array<[number, number]> = [chain[0]];
      for (let k = 1; k < chain.length - 1; k++) {
        if (!isCollinear(simplified[simplified.length - 1], chain[k], chain[k + 1])) {
          simplified.push(chain[k]);
        }
      }
      simplified.push(chain[chain.length - 1]);
      if (simplified.length >= 2) {
        localTracks.push({
          net: g.net,
          layer: g.layer,
          widthMm: g.widthMm,
          pointsMm: simplified,
        });
      }
    }
  }

  const seenVia = new Set<string>();
  const localVias: BlockLocalVia[] = [];
  for (const v of previewRoute.vias ?? []) {
    const net = String(v.net ?? '').trim();
    if (!net || unresolvedNets.has(net)) continue;
    const xMm = r4(v.xMm);
    const yMm = r4(v.yMm);
    const key = `${net}\0${Math.round(xMm * 1000)}\0${Math.round(yMm * 1000)}`;
    if (seenVia.has(key)) continue;
    seenVia.add(key);
    localVias.push({
      net,
      xMm,
      yMm,
      holeMm: r4(v.holeMm),
      diameterMm: r4(v.diameterMm),
    });
  }

  return { localTracks, localVias };
}

export interface InheritedCopperSummary {
  budget?: import('./block-first/copperBudget.js').CopperBudget;
  enabled: boolean;
  inheritedNets: Array<{ blockId: string; net: string; trackSegments: number; vias: number }>;
  droppedNets: Array<{ blockId: string; net: string; reason: string; segmentLimit?: number }>;
  totalTrackSegments: number;
  totalVias: number;
}

function distPointToSegMm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function segsIntersect2dMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const onSeg = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    qx >= Math.min(ox, px) - 1e-9 &&
    qx <= Math.max(ox, px) + 1e-9 &&
    qy >= Math.min(oy, py) - 1e-9 &&
    qy <= Math.max(oy, py) + 1e-9;
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (Math.abs(d1) <= 1e-9 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(d2) <= 1e-9 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  if (Math.abs(d3) <= 1e-9 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(d4) <= 1e-9 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  return false;
}

function distSegToSegMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segsIntersect2dMm(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    distPointToSegMm(ax, ay, cx, cy, dx, dy),
    distPointToSegMm(bx, by, cx, cy, dx, dy),
    distPointToSegMm(cx, cy, ax, ay, bx, by),
    distPointToSegMm(dx, dy, ax, ay, bx, by),
  );
}

function distPointToObbMm(px: number, py: number, obb: ObbMm): number {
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
}

function distSegToObbMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  obb: ObbMm,
): number {
  // Transform segment endpoints into the OBB's local axis-aligned coordinate frame
  const rad = (-obb.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const dax = ax - obb.cx;
  const day = ay - obb.cy;
  const dbx = bx - obb.cx;
  const dby = by - obb.cy;
  const x0 = dax * c - day * s;
  const y0 = dax * s + day * c;
  const x1 = dbx * c - dby * s;
  const y1 = dbx * s + dby * c;
  const hw = obb.halfW;
  const hh = obb.halfH;

  // Quick inside-box test for endpoints
  if ((Math.abs(x0) <= hw && Math.abs(y0) <= hh) || (Math.abs(x1) <= hw && Math.abs(y1) <= hh)) {
    return 0;
  }
  // Exact segment-vs-AABB intersection via 4 box edges
  const edges: Array<[number, number, number, number]> = [
    [-hw, -hh, hw, -hh],
    [hw, -hh, hw, hh],
    [hw, hh, -hw, hh],
    [-hw, hh, -hw, -hh],
  ];
  let best = Infinity;
  for (const [ex0, ey0, ex1, ey1] of edges) {
    const d = distSegToSegMm(x0, y0, x1, y1, ex0, ey0, ex1, ey1);
    if (d === 0) return 0;
    if (d < best) best = d;
  }
  return best;
}

function copperLayersOverlap(a: number, b: number): boolean {
  if (a === 0 || a === 12 || a === 3 || b === 0 || b === 12 || b === 3) return true;
  return a === b;
}

/**
 * Board-wide atomic geometric & DFM safety filter for Stage 1 -> Stage 2/3 inherited block copper.
 *
 * Guarantees that every inherited `(blockId, net)` copper bundle satisfies:
 * 1. Strict board polygon + mounting hole containment (`edgeClearanceMm`).
 * 2. Zero clearance violation against ANY foreign-net physical pad or mechanical hole across ALL blocks & static parts.
 * 3. Strict Via-in-Pad ban against ALL physical pads on the entire board (including same-net pads!).
 * 4. Zero inter-block copper-to-copper clearance violation against accepted foreign-net tracks & vias.
 *
 * Atomicity: if ANY segment or via in `(blockId, net)` fails any check, the ENTIRE `(blockId, net)`
 * bundle is cleanly dropped (never leaving partial dangling stubs), and Stage 3 `route.rust_3d`
 * will route that net from scratch.
 */
export function filterSafeInheritedCopper(args: {
  scene: Scene;
  placedBlocks: ReadonlyArray<PlacedModuleBlock>;
  boardBoundsNm: BoundsNm;
  boardPolygonNm?: ReadonlyArray<PointNm>;
  boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>;
  edgeClearanceMm?: number;
  clearanceMm?: number;
  resolveNetClearanceMm?: (net: string) => number;
  maxInheritedSegments?: number;
  enforceBoardContainment?: boolean;
}): { placedBlocks: PlacedModuleBlock[]; summary: InheritedCopperSummary } {
  const edgeMm = Math.max(0.15, args.edgeClearanceMm ?? 0.3);
  const edgeNm = Math.round(edgeMm * 1e6);
  // Base clearance 0.135mm (~5.3 mil) catches real 5/6-mil violations without false drops on 2-mil diagonal corners,
  // while `resolveNetClearanceMm` enforces stricter per-net rules (e.g. high-voltage / power nets from pcb-constraints.yaml).
  const baseClearanceMm = Math.max(0.1, args.clearanceMm ?? 0.135);
  const netClearanceOf = (net: string): number => {
    const custom = args.resolveNetClearanceMm?.(net);
    return custom !== undefined && Number.isFinite(custom) && custom > baseClearanceMm
      ? custom
      : baseClearanceMm;
  };
  const maxInheritedSegments = Math.max(100, args.maxInheritedSegments ?? 2400);
  const enforceBoard = args.enforceBoardContainment !== false;
  // Synthesize rectangular outer polygon when caller supplies `boardHolesNm` without explicit `boardPolygonNm` (P2-2)
  const effectiveBoardPolyNm: ReadonlyArray<PointNm> | undefined =
    args.boardPolygonNm && args.boardPolygonNm.length >= 3
      ? args.boardPolygonNm
      : args.boardHolesNm && args.boardHolesNm.length > 0
        ? [
            { xNm: args.boardBoundsNm.minXNm, yNm: args.boardBoundsNm.minYNm },
            { xNm: args.boardBoundsNm.maxXNm, yNm: args.boardBoundsNm.minYNm },
            { xNm: args.boardBoundsNm.maxXNm, yNm: args.boardBoundsNm.maxYNm },
            { xNm: args.boardBoundsNm.minXNm, yNm: args.boardBoundsNm.maxYNm },
          ]
        : undefined;

  // Map every moved part's final world pose across all placed blocks
  const movedByRef = new Map<
    string,
    { xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2; blockId: string }
  >();
  for (const pb of args.placedBlocks) {
    for (const pw of pb.partsWorld) {
      movedByRef.set(normalizeRefKey(pw.ref), {
        xMm: pw.xMm,
        yMm: pw.yMm,
        rotationDeg: pw.rotationDeg,
        layer: pw.layer,
        blockId: pb.blockId,
      });
    }
  }

  // Build exact post-move physical pads, non-pad live copper, & mechanical holes across the ENTIRE board
  interface PhysicalFeature {
    kind: 'pad' | 'hole' | 'copper';
    ref: string;
    pin?: string;
    net: string;
    layer: number;
    obb: ObbMm;
    aabb: { minX: number; minY: number; maxX: number; maxY: number };
  }
  const features: PhysicalFeature[] = [];
  for (const part of args.scene.parts) {
    const moved = movedByRef.get(normalizeRefKey(part.ref));
    const inBoardDnp =
      part.addIntoBom === false &&
      part.pins.length > 0 &&
      (Boolean(moved) ||
        (part.bounds.maxXNm > args.scene.board.minXNm &&
          part.bounds.minXNm < args.scene.board.maxXNm &&
          part.bounds.maxYNm > args.scene.board.minYNm &&
          part.bounds.minYNm < args.scene.board.maxYNm));
    if (part.addIntoBom === false && !inBoardDnp) continue;
    for (const pin of part.pins) {
      const obb = moved
        ? transformPartSubObbMm(
            part,
            pin.bounds,
            moved.xMm,
            moved.yMm,
            moved.rotationDeg,
            moved.layer,
          )
        : aabbToObbMm({
            minX: pin.bounds.minXNm / 1e6,
            minY: pin.bounds.minYNm / 1e6,
            maxX: pin.bounds.maxXNm / 1e6,
            maxY: pin.bounds.maxYNm / 1e6,
          });
      const pinLayer =
        pin.layer === 12 || pin.layer === 3
          ? 12
          : moved
            ? moved.layer === part.layer
              ? pin.layer === 2
                ? 2
                : 1
              : pin.layer === 2
                ? 1
                : 2
            : pin.layer === 2
              ? 2
              : 1;
      features.push({
        kind: 'pad',
        ref: part.ref,
        pin: pin.number,
        net: pin.net,
        layer: pinLayer,
        obb,
        aabb: obbAabbMm(obb),
      });
    }
    for (const hole of part.holes ?? []) {
      const obb = moved
        ? transformPartSubObbMm(
            part,
            hole.bounds,
            moved.xMm,
            moved.yMm,
            moved.rotationDeg,
            moved.layer,
          )
        : aabbToObbMm({
            minX: hole.bounds.minXNm / 1e6,
            minY: hole.bounds.minYNm / 1e6,
            maxX: hole.bounds.maxXNm / 1e6,
            maxY: hole.bounds.maxYNm / 1e6,
          });
      const holeLayer =
        hole.kind === 'copper'
          ? moved && moved.layer !== part.layer
            ? hole.layer === 2
              ? 1
              : hole.layer === 1
                ? 2
                : hole.layer
            : hole.layer
          : 12;
      features.push({
        kind: hole.kind === 'copper' ? 'copper' : 'hole',
        ref: part.ref,
        net: hole.net ?? '',
        layer: holeLayer,
        obb,
        aabb: obbAabbMm(obb),
      });
    }
  }

  // Track accepted copper across earlier blocks to catch inter-block copper-to-copper clearance conflicts
  interface AcceptedSeg {
    blockId: string;
    net: string;
    layer: number;
    widthMm: number;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }
  interface AcceptedVia {
    blockId: string;
    net: string;
    xMm: number;
    yMm: number;
    holeMm: number;
    diameterMm: number;
  }
  const acceptedSegs: AcceptedSeg[] = [];
  const acceptedVias: AcceptedVia[] = [];

  // Seed accepted copper with any pre-existing free copper tracks & vias already on the PCB canvas
  // so inherited block copper can never short against manual/pre-routed traces or vias!
  const exactExistingTrackIds = new Set<string>();
  for (const tr of args.scene.tracks ?? []) {
    exactExistingTrackIds.add(tr.id);
    const ax = tr.a.xNm / 1e6;
    const ay = tr.a.yNm / 1e6;
    const bx = tr.b.xNm / 1e6;
    const by = tr.b.yNm / 1e6;
    acceptedSegs.push({
      blockId: '__live_pcb__',
      net: tr.net,
      layer: tr.layer,
      widthMm: Math.max(0.08, tr.widthNm / 1e6),
      ax,
      ay,
      bx,
      by,
      minX: Math.min(ax, bx),
      minY: Math.min(ay, by),
      maxX: Math.max(ax, bx),
      maxY: Math.max(ay, by),
    });
  }
  const knownDrills=new Map((args.scene.vias??[]).map(v=>[v.id,v.holeNm/1e6]));
  for (const o of args.scene.obstacles ?? []) {
    // Dynamic copper pours (`Pour`/`Poured`) automatically repour around added tracks & vias (P0-1)
    if (o.type === 'BoardVoid' || o.type === 'Pour' || o.type === 'Poured' || o.layer === 11) continue;
    if (exactExistingTrackIds.has(o.id)) continue;
    if (o.type === 'Via') {
      const cx = ((o.bounds.minXNm + o.bounds.maxXNm) * 0.5) / 1e6;
      const cy = ((o.bounds.minYNm + o.bounds.maxYNm) * 0.5) / 1e6;
      const diam = Math.max(
        0.3,
        Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) / 1e6,
      );
      acceptedVias.push({
        blockId: '__live_pcb__',
        net: o.net,
        xMm: cx,
        yMm: cy,
        holeMm: knownDrills.get(o.id)??Math.min(diam * 0.55, Math.max(0.2, diam - 0.2)),
        diameterMm: diam,
      });
    } else if (o.layer === 1 || o.layer === 2 || o.layer === 12 || (o.layer >= 15 && o.layer <= 44)) {
      const obb = aabbToObbMm({
        minX: o.bounds.minXNm / 1e6,
        minY: o.bounds.minYNm / 1e6,
        maxX: o.bounds.maxXNm / 1e6,
        maxY: o.bounds.maxYNm / 1e6,
      });
      const isRealPad = o.type === 'Pad' || o.type === 'ComponentPad';
      features.push({
        kind: isRealPad ? 'pad' : o.net ? 'copper' : 'hole',
        ref: `live_${o.type}_${o.id.slice(0, 8)}`,
        net: o.net,
        layer: o.layer === 12 ? 12 : o.layer,
        obb,
        aabb: obbAabbMm(obb),
      });
    }
  }

  const inheritedNets: InheritedCopperSummary['inheritedNets'] = [];
  const droppedNets: InheritedCopperSummary['droppedNets'] = [];
  let totalTrackSegments = 0;
  let totalVias = 0;

  const filteredBlocks: PlacedModuleBlock[] = args.placedBlocks.map((pb) => {
    if (!pb.localTracksWorld.length && !pb.localViasWorld.length) {
      return pb;
    }

    // Group block copper atomically by net
    const tracksByNet = new Map<string, BlockLocalTrack[]>();
    const viasByNet = new Map<string, BlockLocalVia[]>();
    const allNetKeys = new Set<string>();
    for (const tr of pb.localTracksWorld) {
      const net = String(tr.net ?? '').trim();
      if (!net) continue;
      allNetKeys.add(net);
      const arr = tracksByNet.get(net) ?? [];
      arr.push(tr);
      tracksByNet.set(net, arr);
    }
    for (const v of pb.localViasWorld) {
      const net = String(v.net ?? '').trim();
      if (!net) continue;
      allNetKeys.add(net);
      const arr = viasByNet.get(net) ?? [];
      arr.push(v);
      viasByNet.set(net, arr);
    }

    const keptTracks: BlockLocalTrack[] = [];
    const keptVias: BlockLocalVia[] = [];

    for (const net of allNetKeys) {
      const netTracks = tracksByNet.get(net) ?? [];
      const netVias = viasByNet.get(net) ?? [];
      // Cached auto-routes from the previous 0.45/0.25 preset were clearance-checked
      // at that size. Defer the whole local net instead of resizing only its vias.
      if (pb.localCopperSource === 'preview_route' &&
          netVias.some(v => v.diameterMm === 0.45 && v.holeMm === 0.25)) {
        droppedNets.push({
          blockId: pb.blockId,
          net,
          reason: '缓存预布线使用旧版 0.45/0.25 mm 过孔，请重新生成块内预布线或在全板补线',
        });
        continue;
      }
      const netClearMm = netClearanceOf(net);
      const bundleSegEstimate = netTracks.reduce(
        (acc, t) => acc + Math.max(0, t.pointsMm.length - 1),
        0,
      );
      if (totalTrackSegments + bundleSegEstimate > maxInheritedSegments) {
        droppedNets.push({
          blockId: pb.blockId,
          net,
          segmentLimit: maxInheritedSegments,
          reason: `超出单次继承段数预算 (${totalTrackSegments + bundleSegEstimate} > ${maxInheritedSegments})，留待 Stage 3 分批布线`,
        });
        continue;
      }
      let rejectReason: string | null = null;
      const candSegs: AcceptedSeg[] = [];
      const candVias: AcceptedVia[] = [];
      const keptNetVias: BlockLocalVia[] = [];

      // 1. Validate every track segment in this (blockId, net) bundle
      outerTracks: for (const tr of netTracks) {
        const hw = tr.widthMm * 0.5;
        for (let i = 1; i < tr.pointsMm.length; i++) {
          const [ax, ay] = tr.pointsMm[i - 1];
          const [bx, by] = tr.pointsMm[i];
          const segLen = Math.hypot(bx - ax, by - ay);
          if (segLen < 1e-4) continue;

          if (enforceBoard) {
            const bMinX = args.boardBoundsNm.minXNm / 1e6 + edgeMm;
            const bMaxX = args.boardBoundsNm.maxXNm / 1e6 - edgeMm;
            const bMinY = args.boardBoundsNm.minYNm / 1e6 + edgeMm;
            const bMaxY = args.boardBoundsNm.maxYNm / 1e6 - edgeMm;
            let inside =
              Math.min(ax, bx) - hw >= bMinX &&
              Math.max(ax, bx) + hw <= bMaxX &&
              Math.min(ay, by) - hw >= bMinY &&
              Math.max(ay, by) + hw <= bMaxY;
            if (inside && effectiveBoardPolyNm && effectiveBoardPolyNm.length >= 3) {
              const segObb: ObbMm = {
                cx: (ax + bx) * 0.5,
                cy: (ay + by) * 0.5,
                halfW: segLen * 0.5 + hw,
                halfH: Math.max(0.02, hw),
                angleDeg: (Math.atan2(by - ay, bx - ax) * 180) / Math.PI,
              };
              inside = convexPolyInsideBoardPolygonNm(
                obbCornersNm(segObb, edgeNm),
                effectiveBoardPolyNm,
                args.boardHolesNm ?? [],
              );
            }
            if (!inside) {
              rejectReason = `块内导线越出板框或侵入安装孔/挖槽 (${net} @ ${ax.toFixed(1)},${ay.toFixed(1)}->${bx.toFixed(1)},${by.toFixed(1)})`;
              break outerTracks;
            }
          }

          // Check against ALL foreign pads, foreign live copper & mechanical holes across the board
          for (const f of features) {
            if (f.net && f.net === net) continue;
            if (!copperLayersOverlap(tr.layer, f.layer)) continue;
            const effClear = Math.max(netClearMm, f.net ? netClearanceOf(f.net) : baseClearanceMm);
            const minPadDist = hw + effClear - 0.005;
            if (
              Math.max(ax, bx) + minPadDist < f.aabb.minX ||
              Math.min(ax, bx) - minPadDist > f.aabb.maxX ||
              Math.max(ay, by) + minPadDist < f.aabb.minY ||
              Math.min(ay, by) - minPadDist > f.aabb.maxY
            ) {
              continue;
            }
            const d = distSegToObbMm(ax, ay, bx, by, f.obb);
            if (d < minPadDist) {
              rejectReason =
                f.kind === 'hole'
                  ? `块内导线 (${net}) 与器件 ${f.ref} 定位孔/挖槽间距不足 (${d.toFixed(2)}mm)`
                  : `块内导线 (${net}) 与异网${f.kind === 'copper' ? '铜皮' : '焊盘'} ${f.ref}${f.pin ? `.${f.pin}` : ''} (${f.net || 'NC'}) 间距不足 (${d.toFixed(2)}mm)`;
              break outerTracks;
            }
          }

          // Check against already-accepted foreign-net tracks & vias from other blocks
          for (const other of acceptedSegs) {
            if (other.net === net) continue;
            if (!copperLayersOverlap(tr.layer, other.layer)) continue;
            const effClear = Math.max(netClearMm, other.net ? netClearanceOf(other.net) : baseClearanceMm);
            const reqDist = hw + other.widthMm * 0.5 + effClear - 0.005;
            if (
              Math.max(ax, bx) + reqDist < other.minX ||
              Math.min(ax, bx) - reqDist > other.maxX ||
              Math.max(ay, by) + reqDist < other.minY ||
              Math.min(ay, by) - reqDist > other.maxY
            ) {
              continue;
            }
            const d = distSegToSegMm(ax, ay, bx, by, other.ax, other.ay, other.bx, other.by);
            if (d < reqDist) {
              rejectReason = `块内导线 (${net}) 与块 ${other.blockId} 异网导线 (${other.net}) 间距不足 (${d.toFixed(2)}mm)`;
              break outerTracks;
            }
          }
          for (const ov of acceptedVias) {
            if (ov.net === net) continue;
            const effClear = Math.max(netClearMm, ov.net ? netClearanceOf(ov.net) : baseClearanceMm);
            const reqDist = hw + ov.diameterMm * 0.5 + effClear - 0.005;
            const d = distPointToSegMm(ov.xMm, ov.yMm, ax, ay, bx, by);
            if (d < reqDist) {
              rejectReason = `块内导线 (${net}) 与块 ${ov.blockId} 异网过孔 (${ov.net}) 间距不足 (${d.toFixed(2)}mm)`;
              break outerTracks;
            }
          }

          candSegs.push({
            blockId: pb.blockId,
            net,
            layer: tr.layer,
            widthMm: tr.widthMm,
            ax,
            ay,
            bx,
            by,
            minX: Math.min(ax, bx),
            minY: Math.min(ay, by),
            maxX: Math.max(ax, bx),
            maxY: Math.max(ay, by),
          });
        }
      }

      // 2. Validate every via in this (blockId, net) bundle
      if (!rejectReason) {
        for (const v of netVias) {
          const vr = v.diameterMm * 0.5;
          if (enforceBoard) {
            const bMinX = args.boardBoundsNm.minXNm / 1e6 + edgeMm;
            const bMaxX = args.boardBoundsNm.maxXNm / 1e6 - edgeMm;
            const bMinY = args.boardBoundsNm.minYNm / 1e6 + edgeMm;
            const bMaxY = args.boardBoundsNm.maxYNm / 1e6 - edgeMm;
            let inside =
              v.xMm - vr >= bMinX &&
              v.xMm + vr <= bMaxX &&
              v.yMm - vr >= bMinY &&
              v.yMm + vr <= bMaxY;
            if (inside && effectiveBoardPolyNm && effectiveBoardPolyNm.length >= 3) {
              const viaBox: BoundsNm = {
                minXNm: Math.round((v.xMm - vr) * 1e6),
                minYNm: Math.round((v.yMm - vr) * 1e6),
                maxXNm: Math.round((v.xMm + vr) * 1e6),
                maxYNm: Math.round((v.yMm + vr) * 1e6),
              };
              inside = boxInsideBoardPolygonNm(
                viaBox,
                effectiveBoardPolyNm,
                args.boardHolesNm ?? [],
                edgeNm,
              );
            }
            if (!inside) {
              rejectReason = `块内过孔 (${net} @ ${v.xMm.toFixed(1)},${v.yMm.toFixed(1)}) 越出板框或侵入安装孔`;
              break;
            }
          }

          const viaInPadReq = Math.max(v.holeMm * 0.5, vr - 0.02);
          for (const f of features) {
            // Same-net non-pad live copper (`kind === 'copper'`) is allowed to touch a same-net via!
            if (f.kind === 'copper' && f.net === net) continue;
            const effClear = Math.max(netClearMm, f.net ? netClearanceOf(f.net) : baseClearanceMm);
            const padMargin = f.kind === 'pad' && f.net === net ? viaInPadReq : vr + effClear - 0.005;
            if (
              v.xMm + padMargin < f.aabb.minX ||
              v.xMm - padMargin > f.aabb.maxX ||
              v.yMm + padMargin < f.aabb.minY ||
              v.yMm - padMargin > f.aabb.maxY
            ) {
              continue;
            }
            const d = distPointToObbMm(v.xMm, v.yMm, f.obb);
            if (d < padMargin) {
              rejectReason =
                f.kind === 'pad' && f.net === net
                  ? `禁止盘中孔（Via-in-Pad）：块内过孔 (${net}) 落入 ${f.ref}.${f.pin ?? ''} 焊盘`
                  : `块内过孔 (${net}) 与异网${f.kind === 'hole' ? '孔洞' : f.kind === 'copper' ? '铜皮' : '焊盘'} ${f.ref} 间距不足 (${d.toFixed(2)}mm)`;
              break;
            }
          }
          if (rejectReason) break;

          for (const other of acceptedSegs) {
            if (other.net === net) continue;
            const effClear = Math.max(netClearMm, other.net ? netClearanceOf(other.net) : baseClearanceMm);
            const reqDist = vr + other.widthMm * 0.5 + effClear - 0.005;
            const d = distPointToSegMm(v.xMm, v.yMm, other.ax, other.ay, other.bx, other.by);
            if (d < reqDist) {
              rejectReason = `块内过孔 (${net}) 与块 ${other.blockId} 异网导线 (${other.net}) 间距不足 (${d.toFixed(2)}mm)`;
              break;
            }
          }
          if (rejectReason) break;

          let exactDuplicateSameNetVia = false;
          for (const ov of acceptedVias) {
            const d = Math.hypot(v.xMm - ov.xMm, v.yMm - ov.yMm);
            if (ov.net === net) {
              if (d <= 0.03) {
                exactDuplicateSameNetVia = true;
                continue;
              }
              const drillBreakoutReq = (v.holeMm + ov.holeMm) * 0.5 + 0.2;
              if (d < drillBreakoutReq) {
                rejectReason = `同网过孔孔壁间距不足（防连孔）：块内过孔 (${net}) 与块 ${ov.blockId} 同网过孔中心距仅 ${d.toFixed(2)}mm`;
                break;
              }
              continue;
            }
            const effClear = Math.max(netClearMm, ov.net ? netClearanceOf(ov.net) : baseClearanceMm);
            const reqDist = vr + ov.diameterMm * 0.5 + effClear - 0.005;
            if (d < reqDist) {
              rejectReason = `块内过孔 (${net}) 与块 ${ov.blockId} 异网过孔 (${ov.net}) 间距不足 (${d.toFixed(2)}mm)`;
              break;
            }
          }
          if (rejectReason) break;

          if (!exactDuplicateSameNetVia) {
            candVias.push({
              blockId: pb.blockId,
              net,
              xMm: v.xMm,
              yMm: v.yMm,
              holeMm: v.holeMm,
              diameterMm: v.diameterMm,
            });
            keptNetVias.push(v);
          }
        }
      }

      if (rejectReason) {
        droppedNets.push({ blockId: pb.blockId, net, reason: rejectReason });
      } else if (candSegs.length > 0 || candVias.length > 0) {
        acceptedSegs.push(...candSegs);
        acceptedVias.push(...candVias);
        keptTracks.push(...netTracks);
        keptVias.push(...keptNetVias);
        inheritedNets.push({
          blockId: pb.blockId,
          net,
          trackSegments: candSegs.length,
          vias: candVias.length,
        });
        totalTrackSegments += candSegs.length;
        totalVias += candVias.length;
      }
    }

    return {
      ...pb,
      localTracksWorld: keptTracks,
      localViasWorld: keptVias,
    };
  });

  return {
    placedBlocks: filteredBlocks,
    summary: {
      enabled: true,
      inheritedNets,
      droppedNets,
      totalTrackSegments,
      totalVias,
    },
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
