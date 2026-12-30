import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ---------------------------------------------------------------------------
// Shared Constants & Wire/Config Contracts (aligned with Pinion UI Track 2)
// ---------------------------------------------------------------------------

export const COT_PLAN_TAG = "cot_plan";
export const COT_PLAN_CLOSED_RE = /<cot_plan>([\s\S]*?)<\/cot_plan>/gi;
export const COT_PLAN_STREAM_RE = /<cot_plan>([\s\S]*?)(?:<\/cot_plan>|$)/gi;
export const COT_CIRCUIT_BREAKER_CUSTOM_TYPE = "eda.cot.circuit_breaker";

export const AGENT_COT_CONFIG_FILENAME = "agent-cot-config.json";
export const COT_PREFILL_CACHE_FILENAME = "cot-prefill-cache.json";

export const DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS = 32768;
export const DEFAULT_STALL_TIMEOUT_MS = 90_000;
export const DEFAULT_HARD_TIMEOUT_MS = 360_000;
export const DEFAULT_SOFT_WARN_TOKENS = 16_000;
export const DEFAULT_MAX_AUTO_RECOVER = 2;
export const PREFILL_CACHE_TTL_MS = 7 * 86_400 * 1000;

export type CotInjectionMode = "off" | "gated" | "always" | "prefill";

export interface AgentCotConfigFile {
  version: 1;
  circuitBreakerEnabled: boolean;
  circuitBreakerMaxTokens?: number;
  stallTimeoutMs?: number;
  hardTimeoutMs?: number;
  roles: Partial<Record<string, CotInjectionMode>>;
  updatedAt: number;
}

export interface CotPrefillProbeEntry {
  key: string;
  provider: string;
  api: string;
  modelId: string;
  thinkingEnabled: boolean;
  status: "supported_reasoning" | "supported_text" | "unsupported";
  reason?: string;
  probedAt: number;
  expiresAt: number;
}

export interface CotPrefillCacheFile {
  version: 1;
  entries: Record<string, CotPrefillProbeEntry>;
}

export type CotTriggerState =
  | "CIRCUIT_BREAKER_32K"
  | "STALL_TIMEOUT"
  | "REWORK_GATED"
  | "SOFT_WARN_16K"
  | "NORMAL_ACTIVE";

export interface ScriptActiveTelemetry {
  blockLabel: string;
  blockId: number;
  totalBlocks: number;
  partCount: number;
  refsPreview: string;
  phase: string;
  issueCount: number;
  issuesSummary: string;
  attemptCount: number;
  scopeKey: string;
  lastSandboxClean?: boolean;
  hasReworkSignal: boolean;
}

export interface CotTelemetry {
  role: string;
  roleLabel: string;
  taskLabel?: string;
  blockLabel?: string;
  partCount?: number;
  refsPreview?: string;
  phase?: string;
  issueCount?: number;
  issuesSummary?: string;
  attemptCount?: number;
  prevCotTokens?: number;
  prevElapsedSec?: number;
  recoverAttempt?: number;
  maxRecover?: number;
  stallSec?: number;
  scopeKey?: string;
  moduleId?: string;
  pageName?: string;
  unroutedCount?: number;
  drcCount?: number;
  routingHints?: string;
  pendingParts?: string;
  activeSubsessions?: string;
  pendingTasks?: string;
  // Live scenario telemetry signals extracted automatically from tool receipts
  lastToolName?: string;
  blockedBySandbox?: boolean;
  sheetUninitialized?: boolean;
  intraBlockCollisions?: number;
  previewRouteFailCount?: number;
  microJudgeDefects?: string;
  layerCount?: number;
  nonGndUnroutedCount?: number;
  gndUnroutedCount?: number;
  zeroLengthCount?: number;
  zeroLengthNets?: string;
  failedRouteNets?: string;
  verifyStatus?: string;
  auditHardBlockerCount?: number;
  packConflictCount?: number;
}

