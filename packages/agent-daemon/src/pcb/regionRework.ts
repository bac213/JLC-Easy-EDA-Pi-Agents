/**
 * In-Situ Regional Rework Sandbox (`place.rework_region`), Joint Blocking-Net Reroute
 * (`route.joint_reroute`), and Zero-Commit Pre-Route Congestion Probe (`analyze.congestion_probe`).
 *
 * Bridges the Stage-2 -> Stage-3 cliff on live routed PCBs:
 * - Freezes exterior neighbors, board outline, cutouts, locked refs, and surviving exterior copper.
 * - Boldly rips up blocking copper inside the surgical `reworkBox` (`region_clip` default),
 *   clips crossing traces cleanly at the perimeter, and turns surviving exterior endpoints into
 *   exact same-layer Boundary Anchor Terminals (`E_out`) stitched seamlessly by Rust 3D PathFinder.
 * - Runs a 3-stage Propose -> Fast-Filter (L1 geometry) -> Joint-Route (L2 PathFinder) -> Triage
 *   funnel completely in memory before emitting a single atomic, undoable `PcbPatch`.
 */
import type { PcbConstraints } from '@eda-pi/protocol';
import { readPcbConstraints } from './briefStore.js';
import { auditSceneIcStreetDensity, type IcStreetDensityAudit } from './blockSynthesizer.js';
import {
  evaluatePlacementRescueGate,
  extractCongestionHotspots,
  type CongestionHotspot,
  type PartNudgeProposal,
  type PlacementRescueState,
  type RescuePartSummary,
} from './congestionRescue.js';
import {
  assertCallerRoutingParamsRespectRules,
  resolveEffectiveDesignRules,
} from './designRules.js';
import { isGndNetName, resolveNetRoutingRule } from './localStageService.js';
import type { BoundsNm } from './padBounds.js';
import {
  computeMovedPartBoundsNm,
  computeObbPairCollisionMtvMm,
  normalizeAngleDeg,
  normalizeRefKey,
  transformPartSubBoxNm,
  validatePcbPatchOffline,
  type PcbPartMoveOp,
  type PcbPatch,
  type PcbTrackAddOp,
  type PcbViaAddOp,
} from './pcbPatch.js';
import {
  parseTrackCornerStyle,
  smoothRoutedTracksInMemory,
  type TrackCornerStyle,
} from './pcbTrackMicroOps.js';
import type { PointNm } from './peripheralTypes.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import {
  computeTwoPinSmdBodyGapNm,
  route3DWithRustWorker,
  type CongestionHeatmapV2Output,
  type Route3DConnectionInput,
  type Route3DPadInput,
  type Route3DUnresolvedOutput,
  type RouteHint3DInput,
} from './rustCoreBridge.js';
import {
  EDGE,
  expand,
  resolveDefaultRoutingLayers,
  type Body,
  type Scene,
  type SceneTrack,
} from './scene.js';
import {
  buildRoute3DPatchFromScene,
  collectUnroutedGuardSoftKeepoutHints,
  finiteOr,
  isProtectedNet,
  resolveAdaptiveRoutingGridNm,
  parseNumericMap,
  planIncrementalNetConnections,
  r4,
  resolveProtectedCopperSets,
  withClearanceOverridesConstraints,
} from './block-first/patchBuilders.js';

export type ReworkRipupMode = 'region_clip' | 'affected_nets' | 'none';
export type ReworkTriageStatus =
  | 'geometry_only'
  | 'solved'
  | 'partial'
  | 'boundary_blocked'
  | 'physically_infeasible';

export interface ReworkMoveInput {
  ref: string;
  x_mm?: number;
  y_mm?: number;
  dx_mm?: number;
  dy_mm?: number;
  rotation_deg?: number;
  layer?: 1 | 2;
}

export interface BoundaryAnchorTerminal {
  id: string;
  net: string;
  layer: number;
  pt: PointNm;
  widthNm: number;
}

export interface RegionReworkVisualPayload {
  reworkBoxNm: BoundsNm;
  movableRefKeys: Set<string>;
  virtualScene: Scene;
  rippedTrackIds: Set<string>;
  rippedViaIds: Set<string>;
  boundaryAnchors: BoundaryAnchorTerminal[];
  addedTracks: PcbTrackAddOp[];
  addedVias: PcbViaAddOp[];
  unresolvedRatlines: Array<{ net: string; fromPt: PointNm; toPt: PointNm; reason: string }>;
  collisionErrors: string[];
  hotspots: CongestionHotspot[];
}

export interface RegionReworkResult {
  ok: boolean;
  triageStatus: ReworkTriageStatus;
  reworkRefs: string[];
  reworkBoxMm: { min_x: number; min_y: number; max_x: number; max_y: number };
  ripupMode: ReworkRipupMode;
  movedParts: PcbPartMoveOp[];
  autoLegalizedRefs: string[];
  rippedTracks: number;
  rippedVias: number;
  preservedExteriorStubs: number;
  boundaryAnchors: number;
  routedSegments: number;
  addedVias: number;
  beforeUnresolved: number;
  afterUnresolved: number;
  unresolved: Array<{ id: string; net: string; reason: string }>;
  blockingOutsideNets: string[];
  suggestedExpandMm?: number;
  hotspotsMm: Array<{
    layer: number;
    min_x: number;
    min_y: number;
    max_x: number;
    max_y: number;
    peak_history: number;
    peak_overflow: number;
  }>;
  nudgeProposalsMm: Array<{
    ref: string;
    dx_mm: number;
    dy_mm: number;
    reason: string;
  }>;
  validationErrors: string[];
  validationWarnings: string[];
  netClearancesMm?: Record<string, number>;
  protectedPrimitivesPreserved?: number;
  durationMs: number;
  patch: PcbPatch;
  visual: RegionReworkVisualPayload;
}

const nmToMm = (n: number): number => r4(n / 1e6);
const mmToNm = (m: number): number => Math.round(m * 1e6);

function isRoutableElectricalPart(scene: Scene, part: Body): boolean {
  if (part.addIntoBom !== false) return true;
  return (
    part.pins.length > 0 &&
    part.bounds.maxXNm > scene.board.minXNm &&
    part.bounds.minXNm < scene.board.maxXNm &&
    part.bounds.maxYNm > scene.board.minYNm &&
    part.bounds.minYNm < scene.board.maxYNm
  );
}

function boxesOverlap(a: BoundsNm, b: BoundsNm, padNm = 0): boolean {
  return (
    a.maxXNm + padNm >= b.minXNm &&
    a.minXNm - padNm <= b.maxXNm &&
    a.maxYNm + padNm >= b.minYNm &&
    a.minYNm - padNm <= b.maxYNm
  );
}

function pointInBox(p: PointNm, b: BoundsNm, padNm = 0): boolean {
  return (
    p.xNm >= b.minXNm - padNm &&
    p.xNm <= b.maxXNm + padNm &&
    p.yNm >= b.minYNm - padNm &&
    p.yNm <= b.maxYNm + padNm
  );
}

/** Exact Liang-Barsky clip returning `[t0, t1]` in `[0, 1]` if segment intersects `box`, else `null`. */
function clipSegmentToBox(
  a: PointNm,
  b: PointNm,
  box: BoundsNm,
): [number, number] | null {
  const dx = b.xNm - a.xNm;
  const dy = b.yNm - a.yNm;
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a.xNm - box.minXNm],
    [dx, box.maxXNm - a.xNm],
    [-dy, a.yNm - box.minYNm],
    [dy, box.maxYNm - a.yNm],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1 ? [t0, t1] : null;
}

function lerpPointNm(a: PointNm, b: PointNm, t: number): PointNm {
  return {
    xNm: Math.round(a.xNm + (b.xNm - a.xNm) * t),
    yNm: Math.round(a.yNm + (b.yNm - a.yNm) * t),
  };
}

function distNm(a: PointNm, b: PointNm): number {
  return Math.hypot(a.xNm - b.xNm, a.yNm - b.yNm);
}

function pointToSegDistNm(p: PointNm, a: PointNm, b: PointNm): number {
  const vx = b.xNm - a.xNm;
  const vy = b.yNm - a.yNm;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1) return distNm(p, a);
  const t = Math.max(0, Math.min(1, ((p.xNm - a.xNm) * vx + (p.yNm - a.yNm) * vy) / lenSq));
  return Math.hypot(p.xNm - (a.xNm + t * vx), p.yNm - (a.yNm + t * vy));
}

/**
 * Transform a `Body` to `(xMm, yMm, rotationDeg, layer)` using EasyEDA Pro's exact dihedral
 * convention (`A_EDA(rot, 1) = R(rot)`, `A_EDA(rot, 2) = R(rot) * M_y`), updating `bounds`,
 * `frame`, `pins`, and footprint `holes`.
 */
export function transformBodyToPose(part: Body, op: PcbPartMoveOp): Body {
  const nextLayer = (op.layer ?? (part.layer === 2 ? 2 : 1)) as 1 | 2;
  const nextRot =
    op.rotationDeg !== undefined ? normalizeAngleDeg(op.rotationDeg) : normalizeAngleDeg(part.rotation);
  const xf = computePartRelativeTransform(part.layer, part.rotation, nextLayer, nextRot);
  const nextXNm = mmToNm(op.xMm);
  const nextYNm = mmToNm(op.yMm);
  const movedBounds = computeMovedPartBoundsNm(part, op.xMm, op.yMm, nextRot, nextLayer).bounds;
  const movedFrame = transformPartSubBoxNm(part, part.frame, op.xMm, op.yMm, nextRot, nextLayer);
  const flipCopperLayer = (ly: number) =>
    !xf.flipped ? ly : ly === 1 ? 2 : ly === 2 ? 1 : ly;

  return {
    ...part,
    xNm: nextXNm,
    yNm: nextYNm,
    rotation: nextRot,
    layer: nextLayer,
    bounds: movedBounds,
    frame: movedFrame,
    pins: part.pins.map((pin) => {
      const [odx, ody] = transformPartOffset(pin.xNm - part.xNm, pin.yNm - part.yNm, xf);
      return {
        ...pin,
        layer: pin.layer === 12 || pin.layer === 3 ? pin.layer : flipCopperLayer(pin.layer),
        xNm: Math.round(nextXNm + odx),
        yNm: Math.round(nextYNm + ody),
        bounds: transformPartSubBoxNm(part, pin.bounds, op.xMm, op.yMm, nextRot, nextLayer),
      };
    }),
    ...(part.holes?.length
      ? {
          holes: part.holes.map((h) => ({
            ...h,
            layer: h.kind === 'copper' ? flipCopperLayer(h.layer) : h.layer,
            bounds: transformPartSubBoxNm(part, h.bounds, op.xMm, op.yMm, nextRot, nextLayer),
          })),
        }
      : {}),
  };
}

function hasThroughHolePin(part: Body): boolean {
  return part.pins.some((p) => p.layer === 12 || p.layer === 3);
}

function layersCollide(aLayer: number, bLayer: number, aThru: boolean, bThru: boolean): boolean {
  if (aThru || bThru) return true;
  return (aLayer === 2 ? 2 : 1) === (bLayer === 2 ? 2 : 1);
}

/**
 * Lightweight iterative MTV push-apart legalizer strictly inside the usable board for the
 * movable `reworkRefs` subset against frozen exterior parts & each other.
 */
function legalizeReworkMoves(
  scene: Scene,
  moveByRefKey: Map<string, PcbPartMoveOp>,
  movableParts: Body[],
  frozenParts: Body[],
  gapMm = 0.25,
): string[] {
  const usable = expand(scene.board, -EDGE);
  const gapNm = mmToNm(gapMm);
  const nudged = new Set<string>();
  const currentBodies = new Map<string, Body>();
  for (const p of movableParts) {
    const key = normalizeRefKey(p.ref);
    const op = moveByRefKey.get(key) ?? {
      ref: p.ref,
      xMm: nmToMm(p.xNm),
      yMm: nmToMm(p.yNm),
      rotationDeg: normalizeAngleDeg(p.rotation),
      layer: (p.layer === 2 ? 2 : 1) as 1 | 2,
    };
    moveByRefKey.set(key, op);
    currentBodies.set(key, transformBodyToPose(p, op));
  }

  const clampBodyInsideUsable = (orig: Body, op: PcbPartMoveOp): PcbPartMoveOp => {
    const b = computeMovedPartBoundsNm(orig, op.xMm, op.yMm, op.rotationDeg, op.layer).bounds;
    let dxNm = 0;
    let dyNm = 0;
    if (b.minXNm < usable.minXNm) dxNm += usable.minXNm - b.minXNm;
    else if (b.maxXNm > usable.maxXNm) dxNm -= b.maxXNm - usable.maxXNm;
    if (b.minYNm < usable.minYNm) dyNm += usable.minYNm - b.minYNm;
    else if (b.maxYNm > usable.maxYNm) dyNm -= b.maxYNm - usable.maxYNm;
    if (dxNm === 0 && dyNm === 0) return op;
    return {
      ...op,
      xMm: r4(op.xMm + dxNm / 1e6),
      yMm: r4(op.yMm + dyNm / 1e6),
    };
  };

  const origByKey = new Map(movableParts.map((p) => [normalizeRefKey(p.ref), p]));
  const keys = movableParts.map((p) => normalizeRefKey(p.ref));

  for (let iter = 0; iter < 36; iter++) {
    let anyMoved = false;
    for (let i = 0; i < keys.length; i++) {
      const ka = keys[i];
      const origA = origByKey.get(ka)!;
      if (origA.pins.length === 0 && origA.addIntoBom === false) continue;
      let opA = moveByRefKey.get(ka)!;
      let bodyA = currentBodies.get(ka)!;
      const aThru = hasThroughHolePin(origA);

      // Push away from frozen exterior parts
      for (const f of frozenParts) {
        if (f.addIntoBom === false && !f.fixed && !isRoutableElectricalPart(scene, f)) continue;
        if (!layersCollide(bodyA.layer, f.layer, aThru, hasThroughHolePin(f))) continue;
        if (!boxesOverlap(bodyA.bounds, f.bounds, gapNm)) continue;
        const obbA = computeMovedPartBoundsNm(origA, opA.xMm, opA.yMm, opA.rotationDeg, opA.layer).obb;
        const obbF = computeMovedPartBoundsNm(f, f.xNm / 1e6, f.yNm / 1e6, f.rotation, f.layer === 2 ? 2 : 1).obb;
        const mtv = computeObbPairCollisionMtvMm(obbA, obbF, gapMm);
        if (!mtv.colliding) continue;
        opA = clampBodyInsideUsable(origA, {
          ...opA,
          xMm: r4(opA.xMm + mtv.mtvXMm * 1.05),
          yMm: r4(opA.yMm + mtv.mtvYMm * 1.05),
        });
        bodyA = transformBodyToPose(origA, opA);
        moveByRefKey.set(ka, opA);
        currentBodies.set(ka, bodyA);
        nudged.add(origA.ref);
        anyMoved = true;
      }

      // Push apart from other movable parts (heavier / multi-pin IC anchor moves less)
      for (let j = i + 1; j < keys.length; j++) {
        const kb = keys[j];
        const origB = origByKey.get(kb)!;
        if (origB.pins.length === 0 && origB.addIntoBom === false) continue;
        let opB = moveByRefKey.get(kb)!;
        let bodyB = currentBodies.get(kb)!;
        if (!layersCollide(bodyA.layer, bodyB.layer, aThru, hasThroughHolePin(origB))) continue;
        if (!boxesOverlap(bodyA.bounds, bodyB.bounds, gapNm)) continue;
        const obbA = computeMovedPartBoundsNm(origA, opA.xMm, opA.yMm, opA.rotationDeg, opA.layer).obb;
        const obbB = computeMovedPartBoundsNm(origB, opB.xMm, opB.yMm, opB.rotationDeg, opB.layer).obb;
        const mtv = computeObbPairCollisionMtvMm(obbA, obbB, gapMm);
        if (!mtv.colliding) continue;
        const aHeavy = origA.pins.length >= 6 && origB.pins.length < origA.pins.length;
        const bHeavy = origB.pins.length >= 6 && origA.pins.length < origB.pins.length;
        const wA = aHeavy ? 0.15 : bHeavy ? 0.9 : 0.52;
        const wB = 1.05 - wA;
        opA = clampBodyInsideUsable(origA, {
          ...opA,
          xMm: r4(opA.xMm + mtv.mtvXMm * wA),
          yMm: r4(opA.yMm + mtv.mtvYMm * wA),
        });
        opB = clampBodyInsideUsable(origB, {
          ...opB,
          xMm: r4(opB.xMm - mtv.mtvXMm * wB),
          yMm: r4(opB.yMm - mtv.mtvYMm * wB),
        });
        bodyA = transformBodyToPose(origA, opA);
        bodyB = transformBodyToPose(origB, opB);
        moveByRefKey.set(ka, opA);
        moveByRefKey.set(kb, opB);
        currentBodies.set(ka, bodyA);
        currentBodies.set(kb, bodyB);
        nudged.add(origA.ref);
        nudged.add(origB.ref);
        anyMoved = true;
      }
    }
    if (!anyMoved) break;
  }
  return [...nudged];
}

