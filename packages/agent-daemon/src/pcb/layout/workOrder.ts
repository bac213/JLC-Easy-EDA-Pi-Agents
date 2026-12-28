import type { PcbConstraints } from '@eda-pi/protocol';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  computeCanonicalWorkOrderHash,
  type PcbGateScheduler,
  type PcbModuleDigestReport,
  registerBoardInvalidationListener,
  validateSceneMatchesIdentity,
} from '../../scheduler/pcbGateScheduler.js';
import { analyzeAnchorSubcircuitGnn } from '../gnnSubcircuit.js';
import { coerceMacroWorkOrder, type ModuleWorkOrder, normalizeRef, round3 } from '../macroWorkOrder.js';
import { buildMicroHybridProposal, type MicroPlacementMetadata } from '../microLayoutPlacer.js';
import {
  type PassiveArrayLayoutOptions,
  type PassiveArrayLayoutResult,
  type PlacerNet,
  type PlacerPart,
  planPassiveArrayLayout,
  type RotationDeg,
} from '../passiveArrayPlacer.js';
import { comparePeripherals, type Proposal } from '../peripheralPlan.js';
import {
  passiveArrayPlacementPolicy,
  placementPolicy,
  type ProposedMove,
  validateProposalAgainstWorkOrder,
} from '../peripheralPolicy.js';
import { type FloorplanAnchorHint, stageWorkOrderAnchorForSandbox } from '../peripheralScope.js';
import { buildRelaxedProposal } from '../relaxedPlan.js';
import type { Scene } from '../scene.js';
import type { MicroConfig, PcbLayoutPreApplyResult, PcbLayoutTicketGateContext, PcbLayoutTicketGateInfo } from './typesAndDrawing.js';

export interface WorkOrderDispatchResult {
  engine: 'passive_array' | 'micro_relaxed';
  archetype: ModuleWorkOrder['archetype'];
  plan: Proposal;
  passiveArrayResult?: PassiveArrayLayoutResult;
  microMetrics?: MicroPlacementMetadata;
  relaxedMetrics?: {
    crossings: number;
    blockedExits: number;
    crowdedPairs: number;
    totalWireMm: number;
    durationMs: number;
  };
}

