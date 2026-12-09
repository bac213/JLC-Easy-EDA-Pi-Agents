"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  Download,
  Eye,
  FileScan,
  Globe,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  AlertCircle,
  X,
} from "lucide-react";
import type { PiModel } from "@/lib/control/types";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import { ModelPicker } from "./ModelPicker";
import { SelectDropdown } from "./SelectDropdown";
import { cn } from "@/lib/utils";

interface ToolsConfigView {
  search: {
    provider: string;
    searxngUrl: string;
    hasTavilyApiKey: boolean;
    tavilyApiKeyPreview: string;
    hasDeepseekApiKey: boolean;
    deepseekApiKeyPreview: string;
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
  tavilyEnv: boolean;
  searxngEnv: boolean;
  deepseekKey: boolean;
  mistralKey: boolean;
  zhipuKey?: boolean;
  visionProviderKey: boolean;
}

interface TestResult {
  ok: boolean;
  elapsedMs?: number;
  message: string;
}

interface RemoteModelOption {
  id: string;
  vision?: boolean;
  ocr?: boolean;
}

const SEARCH_PROVIDERS: ReadonlyArray<{ id: string; zh: string; en: string }> = [
  { id: "auto", zh: "自动路由（推荐：DeepSeek → Tavily → SearXNG → 免费引擎）", en: "Auto (DeepSeek -> Tavily -> SearXNG -> Free)" },
  { id: "deepseek", zh: "DeepSeek Search", en: "DeepSeek Search" },
  { id: "tavily", zh: "Tavily API", en: "Tavily API" },
  { id: "searxng", zh: "自建 SearXNG", en: "Self-hosted SearXNG" },
  { id: "bing", zh: "Bing（免费免 Key）", en: "Bing (Free)" },
  { id: "duckduckgo", zh: "DuckDuckGo（免费免 Key）", en: "DuckDuckGo (Free)" },
  { id: "sogou", zh: "搜狗（免费免 Key）", en: "Sogou (Free)" },
  { id: "baidu", zh: "百度（免费免 Key）", en: "Baidu (Free)" },
];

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
  const [tavilyInput, setTavilyInput] = useState("");
  const [deepseekSearchInput, setDeepseekSearchInput] = useState("");
  const [visionKeyInput, setVisionKeyInput] = useState("");
  const [ocrKeyInput, setOcrKeyInput] = useState("");

  // Test states
  const [testing, setTesting] = useState<"search" | "vision" | "ocr" | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<"search" | "vision" | "ocr", TestResult>>>({});

