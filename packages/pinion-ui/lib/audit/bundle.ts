/**
 * Auditable & Reproducible Session / Project Export Bundle Builder.
 *
 * Produces tamper-evident `.zip` Audit & Repro Bundles (plus standalone offline
 * `.html` interactive reports and structured `.json` timelines) directly from
 * Pinion SQLite metadata, Pi `.jsonl` ground-truth transcripts, `agent-daemon`'s
 * SHA-256 hash-chained `ops-ledger.jsonl`, and `.eda-agent/` engineering artifacts
 * — WITHOUT ever spawning a live Pi subprocess.
 */

export {
  OPS_LEDGER_SCHEMA,
  OPS_LEDGER_GENESIS,
  AUDIT_BUNDLE_SCHEMA,
  REPLAY_PLAN_SCHEMA,
  REPRO_CASE_SCHEMA,
} from "./bundle/types";

export type {
  AuditExportFormat,
  AuditExportScope,
  OpsLedgerEntry,
  OpsLedgerVerification,
  AuditTimelineEvent,
  AuditReplayStep,
  AuditReplayPlan,
  AuditReproCase,
  AuditBundleSessionNode,
  AuditBundleManifest,
  BuiltAuditExport,
} from "./bundle/types";

export {
  sha256Hex,
  canonicalJson,
  computeOpsLedgerEntryHash,
  verifyOpsLedgerText,
  sanitizeAuditValue,
} from "./bundle/crypto";

export { collectSessionTree } from "./bundle/discovery";

export { renderAuditSummaryMarkdown } from "./bundle/assemble";

export {
  buildSessionAuditBundle,
  buildProjectAuditBundle,
} from "./bundle/build";
