/**
 * Stage 2 · Non-Rectangular Rigid-Body Macro Tetris Packer (`blockMacroPacker.ts`).
 *
 * Implements exact sub-rect interlocking ("搭积木"):
 * - NEVER rejects or pushes blocks apart based on fake outer AABB overlap!
 * - Optimizes `(originXMm, originYMm, rotationDeg ∈ {0, 90, 180, 270}, variantId)` for every
 *   non-rectangular `ModuleBlock` against:
 *   1. Exact piecewise `collisionRects[]` clearance (`interBlockGapMm` routing channel);
 *   2. Exact per-sub-rect board polygon & mounting-hole containment (`checkNonRectInsideBoard`);
 *   3. Real boundary port-to-port weighted Manhattan HPWL & facing-side alignment;
 *   4. Edge preferences (`N/S/E/W`), thermal & analog/digital domain separation, and zero-drift pins.
 * - Compiles the winning assembly into ONE unified `PcbPatch` ready for atomic commit.
 */
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { resolveNetRoutingRule } from './localStageService.js';
import { runMacroFloorplanAdvisorDetailed } from './macroFloorplanAdvisor.js';
import type { BoundsNm } from './padBounds.js';
import {
  buildPartCollisionRectsMm,
  checkNonRectInsideBoard,
  compilePlacedBlocksToPcbPatch,
  computeAabbMm,
  computeNonRectPairOverlapMtv,
  computeRectsUnionAreaMm2,
  filterSafeInheritedCopper,
  renderNonRectBlocksAscii,
  transformBlockVariant,
  type BlockAabbMm,
  type BlockRectMm,
  type BlockRotationDeg,
  type CardinalSide,
  type InheritedCopperSummary,
  type ModuleBlock,
  type ModuleBlockVariant,
  type PlacedModuleBlock,
} from './moduleBlock.js';
import {
  computeMovedPartBoundsNm,
  MAX_EDGE_OVERHANG_MM,
  normalizeAngleDeg,
  normalizeRefKey,
  type PcbPatch,
} from './pcbPatch.js';
import type { PointNm } from './peripheralTypes.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import { EDGE, type Body, type Scene } from './scene.js';

export interface BlockMacroPackOptions {
  /** Minimum routing-channel clearance between sub-rects of DIFFERENT blocks (default 1.0 mm). */
  interBlockGapMm?: number;
  /** Minimum clearance from every sub-rect to outer board edge / holes (default 0.5 mm). */
  edgeClearanceMm?: number;
  /** Allow 0/90/180/270° rigid-body rotation of unpinned blocks (default true). */
  allowRotation?: boolean;
  /**
   * Allow the macro packer to switch a block away from its `activeVariantId` (default `false`!).
   * Keeping this false guarantees Agent-nudged or explicitly selected variants are NEVER silently overwritten.
   */
  allowVariantSwitch?: boolean;
  /**
   * Pure minimal-displacement physical legalizer mode: respects `Macro` or Agent `seedOriginsMm` /
   * `seedRotationsDeg` directly, resolving ONLY hard OBB collisions and board/cutout containment with
   * zero spring crushing or unsolicited rotation scrambling.
   */
  legalizeOnly?: boolean;
  /** Include verified internal local tracks/vias in the compiled `PcbPatch` (default true). */
  includeLocalCopper?: boolean;
  /** Optional board size override in mm when packing BEFORE drawing the final outline. */
  virtualBoardMm?: { width: number; height: number; originX?: number; originY?: number };
  /** Optional fixed seed origins per blockId (e.g. from neural `Macro` prior or user hint). */
  seedOriginsMm?: Record<string, { xMm: number; yMm: number }>;
  /** Optional preferred initial rotation per blockId (e.g. from neural `Macro` pose_logits). */
  seedRotationsDeg?: Record<string, BlockRotationDeg>;
  /** Number of analytical damping iterations per start (default 45). */
  steps?: number;
  /** Enable seamless `Macro` ONNX warm-start prior + lock inpainting (default true in async wrapper). */
  useMacroPrior?: boolean;
  /** Layout style selection: `'auto'` compares `macro_prior` vs `compact_flow` and picks best. */
  style?: 'auto' | 'macro_prior' | 'compact_flow';
  /** Optional project brief for `Macro` semantic context. */
  brief?: PcbBrief | null;
  /** Optional `pcb-constraints.yaml` rules (per-net clearances for inherited copper filter). */
  constraints?: PcbConstraints | null;
  /** Additional locked refs from `pcb-constraints.yaml` passed into Macro Lock Inpainting. */
  lockedRefs?: ReadonlyArray<string>;
  /** Hard-pin matching blockIds during packing (using their `seedOriginsMm`/`pinnedWorldPosMm`/`seedRotationsDeg`) without mutating block files. */
  pinnedBlockIds?: ReadonlyArray<string>;
  /** Assembly side policy forwarded to `runMacroFloorplanAdvisorDetailed`. */
  assemblySides?: 'single_top' | 'double_sided';
}

export interface BlockDisplacementInfo {
  blockId: string;
  seedXMm: number;
  seedYMm: number;
  finalXMm: number;
  finalYMm: number;
  dxMm: number;
  dyMm: number;
  distMm: number;
  pinned: boolean;
}

export interface BlockCollisionPairInfo {
  blockA: string;
  blockB: string;
  layer: 'top' | 'bottom' | 'both';
  overlapAreaMm2: number;
  mtvXMm: number;
  mtvYMm: number;
}

export interface BlockBoardViolationInfo {
  blockId: string;
  violatingRectCount: number;
  clampDxMm: number;
  clampDyMm: number;
}

export interface BlockSideUtilization {
  topRealAreaMm2: number;
  bottomRealAreaMm2: number;
  topPct: number;
  bottomPct: number;
  topBlocks: string[];
  bottomBlocks: string[];
  mixedBlocks: string[];
}

export interface MacroPriorSummary {
  used: boolean;
  status: string;
  latencyMs?: number;
  inpaintedPinnedBlocks: string[];
  styleChosen: 'macro_prior' | 'compact_flow';
  alternatives?: Array<{
    style: 'macro_prior' | 'compact_flow';
    ok: boolean;
    collisions: number;
    boardViolations: number;
    wirelengthMm: number;
    crossings: number;
    totalCost: number;
  }>;
}

