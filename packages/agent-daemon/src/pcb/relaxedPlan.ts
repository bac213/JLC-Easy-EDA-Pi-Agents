import type { PcbConstraints } from '@eda-pi/protocol';
import { placementBox } from './assembly.js';
import type { AnchorGnnPrior } from './gnnSubcircuit.js';
import { normalizeRef, type ModuleWorkOrder } from './macroWorkOrder.js';
import { pairedBranches, reserveRelaxedPairs, type PairChannel } from './pairedPlacement.js';
import { placementPolicy, type Proposal } from './peripheralPolicy.js';
import { peripheralScope, scopeSceneToWorkOrder, workOrderRegionBoundsNm } from './peripheralScope.js';
import { anchorExit } from './placementQuality.js';
import { canTurn, canTurnCap, pose } from './pose.js';
import {
  solveRelaxedWithRustWorker,
  type RelaxedExitPinInput,
  type RelaxedPartInput,
} from './rustCoreBridge.js';
import { EDGE, expand, GAP, GRID, REACH, type Body, type Scene } from './scene.js';
import { common, type SignalIndex } from './signalPaths.js';
import { detectLocalFilterClusters } from './signalGroups.js';

export interface RelaxedPlanBuildResult {
  engine: 'rust-relaxed';
  plan: Proposal;
  channels: PairChannel[];
  metrics: {
    crossings: number;
    blockedExits: number;
    crowdedPairs: number;
    totalWireMm: number;
    durationMs: number;
  };
}

function exitDirToSide(x: number, y: number): 'left' | 'right' | 'bottom' | 'top' {
  if (x < 0) return 'left';
  if (x > 0) return 'right';
  if (y < 0) return 'bottom';
  return 'top';
}

export interface RelaxedTopologySeed {
  best: Proposal;
  channels: PairChannel[];
}

/**
 * Solve local peripheral placement with the unified Circuit-Topology-First Rust engine:
 * 1. Shares `pairedPlacement` differential pair corridors & bridge capacitor reservations
 *    so differential legs (e.g. R13/R14, R22/R21) and their dashed bridge keepouts are 100% preserved.
 * 2. Extracts ALL local RC/LC power-filter chains (both 1R+1C like R32+C89/R34+C96 and multi-cap
 *    banks like R30+C85+C83+C84) plus pure multi-cap banks (`C95+C94`) so current flows inline
 *    through every filter cap with zero T-stubs and zero isolated bulk cap drift.
 * 3. Runs Rust `solve_relaxed` on the remaining parts around the reserved pair corridors, then
 *    independently verifies the merged result through `placementPolicy.checkEdits`.
 */
