import type { PcbSessionRole } from "@/lib/control/types";

export interface ClosedSubsessionRecord {
  closed: true;
  closedAt: string;
  reason?: string;
  closedBy?: string | null;
}

export type SubsessionDispatchRole = "selection" | "library" | "script" | "audit" | PcbSessionRole;

export type PcbReviewStage = "land_placement" | "electrical_signoff" | "final_export";

export interface PcbReviewDefectSummary {
  id: string;
  source: string;
  rule_code: string;
  severity?: string;
  ref?: string;
  net?: string;
  x_mm?: number;
  y_mm?: number;
  primitive_id?: string;
  actual?: string;
  standard?: string;
  scope?: string;
  message: string;
  fix_hint?: string;
}

export interface PcbReviewContractSnapshot {
  exists: boolean;
  contract_json_path?: string;
  report_md_path?: string;
  copper_revision: number;
  silk_revision: number;
  electrical_signoff_valid: boolean;
  silkscreen_dispatch_allowed?: boolean;
  silkscreen_dispatch_block_reason?: string;
  export_allowed?: boolean;
  export_block_reason?: string;
  gate_snapshot?: Record<string, string>;
  latest_submission?: {
    round: number;
    review_stage: PcbReviewStage;
    verdict: string;
    recommended_scope: string;
    staged_id?: string;
    checkpoint_id?: string;
    copper_revision: number;
    silk_revision: number;
    summary: string;
    open_blockers?: PcbReviewDefectSummary[];
    waived_items?: Array<{ finding_id: string; rule_code?: string; reason: string }>;
    submitted_at: string;
  } | null;
}

export interface PcbGateIdentityInput {
  workspacePath?: string;
  projectUuid?: string;
  pcbUuid?: string;
  boardRevision?: string;
}

export interface PcbRegionBoxLike {
  minXMm?: number;
  minYMm?: number;
  maxXMm?: number;
  maxYMm?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export interface PcbGateModuleSnapshot {
  moduleId: string;
  subType?: string;
  archetype?: string;
  refs?: string[];
  dnpRefs?: string[];
  regionBox?: PcbRegionBoxLike;
  regionBoxMm?: PcbRegionBoxLike;
  status?: string;
  dispatchEpoch?: number;
}

export interface PcbGateStatusSnapshot {
  phase?: string;
  floorplanLocked?: boolean;
  boardRevision?: string | null;
  modules: PcbGateModuleSnapshot[];
}

export interface PlanTask {
  id: string;
  title: string;
  in_scope: string[];
  out_of_scope: string[];
  depends_on: string[];
  gate_mode: "after_selection_locked" | "after_completed";
  status:
    | "pending"
    | "selecting"
    | "waiting_user"
    | "selection_review"
    | "selection_locked"
    | "scripting"
    | "completed";
  target_page?: string;
  canvas_region?: { x: number; y: number; width: number; height: number };
}

export interface PlanYaml {
  project: string;
  version: number;
  tasks: PlanTask[];
}

export interface NeedsBuildSpecSummary {
  ref: string;
  part?: string;
  pkg?: string;
  category?: string;
  mpn?: string;
  datasheet_path?: string;
  pinout_page?: number;
  land_pattern_page?: number;
  source_note?: string;
  pins?: Record<string, string>;
  note?: string;
}

export interface ModuleArtifactSummary {
  ok: boolean;
  exists: boolean;
  circuit_yaml_path?: string;
  design_md_path?: string;
  stats?: { components: number; dnp_components: number; nets: number; ports: number };
  plan_changes?: string[];
  ports?: string[];
  needs_build_refs?: string[];
  custom_built_refs?: string[];
  needs_build_specs?: NeedsBuildSpecSummary[];
  error?: string;
}

export type ProvisionPageAction =
  | "reused"
  | "renamed_blank"
  | "created"
  | "reused_blank_unrenamed"
  | "created_unrenamed";

export interface EnsureSchematicPageResult {
  ok: boolean;
  action?: ProvisionPageAction;
  pageName?: string;
  pageUuid?: string;
  requestedName?: string;
  renameWarning?: string;
  pageConfig?: {
    applied: boolean;
    page_size?: string;
    width?: number;
    height?: number;
    show_title_block?: boolean;
    warning?: string;
  };
  error?: string;
}

export interface PageProvisionedSummary {
  action?: string;
  pageName?: string;
  pageUuid?: string;
  requestedName?: string;
  renameWarning?: string;
}

export type SubsessionAction =
  | "dispatch"
  | "handoff_to_pcb"
  | "request_sch_eco"
  | "complete_sch_eco"
  | "status"
  | "message"
  | "lock"
  | "notify_parent"
  | "close";

export interface SubsessionRequestBody {
  action?: SubsessionAction;
  parent_session_id?: string;
  cwd?: string;
  eco_id?: string;
  task_id?: string;
  module_id?: string;
  dispatch_epoch?: number;
  staged_id?: string;
  review_stage?: PcbReviewStage;
  authorize_apply?: boolean;
  fix_notes?: string[];
  export_kinds?: string[];
  identity?: PcbGateIdentityInput;
  region_box?: PcbRegionBoxLike;
  refs?: string[];
  rework_mode?: boolean;
  role?: SubsessionDispatchRole | string;
  audit_scope?: "page" | "project";
  brief?: string;
  target_page?: string;
  rework?: boolean;
  session_id?: string;
  reason?: string;
  force?: boolean;
  include_closed?: boolean;
  prompt?: string;
  provider?: string;
  model?: string;
  thinking_level?: string;
  summary?: string;
  new_status?: string;
  verdict?: string;
  recommended_scope?: string;
  round?: number;
  copper_revision?: number;
  silk_revision?: number;
  contract_json_path?: string;
  open_blockers?: PcbReviewDefectSummary[];
  waived_count?: number;
  gate_snapshot?: Record<string, string>;
  circuit_yaml_path?: string;
  design_md_path?: string;
  report_md_path?: string;
  warnings?: string[];
  gate_action?: string;
  gate_phase?: string;
  pending_modules?: Array<{
    moduleId: string;
    status?: string;
    dispatchEpoch?: number;
    archetype?: string;
  }>;
  blocked_modules?: string[];
  dispatch_queue?: Array<{
    id?: string;
    targetStage?: string;
    moduleId?: string;
    reason?: string;
  }>;
}

export interface SubsessionRequestContext {
  body: SubsessionRequestBody;
  action: SubsessionAction;
  effectiveBrief: string | undefined;
  headerSessionId: string | null;
  isHumanUi: boolean;
  parentSessionId: string | null;
  cwd: string;
  callerRole: string | null;
}
