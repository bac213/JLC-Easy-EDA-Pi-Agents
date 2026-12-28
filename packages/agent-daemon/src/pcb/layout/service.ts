import type { PcbBrief, PcbConstraints } from '@eda-pi/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { CliSessionInfo } from '../../bridge/cliTransport.js';
import {
  computeCanonicalWorkOrderHash,
  normalizeBoardPartitionKey,
  type PcbBoardIdentity,
  type PcbGateScheduler,
  validateSceneMatchesIdentity,
} from '../../scheduler/pcbGateScheduler.js';
import { rotateEdges } from '../assembly.js';
import { projectBriefForAnchor, resolveVerifiedDecouplingForScene } from '../briefStore.js';
import {
  applyGuideDeltaV2,
  type GuideDeltaV2,
  type GuideStateV2,
  type GuideV2,
  lowerGuidesV2ToRouteHints,
} from '../congestionRescue.js';
import {
  flattenApprovedVias,
  flattenProposedCopper3D,
  type PreviewCopper3DOptions,
  previewCopperMaterialized,
} from '../copperPreview3D.js';
import { analyzeAnchorSubcircuitGnn } from '../gnnSubcircuit.js';
import { compareTrial, type LayoutAgent, localEvidence, runAgent } from '../layoutAgent.js';
import { resolveAssemblyForScene } from '../localStageService.js';
import { coerceMacroWorkOrder, type ModuleWorkOrder, normalizeRef } from '../macroWorkOrder.js';
import {
  buildMicroHybridProposal,
  diffMicroJudgeReports,
  evaluateProposalWithMicroJudge,
  type MicroAlternateCandidate,
  type MicroCanonicalSample,
  type MicroJudgeDiffReport,
  type MicroJudgeMode,
  type MicroJudgeReport,
  type MicroPlacementMetadata,
  type MicroTierRequest,
} from '../microLayoutPlacer.js';
import type { CopperEvidence } from '../pcbCopperCapture.js';
import { comparePeripherals, planPeripherals, preparePeripherals, type Proposal } from '../peripheralPlan.js';
import {
  passiveArrayPlacementPolicy,
  type PassiveArrayTicketMeta,
  placementPolicy,
  type ProposedMove,
  validateProposalAgainstWorkOrder,
  verifyAndStageAnchorMove,
} from '../peripheralPolicy.js';
import {
  type FloorplanAnchorHint,
  type ModuleAnchorSummary,
  scopeSceneToWorkOrder,
  stageWorkOrderAnchorForSandbox,
  type VirtualAnchorMoveSpec,
} from '../peripheralScope.js';
import { localImage } from '../piLayoutAgent.js';
import {
  applySandboxEdit,
  auditPlanClearance,
  type Edit,
  inspectEdit,
  type PlanClearanceConflict,
  readEdit,
  snapEdit,
} from '../placementEdit.js';
import { askAdvisor, type PriorityAdvisor, withPinNames } from '../placementPriority.js';
import { buildRelaxedProposal } from '../relaxedPlan.js';
import type { RouteHint3DInput } from '../rustCoreBridge.js';
import { GRID, requireState, type Scene } from '../scene.js';
import type { SchematicSnapshot } from '../schematicMap.js';
import {
  type Cli,
  drawing,
  type History,
  historyLocks,
  type LayoutMode,
  lifetime,
  type Lock,
  type MicroConfig,
  type PcbLayoutGateOptions,
  type PcbLayoutTicketGateContext,
  type PcbLayoutTicketGateInfo,
  renew,
  scripts,
  type Ticket,
  type TrialStatus,
} from './typesAndDrawing.js';
import {
  activeBoardTicketInvalidators,
  assertWorkOrderMatchesLocked,
  parsePartitionKeyTarget,
  planModuleByWorkOrder,
  ticketMatchesPartitionKey,
  verifyTicketAgainstGateScheduler,
} from './workOrder.js';