export function scenePartToPlacerPart(part: Scene['parts'][number], dnpSet: Set<string>): PlacerPart {
  const rad = (-part.rotation * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const rotNorm = ((((Math.round(part.rotation / 90) * 90) % 360) + 360) % 360) as RotationDeg;
  const rawW = Math.max(0.4, (part.bounds.maxXNm - part.bounds.minXNm) / 1e6);
  const rawH = Math.max(0.4, (part.bounds.maxYNm - part.bounds.minYNm) / 1e6);
  const swapped = rotNorm === 90 || rotNorm === 270;
  const widthMm = swapped ? rawH : rawW;
  const heightMm = swapped ? rawW : rawH;
  const ref = normalizeRef(part.ref);
  let role: PlacerPart['role'] = 'passive';
  if (/^(J|P|CN|SMA|USB)\d*/.test(ref)) role = 'connector';
  else if (/^(U|IC|SW)\d*/.test(ref)) role = /SW|MUX|RF/.test(ref) ? 'switch' : 'ic';
  else if (/^FB\d*/.test(ref)) role = 'bead';
  else if (/^L\d*/.test(ref)) role = 'inductor';
  else if (/^C\d*/.test(ref)) role = 'capacitor';
  else if (/^R\d*/.test(ref)) role = 'resistor';

  return {
    ref: part.ref,
    footprint: part.name ?? '',
    value: part.name ?? '',
    widthMm,
    heightMm,
    dnp: part.addIntoBom === false || dnpSet.has(ref),
    addIntoBom: part.addIntoBom,
    role,
    xMm: part.xNm / 1e6,
    yMm: part.yNm / 1e6,
    rotationDeg: rotNorm,
    fixed: part.fixed,
    pins: part.pins.map((pin) => {
      const dxW = (pin.xNm - part.xNm) / 1e6;
      const dyW = (pin.yNm - part.yNm) / 1e6;
      return {
        number: pin.number,
        net: pin.net,
        dxMm: dxW * c - dyW * s,
        dyMm: dxW * s + dyW * c,
      };
    }),
  };
}

function passiveArrayResultToProposal(scene: Scene, result: PassiveArrayLayoutResult): Proposal {
  const byRef = new Map(scene.parts.map((p) => [normalizeRef(p.ref), p]));
  const moves: ProposedMove[] = [];
  const skipped: Array<{ ref: string; reason: string }> = [];
  let anchorId = '';
  for (const placed of result.placements) {
    const body = byRef.get(normalizeRef(placed.ref));
    if (!body) continue;
    if (!anchorId && (placed.role === 'spine' || body.fixed)) {
      anchorId = body.id;
    }
    if (body.fixed) continue;
    const dxNm = Math.round(placed.xMm * 1e6) - body.xNm;
    const dyNm = Math.round(placed.yMm * 1e6) - body.yNm;
    const deltaRot = ((((placed.rotationDeg - Math.round(body.rotation)) % 360) + 360) % 360);
    const turn = deltaRot === 90 || deltaRot === 180 || deltaRot === 270 ? deltaRot : undefined;
    const primaryPin = body.pins.find((pin) => pin.net) ?? body.pins[0];
    moves.push({
      id: body.id,
      dxNm,
      dyNm,
      ...(turn ? { turn } : {}),
      ref: body.ref,
      net: primaryPin?.net ?? '',
      pin: primaryPin?.number ?? '1',
      target: primaryPin?.number ?? '1',
    });
  }
  for (const ref of result.extracted.excludedDnpRefs) {
    skipped.push({ ref, reason: 'DNP excluded by passive_array work order' });
  }
  if (!anchorId) {
    const first = result.placements[0] ? byRef.get(normalizeRef(result.placements[0].ref)) : scene.parts[0];
    anchorId = first?.id ?? '';
  }
  return { anchor: anchorId, moves, skipped };
}

/**
 * V4 Module Work-Order Dispatcher:
 * - `passive_array` / `hybrid_bank` -> deterministic 2B `planPassiveArrayLayout` (toroid/channel wings + spine)
 * - `ic_star` / `power_loop` -> work-order-scoped `Micro` + `RELAXED` closed-loop pipeline enforcing
 *   `workOrder.refs` whitelist, DNP exclusion, out-of-order obstacle preservation, and full rotated-bounds `regionBox` (P1-06).
 */
export async function planModuleByWorkOrder(
  scene: Scene,
  rawWorkOrder: ModuleWorkOrder,
  opts: {
    passiveArrayOptions?: PassiveArrayLayoutOptions;
    microConfig?: MicroConfig;
    constraints?: PcbConstraints | null;
    toggled?: string[];
    anchorRef?: string;
    floorplanAnchors?: ReadonlyArray<FloorplanAnchorHint>;
  } = {},
): Promise<WorkOrderDispatchResult> {
  const workOrder = coerceMacroWorkOrder(rawWorkOrder as unknown as Record<string, unknown>);
  if (workOrder.archetype === 'passive_array' || workOrder.archetype === 'hybrid_bank') {
    const allowedRefs = new Set([
      ...workOrder.refs.map(normalizeRef),
      ...workOrder.dnpRefs.map(normalizeRef),
    ]);
    const dnpSet = new Set(workOrder.dnpRefs.map(normalizeRef));
    const parts = scene.parts
      .filter((p) => allowedRefs.has(normalizeRef(p.ref)))
      .map((p) => scenePartToPlacerPart(p, dnpSet));
    const netMap = new Map<string, Array<{ ref: string; pin: string }>>();
    for (const part of parts) {
      for (const pin of part.pins) {
        if (!pin.net) continue;
        const arr = netMap.get(pin.net) ?? [];
        arr.push({ ref: part.ref, pin: pin.number });
        netMap.set(pin.net, arr);
      }
    }
    const nets: PlacerNet[] = Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins }));
    const activeRefSet = new Set(workOrder.refs.map(normalizeRef));
    const externalObstacles = [
      ...scene.parts
        .filter((p) => {
          const nr = normalizeRef(p.ref);
          return !activeRefSet.has(nr) || dnpSet.has(nr) || p.addIntoBom === false;
        })
        .map((p) => ({
          minXMm: p.bounds.minXNm / 1_000_000,
          minYMm: p.bounds.minYNm / 1_000_000,
          maxXMm: p.bounds.maxXNm / 1_000_000,
          maxYMm: p.bounds.maxYNm / 1_000_000,
        })),
      ...scene.obstacles.map((o) => ({
        minXMm: o.bounds.minXNm / 1_000_000,
        minYMm: o.bounds.minYNm / 1_000_000,
        maxXMm: o.bounds.maxXNm / 1_000_000,
        maxYMm: o.bounds.maxYNm / 1_000_000,
      })),
    ];
    const passiveArrayOptions = {
      ...opts.passiveArrayOptions,
      externalObstacles: [
        ...(opts.passiveArrayOptions?.externalObstacles ?? []),
        ...externalObstacles,
      ],
    };
    const passiveArrayResult = planPassiveArrayLayout(workOrder, parts, nets, passiveArrayOptions);
    const plan = passiveArrayResult.ok
      ? passiveArrayResultToProposal(scene, passiveArrayResult)
      : { anchor: '', moves: [], skipped: [] };
    if (passiveArrayResult.ok && plan.moves.length > 0) {
      const fixedRefs = scene.parts
        .filter((p) => p.fixed && allowedRefs.has(normalizeRef(p.ref)))
        .map((p) => p.ref);
      passiveArrayPlacementPolicy(scene, workOrder, fixedRefs).checkProposal(plan);
    }
    return {
      engine: 'passive_array',
      archetype: workOrder.archetype,
      plan,
      passiveArrayResult,
    };
  }

  // P1-06 + Plan A: `ic_star` / `power_loop` -> stage anchor inside regionBox (if off-board or multi-anchor) and scope selection strictly to workOrder.refs!
  const { stagedScene: scopedScene } = stageWorkOrderAnchorForSandbox(scene, workOrder, {
    anchorRef: opts.anchorRef,
    floorplanAnchors: opts.floorplanAnchors,
    discover: opts.toggled !== undefined,
  });
  const pair = comparePeripherals(scopedScene, opts.toggled);
  const anchorBody = scopedScene.parts.find((p) => p.id === pair.best.anchor) ?? scopedScene.parts[0];
  const gnnPrior = anchorBody
    ? await analyzeAnchorSubcircuitGnn(scopedScene, anchorBody.ref, { topK: 0 }).catch(() => null)
    : null;
  const relaxed = await buildRelaxedProposal(
    scopedScene,
    opts.toggled,
    opts.constraints ?? null,
    { best: pair.best, channels: pair.channels },
    gnnPrior,
    workOrder,
  ).catch(() => null);

  const filterWorkOrderValid = (candidate: Proposal | null | undefined): Proposal | null => {
    if (!candidate) return null;
    try {
      const checked = placementPolicy(scopedScene, opts.toggled, workOrder).checkEdits(candidate.moves);
      validateProposalAgainstWorkOrder(scopedScene, checked, workOrder);
      return checked;
    } catch {
      return null;
    }
  };

  let chosen = relaxed;
  let microMetrics: MicroPlacementMetadata | undefined;
  let microUsed = false;
  if (opts.microConfig?.enabled !== false && (relaxed?.plan.moves.length ?? pair.best.moves.length) >= 2) {
    const hybrid = await buildMicroHybridProposal(scopedScene, opts.toggled, {
      tier: opts.microConfig?.tier ?? 'auto',
      judgeMode: opts.microConfig?.judgeMode ?? 'balanced',
      workOrder,
      relaxedBumper: relaxed,
      constraints: opts.constraints ?? null,
      topologySeed: { best: pair.best, channels: pair.channels },
      gnnPrior,
    }).catch(() => null);
    if (hybrid) {
      const minMoves = Math.max(1, Math.floor(pair.best.moves.length * 0.8));
      const validHybrid = filterWorkOrderValid(hybrid.plan);
      if (validHybrid && validHybrid.moves.length >= minMoves) {
        microMetrics = hybrid.micro;
        microUsed = true;
        chosen = {
          engine: 'rust-relaxed',
          plan: validHybrid,
          channels: hybrid.channels,
          metrics: hybrid.metrics,
        };
      } else if (hybrid.alternates?.length) {
        for (const alt of hybrid.alternates) {
          const validAlt = filterWorkOrderValid(alt.plan);
          if (validAlt && validAlt.moves.length >= minMoves) {
            microMetrics = { ...hybrid.micro, winnerLabel: alt.label, winnerSource: alt.source };
            microUsed = true;
            chosen = {
              engine: 'rust-relaxed',
              plan: validAlt,
              channels: alt.channels,
              metrics: alt.metrics,
            };
            break;
          }
        }
      }
    }
  }

  const validChosen = filterWorkOrderValid(chosen?.plan);
  const validPairBest = filterWorkOrderValid(pair.best);
  const validBase =
    validChosen && validChosen.moves.length >= Math.max(1, Math.floor(pair.best.moves.length * 0.8))
      ? validChosen
      : validPairBest;
  const keepMicroMetrics = microUsed && validBase === validChosen ? microMetrics : undefined;

  if (!validBase) {
    // Hard fail if no proposal satisfies work-order refs/DNP/regionBox constraints!
    const fallbackMoves = pair.best.moves.filter((m) => {
      try {
        validateProposalAgainstWorkOrder(scopedScene, { ...pair.best, moves: [m] }, workOrder);
        return true;
      } catch {
        return false;
      }
    });
    const safePlan = placementPolicy(scopedScene, opts.toggled, workOrder).checkEdits(fallbackMoves);
    validateProposalAgainstWorkOrder(scopedScene, safePlan, workOrder);
    return {
      engine: 'micro_relaxed',
      archetype: workOrder.archetype,
      plan: safePlan,
    };
  }

  return {
    engine: 'micro_relaxed',
    archetype: workOrder.archetype,
    plan: validBase,
    ...(keepMicroMetrics ? { microMetrics: keepMicroMetrics } : {}),
    ...(chosen?.metrics && validBase === validChosen ? { relaxedMetrics: chosen.metrics } : {}),
  };
}