export interface BlockMacroPackResult {
  ok: boolean;
  placedBlocks: PlacedModuleBlock[];
  metrics: {
    interBlockCollisions: number;
    boardViolations: number;
    totalWirelengthMm: number;
    crossingCount: number;
    realBlocksAreaMm2: number;
    aabbBlocksAreaMm2: number;
    /** Area saved by non-rectangular interlocking vs naive AABB areas (%). */
    nonRectCompactnessPct: number;
    boardAreaMm2: number;
    boardUtilizationPct: number;
    recommendedBoardMm?: { width: number; height: number };
  };
  asciiMap: string;
  legend: Array<{ symbol: string; blockId: string; rot: number; fillRatio: number; aabbMm: string }>;
  displacements: BlockDisplacementInfo[];
  collisionPairs: BlockCollisionPairInfo[];
  boardViolationBlocks: BlockBoardViolationInfo[];
  sideUtilization: BlockSideUtilization;
  patch: PcbPatch;
  inheritedCopper?: InheritedCopperSummary;
  warnings: string[];
  macroPrior?: MacroPriorSummary;
  boardInfo?: {
    boardBoundsNm: BoundsNm;
    boardPolygonNm?: ReadonlyArray<PointNm>;
    boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>;
    staticObstacles: BlockRectMm[];
  };
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r4 = (n: number) => Math.round(n * 10000) / 10000;
const UNPINNED_EDGE_OVERHANG_MM = 1.5;

interface MutableBlockState {
  block: ModuleBlock;
  variant: ModuleBlockVariant;
  seedX: number;
  seedY: number;
  seedRot: BlockRotationDeg;
  x: number;
  y: number;
  rot: BlockRotationDeg;
  pinned: boolean;
}

function buildPinnedBlockIdSet(pinnedBlockIds?: ReadonlyArray<string>): Set<string> {
  const set = new Set<string>();
  for (const id of pinnedBlockIds ?? []) {
    const k = String(id ?? '').trim().toLowerCase();
    if (k) set.add(k);
  }
  return set;
}

function resolveOverhangOpts(
  rects: ReadonlyArray<BlockRectMm>,
  pinned: boolean,
): { allowPinnedOverhangMm: number } | undefined {
  if (pinned) return { allowPinnedOverhangMm: MAX_EDGE_OVERHANG_MM };
  if (rects.some((rc) => Boolean(rc.allowEdgeOverhang))) {
    return { allowPinnedOverhangMm: UNPINNED_EDGE_OVERHANG_MM };
  }
  return undefined;
}

function estimateBlockPoseFromScene(
  scene: Scene,
  variant: ModuleBlockVariant,
  fallbackX: number,
  fallbackY: number,
): { xMm: number; yMm: number; rot: BlockRotationDeg } {
  const partByKey = new Map<string, Body>();
  for (const p of scene.parts) {
    partByKey.set(normalizeRefKey(p.ref), p);
  }
  const matched: Array<{ body: Body; rel: ModuleBlockVariant['partsRel'][number] }> = [];
  for (const rel of variant.partsRel) {
    const body = partByKey.get(normalizeRefKey(rel.ref));
    if (body) matched.push({ body, rel });
  }
  if (matched.length === 0) {
    return { xMm: r4(fallbackX), yMm: r4(fallbackY), rot: 0 };
  }
  const rotVotes: Record<BlockRotationDeg, number> = { 0: 0, 90: 0, 180: 0, 270: 0 };
  for (const { body, rel } of matched) {
    const rawDelta =
      (((normalizeAngleDeg(body.rotation) - normalizeAngleDeg(rel.rotationDeg)) % 360) + 360) %
      360;
    const snapped = ((Math.round(rawDelta / 90) * 90) % 360 + 360) % 360;
    const d = (snapped === 90 || snapped === 180 || snapped === 270 ? snapped : 0) as BlockRotationDeg;
    rotVotes[d] += 1;
  }
  let bestRot: BlockRotationDeg = 0;
  let bestCount = -1;
  for (const cand of [0, 90, 180, 270] as const) {
    if (rotVotes[cand] > bestCount) {
      bestCount = rotVotes[cand];
      bestRot = cand;
    }
  }
  let sumX = 0;
  let sumY = 0;
  for (const { body, rel } of matched) {
    let rx = rel.xMm;
    let ry = rel.yMm;
    if (bestRot === 90) {
      rx = -rel.yMm;
      ry = rel.xMm;
    } else if (bestRot === 180) {
      rx = -rel.xMm;
      ry = -rel.yMm;
    } else if (bestRot === 270) {
      rx = rel.yMm;
      ry = -rel.xMm;
    }
    sumX += body.xNm / 1e6 - rx;
    sumY += body.yNm / 1e6 - ry;
  }
  return {
    xMm: r4(sumX / matched.length),
    yMm: r4(sumY / matched.length),
    rot: bestRot,
  };
}

function resolvePinnedBlockPose(
  scene: Scene,
  block: ModuleBlock,
  variant: ModuleBlockVariant,
  opts: BlockMacroPackOptions,
  pinnedIdSet: ReadonlySet<string>,
  fallbackX: number,
  fallbackY: number,
): { xMm: number; yMm: number; rot: BlockRotationDeg } | null {
  const isPinnedByOpt = pinnedIdSet.has(block.blockId.trim().toLowerCase());
  if (!block.pinnedWorldPosMm && !isPinnedByOpt) return null;
  const seedOrigin = opts.seedOriginsMm?.[block.blockId];
  const seedRot = opts.seedRotationsDeg?.[block.blockId];
  if (isPinnedByOpt && seedOrigin) {
    return {
      xMm: r4(seedOrigin.xMm),
      yMm: r4(seedOrigin.yMm),
      rot: seedRot ?? block.pinnedWorldPosMm?.rotationDeg ?? 0,
    };
  }
  if (block.pinnedWorldPosMm) {
    return {
      xMm: r4(block.pinnedWorldPosMm.xMm),
      yMm: r4(block.pinnedWorldPosMm.yMm),
      rot: seedRot ?? block.pinnedWorldPosMm.rotationDeg ?? 0,
    };
  }
  const est = estimateBlockPoseFromScene(scene, variant, fallbackX, fallbackY);
  return {
    xMm: est.xMm,
    yMm: est.yMm,
    rot: seedRot ?? est.rot,
  };
}

function classifyCollisionLayer(
  rectsA: ReadonlyArray<BlockRectMm>,
  rectsB: ReadonlyArray<BlockRectMm>,
  gapMm: number,
): 'top' | 'bottom' | 'both' {
  const topA = rectsA.filter((rc) => (rc.layer ?? 3) !== 2);
  const topB = rectsB.filter((rc) => (rc.layer ?? 3) !== 2);
  const botA = rectsA.filter((rc) => (rc.layer ?? 3) !== 1);
  const botB = rectsB.filter((rc) => (rc.layer ?? 3) !== 1);
  const hitsTop =
    topA.length > 0 &&
    topB.length > 0 &&
    computeNonRectPairOverlapMtv(topA, computeAabbMm(topA), topB, computeAabbMm(topB), gapMm, {
      layerAware: false,
    }).colliding;
  const hitsBottom =
    botA.length > 0 &&
    botB.length > 0 &&
    computeNonRectPairOverlapMtv(botA, computeAabbMm(botA), botB, computeAabbMm(botB), gapMm, {
      layerAware: false,
    }).colliding;
  if (hitsTop && hitsBottom) return 'both';
  if (hitsBottom) return 'bottom';
  return 'top';
}

interface InterBlockLink {
  aIdx: number;
  bIdx: number;
  net: string;
  weight: number;
}

function linkWeightForSignal(signalClass?: string, priority?: string): number {
  let w = 1.0;
  if (priority === 'critical') w *= 3.0;
  else if (priority === 'high') w *= 2.0;
  if (signalClass === 'clock' || signalClass === 'diff_pair' || signalClass === 'rf') w *= 2.0;
  else if (signalClass === 'analog_sensitive' || signalClass === 'power_rail') w *= 1.5;
  return w;
}

function oppositeSide(side: CardinalSide): CardinalSide {
  if (side === 'N') return 'S';
  if (side === 'S') return 'N';
  if (side === 'E') return 'W';
  return 'E';
}

function segmentsCross2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const ccw = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (ry - py) * (qx - px) > (qy - py) * (rx - px);
  return (
    ccw(ax, ay, cx, cy, dx, dy) !== ccw(bx, by, cx, cy, dx, dy) &&
    ccw(ax, ay, bx, by, cx, cy) !== ccw(ax, ay, bx, by, dx, dy)
  );
}

function resolveTargetBoard(
  scene: Scene,
  blocks: ReadonlyArray<ModuleBlock>,
  opts: BlockMacroPackOptions,
  warnings?: string[],
): {
  boardBoundsNm: BoundsNm;
  boardPolygonNm?: ReadonlyArray<PointNm>;
  boardHolesNm?: ReadonlyArray<ReadonlyArray<PointNm>>;
  boardAreaMm2: number;
} {
  if (opts.virtualBoardMm) {
    const w = Math.max(10, opts.virtualBoardMm.width);
    const h = Math.max(10, opts.virtualBoardMm.height);
    const ox = opts.virtualBoardMm.originX ?? 0;
    // EasyEDA Pro default top-left origin is (0, 0) extending into -Y (y ∈ [-h, 0]).
    let oy = opts.virtualBoardMm.originY ?? -h;
    if (opts.virtualBoardMm.originY === 0 && opts.seedOriginsMm) {
      const seedYs = Object.values(opts.seedOriginsMm)
        .map((s) => s?.yMm)
        .filter((y): y is number => typeof y === 'number' && Number.isFinite(y));
      if (seedYs.length > 0 && seedYs.every((y) => y < 0 && y >= -h)) {
        oy = -h;
        warnings?.push(
          `检测到 seed_origins_mm 均位于 -Y 象限（嘉立创顶左原点惯例），已自动将 virtual_board_mm.originY 从 0 对齐至 ${oy}（y∈[${oy}, 0]）。`,
        );
      }
    }
    const minXNm = Math.round(ox * 1e6);
    const minYNm = Math.round(oy * 1e6);
    const maxXNm = Math.round((ox + w) * 1e6);
    const maxYNm = Math.round((oy + h) * 1e6);
    return {
      boardBoundsNm: { minXNm, minYNm, maxXNm, maxYNm },
      boardPolygonNm: [
        { xNm: minXNm, yNm: minYNm },
        { xNm: maxXNm, yNm: minYNm },
        { xNm: maxXNm, yNm: maxYNm },
        { xNm: minXNm, yNm: maxYNm },
      ],
      boardHolesNm: [],
      boardAreaMm2: r3(w * h),
    };
  }

  const bw = (scene.board.maxXNm - scene.board.minXNm) / 1e6;
  const bh = (scene.board.maxYNm - scene.board.minYNm) / 1e6;
  if (bw >= 5 && bh >= 5) {
    return {
      boardBoundsNm: scene.board,
      boardPolygonNm: scene.boardPolygon,
      boardHolesNm: scene.boardHoles,
      boardAreaMm2: scene.boardAreaMm2 ?? r3(bw * bh),
    };
  }

  // Auto-size virtual board from actual real block areas if live board outline does not exist yet
  const totalRealArea = blocks.reduce((acc, blk) => {
    const v = blk.variants.find((x) => x.variantId === blk.activeVariantId) ?? blk.variants[0];
    return acc + (v?.realAreaMm2 ?? 20);
  }, 0);
  const side = Math.max(30, Math.ceil(Math.sqrt(totalRealArea * 2.2) / 5) * 5);
  const w = Math.round(side * 1.25);
  const h = Math.round(side * 0.85);
  return {
    boardBoundsNm: { minXNm: 0, minYNm: -h * 1e6, maxXNm: w * 1e6, maxYNm: 0 },
    boardPolygonNm: [
      { xNm: 0, yNm: -h * 1e6 },
      { xNm: w * 1e6, yNm: -h * 1e6 },
      { xNm: w * 1e6, yNm: 0 },
      { xNm: 0, yNm: 0 },
    ],
    boardHolesNm: [],
    boardAreaMm2: w * h,
  };
}

function buildInterBlockLinks(states: ReadonlyArray<MutableBlockState>): InterBlockLink[] {
  const netToBlocks = new Map<string, Array<{ idx: number; weight: number }>>();
  for (let i = 0; i < states.length; i++) {
    const seen = new Set<string>();
    for (const port of states[i].variant.ports) {
      if (!port.net || seen.has(port.net)) continue;
      seen.add(port.net);
      const w = linkWeightForSignal(port.signalClass, port.priority);
      const list = netToBlocks.get(port.net) ?? [];
      list.push({ idx: i, weight: w });
      netToBlocks.set(port.net, list);
    }
  }
  const links: InterBlockLink[] = [];
  for (const [net, list] of netToBlocks) {
    if (list.length < 2 || list.length > 16) continue;
    const normFactor = 1 / Math.max(1, list.length - 1);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        links.push({
          aIdx: list[i].idx,
          bIdx: list[j].idx,
          net,
          weight: Math.max(list[i].weight, list[j].weight) * normFactor,
        });
      }
    }
  }
  return links;
}