export type CotDynamicScenario =
  | "script:cross_block_missing"
  | "script:sheet_uninitialized"
  | "script:verify"
  | "script:review_electrical"
  | "script:sandbox_issues"
  | "script:sandbox_clean"
  | "pcb_layout:preview_stopped_2x"
  | "pcb_layout:preview_failed_1x"
  | "pcb_layout:hard_collision"
  | "pcb_layout:micro_judge_warn"
  | "pcb_layout:clean_ready"
  | "pcb_review:dfm_or_sim_failed"
  | "pcb_review:drc_violations"
  | "pcb_review:staged_review"
  | "selection:verify_failed"
  | "selection:parts_ready"
  | "selection:datasheet_ready"
  | "library:gate_blocked"
  | "library:footprint_search"
  | "library:built_review"
  | "audit:hard_blockers"
  | "audit:zero_hard_blockers"
  | "audit:handoff_brief"
  | "orchestrator:subsession_callback"
  | "orchestrator:planning"
  | "pcb_floorplan:two_layer_gnd_only"
  | "pcb_floorplan:zero_length_ratlines"
  | "pcb_floorplan:route_nopath"
  | "pcb_floorplan:pack_conflict"
  | "pcb_floorplan:block_dispatch"
  | "default";

export interface CotTailAnchor {
  state: CotTriggerState;
  sys: string;
  assistant: string;
  user: string;
}

export interface CotModelLike {
  id: string;
  api: string;
  provider: string;
  baseUrl?: string;
  reasoning?: boolean;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
}

export interface EffectiveCotConfig {
  mode: CotInjectionMode;
  circuitBreakerEnabled: boolean;
  circuitBreakerMaxTokens: number;
  stallTimeoutMs: number;
  hardTimeoutMs: number;
}

export interface RegisterCotGuardOptions {
  role: string;
  taskId?: string;
  moduleId?: string;
  pageName?: string;
  piHomeDir?: string;
  hardTimeoutOverrideMs?: number;
  rerunDelayMs?: number;
  maxAutoRecover?: number;
  softWarnTokens?: number;
  now?: () => number;
  probeFetcher?: typeof globalThis.fetch;
  getScriptTelemetry?: () => ScriptActiveTelemetry | undefined;
}

const VALID_MODES = new Set<CotInjectionMode>(["off", "gated", "always", "prefill"]);
const GATED_DEFAULT_ROLES = new Set<string>(["script", "library", "pcb_layout", "pcb_review", "pcb_silkscreen"]);

const ROLE_LABELS: Record<string, string> = {
  script: "SCH 脚本施工",
  library: "器件封装建库",
  pcb_layout: "PCB 局部布局",
  pcb_review: "PCB 纯终审签收",
  pcb_silkscreen: "PCB 丝印与板面美工",
  selection: "物料选型",
  audit: "原理图终审",
  orchestrator: "总控编排",
  pcb_floorplan: "PCB 编排与布线施工",
  pcb_handoff: "PCB 交接核验",
  general: "通用 EDA 施工",
};

export const WRITE_OR_VERIFY_TOOLS = new Set<string>([
  "eda_sch_place",
  "eda_sch_connect",
  "eda_sch_edit",
  "eda_sch_tidy",
  "eda_sch_audit",
  "eda_drc_check",
  "eda_lib_build_device",
  "eda_lib_complete_module",
  "eda_pcb_block_build",
  "eda_pcb_route",
  "eda_pcb_review",
  "eda_pcb_patch",
  "eda_pcb_dfm_check",
  "eda_pcb_simulate",
  "eda_pcb_tool_run",
  "eda_pcb_trial_edit",
  "eda_pcb_voxel_plan",
  "eda_pcb_inspect_selection",
]);

export const PCB_REWORK_TOOLS = new Set<string>([
  "eda_pcb_block_build",
  "eda_pcb_route",
  "eda_pcb_review",
  "eda_pcb_patch",
  "eda_pcb_dfm_check",
  "eda_pcb_simulate",
  "eda_pcb_tool_run",
  "eda_pcb_trial_edit",
  "eda_pcb_voxel_plan",
  "eda_pcb_inspect_selection",
]);

// ---------------------------------------------------------------------------
// Path Resolution & Config / Cache Persistence
// ---------------------------------------------------------------------------

/** Mirrors `index.ts` `resolveToolsConfigPath()` directory resolution so CoT config & prefill cache
 *  always live alongside `tools-config.json` in `pi-home`. */
export function resolvePiHomeDir(): string | null {
  const piHome = process.env.PI_CODING_AGENT_DIR?.trim();
  if (piHome) return piHome;
  const explicitTools = process.env.EDA_TOOLS_CONFIG_PATH?.trim();
  if (explicitTools) return path.dirname(explicitTools);
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(dir, "..", "..", "..");
  } catch {
    return null;
  }
}

