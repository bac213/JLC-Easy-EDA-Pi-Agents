import fs from "node:fs";
import path from "node:path";
import { mapControlError, ok, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function getDaemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

const ALL_SEARCH_ENGINES = [
  "gemini_grounding",
  "serper",
  "bocha",
  "zhipu",
  "tavily",
  "deepseek",
  "searxng",
  "bing",
  "duckduckgo",
  "sogou",
  "baidu",
  "csdn",
] as const;

type SearchEngineId = (typeof ALL_SEARCH_ENGINES)[number];

type WebSearchPreferredProvider = "auto" | SearchEngineId;

type ZhipuSearchEngine = "search_std" | "search_pro";

type OcrProviderId = "mistral" | "zhipu" | "openai_compat" | "vision_fallback";

interface StoredToolsConfig {
  search: {
    provider: WebSearchPreferredProvider;
    enabledEngines?: SearchEngineId[];
    geminiApiKey?: string;
    geminiBaseUrl?: string;
    geminiModel?: string;
    serperApiKey?: string;
    bochaApiKey?: string;
    zhipuApiKey?: string;
    zhipuSearchEngine?: ZhipuSearchEngine;
    tavilyApiKey?: string;
    deepseekApiKey?: string;
    searxngUrl?: string;
    jinaReaderEnabled?: boolean;
    jinaApiKey?: string;
  };
  vision: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
  };
  ocr: {
    enabled: boolean;
    provider: OcrProviderId;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    autoFallbackScanned: boolean;
  };
}

const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash";
const DEFAULT_ZHIPU_SEARCH_ENGINE: ZhipuSearchEngine = "search_pro";

const VALID_SEARCH_ENGINES = new Set<string>(ALL_SEARCH_ENGINES);

const VALID_SEARCH_PROVIDERS = new Set<WebSearchPreferredProvider>([
  "auto",
  ...ALL_SEARCH_ENGINES,
]);

const SEARCH_PROVIDER_SHORT_LABELS: Record<WebSearchPreferredProvider, string> = {
  auto: "Auto",
  gemini_grounding: "Gemini",
  serper: "Serper",
  bocha: "Bocha",
  zhipu: "Zhipu",
  tavily: "Tavily",
  deepseek: "DeepSeek",
  searxng: "SearXNG",
  bing: "Bing",
  sogou: "Sogou",
  duckduckgo: "DDG",
  baidu: "Baidu",
  csdn: "CSDN",
};

