/**
 * Stage 1 · Board-Free Local Block Synthesizer (`ModuleBlock`).
 *
 * Completely decoupled from the real PCB board outline: every module is synthesized in a
 * clean virtual `(0, 0)` local coordinate frame so out-of-board footprints, guessed red boxes,
 * and cross-module collisions NEVER interfere with local placement quality.
 *
 * Outputs exact non-rectangular `ModuleBlock`s with real `collisionRects[]`, real external
 * boundary `ports[]`, and multi-shape `variants[]` for Stage 2 Macro Tetris packing.
 */
import crypto from 'node:crypto';
import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { classifyBlockBranches, type BlockDeliveryOrderHint } from './block-first/blockDelivery.js';
import { resolveEffectiveDesignRules } from './designRules.js';
import { classifyGnnNet } from './gnnSubcircuit.js';
import { previewBudgetMs } from './block-first/routingBudget.js';
import { computeSinglePartEscapeHints } from './localDifftest.js';
import { resolveNetRoutingRule } from './localStageService.js';
import {
  buildMicroHybridProposal,
  evaluateProposalWithMicroJudge,
  type MicroJudgeDefectAlert,
  type MicroPlacerOptions,
} from './microLayoutPlacer.js';
import {
  buildModuleBlockVariantFromPoses,
  rotatePointCcwMm,
  type BlockJudgeAlert,
  type BlockPortSpec,
  type BlockPreviewRoute,
  type BlockRectMm,
  type BlockRotationDeg,
  type CardinalSide,
  type ModuleBlock,
  type ModuleBlockVariant,
  type PlacedModuleBlock,
} from './moduleBlock.js';
import { computeMovedPartBoundsNm, isBoardEdgeOverhangPart, normalizeAngleDeg, normalizeRefKey } from './pcbPatch.js';
import type { Proposal } from './peripheralPolicy.js';
import { computePartRelativeTransform, pose, transformPartOffset } from './pose.js';
import {
  computeTwoPinSmdBodyGapNm,
  DEFAULT_VIA_SPEC_NM,
  route3DWithRustWorker,
  type Route3DConnectionInput,
  type Route3DObstacleInput,
  type Route3DPadInput,
  type RouteHint3DInput,
} from './rustCoreBridge.js';
import { resolveDefaultRoutingLayers, type Body, type Pin, type Scene } from './scene.js';

export interface BlockPartNudge {
  ref: string;
  dxMm?: number;
  dyMm?: number;
  xMm?: number;
  yMm?: number;
  /** Relative CCW rotation delta in degrees (90 / 180 / 270 / -90). */
  rotateDeg?: number;
  /** Absolute rotation in degrees (0 / 90 / 180 / 270). */
  rotationDeg?: number;
  layer?: 1 | 2;
}

export type BuiltinBlockStrategy =
  | 'block.ic_star_micro'
  | 'block.ic_bus_bank'
  | 'block.passive_array'
  | 'block.power_loop'
  | 'block.edge_connector_bank'
  | 'block.circular_array';

export interface SynthesizeBlockOptions {
  blockId: string;
  title?: string;
  refs: string[];
  anchorRef?: string;
  edgePreference?: CardinalSide | null;
  domain?: ModuleBlock['domain'];
  heatWeight?: number;
  netMeta?: Record<string, { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }>;
  /** Optional persisted project constraints (`net_rules`, `priority_targets`, `assembly_sides`, etc.). */
  constraints?: PcbConstraints | null;
  /** Optional project brief (enables decoupling/signal-class branch classification during Stage 1). */
  brief?: PcbBrief | null;
  /** Optional `physicalPlan` work order (`opening`, `boundaryPorts`, `subUnits`) driving street width & unit locality (P1-1). */
  physicalOrder?: BlockDeliveryOrderHint | null;
  /** Allow ONNX Micro + Rust `pcb_legalize` to flip eligible small SMD passives onto Bottom (Layer 2). */
  allowBottomFlip?: boolean;
  /** Optional target SMD placement layer for the block (`1` = Top, `2` = Bottom). */
  defaultLayer?: 1 | 2;
  /** Optional nearby already-placed block rectangles (block-local mm) treated as obstacles during Stage-1 layout/preview routing. */
  neighborObstacles?: ReadonlyArray<BlockRectMm>;
  /** Optional nearby already-placed bodies (block-local coordinates) whose pads/holes act as obstacles during Stage-1 preview routing. */
  neighborParts?: ReadonlyArray<Body>;
  /** Strategy-specific tuning parameters. */
  params?: Record<string, unknown>;
}

const r4 = (n: number) => Math.round(n * 10000) / 10000;
const finiteNum = (v: unknown, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/** Exact bounds offsets around component insertion point (handles asymmetric / pin-1 origin footprints!). */
function bodyOffsetsMm(b: Body): { left: number; right: number; bottom: number; top: number; w: number; h: number } {
  const left = (b.xNm - b.bounds.minXNm) / 1e6;
  const right = (b.bounds.maxXNm - b.xNm) / 1e6;
  const bottom = (b.yNm - b.bounds.minYNm) / 1e6;
  const top = (b.bounds.maxYNm - b.yNm) / 1e6;
  return {
    left,
    right,
    bottom,
    top,
    w: Math.max(0.6, left + right),
    h: Math.max(0.6, bottom + top),
  };
}

function resolveModuleBodies(scene: Scene, refs: readonly string[]): Body[] {
  const byRef = new Map<string, Body>();
  for (const p of scene.parts) byRef.set(normalizeRefKey(p.ref), p);
  const out: Body[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const k = normalizeRefKey(r);
    if (!k || seen.has(k)) continue;
    const body = byRef.get(k);
    if (body) {
      seen.add(k);
      out.push(body);
    }
  }
  return out;
}

function pickDefaultAnchor(bodies: readonly Body[], explicitAnchorRef?: string): Body {
  if (explicitAnchorRef) {
    const found = bodies.find((b) => normalizeRefKey(b.ref) === normalizeRefKey(explicitAnchorRef));
    if (found) return found;
  }
  // Prefer highest pin-count IC / active component, then largest footprint area
  return [...bodies].sort((a, b) => {
    const icA = /^(?:U|IC)\d*/i.test(a.ref) ? 1 : 0;
    const icB = /^(?:U|IC)\d*/i.test(b.ref) ? 1 : 0;
    if (icA !== icB) return icB - icA;
    if (a.pins.length !== b.pins.length) return b.pins.length - a.pins.length;
    const areaA = (a.bounds.maxXNm - a.bounds.minXNm) * (a.bounds.maxYNm - a.bounds.minYNm);
    const areaB = (b.bounds.maxXNm - b.bounds.minXNm) * (b.bounds.maxYNm - b.bounds.minYNm);
    return areaB - areaA;
  })[0];
}

function translateBodyNm(b: Body, dxNm: number, dyNm: number): Body {
  return {
    ...b,
    xNm: b.xNm + dxNm,
    yNm: b.yNm + dyNm,
    frame: {
      minXNm: b.frame.minXNm + dxNm,
      minYNm: b.frame.minYNm + dyNm,
      maxXNm: b.frame.maxXNm + dxNm,
      maxYNm: b.frame.maxYNm + dyNm,
    },
    bounds: {
      minXNm: b.bounds.minXNm + dxNm,
      minYNm: b.bounds.minYNm + dyNm,
      maxXNm: b.bounds.maxXNm + dxNm,
      maxYNm: b.bounds.maxYNm + dyNm,
    },
    pins: b.pins.map((p) => ({
      ...p,
      xNm: p.xNm + dxNm,
      yNm: p.yNm + dyNm,
      bounds: {
        minXNm: p.bounds.minXNm + dxNm,
        minYNm: p.bounds.minYNm + dyNm,
        maxXNm: p.bounds.maxXNm + dxNm,
        maxYNm: p.bounds.maxYNm + dyNm,
      },
    })),
    ...(b.holes?.length
      ? {
          holes: b.holes.map((h) => ({
            ...h,
            bounds: {
              minXNm: h.bounds.minXNm + dxNm,
              minYNm: h.bounds.minYNm + dyNm,
              maxXNm: h.bounds.maxXNm + dxNm,
              maxYNm: h.bounds.maxYNm + dyNm,
            },
          })),
        }
      : {}),
  };
}

/**
 * Create a clean, board-free virtual local Scene centered at `(0, 0)` with a generous
 * 240 × 240 mm virtual canvas and the module anchor parked at `(0, 0)`.
 * Peripherals are staged cleanly in a non-overlapping local ring around the anchor so
 * `Micro` / `RELAXED` never trip on out-of-board positions or collisions from LCEDA import!
 */
function buildVirtualLocalSceneForModule(
  scene: Scene,
  bodies: readonly Body[],
  anchor: Body,
  neighborObstacles?: ReadonlyArray<BlockRectMm>,
): Scene {
  const halfNm = 120_000_000; // ±120 mm virtual canvas
  const anchorDx = -anchor.xNm;
  const anchorDy = -anchor.yNm;
  const anchorLocal = { ...translateBodyNm(anchor, anchorDx, anchorDy), fixed: false };

  const aw = (anchor.bounds.maxXNm - anchor.bounds.minXNm) / 1e6;
  const ah = (anchor.bounds.maxYNm - anchor.bounds.minYNm) / 1e6;
  const ringRadiusMm = Math.max(6, Math.hypot(aw, ah) * 0.65 + 4);

  const others = bodies.filter((b) => b.id !== anchor.id);
  const localParts: Body[] = [anchorLocal];

  for (let i = 0; i < others.length; i++) {
    const p = others[i];
    const ang = (2 * Math.PI * i) / Math.max(1, others.length);
    const txNm = Math.round(ringRadiusMm * Math.cos(ang) * 1e6);
    const tyNm = Math.round(ringRadiusMm * Math.sin(ang) * 1e6);
    localParts.push({
      ...translateBodyNm(p, txNm - p.xNm, tyNm - p.yNm),
      fixed: false,
    });
  }

  const virtualObstacles: Scene['obstacles'] = [];
  if (neighborObstacles?.length) {
    for (let i = 0; i < neighborObstacles.length; i++) {
      const obs = neighborObstacles[i];
      if (
        !Number.isFinite(obs.minX) ||
        !Number.isFinite(obs.minY) ||
        !Number.isFinite(obs.maxX) ||
        !Number.isFinite(obs.maxY) ||
        obs.maxX <= obs.minX ||
        obs.maxY <= obs.minY
      ) {
        continue;
      }
      virtualObstacles.push({
        id: `neighbor_obs_${i}`,
        type: 'Keepout',
        net: '',
        layer: obs.layer === 1 ? 1 : obs.layer === 2 ? 2 : 12,
        bounds: {
          minXNm: Math.round(obs.minX * 1e6),
          minYNm: Math.round(obs.minY * 1e6),
          maxXNm: Math.round(obs.maxX * 1e6),
          maxYNm: Math.round(obs.maxY * 1e6),
        },
      });
    }
  }

  return {
    ...scene,
    board: { minXNm: -halfNm, minYNm: -halfNm, maxXNm: halfNm, maxYNm: halfNm },
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: -halfNm, yNm: -halfNm },
      { xNm: halfNm, yNm: -halfNm },
      { xNm: halfNm, yNm: halfNm },
      { xNm: -halfNm, yNm: halfNm },
    ],
    boardHoles: [],
    selected: localParts.map((p) => p.id),
    parts: localParts,
    obstacles: virtualObstacles,
    silk: [],
  };
}

/**
 * Fallback deterministic pin-aware radial packing when `Micro` isn't applicable
 * (e.g. single-part block, connector + 2 ESD diodes without standard IC star nets).
 */
function buildPinAwareCompactPoses(
  bodies: readonly Body[],
  anchor: Body,
  gapMm = 0.55,
): Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> {
  const placed: Array<{
    ref: string;
    xMm: number;
    yMm: number;
    rotationDeg: number;
    layer: 1 | 2;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }> = [];

  const addPlaced = (b: Body, xMm: number, yMm: number, rotDeg: number) => {
    // Keep existing orientation bounds (deltaRot === 0) without double-swapping w/h!
    const off = bodyOffsetsMm(b);
    placed.push({
      ref: b.ref,
      xMm: r4(xMm),
      yMm: r4(yMm),
      rotationDeg: rotDeg,
      layer: b.layer === 2 ? 2 : 1,
      minX: xMm - off.left,
      minY: yMm - off.bottom,
      maxX: xMm + off.right,
      maxY: yMm + off.top,
    });
  };

  addPlaced(anchor, 0, 0, normalizeAngleDeg(anchor.rotation));
  const anchorPinByNet = new Map<string, { x: number; y: number }>();
  for (const pin of anchor.pins) {
    if (!pin.net) continue;
    anchorPinByNet.set(pin.net, {
      x: (pin.xNm - anchor.xNm) / 1e6,
      y: (pin.yNm - anchor.yNm) / 1e6,
    });
  }

  const fitsOffsets = (
    cx: number,
    cy: number,
    off: { left: number; right: number; bottom: number; top: number },
  ): boolean => {
    const minX = cx - off.left;
    const minY = cy - off.bottom;
    const maxX = cx + off.right;
    const maxY = cy + off.top;
    for (const o of placed) {
      if (
        !(
          maxX + gapMm <= o.minX + 1e-6 ||
          o.maxX + gapMm <= minX + 1e-6 ||
          maxY + gapMm <= o.minY + 1e-6 ||
          o.maxY + gapMm <= minY + 1e-6
        )
      ) {
        return false;
      }
    }
    return true;
  };

  const others = bodies.filter((b) => b.id !== anchor.id);
  for (const b of others) {
    // Target point: average of anchor pins sharing a non-GND net with `b`
    let tx = 0;
    let ty = 0;
    let cnt = 0;
    for (const pin of b.pins) {
      if (!pin.net || /^(?:gnd|agnd|dgnd|pgnd|vss)$/i.test(pin.net)) continue;
      const ap = anchorPinByNet.get(pin.net);
      if (ap) {
        tx += ap.x;
        ty += ap.y;
        cnt++;
      }
    }
    if (cnt > 0) {
      tx /= cnt;
      ty /= cnt;
    }

    const off = bodyOffsetsMm(b);
    const rot = normalizeAngleDeg(b.rotation);
    let chosen: { x: number; y: number } | null = null;
    for (let ring = 1; ring <= 40 && !chosen; ring++) {
      const step = 0.6;
      const dist = ring * step;
      let bestDist = Infinity;
      for (let k = 0; k < 24; k++) {
        const ang = (2 * Math.PI * k) / 24;
        const cx = r4(tx + dist * Math.cos(ang));
        const cy = r4(ty + dist * Math.sin(ang));
        if (!fitsOffsets(cx, cy, off)) continue;
        const score = Math.hypot(cx - tx, cy - ty) + 0.15 * Math.hypot(cx, cy);
        if (score < bestDist) {
          bestDist = score;
          chosen = { x: cx, y: cy };
        }
      }
    }
    addPlaced(b, chosen?.x ?? placed.length * 3, chosen?.y ?? 0, rot);
  }

  return placed.map(({ ref, xMm, yMm, rotationDeg, layer }) => ({ ref, xMm, yMm, rotationDeg, layer }));
}

/**
 * Builtin `block.ic_star_micro`: runs real `Micro + Micro-Judge + Rust RELAXED` in a
 * board-free local `(0, 0)` canvas, returning a non-rectangular `ModuleBlock` with
 * winning + Corridor-NMS alternate variants!
 */
export async function synthesizeIcStarMicroBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions & {
    microTier?: MicroPlacerOptions['tier'];
    judgeMode?: MicroPlacerOptions['judgeMode'];
  },
): Promise<ModuleBlock> {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`模块 ${opts.blockId} 在当前 PCB 快照中未找到任何有效器件`);
  }
  const anchor = pickDefaultAnchor(bodies, opts.anchorRef);
  const virtualScene = buildVirtualLocalSceneForModule(scene, bodies, anchor, opts.neighborObstacles);
  const variants: ModuleBlockVariant[] = [];
  let microStatus: ModuleBlock['microStatus'] = bodies.length >= 2 ? 'fallback_compact' : 'not_applicable';
  let microFallbackReason: string | undefined;

  if (bodies.length >= 2) {
    try {
      const res = await buildMicroHybridProposal(virtualScene, undefined, {
        tier: opts.microTier ?? 'fast',
        judgeMode: opts.judgeMode ?? 'balanced',
        moduleScope: { anchorRef: anchor.ref, refs: bodies.map((b) => b.ref) },
        constraints: opts.constraints ?? null,
        ...(opts.allowBottomFlip !== undefined ? { allowBottomFlip: opts.allowBottomFlip } : {}),
      });
      if (res?.plan) {
        microStatus = 'neural_winner';
        const mapAlerts = (alerts?: ReadonlyArray<MicroJudgeDefectAlert>): BlockJudgeAlert[] | undefined =>
          alerts?.length
            ? alerts.map((a) => ({
                code: a.defect,
                ref: a.ref,
                severity: a.severity === 'high' ? 'error' : 'warn',
                message: a.hint,
                suggestedAction:
                  a.defect === 'pad_polarity_flipped' || a.defect === 'self_gnd_blocking'
                    ? 'rotate 180°'
                    : undefined,
              }))
            : undefined;

        const proposalToVariant = (
          plan: typeof res.plan,
          variantId: string,
          label: string,
          judgeScore?: number,
          judgeAlertCount?: number,
          judgeSummary?: string,
          judgeAlerts?: BlockJudgeAlert[],
        ): ModuleBlockVariant => {
          const moveById = new Map(plan.moves.map((m) => [m.id, m]));
          const poses = virtualScene.parts.map((vp) => {
            const m = moveById.get(vp.id);
            const moved = m ? pose(vp, m) : vp;
            return {
              ref: moved.ref,
              xMm: r4(moved.xNm / 1e6),
              yMm: r4(moved.yNm / 1e6),
              rotationDeg: normalizeAngleDeg(moved.rotation),
              layer: (moved.layer === 2 ? 2 : 1) as 1 | 2,
            };
          });
          return buildModuleBlockVariantFromPoses({
            scene,
            variantId,
            label,
            poses,
            netMeta: opts.netMeta,
            judgeScore,
            judgeAlertCount,
            judgeSummary,
            judgeAlerts,
          });
        };

        variants.push(
          proposalToVariant(
            res.plan,
            'v_micro_best',
            `Micro winner (${res.micro.winnerSource})`,
            res.winnerJudge?.pref_score,
            res.winnerJudge?.alerts?.length,
            res.winnerJudge ? `${res.winnerJudge.status} (pref=${res.winnerJudge.pref_score}, alerts=${res.winnerJudge.alerts.length})` : undefined,
            mapAlerts(res.winnerJudge?.alerts),
          ),
        );

        for (let i = 0; i < Math.min(2, res.alternates?.length ?? 0); i++) {
          const alt = res.alternates![i];
          variants.push(
            proposalToVariant(
              alt.plan,
              `v_alt_${i + 1}`,
              alt.label,
              alt.judgeReport?.pref_score ?? alt.comp?.prefScore ?? undefined,
              alt.judgeReport?.alerts?.length,
              alt.judgeReport
                ? `${alt.judgeReport.status} (pref=${alt.judgeReport.pref_score}, alerts=${alt.judgeReport.alerts.length})`
                : undefined,
              mapAlerts(alt.judgeReport?.alerts),
            ),
          );
        }
      } else {
        microFallbackReason = 'Micro neural runtime returned no legal candidate';
      }
    } catch (err) {
      microFallbackReason = err instanceof Error ? err.message : String(err);
    }
  }

  if (variants.length === 0) {
    const fallbackPoses = buildPinAwareCompactPoses(bodies, anchor);
    variants.push(
      buildModuleBlockVariantFromPoses({
        scene,
        variantId: 'v_compact_fallback',
        label: 'Deterministic pin-aware compact',
        poses: fallbackPoses,
        netMeta: opts.netMeta,
      }),
    );
  }

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.ic_star_micro',
    refs: bodies.map((b) => b.ref),
    anchorRef: anchor.ref,
    edgePreference: opts.edgePreference ?? null,
    domain: opts.domain ?? 'digital',
    heatWeight: opts.heatWeight ?? 0,
    activeVariantId: variants[0].variantId,
    variants,
    microStatus,
    ...(microFallbackReason ? { microFallbackReason } : {}),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Builtin `block.passive_array`: deterministic multi-row & single-row linear passive/IO bank
 * (emits BOTH compact multi-row and linear wide variants for Macro Tetris choice!).
 */
