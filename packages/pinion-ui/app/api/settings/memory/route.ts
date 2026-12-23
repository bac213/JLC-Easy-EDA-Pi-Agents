import fs from "node:fs";
import path from "node:path";
import { mapControlError, ok, readJson } from "@/lib/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STATS_TIMEOUT_MS = 3_000;
const TEST_TIMEOUT_MS = 30_000;
const FETCH_MODELS_TIMEOUT_MS = 12_000;

function daemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

type MemoryEmbeddingProvider = "disabled" | "local-onnx" | "openai-compatible";
type MemoryRerankerProvider = "disabled" | "local-onnx" | "rerank-api";
type MemoryOnnxDevice = "auto" | "webgpu" | "dml" | "cpu" | "cuda" | "coreml";
type MemoryTrustLevel = "candidate" | "verified";
type MemoryVectorQuant = "fp16" | "int8";
type MemoryTarget = "embedding" | "reranker" | "summarizer";

/** Mirrors `PartsMemoryConfig` in packages/agent-daemon/src/tools/toolsConfig.ts. */
interface StoredMemoryConfig {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: MemoryTrustLevel;
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  activeSpaceId?: string;
  embedding: {
    provider: MemoryEmbeddingProvider;
    apiProvider?: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    dimensions?: number;
    queryPrefix?: string;
    docPrefix?: string;
    hfEndpoint?: string;
    quantization: MemoryVectorQuant;
    device?: MemoryOnnxDevice;
  };
  reranker: {
    provider: MemoryRerankerProvider;
    apiProvider?: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
    hfEndpoint?: string;
    topK: number;
    device?: MemoryOnnxDevice;
  };
  summarizer: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl?: string;
    apiKey?: string;
  };
}

const DEFAULT_MEMORY_CONFIG: StoredMemoryConfig = {
  enabled: true,
  autoIngestOnSelectionFinalize: true,
  defaultTrustOnIngest: "candidate",
  rerankSearchParts: true,
  maxVectorSpaces: 2,
  embedding: {
    provider: "disabled",
    modelId: "onnx-community/embeddinggemma-2-ONNX",
    dimensions: 256,
    queryPrefix: "task: search result | query: ",
    docPrefix: "title: none | text: ",
    quantization: "int8",
    device: "cpu",
  },
  reranker: {
    provider: "disabled",
    modelId: "onnx-community/gte-multilingual-reranker-base",
    topK: 16,
    device: "cpu",
  },
  summarizer: {
    enabled: false,
    provider: "deepseek",
    modelId: "",
  },
};

const EMBEDDING_PROVIDERS: readonly MemoryEmbeddingProvider[] = [
  "disabled",
  "local-onnx",
  "openai-compatible",
];
const RERANKER_PROVIDERS: readonly MemoryRerankerProvider[] = [
  "disabled",
  "local-onnx",
  "rerank-api",
];
const ONNX_DEVICES: readonly MemoryOnnxDevice[] = ["auto", "webgpu", "dml", "cpu", "cuda", "coreml"];

const BUILTIN_BASE_URLS: Record<string, string> = {
  siliconflow: "https://api.siliconflow.cn/v1",
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  zai: "https://open.bigmodel.cn/api/paas/v4",
  zhipu: "https://open.bigmodel.cn/api/paas/v4",
  "zai-coding-cn": "https://open.bigmodel.cn/api/coding/paas/v4",
  mistral: "https://api.mistral.ai/v1",
  jina: "https://api.jina.ai/v1",
  cohere: "https://api.cohere.com/v2",
  moonshot: "https://api.moonshot.cn/v1",
  xai: "https://api.x.ai/v1",
  groq: "https://api.groq.com/openai/v1",
  together: "https://api.together.xyz/v1",
  fireworks: "https://api.fireworks.ai/inference/v1",
  nvidia: "https://integrate.api.nvidia.com/v1",
  ollama: "http://127.0.0.1:11434/v1",
  vllm: "http://127.0.0.1:8000/v1",
  local: "http://127.0.0.1:8000/v1",
};

const BUILTIN_EMBEDDING_BASE_URLS: Record<string, string> = {
  ...BUILTIN_BASE_URLS,
  cohere: "https://api.cohere.ai/compatibility/v1",
};