function normalizeEnabledEngines(raw: unknown): SearchEngineId[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<SearchEngineId>();
  const out: SearchEngineId[] = [];
  for (const item of raw) {
    const id = trimOpt(item)?.toLowerCase();
    if (id && VALID_SEARCH_ENGINES.has(id) && !seen.has(id as SearchEngineId)) {
      seen.add(id as SearchEngineId);
      out.push(id as SearchEngineId);
    }
  }
  return out;
}

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(/* turbopackIgnore: true */ process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function getConfigPath(): string {
  return path.join(/* turbopackIgnore: true */ resolvePiHome(), "tools-config.json");
}

function getPresetsPath(): string {
  return path.join(/* turbopackIgnore: true */ resolvePiHome(), "tools-presets.json");
}

interface StoredToolsPreset {
  id: string;
  name: string;
  config: StoredToolsConfig;
  updatedAt: number;
}

interface StoredToolsPresetsFile {
  activePresetId: string | null;
  presets: StoredToolsPreset[];
}

function readPresetsFile(): StoredToolsPresetsFile {
  const p = getPresetsPath();
  try {
    if (!fs.existsSync(p)) return { activePresetId: null, presets: [] };
    const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as Partial<StoredToolsPresetsFile>;
    const presets: StoredToolsPreset[] = Array.isArray(parsed.presets)
      ? parsed.presets
          .filter(
            (x): x is StoredToolsPreset =>
              Boolean(
                x && typeof x.id === "string" && typeof x.name === "string" && x.name.trim() && x.config,
              ),
          )
          .map((x) => ({
            ...x,
            config: normalizeStoredConfig(x.config as unknown as Record<string, unknown>),
          }))
      : [];
    const activePresetId =
      typeof parsed.activePresetId === "string" &&
      presets.some((x) => x.id === parsed.activePresetId)
        ? parsed.activePresetId
        : null;
    return { activePresetId, presets };
  } catch {
    return { activePresetId: null, presets: [] };
  }
}

function writePresetsFile(store: StoredToolsPresetsFile): StoredToolsPresetsFile {
  const p = getPresetsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  return store;
}

/**
 * Raw on-disk object, so writing back `search` / `vision` / `ocr` never drops
 * the other top-level keys (`memory` above all) that other routes own.
 */
function readRawConfigFile(): Record<string, unknown> {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function writeStoredConfig(cfg: StoredToolsConfig): void {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const merged: Record<string, unknown> = { ...readRawConfigFile(), ...cfg };
  fs.writeFileSync(cfgPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

function summarizeToolsPreset(cfg: StoredToolsConfig): string {
  const parts: string[] = [];
  if (Array.isArray(cfg.search.enabledEngines) && cfg.search.enabledEngines.length > 0) {
    const top = cfg.search.enabledEngines
      .slice(0, 2)
      .map((id) => SEARCH_PROVIDER_SHORT_LABELS[id] ?? id)
      .join("→");
    const more = cfg.search.enabledEngines.length > 2 ? `+${cfg.search.enabledEngines.length - 2}` : "";
    parts.push(`Search:${top}${more}`);
  } else {
    const searchLabel = SEARCH_PROVIDER_SHORT_LABELS[cfg.search.provider] ?? cfg.search.provider;
    parts.push(`Search:${searchLabel}`);
  }
  if (cfg.ocr.enabled) parts.push(`OCR:${cfg.ocr.modelId || cfg.ocr.provider}`);
  if (cfg.vision.enabled) parts.push(`Vision:${cfg.vision.modelId}`);
  return parts.join(" · ");
}

function trimOpt(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s || undefined;
}

function maskKey(k?: string): string {
  if (!k) return "";
  if (k.length <= 8) return `${k.slice(0, 2)}••••`;
  return `${k.slice(0, 4)}••••${k.slice(-4)}`;
}

function normalizeZhipuSearchEngine(v: unknown): ZhipuSearchEngine {
  return trimOpt(v) === "search_std" ? "search_std" : DEFAULT_ZHIPU_SEARCH_ENGINE;
}

function normalizeStoredConfig(raw: Record<string, unknown>): StoredToolsConfig {
  const sRec = (raw.search && typeof raw.search === "object" ? raw.search : {}) as Record<string, unknown>;
  const vRec = (raw.vision && typeof raw.vision === "object" ? raw.vision : {}) as Record<string, unknown>;
  const oRec = (raw.ocr && typeof raw.ocr === "object" ? raw.ocr : {}) as Record<string, unknown>;
  const sp = trimOpt(sRec.provider)?.toLowerCase() as WebSearchPreferredProvider | undefined;
  const enabledEngines = normalizeEnabledEngines(sRec.enabledEngines);
  const geminiApiKey = trimOpt(sRec.geminiApiKey);
  const geminiBaseUrl = trimOpt(sRec.geminiBaseUrl);
  const geminiModel = trimOpt(sRec.geminiModel) ?? DEFAULT_GEMINI_MODEL;
  const serperApiKey = trimOpt(sRec.serperApiKey);
  const bochaApiKey = trimOpt(sRec.bochaApiKey);
  const zhipuApiKey = trimOpt(sRec.zhipuApiKey);
  const zhipuSearchEngine = normalizeZhipuSearchEngine(sRec.zhipuSearchEngine);
  const tavilyApiKey = trimOpt(sRec.tavilyApiKey);
  const deepseekApiKey = trimOpt(sRec.deepseekApiKey);
  const searxngUrl = trimOpt(sRec.searxngUrl);
  const jinaReaderEnabled =
    typeof sRec.jinaReaderEnabled === "boolean" ? sRec.jinaReaderEnabled : true;
  const jinaApiKey = trimOpt(sRec.jinaApiKey);
  return {
    search: {
      provider: sp && VALID_SEARCH_PROVIDERS.has(sp) ? sp : "auto",
      ...(enabledEngines !== undefined ? { enabledEngines } : {}),
      ...(geminiApiKey ? { geminiApiKey } : {}),
      ...(geminiBaseUrl ? { geminiBaseUrl } : {}),
      geminiModel,
      ...(serperApiKey ? { serperApiKey } : {}),
      ...(bochaApiKey ? { bochaApiKey } : {}),
      ...(zhipuApiKey ? { zhipuApiKey } : {}),
      zhipuSearchEngine,
      ...(tavilyApiKey ? { tavilyApiKey } : {}),
      ...(deepseekApiKey ? { deepseekApiKey } : {}),
      ...(searxngUrl ? { searxngUrl } : {}),
      jinaReaderEnabled,
      ...(jinaApiKey ? { jinaApiKey } : {}),
    },
    vision: {
      enabled: Boolean(vRec.enabled),
      provider: trimOpt(vRec.provider) ?? "mistral",
      modelId: trimOpt(vRec.modelId) ?? "mistral-large-4",
      ...(trimOpt(vRec.baseUrl) ? { baseUrl: trimOpt(vRec.baseUrl) } : {}),
      ...(trimOpt(vRec.apiKey) ? { apiKey: trimOpt(vRec.apiKey) } : {}),
    },
    ocr: {
      enabled: Boolean(oRec.enabled),
      provider:
        trimOpt(oRec.provider) === "zhipu" ||
        trimOpt(oRec.provider) === "openai_compat" ||
        trimOpt(oRec.provider) === "vision_fallback"
          ? (trimOpt(oRec.provider) as OcrProviderId)
          : "mistral",
      modelId: trimOpt(oRec.modelId) ?? "mistral-ocr-4-1",
      baseUrl: trimOpt(oRec.baseUrl) ?? "https://api.mistral.ai/v1",
      ...(trimOpt(oRec.apiKey) ? { apiKey: trimOpt(oRec.apiKey) } : {}),
      autoFallbackScanned:
        typeof oRec.autoFallbackScanned === "boolean" ? oRec.autoFallbackScanned : true,
    },
  };
}

function readStoredConfig(): StoredToolsConfig {
  return normalizeStoredConfig(readRawConfigFile());
}

function hasInheritedKey(provider: string, envVars: string[]): boolean {
  for (const ev of envVars) {
    if (process.env[ev]?.trim()) return true;
  }
  try {
    const authPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "auth.json");
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
      const entry = auth[provider];
      if (typeof entry === "string" && entry.trim()) return true;
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        if (
          (typeof rec.key === "string" && rec.key.trim()) ||
          (typeof rec.apiKey === "string" && rec.apiKey.trim()) ||
          (typeof rec.access === "string" && rec.access.trim())
        ) {
          return true;
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const modelsPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { apiKey?: string }>;
      };
      if (parsed.providers?.[provider]?.apiKey?.trim()) return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function readInheritedBaseUrl(providers: string[]): string | undefined {
  try {
    const modelsPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { baseUrl?: string }>;
      };
      if (parsed.providers && typeof parsed.providers === "object") {
        for (const p of providers) {
          const u = trimOpt(parsed.providers[p]?.baseUrl);
          if (u) return u.replace(/\/+$/, "");
        }
      }
    }
  } catch {
    // ignore
  }
  return undefined;
}

function deriveDefaultEnabledEngines(
  cfg: StoredToolsConfig,
  inherited: {
    geminiKey: boolean;
    serperEnv: boolean;
    bochaEnv: boolean;
    zhipuKey: boolean;
    tavilyEnv: boolean;
    searxngEnv: boolean;
  },
): SearchEngineId[] {
  const out: SearchEngineId[] = [];
  const add = (id: SearchEngineId) => {
    if (!out.includes(id)) out.push(id);
  };
  if (cfg.search.provider !== "auto" && VALID_SEARCH_ENGINES.has(cfg.search.provider)) {
    add(cfg.search.provider as SearchEngineId);
  }
  if (cfg.search.geminiApiKey || inherited.geminiKey) add("gemini_grounding");
  if (cfg.search.bochaApiKey || inherited.bochaEnv) add("bocha");
  if (cfg.search.zhipuApiKey || inherited.zhipuKey) add("zhipu");
  if (cfg.search.serperApiKey || inherited.serperEnv) add("serper");
  if (cfg.search.tavilyApiKey || inherited.tavilyEnv) add("tavily");
  if (cfg.search.deepseekApiKey) add("deepseek");
  if (cfg.search.searxngUrl || inherited.searxngEnv) add("searxng");
  // Always enable reliable free fallback engines by default
  add("bing");
  add("duckduckgo");
  add("sogou");
  add("baidu");
  return out;
}

function toClientView(cfg: StoredToolsConfig, presetsStore = readPresetsFile()) {
  const inheritedGeminiBaseUrl = readInheritedBaseUrl(["google", "gemini"]);
  const inherited = {
    geminiKey:
      hasInheritedKey("google", ["GEMINI_API_KEY", "GOOGLE_API_KEY"]) ||
      hasInheritedKey("gemini", ["GEMINI_API_KEY", "GOOGLE_API_KEY"]),
    ...(inheritedGeminiBaseUrl ? { geminiBaseUrl: inheritedGeminiBaseUrl } : {}),
    serperEnv: Boolean(process.env.SERPER_API_KEY?.trim()),
    bochaEnv: Boolean(process.env.BOCHA_API_KEY?.trim()),
    zhipuKey:
      hasInheritedKey("zhipu", ["ZHIPU_API_KEY", "ZAI_API_KEY"]) ||
      hasInheritedKey("zai", ["ZAI_API_KEY", "ZHIPU_API_KEY"]) ||
      hasInheritedKey("zai-coding-cn", ["ZAI_CODING_CN_API_KEY"]),
    tavilyEnv: Boolean(process.env.TAVILY_API_KEY?.trim()),
    searxngEnv: Boolean(process.env.SEARXNG_URL?.trim()),
    deepseekKey: hasInheritedKey("deepseek", ["DEEPSEEK_API_KEY"]),
    jinaEnv: Boolean(process.env.JINA_API_KEY?.trim()),
    mistralKey: hasInheritedKey("mistral", ["MISTRAL_API_KEY"]),
    visionProviderKey: hasInheritedKey(cfg.vision.provider, [
      `${cfg.vision.provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
    ]),
  };
  const effectiveEnabledEngines = Array.isArray(cfg.search.enabledEngines)
    ? cfg.search.enabledEngines
    : deriveDefaultEnabledEngines(cfg, inherited);
  return {
    config: {
      search: {
        provider: cfg.search.provider,
        enabledEngines: effectiveEnabledEngines,
        hasCustomEnabledEngines: Array.isArray(cfg.search.enabledEngines),
        geminiBaseUrl: cfg.search.geminiBaseUrl ?? "",
        geminiModel: cfg.search.geminiModel || DEFAULT_GEMINI_MODEL,
        hasGeminiApiKey: Boolean(cfg.search.geminiApiKey),
        geminiApiKeyPreview: maskKey(cfg.search.geminiApiKey),
        hasSerperApiKey: Boolean(cfg.search.serperApiKey),
        serperApiKeyPreview: maskKey(cfg.search.serperApiKey),
        hasBochaApiKey: Boolean(cfg.search.bochaApiKey),
        bochaApiKeyPreview: maskKey(cfg.search.bochaApiKey),
        hasZhipuApiKey: Boolean(cfg.search.zhipuApiKey),
        zhipuApiKeyPreview: maskKey(cfg.search.zhipuApiKey),
        zhipuSearchEngine: normalizeZhipuSearchEngine(cfg.search.zhipuSearchEngine),
        hasTavilyApiKey: Boolean(cfg.search.tavilyApiKey),
        tavilyApiKeyPreview: maskKey(cfg.search.tavilyApiKey),
        hasDeepseekApiKey: Boolean(cfg.search.deepseekApiKey),
        deepseekApiKeyPreview: maskKey(cfg.search.deepseekApiKey),
        searxngUrl: cfg.search.searxngUrl ?? "",
        jinaReaderEnabled: cfg.search.jinaReaderEnabled !== false,
        hasJinaApiKey: Boolean(cfg.search.jinaApiKey),
        jinaApiKeyPreview: maskKey(cfg.search.jinaApiKey),
      },
      vision: {
        enabled: cfg.vision.enabled,
        provider: cfg.vision.provider,
        modelId: cfg.vision.modelId,
        baseUrl: cfg.vision.baseUrl ?? "",
        hasApiKey: Boolean(cfg.vision.apiKey),
        apiKeyPreview: maskKey(cfg.vision.apiKey),
      },
      ocr: {
        enabled: cfg.ocr.enabled,
        provider: cfg.ocr.provider,
        modelId: cfg.ocr.modelId,
        baseUrl: cfg.ocr.baseUrl ?? "https://api.mistral.ai/v1",
        hasApiKey: Boolean(cfg.ocr.apiKey),
        apiKeyPreview: maskKey(cfg.ocr.apiKey),
        autoFallbackScanned: cfg.ocr.autoFallbackScanned,
      },
    },
    inherited,
    presets: presetsStore.presets.map((p) => ({
      id: p.id,
      name: p.name,
      updatedAt: p.updatedAt,
      summary: summarizeToolsPreset(p.config),
    })),
    activePresetId: presetsStore.activePresetId,
    configPath: getConfigPath(),
  };
}

export async function GET() {
  try {
    const cfg = readStoredConfig();
    return ok(toClientView(cfg));
  } catch (err) {
    return mapControlError(err);
  }
}

interface UpdateToolsPayload {
  activePresetId?: string | null;
  search?: {
    provider?: string;
    enabledEngines?: string[];
    clearEnabledEngines?: boolean;
    geminiApiKey?: string;
    clearGeminiApiKey?: boolean;
    geminiBaseUrl?: string;
    geminiModel?: string;
    serperApiKey?: string;
    clearSerperApiKey?: boolean;
    bochaApiKey?: string;
    clearBochaApiKey?: boolean;
    zhipuApiKey?: string;
    clearZhipuApiKey?: boolean;
    zhipuSearchEngine?: string;
    tavilyApiKey?: string;
    clearTavilyApiKey?: boolean;
    deepseekApiKey?: string;
    clearDeepseekApiKey?: boolean;
    searxngUrl?: string;
    jinaReaderEnabled?: boolean;
    jinaApiKey?: string;
    clearJinaApiKey?: boolean;
  };
  vision?: {
    enabled?: boolean;
    provider?: string;
    modelId?: string;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
  };
  ocr?: {
    enabled?: boolean;
    provider?: string;
    modelId?: string;
    baseUrl?: string;
    apiKey?: string;
    clearApiKey?: boolean;
    autoFallbackScanned?: boolean;
  };
}

function mergeToolsConfig(prev: StoredToolsConfig, body: UpdateToolsPayload): StoredToolsConfig {
  const sBody = body.search;
  const nextSearchProv = trimOpt(sBody?.provider)?.toLowerCase() as
    | WebSearchPreferredProvider
    | undefined;
  const nextEnabledEngines = sBody?.clearEnabledEngines
    ? undefined
    : sBody && "enabledEngines" in sBody
      ? normalizeEnabledEngines(sBody.enabledEngines) ?? []
      : prev.search.enabledEngines;
  const nextGeminiKey = sBody?.clearGeminiApiKey
    ? undefined
    : trimOpt(sBody?.geminiApiKey) ?? prev.search.geminiApiKey;
  const nextGeminiBaseUrl =
    sBody && "geminiBaseUrl" in sBody ? trimOpt(sBody.geminiBaseUrl) : prev.search.geminiBaseUrl;
  const nextGeminiModel =
    sBody && "geminiModel" in sBody
      ? trimOpt(sBody.geminiModel) ?? DEFAULT_GEMINI_MODEL
      : prev.search.geminiModel ?? DEFAULT_GEMINI_MODEL;
  const nextSerperKey = sBody?.clearSerperApiKey
    ? undefined
    : trimOpt(sBody?.serperApiKey) ?? prev.search.serperApiKey;
  const nextBochaKey = sBody?.clearBochaApiKey
    ? undefined
    : trimOpt(sBody?.bochaApiKey) ?? prev.search.bochaApiKey;
  const nextZhipuKey = sBody?.clearZhipuApiKey
    ? undefined
    : trimOpt(sBody?.zhipuApiKey) ?? prev.search.zhipuApiKey;
  const nextZhipuEngine: ZhipuSearchEngine =
    sBody?.zhipuSearchEngine === "search_std" || sBody?.zhipuSearchEngine === "search_pro"
      ? sBody.zhipuSearchEngine
      : normalizeZhipuSearchEngine(prev.search.zhipuSearchEngine);
  const nextTavily = sBody?.clearTavilyApiKey
    ? undefined
    : trimOpt(sBody?.tavilyApiKey) ?? prev.search.tavilyApiKey;
  const nextDeepseek = sBody?.clearDeepseekApiKey
    ? undefined
    : trimOpt(sBody?.deepseekApiKey) ?? prev.search.deepseekApiKey;
  const nextSearxng =
    sBody && "searxngUrl" in sBody ? trimOpt(sBody.searxngUrl) : prev.search.searxngUrl;
  const nextJinaReaderEnabled =
    typeof sBody?.jinaReaderEnabled === "boolean"
      ? sBody.jinaReaderEnabled
      : prev.search.jinaReaderEnabled !== false;
  const nextJinaKey = sBody?.clearJinaApiKey
    ? undefined
    : trimOpt(sBody?.jinaApiKey) ?? prev.search.jinaApiKey;

  const nextVisionKey = body.vision?.clearApiKey
    ? undefined
    : trimOpt(body.vision?.apiKey) ?? prev.vision.apiKey;
  const nextVisionBase =
    body.vision && "baseUrl" in body.vision ? trimOpt(body.vision.baseUrl) : prev.vision.baseUrl;

  const nextOcrKey = body.ocr?.clearApiKey
    ? undefined
    : trimOpt(body.ocr?.apiKey) ?? prev.ocr.apiKey;
  const nextOcrBase =
    body.ocr && "baseUrl" in body.ocr
      ? trimOpt(body.ocr.baseUrl) ?? "https://api.mistral.ai/v1"
      : prev.ocr.baseUrl;

  return {
    search: {
      provider:
        nextSearchProv && VALID_SEARCH_PROVIDERS.has(nextSearchProv)
          ? nextSearchProv
          : prev.search.provider,
      ...(nextEnabledEngines !== undefined ? { enabledEngines: nextEnabledEngines } : {}),
      ...(nextGeminiKey ? { geminiApiKey: nextGeminiKey } : {}),
      ...(nextGeminiBaseUrl ? { geminiBaseUrl: nextGeminiBaseUrl } : {}),
      geminiModel: nextGeminiModel,
      ...(nextSerperKey ? { serperApiKey: nextSerperKey } : {}),
      ...(nextBochaKey ? { bochaApiKey: nextBochaKey } : {}),
      ...(nextZhipuKey ? { zhipuApiKey: nextZhipuKey } : {}),
      zhipuSearchEngine: nextZhipuEngine,
      ...(nextTavily ? { tavilyApiKey: nextTavily } : {}),
      ...(nextDeepseek ? { deepseekApiKey: nextDeepseek } : {}),
      ...(nextSearxng ? { searxngUrl: nextSearxng } : {}),
      jinaReaderEnabled: nextJinaReaderEnabled,
      ...(nextJinaKey ? { jinaApiKey: nextJinaKey } : {}),
    },
    vision: {
      enabled: typeof body.vision?.enabled === "boolean" ? body.vision.enabled : prev.vision.enabled,
      provider: trimOpt(body.vision?.provider) ?? prev.vision.provider,
      modelId: trimOpt(body.vision?.modelId) ?? prev.vision.modelId,
      ...(nextVisionBase ? { baseUrl: nextVisionBase } : {}),
      ...(nextVisionKey ? { apiKey: nextVisionKey } : {}),
    },
    ocr: {
      enabled: typeof body.ocr?.enabled === "boolean" ? body.ocr.enabled : prev.ocr.enabled,
      provider:
        body.ocr?.provider === "zhipu" ||
        body.ocr?.provider === "openai_compat" ||
        body.ocr?.provider === "vision_fallback" ||
        body.ocr?.provider === "mistral"
          ? body.ocr.provider
          : prev.ocr.provider,
      modelId: trimOpt(body.ocr?.modelId) ?? prev.ocr.modelId,
      ...(nextOcrBase ? { baseUrl: nextOcrBase } : {}),
      ...(nextOcrKey ? { apiKey: nextOcrKey } : {}),
      autoFallbackScanned:
        typeof body.ocr?.autoFallbackScanned === "boolean"
          ? body.ocr.autoFallbackScanned
          : prev.ocr.autoFallbackScanned,
    },
  };
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<UpdateToolsPayload>(req);
    const prev = readStoredConfig();
    const next = mergeToolsConfig(prev, body);
    writeStoredConfig(next);

    let presetsStore = readPresetsFile();
    if (body.activePresetId) {
      const idx = presetsStore.presets.findIndex((p) => p.id === body.activePresetId);
      if (idx >= 0) {
        const updated = [...presetsStore.presets];
        updated[idx] = { ...updated[idx]!, config: next, updatedAt: Date.now() };
        presetsStore = writePresetsFile({ activePresetId: updated[idx]!.id, presets: updated });
      }
    }

    return ok(toClientView(next, presetsStore));
  } catch (err) {
    return mapControlError(err);
  }
}

const BUILTIN_BASE_URLS: Record<string, string> = {
  mistral: "https://api.mistral.ai/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  zai: "https://api.z.ai/api/paas/v4",
  "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
  moonshot: "https://api.moonshot.cn/v1",
  xai: "https://api.x.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
};

function normalizeGeminiBaseUrl(raw?: string): string {
  const cleaned = trimOpt(raw);
  if (!cleaned) return "https://generativelanguage.googleapis.com";
  return cleaned
    .replace(/\/+$/, "")
    .replace(/\/v1beta\/openai$/i, "")
    .replace(/\/v1\/openai$/i, "")
    .replace(/\/v1beta$/i, "")
    .replace(/\/v1$/i, "")
    .replace(/\/openai$/i, "")
    .replace(/\/+$/, "");
}

function parseGeminiVersionScore(id: string): [number, number, number] {
  const m = /gemini-(\d+)(?:\.(\d+))?/i.exec(id);
  const major = m ? Number(m[1]) : 0;
  const minor = m && m[2] ? Number(m[2]) : 0;
  const low = id.toLowerCase();
  const tier = low.includes("flash") && !low.includes("lite") ? 3 : low.includes("pro") ? 2 : 1;
  return [major, minor, tier];
}

function compareGeminiModelIds(a: string, b: string): number {
  const sa = parseGeminiVersionScore(a);
  const sb = parseGeminiVersionScore(b);
  if (sb[0] !== sa[0]) return sb[0] - sa[0];
  if (sb[1] !== sa[1]) return sb[1] - sa[1];
  if (sb[2] !== sa[2]) return sb[2] - sa[2];
  return a.localeCompare(b);
}

function resolveProviderKey(provider: string, explicitKey?: string, storedKey?: string): string | null {
  const direct = trimOpt(explicitKey) ?? trimOpt(storedKey);
  if (direct) return direct;
  const p = provider.trim().toLowerCase();
  const envCandidates = [
    `${p.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
    ...(p === "zai" ? ["ZHIPU_API_KEY"] : []),
    ...(p === "zai-coding-cn" ? ["ZAI_API_KEY"] : []),
  ];
  for (const ev of envCandidates) {
    if (process.env[ev]?.trim()) return process.env[ev]!.trim();
  }
  try {
    const authPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "auth.json");
    if (fs.existsSync(authPath)) {
      const auth = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, unknown>;
      const entry = auth[provider] ?? auth[p];
      if (typeof entry === "string" && entry.trim()) return entry.trim();
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const k = trimOpt(rec.key) ?? trimOpt(rec.apiKey) ?? trimOpt(rec.access);
        if (k) return k;
      }
    }
  } catch {
    // ignore
  }
  try {
    const modelsPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { apiKey?: string; baseUrl?: string }>;
      };
      const rawKey = trimOpt(parsed.providers?.[provider]?.apiKey ?? parsed.providers?.[p]?.apiKey);
      if (rawKey) {
        if (/^[A-Z][A-Z0-9_]{2,}$/.test(rawKey) && process.env[rawKey]?.trim()) {
          return process.env[rawKey]!.trim();
        }
        return rawKey;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function resolveProviderBase(provider: string, explicitUrl?: string, storedUrl?: string): string | null {
  const direct = trimOpt(explicitUrl) ?? trimOpt(storedUrl);
  if (direct) return direct.replace(/\/+$/, "");
  const p = provider.trim().toLowerCase();
  try {
    const modelsPath = path.join(/* turbopackIgnore: true */ resolvePiHome(), "models.json");
    if (fs.existsSync(modelsPath)) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
        providers?: Record<string, { baseUrl?: string }>;
      };
      const u = trimOpt(parsed.providers?.[provider]?.baseUrl ?? parsed.providers?.[p]?.baseUrl);
      if (u) return u.replace(/\/+$/, "");
    }
  } catch {
    // ignore
  }
  return BUILTIN_BASE_URLS[p] ?? null;
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?:
        | "test_search"
        | "test_ocr"
        | "test_vision"
        | "fetch_models"
        | "save_preset"
        | "apply_preset"
        | "delete_preset";
      query?: string;
      engines?: string[];
      mode?: string;
      target?: "ocr" | "vision" | "gemini_grounding";
      provider?: string;
      baseUrl?: string;
      apiKey?: string;
      id?: string;
      name?: string;
      payload?: UpdateToolsPayload;
    }>(req);
    const action = body.action;

    if (action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      const prev = readStoredConfig();
      const next = body.payload ? mergeToolsConfig(prev, body.payload) : prev;
      writeStoredConfig(next);
      const store = readPresetsFile();
      const now = Date.now();
      const existingIdx = store.presets.findIndex(
        (p) => (body.id && p.id === body.id) || p.name.toLowerCase() === name.toLowerCase(),
      );
      const preset: StoredToolsPreset = {
        id:
          existingIdx >= 0
            ? store.presets[existingIdx]!.id
            : `tpreset_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        config: next,
        updatedAt: now,
      };
      const nextPresets = [...store.presets];
      if (existingIdx >= 0) nextPresets[existingIdx] = preset;
      else nextPresets.unshift(preset);
      const savedStore = writePresetsFile({
        activePresetId: preset.id,
        presets: nextPresets.slice(0, 30),
      });
      return ok(toClientView(next, savedStore));
    }

    if (action === "apply_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const target = store.presets.find((p) => p.id === body.id!.trim());
      if (!target) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      writeStoredConfig(target.config);
      const savedStore = writePresetsFile({
        activePresetId: target.id,
        presets: store.presets,
      });
      return ok(toClientView(target.config, savedStore));
    }

    if (action === "delete_preset") {
      if (!body.id?.trim()) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const nextPresets = store.presets.filter((p) => p.id !== body.id!.trim());
      const savedStore = writePresetsFile({
        activePresetId: store.activePresetId === body.id!.trim() ? null : store.activePresetId,
        presets: nextPresets,
      });
      return ok(toClientView(readStoredConfig(), savedStore));
    }

    if (action === "fetch_models") {
      const started = Date.now();
      const stored = readStoredConfig();

      if (body.target === "gemini_grounding") {
        const apiKey =
          trimOpt(body.apiKey) ??
          trimOpt(stored.search.geminiApiKey) ??
          resolveProviderKey("google") ??
          resolveProviderKey("gemini") ??
          trimOpt(process.env.GEMINI_API_KEY) ??
          trimOpt(process.env.GOOGLE_API_KEY) ??
          null;
        if (!apiKey) {
          return ok({
            ok: false,
            error: "未找到 Gemini API Key，请先在输入框或「模型」页配置",
          });
        }
        const rawBase =
          trimOpt(body.baseUrl) ??
          trimOpt(stored.search.geminiBaseUrl) ??
          readInheritedBaseUrl(["google", "gemini"]) ??
          "https://generativelanguage.googleapis.com";
        const nativeBase = normalizeGeminiBaseUrl(rawBase);

        const list: Array<{ id: string; displayName?: string }> = [];
        const seen = new Set<string>();
        const pushModel = (id: string, displayName?: string) => {
          const cleanId = id.replace(/^models\//i, "").trim();
          if (!cleanId || seen.has(cleanId)) return;
          const low = cleanId.toLowerCase();
          if (/(embedding|imagen|veo|aqa|tts|audio-only|bisheng)/i.test(low)) return;
          seen.add(cleanId);
          list.push({ id: cleanId, ...(displayName?.trim() ? { displayName: displayName.trim() } : {}) });
        };

        let lastErr = "";
        try {
          const nativeRes = await fetch(`${nativeBase}/v1beta/models?pageSize=100`, {
            method: "GET",
            headers: { "x-goog-api-key": apiKey },
            signal: AbortSignal.timeout(12000),
          });
          if (nativeRes.ok) {
            const raw = (await nativeRes.json()) as {
              models?: Array<{
                name?: string;
                displayName?: string;
                supportedGenerationMethods?: string[];
              }>;
              data?: Array<{ id?: string }>;
            };
            if (Array.isArray(raw.models)) {
              for (const m of raw.models) {
                const methods = Array.isArray(m.supportedGenerationMethods)
                  ? m.supportedGenerationMethods
                  : [];
                if (methods.length > 0 && !methods.includes("generateContent")) continue;
                const name = trimOpt(m.name);
                if (!name || !/gemini/i.test(name)) continue;
                pushModel(name, m.displayName);
              }
            } else if (Array.isArray(raw.data)) {
              for (const item of raw.data) {
                const id = trimOpt(item?.id);
                if (id && /gemini/i.test(id)) pushModel(id);
              }
            }
          } else {
            const txt = await nativeRes.text().catch(() => "");
            lastErr = `HTTP ${nativeRes.status}: ${txt.slice(0, 160)}`;
          }
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }

        // Fallback for custom OpenAI-compatible relays if native /v1beta/models returned nothing
        const isOfficialHost = /^https:\/\/generativelanguage\.googleapis\.com$/i.test(nativeBase);
        if (list.length === 0 && !isOfficialHost) {
          try {
            const fallbackUrl = `${rawBase.replace(/\/+$/, "")}/models`;
            const fbRes = await fetch(fallbackUrl, {
              method: "GET",
              headers: { Authorization: `Bearer ${apiKey}` },
              signal: AbortSignal.timeout(12000),
            });
            if (fbRes.ok) {
              const raw = (await fbRes.json()) as { data?: Array<{ id?: string }> };
              for (const item of raw.data ?? []) {
                const id = trimOpt(item?.id);
                if (id && /gemini/i.test(id)) pushModel(id);
              }
            } else if (!lastErr) {
              const txt = await fbRes.text().catch(() => "");
              lastErr = `HTTP ${fbRes.status}: ${txt.slice(0, 160)}`;
            }
          } catch (err) {
            if (!lastErr) lastErr = err instanceof Error ? err.message : String(err);
          }
        }

        if (list.length === 0) {
          return ok({
            ok: false,
            elapsedMs: Date.now() - started,
            error: lastErr
              ? `获取 Gemini 模型列表失败 (${lastErr})`
              : "未获取到支持 generateContent 的 Gemini 模型",
          });
        }

        list.sort((a, b) => compareGeminiModelIds(a.id, b.id));
        return ok({
          ok: true,
          elapsedMs: Date.now() - started,
          provider: "google",
          total: list.length,
          models: list,
        });
      }

      const target = body.target === "ocr" ? "ocr" : "vision";
      const provider =
        trimOpt(body.provider) ??
        (target === "ocr"
          ? stored.ocr.provider === "vision_fallback"
            ? stored.vision.provider
            : stored.ocr.provider === "zhipu"
              ? "zai"
              : stored.ocr.provider
          : stored.vision.provider);
      const effectiveProviderForAuth = provider === "zhipu" ? "zai" : provider;
      const baseUrl = resolveProviderBase(
        effectiveProviderForAuth,
        body.baseUrl,
        target === "ocr" ? stored.ocr.baseUrl : stored.vision.baseUrl,
      );
      const apiKey =
        resolveProviderKey(
          effectiveProviderForAuth,
          body.apiKey,
          target === "ocr" ? stored.ocr.apiKey : stored.vision.apiKey,
        ) ??
        (provider === "zhipu" || provider === "zai"
          ? resolveProviderKey("zai-coding-cn", body.apiKey, stored.ocr.apiKey)
          : null);

      if (!baseUrl) {
        return ok({ ok: false, error: `缺少提供商 "${provider}" 的 Base URL` });
      }
      if (!apiKey) {
        return ok({ ok: false, error: `未找到提供商 "${provider}" 的 API Key，请先在输入框或「模型」页配置` });
      }

      const res = await fetch(`${baseUrl}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        return ok({
          ok: false,
          elapsedMs: Date.now() - started,
          error: `获取模型列表失败 (HTTP ${res.status}): ${txt.slice(0, 180)}`,
        });
      }

      const raw = (await res.json()) as {
        data?: Array<{
          id?: string;
          capabilities?: { vision?: boolean };
        }>;
      };
      const seen = new Set<string>();
      const list: Array<{ id: string; vision?: boolean; ocr?: boolean }> = [];
      for (const item of raw.data ?? []) {
        const id = trimOpt(item?.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const low = id.toLowerCase();
        const isOcr = low.includes("ocr");
        const isVision =
          item?.capabilities?.vision === true ||
          /(vision|pixtral|large-4|large-3|4o|4\.1|4\.5|4\.6v|4v|vl|qvq|gemini|claude-3|claude-4|sonnet|opus)/i.test(
            low,
          );
        list.push({ id, ...(isVision ? { vision: true } : {}), ...(isOcr ? { ocr: true } : {}) });
      }

      list.sort((a, b) => {
        if (target === "ocr") {
          const sa = a.ocr ? 0 : 1;
          const sb = b.ocr ? 0 : 1;
          if (sa !== sb) return sa - sb;
        } else {
          const sa = a.vision && !a.ocr ? 0 : a.ocr ? 2 : 1;
          const sb = b.vision && !b.ocr ? 0 : b.ocr ? 2 : 1;
          if (sa !== sb) return sa - sb;
        }
        return a.id.localeCompare(b.id);
      });

      return ok({
        ok: true,
        elapsedMs: Date.now() - started,
        provider,
        total: list.length,
        models: list,
      });
    }

    if (action === "test_search") {
      const started = Date.now();
      const engines = Array.isArray(body.engines)
        ? body.engines.filter((e): e is string => typeof e === "string" && e.trim().length > 0)
        : [];
      const res = await fetch(`${getDaemonUrl()}/api/web/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          query: body.query?.trim() || "TPS61023 datasheet pdf",
          limit: 3,
          bypass_cooldown: true,
          ...(engines.length > 0 ? { engines } : {}),
          ...(body.mode ? { mode: body.mode } : {}),
        }),
        signal: AbortSignal.timeout(35000),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        provider_used?: string;
        synthesized_summary?: unknown;
        tried?: unknown;
        results?: unknown[];
        error?: string;
      };
      const normalizedTried = Array.isArray(data.tried)
        ? data.tried
            .map((entry) => {
              if (typeof entry === "string" && entry.trim()) {
                return { provider: entry.trim() };
              }
              if (entry && typeof entry === "object") {
                const rec = entry as Record<string, unknown>;
                const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
                if (!provider) return null;
                return {
                  provider,
                  ...(typeof rec.status === "string" ? { status: rec.status } : {}),
                  ...(typeof rec.count === "number" ? { count: rec.count } : {}),
                  ...(typeof rec.reason === "string" && rec.reason.trim()
                    ? { reason: rec.reason.trim() }
                    : {}),
                };
              }
              return null;
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
        : undefined;
      const detailedFailure =
        !data.ok && normalizedTried && normalizedTried.length > 0
          ? normalizedTried
              .filter((t) => t.status === "error" && t.reason)
              .map((t) => `${t.provider}: ${t.reason}`)
              .join("；")
          : "";
      return ok({
        ok: Boolean(res.ok && data.ok),
        elapsedMs: Date.now() - started,
        providerUsed: data.provider_used,
        count: Array.isArray(data.results) ? data.results.length : 0,
        synthesizedSummary:
          typeof data.synthesized_summary === "string" ? data.synthesized_summary : undefined,
        tried: normalizedTried,
        sampleResults: Array.isArray(data.results)
          ? data.results.slice(0, 3).map((r) => {
              const rec = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
              return {
                title: String(rec.title ?? ""),
                url: String(rec.url ?? ""),
                snippet: String(rec.snippet ?? ""),
                source: String(rec.source ?? ""),
              };
            })
          : [],
        error:
          detailedFailure ||
          data.error ||
          (!res.ok ? `HTTP ${res.status}` : undefined),
      });
    }

    if (action === "test_ocr" || action === "test_vision") {
      const started = Date.now();
      const endpoint = action === "test_ocr" ? "/api/parts/ocr/test" : "/api/vision/test";
      const res = await fetch(`${getDaemonUrl()}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(15000),
      });
      const data = (await res.json()) as Record<string, unknown>;
      return ok({
        ...data,
        elapsedMs: Date.now() - started,
      });
    }

    return ok({ ok: false, error: "Unsupported test action" }, { status: 400 });
  } catch (err) {
    return ok(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 502 },
    );
  }
}
