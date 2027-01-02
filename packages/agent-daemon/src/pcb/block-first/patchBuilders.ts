import crypto from 'node:crypto';
import type { PcbConstraints } from '@eda-pi/protocol';
import { insetBoardOutlineNm } from '../boardGeometry.js';
import {
  buildRoutingPriorityPlan,
  classifyNetRoutingPriority,
  detectParallelBusGroups,
  readPcbBrief,
  readPcbConstraints,
  type ParallelBusGroup,
  type RoutingPriorityPlan,
} from '../briefStore.js';
import {
  assertCallerRoutingParamsRespectRules,
  resolveEffectiveDesignRules,
  type EffectiveDesignRules,
} from '../designRules.js';
import { isGndNetName, resolveNetRoutingRule, type ResolvedNetRoutingRule } from '../localStageService.js';
import {
  previewRouteToLocalCopper,
  type BlockPreviewRoute,
  type ModuleBlock,
  type ModuleBlockVariant,
} from '../moduleBlock.js';
import { normalizeRefKey, type PcbPatch } from '../pcbPatch.js';
import {
  parseTrackCornerStyle,
  smoothRoutedTracksInMemory,
  type TrackCornerStyle,
} from '../pcbTrackMicroOps.js';
import {
  computeTwoPinSmdBodyGapNm,
  route3DWithRustWorker,
  type CongestionHeatmapV2Output,
  type Route3DConnectionInput,
  type Route3DPadInput,
  type RouteHint3DInput,
} from '../rustCoreBridge.js';
import type { BoundsNm } from '../padBounds.js';
import {
  EDGE,
  expand,
  resolveDefaultGndPourLayers,
  resolveDefaultRoutingLayers,
  type Scene,
} from '../scene.js';

export function computeSceneStamp(scene: Scene, lockedRefs: ReadonlyArray<string>): string {
  const refs = scene.parts
    .map(
      (p) =>
        `${normalizeRefKey(p.ref)}:${p.addIntoBom === false ? 'dnp' : 'act'}:${p.fixed ? '1' : '0'}:${Math.round(p.xNm / 1e4)},${Math.round(p.yNm / 1e4)},${Math.round(p.rotation)},${p.layer}`,
    )
    .sort();
  const locks = [...new Set(lockedRefs.map(normalizeRefKey))].sort();
  const liveTrackCount = scene.tracks?.length ?? 0;
  const liveViaCount = (scene.obstacles ?? []).filter((o) => o.type === 'Via').length;
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        board: scene.board,
        outlineMissing: Boolean(scene.outlineMissing),
        holes: scene.boardHoles?.length ?? 0,
        refs,
        locks,
        liveTrackCount,
        liveViaCount,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

export function finiteOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export const r4 = (n: number) => Math.round(n * 10000) / 10000;

export function parseNumericMap(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v);
    if (k.trim() && Number.isFinite(n) && n > 0) out[k.trim()] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Union explicit `params.protected_nets` / `params.protected_primitive_ids` with any
 * project-persisted protection lists on `pcb-constraints.yaml`.
 */
export function resolveProtectedCopperSets(
  params: Record<string, unknown>,
  constraints?: ReturnType<typeof readPcbConstraints> | null,
): { protectedNetKeys: Set<string>; protectedPrimitiveIds: Set<string> } {
  const protectedNetKeys = new Set<string>();
  const protectedPrimitiveIds = new Set<string>();
  const addNets = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const s = String(item ?? '').trim().toUpperCase();
      if (s) protectedNetKeys.add(s);
    }
  };
  const addIds = (raw: unknown) => {
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      const s = String(item ?? '').trim();
      if (s) protectedPrimitiveIds.add(s);
    }
  };
  addNets(params.protected_nets);
  addIds(params.protected_primitive_ids);
  if (constraints && typeof constraints === 'object') {
    const rec = constraints as unknown as Record<string, unknown>;
    addNets(rec.protected_nets);
    addIds(rec.protected_primitive_ids);
    addIds(rec.protected_primitives);
  }
  return { protectedNetKeys, protectedPrimitiveIds };
}

export function withClearanceOverridesConstraints(
  constraints: PcbConstraints | null | undefined,
  resolvedNetClearancesMm: Record<string, number>,
): PcbConstraints {
  const base: PcbConstraints = constraints ?? {
    schema_version: 'pcb-constraints/v1',
    locked_refs: [],
    assembly_clearances: [],
    protected_exits: [],
    priority_targets: [],
    pin_name_overrides: [],
    net_rules: [],
  };
  const overrideKeys = new Set(Object.keys(resolvedNetClearancesMm).map((n) => n.trim().toUpperCase()));
  return {
    ...base,
    net_rules: [
      ...(base.net_rules ?? []).filter((r) => !overrideKeys.has(r.net.trim().toUpperCase())),
      ...Object.entries(resolvedNetClearancesMm).map(([net, clearance_mm]) => {
        const prev = (base.net_rules ?? []).find(
          (r) => r.net.trim().toUpperCase() === net.trim().toUpperCase(),
        );
        return {
          ...(prev ?? {}),
          net,
          clearance_mm,
          source: prev?.source ?? ('agent' as const),
        };
      }),
    ],
  };
}

export function isProtectedNet(
  net: string | undefined,
  protectedNetKeys: ReadonlySet<string>,
): boolean {
  if (!net || protectedNetKeys.size === 0) return false;
  const upper = net.trim().toUpperCase();
  if (!upper) return false;
  if (protectedNetKeys.has(upper)) return true;
  for (const pat of protectedNetKeys) {
    if (pat === '*') return true;
    if (pat.endsWith('*') && upper.startsWith(pat.slice(0, -1))) return true;
    if (pat.startsWith('*') && upper.endsWith(pat.slice(1))) return true;
  }
  return false;
}

export interface FinePitchNeckDownEntry {
  conn_id: string;
  net: string;
  pad_ref: string;
  pad_width_mm: number;
  neighbor_pitch_mm: number;
  neighbor_gap_mm: number;
  requested_width_mm: number;
  neck_width_mm: number;
  clearance_mm: number;
}

interface FinePitchPadMetric {
  padRef: string;
  padWidthMm: number;
  neighborPitchMm: number;
  neighborGapMm: number;
  centerToNeighborEdgeMm: number;
}

function buildFinePitchPadIndex(scene: Scene): Map<string, FinePitchPadMetric> {
  const index = new Map<string, FinePitchPadMetric>();
  const isRoutable = (part: Scene['parts'][number]): boolean => {
    if (part.addIntoBom !== false) return true;
    return (
      part.pins.length > 0 &&
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm
    );
  };
  for (const part of scene.parts) {
    if (!isRoutable(part) || part.pins.length < 3) continue;
    for (let i = 0; i < part.pins.length; i++) {
      const p = part.pins[i];
      const pNetUpper = (p.net ?? '').trim().toUpperCase();
      const padW = (p.bounds.maxXNm - p.bounds.minXNm) / 1e6;
      const padH = (p.bounds.maxYNm - p.bounds.minYNm) / 1e6;
      const padWidthMm = Math.min(padW, padH);
      if (!Number.isFinite(padWidthMm) || padWidthMm <= 0.05) continue;

      let minPitchMm = Infinity;
      let minGapMm = Infinity;
      let minCenterToEdgeMm = Infinity;
      for (let j = 0; j < part.pins.length; j++) {
        if (i === j) continue;
        const q = part.pins[j];
        if (!layersConnect25D(p.layer, q.layer)) continue;
        const qNetUpper = (q.net ?? '').trim().toUpperCase();
        // Same-net adjacent pins do not constrain clearance
        if (pNetUpper && qNetUpper && pNetUpper === qNetUpper) continue;
        const pitchMm = Math.hypot(p.xNm - q.xNm, p.yNm - q.yNm) / 1e6;
        if (pitchMm < 0.05) continue;
        const gapMm = boxToBoxDistNm(p.bounds, q.bounds) / 1e6;
        const centerToEdgeMm = pointToBoxDistNm(p.xNm, p.yNm, q.bounds) / 1e6;
        if (pitchMm < minPitchMm) minPitchMm = pitchMm;
        if (gapMm < minGapMm) minGapMm = gapMm;
        if (centerToEdgeMm < minCenterToEdgeMm) minCenterToEdgeMm = centerToEdgeMm;
      }
      if (minPitchMm <= 0.8 + 1e-4 || minGapMm <= 0.4 + 1e-4) {
        const metric: FinePitchPadMetric = {
          padRef: `${part.ref}.${p.number}`,
          padWidthMm,
          neighborPitchMm: minPitchMm,
          neighborGapMm: minGapMm,
          centerToNeighborEdgeMm: minCenterToEdgeMm,
        };
        index.set(`${p.net.trim()}:${p.xNm}:${p.yNm}`, metric);
      }
    }
  }
  return index;
}

/**
 * Automatically neck down connection trace width when a net's trunk width exceeds a fine-pitch
 * pad's safe exit corridor (`padWidthMm` or `2 * (centerToNeighborEdgeMm - clearance - gridQuant)`),
 * preserving full DRC clearance and the >= 0.10 mm JLC trace-width floor.
 */
function applyFinePitchNeckDownToConnections(
  scene: Scene,
  connections: Route3DConnectionInput[],
  alternateConnections: Map<string, Route3DConnectionInput[]>,
  opts: {
    defaultWidthNm: number;
    defaultClearanceNm: number;
    gridNm: number;
  },
): FinePitchNeckDownEntry[] {
  const fpIndex = buildFinePitchPadIndex(scene);
  if (fpIndex.size === 0) return [];
  const applied: FinePitchNeckDownEntry[] = [];
  const gridQuantMarginMm = Math.max(0.025, (opts.gridNm / 1e6) * 0.55);

  const adjustConnection = (c: Route3DConnectionInput, record: boolean) => {
    const cands: FinePitchPadMetric[] = [];
    const fromFp = fpIndex.get(`${c.net}:${c.fromPt.xNm}:${c.fromPt.yNm}`);
    const toFp = fpIndex.get(`${c.net}:${c.toPt.xNm}:${c.toPt.yNm}`);
    if (fromFp) cands.push(fromFp);
    if (toFp) cands.push(toFp);
    if (cands.length === 0) return;

    const requestedWidthMm = (c.widthNm ?? opts.defaultWidthNm) / 1e6;
    const connClearMm = (c.clearanceNm ?? opts.defaultClearanceNm) / 1e6;
    let bestLimitMm = Infinity;
    let limiting: FinePitchPadMetric | null = null;
    for (const fp of cands) {
      const pitchClearLimitMm = 2 * (fp.centerToNeighborEdgeMm - connClearMm - gridQuantMarginMm);
      const safeMm =
        pitchClearLimitMm >= 0.1
          ? Math.min(fp.padWidthMm, pitchClearLimitMm)
          : Math.min(fp.padWidthMm, 0.12);
      const flooredMm = Math.max(0.1, Math.floor(safeMm * 1000) / 1000);
      if (flooredMm < bestLimitMm) {
        bestLimitMm = flooredMm;
        limiting = fp;
      }
    }
    if (limiting && requestedWidthMm > bestLimitMm + 0.005) {
      const neckWidthMm = Math.max(0.1, Math.min(requestedWidthMm, bestLimitMm));
      c.widthNm = Math.round(neckWidthMm * 1e6);
      if (record) {
        applied.push({
          conn_id: c.id,
          net: c.net,
          pad_ref: limiting.padRef,
          pad_width_mm: r4(limiting.padWidthMm),
          neighbor_pitch_mm: r4(limiting.neighborPitchMm),
          neighbor_gap_mm: r4(limiting.neighborGapMm),
          requested_width_mm: r4(requestedWidthMm),
          neck_width_mm: r4(neckWidthMm),
          clearance_mm: r4(connClearMm),
        });
      }
    }
  };

  for (const c of connections) adjustConnection(c, true);
  for (const alts of alternateConnections.values()) {
    for (const a of alts) adjustConnection(a, false);
  }
  return applied;
}

