import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import type { getDb } from "@/lib/db";
import {
  ADVISOR_CAPABLE_ROLES,
  DEFAULT_AGENT_HARNESS_CONFIG,
  DEFAULT_COT_INJECTION_BY_ROLE,
  DEFAULT_EARLY_COMPACT_ROLES,
  DEFAULT_ROLE_ADVISOR_CONFIG,
  type AdvisorMode,
  type AdvisorReviewSchedule,
  type AgentAdvisorConfigFile,
  type AgentCotConfigFile,
  type AgentHarnessConfig,
  type AgentHarnessConfigFile,
  type AgentRole,
  type CotInjectionMode,
  type CotPrefillCacheFile,
  type CotPrefillProbeEntry,
  type RoleAdvisorConfig,
  type RoleAdvisorPref,
} from "./types";

export {
  ADVISOR_CAPABLE_ROLES,
  DEFAULT_AGENT_HARNESS_CONFIG,
  DEFAULT_COT_INJECTION_BY_ROLE,
  DEFAULT_EARLY_COMPACT_ROLES,
  DEFAULT_ROLE_ADVISOR_CONFIG,
  type AdvisorMode,
  type AdvisorReviewSchedule,
  type AgentAdvisorConfigFile,
  type AgentCotConfigFile,
  type AgentHarnessConfig,
  type AgentHarnessConfigFile,
  type CotInjectionMode,
  type CotPrefillCacheFile,
  type CotPrefillProbeEntry,
  type RoleAdvisorConfig,
  type RoleAdvisorPref,
};

type PinionDb = Awaited<ReturnType<typeof getDb>>;

export const AGENT_ROLE_MODELS_KEY = "agent_role_models";
export const AGENT_ROLE_MODEL_PRESETS_KEY = "agent_role_model_presets";
export const AGENT_COT_CIRCUIT_BREAKER_KEY = "agent_cot_circuit_breaker";
export const AGENT_ADVISOR_GLOBAL_ENABLED_KEY = "agent_advisor_global_enabled";
export const AGENT_HARNESS_CONFIG_KEY = "agent_harness_config";

export const AGENT_COT_CONFIG_FILENAME = "agent-cot-config.json";
export const COT_PREFILL_CACHE_FILENAME = "cot-prefill-cache.json";
export const AGENT_ADVISOR_CONFIG_FILENAME = "agent-advisor-config.json";
export const AGENT_HARNESS_CONFIG_FILENAME = "agent-harness-config.json";

export const VALID_COT_INJECTION_MODES = new Set<CotInjectionMode>([
  "off",
  "gated",
  "always",
  "prefill",
]);

export const VALID_ADVISOR_MODES = new Set<AdvisorMode>([
  "off",
  "tool",
  "proactive",
  "hybrid",
]);

export const VALID_ADVISOR_SCHEDULES = new Set<AdvisorReviewSchedule>([
  "steps",
  "time",
]);

const ADVISOR_MIN_STEPS = 1;
const ADVISOR_MAX_STEPS = 200;
const ADVISOR_MIN_DURATION_MS = 1_000;
const ADVISOR_MAX_DURATION_MS = 86_400_000;
const HARNESS_MIN_COMPACT_RATIO = 0.35;
const HARNESS_MAX_COMPACT_RATIO = 0.90;

const DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS = 32768;
const DEFAULT_STALL_TIMEOUT_MS = 90000;
const DEFAULT_HARD_TIMEOUT_MS = 360000;

const VALID_PREFILL_STATUSES = new Set<CotPrefillProbeEntry["status"]>([
  "supported_reasoning",
  "supported_text",
  "unsupported",
]);

export interface AgentRoleModelPreset {
  id: string;
  name: string;
  roleModels: AgentRoleModelsMap;
  updatedAt: number;
}

export interface AgentRoleModelPresetsStore {
  activePresetId: string | null;
  presets: AgentRoleModelPreset[];
}

export const ALL_AGENT_ROLES: AgentRole[] = [
  "orchestrator",
  "selection",
  "library",
  "script",
  "audit",
  "general",
  "pcb_handoff",
  "pcb_floorplan",
  "pcb_layout",
  "pcb_review",
  "pcb_silkscreen",
];