function buildHotspotSummaries(
  hotspots: readonly CongestionHotspot[],
): RegionReworkResult['hotspotsMm'] {
  return hotspots.slice(0, 6).map((h) => ({
    layer: h.layer,
    min_x: nmToMm(h.boundsNm.minXNm),
    min_y: nmToMm(h.boundsNm.minYNm),
    max_x: nmToMm(h.boundsNm.maxXNm),
    max_y: nmToMm(h.boundsNm.maxYNm),
    peak_history: h.peakHistory,
    peak_overflow: h.peakOverflow,
  }));
}

function buildNudgeSummaries(
  proposals: readonly PartNudgeProposal[],
): RegionReworkResult['nudgeProposalsMm'] {
  return proposals.slice(0, 8).map((p) => ({
    ref: p.ref,
    dx_mm: nmToMm(p.dxNm),
    dy_mm: nmToMm(p.dyNm),
    reason: p.reason,
  }));
}

function sceneToRescueParts(scene: Scene, lockedKeySet: Set<string>, anchorRefKey?: string): RescuePartSummary[] {
  const out: RescuePartSummary[] = [];
  for (const p of scene.parts) {
    if (!isRoutableElectricalPart(scene, p)) continue;
    const key = normalizeRefKey(p.ref);
    out.push({
      ref: p.ref,
      layer: p.layer === 2 ? 2 : 1,
      boundsNm: p.bounds,
      moveable: !p.fixed && !lockedKeySet.has(key),
      isAnchor: anchorRefKey ? key === anchorRefKey : p.pins.length >= 8,
    });
  }
  return out;
}

/**
 * Core In-Situ Regional Rework Sandbox (`place.rework_region`).
 *
 * Cuts out a live-anchored surgical box on the routed board, freezes everything outside,
 * boldly rips blocking copper inside the box (with exact perimeter clipping & Boundary Anchor
 * Terminals), applies batched moves/rotations/flips/legalization, validates L1 geometry,
 * jointly re-routes all affected & pass-through nets in L2 Rust 3D PathFinder, and emits
 * a single atomic `PcbPatch` + triage status + visual payload.
 */
