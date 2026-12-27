"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Check,
  ChevronDown,
  Cpu,
  Download,
  ExternalLink,
  Eye,
  FileScan,
  Globe,
  GripVertical,
  Loader2,
  Package,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { PiModel } from "@/lib/control/types";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import { ModelPicker } from "./ModelPicker";
import { SelectDropdown } from "./SelectDropdown";
import { cn } from "@/lib/utils";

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

interface ToolsConfigView {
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

interface InheritedInfo {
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

interface SearchSampleResult {
  title: string;
  url: string;
  snippet: string;
  source: string;
}

interface SearchTriedEntry {
  provider: string;
  status?: string;
  count?: number;
  reason?: string;
}

interface TestResult {
  ok: boolean;
  elapsedMs?: number;
  message: string;
  providerUsed?: string;
  count?: number;
  synthesizedSummary?: string;
  tried?: SearchTriedEntry[];
  sampleResults?: SearchSampleResult[];
}

function normalizeTriedEntries(raw: unknown): SearchTriedEntry[] | undefined {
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

interface RemoteModelOption {
  id: string;
  displayName?: string;
  vision?: boolean;
  ocr?: boolean;
}

type ModelFetchTarget = "ocr" | "vision" | "gemini_grounding";

interface SearchEngineMeta {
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

const SEARCH_ENGINE_META: Record<SearchEngineId, SearchEngineMeta> = {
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

const VALID_SEARCH_ENGINE_SET = new Set<string>(ALL_SEARCH_ENGINES);

function sanitizeEngineList(raw: unknown): SearchEngineId[] {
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

const SEARCH_QUICK_PRESETS = [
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

function normalizeClientToolsConfig(raw: ToolsConfigView): ToolsConfigView {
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

function serializeSearchDraft(search: ToolsConfigView["search"]): string {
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

function extractHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const VISION_PROVIDER_PRESETS: ReadonlyArray<{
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

const OCR_PROVIDER_PRESETS: ReadonlyArray<{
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

const OCR_MODEL_PRESETS = [
  "mistral-ocr-4-1",
  "mistral-ocr-latest",
  "glm-ocr",
  "deepseek-ai/DeepSeek-OCR",
];

export function ToolsSettingsSection({
  onFeedback,
}: {
  onFeedback?: (msg: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<ToolsConfigView | null>(null);
  const [inherited, setInherited] = useState<InheritedInfo | null>(null);
  const [presets, setPresets] = useState<ConfigPresetItem[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [configPath, setConfigPath] = useState("");

  // Draft input fields for secrets (empty = keep existing)
  const [geminiKeyInput, setGeminiKeyInput] = useState("");
  const [serperKeyInput, setSerperKeyInput] = useState("");
  const [bochaKeyInput, setBochaKeyInput] = useState("");
  const [zhipuSearchKeyInput, setZhipuSearchKeyInput] = useState("");
  const [tavilyInput, setTavilyInput] = useState("");
  const [deepseekSearchInput, setDeepseekSearchInput] = useState("");
  const [jinaKeyInput, setJinaKeyInput] = useState("");
  const [visionKeyInput, setVisionKeyInput] = useState("");
  const [ocrKeyInput, setOcrKeyInput] = useState("");

  // Web Search card interactive state
  const [selectedEngineId, setSelectedEngineId] = useState<SearchEngineId>("gemini_grounding");
  const [draggingEngineId, setDraggingEngineId] = useState<SearchEngineId | null>(null);
  const [dragOverZone, setDragOverZone] = useState<"enabled" | "disabled" | null>(null);
  const [dragOverEngineId, setDragOverEngineId] = useState<SearchEngineId | null>(null);
  const [jinaConfigOpen, setJinaConfigOpen] = useState(false);
  const [searchTestQuery, setSearchTestQuery] = useState("TPS61023 datasheet pdf");
  const [testingSearchTarget, setTestingSearchTarget] = useState<string | null>(null);
  const [savedSearchSnapshot, setSavedSearchSnapshot] = useState("");

  // Test states
  const [testing, setTesting] = useState<"search" | "vision" | "ocr" | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<"search" | "vision" | "ocr", TestResult>>>({});

  // Remote model fetching states
  const [fetchingModels, setFetchingModels] = useState<ModelFetchTarget | null>(null);
  const [fetchedModels, setFetchedModels] = useState<Partial<Record<ModelFetchTarget, RemoteModelOption[]>>>({});
  const [modelFilter, setModelFilter] = useState<Record<ModelFetchTarget, string>>({
    ocr: "",
    vision: "",
    gemini_grounding: "",
  });
  const [pickerOpen, setPickerOpen] = useState<ModelFetchTarget | null>(null);
  const [geminiModelsStatus, setGeminiModelsStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const ocrComboRef = useRef<HTMLDivElement>(null);
  const geminiComboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pickerOpen !== "ocr" && pickerOpen !== "gemini_grounding") return;
    const onDown = (e: MouseEvent) => {
      const targetNode = e.target as Node;
      if (pickerOpen === "ocr" && !ocrComboRef.current?.contains(targetNode)) {
        setPickerOpen(null);
      }
      if (pickerOpen === "gemini_grounding" && !geminiComboRef.current?.contains(targetNode)) {
        setPickerOpen(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickerOpen(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen]);

  // Configured models from Agent Models API (shared picker for Vision Model card)
  const [configuredModels, setConfiguredModels] = useState<PiModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [visionAdvancedOpen, setVisionAdvancedOpen] = useState(false);

  const loadConfiguredModels = useCallback(async () => {
    setModelsLoading(true);
    try {
      const res = await fetch("/api/settings/agent-models", { cache: "no-store" });
      if (!res.ok) return;
      const raw = (await res.json()) as {
        data?: { availableModels?: PiModel[] };
        availableModels?: PiModel[];
      };
      const list = raw.data?.availableModels ?? raw.availableModels ?? [];
      setConfiguredModels(list);
    } catch {
      // non-fatal
    } finally {
      setModelsLoading(false);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch("/api/settings/tools", { cache: "no-store" });
      if (!res.ok) {
        setLoadError(`HTTP ${res.status}`);
        return;
      }
      const raw = (await res.json()) as {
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
      };
      const payload = raw.data ?? raw;
      if (!payload.config) {
        setLoadError("Invalid tools config response");
        return;
      }
      const normalized = normalizeClientToolsConfig(payload.config);
      setConfig(normalized);
      setSavedSearchSnapshot(serializeSearchDraft(normalized.search));
      setInherited(payload.inherited ?? null);
      setPresets(payload.presets ?? []);
      setActivePresetId(payload.activePresetId ?? null);
      setConfigPath(payload.configPath || "");
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    void loadConfiguredModels();
  }, [load, loadConfiguredModels]);

  const matchedVisionModel = useMemo<PiModel | null>(() => {
    if (!config?.vision.modelId) return null;
    const found = configuredModels.find(
      (m) =>
        m.id === config.vision.modelId &&
        (!config.vision.provider || m.provider === config.vision.provider),
    );
    if (found) return found;
    return {
      id: config.vision.modelId,
      name: `${config.vision.provider ? `${config.vision.provider} / ` : ""}${config.vision.modelId}`,
      provider: config.vision.provider,
    };
  }, [config?.vision.modelId, config?.vision.provider, configuredModels]);

  const hasUnsavedSearchDraft = useMemo(() => {
    if (!config) return false;
    if (
      geminiKeyInput.trim() ||
      serperKeyInput.trim() ||
      bochaKeyInput.trim() ||
      zhipuSearchKeyInput.trim() ||
      tavilyInput.trim() ||
      deepseekSearchInput.trim() ||
      jinaKeyInput.trim()
    ) {
      return true;
    }
    return savedSearchSnapshot !== "" && serializeSearchDraft(config.search) !== savedSearchSnapshot;
  }, [
    bochaKeyInput,
    config,
    deepseekSearchInput,
    geminiKeyInput,
    jinaKeyInput,
    savedSearchSnapshot,
    serperKeyInput,
    tavilyInput,
    zhipuSearchKeyInput,
  ]);

  type ClearSecretPatch = Partial<{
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

  const buildUpdatePayload = (patch?: ClearSecretPatch) => {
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
        ...(geminiKeyInput.trim() ? { geminiApiKey: geminiKeyInput.trim() } : {}),
        ...(patch?.clearGeminiApiKey ? { clearGeminiApiKey: true } : {}),
        ...(serperKeyInput.trim() ? { serperApiKey: serperKeyInput.trim() } : {}),
        ...(patch?.clearSerperApiKey ? { clearSerperApiKey: true } : {}),
        ...(bochaKeyInput.trim() ? { bochaApiKey: bochaKeyInput.trim() } : {}),
        ...(patch?.clearBochaApiKey ? { clearBochaApiKey: true } : {}),
        ...(zhipuSearchKeyInput.trim() ? { zhipuApiKey: zhipuSearchKeyInput.trim() } : {}),
        ...(patch?.clearZhipuApiKey ? { clearZhipuApiKey: true } : {}),
        ...(tavilyInput.trim() ? { tavilyApiKey: tavilyInput.trim() } : {}),
        ...(patch?.clearTavilyApiKey ? { clearTavilyApiKey: true } : {}),
        ...(deepseekSearchInput.trim() ? { deepseekApiKey: deepseekSearchInput.trim() } : {}),
        ...(patch?.clearDeepseekApiKey ? { clearDeepseekApiKey: true } : {}),
        ...(jinaKeyInput.trim() ? { jinaApiKey: jinaKeyInput.trim() } : {}),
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
  };

  const applyServerView = (raw: unknown) => {
    const wrapped = raw as {
      data?: {
        config?: ToolsConfigView;
        inherited?: InheritedInfo;
        presets?: ConfigPresetItem[];
        activePresetId?: string | null;
      };
      config?: ToolsConfigView;
      inherited?: InheritedInfo;
      presets?: ConfigPresetItem[];
      activePresetId?: string | null;
    };
    const payload = wrapped.data ?? wrapped;
    if (payload.config) {
      const normalized = normalizeClientToolsConfig(payload.config);
      setConfig(normalized);
      setSavedSearchSnapshot(serializeSearchDraft(normalized.search));
    }
    if (payload.inherited) setInherited(payload.inherited);
    if (payload.presets) setPresets(payload.presets);
    if ("activePresetId" in payload) setActivePresetId(payload.activePresetId ?? null);
    setGeminiKeyInput("");
    setSerperKeyInput("");
    setBochaKeyInput("");
    setZhipuSearchKeyInput("");
    setTavilyInput("");
    setDeepseekSearchInput("");
    setJinaKeyInput("");
    setVisionKeyInput("");
    setOcrKeyInput("");
  };

  const saveConfig = async (
    patch?: ClearSecretPatch,
    opts?: { silent?: boolean },
  ): Promise<boolean> => {
    const body = buildUpdatePayload(patch);
    if (!body) return false;
    setSaving(true);
    try {
      const res = await fetch("/api/settings/tools", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        applyServerView(await res.json());
        if (!opts?.silent) {
          onFeedback?.(isZh ? "已保存搜索 / 视觉 / OCR 配置（立即生效）" : "Saved Search / Vision / OCR config");
        }
        return true;
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSavePreset = async (name: string) => {
    const payload = buildUpdatePayload();
    if (!payload) return;
    const res = await fetch("/api/settings/tools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "save_preset", name, payload }),
    });
    if (res.ok) {
      applyServerView(await res.json());
      onFeedback?.(isZh ? `已保存方案「${name}」` : `Saved profile "${name}"`);
    }
  };

  const handleApplyPreset = async (id: string) => {
    const res = await fetch("/api/settings/tools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "apply_preset", id }),
    });
    if (res.ok) {
      applyServerView(await res.json());
      const name = presets.find((p) => p.id === id)?.name ?? "";
      onFeedback?.(isZh ? `已切换到方案「${name}」（立即生效）` : `Switched to "${name}"`);
    }
  };

  const handleDeletePreset = async (id: string) => {
    const res = await fetch("/api/settings/tools", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete_preset", id }),
    });
    if (res.ok) {
      applyServerView(await res.json());
      onFeedback?.(isZh ? "已删除配置方案" : "Profile deleted");
    }
  };

  const fetchRemoteModels = async (target: ModelFetchTarget) => {
    if (!config) return;
    setFetchingModels(target);
    if (target === "gemini_grounding") setGeminiModelsStatus(null);
    try {
      const provider =
        target === "gemini_grounding"
          ? "google"
          : target === "ocr"
            ? config.ocr.provider === "vision_fallback"
              ? config.vision.provider
              : config.ocr.provider === "zhipu"
                ? "zai"
                : config.ocr.provider
            : config.vision.provider;
      const baseUrl =
        target === "gemini_grounding"
          ? config.search.geminiBaseUrl
          : target === "ocr"
            ? config.ocr.baseUrl
            : config.vision.baseUrl;
      const apiKey =
        target === "gemini_grounding"
          ? geminiKeyInput.trim()
          : target === "ocr"
            ? ocrKeyInput.trim()
            : visionKeyInput.trim();
      const res = await fetch("/api/settings/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_models",
          target,
          provider,
          ...(baseUrl ? { baseUrl } : {}),
          ...(apiKey ? { apiKey } : {}),
        }),
      });
      const raw = (await res.json()) as {
        data?: {
          ok?: boolean;
          elapsedMs?: number;
          total?: number;
          models?: RemoteModelOption[];
          error?: string;
        };
        ok?: boolean;
        elapsedMs?: number;
        total?: number;
        models?: RemoteModelOption[];
        error?: string;
      };
      const data = raw.data ?? raw;
      if (data.ok && Array.isArray(data.models)) {
        setFetchedModels((prev) => ({ ...prev, [target]: data.models }));
        setModelFilter((prev) => ({ ...prev, [target]: "" }));
        setPickerOpen(target);
        const okMsg = isZh
          ? `已获取 ${data.models.length} 个可用模型（${data.elapsedMs ?? 0}ms），点击下拉项即可填入`
          : `Fetched ${data.models.length} models (${data.elapsedMs ?? 0}ms)`;
        if (target === "gemini_grounding") {
          setGeminiModelsStatus({ ok: true, message: okMsg });
        } else {
          setTestResults((prev) => ({
            ...prev,
            [target]: { ok: true, elapsedMs: data.elapsedMs, message: okMsg },
          }));
        }
      } else {
        const errMsg = data.error || (isZh ? "获取模型列表失败" : "Failed to fetch models");
        if (target === "gemini_grounding") {
          setGeminiModelsStatus({ ok: false, message: errMsg });
        } else {
          setTestResults((prev) => ({
            ...prev,
            [target]: { ok: false, elapsedMs: data.elapsedMs, message: errMsg },
          }));
        }
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e);
      if (target === "gemini_grounding") {
        setGeminiModelsStatus({ ok: false, message: errMsg });
      } else {
        setTestResults((prev) => ({
          ...prev,
          [target]: { ok: false, message: errMsg },
        }));
      }
    } finally {
      setFetchingModels(null);
    }
  };

  const runTest = async (
    kind: "search" | "vision" | "ocr",
    searchOpts?: { query?: string; engines?: string[]; mode?: string; targetKey?: string },
  ) => {
    setTesting(kind);
    if (kind === "search") {
      setTestingSearchTarget(searchOpts?.targetKey ?? (searchOpts?.engines?.[0] || "route"));
    }
    try {
      if (kind === "search" && hasUnsavedSearchDraft) {
        await saveConfig(undefined, { silent: true });
      }
      const action =
        kind === "search" ? "test_search" : kind === "vision" ? "test_vision" : "test_ocr";
      const reqBody: Record<string, unknown> = { action };
      if (kind === "search") {
        const q = (searchOpts?.query ?? searchTestQuery).trim() || "TPS61023 datasheet pdf";
        reqBody.query = q;
        if (searchOpts?.engines && searchOpts.engines.length > 0) {
          reqBody.engines = searchOpts.engines;
        }
        if (searchOpts?.mode) {
          reqBody.mode = searchOpts.mode;
        }
      }
      const res = await fetch("/api/settings/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reqBody),
      });
      const raw = (await res.json()) as {
        data?: {
          ok?: boolean;
          elapsedMs?: number;
          providerUsed?: string;
          count?: number;
          synthesizedSummary?: string;
          tried?: unknown;
          sampleResults?: SearchSampleResult[];
          model?: string;
          detail?: string;
          error?: string;
        };
        ok?: boolean;
        elapsedMs?: number;
        providerUsed?: string;
        count?: number;
        synthesizedSummary?: string;
        tried?: unknown;
        sampleResults?: SearchSampleResult[];
        model?: string;
        detail?: string;
        error?: string;
      };
      const data = raw.data ?? raw;
      if (data.ok) {
        const msg =
          kind === "search"
            ? isZh
              ? `搜索连通正常 · 命中 ${data.count ?? 0} 条`
              : `Search OK · ${data.count ?? 0} hits`
            : isZh
              ? `连通正常 · ${data.detail || data.model || "OK"}（${data.elapsedMs ?? 0}ms）`
              : `OK · ${data.detail || data.model || "OK"} (${data.elapsedMs ?? 0}ms)`;
        setTestResults((prev) => ({
          ...prev,
          [kind]: {
            ok: true,
            elapsedMs: data.elapsedMs,
            message: msg,
            providerUsed: data.providerUsed,
            count: data.count,
            synthesizedSummary: data.synthesizedSummary,
            tried: normalizeTriedEntries(data.tried),
            sampleResults: Array.isArray(data.sampleResults) ? data.sampleResults : undefined,
          },
        }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [kind]: {
            ok: false,
            elapsedMs: data.elapsedMs,
            providerUsed: data.providerUsed,
            tried: normalizeTriedEntries(data.tried),
            message: data.error || (isZh ? "测试失败，请检查配置或重启 daemon" : "Test failed"),
          },
        }));
      }
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [kind]: { ok: false, message: e instanceof Error ? e.message : String(e) },
      }));
    } finally {
      setTesting(null);
      setTestingSearchTarget(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-[12.5px] text-fg-muted">
        <Loader2 size={14} className="animate-spin" />
        {isZh ? "正在读取搜索与视觉配置..." : "Loading tools configuration..."}
      </div>
    );
  }

  if (!config) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-[12.5px] text-danger">
        <span>
          {isZh ? "读取搜索与视觉配置失败：" : "Failed to load tools config: "}
          {loadError || "Unknown error"}
        </span>
        <button
          type="button"
          onClick={() => void load()}
          className="btn-press rounded-lg border border-danger/40 px-2.5 py-1 text-[11.5px] font-medium hover:bg-danger/15"
        >
          {isZh ? "重试" : "Retry"}
        </button>
      </div>
    );
  }

  const inputCls =
    "w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15";
  const labelCls = "mb-1 block text-[11.5px] font-medium text-fg-secondary";

  const geminiReadyState: "configured" | "inherited" | "unset" = config.search.hasGeminiApiKey
    ? "configured"
    : inherited?.geminiKey
      ? "inherited"
      : "unset";
  const serperReadyState: "configured" | "inherited" | "unset" = config.search.hasSerperApiKey
    ? "configured"
    : inherited?.serperEnv
      ? "inherited"
      : "unset";
  const bochaReadyState: "configured" | "inherited" | "unset" = config.search.hasBochaApiKey
    ? "configured"
    : inherited?.bochaEnv
      ? "inherited"
      : "unset";
  const zhipuReadyState: "configured" | "inherited" | "unset" = config.search.hasZhipuApiKey
    ? "configured"
    : inherited?.zhipuKey
      ? "inherited"
      : "unset";
  const tavilyReadyState: "configured" | "inherited" | "unset" = config.search.hasTavilyApiKey
    ? "configured"
    : inherited?.tavilyEnv
      ? "inherited"
      : "unset";
  const deepseekReadyState: "configured" | "inherited" | "unset" = config.search.hasDeepseekApiKey
    ? "configured"
    : inherited?.deepseekKey
      ? "inherited"
      : "unset";
  const searxngReadyState: "configured" | "inherited" | "unset" = config.search.searxngUrl.trim()
    ? "configured"
    : inherited?.searxngEnv
      ? "inherited"
      : "unset";

  const getEngineReadyState = (
    id: SearchEngineId,
  ): "free" | "configured" | "inherited" | "unset" => {
    if (SEARCH_ENGINE_META[id].isFree) return "free";
    if (id === "gemini_grounding") return geminiReadyState;
    if (id === "serper") return serperReadyState;
    if (id === "bocha") return bochaReadyState;
    if (id === "zhipu") return zhipuReadyState;
    if (id === "tavily") return tavilyReadyState;
    if (id === "deepseek") return deepseekReadyState;
    return searxngReadyState;
  };

  const enabledEngines = config.search.enabledEngines;
  const disabledEngines = ALL_SEARCH_ENGINES.filter((id) => !enabledEngines.includes(id));

  const updateEnabledEngines = (nextEnabled: SearchEngineId[]) => {
    setConfig({
      ...config,
      search: {
        ...config.search,
        provider: "auto",
        enabledEngines: nextEnabled,
        hasCustomEnabledEngines: true,
      },
    });
  };

  const enableEngine = (id: SearchEngineId, insertBeforeId?: SearchEngineId) => {
    const without = enabledEngines.filter((x) => x !== id);
    if (insertBeforeId && without.includes(insertBeforeId)) {
      const idx = without.indexOf(insertBeforeId);
      const next = [...without.slice(0, idx), id, ...without.slice(idx)];
      updateEnabledEngines(next);
    } else {
      updateEnabledEngines([...without, id]);
    }
  };

  const disableEngine = (id: SearchEngineId) => {
    if (!enabledEngines.includes(id)) return;
    updateEnabledEngines(enabledEngines.filter((x) => x !== id));
  };

  const moveEnabledEngine = (id: SearchEngineId, delta: -1 | 1) => {
    const idx = enabledEngines.indexOf(id);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= enabledEngines.length) return;
    const next = [...enabledEngines];
    const [moved] = next.splice(idx, 1);
    next.splice(nextIdx, 0, moved!);
    updateEnabledEngines(next);
  };

  const resetDefaultEngineOrder = () => {
    const defaults: SearchEngineId[] = [];
    const add = (id: SearchEngineId) => {
      if (!defaults.includes(id)) defaults.push(id);
    };
    if (geminiReadyState !== "unset") add("gemini_grounding");
    if (bochaReadyState !== "unset") add("bocha");
    if (zhipuReadyState !== "unset") add("zhipu");
    if (serperReadyState !== "unset") add("serper");
    if (tavilyReadyState !== "unset") add("tavily");
    if (config.search.hasDeepseekApiKey) add("deepseek");
    if (searxngReadyState !== "unset") add("searxng");
    add("bing");
    add("duckduckgo");
    add("sogou");
    add("baidu");
    updateEnabledEngines(defaults);
  };

  const handleEngineDragStart = (
    e: React.DragEvent<HTMLDivElement>,
    id: SearchEngineId,
  ) => {
    setDraggingEngineId(id);
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData("text/plain", id);
    } catch {
      /* ignore */
    }
  };

  const resolveDraggedEngineId = (e: React.DragEvent): SearchEngineId | null => {
    if (draggingEngineId) return draggingEngineId;
    try {
      const raw = e.dataTransfer.getData("text/plain").trim();
      if (raw && VALID_SEARCH_ENGINE_SET.has(raw)) return raw as SearchEngineId;
    } catch {
      /* ignore */
    }
    return null;
  };

  const clearDragState = () => {
    setDraggingEngineId(null);
    setDragOverZone(null);
    setDragOverEngineId(null);
  };

  const handleDropOnEnabledLane = (
    e: React.DragEvent,
    targetId?: SearchEngineId,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const dragged = resolveDraggedEngineId(e);
    clearDragState();
    if (!dragged) return;
    if (targetId && targetId === dragged) return;
    enableEngine(dragged, targetId);
    setSelectedEngineId(dragged);
  };

  const handleDropOnDisabledLane = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const dragged = resolveDraggedEngineId(e);
    clearDragState();
    if (!dragged) return;
    disableEngine(dragged);
    setSelectedEngineId(dragged);
  };

  const renderKeyStatusBadge = (
    state: "configured" | "inherited" | "unset",
    inheritedLabelZh: string,
    inheritedLabelEn: string,
  ) => {
    if (state === "configured") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-success/25 bg-success/12 px-2 py-0.5 text-[10.5px] font-medium text-success">
          <span className="h-1.5 w-1.5 rounded-full bg-success" />
          {isZh ? "已配置" : "Configured"}
        </span>
      );
    }
    if (state === "inherited") {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-info/25 bg-info/12 px-2 py-0.5 text-[10.5px] font-medium text-info">
          <span className="h-1.5 w-1.5 rounded-full bg-info" />
          {isZh ? inheritedLabelZh : inheritedLabelEn}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-line bg-raised/70 px-2 py-0.5 text-[10.5px] text-fg-muted">
        <span className="h-1.5 w-1.5 rounded-full bg-fg-faint" />
        {isZh ? "未配置" : "Not set"}
      </span>
    );
  };

  const renderEngineBoardCard = (
    id: SearchEngineId,
    lane: "enabled" | "disabled",
    rankIndex?: number,
  ) => {
    const meta = SEARCH_ENGINE_META[id];
    const readyState = getEngineReadyState(id);
    const isSelected = selectedEngineId === id;
    const isDragging = draggingEngineId === id;
    const isDragTarget = lane === "enabled" && dragOverEngineId === id && draggingEngineId !== id;

    const dotCls =
      readyState === "configured" || readyState === "free"
        ? "bg-success"
        : readyState === "inherited"
          ? "bg-info"
          : "bg-warning/75";
    const readyText =
      readyState === "free"
        ? isZh
          ? "免 Key 可用"
          : "No key needed"
        : readyState === "configured"
          ? isZh
            ? "已配置"
            : "Configured"
          : readyState === "inherited"
            ? isZh
              ? "已自动复用"
              : "Inherited"
            : isZh
              ? "需填 Key"
              : "Needs key";
    const tagCls =
      meta.tagTone === "info"
        ? "border-info/25 bg-info/12 text-info"
        : meta.tagTone === "success"
          ? "border-success/25 bg-success/12 text-success"
          : meta.tagTone === "accent"
            ? "border-accent/25 bg-accent/12 text-accent"
            : "border-line bg-app/60 text-fg-muted";

    return (
      <div
        key={id}
        role="button"
        tabIndex={0}
        draggable
        data-engine-id={id}
        data-engine-lane={lane}
        aria-pressed={isSelected}
        onDragStart={(e) => handleEngineDragStart(e, id)}
        onDragEnd={clearDragState}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDragOverZone(lane);
          if (lane === "enabled") setDragOverEngineId(id);
        }}
        onDrop={(e) => {
          if (lane === "enabled") handleDropOnEnabledLane(e, id);
          else handleDropOnDisabledLane(e);
        }}
        onClick={() => setSelectedEngineId(id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setSelectedEngineId(id);
          }
        }}
        className={cn(
          "group relative flex cursor-grab select-none flex-col gap-1.5 rounded-xl border px-3 py-2.5 transition active:cursor-grabbing",
          lane === "enabled"
            ? isSelected
              ? "border-accent/65 bg-accent/12 shadow-xs ring-2 ring-accent/25"
              : "border-line-strong/75 bg-app/75 hover:border-line-strong hover:bg-raised/80"
            : isSelected
              ? "border-accent/55 bg-accent/8 ring-2 ring-accent/20"
              : "border-line/80 bg-panel/50 opacity-85 hover:border-line-strong hover:bg-panel/90 hover:opacity-100",
          isDragging && "opacity-40 ring-1 ring-info/50",
          isDragTarget && "border-info bg-info/12 ring-2 ring-info/40",
        )}
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <GripVertical
              size={13}
              className="shrink-0 text-fg-faint transition group-hover:text-fg-secondary"
            />
            {lane === "enabled" && typeof rankIndex === "number" && (
              <span className="inline-flex h-4.5 min-w-5 shrink-0 items-center justify-center rounded-md bg-success/15 px-1 font-mono text-[10px] font-bold text-success">
                #{rankIndex + 1}
              </span>
            )}
            <span className="truncate text-[12px] font-semibold text-fg">
              {isZh ? meta.nameZh : meta.nameEn}
            </span>
          </div>

          <div
            className="flex shrink-0 items-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            {lane === "enabled" ? (
              <>
                <button
                  type="button"
                  aria-label={isZh ? `提高 ${meta.nameZh} 优先级` : `Move ${meta.nameEn} earlier`}
                  title={isZh ? "前移优先级" : "Higher priority"}
                  disabled={rankIndex === 0}
                  onClick={() => moveEnabledEngine(id, -1)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-raised hover:text-fg disabled:opacity-25"
                >
                  <ArrowLeft size={11} />
                </button>
                <button
                  type="button"
                  aria-label={isZh ? `降低 ${meta.nameZh} 优先级` : `Move ${meta.nameEn} later`}
                  title={isZh ? "后移优先级" : "Lower priority"}
                  disabled={rankIndex === enabledEngines.length - 1}
                  onClick={() => moveEnabledEngine(id, 1)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-raised hover:text-fg disabled:opacity-25"
                >
                  <ArrowRight size={11} />
                </button>
                <button
                  type="button"
                  aria-label={isZh ? `禁用 ${meta.nameZh}` : `Disable ${meta.nameEn}`}
                  title={isZh ? "移入下方禁用栏" : "Move to Disabled"}
                  onClick={() => disableEngine(id)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-danger/15 hover:text-danger"
                >
                  <X size={11} />
                </button>
              </>
            ) : (
              <button
                type="button"
                aria-label={isZh ? `启用 ${meta.nameZh}` : `Enable ${meta.nameEn}`}
                title={isZh ? "移入上方启用栏" : "Move to Enabled"}
                onClick={() => enableEngine(id)}
                className="inline-flex items-center gap-0.5 rounded-md border border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success transition hover:bg-success/20"
              >
                <Plus size={10} />
                {isZh ? "启用" : "Enable"}
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pl-4.5">
          <span className={cn("rounded border px-1.5 py-px text-[10px] font-medium", tagCls)}>
            {isZh ? meta.tagZh : meta.tagEn}
          </span>
          <span className="inline-flex items-center gap-1 text-[10.5px] text-fg-muted">
            <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotCls)} />
            <span>{readyText}</span>
          </span>
        </div>
      </div>
    );
  };

  const selectedMeta = SEARCH_ENGINE_META[selectedEngineId];
  const selectedRankIdx = enabledEngines.indexOf(selectedEngineId);
  const selectedIsEnabled = selectedRankIdx >= 0;

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "网络搜索、视觉模型与文档 OCR" : "Web Search, Vision Model & Document OCR"}
        description={
          isZh
            ? "配置保存在 pi-home/tools-config.json，daemon 实时热读取无需重启。API Key 留空时将自动复用「模型」页中对应提供商的密钥。"
            : "Stored in pi-home/tools-config.json and hot-reloaded by daemon. Blank API keys automatically inherit from configured provider credentials."
        }
        isZh={isZh}
        saving={saving}
        onSave={async () => {
          await saveConfig();
        }}
        onRefresh={async () => {
          await Promise.all([load(), loadConfiguredModels()]);
        }}
        refreshing={loading || modelsLoading}
        presets={presets}
        activePresetId={activePresetId}
        onApplyPreset={handleApplyPreset}
        onSavePreset={handleSavePreset}
        onDeletePreset={handleDeletePreset}
        placeholderZh="输入方案名，如 Mistral OCR / 智谱全套"
        placeholderEn="Profile name, e.g. Mistral OCR"
      />

