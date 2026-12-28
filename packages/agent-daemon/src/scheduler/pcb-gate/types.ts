/**
 * Shared types and interfaces for the V4 PCB four-stage gate scheduler.
 */

import type {
  BoardOutlineInput,
  BoardRefInfo,
  BoundaryPortSpec as MacroBoundaryPortSpec,
  BriefModuleInput,
  LayoutGuidelineRef,
  ModuleSubUnitRole,
  ModuleSubUnitSpec as MacroModuleSubUnitSpec,
  PartitionValidationOptions,
  PcbNetInput,
  PcbPartInput,
  ReconcileOptions,
  RegionBoxMm,
  WorkOrderSignalClass,
} from '../../pcb/macroWorkOrder.js';

export interface PcbGateCheckResult {
  allowed: boolean;
  reason?: string;
}

export type PcbGatePhase =
  | 'awaiting_brief'
  | 'p1_ready'
  | 'p1_floorplan'
  | 'p2_local_layout'
  | 'p3_trunk_routing'
  | 'p4_review'
  | 'awaiting_user_redispatch_confirm'
  | 'passed'
  | 'manual_intervention_required';

export type ModuleSubType = 'ic_star' | 'passive_array' | 'power_loop' | 'hybrid_bank';
export type PcbModuleStatus = 'pending' | 'running' | 'completed' | 'needs_rework';
export type PcbNeedsReworkReason =
  | 'missing_digest'
  | 'failed'
  | 'blocked_exit'
  | 'crashed_recovery'
  | 'redispatch'
  | null;
export type PcbRedispatchTargetStage = 'p1_floorplan' | 'p2_local_layout' | 'p3_trunk_routing';
export type LessonFeedbackOutcome = 'adopted' | 'rejected' | 'injected';

export interface PcbBoardIdentity {
  workspacePath?: string;
  projectUuid?: string;
  pcbUuid?: string;
  boardRevision?: string;
}

export interface RegionBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type RegionBoxInput = RegionBox | [number, number, number, number] | RegionBoxMm;

export interface BoundaryPortSpec {
  side: 'north' | 'south' | 'east' | 'west';
  nets: string[];
  direction?: 'in' | 'out' | 'bidir' | 'power';
  signalClass?: WorkOrderSignalClass;
  isolationGroup?: string;
  preferredSpanMm?: [number, number];
  impedanceOhm?: number;
  note?: string;
}

export type AnyBoundaryPortSpec = BoundaryPortSpec | MacroBoundaryPortSpec;

export interface ModuleSubUnitSpec {
  id: string;
  name?: string;
  kind: ModuleSubType;
  role?: ModuleSubUnitRole;
  refs: string[];
  anchorRefs?: string[];
  boundaryPortNets?: string[];
  notes?: string;
}

export type AnyModuleSubUnitSpec = ModuleSubUnitSpec | MacroModuleSubUnitSpec;

/**
 * Unified V4 ModuleWorkOrder input accepted directly by PcbGateScheduler.
 * Supports both legacy Gate schema (`subType`, `{x,y,w,h}`, `side/nets`, `id/kind`)
 * AND Macro schema (`archetype`, `{minXMm,minYMm,maxXMm,maxYMm}`, `edge/net`, `unitId/archetype`, `layoutGuidelines`).
 */
export interface ModuleWorkOrder {
  moduleId: string;
  title?: string;
  name?: string;
  subType?: ModuleSubType;
  archetype?: ModuleSubType;
  refs: string[];
  regionBox: RegionBoxInput;
  boundaryPorts?: AnyBoundaryPortSpec[];
  subUnits?: AnyModuleSubUnitSpec[];
  lessonIds?: string[];
  dnpRefs?: string[];
  layoutGuidelines?: LayoutGuidelineRef[];
  rfKeepout?: boolean;
  isolationDomain?: string;
  powerDomains?: string[];
  minDensityFactor?: number;
  notes?: string;
}

export interface NormalizedGateWorkOrder {
  moduleId: string;
  title?: string;
  name?: string;
  subType: ModuleSubType;
  archetype: ModuleSubType;
  refs: string[];
  dnpRefs: string[];
  regionBox: RegionBox;
  regionBoxMm: RegionBoxMm;
  boundaryPorts: BoundaryPortSpec[];
  macroBoundaryPorts: MacroBoundaryPortSpec[];
  subUnits: ModuleSubUnitSpec[];
  macroSubUnits: MacroModuleSubUnitSpec[];
  lessonIds: string[];
  layoutGuidelines: LayoutGuidelineRef[];
  rfKeepout?: boolean;
  isolationDomain?: string;
  powerDomains?: string[];
  minDensityFactor?: number;
  notes?: string;
}