function evaluatePlacedLayout(
  placed: ReadonlyArray<PlacedModuleBlock>,
  links: ReadonlyArray<InterBlockLink>,
  boardBoundsNm: BoundsNm,
  boardPolygonNm: ReadonlyArray<PointNm> | undefined,
  boardHolesNm: ReadonlyArray<ReadonlyArray<PointNm>> | undefined,
  gapMm: number,
  edgeClearanceMm: number,
  staticObstacles: { rects: ReadonlyArray<BlockRectMm>; aabb: BlockAabbMm } | null = null,
): {
  interBlockCollisions: number;
  overlapAreaMm2: number;
  boardViolations: number;
  totalWirelengthMm: number;
  crossingCount: number;
  facingBonus: number;
  edgePenalty: number;
  totalCost: number;
} {
  let interBlockCollisions = 0;
  let overlapAreaMm2 = 0;
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const ov = computeNonRectPairOverlapMtv(
        placed[i].collisionRects,
        placed[i].aabb,
        placed[j].collisionRects,
        placed[j].aabb,
        gapMm,
        { layerAware: true },
      );
      if (ov.colliding) {
        interBlockCollisions += ov.collidingPairs;
        overlapAreaMm2 += ov.overlapAreaMm2;
      }
    }
    if (staticObstacles && staticObstacles.rects.length > 0) {
      const ovObs = computeNonRectPairOverlapMtv(
        placed[i].collisionRects,
        placed[i].aabb,
        staticObstacles.rects,
        staticObstacles.aabb,
        gapMm,
        { layerAware: true },
      );
      if (ovObs.colliding) {
        interBlockCollisions += ovObs.collidingPairs;
        overlapAreaMm2 += ovObs.overlapAreaMm2;
      }
    }
  }

  let boardViolations = 0;
  let edgePenalty = 0;
  const bMinX = (boardBoundsNm.minXNm / 1e6) + edgeClearanceMm;
  const bMaxX = (boardBoundsNm.maxXNm / 1e6) - edgeClearanceMm;
  const bMinY = (boardBoundsNm.minYNm / 1e6) + edgeClearanceMm;
  const bMaxY = (boardBoundsNm.maxYNm / 1e6) - edgeClearanceMm;

  for (const pb of placed) {
    const chk = checkNonRectInsideBoard(
      pb.collisionRects,
      boardBoundsNm,
      boardPolygonNm,
      boardHolesNm,
      edgeClearanceMm,
      resolveOverhangOpts(pb.collisionRects, pb.pinned),
    );
    boardViolations += chk.violatingRectCount;
    if (pb.edgePreference === 'W') edgePenalty += Math.max(0, pb.aabb.minX - bMinX);
    else if (pb.edgePreference === 'E') edgePenalty += Math.max(0, bMaxX - pb.aabb.maxX);
    else if (pb.edgePreference === 'S') edgePenalty += Math.max(0, pb.aabb.minY - bMinY);
    else if (pb.edgePreference === 'N') edgePenalty += Math.max(0, bMaxY - pb.aabb.maxY);
  }

  // Port-to-port weighted Manhattan HPWL, facing alignment, and crossings
  let totalWirelengthMm = 0;
  let facingBonus = 0;
  const segs: Array<{ ax: number; ay: number; bx: number; by: number; a: number; b: number }> = [];
  for (const lk of links) {
    const pa = placed[lk.aIdx].ports.find((p) => p.net === lk.net);
    const pb = placed[lk.bIdx].ports.find((p) => p.net === lk.net);
    if (!pa || !pb) continue;
    const dist = Math.abs(pa.worldXMm - pb.worldXMm) + Math.abs(pa.worldYMm - pb.worldYMm);
    totalWirelengthMm += dist * lk.weight;
    if (pa.side === oppositeSide(pb.side)) facingBonus += 2.0 * lk.weight;
    segs.push({
      ax: pa.worldXMm,
      ay: pa.worldYMm,
      bx: pb.worldXMm,
      by: pb.worldYMm,
      a: lk.aIdx,
      b: lk.bIdx,
    });
  }

  let crossingCount = 0;
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s1 = segs[i];
      const s2 = segs[j];
      if (s1.a === s2.a || s1.a === s2.b || s1.b === s2.a || s1.b === s2.b) continue;
      if (segmentsCross2d(s1.ax, s1.ay, s1.bx, s1.by, s2.ax, s2.ay, s2.bx, s2.by)) {
        crossingCount++;
      }
    }
  }

  const totalCost =
    interBlockCollisions * 5000 +
    overlapAreaMm2 * 400 +
    boardViolations * 8000 +
    totalWirelengthMm +
    crossingCount * 12 +
    edgePenalty * 4 -
    facingBonus;

  return {
    interBlockCollisions,
    overlapAreaMm2: r3(overlapAreaMm2),
    boardViolations,
    totalWirelengthMm: r3(totalWirelengthMm),
    crossingCount,
    facingBonus: r3(facingBonus),
    edgePenalty: r3(edgePenalty),
    totalCost: r3(totalCost),
  };
}

/**
 * Pack non-rectangular `ModuleBlock[]` into the target PCB board outline using exact
 * compound sub-rect Tetris interlocking (`collisionRects[]`), rotation/variant search,
 * port alignment, and edge/hole constraints.
 */
