import { eq } from "drizzle-orm";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import type { getDb } from "@/lib/db";
import type { AgentRole } from "./types";

type PinionDb = Awaited<ReturnType<typeof getDb>>;

export const AGENT_ROLE_MODELS_KEY = "agent_role_models";

export const ALL_AGENT_ROLES: AgentRole[] = [
  "orchestrator",
  "selection",
  "script",
  "audit",
  "general",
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
    if (!modelId && !provider && !thinking) continue;
    out[role] = {
      provider,
      modelId,
      ...(thinking ? { thinkingLevel: thinking } : {}),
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
  const rolePref = roleMap[role];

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