export interface PcbBriefGateInput {
  briefReady: boolean;
  blockingDriftCount?: number;
  briefPath?: string;
  briefHash?: string;
  boardRevision?: string;
  invalidateDownstream?: boolean;
  lessonIds?: string[];
}

export interface PcbModuleDigestReport {
  digestPath: string;
  digestExported: boolean;
  blockedExitPorts: number;
  blockedPortNames?: string[];
  appliedLessonIds?: string[];
  rejectedLessonIds?: string[];
  boardRevision?: string;
  dispatchEpoch?: number;
  /** V2-P0-05: Verified inline digest payload (must match current boardRevision when provided). */
  digestContent?: Record<string, unknown> | string;
  /** V2-P0-05: Explicit confirmation that canvas apply+confirm ran for this dispatchEpoch. */
  confirmVerified?: boolean;
  /** V2-P0-05: Explicit confirmation that a 0-move layout was verified by live canvas readback. */
  zeroMoveVerified?: boolean;
  appliedMoveCount?: number;
  readbackStamp?: string;
}

export interface PcbTrunkCompletionReport {
  trunkSummaryPath?: string;
  /** V2-P0-05 alias for trunkSummaryPath. */
  trunkDigestPath?: string;
  /** V2-P0-05: Verified inline trunk digest evidence (must match current boardRevision). */
  trunkDigest?: Record<string, unknown>;
  blockedExitPorts: number;
  blockedModuleIds?: string[];
  reason?: string;
  boardRevision?: string;
}

export interface PcbRedispatchTicket {
  dispatchId: string;
  targetStage: PcbRedispatchTargetStage;
  targetModuleId?: string;
  reason: string;
  severity?: 'blocker' | 'warn';
  refs?: string[];
  nets?: string[];
}

export interface PcbLessonEvaluation {
  lessonId: string;
  outcome: 'adopted' | 'rejected';
  note?: string;
}

export interface PcbFinalReviewSubmission {
  verdict: 'pass' | 'needs_fix';
  officialDrcRan: boolean;
  officialDrcPassed?: boolean;
  officialDrcErrorCount?: number;
  dispatchQueue?: PcbRedispatchTicket[];
  reviewLessonIds?: string[];
  lessonEvaluations?: PcbLessonEvaluation[];
  reportPath?: string;
  /** V2-P0-05: Official DRC report file path (must exist and be non-empty in strict mode). */
  drcReportPath?: string;
  /** V2-P0-05: Inline verified official DRC report object (must match current boardRevision). */
  drcReport?: Record<string, unknown>;
  boardRevision?: string;
}

export interface LessonFeedbackItem {
  lesson_id: string;
  outcome: LessonFeedbackOutcome;
  /** 兼容 LessonSkillStore.recordFeedback(lessonId, kind) 的二元存储类型 */
  store_kind: 'adopted' | 'injected';
  round: number;
  modules: string[];
  note?: string;
}

export interface LessonFeedbackBatchPayload {
  endpoint: '/api/knowledge/lessons/feedback';
  round: number;
  phase: PcbGatePhase;
  items: LessonFeedbackItem[];
}

export interface WorkOrderConflict {
  kind:
    | 'duplicate_module_id'
    | 'empty_refs'
    | 'duplicate_ref'
    | 'dnp_ref_conflict'
    | 'invalid_region_box'
    | 'overlapping_region'
    | 'subunit_ref_out_of_scope'
    | 'invalid_subtype';
  detail: string;
  moduleIds: string[];
  ref?: string;
}

export interface PcbLockReconcileBaseline {
  briefModules: BriefModuleInput[];
  pcbParts: PcbPartInput[];
  pcbNets?: PcbNetInput[];
  boardRefs?: ReadonlyArray<string | BoardRefInfo>;
  boardOutline: RegionBoxMm | BoardOutlineInput;
  partitionOptions?: PartitionValidationOptions;
  reconcileOptions?: ReconcileOptions;
}

export interface PcbFloorplanLockResult {
  ok: boolean;
  phase: PcbGatePhase;
  lockedModuleIds?: string[];
  lockedWorkOrdersHash?: string;
  conflicts?: WorkOrderConflict[];
  code?: string;
  error?: string;
}

export interface PcbLocalDispatchOptions {
  lessonIds?: string[];
  refsOverride?: string[];
  regionBoxOverride?: RegionBoxInput;
  boardRevision?: string;
  /** Optional safe resume of the exact prior `dispatchEpoch` ONLY when recovering from `crashed_recovery`. */
  resumeDispatchEpoch?: number;
}