export async function buildRelaxedProposal(
  scene: Scene,
  toggled?: string[],
  constraints?: PcbConstraints | null,
  topologySeed?: RelaxedTopologySeed,
  gnnPrior?: AnchorGnnPrior | null,
  workOrder?: ModuleWorkOrder | null,
): Promise<RelaxedPlanBuildResult | null> {
  const effectiveScene = workOrder ? scopeSceneToWorkOrder(scene, workOrder).scopedScene : scene;
  const scoped = peripheralScope(effectiveScene, toggled);
  const anchor = scoped.anchor;
  const woRefs = workOrder ? new Set((workOrder.refs ?? []).map(normalizeRef).filter(Boolean)) : null;
  const woDnp = workOrder ? new Set((workOrder.dnpRefs ?? []).map(normalizeRef).filter(Boolean)) : null;
  const active = workOrder
    ? scoped.active.filter(({ body }) => {
        const nr = normalizeRef(body.ref);
        return (!woRefs || woRefs.has(nr)) && (!woDnp || !woDnp.has(nr)) && body.addIntoBom !== false;
      })
    : scoped.active;
  if (!active.length) return null;

  const boardUsable = expand(effectiveScene.board, -EDGE);
  let usable = boardUsable;
  if (workOrder) {
    const reg = workOrderRegionBoundsNm(workOrder);
    usable = {
      minXNm: Math.max(boardUsable.minXNm, reg.minXNm),
      minYNm: Math.max(boardUsable.minYNm, reg.minYNm),
      maxXNm: Math.min(boardUsable.maxXNm, reg.maxXNm),
      maxYNm: Math.min(boardUsable.maxYNm, reg.maxYNm),
    };
    if (usable.minXNm >= usable.maxXNm || usable.minYNm >= usable.maxYNm) return null;
  }
  const anchorBox = placementBox(effectiveScene, anchor);

  // Build full PCB net index for pair & filter cluster detection
  const byNet: SignalIndex = new Map();
  const bodies = new Map<string, Body>();
  for (const body of scene.parts) {
    bodies.set(body.id, body);
    for (const pin of body.pins) {
      if (!pin.net) continue;
      const list = byNet.get(pin.net) ?? [];
      list.push({ body, pin });
      byNet.set(pin.net, list);
    }
  }

  // 1. Preserve verified differential pair channels & bridge capacitor reservations (`R13/R14`, `R22/R21`)
  const preferredRefs = new Set(topologySeed?.channels.flatMap(c => c.lanes.map(l => l.ref)));
  const { moves: lockedPairMoves, channels: activeChannels, reserved: lockedPairObstacles } =
    reserveRelaxedPairs(
      scene,
      anchor,
      active.map(({ body, pin, target }) => ({
        id: body.id, ref: body.ref, net: pin.net, pin: pin.number, target: target.number,
        dxNm: 0, dyNm: 0,
      })),
      topologySeed?.best.moves.filter(m => preferredRefs.has(m.ref)) ?? [],
    );
  // Rust exitPins are projected from the anchor edge. A resistor output
  // starts farther out and may turn a corner, so reserve its actual corridor.
  for (const [id, m] of lockedPairMoves) {
    const posed = pose(bodies.get(id)!, m);
    const envelope = placementBox(scene, posed);
    if (envelope !== posed.bounds) lockedPairObstacles.push(envelope);
    const input = posed.pins.find(p => p.number === m.pin)!;
    const output = posed.pins.find(p => p.number !== m.pin)!;
    const dx = Math.sign(output.xNm - input.xNm);
    const dy = Math.sign(output.yNm - input.yNm);
    const x = dx < 0 ? posed.bounds.minXNm : dx > 0 ? posed.bounds.maxXNm : output.xNm;
    const y = dy < 0 ? posed.bounds.minYNm : dy > 0 ? posed.bounds.maxYNm : output.yNm;
    const halfWidth = 350_000;
    const reach = 3_500_000;
    lockedPairObstacles.push({
      minXNm: x + (dx < 0 ? -reach : 0) - Math.abs(dy) * halfWidth,
      maxXNm: x + (dx > 0 ? reach : 0) + Math.abs(dy) * halfWidth,
      minYNm: y + (dy < 0 ? -reach : 0) - Math.abs(dx) * halfWidth,
      maxYNm: y + (dy > 0 ? reach : 0) + Math.abs(dx) * halfWidth,
    });
  }

  const remainingActive = active.filter((a) => !lockedPairMoves.has(a.body.id));

  // If every active part was already locked by pairedPlacement, verify & return immediately!
  if (!remainingActive.length && lockedPairMoves.size > 0) {
    try {
      const verified = placementPolicy(scene, toggled).checkEdits([...lockedPairMoves.values()]);
      return {
        engine: 'rust-relaxed',
        plan: verified,
        channels: activeChannels,
        metrics: { crossings: 0, blockedExits: 0, crowdedPairs: 0, totalWireMm: 0, durationMs: 0 },
      };
    } catch {
      return null;
    }
  }

  // Include all fixed/original staging footprints (except anchor) + copper obstacles + locked pair corridors
  const obstacles = [
    ...scene.parts.filter((p) => p.id !== anchor.id).map((p) => p.bounds),
    ...scene.obstacles.map((o) => o.bounds),
    ...lockedPairObstacles,
  ];

  // Collect unconnected signal anchor pins (plus explicitly protected exits) as escape corridors.
  const activeTargetPins = new Set(active.map((a) => `${a.target.number}|${a.target.net}`));
  const protectedExitPinSet = new Set(
    (constraints?.protected_exits ?? [])
      .filter((e) => e.ref.toUpperCase() === anchor.ref.toUpperCase())
      .map((e) => e.pin),
  );
  const exitPins: RelaxedExitPinInput[] = [];
  for (const pin of anchor.pins) {
    if (!pin.net) continue;
    const isProtected = protectedExitPinSet.has(pin.number);
    if (!isProtected && common.test(pin.net)) continue;
    const isConnectedToActive = activeTargetPins.has(`${pin.number}|${pin.net}`);
    if (!isConnectedToActive || isProtected) {
      const { x, y, depth } = anchorExit(pin, anchor.bounds);
      if (depth <= 1_500_000) {
        exitPins.push({
          xNm: pin.xNm,
          yNm: pin.yNm,
          side: exitDirToSide(x, y),
        });
      }
    }
  }

  // Detect any remaining unlocked symmetric pairs
  const remainingMembers = remainingActive.map(({ body, pin }) => ({
    id: body.id,
    ref: body.ref,
    net: pin.net,
  }));
  const pairs: Array<[string, string]> = pairedBranches(byNet, bodies, remainingMembers, anchor)
    .filter((pair) => pair.legs.length === 2)
    .map((pair) => [pair.legs[0].body.id, pair.legs[1].body.id]);

  // 2. Detect ALL local RC/LC power-filter chains (1R+1C, 1R+NC) AND pure multi-cap banks (2C+)
  const remainingIdSet = new Set(remainingActive.map((a) => a.body.id));
  const confirmed = (c: Body) => Boolean(c.ref && c.addIntoBom !== false);
  const filterClusters = detectLocalFilterClusters(byNet, anchor, remainingIdSet, confirmed);
  const feedIdSet = new Set<string>();
  const hfCapIdSet = new Set<string>();
  const chains: string[][] = [];
  for (const cl of filterClusters) {
    if (cl.orderedIds.length < 2) continue;
    chains.push(cl.orderedIds);
    hfCapIdSet.add(cl.orderedIds[0]);
    if (cl.feed) feedIdSet.add(cl.feed.id);
  }

  const priorityRefSet = new Set(
    (constraints?.priority_targets ?? [])
      .filter((p) => p.target_ic.toUpperCase() === anchor.ref.toUpperCase())
      .map((p) => p.ref.toUpperCase()),
  );
  const gnnRoleByRef = new Map(
    (gnnPrior?.roles ?? []).map((r) => [r.ref.toUpperCase(), r]),
  );

  const parts: RelaxedPartInput[] = remainingActive.map(({ body, pin, target }) => {
    const otherPin = body.pins.find((p) => p.id !== pin.id);
    const spanNm = Math.max(
      body.bounds.maxXNm - body.bounds.minXNm,
      body.bounds.maxYNm - body.bounds.minYNm,
    );
    const isCap = /^C\d+$/i.test(body.ref);
    const isBulk = isCap && spanNm >= 2_200_000;
    const isSmallCap = isCap && spanNm <= 1_800_000;
    const refUpper = body.ref.toUpperCase();
    const gnnEntry = gnnRoleByRef.get(refUpper);
    let priority = 5;
    if (priorityRefSet.has(refUpper)) priority = 35;
    else if (hfCapIdSet.has(body.id)) priority = 30; // Closest HF filter cap ALWAYS claims inner ring!
    else if (feedIdSet.has(body.id)) priority = -25; // RC/LC feed resistor NEVER steals inner ring from its own cap!
    else if (isSmallCap) priority = 25;
    else if (/^R\d+$/i.test(body.ref)) priority = 10;
    else if (isBulk) priority = -10;

    // Soft GraphGPS v2 Head 4 placement prior guidance (never overrides explicit human constraints or verified filter chains)
    if (gnnEntry && !priorityRefSet.has(refUpper) && !hfCapIdSet.has(body.id) && !feedIdSet.has(body.id)) {
      const pp = gnnEntry.placement_prior;
      if (
        (gnnEntry.role === 'xtal_load_cap' ||
          gnnEntry.role === 'diff_bridge_cap' ||
          (gnnEntry.role === 'hf_decoupling' && gnnEntry.confidence >= 0.72)) &&
        priority < 27
      ) {
        priority = Math.max(priority, pp && pp.pred_dist_mm <= 2.6 ? 27 : 24);
      } else if (
        gnnEntry.role === 'rc_lc_filter_feed' &&
        gnnEntry.confidence >= 0.75 &&
        (!pp || pp.chain_rank >= 0.65)
      ) {
        priority = Math.min(priority, -18);
      } else if (
        gnnEntry.role === 'bulk_decoupling' &&
        gnnEntry.confidence >= 0.75 &&
        (!pp || pp.chain_rank >= 0.4)
      ) {
        priority = Math.min(priority, -8);
      } else if (gnnEntry.role === 'dcdc_power_loop' && gnnEntry.confidence >= 0.75 && priority < 22) {
        priority = 22;
      } else if (pp && pp.pred_dist_mm <= 2.4 && priority >= 5 && priority < 20) {
        priority += 6;
      }
    }

    // Both `canTurn(body)` and `canTurnCap(body)` authorize 90/180/270 deg rotations in `pose.ts`.
    const rotatable = canTurn(body) || canTurnCap(body);

    return {
      id: body.id,
      net: pin.net,
      bounds: placementBox(scene, body),
      cxNm: body.xNm,
      cyNm: body.yNm,
      pin: { xNm: pin.xNm, yNm: pin.yNm },
      ...(otherPin ? { otherPin: { xNm: otherPin.xNm, yNm: otherPin.yNm } } : {}),
      target: { xNm: target.xNm, yNm: target.yNm },
      canTurn: rotatable,
      canTurn180: canTurnCap(body),
      isCap,
      priority,
    };
  });

  // Avoid double-stacking an extra fanout corridor buffer on top of an explicit anchor assembly clearance.
  const extraAnchorClearanceNm = Math.max(
    anchor.bounds.minXNm - anchorBox.minXNm,
    anchorBox.maxXNm - anchor.bounds.maxXNm,
    anchor.bounds.minYNm - anchorBox.minYNm,
    anchorBox.maxYNm - anchor.bounds.maxYNm,
  );
  const corridorBufferNm = extraAnchorClearanceNm >= 400_000 ? GAP : 500_000;

  const res = await solveRelaxedWithRustWorker({
    usable,
    anchor: anchorBox,
    obstacles,
    exitPins,
    parts,
    pairs,
    chains,
    gapNm: GAP,
    comfortGapNm: 500_000, // 0.50 mm breathable routing channel between parts
    corridorBufferNm,
    gridNm: GRID,
    maxReachNm: REACH,
    iterations: Math.min(3200, Math.max(1000, parts.length * 140)),
  }).catch(() => null);

  if (!res || !res.moves.length) return null;

  const mergedMoves = [
    ...[...lockedPairMoves.values()].map(({ id, dxNm, dyNm, turn }) => ({
      id,
      dxNm,
      dyNm,
      ...(turn ? { turn } : {}),
    })),
    ...res.moves,
  ];

  try {
    const verified = placementPolicy(scene, toggled, workOrder ?? undefined).checkEdits(mergedMoves);
    return {
      engine: 'rust-relaxed',
      plan: verified,
      channels: activeChannels,
      metrics: {
        crossings: res.crossings,
        blockedExits: res.blockedExits,
        crowdedPairs: res.crowdedPairs,
        totalWireMm: Math.round((res.totalWireNm / 1e6) * 100) / 100,
        durationMs: res.durationMs,
      },
    };
  } catch {
    return null;
  }
}
