import type { PcbConstraints } from '@eda-pi/protocol';
import { placementBox } from './assembly.js';
import { pairedBranches } from './pairedPlacement.js';
import { placementPolicy, type Proposal } from './peripheralPolicy.js';
import { peripheralScope } from './peripheralScope.js';
import { anchorExit } from './placementQuality.js';
import { canTurn, canTurnCap } from './pose.js';
import {
  solveRelaxedWithRustWorker,
  type RelaxedExitPinInput,
  type RelaxedPartInput,
} from './rustCoreBridge.js';
import { EDGE, expand, GAP, GRID, REACH, type Body, type Scene } from './scene.js';
import { common, type SignalIndex } from './signalPaths.js';
import { localSupply } from './signalGroups.js';

export interface RelaxedPlanBuildResult {
  engine: 'rust-relaxed';
  plan: Proposal;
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

/**
 * Solve local peripheral placement with the Rust neat & routability-first relaxed engine
 * (`solve_relaxed`), then independently verify every final move through `placementPolicy.checkEdits`.
 */
export async function buildRelaxedProposal(
  scene: Scene,
  toggled?: string[],
  constraints?: PcbConstraints | null,
): Promise<RelaxedPlanBuildResult | null> {
  const { anchor, active } = peripheralScope(scene, toggled);
  if (!active.length) return null;

  const usable = expand(scene.board, -EDGE);
  const anchorBox = placementBox(scene, anchor);

  // Include all fixed/original staging footprints (except anchor) + copper obstacles
  // so every Rust candidate satisfies `placementPolicy.checkEdits()` 100%.
  const obstacles = [
    ...scene.parts.filter((p) => p.id !== anchor.id).map((p) => p.bounds),
    ...scene.obstacles.map((o) => o.bounds),
  ];

  // Collect unconnected signal anchor pins (plus explicitly protected exits) as escape corridors.
  // Skip common power/ground rails unless explicitly protected so power pins do not punch
  // unnecessary wide holes in neat Row-0 placement.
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

  // Detect symmetric / differential passive pairs (e.g. R22 & R21 on ADC_Q- / ADC_Q+)
  // using the exact same netlist evidence used by the compact solver.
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
  const activeMembers = active.map(({ body, pin }) => ({
    id: body.id,
    ref: body.ref,
    net: pin.net,
  }));
  const pairs: Array<[string, string]> = pairedBranches(byNet, bodies, activeMembers, anchor)
    .filter((pair) => pair.legs.length === 2)
    .map((pair) => [pair.legs[0].body.id, pair.legs[1].body.id]);

  // Detect RC/LC power-filter daisy chains (`A5V -> R30 -> C84 -> C83 -> C85 -> CODER`).
  // Enforce monotone current-flow placement: smallest HF cap closest to IC, bulk caps middle,
  // series feed resistor/bead outermost facing external supply (never a T-stub bypass!).
  const activeIdSet = new Set(active.map((a) => a.body.id));
  const confirmed = (c: Body) => Boolean(c.ref && c.addIntoBom !== false);
  const feedIdSet = new Set<string>();
  const chains: string[][] = [];
  const seenChainNets = new Set<string>();
  for (const { pin } of active) {
    if (!pin.net || seenChainNets.has(pin.net)) continue;
    seenChainNets.add(pin.net);
    const sup = localSupply(byNet, anchor, pin.net, confirmed);
    if (!sup) continue;
    const capIds = sup.caps
      .filter((c) => activeIdSet.has(c.id))
      .sort((a, b) => {
        const areaA = (a.bounds.maxXNm - a.bounds.minXNm) * (a.bounds.maxYNm - a.bounds.minYNm);
        const areaB = (b.bounds.maxXNm - b.bounds.minXNm) * (b.bounds.maxYNm - b.bounds.minYNm);
        return areaA - areaB || a.ref.localeCompare(b.ref);
      })
      .map((c) => c.id);
    if (capIds.length > 0 && activeIdSet.has(sup.feed.id)) {
      feedIdSet.add(sup.feed.id);
      chains.push([...capIds, sup.feed.id]);
    }
  }

  const priorityRefSet = new Set(
    (constraints?.priority_targets ?? [])
      .filter((p) => p.target_ic.toUpperCase() === anchor.ref.toUpperCase())
      .map((p) => p.ref.toUpperCase()),
  );

  const parts: RelaxedPartInput[] = active.map(({ body, pin, target }) => {
    const otherPin = body.pins.find((p) => p.id !== pin.id);
    const spanNm = Math.max(
      body.bounds.maxXNm - body.bounds.minXNm,
      body.bounds.maxYNm - body.bounds.minYNm,
    );
    const isCap = /^C\d+$/i.test(body.ref);
    const isBulk = isCap && spanNm >= 2_200_000;
    const isSmallCap = isCap && spanNm <= 1_800_000;
    let priority = 5;
    if (priorityRefSet.has(body.ref.toUpperCase())) priority = 30;
    else if (feedIdSet.has(body.id)) priority = -20; // RC/LC feed resistor sits outermost facing supply rail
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
    comfortGapNm: 550_000, // 0.55 mm neat routing channel between neighbors
    corridorBufferNm,
    gridNm: GRID,
    maxReachNm: REACH,
    iterations: Math.min(3200, Math.max(1000, parts.length * 120)),
  }).catch(() => null);

  if (!res || !res.moves.length) return null;

  try {
    const verified = placementPolicy(scene, toggled).checkEdits(res.moves);
    return {
      engine: 'rust-relaxed',
      plan: verified,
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
