/**
 * Core V4 PCB four-stage gate state machine (PcbGateScheduler).
 */

import {
  reconcileBriefVsPcb,
  validateWorkOrderPartition,
  type BoardRefInfo,
  type ModuleWorkOrder as MacroModuleWorkOrder,
} from '../../pcb/macroWorkOrder.js';
import type {
  BoardInvalidationListener,
  BoardInvalidationReason,
  LessonFeedbackBatchPayload,
  LessonFeedbackItem,
  LessonFeedbackOutcome,
  ModuleWorkOrder,
  NormalizedGateWorkOrder,
  PcbBoardIdentity,
  PcbBriefGateInput,
  PcbFinalReviewResult,
  PcbFinalReviewSubmission,
  PcbFloorplanLockResult,
  PcbGateCheckResult,
  PcbGatePhase,
  PcbGateSchedulerOptions,
  PcbGateSerializedState,
  PcbLocalDispatchOptions,
  PcbLocalDispatchResult,
  PcbLockReconcileBaseline,
  PcbModuleDigestReport,
  PcbModuleStatus,
  PcbNeedsReworkReason,
  PcbRedispatchTargetStage,
  PcbRedispatchTicket,
  PcbTrunkCompletionReport,
  PcbTrunkGateActionResult,
  PcbTrunkGateCheckResult,
  PcbUserRedispatchConfirmResult,
  RecordedLayoutConfirmEvidence,
  RegionBoxInput,
} from './types.js';
import {
  computeCanonicalWorkOrderHash,
  computeWorkOrdersSetHash,
  isBoxContainedWithin,
  isValidRegionBox,
  normalizeBoardPartitionKey,
  normalizeRef,
  normalizeRegionBox,
  normalizeToGateWorkOrder,
  notifyBoardInvalidated,
  parseStrictBoolean,
  parseStrictNonNegInt,
  parseStructuredArtifactText,
  pickNonEmptyStr,
  readNonEmptyArtifactFile,
  regionBoxesOverlap,
  resolveAndVerifyBoardRevisionInput,
  toMacroWorkOrder,
  validateDispatchEpochInput,
  validateDrcReportObject,
  validateModuleDigestObject,
  validateModuleWorkOrders,
  validateTrunkDigestObject,
} from './validators.js';

interface InternalModuleState {
  order: NormalizedGateWorkOrder;
  refSet: Set<string>;
  status: PcbModuleStatus;
  needsReworkReason: PcbNeedsReworkReason;
  digestPath: string | null;
  digestExported: boolean;
  blockedExitPorts: number;
  blockedPortNames: string[];
  runCount: number;
  dispatchEpoch: number;
  workOrderHash: string;
  plannedMoveCount: number | null;
  confirmVerified: boolean;
  zeroMoveVerified: boolean;
  appliedMoveCount: number;
  readbackStamp: string | null;
  confirmEvidence: RecordedLayoutConfirmEvidence | null;
}

export class PcbGateScheduler {
  readonly maxConcurrentLocal: number;
  readonly maxReviewRounds: number;
  readonly identity: PcbBoardIdentity;
  readonly requireVerifiedReconcile: boolean;
  readonly requireStrictEvidence: boolean;

  private boardRevision: string | null = null;
  private phase: PcbGatePhase = 'awaiting_brief';
  private briefReady = false;
  private blockingDriftCount = 0;
  private briefPath: string | null = null;
  private briefHash: string | null = null;
  private briefRevision = 0;
  private startedBriefRevision: number | null = null;
  private lockedBriefRevision: number | null = null;
  private verifiedWorkOrdersHash: string | null = null;
  private verifiedBoardRevision: string | null = null;
  private verifiedWorkOrdersSource: string | null = null;
  private verifiedWorkOrdersAt: string | null = null;
  private lockedWorkOrdersHash: string | null = null;
  private floorplanLocked = false;
  private trunkSummaryReady = false;
  private trunkSummaryPath: string | null = null;
  private reviewRound = 0;
  private reviewActive = false;
  private jobEpoch = 0;

  private modules = new Map<string, InternalModuleState>();
  private refOwnerMap = new Map<string, string>();
  private pendingDispatchQueue: PcbRedispatchTicket[] = [];

  /** 每轮使用的 lessonIds -> 关联模块集合 */
  private roundLessons = new Map<number, Map<string, Set<string>>>();
  /** 每轮显式验收结果 lessonId -> { outcome, note } */
  private roundLessonOutcomes = new Map<number, Map<string, { outcome: 'adopted' | 'rejected'; note?: string }>>();
  private history: Array<{ at: string; event: string; detail: string }> = [];
  private readonly onStateChange?: () => void;
  private readonly onBoardInvalidated?: BoardInvalidationListener;

  constructor(options: PcbGateSchedulerOptions = {}) {
    this.maxConcurrentLocal = Math.max(1, Math.floor(options.maxConcurrentLocal ?? 3));
    this.maxReviewRounds = Math.max(1, Math.floor(options.maxReviewRounds ?? 2));
    this.identity = options.identity ? { ...options.identity } : {};
    const rev = options.boardRevision ?? options.identity?.boardRevision;
    this.boardRevision = typeof rev === 'string' && rev.trim() ? rev.trim() : null;
    this.requireVerifiedReconcile = options.requireVerifiedReconcile === true;
    this.requireStrictEvidence = options.requireStrictEvidence === true;
    this.onStateChange = options.onStateChange;
    this.onBoardInvalidated = options.onBoardInvalidated;
  }

  private notifyChange(): void {
    try {
      this.onStateChange?.();
    } catch {
      /* persistence callback errors handled by registry */
    }
  }

  private emitBoardInvalidation(reason: BoardInvalidationReason): void {
    const key = normalizeBoardPartitionKey(this.identity);
    try {
      this.onBoardInvalidated?.(key, reason);
    } catch {
      /* callback isolation */
    }
    notifyBoardInvalidated(key, reason);
  }