const LAYOUT_TICKET_INVALIDATORS_SYM = Symbol.for('eda-pi.pcbLayout.activeBoardTicketInvalidators');
const globalLayoutHolder = globalThis as Record<symbol, Set<(partitionKey: string) => number> | undefined>;
export const activeBoardTicketInvalidators: Set<(partitionKey: string) => number> =
  globalLayoutHolder[LAYOUT_TICKET_INVALIDATORS_SYM] ??
  (globalLayoutHolder[LAYOUT_TICKET_INVALIDATORS_SYM] = new Set<(partitionKey: string) => number>());

/**
 * V2-P0-04: Immediately revokes all in-flight preview/confirm tickets belonging to `partitionKey`
 * across all active `createPcbLayout` instances. Automatically subscribed to `PcbGateSchedulerRegistry`
 * `resetBoard` and `syncBoardRevision` events.
 */
export function invalidateTicketsForBoard(partitionKey: string): number {
  const key = String(partitionKey ?? '').trim();
  if (!key) return 0;
  let total = 0;
  for (const fn of activeBoardTicketInvalidators) {
    try {
      total += fn(key);
    } catch {
      /* isolate invalidator errors */
    }
  }
  return total;
}

registerBoardInvalidationListener((partitionKey) => {
  invalidateTicketsForBoard(partitionKey);
});