  // Remote model fetching states
  const [fetchingModels, setFetchingModels] = useState<"ocr" | "vision" | null>(null);
  const [fetchedModels, setFetchedModels] = useState<Partial<Record<"ocr" | "vision", RemoteModelOption[]>>>({});
  const [modelFilter, setModelFilter] = useState<Record<"ocr" | "vision", string>>({ ocr: "", vision: "" });
  const [pickerOpen, setPickerOpen] = useState<"ocr" | "vision" | null>(null);
  const ocrComboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pickerOpen !== "ocr") return;
    const onDown = (e: MouseEvent) => {
      if (!ocrComboRef.current?.contains(e.target as Node)) {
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
      setConfig(payload.config);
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

  const buildUpdatePayload = (
    patch?: Partial<{
      clearTavilyApiKey: boolean;
      clearDeepseekApiKey: boolean;
      clearVisionKey: boolean;
      clearOcrKey: boolean;
    }>,
  ) => {
    if (!config) return null;
    return {
      activePresetId,
      search: {
        provider: config.search.provider,
        searxngUrl: config.search.searxngUrl,
        ...(tavilyInput.trim() ? { tavilyApiKey: tavilyInput.trim() } : {}),
        ...(patch?.clearTavilyApiKey ? { clearTavilyApiKey: true } : {}),
        ...(deepseekSearchInput.trim() ? { deepseekApiKey: deepseekSearchInput.trim() } : {}),
        ...(patch?.clearDeepseekApiKey ? { clearDeepseekApiKey: true } : {}),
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
    if (payload.config) setConfig(payload.config);
    if (payload.inherited) setInherited(payload.inherited);
    if (payload.presets) setPresets(payload.presets);
    if ("activePresetId" in payload) setActivePresetId(payload.activePresetId ?? null);
    setTavilyInput("");
    setDeepseekSearchInput("");
    setVisionKeyInput("");
    setOcrKeyInput("");
  };

  const saveConfig = async (
    patch?: Partial<{
      clearTavilyApiKey: boolean;
      clearDeepseekApiKey: boolean;
      clearVisionKey: boolean;
      clearOcrKey: boolean;
    }>,
  ) => {
    const body = buildUpdatePayload(patch);
    if (!body) return;
    setSaving(true);
    try {
      const res = await fetch("/api/settings/tools", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        applyServerView(await res.json());
        onFeedback?.(isZh ? "已保存搜索 / 视觉 / OCR 配置（立即生效）" : "Saved Search / Vision / OCR config");
      }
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

  const fetchRemoteModels = async (target: "ocr" | "vision") => {
    if (!config) return;
    setFetchingModels(target);
    try {
      const provider =
        target === "ocr"
          ? config.ocr.provider === "vision_fallback"
            ? config.vision.provider
            : config.ocr.provider === "zhipu"
              ? "zai"
              : config.ocr.provider
          : config.vision.provider;
      const baseUrl = target === "ocr" ? config.ocr.baseUrl : config.vision.baseUrl;
      const apiKey = target === "ocr" ? ocrKeyInput.trim() : visionKeyInput.trim();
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
        setTestResults((prev) => ({
          ...prev,
          [target]: {
            ok: true,
            elapsedMs: data.elapsedMs,
            message: isZh
              ? `已获取 ${data.models!.length} 个可用模型（${data.elapsedMs ?? 0}ms），点击下方即可填入`
              : `Fetched ${data.models!.length} models (${data.elapsedMs ?? 0}ms)`,
          },
        }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [target]: {
            ok: false,
            elapsedMs: data.elapsedMs,
            message: data.error || (isZh ? "获取模型列表失败" : "Failed to fetch models"),
          },
        }));
      }
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [target]: { ok: false, message: e instanceof Error ? e.message : String(e) },
      }));
    } finally {
      setFetchingModels(null);
    }
  };

  const runTest = async (kind: "search" | "vision" | "ocr") => {
    setTesting(kind);
    try {
      const action =
        kind === "search" ? "test_search" : kind === "vision" ? "test_vision" : "test_ocr";
      const res = await fetch("/api/settings/tools", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const raw = (await res.json()) as {
        data?: {
          ok?: boolean;
          elapsedMs?: number;
          providerUsed?: string;
          count?: number;
          model?: string;
          detail?: string;
          error?: string;
        };
        ok?: boolean;
        elapsedMs?: number;
        providerUsed?: string;
        count?: number;
        model?: string;
        detail?: string;
        error?: string;
      };
      const data = raw.data ?? raw;
      if (data.ok) {
        const msg =
          kind === "search"
            ? isZh
              ? `连通正常 · 命中 ${data.count ?? 0} 条（来源: ${data.providerUsed || "auto"}，${data.elapsedMs ?? 0}ms）`
              : `OK · ${data.count ?? 0} hits (${data.providerUsed || "auto"}, ${data.elapsedMs ?? 0}ms)`
            : isZh
              ? `连通正常 · ${data.detail || data.model || "OK"}（${data.elapsedMs ?? 0}ms）`
              : `OK · ${data.detail || data.model || "OK"} (${data.elapsedMs ?? 0}ms)`;
        setTestResults((prev) => ({ ...prev, [kind]: { ok: true, elapsedMs: data.elapsedMs, message: msg } }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [kind]: {
            ok: false,
            elapsedMs: data.elapsedMs,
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
        onSave={() => saveConfig()}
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
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-info/15 text-info">
              <Globe size={15} />
            </span>
            <div>
              <div className="text-[13px] font-semibold text-fg">
                {isZh ? "网络搜索 (web_search)" : "Web Search (web_search)"}
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "未填付费 Key 时也会自动走免费多引擎（Bing / 搜狗 / DuckDuckGo / 百度）兜底"
                  : "Automatically falls back to free engines (Bing / Sogou / DuckDuckGo / Baidu) when no API key is set"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("search")}
            disabled={testing !== null}
            className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {testing === "search" ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
            {isZh ? "测试搜索" : "Test"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>{isZh ? "优先搜索引擎" : "Preferred Engine"}</label>
            <SelectDropdown
              value={config.search.provider}
              onChange={(v) =>
                setConfig({ ...config, search: { ...config.search, provider: v } })
              }
              options={SEARCH_PROVIDERS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between">
              <label className="text-[11.5px] font-medium text-fg-secondary">Tavily API Key</label>
              {config.search.hasTavilyApiKey ? (
                <button
                  type="button"
                  onClick={() => void saveConfig({ clearTavilyApiKey: true })}
                  className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              ) : inherited?.tavilyEnv ? (
                <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                  {isZh ? "已继承环境变量" : "Inherited env"}
                </span>
              ) : null}
            </div>
            <input
              type="password"
              value={tavilyInput}
              onChange={(e) => setTavilyInput(e.target.value)}
              placeholder={
                config.search.hasTavilyApiKey
                  ? config.search.tavilyApiKeyPreview
                  : "tvly-..."
              }
              className={inputCls}
            />
          </div>

          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="truncate text-[11.5px] font-medium text-fg-secondary">
                {isZh ? "DeepSeek Search Key" : "DeepSeek Search Key"}
              </label>
              {config.search.hasDeepseekApiKey ? (
                <button
                  type="button"
                  onClick={() => void saveConfig({ clearDeepseekApiKey: true })}
                  className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              ) : inherited?.deepseekKey ? (
                <span className="shrink-0 whitespace-nowrap rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                  {isZh ? "已复用 DeepSeek 密钥" : "Reusing DeepSeek key"}
                </span>
              ) : null}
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

          <div className="sm:col-span-2">
            <label className={labelCls}>
              {isZh ? "SearXNG 实例地址（可选）" : "SearXNG Base URL (Optional)"}
            </label>
            <input
              type="url"
              value={config.search.searxngUrl}
              onChange={(e) =>
                setConfig({ ...config, search: { ...config.search, searxngUrl: e.target.value } })
              }
              placeholder="http://127.0.0.1:8080"
              className={inputCls}
            />
          </div>
        </div>

        {testResults.search && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              testResults.search.ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
            )}
          >
            {testResults.search.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            <span>{testResults.search.message}</span>
          </div>
        )}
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
