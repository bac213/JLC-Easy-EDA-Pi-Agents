/**
 * QiMeng-TheoremV Mandatory Inline Local Differential Fast-Filter (`localDifftest.ts`).
 *
 * Implements `Propose -> Fast Difftest -> Counterexample Triage` strictly in memory (<100ms)
 * BEFORE any `PcbPatch` commits to the live EasyEDA Pro canvas:
 * - D1 (New Shorts Delta): Rejects newly introduced cross-net contact (`gapMm <= 0.001`) or
 *   copper clearance violations not already present in `sceneBefore`.
 * - D2 (Self-Sealing & Pad Escape Regression): Catches the live `[2179]` failure mode where
 *   newly routed net(s) (e.g. `I2C_SDA`) pass DRC on their own yet seal the escape corridor of
 *   an unresolved net (e.g. `NFC_ANT` / `NFC_AC0`). Cross-checks BOTH `bottleneckDiagnostics`
 *   AND direct before/after `BoardObstacleIndex.checkPadEscape` on unrouted non-GND pads inside
 *   `affectedBbox + 3mm`.
 * - D3 (Protected Nets / Coil Guard): Hard-blocks deletion or foreign copper intrusion against
 *   `protectedNets` and `protectedPrimitiveIds` (e.g. planar NFC coils).
 */
import type { PcbConstraints } from '@eda-pi/protocol';
import { isGndNetName, resolveNetRoutingRule } from './localStageService.js';
import { BoardObstacleIndex, type ObstacleHit, type PartPocket } from './obstacleIndex.js';
import type { BoundsNm } from './padBounds.js';
import {
  aabbToObbMm,
  computeMovedPartBoundsNm,
  normalizeAngleDeg,
  normalizeRefKey,
  type ObbMm,
  type PcbPartMoveOp,
  type PcbPatch,
} from './pcbPatch.js';
import { computePartRelativeTransform, transformPartOffset } from './pose.js';
import { transformBodyToPose } from './regionRework.js';
import type { Body, Pin, Scene, ScenePour, SceneTrack, SceneVia } from './scene.js';

// ---------------------------------------------------------------------------
// Public Contract Types
// ---------------------------------------------------------------------------

export interface LocalDifftestInput {
  scene: Scene;
  patch: PcbPatch;
  constraints?: PcbConstraints | null;
  protectedNets?: ReadonlyArray<string>;
  protectedPrimitiveIds?: ReadonlyArray<string>;
  unresolvedNets?: ReadonlyArray<{ net: string; reason?: string }>;
  bottleneckDiagnostics?: ReadonlyArray<{
    net: string;
    status?: string;
    widest_clearance_mm?: number;
    required_clearance_mm?: number;
    blockers?: ReadonlyArray<{
      kind?: string;
      label?: string;
      net?: string;
      layer?: number;
      xMm?: number;
      yMm?: number;
      clearanceMm?: number;
    }>;
  }>;
  netWidthsMm?: Record<string, number>;
  netClearancesMm?: Record<string, number>;
  defaultClearanceMm?: number;
  /** When true (e.g. `route.qfn_escape`), downgrade D2 self-sealing hits to `d2Warnings` while keeping D1/D3 hard blocks. */
  skipD2HardBlock?: boolean;
  /** When false (single-layer or `allow_vias=false`), never downgrade D2 based on multi-layer via-pocket escape. */
  allowViaEscape?: boolean;
}

export interface SinglePartRotateCandidate {
  angleDeg: number;
  ratlineBeforeMm: number;
  ratlineAfterMm: number;
  crossingsBefore: number;
  crossingsAfter: number;
  gndInPourAfter: boolean;
  improvementPct: number;
  reason: string;
}

export interface SinglePartEscapeHint {
  ref: string;
  xMm: number;
  yMm: number;
  rotationDeg: number;
  layer: number;
  wMm: number;
  hMm: number;
  nets: string[];
  nearUnresolvedNets: string[];
  distToHotspotMm: number;
  corridorFreedMm: number;
  recommendedAction: 'rotate' | 'relocate';
  rotateCandidate?: SinglePartRotateCandidate;
  pockets: PartPocket[];
  summary: string;
}

export interface ComputeSinglePartEscapeHintsOptions {
  constraints?: PcbConstraints | null;
  lockedRefs?: Iterable<string>;
  protectedNets?: Iterable<string>;
  protectedPrimitiveIds?: Iterable<string>;
  refs?: ReadonlyArray<string>;
  unresolvedNets?: ReadonlyArray<string | { net: string; reason?: string }>;
  hotspots?: ReadonlyArray<{ xMm: number; yMm: number; net?: string }>;
  hotspotRadiusMm?: number;
  pocketRadiusMm?: number;
  pocketStrideMm?: number;
  limit?: number;
  obstacleIndex?: BoardObstacleIndex;
}

export interface LocalDifftestResult {
  ok: boolean;
  durationMs: number;
  d1NewShorts: Array<{
    netA: string;
    netB: string;
    layer: number;
    xMm: number;
    yMm: number;
    gapMm: number;
    reason: string;
  }>;
  d2SelfSealing: Array<{
    offendingNet: string;
    sealedNet: string;
    padKey?: string;
    clearanceBeforeMm: number;
    clearanceAfterMm: number;
    requiredMm: number;
    reason: string;
  }>;
  d2Warnings?: Array<{
    offendingNet: string;
    sealedNet: string;
    padKey?: string;
    clearanceBeforeMm: number;
    clearanceAfterMm: number;
    requiredMm: number;
    reason: string;
  }>;
  d3ProtectedViolations: Array<{
    kind: 'delete_track' | 'delete_via' | 'copper_intrusion';
    id?: string;
    net: string;
    reason: string;
  }>;
  offendingNewNets: string[];
  triageCategory:
    | 'pass'
    | 'new_short'
    | 'self_sealing_order'
    | 'fine_pitch_blocked_anchor'
    | 'layout_deadlock'
    | 'protected_violation';
  recommendedAction: string;
  summary: string;
  singlePartEscapeHints?: SinglePartEscapeHint[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const EPS = 1e-4;
const SHORT_CONTACT_EPS_MM = 0.001;
const AFFECTED_BBOX_MARGIN_MM = 3.0;
const FINE_PITCH_THRESHOLD_MM = 0.65;

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function r4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function normNet(net?: string | null): string {
  return String(net ?? '').trim().toUpperCase();
}

function polygonBoundsMmToNm(poly: ReadonlyArray<[number, number]>): BoundsNm {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [x, y] of poly) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) {
    return { minXNm: 0, minYNm: 0, maxXNm: 0, maxYNm: 0 };
  }
  return {
    minXNm: Math.round(minX * 1e6),
    minYNm: Math.round(minY * 1e6),
    maxXNm: Math.round(maxX * 1e6),
    maxYNm: Math.round(maxY * 1e6),
  };
}

function extractNetFromBlockerLabel(label?: string): string {
  if (!label) return '';
  const m = label.match(/\(([^(),\s]+)(?:[,)]|$)/);
  return m ? m[1].trim() : '';
}

function pointToSegDistMm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function segsTouchMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  tolMm: number,
): boolean {
  if (
    Math.max(ax, bx) + tolMm < Math.min(cx, dx) ||
    Math.max(cx, dx) + tolMm < Math.min(ax, bx) ||
    Math.max(ay, by) + tolMm < Math.min(cy, dy) ||
    Math.max(cy, dy) + tolMm < Math.min(ay, by)
  ) {
    return false;
  }
  // Endpoint-to-segment checks or segment intersection
  if (
    pointToSegDistMm(ax, ay, cx, cy, dx, dy) <= tolMm ||
    pointToSegDistMm(bx, by, cx, cy, dx, dy) <= tolMm ||
    pointToSegDistMm(cx, cy, ax, ay, bx, by) <= tolMm ||
    pointToSegDistMm(dx, dy, ax, ay, bx, by) <= tolMm
  ) {
    return true;
  }
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-12) return false;
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

function segTouchesPadMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  halfW: number,
  pin: Pin,
  tolMm = 0.05,
): boolean {
  const minX = pin.bounds.minXNm / 1e6 - halfW - tolMm;
  const minY = pin.bounds.minYNm / 1e6 - halfW - tolMm;
  const maxX = pin.bounds.maxXNm / 1e6 + halfW + tolMm;
  const maxY = pin.bounds.maxYNm / 1e6 + halfW + tolMm;
  if (
    Math.max(ax, bx) < minX ||
    Math.min(ax, bx) > maxX ||
    Math.max(ay, by) < minY ||
    Math.min(ay, by) > maxY
  ) {
    return false;
  }
  const cx = pin.xNm / 1e6;
  const cy = pin.yNm / 1e6;
  const hw = (pin.bounds.maxXNm - pin.bounds.minXNm) / 2e6 + halfW + tolMm;
  const hh = (pin.bounds.maxYNm - pin.bounds.minYNm) / 2e6 + halfW + tolMm;
  // Endpoint inside expanded box
  if (
    (Math.abs(ax - cx) <= hw && Math.abs(ay - cy) <= hh) ||
    (Math.abs(bx - cx) <= hw && Math.abs(by - cy) <= hh)
  ) {
    return true;
  }
  return pointToSegDistMm(cx, cy, ax, ay, bx, by) <= Math.hypot(hw, hh);
}

/**
 * Determine which nets in `targetNetSet` still have disconnected pads in `scene`
 * using a fast in-memory Union-Find over pads, tracks, and vias.
 */
