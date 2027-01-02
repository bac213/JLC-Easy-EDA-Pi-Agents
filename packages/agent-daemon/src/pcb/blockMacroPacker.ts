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
import { getNeuralModelRegistry } from '../ml/modelRegistry.js';
import { mmToMil, parseEasyEdaPolygonSourceNm } from './boardGeometry.js';
import { resolveNetRoutingRule } from './localStageService.js';
import { inheritCopper } from './block-first/copperBudget.js';
import { comparePacks, packCost, type Competition } from './block-first/macroCompetition.js';
import { runMacroFloorplanAdvisorDetailed } from './macroFloorplanAdvisor.js';
import type { BoundsNm } from './padBounds.js';
import {
  buildPartCollisionRectsMm,
  checkNonRectInsideBoard,
  compilePlacedBlocksToPcbPatch,
  computeAabbMm,
  computeNonRectPairOverlapMtv,
  computeRectsUnionAreaMm2,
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
  /** Optional board size override in mm when packing BEFORE drawing the final outline (or virtual outline comparison). */
  virtualBoardMm?: {
    width: number;
    height: number;
    originX?: number;
    originY?: number;
    cornerRadiusMm?: number;
    preserveHoles?: boolean;
  };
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
  /**
   * Automatically apply fine in-board micro-nudges (<= 8 mm, 0.25 mm steps) to resolve light residual
   * collisions on unpinned blocks after coarse legalization (default `true`). Pass `false` to disable.
   */
  autoNudge?: boolean;
  /**
   * Dynamically expand inter-block routing streets between heavily coupled block pairs (`>= 4` shared
   * non-GND bus nets) when board area has slack (default `true` for non-legalizeOnly spacious packs).
   * Pass `true` to force even under `legalizeOnly`, or `false` to keep a uniform `interBlockGapMm`.
   */
  dynamicStreets?: boolean;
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

export interface BacksideBlockCandidate {
  blockId: string;
  priority: 'high' | 'medium';
  areaMm2: number;
  freeTopMm2: number;
  freeTopPct: number;
  pinCount: number;
  thtPartCount: number;
  reason: string;
}

export interface BlockSideUtilization {
  topRealAreaMm2: number;
  bottomRealAreaMm2: number;
  topPct: number;
  bottomPct: number;
  topBlocks: string[];
  bottomBlocks: string[];
  mixedBlocks: string[];
  backsideCandidates?: BacksideBlockCandidate[];
}

export interface MacroPriorSummary {
  /** used = candidate generated. selected = accepted by the pack selector, before landing. */
  selected: boolean;
  model?: { id:string; provider:string; manifestSha256?:string; maskedRetry?:boolean };
  failure?:string;
  decision?: Awaited<ReturnType<typeof comparePacks>>['decision'];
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
  autoNudgedBlocks?: Array<{ blockId: string; dxMm: number; dyMm: number }>;
  allocatedStreets?: Array<{ blockA: string; blockB: string; sharedNets: number; streetMm: number }>;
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

const HMI_TOP_REF_RE = /^(?:DS|OLED|LCD|DISP|LED|SW|KEY|BTN)\d+/i;
const HMI_TOP_BLOCK_RE = /(?:display|screen|lcd|oled|panel|keypad|button|front_ui)/i;
const BULKY_BACKSIDE_REF_RE = /^(?:BT|BATT|BAT|BZ|BUZZ|SPK|RLY|K)\d+/i;
const BULKY_BACKSIDE_BLOCK_RE = /(?:batt|battery|holder|cell|backup|buzzer|relay)/i;

/**
 * Identify Top-side blocks that are strong candidates to flip as a whole onto Bottom (`layer: 2`)
 * under `assemblySides === 'double_sided'` — especially bulky battery holders / low-pin-density
 * mechanical or THT blocks whose 3D body occupies huge Top area while leaving only tiny THT pad keepouts.
 */
export function analyzeBacksideBlockCandidates(args: {
  scene: Scene;
  blocks: ReadonlyArray<
    | Pick<PlacedModuleBlock, 'blockId' | 'pinned' | 'collisionRects' | 'partsWorld' | 'edgePreference'>
    | ModuleBlock
  >;
  boardAreaMm2: number;
  assemblySides?: 'single_top' | 'double_sided';
  topPct?: number;
  hasCongestionOrCollision?: boolean;
}): BacksideBlockCandidate[] {
  if (args.assemblySides !== 'double_sided') return [];
  const boardArea = Math.max(1, args.boardAreaMm2);
  const partByRef = new Map<string, Body>();
  for (const p of args.scene.parts) partByRef.set(normalizeRefKey(p.ref), p);

  const candidates: BacksideBlockCandidate[] = [];
  for (const raw of args.blocks) {
    const isPlaced = 'partsWorld' in raw;
    const blockId = raw.blockId;
    const pinned = isPlaced ? raw.pinned : Boolean(raw.pinnedWorldPosMm);
    if (pinned) continue;
    const edgePref = raw.edgePreference ?? null;
    const title = isPlaced ? '' : (raw.title ?? '');
    const activeVar = isPlaced
      ? undefined
      : (raw.variants.find((v) => v.variantId === raw.activeVariantId) ?? raw.variants[0]);
    const rects = isPlaced ? raw.collisionRects : (activeVar?.collisionRects ?? []);
    const partEntries = isPlaced
      ? raw.partsWorld.map((p) => ({ ref: p.ref, layer: p.layer }))
      : (activeVar?.partsRel.map((p) => ({ ref: p.ref, layer: p.layer })) ?? []);
    if (partEntries.length === 0 || rects.length === 0) continue;

    // Only consider blocks currently mounted on Top (skip already-bottom or mixed blocks)
    const hasTopPart = partEntries.some((p) => p.layer !== 2);
    const hasBotPart = partEntries.some((p) => p.layer === 2);
    if (!hasTopPart || hasBotPart) continue;

    // Skip blocks with user-facing Top HMI (7-segment displays, OLED/LCD, LEDs, front switches)
    // or locked/edge-overhanging mating connectors (e.g. USB-C flush on board edge).
    const bodies = partEntries
      .map((p) => partByRef.get(normalizeRefKey(p.ref)))
      .filter((b): b is Body => Boolean(b));
    if (bodies.some((b) => b.fixed)) continue;
    const hasHmiTopPart =
      partEntries.some((p) => HMI_TOP_REF_RE.test(p.ref)) ||
      (HMI_TOP_BLOCK_RE.test(`${blockId} ${title}`) && !BULKY_BACKSIDE_BLOCK_RE.test(`${blockId} ${title}`));
    if (hasHmiTopPart) continue;
    const isExplicitBulkyBattery =
      partEntries.some((p) => BULKY_BACKSIDE_REF_RE.test(p.ref)) ||
      BULKY_BACKSIDE_BLOCK_RE.test(`${blockId} ${title}`);
    const hasEdgeOverhang =
      !isExplicitBulkyBattery &&
      (Boolean(edgePref) || rects.some((rc) => rc.allowEdgeOverhang === true));
    if (hasEdgeOverhang) continue;

    const topBodyRects = rects.filter((rc) => rc.kind !== 'hole' && (rc.layer ?? 3) !== 2);
    const thtHoleRects = rects.filter((rc) => rc.kind === 'hole' && (rc.layer ?? 3) === 3);
    const areaMm2 = r3(computeRectsUnionAreaMm2(topBodyRects));
    if (areaMm2 < 300) continue;
    const holeAreaMm2 = r3(computeRectsUnionAreaMm2(thtHoleRects));
    const freeTopMm2 = r3(Math.max(0, areaMm2 - holeAreaMm2));
    const freeTopPct = r3((freeTopMm2 / boardArea) * 100);
    if (freeTopMm2 < 250) continue;

    const pinCount = bodies.reduce((s, b) => s + b.pins.length, 0);
    const thtPartCount = bodies.filter(
      (b) => b.pins.some((p) => p.layer === 12 || p.layer === 3) || (b.holes ?? []).some((h) => h.kind !== 'copper'),
    ).length;
    const pinDensity = pinCount / Math.max(1, areaMm2);

    const isBulkyBatteryOrMech =
      partEntries.some((p) => BULKY_BACKSIDE_REF_RE.test(p.ref)) ||
      BULKY_BACKSIDE_BLOCK_RE.test(`${blockId} ${title}`) ||
      (areaMm2 >= 1200 && pinDensity <= 0.025 && thtPartCount > 0);

    if (isBulkyBatteryOrMech) {
      candidates.push({
        blockId,
        priority: 'high',
        areaMm2,
        freeTopMm2,
        freeTopPct,
        pinCount,
        thtPartCount,
        reason: `大面积电池座/通孔结构块（占正面 ${freeTopPct.toFixed(1)}%，仅 ${pinCount} 个通孔焊盘穿板），整块翻背可释放约 ${Math.round(freeTopMm2)} mm² 正面空间`,
      });
    } else if (
      ((args.topPct ?? 0) >= 38 || args.hasCongestionOrCollision) &&
      freeTopMm2 >= 500
    ) {
      candidates.push({
        blockId,
        priority: 'medium',
        areaMm2,
        freeTopMm2,
        freeTopPct,
        pinCount,
        thtPartCount,
        reason: `双面板正面占用偏高，整块翻背可释放约 ${Math.round(freeTopMm2)} mm²（${freeTopPct.toFixed(1)}%）正面布线走廊`,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      (a.priority === 'high' ? 0 : 1) - (b.priority === 'high' ? 0 : 1) ||
      b.freeTopMm2 - a.freeTopMm2 ||
      a.blockId.localeCompare(b.blockId),
  );
  return candidates;
}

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
    const cornerR =
      typeof opts.virtualBoardMm.cornerRadiusMm === 'number' &&
      Number.isFinite(opts.virtualBoardMm.cornerRadiusMm) &&
      opts.virtualBoardMm.cornerRadiusMm > 0.05
        ? Math.min(opts.virtualBoardMm.cornerRadiusMm, Math.min(w, h) * 0.45)
        : 0;
    const roundedPoly =
      cornerR > 0
        ? parseEasyEdaPolygonSourceNm([
            'R',
            mmToMil(ox),
            mmToMil(oy + h),
            mmToMil(w),
            mmToMil(h),
            0,
            mmToMil(cornerR),
          ])?.points
        : undefined;
    const boardPolygonNm =
      roundedPoly && roundedPoly.length >= 4
        ? roundedPoly
        : [
            { xNm: minXNm, yNm: minYNm },
            { xNm: maxXNm, yNm: minYNm },
            { xNm: maxXNm, yNm: maxYNm },
            { xNm: minXNm, yNm: maxYNm },
          ];
    const cornerCutArea = cornerR > 0 ? (4 - Math.PI) * cornerR * cornerR : 0;
    return {
      boardBoundsNm: { minXNm, minYNm, maxXNm, maxYNm },
      boardPolygonNm,
      boardHolesNm: opts.virtualBoardMm.preserveHoles ? (scene.boardHoles ?? []) : [],
      boardAreaMm2: r3(Math.max(1, w * h - cornerCutArea)),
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
  pairGapFn?: (i: number, j: number) => number,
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
        pairGapFn ? pairGapFn(i, j) : gapMm,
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

  // Dynamic Bus-Demand Inter-Block Routing Streets:
  // When board area has slack (< 62% occupied) or `opts.dynamicStreets === true`, allocate wider routing
  // corridors between pairs of blocks sharing >= 4 non-GND nets (`gapMm + min(5.0, (N - 2) * 0.22 * slack)`),
  // turning unused board space into parallel bus rivers while gracefully relaxing back to `gapMm` if tight.
  const isGndLikeNet = (net: string): boolean =>
    /^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|EARTH|CHASSIS|0V)(?:$|[_+-])/i.test(net.trim());
  const sharedNonGndCount = new Map<string, number>();
  const pairKey = (i: number, j: number) => (i < j ? `${i}:${j}` : `${j}:${i}`);
  {
    const netsByBlock = states.map((st) => {
      const s = new Set<string>();
      for (const p of st.variant.ports) {
        const n = (p.net ?? '').trim().toUpperCase();
        if (n && !isGndLikeNet(n)) s.add(n);
      }
      return s;
    });
    for (let i = 0; i < states.length; i++) {
      for (let j = i + 1; j < states.length; j++) {
        let cnt = 0;
        for (const n of netsByBlock[i]) {
          if (netsByBlock[j].has(n)) cnt += 1;
        }
        if (cnt > 0) sharedNonGndCount.set(pairKey(i, j), cnt);
      }
    }
  }
  const initBlocksRealAreaMm2 = states.reduce((s, st) => s + st.variant.realAreaMm2, 0);
  const rawAreaRatio = initBlocksRealAreaMm2 / Math.max(1, board.boardAreaMm2);
  const dynamicStreetsEnabled =
    opts.dynamicStreets === true ||
    (opts.dynamicStreets !== false && !legalizeOnly && rawAreaRatio < 0.62);
  const slackScale =
    rawAreaRatio < 0.62
      ? Math.max(0.25, Math.min(1.0, (0.62 - rawAreaRatio) / 0.22))
      : opts.dynamicStreets === true
        ? 0.65
        : 0;
  const targetStreetGapMm = (i: number, j: number): number => {
    if (!dynamicStreetsEnabled) return gapMm;
    if (states[i].pinned && states[j].pinned) return gapMm;
    const shared = sharedNonGndCount.get(pairKey(i, j)) ?? 0;
    if (shared < 4) return gapMm;
    const extra = Math.min(5.0, (shared - 2) * 0.22) * slackScale;
    return r3(gapMm + extra);
  };
  let pairGapMm: (i: number, j: number) => number = targetStreetGapMm;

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
            pairGapMm(i, j),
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
            pairGapMm(i, j),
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
          pairGapMm,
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
              pairGapMm,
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

  // Helper: pure translation of pre-rotated `collisionRects` & `aabb` (avoids re-rotating ports/tracks/vias inside tight repair loops)
  const translatePreRotated = (
    baseRects: ReadonlyArray<BlockRectMm>,
    baseAabb: BlockAabbMm,
    dx: number,
    dy: number,
  ): { rects: BlockRectMm[]; aabb: BlockAabbMm } => ({
    rects: baseRects.map((rc) => ({
      ...rc,
      minX: rc.minX + dx,
      minY: rc.minY + dy,
      maxX: rc.maxX + dx,
      maxY: rc.maxY + dy,
      ...(rc.obb ? { obb: { ...rc.obb, cx: rc.obb.cx + dx, cy: rc.obb.cy + dy } } : {}),
    })),
    aabb: {
      minX: baseAabb.minX + dx,
      minY: baseAabb.minY + dy,
      maxX: baseAabb.maxX + dx,
      maxY: baseAabb.maxY + dy,
      width: baseAabb.width,
      height: baseAabb.height,
    },
  });

  // Phase B: Final Interlocking Tetris Legalizer — distance-ordered coarse-to-fine sweep with
  // strict wall-clock budget so tight/infeasible single-side layouts NEVER starve the event loop!
  const REPAIR_TOTAL_BUDGET_MS = 2_500;
  const REPAIR_PER_BLOCK_BUDGET_MS = 450;
  const repairWallStart = Date.now();

  const tryRepairBlock = (idx: number) => {
    const st = states[idx];
    if (st.pinned) return;
    if (Date.now() - repairWallStart >= REPAIR_TOTAL_BUDGET_MS) return;
    const blockDeadline = Math.min(
      repairWallStart + REPAIR_TOTAL_BUDGET_MS,
      Date.now() + REPAIR_PER_BLOCK_BUDGET_MS,
    );
    const rots: BlockRotationDeg[] = allowRotation ? [st.rot, 0, 90, 180, 270] : [st.rot];
    const uniqueRots = [...new Set(rots)];
    const origX = st.x;
    const origY = st.y;
    const origRot = st.rot;
    const origVar = st.variant;
    const othersWithIdx = materialize()
      .map((pb, k) => ({ pb, k }))
      .filter(({ k }) => k !== idx);

    let bestLegal: { x: number; y: number; rot: BlockRotationDeg; variant: ModuleBlockVariant; dist: number } | null = null;
    // Adaptive coarse step (2.5..8.0 mm, <= ~32x24 grid); sub-millimeter precision is handled by Phase B2 fine nudge.
    const stepMm = Math.max(2.5, Math.min(8.0, Math.max(bW, bH) / 34));
    const repairVariants = allowVariantSwitch ? st.block.variants : [st.variant];

    outerVariant: for (const variant of repairVariants) {
      for (const rot of uniqueRots) {
        if (Date.now() >= blockDeadline) break outerVariant;
        const rotPenalty = rot === origRot ? 0 : 1.5;
        if (bestLegal && rotPenalty >= bestLegal.dist) continue;

        // Pre-rotate ONCE at (0, 0); every grid candidate only translates `collisionRects` & `aabb`!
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

        // Sort grid positions by Euclidean distance from (origX, origY) so the FIRST legal hit
        // is guaranteed optimal for this rotation and allows immediate early termination!
        const gridPts: Array<{ gx: number; gy: number; d: number }> = [];
        for (const gx of xs) {
          for (const gy of ys) {
            const d = Math.hypot(gx - origX, gy - origY) + rotPenalty;
            if (!bestLegal || d < bestLegal.dist) {
              gridPts.push({ gx, gy, d });
            }
          }
        }
        gridPts.sort((a, b) => a.d - b.d);

        let checked = 0;
        for (const pt of gridPts) {
          if (bestLegal && pt.d >= bestLegal.dist) break;
          if ((++checked & 31) === 0 && Date.now() >= blockDeadline) break outerVariant;

          const { rects: candRects, aabb: candAabb } = translatePreRotated(
            probe0.collisionRects,
            probe0.aabb,
            pt.gx,
            pt.gy,
          );
          let collides = false;
          if (
            staticObstacles &&
            computeNonRectPairOverlapMtv(
              candRects,
              candAabb,
              staticObstacles.rects,
              staticObstacles.aabb,
              gapMm,
              { layerAware: true },
            ).colliding
          ) {
            collides = true;
          }
          for (const { pb: o, k: otherIdx } of othersWithIdx) {
            if (collides) break;
            if (
              computeNonRectPairOverlapMtv(
                candRects,
                candAabb,
                o.collisionRects,
                o.aabb,
                pairGapMm(idx, otherIdx),
                { layerAware: true },
              ).colliding
            ) {
              collides = true;
              break;
            }
          }
          if (collides) continue;

          const inB = checkNonRectInsideBoard(
            candRects,
            board.boardBoundsNm,
            board.boardPolygonNm,
            board.boardHolesNm,
            edgeClearanceMm,
            overhangOpts,
          );
          if (!inB.inside) continue;

          bestLegal = { x: r4(pt.gx), y: r4(pt.gy), rot, variant, dist: pt.d };
          break; // Sorted by distance -> first legal hit is strictly nearest for this rotation!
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

  const autoNudgeEnabled = opts.autoNudge !== false;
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
    pairGapMm,
  );
  const preAutoNudgePos = states.map((st) => ({ x: st.x, y: st.y }));
  if (autoNudgeEnabled && (evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0)) {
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
            pairGapMm(i, j),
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
      pairGapMm,
    );

    // Phase B2: Fine concentric & cooperative micro-nudge legalizer (<= 8 mm, 0.25 mm steps)
    // Resolves tight slots that coarse `tryRepairBlock` stepMm (up to 2.5 mm) jumps over, while
    // strictly honoring pinned blocks and board/cutout containment.
    if (evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0) {
      const MAX_FINE_NUDGE_MM = 8.0;
      const FINE_RADII = [0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0];
      const FINE_DIRS: ReadonlyArray<[number, number]> = [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
        [0.7071, 0.7071],
        [-0.7071, 0.7071],
        [0.7071, -0.7071],
        [-0.7071, -0.7071],
      ];

      const FINE_NUDGE_DEADLINE = Date.now() + 1_200;
      const evalSingleBlockOverlap = (
        idx: number,
        cx: number,
        cy: number,
        placedSnapshot: ReadonlyArray<PlacedModuleBlock>,
        baseProbe0?: { rects: ReadonlyArray<BlockRectMm>; aabb: BlockAabbMm; overhangOpts: ReturnType<typeof resolveOverhangOpts> },
      ): { inside: boolean; overlapAreaMm2: number; collisions: number } => {
        const st = states[idx];
        const { rects: candRects, aabb: candAabb } = baseProbe0
          ? translatePreRotated(baseProbe0.rects, baseProbe0.aabb, cx, cy)
          : (() => {
              const c = transformBlockVariant(st.block, st.variant, cx, cy, st.rot);
              return { rects: c.collisionRects, aabb: c.aabb };
            })();
        const overhangOpts = baseProbe0
          ? baseProbe0.overhangOpts
          : resolveOverhangOpts(candRects, st.pinned);
        const inB = checkNonRectInsideBoard(
          candRects,
          board.boardBoundsNm,
          board.boardPolygonNm,
          board.boardHolesNm,
          edgeClearanceMm,
          overhangOpts,
        );
        if (!inB.inside) return { inside: false, overlapAreaMm2: Infinity, collisions: Infinity };
        let overlapAreaMm2 = 0;
        let collisions = 0;
        if (staticObstacles) {
          const ovObs = computeNonRectPairOverlapMtv(
            candRects,
            candAabb,
            staticObstacles.rects,
            staticObstacles.aabb,
            gapMm,
            { layerAware: true },
          );
          if (ovObs.colliding) {
            collisions += 1;
            overlapAreaMm2 += Math.max(0.01, ovObs.overlapAreaMm2);
          }
        }
        for (let k = 0; k < placedSnapshot.length; k++) {
          if (k === idx) continue;
          const o = placedSnapshot[k];
          const ov = computeNonRectPairOverlapMtv(
            candRects,
            candAabb,
            o.collisionRects,
            o.aabb,
            pairGapMm(idx, k),
            { layerAware: true },
          );
          if (ov.colliding) {
            collisions += 1;
            overlapAreaMm2 += Math.max(0.01, ov.overlapAreaMm2);
          }
        }
        return { inside: true, overlapAreaMm2, collisions };
      };

      for (let nudgeRound = 0; nudgeRound < 3; nudgeRound++) {
        if (Date.now() >= FINE_NUDGE_DEADLINE) break;
        let movedAny = false;
        finalPlaced = materialize();
        for (let i = 0; i < states.length; i++) {
          if (Date.now() >= FINE_NUDGE_DEADLINE) break;
          const st = states[i];
          if (st.pinned) continue;
          const probe0 = transformBlockVariant(st.block, st.variant, 0, 0, st.rot);
          const baseProbe0 = {
            rects: probe0.collisionRects,
            aabb: probe0.aabb,
            overhangOpts: resolveOverhangOpts(probe0.collisionRects, st.pinned),
          };
          const curStatus = evalSingleBlockOverlap(i, st.x, st.y, finalPlaced, baseProbe0);
          if (curStatus.inside && curStatus.collisions === 0) continue;

          // Accumulate MTV hint direction from colliding partners
          let mtvX = 0;
          let mtvY = 0;
          const curPb = finalPlaced[i];
          if (staticObstacles) {
            const ovObs = computeNonRectPairOverlapMtv(
              curPb.collisionRects,
              curPb.aabb,
              staticObstacles.rects,
              staticObstacles.aabb,
              gapMm,
              { layerAware: true },
            );
            if (ovObs.colliding) {
              mtvX += ovObs.mtvXMm;
              mtvY += ovObs.mtvYMm;
            }
          }
          for (let j = 0; j < finalPlaced.length; j++) {
            if (j === i) continue;
            const ov = computeNonRectPairOverlapMtv(
              curPb.collisionRects,
              curPb.aabb,
              finalPlaced[j].collisionRects,
              finalPlaced[j].aabb,
              pairGapMm(i, j),
              { layerAware: true },
            );
            if (ov.colliding) {
              mtvX += ov.mtvXMm;
              mtvY += ov.mtvYMm;
            }
          }

          const candidates: Array<{ x: number; y: number; dist: number }> = [];
          const mtvLen = Math.hypot(mtvX, mtvY);
          if (mtvLen > 1e-4 && mtvLen <= MAX_FINE_NUDGE_MM) {
            for (const mult of [1.02, 1.15, 1.35]) {
              const stepLen = mtvLen * mult;
              if (stepLen <= MAX_FINE_NUDGE_MM) {
                candidates.push({
                  x: r4(st.x + mtvX * mult),
                  y: r4(st.y + mtvY * mult),
                  dist: stepLen,
                });
              }
            }
          }
          for (const radius of FINE_RADII) {
            for (const [dx, dy] of FINE_DIRS) {
              candidates.push({
                x: r4(st.x + dx * radius),
                y: r4(st.y + dy * radius),
                dist: radius,
              });
            }
          }

          let bestZero: { x: number; y: number; dist: number } | null = null;
          let bestImproved: { x: number; y: number; overlapAreaMm2: number; dist: number } | null = null;
          for (const c of candidates) {
            if (Date.now() >= FINE_NUDGE_DEADLINE) break;
            if (Math.hypot(c.x - preAutoNudgePos[i].x, c.y - preAutoNudgePos[i].y) > MAX_FINE_NUDGE_MM + 1e-4) {
              continue;
            }
            const ev = evalSingleBlockOverlap(i, c.x, c.y, finalPlaced, baseProbe0);
            if (!ev.inside) continue;
            if (ev.collisions === 0) {
              if (!bestZero || c.dist < bestZero.dist) {
                bestZero = c;
              }
            } else if (ev.overlapAreaMm2 + 1e-3 < curStatus.overlapAreaMm2) {
              if (
                !bestImproved ||
                ev.overlapAreaMm2 < bestImproved.overlapAreaMm2 - 1e-3 ||
                (Math.abs(ev.overlapAreaMm2 - bestImproved.overlapAreaMm2) <= 1e-3 && c.dist < bestImproved.dist)
              ) {
                bestImproved = { x: c.x, y: c.y, overlapAreaMm2: ev.overlapAreaMm2, dist: c.dist };
              }
            }
          }

          if (bestZero) {
            st.x = bestZero.x;
            st.y = bestZero.y;
            movedAny = true;
            finalPlaced = materialize();
          } else if (bestImproved) {
            st.x = bestImproved.x;
            st.y = bestImproved.y;
            movedAny = true;
            finalPlaced = materialize();
          }
        }

        // Cooperative pair nudge for remaining unpinned-vs-unpinned tight squeezes
        for (let i = 0; i < states.length; i++) {
          if (states[i].pinned) continue;
          for (let j = i + 1; j < states.length; j++) {
            if (states[j].pinned) continue;
            const ov = computeNonRectPairOverlapMtv(
              finalPlaced[i].collisionRects,
              finalPlaced[i].aabb,
              finalPlaced[j].collisionRects,
              finalPlaced[j].aabb,
              pairGapMm(i, j),
              { layerAware: true },
            );
            if (!ov.colliding) continue;
            const prevIX = states[i].x;
            const prevIY = states[i].y;
            const prevJX = states[j].x;
            const prevJY = states[j].y;
            const nextIX = r4(prevIX + ov.mtvXMm * 0.55);
            const nextIY = r4(prevIY + ov.mtvYMm * 0.55);
            const nextJX = r4(prevJX - ov.mtvXMm * 0.55);
            const nextJY = r4(prevJY - ov.mtvYMm * 0.55);
            if (
              Math.hypot(nextIX - preAutoNudgePos[i].x, nextIY - preAutoNudgePos[i].y) > MAX_FINE_NUDGE_MM ||
              Math.hypot(nextJX - preAutoNudgePos[j].x, nextJY - preAutoNudgePos[j].y) > MAX_FINE_NUDGE_MM
            ) {
              continue;
            }
            const beforeEval = evaluatePlacedLayout(
              finalPlaced,
              links,
              board.boardBoundsNm,
              board.boardPolygonNm,
              board.boardHolesNm,
              gapMm,
              edgeClearanceMm,
              staticObstacles,
              pairGapMm,
            );
            states[i].x = nextIX;
            states[i].y = nextIY;
            states[j].x = nextJX;
            states[j].y = nextJY;
            projectInsideBoard(states[i]);
            projectInsideBoard(states[j]);
            const afterPlaced = materialize();
            const afterEval = evaluatePlacedLayout(
              afterPlaced,
              links,
              board.boardBoundsNm,
              board.boardPolygonNm,
              board.boardHolesNm,
              gapMm,
              edgeClearanceMm,
              staticObstacles,
              pairGapMm,
            );
            if (
              afterEval.boardViolations <= beforeEval.boardViolations &&
              (afterEval.interBlockCollisions < beforeEval.interBlockCollisions ||
                (afterEval.interBlockCollisions === beforeEval.interBlockCollisions &&
                  afterEval.totalCost + 1e-3 < beforeEval.totalCost))
            ) {
              finalPlaced = afterPlaced;
              movedAny = true;
            } else {
              states[i].x = prevIX;
              states[i].y = prevIY;
              states[j].x = prevJX;
              states[j].y = prevJY;
            }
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
          pairGapMm,
        );
        if ((evalRes.interBlockCollisions === 0 && evalRes.boardViolations === 0) || !movedAny) {
          break;
        }
      }
    }
  }

  // Graceful dynamic-street relaxation: dynamic routing streets should NEVER turn a feasible physical
  // layout (`gapMm`) into a collision failure. If expanded streets still show residual collisions,
  // re-evaluate at physical `gapMm` (and run one fallback repair pass if still colliding).
  if (dynamicStreetsEnabled && (evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0)) {
    pairGapMm = () => gapMm;
    evalRes = evaluatePlacedLayout(
      finalPlaced,
      links,
      board.boardBoundsNm,
      board.boardPolygonNm,
      board.boardHolesNm,
      gapMm,
      edgeClearanceMm,
      staticObstacles,
      pairGapMm,
    );
    if (autoNudgeEnabled && (evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0)) {
      for (let i = 0; i < states.length; i++) {
        tryRepairBlock(i);
      }
      finalPlaced = materialize();
      evalRes = evaluatePlacedLayout(
        finalPlaced,
        links,
        board.boardBoundsNm,
        board.boardPolygonNm,
        board.boardHolesNm,
        gapMm,
        edgeClearanceMm,
        staticObstacles,
        pairGapMm,
      );
    }
  }
  const autoNudgedBlocks = states
    .map((st, idx) => {
      const dxMm = r4(st.x - preAutoNudgePos[idx].x);
      const dyMm = r4(st.y - preAutoNudgePos[idx].y);
      return Math.hypot(dxMm, dyMm) >= 0.01 ? { blockId: st.block.blockId, dxMm, dyMm } : null;
    })
    .filter((x): x is { blockId: string; dxMm: number; dyMm: number } => x !== null);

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
      pairGapMm,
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
      const movePartsCount = finalPlaced.reduce((acc, pb) => acc + pb.partsWorld.length, 0);
      const maxTotalCopperOps = Math.max(200, 4000 - movePartsCount);
      const filtered = inheritCopper({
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
      }, undefined, maxTotalCopperOps);
      effectivePlaced = filtered.placedBlocks;
      inheritedCopper = filtered.summary;
      for (const drop of filtered.summary.droppedNets) {
        if (drop.segmentLimit) {
          warnings.push(`块 ${drop.blockId} 网络 ${drop.net} ${drop.reason}`);
          continue;
        }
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
  const topPct = board.boardAreaMm2 > 1e-3 ? r3((topRealAreaMm2 / board.boardAreaMm2) * 100) : 0;
  const bottomPct = board.boardAreaMm2 > 1e-3 ? r3((bottomRealAreaMm2 / board.boardAreaMm2) * 100) : 0;
  const backsideCandidates = analyzeBacksideBlockCandidates({
    scene,
    blocks: effectivePlaced,
    boardAreaMm2: board.boardAreaMm2,
    assemblySides: opts.assemblySides ?? opts.constraints?.assembly_sides,
    topPct,
    hasCongestionOrCollision: evalRes.interBlockCollisions > 0 || evalRes.boardViolations > 0,
  });
  const sideUtilization: BlockSideUtilization = {
    topRealAreaMm2,
    bottomRealAreaMm2,
    topPct,
    bottomPct,
    topBlocks,
    bottomBlocks,
    mixedBlocks,
    ...(backsideCandidates.length > 0 ? { backsideCandidates } : {}),
  };
  const topHighBackside = backsideCandidates.filter((c) => c.priority === 'high');
  const noBottomPartsYet = bottomBlocks.length === 0 && mixedBlocks.length === 0;
  if (topHighBackside.length > 0 && (noBottomPartsYet || bottomPct < 15)) {
    const first = topHighBackside[0];
    warnings.unshift(
      `双面装配空间优化建议：模块 [${topHighBackside.map((c) => c.blockId).join(', ')}] 当前仍在正面（背面模块数=${bottomBlocks.length}，背面占用 ${bottomPct.toFixed(1)}%）。${first.reason}——可在 eda_pcb_block_pack 传 block_sides: { "${first.blockId}": "bottom" } 或 eda_pcb_block_build(block_id="${first.blockId}", default_layer=2) 整块翻背！`,
    );
  }

  const patch = compilePlacedBlocksToPcbPatch(effectivePlaced, {
    label: `block-pack-${effectivePlaced.length}`,
    includeLocalCopper,
  });
  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  if (sceneHasPours && ((patch.addTracks?.length ?? 0) > 0 || (patch.addVias?.length ?? 0) > 0)) {
    patch.rebuildCopper = true;
  }

  const allocatedStreets: Array<{ blockA: string; blockB: string; sharedNets: number; streetMm: number }> = [];
  if (dynamicStreetsEnabled) {
    for (let i = 0; i < effectivePlaced.length; i++) {
      for (let j = i + 1; j < effectivePlaced.length; j++) {
        const targetGap = targetStreetGapMm(i, j);
        if (targetGap <= gapMm + 0.05) continue;
        const shared = sharedNonGndCount.get(pairKey(i, j)) ?? 0;
        const meetsStreet = !computeNonRectPairOverlapMtv(
          effectivePlaced[i].collisionRects,
          effectivePlaced[i].aabb,
          effectivePlaced[j].collisionRects,
          effectivePlaced[j].aabb,
          targetGap,
          { layerAware: true },
        ).colliding;
        if (meetsStreet) {
          allocatedStreets.push({
            blockA: effectivePlaced[i].blockId,
            blockB: effectivePlaced[j].blockId,
            sharedNets: shared,
            streetMm: targetGap,
          });
        }
      }
    }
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
    ...(autoNudgedBlocks.length > 0 ? { autoNudgedBlocks } : {}),
    ...(allocatedStreets.length > 0 ? { allocatedStreets } : {}),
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
  comparison: Competition = {},
): Promise<BlockMacroPackResult> {
  const requestedStyle = opts.style ?? 'auto';
  let model: MacroPriorSummary['model'];
  let failure:string|undefined;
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
      if (!detailed.ok) failure=detailed.reason?.slice(0,240);
      if (detailed.ok && detailed.advice) {
        macroLatencyMs = detailed.advice.latencyMs;
        model = {id:detailed.advice.modelId,provider:detailed.advice.providerUsed,
          maskedRetry:!!detailed.advice.warnings?.some(w=>w.includes('macro_empty_schematic_cpu_retry')),
          manifestSha256:getNeuralModelRegistry().getManifestEntry('macro')?.sha256};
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
            const effectiveRot: BlockRotationDeg = opts.allowRotation === false ? 0 : chosenRot;
            let sumX = 0;
            let sumY = 0;
            let sumW = 0;
            for (const p of acc.preds) {
              const rel = acc.partRelByKey.get(p.refKey);
              const w = rel?.weight ?? 1;
              const [rx, ry] = rel ? rotatePt(rel.xMm, rel.yMm, effectiveRot) : [0, 0];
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
    } catch (err) {
      macroStatus = 'unavailable';
      failure = err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240);
    }
  }

  // Under auto both sets of seeds receive the same optimization. Keep the
  // explicit macro_prior style's minimal-displacement behavior when legal,
  // and fall back to full legalization from the same macro seeds if minimal-displacement leaves collisions.
  let macroCandidate =
    macroSeedOrigins && Object.keys(macroSeedOrigins).length > 0
      ? packNonRectModuleBlocks(scene, blocks, {
          ...opts,
          seedOriginsMm: macroSeedOrigins,
          seedRotationsDeg: macroSeedRotations,
          legalizeOnly: opts.legalizeOnly ?? (requestedStyle === 'macro_prior'),
        })
      : null;
  if (
    macroCandidate &&
    !macroCandidate.ok &&
    opts.legalizeOnly === undefined &&
    requestedStyle === 'macro_prior' &&
    macroSeedOrigins
  ) {
    const fullMacro = packNonRectModuleBlocks(scene, blocks, {
      ...opts,
      seedOriginsMm: macroSeedOrigins,
      seedRotationsDeg: macroSeedRotations,
      legalizeOnly: false,
    });
    if (
      fullMacro.ok ||
      fullMacro.metrics.interBlockCollisions + fullMacro.metrics.boardViolations <
        macroCandidate.metrics.interBlockCollisions + macroCandidate.metrics.boardViolations
    ) {
      macroCandidate = fullMacro;
    }
  }

  // Compute compact_flow comparison/fallback only when not explicitly pinned to macro_prior
  const compactCandidate =
    requestedStyle === 'macro_prior' && macroCandidate
      ? null
      : packNonRectModuleBlocks(scene, blocks, opts);

  const compactCost = compactCandidate ? packCost(compactCandidate) : Infinity;
  const macroCost = macroCandidate ? packCost(macroCandidate) : Infinity;
  const verdict = macroCandidate && compactCandidate
    ? await comparePacks(scene, opts, macroCandidate, compactCandidate, comparison)
    : undefined;
  const styleChosen = verdict?.style ?? (compactCandidate ? 'compact_flow' : 'macro_prior');
  const chosen = (styleChosen === 'macro_prior' ? macroCandidate : compactCandidate)!;
  const ok = chosen.ok && (verdict?.decision.eligible ?? true);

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
    ok,
    macroPrior: {
      used: Boolean(macroCandidate),
      selected: ok && styleChosen === 'macro_prior',
      ...(model ? {model} : {}),
      ...(failure ? {failure} : {}),
      ...(verdict ? {decision:verdict.decision} : {}),
      status: macroStatus,
      ...(macroLatencyMs !== undefined ? { latencyMs: macroLatencyMs } : {}),
      inpaintedPinnedBlocks,
      styleChosen,
      alternatives,
    },
  };
}