export function packNonRectModuleBlocks(
  scene: Scene,
  blocks: ReadonlyArray<ModuleBlock>,
  opts: BlockMacroPackOptions = {},
): BlockMacroPackResult {
  if (blocks.length === 0) {
    throw new Error('packNonRectModuleBlocks 需要至少 1 个 ModuleBlock');
  }

  const gapMm = Math.max(0.2, opts.interBlockGapMm ?? 1.0);
  const edgeClearanceMm = Math.max(0.2, opts.edgeClearanceMm ?? EDGE / 1e6);
  const allowRotation = opts.allowRotation !== false;
  const allowVariantSwitch = opts.allowVariantSwitch === true;
  const legalizeOnly = opts.legalizeOnly === true;
  const steps = Math.max(15, Math.min(120, Math.round(opts.steps ?? 45)));
  const warnings: string[] = [];

  const board = resolveTargetBoard(scene, blocks, opts, warnings);
  const bMinX = board.boardBoundsNm.minXNm / 1e6;
  const bMinY = board.boardBoundsNm.minYNm / 1e6;
  const bMaxX = board.boardBoundsNm.maxXNm / 1e6;
  const bMaxY = board.boardBoundsNm.maxYNm / 1e6;
  const bCx = (bMinX + bMaxX) * 0.5;
  const bCy = (bMinY + bMaxY) * 0.5;
  const bW = Math.max(5, bMaxX - bMinX);
  const bH = Math.max(5, bMaxY - bMinY);

  const pinnedIdSet = buildPinnedBlockIdSet(opts.pinnedBlockIds);

  // Initialize mutable block states (preferring pinned poses, edge preferences & seed origins)
  const states: MutableBlockState[] = blocks.map((block, idx) => {
    const variant =
      block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
    if (!variant) throw new Error(`ModuleBlock ${block.blockId} 缺少有效 variant`);
    const pinnedPose = resolvePinnedBlockPose(scene, block, variant, opts, pinnedIdSet, bCx, bCy);
    if (pinnedPose) {
      return {
        block,
        variant,
        seedX: pinnedPose.xMm,
        seedY: pinnedPose.yMm,
        seedRot: pinnedPose.rot,
        x: pinnedPose.xMm,
        y: pinnedPose.yMm,
        rot: pinnedPose.rot,
        pinned: true,
      };
    }

    const seed = opts.seedOriginsMm?.[block.blockId];
    let x = seed?.xMm ?? bCx;
    let y = seed?.yMm ?? bCy;
    if (!seed) {
      // Spread initial anchors cleanly inside the board based on edgePreference or golden-angle grid
      if (block.edgePreference === 'W') {
        x = bMinX + edgeClearanceMm + variant.aabb.width * 0.5 + 0.5;
        y = bMinY + ((idx + 1) / (blocks.length + 1)) * bH;
      } else if (block.edgePreference === 'E') {
        x = bMaxX - edgeClearanceMm - variant.aabb.width * 0.5 - 0.5;
        y = bMinY + ((idx + 1) / (blocks.length + 1)) * bH;
      } else if (block.edgePreference === 'S') {
        x = bMinX + ((idx + 1) / (blocks.length + 1)) * bW;
        y = bMinY + edgeClearanceMm + variant.aabb.height * 0.5 + 0.5;
      } else if (block.edgePreference === 'N') {
        x = bMinX + ((idx + 1) / (blocks.length + 1)) * bW;
        y = bMaxY - edgeClearanceMm - variant.aabb.height * 0.5 - 0.5;
      } else {
        const cols = Math.max(1, Math.ceil(Math.sqrt(blocks.length)));
        const rows = Math.max(1, Math.ceil(blocks.length / cols));
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        x = bMinX + ((col + 0.5) / cols) * bW;
        y = bMaxY - ((row + 0.5) / rows) * bH;
      }
    }
    const seedRot = allowRotation ? (opts.seedRotationsDeg?.[block.blockId] ?? 0) : 0;
    const initX = r4(x);
    const initY = r4(y);
    return {
      block,
      variant,
      seedX: initX,
      seedY: initY,
      seedRot,
      x: initX,
      y: initY,
      rot: seedRot,
      pinned: false,
    };
  });

  const links = buildInterBlockLinks(states);

  // Build static obstacle rects for all active scene.parts NOT owned by any block (e.g. locked connectors!)
  // Uses exact mixed SMD+THT layered collision splitting so Top USB-C static obstacles don't falsely block Bottom!
  const ownedRefs = new Set<string>();
  for (const blk of blocks) {
    for (const r of blk.refs) ownedRefs.add(normalizeRefKey(r));
  }
  const staticObstacleRects: BlockRectMm[] = [];
  for (const p of scene.parts) {
    if (p.addIntoBom === false) continue;
    if (ownedRefs.has(normalizeRefKey(p.ref))) continue;
    const minX = p.bounds.minXNm / 1e6;
    const minY = p.bounds.minYNm / 1e6;
    const maxX = p.bounds.maxXNm / 1e6;
    const maxY = p.bounds.maxYNm / 1e6;
    // Only consider parts actually inside/overlapping the board envelope as board obstacles
    if (maxX < bMinX || minX > bMaxX || maxY < bMinY || minY > bMaxY) continue;
    staticObstacleRects.push(
      ...buildPartCollisionRectsMm(
        p,
        p.xNm / 1e6,
        p.yNm / 1e6,
        normalizeAngleDeg(p.rotation),
        p.layer === 2 ? 2 : 1,
      ),
    );
  }
  const staticObstacles =
    staticObstacleRects.length > 0
      ? { rects: staticObstacleRects, aabb: computeAabbMm(staticObstacleRects) }
      : null;

  // Precompute hole centroids so hole-colliding blocks push AWAY from holes instead of into center!
  const holeCentroidsMm: Array<{ x: number; y: number }> = (board.boardHolesNm ?? [])
    .filter((h) => h.length >= 3)
    .map((h) => ({
      x: h.reduce((s, p) => s + p.xNm / 1e6, 0) / h.length,
      y: h.reduce((s, p) => s + p.yNm / 1e6, 0) / h.length,
    }));

  const materializeOne = (st: MutableBlockState): PlacedModuleBlock => ({
    ...transformBlockVariant(st.block, st.variant, st.x, st.y, st.rot),
    pinned: st.pinned,
  });
  const materialize = () => states.map(materializeOne);

  const projectInsideBoard = (st: MutableBlockState) => {
    if (st.pinned) return;
    for (let subIter = 0; subIter < 24; subIter++) {
      const placed = materializeOne(st);
      const overhangOpts = resolveOverhangOpts(placed.collisionRects, st.pinned);
      const chk = checkNonRectInsideBoard(
        placed.collisionRects,
        board.boardBoundsNm,
        board.boardPolygonNm,
        board.boardHolesNm,
        edgeClearanceMm,
        overhangOpts,
      );
      if (chk.inside) return;

      if (Math.abs(chk.clampDxMm) > 1e-5 || Math.abs(chk.clampDyMm) > 1e-5) {
        st.x = r4(st.x + chk.clampDxMm);
        st.y = r4(st.y + chk.clampDyMm);
        continue;
      }

      // Check whether violation is caused purely by an interior hole vs the outer polygon/circular rim
      const onlyHoleViolated =
        holeCentroidsMm.length > 0 &&
        checkNonRectInsideBoard(
          placed.collisionRects,
          board.boardBoundsNm,
          board.boardPolygonNm,
          [],
          edgeClearanceMm,
          overhangOpts,
        ).inside;

      if (onlyHoleViolated) {
        // Push gently away from nearest hole centroid in bounded 0.5 mm steps
        let nearHole = holeCentroidsMm[0];
        let bestD = Infinity;
        for (const hc of holeCentroidsMm) {
          const d = Math.hypot(st.x - hc.x, st.y - hc.y);
          if (d < bestD) {
            bestD = d;
            nearHole = hc;
          }
        }
        const dx = st.x - nearHole.x;
        const dy = st.y - nearHole.y;
        const len = Math.hypot(dx, dy);
        if (len > 1e-4) {
          st.x = r4(st.x + (dx / len) * 0.5);
          st.y = r4(st.y + (dy / len) * 0.5);
        } else {
          const cdx = bCx - st.x;
          const cdy = bCy - st.y;
          const clen = Math.hypot(cdx, cdy);
          if (clen > 1e-4) {
            st.x = r4(st.x + (cdx / clen) * 0.5);
            st.y = r4(st.y + (cdy / clen) * 0.5);
          } else {
            st.x = r4(st.x + 0.5);
          }
        }
      } else {
        // Outer polygon/circular boundary violation: step along inward radial normal in bounded 0.5 mm increments
        const dx = bCx - st.x;
        const dy = bCy - st.y;
        const len = Math.hypot(dx, dy);
        if (len <= 1e-4) return;
        const radialStep = Math.min(0.5, len);
        st.x = r4(st.x + (dx / len) * radialStep);
        st.y = r4(st.y + (dy / len) * radialStep);
      }
    }
  };

  // Phase A: Either pure minimal-displacement physical legalization (`legalizeOnly`) OR
  // damped analytical interlocking (`compact_flow` fallback when no Macro/Agent poses are given).
  if (legalizeOnly) {
    // 1. Minimally project any out-of-board block inside the outline without touching in-bounds poses
    for (const st of states) {
      projectInsideBoard(st);
    }
    // 2. Pure OBB MTV collision push-apart ONLY (zero spring pull, zero edge drag, zero unsolicited rotation!)
    const maxLegalIters = Math.min(40, Math.max(20, steps));
    for (let iter = 0; iter < maxLegalIters; iter++) {
      let anyOverlap = false;
      const curPlaced = materialize();
      for (let i = 0; i < states.length; i++) {
        if (!states[i].pinned && staticObstacles) {
          const ovObs = computeNonRectPairOverlapMtv(
            curPlaced[i].collisionRects,
            curPlaced[i].aabb,
            staticObstacles.rects,
            staticObstacles.aabb,
            gapMm,
            { layerAware: true },
          );
          if (ovObs.colliding) {
            anyOverlap = true;
            states[i].x = r4(states[i].x + ovObs.mtvXMm);
            states[i].y = r4(states[i].y + ovObs.mtvYMm);
            projectInsideBoard(states[i]);
          }
        }
        for (let j = i + 1; j < states.length; j++) {
          const ov = computeNonRectPairOverlapMtv(
            curPlaced[i].collisionRects,
            curPlaced[i].aabb,
            curPlaced[j].collisionRects,
            curPlaced[j].aabb,
            gapMm,
            { layerAware: true },
          );
          if (!ov.colliding) continue;
          anyOverlap = true;
          const pinA = states[i].pinned;
          const pinB = states[j].pinned;
          if (pinA && pinB) continue;
          const shareA = pinA ? 0 : pinB ? 1.0 : 0.52;
          const shareB = pinB ? 0 : pinA ? 1.0 : 0.52;
          if (!pinA) {
            states[i].x = r4(states[i].x + ov.mtvXMm * shareA);
            states[i].y = r4(states[i].y + ov.mtvYMm * shareA);
            projectInsideBoard(states[i]);
          }
          if (!pinB) {
            states[j].x = r4(states[j].x - ov.mtvXMm * shareB);
            states[j].y = r4(states[j].y - ov.mtvYMm * shareB);
            projectInsideBoard(states[j]);
          }
        }
      }
      if (!anyOverlap) break;
    }
  } else {
  for (let iter = 0; iter < steps; iter++) {
    const t = iter / Math.max(1, steps - 1);
    const stepScale = 0.35 * (1 - 0.75 * t);
    const placed = materialize();

    const fx = new Float64Array(states.length);
    const fy = new Float64Array(states.length);

    // 1. Port-to-port attraction (using real concave/convex boundary port world coordinates!)
    for (const lk of links) {
      const pa = placed[lk.aIdx].ports.find((p) => p.net === lk.net);
      const pb = placed[lk.bIdx].ports.find((p) => p.net === lk.net);
      if (!pa || !pb) continue;
      const dx = pb.worldXMm - pa.worldXMm;
      const dy = pb.worldYMm - pa.worldYMm;
      const dist = Math.hypot(dx, dy) + 1e-3;
      const pull = Math.min(4.0, dist * 0.18) * lk.weight;
      fx[lk.aIdx] += (dx / dist) * pull;
      fy[lk.aIdx] += (dy / dist) * pull;
      fx[lk.bIdx] -= (dx / dist) * pull;
      fy[lk.bIdx] -= (dy / dist) * pull;
    }

    // 2. Soft edge-preference attraction
    for (let i = 0; i < states.length; i++) {
      const st = states[i];
      if (st.pinned || !st.block.edgePreference) continue;
      const pb = placed[i];
      const ep = st.block.edgePreference;
      if (ep === 'W') fx[i] -= Math.min(4.0, Math.max(0, pb.aabb.minX - (bMinX + edgeClearanceMm)));
      else if (ep === 'E') fx[i] += Math.min(4.0, Math.max(0, (bMaxX - edgeClearanceMm) - pb.aabb.maxX));
      else if (ep === 'S') fy[i] -= Math.min(4.0, Math.max(0, pb.aabb.minY - (bMinY + edgeClearanceMm)));
      else if (ep === 'N') fy[i] += Math.min(4.0, Math.max(0, (bMaxY - edgeClearanceMm) - pb.aabb.maxY));
    }

    // 3. Analog / Digital & thermal gentle repulsion
    for (let i = 0; i < states.length; i++) {
      for (let j = i + 1; j < states.length; j++) {
        const da = states[i].block.domain;
        const db = states[j].block.domain;
        const adRepel = (da === 'analog' && (db === 'digital' || db === 'power')) || (db === 'analog' && (da === 'digital' || da === 'power'));
        const heatRepel = (states[i].block.heatWeight ?? 0) > 0.3 && (states[j].block.heatWeight ?? 0) > 0.3;
        if (!adRepel && !heatRepel) continue;
        const dx = states[i].x - states[j].x;
        const dy = states[i].y - states[j].y;
        const dist = Math.hypot(dx, dy) + 1e-3;
        if (dist < 18) {
          const push = (18 - dist) * 0.06;
          fx[i] += (dx / dist) * push;
          fy[i] += (dy / dist) * push;
          fx[j] -= (dx / dist) * push;
          fy[j] -= (dy / dist) * push;
        }
      }
    }

    // Apply soft attraction forces
    for (let i = 0; i < states.length; i++) {
      if (states[i].pinned) continue;
      states[i].x = r4(states[i].x + Math.max(-4, Math.min(4, fx[i] * stepScale)));
      states[i].y = r4(states[i].y + Math.max(-4, Math.min(4, fy[i] * stepScale)));
      projectInsideBoard(states[i]);
    }

    // 4. Exact Non-Rectangular Sub-Rect Interlocking MTV Projection (5 substeps!)
    for (let sub = 0; sub < 5; sub++) {
      let anyOverlap = false;
      const curPlaced = materialize();
      for (let i = 0; i < states.length; i++) {
        if (!states[i].pinned && staticObstacles) {
          const ovObs = computeNonRectPairOverlapMtv(
            curPlaced[i].collisionRects,
            curPlaced[i].aabb,
            staticObstacles.rects,
            staticObstacles.aabb,
            gapMm,
            { layerAware: true },
          );
          if (ovObs.colliding) {
            anyOverlap = true;
            states[i].x = r4(states[i].x + ovObs.mtvXMm);
            states[i].y = r4(states[i].y + ovObs.mtvYMm);
            projectInsideBoard(states[i]);
          }
        }
        for (let j = i + 1; j < states.length; j++) {
          const ov = computeNonRectPairOverlapMtv(
            curPlaced[i].collisionRects,
            curPlaced[i].aabb,
            curPlaced[j].collisionRects,
            curPlaced[j].aabb,
            gapMm,
            { layerAware: true },
          );
          if (!ov.colliding) continue;
          anyOverlap = true;
          const pinA = states[i].pinned;
          const pinB = states[j].pinned;
          if (pinA && pinB) continue;
          const shareA = pinA ? 0 : pinB ? 1.0 : 0.52;
          const shareB = pinB ? 0 : pinA ? 1.0 : 0.52;
          if (!pinA) {
            states[i].x = r4(states[i].x + ov.mtvXMm * shareA);
            states[i].y = r4(states[i].y + ov.mtvYMm * shareA);
            projectInsideBoard(states[i]);
          }
          if (!pinB) {
            states[j].x = r4(states[j].x - ov.mtvXMm * shareB);
            states[j].y = r4(states[j].y - ov.mtvYMm * shareB);
            projectInsideBoard(states[j]);
          }
        }
      }
      if (!anyOverlap) break;
    }

    // 5. Periodic discrete rotation (0/90/180/270°) × variant search for port alignment & Tetris fit!
    if (iter === 6 || iter === 18 || iter === steps - 6) {
      const rots: BlockRotationDeg[] = allowRotation ? [0, 90, 180, 270] : [0];
      for (let i = 0; i < states.length; i++) {
        const st = states[i];
        if (st.pinned) continue;
        const origVar = st.variant;
        const origRot = st.rot;
        const origX = st.x;
        const origY = st.y;
        let bestScore = evaluatePlacedLayout(
          materialize(),
          links,
          board.boardBoundsNm,
          board.boardPolygonNm,
          board.boardHolesNm,
          gapMm,
          edgeClearanceMm,
          staticObstacles,
        ).totalCost;
        let bestVar = origVar;
        let bestRot = origRot;
        let bestX = origX;
        let bestY = origY;

        const candidateVariants = allowVariantSwitch ? st.block.variants : [st.variant];
        for (const v of candidateVariants) {
          for (const rot of rots) {
            if (v.variantId === origVar.variantId && rot === origRot) continue;
            st.variant = v;
            st.rot = rot;
            st.x = origX;
            st.y = origY;
            projectInsideBoard(st);
            const ev = evaluatePlacedLayout(
              materialize(),
              links,
              board.boardBoundsNm,
              board.boardPolygonNm,
              board.boardHolesNm,
              gapMm,
              edgeClearanceMm,
              staticObstacles,
            );
            if (ev.totalCost + 1e-4 < bestScore) {
              bestScore = ev.totalCost;
              bestVar = v;
              bestRot = rot;
              bestX = st.x;
              bestY = st.y;
            }
          }
        }
        st.variant = bestVar;
        st.rot = bestRot;
        st.x = bestX;
        st.y = bestY;
      }
    }
  }
  }

  // Phase B: Final Interlocking Tetris Legalizer — if any pair still collides or hits a hole,
  // sweep fine local grid offsets around the colliding block's target (preserving non-rect interlocking!).
  const tryRepairBlock = (idx: number) => {
    const st = states[idx];
    if (st.pinned) return;
    const rots: BlockRotationDeg[] = allowRotation ? [st.rot, 0, 90, 180, 270] : [st.rot];
    const uniqueRots = [...new Set(rots)];
    const origX = st.x;
    const origY = st.y;
    const origRot = st.rot;
    const origVar = st.variant;
    const others = materialize().filter((_, k) => k !== idx);

    let bestLegal: { x: number; y: number; rot: BlockRotationDeg; variant: ModuleBlockVariant; dist: number } | null = null;
    const stepMm = Math.max(1.0, Math.min(2.5, Math.min(bW, bH) / 24));
    const repairVariants = allowVariantSwitch ? st.block.variants : [st.variant];

    for (const variant of repairVariants) {
      for (const rot of uniqueRots) {
        // Use exact off-center AABB offsets around origin (0, 0) rather than assuming symmetric w/2!
        const probe0 = transformBlockVariant(st.block, variant, 0, 0, rot);
        const overhangOpts = resolveOverhangOpts(probe0.collisionRects, st.pinned);
        const overhangPad = overhangOpts?.allowPinnedOverhangMm ?? 0;
        const xStart = bMinX + (overhangPad > 0 ? -overhangPad : edgeClearanceMm) - probe0.aabb.minX;
        const xEnd = bMaxX - (overhangPad > 0 ? -overhangPad : edgeClearanceMm) - probe0.aabb.maxX;
        const yStart = bMinY + (overhangPad > 0 ? -overhangPad : edgeClearanceMm) - probe0.aabb.minY;
        const yEnd = bMaxY - (overhangPad > 0 ? -overhangPad : edgeClearanceMm) - probe0.aabb.maxY;
        if (xStart > xEnd + 1e-4 || yStart > yEnd + 1e-4) continue;

        const xs: number[] = [];
        for (let gx = xStart; gx < xEnd - 1e-4; gx += stepMm) xs.push(gx);
        xs.push(xEnd);
        const ys: number[] = [];
        for (let gy = yStart; gy < yEnd - 1e-4; gy += stepMm) ys.push(gy);
        ys.push(yEnd);

        for (const gx of xs) {
          for (const gy of ys) {
            const cand = transformBlockVariant(st.block, variant, gx, gy, rot);
            const inB = checkNonRectInsideBoard(
              cand.collisionRects,
              board.boardBoundsNm,
              board.boardPolygonNm,
              board.boardHolesNm,
              edgeClearanceMm,
              overhangOpts,
            );
            if (!inB.inside) continue;
            let collides = false;
            if (
              staticObstacles &&
              computeNonRectPairOverlapMtv(
                cand.collisionRects,
                cand.aabb,
                staticObstacles.rects,
                staticObstacles.aabb,
                gapMm,
                { layerAware: true },
              ).colliding
            ) {
              collides = true;
            }
            for (const o of others) {
              if (collides) break;
              if (
                computeNonRectPairOverlapMtv(
                  cand.collisionRects,
                  cand.aabb,
                  o.collisionRects,
                  o.aabb,
                  gapMm,
                  { layerAware: true },
                ).colliding
              ) {
                collides = true;
                break;
              }
            }
            if (collides) continue;
            const dist = Math.hypot(gx - origX, gy - origY) + (rot === origRot ? 0 : 1.5);
            if (!bestLegal || dist < bestLegal.dist) {
              bestLegal = { x: r4(gx), y: r4(gy), rot, variant, dist };
            }
          }
        }
      }
    }

    if (bestLegal) {
      st.x = bestLegal.x;
      st.y = bestLegal.y;
      st.rot = bestLegal.rot;
      st.variant = bestLegal.variant;
    } else {
      st.x = origX;
      st.y = origY;
      st.rot = origRot;
      st.variant = origVar;
    }
  };

  let finalPlaced = materialize();
  let evalRes = evaluatePlacedLayout(
    finalPlaced,
    links,
    board.boardBoundsNm,
    board.boardPolygonNm,
    board.boardHolesNm,
    gapMm,
    edgeClearanceMm,
    staticObstacles,
  );
  if (evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0) {
    for (let i = 0; i < states.length; i++) {
      const pb = finalPlaced[i];
      const badBoard = !checkNonRectInsideBoard(
        pb.collisionRects,
        board.boardBoundsNm,
        board.boardPolygonNm,
        board.boardHolesNm,
        edgeClearanceMm,
        resolveOverhangOpts(pb.collisionRects, pb.pinned),
      ).inside;
      const badStatic =
        staticObstacles !== null &&
        computeNonRectPairOverlapMtv(
          pb.collisionRects,
          pb.aabb,
          staticObstacles.rects,
          staticObstacles.aabb,
          gapMm,
          { layerAware: true },
        ).colliding;
      const badPair = finalPlaced.some(
        (other, j) =>
          j !== i &&
          computeNonRectPairOverlapMtv(
            pb.collisionRects,
            pb.aabb,
            other.collisionRects,
            other.aabb,
            gapMm,
            { layerAware: true },
          ).colliding,
      );
      if (badBoard || badStatic || badPair) {
        tryRepairBlock(i);
        finalPlaced = materialize();
      }
    }
    evalRes = evaluatePlacedLayout(
      finalPlaced,
      links,
      board.boardBoundsNm,
      board.boardPolygonNm,
      board.boardHolesNm,
      gapMm,
      edgeClearanceMm,
      staticObstacles,
    );
  }

  // Round final unpinned coordinates cleanly to 0.05 mm grid
  for (const st of states) {
    if (st.pinned) continue;
    const rx = Math.round(st.x * 20) / 20;
    const ry = Math.round(st.y * 20) / 20;
    const prevX = st.x;
    const prevY = st.y;
    st.x = rx;
    st.y = ry;
    const snapped = materialize();
    const snapEval = evaluatePlacedLayout(
      snapped,
      links,
      board.boardBoundsNm,
      board.boardPolygonNm,
      board.boardHolesNm,
      gapMm,
      edgeClearanceMm,
      staticObstacles,
    );
    if (
      snapEval.interBlockCollisions > evalRes.interBlockCollisions ||
      snapEval.boardViolations > evalRes.boardViolations
    ) {
      st.x = prevX;
      st.y = prevY;
    } else {
      evalRes = snapEval;
      finalPlaced = snapped;
    }
  }

  const realBlocksAreaMm2 = r3(finalPlaced.reduce((s, p) => s + p.realAreaMm2, 0));
  const aabbBlocksAreaMm2 = r3(
    finalPlaced.reduce((s, p) => s + p.aabb.width * p.aabb.height, 0),
  );
  const nonRectCompactnessPct =
    aabbBlocksAreaMm2 > 1e-3
      ? r3(Math.max(0, (1 - realBlocksAreaMm2 / aabbBlocksAreaMm2) * 100))
      : 0;
  const boardUtilizationPct =
    board.boardAreaMm2 > 1e-3 ? r3((realBlocksAreaMm2 / board.boardAreaMm2) * 100) : 0;

  if (evalRes.interBlockCollisions > 0) {
    warnings.push(
      `仍有 ${evalRes.interBlockCollisions} 处拼块子矩形碰撞：建议放宽板框或对冲突块调用 reshape 换长宽变体`,
    );
  }
  if (evalRes.boardViolations > 0) {
    warnings.push(
      `仍有 ${evalRes.boardViolations} 个子矩形超出板框/侵入挖槽：建议增大板框尺寸或调整边界块`,
    );
  }

  // Also recommend tight board envelope from real packed blocks
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const pb of finalPlaced) {
    if (pb.aabb.minX < minX) minX = pb.aabb.minX;
    if (pb.aabb.minY < minY) minY = pb.aabb.minY;
    if (pb.aabb.maxX > maxX) maxX = pb.aabb.maxX;
    if (pb.aabb.maxY > maxY) maxY = pb.aabb.maxY;
  }
  const recommendedBoardMm =
    Number.isFinite(minX) && Number.isFinite(maxX)
      ? {
          width: Math.max(15, Math.ceil((maxX - minX + edgeClearanceMm * 2 + 4) / 5) * 5),
          height: Math.max(15, Math.ceil((maxY - minY + edgeClearanceMm * 2 + 4) / 5) * 5),
        }
      : undefined;

  const includeLocalCopper = opts.includeLocalCopper !== false;
  let effectivePlaced = finalPlaced;
  let inheritedCopper: InheritedCopperSummary | undefined;
  if (includeLocalCopper) {
    const hasAnyLocalCopper = finalPlaced.some(
      (pb) => pb.localTracksWorld.length > 0 || pb.localViasWorld.length > 0,
    );
    if (hasAnyLocalCopper) {
      const filtered = filterSafeInheritedCopper({
        scene,
        placedBlocks: finalPlaced,
        boardBoundsNm: board.boardBoundsNm,
        boardPolygonNm: board.boardPolygonNm,
        boardHolesNm: board.boardHolesNm,
        edgeClearanceMm,
        resolveNetClearanceMm: opts.constraints
          ? (net) =>
              resolveNetRoutingRule(net, {
                constraints: opts.constraints,
                defaultClearanceMm: 0.135,
              }).clearanceMm
          : undefined,
        enforceBoardContainment: !opts.virtualBoardMm,
      });
      effectivePlaced = filtered.placedBlocks;
      inheritedCopper = filtered.summary;
      for (const drop of filtered.summary.droppedNets) {
        warnings.push(
          `块 ${drop.blockId} 网络 ${drop.net} 块内预布线因全板避让校验未通过已自动降级为 Stage 3 补线：${drop.reason}`,
        );
      }
    } else {
      inheritedCopper = {
        enabled: true,
        inheritedNets: [],
        droppedNets: [],
        totalTrackSegments: 0,
        totalVias: 0,
      };
    }
  } else {
    inheritedCopper = {
      enabled: false,
      inheritedNets: [],
      droppedNets: [],
      totalTrackSegments: 0,
      totalVias: 0,
    };
  }

  const { ascii, legend } = renderNonRectBlocksAscii({
    boardBoundsNm: board.boardBoundsNm,
    boardPolygonNm: board.boardPolygonNm,
    boardHolesNm: board.boardHolesNm,
    placedBlocks: effectivePlaced,
  });

  // Compute exact per-block displacements, collision pairs, board violations & side utilization
  const displacements: BlockDisplacementInfo[] = states.map((st) => {
    const dxMm = r4(st.x - st.seedX);
    const dyMm = r4(st.y - st.seedY);
    return {
      blockId: st.block.blockId,
      seedXMm: r4(st.seedX),
      seedYMm: r4(st.seedY),
      finalXMm: r4(st.x),
      finalYMm: r4(st.y),
      dxMm,
      dyMm,
      distMm: r4(Math.hypot(dxMm, dyMm)),
      pinned: st.pinned,
    };
  });

  const collisionPairs: BlockCollisionPairInfo[] = [];
  for (let i = 0; i < effectivePlaced.length; i++) {
    const a = effectivePlaced[i];
    for (let j = i + 1; j < effectivePlaced.length; j++) {
      const b = effectivePlaced[j];
      const ov = computeNonRectPairOverlapMtv(
        a.collisionRects,
        a.aabb,
        b.collisionRects,
        b.aabb,
        gapMm,
        { layerAware: true },
      );
      if (ov.colliding) {
        collisionPairs.push({
          blockA: a.blockId,
          blockB: b.blockId,
          layer: classifyCollisionLayer(a.collisionRects, b.collisionRects, gapMm),
          overlapAreaMm2: ov.overlapAreaMm2,
          mtvXMm: ov.mtvXMm,
          mtvYMm: ov.mtvYMm,
        });
      }
    }
    if (staticObstacles && staticObstacles.rects.length > 0) {
      const ovObs = computeNonRectPairOverlapMtv(
        a.collisionRects,
        a.aabb,
        staticObstacles.rects,
        staticObstacles.aabb,
        gapMm,
        { layerAware: true },
      );
      if (ovObs.colliding) {
        collisionPairs.push({
          blockA: a.blockId,
          blockB: '__static__',
          layer: classifyCollisionLayer(a.collisionRects, staticObstacles.rects, gapMm),
          overlapAreaMm2: ovObs.overlapAreaMm2,
          mtvXMm: ovObs.mtvXMm,
          mtvYMm: ovObs.mtvYMm,
        });
      }
    }
  }

  const boardViolationBlocks: BlockBoardViolationInfo[] = [];
  for (const pb of effectivePlaced) {
    const chk = checkNonRectInsideBoard(
      pb.collisionRects,
      board.boardBoundsNm,
      board.boardPolygonNm,
      board.boardHolesNm,
      edgeClearanceMm,
      resolveOverhangOpts(pb.collisionRects, pb.pinned),
    );
    if (!chk.inside) {
      boardViolationBlocks.push({
        blockId: pb.blockId,
        violatingRectCount: chk.violatingRectCount,
        clampDxMm: chk.clampDxMm,
        clampDyMm: chk.clampDyMm,
      });
    }
  }

  const topBlocks: string[] = [];
  const bottomBlocks: string[] = [];
  const mixedBlocks: string[] = [];
  let topRealAreaMm2 = 0;
  let bottomRealAreaMm2 = 0;
  for (const pb of effectivePlaced) {
    const topRects = pb.collisionRects.filter((rc) => (rc.layer ?? 3) !== 2);
    const botRects = pb.collisionRects.filter((rc) => (rc.layer ?? 3) !== 1);
    topRealAreaMm2 += computeRectsUnionAreaMm2(topRects);
    bottomRealAreaMm2 += computeRectsUnionAreaMm2(botRects);

    const hasTopPart =
      pb.partsWorld.length > 0
        ? pb.partsWorld.some((p) => p.layer === 1)
        : topRects.some((rc) => rc.kind !== 'hole');
    const hasBotPart =
      pb.partsWorld.length > 0
        ? pb.partsWorld.some((p) => p.layer === 2)
        : botRects.some((rc) => rc.kind !== 'hole');
    if (hasTopPart && hasBotPart) mixedBlocks.push(pb.blockId);
    else if (hasBotPart) bottomBlocks.push(pb.blockId);
    else topBlocks.push(pb.blockId);
  }
  topRealAreaMm2 = r3(topRealAreaMm2);
  bottomRealAreaMm2 = r3(bottomRealAreaMm2);
  const sideUtilization: BlockSideUtilization = {
    topRealAreaMm2,
    bottomRealAreaMm2,
    topPct: board.boardAreaMm2 > 1e-3 ? r3((topRealAreaMm2 / board.boardAreaMm2) * 100) : 0,
    bottomPct: board.boardAreaMm2 > 1e-3 ? r3((bottomRealAreaMm2 / board.boardAreaMm2) * 100) : 0,
    topBlocks,
    bottomBlocks,
    mixedBlocks,
  };

  const patch = compilePlacedBlocksToPcbPatch(effectivePlaced, {
    label: `block-pack-${effectivePlaced.length}`,
    includeLocalCopper,
  });
  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  if (sceneHasPours && ((patch.addTracks?.length ?? 0) > 0 || (patch.addVias?.length ?? 0) > 0)) {
    patch.rebuildCopper = true;
  }

  return {
    ok: evalRes.interBlockCollisions === 0 && evalRes.boardViolations === 0,
    placedBlocks: effectivePlaced,
    metrics: {
      interBlockCollisions: evalRes.interBlockCollisions,
      boardViolations: evalRes.boardViolations,
      totalWirelengthMm: evalRes.totalWirelengthMm,
      crossingCount: evalRes.crossingCount,
      realBlocksAreaMm2,
      aabbBlocksAreaMm2,
      nonRectCompactnessPct,
      boardAreaMm2: r3(board.boardAreaMm2),
      boardUtilizationPct,
      ...(recommendedBoardMm ? { recommendedBoardMm } : {}),
    },
    asciiMap: ascii,
    legend,
    displacements,
    collisionPairs,
    boardViolationBlocks,
    sideUtilization,
    patch,
    inheritedCopper,
    warnings,
    boardInfo: {
      boardBoundsNm: board.boardBoundsNm,
      boardPolygonNm: board.boardPolygonNm,
      boardHolesNm: board.boardHolesNm,
      staticObstacles: staticObstacleRects,
    },
  };
}

