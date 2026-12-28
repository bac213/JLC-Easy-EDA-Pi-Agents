/**
 * Auditable & Reproducible Session / Project Export Bundle Builder.
 *
 * Produces tamper-evident `.zip` Audit & Repro Bundles (plus standalone offline
 * `.html` interactive reports and structured `.json` timelines) directly from
 * Pinion SQLite metadata, Pi `.jsonl` ground-truth transcripts, `agent-daemon`'s
 * SHA-256 hash-chained `ops-ledger.jsonl`, and `.eda-agent/` engineering artifacts
 * — WITHOUT ever spawning a live Pi subprocess.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { getDb } from "@/lib/db";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import {
  AGENT_COT_CIRCUIT_BREAKER_KEY,
  AGENT_ROLE_MODELS_KEY,
  sanitizeRoleModelsMap,
} from "@/lib/control/agentRoleModels";
import {
  computeCacheHitRate,
  computeRate,
  type AuditDomain,
  type AuditDomainFilter,
  type AuditTimeRange,
  rangeCutoffMs,
} from "./types";
import { parseSessionJsonlText, resolveAuditPiHome } from "./scanner";
import { renderAuditReportHtml } from "./reportHtml";
import { buildZip, type ZipInputEntry } from "./zip";

type PinionDb = Awaited<ReturnType<typeof getDb>>;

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

// ============================================================================
// 2. Pure Crypto, Canonical JSON, Ledger Verification & Secret Redaction
// ============================================================================

export function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Deterministic canonical JSON (identical to `opsLedger.ts` and `scripts/audit-bundle.mjs`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const parts: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export function computeOpsLedgerEntryHash(
  prevHash: string,
  payloadWithoutEntryHash: Omit<OpsLedgerEntry, "entry_hash">,
): string {
  return sha256Hex(`${prevHash}\n${canonicalJson(payloadWithoutEntryHash)}`);
}

/**
 * Verifies raw `ops-ledger.jsonl` text for monotonic `seq`, `prev_hash` linkage,
 * and SHA-256 `entry_hash` integrity.
 */
export function verifyOpsLedgerText(rawText: string): {
  verification: OpsLedgerVerification;
  entries: OpsLedgerEntry[];
} {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      verification: {
        present: true,
        valid: true,
        entry_count: 0,
        head_hash: null,
        tail_hash: null,
      },
      entries: [],
    };
  }

  const entries: OpsLedgerEntry[] = [];
  let expectedPrev = OPS_LEDGER_GENESIS as string;
  let expectedSeq = 1;
  let headHash: string | null = null;
  let tailHash: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    let parsed: OpsLedgerEntry;
    try {
      parsed = JSON.parse(lines[i]!) as OpsLedgerEntry;
    } catch (err) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: invalid JSON (${err instanceof Error ? err.message : String(err)})`,
        },
        entries,
      };
    }

    if (parsed.schema !== OPS_LEDGER_SCHEMA) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: unexpected schema ${String(parsed.schema)}`,
        },
        entries,
      };
    }
    if (parsed.seq !== expectedSeq) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: expectedSeq,
          error: `Line ${i + 1}: expected seq ${expectedSeq}, got ${String(parsed.seq)}`,
        },
        entries,
      };
    }
    if (parsed.prev_hash !== expectedPrev) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: parsed.seq,
          error: `seq ${parsed.seq}: prev_hash mismatch`,
        },
        entries,
      };
    }

    const { entry_hash, ...rest } = parsed;
    const expectedHash = computeOpsLedgerEntryHash(parsed.prev_hash, rest);
    if (entry_hash !== expectedHash) {
      return {
        verification: {
          present: true,
          valid: false,
          entry_count: entries.length,
          head_hash: headHash,
          tail_hash: tailHash,
          broken_seq: parsed.seq,
          error: `seq ${parsed.seq}: entry_hash mismatch (tampered payload)`,
        },
        entries,
      };
    }

    if (headHash === null) headHash = entry_hash;
    tailHash = entry_hash;
    expectedPrev = entry_hash;
    expectedSeq += 1;
    entries.push(parsed);
  }

  return {
    verification: {
      present: true,
      valid: true,
      entry_count: entries.length,
      head_hash: headHash,
      tail_hash: tailHash,
    },
    entries,
  };
}

const SENSITIVE_KEY_RE =
  /(?:secret|token|api[_-]?key|authorization|password|passwd|cookie|credential|private[_-]?key)/i;
const BEARER_VALUE_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi;

export function sanitizeAuditValue(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[MAX_DEPTH]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.replace(BEARER_VALUE_RE, "$1[REDACTED]");
  }
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeAuditValue(v, depth + 1);
    }
  }
  return out;
}

// ============================================================================
// 3. Tool-to-Endpoint Fallback Mapping (for legacy pre-ledger Pi transcripts)
// ============================================================================

interface FallbackToolRoute {
  method: "POST" | "GET" | "PATCH" | "DELETE";
  endpoint: string;
  kind: "mutate" | "verify_gate";
  category: string;
  replayable: boolean;
  skipReason?: string;
}

function mapPiToolToReplayRoute(
  toolName: string,
  args: Record<string, unknown>,
): FallbackToolRoute | null {
  switch (toolName) {
    case "eda_sch_place":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/place",
        kind: args.block_action === "sandbox" ? "verify_gate" : "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_connect":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/connect",
        kind: "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_edit":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/edit",
        kind: "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_sch_tidy":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/tidy",
        kind: args.dry_run === true || args.preview_only === true ? "verify_gate" : "mutate",
        category: "sch_write",
        replayable: true,
      };
    case "eda_drc_check":
      return {
        method: "POST",
        endpoint: "/api/eda/drc",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_sch_audit":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/audit",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_sch_electrical_verify":
      return {
        method: "POST",
        endpoint: "/api/eda/sch/electrical-verify",
        kind: "verify_gate",
        category: "sch_verify",
        replayable: true,
      };
    case "eda_lib_build_device":
    case "eda_lib_build_symbol":
    case "eda_lib_build_footprint":
      return {
        method: "POST",
        endpoint: `/api/eda/lib/${toolName.replace("eda_lib_", "").replace(/_/g, "-")}`,
        kind: "mutate",
        category: "lib_build",
        replayable: true,
      };
    case "eda_pcb_block_build":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/block-build",
        kind: "verify_gate",
        category: "pcb_sandbox",
        replayable: true,
      };
    case "eda_pcb_block_pack":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/block-pack",
        kind: "verify_gate",
        category: "pcb_sandbox",
        replayable: true,
      };
    case "eda_pcb_patch": {
      const act = typeof args.action === "string" ? args.action : "";
      const isMut = act === "apply" || act === "undo";
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/patch",
        kind: isMut ? "mutate" : "verify_gate",
        category: isMut ? "pcb_land" : "pcb_verify",
        replayable: true,
      };
    }
    case "eda_pcb_tool_run": {
      const isMut =
        args.apply === true ||
        args.mode === "cli_script" ||
        args.tool_id === "cli.import_changes";
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/tools/run",
        kind: isMut ? "mutate" : "verify_gate",
        category: "pcb_micro",
        replayable: true,
      };
    }
    case "eda_pcb_constraints":
      if (args.action === "read") return null;
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/constraints",
        kind: "mutate",
        category: "pcb_micro",
        replayable: true,
      };
    case "eda_pcb_dfm_check":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/dfm",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "eda_pcb_simulate":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/simulate",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "eda_pcb_full_audit":
      return {
        method: "POST",
        endpoint: "/api/eda/pcb/audit",
        kind: "verify_gate",
        category: "pcb_verify",
        replayable: true,
      };
    case "submit_artifact":
      return {
        method: "POST",
        endpoint: "/api/workflow/artifact",
        kind: "mutate",
        category: "workflow",
        replayable: true,
      };
    case "save_plan":
    case "update_plan":
      return {
        method: "POST",
        endpoint: "/api/workflow/plan",
        kind: "mutate",
        category: "workflow",
        replayable: true,
      };
    default:
      return null;
  }
}

// ============================================================================
// 4. Environment, Prompts & Session Tree Discovery
// ============================================================================

function normPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function safeSlug(raw: string, maxLen = 40): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return (cleaned || "session").slice(0, maxLen);
}