export function parsePartitionKeyTarget(partitionKey: string): { project?: string; pcb?: string } {
  const m = partitionKey.match(/\|proj=([^|]*)\|pcb=([^|]*)$/);
  if (!m) return {};
  return {
    ...(m[1] ? { project: m[1] } : {}),
    ...(m[2] ? { pcb: m[2] } : {}),
  };
}

export function ticketMatchesPartitionKey(
  ticket: { gateContext?: PcbLayoutTicketGateContext; target?: Scene['target'] },
  partitionKey: string,
): boolean {
  if (ticket.gateContext?.partitionKey) {
    return ticket.gateContext.partitionKey === partitionKey;
  }
  const parsed = parsePartitionKeyTarget(partitionKey);
  if (parsed.project && parsed.pcb && ticket.target?.project && ticket.target?.pcb) {
    return ticket.target.project === parsed.project && ticket.target.pcb === parsed.pcb;
  }
  return false;
}

/**
 * V2-P0-03: Verifies that a request-supplied `workOrder` matches the locked work order's
 * normalized core fields (`moduleId`, `archetype`, `regionBox`, `refs`, `dnpRefs`).
 * Prevents preview/executeWorkOrder from silently replacing a locked narrow box with a wider request box!
 */
export function assertWorkOrderMatchesLocked(
  suppliedWorkOrder: ModuleWorkOrder | Record<string, unknown>,
  lockedWorkOrder: ModuleWorkOrder,
): { ok: true; workOrderHash: string } | { ok: false; code: 'work_order_mismatch_locked'; error: string } {
  const supplied = coerceMacroWorkOrder(suppliedWorkOrder as Record<string, unknown>);
  const locked = coerceMacroWorkOrder(lockedWorkOrder as unknown as Record<string, unknown>);
  const diffs: string[] = [];

  if (supplied.moduleId !== locked.moduleId) {
    diffs.push(`moduleId (${supplied.moduleId} != ${locked.moduleId})`);
  }
  if (supplied.archetype !== locked.archetype) {
    diffs.push(`archetype (${supplied.archetype} != ${locked.archetype})`);
  }
  const sb = supplied.regionBox;
  const lb = locked.regionBox;
  const boxMatch =
    Math.abs(round3(sb.minXMm) - round3(lb.minXMm)) <= 1e-3 &&
    Math.abs(round3(sb.minYMm) - round3(lb.minYMm)) <= 1e-3 &&
    Math.abs(round3(sb.maxXMm) - round3(lb.maxXMm)) <= 1e-3 &&
    Math.abs(round3(sb.maxYMm) - round3(lb.maxYMm)) <= 1e-3;
  if (!boxMatch) {
    diffs.push(
      `regionBox ([${round3(sb.minXMm)},${round3(sb.minYMm)}]-[${round3(sb.maxXMm)},${round3(sb.maxYMm)}] != [${round3(lb.minXMm)},${round3(lb.minYMm)}]-[${round3(lb.maxXMm)},${round3(lb.maxYMm)}])`,
    );
  }
  const normSorted = (list: ReadonlyArray<string>) =>
    Array.from(new Set(list.map(normalizeRef).filter(Boolean))).sort();
  const sRefs = normSorted(supplied.refs);
  const lRefs = normSorted(locked.refs);
  if (sRefs.length !== lRefs.length || sRefs.some((r, i) => r !== lRefs[i])) {
    diffs.push(`refs ([${sRefs.join(',')}] != [${lRefs.join(',')}])`);
  }
  const sDnp = normSorted(supplied.dnpRefs);
  const lDnp = normSorted(locked.dnpRefs);
  if (sDnp.length !== lDnp.length || sDnp.some((r, i) => r !== lDnp[i])) {
    diffs.push(`dnpRefs ([${sDnp.join(',')}] != [${lDnp.join(',')}])`);
  }

  if (diffs.length > 0) {
    return {
      ok: false,
      code: 'work_order_mismatch_locked',
      error: `work_order_mismatch_locked: 请求 workOrder 与模块 ${locked.moduleId} 已锁定工单不一致（${diffs.join('；')}），禁止替换锁定范围，变更须重新对账重锁`,
    };
  }
  return { ok: true, workOrderHash: computeCanonicalWorkOrderHash(locked) };
}

