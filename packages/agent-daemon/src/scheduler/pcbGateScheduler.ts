/**
 * V4 PCB 四阶段互斥工单并发门禁调度器（纯 TS 零外部依赖）。
 *
 * 与 `TaskGateScheduler` 保持一致的契约风格，完整编码 V4 架构 PCB 四道硬门禁：
 * - P1 宏观门禁：必须 `briefReady === true` 且 1 秒对账无阻断漂移（`blockingDriftCount === 0`）才放行 `floorplan`；
 * - P2 异区并发局部布局门禁：必须 `floorplanLocked === true` 且登记互斥 `ModuleWorkOrder[]`
 *   （零重复 `refs`、零重叠 `regionBox`），最多 `maxConcurrentLocal`（默认 3）个互不重叠模块并发，
 *   硬拦截同模块重复派发、跨模块抢件或越界/重叠区域派发；
 * - P3 干线连接门禁：必须全部模块导出 `pcb-modules/<id>.yaml` 摘要且 `blockedExitPorts === 0` 才放行；
 *   发现受阻出口时自动返回精确需回派的 `moduleId[]`；
 * - P4 整体终审 & 人工勾选精准回派门禁：
 *   1. 必须嘉立创官方 DRC 已运行（`officialDrcRan === true` 且无错误）才允许签发 `pass`；
 *   2. 收到 `dispatch_queue` 时进入 `awaiting_user_redispatch_confirm` 暂停态，绝不静默自动回派，
 *      必须由用户显式提交 `approvedDispatchIds[]` 才解锁对应阶段/模块；
 *   3. 硬锁最大收敛轮次 `maxReviewRounds = 2`，超限自动转人工介入（`manual_intervention_required`）；
 *   4. 追踪每轮使用的 `lessonIds` 并生成 `POST /api/knowledge/lessons/feedback` 批量回写载荷。
 */

export type {
  AnyBoundaryPortSpec,
  AnyModuleSubUnitSpec,
  BoardInvalidationListener,
  BoardInvalidationReason,
  BoundaryPortSpec,
  LessonFeedbackBatchPayload,
  LessonFeedbackItem,
  LessonFeedbackOutcome,
  ModuleSubType,
  ModuleSubUnitSpec,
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
  PcbLessonEvaluation,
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
  RegionBox,
  RegionBoxInput,
  WorkOrderConflict,
} from './pcb-gate/types.js';

export {
  computeCanonicalWorkOrderHash,
  computeWorkOrdersSetHash,
  isPcbUuidSuffixAlias,
  isValidRegionBox,
  normalizeBoardPartitionKey,
  normalizeRegionBox,
  normalizeToGateWorkOrder,
  regionBoxesOverlap,
  regionBoxToMm,
  registerBoardInvalidationListener,
  resolveAndVerifyBoardRevisionInput,
  toMacroWorkOrder,
  validateModuleWorkOrders,
  validateSceneMatchesIdentity,
  type SceneIdentityCheckResult,
  type SceneTargetLike,
} from './pcb-gate/validators.js';

export { PcbGateScheduler } from './pcb-gate/scheduler.js';

export {
  PcbGateSchedulerRegistry,
  type PcbGateRegistryOptions,
} from './pcb-gate/registry.js';
