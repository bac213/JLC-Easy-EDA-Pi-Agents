"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Cpu,
  Database,
  Download,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import type { PiModel } from "@/lib/control/types";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import { ModelPicker } from "./ModelPicker";
import { SelectDropdown } from "./SelectDropdown";
import { cn } from "@/lib/utils";

type EmbeddingProvider = "disabled" | "local-onnx" | "openai-compatible";
type RerankerProvider = "disabled" | "local-onnx" | "rerank-api";
type OnnxDevice = "auto" | "webgpu" | "dml" | "cpu" | "cuda" | "coreml";
type TrustLevel = "candidate" | "verified";
type MemoryTarget = "embedding" | "reranker" | "summarizer";

interface MemoryConfigView {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: TrustLevel;
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  activeSpaceId: string;
  embedding: {
    provider: EmbeddingProvider;
    apiProvider: string;
    modelId: string;
    baseUrl: string;
    dimensions: number;
    queryPrefix: string;
    docPrefix: string;
    hfEndpoint: string;
    quantization: "fp16" | "int8";
    device: OnnxDevice;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
  reranker: {
    provider: RerankerProvider;
    apiProvider: string;
    modelId: string;
    baseUrl: string;
    hfEndpoint: string;
    topK: number;
    device: OnnxDevice;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
  summarizer: {
    enabled: boolean;
    provider: string;
    modelId: string;
    baseUrl: string;
    hasApiKey: boolean;
    apiKeyPreview: string;
  };
}

interface InheritedInfo {
  providers: Record<string, boolean>;
  providerBaseUrls?: Record<string, string>;
  embeddingProvider?: string | null;
  embeddingProviderKey?: boolean;
  rerankerProvider?: string | null;
  rerankerProviderKey?: boolean;
  summarizerProvider?: string;
  summarizerProviderKey?: boolean;
  siliconflowKey?: boolean;
  openaiKey?: boolean;
  openrouterKey?: boolean;
  deepseekKey?: boolean;
  zaiKey?: boolean;
  mistralKey?: boolean;
  jinaKey?: boolean;
  cohereKey?: boolean;
}

interface RemoteModelOption {
  id: string;
  embedding?: boolean;
  reranker?: boolean;
  chat?: boolean;
  recommended?: boolean;
}

interface EntityMissingBreakdown {
  part: number;
  module: number;
  lesson: number;
  part_series: number;
  total: number;
}

interface MemorySpaceInfo {
  space_id: string;
  provider: string;
  model_id: string;
  dim: number;
  quant: string;
  vectors: number;
  part_vectors?: number;
  series_vectors?: number;
  module_vectors?: number;
  lesson_vectors?: number;
  entity_vectors?: number;
  blob_bytes?: number;
  missing?: EntityMissingBreakdown;
  last_used_at: number;
  created_at: number;
}

interface UnifiedReindexBreakdownItem {
  total: number;
  done: number;
  embedded: number;
  skipped: number;
}

interface UnifiedReindexJobView {
  status: "idle" | "running" | "done" | "error";
  phase?: "idle" | "parts" | "modules" | "lessons" | "series" | "done";
  spaceId?: string;
  total: number;
  done: number;
  embedded: number;
  skipped: number;
  breakdown?: {
    part?: UnifiedReindexBreakdownItem;
    module?: UnifiedReindexBreakdownItem;
    lesson?: UnifiedReindexBreakdownItem;
    part_series?: UnifiedReindexBreakdownItem;
  };
  seriesNote?: string;
  startedAt?: number;
  finishedAt?: number;
  elapsedMs?: number;
  error?: string;
}

interface MemoryStatsView {
  memoryDir?: string;
  coreDbPath?: string;
  vectorDbPath?: string;
  dbBytes?: number;
  coreDbBytes?: number;
  vectorDbBytes?: number;
  totalBytes?: number;
  totalParts?: number;
  totalPrivateParts?: number;
  totalCatalogParts?: number;
  totalSeries?: number;
  totalModules?: number;
  totalLessons?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  spaces?: MemorySpaceInfo[];
  activeSpaceId?: string;
  configuredSpaceId?: string;
  missingVectorsForActiveSpace?: number;
  missingByEntityForActiveSpace?: EntityMissingBreakdown;
  seriesRefsCount?: number;
  catalogDbPath?: string;
  catalogDbBytes?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  missingCatalogSeriesForActiveSpace?: number;
  unifiedReindexJob?: UnifiedReindexJobView;
  catalogReindexJob?: UnifiedReindexJobView;
}

interface LocalModelsCached {
  embedding: boolean;
  reranker: boolean;
  cacheDir: string;
}

interface TestResult {
  ok: boolean;
  warning?: boolean;
  message: string;
}

interface MergePackageResult {
  ok: boolean;
  filename?: string;
  insertedParts?: number;
  updatedParts?: number;
  skippedParts?: number;
  mergedPrivateParts?: number;
  mergedFacts?: number;
  mergedModules?: number;
  mergedLessons?: number;
  mergedSeries?: number;
  mergedVectors?: number;
  error?: string;
}

interface ExportPrivateResult {
  ok: boolean;
  path?: string;
  filename?: string;
  bytes?: number;
  counts?: {
    parts?: number;
    attrs?: number;
    facts?: number;
    modules?: number;
    lessons?: number;
  };
  data_base64?: string;
  error?: string;
}

interface ServicePreset {
  id: string;
  zh: string;
  en: string;
  authProvider: string | null;
  defaultBaseUrl: string;
  defaultModel: string;
  defaultDim?: number;
  modelPresets: readonly string[];
}

const EMBEDDING_PROVIDER_OPTIONS: ReadonlyArray<{ id: EmbeddingProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（Lite · 仅随包种子向量 + FTS5 检索）", en: "Disabled (Lite · seed vectors + FTS5)" },
  { id: "local-onnx", zh: "本地 ONNX（离线可用）", en: "Local ONNX (offline)" },
  { id: "openai-compatible", zh: "外部 OpenAI 兼容 API（云端 / vLLM / Ollama）", en: "External OpenAI-compatible API (cloud / vLLM / Ollama)" },
];

const RERANKER_PROVIDER_OPTIONS: ReadonlyArray<{ id: RerankerProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（按融合得分排序）", en: "Disabled (fusion score only)" },
  { id: "local-onnx", zh: "本地 ONNX 精排", en: "Local ONNX reranker" },
  { id: "rerank-api", zh: "外部 Rerank API（云端 / vLLM）", en: "External Rerank API (cloud / vLLM)" },
];

const ONNX_DEVICE_OPTIONS: ReadonlyArray<{ id: OnnxDevice; zh: string; en: string }> = [
  {
    id: "auto",
    zh: "自动（Win Embedding 走 WebGPU，q8 重排走 CPU）",
    en: "Auto (Win Embedding WebGPU, q8 Rerank CPU)",
  },
  {
    id: "webgpu",
    zh: "GPU · WebGPU（Windows 推荐，q4 Embedding 实测快 5×）",
    en: "GPU · WebGPU (Recommended on Windows, 5x faster q4)",
  },
  {
    id: "dml",
    zh: "GPU · DirectML（Windows 通用兼容，适合 fp16）",
    en: "GPU · DirectML (Windows fp16 fallback)",
  },
  {
    id: "cpu",
    zh: "CPU（最稳兼容，q8 重排推荐）",
    en: "CPU (Most compatible, fastest for q8 rerank)",
  },
  {
    id: "cuda",
    zh: "GPU · CUDA（仅 Linux 支持；Windows 请选 WebGPU）",
    en: "GPU · CUDA (Linux only; use WebGPU on Windows)",
  },
  {
    id: "coreml",
    zh: "GPU · CoreML（macOS Apple Silicon）",
    en: "GPU · CoreML (macOS Apple Silicon)",
  },
];

const LOCAL_ONNX_EMBEDDING_PRESETS: readonly string[] = [
  "onnx-community/embeddinggemma-2-ONNX",
  "onnx-community/Qwen3-Embedding-0.6B-ONNX",
  "Xenova/bge-m3",
  "Xenova/bge-small-zh-v1.5",
  "Xenova/multilingual-e5-small",
];

const LOCAL_ONNX_RERANKER_PRESETS: readonly string[] = [
  "onnx-community/gte-multilingual-reranker-base",
  "onnx-community/bge-reranker-v2-m3-ONNX",
  "Xenova/bge-reranker-base",
];

const EMBEDDING_API_PRESETS: readonly ServicePreset[] = [
  {
    id: "siliconflow",
    zh: "SiliconFlow（硅基流动）",
    en: "SiliconFlow",
    authProvider: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "BAAI/bge-m3",
    defaultDim: 1024,
    modelPresets: [
      "BAAI/bge-m3",
      "Qwen/Qwen3-Embedding-4B",
      "Qwen/Qwen3-Embedding-0.6B",
      "BAAI/bge-large-zh-v1.5",
      "Pro/BAAI/bge-m3",
    ],
  },
  {
    id: "openai",
    zh: "OpenAI",
    en: "OpenAI",
    authProvider: "openai",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "text-embedding-3-small",
    defaultDim: 512,
    modelPresets: ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"],
  },
  {
    id: "openrouter",
    zh: "OpenRouter",
    en: "OpenRouter",
    authProvider: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "openai/text-embedding-3-small",
    defaultDim: 512,
    modelPresets: [
      "openai/text-embedding-3-small",
      "openai/text-embedding-3-large",
      "qwen/qwen3-embedding-8b",
      "mistralai/mistral-embed-2312",
    ],
  },
  {
    id: "mistral",
    zh: "Mistral AI",
    en: "Mistral AI",
    authProvider: "mistral",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    defaultModel: "mistral-embed",
    defaultDim: 1024,
    modelPresets: ["mistral-embed", "codestral-embed"],
  },
  {
    id: "zai",
    zh: "智谱 / Z.AI",
    en: "Z.AI / Zhipu GLM",
    authProvider: "zai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "embedding-3",
    defaultDim: 512,
    modelPresets: ["embedding-3", "embedding-2"],
  },
  {
    id: "jina",
    zh: "Jina AI",
    en: "Jina AI",
    authProvider: "jina",
    defaultBaseUrl: "https://api.jina.ai/v1",
    defaultModel: "jina-embeddings-v3",
    defaultDim: 512,
    modelPresets: ["jina-embeddings-v3", "jina-embeddings-v2-base-zh"],
  },
  {
    id: "cohere",
    zh: "Cohere",
    en: "Cohere",
    authProvider: "cohere",
    defaultBaseUrl: "https://api.cohere.ai/compatibility/v1",
    defaultModel: "embed-multilingual-v3.0",
    defaultDim: 1024,
    modelPresets: ["embed-multilingual-v3.0", "embed-v4.0"],
  },
  {
    id: "ollama",
    zh: "本地 vLLM / Ollama",
    en: "Local vLLM / Ollama",
    authProvider: null,
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultModel: "Qwen/Qwen3-Embedding-4B",
    defaultDim: 1024,
    modelPresets: [
      "Qwen/Qwen3-Embedding-4B",
      "Qwen/Qwen3-Embedding-0.6B",
      "BAAI/bge-m3",
      "nomic-embed-text",
      "bge-m3",
    ],
  },
  {
    id: "custom",
    zh: "自定义 OpenAI 兼容",
    en: "Custom OpenAI-compatible",
    authProvider: null,
    defaultBaseUrl: "",
    defaultModel: "",
    modelPresets: ["BAAI/bge-m3", "Qwen/Qwen3-Embedding-4B", "text-embedding-3-small"],
  },
];

const RERANKER_API_PRESETS: readonly ServicePreset[] = [
  {
    id: "siliconflow",
    zh: "SiliconFlow（硅基流动）",
    en: "SiliconFlow",
    authProvider: "siliconflow",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: [
      "BAAI/bge-reranker-v2-m3",
      "Pro/BAAI/bge-reranker-v2-m3",
      "netease-youdao/bce-reranker-base_v1",
    ],
  },
  {
    id: "jina",
    zh: "Jina AI",
    en: "Jina AI",
    authProvider: "jina",
    defaultBaseUrl: "https://api.jina.ai/v1",
    defaultModel: "jina-reranker-v2-base-multilingual",
    modelPresets: ["jina-reranker-v2-base-multilingual", "jina-reranker-v3"],
  },
  {
    id: "cohere",
    zh: "Cohere",
    en: "Cohere",
    authProvider: "cohere",
    defaultBaseUrl: "https://api.cohere.com/v2",
    defaultModel: "rerank-v3.5",
    modelPresets: ["rerank-v3.5", "rerank-multilingual-v3.0"],
  },
  {
    id: "zai",
    zh: "智谱 / Z.AI",
    en: "Z.AI / Zhipu",
    authProvider: "zai",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "rerank",
    modelPresets: ["rerank"],
  },
  {
    id: "openrouter",
    zh: "OpenRouter",
    en: "OpenRouter",
    authProvider: "openrouter",
    defaultBaseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: ["BAAI/bge-reranker-v2-m3"],
  },
  {
    id: "ollama",
    zh: "本地 vLLM / Ollama",
    en: "Local vLLM / Ollama",
    authProvider: null,
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultModel: "BAAI/bge-reranker-v2-m3",
    modelPresets: [
      "BAAI/bge-reranker-v2-m3",
      "Qwen/Qwen3-Reranker-0.6B",
      "Alibaba-NLP/gte-multilingual-reranker-base",
    ],
  },
  {
    id: "custom",
    zh: "自定义 Rerank API",
    en: "Custom Rerank API",
    authProvider: null,
    defaultBaseUrl: "",
    defaultModel: "",
    modelPresets: ["BAAI/bge-reranker-v2-m3", "jina-reranker-v2-base-multilingual", "rerank-v3.5"],
  },
];

const SUMMARIZER_PROVIDER_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  defaultModel: string;
  defaultBaseUrl: string;
}> = [
  { id: "deepseek", label: "DeepSeek", defaultModel: "deepseek-chat", defaultBaseUrl: "https://api.deepseek.com/v1" },
  { id: "openai", label: "OpenAI", defaultModel: "gpt-4o-mini", defaultBaseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", defaultModel: "deepseek/deepseek-chat", defaultBaseUrl: "https://openrouter.ai/api/v1" },
  { id: "siliconflow", label: "SiliconFlow（硅基流动）", defaultModel: "Qwen/Qwen2.5-7B-Instruct", defaultBaseUrl: "https://api.siliconflow.cn/v1" },
  { id: "zai", label: "Z.AI / 智谱 GLM", defaultModel: "glm-4-flash", defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { id: "zai-coding-cn", label: "智谱 Coding Plan (CN)", defaultModel: "glm-4.5-air", defaultBaseUrl: "https://open.bigmodel.cn/api/coding/paas/v4" },
  { id: "mistral", label: "Mistral AI", defaultModel: "mistral-small-latest", defaultBaseUrl: "https://api.mistral.ai/v1" },
  { id: "custom", label: "自定义 OpenAI 兼容", defaultModel: "", defaultBaseUrl: "" },
];

const DIMENSION_OPTIONS = ["256", "512", "768", "1024", "custom"] as const;

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isLocalUrl(url?: string): boolean {
  if (!url?.trim()) return false;
  try {
    const h = new URL(url.trim()).hostname.toLowerCase();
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

function guessProviderFromUrl(url?: string): string | null {
  const s = (url ?? "").trim();
  if (!s) return null;
  if (/siliconflow/i.test(s)) return "siliconflow";
  if (/openrouter/i.test(s)) return "openrouter";
  if (/deepseek/i.test(s)) return "deepseek";
  if (/mistral/i.test(s)) return "mistral";
  if (/bigmodel\.cn\/api\/coding/i.test(s)) return "zai-coding-cn";
  if (/bigmodel|z\.ai/i.test(s)) return "zai";
  if (/jina\.ai/i.test(s)) return "jina";
  if (/cohere\.(?:com|ai)/i.test(s)) return "cohere";
  if (/openai\.com/i.test(s)) return "openai";
  if (isLocalUrl(s)) return "ollama";
  return null;
}

function resolveServicePresetId(
  apiProvider: string | undefined,
  baseUrl: string | undefined,
  presets: readonly ServicePreset[],
): string {
  const explicit = (apiProvider ?? "").trim().toLowerCase();
  if (explicit && presets.some((p) => p.id === explicit)) return explicit;
  const guessed = guessProviderFromUrl(baseUrl);
  if (guessed) {
    const normalized = guessed === "zai-coding-cn" ? "zai" : guessed;
    if (presets.some((p) => p.id === normalized)) return normalized;
  }
  return "custom";
}

function hasInheritedForProvider(
  inherited: InheritedInfo | null,
  provider: string | null | undefined,
): boolean {
  if (!inherited || !provider) return false;
  const p = provider.trim().toLowerCase();
  if (!p || p === "custom" || p === "ollama" || p === "local" || p === "vllm") return false;
  if (inherited.providers?.[provider] || inherited.providers?.[p]) return true;
  if ((p === "zai" || p === "zhipu" || p === "zai-coding-cn") && inherited.zaiKey) return true;
  return false;
}

function providerDisplayName(provider: string, isZh: boolean): string {
  const p = provider.toLowerCase();
  if (p === "siliconflow") return "SiliconFlow";
  if (p === "openai") return "OpenAI";
  if (p === "openrouter") return "OpenRouter";
  if (p === "deepseek") return "DeepSeek";
  if (p === "zai" || p === "zhipu" || p === "zai-coding-cn") return isZh ? "智谱 / Z.AI" : "Z.AI";
  if (p === "mistral") return "Mistral";
  if (p === "jina") return "Jina AI";
  if (p === "cohere") return "Cohere";
  return provider;
}

function triggerBase64Download(base64: string, filename: string): void {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "btn-press relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition",
        checked ? "border-accent/60 bg-accent" : "border-line-strong bg-raised",
      )}
    >
      <span
        className={cn(
          "inline-block h-3.5 w-3.5 rounded-full shadow-sm transition-transform",
          checked ? "translate-x-[18px] bg-primary-fg" : "translate-x-[2px] bg-fg-muted",
        )}
      />
    </button>
  );
}

function ModelComboBox({
  value,
  onChange,
  placeholder,
  presets,
  recommendedId,
  remoteModels,
  targetTag,
  onFetch,
  fetching,
  open,
  onToggleOpen,
  filter,
  onFilterChange,
  isZh,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  presets: readonly string[];
  recommendedId?: string;
  remoteModels?: RemoteModelOption[];
  targetTag?: "embedding" | "reranker";
  onFetch?: () => void;
  fetching?: boolean;
  open: boolean;
  onToggleOpen: (next: boolean) => void;
  filter: string;
  onFilterChange: (next: string) => void;
  isZh: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        onToggleOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onToggleOpen]);

  const q = filter.trim().toLowerCase();
  const filteredPresets = presets.filter((id) => (!q ? true : id.toLowerCase().includes(q)));
  const filteredRemote = (remoteModels ?? []).filter(
    (m) => !presets.includes(m.id) && (!q ? true : m.id.toLowerCase().includes(q)),
  );

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-1.5">
        <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
          <input
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
          />
          <button
            type="button"
            aria-label={isZh ? "展开模型预设列表" : "Toggle model presets"}
            aria-expanded={open}
            onClick={() => onToggleOpen(!open)}
            className={cn(
              "flex shrink-0 items-center justify-center border-l border-line/70 px-2.5 text-fg-muted transition hover:bg-raised hover:text-fg",
              open && "bg-raised text-fg",
            )}
          >
            <ChevronDown
              size={14}
              className={cn("transition-transform duration-150", open && "rotate-180 text-accent")}
            />
          </button>
        </div>
        {onFetch && (
          <button
            type="button"
            onClick={onFetch}
            disabled={fetching}
            title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
            className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {fetching ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
            {isZh ? "获取模型" : "Fetch"}
          </button>
        )}
      </div>

      {open && (
        <div className="panel-pop glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-line-strong/80 p-2 shadow-lg">
          <div className="mb-1.5 flex items-center gap-1.5">
            <input
              type="text"
              value={filter}
              onChange={(e) => onFilterChange(e.target.value)}
              placeholder={isZh ? "筛选模型 ID..." : "Filter model IDs..."}
              className="w-full rounded-lg border border-line bg-app/60 px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => onToggleOpen(false)}
              className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
            >
              <X size={13} />
            </button>
          </div>

          <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
            {filteredPresets.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                  {isZh ? "常用预设" : "Presets"}
                </div>
                <div className="space-y-0.5">
                  {filteredPresets.map((id) => {
                    const selected = value === id;
                    const isRec = recommendedId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          onChange(id);
                          onToggleOpen(false);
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

            {filteredRemote.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                  {isZh
                    ? `接口返回模型（${filteredRemote.length}）`
                    : `Remote Models (${filteredRemote.length})`}
                </div>
                <div className="space-y-0.5">
                  {filteredRemote.slice(0, 80).map((m) => {
                    const selected = value === m.id;
                    const badge =
                      targetTag === "embedding" && m.embedding
                        ? "Embedding"
                        : targetTag === "reranker" && m.reranker
                          ? "Rerank"
                          : null;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onChange(m.id);
                          onToggleOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[11.5px] transition hover:bg-raised",
                          selected ? "bg-accent/14 text-accent" : "text-fg-secondary",
                        )}
                      >
                        <span className="truncate">{m.id}</span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {badge && (
                            <span className="rounded border border-accent/25 bg-accent/12 px-1.5 py-px font-sans text-[10px] text-accent">
                              {badge}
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

            {onFetch && (remoteModels?.length ?? 0) === 0 && (
              <button
                type="button"
                onClick={onFetch}
                disabled={fetching}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong/80 px-2.5 py-1.5 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
              >
                {fetching ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                {isZh ? "从当前接口拉取全部可用模型" : "Fetch all models from API"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function PartsMemorySettingsSection({
  onFeedback,
  onOpenLibrary,
}: {
  onFeedback?: (msg: string) => void;
  onOpenLibrary?: () => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<MemoryConfigView | null>(null);
  const [inherited, setInherited] = useState<InheritedInfo | null>(null);
  const [presets, setPresets] = useState<ConfigPresetItem[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [localModelsCached, setLocalModelsCached] = useState<LocalModelsCached>({
    embedding: false,
    reranker: false,
    cacheDir: "",
  });
  const [stats, setStats] = useState<MemoryStatsView | null>(null);
  const [daemonOnline, setDaemonOnline] = useState(false);
  const [configPath, setConfigPath] = useState("");

  // Configured Pi models (shared with ModelPicker for Summarizer)
  const [configuredModels, setConfiguredModels] = useState<PiModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [summarizerAdvancedOpen, setSummarizerAdvancedOpen] = useState(false);

  // Draft input fields for secrets (empty = keep existing)
  const [embeddingKeyInput, setEmbeddingKeyInput] = useState("");
  const [rerankerKeyInput, setRerankerKeyInput] = useState("");
  const [summarizerKeyInput, setSummarizerKeyInput] = useState("");

  // Test & remote model fetching states
  const [testing, setTesting] = useState<MemoryTarget | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<MemoryTarget, TestResult>>>({});
  const [fetchingModels, setFetchingModels] = useState<MemoryTarget | null>(null);
  const [fetchedModels, setFetchedModels] = useState<
    Partial<Record<MemoryTarget, RemoteModelOption[]>>
  >({});
  const [modelFilter, setModelFilter] = useState<Record<MemoryTarget, string>>({
    embedding: "",
    reranker: "",
    summarizer: "",
  });
  const [pickerOpen, setPickerOpen] = useState<MemoryTarget | null>(null);

  // Maintenance & package states
  const [maintaining, setMaintaining] = useState<string | null>(null);
  const [switchingSpaceId, setSwitchingSpaceId] = useState<string | null>(null);
  const [confirmDeleteSpaceId, setConfirmDeleteSpaceId] = useState<string | null>(null);
  const [deletingSpaceId, setDeletingSpaceId] = useState<string | null>(null);
  const [spaceBanner, setSpaceBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [reindexMenuOpen, setReindexMenuOpen] = useState(false);
  const reindexMenuRef = useRef<HTMLDivElement>(null);
  const mergeFileInputRef = useRef<HTMLInputElement>(null);
  const [mergeResult, setMergeResult] = useState<MergePackageResult | null>(null);
  const [exportResult, setExportResult] = useState<ExportPrivateResult | null>(null);
  const [customDim, setCustomDim] = useState(false);

  useEffect(() => {
    if (!reindexMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!reindexMenuRef.current?.contains(e.target as Node)) {
        setReindexMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setReindexMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [reindexMenuOpen]);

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

  const applyServerView = useCallback((raw: unknown) => {
    const wrapped = raw as {
      data?: {
        config?: MemoryConfigView;
        inherited?: InheritedInfo;
        presets?: ConfigPresetItem[];
        activePresetId?: string | null;
        localModelsCached?: LocalModelsCached;
        stats?: MemoryStatsView | null;
        daemonOnline?: boolean;
        configPath?: string;
      };
      config?: MemoryConfigView;
      inherited?: InheritedInfo;
      presets?: ConfigPresetItem[];
      activePresetId?: string | null;
      localModelsCached?: LocalModelsCached;
      stats?: MemoryStatsView | null;
      daemonOnline?: boolean;
      configPath?: string;
    };
    const payload = wrapped.data ?? wrapped;
    if (payload.config) {
      setConfig(payload.config);
      setCustomDim(![256, 512, 768, 1024].includes(payload.config.embedding.dimensions));
    }
    if (payload.inherited) setInherited(payload.inherited);
    if (payload.presets) setPresets(payload.presets);
    if ("activePresetId" in payload) setActivePresetId(payload.activePresetId ?? null);
    if (payload.localModelsCached) setLocalModelsCached(payload.localModelsCached);
    if ("stats" in payload) setStats(payload.stats ?? null);
    if ("daemonOnline" in payload) setDaemonOnline(Boolean(payload.daemonOnline));
    if (payload.configPath) setConfigPath(payload.configPath);
    setEmbeddingKeyInput("");
    setRerankerKeyInput("");
    setSummarizerKeyInput("");
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await fetch(`/api/settings/memory`, { cache: "no-store" });
      if (!res.ok) {
        setLoadError(`HTTP ${res.status}`);
        return;
      }
      applyServerView(await res.json());
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [applyServerView]);

  useEffect(() => {
    void load();
    void loadConfiguredModels();
  }, [load, loadConfiguredModels]);

  const activeReindexJob = stats?.unifiedReindexJob ?? stats?.catalogReindexJob ?? null;

  // Poll unified reindex live progress every 1.2s while running; auto-reload when finished to reflect new activeSpaceId
  useEffect(() => {
    if (activeReindexJob?.status !== "running") return;
    const isUnified = Boolean(stats?.unifiedReindexJob);
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(`/api/memory/actions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: isUnified ? "unified_reindex_status" : "catalog_reindex_status",
            }),
          });
          const data = (await res.json().catch(() => ({}))) as { job?: UnifiedReindexJobView };
          if (data.job) {
            setStats((prev) =>
              prev
                ? isUnified
                  ? { ...prev, unifiedReindexJob: data.job }
                  : { ...prev, catalogReindexJob: data.job }
                : prev,
            );
            if (data.job.status !== "running") {
              await load();
            }
          }
        } catch {
          // ignore transient poll errors
        }
      })();
    }, 1200);
    return () => clearInterval(timer);
  }, [activeReindexJob?.status, stats?.unifiedReindexJob, load]);

  const matchedSummarizerModel = useMemo<PiModel | null>(() => {
    if (!config?.summarizer.modelId) return null;
    const found = configuredModels.find(
      (m) =>
        m.id === config.summarizer.modelId &&
        (!config.summarizer.provider || m.provider === config.summarizer.provider),
    );
    if (found) return found;
    return {
      id: config.summarizer.modelId,
      name: `${config.summarizer.provider ? `${config.summarizer.provider} / ` : ""}${config.summarizer.modelId}`,
      provider: config.summarizer.provider,
    };
  }, [config?.summarizer.modelId, config?.summarizer.provider, configuredModels]);

  const buildUpdatePayload = (
    patch?: Partial<{
      clearEmbeddingApiKey: boolean;
      clearRerankerApiKey: boolean;
      clearSummarizerApiKey: boolean;
      activeSpaceId: string;
      embeddingOverride: Partial<MemoryConfigView["embedding"]>;
    }>,
  ) => {
    if (!config) return null;
    const emb = patch?.embeddingOverride
      ? { ...config.embedding, ...patch.embeddingOverride }
      : config.embedding;
    return {
      activePresetId,
      enabled: config.enabled,
      autoIngestOnSelectionFinalize: config.autoIngestOnSelectionFinalize,
      defaultTrustOnIngest: config.defaultTrustOnIngest,
      rerankSearchParts: config.rerankSearchParts,
      maxVectorSpaces: config.maxVectorSpaces,
      activeSpaceId: patch && "activeSpaceId" in patch ? patch.activeSpaceId : config.activeSpaceId,
      embedding: {
        provider: emb.provider,
        apiProvider: emb.apiProvider,
        modelId: emb.modelId,
        baseUrl: emb.baseUrl,
        dimensions: emb.dimensions,
        queryPrefix: emb.queryPrefix,
        docPrefix: emb.docPrefix,
        hfEndpoint: emb.hfEndpoint,
        quantization: emb.quantization,
        device: emb.device ?? "cpu",
        ...(embeddingKeyInput.trim() ? { apiKey: embeddingKeyInput.trim() } : {}),
        ...(patch?.clearEmbeddingApiKey ? { clearApiKey: true } : {}),
      },
      reranker: {
        provider: config.reranker.provider,
        apiProvider: config.reranker.apiProvider,
        modelId: config.reranker.modelId,
        baseUrl: config.reranker.baseUrl,
        hfEndpoint: config.reranker.hfEndpoint,
        topK: config.reranker.topK,
        device: config.reranker.device ?? "cpu",
        ...(rerankerKeyInput.trim() ? { apiKey: rerankerKeyInput.trim() } : {}),
        ...(patch?.clearRerankerApiKey ? { clearApiKey: true } : {}),
      },
      summarizer: {
        enabled: config.summarizer.enabled,
        provider: config.summarizer.provider,
        modelId: config.summarizer.modelId,
        baseUrl: config.summarizer.baseUrl,
        ...(summarizerKeyInput.trim() ? { apiKey: summarizerKeyInput.trim() } : {}),
        ...(patch?.clearSummarizerApiKey ? { clearApiKey: true } : {}),
      },
    };
  };

  const saveConfig = async (
    patch?: Partial<{
      clearEmbeddingApiKey: boolean;
      clearRerankerApiKey: boolean;
      clearSummarizerApiKey: boolean;
      activeSpaceId: string;
      embeddingOverride: Partial<MemoryConfigView["embedding"]>;
      feedbackMsg: string;
    }>,
  ): Promise<boolean> => {
    const body = buildUpdatePayload(patch);
    if (!body) return false;
    setSaving(true);
    try {
      const res = await fetch(`/api/settings/memory`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        applyServerView(await res.json());
        onFeedback?.(
          patch?.feedbackMsg ??
            (isZh ? "已保存物料记忆 / RAG 配置（立即生效）" : "Saved parts memory / RAG config"),
        );
        return true;
      }
      onFeedback?.(isZh ? "保存失败" : "Save failed");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSwitchSpace = async (sp: MemorySpaceInfo, alignEmbedding: boolean) => {
    if (!config) return;
    setSwitchingSpaceId(sp.space_id);
    setConfirmDeleteSpaceId(null);
    setSpaceBanner(null);
    try {
      const alignedQuant: "fp16" | "int8" = sp.quant === "fp16" ? "fp16" : "int8";
      const alignedProvider: EmbeddingProvider =
        sp.provider === "openai-compatible"
          ? "openai-compatible"
          : sp.provider === "local-onnx"
            ? "local-onnx"
            : config.embedding.provider;
      const embeddingOverride = alignEmbedding
        ? {
            provider: alignedProvider,
            ...(sp.model_id ? { modelId: sp.model_id } : {}),
            ...(sp.dim > 0 ? { dimensions: sp.dim } : {}),
            quantization: alignedQuant,
          }
        : undefined;
      const nextMsg = alignEmbedding
        ? isZh
          ? `已对齐 Embedding 配置（${sp.model_id || sp.space_id} · ${sp.dim}d · ${alignedQuant}）并切换为当前推理空间`
          : `Aligned Embedding config (${sp.dim}d · ${alignedQuant}) and switched active space`
        : isZh
          ? `已切换当前推理空间为 ${sp.model_id || sp.space_id}（${sp.dim}d · ${sp.quant}）`
          : `Switched active vector space to ${sp.model_id || sp.space_id} (${sp.dim}d · ${sp.quant})`;
      const okSave = await saveConfig({
        activeSpaceId: sp.space_id,
        ...(embeddingOverride ? { embeddingOverride } : {}),
        feedbackMsg: nextMsg,
      });
      if (okSave) {
        setSpaceBanner({ ok: true, text: nextMsg });
      } else {
        setSpaceBanner({
          ok: false,
          text: isZh ? "切换向量空间失败，请检查守护进程连接" : "Failed to switch vector space",
        });
      }
    } finally {
      setSwitchingSpaceId(null);
    }
  };

  const handleResetAutoSpace = async () => {
    if (!config) return;
    setSwitchingSpaceId("__auto__");
    setSpaceBanner(null);
    try {
      const msg = isZh
        ? "已恢复自动选择向量空间（将优先匹配当前 Embedding 模型）"
        : "Reset to automatic vector space selection";
      const okSave = await saveConfig({ activeSpaceId: "", feedbackMsg: msg });
      if (okSave) setSpaceBanner({ ok: true, text: msg });
    } finally {
      setSwitchingSpaceId(null);
    }
  };

  const handleDeleteSpace = async (sp: MemorySpaceInfo) => {
    setDeletingSpaceId(sp.space_id);
    setSpaceBanner(null);
    try {
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete_space", spaceId: sp.space_id }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        removedVectors?: number;
        vectorDbBytes?: number;
        stats?: MemoryStatsView;
        error?: string;
      };
      if (data.ok) {
        const msg = isZh
          ? `已删除空间 ${sp.model_id || sp.space_id}（${sp.dim}d · ${sp.quant}），释放 ${data.removedVectors ?? 0} 条向量，当前向量库 ${formatBytes(data.vectorDbBytes)}`
          : `Deleted space ${sp.model_id || sp.space_id} (${data.removedVectors ?? 0} vectors freed)`;
        setSpaceBanner({ ok: true, text: msg });
        onFeedback?.(msg);
        if (data.stats) setStats(data.stats);
        else await load();
      } else {
        const err = data.error || (isZh ? "删除向量空间失败" : "Failed to delete space");
        setSpaceBanner({ ok: false, text: err });
        onFeedback?.(err);
      }
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      setSpaceBanner({ ok: false, text: err });
      onFeedback?.(err);
    } finally {
      setDeletingSpaceId(null);
      setConfirmDeleteSpaceId(null);
    }
  };

  const handleSavePreset = async (name: string) => {
    const payload = buildUpdatePayload();
    if (!payload) return;
    const res = await fetch(`/api/settings/memory`, {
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
    const res = await fetch(`/api/settings/memory`, {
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
    const res = await fetch(`/api/settings/memory`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete_preset", id }),
    });
    if (res.ok) {
      applyServerView(await res.json());
      onFeedback?.(isZh ? "已删除配置方案" : "Profile deleted");
    }
  };

  const fetchRemoteModels = async (target: MemoryTarget) => {
    if (!config) return;
    setFetchingModels(target);
    try {
      const apiProvider =
        target === "embedding"
          ? resolveServicePresetId(config.embedding.apiProvider, config.embedding.baseUrl, EMBEDDING_API_PRESETS)
          : target === "reranker"
            ? resolveServicePresetId(config.reranker.apiProvider, config.reranker.baseUrl, RERANKER_API_PRESETS)
            : config.summarizer.provider;
      const baseUrl =
        target === "embedding"
          ? config.embedding.baseUrl
          : target === "reranker"
            ? config.reranker.baseUrl
            : config.summarizer.baseUrl;
      const apiKey =
        target === "embedding"
          ? embeddingKeyInput.trim()
          : target === "reranker"
            ? rerankerKeyInput.trim()
            : summarizerKeyInput.trim();

      const res = await fetch(`/api/settings/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_models",
          target,
          provider: apiProvider,
          apiProvider,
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
            message: isZh
              ? `已获取 ${data.models!.length} 个可用模型（${data.elapsedMs ?? 0} ms），点击即可填入`
              : `Fetched ${data.models!.length} models (${data.elapsedMs ?? 0} ms)`,
          },
        }));
      } else {
        setTestResults((prev) => ({
          ...prev,
          [target]: {
            ok: false,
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

  const runTest = async (kind: MemoryTarget) => {
    if (!config) return;
    setTesting(kind);
    try {
      const current =
        kind === "embedding"
          ? {
              ...config.embedding,
              ...(embeddingKeyInput.trim() ? { apiKey: embeddingKeyInput.trim() } : {}),
            }
          : kind === "reranker"
            ? {
                ...config.reranker,
                ...(rerankerKeyInput.trim() ? { apiKey: rerankerKeyInput.trim() } : {}),
              }
            : {
                ...config.summarizer,
                ...(summarizerKeyInput.trim() ? { apiKey: summarizerKeyInput.trim() } : {}),
              };
      const res = await fetch(`/api/settings/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "test",
          target: kind,
          [kind]: current,
        }),
      });
      const raw = (await res.json()) as {
        data?: {
          ok?: boolean;
          latencyMs?: number;
          detectedDim?: number;
          device?: string;
          dtype?: string;
          fallbackWarning?: string;
          model?: string;
          detail?: string;
          error?: string;
        };
        ok?: boolean;
        latencyMs?: number;
        detectedDim?: number;
        device?: string;
        dtype?: string;
        fallbackWarning?: string;
        model?: string;
        detail?: string;
        error?: string;
      };
      const payload = raw.data ?? raw;
      const parts: string[] = [];
      if (payload.detectedDim) {
        parts.push(isZh ? `探测维度 ${payload.detectedDim}` : `dim ${payload.detectedDim}`);
      }
      if (payload.device) {
        parts.push(
          isZh
            ? `实际设备 ${payload.device}${payload.dtype ? ` (${payload.dtype})` : ""}`
            : `device ${payload.device}${payload.dtype ? ` (${payload.dtype})` : ""}`,
        );
      } else if (payload.detail || payload.model) {
        parts.push(payload.detail || payload.model || "");
      }
      const extra = parts.length > 0 ? ` · ${parts.join(" · ")}` : "";
      const hasFallback = Boolean(payload.ok && payload.fallbackWarning);
      const message = payload.ok
        ? hasFallback
          ? isZh
            ? `已连通但未走目标 GPU · ${payload.latencyMs ?? 0} ms${extra} · ${payload.fallbackWarning}`
            : `Connected with fallback · ${payload.latencyMs ?? 0} ms${extra} · ${payload.fallbackWarning}`
          : isZh
            ? `连通正常 · ${payload.latencyMs ?? 0} ms${extra}`
            : `OK · ${payload.latencyMs ?? 0} ms${extra}`
        : payload.error || (isZh ? "测试失败" : "Test failed");
      setTestResults((prev) => ({
        ...prev,
        [kind]: { ok: Boolean(payload.ok), warning: hasFallback, message },
      }));
    } catch (e) {
      setTestResults((prev) => ({
        ...prev,
        [kind]: { ok: false, message: e instanceof Error ? e.message : String(e) },
      }));
    } finally {
      setTesting(null);
    }
  };

  const runMaintenance = async (
    action: "unified_reindex" | "unified_reindex_force" | "compact" | "prune_spaces" | "restore_seed",
  ) => {
    setMaintaining(action);
    setReindexMenuOpen(false);
    try {
      // Save unsaved form config before unified reindex so the newly picked model/dim/device is used immediately
      if (action === "unified_reindex" || action === "unified_reindex_force") {
        const body = buildUpdatePayload();
        if (body) {
          const saveRes = await fetch(`/api/settings/memory`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          if (saveRes.ok) {
            applyServerView(await saveRes.json());
          }
        }
      }
      const apiAction = action === "unified_reindex_force" ? "unified_reindex" : action;
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: apiAction,
          maxSpaces: config?.maxVectorSpaces,
          ...(apiAction === "unified_reindex"
            ? { rebuildSeries: true, force: action === "unified_reindex_force" }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        job?: UnifiedReindexJobView;
        importedVectors?: number;
        importedRefs?: number;
      };
      if (data.ok) {
        if (apiAction === "unified_reindex") {
          onFeedback?.(
            isZh
              ? `已启动统一向量空间${action === "unified_reindex_force" ? "全量重算" : "增量同步"}（共 ${data.job?.total ?? 0} 条实体）`
              : `Unified vector ${action === "unified_reindex_force" ? "full rebuild" : "sync"} started (${data.job?.total ?? 0} entities)`,
          );
        } else if (action === "restore_seed") {
          onFeedback?.(
            isZh
              ? `已恢复默认种子向量（导入 ${data.importedVectors ?? 0} 条向量 · ${data.importedRefs ?? 0} 条系列指针）`
              : `Seed vectors restored (${data.importedVectors ?? 0} vectors, ${data.importedRefs ?? 0} refs)`,
          );
        } else if (action === "compact") {
          onFeedback?.(isZh ? "数据库已压缩整理" : "Database compacted");
        } else {
          onFeedback?.(isZh ? "闲置向量空间已清理" : "Idle vector spaces pruned");
        }
      } else {
        onFeedback?.(data.job?.error || data.error || (isZh ? "操作失败" : "Action failed"));
      }
      await load();
    } catch (e) {
      onFeedback?.(e instanceof Error ? e.message : String(e));
    } finally {
      setMaintaining(null);
    }
  };

  const handleMergePackageFile = async (file: File) => {
    setMaintaining("merge_package");
    setMergeResult(null);
    try {
      const form = new FormData();
      form.append("action", "merge_package");
      form.append("file", file, file.name);
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        body: form,
      });
      const data = (await res.json().catch(() => ({}))) as MergePackageResult;
      setMergeResult({ ...data, filename: file.name });
      if (data.ok) {
        onFeedback?.(
          isZh
            ? `合并「${file.name}」完成：新增 ${data.insertedParts ?? 0} · 更新 ${data.updatedParts ?? 0} · 跳过 ${data.skippedParts ?? 0} · 保留私有 ${data.mergedPrivateParts ?? 0}`
            : `Merged "${file.name}": +${data.insertedParts ?? 0} new, ${data.updatedParts ?? 0} updated, ${data.skippedParts ?? 0} skipped`,
        );
        await load();
      } else {
        onFeedback?.(data.error || (isZh ? "合并参数包失败" : "Package merge failed"));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setMergeResult({ ok: false, filename: file.name, error: msg });
      onFeedback?.(msg);
    } finally {
      setMaintaining(null);
      if (mergeFileInputRef.current) mergeFileInputRef.current.value = "";
    }
  };

  const handleExportPrivate = async () => {
    setMaintaining("export_private");
    setExportResult(null);
    try {
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "export_private", format: "json" }),
      });
      const data = (await res.json().catch(() => ({}))) as ExportPrivateResult;
      setExportResult(data);
      if (data.ok && data.data_base64) {
        const filename = data.filename || `parts-private-backup-${new Date().toISOString().slice(0, 10)}.db`;
        triggerBase64Download(data.data_base64, filename);
        onFeedback?.(
          isZh
            ? `已导出私有资产备份 ${filename}（${formatBytes(data.bytes)}）`
            : `Exported private backup ${filename} (${formatBytes(data.bytes)})`,
        );
      } else {
        onFeedback?.(data.error || (isZh ? "导出私有资产失败" : "Private export failed"));
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setExportResult({ ok: false, error: msg });
      onFeedback?.(msg);
    } finally {
      setMaintaining(null);
    }
  };

  const applyTemplate = (kind: "lite" | "standard" | "pro") => {
    if (!config) return;
    if (kind === "lite") {
      setConfig({
        ...config,
        embedding: { ...config.embedding, provider: "disabled" },
        reranker: {
          ...config.reranker,
          provider: "local-onnx",
          modelId: "onnx-community/gte-multilingual-reranker-base",
          device: config.reranker.device || "cpu",
        },
      });
    } else if (kind === "standard") {
      setConfig({
        ...config,
        embedding: {
          ...config.embedding,
          provider: "local-onnx",
          modelId: "onnx-community/embeddinggemma-2-ONNX",
          dimensions: 256,
          quantization: "int8",
          device: config.embedding.device || "cpu",
        },
        reranker: {
          ...config.reranker,
          provider: "local-onnx",
          modelId: "onnx-community/gte-multilingual-reranker-base",
          device: config.reranker.device || "cpu",
        },
      });
      setCustomDim(false);
    } else {
      const preferSiliconFlow = Boolean(inherited?.siliconflowKey) && !config.embedding.baseUrl;
      setConfig({
        ...config,
        embedding: {
          ...config.embedding,
          provider: "openai-compatible",
          apiProvider: preferSiliconFlow ? "siliconflow" : config.embedding.apiProvider || "ollama",
          baseUrl:
            config.embedding.baseUrl ||
            (preferSiliconFlow ? "https://api.siliconflow.cn/v1" : "http://127.0.0.1:8000/v1"),
          modelId:
            config.embedding.provider === "openai-compatible" && config.embedding.modelId
              ? config.embedding.modelId
              : preferSiliconFlow
                ? "BAAI/bge-m3"
                : "Qwen/Qwen3-Embedding-4B",
          quantization: "int8",
        },
        reranker: {
          ...config.reranker,
          provider: "rerank-api",
          apiProvider: preferSiliconFlow ? "siliconflow" : config.reranker.apiProvider || "ollama",
          baseUrl:
            config.reranker.baseUrl ||
            (preferSiliconFlow ? "https://api.siliconflow.cn/v1" : "http://127.0.0.1:8000/v1"),
          modelId:
            config.reranker.provider === "rerank-api" && config.reranker.modelId
              ? config.reranker.modelId
              : "BAAI/bge-reranker-v2-m3",
        },
      });
    }
    onFeedback?.(
      isZh ? "已填充三层档位模板，点击「保存配置」生效" : "Tier template filled — press Save to apply",
    );
  };

  if (loading && !config) {
    return (
      <div className="flex items-center gap-2 py-8 text-[12px] text-fg-subtle">
        <Loader2 size={14} className="animate-spin" />
        {isZh ? "正在读取物料记忆配置..." : "Loading parts memory config..."}
      </div>
    );
  }

  if (loadError || !config) {
    return (
      <div className="space-y-3 py-6">
        <div className="flex items-center gap-1.5 rounded-lg bg-danger/15 px-2.5 py-1.5 text-[12px] text-danger">
          <AlertCircle size={13} />
          <span>{loadError ?? (isZh ? "无法读取配置" : "Failed to load config")}</span>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
        >
          {isZh ? "重试" : "Retry"}
        </button>
      </div>
    );
  }

  const inputCls =
    "w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15";
  const labelCls = "mb-1 block text-[11.5px] font-medium text-fg-secondary";
  const sectionCls = "rounded-xl border border-line bg-app/50 p-4";
  const actionBtnCls =
    "btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50";

  // Derived service presets & inherited key indicators for external API modes
  const embPresetId = resolveServicePresetId(
    config.embedding.apiProvider,
    config.embedding.baseUrl,
    EMBEDDING_API_PRESETS,
  );
  const embPreset =
    EMBEDDING_API_PRESETS.find((p) => p.id === embPresetId) ?? EMBEDDING_API_PRESETS[EMBEDDING_API_PRESETS.length - 1]!;
  const embAuthProvider =
    embPreset.authProvider ?? guessProviderFromUrl(config.embedding.baseUrl);
  const embInheritsKey =
    !config.embedding.hasApiKey && hasInheritedForProvider(inherited, embAuthProvider);
  const embIsLocal = isLocalUrl(config.embedding.baseUrl) || embPresetId === "ollama";

  const rerPresetId = resolveServicePresetId(
    config.reranker.apiProvider,
    config.reranker.baseUrl,
    RERANKER_API_PRESETS,
  );
  const rerPreset =
    RERANKER_API_PRESETS.find((p) => p.id === rerPresetId) ?? RERANKER_API_PRESETS[RERANKER_API_PRESETS.length - 1]!;
  const rerAuthProvider =
    rerPreset.authProvider ?? guessProviderFromUrl(config.reranker.baseUrl);
  const rerInheritsKey =
    !config.reranker.hasApiKey && hasInheritedForProvider(inherited, rerAuthProvider);
  const rerIsLocal = isLocalUrl(config.reranker.baseUrl) || rerPresetId === "ollama";

  const sumInheritsKey =
    !config.summarizer.hasApiKey && hasInheritedForProvider(inherited, config.summarizer.provider);
  const sumIsLocal = isLocalUrl(config.summarizer.baseUrl);

  const totalCatalogParts = stats?.totalCatalogParts ?? stats?.catalogPartsCount ?? 0;
  const totalPrivateParts = stats?.totalPrivateParts ?? stats?.totalParts ?? 0;
  const totalSeries = stats?.totalSeries ?? stats?.catalogSeriesCount ?? 0;
  const totalModules = stats?.totalModules ?? 0;
  const totalLessons = stats?.totalLessons ?? 0;
  const phaseLabel = (phase?: string): string => {
    switch (phase) {
      case "parts":
        return isZh ? "私有料" : "Private parts";
      case "modules":
        return isZh ? "模组" : "Modules";
      case "lessons":
        return isZh ? "经验卡" : "Lessons";
      case "series":
        return isZh ? "系列" : "Series";
      case "done":
        return isZh ? "全部完成" : "Done";
      default:
        return isZh ? "同步中" : "Syncing";
    }
  };

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "物料记忆与混合 RAG" : "Parts Memory & Hybrid RAG"}
        description={
          isZh
            ? "配置保存在 pi-home/tools-config.json 的 memory 段，daemon 实时热读取。外部 API Key 留空时自动复用「模型」页中对应提供商的密钥。"
            : "Stored in the memory section of pi-home/tools-config.json and hot-reloaded by daemon. Blank API keys automatically inherit from configured provider credentials."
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
        placeholderZh="输入方案名，如 本地离线 / SiliconFlow 语义"
        placeholderEn="Profile name, e.g. Local offline / SiliconFlow"
      />

      {/* THREE-TIER QUICK TEMPLATES */}
      <div className="rounded-xl border border-line bg-app/55 px-3 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
            <Layers size={13} className="text-accent" />
            {isZh ? "三层部署档位" : "Deployment Tiers"}
          </span>
          <button
            type="button"
            onClick={() => applyTemplate("lite")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Lite 零模型（随包种子向量 + 重排）" : "Tier 1 · Lite (Seed vectors + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => applyTemplate("standard")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Standard 本地 ONNX（Gemma2 + 重排）" : "Tier 2 · Standard (Local ONNX + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => applyTemplate("pro")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Pro 外部 API（云端 / vLLM 语义 + 重排）" : "Tier 3 · Pro (External API + Rerank)"}
          </button>
        </div>
      </div>

      {/* 1. BASIC BEHAVIOR */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-info/15 text-info">
            <Database size={15} />
          </span>
          <div>
            <div className="text-[13px] font-semibold text-fg">
              {isZh ? "基础行为" : "Basic Behavior"}
            </div>
            <div className="text-[11.5px] text-fg-muted">
              {isZh
                ? "控制选型交付时如何把常用料沉淀进统一 SQLite 物料库"
                : "How finalized selections are ingested into the unified SQLite parts library"}
            </div>
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-panel/60 px-3 py-2">
            <div>
              <div className="text-[12.5px] font-medium text-fg">
                {isZh ? "启用常用物料记忆" : "Enable parts memory"}
              </div>
              <div className="text-[11px] text-fg-subtle">
                {isZh ? "关闭后 search_parts 与自动沉淀全部停用" : "Disables both retrieval and ingestion"}
              </div>
            </div>
            <Switch
              checked={config.enabled}
              onChange={(next) => setConfig({ ...config, enabled: next })}
              label={isZh ? "启用常用物料记忆" : "Enable parts memory"}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-panel/60 px-3 py-2">
            <div>
              <div className="text-[12.5px] font-medium text-fg">
                {isZh ? "选型交付自动沉淀" : "Auto-ingest on selection finalize"}
              </div>
              <div className="text-[11px] text-fg-subtle">
                {isZh
                  ? "交付定稿时自动写入物料库，并累计使用次数"
                  : "Writes finalized parts into the library and bumps use counts"}
              </div>
            </div>
            <Switch
              checked={config.autoIngestOnSelectionFinalize}
              onChange={(next) => setConfig({ ...config, autoIngestOnSelectionFinalize: next })}
              label={isZh ? "选型交付自动沉淀" : "Auto-ingest"}
            />
          </div>

          <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-panel/60 px-3 py-2">
            <div>
              <div className="text-[12.5px] font-medium text-fg">
                {isZh ? "重排同时用于 search_parts 去噪" : "Also rerank search_parts results"}
              </div>
              <div className="text-[11px] text-fg-subtle">
                {isZh
                  ? "用同一个精排模型给立创搜索结果排序"
                  : "Reuses the reranker to denoise live LCSC search results"}
              </div>
            </div>
            <Switch
              checked={config.rerankSearchParts}
              onChange={(next) => setConfig({ ...config, rerankSearchParts: next })}
              label={isZh ? "重排用于搜索去噪" : "Rerank search_parts"}
            />
          </div>

          <div>
            <label className={labelCls}>{isZh ? "默认入库信任等级" : "Default trust level on ingest"}</label>
            <SelectDropdown
              value={config.defaultTrustOnIngest}
              onChange={(v) =>
                setConfig({ ...config, defaultTrustOnIngest: v as TrustLevel })
              }
              options={[
                { value: "candidate", label: isZh ? "candidate · 选型收录待验" : "candidate · needs review" },
                { value: "verified", label: isZh ? "verified · 直接标记已验证" : "verified · mark as verified" },
              ]}
              buttonClassName="rounded-lg"
            />
          </div>
        </div>
      </section>

      {/* 2. EMBEDDING ENGINE */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
              <Cpu size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "Embedding 语义嵌入引擎" : "Embedding Engine"}
                </span>
                {config.embedding.provider === "local-onnx" && (
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[10.5px]",
                      localModelsCached.embedding
                        ? "bg-success/15 text-success"
                        : "bg-warning/15 text-warning",
                    )}
                  >
                    {localModelsCached.embedding
                      ? isZh
                        ? "本地模型已就绪"
                        : "Model cached"
                      : isZh
                        ? "未缓存，首次使用将拉取"
                        : "Not cached, will download"}
                  </span>
                )}
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "向量召回与关键词 FTS5 融合排序；关闭时退化为随包种子向量 + 关键词检索"
                  : "Vector recall fused with keyword FTS5; disabling uses bundled seed vectors + keyword search"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("embedding")}
            disabled={testing !== null}
            className={actionBtnCls}
          >
            {testing === "embedding" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {isZh ? "测试连接" : "Test"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>{isZh ? "驱动模式" : "Driver"}</label>
            <SelectDropdown
              value={config.embedding.provider}
              onChange={(v) => {
                setConfig({
                  ...config,
                  embedding: { ...config.embedding, provider: v as EmbeddingProvider },
                });
                setPickerOpen(null);
              }}
              options={EMBEDDING_PROVIDER_OPTIONS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          {config.embedding.provider === "local-onnx" && (
            <>
              <div className="sm:col-span-2">
                <label className={labelCls}>{isZh ? "本地 ONNX 模型 ID" : "Local ONNX Model ID"}</label>
                <ModelComboBox
                  value={config.embedding.modelId}
                  onChange={(modelId) =>
                    setConfig({ ...config, embedding: { ...config.embedding, modelId } })
                  }
                  placeholder="onnx-community/embeddinggemma-2-ONNX"
                  presets={LOCAL_ONNX_EMBEDDING_PRESETS}
                  recommendedId="onnx-community/embeddinggemma-2-ONNX"
                  open={pickerOpen === "embedding"}
                  onToggleOpen={(open) => setPickerOpen(open ? "embedding" : null)}
                  filter={modelFilter.embedding}
                  onFilterChange={(v) => setModelFilter((prev) => ({ ...prev, embedding: v }))}
                  isZh={isZh}
                />
              </div>

              <div>
                <label className={labelCls}>{isZh ? "MRL 维度" : "MRL dimensions"}</label>
                <div className="flex items-center gap-2">
                  <SelectDropdown
                    className="min-w-0 flex-1"
                    value={
                      customDim || ![256, 512, 768, 1024].includes(config.embedding.dimensions)
                        ? "custom"
                        : String(config.embedding.dimensions)
                    }
                    onChange={(v) => {
                      if (v === "custom") {
                        setCustomDim(true);
                        return;
                      }
                      setCustomDim(false);
                      setConfig({
                        ...config,
                        embedding: { ...config.embedding, dimensions: Number(v) },
                      });
                    }}
                    options={DIMENSION_OPTIONS.map((d) => ({
                      value: d,
                      label: d === "custom" ? (isZh ? "自定义" : "Custom") : d,
                    }))}
                    buttonClassName="rounded-lg"
                  />
                  {(customDim || ![256, 512, 768, 1024].includes(config.embedding.dimensions)) && (
                    <input
                      type="number"
                      min={1}
                      max={4096}
                      value={config.embedding.dimensions}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          embedding: {
                            ...config.embedding,
                            dimensions: Number(e.target.value) || 256,
                          },
                        })
                      }
                      className={cn(inputCls, "w-24 shrink-0")}
                    />
                  )}
                </div>
              </div>

              <div>
                <label className={labelCls}>{isZh ? "存盘量化" : "Stored quantization"}</label>
                <SelectDropdown
                  value={config.embedding.quantization}
                  onChange={(v) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, quantization: v as "fp16" | "int8" },
                    })
                  }
                  options={[
                    { value: "int8", label: isZh ? "int8 · 体积减半（推荐，对齐种子空间）" : "int8 · half size (recommended)" },
                    { value: "fp16", label: isZh ? "fp16 · 精度优先" : "fp16 · accuracy" },
                  ]}
                  buttonClassName="rounded-lg"
                />
              </div>

              <div>
                <label className={labelCls}>
                  {isZh ? "推理设备 / GPU 加速" : "Inference device / GPU"}
                </label>
                <SelectDropdown
                  value={config.embedding.device ?? "cpu"}
                  onChange={(v) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, device: v as OnnxDevice },
                    })
                  }
                  options={ONNX_DEVICE_OPTIONS.map((d) => ({
                    value: d.id,
                    label: isZh ? d.zh : d.en,
                  }))}
                  buttonClassName="rounded-lg"
                />
                <div className="mt-1 text-[10.5px] text-fg-faint">
                  {isZh
                    ? "Windows 本地 ONNX 推荐 WebGPU（q4 实测比 CPU 快 5×）或自动；CUDA 仅 Linux 生效，失败会自动回退 CPU 并在测试中提示。"
                    : "WebGPU is recommended on Windows (5x faster q4); CUDA is Linux-only. Fallbacks to CPU are reported in Test Connection."}
                </div>
              </div>

              <div>
                <label className={labelCls}>
                  {isZh ? "HF 镜像源（可选）" : "HF endpoint (optional)"}
                </label>
                <input
                  type="url"
                  value={config.embedding.hfEndpoint}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, hfEndpoint: e.target.value },
                    })
                  }
                  placeholder="https://hf-mirror.com"
                  className={inputCls}
                />
              </div>
            </>
          )}

          {config.embedding.provider === "openai-compatible" && (
            <>
              <div>
                <label className={labelCls}>
                  {isZh ? "服务商预设" : "Service Provider Preset"}
                </label>
                <SelectDropdown
                  value={embPresetId}
                  onChange={(nextId) => {
                    const preset = EMBEDDING_API_PRESETS.find((p) => p.id === nextId);
                    if (!preset) return;
                    const configuredBase =
                      preset.authProvider && inherited?.providerBaseUrls?.[preset.authProvider];
                    setConfig({
                      ...config,
                      embedding: {
                        ...config.embedding,
                        apiProvider: preset.id,
                        baseUrl:
                          preset.id === "custom"
                            ? config.embedding.baseUrl
                            : configuredBase || preset.defaultBaseUrl,
                        modelId:
                          preset.id === "custom"
                            ? config.embedding.modelId
                            : preset.defaultModel || config.embedding.modelId,
                        ...(preset.defaultDim ? { dimensions: preset.defaultDim } : {}),
                      },
                    });
                    setPickerOpen(null);
                  }}
                  options={EMBEDDING_API_PRESETS.map((p) => ({
                    value: p.id,
                    label: isZh ? p.zh : p.en,
                    badge:
                      p.authProvider && hasInheritedForProvider(inherited, p.authProvider)
                        ? isZh
                          ? "已配密钥"
                          : "Key ready"
                        : undefined,
                  }))}
                  buttonClassName="rounded-lg"
                />
              </div>

              <div>
                <label className={labelCls}>{isZh ? "Embedding 模型 ID" : "Embedding Model ID"}</label>
                <ModelComboBox
                  value={config.embedding.modelId}
                  onChange={(modelId) =>
                    setConfig({ ...config, embedding: { ...config.embedding, modelId } })
                  }
                  placeholder={embPreset.defaultModel || "BAAI/bge-m3"}
                  presets={embPreset.modelPresets}
                  recommendedId={embPreset.defaultModel}
                  remoteModels={fetchedModels.embedding}
                  targetTag="embedding"
                  onFetch={() => void fetchRemoteModels("embedding")}
                  fetching={fetchingModels === "embedding"}
                  open={pickerOpen === "embedding"}
                  onToggleOpen={(open) => setPickerOpen(open ? "embedding" : null)}
                  filter={modelFilter.embedding}
                  onFilterChange={(v) => setModelFilter((prev) => ({ ...prev, embedding: v }))}
                  isZh={isZh}
                />
              </div>

              <div>
                <label className={labelCls}>Base URL</label>
                <input
                  type="url"
                  value={config.embedding.baseUrl}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, baseUrl: e.target.value },
                    })
                  }
                  placeholder={embPreset.defaultBaseUrl || "https://api.siliconflow.cn/v1"}
                  className={inputCls}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="truncate text-[11.5px] font-medium text-fg-secondary">
                    {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
                  </label>
                  {config.embedding.hasApiKey ? (
                    <button
                      type="button"
                      onClick={() => void saveConfig({ clearEmbeddingApiKey: true })}
                      className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  ) : embInheritsKey && embAuthProvider ? (
                    <span className="shrink-0 whitespace-nowrap rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                      {isZh
                        ? `已复用 ${providerDisplayName(embAuthProvider, true)} 密钥`
                        : `Reusing ${providerDisplayName(embAuthProvider, false)} key`}
                    </span>
                  ) : embIsLocal ? (
                    <span className="shrink-0 whitespace-nowrap rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                      {isZh ? "本地服务免密钥" : "Local · no key needed"}
                    </span>
                  ) : null}
                </div>
                <input
                  type="password"
                  value={embeddingKeyInput}
                  onChange={(e) => setEmbeddingKeyInput(e.target.value)}
                  placeholder={
                    config.embedding.hasApiKey
                      ? config.embedding.apiKeyPreview
                      : embInheritsKey && embAuthProvider
                        ? isZh
                          ? `留空则自动复用 ${providerDisplayName(embAuthProvider, true)} 密钥`
                          : `Leave blank to reuse ${providerDisplayName(embAuthProvider, false)} key`
                        : isZh
                          ? "留空则自动复用模型页的对应提供商密钥"
                          : "Leave blank to reuse provider key"
                  }
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>
                  {isZh ? "截断维度（可选）" : "Truncate dimensions (optional)"}
                </label>
                <input
                  type="number"
                  min={1}
                  max={4096}
                  value={config.embedding.dimensions}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: {
                        ...config.embedding,
                        dimensions: Number(e.target.value) || 256,
                      },
                    })
                  }
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>{isZh ? "存盘量化" : "Stored quantization"}</label>
                <SelectDropdown
                  value={config.embedding.quantization}
                  onChange={(v) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, quantization: v as "fp16" | "int8" },
                    })
                  }
                  options={[
                    { value: "int8", label: isZh ? "int8 · 体积减半（推荐）" : "int8 · half size" },
                    { value: "fp16", label: isZh ? "fp16 · 精度优先" : "fp16 · accuracy" },
                  ]}
                  buttonClassName="rounded-lg"
                />
              </div>

              <div>
                <label className={labelCls}>Query Prefix</label>
                <input
                  type="text"
                  value={config.embedding.queryPrefix}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, queryPrefix: e.target.value },
                    })
                  }
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>Doc Prefix</label>
                <input
                  type="text"
                  value={config.embedding.docPrefix}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, docPrefix: e.target.value },
                    })
                  }
                  className={inputCls}
                />
              </div>
            </>
          )}
        </div>

        {testResults.embedding && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              !testResults.embedding.ok
                ? "bg-danger/15 text-danger"
                : testResults.embedding.warning
                  ? "bg-warning/15 text-warning"
                  : "bg-success/15 text-success",
            )}
          >
            {testResults.embedding.ok && !testResults.embedding.warning ? (
              <Check size={13} className="shrink-0" />
            ) : (
              <AlertCircle size={13} className="shrink-0" />
            )}
            <span>{testResults.embedding.message}</span>
          </div>
        )}
      </section>

      {/* 3. RERANKER ENGINE */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent-2/15 text-accent-2">
              <Layers size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "Reranker 精排引擎" : "Reranker Engine"}
                </span>
                {config.reranker.provider === "local-onnx" && (
                  <span
                    className={cn(
                      "rounded px-1.5 py-0.5 text-[10.5px]",
                      localModelsCached.reranker
                        ? "bg-success/15 text-success"
                        : "bg-warning/15 text-warning",
                    )}
                  >
                    {localModelsCached.reranker
                      ? isZh
                        ? "本地模型已就绪"
                        : "Model cached"
                      : isZh
                        ? "未缓存，首次使用将拉取"
                        : "Not cached, will download"}
                  </span>
                )}
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "对融合召回的候选做交叉编码精排，显著降低同义型号误命中"
                  : "Cross-encoder rerank over fused candidates to cut near-duplicate hits"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("reranker")}
            disabled={testing !== null}
            className={actionBtnCls}
          >
            {testing === "reranker" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {isZh ? "测试连接" : "Test"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>{isZh ? "驱动模式" : "Driver"}</label>
            <SelectDropdown
              value={config.reranker.provider}
              onChange={(v) => {
                setConfig({
                  ...config,
                  reranker: { ...config.reranker, provider: v as RerankerProvider },
                });
                setPickerOpen(null);
              }}
              options={RERANKER_PROVIDER_OPTIONS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          {config.reranker.provider === "local-onnx" && (
            <>
              <div className="sm:col-span-2">
                <label className={labelCls}>{isZh ? "本地 ONNX 精排模型 ID" : "Local ONNX Model ID"}</label>
                <ModelComboBox
                  value={config.reranker.modelId}
                  onChange={(modelId) =>
                    setConfig({ ...config, reranker: { ...config.reranker, modelId } })
                  }
                  placeholder="onnx-community/gte-multilingual-reranker-base"
                  presets={LOCAL_ONNX_RERANKER_PRESETS}
                  recommendedId="onnx-community/gte-multilingual-reranker-base"
                  open={pickerOpen === "reranker"}
                  onToggleOpen={(open) => setPickerOpen(open ? "reranker" : null)}
                  filter={modelFilter.reranker}
                  onFilterChange={(v) => setModelFilter((prev) => ({ ...prev, reranker: v }))}
                  isZh={isZh}
                />
              </div>

              <div>
                <label className={labelCls}>
                  {isZh ? "推理设备 / GPU 加速" : "Inference device / GPU"}
                </label>
                <SelectDropdown
                  value={config.reranker.device ?? "cpu"}
                  onChange={(v) =>
                    setConfig({
                      ...config,
                      reranker: { ...config.reranker, device: v as OnnxDevice },
                    })
                  }
                  options={ONNX_DEVICE_OPTIONS.map((d) => ({
                    value: d.id,
                    label: isZh ? d.zh : d.en,
                  }))}
                  buttonClassName="rounded-lg"
                />
              </div>

              <div>
                <label className={labelCls}>
                  {isZh ? "HF 镜像源（可选）" : "HF endpoint (optional)"}
                </label>
                <input
                  type="url"
                  value={config.reranker.hfEndpoint}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      reranker: { ...config.reranker, hfEndpoint: e.target.value },
                    })
                  }
                  placeholder="https://hf-mirror.com"
                  className={inputCls}
                />
              </div>
            </>
          )}

          {config.reranker.provider === "rerank-api" && (
            <>
              <div>
                <label className={labelCls}>
                  {isZh ? "服务商预设" : "Service Provider Preset"}
                </label>
                <SelectDropdown
                  value={rerPresetId}
                  onChange={(nextId) => {
                    const preset = RERANKER_API_PRESETS.find((p) => p.id === nextId);
                    if (!preset) return;
                    const configuredBase =
                      preset.authProvider && inherited?.providerBaseUrls?.[preset.authProvider];
                    setConfig({
                      ...config,
                      reranker: {
                        ...config.reranker,
                        apiProvider: preset.id,
                        baseUrl:
                          preset.id === "custom"
                            ? config.reranker.baseUrl
                            : configuredBase || preset.defaultBaseUrl,
                        modelId:
                          preset.id === "custom"
                            ? config.reranker.modelId
                            : preset.defaultModel || config.reranker.modelId,
                      },
                    });
                    setPickerOpen(null);
                  }}
                  options={RERANKER_API_PRESETS.map((p) => ({
                    value: p.id,
                    label: isZh ? p.zh : p.en,
                    badge:
                      p.authProvider && hasInheritedForProvider(inherited, p.authProvider)
                        ? isZh
                          ? "已配密钥"
                          : "Key ready"
                        : undefined,
                  }))}
                  buttonClassName="rounded-lg"
                />
              </div>

              <div>
                <label className={labelCls}>{isZh ? "Reranker 模型 ID" : "Reranker Model ID"}</label>
                <ModelComboBox
                  value={config.reranker.modelId}
                  onChange={(modelId) =>
                    setConfig({ ...config, reranker: { ...config.reranker, modelId } })
                  }
                  placeholder={rerPreset.defaultModel || "BAAI/bge-reranker-v2-m3"}
                  presets={rerPreset.modelPresets}
                  recommendedId={rerPreset.defaultModel}
                  remoteModels={fetchedModels.reranker}
                  targetTag="reranker"
                  onFetch={() => void fetchRemoteModels("reranker")}
                  fetching={fetchingModels === "reranker"}
                  open={pickerOpen === "reranker"}
                  onToggleOpen={(open) => setPickerOpen(open ? "reranker" : null)}
                  filter={modelFilter.reranker}
                  onFilterChange={(v) => setModelFilter((prev) => ({ ...prev, reranker: v }))}
                  isZh={isZh}
                />
              </div>

              <div>
                <label className={labelCls}>Base URL</label>
                <input
                  type="url"
                  value={config.reranker.baseUrl}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      reranker: { ...config.reranker, baseUrl: e.target.value },
                    })
                  }
                  placeholder={rerPreset.defaultBaseUrl || "https://api.siliconflow.cn/v1"}
                  className={inputCls}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label className="truncate text-[11.5px] font-medium text-fg-secondary">
                    {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
                  </label>
                  {config.reranker.hasApiKey ? (
                    <button
                      type="button"
                      onClick={() => void saveConfig({ clearRerankerApiKey: true })}
                      className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  ) : rerInheritsKey && rerAuthProvider ? (
                    <span className="shrink-0 whitespace-nowrap rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                      {isZh
                        ? `已复用 ${providerDisplayName(rerAuthProvider, true)} 密钥`
                        : `Reusing ${providerDisplayName(rerAuthProvider, false)} key`}
                    </span>
                  ) : rerIsLocal ? (
                    <span className="shrink-0 whitespace-nowrap rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                      {isZh ? "本地服务免密钥" : "Local · no key needed"}
                    </span>
                  ) : null}
                </div>
                <input
                  type="password"
                  value={rerankerKeyInput}
                  onChange={(e) => setRerankerKeyInput(e.target.value)}
                  placeholder={
                    config.reranker.hasApiKey
                      ? config.reranker.apiKeyPreview
                      : rerInheritsKey && rerAuthProvider
                        ? isZh
                          ? `留空则自动复用 ${providerDisplayName(rerAuthProvider, true)} 密钥`
                          : `Leave blank to reuse ${providerDisplayName(rerAuthProvider, false)} key`
                        : isZh
                          ? "留空则自动复用模型页的对应提供商密钥"
                          : "Leave blank to reuse provider key"
                  }
                  className={inputCls}
                />
              </div>
            </>
          )}

          <div>
            <label className={labelCls}>
              {isZh ? "送排候选上限 topK" : "Candidates sent to reranker (topK)"}
            </label>
            <input
              type="number"
              min={4}
              max={50}
              value={config.reranker.topK}
              onChange={(e) =>
                setConfig({
                  ...config,
                  reranker: { ...config.reranker, topK: Number(e.target.value) || 16 },
                })
              }
              className={inputCls}
            />
          </div>
        </div>

        {testResults.reranker && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              !testResults.reranker.ok
                ? "bg-danger/15 text-danger"
                : testResults.reranker.warning
                  ? "bg-warning/15 text-warning"
                  : "bg-success/15 text-success",
            )}
          >
            {testResults.reranker.ok && !testResults.reranker.warning ? (
              <Check size={13} className="shrink-0" />
            ) : (
              <AlertCircle size={13} className="shrink-0" />
            )}
            <span>{testResults.reranker.message}</span>
          </div>
        )}
      </section>

      {/* 4. ASYNC SUMMARIZER — Reuses Vision Model Picker UX */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-warning/15 text-warning">
              <Sparkles size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "后台异步轻量归纳（可选）" : "Background Summarizer (Optional)"}
                </span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                  <input
                    type="checkbox"
                    checked={config.summarizer.enabled}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        summarizer: { ...config.summarizer, enabled: e.target.checked },
                      })
                    }
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  {isZh ? "启用" : "Enabled"}
                </label>
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "仅读取几 KB 交付物异步提炼用途标签与避坑笔记，不占用选型会话上下文"
                  : "Reads a few KB of delivery artifacts to derive usage tags and pitfalls, never blocking the session"}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void runTest("summarizer")}
            disabled={testing !== null}
            className={actionBtnCls}
          >
            {testing === "summarizer" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {isZh ? "测试连接" : "Test"}
          </button>
        </div>

        <div className="space-y-3">
          {/* Configured Model Picker (identical UX to Dedicated Vision Model) */}
          <div>
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="text-[11.5px] font-medium text-fg-secondary">
                {isZh ? "选择已配置模型（推荐轻量高性价比模型）" : "Select Configured Model (lightweight recommended)"}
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
              current={matchedSummarizerModel}
              thinkingLevels={[]}
              placement="auto"
              fullWidth
              emptyLabel={isZh ? "— 从已配置模型中选择归纳模型 —" : "— Select a configured summarizer model —"}
              clearLabel={isZh ? "清除已选模型" : "Clear selected model"}
              emptyMessage={
                isZh
                  ? "暂无已配置模型，请先在「模型」页添加提供商，或展开下方自定义接口"
                  : "No configured models — add a provider in Models or use custom override below"
              }
              onClear={() => {
                setConfig({
                  ...config,
                  summarizer: { ...config.summarizer, modelId: "", baseUrl: "" },
                });
              }}
              onPick={(m) => {
                setConfig({
                  ...config,
                  summarizer: {
                    ...config.summarizer,
                    provider: m.provider ?? config.summarizer.provider,
                    modelId: m.id,
                    baseUrl: "",
                  },
                });
              }}
            />

            {matchedSummarizerModel && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="font-mono text-fg-muted">
                  {config.summarizer.provider}/{config.summarizer.modelId}
                </span>
                {config.summarizer.hasApiKey ? (
                  <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                    {isZh ? "使用自定义覆盖密钥" : "Custom override key"}
                  </span>
                ) : sumInheritsKey ? (
                  <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                    {isZh
                      ? `已复用 ${providerDisplayName(config.summarizer.provider, true)} 密钥`
                      : `Reusing ${providerDisplayName(config.summarizer.provider, false)} key`}
                  </span>
                ) : sumIsLocal ? (
                  <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                    {isZh ? "本地服务免密钥" : "Local · no key needed"}
                  </span>
                ) : null}
              </div>
            )}
          </div>

          {/* Collapsible Advanced Override Drawer */}
          <div className="rounded-lg border border-line bg-panel/40">
            <button
              type="button"
              onClick={() => setSummarizerAdvancedOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-2 text-left text-[11.5px] font-medium text-fg-secondary transition hover:text-fg"
            >
              <span>
                {isZh
                  ? "高级：自定义提供商 / Base URL / API Key 覆盖或远程获取模型"
                  : "Advanced: Custom Provider / Base URL / API Key override"}
              </span>
              <ChevronDown
                size={13}
                className={cn("transition-transform", summarizerAdvancedOpen && "rotate-180")}
              />
            </button>

            {summarizerAdvancedOpen && (
              <div className="grid grid-cols-1 gap-3 border-t border-line p-3 sm:grid-cols-2">
                <div>
                  <label className={labelCls}>{isZh ? "归纳模型提供商" : "Summarizer Provider"}</label>
                  <SelectDropdown
                    value={config.summarizer.provider}
                    onChange={(nextProv) => {
                      const preset = SUMMARIZER_PROVIDER_PRESETS.find((p) => p.id === nextProv);
                      setConfig({
                        ...config,
                        summarizer: {
                          ...config.summarizer,
                          provider: nextProv,
                          modelId: preset?.defaultModel || config.summarizer.modelId,
                          baseUrl: preset?.defaultBaseUrl ?? config.summarizer.baseUrl,
                        },
                      });
                    }}
                    options={[
                      ...SUMMARIZER_PROVIDER_PRESETS.map((p) => ({
                        value: p.id,
                        label: p.label,
                        badge:
                          p.id !== "custom" && hasInheritedForProvider(inherited, p.id)
                            ? isZh
                              ? "已配密钥"
                              : "Key ready"
                            : undefined,
                      })),
                      ...(!SUMMARIZER_PROVIDER_PRESETS.some((p) => p.id === config.summarizer.provider) &&
                      config.summarizer.provider
                        ? [{ value: config.summarizer.provider, label: config.summarizer.provider }]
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
                      value={config.summarizer.modelId}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          summarizer: { ...config.summarizer, modelId: e.target.value },
                        })
                      }
                      placeholder="deepseek-chat"
                      className={inputCls}
                    />
                    <button
                      type="button"
                      onClick={() => void fetchRemoteModels("summarizer")}
                      disabled={fetchingModels !== null}
                      title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
                      className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
                    >
                      {fetchingModels === "summarizer" ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Download size={12} />
                      )}
                      {isZh ? "获取模型" : "Fetch"}
                    </button>
                  </div>
                </div>

                {pickerOpen === "summarizer" && (fetchedModels.summarizer?.length ?? 0) > 0 && (
                  <div className="rounded-lg border border-line-strong/80 bg-panel p-2 sm:col-span-2">
                    <div className="mb-1.5 flex items-center gap-2">
                      <input
                        type="text"
                        value={modelFilter.summarizer}
                        onChange={(e) =>
                          setModelFilter((prev) => ({ ...prev, summarizer: e.target.value }))
                        }
                        placeholder={
                          isZh ? "筛选模型 ID（如 deepseek / flash / mini）..." : "Filter model IDs..."
                        }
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
                      {(fetchedModels.summarizer ?? [])
                        .filter((m) =>
                          !modelFilter.summarizer.trim()
                            ? true
                            : m.id.toLowerCase().includes(modelFilter.summarizer.trim().toLowerCase()),
                        )
                        .slice(0, 60)
                        .map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            onClick={() => {
                              setConfig({
                                ...config,
                                summarizer: { ...config.summarizer, modelId: m.id },
                              });
                              setPickerOpen(null);
                            }}
                            className={cn(
                              "flex w-full items-center justify-between rounded-md px-2 py-1 text-left font-mono text-[11.5px] transition hover:bg-raised",
                              config.summarizer.modelId === m.id
                                ? "bg-accent/15 text-accent"
                                : "text-fg-secondary",
                            )}
                          >
                            <span className="truncate">{m.id}</span>
                            {m.recommended && (
                              <span className="ml-2 shrink-0 rounded bg-accent/15 px-1.5 py-0.5 font-sans text-[10px] text-accent">
                                {isZh ? "轻量推荐" : "Fast"}
                              </span>
                            )}
                          </button>
                        ))}
                    </div>
                  </div>
                )}

                <div>
                  <label className={labelCls}>
                    {isZh ? "Base URL（OpenAI 兼容，留空按提供商自动推断）" : "Base URL (Optional, auto-inferred)"}
                  </label>
                  <input
                    type="url"
                    value={config.summarizer.baseUrl}
                    onChange={(e) =>
                      setConfig({
                        ...config,
                        summarizer: { ...config.summarizer, baseUrl: e.target.value },
                      })
                    }
                    placeholder="https://api.deepseek.com/v1"
                    className={inputCls}
                  />
                </div>

                <div>
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <label className="truncate text-[11.5px] font-medium text-fg-secondary">
                      {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
                    </label>
                    {config.summarizer.hasApiKey ? (
                      <button
                        type="button"
                        onClick={() => void saveConfig({ clearSummarizerApiKey: true })}
                        className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap text-[11px] text-danger hover:underline"
                      >
                        <Trash2 size={11} />
                        {isZh ? "清除" : "Clear"}
                      </button>
                    ) : sumInheritsKey ? (
                      <span className="shrink-0 whitespace-nowrap rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                        {isZh
                          ? `已复用 ${providerDisplayName(config.summarizer.provider, true)} 密钥`
                          : `Reusing ${providerDisplayName(config.summarizer.provider, false)} key`}
                      </span>
                    ) : null}
                  </div>
                  <input
                    type="password"
                    value={summarizerKeyInput}
                    onChange={(e) => setSummarizerKeyInput(e.target.value)}
                    placeholder={
                      config.summarizer.hasApiKey
                        ? config.summarizer.apiKeyPreview
                        : isZh
                          ? `留空则自动复用 ${config.summarizer.provider} 密钥`
                          : `Leave blank to reuse ${config.summarizer.provider} key`
                    }
                    className={inputCls}
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {testResults.summarizer && (
          <div
            className={cn(
              "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
              testResults.summarizer.ok
                ? "bg-success/15 text-success"
                : "bg-danger/15 text-danger",
            )}
          >
            {testResults.summarizer.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            <span>{testResults.summarizer.message}</span>
          </div>
        )}
      </section>

      {/* 5. UNIFIED STORAGE HEALTH, VECTOR SPACES & KNOWLEDGE PACKAGES */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-success/15 text-success">
              <Wrench size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "SQLite 存储健康与维护（向量空间与离线包）" : "SQLite Storage Health, Vector Spaces & Packages"}
                </span>
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[10.5px]",
                    daemonOnline ? "bg-success/15 text-success" : "bg-warning/15 text-warning",
                  )}
                >
                  {daemonOnline
                    ? isZh
                      ? "守护进程在线"
                      : "Daemon online"
                    : isZh
                      ? "守护进程离线"
                      : "Daemon offline"}
                </span>
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "统一 1-SQL (parts-memory.db) 存公有目录与私有资产，1-Vector (parts-vectors.db) 存四类实体向量"
                  : "Unified 1-SQL (parts-memory.db) for catalog & private assets; 1-Vector (parts-vectors.db) for all entity vectors"}
              </div>
            </div>
          </div>
          {onOpenLibrary && (
            <button type="button" onClick={onOpenLibrary} className={actionBtnCls}>
              <Database size={12} />
              {isZh ? "打开统一器件库" : "Open parts library"}
            </button>
          )}
        </div>

        {!daemonOnline || !stats ? (
          <div className="rounded-lg border border-dashed border-line px-3 py-2.5 text-[11.5px] text-fg-subtle">
            {isZh
              ? "守护进程未连接，暂无法读取库体积与向量空间统计。配置仍可保存，连接恢复后自动显示。"
              : "Daemon unreachable — sizes and vector spaces are unavailable. Config still saves."}
          </div>
        ) : (
          <div className="space-y-3">
            {/* Unified Storage Metrics */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">parts-memory.db</div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {formatBytes(stats.dbBytes ?? stats.coreDbBytes)}
                </div>
                <div className="mt-0.5 text-[10px] text-fg-subtle">
                  {isZh
                    ? `${totalCatalogParts} 公有 · ${totalPrivateParts} 私有`
                    : `${totalCatalogParts} catalog · ${totalPrivateParts} private`}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">parts-vectors.db</div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {formatBytes(stats.vectorDbBytes)}
                </div>
                <div className="mt-0.5 text-[10px] text-fg-subtle">
                  {isZh
                    ? `${(stats.spaces ?? []).length} 个向量空间`
                    : `${(stats.spaces ?? []).length} vector spaces`}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "本地系列 / 模组 / 经验" : "Series / Modules / Lessons"}
                </div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {totalSeries} / {totalModules} / {totalLessons}
                </div>
                <div className="mt-0.5 text-[10px] text-fg-subtle">
                  {totalSeries > 0
                    ? isZh
                      ? "已安装离线参数包"
                      : "Offline catalog installed"
                    : isZh
                      ? "零 SQL 模式（种子向量）"
                      : "Zero-SQL (seed vectors)"}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "系列指针 / 待补向量" : "Series refs / Missing"}
                </div>
                {(() => {
                  const mb = stats.missingByEntityForActiveSpace;
                  const totalMissing =
                    mb?.total ??
                    (stats.missingVectorsForActiveSpace ?? 0) +
                      (stats.missingCatalogSeriesForActiveSpace ?? 0);
                  const gapParts: string[] = [];
                  if (mb) {
                    if (mb.part_series > 0) gapParts.push(isZh ? `系列缺 ${mb.part_series}` : `ser -${mb.part_series}`);
                    if (mb.part > 0) gapParts.push(isZh ? `常用料缺 ${mb.part}` : `part -${mb.part}`);
                    if (mb.module > 0) gapParts.push(isZh ? `模组缺 ${mb.module}` : `mod -${mb.module}`);
                    if (mb.lesson > 0) gapParts.push(isZh ? `经验缺 ${mb.lesson}` : `les -${mb.lesson}`);
                  }
                  return (
                    <>
                      <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                        {stats.seriesRefsCount ?? 0} /{" "}
                        <span className={totalMissing > 0 ? "text-warning" : "text-success"}>
                          {totalMissing}
                        </span>
                      </div>
                      <div
                        className={cn(
                          "mt-0.5 truncate text-[10px]",
                          totalMissing > 0 ? "text-warning" : "text-success",
                        )}
                        title={gapParts.join(" · ") || stats.activeSpaceId || ""}
                      >
                        {totalMissing > 0
                          ? gapParts.join(" · ") || (isZh ? `待同步 ${totalMissing} 条` : `${totalMissing} pending`)
                          : isZh
                            ? "当前空间四类已全同步"
                            : "All 4 entity types synced"}
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>

            {/* Private asset trust counts */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
              <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">
                {isZh ? "置顶" : "Pinned"} {stats.byTrust?.pinned ?? 0}
              </span>
              <span className="rounded bg-success/15 px-1.5 py-0.5 text-success">
                {isZh ? "已验证" : "Verified"} {stats.byTrust?.verified ?? 0}
              </span>
              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-warning">
                {isZh ? "待验" : "Candidate"} {stats.byTrust?.candidate ?? 0}
              </span>
              <span className="rounded bg-danger/15 px-1.5 py-0.5 text-danger">
                {isZh ? "拉黑" : "Blacklisted"} {stats.blacklisted ?? 0}
              </span>
            </div>

            {/* Lite / 0-series hint */}
            {totalSeries === 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-info/30 bg-info/10 px-3 py-2 text-[11.5px] text-info">
                <AlertCircle size={13} className="mt-0.5 shrink-0" />
                <span>
                  {isZh
                    ? "当前本地数据库无离线系列目录（0 系列）：料找料系列雷达将继续使用随包预存种子向量；私有料 / 模组 / 经验卡跟随当前所选 Embedding 模型。如需自定义重算系列向量，可点击下方「导入/合并离线参数包 (.db)」。"
                    : "No local catalog series installed (0 series): series radar continues using bundled seed vectors while private parts, modules, and lessons follow your active embedding model."}
                </span>
              </div>
            )}

            {/* Unified Reindex Live Progress Card */}
            {activeReindexJob && activeReindexJob.status !== "idle" && (
              <div
                className={cn(
                  "rounded-lg border px-3 py-2.5 text-[11.5px]",
                  activeReindexJob.status === "error"
                    ? "border-danger/40 bg-danger/10 text-danger"
                    : activeReindexJob.status === "done"
                      ? "border-success/40 bg-success/10 text-success"
                      : "border-accent/40 bg-accent/10 text-fg",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 font-medium">
                    {activeReindexJob.status === "running" && (
                      <Loader2 size={12} className="animate-spin text-accent" />
                    )}
                    {activeReindexJob.status === "running"
                      ? isZh
                        ? `正在同步全部向量空间 · 当前阶段：${phaseLabel(activeReindexJob.phase)}`
                        : `Syncing all vector spaces · phase: ${phaseLabel(activeReindexJob.phase)}`
                      : activeReindexJob.status === "done"
                        ? isZh
                          ? "当前模型全部向量空间已同步完成（已自动切换为当前推理空间）"
                          : "Unified vector space synced & activated"
                        : isZh
                          ? `向量同步失败：${activeReindexJob.error ?? "未知错误"}`
                          : `Vector sync failed: ${activeReindexJob.error ?? "unknown"}`}
                  </span>
                  <span className="font-mono text-[11px]">
                    {activeReindexJob.done}/{activeReindexJob.total}
                    {isZh
                      ? `（新算 ${activeReindexJob.embedded} · 复用 ${activeReindexJob.skipped}）`
                      : ` (new ${activeReindexJob.embedded} · reused ${activeReindexJob.skipped})`}
                    {activeReindexJob.elapsedMs
                      ? ` · ${(activeReindexJob.elapsedMs / 1000).toFixed(1)}s`
                      : ""}
                  </span>
                </div>

                {activeReindexJob.total > 0 && (
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-raised">
                    <div
                      className="h-full bg-accent transition-all"
                      style={{
                        width: `${Math.min(100, Math.round((activeReindexJob.done / activeReindexJob.total) * 100))}%`,
                      }}
                    />
                  </div>
                )}

                {activeReindexJob.breakdown && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                    {(
                      [
                        ["part", isZh ? "私有料" : "Parts"],
                        ["module", isZh ? "模组" : "Modules"],
                        ["lesson", isZh ? "经验卡" : "Lessons"],
                        ["part_series", isZh ? "系列" : "Series"],
                      ] as const
                    ).map(([key, label]) => {
                      const b = activeReindexJob.breakdown?.[key];
                      if (!b) return null;
                      return (
                        <span
                          key={key}
                          className="rounded border border-line/70 bg-panel/70 px-1.5 py-0.5 text-fg-secondary"
                        >
                          {label} {b.done}/{b.total}
                        </span>
                      );
                    })}
                  </div>
                )}

                {activeReindexJob.seriesNote && (
                  <div className="mt-1.5 text-[11px] opacity-85">{activeReindexJob.seriesNote}</div>
                )}
              </div>
            )}

            {/* Vector Space List & Switcher */}
            <div>
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-medium text-fg-secondary">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>
                    {isZh
                      ? "向量空间管理（按当前 Embedding 模型标出可用状态与四类覆盖）"
                      : "Vector spaces (compatibility vs current Embedding model & 4-entity coverage)"}
                  </span>
                  <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10px] font-normal text-fg-muted">
                    {config.embedding.provider === "disabled"
                      ? isZh
                        ? "当前模型：Lite 零模型"
                        : "Current: Lite (disabled)"
                      : `${config.embedding.modelId} · ${config.embedding.dimensions}d · ${config.embedding.quantization}`}
                  </span>
                </div>
                {config.activeSpaceId && (
                  <button
                    type="button"
                    disabled={saving || switchingSpaceId !== null}
                    onClick={() => void handleResetAutoSpace()}
                    className="flex items-center gap-1 text-[11px] font-normal text-fg-subtle hover:text-fg hover:underline disabled:opacity-50"
                  >
                    {switchingSpaceId === "__auto__" && <Loader2 size={10} className="animate-spin" />}
                    {isZh ? "恢复自动选择" : "Reset auto"}
                  </button>
                )}
              </div>

              {spaceBanner && (
                <div
                  className={cn(
                    "mb-2 flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]",
                    spaceBanner.ok
                      ? "border-success/35 bg-success/10 text-success"
                      : "border-danger/35 bg-danger/10 text-danger",
                  )}
                >
                  <span className="flex items-center gap-1.5">
                    {spaceBanner.ok ? <Check size={12} /> : <AlertCircle size={12} />}
                    <span>{spaceBanner.text}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setSpaceBanner(null)}
                    className="shrink-0 opacity-70 hover:opacity-100"
                    aria-label={isZh ? "关闭提示" : "Dismiss"}
                  >
                    <X size={12} />
                  </button>
                </div>
              )}

              {(stats.spaces ?? []).length === 0 ? (
                <div className="rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-subtle">
                  {isZh ? "尚无向量空间（可点击下方「恢复默认种子向量」或同步新建）" : "No vector space yet"}
                </div>
              ) : (
                <div className="space-y-2">
                  {(stats.spaces ?? []).map((sp) => {
                    const effectiveActiveId = stats.activeSpaceId || config.activeSpaceId;
                    const isActive = sp.space_id === effectiveActiveId;
                    const isManuallyPinned = Boolean(config.activeSpaceId && config.activeSpaceId === sp.space_id);
                    const seriesVecs = sp.series_vectors ?? 0;
                    const partVecs = sp.part_vectors ?? sp.vectors ?? 0;
                    const moduleVecs = sp.module_vectors ?? 0;
                    const lessonVecs = sp.lesson_vectors ?? 0;
                    const miss = sp.missing;
                    const missingTotal = miss?.total ?? 0;

                    const isLite = config.embedding.provider === "disabled";
                    const sameProvider = sp.provider === config.embedding.provider;
                    const sameModel = sp.model_id === config.embedding.modelId;
                    const sameDim = Number(config.embedding.dimensions) === sp.dim;
                    const sameQuant = config.embedding.quantization === sp.quant;
                    const isFullMatch = !isLite && sameProvider && sameModel && sameDim;
                    const canAlignConfig =
                      sp.provider === "local-onnx" || sp.provider === "openai-compatible";

                    const providerLabel =
                      sp.provider === "local-onnx"
                        ? isZh
                          ? "本地 ONNX"
                          : "Local ONNX"
                        : sp.provider === "openai-compatible"
                          ? isZh
                            ? "外部 API"
                            : "External API"
                          : sp.provider || "unknown";

                    const updatedText = sp.last_used_at
                      ? new Date(sp.last_used_at).toLocaleString(isZh ? "zh-CN" : "en-US", {
                          month: "2-digit",
                          day: "2-digit",
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : "";

                    let compatBadge: { text: string; cls: string };
                    let compatExplain: string;
                    if (isLite) {
                      if (seriesVecs > 0) {
                        compatBadge = {
                          text: isZh ? "Lite 雷达可用" : "Lite radar ready",
                          cls: "bg-info/15 text-info",
                        };
                        compatExplain = isZh
                          ? "Lite 零模型模式下可直接驱动免模型「料找料雷达」；开启上方 Embedding 后可用于自由文本 RAG。"
                          : "Ready for 0-model series radar in Lite mode; enable Embedding above for free-text RAG.";
                      } else {
                        compatBadge = {
                          text: isZh ? "未启用" : "Idle",
                          cls: "bg-raised text-fg-subtle",
                        };
                        compatExplain = isZh
                          ? "不含系列向量，当前 Lite 模式下不会被调用。"
                          : "Contains no series vectors; unused in Lite mode.";
                      }
                    } else if (isFullMatch) {
                      compatBadge = {
                        text: isZh ? "完全可用 · 匹配当前模型" : "Ready · Matches current model",
                        cls: "bg-success/15 text-success",
                      };
                      compatExplain = sameQuant
                        ? isZh
                          ? "语义 RAG 检索、同品类选型雷达、模组与经验召回均可直接使用此空间。"
                          : "Fully usable for hybrid RAG, series radar, modules, and lessons."
                        : isZh
                          ? `与当前模型维度一致（${sp.dim}d，量化为 ${sp.quant}），语义检索与雷达均可直接复用。`
                          : `Matches ${sp.dim}d (${sp.quant} quantization); directly reusable for RAG & radar.`;
                    } else {
                      compatBadge = {
                        text: isZh ? "仅雷达可用 · 配置不一致" : "Radar only · Config mismatch",
                        cls: "bg-warning/15 text-warning",
                      };
                      const diffReason = !sameProvider
                        ? isZh
                          ? `提供方不同（空间为 ${providerLabel}）`
                          : `provider differs (${providerLabel})`
                        : !sameModel
                          ? isZh
                            ? `模型不同（空间为 ${sp.model_id}）`
                            : `model differs (${sp.model_id})`
                          : isZh
                            ? `维度不同（空间 ${sp.dim}d · ${sp.quant} vs 当前 ${config.embedding.dimensions}d · ${config.embedding.quantization}）`
                            : `dim differs (${sp.dim}d vs ${config.embedding.dimensions}d)`;
                      compatExplain = isZh
                        ? `${diffReason}：无法直接给当前模型做文本 RAG，仅可用于免模型雷达；点右侧「对齐配置并切换」可一键同步上方配置。`
                        : `${diffReason}: radar only until Embedding settings match. Use "Align & switch" to sync.`;
                    }

                    const covPill = (
                      label: string,
                      have: number,
                      total: number,
                      missCount?: number,
                    ) => {
                      const gap = missCount ?? Math.max(0, total - have);
                      const complete = total > 0 && gap === 0;
                      const incomplete = total > 0 && gap > 0;
                      return (
                        <span
                          className={cn(
                            "rounded px-1.5 py-0.5 font-mono text-[10.5px]",
                            incomplete
                              ? "border border-warning/35 bg-warning/12 text-warning"
                              : complete
                                ? "bg-success/12 text-success"
                                : "bg-raised text-fg-muted",
                          )}
                        >
                          {label} {have}/{total}
                          {incomplete
                            ? isZh
                              ? ` · 缺${gap}`
                              : ` (-${gap})`
                            : complete
                              ? " ✓"
                              : ""}
                        </span>
                      );
                    };

                    const isSwitchingThis = switchingSpaceId === sp.space_id;
                    const isDeletingThis = deletingSpaceId === sp.space_id;
                    const isConfirmingDelete = confirmDeleteSpaceId === sp.space_id;

                    return (
                      <div
                        key={sp.space_id}
                        className={cn(
                          "rounded-xl border px-3 py-2.5 text-[11.5px] transition",
                          isActive
                            ? "border-accent/55 bg-accent/10"
                            : "border-line bg-panel/60 hover:border-line-strong/80",
                        )}
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            {/* Row 1: Model, Provider, Dim/Quant, Size, Timestamp */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="truncate font-mono text-[12px] font-semibold text-fg"
                                title={sp.space_id}
                              >
                                {sp.model_id || sp.space_id}
                              </span>
                              <span className="rounded bg-raised px-1.5 py-px text-[10px] text-fg-muted">
                                {providerLabel}
                              </span>
                              <span className="rounded bg-raised px-1.5 py-px font-mono text-[10.5px] text-fg-secondary">
                                {sp.dim}d · {sp.quant}
                              </span>
                              {typeof sp.blob_bytes === "number" && (
                                <span className="font-mono text-[10.5px] text-fg-subtle">
                                  {formatBytes(sp.blob_bytes)}
                                </span>
                              )}
                              {updatedText && (
                                <span className="text-[10px] text-fg-faint">{updatedText}</span>
                              )}
                            </div>

                            {/* Row 2: Compatibility Status & Plain-Language Explanation */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className={cn("rounded px-1.5 py-0.5 text-[10.5px] font-medium", compatBadge.cls)}>
                                {compatBadge.text}
                              </span>
                              {isActive && (
                                <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] text-accent">
                                  {isManuallyPinned
                                    ? isZh
                                      ? "手动锁定"
                                      : "Pinned"
                                    : isZh
                                      ? "自动选中"
                                      : "Auto-selected"}
                                </span>
                              )}
                              <span className="text-[11px] text-fg-muted">{compatExplain}</span>
                            </div>

                            {/* Row 3: 4-Entity Coverage Pills + Quick Fill Gap */}
                            <div className="flex flex-wrap items-center gap-1.5">
                              {covPill(isZh ? "系列" : "Series", seriesVecs, totalSeries, miss?.part_series)}
                              {covPill(isZh ? "常用料" : "Parts", partVecs, totalPrivateParts, miss?.part)}
                              {covPill(isZh ? "模组" : "Modules", moduleVecs, totalModules, miss?.module)}
                              {covPill(isZh ? "经验卡" : "Lessons", lessonVecs, totalLessons, miss?.lesson)}
                              {isFullMatch && missingTotal > 0 && activeReindexJob?.status !== "running" && (
                                <button
                                  type="button"
                                  disabled={maintaining !== null}
                                  onClick={() => void runMaintenance("unified_reindex")}
                                  className="btn-press inline-flex items-center gap-1 rounded border border-accent/45 bg-accent/12 px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
                                >
                                  <Sparkles size={10} />
                                  {isZh ? `一键补齐 (+${missingTotal})` : `Fill gaps (+${missingTotal})`}
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Right Actions Column */}
                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            {isActive ? (
                              <span className="inline-flex items-center gap-1 rounded-lg bg-accent/18 px-2.5 py-1 text-[11px] font-medium text-accent">
                                <Check size={12} />
                                {isZh ? "当前推理中" : "Active"}
                              </span>
                            ) : isFullMatch || isLite ? (
                              <button
                                type="button"
                                disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                                onClick={() => void handleSwitchSpace(sp, false)}
                                className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/50 bg-accent/12 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
                              >
                                {isSwitchingThis && <Loader2 size={11} className="animate-spin" />}
                                {isZh ? "切到此空间" : "Use space"}
                              </button>
                            ) : (
                              <>
                                {canAlignConfig && (
                                  <button
                                    type="button"
                                    disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                                    onClick={() => void handleSwitchSpace(sp, true)}
                                    title={
                                      isZh
                                        ? `同步上方 Embedding 配置为 ${sp.model_id} · ${sp.dim}d · ${sp.quant} 并立即切换`
                                        : `Align Embedding config to ${sp.dim}d · ${sp.quant} and switch`
                                    }
                                    className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/50 bg-accent/15 px-2.5 py-1 text-[11px] font-medium text-accent transition hover:bg-accent/24 disabled:opacity-50"
                                  >
                                    {isSwitchingThis && <Loader2 size={11} className="animate-spin" />}
                                    {isZh ? "对齐配置并切换" : "Align & switch"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={saving || switchingSpaceId !== null || deletingSpaceId !== null}
                                  onClick={() => void handleSwitchSpace(sp, false)}
                                  title={
                                    isZh
                                      ? "保持上方 Embedding 配置不变，仅将此空间用于免模型雷达"
                                      : "Keep current Embedding settings; use this space for radar only"
                                  }
                                  className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[10.5px] text-fg-secondary transition hover:border-line-strong hover:text-fg disabled:opacity-50"
                                >
                                  {isZh ? "仅切雷达" : "Radar only"}
                                </button>
                              </>
                            )}

                            {!isActive && (
                              isConfirmingDelete ? (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={isDeletingThis}
                                    onClick={() => void handleDeleteSpace(sp)}
                                    className="btn-press inline-flex items-center gap-1 rounded-lg border border-danger/55 bg-danger/15 px-2 py-1 text-[10.5px] font-medium text-danger transition hover:bg-danger/25 disabled:opacity-50"
                                  >
                                    {isDeletingThis && <Loader2 size={10} className="animate-spin" />}
                                    {isZh ? "确认删除" : "Confirm"}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isDeletingThis}
                                    onClick={() => setConfirmDeleteSpaceId(null)}
                                    className="rounded-lg border border-line bg-panel px-2 py-1 text-[10.5px] text-fg-subtle hover:text-fg"
                                  >
                                    {isZh ? "取消" : "Cancel"}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  disabled={deletingSpaceId !== null || switchingSpaceId !== null}
                                  onClick={() => setConfirmDeleteSpaceId(sp.space_id)}
                                  title={isZh ? "删除此闲置向量空间并释放磁盘" : "Delete this vector space"}
                                  className="btn-press rounded-lg border border-line-strong/70 bg-panel p-1 text-fg-subtle transition hover:border-danger/50 hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                                >
                                  <Trash2 size={12} />
                                </button>
                              )
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className={labelCls}>
              {isZh ? "最大保留向量空间数" : "Max retained vector spaces"}
            </label>
            <input
              type="number"
              min={1}
              max={10}
              value={config.maxVectorSpaces}
              onChange={(e) =>
                setConfig({ ...config, maxVectorSpaces: Number(e.target.value) || 2 })
              }
              className={inputCls}
            />
          </div>
        </div>

        {/* Unified 1-Button Reindex + Maintenance Actions */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {/* Unified 1-button split control: Sync / Rebuild All Vector Spaces + dropdown Force Rebuild */}
          <div ref={reindexMenuRef} className="relative inline-flex items-stretch">
            <button
              type="button"
              disabled={
                maintaining !== null ||
                !daemonOnline ||
                activeReindexJob?.status === "running" ||
                config.embedding.provider === "disabled"
              }
              onClick={() => void runMaintenance("unified_reindex")}
              title={
                config.embedding.provider === "disabled"
                  ? isZh
                    ? "Lite 模式未启用 Embedding 模型，请先切换到本地 ONNX 或外部 API"
                    : "Enable local-onnx or external API embedding first"
                  : undefined
              }
              className="btn-press flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-l-lg border border-accent/50 bg-accent/15 px-3 py-1.5 text-[11.5px] font-medium text-accent transition hover:bg-accent/22 disabled:opacity-50"
            >
              {maintaining === "unified_reindex" ||
              maintaining === "unified_reindex_force" ||
              activeReindexJob?.status === "running" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Sparkles size={12} />
              )}
              {isZh ? "同步/重建当前模型全部向量空间" : "Sync / Rebuild All Vector Spaces"}
            </button>
            <button
              type="button"
              aria-label={isZh ? "更多向量重建选项" : "More rebuild options"}
              aria-expanded={reindexMenuOpen}
              disabled={
                maintaining !== null ||
                !daemonOnline ||
                activeReindexJob?.status === "running" ||
                config.embedding.provider === "disabled"
              }
              onClick={() => setReindexMenuOpen((v) => !v)}
              className="btn-press flex shrink-0 items-center justify-center rounded-r-lg border border-l-0 border-accent/50 bg-accent/15 px-2 text-accent transition hover:bg-accent/22 disabled:opacity-50"
            >
              <ChevronDown size={13} className={cn("transition-transform", reindexMenuOpen && "rotate-180")} />
            </button>

            {reindexMenuOpen && (
              <div className="panel-pop glass-popover absolute left-0 top-full z-40 mt-1.5 min-w-[220px] rounded-xl border border-line-strong/85 p-1 shadow-lg">
                <button
                  type="button"
                  onClick={() => void runMaintenance("unified_reindex_force")}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                >
                  <RefreshCw size={12} className="text-warning" />
                  <div>
                    <div className="font-medium text-fg">
                      {isZh ? "全量重算（覆盖已有向量）" : "Force full rebuild"}
                    </div>
                    <div className="text-[10.5px] text-fg-subtle">
                      {isZh
                        ? "忽略已有向量，重新计算四类实体全部嵌入"
                        : "Recomputes all 4 entity types from scratch"}
                    </div>
                  </div>
                </button>
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => void runMaintenance("prune_spaces")}
            className={actionBtnCls}
          >
            {maintaining === "prune_spaces" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Layers size={12} />
            )}
            {isZh ? "清理闲置空间" : "Prune idle spaces"}
          </button>

          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => void runMaintenance("compact")}
            className={actionBtnCls}
          >
            {maintaining === "compact" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Wrench size={12} />
            )}
            {isZh ? "压缩整理数据库" : "Compact databases"}
          </button>

          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => void runMaintenance("restore_seed")}
            className={actionBtnCls}
          >
            {maintaining === "restore_seed" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <RotateCcw size={12} />
            )}
            {isZh ? "恢复默认种子向量" : "Restore seed vectors"}
          </button>
        </div>

        {/* Knowledge Package Diff-Merge & Private Backup Row */}
        <div className="mt-3 border-t border-line pt-3">
          <div className="mb-2 text-[11.5px] font-medium text-fg-secondary">
            {isZh ? "离线参数包差量合并与私有资产备份" : "Offline Package Diff-Merge & Private Backup"}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={mergeFileInputRef}
              type="file"
              accept=".db,.sqlite,.sqlite3"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleMergePackageFile(file);
              }}
            />
            <button
              type="button"
              disabled={maintaining !== null || !daemonOnline}
              onClick={() => mergeFileInputRef.current?.click()}
              className={actionBtnCls}
            >
              {maintaining === "merge_package" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Upload size={12} />
              )}
              {isZh ? "导入/合并离线参数包 (.db)" : "Import / Diff-Merge Package (.db)"}
            </button>

            <button
              type="button"
              disabled={maintaining !== null || !daemonOnline}
              onClick={() => void handleExportPrivate()}
              className={actionBtnCls}
            >
              {maintaining === "export_private" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Download size={12} />
              )}
              {isZh ? "导出私有资产备份 (.db)" : "Export Private Backup (.db)"}
            </button>
          </div>

          {mergeResult && (
            <div
              className={cn(
                "mt-2.5 rounded-lg border px-3 py-2 text-[11.5px]",
                mergeResult.ok
                  ? "border-success/35 bg-success/10 text-success"
                  : "border-danger/35 bg-danger/10 text-danger",
              )}
            >
              {mergeResult.ok ? (
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 font-medium">
                    <Check size={13} />
                    <span>
                      {isZh
                        ? `参数包差量合并完成${mergeResult.filename ? `（${mergeResult.filename}）` : ""}`
                        : `Package merged${mergeResult.filename ? ` (${mergeResult.filename})` : ""}`}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px]">
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "新增" : "Inserted"} {mergeResult.insertedParts ?? 0}
                    </span>
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "更新" : "Updated"} {mergeResult.updatedParts ?? 0}
                    </span>
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "跳过" : "Skipped"} {mergeResult.skippedParts ?? 0}
                    </span>
                    <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                      {isZh ? "保留/合并私有" : "Private kept/merged"} {mergeResult.mergedPrivateParts ?? 0}
                    </span>
                    {(mergeResult.mergedSeries ?? 0) > 0 && (
                      <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                        {isZh ? "系列" : "Series"} {mergeResult.mergedSeries}
                      </span>
                    )}
                    {(mergeResult.mergedModules ?? 0) > 0 && (
                      <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                        {isZh ? "模组" : "Modules"} {mergeResult.mergedModules}
                      </span>
                    )}
                    {(mergeResult.mergedLessons ?? 0) > 0 && (
                      <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                        {isZh ? "经验卡" : "Lessons"} {mergeResult.mergedLessons}
                      </span>
                    )}
                    {(mergeResult.mergedVectors ?? 0) > 0 && (
                      <span className="rounded bg-panel/70 px-1.5 py-0.5 text-fg-secondary">
                        {isZh ? "向量" : "Vectors"} {mergeResult.mergedVectors}
                      </span>
                    )}
                  </div>
                </div>
              ) : (
                <div className="flex items-center gap-1.5">
                  <AlertCircle size={13} />
                  <span>{mergeResult.error || (isZh ? "合并失败" : "Merge failed")}</span>
                </div>
              )}
            </div>
          )}

          {exportResult && (
            <div
              className={cn(
                "mt-2.5 flex flex-wrap items-center gap-1.5 rounded-lg border px-3 py-2 text-[11.5px]",
                exportResult.ok
                  ? "border-success/35 bg-success/10 text-success"
                  : "border-danger/35 bg-danger/10 text-danger",
              )}
            >
              {exportResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
              {exportResult.ok ? (
                <span>
                  {isZh
                    ? `已导出 ${exportResult.filename || "parts-private-backup.db"}（${formatBytes(exportResult.bytes)} · 私有料 ${exportResult.counts?.parts ?? 0} · 手册事实 ${exportResult.counts?.facts ?? 0} · 模组 ${exportResult.counts?.modules ?? 0} · 经验卡 ${exportResult.counts?.lessons ?? 0}）`
                    : `Exported ${exportResult.filename || "parts-private-backup.db"} (${formatBytes(exportResult.bytes)} · ${exportResult.counts?.parts ?? 0} parts, ${exportResult.counts?.modules ?? 0} modules, ${exportResult.counts?.lessons ?? 0} lessons)`}
                </span>
              ) : (
                <span>{exportResult.error || (isZh ? "导出失败" : "Export failed")}</span>
              )}
            </div>
          )}
        </div>
      </section>

      {/* UNIFIED SAVE */}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void saveConfig()}
          disabled={saving}
          className="btn-press flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-1.5 text-[12.5px] font-medium text-primary-fg shadow-sm transition hover:bg-primary-hover disabled:opacity-55"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <Check size={13.5} />}
          {saving
            ? isZh
              ? "保存中..."
              : "Saving..."
            : isZh
              ? "保存配置"
              : "Save"}
        </button>
      </div>

      {configPath && (
        <div className="text-[11px] text-fg-faint">
          {isZh ? "配置文件：" : "Config file: "}
          <code className="font-mono text-fg-subtle">{configPath}</code>
        </div>
      )}
    </div>
  );
}