/**
 * V2-P0-04 + V2-P0-02: Authoritative pre-apply gate check executed inside the canvas lock
 * immediately BEFORE invoking `apply` / `applyCombined` on the EDA CLI.
 */
export function verifyTicketAgainstGateScheduler(
  scheduler: PcbGateScheduler | undefined,
  ticketInfo: PcbLayoutTicketGateInfo,
  liveScene?: Scene,
  confirmBoardRevision?: string,
): PcbLayoutPreApplyResult {
  if (!scheduler) {
    return {
      ok: false,
      code: 'gate_partition_missing',
      error: `门禁预检拦截：分片 ${ticketInfo.gateContext.partitionKey || '(unknown)'} 不存在或已重置，未写入`,
    };
  }
  const snap = scheduler.getSnapshot();
  if (!snap.floorplanLocked || snap.phase !== 'p2_local_layout') {
    return {
      ok: false,
      code: 'gate_phase_invalid',
      error: `门禁预检拦截：分片当前处于 ${snap.phase}（floorplanLocked=${snap.floorplanLocked}），非可写入 P2 阶段，未写入`,
    };
  }
  const ticketRev = ticketInfo.gateContext.boardRevision?.trim() || undefined;
  const reqRev = confirmBoardRevision?.trim() || undefined;
  const curRev = snap.boardRevision?.trim() || undefined;
  if (ticketRev && reqRev && ticketRev !== reqRev) {
    return {
      ok: false,
      code: 'board_revision_mismatch',
      error: `board_revision_mismatch: 确认版号 (${reqRev}) 与票据签发版号 (${ticketRev}) 不一致，未写入`,
    };
  }
  if (curRev && ticketRev && curRev !== ticketRev) {
    return {
      ok: false,
      code: 'board_revision_mismatch',
      error: `board_revision_mismatch: 板卡快照版本已变更为 ${curRev}（票据签发版号 ${ticketRev} 已过期），未写入`,
    };
  }
  if (curRev && reqRev && curRev !== reqRev) {
    return {
      ok: false,
      code: 'board_revision_mismatch',
      error: `board_revision_mismatch: 板卡快照版本已变更为 ${curRev}（收到 ${reqRev}），未写入`,
    };
  }
  if (liveScene) {
    const sceneCheck = validateSceneMatchesIdentity(liveScene, scheduler.identity);
    if (!sceneCheck.ok) {
      return { ok: false, code: sceneCheck.code, error: `${sceneCheck.error}，未写入` };
    }
  }
  const modId = ticketInfo.gateContext.moduleId?.trim();
  if (modId) {
    const modState = scheduler.getModuleGateState(modId);
    if (!modState) {
      return {
        ok: false,
        code: 'gate_module_missing',
        error: `门禁预检拦截：已锁定工单中不存在模块 ${modId}（可能已重置），未写入`,
      };
    }
    if (modState.status !== 'running') {
      return {
        ok: false,
        code: 'gate_module_not_running',
        error: `门禁预检拦截：模块 ${modId} 当前状态为 ${modState.status}，非 running 态，未写入`,
      };
    }
    if (
      ticketInfo.gateContext.dispatchEpoch !== undefined &&
      modState.dispatchEpoch !== ticketInfo.gateContext.dispatchEpoch
    ) {
      return {
        ok: false,
        code: 'dispatch_epoch_mismatch',
        error: `dispatch_epoch_mismatch: 模块 ${modId} 票据代次已过期（预期 ${modState.dispatchEpoch}，票据 ${ticketInfo.gateContext.dispatchEpoch}），未写入`,
      };
    }
    if (ticketInfo.gateContext.workOrderHash && modState.workOrderHash !== ticketInfo.gateContext.workOrderHash) {
      return {
        ok: false,
        code: 'work_order_hash_mismatch',
        error: `work_order_hash_mismatch: 模块 ${modId} 工单摘要已变更，旧票已失效，未写入`,
      };
    }
  }
  return { ok: true };
}