function buildMacroInpaintingScene(
  scene: Scene,
  blocks: ReadonlyArray<ModuleBlock>,
  opts: BlockMacroPackOptions,
): {
  macroScene: Scene;
  moduleMap: Record<string, string>;
  edgePreferences: Record<string, string>;
  pinnedRefs: string[];
  inpaintedPinnedBlocks: string[];
} {
  const board = resolveTargetBoard(scene, blocks, opts);
  const bCx = ((board.boardBoundsNm.minXNm + board.boardBoundsNm.maxXNm) * 0.5) / 1e6;
  const bCy = ((board.boardBoundsNm.minYNm + board.boardBoundsNm.maxYNm) * 0.5) / 1e6;
  const pinnedIdSet = buildPinnedBlockIdSet(opts.pinnedBlockIds);
  const moduleMap: Record<string, string> = {};
  const edgePreferences: Record<string, string> = {};
  const pinnedPoseByRef = new Map<
    string,
    { xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }
  >();
  const pinnedRefs: string[] = [];
  const inpaintedPinnedBlocks: string[] = [];

  for (const blk of blocks) {
    if (blk.edgePreference) edgePreferences[blk.blockId] = blk.edgePreference;
    for (const r of blk.refs) {
      moduleMap[r] = blk.blockId;
      moduleMap[normalizeRefKey(r)] = blk.blockId;
    }
    const variant =
      blk.variants.find((v) => v.variantId === blk.activeVariantId) ?? blk.variants[0];
    const pinnedPose = variant
      ? resolvePinnedBlockPose(scene, blk, variant, opts, pinnedIdSet, bCx, bCy)
      : null;
    if (pinnedPose && variant) {
      inpaintedPinnedBlocks.push(blk.blockId);
      const placed = transformBlockVariant(
        blk,
        variant,
        pinnedPose.xMm,
        pinnedPose.yMm,
        pinnedPose.rot,
      );
      for (const pw of placed.partsWorld) {
        pinnedPoseByRef.set(normalizeRefKey(pw.ref), {
          xMm: pw.xMm,
          yMm: pw.yMm,
          rotationDeg: pw.rotationDeg,
          layer: pw.layer,
        });
        pinnedRefs.push(pw.ref);
      }
    }
  }

  // Clone parts with pinned blocks moved to exact world positions (activating Macro Lock Inpainting!)
  // Transform bounds, frame, pin coords, AND pin.bounds accurately so computeLocalGeometry never transposes rotated pads!
  const parts: Body[] = scene.parts.map((p) => {
    const pinnedPose = pinnedPoseByRef.get(normalizeRefKey(p.ref));
    if (!pinnedPose) return p;
    const moved = computeMovedPartBoundsNm(
      p,
      pinnedPose.xMm,
      pinnedPose.yMm,
      pinnedPose.rotationDeg,
      pinnedPose.layer,
    );
    const xf = computePartRelativeTransform(
      p.layer,
      normalizeAngleDeg(p.rotation),
      pinnedPose.layer,
      normalizeAngleDeg(pinnedPose.rotationDeg),
    );
    const txNm = Math.round(pinnedPose.xMm * 1e6);
    const tyNm = Math.round(pinnedPose.yMm * 1e6);
    const transformBox = (box: BoundsNm): BoundsNm => {
      const corners: Array<[number, number]> = [
        [box.minXNm - p.xNm, box.minYNm - p.yNm],
        [box.maxXNm - p.xNm, box.minYNm - p.yNm],
        [box.maxXNm - p.xNm, box.maxYNm - p.yNm],
        [box.minXNm - p.xNm, box.maxYNm - p.yNm],
      ];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [cx0, cy0] of corners) {
        const [ox, oy] = transformPartOffset(cx0, cy0, xf);
        const rx = txNm + ox;
        const ry = tyNm + oy;
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
        if (ry < minY) minY = ry;
        if (ry > maxY) maxY = ry;
      }
      return {
        minXNm: Math.round(minX),
        minYNm: Math.round(minY),
        maxXNm: Math.round(maxX),
        maxYNm: Math.round(maxY),
      };
    };
    return {
      ...p,
      xNm: txNm,
      yNm: tyNm,
      rotation: normalizeAngleDeg(pinnedPose.rotationDeg),
      layer: pinnedPose.layer,
      fixed: true,
      bounds: moved.bounds,
      frame: transformBox(p.frame),
      pins: p.pins.map((pin) => {
        const [ox, oy] = transformPartOffset(pin.xNm - p.xNm, pin.yNm - p.yNm, xf);
        return {
          ...pin,
          layer: pin.layer === 12 || pin.layer === 3 ? pin.layer : pinnedPose.layer,
          xNm: Math.round(txNm + ox),
          yNm: Math.round(tyNm + oy),
          bounds: transformBox(pin.bounds),
        };
      }),
    };
  });

  const macroScene: Scene = {
    ...scene,
    board: board.boardBoundsNm,
    boardPolygon: board.boardPolygonNm ? [...board.boardPolygonNm] : scene.boardPolygon,
    boardHoles: board.boardHolesNm ? board.boardHolesNm.map((h) => [...h]) : scene.boardHoles,
    boardAreaMm2: board.boardAreaMm2,
    parts,
  };

  return { macroScene, moduleMap, edgePreferences, pinnedRefs, inpaintedPinnedBlocks };
}