export async function buildRegionReworkPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  opts: {
    workspaceDir?: string;
    lockedRefs: ReadonlyArray<string>;
    /** Optional hard RBAC scope limit (enforced for `pcb_layout` region_rework sessions). */
    allowedReworkRefs?: ReadonlyArray<string>;
  },
): Promise<RegionReworkResult> {
  const t0 = Date.now();
  const lockedKeySet = new Set(opts.lockedRefs.map(normalizeRefKey).filter(Boolean));
  const allowedKeySet =
    opts.allowedReworkRefs && opts.allowedReworkRefs.length > 0
      ? new Set(opts.allowedReworkRefs.map(normalizeRefKey).filter(Boolean))
      : null;

  const constraints: PcbConstraints | null = opts.workspaceDir ? readPcbConstraints(opts.workspaceDir) : null;
  const { protectedNetKeys, protectedPrimitiveIds } = resolveProtectedCopperSets(params, constraints);
  const partByKey = new Map<string, Body>();
  for (const p of scene.parts) {
    partByKey.set(normalizeRefKey(p.ref), p);
  }

  // 1. Resolve surgical `reworkRefs` from explicit `refs`, `moves`, `anchor_ref + radius_mm`, or `region_mm`
  const reworkKeySet = new Set<string>();
  const rawRefs = Array.isArray(params.refs)
    ? (params.refs as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  for (const r of rawRefs) {
    const key = normalizeRefKey(r);
    if (!partByKey.has(key)) throw new Error(`place.rework_region 未找到器件：${r}`);
    reworkKeySet.add(key);
  }

  const rawMoves: ReworkMoveInput[] = Array.isArray(params.moves)
    ? (params.moves as ReworkMoveInput[])
    : [];
  for (const m of rawMoves) {
    if (!m || typeof m.ref !== 'string' || !m.ref.trim()) {
      throw new Error('place.rework_region moves[] 每项须提供有效 ref');
    }
    const key = normalizeRefKey(m.ref);
    if (!partByKey.has(key)) throw new Error(`place.rework_region moves[] 未找到器件：${m.ref}`);
    reworkKeySet.add(key);
  }

  const anchorRefRaw = typeof params.anchor_ref === 'string' ? params.anchor_ref.trim() : '';
  const anchorKey = anchorRefRaw ? normalizeRefKey(anchorRefRaw) : '';
  if (anchorKey) {
    const anchorPart = partByKey.get(anchorKey);
    if (!anchorPart) throw new Error(`place.rework_region 未找到 anchor_ref：${anchorRefRaw}`);
    reworkKeySet.add(anchorKey);
    const radiusNm = mmToNm(Math.max(1, Math.min(40, finiteOr(params.radius_mm, 8))));
    const searchBox = expand(anchorPart.bounds, radiusNm);
    if (rawRefs.length === 0) {
      for (const p of scene.parts) {
        if (!isRoutableElectricalPart(scene, p)) continue;
        const k = normalizeRefKey(p.ref);
        if (p.fixed || lockedKeySet.has(k)) continue;
        if (allowedKeySet && !allowedKeySet.has(k)) continue;
        if (boxesOverlap(p.bounds, searchBox)) reworkKeySet.add(k);
      }
    }
  }

  const parseRegionMm = (raw: unknown): BoundsNm | null => {
    if (!raw || typeof raw !== 'object') return null;
    const o = raw as Record<string, unknown>;
    const x1 = Number(o.min_x ?? o.minX ?? o.x1);
    const y1 = Number(o.min_y ?? o.minY ?? o.y1);
    const x2 = Number(o.max_x ?? o.maxX ?? o.x2);
    const y2 = Number(o.max_y ?? o.maxY ?? o.y2);
    if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
    return {
      minXNm: mmToNm(Math.min(x1, x2)),
      minYNm: mmToNm(Math.min(y1, y2)),
      maxXNm: mmToNm(Math.max(x1, x2)),
      maxYNm: mmToNm(Math.max(y1, y2)),
    };
  };
  const explicitRegionNm = parseRegionMm(params.region_mm);
  if (explicitRegionNm && reworkKeySet.size === 0) {
    for (const p of scene.parts) {
      if (!isRoutableElectricalPart(scene, p)) continue;
      const k = normalizeRefKey(p.ref);
      if (p.fixed || lockedKeySet.has(k)) continue;
      if (allowedKeySet && !allowedKeySet.has(k)) continue;
      if (boxesOverlap(p.bounds, explicitRegionNm)) reworkKeySet.add(k);
    }
  }

  if (reworkKeySet.size === 0 && !explicitRegionNm) {
    throw new Error('place.rework_region 需要指定 refs[]、moves[]、anchor_ref 或 region_mm 之一');
  }

  // Enforce RBAC allowedReworkRefs scope (for `pcb_layout` isolated rework sessions)
  if (allowedKeySet) {
    for (const m of rawMoves) {
      const k = normalizeRefKey(m.ref);
      if (!allowedKeySet.has(k)) {
        throw new Error(
          `作用域隔离拦截：当前 pcb_layout 返工会话仅允许移动绑定的热区器件 [${opts.allowedReworkRefs!.join(', ')}]，禁止移动区外器件 ${m.ref}`,
        );
      }
    }
    for (const k of [...reworkKeySet]) {
      if (!allowedKeySet.has(k)) reworkKeySet.delete(k);
    }
  }

  // Build move map & validate single-sided / locked constraints up front
  const moveByKey = new Map<string, PcbPartMoveOp>();
  const singleTop = constraints?.assembly_sides === 'single_top';
  for (const m of rawMoves) {
    const key = normalizeRefKey(m.ref);
    const orig = partByKey.get(key)!;
    if (orig.fixed || lockedKeySet.has(key)) {
      throw new Error(`禁止移动人工锁定器件：${orig.ref}`);
    }
    const targetXMm =
      m.x_mm !== undefined && Number.isFinite(m.x_mm)
        ? m.x_mm
        : r4(orig.xNm / 1e6 + (Number.isFinite(m.dx_mm) ? Number(m.dx_mm) : 0));
    const targetYMm =
      m.y_mm !== undefined && Number.isFinite(m.y_mm)
        ? m.y_mm
        : r4(orig.yNm / 1e6 + (Number.isFinite(m.dy_mm) ? Number(m.dy_mm) : 0));
    const targetRot =
      m.rotation_deg !== undefined && Number.isFinite(m.rotation_deg)
        ? normalizeAngleDeg(m.rotation_deg)
        : normalizeAngleDeg(orig.rotation);
    const targetLayer = (m.layer === 1 || m.layer === 2 ? m.layer : orig.layer === 2 ? 2 : 1) as 1 | 2;
    if (singleTop && targetLayer === 2 && orig.layer !== 2) {
      throw new Error(
        `单面贴片约束拦截（assembly_sides=single_top）：禁止将 ${orig.ref} 翻至背面 (Layer 2)`,
      );
    }
    moveByKey.set(key, {
      ref: orig.ref,
      id: orig.id,
      xMm: r4(targetXMm),
      yMm: r4(targetYMm),
      rotationDeg: targetRot,
      layer: targetLayer,
    });
  }

  // Optional auto_spread_from_anchor_mm: pull tightly-crammed passives slightly away from dense IC pin rows
  const spreadMm = Math.max(0, Math.min(4, finiteOr(params.auto_spread_from_anchor_mm, 0)));
  if (spreadMm > 0 && anchorKey && partByKey.has(anchorKey)) {
    const anchorOrig = partByKey.get(anchorKey)!;
    const anchorOp = moveByKey.get(anchorKey);
    const anchorBody = anchorOp ? transformBodyToPose(anchorOrig, anchorOp) : anchorOrig;
    const spreadNm = mmToNm(spreadMm);
    const usable = expand(scene.board, -EDGE);
    for (const k of reworkKeySet) {
      if (k === anchorKey) continue;
      const orig = partByKey.get(k)!;
      if (orig.fixed || lockedKeySet.has(k) || orig.pins.length > 3) continue;
      const curOp = moveByKey.get(k) ?? {
        ref: orig.ref,
        id: orig.id,
        xMm: nmToMm(orig.xNm),
        yMm: nmToMm(orig.yNm),
        rotationDeg: normalizeAngleDeg(orig.rotation),
        layer: (orig.layer === 2 ? 2 : 1) as 1 | 2,
      };
      const curBody = transformBodyToPose(orig, curOp);
      if (curBody.layer !== anchorBody.layer) continue;
      const gapX = Math.max(
        curBody.bounds.minXNm - anchorBody.bounds.maxXNm,
        anchorBody.bounds.minXNm - curBody.bounds.maxXNm,
      );
      const gapY = Math.max(
        curBody.bounds.minYNm - anchorBody.bounds.maxYNm,
        anchorBody.bounds.minYNm - curBody.bounds.maxYNm,
      );
      const edgeGap = Math.max(gapX, gapY);
      if (edgeGap < spreadNm) {
        const pushNeed = spreadNm - Math.max(0, edgeGap) + 100_000;
        const dx = curBody.xNm - anchorBody.xNm;
        const dy = curBody.yNm - anchorBody.yNm;
        let nextX = curOp.xMm;
        let nextY = curOp.yMm;
        if (Math.abs(dx) >= Math.abs(dy)) {
          nextX = r4(nextX + ((dx >= 0 ? 1 : -1) * pushNeed) / 1e6);
        } else {
          nextY = r4(nextY + ((dy >= 0 ? 1 : -1) * pushNeed) / 1e6);
        }
        const candBounds = computeMovedPartBoundsNm(orig, nextX, nextY, curOp.rotationDeg, curOp.layer).bounds;
        if (
          candBounds.minXNm >= usable.minXNm &&
          candBounds.maxXNm <= usable.maxXNm &&
          candBounds.minYNm >= usable.minYNm &&
          candBounds.maxYNm <= usable.maxYNm
        ) {
          moveByKey.set(k, { ...curOp, xMm: nextX, yMm: nextY });
        }
      }
    }
  }

  // Optional auto_legalize: push overlapping movable parts cleanly apart inside the usable board
  let autoLegalizedRefs: string[] = [];
  const movableParts = [...reworkKeySet]
    .map((k) => partByKey.get(k)!)
    .filter((p) => !p.fixed && !lockedKeySet.has(normalizeRefKey(p.ref)));
  const movableIdSet = new Set(movableParts.map((p) => p.id));
  const frozenParts = scene.parts.filter((p) => !movableIdSet.has(p.id));

  if (params.auto_legalize === true && movableParts.length > 0) {
    const gapMm = Math.max(0.15, Math.min(1.0, finiteOr(params.legalize_gap_mm, 0.25)));
    autoLegalizedRefs = legalizeReworkMoves(scene, moveByKey, movableParts, frozenParts, gapMm);
  }

  // Filter moveOps down to actually changed poses (or explicit moves)
  const moveOps: PcbPartMoveOp[] = [];
  const movedPartIds = new Set<string>();
  const movedPoseById = new Map<string, Body>();
  for (const [k, op] of moveByKey.entries()) {
    const orig = partByKey.get(k)!;
    const changed =
      Math.abs(mmToNm(op.xMm) - orig.xNm) >= 1_000 ||
      Math.abs(mmToNm(op.yMm) - orig.yNm) >= 1_000 ||
      (op.rotationDeg !== undefined && Math.abs(op.rotationDeg - normalizeAngleDeg(orig.rotation)) >= 0.05) ||
      (op.layer !== undefined && op.layer !== (orig.layer === 2 ? 2 : 1));
    if (changed) {
      moveOps.push(op);
      movedPartIds.add(orig.id);
      movedPoseById.set(orig.id, transformBodyToPose(orig, op));
    }
  }

  // 2. Compute exact surgical `reworkBox` covering original + new poses of all `reworkRefs` + margin
  const marginNm = mmToNm(Math.max(0.5, Math.min(10, finiteOr(params.margin_mm, 1.5))));
  let minX = explicitRegionNm ? explicitRegionNm.minXNm : Infinity;
  let minY = explicitRegionNm ? explicitRegionNm.minYNm : Infinity;
  let maxX = explicitRegionNm ? explicitRegionNm.maxXNm : -Infinity;
  let maxY = explicitRegionNm ? explicitRegionNm.maxYNm : -Infinity;
  for (const k of reworkKeySet) {
    const orig = partByKey.get(k)!;
    const moved = movedPoseById.get(orig.id);
    minX = Math.min(minX, orig.bounds.minXNm, moved ? moved.bounds.minXNm : Infinity);
    minY = Math.min(minY, orig.bounds.minYNm, moved ? moved.bounds.minYNm : Infinity);
    maxX = Math.max(maxX, orig.bounds.maxXNm, moved ? moved.bounds.maxXNm : -Infinity);
    maxY = Math.max(maxY, orig.bounds.maxYNm, moved ? moved.bounds.maxYNm : -Infinity);
  }
  const reworkBox: BoundsNm = {
    minXNm: Math.max(scene.board.minXNm + EDGE, minX - (explicitRegionNm ? 0 : marginNm)),
    minYNm: Math.max(scene.board.minYNm + EDGE, minY - (explicitRegionNm ? 0 : marginNm)),
    maxXNm: Math.min(scene.board.maxXNm - EDGE, maxX + (explicitRegionNm ? 0 : marginNm)),
    maxYNm: Math.min(scene.board.maxYNm - EDGE, maxY + (explicitRegionNm ? 0 : marginNm)),
  };

  // 3. Determine rip-up policy & clip blocking copper inside `reworkBox`
  const ripupModeRaw = typeof params.ripup_mode === 'string' ? params.ripup_mode.trim().toLowerCase() : 'region_clip';
  const ripupMode: ReworkRipupMode =
    ripupModeRaw === 'affected_nets' || ripupModeRaw === 'none' ? ripupModeRaw : 'region_clip';
  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const ripupGnd = params.ripup_gnd === true || (!sceneHasPours && params.ripup_gnd !== false);
  const extraRipupNets = new Set(
    (Array.isArray(params.extra_ripup_nets) ? params.extra_ripup_nets : [])
      .map((s) => String(s ?? '').trim())
      .filter(Boolean),
  );

  const reworkPartNets = new Set<string>();
  const movedPartOldPads: Array<{ net: string; layer: number; bounds: BoundsNm }> = [];
  const movedPartNewPads: Array<{ net: string; layer: number; bounds: BoundsNm }> = [];
  for (const k of reworkKeySet) {
    const orig = partByKey.get(k)!;
    const moved = movedPoseById.get(orig.id);
    for (const pin of orig.pins) {
      const n = (pin.net ?? '').trim();
      if (n) reworkPartNets.add(n);
      if (movedPartIds.has(orig.id)) {
        movedPartOldPads.push({ net: n, layer: pin.layer, bounds: pin.bounds });
      }
    }
    if (moved) {
      for (const pin of moved.pins) {
        movedPartNewPads.push({ net: (pin.net ?? '').trim(), layer: pin.layer, bounds: pin.bounds });
      }
    }
  }

  const allSceneTracks = scene.tracks ?? [];
  const allSceneVias = (scene.obstacles ?? []).filter((o) => o.type === 'Via');
  const deleteTrackIdSet = new Set<string>();
  const deleteViaIdSet = new Set<string>();
  const rippedNets = new Set<string>();
  let rippedGndCount = 0;

  const trackTouchesPads = (
    tr: SceneTrack,
    pads: ReadonlyArray<{ net: string; layer: number; bounds: BoundsNm }>,
  ): boolean => {
    const halfW = Math.round(tr.widthNm * 0.5) + 100_000;
    for (const pad of pads) {
      if (pad.layer !== 12 && pad.layer !== 3 && pad.layer !== tr.layer) continue;
      if (clipSegmentToBox(tr.a, tr.b, expand(pad.bounds, halfW))) return true;
    }
    return false;
  };

  const isLockedPrim = (p: unknown): boolean =>
    Boolean((p as { locked?: boolean; fixed?: boolean } | null)?.locked || (p as { fixed?: boolean } | null)?.fixed);
  const isProtectedPrim = (p: { id?: string; net?: string }): boolean =>
    (Boolean(p.id) && protectedPrimitiveIds.has(p.id!)) || isProtectedNet(p.net, protectedNetKeys);
  let protectedPrimitivesPreserved = 0;

  for (const tr of allSceneTracks) {
    if (isLockedPrim(tr)) continue;
    if (isProtectedPrim(tr)) {
      // Never rip protected tracks (e.g. NFC planar coil); treat them as immovable obstacles
      const hitsZone =
        Boolean(clipSegmentToBox(tr.a, tr.b, expand(reworkBox, Math.round(tr.widthNm * 0.5)))) ||
        trackTouchesPads(tr, movedPartOldPads) ||
        trackTouchesPads(tr, movedPartNewPads) ||
        extraRipupNets.has((tr.net ?? '').trim()) ||
        reworkPartNets.has((tr.net ?? '').trim());
      if (hitsZone) protectedPrimitivesPreserved++;
      continue;
    }
    const net = (tr.net ?? '').trim();
    const isGnd = isGndNetName(net);
    let shouldRip = false;
    if (extraRipupNets.has(net)) {
      shouldRip = true;
    } else if (ripupMode === 'region_clip') {
      const hitsBox = Boolean(clipSegmentToBox(tr.a, tr.b, expand(reworkBox, Math.round(tr.widthNm * 0.5))));
      const hitsMoved =
        trackTouchesPads(tr, movedPartOldPads) || trackTouchesPads(tr, movedPartNewPads);
      shouldRip = hitsMoved || (hitsBox && (!isGnd || ripupGnd));
    } else if (ripupMode === 'affected_nets') {
      const inReworkNet = reworkPartNets.has(net) && (!isGnd || ripupGnd);
      shouldRip = inReworkNet || trackTouchesPads(tr, movedPartNewPads);
    } else {
      // ripupMode === 'none': still rip tracks touching moved pads to prevent instant shorts
      shouldRip = trackTouchesPads(tr, movedPartOldPads) || trackTouchesPads(tr, movedPartNewPads);
    }
    if (shouldRip) {
      deleteTrackIdSet.add(tr.id);
      if (net) {
        if (isGnd) rippedGndCount++;
        else rippedNets.add(net);
      }
    }
  }

  for (const via of allSceneVias) {
    if (isLockedPrim(via)) continue;
    if (isProtectedPrim(via)) {
      const hitsZone =
        boxesOverlap(via.bounds, reworkBox) ||
        movedPartOldPads.some((p) => boxesOverlap(via.bounds, p.bounds, 100_000)) ||
        movedPartNewPads.some((p) => boxesOverlap(via.bounds, p.bounds, 120_000)) ||
        extraRipupNets.has((via.net ?? '').trim()) ||
        reworkPartNets.has((via.net ?? '').trim());
      if (hitsZone) protectedPrimitivesPreserved++;
      continue;
    }
    const net = (via.net ?? '').trim();
    const isGnd = isGndNetName(net);
    let shouldRip = false;
    if (extraRipupNets.has(net)) {
      shouldRip = true;
    } else if (ripupMode === 'region_clip') {
      const hitsBox = boxesOverlap(via.bounds, reworkBox);
      const hitsMoved =
        movedPartOldPads.some((p) => boxesOverlap(via.bounds, p.bounds, 100_000)) ||
        movedPartNewPads.some((p) => boxesOverlap(via.bounds, p.bounds, 120_000));
      shouldRip = hitsMoved || (hitsBox && (!isGnd || ripupGnd));
    } else if (ripupMode === 'affected_nets') {
      const inReworkNet = reworkPartNets.has(net) && (!isGnd || ripupGnd);
      shouldRip =
        inReworkNet || movedPartNewPads.some((p) => boxesOverlap(via.bounds, p.bounds, 120_000));
    } else {
      shouldRip = movedPartNewPads.some((p) => boxesOverlap(via.bounds, p.bounds, 120_000));
    }
    if (shouldRip) {
      deleteViaIdSet.add(via.id);
      if (net) {
        if (isGnd) rippedGndCount++;
        else rippedNets.add(net);
      }
    }
  }

  // Surviving exterior tracks & vias
  const survivingTracks = allSceneTracks.filter((tr) => !deleteTrackIdSet.has(tr.id));
  const survivingVias = allSceneVias.filter((v) => !deleteViaIdSet.has(v.id));

  // Build exterior anchor check index so clipped exterior stubs never become dangling dead antennas
  const exteriorParts = scene.parts.map((p) => movedPoseById.get(p.id) ?? p);
  const exteriorPointAnchored = (pt: PointNm, net: string, layer: number): boolean => {
    const tol = 150_000;
    for (const p of exteriorParts) {
      if (!isRoutableElectricalPart(scene, p)) continue;
      for (const pin of p.pins) {
        if (pin.net !== net) continue;
        if (pin.layer !== 12 && pin.layer !== 3 && pin.layer !== layer) continue;
        if (pointInBox(pt, pin.bounds, tol)) return true;
      }
    }
    for (const st of survivingTracks) {
      if (st.net !== net || st.layer !== layer) continue;
      if (pointToSegDistNm(pt, st.a, st.b) <= Math.max(tol, Math.round(st.widthNm * 0.5) + 40_000)) {
        return true;
      }
    }
    for (const sv of survivingVias) {
      if (sv.net !== net) continue;
      if (pointInBox(pt, sv.bounds, tol)) return true;
    }
    return false;
  };

  // Extract clipped exterior stubs & Boundary Anchor Terminals (`E_out`)
  const preservedStubTrackOps: PcbTrackAddOp[] = [];
  const preservedStubSceneTracks: SceneTrack[] = [];
  const boundaryAnchors: BoundaryAnchorTerminal[] = [];
  const anchorDedupe = new Set<string>();

  const pushBoundaryAnchor = (net: string, layer: number, pt: PointNm, widthNm: number) => {
    if (!net || (isGndNetName(net) && sceneHasPours)) return;
    const key = `${net}:${layer}:${Math.round(pt.xNm / 25_000)}:${Math.round(pt.yNm / 25_000)}`;
    if (anchorDedupe.has(key)) return;
    anchorDedupe.add(key);
    boundaryAnchors.push({
      id: `__rework_anchor_${boundaryAnchors.length + 1}`,
      net,
      layer,
      pt,
      widthNm,
    });
  };

  if (ripupMode === 'region_clip') {
    const MIN_STUB_NM = 120_000;
    for (const tr of allSceneTracks) {
      if (!deleteTrackIdSet.has(tr.id)) continue;
      const net = (tr.net ?? '').trim();
      if (!net) continue;
      const clip = clipSegmentToBox(tr.a, tr.b, reworkBox);
      if (!clip) continue;
      const [t0, t1] = clip;
      if (t0 > 0.002) {
        const cutPt = lerpPointNm(tr.a, tr.b, t0);
        if (distNm(tr.a, cutPt) >= MIN_STUB_NM && exteriorPointAnchored(tr.a, net, tr.layer)) {
          preservedStubTrackOps.push({
            net,
            layer: tr.layer,
            widthMm: nmToMm(tr.widthNm),
            pointsMm: [
              [nmToMm(tr.a.xNm), nmToMm(tr.a.yNm)],
              [nmToMm(cutPt.xNm), nmToMm(cutPt.yNm)],
            ],
          });
          preservedStubSceneTracks.push({
            id: `__stub_a_${tr.id}`,
            net,
            layer: tr.layer,
            widthNm: tr.widthNm,
            a: tr.a,
            b: cutPt,
          });
          pushBoundaryAnchor(net, tr.layer, cutPt, tr.widthNm);
        }
      }
      if (t1 < 0.998) {
        const cutPt = lerpPointNm(tr.a, tr.b, t1);
        if (distNm(cutPt, tr.b) >= MIN_STUB_NM && exteriorPointAnchored(tr.b, net, tr.layer)) {
          preservedStubTrackOps.push({
            net,
            layer: tr.layer,
            widthMm: nmToMm(tr.widthNm),
            pointsMm: [
              [nmToMm(cutPt.xNm), nmToMm(cutPt.yNm)],
              [nmToMm(tr.b.xNm), nmToMm(tr.b.yNm)],
            ],
          });
          preservedStubSceneTracks.push({
            id: `__stub_b_${tr.id}`,
            net,
            layer: tr.layer,
            widthNm: tr.widthNm,
            a: cutPt,
            b: tr.b,
          });
          pushBoundaryAnchor(net, tr.layer, cutPt, tr.widthNm);
        }
      }
    }

    // Also detect surviving exterior tracks whose endpoint directly touched a deleted track/via
    for (const delTr of allSceneTracks) {
      if (!deleteTrackIdSet.has(delTr.id)) continue;
      const net = (delTr.net ?? '').trim();
      if (!net) continue;
      for (const endPt of [delTr.a, delTr.b]) {
        if (pointInBox(endPt, reworkBox, -50_000)) continue;
        for (const st of survivingTracks) {
          if (st.net !== net || st.layer !== delTr.layer) continue;
          const tol = Math.max(80_000, Math.round(st.widthNm * 0.5));
          if (pointToSegDistNm(endPt, st.a, st.b) <= tol) {
            pushBoundaryAnchor(net, st.layer, endPt, st.widthNm);
            break;
          }
        }
      }
    }
    for (const delVia of allSceneVias) {
      if (!deleteViaIdSet.has(delVia.id)) continue;
      const net = (delVia.net ?? '').trim();
      if (!net) continue;
      const vPt: PointNm = {
        xNm: Math.round((delVia.bounds.minXNm + delVia.bounds.maxXNm) * 0.5),
        yNm: Math.round((delVia.bounds.minYNm + delVia.bounds.maxYNm) * 0.5),
      };
      for (const st of survivingTracks) {
        if (st.net !== net) continue;
        if (pointToSegDistNm(vPt, st.a, st.b) <= Math.max(250_000, Math.round(st.widthNm * 0.5) + 150_000)) {
          const closerEnd = distNm(vPt, st.a) <= distNm(vPt, st.b) ? st.a : st.b;
          pushBoundaryAnchor(net, st.layer, closerEnd, st.widthNm);
        }
      }
    }
  }

  // 4. Target nets to route inside the rework sandbox: all non-GND nets touching reworkRefs + all ripped nets
  //    (excluding protected nets so protected copper is never modified)
  const targetNetSet = new Set<string>();
  for (const n of reworkPartNets) {
    if (!isGndNetName(n) && !isProtectedNet(n, protectedNetKeys)) targetNetSet.add(n);
  }
  for (const n of rippedNets) {
    if (!isGndNetName(n) && !isProtectedNet(n, protectedNetKeys)) targetNetSet.add(n);
  }
  if (!sceneHasPours && rippedGndCount > 0 && ripupGnd) {
    for (const tr of allSceneTracks) {
      if (deleteTrackIdSet.has(tr.id) && isGndNetName(tr.net)) targetNetSet.add(tr.net);
    }
  }
  const targetNets = [...targetNetSet];

  // Resolve effective routing layers & rules
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
    : undefined;
  const effectiveLayers = resolveDefaultRoutingLayers(scene, {
    ...(explicitLayers?.length ? { requestedLayers: explicitLayers } : {}),
  });
  const effectiveRules = resolveEffectiveDesignRules(scene, constraints, opts.workspaceDir);
  assertCallerRoutingParamsRespectRules(
    {
      track_width_mm: params.track_width_mm,
      clearance_mm: params.clearance_mm,
      via_hole_mm: params.via_hole_mm,
      via_diameter_mm: params.via_diameter_mm,
      allow_rule_under_editor: params.allow_rule_under_editor,
    },
    effectiveRules,
  );
  const trackWidthMm = Math.max(
    effectiveRules.minTrackWidthMm,
    Math.min(5, finiteOr(params.track_width_mm, effectiveRules.defaultTrackWidthMm)),
  );
  const clearanceMm = Math.max(
    effectiveRules.minClearanceMm,
    Math.min(2, finiteOr(params.clearance_mm, effectiveRules.defaultClearanceMm)),
  );
  const explicitViaHoleMm =
    typeof params.via_hole_mm === 'number' && Number.isFinite(params.via_hole_mm) && params.via_hole_mm > 0
      ? params.via_hole_mm
      : undefined;
  const explicitViaDiamMm =
    typeof params.via_diameter_mm === 'number' && Number.isFinite(params.via_diameter_mm) && params.via_diameter_mm > 0
      ? params.via_diameter_mm
      : undefined;
  const overrideWidthsMm = parseNumericMap(params.net_widths_mm);
  const overrideClearancesMm = parseNumericMap(params.net_clearances_mm);
  const overrideViaHolesMm = parseNumericMap(params.net_via_holes_mm);
  const overrideViaDiametersMm = parseNumericMap(params.net_via_diameters_mm);
  assertCallerRoutingParamsRespectRules(
    {
      net_widths_mm: overrideWidthsMm,
      net_clearances_mm: overrideClearancesMm,
      net_via_holes_mm: overrideViaHolesMm,
      net_via_diameters_mm: overrideViaDiametersMm,
      allow_rule_under_editor: params.allow_rule_under_editor,
    },
    effectiveRules,
  );
  const allowVias = params.allow_vias !== false;
  const cornerStyle = parseTrackCornerStyle(params.corner_style ?? params.style, 'chamfer45');
  const routeTimeoutMs = Math.max(5_000, Math.min(90_000, finiteOr(params.timeout_ms, 35_000)));
  const defaultViaRule = resolveNetRoutingRule('', {
    constraints,
    effectiveRules,
    defaultViaHoleMm: explicitViaHoleMm,
    defaultViaDiameterMm: explicitViaDiamMm,
  });

  // Measure BEFORE unrouted connections across `targetNets` on the ORIGINAL live scene
  const beforePlan =
    targetNets.length > 0
      ? planIncrementalNetConnections(scene, targetNets, {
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
          usePowerSmartDefault: params.track_width_mm === undefined,
          incremental: true,
        })
      : null;
  const beforeUnresolved = beforePlan?.connections.length ?? 0;

  // Build virtual scene (moved parts + deleted tracks/vias removed + preserved exterior stubs kept)
  const virtualObstacles: Scene['obstacles'] = (scene.obstacles ?? []).filter(
    (o) => !deleteTrackIdSet.has(o.id) && !deleteViaIdSet.has(o.id),
  );
  const virtualTracks: SceneTrack[] = [...survivingTracks, ...preservedStubSceneTracks];
  const virtualScene: Scene = {
    ...scene,
    parts: exteriorParts,
    tracks: virtualTracks,
    obstacles: virtualObstacles,
  };

  // 5. L1 FAST FILTER: validate moves + rip-up offline BEFORE spending seconds on Rust 3D routing
  const l1Patch: PcbPatch = {
    label: `rework-region-l1-${reworkKeySet.size}parts`,
    source: 'library_tool',
    ...(deleteTrackIdSet.size ? { deleteTrackIds: [...deleteTrackIdSet] } : {}),
    ...(deleteViaIdSet.size ? { deleteViaIds: [...deleteViaIdSet] } : {}),
    ...(moveOps.length ? { moveParts: moveOps } : {}),
    ...(preservedStubTrackOps.length ? { addTracks: preservedStubTrackOps } : {}),
  };
  const l1Val =
    moveOps.length > 0 || deleteTrackIdSet.size > 0 || deleteViaIdSet.size > 0
      ? validatePcbPatchOffline(scene, l1Patch, {
          lockedRefs: opts.lockedRefs,
          minClearanceMm: Math.max(0.15, finiteOr(params.min_part_clearance_mm, 0.2)),
        })
      : { ok: true, errors: [] as string[], warnings: [] as string[], summary: null };

  if (!l1Val.ok) {
    return {
      ok: false,
      triageStatus: 'physically_infeasible',
      reworkRefs: [...reworkKeySet].map((k) => partByKey.get(k)!.ref),
      reworkBoxMm: {
        min_x: nmToMm(reworkBox.minXNm),
        min_y: nmToMm(reworkBox.minYNm),
        max_x: nmToMm(reworkBox.maxXNm),
        max_y: nmToMm(reworkBox.maxYNm),
      },
      ripupMode,
      movedParts: moveOps,
      autoLegalizedRefs,
      rippedTracks: deleteTrackIdSet.size,
      rippedVias: deleteViaIdSet.size,
      preservedExteriorStubs: preservedStubTrackOps.length,
      boundaryAnchors: boundaryAnchors.length,
      routedSegments: 0,
      addedVias: 0,
      beforeUnresolved,
      afterUnresolved: beforeUnresolved,
      unresolved: [],
      blockingOutsideNets: [],
      hotspotsMm: [],
      nudgeProposalsMm: [],
      validationErrors: l1Val.errors,
      validationWarnings: l1Val.warnings,
      durationMs: Date.now() - t0,
      patch: l1Patch,
      visual: {
        reworkBoxNm: reworkBox,
        movableRefKeys: reworkKeySet,
        virtualScene,
        rippedTrackIds: deleteTrackIdSet,
        rippedViaIds: deleteViaIdSet,
        boundaryAnchors,
        addedTracks: preservedStubTrackOps,
        addedVias: [],
        unresolvedRatlines: [],
        collisionErrors: l1Val.errors,
        hotspots: [],
      },
    };
  }

  // 6. L2 JOINT 3D ROUTING inside the surgical window (with virtual Boundary Anchor Terminals injected)
  let routedTrackOps: PcbTrackAddOp[] = [];
  let addedVias: PcbViaAddOp[] = [];
  let unresolvedOut: Array<{ id: string; net: string; reason: string }> = [];
  let unresolvedRatlines: RegionReworkVisualPayload['unresolvedRatlines'] = [];
  let congestionV2: CongestionHeatmapV2Output | undefined;
  let routePlanTotalConns = 0;
  let resolvedNetClearancesMm: Record<string, number> | undefined = beforePlan?.resolvedNetClearancesMm;

  const shouldRoute = params.skip_route !== true && targetNets.length > 0;
  if (params.skip_route === true && targetNets.length > 0) {
    // No solver output is not evidence of connectivity. Include the opens caused
    // by the proposed moves and deletions, without synthetic boundary terminals.
    const pending = planIncrementalNetConnections(virtualScene, targetNets, {
      effectiveLayers, constraints, defaultWidthMm: trackWidthMm,
      defaultClearanceMm: clearanceMm, usePowerSmartDefault: false, incremental: true,
    }).connections;
    routePlanTotalConns = pending.length;
    unresolvedOut = pending.map(({ id, net }) => ({ id, net, reason: 'skip_route' }));
    unresolvedRatlines = pending.map(({ net, fromPt, toPt }) => ({ net, fromPt, toPt, reason: 'skip_route' }));
  }
  if (shouldRoute) {
    // Inject Boundary Anchor Terminals as a synthetic virtual part ONLY for `planIncrementalNetConnections`
    const anchorHalfNm = 100_000;
    const anchorVirtualPart: Body | null =
      boundaryAnchors.length > 0
        ? {
            id: '__rework_boundary_anchors__',
            ref: '__REWORK_ANCHORS__',
            xNm: Math.round((reworkBox.minXNm + reworkBox.maxXNm) * 0.5),
            yNm: Math.round((reworkBox.minYNm + reworkBox.maxYNm) * 0.5),
            rotation: 0,
            layer: 1,
            fixed: true,
            bounds: reworkBox,
            frame: reworkBox,
            pins: boundaryAnchors.map((a, idx) => ({
              id: a.id,
              number: String(idx + 1),
              net: a.net,
              layer: a.layer,
              xNm: a.pt.xNm,
              yNm: a.pt.yNm,
              bounds: {
                minXNm: a.pt.xNm - anchorHalfNm,
                minYNm: a.pt.yNm - anchorHalfNm,
                maxXNm: a.pt.xNm + anchorHalfNm,
                maxYNm: a.pt.yNm + anchorHalfNm,
              },
            })),
          }
        : null;

    const routingScene: Scene = anchorVirtualPart
      ? { ...virtualScene, parts: [...virtualScene.parts, anchorVirtualPart] }
      : virtualScene;

    const routePlan = planIncrementalNetConnections(routingScene, targetNets, {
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
      usePowerSmartDefault: params.track_width_mm === undefined,
      incremental: true,
      protectedNetKeys,
    });
    routePlanTotalConns = routePlan.connections.length;
    resolvedNetClearancesMm = routePlan.resolvedNetClearancesMm;

    if (routePlan.connections.length > 0) {
      const usable = expand(scene.board, -EDGE);
      const hasWideConn = routePlan.connections.some((c) => (c.widthNm ?? routePlan.minConnWidthNm) > 200_000);
      const gridBaseWidthNm = hasWideConn
        ? Math.max(100_000, Math.min(routePlan.minConnWidthNm, 150_000))
        : Math.max(100_000, routePlan.minConnWidthNm);

      const exactVirtualTrackIds = new Set(virtualTracks.map((t) => t.id));
      const existingLines = virtualTracks.map((tr) => ({
        layer: tr.layer,
        net: tr.net,
        widthNm: tr.widthNm,
        a: tr.a,
        b: tr.b,
      }));
      const allObstacles = virtualObstacles
        .filter((o) => {
          if (exactVirtualTrackIds.has(o.id)) return false;
          if (protectedPrimitiveIds.has(o.id) || isProtectedNet(o.net, protectedNetKeys)) return true;
          return o.type !== 'Pour' && o.type !== 'Poured';
        })
        .map((o) => ({
          layer: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11 ? 12 : o.layer,
          net: o.net,
          bounds: o.bounds,
        }));
      const allPads: Route3DPadInput[] = [];
      const allHints: RouteHint3DInput[] = [];
      for (const part of virtualScene.parts) {
        if (!isRoutableElectricalPart(virtualScene, part)) continue;
        const bodyGap = computeTwoPinSmdBodyGapNm(part);
        if (bodyGap) {
          allHints.push({ kind: 'keepout', layer: bodyGap.layer, bounds: bodyGap.keepoutBox, allowNet: '' });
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
      // Inject unrouted pad escape & short pending ratline soft guards
      allHints.push(
        ...collectUnroutedGuardSoftKeepoutHints(virtualScene, {
          effectiveLayers,
          constraints,
          defaultWidthMm: trackWidthMm,
          defaultClearanceMm: clearanceMm,
          defaultViaHoleMm: explicitViaHoleMm,
          defaultViaDiameterMm: explicitViaDiamMm,
          incremental: true,
        }),
      );

      // Compute routing window around reworkBox + all target connection endpoints
      let wMinX = reworkBox.minXNm;
      let wMinY = reworkBox.minYNm;
      let wMaxX = reworkBox.maxXNm;
      let wMaxY = reworkBox.maxYNm;
      for (const c of routePlan.connections) {
        wMinX = Math.min(wMinX, c.fromBounds.minXNm, c.toBounds.minXNm);
        wMinY = Math.min(wMinY, c.fromBounds.minYNm, c.toBounds.minYNm);
        wMaxX = Math.max(wMaxX, c.fromBounds.maxXNm, c.toBounds.maxXNm);
        wMaxY = Math.max(wMaxY, c.fromBounds.maxYNm, c.toBounds.maxYNm);
      }
      const routeWindow: BoundsNm = {
        minXNm: Math.max(scene.board.minXNm, wMinX - 8_000_000),
        minYNm: Math.max(scene.board.minYNm, wMinY - 8_000_000),
        maxXNm: Math.min(scene.board.maxXNm, wMaxX + 8_000_000),
        maxYNm: Math.min(scene.board.maxYNm, wMaxY + 8_000_000),
      };
      const extWin = expand(routeWindow, 2_000_000);
      const explicitGridMm =
        typeof params.grid_mm === 'number' && Number.isFinite(params.grid_mm) && params.grid_mm > 0
          ? params.grid_mm
          : undefined;
      const adaptiveReworkGrid = resolveAdaptiveRoutingGridNm({
        parts: virtualScene.parts,
        window: routeWindow,
        explicitGridMm,
      });
      const res = await route3DWithRustWorker(
        {
          gridNm: adaptiveReworkGrid.gridNm,
          trackWidthNm: gridBaseWidthNm,
          clearanceNm: Math.max(80_000, routePlan.minConnClearNm),
          viaHoleNm: mmToNm(defaultViaRule.viaHoleMm),
          viaDiameterNm: mmToNm(defaultViaRule.viaDiameterMm),
          allowVias,
          layers: effectiveLayers,
          window: routeWindow,
          usable,
          obstacles: allObstacles.filter((o) => boxesOverlap(o.bounds, extWin)),
          existingLines: existingLines.filter((l) => {
            const b: BoundsNm = {
              minXNm: Math.min(l.a.xNm, l.b.xNm) - l.widthNm,
              minYNm: Math.min(l.a.yNm, l.b.yNm) - l.widthNm,
              maxXNm: Math.max(l.a.xNm, l.b.xNm) + l.widthNm,
              maxYNm: Math.max(l.a.yNm, l.b.yNm) + l.widthNm,
            };
            return boxesOverlap(b, extWin);
          }),
          pads: allPads.filter((p) => boxesOverlap(p.bounds, extWin)),
          connections: routePlan.connections,
          ...(allHints.length
            ? {
                hints: allHints.filter(
                  (h) => (h.kind !== 'keepout' && h.kind !== 'soft_keepout') || boxesOverlap(h.bounds, extWin),
                ),
              }
            : {}),
        },
        { timeoutMs: routeTimeoutMs },
      );
      if (!res) {
        throw new Error('Rust eda-core-cli 二进制不可用，无法执行 place.rework_region');
      }
      congestionV2 = res.congestionV2;

      const connById = new Map<string, Route3DConnectionInput>(
        routePlan.connections.map((c) => [c.id, c]),
      );
      unresolvedOut = res.unresolved.map((u) => ({
        id: u.connId,
        net: u.net,
        reason: u.reason,
      }));
      unresolvedRatlines = res.unresolved
        .map((u) => {
          const c = connById.get(u.connId);
          return c ? { net: c.net, fromPt: c.fromPt, toPt: c.toPt, reason: u.reason } : null;
        })
        .filter((x): x is NonNullable<typeof x> => Boolean(x));

      if (cornerStyle !== 'none' && res.tracks.length > 0) {
        const hasClearanceOverrides = Boolean(overrideClearancesMm && Object.keys(overrideClearancesMm).length > 0);
        const smoothConstraints = hasClearanceOverrides
          ? withClearanceOverridesConstraints(constraints, routePlan.resolvedNetClearancesMm)
          : constraints;
        const smoothDefaultClearanceMm = hasClearanceOverrides
          ? Math.min(clearanceMm, routePlan.minConnClearNm / 1e6)
          : clearanceMm;
        const smoothed = smoothRoutedTracksInMemory({
          scene: virtualScene,
          routedTracks: res.tracks,
          routedVias: res.vias,
          cornerStyle,
          defaultClearanceMm: smoothDefaultClearanceMm,
          constraints: smoothConstraints,
        });
        routedTrackOps = smoothed.addTracks;
      } else {
        routedTrackOps = res.tracks.map((t) => ({
          net: t.net,
          layer: t.layer,
          widthMm: nmToMm(t.widthNm),
          pointsMm: [
            [nmToMm(t.a.xNm), nmToMm(t.a.yNm)],
            [nmToMm(t.b.xNm), nmToMm(t.b.yNm)],
          ],
        }));
      }
      addedVias = res.vias.map((v) => ({
        net: v.net,
        xMm: nmToMm(v.xNm),
        yMm: nmToMm(v.yNm),
        holeMm: nmToMm(v.holeNm),
        diameterMm: nmToMm(v.diameterNm),
      }));
    }
  }

  const allAddTracks = [...preservedStubTrackOps, ...routedTrackOps];
  const finalPatch: PcbPatch = {
    label: `rework-region-${reworkKeySet.size}parts`,
    source: 'library_tool',
    ...(deleteTrackIdSet.size ? { deleteTrackIds: [...deleteTrackIdSet] } : {}),
    ...(deleteViaIdSet.size ? { deleteViaIds: [...deleteViaIdSet] } : {}),
    ...(moveOps.length ? { moveParts: moveOps } : {}),
    ...(allAddTracks.length ? { addTracks: allAddTracks } : {}),
    ...(addedVias.length ? { addVias: addedVias } : {}),
    ...(sceneHasPours &&
    (moveOps.length > 0 || deleteTrackIdSet.size > 0 || allAddTracks.length > 0 || addedVias.length > 0)
      ? { rebuildCopper: true }
      : {}),
  };
  const finalVal = validatePcbPatchOffline(scene, finalPatch, {
    lockedRefs: opts.lockedRefs,
    minClearanceMm: Math.max(0.15, finiteOr(params.min_part_clearance_mm, 0.2)),
  });

  // 7. Counterexample / Bottleneck Triage (TheoremV-inspired: distinguish solved vs boundary_blocked vs infeasible)
  const hotspots = congestionV2 ? extractCongestionHotspots(congestionV2) : [];
  const rescue = evaluatePlacementRescueGate({
    totalConnections: Math.max(routePlanTotalConns, unresolvedOut.length),
    unresolved: unresolvedOut.map((u) => ({ connId: u.id, net: u.net, reason: u.reason })),
    congestionV2,
    parts: sceneToRescueParts(virtualScene, lockedKeySet, anchorKey || undefined),
  });

  // Identify surviving exterior nets blocking the perimeter or unresolved ratlines
  const blockingOutsideNetScore = new Map<string, number>();
  if (unresolvedRatlines.length > 0) {
    const perimBand = expand(reworkBox, 2_500_000);
    for (const st of survivingTracks) {
      const n = (st.net ?? '').trim();
      if (!n || isGndNetName(n) || targetNetSet.has(n)) continue;
      if (!clipSegmentToBox(st.a, st.b, perimBand)) continue;
      for (const ur of unresolvedRatlines) {
        const ratBox: BoundsNm = {
          minXNm: Math.min(ur.fromPt.xNm, ur.toPt.xNm) - 1_500_000,
          minYNm: Math.min(ur.fromPt.yNm, ur.toPt.yNm) - 1_500_000,
          maxXNm: Math.max(ur.fromPt.xNm, ur.toPt.xNm) + 1_500_000,
          maxYNm: Math.max(ur.fromPt.yNm, ur.toPt.yNm) + 1_500_000,
        };
        if (clipSegmentToBox(st.a, st.b, ratBox)) {
          blockingOutsideNetScore.set(n, (blockingOutsideNetScore.get(n) ?? 0) + 1);
        }
      }
    }
  }
  const blockingOutsideNets = [...blockingOutsideNetScore.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([net]) => net);

  const afterUnresolved = unresolvedOut.length;
  let triageStatus: ReworkTriageStatus;
  if (!finalVal.ok) {
    triageStatus = 'physically_infeasible';
  } else if (params.skip_route === true) {
    triageStatus = 'geometry_only';
  } else if (afterUnresolved === 0) {
    triageStatus = 'solved';
  } else if (blockingOutsideNets.length > 0) {
    triageStatus = 'boundary_blocked';
  } else if (afterUnresolved < beforeUnresolved) {
    triageStatus = 'partial';
  } else {
    triageStatus = 'physically_infeasible';
  }

  const routedSegments = routedTrackOps.reduce(
    (sum, t) => sum + Math.max(0, t.pointsMm.length - 1),
    0,
  );

  return {
    ok: finalVal.ok,
    triageStatus,
    reworkRefs: [...reworkKeySet].map((k) => partByKey.get(k)!.ref),
    reworkBoxMm: {
      min_x: nmToMm(reworkBox.minXNm),
      min_y: nmToMm(reworkBox.minYNm),
      max_x: nmToMm(reworkBox.maxXNm),
      max_y: nmToMm(reworkBox.maxYNm),
    },
    ripupMode,
    movedParts: moveOps,
    autoLegalizedRefs,
    rippedTracks: deleteTrackIdSet.size,
    rippedVias: deleteViaIdSet.size,
    preservedExteriorStubs: preservedStubTrackOps.length,
    boundaryAnchors: boundaryAnchors.length,
    routedSegments,
    addedVias: addedVias.length,
    beforeUnresolved,
    afterUnresolved,
    unresolved: unresolvedOut,
    blockingOutsideNets,
    ...(triageStatus === 'boundary_blocked' ? { suggestedExpandMm: 3.0 } : {}),
    hotspotsMm: buildHotspotSummaries(hotspots),
    nudgeProposalsMm: buildNudgeSummaries(rescue.nudgeProposals),
    validationErrors: finalVal.errors,
    validationWarnings: finalVal.warnings,
    ...(resolvedNetClearancesMm ? { netClearancesMm: resolvedNetClearancesMm } : {}),
    ...(protectedPrimitivesPreserved > 0 ? { protectedPrimitivesPreserved } : {}),
    durationMs: Date.now() - t0,
    patch: finalPatch,
    visual: {
      reworkBoxNm: reworkBox,
      movableRefKeys: reworkKeySet,
      virtualScene,
      rippedTrackIds: deleteTrackIdSet,
      rippedViaIds: deleteViaIdSet,
      boundaryAnchors,
      addedTracks: allAddTracks,
      addedVias,
      unresolvedRatlines,
      collisionErrors: finalVal.errors,
      hotspots,
    },
  };
}

// ============================================================================
// `route.joint_reroute`: Automatic Blocking-Net Rip-Up + Joint Negotiated Reroute
// ============================================================================

export interface JointRerouteResult {
  ok: boolean;
  improved: boolean;
  targetNets: string[];
  rippedBlockingNets: string[];
  rippedTracks: number;
  rippedVias: number;
  routedSegments: number;
  addedVias: number;
  beforeUnresolved: number;
  afterUnresolved: number;
  regressedBlockingNets: string[];
  unresolved: Array<{ id: string; net: string; reason: string }>;
  hotspotsMm: RegionReworkResult['hotspotsMm'];
  nudgeProposalsMm: RegionReworkResult['nudgeProposalsMm'];
  icStreetAudit?: IcStreetDensityAudit;
  recommendedReworkRefs: string[];
  recommendedNextStep: string;
  durationMs: number;
  patch: PcbPatch;
}

export async function buildJointReroutePatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  opts: { workspaceDir?: string; lockedRefs: ReadonlyArray<string> },
): Promise<JointRerouteResult> {
  const t0 = Date.now();
  const lockedKeySet = new Set(opts.lockedRefs.map(normalizeRefKey).filter(Boolean));
  const constraints = opts.workspaceDir ? readPcbConstraints(opts.workspaceDir) : null;
  const { protectedNetKeys, protectedPrimitiveIds } = resolveProtectedCopperSets(params, constraints);
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
    : undefined;
  const effectiveLayers = resolveDefaultRoutingLayers(scene, {
    ...(explicitLayers?.length ? { requestedLayers: explicitLayers } : {}),
  });
  const effectiveRules = resolveEffectiveDesignRules(scene, constraints, opts.workspaceDir);
  assertCallerRoutingParamsRespectRules(
    {
      track_width_mm: params.track_width_mm,
      clearance_mm: params.clearance_mm,
      via_hole_mm: params.via_hole_mm,
      via_diameter_mm: params.via_diameter_mm,
      allow_rule_under_editor: params.allow_rule_under_editor,
    },
    effectiveRules,
  );
  const trackWidthMm = Math.max(
    effectiveRules.minTrackWidthMm,
    Math.min(5, finiteOr(params.track_width_mm, effectiveRules.defaultTrackWidthMm)),
  );
  const clearanceMm = Math.max(
    effectiveRules.minClearanceMm,
    Math.min(2, finiteOr(params.clearance_mm, effectiveRules.defaultClearanceMm)),
  );
  const maxBlockingNets = Math.max(1, Math.min(12, Math.round(finiteOr(params.max_blocking_nets, 5))));
  const searchRadiusNm = mmToNm(Math.max(1, Math.min(15, finiteOr(params.search_radius_mm, 4.0))));
  const ripupTargetPartial = params.ripup_target_nets !== false;

  // Determine target nets (explicit or all currently unrouted non-GND nets on the board)
  let targetNets: string[] = Array.isArray(params.target_nets ?? params.nets)
    ? ((params.target_nets ?? params.nets) as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (targetNets.length === 0) {
    const allNonGnd = new Set<string>();
    for (const p of scene.parts) {
      if (!isRoutableElectricalPart(scene, p)) continue;
      for (const pin of p.pins) {
        const n = (pin.net ?? '').trim();
        if (n && !isGndNetName(n)) allNonGnd.add(n);
      }
    }
    const probe = planIncrementalNetConnections(scene, [...allNonGnd], {
      effectiveLayers,
      constraints,
      defaultWidthMm: trackWidthMm,
      defaultClearanceMm: clearanceMm,
      usePowerSmartDefault: true,
      incremental: true,
    });
    targetNets = [...new Set(probe.connections.map((c) => c.net))];
  }

  if (targetNets.length === 0) {
    return {
      ok: true,
      improved: false,
      targetNets: [],
      rippedBlockingNets: [],
      rippedTracks: 0,
      rippedVias: 0,
      routedSegments: 0,
      addedVias: 0,
      beforeUnresolved: 0,
      afterUnresolved: 0,
      regressedBlockingNets: [],
      unresolved: [],
      hotspotsMm: [],
      nudgeProposalsMm: [],
      recommendedReworkRefs: [],
      recommendedNextStep: '当前所有非地网络均已连通，无需联合重布。',
      durationMs: Date.now() - t0,
      patch: { label: 'route-joint-reroute-noop', source: 'library_tool' },
    };
  }

  const beforePlan = planIncrementalNetConnections(scene, targetNets, {
    effectiveLayers,
    constraints,
    overrideWidthsMm: parseNumericMap(params.net_widths_mm),
    overrideClearancesMm: parseNumericMap(params.net_clearances_mm),
    defaultWidthMm: trackWidthMm,
    defaultClearanceMm: clearanceMm,
    usePowerSmartDefault: params.track_width_mm === undefined,
    incremental: true,
  });
  const beforeUnresolved = beforePlan.connections.length;
  if (beforeUnresolved === 0) {
    return {
      ok: true,
      improved: false,
      targetNets,
      rippedBlockingNets: [],
      rippedTracks: 0,
      rippedVias: 0,
      routedSegments: 0,
      addedVias: 0,
      beforeUnresolved: 0,
      afterUnresolved: 0,
      regressedBlockingNets: [],
      unresolved: [],
      hotspotsMm: [],
      nudgeProposalsMm: [],
      recommendedReworkRefs: [],
      recommendedNextStep: '目标网络已全部连通，无需联合重布。',
      durationMs: Date.now() - t0,
      patch: { label: 'route-joint-reroute-already-routed', source: 'library_tool' },
    };
  }

  // Score candidate blocking nets intersecting pending ratline corridors (skip GND, locked, & protected copper!)
  const targetNetSet = new Set(targetNets);
  const explicitBlocking = new Set(
    (Array.isArray(params.blocking_nets) ? params.blocking_nets : [])
      .map((s) => String(s ?? '').trim())
      .filter((n) => n && !isGndNetName(n) && !targetNetSet.has(n) && !isProtectedNet(n, protectedNetKeys)),
  );
  const scoreByNet = new Map<string, number>();
  for (const b of explicitBlocking) scoreByNet.set(b, 1_000);

  const isLockedPrim = (p: unknown): boolean =>
    Boolean((p as { locked?: boolean; fixed?: boolean } | null)?.locked || (p as { fixed?: boolean } | null)?.fixed);
  const isProtectedPrim = (p: { id?: string; net?: string }): boolean =>
    (Boolean(p.id) && protectedPrimitiveIds.has(p.id!)) || isProtectedNet(p.net, protectedNetKeys);

  for (const tr of scene.tracks ?? []) {
    if (isLockedPrim(tr) || isProtectedPrim(tr)) continue;
    const net = (tr.net ?? '').trim();
    if (!net || isGndNetName(net) || targetNetSet.has(net)) continue;
    for (const c of beforePlan.connections) {
      const box: BoundsNm = {
        minXNm: Math.min(c.fromPt.xNm, c.toPt.xNm) - searchRadiusNm,
        minYNm: Math.min(c.fromPt.yNm, c.toPt.yNm) - searchRadiusNm,
        maxXNm: Math.max(c.fromPt.xNm, c.toPt.xNm) + searchRadiusNm,
        maxYNm: Math.max(c.fromPt.yNm, c.toPt.yNm) + searchRadiusNm,
      };
      if (clipSegmentToBox(tr.a, tr.b, box)) {
        // Extra weight when track cuts very close to one of the unrouted pads (classic pin-sealing wall!)
        const nearPad =
          pointToSegDistNm(c.fromPt, tr.a, tr.b) < 1_500_000 ||
          pointToSegDistNm(c.toPt, tr.a, tr.b) < 1_500_000;
        scoreByNet.set(net, (scoreByNet.get(net) ?? 0) + (nearPad ? 5 : 1));
      }
    }
  }
  for (const v of (scene.obstacles ?? []).filter((o) => o.type === 'Via' && !isLockedPrim(o) && !isProtectedPrim(o))) {
    const net = (v.net ?? '').trim();
    if (!net || isGndNetName(net) || targetNetSet.has(net)) continue;
    for (const c of beforePlan.connections) {
      const box: BoundsNm = {
        minXNm: Math.min(c.fromPt.xNm, c.toPt.xNm) - searchRadiusNm,
        minYNm: Math.min(c.fromPt.yNm, c.toPt.yNm) - searchRadiusNm,
        maxXNm: Math.max(c.fromPt.xNm, c.toPt.xNm) + searchRadiusNm,
        maxYNm: Math.max(c.fromPt.yNm, c.toPt.yNm) + searchRadiusNm,
      };
      if (boxesOverlap(v.bounds, box)) {
        scoreByNet.set(net, (scoreByNet.get(net) ?? 0) + 3);
      }
    }
  }

  const selectedBlockingNets = [...scoreByNet.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxBlockingNets)
    .map(([n]) => n);
  const ripupNetSet = new Set<string>([
    ...selectedBlockingNets,
    ...(ripupTargetPartial ? targetNets.filter((n) => !isProtectedNet(n, protectedNetKeys)) : []),
  ]);

  const deleteTrackIds: string[] = [];
  const deleteViaIds: string[] = [];
  for (const tr of scene.tracks ?? []) {
    if (!isLockedPrim(tr) && !isProtectedPrim(tr) && ripupNetSet.has((tr.net ?? '').trim())) {
      deleteTrackIds.push(tr.id);
    }
  }
  for (const o of scene.obstacles ?? []) {
    if (o.type === 'Via' && !isLockedPrim(o) && !isProtectedPrim(o) && ripupNetSet.has((o.net ?? '').trim())) {
      deleteViaIds.push(o.id);
    }
  }
  const delTrackSet = new Set(deleteTrackIds);
  const delViaSet = new Set(deleteViaIds);

  const virtualScene: Scene = {
    ...scene,
    tracks: (scene.tracks ?? []).filter((t) => !delTrackSet.has(t.id)),
    obstacles: (scene.obstacles ?? []).filter((o) => !delTrackSet.has(o.id) && !delViaSet.has(o.id)),
  };

  const callerPriorityNets = Array.isArray(params.priority_nets)
    ? (params.priority_nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  // Pin `targetNets` ahead of ripped-up blocking short nets (`priority >= 150`) so long cross-board
  // victim nets claim open corridors FIRST instead of getting re-sealed in a whack-a-mole loop!
  const mergedPriorityNets = [...new Set([...callerPriorityNets, ...targetNets])];
  const jointNets = [...new Set([...targetNets, ...selectedBlockingNets])];
  const routed = await buildRoute3DPatchFromScene(
    virtualScene,
    { ...params, nets: jointNets, priority_nets: mergedPriorityNets, incremental: true },
    opts.workspaceDir,
  );

  const blockingSet = new Set(selectedBlockingNets);
  const regressedBlockingNets = [
    ...new Set(routed.unresolved.filter((u) => blockingSet.has(u.net)).map((u) => u.net)),
  ];
  const afterTargetUnresolved = routed.unresolved.filter((u) => targetNetSet.has(u.net)).length;
  const improved =
    regressedBlockingNets.length === 0 &&
    (routed.unresolved.length === 0 || afterTargetUnresolved < beforeUnresolved);

  const hotspots = routed.congestionV2 ? extractCongestionHotspots(routed.congestionV2) : [];
  const rescue = evaluatePlacementRescueGate({
    totalConnections: beforeUnresolved + selectedBlockingNets.length,
    unresolved: routed.unresolved.map((u) => ({ connId: u.id, net: u.net, reason: u.reason })),
    congestionV2: routed.congestionV2,
    parts: sceneToRescueParts(scene, lockedKeySet),
  });
  const recommendedReworkRefs = collectRefsNearUnresolvedAndHotspots(
    scene,
    beforePlan.connections,
    hotspots,
    lockedKeySet,
  );
  const icStreetAudit = auditSceneIcStreetDensity(scene);

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const combinedPatch: PcbPatch = {
    label: `route-joint-reroute-${jointNets.length}nets`,
    source: 'library_tool',
    ...(deleteTrackIds.length ? { deleteTrackIds } : {}),
    ...(deleteViaIds.length ? { deleteViaIds } : {}),
    ...(routed.patch.addTracks?.length ? { addTracks: routed.patch.addTracks } : {}),
    ...(routed.patch.addVias?.length ? { addVias: routed.patch.addVias } : {}),
    ...(sceneHasPours ? { rebuildCopper: true } : {}),
  };

  const hasBudgetExceeded = routed.unresolved.some((u) => /BudgetExceeded/i.test(u.reason));
  const failHint = icStreetAudit.shouldRelaxLayout
    ? `纯联合重布未能无回归解开死锁（挡路网=${selectedBlockingNets.join(', ') || '无'}，残余未通=${routed.unresolved.length}），且检测到${icStreetAudit.warning} 请立刻停止原地拆线重布打地鼠：若大片区域尚未布通请回退疏散布局；若仅剩 1~5 条残余长网，改用 place.rework_region 疏散热区器件 [${recommendedReworkRefs.join(', ')}] 或用 analyze.via_pockets + route.edit_explicit 手术刀收尾（2 层板收尾前严禁提前铺 GND）！`
    : hasBudgetExceeded
      ? `纯联合重布仍命中 BudgetExceeded（残余未通=${routed.unresolved.length}）；请勿反复原参数重跑，改用 analyze.via_pockets + route.edit_explicit 分段布通，或用 place.rework_region 疏散热区 [${recommendedReworkRefs.join(', ')}]（2 层板收尾前严禁提前铺 GND）。`
      : `纯联合重布未能无回归解开死锁（挡路网=${selectedBlockingNets.join(', ') || '无'}，残余未通=${routed.unresolved.length}）；请改用 place.rework_region（或派发 pcb_layout 原地返工）调整热点周边器件：[${recommendedReworkRefs.join(', ')}]。`;

  return {
    ok: improved,
    improved,
    targetNets,
    rippedBlockingNets: selectedBlockingNets,
    rippedTracks: deleteTrackIds.length,
    rippedVias: deleteViaIds.length,
    routedSegments: routed.routedSegments,
    addedVias: routed.viaCount,
    beforeUnresolved,
    afterUnresolved: routed.unresolved.length,
    regressedBlockingNets,
    unresolved: routed.unresolved,
    hotspotsMm: buildHotspotSummaries(hotspots),
    nudgeProposalsMm: buildNudgeSummaries(rescue.nudgeProposals),
    ...(icStreetAudit.shouldRelaxLayout || icStreetAudit.tightStreetCount > 0
      ? { icStreetAudit }
      : {}),
    recommendedReworkRefs,
    recommendedNextStep: improved
      ? routed.unresolved.length === 0
        ? '联合重布已彻底清零目标与挡路网飞线，可直接落盘！'
        : `联合重布将未通数从 ${beforeUnresolved} 降至 ${routed.unresolved.length}；若剩余死点仍被器件阻挡，请调用 place.rework_region。`
      : failHint,
    durationMs: Date.now() - t0,
    patch: combinedPatch,
  };
}

// ============================================================================
// `analyze.congestion_probe`: Zero-Commit Dry-Run Whole-Board Congestion Probe
// ============================================================================

export interface PadSealingCandidate {
  ref: string;
  pin: string;
  net: string;
  layer: number;
  x_mm: number;
  y_mm: number;
  blocking_nets: string[];
  blocking_tracks: number;
  blocking_vias: number;
  nearby_parts: string[];
  score: number;
}

export interface CongestionProbeResult {
  ok: boolean;
  degraded: boolean;
  degraded_reason?: string;
  probeMode?: boolean;
  rescueState: PlacementRescueState;
  totalNetsProbed: number;
  totalConnections: number;
  routedConnections: number;
  unresolvedCount: number;
  unresolvedNets: string[];
  unresolved: Array<{ id: string; net: string; reason: string }>;
  hotspotsMm: RegionReworkResult['hotspotsMm'];
  padSealingCandidates: PadSealingCandidate[];
  icStreetAudit?: IcStreetDensityAudit;
  nudgeProposalsMm: RegionReworkResult['nudgeProposalsMm'];
  recommendedReworkRefs: string[];
  recommendation: string;
  durationMs: number;
}

function collectRefsNearUnresolvedAndHotspots(
  scene: Scene,
  unresolvedConns: ReadonlyArray<Route3DConnectionInput>,
  hotspots: readonly CongestionHotspot[],
  lockedKeySet: Set<string>,
): string[] {
  const boxes: BoundsNm[] = hotspots.slice(0, 3).map((h) => expand(h.boundsNm, 3_500_000));
  if (boxes.length === 0) {
    for (const c of unresolvedConns.slice(0, 6)) {
      boxes.push(expand(c.fromBounds, 3_500_000));
      boxes.push(expand(c.toBounds, 3_500_000));
    }
  }
  const refs = new Set<string>();
  for (const p of scene.parts) {
    if (!isRoutableElectricalPart(scene, p)) continue;
    if (p.fixed || lockedKeySet.has(normalizeRefKey(p.ref))) continue;
    if (boxes.some((b) => boxesOverlap(p.bounds, b))) {
      refs.add(p.ref);
    }
  }
  return [...refs].slice(0, 16);
}

function quadrantBit(dx: number, dy: number): number {
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 1 : 2;
  return dy >= 0 ? 4 : 8;
}

function closestPointOnSegNm(p: PointNm, a: PointNm, b: PointNm): PointNm {
  const vx = b.xNm - a.xNm;
  const vy = b.yNm - a.yNm;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1) return a;
  const t = Math.max(0, Math.min(1, ((p.xNm - a.xNm) * vx + (p.yNm - a.yNm) * vy) / lenSq));
  return {
    xNm: Math.round(a.xNm + t * vx),
    yNm: Math.round(a.yNm + t * vy),
  };
}

/**
 * Pure-TS geometric pad-sealing analyzer: identifies unrouted pads boxed in by
 * foreign pre-routed tracks/vias or tightly packed neighboring footprints.
 */
function detectPadSealingCandidates(
  scene: Scene,
  pendingConns: ReadonlyArray<Route3DConnectionInput>,
  lockedKeySet: Set<string>,
): PadSealingCandidate[] {
  if (pendingConns.length === 0) return [];
  const pinOwnerByKey = new Map<string, { part: Body; pin: Body['pins'][number] }>();
  const routableParts: Body[] = [];
  for (const part of scene.parts) {
    if (!isRoutableElectricalPart(scene, part)) continue;
    routableParts.push(part);
    for (const pin of part.pins) {
      const n = (pin.net ?? '').trim();
      if (!n) continue;
      pinOwnerByKey.set(`${n}:${pin.xNm}:${pin.yNm}`, { part, pin });
    }
  }

  const seenEndpoint = new Set<string>();
  const endpoints: Array<{ part: Body; pin: Body['pins'][number] }> = [];
  const pushEndpoint = (net: string, pt: PointNm) => {
    const key = `${net}:${pt.xNm}:${pt.yNm}`;
    if (seenEndpoint.has(key)) return;
    seenEndpoint.add(key);
    const owner = pinOwnerByKey.get(key);
    if (owner) endpoints.push(owner);
  };
  for (const c of pendingConns) {
    pushEndpoint(c.net, c.fromPt);
    pushEndpoint(c.net, c.toPt);
  }

  const allTracks = scene.tracks ?? [];
  const allVias = (scene.obstacles ?? []).filter((o) => o.type === 'Via');
  const candidates: PadSealingCandidate[] = [];

  for (const { part, pin } of endpoints) {
    const pinNet = (pin.net ?? '').trim();
    const pinLayer = pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1;
    const pinPt: PointNm = { xNm: pin.xNm, yNm: pin.yNm };
    const copperBox = expand(pin.bounds, 1_500_000);
    const partBox = expand(pin.bounds, 2_500_000);
    let qMask = 0;
    let blockingTracks = 0;
    let blockingVias = 0;
    const blockingNets = new Set<string>();
    const nearbyParts = new Set<string>();

    for (const tr of allTracks) {
      const trNet = (tr.net ?? '').trim();
      if (trNet === pinNet) continue;
      if (pinLayer !== 12 && tr.layer !== pinLayer) continue;
      if (!clipSegmentToBox(tr.a, tr.b, copperBox)) continue;
      blockingTracks += 1;
      if (trNet && !isGndNetName(trNet)) blockingNets.add(trNet);
      const cp = closestPointOnSegNm(pinPt, tr.a, tr.b);
      qMask |= quadrantBit(cp.xNm - pinPt.xNm, cp.yNm - pinPt.yNm);
      if (distNm(pinPt, cp) <= 1_200_000) {
        qMask |= quadrantBit(tr.a.xNm - pinPt.xNm, tr.a.yNm - pinPt.yNm);
        qMask |= quadrantBit(tr.b.xNm - pinPt.xNm, tr.b.yNm - pinPt.yNm);
      }
    }

    for (const v of allVias) {
      const vNet = (v.net ?? '').trim();
      if (vNet === pinNet) continue;
      if (!boxesOverlap(v.bounds, copperBox)) continue;
      blockingVias += 1;
      if (vNet && !isGndNetName(vNet)) blockingNets.add(vNet);
      const vcx = Math.round((v.bounds.minXNm + v.bounds.maxXNm) * 0.5);
      const vcy = Math.round((v.bounds.minYNm + v.bounds.maxYNm) * 0.5);
      qMask |= quadrantBit(vcx - pinPt.xNm, vcy - pinPt.yNm);
    }

    for (const other of routableParts) {
      if (other.id === part.id) continue;
      if (!layersCollide(pinLayer, other.layer, pinLayer === 12, hasThroughHolePin(other))) continue;
      if (!boxesOverlap(other.bounds, partBox)) continue;
      qMask |= quadrantBit(other.xNm - pinPt.xNm, other.yNm - pinPt.yNm);
      if (!other.fixed && !lockedKeySet.has(normalizeRefKey(other.ref))) {
        nearbyParts.add(other.ref);
      }
    }

    const blockedQuadrants =
      (qMask & 1 ? 1 : 0) + (qMask & 2 ? 1 : 0) + (qMask & 4 ? 1 : 0) + (qMask & 8 ? 1 : 0);
    if (blockingTracks === 0 && blockingVias === 0 && blockedQuadrants < 2 && nearbyParts.size === 0) {
      continue;
    }
    const icBonus = part.pins.length >= 4 ? 2 : 0;
    const score =
      blockedQuadrants * 3 +
      blockingTracks * 2 +
      blockingVias * 3 +
      Math.min(4, nearbyParts.size) +
      icBonus;
    candidates.push({
      ref: part.ref,
      pin: pin.number,
      net: pinNet,
      layer: pinLayer,
      x_mm: nmToMm(pin.xNm),
      y_mm: nmToMm(pin.yNm),
      blocking_nets: [...blockingNets].slice(0, 6),
      blocking_tracks: blockingTracks,
      blocking_vias: blockingVias,
      nearby_parts: [...nearbyParts].slice(0, 6),
      score,
    });
  }

  return candidates
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.blocking_tracks - a.blocking_tracks ||
        b.blocking_vias - a.blocking_vias ||
        a.ref.localeCompare(b.ref) ||
        a.pin.localeCompare(b.pin),
    )
    .slice(0, 10);
}

/**
 * Pure-TS pre-route pending ratline cluster hotspot estimator (used when the Rust probe
 * hits its time budget or returns no congestion/v2 heatmap despite unresolved edges).
 */
function buildRatlineClusterHotspots(
  scene: Scene,
  pendingConns: ReadonlyArray<Route3DConnectionInput>,
  padSealingCandidates: ReadonlyArray<PadSealingCandidate>,
): CongestionHotspot[] {
  if (pendingConns.length === 0) return [];
  const spanNm = Math.max(
    1,
    scene.board.maxXNm - scene.board.minXNm,
    scene.board.maxYNm - scene.board.minYNm,
  );
  const cellNm = Math.max(2_500_000, Math.min(5_000_000, Math.round(spanNm / 16)));

  interface GridBin {
    layer: number;
    gx: number;
    gy: number;
    score: number;
    pendingEdges: number;
    sumX: number;
    sumY: number;
    weight: number;
  }
  const bins = new Map<string, GridBin>();
  const touchBin = (
    layer: number,
    xNm: number,
    yNm: number,
    deltaScore: number,
    incPending: boolean,
  ) => {
    const gx = Math.floor((xNm - scene.board.minXNm) / cellNm);
    const gy = Math.floor((yNm - scene.board.minYNm) / cellNm);
    const key = `${layer}:${gx}:${gy}`;
    let bin = bins.get(key);
    if (!bin) {
      bin = { layer, gx, gy, score: 0, pendingEdges: 0, sumX: 0, sumY: 0, weight: 0 };
      bins.set(key, bin);
    }
    bin.score += deltaScore;
    if (incPending) bin.pendingEdges += 1;
    bin.sumX += xNm * deltaScore;
    bin.sumY += yNm * deltaScore;
    bin.weight += deltaScore;
  };

  for (const c of pendingConns) {
    const lFrom = c.fromLayer === 2 ? 2 : 1;
    const lTo = c.toLayer === 2 ? 2 : 1;
    touchBin(lFrom, c.fromPt.xNm, c.fromPt.yNm, 4, true);
    touchBin(lTo, c.toPt.xNm, c.toPt.yNm, 4, true);
    const steps = Math.min(6, Math.max(1, Math.floor(distNm(c.fromPt, c.toPt) / cellNm)));
    for (let s = 1; s < steps; s++) {
      const pt = lerpPointNm(c.fromPt, c.toPt, s / steps);
      touchBin(lFrom, pt.xNm, pt.yNm, 1, true);
    }
  }

  for (const cand of padSealingCandidates) {
    const ly = cand.layer === 2 ? 2 : 1;
    touchBin(ly, mmToNm(cand.x_mm), mmToNm(cand.y_mm), Math.min(20, Math.max(4, cand.score)), false);
  }

  // Amplify bins where existing routed copper intersects pending ratline bins
  for (const tr of scene.tracks ?? []) {
    const mx = Math.round((tr.a.xNm + tr.b.xNm) * 0.5);
    const my = Math.round((tr.a.yNm + tr.b.yNm) * 0.5);
    const gx = Math.floor((mx - scene.board.minXNm) / cellNm);
    const gy = Math.floor((my - scene.board.minYNm) / cellNm);
    const key = `${tr.layer === 2 ? 2 : 1}:${gx}:${gy}`;
    const bin = bins.get(key);
    if (bin) {
      bin.score += 2;
    }
  }

  interface ClusterAcc {
    layer: number;
    minGx: number;
    maxGx: number;
    minGy: number;
    maxGy: number;
    peakScore: number;
    totalScore: number;
    peakPending: number;
    totalPending: number;
    cellCount: number;
    sumX: number;
    sumY: number;
    weight: number;
  }

  const clusters: ClusterAcc[] = [];
  const allSortedBins = [...bins.values()].sort(
    (a, b) => b.score - a.score || b.pendingEdges - a.pendingEdges || a.layer - b.layer,
  );
  if (allSortedBins.length === 0) return [];
  const maxBinScore = allSortedBins[0].score;
  const hotThreshold = Math.max(4, maxBinScore * 0.45);
  const filteredHotBins = allSortedBins.filter((b) => b.score >= hotThreshold).slice(0, 24);
  const sortedBins = filteredHotBins.length > 0 ? filteredHotBins : allSortedBins.slice(0, 4);
  const MAX_CLUSTER_SPAN_CELLS = 3;

  for (const b of sortedBins) {
    let target: ClusterAcc | null = null;
    for (const c of clusters) {
      if (c.layer !== b.layer) continue;
      if (
        b.gx >= c.minGx - 1 &&
        b.gx <= c.maxGx + 1 &&
        b.gy >= c.minGy - 1 &&
        b.gy <= c.maxGy + 1
      ) {
        const nextW = Math.max(c.maxGx, b.gx) - Math.min(c.minGx, b.gx) + 1;
        const nextH = Math.max(c.maxGy, b.gy) - Math.min(c.minGy, b.gy) + 1;
        if (nextW <= MAX_CLUSTER_SPAN_CELLS && nextH <= MAX_CLUSTER_SPAN_CELLS) {
          target = c;
          break;
        }
      }
    }
    if (target) {
      target.minGx = Math.min(target.minGx, b.gx);
      target.maxGx = Math.max(target.maxGx, b.gx);
      target.minGy = Math.min(target.minGy, b.gy);
      target.maxGy = Math.max(target.maxGy, b.gy);
      target.peakScore = Math.max(target.peakScore, b.score);
      target.totalScore += b.score;
      target.peakPending = Math.max(target.peakPending, b.pendingEdges);
      target.totalPending += b.pendingEdges;
      target.cellCount += 1;
      target.sumX += b.sumX;
      target.sumY += b.sumY;
      target.weight += b.weight;
    } else {
      clusters.push({
        layer: b.layer,
        minGx: b.gx,
        maxGx: b.gx,
        minGy: b.gy,
        maxGy: b.gy,
        peakScore: b.score,
        totalScore: b.score,
        peakPending: b.pendingEdges,
        totalPending: b.pendingEdges,
        cellCount: 1,
        sumX: b.sumX,
        sumY: b.sumY,
        weight: b.weight,
      });
    }
  }

  return clusters
    .map((c): CongestionHotspot => {
      const minXNm = Math.max(scene.board.minXNm, scene.board.minXNm + c.minGx * cellNm);
      const minYNm = Math.max(scene.board.minYNm, scene.board.minYNm + c.minGy * cellNm);
      const maxXNm = Math.min(scene.board.maxXNm, scene.board.minXNm + (c.maxGx + 1) * cellNm);
      const maxYNm = Math.min(scene.board.maxYNm, scene.board.minYNm + (c.maxGy + 1) * cellNm);
      const cx =
        c.weight > 0
          ? Math.max(minXNm, Math.min(maxXNm, Math.round(c.sumX / c.weight)))
          : Math.round((minXNm + maxXNm) * 0.5);
      const cy =
        c.weight > 0
          ? Math.max(minYNm, Math.min(maxYNm, Math.round(c.sumY / c.weight)))
          : Math.round((minYNm + maxYNm) * 0.5);
      return {
        layer: c.layer,
        boundsNm: { minXNm, minYNm, maxXNm, maxYNm },
        peakHistory: Math.min(255, Math.max(1, Math.round(c.peakScore * 8))),
        totalHistory: Math.max(1, Math.round(c.totalScore * 8)),
        peakOverflow: Math.max(1, c.peakPending),
        totalOverflow: Math.max(1, c.totalPending),
        cellCount: c.cellCount,
        centroidNm: { xNm: cx, yNm: cy },
      };
    })
    .sort(
      (a, b) =>
        b.peakHistory - a.peakHistory ||
        b.peakOverflow - a.peakOverflow ||
        b.totalHistory - a.totalHistory ||
        a.layer - b.layer,
    )
    .slice(0, 6);
}

function collectDegradedReworkRefs(
  scene: Scene,
  pendingConns: ReadonlyArray<Route3DConnectionInput>,
  hotspots: readonly CongestionHotspot[],
  padSealingCandidates: ReadonlyArray<PadSealingCandidate>,
  lockedKeySet: Set<string>,
): string[] {
  const partByKey = new Map<string, Body>();
  for (const p of scene.parts) {
    if (!isRoutableElectricalPart(scene, p)) continue;
    partByKey.set(normalizeRefKey(p.ref), p);
  }
  const refs = new Set<string>();
  const addIfMoveable = (ref: string) => {
    const p = partByKey.get(normalizeRefKey(ref));
    if (!p || p.fixed || lockedKeySet.has(normalizeRefKey(p.ref))) return;
    refs.add(p.ref);
  };

  for (const cand of padSealingCandidates) {
    for (const nb of cand.nearby_parts) addIfMoveable(nb);
    addIfMoveable(cand.ref);
  }
  for (const r of collectRefsNearUnresolvedAndHotspots(scene, pendingConns, hotspots, lockedKeySet)) {
    addIfMoveable(r);
  }
  if (refs.size === 0) {
    for (const c of pendingConns) {
      for (const p of partByKey.values()) {
        if (p.fixed || lockedKeySet.has(normalizeRefKey(p.ref))) continue;
        if (
          boxesOverlap(p.bounds, c.fromBounds, 500_000) ||
          boxesOverlap(p.bounds, c.toBounds, 500_000)
        ) {
          refs.add(p.ref);
        }
      }
    }
  }
  return [...refs].slice(0, 16);
}

function buildDegradedNudgeProposals(
  scene: Scene,
  hotspots: readonly CongestionHotspot[],
  padSealingCandidates: ReadonlyArray<PadSealingCandidate>,
  lockedKeySet: Set<string>,
): RegionReworkResult['nudgeProposalsMm'] {
  const out: RegionReworkResult['nudgeProposalsMm'] = [];
  const seen = new Set<string>();
  const partByKey = new Map<string, Body>();
  for (const p of scene.parts) {
    if (!isRoutableElectricalPart(scene, p)) continue;
    partByKey.set(normalizeRefKey(p.ref), p);
  }
  const nudgeMm = 0.5;

  for (const cand of padSealingCandidates) {
    for (const nbRef of cand.nearby_parts) {
      const k = normalizeRefKey(nbRef);
      if (seen.has(k)) continue;
      const nb = partByKey.get(k);
      if (!nb || nb.fixed || lockedKeySet.has(k) || nb.pins.length > 3) continue;
      const vx = nb.xNm - mmToNm(cand.x_mm);
      const vy = nb.yNm - mmToNm(cand.y_mm);
      const dxMm = Math.abs(vx) >= Math.abs(vy) ? (vx >= 0 ? nudgeMm : -nudgeMm) : 0;
      const dyMm = Math.abs(vy) > Math.abs(vx) ? (vy >= 0 ? nudgeMm : -nudgeMm) : 0;
      seen.add(k);
      out.push({
        ref: nb.ref,
        dx_mm: dxMm,
        dy_mm: dyMm,
        reason: `靠近封堵焊盘 ${cand.ref}.${cand.pin} (${cand.net})，建议微推让出逃逸通道`,
      });
      if (out.length >= 6) return out;
    }
  }

  for (const hs of hotspots) {
    for (const p of partByKey.values()) {
      const k = normalizeRefKey(p.ref);
      if (seen.has(k) || p.fixed || lockedKeySet.has(k) || p.pins.length >= 8) continue;
      if (p.layer !== hs.layer && !hasThroughHolePin(p)) continue;
      if (!boxesOverlap(p.bounds, hs.boundsNm, 600_000)) continue;
      const vx = p.xNm - hs.centroidNm.xNm;
      const vy = p.yNm - hs.centroidNm.yNm;
      const dxMm = Math.abs(vx) >= Math.abs(vy) ? (vx >= 0 ? nudgeMm : -nudgeMm) : 0;
      const dyMm = Math.abs(vy) > Math.abs(vx) ? (vy >= 0 ? nudgeMm : -nudgeMm) : 0;
      seen.add(k);
      out.push({
        ref: p.ref,
        dx_mm: dxMm,
        dy_mm: dyMm,
        reason: `位于 Layer ${hs.layer} 待连飞线拥堵热区（peak=${hs.peakHistory}），建议疏散`,
      });
      if (out.length >= 6) return out;
    }
  }
  return out;
}

export async function runCongestionProbeOnScene(
  scene: Scene,
  params: Record<string, unknown>,
  opts: {
    workspaceDir?: string;
    lockedRefs: ReadonlyArray<string>;
    /** Optional test/override runner replacing `buildRoute3DPatchFromScene`. */
    probeRunner?: typeof buildRoute3DPatchFromScene;
  },
): Promise<CongestionProbeResult> {
  const t0 = Date.now();
  const lockedKeySet = new Set(opts.lockedRefs.map(normalizeRefKey).filter(Boolean));
  const constraints = opts.workspaceDir ? readPcbConstraints(opts.workspaceDir) : null;
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
    : undefined;
  const effectiveLayers = resolveDefaultRoutingLayers(scene, {
    ...(explicitLayers?.length ? { requestedLayers: explicitLayers } : {}),
  });
  const effectiveRules = resolveEffectiveDesignRules(scene, constraints, opts.workspaceDir);
  assertCallerRoutingParamsRespectRules(
    {
      track_width_mm: params.track_width_mm,
      clearance_mm: params.clearance_mm,
      via_hole_mm: params.via_hole_mm,
      via_diameter_mm: params.via_diameter_mm,
      allow_rule_under_editor: params.allow_rule_under_editor,
    },
    effectiveRules,
  );
  const trackWidthMm = Math.max(
    effectiveRules.minTrackWidthMm,
    Math.min(5, finiteOr(params.track_width_mm, effectiveRules.defaultTrackWidthMm)),
  );
  const clearanceMm = Math.max(
    effectiveRules.minClearanceMm,
    Math.min(2, finiteOr(params.clearance_mm, effectiveRules.defaultClearanceMm)),
  );

  let probeNets: string[] = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (probeNets.length === 0) {
    const padCountByNet = new Map<string, number>();
    for (const p of scene.parts) {
      if (!isRoutableElectricalPart(scene, p)) continue;
      for (const pin of p.pins) {
        const n = (pin.net ?? '').trim();
        if (!n || isGndNetName(n)) continue;
        padCountByNet.set(n, (padCountByNet.get(n) ?? 0) + 1);
      }
    }
    probeNets = [...padCountByNet.entries()]
      .filter(([, cnt]) => cnt >= 2)
      .map(([n]) => n);
  }

  if (probeNets.length === 0) {
    return {
      ok: true,
      degraded: false,
      probeMode: true,
      rescueState: 'verified_clean',
      totalNetsProbed: 0,
      totalConnections: 0,
      routedConnections: 0,
      unresolvedCount: 0,
      unresolvedNets: [],
      unresolved: [],
      hotspotsMm: [],
      padSealingCandidates: [],
      nudgeProposalsMm: [],
      recommendedReworkRefs: [],
      recommendation: '板上无可探测的非地多焊盘网络。',
      durationMs: Date.now() - t0,
    };
  }

  const plan = planIncrementalNetConnections(scene, probeNets, {
    effectiveLayers,
    constraints,
    defaultWidthMm: trackWidthMm,
    defaultClearanceMm: clearanceMm,
    usePowerSmartDefault: true,
    incremental: params.incremental !== false,
  });
  const totalConnections = plan.connections.length;
  if (totalConnections === 0) {
    return {
      ok: true,
      degraded: false,
      probeMode: true,
      rescueState: 'verified_clean',
      totalNetsProbed: probeNets.length,
      totalConnections: 0,
      routedConnections: 0,
      unresolvedCount: 0,
      unresolvedNets: [],
      unresolved: [],
      hotspotsMm: [],
      padSealingCandidates: [],
      nudgeProposalsMm: [],
      recommendedReworkRefs: [],
      recommendation: '全部待探测非地网络已连通，0 拥堵热点。',
      durationMs: Date.now() - t0,
    };
  }

  const probeTimeoutMs = Math.max(50, Math.min(60_000, finiteOr(params.timeout_ms, 20_000)));
  const maxRounds = Math.max(1, Math.min(4, Math.round(finiteOr(params.max_rounds, 4))));
  const runner = opts.probeRunner ?? buildRoute3DPatchFromScene;

  let dryRes: Awaited<ReturnType<typeof buildRoute3DPatchFromScene>>;
  try {
    dryRes = await runner(
      scene,
      {
        ...params,
        nets: probeNets,
        probe_mode: true,
        skip_fallback_retries: true,
        max_rounds: maxRounds,
        corner_style: 'none',
        timeout_ms: probeTimeoutMs,
      },
      opts.workspaceDir,
    );
  } catch (err) {
    // Graceful timeout/error degradation: NEVER throw back to `pcb_floorplan`!
    // Emit actionable pending-ratline cluster hotspots, pad-sealing candidates, and rework refs.
    const rawReason = err instanceof Error ? err.message : String(err);
    const isTimeout = /time[ -]?out|timed out|超时/i.test(rawReason);
    const degradedReason = isTimeout ? `probe_timeout: ${rawReason}` : `probe_error: ${rawReason}`;
    const padSealingCandidates = detectPadSealingCandidates(scene, plan.connections, lockedKeySet);
    const fallbackHotspots = buildRatlineClusterHotspots(scene, plan.connections, padSealingCandidates);
    const recommendedReworkRefs = collectDegradedReworkRefs(
      scene,
      plan.connections,
      fallbackHotspots,
      padSealingCandidates,
      lockedKeySet,
    );
    const nudgeProposalsMm = buildDegradedNudgeProposals(
      scene,
      fallbackHotspots,
      padSealingCandidates,
      lockedKeySet,
    );
    const unresolvedNets = [...new Set(plan.connections.map((c) => c.net))];
    const topBlockingNets = [
      ...new Set(padSealingCandidates.flatMap((c) => c.blocking_nets)),
    ].slice(0, 6);
    const unresolved = plan.connections.slice(0, 40).map((c) => ({
      id: c.id,
      net: c.net,
      reason: isTimeout
        ? '[ProbeTimeoutDegraded] 底层 3D 试跑达到时间预算，已降级为待连飞线聚类与焊盘封堵几何分析'
        : '[ProbeErrorDegraded] 底层 3D 试跑不可用，已降级为待连飞线聚类与焊盘封堵几何分析',
    }));
    const icStreetAudit = auditSceneIcStreetDensity(scene);
    const rescueState: PlacementRescueState =
      icStreetAudit.shouldRelaxLayout
        ? 'escalate_floorplan'
        : recommendedReworkRefs.length > 0
          ? totalConnections >= 24 && padSealingCandidates.length >= 4
            ? 'escalate_floorplan'
            : 'suggest_part_nudge'
          : 'deferred_insufficient_evidence';
    const blockingPart = topBlockingNets.length
      ? `疑似挡路已布网络：[${topBlockingNets.join(', ')}]（可先调 route.joint_reroute）；`
      : '';
    const reworkPart = icStreetAudit.shouldRelaxLayout && icStreetAudit.warning
      ? `${icStreetAudit.warning}`
      : recommendedReworkRefs.length
        ? `建议直接调 place.rework_region（或派 pcb_layout 原地返工）疏散热区器件：[${recommendedReworkRefs.join(', ')}]。`
        : '建议缩小 target_nets 分批布线或检查锁定器件周边走廊。';
    return {
      ok: true,
      degraded: true,
      degraded_reason: degradedReason,
      probeMode: true,
      rescueState,
      totalNetsProbed: probeNets.length,
      totalConnections,
      routedConnections: 0,
      unresolvedCount: totalConnections,
      unresolvedNets,
      unresolved,
      hotspotsMm: buildHotspotSummaries(fallbackHotspots),
      padSealingCandidates,
      ...(icStreetAudit.shouldRelaxLayout || icStreetAudit.tightStreetCount > 0 ? { icStreetAudit } : {}),
      nudgeProposalsMm,
      recommendedReworkRefs,
      recommendation: `3D 拥堵试跑已优雅降级（${isTimeout ? '命中时间预算' : '底层异常'}），基于 ${totalConnections} 条待连飞线聚类定位 ${fallbackHotspots.length} 处热点与 ${padSealingCandidates.length} 个封堵焊盘候选。${blockingPart}${reworkPart}`,
      durationMs: Date.now() - t0,
    };
  }

  const unresolvedOut: Route3DUnresolvedOutput[] = dryRes.unresolved.map((u) => ({
    connId: u.id,
    net: u.net,
    reason: u.reason,
  }));
  const unresolvedIdSet = new Set(dryRes.unresolved.map((u) => u.id));
  const unresolvedConns = plan.connections.filter((c) => unresolvedIdSet.has(c.id));
  const padSealingCandidates =
    unresolvedConns.length > 0
      ? detectPadSealingCandidates(scene, unresolvedConns, lockedKeySet)
      : [];
  const rawHotspots = dryRes.congestionV2 ? extractCongestionHotspots(dryRes.congestionV2) : [];
  const hotspots =
    rawHotspots.length > 0
      ? rawHotspots
      : unresolvedConns.length > 0
        ? buildRatlineClusterHotspots(scene, unresolvedConns, padSealingCandidates)
        : [];
  const rescue = evaluatePlacementRescueGate({
    totalConnections,
    unresolved: unresolvedOut,
    congestionV2: dryRes.congestionV2,
    parts: sceneToRescueParts(scene, lockedKeySet),
  });
  const icStreetAudit = auditSceneIcStreetDensity(scene);
  const effectiveRescueState: PlacementRescueState =
    dryRes.unresolved.length > 0 && icStreetAudit.shouldRelaxLayout
      ? 'escalate_floorplan'
      : rescue.state;
  const recommendedReworkRefs =
    unresolvedConns.length > 0
      ? collectDegradedReworkRefs(scene, unresolvedConns, hotspots, padSealingCandidates, lockedKeySet)
      : [];
  const unresolvedNets = [...new Set(dryRes.unresolved.map((u) => u.net))];

  return {
    ok: true,
    degraded: false,
    probeMode: true,
    rescueState: effectiveRescueState,
    totalNetsProbed: probeNets.length,
    totalConnections,
    routedConnections: Math.max(0, totalConnections - dryRes.unresolved.length),
    unresolvedCount: dryRes.unresolved.length,
    unresolvedNets,
    unresolved: dryRes.unresolved,
    hotspotsMm: buildHotspotSummaries(hotspots),
    padSealingCandidates,
    ...(icStreetAudit.shouldRelaxLayout || icStreetAudit.tightStreetCount > 0 ? { icStreetAudit } : {}),
    nudgeProposalsMm: buildNudgeSummaries(rescue.nudgeProposals),
    recommendedReworkRefs,
    recommendation:
      dryRes.unresolved.length === 0
        ? icStreetAudit.shouldRelaxLayout && icStreetAudit.warning
          ? `内存试跑暂通（${totalConnections}/${totalConnections} 边），但发现布局偏密风险：${icStreetAudit.warning}`
          : `内存试跑全通（${totalConnections}/${totalConnections} 边，0 死点），可直接联合落盘布线！`
        : icStreetAudit.shouldRelaxLayout && icStreetAudit.warning
          ? `内存试跑发现 ${dryRes.unresolved.length}/${totalConnections} 处未通（网络：${unresolvedNets.slice(0, 6).join(', ')}），且${icStreetAudit.warning}`
          : `内存试跑发现 ${dryRes.unresolved.length}/${totalConnections} 处未通（网络：${unresolvedNets.slice(0, 6).join(', ')}），建议趁实板尚未落线前直接调 place.rework_region（或派 pcb_layout 原地返工）疏散热区器件：[${recommendedReworkRefs.join(', ')}]。`,
    durationMs: Date.now() - t0,
  };
}