export const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export interface RoleModelPref {
  provider: string;
  modelId: string;
  thinkingLevel?: string;
  cotInjection?: CotInjectionMode;
  advisor?: RoleAdvisorPref;
}

export type AgentRoleModelsMap = Partial<Record<AgentRole, RoleModelPref>>;

const ALL_AGENT_ROLE_SET = new Set<string>(ALL_AGENT_ROLES);

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

export function sanitizeRoleAdvisorPref(raw: unknown): RoleAdvisorPref | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const e = raw as Record<string, unknown>;
  const enabled = Boolean(e.enabled);
  const provider = typeof e.provider === "string" ? e.provider.trim() : "";
  const modelId = typeof e.modelId === "string" ? e.modelId.trim() : "";
  const thinkingLevel =
    typeof e.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(e.thinkingLevel.trim())
      ? e.thinkingLevel.trim()
      : undefined;
  const rawMode = typeof e.mode === "string" ? e.mode.trim() : "";
  const mode: AdvisorMode = VALID_ADVISOR_MODES.has(rawMode as AdvisorMode)
    ? (rawMode as AdvisorMode)
    : DEFAULT_ROLE_ADVISOR_CONFIG.mode;
  const rawSchedule = typeof e.reviewSchedule === "string" ? e.reviewSchedule.trim() : "";
  const reviewSchedule: AdvisorReviewSchedule = VALID_ADVISOR_SCHEDULES.has(
    rawSchedule as AdvisorReviewSchedule,
  )
    ? (rawSchedule as AdvisorReviewSchedule)
    : DEFAULT_ROLE_ADVISOR_CONFIG.reviewSchedule;
  const reviewEverySteps = clampInt(
    e.reviewEverySteps,
    ADVISOR_MIN_STEPS,
    ADVISOR_MAX_STEPS,
    DEFAULT_ROLE_ADVISOR_CONFIG.reviewEverySteps,
  );
  const reviewIntervalMs = clampInt(
    e.reviewIntervalMs,
    ADVISOR_MIN_DURATION_MS,
    ADVISOR_MAX_DURATION_MS,
    DEFAULT_ROLE_ADVISOR_CONFIG.reviewIntervalMs,
  );
  const stallTriggerEnabled =
    typeof e.stallTriggerEnabled === "boolean"
      ? e.stallTriggerEnabled
      : DEFAULT_ROLE_ADVISOR_CONFIG.stallTriggerEnabled;
  const timeoutMs = clampInt(
    e.timeoutMs,
    ADVISOR_MIN_DURATION_MS,
    ADVISOR_MAX_DURATION_MS,
    DEFAULT_ROLE_ADVISOR_CONFIG.timeoutMs,
  );

  const hasNonDefaultConfig =
    enabled ||
    Boolean(provider) ||
    Boolean(modelId) ||
    Boolean(thinkingLevel) ||
    mode !== DEFAULT_ROLE_ADVISOR_CONFIG.mode ||
    reviewSchedule !== DEFAULT_ROLE_ADVISOR_CONFIG.reviewSchedule ||
    reviewEverySteps !== DEFAULT_ROLE_ADVISOR_CONFIG.reviewEverySteps ||
    reviewIntervalMs !== DEFAULT_ROLE_ADVISOR_CONFIG.reviewIntervalMs ||
    stallTriggerEnabled !== DEFAULT_ROLE_ADVISOR_CONFIG.stallTriggerEnabled ||
    timeoutMs !== DEFAULT_ROLE_ADVISOR_CONFIG.timeoutMs;

  if (!hasNonDefaultConfig) return undefined;

  return {
    enabled,
    provider,
    modelId,
    ...(thinkingLevel ? { thinkingLevel } : {}),
    mode,
    reviewSchedule,
    reviewEverySteps,
    reviewIntervalMs,
    stallTriggerEnabled,
    timeoutMs,
  };
}