function resolvePromptHashes(piHome: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  const candidates = [
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", "agent-assets", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ process.cwd(), "packages", "agent-assets", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ piHome, "..", "prompts"),
    path.resolve(/*turbopackIgnore: true*/ piHome, "prompts"),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
      try {
        const buf = fs.readFileSync(path.join(/*turbopackIgnore: true*/ dir, ent.name));
        hashes[ent.name] = sha256Hex(buf);
      } catch {
        // ignore
      }
    }
    if (Object.keys(hashes).length > 0) break;
  }
  return hashes;
}

let cachedGitMeta: { ts: number; value: { git_commit?: string; git_branch?: string } } | null = null;

/**
 * Pure filesystem `.git/HEAD` reader (~0.2ms, zero `git.exe` spawn overhead).
 */
function readGitMetadata(): { git_commit?: string; git_branch?: string } {
  const now = Date.now();
  if (cachedGitMeta && now - cachedGitMeta.ts < 60_000) {
    return cachedGitMeta.value;
  }
  let dir = process.cwd();
  let gitDir: string | null = null;
  for (let i = 0; i < 6; i++) {
    const candidate = path.join(/*turbopackIgnore: true*/ dir, ".git");
    if (fs.existsSync(/*turbopackIgnore: true*/ candidate)) {
      try {
        const st = fs.statSync(/*turbopackIgnore: true*/ candidate);
        if (st.isDirectory()) {
          gitDir = candidate;
          break;
        }
        if (st.isFile()) {
          const ptr = fs.readFileSync(/*turbopackIgnore: true*/ candidate, "utf8").trim();
          const m = /^gitdir:\s*(.+)$/i.exec(ptr);
          if (m?.[1]) {
            gitDir = path.resolve(dir, m[1].trim());
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!gitDir) {
    cachedGitMeta = { ts: now, value: {} };
    return {};
  }

  try {
    const headRaw = fs
      .readFileSync(path.join(/*turbopackIgnore: true*/ gitDir, "HEAD"), "utf8")
      .trim();
    const refMatch = /^ref:\s*(.+)$/.exec(headRaw);
    if (!refMatch) {
      const value = /^[0-9a-f]{7,40}$/i.test(headRaw) ? { git_commit: headRaw } : {};
      cachedGitMeta = { ts: now, value };
      return value;
    }
    const refRel = refMatch[1]!.trim();
    const branch = refRel.replace(/^refs\/heads\//, "");
    let commit: string | undefined;
    const refFile = path.join(/*turbopackIgnore: true*/ gitDir, ...refRel.split("/"));
    if (fs.existsSync(/*turbopackIgnore: true*/ refFile)) {
      commit = fs.readFileSync(/*turbopackIgnore: true*/ refFile, "utf8").trim();
    } else {
      const packed = path.join(/*turbopackIgnore: true*/ gitDir, "packed-refs");
      if (fs.existsSync(/*turbopackIgnore: true*/ packed)) {
        const lines = fs.readFileSync(/*turbopackIgnore: true*/ packed, "utf8").split(/\r?\n/);
        for (const line of lines) {
          if (!line || line.startsWith("#") || line.startsWith("^")) continue;
          const [sha, name] = line.trim().split(/\s+/);
          if (name === refRel && sha) {
            commit = sha;
            break;
          }
        }
      }
    }
    const value = {
      ...(commit ? { git_commit: commit } : {}),
      ...(branch ? { git_branch: branch } : {}),
    };
    cachedGitMeta = { ts: now, value };
    return value;
  } catch {
    cachedGitMeta = { ts: now, value: {} };
    return {};
  }
}

function readPinionVersion(): string {
  try {
    const pkgPath = path.resolve(/*turbopackIgnore: true*/ process.cwd(), "package.json");
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ pkgPath, "utf8")) as {
      version?: string;
    };
    return parsed.version?.trim() || "unknown";
  } catch {
    return "unknown";
  }
}

function readRedactedRoleAndCotSettings(db?: PinionDb | null): {
  role_models_redacted?: Record<string, unknown>;
  cot_guard_config?: Record<string, unknown>;
} {
  if (!db) return {};
  try {
    const rows = db.select().from(settingsTable).all();
    const out: {
      role_models_redacted?: Record<string, unknown>;
      cot_guard_config?: Record<string, unknown>;
    } = {};
    for (const row of rows) {
      if (row.key === AGENT_ROLE_MODELS_KEY && row.value) {
        try {
          out.role_models_redacted = sanitizeRoleModelsMap(JSON.parse(row.value)) as Record<
            string,
            unknown
          >;
        } catch {
          // ignore
        }
      } else if (row.key === AGENT_COT_CIRCUIT_BREAKER_KEY && row.value) {
        try {
          out.cot_guard_config = sanitizeAuditValue(JSON.parse(row.value)) as Record<
            string,
            unknown
          >;
        } catch {
          // ignore
        }
      }
    }
    return out;
  } catch {
    return {};
  }
}

interface ResolvedSessionSource {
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

function findAllJsonlFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(/*turbopackIgnore: true*/ dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
    if (ent.isDirectory()) {
      findAllJsonlFiles(full, out);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      out.push(full);
    }
  }
  return out;
}

function resolveProjectNameFromCwd(cwd: string): string {
  if (!cwd || cwd === "(unknown)") return "unknown";
  try {
    const metaPath = path.join(/*turbopackIgnore: true*/ cwd, ".eda-project.json");
    if (fs.existsSync(/*turbopackIgnore: true*/ metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ metaPath, "utf8")) as {
        name?: string;
      };
      if (parsed?.name?.trim()) return parsed.name.trim();
    }
  } catch {
    // ignore
  }
  const base = path.basename(/*turbopackIgnore: true*/ cwd) || cwd;
  return /^[0-9a-f]{32,64}$/i.test(base) ? `工程-${base.slice(0, 8)}` : base;
}

function inferDomainFromRole(role: string, rawDomain?: string | null): AuditDomain {
  const d = (rawDomain ?? "").trim().toLowerCase();
  if (d === "pcb" || d === "sch") return d;
  const r = role.trim().toLowerCase();
  if (r.startsWith("pcb_")) return "pcb";
  if (["orchestrator", "selection", "library", "script", "audit"].includes(r)) return "sch";
  return "unknown";
}

function inferRoleAndDomainFromTools(
  rawRole: string | null | undefined,
  rawDomain: string | null | undefined,
  tools: Record<string, { calls: number }>,
): { role: string; domain: AuditDomain } {
  let role = (rawRole ?? "").trim();
  let domain = inferDomainFromRole(role, rawDomain);

  if (domain === "unknown") {
    let pcbCalls = 0;
    let schCalls = 0;
    for (const [name, slice] of Object.entries(tools)) {
      if (name.startsWith("eda_pcb_")) pcbCalls += slice.calls;
      else if (
        name.startsWith("eda_sch_") ||
        name.startsWith("eda_lib_") ||
        name === "eda_drc_check" ||
        name === "eda_render_schematic" ||
        name === "search_parts" ||
        name === "query_parts_catalog" ||
        name === "search_design_schemes" ||
        name === "save_plan"
      ) {
        schCalls += slice.calls;
      }
    }
    if (pcbCalls > schCalls && pcbCalls > 0) domain = "pcb";
    else if (schCalls > 0) domain = "sch";
  }

  if (!role || role === "general") {
    if (domain === "pcb") {
      if (tools.eda_pcb_patch || tools.eda_pcb_dfm_check || tools.eda_pcb_simulate || tools.eda_pcb_full_audit) {
        role = "pcb_review";
      } else if (tools.eda_pcb_block_build && !tools.eda_pcb_block_pack) {
        role = "pcb_layout";
      } else {
        role = "pcb_floorplan";
      }
    } else if (domain === "sch") {
      if (tools.eda_sch_place || tools.eda_sch_connect) role = "script";
      else if (tools.eda_lib_build_device || tools.eda_lib_build_symbol || tools.eda_lib_build_footprint) role = "library";
      else if (tools.eda_sch_audit) role = "audit";
      else if (tools.search_parts || tools.query_parts_catalog || tools.fetch_datasheet) role = "selection";
      else if (tools.save_plan || tools.update_plan || tools.dispatch_subsession) role = "orchestrator";
    }
  }

  return { role: role || "general", domain };
}

export function collectSessionTree(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  sessionId: string;
  scope: AuditExportScope;
}): ResolvedSessionSource[] {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const dbRows = opts.db
    ? opts.db.select().from(sessionsTable).all()
    : [];

  const byId = new Map(dbRows.map((r) => [r.id, r]));
  const byPiId = new Map<string, (typeof dbRows)[number]>();
  for (const r of dbRows) {
    if (r.piSessionId) byPiId.set(r.piSessionId, r);
  }

  const targetRow = byId.get(opts.sessionId) ?? byPiId.get(opts.sessionId);

  // Fallback for JSONL-only historical sessions (not in Pinion SQLite)
  if (!targetRow) {
    const sessionsRoot = path.join(/*turbopackIgnore: true*/ piHome, "sessions");
    const files = findAllJsonlFiles(sessionsRoot);
    for (const fp of files) {
      const key = normPathKey(fp);
      const matchByKey = key === normPathKey(opts.sessionId);
      const matchByUuid = fp.toLowerCase().includes(opts.sessionId.toLowerCase());
      if (!matchByKey && !matchByUuid) continue;
      try {
        const stat = fs.statSync(/*turbopackIgnore: true*/ fp);
        const raw = fs.readFileSync(/*turbopackIgnore: true*/ fp, "utf8");
        const rec = parseSessionJsonlText(raw, {
          filePath: fp,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
        if (
          matchByKey ||
          rec.piSessionId === opts.sessionId ||
          path.basename(fp, ".jsonl") === opts.sessionId
        ) {
          const inferred = inferRoleAndDomainFromTools(null, null, rec.tools);
          return [
            {
              sessionId: rec.piSessionId || opts.sessionId,
              piSessionId: rec.piSessionId,
              parentSessionId: null,
              depth: 0,
              name: rec.sessionNameFromLog || path.basename(fp, ".jsonl"),
              cwd: rec.cwdFromLog || "(unknown)",
              designDomain: inferred.domain,
              agentRole: inferred.role,
              targetPage: null,
              provider: null,
              modelId: null,
              thinkingLevel: null,
              createdAt: rec.startedAt,
              updatedAt: rec.updatedAt,
              jsonlPath: fp,
            },
          ];
        }
      } catch {
        // continue
      }
    }
    return [];
  }

  // Determine root node for tree scope
  let rootRow = targetRow;
  if (opts.scope === "tree") {
    const visited = new Set<string>([rootRow.id]);
    while (rootRow.parentSessionId && byId.has(rootRow.parentSessionId) && !visited.has(rootRow.parentSessionId)) {
      rootRow = byId.get(rootRow.parentSessionId)!;
      visited.add(rootRow.id);
    }
  }

  const childrenByParent = new Map<string, Array<(typeof dbRows)[number]>>();
  for (const r of dbRows) {
    if (!r.parentSessionId) continue;
    const list = childrenByParent.get(r.parentSessionId) ?? [];
    list.push(r);
    childrenByParent.set(r.parentSessionId, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  }

  // Pre-index pi JSONL files only if a row lacks `piSessionFile`
  let piFilesByUuid: Map<string, string> | null = null;
  const resolveJsonlPath = (r: (typeof dbRows)[number]): string | null => {
    if (r.piSessionFile && fs.existsSync(/*turbopackIgnore: true*/ r.piSessionFile)) {
      return r.piSessionFile;
    }
    if (!r.piSessionId) return null;
    if (!piFilesByUuid) {
      piFilesByUuid = new Map();
      const files = findAllJsonlFiles(path.join(/*turbopackIgnore: true*/ piHome, "sessions"));
      for (const fp of files) {
        const m = /_([0-9a-f-]{16,})\.jsonl$/i.exec(fp);
        if (m?.[1]) piFilesByUuid.set(m[1].toLowerCase(), fp);
      }
    }
    return piFilesByUuid.get(r.piSessionId.toLowerCase()) ?? null;
  };

  const result: ResolvedSessionSource[] = [];
  const seen = new Set<string>();

  const walk = (row: (typeof dbRows)[number], depth: number) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    const role = (row.agentRole ?? "general").trim() || "general";
    result.push({
      sessionId: row.id,
      piSessionId: row.piSessionId ?? null,
      parentSessionId: row.parentSessionId ?? null,
      depth,
      name: row.name,
      cwd: row.cwd,
      designDomain: inferDomainFromRole(role, row.designDomain),
      agentRole: role,
      targetPage: row.targetPage ?? null,
      provider: row.provider ?? null,
      modelId: row.modelId ?? null,
      thinkingLevel: row.thinkingLevel ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      jsonlPath: resolveJsonlPath(row),
    });
    if (opts.scope === "tree") {
      for (const child of childrenByParent.get(row.id) ?? []) {
        walk(child, depth + 1);
      }
    }
  };

  walk(opts.scope === "tree" ? rootRow : targetRow, 0);
  return result;
}

// ============================================================================
// 5. Transcript Processor (Sanitize + Extract Media + Unified Timeline + Verdicts)
// ============================================================================

interface ExtractedMediaItem {
  path: string;
  label: string;
  mimeType: string;
  bytes: number;
  sha256: string;
  data: Buffer;
}

function extFromMime(mime: string): string {
  const m = mime.toLowerCase();
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  if (m.includes("gif")) return "gif";
  if (m.includes("svg")) return "svg";
  return "png";
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: unknown }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string" && t) parts.push(t);
    }
  }
  return parts.join("\n");
}