export function createPcbLayout(
  cli: Cli,
  lock: Lock,
  advisor?: PriorityAdvisor,
  schematic?: SchematicSnapshot,
  agent?: LayoutAgent,
  resolveBrief?: (scene: Scene) => PcbBrief | null | undefined,
  resolveConstraints?: (scene: Scene) => PcbConstraints | null | undefined,
  gateOptions?: PcbLayoutGateOptions,
) {
  const pending = new Map<string, Ticket & {restore?:Ticket}>();
  const inFlightConfirms = new Set<string>();
  const previews = new Map<string, symbol>();
  const previewScopeKey = (session: string, moduleId?: string): string =>
    moduleId && moduleId.trim() ? `${session}::${moduleId.trim()}` : session;
  const jobs=new Map<string,AbortController>();
  const trials=new Map<string,{id:string;status:TrialStatus}>();
  function retire(id:string) {
    pending.delete(id);
    inFlightConfirms.delete(id);
    trials.delete(id);
    jobs.get(id)?.abort();
  }
  function invalidateLocalTicketsForBoard(partitionKey: string): number {
    const key = String(partitionKey ?? '').trim();
    if (!key) return 0;
    let count = 0;
    for (const [id, t] of Array.from(pending.entries())) {
      if (ticketMatchesPartitionKey(t, key)) {
        retire(id);
        count += 1;
      }
    }
    return count;
  }
  activeBoardTicketInvalidators.add(invalidateLocalTicketsForBoard);

  function resolveGateScheduler(
    gateContext: PcbLayoutTicketGateContext | undefined,
    explicit?: PcbGateScheduler,
  ): PcbGateScheduler | undefined {
    if (explicit) return explicit;
    if (!gateContext) return undefined;
    const parsed = parsePartitionKeyTarget(gateContext.partitionKey);
    const identity: PcbBoardIdentity = gateContext.identity ?? {
      ...(parsed.project ? { projectUuid: parsed.project } : {}),
      ...(parsed.pcb ? { pcbUuid: parsed.pcb } : {}),
    };
    if (gateOptions?.getScheduler) {
      return gateOptions.getScheduler(identity, gateContext.partitionKey);
    }
    if (gateOptions?.gateRegistry && gateContext.identity) {
      return gateOptions.gateRegistry.get(gateContext.identity);
    }
    return undefined;
  }
  async function sessions() {
    const list = await cli.callCliCommand('session.list', {}, 6000) as CliSessionInfo[];
    return list.filter(s => s.status === 'alive' && s.headless === false && s.sessionId)
      .map(s => ({ id: s.sessionId, title: s.title || 'JLCEDA Pro' }));
  }
  async function invoke(session: string, method: 'capture' | 'apply' | 'applyCombined' | 'copper', args?: object) {
    const script = await readFile(new URL(method + '.iife.js', scripts), 'utf8');
    const code = script + `\nreturn await piLayout.${method}(eda, __CLI__.args);`;
    const alive = await sessions();
    requireState(alive.some(s => s.id === session), '原窗口已关闭，未切换到其他窗口');
    // The generic evalScript can retry on another window. A placement must never do that.
    const timeout = method === 'apply' || method === 'applyCombined' ? 45000 : 20000;
    return cli.callCliCommand('invoke', { session, code, timeout, ...(args ? { args } : {}) }, timeout);
  }
  async function snap(
    session: string,
    expected?: Scene['target'] | { launchTab: string },
    ignoreSelection = false,
  ) {
    const arg = ignoreSelection
      ? {
          target: expected && !('launchTab' in expected) ? expected : undefined,
          ignoreSelection: true,
        }
      : expected;
    const data = await invoke(session, 'capture', arg) as { scene: Scene; stamp: string };
    requireState(data?.scene?.target?.tab && /^[0-9a-f]{64}$/.test(data.stamp), '画布快照不完整');
    return data;
  }
  // Ownership decisions operate only on the snapshot behind a live ticket.
  // Committed activity renews the editing session, never the canvas baseline.
  // A new selection starts fresh history. Keep only the preceding placement
  // as an incremental seed. The browser never supplies final poses.
  async function issue(
    session: string,
    scene: Scene,
    stamp: string,
    compare: boolean,
    toggled?: string[],
    deadline?: number,
    previous?: Proposal,
    requestedMode: LayoutMode = 'compact',
    microConfig?: MicroConfig,
    workOrder?: ModuleWorkOrder,
    gateContext?: PcbLayoutTicketGateContext,
    stagingOpts?: {
      anchorRef?: string;
      floorplanAnchors?: ReadonlyArray<FloorplanAnchorHint>;
      preservedVirtualAnchorMove?: VirtualAnchorMoveSpec;
      preservedModuleAnchors?: ModuleAnchorSummary[];
    },
  ) {
    const scopeKey = previewScopeKey(
      session,
      (workOrder as { moduleId?: string } | undefined)?.moduleId ?? gateContext?.moduleId,
    );
    const generation=previews.get(scopeKey);
    const expires = deadline===undefined?Date.now()+lifetime:renew(deadline);
    const normWorkOrder = workOrder
      ? coerceMacroWorkOrder(workOrder as unknown as Record<string, unknown>)
      : undefined;
    if (normWorkOrder && (normWorkOrder.archetype === 'passive_array' || normWorkOrder.archetype === 'hybrid_bank')) {
      const dispatched = await planModuleByWorkOrder(scene, normWorkOrder);
      requireState(previews.get(scopeKey) === generation && expires > Date.now(), '预览已过期或已有更新的请求');
      const paRes = dispatched.passiveArrayResult;
      const fixedRefs = scene.parts
        .filter((p) => p.fixed && normWorkOrder.refs.some((r) => normalizeRef(r) === normalizeRef(p.ref)))
        .map((p) => p.ref);

      // P1-08: NEVER issue a confirmation ticket when `result.ok !== true`! Return diagnostics only.
      if (!paRes || !paRes.ok) {
        return {
          ok: false,
          layoutMode: 'relaxed' as LayoutMode,
          workOrderEngine: 'passive_array' as const,
          ticketKind: 'passive_array' as const,
          passiveArrayMetrics: paRes?.metrics,
          arrayDiagnostics: {
            failureCode: paRes?.failureCode ?? 'verification_failed',
            message: paRes?.message ?? '阵列排布未通过校验',
            missingExpectedRefs: paRes?.missingExpectedRefs ?? [],
            unplacedActiveRefs: paRes?.unplacedActiveRefs ?? [],
            duplicateRefs: paRes?.duplicateRefs ?? [],
            fixedPartMovedRefs: paRes?.fixedPartMovedRefs ?? [],
            collisions: paRes?.collisions ?? [],
            outOfBoundsRefs: paRes?.outOfBoundsRefs ?? [],
            clearanceViolationCount: paRes?.metrics.clearanceViolationCount ?? 0,
            uncoveredToroidPairs: paRes?.uncoveredToroidPairs ?? [],
          },
          ticket: null,
          expires,
          pcb: scene.target.pcb.slice(-8),
        };
      }

      // Independently validate moves with the dedicated passive_array policy BEFORE issuing ticket!
      const verifiedPlan = passiveArrayPlacementPolicy(scene, normWorkOrder, fixedRefs).checkProposal(
        dispatched.plan,
      );
      const review = drawing(scene, verifiedPlan);
      const id = verifiedPlan.moves.length ? randomUUID() : null;
      const arrayMeta: PassiveArrayTicketMeta = {
        workOrder: normWorkOrder,
        stamp,
        fixedRefs,
        geometrySummary: {
          ok: true,
          moduleId: normWorkOrder.moduleId,
          expectedActiveCount: paRes.metrics.expectedActiveCount,
          placedActiveCount: paRes.metrics.placedActiveCount,
          collisionCount: paRes.metrics.collisionCount,
          clearanceViolationCount: paRes.metrics.clearanceViolationCount,
          outOfBoundsCount: paRes.metrics.outOfBoundsCount,
          toroidOrthogonalAllPass: paRes.metrics.toroidOrthogonalAllPass,
          minClearanceMm: 0.3,
        },
      };
      if (id) {
        pending.set(id, {
          session,
          target: scene.target,
          selected: scene.selected.slice(),
          stamp,
          expires,
          plan: verifiedPlan,
          ticketKind: 'passive_array',
          workOrder: normWorkOrder,
          arrayMeta,
          arrayScene: scene,
          ...(gateContext ? { gateContext: { ...gateContext } } : {}),
          layoutMode: 'relaxed',
          microConfig,
        });
      }
      return {
        review,
        layoutMode: 'relaxed' as LayoutMode,
        workOrderEngine: 'passive_array' as const,
        ticketKind: 'passive_array' as const,
        arrayMeta,
        passiveArrayMetrics: paRes.metrics,
        ticket: id,
        expires,
        pcb: scene.target.pcb.slice(-8),
      };
    }

    // P1-06 + Plan A: For `ic_star` / `power_loop` work orders, stage anchor into regionBox if off-board or multi-anchor,
    // strictly scoping selection to workOrder.refs while keeping all other parts as solid obstacles!
    let workScene = scene;
    let virtualAnchorMove: VirtualAnchorMoveSpec | undefined = stagingOpts?.preservedVirtualAnchorMove;
    let moduleAnchors: ModuleAnchorSummary[] | undefined = stagingOpts?.preservedModuleAnchors;
    let selectedAnchorRef: string | undefined = stagingOpts?.anchorRef;
    const floorplanAnchors = stagingOpts?.floorplanAnchors;
    if (normWorkOrder) {
      if (stagingOpts?.preservedVirtualAnchorMove) {
        workScene = scopeSceneToWorkOrder(scene, normWorkOrder).scopedScene;
      } else {
        const staged = stageWorkOrderAnchorForSandbox(scene, normWorkOrder, {
          anchorRef: stagingOpts?.anchorRef,
          floorplanAnchors: stagingOpts?.floorplanAnchors,
          discover: toggled !== undefined,
        });
        workScene = staged.stagedScene;
        virtualAnchorMove = staged.virtualAnchorMove;
        moduleAnchors = staged.moduleAnchors;
        selectedAnchorRef = staged.selectedAnchorRef ?? selectedAnchorRef;
      }
    }
    const batch=compare ? preparePeripherals(workScene,toggled,previous) : undefined;
    const advice=advisor && batch && (batch.request.groups.length || batch.request.ports.length)
      ? await askAdvisor(advisor,withPinNames(batch.request,workScene,schematic)) : undefined;
    requireState(previews.get(scopeKey)===generation && expires>Date.now(),'预览已过期或已有更新的请求');
    let pair=batch?.finish(advice);
    const brief = resolveBrief?.(workScene) ?? null;
    const constraints = resolveConstraints?.(workScene) ?? null;
    const microConstraintsSig = (c: PcbConstraints | null | undefined): string =>
      JSON.stringify({
        ex: (c?.protected_exits ?? []).map((e) => `${e.ref}:${e.pin}`).sort(),
        pr: (c?.priority_targets ?? []).map((p) => `${p.target_ic}:${p.ref}`).sort(),
      });
    let effectiveMode: LayoutMode = 'compact';
    let relaxedMetrics: { crossings: number; blockedExits: number; crowdedPairs: number; totalWireMm: number; durationMs: number } | undefined;
    let microMetrics: MicroPlacementMetadata | undefined;
    let microSample: MicroCanonicalSample | undefined;
    let microSampleConstraintsSig: string | undefined;
    let microJudge: MicroJudgeReport | undefined;
    let microAlternates: MicroAlternateCandidate[] | undefined;
    let hybridPlanAdopted = false;
    let plan = pair?.best ?? planPeripherals(workScene);
    if (compare && requestedMode === 'relaxed' && pair) {
      const anchorBody = workScene.parts.find((p) => p.id === pair!.best.anchor) ?? workScene.parts[0];
      const gnnPrior = anchorBody
        ? await analyzeAnchorSubcircuitGnn(workScene, anchorBody.ref, { topK: 0 }).catch(() => null)
        : null;
      const relaxed = await buildRelaxedProposal(
        workScene,
        toggled,
        constraints,
        {
          best: pair.best,
          channels: pair.channels,
        },
        gnnPrior,
        normWorkOrder ?? null,
      );
      requireState(previews.get(scopeKey) === generation && expires > Date.now(), '预览已过期或已有更新的请求');

      const explicitMicro =
        microConfig?.enabled === true ||
        microConfig?.tier !== undefined ||
        microConfig?.judgeMode !== undefined;
      const wantMicro =
        microConfig?.enabled !== false &&
        (explicitMicro || (relaxed?.plan.moves.length ?? pair.best.moves.length) >= 2);
      let chosen = relaxed;
      let pendingHybridJudge: MicroJudgeReport | undefined;
      let pendingHybridAlternates: MicroAlternateCandidate[] | undefined;
      if (wantMicro) {
        const hybrid = await buildMicroHybridProposal(workScene, toggled, {
          tier: microConfig?.tier ?? 'auto',
          judgeMode: microConfig?.judgeMode ?? 'balanced',
          workOrder: normWorkOrder ?? null,
          relaxedBumper: relaxed,
          constraints,
          topologySeed: { best: pair.best, channels: pair.channels },
          gnnPrior,
        }).catch(() => null);
        requireState(previews.get(scopeKey) === generation && expires > Date.now(), '预览已过期或已有更新的请求');
        if (hybrid) {
          microMetrics = hybrid.micro;
          microSample = hybrid.sample;
          if (microSample) microSampleConstraintsSig = microConstraintsSig(constraints);
          pendingHybridJudge = hybrid.winnerJudge;
          pendingHybridAlternates = hybrid.alternates;
          if (hybrid.plan.moves.length >= Math.max(1, Math.floor(pair.best.moves.length * 0.8))) {
            chosen = {
              engine: 'rust-relaxed',
              plan: hybrid.plan,
              channels: hybrid.channels,
              metrics: hybrid.metrics,
            };
            hybridPlanAdopted = true;
          }
        }
      }

      if (chosen && chosen.plan.moves.length >= Math.max(1, Math.floor(pair.best.moves.length * 0.8))) {
        plan = chosen.plan;
        effectiveMode = 'relaxed';
        relaxedMetrics = chosen.metrics;
        if (hybridPlanAdopted) {
          microJudge = pendingHybridJudge;
        }
        if (pendingHybridAlternates?.length) {
          microAlternates = pendingHybridAlternates;
        }
        const guides = inspectEdit(workScene, plan, pair.priorities, pair.feeds);
        pair = { ...pair, ...guides, best: plan, relief: undefined };
      } else {
        // Hybrid/relaxed failed the 80% move threshold -> stayed compact; never attach mismatched Judge/Alternates!
        microJudge = undefined;
        microAlternates = undefined;
      }
    }

    // P1-06: Enforce work-order refs, DNP exclusion, and full rotated-bounds regionBox containment BEFORE issuing ticket!
    if (normWorkOrder) {
      const preFilterCount = plan.moves.length;
      const legalMoves = plan.moves.filter((m) => {
        try {
          validateProposalAgainstWorkOrder(workScene, { ...plan, moves: [m] }, normWorkOrder);
          return true;
        } catch {
          return false;
        }
      });
      if (legalMoves.length !== preFilterCount) {
        // Moves were stripped -> invalidate cached microJudge so Micro-Judge evaluates the actual filtered plan
        microJudge = undefined;
      }
      plan = placementPolicy(workScene, toggled, normWorkOrder).checkEdits(legalMoves);
      validateProposalAgainstWorkOrder(workScene, plan, normWorkOrder);
      if (microAlternates?.length) {
        microAlternates = microAlternates.filter((alt) => {
          try {
            const checked = placementPolicy(workScene, toggled, normWorkOrder).checkEdits(alt.plan.moves);
            validateProposalAgainstWorkOrder(workScene, checked, normWorkOrder);
            return true;
          } catch {
            return false;
          }
        });
      }
      if (pair) {
        const guides = inspectEdit(workScene, plan, pair.priorities, pair.feeds);
        pair = { ...pair, ...guides, best: plan, relief: undefined };
      }
    }

    const review = drawing(workScene, plan, pair);
    if (!selectedAnchorRef) selectedAnchorRef = review.anchor.ref;
    const translation = !normWorkOrder && pair && pair.best !== pair.base ? pair.base : undefined;
    const before=pair?.relief?.before;
    const scope = pair?.scope;
    const groupChanges=new Map<string,string[]>();
    if (scope) {
      const included=new Set(scope.links.filter(l=>l.active).map(l=>l.ref));
      for (const {refs} of scope.groups) {
        const missing=refs.filter(r=>!included.has(r));
        for (const ref of refs) groupChanges.set(ref,missing.length?missing:refs.slice());
      }
    }
    const discovery = pair && scope && toggled ? {scene: workScene,toggled,allowed:new Set(scope.links.map(l=>l.ref)),groupChanges,previous,
      root:pair,history:[],fromBefore:false} : undefined;
    const id = plan.moves.length || virtualAnchorMove || discovery?.allowed.size ? randomUUID() : null;
    if (id) {
      pending.set(id, {
        session,
        target: workScene.target,
        selected: workScene.selected.slice(),
        stamp,
        expires,
        plan,
        translation,
        ticketKind: 'peripheral',
        workOrder: normWorkOrder,
        ...(virtualAnchorMove ? { virtualAnchorMove } : {}),
        ...(moduleAnchors ? { moduleAnchors } : {}),
        ...(selectedAnchorRef ? { selectedAnchorRef } : {}),
        ...(floorplanAnchors?.length ? { floorplanAnchors } : {}),
        ...(gateContext ? { gateContext: { ...gateContext } } : {}),
        layoutMode: effectiveMode,
        microConfig,
        ...(microMetrics ? { microMetrics } : {}),
        ...(microSample ? { microSample, microSampleConstraintsSig } : {}),
        ...(microJudge ? { microJudge } : {}),
        ...(microAlternates?.length ? { microAlternates } : {}),
        discovery,
        advice,
        before,
      });
    }
    const anchorBody = workScene.parts.find((p) => p.ref === review.anchor.ref);
    const briefProjected = brief
      ? projectBriefForAnchor(brief, review.anchor.ref, review.moves.map((m) => m.ref), anchorBody?.pins)
      : null;
    const relevantRefs = new Set([
      review.anchor.ref.toUpperCase(),
      ...review.moves.map((m) => m.ref.toUpperCase()),
    ]);
    const persistedConstraints = constraints
      ? {
          lockedRefs: constraints.locked_refs.filter((l) => relevantRefs.has(l.ref.toUpperCase())),
          protectedExits: constraints.protected_exits.filter(
            (e) => relevantRefs.has(e.ref.toUpperCase()),
          ),
          priorityTargets: constraints.priority_targets.filter(
            (p) => relevantRefs.has(p.ref.toUpperCase()) || p.target_ic.toUpperCase() === review.anchor.ref.toUpperCase(),
          ),
        }
      : null;
    const hasPersisted =
      persistedConstraints &&
      (persistedConstraints.lockedRefs.length > 0 ||
        persistedConstraints.protectedExits.length > 0 ||
        persistedConstraints.priorityTargets.length > 0);
    return {review, ...(scope ? {scope,editDepth:0} : {}), ...(translation ? {translation:drawing(scene,translation)} : {}),
      ...(pair?.relief && before ? {relief:{...pair.relief,before:drawing(scene,before,pair)}} : {}),
      ...(briefProjected?.evidence.length ? {briefEvidence:briefProjected.evidence} : {}),
      ...(hasPersisted ? {persistedConstraints} : {}),
      ...(compare ? { layoutMode: effectiveMode } : {}),
      ...(relaxedMetrics ? { relaxedMetrics } : {}),
      ...(microMetrics ? { microMetrics } : {}),
      ...(microJudge ? { microJudge } : {}),
      ...(virtualAnchorMove ? { virtualAnchorMove } : {}),
      ...(moduleAnchors?.length ? { moduleAnchors } : {}),
      ticket:id,expires,pcb:scene.target.pcb.slice(-8)};
  }
  type InternalCallOpts = {
    gateContext?: PcbLayoutTicketGateContext;
    scheduler?: PcbGateScheduler;
    preApplyGateCheck?: PcbLayoutGateOptions['preApplyGateCheck'];
    boardRevision?: string;
  };
  const handler = async (body: Record<string, unknown>, internalOpts?: InternalCallOpts) => {
    const { action, session, ticket, tab } = body;
    function keys(...allowed: string[]) {
      requireState(Object.keys(body).every(k => k === 'action' || allowed.includes(k)), '不接受额外参数或外部位移');
    }
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    if (action === 'sessions') { keys(); return { sessions: await sessions() }; }
    if (action === 'preview') {
      keys('session','tab','compare','discover','layoutMode','microEnabled','microTier','microJudgeMode','workOrder','anchorRef','floorplanAnchors');
      requireState(body.discover === undefined || (body.discover === true && body.compare === true), '连接遍历请求无效');
      requireState(body.compare === undefined || body.compare === true, '方案请求无效');
      requireState(
        body.layoutMode === undefined || body.layoutMode === 'relaxed' || body.layoutMode === 'compact',
        '布局风格参数无效',
      );
      requireState(body.microEnabled === undefined || typeof body.microEnabled === 'boolean', '神经微操开关参数无效');
      requireState(
        body.microTier === undefined || body.microTier === 'auto' || body.microTier === 'fast' || body.microTier === 'turbo',
        '神经微操档位须为 auto / fast / turbo',
      );
      requireState(
        body.microJudgeMode === undefined || body.microJudgeMode === 'balanced' || body.microJudgeMode === 'copper',
        '神经裁判模式须为 balanced / copper',
      );
      requireState(typeof session === 'string' && session && (tab === undefined || typeof tab === 'string'), '请选择嘉立创窗口');
      const reqMode: LayoutMode = body.layoutMode === 'relaxed' ? 'relaxed' : 'compact';
      const microCfg: MicroConfig | undefined =
        body.microEnabled !== undefined || body.microTier !== undefined || body.microJudgeMode !== undefined
          ? {
              ...(typeof body.microEnabled === 'boolean' ? { enabled: body.microEnabled } : {}),
              ...(body.microTier !== undefined ? { tier: body.microTier as MicroTierRequest } : {}),
              ...(body.microJudgeMode !== undefined ? { judgeMode: body.microJudgeMode as MicroJudgeMode } : {}),
            }
          : undefined;
      const previewModId =
        internalOpts?.gateContext?.moduleId ??
        (body.workOrder && typeof body.workOrder === 'object' && typeof (body.workOrder as Record<string, unknown>).moduleId === 'string'
          ? String((body.workOrder as Record<string, unknown>).moduleId).trim()
          : undefined);
      const scopeKey = previewScopeKey(session, previewModId);
      // Revoke synchronously ONLY within the same scope (per-module in V4 parallel P2; whole-session in legacy V3).
      for (const [id, t] of pending) {
        const tMod = t.workOrder?.moduleId ?? t.gateContext?.moduleId;
        if (t.session === session && (previewModId ? tMod === previewModId : !tMod)) {
          retire(id);
        }
      }
      const generation = Symbol();
      previews.set(scopeKey, generation);
      const checkLatest = () => requireState(previews.get(scopeKey) === generation, '已有更新的预览请求');
      try {
        const { scene, stamp } = await lock(() => {
          checkLatest();
          return snap(session, tab === undefined ? undefined : { launchTab: tab });
        });
        checkLatest();
        requireState(tab === undefined || tab === scene.target.tab, '触发预览的 PCB 已切换');
        const brief = resolveBrief?.(scene) ?? null;
        const constraints = resolveConstraints?.(scene) ?? null;
        const decoupling = resolveVerifiedDecouplingForScene(scene, brief);
        const assembly = resolveAssemblyForScene(scene, constraints);
        const enrichedScene: Scene = {
          ...scene,
          ...(decoupling.length ? { decoupling } : {}),
          ...(assembly.length ? { assembly } : {}),
        };
        let reqWorkOrder =
          body.workOrder && typeof body.workOrder === 'object'
            ? (body.workOrder as ModuleWorkOrder)
            : undefined;
        let effectiveGateContext = internalOpts?.gateContext ? { ...internalOpts.gateContext } : undefined;
        const gateScheduler = resolveGateScheduler(effectiveGateContext, internalOpts?.scheduler);
        if (gateScheduler) {
          // V2-P0-02: Verify captured scene matches board partition identity!
          const sceneCheck = validateSceneMatchesIdentity(enrichedScene, gateScheduler.identity);
          if (!sceneCheck.ok) {
            throw new Error(sceneCheck.error ?? 'scene_identity_mismatch');
          }
          const modId = effectiveGateContext?.moduleId ?? reqWorkOrder?.moduleId;
          if (modId) {
            const lockedOrder = gateScheduler.getLockedMacroWorkOrder(modId);
            if (lockedOrder) {
              // V2-P0-03: Custom preview workOrder MUST match locked core fields — NEVER replace locked narrow box!
              if (reqWorkOrder) {
                const match = assertWorkOrderMatchesLocked(reqWorkOrder, lockedOrder);
                if (!match.ok) {
                  throw new Error(match.error);
                }
              }
              reqWorkOrder = lockedOrder;
              if (effectiveGateContext && !effectiveGateContext.workOrderHash) {
                effectiveGateContext.workOrderHash =
                  gateScheduler.getLockedWorkOrderHash(modId) ?? computeCanonicalWorkOrderHash(lockedOrder);
              }
            }
          }
        }
        const reqAnchorRef =
          typeof body.anchorRef === 'string' && body.anchorRef.trim() ? body.anchorRef.trim() : undefined;
        const reqFloorplanAnchors = Array.isArray(body.floorplanAnchors)
          ? (body.floorplanAnchors as FloorplanAnchorHint[])
          : undefined;
        const issued = await issue(
          session,
          enrichedScene,
          stamp,
          body.compare === true,
          body.discover ? [] : undefined,
          undefined,
          undefined,
          reqMode,
          microCfg,
          reqWorkOrder,
          effectiveGateContext,
          reqAnchorRef || reqFloorplanAnchors
            ? { anchorRef: reqAnchorRef, floorplanAnchors: reqFloorplanAnchors }
            : undefined,
        );
        const issuedRec = issued as Record<string, unknown>;
        if (gateScheduler && effectiveGateContext?.moduleId) {
          const reviewObj = issuedRec.review as { moves?: unknown[] } | undefined;
          const plannedMoves = Array.isArray(reviewObj?.moves) ? reviewObj.moves.length : 0;
          if (issuedRec.ok !== false) {
            gateScheduler.recordPlannedMoveCount(effectiveGateContext.moduleId, plannedMoves, {
              dispatchEpoch: effectiveGateContext.dispatchEpoch,
              boardRevision: effectiveGateContext.boardRevision,
            });
          }
          // V2-P0-05: For a genuine 0-move locked workOrder (not a geometry failure!), perform an explicit
          // live canvas readback inside canvas lock and record authoritative server zeroMoveVerified evidence.
          if (
            issuedRec.ok !== false &&
            (issuedRec.ticket === null || issuedRec.ticket === undefined) &&
            plannedMoves === 0 &&
            reqWorkOrder
          ) {
            const readback = await lock(() => snap(session, enrichedScene.target, true));
            const rbIdentity = validateSceneMatchesIdentity(readback.scene, gateScheduler.identity);
            const liveRefs = new Set(readback.scene.parts.map((p) => normalizeRef(p.ref)));
            const missingRefs = reqWorkOrder.refs.filter((r) => !liveRefs.has(normalizeRef(r)));
            if (readback.stamp === stamp && rbIdentity.ok && missingRefs.length === 0) {
              const recRes = gateScheduler.recordLayoutConfirmEvidence(effectiveGateContext.moduleId, {
                dispatchEpoch: effectiveGateContext.dispatchEpoch,
                boardRevision: effectiveGateContext.boardRevision,
                plannedMoveCount: 0,
                cliAppliedCount: 0,
                appliedMoveCount: 0,
                zeroMoveVerified: true,
                readbackVerified: true,
                readbackStamp: readback.stamp,
              });
              if (recRes.ok) {
                return {
                  ...issuedRec,
                  ok: true,
                  zeroMoveVerified: true,
                  readbackVerified: true,
                  readbackStamp: readback.stamp,
                };
              }
            }
            const failReason =
              readback.stamp !== stamp
                ? 'zero_move_readback_stamp_changed'
                : !rbIdentity.ok
                  ? (rbIdentity.code ?? 'scene_identity_mismatch')
                  : `zero_move_readback_missing_refs:${missingRefs.join(',')}`;
            gateScheduler.failLocalLayout(effectiveGateContext.moduleId, failReason, {
              boardRevision: effectiveGateContext.boardRevision,
              dispatchEpoch: effectiveGateContext.dispatchEpoch,
            });
            return { ...issuedRec, ok: false, error: failReason };
          }
          // V2-P1-01: When preview returns normally with ok===false or ticket===null (e.g. region_too_small),
          // synchronously release P2 running slot so retries NEVER hit 409!
          if (issuedRec.ok === false || issuedRec.ticket === null || issuedRec.ticket === undefined) {
            const diag = issuedRec.arrayDiagnostics as { failureCode?: string; message?: string } | undefined;
            const failReason = diag?.failureCode ?? diag?.message ?? 'preview_no_ticket';
            gateScheduler.failLocalLayout(effectiveGateContext.moduleId, failReason, {
              boardRevision: effectiveGateContext.boardRevision,
              dispatchEpoch: effectiveGateContext.dispatchEpoch,
            });
          }
        }
        return issued;
      } finally {
        if (previews.get(scopeKey) === generation) previews.delete(scopeKey);
      }
    }
    if (action === 'setLayoutMode') {
      keys('ticket', 'layoutMode', 'microEnabled', 'microTier', 'microJudgeMode');
      requireState(typeof ticket === 'string', '请选择当前预览');
      requireState(body.layoutMode === 'relaxed' || body.layoutMode === 'compact', '布局风格须为 relaxed 或 compact');
      requireState(body.microEnabled === undefined || typeof body.microEnabled === 'boolean', '神经微操开关参数无效');
      requireState(
        body.microTier === undefined || body.microTier === 'auto' || body.microTier === 'fast' || body.microTier === 'turbo',
        '神经微操档位须为 auto / fast / turbo',
      );
      requireState(
        body.microJudgeMode === undefined || body.microJudgeMode === 'balanced' || body.microJudgeMode === 'copper',
        '神经裁判模式须为 balanced / copper',
      );
      const current = pending.get(ticket);
      const cache = current?.discovery;
      requireState(current && cache, '预览已过期或不支持切换布局风格，请重新读取');
      const nextMicroCfg: MicroConfig | undefined =
        body.microEnabled !== undefined || body.microTier !== undefined || body.microJudgeMode !== undefined
          ? {
              ...current.microConfig,
              ...(typeof body.microEnabled === 'boolean' ? { enabled: body.microEnabled } : {}),
              ...(body.microTier !== undefined ? { tier: body.microTier as MicroTierRequest } : {}),
              ...(body.microJudgeMode !== undefined ? { judgeMode: body.microJudgeMode as MicroJudgeMode } : {}),
            }
          : current.microConfig;
      const modeScopeKey = previewScopeKey(current.session, current.workOrder?.moduleId ?? current.gateContext?.moduleId);
      const generation = Symbol();
      previews.set(modeScopeKey, generation);
      try {
        // Only retire the old live ticket AFTER `issue(...)` succeeds so errors never destroy the active ticket!
        const next = await issue(
          current.session,
          cache.scene,
          current.stamp,
          true,
          cache.toggled,
          current.expires,
          undefined,
          body.layoutMode,
          nextMicroCfg,
          current.workOrder,
          current.gateContext,
          {
            ...(current.selectedAnchorRef ? { anchorRef: current.selectedAnchorRef } : {}),
            ...(current.floorplanAnchors?.length ? { floorplanAnchors: current.floorplanAnchors } : {}),
            ...(current.virtualAnchorMove ? { preservedVirtualAnchorMove: current.virtualAnchorMove } : {}),
            ...(current.moduleAnchors ? { preservedModuleAnchors: current.moduleAnchors } : {}),
          },
        );
        retire(ticket);
        return next;
      } finally {
        if (previews.get(modeScopeKey) === generation) previews.delete(modeScopeKey);
      }
    }
    if(action==='copper') {
      keys('ticket','choice');
      requireState(typeof ticket==='string','请选择当前预览');
      for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'补线预览已过期或需重新读取选区');
      const plan=body.choice==='best'?current.plan:body.choice==='translation'?current.translation:
        body.choice==='before' && !cache.history.length?current.before:undefined;
      requireState(plan?.moves.length,'没有对应的拟放方案');
      const startGuideRevision = current.guideRevision ?? 0;
      const valid=()=>requireState(
        pending.get(ticket)===current &&
          Date.now()<current.expires &&
          (current.guideRevision ?? 0)===startGuideRevision,
        '预览或布线引导已变化，补线结果失效',
      );
      const evidence=await lock(async()=>{
        valid();
        return await invoke(current.session,'copper',{target:current.target,stamp:current.stamp,
          ids:[plan.anchor,...plan.moves.map(m=>m.id)]}) as CopperEvidence;
      });
      valid();
      requireState(evidence?.stamp===current.stamp,'画布或选区变化，补线预览已失效');
      const {scene,root,history}=cache;
      const guides=body.choice==='translation'?undefined:
        history.length?inspectEdit(scene,plan,root.priorities,root.feeds):root;
      const preview = await previewCopperMaterialized(
        scene,
        plan,
        drawing(scene, plan, guides),
        evidence,
        { hints: current.routeHints },
      );
      valid();
      const copperChoice = body.choice as 'best' | 'translation' | 'before';
      const strokes = flattenProposedCopper3D(preview.segments);
      const vias = flattenApprovedVias(preview.vias);
      const verificationBlocked = Boolean(
        (preview.engine === 'rust-3d' && !preview.verification) ||
          (preview.releaseGate && !preview.releaseGate.canIssueCombinedDigest) ||
          (preview.verification &&
            (!preview.verification.complete ||
              !preview.verification.spacingPass ||
              preview.verification.conflicts !== 0)),
      );
      if (verificationBlocked) {
        current.copper = undefined;
        const commitBlockedReason = !preview.verification
          ? 'Rust 3D 缺少 VERIFY_V1 终验帧，禁止生成可提交铜线摘要'
          : preview.verification.complete
            ? strokes.length === 0
              ? '当前范围无有效可写入铜线，禁止生成可提交铜线摘要'
              : `Rust 终验检出 ${preview.verification.conflicts ?? preview.verification.conflictsLowerBound} 处间距冲突，禁止生成可提交铜线摘要`
            : `Rust 终验未完成 (${preview.verification.stopReason ?? 'incomplete'})，禁止生成可提交铜线摘要`;
        return { ...preview, copperDigest: null, commitBlockedReason };
      }
      const planJson = JSON.stringify(plan);
      const copperDigest = createHash('sha256')
        .update(JSON.stringify([current.stamp, copperChoice, planJson, strokes, ...(vias.length ? [vias] : [])]))
        .digest('hex');
      current.copper = {
        choice: copperChoice,
        planJson,
        strokes,
        vias,
        proposedSegments: preview.segments.filter((s) => s.status === 'proposed').length,
        copperDigest,
      };
      return { ...preview, copperDigest };
    }
    if(action==='agentStatus' || action==='agentStop') {
      keys('ticket','job');
      requireState(typeof ticket==='string','请选择当前预览');
      const trial=trials.get(ticket);
      requireState(trial && trial.id===body.job && pending.has(ticket),'试排已失效或已停止');
      if(action==='agentStatus') return trial.status;
      trials.delete(ticket);
      jobs.get(ticket)?.abort();
      jobs.delete(ticket);
      return {stopped:true};
    }
    if(action==='agent') {
      keys('ticket','prior','provider','modelId','locked','background');
      requireState(body.background===undefined || body.background===true,'试排方式无效');
      requireState(agent,'当前服务未配置 PCB Agent');
      const {provider,modelId}=body;
      requireState(typeof provider==='string' && !!provider && typeof modelId==='string' && !!modelId,'请配置 PCB 局部布局 (pcb_layout) 角色模型');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache?.root.scope,'预览已过期或不支持试排');
      const scope=cache.root.scope;
      requireState(body.prior===undefined || (body.prior==='before' && !cache.history.length && current.before),'无对应的让位前方案');
      const {scene,root,history,toggled}=cache;
      const plan=body.prior==='before'?current.before!:current.plan;
      const marked=body.locked===undefined?[]:body.locked;
      requireState(Array.isArray(marked) && marked.length<=plan.moves.length &&
        new Set(marked).size===marked.length && marked.every(ref=>plan.moves.some(m=>m.ref===ref)),
        '保护位号须为当前拟放器件且不能重复');
      requireState(plan.moves.length && history.length<64,'没有可试排的器件或调整次数已满');
      requireState(!jobs.has(ticket),'此预览正在试排');
      if(body.background) current.expires=renew(current.expires);
      const remaining=current.expires-Date.now();
      const abort=new AbortController();
      const timeout=setTimeout(()=>abort.abort(),Math.min(remaining,6*60_000));
      trials.delete(ticket);
      jobs.set(ticket,abort);
      const execute=async()=>{
        const locked=[...new Set([...historyLocks(history),...marked])];
        const inspect=(p:Proposal)=>drawing(scene,p,inspectEdit(scene,p,root.priorities,root.feeds));
        const baseline=history.length?inspect(plan):drawing(scene,plan,root);
        const input=localEvidence(scene,baseline,scope,locked,schematic,resolveBrief?.(scene),resolveConstraints?.(scene));
        const result=await runAgent(agent,{provider,modelId},input,baseline,
          edit=>inspect(snapEdit(scene,plan,toggled,edit)),abort.signal);
        requireState(pending.get(ticket)===current && Date.now()<current.expires && !abort.signal.aborted,'预览已更新，建议失效');
        return result;
      };
      const task=execute().finally(()=>{
        clearTimeout(timeout);
        if(jobs.get(ticket)===abort) jobs.delete(ticket);
      });
      if(!body.background) return task;
      const trial:{id:string;status:TrialStatus}={id:randomUUID(),status:{state:'running'}};
      trials.set(ticket,trial);
      void task.then(report=>{trial.status={state:'done',report};},error=>{
        trial.status={state:'failed',error:error instanceof Error?error.message:'试排失败，保留原案'};
      });
      return {job:trial.id,expires:current.expires};
    }
    if(action==='adjust') {
      keys('ticket','edit','stage','prior');
      requireState(typeof ticket==='string' && typeof body.stage==='boolean','请指定调整预览或暂存');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'预览已过期或不支持调整，请重新读取');
      const {scene,toggled,root}=cache;
      const edit=readEdit(body.edit);
      requireState(body.prior===undefined || (body.prior==='before' && !cache.history.length && !!current.before),'无对应的让位前方案');
      const fromBefore=cache.fromBefore || body.prior==='before';
      const history=cache.history.slice();
      if('ref' in edit || edit.kind==='batch') {
        requireState(history.length<64,'本次调整已达 64 步，请撤销或重置');
        const start=history.at(-1)?.plan ?? (fromBefore?current.before!:root.best);
        history.push({edit,plan:snapEdit(scene,start,toggled,edit)});
      } else {
        requireState(history.length,'没有可撤销的调整');
        history.length=edit.kind==='reset'?0:history.length-1;
      }
      const plan=history.at(-1)?.plan??root.best;
      if (current.workOrder) {
        validateProposalAgainstWorkOrder(scene, plan, current.workOrder);
      }
      const guides=history.length?inspectEdit(scene,plan,root.priorities,root.feeds):root;
      const review=drawing(scene,plan,guides);
      requireState(Date.now()<current.expires,'预览已过期，请重新读取');
      // A hover is never a new approval. Return only the tentative projection.
      if(!body.stage) return {ticket,trial:true,editDepth:cache.history.length,expires:current.expires,
        pcb:current.target.pcb.slice(-8),review:!history.length && fromBefore?drawing(scene,current.before!,root):review};
      current.expires=renew(current.expires);
      const id=randomUUID();
      const result={ticket:id,expires:current.expires,pcb:current.target.pcb.slice(-8),review,scope:root.scope,
        editDepth:history.length,historyLocks:historyLocks(history),...(!history.length && fromBefore?{restoredBefore:true}:{}),
        ...(current.translation?{translation:drawing(scene,current.translation)}:{}),
        ...(!history.length && root.relief?{relief:{...root.relief,before:drawing(scene,root.relief.before,root)}}:{})};
      retire(ticket);
      pending.set(id,{...current,restore:undefined,plan,microJudge:undefined,discovery:{...cache,history,fromBefore:!!history.length && fromBefore}});
      return result;
    }
    if(action==='restoreClearance') {
      keys('ticket');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),prior=current?.restore,cache=prior?.discovery;
      requireState(current && prior && cache && !cache.history.length,'预览已过期或恢复点失效');
      prior.expires=renew(current.expires);
      const {scene,root}=cache;
      const id=randomUUID();
      const result={ticket:id,expires:prior.expires,pcb:prior.target.pcb.slice(-8),editDepth:0,
        review:drawing(scene,prior.plan,root),scope:root.scope,
        ...(prior.translation?{translation:drawing(scene,prior.translation)}:{}),
        ...(root.relief && prior.before?{relief:{...root.relief,before:drawing(scene,prior.before,root)}}:{})};
      retire(ticket);
      pending.set(id,prior);
      return result;
    }
    if(action==='clearance') {
      keys('ticket','ref','edges');
      requireState(typeof ticket==='string','请选择当前预览');
      const current=pending.get(ticket),cache=current?.discovery;
      requireState(current && cache,'预览已过期或不支持留空，请重新读取');
      requireState(!cache.history.length,'请先撤销或重置微调，再修改装配留空');
      const {ref}=body,{scene,toggled}=cache;
      const part=scene.parts.find(c=>c.ref===ref);
      const move=current.plan.moves.find(m=>m.ref===ref);
      requireState(part && (part.id===current.plan.anchor || move || scene.assembly?.some(r=>r.ref===ref)),
        '位号不在主件或本次拟放范围');
      const edges=rotateEdges(body.edges,-(part.rotation+(move?.turn??0)));
      const assembly=(scene.assembly??[]).filter(r=>r.ref!==ref);
      if(edges.some(Boolean)) assembly.push({ref:part.ref,edges});
      const clearanceScopeKey = previewScopeKey(current.session, current.workOrder?.moduleId ?? current.gateContext?.moduleId);
      const generation=Symbol();
      previews.set(clearanceScopeKey,generation);
      retire(ticket);
      try {
        const next=await issue(current.session,{...scene,assembly},current.stamp,true,toggled,current.expires,
          part.id===current.plan.anchor?current.plan:undefined,current.layoutMode ?? 'compact',current.microConfig,current.workOrder,current.gateContext,
          {
            ...(current.selectedAnchorRef ? { anchorRef: current.selectedAnchorRef } : {}),
            ...(current.floorplanAnchors?.length ? { floorplanAnchors: current.floorplanAnchors } : {}),
            ...(current.virtualAnchorMove ? { preservedVirtualAnchorMove: current.virtualAnchorMove } : {}),
            ...(current.moduleAnchors ? { preservedModuleAnchors: current.moduleAnchors } : {}),
          });
        const live=next.ticket && pending.get(next.ticket);
        requireState(live,'留空预览已失效，请重新读取');
        // Only one recovery point, no chain of superseded tickets. Restoring
        // never revives an old capability or extends the capture deadline.
        delete current.restore;
        live.restore=current;
        const before=drawing(scene,current.plan,cache.root);
        const lost=before.moves.filter(m=>!next.review.moves.some(n=>n.ref===m.ref));
        const channels=before.channels?.filter(c=>!next.review.channels?.some(d=>
          c.lanes.every((l,i)=>l.ref===d.lanes[i]?.ref)))??[];
        const missed=before.routes.filter(r=>!r.reason && !next.review.routes.some(q=>
          !q.reason && q.ref===r.ref && q.pin===r.pin && q.net===r.net && q.kind===r.kind));
        const warning=[lost.length && '少放 '+lost.length+' 件：'+lost.map(m=>m.ref).join('、'),
          channels.length && '丢失 '+channels.length+' 组成对通道',
          missed.length && '原有 '+missed.length+' 条引线未保留'].filter(Boolean).join('；');
        return {...next,clearanceChange:{warning}};
      } finally {
        if(previews.get(clearanceScopeKey)===generation) previews.delete(clearanceScopeKey);
      }
    }
    if (action === 'rebindProposal') {
      keys('ticket', 'choice');
      requireState(typeof ticket === 'string', '请选择当前预览');
      const current = pending.get(ticket);
      requireState(current, '预览已过期或已使用，请重新读取');
      requireState(!inFlightConfirms.has(ticket), '该方案正在写入，请勿重复操作');
      const reqChoice = body.choice;
      const chosenPlan =
        reqChoice === 'translation' && current.translation
          ? current.translation
          : reqChoice === 'before' && !current.discovery?.history.length && current.before
            ? current.before
            : current.plan;
      requireState(chosenPlan.moves.length, '没有可重新核验的摆件方案');
      return lock(async () => {
        const live = await snap(current.session, current.target, true);
        const oldScene = current.discovery?.scene;
        const oldAnchor = oldScene?.parts.find((p) => p.id === chosenPlan.anchor);
        const liveAnchor = live.scene.parts.find((p) => p.id === chosenPlan.anchor);
        requireState(liveAnchor, '目标主件在当前画布中已不存在，请重新读取选区');
        const anchorDx = oldAnchor ? liveAnchor.xNm - oldAnchor.xNm : 0;
        const anchorDy = oldAnchor ? liveAnchor.yNm - oldAnchor.yNm : 0;
        const oldPartsById = new Map((oldScene?.parts ?? []).map((p) => [p.id, p]));
        const livePartsById = new Map(live.scene.parts.map((p) => [p.id, p]));
        const snapGridNm = (v: number) => Math.round(v / GRID) * GRID;
        const reprojectedMoves = chosenPlan.moves
          .map((m) => {
            const livePart = livePartsById.get(m.id);
            requireState(livePart, `器件 ${m.ref} 在当前画布中已不存在，请重新读取`);
            const oldPart = oldPartsById.get(m.id);
            if (!oldPart) return m;
            const targetX = oldPart.xNm + m.dxNm + anchorDx;
            const targetY = oldPart.yNm + m.dyNm + anchorDy;
            const targetRot = (oldPart.rotation + (m.turn ?? 0) + 360) % 360;
            const turn = ((targetRot - livePart.rotation) % 360 + 360) % 360;
            return {
              ...m,
              dxNm: snapGridNm(targetX - livePart.xNm),
              dyNm: snapGridNm(targetY - livePart.yNm),
              ...(turn === 90 || turn === 180 || turn === 270
                ? { turn: turn as 90 | 180 | 270 }
                : { turn: undefined }),
            };
          })
          .filter((m) => m.dxNm !== 0 || m.dyNm !== 0 || Boolean(m.turn));
        requireState(reprojectedMoves.length > 0, '当前画布中所有器件已处于目标位置，无需写入');
        const liveBrief = resolveBrief?.(live.scene) ?? null;
        const liveDecoupling = chosenPlan.decoupling?.length
          ? chosenPlan.decoupling
          : resolveVerifiedDecouplingForScene(live.scene, liveBrief);
        const liveAssembly = current.discovery?.scene.assembly?.length
          ? current.discovery.scene.assembly
          : chosenPlan.assembly;
        const enrichedLive: Scene = {
          ...live.scene,
          selected: current.selected.slice(),
          ...(liveDecoupling.length ? { decoupling: liveDecoupling } : {}),
          ...(liveAssembly?.length ? { assembly: liveAssembly } : {}),
        };
        const toggled = current.discovery?.toggled;
        const candidatePlan: Proposal = {
          ...chosenPlan,
          moves: reprojectedMoves,
          ...(liveAssembly?.length ? { assembly: liveAssembly } : {}),
          ...(liveDecoupling.length ? { decoupling: liveDecoupling } : {}),
        };
        const conflicts = auditPlanClearance(enrichedLive, candidatePlan, toggled);
        requireState(
          conflicts.length === 0,
          `当前画布变动后与方案存在 ${conflicts.length} 处冲突（${conflicts.map((c) => c.ref).slice(0, 4).join('、')}），请重新读取选区`,
        );
        const verifiedPlan = placementPolicy(enrichedLive, toggled, current.workOrder).checkEdits(reprojectedMoves);
        if (current.workOrder) {
          validateProposalAgainstWorkOrder(enrichedLive, verifiedPlan, current.workOrder);
        }
        const root = comparePeripherals(enrichedLive, toggled, current.discovery?.previous, current.advice);
        const scope = root.scope;
        const groupChanges = new Map<string, string[]>();
        if (scope) {
          const included = new Set(scope.links.filter((l) => l.active).map((l) => l.ref));
          for (const { refs } of scope.groups) {
            const missing = refs.filter((r) => !included.has(r));
            for (const ref of refs) groupChanges.set(ref, missing.length ? missing : refs.slice());
          }
        }
        const fallbackRef = verifiedPlan.moves[0]?.ref ?? '';
        const history: History = [
          {
            edit: { kind: 'move', ref: fallbackRef, rightMm: 0, upMm: 0 },
            plan: verifiedPlan,
            adopted: true,
          },
        ];
        const guides = inspectEdit(enrichedLive, verifiedPlan, root.priorities, root.feeds);
        const review = drawing(enrichedLive, verifiedPlan, guides);
        const nextExpires = Date.now() + lifetime;
        const nextId = randomUUID();
        retire(ticket);
        pending.set(nextId, {
          session: current.session,
          target: enrichedLive.target,
          selected: current.selected.slice(),
          stamp: live.stamp,
          expires: nextExpires,
          plan: verifiedPlan,
          ticketKind: current.ticketKind,
          workOrder: current.workOrder,
          ...(current.gateContext ? { gateContext: { ...current.gateContext } } : {}),
          translation: root.best !== root.base ? root.base : undefined,
          advice: current.advice,
          before: root.relief?.before,
          copper: undefined,
          discovery: scope && toggled
            ? {
                scene: enrichedLive,
                toggled,
                allowed: new Set(scope.links.map((l) => l.ref)),
                groupChanges,
                previous: current.discovery?.previous,
                root,
                history,
                fromBefore: false,
              }
            : undefined,
        });
        return {
          ticket: nextId,
          expires: nextExpires,
          pcb: enrichedLive.target.pcb.slice(-8),
          review,
          ...(scope ? { scope } : {}),
          editDepth: history.length,
          historyLocks: historyLocks(history),
          ...(root.best !== root.base ? { translation: drawing(enrichedLive, root.base) } : {}),
        };
      });
    }
    if (action === 'confirm') keys('ticket','choice');
    else if (action === 'confirmCombined') keys('ticket','choice','copperDigest');
    else if (action === 'toggle') keys('ticket','ref','group','prior');
    else keys('ticket');
    requireState(
      typeof ticket === 'string' &&
        (action === 'cancel' || action === 'confirm' || action === 'confirmCombined' || action === 'toggle'),
      '请求无效',
    );
    const approval = pending.get(ticket);
    if (action === 'cancel' || action === 'toggle') {
      retire(ticket); // consume synchronously before any await
    }
    if (action === 'cancel') return { cancelled: true };
    requireState(approval, '预览已过期或已使用，请重新读取');
    const toggled = approval.discovery?.toggled;
    if (action === 'toggle') {
      const {ref} = body, cached = approval.discovery;
      requireState(body.prior===undefined || (body.prior==='before' && !cached?.history.length && !!approval.before),'无对应的让位前方案');
      const previous=body.prior==='before'?approval.before:approval.plan;
      requireState(cached && typeof ref === 'string' && cached.allowed.has(ref), '器件不在可选归属内');
      const changes=body.group===undefined ? [ref] : body.group===true && cached.groupChanges.get(ref);
      requireState(changes,'器件不在可批量纳入的信号组内');
      const next = new Set(cached.toggled);
      for (const item of changes) if (!next.delete(item)) next.add(item);
      const toggleScopeKey = previewScopeKey(approval.session, approval.workOrder?.moduleId ?? approval.gateContext?.moduleId);
      const generation=Symbol();
      previews.set(toggleScopeKey,generation);
      try {
        return await issue(
          approval.session,
          cached.scene,
          approval.stamp,
          true,
          [...next].sort(),
          approval.expires,
          previous,
          approval.layoutMode ?? 'compact',
          approval.microConfig,
          approval.workOrder,
          approval.gateContext,
          {
            ...(approval.selectedAnchorRef ? { anchorRef: approval.selectedAnchorRef } : {}),
            ...(approval.floorplanAnchors?.length ? { floorplanAnchors: approval.floorplanAnchors } : {}),
            ...(approval.virtualAnchorMove ? { preservedVirtualAnchorMove: approval.virtualAnchorMove } : {}),
            ...(approval.moduleAnchors ? { preservedModuleAnchors: approval.moduleAnchors } : {}),
          },
        );
      } finally {
        if(previews.get(toggleScopeKey)===generation) previews.delete(toggleScopeKey);
      }
    }
    requireState(!inFlightConfirms.has(ticket), '该方案已使用或正在写入，请勿重复提交');
    const { choice } = body;
    const isCombined = action === 'confirmCombined';
    try {
      if (isCombined) {
        requireState(
          (choice === 'best' || choice === 'translation' ||
            (choice === 'before' && !approval.discovery?.history.length && !!approval.before)) &&
            typeof body.copperDigest === 'string' && /^[0-9a-f]{64}$/.test(body.copperDigest),
          '请先完成当前方案的补线预览后再确认组合写入',
        );
      } else {
        requireState(approval.translation ? choice === 'best' || choice === 'translation' ||
          (choice === 'before' && !approval.discovery?.history.length && !!approval.before) : choice === undefined, '请选择预览中的方案');
      }
    } catch (err) {
      retire(ticket);
      throw err;
    }
    const plan = choice === 'translation' ? approval.translation! : choice === 'before' ? approval.before! : approval.plan;
    const virtualAnchorMoveSpec = approval.virtualAnchorMove;
    const anchorMovePayload: ProposedMove | undefined = virtualAnchorMoveSpec
      ? {
          id: virtualAnchorMoveSpec.id,
          dxNm: virtualAnchorMoveSpec.dxNm,
          dyNm: virtualAnchorMoveSpec.dyNm,
          ...(virtualAnchorMoveSpec.turn ? { turn: virtualAnchorMoveSpec.turn } : {}),
          ref: virtualAnchorMoveSpec.ref,
          net: virtualAnchorMoveSpec.net,
          pin: virtualAnchorMoveSpec.pin,
          target: virtualAnchorMoveSpec.target,
        }
      : undefined;
    requireState(plan.moves.length || anchorMovePayload, '该方案没有变更');
    const copperSnap = isCombined ? approval.copper : undefined;
    if (isCombined) {
      requireState(
        copperSnap &&
          copperSnap.choice === choice &&
          copperSnap.copperDigest === body.copperDigest &&
          copperSnap.planJson === JSON.stringify(plan) &&
          copperSnap.strokes.length > 0,
        '补线预览已过期或与当前摆放方案不匹配，请重新生成补线预览',
      );
    }
    inFlightConfirms.add(ticket);
    return lock(async () => {
      try {
        requireState(pending.get(ticket) === approval, '预览已过期或已使用，请重新读取');
        const { target, session, stamp, selected } = approval;
        // A long editing session must not become a long-lived write permit.
        const expires = Math.min(approval.expires, Date.now() + 60_000);
        if (Date.now() >= expires) {
          retire(ticket);
          throw new Error('预览已过期，未写入');
        }
        const runPreApplyGateCheck = async (liveScene?: Scene): Promise<PcbGateScheduler | undefined> => {
          const gctx = approval.gateContext;
          const sched = resolveGateScheduler(gctx, internalOpts?.scheduler);
          const customHook = internalOpts?.preApplyGateCheck ?? gateOptions?.preApplyGateCheck;
          if (!gctx && !customHook) return sched;
          const ticketInfo: PcbLayoutTicketGateInfo = {
            ticket,
            ticketKind: approval.ticketKind ?? 'peripheral',
            session,
            target,
            stamp,
            workOrder: approval.workOrder,
            gateContext: gctx ?? { partitionKey: '' },
          };
          if (gctx && (sched || gateOptions?.gateRegistry || gateOptions?.getScheduler)) {
            const builtIn = verifyTicketAgainstGateScheduler(
              sched,
              ticketInfo,
              liveScene,
              internalOpts?.boardRevision,
            );
            if (!builtIn.ok) {
              retire(ticket);
              throw new Error(builtIn.error ?? '门禁预检拦截，未写入');
            }
          }
          if (customHook && liveScene) {
            const hookRes = await customHook(ticketInfo, liveScene, {
              boardRevision: internalOpts?.boardRevision,
            });
            if (!hookRes.ok) {
              retire(ticket);
              throw new Error(hookRes.error ?? '门禁预检钩子拒绝写入，未写入');
            }
          }
          return sched;
        };

        // V2-P0-04: Fast gate check inside canvas lock before even capturing live canvas
        await runPreApplyGateCheck(undefined);
        const live = await snap(session, target, true);
        requireState(
          Date.now() < expires,
          '预览已过期，未写入',
        );
        requireState(
          live.stamp === stamp,
          '画布器件或走线在预览后发生了真实变动，预览已失效，未写入。可点击「按当前画布重新核验」保留当前方案继续写入。',
        );
        live.scene = {
          ...live.scene,
          selected: selected.slice(),
          ...(approval.discovery?.scene.assembly?.length ? { assembly: approval.discovery.scene.assembly } : {}),
        };
        const verifiedDecoupling = approval.plan.decoupling?.length
          ? approval.plan.decoupling
          : approval.discovery?.scene.decoupling;
        if (verifiedDecoupling?.length) {
          live.scene = { ...live.scene, decoupling: verifiedDecoupling };
        }
        const cached = approval.discovery;
        const isPassiveArrayTicket = approval.ticketKind === 'passive_array';
        if (isPassiveArrayTicket) {
          requireState(!isCombined, '阵列专用票据请使用 confirm 提交（不支持组合补线）');
          requireState(
            approval.workOrder &&
              approval.arrayMeta &&
              approval.arrayMeta.stamp === stamp &&
              approval.arrayMeta.geometrySummary.ok === true,
            '阵列确认票据不完整或未通过几何验收，未写入',
          );
          const verifiedArray = passiveArrayPlacementPolicy(
            live.scene,
            approval.workOrder,
            approval.arrayMeta.fixedRefs,
          ).checkProposal(plan, {
            minClearanceNm: Math.round((approval.arrayMeta.geometrySummary.minClearanceMm ?? 0.3) * 1e6),
          });
          requireState(
            JSON.stringify(verifiedArray) === JSON.stringify(plan),
            '阵列确认复核结果与预览方案不符，未写入',
          );
        } else {
          const hasAdoptedHistory = Boolean(cached?.history.some((step) => step.adopted));
          const isRelaxedDirect = approval.layoutMode === 'relaxed' && choice !== 'translation';
          let effectiveLiveScene = live.scene;
          if (anchorMovePayload) {
            requireState(approval.workOrder, '主件虚拟预落位缺少绑定工单，未写入');
            effectiveLiveScene = verifyAndStageAnchorMove(live.scene, anchorMovePayload, approval.workOrder);
          }
          if (
            (cached?.history.length && choice !== 'translation' && hasAdoptedHistory) ||
            isRelaxedDirect ||
            approval.workOrder
          ) {
            const verified = placementPolicy(effectiveLiveScene, cached?.toggled ?? toggled, approval.workOrder).checkEdits(
              plan.moves,
            );
            if (approval.workOrder) {
              validateProposalAgainstWorkOrder(effectiveLiveScene, verified, approval.workOrder);
            }
            requireState(JSON.stringify(verified) === JSON.stringify(plan), '调整结果与当前画布不符，未写入');
          } else {
            const pair = toggled || choice === 'best' || choice === 'before'
              ? comparePeripherals(effectiveLiveScene, toggled, approval.discovery?.previous, approval.advice) : undefined;
            let fresh = choice === 'before' ? pair?.relief?.before :
              pair ? (choice === 'translation' ? pair.base : pair.best) : planPeripherals(effectiveLiveScene);
            if (cached?.history.length && choice !== 'translation') {
              fresh = cached.fromBefore ? pair?.relief?.before : pair?.best;
              requireState(fresh, '调整基线已失效，未写入');
              for (const step of cached.history) {
                fresh = snapEdit(effectiveLiveScene, fresh, cached.toggled, step.edit);
                requireState(JSON.stringify(fresh) === JSON.stringify(step.plan), '调整结果已变化，未写入');
              }
            }
            requireState(JSON.stringify(fresh) === JSON.stringify(plan), '画布几何与预览不符，未写入');
          }
        }
        // V2-P0-04: Authoritative pre-apply gate check INSIDE canvas lock immediately BEFORE sending apply to CLI!
        requireState(pending.get(ticket) === approval, '预览已过期或已撤销，未写入');
        const verifiedScheduler = await runPreApplyGateCheck(live.scene);
        const recordConfirmIfGated = (appliedCount: number) => {
          if (verifiedScheduler && approval.gateContext?.moduleId) {
            verifiedScheduler.recordLayoutConfirmEvidence(approval.gateContext.moduleId, {
              dispatchEpoch: approval.gateContext.dispatchEpoch,
              boardRevision: internalOpts?.boardRevision ?? approval.gateContext.boardRevision,
              plannedMoveCount: plan.moves.length,
              cliAppliedCount: appliedCount,
              appliedMoveCount: appliedCount,
              zeroMoveVerified: false,
              readbackVerified: true,
              readbackStamp: live.stamp,
            });
          }
        };
        try {
          // Bind the exact chosen poses (and approved copper strokes for M4c) + initial selection/workOrder to this snapshot.
          const edited =
            (!!cached?.history.length || approval.layoutMode === 'relaxed' || Boolean(approval.workOrder)) &&
            choice !== 'translation';
          if (isPassiveArrayTicket && approval.workOrder && approval.arrayMeta) {
            const arrayDigest = createHash('sha256')
              .update(
                JSON.stringify([
                  stamp,
                  expires,
                  plan,
                  'passive_array',
                  approval.workOrder,
                  approval.arrayMeta,
                ]),
              )
              .digest('hex');
            const count = await invoke(session, 'apply', {
              target,
              plan,
              stamp,
              expires,
              digest: arrayDigest,
              mode: 'passive_array',
              workOrder: approval.workOrder,
              arrayMeta: approval.arrayMeta,
            });
            requireState(count === plan.moves.length, '阵列提交回执不一致');
            recordConfirmIfGated(Number(count));
            retire(ticket);
            return { count, ticketKind: 'passive_array' as const, moduleId: approval.workOrder.moduleId };
          }
          const expectedMoveCount = plan.moves.length + (anchorMovePayload ? 1 : 0);
          if (isCombined && copperSnap) {
            const strokes = copperSnap.strokes;
            const vias = copperSnap.vias ?? [];
            const digest = createHash('sha256')
              .update(
                JSON.stringify([
                  stamp,
                  expires,
                  plan,
                  strokes,
                  ...(vias.length ? [vias] : []),
                  toggled,
                  ...(edited ? [true] : []),
                  selected,
                  ...(approval.workOrder ? [approval.workOrder] : []),
                  ...(anchorMovePayload ? [anchorMovePayload] : []),
                ]),
              )
              .digest('hex');
            const receipt = (await invoke(session, 'applyCombined', {
              target,
              plan,
              strokes,
              ...(vias.length ? { vias } : {}),
              stamp,
              expires,
              digest,
              toggled,
              ...(edited ? { edited: true } : {}),
              selected,
              ...(approval.workOrder ? { workOrder: approval.workOrder } : {}),
              ...(anchorMovePayload ? { anchorMove: anchorMovePayload } : {}),
            })) as { moved: number; addedTracks: number; addedVias?: number };
            requireState(
              receipt?.moved === expectedMoveCount &&
                receipt?.addedTracks === strokes.length &&
                (receipt?.addedVias ?? 0) === vias.length,
              '组合提交回执不一致',
            );
            recordConfirmIfGated(receipt.moved);
            retire(ticket);
            return {
              count: receipt.moved,
              addedTracks: receipt.addedTracks,
              addedVias: receipt.addedVias ?? 0,
              proposedSegments: copperSnap.proposedSegments,
            };
          }
          const digest = createHash('sha256')
            .update(
              JSON.stringify([
                stamp,
                expires,
                plan,
                toggled,
                ...(edited ? [true] : []),
                selected,
                ...(approval.workOrder ? [approval.workOrder] : []),
                ...(anchorMovePayload ? [anchorMovePayload] : []),
              ]),
            )
            .digest('hex');
          const count = await invoke(session, 'apply', {
            target,
            plan,
            stamp,
            expires,
            digest,
            toggled,
            ...(edited ? { edited: true } : {}),
            selected,
            ...(approval.workOrder ? { workOrder: approval.workOrder } : {}),
            ...(anchorMovePayload ? { anchorMove: anchorMovePayload } : {}),
          });
          requireState(count === expectedMoveCount, '提交回执不一致');
          recordConfirmIfGated(Number(count));
          retire(ticket);
          return { count };
        } catch (error) {
          const msg = String(error);
          if (msg.includes('方案摘要不符') || msg.includes('候选授权不匹配')) {
            retire(ticket);
            throw error;
          }
          if (msg.includes('已整组回滚并核验') || msg.includes('未写入')) {
            throw error;
          }
          // Uncertain commit state: must retire ticket so caller cannot accidentally double-write.
          retire(ticket);
          throw new Error(`提交状态未确认，请先检查画布，不要重试。${error}`);
        }
      } finally {
        inFlightConfirms.delete(ticket);
      }
    });
  };

  function getTicketContext(ticket: string) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    if (!current) return null;
    if (current.ticketKind === 'passive_array' && current.arrayScene) {
      const scene = current.arrayScene;
      const review = drawing(scene, current.plan);
      const anchorPart = scene.parts.find((p) => p.id === current.plan.anchor);
      const brief = resolveBrief?.(scene) ?? null;
      const constraints = resolveConstraints?.(scene) ?? null;
      return {
        session: current.session,
        target: current.target,
        stamp: current.stamp,
        expires: current.expires,
        scene,
        plan: current.plan,
        review,
        scope: { single: false, outline: false, overLimit: false, links: [], groups: [] },
        anchorLayer: anchorPart?.layer ?? 1,
        brief,
        constraints,
        locked: [
          ...new Set([
            ...(current.arrayMeta?.fixedRefs ?? []),
            ...(constraints?.locked_refs.map((l) => l.ref) ?? []),
          ]),
        ],
        ticketKind: current.ticketKind,
        workOrder: current.workOrder,
        virtualAnchorMove: current.virtualAnchorMove,
        moduleAnchors: current.moduleAnchors,
        layoutMode: current.layoutMode ?? 'relaxed',
        microConfig: current.microConfig,
        microMetrics: current.microMetrics,
        microJudge: current.microJudge,
        microAlternates: current.microAlternates?.map((a) => a.label),
      };
    }
    const cache = current.discovery;
    const scope = cache?.root.scope;
    if (!cache || !scope) return null;
    const { scene, root, history } = cache;
    const review = history.length
      ? drawing(scene, current.plan, inspectEdit(scene, current.plan, root.priorities, root.feeds))
      : drawing(scene, current.plan, root);
    const anchorPart = scene.parts.find((p) => p.id === current.plan.anchor);
    const brief = resolveBrief?.(scene) ?? null;
    const constraints = resolveConstraints?.(scene) ?? null;
    return {
      session: current.session,
      target: current.target,
      stamp: current.stamp,
      expires: current.expires,
      scene,
      plan: current.plan,
      review,
      scope,
      anchorLayer: anchorPart?.layer ?? 1,
      brief,
      constraints,
      locked: [
        ...new Set([
          ...historyLocks(history),
          ...(constraints?.locked_refs.map((l) => l.ref) ?? []),
        ]),
      ],
      ticketKind: current.ticketKind ?? 'peripheral',
      workOrder: current.workOrder,
      virtualAnchorMove: current.virtualAnchorMove,
      moduleAnchors: current.moduleAnchors,
      layoutMode: current.layoutMode ?? 'compact',
      microConfig: current.microConfig,
      microMetrics: current.microMetrics,
      microJudge: current.microJudge,
      microAlternates: current.microAlternates?.map((a) => a.label),
    };
  }

  /**
   * Millisecond live `Micro-Judge` evaluation for a live sandbox ticket (and optional edited `Proposal`).
   * Reuses cached `current.microSample` when constraints have not changed so `voxel_plan` / `trial_edit` loops pay ~2–5 ms.
   */
  async function evaluateTicketMicroJudge(
    ticket: string,
    planOverride?: Proposal,
    opts: {
      compareWithPlan?: Proposal;
      judgeMode?: MicroJudgeMode;
    } = {},
  ): Promise<{ report: MicroJudgeReport; diff?: MicroJudgeDiffReport } | null> {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    if (!current || !cache) return null;
    const judgeMode: MicroJudgeMode = opts.judgeMode ?? current.microConfig?.judgeMode ?? 'balanced';
    const targetPlan = planOverride ?? current.plan;
    const constraints = resolveConstraints?.(cache.scene) ?? null;
    const curConstraintsSig = JSON.stringify({
      ex: (constraints?.protected_exits ?? []).map((e) => `${e.ref}:${e.pin}`).sort(),
      pr: (constraints?.priority_targets ?? []).map((p) => `${p.target_ic}:${p.ref}`).sort(),
    });
    if (current.microSample && current.microSampleConstraintsSig !== curConstraintsSig) {
      // Persisted constraints changed while ticket was live -> invalidate cached sample & baseline report
      current.microSample = undefined;
      current.microJudge = undefined;
      current.microSampleConstraintsSig = undefined;
    }

    // Fast path: reuse cached baseline report when evaluating unchanged ticket plan with same judge mode
    const expectedJudgeId = judgeMode === 'copper' ? 'micro_judge_copper' : 'micro_judge_balanced';
    if (
      !planOverride &&
      !opts.compareWithPlan &&
      current.microJudge &&
      current.microJudge.judge_model_id === expectedJudgeId
    ) {
      return { report: current.microJudge };
    }

    const afterEval = await evaluateProposalWithMicroJudge(cache.scene, targetPlan, {
      sample: current.microSample ?? null,
      toggled: cache.toggled,
      constraints,
      workOrder: current.workOrder ?? null,
      judgeMode,
    }).catch(() => null);
    if (!afterEval) return null;
    if (!current.microSample) {
      current.microSample = afterEval.sample;
      current.microSampleConstraintsSig = curConstraintsSig;
    }
    if (!planOverride && current.microJudge?.judge_model_id !== expectedJudgeId) {
      current.microJudge = afterEval.report;
    }

    if (!opts.compareWithPlan) {
      return { report: afterEval.report };
    }

    let beforeReport: MicroJudgeReport | null = null;
    if (
      opts.compareWithPlan === current.plan &&
      current.microJudge &&
      current.microJudge.judge_model_id === expectedJudgeId
    ) {
      beforeReport = current.microJudge;
    } else {
      const beforeEval = await evaluateProposalWithMicroJudge(cache.scene, opts.compareWithPlan, {
        sample: current.microSample,
        toggled: cache.toggled,
        constraints,
        workOrder: current.workOrder ?? null,
        judgeMode,
      }).catch(() => null);
      beforeReport = beforeEval?.report ?? null;
    }
    return {
      report: afterEval.report,
      diff: diffMicroJudgeReports(beforeReport, afterEval.report),
    };
  }

  /** Resolve the exact `Proposal` corresponding to a preview `choice` (`best` / `translation` / `before`). */
  function resolveTicketPlanForChoice(ticket: string, choice: 'best' | 'translation' | 'before'): Proposal | undefined {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    if (!current) return undefined;
    if (choice === 'translation') return current.translation ?? current.plan;
    if (choice === 'before' && !current.discovery?.history.length) return current.before ?? current.plan;
    return current.plan;
  }

  /**
   * Atomically switch a live sandbox ticket to one of its pre-verified Micro showdown finalists
   * (e.g. Corridor-NMS Top-2 diverse candidate or `relaxed_bumper`) with zero neural recomputation.
   * Retires the old ticket ID and mints a fresh ticket ID while updating `cache.root` and clearing
   * stale copper/routeHints/history so workbench `adjust`, in-flight `copper`, and `chatProposals` never race!
   */
  function switchTicketMicroCandidate(ticket: string, candidateLabel: string) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache, '预览票据已过期或不支持候选切换，请重新读取选区');
    const alts = current.microAlternates ?? [];
    requireState(alts.length > 0, '当前票据没有可供切换的 Micro 候选方案');
    const needle = candidateLabel.trim().toLowerCase();
    const matched = alts.find((a) => a.label.toLowerCase() === needle);
    requireState(
      matched,
      `未找到候选方案 "${candidateLabel}"，可选值：${alts.map((a) => a.label).join(', ')}`,
    );

    const verifiedPlan = placementPolicy(cache.scene, cache.toggled, current.workOrder).checkEdits(matched.plan.moves);
    if (current.workOrder) {
      validateProposalAgainstWorkOrder(cache.scene, verifiedPlan, current.workOrder);
    }
    const guides = inspectEdit(cache.scene, verifiedPlan, cache.root.priorities, cache.root.feeds);
    const nextRoot = { ...cache.root, ...guides, best: verifiedPlan, relief: undefined };
    const review = drawing(cache.scene, verifiedPlan, nextRoot);
    const nextExpires = renew(current.expires);
    const nextMicroMetrics = current.microMetrics
      ? {
          ...current.microMetrics,
          winnerLabel: matched.label,
          winnerSource: matched.source,
          neuralBeatRelaxed: matched.source !== 'relaxed_bumper',
        }
      : undefined;
    const nextTicketId = randomUUID();
    retire(ticket);
    pending.set(nextTicketId, {
      ...current,
      expires: nextExpires,
      plan: verifiedPlan,
      layoutMode: 'relaxed',
      restore: undefined,
      before: undefined,
      translation: undefined,
      copper: undefined,
      routeHints: undefined,
      guidesV2: undefined,
      guideRulesHash: undefined,
      guideRevision: (current.guideRevision ?? 0) + 1,
      microMetrics: nextMicroMetrics,
      microJudge: matched.judgeReport,
      discovery: {
        ...cache,
        root: nextRoot,
        history: [],
        fromBefore: false,
      },
    });
    return {
      ticket: nextTicketId,
      previousTicket: ticket,
      switchedTo: matched.label,
      review,
      microMetrics: nextMicroMetrics,
      microJudge: matched.judgeReport,
    };
  }

  async function renderTicketPreviewPng(ticket: string, reviewOverride?: ReturnType<typeof drawing>) {
    const ctx = getTicketContext(ticket);
    if (!ctx) return undefined;
    try {
      const ev = localEvidence(
        ctx.scene,
        reviewOverride ?? ctx.review,
        ctx.scope,
        ctx.locked,
        schematic,
        ctx.brief,
        ctx.constraints,
      );
      return await localImage(ev);
    } catch {
      return undefined;
    }
  }

  function renewTicket(ticket: string): boolean {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    if (!current) return false;
    current.expires = renew(current.expires);
    return true;
  }

  function getLatestTicketForSession(session?: string, moduleId?: string): string | null {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const modFilter = moduleId?.trim() || '';
    let bestId: string | null = null;
    let bestExpires = -1;
    for (const [id, t] of pending) {
      if (session && t.session !== session) continue;
      if (modFilter) {
        const tMod = t.workOrder?.moduleId ?? t.gateContext?.moduleId ?? '';
        if (tMod !== modFilter) continue;
      }
      if (t.expires > bestExpires) {
        bestExpires = t.expires;
        bestId = id;
      }
    }
    return bestId;
  }

  async function simulateTicketEdit(
    ticket: string,
    rawEdit: unknown,
    prior?: 'before',
    basePlanOverride?: Proposal,
  ) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache?.root.scope, '预览票据已过期或不支持试排，请先调用 eda_pcb_inspect_selection');
    current.expires = renew(current.expires);
    const rawParsed = readEdit(rawEdit);
    if (
      rawParsed.kind !== 'move' &&
      rawParsed.kind !== 'rotate' &&
      rawParsed.kind !== 'swap' &&
      rawParsed.kind !== 'batch'
    ) {
      throw new Error('沙盒试排仅支持 move / rotate / swap / batch 编辑操作');
    }
    const edit: Edit = rawParsed;
    const { scene, root, history, toggled } = cache;
    const ticketBasePlan = prior === 'before' && !history.length && current.before ? current.before : current.plan;
    const stepBasePlan = basePlanOverride ?? ticketBasePlan;
    const inspect = (p: Proposal) => drawing(scene, p, inspectEdit(scene, p, root.priorities, root.feeds));
    const ticketBaselineReview =
      history.length || prior === 'before' ? inspect(ticketBasePlan) : drawing(scene, ticketBasePlan, root);
    const beforeReview = basePlanOverride ? inspect(basePlanOverride) : ticketBaselineReview;
    const { plan: nextPlan, pendingCollisions } = applySandboxEdit(scene, stepBasePlan, toggled, edit);
    const afterReview = inspect(nextPlan);
    const warning = compareTrial(beforeReview, afterReview);
    const brief = resolveBrief?.(scene) ?? null;
    const constraints = resolveConstraints?.(scene) ?? null;
    const previewPngBase64 = await renderTicketPreviewPng(ticket, afterReview);
    return {
      session: current.session,
      ticket,
      anchorRef: afterReview.anchor.ref,
      edit,
      stepBasePlan,
      plan: nextPlan,
      pendingCollisions,
      readyToAdopt: pendingCollisions.length === 0,
      scene,
      ticketBaselineReview,
      beforeReview,
      afterReview,
      warning,
      brief,
      constraints,
      previewPngBase64,
    };
  }

  /**
   * Atomically stage a daemon-owned multi-step proposal's final collision-free pose
   * into the live workbench ticket as a single undoable history step.
   */
  function adoptProposalPlan(ticket: string, rawPlan: Proposal, representativeEdit?: Edit) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    requireState(current && cache, '预览已过期或不支持采纳，请先重新读取选区');
    const { scene, toggled, root } = cache;
    const conflicts = auditPlanClearance(scene, rawPlan, toggled);
    requireState(
      conflicts.length === 0,
      `方案仍有 ${conflicts.length} 处重叠或间距冲突（${conflicts.map((c) => c.ref).slice(0, 4).join('、')}），请先收尾消碰后再采纳`,
    );
    const verifiedPlan = placementPolicy(scene, toggled, current.workOrder).checkEdits(rawPlan.moves);
    if (current.workOrder) {
      validateProposalAgainstWorkOrder(scene, verifiedPlan, current.workOrder);
    }
    const history = cache.history.slice();
    requireState(history.length < 64, '本次调整已达 64 步，请撤销或重置');
    const fallbackRef = verifiedPlan.moves[0]?.ref ?? '';
    const recordEdit: Edit =
      representativeEdit ?? { kind: 'move', ref: fallbackRef, rightMm: 0, upMm: 0 };
    history.push({ edit: recordEdit, plan: verifiedPlan, adopted: true });
    const guides = inspectEdit(scene, verifiedPlan, root.priorities, root.feeds);
    const review = drawing(scene, verifiedPlan, guides);
    current.expires = renew(current.expires);
    const id = randomUUID();
    const result = {
      ticket: id,
      expires: current.expires,
      pcb: current.target.pcb.slice(-8),
      review,
      scope: root.scope,
      editDepth: history.length,
      historyLocks: historyLocks(history),
      ...(current.translation ? { translation: drawing(scene, current.translation) } : {}),
    };
    retire(ticket);
    pending.set(id, {
      ...current,
      restore: undefined,
      plan: verifiedPlan,
      copper: undefined,
      microJudge: undefined,
      discovery: { ...cache, history, fromBefore: cache.fromBefore },
    });
    return result;
  }

  function auditProposalPlan(ticket: string, plan: Proposal): PlanClearanceConflict[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    if (!current || !cache) return [];
    return auditPlanClearance(cache.scene, plan, cache.toggled);
  }

  function legacyHintsToGuidesV2(hints: readonly RouteHint3DInput[], startIdx = 0): GuideV2[] {
    return hints.map((h, i) => {
      const id = `legacy_${String(startIdx + i).padStart(4, '0')}`;
      if (h.kind === 'via') {
        return {
          guideId: id,
          scope: 'net',
          net: h.net,
          kind: 'via',
          stageIndex: 0,
          itemIndex: i,
          pointNm: { xNm: Math.round(h.xNm), yNm: Math.round(h.yNm) },
        } satisfies GuideV2;
      }
      if (h.kind === 'corridor') {
        return {
          guideId: id,
          scope: 'net',
          net: h.net,
          kind: 'corridor',
          layer: h.layer,
          stageIndex: 0,
          itemIndex: i,
          boundsNm: {
            minXNm: Math.min(h.bounds.minXNm, h.bounds.maxXNm),
            minYNm: Math.min(h.bounds.minYNm, h.bounds.maxYNm),
            maxXNm: Math.max(h.bounds.minXNm, h.bounds.maxXNm),
            maxYNm: Math.max(h.bounds.minYNm, h.bounds.maxYNm),
          },
        } satisfies GuideV2;
      }
      return {
        guideId: id,
        scope: 'global',
        kind: 'keepout',
        layer: h.layer,
        stageIndex: 0,
        itemIndex: i,
        boundsNm: {
          minXNm: Math.min(h.bounds.minXNm, h.bounds.maxXNm),
          minYNm: Math.min(h.bounds.minYNm, h.bounds.maxYNm),
          maxXNm: Math.max(h.bounds.minXNm, h.bounds.maxXNm),
          maxYNm: Math.max(h.bounds.minYNm, h.bounds.maxYNm),
        },
        ...(h.allowNet ? { allowNet: h.allowNet } : {}),
      } satisfies GuideV2;
    });
  }

  function setTicketRouteHints(
    ticket: string,
    hints: RouteHint3DInput[],
    mode: 'replace' | 'append' | 'clear' = 'append',
  ): RouteHint3DInput[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    requireState(current, '预览票据已过期，请重新读取选区');
    current.expires = renew(current.expires);
    const next =
      mode === 'clear'
        ? []
        : mode === 'replace'
          ? hints.slice()
          : [...(current.routeHints ?? []), ...hints];
    const capped = next.slice(-64);
    // V3.2 fix (Wave-3 S4 实测 C): keep guidesV2 synchronized as single source of truth so a
    // subsequent no-op GuideDeltaV2 never wipes legacy hints!
    current.guidesV2 = legacyHintsToGuidesV2(capped, 0);
    current.routeHints = lowerGuidesV2ToRouteHints(current.guidesV2);
    current.guideRevision = (current.guideRevision ?? 0) + 1;
    current.copper = undefined; // force fresh copper digest with updated hints
    return structuredClone(current.routeHints);
  }

  function getTicketRouteHints(ticket: string): RouteHint3DInput[] {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    return structuredClone(pending.get(ticket)?.routeHints ?? []);
  }

  function getTicketGuideState(ticket: string): GuideStateV2 {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    requireState(current, '预览票据已过期，请重新读取选区');
    const rulesHash = current.guideRulesHash ?? 'default';
    return {
      snapshotId: current.stamp,
      rulesHash,
      revision: current.guideRevision ?? 0,
      guides: structuredClone(current.guidesV2 ?? []),
    };
  }

  function applyTicketGuideDeltaV2(
    ticket: string,
    delta: GuideDeltaV2,
    opts?: {
      rulesHash?: string;
      mandatory?: ReadonlySet<string>;
      validate?: (guides: readonly GuideV2[]) => void;
      authorize?: (prev: GuideV2 | undefined, next: GuideV2 | undefined) => void;
    },
  ): GuideStateV2 {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    requireState(current, '预览票据已过期，请重新读取选区');
    const rulesHash = opts?.rulesHash ?? current.guideRulesHash ?? delta.rulesHash ?? 'default';
    const curState: GuideStateV2 = {
      snapshotId: current.stamp,
      rulesHash: current.guideRulesHash ?? rulesHash,
      revision: current.guideRevision ?? 0,
      guides: current.guidesV2 ?? [],
    };
    // Validate and compute next state BEFORE mutating ticket or renewing expiry!
    const nextState = applyGuideDeltaV2(curState, delta, {
      snapshotId: current.stamp,
      rulesHash,
      revision: curState.revision,
      mandatory: opts?.mandatory ?? new Set<string>(),
      validate: opts?.validate ?? (() => {}),
      authorize: opts?.authorize ?? (() => {}),
    });
    const nextHints = lowerGuidesV2ToRouteHints(nextState.guides);
    current.expires = renew(current.expires);
    current.guideRulesHash = nextState.rulesHash;
    current.guideRevision = nextState.revision;
    current.guidesV2 = structuredClone([...nextState.guides]);
    current.routeHints = nextHints;
    if (nextState.revision !== curState.revision) {
      current.copper = undefined;
    }
    return structuredClone(nextState);
  }

  async function previewCopperForPlan(
    ticket: string,
    planOverride?: Proposal,
    choice: 'best' | 'translation' | 'before' = 'best',
    options: PreviewCopper3DOptions = {},
  ) {
    for (const [id, t] of pending) if (t.expires <= Date.now()) retire(id);
    const current = pending.get(ticket);
    const cache = current?.discovery;
    const arrayScene = current?.ticketKind === 'passive_array' ? current.arrayScene : undefined;
    requireState(current && (cache || arrayScene), '补线预览已过期或需重新读取选区');
    current.expires = renew(current.expires);
    const resolvedChoice: 'best' | 'translation' | 'before' = planOverride
      ? 'best'
      : choice === 'translation' && current.translation
        ? 'translation'
        : choice === 'before' && !cache?.history.length && current.before
          ? 'before'
          : 'best';
    const plan =
      planOverride ??
      (resolvedChoice === 'translation'
        ? current.translation!
        : resolvedChoice === 'before'
          ? current.before!
          : current.plan);
    requireState(plan.moves.length, '没有对应的拟放方案');
    const valid = () =>
      requireState(pending.get(ticket) === current && Date.now() < current.expires, '预览已变化，补线结果失效');
    const evidence = await lock(async () => {
      valid();
      return (await invoke(current.session, 'copper', {
        target: current.target,
        stamp: current.stamp,
        ids: [plan.anchor, ...plan.moves.map((m) => m.id)],
      })) as CopperEvidence;
    });
    valid();
    requireState(evidence?.stamp === current.stamp, '画布或选区变化，补线预览已失效');
    const scene = cache ? cache.scene : arrayScene!;
    const guides = cache
      ? planOverride || cache.history.length || resolvedChoice === 'before'
        ? inspectEdit(scene, plan, cache.root.priorities, cache.root.feeds)
        : resolvedChoice === 'translation'
          ? undefined
          : cache.root
      : undefined;
    const effectiveHints = options.hints ?? current.routeHints;
    const preview = await previewCopperMaterialized(
      scene,
      plan,
      drawing(scene, plan, guides),
      evidence,
      {
        ...options,
        ...(effectiveHints?.length ? { hints: effectiveHints } : {}),
      },
    );
    valid();
    return { ...preview, effectiveChoice: resolvedChoice };
  }

  function bindTicketGateContext(ticket: string, gateContext: PcbLayoutTicketGateContext): boolean {
    const current = pending.get(ticket);
    if (!current) return false;
    current.gateContext = { ...gateContext };
    return true;
  }

  function getTicketGateContext(ticket: string): PcbLayoutTicketGateContext | null {
    const current = pending.get(ticket);
    return current?.gateContext ? { ...current.gateContext } : null;
  }

  /**
   * V2-P0-02/03/04 + V2-P1-01: Atomic gated preview wrapper.
   * 1. Verifies optional body.workOrder strictly matches locked workOrder (`work_order_mismatch_locked`).
   * 2. Dispatches P2 module on scheduler.
   * 3. Binds full `gateContext` (partitionKey, boardRevision, moduleId, dispatchEpoch, workOrderHash) to issued ticket.
   * 4. Releases P2 slot synchronously whenever preview throws OR returns `ok===false` / `ticket===null`!
   */
  async function previewWithGate(args: {
    scheduler: PcbGateScheduler;
    identity?: PcbBoardIdentity;
    moduleId: string;
    boardRevision?: string;
    dispatchEpoch?: number;
    body: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const lockedOrder = args.scheduler.getLockedMacroWorkOrder(args.moduleId);
    if (!lockedOrder) {
      throw new Error(`P2 门禁拦截：未找到已锁定工单 ${args.moduleId}`);
    }
    if (args.body.workOrder && typeof args.body.workOrder === 'object' && !Array.isArray(args.body.workOrder)) {
      const match = assertWorkOrderMatchesLocked(args.body.workOrder as Record<string, unknown>, lockedOrder);
      if (!match.ok) {
        throw new Error(match.error);
      }
    }
    const existingMod = args.scheduler.getModuleGateState(args.moduleId);
    let effectiveDispatchEpoch: number;
    if (args.dispatchEpoch !== undefined && existingMod?.status === 'running') {
      const snapRev = args.scheduler.getSnapshot().boardRevision;
      if (args.boardRevision && snapRev && args.boardRevision.trim() !== snapRev) {
        throw new Error(
          `board_revision_mismatch: 板卡版本不匹配（预期 ${snapRev}，收到 ${args.boardRevision}）`,
        );
      }
      if (existingMod.dispatchEpoch !== args.dispatchEpoch) {
        throw new Error(
          `dispatch_epoch_mismatch: 模块 ${args.moduleId} 当前派发代次为 ${existingMod.dispatchEpoch}，收到 ${args.dispatchEpoch}`,
        );
      }
      effectiveDispatchEpoch = existingMod.dispatchEpoch;
    } else {
      const dispatched = args.scheduler.dispatchLocalLayout(args.moduleId, {
        ...(args.boardRevision ? { boardRevision: args.boardRevision } : {}),
        ...(args.dispatchEpoch !== undefined &&
        existingMod?.status === 'needs_rework' &&
        existingMod.needsReworkReason === 'crashed_recovery' &&
        existingMod.dispatchEpoch === args.dispatchEpoch
          ? { resumeDispatchEpoch: args.dispatchEpoch }
          : {}),
      });
      if (!dispatched.ok || dispatched.dispatchEpoch === undefined) {
        throw new Error(dispatched.error ?? `P2 门禁拦截：无法派发模块 ${args.moduleId}`);
      }
      effectiveDispatchEpoch = dispatched.dispatchEpoch;
    }
    const effIdentity = args.identity ?? args.scheduler.identity;
    const partitionKey = normalizeBoardPartitionKey(effIdentity);
    const workOrderHash =
      args.scheduler.getLockedWorkOrderHash(args.moduleId) ?? computeCanonicalWorkOrderHash(lockedOrder);
    const gateContext: PcbLayoutTicketGateContext = {
      partitionKey,
      identity: effIdentity,
      boardRevision: args.boardRevision ?? args.scheduler.getSnapshot().boardRevision ?? undefined,
      moduleId: args.moduleId,
      dispatchEpoch: effectiveDispatchEpoch,
      workOrderHash,
    };
    try {
      const res = (await handler(
        { ...args.body, action: 'preview', workOrder: lockedOrder },
        { gateContext, scheduler: args.scheduler, boardRevision: gateContext.boardRevision },
      )) as Record<string, unknown>;
      const modState = args.scheduler.getModuleGateState(args.moduleId);
      const isVerifiedZeroMove = res.ok !== false && res.zeroMoveVerified === true && res.readbackVerified === true;
      const released = res.ok === false || (!isVerifiedZeroMove && (res.ticket === null || res.ticket === undefined));
      if (released && modState?.status === 'running') {
        const diag = res.arrayDiagnostics as { failureCode?: string; message?: string } | undefined;
        args.scheduler.failLocalLayout(
          args.moduleId,
          diag?.failureCode ?? diag?.message ?? 'preview_no_ticket',
          { boardRevision: gateContext.boardRevision, dispatchEpoch: effectiveDispatchEpoch },
        );
      }
      return {
        ...res,
        gate: {
          partitionKey,
          moduleId: args.moduleId,
          dispatchEpoch: effectiveDispatchEpoch,
          workOrderHash,
          boardRevision: gateContext.boardRevision,
          phase: args.scheduler.getSnapshot().phase,
          moduleStatus: args.scheduler.getModuleGateState(args.moduleId)?.status ?? null,
          ...(isVerifiedZeroMove
            ? {
                zeroMoveVerified: true,
                readbackVerified: true,
                readbackStamp: res.readbackStamp,
              }
            : {}),
          ...(released ? { releasedSlot: true } : {}),
        },
      };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      if (args.scheduler.getModuleGateState(args.moduleId)?.status === 'running') {
        args.scheduler.failLocalLayout(args.moduleId, errMsg, {
          boardRevision: gateContext.boardRevision,
          dispatchEpoch: effectiveDispatchEpoch,
        });
      }
      throw e;
    }
  }

  /** V2-P0-04: Atomic gated confirm wrapper enforcing preApplyGateCheck inside canvas lock before CLI apply. */
  async function confirmWithGate(args: {
    scheduler?: PcbGateScheduler;
    boardRevision?: string;
    preApplyGateCheck?: PcbLayoutGateOptions['preApplyGateCheck'];
    body: Record<string, unknown>;
  }) {
    return handler(args.body, {
      scheduler: args.scheduler,
      boardRevision: args.boardRevision,
      preApplyGateCheck: args.preApplyGateCheck,
    });
  }

  return Object.assign(handler, {
    getTicketContext,
    renewTicket,
    getLatestTicketForSession,
    simulateTicketEdit,
    adoptProposalPlan,
    auditProposalPlan,
    setTicketRouteHints,
    getTicketRouteHints,
    getTicketGuideState,
    applyTicketGuideDeltaV2,
    previewCopperForPlan,
    renderTicketPreviewPng,
    bindTicketGateContext,
    getTicketGateContext,
    previewWithGate,
    confirmWithGate,
    evaluateTicketMicroJudge,
    resolveTicketPlanForChoice,
    switchTicketMicroCandidate,
    invalidateTicketsForBoard: invalidateLocalTicketsForBoard,
  });
}