export function sanitizeAgentHarnessConfig(raw: unknown): AgentHarnessConfig {
  const defaults: AgentHarnessConfig = {
    windowFreezeEnabled: DEFAULT_AGENT_HARNESS_CONFIG.windowFreezeEnabled,
    earlyCompactEnabled: DEFAULT_AGENT_HARNESS_CONFIG.earlyCompactEnabled,
    earlyCompactRatio: DEFAULT_AGENT_HARNESS_CONFIG.earlyCompactRatio,
    earlyCompactRoles: [...DEFAULT_EARLY_COMPACT_ROLES],
    constraintLedgerEnabled: DEFAULT_AGENT_HARNESS_CONFIG.constraintLedgerEnabled,
    prefixTelemetryEnabled: DEFAULT_AGENT_HARNESS_CONFIG.prefixTelemetryEnabled,
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return defaults;
  const e = raw as Record<string, unknown>;

  let earlyCompactRatio = defaults.earlyCompactRatio;
  if (typeof e.earlyCompactRatio === "number" && Number.isFinite(e.earlyCompactRatio)) {
    const clamped = Math.min(
      HARNESS_MAX_COMPACT_RATIO,
      Math.max(HARNESS_MIN_COMPACT_RATIO, e.earlyCompactRatio),
    );
    earlyCompactRatio = Math.round(clamped * 100) / 100;
  }

  let earlyCompactRoles = defaults.earlyCompactRoles;
  if (Array.isArray(e.earlyCompactRoles)) {
    const seen = new Set<string>();
    const cleaned: string[] = [];
    for (const item of e.earlyCompactRoles) {
      if (typeof item !== "string") continue;
      const norm = item.trim().toLowerCase();
      if (!norm || !ALL_AGENT_ROLE_SET.has(norm) || seen.has(norm)) continue;
      seen.add(norm);
      cleaned.push(norm);
    }
    earlyCompactRoles = cleaned;
  }

  return {
    windowFreezeEnabled:
      typeof e.windowFreezeEnabled === "boolean"
        ? e.windowFreezeEnabled
        : defaults.windowFreezeEnabled,
    earlyCompactEnabled:
      typeof e.earlyCompactEnabled === "boolean"
        ? e.earlyCompactEnabled
        : defaults.earlyCompactEnabled,
    earlyCompactRatio,
    earlyCompactRoles,
    constraintLedgerEnabled:
      typeof e.constraintLedgerEnabled === "boolean"
        ? e.constraintLedgerEnabled
        : defaults.constraintLedgerEnabled,
    prefixTelemetryEnabled:
      typeof e.prefixTelemetryEnabled === "boolean"
        ? e.prefixTelemetryEnabled
        : defaults.prefixTelemetryEnabled,
  };
}

export function sanitizeRoleModelsMap(raw: unknown): AgentRoleModelsMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: AgentRoleModelsMap = {};

  for (const role of ALL_AGENT_ROLES) {
    const entry = rec[role];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const provider = typeof e.provider === "string" ? e.provider.trim() : "";
    const modelId = typeof e.modelId === "string" ? e.modelId.trim() : "";
    const thinking =
      typeof e.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(e.thinkingLevel.trim())
        ? e.thinkingLevel.trim()
        : undefined;
    const rawCot = typeof e.cotInjection === "string" ? e.cotInjection.trim() : "";
    const cotInjection = VALID_COT_INJECTION_MODES.has(rawCot as CotInjectionMode)
      ? (rawCot as CotInjectionMode)
      : undefined;
    const advisor = sanitizeRoleAdvisorPref(e.advisor);
    if (!modelId && !provider && !thinking && !cotInjection && !advisor) continue;
    out[role] = {
      provider,
      modelId,
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(cotInjection ? { cotInjection } : {}),
      ...(advisor ? { advisor } : {}),
    };
  }
  return out;
}

export function readAgentRoleModels(db: PinionDb): AgentRoleModelsMap {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, AGENT_ROLE_MODELS_KEY))
    .get();
  if (!row?.value) return {};
  try {
    return sanitizeRoleModelsMap(JSON.parse(row.value));
  } catch {
    return {};
  }
}