      {/* 1. WEB SEARCH CARD */}
      <section className="rounded-xl border border-line bg-app/50 p-4">
        {/* Card Header + Active Count & Reset */}
        <div className="mb-3.5 flex flex-wrap items-start justify-between gap-2.5">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-info/15 text-info ring-1 ring-info/20">
              <Globe size={16} />
            </span>
            <div>
              <div className="text-[13.5px] font-semibold tracking-tight text-fg">
                {isZh ? "网络搜索与引擎调度" : "Web Search & Engine Pipeline"}
              </div>
              <div className="mt-0.5 text-[11.5px] text-fg-muted">
                {isZh
                  ? "上方启用栏按 #1 → #N 顺序依次请求，下方禁用栏不会发起调用；自由拖动可启停或排优先级，单击卡片打开对应配置"
                  : "Enabled lane runs in #1 → #N priority order; disabled engines are never queried. Drag to enable/reorder, click any card to configure."}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <span
              className={cn(
                "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium",
                enabledEngines.length > 0
                  ? "border-success/30 bg-success/12 text-success"
                  : "border-danger/35 bg-danger/12 text-danger",
              )}
            >
              <span
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  enabledEngines.length > 0 ? "bg-success" : "bg-danger",
                )}
              />
              {enabledEngines.length > 0
                ? isZh
                  ? `已启用 ${enabledEngines.length} 个渠道`
                  : `${enabledEngines.length} enabled`
                : isZh
                  ? "未启用任何渠道"
                  : "No engines enabled"}
            </span>
            <button
              type="button"
              onClick={resetDefaultEngineOrder}
              title={isZh ? "按已配置密钥与免费兜底恢复推荐顺序" : "Reset to recommended order"}
              className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              <RotateCcw size={11} />
              {isZh ? "推荐排序" : "Reset"}
            </button>
          </div>
        </div>

        {/* TWO-LANE DRAG-AND-DROP PRIORITY ENGINE BOARD */}
        <div className="space-y-3">
          {/* UPPER LANE: ENABLED (PRIORITY ORDER) */}
          <div
            data-testid="search-enabled-lane"
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setDragOverZone("enabled");
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverZone((cur) => (cur === "enabled" ? null : cur));
                setDragOverEngineId(null);
              }
            }}
            onDrop={(e) => handleDropOnEnabledLane(e)}
            className={cn(
              "min-h-[96px] rounded-xl border p-3 transition-colors",
              dragOverZone === "enabled"
                ? "border-success/65 bg-success/10 ring-2 ring-success/20"
                : "border-success/25 bg-panel/70",
            )}
          >
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-success" />
                <span className="text-[12px] font-semibold text-fg">
                  {isZh ? "已启用 · 优先级排序（工具调用按序号依次请求）" : "Enabled · Priority Order (Queried #1 → #N)"}
                </span>
                <span className="rounded-full bg-success/15 px-1.5 py-px font-mono text-[10.5px] font-semibold text-success">
                  {enabledEngines.length}
                </span>
              </div>
              <span className="text-[10.5px] text-fg-muted">
                {isZh
                  ? "拖拽卡片调顺序 · 拖入下栏即禁用 · 单击展开配置"
                  : "Drag to reorder · Drop below to disable · Click to configure"}
              </span>
            </div>

            {enabledEngines.length === 0 ? (
              <div className="flex min-h-[54px] items-center justify-center rounded-lg border border-dashed border-danger/35 bg-danger/5 px-3 py-3 text-center text-[11.5px] text-danger">
                {isZh
                  ? "当前未启用任何搜索引擎 — 请将下方任意渠道（含带「免费免 Key」标签的渠道）拖入此处，或点击卡片上的「+ 启用」"
                  : "No search engines enabled — drag any engine (including Free · No Key channels) from below to activate"}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {enabledEngines.map((id, idx) => renderEngineBoardCard(id, "enabled", idx))}
              </div>
            )}
          </div>

          {/* LOWER LANE: DISABLED (NEVER QUERIED) */}
          <div
            data-testid="search-disabled-lane"
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              setDragOverZone("disabled");
              setDragOverEngineId(null);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setDragOverZone((cur) => (cur === "disabled" ? null : cur));
              }
            }}
            onDrop={handleDropOnDisabledLane}
            className={cn(
              "min-h-[76px] rounded-xl border border-dashed p-3 transition-colors",
              dragOverZone === "disabled"
                ? "border-warning/65 bg-warning/10 ring-2 ring-warning/20"
                : "border-line-strong/80 bg-app/35",
            )}
          >
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-fg-faint" />
                <span className="text-[12px] font-semibold text-fg-secondary">
                  {isZh ? "已禁用 · 不会发起请求" : "Disabled · Never Queried"}
                </span>
                <span className="rounded-full bg-raised px-1.5 py-px font-mono text-[10.5px] text-fg-muted">
                  {disabledEngines.length}
                </span>
              </div>
              <span className="text-[10.5px] text-fg-muted">
                {isZh
                  ? "拖入上方栏或点「+ 启用」即可开启（带「免费免 Key」标签的渠道无需配置密钥）"
                  : "Drag up or click + Enable (Free · No Key engines work out of the box)"}
              </span>
            </div>

            {disabledEngines.length === 0 ? (
              <div className="flex min-h-[42px] items-center justify-center rounded-lg border border-dashed border-line/70 px-3 py-2 text-[11px] text-fg-faint">
                {isZh ? "全部搜索引擎均已启用，可将不需要的渠道拖到此处禁用" : "All search engines are enabled; drop any card here to disable"}
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {disabledEngines.map((id) => renderEngineBoardCard(id, "disabled"))}
              </div>
            )}
          </div>
        </div>

        {/* CLICK-TO-OPEN FOCUSED ENGINE CONFIGURATION PANEL */}
        <div
          data-testid="search-engine-config-panel"
          className="mt-3.5 space-y-3 rounded-xl border border-line-strong/80 bg-panel/65 p-3.5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-line/70 pb-2.5">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? selectedMeta.nameZh : selectedMeta.nameEn}
                </span>
                <span
                  className={cn(
                    "rounded border px-1.5 py-0.5 text-[10px] font-medium",
                    selectedMeta.tagTone === "info"
                      ? "border-info/25 bg-info/12 text-info"
                      : selectedMeta.tagTone === "success"
                        ? "border-success/25 bg-success/12 text-success"
                        : selectedMeta.tagTone === "accent"
                          ? "border-accent/25 bg-accent/12 text-accent"
                          : "border-line bg-app/60 text-fg-muted",
                  )}
                >
                  {isZh ? selectedMeta.tagZh : selectedMeta.tagEn}
                </span>
                {selectedEngineId === "gemini_grounding" && (
                  <>
                    <span className="rounded border border-accent/25 bg-accent/12 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      {isZh ? "富摘要总结" : "Grounded Summary"}
                    </span>
                    {renderKeyStatusBadge(
                      geminiReadyState,
                      "已自动复用 Google Key",
                      "Reusing Google Key",
                    )}
                  </>
                )}
                {selectedEngineId === "serper" && (
                  <>
                    <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10px] font-medium text-warning">
                      {isZh ? "2500 次免费" : "2500 Free"}
                    </span>
                    {renderKeyStatusBadge(serperReadyState, "已继承环境变量", "Inherited env")}
                  </>
                )}
                {selectedEngineId === "bocha" &&
                  renderKeyStatusBadge(bochaReadyState, "已继承环境变量", "Inherited env")}
                {selectedEngineId === "zhipu" &&
                  renderKeyStatusBadge(zhipuReadyState, "已自动复用智谱 Key", "Reusing Zhipu Key")}
                {selectedEngineId === "tavily" &&
                  renderKeyStatusBadge(tavilyReadyState, "已继承环境变量", "Inherited env")}
                {selectedEngineId === "deepseek" &&
                  renderKeyStatusBadge(deepseekReadyState, "已复用 DeepSeek 密钥", "Reusing DeepSeek Key")}
                {selectedEngineId === "searxng" &&
                  renderKeyStatusBadge(searxngReadyState, "已继承环境变量", "Inherited env")}
                {selectedMeta.isFree && (
                  <span className="inline-flex items-center gap-1 rounded-full border border-success/25 bg-success/12 px-2 py-0.5 text-[10.5px] font-medium text-success">
                    <span className="h-1.5 w-1.5 rounded-full bg-success" />
                    {isZh ? "无需 API Key" : "Zero config"}
                  </span>
                )}
              </div>
              <p className="text-[11px] text-fg-muted">
                {isZh ? selectedMeta.descZh : selectedMeta.descEn}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() =>
                  selectedIsEnabled
                    ? disableEngine(selectedEngineId)
                    : enableEngine(selectedEngineId)
                }
                className={cn(
                  "btn-press inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11px] font-medium transition",
                  selectedIsEnabled
                    ? "border-success/35 bg-success/12 text-success hover:bg-danger/12 hover:border-danger/35 hover:text-danger"
                    : "border-line-strong bg-app/70 text-fg-secondary hover:border-success/40 hover:bg-success/12 hover:text-success",
                )}
              >
                {selectedIsEnabled
                  ? isZh
                    ? `已启用 #${selectedRankIdx + 1} · 禁用`
                    : `Enabled #${selectedRankIdx + 1} · Disable`
                  : isZh
                    ? "已禁用 · 立即启用"
                    : "Disabled · Enable"}
              </button>
              <button
                type="button"
                onClick={() =>
                  void runTest("search", {
                    engines: [selectedEngineId],
                    targetKey: selectedEngineId,
                  })
                }
                disabled={testing !== null}
                className="btn-press inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-line-strong/80 bg-app/60 px-2.5 py-1 text-[11px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
              >
                {testing === "search" && testingSearchTarget === selectedEngineId ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <Play size={11} />
                )}
                {isZh ? "试搜" : "Try"}
              </button>
            </div>
          </div>

          {selectedEngineId === "gemini_grounding" && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 flex items-center justify-between gap-2">
                      <label className="text-[11.5px] font-medium text-fg-secondary">
                        Gemini API Key
                      </label>
                      {config.search.hasGeminiApiKey && (
                        <button
                          type="button"
                          onClick={() => void saveConfig({ clearGeminiApiKey: true })}
                          className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                        >
                          <Trash2 size={11} />
                          {isZh ? "清除" : "Clear"}
                        </button>
                      )}
                    </div>
                    <input
                      type="password"
                      value={geminiKeyInput}
                      onChange={(e) => setGeminiKeyInput(e.target.value)}
                      placeholder={
                        config.search.hasGeminiApiKey
                          ? config.search.geminiApiKeyPreview
                          : isZh
                            ? "留空则自动复用模型页 Google / Gemini Key"
                            : "Leave blank to reuse Google / Gemini key"
                      }
                      className={inputCls}
                    />
                  </div>

                  <div ref={geminiComboRef} className="relative">
                    <label className={labelCls}>
                      {isZh ? "Grounding 模型" : "Grounding Model"}
                    </label>
                    <div className="flex items-center gap-1.5">
                      <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
                        <input
                          type="text"
                          value={config.search.geminiModel}
                          onChange={(e) =>
                            setConfig({
                              ...config,
                              search: { ...config.search, geminiModel: e.target.value },
                            })
                          }
                          placeholder={isZh ? "点击右侧获取或手动输入模型 ID" : "Fetch or type model ID"}
                          className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-fg placeholder:text-fg-faint focus:outline-none"
                        />
                        <button
                          type="button"
                          aria-label={isZh ? "展开 Gemini 模型列表" : "Toggle Gemini model list"}
                          aria-expanded={pickerOpen === "gemini_grounding"}
                          onClick={() =>
                            setPickerOpen((cur) =>
                              cur === "gemini_grounding" ? null : "gemini_grounding",
                            )
                          }
                          className={cn(
                            "flex shrink-0 items-center justify-center border-l border-line/70 px-2 text-fg-muted transition hover:bg-raised hover:text-fg",
                            pickerOpen === "gemini_grounding" && "bg-raised text-fg",
                          )}
                        >
                          <ChevronDown
                            size={14}
                            className={cn(
                              "transition-transform duration-150",
                              pickerOpen === "gemini_grounding" && "rotate-180 text-accent",
                            )}
                          />
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => void fetchRemoteModels("gemini_grounding")}
                        disabled={fetchingModels !== null}
                        title={
                          isZh
                            ? "从当前 Gemini 接口实时拉取可用模型列表"
                            : "Fetch live available models from Gemini API"
                        }
                        className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                      >
                        {fetchingModels === "gemini_grounding" ? (
                          <Loader2 size={12} className="animate-spin" />
                        ) : (
                          <Download size={12} />
                        )}
                        {isZh ? "获取模型" : "Fetch"}
                      </button>
                    </div>

                    {geminiModelsStatus && (
                      <div
                        className={cn(
                          "mt-1 text-[10.5px]",
                          geminiModelsStatus.ok ? "text-success" : "text-danger",
                        )}
                      >
                        {geminiModelsStatus.message}
                      </div>
                    )}

                    {pickerOpen === "gemini_grounding" && (
                      <div className="panel-pop glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-line-strong/80 p-2 shadow-lg">
                        <div className="mb-1.5 flex items-center gap-1.5">
                          <input
                            type="text"
                            value={modelFilter.gemini_grounding}
                            onChange={(e) =>
                              setModelFilter((prev) => ({
                                ...prev,
                                gemini_grounding: e.target.value,
                              }))
                            }
                            placeholder={
                              isZh
                                ? "筛选模型 ID（如 flash / pro）..."
                                : "Filter model IDs (e.g. flash / pro)..."
                            }
                            className="w-full rounded-lg border border-line bg-app/60 px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={() => setPickerOpen(null)}
                            className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
                          >
                            <X size={13} />
                          </button>
                        </div>

                        <div className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
                          {(() => {
                            const remoteAll = fetchedModels.gemini_grounding ?? [];
                            if (remoteAll.length === 0) {
                              return (
                                <div className="px-2 py-3 text-center text-[11px] text-fg-muted">
                                  {isZh
                                    ? "尚未拉取模型列表，请点击右侧「获取模型」实时获取当前渠道支持的最新 Gemini 模型"
                                    : "Click Fetch to load live Gemini models from your endpoint"}
                                </div>
                              );
                            }
                            const q = modelFilter.gemini_grounding.trim().toLowerCase();
                            const filtered = remoteAll.filter((m) =>
                              !q
                                ? true
                                : m.id.toLowerCase().includes(q) ||
                                  (m.displayName ?? "").toLowerCase().includes(q),
                            );
                            if (filtered.length === 0) {
                              return (
                                <div className="px-2 py-2.5 text-center text-[11px] text-fg-muted">
                                  {isZh ? "无匹配模型" : "No matching models"}
                                </div>
                              );
                            }
                            return filtered.map((m) => {
                              const selected = config.search.geminiModel === m.id;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  onClick={() => {
                                    setConfig({
                                      ...config,
                                      search: { ...config.search, geminiModel: m.id },
                                    });
                                    setPickerOpen(null);
                                  }}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition",
                                    selected
                                      ? "bg-accent/15 text-fg"
                                      : "text-fg-secondary hover:bg-raised hover:text-fg",
                                  )}
                                >
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-mono text-[11.5px] font-medium">
                                      {m.id}
                                    </div>
                                    {m.displayName && m.displayName !== m.id && (
                                      <div className="truncate text-[10px] text-fg-muted">
                                        {m.displayName}
                                      </div>
                                    )}
                                  </div>
                                  {selected && <Check size={12} className="shrink-0 text-accent" />}
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="sm:col-span-2">
                    <label className={labelCls}>
                      {isZh ? "Base URL / 中转代理（可选）" : "Base URL / Proxy (Optional)"}
                    </label>
                    <input
                      type="url"
                      value={config.search.geminiBaseUrl}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          search: { ...config.search, geminiBaseUrl: e.target.value },
                        })
                      }
                      placeholder={
                        inherited?.geminiBaseUrl || "https://generativelanguage.googleapis.com"
                      }
                      className={inputCls}
                    />
                    <p className="mt-1 text-[10.5px] text-fg-muted">
                      {isZh
                        ? `国内用户可填中转地址，或留空自动继承「模型」页的 Google / Gemini 配置${
                            inherited?.geminiBaseUrl ? `（当前已继承：${inherited.geminiBaseUrl}）` : ""
                          }`
                        : `Optional relay URL; leave blank to inherit from Models page${
                            inherited?.geminiBaseUrl ? ` (inherited: ${inherited.geminiBaseUrl})` : ""
                          }`}
                    </p>
                  </div>
                </div>
          )}

          {selectedEngineId === "serper" && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11.5px] font-medium text-fg-secondary">
                  Serper API Key
                </label>
                {config.search.hasSerperApiKey && (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearSerperApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
                )}
              </div>
              <input
                type="password"
                value={serperKeyInput}
                onChange={(e) => setSerperKeyInput(e.target.value)}
                placeholder={
                  config.search.hasSerperApiKey
                    ? config.search.serperApiKeyPreview
                    : isZh
                      ? "输入 serper.dev API Key（或配置 SERPER_API_KEY 环境变量）"
                      : "Enter serper.dev API Key (or set SERPER_API_KEY)"
                }
                className={inputCls}
              />
            </div>
          )}

          {selectedEngineId === "bocha" && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11.5px] font-medium text-fg-secondary">
                  Bocha API Key
                </label>
                {config.search.hasBochaApiKey && (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearBochaApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
                )}
              </div>
              <input
                type="password"
                value={bochaKeyInput}
                onChange={(e) => setBochaKeyInput(e.target.value)}
                placeholder={
                  config.search.hasBochaApiKey ? config.search.bochaApiKeyPreview : "sk-..."
                }
                className={inputCls}
              />
            </div>
          )}

          {selectedEngineId === "zhipu" && (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div>
                <label className={labelCls}>
                  {isZh ? "搜索引擎档位" : "Search Engine Tier"}
                </label>
                <div className="inline-flex w-full rounded-lg border border-line-strong/80 bg-app/60 p-0.5">
                  {(
                    [
                      { id: "search_pro" as const, zh: "search_pro 高阶", en: "search_pro Pro" },
                      { id: "search_std" as const, zh: "search_std 基础", en: "search_std Std" },
                    ] as const
                  ).map((tier) => {
                    const active = config.search.zhipuSearchEngine === tier.id;
                    return (
                      <button
                        key={tier.id}
                        type="button"
                        onClick={() =>
                          setConfig({
                            ...config,
                            search: { ...config.search, zhipuSearchEngine: tier.id },
                          })
                        }
                        className={cn(
                          "flex-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition",
                          active
                            ? "bg-accent/18 text-accent ring-1 ring-accent/35"
                            : "text-fg-muted hover:text-fg",
                        )}
                      >
                        {isZh ? tier.zh : tier.en}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="text-[11.5px] font-medium text-fg-secondary">
                    {isZh ? "智谱 API Key（可选覆盖）" : "Zhipu API Key (Optional)"}
                  </label>
                  {config.search.hasZhipuApiKey && (
                    <button
                      type="button"
                      onClick={() => void saveConfig({ clearZhipuApiKey: true })}
                      className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  )}
                </div>
                <input
                  type="password"
                  value={zhipuSearchKeyInput}
                  onChange={(e) => setZhipuSearchKeyInput(e.target.value)}
                  placeholder={
                    config.search.hasZhipuApiKey
                      ? config.search.zhipuApiKeyPreview
                      : isZh
                        ? "留空则复用模型页智谱 / Z.AI Key"
                        : "Leave blank to reuse Zhipu / Z.AI key"
                  }
                  className={inputCls}
                />
              </div>
            </div>
          )}

          {selectedEngineId === "tavily" && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11.5px] font-medium text-fg-secondary">
                  Tavily API Key
                </label>
                {config.search.hasTavilyApiKey && (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearTavilyApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
                )}
              </div>
              <input
                type="password"
                value={tavilyInput}
                onChange={(e) => setTavilyInput(e.target.value)}
                placeholder={
                  config.search.hasTavilyApiKey ? config.search.tavilyApiKeyPreview : "tvly-..."
                }
                className={inputCls}
              />
            </div>
          )}

          {selectedEngineId === "deepseek" && (
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11.5px] font-medium text-fg-secondary">
                  DeepSeek Search Key
                </label>
                {config.search.hasDeepseekApiKey && (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearDeepseekApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
                )}
              </div>
              <input
                type="password"
                value={deepseekSearchInput}
                onChange={(e) => setDeepseekSearchInput(e.target.value)}
                placeholder={
                  config.search.hasDeepseekApiKey
                    ? config.search.deepseekApiKeyPreview
                    : isZh
                      ? "留空则自动复用模型页的 DeepSeek Key"
                      : "Leave blank to reuse DeepSeek key"
                }
                className={inputCls}
              />
            </div>
          )}

          {selectedEngineId === "searxng" && (
            <div>
              <label className={labelCls}>
                {isZh ? "SearXNG 实例地址" : "SearXNG Base URL"}
              </label>
              <input
                type="url"
                value={config.search.searxngUrl}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    search: { ...config.search, searxngUrl: e.target.value },
                  })
                }
                placeholder="http://127.0.0.1:8080"
                className={inputCls}
              />
            </div>
          )}

          {selectedMeta.isFree && (
            <div className="rounded-lg border border-success/25 bg-success/8 px-3 py-2 text-[11.5px] text-fg-secondary">
              {selectedIsEnabled
                ? isZh
                  ? `该渠道为免费免 Key 搜索引擎，当前已启用并排在优先级 #${selectedRankIdx + 1}。无需配置任何 API Key，可拖动调整它在备用链路中的先后顺序，或点右上角「试搜」立即验证连通性。`
                  : `Zero-config free engine currently enabled at priority #${selectedRankIdx + 1}. No API key required — drag to adjust its fallback order or click Try.`
                : isZh
                  ? "该渠道为免费免 Key 搜索引擎，当前处于禁用栏。只需将上方卡片拖入「已启用」栏（或点右上角「立即启用」），无需填写任何密钥即可马上开启。"
                  : "Zero-config free engine currently disabled. Drag its card into the Enabled lane or click Enable above — no API key needed."}
            </div>
          )}
        </div>

        {/* COMPACT WEB READER BAR (Jina Reader & Login-Wall Protection) */}
        <div className="mt-3 rounded-xl border border-line/85 bg-panel/45 px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <ShieldCheck size={14} className="shrink-0 text-success" />
              <div className="min-w-0">
                <div className="text-[12px] font-semibold text-fg">
                  {isZh
                    ? "网页抓取增强（Jina Reader & 登录墙保护）"
                    : "Web Reader Enhancement (Jina Reader & Login-Wall Guard)"}
                </div>
                <div className="text-[10.5px] text-fg-muted">
                  {isZh
                    ? "JS 渲染的原厂产品页自动提取 Markdown；淘宝/天猫/1688 自动跳过登录墙只读搜索富摘要"
                    : "Converts JS-rendered vendor pages to Markdown; skips Taobao/Tmall/1688 login walls"}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <button
                type="button"
                onClick={() => setJinaConfigOpen((v) => !v)}
                className="rounded-md border border-line bg-app/60 px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
              >
                {jinaConfigOpen
                  ? isZh
                    ? "收起 Key"
                    : "Hide Key"
                  : config.search.hasJinaApiKey || inherited?.jinaEnv
                    ? isZh
                      ? "已配 Jina Key"
                      : "Jina Key Set"
                    : isZh
                      ? "可选 Key"
                      : "Optional Key"}
              </button>
              <button
                type="button"
                role="switch"
                aria-label={isZh ? "启用 Jina Reader (r.jina.ai) 抓取兜底" : "Enable Jina Reader"}
                aria-checked={config.search.jinaReaderEnabled}
                onClick={() =>
                  setConfig({
                    ...config,
                    search: {
                      ...config.search,
                      jinaReaderEnabled: !config.search.jinaReaderEnabled,
                    },
                  })
                }
                className="inline-flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary"
              >
                <span
                  className={cn(
                    "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors",
                    config.search.jinaReaderEnabled
                      ? "border-success/40 bg-success/80"
                      : "border-line-strong bg-raised",
                  )}
                >
                  <span
                    className={cn(
                      "inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform",
                      config.search.jinaReaderEnabled ? "translate-x-4" : "translate-x-0.5",
                    )}
                  />
                </span>
              </button>
            </div>
          </div>

          {jinaConfigOpen && (
            <div className="mt-2.5 border-t border-line/60 pt-2.5">
              <div className="mb-1 flex items-center justify-between gap-2">
                <label className="text-[11px] font-medium text-fg-secondary">
                  {isZh ? "Jina API Key（可选，提升限额）" : "Jina API Key (Optional)"}
                </label>
                {config.search.hasJinaApiKey ? (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearJinaApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
                ) : inherited?.jinaEnv ? (
                  <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                    {isZh ? "已继承环境变量" : "Inherited env"}
                  </span>
                ) : null}
              </div>
              <input
                type="password"
                value={jinaKeyInput}
                onChange={(e) => setJinaKeyInput(e.target.value)}
                placeholder={
                  config.search.hasJinaApiKey
                    ? config.search.jinaApiKeyPreview
                    : isZh
                      ? "jina_...（留空即可免费使用基础额度）"
                      : "jina_... (optional, free tier works without key)"
                }
                className={inputCls}
              />
            </div>
          )}
        </div>

        {/* Interactive Live Search Playground / Verification Bar */}
        <div className="mt-3.5 rounded-lg border border-line/90 bg-panel/65 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
              <Search size={12} className="text-info" />
              <span>{isZh ? "实时试搜验证" : "Live Search Playground"}</span>
              {hasUnsavedSearchDraft && (
                <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                  {isZh ? "试搜时将自动保存当前改动" : "Unsaved changes auto-save on test"}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {SEARCH_QUICK_PRESETS.map((preset) => {
                const PresetIcon = preset.id === "datasheet" ? Cpu : Package;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={testing !== null}
                    onClick={() => {
                      setSearchTestQuery(preset.query);
                      void runTest("search", {
                        query: preset.query,
                        targetKey: `preset:${preset.id}`,
                      });
                    }}
                    className="btn-press inline-flex items-center gap-1 rounded-md border border-line-strong/75 bg-app/60 px-2 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:border-info/45 hover:bg-info/10 hover:text-fg disabled:opacity-50"
                  >
                    <PresetIcon size={11} className="text-info" />
                    {isZh ? preset.labelZh : preset.labelEn}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="text"
              aria-label={isZh ? "测试搜索关键词" : "Test search query"}
              value={searchTestQuery}
              onChange={(e) => setSearchTestQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && testing === null) {
                  e.preventDefault();
                  void runTest("search", { query: searchTestQuery, targetKey: "route" });
                }
              }}
              placeholder="TPS61023 datasheet pdf"
              className={inputCls}
            />
            <button
              type="button"
              onClick={() =>
                void runTest("search", { query: searchTestQuery, targetKey: "route" })
              }
              disabled={testing !== null}
              className="btn-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-info/35 bg-info/15 px-3 py-1.5 text-[11.5px] font-semibold text-info transition hover:bg-info/22 disabled:opacity-50"
            >
              {testing === "search" && testingSearchTarget === "route" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Play size={12} />
              )}
              {isZh ? "测试当前启用链路" : "Test Active Pipeline"}
            </button>
          </div>

          {testResults.search && (
            <div className="mt-2.5 space-y-2">
              {/* Top summary line */}
              <div
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]",
                  testResults.search.ok
                    ? "border-success/25 bg-success/12 text-success"
                    : "border-danger/25 bg-danger/12 text-danger",
                )}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {testResults.search.ok ? <Check size={13} /> : <AlertCircle size={13} />}
                  <span className="font-medium">{testResults.search.message}</span>
                  {testResults.search.providerUsed && (
                    <span className="rounded bg-app/50 px-1.5 py-0.5 font-mono text-[10.5px] text-fg">
                      {testResults.search.providerUsed}
                    </span>
                  )}
                  {typeof testResults.search.elapsedMs === "number" && (
                    <span className="font-mono text-[10.5px] opacity-85">
                      {testResults.search.elapsedMs}ms
                    </span>
                  )}
                </div>

                {testResults.search.tried && testResults.search.tried.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 text-[10px]">
                    <span className="text-fg-muted">{isZh ? "链路:" : "Tried:"}</span>
                    {testResults.search.tried.map((entry, idx) => {
                      const statusCls =
                        entry.status === "ok"
                          ? "border-success/30 bg-success/10 text-success"
                          : entry.status === "error"
                            ? "border-danger/30 bg-danger/10 text-danger"
                            : "border-line/80 bg-app/50 text-fg-secondary";
                      const shortReason = entry.reason
                        ? entry.reason.length > 48
                          ? `${entry.reason.slice(0, 48)}…`
                          : entry.reason
                        : "";
                      return (
                        <span
                          key={`${entry.provider}-${idx}`}
                          title={entry.reason || entry.status || entry.provider}
                          className={cn(
                            "rounded border px-1.5 py-px font-mono",
                            statusCls,
                          )}
                        >
                          {entry.provider}
                          {entry.status === "ok" && typeof entry.count === "number"
                            ? ` (${entry.count})`
                            : entry.status === "empty"
                              ? " (0)"
                              : shortReason
                                ? `: ${shortReason}`
                                : ""}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Grounded / Synthesized Summary Callout */}
              {testResults.search.synthesizedSummary && (
                <div className="rounded-lg border border-info/25 bg-info/8 p-2.5">
                  <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-info">
                    <Sparkles size={12} />
                    <span>{isZh ? "服务端富摘要 / Grounded Summary" : "Grounded Summary"}</span>
                  </div>
                  <div className="max-h-36 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-relaxed text-fg-secondary">
                    {testResults.search.synthesizedSummary}
                  </div>
                </div>
              )}

              {/* Sample Results Cards */}
              {testResults.search.sampleResults && testResults.search.sampleResults.length > 0 && (
                <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                  {testResults.search.sampleResults.slice(0, 3).map((item, idx) => {
                    const host = extractHost(item.url);
                    return (
                      <a
                        key={`${item.url}-${idx}`}
                        href={item.url || "#"}
                        target="_blank"
                        rel="noreferrer"
                        className="block rounded-lg border border-line/80 bg-app/55 p-2 transition hover:border-line-strong hover:bg-raised/60"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <span className="line-clamp-1 text-[12px] font-medium text-fg">
                            {item.title || item.url}
                          </span>
                          <ExternalLink size={11} className="mt-0.5 shrink-0 text-fg-subtle" />
                        </div>
                        {(host || item.source) && (
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                            {host && (
                              <span className="rounded bg-panel px-1.5 py-px font-mono text-fg-muted">
                                {host}
                              </span>
                            )}
                            {item.source && (
                              <span className="rounded border border-info/25 bg-info/10 px-1.5 py-px font-mono text-info">
                                {item.source}
                              </span>
                            )}
                          </div>
                        )}
                        {item.snippet && (
                          <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-fg-muted">
                            {item.snippet}
                          </p>
                        )}
                      </a>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* 2. DOCUMENT OCR CARD */}
      <section className="rounded-xl border border-line bg-app/50 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-warning/15 text-warning">
              <FileScan size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "数据手册 OCR" : "Datasheet OCR"}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={config.ocr.enabled}
                    onChange={(e) =>
                      setConfig({ ...config, ocr: { ...config.ocr, enabled: e.target.checked } })
                    }
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  {isZh ? "启用" : "Enabled"}
                </label>
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "按页把扫描版/复杂表格芯片 PDF 转成干净 Markdown 并本地缓存，让纯文本模型（DS/GLM）也能精准读手册"
                  : "Extracts scanned/table-heavy datasheet pages into cached Markdown for text-only or multimodal agents"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("ocr")}
            disabled={testing !== null}
            className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {testing === "ocr" ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
            {isZh ? "测试连接" : "Test"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>{isZh ? "OCR 引擎" : "OCR Provider"}</label>
            <SelectDropdown
              value={config.ocr.provider}
              onChange={(v) => {
                const nextProv = v as "mistral" | "zhipu" | "openai_compat" | "vision_fallback";
                const preset = OCR_PROVIDER_PRESETS.find((p) => p.id === nextProv);
                setConfig({
                  ...config,
                  ocr: {
                    ...config.ocr,
                    provider: nextProv,
                    modelId: preset?.defaultModel || config.ocr.modelId,
                    baseUrl: preset?.defaultBaseUrl ?? config.ocr.baseUrl,
                  },
                });
                setPickerOpen(null);
              }}
              options={OCR_PROVIDER_PRESETS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          <div ref={ocrComboRef} className="relative">
            <label className={labelCls}>{isZh ? "OCR 模型 ID" : "OCR Model ID"}</label>
            <div className="flex items-center gap-1.5">
              <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
                <input
                  type="text"
                  value={config.ocr.modelId}
                  onChange={(e) =>
                    setConfig({ ...config, ocr: { ...config.ocr, modelId: e.target.value } })
                  }
                  placeholder="mistral-ocr-4-1"
                  className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
                />
                <button
                  type="button"
                  aria-label={isZh ? "选择 OCR 模型" : "Select OCR model"}
                  aria-expanded={pickerOpen === "ocr"}
                  onClick={() => setPickerOpen((cur) => (cur === "ocr" ? null : "ocr"))}
                  className={cn(
                    "flex shrink-0 items-center justify-center border-l border-line/70 px-2.5 text-fg-muted transition hover:bg-raised hover:text-fg",
                    pickerOpen === "ocr" && "bg-raised text-fg",
                  )}
                >
                  <ChevronDown
                    size={14}
                    className={cn("transition-transform duration-150", pickerOpen === "ocr" && "rotate-180 text-accent")}
                  />
                </button>
              </div>
              <button
                type="button"
                onClick={() => void fetchRemoteModels("ocr")}
                disabled={fetchingModels !== null}
                title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
                className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
              >
                {fetchingModels === "ocr" ? (
                  <Loader2 size={12} className="animate-spin" />
                ) : (
                  <Download size={12} />
                )}
                {isZh ? "获取模型" : "Fetch"}
              </button>
            </div>

            {pickerOpen === "ocr" && (
              <div className="panel-pop glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-line-strong/80 p-2 shadow-lg">
                <div className="mb-1.5 flex items-center gap-1.5">
                  <input
                    type="text"
                    value={modelFilter.ocr}
                    onChange={(e) => setModelFilter((prev) => ({ ...prev, ocr: e.target.value }))}
                    placeholder={isZh ? "筛选模型 ID（如 ocr / glm）..." : "Filter model IDs..."}
                    className="w-full rounded-lg border border-line bg-app/60 px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setPickerOpen(null)}
                    className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
                  >
                    <X size={13} />
                  </button>
                </div>

                <div className="max-h-52 space-y-2 overflow-y-auto pr-0.5">
                  {/* Built-in presets */}
                  {(() => {
                    const q = modelFilter.ocr.trim().toLowerCase();
                    const presets = OCR_MODEL_PRESETS.filter((id) =>
                      !q ? true : id.toLowerCase().includes(q),
                    );
                    const remote = (fetchedModels.ocr ?? []).filter(
                      (m) =>
                        !OCR_MODEL_PRESETS.includes(m.id) &&
                        (!q ? true : m.id.toLowerCase().includes(q)),
                    );
                    const recommendedId = OCR_PROVIDER_PRESETS.find(
                      (p) => p.id === config.ocr.provider,
                    )?.defaultModel;
                    return (
                      <>
                        {presets.length > 0 && (
                          <div>
                            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                              {isZh ? "常用 OCR 预设" : "Presets"}
                            </div>
                            <div className="space-y-0.5">
                              {presets.map((id) => {
                                const selected = config.ocr.modelId === id;
                                const isRec = recommendedId === id;
                                return (
                                  <button
                                    key={id}
                                    type="button"
                                    onClick={() => {
                                      setConfig({ ...config, ocr: { ...config.ocr, modelId: id } });
                                      setPickerOpen(null);
                                    }}
                                    className={cn(
                                      "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[12px] transition hover:bg-raised",
                                      selected ? "bg-accent/14 text-accent" : "text-fg",
                                    )}
                                  >
                                    <span className="truncate">{id}</span>
                                    <span className="flex shrink-0 items-center gap-1.5">
                                      {isRec && (
                                        <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-px font-sans text-[10px] text-warning">
                                          {isZh ? "推荐" : "Rec"}
                                        </span>
                                      )}
                                      {selected && <Check size={13} className="text-success" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {remote.length > 0 && (
                          <div>
                            <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                              {isZh
                                ? `接口返回模型（${remote.length}）`
                                : `Remote Models (${remote.length})`}
                            </div>
                            <div className="space-y-0.5">
                              {remote.slice(0, 60).map((m) => {
                                const selected = config.ocr.modelId === m.id;
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    onClick={() => {
                                      setConfig({
                                        ...config,
                                        ocr: { ...config.ocr, modelId: m.id },
                                      });
                                      setPickerOpen(null);
                                    }}
                                    className={cn(
                                      "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[11.5px] transition hover:bg-raised",
                                      selected ? "bg-accent/14 text-accent" : "text-fg-secondary",
                                    )}
                                  >
                                    <span className="truncate">{m.id}</span>
                                    <span className="flex shrink-0 items-center gap-1.5">
                                      {m.ocr && (
                                        <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-px font-sans text-[10px] text-warning">
                                          OCR
                                        </span>
                                      )}
                                      {selected && <Check size={13} className="text-success" />}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {(fetchedModels.ocr?.length ?? 0) === 0 && (
                          <button
                            type="button"
                            onClick={() => void fetchRemoteModels("ocr")}
                            disabled={fetchingModels !== null}
                            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong/80 px-2.5 py-1.5 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
                          >
                            {fetchingModels === "ocr" ? (
                              <Loader2 size={12} className="animate-spin" />
                            ) : (
                              <Download size={12} />
                            )}
                            {isZh ? "从当前接口拉取全部可用模型" : "Fetch all models from API"}
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>
            )}
          </div>

          <div>
            <label className={labelCls}>Base URL</label>
            <input
              type="url"
              value={config.ocr.baseUrl}
              onChange={(e) =>
                setConfig({ ...config, ocr: { ...config.ocr, baseUrl: e.target.value } })
              }
              placeholder="https://api.mistral.ai/v1"
              className={inputCls}
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="text-[11.5px] font-medium text-fg-secondary">
                {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
              </label>
              {config.ocr.hasApiKey ? (
                <button
                  type="button"
                  onClick={() => void saveConfig({ clearOcrKey: true })}
                  className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              ) : config.ocr.provider === "mistral" && inherited?.mistralKey ? (
                <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                  {isZh ? "已复用 Mistral 密钥" : "Reusing Mistral key"}
                </span>
              ) : config.ocr.provider === "zhipu" && inherited?.zhipuKey ? (
                <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                  {isZh ? "已复用智谱密钥" : "Reusing Zhipu key"}
                </span>
              ) : null}
            </div>
            <input
              type="password"
              value={ocrKeyInput}
              onChange={(e) => setOcrKeyInput(e.target.value)}
              placeholder={
                config.ocr.hasApiKey
                  ? config.ocr.apiKeyPreview
                  : isZh
                    ? "留空则自动复用模型页的对应提供商密钥"
                    : "Leave blank to reuse provider key"
              }
              className={inputCls}
            />
          </div>

          <div className="sm:col-span-2">
            <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-fg-secondary">
              <input
                type="checkbox"
                checked={config.ocr.autoFallbackScanned}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    ocr: { ...config.ocr, autoFallbackScanned: e.target.checked },
                  })
                }
                className="h-3.5 w-3.5 accent-accent"
              />
              {isZh
                ? "检测到扫描版 / 无文本层 PDF 时，在 fetch_datasheet 中提示并优先建议按页调用 OCR"
                : "Recommend page-level OCR automatically when a scanned / textless datasheet PDF is detected"}
            </label>
          </div>
        </div>

        {testResults.ocr && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              testResults.ocr.ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
            )}
          >
            {testResults.ocr.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            <span>{testResults.ocr.message}</span>
          </div>
        )}
      </section>

      {/* 3. VISION MODEL CARD */}
      <section className="rounded-xl border border-line bg-app/50 p-4">
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
              <Eye size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "专用视觉模型（看原理图 / 电路图）" : "Dedicated Vision Model"}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={config.vision.enabled}
                    onChange={(e) =>
                      setConfig({ ...config, vision: { ...config.vision, enabled: e.target.checked } })
                    }
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  {isZh ? "启用" : "Enabled"}
                </label>
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "供纯文本主力模型（如 DeepSeek / GLM）通过 eda_analyze_image 委托看原理图渲染图或手册典型电路图"
                  : "Allows text-only agents (e.g. DeepSeek / GLM) to inspect schematic renders or datasheet figures via eda_analyze_image"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("vision")}
            disabled={testing !== null}
            className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {testing === "vision" ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
            {isZh ? "测试连接" : "Test"}
          </button>
        </div>

        <div className="space-y-3">
          {/* Reuse Agent Models configured picker with Vision / PDF badges */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="text-[11.5px] font-medium text-fg-secondary">
                {isZh ? "选择已配置模型（自动标出视觉 / 原生 PDF）" : "Select Configured Model (Vision / PDF tagged)"}
              </label>
              <button
                type="button"
                onClick={() => void loadConfiguredModels()}
                disabled={modelsLoading}
                className="inline-flex items-center gap-1 text-[11px] text-fg-muted transition hover:text-fg disabled:opacity-50"
              >
                <RefreshCw size={11} className={cn(modelsLoading && "animate-spin")} />
                {isZh ? "刷新模型列表" : "Refresh"}
              </button>
            </div>
            <ModelPicker
              models={configuredModels}
              current={matchedVisionModel}
              thinkingLevels={[]}
              placement="auto"
              fullWidth
              prioritizeVision
              emptyLabel={isZh ? "— 从已配置模型中选择视觉模型 —" : "— Select a configured vision model —"}
              emptyMessage={
                isZh
                  ? "暂无已配置模型，请先在「模型」页添加提供商，或展开下方自定义接口"
                  : "No configured models — add a provider in Models or use custom override below"
              }
              onPick={(m) => {
                setConfig({
                  ...config,
                  vision: {
                    ...config.vision,
                    provider: m.provider ?? config.vision.provider,
                    modelId: m.id,
                    baseUrl: "",
                  },
                });
              }}
            />

            {/* Selected model capability summary */}
            {matchedVisionModel && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-mono text-fg-muted">
                  {config.vision.provider}/{config.vision.modelId}
                </span>
                {(matchedVisionModel.supportsVision || matchedVisionModel.input?.includes("image")) && (
                  <span className="rounded border border-accent/25 bg-accent/12 px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                    {isZh ? "支持视觉" : "Vision"}
                  </span>
                )}
                {(matchedVisionModel.supportsPdf || matchedVisionModel.input?.includes("pdf")) && (
                  <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-0.5 text-[10.5px] font-medium text-warning">
                    {isZh ? "支持原生 PDF" : "Native PDF"}
                  </span>
                )}
                {matchedVisionModel.input &&
                  !matchedVisionModel.supportsVision &&
                  !matchedVisionModel.input.includes("image") && (
                    <span className="rounded border border-danger/25 bg-danger/10 px-1.5 py-0.5 text-[10.5px] text-danger">
                      {isZh ? "注意：该模型标注为纯文本，可能不支持图片输入" : "Warning: text-only model"}
                    </span>
                  )}
                {!config.vision.hasApiKey && inherited?.visionProviderKey && (
                  <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                    {isZh ? `已复用 ${config.vision.provider} 密钥` : `Reusing ${config.vision.provider} key`}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Collapsible custom endpoint / API key override */}
          <div className="rounded-lg border border-line bg-panel/40">
            <button
              type="button"
              onClick={() => setVisionAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-left text-[11.5px] font-medium text-fg-secondary transition hover:text-fg"
            >
              <span>
                {isZh
                  ? "高级：自定义提供商 / Base URL / API Key 覆盖或远程获取模型"
                  : "Advanced: Custom Provider / Base URL / API Key override"}
              </span>
              <ChevronDown
                size={13}
                className={cn("transition-transform", visionAdvancedOpen && "rotate-180")}
              />
            </button>

            {visionAdvancedOpen && (
              <div className="grid grid-cols-1 gap-3 border-t border-line p-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>{isZh ? "视觉模型提供商" : "Vision Provider"}</label>
                  <SelectDropdown
                    value={config.vision.provider}
                    onChange={(nextProv) => {
                      const preset = VISION_PROVIDER_PRESETS.find((p) => p.id === nextProv);
                      setConfig({
                        ...config,
                        vision: {
                          ...config.vision,
                          provider: nextProv,
                          modelId: preset?.defaultModel || config.vision.modelId,
                          baseUrl: preset?.defaultBaseUrl ?? config.vision.baseUrl,
                        },
                      });
                    }}
                    options={[
                      ...VISION_PROVIDER_PRESETS.map((p) => ({ value: p.id, label: p.label })),
                      ...(!VISION_PROVIDER_PRESETS.some((p) => p.id === config.vision.provider) &&
                      config.vision.provider
                        ? [{ value: config.vision.provider, label: config.vision.provider }]
                        : []),
                    ]}
                    buttonClassName="rounded-lg"
                  />
                </div>

                <div>
                  <label className={labelCls}>{isZh ? "模型 ID" : "Model ID"}</label>
                  <div className="flex items-center gap-1.5">
                    <input
                      type="text"
                      value={config.vision.modelId}
                      onChange={(e) =>
                        setConfig({ ...config, vision: { ...config.vision, modelId: e.target.value } })
                      }
                      placeholder="mistral-large-4"
                      className={inputCls}
                    />
                    <button
                      type="button"
                      onClick={() => void fetchRemoteModels("vision")}
                      disabled={fetchingModels !== null}
                      title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
                      className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                    >
                      {fetchingModels === "vision" ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Download size={12} />
                      )}
                      {isZh ? "获取模型" : "Fetch"}
                    </button>
                  </div>
                </div>

                {pickerOpen === "vision" && (fetchedModels.vision?.length ?? 0) > 0 && (
                  <div className="rounded-lg border border-line-strong/80 bg-panel p-2 sm:col-span-2">
                    <div className="mb-1.5 flex items-center gap-2">
                      <input
                        type="text"
                        value={modelFilter.vision}
                        onChange={(e) => setModelFilter((prev) => ({ ...prev, vision: e.target.value }))}
                        placeholder={isZh ? "筛选模型 ID（如 large-4 / vl / pixtral）..." : "Filter model IDs..."}
                        className="w-full rounded-md border border-line bg-app/50 px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setPickerOpen(null)}
                        className="rounded p-1 text-fg-muted hover:bg-raised hover:text-fg"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="max-h-40 space-y-0.5 overflow-y-auto pr-1">
                      {(fetchedModels.vision ?? [])
                        .filter((m) =>
                          !modelFilter.vision.trim()
                            ? true
                            : m.id.toLowerCase().includes(modelFilter.vision.trim().toLowerCase()),
                        )
                        .slice(0, 60)
                        .map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setConfig({ ...config, vision: { ...config.vision, modelId: m.id } });
                              setPickerOpen(null);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1 text-left font-mono text-[11.5px] transition hover:bg-raised",
                              config.vision.modelId === m.id ? "bg-accent/15 text-accent" : "text-fg-secondary",
                            )}
                          >
                            <span className="truncate">{m.id}</span>
                            {m.vision && !m.ocr && (
                              <span className="ml-2 shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-sans text-[10px] text-accent">
                                {isZh ? "视觉" : "Vision"}
                              </span>
                            )}
                          </button>
                        ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className={labelCls}>Base URL（OpenAI 兼容，留空按提供商自动推断）</label>
                  <input
                    type="url"
                    value={config.vision.baseUrl}
                    onChange={(e) =>
                      setConfig({ ...config, vision: { ...config.vision, baseUrl: e.target.value } })
                    }
                    placeholder="https://api.mistral.ai/v1"
                    className={inputCls}
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-[11.5px] font-medium text-fg-secondary">
                      {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
                    </label>
                    {config.vision.hasApiKey ? (
                      <button
                        type="button"
                        onClick={() => void saveConfig({ clearVisionKey: true })}
                        className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                      >
                        <Trash2 size={11} />
                        {isZh ? "清除" : "Clear"}
                      </button>
                    ) : inherited?.visionProviderKey ? (
                      <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                        {isZh ? `已复用 ${config.vision.provider} 密钥` : `Reusing ${config.vision.provider} key`}
                      </span>
                    ) : null}
                  </div>
                  <input
                    type="password"
                    value={visionKeyInput}
                    onChange={(e) => setVisionKeyInput(e.target.value)}
                    placeholder={
                      config.vision.hasApiKey
                        ? config.vision.apiKeyPreview
                        : isZh
                          ? `留空则自动复用 ${config.vision.provider} 密钥`
                          : `Leave blank to reuse ${config.vision.provider} key`
                    }
                    className={inputCls}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {testResults.vision && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              testResults.vision.ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
            )}
          >
            {testResults.vision.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            <span>{testResults.vision.message}</span>
          </div>
        )}
      </section>

      {configPath && (
        <div className="text-[11px] text-fg-faint">
          {isZh ? "配置文件：" : "Config file: "}
          <code className="font-mono text-fg-subtle">{configPath}</code>
        </div>
      )}
    </div>
  );
}
