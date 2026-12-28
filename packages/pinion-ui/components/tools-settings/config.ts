import type { ConfigPresetItem } from "../ConfigPresetsBar";

export const ALL_SEARCH_ENGINES = [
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

export type SearchEngineId = (typeof ALL_SEARCH_ENGINES)[number];

export interface ToolsConfigView {
  search: {
    provider: string;
    enabledEngines: SearchEngineId[];
    hasCustomEnabledEngines?: boolean;
    geminiBaseUrl: string;
    geminiModel: string;
    hasGeminiApiKey: boolean;
    geminiApiKeyPreview: string;
    hasSerperApiKey: boolean;
    serperApiKeyPreview: string;
    hasBochaApiKey: boolean;
    bochaApiKeyPreview: string;
    hasZhipuApiKey: boolean;
    zhipuApiKeyPreview: string;
    zhipuSearchEngine: "search_std" | "search_pro";
    hasTavilyApiKey: boolean;
    tavilyApiKeyPreview: string;
    hasDeepseekApiKey: boolean;
    deepseekApiKeyPreview: string;
    searxngUrl: string;
    jinaReaderEnabled: boolean;
    hasJinaApiKey: boolean;
    jinaApiKeyPreview: string;
  };
  vision: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
  ocr: {
    enabled: boolean;
    provider: "mistral" | "zhipu" | "openai_compat" | "vision_fallback";
    modelId: string;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyPreview: string;
    autoFallbackScanned: boolean;
  };
}

export interface InheritedInfo {
  geminiKey: boolean;
  geminiBaseUrl?: string;
  serperEnv: boolean;
  bochaEnv: boolean;
  zhipuKey: boolean;
  tavilyEnv: boolean;
  searxngEnv: boolean;
  deepseekKey: boolean;
  jinaEnv: boolean;
  mistralKey: boolean;
  visionProviderKey: boolean;
}

export interface SearchSampleResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

export interface SearchTriedEntry {
  provider: string;
  status?: string;
  count?: number;
  reason?: string;
}

export interface TestResult {
  ok: boolean;
  elapsedMs?: number;
  message: string;
  providerUsed?: string;
  count?: number;
  synthesizedSummary?: string;
  tried?: SearchTriedEntry[];
  sampleResults?: SearchSampleResult[];
}

export interface RemoteModelOption {
  id: string;
  displayName?: string;
  vision?: boolean;
  ocr?: boolean;
}

export type ModelFetchTarget = "ocr" | "vision" | "gemini_grounding";

export type ToolsTestKind = "search" | "vision" | "ocr";

export type EngineKeyState = "configured" | "inherited" | "unset";

export type EngineReadyState = "free" | EngineKeyState;

export interface SearchSecretInputs {
  gemini: string;
  serper: string;
  bocha: string;
  zhipu: string;
  tavily: string;
  deepseek: string;
  jina: string;
}

export const EMPTY_SEARCH_SECRETS: SearchSecretInputs = {
  gemini: "",
  serper: "",
  bocha: "",
  zhipu: "",
  tavily: "",
  deepseek: "",
  jina: "",
};

export type ClearSecretPatch = Partial<{
  clearGeminiApiKey: boolean;
  clearSerperApiKey: boolean;
  clearBochaApiKey: boolean;
  clearZhipuApiKey: boolean;
  clearTavilyApiKey: boolean;
  clearDeepseekApiKey: boolean;
  clearJinaApiKey: boolean;
  clearVisionKey: boolean;
  clearOcrKey: boolean;
}>;

export interface SearchTestOptions {
  query?: string;
  engines?: string[];
  mode?: string;
  targetKey?: string;
}

export interface ToolsConfigEnvelope {
  data?: {
    config?: ToolsConfigView;
    inherited?: InheritedInfo;
    presets?: ConfigPresetItem[];
    activePresetId?: string | null;
    configPath?: string;
  };
  config?: ToolsConfigView;
  inherited?: InheritedInfo;
  presets?: ConfigPresetItem[];
  activePresetId?: string | null;
  configPath?: string;
}

export interface SearchEngineMeta {
  id: SearchEngineId;
  nameZh: string;
  nameEn: string;
  tagZh: string;
  tagEn: string;
  tagTone: "info" | "success" | "accent" | "warning" | "neutral";
  isFree?: boolean;
  descZh: string;
  descEn: string;
}

export const TOOLS_INPUT_CLS =
  "w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15";

export const TOOLS_LABEL_CLS = "mb-1 block text-[11.5px] font-medium text-fg-secondary";

export const SEARCH_ENGINE_META: Record<SearchEngineId, SearchEngineMeta> = {
  gemini_grounding: {
    id: "gemini_grounding",
    nameZh: "Gemini Grounding",
    nameEn: "Gemini Grounding",
    tagZh: "Google 渠道",
    tagEn: "Google Channel",
    tagTone: "info",
    descZh: "通过 Gemini Google Search Grounding 获取实时检索结果与服务端事实总结，中英文芯片手册与模块信息通吃。",
    descEn: "Real-time Google Search Grounding with server-synthesized factual summary via Gemini API.",
  },
  serper: {
    id: "serper",
    nameZh: "Serper.dev",
    nameEn: "Serper.dev",
    tagZh: "Google SERP",
    tagEn: "Google SERP",
    tagTone: "info",
    descZh: "Google 原生 SERP JSON 接口，注册赠送 2500 次免费额度，原生支持 filetype:pdf 与 site: 精准直出手册链接。",
    descEn: "Google SERP JSON API with 2,500 free queries and native filetype:pdf / site: filtering.",
  },
  bocha: {
    id: "bocha",
    nameZh: "博查富摘要",
    nameEn: "Bocha Rich Summary",
    tagZh: "国内富摘要",
    tagEn: "CN Rich Summary",
    tagTone: "accent",
    descZh: "国内直连、开启 summary=true 返回正文长摘要，无需直连爬淘宝即可拿到模块引脚定义、供电与尺寸信息。",
    descEn: "China-direct AI search with long server-side summaries (summary=true) for Chinese modules & specs.",
  },
  zhipu: {
    id: "zhipu",
    nameZh: "智谱搜索",
    nameEn: "Zhipu Search",
    tagZh: "国内富摘要",
    tagEn: "CN Rich Summary",
    tagTone: "accent",
    descZh: "国内直连、支持复用模型页的智谱 / Z.AI Key，开启高密度正文摘要并在高阶受限时自动回退基础档。",
    descEn: "China-direct BigModel web search reusing your Zhipu / Z.AI key with automatic tier fallback.",
  },
  tavily: {
    id: "tavily",
    nameZh: "Tavily",
    nameEn: "Tavily",
    tagZh: "AI 检索",
    tagEn: "AI Search",
    tagTone: "neutral",
    descZh: "面向 Agent 的通用英文技术检索 API，适合补充欧美器件应用笔记与开源硬件文档。",
    descEn: "General AI search API suited for English application notes and open hardware docs.",
  },
  deepseek: {
    id: "deepseek",
    nameZh: "DeepSeek Search",
    nameEn: "DeepSeek Search",
    tagZh: "按量搜索",
    tagEn: "Search API",
    tagTone: "neutral",
    descZh: "DeepSeek 独立搜索工具接口；仅在账号开通搜索余额时建议拖入上方启用栏，否则请保留在下方禁用栏以免触发 402。",
    descEn: "DeepSeek standalone search endpoint; keep disabled unless Search billing is enabled to avoid HTTP 402.",
  },
  searxng: {
    id: "searxng",
    nameZh: "SearXNG",
    nameEn: "SearXNG",
    tagZh: "自建元搜索",
    tagEn: "Self-hosted",
    tagTone: "neutral",
    descZh: "连接你自建的 SearXNG 实例，可自定义聚合 Google / Bing / GitHub 等上游引擎。",
    descEn: "Connect to your own self-hosted SearXNG metasearch instance.",
  },
  bing: {
    id: "bing",
    nameZh: "Bing / cn.bing",
    nameEn: "Bing / cn.bing",
    tagZh: "免费免 Key",
    tagEn: "Free · No Key",
    tagTone: "success",
    isFree: true,
    descZh: "免 API Key、国内直连即可使用的稳健兜底引擎；拖入上方启用栏即可开启，已内置内容农场降权与硬件白名单重排。",
    descEn: "Zero-config free fallback reachable in mainland China, with hardware reranking built in.",
  },
  duckduckgo: {
    id: "duckduckgo",
    nameZh: "DuckDuckGo",
    nameEn: "DuckDuckGo",
    tagZh: "免费免 Key",
    tagEn: "Free · No Key",
    tagTone: "success",
    isFree: true,
    descZh: "免 API Key 的海外免费检索渠道，搜英文芯片原厂文档与 PDF 链接时与 cn.bing 互补效果极佳；拖入上方启用栏即可开启。",
    descEn: "Zero-config international free engine, strong complement for English datasheets and vendor PDFs.",
  },
  sogou: {
    id: "sogou",
    nameZh: "搜狗搜索",
    nameEn: "Sogou",
    tagZh: "免费免 Key",
    tagEn: "Free · No Key",
    tagTone: "success",
    isFree: true,
    descZh: "免 API Key 的中文免费兜底渠道，适合补充国内模块教程、公众号文章与中文资料；拖入上方启用栏即可开启。",
    descEn: "Zero-config Chinese free fallback for domestic hardware notes and tutorials.",
  },
  baidu: {
    id: "baidu",
    nameZh: "百度搜索",
    nameEn: "Baidu",
    tagZh: "免费免 Key",
    tagEn: "Free · No Key",
    tagTone: "success",
    isFree: true,
    descZh: "免 API Key 的国内中文免费检索渠道，已自动降权文库内容农场；拖入上方启用栏即可开启。",
    descEn: "Zero-config Chinese web search with content-farm downranking; drag to Enabled to activate.",
  },
  csdn: {
    id: "csdn",
    nameZh: "CSDN",
    nameEn: "CSDN",
    tagZh: "免费免 Key",
    tagEn: "Free · No Key",
    tagTone: "success",
    isFree: true,
    descZh: "免 API Key 的中文技术博客检索，适合找单片机踩坑记录与国产芯片驱动；默认放禁用栏，需要时拖入上方启用即可。",
    descEn: "Zero-config Chinese developer blog search for MCU bring-up and driver notes.",
  },
};

export const VALID_SEARCH_ENGINE_SET = new Set<string>(ALL_SEARCH_ENGINES);

export const SEARCH_QUICK_PRESETS = [
  {
    id: "datasheet",
    labelZh: "芯片手册",
    labelEn: "Datasheet",
    query: "TPS61023 datasheet pdf",
  },
  {
    id: "module",
    labelZh: "淘宝模块",
    labelEn: "CN Module",
    query: "0.96寸 OLED I2C 模块 引脚定义 尺寸",
  },
] as const;

export const VISION_PROVIDER_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
}> = [
  { id: "mistral", label: "Mistral AI", defaultModel: "mistral-large-4", defaultBaseUrl: "https://api.mistral.ai/v1" },
  { id: "openai", label: "OpenAI", defaultModel: "gpt-4o", defaultBaseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", defaultModel: "mistralai/mistral-large-4", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  { id: "zai", label: "Z.AI / 智谱 GLM", defaultModel: "glm-4.6v", defaultBaseUrl: "https://api.z.ai/api/paas/v4" },
  { id: "zai-coding-cn", label: "智谱 Coding Plan (CN)", defaultModel: "glm-4.6v", defaultBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
  { id: "custom", label: "自定义 OpenAI 兼容", defaultModel: "", defaultBaseUrl: "" },
];

export const OCR_PROVIDER_PRESETS: ReadonlyArray<{
  id: "mistral" | "zhipu" | "openai_compat" | "vision_fallback";
  zh: string;
  en: string;
  defaultModel: string;
  defaultBaseUrl: string;
}> = [
  {
    id: "mistral",
    zh: "Mistral Document OCR (/v1/ocr)",
    en: "Mistral Document OCR (/v1/ocr)",
    defaultModel: "mistral-ocr-4-1",
    defaultBaseUrl: "https://api.mistral.ai/v1",
  },
  {
    id: "zhipu",
    zh: "智谱 GLM-OCR (/layout_parsing)",
    en: "Zhipu GLM-OCR (/layout_parsing)",
    defaultModel: "glm-ocr",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
  },
  {
    id: "openai_compat",
    zh: "通用 OpenAI 兼容 OCR（SiliconFlow / OpenRouter / 本地）",
    en: "OpenAI-Compatible OCR (/chat/completions)",
    defaultModel: "deepseek-ai/DeepSeek-OCR",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
  },
  {
    id: "vision_fallback",
    zh: "复用下方专用视觉模型",
    en: "Reuse Dedicated Vision Model",
    defaultModel: "",
    defaultBaseUrl: "",
  },
];

export const OCR_MODEL_PRESETS = [
  "mistral-ocr-4-1",
  "mistral-ocr-latest",
  "glm-ocr",
  "deepseek-ai/DeepSeek-OCR",
];

export function normalizeTriedEntries(raw: unknown): SearchTriedEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SearchTriedEntry[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ provider: item.trim() });
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
      if (!provider) continue;
      out.push({
        provider,
        ...(typeof rec.status === "string" ? { status: rec.status } : {}),
        ...(typeof rec.count === "number" ? { count: rec.count } : {}),
        ...(typeof rec.reason === "string" && rec.reason.trim()
          ? { reason: rec.reason.trim() }
          : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

export function sanitizeEngineList(raw: unknown): SearchEngineId[] {
  if (!Array.isArray(raw)) return ["bing", "duckduckgo", "sogou", "baidu"];
  const seen = new Set<SearchEngineId>();
  const out: SearchEngineId[] = [];
  for (const item of raw) {
    const id = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (id && VALID_SEARCH_ENGINE_SET.has(id) && !seen.has(id as SearchEngineId)) {
      seen.add(id as SearchEngineId);
      out.push(id as SearchEngineId);
    }
  }
  return out;
}

export function normalizeClientToolsConfig(raw: ToolsConfigView): ToolsConfigView {
  const s = (raw.search ?? {}) as Partial<ToolsConfigView["search"]>;
  return {
    ...raw,
    search: {
      provider: s.provider ?? "auto",
      enabledEngines: sanitizeEngineList(s.enabledEngines),
      hasCustomEnabledEngines: Boolean(s.hasCustomEnabledEngines),
      geminiBaseUrl: s.geminiBaseUrl ?? "",
      geminiModel: s.geminiModel || "gemini-2.5-flash",
      hasGeminiApiKey: Boolean(s.hasGeminiApiKey),
      geminiApiKeyPreview: s.geminiApiKeyPreview ?? "",
      hasSerperApiKey: Boolean(s.hasSerperApiKey),
      serperApiKeyPreview: s.serperApiKeyPreview ?? "",
      hasBochaApiKey: Boolean(s.hasBochaApiKey),
      bochaApiKeyPreview: s.bochaApiKeyPreview ?? "",
      hasZhipuApiKey: Boolean(s.hasZhipuApiKey),
      zhipuApiKeyPreview: s.zhipuApiKeyPreview ?? "",
      zhipuSearchEngine: s.zhipuSearchEngine === "search_std" ? "search_std" : "search_pro",
      hasTavilyApiKey: Boolean(s.hasTavilyApiKey),
      tavilyApiKeyPreview: s.tavilyApiKeyPreview ?? "",
      hasDeepseekApiKey: Boolean(s.hasDeepseekApiKey),
      deepseekApiKeyPreview: s.deepseekApiKeyPreview ?? "",
      searxngUrl: s.searxngUrl ?? "",
      jinaReaderEnabled: s.jinaReaderEnabled !== false,
      hasJinaApiKey: Boolean(s.hasJinaApiKey),
      jinaApiKeyPreview: s.jinaApiKeyPreview ?? "",
    },
  };
}

export function serializeSearchDraft(search: ToolsConfigView["search"]): string {
  return JSON.stringify({
    provider: search.provider,
    enabledEngines: search.enabledEngines,
    geminiBaseUrl: search.geminiBaseUrl.trim(),
    geminiModel: search.geminiModel.trim(),
    zhipuSearchEngine: search.zhipuSearchEngine,
    searxngUrl: search.searxngUrl.trim(),
    jinaReaderEnabled: search.jinaReaderEnabled,
  });
}

export function extractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

export function buildToolsUpdatePayload(args: {
  config: ToolsConfigView | null;
  activePresetId: string | null;
  searchSecrets: SearchSecretInputs;
  visionKeyInput: string;
  ocrKeyInput: string;
  patch?: ClearSecretPatch;
}) {
  const { config, activePresetId, searchSecrets, visionKeyInput, ocrKeyInput, patch } = args;
  if (!config) return null;
  return {
    activePresetId,
    search: {
      provider: config.search.provider,
      enabledEngines: config.search.enabledEngines,
      geminiBaseUrl: config.search.geminiBaseUrl,
      geminiModel: config.search.geminiModel,
      zhipuSearchEngine: config.search.zhipuSearchEngine,
      searxngUrl: config.search.searxngUrl,
      jinaReaderEnabled: config.search.jinaReaderEnabled,
      ...(searchSecrets.gemini.trim() ? { geminiApiKey: searchSecrets.gemini.trim() } : {}),
      ...(patch?.clearGeminiApiKey ? { clearGeminiApiKey: true } : {}),
      ...(searchSecrets.serper.trim() ? { serperApiKey: searchSecrets.serper.trim() } : {}),
      ...(patch?.clearSerperApiKey ? { clearSerperApiKey: true } : {}),
      ...(searchSecrets.bocha.trim() ? { bochaApiKey: searchSecrets.bocha.trim() } : {}),
      ...(patch?.clearBochaApiKey ? { clearBochaApiKey: true } : {}),
      ...(searchSecrets.zhipu.trim() ? { zhipuApiKey: searchSecrets.zhipu.trim() } : {}),
      ...(patch?.clearZhipuApiKey ? { clearZhipuApiKey: true } : {}),
      ...(searchSecrets.tavily.trim() ? { tavilyApiKey: searchSecrets.tavily.trim() } : {}),
      ...(patch?.clearTavilyApiKey ? { clearTavilyApiKey: true } : {}),
      ...(searchSecrets.deepseek.trim() ? { deepseekApiKey: searchSecrets.deepseek.trim() } : {}),
      ...(patch?.clearDeepseekApiKey ? { clearDeepseekApiKey: true } : {}),
      ...(searchSecrets.jina.trim() ? { jinaApiKey: searchSecrets.jina.trim() } : {}),
      ...(patch?.clearJinaApiKey ? { clearJinaApiKey: true } : {}),
    },
    vision: {
      enabled: config.vision.enabled,
      provider: config.vision.provider,
      modelId: config.vision.modelId,
      baseUrl: config.vision.baseUrl,
      ...(visionKeyInput.trim() ? { apiKey: visionKeyInput.trim() } : {}),
      ...(patch?.clearVisionKey ? { clearApiKey: true } : {}),
    },
    ocr: {
      enabled: config.ocr.enabled,
      provider: config.ocr.provider,
      modelId: config.ocr.modelId,
      baseUrl: config.ocr.baseUrl,
      autoFallbackScanned: config.ocr.autoFallbackScanned,
      ...(ocrKeyInput.trim() ? { apiKey: ocrKeyInput.trim() } : {}),
      ...(patch?.clearOcrKey ? { clearApiKey: true } : {}),
    },
  };
}