export function writeAgentRoleModels(db: PinionDb, raw: unknown): AgentRoleModelsMap {
  const cleaned = sanitizeRoleModelsMap(raw);
  const value = JSON.stringify(cleaned);
  db.insert(settingsTable)
    .values({ key: AGENT_ROLE_MODELS_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
  return cleaned;
}

export function readCotCircuitBreakerEnabled(db: PinionDb): boolean {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, AGENT_COT_CIRCUIT_BREAKER_KEY))
    .get();
  if (!row?.value) return true;
  const trimmed = row.value.trim().toLowerCase();
  if (trimmed === "false" || trimmed === "0") return false;
  if (trimmed === "true" || trimmed === "1") return true;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (typeof parsed === "boolean") return parsed;
    if (parsed && typeof parsed === "object" && "enabled" in parsed) {
      const enabled = (parsed as { enabled?: unknown }).enabled;
      if (typeof enabled === "boolean") return enabled;
    }
  } catch {
    // Fallback to safe default
  }
  return true;
}

export function writeCotCircuitBreakerEnabled(db: PinionDb, enabled: boolean): boolean {
  const normalized = Boolean(enabled);
  const value = JSON.stringify(normalized);
  db.insert(settingsTable)
    .values({ key: AGENT_COT_CIRCUIT_BREAKER_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
  return normalized;
}

export function readAdvisorGlobalEnabled(db: PinionDb): boolean {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, AGENT_ADVISOR_GLOBAL_ENABLED_KEY))
    .get();
  if (!row?.value) return false;
  const trimmed = row.value.trim().toLowerCase();
  if (trimmed === "true" || trimmed === "1") return true;
  if (trimmed === "false" || trimmed === "0") return false;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (typeof parsed === "boolean") return parsed;
    if (parsed && typeof parsed === "object" && "enabled" in parsed) {
      const enabled = (parsed as { enabled?: unknown }).enabled;
      if (typeof enabled === "boolean") return enabled;
    }
  } catch {
    // Fallback to safe default (off)
  }
  return false;
}

export function writeAdvisorGlobalEnabled(db: PinionDb, enabled: boolean): boolean {
  const normalized = Boolean(enabled);
  const value = JSON.stringify(normalized);
  db.insert(settingsTable)
    .values({ key: AGENT_ADVISOR_GLOBAL_ENABLED_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
  return normalized;
}

export function readAgentHarnessConfig(db: PinionDb): AgentHarnessConfig {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, AGENT_HARNESS_CONFIG_KEY))
    .get();
  if (!row?.value) return sanitizeAgentHarnessConfig(null);
  try {
    return sanitizeAgentHarnessConfig(JSON.parse(row.value));
  } catch {
    return sanitizeAgentHarnessConfig(null);
  }
}

export function writeAgentHarnessConfig(db: PinionDb, raw: unknown): AgentHarnessConfig {
  const cleaned = sanitizeAgentHarnessConfig(raw);
  const value = JSON.stringify(cleaned);
  db.insert(settingsTable)
    .values({ key: AGENT_HARNESS_CONFIG_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
  return cleaned;
}

function writeJsonAtomic(targetPath: string, payload: unknown): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  try {
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      fs.writeFileSync(targetPath, content, "utf8");
    } finally {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        /* ignore cleanup errors */
      }
    }
    if (!fs.existsSync(targetPath)) throw err;
  }
}

function readExistingCotThresholds(targetPath: string): {
  circuitBreakerMaxTokens: number;
  stallTimeoutMs: number;
  hardTimeoutMs: number;
} {
  const defaults = {
    circuitBreakerMaxTokens: DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
    stallTimeoutMs: DEFAULT_STALL_TIMEOUT_MS,
    hardTimeoutMs: DEFAULT_HARD_TIMEOUT_MS,
  };
  try {
    if (!fs.existsSync(targetPath)) return defaults;
    const parsed = JSON.parse(fs.readFileSync(targetPath, "utf8")) as Partial<AgentCotConfigFile>;
    const pickPositive = (val: unknown, fallback: number): number =>
      typeof val === "number" && Number.isFinite(val) && val > 0 ? Math.round(val) : fallback;
    return {
      circuitBreakerMaxTokens: pickPositive(
        parsed.circuitBreakerMaxTokens,
        defaults.circuitBreakerMaxTokens,
      ),
      stallTimeoutMs: pickPositive(parsed.stallTimeoutMs, defaults.stallTimeoutMs),
      hardTimeoutMs: pickPositive(parsed.hardTimeoutMs, defaults.hardTimeoutMs),
    };
  } catch {
    return defaults;
  }
}

