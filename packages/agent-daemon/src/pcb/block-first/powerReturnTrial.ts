import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { boxInsideBoardPolygonNm } from '../boardGeometry.js';
import { resolveEffectiveDesignRules } from '../designRules.js';
import { applyPatchToSceneInMemory, runLocalPatchDifftest } from '../localDifftest.js';
import { isGndNetName, resolveNetRoutingRule } from '../localStageService.js';
import { isPowerRailNet } from '../macroWorkOrder.js';
import type { BlockLocalVia, PlacedModuleBlock } from '../moduleBlock.js';
import { BoardObstacleIndex } from '../obstacleIndex.js';
import { normalizeRefKey as refKey, validatePcbPatchOffline } from '../pcbPatch.js';
import {
  resolveDefaultGndPourLayers,
  resolveDefaultRoutingLayers,
  type Scene,
} from '../scene.js';
import { inheritCopper } from './copperBudget.js';
import { combine, copperOf, type Copper } from './jointEscape.js';
import { checkPackConnectivity, type PackConnection } from './packConnectivity.js';
import { buildRoute3DPatchFromScene, planIncrementalNetConnections } from './patchBuilders.js';

export type PowerReturnSolver = typeof buildRoute3DPatchFromScene;

export interface SealedPowerPad {
  net: string;
  pad: string;
  block: string;
  offender?: string;
}

export interface PowerRailDetail {
  net: string;
  total_pads: number;
  anchor_pads: number;
  trunk_verified: boolean;
  full_verified: boolean;
  trunk_open_connections: number;
  full_open_connections: number;
  open_islands: number;
  unverified_reason?: string;
}

export interface PowerTrialReport {
  status: 'verified' | 'partial' | 'blocked' | 'skipped';
  rails_requested: string[];
  /** Rails whose COMPLETE pad set (all unambiguous pads across the board) is verified connected. */
  rails_verified: string[];
  open_rails: string[];
  /** Remaining open connections across the FULL pad set of all requested rails. */
  open_connections: number;
  verified_connections: number;
  /** Per-block anchor trunk verification (fast early-search metric, separated from full-net proof). */
  trunk_verified_rails: string[];
  trunk_open_connections: number;
  full_verified_rails: string[];
  full_open_rails: string[];
  full_open_connections: number;
  unverified_rails: Array<{ net: string; reason: string }>;
  rail_details: PowerRailDetail[];
  sealed_power_pads: SealedPowerPad[];
  rejected: Array<{ net: string; reason: string }>;
  added_segments: number;
  added_vias: number;
  elapsed_ms: number;
  timed_out: boolean;
}

export type ReturnEvidenceLevel =
  | 'plane_geometry_probe'
  | 'sandbox_probe_only'
  | 'saved_copper_verified'
  | 'skipped';

export interface ReturnTrialReport {
  mode: 'plane_4l_plus' | 'trunk_2l';
  status: 'verified' | 'degraded' | 'blocked' | 'skipped';
  /** Explicit separation between 4L pre-pour geometric plane probe, sandbox-only feasibility probe, and persisted verified copper. */
  evidence_level: ReturnEvidenceLevel;
  gnd_net?: string;
  plane_layers?: number[];
  modules_checked: number;
  gnd_islands: number;
  disconnected_modules: string[];
  missing_return_via_pockets: string[];
  isolated_gnd_pads: string[];
  plane_slot_cuts: number;
  added_segments: number;
  added_vias: number;
  persisted_segments: number;
  persisted_vias: number;
  elapsed_ms: number;
  timed_out: boolean;
}

export interface PowerReturnSummary {
  power: PowerTrialReport;
  gnd_return: ReturnTrialReport;
  hard_errors: string[];
  elapsed_ms: number;
}

export interface PowerReturnInput {
  scene: Scene;
  placed: PlacedModuleBlock[];
  constraints?: PcbConstraints | null;
  brief?: PcbBrief | null;
  powerNets?: string[];
  criticalPowerNets?: string[];
  /** Optional schematic-verified full pad map (`net -> ref.pin[]`) for full-net power rail auditing. */
  expected?: Map<string, string[]>;
  /** Persist validated 2L GND return copper into the returned patch & checkpoint bundles (default true). */
  persistReturnCopper?: boolean;
  layers?: number[];
  budgetMs?: number;
  protectedNets?: readonly string[];
  protectedPrimitiveIds?: readonly string[];
  seamVias?: ReadonlyArray<BlockLocalVia>;
  workspaceDir?: string;
  /** Maximum remaining copper ops allowed so combined patch respects live 4000-op ceiling. */
  maxCopperOps?: number;
}

export interface PowerReturnResult {
  summary: PowerReturnSummary;
  powerCopper: Copper;
  returnCopper: Copper;
  powerBundles: Array<{ blockId: string; copper: Copper }>;
  returnBundles: Array<{ blockId: string; copper: Copper }>;
  verifiedPowerGroups: PackConnection[];
}

function isOutOfBoardDnp(scene: Scene, part: Scene['parts'][number]): boolean {
  if (part.addIntoBom !== false) return false;
  const b = scene.board;
  return part.xNm < b.minXNm || part.xNm > b.maxXNm || part.yNm < b.minYNm || part.yNm > b.maxYNm;
}

/**
 * Discover cross-block non-GND power rails and their per-block trunk anchor pins.
 * Each block contributing to a rail contributes its primary anchor pin(s) so trunk verification
 * proves real inter-block power continuity rather than trivial same-pad self loops.
 */