export function summarizeBlock(block: ModuleBlock) {
  const active =
    block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  return {
    block_id: block.blockId,
    title: block.title,
    strategy: block.strategy,
    ref_count: block.refs.length,
    refs: block.refs,
    anchor_ref: block.anchorRef,
    edge_preference: block.edgePreference ?? null,
    domain: block.domain ?? 'neutral',
    ...(block.microStatus ? { micro_status: block.microStatus } : {}),
    ...(block.microFallbackReason ? { micro_fallback_reason: block.microFallbackReason } : {}),
    active_variant_id: block.activeVariantId,
    ...(block.delivery?.variant_id===block.activeVariantId ? { delivery:block.delivery } : {}),
    active_variant: active
      ? {
          variant_id: active.variantId,
          label: active.label,
          aabb_mm: { w: active.aabb.width, h: active.aabb.height },
          real_area_mm2: active.realAreaMm2,
          fill_ratio: active.fillRatio,
          collision_rect_count: active.collisionRects.length,
          intra_block_collisions: active.intraBlockCollisions,
          port_count: active.ports.length,
          ports: active.ports.map((p) => ({
            net: p.net,
            side: p.side,
            x_mm: p.localXMm,
            y_mm: p.localYMm,
            ...(p.signalClass ? { signal_class: p.signalClass } : {}),
          })),
          ...(active.judgeScore !== undefined ? { judge_score: active.judgeScore } : {}),
          ...(active.judgeAlertCount !== undefined ? { judge_alert_count: active.judgeAlertCount } : {}),
          ...(active.judgeSummary ? { judge_summary: active.judgeSummary } : {}),
          ...(active.judgeAlerts?.length
            ? {
                judge_alerts: active.judgeAlerts.slice(0, 8).map((a) => ({
                  ref: a.ref,
                  code: a.code,
                  severity: a.severity,
                  hint: a.message,
                  ...(a.suggestedAction ? { fix: a.suggestedAction } : {}),
                })),
              }
            : {}),
          ...(active.previewRoute
            ? {
                preview_route: {
                  engine: active.previewRoute.engine,
                  ...(active.previewRoute.status ? { status: active.previewRoute.status } : {}),
                  ...(active.previewRoute.error ? { error: active.previewRoute.error } : {}),
                  ...(active.previewRoute.gridMm !== undefined ? { grid_mm: active.previewRoute.gridMm } : {}),
                  routed_conns: active.previewRoute.routedConns,
                  total_conns: active.previewRoute.totalConns,
                  via_count: active.previewRoute.viaCount,
                  wirelength_mm: active.previewRoute.totalWirelengthMm,
                  duration_ms: active.previewRoute.durationMs,
                  net_widths_mm: active.previewRoute.netWidthsMm,
                  ...(active.previewRoute.netViasMm ? { net_vias_mm: active.previewRoute.netViasMm } : {}),
                  ...(active.previewRoute.unresolved.length
                    ? { unresolved: active.previewRoute.unresolved }
                    : {}),
                },
              }
            : {}),
          ...(active.localTracks?.length || active.localVias?.length
            ? {
                local_copper: {
                  source: active.localCopperSource ?? 'script',
                  track_polylines: active.localTracks?.length ?? 0,
                  track_segments: (active.localTracks ?? []).reduce(
                    (acc, t) => acc + Math.max(0, t.pointsMm.length - 1),
                    0,
                  ),
                  vias: active.localVias?.length ?? 0,
                },
              }
            : {}),
        }
      : null,
    variants: block.variants.map((v) => ({
      variant_id: v.variantId,
      label: v.label,
      w_mm: v.aabb.width,
      h_mm: v.aabb.height,
      fill_ratio: v.fillRatio,
      intra_collisions: v.intraBlockCollisions,
      ...(v.judgeScore !== undefined ? { judge_score: v.judgeScore } : {}),
    })),
  };
}

export function attachPreviewRouteToVariant(
  variant: ModuleBlockVariant,
  previewRoute: BlockPreviewRoute,
): ModuleBlockVariant {
  const hasExplicitScriptCopper =
    variant.localCopperSource === 'script' ||
    (variant.localCopperSource === undefined &&
      Boolean(variant.localTracks?.length || variant.localVias?.length));
  if (hasExplicitScriptCopper) {
    return {
      ...variant,
      localCopperSource: 'script',
      previewRoute,
    };
  }
  const bridged = previewRouteToLocalCopper(previewRoute);
  return {
    ...variant,
    previewRoute,
    localTracks: bridged.localTracks.length ? bridged.localTracks : undefined,
    localVias: bridged.localVias.length ? bridged.localVias : undefined,
    localCopperSource:
      bridged.localTracks.length || bridged.localVias.length ? 'preview_route' : undefined,
  };
}

function layersConnect25D(a: number, b: number): boolean {
  if (a === 0 || a === 12 || a === 3 || b === 0 || b === 12 || b === 3) return true;
  return a === b;
}