function checkRealNonEmptyDigestFile(
  rawPath: string,
  workspacePath?: string,
): { ok: true; resolvedPath: string } | { ok: false; error: string } {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return { ok: false, error: '摘要路径 digestPath 不能为空' };
  const resolved = path.isAbsolute(trimmed)
    ? trimmed
    : workspacePath && workspacePath.trim()
      ? path.resolve(workspacePath.trim(), trimmed)
      : path.resolve(trimmed);
  if (!existsSync(resolved)) {
    return { ok: false, error: `摘要文件不存在: ${trimmed}` };
  }
  try {
    const st = statSync(resolved);
    if (!st.isFile() || st.size <= 0) {
      return { ok: false, error: `摘要文件为空或不是普通文件: ${trimmed}` };
    }
    const content = readFileSync(resolved, 'utf8');
    if (!content.trim()) {
      return { ok: false, error: `摘要文件内容为空白: ${trimmed}` };
    }
    return { ok: true, resolvedPath: resolved };
  } catch {
    return { ok: false, error: `摘要文件不可读: ${trimmed}` };
  }
}

/**
 * Production P2 gate wrapper (P0-04 + V2-P0-02/03/05):
 * 1. Verifies `scene.target` matches `scheduler.identity` (blocks cross-board contamination).
 * 2. Verifies optional `workOrder` strictly matches the locked workOrder (blocks box expansion).
 * 3. Dispatches locked module through `PcbGateScheduler` and runs `planModuleByWorkOrder`.
 * 4. V2-P0-05: NEVER marks `completed` from planning alone or nonexistent `digestPath`!
 *    Requires real confirm (or verified 0-move readback) AND real non-empty digest file on disk.
 */
