import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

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
const GATED_DEFAULT_ROLES = new Set<string>(["script", "library", "pcb_layout", "pcb_review"]);

const ROLE_LABELS: Record<string, string> = {
  script: "SCH 脚本施工",
  library: "器件封装建库",
  pcb_layout: "PCB 局部布局",
  pcb_review: "PCB 纯终审签收",
  selection: "物料选型",
  audit: "原理图终审",
  orchestrator: "总控编排",
  pcb_floorplan: "PCB 编排与布线施工",
  pcb_handoff: "PCB 交接核验",
  general: "通用 EDA 施工",
};

const WRITE_OR_VERIFY_TOOLS = new Set<string>([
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

const PCB_REWORK_TOOLS = new Set<string>([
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
    return path.resolve(dir, "..", "..");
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

function formatInt(n: number): string {
  return Math.max(0, Math.round(n)).toLocaleString("en-US");
}

function formatSceneContext(t: CotTelemetry): string {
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

function formatPartsPhrase(t: CotTelemetry): string {
  const count = typeof t.partCount === "number" && t.partCount > 0 ? t.partCount : undefined;
  const block = t.blockLabel?.trim() || t.moduleId?.trim() || t.pageName?.trim();
  if (block && count) return `${block}（共 ${count} 颗器件）`;
  if (block) return block;
  if (count) return `当前批次（共 ${count} 颗器件）`;
  return "当前批次";
}

function formatIssuesPhrase(t: CotTelemetry): string {
  const summary = t.issuesSummary?.trim();
  const count = typeof t.issueCount === "number" && t.issueCount >= 0 ? t.issueCount : undefined;
  if (count && count > 0 && summary) return `待处理 ${count} 项：${summary}`;
  if (count && count > 0) return `待处理 ${count} 项缺陷`;
  if (summary) return `待处理问题：${summary}`;
  if (count === 0) return "当前客观缺陷 0 项";
  return "";
}

export function buildSysBriefing(
  state: CotTriggerState,
  telemetry: CotTelemetry,
  maxTokens = DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
): string {
  const scene = formatSceneContext(telemetry);
  const issues = formatIssuesPhrase(telemetry);
  const limitLabel = maxTokens >= 1024 ? `${Math.round(maxTokens / 1024)}k` : `${maxTokens}`;

  switch (state) {
    case "CIRCUIT_BREAKER_32K": {
      const tokens = formatInt(telemetry.prevCotTokens ?? maxTokens);
      const elapsedPart = telemetry.prevElapsedSec ? `，耗时 ${telemetry.prevElapsedSec}s` : "";
      const attempt = telemetry.recoverAttempt ?? 1;
      const maxRecover = telemetry.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
      return `⚠ [系统情况通报 · 32k 思考熔断] 上一轮单步思考已达 ~${tokens} tokens（超过 ${limitLabel} 红线${elapsedPart}）仍未输出工具调用，判定为陷入思考自旋；系统已自动熔断并清理残缺草稿，现启动第 ${attempt}/${maxRecover} 次收敛重跑。当前现场：${scene}${issues ? `，${issues}` : ""}。`;
    }
    case "STALL_TIMEOUT": {
      const stallSec = telemetry.stallSec ?? Math.round(DEFAULT_STALL_TIMEOUT_MS / 1000);
      const tokens = formatInt(telemetry.prevCotTokens ?? 0);
      const attempt = telemetry.recoverAttempt ?? 1;
      const maxRecover = telemetry.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
      return `⚠ [系统情况通报 · 流式思考停滞] 上一轮思考流静默超过 ${stallSec}s 未返回新内容（累计 ~${tokens} tokens），系统已自动中断并启动第 ${attempt}/${maxRecover} 次续跑。当前现场：${scene}${issues ? `，${issues}` : ""}。`;
    }
    case "REWORK_GATED": {
      const phasePart = telemetry.phase ? `，阶段=${telemetry.phase}` : "";
      const attemptPart = telemetry.attemptCount && telemetry.attemptCount >= 2 ? `，已是第 ${telemetry.attemptCount} 轮迭代` : "";
      const issuePart = issues ? `，最新回执${issues}` : "";
      return `ℹ [系统情况通报 · 返工收敛] 当前推进 ${scene}${phasePart}${attemptPart}${issuePart}。`;
    }
    case "SOFT_WARN_16K": {
      const tokens = formatInt(telemetry.prevCotTokens ?? DEFAULT_SOFT_WARN_TOKENS);
      const elapsedPart = telemetry.prevElapsedSec ? `耗时 ${telemetry.prevElapsedSec}s，` : "";
      return `ℹ [系统情况通报 · 思考节奏预警] 上一轮思考消耗 ${tokens} tokens（${elapsedPart}已超 16k 预警线）。当前现场：${scene}，本轮请显式压缩推演篇幅。`;
    }
    case "NORMAL_ACTIVE":
    default: {
      const phasePart = telemetry.phase ? `，阶段=${telemetry.phase}` : "";
      const issuePart = typeof telemetry.issueCount === "number" ? `，当前缺陷=${telemetry.issueCount} 项` : "";
      return `ℹ [系统情况通报 · 当前进度] ${telemetry.roleLabel}｜${scene}${phasePart}${issuePart}。`;
    }
  }
}

function buildRoleProtocol(role: string, t: CotTelemetry): string {
  const partsPhrase = formatPartsPhrase(t);
  const tagNote = `原生思考模型直接在思考通道内顺着这个节奏收束即可；若无独立思考通道，则用唯一标签 <${COT_PLAN_TAG}>...</${COT_PLAN_TAG}> 包裹后直接调工具`;

  switch (role) {
    case "script":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `动工具前只做极简 3 步收束，避免在脑内陷入自由发散心算（${tagNote}）：`,
        `1. [现状锚点] 快速看清${partsPhrase}当前最关键的 1~3 个客观问题（若 clean=true 且目视无大绕线/错层/孤岛电源符，直接 commit）。`,
        `2. [低成本试错边界] 沙盒重渲仅需 50ms，且原理图允许清晰 90° 正交交叉；优先按 placements[].pins 粗调 1~3 颗核心件跑一次 sandbox 看真实渲染图，不把精力耗在脑内穷举旋转与逐段交叉上（≤2 轮收口）。`,
        `3. [阻塞快切] 若遇外部已落盘锚点缺失 / update_page 明细表未就绪等限制，直接切兼容路径（place+connect 或当前图幅安全区），不反复空算。`,
      ].join("\n");
    case "pcb_layout":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `纯沙箱局部成块收敛遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 锁定${partsPhrase}在 CAM 色块图或 Micro-Judge 里最扎眼的 1 个主矛盾（拥堵/极性/外露接口朝向/底层镜像）。`,
        `2. [低成本试错边界] 优先用 nudges / select_variant（底层翻面直接用 placeByPin 免手算 M_y 镜像）单步验证；局部块以 0 碰撞、退耦就近、出口畅通为准，不为个别弱 warn 或 0.1mm 坐标反复推翻，也不写暴力枚举脚本。`,
        `3. [止损收口] preview_route 连续 2 次超时/异常即凭 0 碰撞几何收口并如实回报主脑，不死磕。`,
      ].join("\n");
    case "pcb_review":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `纯终审与落盘签收遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前处于「沙箱审单/原子落盘」还是「落盘后四重真机终审（官方 DRC/飞线 → DFM → 后仿真 → 截图）」。`,
        `2. [零微操硬边界] 严禁尝试布线、挪件、铺铜、改丝印或写板 CLI；任何阻断缺陷一律提取精准坐标/网名/位号与 recommended_repair_scope（live_micro / sandbox_repack）直接结构化打回 pcb_floorplan。`,
        `3. [达标即签收] 四重闸门全部 0 阻断错误时，立即 record_lesson_feedback 并按需 export / 拉起外部生态客户端复核。`,
      ].join("\n");
    case "selection":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `单模块选型与核验遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前缺的是哪一项硬证据（库存与 EDA 封装 UUID、官方 PDF 手册引脚页，还是 eda_sch_electrical_verify 验算回执）。`,
        `2. [达标即锁] 电气裕量、实时库存与基础库均达标的成熟料直接锁定，不在等价候选料之间反复横向拉扯；手册存疑直接按页精读，绝不凭印象盲猜。`,
        `3. [早暴露硬伤] 发现压差/发热/停产/电压域硬冲突时，直接整理 2~3 个备选调 ask_user 拍板。`,
      ].join("\n");
    case "audit":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `S4 终审与 PCB 交接建档遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 三关分报（机器电气底线 / 逐脚未知项三态 / 独立视觉四问），第一时间把真硬伤与轻微瑕疵分开。`,
        `2. [克制动刀] 0 电气错误、0 重叠穿件即果断收口，未核实项如实记入 open_items 绝不涂绿；不为了无害 90° 正交交叉或顶部朝上 GND 大拆重画。`,
        `3. [交接清晰] pcb-brief.yaml 遇共享电源退耦归属歧义直接标 uncertain_items 一次性 ask_user，不靠容值盲猜。`,
      ].join("\n");
    case "orchestrator":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `SCH 总控编排遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确主会话此刻需要推进的唯一宏观动作（拆页规划 / 锁定蓝图 / 派发子会话 / S4 收口交棒 PCB）。`,
        `2. [守住边界] 选型、画图、逐页审计均交子会话处理，不在主会话脑内替下游推演阻容参数或逐条走线细节；派发后直接收尾等自动回调，不循环轮询。`,
        `3. [打包决策] 架构级关键取舍用 ask_user 一次性打包确认。`,
      ].join("\n");
    case "pcb_floorplan":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `PCB 总编排与主施工遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前处在开局转板/板框约束、局部成块调度、宏观拼板、跨块布线铺铜，还是响应终审打回的分级修正。`,
        `2. [施工策略优先于死磕] 局部难块派 pcb_layout 不代算；实板布线线宽挡道立即用 net_widths_mm 局部降宽，2 层板非 GND 全通后立刻 pour.gnd_plane 铺地闭环再补少数孤岛，单网连撞 2 次 NoPath 立即查 analyze.bottleneck 或 route.ripup_nets 换路，严禁手搓大斜线。`,
        `3. [分级响应打回] 收到 pcb_review 的 DRC/DFM/仿真打回单时，轻度尾项在实板精准微操秒修，重度结构问题退回沙盘改块重拼再交审。`,
      ].join("\n");
    default:
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `动工具前只做极简 3 步收束（${tagNote}）：`,
        `1. [现状锚点] 1 句话看清${partsPhrase}当前最核心的诉求或客观卡点。`,
        `2. [最小试错边界] 避免在脑内反复推演全部替代方案；挑最稳妥的最小可行一步先用工具实测。`,
        `3. [开始动手] 理清即直接发出下一条工具调用或明确提问。`,
      ].join("\n");
  }
}

function buildRecoveryAssistantAnchor(state: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT", t: CotTelemetry): string {
  const scene = formatSceneContext(t);
  const issues = formatIssuesPhrase(t) || "先看眼下最直接的下一步";
  const attempt = t.recoverAttempt ?? 1;
  const maxRecover = t.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
  const reasonLead =
    state === "STALL_TIMEOUT"
      ? `收到系统停滞通报了——上一轮思考流静默超过 ${t.stallSec ?? 90}s（累计 ~${formatInt(t.prevCotTokens ?? 0)} tokens）卡住没推进，先把之前的分支放一放。`
      : `收到系统熔断通报了——上一轮确实越算越细，思考飙到 ~${formatInt(t.prevCotTokens ?? DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS)} tokens${t.prevElapsedSec ? `（${t.prevElapsedSec}s）` : ""}还在打转，反倒没出手验证。`;

  return [
    `${reasonLead}这轮（第 ${attempt}/${maxRecover} 次自动续跑）不追求一步想透全部细节，退回最简单、最稳妥的一步先动起来试试看：`,
    "",
    `<${COT_PLAN_TAG}>`,
    `├── [刚才卡在哪]: ${scene}；眼下真正要面对的其实就这几项（${issues}），不用一口气把所有完美细节全算透。`,
    `├── [最小可行一步]: 挑成本最低、最稳妥的 1 步先动手试一次（无害 90° 交叉先接受；真撞工具或内核硬限制就直接切兼容路径或 ask_user），跑完看实测反馈再说吧？`,
    `└── [开始动手]: 直接发出这 1 条工具调用（或向用户简洁确认）。`,
    `</${COT_PLAN_TAG}>`,
    "",
    `好，先把刚才纠结的分支全收起来，直接动手走这一步。`,
  ].join("\n");
}