export function synthesizePassiveArrayBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions,
): ModuleBlock {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`模块 ${opts.blockId} 未找到任何有效器件`);
  }
  const gapMm = Math.max(0.25, finiteNum(opts.params?.gap_mm, 0.55));
  const sorted = [...bodies].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));

  const packGrid = (cols: number, variantId: string, label: string): ModuleBlockVariant => {
    const poses: Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> = [];
    let curX = 0;
    let curY = 0;
    let rowMaxH = 0;
    for (let i = 0; i < sorted.length; i++) {
      const b = sorted[i];
      const col = i % cols;
      if (col === 0 && i > 0) {
        curX = 0;
        curY -= rowMaxH + gapMm;
        rowMaxH = 0;
      }
      const off = bodyOffsetsMm(b);
      poses.push({
        ref: b.ref,
        xMm: r4(curX + off.left),
        yMm: r4(curY - off.top),
        rotationDeg: normalizeAngleDeg(b.rotation),
        layer: b.layer === 2 ? 2 : 1,
      });
      curX += off.w + gapMm;
      if (off.h > rowMaxH) rowMaxH = off.h;
    }
    return buildModuleBlockVariantFromPoses({
      scene,
      variantId,
      label,
      poses,
      netMeta: opts.netMeta,
    });
  };

  const explicitCols = Number(opts.params?.cols);
  const compactCols =
    Number.isFinite(explicitCols) && explicitCols >= 1
      ? Math.round(explicitCols)
      : Math.max(1, Math.ceil(Math.sqrt(sorted.length)));
  const variants: ModuleBlockVariant[] = [
    packGrid(compactCols, 'v_grid', `Compact ${compactCols}-col array`),
  ];
  if (sorted.length > 2 && compactCols !== sorted.length) {
    variants.push(packGrid(sorted.length, 'v_strip', 'Single-row linear strip'));
  }

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.passive_array',
    refs: sorted.map((b) => b.ref),
    edgePreference: opts.edgePreference ?? null,
    domain: opts.domain ?? 'neutral',
    heatWeight: opts.heatWeight ?? 0,
    activeVariantId: variants[0].variantId,
    variants,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Builtin `block.ic_bus_bank`: Routing-street-aware multi-IC logic/driver/decoder/memory bank synthesizer.
 *
 * Solves the classic SOP/TSSOP/QFP multi-IC congestion collapse where naive compact packing leaves
 * only 1.5~2.5 mm between facing pin rows and jams decoupling caps right into the bus corridor:
 *  1. Signal-flow row tiering + 3-pass 1D Barycenter Min-Crossing column ordering (eliminates X-spaghetti);
 *  2. Per-IC horizontal alignment + 0°/180° (or 90°/270°) pin-side flip optimizing toward upstream/downstream rows;
 *  3. Bus-bandwidth-driven inter-row routing streets (`street_mm = max(3.5, ceil(N_bus * pitch / 2) + 1.8)`);
 *  4. Strict "off-street" placement of decoupling caps & pull-ups on IC East/West flanks (or Bottom on double-sided boards),
 *     keeping North/South pin-face bus corridors 100% open for parallel trunks and via landing strips.
 */
export function synthesizeIcBusBankBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions,
): ModuleBlock {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`模块 ${opts.blockId} 在当前 PCB 快照中未找到任何有效器件`);
  }

  const isGlobalPowerOrGnd = (net: string): boolean => {
    const u = net.trim().toUpperCase();
    if (!u) return true;
    return /^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|EARTH|CHASSIS|0V|VCC|VDD|VBUS|VIN|VBAT|VSYS|VREF|3V3|5V|1V8|12V|24V)(?:$|[_+-])/.test(
      u,
    );
  };

  const partSignalNets = (b: Body): Set<string> => {
    const s = new Set<string>();
    for (const p of b.pins) {
      const n = (p.net ?? '').trim();
      if (n && !isGlobalPowerOrGnd(n)) s.add(n.toUpperCase());
    }
    return s;
  };
  const partAllNonGndNets = (b: Body): Set<string> => {
    const s = new Set<string>();
    for (const p of b.pins) {
      const n = (p.net ?? '').trim();
      if (!n) continue;
      if (/^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|EARTH|CHASSIS|0V)(?:$|[_+-])/i.test(n)) continue;
      s.add(n.toUpperCase());
    }
    return s;
  };

  // 1. Partition into primary array ICs vs support passives (decoupling caps, pull-ups, RN* arrays, etc.)
  const primaryIcs = bodies.filter((b) => /^(?:U|IC)\d/i.test(b.ref) && b.pins.length >= 6);
  const ics =
    primaryIcs.length >= 1
      ? primaryIcs
      : bodies.filter((b) => b.pins.length >= 4);
  const icRefSet = new Set(ics.map((b) => normalizeRefKey(b.ref)));
  const supportParts = bodies.filter((b) => !icRefSet.has(normalizeRefKey(b.ref)));

  if (ics.length === 0) {
    return synthesizePassiveArrayBlock(scene, opts);
  }

  // Signal net sets per IC (excluding ultra-high-fanout global nets that touch > 80% of ICs unless few ICs)
  const rawSigByIc = new Map<string, Set<string>>();
  const netIcFreq = new Map<string, number>();
  for (const ic of ics) {
    const sigs = partSignalNets(ic);
    rawSigByIc.set(ic.id, sigs);
    for (const n of sigs) netIcFreq.set(n, (netIcFreq.get(n) ?? 0) + 1);
  }

  const pairSignalWeight = (a: Body, b: Body): number => {
    const sa = rawSigByIc.get(a.id);
    const sb = rawSigByIc.get(b.id);
    if (!sa || !sb) return 0;
    let w = 0;
    for (const n of sa) {
      if (!sb.has(n)) continue;
      const freq = netIcFreq.get(n) ?? 2;
      // Point-to-point & small fanout links weigh much higher than whole-bank clock/reset rails
      w += freq <= 2 ? 3.0 : freq <= 4 ? 1.5 : 0.4;
    }
    return w;
  };

  // Parse optional external port-side hints (e.g. `{ north: ['SEG_*'], south: ['DEC1_*'] }`)
  const parseHintNets = (raw: unknown): Set<string> => {
    const out = new Set<string>();
    if (Array.isArray(raw)) {
      for (const x of raw) {
        if (typeof x === 'string' && x.trim()) out.add(x.trim().toUpperCase());
      }
    }
    return out;
  };
  const hintsObj =
    opts.params?.port_side_hints &&
    typeof opts.params.port_side_hints === 'object' &&
    !Array.isArray(opts.params.port_side_hints)
      ? (opts.params.port_side_hints as Record<string, unknown>)
      : null;
  const northHintNets = parseHintNets(hintsObj?.north ?? hintsObj?.N);
  const southHintNets = parseHintNets(hintsObj?.south ?? hintsObj?.S);
  const matchesHint = (netUpper: string, hints: ReadonlySet<string>): boolean => {
    if (hints.size === 0) return false;
    if (hints.has(netUpper)) return true;
    for (const pat of hints) {
      if (pat.endsWith('*') && netUpper.startsWith(pat.slice(0, -1))) return true;
    }
    return false;
  };

  // Attach each support passive (decoupling cap / resistor / diode) to its strongest-connected IC,
  // balancing shared-VCC ties evenly across ICs (preferring numerically adjacent designator or fewest assigned caps).
  const refNum = (ref: string): number => {
    const m = /(\d+)$/.exec(ref.trim());
    return m ? Number(m[1]) : Number.NaN;
  };
  const attachedPassives = new Map<string, Body[]>();
  const subUnitByRef = new Map<string, string>();
  for (const su of opts.physicalOrder?.subUnits ?? []) {
    for (const r of su.refs) subUnitByRef.set(normalizeRefKey(r), su.unitId);
  }
  for (const ic of ics) attachedPassives.set(ic.id, []);
  const orphanPassives: Body[] = [];
  for (const sp of supportParts) {
    const spSig = partSignalNets(sp);
    const spAll = partAllNonGndNets(sp);
    const spNum = refNum(sp.ref);
    const spUnit = subUnitByRef.get(normalizeRefKey(sp.ref));
    let bestIc: Body | null = null;
    let bestScore = 0;
    let bestLoad = Infinity;
    let bestRefDist = Infinity;
    for (const ic of ics) {
      let sc = 0;
      if (spUnit && subUnitByRef.get(normalizeRefKey(ic.ref)) === spUnit) {
        sc += 50;
      }
      const icSig = rawSigByIc.get(ic.id)!;
      for (const n of spSig) {
        if (icSig.has(n)) sc += 10;
      }
      if (sc === 0) {
        const icAll = partAllNonGndNets(ic);
        for (const n of spAll) {
          if (icAll.has(n)) sc += 1;
        }
      }
      if (sc === 0) continue;
      const load = attachedPassives.get(ic.id)!.length;
      const icNum = refNum(ic.ref);
      const refDist = Number.isFinite(spNum) && Number.isFinite(icNum) ? Math.abs(spNum - icNum) : 1e6;
      if (
        sc > bestScore ||
        (sc === bestScore && (load < bestLoad || (load === bestLoad && refDist < bestRefDist)))
      ) {
        bestScore = sc;
        bestLoad = load;
        bestRefDist = refDist;
        bestIc = ic;
      }
    }
    if (bestIc) {
      attachedPassives.get(bestIc.id)!.push(sp);
    } else {
      orphanPassives.push(sp);
    }
  }
  // Distribute orphan passives evenly across ICs so none float into routing streets
  if (orphanPassives.length > 0) {
    for (let i = 0; i < orphanPassives.length; i++) {
      attachedPassives.get(ics[i % ics.length].id)!.push(orphanPassives[i]);
    }
  }

  // Exact bounds helper for a body rotated to `targetRot` on `targetLayer`
  const offsetsAtPose = (b: Body, rotDeg: number, layer: 1 | 2) => {
    const moved = computeMovedPartBoundsNm(b, 0, 0, normalizeAngleDeg(rotDeg), layer).bounds;
    const left = Math.max(0.1, -moved.minXNm / 1e6);
    const right = Math.max(0.1, moved.maxXNm / 1e6);
    const bottom = Math.max(0.1, -moved.minYNm / 1e6);
    const top = Math.max(0.1, moved.maxYNm / 1e6);
    return { left, right, bottom, top, w: left + right, h: bottom + top };
  };

  // Determine the horizontal-pin-row candidate rotations (`[0, 180]` or `[90, 270]`) for an IC
  const explicitIcRot =
    opts.params?.ic_rotation_deg !== undefined && Number.isFinite(Number(opts.params.ic_rotation_deg))
      ? normalizeAngleDeg(Number(opts.params.ic_rotation_deg))
      : undefined;
  const horizontalRotCandidates = (ic: Body): [number, number] => {
    if (explicitIcRot !== undefined) return [explicitIcRot, explicitIcRot];
    if (ic.pins.length < 4) return [0, 180];
    const xf0 = computePartRelativeTransform(ic.layer, normalizeAngleDeg(ic.rotation), 1, 0);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of ic.pins) {
      const [ox, oy] = transformPartOffset(p.xNm - ic.xNm, p.yNm - ic.yNm, xf0);
      if (ox < minX) minX = ox;
      if (ox > maxX) maxX = ox;
      if (oy < minY) minY = oy;
      if (oy > maxY) maxY = oy;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    // Dual-row SOP/TSSOP/DIP whose pin rows run horizontally along X already has spanX >= spanY at 0°
    return spanY > spanX * 1.15 ? [90, 270] : [0, 180];
  };

  // Order a single row by greedy max-connectivity chain (tie-breaking by numeric ref)
  const orderRowByChain = (rowIcs: Body[]): Body[] => {
    if (rowIcs.length <= 2) {
      return [...rowIcs].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    }
    // Start from the endpoint IC with lowest internal row degree (so chains read cleanly end-to-end)
    const remaining = [...rowIcs].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    let startIdx = 0;
    let bestDeg = Infinity;
    for (let i = 0; i < remaining.length; i++) {
      let deg = 0;
      for (let j = 0; j < remaining.length; j++) {
        if (i !== j) deg += pairSignalWeight(remaining[i], remaining[j]);
      }
      if (deg < bestDeg - 1e-6) {
        bestDeg = deg;
        startIdx = i;
      }
    }
    const ordered: Body[] = [remaining.splice(startIdx, 1)[0]];
    while (remaining.length > 0) {
      const prev = ordered[ordered.length - 1];
      let bestIdx = 0;
      let bestW = -1;
      for (let i = 0; i < remaining.length; i++) {
        const w = pairSignalWeight(prev, remaining[i]);
        if (w > bestW + 1e-6) {
          bestW = w;
          bestIdx = i;
        }
      }
      ordered.push(remaining.splice(bestIdx, 1)[0]);
    }
    return ordered;
  };

  // Partition `ics` into `numRows` signal-flow tiers + 3-sweep 1D Barycenter Min-Crossing ordering
  const buildLayeredRows = (numRows: number): Body[][] => {
    const clampedRows = Math.max(1, Math.min(numRows, ics.length));
    const sortedNumeric = [...ics].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
    if (clampedRows === 1) return [orderRowByChain(sortedNumeric)];

    // Score each IC along North(+1) vs South(-1) signal axis if port hints exist, else BFS from boundary seed
    const northPull = new Map<string, number>();
    let hasHintSignal = false;
    for (const ic of sortedNumeric) {
      let score = 0;
      for (const n of rawSigByIc.get(ic.id) ?? []) {
        if (matchesHint(n, northHintNets)) {
          score += 2;
          hasHintSignal = true;
        }
        if (matchesHint(n, southHintNets)) {
          score -= 2;
          hasHintSignal = true;
        }
      }
      northPull.set(ic.id, score);
    }

    let orderedForSlicing: Body[];
    if (hasHintSignal) {
      orderedForSlicing = [...sortedNumeric].sort(
        (a, b) =>
          (northPull.get(b.id) ?? 0) - (northPull.get(a.id) ?? 0) ||
          a.ref.localeCompare(b.ref, undefined, { numeric: true }),
      );
    } else {
      // Greedy connectivity-preserving linear order then balanced tier slicing
      orderedForSlicing = orderRowByChain(sortedNumeric);
    }

    const rows: Body[][] = Array.from({ length: clampedRows }, () => []);
    const basePerRow = Math.floor(orderedForSlicing.length / clampedRows);
    const extra = orderedForSlicing.length % clampedRows;
    let cursor = 0;
    for (let r = 0; r < clampedRows; r++) {
      const count = basePerRow + (r < extra ? 1 : 0);
      rows[r] = orderRowByChain(orderedForSlicing.slice(cursor, cursor + count));
      cursor += count;
    }

    // 3 forward + backward 1D Barycenter Min-Crossing sweeps across adjacent rows
    const sweepBarycenter = (targetIdx: number, refIdx: number) => {
      const refRow = rows[refIdx];
      const refPos = new Map<string, number>();
      const refDenom = Math.max(1, refRow.length - 1);
      refRow.forEach((ic, idx) => refPos.set(ic.id, refRow.length === 1 ? 0.5 : idx / refDenom));
      const curRow = rows[targetIdx];
      const curDenom = Math.max(1, curRow.length - 1);
      const scored = curRow.map((ic, idx) => {
        let num = 0;
        let den = 0;
        for (const other of refRow) {
          const w = pairSignalWeight(ic, other);
          if (w > 0) {
            num += w * (refPos.get(other.id) ?? 0.5);
            den += w;
          }
        }
        const curNorm = curRow.length === 1 ? 0.5 : idx / curDenom;
        return {
          ic,
          bary: den > 0 ? num / den : curNorm,
          hasLink: den > 0,
          origIdx: idx,
        };
      });
      scored.sort((a, b) => a.bary - b.bary || a.origIdx - b.origIdx);
      rows[targetIdx] = scored.map((s) => s.ic);
    };

    for (let pass = 0; pass < 3; pass++) {
      for (let r = 1; r < rows.length; r++) sweepBarycenter(r, r - 1);
      for (let r = rows.length - 2; r >= 0; r--) sweepBarycenter(r, r + 1);
    }

    return rows;
  };

  // P1-1: Drive IC column gap and minimum routing street width directly from `physicalPlan.opening` demand!
  const openingNeedMm =
    typeof opts.physicalOrder?.opening?.need_mm === 'number' && Number.isFinite(opts.physicalOrder.opening.need_mm)
      ? Math.max(0, opts.physicalOrder.opening.need_mm)
      : 0;
  const orderColGapFloorMm =
    openingNeedMm >= 3.0 ? r4(Math.min(2.6, 1.4 + (openingNeedMm - 2.0) * 0.15)) : 1.4;
  const orderStreetFloorMm =
    openingNeedMm > 0
      ? Math.min(11.0, Math.max(3.5, Math.ceil((openingNeedMm * 0.55 + 1.8) * 2) / 2))
      : 3.5;

  const baseColGapMm = Math.max(
    0.8,
    opts.params?.col_gap_mm !== undefined
      ? finiteNum(opts.params.col_gap_mm, 1.4)
      : orderColGapFloorMm,
  );
  const explicitRowStreetMm =
    opts.params?.row_street_mm !== undefined && Number.isFinite(Number(opts.params.row_street_mm))
      ? Math.max(1.5, Number(opts.params.row_street_mm))
      : undefined;
  const trackPitchMm = Math.max(0.25, finiteNum(opts.params?.track_pitch_mm, 0.35));
  const passiveGapMm = Math.max(0.35, finiteNum(opts.params?.passive_gap_mm, 0.55));
  const defaultLayer: 1 | 2 = opts.defaultLayer === 2 ? 2 : 1;
  const allowBottomPassives =
    opts.allowBottomFlip === true || opts.constraints?.assembly_sides === 'double_sided';

  const synthesizeLayoutForRows = (
    numRows: number,
    variantId: string,
    preferBottomDecaps = false,
  ): ModuleBlockVariant => {
    const rows = buildLayeredRows(numRows);
    const rowOfIc = new Map<string, number>();
    const colOfIc = new Map<string, number>();
    rows.forEach((row, rIdx) => {
      row.forEach((ic, cIdx) => {
        rowOfIc.set(ic.id, rIdx);
        colOfIc.set(ic.id, cIdx);
      });
    });

    // 2. Optimize each IC's pin-side rotation so pins face their strongest pull in BOTH ±Y (row above/below & N/S hints)
    //    AND ±X (same-row East/West neighbors AND East-flank attached support parts such as `RN*` resistor arrays)!
    const chosenRotByIc = new Map<string, number>();
    for (let r = 0; r < rows.length; r++) {
      for (let c = 0; c < rows[r].length; c++) {
        const ic = rows[r][c];
        const deps = attachedPassives.get(ic.id) ?? [];
        const eastFlankNets = new Set<string>();
        for (const sp of deps) {
          for (const n of partSignalNets(sp)) eastFlankNets.add(n);
        }
        const [rotA, rotB] = horizontalRotCandidates(ic);
        let sameRowShared = 0;
        for (const other of rows[r]) {
          if (other.id === ic.id) continue;
          const oSigs = rawSigByIc.get(other.id);
          if (!oSigs) continue;
          for (const n of rawSigByIc.get(ic.id) ?? []) {
            if (oSigs.has(n)) sameRowShared++;
          }
        }
        // When an IC has strong East-flank coupling (e.g. U60 -> RN15) or same-row bus coupling,
        // evaluate all 4 cardinal angles so its output pin row can directly face East/West toward the flank/neighbor!
        const hasStrongHorizPull = (eastFlankNets.size >= 2 || sameRowShared >= 2) && explicitIcRot === undefined;
        const rotCandidates =
          rotA === rotB
            ? [rotA]
            : hasStrongHorizPull
              ? [...new Set([rotA, rotB, normalizeAngleDeg(rotA + 90), normalizeAngleDeg(rotA + 270)])]
              : [rotA, rotB];
        if (rotCandidates.length <= 1) {
          chosenRotByIc.set(ic.id, rotCandidates[0] ?? 0);
          continue;
        }
        const scoreRot = (rot: number): number => {
          const xf = computePartRelativeTransform(ic.layer, normalizeAngleDeg(ic.rotation), defaultLayer, rot);
          let sc = 0;
          for (const pin of ic.pins) {
            const netU = (pin.net ?? '').trim().toUpperCase();
            if (!netU || isGlobalPowerOrGnd(netU)) continue;
            const [ox, oy] = transformPartOffset(pin.xNm - ic.xNm, pin.yNm - ic.yNm, xf);
            const rLen = Math.hypot(ox, oy);
            if (rLen < 100_000) continue;
            // Smooth unit direction projections (true outward facing strength along ±X / ±Y!)
            const ux = ox / rLen; // +1 = pure East, -1 = pure West
            const uy = oy / rLen; // +1 = pure North, -1 = pure South
            if (matchesHint(netU, northHintNets)) sc += uy * 2.0;
            if (matchesHint(netU, southHintNets)) sc -= uy * 2.0;
            // East-flank attached support parts (RN*, decoupling caps, series resistors) sit at +X of this IC!
            if (eastFlankNets.has(netU)) {
              sc += ux * 2.8;
            }
            // Score against connected ICs in rows above/below (±Y) and same-row left/right (±X)
            for (const other of ics) {
              if (other.id === ic.id) continue;
              if (!rawSigByIc.get(other.id)?.has(netU)) continue;
              const or = rowOfIc.get(other.id) ?? r;
              const oc = colOfIc.get(other.id) ?? c;
              if (or < r) sc += uy * 1.5;
              else if (or > r) sc -= uy * 1.5;
              if (or === r) {
                if (oc > c) sc += ux * 1.4;
                else if (oc < c) sc -= ux * 1.4;
              }
            }
          }
          return sc;
        };
        let bestRot = rotCandidates[0];
        let bestScore = scoreRot(bestRot);
        for (let k = 1; k < rotCandidates.length; k++) {
          const cand = rotCandidates[k];
          const s = scoreRot(cand);
          if (s > bestScore + 0.25) {
            bestScore = s;
            bestRot = cand;
          }
        }
        chosenRotByIc.set(ic.id, bestRot);
      }
    }

    // 3. Compute bus-bandwidth-driven inter-row routing streets between row r and row r+1
    const streetAfterRowMm: number[] = [];
    let maxBusNets = 0;
    let maxStreetMm = 0;
    for (let r = 0; r < rows.length - 1; r++) {
      const upperNets = new Set<string>();
      const lowerNets = new Set<string>();
      const rowSharedNets = new Set<string>();
      const rowNetSeen = new Set<string>();
      for (let k = 0; k <= r; k++) {
        for (const ic of rows[k]) {
          for (const n of partAllNonGndNets(ic)) upperNets.add(n);
        }
      }
      for (let k = r + 1; k < rows.length; k++) {
        for (const ic of rows[k]) {
          for (const n of partAllNonGndNets(ic)) lowerNets.add(n);
        }
      }
      for (const ic of [...rows[r], ...rows[r + 1]]) {
        for (const n of rawSigByIc.get(ic.id) ?? []) {
          if (rowNetSeen.has(n)) rowSharedNets.add(n);
          else rowNetSeen.add(n);
        }
      }
      const streetNets = new Set<string>(rowSharedNets);
      for (const n of upperNets) {
        if (lowerNets.has(n)) streetNets.add(n);
      }
      const nBus = streetNets.size;
      if (nBus > maxBusNets) maxBusNets = nBus;
      // 2-layer H/V sharing (~50% on Top street) + 1.8 mm pad-exit & via-band clearance,
      // floored by `physicalPlan.opening` channel demand (`orderStreetFloorMm`) when no explicit override is set!
      const autoStreet = Math.min(
        11.0,
        Math.max(orderStreetFloorMm, Math.ceil(((nBus * trackPitchMm) / 2.0) * 2) / 2 + 1.8),
      );
      const effectiveStreet = explicitRowStreetMm !== undefined ? explicitRowStreetMm : autoStreet;
      streetAfterRowMm.push(r4(effectiveStreet));
      if (effectiveStreet > maxStreetMm) maxStreetMm = effectiveStreet;
    }

    // 4. Place each row cleanly with OFF-STREET East-flank (or Bottom-layer) support passives!
    const poses: Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> = [];
    let rowTopY = 0;

    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const icMetrics = row.map((ic) => {
        const rot = chosenRotByIc.get(ic.id) ?? 0;
        const off = offsetsAtPose(ic, rot, defaultLayer);
        return { ic, rot, off };
      });
      const rowH = Math.max(2.0, ...icMetrics.map((m) => m.off.h));
      const rowCenterY = rowTopY - rowH * 0.5;
      let rowMinY = rowTopY - rowH;
      const rowMaxY = rowTopY;

      let cursorX = 0;
      for (const { ic, rot, off } of icMetrics) {
        const icX = r4(cursorX + off.left);
        // Align IC center to rowCenterY so North/South pin rows across the entire row form razor-straight streets!
        const icY = r4(rowCenterY + (off.bottom - off.top) * 0.5);
        poses.push({
          ref: ic.ref,
          xMm: icX,
          yMm: icY,
          rotationDeg: rot,
          layer: defaultLayer,
        });
        const icRightX = cursorX + off.w;
        let cellRightX = icRightX;

        // Place attached support passives strictly OFF-STREET:
        // - If double-sided & small 2-pin SMD decap, place on opposite copper layer under/beside IC;
        // - Otherwise stack vertically in East flank column(s) strictly within [rowMinY, rowMaxY]!
        const deps = attachedPassives.get(ic.id) ?? [];
        const topDeps: Body[] = [];
        const botDeps: Body[] = [];
        const oppositeLayer: 1 | 2 = defaultLayer === 1 ? 2 : 1;
        // Never place bottom-side SMD caps underneath a through-hole DIP/SIP IC footprint
        const icHasThroughHolePins = ic.pins.some((p) => p.layer === 12 || p.layer === 3);
        for (const sp of deps) {
          const spOff = bodyOffsetsMm(sp);
          const isSmallSmdCap =
            preferBottomDecaps &&
            allowBottomPassives &&
            !icHasThroughHolePins &&
            sp.pins.length <= 2 &&
            !sp.pins.some((p) => p.layer === 12 || p.layer === 3) &&
            Math.max(spOff.w, spOff.h) <= 4.0 &&
            !/^(?:SW|KEY|BTN|LED|J|P|CN)/i.test(sp.ref);
          if (isSmallSmdCap) botDeps.push(sp);
          else topDeps.push(sp);
        }

        // Bottom-layer decoupling passives centered cleanly inside IC footprint on opposite layer;
        // overflow any excess caps to topDeps instead of clamping onto overlapping coordinates!
        if (botDeps.length > 0) {
          let bx = cursorX + 0.6;
          for (const sp of botDeps) {
            const pRot = normalizeAngleDeg(sp.rotation);
            const pOff = offsetsAtPose(sp, pRot, oppositeLayer);
            if (bx + pOff.w > icRightX - 0.1) {
              topDeps.push(sp);
              continue;
            }
            poses.push({
              ref: sp.ref,
              xMm: r4(bx + pOff.left),
              yMm: r4(rowCenterY + (pOff.bottom - pOff.top) * 0.5),
              rotationDeg: pRot,
              layer: oppositeLayer,
            });
            bx += pOff.w + passiveGapMm;
          }
        }

        // Top-layer off-street East flank columns (strictly inside [rowMinY, rowMaxY] so N/S streets stay 100% open!)
        // P0: Evaluate all 4 cardinal angles (0/90/180/270) by exact pad-to-IC-pin HPWL + crossing count
        //     so resistor arrays (RN*) & passives ALWAYS face their connected IC pins instead of flipping backwards!
        if (topDeps.length > 0) {
          const icXf = computePartRelativeTransform(ic.layer, normalizeAngleDeg(ic.rotation), defaultLayer, rot);
          const icPinPosByNet = new Map<string, Array<[number, number]>>();
          for (const pin of ic.pins) {
            const nu = (pin.net ?? '').trim().toUpperCase();
            if (!nu || isGlobalPowerOrGnd(nu)) continue;
            const [ox, oy] = transformPartOffset((pin.xNm - ic.xNm) / 1e6, (pin.yNm - ic.yNm) / 1e6, icXf);
            const arr = icPinPosByNet.get(nu) ?? [];
            arr.push([icX + ox, icY + oy]);
            icPinPosByNet.set(nu, arr);
          }

          // Order flank passives from top (+Y) to bottom (-Y) by their connected IC pins' Y barycenter
          const orderedTopDeps = [...topDeps].sort((a, b) => {
            const avgY = (sp: Body): number => {
              let sum = 0;
              let cnt = 0;
              for (const pin of sp.pins) {
                const pts = icPinPosByNet.get((pin.net ?? '').trim().toUpperCase());
                if (pts) {
                  for (const [, py] of pts) {
                    sum += py;
                    cnt++;
                  }
                }
              }
              return cnt > 0 ? sum / cnt : rowCenterY;
            };
            return avgY(b) - avgY(a) || a.ref.localeCompare(b.ref, undefined, { numeric: true });
          });

          const countSegCrossings = (segs: Array<[number, number, number, number]>): number => {
            const ccw = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number) =>
              (cy - ay) * (bx - ax) - (by - ay) * (cx - ax);
            let hits = 0;
            for (let i = 0; i < segs.length; i++) {
              const [a1, a2, b1, b2] = segs[i];
              for (let j = i + 1; j < segs.length; j++) {
                const [c1, c2, d1, d2] = segs[j];
                if (
                  (Math.hypot(a1 - c1, a2 - c2) < 1e-3) ||
                  (Math.hypot(a1 - d1, a2 - d2) < 1e-3) ||
                  (Math.hypot(b1 - c1, b2 - c2) < 1e-3) ||
                  (Math.hypot(b1 - d1, b2 - d2) < 1e-3)
                ) {
                  continue;
                }
                const d1v = ccw(a1, a2, b1, b2, c1, c2);
                const d2v = ccw(a1, a2, b1, b2, d1, d2);
                const d3v = ccw(c1, c2, d1, d2, a1, a2);
                const d4v = ccw(c1, c2, d1, d2, b1, b2);
                if (((d1v > 1e-6 && d2v < -1e-6) || (d1v < -1e-6 && d2v > 1e-6)) &&
                    ((d3v > 1e-6 && d4v < -1e-6) || (d3v < -1e-6 && d4v > 1e-6))) {
                  hits++;
                }
              }
            }
            return hits;
          };

          let colX = icRightX + passiveGapMm;
          let colY = rowMaxY;
          let colMaxW = 0;
          for (const sp of orderedTopDeps) {
            const cands = [0, 90, 180, 270].map((candRot) => {
              const pOff = offsetsAtPose(sp, candRot, defaultLayer);
              const useNewCol = colY - pOff.h < rowMinY - 0.05 && colMaxW > 0;
              const px = (useNewCol ? colX + colMaxW + passiveGapMm : colX) + pOff.left;
              const py = (useNewCol ? rowMaxY : colY) - pOff.top;
              const spXf = computePartRelativeTransform(sp.layer, normalizeAngleDeg(sp.rotation), defaultLayer, candRot);
              const segs: Array<[number, number, number, number]> = [];
              let hpwl = 0;
              let backFacePen = 0;
              for (const pin of sp.pins) {
                const nu = (pin.net ?? '').trim().toUpperCase();
                if (!nu || isGlobalPowerOrGnd(nu)) continue;
                const [ox, oy] = transformPartOffset((pin.xNm - sp.xNm) / 1e6, (pin.yNm - sp.yNm) / 1e6, spXf);
                const pinX = px + ox;
                const pinY = py + oy;
                const targets = icPinPosByNet.get(nu);
                if (targets && targets.length > 0) {
                  let bestT = targets[0];
                  let bestD = Infinity;
                  for (const t of targets) {
                    const d = Math.hypot(t[0] - pinX, t[1] - pinY);
                    if (d < bestD) {
                      bestD = d;
                      bestT = t;
                    }
                  }
                  hpwl += bestD;
                  segs.push([pinX, pinY, bestT[0], bestT[1]]);
                  // Penalize pins pointing away from their connected IC pin across the component's own body
                  if (ox * (bestT[0] - px) + oy * (bestT[1] - py) < -0.05) {
                    backFacePen += 2.5;
                  }
                }
              }
              const crossings = countSegCrossings(segs);
              const widthTieBreaker = pOff.w * 0.12 + (pOff.h > rowH + 0.6 ? 1.5 : 0);
              const cost = crossings * 6.0 + backFacePen + hpwl + widthTieBreaker;
              return { candRot, pOff, cost, segCount: segs.length };
            });

            let bestCand = cands[0];
            if (cands.some((c) => c.segCount > 0)) {
              cands.sort((a, b) => a.cost - b.cost);
              bestCand = cands[0];
            } else {
              // No IC signal pin ties (e.g. standalone bypass cap): prefer narrower column width
              const off0 = cands[0].pOff;
              const off90 = cands[1].pOff;
              bestCand = off90.w + 0.05 < off0.w && off90.h <= rowH + 0.4 ? cands[1] : cands[0];
            }

            const pickRot = bestCand.candRot;
            const pOff = bestCand.pOff;

            if (colY - pOff.h < rowMinY - 0.05 && colMaxW > 0) {
              // Start next flank column Eastward rather than spilling into the South routing street!
              colX += colMaxW + passiveGapMm;
              colY = rowMaxY;
              colMaxW = 0;
            }
            const placedBotY = colY - pOff.h;
            if (placedBotY < rowMinY) rowMinY = placedBotY;
            poses.push({
              ref: sp.ref,
              xMm: r4(colX + pOff.left),
              yMm: r4(colY - pOff.top),
              rotationDeg: pickRot,
              layer: defaultLayer,
            });
            colY -= pOff.h + passiveGapMm;
            if (pOff.w > colMaxW) colMaxW = pOff.w;
          }
          cellRightX = Math.max(cellRightX, colX + colMaxW);
        }

        cursorX = cellRightX + baseColGapMm;
      }

      if (r < rows.length - 1) {
        rowTopY = rowMinY - streetAfterRowMm[r];
      }
    }

    const streetDesc =
      streetAfterRowMm.length > 0
        ? `street=${maxStreetMm.toFixed(1)}mm, ${maxBusNets} bus nets`
        : 'single-row open N/S streets';
    return buildModuleBlockVariantFromPoses({
      scene,
      variantId,
      label: `IC bus-bank ${rows.length}row (${ics.length} ICs, ${streetDesc}${preferBottomDecaps ? ', bot-decap' : ''})`,
      poses,
      netMeta: opts.netMeta,
    });
  };

  const explicitRows = Number(opts.params?.rows);
  const explicitCols = Number(opts.params?.cols);
  const defaultRows =
    Number.isFinite(explicitRows) && explicitRows >= 1
      ? Math.min(ics.length, Math.round(explicitRows))
      : Number.isFinite(explicitCols) && explicitCols >= 1
        ? Math.max(1, Math.ceil(ics.length / Math.round(explicitCols)))
        : ics.length <= 4
          ? 1
          : ics.length <= 10
            ? 2
            : Math.min(4, Math.ceil(ics.length / 6));

  const variants: ModuleBlockVariant[] = [
    synthesizeLayoutForRows(defaultRows, 'v_bus_bank_balanced', false),
  ];
  if (defaultRows > 1 && ics.length <= 10) {
    variants.push(synthesizeLayoutForRows(1, 'v_bus_bank_single_row', false));
  } else if (defaultRows === 1 && ics.length >= 4) {
    variants.push(synthesizeLayoutForRows(2, 'v_bus_bank_2row', false));
  }
  if (allowBottomPassives && supportParts.length >= 2) {
    variants.push(synthesizeLayoutForRows(defaultRows, 'v_bus_bank_bot_decap', true));
  }

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.ic_bus_bank',
    refs: bodies.map((b) => b.ref),
    anchorRef: ics[0]?.ref,
    edgePreference: opts.edgePreference ?? null,
    domain: opts.domain ?? 'digital',
    heatWeight: opts.heatWeight ?? 0,
    activeVariantId: variants[0].variantId,
    variants,
    createdAt: new Date().toISOString(),
  };
}