function parseJsonSafe(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") || trimmed.length > 262_144) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function extractVerdictFromToolOrLedger(
  keyName: string,
  obj: Record<string, unknown> | null,
  verdicts: AuditBundleManifest["verdicts"],
): string | null {
  if (!obj) return null;
  const rawVerdict =
    typeof obj.verdict === "string" && obj.verdict.trim()
      ? obj.verdict.trim()
      : typeof obj.ok === "boolean"
        ? obj.ok
          ? "pass"
          : "fail"
        : null;
  const k = keyName.toLowerCase();
  if (k.includes("pcb/dfm") || k === "eda_pcb_dfm_check") {
    if (rawVerdict) verdicts.pcb_dfm = rawVerdict;
  } else if (k.includes("pcb/simulate") || k === "eda_pcb_simulate") {
    if (rawVerdict) verdicts.pcb_sim = rawVerdict;
  } else if (k.includes("pcb/audit") || k === "eda_pcb_full_audit" || k.includes("pcb/drc")) {
    if (rawVerdict) verdicts.pcb_drc = rawVerdict;
  } else if (k.includes("sch/audit") || k === "eda_sch_audit") {
    if (rawVerdict) verdicts.sch_audit = rawVerdict;
  } else if (k.includes("eda/drc") || k === "eda_drc_check") {
    const errs =
      typeof obj.error_count === "number"
        ? obj.error_count
        : typeof obj.errors === "number"
          ? obj.errors
          : Array.isArray(obj.errors)
            ? obj.errors.length
            : null;
    if (errs !== null) verdicts.sch_drc = errs === 0 ? "pass" : `fail (${errs} errors)`;
    else if (rawVerdict) verdicts.sch_drc = rawVerdict;
  }
  return rawVerdict;
}

