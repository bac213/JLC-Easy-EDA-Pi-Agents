import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import type { getDb } from "@/lib/db";
import {
  DEFAULT_COT_INJECTION_BY_ROLE,
  type AgentCotConfigFile,
  type AgentRole,
  type CotInjectionMode,
  type CotPrefillCacheFile,
  type CotPrefillProbeEntry,
} from "./types";

export {
  DEFAULT_COT_INJECTION_BY_ROLE,
  type AgentCotConfigFile,
  type CotInjectionMode,
  type CotPrefillCacheFile,
  type CotPrefillProbeEntry,
};

type PinionDb = Awaited<ReturnType<typeof getDb>>;

export const AGENT_ROLE_MODELS_KEY = "agent_role_models";
export const AGENT_ROLE_MODEL_PRESETS_KEY = "agent_role_model_presets";
export const AGENT_COT_CIRCUIT_BREAKER_KEY = "agent_cot_circuit_breaker";

export const AGENT_COT_CONFIG_FILENAME = "agent-cot-config.json";
export const COT_PREFILL_CACHE_FILENAME = "cot-prefill-cache.json";

export const VALID_COT_INJECTION_MODES = new Set<CotInjectionMode>([
  "off",
  "gated",
  "always",
  "prefill",
]);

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
}

export type AgentRoleModelsMap = Partial<Record<AgentRole, RoleModelPref>>;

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
    if (!modelId && !provider && !thinking && !cotInjection) continue;
    out[role] = {
      provider,
      modelId,
      ...(thinking ? { thinkingLevel: thinking } : {}),
      ...(cotInjection ? { cotInjection } : {}),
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