export function detectLiveScenario(role: string, t: CotTelemetry): CotDynamicScenario {
  const normRole = role.trim().toLowerCase() || "general";
  const issuesText = t.issuesSummary ?? "";
  const hasIssues = typeof t.issueCount === "number" ? t.issueCount > 0 : Boolean(issuesText.trim());
  const tool = (t.lastToolName ?? "").trim().toLowerCase();

  switch (normRole) {
    case "script": {
      if (
        /未找到端点|外部跨块锚点缺失|not found.*endpoint/i.test(issuesText) ||
        (t.blockedBySandbox && /未找到端点|锚点/i.test(issuesText))
      ) {
        return "script:cross_block_missing";
      }
      if (t.sheetUninitialized || /明细表定义尚未就绪|title_block_uninitialized|sheet_overflow/i.test(issuesText)) {
        return "script:sheet_uninitialized";
      }
      if (t.phase === "review" || /错网|未接|悬空|electrical_issues/i.test(issuesText)) {
        return "script:review_electrical";
      }
      if (hasIssues) return "script:sandbox_issues";
      if (t.phase === "sandbox" || t.issueCount === 0) return "script:sandbox_clean";
      return "default";
    }
    case "pcb_layout": {
      if ((t.previewRouteFailCount ?? 0) >= 2) return "pcb_layout:preview_stopped_2x";
      if ((t.intraBlockCollisions ?? 0) > 0) return "pcb_layout:hard_collision";
      if ((t.previewRouteFailCount ?? 0) === 1) return "pcb_layout:preview_failed_1x";
      if (Boolean(t.microJudgeDefects) || hasIssues) return "pcb_layout:micro_judge_warn";
      if (t.intraBlockCollisions === 0) return "pcb_layout:clean_ready";
      return "default";
    }
    case "pcb_review": {
      if ((tool === "eda_pcb_dfm_check" || tool === "eda_pcb_simulate") && hasIssues) {
        return "pcb_review:dfm_or_sim_failed";
      }
      if ((t.drcCount ?? 0) > 0 || (t.unroutedCount ?? 0) > 0 || (t.zeroLengthCount ?? 0) > 0) {
        return "pcb_review:drc_violations";
      }
      if (tool === "eda_pcb_patch" && t.phase === "staged_review") return "pcb_review:staged_review";
      return "default";
    }
    case "selection": {
      if (t.verifyStatus === "FAIL" || t.verifyStatus === "UNKNOWN" || tool === "eda_sch_electrical_verify" && hasIssues) {
        return "selection:verify_failed";
      }
      if (tool.startsWith("mcp__pdf_reader__") || tool === "ocr_datasheet_pages") {
        return "selection:datasheet_ready";
      }
      if (tool === "search_parts" || tool === "query_parts_catalog" || tool === "search_subcircuits") {
        return "selection:parts_ready";
      }
      return "default";
    }
    case "library": {
      if (tool === "eda_lib_build_device" && hasIssues) {
        return "library:gate_blocked";
      }
      if (tool === "eda_lib_build_device" && !hasIssues) {
        return "library:built_review";
      }
      if (tool === "eda_lib_search_footprint") {
        return "library:footprint_search";
      }
      return "default";
    }

    case "audit": {
      if (tool === "eda_pcb_handoff_scan" || tool === "eda_pcb_overview" || tool === "eda_pcb_save_brief") {
        return "audit:handoff_brief";
      }
      if ((t.auditHardBlockerCount ?? 0) > 0 || (t.drcCount ?? 0) > 0 || hasIssues) {
        return "audit:hard_blockers";
      }
      if (t.auditHardBlockerCount === 0 || (tool === "eda_sch_audit" && !hasIssues)) {
        return "audit:zero_hard_blockers";
      }
      return "default";
    }
    case "orchestrator": {
      if (tool === "subsession" || Boolean(t.activeSubsessions)) return "orchestrator:subsession_callback";
      if (tool === "update_plan" || tool === "search_design_schemes" || tool === "eda_project_overview") {
        return "orchestrator:planning";
      }
      return "default";
    }
    case "pcb_floorplan": {
      if (
        (t.layerCount === 2) &&
        t.nonGndUnroutedCount === 0 &&
        (t.gndUnroutedCount ?? 0) > 0
      ) {
        return "pcb_floorplan:two_layer_gnd_only";
      }
      if ((t.zeroLengthCount ?? 0) > 0) return "pcb_floorplan:zero_length_ratlines";
      if (Boolean(t.failedRouteNets) || /NoPath|BudgetExceeded/i.test(`${issuesText} ${t.routingHints ?? ""}`)) {
        return "pcb_floorplan:route_nopath";
      }
      if ((t.packConflictCount ?? 0) > 0 || (tool === "eda_pcb_block_pack" && hasIssues)) {
        return "pcb_floorplan:pack_conflict";
      }
      if (tool === "subsession" || tool === "eda_pcb_block_build") {
        return "pcb_floorplan:block_dispatch";
      }
      return "default";
    }
    default:
      return "default";
  }
}