  private checkBoardRevision(supplied?: string): { ok: true } | { ok: false; code: 'board_revision_mismatch'; error: string } {
    if (supplied === undefined || supplied === null || supplied === '') {
      return { ok: true };
    }
    const norm = String(supplied).trim();
    if (!norm) return { ok: true };
    if (this.boardRevision && norm !== this.boardRevision) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: 板卡快照版本已过期（预期 boardRevision=${this.boardRevision}，收到 ${norm}），拒绝过期回写`,
      };
    }
    return { ok: true };
  }

  /** 更新板卡版本；当版次发生变更且已有下游状态时，强制失效旧锁、旧摘要、已通过签核与在途票据（严禁外部关闭失效）。 */
  setBoardRevision(newRevision: string, _opts: { invalidateOnChange?: boolean } = {}): {
    changed: boolean;
    invalidated: boolean;
    boardRevision: string;
    phase: PcbGatePhase;
  } {
    const norm = String(newRevision ?? '').trim();
    if (!norm) {
      throw new Error('boardRevision 不能为空');
    }
    const prev = this.boardRevision;
    if (prev === norm) {
      return { changed: false, invalidated: false, boardRevision: norm, phase: this.phase };
    }
    this.boardRevision = norm;
    let invalidated = false;
    if (prev !== null) {
      // V2-P0-02: Whenever boardRevision changes from an established revision, ALWAYS invalidate downstream
      // and revoke in-flight tickets — NEVER honor external `invalidateOnChange: false`!
      invalidated = this.invalidateDownstream(`boardRevision changed ${prev} -> ${norm}`, true);
      this.emitBoardInvalidation('board_revision_changed');
    }
    this.log('board_revision_updated', `${prev ?? '(none)'} -> ${norm} (invalidated=${invalidated})`);
    this.notifyChange();
    return { changed: true, invalidated, boardRevision: norm, phase: this.phase };
  }

  private invalidateDownstream(reason: string, resetBriefToAwaiting: boolean): boolean {
    const hadDownstream =
      this.floorplanLocked ||
      this.trunkSummaryReady ||
      this.modules.size > 0 ||
      this.pendingDispatchQueue.length > 0 ||
      this.verifiedWorkOrdersHash !== null ||
      this.phase !== 'awaiting_brief';
    this.floorplanLocked = false;
    this.trunkSummaryReady = false;
    this.trunkSummaryPath = null;
    this.reviewActive = false;
    this.pendingDispatchQueue = [];
    this.startedBriefRevision = null;
    this.lockedBriefRevision = null;
    this.verifiedWorkOrdersHash = null;
    this.verifiedBoardRevision = null;
    this.verifiedWorkOrdersSource = null;
    this.verifiedWorkOrdersAt = null;
    this.lockedWorkOrdersHash = null;
    this.modules.clear();
    this.refOwnerMap.clear();
    if (resetBriefToAwaiting) {
      this.reviewRound = 0;
      this.briefReady = false;
      this.phase = 'awaiting_brief';
    } else if (this.briefReady && this.blockingDriftCount === 0) {
      this.phase = 'p1_ready';
    } else {
      this.phase = 'awaiting_brief';
    }
    this.log('downstream_invalidated', reason);
    return hadDownstream;
  }

  /**
   * V2-P0-03: Persists the canonical SHA-256 digest of a work-order set that passed
   * authoritative brief-vs-PCB reconciliation (`workorder/reconcile` or lockable `floorplan/draft`).
   */
  recordVerifiedWorkOrders(
    workOrders: ReadonlyArray<ModuleWorkOrder>,
    opts: { boardRevision?: string; source?: string } = {},
  ): { ok: boolean; verifiedWorkOrdersHash?: string; boardRevision?: string | null; code?: string; error?: string } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, code: revCheck.code, error: revCheck.error };
    }
    if (!Array.isArray(workOrders) || workOrders.length === 0) {
      return { ok: false, code: 'empty_work_orders', error: 'recordVerifiedWorkOrders 要求非空 workOrders 数组' };
    }
    const validation = validateModuleWorkOrders(workOrders as ModuleWorkOrder[]);
    if (!validation.ok) {
      return {
        ok: false,
        code: 'invalid_work_orders',
        error: `工单互斥校验失败，禁止登记已核验摘要：${validation.conflicts.map((c) => c.detail).join('；')}`,
      };
    }
    if (typeof opts.boardRevision === 'string' && opts.boardRevision.trim() && !this.boardRevision) {
      this.boardRevision = opts.boardRevision.trim();
    }
    const hash = computeWorkOrdersSetHash(workOrders);
    this.verifiedWorkOrdersHash = hash;
    this.verifiedBoardRevision = opts.boardRevision?.trim() || this.boardRevision;
    this.verifiedWorkOrdersSource = String(opts.source ?? 'workorder_reconcile').trim() || 'workorder_reconcile';
    this.verifiedWorkOrdersAt = new Date().toISOString();
    this.log('workorders_verified', `Verified ${workOrders.length} workOrders (${this.verifiedWorkOrdersSource}) hash=${hash.slice(0, 12)}`);
    this.notifyChange();
    return {
      ok: true,
      verifiedWorkOrdersHash: hash,
      boardRevision: this.verifiedBoardRevision,
    };
  }

  /**
   * V2-P0-05: Records planned move count from server-side planner for a running P2 module
   * so modules with `plannedMoveCount > 0` can NEVER be closed via `zeroMoveVerified`.
   */
  recordPlannedMoveCount(
    moduleId: string,
    plannedMoveCount: number,
    opts: { dispatchEpoch?: number; boardRevision?: string } = {},
  ): { ok: boolean; moduleId: string; code?: string; error?: string } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, moduleId, code: revCheck.code, error: revCheck.error };
    }
    if (this.phase !== 'p2_local_layout') {
      return { ok: false, moduleId, code: 'invalid_phase', error: `当前处于 ${this.phase} 阶段，无法记录规划移动数` };
    }
    const mod = this.modules.get(moduleId);
    if (!mod) return { ok: false, moduleId, code: 'module_not_found', error: `未找到模块 ${moduleId}` };
    if (mod.status !== 'running') {
      return { ok: false, moduleId, code: 'invalid_module_status', error: `模块 ${moduleId} 当前状态为 ${mod.status}` };
    }
    const epCheck = validateDispatchEpochInput(
      opts.dispatchEpoch,
      mod.dispatchEpoch,
      moduleId,
      this.requireStrictEvidence,
    );
    if (!epCheck.ok) {
      return { ok: false, moduleId, code: epCheck.code, error: epCheck.error };
    }
    if (typeof plannedMoveCount !== 'number' || !Number.isFinite(plannedMoveCount) || plannedMoveCount < 0) {
      return { ok: false, moduleId, code: 'invalid_planned_moves', error: 'plannedMoveCount 必须为非负整数' };
    }
    mod.plannedMoveCount = Math.floor(plannedMoveCount);
    this.notifyChange();
    return { ok: true, moduleId };
  }

  /**
   * V2-P0-05: Records authoritative server-side canvas confirm / 0-move readback receipt for a running P2 module.
   * ONLY invoked internally by layoutService after genuine canvas apply+readback or 0-move live readback!
   */
  recordLayoutConfirmEvidence(
    moduleId: string,
    opts: {
      dispatchEpoch?: number;
      boardRevision?: string;
      plannedMoveCount?: number;
      appliedMoveCount?: number;
      cliAppliedCount?: number;
      zeroMoveVerified?: boolean;
      readbackVerified?: boolean;
      readbackStamp?: string;
    } = {},
  ): { ok: boolean; moduleId: string; code?: string; error?: string } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, moduleId, code: revCheck.code, error: revCheck.error };
    }
    if (this.phase !== 'p2_local_layout') {
      return { ok: false, moduleId, code: 'invalid_phase', error: `当前处于 ${this.phase} 阶段，无法登记 P2 实盘确认记录` };
    }
    const mod = this.modules.get(moduleId);
    if (!mod) return { ok: false, moduleId, code: 'module_not_found', error: `未找到模块 ${moduleId}` };
    if (mod.status !== 'running' && !(mod.status === 'needs_rework' && mod.needsReworkReason === 'missing_digest')) {
      return { ok: false, moduleId, code: 'invalid_module_status', error: `模块 ${moduleId} 当前状态为 ${mod.status}，无法登记实盘确认记录` };
    }
    const epCheck = validateDispatchEpochInput(
      opts.dispatchEpoch,
      mod.dispatchEpoch,
      moduleId,
      this.requireStrictEvidence,
    );
    if (!epCheck.ok) {
      return { ok: false, moduleId, code: epCheck.code, error: epCheck.error };
    }
    const isZeroMove = opts.zeroMoveVerified === true;
    const rawApplied = opts.cliAppliedCount !== undefined ? opts.cliAppliedCount : opts.appliedMoveCount;
    const appliedCount =
      typeof rawApplied === 'number' && Number.isFinite(rawApplied) && Number.isInteger(rawApplied) && rawApplied >= 0
        ? rawApplied
        : isZeroMove
          ? 0
          : -1;
    const knownPlanned =
      typeof opts.plannedMoveCount === 'number' && Number.isFinite(opts.plannedMoveCount) && opts.plannedMoveCount >= 0
        ? Math.floor(opts.plannedMoveCount)
        : mod.plannedMoveCount;

    if (isZeroMove) {
      if ((mod.plannedMoveCount !== null && mod.plannedMoveCount > 0) || (knownPlanned !== null && knownPlanned > 0)) {
        return {
          ok: false,
          moduleId,
          code: 'zero_move_not_allowed',
          error: `P2 实证拦截：模块 ${moduleId} 规划移动数为 ${mod.plannedMoveCount ?? knownPlanned} (>0)，严禁以 zeroMoveVerified 方式通过`,
        };
      }
      if (appliedCount !== 0) {
        return {
          ok: false,
          moduleId,
          code: 'zero_move_not_allowed',
          error: `P2 实证拦截：零移动回读记录的 cliAppliedCount 必须为 0（收到 ${appliedCount}）`,
        };
      }
    } else if (this.requireStrictEvidence) {
      if (appliedCount <= 0) {
        return {
          ok: false,
          moduleId,
          code: 'unconfirmed_layout_execution',
          error: `P2 实证拦截：实盘 confirm 写入计数 cliAppliedCount 必须 > 0（收到 ${String(rawApplied)}）`,
        };
      }
      if (mod.plannedMoveCount !== null && mod.plannedMoveCount > 0 && appliedCount !== mod.plannedMoveCount) {
        return {
          ok: false,
          moduleId,
          code: 'unconfirmed_layout_execution',
          error: `P2 实证拦截：模块 ${moduleId} 实盘写入数 (${appliedCount}) 与规划移动数 (${mod.plannedMoveCount}) 不一致`,
        };
      }
    }

    const stamp = typeof opts.readbackStamp === 'string' ? opts.readbackStamp.trim() : '';
    if (this.requireStrictEvidence) {
      if (opts.readbackVerified !== true) {
        return {
          ok: false,
          moduleId,
          code: 'readback_not_verified',
          error: `P2 实证拦截：模块 ${moduleId} 缺少服务端画布回读确认 (readbackVerified=true)`,
        };
      }
      if (!stamp) {
        return {
          ok: false,
          moduleId,
          code: 'readback_not_verified',
          error: `P2 实证拦截：模块 ${moduleId} 缺少有效画布回读指纹 readbackStamp`,
        };
      }
    }

    const effectivePlanned = isZeroMove ? 0 : (knownPlanned ?? Math.max(0, appliedCount));
    const effectiveApplied = Math.max(0, appliedCount);
    mod.plannedMoveCount = effectivePlanned;
    mod.confirmVerified = !isZeroMove;
    mod.zeroMoveVerified = isZeroMove;
    mod.appliedMoveCount = effectiveApplied;
    mod.readbackStamp = stamp || mod.readbackStamp;
    mod.confirmEvidence = {
      moduleId,
      boardRevision: this.boardRevision,
      dispatchEpoch: mod.dispatchEpoch,
      mode: isZeroMove ? 'zero_move_readback' : 'confirm_apply',
      plannedMoveCount: effectivePlanned,
      cliAppliedCount: effectiveApplied,
      readbackVerified: true,
      readbackStamp: stamp,
      recordedAt: new Date().toISOString(),
    };
    this.log(
      'p2_confirm_recorded',
      `Recorded ${isZeroMove ? 'zeroMoveVerified' : 'confirmVerified'} for ${moduleId} (epoch=${mod.dispatchEpoch}, planned=${effectivePlanned}, cliApplied=${effectiveApplied})`,
    );
    this.notifyChange();
    return { ok: true, moduleId };
  }

  private verifyStoredConfirmEvidence(mod: InternalModuleState): { ok: true } | { ok: false; code: string; error: string } {
    const id = mod.order.moduleId;
    const ev = mod.confirmEvidence;
    if (!ev) {
      return {
        ok: false,
        code: 'unconfirmed_layout_execution',
        error: `P2 实证拦截：模块 ${id} 未经服务端真实画布写入确认或零移动画布回读登记，严禁标记 completed`,
      };
    }
    if (ev.moduleId !== id || ev.dispatchEpoch !== mod.dispatchEpoch) {
      return {
        ok: false,
        code: 'unconfirmed_layout_execution',
        error: `P2 实证拦截：模块 ${id} 的服务端执行回执与当前模块/代次不匹配（预期 epoch=${mod.dispatchEpoch}，回执 epoch=${ev.dispatchEpoch}）`,
      };
    }
    if (this.boardRevision && ev.boardRevision !== this.boardRevision) {
      return {
        ok: false,
        code: 'board_revision_mismatch',
        error: `board_revision_mismatch: 模块 ${id} 的服务端执行回执版本不匹配（预期 ${this.boardRevision}，回执 ${ev.boardRevision ?? '(none)'}）`,
      };
    }
    if (ev.readbackVerified !== true || !ev.readbackStamp) {
      return {
        ok: false,
        code: 'readback_not_verified',
        error: `P2 实证拦截：模块 ${id} 缺少服务端画布回读核验记录`,
      };
    }
    if (ev.mode === 'zero_move_readback') {
      if ((mod.plannedMoveCount !== null && mod.plannedMoveCount > 0) || ev.plannedMoveCount > 0 || ev.cliAppliedCount !== 0) {
        return {
          ok: false,
          code: 'zero_move_not_allowed',
          error: `P2 实证拦截：模块 ${id} 存在非零规划移动，严禁以零移动方式放行`,
        };
      }
      return { ok: true };
    }
    if (ev.cliAppliedCount <= 0) {
      return {
        ok: false,
        code: 'unconfirmed_layout_execution',
        error: `P2 实证拦截：模块 ${id} 服务端实盘写入数 cliAppliedCount 必须 > 0`,
      };
    }
    if (mod.plannedMoveCount !== null && mod.plannedMoveCount > 0 && ev.cliAppliedCount !== mod.plannedMoveCount) {
      return {
        ok: false,
        code: 'unconfirmed_layout_execution',
        error: `P2 实证拦截：模块 ${id} 服务端实盘写入数 (${ev.cliAppliedCount}) 与规划移动数 (${mod.plannedMoveCount}) 不一致`,
      };
    }
    return { ok: true };
  }

  getLockedWorkOrder(moduleId: string): NormalizedGateWorkOrder | null {
    const mod = this.modules.get(moduleId);
    return mod ? { ...mod.order, refs: mod.order.refs.slice(), dnpRefs: mod.order.dnpRefs.slice() } : null;
  }

  getLockedMacroWorkOrder(moduleId: string): MacroModuleWorkOrder | null {
    const mod = this.modules.get(moduleId);
    return mod ? toMacroWorkOrder(mod.order) : null;
  }

  getLockedWorkOrderHash(moduleId: string): string | null {
    const mod = this.modules.get(moduleId);
    return mod ? mod.workOrderHash : null;
  }

  getModuleGateState(moduleId: string): {
    moduleId: string;
    status: PcbModuleStatus;
    needsReworkReason: PcbNeedsReworkReason;
    dispatchEpoch: number;
    workOrderHash: string;
    confirmVerified: boolean;
    zeroMoveVerified: boolean;
  } | null {
    const mod = this.modules.get(moduleId);
    if (!mod) return null;
    return {
      moduleId: mod.order.moduleId,
      status: mod.status,
      needsReworkReason: mod.needsReworkReason,
      dispatchEpoch: mod.dispatchEpoch,
      workOrderHash: mod.workOrderHash,
      confirmVerified: mod.confirmVerified,
      zeroMoveVerified: mod.zeroMoveVerified,
    };
  }

  private currentTrackingRound(): number {
    return this.reviewRound > 0 ? this.reviewRound : 1;
  }

  private log(event: string, detail: string): void {
    this.history.push({ at: new Date().toISOString(), event, detail });
  }

  /** 记录当前轮次挂载/引用的 lessonIds，供 P4 终审后批量生成 lessons/feedback 载荷。 */
  recordRoundLessons(lessonIds: string[], moduleId?: string): void {
    if (!Array.isArray(lessonIds) || lessonIds.length === 0) return;
    const round = this.currentTrackingRound();
    let bucket = this.roundLessons.get(round);
    if (!bucket) {
      bucket = new Map<string, Set<string>>();
      this.roundLessons.set(round, bucket);
    }
    for (const raw of lessonIds) {
      const id = String(raw ?? '').trim();
      if (!id) continue;
      let mods = bucket.get(id);
      if (!mods) {
        mods = new Set<string>();
        bucket.set(id, mods);
      }
      if (moduleId) mods.add(moduleId);
    }
  }

  recordLessonOutcome(lessonId: string, outcome: 'adopted' | 'rejected', note?: string): void {
    const id = String(lessonId ?? '').trim();
    if (!id) return;
    const round = this.currentTrackingRound();
    this.recordRoundLessons([id]);
    let map = this.roundLessonOutcomes.get(round);
    if (!map) {
      map = new Map();
      this.roundLessonOutcomes.set(round, map);
    }
    map.set(id, { outcome, ...(note ? { note } : {}) });
  }

  // -------------------------------------------------------------------------
  // P1 宏观布局门禁 (Brief Ready + 1s Reconcile Zero Blocking Drift)
  // -------------------------------------------------------------------------

  markBriefReady(input: PcbBriefGateInput): { ok: boolean; phase: PcbGatePhase; reason?: string; error?: string } {
    if (!input || typeof input !== 'object') {
      const err = '参数非法：markBriefReady 必须传入对象载荷';
      return { ok: false, phase: this.phase, reason: err, error: err };
    }
    if (this.phase === 'passed' || this.phase === 'manual_intervention_required') {
      const err = `门禁拦截：当前处于终态 ${this.phase}，禁止直接改写 brief 状态，请先显式 reset 或切新板版次`;
      return { ok: false, phase: this.phase, reason: err, error: err };
    }
    const revCheck = this.checkBoardRevision(input.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, reason: revCheck.error, error: revCheck.error };
    }
    const readyParsed = parseStrictBoolean((input as unknown as Record<string, unknown>).briefReady, 'briefReady');
    if (!readyParsed.ok) {
      return { ok: false, phase: this.phase, reason: readyParsed.error, error: readyParsed.error };
    }
    const driftParsed = parseStrictNonNegInt(
      (input as unknown as Record<string, unknown>).blockingDriftCount,
      'blockingDriftCount',
      0,
    );
    if (!driftParsed.ok) {
      return { ok: false, phase: this.phase, reason: driftParsed.error, error: driftParsed.error };
    }

    if (typeof input.boardRevision === 'string' && input.boardRevision.trim() && !this.boardRevision) {
      this.boardRevision = input.boardRevision.trim();
    }

    const prevBriefHash = this.briefHash;
    const nextBriefPath = input.briefPath !== undefined ? String(input.briefPath).trim() || null : this.briefPath;
    const nextBriefHash = input.briefHash !== undefined ? String(input.briefHash).trim() || null : this.briefHash;
    const briefContentChanged =
      (input.briefPath !== undefined && nextBriefPath !== this.briefPath) ||
      (input.briefHash !== undefined && nextBriefHash !== this.briefHash) ||
      input.invalidateDownstream === true;

    this.briefReady = readyParsed.value;
    this.blockingDriftCount = driftParsed.value;
    this.briefPath = nextBriefPath;
    this.briefHash = nextBriefHash;
    this.briefRevision += 1;

    // If an already-set briefHash changed to a new hash, previous verified workOrders are stale.
    if (prevBriefHash !== null && nextBriefHash !== null && prevBriefHash !== nextBriefHash) {
      this.verifiedWorkOrdersHash = null;
      this.verifiedBoardRevision = null;
      this.verifiedWorkOrdersSource = null;
      this.verifiedWorkOrdersAt = null;
    }

    if (input.lessonIds?.length) {
      this.recordRoundLessons(input.lessonIds, '__board__');
    }

    if (this.briefReady && this.blockingDriftCount === 0) {
      if (briefContentChanged && this.phase !== 'awaiting_brief' && this.phase !== 'p1_ready') {
        this.invalidateDownstream('brief updated while downstream active -> reset to p1_ready', false);
      } else if (this.phase === 'awaiting_brief') {
        this.phase = 'p1_ready';
      }
      this.log('brief_ready', `briefReady=true, blockingDriftCount=0, briefRev=${this.briefRevision}`);
      this.notifyChange();
      return { ok: true, phase: this.phase };
    }

    // Revoke readiness & invalidate any in-flight/locked downstream phase (P1-03)
    this.invalidateDownstream(
      `brief revoked/drifted (briefReady=${this.briefReady}, blockingDriftCount=${this.blockingDriftCount})`,
      false,
    );
    this.phase = 'awaiting_brief';
    const reason = !this.briefReady
      ? '门禁拦截：终审交接官尚未生成有效 pcb-brief.yaml (briefReady !== true)'
      : `门禁拦截：1 秒对账发现 ${this.blockingDriftCount} 处阻断级位号/封装漂移，请先人工确认后再启动宏观布局`;
    this.log('brief_blocked', `briefReady=${this.briefReady}, blockingDriftCount=${this.blockingDriftCount}`);
    this.notifyChange();
    return {
      ok: false,
      phase: this.phase,
      reason,
      error: reason,
    };
  }

  canStartFloorplan(): PcbGateCheckResult {
    if (this.phase === 'passed') {
      return { allowed: false, reason: '当前板卡已通过 P4 整体终审，无需重复启动宏观布局' };
    }
    if (this.phase === 'manual_intervention_required') {
      return { allowed: false, reason: '门禁拦截：已达收敛轮次上限并转人工介入，禁止继续自动派发' };
    }
    if (this.phase === 'awaiting_user_redispatch_confirm') {
      return {
        allowed: false,
        reason: '门禁拦截：正在等待用户勾选确认 dispatch_queue，禁止静默自动回派 P1 宏观布局',
      };
    }
    if (!this.briefReady) {
      return {
        allowed: false,
        reason:
          'P1 start_floorplan 门禁拦截：尚未完成实板对账与 mark_brief_ready (briefReady === true)。若尚未生成 .eda-agent/pcb-brief.yaml，请先派发 S4 audit；若 pcb-brief.yaml 已落盘仅待转 PCB/开板对账，请先确认用户已完成「原理图转 PCB + 绘制单个矩形板框 + 打开 PCB」，随后直接派发 pcb_floorplan（P1 启动后可先执行实板对账与 mark_brief_ready 再调用 start_floorplan）。',
      };
    }
    if (this.blockingDriftCount > 0) {
      return {
        allowed: false,
        reason: `P1 门禁拦截：1 秒网表/位号对账存在 ${this.blockingDriftCount} 处阻断漂移，须先清零再启动 floorplan`,
      };
    }
    if (this.phase === 'p1_floorplan') {
      return { allowed: false, reason: 'P1 宏观布局已在运行中，不可重复启动' };
    }
    if (this.phase !== 'p1_ready') {
      return {
        allowed: false,
        reason: `P1 门禁拦截：源阶段白名单仅允许从 p1_ready 启动宏观布局（当前处于 ${this.phase}，须经用户确认 P1 回派才可重开）`,
      };
    }
    return { allowed: true };
  }

  startFloorplan(opts: { boardRevision?: string } = {}): { ok: boolean; phase: PcbGatePhase; error?: string } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, error: revCheck.error };
    }
    const check = this.canStartFloorplan();
    if (!check.allowed) {
      return { ok: false, phase: this.phase, error: check.reason };
    }
    this.phase = 'p1_floorplan';
    this.floorplanLocked = false;
    this.trunkSummaryReady = false;
    this.startedBriefRevision = this.briefRevision;
    this.log('p1_start', `Started P1 macro floorplan (briefRev=${this.briefRevision})`);
    this.notifyChange();
    return { ok: true, phase: this.phase };
  }

  /** Alias for `lockFloorplan` supporting unified Macro/Gate ModuleWorkOrder[] (P0-05). */
  lockMacroWorkOrders(
    workOrders: ModuleWorkOrder[],
    opts: { boardRevision?: string; reconcileBaseline?: PcbLockReconcileBaseline } = {},
  ): PcbFloorplanLockResult {
    return this.lockFloorplan(workOrders, opts);
  }

  lockFloorplan(
    workOrders: ModuleWorkOrder[],
    opts: { boardRevision?: string; reconcileBaseline?: PcbLockReconcileBaseline } = {},
  ): PcbFloorplanLockResult {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, code: revCheck.code, error: revCheck.error };
    }
    if (this.phase !== 'p1_floorplan') {
      return {
        ok: false,
        phase: this.phase,
        error: `P1 门禁拦截：当前处于 ${this.phase} 阶段，须先启动 P1 floorplan 才能锁定工单`,
      };
    }
    // Re-verify brief readiness & brief revision at lock time (P1-03)
    if (!this.briefReady || this.blockingDriftCount > 0) {
      this.floorplanLocked = false;
      this.phase = 'awaiting_brief';
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        error: 'P1 门禁拦截：锁定工单时复查发现 brief 已撤销或存在阻断漂移，已退回 awaiting_brief',
      };
    }
    if (this.startedBriefRevision !== null && this.briefRevision !== this.startedBriefRevision) {
      this.floorplanLocked = false;
      this.phase = 'p1_ready';
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        error: `P1 门禁拦截：brief 版本已变化 (${this.startedBriefRevision} -> ${this.briefRevision})，须重新启动 P1 宏观布局`,
      };
    }

    const validation = validateModuleWorkOrders(workOrders);
    if (!validation.ok) {
      this.floorplanLocked = false;
      this.log('p1_lock_rejected', `${validation.conflicts.length} work order conflicts`);
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        conflicts: validation.conflicts,
        error: `P1 互斥工单校验失败（${validation.conflicts.length} 项冲突）：${validation.conflicts.map((c) => c.detail).join('；')}`,
      };
    }

    const incomingSetHash = computeWorkOrdersSetHash(workOrders);

    // V2-P0-03: Enforce authoritative reconciliation / verified work-order digest before locking!
    if (this.requireVerifiedReconcile || opts.reconcileBaseline) {
      const hashMatched =
        this.verifiedWorkOrdersHash !== null &&
        this.verifiedWorkOrdersHash === incomingSetHash &&
        (!this.boardRevision || !this.verifiedBoardRevision || this.verifiedBoardRevision === this.boardRevision);

      if (!hashMatched) {
        const baseline = opts.reconcileBaseline;
        if (!baseline) {
          this.floorplanLocked = false;
          this.log('p1_lock_rejected_unverified', `Unverified workOrders hash=${incomingSetHash.slice(0, 12)}`);
          this.notifyChange();
          return {
            ok: false,
            phase: this.phase,
            code: 'unverified_work_orders',
            error:
              'P1 门禁拦截：工单集合未通过权威对账/可行草案验证（需先经同版 floorplan/draft 或 workorder/reconcile 登记摘要，或锁单时提供完整 reconcileBaseline 并零漂移通过）',
          };
        }
        const macroOrders = workOrders.map((w) => toMacroWorkOrder(normalizeToGateWorkOrder(w)));
        const derivedBoardRefs: ReadonlyArray<string | BoardRefInfo> =
          baseline.boardRefs && baseline.boardRefs.length > 0
            ? baseline.boardRefs
            : (baseline.pcbParts ?? []).map((p) => ({
                ref: p.ref,
                dnp: p.dnp,
              }));
        const partReport = validateWorkOrderPartition(
          macroOrders,
          derivedBoardRefs,
          baseline.boardOutline,
          {
            ...baseline.partitionOptions,
            pcbParts: baseline.partitionOptions?.pcbParts ?? baseline.pcbParts,
            pcbNets: baseline.partitionOptions?.pcbNets ?? baseline.pcbNets,
          },
        );
        const recReport = reconcileBriefVsPcb(
          baseline.briefModules ?? [],
          baseline.pcbParts ?? [],
          baseline.pcbNets ?? [],
          baseline.reconcileOptions,
        );
        if (!partReport.valid || !recReport.readyForFloorplan || recReport.blockerCount > 0) {
          this.floorplanLocked = false;
          const partMsgs = partReport.issues.filter((i) => i.severity === 'error').map((i) => i.message);
          const recMsgs = recReport.questions.filter((q) => q.severity === 'blocker').map((q) => q.question);
          this.log('p1_lock_rejected_reconcile', `Inline reconcile failed (partValid=${partReport.valid}, recReady=${recReport.readyForFloorplan}, blockers=${recReport.blockerCount})`);
          this.notifyChange();
          return {
            ok: false,
            phase: this.phase,
            code: 'reconcile_verification_failed',
            error: `P1 门禁拦截：现场对账/分区复核未通过（blockerCount=${recReport.blockerCount}）：${[...partMsgs, ...recMsgs].slice(0, 5).join('；') || '基线不完整或存在漂移'}`,
          };
        }
        this.verifiedWorkOrdersHash = incomingSetHash;
        this.verifiedBoardRevision = this.boardRevision;
        this.verifiedWorkOrdersSource = 'inline_reconcile';
        this.verifiedWorkOrdersAt = new Date().toISOString();
      }
    }

    this.modules.clear();
    this.refOwnerMap.clear();
    for (const rawOrder of workOrders) {
      const normalized = normalizeToGateWorkOrder(rawOrder);
      const id = normalized.moduleId;
      const refSet = new Set(normalized.refs);
      for (const r of refSet) this.refOwnerMap.set(r, id);
      if (normalized.lessonIds.length) {
        this.recordRoundLessons(normalized.lessonIds, id);
      }
      this.modules.set(id, {
        order: normalized,
        refSet,
        status: 'pending',
        needsReworkReason: null,
        digestPath: null,
        digestExported: false,
        blockedExitPorts: 0,
        blockedPortNames: [],
        runCount: 0,
        dispatchEpoch: 0,
        workOrderHash: computeCanonicalWorkOrderHash(normalized),
        plannedMoveCount: null,
        confirmVerified: false,
        zeroMoveVerified: false,
        appliedMoveCount: 0,
        readbackStamp: null,
        confirmEvidence: null,
      });
    }

    this.floorplanLocked = true;
    this.lockedBriefRevision = this.briefRevision;
    this.lockedWorkOrdersHash = incomingSetHash;
    this.trunkSummaryReady = false;
    this.phase = 'p2_local_layout';
    const lockedModuleIds = Array.from(this.modules.keys());
    this.log('p1_locked', `Locked ${lockedModuleIds.length} mutex work orders: ${lockedModuleIds.join(', ')}`);
    this.notifyChange();
    return { ok: true, phase: this.phase, lockedModuleIds, lockedWorkOrdersHash: incomingSetHash };
  }

  // -------------------------------------------------------------------------
  // P2 异区并发局部布局门禁 (Mutex Work Orders + Max Concurrent Local)
  // -------------------------------------------------------------------------

  private getActiveLocalModules(): InternalModuleState[] {
    return Array.from(this.modules.values()).filter((m) => m.status === 'running');
  }

  canDispatchLocalLayout(moduleId: string, opts: PcbLocalDispatchOptions = {}): PcbGateCheckResult {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { allowed: false, reason: revCheck.error };
    }
    if (this.phase === 'awaiting_user_redispatch_confirm') {
      return {
        allowed: false,
        reason: 'P2 门禁拦截：正在等待用户勾选确认 dispatch_queue，禁止静默自动回派局部布局',
      };
    }
    if (this.phase === 'manual_intervention_required') {
      return { allowed: false, reason: 'P2 门禁拦截：已转人工介入，禁止继续自动派发局部布局' };
    }
    if (!this.floorplanLocked || this.phase !== 'p2_local_layout') {
      return {
        allowed: false,
        reason: `P2 门禁拦截：必须先锁定 P1 宏观工单 (floorplan_locked) 才能派发局部布局（当前阶段：${this.phase}）`,
      };
    }

    const mod = this.modules.get(moduleId);
    if (!mod) {
      return { allowed: false, reason: `P2 门禁拦截：未在已锁定宏观工单中找到模块 ${moduleId}` };
    }
    if (mod.status === 'running') {
      return { allowed: false, reason: `P2 门禁拦截：模块 ${moduleId} 正在局部布局中，禁止同模块重复派发` };
    }
    if (mod.status === 'completed') {
      return {
        allowed: false,
        reason: `P2 门禁拦截：模块 ${moduleId} 已完成封盒导出，须经受阻出口打回或用户勾选回派才可重新派发`,
      };
    }

    const active = this.getActiveLocalModules();
    if (active.length >= this.maxConcurrentLocal) {
      return {
        allowed: false,
        reason: `P2 门禁拦截：当前并发局部布局模块已达上限 (${active.length}/${this.maxConcurrentLocal})`,
      };
    }

    // Hard check: cross-module ref poaching / runtime ref override out of whitelist
    const requestedRefs = opts.refsOverride
      ? opts.refsOverride.map(normalizeRef).filter(Boolean)
      : mod.order.refs;
    for (const ref of requestedRefs) {
      const owner = this.refOwnerMap.get(ref);
      if (owner && owner !== moduleId) {
        return {
          allowed: false,
          reason: `P2 门禁拦截：跨模块抢件！模块 ${moduleId} 试图操作归属于 ${owner} 的位号 ${ref}`,
        };
      }
      if (!mod.refSet.has(ref)) {
        return {
          allowed: false,
          reason: `P2 门禁拦截：位号 ${ref} 不在模块 ${moduleId} 锁定的 refs 白名单内`,
        };
      }
    }

    // Hard check: regionBox containment & non-overlap with all active running modules
    const candidateBox = opts.regionBoxOverride
      ? normalizeRegionBox(opts.regionBoxOverride)
      : mod.order.regionBox;
    if (!isValidRegionBox(candidateBox)) {
      return { allowed: false, reason: `P2 门禁拦截：模块 ${moduleId} 的目标区域盒非法` };
    }
    if (opts.regionBoxOverride && !isBoxContainedWithin(candidateBox, mod.order.regionBox)) {
      return {
        allowed: false,
        reason: `P2 门禁拦截：模块 ${moduleId} 请求的布局区域越出 P1 锁定的物理保护疆界`,
      };
    }
    for (const other of active) {
      if (regionBoxesOverlap(candidateBox, other.order.regionBox)) {
        return {
          allowed: false,
          reason: `P2 门禁拦截：模块 ${moduleId} 与运行中模块 ${other.order.moduleId} 的区域盒重叠，禁止并发`,
        };
      }
    }

    return { allowed: true };
  }

  dispatchLocalLayout(moduleId: string, opts: PcbLocalDispatchOptions = {}): PcbLocalDispatchResult {
    const check = this.canDispatchLocalLayout(moduleId, opts);
    if (!check.allowed) {
      return {
        ok: false,
        moduleId,
        activeModuleIds: this.getActiveLocalModules().map((m) => m.order.moduleId),
        error: check.reason,
      };
    }
    const mod = this.modules.get(moduleId)!;
    const isCrashedSameEpochResume =
      mod.status === 'needs_rework' &&
      mod.needsReworkReason === 'crashed_recovery' &&
      mod.dispatchEpoch > 0 &&
      opts.resumeDispatchEpoch !== undefined &&
      opts.resumeDispatchEpoch === mod.dispatchEpoch;
    if (!isCrashedSameEpochResume) {
      this.jobEpoch += 1;
      mod.runCount += 1;
      mod.dispatchEpoch = this.jobEpoch;
    }
    mod.status = 'running';
    mod.needsReworkReason = null;
    mod.digestExported = false;
    mod.blockedExitPorts = 0;
    mod.blockedPortNames = [];
    mod.plannedMoveCount = null;
    mod.confirmVerified = false;
    mod.zeroMoveVerified = false;
    mod.appliedMoveCount = 0;
    mod.readbackStamp = null;
    mod.confirmEvidence = null;
    if (opts.lessonIds?.length) {
      this.recordRoundLessons(opts.lessonIds, moduleId);
    }
    const activeModuleIds = this.getActiveLocalModules().map((m) => m.order.moduleId);
    this.log('p2_dispatch', `Dispatched ${moduleId} (epoch=${mod.dispatchEpoch}, active=${activeModuleIds.join(',')})`);
    this.notifyChange();
    return { ok: true, moduleId, activeModuleIds, dispatchEpoch: mod.dispatchEpoch };
  }

  /** Failure compensation for P2 local layout: releases concurrency slot and marks `needs_rework`. */
  failLocalLayout(
    moduleId: string,
    reason: string,
    opts: { boardRevision?: string; dispatchEpoch?: number } = {},
  ): { ok: boolean; moduleId: string; status?: PcbModuleStatus; dispatchEpoch?: number; code?: string; error?: string } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, moduleId, code: revCheck.code, error: revCheck.error };
    }
    const mod = this.modules.get(moduleId);
    if (!mod) return { ok: false, moduleId, error: `未找到模块 ${moduleId}` };
    if (mod.status !== 'running') {
      return { ok: false, moduleId, error: `模块 ${moduleId} 当前状态为 ${mod.status}，无法执行失败补偿` };
    }
    const epCheck = validateDispatchEpochInput(
      opts.dispatchEpoch,
      mod.dispatchEpoch,
      moduleId,
      this.requireStrictEvidence,
    );
    if (!epCheck.ok) {
      return { ok: false, moduleId, code: epCheck.code, error: epCheck.error };
    }
    mod.status = 'needs_rework';
    mod.needsReworkReason = 'failed';
    mod.digestExported = false;
    mod.confirmVerified = false;
    mod.zeroMoveVerified = false;
    mod.confirmEvidence = null;
    this.log('p2_failed', `Failed ${moduleId} (epoch=${mod.dispatchEpoch}): ${reason}`);
    this.notifyChange();
    return { ok: true, moduleId, status: mod.status, dispatchEpoch: mod.dispatchEpoch };
  }

  completeLocalLayout(
    moduleId: string,
    report: PcbModuleDigestReport,
  ): { ok: boolean; moduleId: string; status?: PcbModuleStatus; needsDigest?: boolean; dispatchEpoch?: number; code?: string; error?: string } {
    if (!report || typeof report !== 'object') {
      return { ok: false, moduleId, error: 'completeLocalLayout 必须传入合法 report 对象' };
    }
    const revCheck = this.checkBoardRevision(report.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, moduleId, code: revCheck.code, error: revCheck.error };
    }
    if (this.phase !== 'p2_local_layout') {
      return { ok: false, moduleId, error: `P2 门禁拦截：当前处于 ${this.phase} 阶段，无法提交局部模块完成报告` };
    }
    const mod = this.modules.get(moduleId);
    if (!mod) {
      return { ok: false, moduleId, error: `未找到模块 ${moduleId}` };
    }
    if (mod.status !== 'running') {
      return { ok: false, moduleId, error: `模块 ${moduleId} 当前状态为 ${mod.status}，无法提交封盒摘要` };
    }
    const epCheck = validateDispatchEpochInput(
      (report as unknown as Record<string, unknown>).dispatchEpoch,
      mod.dispatchEpoch,
      moduleId,
      this.requireStrictEvidence,
    );
    if (!epCheck.ok) {
      return { ok: false, moduleId, code: epCheck.code, error: epCheck.error };
    }

    const exportedParsed = parseStrictBoolean(
      (report as unknown as Record<string, unknown>).digestExported,
      'digestExported',
    );
    if (!exportedParsed.ok) {
      return { ok: false, moduleId, error: exportedParsed.error };
    }
    const blockedParsed = parseStrictNonNegInt(
      (report as unknown as Record<string, unknown>).blockedExitPorts,
      'blockedExitPorts',
      0,
    );
    if (!blockedParsed.ok) {
      return { ok: false, moduleId, error: blockedParsed.error };
    }

    if (report.confirmVerified !== undefined && typeof report.confirmVerified !== 'boolean') {
      return { ok: false, moduleId, error: '参数 confirmVerified 必须为布尔值' };
    }
    if (report.zeroMoveVerified !== undefined && typeof report.zeroMoveVerified !== 'boolean') {
      return { ok: false, moduleId, error: '参数 zeroMoveVerified 必须为布尔值' };
    }
    // V2-P0-05: NEVER trust report.confirmVerified/zeroMoveVerified to mutate mod confirmation state!
    // In strict mode, execution confirmation MUST already exist as an authoritative server-side confirmEvidence
    // recorded by layoutService.confirmWithGate or verified 0-move live canvas readback.
    if (this.requireStrictEvidence && report.zeroMoveVerified === true && mod.plannedMoveCount !== null && mod.plannedMoveCount > 0) {
      return {
        ok: false,
        moduleId,
        status: mod.status,
        dispatchEpoch: mod.dispatchEpoch,
        code: 'zero_move_not_allowed',
        error: `P2 实证拦截：模块 ${moduleId} 规划移动数为 ${mod.plannedMoveCount} (>0)，严禁以 zeroMoveVerified 方式通过`,
      };
    }

    const digestPath = String(report.digestPath ?? '').trim();
    const hasValidDigest = exportedParsed.value && digestPath.length > 0;
    const storedConfirmCheck = this.requireStrictEvidence
      ? this.verifyStoredConfirmEvidence(mod)
      : { ok: true as const };

    // P1-04: Never deadlock by marking completed when digest is missing! Mark needs_rework so digest can be submitted or module re-dispatched.
    if (!hasValidDigest) {
      if (report.appliedLessonIds?.length) {
        this.recordRoundLessons(report.appliedLessonIds, moduleId);
        for (const lid of report.appliedLessonIds) this.recordLessonOutcome(lid, 'adopted');
      }
      if (report.rejectedLessonIds?.length) {
        this.recordRoundLessons(report.rejectedLessonIds, moduleId);
        for (const lid of report.rejectedLessonIds) this.recordLessonOutcome(lid, 'rejected');
      }
      mod.digestPath = digestPath || null;
      mod.digestExported = false;
      mod.blockedExitPorts = blockedParsed.value;
      mod.blockedPortNames = Array.isArray(report.blockedPortNames) ? report.blockedPortNames.slice() : [];
      mod.status = 'needs_rework';
      // V2-P1-01 + V2-P0-05: Only allow digest-only recovery (`missing_digest`) if server confirmEvidence is valid (or non-strict unit mode).
      mod.needsReworkReason = !this.requireStrictEvidence || storedConfirmCheck.ok ? 'missing_digest' : 'failed';
      this.log(
        'p2_missing_digest',
        `Module ${moduleId} finished without valid digest -> needs_rework (reason=${mod.needsReworkReason})`,
      );
      this.notifyChange();
      return {
        ok: false,
        moduleId,
        status: mod.status,
        needsDigest: mod.needsReworkReason === 'missing_digest',
        dispatchEpoch: mod.dispatchEpoch,
        error: `模块 ${moduleId} 未导出有效封盒摘要 (digestExported=${exportedParsed.value}, digestPath='${digestPath}')，已标记 needs_rework`,
      };
    }

    // V2-P0-05: Strict execution receipt + structured artifact content verification BEFORE ANY state mutation!
    if (this.requireStrictEvidence) {
      if (!storedConfirmCheck.ok) {
        this.log('p2_complete_rejected_unconfirmed', `Blocked unconfirmed P2 completion for ${moduleId}`);
        this.notifyChange();
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: storedConfirmCheck.code,
          error: storedConfirmCheck.error,
        };
      }
      const artifactLabel = `模块 ${moduleId} 封盒摘要`;
      const fileRead = readNonEmptyArtifactFile(digestPath, this.identity.workspacePath, artifactLabel);
      let parsedObj: Record<string, unknown> | null = null;
      if (fileRead.ok) {
        parsedObj = parseStructuredArtifactText(fileRead.content);
        if (!parsedObj) {
          return {
            ok: false,
            moduleId,
            status: mod.status,
            dispatchEpoch: mod.dispatchEpoch,
            code: 'invalid_artifact_content',
            error: `P2 实证拦截：${artifactLabel}文件正文不是有效的结构化 JSON/YAML 对象（拒绝占位文本）`,
          };
        }
      } else if (fileRead.code === 'missing_artifact_file' && report.digestContent !== undefined) {
        if (typeof report.digestContent === 'string') {
          parsedObj = parseStructuredArtifactText(report.digestContent);
        } else if (report.digestContent && typeof report.digestContent === 'object' && !Array.isArray(report.digestContent)) {
          parsedObj = report.digestContent as Record<string, unknown>;
        }
        if (!parsedObj) {
          return {
            ok: false,
            moduleId,
            status: mod.status,
            dispatchEpoch: mod.dispatchEpoch,
            code: 'invalid_artifact_content',
            error: `P2 实证拦截：${artifactLabel}内联正文不是有效的结构化对象`,
          };
        }
      } else {
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: fileRead.code,
          error: `P2 实证拦截：${fileRead.error}`,
        };
      }
      const contentCheck = validateModuleDigestObject(
        parsedObj,
        moduleId,
        this.boardRevision,
        mod.dispatchEpoch,
        artifactLabel,
      );
      if (!contentCheck.ok) {
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: contentCheck.code,
          error: `P2 实证拦截：${contentCheck.error}`,
        };
      }
    }

    if (report.appliedLessonIds?.length) {
      this.recordRoundLessons(report.appliedLessonIds, moduleId);
      for (const lid of report.appliedLessonIds) this.recordLessonOutcome(lid, 'adopted');
    }
    if (report.rejectedLessonIds?.length) {
      this.recordRoundLessons(report.rejectedLessonIds, moduleId);
      for (const lid of report.rejectedLessonIds) this.recordLessonOutcome(lid, 'rejected');
    }

    mod.digestPath = digestPath;
    mod.digestExported = true;
    mod.blockedExitPorts = blockedParsed.value;
    mod.blockedPortNames = Array.isArray(report.blockedPortNames) ? report.blockedPortNames.slice() : [];
    mod.status = 'completed';
    mod.needsReworkReason = null;
    this.log(
      'p2_complete',
      `Completed ${moduleId}: digestExported=${mod.digestExported}, blockedExitPorts=${mod.blockedExitPorts}`,
    );
    this.notifyChange();
    return { ok: true, moduleId, status: mod.status, dispatchEpoch: mod.dispatchEpoch };
  }

  /**
   * P1-04 / V2-P0-02 / V2-P1-01: 补交缺失的模块封盒摘要。
   * 仅允许对已验收但单缺摘要（needs_rework + needsReworkReason === 'missing_digest'）的模块补交，
   * 且严格核验 boardRevision、dispatchEpoch 及（严格模式下的）真实结构化摘要文件与服务端实盘验收回执。
   */
  submitModuleDigest(
    moduleId: string,
    report: PcbModuleDigestReport,
  ): { ok: boolean; moduleId: string; status?: PcbModuleStatus; dispatchEpoch?: number; code?: string; error?: string } {
    if (!report || typeof report !== 'object') {
      return { ok: false, moduleId, error: 'submitModuleDigest 必须传入合法 report 对象' };
    }
    const revCheck = this.checkBoardRevision(report.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, moduleId, code: revCheck.code, error: revCheck.error };
    }
    if (this.phase !== 'p2_local_layout') {
      return { ok: false, moduleId, error: `P2 门禁拦截：当前处于 ${this.phase} 阶段，无法补交模块摘要` };
    }
    const mod = this.modules.get(moduleId);
    if (!mod) {
      return { ok: false, moduleId, error: `未找到模块 ${moduleId}` };
    }
    // V2-P0-02: Strict dispatchEpoch equality check on submitModuleDigest (non-omissible in strict mode)!
    const epCheck = validateDispatchEpochInput(
      (report as unknown as Record<string, unknown>).dispatchEpoch,
      mod.dispatchEpoch,
      moduleId,
      this.requireStrictEvidence,
    );
    if (!epCheck.ok) {
      return { ok: false, moduleId, code: epCheck.code, error: epCheck.error };
    }
    // V2-P1-01: ONLY allow digest submission for accepted modules awaiting missing digest — NEVER for ordinary failures!
    if (mod.status !== 'needs_rework' || mod.needsReworkReason !== 'missing_digest') {
      return {
        ok: false,
        moduleId,
        status: mod.status,
        dispatchEpoch: mod.dispatchEpoch,
        code: 'module_not_awaiting_digest',
        error: `模块 ${moduleId} 当前状态为 ${mod.status}（原因: ${mod.needsReworkReason ?? 'none'}），禁止仅补交摘要直接标记 completed；须重新调用 dispatchLocalLayout 派发并验收`,
      };
    }
    const exportedParsed = parseStrictBoolean(
      (report as unknown as Record<string, unknown>).digestExported,
      'digestExported',
    );
    if (!exportedParsed.ok) return { ok: false, moduleId, error: exportedParsed.error };
    const blockedParsed = parseStrictNonNegInt(
      (report as unknown as Record<string, unknown>).blockedExitPorts,
      'blockedExitPorts',
      0,
    );
    if (!blockedParsed.ok) return { ok: false, moduleId, error: blockedParsed.error };
    const digestPath = String(report.digestPath ?? '').trim();
    if (!exportedParsed.value || !digestPath) {
      return {
        ok: false,
        moduleId,
        status: mod.status,
        dispatchEpoch: mod.dispatchEpoch,
        error: `模块 ${moduleId} 补交摘要无效：需要 digestExported === true 且 digestPath 非空`,
      };
    }

    // V2-P0-05: NEVER trust report.confirmVerified/zeroMoveVerified! Check authoritative server confirmEvidence & strict file content BEFORE mutation!
    if (this.requireStrictEvidence) {
      const storedConfirmCheck = this.verifyStoredConfirmEvidence(mod);
      if (!storedConfirmCheck.ok) {
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: storedConfirmCheck.code,
          error: storedConfirmCheck.error,
        };
      }
      const artifactLabel = `模块 ${moduleId} 封盒摘要`;
      const fileRead = readNonEmptyArtifactFile(digestPath, this.identity.workspacePath, artifactLabel);
      let parsedObj: Record<string, unknown> | null = null;
      if (fileRead.ok) {
        parsedObj = parseStructuredArtifactText(fileRead.content);
        if (!parsedObj) {
          return {
            ok: false,
            moduleId,
            status: mod.status,
            dispatchEpoch: mod.dispatchEpoch,
            code: 'invalid_artifact_content',
            error: `P2 实证拦截：${artifactLabel}文件正文不是有效的结构化 JSON/YAML 对象（拒绝占位文本）`,
          };
        }
      } else if (fileRead.code === 'missing_artifact_file' && report.digestContent !== undefined) {
        if (typeof report.digestContent === 'string') {
          parsedObj = parseStructuredArtifactText(report.digestContent);
        } else if (report.digestContent && typeof report.digestContent === 'object' && !Array.isArray(report.digestContent)) {
          parsedObj = report.digestContent as Record<string, unknown>;
        }
        if (!parsedObj) {
          return {
            ok: false,
            moduleId,
            status: mod.status,
            dispatchEpoch: mod.dispatchEpoch,
            code: 'invalid_artifact_content',
            error: `P2 实证拦截：${artifactLabel}内联正文不是有效的结构化对象`,
          };
        }
      } else {
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: fileRead.code,
          error: `P2 实证拦截：${fileRead.error}`,
        };
      }
      const contentCheck = validateModuleDigestObject(
        parsedObj,
        moduleId,
        this.boardRevision,
        mod.dispatchEpoch,
        artifactLabel,
      );
      if (!contentCheck.ok) {
        return {
          ok: false,
          moduleId,
          status: mod.status,
          dispatchEpoch: mod.dispatchEpoch,
          code: contentCheck.code,
          error: `P2 实证拦截：${contentCheck.error}`,
        };
      }
    }

    mod.digestPath = digestPath;
    mod.digestExported = true;
    mod.blockedExitPorts = blockedParsed.value;
    mod.blockedPortNames = Array.isArray(report.blockedPortNames) ? report.blockedPortNames.slice() : [];
    mod.status = 'completed';
    mod.needsReworkReason = null;
    if (report.appliedLessonIds?.length) {
      this.recordRoundLessons(report.appliedLessonIds, moduleId);
      for (const lid of report.appliedLessonIds) this.recordLessonOutcome(lid, 'adopted');
    }
    if (report.rejectedLessonIds?.length) {
      this.recordRoundLessons(report.rejectedLessonIds, moduleId);
      for (const lid of report.rejectedLessonIds) this.recordLessonOutcome(lid, 'rejected');
    }
    this.log('p2_digest_submitted', `Submitted missing digest for ${moduleId}: ${digestPath}`);
    this.notifyChange();
    return { ok: true, moduleId, status: mod.status, dispatchEpoch: mod.dispatchEpoch };
  }

  // -------------------------------------------------------------------------
  // P3 干线连接门禁 (全部模块已导出 pcb-modules/<id>.yaml 摘要 + blockedExitPorts === 0)
  // -------------------------------------------------------------------------

  canStartTrunkRouting(): PcbTrunkGateCheckResult {
    const missingDigestModuleIds: string[] = [];
    const blockedExitModuleIds: string[] = [];
    const runningModuleIds: string[] = [];
    let totalBlockedExitPorts = 0;

    if (this.phase === 'awaiting_user_redispatch_confirm') {
      return {
        allowed: false,
        reason: 'P3 门禁拦截：正在等待用户勾选确认 dispatch_queue，禁止静默自动进入干线连接',
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    if (this.phase === 'manual_intervention_required') {
      return {
        allowed: false,
        reason: 'P3 门禁拦截：已转人工介入，禁止继续自动进入干线连接',
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    if (this.phase === 'passed') {
      return {
        allowed: false,
        reason: 'P3 门禁拦截：当前板卡已通过 P4 终审 PASS，禁止重开干线阶段',
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    if (!this.floorplanLocked || this.modules.size === 0) {
      return {
        allowed: false,
        reason: 'P3 门禁拦截：尚未完成 P1 宏观工单锁定',
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    // P1-03: Strict source-phase whitelist — P3 trunk routing can ONLY be started from p2_local_layout!
    if (this.phase !== 'p2_local_layout') {
      return {
        allowed: false,
        reason: `P3 门禁拦截：源阶段白名单仅允许从 p2_local_layout 启动干线连接（当前阶段：${this.phase}）`,
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }

    for (const mod of this.modules.values()) {
      const id = mod.order.moduleId;
      if (mod.status === 'running') {
        runningModuleIds.push(id);
      }
      if (mod.status !== 'completed' || !mod.digestExported || !mod.digestPath) {
        missingDigestModuleIds.push(id);
      }
      if (mod.blockedExitPorts > 0) {
        blockedExitModuleIds.push(id);
        totalBlockedExitPorts += mod.blockedExitPorts;
      }
    }

    if (runningModuleIds.length > 0) {
      return {
        allowed: false,
        reason: `P3 门禁拦截：仍有局部布局模块正在运行 (${runningModuleIds.join(', ')})`,
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    if (missingDigestModuleIds.length > 0) {
      return {
        allowed: false,
        reason: `P3 门禁拦截：模块尚未全部导出 pcb-modules/<id>.yaml 封盒摘要 (缺失: ${missingDigestModuleIds.join(', ')})`,
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }
    if (totalBlockedExitPorts > 0) {
      return {
        allowed: false,
        reason: `P3 门禁拦截：检测到 ${totalBlockedExitPorts} 处受阻外引出口，须回派局部布局修复模块: ${blockedExitModuleIds.join(', ')}`,
        missingDigestModuleIds,
        blockedExitModuleIds,
        runningModuleIds,
        totalBlockedExitPorts,
      };
    }

    return {
      allowed: true,
      missingDigestModuleIds,
      blockedExitModuleIds,
      runningModuleIds,
      totalBlockedExitPorts,
    };
  }

  startTrunkRouting(opts: { boardRevision?: string } = {}): PcbTrunkGateActionResult {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, error: revCheck.error };
    }
    const check = this.canStartTrunkRouting();
    if (!check.allowed) {
      // 若因受阻出口拦截，自动将对应模块标为 needs_rework 以便精准回派 P2
      if (check.blockedExitModuleIds.length > 0 && check.runningModuleIds.length === 0 && this.phase === 'p2_local_layout') {
        for (const id of check.blockedExitModuleIds) {
          const m = this.modules.get(id);
          if (m) {
            m.status = 'needs_rework';
            m.needsReworkReason = 'blocked_exit';
            m.digestExported = false;
          }
        }
        this.phase = 'p2_local_layout';
      }
      this.log('p3_blocked', check.reason ?? 'P3 blocked');
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        ...(check.blockedExitModuleIds.length > 0
          ? { redispatchModuleIds: check.blockedExitModuleIds }
          : {}),
        ...(check.missingDigestModuleIds.length > 0
          ? { missingDigestModuleIds: check.missingDigestModuleIds }
          : {}),
        error: check.reason,
      };
    }

    this.phase = 'p3_trunk_routing';
    this.trunkSummaryReady = false;
    this.log('p3_start', 'Started P3 inter-module trunk routing');
    this.notifyChange();
    return { ok: true, phase: this.phase };
  }

  completeTrunkRouting(report: PcbTrunkCompletionReport): PcbTrunkGateActionResult {
    if (!report || typeof report !== 'object') {
      return { ok: false, phase: this.phase, error: 'completeTrunkRouting 必须传入合法 report 对象' };
    }
    const revCheck = this.checkBoardRevision(report.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, error: revCheck.error };
    }
    if (this.phase !== 'p3_trunk_routing') {
      return {
        ok: false,
        phase: this.phase,
        error: `P3 门禁拦截：当前处于 ${this.phase} 阶段，无法提交干线摘要`,
      };
    }
    const blockedParsed = parseStrictNonNegInt(
      (report as unknown as Record<string, unknown>).blockedExitPorts,
      'blockedExitPorts',
      0,
    );
    if (!blockedParsed.ok) {
      return { ok: false, phase: this.phase, error: blockedParsed.error };
    }
    const blockedCount = blockedParsed.value;
    const rawBlockedIds = Array.isArray(report.blockedModuleIds)
      ? report.blockedModuleIds.map((id) => String(id ?? '').trim()).filter(Boolean)
      : [];
    const unknownBlocked = rawBlockedIds.filter((id) => !this.modules.has(id));
    const explicitBlocked = rawBlockedIds.filter((id) => this.modules.has(id));

    if (unknownBlocked.length > 0 && explicitBlocked.length === 0) {
      this.trunkSummaryReady = false;
      this.phase = 'manual_intervention_required';
      this.log(
        'p3_unattributed_blocked_exits',
        `Unknown blockedModuleIds (${unknownBlocked.join(', ')}) -> frozen for human attribution`,
      );
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        escalatedToHuman: true,
        requiresHumanAttribution: true,
        error: `P3 门禁拦截：上报的受阻模块 ID 无效 (${unknownBlocked.join(', ')})，无法归属返工模块，已冻结并转人工归属`,
      };
    }

    if (blockedCount > 0 || explicitBlocked.length > 0) {
      const targetIds =
        explicitBlocked.length > 0
          ? Array.from(new Set(explicitBlocked))
          : Array.from(this.modules.values())
              .filter((m) => m.blockedExitPorts > 0)
              .map((m) => m.order.moduleId);

      // P1-04: NEVER empty bounceback to p2_local_layout when blockedExitPorts > 0 cannot be attributed!
      if (targetIds.length === 0) {
        this.trunkSummaryReady = false;
        this.phase = 'manual_intervention_required';
        this.log(
          'p3_unattributed_blocked_exits',
          `blockedExitPorts=${blockedCount} without valid blockedModuleIds -> frozen for human attribution`,
        );
        this.notifyChange();
        return {
          ok: false,
          phase: this.phase,
          escalatedToHuman: true,
          requiresHumanAttribution: true,
          error: `P3 门禁拦截：检测到 ${blockedCount} 处受阻外引出口但未携带有效受阻模块 ID，禁止空回派后原样重启，已冻结并转人工归属`,
        };
      }

      for (const id of targetIds) {
        const mod = this.modules.get(id);
        if (mod) {
          mod.status = 'needs_rework';
          mod.needsReworkReason = 'blocked_exit';
          mod.digestExported = false;
          mod.blockedExitPorts = Math.max(1, mod.blockedExitPorts);
        }
      }
      this.trunkSummaryReady = false;
      this.phase = 'p2_local_layout';
      this.log('p3_bounceback', `Blocked exits (${blockedCount}) -> redispatch P2: ${targetIds.join(', ')}`);
      this.notifyChange();
      return {
        ok: false,
        phase: this.phase,
        redispatchModuleIds: targetIds,
        error:
          report.reason ??
          `P3 干线阶段检测到 ${blockedCount} 处受阻出口，已精准退回 P2 模块: ${targetIds.join(', ')}`,
      };
    }

    const summaryPath = String(report.trunkSummaryPath ?? report.trunkDigestPath ?? '').trim();
    if (!summaryPath) {
      return { ok: false, phase: this.phase, error: 'P3 干线摘要路径 trunkSummaryPath / trunkDigestPath 不能为空' };
    }

    // V2-P0-05: Strict mode requires real structured same-revision trunk digest file (rejects placeholder / missing fields)!
    if (this.requireStrictEvidence) {
      const artifactLabel = 'P3 干线摘要';
      const fileRead = readNonEmptyArtifactFile(summaryPath, this.identity.workspacePath, artifactLabel);
      let parsedObj: Record<string, unknown> | null = null;
      if (fileRead.ok) {
        parsedObj = parseStructuredArtifactText(fileRead.content);
        if (!parsedObj) {
          return {
            ok: false,
            phase: this.phase,
            code: 'invalid_artifact_content',
            error: `P3 实证拦截：${artifactLabel}文件正文不是有效的结构化 JSON/YAML 对象（拒绝占位文本）`,
          };
        }
      } else if (fileRead.code === 'missing_artifact_file' && report.trunkDigest !== undefined) {
        if (report.trunkDigest && typeof report.trunkDigest === 'object' && !Array.isArray(report.trunkDigest)) {
          parsedObj = report.trunkDigest as Record<string, unknown>;
        } else {
          return {
            ok: false,
            phase: this.phase,
            code: 'invalid_artifact_content',
            error: `P3 实证拦截：${artifactLabel}内联 trunkDigest 必须为非空对象`,
          };
        }
      } else {
        return {
          ok: false,
          phase: this.phase,
          code: fileRead.code,
          error: `P3 实证拦截：${fileRead.error}`,
        };
      }
      const trunkCheck = validateTrunkDigestObject(parsedObj, this.boardRevision, artifactLabel);
      if (!trunkCheck.ok) {
        return {
          ok: false,
          phase: this.phase,
          code: trunkCheck.code,
          error: `P3 实证拦截：${trunkCheck.error}`,
        };
      }
    }

    this.trunkSummaryPath = summaryPath;
    this.trunkSummaryReady = true;
    this.phase = 'p4_review';
    this.reviewActive = false;
    this.log('p3_complete', `Completed P3 trunk routing: ${summaryPath}`);
    this.notifyChange();
    return { ok: true, phase: this.phase };
  }

  // -------------------------------------------------------------------------
  // P4 整体终审 + 官方 DRC 硬门禁 + 人工勾选回派 + 2 轮上限 + Lesson 反馈闭环
  // -------------------------------------------------------------------------

  canStartFinalReview(): PcbGateCheckResult {
    if (this.phase === 'passed') {
      return { allowed: false, reason: '当前板卡已完成 P4 终审 PASS' };
    }
    if (this.phase === 'manual_intervention_required') {
      return { allowed: false, reason: 'P4 门禁拦截：已超收敛轮次上限转人工介入' };
    }
    if (this.phase === 'awaiting_user_redispatch_confirm') {
      return { allowed: false, reason: 'P4 门禁拦截：正在等待用户勾选确认 dispatch_queue' };
    }
    if (!this.trunkSummaryReady || this.phase !== 'p4_review') {
      return {
        allowed: false,
        reason: `P4 门禁拦截：必须先完成 P3 干线连接摘要并进入 p4_review 阶段（当前阶段：${this.phase}）`,
      };
    }
    return { allowed: true };
  }

  startFinalReview(opts: { boardRevision?: string } = {}): {
    ok: boolean;
    phase: PcbGatePhase;
    reviewRound: number;
    error?: string;
  } {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return { ok: false, phase: this.phase, reviewRound: this.reviewRound, error: revCheck.error };
    }
    const check = this.canStartFinalReview();
    if (!check.allowed) {
      return { ok: false, phase: this.phase, reviewRound: this.reviewRound, error: check.reason };
    }
    if (!this.reviewActive) {
      this.reviewRound += 1;
      this.reviewActive = true;
      // 继承第 1 轮的基础板级/工单 lessonIds 到新一轮以便追踪闭环
      if (this.reviewRound > 1) {
        const prev = this.roundLessons.get(this.reviewRound - 1);
        if (prev) {
          for (const [lid, mods] of prev.entries()) {
            for (const m of mods) this.recordRoundLessons([lid], m);
            if (mods.size === 0) this.recordRoundLessons([lid]);
          }
        }
      }
    }
    this.phase = 'p4_review';
    this.log('p4_start', `Started P4 final review round ${this.reviewRound}/${this.maxReviewRounds}`);
    this.notifyChange();
    return { ok: true, phase: this.phase, reviewRound: this.reviewRound };
  }

  submitFinalReview(report: PcbFinalReviewSubmission): PcbFinalReviewResult {
    if (!report || typeof report !== 'object') {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: 'submitFinalReview 必须传入合法 report 对象',
      };
    }
    const revCheck = this.checkBoardRevision(report.boardRevision);
    if (!revCheck.ok) {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: revCheck.error,
      };
    }
    if (this.phase !== 'p4_review' || !this.trunkSummaryReady) {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: `P4 门禁拦截：当前处于 ${this.phase} 阶段，无法提交终审结论`,
      };
    }
    if (report.verdict !== 'pass' && report.verdict !== 'needs_fix') {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: `P4 终审 verdict 非法：必须为 'pass' 或 'needs_fix'，实际收到 ${JSON.stringify(report.verdict)}`,
      };
    }
    const drcRanParsed = parseStrictBoolean(
      (report as unknown as Record<string, unknown>).officialDrcRan,
      'officialDrcRan',
    );
    if (!drcRanParsed.ok) {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: drcRanParsed.error,
      };
    }

    if (!this.reviewActive) {
      const started = this.startFinalReview({ boardRevision: report.boardRevision });
      if (!started.ok) {
        return { ok: false, phase: this.phase, reviewRound: this.reviewRound, error: started.error };
      }
    }

    if (report.reviewLessonIds?.length) {
      this.recordRoundLessons(report.reviewLessonIds, '__p4_review__');
    }
    if (report.lessonEvaluations?.length) {
      for (const ev of report.lessonEvaluations) {
        this.recordLessonOutcome(ev.lessonId, ev.outcome, ev.note);
      }
    }

    // Hard Gate A (P1-03): Official JLCEDA DRC must be strictly ran, explicitly passed === true, and errorCount === 0!
    if (report.verdict === 'pass') {
      if (drcRanParsed.value !== true) {
        this.log('p4_pass_rejected_no_drc', 'Blocked fake PASS without official JLCEDA DRC');
        this.notifyChange();
        return {
          ok: false,
          phase: this.phase,
          reviewRound: this.reviewRound,
          error:
            'P4 终审硬门禁拦截：必须先运行嘉立创官方 PCB DRC (officialDrcRan === true) 才允许签发 PASS！',
        };
      }
      const drcPassedParsed = parseStrictBoolean(
        (report as unknown as Record<string, unknown>).officialDrcPassed,
        'officialDrcPassed',
      );
      if (!drcPassedParsed.ok || drcPassedParsed.value !== true) {
        this.log(
          'p4_pass_rejected_drc_not_passed',
          `Blocked PASS without explicit officialDrcPassed===true (got ${JSON.stringify(report.officialDrcPassed)})`,
        );
        this.notifyChange();
        return {
          ok: false,
          phase: this.phase,
          reviewRound: this.reviewRound,
          error: `P4 终审硬门禁拦截：必须明确提供官方 DRC 通过结论 (officialDrcPassed === true)，实际收到 ${JSON.stringify(report.officialDrcPassed)}！`,
        };
      }
      const errCntParsed = parseStrictNonNegInt(
        (report as unknown as Record<string, unknown>).officialDrcErrorCount,
        'officialDrcErrorCount',
      );
      if (!errCntParsed.ok || errCntParsed.value !== 0) {
        this.log(
          'p4_pass_rejected_drc_errors',
          `Blocked PASS with invalid/nonzero DRC errorCount (${JSON.stringify(report.officialDrcErrorCount)})`,
        );
        this.notifyChange();
        return {
          ok: false,
          phase: this.phase,
          reviewRound: this.reviewRound,
          error: `P4 终审硬门禁拦截：嘉立创官方 DRC 错误数必须明确为 0（actual=${JSON.stringify(report.officialDrcErrorCount)}），禁止签发 PASS！`,
        };
      }

      // V2-P0-05: Strict mode requires real parsed same-revision passing DRC report file AND/OR verified inline drcReport object!
      // Rejects placeholder text, missing pass/errorCount fields, empty shell `{boardRevision}`, or contradicting nonzero errorCount!
      if (this.requireStrictEvidence) {
        const drcPath = String(report.drcReportPath ?? report.reportPath ?? '').trim();
        const hasInline = report.drcReport !== undefined;
        let drcArtifactOk = false;
        let drcArtifactCode = 'missing_drc_report_artifact';
        let drcArtifactErr =
          'P4 终审实证拦截：签发 PASS 必须提供真实存在且正文通过的同版官方 DRC 报告文件 (drcReportPath/reportPath) 或完整同版 drcReport 对象，缺实物报告停在 p4_review 拒绝放行！';

        if (drcPath) {
          const fileRead = readNonEmptyArtifactFile(drcPath, this.identity.workspacePath, 'P4 官方 DRC 报告');
          if (!fileRead.ok) {
            drcArtifactCode = fileRead.code;
            drcArtifactErr = `P4 终审实证拦截：${fileRead.error}`;
          } else {
            const parsedFile = parseStructuredArtifactText(fileRead.content);
            if (!parsedFile) {
              drcArtifactCode = 'invalid_drc_report_content';
              drcArtifactErr =
                'P4 终审实证拦截：P4 官方 DRC 报告文件正文不是有效的结构化 JSON/YAML 对象（拒绝占位文本）';
            } else {
              const fileDrcCheck = validateDrcReportObject(parsedFile, this.boardRevision, 'P4 官方 DRC 报告文件');
              if (!fileDrcCheck.ok) {
                drcArtifactCode = fileDrcCheck.code;
                drcArtifactErr = `P4 终审实证拦截：${fileDrcCheck.error}`;
              } else {
                drcArtifactOk = true;
              }
            }
          }
        }

        // If inline drcReport is supplied:
        // - If drcPath was ALSO supplied and FAILED, NEVER let inline override a failing/corrupted disk DRC report!
        // - If drcPath was NOT supplied (or passed), inline drcReport MUST also pass strict validation.
        if (hasInline && (!drcPath || drcArtifactOk)) {
          if (!report.drcReport || typeof report.drcReport !== 'object' || Array.isArray(report.drcReport)) {
            drcArtifactOk = false;
            drcArtifactCode = 'invalid_drc_report_content';
            drcArtifactErr = 'P4 终审实证拦截：drcReport 必须为非空对象';
          } else {
            const inlineDrcCheck = validateDrcReportObject(
              report.drcReport as Record<string, unknown>,
              this.boardRevision,
              'P4 官方 DRC 内联报告',
            );
            if (!inlineDrcCheck.ok) {
              drcArtifactOk = false;
              drcArtifactCode = inlineDrcCheck.code;
              drcArtifactErr = `P4 终审实证拦截：${inlineDrcCheck.error}`;
            } else {
              drcArtifactOk = true;
            }
          }
        }

        if (!drcArtifactOk) {
          this.log('p4_pass_rejected_missing_drc_artifact', drcArtifactErr);
          this.notifyChange();
          return {
            ok: false,
            phase: this.phase,
            reviewRound: this.reviewRound,
            code: drcArtifactCode,
            error: drcArtifactErr,
          };
        }
      }

      this.phase = 'passed';
      this.reviewActive = false;
      this.pendingDispatchQueue = [];
      const lessonFeedbackPayloads = this.buildLessonFeedbackPayloads({
        round: this.reviewRound,
        defaultOutcome: 'adopted',
      });
      this.log('p4_passed', `Passed P4 review on round ${this.reviewRound} with official DRC verified`);
      this.notifyChange();
      return {
        ok: true,
        phase: this.phase,
        reviewRound: this.reviewRound,
        lessonFeedbackPayloads,
      };
    }

    // Verdict is needs_fix -> prepare dispatch_queue
    const queue = Array.isArray(report.dispatchQueue) ? report.dispatchQueue.slice() : [];
    const lessonFeedbackPayloads = this.buildLessonFeedbackPayloads({
      round: this.reviewRound,
      defaultOutcome: 'injected',
    });

    // Hard Gate C: Max convergence rounds cap (default 2, inclusive of Round 1) -> escalate to human intervention
    if (this.reviewRound >= this.maxReviewRounds) {
      this.phase = 'manual_intervention_required';
      this.reviewActive = false;
      this.pendingDispatchQueue = queue;
      this.log(
        'p4_max_rounds_escalated',
        `Reached maxReviewRounds (${this.reviewRound}/${this.maxReviewRounds}) -> manual_intervention_required`,
      );
      this.notifyChange();
      return {
        ok: true,
        phase: this.phase,
        reviewRound: this.reviewRound,
        escalatedToHuman: true,
        pendingDispatchQueue: queue,
        lessonFeedbackPayloads,
      };
    }

    // Hard Gate B: NEVER silent auto-redispatch -> pause in awaiting_user_redispatch_confirm
    if (queue.length === 0) {
      return {
        ok: false,
        phase: this.phase,
        reviewRound: this.reviewRound,
        error: 'P4 终审 verdict=needs_fix 时必须提供非空结构化 dispatchQueue 供用户勾选确认',
      };
    }
    const validStages = new Set<PcbRedispatchTargetStage>(['p1_floorplan', 'p2_local_layout', 'p3_trunk_routing']);
    const seenDispatch = new Set<string>();
    for (const item of queue) {
      const did = String(item?.dispatchId ?? '').trim();
      if (!did || seenDispatch.has(did)) {
        return {
          ok: false,
          phase: this.phase,
          reviewRound: this.reviewRound,
          error: `dispatchQueue 存在空或重复的 dispatchId: ${did}`,
        };
      }
      seenDispatch.add(did);
      if (!validStages.has(item.targetStage)) {
        return {
          ok: false,
          phase: this.phase,
          reviewRound: this.reviewRound,
          error: `dispatchQueue 工单 ${did} 的 targetStage 非法: ${String(item.targetStage)}`,
        };
      }
      if (item.targetStage === 'p2_local_layout') {
        if (!item.targetModuleId || !this.modules.has(item.targetModuleId)) {
          return {
            ok: false,
            phase: this.phase,
            reviewRound: this.reviewRound,
            error: `dispatchQueue 工单 ${did} 指向缺失或不存在的模块 ${item.targetModuleId ?? '(empty)'}`,
          };
        }
      }
    }

    this.pendingDispatchQueue = queue;
    this.phase = 'awaiting_user_redispatch_confirm';
    this.reviewActive = false;
    this.log(
      'p4_awaiting_user_confirm',
      `Paused for explicit user selection of ${queue.length} dispatch ticket(s) (round ${this.reviewRound}/${this.maxReviewRounds})`,
    );
    this.notifyChange();
    return {
      ok: true,
      phase: this.phase,
      reviewRound: this.reviewRound,
      awaitingUserConfirm: true,
      pendingDispatchQueue: queue.slice(),
      lessonFeedbackPayloads,
    };
  }

  /** 用户显式勾选确认需要回派的 dispatchId 列表，绝不静默自动回派。 */
  confirmUserRedispatch(
    approvedDispatchIds: string[],
    opts: { boardRevision?: string } = {},
  ): PcbUserRedispatchConfirmResult {
    const revCheck = this.checkBoardRevision(opts.boardRevision);
    if (!revCheck.ok) {
      return {
        ok: false,
        phase: this.phase,
        approvedDispatchIds: [],
        skippedDispatchIds: [],
        unlockedModuleIds: [],
        error: revCheck.error,
      };
    }
    if (!Array.isArray(approvedDispatchIds)) {
      return {
        ok: false,
        phase: this.phase,
        approvedDispatchIds: [],
        skippedDispatchIds: [],
        unlockedModuleIds: [],
        error: 'approvedDispatchIds 必须为字符串数组',
      };
    }
    if (this.phase !== 'awaiting_user_redispatch_confirm') {
      return {
        ok: false,
        phase: this.phase,
        approvedDispatchIds: [],
        skippedDispatchIds: [],
        unlockedModuleIds: [],
        error: `当前状态为 ${this.phase}，不在等待用户勾选回派确认态`,
      };
    }

    const approvedSet = new Set(approvedDispatchIds.map((id) => String(id ?? '').trim()).filter(Boolean));
    const knownMap = new Map(this.pendingDispatchQueue.map((t) => [t.dispatchId, t]));
    for (const id of approvedSet) {
      if (!knownMap.has(id)) {
        return {
          ok: false,
          phase: this.phase,
          approvedDispatchIds: [],
          skippedDispatchIds: [],
          unlockedModuleIds: [],
          error: `勾选的回派工单 ID 不存在于当前 dispatch_queue 中: ${id}`,
        };
      }
    }

    const approvedItems = this.pendingDispatchQueue.filter((t) => approvedSet.has(t.dispatchId));
    const skippedDispatchIds = this.pendingDispatchQueue
      .filter((t) => !approvedSet.has(t.dispatchId))
      .map((t) => t.dispatchId);

    // User approved 0 items -> hand over to human instead of auto-looping
    if (approvedItems.length === 0) {
      this.pendingDispatchQueue = [];
      this.phase = 'manual_intervention_required';
      this.log('user_declined_redispatch', 'User selected 0 dispatch tickets -> manual_intervention_required');
      this.notifyChange();
      return {
        ok: true,
        phase: this.phase,
        approvedDispatchIds: [],
        skippedDispatchIds,
        unlockedModuleIds: [],
        escalatedToHuman: true,
      };
    }

    this.pendingDispatchQueue = [];
    const approvedIds = approvedItems.map((t) => t.dispatchId);

    if (approvedItems.some((t) => t.targetStage === 'p1_floorplan')) {
      this.floorplanLocked = false;
      this.trunkSummaryReady = false;
      this.phase = 'p1_ready';
      this.log('user_approved_p1', `Approved P1 redispatch: ${approvedIds.join(', ')}`);
      this.notifyChange();
      return {
        ok: true,
        phase: this.phase,
        approvedDispatchIds: approvedIds,
        skippedDispatchIds,
        unlockedStage: 'p1_floorplan',
        unlockedModuleIds: [],
      };
    }

    const p2Targets = approvedItems.filter((t) => t.targetStage === 'p2_local_layout');
    if (p2Targets.length > 0) {
      const unlockedModuleIds: string[] = [];
      for (const item of p2Targets) {
        if (item.targetModuleId) {
          const mod = this.modules.get(item.targetModuleId);
          if (mod) {
            mod.status = 'needs_rework';
            mod.needsReworkReason = 'redispatch';
            mod.digestExported = false;
            mod.blockedExitPorts = 0;
            mod.confirmVerified = false;
            mod.zeroMoveVerified = false;
            if (!unlockedModuleIds.includes(item.targetModuleId)) {
              unlockedModuleIds.push(item.targetModuleId);
            }
          }
        }
      }
      this.trunkSummaryReady = false;
      this.phase = 'p2_local_layout';
      this.log(
        'user_approved_p2',
        `Approved P2 redispatch [${approvedIds.join(', ')}] -> unlocked modules: ${unlockedModuleIds.join(', ')}`,
      );
      this.notifyChange();
      return {
        ok: true,
        phase: this.phase,
        approvedDispatchIds: approvedIds,
        skippedDispatchIds,
        unlockedStage: 'p2_local_layout',
        unlockedModuleIds,
      };
    }

    // Only P3 trunk routing tickets approved
    this.trunkSummaryReady = false;
    this.phase = 'p3_trunk_routing';
    this.log('user_approved_p3', `Approved P3 redispatch: ${approvedIds.join(', ')}`);
    this.notifyChange();
    return {
      ok: true,
      phase: this.phase,
      approvedDispatchIds: approvedIds,
      skippedDispatchIds,
      unlockedStage: 'p3_trunk_routing',
      unlockedModuleIds: [],
    };
  }

  /**
   * 统一动作分发入口（供 `server.ts` `/api/eda/pcb/gate/status` 接入，覆盖 P1->P2->P3->P4 全周期并拒绝未知动作）。
   * V2-P0-02: 统一解析并交叉校验顶层 `boardRevision`、嵌套 `identity.boardRevision`、`gateIdentity.boardRevision` 与 `payload.boardRevision`。
   */
  executeAction(
    action: string,
    body: Record<string, unknown> = {},
  ): { ok: boolean; code?: string; error?: string; phase?: PcbGatePhase } {
    const act = String(action ?? '').trim();
    const payload = (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
      ? body.payload
      : body) as Record<string, unknown>;
    const idObj =
      body.identity && typeof body.identity === 'object' && !Array.isArray(body.identity)
        ? (body.identity as Record<string, unknown>)
        : undefined;
    const gateIdObj =
      body.gateIdentity && typeof body.gateIdentity === 'object' && !Array.isArray(body.gateIdentity)
        ? (body.gateIdentity as Record<string, unknown>)
        : undefined;

    if (act === 'sync_board_revision') {
      const targetRev = pickNonEmptyStr(
        body.newBoardRevision,
        payload.newBoardRevision,
        body.boardRevision,
        payload.boardRevision,
        idObj?.boardRevision,
        gateIdObj?.boardRevision,
      );
      if (!targetRev) {
        return { ok: false, phase: this.phase, error: 'sync_board_revision 缺少目标 boardRevision' };
      }
      // V2-P0-02: Always enforce invalidation on revision change — ignore external `invalidateOnChange: false`!
      const syncRes = this.setBoardRevision(targetRev);
      return { ok: true, ...syncRes };
    }

    const revResolved = resolveAndVerifyBoardRevisionInput({
      top: body.boardRevision,
      identity: idObj?.boardRevision,
      gateIdentity: gateIdObj?.boardRevision,
      payload: payload === body ? undefined : payload.boardRevision,
    });
    if (!revResolved.ok) {
      return { ok: false, code: revResolved.code, phase: this.phase, error: revResolved.error };
    }
    const boardRevision = revResolved.boardRevision;
    const revCheck = this.checkBoardRevision(boardRevision);
    if (!revCheck.ok) {
      return { ok: false, code: revCheck.code, phase: this.phase, error: revCheck.error };
    }

    const resolveEpoch = (): { ok: true; dispatchEpoch?: unknown } | { ok: false; code: 'dispatch_epoch_mismatch'; error: string } => {
      const topEpoch = body.dispatchEpoch;
      const payloadEpoch = payload === body ? undefined : payload.dispatchEpoch;
      if (topEpoch !== undefined && payloadEpoch !== undefined && topEpoch !== payloadEpoch) {
        return {
          ok: false,
          code: 'dispatch_epoch_mismatch',
          error: `dispatch_epoch_mismatch: 顶层 dispatchEpoch (${String(topEpoch)}) 与 payload.dispatchEpoch (${String(payloadEpoch)}) 冲突`,
        };
      }
      return { ok: true, dispatchEpoch: payloadEpoch !== undefined ? payloadEpoch : topEpoch };
    };

    if (act === 'mark_brief_ready') {
      const merged = boardRevision ? { ...payload, boardRevision } : payload;
      return this.markBriefReady(merged as unknown as PcbBriefGateInput);
    }
    if (act === 'start_floorplan') {
      return this.startFloorplan({ boardRevision });
    }
    if (act === 'record_verified_workorders') {
      // V2-P0-03: Public executeAction MUST NEVER allow self-certifying unverified/failed workOrders!
      return {
        ok: false,
        code: 'forbidden_internal_action',
        phase: this.phase,
        error:
          '禁止从公开门禁接口调用内部动作 record_verified_workorders；工单核验摘要仅允许由服务端 /api/eda/pcb/floorplan/draft (lockable=true) 或 /api/eda/pcb/workorder/reconcile (status=passed) 内部登记',
      };
    }
    if (act === 'lock_floorplan' || act === 'lock_macro_workorders') {
      const orders = Array.isArray(body.workOrders)
        ? (body.workOrders as ModuleWorkOrder[])
        : Array.isArray(payload.workOrders)
          ? (payload.workOrders as ModuleWorkOrder[])
          : [];
      const reconcileBaseline =
        (body.reconcileBaseline && typeof body.reconcileBaseline === 'object' && !Array.isArray(body.reconcileBaseline)
          ? (body.reconcileBaseline as PcbLockReconcileBaseline)
          : undefined) ??
        (payload.reconcileBaseline && typeof payload.reconcileBaseline === 'object' && !Array.isArray(payload.reconcileBaseline)
          ? (payload.reconcileBaseline as PcbLockReconcileBaseline)
          : undefined);
      return this.lockFloorplan(orders, {
        ...(boardRevision ? { boardRevision } : {}),
        ...(reconcileBaseline ? { reconcileBaseline } : {}),
      });
    }
    if (act === 'dispatch_local') {
      const moduleId = String(body.moduleId ?? payload.moduleId ?? '').trim();
      if (!moduleId) return { ok: false, error: 'dispatch_local 缺少 moduleId' };
      const opts: PcbLocalDispatchOptions = {
        ...(Array.isArray(payload.lessonIds) ? { lessonIds: payload.lessonIds.map(String) } : {}),
        ...(Array.isArray(payload.refsOverride) ? { refsOverride: payload.refsOverride.map(String) } : {}),
        ...(payload.regionBoxOverride ? { regionBoxOverride: payload.regionBoxOverride as RegionBoxInput } : {}),
        ...(boardRevision ? { boardRevision } : {}),
      };
      return this.dispatchLocalLayout(moduleId, opts);
    }
    if (act === 'complete_local') {
      const moduleId = String(body.moduleId ?? payload.moduleId ?? '').trim();
      if (!moduleId) return { ok: false, error: 'complete_local 缺少 moduleId' };
      const ep = resolveEpoch();
      if (!ep.ok) return { ok: false, code: ep.code, phase: this.phase, error: ep.error };
      if (this.requireStrictEvidence) {
        const mod = this.modules.get(moduleId);
        if (mod) {
          const epPre = validateDispatchEpochInput(ep.dispatchEpoch, mod.dispatchEpoch, moduleId, true);
          if (!epPre.ok) return { ok: false, code: epPre.code, phase: this.phase, error: epPre.error };
        }
        const clientClaimedConfirm =
          body.confirmVerified !== undefined ||
          payload.confirmVerified !== undefined ||
          body.zeroMoveVerified !== undefined ||
          payload.zeroMoveVerified !== undefined;
        if (clientClaimedConfirm) {
          const claimedZero = body.zeroMoveVerified === true || payload.zeroMoveVerified === true;
          if (claimedZero && mod && mod.plannedMoveCount !== null && mod.plannedMoveCount > 0) {
            return {
              ok: false,
              code: 'zero_move_not_allowed',
              phase: this.phase,
              error: `P2 实证拦截：模块 ${moduleId} 规划移动数为 ${mod.plannedMoveCount} (>0)，严禁通过公开接口自报 zeroMoveVerified`,
            };
          }
          return {
            ok: false,
            code: 'client_confirm_claim_forbidden',
            phase: this.phase,
            error:
              'P2 实证拦截：公开门禁接口严禁自报 confirmVerified / zeroMoveVerified；须由服务端经真实画布 confirmWithGate 或零移动画布回读登记执行回执',
          };
        }
      }
      const rep: Record<string, unknown> = {
        ...payload,
        ...(boardRevision ? { boardRevision } : {}),
        ...(ep.dispatchEpoch !== undefined ? { dispatchEpoch: ep.dispatchEpoch } : {}),
      };
      delete rep.confirmVerified;
      delete rep.zeroMoveVerified;
      delete rep.appliedMoveCount;
      delete rep.readbackStamp;
      delete rep.readbackVerified;
      delete rep.cliAppliedCount;
      return this.completeLocalLayout(moduleId, rep as unknown as PcbModuleDigestReport);
    }
    if (act === 'submit_module_digest') {
      const moduleId = String(body.moduleId ?? payload.moduleId ?? '').trim();
      if (!moduleId) return { ok: false, error: 'submit_module_digest 缺少 moduleId' };
      const ep = resolveEpoch();
      if (!ep.ok) return { ok: false, code: ep.code, phase: this.phase, error: ep.error };
      if (this.requireStrictEvidence) {
        const mod = this.modules.get(moduleId);
        if (mod) {
          const epPre = validateDispatchEpochInput(ep.dispatchEpoch, mod.dispatchEpoch, moduleId, true);
          if (!epPre.ok) return { ok: false, code: epPre.code, phase: this.phase, error: epPre.error };
        }
        const clientClaimedConfirm =
          body.confirmVerified !== undefined ||
          payload.confirmVerified !== undefined ||
          body.zeroMoveVerified !== undefined ||
          payload.zeroMoveVerified !== undefined;
        if (clientClaimedConfirm) {
          return {
            ok: false,
            code: 'client_confirm_claim_forbidden',
            phase: this.phase,
            error:
              'P2 实证拦截：公开门禁接口严禁自报 confirmVerified / zeroMoveVerified；须由服务端经真实画布 confirmWithGate 或零移动画布回读登记执行回执',
          };
        }
      }
      const rep: Record<string, unknown> = {
        ...payload,
        ...(boardRevision ? { boardRevision } : {}),
        ...(ep.dispatchEpoch !== undefined ? { dispatchEpoch: ep.dispatchEpoch } : {}),
      };
      delete rep.confirmVerified;
      delete rep.zeroMoveVerified;
      delete rep.appliedMoveCount;
      delete rep.readbackStamp;
      delete rep.readbackVerified;
      delete rep.cliAppliedCount;
      return this.submitModuleDigest(moduleId, rep as unknown as PcbModuleDigestReport);
    }
    if (act === 'fail_local') {
      const moduleId = String(body.moduleId ?? payload.moduleId ?? '').trim();
      if (!moduleId) return { ok: false, error: 'fail_local 缺少 moduleId' };
      const reason = String(body.reason ?? payload.reason ?? 'local layout failed');
      const ep = resolveEpoch();
      if (!ep.ok) return { ok: false, code: ep.code, phase: this.phase, error: ep.error };
      return this.failLocalLayout(moduleId, reason, {
        boardRevision,
        dispatchEpoch: ep.dispatchEpoch as number | undefined,
      });
    }
    if (act === 'start_trunk') {
      return this.startTrunkRouting({ boardRevision });
    }
    if (act === 'complete_trunk') {
      const rep = boardRevision ? { ...payload, boardRevision } : payload;
      return this.completeTrunkRouting(rep as unknown as PcbTrunkCompletionReport);
    }
    if (act === 'start_review') {
      return this.startFinalReview({ boardRevision });
    }
    if (act === 'submit_review' || act === 'complete_review') {
      const rep = boardRevision ? { ...payload, boardRevision } : payload;
      return this.submitFinalReview(rep as unknown as PcbFinalReviewSubmission);
    }
    if (act === 'confirm_redispatch' || act === 'confirm_dispatch') {
      const ids = Array.isArray(body.approvedDispatchIds)
        ? body.approvedDispatchIds.map(String)
        : Array.isArray(payload.approvedDispatchIds)
          ? payload.approvedDispatchIds.map(String)
          : null;
      if (!ids) return { ok: false, error: 'confirm_redispatch 缺少 approvedDispatchIds 数组' };
      return this.confirmUserRedispatch(ids, { boardRevision });
    }
    return { ok: false, error: `未知的 PCB 门禁动作: ${act || '(empty)'}` };
  }

  /** 按轮次生成批量 POST /api/knowledge/lessons/feedback 载荷。 */
  buildLessonFeedbackPayloads(opts?: {
    round?: number;
    defaultOutcome?: LessonFeedbackOutcome;
  }): LessonFeedbackBatchPayload {
    const round = opts?.round ?? this.currentTrackingRound();
    const defaultOutcome: LessonFeedbackOutcome =
      opts?.defaultOutcome ?? (this.phase === 'passed' ? 'adopted' : 'injected');
    const used = this.roundLessons.get(round) ?? new Map<string, Set<string>>();
    const outcomes = this.roundLessonOutcomes.get(round) ?? new Map();

    const items: LessonFeedbackItem[] = [];
    for (const [lessonId, mods] of used.entries()) {
      const explicit = outcomes.get(lessonId);
      const outcome: LessonFeedbackOutcome = explicit?.outcome ?? defaultOutcome;
      const storeKind: 'adopted' | 'injected' = outcome === 'adopted' ? 'adopted' : 'injected';
      items.push({
        lesson_id: lessonId,
        outcome,
        store_kind: storeKind,
        round,
        modules: Array.from(mods).sort(),
        ...(explicit?.note ? { note: explicit.note } : {}),
      });
    }
    items.sort((a, b) => a.lesson_id.localeCompare(b.lesson_id));
    return {
      endpoint: '/api/knowledge/lessons/feedback',
      round,
      phase: this.phase,
      items,
    };
  }

  exportState(): PcbGateSerializedState {
    const roundLessons: PcbGateSerializedState['roundLessons'] = {};
    for (const [r, map] of this.roundLessons.entries()) {
      const inner: Record<string, string[]> = {};
      for (const [lid, mods] of map.entries()) {
        inner[lid] = Array.from(mods).sort();
      }
      roundLessons[String(r)] = inner;
    }
    const roundLessonOutcomes: PcbGateSerializedState['roundLessonOutcomes'] = {};
    for (const [r, map] of this.roundLessonOutcomes.entries()) {
      const inner: Record<string, { outcome: 'adopted' | 'rejected'; note?: string }> = {};
      for (const [lid, val] of map.entries()) {
        inner[lid] = { ...val };
      }
      roundLessonOutcomes[String(r)] = inner;
    }
    return {
      schemaVersion: 'pcb-gate-state/v2',
      identity: { ...this.identity },
      boardRevision: this.boardRevision,
      maxConcurrentLocal: this.maxConcurrentLocal,
      maxReviewRounds: this.maxReviewRounds,
      phase: this.phase,
      briefReady: this.briefReady,
      blockingDriftCount: this.blockingDriftCount,
      briefPath: this.briefPath,
      briefHash: this.briefHash,
      briefRevision: this.briefRevision,
      startedBriefRevision: this.startedBriefRevision,
      lockedBriefRevision: this.lockedBriefRevision,
      verifiedWorkOrdersHash: this.verifiedWorkOrdersHash,
      verifiedBoardRevision: this.verifiedBoardRevision,
      verifiedWorkOrdersSource: this.verifiedWorkOrdersSource,
      verifiedWorkOrdersAt: this.verifiedWorkOrdersAt,
      lockedWorkOrdersHash: this.lockedWorkOrdersHash,
      floorplanLocked: this.floorplanLocked,
      trunkSummaryReady: this.trunkSummaryReady,
      trunkSummaryPath: this.trunkSummaryPath,
      reviewRound: this.reviewRound,
      reviewActive: this.reviewActive,
      jobEpoch: this.jobEpoch,
      modules: Array.from(this.modules.values()).map((m) => ({
        order: normalizeToGateWorkOrder(m.order),
        status: m.status,
        needsReworkReason: m.needsReworkReason,
        digestPath: m.digestPath,
        digestExported: m.digestExported,
        blockedExitPorts: m.blockedExitPorts,
        blockedPortNames: m.blockedPortNames.slice(),
        runCount: m.runCount,
        dispatchEpoch: m.dispatchEpoch,
        workOrderHash: m.workOrderHash,
        plannedMoveCount: m.plannedMoveCount,
        confirmVerified: m.confirmVerified,
        zeroMoveVerified: m.zeroMoveVerified,
        appliedMoveCount: m.appliedMoveCount,
        readbackStamp: m.readbackStamp,
        confirmEvidence: m.confirmEvidence ? { ...m.confirmEvidence } : null,
      })),
      pendingDispatchQueue: this.pendingDispatchQueue.map((t) => ({ ...t })),
      roundLessons,
      roundLessonOutcomes,
      history: this.history.slice(-200),
    };
  }

  static fromSerializedState(
    state: PcbGateSerializedState,
    options: Pick<
      PcbGateSchedulerOptions,
      'onStateChange' | 'boardRevision' | 'requireVerifiedReconcile' | 'requireStrictEvidence' | 'onBoardInvalidated'
    > = {},
  ): PcbGateScheduler {
    if (!state || state.schemaVersion !== 'pcb-gate-state/v2') {
      throw new Error('不支持或损坏的 PCB 门禁持久化状态版本');
    }
    const sched = new PcbGateScheduler({
      maxConcurrentLocal: state.maxConcurrentLocal,
      maxReviewRounds: state.maxReviewRounds,
      identity: state.identity,
      boardRevision: state.boardRevision ?? undefined,
      onStateChange: options.onStateChange,
      requireVerifiedReconcile: options.requireVerifiedReconcile,
      requireStrictEvidence: options.requireStrictEvidence,
      onBoardInvalidated: options.onBoardInvalidated,
    });
    sched.phase = state.phase;
    sched.briefReady = Boolean(state.briefReady);
    sched.blockingDriftCount = Math.max(0, Math.floor(state.blockingDriftCount ?? 0));
    sched.briefPath = state.briefPath ?? null;
    sched.briefHash = state.briefHash ?? null;
    sched.briefRevision = Math.max(0, Math.floor(state.briefRevision ?? 0));
    sched.startedBriefRevision = state.startedBriefRevision ?? null;
    sched.lockedBriefRevision = state.lockedBriefRevision ?? null;
    sched.verifiedWorkOrdersHash = state.verifiedWorkOrdersHash ?? null;
    sched.verifiedBoardRevision = state.verifiedBoardRevision ?? null;
    sched.verifiedWorkOrdersSource = state.verifiedWorkOrdersSource ?? null;
    sched.verifiedWorkOrdersAt = state.verifiedWorkOrdersAt ?? null;
    sched.lockedWorkOrdersHash = state.lockedWorkOrdersHash ?? null;
    sched.floorplanLocked = Boolean(state.floorplanLocked);
    sched.trunkSummaryReady = Boolean(state.trunkSummaryReady);
    sched.trunkSummaryPath = state.trunkSummaryPath ?? null;
    sched.reviewRound = Math.max(0, Math.floor(state.reviewRound ?? 0));
    sched.reviewActive = Boolean(state.reviewActive);
    sched.jobEpoch = Math.max(0, Math.floor(state.jobEpoch ?? 0));
    sched.pendingDispatchQueue = Array.isArray(state.pendingDispatchQueue)
      ? state.pendingDispatchQueue.map((t) => ({ ...t }))
      : [];
    sched.history = Array.isArray(state.history) ? state.history.slice(-200) : [];

    for (const m of state.modules ?? []) {
      const normalized = normalizeToGateWorkOrder(m.order);
      const refSet = new Set(normalized.refs);
      for (const r of refSet) sched.refOwnerMap.set(r, normalized.moduleId);
      // Running jobs from a prior crashed daemon process cannot still be running -> recover to needs_rework!
      const recoveredStatus: PcbModuleStatus = m.status === 'running' ? 'needs_rework' : m.status;
      const recoveredReason: PcbNeedsReworkReason =
        m.status === 'running'
          ? 'crashed_recovery'
          : recoveredStatus === 'needs_rework'
            ? (m.needsReworkReason ?? 'failed')
            : null;
      sched.modules.set(normalized.moduleId, {
        order: normalized,
        refSet,
        status: recoveredStatus,
        needsReworkReason: recoveredReason,
        digestPath: m.digestPath ?? null,
        digestExported: recoveredStatus === 'completed' ? Boolean(m.digestExported && m.digestPath) : false,
        blockedExitPorts: Math.max(0, Math.floor(m.blockedExitPorts ?? 0)),
        blockedPortNames: Array.isArray(m.blockedPortNames) ? m.blockedPortNames.slice() : [],
        runCount: Math.max(0, Math.floor(m.runCount ?? 0)),
        dispatchEpoch: Math.max(0, Math.floor(m.dispatchEpoch ?? 0)),
        workOrderHash: m.workOrderHash || computeCanonicalWorkOrderHash(normalized),
        plannedMoveCount:
          typeof m.plannedMoveCount === 'number' && Number.isFinite(m.plannedMoveCount) && m.plannedMoveCount >= 0
            ? Math.floor(m.plannedMoveCount)
            : null,
        confirmVerified: Boolean(m.confirmVerified),
        zeroMoveVerified: Boolean(m.zeroMoveVerified),
        appliedMoveCount: Math.max(0, Math.floor(m.appliedMoveCount ?? 0)),
        readbackStamp: m.readbackStamp ?? null,
        confirmEvidence:
          m.confirmEvidence &&
          typeof m.confirmEvidence === 'object' &&
          m.confirmEvidence.readbackVerified === true &&
          typeof m.confirmEvidence.readbackStamp === 'string' &&
          m.confirmEvidence.readbackStamp.trim().length > 0
            ? { ...m.confirmEvidence }
            : null,
      });
    }

    for (const [rKey, inner] of Object.entries(state.roundLessons ?? {})) {
      const r = Number(rKey);
      if (!Number.isInteger(r) || r <= 0) continue;
      const bucket = new Map<string, Set<string>>();
      for (const [lid, mods] of Object.entries(inner ?? {})) {
        bucket.set(lid, new Set(Array.isArray(mods) ? mods.map(String) : []));
      }
      sched.roundLessons.set(r, bucket);
    }
    for (const [rKey, inner] of Object.entries(state.roundLessonOutcomes ?? {})) {
      const r = Number(rKey);
      if (!Number.isInteger(r) || r <= 0) continue;
      const map = new Map<string, { outcome: 'adopted' | 'rejected'; note?: string }>();
      for (const [lid, val] of Object.entries(inner ?? {})) {
        if (val && (val.outcome === 'adopted' || val.outcome === 'rejected')) {
          map.set(lid, { outcome: val.outcome, ...(val.note ? { note: val.note } : {}) });
        }
      }
      sched.roundLessonOutcomes.set(r, map);
    }

    // Startup recovery invariant check: if current boardRevision differs from persisted revision, invalidate stale locks!
    if (options.boardRevision && options.boardRevision.trim()) {
      sched.setBoardRevision(options.boardRevision.trim(), { invalidateOnChange: true });
    }
    return sched;
  }

  getSnapshot() {
    const roundLessonsObj: Record<number, string[]> = {};
    for (const [r, map] of this.roundLessons.entries()) {
      roundLessonsObj[r] = Array.from(map.keys()).sort();
    }
    return {
      partitionKey: normalizeBoardPartitionKey(this.identity),
      identity: { ...this.identity },
      boardRevision: this.boardRevision,
      briefRevision: this.briefRevision,
      phase: this.phase,
      briefReady: this.briefReady,
      blockingDriftCount: this.blockingDriftCount,
      briefPath: this.briefPath,
      verifiedWorkOrdersHash: this.verifiedWorkOrdersHash,
      verifiedBoardRevision: this.verifiedBoardRevision,
      lockedWorkOrdersHash: this.lockedWorkOrdersHash,
      floorplanLocked: this.floorplanLocked,
      trunkSummaryReady: this.trunkSummaryReady,
      trunkSummaryPath: this.trunkSummaryPath,
      reviewRound: this.reviewRound,
      maxReviewRounds: this.maxReviewRounds,
      maxConcurrentLocal: this.maxConcurrentLocal,
      activeLocalModuleIds: this.getActiveLocalModules().map((m) => m.order.moduleId),
      pendingDispatchQueue: this.pendingDispatchQueue.slice(),
      modules: Array.from(this.modules.values()).map((m) => ({
        moduleId: m.order.moduleId,
        subType: m.order.subType,
        archetype: m.order.archetype,
        refs: m.order.refs.slice(),
        dnpRefs: m.order.dnpRefs.slice(),
        regionBox: { ...m.order.regionBox },
        regionBoxMm: { ...m.order.regionBoxMm },
        boundaryPorts: m.order.macroBoundaryPorts.map((p) => ({ ...p })),
        subUnits: m.order.macroSubUnits.map((su) => ({ ...su, refs: su.refs.slice() })),
        layoutGuidelines: m.order.layoutGuidelines.map((g) => ({ ...g })),
        status: m.status,
        needsReworkReason: m.needsReworkReason,
        digestExported: m.digestExported,
        digestPath: m.digestPath,
        blockedExitPorts: m.blockedExitPorts,
        runCount: m.runCount,
        dispatchEpoch: m.dispatchEpoch,
        workOrderHash: m.workOrderHash,
        plannedMoveCount: m.plannedMoveCount,
        confirmVerified: m.confirmVerified,
        zeroMoveVerified: m.zeroMoveVerified,
        confirmEvidence: m.confirmEvidence ? { ...m.confirmEvidence } : null,
      })),
      roundLessonIds: roundLessonsObj,
      historyCount: this.history.length,
    };
  }
}