function processPiJsonlForBundle(opts: {
  rawText: string;
  session: ResolvedSessionSource;
  includeMedia: boolean;
  mediaMap: Map<string, ExtractedMediaItem>;
  verdicts: AuditBundleManifest["verdicts"];
}): {
  sanitizedJsonl: string;
  events: AuditTimelineEvent[];
  fallbackReplaySteps: AuditReplayStep[];
  initialPrompt: { session_id: string; role: string; ts: string; text: string } | null;
} {
  const lines = opts.rawText.split(/\r?\n/);
  const outLines: string[] = [];
  const events: AuditTimelineEvent[] = [];
  const fallbackReplaySteps: AuditReplayStep[] = [];
  let initialPrompt: { session_id: string; role: string; ts: string; text: string } | null = null;

  const pendingToolCalls = new Map<
    string,
    { toolName: string; args: Record<string, unknown>; ts: string }
  >();

  const extractContentImages = (content: unknown, labelPrefix: string): { cleaned: unknown; mediaRefs: string[] } => {
    const mediaRefs: string[] = [];
    if (!Array.isArray(content)) return { cleaned: sanitizeAuditValue(content), mediaRefs };
    const cleaned = content.map((block, idx) => {
      if (
        block &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "image" &&
        typeof (block as { data?: unknown }).data === "string" &&
        ((block as { data: string }).data.length > 256)
      ) {
        const b = block as { data: string; mimeType?: string };
        const mimeType = b.mimeType || "image/png";
        const buf = Buffer.from(b.data, "base64");
        const hash = sha256Hex(buf);
        const relPath = `media/${hash.slice(0, 16)}.${extFromMime(mimeType)}`;
        if (opts.includeMedia && !opts.mediaMap.has(relPath) && opts.mediaMap.size < 120) {
          opts.mediaMap.set(relPath, {
            path: relPath,
            label: `${labelPrefix} #${idx + 1}`,
            mimeType,
            bytes: buf.length,
            sha256: hash,
            data: buf,
          });
        }
        mediaRefs.push(relPath);
        return {
          type: "image_ref",
          path: relPath,
          mimeType,
          bytes: buf.length,
          sha256: hash,
        };
      }
      return sanitizeAuditValue(block);
    });
    return { cleaned, mediaRefs };
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = typeof obj.type === "string" ? obj.type : "";
    const rawTs = obj.timestamp;
    const tsMs =
      typeof rawTs === "number"
        ? rawTs
        : typeof rawTs === "string"
          ? Date.parse(rawTs) || opts.session.createdAt
          : opts.session.createdAt;
    const tsIso = new Date(tsMs).toISOString();

    if (entryType === "compaction") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      events.push({
        seq: 0,
        ts: tsIso,
        tsMs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "compaction",
        text: "上下文压缩（Compaction）",
      });
      continue;
    }

    if (entryType === "custom" || entryType === "custom_message") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      if (obj.customType === "eda.cot.circuit_breaker") {
        events.push({
          seq: 0,
          ts: tsIso,
          tsMs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "cot_circuit_breaker",
          isError: true,
          text:
            typeof obj.content === "string"
              ? obj.content.slice(0, 600)
              : "触发 32k CoT 思考熔断",
        });
      }
      continue;
    }

    if (entryType !== "message" || !obj.message || typeof obj.message !== "object") {
      outLines.push(JSON.stringify(sanitizeAuditValue(obj)));
      continue;
    }

    const msg = obj.message as Record<string, unknown>;
    const msgRole = typeof msg.role === "string" ? msg.role : "";
    const msgTs =
      typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : tsMs;
    const msgIso = new Date(msgTs).toISOString();

    const { cleaned: cleanedContent, mediaRefs } = extractContentImages(
      msg.content,
      `${opts.session.agentRole} · ${typeof msg.toolName === "string" ? msg.toolName : msgRole}`,
    );

    const sanitizedMsg: Record<string, unknown> = {
      ...(sanitizeAuditValue({ ...msg, content: undefined }) as Record<string, unknown>),
      content: cleanedContent,
    };
    outLines.push(JSON.stringify({ ...sanitizeAuditValue({ ...obj, message: undefined }) as Record<string, unknown>, message: sanitizedMsg }));

    if (msgRole === "custom" && msg.customType === "eda.cot.circuit_breaker") {
      events.push({
        seq: 0,
        ts: msgIso,
        tsMs: msgTs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "cot_circuit_breaker",
        isError: true,
        text: extractTextFromContent(cleanedContent).slice(0, 600) || "触发 32k CoT 思考熔断",
      });
      continue;
    }

    if (msgRole === "user") {
      const txt = extractTextFromContent(cleanedContent).trim();
      if (!initialPrompt && txt) {
        initialPrompt = {
          session_id: opts.session.sessionId,
          role: opts.session.agentRole,
          ts: msgIso,
          text: txt.slice(0, 4000),
        };
      }
      if (txt || mediaRefs.length > 0) {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "user",
          text: txt,
          ...(mediaRefs.length ? { mediaRefs } : {}),
        });
      }
      continue;
    }

    if (msgRole === "assistant") {
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
      const durationMs =
        typeof msg.durationMs === "number" && msg.durationMs > 0 ? msg.durationMs : undefined;
      const blocks = Array.isArray(cleanedContent) ? cleanedContent : [];
      const textParts: string[] = [];
      const thinkingParts: string[] = [];

      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        const blk = b as Record<string, unknown>;
        if (blk.type === "text" && typeof blk.text === "string" && blk.text.trim()) {
          textParts.push(blk.text);
        } else if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
          thinkingParts.push(blk.thinking);
        } else if (blk.type === "toolCall" && typeof blk.name === "string") {
          const callId = typeof blk.id === "string" ? blk.id : `${msgTs}_${blk.name}`;
          const argsObj =
            blk.arguments && typeof blk.arguments === "object" && !Array.isArray(blk.arguments)
              ? (blk.arguments as Record<string, unknown>)
              : {};
          pendingToolCalls.set(callId, {
            toolName: blk.name,
            args: argsObj,
            ts: msgIso,
          });
          events.push({
            seq: 0,
            ts: msgIso,
            tsMs: msgTs,
            sessionId: opts.session.sessionId,
            sessionName: opts.session.name,
            role: opts.session.agentRole,
            kind: "tool_call",
            toolName: blk.name,
            toolCallId: callId,
            argsPreview: JSON.stringify(argsObj, null, 2),
          });
        }
      }

      if (thinkingParts.length > 0) {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "thinking",
          text: thinkingParts.join("\n"),
        });
      }
      if (textParts.length > 0 || stopReason === "error" || stopReason === "aborted") {
        events.push({
          seq: 0,
          ts: msgIso,
          tsMs: msgTs,
          sessionId: opts.session.sessionId,
          sessionName: opts.session.name,
          role: opts.session.agentRole,
          kind: "assistant_text",
          isError: stopReason === "error" || stopReason === "aborted",
          durationMs,
          text:
            textParts.join("\n") ||
            (typeof msg.errorMessage === "string" ? msg.errorMessage : `stopReason: ${stopReason}`),
        });
      }
      continue;
    }

    if (msgRole === "toolResult") {
      const toolName =
        typeof msg.toolName === "string" && msg.toolName.trim() ? msg.toolName.trim() : "unknown";
      const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const txt = extractTextFromContent(cleanedContent);
      const parsedObj = parseJsonSafe(txt);
      const hardErr = msg.isError === true;
      const softErr = !hardErr && parsedObj?.ok === false;
      const verdict = extractVerdictFromToolOrLedger(toolName, parsedObj, opts.verdicts);

      events.push({
        seq: 0,
        ts: msgIso,
        tsMs: msgTs,
        sessionId: opts.session.sessionId,
        sessionName: opts.session.name,
        role: opts.session.agentRole,
        kind: "tool_result",
        toolName,
        toolCallId: callId,
        isError: hardErr || softErr,
        softError: softErr,
        resultPreview: txt,
        ...(mediaRefs.length ? { mediaRefs } : {}),
      });

      const paired = callId ? pendingToolCalls.get(callId) : undefined;
      if (paired) {
        pendingToolCalls.delete(callId!);
        const route = mapPiToolToReplayRoute(toolName, paired.args);
        if (route) {
          fallbackReplaySteps.push({
            step: 0,
            source: "pi_tool_call",
            ts: paired.ts,
            session_id: opts.session.sessionId,
            role: opts.session.agentRole,
            kind: route.kind,
            category: route.category,
            method: route.method,
            endpoint: route.endpoint,
            tool_name: toolName,
            body: paired.args,
            expected_ok: !(hardErr || softErr),
            expected_verdict: verdict,
            replayable: route.replayable,
            ...(route.skipReason ? { skip_reason: route.skipReason } : {}),
          });
        }
      }
    }
  }

  return {
    sanitizedJsonl: outLines.join("\n") + (outLines.length ? "\n" : ""),
    events,
    fallbackReplaySteps,
    initialPrompt,
  };
}

// ============================================================================
// 6. Workspace Engineering Artifact Collector
// ============================================================================

const WORKSPACE_ARTIFACT_LIMIT_BYTES = 25 * 1024 * 1024;
const WORKSPACE_MEDIA_LIMIT_BYTES = 35 * 1024 * 1024;
const WORKSPACE_DATASHEET_LIMIT_BYTES = 50 * 1024 * 1024;