function buildRoleAssistantAnchor(role: string, t: CotTelemetry): string {
  const scene = formatSceneContext(t);
  const partsPhrase = formatPartsPhrase(t);
  const issues = formatIssuesPhrase(t);
  const scenario = detectLiveScenario(role, t);

  switch (role) {
    case "script": {
      const issueClause = issues || "先核对最新回执里的客观指标与渲染图";
      if (scenario === "script:cross_block_missing") {
        return [
          `收到系统通报。当前 ${scene} 沙盒直接报了跨块外部端点缺失（${issueClause}），这种时候在沙盒里继续硬算坐标只会空转。直接退回兼容路径落地连线省事得多：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；沙盒找不到已落盘外块引脚（${issueClause}），先别在沙盒里死磕了。`,
          `├── [阻塞快切 & 停损检查]: 直接切兼容路径 eda_sch_place(block_action="place") 摆好本块，再用 eda_sch_connect 接上实板外块引脚试试看？`,
          `└── [开始动手]: 发出 eda_sch_place(block_action="place") 调用（如属蓝图引脚错配则直接 ask_user）。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `不空算了，直接切兼容路径动手。`,
        ].join("\n");
      }
      if (scenario === "script:sheet_uninitialized") {
        return [
          `收到系统通报。当前图页立创明细表定义未就绪，update_page 改不了 A3 也关不掉标题栏，再怎么重试扩图都会白耗轮次。直接按当前图幅可用安全区来排更稳：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；图幅升级已确认受内核限制（${issueClause}），停掉一切 update_page 重试。`,
          `├── [安全区收口 & 停损检查]: 先避开右下角 title_block_bbox，按当前图幅可用区用 explicit_moves 或局部挪位收进框内试试看？真装不下再考虑拆页。`,
          `└── [开始动手]: 下一条排布或挪位工具调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `放弃无效重试，直接按安全区动手。`,
        ].join("\n");
      }
      if (scenario === "script:review_electrical") {
        return [
          `收到系统通报。现在已经落盘在连线/验收态（${scene}），重点就是修净这几处电气问题（${issueClause}），不用回头把通顺的布局大拆重来：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；现在哪几个端点还没通或错网？（${issueClause}），精准锁定。`,
          `├── [定点修网 & 停损检查]: 只补或改这几处异常引脚/旗标，不去大动已经连通好的器件与导线；修完立刻调 block_action="reviewed" 复验试试看？`,
          `└── [开始动手]: 下一条定点 eda_sch_connect / eda_sch_edit 或 reviewed 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修异常端点，直接动手。`,
        ].join("\n");
      }
      if (scenario === "script:sandbox_clean") {
        return [
          `收到系统通报。${partsPhrase} 沙盒已经 0 硬碰撞，快扫一眼渲染图确认没有明显别扭的地方就能干脆落盘：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；当前 0 项硬告警，快速目视扫一眼有没有跨件大 U 弯、孤岛电容排、错层或竖排电源符。`,
          `├── [审美快判 & 停损检查]: 画面顺眼就直接 block_action="commit" 一次落盘；真有 1~2 颗明显别扭的再按 placements[].pins 微调 1 次重渲看看？`,
          `└── [开始动手]: 直接 commit 或轻量 sandbox 微调。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看清就落盘，不拖泥带水。`,
        ].join("\n");
      }
      // script:sandbox_issues or default
      const specificHint = /绕线过长|U\s*弯/i.test(issues)
        ? "先把拉出大 U 弯的那 1~2 颗偏置/附属件直接挪到宿主引脚旁，按 placements[].pins 算坐标试试看？"
        : /电源符|竖排|倒置/i.test(issues)
          ? "先调整触发竖排/倒置电源符的那 1~2 颗器件朝向或位置，按 placements[].pins 算好坐标试试看？"
          : /失齐|错层/i.test(issues)
            ? "先把错层的那几颗电容对齐同一水平 Y，按 placements[].pins 核一下坐标试试看？"
            : "先解决直接引发告警的 1~3 颗核心件，按 placements[].pins 给的新坐标/朝向意见试试看？";
      const iterNudge =
        (t.attemptCount ?? 0) >= 2
          ? `这已经是第 ${t.attemptCount} 轮微调了，核心硬伤消掉、无害 90° 正交交叉就先接受，跑完这轮顺眼就落盘吧？`
          : "原理图的线是允许清晰 90° 正交交叉的，还是不要在脑内穷举多种旋转替代方案或逐段导线交叉；先跑 1 次 sandbox 看真实渲染图试试看吧？";
      return [
        `收到系统通报。眼下在推进${partsPhrase}${issues ? `，${issues}` : ""}。我最容易钻的牛角尖，就是对着这些器件在脑子里把各种旋转角和每条线交叉来回推翻重算十几遍，写了几万 token 还没出手——其实 sandbox 重渲只要 50 毫秒，先动手试一次看图比盲算省事多了。`,
        "",
        `待会儿我就顺着这个短节奏快速理一遍思路，理完直接调工具：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在是什么情况？（${issueClause}），快速看看现状。`,
        `├── [只改 1~3 颗 & 停损检查]:`,
        `│   ├── 改动目标: ${specificHint}`,
        `│   └── 停损线: ${iterNudge}`,
        `└── [开始动手]: 下一条工具调用（若遇硬阻塞则直接切兼容路径或 ask_user）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `就按这个节奏走，收完回执直接动手。`,
      ].join("\n");
    }

    case "pcb_layout": {
      const issueClause = issues || "快速扫一眼 CAM 色块图、焊盘朝向与 Micro-Judge 摘要";
      if (scenario === "pcb_layout:preview_stopped_2x") {
        return [
          `收到系统通报。preview_route 已经连续 ${t.previewRouteFailCount} 次超时/异常了，按 2 次止损红线别再做删件对照实验或盲猜底层超时原因：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；预览布线连续受限，先核对 intra_block_collisions 是否为 0、退耦与外露接口朝向是否到位。`,
          `├── [止损收口]: 局部沙盒不是全板布线验收——只要几何 0 碰撞、出口畅通，就直接凭当前拼块收口并如实注明预览受限原因回报主脑吧？`,
          `└── [开始动手]: 直接结束本轮回报主脑（若有硬碰撞则仅修碰撞后收口）。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `果断止损，不空转。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:hard_collision") {
        return [
          `收到系统通报。当前 ${scene} 还有 ${t.intraBlockCollisions} 处硬碰撞（洋红框），其他弱告警先放一边，先把碰撞彻底清零再看：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；洋红框硬碰撞在哪几颗之间？（${issueClause}），先盯紧重叠对。`,
          `├── [先清碰撞 & 停损检查]: 只用 nudges 把撞在一起的件拉开或调整到背面（底层用 placeByPin 免手算 M_y 镜像），先别顺手折腾 0.1mm 级美学微调，跑完看 0 碰撞再说吧？`,
          `└── [开始动手]: 下一条 eda_pcb_block_build(nudges=...) 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `先消碰撞，立刻试跑。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:preview_failed_1x") {
        return [
          `收到系统通报。${scene} 这次 preview_route 超时/异常，先看几何有没有硬拥挤，别急着写复杂脚本：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；预览受限（${issueClause}），先扫一眼色块图看通道是不是被堵死了。`,
          `├── [轻量试探 & 停损检查]: 稍微拉开拥挤口用 nudges 再试 1 次看看；如果下一次预览依然超时但几何 0 碰撞、出口畅通，就直接收口回报主脑吧？`,
          `└── [开始动手]: 下一条轻量 nudges 试跑或直接收口回报。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `试探一次，见好就收。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:clean_ready") {
        return [
          `收到系统通报。${scene} 已经 0 碰撞，扫一眼外露接口朝向和出线边是否贴合主脑要求，达标就直接收口吧：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；当前 0 碰撞，快速确认外露插口朝外、退耦紧贴、出线边对上 edge_preference。`,
          `├── [收口判断]: 关键硬指标全达标就不再为了 0.1mm 完美主义继续刷轮次，直接汇报拼块尺寸、填充率与实测距吧？`,
          `└── [开始动手]: 简洁回报主脑收尾。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `干净收敛，准备交卷。`,
        ].join("\n");
      }
      // pcb_layout:micro_judge_warn or default
      const mjText = `${t.microJudgeDefects ?? ""} ${issues}`;
      const mjHint = /FLIP|极性|镜像/i.test(mjText)
        ? "先处理极性翻转/底层镜像那 1~2 颗，直接用 nudges 旋转或脚本里用 placeByPin 定位免手算 M_y 镜像试试看？"
        : /CLK-BLK|时钟/i.test(mjText)
          ? "先把挡在晶振/时钟出口前方的外围件往旁让开一格，腾出干净直出走廊试试看？"
          : "这一轮先解最影响通畅度的 1 个拥堵或布局矛盾，直接用 nudges 或 select_variant 试试看？";
      const mjStop =
        (t.attemptCount ?? 0) >= 3
          ? `已经 0 碰撞且迭代第 ${t.attemptCount} 轮了，如果只剩多 IC 偶发弱 warn 且实测焊盘距没问题，就别强刷 0 告警，核实完直接收口回报吧？`
          : "局部块守住 0 碰撞、退耦就近、关键出口不堵就够了，不为多 IC 偶发弱 warn 做 0.1mm 来回微调；先跑 1 次 eda_pcb_block_build 看真实色块图吧？";
      return [
        `收到系统通报。当前局部块在推进 ${scene}${issues ? `，${issues}` : ""}。做局部沙盒最怕犯强迫症——为了刷“0 弱告警”在脑子里死磕 0.1mm 微调或写一大段枚举脚本，先动最扎眼的 1 个矛盾看色块图快得多。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在局部块卡在哪儿？（${issueClause}），快速核对一下外露接口朝向和退耦位置。`,
        `├── [主矛盾 & 停损检查]:`,
        `│   ├── 单步改动: ${mjHint}`,
        `│   └── 停损线: ${mjStop}`,
        `└── [开始动手]: 下一条工具调用（预览连续 2 次异常就直接凭 0 碰撞几何收口回报主脑）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `思路清了，直接按这步试跑看图。`,
      ].join("\n");
    }

    case "pcb_review": {
      const metrics: string[] = [];
      if (typeof t.unroutedCount === "number") metrics.push(`未连通=${t.unroutedCount}`);
      if (typeof t.drcCount === "number") metrics.push(`DRC=${t.drcCount}`);
      const detail = metrics.join("，") || issues || "先跑齐官方 DRC/飞线、DFM 与后仿真四重核验";

      if (scenario === "pcb_review:dfm_or_sim_failed") {
        return [
          `收到系统通报。刚跑完的 DFM / 后仿真检出了阻断项（${detail}）。终审的职责是客观把关、绝不下场微操改板：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；DFM 或后仿真检出阻断缺陷（${detail}）。`,
          `├── [零微操打回判断]: 核对 repair_tickets 里的精确坐标/网名/位号与 recommended_repair_scope（live_micro 实板微调 vs sandbox_repack 沙盘重排），记一次 record_attempt 后直接结构化打回 pcb_floorplan，是不是最干净？`,
          `└── [开始动手]: 记档 record_attempt（如需）并直接输出结构化缺陷清单结束本轮唤醒主脑。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `严守零微操边界，清晰列单打回。`,
        ].join("\n");
      }
      if (scenario === "pcb_review:drc_violations") {
        return [
          `收到系统通报。官方 DRC / 飞线核验尚未清零（${detail}）。终审严禁自己改线挪件，直接把精确清单打回给 pcb_floorplan 修：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；存在未过项（${detail}）。`,
          `├── [只审不改 & 熔断追踪]: 按需查一次只读分析或 record_attempt 记档（满 3 次同类未收敛即提示用户介入），明确标出哪些归 live_micro 实板微操、哪些需 sandbox_repack，直接打回主脑吧？`,
          `└── [开始动手]: 补跑缺失的只读闸门（或记档）后立即输出缺陷单交回 pcb_floorplan。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只判不改，精准打回。`,
        ].join("\n");
      }
      if (scenario === "pcb_review:staged_review") {
        return [
          `收到系统通报。现在在落盘前的沙箱审单关（${scene}），只守 3 条硬底线，不卡形式主义文件：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [审单底线]: 核对 ① 原理图一致性零漏件零幽灵 ② 物理 0 碰撞且不碰人工锁 ③ 色块图板边外露接口朝外可插拔。`,
          `├── [放行/打回判断]: 全过且已有授权就直接 apply 落盘（若是摆件阶段落盘，落完即交回 pcb_floorplan 布线）；真有硬伤就清晰列位号打回主脑吧？`,
          `└── [开始动手]: 下一条 apply / ask_user / 局部 zoom 核查或打回回报。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `三关分明，果断决断。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前处于纯终审与落盘闸门 ${scene}（${detail}）。记住你是唯一落盘口和四重验证官（官方 DRC/飞线 + 生态 DFM + 后仿真 + 截图），绝不做任何改板微操。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在处于审单落盘，还是落盘后的四重终审签收？（${detail}）。`,
        `├── [闸门收口检查]: 审单过即落盘；落盘后依次跑完 ratlines、detailed_drc、eda_pcb_dfm_check、eda_pcb_simulate；全过即 record_lesson_feedback + 导出，任一项有阻断即零微操打回 pcb_floorplan。`,
        `└── [开始动手]: 发出下一条审单 / 落盘 / 只读验证或签收导出调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `按闸门顺序直奔下一步。`,
      ].join("\n");
    }

    case "selection": {
      const target = t.pendingParts ? `待定物料：${t.pendingParts}` : scene;
      if (scenario === "selection:verify_failed") {
        return [
          `收到系统通报。电气验算刚报了 ${t.verifyStatus || "异常"}（${issues || "见验算明细"}）——先别动已经合格的其他料，只盯这一项超限或缺失的边界：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [验算卡点]: ${target}；具体哪一项返回 ${t.verifyStatus || "FAIL/UNKNOWN"}？（${issues || "查看报告明细"}）。`,
          `├── [定点修参 & 停损检查]: 缺 min/max 容差就去手册页补齐真实边界，耐压/温升超限就换一档规格重跑 eda_sch_electrical_verify 试试看？真属上游电压域硬冲突就直接整理备选 ask_user 吧？`,
          `└── [开始动手]: 下一条读手册页 / 换料 / 重跑验算或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修卡点，立刻复验。`,
        ].join("\n");
      }
      if (scenario === "selection:parts_ready") {
        return [
          `收到系统通报。${target} 已经查到有库存和封装的主流候选料了，别在七八颗等价料里反复横跳纠结：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [选型锚点]: ${target}；哪一颗耐压裕量、实时库存和基础库/封装 UUID 全都稳？`,
          `├── [达标即锁]: 首颗全达标的成熟料就直接锁定，核心 IC 紧接着拉官方 PDF 核引脚页，阻容直接落进 circuit.yaml 跑验算看看？`,
          `└── [开始动手]: 下一条 fetch_datasheet / search_parts 核封装或暂存验算调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `达标就锁，不横跳。`,
        ].join("\n");
      }
      if (scenario === "selection:datasheet_ready") {
        return [
          `收到系统通报。手册关键页刚读完（${target}），趁参数和引脚号都在眼前，直接落盘验证别反复重翻：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [证据就位]: 刚核实的引脚定义、极限耐压与典型外围是否已够写出本模块 circuit.yaml（注好出处页码）？`,
          `├── [闭环交付]: 够了就直接暂存 submit_artifact(finalize=false) 并跑 eda_sch_electrical_verify 拿同版 reportId；真撞上游硬冲突就整理 2~3 个方案 ask_user 拍板吧？`,
          `└── [开始动手]: 下一条暂存 / 电气验算或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `趁热落盘验算。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前选型现场：${target}。选型最容易耗轮次的，是手里已经有耐压、库存、封装全达标的成熟料了还在反复横跳，或者没翻手册页就在那儿猜引脚。缺什么证据就直查什么，达标了就干脆锁定。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [选型锚点]: ${target}；这一步手里还缺哪条硬证据（库存/封装 UUID、PDF 手册引脚页，还是电气验算回执）？快速确认一下。`,
        `├── [达标即定 & 停损检查]:`,
        `│   ├── 决策动作: 关键耐压裕量、实时库存和封装都达标的料就直接定下来，先暂存跑一次 eda_sch_electrical_verify 拿确定性验算结果看看？`,
        `│   └── 停损线: 等价候选料不用反复横跳比十遍，手册不确定直接按页精读；真查出压差/发热/停产等上游硬伤直接整理 2~3 个方案 ask_user 拍板吧？`,
        `└── [开始动手]: 下一条查料 / 读手册页 / 电气验算或 submit_artifact 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `清楚了，缺哪补哪直接推进。`,
      ].join("\n");
    }

    case "library": {
      const target = t.pendingParts ? `待建器件：${t.pendingParts}` : scene;
      if (scenario === "library:gate_blocked") {
        return [
          `收到系统通报。建库刚被服务端硬校验拦住了（${issues || "见报错明细"}）——别在脑子里重算整套焊盘坐标，只修报错指出的那一项就行：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [门禁卡点]: ${target}；被哪道门禁拦住（真源页码 / Pin↔Pad 缺脚 / 0.127mm 焊盘间距与焊环）？（${issues || "查看回执"}）。`,
          `├── [定点修正 & 停损检查]: 对照报错焊盘编号或缺失页码定向修参数重跑 eda_lib_build_device；若真查不到官方 PDF 或尺寸存疑就直接 ask_user 请用户提供，绝不盲编尺寸吧？`,
          `└── [开始动手]: 下一条补真源 / 修正参数重跑 eda_lib_build_device 或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修报错项，立刻复跑。`,
        ].join("\n");
      }
      if (scenario === "library:built_review") {
        return [
          `收到系统通报。工程库器件已建出并带回了符号+封装双渲染图（${target}），快核一遍就能收口：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [双图自检]: 核对 symbol.png（引脚名/号无叠字、电源上地朝下）和 footprint.png（Pin-1 标记、焊盘阵列、散热焊盘/丝印外框无偏心）。`,
          `├── [分级过关]: Tier 1/2 核对无误直接进入下一颗或 eda_lib_complete_module 回填；Tier 3 异形封装或淘宝模块把参数表+渲染图路径发 ask_user 请用户 5 秒确认吧？`,
          `└── [开始动手]: 下一条 ask_user / 建下一颗或 eda_lib_complete_module 回填调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看清双图就干脆推进。`,
        ].join("\n");
      }
      if (scenario === "library:footprint_search") {
        return [
          `收到系统通报。系统标准封装检索结果已回（${target}），先比 pad_count / estimated_pitch_mm / body_size_mm：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [降级快判]: 有完全吻合的标准封装就直接走 Tier 1 (mode="reuse")；没有精确匹配但属 17 类标准封装族就走 Tier 2 (mode="wizard"，全毫米)；仅异形/模块走 Tier 3 (mode="custom")。`,
          `├── [单颗闭环]: 一次只建好 1 颗、立刻看渲染图验证，别在脑子里反复推演所有焊盘坐标吧？`,
          `└── [开始动手]: 下一条 eda_lib_build_device 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `选好档位直接建库。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前建库现场：${target}。建库最怕两件事：一是没看原厂 PDF 就猜引脚尺寸，二是在脑子里手算几十个焊盘坐标自旋。严格走「真源核实 → Tier 1 查系统封装复用 / Tier 2 毫米向导 / Tier 3 声明式焊盘 → 看双渲染图」短循环：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [建库锚点]: ${target}；属于 A 类 IC/连接器（先拿 PDF Pinout/Land Pattern 页）还是 B 类淘宝模块（用 web_search(mode="module") 拿排针与外形）？`,
        `├── [先复用后自建 & 停损检查]: 先查 eda_lib_search_footprint 看能否 Tier 1 复用；不能再走 Tier 2/3；全网缺 PDF 立即 ask_user 绝不硬编吧？`,
        `└── [开始动手]: 下一条查手册 / 搜模块 / eda_lib_search_footprint 或 eda_lib_build_device 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `按短循环一步步建完看图。`,
      ].join("\n");
    }

    case "audit": {
      const detail = issues || "快速核对三关底线（电气/DRC、蓝图对账、视觉四问）";
      if (scenario === "audit:zero_hard_blockers") {
        return [
          `收到系统通报。${scene} 机器底线已经 0 电气错误、0 蓝图硬伤，千万别为了消除无害 90° 交叉或弱噪声告警把好好的图拆了重画：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [终审现状]: ${scene}；机器与电气底线已过，确认视觉四问无重叠穿件即可。`,
          `├── [果断收口]: 未核实的匿名电源轨等项如实记入 open_items 绝不涂绿，不用为了主观洁癖返工；单页就 submit_artifact 收口，全工程就转右手做 pcb-brief.yaml 吧？`,
          `└── [开始动手]: 下一条渲染复核 / 交接建档或 submit_artifact 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `0 硬伤果断收口。`,
        ].join("\n");
      }
      if (scenario === "audit:handoff_brief") {
        return [
          `收到系统通报。现在在右手 PCB 交接建档（${scene}），重点盯紧器件互斥归属和 archetype 别漏件重件：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [建档锚点]: ${scene}；活跃器件是否 100% 互斥归入模块、DNP 排除表和关键 layout_guidelines 是否齐备？`,
          `├── [歧义止损]: 共享电源轨退耦电容或匿名网归属只要拿不准，绝不靠容值武断瞎猜——标成 verified=false 记入 uncertain_items，一次性 ask_user 确认完再落盘 eda_pcb_save_brief 吧？`,
          `└── [开始动手]: 下一条查规范卡 / ask_user 或 eda_pcb_save_brief 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `归属零猜测，直接推进建档。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前终审 ${scene}（${detail}）。先只盯真正卡脖子的硬阻塞，别顺手去重构本来好好的模块：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [终审锚点]: ${scene}；三关里真正的硬伤有哪些？（${detail}），先把硬阻塞和轻微瑕疵分开。`,
        `├── [克制动刀 & 停损检查]:`,
        `│   ├── 处理边界: 确有出页/重叠/穿件/断网就用 eda_sch_tidy 或保拓扑一次修净，修完重跑同范围 eda_sch_audit 试试看？`,
        `│   └── 停损线: 清晰 90° 正交交叉、顶部朝上 GND 都是正常画法，就不纠结大拆重画了；未核实项如实写进 open_items 吧？`,
        `└── [开始动手]: 下一条保拓扑整修 / 复审或 submit_artifact 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓大放小，直接走下一步。`,
      ].join("\n");
    }

    case "orchestrator": {
      const sub = [
        t.activeSubsessions ? `活跃子会话=${t.activeSubsessions}` : "",
        t.pendingTasks ? `待派发=${t.pendingTasks}` : "",
      ].filter(Boolean).join("，") || scene;
      if (scenario === "orchestrator:subsession_callback") {
        return [
          `收到系统通报。子会话刚回报进展（${sub}），主会话只核关键交付结论和接口契约，别替子会话重算底层细节：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [回调锚点]: ${sub}；子会话有没有交出达标产物，还是带回了需要拍板的 plan_changes / 阻塞？`,
          `├── [干脆推进]: 选型达标就 lock 并派脚本，脚本达标看摘要就推进下一块（终审统一交 S4，不在主会话重复渲染审计），全工程过 S4 就 handoff_to_pcb 退场吧？`,
          `└── [开始动手]: 下一条 subsession(lock/dispatch/handoff_to_pcb) 或简报收尾。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `抓主线快推进。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前 SCH 编排现场：${sub}。当主脑最容易越界的，是在脑子里替选型或脚本把阻容数值、引脚细节全算一遍。把拆页边界和端口契约定清就行：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [编排锚点]: ${sub}；主会话此刻真正要拍板的是哪一件宏观推进（拆页规划 / 落盘 plan.yaml / 派发子会话）？`,
        `├── [守住边界 & 停损检查]: 单页控制在 15~45 颗甜点区，精细搜料和画图交子会话去做；关键架构取舍用 ask_user 一次性打包确认，派完就收尾等自动回调吧？`,
        `└── [开始动手]: 下一条 update_plan / subsession / ask_user 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓稳主线，直接执行。`,
      ].join("\n");
    }

    case "pcb_floorplan": {
      const sub = [
        t.activeSubsessions ? `活跃子会话=${t.activeSubsessions}` : "",
        t.pendingTasks ? `待派发=${t.pendingTasks}` : "",
      ].filter(Boolean).join("，") || scene;
      const routeDetail = [
        typeof t.unroutedCount === "number" ? `未连通=${t.unroutedCount}` : "",
        t.routingHints ? `诊断=${t.routingHints}` : "",
      ].filter(Boolean).join("，") || issues || sub;

      if (scenario === "pcb_floorplan:two_layer_gnd_only") {
        return [
          `收到系统通报。现在是 2 层板，非 GND 信号和电源已经全通、只剩 ${t.gndUnroutedCount} 条 GND 飞线了！别再拿粗地线一根根硬拉：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；2 层板非 GND 已 0 飞线，仅剩 ${t.gndUnroutedCount} 条 GND 飞线。`,
          `├── [2 层板接地正道]: 立刻调 pour.gnd_plane({ layers: [2] }, apply=true) 铺底层地铜闭环 90%+ 地焊盘，再查 cli.drc_ratlines_read 只补少数孤岛，是不是立竿见影？`,
          `└── [开始动手]: 直接执行 pour.gnd_plane({ layers: [2] }, apply=true)。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `立刻铺地闭环。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:zero_length_ratlines") {
        return [
          `收到系统通报。实板存在 ${t.zeroLengthCount} 处零长度飞线（${t.zeroLengthNets || "见回执"}），按先孔后线规则定点重连这几处断口即可：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；零长度飞线集中在：${t.zeroLengthNets || routeDetail}。`,
          `├── [先孔后线定点修]: 先落过孔再把走线端点对齐孔心，只修这几处断口，不盲目拆整网。`,
          `└── [开始动手]: 下一条定点修补或 cli.drc_ratlines_read 复核调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `定点接通，不折腾整网。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:route_nopath") {
        const failedPart = t.failedRouteNets ? `受阻网：${t.failedRouteNets}；` : "";
        return [
          `收到系统通报。实板布线报了 NoPath / 超预算（${failedPart}${routeDetail}），别拿原粗线宽硬撞：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；${failedPart}先看回执里的 routing_hints 与 bottleneck_diagnostics（${routeDetail}）。`,
          `├── [换策略不硬撞 & 停损检查]: 用 net_widths_mm/net_clearances_mm 局部降宽，或先 route.ripup_nets 拆 1~2 条拦路网；连撞 2 次就跑 analyze.bottleneck 查真实瓶颈，绝不手搓长斜线。`,
          `└── [开始动手]: 下一条降宽重布 / ripup / analyze.bottleneck 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看诊断换策略，直接动手。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:pack_conflict") {
        return [
          `收到系统通报。宏观拼板刚报了碰撞或排布问题（${issues || sub}），直接看整板色块图和 displacement_mm 调冲突块最直观：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [拼板锚点]: ${scene}；具体哪 1~2 个块碰撞、越界或被合法化器推偏了？（${issues || sub}）。`,
          `├── [宏观微调 & 停损检查]: 外露板边接口先用 pinned_world_pos_mm 钉稳在板边，确认有没有废弃旧块忘删（block_build delete），只调那 1~2 个冲突块的 seed 或旋转再跑 1 次 eda_pcb_block_pack 看图吧？`,
          `└── [开始动手]: 下一条 eda_pcb_block_pack / 清理旧块或定向返工调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看整板图调主冲突，直接试跑。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前 PCB 总编排与主施工现场：${sub}。宏观统筹抓大放小，实板施工先看诊断再出手：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [编排/施工锚点]: ${sub}；现在停在板框约束、局部成块调度、宏观拼板、跨块布线铺铜，还是终审打回的分级修复？`,
        `├── [边界与策略]: 难块派 pcb_layout，拼板收敛交 pcb_review 落盘；实板布线/铺铜/丝印/轻度返工用 route.*/via.*/pour.*/silk.*/cli_script 精准解决，重度结构缺陷退回沙盘重排。`,
        `└── [开始动手]: 下一条约束 / 拼板 / 布线铺铜 / 派发调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓稳节奏，直接动手。`,
      ].join("\n");
    }

    default: {
      const detail = issues || "先看看最新工具回执或用户诉求";
      return [
        `收到系统通报。眼下处理 ${scene}（${detail}）。先别在脑子里反复把所有备选分支推演一遍，挑最直接、最容易验证的一步先动手看看反馈。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在最关键的是什么情况？（${detail}），快速理清现状。`,
        `├── [最小试错 & 停损检查]: 先挑最稳妥的 1 步改法或查询跑一次，不在脑内来回推翻重算替代方案，拿到实测结果再决定下一步吧？`,
        `└── [开始动手]: 直接发出下一条工具调用（或向用户简洁确认）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `理顺了，直接动手。`,
      ].join("\n");
    }
  }
}

export function buildTailAnchor(
  state: CotTriggerState,
  telemetry: CotTelemetry,
  maxTokens = DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
): CotTailAnchor {
  const normRole = telemetry.role.trim().toLowerCase() || "general";
  const sysBriefing = buildSysBriefing(state, telemetry, maxTokens);
  const protocol = buildRoleProtocol(normRole, telemetry);
  const sys = `${sysBriefing}\n\n${protocol}`;
  const isRecovery = state === "CIRCUIT_BREAKER_32K" || state === "STALL_TIMEOUT";
  const assistant = isRecovery
    ? buildRecoveryAssistantAnchor(state, telemetry)
    : buildRoleAssistantAnchor(normRole, telemetry);
  const user = isRecovery
    ? "好，就按你刚定下的最小这一步直接动手，不用再回头推演刚才的分支了。"
    : "思路很清爽，就照你刚理顺的这个短节奏直接往下走，处理上面的最新回执并动手调工具吧。";
  return { state, sys, assistant, user };
}

export function buildPrefillPrefix(): string {
  return `<${COT_PLAN_TAG}>\n├── [现场锚点]: `;
}

// ---------------------------------------------------------------------------
// Prefill Static Blacklist, Error Classification & Lazy Probe
// ---------------------------------------------------------------------------

export function isStaticPrefillUnsupported(
  model: Pick<CotModelLike, "provider" | "api" | "baseUrl" | "id"> | undefined,
  thinkingEnabled: boolean,
): { unsupported: boolean; reason?: string } {
  if (!model) return { unsupported: true, reason: "no_model" };
  const api = (model.api || "").trim().toLowerCase();
  const provider = (model.provider || "").trim().toLowerCase();
  const baseUrl = (model.baseUrl || "").trim().toLowerCase();

  if (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  ) {
    return { unsupported: true, reason: "openai_responses_no_prefill" };
  }
  if (api.startsWith("google-")) {
    return { unsupported: true, reason: "google_api_no_prefill" };
  }
  if (provider === "amazon-bedrock" || api === "bedrock-converse-stream") {
    return { unsupported: true, reason: "bedrock_no_prefill" };
  }
  const isOfficialAnthropic =
    provider === "anthropic" ||
    (api === "anthropic-messages" && baseUrl.includes("api.anthropic.com"));
  if (isOfficialAnthropic && thinkingEnabled) {
    return { unsupported: true, reason: "anthropic_thinking_no_prefill" };
  }
  return { unsupported: false };
}

export function isPrefillRejectionError(
  errorMessage: string | undefined,
  httpStatus?: number,
): boolean {
  if (httpStatus === 400 || httpStatus === 422) {
    if (!errorMessage) return true;
    const lower = errorMessage.toLowerCase();
    // Exclude clearly unrelated 400 errors like context length overflow
    if (lower.includes("context_length") || lower.includes("maximum context")) return false;
    return true;
  }
  if (!errorMessage) return false;
  const lower = errorMessage.toLowerCase();
  if (lower.includes("prefill")) return true;
  if (lower.includes("final message") || lower.includes("last message") || lower.includes("must end with")) {
    return true;
  }
  const has400 = /\b400\b/.test(lower) || lower.includes("bad request") || lower.includes("invalid_request");
  if (has400 && (lower.includes("assistant") || lower.includes("role") || lower.includes("message"))) {
    return true;
  }
  return false;
}

function buildProbeEndpoint(model: CotModelLike): { url: string; kind: "openai" | "anthropic" } | null {
  const api = (model.api || "").trim().toLowerCase();
  const base = (model.baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) return null;
  if (api === "openai-completions") {
    const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
    return { url, kind: "openai" };
  }
  if (api === "anthropic-messages") {
    const url = /\/messages$/i.test(base)
      ? base
      : /\/v1$/i.test(base)
        ? `${base}/messages`
        : `${base}/v1/messages`;
    return { url, kind: "anthropic" };
  }
  return null;
}

export interface ProbePrefillOptions {
  thinkingEnabled: boolean;
  apiKey?: string;
  piHomeDir?: string | null;
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}

export async function probePrefillSupport(
  model: CotModelLike,
  opts: ProbePrefillOptions,
): Promise<CotPrefillProbeEntry | undefined> {
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();
  const key = buildPrefillCacheKey(model, opts.thinkingEnabled);
  const staticCheck = isStaticPrefillUnsupported(model, opts.thinkingEnabled);
  if (staticCheck.unsupported) {
    const entry: CotPrefillProbeEntry = {
      key,
      provider: model.provider,
      api: model.api,
      modelId: model.id,
      thinkingEnabled: opts.thinkingEnabled,
      status: "unsupported",
      reason: staticCheck.reason,
      probedAt: now,
      expiresAt: now + PREFILL_CACHE_TTL_MS,
    };
    upsertPrefillCacheEntry(opts.piHomeDir, entry);
    return entry;
  }

  const endpoint = buildProbeEndpoint(model);
  const fetchFn = opts.fetcher ?? globalThis.fetch;
  if (!endpoint || typeof fetchFn !== "function") return undefined;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(model.headers ?? {}),
  };
  if (endpoint.kind === "openai") {
    if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  } else {
    if (opts.apiKey) headers["x-api-key"] = opts.apiKey;
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";
  }

  const body =
    endpoint.kind === "openai"
      ? {
          model: model.id,
          max_tokens: 1,
          stream: false,
          messages: [
            { role: "user", content: "Reply ok." },
            { role: "assistant", content: "o" },
          ],
        }
      : {
          model: model.id,
          max_tokens: 1,
          messages: [
            { role: "user", content: [{ type: "text", text: "Reply ok." }] },
            { role: "assistant", content: [{ type: "text", text: "o" }] },
          ],
        };

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    if (res.ok) {
      let hasReasoning = false;
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        const firstChoice = Array.isArray(json.choices)
          ? (json.choices[0] as Record<string, unknown> | undefined)
          : undefined;
        const choiceMsg = firstChoice?.message as Record<string, unknown> | undefined;
        if (
          (choiceMsg && ("reasoning_content" in choiceMsg || "reasoning" in choiceMsg)) ||
          (Array.isArray(json.content) &&
            (json.content as Array<Record<string, unknown>>).some((b) => b?.type === "thinking"))
        ) {
          hasReasoning = true;
        }
      } catch {
        // treat valid 200 as supported_text
      }
      const entry: CotPrefillProbeEntry = {
        key,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        thinkingEnabled: opts.thinkingEnabled,
        status: hasReasoning || (opts.thinkingEnabled && model.reasoning) ? "supported_reasoning" : "supported_text",
        reason: "probe_ok",
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      };
      upsertPrefillCacheEntry(opts.piHomeDir, entry);
      return entry;
    }

    if (res.status === 400 || res.status === 422 || isPrefillRejectionError(text, res.status)) {
      const entry: CotPrefillProbeEntry = {
        key,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        thinkingEnabled: opts.thinkingEnabled,
        status: "unsupported",
        reason: `probe_http_${res.status}`,
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      };
      upsertPrefillCacheEntry(opts.piHomeDir, entry);
      return entry;
    }
    return undefined;
  } catch {
    // Transient network / timeout error: do not poison cache
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Context Tail Cleanup (Collapse/Drop Aborted Spin Fragments)
// ---------------------------------------------------------------------------

function isAbortedAssistantMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { role?: unknown; stopReason?: unknown };
  return m.role === "assistant" && m.stopReason === "aborted";
}

function isCircuitBreakerMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { role?: unknown; customType?: unknown };
  return m.role === "custom" && m.customType === COT_CIRCUIT_BREAKER_CUSTOM_TYPE;
}