export interface PcbLocalDispatchResult {
  ok: boolean;
  moduleId: string;
  activeModuleIds: string[];
  dispatchEpoch?: number;
  error?: string;
}

export interface PcbTrunkGateCheckResult extends PcbGateCheckResult {
  missingDigestModuleIds: string[];
  blockedExitModuleIds: string[];
  runningModuleIds: string[];
  totalBlockedExitPorts: number;
}

export interface PcbTrunkGateActionResult {
  ok: boolean;
  phase: PcbGatePhase;
  redispatchModuleIds?: string[];
  missingDigestModuleIds?: string[];
  escalatedToHuman?: boolean;
  requiresHumanAttribution?: boolean;
  code?: string;
  error?: string;
}

export interface PcbFinalReviewResult {
  ok: boolean;
  phase: PcbGatePhase;
  reviewRound: number;
  awaitingUserConfirm?: boolean;
  escalatedToHuman?: boolean;
  pendingDispatchQueue?: PcbRedispatchTicket[];
  lessonFeedbackPayloads?: LessonFeedbackBatchPayload;
  code?: string;
  error?: string;
}

export interface PcbUserRedispatchConfirmResult {
  ok: boolean;
  phase: PcbGatePhase;
  approvedDispatchIds: string[];
  skippedDispatchIds: string[];
  unlockedStage?: PcbRedispatchTargetStage;
  unlockedModuleIds: string[];
  escalatedToHuman?: boolean;
  error?: string;
}

export type BoardInvalidationReason = 'reset' | 'board_revision_changed';
export type BoardInvalidationListener = (partitionKey: string, reason: BoardInvalidationReason) => void;

export interface PcbGateSchedulerOptions {
  maxConcurrentLocal?: number;
  maxReviewRounds?: number;
  identity?: PcbBoardIdentity;
  boardRevision?: string;
  onStateChange?: () => void;
  /** V2-P0-03: Require pre-verified workOrders hash or inline reconcileBaseline before locking floorplan (true by default in Registry). */
  requireVerifiedReconcile?: boolean;
  /** V2-P0-05: Require real non-empty artifact files (or same-revision verified payloads) & confirm/0-move evidence for P2/P3/P4 (true by default in Registry). */
  requireStrictEvidence?: boolean;
  /** V2-P0-04: Callback fired immediately on board reset or boardRevision change to revoke in-flight tickets. */
  onBoardInvalidated?: BoardInvalidationListener;
}

export interface RecordedLayoutConfirmEvidence {
  moduleId: string;
  boardRevision: string | null;
  dispatchEpoch: number;
  mode: 'confirm_apply' | 'zero_move_readback';
  plannedMoveCount: number;
  cliAppliedCount: number;
  readbackVerified: true;
  readbackStamp: string;
  recordedAt: string;
}

export interface PcbGateSerializedState {
  schemaVersion: 'pcb-gate-state/v2';
  identity: PcbBoardIdentity;
  boardRevision: string | null;
  maxConcurrentLocal: number;
  maxReviewRounds: number;
  phase: PcbGatePhase;
  briefReady: boolean;
  blockingDriftCount: number;
  briefPath: string | null;
  briefHash: string | null;
  briefRevision: number;
  startedBriefRevision: number | null;
  lockedBriefRevision: number | null;
  verifiedWorkOrdersHash?: string | null;
  verifiedBoardRevision?: string | null;
  verifiedWorkOrdersSource?: string | null;
  verifiedWorkOrdersAt?: string | null;
  lockedWorkOrdersHash?: string | null;
  floorplanLocked: boolean;
  trunkSummaryReady: boolean;
  trunkSummaryPath: string | null;
  reviewRound: number;
  reviewActive: boolean;
  jobEpoch: number;
  modules: Array<{
    order: NormalizedGateWorkOrder;
    status: PcbModuleStatus;
    needsReworkReason?: PcbNeedsReworkReason;
    digestPath: string | null;
    digestExported: boolean;
    blockedExitPorts: number;
    blockedPortNames: string[];
    runCount: number;
    dispatchEpoch: number;
    workOrderHash?: string;
    plannedMoveCount?: number | null;
    confirmVerified?: boolean;
    zeroMoveVerified?: boolean;
    appliedMoveCount?: number;
    readbackStamp?: string | null;
    confirmEvidence?: RecordedLayoutConfirmEvidence | null;
  }>;
  pendingDispatchQueue: PcbRedispatchTicket[];
  roundLessons: Record<string, Record<string, string[]>>;
  roundLessonOutcomes: Record<string, Record<string, { outcome: 'adopted' | 'rejected'; note?: string }>>;
  history: Array<{ at: string; event: string; detail: string }>;
}