export function syncAgentCotConfigFile(db: PinionDb, piHomeDir: string): AgentCotConfigFile {
  const roleModels = readAgentRoleModels(db);
  const circuitBreakerEnabled = readCotCircuitBreakerEnabled(db);
  const targetPath = path.join(/*turbopackIgnore: true*/ piHomeDir, AGENT_COT_CONFIG_FILENAME);
  const thresholds = readExistingCotThresholds(targetPath);

  const roles: Partial<Record<string, CotInjectionMode>> = {};
  for (const role of ALL_AGENT_ROLES) {
    roles[role] = roleModels[role]?.cotInjection ?? DEFAULT_COT_INJECTION_BY_ROLE[role];
  }

  const config: AgentCotConfigFile = {
    version: 1,
    circuitBreakerEnabled,
    circuitBreakerMaxTokens: thresholds.circuitBreakerMaxTokens,
    stallTimeoutMs: thresholds.stallTimeoutMs,
    hardTimeoutMs: thresholds.hardTimeoutMs,
    roles,
    updatedAt: Date.now(),
  };

  writeJsonAtomic(targetPath, config);
  return config;
}

export function syncAgentAdvisorConfigFile(db: PinionDb, piHomeDir: string): AgentAdvisorConfigFile {
  const roleModels = readAgentRoleModels(db);
  const globalEnabled = readAdvisorGlobalEnabled(db);
  const targetPath = path.join(/*turbopackIgnore: true*/ piHomeDir, AGENT_ADVISOR_CONFIG_FILENAME);

  const roles: Partial<Record<string, RoleAdvisorConfig>> = {};
  for (const role of ALL_AGENT_ROLES) {
    const advisor = roleModels[role]?.advisor;
    if (advisor) {
      roles[role] = { ...advisor };
    }
  }

  const config: AgentAdvisorConfigFile = {
    version: 1,
    globalEnabled,
    roles,
    updatedAt: Date.now(),
  };

  writeJsonAtomic(targetPath, config);
  return config;
}

export function syncAgentHarnessConfigFile(db: PinionDb, piHomeDir: string): AgentHarnessConfigFile {
  const harness = readAgentHarnessConfig(db);
  const targetPath = path.join(/*turbopackIgnore: true*/ piHomeDir, AGENT_HARNESS_CONFIG_FILENAME);

  const config: AgentHarnessConfigFile = {
    version: 1,
    windowFreezeEnabled: harness.windowFreezeEnabled,
    earlyCompactEnabled: harness.earlyCompactEnabled,
    earlyCompactRatio: harness.earlyCompactRatio,
    earlyCompactRoles: [...harness.earlyCompactRoles],
    constraintLedgerEnabled: harness.constraintLedgerEnabled,
    prefixTelemetryEnabled: harness.prefixTelemetryEnabled,
    updatedAt: Date.now(),
  };

  writeJsonAtomic(targetPath, config);
  return config;
}

function sanitizePrefillEntry(key: string, raw: unknown): CotPrefillProbeEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  const provider = typeof e.provider === "string" ? e.provider.trim() : "";
  const api = typeof e.api === "string" ? e.api.trim() : "";
  const modelId = typeof e.modelId === "string" ? e.modelId.trim() : "";
  const status = typeof e.status === "string" ? e.status.trim() : "";
  if (!modelId || !VALID_PREFILL_STATUSES.has(status as CotPrefillProbeEntry["status"])) {
    return null;
  }
  const entryKey = typeof e.key === "string" && e.key.trim() ? e.key.trim() : key;
  const thinkingEnabled = Boolean(e.thinkingEnabled);
  const probedAt = typeof e.probedAt === "number" && Number.isFinite(e.probedAt) ? e.probedAt : 0;
  const expiresAt =
    typeof e.expiresAt === "number" && Number.isFinite(e.expiresAt) ? e.expiresAt : 0;
  const reason = typeof e.reason === "string" && e.reason.trim() ? e.reason.trim() : undefined;
  return {
    key: entryKey,
    provider,
    api,
    modelId,
    thinkingEnabled,
    status: status as CotPrefillProbeEntry["status"],
    ...(reason ? { reason } : {}),
    probedAt,
    expiresAt,
  };
}