/** Removes any `stopReason === "aborted"` assistant fragment that immediately precedes an
 *  `eda.cot.circuit_breaker` recovery message, leaving all earlier history untouched for KV cache. */
export function collapseAbortedTailFragments<T>(messages: readonly T[]): T[] | undefined {
  if (!Array.isArray(messages) || messages.length < 2) return undefined;
  let changed = false;
  const out: T[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (
      i + 1 < messages.length &&
      isAbortedAssistantMessage(messages[i]) &&
      isCircuitBreakerMessage(messages[i + 1])
    ) {
      changed = true;
      continue;
    }
    out.push(messages[i]);
  }
  return changed ? out : undefined;
}

// ---------------------------------------------------------------------------
// Wire-Level Payload Injection (All Supported Provider Protocols)
// ---------------------------------------------------------------------------

function shouldIncludeReasoningContent(model: CotModelLike): boolean {
  const provider = (model.provider || "").trim().toLowerCase();
  if (model.reasoning === true) return true;
  if (model.reasoning === false) return false;
  // OpenAI-compatible reasoning proxies (DeepSeek / OpenCode-Go / OpenRouter / vLLM / Moonshot / Qwen)
  // tolerate or require `reasoning_content: ""`; official OpenAI non-reasoning endpoints should omit it.
  return provider !== "openai";
}