function collectWorkspaceFiles(opts: {
  cwd: string;
  includeArtifacts: boolean;
  includeMedia: boolean;
  includeDatasheets: boolean;
  mediaMap: Map<string, ExtractedMediaItem>;
}): ZipInputEntry[] {
  if (!opts.cwd || opts.cwd === "(unknown)" || !fs.existsSync(/*turbopackIgnore: true*/ opts.cwd)) {
    return [];
  }
  const out: ZipInputEntry[] = [];
  let textBytes = 0;
  let mediaBytes = 0;
  let pdfBytes = 0;

  const addFileIfSafe = (absPath: string, zipRelPath: string, kind: "text" | "media" | "pdf") => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ absPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.size === 0) return;

    if (kind === "text") {
      if (stat.size > 4 * 1024 * 1024 || textBytes + stat.size > WORKSPACE_ARTIFACT_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        textBytes += buf.length;
        out.push({ path: zipRelPath, data: buf, mtime: stat.mtimeMs });
      } catch {
        // skip unreadable
      }
      return;
    }

    if (kind === "media") {
      if (!opts.includeMedia) return;
      if (stat.size > 8 * 1024 * 1024 || mediaBytes + stat.size > WORKSPACE_MEDIA_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        mediaBytes += buf.length;
        const hash = sha256Hex(buf);
        const ext = path.extname(absPath).slice(1).toLowerCase() || "png";
        if (!opts.mediaMap.has(zipRelPath)) {
          opts.mediaMap.set(zipRelPath, {
            path: zipRelPath,
            label: path.basename(absPath),
            mimeType: ext === "jpg" || ext === "jpeg" ? "image/jpeg" : `image/${ext}`,
            bytes: buf.length,
            sha256: hash,
            data: buf,
          });
        }
      } catch {
        // skip
      }
      return;
    }

    if (kind === "pdf") {
      if (!opts.includeDatasheets) return;
      if (stat.size > 15 * 1024 * 1024 || pdfBytes + stat.size > WORKSPACE_DATASHEET_LIMIT_BYTES) return;
      try {
        const buf = fs.readFileSync(/*turbopackIgnore: true*/ absPath);
        pdfBytes += buf.length;
        out.push({ path: zipRelPath, data: buf, mtime: stat.mtimeMs, store: true });
      } catch {
        // skip
      }
    }
  };

  if (opts.includeArtifacts) {
    addFileIfSafe(path.join(/*turbopackIgnore: true*/ opts.cwd, ".eda-project.json"), "workspace/.eda-project.json", "text");
  }

  const edaDir = path.join(/*turbopackIgnore: true*/ opts.cwd, ".eda-agent");
  if (!fs.existsSync(/*turbopackIgnore: true*/ edaDir)) return out;

  if (opts.includeArtifacts) {
    const topFiles = [
      "plan.yaml",
      "plan.md",
      "audit-report.md",
      "pcb-brief.yaml",
      "pcb-brief.md",
      "pcb-constraints.yaml",
    ];
    for (const f of topFiles) {
      addFileIfSafe(path.join(/*turbopackIgnore: true*/ edaDir, f), `workspace/.eda-agent/${f}`, "text");
    }

    const walkSubdir = (subRel: string, maxFiles: number, allowExtRe: RegExp) => {
      const root = path.join(/*turbopackIgnore: true*/ edaDir, subRel);
      if (!fs.existsSync(/*turbopackIgnore: true*/ root)) return;
      let count = 0;
      const walk = (dir: string, relPrefix: string) => {
        if (count >= maxFiles) return;
        let ents: fs.Dirent[];
        try {
          ents = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          if (count >= maxFiles) break;
          const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walk(full, rel);
          } else if (ent.isFile() && allowExtRe.test(ent.name)) {
            count += 1;
            addFileIfSafe(full, `workspace/.eda-agent/${subRel}/${rel}`, "text");
          }
        }
      };
      walk(root, "");
    };

    walkSubdir("modules", 120, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("evidence", 80, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("audits", 60, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("pcb-staged", 60, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("pcb-blocks", 80, /\.(?:ya?ml|md|json)$/i);
    walkSubdir("offload", 40, /\.(?:ya?ml|md|json|txt)$/i);
  }

  if (opts.includeMedia) {
    const mediaSubdirs = ["renders", "sch-sandbox", "custom-lib/inspect", "pcb-blocks", "pcb-staged"];
    let mediaFiles = 0;
    for (const sub of mediaSubdirs) {
      const root = path.join(/*turbopackIgnore: true*/ edaDir, sub);
      if (!fs.existsSync(/*turbopackIgnore: true*/ root)) continue;
      const walkMedia = (dir: string, relPrefix: string) => {
        if (mediaFiles >= 80) return;
        let ents: fs.Dirent[];
        try {
          ents = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          if (mediaFiles >= 80) break;
          const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walkMedia(full, rel);
          } else if (ent.isFile() && /\.(?:png|jpe?g|webp)$/i.test(ent.name)) {
            mediaFiles += 1;
            addFileIfSafe(full, `media/workspace/${sub}/${rel}`, "media");
          }
        }
      };
      walkMedia(root, "");
    }
  }

  if (opts.includeDatasheets) {
    const dsDir = path.join(/*turbopackIgnore: true*/ edaDir, "datasheets");
    if (fs.existsSync(/*turbopackIgnore: true*/ dsDir)) {
      try {
        for (const ent of fs.readdirSync(/*turbopackIgnore: true*/ dsDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name.toLowerCase().endsWith(".pdf")) {
            addFileIfSafe(
              path.join(/*turbopackIgnore: true*/ dsDir, ent.name),
              `workspace/.eda-agent/datasheets/${ent.name}`,
              "pdf",
            );
          }
        }
      } catch {
        // ignore
      }
    }
  }

  return out;
}

// ============================================================================
// 7. Markdown Summary & Final Bundle Assembly
// ============================================================================

export function renderAuditSummaryMarkdown(
  manifest: AuditBundleManifest,
  sessions: AuditBundleSessionNode[],
  replayPlan: AuditReplayPlan,
): string {
  const s = manifest.summary;
  const fmtPct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
  const fmtUsd = (v: number) => (v === 0 ? "$0.00" : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
  const lv = manifest.ledger_verification;
  const lines: string[] = [
    `# EDA-Pi 审计与复现报告 · ${manifest.project.name}`,
    "",
    `- **Bundle ID**: \`${manifest.bundle_id}\``,
    `- **导出范围**: \`${manifest.scope}\` · 工程域: \`${manifest.project.domain}\``,
    `- **导出时间**: ${manifest.exported_at}`,
    ...(manifest.environment.git_commit
      ? [`- **代码版本**: \`${manifest.environment.git_commit.slice(0, 12)}\`${manifest.environment.git_dirty ? " (dirty)" : ""} (${manifest.environment.git_branch ?? "HEAD"})`]
      : []),
    `- **实板操作哈希链**: ${
      !lv.present
        ? "未发现 Daemon 台账（历史会话已从 Pi 日志抽取重放步骤）"
        : lv.valid
          ? `✅ 校验通过（${lv.entry_count} 条记录，tail=\`${lv.tail_hash?.slice(0, 16)}\`）`
          : `❌ 校验异常（seq=${lv.broken_seq}: ${lv.error ?? "unknown"}）`
    }`,
    "",
    "## 核心指标",
    "| 指标 | 数值 |",
    "| --- | --- |",
    `| 会话数 / 推理轮次 | ${manifest.sessions_count} / ${s.assistantTurns} |`,
    `| Token 总消耗 / 缓存命中率 | ${s.totalTokens.toLocaleString("en-US")} / ${fmtPct(s.cacheHitRate)} |`,
    `| 工具总调用 / 综合成功率 | ${s.toolCalls} / ${fmtPct(s.toolSuccessRate)}（硬错 ${s.toolHardErrors} · 软败 ${s.toolSoftErrors}） |`,
    `| 异常 / 32k 熔断 / 压缩 | 报错 ${s.errorTurns} · 中断 ${s.abortedTurns} · 熔断 ${s.circuitBreakerCount} · 压缩 ${s.compactionCount} |`,
    `| API 等效费用 | ${fmtUsd(s.costTotal)} |`,
    `| 可重放操作步骤 | ${replayPlan.steps.length} 步（来源: \`${replayPlan.source}\`） |`,
    "",
  ];

  const verdictEntries = Object.entries(manifest.verdicts).filter(([, v]) => Boolean(v));
  if (verdictEntries.length > 0) {
    lines.push("## 门禁验证结论");
    for (const [k, v] of verdictEntries) {
      lines.push(`- **${k}**: \`${v}\``);
    }
    lines.push("");
  }

  lines.push("## 多 Agent 会话树");
  lines.push("| 会话 | 角色 | 模型 | 轮次 | Token | 工具成功率 | 归档文件 |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | --- |");
  for (const node of sessions) {
    const prefix = node.depth > 0 ? `${"  ".repeat(Math.min(3, node.depth))}↳ ` : "";
    lines.push(
      `| ${prefix}${node.name} | \`${node.agentRole}\` | \`${node.primaryModel}\` | ${node.turns} | ${node.totalTokens.toLocaleString("en-US")} | ${fmtPct(node.toolSuccessRate)} (${node.toolCalls}) | \`${node.archiveFile ?? "—"}\` |`,
    );
  }
  lines.push("");
  lines.push("## 离线校验与复现命令");
  lines.push("```bash");
  lines.push("bun run audit:bundle verify <bundle.zip>");
  lines.push("bun run audit:bundle inspect <bundle.zip>");
  lines.push("bun run audit:bundle diff <baseline.zip> <candidate.zip>");
  lines.push("bun run audit:bundle replay <bundle.zip> --dry-run");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

function assembleAuditBundle(opts: {
  scope: "session_single" | "session_tree" | "project";
  sessions: ResolvedSessionSource[];
  db?: PinionDb | null;
  piHomeDir?: string;
  format: AuditExportFormat;
  includeArtifacts: boolean;
  includeMedia: boolean;
  includeDatasheets: boolean;
}): BuiltAuditExport {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const now = new Date();
  const exportedAt = now.toISOString();
  const bundleId = `aud_${now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}_${crypto
    .randomBytes(4)
    .toString("hex")}`;

  const primaryCwd =
    opts.sessions.find((s) => s.cwd && s.cwd !== "(unknown)")?.cwd ?? "(unknown)";
  const projectName = resolveProjectNameFromCwd(primaryCwd);
  const projectKey = normPathKey(primaryCwd);

  const mediaMap = new Map<string, ExtractedMediaItem>();
  const verdicts: AuditBundleManifest["verdicts"] = {};
  const sessionNodes: AuditBundleSessionNode[] = [];
  const allEvents: AuditTimelineEvent[] = [];
  const allFallbackSteps: AuditReplayStep[] = [];
  const initialPrompts: AuditReproCase["initial_prompts"] = [];
  const sessionZipEntries: ZipInputEntry[] = [];

  let sumTurns = 0;
  let sumFresh = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumOut = 0;
  let sumTotalTokens = 0;
  let sumCost = 0;
  let sumDurationMs = 0;
  let sumToolCalls = 0;
  let sumHardErr = 0;
  let sumSoftErr = 0;
  let sumBreakers = 0;
  let sumCompactions = 0;
  let sumAborted = 0;
  let sumErrorTurns = 0;

  let minStartedAt = Number.POSITIVE_INFINITY;
  let maxUpdatedAt = 0;
  const sessionIdSet = new Set<string>();
  const domainsSeen = new Set<AuditDomain>();
  const rolesSeen = new Set<string>();
  const modelsSeen = new Set<string>();
  const targetPages = new Set<string>();

  for (let idx = 0; idx < opts.sessions.length; idx++) {
    const src = opts.sessions[idx]!;
    sessionIdSet.add(src.sessionId);
    if (src.piSessionId) sessionIdSet.add(src.piSessionId);
    domainsSeen.add(src.designDomain);
    rolesSeen.add(src.agentRole);
    if (src.targetPage) targetPages.add(src.targetPage);

    let archiveFile: string | null = null;
    let turns = 0;
    let abortedTurns = 0;
    let errorTurns = 0;
    let circuitBreakerCount = 0;
    let compactionCount = 0;
    let durationMs = 0;
    let freshIn = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let outTok = 0;
    let totalTokens = 0;
    let costTotal = 0;
    let toolCalls = 0;
    let toolHardErrors = 0;
    let toolSoftErrors = 0;
    let primaryModel =
      src.provider && src.modelId
        ? `${src.provider}/${src.modelId}`
        : src.modelId || src.provider || "—";
    let startedAt = src.createdAt;
    let updatedAt = src.updatedAt;

    if (src.jsonlPath && fs.existsSync(/*turbopackIgnore: true*/ src.jsonlPath)) {
      try {
        const stat = fs.statSync(/*turbopackIgnore: true*/ src.jsonlPath);
        const raw = fs.readFileSync(/*turbopackIgnore: true*/ src.jsonlPath, "utf8");
        const metrics = parseSessionJsonlText(raw, {
          filePath: src.jsonlPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
        turns = metrics.assistantTurns;
        abortedTurns = metrics.abortedTurns;
        errorTurns = metrics.errorTurns;
        circuitBreakerCount = metrics.circuitBreakerCount;
        compactionCount = metrics.compactionCount;
        durationMs = metrics.durationMs;
        freshIn = metrics.freshInputTokens;
        cacheRead = metrics.cacheReadTokens;
        cacheWrite = metrics.cacheWriteTokens;
        outTok = metrics.outputTokens;
        totalTokens = metrics.totalTokens;
        costTotal = metrics.costTotal;
        startedAt = Math.min(startedAt || metrics.startedAt, metrics.startedAt);
        updatedAt = Math.max(updatedAt || 0, metrics.updatedAt);

        for (const t of Object.values(metrics.tools)) {
          toolCalls += t.calls;
          toolHardErrors += t.hardErrors;
          toolSoftErrors += t.softErrors;
        }

        let bestTok = -1;
        for (const [mKey, m] of Object.entries(metrics.models)) {
          modelsSeen.add(mKey);
          if (m.totalTokens > bestTok) {
            bestTok = m.totalTokens;
            primaryModel = mKey;
          }
        }

        const processed = processPiJsonlForBundle({
          rawText: raw,
          session: src,
          includeMedia: opts.includeMedia,
          mediaMap,
          verdicts,
        });
        archiveFile = `sessions/${String(idx + 1).padStart(2, "0")}-${safeSlug(src.agentRole, 20)}-${safeSlug(src.sessionId, 24)}.jsonl`;
        sessionZipEntries.push({
          path: archiveFile,
          data: processed.sanitizedJsonl,
          mtime: stat.mtimeMs,
        });
        allEvents.push(...processed.events);
        allFallbackSteps.push(...processed.fallbackReplaySteps);
        if (processed.initialPrompt) {
          initialPrompts.push(processed.initialPrompt);
        }
      } catch {
        // tolerate unreadable transcript cleanly
      }
    }

    if (primaryModel && primaryModel !== "—") modelsSeen.add(primaryModel);
    if (startedAt > 0 && startedAt < minStartedAt) minStartedAt = startedAt;
    if (updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;

    sumTurns += turns;
    sumFresh += freshIn;
    sumCacheRead += cacheRead;
    sumCacheWrite += cacheWrite;
    sumOut += outTok;
    sumTotalTokens += totalTokens;
    sumCost += costTotal;
    sumDurationMs += durationMs;
    sumToolCalls += toolCalls;
    sumHardErr += toolHardErrors;
    sumSoftErr += toolSoftErrors;
    sumBreakers += circuitBreakerCount;
    sumCompactions += compactionCount;
    sumAborted += abortedTurns;
    sumErrorTurns += errorTurns;

    sessionNodes.push({
      sessionId: src.sessionId,
      piSessionId: src.piSessionId,
      parentSessionId: src.parentSessionId,
      depth: src.depth,
      name: src.name,
      cwd: src.cwd,
      designDomain: src.designDomain,
      agentRole: src.agentRole,
      targetPage: src.targetPage,
      primaryModel,
      thinkingLevel: src.thinkingLevel,
      startedAt,
      updatedAt,
      turns,
      abortedTurns,
      errorTurns,
      circuitBreakerCount,
      compactionCount,
      durationMs,
      totalTokens,
      cacheHitRate: computeCacheHitRate(freshIn, cacheRead, cacheWrite),
      costTotal,
      toolCalls,
      toolHardErrors,
      toolSoftErrors,
      toolSuccessRate: computeRate(toolCalls - toolHardErrors - toolSoftErrors, toolCalls),
      archiveFile,
    });
  }

  // Read & verify daemon hash-chained ops-ledger.jsonl (if present in workspace)
  let ledgerVerification: OpsLedgerVerification = {
    present: false,
    valid: true,
    entry_count: 0,
    head_hash: null,
    tail_hash: null,
  };
  let rawLedgerText: string | null = null;
  let scopedLedgerEntries: OpsLedgerEntry[] = [];

  if (primaryCwd !== "(unknown)") {
    const ledgerPath = path.join(
      /*turbopackIgnore: true*/ primaryCwd,
      ".eda-agent",
      "history",
      "ops-ledger.jsonl",
    );
    if (fs.existsSync(/*turbopackIgnore: true*/ ledgerPath)) {
      try {
        rawLedgerText = fs.readFileSync(/*turbopackIgnore: true*/ ledgerPath, "utf8");
        const verified = verifyOpsLedgerText(rawLedgerText);
        ledgerVerification = verified.verification;

        scopedLedgerEntries =
          opts.scope === "project"
            ? verified.entries
            : verified.entries.filter((e) => {
                if (e.session_id && sessionIdSet.has(e.session_id)) return true;
                const eMs = Date.parse(e.ts);
                if (
                  !e.session_id &&
                  Number.isFinite(eMs) &&
                  minStartedAt < Number.POSITIVE_INFINITY &&
                  eMs >= minStartedAt - 10_000 &&
                  eMs <= maxUpdatedAt + 10_000
                ) {
                  return true;
                }
                return false;
              });

        for (const e of scopedLedgerEntries) {
          extractVerdictFromToolOrLedger(e.endpoint, e.response_summary, verdicts);
          const eMs = Date.parse(e.ts) || Date.now();
          allEvents.push({
            seq: 0,
            ts: e.ts,
            tsMs: eMs,
            sessionId: e.session_id,
            role: e.role || "daemon",
            kind: "daemon_op",
            method: e.method,
            endpoint: e.endpoint,
            category: e.category,
            mutating: e.mutating,
            isError: !e.ok || e.status >= 400,
            status: e.status,
            durationMs: e.duration_ms,
            argsPreview: JSON.stringify(e.request, null, 2),
            resultPreview: JSON.stringify(e.response_summary, null, 2),
            ledgerSeq: e.seq,
            ledgerEntryHash: e.entry_hash,
          });
        }
      } catch (err) {
        ledgerVerification = {
          present: true,
          valid: false,
          entry_count: 0,
          head_hash: null,
          tail_hash: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  // Sort unified timeline chronologically and assign contiguous 1-based seq
  allEvents.sort((a, b) => a.tsMs - b.tsMs);
  for (let i = 0; i < allEvents.length; i++) {
    allEvents[i]!.seq = i + 1;
  }

  // Build deterministic replay plan (prefer daemon ground-truth ledger, fall back to Pi tool calls)
  const daemonReplaySteps: AuditReplayStep[] = scopedLedgerEntries
    .filter((e) => e.mutating || e.category.endsWith("_verify"))
    .map((e) => {
      const m = e.method.toUpperCase();
      const method: AuditReplayStep["method"] =
        m === "PATCH" || m === "DELETE" || m === "GET" ? m : "POST";
      const hasOmittedBlob = JSON.stringify(e.request ?? {}).includes('"__omitted_blob":true');
      return {
        step: 0,
        source: "daemon_ledger",
        ts: e.ts,
        session_id: e.session_id,
        role: e.role || "general",
        ...(e.module_id ? { module_id: e.module_id } : {}),
        kind: e.mutating ? "mutate" : "verify_gate",
        category: e.category,
        method,
        endpoint: e.endpoint,
        body: e.request,
        expected_status: e.status,
        expected_ok: e.ok,
        expected_verdict:
          typeof e.response_summary?.verdict === "string" ? e.response_summary.verdict : null,
        ledger_seq: e.seq,
        ledger_entry_hash: e.entry_hash,
        replayable: !hasOmittedBlob,
        ...(hasOmittedBlob ? { skip_reason: "request contained omitted large binary blob" } : {}),
      };
    });

  const replaySource: AuditReplayPlan["source"] =
    daemonReplaySteps.length > 0 ? "daemon_ledger" : "pi_transcript_fallback";
  const replaySteps = (daemonReplaySteps.length > 0 ? daemonReplaySteps : allFallbackSteps).map(
    (st, i) => ({ ...st, step: i + 1 }),
  );
  const replayPlan: AuditReplayPlan = {
    schema: REPLAY_PLAN_SCHEMA,
    source: replaySource,
    project_cwd: primaryCwd,
    generated_at: exportedAt,
    steps: replaySteps,
  };

  // Resolve aggregate domain
  const hasSch = domainsSeen.has("sch");
  const hasPcb = domainsSeen.has("pcb");
  const aggDomain: AuditBundleManifest["project"]["domain"] =
    hasSch && hasPcb ? "mixed" : hasPcb ? "pcb" : hasSch ? "sch" : "unknown";

  const promptHashes = resolvePromptHashes(piHome);
  const gitMeta = readGitMetadata();
  const redactedSettings = readRedactedRoleAndCotSettings(opts.db);

  const totalToolErr = sumHardErr + sumSoftErr;
  const cacheHitRate = computeCacheHitRate(sumFresh, sumCacheRead, sumCacheWrite);
  const toolSuccessRate = computeRate(sumToolCalls - totalToolErr, sumToolCalls);

  const reproCase: AuditReproCase = {
    schema: REPRO_CASE_SCHEMA,
    case_id: `case_${safeSlug(projectName, 24)}_${bundleId.slice(-8)}`,
    project_name: projectName,
    domain: aggDomain,
    initial_prompts: initialPrompts.slice(0, 12),
    target_pages: [...targetPages].sort(),
    roles_used: [...rolesSeen].sort(),
    models_used: [...modelsSeen].sort(),
    prompt_hashes: promptHashes,
    baseline_kpis: {
      sessions: sessionNodes.length,
      turns: sumTurns,
      total_tokens: sumTotalTokens,
      cache_hit_rate: cacheHitRate,
      cost_total: sumCost,
      duration_ms: sumDurationMs,
      tool_calls: sumToolCalls,
      tool_errors: totalToolErr,
      tool_success_rate: toolSuccessRate,
      circuit_breakers: sumBreakers,
      aborted_turns: sumAborted,
      error_turns: sumErrorTurns,
    },
    baseline_verdicts: Object.fromEntries(
      Object.entries(verdicts).filter(([, v]) => typeof v === "string" && v.length > 0),
    ) as Record<string, string>,
  };

  // Collect workspace engineering files & media
  const workspaceEntries = collectWorkspaceFiles({
    cwd: primaryCwd,
    includeArtifacts: opts.includeArtifacts,
    includeMedia: opts.includeMedia,
    includeDatasheets: opts.includeDatasheets,
    mediaMap,
  });

  // Assemble manifest skeleton (files array populated once all payload files are finalized)
  const manifest: AuditBundleManifest = {
    schema: AUDIT_BUNDLE_SCHEMA,
    bundle_id: bundleId,
    exported_at: exportedAt,
    scope: opts.scope,
    project: {
      name: projectName,
      key: projectKey,
      cwd: primaryCwd,
      domain: aggDomain,
    },
    environment: {
      platform: `${process.platform}/${process.arch}`,
      node_version: process.version,
      pinion_version: readPinionVersion(),
      ...gitMeta,
      prompt_hashes: promptHashes,
      ...redactedSettings,
    },
    sessions_count: sessionNodes.length,
    timeline_events_count: allEvents.length,
    replay_steps_count: replaySteps.length,
    summary: {
      assistantTurns: sumTurns,
      freshInputTokens: sumFresh,
      cacheReadTokens: sumCacheRead,
      cacheWriteTokens: sumCacheWrite,
      outputTokens: sumOut,
      totalTokens: sumTotalTokens,
      cacheHitRate,
      costTotal: sumCost,
      durationMs: sumDurationMs,
      toolCalls: sumToolCalls,
      toolHardErrors: sumHardErr,
      toolSoftErrors: sumSoftErr,
      toolSuccessRate,
      circuitBreakerCount: sumBreakers,
      compactionCount: sumCompactions,
      abortedTurns: sumAborted,
      errorTurns: sumErrorTurns,
    },
    verdicts,
    ledger_verification: ledgerVerification,
    files: [],
  };

  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const slug = safeSlug(projectName || opts.sessions[0]?.name || "session", 32);

  // Standalone JSON export (fast, lightweight)
  if (opts.format === "json") {
    const jsonPayload = {
      manifest,
      sessions: sessionNodes,
      replay_plan: replayPlan,
      repro_case: reproCase,
      timeline: allEvents,
    };
    return {
      format: "json",
      fileName: `eda-audit-${slug}-${stamp}.json`,
      contentType: "application/json; charset=utf-8",
      body: Buffer.from(JSON.stringify(jsonPayload, null, 2), "utf8"),
      manifest,
      replayPlan,
      reproCase,
    };
  }

  // Build media preview descriptors (for standalone HTML embed inline data URIs up to 24 small renders)
  const mediaList = [...mediaMap.values()];
  const mediaPreviewsForHtml = mediaList.slice(0, 48).map((m, i) => ({
    path: m.path,
    label: m.label,
    bytes: m.bytes,
    sha256: m.sha256,
    ...(opts.format === "html" && i < 24 && m.bytes <= 1_200_000
      ? { dataUri: `data:${m.mimeType};base64,${m.data.toString("base64")}` }
      : {}),
  }));

  const htmlString = renderAuditReportHtml({
    manifest,
    sessions: sessionNodes,
    timeline: allEvents,
    replayPlan,
    reproCase,
    mediaPreviews: mediaPreviewsForHtml,
  });

  if (opts.format === "html") {
    return {
      format: "html",
      fileName: `eda-audit-report-${slug}-${stamp}.html`,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from(htmlString, "utf8"),
      manifest,
      replayPlan,
      reproCase,
    };
  }

  // Build full tamper-evident `.zip` Audit & Repro Bundle
  const payloadEntries: ZipInputEntry[] = [
    { path: "audit-report.html", data: htmlString, mtime: now },
    {
      path: "summary.md",
      data: renderAuditSummaryMarkdown(manifest, sessionNodes, replayPlan),
      mtime: now,
    },
    {
      path: "timeline.jsonl",
      data: allEvents.map((e) => JSON.stringify(e)).join("\n") + (allEvents.length ? "\n" : ""),
      mtime: now,
    },
    {
      path: "operations/replay-plan.json",
      data: JSON.stringify(replayPlan, null, 2),
      mtime: now,
    },
    {
      path: "repro/repro-case.json",
      data: JSON.stringify(reproCase, null, 2),
      mtime: now,
    },
    {
      path: "sessions/tree.json",
      data: JSON.stringify(sessionNodes, null, 2),
      mtime: now,
    },
    ...sessionZipEntries,
    ...workspaceEntries,
  ];

  if (rawLedgerText !== null) {
    payloadEntries.push({
      path: "operations/ops-ledger.jsonl",
      data: rawLedgerText,
      mtime: now,
    });
  }

  for (const m of mediaList) {
    payloadEntries.push({
      path: m.path,
      data: m.data,
      mtime: now,
      store: true,
    });
  }

  // Deduplicate paths deterministically & sort
  const byPath = new Map<string, ZipInputEntry>();
  for (const ent of payloadEntries) {
    if (!byPath.has(ent.path)) byPath.set(ent.path, ent);
  }
  const sortedEntries = [...byPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  // Hash every payload file for manifest.files + SHA256SUMS.txt
  const checksumLines: string[] = [];
  manifest.files = sortedEntries.map((ent) => {
    const buf =
      typeof ent.data === "string"
        ? Buffer.from(ent.data, "utf8")
        : Buffer.isBuffer(ent.data)
          ? ent.data
          : Buffer.from(ent.data);
    const hash = sha256Hex(buf);
    checksumLines.push(`${hash}  ${ent.path}`);
    return { path: ent.path, bytes: buf.length, sha256: hash };
  });

  const manifestStr = JSON.stringify(manifest, null, 2);
  const manifestBuf = Buffer.from(manifestStr, "utf8");
  checksumLines.unshift(`${sha256Hex(manifestBuf)}  manifest.json`);

  const finalEntries: ZipInputEntry[] = [
    { path: "manifest.json", data: manifestBuf, mtime: now },
    { path: "SHA256SUMS.txt", data: `${checksumLines.join("\n")}\n`, mtime: now },
    ...sortedEntries,
  ];

  const zipBuf = buildZip(finalEntries);
  return {
    format: "zip",
    fileName: `eda-audit-bundle-${slug}-${stamp}.zip`,
    contentType: "application/zip",
    body: zipBuf,
    manifest,
    replayPlan,
    reproCase,
  };
}

// ============================================================================
// 8. Public Entry Points (Session / Tree Export & Project Export)
// ============================================================================

export function buildSessionAuditBundle(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  sessionId: string;
  scope?: AuditExportScope;
  format?: AuditExportFormat;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
}): BuiltAuditExport {
  const scope = opts.scope ?? "tree";
  const sessions = collectSessionTree({
    db: opts.db,
    piHomeDir: opts.piHomeDir,
    sessionId: opts.sessionId,
    scope,
  });
  if (sessions.length === 0) {
    throw new Error(`Session not found for audit export: ${opts.sessionId}`);
  }
  return assembleAuditBundle({
    scope: scope === "tree" ? "session_tree" : "session_single",
    sessions,
    db: opts.db,
    piHomeDir: opts.piHomeDir,
    format: opts.format ?? "zip",
    includeArtifacts: opts.includeArtifacts !== false,
    includeMedia: opts.includeMedia !== false,
    includeDatasheets: opts.includeDatasheets === true,
  });
}

export function buildProjectAuditBundle(opts: {
  db?: PinionDb | null;
  piHomeDir?: string;
  projectKey?: string;
  domain?: AuditDomainFilter;
  range?: AuditTimeRange;
  format?: AuditExportFormat;
  includeArtifacts?: boolean;
  includeMedia?: boolean;
  includeDatasheets?: boolean;
  nowMs?: number;
}): BuiltAuditExport {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const dbRows = opts.db ? opts.db.select().from(sessionsTable).all() : [];
  const cutoff = rangeCutoffMs(opts.range ?? "all", opts.nowMs ?? Date.now());
  const domainFilter = opts.domain ?? "all";
  const targetProjKey = (opts.projectKey ?? "").trim().toLowerCase();

  // Map all JSONL files under piHome/sessions + SQLite sessions
  const dbByFile = new Map<string, (typeof dbRows)[number]>();
  const dbByPiId = new Map<string, (typeof dbRows)[number]>();
  for (const r of dbRows) {
    if (r.piSessionFile) dbByFile.set(normPathKey(r.piSessionFile), r);
    if (r.piSessionId) dbByPiId.set(r.piSessionId, r);
  }

  const fileMap = new Map<string, string>();
  for (const fp of findAllJsonlFiles(path.join(/*turbopackIgnore: true*/ piHome, "sessions"))) {
    fileMap.set(normPathKey(fp), fp);
  }
  for (const r of dbRows) {
    if (r.piSessionFile && fs.existsSync(/*turbopackIgnore: true*/ r.piSessionFile)) {
      fileMap.set(normPathKey(r.piSessionFile), r.piSessionFile);
    }
  }

  const resolved: ResolvedSessionSource[] = [];
  for (const [fKey, fp] of fileMap.entries()) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ fp);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0) continue;
    let rec;
    try {
      rec = parseSessionJsonlText(fs.readFileSync(/*turbopackIgnore: true*/ fp, "utf8"), {
        filePath: fp,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    } catch {
      continue;
    }
    if (rec.assistantTurns === 0 && Object.keys(rec.tools).length === 0) continue;

    const dbMeta = dbByFile.get(fKey) ?? (rec.piSessionId ? dbByPiId.get(rec.piSessionId) : undefined);
    const cwd = (dbMeta?.cwd || rec.cwdFromLog || "").trim() || "(unknown)";
    const projKey = normPathKey(cwd);
    if (targetProjKey && projKey !== targetProjKey) continue;

    const updatedAt = Math.max(dbMeta?.updatedAt ?? 0, rec.updatedAt);
    if (cutoff !== null && updatedAt < cutoff) continue;

    const inferred = inferRoleAndDomainFromTools(
      dbMeta?.agentRole ?? null,
      dbMeta?.designDomain ?? null,
      rec.tools,
    );
    const role = inferred.role;
    const dom = inferred.domain;
    if (domainFilter !== "all" && dom !== domainFilter) continue;

    resolved.push({
      sessionId: dbMeta?.id || rec.piSessionId || fKey,
      piSessionId: rec.piSessionId ?? dbMeta?.piSessionId ?? null,
      parentSessionId: dbMeta?.parentSessionId ?? null,
      depth: dbMeta?.parentSessionId ? 1 : 0,
      name: dbMeta?.name || rec.sessionNameFromLog || path.basename(fp, ".jsonl"),
      cwd,
      designDomain: dom,
      agentRole: role,
      targetPage: dbMeta?.targetPage ?? null,
      provider: dbMeta?.provider ?? null,
      modelId: dbMeta?.modelId ?? null,
      thinkingLevel: dbMeta?.thinkingLevel ?? null,
      createdAt: dbMeta?.createdAt ? Math.min(dbMeta.createdAt, rec.startedAt) : rec.startedAt,
      updatedAt,
      jsonlPath: fp,
    });
  }

  resolved.sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name));
  if (resolved.length === 0) {
    throw new Error("No matching sessions found for project audit export");
  }

  return assembleAuditBundle({
    scope: "project",
    sessions: resolved,
    db: opts.db,
    piHomeDir: piHome,
    format: opts.format ?? "zip",
    includeArtifacts: opts.includeArtifacts !== false,
    includeMedia: opts.includeMedia !== false,
    includeDatasheets: opts.includeDatasheets === true,
  });
}
