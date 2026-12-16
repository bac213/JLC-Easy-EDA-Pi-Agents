import type { PcbConstraints } from '@eda-pi/protocol';
import { placementBox } from './assembly.js';
import { placementPolicy, type Proposal } from './peripheralPolicy.js';
import { peripheralScope } from './peripheralScope.js';
import { anchorExit } from './placementQuality.js';
import { canTurn, canTurnCap } from './pose.js';
import {
  solveRelaxedWithRustWorker,
  type RelaxedExitPinInput,
  type RelaxedPartInput,
} from './rustCoreBridge.js';
import { EDGE, expand, GAP, GRID, REACH, type Scene } from './scene.js';
import { ground } from './signalPaths.js';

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
 * Solve local peripheral placement with the Rust routability-first relaxed SA engine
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

  // Collect unconnected / critical anchor signal pins as protected escape corridors
  const activeTargetPins = new Set(active.map((a) => `${a.target.number}|${a.target.net}`));
  const protectedExitPinSet = new Set(
    (constraints?.protected_exits ?? [])
      .filter((e) => e.ref.toUpperCase() === anchor.ref.toUpperCase())
      .map((e) => e.pin),
  );
  const exitPins: RelaxedExitPinInput[] = [];
  for (const pin of anchor.pins) {
    if (!pin.net || ground.test(pin.net)) continue;
    const isProtected = protectedExitPinSet.has(pin.number);
    const isConnectedToActive = activeTargetPins.has(`${pin.number}|${pin.net}`);
    if (!isConnectedToActive || isProtected) {
      const { x, y } = anchorExit(pin, anchor.bounds);
      exitPins.push({
        xNm: pin.xNm,
        yNm: pin.yNm,
        side: exitDirToSide(x, y),
      });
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
    else if (isSmallCap) priority = 20;
    else if (/^R\d+$/i.test(body.ref)) priority = 10;
    else if (isBulk) priority = -10;

    return {
      id: body.id,
      net: pin.net,
      bounds: placementBox(scene, body),
      cxNm: body.xNm,
      cyNm: body.yNm,
      pin: { xNm: pin.xNm, yNm: pin.yNm },
      ...(otherPin ? { otherPin: { xNm: otherPin.xNm, yNm: otherPin.yNm } } : {}),
      target: { xNm: target.xNm, yNm: target.yNm },
      canTurn: canTurn(body),
      canTurn180: canTurnCap(body),
      isCap,
      priority,
    };
  });

  const res = await solveRelaxedWithRustWorker({
    usable,
    anchor: anchorBox,
    obstacles,
    exitPins,
    parts,
    gapNm: GAP,
    comfortGapNm: 700_000, // 0.70 mm soft routing channel spacing
    corridorBufferNm: 650_000, // 0.65 mm soft anchor fanout corridor
    gridNm: GRID,
    maxReachNm: REACH,
    iterations: Math.min(3600, Math.max(1200, parts.length * 140)),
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