function appendUserTextOpenAI(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: msg.content ? `${msg.content}\n\n${extraText}` : extraText,
    };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "text", text: extraText }],
    };
  }
  return { ...msg, content: extraText };
}

function appendUserTextAnthropic(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    const blocks: Array<Record<string, unknown>> = [];
    if (msg.content.trim().length > 0) blocks.push({ type: "text", text: msg.content });
    blocks.push({ type: "text", text: extraText });
    return { ...msg, content: blocks };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "text", text: extraText }],
    };
  }
  return { ...msg, content: [{ type: "text", text: extraText }] };
}

function appendUserTextResponses(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: [
        ...(msg.content ? [{ type: "input_text", text: msg.content }] : []),
        { type: "input_text", text: extraText },
      ],
    };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "input_text", text: extraText }],
    };
  }
  return { ...msg, content: [{ type: "input_text", text: extraText }] };
}

function appendUserTextGoogle(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  const parts = Array.isArray(msg.parts) ? [...msg.parts] : [];
  parts.push({ text: extraText });
  return { ...msg, parts };
}

export function capScriptMaxTokensPayload(
  payload: unknown,
  model: Pick<CotModelLike, "api"> | undefined,
  role: string,
  activeScriptBlock: boolean,
): Record<string, unknown> | undefined {
  if (
    role !== "script" ||
    !activeScriptBlock ||
    !model ||
    model.api !== "openai-completions" ||
    !payload ||
    typeof payload !== "object"
  ) {
    return undefined;
  }
  const p = payload as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  if (typeof p.max_tokens === "number" && p.max_tokens > 16384) {
    next = { ...(next ?? p), max_tokens: Math.min(p.max_tokens, 16384) };
  }
  if (typeof p.max_completion_tokens === "number" && p.max_completion_tokens > 16384) {
    next = { ...(next ?? p), max_completion_tokens: Math.min(p.max_completion_tokens, 16384) };
  }
  return next;
}

export function injectTailAnchorIntoPayload(
  payload: unknown,
  model: CotModelLike | undefined,
  anchor: CotTailAnchor,
  prefillText?: string,
): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || !model) return undefined;
  const p = payload as Record<string, unknown>;
  const api = (model.api || "").trim().toLowerCase();

  if (api === "openai-completions") {
    if (!Array.isArray(p.messages)) return undefined;
    const msgs = [...(p.messages as Array<Record<string, unknown>>)];
    const includeReasoningField = shouldIncludeReasoningContent(model);
    const sysMsg: Record<string, unknown> = { role: "system", content: anchor.sys };
    const astMsg: Record<string, unknown> = {
      role: "assistant",
      content: anchor.assistant,
      ...(includeReasoningField ? { reasoning_content: "" } : {}),
    };
    const userMsg: Record<string, unknown> = { role: "user", content: anchor.user };
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;

    if (last && last.role === "user") {
      // Place system -> assistant directly before the final user turn (merged with confirmation),
      // keeping strict role alternation and preserving prior N-1 turns untouched for KV cache.
      msgs.splice(msgs.length - 1, 1, sysMsg, astMsg, appendUserTextOpenAI(last, anchor.user));
    } else {
      msgs.push(sysMsg, astMsg, userMsg);
    }

    if (prefillText) {
      msgs.push({
        role: "assistant",
        content: prefillText,
        ...(includeReasoningField ? { reasoning_content: "" } : {}),
      });
    }
    return { ...p, messages: msgs };
  }

  if (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  ) {
    if (!Array.isArray(p.input)) return undefined;
    const input = [...(p.input as Array<Record<string, unknown>>)];
    const instructionRole = model.reasoning !== false ? "developer" : "system";
    const sysItem: Record<string, unknown> = { role: instructionRole, content: anchor.sys };
    const astItem: Record<string, unknown> = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: anchor.assistant, annotations: [] }],
      status: "completed",
    };
    const userItem: Record<string, unknown> = {
      role: "user",
      content: [{ type: "input_text", text: anchor.user }],
    };
    const last = input.length > 0 ? input[input.length - 1] : undefined;
    if (last && last.role === "user" && last.type !== "function_call_output") {
      input.splice(input.length - 1, 1, sysItem, astItem, appendUserTextResponses(last, anchor.user));
    } else {
      input.push(sysItem, astItem, userItem);
    }
    return { ...p, input };
  }

  if (api === "anthropic-messages") {
    if (!Array.isArray(p.messages)) return undefined;
    const msgs = [...(p.messages as Array<Record<string, unknown>>)];
    const statusText = `<system-status>\n${anchor.sys}\n</system-status>`;
    const astMsg: Record<string, unknown> = {
      role: "assistant",
      content: [{ type: "text", text: anchor.assistant }],
    };
    const userMsg: Record<string, unknown> = {
      role: "user",
      content: [{ type: "text", text: anchor.user }],
    };
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;

    if (last && last.role === "user") {
      // Merge <system-status> into the existing trailing user message (e.g. tool_result turn)
      // to guarantee zero consecutive `user` messages.
      msgs[msgs.length - 1] = appendUserTextAnthropic(last, statusText);
      msgs.push(astMsg, userMsg);
    } else {
      msgs.push(
        { role: "user", content: [{ type: "text", text: statusText }] },
        astMsg,
        userMsg,
      );
    }

    if (prefillText) {
      msgs.push({
        role: "assistant",
        content: [{ type: "text", text: prefillText }],
      });
    }
    return { ...p, messages: msgs };
  }

  if (api === "google-generative-ai" || api === "google-vertex") {
    if (!Array.isArray(p.contents)) return undefined;
    const contents = [...(p.contents as Array<Record<string, unknown>>)];
    const statusText = `<system-status>\n${anchor.sys}\n</system-status>`;
    const modelMsg: Record<string, unknown> = {
      role: "model",
      parts: [{ text: anchor.assistant }],
    };
    const userMsg: Record<string, unknown> = {
      role: "user",
      parts: [{ text: anchor.user }],
    };
    const last = contents.length > 0 ? contents[contents.length - 1] : undefined;

    if (last && last.role === "user") {
      contents[contents.length - 1] = appendUserTextGoogle(last, statusText);
      contents.push(modelMsg, userMsg);
    } else {
      contents.push(
        { role: "user", parts: [{ text: statusText }] },
        modelMsg,
        userMsg,
      );
    }
    return { ...p, contents };
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Tool Result Telemetry Extraction Helpers
// ---------------------------------------------------------------------------

function extractJsonObjectFromToolContent(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON text
      }
    }
  }
  return undefined;
}

function collectStringIssues(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    const s = value.trim();
    if (s) out.push(s);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) out.push(s);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const msg = obj.message ?? obj.detail ?? obj.reason ?? obj.summary ?? obj.label ?? obj.description;
        if (typeof msg === "string" && msg.trim()) out.push(msg.trim());
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Main Extension Registration: registerCotGuard
// ---------------------------------------------------------------------------

interface PendingRecoveryState {
  epoch: number;
  reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT";
  estTokens: number;
  elapsedSec: number;
  stallSec?: number;
  scopeKey: string;
}

interface ActiveRecoveryAnchorState {
  reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT";
  estTokens: number;
  elapsedSec: number;
  stallSec?: number;
  attempt: number;
  maxAttempts: number;
  scopeKey: string;
}