export function defaultCotModeForRole(role: string): CotInjectionMode {
  return GATED_DEFAULT_ROLES.has(role.trim().toLowerCase()) ? "gated" : "off";
}

export function getRoleLabel(role: string): string {
  const key = role.trim().toLowerCase();
  return ROLE_LABELS[key] ?? "通用 EDA 施工";
}

function positiveFinite(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

export function readAgentCotConfig(piHomeDir?: string | null): AgentCotConfigFile {
  const fallback: AgentCotConfigFile = {
    version: 1,
    circuitBreakerEnabled: true,
    circuitBreakerMaxTokens: DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
    roles: {},
    updatedAt: 0,
  };
  const dir = (piHomeDir ?? resolvePiHomeDir())?.trim();
  if (!dir) return fallback;
  const filePath = path.join(dir, AGENT_COT_CONFIG_FILENAME);
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const rolesRaw = raw.roles && typeof raw.roles === "object" && !Array.isArray(raw.roles)
      ? (raw.roles as Record<string, unknown>)
      : {};
    const roles: Partial<Record<string, CotInjectionMode>> = {};
    for (const [k, v] of Object.entries(rolesRaw)) {
      if (typeof v === "string" && VALID_MODES.has(v as CotInjectionMode)) {
        roles[k.trim().toLowerCase()] = v as CotInjectionMode;
      }
    }
    return {
      version: 1,
      circuitBreakerEnabled: raw.circuitBreakerEnabled !== false,
      circuitBreakerMaxTokens: positiveFinite(raw.circuitBreakerMaxTokens) ?? DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
      stallTimeoutMs: positiveFinite(raw.stallTimeoutMs) ?? DEFAULT_STALL_TIMEOUT_MS,
      hardTimeoutMs: positiveFinite(raw.hardTimeoutMs) ?? DEFAULT_HARD_TIMEOUT_MS,
      roles,
      updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  } catch {
    return fallback;
  }
}

export function resolveEffectiveCotConfig(
  role: string,
  piHomeDir?: string | null,
  hardTimeoutOverrideMs?: number,
): EffectiveCotConfig {
  const normRole = role.trim().toLowerCase() || "general";
  const cfg = readAgentCotConfig(piHomeDir);
  const configuredMode = cfg.roles[normRole];
  const mode: CotInjectionMode =
    configuredMode && VALID_MODES.has(configuredMode) ? configuredMode : defaultCotModeForRole(normRole);
  const envMaxTokens = positiveFinite(process.env.EDA_COT_MAX_TOKENS);
  const envHardTimeout =
    positiveFinite(hardTimeoutOverrideMs) ??
    (normRole === "script" ? positiveFinite(process.env.EDA_SCH_THINK_TIMEOUT_MS) : undefined);

  return {
    mode,
    circuitBreakerEnabled: cfg.circuitBreakerEnabled !== false,
    circuitBreakerMaxTokens: envMaxTokens ?? cfg.circuitBreakerMaxTokens ?? DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
    stallTimeoutMs: cfg.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS,
    hardTimeoutMs: envHardTimeout ?? cfg.hardTimeoutMs ?? DEFAULT_HARD_TIMEOUT_MS,
  };
}

export function buildPrefillCacheKey(
  model: Pick<CotModelLike, "provider" | "api" | "baseUrl" | "id">,
  thinkingEnabled: boolean,
): string {
  const baseUrl = (model.baseUrl ?? "").trim().replace(/\/+$/, "");
  return `${model.provider || ""}|${model.api || ""}|${baseUrl}|${model.id || ""}|${thinkingEnabled ? "1" : "0"}`;
}

export function readPrefillCache(piHomeDir?: string | null): CotPrefillCacheFile {
  const empty: CotPrefillCacheFile = { version: 1, entries: {} };
  const dir = (piHomeDir ?? resolvePiHomeDir())?.trim();
  if (!dir) return empty;
  const filePath = path.join(dir, COT_PREFILL_CACHE_FILENAME);
  try {
    if (!fs.existsSync(filePath)) return empty;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const entriesRaw = raw.entries && typeof raw.entries === "object" && !Array.isArray(raw.entries)
      ? (raw.entries as Record<string, CotPrefillProbeEntry>)
      : {};
    return { version: 1, entries: { ...entriesRaw } };
  } catch {
    return empty;
  }
}

export function writePrefillCache(piHomeDir: string | null | undefined, cache: CotPrefillCacheFile): void {
  const dir = (piHomeDir ?? resolvePiHomeDir())?.trim();
  if (!dir) return;
  const filePath = path.join(dir, COT_PREFILL_CACHE_FILENAME);
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
    try {
      fs.renameSync(tmp, filePath);
    } catch {
      fs.writeFileSync(filePath, JSON.stringify(cache, null, 2), "utf8");
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // non-fatal on read-only environments
  }
}

export function getCachedPrefillEntry(
  piHomeDir: string | null | undefined,
  key: string,
  nowMs = Date.now(),
): CotPrefillProbeEntry | undefined {
  const cache = readPrefillCache(piHomeDir);
  const entry = cache.entries[key];
  if (!entry) return undefined;
  if (typeof entry.expiresAt === "number" && entry.expiresAt <= nowMs) return undefined;
  return entry;
}

export function upsertPrefillCacheEntry(
  piHomeDir: string | null | undefined,
  entry: CotPrefillProbeEntry,
): void {
  const cache = readPrefillCache(piHomeDir);
  cache.entries[entry.key] = entry;
  writePrefillCache(piHomeDir, cache);
}

// ---------------------------------------------------------------------------
// Thinking Token Estimator (calibrated to real mixed Chinese/ASCII/coord logs)
// ---------------------------------------------------------------------------

/** Incremental floating-point token estimator to prevent rounding drift across small streaming deltas:
 *  - CJK characters: 0.65 tok/char
 *  - ASCII alphanumerics: 0.345 tok/char
 *  - Punctuation / whitespace / symbols: 0.35 tok/char */
export function estimateThinkingTokensFloat(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      tokens += 0.65;
    } else if (
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a)
    ) {
      tokens += 0.345;
    } else {
      tokens += 0.35;
    }
  }
  return tokens;
}