export interface IcStreetTightPair {
  refA: string;
  refB: string;
  axis: 'row' | 'col';
  gapMm: number;
  recommendedStreetMm: number;
}

export interface IcStreetDensityAudit {
  icCount: number;
  tightStreetCount: number;
  passivesBlockingStreetCount: number;
  tightStreets: IcStreetTightPair[];
  passivesBlockingStreets: string[];
  boardUtilizationPct?: number;
  shouldRelaxLayout: boolean;
  warning?: string;
}

export interface IcStreetAuditPartInput {
  ref: string;
  layer: number;
  pinCount: number;
  boundsMm: { minX: number; minY: number; maxX: number; maxY: number };
  nonGndNetCount: number;
}

/**
 * Fast (<2 ms) deterministic pre-landing & pre-routing IC street density audit.
 * Catches the classic "40% empty board + 1.5~2.5 mm crammed IC rows stuffed with passives" trap
 * BEFORE Stage 2 lands or BEFORE Stage 3 burns 20 rounds of routing whack-a-mole!
 */
export function auditIcStreetDensity(
  items: ReadonlyArray<IcStreetAuditPartInput>,
  opts: {
    boardAreaMm2?: number;
    occupiedAreaMm2?: number;
    minRowStreetMm?: number;
  } = {},
): IcStreetDensityAudit {
  const minRowStreetMm = opts.minRowStreetMm ?? 3.0;
  const isMultiPinIc = (it: IcStreetAuditPartInput) =>
    it.pinCount >= 8 || (it.pinCount >= 6 && /^(?:U|IC)\d/i.test(it.ref));
  const isSmallPassive = (it: IcStreetAuditPartInput) =>
    it.pinCount > 0 && it.pinCount <= 3 && /^(?:C|R|L|FB|D)\d/i.test(it.ref);

  const ics = items.filter(isMultiPinIc);
  const passives = items.filter(isSmallPassive);
  const tightStreets: IcStreetTightPair[] = [];
  const blockingPassiveSet = new Set<string>();

  for (let i = 0; i < ics.length; i++) {
    const a = ics[i];
    const aW = Math.max(0.5, a.boundsMm.maxX - a.boundsMm.minX);
    const aH = Math.max(0.5, a.boundsMm.maxY - a.boundsMm.minY);
    for (let j = i + 1; j < ics.length; j++) {
      const b = ics[j];
      if (a.layer !== b.layer) continue;
      const bW = Math.max(0.5, b.boundsMm.maxX - b.boundsMm.minX);
      const bH = Math.max(0.5, b.boundsMm.maxY - b.boundsMm.minY);

      const ovX = Math.min(a.boundsMm.maxX, b.boundsMm.maxX) - Math.max(a.boundsMm.minX, b.boundsMm.minX);
      const ovY = Math.min(a.boundsMm.maxY, b.boundsMm.maxY) - Math.max(a.boundsMm.minY, b.boundsMm.minY);
      const gapX = Math.max(0, Math.max(a.boundsMm.minX - b.boundsMm.maxX, b.boundsMm.minX - a.boundsMm.maxX));
      const gapY = Math.max(0, Math.max(a.boundsMm.minY - b.boundsMm.maxY, b.boundsMm.minY - a.boundsMm.maxY));

      // Row-to-row facing IC pair (overlapping along X, separated vertically along Y)
      if (ovX >= Math.min(2.0, Math.min(aW, bW) * 0.45) && gapY < 4.0) {
        const streetMinY = Math.min(a.boundsMm.maxY, b.boundsMm.maxY);
        const streetMaxY = Math.max(a.boundsMm.minY, b.boundsMm.minY);
        const streetMinX = Math.max(a.boundsMm.minX, b.boundsMm.minX) - 0.5;
        const streetMaxX = Math.min(a.boundsMm.maxX, b.boundsMm.maxX) + 0.5;
        // Detect passives crammed right inside the narrow facing street between IC rows
        if (streetMaxY > streetMinY + 0.2) {
          for (const p of passives) {
            if (p.layer !== a.layer) continue;
            const pcx = (p.boundsMm.minX + p.boundsMm.maxX) * 0.5;
            const pcy = (p.boundsMm.minY + p.boundsMm.maxY) * 0.5;
            if (pcx >= streetMinX && pcx <= streetMaxX && pcy >= streetMinY && pcy <= streetMaxY) {
              blockingPassiveSet.add(p.ref);
            }
          }
        }
        const combinedNets = a.nonGndNetCount + b.nonGndNetCount;
        if (gapY < minRowStreetMm && (gapY < 2.2 || combinedNets >= 10)) {
          const recStreet = Math.min(7.0, Math.max(3.8, Math.round((combinedNets * 0.16 + 2.0) * 2) / 2));
          tightStreets.push({
            refA: a.ref,
            refB: b.ref,
            axis: 'row',
            gapMm: Math.round(gapY * 100) / 100,
            recommendedStreetMm: recStreet,
          });
        }
      } else if (ovY >= Math.min(2.0, Math.min(aH, bH) * 0.45) && gapX < 1.2) {
        // Side-by-side ICs packed < 1.2 mm apart (zero room for flanking passives or vertical vias)
        tightStreets.push({
          refA: a.ref,
          refB: b.ref,
          axis: 'col',
          gapMm: Math.round(gapX * 100) / 100,
          recommendedStreetMm: 1.8,
        });
      }
    }
  }

  tightStreets.sort((x, y) => x.gapMm - y.gapMm);
  const boardUtilizationPct =
    typeof opts.boardAreaMm2 === 'number' &&
    opts.boardAreaMm2 > 1 &&
    typeof opts.occupiedAreaMm2 === 'number'
      ? Math.round((opts.occupiedAreaMm2 / opts.boardAreaMm2) * 1000) / 10
      : undefined;

  const hasBoardSlack = boardUtilizationPct === undefined || boardUtilizationPct < 60;
  const rowTightStreets = tightStreets.filter((t) => t.axis === 'row');
  const rowTightCount = rowTightStreets.length;
  const shouldRelaxLayout =
    hasBoardSlack &&
    (rowTightCount >= 2 ||
      blockingPassiveSet.size >= 2 ||
      (rowTightCount >= 1 && rowTightStreets[0].gapMm < 2.0));

  let warning: string | undefined;
  if (shouldRelaxLayout) {
    const sample = tightStreets
      .slice(0, 3)
      .map((t) => `${t.refA}↔${t.refB}(${t.gapMm}mm,建议≥${t.recommendedStreetMm}mm)`)
      .join('、');
    const utilPart =
      boardUtilizationPct !== undefined
        ? `当前板面利用率仅 ${boardUtilizationPct}%（尚有大片空地），但`
        : '';
    const passivePart =
      blockingPassiveSet.size > 0
        ? `，且 ${blockingPassiveSet.size} 颗阻容（${[...blockingPassiveSet].slice(0, 5).join(', ')}）塞在芯片引脚排间的走廊缝里`
        : '';
    warning =
      `[过密布线走廊预警] ${utilPart}检测到 ${tightStreets.length} 处多脚 IC 排间净距过窄（${sample || '行距<3.0mm'}）${passivePart}。` +
      `落盘后极易陷入跨板长网布线死胡同！强烈建议先用 block.ic_bus_bank（增大 row_street_mm 至 4.5~6.0 mm、阻容离街）或 eda_pcb_block_pack(dynamic_streets=true) / place.rework_region 疏散芯片排，切勿带着过密布局硬扛布线。`;
  }

  return {
    icCount: ics.length,
    tightStreetCount: tightStreets.length,
    passivesBlockingStreetCount: blockingPassiveSet.size,
    tightStreets: tightStreets.slice(0, 12),
    passivesBlockingStreets: [...blockingPassiveSet].slice(0, 12),
    ...(boardUtilizationPct !== undefined ? { boardUtilizationPct } : {}),
    shouldRelaxLayout,
    ...(warning ? { warning } : {}),
  };
}

