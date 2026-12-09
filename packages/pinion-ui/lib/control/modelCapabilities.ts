import fs from "node:fs";
import path from "node:path";
import { isThinkingLevel, orderThinkingLevels } from "@/lib/thinking";
import type { PiModel } from "./types";

export interface ModelsDevReasoningOption {
  type?: string;
  values?: unknown[];
  min?: number;
  max?: number;
}

export interface ModelsDevModelEntry {
  id: string;
  name?: string;
  canonical_model_id?: string;
  reasoning?: boolean;
  reasoning_options?: ModelsDevReasoningOption[];
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
}

interface ModelsDevProviderEntry {
  id: string;
  models?: Record<string, ModelsDevModelEntry>;
}

interface CatalogIndex {
  mtimeMs: number;
  byProviderAndId: Map<string, ModelsDevModelEntry>;
  byId: Map<string, ModelsDevModelEntry>;
}

let cachedIndex: CatalogIndex | null = null;

function resolvePiHome(): string {
  const configured =
    process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function normalizeModelLookupId(raw: string): string {
  return raw.trim().toLowerCase();
}

function stripVendorPrefix(id: string): string {
  const idx = id.lastIndexOf("/");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

/**
 * Convert models.dev `reasoning` + `reasoning_options` metadata into our
 * canonical ThinkingLevel subset (`off | minimal | low | medium | high | xhigh | max`).
 *
 * Returns `undefined` when metadata is missing or inconclusive so callers can
 * fall back cleanly without hiding valid options.
 */
export function parseModelsDevThinkingLevels(
  reasoning?: boolean,
  reasoningOptions?: ModelsDevReasoningOption[],
): string[] | undefined {
  const opts = Array.isArray(reasoningOptions) ? reasoningOptions : [];
  if (reasoning === false && opts.length === 0) {
    return ["off"];
  }

  const levels = new Set<string>();
  let hasEffort = false;
  let hasToggle = false;
  let hasBudget = false;

  for (const opt of opts) {
    if (!opt || typeof opt !== "object") continue;
    const t = typeof opt.type === "string" ? opt.type.trim().toLowerCase() : "";
    if (t === "effort" && Array.isArray(opt.values)) {
      for (const rawVal of opt.values) {
        if (typeof rawVal !== "string") continue;
        const v = rawVal.trim().toLowerCase();
        const mapped = v === "none" ? "off" : v;
        if (isThinkingLevel(mapped)) {
          levels.add(mapped);
          hasEffort = true;
        }
      }
    } else if (t === "toggle") {
      hasToggle = true;
      levels.add("off");
    } else if (t === "budget_tokens") {
      hasBudget = true;
    }
  }

  if (hasEffort) {
    return orderThinkingLevels(Array.from(levels));
  }
  if (hasBudget) {
    levels.add("low");
    levels.add("medium");
    levels.add("high");
    return orderThinkingLevels(Array.from(levels));
  }
  if (hasToggle) {
    levels.add("off");
    levels.add("high");
    return orderThinkingLevels(Array.from(levels));
  }

  return undefined;
}

function loadCatalogIndex(): CatalogIndex | null {
  const cachePath = path.join(resolvePiHome(), "models-dev-cache.json");
  try {
    if (!fs.existsSync(cachePath)) return null;
    const stat = fs.statSync(cachePath);
    if (cachedIndex && cachedIndex.mtimeMs === stat.mtimeMs) {
      return cachedIndex;
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<
      string,
      ModelsDevProviderEntry
    >;
    const byProviderAndId = new Map<string, ModelsDevModelEntry>();
    const byId = new Map<string, ModelsDevModelEntry>();

    const registerById = (key: string, entry: ModelsDevModelEntry) => {
      const k = normalizeModelLookupId(key);
      if (!k) return;
      const existing = byId.get(k);
      // Prefer entries that actually carry reasoning_options or richer modalities
      const newScore =
        (Array.isArray(entry.reasoning_options) && entry.reasoning_options.length > 0 ? 4 : 0) +
        (entry.modalities?.input?.length ?? 0);
      const oldScore = existing
        ? (Array.isArray(existing.reasoning_options) && existing.reasoning_options.length > 0
            ? 4
            : 0) + (existing.modalities?.input?.length ?? 0)
        : -1;
      if (newScore > oldScore) {
        byId.set(k, entry);
      }
    };

    for (const [providerId, provider] of Object.entries(raw ?? {})) {
      const pLow = providerId.trim().toLowerCase();
      for (const entry of Object.values(provider?.models ?? {})) {
        if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
        const idLow = normalizeModelLookupId(entry.id);
        byProviderAndId.set(`${pLow}::${idLow}`, entry);
        registerById(idLow, entry);
        if (entry.canonical_model_id) {
          registerById(entry.canonical_model_id, entry);
        }
        const bare = stripVendorPrefix(idLow);
        if (bare !== idLow) {
          registerById(bare, entry);
        }
      }
    }

    cachedIndex = { mtimeMs: stat.mtimeMs, byProviderAndId, byId };
    return cachedIndex;
  } catch {
    return null;
  }
}

export function clearModelCapabilitiesCache(): void {
  cachedIndex = null;
}

function findCatalogEntry(
  index: CatalogIndex,
  provider: string | undefined,
  id: string,
): ModelsDevModelEntry | undefined {
  const idLow = normalizeModelLookupId(id);
  const bare = stripVendorPrefix(idLow);
  const pLow = (provider ?? "").trim().toLowerCase();

  if (pLow) {
    const exact = index.byProviderAndId.get(`${pLow}::${idLow}`);
    if (exact) return exact;
    if (bare !== idLow) {
      const exactBare = index.byProviderAndId.get(`${pLow}::${bare}`);
      if (exactBare) return exactBare;
    }
  }
  return index.byId.get(idLow) ?? (bare !== idLow ? index.byId.get(bare) : undefined);
}

export type EnrichedPiModel<T extends PiModel = PiModel> = T & {
  input: string[];
  supportsVision: boolean;
  supportsPdf: boolean;
  thinkingLevels?: string[];
};

export function enrichModelWithCapabilities<T extends PiModel>(model: T): EnrichedPiModel<T> {
  const index = loadCatalogIndex();
  const entry = index ? findCatalogEntry(index, model.provider, model.id) : undefined;

  const inputSet = new Set<string>();
  for (const m of Array.isArray(model.input) ? model.input : []) {
    if (typeof m === "string" && m.trim()) inputSet.add(m.trim().toLowerCase());
  }
  for (const m of entry?.modalities?.input ?? []) {
    if (typeof m === "string" && m.trim()) inputSet.add(m.trim().toLowerCase());
  }
  if (inputSet.size === 0) inputSet.add("text");
  const input = Array.from(inputSet);

  const supportsVision = input.includes("image");
  const supportsPdf = input.includes("pdf");

  const effectiveReasoning =
    typeof model.reasoning === "boolean"
      ? model.reasoning
      : typeof entry?.reasoning === "boolean"
        ? entry.reasoning
        : undefined;

  let thinkingLevels =
    Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0
      ? orderThinkingLevels(model.thinkingLevels)
      : entry
        ? parseModelsDevThinkingLevels(effectiveReasoning ?? entry.reasoning, entry.reasoning_options)
        : effectiveReasoning === false
          ? ["off"]
          : undefined;

  if (!thinkingLevels && effectiveReasoning === false) {
    thinkingLevels = ["off"];
  }

  return {
    ...model,
    ...(effectiveReasoning !== undefined ? { reasoning: effectiveReasoning } : {}),
    input,
    supportsVision,
    supportsPdf,
    ...(thinkingLevels ? { thinkingLevels } : {}),
    ...(model.contextWindow == null && entry?.limit?.context
      ? { contextWindow: entry.limit.context }
      : {}),
    ...(model.maxTokens == null && entry?.limit?.output ? { maxTokens: entry.limit.output } : {}),
  };
}

export function enrichModelsWithCapabilities<T extends PiModel>(
  models: readonly T[],
): Array<EnrichedPiModel<T>> {
  return models.map((m) => enrichModelWithCapabilities(m));
}