function findUnroutedPadKeysInScene(
  scene: Scene,
  candidateNetsUpper: ReadonlySet<string>,
): Set<string> {
  const unroutedPadKeys = new Set<string>();
  if (candidateNetsUpper.size === 0) return unroutedPadKeys;

  const padsByNet = new Map<string, Array<{ key: string; pin: Pin }>>();
  for (const part of scene.parts ?? []) {
    const inBoard =
      part.bounds.maxXNm > scene.board.minXNm &&
      part.bounds.minXNm < scene.board.maxXNm &&
      part.bounds.maxYNm > scene.board.minYNm &&
      part.bounds.minYNm < scene.board.maxYNm;
    if (part.addIntoBom === false && (part.pins.length === 0 || !inBoard)) continue;
    for (const pin of part.pins) {
      const nu = normNet(pin.net);
      if (!nu || !candidateNetsUpper.has(nu)) continue;
      let list = padsByNet.get(nu);
      if (!list) {
        list = [];
        padsByNet.set(nu, list);
      }
      list.push({ key: `${part.ref}.${pin.number}`, pin });
    }
  }

  const tracksByNet = new Map<string, SceneTrack[]>();
  for (const tr of scene.tracks ?? []) {
    const nu = normNet(tr.net);
    if (!nu || !candidateNetsUpper.has(nu)) continue;
    let list = tracksByNet.get(nu);
    if (!list) {
      list = [];
      tracksByNet.set(nu, list);
    }
    list.push(tr);
  }

  const viasByNet = new Map<string, Array<{ x: number; y: number; r: number }>>();
  const seenViaIds = new Set<string>();
  for (const v of scene.vias ?? []) {
    const nu = normNet(v.net);
    if (!nu || !candidateNetsUpper.has(nu)) continue;
    seenViaIds.add(v.id);
    let list = viasByNet.get(nu);
    if (!list) {
      list = [];
      viasByNet.set(nu, list);
    }
    list.push({ x: v.xNm / 1e6, y: v.yNm / 1e6, r: Math.max(0.1, v.diameterNm / 2e6) });
  }
  for (const o of scene.obstacles ?? []) {
    if (o.type !== 'Via' || seenViaIds.has(o.id)) continue;
    const nu = normNet(o.net);
    if (!nu || !candidateNetsUpper.has(nu)) continue;
    let list = viasByNet.get(nu);
    if (!list) {
      list = [];
      viasByNet.set(nu, list);
    }
    list.push({
      x: (o.bounds.minXNm + o.bounds.maxXNm) / 2e6,
      y: (o.bounds.minYNm + o.bounds.maxYNm) / 2e6,
      r: Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) / 2e6,
    });
  }

  for (const [nu, pads] of padsByNet.entries()) {
    if (pads.length < 2) continue;
    const trs = tracksByNet.get(nu) ?? [];
    const vias = viasByNet.get(nu) ?? [];
    if (trs.length === 0 && vias.length === 0) {
      for (const p of pads) unroutedPadKeys.add(p.key);
      continue;
    }

    const nP = pads.length;
    const nT = trs.length;
    const nV = vias.length;
    const total = nP + nT + nV;
    const parent = new Int32Array(total);
    for (let i = 0; i < total; i++) parent[i] = i;
    const find = (a: number): number => {
      while (parent[a] !== a) {
        parent[a] = parent[parent[a]];
        a = parent[a];
      }
      return a;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };

    const trGeom = trs.map((tr) => ({
      layer: tr.layer,
      ax: tr.a.xNm / 1e6,
      ay: tr.a.yNm / 1e6,
      bx: tr.b.xNm / 1e6,
      by: tr.b.yNm / 1e6,
      hw: tr.widthNm / 2e6,
    }));

    // Pad <-> Track
    for (let pi = 0; pi < nP; pi++) {
      const pin = pads[pi].pin;
      const isThru = pin.layer === 12 || pin.layer === 3 || (pin.layer !== 1 && pin.layer !== 2);
      for (let ti = 0; ti < nT; ti++) {
        const g = trGeom[ti];
        if (!isThru && pin.layer !== g.layer) continue;
        if (segTouchesPadMm(g.ax, g.ay, g.bx, g.by, g.hw, pin, 0.06)) {
          unite(pi, nP + ti);
        }
      }
      // Pad <-> Via
      for (let vi = 0; vi < nV; vi++) {
        const v = vias[vi];
        if (segTouchesPadMm(v.x, v.y, v.x, v.y, v.r, pin, 0.06)) {
          unite(pi, nP + nT + vi);
        }
      }
    }

    // Track <-> Track (same layer)
    for (let i = 0; i < nT; i++) {
      const a = trGeom[i];
      for (let j = i + 1; j < nT; j++) {
        const b = trGeom[j];
        if (a.layer !== b.layer) continue;
        if (segsTouchMm(a.ax, a.ay, a.bx, a.by, b.ax, b.ay, b.bx, b.by, a.hw + b.hw + 0.04)) {
          unite(nP + i, nP + j);
        }
      }
      // Track <-> Via
      for (let vi = 0; vi < nV; vi++) {
        const v = vias[vi];
        if (pointToSegDistMm(v.x, v.y, a.ax, a.ay, a.bx, a.by) <= a.hw + v.r + 0.06) {
          unite(nP + i, nP + nT + vi);
        }
      }
    }

    // Check if all pads belong to a single connected component
    const root0 = find(0);
    let allConnected = true;
    for (let pi = 1; pi < nP; pi++) {
      if (find(pi) !== root0) {
        allConnected = false;
        break;
      }
    }
    if (!allConnected) {
      for (const p of pads) unroutedPadKeys.add(p.key);
    }
  }

  return unroutedPadKeys;
}

function isFinePitchPart(part: Body): boolean {
  if (part.pins.length < 4) return false;
  let minDist = Infinity;
  for (let i = 0; i < part.pins.length; i++) {
    const a = part.pins[i];
    for (let j = i + 1; j < part.pins.length; j++) {
      const b = part.pins[j];
      const d = Math.hypot((a.xNm - b.xNm) / 1e6, (a.yNm - b.yNm) / 1e6);
      if (d > 0.05 && d < minDist) minDist = d;
    }
  }
  return minDist <= FINE_PITCH_THRESHOLD_MM + 1e-3;
}

// ---------------------------------------------------------------------------
// 1. Pure In-Memory Scene Patch Application
// ---------------------------------------------------------------------------

// A previous in-memory batch may already have __dt_* IDs.
// Generation and self-hit suppression must use the same collision-free sequence.
function copperIds(scene: Scene) {
  const used=new Set<string>();
  for (const rows of [scene.tracks,scene.vias,scene.obstacles]) {
    for (const item of rows??[]) if (item.id?.startsWith('__dt_')) used.add(item.id);
  }
  let track=0,via=0;
  return {
    track:()=>{while (used.has('__dt_tr_'+(++track))) {} return '__dt_tr_'+track;},
    via:()=>{while (used.has('__dt_via_'+(++via))) {} return '__dt_via_'+via;},
  };
}

/**
 * Pure, non-mutating application of `PcbPatch` onto `Scene` in memory:
 * - Removes `deleteTrackIds`, `deleteViaIds`, `deletePourIds`, `deleteFillIds`, `deleteRegionIds`
 * - Applies `modifyVias`
 * - Transforms `moveParts` via `transformBodyToPose` (updating bounds, frame, pin coords/bounds, holes)
 * - Appends `addTracks`, `addVias`, `addFills`, `addRegions`, `addPours`
 */