export function discoverCrossBlockPowerRails(input: {
  scene: Scene;
  placed: Pick<PlacedModuleBlock, 'blockId' | 'partsWorld'>[];
  brief?: PcbBrief | null;
  explicitPowerNets?: string[];
  criticalPowerNets?: string[];
  expected?: Map<string, string[]>;
}): {
  rails: Map<
    string,
    {
      blocks: string[];
      anchorPins: string[];
      fullPins: string[];
      ambiguousFullPins: boolean;
      allPads: Array<{ block: string; padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>;
    }
  >;
  unverifiedCriticalRails: Array<{ net: string; reason: string }>;
  gndNet: string | undefined;
  gndAnchorsByBlock: Map<string, Array<{ padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>>;
} {
  const { scene, placed, brief, explicitPowerNets, criticalPowerNets, expected } = input;
  const owner = new Map<string, string>();
  for (const b of placed) {
    for (const pw of b.partsWorld) {
      owner.set(refKey(pw.ref), b.blockId);
    }
  }
  const mergedExplicit = [...(explicitPowerNets ?? []), ...(criticalPowerNets ?? [])];
  const explicitSet = new Set(mergedExplicit.map((n) => n.trim().toUpperCase()).filter(Boolean));
  const briefPowerSet = new Set<string>([
    ...(brief?.modules.flatMap((m) => m.power_domains) ?? []),
    ...(brief?.nets.filter((n) => n.signal_class === 'power_rail').map((n) => n.name) ?? []),
  ].map((n) => n.trim().toUpperCase()));
  const briefGndSet = new Set<string>(
    (brief?.nets.filter((n) => n.signal_class === 'power_gnd').map((n) => n.name) ?? []).map((n) =>
      n.trim().toUpperCase(),
    ),
  );

  const rawByNet = new Map<
    string,
    Array<{ block: string; padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>
  >();
  const allBoardPadsByNet = new Map<string, string[]>();
  const pinNameCount = new Map<string, number>();
  for (const part of scene.parts) {
    if (isOutOfBoardDnp(scene, part)) continue;
    const rk = refKey(part.ref);
    for (const pin of part.pins) {
      const pNum = pin.number?.trim();
      if (!pNum) continue;
      const pk = `${rk}.${pNum}`;
      pinNameCount.set(pk, (pinNameCount.get(pk) ?? 0) + 1);
      const net = pin.net?.trim();
      if (net) {
        const arr = allBoardPadsByNet.get(net) ?? [];
        arr.push(pk);
        allBoardPadsByNet.set(net, arr);
      }
    }
  }

  const gndNetCounts = new Map<string, number>();
  const gndAnchorsByBlock = new Map<
    string,
    Array<{ padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>
  >();

  for (const part of scene.parts) {
    if (isOutOfBoardDnp(scene, part)) continue;
    const rk = refKey(part.ref);
    const block = owner.get(rk);
    if (!block) continue;
    for (const pin of part.pins) {
      const net = pin.net?.trim();
      const pNum = pin.number?.trim();
      if (!net || !pNum) continue;
      const padKey = `${rk}.${pNum}`;
      const netUpper = net.toUpperCase();
      if (isGndNetName(net) || briefGndSet.has(netUpper)) {
        gndNetCounts.set(net, (gndNetCounts.get(net) ?? 0) + 1);
        const list = gndAnchorsByBlock.get(block) ?? [];
        list.push({ padKey, part, pin });
        gndAnchorsByBlock.set(block, list);
        continue;
      }
      const isRail = explicitSet.has(netUpper) || briefPowerSet.has(netUpper) || isPowerRailNet(net);
      if (!isRail) continue;
      const list = rawByNet.get(net) ?? [];
      list.push({ block, padKey, part, pin });
      rawByNet.set(net, list);
    }
  }

  // Pick primary GND net (highest pad count)
  const gndNet = [...gndNetCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];

  const rails = new Map<
    string,
    {
      blocks: string[];
      anchorPins: string[];
      fullPins: string[];
      ambiguousFullPins: boolean;
      allPads: Array<{ block: string; padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>;
    }
  >();

  for (const [net, pads] of [...rawByNet.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byBlock = new Map<string, typeof pads>();
    for (const p of pads) {
      const arr = byBlock.get(p.block) ?? [];
      arr.push(p);
      byBlock.set(p.block, arr);
    }
    const blocks = [...byBlock.keys()].sort();
    // Require cross-block rail (>= 2 blocks) unless explicitly requested via powerNets/criticalPowerNets with >= 2 unique pads
    if (blocks.length < 2 && !explicitSet.has(net.toUpperCase())) continue;
    const anchorPins: string[] = [];
    for (const bId of blocks) {
      const bPads = byBlock.get(bId)!;
      // Prefer IC / connector / regulator pins (>= 3 pins or U/J/Q prefix) with unique ref.pin names
      const sorted = [...bPads].sort((a, b) => {
        const score = (x: typeof a) =>
          (pinNameCount.get(x.padKey) === 1 ? 100 : 0) +
          (x.part.pins.length >= 3 ? 20 : 0) +
          (/^(?:U|J|P|CN|Q|L|F)/i.test(x.part.ref) ? 10 : 0);
        return score(b) - score(a) || a.padKey.localeCompare(b.padKey);
      });
      const uniqueFirst = sorted.find((x) => pinNameCount.get(x.padKey) === 1);
      if (uniqueFirst) anchorPins.push(uniqueFirst.padKey);
    }
    // Build COMPLETE unambiguous pad list across the entire board for full-net verification
    const boardPins = allBoardPadsByNet.get(net) ?? pads.map((x) => x.padKey);
    const uniqueBoardPins = [...new Set(boardPins.filter((pk) => pinNameCount.get(pk) === 1))].sort();
    const expPins = expected?.get(net);
    const expectedMismatch = Boolean(
      expPins &&
        (expPins.length !== uniqueBoardPins.length || expPins.some((p) => !uniqueBoardPins.includes(p))),
    );
    const ambiguousFullPins =
      expectedMismatch ||
      boardPins.some((pk) => (pinNameCount.get(pk) ?? 0) !== 1);
    const fullPins = expPins ? [...new Set(expPins)].sort() : uniqueBoardPins;

    if (anchorPins.length < 2) {
      // Fallback: if explicit single-block power rail has >=2 unique pads, take top 2 anchors
      const uniqueAll = pads.filter((x) => pinNameCount.get(x.padKey) === 1);
      const dedup = [...new Set(uniqueAll.map((x) => x.padKey))].sort();
      if (dedup.length >= 2) {
        rails.set(net, {
          blocks,
          anchorPins: dedup.slice(0, 4),
          fullPins: fullPins.length >= 2 ? fullPins : dedup,
          ambiguousFullPins,
          allPads: pads,
        });
      }
      continue;
    }
    rails.set(net, {
      blocks,
      anchorPins: [...new Set(anchorPins)].sort(),
      fullPins: fullPins.length >= 2 ? fullPins : [...new Set(anchorPins)].sort(),
      ambiguousFullPins,
      allPads: pads,
    });
  }

  // P0-3: Audit every declared critical power rail BEFORE routing — skipping is NEVER treated as zero gap!
  const unverifiedCriticalRails: Array<{ net: string; reason: string }> = [];
  const railNameByUpper = new Map<string, string>();
  for (const n of rails.keys()) railNameByUpper.set(n.toUpperCase(), n);
  for (const rawCrit of criticalPowerNets ?? []) {
    const crit = String(rawCrit ?? '').trim();
    if (!crit) continue;
    const matched = railNameByUpper.get(crit.toUpperCase());
    if (!matched) {
      const boardPads = [...allBoardPadsByNet.entries()].find(([k]) => k.toUpperCase() === crit.toUpperCase())?.[1];
      if (!boardPads || boardPads.length === 0) {
        unverifiedCriticalRails.push({ net: crit, reason: 'missing_from_scene' });
      } else if (boardPads.length < 2) {
        unverifiedCriticalRails.push({ net: crit, reason: 'single_pad_or_unassigned' });
      } else {
        unverifiedCriticalRails.push({ net: crit, reason: 'ambiguous_or_unassigned_pads' });
      }
    } else if (rails.get(matched)!.ambiguousFullPins) {
      unverifiedCriticalRails.push({ net: matched, reason: 'ambiguous_or_schematic_mismatch' });
    }
  }

  return { rails, unverifiedCriticalRails, gndNet, gndAnchorsByBlock };
}

/**
 * Coarse 2D reference-plane continuity check for 4-8 layer boards with a dedicated inner GND plane.
 * Detects board cutout slots and dense foreign-net via/PTH anti-pad walls that bisect the plane
 * and disconnect a module's GND return anchor from the rest of the reference plane.
 */
function auditInnerGndPlaneContinuity(
  scene: Scene,
  gndNet: string,
  gndAnchorsByBlock: Map<string, Array<{ padKey: string; part: Scene['parts'][number]; pin: Scene['parts'][number]['pins'][number] }>>,
  planeLayers: number[],
): {
  gndIslands: number;
  disconnectedModules: string[];
  planeSlotCuts: number;
} {
  const b = scene.board;
  const wMm = (b.maxXNm - b.minXNm) / 1e6;
  const hMm = (b.maxYNm - b.minYNm) / 1e6;
  if (!(wMm > 1 && hMm > 1) || gndAnchorsByBlock.size <= 1) {
    return { gndIslands: gndAnchorsByBlock.size > 0 ? 1 : 0, disconnectedModules: [], planeSlotCuts: 0 };
  }
  const minX = b.minXNm / 1e6;
  const minY = b.minYNm / 1e6;
  const stepMm = Math.max(0.4, Math.min(1.0, Math.max(wMm, hMm) / 180));
  const cols = Math.max(4, Math.min(220, Math.ceil(wMm / stepMm)));
  const rows = Math.max(4, Math.min(220, Math.ceil(hMm / stepMm)));
  const cellW = wMm / cols;
  const cellH = hMm / rows;
  const gndUpper = gndNet.trim().toUpperCase();
  const blocked = new Uint8Array(cols * rows);
  const idx = (cx: number, cy: number) => cy * cols + cx;

  const markRectBlocked = (x1: number, y1: number, x2: number, y2: number) => {
    const c0 = Math.max(0, Math.floor((x1 - minX) / cellW));
    const c1 = Math.min(cols - 1, Math.floor((x2 - minX) / cellW));
    const r0 = Math.max(0, Math.floor((y1 - minY) / cellH));
    const r1 = Math.min(rows - 1, Math.floor((y2 - minY) / cellH));
    for (let cy = r0; cy <= r1; cy++) {
      for (let cx = c0; cx <= c1; cx++) {
        blocked[idx(cx, cy)] = 1;
      }
    }
  };

  // 1. Mark board polygon exterior & board cutout holes (inflated by 0.30 mm copper-to-edge)
  const hasPolyOrHoles = Boolean(scene.boardPolygon?.length || scene.boardHoles?.length);
  if (hasPolyOrHoles) {
    const poly = scene.boardPolygon?.length
      ? scene.boardPolygon
      : [
          { xNm: b.minXNm, yNm: b.minYNm },
          { xNm: b.maxXNm, yNm: b.minYNm },
          { xNm: b.maxXNm, yNm: b.maxYNm },
          { xNm: b.minXNm, yNm: b.maxYNm },
        ];
    const holes = scene.boardHoles ?? [];
    for (let cy = 0; cy < rows; cy++) {
      const yNm = Math.round((minY + (cy + 0.5) * cellH) * 1e6);
      for (let cx = 0; cx < cols; cx++) {
        const xNm = Math.round((minX + (cx + 0.5) * cellW) * 1e6);
        const probeBox = { minXNm: xNm - 50_000, minYNm: yNm - 50_000, maxXNm: xNm + 50_000, maxYNm: yNm + 50_000 };
        if (!boxInsideBoardPolygonNm(probeBox, poly, holes, 250_000)) {
          blocked[idx(cx, cy)] = 1;
        }
      }
    }
  }

  // 2. Mark foreign-net through-hole vias & PTH drills (anti-pad clearance on inner GND plane)
  const antiPadExtraMm = 0.25;
  for (const v of scene.vias ?? []) {
    const vn = (v.net ?? '').trim().toUpperCase();
    if (vn && (vn === gndUpper || isGndNetName(vn))) continue;
    const vx = v.xNm / 1e6;
    const vy = v.yNm / 1e6;
    const rad = Math.max(0.35, (v.diameterNm / 2) / 1e6 + antiPadExtraMm);
    markRectBlocked(vx - rad, vy - rad, vx + rad, vy + rad);
  }
  for (const part of scene.parts) {
    if (isOutOfBoardDnp(scene, part)) continue;
    for (const pin of part.pins) {
      if (pin.layer !== 12 && pin.layer !== 3) continue;
      const pn = (pin.net ?? '').trim().toUpperCase();
      if (pn && (pn === gndUpper || isGndNetName(pn))) continue;
      markRectBlocked(
        pin.bounds.minXNm / 1e6 - antiPadExtraMm,
        pin.bounds.minYNm / 1e6 - antiPadExtraMm,
        pin.bounds.maxXNm / 1e6 + antiPadExtraMm,
        pin.bounds.maxYNm / 1e6 + antiPadExtraMm,
      );
    }
    for (const h of part.holes ?? []) {
      const hn = (h.net ?? '').trim().toUpperCase();
      if (hn && (hn === gndUpper || isGndNetName(hn))) continue;
      markRectBlocked(
        h.bounds.minXNm / 1e6 - 0.3,
        h.bounds.minYNm / 1e6 - 0.3,
        h.bounds.maxXNm / 1e6 + 0.3,
        h.bounds.maxYNm / 1e6 + 0.3,
      );
    }
  }
  const planeLayerSet = new Set(planeLayers);
  for (const obs of scene.obstacles ?? []) {
    const isVoid = obs.type === 'BoardVoid' || obs.layer === 11;
    const isPlaneObstacle = obs.layer === 12 || obs.layer === 0 || planeLayerSet.has(obs.layer);
    if (!isVoid && !isPlaneObstacle) continue;
    if (obs.type === 'Pour' || obs.type === 'Poured' || obs.type === 'Pad') continue;
    const on = (obs.net ?? '').trim().toUpperCase();
    if (!isVoid && on && (on === gndUpper || isGndNetName(on))) continue;
    markRectBlocked(
      obs.bounds.minXNm / 1e6 - 0.2,
      obs.bounds.minYNm / 1e6 - 0.2,
      obs.bounds.maxXNm / 1e6 + 0.2,
      obs.bounds.maxYNm / 1e6 + 0.2,
    );
  }

  // 3. Connected-component flood fill across unblocked inner-plane cells
  const comp = new Int32Array(cols * rows).fill(-1);
  let nextComp = 0;
  const queue = new Int32Array(cols * rows);
  for (let start = 0; start < cols * rows; start++) {
    if (blocked[start] || comp[start] !== -1) continue;
    const cid = nextComp++;
    let head = 0, tail = 0;
    comp[start] = cid;
    queue[tail++] = start;
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % cols;
      const cy = (cur - cx) / cols;
      if (cx > 0) { const n = cur - 1; if (!blocked[n] && comp[n] === -1) { comp[n] = cid; queue[tail++] = n; } }
      if (cx + 1 < cols) { const n = cur + 1; if (!blocked[n] && comp[n] === -1) { comp[n] = cid; queue[tail++] = n; } }
      if (cy > 0) { const n = cur - cols; if (!blocked[n] && comp[n] === -1) { comp[n] = cid; queue[tail++] = n; } }
      if (cy + 1 < rows) { const n = cur + cols; if (!blocked[n] && comp[n] === -1) { comp[n] = cid; queue[tail++] = n; } }
    }
  }

  // 4. Map each module's GND anchors to nearest unblocked inner-plane cell (radius <= 2 cells)
  const blockComps = new Map<string, Set<number>>();
  for (const [blockId, anchors] of gndAnchorsByBlock) {
    const found = new Set<number>();
    for (const a of anchors) {
      const cx0 = Math.max(0, Math.min(cols - 1, Math.floor((a.pin.xNm / 1e6 - minX) / cellW)));
      const cy0 = Math.max(0, Math.min(rows - 1, Math.floor((a.pin.yNm / 1e6 - minY) / cellH)));
      let hit = comp[idx(cx0, cy0)];
      if (hit < 0) {
        outer: for (let rad = 1; rad <= 2; rad++) {
          for (let dy = -rad; dy <= rad; dy++) {
            for (let dx = -rad; dx <= rad; dx++) {
              const nx = cx0 + dx, ny = cy0 + dy;
              if (nx < 0 || nx >= cols || ny < 0 || ny >= rows) continue;
              const c = comp[idx(nx, ny)];
              if (c >= 0) { hit = c; break outer; }
            }
          }
        }
      }
      if (hit >= 0) found.add(hit);
    }
    blockComps.set(blockId, found);
  }

  // Find dominant plane component covering the most blocks
  const compCounts = new Map<number, number>();
  for (const cset of blockComps.values()) {
    for (const cid of cset) compCounts.set(cid, (compCounts.get(cid) ?? 0) + 1);
  }
  const mainComp = [...compCounts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
  const disconnectedModules: string[] = [];
  const usedComps = new Set<number>();
  for (const [blockId, cset] of blockComps) {
    if (mainComp === undefined || !cset.has(mainComp)) {
      disconnectedModules.push(blockId);
    }
    for (const cid of cset) usedComps.add(cid);
  }
  const gndIslands = Math.max(usedComps.size, disconnectedModules.length > 0 ? usedComps.size + 1 : 1);
  const planeSlotCuts = disconnectedModules.length;
  return { gndIslands, disconnectedModules: disconnectedModules.sort(), planeSlotCuts };
}

/**
 * Execute budgeted real-copper Power Trunk + GND Return trial on top of a packed & signal-routed
 * sandbox scene. Produces objective elimination evidence for `comparePacks` / `sandboxController`
 * AND clean verified power/return copper bundles for checkpoint inheritance.
 */
export async function runPowerReturnTrial(
  input: PowerReturnInput,
  runner: PowerReturnSolver = buildRoute3DPatchFromScene,
): Promise<PowerReturnResult> {
  const started = Date.now();
  const { scene, placed, constraints, brief, workspaceDir } = input;
  const totalBudgetMs = Math.max(500, Math.min(45_000, Math.round(input.budgetMs ?? 8_000)));
  const deadline = started + totalBudgetMs;
  const allowedLayers = resolveDefaultRoutingLayers(scene);
  const layers = input.layers?.length
    ? [...new Set(input.layers)].filter((l) => allowedLayers.includes(l))
    : allowedLayers;
  const effectiveLayers = layers.length > 0 ? layers : allowedLayers;
  const gndPourLayers = resolveDefaultGndPourLayers(scene);
  const innerPlaneLayers = gndPourLayers.filter((l) => l >= 15);
  const isFourLayerPlus = innerPlaneLayers.length > 0;
  const rules = {
    constraints,
    protectedNets: input.protectedNets,
    protectedPrimitiveIds: input.protectedPrimitiveIds,
  };

  const effRules = resolveEffectiveDesignRules(scene, constraints, workspaceDir);
  const { rails, unverifiedCriticalRails, gndNet, gndAnchorsByBlock } = discoverCrossBlockPowerRails({
    scene,
    placed,
    brief,
    explicitPowerNets: input.powerNets,
    criticalPowerNets: input.criticalPowerNets,
    expected: input.expected,
  });

  const railNames = [...rails.keys()];
  const powerReport: PowerTrialReport = {
    status:
      unverifiedCriticalRails.length > 0
        ? 'blocked'
        : railNames.length === 0
          ? 'skipped'
          : 'blocked',
    rails_requested: railNames,
    rails_verified: [],
    open_rails: [],
    open_connections: 0,
    verified_connections: 0,
    trunk_verified_rails: [],
    trunk_open_connections: 0,
    full_verified_rails: [],
    full_open_rails: [],
    full_open_connections: 0,
    unverified_rails: [...unverifiedCriticalRails],
    rail_details: [],
    sealed_power_pads: [],
    rejected: [],
    added_segments: 0,
    added_vias: 0,
    elapsed_ms: 0,
    timed_out: false,
  };

  let powerCopper: Copper = combine([]);
  const powerBundles: Array<{ blockId: string; copper: Copper }> = [];
  const verifiedPowerGroups: PackConnection[] = [];
  const hardErrors: string[] = [];

  // P0-3: Any declared critical power rail that could not even be found or verified on the board is ALWAYS a hard error!
  if (unverifiedCriticalRails.length > 0) {
    hardErrors.push(
      `关键供电轨无法核验（禁止跳过当零缺口）：${unverifiedCriticalRails.map((u) => `${u.net}(${u.reason})`).join(', ')}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Phase 1: Power Trunk Real-Copper Trial (~65% of budget)
  // ---------------------------------------------------------------------------
  let postPowerScene = scene;
  if (railNames.length > 0) {
    const pStart = Date.now();
    // Pre-check whether signal routing already sealed any power pad dead!
    const preIdx = new BoardObstacleIndex(scene, {
      protectedNets: input.protectedNets,
      protectedPrimitiveIds: input.protectedPrimitiveIds,
    });
    const sealedSet = new Set<string>();
    const recordSealed = (hit: SealedPowerPad) => {
      const k = `${hit.net}\0${hit.pad}`;
      if (sealedSet.has(k)) return;
      sealedSet.add(k);
      powerReport.sealed_power_pads.push(hit);
    };

    const netWidthsMm: Record<string, number> = {};
    const netClearancesMm: Record<string, number> = {};
    const clearanceMap: Record<string, number> = {};
    for (const net of railNames) {
      const r = resolveNetRoutingRule(net, {
        constraints,
        effectiveRules: effRules,
        usePowerSmartDefault: true,
      });
      const effWidth = Math.max(0.25, effRules.minTrackWidthMm, r.widthMm);
      const effClear = Math.max(effRules.defaultClearanceMm, r.clearanceMm);
      netWidthsMm[net] = effWidth;
      netClearancesMm[net] = effClear;
      clearanceMap[net] = effClear;
      for (const pad of rails.get(net)!.allPads) {
        const wMm = Math.max(0.2, (pad.pin.bounds.maxXNm - pad.pin.bounds.minXNm) / 1e6);
        const hMm = Math.max(0.2, (pad.pin.bounds.maxYNm - pad.pin.bounds.minYNm) / 1e6);
        const esc = preIdx.checkPadEscape({
          ref: pad.part.ref,
          pin: pad.pin.number,
          net,
          layer: pad.pin.layer,
          xMm: pad.pin.xNm / 1e6,
          yMm: pad.pin.yNm / 1e6,
          wMm,
          hMm,
          requiredCorridorMm: Math.min(effWidth, Math.max(0.15, Math.min(wMm, hMm))),
          clearanceMm: effClear,
        });
        if (esc.blocked) {
          // On multi-layer boards, allow escape if a nearby via pocket exists for this power pad
          let canViaEscape = false;
          if (effectiveLayers.length > 1) {
            const vp = preIdx.findViaPockets({
              bboxMm: [
                pad.pin.xNm / 1e6 - 2.0,
                pad.pin.yNm / 1e6 - 2.0,
                pad.pin.xNm / 1e6 + 2.0,
                pad.pin.yNm / 1e6 + 2.0,
              ],
              net,
              diameterMm: Math.max(0.45, r.viaDiameterMm),
              holeMm: Math.max(0.2, r.viaHoleMm),
              clearanceMm: effClear,
              nearMm: [pad.pin.xNm / 1e6, pad.pin.yNm / 1e6],
              limit: 1,
            });
            canViaEscape = vp.pockets.length > 0;
          }
          if (!canViaEscape) {
            recordSealed({
              net,
              pad: pad.padKey,
              block: pad.block,
              offender: esc.blockers[0]?.net || esc.blockers[0]?.ref,
            });
          }
        }
      }
    }

    const powerBudgetMs = Math.max(
      400,
      Math.floor(totalBudgetMs * (isFourLayerPlus ? 0.85 : 0.65)),
    );
    const trunkPowerGroups: PackConnection[] = railNames.map((net) => ({
      net,
      pins: rails.get(net)!.anchorPins,
    }));
    const fullPowerGroups: PackConnection[] = railNames.map((net) => ({
      net,
      pins: rails.get(net)!.fullPins,
    }));

    // Check which rails already have COMPLETE full-net connectivity vs still need routing
    const preFullConn = checkPackConnectivity({
      scene,
      patch: {},
      placed,
      required: fullPowerGroups,
      rules,
    });
    const alreadyClosed = new Set(railNames.filter((n) => !preFullConn.report.failed_nets.includes(n)));
    const needRouteRails = railNames.filter((n) => !alreadyClosed.has(n));

    let candidateCopper: Copper = combine([]);
    if (needRouteRails.length > 0 && powerBudgetMs >= 300) {
      try {
        const res = await runner(
          scene,
          {
            nets: needRouteRails,
            layers: effectiveLayers,
            timeout_ms: powerBudgetMs,
            probe_mode: true,
            incremental: true,
            protect_unrouted_escapes: true,
            allow_fine_pitch_neck_down: true,
            corner_style: 'none',
            track_width_mm: 0.3,
            clearance_mm: 0.15,
            net_widths_mm: netWidthsMm,
            net_clearances_mm: netClearancesMm,
            protected_nets: input.protectedNets,
            protected_primitive_ids: input.protectedPrimitiveIds,
          },
          workspaceDir,
        );
        powerReport.timed_out = Boolean(res.budgetStopped || res.fallbackTimedOut);
        const rawCopper = copperOf(res.patch);
        const validSet = new Set(needRouteRails);
        candidateCopper = {
          addTracks: rawCopper.addTracks.filter(
            (t) => validSet.has(t.net) && effectiveLayers.includes(t.layer),
          ),
          addVias: rawCopper.addVias.filter((v) => validSet.has(v.net)),
        };
      } catch (err) {
        const msg = String(err).slice(0, 200);
        powerReport.timed_out = /timed?\s*out|timeout|ETIMEDOUT/i.test(msg);
        for (const n of needRouteRails) {
          powerReport.rejected.push({ net: n, reason: powerReport.timed_out ? 'timeout' : msg });
        }
      }
    }

    // Per-rail independent validation loop (reject offending rails cleanly without poisoning clean rails)
    const excludedRails = new Set<string>();
    const rejectRail = (net: string, reason: string) => {
      if (!rails.has(net) || excludedRails.has(net)) return;
      excludedRails.add(net);
      powerReport.rejected.push({ net, reason });
    };

    for (;;) {
      const prevExcluded = excludedRails.size;
      const activeCopper: Copper = {
        addTracks: candidateCopper.addTracks.filter((t) => !excludedRails.has(t.net)),
        addVias: candidateCopper.addVias.filter((v) => !excludedRails.has(v.net)),
      };
      const hasOps = activeCopper.addTracks.length > 0 || activeCopper.addVias.length > 0;
      if (hasOps) {
        const dt = runLocalPatchDifftest({
          scene,
          patch: activeCopper,
          ...rules,
          defaultClearanceMm: 0.15,
          netClearancesMm: clearanceMap,
          allowViaEscape: effectiveLayers.length > 1,
        });
        for (const d of dt.d1NewShorts) {
          if (d.netA && rails.has(d.netA)) rejectRail(d.netA, 'power_short');
          if (d.netB && rails.has(d.netB)) rejectRail(d.netB, 'power_short');
        }
        for (const d of dt.d3ProtectedViolations) {
          if (d.net && rails.has(d.net)) rejectRail(d.net, 'protected_copper');
        }
        for (const d of dt.d2SelfSealing) {
          if (d.offendingNet && rails.has(d.offendingNet)) rejectRail(d.offendingNet, 'sealed_pad');
        }
        const val = validatePcbPatchOffline(scene, activeCopper, { minClearanceMm: 0.15 });
        if (!val.ok && prevExcluded === excludedRails.size) {
          for (const n of needRouteRails) rejectRail(n, val.errors[0] ?? 'power_validation');
        }
        if (excludedRails.size !== prevExcluded) continue;

        // Enforce optional live-write maxCopperOps ceiling atomically per whole rail
        if (typeof input.maxCopperOps === 'number' && Number.isFinite(input.maxCopperOps)) {
          const placedRailHolder: PlacedModuleBlock[] = [
            {
              ...placed[0],
              localTracksWorld: activeCopper.addTracks,
              localViasWorld: activeCopper.addVias,
              localCopperSource: 'joint_escape',
            },
          ];
          const inh = inheritCopper(
            {
              scene,
              placedBlocks: placedRailHolder,
              boardBoundsNm: scene.board,
              boardPolygonNm: scene.boardPolygon,
              boardHolesNm: scene.boardHoles,
              clearanceMm: 0.15,
              resolveNetClearanceMm: (n) => clearanceMap[n] ?? 0.15,
            },
            undefined,
            Math.max(100, input.maxCopperOps),
          );
          for (const drop of inh.summary.droppedNets) {
            rejectRail(drop.net, 'inheritance: ' + drop.reason);
          }
          if (excludedRails.size !== prevExcluded) continue;
          powerCopper = {
            addTracks: inh.placedBlocks[0].localTracksWorld,
            addVias: inh.placedBlocks[0].localViasWorld,
          };
        } else {
          powerCopper = activeCopper;
        }
      } else {
        powerCopper = combine([]);
      }
      break;
    }

    // Verify BOTH trunk (per-block anchor) AND full-net (every unambiguous pad) connectivity!
    const postTrunkConn = checkPackConnectivity({
      scene,
      patch: powerCopper,
      placed,
      required: trunkPowerGroups,
      rules,
    });
    const postFullConn = checkPackConnectivity({
      scene,
      patch: powerCopper,
      placed,
      required: fullPowerGroups,
      rules,
    });
    const failedTrunkSet = new Set(postTrunkConn.report.failed_nets);
    const failedFullSet = new Set(postFullConn.report.failed_nets);
    // Drop copper only for rails that failed even trunk connectivity (keep partial copper of trunk-closed rails
    // if full-net only lacks a tail pad? Wait: for clean checkpoint semantics, keep copper of rails that at least
    // closed their cross-block trunk and passed D1/D2/D3 + rule validation; drop rails that failed even trunk!)
    const failedEvenTrunk = needRouteRails.filter((n) => failedTrunkSet.has(n));
    if (failedEvenTrunk.length > 0) {
      const incSet = new Set(failedEvenTrunk);
      powerCopper = {
        addTracks: powerCopper.addTracks.filter((t) => !incSet.has(t.net)),
        addVias: powerCopper.addVias.filter((v) => !incSet.has(v.net)),
      };
      for (const n of failedEvenTrunk) {
        if (!excludedRails.has(n)) {
          powerReport.rejected.push({ net: n, reason: powerReport.timed_out ? 'timeout' : 'power_open' });
        }
      }
    }

    // Re-measure full & trunk islands on final kept `powerCopper`
    const finalTrunk = checkPackConnectivity({
      scene,
      patch: powerCopper,
      placed,
      required: trunkPowerGroups,
      rules,
    });
    const finalFull = checkPackConnectivity({
      scene,
      patch: powerCopper,
      placed,
      required: fullPowerGroups,
      rules,
    });
    const finalTrunkFailed = new Set(finalTrunk.report.failed_nets);
    const finalFullFailed = new Set(finalFull.report.failed_nets);
    const fullIssueByNet = new Map(finalFull.report.issues.map((iss) => [iss.net, iss]));
    const trunkIssueByNet = new Map(finalTrunk.report.issues.map((iss) => [iss.net, iss]));
    const unverifiedByNet = new Map(unverifiedCriticalRails.map((u) => [u.net.toUpperCase(), u.reason]));

    let trunkOpenTotal = 0;
    let fullOpenTotal = 0;
    let fullVerifiedConns = 0;

    for (const net of railNames) {
      const info = rails.get(net)!;
      const trunkOk = !finalTrunkFailed.has(net);
      const unvReason = unverifiedByNet.get(net.toUpperCase());
      const fullOk = !finalFullFailed.has(net) && !info.ambiguousFullPins && !unvReason;
      const trunkIss = trunkIssueByNet.get(net);
      const fullIss = fullIssueByNet.get(net);
      const trunkConns = Math.max(0, info.anchorPins.length - 1);
      const fullConns = Math.max(0, info.fullPins.length - 1);
      const trunkOpen = trunkOk
        ? 0
        : trunkIss
          ? Math.max(1, trunkIss.islands.length + trunkIss.missing.length + trunkIss.ambiguous.length - 1)
          : trunkConns;
      const fullOpen = fullOk
        ? 0
        : fullIss
          ? Math.max(1, fullIss.islands.length + fullIss.missing.length + fullIss.ambiguous.length - 1)
          : Math.max(1, fullConns);
      const openIslands = fullOk ? 1 : Math.max(2, fullIss?.islands.length ?? 2);

      trunkOpenTotal += trunkOpen;
      fullOpenTotal += fullOpen;
      fullVerifiedConns += Math.max(0, fullConns - fullOpen);

      if (trunkOk) powerReport.trunk_verified_rails.push(net);
      if (fullOk) {
        powerReport.full_verified_rails.push(net);
        powerReport.rails_verified.push(net);
        verifiedPowerGroups.push({ net, pins: info.fullPins });
      } else {
        powerReport.full_open_rails.push(net);
        powerReport.open_rails.push(net);
        if (trunkOk) {
          // Record the proven trunk subgroup explicitly without falsely claiming full-net verification!
          verifiedPowerGroups.push({ net, pins: info.anchorPins });
        }
      }

      powerReport.rail_details.push({
        net,
        total_pads: info.fullPins.length,
        anchor_pads: info.anchorPins.length,
        trunk_verified: trunkOk,
        full_verified: fullOk,
        trunk_open_connections: trunkOpen,
        full_open_connections: fullOpen,
        open_islands: openIslands,
        ...(unvReason ? { unverified_reason: unvReason } : {}),
      });
    }

    powerReport.trunk_open_connections = trunkOpenTotal;
    powerReport.full_open_connections = fullOpenTotal;
    powerReport.open_connections = fullOpenTotal;
    powerReport.verified_connections = fullVerifiedConns;
    powerReport.added_segments = powerCopper.addTracks.reduce((s, t) => s + Math.max(0, t.pointsMm.length - 1), 0);
    powerReport.added_vias = powerCopper.addVias.length;
    powerReport.elapsed_ms = Date.now() - pStart;
    powerReport.status =
      powerReport.sealed_power_pads.length > 0 || unverifiedCriticalRails.length > 0
        ? 'blocked'
        : powerReport.full_open_rails.length === 0
          ? 'verified'
          : powerReport.full_verified_rails.length > 0 || powerReport.trunk_verified_rails.length > 0
            ? 'partial'
            : 'blocked';

    if (powerCopper.addTracks.length > 0 || powerCopper.addVias.length > 0) {
      postPowerScene = applyPatchToSceneInMemory(scene, powerCopper);
      if (placed.length > 0) {
        powerBundles.push({ blockId: placed[0].blockId, copper: powerCopper });
      }
    }

    // Hard elimination checks for power: sealed pads OR critical power rail not FULL-NET verified!
    if (powerReport.sealed_power_pads.length > 0) {
      const sample = powerReport.sealed_power_pads
        .slice(0, 3)
        .map((s) => `${s.pad}(${s.net})`)
        .join(', ');
      hardErrors.push(`供电焊盘失去逃逸出口：${sample}`);
    }
    const fullVerifiedUpper = new Set(powerReport.full_verified_rails.map((n) => n.toUpperCase()));
    const unvCritUpper = new Set(unverifiedCriticalRails.map((u) => u.net.toUpperCase()));
    const critPowerOpen = (input.criticalPowerNets ?? []).filter((n) => {
      const u = String(n ?? '').trim().toUpperCase();
      return u && !unvCritUpper.has(u) && !fullVerifiedUpper.has(u);
    });
    if (critPowerOpen.length > 0) {
      const details = critPowerOpen
        .map((n) => {
          const d = powerReport.rail_details.find((x) => x.net.toUpperCase() === n.toUpperCase());
          return d ? `${d.net}(缺${d.full_open_connections}连接/${d.total_pads}焊盘)` : n;
        })
        .join(', ');
      hardErrors.push(`关键供电轨整网未全通：${details}`);
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: GND Return Continuity Audit (4L+ plane) or Return Trunk Trial (2L)
  // ---------------------------------------------------------------------------
  const rStart = Date.now();
  const persistReturn = input.persistReturnCopper !== false;
  let returnCopper: Copper = combine([]);
  const returnBundles: Array<{ blockId: string; copper: Copper }> = [];
  const returnReport: ReturnTrialReport = {
    mode: isFourLayerPlus ? 'plane_4l_plus' : 'trunk_2l',
    status: !gndNet || gndAnchorsByBlock.size <= 1 ? 'skipped' : 'verified',
    evidence_level:
      !gndNet || gndAnchorsByBlock.size <= 1
        ? 'skipped'
        : isFourLayerPlus
          ? 'plane_geometry_probe'
          : persistReturn
            ? 'saved_copper_verified'
            : 'sandbox_probe_only',
    gnd_net: gndNet,
    ...(isFourLayerPlus ? { plane_layers: innerPlaneLayers } : {}),
    modules_checked: gndAnchorsByBlock.size,
    gnd_islands: gndAnchorsByBlock.size > 0 ? 1 : 0,
    disconnected_modules: [],
    missing_return_via_pockets: [],
    isolated_gnd_pads: [],
    plane_slot_cuts: 0,
    added_segments: 0,
    added_vias: 0,
    persisted_segments: 0,
    persisted_vias: 0,
    elapsed_ms: 0,
    timed_out: false,
  };

  if (gndNet && gndAnchorsByBlock.size >= 2) {
    const postIdx = new BoardObstacleIndex(postPowerScene, {
      protectedNets: input.protectedNets,
      protectedPrimitiveIds: input.protectedPrimitiveIds,
    });
    const gndRule = resolveNetRoutingRule(gndNet, { constraints });
    const viaDia = Math.max(0.45, gndRule.viaDiameterMm);
    const viaHole = Math.max(0.2, gndRule.viaHoleMm);

    if (isFourLayerPlus) {
      // 4~8L: Check dedicated inner GND plane continuity AND per-module GND return via pockets
      const planeAudit = auditInnerGndPlaneContinuity(
        postPowerScene,
        gndNet,
        gndAnchorsByBlock,
        innerPlaneLayers,
      );
      returnReport.gnd_islands = planeAudit.gndIslands;
      returnReport.disconnected_modules = planeAudit.disconnectedModules;
      returnReport.plane_slot_cuts = planeAudit.planeSlotCuts;

      for (const [blockId, anchors] of gndAnchorsByBlock) {
        // If the module already has a GND through-hole pin or GND via, it already stitches to the plane!
        const hasDirectStitch = anchors.some((a) => a.pin.layer === 12 || a.pin.layer === 3);
        if (hasDirectStitch) continue;
        let hasPocket = false;
        for (const a of anchors.slice(0, 4)) {
          const px = a.pin.xNm / 1e6;
          const py = a.pin.yNm / 1e6;
          const vp = postIdx.findViaPockets({
            bboxMm: [px - 2.5, py - 2.5, px + 2.5, py + 2.5],
            net: gndNet,
            diameterMm: viaDia,
            holeMm: viaHole,
            clearanceMm: 0.15,
            nearMm: [px, py],
            limit: 1,
          });
          if (vp.pockets.length > 0) {
            hasPocket = true;
            break;
          }
        }
        if (!hasPocket) {
          returnReport.missing_return_via_pockets.push(blockId);
        }
      }

      if (returnReport.disconnected_modules.length > 0) {
        returnReport.status = 'blocked';
        hardErrors.push(
          `内层参考地平面被槽孔/过孔墙割裂，失地模块：${returnReport.disconnected_modules.join(', ')}`,
        );
      } else if (returnReport.missing_return_via_pockets.length > 0) {
        returnReport.status = 'degraded';
      } else {
        returnReport.status = 'verified';
      }
    } else {
      // 2-Layer Board: check isolated GND pad escapes + trial explicit GND return backbone across modules
      const anchorPads: Array<{ block: string; padKey: string }> = [];
      for (const [blockId, anchors] of gndAnchorsByBlock) {
        let blockHasFreeGnd = false;
        for (const a of anchors.slice(0, 4)) {
          const wMm = Math.max(0.2, (a.pin.bounds.maxXNm - a.pin.bounds.minXNm) / 1e6);
          const hMm = Math.max(0.2, (a.pin.bounds.maxYNm - a.pin.bounds.minYNm) / 1e6);
          const esc = postIdx.checkPadEscape({
            ref: a.part.ref,
            pin: a.pin.number,
            net: gndNet,
            layer: a.pin.layer,
            xMm: a.pin.xNm / 1e6,
            yMm: a.pin.yNm / 1e6,
            wMm,
            hMm,
            requiredCorridorMm: 0.2,
            clearanceMm: 0.15,
          });
          if (!esc.blocked) {
            blockHasFreeGnd = true;
            if (!anchorPads.some((x) => x.block === blockId)) {
              anchorPads.push({ block: blockId, padKey: a.padKey });
            }
          }
        }
        if (!blockHasFreeGnd && anchors[0]) {
          returnReport.isolated_gnd_pads.push(anchors[0].padKey);
          anchorPads.push({ block: blockId, padKey: anchors[0].padKey });
        }
      }

      const remainingMs = Math.max(0, deadline - Date.now());
      if (anchorPads.length >= 2 && remainingMs >= 300) {
        try {
          const gndRes = await runner(
            postPowerScene,
            {
              nets: [gndNet],
              layers: effectiveLayers,
              timeout_ms: remainingMs,
              probe_mode: true,
              incremental: true,
              protect_unrouted_escapes: false,
              corner_style: 'none',
              track_width_mm: 0.25,
              clearance_mm: 0.15,
              protected_nets: input.protectedNets,
              protected_primitive_ids: input.protectedPrimitiveIds,
            },
            workspaceDir,
          );
          returnReport.timed_out = Boolean(gndRes.budgetStopped || gndRes.fallbackTimedOut);
          const rawRet = copperOf(gndRes.patch);
          const filteredRet: Copper = {
            addTracks: rawRet.addTracks.filter(
              (t) => t.net === gndNet && effectiveLayers.includes(t.layer),
            ),
            addVias: rawRet.addVias.filter((v) => v.net === gndNet),
          };
          const powerOpsUsed =
            powerCopper.addTracks.reduce((s, t) => s + Math.max(0, t.pointsMm.length - 1), 0) +
            powerCopper.addVias.length;
          const retOps =
            filteredRet.addTracks.reduce((s, t) => s + Math.max(0, t.pointsMm.length - 1), 0) +
            filteredRet.addVias.length;
          const fitsOpCap =
            typeof input.maxCopperOps !== 'number' ||
            !Number.isFinite(input.maxCopperOps) ||
            powerOpsUsed + retOps <= input.maxCopperOps;

          let retainedValidCopper = false;
          if (filteredRet.addTracks.length > 0 || filteredRet.addVias.length > 0) {
            const dtRet = runLocalPatchDifftest({
              scene: postPowerScene,
              patch: filteredRet,
              ...rules,
              defaultClearanceMm: effRules.defaultClearanceMm,
              skipD2HardBlock: true,
            });
            const valRet = validatePcbPatchOffline(postPowerScene, filteredRet, {
              minClearanceMm: effRules.defaultClearanceMm,
              effectiveRules: effRules,
            });
            if (dtRet.d1NewShorts.length === 0 && dtRet.d3ProtectedViolations.length === 0 && valRet.ok) {
              returnReport.added_segments = filteredRet.addTracks.reduce(
                (s, t) => s + Math.max(0, t.pointsMm.length - 1),
                0,
              );
              returnReport.added_vias = filteredRet.addVias.length;
              if (persistReturn && fitsOpCap) {
                returnCopper = filteredRet;
                returnReport.persisted_segments = returnReport.added_segments;
                returnReport.persisted_vias = returnReport.added_vias;
                returnReport.evidence_level = 'saved_copper_verified';
                retainedValidCopper = true;
                if (placed.length > 0) {
                  returnBundles.push({ blockId: placed[0].blockId, copper: returnCopper });
                }
              } else {
                returnReport.evidence_level = 'sandbox_probe_only';
                returnReport.persisted_segments = 0;
                returnReport.persisted_vias = 0;
              }
            }
          }

          // Recompute actual GND island continuity over the ACTUALLY RETAINED copper using
          // `planIncrementalNetConnections` directly on `[gndNet]` (since `measureRouting` excludes GND!).
          const verifyScene = retainedValidCopper
            ? applyPatchToSceneInMemory(postPowerScene, returnCopper)
            : persistReturn
              ? postPowerScene
              : filteredRet.addTracks.length > 0 || filteredRet.addVias.length > 0
                ? applyPatchToSceneInMemory(postPowerScene, filteredRet)
                : postPowerScene;
          const gndPadIslands = new Map<string, Array<Array<{ name: string; id: string }>>>();
          planIncrementalNetConnections(verifyScene, [gndNet], {
            effectiveLayers,
            constraints,
            defaultWidthMm: Math.max(0.25, effRules.minTrackWidthMm),
            defaultClearanceMm: effRules.defaultClearanceMm,
            usePowerSmartDefault: false,
            incremental: true,
            padIslands: gndPadIslands,
          });
          const gndIslands = gndPadIslands.get(gndNet) ?? [];
          const pinToIsland = new Map<string, number>();
          gndIslands.forEach((grp, idx) => grp.forEach((p) => pinToIsland.set(p.name, idx)));
          const blockIslandSets = new Map<string, Set<number>>();
          for (const [bId, anchors] of gndAnchorsByBlock) {
            const s = new Set<number>();
            for (const a of anchors) {
              const id = pinToIsland.get(a.padKey);
              if (id !== undefined) s.add(id);
            }
            blockIslandSets.set(bId, s);
          }
          const islandBlockCount = new Map<number, number>();
          for (const s of blockIslandSets.values()) {
            for (const id of s) islandBlockCount.set(id, (islandBlockCount.get(id) ?? 0) + 1);
          }
          const mainGndIsland = [...islandBlockCount.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
          const disconnBlocks: string[] = [];
          for (const [bId, s] of blockIslandSets) {
            if (mainGndIsland === undefined || !s.has(mainGndIsland)) disconnBlocks.push(bId);
          }
          const openGndCount = Math.max(
            disconnBlocks.length,
            gndRes.unresolved.filter((u) => u.net === gndNet).length,
          );
          if (disconnBlocks.length > 0 || openGndCount > 0) {
            returnReport.gnd_islands = Math.max(2, gndIslands.length, 1 + openGndCount);
            const unresStr = gndRes.unresolved.map((u) => `${u.net}:${u.reason}`).join(' ');
            returnReport.disconnected_modules =
              disconnBlocks.length > 0
                ? disconnBlocks.sort()
                : anchorPads.slice(1, 1 + openGndCount).map((a) => a.block);
            returnReport.status = returnReport.isolated_gnd_pads.length > 0 ? 'blocked' : 'degraded';
            if (returnReport.status === 'blocked') {
              hardErrors.push(
                `双层板地回流骨干被封堵（${returnReport.isolated_gnd_pads.slice(0, 3).join(', ')}；${unresStr.slice(0, 80)}）`,
              );
            }
          } else {
            returnReport.gnd_islands = 1;
            returnReport.disconnected_modules = [];
            returnReport.status = returnReport.isolated_gnd_pads.length > 0 ? 'degraded' : 'verified';
          }
        } catch (err) {
          const msg = String(err);
          returnReport.timed_out = /timed?\s*out|timeout|ETIMEDOUT/i.test(msg);
          returnReport.status = 'degraded';
        }
      } else if (returnReport.isolated_gnd_pads.length > 0) {
        returnReport.status = 'blocked';
        returnReport.disconnected_modules = [...gndAnchorsByBlock.keys()].filter((bId) =>
          gndAnchorsByBlock.get(bId)!.every((a) => returnReport.isolated_gnd_pads.includes(a.padKey)),
        );
        hardErrors.push(`双层板 GND 焊盘全部被封死：${returnReport.isolated_gnd_pads.slice(0, 3).join(', ')}`);
      }
    }
  }
  returnReport.elapsed_ms = Date.now() - rStart;

  return {
    summary: {
      power: powerReport,
      gnd_return: returnReport,
      hard_errors: hardErrors,
      elapsed_ms: Date.now() - started,
    },
    powerCopper,
    returnCopper,
    powerBundles,
    returnBundles,
    verifiedPowerGroups,
  };
}
