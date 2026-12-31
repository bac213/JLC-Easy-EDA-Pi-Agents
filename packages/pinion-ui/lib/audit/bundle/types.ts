import type { getDb } from "@/lib/db";
import type { AuditDomain } from "../types";

export type PinionDb = Awaited<ReturnType<typeof getDb>>;

// ============================================================================
// 1. Shared Cryptographic & Schema Contracts (matched with daemon + CLI)
// ============================================================================

export const OPS_LEDGER_SCHEMA = "eda-ops-ledger/v1" as const;
export const OPS_LEDGER_GENESIS = "GENESIS" as const;
export const AUDIT_BUNDLE_SCHEMA = "eda-audit-bundle/v1" as const;
export const REPLAY_PLAN_SCHEMA = "eda-replay-plan/v1" as const;
export const REPRO_CASE_SCHEMA = "eda-repro-case/v1" as const;

export type AuditExportFormat = "zip" | "html" | "json";
export type AuditExportScope = "single" | "tree";

export interface OpsLedgerEntry {
  schema: "eda-ops-ledger/v1";
  seq: number;
  ts: string;
  trace_id: string;
  session_id: string | null;
  role: string | null;
  module_id: string | null;
  dispatch_epoch: number | null;
  method: string;
  endpoint: string;
  category: string;
  mutating: boolean;
  status: number;
  ok: boolean;
  duration_ms: number;
  request: unknown;
  response_summary: Record<string, unknown>;
  response_sha256: string;
  prev_hash: string;
  entry_hash: string;
}

export interface OpsLedgerVerification {
  present: boolean;
  valid: boolean;
  entry_count: number;
  head_hash: string | null;
  tail_hash: string | null;
  error?: string;
  broken_seq?: number;
}

export interface AuditTimelineEvent {
  seq: number;
  ts: string;
  tsMs: number;
  sessionId: string | null;
  sessionName?: string;
  role: string;
  kind:
    | "user"
    | "assistant_text"
    | "thinking"
    | "tool_call"
    | "tool_result"
    | "cot_circuit_breaker"
    | "advisor_review"
    | "compaction"
    | "daemon_op";
  toolName?: string;
  toolCallId?: string;
  method?: string;
  endpoint?: string;
  category?: string;
  mutating?: boolean;
  isError?: boolean;
  softError?: boolean;
  status?: number;
  durationMs?: number;
  text?: string;
  argsPreview?: string;
  resultPreview?: string;
  mediaRefs?: string[];
  ledgerSeq?: number;
  ledgerEntryHash?: string;
  advisorOutcome?: string;
  advisorTrigger?: string;
  advisorModel?: string;
  advisorTokens?: {
    input: number;
    cacheRead: number;
    output: number;
    total: number;
  };
}

export interface AuditReplayStep {
  step: number;
  source: "daemon_ledger" | "pi_tool_call";
  ts: string;
  session_id: string | null;
  role: string;
  module_id?: string | null;
  kind: "mutate" | "verify_gate";
  category: string;
  method: "POST" | "PATCH" | "DELETE" | "GET";
  endpoint: string;
  tool_name?: string;
  body?: unknown;
  query?: Record<string, string>;
  expected_status?: number;
  expected_ok: boolean;
  expected_verdict?: string | null;
  ledger_seq?: number;
  ledger_entry_hash?: string;
  replayable: boolean;
  skip_reason?: string;
}

export interface AuditReplayPlan {
  schema: "eda-replay-plan/v1";
  source: "daemon_ledger" | "pi_transcript_fallback" | "hybrid";
  project_cwd: string;
  generated_at: string;
  steps: AuditReplayStep[];
}

export interface AuditReproCase {
  schema: "eda-repro-case/v1";
  case_id: string;
  project_name: string;
  domain: "sch" | "pcb" | "mixed" | "unknown";
  initial_prompts: Array<{ session_id: string; role: string; ts: string; text: string }>;
  target_pages: string[];
  roles_used: string[];
  models_used: string[];
  prompt_hashes: Record<string, string>;
  baseline_kpis: {
    sessions: number;
    turns: number;
    total_tokens: number;
    cache_hit_rate: number | null;
    cost_total: number;
    duration_ms: number;
    tool_calls: number;
    tool_errors: number;
    tool_success_rate: number | null;
    circuit_breakers: number;
    aborted_turns: number;
    error_turns: number;
    advisor_reviews?: number;
    advisor_total_tokens?: number;
  };
  baseline_verdicts: Record<string, string>;
}

export interface AuditBundleSessionNode {
  sessionId: string;
  piSessionId: string | null;
  parentSessionId: string | null;
  depth: number;
  name: string;
  cwd: string;
  designDomain: AuditDomain;
  agentRole: string;
  targetPage: string | null;
  primaryModel: string;
  thinkingLevel: string | null;
  startedAt: number;
  updatedAt: number;
  turns: number;
  abortedTurns: number;
  errorTurns: number;
  circuitBreakerCount: number;
  compactionCount: number;
  advisorReviewCount?: number;
  advisorTotalTokens?: number;
  durationMs: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costTotal: number;
  toolCalls: number;
  toolHardErrors: number;
  toolSoftErrors: number;
  toolSuccessRate: number | null;
  archiveFile: string | null;
}

export interface AuditBundleManifest {
  schema: "eda-audit-bundle/v1";
  bundle_id: string;
  exported_at: string;
  scope: "session_single" | "session_tree" | "project";
  project: {
    name: string;
    key: string;
    cwd: string;
    domain: "sch" | "pcb" | "mixed" | "unknown";
  };
  environment: {
    platform: string;
    node_version: string;
    pinion_version: string;
    git_commit?: string;
    git_branch?: string;
    git_dirty?: boolean;
    prompt_hashes: Record<string, string>;
    role_models_redacted?: Record<string, unknown>;
    cot_guard_config?: Record<string, unknown>;
    harness_config?: Record<string, unknown>;
    advisor_config?: Record<string, unknown>;
  };
  sessions_count: number;
  timeline_events_count: number;
  replay_steps_count: number;
  summary: {
    assistantTurns: number;
    freshInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheHitRate: number | null;
    costTotal: number;
    durationMs: number;
    toolCalls: number;
    toolHardErrors: number;
    toolSoftErrors: number;
    toolSuccessRate: number | null;
    circuitBreakerCount: number;
    compactionCount: number;
    abortedTurns: number;
    errorTurns: number;
    advisor_reviews: number;
    advisorInputTokens: number;
    advisorCacheReadTokens: number;
    advisorOutputTokens: number;
    advisorTotalTokens: number;
  };
  verdicts: {
    sch_drc?: string;
    sch_audit?: string;
    pcb_drc?: string;
    pcb_dfm?: string;
    pcb_sim?: string;
  };
  ledger_verification: OpsLedgerVerification;
  files: Array<{ path: string; bytes: number; sha256: string }>;
}

export interface BuiltAuditExport {
  format: AuditExportFormat;
  fileName: string;
  contentType: string;
  body: Buffer;
  manifest: AuditBundleManifest;
  replayPlan: AuditReplayPlan;
  reproCase: AuditReproCase;
}

// Internal shared types (not re-exported by bundle.ts barrel)

export interface ResolvedSessionSource {
  sessionId: string;
  piSessionId: string | null;
  parentSessionId: string | null;
  depth: number;
  name: string;
  cwd: string;
  designDomain: AuditDomain;
  agentRole: string;
  targetPage: string | null;
  provider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  createdAt: number;
  updatedAt: number;
  jsonlPath: string | null;
}

export interface ExtractedMediaItem {
  path: string;
  label: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  data: Buffer;
}