function pointToSegDistNm(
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
  if (lenSq <= 1) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function segsIntersectNm(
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
    qx >= Math.min(ox, px) - 1 &&
    qx <= Math.max(ox, px) + 1 &&
    qy >= Math.min(oy, py) - 1 &&
    qy <= Math.max(oy, py) + 1;
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (Math.abs(d1) <= 1 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(d2) <= 1 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  if (Math.abs(d3) <= 1 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(d4) <= 1 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  return false;
}

function segToSegDistNm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segsIntersectNm(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegDistNm(ax, ay, cx, cy, dx, dy),
    pointToSegDistNm(bx, by, cx, cy, dx, dy),
    pointToSegDistNm(cx, cy, ax, ay, bx, by),
    pointToSegDistNm(dx, dy, ax, ay, bx, by),
  );
}

function pointToBoxDistNm(px: number, py: number, box: Scene['board']): number {
  const dx = px < box.minXNm ? box.minXNm - px : px > box.maxXNm ? px - box.maxXNm : 0;
  const dy = py < box.minYNm ? box.minYNm - py : py > box.maxYNm ? py - box.maxYNm : 0;
  return Math.hypot(dx, dy);
}

function boxToBoxDistNm(a: Scene['board'], b: Scene['board']): number {
  const dx = a.maxXNm < b.minXNm ? b.minXNm - a.maxXNm : b.maxXNm < a.minXNm ? a.minXNm - b.maxXNm : 0;
  const dy = a.maxYNm < b.minYNm ? b.minYNm - a.maxYNm : b.maxYNm < a.minYNm ? a.minYNm - b.maxYNm : 0;
  return Math.hypot(dx, dy);
}

function segToBoxDistNm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: Scene['board'],
): number {
  if (
    (ax >= box.minXNm && ax <= box.maxXNm && ay >= box.minYNm && ay <= box.maxYNm) ||
    (bx >= box.minXNm && bx <= box.maxXNm && by >= box.minYNm && by <= box.maxYNm)
  ) {
    return 0;
  }
  return Math.min(
    segToSegDistNm(ax, ay, bx, by, box.minXNm, box.minYNm, box.maxXNm, box.minYNm),
    segToSegDistNm(ax, ay, bx, by, box.maxXNm, box.minYNm, box.maxXNm, box.maxYNm),
    segToSegDistNm(ax, ay, bx, by, box.maxXNm, box.maxYNm, box.minXNm, box.maxYNm),
    segToSegDistNm(ax, ay, bx, by, box.minXNm, box.maxYNm, box.minXNm, box.minYNm),
  );
}

/**
 * 2.5D copper-aware incremental netlist connection planner for `route.rust_3d`.
 *
 * Detects pads already electrically bridged by inherited intra-block tracks + vias (or manual copper)
 * using layer-aware Union-Find so `route.rust_3d`:
 * 1. Completely skips nets whose pads already belong to a single connected island (`alreadyRoutedNets`).
 * 2. Emits ONLY cross-component MST edges for partially-routed nets (connecting islands across blocks
 *    without ever re-routing already-routed intra-block spans).
 */
export function planIncrementalNetConnections(
  scene: Scene,
  nets: ReadonlyArray<string>,
  opts: {
    effectiveLayers: ReadonlyArray<number>;
    constraints?: ReturnType<typeof readPcbConstraints>;
    overrideWidthsMm?: Record<string, number>;
    overrideClearancesMm?: Record<string, number>;
    overrideViaHolesMm?: Record<string, number>;
    overrideViaDiametersMm?: Record<string, number>;
    defaultWidthMm: number;
    defaultClearanceMm: number;
    defaultViaHoleMm?: number;
    defaultViaDiameterMm?: number;
    usePowerSmartDefault: boolean;
    incremental?: boolean;
    protectedNetKeys?: ReadonlySet<string>;
    brief?: ReturnType<typeof readPcbBrief>;
    priorityNets?: ReadonlyArray<string>;
    /** Optional readout of actual pad islands, before the spanning tree adds any airwires. */
    padIslands?: Map<string, Array<Array<{ name: string; id: string }>>>;
  },
): {
  connections: Route3DConnectionInput[];
  alternateConnections: Map<string, Route3DConnectionInput[]>;
  alreadyRoutedNets: string[];
  skippedIntraBlockEdges: number;
  resolvedNetWidthsMm: Record<string, number>;
  resolvedNetClearancesMm: Record<string, number>;
  resolvedNetWidthSources: Record<string, ResolvedNetRoutingRule['source']>;
  resolvedNetViasMm: Record<string, { holeMm: number; diameterMm: number }>;
  resolvedNetPriorities: Record<string, { tier: string; rustPriority: number; groupKey: string; source: string }>;
  routingPriorityPlan: RoutingPriorityPlan;
  parallelBusGroups: ParallelBusGroup[];
  minConnWidthNm: number;
  minConnClearNm: number;
  eligibleNetCount: number;
} {
  const incremental = opts.incremental !== false;
  const netSet = new Set(nets);
  const allBoardNetNamesUpper = new Set<string>();
  for (const part of scene.parts) {
    for (const pin of part.pins) {
      if (pin.net && pin.net.trim()) allBoardNetNamesUpper.add(pin.net.trim().toUpperCase());
    }
  }
  const briefNetMap = new Map<string, NonNullable<NonNullable<ReturnType<typeof readPcbBrief>>['nets']>[number]>();
  for (const bn of opts.brief?.nets ?? []) {
    if (bn?.name) briefNetMap.set(bn.name.trim().toUpperCase(), bn);
  }
  const overridePriorityIdx = new Map<string, number>();
  for (let i = 0; i < (opts.priorityNets?.length ?? 0); i++) {
    const k = String(opts.priorityNets?.[i] ?? '').trim().toUpperCase();
    if (k && !overridePriorityIdx.has(k)) overridePriorityIdx.set(k, i);
  }
  const resolvedNetPriorities: Record<string, { tier: string; rustPriority: number; groupKey: string; source: string }> = {};
  const padsByNet = new Map<string, Array<{ partRef: string; pin: Scene['parts'][number]['pins'][number] }>>();
  const isRoutableElectricalPart = (part: Scene['parts'][number]): boolean => {
    if (part.addIntoBom !== false) return true;
    // In-board DNP footprints (e.g. C28 NFC trim cap, Y1 crystal, R10..R12, J2 CR2032) have real
    // copper pads & official EasyEDA ratlines and MUST be routed & protected as pad obstacles;
    // out-of-board excluded DNP parts or 0-pin mechanical symbols remain skipped.
    if (part.pins.length === 0) return false;
    return (
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm
    );
  };

  for (const part of scene.parts) {
    if (!isRoutableElectricalPart(part)) continue;
    for (const pin of part.pins) {
      if (pin.net && netSet.has(pin.net)) {
        const list = padsByNet.get(pin.net) ?? [];
        list.push({ partRef: part.ref, pin });
        padsByNet.set(pin.net, list);
      }
    }
  }

  // Index existing copper primitives by net for fast 2.5D connectivity Union-Find
  const exactTracksByNet = new Map<string, NonNullable<Scene['tracks']>>();
  const exactTrackIds = new Set<string>();
  for (const tr of scene.tracks ?? []) {
    exactTrackIds.add(tr.id);
    if (!tr.net || !netSet.has(tr.net)) continue;
    const arr = exactTracksByNet.get(tr.net) ?? [];
    arr.push(tr);
    exactTracksByNet.set(tr.net, arr);
  }
  const viasByNet = new Map<string, Array<{ cxNm: number; cyNm: number; radiusNm: number }>>();
  const fallbackBoxesByNet = new Map<string, Array<{ layer: number; bounds: Scene['board'] }>>();
  for (const o of scene.obstacles ?? []) {
    if (!o.net || !netSet.has(o.net)) continue;
    if (o.type === 'Via') {
      const arr = viasByNet.get(o.net) ?? [];
      arr.push({
        cxNm: Math.round((o.bounds.minXNm + o.bounds.maxXNm) * 0.5),
        cyNm: Math.round((o.bounds.minYNm + o.bounds.maxYNm) * 0.5),
        radiusNm: Math.max(
          150_000,
          Math.round(Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) * 0.5),
        ),
      });
      viasByNet.set(o.net, arr);
    } else if (
      // P0-2: Only trust thin axis-aligned Line/Track AABBs when exact `scene.tracks` wasn't captured.
      // Never trust diagonal line AABBs or concave Fill/Region bounding boxes (prevents false air-gap merges!).
      !exactTrackIds.has(o.id) &&
      (o.type === 'Line' || o.type === 'Track') &&
      (o.layer === 1 || o.layer === 2 || o.layer === 12 || (o.layer >= 15 && o.layer <= 44))
    ) {
      const dx = Math.abs(o.bounds.maxXNm - o.bounds.minXNm);
      const dy = Math.abs(o.bounds.maxYNm - o.bounds.minYNm);
      if (Math.min(dx, dy) <= 600_000) {
        const arr = fallbackBoxesByNet.get(o.net) ?? [];
        arr.push({ layer: o.layer, bounds: o.bounds });
        fallbackBoxesByNet.set(o.net, arr);
      }
    }
  }

  // P0-2: 8 µm touch tolerance safely absorbs r4/mil rounding while NEVER bridging real open-circuit air gaps!
  const TOUCH_TOL_NM = 8_000;
  const connections: Route3DConnectionInput[] = [];
  const alternateConnections = new Map<string, Route3DConnectionInput[]>();
  const alreadyRoutedNets: string[] = [];
  let skippedIntraBlockEdges = 0;
  let eligibleNetCount = 0;
  const resolvedNetWidthsMm: Record<string, number> = {};
  const resolvedNetClearancesMm: Record<string, number> = {};
  const resolvedNetWidthSources: Record<string, ResolvedNetRoutingRule['source']> = {};
  const resolvedNetViasMm: Record<string, { holeMm: number; diameterMm: number }> = {};
  let minConnWidthNm = Infinity;
  let minConnClearNm = Infinity;
  let connIdx = 0;

  // P1-1: Preserve Layer 12 for Through-Hole pads so Rust ROUTE3D can exit on any copper layer without gratuitous vias
  const resolvePinLayer = (pinLayer: number): number => {
    if (pinLayer === 12 || pinLayer === 3) return 12;
    if (opts.effectiveLayers.includes(pinLayer)) return pinLayer;
    return pinLayer === 2 ? 2 : 1;
  };

  // P0-1: Always enforce unified editor + constraints rule floor on every routed net
  const effectiveRulesForPlan = resolveEffectiveDesignRules(scene, opts.constraints);

  // P2-1: Iterate deduplicated `netSet` so duplicate entries in `nets[]` never emit duplicate edges
  for (const net of netSet) {
    const list = padsByNet.get(net) ?? [];
    const terminal = (i: number) => ({
      name: normalizeRefKey(list[i].partRef) + '.' + list[i].pin.number,
      id: list[i].pin.id,
    });
    if (opts.padIslands && list.length === 1) opts.padIslands.set(net, [[terminal(0)]]);
    if (list.length < 2) continue;
    eligibleNetCount++;
    const rule = resolveNetRoutingRule(net, {
      constraints: opts.constraints,
      effectiveRules: effectiveRulesForPlan,
      overrideWidthsMm: opts.overrideWidthsMm,
      overrideClearancesMm: opts.overrideClearancesMm,
      overrideViaHolesMm: opts.overrideViaHolesMm,
      overrideViaDiametersMm: opts.overrideViaDiametersMm,
      defaultWidthMm: opts.defaultWidthMm,
      defaultClearanceMm: opts.defaultClearanceMm,
      defaultViaHoleMm: opts.defaultViaHoleMm,
      defaultViaDiameterMm: opts.defaultViaDiameterMm,
      usePowerSmartDefault: opts.usePowerSmartDefault,
    });
    resolvedNetWidthsMm[net] = rule.widthMm;
    resolvedNetClearancesMm[net] = rule.clearanceMm;
    resolvedNetWidthSources[net] = rule.source;
    resolvedNetViasMm[net] = { holeMm: rule.viaHoleMm, diameterMm: rule.viaDiameterMm };

    const padCount = list.length;
    const forceIncremental = incremental || isProtectedNet(net, opts.protectedNetKeys ?? new Set());
    const netTracks = forceIncremental ? (exactTracksByNet.get(net) ?? []) : [];
    const netVias = forceIncremental ? (viasByNet.get(net) ?? []) : [];
    const netBoxes = forceIncremental ? (fallbackBoxesByNet.get(net) ?? []) : [];
    const totalNodes = padCount + netTracks.length + netVias.length + netBoxes.length;
    const parent = Int32Array.from({ length: totalNodes }, (_, idx) => idx);
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r];
      let c = x;
      while (parent[c] !== r) {
        const nxt = parent[c];
        parent[c] = r;
        c = nxt;
      }
      return r;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    if (forceIncremental && (netTracks.length > 0 || netVias.length > 0 || netBoxes.length > 0)) {
      const trackOff = padCount;
      const viaOff = padCount + netTracks.length;
      const boxOff = viaOff + netVias.length;

      // Pad <-> Track / Via / FallbackBox
      for (let pi = 0; pi < padCount; pi++) {
        const pin = list[pi].pin;
        const pLayer = pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1;
        for (let ti = 0; ti < netTracks.length; ti++) {
          const tr = netTracks[ti];
          if (!layersConnect25D(pLayer, tr.layer)) continue;
          if (segToBoxDistNm(tr.a.xNm, tr.a.yNm, tr.b.xNm, tr.b.yNm, pin.bounds) <= tr.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(pi, trackOff + ti);
          }
        }
        for (let vi = 0; vi < netVias.length; vi++) {
          const v = netVias[vi];
          if (pointToBoxDistNm(v.cxNm, v.cyNm, pin.bounds) <= v.radiusNm + TOUCH_TOL_NM) {
            unite(pi, viaOff + vi);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          const bx = netBoxes[bi];
          if (!layersConnect25D(pLayer, bx.layer)) continue;
          if (boxToBoxDistNm(pin.bounds, bx.bounds) <= TOUCH_TOL_NM) {
            unite(pi, boxOff + bi);
          }
        }
      }

      // Track <-> Track / Via / FallbackBox
      for (let i = 0; i < netTracks.length; i++) {
        const t1 = netTracks[i];
        for (let j = i + 1; j < netTracks.length; j++) {
          const t2 = netTracks[j];
          if (!layersConnect25D(t1.layer, t2.layer)) continue;
          if (
            segToSegDistNm(t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm, t2.a.xNm, t2.a.yNm, t2.b.xNm, t2.b.yNm) <=
            (t1.widthNm + t2.widthNm) * 0.5 + TOUCH_TOL_NM
          ) {
            unite(trackOff + i, trackOff + j);
          }
        }
        for (let vi = 0; vi < netVias.length; vi++) {
          const v = netVias[vi];
          if (pointToSegDistNm(v.cxNm, v.cyNm, t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm) <= v.radiusNm + t1.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(trackOff + i, viaOff + vi);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          const bx = netBoxes[bi];
          if (!layersConnect25D(t1.layer, bx.layer)) continue;
          if (segToBoxDistNm(t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm, bx.bounds) <= t1.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(trackOff + i, boxOff + bi);
          }
        }
      }

      // Via <-> Via / FallbackBox
      for (let i = 0; i < netVias.length; i++) {
        const v1 = netVias[i];
        for (let j = i + 1; j < netVias.length; j++) {
          const v2 = netVias[j];
          if (Math.hypot(v1.cxNm - v2.cxNm, v1.cyNm - v2.cyNm) <= v1.radiusNm + v2.radiusNm + TOUCH_TOL_NM) {
            unite(viaOff + i, viaOff + j);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          if (pointToBoxDistNm(v1.cxNm, v1.cyNm, netBoxes[bi].bounds) <= v1.radiusNm + TOUCH_TOL_NM) {
            unite(viaOff + i, boxOff + bi);
          }
        }
      }

      // FallbackBox <-> FallbackBox
      for (let i = 0; i < netBoxes.length; i++) {
        for (let j = i + 1; j < netBoxes.length; j++) {
          if (!layersConnect25D(netBoxes[i].layer, netBoxes[j].layer)) continue;
          if (boxToBoxDistNm(netBoxes[i].bounds, netBoxes[j].bounds) <= TOUCH_TOL_NM) {
            unite(boxOff + i, boxOff + j);
          }
        }
      }
    }

    // Group pads into already-connected islands
    const compMap = new Map<number, number[]>();
    for (let pi = 0; pi < padCount; pi++) {
      const root = find(pi);
      const arr = compMap.get(root) ?? [];
      arr.push(pi);
      compMap.set(root, arr);
    }
    const components = [...compMap.values()];
    if (opts.padIslands) {
      opts.padIslands.set(net, components.map(group => group.map(terminal)));
    }
    const totalFullEdges = padCount - 1;
    const neededCrossEdges = Math.max(0, components.length - 1);
    skippedIntraBlockEdges += totalFullEdges - neededCrossEdges;

    if (components.length <= 1) {
      alreadyRoutedNets.push(net);
      continue;
    }

    // P2-1: Only active unrouted nets determine base width/clearance for Rust ROUTE3D
    if (rule.widthNm < minConnWidthNm) minConnWidthNm = rule.widthNm;
    if (rule.clearanceNm < minConnClearNm) minConnClearNm = rule.clearanceNm;

    // Component-level Prim's MST: connect only disconnected islands via their closest pad pair,
    // while recording ranked alternate pad pairs (P1-3) for fallback if the closest pad is boxed in!
    const visitedComps = new Set<number>([0]);
    while (visitedComps.size < components.length) {
      let bestCompU = -1;
      let bestCompV = -1;
      let bestD = Infinity;
      for (const cu of visitedComps) {
        for (let cv = 0; cv < components.length; cv++) {
          if (visitedComps.has(cv)) continue;
          for (const u of components[cu]) {
            for (const v of components[cv]) {
              const d = Math.hypot(
                list[u].pin.xNm - list[v].pin.xNm,
                list[u].pin.yNm - list[v].pin.yNm,
              );
              if (d < bestD) {
                bestD = d;
                bestCompU = cu;
                bestCompV = cv;
              }
            }
          }
        }
      }
      if (bestCompU < 0 || bestCompV < 0) break;
      visitedComps.add(bestCompV);

      const pairs: Array<{ u: number; v: number; d: number }> = [];
      for (const u of components[bestCompU]) {
        for (const v of components[bestCompV]) {
          pairs.push({
            u,
            v,
            d: Math.hypot(list[u].pin.xNm - list[v].pin.xNm, list[u].pin.yNm - list[v].pin.yNm),
          });
        }
      }
      pairs.sort((p1, p2) => p1.d - p2.d);
      const id = `c_${++connIdx}`;
      const netUpper = net.trim().toUpperCase();
      const prioInfo = classifyNetRoutingPriority(net, {
        briefNet: briefNetMap.get(netUpper) ?? null,
        ruleWidthMm: rule.widthNm / 1e6,
        overridePriorityIndex: overridePriorityIdx.get(netUpper),
        allNetNamesUpper: allBoardNetNamesUpper,
      });
      resolvedNetPriorities[net] = {
        tier: prioInfo.tier,
        rustPriority: prioInfo.rustPriority,
        groupKey: prioInfo.groupKey,
        source: prioInfo.source,
      };
      const makeConn = (pair: { u: number; v: number; d: number }, altSuffix?: number): Route3DConnectionInput => {
        const a = list[pair.u].pin;
        const b = list[pair.v].pin;
        const fromL = resolvePinLayer(a.layer);
        const toL = resolvePinLayer(b.layer);
        const sameLayer = fromL === toL || fromL === 12 || toL === 12;
        // Combine electrical tier priority (`>= 100` enters Rust pipeline.rs protected fast-lane for P0/P1)
        // with local short-jump bonus (`<= 3.5mm` decoupling bridges lock in before long negotiable buses,
        // while staying `< 100` so P2..P4 never usurp P0/P1 RF/XTAL/diff/power-hot-loop corridors).
        let priority = prioInfo.rustPriority;
        if (sameLayer && pair.d <= 3_500_000) {
          priority = priority >= 100 ? priority + 3 : Math.min(98, Math.max(priority + 10, 95));
        } else if (sameLayer && pair.d <= 6_000_000) {
          priority = priority >= 100 ? priority + 1 : Math.min(92, priority + 5);
        }
        return {
          id: altSuffix ? `${id}_alt${altSuffix}` : id,
          net,
          fromLayer: fromL,
          toLayer: toL,
          fromPt: { xNm: a.xNm, yNm: a.yNm },
          toPt: { xNm: b.xNm, yNm: b.yNm },
          fromBounds: a.bounds,
          toBounds: b.bounds,
          priority,
          widthNm: rule.widthNm,
          clearanceNm: rule.clearanceNm,
          viaHoleNm: rule.viaHoleNm,
          viaDiameterNm: rule.viaDiameterNm,
        };
      };
      connections.push(makeConn(pairs[0]));
      if (pairs.length > 1) {
        alternateConnections.set(
          id,
          pairs.slice(1, 4).map((p, idx) => makeConn(p, idx + 1)),
        );
      }
    }
  }

  // Parallel Bus-Group River Promotion & Contiguous Bit-Order Sequencing:
  // Detect >=3-bit parallel digital bus families (e.g. DEC1_B0..B12, TM_MMT0..3, SEG_A..G) so they
  // route consecutively in natural bit order inside the P3 bus band (58..64, strictly below P0/P1/P2
  // and above P4 stray control wires) instead of interleaving randomly and fragmenting bus streets!
  const parallelBusGroups: ParallelBusGroup[] = detectParallelBusGroups(nets);
  const busMetaByNetUpper = new Map<string, { prefix: string; bitIndex: number; groupSize: number }>();
  for (const grp of parallelBusGroups) {
    for (const m of grp.members) {
      busMetaByNetUpper.set(m.net.toUpperCase(), {
        prefix: grp.prefix,
        bitIndex: m.bitIndex,
        groupSize: grp.members.length,
      });
    }
  }
  if (busMetaByNetUpper.size > 0) {
    for (const c of connections) {
      const nu = c.net.trim().toUpperCase();
      const bm = busMetaByNetUpper.get(nu);
      const tier = resolvedNetPriorities[c.net]?.tier;
      if (bm && (tier === 'P3' || tier === 'P4') && c.priority < 70) {
        const busBandPrio = Math.min(64, 58 + Math.floor(bm.groupSize / 3));
        if (busBandPrio > c.priority) {
          c.priority = busBandPrio;
          const alts = alternateConnections.get(c.id);
          if (alts) {
            for (const ac of alts) ac.priority = Math.max(ac.priority, busBandPrio);
          }
        }
      }
    }
    connections.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      const ba = busMetaByNetUpper.get(a.net.trim().toUpperCase());
      const bb = busMetaByNetUpper.get(b.net.trim().toUpperCase());
      if (ba && bb) {
        if (ba.groupSize !== bb.groupSize) return bb.groupSize - ba.groupSize;
        if (ba.prefix !== bb.prefix) return ba.prefix.localeCompare(bb.prefix);
        if (ba.bitIndex !== bb.bitIndex) return ba.bitIndex - bb.bitIndex;
      } else if (ba !== bb) {
        return ba ? -1 : 1;
      }
      const da = Math.abs(a.fromPt.xNm - a.toPt.xNm) + Math.abs(a.fromPt.yNm - a.toPt.yNm);
      const db = Math.abs(b.fromPt.xNm - b.toPt.xNm) + Math.abs(b.fromPt.yNm - b.toPt.yNm);
      return da - db;
    });
  }

  const routingPriorityPlan = buildRoutingPriorityPlan(nets, {
    brief: opts.brief,
    constraints: opts.constraints,
    priorityNets: opts.priorityNets,
    netWidthsMm: resolvedNetWidthsMm,
  });

  return {
    connections,
    alternateConnections,
    alreadyRoutedNets,
    skippedIntraBlockEdges,
    resolvedNetWidthsMm,
    resolvedNetClearancesMm,
    resolvedNetWidthSources,
    resolvedNetViasMm,
    resolvedNetPriorities,
    routingPriorityPlan,
    parallelBusGroups,
    minConnWidthNm: Number.isFinite(minConnWidthNm) ? minConnWidthNm : Math.round(opts.defaultWidthMm * 1e6),
    minConnClearNm: Number.isFinite(minConnClearNm) ? minConnClearNm : Math.round(opts.defaultClearanceMm * 1e6),
    eligibleNetCount,
  };
}