const PROVIDER_ENV_VARS: Record<string, string[]> = {
  siliconflow: ["SILICONFLOW_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  openrouter: ["OPENROUTER_API_KEY"],
  deepseek: ["DEEPSEEK_API_KEY"],
  zai: ["ZAI_API_KEY", "ZHIPU_API_KEY"],
  zhipu: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
  "zai-coding-cn": ["ZAI_CODING_CN_API_KEY", "ZAI_API_KEY"],
  mistral: ["MISTRAL_API_KEY"],
  jina: ["JINA_API_KEY"],
  cohere: ["COHERE_API_KEY"],
  moonshot: ["MOONSHOT_API_KEY"],
  xai: ["XAI_API_KEY"],
  groq: ["GROQ_API_KEY"],
  together: ["TOGETHER_API_KEY"],
  fireworks: ["FIREWORKS_API_KEY"],
  nvidia: ["NVIDIA_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
};

const BASE_URL_PROVIDER_HINTS: Array<{ re: RegExp; provider: string }> = [
  { re: /siliconflow/i, provider: "siliconflow" },
  { re: /openrouter/i, provider: "openrouter" },
  { re: /deepseek/i, provider: "deepseek" },
  { re: /mistral/i, provider: "mistral" },
  { re: /moonshot/i, provider: "moonshot" },
  { re: /bigmodel\.cn\/api\/coding/i, provider: "zai-coding-cn" },
  { re: /bigmodel|z\.ai/i, provider: "zai" },
  { re: /jina\.ai/i, provider: "jina" },
  { re: /cohere\.(?:com|ai)/i, provider: "cohere" },
  { re: /x\.ai/i, provider: "xai" },
  { re: /groq/i, provider: "groq" },
  { re: /together/i, provider: "together" },
  { re: /fireworks/i, provider: "fireworks" },
  { re: /nvidia/i, provider: "nvidia" },
  { re: /openai\.com/i, provider: "openai" },
];

interface StoredMemoryPreset {
  id: string;
  name: string;
  config: StoredMemoryConfig;
  updatedAt: number;
}

interface StoredMemoryPresetsFile {
  activePresetId: string | null;
  presets: StoredMemoryPreset[];
}

function resolvePiHome(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  return path.resolve(process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function getConfigPath(): string {
  return path.join(resolvePiHome(), "tools-config.json");
}

function getPresetsPath(): string {
  return path.join(resolvePiHome(), "memory-presets.json");
}

function getModelsCacheDir(): string {
  return path.join(resolvePiHome(), "models-cache");
}

function getBundledModelsCacheDir(): string | null {
  const explicit = trimOpt(process.env.EDA_RAG_MODELS_DIR);
  if (explicit) return fs.existsSync(/* turbopackIgnore: true */ explicit) ? explicit : null;
  const sibling = path.resolve(/* turbopackIgnore: true */ resolvePiHome(), "..", "..", "rag-models");
  return fs.existsSync(/* turbopackIgnore: true */ sibling) ? sibling : null;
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

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function guessProviderFromBaseUrl(baseUrl?: string): string | null {
  const url = trimOpt(baseUrl);
  if (!url) return null;
  for (const hint of BASE_URL_PROVIDER_HINTS) {
    if (hint.re.test(url)) return hint.provider;
  }
  return null;
}

function isLocalBaseUrl(baseUrl?: string): boolean {
  const url = trimOpt(baseUrl);
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const h = parsed.hostname.toLowerCase();
    return (
      h === "127.0.0.1" ||
      h === "localhost" ||
      h === "::1" ||
      h === "[::1]" ||
      h === "0.0.0.0" ||
      h.startsWith("192.168.") ||
      h.startsWith("10.")
    );
  } catch {
    return false;
  }
}

function resolveApiEndpoint(baseUrl: string | undefined, suffix: string): string | null {
  const raw = (baseUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  if (raw.endsWith(suffix)) return raw;
  const stripped = raw.replace(/\/(chat\/completions|embeddings|rerank|models)$/, "");
  if (/\/v\d+(?:beta\d*)?$/i.test(stripped)) return `${stripped}${suffix}`;
  try {
    const parsed = new URL(stripped);
    if (parsed.pathname === "" || parsed.pathname === "/") return `${stripped}/v1${suffix}`;
  } catch {
    // fall through
  }
  return `${stripped}${suffix}`;
}

function readAuthJson(): Record<string, unknown> {
  try {
    const authPath = path.join(resolvePiHome(), "auth.json");
    if (!fs.existsSync(authPath)) return {};
    return asRecord(JSON.parse(fs.readFileSync(authPath, "utf8")) as unknown);
  } catch {
    return {};
  }
}

function readModelsJsonProviders(): Record<string, { apiKey?: string; baseUrl?: string }> {
  try {
    const modelsPath = path.join(resolvePiHome(), "models.json");
    if (!fs.existsSync(modelsPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(modelsPath, "utf8")) as {
      providers?: Record<string, { apiKey?: string; baseUrl?: string }>;
    };
    return parsed.providers && typeof parsed.providers === "object" ? parsed.providers : {};
  } catch {
    return {};
  }
}

function extractAuthEntryKey(entry: unknown): string | null {
  if (typeof entry === "string" && entry.trim()) return entry.trim();
  if (entry && typeof entry === "object") {
    const rec = entry as Record<string, unknown>;
    return trimOpt(rec.key) ?? trimOpt(rec.apiKey) ?? trimOpt(rec.access) ?? null;
  }
  return null;
}

function extractModelsProviderKey(rawKey?: string): string | null {
  const trimmed = trimOpt(rawKey);
  if (!trimmed) return null;
  if (/^[A-Z][A-Z0-9_]{2,}$/.test(trimmed) && process.env[trimmed]?.trim()) {
    return process.env[trimmed]!.trim();
  }
  return trimmed;
}

function providerAliasCandidates(provider: string): string[] {
  const raw = provider.trim();
  const p = raw.toLowerCase();
  const list = [raw, p];
  if (p === "zhipu" || p === "zai") list.push("zai", "zhipu", "zai-coding-cn");
  if (p === "zai-coding-cn") list.push("zai-coding-cn", "zai", "zhipu");
  return Array.from(new Set(list.filter(Boolean)));
}

function resolveProviderKey(
  provider: string | null | undefined,
  explicitKey?: string,
  storedKey?: string,
): string | null {
  const direct = trimOpt(explicitKey) ?? trimOpt(storedKey);
  if (direct) return direct;
  const prov = trimOpt(provider);
  if (!prov) return null;
  const p = prov.toLowerCase();
  if (p === "custom" || p === "local" || p === "ollama" || p === "vllm" || p === "local-vllm") {
    return null;
  }

  const envCandidates = new Set<string>([
    ...(PROVIDER_ENV_VARS[p] ?? []),
    `${p.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
  ]);
  for (const ev of envCandidates) {
    if (process.env[ev]?.trim()) return process.env[ev]!.trim();
  }

  const auth = readAuthJson();
  const candidates = providerAliasCandidates(prov);
  for (const key of candidates) {
    const found = extractAuthEntryKey(auth[key]);
    if (found) return found;
  }

  const providers = readModelsJsonProviders();
  for (const key of candidates) {
    const found = extractModelsProviderKey(providers[key]?.apiKey);
    if (found) return found;
  }

  return null;
}

function resolveProviderBase(
  provider: string | null | undefined,
  explicitUrl?: string,
  storedUrl?: string,
  target: MemoryTarget = "summarizer",
): string | null {
  const direct = trimOpt(explicitUrl) ?? trimOpt(storedUrl);
  if (direct) return direct.replace(/\/+$/, "");
  const prov = trimOpt(provider);
  if (!prov) return null;
  const p = prov.toLowerCase();

  const providers = readModelsJsonProviders();
  for (const key of [prov, p]) {
    const u = trimOpt(providers[key]?.baseUrl);
    if (u) return u.replace(/\/+$/, "");
  }

  const table = target === "embedding" ? BUILTIN_EMBEDDING_BASE_URLS : BUILTIN_BASE_URLS;
  return table[p] ?? null;
}

function collectInheritedProviders(): {
  providers: Record<string, boolean>;
  providerBaseUrls: Record<string, string>;
} {
  const providers: Record<string, boolean> = {};
  const providerBaseUrls: Record<string, string> = { ...BUILTIN_BASE_URLS };

  // 1. Known environment variables
  for (const [prov, envVars] of Object.entries(PROVIDER_ENV_VARS)) {
    if (envVars.some((ev) => Boolean(process.env[ev]?.trim()))) {
      providers[prov] = true;
    }
  }

  // 2. auth.json
  const auth = readAuthJson();
  for (const [prov, entry] of Object.entries(auth)) {
    if (extractAuthEntryKey(entry)) {
      providers[prov] = true;
      providers[prov.toLowerCase()] = true;
    }
  }

  // 3. models.json
  const modelProviders = readModelsJsonProviders();
  for (const [prov, cfg] of Object.entries(modelProviders)) {
    if (extractModelsProviderKey(cfg?.apiKey)) {
      providers[prov] = true;
      providers[prov.toLowerCase()] = true;
    }
    const baseUrl = trimOpt(cfg?.baseUrl);
    if (baseUrl) {
      providerBaseUrls[prov] = baseUrl.replace(/\/+$/, "");
      providerBaseUrls[prov.toLowerCase()] = baseUrl.replace(/\/+$/, "");
    }
  }

  // Mirror zhipu / zai / zai-coding-cn aliases
  if (providers.zai || providers["zai-coding-cn"] || providers.zhipu) {
    providers.zai = true;
    providers.zhipu = true;
  }

  return { providers, providerBaseUrls };
}

function effectiveExternalProvider(apiProvider?: string, baseUrl?: string): string | null {
  const explicit = trimOpt(apiProvider)?.toLowerCase();
  if (explicit && explicit !== "custom") return explicit;
  return guessProviderFromBaseUrl(baseUrl);
}

function readRawToolsConfigFile(): Record<string, unknown> {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) return {};
    return asRecord(JSON.parse(fs.readFileSync(cfgPath, "utf8")) as unknown);
  } catch {
    return {};
  }
}

/** Writes ONLY the `memory` section; every other top-level key survives. */
function writeMemorySection(next: StoredMemoryConfig): void {
  const cfgPath = getConfigPath();
  const raw = readRawToolsConfigFile();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify({ ...raw, memory: next }, null, 2)}\n`, "utf8");
}

function readPresetsFile(): StoredMemoryPresetsFile {
  const p = getPresetsPath();
  try {
    if (!fs.existsSync(p)) return { activePresetId: null, presets: [] };
    const parsed = asRecord(JSON.parse(fs.readFileSync(p, "utf8")) as unknown);
    const presets: StoredMemoryPreset[] = Array.isArray(parsed.presets)
      ? (parsed.presets as unknown[])
          .map((x) => asRecord(x))
          .filter(
            (x) =>
              typeof x.id === "string" &&
              typeof x.name === "string" &&
              Boolean((x.name as string).trim()) &&
              Boolean(x.config),
          )
          .map((x) => ({
            id: x.id as string,
            name: x.name as string,
            config: sanitizeMemoryConfig(x.config),
            updatedAt: typeof x.updatedAt === "number" ? x.updatedAt : 0,
          }))
      : [];
    const activePresetId =
      typeof parsed.activePresetId === "string" &&
      presets.some((x) => x.id === parsed.activePresetId)
        ? (parsed.activePresetId as string)
        : null;
    return { activePresetId, presets };
  } catch {
    return { activePresetId: null, presets: [] };
  }
}

function writePresetsFile(store: StoredMemoryPresetsFile): StoredMemoryPresetsFile {
  const p = getPresetsPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  return store;
}

function sanitizeMemoryConfig(raw: unknown): StoredMemoryConfig {
  const rec = asRecord(raw);
  const eRec = asRecord(rec.embedding);
  const rRec = asRecord(rec.reranker);
  const sRec = asRecord(rec.summarizer);
  const embModelId = trimOpt(eRec.modelId) ?? DEFAULT_MEMORY_CONFIG.embedding.modelId;
  const rerankModelId = trimOpt(rRec.modelId) ?? DEFAULT_MEMORY_CONFIG.reranker.modelId;
  const explicitBundledDir = trimOpt(process.env.EDA_RAG_MODELS_DIR);
  const defaultEmbProvider: MemoryEmbeddingProvider =
    explicitBundledDir && isModelCached(explicitBundledDir, embModelId)
      ? "local-onnx"
      : DEFAULT_MEMORY_CONFIG.embedding.provider;
  const defaultRerankProvider: MemoryRerankerProvider =
    explicitBundledDir && isModelCached(explicitBundledDir, rerankModelId)
      ? "local-onnx"
      : DEFAULT_MEMORY_CONFIG.reranker.provider;
  const embeddingProvider = EMBEDDING_PROVIDERS.includes(
    trimOpt(eRec.provider) as MemoryEmbeddingProvider,
  )
    ? (trimOpt(eRec.provider) as MemoryEmbeddingProvider)
    : defaultEmbProvider;
  const rerankerProvider = RERANKER_PROVIDERS.includes(
    trimOpt(rRec.provider) as MemoryRerankerProvider,
  )
    ? (trimOpt(rRec.provider) as MemoryRerankerProvider)
    : defaultRerankProvider;
  const rawQuant = trimOpt(eRec.quantization);
  const quantization =
    rawQuant === "fp16"
      ? ("fp16" as const)
      : rawQuant === "int8"
        ? ("int8" as const)
        : DEFAULT_MEMORY_CONFIG.embedding.quantization;
  const embDevice = ONNX_DEVICES.includes(trimOpt(eRec.device) as MemoryOnnxDevice)
    ? (trimOpt(eRec.device) as MemoryOnnxDevice)
    : "cpu";
  const rerankDevice = ONNX_DEVICES.includes(trimOpt(rRec.device) as MemoryOnnxDevice)
    ? (trimOpt(rRec.device) as MemoryOnnxDevice)
    : "cpu";
  const activeSpaceId = trimOpt(rec.activeSpaceId);
  const trust =
    trimOpt(rec.defaultTrustOnIngest) === "verified"
      ? ("verified" as const)
      : ("candidate" as const);

  return {
    enabled: asBool(rec.enabled, DEFAULT_MEMORY_CONFIG.enabled),
    autoIngestOnSelectionFinalize: asBool(
      rec.autoIngestOnSelectionFinalize,
      DEFAULT_MEMORY_CONFIG.autoIngestOnSelectionFinalize,
    ),
    defaultTrustOnIngest: trust,
    rerankSearchParts: asBool(rec.rerankSearchParts, DEFAULT_MEMORY_CONFIG.rerankSearchParts),
    maxVectorSpaces: clampInt(rec.maxVectorSpaces, DEFAULT_MEMORY_CONFIG.maxVectorSpaces, 1, 10),
    ...(activeSpaceId ? { activeSpaceId } : {}),
    embedding: {
      provider: embeddingProvider,
      ...(trimOpt(eRec.apiProvider) ? { apiProvider: trimOpt(eRec.apiProvider) } : {}),
      modelId: trimOpt(eRec.modelId) ?? DEFAULT_MEMORY_CONFIG.embedding.modelId,
      ...(trimOpt(eRec.baseUrl) ? { baseUrl: trimOpt(eRec.baseUrl) } : {}),
      ...(trimOpt(eRec.apiKey) ? { apiKey: trimOpt(eRec.apiKey) } : {}),
      dimensions: clampInt(
        eRec.dimensions,
        DEFAULT_MEMORY_CONFIG.embedding.dimensions ?? 256,
        1,
        4096,
      ),
      queryPrefix:
        typeof eRec.queryPrefix === "string"
          ? eRec.queryPrefix
          : DEFAULT_MEMORY_CONFIG.embedding.queryPrefix,
      docPrefix:
        typeof eRec.docPrefix === "string"
          ? eRec.docPrefix
          : DEFAULT_MEMORY_CONFIG.embedding.docPrefix,
      ...(trimOpt(eRec.hfEndpoint) ? { hfEndpoint: trimOpt(eRec.hfEndpoint) } : {}),
      quantization,
      device: embDevice,
    },
    reranker: {
      provider: rerankerProvider,
      ...(trimOpt(rRec.apiProvider) ? { apiProvider: trimOpt(rRec.apiProvider) } : {}),
      modelId: trimOpt(rRec.modelId) ?? DEFAULT_MEMORY_CONFIG.reranker.modelId,
      ...(trimOpt(rRec.baseUrl) ? { baseUrl: trimOpt(rRec.baseUrl) } : {}),
      ...(trimOpt(rRec.apiKey) ? { apiKey: trimOpt(rRec.apiKey) } : {}),
      ...(trimOpt(rRec.hfEndpoint) ? { hfEndpoint: trimOpt(rRec.hfEndpoint) } : {}),
      topK: clampInt(rRec.topK, DEFAULT_MEMORY_CONFIG.reranker.topK, 4, 50),
      device: rerankDevice,
    },
    summarizer: {
      enabled: asBool(sRec.enabled, DEFAULT_MEMORY_CONFIG.summarizer.enabled),
      provider: trimOpt(sRec.provider) ?? DEFAULT_MEMORY_CONFIG.summarizer.provider,
      modelId:
        typeof sRec.modelId === "string"
          ? sRec.modelId.trim()
          : DEFAULT_MEMORY_CONFIG.summarizer.modelId,
      ...(trimOpt(sRec.baseUrl) ? { baseUrl: trimOpt(sRec.baseUrl) } : {}),
      ...(trimOpt(sRec.apiKey) ? { apiKey: trimOpt(sRec.apiKey) } : {}),
    },
  };
}

interface MemoryEmbeddingInput {
  provider?: string;
  apiProvider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  dimensions?: number;
  queryPrefix?: string;
  docPrefix?: string;
  hfEndpoint?: string;
  quantization?: string;
  device?: string;
}

interface MemoryRerankerInput {
  provider?: string;
  apiProvider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  hfEndpoint?: string;
  topK?: number;
  device?: string;
}

interface MemorySummarizerInput {
  enabled?: boolean;
  provider?: string;
  modelId?: string;
  baseUrl?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

interface MemoryConfigInput {
  enabled?: boolean;
  autoIngestOnSelectionFinalize?: boolean;
  defaultTrustOnIngest?: string;
  rerankSearchParts?: boolean;
  maxVectorSpaces?: number;
  activeSpaceId?: string | null;
  embedding?: MemoryEmbeddingInput;
  reranker?: MemoryRerankerInput;
  summarizer?: MemorySummarizerInput;
}

interface UpdateMemoryPayload extends MemoryConfigInput {
  memory?: MemoryConfigInput;
  config?: MemoryConfigInput;
  activePresetId?: string | null;
  clearEmbeddingApiKey?: boolean;
  clearRerankerApiKey?: boolean;
  clearSummarizerApiKey?: boolean;
}

interface ExtractedInput {
  input: MemoryConfigInput;
  clearEmbedding: boolean;
  clearReranker: boolean;
  clearSummarizer: boolean;
  activePresetId: string | null | undefined;
}

/** Accepts `{ memory }`, `{ config }` or the config fields at the top level. */
function extractInput(src: unknown): ExtractedInput {
  const outer = asRecord(src);
  const inner = asRecord(
    outer.memory && typeof outer.memory === "object"
      ? outer.memory
      : outer.config && typeof outer.config === "object"
        ? outer.config
        : outer,
  );
  const emb = asRecord(inner.embedding);
  const rer = asRecord(inner.reranker);
  const sum = asRecord(inner.summarizer);
  return {
    input: inner as MemoryConfigInput,
    clearEmbedding: Boolean(outer.clearEmbeddingApiKey || emb.clearApiKey),
    clearReranker: Boolean(outer.clearRerankerApiKey || rer.clearApiKey),
    clearSummarizer: Boolean(outer.clearSummarizerApiKey || sum.clearApiKey),
    activePresetId:
      "activePresetId" in outer ? (outer.activePresetId as string | null) : undefined,
  };
}

function mergeMemoryConfig(
  prev: StoredMemoryConfig,
  input: MemoryConfigInput,
  clears: { clearEmbedding: boolean; clearReranker: boolean; clearSummarizer: boolean },
): StoredMemoryConfig {
  const emb = asRecord(input.embedding);
  const rer = asRecord(input.reranker);
  const sum = asRecord(input.summarizer);

  const nextEmbeddingKey = clears.clearEmbedding
    ? undefined
    : trimOpt(emb.apiKey) ?? prev.embedding.apiKey;
  const nextRerankerKey = clears.clearReranker
    ? undefined
    : trimOpt(rer.apiKey) ?? prev.reranker.apiKey;
  const nextSummarizerKey = clears.clearSummarizer
    ? undefined
    : trimOpt(sum.apiKey) ?? prev.summarizer.apiKey;

  const nextEmbeddingApiProv =
    "apiProvider" in emb ? trimOpt(emb.apiProvider) : prev.embedding.apiProvider;
  const nextRerankerApiProv =
    "apiProvider" in rer ? trimOpt(rer.apiProvider) : prev.reranker.apiProvider;

  const nextEmbeddingBase = "baseUrl" in emb ? trimOpt(emb.baseUrl) : prev.embedding.baseUrl;
  const nextRerankerBase = "baseUrl" in rer ? trimOpt(rer.baseUrl) : prev.reranker.baseUrl;
  const nextSummarizerBase = "baseUrl" in sum ? trimOpt(sum.baseUrl) : prev.summarizer.baseUrl;

  const nextHfEmbedding = "hfEndpoint" in emb ? trimOpt(emb.hfEndpoint) : prev.embedding.hfEndpoint;
  const nextHfReranker = "hfEndpoint" in rer ? trimOpt(rer.hfEndpoint) : prev.reranker.hfEndpoint;
  const nextActiveSpaceId =
    "activeSpaceId" in input ? trimOpt(input.activeSpaceId) : prev.activeSpaceId;

  return {
    enabled: asBool(input.enabled, prev.enabled),
    autoIngestOnSelectionFinalize: asBool(
      input.autoIngestOnSelectionFinalize,
      prev.autoIngestOnSelectionFinalize,
    ),
    defaultTrustOnIngest:
      input.defaultTrustOnIngest === "verified" || input.defaultTrustOnIngest === "candidate"
        ? input.defaultTrustOnIngest
        : prev.defaultTrustOnIngest,
    rerankSearchParts: asBool(input.rerankSearchParts, prev.rerankSearchParts),
    maxVectorSpaces: clampInt(input.maxVectorSpaces, prev.maxVectorSpaces, 1, 10),
    ...(nextActiveSpaceId ? { activeSpaceId: nextActiveSpaceId } : {}),
    embedding: {
      provider: EMBEDDING_PROVIDERS.includes(trimOpt(emb.provider) as MemoryEmbeddingProvider)
        ? (trimOpt(emb.provider) as MemoryEmbeddingProvider)
        : prev.embedding.provider,
      ...(nextEmbeddingApiProv ? { apiProvider: nextEmbeddingApiProv } : {}),
      modelId: trimOpt(emb.modelId) ?? prev.embedding.modelId,
      ...(nextEmbeddingBase ? { baseUrl: nextEmbeddingBase } : {}),
      ...(nextEmbeddingKey ? { apiKey: nextEmbeddingKey } : {}),
      dimensions: clampInt(emb.dimensions, prev.embedding.dimensions ?? 256, 1, 4096),
      queryPrefix:
        typeof emb.queryPrefix === "string" ? emb.queryPrefix : prev.embedding.queryPrefix,
      docPrefix: typeof emb.docPrefix === "string" ? emb.docPrefix : prev.embedding.docPrefix,
      ...(nextHfEmbedding ? { hfEndpoint: nextHfEmbedding } : {}),
      quantization:
        trimOpt(emb.quantization) === "int8" || trimOpt(emb.quantization) === "fp16"
          ? (trimOpt(emb.quantization) as MemoryVectorQuant)
          : prev.embedding.quantization,
      device: ONNX_DEVICES.includes(trimOpt(emb.device) as MemoryOnnxDevice)
        ? (trimOpt(emb.device) as MemoryOnnxDevice)
        : (prev.embedding.device ?? "cpu"),
    },
    reranker: {
      provider: RERANKER_PROVIDERS.includes(trimOpt(rer.provider) as MemoryRerankerProvider)
        ? (trimOpt(rer.provider) as MemoryRerankerProvider)
        : prev.reranker.provider,
      ...(nextRerankerApiProv ? { apiProvider: nextRerankerApiProv } : {}),
      modelId: trimOpt(rer.modelId) ?? prev.reranker.modelId,
      ...(nextRerankerBase ? { baseUrl: nextRerankerBase } : {}),
      ...(nextRerankerKey ? { apiKey: nextRerankerKey } : {}),
      ...(nextHfReranker ? { hfEndpoint: nextHfReranker } : {}),
      topK: clampInt(rer.topK, prev.reranker.topK, 4, 50),
      device: ONNX_DEVICES.includes(trimOpt(rer.device) as MemoryOnnxDevice)
        ? (trimOpt(rer.device) as MemoryOnnxDevice)
        : (prev.reranker.device ?? "cpu"),
    },
    summarizer: {
      enabled: asBool(sum.enabled, prev.summarizer.enabled),
      provider: trimOpt(sum.provider) ?? prev.summarizer.provider,
      modelId: typeof sum.modelId === "string" ? sum.modelId.trim() : prev.summarizer.modelId,
      ...(nextSummarizerBase ? { baseUrl: nextSummarizerBase } : {}),
      ...(nextSummarizerKey ? { apiKey: nextSummarizerKey } : {}),
    },
  };
}

function summarizeMemoryPreset(cfg: StoredMemoryConfig): string {
  const parts: string[] = [];
  parts.push(`Embedding:${cfg.embedding.provider}`);
  if (cfg.embedding.provider !== "disabled") parts.push(cfg.embedding.modelId);
  parts.push(`Rerank:${cfg.reranker.provider}`);
  if (cfg.summarizer.enabled) {
    parts.push(`Summarizer:${cfg.summarizer.modelId || cfg.summarizer.provider}`);
  }
  return parts.join(" · ");
}

function hasOnnxFile(dir: string, depth = 0): boolean {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /\.onnx$/i.test(entry.name)) return true;
      if (entry.isDirectory() && depth < 3 && hasOnnxFile(path.join(dir, entry.name), depth + 1)) {
        return true;
      }
    }
  } catch {
    /* missing directory */
  }
  return false;
}

function isModelCached(cacheDir: string, modelId?: string): boolean {
  if (!modelId) return false;
  const base = path.join(cacheDir, ...modelId.split("/").filter(Boolean));
  return hasOnnxFile(path.join(base, "onnx")) || hasOnnxFile(base);
}

function toClientView(cfg: StoredMemoryConfig, presetsStore = readPresetsFile()) {
  const cacheDir = getModelsCacheDir();
  const bundledCacheDir = getBundledModelsCacheDir();
  const { providers, providerBaseUrls } = collectInheritedProviders();
  const embProv = effectiveExternalProvider(cfg.embedding.apiProvider, cfg.embedding.baseUrl);
  const rerProv = effectiveExternalProvider(cfg.reranker.apiProvider, cfg.reranker.baseUrl);
  const sumProv = cfg.summarizer.provider;

  return {
    config: {
      enabled: cfg.enabled,
      autoIngestOnSelectionFinalize: cfg.autoIngestOnSelectionFinalize,
      defaultTrustOnIngest: cfg.defaultTrustOnIngest,
      rerankSearchParts: cfg.rerankSearchParts,
      maxVectorSpaces: cfg.maxVectorSpaces,
      activeSpaceId: cfg.activeSpaceId ?? "",
      embedding: {
        provider: cfg.embedding.provider,
        apiProvider: cfg.embedding.apiProvider ?? "",
        modelId: cfg.embedding.modelId,
        baseUrl: cfg.embedding.baseUrl ?? "",
        dimensions: cfg.embedding.dimensions ?? 256,
        queryPrefix: cfg.embedding.queryPrefix ?? "",
        docPrefix: cfg.embedding.docPrefix ?? "",
        hfEndpoint: cfg.embedding.hfEndpoint ?? "",
        quantization: cfg.embedding.quantization,
        device: cfg.embedding.device ?? "cpu",
        hasApiKey: Boolean(cfg.embedding.apiKey),
        apiKeyPreview: maskKey(cfg.embedding.apiKey),
      },
      reranker: {
        provider: cfg.reranker.provider,
        apiProvider: cfg.reranker.apiProvider ?? "",
        modelId: cfg.reranker.modelId,
        baseUrl: cfg.reranker.baseUrl ?? "",
        hfEndpoint: cfg.reranker.hfEndpoint ?? "",
        topK: cfg.reranker.topK,
        device: cfg.reranker.device ?? "cpu",
        hasApiKey: Boolean(cfg.reranker.apiKey),
        apiKeyPreview: maskKey(cfg.reranker.apiKey),
      },
      summarizer: {
        enabled: cfg.summarizer.enabled,
        provider: cfg.summarizer.provider,
        modelId: cfg.summarizer.modelId,
        baseUrl: cfg.summarizer.baseUrl ?? "",
        hasApiKey: Boolean(cfg.summarizer.apiKey),
        apiKeyPreview: maskKey(cfg.summarizer.apiKey),
      },
    },
    inherited: {
      providers,
      providerBaseUrls,
      embeddingProvider: embProv,
      embeddingProviderKey: Boolean(embProv && providers[embProv]),
      rerankerProvider: rerProv,
      rerankerProviderKey: Boolean(rerProv && providers[rerProv]),
      summarizerProvider: sumProv,
      summarizerProviderKey: Boolean(sumProv && (providers[sumProv] || providers[sumProv.toLowerCase()])),
      siliconflowKey: Boolean(providers.siliconflow),
      openaiKey: Boolean(providers.openai),
      openrouterKey: Boolean(providers.openrouter),
      deepseekKey: Boolean(providers.deepseek),
      zaiKey: Boolean(providers.zai || providers["zai-coding-cn"] || providers.zhipu),
      mistralKey: Boolean(providers.mistral),
      jinaKey: Boolean(providers.jina),
      cohereKey: Boolean(providers.cohere),
    },
    presets: presetsStore.presets.map((p) => ({
      id: p.id,
      name: p.name,
      updatedAt: p.updatedAt,
      summary: summarizeMemoryPreset(p.config),
    })),
    activePresetId: presetsStore.activePresetId,
    localModelsCached: {
      embedding:
        isModelCached(cacheDir, cfg.embedding.modelId) ||
        Boolean(bundledCacheDir && isModelCached(bundledCacheDir, cfg.embedding.modelId)),
      reranker:
        isModelCached(cacheDir, cfg.reranker.modelId) ||
        Boolean(bundledCacheDir && isModelCached(bundledCacheDir, cfg.reranker.modelId)),
      cacheDir,
      ...(bundledCacheDir ? { bundledCacheDir } : {}),
    },
    configPath: getConfigPath(),
  };
}

async function fetchDaemonStats(): Promise<{ daemonOnline: boolean; stats: unknown | null }> {
  try {
    const res = await fetch(`${daemonUrl()}/api/memory/stats`, {
      cache: "no-store",
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
    });
    if (!res.ok) return { daemonOnline: false, stats: null };
    const data = (await res.json()) as unknown;
    return { daemonOnline: true, stats: data };
  } catch {
    return { daemonOnline: false, stats: null };
  }
}

export async function GET() {
  try {
    const cfg = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
    const { daemonOnline, stats } = await fetchDaemonStats();
    return ok({ ...toClientView(cfg), stats, daemonOnline });
  } catch (err) {
    return mapControlError(err);
  }
}

export async function PUT(req: Request) {
  try {
    const body = await readJson<UpdateMemoryPayload>(req);
    const extracted = extractInput(body);
    const prev = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
    const next = mergeMemoryConfig(prev, extracted.input, extracted);
    writeMemorySection(next);

    let presetsStore = readPresetsFile();
    if (extracted.activePresetId) {
      const idx = presetsStore.presets.findIndex((p) => p.id === extracted.activePresetId);
      if (idx >= 0) {
        const updated = [...presetsStore.presets];
        updated[idx] = { ...updated[idx]!, config: next, updatedAt: Date.now() };
        presetsStore = writePresetsFile({ activePresetId: updated[idx]!.id, presets: updated });
      }
    }

    const { daemonOnline, stats } = await fetchDaemonStats();
    return ok({ ...toClientView(next, presetsStore), stats, daemonOnline });
  } catch (err) {
    return mapControlError(err);
  }
}

interface RemoteModelOption {
  id: string;
  embedding?: boolean;
  reranker?: boolean;
  chat?: boolean;
  recommended?: boolean;
}

function classifyRemoteModel(id: string): RemoteModelOption {
  const low = id.toLowerCase();
  const isReranker = /(rerank|cross-encoder)/i.test(low);
  const isEmbedding =
    !isReranker &&
    /(embed|bge-m3|bge-large|bge-base|bge-small|gte-multilingual-base|gte-large|gte-base|e5-|m3e|text-embedding|uembed|nomic-embed|mxbai-embed|arctic-embed)/i.test(
      low,
    );
  const isMedia =
    /(whisper|tts|dall-e|flux|stable-diffusion|midjourney|ocr|moderation|audio|sora|kolors|video|speech|realtime)/i.test(
      low,
    );
  const isChat = !isEmbedding && !isReranker && !isMedia;
  const isRecommendedLight =
    isChat &&
    /(deepseek-chat|mini|flash|haiku|nano|lite|small|turbo|7b|8b|9b|4b|glm-4-air|glm-4-flash)/i.test(
      low,
    );
  return {
    id,
    ...(isEmbedding ? { embedding: true } : {}),
    ...(isReranker ? { reranker: true } : {}),
    ...(isChat ? { chat: true } : {}),
    ...(isRecommendedLight ? { recommended: true } : {}),
  };
}

function extractModelIdsFromPayload(payload: unknown): string[] {
  const rec = asRecord(payload);
  const out: string[] = [];
  if (Array.isArray(rec.data)) {
    for (const item of rec.data) {
      const id = trimOpt(asRecord(item).id ?? asRecord(item).name);
      if (id) out.push(id);
    }
  }
  if (Array.isArray(rec.models)) {
    for (const item of rec.models) {
      const id =
        typeof item === "string"
          ? trimOpt(item)
          : trimOpt(asRecord(item).id ?? asRecord(item).name);
      if (id) out.push(id);
    }
  }
  return out;
}

async function handleFetchModels(body: Record<string, unknown>): Promise<ReturnType<typeof ok>> {
  const started = Date.now();
  const rawTarget = trimOpt(body.target);
  const target: MemoryTarget =
    rawTarget === "embedding" || rawTarget === "reranker" || rawTarget === "summarizer"
      ? rawTarget
      : "embedding";
  const stored = sanitizeMemoryConfig(readRawToolsConfigFile().memory);

  const storedBaseUrl = stored[target].baseUrl;
  const storedApiKey = stored[target].apiKey;
  const storedApiProvider =
    target === "summarizer" ? stored.summarizer.provider : stored[target].apiProvider;

  const explicitBaseUrl = trimOpt(body.baseUrl);
  const explicitProvider = trimOpt(body.apiProvider) ?? trimOpt(body.provider);
  const provider =
    explicitProvider && explicitProvider !== "custom"
      ? explicitProvider
      : effectiveExternalProvider(storedApiProvider, explicitBaseUrl ?? storedBaseUrl) ??
        (target === "summarizer" ? stored.summarizer.provider : "custom");

  const baseUrl = resolveProviderBase(provider, explicitBaseUrl, storedBaseUrl, target);
  if (!baseUrl) {
    return ok({ ok: false, error: `缺少提供商 "${provider}" 的 Base URL，请先填写 Base URL` });
  }

  const localEndpoint = isLocalBaseUrl(baseUrl);
  const apiKey = resolveProviderKey(provider, trimOpt(body.apiKey), storedApiKey);
  if (!apiKey && !localEndpoint) {
    return ok({
      ok: false,
      error: `未找到提供商 "${provider}" 的 API Key，请先在输入框填写或在「模型」页配置对应提供商密钥`,
    });
  }

  const modelsEndpoint = resolveApiEndpoint(baseUrl, "/models");
  if (!modelsEndpoint) {
    return ok({ ok: false, error: "无效的 Base URL" });
  }

  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  // SiliconFlow supports `?sub_type=embedding|reranker` to guarantee dedicated models are returned.
  const urlsToFetch: Array<{ url: string; forceTag?: "embedding" | "reranker" }> = [];
  if (/siliconflow/i.test(baseUrl) && (target === "embedding" || target === "reranker")) {
    const subType = target === "embedding" ? "embedding" : "reranker";
    urlsToFetch.push({ url: `${modelsEndpoint}?sub_type=${subType}`, forceTag: target });
    urlsToFetch.push({ url: modelsEndpoint });
  } else {
    urlsToFetch.push({ url: modelsEndpoint });
  }

  const seen = new Map<string, RemoteModelOption>();
  let lastHttpError: string | null = null;
  let anySuccess = false;

  const responses = await Promise.allSettled(
    urlsToFetch.map(async (entry) => {
      const res = await fetch(entry.url, {
        method: "GET",
        headers,
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_MODELS_TIMEOUT_MS),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        return { ok: false as const, status: res.status, text: txt, forceTag: entry.forceTag };
      }
      const raw = (await res.json().catch(() => ({}))) as unknown;
      return {
        ok: true as const,
        ids: extractModelIdsFromPayload(raw),
        forceTag: entry.forceTag,
      };
    }),
  );

  for (const r of responses) {
    if (r.status === "rejected") {
      lastHttpError = r.reason instanceof Error ? r.reason.message : String(r.reason);
      continue;
    }
    if (!r.value.ok) {
      lastHttpError = `获取模型列表失败 (HTTP ${r.value.status}): ${r.value.text.slice(0, 180)}`;
      continue;
    }
    anySuccess = true;
    for (const id of r.value.ids) {
      const existing = seen.get(id);
      const classified = existing ?? classifyRemoteModel(id);
      if (r.value.forceTag === "embedding") {
        classified.embedding = true;
        delete classified.reranker;
      } else if (r.value.forceTag === "reranker") {
        classified.reranker = true;
        delete classified.embedding;
      }
      seen.set(id, classified);
    }
  }

  if (!anySuccess) {
    return ok({
      ok: false,
      elapsedMs: Date.now() - started,
      error: lastHttpError || "获取模型列表失败",
    });
  }

  const list = Array.from(seen.values());
  list.sort((a, b) => {
    if (target === "embedding") {
      const sa = a.embedding ? 0 : a.reranker ? 2 : 1;
      const sb = b.embedding ? 0 : b.reranker ? 2 : 1;
      if (sa !== sb) return sa - sb;
    } else if (target === "reranker") {
      const sa = a.reranker ? 0 : a.embedding ? 2 : 1;
      const sb = b.reranker ? 0 : b.embedding ? 2 : 1;
      if (sa !== sb) return sa - sb;
    } else {
      const sa = a.recommended ? 0 : a.chat ? 1 : 2;
      const sb = b.recommended ? 0 : b.chat ? 1 : 2;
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

async function runDirectExternalTest(
  target: MemoryTarget,
  payload: Record<string, unknown>,
  started: number,
): Promise<{
  ok: boolean;
  latencyMs: number;
  detectedDim?: number;
  model?: string;
  detail?: string;
  error?: string;
}> {
  const rawProv =
    trimOpt(payload.apiProvider) ??
    trimOpt(payload.provider) ??
    guessProviderFromBaseUrl(trimOpt(payload.baseUrl)) ??
    "";
  const baseUrl = resolveProviderBase(rawProv, trimOpt(payload.baseUrl), undefined, target);
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: "缺少 Base URL，请先填写或选择服务商预设",
    };
  }
  const modelId = trimOpt(payload.modelId);
  if (!modelId) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: "缺少 Model ID，请先选择或填写模型名称",
    };
  }
  const apiKey = resolveProviderKey(rawProv, trimOpt(payload.apiKey));
  if (!apiKey && !isLocalBaseUrl(baseUrl)) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: `未找到提供商 "${rawProv || baseUrl}" 的 API Key，请先填写或在「模型」页配置`,
    };
  }

  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  if (target === "embedding") {
    const endpoint = resolveApiEndpoint(baseUrl, "/embeddings");
    if (!endpoint) {
      return { ok: false, latencyMs: Date.now() - started, error: "无效的 Embedding Base URL" };
    }
    const dims = typeof payload.dimensions === "number" && payload.dimensions > 0 ? payload.dimensions : undefined;
    const isMistral = rawProv.toLowerCase() === "mistral" || /mistral\.ai/i.test(baseUrl);
    const dimField = isMistral
      ? /codestral-embed/i.test(modelId)
        ? "output_dimension"
        : null
      : "dimensions";
    const reqBody: Record<string, unknown> = {
      model: modelId,
      input: ["立创物料记忆库连接测试 100nF 0402"],
      ...(dims && dimField ? { [dimField]: dims } : {}),
    };
    let res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(reqBody),
      cache: "no-store",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (!res.ok && dims && dimField) {
      delete reqBody[dimField];
      res = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        cache: "no-store",
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      });
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `embeddings HTTP ${res.status}: ${txt.slice(0, 180)}`,
      };
    }
    const data = asRecord((await res.json().catch(() => ({}))) as unknown);
    const first = Array.isArray(data.data) ? asRecord(data.data[0]) : {};
    const vec = Array.isArray(first.embedding) ? first.embedding : null;
    if (!vec) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: "embeddings 返回结构异常（缺少 embedding 向量）",
      };
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      detectedDim: vec.length,
      model: modelId,
    };
  }

  if (target === "reranker") {
    const endpoint = resolveApiEndpoint(baseUrl, "/rerank");
    if (!endpoint) {
      return { ok: false, latencyMs: Date.now() - started, error: "无效的 Reranker Base URL" };
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelId,
        query: "3.3V 低压差稳压器",
        documents: ["AMS1117-3.3 SOT-223 低压差线性稳压器", "100nF 0402 X7R 贴片电容"],
        top_n: 2,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: `rerank HTTP ${res.status}: ${txt.slice(0, 180)}`,
      };
    }
    const data = asRecord((await res.json().catch(() => ({}))) as unknown);
    const list = Array.isArray(data.results)
      ? data.results
      : Array.isArray(data.data)
        ? data.data
        : Array.isArray(data.rankings)
          ? data.rankings
          : null;
    if (!list || list.length === 0) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        error: "rerank 返回结构异常（缺少 results 数组）",
      };
    }
    return {
      ok: true,
      latencyMs: Date.now() - started,
      model: modelId,
      detail: `${modelId} (${list.length} docs)`,
    };
  }

  // summarizer
  const endpoint = resolveApiEndpoint(baseUrl, "/chat/completions");
  if (!endpoint) {
    return { ok: false, latencyMs: Date.now() - started, error: "无效的 Summarizer Base URL" };
  }
  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: "user", content: "Reply OK." }],
      max_tokens: 8,
      temperature: 0,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: `chat/completions HTTP ${res.status}: ${txt.slice(0, 180)}`,
    };
  }
  const data = asRecord((await res.json().catch(() => ({}))) as unknown);
  const resolvedModel = trimOpt(data.model) ?? modelId;
  return {
    ok: true,
    latencyMs: Date.now() - started,
    model: resolvedModel,
    detail: resolvedModel,
  };
}