/** Convenience wrapper running `auditIcStreetDensity` directly on an in-board `Scene`. */
export function auditSceneIcStreetDensity(scene: Scene): IcStreetDensityAudit {
  const isGnd = (net: string) =>
    /^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|EARTH|CHASSIS|0V)(?:$|[_+-])/i.test(net.trim());
  let occupiedAreaMm2 = 0;
  const items: IcStreetAuditPartInput[] = [];
  for (const p of scene.parts) {
    if (p.addIntoBom === false && p.pins.length === 0) continue;
    const minX = p.bounds.minXNm / 1e6;
    const minY = p.bounds.minYNm / 1e6;
    const maxX = p.bounds.maxXNm / 1e6;
    const maxY = p.bounds.maxYNm / 1e6;
    // Only consider parts actually placed inside the board envelope
    if (
      p.bounds.maxXNm < scene.board.minXNm ||
      p.bounds.minXNm > scene.board.maxXNm ||
      p.bounds.maxYNm < scene.board.minYNm ||
      p.bounds.minYNm > scene.board.maxYNm
    ) {
      continue;
    }
    occupiedAreaMm2 += Math.max(0, (maxX - minX) * (maxY - minY));
    const nonGnd = new Set<string>();
    for (const pin of p.pins) {
      const n = (pin.net ?? '').trim();
      if (n && !isGnd(n)) nonGnd.add(n.toUpperCase());
    }
    items.push({
      ref: p.ref,
      layer: p.layer === 2 ? 2 : 1,
      pinCount: p.pins.length,
      boundsMm: { minX, minY, maxX, maxY },
      nonGndNetCount: nonGnd.size,
    });
  }
  const boardAreaMm2 =
    scene.boardAreaMm2 ??
    ((scene.board.maxXNm - scene.board.minXNm) / 1e6) *
      ((scene.board.maxYNm - scene.board.minYNm) / 1e6);
  return auditIcStreetDensity(items, { boardAreaMm2, occupiedAreaMm2 });
}

/**
 * Builtin `block.power_loop`: straight through-flow power stage (VIN -> Cin -> IC/L -> Cout -> VOUT)
 * combining `Micro` (when available) with hot-loop linear through-flow ordering.
 */
export async function synthesizePowerLoopBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions,
): Promise<ModuleBlock> {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`电源模块 ${opts.blockId} 未找到任何有效器件`);
  }
  const anchor = pickDefaultAnchor(bodies, opts.anchorRef);
  const gapMm = Math.max(0.3, finiteNum(opts.params?.gap_mm, 0.6));

  // Order parts: input caps / fuse -> IC -> inductor/diode -> output caps -> feedback resistors
  const rankPart = (b: Body): number => {
    if (b.id === anchor.id) return 2;
    const netNames = b.pins.map((p) => p.net.toUpperCase()).join(' ');
    if (/VBUS|VIN|VBAT|5V|12V|24V/.test(netNames) && /^C/i.test(b.ref)) return 1;
    if (/^L|^D|^FB/i.test(b.ref)) return 3;
    if (/^C/i.test(b.ref)) return 4;
    return 5;
  };
  const ordered = [...bodies].sort((a, b) => rankPart(a) - rankPart(b) || a.ref.localeCompare(b.ref));
  const poses: Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> = [];
  let xCursor = 0;
  for (const b of ordered) {
    const off = bodyOffsetsMm(b);
    poses.push({
      ref: b.ref,
      xMm: r4(xCursor + off.left),
      yMm: r4((off.bottom - off.top) * 0.5),
      rotationDeg: normalizeAngleDeg(b.rotation),
      layer: b.layer === 2 ? 2 : 1,
    });
    xCursor += off.w + gapMm;
  }

  const flowVariant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_power_throughflow',
    label: 'Hot-loop through-flow',
    poses,
    netMeta: opts.netMeta,
  });

  const variants: ModuleBlockVariant[] = [flowVariant];
  // Also include Micro star variant if applicable so Macro Packer can pick whichever fits better!
  if (bodies.length >= 3) {
    try {
      const microBlock = await synthesizeIcStarMicroBlock(scene, {
        ...opts,
        anchorRef: anchor.ref,
        domain: 'power',
      });
      if (microBlock.variants[0] && microBlock.variants[0].intraBlockCollisions === 0) {
        variants.unshift({
          ...microBlock.variants[0],
          variantId: 'v_power_micro',
          label: 'Micro hot-loop star',
        });
      }
    } catch {
      /* keep through-flow variant */
    }
  }

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.power_loop',
    refs: bodies.map((b) => b.ref),
    anchorRef: anchor.ref,
    edgePreference: opts.edgePreference ?? null,
    domain: opts.domain ?? 'power',
    heatWeight: opts.heatWeight ?? 0.8,
    activeVariantId: variants[0].variantId,
    variants,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Builtin `block.edge_connector_bank`: aligns connectors/buttons/LEDs cleanly along one edge
 * with assembly clearance and explicit `edgePreference`.
 */
export function synthesizeEdgeConnectorBankBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions,
): ModuleBlock {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`边缘接口模块 ${opts.blockId} 未找到任何有效器件`);
  }
  const edge: CardinalSide =
    opts.edgePreference ??
    ((['N', 'S', 'E', 'W'].includes(String(opts.params?.edge ?? '').toUpperCase())
      ? String(opts.params?.edge).toUpperCase()
      : 'S') as CardinalSide);
  const gapMm = Math.max(0.5, finiteNum(opts.params?.gap_mm, 1.2));
  const sorted = [...bodies].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));

  const vertical = edge === 'E' || edge === 'W';
  const poses: Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> = [];
  let cursor = 0;
  for (const b of sorted) {
    const off = bodyOffsetsMm(b);
    if (vertical) {
      poses.push({
        ref: b.ref,
        xMm: r4((off.left - off.right) * 0.5),
        yMm: r4(cursor + off.bottom),
        rotationDeg: normalizeAngleDeg(b.rotation),
        layer: b.layer === 2 ? 2 : 1,
      });
      cursor += off.h + gapMm;
    } else {
      poses.push({
        ref: b.ref,
        xMm: r4(cursor + off.left),
        yMm: r4((off.bottom - off.top) * 0.5),
        rotationDeg: normalizeAngleDeg(b.rotation),
        layer: b.layer === 2 ? 2 : 1,
      });
      cursor += off.w + gapMm;
    }
  }

  const variant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: `v_edge_${edge}`,
    label: `Edge bank (${edge})`,
    poses,
    netMeta: opts.netMeta,
  });

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.edge_connector_bank',
    refs: sorted.map((b) => b.ref),
    edgePreference: edge,
    domain: opts.domain ?? 'io',
    heatWeight: opts.heatWeight ?? 0,
    activeVariantId: variant.variantId,
    variants: [variant],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Builtin `block.circular_array`: arranges components along a circle or arc (e.g. LED ring).
 * Because `collisionRects[]` stores each individual component's rect, the hollow center stays
 * 100% open — Macro Tetris packing can place an MCU block or mounting hole INSIDE the ring!
 */
