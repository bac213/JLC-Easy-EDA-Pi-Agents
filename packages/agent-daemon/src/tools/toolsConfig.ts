import fs from 'node:fs';
import path from 'node:path';

export const ALL_SEARCH_ENGINES = [
  'gemini_grounding',
  'serper',
  'bocha',
  'zhipu',
  'tavily',
  'deepseek',
  'searxng',
  'bing',
  'duckduckgo',
  'sogou',
  'baidu',
  'csdn',
] as const;

export type SearchEngineId = (typeof ALL_SEARCH_ENGINES)[number];

export type WebSearchPreferredProvider = 'auto' | SearchEngineId;

export type OcrProviderId = 'mistral' | 'zhipu' | 'openai_compat' | 'vision_fallback';
export type MemoryEmbeddingProvider = 'disabled' | 'local-onnx' | 'openai-compatible';
export type MemoryRerankerProvider = 'disabled' | 'local-onnx' | 'rerank-api';
export type MemoryOnnxDevice = 'auto' | 'webgpu' | 'dml' | 'cpu' | 'cuda' | 'coreml';
export type MemoryTrustLevel = 'candidate' | 'verified' | 'pinned';
export type PartTrustLevel = 'catalog' | MemoryTrustLevel;
export type MemoryVectorQuant = 'fp16' | 'int8';
export interface PartsMemoryConfig {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: 'candidate' | 'verified';
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  /** 可选指定当前推理/料找料使用的向量空间（含 Lite 模式或自定义 SQL 重建空间） */
  activeSpaceId?: string;
  embedding: {
    provider: MemoryEmbeddingProvider;
    /** 外部 API 服务商预设 ID（如 siliconflow / openai / openrouter / zai / jina / ollama / custom），用于复用已配置的密钥与 Base URL */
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
    /** 外部 Rerank API 服务商预设 ID（如 siliconflow / jina / cohere / custom），用于复用已配置的密钥与 Base URL */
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
export const DEFAULT_PARTS_MEMORY_CONFIG: PartsMemoryConfig = {
  enabled: true,
  autoIngestOnSelectionFinalize: true,
  defaultTrustOnIngest: 'candidate',
  rerankSearchParts: true,
  maxVectorSpaces: 2,
  embedding: {
    provider: 'disabled',
    modelId: 'onnx-community/embeddinggemma-2-ONNX',
    dimensions: 256,
    queryPrefix: 'task: search result | query: ',
    docPrefix: 'title: none | text: ',
    quantization: 'int8',
    device: 'cpu',
  },
  reranker: {
    provider: 'disabled',
    modelId: 'onnx-community/gte-multilingual-reranker-base',
    topK: 16,
    device: 'cpu',
  },
  summarizer: {
    enabled: false,
    provider: 'deepseek',
    modelId: '',
  },
};
export const MEMORY_EMBEDDING_PROVIDERS: readonly MemoryEmbeddingProvider[] = [
  'disabled',
  'local-onnx',
  'openai-compatible',
];
export const MEMORY_RERANKER_PROVIDERS: readonly MemoryRerankerProvider[] = [
  'disabled',
  'local-onnx',
  'rerank-api',
];
export const MEMORY_ONNX_DEVICES: readonly MemoryOnnxDevice[] = [
  'auto',
  'webgpu',
  'dml',
  'cpu',
  'cuda',
  'coreml',
];
export const MEMORY_TRUST_LEVELS: readonly MemoryTrustLevel[] = ['candidate', 'verified', 'pinned'];

export type NeuralExecutionDevice = 'auto' | 'cuda' | 'directml' | 'cpu';
export const NEURAL_EXECUTION_DEVICES: readonly NeuralExecutionDevice[] = [
  'auto',
  'cuda',
  'directml',
  'cpu',
];
export const KNOWN_NEURAL_MODEL_IDS = [
  'draft',
  'draft_judge',
  'macro',
  'micro_fast',
  'micro_turbo',
  'micro_judge_balanced',
  'micro_judge_copper',
] as const;

export interface NeuralModelsConfig {
  enabled: boolean;
  device: NeuralExecutionDevice;
  vramWarnGb: number;
  vramHardLimitGb: number;
  idleUnloadSec: number;
  pythonBin?: string;
  models: Record<string, boolean>;
}

export const DEFAULT_NEURAL_CONFIG: NeuralModelsConfig = {
  enabled: true,
  device: 'auto',
  vramWarnGb: 12,
  vramHardLimitGb: 13.5,
  idleUnloadSec: 60,
  models: {},
};

export interface ToolsConfig {
  search: {
    provider: WebSearchPreferredProvider;
    /** Explicit ordered priority list of enabled search engines; engines outside this list are disabled. */
    enabledEngines?: SearchEngineId[];
    geminiApiKey?: string;
    geminiBaseUrl?: string;
    geminiModel?: string;
    serperApiKey?: string;
    bochaApiKey?: string;
    zhipuApiKey?: string;
    zhipuSearchEngine?: 'search_std' | 'search_pro';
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
  memory: PartsMemoryConfig;
  neural?: NeuralModelsConfig;
}

export const DEFAULT_TOOLS_CONFIG: ToolsConfig = {
  search: {
    provider: 'auto',
    zhipuSearchEngine: 'search_pro',
    jinaReaderEnabled: true,
  },
  vision: {
    enabled: false,
    provider: 'mistral',
    modelId: 'mistral-large-4',
  },
  ocr: {
    enabled: false,
    provider: 'mistral',
    modelId: 'mistral-ocr-4-1',
    baseUrl: 'https://api.mistral.ai/v1',
    autoFallbackScanned: true,
  },
  memory: DEFAULT_PARTS_MEMORY_CONFIG,
  neural: DEFAULT_NEURAL_CONFIG,
};

const VALID_SEARCH_ENGINES = new Set<string>(ALL_SEARCH_ENGINES);

const VALID_SEARCH_PROVIDERS = new Set<WebSearchPreferredProvider>([
  'auto',
  ...ALL_SEARCH_ENGINES,
]);

const BUILTIN_OPENAI_COMPAT_BASE_URLS: Record<string, string> = {
  mistral: 'https://api.mistral.ai/v1',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  deepseek: 'https://api.deepseek.com/v1',
  zai: 'https://api.z.ai/api/paas/v4',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  'zai-coding-cn': 'https://open.bigmodel.cn/api/coding/paas/v4',
  moonshot: 'https://api.moonshot.cn/v1',
  xai: 'https://api.x.ai/v1',
  groq: 'https://api.groq.com/openai/v1',
  together: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  jina: 'https://api.jina.ai/v1',
  cohere: 'https://api.cohere.com/v2',
  ollama: 'http://127.0.0.1:11434/v1',
};

const PROVIDER_ENV_VARS: Record<string, string[]> = {
  mistral: ['MISTRAL_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  zai: ['ZAI_API_KEY', 'ZHIPU_API_KEY'],
  zhipu: ['ZHIPU_API_KEY', 'ZAI_API_KEY'],
  'zai-coding-cn': ['ZAI_CODING_CN_API_KEY', 'ZAI_API_KEY', 'ZHIPU_API_KEY'],
  anthropic: ['ANTHROPIC_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  serper: ['SERPER_API_KEY'],
  bocha: ['BOCHA_API_KEY'],
  tavily: ['TAVILY_API_KEY'],
  moonshot: ['MOONSHOT_API_KEY'],
  xai: ['XAI_API_KEY'],
  groq: ['GROQ_API_KEY'],
  together: ['TOGETHER_API_KEY'],
  fireworks: ['FIREWORKS_API_KEY'],
  nvidia: ['NVIDIA_API_KEY'],
  siliconflow: ['SILICONFLOW_API_KEY'],
  jina: ['JINA_API_KEY'],
  cohere: ['COHERE_API_KEY'],
};

export function resolvePiHomeDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  const fromCwd = path.resolve(process.cwd(), 'release', 'agent', 'pi-home');
  if (fs.existsSync(fromCwd)) return fromCwd;
  const fromMonorepo = path.resolve(process.cwd(), '..', '..', 'release', 'agent', 'pi-home');
  if (fs.existsSync(fromMonorepo)) return fromMonorepo;
  return fromCwd;
}

/**
 * 持久记忆目录（parts-memory.db / parts-vectors.db / lessons）。
 * 优先 `EDA_MEMORY_DIR`（可放在 release/ 之外，避免重新打包时被清空），否则 `<pi-home>/memory`。
 */
export function resolveMemoryDir(): string {
  const configured = process.env.EDA_MEMORY_DIR?.trim();
  if (configured) return path.resolve(configured);
  return path.join(resolvePiHomeDir(), 'memory');
}

export function getToolsConfigPath(): string {
  return path.join(resolvePiHomeDir(), 'tools-config.json');
}

function trimOpt(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s || undefined;
}

export function sanitizeToolsConfig(raw: unknown): ToolsConfig {
  const rec = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const sRec =
    rec.search && typeof rec.search === 'object' && !Array.isArray(rec.search)
      ? (rec.search as Record<string, unknown>)
      : {};
  const vRec =
    rec.vision && typeof rec.vision === 'object' && !Array.isArray(rec.vision)
      ? (rec.vision as Record<string, unknown>)
      : {};
  const oRec =
    rec.ocr && typeof rec.ocr === 'object' && !Array.isArray(rec.ocr)
      ? (rec.ocr as Record<string, unknown>)
      : {};

  const rawSearchProv = trimOpt(sRec.provider)?.toLowerCase() as WebSearchPreferredProvider | undefined;
  const searchProvider: WebSearchPreferredProvider =
    rawSearchProv && VALID_SEARCH_PROVIDERS.has(rawSearchProv) ? rawSearchProv : 'auto';

  let enabledEngines: SearchEngineId[] | undefined;
  if (Array.isArray(sRec.enabledEngines)) {
    const seen = new Set<SearchEngineId>();
    enabledEngines = [];
    for (const item of sRec.enabledEngines) {
      const id = trimOpt(item)?.toLowerCase();
      if (id && VALID_SEARCH_ENGINES.has(id) && !seen.has(id as SearchEngineId)) {
        seen.add(id as SearchEngineId);
        enabledEngines.push(id as SearchEngineId);
      }
    }
  }

  const rawGeminiBaseUrl = trimOpt(sRec.geminiBaseUrl)?.replace(/\/+$/, '');
  const rawZhipuEngine = trimOpt(sRec.zhipuSearchEngine)?.toLowerCase();
  const zhipuSearchEngine: 'search_std' | 'search_pro' =
    rawZhipuEngine === 'search_std' ? 'search_std' : 'search_pro';
  const jinaReaderEnabled = sRec.jinaReaderEnabled === false ? false : true;

  const rawOcrProv = trimOpt(oRec.provider)?.toLowerCase();
  const ocrProvider: OcrProviderId =
    rawOcrProv === 'zhipu' || rawOcrProv === 'openai_compat' || rawOcrProv === 'vision_fallback'
      ? rawOcrProv
      : 'mistral';

  return {
    search: {
      provider: searchProvider,
      ...(enabledEngines !== undefined ? { enabledEngines } : {}),
      ...(trimOpt(sRec.geminiApiKey) ? { geminiApiKey: trimOpt(sRec.geminiApiKey) } : {}),
      ...(rawGeminiBaseUrl ? { geminiBaseUrl: rawGeminiBaseUrl } : {}),
      ...(trimOpt(sRec.geminiModel) ? { geminiModel: trimOpt(sRec.geminiModel) } : {}),
      ...(trimOpt(sRec.serperApiKey) ? { serperApiKey: trimOpt(sRec.serperApiKey) } : {}),
      ...(trimOpt(sRec.bochaApiKey) ? { bochaApiKey: trimOpt(sRec.bochaApiKey) } : {}),
      ...(trimOpt(sRec.zhipuApiKey) ? { zhipuApiKey: trimOpt(sRec.zhipuApiKey) } : {}),
      zhipuSearchEngine,
      ...(trimOpt(sRec.tavilyApiKey) ? { tavilyApiKey: trimOpt(sRec.tavilyApiKey) } : {}),
      ...(trimOpt(sRec.deepseekApiKey) ? { deepseekApiKey: trimOpt(sRec.deepseekApiKey) } : {}),
      ...(trimOpt(sRec.searxngUrl) ? { searxngUrl: trimOpt(sRec.searxngUrl) } : {}),
      jinaReaderEnabled,
      ...(trimOpt(sRec.jinaApiKey) ? { jinaApiKey: trimOpt(sRec.jinaApiKey) } : {}),
    },
    vision: {
      enabled: Boolean(vRec.enabled),
      provider: trimOpt(vRec.provider) ?? DEFAULT_TOOLS_CONFIG.vision.provider,
      modelId: trimOpt(vRec.modelId) ?? DEFAULT_TOOLS_CONFIG.vision.modelId,
      ...(trimOpt(vRec.baseUrl) ? { baseUrl: trimOpt(vRec.baseUrl) } : {}),
      ...(trimOpt(vRec.apiKey) ? { apiKey: trimOpt(vRec.apiKey) } : {}),
    },
    ocr: {
      enabled: Boolean(oRec.enabled),
      provider: ocrProvider,
      modelId: trimOpt(oRec.modelId) ?? DEFAULT_TOOLS_CONFIG.ocr.modelId,
      baseUrl: trimOpt(oRec.baseUrl) ?? DEFAULT_TOOLS_CONFIG.ocr.baseUrl,
      ...(trimOpt(oRec.apiKey) ? { apiKey: trimOpt(oRec.apiKey) } : {}),
      autoFallbackScanned:
        typeof oRec.autoFallbackScanned === 'boolean' ? oRec.autoFallbackScanned : true,
    },
    memory: sanitizePartsMemoryConfig(rec.memory),
    neural: sanitizeNeuralConfig(rec.neural),
  };
}

let cachedConfig: { path: string; mtimeMs: number; size: number; value: ToolsConfig } | null = null;

export function clearToolsConfigCache(): void {
  cachedConfig = null;
}

export function readToolsConfig(): ToolsConfig {
  const cfgPath = getToolsConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) {
      cachedConfig = null;
      return sanitizeToolsConfig({});
    }
    const stat = fs.statSync(cfgPath);
    if (
      cachedConfig &&
      cachedConfig.path === cfgPath &&
      cachedConfig.mtimeMs === stat.mtimeMs &&
      cachedConfig.size === stat.size
    ) {
      return cachedConfig.value;
    }
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const value = sanitizeToolsConfig(parsed);
    cachedConfig = { path: cfgPath, mtimeMs: stat.mtimeMs, size: stat.size, value };
    return value;
  } catch {
    return sanitizeToolsConfig({});
  }
}

function readKeyFromAuthJson(provider: string): string | null {
  const authPath = path.join(resolvePiHomeDir(), 'auth.json');
  try {
    if (!fs.existsSync(authPath)) return null;
    const auth = JSON.parse(fs.readFileSync(authPath, 'utf8')) as Record<string, unknown>;
    const entry = auth[provider] as Record<string, unknown> | string | undefined;
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
    if (entry && typeof entry === 'object') {
      const key =
        (typeof entry.key === 'string' && entry.key.trim()) ||
        (typeof entry.apiKey === 'string' && entry.apiKey.trim()) ||
        (typeof entry.access === 'string' && entry.access.trim());
      if (key) return key;
    }
  } catch {
    // ignore malformed auth.json
  }
  return null;
}

function readProviderFromModelsJson(provider: string): { apiKey?: string; baseUrl?: string } {
  const modelsPath = path.join(resolvePiHomeDir(), 'models.json');
  try {
    if (!fs.existsSync(modelsPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
      providers?: Record<string, { apiKey?: string; baseUrl?: string }>;
    };
    const p = parsed.providers?.[provider];
    if (!p || typeof p !== 'object') return {};
    const rawKey = trimOpt(p.apiKey);
    // Resolve env var indirection if models.json stores an env var name (e.g. MISTRAL_API_KEY)
    const resolvedKey =
      rawKey && /^[A-Z][A-Z0-9_]{2,}$/.test(rawKey) && process.env[rawKey]?.trim()
        ? process.env[rawKey]!.trim()
        : rawKey;
    return {
      ...(resolvedKey ? { apiKey: resolvedKey } : {}),
      ...(trimOpt(p.baseUrl) ? { baseUrl: trimOpt(p.baseUrl) } : {}),
    };
  } catch {
    return {};
  }
}

export function writeToolsConfig(next: ToolsConfig): ToolsConfig {
  const cfgPath = getToolsConfigPath();
  let existingRaw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingRaw = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existingRaw = {};
  }
  const nextRec = asObjectRecord(next);
  const mergedInput: Record<string, unknown> = { ...existingRaw };
  for (const [k, v] of Object.entries(nextRec)) {
    if (v !== undefined) {
      mergedInput[k] = v;
    }
  }
  const sanitized = sanitizeToolsConfig(mergedInput);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify({ ...existingRaw, ...sanitized }, null, 2)}\n`,
    'utf8',
  );
  clearToolsConfigCache();
  return sanitized;
}

export function updateMemoryToolsConfig(
  patch: Partial<PartsMemoryConfig> & { activeSpaceId?: string | null },
): PartsMemoryConfig {
  const cfgPath = getToolsConfigPath();
  let existingRaw: Record<string, unknown> = {};
  try {
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingRaw = parsed as Record<string, unknown>;
      }
    }
  } catch {
    existingRaw = {};
  }
  const prevMem = sanitizePartsMemoryConfig(existingRaw.memory);
  const mergedRaw: Record<string, unknown> = {
    ...prevMem,
    ...patch,
    embedding: patch.embedding ? { ...prevMem.embedding, ...patch.embedding } : prevMem.embedding,
    reranker: patch.reranker ? { ...prevMem.reranker, ...patch.reranker } : prevMem.reranker,
    summarizer: patch.summarizer ? { ...prevMem.summarizer, ...patch.summarizer } : prevMem.summarizer,
  };
  if ('activeSpaceId' in patch && (!patch.activeSpaceId || !String(patch.activeSpaceId).trim())) {
    delete mergedRaw.activeSpaceId;
  }
  const nextMem = sanitizePartsMemoryConfig(mergedRaw);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(
    cfgPath,
    `${JSON.stringify({ ...existingRaw, memory: nextMem }, null, 2)}\n`,
    'utf8',
  );
  clearToolsConfigCache();
  return nextMem;
}

export function resolveProviderApiKey(provider: string, explicitKey?: string): string | null {
  const direct = trimOpt(explicitKey);
  if (direct) return direct;

  const trimmed = provider.trim();
  const p = trimmed.toLowerCase();
  if (!p) return null;

  const aliases =
    p === 'zhipu'
      ? [trimmed, 'zhipu', 'zai', 'zai-coding-cn']
      : p === 'zai'
        ? [trimmed, 'zai', 'zai-coding-cn', 'zhipu']
        : [trimmed, p];

  const seenEnv = new Set<string>();
  for (const alias of aliases) {
    const low = alias.toLowerCase();
    const envVars = [
      ...(PROVIDER_ENV_VARS[low] ?? []),
      `${low.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`,
    ];
    for (const ev of envVars) {
      if (seenEnv.has(ev)) continue;
      seenEnv.add(ev);
      const v = process.env[ev]?.trim();
      if (v) return v;
    }
  }

  for (const alias of aliases) {
    const fromAuth = readKeyFromAuthJson(alias);
    if (fromAuth) return fromAuth;
  }

  for (const alias of aliases) {
    const fromModels = readProviderFromModelsJson(alias).apiKey;
    if (fromModels) return fromModels;
  }

  return null;
}

export function resolveProviderBaseUrl(provider: string, explicitUrl?: string): string | null {
  const direct = trimOpt(explicitUrl);
  if (direct) return direct.replace(/\/+$/, '');

  const trimmed = provider.trim();
  const p = trimmed.toLowerCase();
  if (!p) return null;

  const fromModels =
    readProviderFromModelsJson(trimmed).baseUrl ?? readProviderFromModelsJson(p).baseUrl;
  if (fromModels) return fromModels.replace(/\/+$/, '');

  const builtin = BUILTIN_OPENAI_COMPAT_BASE_URLS[p];
  return builtin ? builtin.replace(/\/+$/, '') : null;
}

interface CatalogModalityIndex {
  mtimeMs: number;
  byProviderAndId: Map<string, string[]>;
  byId: Map<string, string[]>;
}

let cachedModalityIndex: CatalogModalityIndex | null = null;

function loadModalityIndex(): CatalogModalityIndex | null {
  const cachePath = path.join(resolvePiHomeDir(), 'models-dev-cache.json');
  try {
    if (!fs.existsSync(cachePath)) return null;
    const stat = fs.statSync(cachePath);
    if (cachedModalityIndex && cachedModalityIndex.mtimeMs === stat.mtimeMs) {
      return cachedModalityIndex;
    }
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Record<
      string,
      {
        models?: Record<
          string,
          { id?: string; canonical_model_id?: string; modalities?: { input?: string[] } }
        >;
      }
    >;
    const byProviderAndId = new Map<string, string[]>();
    const byId = new Map<string, string[]>();

    const putById = (k: string, inputs: string[]) => {
      const key = k.trim().toLowerCase();
      if (!key) return;
      const prev = byId.get(key);
      if (!prev || inputs.length > prev.length) {
        byId.set(key, inputs);
      }
    };

    for (const [provId, prov] of Object.entries(raw ?? {})) {
      const pLow = provId.trim().toLowerCase();
      for (const m of Object.values(prov?.models ?? {})) {
        const id = typeof m?.id === 'string' ? m.id.trim().toLowerCase() : '';
        if (!id) continue;
        const inputs = Array.isArray(m.modalities?.input)
          ? m.modalities.input.map((x) => String(x).trim().toLowerCase()).filter(Boolean)
          : ['text'];
        byProviderAndId.set(`${pLow}::${id}`, inputs);
        putById(id, inputs);
        if (typeof m.canonical_model_id === 'string' && m.canonical_model_id.trim()) {
          putById(m.canonical_model_id, inputs);
        }
        const slash = id.lastIndexOf('/');
        if (slash >= 0) putById(id.slice(slash + 1), inputs);
      }
    }

    cachedModalityIndex = { mtimeMs: stat.mtimeMs, byProviderAndId, byId };
    return cachedModalityIndex;
  } catch {
    return null;
  }
}

export function resolveModelModalities(
  provider: string | undefined,
  modelId: string | undefined,
): {
  supportsVision: boolean;
  supportsPdf: boolean;
  input: string[];
  source: 'models-dev' | 'models-json' | 'heuristic';
} {
  const idLow = (modelId ?? '').trim().toLowerCase();
  const bare = idLow.includes('/') ? idLow.slice(idLow.lastIndexOf('/') + 1) : idLow;
  const pLow = (provider ?? '').trim().toLowerCase();

  const index = loadModalityIndex();
  if (index && idLow) {
    const found =
      (pLow ? index.byProviderAndId.get(`${pLow}::${idLow}`) : undefined) ??
      (pLow && bare !== idLow ? index.byProviderAndId.get(`${pLow}::${bare}`) : undefined) ??
      index.byId.get(idLow) ??
      (bare !== idLow ? index.byId.get(bare) : undefined);
    if (found) {
      return {
        supportsVision: found.includes('image'),
        supportsPdf: found.includes('pdf'),
        input: found,
        source: 'models-dev',
      };
    }
  }

  // Fallback to models.json input field
  try {
    const modelsPath = path.join(resolvePiHomeDir(), 'models.json');
    if (fs.existsSync(modelsPath) && idLow) {
      const parsed = JSON.parse(fs.readFileSync(modelsPath, 'utf8')) as {
        providers?: Record<string, { models?: Array<{ id?: string; input?: string[] }> }>;
      };
      const provList = pLow && parsed.providers?.[pLow] ? [parsed.providers[pLow]] : Object.values(parsed.providers ?? {});
      for (const prov of provList) {
        for (const m of prov?.models ?? []) {
          if (typeof m?.id === 'string' && m.id.trim().toLowerCase() === idLow && Array.isArray(m.input)) {
            const inputs = m.input.map((x) => String(x).trim().toLowerCase());
            return {
              supportsVision: inputs.includes('image'),
              supportsPdf: inputs.includes('pdf'),
              input: inputs,
              source: 'models-json',
            };
          }
        }
      }
    }
  } catch {
    // ignore
  }

  // Conservative heuristic: only mark native PDF for families known to support it natively
  const heuristicPdf = /(mistral-large-4|claude-3|claude-4|claude-sonnet|claude-opus|gemini-|glm-5v)/i.test(idLow);
  const heuristicVision =
    heuristicPdf || /(vision|pixtral|4o|4\.1|4\.5|4\.6v|4v|vl|qvq|minimax-m4|minimax-m3)/i.test(idLow);
  return {
    supportsVision: heuristicVision,
    supportsPdf: heuristicPdf,
    input: ['text', ...(heuristicVision ? ['image'] : []), ...(heuristicPdf ? ['pdf'] : [])],
    source: 'heuristic',
  };
}
function asObjectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function asBoolWithDefault(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}
function clampIntWithDefault(value: unknown, fallback: number, min: number, max: number): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  const rounded = Math.round(num);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}
function clampFloatWithDefault(value: unknown, fallback: number, min: number, max: number): number {
  const num =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value.trim())
        : NaN;
  if (!Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return Math.round(num * 100) / 100;
}
const VALID_NEURAL_MODEL_IDS = new Set<string>(KNOWN_NEURAL_MODEL_IDS);
export function sanitizeNeuralConfig(raw: unknown): NeuralModelsConfig {
  const rec = asObjectRecord(raw);
  const rawDev = trimOpt(rec.device)?.toLowerCase();
  const normalizedDev = rawDev === 'dml' ? 'directml' : rawDev;
  const device: NeuralExecutionDevice =
    normalizedDev === 'auto' ||
    normalizedDev === 'cuda' ||
    normalizedDev === 'directml' ||
    normalizedDev === 'cpu'
      ? normalizedDev
      : DEFAULT_NEURAL_CONFIG.device;
  const vramWarnGb = clampFloatWithDefault(
    rec.vramWarnGb,
    DEFAULT_NEURAL_CONFIG.vramWarnGb,
    2,
    64,
  );
  const hardMin = Math.max(vramWarnGb, 2);
  const hardFallback = Math.max(DEFAULT_NEURAL_CONFIG.vramHardLimitGb, hardMin);
  const vramHardLimitGb = clampFloatWithDefault(rec.vramHardLimitGb, hardFallback, hardMin, 64);
  const idleUnloadSec = clampIntWithDefault(
    rec.idleUnloadSec,
    DEFAULT_NEURAL_CONFIG.idleUnloadSec,
    10,
    600,
  );
  const pythonBin = trimOpt(rec.pythonBin);
  const rawModels = asObjectRecord(rec.models);
  const models: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(rawModels)) {
    const id = k.trim();
    if (VALID_NEURAL_MODEL_IDS.has(id) && typeof v === 'boolean') {
      models[id] = v;
    }
  }
  return {
    enabled: asBoolWithDefault(rec.enabled, DEFAULT_NEURAL_CONFIG.enabled),
    device,
    vramWarnGb,
    vramHardLimitGb,
    idleUnloadSec,
    ...(pythonBin ? { pythonBin } : {}),
    models,
  };
}
export function readNeuralModelsConfig(piHome?: string): NeuralModelsConfig {
  const explicitDir = trimOpt(piHome);
  if (explicitDir) {
    const cfgPath = path.join(explicitDir, 'tools-config.json');
    try {
      if (!fs.existsSync(cfgPath)) return sanitizeNeuralConfig({});
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as unknown;
      const rec = asObjectRecord(parsed);
      return sanitizeNeuralConfig(rec.neural);
    } catch {
      return sanitizeNeuralConfig({});
    }
  }
  return sanitizeNeuralConfig(readToolsConfig().neural);
}
const VALID_MEMORY_EMBEDDING_PROVIDERS = new Set<string>(MEMORY_EMBEDDING_PROVIDERS);
const VALID_MEMORY_RERANKER_PROVIDERS = new Set<string>(MEMORY_RERANKER_PROVIDERS);
const VALID_MEMORY_ONNX_DEVICES = new Set<string>(MEMORY_ONNX_DEVICES);
const VALID_MEMORY_TRUST_LEVELS = new Set<string>(MEMORY_TRUST_LEVELS);

export function hasCachedOnnxModel(cacheDir: string | null | undefined, modelId: string | undefined): boolean {
  if (!cacheDir || !modelId) return false;
  const base = path.join(cacheDir, ...modelId.split('/').filter(Boolean));
  const checkDir = (dir: string, depth: number): boolean => {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && /\.onnx$/i.test(entry.name)) return true;
        if (entry.isDirectory() && depth < 2 && checkDir(path.join(dir, entry.name), depth + 1)) return true;
      }
    } catch {
      // missing directory
    }
    return false;
  };
  return checkDir(path.join(base, 'onnx'), 0) || checkDir(base, 0);
}

export function resolveBundledRagModelsDir(): string | null {
  const explicit = trimOpt(process.env.EDA_RAG_MODELS_DIR);
  if (explicit) {
    return fs.existsSync(explicit) ? explicit : null;
  }
  const sibling = path.resolve(resolvePiHomeDir(), '..', '..', 'rag-models');
  return fs.existsSync(sibling) ? sibling : null;
}

export function sanitizePartsMemoryConfig(raw: unknown): PartsMemoryConfig {
  const rec = asObjectRecord(raw);
  const eRec = asObjectRecord(rec.embedding);
  const rRec = asObjectRecord(rec.reranker);
  const sRec = asObjectRecord(rec.summarizer);
  const embModelId = trimOpt(eRec.modelId) ?? DEFAULT_PARTS_MEMORY_CONFIG.embedding.modelId;
  const rerankModelId = trimOpt(rRec.modelId) ?? DEFAULT_PARTS_MEMORY_CONFIG.reranker.modelId;
  const explicitBundledDir = trimOpt(process.env.EDA_RAG_MODELS_DIR);
  const rawEmbProvider = trimOpt(eRec.provider)?.toLowerCase();
  const defaultEmbProvider: MemoryEmbeddingProvider =
    explicitBundledDir && hasCachedOnnxModel(explicitBundledDir, embModelId)
      ? 'local-onnx'
      : DEFAULT_PARTS_MEMORY_CONFIG.embedding.provider;
  const embeddingProvider: MemoryEmbeddingProvider =
    rawEmbProvider && VALID_MEMORY_EMBEDDING_PROVIDERS.has(rawEmbProvider)
      ? (rawEmbProvider as MemoryEmbeddingProvider)
      : defaultEmbProvider;
  const rawRerankProvider = trimOpt(rRec.provider)?.toLowerCase();
  const defaultRerankProvider: MemoryRerankerProvider =
    explicitBundledDir && hasCachedOnnxModel(explicitBundledDir, rerankModelId)
      ? 'local-onnx'
      : DEFAULT_PARTS_MEMORY_CONFIG.reranker.provider;
  const rerankerProvider: MemoryRerankerProvider =
    rawRerankProvider && VALID_MEMORY_RERANKER_PROVIDERS.has(rawRerankProvider)
      ? (rawRerankProvider as MemoryRerankerProvider)
      : defaultRerankProvider;
  const rawEmbDevice = trimOpt(eRec.device)?.toLowerCase();
  const embDevice: MemoryOnnxDevice =
    rawEmbDevice && VALID_MEMORY_ONNX_DEVICES.has(rawEmbDevice)
      ? (rawEmbDevice as MemoryOnnxDevice)
      : (DEFAULT_PARTS_MEMORY_CONFIG.embedding.device ?? 'cpu');
  const rawRerankDevice = trimOpt(rRec.device)?.toLowerCase();
  const rerankDevice: MemoryOnnxDevice =
    rawRerankDevice && VALID_MEMORY_ONNX_DEVICES.has(rawRerankDevice)
      ? (rawRerankDevice as MemoryOnnxDevice)
      : (DEFAULT_PARTS_MEMORY_CONFIG.reranker.device ?? 'cpu');
  const activeSpaceId = trimOpt(rec.activeSpaceId);
  const rawTrust = trimOpt(rec.defaultTrustOnIngest)?.toLowerCase();
  const defaultTrustOnIngest: 'candidate' | 'verified' =
    rawTrust === 'verified' || rawTrust === 'candidate'
      ? rawTrust
      : DEFAULT_PARTS_MEMORY_CONFIG.defaultTrustOnIngest;
  const rawQuant = trimOpt(eRec.quantization)?.toLowerCase();
  const quantization: MemoryVectorQuant =
    rawQuant === 'int8' || rawQuant === 'fp16'
      ? rawQuant
      : DEFAULT_PARTS_MEMORY_CONFIG.embedding.quantization;
  const dimensions = clampIntWithDefault(
    eRec.dimensions,
    DEFAULT_PARTS_MEMORY_CONFIG.embedding.dimensions ?? 256,
    1,
    4096,
  );
  return {
    enabled: asBoolWithDefault(rec.enabled, DEFAULT_PARTS_MEMORY_CONFIG.enabled),
    autoIngestOnSelectionFinalize: asBoolWithDefault(
      rec.autoIngestOnSelectionFinalize,
      DEFAULT_PARTS_MEMORY_CONFIG.autoIngestOnSelectionFinalize,
    ),
    defaultTrustOnIngest,
    rerankSearchParts: asBoolWithDefault(
      rec.rerankSearchParts,
      DEFAULT_PARTS_MEMORY_CONFIG.rerankSearchParts,
    ),
    maxVectorSpaces: clampIntWithDefault(
      rec.maxVectorSpaces,
      DEFAULT_PARTS_MEMORY_CONFIG.maxVectorSpaces,
      1,
      10,
    ),
    ...(activeSpaceId ? { activeSpaceId } : {}),
    embedding: {
      provider: embeddingProvider,
      ...(trimOpt(eRec.apiProvider) ? { apiProvider: trimOpt(eRec.apiProvider) } : {}),
      modelId: trimOpt(eRec.modelId) ?? DEFAULT_PARTS_MEMORY_CONFIG.embedding.modelId,
      ...(trimOpt(eRec.baseUrl) ? { baseUrl: trimOpt(eRec.baseUrl) } : {}),
      ...(trimOpt(eRec.apiKey) ? { apiKey: trimOpt(eRec.apiKey) } : {}),
      dimensions,
      queryPrefix:
        typeof eRec.queryPrefix === 'string'
          ? eRec.queryPrefix
          : DEFAULT_PARTS_MEMORY_CONFIG.embedding.queryPrefix,
      docPrefix:
        typeof eRec.docPrefix === 'string'
          ? eRec.docPrefix
          : DEFAULT_PARTS_MEMORY_CONFIG.embedding.docPrefix,
      ...(trimOpt(eRec.hfEndpoint) ? { hfEndpoint: trimOpt(eRec.hfEndpoint) } : {}),
      quantization,
      device: embDevice,
    },
    reranker: {
      provider: rerankerProvider,
      ...(trimOpt(rRec.apiProvider) ? { apiProvider: trimOpt(rRec.apiProvider) } : {}),
      modelId: trimOpt(rRec.modelId) ?? DEFAULT_PARTS_MEMORY_CONFIG.reranker.modelId,
      ...(trimOpt(rRec.baseUrl) ? { baseUrl: trimOpt(rRec.baseUrl) } : {}),
      ...(trimOpt(rRec.apiKey) ? { apiKey: trimOpt(rRec.apiKey) } : {}),
      ...(trimOpt(rRec.hfEndpoint) ? { hfEndpoint: trimOpt(rRec.hfEndpoint) } : {}),
      topK: clampIntWithDefault(rRec.topK, DEFAULT_PARTS_MEMORY_CONFIG.reranker.topK, 4, 50),
      device: rerankDevice,
    },
    summarizer: {
      enabled: asBoolWithDefault(sRec.enabled, DEFAULT_PARTS_MEMORY_CONFIG.summarizer.enabled),
      provider: trimOpt(sRec.provider) ?? DEFAULT_PARTS_MEMORY_CONFIG.summarizer.provider,
      modelId:
        typeof sRec.modelId === 'string'
          ? sRec.modelId.trim()
          : DEFAULT_PARTS_MEMORY_CONFIG.summarizer.modelId,
      ...(trimOpt(sRec.baseUrl) ? { baseUrl: trimOpt(sRec.baseUrl) } : {}),
      ...(trimOpt(sRec.apiKey) ? { apiKey: trimOpt(sRec.apiKey) } : {}),
    },
  };
}
const MEMORY_PROVIDER_HINTS: Array<{ re: RegExp; provider: string }> = [
  { re: /siliconflow/i, provider: 'siliconflow' },
  { re: /openrouter/i, provider: 'openrouter' },
  { re: /deepseek/i, provider: 'deepseek' },
  { re: /mistral/i, provider: 'mistral' },
  { re: /moonshot/i, provider: 'moonshot' },
  { re: /bigmodel|z\.ai/i, provider: 'zai' },
  { re: /jina\.ai/i, provider: 'jina' },
  { re: /cohere/i, provider: 'cohere' },
  { re: /11434|ollama/i, provider: 'ollama' },
  { re: /x\.ai/i, provider: 'xai' },
  { re: /groq/i, provider: 'groq' },
  { re: /together/i, provider: 'together' },
  { re: /fireworks/i, provider: 'fireworks' },
  { re: /nvidia/i, provider: 'nvidia' },
  { re: /openai/i, provider: 'openai' },
];
function guessProviderFromBaseUrl(baseUrl?: string): string | null {
  const url = trimOpt(baseUrl);
  if (!url) return null;
  for (const hint of MEMORY_PROVIDER_HINTS) {
    if (hint.re.test(url)) return hint.provider;
  }
  return null;
}
function firstEnvValue(names: string[]): string | null {
  for (const name of names) {
    const v = process.env[name]?.trim();
    if (v) return v;
  }
  return null;
}
export function resolveMemoryEmbeddingApiKey(
  cfg: PartsMemoryConfig['embedding'],
): string | null {
  const direct = trimOpt(cfg?.apiKey);
  if (direct) return direct;
  if (cfg?.provider !== 'openai-compatible') return null;
  const fromDedicatedEnv = firstEnvValue([
    'EDA_MEMORY_EMBEDDING_API_KEY',
    'MEMORY_EMBEDDING_API_KEY',
  ]);
  if (fromDedicatedEnv) return fromDedicatedEnv;
  const targetProvider = trimOpt(cfg?.apiProvider) ?? guessProviderFromBaseUrl(cfg?.baseUrl);
  const targetLow = targetProvider?.toLowerCase();
  if (targetLow === 'ollama') return null;
  if (targetProvider && targetLow !== 'custom') {
    const key = resolveProviderApiKey(targetProvider);
    if (key) return key;
    if (targetLow !== 'openai') return null;
  }
  const fromOpenAiEnv = firstEnvValue(['OPENAI_API_KEY']);
  if (fromOpenAiEnv) return fromOpenAiEnv;
  return resolveProviderApiKey('openai');
}
export function resolveEmbeddingApiKey(cfg: PartsMemoryConfig['embedding']): string | null {
  return resolveMemoryEmbeddingApiKey(cfg);
}
export function resolveEmbeddingBaseUrl(cfg: PartsMemoryConfig['embedding']): string | null {
  const direct = trimOpt(cfg?.baseUrl);
  if (direct) return direct.replace(/\/+$/, '');
  const p = trimOpt(cfg?.apiProvider);
  if (p && p.toLowerCase() !== 'custom') {
    return resolveProviderBaseUrl(p);
  }
  return null;
}
export function resolveMemoryRerankerApiKey(cfg: PartsMemoryConfig['reranker']): string | null {
  const direct = trimOpt(cfg?.apiKey);
  if (direct) return direct;
  if (cfg?.provider !== 'rerank-api') return null;
  const fromEnv = firstEnvValue(['EDA_MEMORY_RERANKER_API_KEY', 'MEMORY_RERANKER_API_KEY']);
  if (fromEnv) return fromEnv;
  const targetProvider = trimOpt(cfg?.apiProvider) ?? guessProviderFromBaseUrl(cfg?.baseUrl);
  const targetLow = targetProvider?.toLowerCase();
  if (targetLow === 'ollama') return null;
  if (targetProvider && targetLow !== 'custom') {
    const key = resolveProviderApiKey(targetProvider);
    if (key) return key;
    if (targetLow !== 'openai') return null;
  }
  return resolveProviderApiKey('openai');
}
export function resolveRerankerApiKey(cfg: PartsMemoryConfig['reranker']): string | null {
  return resolveMemoryRerankerApiKey(cfg);
}
export function resolveRerankerBaseUrl(cfg: PartsMemoryConfig['reranker']): string | null {
  const direct = trimOpt(cfg?.baseUrl);
  if (direct) return direct.replace(/\/+$/, '');
  const p = trimOpt(cfg?.apiProvider);
  if (p && p.toLowerCase() !== 'custom') {
    return resolveProviderBaseUrl(p);
  }
  return null;
}
export function resolveMemorySummarizerApiKey(cfg: PartsMemoryConfig['summarizer']): string | null {
  const direct = trimOpt(cfg?.apiKey);
  if (direct) return direct;
  const fromEnv = firstEnvValue(['EDA_MEMORY_SUMMARIZER_API_KEY', 'MEMORY_SUMMARIZER_API_KEY']);
  if (fromEnv) return fromEnv;
  return resolveProviderApiKey(trimOpt(cfg?.provider) ?? 'deepseek');
}
export function resolveMemorySummarizerBaseUrl(cfg: PartsMemoryConfig['summarizer']): string | null {
  return resolveProviderBaseUrl(trimOpt(cfg?.provider) ?? 'deepseek', cfg?.baseUrl);
}
export interface ResolvedSummarizerConfig {
  enabled: boolean;
  provider: string;
  modelId: string;
  baseUrl: string | null;
  apiKey: string | null;
}
export function resolveSummarizerConfig(
  cfg: PartsMemoryConfig['summarizer'],
): ResolvedSummarizerConfig {
  const provider = trimOpt(cfg?.provider) ?? 'deepseek';
  return {
    enabled: Boolean(cfg?.enabled),
    provider,
    modelId: trimOpt(cfg?.modelId) ?? '',
    baseUrl: resolveMemorySummarizerBaseUrl(cfg),
    apiKey: resolveMemorySummarizerApiKey(cfg),
  };
}