export function readCotPrefillCache(piHomeDir: string): CotPrefillCacheFile {
  const cachePath = path.join(/*turbopackIgnore: true*/ piHomeDir, COT_PREFILL_CACHE_FILENAME);
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ cachePath)) return { version: 1, entries: {} };
    const parsed = JSON.parse(fs.readFileSync(/*turbopackIgnore: true*/ cachePath, "utf8")) as Partial<CotPrefillCacheFile>;
    const rawEntries = parsed?.entries;
    if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
      return { version: 1, entries: {} };
    }
    const entries: Record<string, CotPrefillProbeEntry> = {};
    for (const [k, v] of Object.entries(rawEntries)) {
      const cleaned = sanitizePrefillEntry(k, v);
      if (cleaned) entries[k] = cleaned;
    }
    return { version: 1, entries };
  } catch {
    return { version: 1, entries: {} };
  }
}

export function clearCotPrefillCache(
  piHomeDir: string,
  filter?: { provider?: string; modelId?: string },
): CotPrefillCacheFile {
  const current = readCotPrefillCache(piHomeDir);
  const filterProvider = filter?.provider?.trim() ?? "";
  const filterModelId = filter?.modelId?.trim() ?? "";

  let nextEntries: Record<string, CotPrefillProbeEntry> = {};
  if (filterProvider || filterModelId) {
    for (const [k, entry] of Object.entries(current.entries)) {
      const providerMatches = !filterProvider || entry.provider === filterProvider;
      const modelMatches = !filterModelId || entry.modelId === filterModelId;
      if (providerMatches && modelMatches) continue;
      nextEntries[k] = entry;
    }
  } else {
    nextEntries = {};
  }

  const next: CotPrefillCacheFile = { version: 1, entries: nextEntries };
  const cachePath = path.join(/*turbopackIgnore: true*/ piHomeDir, COT_PREFILL_CACHE_FILENAME);
  writeJsonAtomic(cachePath, next);
  return next;
}

export function readAgentRoleModelPresetsStore(db: PinionDb): AgentRoleModelPresetsStore {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, AGENT_ROLE_MODEL_PRESETS_KEY))
    .get();
  if (!row?.value) return { activePresetId: null, presets: [] };
  try {
    const parsed = JSON.parse(row.value) as Partial<AgentRoleModelPresetsStore>;
    const presets: AgentRoleModelPreset[] = Array.isArray(parsed.presets)
      ? parsed.presets
          .filter((p) => p && typeof p.id === "string" && typeof p.name === "string" && p.name.trim())
          .map((p) => ({
            id: p.id.trim(),
            name: p.name.trim(),
            roleModels: sanitizeRoleModelsMap(p.roleModels),
            updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : Date.now(),
          }))
      : [];
    const activePresetId =
      typeof parsed.activePresetId === "string" &&
      presets.some((p) => p.id === parsed.activePresetId)
        ? parsed.activePresetId
        : null;
    return { activePresetId, presets };
  } catch {
    return { activePresetId: null, presets: [] };
  }
}

