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
import type { PcbConstraints } from '@eda-pi/protocol';
import { classifyGnnNet } from './gnnSubcircuit.js';
import { resolveNetRoutingRule } from './localStageService.js';
import {
  buildMicroHybridProposal,
  evaluateProposalWithMicroJudge,
  type MicroJudgeDefectAlert,
  type MicroPlacerOptions,
} from './microLayoutPlacer.js';
import {
  buildModuleBlockVariantFromPoses,
  type BlockJudgeAlert,
  type BlockPortSpec,
  type BlockPreviewRoute,
  type BlockRectMm,
  type BlockRotationDeg,
  type CardinalSide,
  type ModuleBlock,
  type ModuleBlockVariant,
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
 * Flip all non-locked, non-through-hole, non-edge-connector SMD parts in a block's active variant
 * to `targetLayer` (`1` = Top, `2` = Bottom) while keeping exact Y-mirrored (`M_y`) footprints and layer-aware
 * collision rectangles so Top and Bottom blocks can overlap cleanly in Stage 2 Macro packing!
 */
export function flipBlockSmdToLayer(
  scene: Scene,
  block: ModuleBlock,
  targetLayer: 1 | 2,
  netMeta?: SynthesizeBlockOptions['netMeta'],
): ModuleBlock {
  const active = block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  if (!active) return block;
  const byRef = new Map<string, Body>();
  for (const p of scene.parts) byRef.set(normalizeRefKey(p.ref), p);
  const nudges: BlockPartNudge[] = [];
  for (const pr of active.partsRel) {
    if (pr.layer === targetLayer) continue;
    const body = byRef.get(normalizeRefKey(pr.ref));
    if (!body || body.fixed) continue;
    if (body.pins.some((p) => p.layer === 12 || p.layer === 3)) continue;
    if (targetLayer === 2 && isBoardEdgeOverhangPart(body)) continue;
    nudges.push({ ref: pr.ref, layer: targetLayer });
  }
  if (nudges.length === 0) return block;
  return applyNudgesToModuleBlock(scene, block, nudges, netMeta);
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
    /** Optional override for Rust worker timeout in ms (default: 20_000..25_000). */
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

  const connections: Route3DConnectionInput[] = [];
  const netWidthsMm: Record<string, number> = {};
  const netViasMm: Record<string, { holeMm: number; diameterMm: number }> = {};
  let minWidthNm = Infinity;
  let minClearNm = Infinity;
  const defaultViaRule = resolveNetRoutingRule('', {
    constraints: opts.constraints,
    defaultViaHoleMm: opts.viaHoleMm,
    defaultViaDiameterMm: opts.viaDiameterMm,
  });
  let connIdx = 0;

  const sortedNets = [...padsByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [net, list] of sortedNets) {
    if (list.length < 2) continue;
    const rule = resolveNetRoutingRule(net, {
      constraints: opts.constraints,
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
    const isPower = classifyGnnNet(net).isPower;

    // Prim's MST over all pads of this net inside the block (including same-part dual pads e.g. J1 VBUS_IN)
    const visited = new Set<number>([0]);
    while (visited.size < list.length) {
      let bestU = -1;
      let bestV = -1;
      let bestD = Infinity;
      for (const u of visited) {
        for (let v = 0; v < list.length; v++) {
          if (visited.has(v)) continue;
          const d = Math.hypot(list[u].pin.xNm - list[v].pin.xNm, list[u].pin.yNm - list[v].pin.yNm);
          if (d < bestD) {
            bestD = d;
            bestU = u;
            bestV = v;
          }
        }
      }
      if (bestU < 0 || bestV < 0) break;
      visited.add(bestV);
      const a = list[bestU].pin;
      const b = list[bestV].pin;
      const mapLayer = (l: number) => (l === 12 || l === 3 ? 12 : l === 2 ? 2 : 1);
      connections.push({
        id: `pv_${++connIdx}`,
        net,
        fromLayer: mapLayer(a.layer),
        toLayer: mapLayer(b.layer),
        fromPt: { xNm: a.xNm, yNm: a.yNm },
        toPt: { xNm: b.xNm, yNm: b.yNm },
        fromBounds: a.bounds,
        toBounds: b.bounds,
        // Let narrow signals claim clean direct top exits first while wider power trunks bridge cleanly under-body
        priority: isPower ? 10 : 15,
        widthNm: rule.widthNm,
        clearanceNm: rule.clearanceNm,
        viaHoleNm: rule.viaHoleNm,
        viaDiameterNm: rule.viaDiameterNm,
      });
    }
  }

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
  const resolvedMinWidthNm = Number.isFinite(minWidthNm) ? minWidthNm : 200_000;
  const resolvedMinClearNm = Number.isFinite(minClearNm) ? minClearNm : 152_000;
  const hasWidePreviewConn = connections.some((c) => (c.widthNm ?? resolvedMinWidthNm) > 200_000);
  const previewBaseWidthNm = hasWidePreviewConn
    ? Math.max(100_000, Math.min(resolvedMinWidthNm, 150_000))
    : Math.max(100_000, resolvedMinWidthNm);
  const effectiveViaHoleNm = Math.max(100_000, defaultViaRule.viaHoleNm);
  const effectiveViaDiamNm = Math.max(effectiveViaHoleNm + 100_000, defaultViaRule.viaDiameterNm);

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
      : connections.length > 14
        ? 25_000
        : 20_000;

  type PreviewAttempt = {
    res: Awaited<ReturnType<typeof route3DWithRustWorker>>;
    error?: string;
    timedOut: boolean;
    elapsedMs: number;
    gridNm: number;
  };

  // Route tight inside a 1.2mm apron first so inherited block copper stays compact inside the block silhouette;
  // only expand to 2.5mm if any intra-block connection could not finish inside the tight window.
  const runAtApron = async (apronNm: number, gridNm: number, timeoutMs: number): Promise<PreviewAttempt> => {
    const window = makeWindow(apronNm);
    const t0 = Date.now();
    try {
      const res = await route3DWithRustWorker(
        {
          gridNm,
          trackWidthNm: previewBaseWidthNm,
          clearanceNm: Math.max(100_000, resolvedMinClearNm),
          viaHoleNm: effectiveViaHoleNm,
          viaDiameterNm: effectiveViaDiamNm,
          allowVias: opts.allowVias !== false,
          layers: previewLayers,
          window,
          usable: window,
          obstacles,
          existingLines: [],
          pads,
          connections,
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

  let attempt = await runAtApron(1_200_000, initialGridNm, baseTimeoutMs);
  // If a fine 2-mil preview timed out, automatically fall back once to 4-mil (4x fewer voxels)
  // so complex local blocks still get fast visual preview copper without silent failure.
  if (!attempt.res && attempt.timedOut && initialGridNm < 101_600) {
    attempt = await runAtApron(1_200_000, 101_600, Math.min(18_000, baseTimeoutMs));
  }
  let rustRes = attempt.res;
  let usedGridNm = attempt.gridNm;
  if (rustRes && rustRes.unresolved.length > 0 && attempt.elapsedMs < 8_000) {
    const wider = await runAtApron(2_500_000, usedGridNm, Math.min(15_000, baseTimeoutMs));
    if (wider.res && wider.res.unresolved.length < rustRes.unresolved.length) {
      rustRes = wider.res;
    }
  }

  // Never silently drop preview_route on timeout/error: always return an explicit diagnostic payload
  // so agents never mistake a worker timeout for a routing topology limit or judge block!
  if (!rustRes) {
    const status: BlockPreviewRoute['status'] = attempt.timedOut
      ? 'timeout'
      : attempt.error
        ? 'error'
        : 'unavailable';
    const detail = attempt.error ?? 'Rust eda-core-cli 二进制不可用';
    return {
      engine: 'rust-3d',
      status,
      error: `局部沙盒预览布线${status === 'timeout' ? '超时' : status === 'unavailable' ? '不可用' : '异常'} (${attempt.elapsedMs}ms, ${connections.length} 条连接, grid=${r4(usedGridNm / 1e6)}mm, layers=${JSON.stringify(previewLayers)}): ${detail}。局部预览仅作快速可行性探针，不会阻塞块收口；跨块与复杂网请在最终落盘后由 route.rust_3d 分批布通。`,
      gridMm: r4(usedGridNm / 1e6),
      routedConns: 0,
      totalConns: connections.length,
      viaCount: 0,
      totalWirelengthMm: 0,
      durationMs: attempt.elapsedMs,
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

  const routedIds = new Set(rustRes.tracks.map((t) => t.connId));
  let wireNm = 0;
  const tracks = rustRes.tracks.map((t) => {
    wireNm += Math.hypot(t.b.xNm - t.a.xNm, t.b.yNm - t.a.yNm);
    return {
      net: t.net,
      layer: t.layer,
      widthMm: r4(t.widthNm / 1e6),
      aMm: [r4(t.a.xNm / 1e6), r4(t.a.yNm / 1e6)] as [number, number],
      bMm: [r4(t.b.xNm / 1e6), r4(t.b.yNm / 1e6)] as [number, number],
    };
  });
  const vias = rustRes.vias.map((v) => ({
    net: v.net,
    xMm: r4(v.xNm / 1e6),
    yMm: r4(v.yNm / 1e6),
    holeMm: r4(v.holeNm / 1e6),
    diameterMm: r4(v.diameterNm / 1e6),
  }));
  const unresolved = rustRes.unresolved.map((u) => ({ net: u.net, reason: u.reason }));

  return {
    engine: 'rust-3d',
    status: 'ok',
    gridMm: r4(usedGridNm / 1e6),
    routedConns: routedIds.size,
    totalConns: connections.length,
    viaCount: vias.length,
    totalWirelengthMm: r4(wireNm / 1e6),
    durationMs: rustRes.durationMs,
    netWidthsMm,
    netViasMm,
    tracks,
    vias,
    unresolved,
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

/**
 * Seamless full-block `Micro-Judge` guardrail + 1-round deterministic Auto-Polish:
 * - Evaluates ANY block's active variant (regardless of strategy, script, or nudges).
 * - When `autoPolish !== false` and `Micro-Judge` flags `pad_polarity_flipped` or
 *   `self_gnd_blocking` on rotatable 2-pin passives (`R/C/FB/L`), tries a 180° flip
 *   and adopts it ONLY if judge score strictly improves (or alert count drops) with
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
): Promise<{ block: ModuleBlock; autoPolishedRefs: string[] }> {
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

  let curVariant: ModuleBlockVariant = active;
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
    const noteTail = multiIcFiltered.notes.length
      ? `, multi-IC ok: ${multiIcFiltered.notes.join(' ')}`
      : '';
    curVariant = {
      ...curVariant,
      judgeScore: rep.pref_score,
      judgeAlertCount: multiIcFiltered.alerts.length,
      judgeSummary: `${rep.status} (pref=${rep.pref_score}, alerts=${multiIcFiltered.alerts.length}${noteTail})`,
      judgeAlerts: multiIcFiltered.alerts,
    };
  }

  const autoPolishedRefs: string[] = [];
  // Never silently mutate Agent or Micro poses unless caller explicitly opts in (`autoPolish === true`)!
  if (opts.autoPolish === true && evaluated && (curVariant.judgeAlerts?.length ?? 0) > 0) {
    const bodyByRef = new Map(scene.parts.map((p) => [normalizeRefKey(p.ref), p]));
    const anchorKey = block.anchorRef ? normalizeRefKey(block.anchorRef) : '';
    const flippable = new Set<string>();
    for (const al of curVariant.judgeAlerts ?? []) {
      if (al.code !== 'pad_polarity_flipped' && al.code !== 'self_gnd_blocking') continue;
      const rk = normalizeRefKey(al.ref);
      if (!rk || rk === anchorKey) continue;
      const body = bodyByRef.get(rk);
      if (!body || body.fixed || body.pins.length !== 2) continue;
      if (/^(R|C|FB|L)\d/i.test(body.ref)) {
        flippable.add(rk);
      }
    }

    if (flippable.size > 0) {
      const tryFlipSet = async (flipSet: ReadonlySet<string>): Promise<boolean> => {
        const candidatePoses = curVariant.partsRel.map((pr) => {
          const rk = normalizeRefKey(pr.ref);
          return {
            ref: pr.ref,
            xMm: pr.xMm,
            yMm: pr.yMm,
            rotationDeg: flipSet.has(rk) ? normalizeAngleDeg(pr.rotationDeg + 180) : pr.rotationDeg,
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
        const candEval = await runJudge(candVariant);
        if (candEval && evaluated) {
          const candFiltered = filterMultiIcSingleAnchorAlerts(
            scene,
            block,
            candVariant,
            toBlockJudgeAlerts(candEval.report.alerts),
            opts.constraints,
          );
          if (
            candEval.report.pref_score > evaluated.report.pref_score + 0.005 ||
            candFiltered.alerts.length < (curVariant.judgeAlertCount ?? 0)
          ) {
            evaluated = candEval;
            const rep = candEval.report;
            const noteTail = candFiltered.notes.length
              ? `, multi-IC ok: ${candFiltered.notes.join(' ')}`
              : '';
            curVariant = {
              ...candVariant,
              judgeScore: rep.pref_score,
              judgeAlertCount: candFiltered.alerts.length,
              judgeSummary: `${rep.status} (pref=${rep.pref_score}, alerts=${candFiltered.alerts.length}${noteTail}, auto-polished)`,
              judgeAlerts: candFiltered.alerts,
            };
            for (const pr of curVariant.partsRel) {
              if (flipSet.has(normalizeRefKey(pr.ref)) && !autoPolishedRefs.includes(pr.ref)) {
                autoPolishedRefs.push(pr.ref);
              }
            }
            return true;
          }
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
  };
}