export function estimateThinkingTokens(text: string): number {
  return Math.round(estimateThinkingTokensFloat(text));
}

// ---------------------------------------------------------------------------
// Dynamic Telemetry Formatting & 5-State Briefing + Tavern 3-Segment Anchor
// ---------------------------------------------------------------------------

export function truncateText(input: string, maxLen = 160): string {
  const clean = input.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function summarizeIssueList(items: readonly string[], maxItems = 3, maxLen = 160): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const s = raw.replace(/\s+/g, " ").trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    unique.push(s);
    if (unique.length >= maxItems) break;
  }
  return truncateText(unique.join("；"), maxLen);
}

export function formatInt(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString("en-US");
}

export function formatSceneContext(t: CotTelemetry): string {
  const scopeParts = [t.taskLabel, t.blockLabel || t.moduleId || t.pageName]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v));
  const uniqueScope: string[] = [];
  for (const item of scopeParts) {
    if (!uniqueScope.includes(item)) uniqueScope.push(item);
  }
  const head = uniqueScope.join(" ") || "当前任务";
  const count = typeof t.partCount === "number" && t.partCount > 0 ? t.partCount : undefined;
  const refs = t.refsPreview?.trim();
  if (count && refs) return `${head}（共 ${count} 颗：${refs}）`;
  if (count) return `${head}（共 ${count} 颗器件）`;
  if (refs) return `${head}（涉及：${refs}）`;
  return head;
}

export function formatPartsPhrase(t: CotTelemetry): string {
  const count = typeof t.partCount === "number" && t.partCount > 0 ? t.partCount : undefined;
  const block = t.blockLabel?.trim() || t.moduleId?.trim() || t.pageName?.trim();
  if (block && count) return `${block}（共 ${count} 颗器件）`;
  if (block) return block;
  if (count) return `当前批次（共 ${count} 颗器件）`;
  return "当前批次";
}

export function formatIssuesPhrase(t: CotTelemetry): string {
  const summary = t.issuesSummary?.trim();
  const count = typeof t.issueCount === "number" && t.issueCount >= 0 ? t.issueCount : undefined;
  if (count && count > 0 && summary) return `待处理 ${count} 项：${summary}`;
  if (count && count > 0) return `待处理 ${count} 项缺陷`;
  if (summary) return `待处理问题：${summary}`;
  if (count === 0) return "当前客观缺陷 0 项";
  return "";
}