async function handleProviderTest(
  kind: MemoryTarget,
  body: Record<string, unknown>,
): Promise<ReturnType<typeof ok>> {
  const stored = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
  const nested = asRecord(body[kind]);
  const override: Record<string, unknown> =
    Object.keys(nested).length > 0 ? nested : asRecord(body.override);

  const payload: Record<string, unknown> = {
    ...stored[kind],
    ...override,
  };
  // Blank apiKey input in the form must not wipe stored key.
  const explicitKey = trimOpt(override.apiKey) ?? trimOpt(body.apiKey);
  const storedKey = stored[kind].apiKey;
  if (explicitKey) payload.apiKey = explicitKey;
  else if (storedKey) payload.apiKey = storedKey;
  else delete payload.apiKey;

  // Validate disabled state early for embedding/reranker.
  if (kind === "embedding" && payload.provider === "disabled") {
    return ok({
      ok: false,
      error: "当前 Embedding 已关闭（Lite 零模型模式），请先选择本地 ONNX 或外部 API",
    });
  }
  if (kind === "reranker" && payload.provider === "disabled") {
    return ok({
      ok: false,
      error: "当前 Reranker 已关闭，请先选择本地 ONNX 或外部 Rerank API",
    });
  }

  const endpoint =
    kind === "embedding"
      ? "/api/memory/test-embedding"
      : kind === "reranker"
        ? "/api/memory/test-reranker"
        : "/api/memory/test-summarizer";

  const isLocalOnnx =
    (kind === "embedding" || kind === "reranker") && payload.provider === "local-onnx";

  const started = Date.now();
  try {
    const res = await fetch(`${daemonUrl()}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
      signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
    });
    if (res.status !== 404) {
      const data = asRecord((await res.json().catch(() => ({}))) as unknown);
      return ok({
        ok: Boolean(res.ok && data.ok),
        latencyMs: typeof data.latencyMs === "number" ? data.latencyMs : Date.now() - started,
        detectedDim: typeof data.detectedDim === "number" ? data.detectedDim : undefined,
        device: typeof data.device === "string" ? data.device : undefined,
        dtype: typeof data.dtype === "string" ? data.dtype : undefined,
        requestedDevice: typeof data.requestedDevice === "string" ? data.requestedDevice : undefined,
        fallbackWarning: typeof data.fallbackWarning === "string" ? data.fallbackWarning : undefined,
        model: typeof data.model === "string" ? data.model : undefined,
        detail: typeof data.detail === "string" ? data.detail : undefined,
        error: typeof data.error === "string" ? data.error : undefined,
        daemonOnline: true,
      });
    }
    // 404 from an older daemon — fall through to direct external test below if external API.
  } catch (err) {
    if (isLocalOnnx) {
      return ok({
        ok: false,
        daemonOffline: true,
        error: `守护进程未连接（${daemonUrl()}）：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  if (isLocalOnnx) {
    return ok({
      ok: false,
      error: "本地 ONNX 测试需要运行中的守护进程",
    });
  }

  // Fallback: direct live HTTP probe from Next.js so external APIs can be tested even while daemon is restarting.
  try {
    const direct = await runDirectExternalTest(kind, payload, started);
    return ok({ ...direct, daemonOnline: false });
  } catch (err) {
    return ok({
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?: string;
      target?: MemoryTarget;
      provider?: string;
      apiProvider?: string;
      baseUrl?: string;
      apiKey?: string;
      name?: string;
      id?: string;
      payload?: UpdateMemoryPayload;
      embedding?: MemoryEmbeddingInput;
      reranker?: MemoryRerankerInput;
      summarizer?: MemorySummarizerInput;
      override?: Record<string, unknown>;
    }>(req);
    const action = body.action;
    const rawBody = body as unknown as Record<string, unknown>;

    if (action === "fetch_models") return handleFetchModels(rawBody);
    if (action === "test") {
      const target: MemoryTarget =
        body.target === "reranker" || body.target === "summarizer" ? body.target : "embedding";
      return handleProviderTest(target, rawBody);
    }
    if (action === "test_embedding") return handleProviderTest("embedding", rawBody);
    if (action === "test_reranker") return handleProviderTest("reranker", rawBody);
    if (action === "test_summarizer") return handleProviderTest("summarizer", rawBody);

    if (action === "save_preset") {
      const name = body.name?.trim();
      if (!name) return ok({ ok: false, error: "请输入方案名称" }, { status: 400 });
      const extracted = extractInput(body.payload ?? {});
      const prev = sanitizeMemoryConfig(readRawToolsConfigFile().memory);
      const next = mergeMemoryConfig(prev, extracted.input, extracted);
      writeMemorySection(next);

      const store = readPresetsFile();
      const now = Date.now();
      const existingIdx = store.presets.findIndex(
        (p) => (body.id && p.id === body.id) || p.name.toLowerCase() === name.toLowerCase(),
      );
      const preset: StoredMemoryPreset = {
        id:
          existingIdx >= 0
            ? store.presets[existingIdx]!.id
            : `mpreset_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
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
      const { daemonOnline, stats } = await fetchDaemonStats();
      return ok({ ...toClientView(next, savedStore), stats, daemonOnline });
    }

    if (action === "apply_preset") {
      const id = body.id?.trim();
      if (!id) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const target = store.presets.find((p) => p.id === id);
      if (!target) return ok({ ok: false, error: "未找到对应配置方案" }, { status: 404 });
      writeMemorySection(target.config);
      const savedStore = writePresetsFile({ activePresetId: target.id, presets: store.presets });
      const { daemonOnline, stats } = await fetchDaemonStats();
      return ok({ ...toClientView(target.config, savedStore), stats, daemonOnline });
    }

    if (action === "delete_preset") {
      const id = body.id?.trim();
      if (!id) return ok({ ok: false, error: "缺少方案 ID" }, { status: 400 });
      const store = readPresetsFile();
      const nextPresets = store.presets.filter((p) => p.id !== id);
      const savedStore = writePresetsFile({
        activePresetId: store.activePresetId === id ? null : store.activePresetId,
        presets: nextPresets,
      });
      return ok(toClientView(sanitizeMemoryConfig(readRawToolsConfigFile().memory), savedStore));
    }

    return ok({ ok: false, error: "Unsupported memory action" }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