interface PendingPrefillRetryState {
  epoch: number;
  key: string;
  provider: string;
  modelId: string;
}

export function registerCotGuard(pi: ExtensionAPI, opts: RegisterCotGuardOptions) {
  const role = (opts.role || "general").trim().toLowerCase() || "general";
  const roleLabel = getRoleLabel(role);
  const maxAutoRecover = opts.maxAutoRecover ?? DEFAULT_MAX_AUTO_RECOVER;
  const softWarnTokens = opts.softWarnTokens ?? DEFAULT_SOFT_WARN_TOKENS;
  const rerunDelayMs = opts.rerunDelayMs ?? 50;
  const nowFn = opts.now ?? Date.now;

  let epoch = 0;

  // Streaming monitor state
  let streamingThinking = false;
  let thinkingStartedAt = 0;
  let estThinkingTokensFloat = 0;
  let abortedThisMessage = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let currentMessageCfg: EffectiveCotConfig | undefined;

  // Turn-to-turn telemetry & gating state
  let lastTurnUsageReasoning = 0;
  let lastTurnElapsedSec = 0;
  let lastToolName = "";
  let consecutiveSameToolCount = 0;
  let observedToolRework = false;
  let observedPhase: string | undefined;
  let observedBlockLabel: string | undefined;
  let observedPartCount: number | undefined;
  let observedRefsPreview: string | undefined;
  let observedIssues: string[] = [];
  let observedUnroutedCount: number | undefined;
  let observedDrcCount: number | undefined;
  let observedRoutingHints: string | undefined;
  let observedPendingParts: string | undefined;
  let observedActiveSubsessions: string | undefined;
  let observedPendingTasks: string | undefined;
  let observedScopeKey: string | undefined;
  let lastScriptScopeKey: string | undefined;
  let observedBlockedBySandbox = false;
  let observedSheetUninitialized = false;
  let observedIntraBlockCollisions: number | undefined;
  let observedPreviewRouteFailCount = 0;
  let observedMicroJudgeDefects: string | undefined;
  let observedLayerCount: number | undefined;
  let observedNonGndUnrouted: number | undefined;
  let observedGndUnrouted: number | undefined;
  let observedZeroLengthCount: number | undefined;
  let observedZeroLengthNets: string | undefined;
  let observedFailedRouteNets: string | undefined;
  let observedVerifyStatus: string | undefined;
  let observedAuditHardBlockers: number | undefined;
  let observedPackConflicts: number | undefined;

  // Circuit breaker & recovery state
  let pendingRecovery: PendingRecoveryState | null = null;
  let activeRecoveryAnchor: ActiveRecoveryAnchorState | null = null;
  const recoverAttemptsByScope = new Map<string, number>();

  // Prefill state
  const inFlightProbes = new Set<string>();
  const prefillDowngradeRetriedKeys = new Set<string>();
  let lastRequestUsedPrefill: {
    key: string;
    model: CotModelLike;
    thinkingEnabled: boolean;
  } | null = null;
  let lastProviderHttpStatus: number | undefined;
  let pendingPrefillRetry: PendingPrefillRetryState | null = null;

  function disarmThinkingTimers(): void {
    if (stallTimer) clearTimeout(stallTimer);
    if (hardTimer) clearTimeout(hardTimer);
    stallTimer = undefined;
    hardTimer = undefined;
  }

  function resetSessionState(): void {
    epoch += 1;
    disarmThinkingTimers();
    streamingThinking = false;
    thinkingStartedAt = 0;
    estThinkingTokensFloat = 0;
    abortedThisMessage = false;
    currentMessageCfg = undefined;
    lastTurnUsageReasoning = 0;
    lastTurnElapsedSec = 0;
    lastToolName = "";
    consecutiveSameToolCount = 0;
    observedToolRework = false;
    observedPhase = undefined;
    observedBlockLabel = undefined;
    observedPartCount = undefined;
    observedRefsPreview = undefined;
    observedIssues = [];
    observedUnroutedCount = undefined;
    observedDrcCount = undefined;
    observedRoutingHints = undefined;
    observedPendingParts = undefined;
    observedActiveSubsessions = undefined;
    observedPendingTasks = undefined;
    observedScopeKey = undefined;
    lastScriptScopeKey = undefined;
    observedBlockedBySandbox = false;
    observedSheetUninitialized = false;
    observedIntraBlockCollisions = undefined;
    observedPreviewRouteFailCount = 0;
    observedMicroJudgeDefects = undefined;
    observedLayerCount = undefined;
    observedNonGndUnrouted = undefined;
    observedGndUnrouted = undefined;
    observedZeroLengthCount = undefined;
    observedZeroLengthNets = undefined;
    observedFailedRouteNets = undefined;
    observedVerifyStatus = undefined;
    observedAuditHardBlockers = undefined;
    observedPackConflicts = undefined;
    pendingRecovery = null;
    activeRecoveryAnchor = null;
    recoverAttemptsByScope.clear();
    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;
    pendingPrefillRetry = null;
    prefillDowngradeRetriedKeys.clear();
  }

  function getLiveConfig(): EffectiveCotConfig {
    return resolveEffectiveCotConfig(role, opts.piHomeDir, opts.hardTimeoutOverrideMs);
  }

  function computeCurrentScopeKey(scriptTel?: ScriptActiveTelemetry): string {
    if (scriptTel?.scopeKey) return scriptTel.scopeKey;
    if (observedScopeKey) return observedScopeKey;
    const label = opts.moduleId || opts.taskId || opts.pageName || "default";
    return `${role}:${label}`;
  }

  function collectTelemetry(): { telemetry: CotTelemetry; scriptTel?: ScriptActiveTelemetry } {
    const scriptTel = opts.getScriptTelemetry?.();
    if (scriptTel && scriptTel.scopeKey !== lastScriptScopeKey) {
      if (lastScriptScopeKey !== undefined) {
        consecutiveSameToolCount = 0;
        observedToolRework = false;
        observedIssues = [];
      }
      lastScriptScopeKey = scriptTel.scopeKey;
    }

    const issueCount =
      scriptTel !== undefined
        ? scriptTel.issueCount
        : observedIssues.length > 0
          ? observedIssues.length
          : undefined;
    const issuesSummary =
      scriptTel?.issuesSummary || (observedIssues.length > 0 ? summarizeIssueList(observedIssues) : undefined);

    const telemetry: CotTelemetry = {
      role,
      roleLabel,
      taskLabel: opts.taskId || undefined,
      moduleId: opts.moduleId || undefined,
      pageName: opts.pageName || undefined,
      blockLabel: scriptTel?.blockLabel || observedBlockLabel,
      partCount: scriptTel?.partCount ?? observedPartCount,
      refsPreview: scriptTel?.refsPreview || observedRefsPreview,
      phase: scriptTel?.phase || observedPhase,
      issueCount,
      issuesSummary,
      attemptCount: scriptTel?.attemptCount ?? (consecutiveSameToolCount >= 2 ? consecutiveSameToolCount : undefined),
      prevCotTokens: activeRecoveryAnchor?.estTokens ?? (lastTurnUsageReasoning > 0 ? lastTurnUsageReasoning : undefined),
      prevElapsedSec: activeRecoveryAnchor?.elapsedSec ?? (lastTurnElapsedSec > 0 ? lastTurnElapsedSec : undefined),
      recoverAttempt: activeRecoveryAnchor?.attempt,
      maxRecover: activeRecoveryAnchor?.maxAttempts ?? maxAutoRecover,
      stallSec: activeRecoveryAnchor?.stallSec,
      scopeKey: computeCurrentScopeKey(scriptTel),
      unroutedCount: observedUnroutedCount,
      drcCount: observedDrcCount,
      routingHints: observedRoutingHints,
      pendingParts: observedPendingParts,
      activeSubsessions: observedActiveSubsessions,
      pendingTasks: observedPendingTasks,
      lastToolName: lastToolName || undefined,
      blockedBySandbox: observedBlockedBySandbox || undefined,
      sheetUninitialized: observedSheetUninitialized || undefined,
      intraBlockCollisions: observedIntraBlockCollisions,
      previewRouteFailCount: observedPreviewRouteFailCount > 0 ? observedPreviewRouteFailCount : undefined,
      microJudgeDefects: observedMicroJudgeDefects,
      layerCount: observedLayerCount,
      nonGndUnroutedCount: observedNonGndUnrouted,
      gndUnroutedCount: observedGndUnrouted,
      zeroLengthCount: observedZeroLengthCount,
      zeroLengthNets: observedZeroLengthNets,
      failedRouteNets: observedFailedRouteNets,
      verifyStatus: observedVerifyStatus,
      auditHardBlockerCount: observedAuditHardBlockers,
      packConflictCount: observedPackConflicts,
    };
    return { telemetry, scriptTel };
  }

  function resolveTriggerState(
    cfg: EffectiveCotConfig,
    scriptTel: ScriptActiveTelemetry | undefined,
    hasActiveConversation: boolean,
  ): CotTriggerState | null {
    // Circuit breaker recovery anchor applies regardless of role's normal CoT mode
    // (as long as the global circuitBreakerEnabled safety net is active).
    if (activeRecoveryAnchor && cfg.circuitBreakerEnabled) {
      return activeRecoveryAnchor.reason;
    }

    if (cfg.mode === "off") return null;

    const hasScriptRework = Boolean(
      scriptTel &&
        (scriptTel.lastSandboxClean === false ||
          scriptTel.hasReworkSignal ||
          scriptTel.attemptCount >= 2 ||
          scriptTel.phase === "review" ||
          scriptTel.issueCount > 0),
    );
    const hasRework = hasScriptRework || observedToolRework || consecutiveSameToolCount >= 2;
    const hasSoftWarn = lastTurnUsageReasoning >= softWarnTokens;

    if (cfg.mode === "gated") {
      if (hasRework) return "REWORK_GATED";
      if (hasSoftWarn) return "SOFT_WARN_16K";
      return null;
    }

    // "always" or "prefill": mount on every active turn
    if (hasRework) return "REWORK_GATED";
    if (hasSoftWarn) return "SOFT_WARN_16K";
    if (hasActiveConversation || Boolean(scriptTel) || Boolean(opts.taskId) || Boolean(opts.moduleId)) {
      return "NORMAL_ACTIVE";
    }
    return null;
  }

  function triggerBreaker(
    ctx: ExtensionContext,
    reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT",
    stallSec?: number,
  ): void {
    if (abortedThisMessage) return;
    if (ctx.signal?.aborted || ctx.isIdle?.()) return;
    abortedThisMessage = true;
    disarmThinkingTimers();
    const elapsedSec = Math.max(1, Math.round((nowFn() - thinkingStartedAt) / 1000));
    const estTokens = Math.round(estThinkingTokensFloat);
    const scriptTel = opts.getScriptTelemetry?.();
    const scopeKey = computeCurrentScopeKey(scriptTel);
    pendingRecovery = {
      epoch,
      reason,
      estTokens,
      elapsedSec,
      stallSec,
      scopeKey,
    };
    ctx.abort();
  }

  function scheduleLazyPrefillProbe(model: CotModelLike, thinkingEnabled: boolean, ctx: ExtensionContext): void {
    const key = buildPrefillCacheKey(model, thinkingEnabled);
    if (inFlightProbes.has(key)) return;
    inFlightProbes.add(key);
    void (async () => {
      try {
        let apiKey: string | undefined;
        try {
          apiKey = await ctx.modelRegistry?.getApiKeyForProvider?.(model.provider);
        } catch {
          apiKey = undefined;
        }
        await probePrefillSupport(model, {
          thinkingEnabled,
          apiKey,
          piHomeDir: opts.piHomeDir,
          fetcher: opts.probeFetcher,
          now: nowFn,
        });
      } finally {
        inFlightProbes.delete(key);
      }
    })();
  }

  // Lifecycle resets
  pi.on("session_start", resetSessionState);
  pi.on("session_before_switch", resetSessionState);
  pi.on("session_before_fork", resetSessionState);
  pi.on("session_tree", resetSessionState);
  pi.on("session_shutdown", resetSessionState);

  // 1. Context hook: drop trailing aborted assistant spin fragments immediately preceding breaker messages
  pi.on("context", (event) => {
    const nextMessages = collapseAbortedTailFragments(event.messages);
    if (!nextMessages) return;
    return { messages: nextMessages };
  });

  // 2. Tool result observer (read-only): extracts real telemetry & rework triggers for all roles
  pi.on("tool_result", (event) => {
    const toolName = event.toolName || "";
    const parsed = extractJsonObjectFromToolContent(event.content);
    const rawText = Array.isArray(event.content)
      ? event.content
          .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
          .join("\n")
      : "";

    if (WRITE_OR_VERIFY_TOOLS.has(toolName)) {
      if (toolName === lastToolName) consecutiveSameToolCount += 1;
      else consecutiveSameToolCount = 1;
      lastToolName = toolName;
    } else {
      lastToolName = toolName;
      consecutiveSameToolCount = 0;
    }

    const collected: string[] = [];
    let isRework = Boolean(event.isError);

    if (parsed) {
      if (parsed.ok === false) isRework = true;
      collectStringIssues(parsed.error, collected);
      collectStringIssues(parsed.errors, collected);
      collectStringIssues(parsed.issues, collected);

      const block = parsed.block && typeof parsed.block === "object" ? (parsed.block as Record<string, unknown>) : undefined;
      if (block) {
        if (typeof block.phase === "string") observedPhase = block.phase;
        if (typeof block.block_id === "number" && typeof block.total === "number") {
          observedBlockLabel = `Block ${block.block_id}/${block.total}`;
          observedScopeKey = `${role}:block:${block.block_id}`;
        }
        if (Array.isArray(block.refs) && block.refs.length > 0) {
          const refs = block.refs.filter((r): r is string => typeof r === "string");
          if (refs.length > 0) {
            observedPartCount = refs.length;
            observedRefsPreview = refs.slice(0, 8).join(", ");
          }
        }
        collectStringIssues(block.electrical_issues, collected);
        if (typeof block.review === "string" && block.review.trim()) {
          collected.push(block.review.trim());
          isRework = true;
        }
        if (block.phase === "review") isRework = true;
      }

      // SCH sandbox, edit, tidy & connect specific fields
      if (toolName === "eda_sch_place") {
        observedBlockedBySandbox = parsed.blocked_by_sandbox === true;
        if (parsed.title_block_ready === false) observedSheetUninitialized = true;
        if (parsed.clean === false || parsed.blocked_by_sandbox === true) {
          isRework = true;
          observedPhase = "sandbox";
        } else if (parsed.clean === true && parsed.ok === true && collected.length === 0) {
          isRework = false;
          observedPhase = "sandbox";
        }
      }
      if (toolName === "eda_sch_edit" || toolName === "eda_sch_tidy") {
        if (
          parsed.title_block_uninitialized === true ||
          parsed.auto_enlarge_available === false ||
          /明细表定义尚未就绪/.test(rawText)
        ) {
          observedSheetUninitialized = true;
          isRework = true;
        }
      }
      if (toolName === "eda_sch_connect") {
        const dj = parsed.draft_judge as Record<string, unknown> | undefined;
        if (dj) {
          collectStringIssues(dj.alerts, collected);
          if (typeof dj.status === "string" && dj.status !== "clean" && dj.status !== "ok") {
            isRework = true;
          }
        }
      }

      // Selection electrical verify signal
      if (toolName === "eda_sch_electrical_verify") {
        const status = String(parsed.overall_status ?? parsed.verdict ?? parsed.status ?? "").toUpperCase();
        if (status === "FAIL" || status === "UNKNOWN" || status === "PASS" || status === "WARN") {
          observedVerifyStatus = status;
          if (status === "FAIL" || status === "UNKNOWN") isRework = true;
        }
      }

      // Audit hard blockers signal
      if (toolName === "eda_sch_audit") {
        const summary = parsed.summary && typeof parsed.summary === "object"
          ? (parsed.summary as Record<string, unknown>)
          : undefined;
        if (summary) {
          const blockers = Array.isArray(summary.blockers) ? summary.blockers : [];
          const drcErr = typeof summary.drc_errors === "number" ? summary.drc_errors : 0;
          const bpHard = typeof summary.blueprint_hard_issues === "number" ? summary.blueprint_hard_issues : 0;
          observedAuditHardBlockers = blockers.length + drcErr + bpHard;
          observedDrcCount = drcErr;
          collectStringIssues(blockers, collected);
          if (observedAuditHardBlockers > 0) isRework = true;
        }
      }

      // PCB specific fields
      if (PCB_REWORK_TOOLS.has(toolName) || toolName === "eda_pcb_block_pack" || toolName === "eda_pcb_overview") {
        const modId =
          (typeof parsed.module_id === "string" && parsed.module_id) ||
          (typeof parsed.block_id === "string" && parsed.block_id) ||
          undefined;
        if (modId) {
          observedBlockLabel = modId;
          observedScopeKey = `${role}:${modId}`;
        }
        if (typeof parsed.copper_layers === "number" && parsed.copper_layers >= 2) {
          observedLayerCount = parsed.copper_layers;
        } else if (typeof parsed.layer_count === "number" && parsed.layer_count >= 2) {
          observedLayerCount = parsed.layer_count;
        } else if (Array.isArray(parsed.enabled_copper_layers) && parsed.enabled_copper_layers.length >= 2) {
          observedLayerCount = parsed.enabled_copper_layers.length;
        }
        if (Array.isArray(parsed.refs) && parsed.refs.length > 0) {
          const refs = parsed.refs.filter((r): r is string => typeof r === "string");
          if (refs.length > 0) {
            observedPartCount = refs.length;
            observedRefsPreview = refs.slice(0, 8).join(", ");
          }
        } else if (typeof parsed.part_count === "number" && parsed.part_count > 0) {
          observedPartCount = parsed.part_count;
        }
        // PCB block_build collisions & preview_route status
        if (typeof parsed.intra_block_collisions === "number") {
          observedIntraBlockCollisions = parsed.intra_block_collisions;
          if (parsed.intra_block_collisions > 0) isRework = true;
        }
        const pr = parsed.preview_route && typeof parsed.preview_route === "object"
          ? (parsed.preview_route as Record<string, unknown>)
          : undefined;
        if (pr && typeof pr.status === "string") {
          const st = pr.status.toLowerCase();
          if (st === "timeout" || st === "error" || st === "unavailable") {
            observedPreviewRouteFailCount += 1;
            isRework = true;
          } else if (st === "ok" || st === "routed" || st === "complete") {
            observedPreviewRouteFailCount = 0;
          }
        }
        // PCB block_pack conflicts
        if (toolName === "eda_pcb_block_pack") {
          const packCol =
            typeof parsed.collision_count === "number"
              ? parsed.collision_count
              : typeof parsed.collisions === "number"
                ? parsed.collisions
                : Array.isArray(parsed.collisions)
                  ? parsed.collisions.length
                  : 0;
          const outOfBounds = typeof parsed.out_of_bounds === "number" ? parsed.out_of_bounds : 0;
          observedPackConflicts = packCol + outOfBounds;
          if (observedPackConflicts > 0) isRework = true;
        }
        // PCB staged review / ratlines / zero-length / detailed_drc
        if (toolName === "eda_pcb_patch") {
          if (parsed.ready_to_land !== undefined || parsed.schematic_consistency !== undefined) {
            observedPhase = "staged_review";
          }
          const byNet = parsed.byNet && typeof parsed.byNet === "object"
            ? (parsed.byNet as Record<string, unknown>)
            : undefined;
          if (byNet) {
            let gndCnt = 0;
            let nonGndCnt = 0;
            for (const [netName, val] of Object.entries(byNet)) {
              const cnt = typeof val === "number" ? val : 0;
              if (cnt <= 0) continue;
              if (/^(?:A|P|D)?GND(?:_|$|\d)/i.test(netName.trim())) gndCnt += cnt;
              else nonGndCnt += cnt;
            }
            observedGndUnrouted = gndCnt;
            observedNonGndUnrouted = nonGndCnt;
          }
          const zlByNet = parsed.zeroLengthByNet && typeof parsed.zeroLengthByNet === "object"
            ? (parsed.zeroLengthByNet as Record<string, unknown>)
            : undefined;
          if (zlByNet) {
            const entries = Object.entries(zlByNet).filter(([, v]) => typeof v === "number" && v > 0);
            observedZeroLengthCount = entries.reduce((sum, [, v]) => sum + Number(v), 0);
            observedZeroLengthNets = entries.slice(0, 4).map(([k]) => k).join(", ") || undefined;
            if (observedZeroLengthCount > 0) isRework = true;
          } else {
            observedZeroLengthCount = undefined;
            observedZeroLengthNets = undefined;
          }
        }
        const mj = parsed.micro_judge as Record<string, unknown> | undefined;
        if (mj) {
          const mjIssues: string[] = [];
          collectStringIssues(mj.issues, mjIssues);
          collectStringIssues(mj.defects, mjIssues);
          collectStringIssues(mj.alerts, mjIssues);
          collected.push(...mjIssues);
          observedMicroJudgeDefects = mjIssues.length > 0 ? summarizeIssueList(mjIssues, 3, 120) : undefined;
          const verdict = String(mj.verdict ?? mj.status ?? "").toLowerCase();
          if (verdict === "fail" || verdict === "rework" || verdict === "needs_rework" || verdict === "needs_attention") {
            isRework = true;
          }
          if (mjIssues.length > 0) {
            isRework = true;
          }
        }
        const unrouted =
          typeof parsed.unrouted_count === "number"
            ? parsed.unrouted_count
            : typeof parsed.unrouted === "number"
              ? parsed.unrouted
              : typeof parsed.unroutedCount === "number"
                ? parsed.unroutedCount
                : undefined;
        if (unrouted !== undefined) {
          observedUnroutedCount = unrouted;
          if (unrouted > 0) isRework = true;
        }
        const drc =
          typeof parsed.drc_count === "number"
            ? parsed.drc_count
            : typeof parsed.violation_count === "number"
              ? parsed.violation_count
              : typeof parsed.errorCount === "number"
                ? parsed.errorCount
                : undefined;
        if (drc !== undefined) {
          observedDrcCount = drc;
          if (drc > 0) isRework = true;
        }
        if (Array.isArray(parsed.routing_hints) && parsed.routing_hints.length > 0) {
          const hints: string[] = [];
          collectStringIssues(parsed.routing_hints, hints);
          if (hints.length > 0) observedRoutingHints = summarizeIssueList(hints, 2, 120);
        }
        if (Array.isArray(parsed.failed_nets) && parsed.failed_nets.length > 0) {
          const fNets = parsed.failed_nets
            .map((x) => (typeof x === "string" ? x : typeof (x as Record<string, unknown>)?.net === "string" ? String((x as Record<string, unknown>).net) : ""))
            .filter(Boolean);
          observedFailedRouteNets = fNets.slice(0, 4).join(", ") || undefined;
          if (fNets.length > 0) isRework = true;
        } else if (/\bno[_\s-]?path\b/i.test(rawText)) {
          isRework = true;
          if (!collected.some((s) => /NoPath/i.test(s))) collected.push("存在 NoPath 布线受阻网络");
        } else if (toolName === "eda_pcb_dfm_check" || toolName === "eda_pcb_simulate") {
          const counts = (parsed.counts && typeof parsed.counts === "object"
            ? (parsed.counts as Record<string, unknown>)
            : null);
          const blockers = typeof counts?.blocker === "number" ? counts.blocker : 0;
          if (parsed.verdict === "fail" || blockers > 0) {
            isRework = true;
            const kindLabel = toolName === "eda_pcb_dfm_check" ? "DFM" : "后仿真/SI-PI";
            collected.push(`${kindLabel} 检出 ${blockers} 项阻断缺陷（建议路径：${String(parsed.recommended_repair_scope ?? "live_micro")}）`);
          }
        } else if (toolName === "eda_pcb_tool_run") {
          observedFailedRouteNets = undefined;
        }
      }

      // Audit / selection / orchestrator extras
      if (typeof parsed.pending_parts === "string") observedPendingParts = truncateText(parsed.pending_parts, 120);
      if (typeof parsed.active_subsessions === "string") observedActiveSubsessions = truncateText(parsed.active_subsessions, 120);
      if (typeof parsed.pending_tasks === "string") observedPendingTasks = truncateText(parsed.pending_tasks, 120);
    } else if (PCB_REWORK_TOOLS.has(toolName) && /\bno[_\s-]?path\b/i.test(rawText)) {
      isRework = true;
      collected.push("存在 NoPath 布线受阻网络");
    }

    if (collected.length > 0) isRework = true;
    observedToolRework = isRework;
    observedIssues = collected;
  });

  // 3. Track provider HTTP status for accurate runtime 400 prefill downgrade
  pi.on("after_provider_response", (ev) => {
    lastProviderHttpStatus = ev.status;
  });

  // 4. Streaming thinking monitor & 32k token / stall / hard timeout circuit breaker
  pi.on("message_update", (ev, ctx) => {
    const type = ev.assistantMessageEvent.type;
    if (type !== "thinking_start" && type !== "thinking_delta") {
      if (type === "text_start" || type === "toolcall_start" || type === "done" || type === "error") {
        disarmThinkingTimers();
        streamingThinking = false;
      }
      return;
    }

    if (!streamingThinking) {
      currentMessageCfg = getLiveConfig();
      if (!currentMessageCfg.circuitBreakerEnabled) {
        disarmThinkingTimers();
        return;
      }
      streamingThinking = true;
      thinkingStartedAt = nowFn();
      estThinkingTokensFloat = 0;
      abortedThisMessage = false;

      const startEpoch = epoch;
      const hardMs = currentMessageCfg.hardTimeoutMs;
      if (Number.isFinite(hardMs) && hardMs > 0) {
        hardTimer = setTimeout(() => {
          hardTimer = undefined;
          if (startEpoch !== epoch || !streamingThinking) return;
          triggerBreaker(ctx, "STALL_TIMEOUT", Math.round(hardMs / 1000));
        }, hardMs);
        hardTimer.unref?.();
      }
    }

    const cfg = currentMessageCfg ?? getLiveConfig();
    if (!cfg.circuitBreakerEnabled) {
      disarmThinkingTimers();
      return;
    }

    if (type === "thinking_delta") {
      const delta = (ev.assistantMessageEvent as { delta?: unknown }).delta;
      if (typeof delta === "string" && delta.length > 0) {
        estThinkingTokensFloat += estimateThinkingTokensFloat(delta);
      }
    }

    // Refresh silent-stall timer on every thinking event
    if (stallTimer) clearTimeout(stallTimer);
    const stallMs = cfg.stallTimeoutMs;
    if (Number.isFinite(stallMs) && stallMs > 0) {
      const turnEpoch = epoch;
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (turnEpoch !== epoch || !streamingThinking) return;
        triggerBreaker(ctx, "STALL_TIMEOUT", Math.round(stallMs / 1000));
      }, stallMs);
      stallTimer.unref?.();
    }

    // Primary 32k token ceiling check
    if (!abortedThisMessage && Math.round(estThinkingTokensFloat) >= cfg.circuitBreakerMaxTokens) {
      triggerBreaker(ctx, "CIRCUIT_BREAKER_32K");
    }
  });

  pi.on("tool_execution_start", () => {
    disarmThinkingTimers();
    streamingThinking = false;
  });

  // 5. Message completion: record real reasoning usage & handle runtime 400 prefill downgrade
  pi.on("message_end", (ev) => {
    disarmThinkingTimers();
    const estThisTurn = Math.round(estThinkingTokensFloat);
    const elapsedThisTurn = thinkingStartedAt > 0 ? Math.max(1, Math.round((nowFn() - thinkingStartedAt) / 1000)) : 0;
    streamingThinking = false;
    thinkingStartedAt = 0;
    estThinkingTokensFloat = 0;
    abortedThisMessage = false;
    currentMessageCfg = undefined;

    const msg = ev.message as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
      durationMs?: number;
      usage?: { reasoning?: number; output?: number };
    } | undefined;

    if (!msg || msg.role !== "assistant") return;

    const reportedReasoning =
      typeof msg.usage?.reasoning === "number" && Number.isFinite(msg.usage.reasoning) && msg.usage.reasoning > 0
        ? msg.usage.reasoning
        : estThisTurn;
    lastTurnUsageReasoning = reportedReasoning;
    lastTurnElapsedSec =
      typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > 0
        ? Math.max(1, Math.round(msg.durationMs / 1000))
        : elapsedThisTurn;

    if (msg.stopReason === "toolUse" || msg.stopReason === "stop") {
      // Model converged cleanly -> reset recovery state for active scope
      const scopeKey = computeCurrentScopeKey(opts.getScriptTelemetry?.());
      recoverAttemptsByScope.delete(scopeKey);
      activeRecoveryAnchor = null;
      lastRequestUsedPrefill = null;
      lastProviderHttpStatus = undefined;
      return;
    }

    if (
      msg.stopReason === "error" &&
      lastRequestUsedPrefill &&
      isPrefillRejectionError(msg.errorMessage, lastProviderHttpStatus)
    ) {
      const used = lastRequestUsedPrefill;
      lastRequestUsedPrefill = null;
      lastProviderHttpStatus = undefined;
      const now = nowFn();
      upsertPrefillCacheEntry(opts.piHomeDir, {
        key: used.key,
        provider: used.model.provider,
        api: used.model.api,
        modelId: used.model.id,
        thinkingEnabled: used.thinkingEnabled,
        status: "unsupported",
        reason: "runtime_400_downgrade",
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      });
      if (!prefillDowngradeRetriedKeys.has(used.key)) {
        prefillDowngradeRetriedKeys.add(used.key);
        pendingPrefillRetry = {
          epoch,
          key: used.key,
          provider: used.model.provider,
          modelId: used.model.id,
        };
      }
      return;
    }

    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;
  });

  // 6. Agent end: seamless auto-rerun on 32k/stall circuit breaker (max 2 attempts) or prefill 400 downgrade
  pi.on("agent_end", (ev) => {
    disarmThinkingTimers();
    streamingThinking = false;

    const msgs = Array.isArray(ev.messages) ? ev.messages : [];
    const lastMsg = msgs.length > 0 ? (msgs[msgs.length - 1] as { stopReason?: string } | undefined) : undefined;

    if (pendingRecovery && pendingRecovery.epoch === epoch) {
      const rec = pendingRecovery;
      pendingRecovery = null;
      if (lastMsg?.stopReason === "aborted") {
        const cfg = getLiveConfig();
        if (!cfg.circuitBreakerEnabled) return;
        const prevAttempts = recoverAttemptsByScope.get(rec.scopeKey) ?? 0;
        const scheduledEpoch = epoch;

        if (prevAttempts < maxAutoRecover) {
          const nextAttempt = prevAttempts + 1;
          recoverAttemptsByScope.set(rec.scopeKey, nextAttempt);
          activeRecoveryAnchor = {
            reason: rec.reason,
            estTokens: rec.estTokens,
            elapsedSec: rec.elapsedSec,
            stallSec: rec.stallSec,
            attempt: nextAttempt,
            maxAttempts: maxAutoRecover,
            scopeKey: rec.scopeKey,
          };
          const content =
            rec.reason === "STALL_TIMEOUT"
              ? `思考流静默超过 ${rec.stallSec ?? Math.round(cfg.stallTimeoutMs / 1000)}s 未返回新内容（累计约 ${formatInt(rec.estTokens)} tokens），已自动中断并启动第 ${nextAttempt}/${maxAutoRecover} 次收敛续跑。`
              : `单步思考已达约 ${formatInt(rec.estTokens)} tokens（耗时 ${rec.elapsedSec}s），触发 32k 思考熔断。系统已清理残缺草稿并注入收敛骨架，正在自动执行第 ${nextAttempt}/${maxAutoRecover} 次重跑。`;

          const t = setTimeout(() => {
            if (scheduledEpoch !== epoch) return;
            pi.sendMessage(
              {
                customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
                content,
                display: true,
                details: {
                  reason: rec.reason,
                  estTokens: rec.estTokens,
                  elapsedSec: rec.elapsedSec,
                  attempt: nextAttempt,
                  maxAttempts: maxAutoRecover,
                  scopeKey: rec.scopeKey,
                  autoRerun: true,
                },
              },
              { triggerTurn: true },
            );
          }, rerunDelayMs);
          t.unref?.();
          return;
        }

        // Reached auto-rerun ceiling: pause cleanly without infinite token burn
        activeRecoveryAnchor = null;
        const content =
          `已连续自动熔断重跑 ${maxAutoRecover} 次仍触发思考自旋（本轮约 ${formatInt(rec.estTokens)} tokens，耗时 ${rec.elapsedSec}s），为避免继续无效消耗已安全暂停。建议核对当前阻塞点、切换兼容路径或手动确认下一步。`;
        const t = setTimeout(() => {
          if (scheduledEpoch !== epoch) return;
          pi.sendMessage(
            {
              customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
              content,
              display: true,
              details: {
                reason: rec.reason,
                estTokens: rec.estTokens,
                elapsedSec: rec.elapsedSec,
                attempt: prevAttempts,
                maxAttempts: maxAutoRecover,
                scopeKey: rec.scopeKey,
                autoRerun: false,
              },
            },
            { triggerTurn: false },
          );
        }, rerunDelayMs);
        t.unref?.();
        return;
      }
    }

    if (pendingPrefillRetry && pendingPrefillRetry.epoch === epoch) {
      const retry = pendingPrefillRetry;
      pendingPrefillRetry = null;
      if (lastMsg?.stopReason === "error") {
        const scheduledEpoch = epoch;
        const t = setTimeout(() => {
          if (scheduledEpoch !== epoch) return;
          pi.sendMessage(
            {
              customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
              content: "当前渠道不支持末尾预填充（返回 400），已自动缓存标记为不支持并降级为三段尾锚重试。",
              display: true,
              details: {
                reason: "PREFILL_DOWNGRADE",
                provider: retry.provider,
                modelId: retry.modelId,
                autoRerun: true,
              },
            },
            { triggerTurn: true },
          );
        }, rerunDelayMs);
        t.unref?.();
      }
    }
  });

  // 7. Wire-level payload injection (zero history mutation, zero system-prompt mutation)
  pi.on("before_provider_request", (ev, ctx) => {
    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;

    const model = ctx.model as CotModelLike | undefined;
    const { telemetry, scriptTel } = collectTelemetry();

    // Step A: Extend active micro-block max_tokens runaway cap to openai-completions
    let workingPayload: unknown = ev.payload;
    const capped = capScriptMaxTokensPayload(workingPayload, model, role, Boolean(scriptTel));
    if (capped) workingPayload = capped;

    // Step B: Decide whether to inject Layer 2 dynamic 3-segment tail anchor
    const cfg = getLiveConfig();
    const pObj = workingPayload && typeof workingPayload === "object" ? (workingPayload as Record<string, unknown>) : undefined;
    const hasActiveConversation = Boolean(
      pObj &&
        ((Array.isArray(pObj.messages) && pObj.messages.length > 0) ||
          (Array.isArray(pObj.input) && pObj.input.length > 0) ||
          (Array.isArray(pObj.contents) && pObj.contents.length > 0)),
    );
    const triggerState = resolveTriggerState(cfg, scriptTel, hasActiveConversation);
    if (!triggerState) {
      return capped ? workingPayload : undefined;
    }

    const anchor = buildTailAnchor(triggerState, telemetry, cfg.circuitBreakerMaxTokens);

    // Step C: Optional Layer 3 Prefill (only when mode === "prefill" & verified supported)
    let prefillText: string | undefined;
    if (cfg.mode === "prefill" && model) {
      const thinkingEnabled = Boolean(ctx.thinkingLevel && ctx.thinkingLevel !== "off");
      const staticCheck = isStaticPrefillUnsupported(model, thinkingEnabled);
      const key = buildPrefillCacheKey(model, thinkingEnabled);
      if (staticCheck.unsupported) {
        if (!getCachedPrefillEntry(opts.piHomeDir, key, nowFn())) {
          const now = nowFn();
          upsertPrefillCacheEntry(opts.piHomeDir, {
            key,
            provider: model.provider,
            api: model.api,
            modelId: model.id,
            thinkingEnabled,
            status: "unsupported",
            reason: staticCheck.reason,
            probedAt: now,
            expiresAt: now + PREFILL_CACHE_TTL_MS,
          });
        }
      } else {
        const cached = getCachedPrefillEntry(opts.piHomeDir, key, nowFn());
        if (!cached) {
          // Non-blocking background lazy probe (never stalls current first request)
          scheduleLazyPrefillProbe(model, thinkingEnabled, ctx);
        } else if (cached.status === "supported_reasoning" || cached.status === "supported_text") {
          prefillText = buildPrefillPrefix();
          lastRequestUsedPrefill = { key, model, thinkingEnabled };
        }
      }
    }

    const injected = injectTailAnchorIntoPayload(workingPayload, model, anchor, prefillText);
    if (injected) return injected;
    return capped ? workingPayload : undefined;
  });

  return {
    getState() {
      const { telemetry } = collectTelemetry();
      return {
        epoch,
        telemetry,
        activeRecoveryAnchor,
        lastTurnUsageReasoning,
        consecutiveSameToolCount,
        observedToolRework,
        recoverAttempts: Object.fromEntries(recoverAttemptsByScope.entries()),
      };
    },
  };
}