export function applyPatchToSceneInMemory(scene: Scene, patch: PcbPatch): Scene {
  const delTrackIds = new Set((patch.deleteTrackIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const delViaIds = new Set((patch.deleteViaIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const delPourIds = new Set((patch.deletePourIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const delFillIds = new Set((patch.deleteFillIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));
  const delRegionIds = new Set((patch.deleteRegionIds ?? []).map((id) => String(id ?? '').trim()).filter(Boolean));

  // Move parts (exact dihedral transform updating pads & holes)
  const moveByRef = new Map<string, PcbPartMoveOp>();
  const moveById = new Map<string, PcbPartMoveOp>();
  for (const op of patch.moveParts ?? []) {
    if (!op) continue;
    const refK = normalizeRefKey(op.ref);
    if (refK) moveByRef.set(refK, op);
    if (op.id) moveById.set(op.id, op);
  }
  const nextParts: Body[] =
    moveByRef.size > 0 || moveById.size > 0
      ? scene.parts.map((part) => {
          const op = moveById.get(part.id) ?? moveByRef.get(normalizeRefKey(part.ref));
          return op ? transformBodyToPose(part, op) : part;
        })
      : scene.parts.slice();

  // Tracks: filter deleted + append added segments
  const nextTracks: SceneTrack[] = (scene.tracks ?? []).filter((tr) => !delTrackIds.has(tr.id));
  const ids=copperIds(scene);
  for (const tr of patch.addTracks ?? []) {
    if (!tr || !Array.isArray(tr.pointsMm) || tr.pointsMm.length < 2) continue;
    const widthNm = Math.max(50_000, Math.round(tr.widthMm * 1e6));
    for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
      const p0 = tr.pointsMm[i];
      const p1 = tr.pointsMm[i + 1];
      if (!p0 || !p1) continue;
      const axNm = Math.round(p0[0] * 1e6);
      const ayNm = Math.round(p0[1] * 1e6);
      const bxNm = Math.round(p1[0] * 1e6);
      const byNm = Math.round(p1[1] * 1e6);
      if (axNm === bxNm && ayNm === byNm) continue;
      nextTracks.push({
        id: ids.track(),
        net: tr.net,
        layer: tr.layer,
        widthNm,
        a: { xNm: axNm, yNm: ayNm },
        b: { xNm: bxNm, yNm: byNm },
      });
    }
  }

  // Vias: filter deleted + apply modifyVias + append added vias
  const modViaMap = new Map(
    (patch.modifyVias ?? []).filter((m) => m && m.id).map((m) => [m.id, m]),
  );
  const nextVias: SceneVia[] = (scene.vias ?? [])
    .filter((v) => !delViaIds.has(v.id))
    .map((v) => {
      const mod = modViaMap.get(v.id);
      if (!mod) return v;
      return {
        ...v,
        holeNm: Math.round(mod.holeMm * 1e6),
        diameterNm: Math.round(mod.diameterMm * 1e6),
        ...(mod.net !== undefined ? { net: mod.net } : {}),
      };
    });

  const addedViaObstacles: Scene['obstacles'] = [];
  for (const v of patch.addVias ?? []) {
    if (!v || !Number.isFinite(v.xMm) || !Number.isFinite(v.yMm)) continue;
    const id = ids.via();
    const xNm = Math.round(v.xMm * 1e6);
    const yNm = Math.round(v.yMm * 1e6);
    const holeNm = Math.max(100_000, Math.round(v.holeMm * 1e6));
    const diameterNm = Math.max(holeNm + 50_000, Math.round(v.diameterMm * 1e6));
    const rNm = Math.round(diameterNm * 0.5);
    nextVias.push({
      id,
      net: v.net,
      xNm,
      yNm,
      holeNm,
      diameterNm,
    });
    addedViaObstacles.push({
      id,
      type: 'Via',
      net: v.net,
      layer: 12,
      bounds: { minXNm: xNm - rNm, minYNm: yNm - rNm, maxXNm: xNm + rNm, maxYNm: yNm + rNm },
    });
  }

  // Obstacles: filter deleted + update modified vias + append added vias, fills, regions, pours
  const nextObstacles: Scene['obstacles'] = (scene.obstacles ?? [])
    .filter((o) => {
      if (delTrackIds.has(o.id)) return false;
      if (delViaIds.has(o.id)) return false;
      if (delPourIds.has(o.id)) return false;
      if (delFillIds.has(o.id)) return false;
      if (delRegionIds.has(o.id)) return false;
      return true;
    })
    .map((o) => {
      if (o.type !== 'Via') return o;
      const mod = modViaMap.get(o.id);
      if (!mod) return o;
      const cx = Math.round((o.bounds.minXNm + o.bounds.maxXNm) * 0.5);
      const cy = Math.round((o.bounds.minYNm + o.bounds.maxYNm) * 0.5);
      const rNm = Math.round(mod.diameterMm * 0.5e6);
      return {
        ...o,
        ...(mod.net !== undefined ? { net: mod.net } : {}),
        bounds: { minXNm: cx - rNm, minYNm: cy - rNm, maxXNm: cx + rNm, maxYNm: cy + rNm },
      };
    });

  nextObstacles.push(...addedViaObstacles);

  let fillSeq = 0;
  for (const f of patch.addFills ?? []) {
    if (!f || !Array.isArray(f.polygonMm) || f.polygonMm.length < 3) continue;
    const obs = {
      id: `__dt_fill_${++fillSeq}`,
      type: 'Fill',
      net: f.net ?? '',
      layer: f.layer,
      bounds: polygonBoundsMmToNm(f.polygonMm),
      polygonMm: f.polygonMm,
    };
    nextObstacles.push(obs);
  }

  let regSeq = 0;
  for (const r of patch.addRegions ?? []) {
    if (!r || !Array.isArray(r.polygonMm) || r.polygonMm.length < 3) continue;
    const obs = {
      id: `__dt_region_${++regSeq}`,
      type: 'Region',
      net: '',
      layer: r.layer,
      bounds: polygonBoundsMmToNm(r.polygonMm),
      ruleTypes: Array.isArray(r.ruleTypes) && r.ruleTypes.length > 0 ? r.ruleTypes : [6, 7, 8],
      regionName: r.regionName,
      polygonMm: r.polygonMm,
    };
    nextObstacles.push(obs);
  }

  // Pours
  const nextPours: ScenePour[] = (scene.pours ?? []).filter((p) => !delPourIds.has(p.id));
  let pourSeq = 0;
  for (const p of patch.addPours ?? []) {
    if (!p || !Array.isArray(p.polygonMm) || p.polygonMm.length < 3) continue;
    const id = `__dt_pour_${++pourSeq}`;
    const bounds = polygonBoundsMmToNm(p.polygonMm);
    nextPours.push({ id, net: p.net, layer: p.layer, bounds });
    nextObstacles.push({ id, type: 'Pour', net: p.net, layer: p.layer, bounds });
  }

  return {
    ...scene,
    parts: nextParts,
    obstacles: nextObstacles,
    tracks: nextTracks,
    vias: nextVias,
    ...(nextPours.length > 0 || scene.pours ? { pours: nextPours } : {}),
  };
}

// ---------------------------------------------------------------------------
// 2. Mandatory Inline Local Patch Difftest
// ---------------------------------------------------------------------------

export function runLocalPatchDifftest(input: LocalDifftestInput): LocalDifftestResult {
  const t0 = performance.now();
  const { scene, patch } = input;
  const defaultClr = Math.max(0.08, input.defaultClearanceMm ?? 0.15);

  // Merge protected nets & primitive IDs from direct inputs and optional constraints fields
  const protectedNetsSet = new Set<string>();
  const protectedIdsSet = new Set<string>();
  for (const n of input.protectedNets ?? []) {
    const u = normNet(n);
    if (u) protectedNetsSet.add(u);
  }
  for (const id of input.protectedPrimitiveIds ?? []) {
    const s = String(id ?? '').trim();
    if (s) protectedIdsSet.add(s);
  }
  const constraintsAny = input.constraints as
    | (PcbConstraints & {
        protected_nets?: ReadonlyArray<string | { net?: string }>;
        protected_primitive_ids?: ReadonlyArray<string>;
        protected_primitives?: ReadonlyArray<string>;
      })
    | null
    | undefined;
  if (constraintsAny) {
    for (const entry of constraintsAny.protected_nets ?? []) {
      const raw = typeof entry === 'string' ? entry : entry?.net;
      const u = normNet(raw);
      if (u) protectedNetsSet.add(u);
    }
    for (const id of constraintsAny.protected_primitive_ids ?? constraintsAny.protected_primitives ?? []) {
      const s = String(id ?? '').trim();
      if (s) protectedIdsSet.add(s);
    }
  }

  const getNetRule = (netName: string) =>
    resolveNetRoutingRule(netName, {
      constraints: input.constraints ?? undefined,
      overrideWidthsMm: input.netWidthsMm ?? undefined,
      overrideClearancesMm: input.netClearancesMm ?? undefined,
      defaultWidthMm: 0.15,
      defaultClearanceMm: defaultClr,
      usePowerSmartDefault: false,
    });

  const getNetClearance = (netName: string): number => getNetRule(netName).clearanceMm;
  const getNetWidth = (netName: string): number => getNetRule(netName).widthMm;

  const sceneAfter = applyPatchToSceneInMemory(scene, patch);
  const idxBefore = new BoardObstacleIndex(scene, {
    protectedNets: protectedNetsSet,
    protectedPrimitiveIds: protectedIdsSet,
  });
  const idxAfter = new BoardObstacleIndex(sceneAfter, {
    protectedNets: protectedNetsSet,
    protectedPrimitiveIds: protectedIdsSet,
  });

  const d1NewShorts: LocalDifftestResult['d1NewShorts'] = [];
  const d2SelfSealing: LocalDifftestResult['d2SelfSealing'] = [];
  const d2Warnings: NonNullable<LocalDifftestResult['d2Warnings']> = [];
  const activeCopperLayerIds = (sceneAfter.copperLayers ?? [])
    .map((l) => l.id)
    .filter((id) => id === 1 || id === 2 || (id >= 15 && id <= 44));
  const multiLayerViaEscapeAvailable =
    input.allowViaEscape !== false &&
    (activeCopperLayerIds.length >= 2 || activeCopperLayerIds.length === 0);
  const defaultViaRuleForD2 = resolveNetRoutingRule('', { constraints: input.constraints });

  const hasReachableViaEscapePocket = (
    pin: Pin,
    padKey: string,
    probeW: number,
    reqClr: number,
  ): boolean => {
    if (!multiLayerViaEscapeAvailable) return false;
    // Only applies to single-layer SMD pads; through-hole pads already probe all layers in checkPadEscape.
    if (pin.layer !== 1 && pin.layer !== 2) return false;
    const px = pin.xNm / 1e6;
    const py = pin.yNm / 1e6;
    const minX = pin.bounds.minXNm / 1e6;
    const maxX = pin.bounds.maxXNm / 1e6;
    const minY = pin.bounds.minYNm / 1e6;
    const maxY = pin.bounds.maxYNm / 1e6;
    const viaRule = resolveNetRoutingRule(pin.net, {
      constraints: input.constraints,
      defaultViaHoleMm: defaultViaRuleForD2.viaHoleMm,
      defaultViaDiameterMm: defaultViaRuleForD2.viaDiameterMm,
    });
    const viaDiam = Math.max(0.35, viaRule.viaDiameterMm);
    const viaHole = Math.max(0.15, Math.min(viaDiam - 0.1, viaRule.viaHoleMm));
    const R = 1.8;
    const pocketsRes = idxAfter.findViaPockets({
      bboxMm: [px - R, py - R, px + R, py + R],
      net: pin.net,
      diameterMm: viaDiam,
      holeMm: viaHole,
      clearanceMm: reqClr,
      nearMm: [px, py],
      strideMm: 0.2,
      limit: 16,
    });
    if (!pocketsRes.pockets.length) return false;
    const ignorePads = new Set<string>([padKey]);
    const sorted = [...pocketsRes.pockets].sort(
      (a, b) => Math.hypot(a.xMm - px, a.yMm - py) - Math.hypot(b.xMm - px, b.yMm - py),
    );
    for (const pkt of sorted) {
      if (Math.hypot(pkt.xMm - px, pkt.yMm - py) > R + 0.15) continue;
      // Never count an illegal via-in-pad landing on the same-net SMD pad itself!
      const overlapsOwnPad =
        pkt.xMm >= minX - viaHole * 0.5 - 0.04 &&
        pkt.xMm <= maxX + viaHole * 0.5 + 0.04 &&
        pkt.yMm >= minY - viaHole * 0.5 - 0.04 &&
        pkt.yMm <= maxY + viaHole * 0.5 + 0.04;
      if (overlapsOwnPad) continue;
      const stub = idxAfter.minSegmentClearance({
        layer: pin.layer,
        x1Mm: px,
        y1Mm: py,
        x2Mm: pkt.xMm,
        y2Mm: pkt.yMm,
        widthMm: probeW,
        net: pin.net,
        searchRadiusMm: R,
        ignorePadKeys: ignorePads,
      });
      if (stub.clearanceMm >= reqClr - EPS) {
        return true;
      }
    }
    return false;
  };
  const d3ProtectedViolations: LocalDifftestResult['d3ProtectedViolations'] = [];

  const d1Dedupe = new Set<string>();
  const addD1 = (entry: LocalDifftestResult['d1NewShorts'][number]) => {
    const key = `${normNet(entry.netA)}|${normNet(entry.netB)}|${entry.layer}|${Math.round(entry.xMm * 20)}|${Math.round(entry.yMm * 20)}`;
    if (d1Dedupe.has(key)) return;
    d1Dedupe.add(key);
    d1NewShorts.push(entry);
  };

  const d3Dedupe = new Set<string>();
  const addD3 = (entry: LocalDifftestResult['d3ProtectedViolations'][number]) => {
    const key = `${entry.kind}|${entry.id ?? ''}|${normNet(entry.net)}`;
    if (d3Dedupe.has(key)) return;
    d3Dedupe.add(key);
    d3ProtectedViolations.push(entry);
  };

  // -------------------------------------------------------------------------
  // Check D3: Protected Nets / Coil Deletion Guard
  // -------------------------------------------------------------------------
  const trackByIdBefore = new Map<string, { net: string }>();
  for (const tr of scene.tracks ?? []) trackByIdBefore.set(tr.id, { net: tr.net });
  for (const o of scene.obstacles ?? []) {
    if ((o.type === 'Line' || o.type === 'Track') && !trackByIdBefore.has(o.id)) {
      trackByIdBefore.set(o.id, { net: o.net });
    }
  }
  const viaByIdBefore = new Map<string, { net: string }>();
  for (const v of scene.vias ?? []) viaByIdBefore.set(v.id, { net: v.net });
  for (const o of scene.obstacles ?? []) {
    if (o.type === 'Via' && !viaByIdBefore.has(o.id)) {
      viaByIdBefore.set(o.id, { net: o.net });
    }
  }

  for (const id of patch.deleteTrackIds ?? []) {
    const cleanId = String(id ?? '').trim();
    if (!cleanId) continue;
    const orig = trackByIdBefore.get(cleanId);
    const origNet = orig?.net ?? '';
    if (idxBefore.isProtectedPrimitiveId(cleanId) || (origNet && idxBefore.isProtectedNet(origNet))) {
      addD3({
        kind: 'delete_track',
        id: cleanId,
        net: origNet || 'PROTECTED',
        reason: `禁止删除受保护铜线/线圈 (id=${cleanId}, net=${origNet || 'PROTECTED'})`,
      });
    }
  }

  for (const id of patch.deleteViaIds ?? []) {
    const cleanId = String(id ?? '').trim();
    if (!cleanId) continue;
    const orig = viaByIdBefore.get(cleanId);
    const origNet = orig?.net ?? '';
    if (idxBefore.isProtectedPrimitiveId(cleanId) || (origNet && idxBefore.isProtectedNet(origNet))) {
      addD3({
        kind: 'delete_via',
        id: cleanId,
        net: origNet || 'PROTECTED',
        reason: `禁止删除受保护过孔/线圈 (id=${cleanId}, net=${origNet || 'PROTECTED'})`,
      });
    }
  }

  for (const mv of patch.modifyVias ?? []) {
    const cleanId = String(mv?.id ?? '').trim();
    if (!cleanId) continue;
    const orig = viaByIdBefore.get(cleanId);
    const origNet = orig?.net ?? mv.net ?? '';
    if (idxBefore.isProtectedPrimitiveId(cleanId) || (origNet && idxBefore.isProtectedNet(origNet))) {
      addD3({
        kind: 'copper_intrusion',
        id: cleanId,
        net: origNet || 'PROTECTED',
        reason: `禁止修改受保护过孔 (id=${cleanId}, net=${origNet || 'PROTECTED'})`,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Check D1: New Shorts & Clearance Delta (added tracks, vias, moved pads)
  // -------------------------------------------------------------------------
  const recordHitForAddedCopper = (srcNet: string, layer: number, hit: ObstacleHit) => {
    if (hit.kind === 'protected') {
      addD3({
        kind: 'copper_intrusion',
        ...(hit.id ? { id: hit.id } : {}),
        net: hit.net || 'PROTECTED',
        reason: `新增铜皮(${srcNet || 'NC'})侵犯受保护网络/线圈(${hit.net || hit.id || 'PROTECTED'})，净距 ${hit.gapMm.toFixed(3)}mm < ${hit.requiredMm.toFixed(3)}mm`,
      });
      if (hit.gapMm <= SHORT_CONTACT_EPS_MM) {
        addD1({
          netA: srcNet || 'NC',
          netB: hit.net || 'PROTECTED',
          layer: hit.layer ?? layer,
          xMm: hit.xMm,
          yMm: hit.yMm,
          gapMm: hit.gapMm,
          reason: hit.reason,
        });
      }
      return;
    }

    if (hit.kind === 'pad' || hit.kind === 'track' || hit.kind === 'via') {
      addD1({
        netA: srcNet || 'NC',
        netB: hit.net || (hit.ref ? `${hit.ref}.${hit.pin ?? ''}` : hit.kind.toUpperCase()),
        layer: hit.layer ?? layer,
        xMm: hit.xMm,
        yMm: hit.yMm,
        gapMm: hit.gapMm,
        reason: hit.reason,
      });
      return;
    }

    // Physical intrusion into keepout / hole / outside board outline
    if ((hit.kind === 'region' || hit.kind === 'hole' || hit.kind === 'outline') && hit.gapMm < -EPS) {
      addD1({
        netA: srcNet || 'NC',
        netB: hit.kind.toUpperCase(),
        layer: hit.layer ?? layer,
        xMm: hit.xMm,
        yMm: hit.yMm,
        gapMm: hit.gapMm,
        reason: hit.reason,
      });
    }
  };

  // 1a. Added tracks
  const addedIds=copperIds(scene);
  for (const tr of patch.addTracks ?? []) {
    if (!tr || !Array.isArray(tr.pointsMm) || tr.pointsMm.length < 2) continue;
    const reqClr = getNetClearance(tr.net);
    for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
      const p0 = tr.pointsMm[i];
      const p1 = tr.pointsMm[i + 1];
      if (!p0 || !p1) continue;
      if (Math.round(p0[0] * 1e6) === Math.round(p1[0] * 1e6) && Math.round(p0[1] * 1e6) === Math.round(p1[1] * 1e6)) {
        continue;
      }
      const selfTrackId = addedIds.track();
      const chk = idxAfter.checkSegment({
        layer: tr.layer,
        x1Mm: p0[0],
        y1Mm: p0[1],
        x2Mm: p1[0],
        y2Mm: p1[1],
        widthMm: tr.widthMm,
        net: tr.net,
        clearanceMm: reqClr,
        edgeClearanceMm: 0.15,
        slotClearanceMm: 0.25,
      });
      for (const hit of chk.hits) {
        if (hit.id === selfTrackId) continue;
        recordHitForAddedCopper(tr.net, tr.layer, hit);
      }
    }
  }

  // 1b. Added vias
  for (const v of patch.addVias ?? []) {
    if (!v || !Number.isFinite(v.xMm) || !Number.isFinite(v.yMm)) continue;
    const selfViaId = addedIds.via();
    const reqClr = getNetClearance(v.net);
    const chk = idxAfter.checkVia({
      xMm: v.xMm,
      yMm: v.yMm,
      diameterMm: v.diameterMm,
      holeMm: v.holeMm,
      net: v.net,
      clearanceMm: reqClr,
      edgeClearanceMm: 0.15,
      slotClearanceMm: 0.25,
      enforceSolderDam: false,
    });
    for (const hit of chk.hits) {
      if (hit.id === selfViaId) continue;
      recordHitForAddedCopper(v.net, 12, hit);
    }
  }

  // 1b-2. Modified vias (resized/moved/re-netted vias must also be checked for D1 shorts!)
  if ((patch.modifyVias?.length ?? 0) > 0) {
    const afterViaById = new Map((sceneAfter.vias ?? []).map((v) => [v.id, v]));
    for (const mv of patch.modifyVias ?? []) {
      if (!mv?.id) continue;
      const vAfter = afterViaById.get(mv.id);
      if (!vAfter) continue;
      const reqClr = getNetClearance(vAfter.net);
      const chk = idxAfter.checkVia({
        xMm: vAfter.xNm / 1e6,
        yMm: vAfter.yNm / 1e6,
        diameterMm: vAfter.diameterNm / 1e6,
        holeMm: vAfter.holeNm / 1e6,
        net: vAfter.net,
        clearanceMm: reqClr,
        edgeClearanceMm: 0.15,
        slotClearanceMm: 0.25,
        enforceSolderDam: false,
      });
      for (const hit of chk.hits) {
        if (hit.id === vAfter.id) continue;
        recordHitForAddedCopper(vAfter.net, 12, hit);
      }
    }
  }

  // 1c. Added copper fills (check both perimeter AND interior enclosure against foreign/protected pads & vias)
  const pointInPolyMm = (px: number, py: number, poly: Array<[number, number]>): boolean => {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1];
      const xj = poly[j][0], yj = poly[j][1];
      const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi;
      if (intersect) inside = !inside;
    }
    return inside;
  };
  let addedFillSeq = 0;
  const normFillNet = (s?: string) => (s ?? '').trim().toUpperCase();
  for (const f of patch.addFills ?? []) {
    if (!f || !Array.isArray(f.polygonMm) || f.polygonMm.length < 3) continue;
    const selfFillId = `__dt_fill_${++addedFillSeq}`;
    const fNet = f.net ?? '';
    const fNetKey = normFillNet(fNet);
    const reqClr = getNetClearance(fNet);
    const n = f.polygonMm.length;
    let fMinX = Infinity, fMinY = Infinity, fMaxX = -Infinity, fMaxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const a = f.polygonMm[i];
      const b = f.polygonMm[(i + 1) % n];
      if (a[0] < fMinX) fMinX = a[0];
      if (a[1] < fMinY) fMinY = a[1];
      if (a[0] > fMaxX) fMaxX = a[0];
      if (a[1] > fMaxY) fMaxY = a[1];
      const chk = idxAfter.checkSegment({
        layer: f.layer,
        x1Mm: a[0],
        y1Mm: a[1],
        x2Mm: b[0],
        y2Mm: b[1],
        widthMm: 0.02,
        net: fNet,
        clearanceMm: reqClr,
        edgeClearanceMm: 0,
        slotClearanceMm: 0,
      });
      for (const hit of chk.hits) {
        if (hit.id === selfFillId) continue;
        recordHitForAddedCopper(fNet, f.layer, hit);
      }
    }
    // Interior enclosure check: catch foreign pads or vias completely enclosed inside the fill polygon
    for (const part of sceneAfter.parts) {
      for (const pin of part.pins) {
        if (pin.layer !== 12 && pin.layer !== 3 && pin.layer !== f.layer) continue;
        if (fNetKey && normFillNet(pin.net) === fNetKey) continue;
        const px = pin.xNm / 1e6, py = pin.yNm / 1e6;
        if (px < fMinX || px > fMaxX || py < fMinY || py > fMaxY) continue;
        if (pointInPolyMm(px, py, f.polygonMm)) {
          recordHitForAddedCopper(fNet, f.layer, {
            kind: 'pad',
            id: pin.id,
            net: pin.net,
            layer: pin.layer,
            xMm: px,
            yMm: py,
            gapMm: 0,
            requiredMm: reqClr,
            ref: part.ref,
            pin: pin.number,
            reason: `铜皮填充内部包裹异网焊盘 ${part.ref}.${pin.number} (${pin.net})`,
          });
        }
      }
    }
    for (const v of sceneAfter.vias ?? []) {
      if (fNetKey && normFillNet(v.net) === fNetKey) continue;
      const vx = v.xNm / 1e6, vy = v.yNm / 1e6;
      if (vx < fMinX || vx > fMaxX || vy < fMinY || vy > fMaxY) continue;
      if (pointInPolyMm(vx, vy, f.polygonMm)) {
        recordHitForAddedCopper(fNet, f.layer, {
          kind: 'via',
          id: v.id,
          net: v.net,
          layer: 12,
          xMm: vx,
          yMm: vy,
          gapMm: 0,
          requiredMm: reqClr,
          reason: `铜皮填充内部包裹异网过孔 (${v.net})`,
        });
      }
    }
  }

  // 1d. Moved parts' pads (only newly introduced or strictly worsened collisions vs sceneBefore)
  if ((patch.moveParts?.length ?? 0) > 0) {
    const beforePartById = new Map(scene.parts.map((p) => [p.id, p]));
    const afterPartById = new Map(sceneAfter.parts.map((p) => [p.id, p]));
    const movedRefSet = new Set((patch.moveParts ?? []).map((m) => normalizeRefKey(m.ref)).filter(Boolean));
    const movedIdSet = new Set((patch.moveParts ?? []).map((m) => (m.id ?? '').trim()).filter(Boolean));

    for (const afterPart of sceneAfter.parts) {
      if (!movedRefSet.has(normalizeRefKey(afterPart.ref)) && !movedIdSet.has(afterPart.id)) continue;
      const beforePart = beforePartById.get(afterPart.id);
      if (!beforePart) continue;
      const actuallyMoved =
        Math.abs(afterPart.xNm - beforePart.xNm) > 5_000 ||
        Math.abs(afterPart.yNm - beforePart.yNm) > 5_000 ||
        Math.abs(afterPart.rotation - beforePart.rotation) > 0.01 ||
        afterPart.layer !== beforePart.layer;
      if (!actuallyMoved) continue;

      const beforePinByNum = new Map(beforePart.pins.map((p) => [p.number, p]));
      for (const pin of afterPart.pins) {
        const reqClr = getNetClearance(pin.net);
        const padObbAfter: ObbMm = aabbToObbMm({
          minX: pin.bounds.minXNm / 1e6,
          minY: pin.bounds.minYNm / 1e6,
          maxX: pin.bounds.maxXNm / 1e6,
          maxY: pin.bounds.maxYNm / 1e6,
        });
        const afterChk = idxAfter.checkPadCopperClearance({
          ref: afterPart.ref,
          pin: pin.number,
          net: pin.net,
          layer: pin.layer,
          obb: padObbAfter,
          clearanceMm: reqClr,
        });
        if (afterChk.hits.length === 0) continue;

        // Compare against before-state hits to reject only NEW or WORSENED collisions
        const beforePin = beforePinByNum.get(pin.number);
        const beforeHitMap = new Map<string, number>();
        if (beforePin) {
          const padObbBefore: ObbMm = aabbToObbMm({
            minX: beforePin.bounds.minXNm / 1e6,
            minY: beforePin.bounds.minYNm / 1e6,
            maxX: beforePin.bounds.maxXNm / 1e6,
            maxY: beforePin.bounds.maxYNm / 1e6,
          });
          const beforeChk = idxBefore.checkPadCopperClearance({
            ref: beforePart.ref,
            pin: beforePin.number,
            net: beforePin.net,
            layer: beforePin.layer,
            obb: padObbBefore,
            clearanceMm: reqClr,
          });
          for (const bh of beforeChk.hits) {
            const bk = `${bh.kind}:${bh.id ?? ''}:${bh.ref ?? ''}:${bh.pin ?? ''}:${normNet(bh.net)}`;
            const prev = beforeHitMap.get(bk);
            if (prev === undefined || bh.gapMm < prev) beforeHitMap.set(bk, bh.gapMm);
          }
        }

        for (const hit of afterChk.hits) {
          const hk = `${hit.kind}:${hit.id ?? ''}:${hit.ref ?? ''}:${hit.pin ?? ''}:${normNet(hit.net)}`;
          const prevGap = beforeHitMap.get(hk);
          const isNewOrWorse = prevGap === undefined || hit.gapMm < prevGap - 0.005;
          if (!isNewOrWorse) continue;
          recordHitForAddedCopper(pin.net || `${afterPart.ref}.${pin.number}`, pin.layer, hit);
        }
      }
    }
    void afterPartById;
  }

  // -------------------------------------------------------------------------
  // Check D2: Self-Sealing & Pad Escape Regression
  // -------------------------------------------------------------------------
  const addedNetsUpper = new Set<string>();
  const addedNetNameMap = new Map<string, string>();
  const registerAddedNet = (raw?: string) => {
    const clean = String(raw ?? '').trim();
    const u = normNet(clean);
    if (!u) return;
    addedNetsUpper.add(u);
    if (!addedNetNameMap.has(u)) addedNetNameMap.set(u, clean);
  };
  for (const tr of patch.addTracks ?? []) registerAddedNet(tr?.net);
  for (const v of patch.addVias ?? []) registerAddedNet(v?.net);
  for (const f of patch.addFills ?? []) registerAddedNet(f?.net);

  const offendingNewNetsSet = new Set<string>();
  const offendingNetOrder: string[] = [];
  const addOffendingNet = (netName: string) => {
    const u = normNet(netName);
    if (!u || !addedNetsUpper.has(u)) return;
    if (offendingNewNetsSet.has(u)) return;
    offendingNewNetsSet.add(u);
    offendingNetOrder.push(addedNetNameMap.get(u) ?? netName);
  };

  const d2Dedupe = new Set<string>();
  const addD2 = (entry: LocalDifftestResult['d2SelfSealing'][number]) => {
    const k = `${normNet(entry.offendingNet)}|${normNet(entry.sealedNet)}|${(entry.padKey ?? '').toUpperCase()}`;
    if (d2Dedupe.has(k)) return;
    d2Dedupe.add(k);
    d2SelfSealing.push(entry);
    addOffendingNet(entry.offendingNet);
  };

  const unresolvedNetUpperSet = new Set<string>();
  for (const u of input.unresolvedNets ?? []) {
    const nu = normNet(u?.net);
    if (nu) unresolvedNetUpperSet.add(nu);
  }

  // D2-A: Cross-check `bottleneckDiagnostics` for unresolved nets
  const diagSealedPairs = new Set<string>();
  for (const diag of input.bottleneckDiagnostics ?? []) {
    if (!diag?.net) continue;
    const diagNetU = normNet(diag.net);
    if (!diagNetU) continue;
    const isTrackedUnresolved =
      unresolvedNetUpperSet.size === 0
        ? diag.status !== 'already_connected'
        : unresolvedNetUpperSet.has(diagNetU) || diag.status === 'hard_blocked';
    if (!isTrackedUnresolved) continue;

    const reqClr = diag.required_clearance_mm ?? getNetClearance(diag.net);
    const diagWidest = diag.widest_clearance_mm;
    const diagIsTight =
      diag.status === 'hard_blocked' ||
      (diagWidest !== undefined && Number.isFinite(diagWidest) && diagWidest < reqClr - EPS);

    for (const blocker of diag.blockers ?? []) {
      const rawBNet = (blocker.net ?? '').trim() || extractNetFromBlockerLabel(blocker.label);
      const bNetU = normNet(rawBNet);
      if (!bNetU || bNetU === diagNetU || !addedNetsUpper.has(bNetU)) continue;

      const blockerIsTight =
        blocker.clearanceMm !== undefined &&
        Number.isFinite(blocker.clearanceMm) &&
        blocker.clearanceMm < reqClr - EPS;

      if (!diagIsTight && !blockerIsTight) continue;

      const offendingNet = addedNetNameMap.get(bNetU) ?? rawBNet;
      // Find closest pad of `diag.net` to blocker to estimate before clearance & padKey
      let closestPadKey: string | undefined;
      let clearanceBeforeMm = reqClr;
      let bestPadDist = Infinity;
      for (const part of scene.parts) {
        for (const pin of part.pins) {
          if (normNet(pin.net) !== diagNetU) continue;
          const px = pin.xNm / 1e6;
          const py = pin.yNm / 1e6;
          const d =
            blocker.xMm !== undefined && blocker.yMm !== undefined
              ? Math.hypot(px - blocker.xMm, py - blocker.yMm)
              : 0;
          if (d < bestPadDist) {
            bestPadDist = d;
            closestPadKey = `${part.ref}.${pin.number}`;
            const wMm = (pin.bounds.maxXNm - pin.bounds.minXNm) / 1e6;
            const hMm = (pin.bounds.maxYNm - pin.bounds.minYNm) / 1e6;
            const probeW = Math.min(getNetWidth(diag.net), Math.max(0.10, Math.min(wMm, hMm)));
            const escBefore = idxBefore.checkPadEscape({
              ref: part.ref,
              pin: pin.number,
              net: pin.net,
              layer: pin.layer,
              xMm: px,
              yMm: py,
              wMm,
              hMm,
              requiredCorridorMm: probeW + 2 * reqClr,
              clearanceMm: reqClr,
            });
            clearanceBeforeMm = escBefore.widestClearanceMm;
          }
        }
      }

      const clearanceAfterMm =
        blocker.clearanceMm !== undefined && Number.isFinite(blocker.clearanceMm)
          ? blocker.clearanceMm
          : diagWidest !== undefined && Number.isFinite(diagWidest)
            ? diagWidest
            : -0.01;

      diagSealedPairs.add(`${bNetU}|${diagNetU}`);
      addD2({
        offendingNet,
        sealedNet: diag.net,
        ...(closestPadKey ? { padKey: closestPadKey } : {}),
        clearanceBeforeMm: r4(clearanceBeforeMm),
        clearanceAfterMm: r4(clearanceAfterMm),
        requiredMm: r4(reqClr),
        reason: `自封锁：本批新增网络 ${offendingNet} 堵死未通网络 ${diag.net}（status=${diag.status ?? 'blocked'}, 净距 ${clearanceAfterMm.toFixed(3)}mm < 需 ${reqClr.toFixed(3)}mm）`,
      });
    }
  }

  // D2-B: Direct before vs after `checkPadEscape` on unrouted non-GND pads in `affectedBbox + 3mm`
  let affMinX = Infinity;
  let affMinY = Infinity;
  let affMaxX = -Infinity;
  let affMaxY = -Infinity;
  const expandAff = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < affMinX) affMinX = x;
    if (y < affMinY) affMinY = y;
    if (x > affMaxX) affMaxX = x;
    if (y > affMaxY) affMaxY = y;
  };

  for (const tr of patch.addTracks ?? []) {
    for (const pt of tr?.pointsMm ?? []) expandAff(pt[0], pt[1]);
  }
  for (const v of patch.addVias ?? []) {
    expandAff(v.xMm, v.yMm);
  }
  for (const f of patch.addFills ?? []) {
    for (const pt of f?.polygonMm ?? []) expandAff(pt[0], pt[1]);
  }
  for (const r of patch.addRegions ?? []) {
    for (const pt of r?.polygonMm ?? []) expandAff(pt[0], pt[1]);
  }
  if ((patch.moveParts?.length ?? 0) > 0) {
    const movedRefSet = new Set((patch.moveParts ?? []).map((m) => normalizeRefKey(m.ref)).filter(Boolean));
    for (const p of scene.parts) {
      if (!movedRefSet.has(normalizeRefKey(p.ref))) continue;
      expandAff(p.bounds.minXNm / 1e6, p.bounds.minYNm / 1e6);
      expandAff(p.bounds.maxXNm / 1e6, p.bounds.maxYNm / 1e6);
    }
    for (const p of sceneAfter.parts) {
      if (!movedRefSet.has(normalizeRefKey(p.ref))) continue;
      expandAff(p.bounds.minXNm / 1e6, p.bounds.minYNm / 1e6);
      expandAff(p.bounds.maxXNm / 1e6, p.bounds.maxYNm / 1e6);
    }
  }

  const sealedFinePitchPads: string[] = [];

  if (Number.isFinite(affMinX) && (addedNetsUpper.size > 0 || (patch.moveParts?.length ?? 0) > 0)) {
    const winMinX = affMinX - AFFECTED_BBOX_MARGIN_MM;
    const winMinY = affMinY - AFFECTED_BBOX_MARGIN_MM;
    const winMaxX = affMaxX + AFFECTED_BBOX_MARGIN_MM;
    const winMaxY = affMaxY + AFFECTED_BBOX_MARGIN_MM;

    // Collect non-GND nets having at least one pad inside `affectedBbox + 3mm`
    const candidatePads: Array<{
      partBefore: Body;
      partAfter: Body;
      pinBefore: Pin;
      pinAfter: Pin;
      padKey: string;
      netUpper: string;
    }> = [];
    const candidateNetsUpper = new Set<string>();
    const beforePartMap = new Map(scene.parts.map((p) => [p.id, p]));

    for (const partAfter of sceneAfter.parts) {
      const inBoard =
        partAfter.bounds.maxXNm > sceneAfter.board.minXNm &&
        partAfter.bounds.minXNm < sceneAfter.board.maxXNm &&
        partAfter.bounds.maxYNm > sceneAfter.board.minYNm &&
        partAfter.bounds.minYNm < sceneAfter.board.maxYNm;
      if (partAfter.addIntoBom === false && (partAfter.pins.length === 0 || !inBoard)) continue;

      const partBefore = beforePartMap.get(partAfter.id) ?? partAfter;
      const beforePinByNum = new Map(partBefore.pins.map((p) => [p.number, p]));

      for (const pinAfter of partAfter.pins) {
        const net = (pinAfter.net ?? '').trim();
        const nu = normNet(net);
        if (!nu || isGndNetName(net)) continue;
        const px = pinAfter.xNm / 1e6;
        const py = pinAfter.yNm / 1e6;
        if (px < winMinX || px > winMaxX || py < winMinY || py > winMaxY) continue;
        const pinBefore = beforePinByNum.get(pinAfter.number) ?? pinAfter;
        candidateNetsUpper.add(nu);
        candidatePads.push({
          partBefore,
          partAfter,
          pinBefore,
          pinAfter,
          padKey: `${partAfter.ref}.${pinAfter.number}`,
          netUpper: nu,
        });
      }
    }

    // Identify which pads inside the affected window are still unrouted in `sceneAfter`
    const unroutedPadKeys = findUnroutedPadKeysInScene(sceneAfter, candidateNetsUpper);

    for (const item of candidatePads) {
      const explicitlyUnresolved = unresolvedNetUpperSet.has(item.netUpper);
      if (!explicitlyUnresolved && !unroutedPadKeys.has(item.padKey)) continue;

      const net = item.pinAfter.net;
      const reqClr = getNetClearance(net);
      const reqW = getNetWidth(net);

      const bw = Math.max(0.05, (item.pinBefore.bounds.maxXNm - item.pinBefore.bounds.minXNm) / 1e6);
      const bh = Math.max(0.05, (item.pinBefore.bounds.maxYNm - item.pinBefore.bounds.minYNm) / 1e6);
      const aw = Math.max(0.05, (item.pinAfter.bounds.maxXNm - item.pinAfter.bounds.minXNm) / 1e6);
      const ah = Math.max(0.05, (item.pinAfter.bounds.maxYNm - item.pinAfter.bounds.minYNm) / 1e6);

      const probeW = Math.min(reqW, Math.max(0.10, Math.min(aw, ah)));
      const reqCorridor = probeW + 2 * reqClr;

      const beforeEsc = idxBefore.checkPadEscape({
        ref: item.partBefore.ref,
        pin: item.pinBefore.number,
        net: item.pinBefore.net,
        layer: item.pinBefore.layer,
        xMm: item.pinBefore.xNm / 1e6,
        yMm: item.pinBefore.yNm / 1e6,
        wMm: bw,
        hMm: bh,
        requiredCorridorMm: reqCorridor,
        clearanceMm: reqClr,
      });

      const afterEsc = idxAfter.checkPadEscape({
        ref: item.partAfter.ref,
        pin: item.pinAfter.number,
        net: item.pinAfter.net,
        layer: item.pinAfter.layer,
        xMm: item.pinAfter.xNm / 1e6,
        yMm: item.pinAfter.yNm / 1e6,
        wMm: aw,
        hMm: ah,
        requiredCorridorMm: reqCorridor,
        clearanceMm: reqClr,
      });

      const becameBlocked = !beforeEsc.blocked && afterEsc.blocked;
      const droppedBelowReq =
        beforeEsc.widestClearanceMm >= reqClr - EPS && afterEsc.widestClearanceMm < reqClr - EPS;
      const severelyDegraded =
        afterEsc.widestClearanceMm < reqClr - EPS &&
        afterEsc.widestClearanceMm < beforeEsc.widestClearanceMm - 0.02 &&
        (afterEsc.widestClearanceMm <= 0 ||
          (beforeEsc.widestClearanceMm > 0 &&
            afterEsc.widestClearanceMm <= beforeEsc.widestClearanceMm * 0.6));

      if (!becameBlocked && !droppedBelowReq && !severelyDegraded) continue;

      // Identify addedNet culprit among top blockers of `afterEsc`
      const addedBlockers = afterEsc.blockers.filter((b) => {
        const bnu = normNet(b.net);
        return Boolean(bnu) && bnu !== item.netUpper && addedNetsUpper.has(bnu) && b.gapMm < reqClr - EPS;
      });

      if (addedBlockers.length > 0) {
        const top = addedBlockers[0];
        const bnu = normNet(top.net);
        const offendingNet = addedNetNameMap.get(bnu) ?? top.net!;
        if (diagSealedPairs.has(`${bnu}|${item.netUpper}`)) {
          continue;
        }
        const entry = {
          offendingNet,
          sealedNet: net,
          padKey: item.padKey,
          clearanceBeforeMm: beforeEsc.widestClearanceMm,
          clearanceAfterMm: afterEsc.widestClearanceMm,
          requiredMm: r4(reqClr),
          reason: `焊盘逃逸退化：新增 ${offendingNet} 使未通焊盘 ${item.padKey}(${net}) 逃逸净距由 ${beforeEsc.widestClearanceMm.toFixed(3)}mm 恶化至 ${afterEsc.widestClearanceMm.toFixed(3)}mm（需 ≥ ${reqClr.toFixed(3)}mm，开放方向 ${beforeEsc.openDirections}→${afterEsc.openDirections}）`,
        };
        // If this SMD pad still has a clean stub to a legal layer-change via pocket within 1.8mm,
        // downgrade to an advisory warning instead of false-quarantining the whole routing batch!
        if (hasReachableViaEscapePocket(item.pinAfter, item.padKey, probeW, reqClr)) {
          d2Warnings.push({
            ...entry,
            reason: `${entry.reason}（1.8mm 内仍存在合法换层过孔逃逸袋，已降级为提示）`,
          });
          continue;
        }
        if (isFinePitchPart(item.partAfter)) sealedFinePitchPads.push(item.padKey);
        addD2(entry);
      } else if (becameBlocked && (patch.moveParts?.length ?? 0) > 0) {
        const topBlocker = afterEsc.blockers[0];
        const offenderLabel = topBlocker?.ref || topBlocker?.net || 'PLACEMENT_MOVE';
        if (isFinePitchPart(item.partAfter)) sealedFinePitchPads.push(item.padKey);
        addD2({
          offendingNet: offenderLabel,
          sealedNet: net,
          padKey: item.padKey,
          clearanceBeforeMm: beforeEsc.widestClearanceMm,
          clearanceAfterMm: afterEsc.widestClearanceMm,
          requiredMm: r4(reqClr),
          reason: `挪件封死逃逸：移动器件后未通焊盘 ${item.padKey}(${net}) 被 ${offenderLabel} 阻断（净距 ${beforeEsc.widestClearanceMm.toFixed(3)}→${afterEsc.widestClearanceMm.toFixed(3)}mm）`,
        });
      }
    }
  }

  // Optional D2 hard-block exemption (e.g. `route.qfn_escape` fanout tool): keep D1/D3 strict while
  // demoting D2 self-sealing entries into non-blocking `d2Warnings`.
  if (input.skipD2HardBlock === true && d2SelfSealing.length > 0) {
    for (const item of d2SelfSealing) {
      d2Warnings.push(item);
    }
    d2SelfSealing.length = 0;
    offendingNetOrder.length = 0;
  }

  // -------------------------------------------------------------------------
  // Deterministic Triage & Recommended Action
  // -------------------------------------------------------------------------
  const ok = d1NewShorts.length === 0 && d2SelfSealing.length === 0 && d3ProtectedViolations.length === 0;
  let triageCategory: LocalDifftestResult['triageCategory'] = 'pass';
  let recommendedAction: string;
  let summary: string;

  if (d3ProtectedViolations.length > 0) {
    triageCategory = 'protected_violation';
    const protNets = [...new Set(d3ProtectedViolations.map((v) => v.net))].slice(0, 6);
    recommendedAction = `禁止删除或侵犯受保护网络/线圈 [${protNets.join(', ')}]；请保留 protected_nets 锁区，绕行或在空区使用 analyze.via_pockets + route.edit_explicit 显式走线。`;
    summary = `D3 保护网拦截：发现 ${d3ProtectedViolations.length} 处受保护铜皮/线圈违规 [${protNets.join(', ')}]。`;
  } else if (d1NewShorts.length > 0) {
    triageCategory = 'new_short';
    const first = d1NewShorts[0];
    recommendedAction = `存在 ${d1NewShorts.length} 处新增异网短路/净距违规（首例 ${first.netA}↔${first.netB} @ (${first.xMm.toFixed(2)},${first.yMm.toFixed(2)}), 净距 ${first.gapMm.toFixed(3)}mm）；请改用 analyze.via_pockets 查空孔并经 route.edit_explicit 显式绕避，细间距器件先调 route.qfn_escape。`;
    summary = `D1 新增短路拦截：检测到 ${d1NewShorts.length} 处新增异网碰撞/净距违规（${first.netA}↔${first.netB}）。`;
  } else if (d2SelfSealing.length > 0) {
    const sealedNets = [...new Set(d2SelfSealing.map((s) => s.sealedNet))].slice(0, 6);
    if (offendingNetOrder.length > 0) {
      triageCategory = 'self_sealing_order';
      recommendedAction = `自封锁拦截：本批新增网络 [${offendingNetOrder.join(', ')}] 封死了未通网络 [${sealedNets.join(', ')}]；请剔除或后置 [${offendingNetOrder.join(', ')}]、优先布通 [${sealedNets.join(', ')}]，细间距器件先执行 route.qfn_escape，残余硬骨头用 analyze.via_pockets + route.edit_explicit 精准收尾。`;
      summary = `D2 自封锁拦截：新增 [${offendingNetOrder.join(', ')}] 封死 [${sealedNets.join(', ')}]（${d2SelfSealing.length} 处逃逸退化）。`;
    } else if (sealedFinePitchPads.length > 0) {
      triageCategory = 'fine_pitch_blocked_anchor';
      recommendedAction = `细间距焊盘逃逸受阻（${sealedFinePitchPads.slice(0, 4).join(', ')}）；请先执行 route.qfn_escape 进行奇偶双排错位逃逸，再用 analyze.via_pockets + route.edit_explicit 接通。`;
      summary = `D2 细间距焊盘封锁：${sealedFinePitchPads.slice(0, 4).join(', ')} 逃逸通道丧失。`;
    } else {
      triageCategory = 'layout_deadlock';
      recommendedAction = `局部布局死锁导致未通网络 [${sealedNets.join(', ')}] 无逃逸空间；请调用 place.rework_region 扩大局部返工区腾出 28mil 过孔街道，再用 analyze.via_pockets + route.edit_explicit 收尾。`;
      summary = `D2 布局死锁拦截：移动后 [${sealedNets.join(', ')}] 焊盘丧失逃逸通道。`;
    }
  } else {
    triageCategory = 'pass';
    recommendedAction = '局部差分化快验全绿（D1 零新增短路、D2 无自封锁、D3 保护网完好），可安全落盘。';
    summary = '局部差分化快验通过：D1=0, D2=0, D3=0。';
  }

  // Attach single-part passive escape hints (top 3) when unresolved nets or D2 self-sealing exist
  let singlePartEscapeHints: SinglePartEscapeHint[] | undefined;
  if ((input.unresolvedNets?.length ?? 0) > 0 || d2SelfSealing.length > 0) {
    const hintHotspots: Array<{ xMm: number; yMm: number; net?: string }> = [];
    const hintUnresolved = new Set<string>();
    for (const u of input.unresolvedNets ?? []) {
      if (u?.net) hintUnresolved.add(u.net);
    }
    for (const s of d2SelfSealing) {
      if (s.sealedNet) hintUnresolved.add(s.sealedNet);
    }
    for (const diag of input.bottleneckDiagnostics ?? []) {
      if (diag?.net && diag.status !== 'already_connected') {
        hintUnresolved.add(diag.net);
      }
      for (const b of diag.blockers ?? []) {
        if (b.xMm !== undefined && b.yMm !== undefined) {
          hintHotspots.push({ xMm: b.xMm, yMm: b.yMm, net: diag.net });
        }
      }
    }
    const hints = computeSinglePartEscapeHints(sceneAfter, {
      constraints: input.constraints ?? undefined,
      protectedNets: protectedNetsSet,
      protectedPrimitiveIds: protectedIdsSet,
      unresolvedNets: [...hintUnresolved],
      hotspots: hintHotspots,
      limit: 3,
      obstacleIndex: idxAfter,
    });
    if (hints.length > 0) {
      singlePartEscapeHints = hints;
    }
  }

  return {
    ok,
    durationMs: r2(performance.now() - t0),
    d1NewShorts,
    d2SelfSealing,
    ...(d2Warnings.length > 0 ? { d2Warnings } : {}),
    d3ProtectedViolations,
    offendingNewNets: offendingNetOrder,
    triageCategory,
    recommendedAction,
    summary,
    ...(singlePartEscapeHints ? { singlePartEscapeHints } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. Single-Part 2-Pin Passive Escape Hints (Rotate / Slide into P1..P3 Pocket)
// ---------------------------------------------------------------------------

const TWO_PIN_SMD_PASSIVE_RE = /^(?:R|C|L|FB|D|RN|LED)\d*/i;

function segsProperlyCrossMm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-9) return false;
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  return t > 0.02 && t < 0.98 && u > 0.02 && u < 0.98;
}

/**
 * Compute deterministic single-part escape hints for unlocked 2-pin SMD passives
 * (`R`/`C`/`L`/2-pad SMD parts) near unresolved net endpoints / bottlenecks:
 * (a) Evaluates all 4 angles `0°/90°/180°/270°` in place (zero-collision + ratline length +
 *     crossing count + GND/pour alignment) and recommends rotation when it eliminates a crossing
 *     or improves score by `>= 15%`.
 * (b) Scans `radiusMm` (default 5.0mm) via `BoardObstacleIndex.findPartPockets` for top-3 empty
 *     pockets `P1..P3` and estimates corridor width freed at the original location.
 */
export function computeSinglePartEscapeHints(
  scene: Scene,
  opts: ComputeSinglePartEscapeHintsOptions = {},
): SinglePartEscapeHint[] {
  const hotspotRadiusMm = Math.max(0.5, opts.hotspotRadiusMm ?? 3.5);
  const pocketRadiusMm = Math.max(1.0, opts.pocketRadiusMm ?? 5.0);
  const pocketStrideMm = Math.max(0.15, opts.pocketStrideMm ?? 0.4);
  const limit = Math.max(1, Math.min(10, Math.round(opts.limit ?? 3)));

  // Locked refs & protected nets
  const lockedSet = new Set<string>();
  for (const r of opts.lockedRefs ?? []) {
    const k = normalizeRefKey(r);
    if (k) lockedSet.add(k);
  }
  for (const lr of opts.constraints?.locked_refs ?? []) {
    const k = normalizeRefKey(lr.ref);
    if (k) lockedSet.add(k);
  }

  const protectedNetsSet = new Set<string>();
  for (const n of opts.protectedNets ?? []) {
    const u = normNet(n);
    if (u) protectedNetsSet.add(u);
  }
  const constraintsAny = opts.constraints as
    | (PcbConstraints & {
        protected_nets?: ReadonlyArray<string | { net?: string }>;
        protected_primitive_ids?: ReadonlyArray<string>;
        protected_primitives?: ReadonlyArray<string>;
      })
    | null
    | undefined;
  for (const entry of constraintsAny?.protected_nets ?? []) {
    const raw = typeof entry === 'string' ? entry : entry?.net;
    const u = normNet(raw);
    if (u) protectedNetsSet.add(u);
  }

  const protectedIdsSet = new Set<string>();
  for (const id of opts.protectedPrimitiveIds ?? []) {
    const s = String(id ?? '').trim();
    if (s) protectedIdsSet.add(s);
  }
  for (const id of constraintsAny?.protected_primitive_ids ?? constraintsAny?.protected_primitives ?? []) {
    const s = String(id ?? '').trim();
    if (s) protectedIdsSet.add(s);
  }

  const explicitRefSet = new Set<string>();
  for (const r of opts.refs ?? []) {
    const k = normalizeRefKey(r);
    if (k) explicitRefSet.add(k);
  }

  // Collect unresolved nets & hotspot coordinates
  const unresolvedUpperSet = new Set<string>();
  const unresolvedOrigByUpper = new Map<string, string>();
  for (const u of opts.unresolvedNets ?? []) {
    const raw = typeof u === 'string' ? u : u?.net;
    const nu = normNet(raw);
    if (!nu) continue;
    unresolvedUpperSet.add(nu);
    if (!unresolvedOrigByUpper.has(nu)) unresolvedOrigByUpper.set(nu, String(raw).trim());
  }

  const hotspots: Array<{ xMm: number; yMm: number; netUpper?: string; net?: string }> = [];
  for (const h of opts.hotspots ?? []) {
    if (!Number.isFinite(h.xMm) || !Number.isFinite(h.yMm)) continue;
    const nu = normNet(h.net);
    hotspots.push({ xMm: h.xMm, yMm: h.yMm, ...(nu ? { netUpper: nu, net: h.net } : {}) });
    if (nu && !unresolvedUpperSet.has(nu)) {
      unresolvedUpperSet.add(nu);
      unresolvedOrigByUpper.set(nu, h.net!.trim());
    }
  }

  // If no explicit refs/nets/hotspots provided, auto-detect unrouted non-GND nets from scene
  if (unresolvedUpperSet.size === 0 && hotspots.length === 0 && explicitRefSet.size === 0) {
    const allNonGnd = new Set<string>();
    for (const part of scene.parts ?? []) {
      for (const pin of part.pins) {
        const net = (pin.net ?? '').trim();
        const nu = normNet(net);
        if (!nu || isGndNetName(net)) continue;
        allNonGnd.add(nu);
      }
    }
    const unroutedKeys = findUnroutedPadKeysInScene(scene, allNonGnd);
    for (const part of scene.parts ?? []) {
      for (const pin of part.pins) {
        if (!unroutedKeys.has(`${part.ref}.${pin.number}`)) continue;
        const nu = normNet(pin.net);
        if (!nu) continue;
        unresolvedUpperSet.add(nu);
        if (!unresolvedOrigByUpper.has(nu)) unresolvedOrigByUpper.set(nu, pin.net.trim());
      }
    }
  }

  // Add all pads of unresolved nets as hotspot points
  if (unresolvedUpperSet.size > 0) {
    for (const part of scene.parts ?? []) {
      for (const pin of part.pins) {
        const nu = normNet(pin.net);
        if (!nu || !unresolvedUpperSet.has(nu)) continue;
        hotspots.push({
          xMm: pin.xNm / 1e6,
          yMm: pin.yNm / 1e6,
          netUpper: nu,
          net: unresolvedOrigByUpper.get(nu) ?? pin.net.trim(),
        });
      }
    }
  }

  // Build / reuse obstacle index
  const obsIndex =
    opts.obstacleIndex ??
    new BoardObstacleIndex(scene, {
      protectedNets: protectedNetsSet,
      protectedPrimitiveIds: protectedIdsSet,
    });

  // Collect candidate unlocked 2-pin SMD passives
  interface CandidatePassive {
    part: Body;
    cxMm: number;
    cyMm: number;
    wMm: number;
    hMm: number;
    distToHotspotMm: number;
    nearUnresolvedNets: string[];
    directlyOnUnresolvedNet: boolean;
  }

  const candidates: CandidatePassive[] = [];
  for (const part of scene.parts ?? []) {
    const refU = normalizeRefKey(part.ref);
    if (!refU) continue;
    if (part.fixed || lockedSet.has(refU)) continue;
    if (part.pins.length !== 2) continue;

    // Must be 2-pin SMD (no THT drill pads)
    const isSmd2Pin = part.pins.every(
      (p) => (p.layer === 1 || p.layer === 2) && !(p.holeWidthNm && p.holeWidthNm > 0),
    );
    if (!isSmd2Pin) continue;

    // Skip protected nets
    if (part.pins.some((p) => protectedNetsSet.has(normNet(p.net)))) continue;

    const wMm = Math.max(0.2, (part.bounds.maxXNm - part.bounds.minXNm) / 1e6);
    const hMm = Math.max(0.2, (part.bounds.maxYNm - part.bounds.minYNm) / 1e6);
    const isPassiveLike = TWO_PIN_SMD_PASSIVE_RE.test(part.ref) || Math.max(wMm, hMm) <= 8.0;
    const isExplicit = explicitRefSet.has(refU);
    if (!isExplicit && !isPassiveLike) continue;

    const cxMm = part.xNm / 1e6;
    const cyMm = part.yNm / 1e6;

    // Distance to nearest hotspot (excluding self pads if other hotspots exist, else 0 if part owns an unresolved net!)
    let minDist = Infinity;
    const nearNets = new Set<string>();
    let directlyOnUnresolved = false;
    for (const pin of part.pins) {
      const nu = normNet(pin.net);
      if (nu && unresolvedUpperSet.has(nu)) {
        directlyOnUnresolved = true;
        nearNets.add(unresolvedOrigByUpper.get(nu) ?? pin.net.trim());
        minDist = 0;
      }
    }
    for (const hs of hotspots) {
      const dCenter = Math.hypot(cxMm - hs.xMm, cyMm - hs.yMm);
      const dPin0 = Math.hypot(part.pins[0].xNm / 1e6 - hs.xMm, part.pins[0].yNm / 1e6 - hs.yMm);
      const dPin1 = Math.hypot(part.pins[1].xNm / 1e6 - hs.xMm, part.pins[1].yNm / 1e6 - hs.yMm);
      const d = Math.min(dCenter, dPin0, dPin1);
      if (d < minDist) minDist = d;
      if (d <= hotspotRadiusMm + 1e-4 && hs.net) {
        nearNets.add(hs.net);
      }
    }

    if (!isExplicit && minDist > hotspotRadiusMm + 1e-4) continue;
    candidates.push({
      part,
      cxMm,
      cyMm,
      wMm,
      hMm,
      distToHotspotMm: Number.isFinite(minDist) ? r4(minDist) : 0,
      nearUnresolvedNets: [...nearNets].slice(0, 6),
      directlyOnUnresolvedNet: directlyOnUnresolved,
    });
  }

  candidates.sort(
    (a, b) =>
      Number(b.directlyOnUnresolvedNet) - Number(a.directlyOnUnresolvedNet) ||
      a.distToHotspotMm - b.distToHotspotMm ||
      a.part.ref.localeCompare(b.part.ref, 'en', { numeric: true }),
  );

  // Evaluate top 5 closest passives
  const topCandidates = candidates.slice(0, 5);
  if (topCandidates.length === 0) return [];

  // Pre-collect electrical anchors (pads & vias) by net for fast rotation ratline/crossing evaluation
  const netAnchors = new Map<string, Array<{ xMm: number; yMm: number; refUpper?: string }>>();
  const pushNetAnchor = (nu: string, pt: { xMm: number; yMm: number; refUpper?: string }) => {
    let list = netAnchors.get(nu);
    if (!list) {
      list = [];
      netAnchors.set(nu, list);
    }
    list.push(pt);
  };
  for (const part of scene.parts ?? []) {
    const refU = normalizeRefKey(part.ref);
    for (const pin of part.pins) {
      const nu = normNet(pin.net);
      if (!nu) continue;
      pushNetAnchor(nu, { xMm: pin.xNm / 1e6, yMm: pin.yNm / 1e6, refUpper: refU });
    }
  }
  const seenViaAnchorIds = new Set<string>();
  for (const v of scene.vias ?? []) {
    seenViaAnchorIds.add(v.id);
    const nu = normNet(v.net);
    if (!nu) continue;
    pushNetAnchor(nu, { xMm: v.xNm / 1e6, yMm: v.yNm / 1e6 });
  }
  for (const o of scene.obstacles ?? []) {
    if (o.type !== 'Via' || seenViaAnchorIds.has(o.id)) continue;
    const nu = normNet(o.net);
    if (!nu) continue;
    pushNetAnchor(nu, {
      xMm: (o.bounds.minXNm + o.bounds.maxXNm) / 2e6,
      yMm: (o.bounds.minYNm + o.bounds.maxYNm) / 2e6,
    });
  }

  const hints: Array<{ priority: number; hint: SinglePartEscapeHint }> = [];

  for (const cand of topCandidates) {
    const { part, cxMm, cyMm } = cand;
    const refU = normalizeRefKey(part.ref);
    const layer: 1 | 2 = part.layer === 2 ? 2 : 1;
    const curRot = normalizeAngleDeg(part.rotation);
    const [pin0, pin1] = part.pins;
    const net0U = normNet(pin0.net);
    const net1U = normNet(pin1.net);
    const nets = [...new Set([pin0.net, pin1.net].map((s) => (s ?? '').trim()).filter(Boolean))];

    // Nearest external same-net anchor for each pin (computed from candidate pad position)
    const nearestExternalAnchor = (
      nu: string,
      px: number,
      py: number,
    ): { xMm: number; yMm: number; dist: number } | null => {
      if (!nu) return null;
      const list = netAnchors.get(nu);
      if (!list) return null;
      let best: { xMm: number; yMm: number; dist: number } | null = null;
      for (const a of list) {
        if (a.refUpper === refU) continue;
        const d = Math.hypot(px - a.xMm, py - a.yMm);
        if (!best || d < best.dist) {
          best = { xMm: a.xMm, yMm: a.yMm, dist: d };
        }
      }
      return best;
    };

    // (a) Evaluate all 4 angles 0/90/180/270 at current (cxMm, cyMm)
    interface AngleEval {
      angleDeg: number;
      ratlineMm: number;
      crossings: number;
      gndInPour: boolean;
      cost: number;
    }

    const evalAngle = (ang: number, skipCollision: boolean): AngleEval | null => {
      const moved = computeMovedPartBoundsNm(part, cxMm, cyMm, ang, layer);
      const xf = computePartRelativeTransform(part.layer, part.rotation, layer, ang);
      const [dx0, dy0] = transformPartOffset(pin0.xNm - part.xNm, pin0.yNm - part.yNm, xf);
      const [dx1, dy1] = transformPartOffset(pin1.xNm - part.xNm, pin1.yNm - part.yNm, xf);
      const p0x = cxMm + dx0 / 1e6;
      const p0y = cyMm + dy0 / 1e6;
      const p1x = cxMm + dx1 / 1e6;
      const p1y = cyMm + dy1 / 1e6;

      if (!skipCollision) {
        const obbChk = obsIndex.checkPlacementObb({
          ref: part.ref,
          obb: {
            cxMm: moved.obb.cx,
            cyMm: moved.obb.cy,
            wMm: moved.obb.halfW * 2,
            hMm: moved.obb.halfH * 2,
            angleDeg: moved.obb.angleDeg,
          },
          layer,
          clearanceMm: 0.2,
        });
        if (!obbChk.ok) return null;

        // Check rotated pads against foreign tracks/vias
        const swapped = xf.effRotDeg === 90 || xf.effRotDeg === 270;
        const padChecks = [
          { pin: pin0, px: p0x, py: p0y },
          { pin: pin1, px: p1x, py: p1y },
        ];
        for (const pc of padChecks) {
          const pw = Math.max(0.05, (pc.pin.bounds.maxXNm - pc.pin.bounds.minXNm) / 1e6);
          const ph = Math.max(0.05, (pc.pin.bounds.maxYNm - pc.pin.bounds.minYNm) / 1e6);
          const cChk = obsIndex.checkPadCopperClearance({
            ref: part.ref,
            pin: pc.pin.number,
            net: pc.pin.net,
            layer,
            obb: {
              cx: pc.px,
              cy: pc.py,
              halfW: 0.5 * (swapped ? ph : pw),
              halfH: 0.5 * (swapped ? pw : ph),
              angleDeg: moved.obb.angleDeg,
            },
            clearanceMm: 0.12,
            forbidSameNetViaInPad: true,
          });
          if (!cChk.ok) return null;
        }
      }

      const inPour0 = obsIndex.isPointInSameLayerPour(pin0.net, layer, p0x, p0y);
      const inPour1 = obsIndex.isPointInSameLayerPour(pin1.net, layer, p1x, p1y);
      const gndInPour =
        (inPour0 && isGndNetName(pin0.net)) || (inPour1 && isGndNetName(pin1.net));

      const a0 = inPour0 ? null : nearestExternalAnchor(net0U, p0x, p0y);
      const a1 = inPour1 ? null : nearestExternalAnchor(net1U, p1x, p1y);
      const d0 = inPour0 ? 0 : (a0?.dist ?? 0);
      const d1 = inPour1 ? 0 : (a1?.dist ?? 0);
      const ratlineMm = d0 + d1;

      let crossings = 0;
      if (a0 && a1) {
        if (segsProperlyCrossMm(p0x, p0y, a0.xMm, a0.yMm, p1x, p1y, a1.xMm, a1.yMm)) {
          crossings += 1;
        }
      }
      // Check backwards ratline running straight across the opposite pad of this same passive
      if (a0 && a0.dist > 0.3 && pointToSegDistMm(p1x, p1y, p0x, p0y, a0.xMm, a0.yMm) < 0.25) {
        crossings += 1;
      }
      if (a1 && a1.dist > 0.3 && pointToSegDistMm(p0x, p0y, p1x, p1y, a1.xMm, a1.yMm) < 0.25) {
        crossings += 1;
      }

      const cost = ratlineMm + crossings * 2.5 - (gndInPour ? 1.5 : 0);
      return { angleDeg: ang, ratlineMm, crossings, gndInPour, cost };
    };

    const baseEval = evalAngle(curRot, true)!;
    let bestRotEval: AngleEval | null = null;
    for (const ang of [0, 90, 180, 270]) {
      if (ang === curRot) continue;
      const ev = evalAngle(ang, false);
      if (!ev) continue;
      if (!bestRotEval || ev.cost < bestRotEval.cost) {
        bestRotEval = ev;
      }
    }

    let rotateCandidate: SinglePartRotateCandidate | undefined;
    if (bestRotEval) {
      const denom = Math.max(0.25, Math.abs(baseEval.cost));
      const improvementPct = ((baseEval.cost - bestRotEval.cost) / denom) * 100;
      const eliminatedCrossing = bestRotEval.crossings < baseEval.crossings;
      const gainedPour = !baseEval.gndInPour && bestRotEval.gndInPour;
      if (eliminatedCrossing || improvementPct >= 15 || gainedPour) {
        const reasons: string[] = [];
        if (eliminatedCrossing) {
          reasons.push(`消除飞线交叉 (${baseEval.crossings}→${bestRotEval.crossings})`);
        }
        if (bestRotEval.ratlineMm < baseEval.ratlineMm - 0.15) {
          reasons.push(`飞线缩短 ${baseEval.ratlineMm.toFixed(2)}→${bestRotEval.ratlineMm.toFixed(2)}mm`);
        }
        if (gainedPour) reasons.push('GND 焊盘对齐同层铺铜');
        if (reasons.length === 0) reasons.push(`综合评分提升 ${Math.round(improvementPct)}%`);

        rotateCandidate = {
          angleDeg: bestRotEval.angleDeg,
          ratlineBeforeMm: r4(baseEval.ratlineMm),
          ratlineAfterMm: r4(bestRotEval.ratlineMm),
          crossingsBefore: baseEval.crossings,
          crossingsAfter: bestRotEval.crossings,
          gndInPourAfter: bestRotEval.gndInPour,
          improvementPct: r2(improvementPct),
          reason: reasons.join('，'),
        };
      }
    }

    // (b) Find top-3 empty pockets P1..P3 inside `pocketRadiusMm`
    const pockets = obsIndex.findPartPockets({
      ref: part.ref,
      nearMm: [cxMm, cyMm],
      radiusMm: pocketRadiusMm,
      strideMm: pocketStrideMm,
      anglesDeg: [0, 90, 180, 270],
      layer,
      limit: 3,
    });

    if (!rotateCandidate && pockets.length === 0) continue;

    // Estimate corridor width freed at original location if this passive slides away
    const selfPadKeys = new Set(part.pins.map((p) => `${part.ref}.${p.number}`));
    const spanProbe = obsIndex.minSegmentClearance({
      layer,
      x1Mm: part.pins[0].xNm / 1e6,
      y1Mm: part.pins[0].yNm / 1e6,
      x2Mm: part.pins[1].xNm / 1e6,
      y2Mm: part.pins[1].yNm / 1e6,
      widthMm: 0.05,
      net: '',
      searchRadiusMm: 1.5,
      ignorePadKeys: selfPadKeys,
    });
    const corridorFreedMm = r4(
      Math.max(Math.min(cand.wMm, cand.hMm), Math.min(2.5, Math.max(0, spanProbe.clearanceMm) * 2)),
    );

    const preferRotate =
      Boolean(rotateCandidate) &&
      (rotateCandidate!.crossingsAfter < rotateCandidate!.crossingsBefore ||
        pockets.length === 0 ||
        rotateCandidate!.improvementPct >= 25);
    const recommendedAction: 'rotate' | 'relocate' = preferRotate ? 'rotate' : 'relocate';

    const p1 = pockets[0];
    let summary: string;
    if (recommendedAction === 'rotate' && rotateCandidate) {
      summary = p1
        ? `建议优先原地旋转 ${part.ref} 至 ${rotateCandidate.angleDeg}°（${rotateCandidate.reason}）；若仍受阻可移至空口袋 P1(${p1.xMm.toFixed(2)}, ${p1.yMm.toFixed(2)}, ${p1.angleDeg}°, ${p1.reason})，原位释放约 ${corridorFreedMm.toFixed(2)}mm 走廊。`
        : `建议原地旋转 ${part.ref} 至 ${rotateCandidate.angleDeg}°（${rotateCandidate.reason}）。`;
    } else if (p1) {
      summary = `建议将 ${part.ref} 移至空口袋 P1(${p1.xMm.toFixed(2)}, ${p1.yMm.toFixed(2)}, ${p1.angleDeg}°)（${p1.reason}），原位可释放约 ${corridorFreedMm.toFixed(2)}mm 走线走廊${
        rotateCandidate ? `；亦可先原地旋转至 ${rotateCandidate.angleDeg}°（${rotateCandidate.reason}）` : ''
      }。`;
    } else {
      summary = `建议调整 ${part.ref}（当前 ${curRot}°）。`;
    }

    const priorityScore =
      (cand.directlyOnUnresolvedNet ? 20 : 0) +
      (rotateCandidate ? 15 + Math.min(20, rotateCandidate.improvementPct * 0.4) : 0) +
      (p1 ? Math.max(0, p1.affinityScore) * 0.5 : 0) -
      cand.distToHotspotMm * 3;

    hints.push({
      priority: priorityScore,
      hint: {
        ref: part.ref,
        xMm: r4(cxMm),
        yMm: r4(cyMm),
        rotationDeg: curRot,
        layer,
        wMm: r4(cand.wMm),
        hMm: r4(cand.hMm),
        nets,
        nearUnresolvedNets: cand.nearUnresolvedNets,
        distToHotspotMm: cand.distToHotspotMm,
        corridorFreedMm,
        recommendedAction,
        ...(rotateCandidate ? { rotateCandidate } : {}),
        pockets,
        summary,
      },
    });
  }

  hints.sort((a, b) => b.priority - a.priority);
  return hints.slice(0, limit).map((h) => h.hint);
}