function scorePackForComparison(res: BlockMacroPackResult): number {
  return (
    res.metrics.interBlockCollisions * 5000 +
    res.metrics.boardViolations * 8000 +
    res.metrics.totalWirelengthMm +
    res.metrics.crossingCount * 12
  );
}

/**
 * Seamless neural-accelerated Stage 2 Macro Packer:
 * 1. Invokes `Macro` (`BoardFlow-HG v2.1 Compact` ONNX) with true **Lock Inpainting** for all
 *    pinned blocks (`pinnedWorldPosMm`), aggregating per-component predictions into non-rectangular
 *    block seed origins + preferred 0/90/180/270° rotations.
 * 2. Runs dual-style comparison (`macro_prior` vs `compact_flow`) through the exact piecewise
 *    non-rectangular Minkowski Tetris packer and selects the highest-scoring legal layout.
 * 3. Gracefully falls back to pure `compact_flow` whenever ONNX is unavailable.
 */
export async function packNonRectModuleBlocksWithMacroPrior(
  scene: Scene,
  blocks: ReadonlyArray<ModuleBlock>,
  opts: BlockMacroPackOptions = {},
): Promise<BlockMacroPackResult> {
  const requestedStyle = opts.style ?? 'auto';
  const wantMacro = opts.useMacroPrior !== false && requestedStyle !== 'compact_flow';

  let macroStatus = wantMacro ? 'skipped' : 'disabled';
  let macroLatencyMs: number | undefined;
  let macroSeedOrigins: Record<string, { xMm: number; yMm: number }> | undefined;
  let macroSeedRotations: Record<string, BlockRotationDeg> | undefined;
  let inpaintedPinnedBlocks: string[] = [];

  if (wantMacro && blocks.length >= 2) {
    try {
      const { macroScene, moduleMap, edgePreferences, pinnedRefs, inpaintedPinnedBlocks: pinned } =
        buildMacroInpaintingScene(scene, blocks, opts);
      inpaintedPinnedBlocks = pinned;
      const combinedLockedRefs = [...new Set([...pinnedRefs, ...(opts.lockedRefs ?? [])])];
      const macroAdvisorOpts: Parameters<typeof runMacroFloorplanAdvisorDetailed>[1] & {
        assemblySides?: 'single_top' | 'double_sided';
      } = {
        brief: opts.brief ?? null,
        moduleMap,
        lockedRefs: combinedLockedRefs,
        edgePreferences,
        refinerSteps: 15,
        ...(opts.assemblySides ? { assemblySides: opts.assemblySides } : {}),
      };
      const detailed = await runMacroFloorplanAdvisorDetailed(macroScene, macroAdvisorOpts);
      macroStatus = detailed.status;
      if (detailed.ok && detailed.advice) {
        macroLatencyMs = detailed.advice.latencyMs;
        // Build per-block relative part pose lookup so we compute RELATIVE block rotation delta
        // (avoiding double-rotation!) and exact implied block origin (accounting for asymmetric partsRel!).
        const blockMeta = new Map<
          string,
          {
            anchorKey: string;
            partRelByKey: Map<string, { xMm: number; yMm: number; rotDeg: number; weight: number }>;
            preds: Array<{ refKey: string; xMm: number; yMm: number; rotDeg: BlockRotationDeg }>;
          }
        >();
        for (const blk of blocks) {
          const v = blk.variants.find((x) => x.variantId === blk.activeVariantId) ?? blk.variants[0];
          const anchorKey = blk.anchorRef ? normalizeRefKey(blk.anchorRef) : '';
          const partRelByKey = new Map<string, { xMm: number; yMm: number; rotDeg: number; weight: number }>();
          for (const pr of v?.partsRel ?? []) {
            const k = normalizeRefKey(pr.ref);
            const area = Math.max(
              0.5,
              (pr.localBoundsMm.maxX - pr.localBoundsMm.minX) *
                (pr.localBoundsMm.maxY - pr.localBoundsMm.minY),
            );
            partRelByKey.set(k, {
              xMm: pr.xMm,
              yMm: pr.yMm,
              rotDeg: normalizeAngleDeg(pr.rotationDeg),
              weight: area * (anchorKey && k === anchorKey ? 3.0 : 1.0),
            });
          }
          blockMeta.set(blk.blockId, { anchorKey, partRelByKey, preds: [] });
        }

        for (const pred of detailed.advice.componentPredictions) {
          const rk = normalizeRefKey(pred.ref);
          const bId = moduleMap[pred.ref] ?? moduleMap[rk];
          const acc = bId ? blockMeta.get(bId) : undefined;
          if (!acc) continue;
          const rot = (pred.rotationDeg === 90 || pred.rotationDeg === 180 || pred.rotationDeg === 270
            ? pred.rotationDeg
            : 0) as BlockRotationDeg;
          acc.preds.push({ refKey: rk, xMm: pred.xMm, yMm: pred.yMm, rotDeg: rot });
        }

        const rotatePt = (x: number, y: number, deg: BlockRotationDeg): [number, number] => {
          if (deg === 90) return [-y, x];
          if (deg === 180) return [-x, -y];
          if (deg === 270) return [y, -x];
          return [x, y];
        };

        macroSeedOrigins = { ...(opts.seedOriginsMm ?? {}) };
        macroSeedRotations = { ...(opts.seedRotationsDeg ?? {}) };
        for (const [bId, acc] of blockMeta.entries()) {
          if (acc.preds.length === 0) continue;
          // 1. Area/anchor-weighted relative block rotation vote
          let chosenRot: BlockRotationDeg = macroSeedRotations[bId] ?? 0;
          if (macroSeedRotations[bId] === undefined) {
            const rotVotes: Record<BlockRotationDeg, number> = { 0: 0, 90: 0, 180: 0, 270: 0 };
            for (const p of acc.preds) {
              const rel = acc.partRelByKey.get(p.refKey);
              const w = rel?.weight ?? 1;
              const rawDelta = (((p.rotDeg - (rel?.rotDeg ?? 0)) % 360) + 360) % 360;
              const snapped = ((Math.round(rawDelta / 90) * 90) % 360 + 360) % 360;
              const delta = (snapped === 90 || snapped === 180 || snapped === 270 ? snapped : 0) as BlockRotationDeg;
              rotVotes[delta] += w;
            }
            let bestW = -1;
            for (const cand of [0, 90, 180, 270] as const) {
              if (rotVotes[cand] > bestW) {
                bestW = rotVotes[cand];
                chosenRot = cand;
              }
            }
            macroSeedRotations[bId] = chosenRot;
          }
          // 2. Compute implied block AABB origin by subtracting rotated local part offset from pred coord
          if (!macroSeedOrigins[bId]) {
            let sumX = 0;
            let sumY = 0;
            let sumW = 0;
            for (const p of acc.preds) {
              const rel = acc.partRelByKey.get(p.refKey);
              const w = rel?.weight ?? 1;
              const [rx, ry] = rel ? rotatePt(rel.xMm, rel.yMm, chosenRot) : [0, 0];
              sumX += (p.xMm - rx) * w;
              sumY += (p.yMm - ry) * w;
              sumW += w;
            }
            if (sumW > 0) {
              macroSeedOrigins[bId] = { xMm: r4(sumX / sumW), yMm: r4(sumY / sumW) };
            }
          }
        }
      }
    } catch {
      macroStatus = 'unavailable';
    }
  }

  // Macro weight authority: legalize Macro's predicted poses with minimal displacement (NO aggressive
  // 45-step spring crushing that overrides Macro's layout!). Only fall back to spring-based compact_flow
  // when Macro is unavailable, physically uncontainable, or explicitly requested by caller.
  const macroCandidate =
    macroSeedOrigins && Object.keys(macroSeedOrigins).length > 0
      ? packNonRectModuleBlocks(scene, blocks, {
          ...opts,
          seedOriginsMm: macroSeedOrigins,
          seedRotationsDeg: macroSeedRotations,
          legalizeOnly: opts.legalizeOnly !== false,
        })
      : null;

  // Compute compact_flow comparison/fallback only when not explicitly pinned to macro_prior
  const compactCandidate =
    requestedStyle === 'macro_prior' && macroCandidate
      ? null
      : packNonRectModuleBlocks(scene, blocks, opts);

  const compactCost = compactCandidate ? scorePackForComparison(compactCandidate) : Infinity;
  const macroCost = macroCandidate ? scorePackForComparison(macroCandidate) : Infinity;

  let chosen: BlockMacroPackResult = (compactCandidate ?? macroCandidate)!;
  let styleChosen: 'macro_prior' | 'compact_flow' = compactCandidate ? 'compact_flow' : 'macro_prior';
  if (macroCandidate) {
    if (requestedStyle === 'macro_prior' || !compactCandidate) {
      chosen = macroCandidate;
      styleChosen = 'macro_prior';
    } else if (requestedStyle === 'compact_flow') {
      chosen = compactCandidate;
      styleChosen = 'compact_flow';
    } else {
      // Weight-first under `auto`: whenever Macro's minimal-displacement legalized layout is physically
      // legal (0 collisions, 0 board violations), Macro leads! Else if compact_flow is legal, pick
      // compact_flow; else pick whichever has strictly fewer (interBlockCollisions + boardViolations),
      // tie-breaking by `scorePackForComparison`.
      const macroLegal = macroCandidate.ok;
      const compactLegal = compactCandidate.ok;
      if (macroLegal) {
        chosen = macroCandidate;
        styleChosen = 'macro_prior';
      } else if (compactLegal) {
        chosen = compactCandidate;
        styleChosen = 'compact_flow';
      } else {
        const macroViol =
          macroCandidate.metrics.interBlockCollisions + macroCandidate.metrics.boardViolations;
        const compactViol =
          compactCandidate.metrics.interBlockCollisions + compactCandidate.metrics.boardViolations;
        if (macroViol < compactViol || (macroViol === compactViol && macroCost <= compactCost)) {
          chosen = macroCandidate;
          styleChosen = 'macro_prior';
        } else {
          chosen = compactCandidate;
          styleChosen = 'compact_flow';
        }
      }
    }
  }

  const alternatives: MacroPriorSummary['alternatives'] = [
    ...(macroCandidate
      ? [
          {
            style: 'macro_prior' as const,
            ok: macroCandidate.ok,
            collisions: macroCandidate.metrics.interBlockCollisions,
            boardViolations: macroCandidate.metrics.boardViolations,
            wirelengthMm: macroCandidate.metrics.totalWirelengthMm,
            crossings: macroCandidate.metrics.crossingCount,
            totalCost: r3(macroCost),
          },
        ]
      : []),
    ...(compactCandidate
      ? [
          {
            style: 'compact_flow' as const,
            ok: compactCandidate.ok,
            collisions: compactCandidate.metrics.interBlockCollisions,
            boardViolations: compactCandidate.metrics.boardViolations,
            wirelengthMm: compactCandidate.metrics.totalWirelengthMm,
            crossings: compactCandidate.metrics.crossingCount,
            totalCost: r3(compactCost),
          },
        ]
      : []),
  ];

  return {
    ...chosen,
    macroPrior: {
      used: Boolean(macroCandidate),
      status: macroStatus,
      ...(macroLatencyMs !== undefined ? { latencyMs: macroLatencyMs } : {}),
      inpaintedPinnedBlocks,
      styleChosen,
      alternatives,
    },
  };
}