export function writeAgentRoleModelPresetsStore(
  db: PinionDb,
  store: AgentRoleModelPresetsStore,
): AgentRoleModelPresetsStore {
  const value = JSON.stringify(store);
  db.insert(settingsTable)
    .values({ key: AGENT_ROLE_MODEL_PRESETS_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
  return store;
}

export function saveAgentRoleModelPreset(
  db: PinionDb,
  input: { id?: string; name: string; roleModels: unknown },
): { roleModels: AgentRoleModelsMap; store: AgentRoleModelPresetsStore; preset: AgentRoleModelPreset } {
  const name = input.name.trim();
  if (!name) throw new Error("配置方案名称不能为空");
  const roleModels = writeAgentRoleModels(db, input.roleModels);
  const store = readAgentRoleModelPresetsStore(db);
  const now = Date.now();
  const existingIdx = store.presets.findIndex(
    (p) => (input.id && p.id === input.id) || p.name.toLowerCase() === name.toLowerCase(),
  );
  const preset: AgentRoleModelPreset = {
    id: existingIdx >= 0 ? store.presets[existingIdx]!.id : `preset_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    roleModels,
    updatedAt: now,
  };
  const nextPresets = [...store.presets];
  if (existingIdx >= 0) nextPresets[existingIdx] = preset;
  else nextPresets.unshift(preset);
  const nextStore = writeAgentRoleModelPresetsStore(db, {
    activePresetId: preset.id,
    presets: nextPresets.slice(0, 30),
  });
  return { roleModels, store: nextStore, preset };
}

export function applyAgentRoleModelPreset(
  db: PinionDb,
  presetId: string,
): { roleModels: AgentRoleModelsMap; store: AgentRoleModelPresetsStore; preset: AgentRoleModelPreset } | null {
  const store = readAgentRoleModelPresetsStore(db);
  const preset = store.presets.find((p) => p.id === presetId);
  if (!preset) return null;
  const roleModels = writeAgentRoleModels(db, preset.roleModels);
  const nextStore = writeAgentRoleModelPresetsStore(db, {
    activePresetId: preset.id,
    presets: store.presets,
  });
  return { roleModels, store: nextStore, preset };
}

export function deleteAgentRoleModelPreset(
  db: PinionDb,
  presetId: string,
): AgentRoleModelPresetsStore {
  const store = readAgentRoleModelPresetsStore(db);
  const nextPresets = store.presets.filter((p) => p.id !== presetId);
  return writeAgentRoleModelPresetsStore(db, {
    activePresetId: store.activePresetId === presetId ? null : store.activePresetId,
    presets: nextPresets,
  });
}

/**
 * Resolve effective provider / modelId / thinkingLevel for a newly created session.
 * Priority:
 *   1. Explicit input overrides
 *   2. Configured per-role default in Settings ("Agent Models")
 *   3. Inherited from parent session (for child subsessions)
 *   4. null (Pi global default)
 */
export function resolveSessionModelForRole(
  db: PinionDb,
  role: AgentRole,
  explicit: {
    provider?: string | null;
    model?: string | null;
    thinkingLevel?: string | null;
  },
  parentSessionId?: string | null,
): {
  provider: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
} {
  const explicitProvider = explicit.provider?.trim() || null;
  const explicitModel = explicit.model?.trim() || null;
  const explicitThinking = explicit.thinkingLevel?.trim() || null;

  const roleMap = readAgentRoleModels(db);
  // Scheme A S4 unification: legacy `pcb_handoff` sessions inherit unified `audit` model when unset.
  const rolePref = roleMap[role] ?? (role === "pcb_handoff" ? roleMap.audit : undefined);

  let parentRow:
    | { provider: string | null; modelId: string | null; thinkingLevel: string | null }
    | undefined;
  if (parentSessionId) {
    parentRow = db
      .select({
        provider: sessionsTable.provider,
        modelId: sessionsTable.modelId,
        thinkingLevel: sessionsTable.thinkingLevel,
      })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, parentSessionId))
      .get();
  }

  let provider = explicitProvider;
  let modelId = explicitModel;
  let thinkingLevel = explicitThinking;

  if (!modelId) {
    if (rolePref?.modelId) {
      provider = provider || rolePref.provider || null;
      modelId = rolePref.modelId;
    } else if (parentRow?.modelId) {
      provider = provider || parentRow.provider || null;
      modelId = parentRow.modelId;
    }
  } else if (!provider) {
    if (rolePref?.modelId === modelId && rolePref.provider) {
      provider = rolePref.provider;
    } else if (parentRow?.modelId === modelId && parentRow.provider) {
      provider = parentRow.provider;
    }
  }

  if (!thinkingLevel) {
    thinkingLevel = rolePref?.thinkingLevel || parentRow?.thinkingLevel || null;
  }

  return { provider, modelId, thinkingLevel };
}
