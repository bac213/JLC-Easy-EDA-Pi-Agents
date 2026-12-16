import type { PcbConstraints } from '@eda-pi/protocol';
import { placementBox } from './assembly.js';
import { channelBounds, pairedBranches, planPairs, type PairChannel } from './pairedPlacement.js';
import { placementPolicy, type Proposal, type ProposedMove } from './peripheralPolicy.js';
import { peripheralScope } from './peripheralScope.js';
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
): Promise<RelaxedPlanBuildResult | null> {
  const { anchor, active } = peripheralScope(scene, toggled);
  if (!active.length) return null;

  const usable = expand(scene.board, -EDGE);
  const anchorBox = placementBox(scene, anchor);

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
  let activeChannels: PairChannel[] = [];
  const lockedPairMoves = new Map<string, ProposedMove>();
  const lockedPairObstacles = [] as Array<Body['bounds']>;
  const lockedPairExitPins: RelaxedExitPinInput[] = [];

  if (topologySeed?.channels?.length) {
    activeChannels = topologySeed.channels;
    const pairedRefSet = new Set(activeChannels.flatMap((c) => c.lanes.map((l) => l.ref.toUpperCase())));
    for (const m of topologySeed.best.moves) {
      if (pairedRefSet.has(m.ref.toUpperCase())) {
        lockedPairMoves.set(m.id, m);
      }
    }
  } else {
    // Standalone call (e.g. unit test without compact baseline): detect pairs directly via `planPairs`
    const activeMembers = active.map(({ body, pin }) => ({ id: body.id, ref: body.ref, net: pin.net }));
    if (pairedBranches(byNet, bodies, activeMembers, anchor).length > 0) {
      const dummySeed: Proposal = {
        anchor: anchor.id,
        moves: active.map(({ body, pin, target }) => ({
          id: body.id,
          ref: body.ref,
          net: pin.net,
          pin: pin.number,
          target: target.number,
          dxNm: 0,
          dyNm: 0,
        })),
        skipped: [],
      };
      try {
        const paired = planPairs(scene, dummySeed, toggled, byNet, 8);
        if (paired.channels.length) {
          activeChannels = paired.channels;
          const pairedRefSet = new Set(activeChannels.flatMap((c) => c.lanes.map((l) => l.ref.toUpperCase())));
          for (const m of paired.best.moves) {
            if (pairedRefSet.has(m.ref.toUpperCase())) {
              lockedPairMoves.set(m.id, m);
            }
          }
        }
      } catch {
        /* fall back to unconstrained pair solving if planPairs cannot fit */
      }
    }
  }

  // Materialize locked differential pair bodies, bridge reservations, lane corridors, and outward exit rays
  if (lockedPairMoves.size > 0) {
    for (const ch of activeChannels) {
      lockedPairObstacles.push(...channelBounds(ch));
    }
    for (const [id, m] of lockedPairMoves.entries()) {
      const rawBody = bodies.get(id);
      if (!rawBody) continue;
      const posed = pose(rawBody, m);
      lockedPairObstacles.push(placementBox(scene, posed));
      // Protect the outward signal exit from each differential resistor's far pad (e.g. $1N145/$1N146)
      const targetPin = anchor.pins.find((p) => p.number === m.target && p.net === m.net);
      const outerPin = posed.pins.find((p) => p.number !== m.pin);
      if (targetPin && outerPin) {
        const { x, y } = anchorExit(targetPin, anchor.bounds);
        const side = exitDirToSide(x, y);
        lockedPairExitPins.push({ xNm: outerPin.xNm, yNm: outerPin.yNm, side });
        // Also block a clean straight 3.5 mm exit corridor outward beyond the differential resistor
        const halfW = 350_000;
        const reach = 3_500_000;
        const exitCorr =
          side === 'left'
            ? { minXNm: posed.bounds.minXNm - reach, maxXNm: posed.bounds.minXNm, minYNm: outerPin.yNm - halfW, maxYNm: outerPin.yNm + halfW }
            : side === 'right'
              ? { minXNm: posed.bounds.maxXNm, maxXNm: posed.bounds.maxXNm + reach, minYNm: outerPin.yNm - halfW, maxYNm: outerPin.yNm + halfW }
              : side === 'bottom'
                ? { minXNm: outerPin.xNm - halfW, maxXNm: outerPin.xNm + halfW, minYNm: posed.bounds.minYNm - reach, maxYNm: posed.bounds.minYNm }
                : { minXNm: outerPin.xNm - halfW, maxXNm: outerPin.xNm + halfW, minYNm: posed.bounds.maxYNm, maxYNm: posed.bounds.maxYNm + reach };
        lockedPairObstacles.push(exitCorr);
      }
    }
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
  const exitPins: RelaxedExitPinInput[] = [...lockedPairExitPins];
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

  const parts: RelaxedPartInput[] = remainingActive.map(({ body, pin, target }) => {
    const otherPin = body.pins.find((p) => p.id !== pin.id);
    const spanNm = Math.max(
      body.bounds.maxXNm - body.bounds.minXNm,
      body.bounds.maxYNm - body.bounds.minYNm,
    );
    const isCap = /^C\d+$/i.test(body.ref);
    const isBulk = isCap && spanNm >= 2_200_000;
    const isSmallCap = isCap && spanNm <= 1_800_000;
    let priority = 5;
    if (priorityRefSet.has(body.ref.toUpperCase())) priority = 35;
    else if (hfCapIdSet.has(body.id)) priority = 30; // Closest HF filter cap ALWAYS claims inner ring!
    else if (feedIdSet.has(body.id)) priority = -25; // RC/LC feed resistor NEVER steals inner ring from its own cap!
    else if (isSmallCap) priority = 25;
    else if (/^R\d+$/i.test(body.ref)) priority = 10;
    else if (isBulk) priority = -10;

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
    const verified = placementPolicy(scene, toggled).checkEdits(mergedMoves);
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