export function synthesizeCircularArrayBlock(
  scene: Scene,
  opts: SynthesizeBlockOptions,
): ModuleBlock {
  const bodies = resolveModuleBodies(scene, opts.refs);
  if (bodies.length === 0) {
    throw new Error(`环形阵列模块 ${opts.blockId} 未找到任何有效器件`);
  }
  const sorted = [...bodies].sort((a, b) => a.ref.localeCompare(b.ref, undefined, { numeric: true }));
  const startDeg = Number.isFinite(Number(opts.params?.start_deg)) ? Number(opts.params?.start_deg) : 0;
  const endDeg = Number.isFinite(Number(opts.params?.end_deg)) ? Number(opts.params?.end_deg) : 360;
  const inward = opts.params?.inward !== false;

  // Estimate safe minimum radius if caller omitted `radius_mm`
  const maxPartSpan = Math.max(
    ...sorted.map((b) =>
      Math.hypot(
        (b.bounds.maxXNm - b.bounds.minXNm) / 1e6,
        (b.bounds.maxYNm - b.bounds.minYNm) / 1e6,
      ),
    ),
  );
  const autoRadius = Math.max(4, ((maxPartSpan + 0.8) * sorted.length) / (2 * Math.PI));
  const radiusMm =
    Number.isFinite(Number(opts.params?.radius_mm)) && Number(opts.params?.radius_mm) > 0
      ? Number(opts.params?.radius_mm)
      : r4(autoRadius);

  const span = endDeg - startDeg;
  const closed = Math.abs(Math.abs(span) - 360) < 1e-6;
  const step = closed ? span / sorted.length : sorted.length > 1 ? span / (sorted.length - 1) : 0;

  const poses = sorted.map((b, i) => {
    const ang = startDeg + step * i;
    const rad = (ang * Math.PI) / 180;
    const rot = normalizeAngleDeg(inward ? ang + 180 : ang);
    return {
      ref: b.ref,
      xMm: r4(radiusMm * Math.cos(rad)),
      yMm: r4(radiusMm * Math.sin(rad)),
      rotationDeg: rot,
      layer: (b.layer === 2 ? 2 : 1) as 1 | 2,
    };
  });

  const variant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: `v_ring_r${Math.round(radiusMm)}`,
    label: `Circular array R=${radiusMm.toFixed(1)}mm (${sorted.length} parts)`,
    poses,
    netMeta: opts.netMeta,
  });

  return {
    blockId: opts.blockId,
    title: opts.title ?? opts.blockId,
    strategy: 'block.circular_array',
    refs: sorted.map((b) => b.ref),
    edgePreference: opts.edgePreference ?? null,
    domain: opts.domain ?? 'io',
    heatWeight: opts.heatWeight ?? 0,
    activeVariantId: variant.variantId,
    variants: [variant],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Upgrade a Library 5 sandbox script output (`blockBuilder.build(...)`) into a validated,
 * exact non-rectangular `ModuleBlock`.
 */
export function buildBlockFromSandboxDraft(args: {
  scene: Scene;
  blockId: string;
  strategy: string;
  draft: Record<string, unknown>;
  title?: string;
  anchorRef?: string;
  edgePreference?: CardinalSide | null;
  domain?: ModuleBlock['domain'];
  netMeta?: SynthesizeBlockOptions['netMeta'];
}): ModuleBlock {
  const rawParts = Array.isArray(args.draft.parts)
    ? (args.draft.parts as Array<Record<string, unknown>>)
    : [];
  if (rawParts.length === 0) {
    throw new Error('沙盒脚本未产出任何 block.parts 器件落位');
  }
  const poses: Array<{ ref: string; xMm: number; yMm: number; rotationDeg: number; layer: 1 | 2 }> = [];
  for (const rp of rawParts) {
    const ref = typeof rp.ref === 'string' ? rp.ref.trim() : '';
    const xMm = Number(rp.xMm ?? rp.x);
    const yMm = Number(rp.yMm ?? rp.y);
    const rotationDeg = Number(rp.rotationDeg ?? rp.rotation ?? 0);
    const layer = Number(rp.layer ?? 1) === 2 ? 2 : 1;
    if (!ref || !Number.isFinite(xMm) || !Number.isFinite(yMm) || !Number.isFinite(rotationDeg)) {
      throw new Error(`沙盒脚本产出的器件位姿非法：${JSON.stringify(rp)}`);
    }
    poses.push({ ref, xMm, yMm, rotationDeg, layer });
  }

  const explicitPorts: BlockPortSpec[] = [];
  if (Array.isArray(args.draft.ports)) {
    for (const rawPort of args.draft.ports as Array<Record<string, unknown>>) {
      if (!rawPort || typeof rawPort !== 'object') continue;
      const net = typeof rawPort.net === 'string' ? rawPort.net.trim() : '';
      if (!net) continue;
      const lx = Number(rawPort.localXMm ?? rawPort.xMm ?? rawPort.x ?? 0);
      const ly = Number(rawPort.localYMm ?? rawPort.yMm ?? rawPort.y ?? 0);
      const sideRaw = typeof rawPort.side === 'string' ? rawPort.side.trim().toUpperCase() : '';
      const side: CardinalSide =
        sideRaw === 'N' || sideRaw === 'S' || sideRaw === 'E' || sideRaw === 'W'
          ? (sideRaw as CardinalSide)
          : Math.abs(lx) >= Math.abs(ly)
            ? lx >= 0
              ? 'E'
              : 'W'
            : ly >= 0
              ? 'N'
              : 'S';
      explicitPorts.push({
        net,
        side,
        localXMm: Number.isFinite(lx) ? r4(lx) : 0,
        localYMm: Number.isFinite(ly) ? r4(ly) : 0,
        ...(typeof rawPort.signalClass === 'string' && rawPort.signalClass.trim()
          ? { signalClass: rawPort.signalClass.trim() }
          : {}),
        ...(rawPort.priority === 'critical' ||
        rawPort.priority === 'high' ||
        rawPort.priority === 'normal' ||
        rawPort.priority === 'low'
          ? { priority: rawPort.priority }
          : {}),
        ...(Array.isArray(rawPort.pins)
          ? { pins: rawPort.pins.map((p) => String(p)).filter(Boolean).slice(0, 8) }
          : {}),
      });
    }
  }

  const variant = buildModuleBlockVariantFromPoses({
    scene: args.scene,
    variantId: typeof args.draft.variantId === 'string' ? args.draft.variantId : 'v_script_1',
    label: typeof args.draft.label === 'string' ? args.draft.label : `Script (${args.strategy})`,
    poses,
    ...(explicitPorts.length ? { explicitPorts } : {}),
    netMeta: args.netMeta,
  });
  if (variant.partsRel.length === 0) {
    throw new Error('沙盒脚本产出的位号均未在当前 PCB 快照中找到');
  }

  const rawEdge =
    args.edgePreference ??
    (typeof args.draft.edgePreference === 'string' &&
    ['N', 'S', 'E', 'W'].includes(args.draft.edgePreference.toUpperCase())
      ? (args.draft.edgePreference.toUpperCase() as CardinalSide)
      : null);

  return {
    blockId: args.blockId,
    title: args.title ?? (typeof args.draft.title === 'string' ? args.draft.title : args.blockId),
    strategy: args.strategy,
    refs: variant.partsRel.map((p) => p.ref),
    ...(args.anchorRef ? { anchorRef: args.anchorRef } : {}),
    edgePreference: rawEdge,
    domain: args.domain ?? 'neutral',
    heatWeight: Number.isFinite(Number(args.draft.heatWeight)) ? Number(args.draft.heatWeight) : 0,
    activeVariantId: variant.variantId,
    variants: [variant],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Automatically infer the best default Stage 1 block strategy when the caller omits `strategy`.
 * Weight-first: ANY multi-part module with an IC/regulator/connector anchor (including Buck/Boost
 * power blocks!) defaults to `block.ic_star_micro` so `Micro + Micro-Judge` leads rather than a
 * legacy hardcoded script. Deterministic helpers (`block.power_loop`, `block.passive_array`,
 * `block.edge_connector_bank`) remain explicitly selectable whenever the Agent requests them.
 */
export function inferBlockStrategy(
  scene: Scene,
  refs: ReadonlyArray<string>,
  anchorRef?: string,
): BuiltinBlockStrategy {
  const bodies = resolveModuleBodies(scene, refs);
  if (bodies.length === 0) return 'block.ic_star_micro';
  // Multi-IC logic/driver/decoder/memory bank (>=3 multi-pin ICs without an explicit single-IC star anchor):
  // automatically select `block.ic_bus_bank` so inter-row routing streets, 1D barycenter min-crossing
  // column order, 0°/180° pin-side flip, and off-street decoupling placement are guaranteed from Stage 1!
  const multiPinIcs = bodies.filter((b) => /^(?:U|IC)\d/i.test(b.ref) && b.pins.length >= 6);
  if (!anchorRef && multiPinIcs.length >= 3) {
    return 'block.ic_bus_bank';
  }
  const hasActiveOrMultiPinAnchor =
    Boolean(anchorRef) ||
    bodies.some((b) => /^(U|IC|MCU|DSP|FPGA|VR|REG|Q|M|T)\d/i.test(b.ref) && b.pins.length >= 3) ||
    bodies.some((b) => b.pins.length >= 4);
  if (hasActiveOrMultiPinAnchor && bodies.length >= 2) {
    return 'block.ic_star_micro';
  }
  const edgePartCount = bodies.filter((b) => /^(J|P|CN|CON|USB|SW|KEY|BTN|LED|D)\d/i.test(b.ref)).length;
  if (edgePartCount >= Math.max(1, Math.ceil(bodies.length * 0.6))) {
    return 'block.edge_connector_bank';
  }
  return 'block.passive_array';
}

/**
 * Apply lightweight per-component nudges (`dxMm`, `dyMm`, `rotateDeg`, `rotationDeg`, `layer`)
 * directly onto an existing `ModuleBlock` active variant — no script rewrite needed!
 */
export function applyNudgesToModuleBlock(
  scene: Scene,
  block: ModuleBlock,
  nudges: ReadonlyArray<BlockPartNudge>,
  netMeta?: SynthesizeBlockOptions['netMeta'],
): ModuleBlock {
  const baseVariant =
    block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  if (!baseVariant) {
    throw new Error(`ModuleBlock ${block.blockId} 缺少有效 variant，无法微调`);
  }
  const nudgeMap = new Map<string, BlockPartNudge>();
  for (const n of nudges) {
    const key = normalizeRefKey(n.ref);
    if (key) nudgeMap.set(key, n);
  }
  const poses = baseVariant.partsRel.map((pr) => {
    const n = nudgeMap.get(normalizeRefKey(pr.ref));
    if (!n) {
      return {
        ref: pr.ref,
        xMm: pr.xMm,
        yMm: pr.yMm,
        rotationDeg: pr.rotationDeg,
        layer: pr.layer,
      };
    }
    const xMm =
      typeof n.xMm === 'number' && Number.isFinite(n.xMm)
        ? n.xMm
        : pr.xMm + (typeof n.dxMm === 'number' && Number.isFinite(n.dxMm) ? n.dxMm : 0);
    const yMm =
      typeof n.yMm === 'number' && Number.isFinite(n.yMm)
        ? n.yMm
        : pr.yMm + (typeof n.dyMm === 'number' && Number.isFinite(n.dyMm) ? n.dyMm : 0);
    const rotationDeg =
      typeof n.rotationDeg === 'number' && Number.isFinite(n.rotationDeg)
        ? normalizeAngleDeg(n.rotationDeg)
        : normalizeAngleDeg(
            pr.rotationDeg +
              (typeof n.rotateDeg === 'number' && Number.isFinite(n.rotateDeg) ? n.rotateDeg : 0),
          );
    const layer: 1 | 2 = n.layer === 1 || n.layer === 2 ? n.layer : pr.layer;
    return { ref: pr.ref, xMm: r4(xMm), yMm: r4(yMm), rotationDeg, layer };
  });

  const nudgedVariant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_nudged',
    label: `Nudged (${nudges.length} edits)`,
    poses,
    // Drop pre-nudge local copper so fresh `runBlockPreviewRoute` re-generates exact traces for the nudged poses
    localTracks: undefined,
    localVias: undefined,
    preserveOrigin: true,
    netMeta,
  });

  const keptOthers = block.variants.filter((v) => v.variantId !== 'v_nudged');
  return {
    ...block,
    activeVariantId: nudgedVariant.variantId,
    variants: [nudgedVariant, ...keptOthers].slice(0, 4),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Flip a module block's active variant to `targetLayer` (`1` = Top, `2` = Bottom).
 *
 * When `mirrorBlockRigidly` is true (default for whole-block flip), applies an exact global
 * dihedral mirror `M_y` across the entire block:
 *   `(xMm, yMm, rotDeg, layer) -> (xMm, -yMm, (-rotDeg) mod 360, targetLayer)`
 * Because EasyEDA Pro's native Bottom pose is `R(rot) * M_y` and `M_y * R(rot) = R(-rot) * M_y`,
 * EVERY relative pad-to-pad distance, asymmetric THT/SMD body offset (e.g. 58×47mm battery holders),
 * and local track (`layer 1 <-> 2`, `y -> -y`) / via (`y -> -y`) is preserved with 0 new collisions!
 *
 * By default (`includeTht: true`), flips BOTH SMD and through-hole parts (like `BT1–BT3`, relays,
 * headers), skipping only locked (`fixed`) parts and (unless `includeEdgeParts: true`) board-edge
 * mating connectors.
 */
export function flipBlockToLayer(
  scene: Scene,
  block: ModuleBlock,
  targetLayer: 1 | 2,
  opts: {
    netMeta?: SynthesizeBlockOptions['netMeta'];
    includeTht?: boolean;
    includeEdgeParts?: boolean;
    mirrorBlockRigidly?: boolean;
  } = {},
): ModuleBlock {
  const active = block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  if (!active) return block;
  const includeTht = opts.includeTht !== false;
  const includeEdgeParts = opts.includeEdgeParts === true;
  const mirrorRigidly = opts.mirrorBlockRigidly !== false;

  const byRef = new Map<string, Body>();
  for (const p of scene.parts) byRef.set(normalizeRefKey(p.ref), p);

  const flipRefs = new Set<string>();
  for (const pr of active.partsRel) {
    if (pr.layer === targetLayer) continue;
    const body = byRef.get(normalizeRefKey(pr.ref));
    if (!body || body.fixed) continue;
    if (!includeTht && body.pins.some((p) => p.layer === 12 || p.layer === 3)) continue;
    if (targetLayer === 2 && !includeEdgeParts && isBoardEdgeOverhangPart(body)) continue;
    flipRefs.add(normalizeRefKey(pr.ref));
  }
  if (flipRefs.size === 0) return block;

  const fullBlockFlip = mirrorRigidly && flipRefs.size === active.partsRel.length;
  if (!fullBlockFlip) {
    const nudges: BlockPartNudge[] = [];
    for (const pr of active.partsRel) {
      if (flipRefs.has(normalizeRefKey(pr.ref))) {
        nudges.push({ ref: pr.ref, layer: targetLayer });
      }
    }
    return applyNudgesToModuleBlock(scene, block, nudges, opts.netMeta);
  }

  // Exact rigid dihedral mirror M_y of the entire block (parts + local tracks + local vias)
  const flippedPoses = active.partsRel.map((pr) => ({
    ref: pr.ref,
    xMm: r4(pr.xMm),
    yMm: r4(-pr.yMm),
    rotationDeg: normalizeAngleDeg(-pr.rotationDeg),
    layer: targetLayer,
  }));
  const flippedTracks = active.localTracks?.map((tr) => ({
    ...tr,
    layer: tr.layer === 1 ? 2 : tr.layer === 2 ? 1 : tr.layer,
    pointsMm: tr.pointsMm.map(([px, py]) => [r4(px), r4(-py)] as [number, number]),
  }));
  const flippedVias = active.localVias?.map((v) => ({
    ...v,
    xMm: r4(v.xMm),
    yMm: r4(-v.yMm),
  }));

  const flippedVariantId = `${active.variantId}_side${targetLayer}`;
  const rawFlippedVariant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: flippedVariantId,
    label: `${active.label} (${targetLayer === 2 ? 'Bottom' : 'Top'})`,
    poses: flippedPoses,
    localTracks: flippedTracks,
    localVias: flippedVias,
    preserveOrigin: true,
    netMeta: opts.netMeta,
  });
  const flippedVariant = active.localCopperSource
    ? { ...rawFlippedVariant, localCopperSource: active.localCopperSource }
    : rawFlippedVariant;

  const keptOthers = block.variants.filter((v) => v.variantId !== flippedVariantId);
  return {
    ...block,
    activeVariantId: flippedVariant.variantId,
    variants: [flippedVariant, ...keptOthers].slice(0, 4),
    createdAt: new Date().toISOString(),
  };
}

/**
 * Flip a block's active variant to `targetLayer` (`1` = Top, `2` = Bottom).
 * Supports BOTH SMD and THT parts (e.g. battery holders `BT1–BT3`) via exact dihedral rigid flip.
 */
export function flipBlockSmdToLayer(
  scene: Scene,
  block: ModuleBlock,
  targetLayer: 1 | 2,
  netMeta?: SynthesizeBlockOptions['netMeta'],
  includeTht = true,
): ModuleBlock {
  return flipBlockToLayer(scene, block, targetLayer, {
    netMeta,
    includeTht,
    mirrorBlockRigidly: true,
  });
}

function transformBodyExactForEval(
  body: Body,
  targetXMm: number,
  targetYMm: number,
  targetRotDeg: number,
  targetLayer: 1 | 2,
): Body {
  const rot = normalizeAngleDeg(targetRotDeg);
  const origRot = normalizeAngleDeg(body.rotation);
  const xf = computePartRelativeTransform(body.layer, origRot, targetLayer, rot);
  const txNm = Math.round(targetXMm * 1e6);
  const tyNm = Math.round(targetYMm * 1e6);

  const transformBox = (box: Body['bounds']): Body['bounds'] => {
    const corners: Array<[number, number]> = [
      [box.minXNm - body.xNm, box.minYNm - body.yNm],
      [box.maxXNm - body.xNm, box.minYNm - body.yNm],
      [box.maxXNm - body.xNm, box.maxYNm - body.yNm],
      [box.minXNm - body.xNm, box.maxYNm - body.yNm],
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

  const moved = computeMovedPartBoundsNm(body, targetXMm, targetYMm, rot, targetLayer);
  return {
    ...body,
    xNm: txNm,
    yNm: tyNm,
    rotation: rot,
    layer: targetLayer,
    bounds: moved.bounds,
    frame: transformBox(body.frame),
    pins: body.pins.map((pin) => {
      const [ox, oy] = transformPartOffset(pin.xNm - body.xNm, pin.yNm - body.yNm, xf);
      return {
        ...pin,
        layer:
          pin.layer === 12 || pin.layer === 3
            ? pin.layer
            : xf.flipped
              ? pin.layer === 2
                ? 1
                : 2
              : pin.layer === 2
                ? 2
                : 1,
        xNm: Math.round(txNm + ox),
        yNm: Math.round(tyNm + oy),
        bounds: transformBox(pin.bounds),
      };
    }),
    ...(body.holes?.length
      ? {
          holes: body.holes.map((h) => ({
            ...h,
            layer:
              h.kind === 'copper' && xf.flipped
                ? h.layer === 2
                  ? 1
                  : h.layer === 1
                    ? 2
                    : h.layer
                : h.layer,
            bounds: transformBox(h.bounds),
          })),
        }
      : {}),
  };
}

function variantToVirtualEvalPlan(
  scene: Scene,
  block: ModuleBlock,
  variant: ModuleBlockVariant,
): { virtualScene: Scene; plan: Proposal; anchor: Body } | null {
  const bodies = resolveModuleBodies(scene, block.refs);
  if (bodies.length < 2) return null;
  const anchor = pickDefaultAnchor(bodies, block.anchorRef);
  const relByRef = new Map(variant.partsRel.map((p) => [normalizeRefKey(p.ref), p]));
  const anchorRel = relByRef.get(normalizeRefKey(anchor.ref));
  const oxMm = anchorRel?.xMm ?? 0;
  const oyMm = anchorRel?.yMm ?? 0;

  // Pre-transform anchor AND any flipped / non-cardinal parts directly in the virtual scene
  // so Micro-Judge evaluates exact rotated anchor frame, Y-mirrored (`M_y`) bottom pads, and exact layer!
  const baseVirtual = buildVirtualLocalSceneForModule(scene, bodies, anchor);
  const transformedParts: Body[] = baseVirtual.parts.map((vp) => {
    const rel = relByRef.get(normalizeRefKey(vp.ref));
    if (!rel) return vp;
    if (vp.id === anchor.id) {
      return transformBodyExactForEval(vp, 0, 0, rel.rotationDeg, rel.layer);
    }
    const targetXMm = rel.xMm - oxMm;
    const targetYMm = rel.yMm - oyMm;
    const rawDelta = (((normalizeAngleDeg(rel.rotationDeg) - normalizeAngleDeg(vp.rotation)) % 360) + 360) % 360;
    const snapped = ((Math.round(rawDelta / 90) * 90) % 360 + 360) % 360;
    const isCardinal = Math.abs(rawDelta - snapped) < 0.5 || Math.abs(rawDelta - 360) < 0.5;
    if (rel.layer !== vp.layer || !isCardinal) {
      return transformBodyExactForEval(vp, targetXMm, targetYMm, rel.rotationDeg, rel.layer);
    }
    return vp;
  });

  const virtualScene: Scene = { ...baseVirtual, parts: transformedParts };
  const moves: Proposal['moves'] = [];
  for (const vp of virtualScene.parts) {
    if (vp.id === anchor.id) continue;
    const rel = relByRef.get(normalizeRefKey(vp.ref));
    if (!rel) continue;
    const targetXNm = Math.round((rel.xMm - oxMm) * 1e6);
    const targetYNm = Math.round((rel.yMm - oyMm) * 1e6);
    const rawDelta = (((normalizeAngleDeg(rel.rotationDeg) - normalizeAngleDeg(vp.rotation)) % 360) + 360) % 360;
    const snapped = ((Math.round(rawDelta / 90) * 90) % 360 + 360) % 360;
    const turn = snapped === 90 || snapped === 180 || snapped === 270 ? (snapped as 90 | 180 | 270) : undefined;
    moves.push({
      id: vp.id,
      ref: vp.ref,
      dxNm: targetXNm - vp.xNm,
      dyNm: targetYNm - vp.yNm,
      ...(turn ? { turn } : {}),
      net: vp.pins.find((p) => p.net)?.net ?? '',
      pin: vp.pins[0]?.number ?? '1',
      target: anchor.ref,
    });
  }
  const plan: Proposal = {
    anchor: anchor.id,
    moves,
    skipped: [],
  };
  return { virtualScene, plan, anchor };
}

/**
 * Millisecond sandbox preview router for a single `ModuleBlockVariant`:
 * runs real Rust `ROUTE3D` over transformed physical pad rectangles, footprint-internal
 * NPTH holes/slots (`body.holes[]`), and resolved per-net copper widths/clearances!
 */
export async function runBlockPreviewRoute(
  scene: Scene,
  block: ModuleBlock,
  variant: ModuleBlockVariant,
  opts: {
    constraints?: PcbConstraints | null;
    brief?: PcbBrief | null;
    physicalOrder?: BlockDeliveryOrderHint | null;
    netWidthsMm?: Record<string, number> | null;
    netClearancesMm?: Record<string, number> | null;
    viaHoleMm?: number;
    viaDiameterMm?: number;
    netViaHolesMm?: Record<string, number> | null;
    netViaDiametersMm?: Record<string, number> | null;
    allowVias?: boolean;
    layers?: ReadonlyArray<number>;
    /** Optional override for preview grid pitch in nm (default: 50_800 for small blocks, 101_600 for >=15 conns or >26mm span). */
    gridNm?: number;
    /** Optional override for Rust worker timeout in ms (default: workload-based). */
    timeoutMs?: number;
    /** Optional explicit path to `eda-core-cli` binary (useful for diagnostics/testing). */
    binPath?: string;
    /** Optional nearby already-placed block rectangles (block-local mm) respected as copper/via obstacles. */
    neighborObstacles?: ReadonlyArray<BlockRectMm>;
    /** Optional nearby already-placed bodies (block-local coordinates) whose pads/holes act as obstacles. */
    neighborParts?: ReadonlyArray<Body>;
  } = {},
): Promise<BlockPreviewRoute | undefined> {
  if (!variant.partsRel.length) return undefined;
  const partByRef = new Map<string, Body>();
  for (const p of scene.parts) partByRef.set(normalizeRefKey(p.ref), p);

  const localBodies: Body[] = [];
  for (const rel of variant.partsRel) {
    const body = partByRef.get(normalizeRefKey(rel.ref));
    if (!body) continue;
    localBodies.push(transformBodyExactForEval(body, rel.xMm, rel.yMm, rel.rotationDeg, rel.layer));
  }
  if (!localBodies.length) return undefined;

  const pads: Route3DPadInput[] = [];
  const obstacles: Route3DObstacleInput[] = [];
  const bodyKeepoutHints: RouteHint3DInput[] = [];
  const padsByNet = new Map<string, Array<{ part: Body; pin: Pin }>>();
  const localRefSet = new Set<string>();

  for (const b of localBodies) {
    localRefSet.add(normalizeRefKey(b.ref));
    const smdGap = computeTwoPinSmdBodyGapNm(b);
    if (smdGap) {
      bodyKeepoutHints.push({
        kind: 'keepout',
        layer: smdGap.layer,
        bounds: smdGap.keepoutBox,
        allowNet: '',
      });
    }
    for (let pi = 0; pi < b.pins.length; pi++) {
      const pin = b.pins[pi];
      const padLayer = pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1;
      pads.push({
        id: `${b.ref}.${pin.number}`,
        net: pin.net,
        layer: padLayer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
        ...(pi === 0 && smdGap ? { bodyGap: smdGap.rawGap } : {}),
      });
      if (pin.net && !classifyGnnNet(pin.net).isGnd) {
        const arr = padsByNet.get(pin.net) ?? [];
        arr.push({ part: b, pin });
        padsByNet.set(pin.net, arr);
      }
    }
    for (const hole of b.holes ?? []) {
      obstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
  }

  // Inject optional nearby already-placed block obstacles & neighbor parts (respecting layers & nets)
  for (const obs of opts.neighborObstacles ?? []) {
    if (
      !Number.isFinite(obs.minX) ||
      !Number.isFinite(obs.minY) ||
      !Number.isFinite(obs.maxX) ||
      !Number.isFinite(obs.maxY) ||
      obs.maxX <= obs.minX ||
      obs.maxY <= obs.minY
    ) {
      continue;
    }
    obstacles.push({
      layer: obs.layer === 1 ? 1 : obs.layer === 2 ? 2 : 12,
      net: '',
      bounds: {
        minXNm: Math.round(obs.minX * 1e6),
        minYNm: Math.round(obs.minY * 1e6),
        maxXNm: Math.round(obs.maxX * 1e6),
        maxYNm: Math.round(obs.maxY * 1e6),
      },
    });
  }
  for (const np of opts.neighborParts ?? []) {
    if (localRefSet.has(normalizeRefKey(np.ref))) continue;
    const nbrGap = computeTwoPinSmdBodyGapNm(np);
    if (nbrGap) {
      bodyKeepoutHints.push({
        kind: 'keepout',
        layer: nbrGap.layer,
        bounds: nbrGap.keepoutBox,
        allowNet: '',
      });
    }
    for (let pi = 0; pi < np.pins.length; pi++) {
      const pin = np.pins[pi];
      const padLayer = pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1;
      pads.push({
        id: `nbr_${np.ref}.${pin.number}`,
        net: pin.net,
        layer: padLayer,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
        ...(pi === 0 && nbrGap ? { bodyGap: nbrGap.rawGap } : {}),
      });
    }
    for (const hole of np.holes ?? []) {
      obstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
    if (np.pins.length === 0) {
      obstacles.push({
        layer: np.layer === 2 ? 2 : np.layer === 1 ? 1 : 12,
        net: '',
        bounds: np.bounds,
      });
    }
  }

  const effRules = resolveEffectiveDesignRules(scene, opts.constraints);
  const phaseAConns: Route3DConnectionInput[] = [];
  const phaseBConns: Route3DConnectionInput[] = [];
  const netWidthsMm: Record<string, number> = {};
  const netViasMm: Record<string, { holeMm: number; diameterMm: number }> = {};
  let minWidthNm = Infinity;
  let minClearNm = Infinity;
  const defaultViaRule = resolveNetRoutingRule('', {
    constraints: opts.constraints,
    effectiveRules: effRules,
    defaultViaHoleMm: opts.viaHoleMm,
    defaultViaDiameterMm: opts.viaDiameterMm,
  });
  let connIdx = 0;
  const mapLayer = (l: number) => (l === 12 || l === 3 ? 12 : l === 2 ? 2 : 1);

  const ensureRuleForNet = (net: string) => {
    const rule = resolveNetRoutingRule(net, {
      constraints: opts.constraints,
      effectiveRules: effRules,
      overrideWidthsMm: opts.netWidthsMm,
      overrideClearancesMm: opts.netClearancesMm,
      overrideViaHolesMm: opts.netViaHolesMm,
      overrideViaDiametersMm: opts.netViaDiametersMm,
      defaultViaHoleMm: opts.viaHoleMm,
      defaultViaDiameterMm: opts.viaDiameterMm,
    });
    netWidthsMm[net] = rule.widthMm;
    netViasMm[net] = { holeMm: rule.viaHoleMm, diameterMm: rule.viaDiameterMm };
    if (rule.widthNm < minWidthNm) minWidthNm = rule.widthNm;
    if (rule.clearanceNm < minClearNm) minClearNm = rule.clearanceNm;
    return rule;
  };

  const pushMstForPads = (
    targetArr: Route3DConnectionInput[],
    net: string,
    list: Array<{ part: Body; pin: Pin }>,
    priority: number,
  ) => {
    if (list.length < 2) return;
    const rule = ensureRuleForNet(net);
    const visited = new Set<number>([0]);
    while (visited.size < list.length) {
      let bestU = -1;
      let bestV = -1;
      let bestD = Infinity;
      for (const u of visited) {
        for (let vIdx = 0; vIdx < list.length; vIdx++) {
          if (visited.has(vIdx)) continue;
          const d = Math.hypot(list[u].pin.xNm - list[vIdx].pin.xNm, list[u].pin.yNm - list[vIdx].pin.yNm);
          if (d < bestD) {
            bestD = d;
            bestU = u;
            bestV = vIdx;
          }
        }
      }
      if (bestU < 0 || bestV < 0) break;
      visited.add(bestV);
      const a = list[bestU].pin;
      const b = list[bestV].pin;
      targetArr.push({
        id: `pv_${++connIdx}`,
        net,
        fromLayer: mapLayer(a.layer),
        toLayer: mapLayer(b.layer),
        fromPt: { xNm: a.xNm, yNm: a.yNm },
        toPt: { xNm: b.xNm, yNm: b.yNm },
        fromBounds: a.bounds,
        toBounds: b.bounds,
        priority,
        widthNm: rule.widthNm,
        clearanceNm: rule.clearanceNm,
        viaHoleNm: rule.viaHoleNm,
        viaDiameterNm: rule.viaDiameterNm,
      });
    }
  };

  // V49 P0-2: Two-phase branch-prioritized Stage-1 preview routing:
  //   Phase A = `must_local` branches (guaranteed budget, protected, never dropped if Phase B times out)
  //   Phase B = `prefer_local` compact branches (explicitly skips `joint_plan` long-span outliers & `global` trunks)
  const localPadByName = new Map<string, { part: Body; pin: Pin }>();
  for (const [, list] of padsByNet) {
    for (const item of list) {
      localPadByName.set(`${normalizeRefKey(item.part.ref)}.${item.pin.number}`, item);
    }
  }
  const classified = classifyBlockBranches(
    scene,
    { ...block, activeVariantId: variant.variantId },
    { brief: opts.brief, constraints: opts.constraints, physicalOrder: opts.physicalOrder },
  );
  const coveredEdgeKeys = new Set<string>();
  const addBranchEdges = (
    targetArr: Route3DConnectionInput[],
    branch: { net: string; pins: string[] },
    priority: number,
  ) => {
    const items = branch.pins
      .map((name) => localPadByName.get(name))
      .filter((x): x is { part: Body; pin: Pin } => Boolean(x));
    if (items.length < 2) return;
    const beforeLen = targetArr.length;
    pushMstForPads(targetArr, branch.net, items, priority);
    // Deduplicate identical pad-pair edges when a `prefer_local` cluster overlaps a `must_local` pair
    for (let i = targetArr.length - 1; i >= beforeLen; i--) {
      const c = targetArr[i];
      const pA = `${c.fromPt.xNm},${c.fromPt.yNm}`;
      const pB = `${c.toPt.xNm},${c.toPt.yNm}`;
      const ek = `${c.net}\0${pA < pB ? `${pA}|${pB}` : `${pB}|${pA}`}`;
      if (coveredEdgeKeys.has(ek)) {
        targetArr.splice(i, 1);
      } else {
        coveredEdgeKeys.add(ek);
      }
    }
  };

  for (const br of classified.branches) {
    if (br.responsibility === 'must_local') {
      addBranchEdges(phaseAConns, br, 120);
    }
  }
  for (const br of classified.branches) {
    if (br.responsibility === 'prefer_local') {
      const isPower = classifyGnnNet(br.net).isPower;
      addBranchEdges(phaseBConns, br, isPower ? 20 : 40);
    }
  }

  // Fallback for minimal/legacy synthetic blocks whose only net was classified `joint_plan`
  if (phaseAConns.length === 0 && phaseBConns.length === 0) {
    const sortedNets = [...padsByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    for (const [net, list] of sortedNets) {
      if (list.length < 2) continue;
      const isPower = classifyGnnNet(net).isPower;
      pushMstForPads(phaseBConns, net, list, isPower ? 10 : 15);
    }
  }

  const connections: Route3DConnectionInput[] = [...phaseAConns, ...phaseBConns];
  if (connections.length === 0) return undefined;

  const makeWindow = (apronNm: number) => ({
    minXNm: Math.round(variant.aabb.minX * 1e6) - apronNm,
    minYNm: Math.round(variant.aabb.minY * 1e6) - apronNm,
    maxXNm: Math.round(variant.aabb.maxX * 1e6) + apronNm,
    maxYNm: Math.round(variant.aabb.maxY * 1e6) + apronNm,
  });
  // Auto-detect active routing copper layers (2~8 layers: Top 1, Bottom 2, Inner1..Inner6 15..20,
  // preserving dedicated inner GND reference planes intact unless explicitly requested).
  const previewLayers = resolveDefaultRoutingLayers(scene, {
    ...(opts.layers?.length ? { requestedLayers: opts.layers } : {}),
  });
  const resolvedMinWidthNm = Number.isFinite(minWidthNm) ? minWidthNm : Math.round(effRules.defaultTrackWidthMm * 1e6);
  const resolvedMinClearNm = Number.isFinite(minClearNm) ? minClearNm : Math.round(effRules.defaultClearanceMm * 1e6);
  const floorWidthNm = Math.round(effRules.minTrackWidthMm * 1e6);
  const hasWidePreviewConn = connections.some((c) => (c.widthNm ?? resolvedMinWidthNm) > 200_000);
  const previewBaseWidthNm = hasWidePreviewConn
    ? Math.max(floorWidthNm, Math.min(resolvedMinWidthNm, Math.max(150_000, floorWidthNm)))
    : Math.max(floorWidthNm, resolvedMinWidthNm);
  const effectiveViaHoleNm = Math.max(Math.round(effRules.minViaHoleMm * 1e6), defaultViaRule.viaHoleNm);
  const effectiveViaDiamNm = Math.max(
    Math.round(effRules.minViaDiameterMm * 1e6),
    effectiveViaHoleNm + 100_000,
    defaultViaRule.viaDiameterNm,
  );

  // Adaptive voxel pitch & timeout: fine 2 mil (50.8 um) for small blocks, 4 mil (101.6 um) for
  // denser multi-IC blocks (>14 connections or >26mm span) to avoid 15s timeouts while preserving clearance accuracy.
  const maxSpanMm = Math.max(variant.aabb.width, variant.aabb.height);
  const initialGridNm =
    typeof opts.gridNm === 'number' && Number.isFinite(opts.gridNm) && opts.gridNm >= 25_000
      ? Math.round(opts.gridNm)
      : connections.length > 14 || maxSpanMm > 26
        ? 101_600
        : 50_800;
  const baseTimeoutMs =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs >= 1_000
      ? Math.round(opts.timeoutMs)
      : previewBudgetMs(localBodies, connections.length, previewLayers.length);

  type PreviewAttempt = {
    res: Awaited<ReturnType<typeof route3DWithRustWorker>>;
    error?: string;
    timedOut: boolean;
    elapsedMs: number;
    gridNm: number;
  };

  const runBatchAtApron = async (
    batchConns: Route3DConnectionInput[],
    apronNm: number,
    gridNm: number,
    timeoutMs: number,
    priorLines: Array<{ layer: number; net: string; widthNm: number; a: { xNm: number; yNm: number }; b: { xNm: number; yNm: number } }> = [],
    priorObs: Route3DObstacleInput[] = [],
  ): Promise<PreviewAttempt> => {
    const window = makeWindow(apronNm);
    const t0 = Date.now();
    try {
      const res = await route3DWithRustWorker(
        {
          gridNm,
          trackWidthNm: previewBaseWidthNm,
          clearanceNm: Math.max(Math.round(effRules.minClearanceMm * 1e6), resolvedMinClearNm),
          viaHoleNm: effectiveViaHoleNm,
          viaDiameterNm: effectiveViaDiamNm,
          allowVias: opts.allowVias !== false,
          layers: previewLayers,
          window,
          usable: window,
          obstacles: [...obstacles, ...priorObs],
          existingLines: priorLines,
          pads,
          connections: batchConns,
          hints: bodyKeepoutHints,
        },
        { timeoutMs, ...(opts.binPath !== undefined ? { binPath: opts.binPath } : {}) },
      );
      return { res, timedOut: false, elapsedMs: Date.now() - t0, gridNm };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const timedOut = /timeout|timed out|etimedout/i.test(msg);
      return { res: null, error: msg, timedOut, elapsedMs: Date.now() - t0, gridNm };
    }
  };

  const runPhaseWithFallback = async (
    batchConns: Route3DConnectionInput[],
    budgetMs: number,
    priorLines: Array<{ layer: number; net: string; widthNm: number; a: { xNm: number; yNm: number }; b: { xNm: number; yNm: number } }> = [],
    priorObs: Route3DObstacleInput[] = [],
  ) => {
    let att = await runBatchAtApron(batchConns, 1_200_000, initialGridNm, Math.max(800, budgetMs), priorLines, priorObs);
    if (!att.res && att.timedOut && initialGridNm < 101_600) {
      att = await runBatchAtApron(
        batchConns,
        1_200_000,
        101_600,
        Math.max(800, Math.min(18_000, budgetMs)),
        priorLines,
        priorObs,
      );
    }
    let bestRes = att.res;
    let totalBatchElapsedMs = att.elapsedMs;
    if (bestRes && bestRes.unresolved.length > 0 && totalBatchElapsedMs < Math.min(8_000, budgetMs * 0.65)) {
      const wider = await runBatchAtApron(
        batchConns,
        2_500_000,
        att.gridNm,
        Math.max(800, Math.min(15_000, budgetMs - totalBatchElapsedMs)),
        priorLines,
        priorObs,
      );
      totalBatchElapsedMs += wider.elapsedMs;
      if (wider.res && wider.res.unresolved.length < bestRes.unresolved.length) {
        bestRes = wider.res;
      }
    }
    // Fine-grid (2 mil) incremental rescue pass for the few tight-pitch RN/SOIC connections that failed at 4 mil
    if (
      bestRes &&
      bestRes.unresolved.length > 0 &&
      att.gridNm > 50_800 &&
      budgetMs - totalBatchElapsedMs >= 1_200
    ) {
      const unresolvedIds = new Set(bestRes.unresolved.map((u) => u.connId));
      const unresolvedNets = new Set(bestRes.unresolved.map((u) => u.net));
      const rescueConns = batchConns.filter(
        (c) => unresolvedIds.has(c.id) || (unresolvedIds.size === 0 && unresolvedNets.has(c.net)),
      );
      if (rescueConns.length > 0 && rescueConns.length < batchConns.length) {
        const rescuePriorLines = [
          ...priorLines,
          ...bestRes.tracks.map((t) => ({
            layer: t.layer,
            net: t.net,
            widthNm: t.widthNm,
            a: t.a,
            b: t.b,
          })),
        ];
        const rescuePriorObs = [
          ...priorObs,
          ...bestRes.vias.map((v) => {
            const rad = Math.round(v.diameterNm * 0.5);
            return {
              layer: 12,
              net: v.net,
              bounds: {
                minXNm: v.xNm - rad,
                minYNm: v.yNm - rad,
                maxXNm: v.xNm + rad,
                maxYNm: v.yNm + rad,
              },
            };
          }),
        ];
        const rescue = await runBatchAtApron(
          rescueConns,
          2_500_000,
          50_800,
          Math.max(1_000, Math.min(10_000, budgetMs - totalBatchElapsedMs)),
          rescuePriorLines,
          rescuePriorObs,
        );
        totalBatchElapsedMs += rescue.elapsedMs;
        if (rescue.res && rescue.res.tracks.length > 0) {
          const rescuedConnIds = new Set(rescue.res.tracks.map((t) => t.connId));
          const stillUnresolved = rescue.res.unresolved;
          bestRes = {
            ...bestRes,
            durationMs: bestRes.durationMs + rescue.res.durationMs,
            tracks: [...bestRes.tracks, ...rescue.res.tracks],
            vias: [...bestRes.vias, ...rescue.res.vias],
            unresolved: [
              ...bestRes.unresolved.filter(
                (u) => !rescuedConnIds.has(u.connId) && !rescueConns.some((c) => c.id === u.connId),
              ),
              ...stillUnresolved,
            ],
          };
        }
      }
    }
    return { att: { ...att, elapsedMs: totalBatchElapsedMs }, res: bestRes };
  };

  const mergedTracks: BlockPreviewRoute['tracks'] = [];
  const mergedVias: BlockPreviewRoute['vias'] = [];
  const mergedUnresolved: Array<{ net: string; reason: string }> = [];
  const routedIds = new Set<string>();
  let totalWireNm = 0;
  let totalDurationMs = 0;
  let usedGridNm = initialGridNm;
  let anyTimedOut = false;
  let lastError: string | undefined;

  const collectResult = (res: NonNullable<Awaited<ReturnType<typeof route3DWithRustWorker>>>) => {
    totalDurationMs += res.durationMs;
    for (const t of res.tracks) {
      routedIds.add(t.connId);
      totalWireNm += Math.hypot(t.b.xNm - t.a.xNm, t.b.yNm - t.a.yNm);
      mergedTracks.push({
        net: t.net,
        layer: t.layer,
        widthMm: r4(t.widthNm / 1e6),
        aMm: [r4(t.a.xNm / 1e6), r4(t.a.yNm / 1e6)],
        bMm: [r4(t.b.xNm / 1e6), r4(t.b.yNm / 1e6)],
      });
    }
    for (const v of res.vias) {
      mergedVias.push({
        net: v.net,
        xMm: r4(v.xNm / 1e6),
        yMm: r4(v.yNm / 1e6),
        holeMm: r4(v.holeNm / 1e6),
        diameterMm: r4(v.diameterNm / 1e6),
      });
    }
    for (const u of res.unresolved) {
      mergedUnresolved.push({ net: u.net, reason: u.reason });
    }
  };

  const useTwoPhase = phaseAConns.length > 0 && phaseBConns.length > 0;
  if (useTwoPhase) {
    // Phase A: guaranteed proportional budget (45%..75%) for `must_local` branches
    const mustShare = phaseAConns.length / Math.max(1, phaseAConns.length + phaseBConns.length);
    const phaseAFrac = Math.min(0.75, Math.max(0.45, mustShare + 0.12));
    const phaseABudget = Math.max(1_500, Math.floor(baseTimeoutMs * phaseAFrac));
    const phaseA = await runPhaseWithFallback(phaseAConns, phaseABudget);
    usedGridNm = phaseA.att.gridNm;
    const priorLines: Array<{ layer: number; net: string; widthNm: number; a: { xNm: number; yNm: number }; b: { xNm: number; yNm: number } }> = [];
    const priorObs: Route3DObstacleInput[] = [];
    if (phaseA.res) {
      collectResult(phaseA.res);
      for (const t of phaseA.res.tracks) {
        priorLines.push({ layer: t.layer, net: t.net, widthNm: t.widthNm, a: t.a, b: t.b });
      }
      for (const v of phaseA.res.vias) {
        const rad = Math.round(v.diameterNm * 0.5);
        priorObs.push({
          layer: 12,
          net: v.net,
          bounds: { minXNm: v.xNm - rad, minYNm: v.yNm - rad, maxXNm: v.xNm + rad, maxYNm: v.yNm + rad },
        });
      }
    } else {
      anyTimedOut ||= phaseA.att.timedOut;
      lastError = phaseA.att.error;
      for (const c of phaseAConns) {
        mergedUnresolved.push({ net: c.net, reason: phaseA.att.timedOut ? 'preview_timeout' : 'preview_error' });
      }
    }

    // Phase B: route `prefer_local` incrementally on top of Phase A's verified copper
    const phaseBBudget = Math.max(1_200, baseTimeoutMs - phaseA.att.elapsedMs);
    const phaseB = await runPhaseWithFallback(phaseBConns, phaseBBudget, priorLines, priorObs);
    usedGridNm = phaseB.att.gridNm;
    if (phaseB.res) {
      collectResult(phaseB.res);
    } else {
      anyTimedOut ||= phaseB.att.timedOut;
      lastError ??= phaseB.att.error;
      for (const c of phaseBConns) {
        mergedUnresolved.push({ net: c.net, reason: phaseB.att.timedOut ? 'preview_timeout' : 'preview_error' });
      }
    }

    // If BOTH phases failed with 0 routed tracks, report explicit unavailable/timeout diagnostic
    if (!phaseA.res && !phaseB.res) {
      const status: BlockPreviewRoute['status'] = anyTimedOut
        ? 'timeout'
        : lastError
          ? 'error'
          : 'unavailable';
      const detail = lastError ?? 'Rust eda-core-cli 二进制不可用';
      return {
        engine: 'rust-3d',
        status,
        budgetMs: baseTimeoutMs,
        error: `局部沙盒两阶段预览布线${status === 'timeout' ? '超时' : status === 'unavailable' ? '不可用' : '异常'} (${phaseA.att.elapsedMs + phaseB.att.elapsedMs}ms, ${connections.length} 条连接, grid=${r4(usedGridNm / 1e6)}mm, layers=${JSON.stringify(previewLayers)}): ${detail}`,
        gridMm: r4(usedGridNm / 1e6),
        routedConns: 0,
        totalConns: connections.length,
        viaCount: 0,
        totalWirelengthMm: 0,
        durationMs: phaseA.att.elapsedMs + phaseB.att.elapsedMs,
        netWidthsMm,
        netViasMm,
        tracks: [],
        vias: [],
        unresolved: mergedUnresolved,
      };
    }

    return {
      engine: 'rust-3d',
      status: anyTimedOut ? 'timeout' : 'ok',
      budgetMs: baseTimeoutMs,
      ...(anyTimedOut && lastError ? { error: `Phase B 局部次优支路超时，已完整保底保留 Phase A 必布局部铜线：${lastError}` } : {}),
      gridMm: r4(usedGridNm / 1e6),
      routedConns: routedIds.size,
      totalConns: connections.length,
      viaCount: mergedVias.length,
      totalWirelengthMm: r4(totalWireNm / 1e6),
      durationMs: totalDurationMs,
      netWidthsMm,
      netViasMm,
      tracks: mergedTracks,
      vias: mergedVias,
      unresolved: mergedUnresolved,
    };
  }

  // Single-phase fast path (when only Phase A or only Phase B exists)
  const single = await runPhaseWithFallback(connections, baseTimeoutMs);
  usedGridNm = single.att.gridNm;
  if (!single.res) {
    const status: BlockPreviewRoute['status'] = single.att.timedOut
      ? 'timeout'
      : single.att.error
        ? 'error'
        : 'unavailable';
    const detail = single.att.error ?? 'Rust eda-core-cli 二进制不可用';
    return {
      engine: 'rust-3d',
      status,
      budgetMs: baseTimeoutMs,
      error: `局部沙盒预览布线${status === 'timeout' ? '超时' : status === 'unavailable' ? '不可用' : '异常'} (${single.att.elapsedMs}ms, ${connections.length} 条连接, grid=${r4(usedGridNm / 1e6)}mm, layers=${JSON.stringify(previewLayers)}): ${detail}`,
      gridMm: r4(usedGridNm / 1e6),
      routedConns: 0,
      totalConns: connections.length,
      viaCount: 0,
      totalWirelengthMm: 0,
      durationMs: single.att.elapsedMs,
      netWidthsMm,
      netViasMm,
      tracks: [],
      vias: [],
      unresolved: connections.map((c) => ({
        net: c.net,
        reason: status === 'timeout' ? 'preview_timeout' : `preview_${status}`,
      })),
    };
  }

  collectResult(single.res);
  return {
    engine: 'rust-3d',
    status: 'ok',
    budgetMs: baseTimeoutMs,
    gridMm: r4(usedGridNm / 1e6),
    routedConns: routedIds.size,
    totalConns: connections.length,
    viaCount: mergedVias.length,
    totalWirelengthMm: r4(totalWireNm / 1e6),
    durationMs: totalDurationMs,
    netWidthsMm,
    netViasMm,
    tracks: mergedTracks,
    vias: mergedVias,
    unresolved: mergedUnresolved,
  };
}

function toBlockJudgeAlerts(alerts?: ReadonlyArray<MicroJudgeDefectAlert>): BlockJudgeAlert[] {
  if (!alerts?.length) return [];
  return alerts.map((a) => ({
    code: a.defect,
    ref: a.ref,
    severity: a.severity === 'high' ? 'error' : 'warn',
    message: a.hint,
    suggestedAction:
      a.defect === 'pad_polarity_flipped' || a.defect === 'self_gnd_blocking'
        ? 'rotate 180°'
        : undefined,
  }));
}

/**
 * Filter false single-anchor `Micro-Judge` alerts in multi-IC blocks (e.g. `U7+U8+U9` with shared
 * `VDD_5V/GND` decoupling caps `C15/C16/C17`). Since `Micro-Judge` scores against ONE anchor IC,
 * a cap sitting 1.8 mm from `U9.14` would otherwise be falsely flagged as "far from U7.14", and
 * sibling ICs (`U8`/`U9`) could be falsely flagged as `decoupling_pushed_far`.
 */
export function filterMultiIcSingleAnchorAlerts(
  scene: Scene,
  block: ModuleBlock,
  variant: ModuleBlockVariant,
  alerts: ReadonlyArray<BlockJudgeAlert>,
  constraints?: PcbConstraints | null,
): { alerts: BlockJudgeAlert[]; notes: string[] } {
  if (!alerts.length) return { alerts: [], notes: [] };

  const partByRef = new Map<string, Body>();
  for (const p of scene.parts) partByRef.set(normalizeRefKey(p.ref), p);

  const localByRef = new Map<string, Body>();
  const icBodies: Body[] = [];
  for (const rel of variant.partsRel) {
    const base = partByRef.get(normalizeRefKey(rel.ref));
    if (!base) continue;
    const tb = transformBodyExactForEval(base, rel.xMm, rel.yMm, rel.rotationDeg, rel.layer);
    localByRef.set(normalizeRefKey(tb.ref), tb);
    if (tb.pins.length >= 6 && (/^(U|IC)\d/i.test(tb.ref) || tb.pins.length >= 8)) {
      icBodies.push(tb);
    }
  }
  if (icBodies.length < 2) {
    return { alerts: [...alerts], notes: [] };
  }

  const anchorBody = pickDefaultAnchor(
    [...localByRef.values()],
    block.anchorRef,
  );
  const anchorKey = normalizeRefKey(anchorBody.ref);
  const icByKey = new Map(icBodies.map((b) => [normalizeRefKey(b.ref), b]));

  const explicitTargetByRef = new Map<string, { targetIc: string; targetPin?: string }>();
  for (const pt of constraints?.priority_targets ?? []) {
    if (pt.ref && pt.target_ic) {
      explicitTargetByRef.set(normalizeRefKey(pt.ref), {
        targetIc: normalizeRefKey(pt.target_ic),
        targetPin: pt.target_pin ? String(pt.target_pin).trim() : undefined,
      });
    }
  }

  const distMm = (a: Pin, b: Pin) => Math.hypot(a.xNm - b.xNm, a.yNm - b.yNm) / 1e6;
  const filtered: BlockJudgeAlert[] = [];
  const notes: string[] = [];

  for (const al of alerts) {
    const rk = normalizeRefKey(al.ref);
    const body = localByRef.get(rk);
    if (!body) {
      filtered.push(al);
      continue;
    }

    // 1. Sibling multi-pin ICs are never decoupling capacitors.
    if (
      icByKey.has(rk) &&
      (al.code === 'decoupling_pushed_far' || al.code === 'decoupling_order_inverted')
    ) {
      continue;
    }

    // 2. 2-pin decoupling caps in a multi-IC block: measure against explicit priority_target or nearest same-power-net IC!
    if (
      /^C\d/i.test(body.ref) &&
      body.pins.length === 2 &&
      (al.code === 'decoupling_pushed_far' || al.code === 'pad_polarity_flipped')
    ) {
      const pwrPin = body.pins.find((p) => p.net && !classifyGnnNet(p.net).isGnd && classifyGnnNet(p.net).isPower);
      const gndPin = body.pins.find((p) => p.net && classifyGnnNet(p.net).isGnd);
      if (pwrPin) {
        const exp = explicitTargetByRef.get(rk);
        let bestIc: Body | null = null;
        let bestPin: Pin | null = null;
        let bestDist = Infinity;

        const considerIc = (ic: Body, pinFilter?: string) => {
          for (const ip of ic.pins) {
            if (!ip.net || ip.net.toUpperCase() !== pwrPin.net.toUpperCase()) continue;
            if (pinFilter && String(ip.number).trim() !== pinFilter) continue;
            const d = distMm(pwrPin, ip);
            if (d < bestDist) {
              bestDist = d;
              bestIc = ic;
              bestPin = ip;
            }
          }
        };

        if (exp && icByKey.has(exp.targetIc)) {
          considerIc(icByKey.get(exp.targetIc)!, exp.targetPin);
          if (!bestPin) considerIc(icByKey.get(exp.targetIc)!);
        }
        if (!bestPin) {
          for (const ic of icBodies) considerIc(ic);
        }

        if (bestIc && bestPin) {
          const matchedIc = bestIc as Body;
          const matchedPin = bestPin as Pin;
          const matchedKey = normalizeRefKey(matchedIc.ref);
          if (matchedKey !== anchorKey) {
            if (al.code === 'decoupling_pushed_far') {
              if (bestDist <= 4.0) {
                notes.push(`${body.ref}→${matchedIc.ref}.${matchedPin.number}(${bestDist.toFixed(1)}mm)`);
                continue;
              }
              filtered.push({
                ...al,
                message: `${body.ref} 距最近同轨目标脚 ${matchedIc.ref}.${matchedPin.number} 偏远 (${bestDist.toFixed(1)} mm)，建议向该 IC 电源脚贴近`,
              });
              continue;
            }
            if (al.code === 'pad_polarity_flipped' && gndPin) {
              const gndDist = distMm(gndPin, matchedPin);
              if (bestDist <= gndDist + 0.05) {
                continue;
              }
              filtered.push({
                ...al,
                message: `${body.ref} 电源焊盘背对目标脚 ${matchedIc.ref}.${matchedPin.number}，优先原地旋转 180°`,
              });
              continue;
            }
          }
        }
      }
    }

    filtered.push(al);
  }

  return { alerts: filtered, notes };
}

export interface BlockOrientationIssue {
  ref: string;
  currentRotDeg: number;
  recommendedRotDeg: number;
  crossingsBefore: number;
  crossingsAfter: number;
  hpwlBeforeMm: number;
  hpwlAfterMm: number;
  hint: string;
}

export interface BlockRowOrderSwap {
  refA: string;
  refB: string;
  axis: 'row' | 'col';
  crossingsBefore: number;
  crossingsAfter: number;
  hpwlSavedMm: number;
  hint: string;
}

export interface BlockTopologyAudit {
  orientationIssues: BlockOrientationIssue[];
  rowOrderSwaps: BlockRowOrderSwap[];
  totalLocalCrossings: number;
  alerts: BlockJudgeAlert[];
}

function segmentsProperlyIntersect2D(
  a1: number,
  a2: number,
  b1: number,
  b2: number,
  c1: number,
  c2: number,
  d1: number,
  d2: number,
): boolean {
  if (
    Math.hypot(a1 - c1, a2 - c2) < 1e-3 ||
    Math.hypot(a1 - d1, a2 - d2) < 1e-3 ||
    Math.hypot(b1 - c1, b2 - c2) < 1e-3 ||
    Math.hypot(b1 - d1, b2 - d2) < 1e-3
  ) {
    return false;
  }
  const ccw = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (ry - py) * (qx - px) - (qy - py) * (rx - px);
  const d1v = ccw(a1, a2, b1, b2, c1, c2);
  const d2v = ccw(a1, a2, b1, b2, d1, d2);
  const d3v = ccw(c1, c2, d1, d2, a1, a2);
  const d4v = ccw(c1, c2, d1, d2, b1, b2);
  return (
    ((d1v > 1e-5 && d2v < -1e-5) || (d1v < -1e-5 && d2v > 1e-5)) &&
    ((d3v > 1e-5 && d4v < -1e-5) || (d3v < -1e-5 && d4v > 1e-5))
  );
}

/**
 * Deterministic P0 block topology audit (runs on BOTH auto-synthesized AND LLM `script` variants):
 * 1. Flipped-orientation / back-to-back detector (`RN15`/`U60` style): checks whether rotating a part
 *    (180°, or ±90° when footprint aspect matches) eliminates local pad-to-partner crossings / HPWL.
 * 2. Same-row sibling inversion detector (`RN6-RN8-RN7` style): checks whether swapping two same-prefix
 *    parts aligned on the same horizontal row or vertical column eliminates inter-row bus crossings!
 */
export function auditBlockOrientationAndOrdering(
  scene: Scene,
  _block: ModuleBlock,
  variant: ModuleBlockVariant,
): BlockTopologyAudit {
  const empty: BlockTopologyAudit = {
    orientationIssues: [],
    rowOrderSwaps: [],
    totalLocalCrossings: 0,
    alerts: [],
  };
  if (variant.partsRel.length < 2) return empty;

  const bodyByKey = new Map<string, Body>();
  for (const b of scene.parts) bodyByKey.set(normalizeRefKey(b.ref), b);

  type LocalPad = {
    refKey: string;
    ref: string;
    pin: string;
    netU: string;
    x: number;
    y: number;
  };
  const padsForPose = (
    body: Body,
    xMm: number,
    yMm: number,
    rotDeg: number,
    layer: 1 | 2,
  ): LocalPad[] => {
    const rk = normalizeRefKey(body.ref);
    const xf = computePartRelativeTransform(body.layer, normalizeAngleDeg(body.rotation), layer, rotDeg);
    const out: LocalPad[] = [];
    for (const pin of body.pins) {
      const netU = (pin.net ?? '').trim().toUpperCase();
      if (!netU || classifyGnnNet(netU).isGnd || classifyGnnNet(netU).isPower) continue;
      const [ox, oy] = transformPartOffset((pin.xNm - body.xNm) / 1e6, (pin.yNm - body.yNm) / 1e6, xf);
      out.push({ refKey: rk, ref: body.ref, pin: pin.number, netU, x: xMm + ox, y: yMm + oy });
    }
    return out;
  };

  const padsByPart = new Map<string, LocalPad[]>();
  const padsByNet = new Map<string, LocalPad[]>();
  for (const pr of variant.partsRel) {
    const rk = normalizeRefKey(pr.ref);
    const body = bodyByKey.get(rk);
    if (!body) continue;
    const lp = padsForPose(body, pr.xMm, pr.yMm, pr.rotationDeg, pr.layer);
    padsByPart.set(rk, lp);
    for (const p of lp) {
      const arr = padsByNet.get(p.netU) ?? [];
      arr.push(p);
      padsByNet.set(p.netU, arr);
    }
  }

  // Only consider low-fanout signal nets (2..4 pads inside the block) to avoid global clock/enable bus noise
  const localSignalNets = new Set<string>();
  for (const [netU, list] of padsByNet.entries()) {
    const uniqueParts = new Set(list.map((p) => p.refKey));
    if (uniqueParts.size >= 2 && list.length <= 6) {
      localSignalNets.add(netU);
    }
  }
  if (localSignalNets.size === 0) return empty;

  type Seg = { netU: string; refA: string; refB: string; x1: number; y1: number; x2: number; y2: number };
  const buildEdgesForParts = (
    partKeys: ReadonlySet<string>,
    overridePads?: Map<string, LocalPad[]>,
  ): { segs: Seg[]; hpwl: number } => {
    const segs: Seg[] = [];
    let hpwl = 0;
    const seenPair = new Set<string>();
    for (const rk of partKeys) {
      const myPads = overridePads?.get(rk) ?? padsByPart.get(rk) ?? [];
      for (const mp of myPads) {
        if (!localSignalNets.has(mp.netU)) continue;
        // Find nearest partner pad on a DIFFERENT part for this net
        let bestPartner: LocalPad | null = null;
        let bestD = Infinity;
        const netList = padsByNet.get(mp.netU) ?? [];
        for (const cand of netList) {
          if (cand.refKey === rk) continue;
          const actual = overridePads?.get(cand.refKey)?.find((p) => p.pin === cand.pin) ?? cand;
          const d = Math.hypot(actual.x - mp.x, actual.y - mp.y);
          if (d < bestD) {
            bestD = d;
            bestPartner = actual;
          }
        }
        if (!bestPartner) continue;
        const edgeKey =
          mp.refKey < bestPartner.refKey
            ? `${mp.netU}|${mp.refKey}.${mp.pin}|${bestPartner.refKey}.${bestPartner.pin}`
            : `${mp.netU}|${bestPartner.refKey}.${bestPartner.pin}|${mp.refKey}.${mp.pin}`;
        if (seenPair.has(edgeKey)) continue;
        seenPair.add(edgeKey);
        hpwl += bestD;
        segs.push({
          netU: mp.netU,
          refA: mp.refKey,
          refB: bestPartner.refKey,
          x1: mp.x,
          y1: mp.y,
          x2: bestPartner.x,
          y2: bestPartner.y,
        });
      }
    }
    return { segs, hpwl };
  };

  const countCrossings = (segs: ReadonlyArray<Seg>): number => {
    let n = 0;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i];
      for (let j = i + 1; j < segs.length; j++) {
        const b = segs[j];
        if (a.netU === b.netU) continue;
        if (segmentsProperlyIntersect2D(a.x1, a.y1, a.x2, a.y2, b.x1, b.y1, b.x2, b.y2)) {
          n++;
        }
      }
    }
    return n;
  };

  // Global local crossing baseline
  const allPartKeys = new Set(variant.partsRel.map((p) => normalizeRefKey(p.ref)));
  const globalAll = buildEdgesForParts(allPartKeys);
  const totalLocalCrossings = countCrossings(globalAll.segs);

  // 1. Flipped-orientation detector (`RN15`/`U60` back-to-back or twisted 2-pin passives)
  // Skip human-facing / polarity-orientation-constrained UI/display/connector/battery footprints (`DS*`, `SW*`, `J*`, `BT*`).
  const HUMAN_FACING_FIXED_ORIENT_RE =
    /^(DS|DISP|LCD|OLED|SEG|LED|SW|KEY|BTN|J|CN|USB|ANT|MIC|SPK|BZ|BT|BAT)\d/i;
  const orientationIssues: BlockOrientationIssue[] = [];
  for (const pr of variant.partsRel) {
    const rk = normalizeRefKey(pr.ref);
    const body = bodyByKey.get(rk);
    if (!body || body.fixed || body.pins.length < 2) continue;
    if (isBoardEdgeOverhangPart(body)) continue;
    if (HUMAN_FACING_FIXED_ORIENT_RE.test(body.ref)) continue;
    const myLocalPads = (padsByPart.get(rk) ?? []).filter((p) => localSignalNets.has(p.netU));
    if (myLocalPads.length < 2) continue;

    // Include partner parts connected to this part so cross-part ratline crossings are captured
    const neighborhood = new Set<string>([rk]);
    const baseEval = buildEdgesForParts(neighborhood);
    if (baseEval.segs.length < 2) continue;
    const baseCross = countCrossings(baseEval.segs);
    const baseHpwl = baseEval.hpwl;

    // Always test 180° (preserves exact footprint aspect & collision envelope!); also test ±90° if near-square
    const bw = pr.localBoundsMm.maxX - pr.localBoundsMm.minX;
    const bh = pr.localBoundsMm.maxY - pr.localBoundsMm.minY;
    const nearSquare = Math.abs(bw - bh) <= Math.max(1.2, Math.min(bw, bh) * 0.35);
    const candRots = nearSquare
      ? [
          normalizeAngleDeg(pr.rotationDeg + 180),
          normalizeAngleDeg(pr.rotationDeg + 90),
          normalizeAngleDeg(pr.rotationDeg + 270),
        ]
      : [normalizeAngleDeg(pr.rotationDeg + 180)];

    let bestRot = pr.rotationDeg;
    let bestCross = baseCross;
    let bestHpwl = baseHpwl;
    for (const candRot of candRots) {
      const ov = new Map<string, LocalPad[]>([[rk, padsForPose(body, pr.xMm, pr.yMm, candRot, pr.layer)]]);
      const ev = buildEdgesForParts(neighborhood, ov);
      const cr = countCrossings(ev.segs);
      const scoreCur = bestCross * 8.0 + bestHpwl;
      const scoreNew = cr * 8.0 + ev.hpwl;
      if (scoreNew + 1e-4 < scoreCur) {
        bestRot = candRot;
        bestCross = cr;
        bestHpwl = ev.hpwl;
      }
    }

    const crossDrop = baseCross - bestCross;
    const hpwlDrop = baseHpwl - bestHpwl;
    const hpwlPct = baseHpwl > 0.5 ? hpwlDrop / baseHpwl : 0;
    if (
      bestRot !== pr.rotationDeg &&
      (crossDrop >= 2 ||
        (crossDrop >= 1 && hpwlDrop >= 1.5) ||
        (hpwlPct >= 0.18 && hpwlDrop >= 2.5))
    ) {
      orientationIssues.push({
        ref: pr.ref,
        currentRotDeg: pr.rotationDeg,
        recommendedRotDeg: bestRot,
        crossingsBefore: baseCross,
        crossingsAfter: bestCross,
        hpwlBeforeMm: r4(baseHpwl),
        hpwlAfterMm: r4(bestHpwl),
        hint: `${pr.ref} 引脚朝向背对/交叉严重（当前 ${pr.rotationDeg}°→建议旋转至 ${bestRot}°，局部交叉 ${baseCross}→${bestCross}、飞线缩短 ${hpwlDrop.toFixed(1)}mm）`,
      });
    }
  }
  orientationIssues.sort(
    (a, b) =>
      b.crossingsBefore - b.crossingsAfter - (a.crossingsBefore - a.crossingsAfter) ||
      b.hpwlBeforeMm - b.hpwlAfterMm - (a.hpwlBeforeMm - a.hpwlAfterMm),
  );

  // 2. Same-row / same-column sibling inversion detector (`RN6 - RN8 - RN7` style!)
  // Exclude human-ordered UI panels/displays/buttons/connectors (`DS1..DS6` = HH:MM:SS, `SW*`, `J*`) whose visual order is semantic.
  const HUMAN_ORDERED_SIBLING_RE = /^(DS|DISP|LCD|OLED|SEG|LED|SW|KEY|BTN|J|CN|USB|BT|BAT)$/i;
  const refPrefix = (ref: string): string => {
    const m = /^([A-Za-z]+)/.exec(ref.trim());
    return m ? m[1].toUpperCase() : '';
  };
  const rowOrderSwaps: BlockRowOrderSwap[] = [];
  const byPrefix = new Map<string, typeof variant.partsRel>();
  for (const pr of variant.partsRel) {
    const body = bodyByKey.get(normalizeRefKey(pr.ref));
    if (!body || body.fixed) continue;
    const pfx = refPrefix(pr.ref);
    if (!pfx || HUMAN_ORDERED_SIBLING_RE.test(pfx)) continue;
    const arr = byPrefix.get(pfx) ?? [];
    arr.push(pr);
    byPrefix.set(pfx, arr);
  }

  const seenSwapPairs = new Set<string>();
  for (const [, group] of byPrefix.entries()) {
    if (group.length < 2) continue;
    for (const axis of ['row', 'col'] as const) {
      // Cluster siblings aligned within 2.0 mm along the orthogonal axis
      const sorted = [...group].sort((a, b) => (axis === 'row' ? a.yMm - b.yMm : a.xMm - b.xMm));
      const clusters: Array<typeof variant.partsRel> = [];
      for (const item of sorted) {
        const coord = axis === 'row' ? item.yMm : item.xMm;
        const last = clusters[clusters.length - 1];
        if (!last) {
          clusters.push([item]);
        } else {
          const baseCoord = axis === 'row' ? last[0].yMm : last[0].xMm;
          if (Math.abs(coord - baseCoord) <= 2.0) last.push(item);
          else clusters.push([item]);
        }
      }
      for (const cluster of clusters) {
        if (cluster.length < 2) continue;
        // Sort along row axis
        const line = [...cluster].sort((a, b) => (axis === 'row' ? a.xMm - b.xMm : a.yMm - b.yMm));
        // Only check sibling pairs with similar footprint size (safe drop-in swap without colliding)
        for (let i = 0; i < line.length; i++) {
          for (let j = i + 1; j < Math.min(line.length, i + 4); j++) {
            const a = line[i];
            const b = line[j];
            if (a.layer !== b.layer) continue;
            const wa = a.localBoundsMm.maxX - a.localBoundsMm.minX;
            const ha = a.localBoundsMm.maxY - a.localBoundsMm.minY;
            const wb = b.localBoundsMm.maxX - b.localBoundsMm.minX;
            const hb = b.localBoundsMm.maxY - b.localBoundsMm.minY;
            if (Math.abs(wa - wb) > 1.0 || Math.abs(ha - hb) > 1.0) continue;

            const rkA = normalizeRefKey(a.ref);
            const rkB = normalizeRefKey(b.ref);
            const pairKey = rkA < rkB ? `${rkA}|${rkB}` : `${rkB}|${rkA}`;
            if (seenSwapPairs.has(pairKey)) continue;
            const bodyA = bodyByKey.get(rkA);
            const bodyB = bodyByKey.get(rkB);
            if (!bodyA || !bodyB) continue;

            const pairSet = new Set<string>([rkA, rkB]);
            const beforeEv = buildEdgesForParts(pairSet);
            if (beforeEv.segs.length < 2) continue;
            const beforeCross = countCrossings(beforeEv.segs);

            const ov = new Map<string, LocalPad[]>([
              [rkA, padsForPose(bodyA, b.xMm, b.yMm, a.rotationDeg, a.layer)],
              [rkB, padsForPose(bodyB, a.xMm, a.yMm, b.rotationDeg, b.layer)],
            ]);
            const afterEv = buildEdgesForParts(pairSet, ov);
            const afterCross = countCrossings(afterEv.segs);
            const hpwlSaved = beforeEv.hpwl - afterEv.hpwl;
            const crossDrop = beforeCross - afterCross;

            if (crossDrop >= 2 || (crossDrop >= 1 && hpwlSaved >= 5.0) || (crossDrop >= 0 && hpwlSaved >= 15.0)) {
              seenSwapPairs.add(pairKey);
              rowOrderSwaps.push({
                refA: a.ref,
                refB: b.ref,
                axis,
                crossingsBefore: beforeCross,
                crossingsAfter: afterCross,
                hpwlSavedMm: r4(hpwlSaved),
                hint: `同${axis === 'row' ? '排' : '列'}器件顺序逆序：将 ${a.ref} 与 ${b.ref} 对调位置可消除 ${crossDrop} 处总线交叉、缩短飞线 ${hpwlSaved.toFixed(1)}mm`,
              });
            }
          }
        }
      }
    }
  }
  rowOrderSwaps.sort(
    (a, b) =>
      b.crossingsBefore - b.crossingsAfter - (a.crossingsBefore - a.crossingsAfter) ||
      b.hpwlSavedMm - a.hpwlSavedMm,
  );

  const alerts: BlockJudgeAlert[] = [];
  for (const iss of orientationIssues.slice(0, 6)) {
    alerts.push({
      ref: iss.ref,
      code: 'pad_polarity_flipped',
      severity: 'error',
      message: iss.hint,
      suggestedAction: `将 ${iss.ref} 旋转至 ${iss.recommendedRotDeg}°（跨线 ${iss.crossingsBefore}→${iss.crossingsAfter}）`,
    });
  }
  for (const sw of rowOrderSwaps.slice(0, 6)) {
    alerts.push({
      ref: sw.refA,
      code: 'row_order_inverted',
      severity: 'error',
      message: sw.hint,
      suggestedAction: `互换 ${sw.refA} 与 ${sw.refB} 的${sw.axis === 'row' ? '同排' : '同列'}位置（跨线 ${sw.crossingsBefore}→${sw.crossingsAfter}）`,
    });
  }

  return {
    orientationIssues: orientationIssues.slice(0, 8),
    rowOrderSwaps: rowOrderSwaps.slice(0, 8),
    totalLocalCrossings,
    alerts,
  };
}

/**
 * Evaluate a `ModuleBlock`'s active variant with `Micro-Judge` (real physical OBB + pin-level critic)
 * PLUS deterministic P0 orientation & same-row ordering audit (`auditBlockOrientationAndOrdering`):
 * - By default (`autoPolish !== true`), NEVER mutates Agent or Micro poses: only attaches honest
 *   `judgeScore`, `judgeAlertCount`, `judgeSummary`, `judgeAlerts`, and `topologyAudit`.
 * - When `autoPolish === true`, runs 1 safe deterministic rotation polish pass for flagged flip parts
 *   (2-pin passives & `RN*` resistor arrays) and accepts ONLY if score/crossings improve with
 *   zero additional intra-block collisions.
 */
export async function scoreAndAutoPolishModuleBlock(
  scene: Scene,
  block: ModuleBlock,
  opts: {
    judgeMode?: 'balanced' | 'copper';
    autoPolish?: boolean;
    netMeta?: SynthesizeBlockOptions['netMeta'];
    constraints?: PcbConstraints | null;
  } = {},
): Promise<{ block: ModuleBlock; autoPolishedRefs: string[]; topologyAudit?: BlockTopologyAudit }> {
  const activeIdx = Math.max(
    0,
    block.variants.findIndex((v) => v.variantId === block.activeVariantId),
  );
  const active = block.variants[activeIdx];
  if (!active || active.partsRel.length < 2) {
    return { block, autoPolishedRefs: [] };
  }

  const runJudge = async (variant: ModuleBlockVariant) => {
    const built = variantToVirtualEvalPlan(scene, block, variant);
    if (!built) return null;
    try {
      return await evaluateProposalWithMicroJudge(built.virtualScene, built.plan, {
        judgeMode: opts.judgeMode ?? 'balanced',
        moduleScope: { anchorRef: built.anchor.ref, refs: block.refs },
        constraints: opts.constraints ?? null,
      });
    } catch {
      return null;
    }
  };

  const mergeTopologyAlerts = (
    baseAlerts: BlockJudgeAlert[],
    topo: BlockTopologyAudit,
  ): BlockJudgeAlert[] => {
    const out = [...baseAlerts];
    const seen = new Set(out.map((a) => `${normalizeRefKey(a.ref)}:${a.code}`));
    for (const al of topo.alerts) {
      const k = `${normalizeRefKey(al.ref)}:${al.code}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(al);
      }
    }
    return out;
  };

  let curVariant: ModuleBlockVariant = active;
  let topologyAudit = auditBlockOrientationAndOrdering(scene, block, curVariant);
  let evaluated = await runJudge(curVariant);
  if (evaluated) {
    const rep = evaluated.report;
    const rawAlerts = toBlockJudgeAlerts(rep.alerts);
    const multiIcFiltered = filterMultiIcSingleAnchorAlerts(
      scene,
      block,
      curVariant,
      rawAlerts,
      opts.constraints,
    );
    const mergedAlerts = mergeTopologyAlerts(multiIcFiltered.alerts, topologyAudit);
    const noteTail = multiIcFiltered.notes.length
      ? `, multi-IC ok: ${multiIcFiltered.notes.join(' ')}`
      : '';
    curVariant = {
      ...curVariant,
      judgeScore: rep.pref_score,
      judgeAlertCount: mergedAlerts.length,
      judgeSummary: `${rep.status} (pref=${rep.pref_score}, alerts=${mergedAlerts.length}${noteTail})`,
      judgeAlerts: mergedAlerts,
    };
  } else if (topologyAudit.alerts.length > 0) {
    curVariant = {
      ...curVariant,
      judgeAlertCount: topologyAudit.alerts.length,
      judgeSummary: `defects (topology alerts=${topologyAudit.alerts.length}, crossings=${topologyAudit.totalLocalCrossings})`,
      judgeAlerts: topologyAudit.alerts,
    };
  }

  const autoPolishedRefs: string[] = [];
  // Never silently mutate Agent or Micro poses unless caller explicitly opts in (`autoPolish === true`)!
  if (opts.autoPolish === true && (curVariant.judgeAlerts?.length ?? 0) > 0) {
    const bodyByRef = new Map(scene.parts.map((p) => [normalizeRefKey(p.ref), p]));
    const anchorKey = block.anchorRef ? normalizeRefKey(block.anchorRef) : '';
    const recommendedRotByKey = new Map<string, number>();
    for (const iss of topologyAudit.orientationIssues) {
      const rk = normalizeRefKey(iss.ref);
      const body = bodyByRef.get(rk);
      if (!body || body.fixed || rk === anchorKey) continue;
      if (/^(RN|RP|RA|R|C|FB|L)\d/i.test(body.ref)) {
        recommendedRotByKey.set(rk, iss.recommendedRotDeg);
      }
    }
    const flippable = new Set<string>(recommendedRotByKey.keys());
    for (const al of curVariant.judgeAlerts ?? []) {
      if (al.code !== 'pad_polarity_flipped' && al.code !== 'self_gnd_blocking') continue;
      const rk = normalizeRefKey(al.ref);
      if (!rk || rk === anchorKey) continue;
      const body = bodyByRef.get(rk);
      if (!body || body.fixed) continue;
      if (body.pins.length === 2 && /^(R|C|FB|L)\d/i.test(body.ref)) {
        flippable.add(rk);
      } else if (/^(RN|RP|RA)\d/i.test(body.ref)) {
        flippable.add(rk);
      }
    }

    if (flippable.size > 0) {
      const tryFlipSet = async (flipSet: ReadonlySet<string>): Promise<boolean> => {
        const candidatePoses = curVariant.partsRel.map((pr) => {
          const rk = normalizeRefKey(pr.ref);
          const nextRot = flipSet.has(rk)
            ? (recommendedRotByKey.get(rk) ?? normalizeAngleDeg(pr.rotationDeg + 180))
            : pr.rotationDeg;
          return {
            ref: pr.ref,
            xMm: pr.xMm,
            yMm: pr.yMm,
            rotationDeg: nextRot,
            layer: pr.layer,
          };
        });
        const candVariant = buildModuleBlockVariantFromPoses({
          scene,
          variantId: curVariant.variantId,
          label: curVariant.label,
          poses: candidatePoses,
          localTracks: undefined,
          localVias: undefined,
          preserveOrigin: true,
          explicitPorts: curVariant.ports,
          netMeta: opts.netMeta,
        });
        if (candVariant.intraBlockCollisions > curVariant.intraBlockCollisions) return false;
        const candTopo = auditBlockOrientationAndOrdering(scene, block, candVariant);
        const candEval = await runJudge(candVariant);
        const topoImproved =
          candTopo.totalLocalCrossings < topologyAudit.totalLocalCrossings ||
          candTopo.orientationIssues.length < topologyAudit.orientationIssues.length;
        if (candEval && evaluated) {
          const candFiltered = filterMultiIcSingleAnchorAlerts(
            scene,
            block,
            candVariant,
            toBlockJudgeAlerts(candEval.report.alerts),
            opts.constraints,
          );
          const candMerged = mergeTopologyAlerts(candFiltered.alerts, candTopo);
          if (
            candEval.report.pref_score > evaluated.report.pref_score + 0.005 ||
            candMerged.length < (curVariant.judgeAlertCount ?? 0) ||
            topoImproved
          ) {
            evaluated = candEval;
            topologyAudit = candTopo;
            const rep = candEval.report;
            const noteTail = candFiltered.notes.length
              ? `, multi-IC ok: ${candFiltered.notes.join(' ')}`
              : '';
            curVariant = {
              ...candVariant,
              judgeScore: rep.pref_score,
              judgeAlertCount: candMerged.length,
              judgeSummary: `${rep.status} (pref=${rep.pref_score}, alerts=${candMerged.length}${noteTail}, auto-polished)`,
              judgeAlerts: candMerged,
            };
            for (const pr of curVariant.partsRel) {
              if (flipSet.has(normalizeRefKey(pr.ref)) && !autoPolishedRefs.includes(pr.ref)) {
                autoPolishedRefs.push(pr.ref);
              }
            }
            return true;
          }
        } else if (topoImproved) {
          topologyAudit = candTopo;
          curVariant = {
            ...candVariant,
            judgeAlertCount: candTopo.alerts.length,
            judgeSummary: `${candTopo.alerts.length ? 'defects' : 'clean'} (topology alerts=${candTopo.alerts.length}, crossings=${candTopo.totalLocalCrossings}, auto-polished)`,
            judgeAlerts: candTopo.alerts,
          };
          for (const pr of curVariant.partsRel) {
            if (flipSet.has(normalizeRefKey(pr.ref)) && !autoPolishedRefs.includes(pr.ref)) {
              autoPolishedRefs.push(pr.ref);
            }
          }
          return true;
        }
        return false;
      };

      // Try batch flip first; if batch does not improve and >1 flagged passives, fall back to greedy single-part trials
      const batchOk = await tryFlipSet(flippable);
      if (!batchOk && flippable.size > 1) {
        for (const rk of flippable) {
          await tryFlipSet(new Set([rk]));
        }
      }
    }
  }

  const nextVariants = block.variants.slice();
  nextVariants[activeIdx] = curVariant;
  return {
    block: { ...block, variants: nextVariants },
    autoPolishedRefs,
    topologyAudit,
  };
}

export type BlockReshapeMode = 'alt_variant' | 'wider_street' | 'taller' | 'wider' | 'spread_passives';

export interface ReshapedBlockResult {
  blockId: string;
  mode: BlockReshapeMode;
  variant: ModuleBlockVariant;
  beforeAabb: { width: number; height: number };
  afterAabb: { width: number; height: number };
}

/**
 * V48 sandbox block reshaping: returns an alternative collision-free variant for `block`
 * (either an unused existing variant in `block.variants[]` or a freshly synthesized complementary
 * aspect-ratio / wider-street variant in memory) without mutating `.eda-agent/pcb-blocks/*.json`.
 */
export function synthesizeReshapedBlockVariant(
  scene: Scene,
  block: ModuleBlock,
  opts?: {
    preferredMode?: 'wider_street' | 'taller' | 'wider';
    excludeVariantIds?: ReadonlySet<string>;
    netMeta?: SynthesizeBlockOptions['netMeta'];
  },
): ReshapedBlockResult | null {
  const active = block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  if (!active || block.refs.length < 2) return null;
  const exclude = opts?.excludeVariantIds ?? new Set<string>();
  const activeW = active.aabb.width;
  const activeH = active.aabb.height;
  const activeAspect = activeH > 0.1 ? activeW / activeH : 1;

  // L1: Reuse an alternate collision-free variant already stored on the block if distinct enough
  const existingAlt = block.variants
    .filter(
      (v) =>
        v.variantId !== active.variantId &&
        !exclude.has(v.variantId) &&
        v.intraBlockCollisions === 0 &&
        v.partsRel.length === active.partsRel.length,
    )
    .sort((a, b) => {
      const da = Math.abs((a.aabb.height > 0.1 ? a.aabb.width / a.aabb.height : 1) - activeAspect);
      const db = Math.abs((b.aabb.height > 0.1 ? b.aabb.width / b.aabb.height : 1) - activeAspect);
      return db - da;
    })[0];
  if (existingAlt) {
    return {
      blockId: block.blockId,
      mode: 'alt_variant',
      variant: existingAlt,
      beforeAabb: { width: r4(activeW), height: r4(activeH) },
      afterAabb: { width: r4(existingAlt.aabb.width), height: r4(existingAlt.aabb.height) },
    };
  }

  // L2: Synthesize a complementary in-memory variant based on block composition & preferredMode
  const bodies = resolveModuleBodies(scene, block.refs);
  if (bodies.length !== block.refs.length) return null;
  const multiPinIcCount = bodies.filter((b) => b.pins.length >= 6).length;
  const preferred = opts?.preferredMode ?? (activeW >= activeH ? 'taller' : 'wider');

  const tryWrap = (
    candVar: ModuleBlockVariant | undefined,
    mode: BlockReshapeMode,
  ): ReshapedBlockResult | null => {
    if (!candVar || candVar.intraBlockCollisions > 0) return null;
    if (candVar.partsRel.length !== block.refs.length) return null;
    const dw = Math.abs(candVar.aabb.width - activeW);
    const dh = Math.abs(candVar.aabb.height - activeH);
    if (dw < 0.4 && dh < 0.4 && mode !== 'wider_street' && mode !== 'spread_passives') return null;
    const tagHash = crypto
      .createHash('sha256')
      .update(JSON.stringify([block.blockId, mode, candVar.partsRel.map((p) => [p.ref, p.xMm, p.yMm, p.rotationDeg, p.layer])]))
      .digest('hex')
      .slice(0, 8);
    const variantId = `v_ctrl_${mode}_${tagHash}`;
    if (exclude.has(variantId)) return null;
    return {
      blockId: block.blockId,
      mode,
      variant: { ...candVar, variantId, label: `${candVar.label} (ctrl:${mode})` },
      beforeAabb: { width: r4(activeW), height: r4(activeH) },
      afterAabb: { width: r4(candVar.aabb.width), height: r4(candVar.aabb.height) },
    };
  };

  // Multi-IC bus bank reshape (widen row streets or change column count / aspect ratio)
  if (block.strategy === 'block.ic_bus_bank' || multiPinIcCount >= 3) {
    const attempts: Array<{ mode: BlockReshapeMode; params: Record<string, unknown> }> =
      preferred === 'wider_street'
        ? [
            { mode: 'wider_street', params: { row_street_mm: 5.5, col_gap_mm: 2.2 } },
            { mode: 'taller', params: { max_cols: Math.max(1, Math.min(2, Math.floor(multiPinIcCount / 2))), row_street_mm: 4.5 } },
          ]
        : preferred === 'taller'
          ? [
              { mode: 'taller', params: { max_cols: Math.max(1, Math.min(2, Math.floor(multiPinIcCount / 2))), row_street_mm: 4.5 } },
              { mode: 'wider_street', params: { row_street_mm: 5.5, col_gap_mm: 2.2 } },
            ]
          : [
              { mode: 'wider', params: { max_cols: Math.max(3, multiPinIcCount), row_street_mm: 4.5 } },
              { mode: 'wider_street', params: { row_street_mm: 5.5, col_gap_mm: 2.2 } },
            ];
    for (const att of attempts) {
      try {
        const res = synthesizeIcBusBankBlock(scene, {
          blockId: block.blockId,
          refs: block.refs,
          anchorRef: block.anchorRef,
          params: att.params,
          netMeta: opts?.netMeta,
        });
        const v = res.variants.find((x) => x.variantId === res.activeVariantId) ?? res.variants[0];
        const wrapped = tryWrap(v, att.mode);
        if (wrapped) return wrapped;
      } catch {
        /* try next candidate */
      }
    }
  }

  // Passive array / non-IC block aspect flip
  if (block.strategy === 'block.passive_array' || multiPinIcCount === 0) {
    const targetCols =
      preferred === 'taller'
        ? 1
        : Math.max(2, Math.min(block.refs.length, Math.ceil(block.refs.length / 2)));
    try {
      const res = synthesizePassiveArrayBlock(scene, {
        blockId: block.blockId,
        refs: block.refs,
        params: { cols: targetCols, gap_mm: preferred === 'wider_street' ? 1.8 : 1.2 },
        netMeta: opts?.netMeta,
      });
      const v = res.variants.find((x) => x.variantId === res.activeVariantId) ?? res.variants[0];
      const wrapped = tryWrap(v, preferred);
      if (wrapped) return wrapped;
    } catch {
      /* fallback below */
    }
  }

  // Fallback for ic_star / general blocks: radially expand non-anchor small passives by +1.4 mm to open escape streets
  const anchorKey = block.anchorRef ? normalizeRefKey(block.anchorRef) : '';
  const cx = (active.aabb.minX + active.aabb.maxX) * 0.5;
  const cy = (active.aabb.minY + active.aabb.maxY) * 0.5;
  const bodyMap = new Map(bodies.map((b) => [normalizeRefKey(b.ref), b]));
  const expandedPoses = active.partsRel.map((pr) => {
    const rk = normalizeRefKey(pr.ref);
    const body = bodyMap.get(rk);
    const isMovablePassive =
      rk !== anchorKey &&
      Boolean(body) &&
      !body!.fixed &&
      body!.pins.length <= 2 &&
      !isBoardEdgeOverhangPart(body!);
    if (!isMovablePassive) {
      return { ref: pr.ref, xMm: pr.xMm, yMm: pr.yMm, rotationDeg: pr.rotationDeg, layer: pr.layer };
    }
    const dx = pr.xMm - cx;
    const dy = pr.yMm - cy;
    const dist = Math.hypot(dx, dy);
    const ux = dist > 0.1 ? dx / dist : 1;
    const uy = dist > 0.1 ? dy / dist : 0;
    return {
      ref: pr.ref,
      xMm: r4(pr.xMm + ux * 1.4),
      yMm: r4(pr.yMm + uy * 1.4),
      rotationDeg: pr.rotationDeg,
      layer: pr.layer,
    };
  });
  const spreadVar = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_ctrl_spread',
    label: `${active.label} spread`,
    poses: expandedPoses,
    netMeta: opts?.netMeta,
  });
  return tryWrap(spreadVar, 'spread_passives');
}

export interface BlockerDisplacementResult {
  blockNudges: Record<string, BlockPartNudge[]>;
  movedRefs: Array<{ blockId: string; ref: string; xMm: number; yMm: number; rotationDeg: number; reason: string }>;
}

/**
 * V48 sandbox blocker displacement: computes collision-free local `BlockPartNudge` moves/rotations
 * for movable 2-pin passive blockers sealing signal/power corridors, strictly respecting `lockedRefs`,
 * `fixed`, `anchorRefs`, and `protectedExitRefs`.
 */
export function buildBlockerDisplacementNudges(
  worldScene: Scene,
  blocks: ReadonlyArray<ModuleBlock>,
  placedBlocks: ReadonlyArray<PlacedModuleBlock>,
  candidateRefs: ReadonlyArray<string>,
  opts: {
    constraints?: PcbConstraints | null;
    lockedRefs?: ReadonlyArray<string>;
    anchorRefs?: ReadonlyArray<string>;
    protectedNets?: ReadonlyArray<string>;
    protectedPrimitiveIds?: ReadonlyArray<string>;
    maxMoves?: number;
  } = {},
): BlockerDisplacementResult | null {
  const immutable = new Set<string>([
    ...(opts.lockedRefs ?? []).map(normalizeRefKey),
    ...(opts.anchorRefs ?? []).map(normalizeRefKey),
    ...(opts.constraints?.locked_refs ?? []).map((x) => normalizeRefKey(x.ref)),
    ...(opts.constraints?.protected_exits ?? []).map((x) => normalizeRefKey(x.ref)),
  ]);
  const partByRef = new Map(worldScene.parts.map((p) => [normalizeRefKey(p.ref), p]));
  const ownerByRef = new Map<string, PlacedModuleBlock>();
  for (const pb of placedBlocks) {
    for (const pw of pb.partsWorld) {
      ownerByRef.set(normalizeRefKey(pw.ref), pb);
    }
  }
  const blockById = new Map(blocks.map((b) => [b.blockId, b]));

  const movableTargets: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidateRefs) {
    const rk = normalizeRefKey(raw);
    if (!rk || seen.has(rk) || immutable.has(rk)) continue;
    seen.add(rk);
    const body = partByRef.get(rk);
    if (!body || body.fixed || body.pins.length > 2) continue;
    if (isBoardEdgeOverhangPart(body)) continue;
    if (!ownerByRef.has(rk)) continue;
    movableTargets.push(body.ref);
    if (movableTargets.length >= (opts.maxMoves ?? 3)) break;
  }
  if (movableTargets.length === 0) return null;

  const hints = computeSinglePartEscapeHints(worldScene, {
    constraints: opts.constraints,
    lockedRefs: [...immutable],
    protectedNets: opts.protectedNets,
    protectedPrimitiveIds: opts.protectedPrimitiveIds,
    refs: movableTargets,
    limit: opts.maxMoves ?? 3,
  });

  const blockNudges: Record<string, BlockPartNudge[]> = {};
  const movedRefs: BlockerDisplacementResult['movedRefs'] = [];

  for (const hint of hints) {
    const rk = normalizeRefKey(hint.ref);
    const pb = ownerByRef.get(rk);
    const origBlock = pb ? blockById.get(pb.blockId) : undefined;
    if (!pb || !origBlock) continue;
    const pocket = hint.pockets[0];
    if (!pocket) continue;
    // Invert block rigid transform: local = rotateCcw(world - origin, (360 - blockRot) % 360)
    const invRot = ((360 - pb.rotationDeg) % 360) as BlockRotationDeg;
    const [lx, ly] = rotatePointCcwMm(pocket.xMm - pb.originXMm, pocket.yMm - pb.originYMm, invRot);
    const localRot = normalizeAngleDeg(pocket.angleDeg - pb.rotationDeg);
    const nudge: BlockPartNudge = {
      ref: hint.ref,
      xMm: r4(lx),
      yMm: r4(ly),
      rotationDeg: localRot,
    };
    const nextList = [...(blockNudges[pb.blockId] ?? []), nudge];
    // Verify the nudged block stays 0 intra-block collisions in memory before proposing!
    try {
      const testBlock = applyNudgesToModuleBlock(worldScene, origBlock, nextList);
      const testVar = testBlock.variants.find((v) => v.variantId === testBlock.activeVariantId) ?? testBlock.variants[0];
      if (!testVar || testVar.intraBlockCollisions > 0) continue;
      blockNudges[pb.blockId] = nextList;
      movedRefs.push({
        blockId: pb.blockId,
        ref: hint.ref,
        xMm: pocket.xMm,
        yMm: pocket.yMm,
        rotationDeg: pocket.angleDeg,
        reason: pocket.reason,
      });
    } catch {
      continue;
    }
  }

  return movedRefs.length > 0 ? { blockNudges, movedRefs } : null;
}