/**
 * Build soft-penalty protection hints (`RouteHint3DInput` `kind: 'soft_keepout'`) for ALL
 * currently unrouted non-GND pins and ultra-short (< 3.5 mm) pending ratlines across the board,
 * including nets NOT in the active routing batch!
 *
 * Prevents greedy single-wire local optima (e.g. a signal trace cutting across the mouth of an
 * adjacent unrouted IC power pin, or slicing straight through a 0.8 mm decoupling-cap jumper).
 */
export function collectUnroutedGuardSoftKeepoutHints(
  scene: Scene,
  opts: {
    effectiveLayers: number[];
    constraints: ReturnType<typeof readPcbConstraints>;
    defaultWidthMm: number;
    defaultClearanceMm: number;
    defaultViaHoleMm?: number;
    defaultViaDiameterMm?: number;
    incremental?: boolean;
  },
): RouteHint3DInput[] {
  const isRoutablePart = (part: Scene['parts'][number]): boolean => {
    if (part.addIntoBom !== false) return true;
    return (
      part.pins.length > 0 &&
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm
    );
  };

  const allNonGndNets = new Set<string>();
  const pinOwnerByPos = new Map<string, { part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>();
  for (const part of scene.parts) {
    if (!isRoutablePart(part)) continue;
    for (const pin of part.pins) {
      const net = (pin.net ?? '').trim();
      if (!net || isGndNetName(net)) continue;
      allNonGndNets.add(net);
      pinOwnerByPos.set(`${net}:${pin.xNm}:${pin.yNm}`, { part, pin });
    }
  }
  if (allNonGndNets.size === 0) return [];

  const pending = planIncrementalNetConnections(scene, [...allNonGndNets], {
    effectiveLayers: opts.effectiveLayers,
    constraints: opts.constraints,
    defaultWidthMm: opts.defaultWidthMm,
    defaultClearanceMm: opts.defaultClearanceMm,
    defaultViaHoleMm: opts.defaultViaHoleMm,
    defaultViaDiameterMm: opts.defaultViaDiameterMm,
    usePowerSmartDefault: true,
    incremental: opts.incremental !== false,
  });
  if (pending.connections.length === 0) return [];

  const hints: RouteHint3DInput[] = [];
  const emittedPadGuards = new Set<string>();
  const MOUTH_REACH_NM = 850_000; // 0.85 mm outward escape mouth
  const SIDE_MARGIN_NM = 40_000; // 0.04 mm (stays strictly clear of adjacent fine-pitch pins!)
  const SHORT_RATLINE_MAX_NM = 3_500_000; // 3.5 mm short local bridge protection
  const CORRIDOR_HALF_W_NM = 150_000; // 0.15 mm half-width strip

  const emitPadMouthGuard = (net: string, pt: { xNm: number; yNm: number }, layer: number) => {
    const key = `${net}:${pt.xNm}:${pt.yNm}`;
    if (emittedPadGuards.has(key)) return;
    emittedPadGuards.add(key);
    const owner = pinOwnerByPos.get(key);
    if (!owner || owner.part.pins.length < 4) return;
    const { part, pin } = owner;
    const dx = pin.xNm - part.xNm;
    const dy = pin.yNm - part.yNm;
    if (Math.abs(dx) < 50_000 && Math.abs(dy) < 50_000) return;
    const b = pin.bounds;
    let mouth: Scene['board'];
    if (Math.abs(dx) >= Math.abs(dy)) {
      if (dx < 0) {
        mouth = {
          minXNm: b.minXNm - MOUTH_REACH_NM,
          maxXNm: b.minXNm,
          minYNm: b.minYNm - SIDE_MARGIN_NM,
          maxYNm: b.maxYNm + SIDE_MARGIN_NM,
        };
      } else {
        mouth = {
          minXNm: b.maxXNm,
          maxXNm: b.maxXNm + MOUTH_REACH_NM,
          minYNm: b.minYNm - SIDE_MARGIN_NM,
          maxYNm: b.maxYNm + SIDE_MARGIN_NM,
        };
      }
    } else if (dy < 0) {
      mouth = {
        minXNm: b.minXNm - SIDE_MARGIN_NM,
        maxXNm: b.maxXNm + SIDE_MARGIN_NM,
        minYNm: b.minYNm - MOUTH_REACH_NM,
        maxYNm: b.minYNm,
      };
    } else {
      mouth = {
        minXNm: b.minXNm - SIDE_MARGIN_NM,
        maxXNm: b.maxXNm + SIDE_MARGIN_NM,
        minYNm: b.maxYNm,
        maxYNm: b.maxYNm + MOUTH_REACH_NM,
      };
    }
    hints.push({
      kind: 'soft_keepout',
      layer: layer === 12 ? 0 : layer,
      bounds: mouth,
      allowNet: net,
      penalty: 45,
    });
  };

  for (const c of pending.connections) {
    emitPadMouthGuard(c.net, c.fromPt, c.fromLayer);
    emitPadMouthGuard(c.net, c.toPt, c.toLayer);

    // Protect ultra-short same-layer pending ratlines (e.g. U4.12 <-> C23.1, C30.1 <-> C31.1)
    const sameLayer = c.fromLayer === c.toLayer || c.fromLayer === 12 || c.toLayer === 12;
    if (!sameLayer) continue;
    const dist = Math.hypot(c.toPt.xNm - c.fromPt.xNm, c.toPt.yNm - c.fromPt.yNm);
    if (dist < 150_000 || dist > SHORT_RATLINE_MAX_NM) continue;
    const effLayer = c.fromLayer !== 12 ? c.fromLayer : c.toLayer !== 12 ? c.toLayer : 1;
    const steps = dist > 1_200_000 ? 3 : 2;
    for (let s = 0; s < steps; s++) {
      const t0 = s / steps;
      const t1 = (s + 1) / steps;
      const x0 = Math.round(c.fromPt.xNm + (c.toPt.xNm - c.fromPt.xNm) * t0);
      const y0 = Math.round(c.fromPt.yNm + (c.toPt.yNm - c.fromPt.yNm) * t0);
      const x1 = Math.round(c.fromPt.xNm + (c.toPt.xNm - c.fromPt.xNm) * t1);
      const y1 = Math.round(c.fromPt.yNm + (c.toPt.yNm - c.fromPt.yNm) * t1);
      hints.push({
        kind: 'soft_keepout',
        layer: effLayer,
        bounds: {
          minXNm: Math.min(x0, x1) - CORRIDOR_HALF_W_NM,
          maxXNm: Math.max(x0, x1) + CORRIDOR_HALF_W_NM,
          minYNm: Math.min(y0, y1) - CORRIDOR_HALF_W_NM,
          maxYNm: Math.max(y0, y1) + CORRIDOR_HALF_W_NM,
        },
        allowNet: c.net,
        penalty: 55,
      });
    }
  }

  return hints;
}

export function resolveAdaptiveRoutingGridNm(opts: {
  parts: ReadonlyArray<Scene['parts'][number]>;
  window: BoundsNm;
  explicitGridMm?: number;
  probeMode?: boolean;
}): { gridNm: number; hasFinePitchIcPads: boolean; windowSpanMm: number } {
  const windowSpanNm = Math.max(
    opts.window.maxXNm - opts.window.minXNm,
    opts.window.maxYNm - opts.window.minYNm,
  );
  const windowSpanMm = Math.round((windowSpanNm / 1e6) * 100) / 100;
  if (
    typeof opts.explicitGridMm === 'number' &&
    Number.isFinite(opts.explicitGridMm) &&
    opts.explicitGridMm > 0
  ) {
    return {
      gridNm: Math.max(50_800, Math.min(254_000, Math.round(opts.explicitGridMm * 1e6))),
      hasFinePitchIcPads: false,
      windowSpanMm,
    };
  }
  const winExt = expand(opts.window, 2_000_000);
  const hasFinePitchIcPads = opts.parts.some((p) => {
    if (p.pins.length < 8) return false;
    const overlapsWin =
      p.bounds.maxXNm >= winExt.minXNm &&
      p.bounds.minXNm <= winExt.maxXNm &&
      p.bounds.maxYNm >= winExt.minYNm &&
      p.bounds.minYNm <= winExt.maxYNm;
    if (!overlapsWin) return false;
    for (let i = 0; i < p.pins.length; i++) {
      const pin = p.pins[i];
      const minDim = Math.min(
        Math.abs(pin.bounds.maxXNm - pin.bounds.minXNm),
        Math.abs(pin.bounds.maxYNm - pin.bounds.minYNm),
      );
      if (minDim < 350_000) return true;
      for (let j = i + 1; j < p.pins.length; j++) {
        const other = p.pins[j];
        const dist = Math.hypot(pin.xNm - other.xNm, pin.yNm - other.yNm);
        if (dist > 10_000 && dist < 600_000) return true;
      }
    }
    return false;
  });

  if (opts.probeMode) {
    return {
      gridNm: windowSpanNm > 70_000_000 && !hasFinePitchIcPads ? 127_000 : 101_600,
      hasFinePitchIcPads,
      windowSpanMm,
    };
  }
  if (!hasFinePitchIcPads) {
    if (windowSpanNm > 130_000_000) {
      return { gridNm: 127_000, hasFinePitchIcPads, windowSpanMm };
    }
    if (windowSpanNm > 75_000_000) {
      return { gridNm: 101_600, hasFinePitchIcPads, windowSpanMm };
    }
  }
  return { gridNm: 50_800, hasFinePitchIcPads, windowSpanMm };
}

export async function buildRoute3DPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  workspaceDir?: string,
): Promise<{
  patch: PcbPatch;
  routedSegments: number;
  viaCount: number;
  unresolved: Array<{ id: string; net: string; reason: string }>;
  alreadyRoutedNets: string[];
  skippedIntraBlockEdges: number;
  existingTracksRespected: number;
  durationMs: number;
  netWidthsMm: Record<string, number>;
  netClearancesMm: Record<string, number>;
  netWidthSources: Record<string, ResolvedNetRoutingRule['source']>;
  netViasMm: Record<string, { holeMm: number; diameterMm: number }>;
  layersUsed: number[];
  cornerStyle: TrackCornerStyle | 'none';
  smoothedCorners: number;
  smoothedCurves: number;
  unroutedGuardHintCount?: number;
  congestionV2?: CongestionHeatmapV2Output;
  probeMode?: boolean;
  skippedFallbackRetries?: boolean;
  maxRoundsCap?: number;
  probeGridNm?: number;
  effectiveGridMm?: number;
  budgetStopped?: boolean;
  fallbackTimedOut?: boolean;
  neck_down_applied: FinePitchNeckDownEntry[];
  protectedNets?: string[];
  protectedPrimitiveIds?: string[];
  routingPriorityPlan: RoutingPriorityPlan;
  parallelBusGroups?: ParallelBusGroup[];
  rustCalls: number;
}> {
  const nets = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (nets.length === 0) {
    throw new Error('route.rust_3d 需要非空 nets[] 网络列表');
  }
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
    : undefined;
  const effectiveLayers = resolveDefaultRoutingLayers(scene, {
    ...(explicitLayers?.length ? { requestedLayers: explicitLayers } : {}),
  });
  const probeMode = params.probe_mode === true;
  const skipFallbackRetries = probeMode || params.skip_fallback_retries === true;
  const maxRoundsCap = probeMode
    ? Math.max(1, Math.min(4, Math.round(finiteOr(params.max_rounds, 4))))
    : typeof params.max_rounds === 'number' && Number.isFinite(params.max_rounds)
      ? Math.max(1, Math.min(8, Math.round(params.max_rounds)))
      : undefined;
  const startedAtMs = Date.now();
  const minTimeoutMs = probeMode ? 50 : 5_000;
  const defaultTimeoutMs = probeMode ? 20_000 : 45_000;
  const routeTimeoutMs = Math.max(
    minTimeoutMs,
    Math.min(90_000, finiteOr(params.timeout_ms, defaultTimeoutMs)),
  );
  const deadlineMs = startedAtMs + routeTimeoutMs;
  const remainingTimeoutMs = () => Math.max(0, deadlineMs - Date.now());
  const explicitTrackWidth = params.track_width_mm !== undefined;
  const trackWidthMm = Math.max(0.08, Math.min(5, finiteOr(params.track_width_mm, 0.15)));
  const clearanceMm = Math.max(0.08, Math.min(2, finiteOr(params.clearance_mm, 0.15)));
  const explicitViaHoleMm =
    typeof params.via_hole_mm === 'number' && Number.isFinite(params.via_hole_mm) && params.via_hole_mm > 0
      ? params.via_hole_mm
      : undefined;
  const explicitViaDiamMm =
    typeof params.via_diameter_mm === 'number' && Number.isFinite(params.via_diameter_mm) && params.via_diameter_mm > 0
      ? params.via_diameter_mm
      : undefined;
  const allowVias = params.allow_vias !== false;
  const lockTracks = params.lock_tracks === true;
  const cornerStyle = probeMode
    ? 'none'
    : parseTrackCornerStyle(params.corner_style ?? params.style, 'chamfer45');
  const chamferMm =
    typeof params.chamfer_mm === 'number' && Number.isFinite(params.chamfer_mm) ? params.chamfer_mm : undefined;
  const bezierRadiusMm =
    typeof params.bezier_radius_mm === 'number' && Number.isFinite(params.bezier_radius_mm)
      ? params.bezier_radius_mm
      : undefined;
  const bezierSegments =
    typeof params.bezier_segments === 'number' && Number.isFinite(params.bezier_segments)
      ? params.bezier_segments
      : undefined;
  const incremental = params.incremental !== false;
  const overrideWidthsMm = parseNumericMap(params.net_widths_mm);
  const overrideClearancesMm = parseNumericMap(params.net_clearances_mm);
  const overrideViaHolesMm = parseNumericMap(params.net_via_holes_mm);
  const overrideViaDiametersMm = parseNumericMap(params.net_via_diameters_mm);
  const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
  const effectiveRules: EffectiveDesignRules = resolveEffectiveDesignRules(scene, constraints, workspaceDir);
  assertCallerRoutingParamsRespectRules(
    {
      track_width_mm: params.track_width_mm,
      clearance_mm: params.clearance_mm,
      via_hole_mm: params.via_hole_mm,
      via_diameter_mm: params.via_diameter_mm,
      net_widths_mm: overrideWidthsMm,
      net_clearances_mm: overrideClearancesMm,
      net_via_holes_mm: overrideViaHolesMm,
      net_via_diameters_mm: overrideViaDiametersMm,
      allow_rule_under_editor: params.allow_rule_under_editor,
    },
    effectiveRules,
  );
  const brief = workspaceDir ? readPcbBrief(workspaceDir) : null;
  const priorityNets = Array.isArray(params.priority_nets)
    ? (params.priority_nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : undefined;
  const { protectedNetKeys, protectedPrimitiveIds } = resolveProtectedCopperSets(params, constraints);
  const defaultViaRule = resolveNetRoutingRule('', {
    constraints,
    effectiveRules,
    defaultViaHoleMm: explicitViaHoleMm,
    defaultViaDiameterMm: explicitViaDiamMm,
  });
  const viaHoleMm = defaultViaRule.viaHoleMm;
  const viaDiamMm = defaultViaRule.viaDiameterMm;

  // Pass exact existing track capsules via `existingLines` and exclude their IDs from bloated AABB `obstacles`
  const exactTrackIds = new Set<string>();
  const existingLines = (scene.tracks ?? []).map((tr) => {
    exactTrackIds.add(tr.id);
    return {
      layer: tr.layer,
      net: tr.net,
      widthNm: tr.widthNm,
      a: tr.a,
      b: tr.b,
    };
  });

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const allPads: Route3DPadInput[] = [];
  const allBodyKeepouts: RouteHint3DInput[] = [];
  // P0-1: Exclude dynamic copper pours (`Pour`/`Poured`) so copper layers remain routable and repour automatically,
  // EXCEPT any explicitly protected primitive ID or protected net obstacle which stays immovable!
  const allObstacles: Array<{ layer: number; net: string; bounds: Scene['board'] }> = scene.obstacles
    .filter((o) => {
      if (exactTrackIds.has(o.id)) return false;
      const isProtectedObs =
        protectedPrimitiveIds.has(o.id) || isProtectedNet(o.net, protectedNetKeys);
      if (isProtectedObs) return true;
      return o.type !== 'Pour' && o.type !== 'Poured';
    })
    .map((o) => ({
      layer: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11 ? 12 : o.layer,
      net: o.net,
      bounds: o.bounds,
    }));

  for (const part of scene.parts) {
    const inBoardElectricalDnp =
      part.addIntoBom === false &&
      part.pins.length > 0 &&
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm;
    if (part.addIntoBom === false && !inBoardElectricalDnp) continue;
    const bodyGap = computeTwoPinSmdBodyGapNm(part);
    if (bodyGap) {
      allBodyKeepouts.push({
        kind: 'keepout',
        layer: bodyGap.layer,
        bounds: bodyGap.keepoutBox,
        allowNet: '',
      });
    }
    for (let pi = 0; pi < part.pins.length; pi++) {
      const pin = part.pins[pi];
      allPads.push({
        id: `${part.ref}.${pin.number}`,
        net: pin.net,
        layer: pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
        ...(bodyGap && pi === 0 ? { bodyGap: bodyGap.rawGap } : {}),
      });
    }
    for (const hole of part.holes ?? []) {
      allObstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
  }

  const plan = planIncrementalNetConnections(scene, nets, {
    effectiveLayers,
    constraints,
    overrideWidthsMm,
    overrideClearancesMm,
    overrideViaHolesMm,
    overrideViaDiametersMm,
    defaultWidthMm: trackWidthMm,
    defaultClearanceMm: clearanceMm,
    defaultViaHoleMm: explicitViaHoleMm,
    defaultViaDiameterMm: explicitViaDiamMm,
    usePowerSmartDefault: !explicitTrackWidth,
    incremental,
    protectedNetKeys,
    brief,
    priorityNets,
  });

  if (plan.eligibleNetCount === 0) {
    throw new Error(`指定网络 ${nets.join(', ')} 在当前 PCB 上不足 2 个可连焊盘`);
  }
  if (plan.connections.length === 0) {
    return {
      patch: {
        label: `route-rust3d-${nets.length}-nets-already-routed`,
        source: 'library_tool',
      },
      routedSegments: 0,
      viaCount: 0,
      unresolved: [],
      alreadyRoutedNets: plan.alreadyRoutedNets,
      skippedIntraBlockEdges: plan.skippedIntraBlockEdges,
      existingTracksRespected: existingLines.length,
      durationMs: 0,
      netWidthsMm: plan.resolvedNetWidthsMm,
      netClearancesMm: plan.resolvedNetClearancesMm,
      netWidthSources: plan.resolvedNetWidthSources,
      netViasMm: plan.resolvedNetViasMm,
      layersUsed: effectiveLayers,
      cornerStyle,
      smoothedCorners: 0,
      smoothedCurves: 0,
      ...(probeMode ? { probeMode: true } : {}),
      ...(skipFallbackRetries ? { skippedFallbackRetries: true } : {}),
      ...(maxRoundsCap !== undefined ? { maxRoundsCap } : {}),
      neck_down_applied: [],
      ...(protectedNetKeys.size ? { protectedNets: [...protectedNetKeys] } : {}),
      ...(protectedPrimitiveIds.size ? { protectedPrimitiveIds: [...protectedPrimitiveIds] } : {}),
      routingPriorityPlan: plan.routingPriorityPlan,
      rustCalls: 0,
    };
  }

  const usable = expand(scene.board, -EDGE);
  const explicitGridMm =
    typeof params.grid_mm === 'number' && Number.isFinite(params.grid_mm) && params.grid_mm > 0
      ? params.grid_mm
      : undefined;

  // Compute cropped vs full window FIRST so adaptive grid uses the actual target routing window!
  let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;
  for (const c of plan.connections) {
    cMinX = Math.min(cMinX, c.fromBounds.minXNm, c.toBounds.minXNm);
    cMinY = Math.min(cMinY, c.fromBounds.minYNm, c.toBounds.minYNm);
    cMaxX = Math.max(cMaxX, c.fromBounds.maxXNm, c.toBounds.maxXNm);
    cMaxY = Math.max(cMaxY, c.fromBounds.maxYNm, c.toBounds.maxYNm);
  }
  const APRON_NM = 14_000_000;
  const croppedWindow = {
    minXNm: Math.max(scene.board.minXNm, cMinX - APRON_NM),
    minYNm: Math.max(scene.board.minYNm, cMinY - APRON_NM),
    maxXNm: Math.min(scene.board.maxXNm, cMaxX + APRON_NM),
    maxYNm: Math.min(scene.board.maxYNm, cMaxY + APRON_NM),
  };
  const boardArea = Math.max(1, (scene.board.maxXNm - scene.board.minXNm) * (scene.board.maxYNm - scene.board.minYNm));
  const cropArea = Math.max(1, (croppedWindow.maxXNm - croppedWindow.minXNm) * (croppedWindow.maxYNm - croppedWindow.minYNm));
  const useCropped = !skipFallbackRetries && cropArea < boardArea * 0.72;
  const initialWindow = useCropped ? croppedWindow : scene.board;

  const adaptiveGrid = resolveAdaptiveRoutingGridNm({
    parts: scene.parts,
    window: initialWindow,
    explicitGridMm,
    probeMode,
  });
  const effectiveGridNm = adaptiveGrid.gridNm;

  // Automatic fine-pitch neck-down escape: when a connection's trunk width exceeds a fine-pitch
  // pad's safe exit corridor, compute a DRC-safe neck-down width so 0.5mm-pitch pins don't fail
  // with BlockedAnchor solely from trunk width.
  const allowFinePitchNeckDown = params.allow_fine_pitch_neck_down !== false;
  const neckDownApplied = allowFinePitchNeckDown
    ? applyFinePitchNeckDownToConnections(scene, plan.connections, plan.alternateConnections, {
        defaultWidthNm: plan.minConnWidthNm,
        defaultClearanceNm: plan.minConnClearNm,
        gridNm: effectiveGridNm,
      })
    : [];

  // Keep grid base width at a fine-pitch neck-down floor (<= 0.15 mm) whenever wide power nets are present
  const effectiveMinConnWidthNm = Math.min(
    plan.minConnWidthNm,
    ...plan.connections.map((c) => c.widthNm ?? plan.minConnWidthNm),
  );
  const hasWideConn = plan.connections.some((c) => (c.widthNm ?? effectiveMinConnWidthNm) > 200_000);
  const gridBaseWidthNm = hasWideConn
    ? Math.max(100_000, Math.min(effectiveMinConnWidthNm, 150_000))
    : Math.max(100_000, effectiveMinConnWidthNm);

  const protectUnroutedEscapes = probeMode
    ? params.protect_unrouted_escapes === true
    : params.protect_unrouted_escapes !== false;
  const unroutedGuardHints = protectUnroutedEscapes
    ? collectUnroutedGuardSoftKeepoutHints(scene, {
        effectiveLayers,
        constraints,
        defaultWidthMm: trackWidthMm,
        defaultClearanceMm: clearanceMm,
        defaultViaHoleMm: explicitViaHoleMm,
        defaultViaDiameterMm: explicitViaDiamMm,
        incremental,
      })
    : [];
  const allHints: RouteHint3DInput[] = [...allBodyKeepouts, ...unroutedGuardHints];

  const boxOverlaps = (a: Scene['board'], b: Scene['board']) =>
    a.maxXNm >= b.minXNm && a.minXNm <= b.maxXNm && a.maxYNm >= b.minYNm && a.minYNm <= b.maxYNm;
  const filterForWindow = (
    win: Scene['board'],
    lines: typeof existingLines,
    obs: typeof allObstacles,
    pads: typeof allPads,
    hints: RouteHint3DInput[],
  ) => {
    if (win === scene.board) return { lines, obs, pads, hints };
    const ext = expand(win, 2_000_000);
    return {
      lines: lines.filter((l) => {
        const lxMin = Math.min(l.a.xNm, l.b.xNm) - l.widthNm;
        const lxMax = Math.max(l.a.xNm, l.b.xNm) + l.widthNm;
        const lyMin = Math.min(l.a.yNm, l.b.yNm) - l.widthNm;
        const lyMax = Math.max(l.a.yNm, l.b.yNm) + l.widthNm;
        return lxMax >= ext.minXNm && lxMin <= ext.maxXNm && lyMax >= ext.minYNm && lyMin <= ext.maxYNm;
      }),
      obs: obs.filter((o) => boxOverlaps(o.bounds, ext)),
      pads: pads.filter((p) => boxOverlaps(p.bounds, ext)),
      hints: hints.filter((h) => (h.kind !== 'keepout' && h.kind !== 'soft_keepout') || boxOverlaps(h.bounds, ext)),
    };
  };

  const initBudgetMs = remainingTimeoutMs();
  if (initBudgetMs <= 0) {
    throw new Error(`route.rust_3d 超过时间预算 (${routeTimeoutMs} ms)`);
  }
  const initFiltered = filterForWindow(initialWindow, existingLines, allObstacles, allPads, allHints);
  let rustCalls = 1;
  let res = await route3DWithRustWorker(
    {
      gridNm: effectiveGridNm,
      trackWidthNm: gridBaseWidthNm,
      clearanceNm: Math.max(80_000, plan.minConnClearNm),
      viaHoleNm: Math.round(viaHoleMm * 1e6),
      viaDiameterNm: Math.round(viaDiamMm * 1e6),
      allowVias,
      layers: effectiveLayers,
      window: initialWindow,
      usable,
      obstacles: initFiltered.obs,
      existingLines: initFiltered.lines,
      pads: initFiltered.pads,
      connections: plan.connections,
      ...(initFiltered.hints.length ? { hints: initFiltered.hints } : {}),
    },
    { timeoutMs: initBudgetMs },
  );
  if (!res) {
    throw new Error('Rust eda-core-cli 二进制不可用，无法执行 route.rust_3d');
  }

  let allTracks = [...res.tracks];
  let allVias = [...res.vias];
  let totalDurationMs = res.durationMs;
  let remainingUnresolved = res.unresolved;
  let latestCongestionV2 = res.congestionV2;
  let budgetStopped = Boolean(res.budgetStopped);
  let fallbackTimedOut = false;

  // If cropped regional window left unresolved connections, first try an expanded +28 mm
  // intermediate window before falling back to the full board.
  // Crucially: every fallback pass is wrapped in try/catch so a fallback timeout NEVER throws
  // away already-routed tracks/vias from Pass 1!
  if (!skipFallbackRetries && !budgetStopped && useCropped && remainingUnresolved.length > 0 && remainingTimeoutMs() >= 2_500) {
    const buildRunningState = () => {
      const runningLines = [
        ...existingLines,
        ...allTracks.map((t) => ({ layer: t.layer, net: t.net, widthNm: t.widthNm, a: t.a, b: t.b })),
      ];
      const runningObs = [
        ...allObstacles,
        ...allVias.map((v) => {
          const vr = Math.round(v.diameterNm * 0.5);
          return {
            layer: 12,
            net: v.net,
            bounds: { minXNm: v.xNm - vr, minYNm: v.yNm - vr, maxXNm: v.xNm + vr, maxYNm: v.yNm + vr },
          };
        }),
      ];
      return { runningLines, runningObs };
    };

    const midUnresolvedSet = new Set(remainingUnresolved.map((u) => u.connId));
    const midRetryConns = plan.connections.filter((c) => midUnresolvedSet.has(c.id));
    const midBudgetMs = remainingTimeoutMs();
    if (midRetryConns.length > 0 && midBudgetMs >= 2_500) {
      let mMinX = Infinity, mMinY = Infinity, mMaxX = -Infinity, mMaxY = -Infinity;
      for (const c of midRetryConns) {
        mMinX = Math.min(mMinX, c.fromBounds.minXNm, c.toBounds.minXNm);
        mMinY = Math.min(mMinY, c.fromBounds.minYNm, c.toBounds.minYNm);
        mMaxX = Math.max(mMaxX, c.fromBounds.maxXNm, c.toBounds.maxXNm);
        mMaxY = Math.max(mMaxY, c.fromBounds.maxYNm, c.toBounds.maxYNm);
      }
      const MID_APRON_NM = 28_000_000;
      const midWindow = {
        minXNm: Math.max(scene.board.minXNm, mMinX - MID_APRON_NM),
        minYNm: Math.max(scene.board.minYNm, mMinY - MID_APRON_NM),
        maxXNm: Math.min(scene.board.maxXNm, mMaxX + MID_APRON_NM),
        maxYNm: Math.min(scene.board.maxYNm, mMaxY + MID_APRON_NM),
      };
      const midSpanNm = Math.max(midWindow.maxXNm - midWindow.minXNm, midWindow.maxYNm - midWindow.minYNm);
      const midArea = Math.max(1, (midWindow.maxXNm - midWindow.minXNm) * (midWindow.maxYNm - midWindow.minYNm));
      if (midSpanNm <= 60_500_000 && midArea < boardArea * 0.85 && midArea > cropArea * 1.15) {
        const { runningLines, runningObs } = buildRunningState();
        const midFiltered = filterForWindow(midWindow, runningLines, runningObs, allPads, allHints);
        const midGrid = resolveAdaptiveRoutingGridNm({
          parts: scene.parts,
          window: midWindow,
          explicitGridMm,
          probeMode,
        }).gridNm;
        rustCalls += 1;
        try {
          const midRetry = await route3DWithRustWorker(
            {
              gridNm: midGrid,
              trackWidthNm: gridBaseWidthNm,
              clearanceNm: Math.max(80_000, plan.minConnClearNm),
              viaHoleNm: Math.round(viaHoleMm * 1e6),
              viaDiameterNm: Math.round(viaDiamMm * 1e6),
              allowVias,
              layers: effectiveLayers,
              window: midWindow,
              usable,
              obstacles: midFiltered.obs,
              existingLines: midFiltered.lines,
              pads: midFiltered.pads,
              connections: midRetryConns,
              ...(midFiltered.hints.length ? { hints: midFiltered.hints } : {}),
            },
            { timeoutMs: midBudgetMs },
          );
          if (midRetry) {
            totalDurationMs += midRetry.durationMs;
            allTracks.push(...midRetry.tracks);
            allVias.push(...midRetry.vias);
            remainingUnresolved = midRetry.unresolved;
            if (midRetry.congestionV2) latestCongestionV2 = midRetry.congestionV2;
            if (midRetry.budgetStopped) budgetStopped = true;
          }
        } catch (err) {
          if (/timed?\s*out|timeout|ETIMEDOUT/i.test(String(err))) fallbackTimedOut = true;
        }
      }
    }

    const fullBudgetMs = remainingTimeoutMs();
    if (!budgetStopped && !fallbackTimedOut && remainingUnresolved.length > 0 && fullBudgetMs >= 2_500) {
      const unresolvedIdSet = new Set(remainingUnresolved.map((u) => u.connId));
      const retryConns = plan.connections.filter((c) => unresolvedIdSet.has(c.id));
      if (retryConns.length > 0) {
        const { runningLines, runningObs } = buildRunningState();
        const hasBudgetExceededLongNet = remainingUnresolved.some((u) => {
          if (!/BudgetExceeded/i.test(u.reason)) return false;
          const c = retryConns.find((rc) => rc.id === u.connId);
          if (!c) return true;
          const distNm =
            Math.abs(c.fromPt.xNm - c.toPt.xNm) + Math.abs(c.fromPt.yNm - c.toPt.yNm);
          return distNm >= 20_000_000;
        });
        let fullGrid = resolveAdaptiveRoutingGridNm({
          parts: scene.parts,
          window: scene.board,
          explicitGridMm,
          probeMode,
        }).gridNm;
        if (hasBudgetExceededLongNet && explicitGridMm === undefined && fullGrid < 101_600) {
          fullGrid = 101_600;
        }
        rustCalls += 1;
        try {
          const fullRetry = await route3DWithRustWorker(
            {
              gridNm: fullGrid,
              trackWidthNm: gridBaseWidthNm,
              clearanceNm: Math.max(80_000, plan.minConnClearNm),
              viaHoleNm: Math.round(viaHoleMm * 1e6),
              viaDiameterNm: Math.round(viaDiamMm * 1e6),
              allowVias,
              layers: effectiveLayers,
              window: scene.board,
              usable,
              obstacles: runningObs,
              existingLines: runningLines,
              pads: allPads,
              connections: retryConns,
              ...(allHints.length ? { hints: allHints } : {}),
            },
            { timeoutMs: fullBudgetMs },
          );
          if (fullRetry) {
            totalDurationMs += fullRetry.durationMs;
            allTracks.push(...fullRetry.tracks);
            allVias.push(...fullRetry.vias);
            remainingUnresolved = fullRetry.unresolved;
            if (fullRetry.congestionV2) latestCongestionV2 = fullRetry.congestionV2;
            if (fullRetry.budgetStopped) budgetStopped = true;
          }
        } catch (err) {
          if (/timed?\s*out|timeout|ETIMEDOUT/i.test(String(err))) fallbackTimedOut = true;
        }
      }
    }
  }

  const finalUnresolved: Array<{ id: string; net: string; reason: string }> = [];

  // P1-3: Alternate-pad fallback for multi-pad islands when the closest pad was boxed in by Stage-1 traces
  // Skipped when `probe_mode` / `skip_fallback_retries` / soft budget hit or time budget is insufficient.
  if (
    !skipFallbackRetries &&
    !budgetStopped &&
    !fallbackTimedOut &&
    remainingUnresolved.length > 0 &&
    plan.alternateConnections.size > 0 &&
    remainingTimeoutMs() >= 2_500
  ) {
    const runningExistingLines = [
      ...existingLines,
      ...allTracks.map((t) => ({
        layer: t.layer,
        net: t.net,
        widthNm: t.widthNm,
        a: t.a,
        b: t.b,
      })),
    ];
    const runningObstacles = [
      ...allObstacles,
      ...allVias.map((v) => {
        const vr = Math.round(v.diameterNm * 0.5);
        return {
          layer: 12,
          net: v.net,
          bounds: {
            minXNm: v.xNm - vr,
            minYNm: v.yNm - vr,
            maxXNm: v.xNm + vr,
            maxYNm: v.yNm + vr,
          },
        };
      }),
    ];
    const altGrid = resolveAdaptiveRoutingGridNm({
      parts: scene.parts,
      window: scene.board,
      explicitGridMm,
      probeMode,
    }).gridNm;
    for (const u of remainingUnresolved) {
      const alts = plan.alternateConnections.get(u.connId) ?? [];
      let rescued = false;
      for (const altConn of alts) {
        const altBudgetMs = remainingTimeoutMs();
        if (altBudgetMs < 2_500 || budgetStopped || fallbackTimedOut) break;
        const altWidthNm = altConn.widthNm ?? plan.minConnWidthNm;
        const altBaseWidthNm =
          altWidthNm > 200_000 ? Math.max(100_000, Math.min(altWidthNm, 150_000)) : Math.max(100_000, altWidthNm);
        rustCalls += 1;
        let retryRes: Awaited<ReturnType<typeof route3DWithRustWorker>> = null;
        try {
          retryRes = await route3DWithRustWorker(
            {
              gridNm: altGrid,
              trackWidthNm: altBaseWidthNm,
              clearanceNm: Math.max(80_000, altConn.clearanceNm ?? plan.minConnClearNm),
              viaHoleNm: Math.round(viaHoleMm * 1e6),
              viaDiameterNm: Math.round(viaDiamMm * 1e6),
              allowVias,
              layers: effectiveLayers,
              window: scene.board,
              usable,
              obstacles: runningObstacles,
              existingLines: runningExistingLines,
              pads: allPads,
              connections: [altConn],
              ...(allBodyKeepouts.length ? { hints: allBodyKeepouts } : {}),
            },
            { timeoutMs: altBudgetMs },
          );
        } catch (err) {
          if (/timed?\s*out|timeout|ETIMEDOUT/i.test(String(err))) fallbackTimedOut = true;
          break;
        }
        if (retryRes) {
          totalDurationMs += retryRes.durationMs;
          if (retryRes.budgetStopped) budgetStopped = true;
          if (retryRes.unresolved.length === 0 && retryRes.tracks.length > 0) {
            allTracks.push(...retryRes.tracks);
            allVias.push(...retryRes.vias);
            for (const t of retryRes.tracks) {
              runningExistingLines.push({ layer: t.layer, net: t.net, widthNm: t.widthNm, a: t.a, b: t.b });
            }
            for (const v of retryRes.vias) {
              const vr = Math.round(v.diameterNm * 0.5);
              runningObstacles.push({
                layer: 12,
                net: v.net,
                bounds: { minXNm: v.xNm - vr, minYNm: v.yNm - vr, maxXNm: v.xNm + vr, maxYNm: v.yNm + vr },
              });
            }
            rescued = true;
            break;
          }
        }
      }
      if (!rescued) {
        finalUnresolved.push({ id: u.connId, net: u.net, reason: u.reason });
      }
    }
  } else {
    for (const u of remainingUnresolved) {
      finalUnresolved.push({ id: u.connId, net: u.net, reason: u.reason });
    }
  }

  let addTracks: NonNullable<PcbPatch['addTracks']>;
  let smoothedCorners = 0;
  let smoothedCurves = 0;
  if (cornerStyle !== 'none' && allTracks.length > 0) {
    // Propagate per-net `net_clearances_mm` overrides into smoothing so overridden clearances aren't reverted
    const hasClearanceOverrides = Boolean(overrideClearancesMm && Object.keys(overrideClearancesMm).length > 0);
    const smoothConstraints = hasClearanceOverrides
      ? withClearanceOverridesConstraints(constraints, plan.resolvedNetClearancesMm)
      : constraints;
    const smoothDefaultClearanceMm = hasClearanceOverrides
      ? Math.min(clearanceMm, plan.minConnClearNm / 1e6)
      : clearanceMm;
    const smoothed = smoothRoutedTracksInMemory({
      scene,
      routedTracks: allTracks,
      routedVias: allVias,
      cornerStyle,
      ...(chamferMm !== undefined ? { chamferMm } : {}),
      ...(bezierRadiusMm !== undefined ? { bezierRadiusMm } : {}),
      ...(bezierSegments !== undefined ? { bezierSegments } : {}),
      defaultClearanceMm: smoothDefaultClearanceMm,
      constraints: smoothConstraints,
      lockTracks,
    });
    addTracks = smoothed.addTracks;
    smoothedCorners = smoothed.smoothedCorners;
    smoothedCurves = smoothed.smoothedCurves;
  } else {
    addTracks = allTracks.map((t) => ({
      net: t.net,
      layer: t.layer,
      widthMm: r4(t.widthNm / 1e6),
      pointsMm: [
        [r4(t.a.xNm / 1e6), r4(t.a.yNm / 1e6)],
        [r4(t.b.xNm / 1e6), r4(t.b.yNm / 1e6)],
      ],
      ...(lockTracks ? { lock: true } : {}),
    }));
  }
  const addVias: NonNullable<PcbPatch['addVias']> = allVias.map((v) => ({
    net: v.net,
    xMm: r4(v.xNm / 1e6),
    yMm: r4(v.yNm / 1e6),
    holeMm: r4(v.holeNm / 1e6),
    diameterMm: r4(v.diameterNm / 1e6),
  }));
  const routedSegments = addTracks.reduce((sum, t) => sum + Math.max(0, t.pointsMm.length - 1), 0);
  return {
    patch: {
      label: `route-rust3d-${nets.length}-nets`,
      source: 'library_tool',
      ...(addTracks.length ? { addTracks } : {}),
      ...(addVias.length ? { addVias } : {}),
      ...(sceneHasPours && (addTracks.length > 0 || addVias.length > 0) ? { rebuildCopper: true } : {}),
    },
    routedSegments,
    viaCount: addVias.length,
    unresolved: finalUnresolved,
    alreadyRoutedNets: plan.alreadyRoutedNets,
    skippedIntraBlockEdges: plan.skippedIntraBlockEdges,
    existingTracksRespected: existingLines.length,
    durationMs: totalDurationMs,
    netWidthsMm: plan.resolvedNetWidthsMm,
    netClearancesMm: plan.resolvedNetClearancesMm,
    netWidthSources: plan.resolvedNetWidthSources,
    netViasMm: plan.resolvedNetViasMm,
    layersUsed: effectiveLayers,
    cornerStyle,
    smoothedCorners,
    smoothedCurves,
    effectiveGridMm: r4(effectiveGridNm / 1e6),
    ...(budgetStopped ? { budgetStopped: true } : {}),
    ...(fallbackTimedOut ? { fallbackTimedOut: true } : {}),
    unroutedGuardHintCount: unroutedGuardHints.length,
    ...(latestCongestionV2 ? { congestionV2: latestCongestionV2 } : {}),
    ...(probeMode ? { probeMode: true, probeGridNm: effectiveGridNm } : {}),
    ...(skipFallbackRetries ? { skippedFallbackRetries: true } : {}),
    ...(maxRoundsCap !== undefined ? { maxRoundsCap } : {}),
    neck_down_applied: neckDownApplied,
    ...(protectedNetKeys.size ? { protectedNets: [...protectedNetKeys] } : {}),
    ...(protectedPrimitiveIds.size ? { protectedPrimitiveIds: [...protectedPrimitiveIds] } : {}),
    routingPriorityPlan: plan.routingPriorityPlan,
    ...(plan.parallelBusGroups.length > 0 ? { parallelBusGroups: plan.parallelBusGroups } : {}),
    rustCalls,
  };
}

function matchesNetGlobList(netName: string, patterns: ReadonlyArray<string>): boolean {
  const upper = (netName ?? '').trim().toUpperCase();
  for (const raw of patterns) {
    const pat = raw.trim().toUpperCase();
    if (!pat) continue;
    if (pat === '*' || pat === upper) return true;
    if (pat.endsWith('*') && upper.startsWith(pat.slice(0, -1))) return true;
    if (pat.startsWith('*') && upper.endsWith(pat.slice(1))) return true;
  }
  return false;
}

export function buildViaResizePatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  workspaceDir?: string,
): {
  patch: PcbPatch;
  matchedCount: number;
  summaryByNet: Record<string, { count: number; holeMm: number; diameterMm: number }>;
} {
  const netPatterns = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  const viaIdSet = new Set(
    Array.isArray(params.via_ids)
      ? (params.via_ids as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
      : [],
  );
  const explicitHoleMm =
    typeof params.via_hole_mm === 'number' && Number.isFinite(params.via_hole_mm) && params.via_hole_mm > 0
      ? params.via_hole_mm
      : undefined;
  const explicitDiamMm =
    typeof params.via_diameter_mm === 'number' && Number.isFinite(params.via_diameter_mm) && params.via_diameter_mm > 0
      ? params.via_diameter_mm
      : undefined;
  const overrideHolesMm = parseNumericMap(params.net_via_holes_mm);
  const overrideDiamsMm = parseNumericMap(params.net_via_diameters_mm);
  const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;

  if (
    explicitHoleMm !== undefined &&
    explicitDiamMm !== undefined &&
    explicitDiamMm < explicitHoleMm + 0.1 - 1e-6
  ) {
    throw new Error(
      `via.resize 规格非法：外径 ${explicitDiamMm} mm 必须至少比钻孔内径 ${explicitHoleMm} mm 大 0.10 mm（单边焊环 ≥ 0.05 mm）`,
    );
  }

  const allVias = (scene.obstacles ?? []).filter((o) => o.type === 'Via' && Boolean(o.id));
  const matched = allVias.filter((v) => {
    if (viaIdSet.size > 0 && !viaIdSet.has(v.id)) return false;
    if (netPatterns.length > 0 && !matchesNetGlobList(v.net, netPatterns)) return false;
    return true;
  });

  const modifyVias: NonNullable<PcbPatch['modifyVias']> = [];
  const summaryByNet: Record<string, { count: number; holeMm: number; diameterMm: number }> = {};
  for (const v of matched) {
    const rule = resolveNetRoutingRule(v.net, {
      constraints,
      overrideViaHolesMm: overrideHolesMm,
      overrideViaDiametersMm: overrideDiamsMm,
      defaultViaHoleMm: explicitHoleMm,
      defaultViaDiameterMm: explicitDiamMm,
    });
    modifyVias.push({
      id: v.id,
      holeMm: rule.viaHoleMm,
      diameterMm: rule.viaDiameterMm,
      ...(v.net ? { net: v.net } : {}),
    });
    const key = v.net || '(no-net)';
    const prev = summaryByNet[key];
    summaryByNet[key] = {
      count: (prev?.count ?? 0) + 1,
      holeMm: rule.viaHoleMm,
      diameterMm: rule.viaDiameterMm,
    };
  }

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const rebuildCopper =
    params.rebuild_copper === false ? false : params.rebuild_copper === true || (sceneHasPours && modifyVias.length > 0);
  return {
    patch: {
      label: `via-resize-${modifyVias.length}-vias`,
      source: 'library_tool',
      ...(modifyVias.length ? { modifyVias } : {}),
      ...(rebuildCopper ? { rebuildCopper: true } : {}),
    },
    matchedCount: modifyVias.length,
    summaryByNet,
  };
}

export function buildGndPlanePourPatch(scene: Scene, params: Record<string, unknown>): PcbPatch {
  const net = typeof params.net === 'string' && params.net.trim() ? params.net.trim() : 'GND';
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => n === 1 || n === 2 || (n >= 15 && n <= 44))
    : undefined;
  const insetMm = Math.max(0.2, Math.min(5, finiteOr(params.inset_mm, 0.5)));
  const fillMethod = params.fill_method === 'grid' ? 'grid' : 'solid';

  const { minXNm, minYNm, maxXNm, maxYNm } = scene.board;
  const outline = scene.boardPolygon ?? [
    { xNm: minXNm, yNm: minYNm }, { xNm: maxXNm, yNm: minYNm },
    { xNm: maxXNm, yNm: maxYNm }, { xNm: minXNm, yNm: maxYNm },
  ];
  const polygonMm = insetBoardOutlineNm(outline, insetMm * 1e6)
    .map<[number, number]>(({ xNm, yNm }) => [xNm / 1e6, yNm / 1e6]);

  const targetLayers = resolveDefaultGndPourLayers(scene, explicitLayers);
  return {
    label: `pour-${net}-L${targetLayers.join('+')}`,
    source: 'library_tool',
    addPours: targetLayers.map((layer) => ({
      net,
      layer,
      polygonMm,
      fillMethod,
      pourName: `PI_${net}_L${layer}`,
      priority: 1,
    })),
    rebuildCopper: true,
  };
}

export function buildSilkAutoDesignatorsPatch(
  scene: Scene,
  params: Record<string, unknown>,
  lockedSet: ReadonlySet<string> = new Set(),
): PcbPatch {
  const filterSet = Array.isArray(params.refs)
    ? new Set((params.refs as unknown[]).map((r) => normalizeRefKey(String(r ?? ''))).filter(Boolean))
    : null;
  const offsetMm = Math.max(0.3, Math.min(3.0, finiteOr(params.offset_mm, 0.65)));

  const occupied: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = scene.parts.map(
    (p) => ({
      minX: p.bounds.minXNm / 1e6,
      minY: p.bounds.minYNm / 1e6,
      maxX: p.bounds.maxXNm / 1e6,
      maxY: p.bounds.maxYNm / 1e6,
    }),
  );
  const bMinX = scene.board.minXNm / 1e6 + 0.4;
  const bMinY = scene.board.minYNm / 1e6 + 0.4;
  const bMaxX = scene.board.maxXNm / 1e6 - 0.4;
  const bMaxY = scene.board.maxYNm / 1e6 - 0.4;

  const moveDesignators: NonNullable<PcbPatch['moveDesignators']> = [];
  for (const part of scene.parts) {
    const inBoardNettedDnp =
      part.addIntoBom === false &&
      part.pins.some((pin) => Boolean(pin.net?.trim())) &&
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm;
    if (part.addIntoBom === false && !inBoardNettedDnp) continue;
    if (part.fixed || lockedSet.has(normalizeRefKey(part.ref))) continue;
    if (filterSet && !filterSet.has(normalizeRefKey(part.ref))) continue;
    const minX = part.bounds.minXNm / 1e6;
    const minY = part.bounds.minYNm / 1e6;
    const maxX = part.bounds.maxXNm / 1e6;
    const maxY = part.bounds.maxYNm / 1e6;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const textW = Math.max(1.2, part.ref.length * 0.55);
    const textH = 0.9;

    const candidates: Array<{ x: number; y: number; rot: number }> = [
      { x: cx, y: maxY + offsetMm + textH * 0.5, rot: 0 },
      { x: cx, y: minY - offsetMm - textH * 0.5, rot: 0 },
      { x: maxX + offsetMm + textW * 0.5, y: cy, rot: 0 },
      { x: minX - offsetMm - textW * 0.5, y: cy, rot: 0 },
      { x: cx, y: cy, rot: 0 },
    ];
    let picked: { x: number; y: number; rot: number } | null = null;
    for (const c of candidates) {
      const box = {
        minX: c.x - textW * 0.5,
        minY: c.y - textH * 0.5,
        maxX: c.x + textW * 0.5,
        maxY: c.y + textH * 0.5,
      };
      if (box.minX < bMinX || box.maxX > bMaxX || box.minY < bMinY || box.maxY > bMaxY) continue;
      const hits = occupied.some(
        (o) =>
          !(box.maxX + 0.15 <= o.minX || o.maxX + 0.15 <= box.minX || box.maxY + 0.15 <= o.minY || o.maxY + 0.15 <= box.minY),
      );
      if (!hits || (c.x === cx && c.y === cy)) {
        picked = c;
        occupied.push(box);
        break;
      }
    }
    if (!picked) {
      const clampedX = Math.max(bMinX + textW * 0.5, Math.min(bMaxX - textW * 0.5, cx));
      const clampedY = Math.max(bMinY + textH * 0.5, Math.min(bMaxY - textH * 0.5, cy));
      picked = { x: clampedX, y: clampedY, rot: 0 };
      occupied.push({
        minX: clampedX - textW * 0.5,
        minY: clampedY - textH * 0.5,
        maxX: clampedX + textW * 0.5,
        maxY: clampedY + textH * 0.5,
      });
    }
    moveDesignators.push({
      ref: part.ref,
      xMm: r4(picked.x),
      yMm: r4(picked.y),
      rotationDeg: picked.rot,
    });
  }

  return {
    label: `silk-tidy-${moveDesignators.length}`,
    source: 'library_tool',
    moveDesignators,
  };
}
