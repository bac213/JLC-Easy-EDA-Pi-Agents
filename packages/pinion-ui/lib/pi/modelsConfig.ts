import fs from "node:fs";
import path from "node:path";

/**
 * Built-in provider IDs shipped inside `@earendil-works/pi-ai`.
 *
 * Writing a flat `api` + `models: [...]` dump into `pi-home/models.json` for any of these
 * providers clobbers Pi's native per-model `api`, `compat` (`forceAdaptiveThinking`,
 * `thinkingFormat`, `requiresReasoningContentOnAssistantMessages`, etc.) and `thinkingLevelMap`,
 * silently breaking thinking-effort parameters on the wire.
 */
export const PI_BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "amazon-bedrock",
  "anthropic",
  "ant-ling",
  "azure",
  "baseten",
  "cerebras",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "deepseek",
  "fireworks",
  "github-copilot",
  "google",
  "google-ai-ultra",
  "google-vertex",
  "groq",
  "huggingface",
  "kimi-coding",
  "meta",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "qwen-token-plan-individual",
  "qwen-token-plan-individual-cn",
  "radius",
  "together",
  "typesafe",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
]);

/** Built-in providers that serve multiple API protocols/baseUrls per model (never set a single flat baseUrl). */
const MULTI_PROTOCOL_BUILTIN_PROVIDERS: ReadonlySet<string> = new Set([
  "opencode",
  "opencode-go",
]);

export function isPiBuiltinProvider(providerId: string): boolean {
  return PI_BUILTIN_PROVIDER_IDS.has(providerId.trim().toLowerCase());
}

export function isMultiProtocolBuiltinProvider(providerId: string): boolean {
  return MULTI_PROTOCOL_BUILTIN_PROVIDERS.has(providerId.trim().toLowerCase());
}

export interface ModelsDevReasoningOption {
  type?: string;
  values?: unknown[];
  min?: number;
  max?: number;
}

export interface ModelsDevModelLike {
  id: string;
  name?: string;
  canonical_model_id?: string;
  reasoning?: boolean;
  reasoning_options?: ModelsDevReasoningOption[];
  status?: string;
  temperature?: boolean;
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; output?: number };
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
}

export interface ModelsDevProviderLike {
  id?: string;
  name?: string;
  npm?: string;
  api?: string;
  env?: string[];
  models?: Record<string, ModelsDevModelLike>;
}

export type PiThinkingLevelKey = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type PiThinkingLevelMap = Partial<Record<PiThinkingLevelKey, string | null>>;

export interface PiModelCompat {
  forceAdaptiveThinking?: boolean;
  supportsTemperature?: boolean;
  supportsStore?: boolean;
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?: string;
  [key: string]: unknown;
}

export interface PiModelJsonEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  thinkingLevelMap?: PiThinkingLevelMap;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  compat?: PiModelCompat;
  [key: string]: unknown;
}

export interface PiProviderJsonEntry {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: PiModelCompat;
  models?: PiModelJsonEntry[];
  [key: string]: unknown;
}

export interface PiModelsJsonDoc {
  $schema?: string;
  providers?: Record<string, PiProviderJsonEntry>;
  [key: string]: unknown;
}

const EFFORT_LEVEL_ORDER: readonly PiThinkingLevelKey[] = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function stripVendorPrefix(id: string): string {
  const idx = id.lastIndexOf("/");
  return idx >= 0 ? id.slice(idx + 1) : id;
}

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

function positiveNumberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumberOr(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * Returns true if a `models.dev` entry is a text-output chat model usable by Pi
 * (excludes pure image-gen, video-gen, audio-only, embedding, and reranker models
 * that often carry `limit.context = 0` or `limit.output = 0`).
 */
export function isCatalogChatModel(m: ModelsDevModelLike | null | undefined): boolean {
  if (!m || typeof m.id !== "string" || !m.id.trim()) return false;
  const outModalities = m.modalities?.output;
  if (Array.isArray(outModalities) && outModalities.length > 0) {
    if (!outModalities.includes("text")) return false;
  }
  const hasPositiveOutput =
    typeof m.limit?.output === "number" && Number.isFinite(m.limit.output) && m.limit.output > 0;
  if (
    !hasPositiveOutput &&
    /(?:^|[-/_])(?:embed(?:ding)?|rerank(?:er)?|tts|asr|whisper|t2v|i2v|r2v|t2i|i2i)(?:$|[-/_])/i.test(
      m.id,
    )
  ) {
    return false;
  }
  return true;
}

function isMinimaxAnthropicTarget(providerId: string, baseUrl: string, modelId: string): boolean {
  const p = providerId.toLowerCase();
  const u = baseUrl.toLowerCase();
  const bare = stripVendorPrefix(modelId).toLowerCase();
  return (
    p.includes("minimax") ||
    u.includes("minimax.cn") ||
    u.includes("minimaxi.com") ||
    u.includes("minimax.io") ||
    /^minimax-m(?:3\.1|4)(?:-|$)/i.test(bare)
  );
}

/**
 * Derive Pi's `thinkingLevelMap` from `models.dev` `reasoning_options` (with well-known fallbacks
 * for effort-based reasoning models when catalog metadata is absent).
 */
export function buildPiThinkingLevelMap(params: {
  api: string;
  providerId: string;
  baseUrl?: string;
  modelId: string;
  reasoning: boolean;
  reasoningOptions?: ModelsDevReasoningOption[];
}): PiThinkingLevelMap | undefined {
  if (!params.reasoning) return undefined;

  const opts = Array.isArray(params.reasoningOptions) ? params.reasoningOptions : [];
  const effortValues = new Set<string>();
  let hasEffort = false;
  let hasToggle = false;

  for (const opt of opts) {
    if (!opt || typeof opt !== "object") continue;
    const t = typeof opt.type === "string" ? opt.type.trim().toLowerCase() : "";
    if (t === "effort" && Array.isArray(opt.values)) {
      for (const raw of opt.values) {
        if (typeof raw !== "string") continue;
        const v = raw.trim().toLowerCase();
        if (v) {
          effortValues.add(v);
          hasEffort = true;
        }
      }
    } else if (t === "toggle") {
      hasToggle = true;
    }
  }

  const bare = stripVendorPrefix(params.modelId);
  const isAnthropic = params.api === "anthropic-messages";
  const isMinimaxAnthropic =
    isAnthropic && isMinimaxAnthropicTarget(params.providerId, params.baseUrl ?? "", params.modelId);

  // Known effort ladders when catalog options are missing (e.g. manually added custom providers)
  if (!hasEffort) {
    if (/^MiniMax-M(?:3\.1|4)(?:-|$)/i.test(bare)) {
      return {
        off: null,
        minimal: null,
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "xhigh",
        max: "max",
      };
    }
    if (/^DeepSeek-Flash$/i.test(bare) || /^deepseek-v4(?:\.\d+)?-flash/i.test(bare)) {
      return {
        off: isMinimaxAnthropic ? null : undefined,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      };
    }
    return undefined;
  }

  const map: PiThinkingLevelMap = {};
  const allowsNone = effortValues.has("none");
  const allowsOff = effortValues.has("off");
  if (allowsNone) {
    if (!isAnthropic) map.off = "none";
  } else if (allowsOff) {
    if (!isAnthropic) map.off = "off";
  } else if (isMinimaxAnthropic) {
    // MiniMax Anthropic endpoint keeps thinking enabled on M3.1-Flash/M4/DeepSeek-Flash (matches built-in minimax-cn.json)
    map.off = null;
  } else if (!hasToggle) {
    map.off = null;
  }

  for (const lv of EFFORT_LEVEL_ORDER) {
    map[lv] = effortValues.has(lv) ? lv : null;
  }

  return map;
}

/**
 * Derive Pi's `compat` flags so `pi-ai` emits the wire format the upstream endpoint actually honors:
 * - Anthropic-compatible effort models (MiniMax-M3.1/M4, DeepSeek-Flash on MiniMax, Claude 4.6/5.x, etc.):
 *   `compat.forceAdaptiveThinking = true` -> sends `thinking: { type: "adaptive" }` + `output_config: { effort }`
 *   instead of legacy Claude 3.7 `budget_tokens` + `interleaved-thinking-2025-05-14`.
 * - OpenAI-compatible DeepSeek / Zai / Qwen models: sets the corresponding `thinkingFormat` so
 *   `reasoning_effort` / `thinking` / `enable_thinking` actually reaches the API.
 */
export function buildPiModelCompat(params: {
  api: string;
  providerId: string;
  baseUrl?: string;
  modelId: string;
  reasoning: boolean;
  reasoningOptions?: ModelsDevReasoningOption[];
  existingCompat?: PiModelCompat;
}): PiModelCompat | undefined {
  const base: PiModelCompat = params.existingCompat ? { ...params.existingCompat } : {};
  if (!params.reasoning) {
    return Object.keys(base).length > 0 ? base : undefined;
  }

  const opts = Array.isArray(params.reasoningOptions) ? params.reasoningOptions : [];
  const hasEffort = opts.some(
    (o) => o && typeof o === "object" && String(o.type ?? "").trim().toLowerCase() === "effort" && Array.isArray(o.values) && o.values.length > 0,
  );
  const bare = stripVendorPrefix(params.modelId);
  const urlLow = (params.baseUrl ?? "").toLowerCase();
  const provLow = params.providerId.toLowerCase();

  if (params.api === "anthropic-messages") {
    const knownAdaptiveModel =
      /^MiniMax-M(?:3\.1|4)(?:-|$)/i.test(bare) ||
      /^DeepSeek-Flash$/i.test(bare) ||
      /^claude-(?:opus|sonnet|haiku)-(?:4-[6-9]|5)/i.test(bare);
    if (base.forceAdaptiveThinking === undefined && (hasEffort || knownAdaptiveModel)) {
      base.forceAdaptiveThinking = true;
    }
  } else if (params.api === "openai-completions") {
    if (/deepseek/i.test(bare)) {
      if (base.thinkingFormat === undefined) base.thinkingFormat = "deepseek";
      if (base.requiresReasoningContentOnAssistantMessages === undefined) {
        base.requiresReasoningContentOnAssistantMessages = true;
      }
      if (base.maxTokensField === undefined) base.maxTokensField = "max_tokens";
      if (base.supportsStore === undefined) base.supportsStore = false;
    } else if (/^glm-/i.test(bare) && (provLow.includes("zhipu") || provLow.includes("zai") || urlLow.includes("bigmodel") || urlLow.includes("z.ai"))) {
      if (base.thinkingFormat === undefined) base.thinkingFormat = "zai";
    } else if (/^qwen/i.test(bare) && (provLow.includes("alibaba") || provLow.includes("qwen") || urlLow.includes("dashscope"))) {
      if (base.thinkingFormat === undefined) base.thinkingFormat = "qwen";
    }
  }

  return Object.keys(base).length > 0 ? base : undefined;
}

/** Build a schema-valid Pi `models.json` chat model entry from a `models.dev` model record. */
export function buildPiModelEntryFromCatalog(params: {
  providerId: string;
  api: string;
  baseUrl: string;
  model: ModelsDevModelLike;
  existing?: PiModelJsonEntry;
}): PiModelJsonEntry {
  const m = params.model;
  const inputs: string[] = ["text"];
  if (m.modalities?.input?.includes("image")) inputs.push("image");
  const reasoning = Boolean(m.reasoning);

  const thinkingLevelMap =
    params.existing?.thinkingLevelMap ??
    buildPiThinkingLevelMap({
      api: params.api,
      providerId: params.providerId,
      baseUrl: params.baseUrl,
      modelId: m.id,
      reasoning,
      reasoningOptions: m.reasoning_options,
    });

  const compat = buildPiModelCompat({
    api: params.api,
    providerId: params.providerId,
    baseUrl: params.baseUrl,
    modelId: m.id,
    reasoning,
    reasoningOptions: m.reasoning_options,
    existingCompat: params.existing?.compat,
  });

  // Clean undefined keys in thinkingLevelMap so JSON stays minimal and TypeBox-valid
  const cleanMap = thinkingLevelMap
    ? (Object.fromEntries(
        Object.entries(thinkingLevelMap).filter(([, v]) => v !== undefined),
      ) as PiThinkingLevelMap)
    : undefined;

  const cleanName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : m.id;
  return {
    id: m.id,
    name: cleanName,
    reasoning,
    ...(cleanMap && Object.keys(cleanMap).length > 0 ? { thinkingLevelMap: cleanMap } : {}),
    input: inputs,
    contextWindow: positiveNumberOr(m.limit?.context, DEFAULT_CONTEXT_WINDOW),
    maxTokens: positiveNumberOr(m.limit?.output, DEFAULT_MAX_TOKENS),
    cost: {
      input: nonNegativeNumberOr(m.cost?.input),
      output: nonNegativeNumberOr(m.cost?.output),
      cacheRead: nonNegativeNumberOr(m.cost?.cache_read),
      cacheWrite: nonNegativeNumberOr(m.cost?.cache_write),
    },
    ...(compat ? { compat } : {}),
  };
}

function findCatalogModel(
  catalog: Record<string, ModelsDevProviderLike> | null | undefined,
  providerId: string,
  modelId: string,
): ModelsDevModelLike | undefined {
  if (!catalog) return undefined;
  const exactProv = catalog[providerId];
  if (exactProv?.models) {
    if (exactProv.models[modelId]) return exactProv.models[modelId];
    const idLow = modelId.toLowerCase();
    for (const m of Object.values(exactProv.models)) {
      if (m && typeof m.id === "string" && m.id.toLowerCase() === idLow) return m;
    }
  }
  // Fallback: match by exact or bare model ID across catalog, preferring entries with reasoning_options
  const bareLow = stripVendorPrefix(modelId).toLowerCase();
  const idLow = modelId.toLowerCase();
  let best: ModelsDevModelLike | undefined;
  let bestScore = -1;
  for (const prov of Object.values(catalog)) {
    if (!prov?.models) continue;
    for (const m of Object.values(prov.models)) {
      if (!m || typeof m.id !== "string") continue;
      const midLow = m.id.toLowerCase();
      const mbare = stripVendorPrefix(midLow);
      if (midLow !== idLow && mbare !== bareLow) continue;
      const score =
        (Array.isArray(m.reasoning_options) && m.reasoning_options.length > 0 ? 4 : 0) +
        (midLow === idLow ? 2 : 0) +
        (m.status !== "deprecated" ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
  }
  return best;
}

/**
 * Enrich a manually entered custom model entry (e.g. from Settings -> Custom Provider) so
 * reasoning models don't silently default to `reasoning: false` or miss adaptive/effort compat.
 */
export function buildCustomPiModelEntry(params: {
  providerId: string;
  api: string;
  baseUrl: string;
  modelId: string;
  catalog?: Record<string, ModelsDevProviderLike> | null;
}): PiModelJsonEntry {
  const matched = findCatalogModel(params.catalog, params.providerId, params.modelId);
  if (matched) {
    return buildPiModelEntryFromCatalog({
      providerId: params.providerId,
      api: params.api,
      baseUrl: params.baseUrl,
      model: { ...matched, id: params.modelId, name: matched.name || params.modelId },
    });
  }
  const bare = stripVendorPrefix(params.modelId);
  const inferredReasoning =
    /^(?:MiniMax-M|DeepSeek-(?:Flash|R1|Reasoner|V4)|claude-(?:opus|sonnet|haiku|3-7)|o[134](?:-|$)|gpt-5|gpt-6|gemini-(?:2\.5|3|4)|qwq|qwen3|glm-[45]|kimi-k[23]|grok-[34])/i.test(
      bare,
    );
  const thinkingLevelMap = buildPiThinkingLevelMap({
    api: params.api,
    providerId: params.providerId,
    baseUrl: params.baseUrl,
    modelId: params.modelId,
    reasoning: inferredReasoning,
  });
  const compat = buildPiModelCompat({
    api: params.api,
    providerId: params.providerId,
    baseUrl: params.baseUrl,
    modelId: params.modelId,
    reasoning: inferredReasoning,
  });
  const cleanMap = thinkingLevelMap
    ? (Object.fromEntries(
        Object.entries(thinkingLevelMap).filter(([, v]) => v !== undefined),
      ) as PiThinkingLevelMap)
    : undefined;
  return {
    id: params.modelId,
    ...(inferredReasoning ? { reasoning: true } : {}),
    ...(cleanMap && Object.keys(cleanMap).length > 0 ? { thinkingLevelMap: cleanMap } : {}),
    ...(compat ? { compat } : {}),
  };
}

/**
 * Idempotently repair an existing `models.json` document:
 * 1. Backfill missing `compat` (e.g. `forceAdaptiveThinking: true`) and `thinkingLevelMap`
 *    on custom / coding-plan providers (such as `minimax-cn-coding-plan`).
 * 2. Detect and clean up accidental flat `models: [...]` catalog dumps that clobbered a
 *    Pi built-in provider (such as `opencode-go`) while preserving any stored `apiKey` / custom `baseUrl`.
 */
export function repairModelsJsonDoc(
  rawDoc: PiModelsJsonDoc,
  catalog?: Record<string, ModelsDevProviderLike> | null,
): { doc: PiModelsJsonDoc; changed: boolean; repairedProviders: string[] } {
  if (!rawDoc || typeof rawDoc !== "object" || !rawDoc.providers || typeof rawDoc.providers !== "object") {
    return { doc: rawDoc, changed: false, repairedProviders: [] };
  }

  let changed = false;
  const repairedProviders: string[] = [];
  const nextProviders: Record<string, PiProviderJsonEntry> = {};

  for (const [providerId, cfg] of Object.entries(rawDoc.providers)) {
    if (!cfg || typeof cfg !== "object") {
      nextProviders[providerId] = cfg;
      continue;
    }

    // 1. Detect accidental flat models.dev dump over a Pi built-in provider
    if (isPiBuiltinProvider(providerId) && Array.isArray(cfg.models) && cfg.models.length > 0) {
      const hasAnyCustomCompatOrMap = cfg.models.some(
        (m) =>
          m &&
          typeof m === "object" &&
          (m.compat !== undefined ||
            m.thinkingLevelMap !== undefined ||
            m.api !== undefined ||
            m.baseUrl !== undefined),
      );
      const catalogEntry = catalog?.[providerId];
      const catalogBase = catalogEntry?.api?.trim().replace(/\/+$/, "").replace(/\/v1$/, "") ?? "";
      const cfgBase = (cfg.baseUrl ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
      const looksLikeCatalogDump =
        !hasAnyCustomCompatOrMap &&
        (isMultiProtocolBuiltinProvider(providerId) ||
          (catalogBase !== "" && cfgBase.toLowerCase() === catalogBase.toLowerCase()));

      if (looksLikeCatalogDump) {
        changed = true;
        repairedProviders.push(providerId);
        // Strip the clobbering flat models/api (and flat baseUrl for multi-protocol built-ins)
        const cleaned: PiProviderJsonEntry = { ...cfg };
        delete cleaned.models;
        delete cleaned.api;
        if (isMultiProtocolBuiltinProvider(providerId) || (catalogBase !== "" && cfgBase.toLowerCase() === catalogBase.toLowerCase())) {
          delete cleaned.baseUrl;
        }
        // Only keep provider entry if meaningful overrides remain (e.g. apiKey / headers / custom baseUrl)
        const remainingKeys = Object.keys(cleaned).filter((k) => cleaned[k] !== undefined);
        if (remainingKeys.length > 0) {
          nextProviders[providerId] = cleaned;
        }
        continue;
      }
    }

    // 2. Validate schema bounds (contextWindow > 0, maxTokens > 0, prune broken non-chat
    //    image/video entries) and backfill missing compat / thinkingLevelMap on custom providers.
    if (Array.isArray(cfg.models) && cfg.models.length > 0) {
      const providerApi = typeof cfg.api === "string" && cfg.api.trim() ? cfg.api.trim() : "openai-completions";
      const providerBaseUrl = typeof cfg.baseUrl === "string" ? cfg.baseUrl : "";
      let provChanged = false;

      // Count how many models are valid chat models so we never prune a provider down to 0 entries
      const chatCandidateCount = cfg.models.reduce((acc, m) => {
        if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.id.trim()) return acc;
        if (m.type !== undefined && m.type !== "chat") return acc + 1;
        const catModel = findCatalogModel(catalog, providerId, m.id);
        return !catModel || isCatalogChatModel(catModel) ? acc + 1 : acc;
      }, 0);

      const nextModels: PiModelJsonEntry[] = [];
      for (const m of cfg.models) {
        if (!m || typeof m !== "object" || typeof m.id !== "string" || !m.id.trim()) {
          provChanged = true;
          continue;
        }
        const isChatEntry = m.type === undefined || m.type === "chat";
        const catModel = findCatalogModel(catalog, providerId, m.id);
        const badContextWindow =
          isChatEntry &&
          m.contextWindow !== undefined &&
          !(typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow) && m.contextWindow > 0);
        const badMaxTokens =
          isChatEntry &&
          m.maxTokens !== undefined &&
          !(typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens) && m.maxTokens > 0);

        // Drop non-chat (image/video/audio-only) catalog models that were written as broken chat entries
        if (
          isChatEntry &&
          (badContextWindow || badMaxTokens) &&
          catModel &&
          !isCatalogChatModel(catModel) &&
          chatCandidateCount > 0
        ) {
          provChanged = true;
          continue;
        }

        let updated: PiModelJsonEntry = m;
        let entryChanged = false;

        if (badContextWindow) {
          updated = {
            ...updated,
            contextWindow: positiveNumberOr(catModel?.limit?.context, DEFAULT_CONTEXT_WINDOW),
          };
          entryChanged = true;
        }
        if (badMaxTokens) {
          updated = {
            ...updated,
            maxTokens: positiveNumberOr(catModel?.limit?.output, DEFAULT_MAX_TOKENS),
          };
          entryChanged = true;
        }
        if (typeof updated.name === "string" && !updated.name.trim()) {
          updated = { ...updated, name: updated.id };
          entryChanged = true;
        }
        if (updated.cost && typeof updated.cost === "object") {
          const c = updated.cost;
          const fixedCost = {
            input: nonNegativeNumberOr(c.input),
            output: nonNegativeNumberOr(c.output),
            cacheRead: nonNegativeNumberOr(c.cacheRead),
            cacheWrite: nonNegativeNumberOr(c.cacheWrite),
          };
          if (
            fixedCost.input !== c.input ||
            fixedCost.output !== c.output ||
            fixedCost.cacheRead !== c.cacheRead ||
            fixedCost.cacheWrite !== c.cacheWrite
          ) {
            updated = { ...updated, cost: fixedCost };
            entryChanged = true;
          }
        }

        if (isChatEntry) {
          const modelApi = typeof updated.api === "string" && updated.api.trim() ? updated.api.trim() : providerApi;
          const modelBaseUrl =
            typeof updated.baseUrl === "string" && updated.baseUrl.trim() ? updated.baseUrl.trim() : providerBaseUrl;
          const reasoning =
            typeof updated.reasoning === "boolean" ? updated.reasoning : Boolean(catModel?.reasoning);
          if (reasoning) {
            const nextMap =
              updated.thinkingLevelMap ??
              buildPiThinkingLevelMap({
                api: modelApi,
                providerId,
                baseUrl: modelBaseUrl,
                modelId: updated.id,
                reasoning,
                reasoningOptions: catModel?.reasoning_options,
              });
            const cleanMap = nextMap
              ? (Object.fromEntries(
                  Object.entries(nextMap).filter(([, v]) => v !== undefined),
                ) as PiThinkingLevelMap)
              : undefined;
            const nextCompat = buildPiModelCompat({
              api: modelApi,
              providerId,
              baseUrl: modelBaseUrl,
              modelId: updated.id,
              reasoning,
              reasoningOptions: catModel?.reasoning_options,
              existingCompat: updated.compat,
            });

            const mapAdded = !updated.thinkingLevelMap && cleanMap && Object.keys(cleanMap).length > 0;
            const compatChanged =
              nextCompat !== undefined &&
              JSON.stringify(nextCompat) !== JSON.stringify(updated.compat ?? undefined);
            const reasoningAdded = updated.reasoning === undefined && reasoning;

            if (mapAdded || compatChanged || reasoningAdded) {
              updated = {
                ...updated,
                reasoning,
                ...(cleanMap && Object.keys(cleanMap).length > 0 ? { thinkingLevelMap: cleanMap } : {}),
                ...(nextCompat ? { compat: nextCompat } : {}),
              };
              entryChanged = true;
            }
          }
        }

        if (entryChanged) provChanged = true;
        nextModels.push(updated);
      }

      if (provChanged) {
        changed = true;
        repairedProviders.push(providerId);
        nextProviders[providerId] = { ...cfg, models: nextModels };
        continue;
      }
    }

    nextProviders[providerId] = cfg;
  }

  return {
    doc: changed ? { ...rawDoc, providers: nextProviders } : rawDoc,
    changed,
    repairedProviders,
  };
}

const repairedMtimeByPath = new Map<string, number>();

/**
 * Synchronously check & self-heal `<piHome>/models.json` at most once per file mtime.
 * Non-fatal: never throws on corrupt/missing files.
 */
export function repairModelsJsonFileSync(piHome: string): { changed: boolean; repairedProviders: string[] } {
  const modelsPath = path.join(piHome, "models.json");
  try {
    if (!fs.existsSync(modelsPath)) return { changed: false, repairedProviders: [] };
    const stat = fs.statSync(modelsPath);
    if (repairedMtimeByPath.get(modelsPath) === stat.mtimeMs) {
      return { changed: false, repairedProviders: [] };
    }
    const rawText = fs.readFileSync(modelsPath, "utf8");
    const parsed = JSON.parse(rawText) as PiModelsJsonDoc;

    let catalog: Record<string, ModelsDevProviderLike> | null = null;
    const cachePath = path.join(piHome, "models-dev-cache.json");
    try {
      if (fs.existsSync(cachePath)) {
        catalog = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, ModelsDevProviderLike>;
      }
    } catch {
      catalog = null;
    }

    const res = repairModelsJsonDoc(parsed, catalog);
    if (res.changed) {
      fs.writeFileSync(modelsPath, JSON.stringify(res.doc, null, 2), "utf8");
      const newStat = fs.statSync(modelsPath);
      repairedMtimeByPath.set(modelsPath, newStat.mtimeMs);
      console.log(`[pi] auto-repaired models.json (${modelsPath}): ${res.repairedProviders.join(", ")}`);
    } else {
      repairedMtimeByPath.set(modelsPath, stat.mtimeMs);
    }
    return { changed: res.changed, repairedProviders: res.repairedProviders };
  } catch {
    return { changed: false, repairedProviders: [] };
  }
}