export async function executeWorkOrderWithGate(args: {
  scheduler: PcbGateScheduler;
  scene: Scene;
  moduleId: string;
  workOrder?: ModuleWorkOrder;
  boardRevision?: string;
  digestPath?: string;
  autoCompleteDigest?: boolean;
  /** V2-P0-05: Optional real canvas apply+confirm callback for moves > 0. */
  confirmApply?: (info: {
    moduleId: string;
    workOrder: ModuleWorkOrder;
    dispatchResult: WorkOrderDispatchResult;
    dispatchEpoch: number;
    boardRevision?: string;
  }) => Promise<{ ok: boolean; appliedMoveCount: number; readbackStamp?: string; error?: string }>;
  /** V2-P0-05: Optional live readback verification callback when planned moves === 0. */
  verifyZeroMoveReadback?: (info: {
    moduleId: string;
    workOrder: ModuleWorkOrder;
    scene: Scene;
    dispatchEpoch: number;
    boardRevision?: string;
  }) => Promise<{ ok: boolean; readbackStamp?: string; error?: string }>;
  /** V2-P0-05: Optional controlled writer producing a real non-empty YAML/JSON digest file at digestPath. */
  writeDigestFile?: (info: {
    digestPath: string;
    moduleId: string;
    workOrder: ModuleWorkOrder;
    dispatchResult: WorkOrderDispatchResult;
    dispatchEpoch: number;
    boardRevision?: string;
    appliedMoveCount: number;
    zeroMoveVerified: boolean;
    readbackStamp?: string;
  }) => Promise<{ ok: boolean; digestPath?: string; error?: string }> | { ok: boolean; digestPath?: string; error?: string };
  /** Explicit verified flag ONLY when caller already executed canvas confirm or 0-move readback. */
  confirmVerified?: boolean;
  zeroMoveVerified?: boolean;
  dispatchOptions?: {
    passiveArrayOptions?: PassiveArrayLayoutOptions;
    microConfig?: MicroConfig;
    constraints?: PcbConstraints | null;
    toggled?: string[];
  };
}): Promise<{
  ok: boolean;
  code?: string;
  needsConfirm?: boolean;
  needsDigest?: boolean;
  dispatchEpoch?: number;
  dispatchResult?: WorkOrderDispatchResult;
  completionResult?: ReturnType<PcbGateScheduler['completeLocalLayout']>;
  error?: string;
}> {
  // V2-P0-02: Cross-board scene identity verification
  const sceneCheck = validateSceneMatchesIdentity(args.scene, args.scheduler.identity);
  if (!sceneCheck.ok) {
    return { ok: false, code: sceneCheck.code, error: sceneCheck.error };
  }

  const lockedOrder = args.scheduler.getLockedMacroWorkOrder(args.moduleId);
  if (!lockedOrder) {
    return { ok: false, code: 'work_order_not_locked', error: `P2 门禁拦截：未找到已锁定工单 ${args.moduleId}` };
  }

  // V2-P0-03: Supplied workOrder must strictly match locked core fields
  if (args.workOrder) {
    const match = assertWorkOrderMatchesLocked(args.workOrder, lockedOrder);
    if (!match.ok) {
      return { ok: false, code: match.code, error: match.error };
    }
  }

  const dispatched = args.scheduler.dispatchLocalLayout(args.moduleId, {
    boardRevision: args.boardRevision,
  });
  if (!dispatched.ok) {
    return { ok: false, error: dispatched.error };
  }
  const dispatchEpoch = dispatched.dispatchEpoch!;
  try {
    const result = await planModuleByWorkOrder(args.scene, lockedOrder, args.dispatchOptions);
    if (result.engine === 'passive_array' && result.passiveArrayResult && !result.passiveArrayResult.ok) {
      args.scheduler.failLocalLayout(args.moduleId, result.passiveArrayResult.message, {
        boardRevision: args.boardRevision,
        dispatchEpoch,
      });
      return {
        ok: false,
        dispatchEpoch,
        dispatchResult: result,
        error: result.passiveArrayResult.message,
      };
    }

    const plannedMoves = result.plan.moves.length;
    args.scheduler.recordPlannedMoveCount(args.moduleId, plannedMoves, {
      dispatchEpoch,
      boardRevision: args.boardRevision,
    });

    if (!args.autoCompleteDigest) {
      return {
        ok: true,
        needsConfirm: true,
        dispatchEpoch,
        dispatchResult: result,
      };
    }

    // V2-P0-05: Strict execution + real file artifact gate before calling completeLocalLayout!
    // NEVER accept bare boolean confirmVerified/zeroMoveVerified without real confirmApply / verifyZeroMoveReadback!
    let confirmVerified = false;
    let zeroMoveVerified = false;
    let appliedMoveCount = 0;
    let readbackStamp: string | undefined;

    if (plannedMoves > 0) {
      if (args.confirmApply) {
        const applyRes = await args.confirmApply({
          moduleId: args.moduleId,
          workOrder: lockedOrder,
          dispatchResult: result,
          dispatchEpoch,
          boardRevision: args.boardRevision,
        });
        const rbStamp = typeof applyRes.readbackStamp === 'string' ? applyRes.readbackStamp.trim() : '';
        if (!applyRes.ok || applyRes.appliedMoveCount !== plannedMoves || !rbStamp) {
          const err =
            applyRes.error ??
            `实盘 confirm 未完成或缺少画布回读指纹（预期 ${plannedMoves} 项移动，实际 ${applyRes.appliedMoveCount}，stamp=${rbStamp ? 'ok' : 'missing'}）`;
          args.scheduler.failLocalLayout(args.moduleId, err, {
            boardRevision: args.boardRevision,
            dispatchEpoch,
          });
          return {
            ok: false,
            code: 'confirm_apply_failed',
            needsConfirm: true,
            dispatchEpoch,
            dispatchResult: result,
            error: err,
          };
        }
        confirmVerified = true;
        appliedMoveCount = applyRes.appliedMoveCount;
        readbackStamp = rbStamp;
      } else {
        const err = `P2 实证拦截：模块 ${args.moduleId} 存在 ${plannedMoves} 项规划移动但尚未完成实盘 confirm 落盘确认，严禁仅凭规划自动标记 completed`;
        args.scheduler.failLocalLayout(args.moduleId, 'planning_only_without_confirm', {
          boardRevision: args.boardRevision,
          dispatchEpoch,
        });
        return {
          ok: false,
          code: 'confirm_required_before_complete',
          needsConfirm: true,
          dispatchEpoch,
          dispatchResult: result,
          error: err,
        };
      }
    } else {
      // Zero-move module STILL requires explicit live readback acceptance (V2-P0-05)!
      if (args.verifyZeroMoveReadback) {
        const rbRes = await args.verifyZeroMoveReadback({
          moduleId: args.moduleId,
          workOrder: lockedOrder,
          scene: args.scene,
          dispatchEpoch,
          boardRevision: args.boardRevision,
        });
        const rbStamp = typeof rbRes.readbackStamp === 'string' ? rbRes.readbackStamp.trim() : '';
        if (!rbRes.ok || !rbStamp) {
          const err = rbRes.error ?? `模块 ${args.moduleId} 零移动回读验收未通过或缺少画布回读指纹`;
          args.scheduler.failLocalLayout(args.moduleId, err, {
            boardRevision: args.boardRevision,
            dispatchEpoch,
          });
          return {
            ok: false,
            code: 'zero_move_readback_failed',
            needsConfirm: true,
            dispatchEpoch,
            dispatchResult: result,
            error: err,
          };
        }
        zeroMoveVerified = true;
        readbackStamp = rbStamp;
      } else {
        const err = `P2 实证拦截：模块 ${args.moduleId} 规划移动数为 0，仍须完成真实落盘回读验收 (verifyZeroMoveReadback)，严禁跳过验收直接标记 completed`;
        args.scheduler.failLocalLayout(args.moduleId, 'zero_move_without_readback_verification', {
          boardRevision: args.boardRevision,
          dispatchEpoch,
        });
        return {
          ok: false,
          code: 'zero_move_readback_required',
          needsConfirm: true,
          dispatchEpoch,
          dispatchResult: result,
          error: err,
        };
      }
    }

    // Record authoritative confirm / zero-move evidence on scheduler before checking digest file
    const evRec = args.scheduler.recordLayoutConfirmEvidence(args.moduleId, {
      dispatchEpoch,
      boardRevision: args.boardRevision,
      plannedMoveCount: plannedMoves,
      cliAppliedCount: appliedMoveCount,
      appliedMoveCount,
      zeroMoveVerified,
      readbackVerified: true,
      readbackStamp,
    });
    if (!evRec.ok) {
      const err = evRec.error ?? `登记模块 ${args.moduleId} 实盘执行回执失败`;
      args.scheduler.failLocalLayout(args.moduleId, err, {
        boardRevision: args.boardRevision,
        dispatchEpoch,
      });
      return {
        ok: false,
        code: evRec.code ?? 'confirm_evidence_rejected',
        dispatchEpoch,
        dispatchResult: result,
        error: err,
      };
    }

    let effectiveDigestPath = String(args.digestPath ?? '').trim();
    if (effectiveDigestPath && args.writeDigestFile) {
      const wr = await args.writeDigestFile({
        digestPath: effectiveDigestPath,
        moduleId: args.moduleId,
        workOrder: lockedOrder,
        dispatchResult: result,
        dispatchEpoch,
        boardRevision: args.boardRevision,
        appliedMoveCount,
        zeroMoveVerified,
        readbackStamp,
      });
      if (!wr.ok) {
        const err = wr.error ?? `写入模块 ${args.moduleId} 摘要文件失败`;
        const completionResult = args.scheduler.completeLocalLayout(args.moduleId, {
          digestPath: '',
          digestExported: false,
          blockedExitPorts: 0,
          boardRevision: args.boardRevision,
          dispatchEpoch,
          confirmVerified,
          zeroMoveVerified,
        });
        return {
          ok: false,
          code: 'digest_write_failed',
          needsDigest: true,
          dispatchEpoch,
          dispatchResult: result,
          completionResult,
          error: err,
        };
      }
      if (wr.digestPath) effectiveDigestPath = wr.digestPath;
    }

    const fileCheck = checkRealNonEmptyDigestFile(effectiveDigestPath, args.scheduler.identity.workspacePath);
    if (!fileCheck.ok) {
      // Confirm/readback succeeded, ONLY digest file is missing -> transition to recoverable `missing_digest` (NEVER completed!)
      const completionResult = args.scheduler.completeLocalLayout(args.moduleId, {
        digestPath: '',
        digestExported: false,
        blockedExitPorts: 0,
        boardRevision: args.boardRevision,
        dispatchEpoch,
        confirmVerified,
        zeroMoveVerified,
        appliedMoveCount,
        readbackStamp,
      });
      return {
        ok: false,
        code: 'missing_digest_artifact',
        needsDigest: true,
        dispatchEpoch,
        dispatchResult: result,
        completionResult,
        error: `P2 实证拦截：${fileCheck.error}，禁止标记 completed`,
      };
    }

    const report: PcbModuleDigestReport = {
      digestPath: effectiveDigestPath,
      digestExported: true,
      blockedExitPorts: 0,
      boardRevision: args.boardRevision,
      dispatchEpoch,
      confirmVerified,
      zeroMoveVerified,
      appliedMoveCount,
      readbackStamp,
    };
    const completionResult = args.scheduler.completeLocalLayout(args.moduleId, report);
    return {
      ok: Boolean(completionResult.ok),
      ...(completionResult.code ? { code: completionResult.code } : {}),
      dispatchEpoch,
      dispatchResult: result,
      completionResult,
      ...(completionResult.ok ? {} : { error: completionResult.error }),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    args.scheduler.failLocalLayout(args.moduleId, msg, {
      boardRevision: args.boardRevision,
      dispatchEpoch,
    });
    return { ok: false, dispatchEpoch, error: msg };
  }
}
