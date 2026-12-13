"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  Database,
  Layers,
  Loader2,
  Play,
  Sparkles,
  Trash2,
  Wrench,
} from "lucide-react";
import { ConfigPresetsBar, type ConfigPresetItem } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import { SelectDropdown } from "./SelectDropdown";
import { cn } from "@/lib/utils";

type EmbeddingProvider = "disabled" | "local-onnx" | "openai-compatible";
type RerankerProvider = "disabled" | "local-onnx" | "rerank-api";
type OnnxDevice = "auto" | "cpu" | "dml" | "cuda" | "coreml";
type TrustLevel = "candidate" | "verified";

interface MemoryConfigView {
  enabled: boolean;
  autoIngestOnSelectionFinalize: boolean;
  defaultTrustOnIngest: TrustLevel;
  rerankSearchParts: boolean;
  maxVectorSpaces: number;
  activeSpaceId: string;
  embedding: {
    provider: EmbeddingProvider;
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

interface MemorySpaceInfo {
  space_id: string;
  provider: string;
  model_id: string;
  dim: number;
  quant: string;
  vectors: number;
  entity_vectors?: number;
  series_vectors?: number;
  last_used_at: number;
  created_at: number;
}

interface CatalogReindexJobView {
  status: "idle" | "running" | "done" | "error";
  spaceId?: string;
  total: number;
  done: number;
  embedded: number;
  skipped: number;
  elapsedMs?: number;
  error?: string;
}

interface MemoryStatsView {
  memoryDir?: string;
  coreDbPath?: string;
  vectorDbPath?: string;
  coreDbBytes?: number;
  vectorDbBytes?: number;
  totalBytes?: number;
  totalParts?: number;
  byTrust?: Record<string, number>;
  blacklisted?: number;
  spaces?: MemorySpaceInfo[];
  activeSpaceId?: string;
  configuredSpaceId?: string;
  missingVectorsForActiveSpace?: number;
  seriesRefsCount?: number;
  catalogDbPath?: string;
  catalogDbBytes?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  missingCatalogSeriesForActiveSpace?: number;
  catalogReindexJob?: CatalogReindexJobView;
}

interface LocalModelsCached {
  embedding: boolean;
  reranker: boolean;
  cacheDir: string;
}

interface TestResult {
  ok: boolean;
  message: string;
}

const EMBEDDING_PROVIDER_OPTIONS: ReadonlyArray<{ id: EmbeddingProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（仅关键词 FTS5 检索）", en: "Disabled (keyword FTS5 only)" },
  { id: "local-onnx", zh: "本地 ONNX（离线可用）", en: "Local ONNX (offline)" },
  { id: "openai-compatible", zh: "外部 OpenAI 兼容（vLLM / 云端）", en: "OpenAI-compatible (vLLM / cloud)" },
];

const RERANKER_PROVIDER_OPTIONS: ReadonlyArray<{ id: RerankerProvider; zh: string; en: string }> = [
  { id: "disabled", zh: "关闭（按融合得分排序）", en: "Disabled (fusion score only)" },
  { id: "local-onnx", zh: "本地 ONNX 精排", en: "Local ONNX reranker" },
  { id: "rerank-api", zh: "外部 Rerank API", en: "External rerank API" },
];

const ONNX_DEVICE_OPTIONS: ReadonlyArray<{ id: OnnxDevice; zh: string; en: string }> = [
  { id: "cpu", zh: "CPU（q4/q8 量化默认推荐）", en: "CPU (recommended for q4/q8)" },
  { id: "auto", zh: "自动（fp16 走 GPU，q4/q8 走 CPU）", en: "Auto (GPU for fp16, CPU for q4/q8)" },
  { id: "dml", zh: "GPU · DirectML（Windows 独显/核显免装驱动）", en: "GPU · DirectML (Windows)" },
  { id: "cuda", zh: "GPU · CUDA（需环境支持 CUDA EP）", en: "GPU · CUDA" },
  { id: "coreml", zh: "GPU · CoreML（macOS Apple Silicon）", en: "GPU · CoreML (macOS)" },
];

const DIMENSION_OPTIONS = ["256", "512", "768", "custom"] as const;

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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

  // Draft input fields for secrets (empty = keep existing)
  const [embeddingKeyInput, setEmbeddingKeyInput] = useState("");
  const [rerankerKeyInput, setRerankerKeyInput] = useState("");
  const [summarizerKeyInput, setSummarizerKeyInput] = useState("");

  const [testing, setTesting] = useState<"embedding" | "reranker" | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<"embedding" | "reranker", TestResult>>>({});
  const [maintaining, setMaintaining] = useState<string | null>(null);
  const [customDim, setCustomDim] = useState(false);

  const applyServerView = useCallback((raw: unknown) => {
    const wrapped = raw as {
      data?: {
        config?: MemoryConfigView;
        presets?: ConfigPresetItem[];
        activePresetId?: string | null;
        localModelsCached?: LocalModelsCached;
        stats?: MemoryStatsView | null;
        daemonOnline?: boolean;
        configPath?: string;
      };
      config?: MemoryConfigView;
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
      setCustomDim(![256, 512, 768].includes(payload.config.embedding.dimensions));
    }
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
  }, [load]);

  // Tier 3 从本地 SQL 重建系列向量进行中时，每 1.5s 轮询进度条
  useEffect(() => {
    if (stats?.catalogReindexJob?.status !== "running") return;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const res = await fetch(`/api/memory/actions`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "catalog_reindex_status" }),
          });
          const data = (await res.json().catch(() => ({}))) as { job?: CatalogReindexJobView };
          if (data.job) {
            setStats((prev) => (prev ? { ...prev, catalogReindexJob: data.job } : prev));
            if (data.job.status !== "running") {
              await load();
            }
          }
        } catch {
          // ignore transient poll errors
        }
      })();
    }, 1500);
    return () => clearInterval(timer);
  }, [stats?.catalogReindexJob?.status, load]);

  const buildUpdatePayload = (
    patch?: Partial<{
      clearEmbeddingApiKey: boolean;
      clearRerankerApiKey: boolean;
      clearSummarizerApiKey: boolean;
      activeSpaceId: string;
    }>,
  ) => {
    if (!config) return null;
    return {
      activePresetId,
      enabled: config.enabled,
      autoIngestOnSelectionFinalize: config.autoIngestOnSelectionFinalize,
      defaultTrustOnIngest: config.defaultTrustOnIngest,
      rerankSearchParts: config.rerankSearchParts,
      maxVectorSpaces: config.maxVectorSpaces,
      activeSpaceId: patch && "activeSpaceId" in patch ? patch.activeSpaceId : config.activeSpaceId,
      embedding: {
        provider: config.embedding.provider,
        modelId: config.embedding.modelId,
        baseUrl: config.embedding.baseUrl,
        dimensions: config.embedding.dimensions,
        queryPrefix: config.embedding.queryPrefix,
        docPrefix: config.embedding.docPrefix,
        hfEndpoint: config.embedding.hfEndpoint,
        quantization: config.embedding.quantization,
        device: config.embedding.device ?? "cpu",
        ...(embeddingKeyInput.trim() ? { apiKey: embeddingKeyInput.trim() } : {}),
        ...(patch?.clearEmbeddingApiKey ? { clearApiKey: true } : {}),
      },
      reranker: {
        provider: config.reranker.provider,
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
    }>,
  ) => {
    const body = buildUpdatePayload(patch);
    if (!body) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/settings/memory`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        applyServerView(await res.json());
        onFeedback?.(isZh ? "已保存物料记忆 / RAG 配置（立即生效）" : "Saved parts memory / RAG config");
      } else {
        onFeedback?.(isZh ? "保存失败" : "Save failed");
      }
    } finally {
      setSaving(false);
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

  const runTest = async (kind: "embedding" | "reranker") => {
    if (!config) return;
    setTesting(kind);
    try {
      const current =
        kind === "embedding"
          ? {
              ...config.embedding,
              ...(embeddingKeyInput.trim() ? { apiKey: embeddingKeyInput.trim() } : {}),
            }
          : {
              ...config.reranker,
              ...(rerankerKeyInput.trim() ? { apiKey: rerankerKeyInput.trim() } : {}),
            };
      const res = await fetch(`/api/settings/memory`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: kind === "embedding" ? "test_embedding" : "test_reranker",
          [kind]: current,
        }),
      });
      const raw = (await res.json()) as {
        data?: {
          ok?: boolean;
          latencyMs?: number;
          detectedDim?: number;
          error?: string;
          daemonOffline?: boolean;
        };
        ok?: boolean;
        latencyMs?: number;
        detectedDim?: number;
        error?: string;
        daemonOffline?: boolean;
      };
      const payload = raw.data ?? raw;
      const message = payload.ok
        ? isZh
          ? `成功 · ${payload.latencyMs ?? 0} ms${payload.detectedDim ? ` · 探测维度 ${payload.detectedDim}` : ""}`
          : `OK · ${payload.latencyMs ?? 0} ms${payload.detectedDim ? ` · dim ${payload.detectedDim}` : ""}`
        : payload.error || (isZh ? "测试失败" : "Test failed");
      setTestResults((prev) => ({ ...prev, [kind]: { ok: Boolean(payload.ok), message } }));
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
    action: "reindex" | "compact" | "prune_spaces" | "catalog_reindex" | "catalog_reindex_force",
  ) => {
    setMaintaining(action);
    try {
      // 从本地 SQL 生成/重建向量前先自动保存当前表单配置，防止改完模型/GPU/维度忘点保存导致还是老配置
      if (action === "catalog_reindex" || action === "catalog_reindex_force") {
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
      const apiAction = action === "catalog_reindex_force" ? "catalog_reindex" : action;
      const res = await fetch(`/api/memory/actions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: apiAction,
          maxSpaces: config?.maxVectorSpaces,
          ...(apiAction === "catalog_reindex"
            ? { rebuildSeries: true, force: action === "catalog_reindex_force" }
            : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        daemonOffline?: boolean;
        error?: string;
        job?: CatalogReindexJobView;
      };
      if (data.ok) {
        onFeedback?.(
          apiAction === "catalog_reindex"
            ? isZh
              ? `已启动本地 SQL 系列向量${action === "catalog_reindex_force" ? "全量重算" : "增量生成"}（共 ${data.job?.total ?? 0} 个系列）`
              : `Catalog series ${action === "catalog_reindex_force" ? "full rebuild" : "reindex"} started (${data.job?.total ?? 0} series)`
            : action === "reindex"
              ? isZh
                ? "已触发重建私有物料缺失向量"
                : "Reindex started"
              : action === "compact"
                ? isZh
                  ? "数据库已压缩整理"
                  : "Database compacted"
                : isZh
                  ? "闲置向量空间已清理"
                  : "Idle vector spaces pruned",
        );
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
      setConfig({
        ...config,
        embedding: {
          ...config.embedding,
          provider: "openai-compatible",
          baseUrl: config.embedding.baseUrl || "http://127.0.0.1:8000/v1",
          modelId:
            config.embedding.provider === "openai-compatible" && config.embedding.modelId
              ? config.embedding.modelId
              : "Qwen/Qwen3-Embedding-4B",
          quantization: "fp16",
        },
        reranker: {
          ...config.reranker,
          provider: "rerank-api",
          baseUrl: config.reranker.baseUrl || "http://127.0.0.1:8000/v1",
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

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "物料记忆与混合 RAG" : "Parts Memory & Hybrid RAG"}
        description={
          isZh
            ? "配置保存在 pi-home/tools-config.json 的 memory 段，daemon 实时热读取。向量与精排模型可完全离线，也可外接 vLLM。"
            : "Stored in the memory section of pi-home/tools-config.json and hot-reloaded by the daemon. Embeddings and reranking can run fully offline or against vLLM."
        }
        isZh={isZh}
        saving={saving}
        onSave={() => saveConfig()}
        onRefresh={load}
        refreshing={loading}
        presets={presets}
        activePresetId={activePresetId}
        onApplyPreset={handleApplyPreset}
        onSavePreset={handleSavePreset}
        onDeletePreset={handleDeletePreset}
        placeholderZh="输入方案名，如 本地离线 / vLLM 语义"
        placeholderEn="Profile name, e.g. Local offline / vLLM"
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
            {isZh ? "Lite 轻装（随包种子向量 + 重排）" : "Tier 1 · Lite (Seed vectors + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => applyTemplate("standard")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Standard 默认（Gemma2 + 重排）" : "Tier 2 · Standard (Gemma2 + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => applyTemplate("pro")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Pro 自建（外接 Embedding + 自建 SQL 向量）" : "Tier 3 · Pro (External API + Custom SQL)"}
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
                ? "控制选型交付时如何把常用料沉淀进 SQLite 物料库"
                : "How finalized selections are ingested into the SQLite parts library"}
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
                  ? "向量召回与关键词 FTS5 融合排序；关闭时退化为纯关键词检索"
                  : "Vector recall fused with keyword FTS5; disabling falls back to keyword-only"}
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
            {isZh ? "测试 Embedding" : "Test Embedding"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>{isZh ? "驱动" : "Driver"}</label>
            <SelectDropdown
              value={config.embedding.provider}
              onChange={(v) =>
                setConfig({
                  ...config,
                  embedding: { ...config.embedding, provider: v as EmbeddingProvider },
                })
              }
              options={EMBEDDING_PROVIDER_OPTIONS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          {config.embedding.provider === "local-onnx" && (
            <>
              <div>
                <label className={labelCls}>{isZh ? "Model ID" : "Model ID"}</label>
                <input
                  type="text"
                  value={config.embedding.modelId}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, modelId: e.target.value },
                    })
                  }
                  placeholder="onnx-community/embeddinggemma-2-ONNX"
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>{isZh ? "MRL 维度" : "MRL dimensions"}</label>
                <div className="flex items-center gap-2">
                  <SelectDropdown
                    className="min-w-0 flex-1"
                    value={
                      customDim || ![256, 512, 768].includes(config.embedding.dimensions)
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
                  {(customDim || ![256, 512, 768].includes(config.embedding.dimensions)) && (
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
                    { value: "fp16", label: isZh ? "fp16 · 精度优先" : "fp16 · accuracy" },
                    { value: "int8", label: isZh ? "int8 · 体积减半" : "int8 · half size" },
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
                    ? "q4/q8 推荐 CPU，fp16 或外接 Ollama/vLLM 吃满 GPU；GPU 不可用时自动无缝回退 CPU。"
                    : "CPU is fastest for q4/q8; GPU shines on fp16 or external Ollama/vLLM. Auto-falls back to CPU."}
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
                  placeholder="http://127.0.0.1:8000/v1"
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>Model ID</label>
                <input
                  type="text"
                  value={config.embedding.modelId}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      embedding: { ...config.embedding, modelId: e.target.value },
                    })
                  }
                  placeholder="Alibaba-NLP/UEmbed-9B"
                  className={inputCls}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11.5px] font-medium text-fg-secondary">API Key</label>
                  {config.embedding.hasApiKey ? (
                    <button
                      type="button"
                      onClick={() => void saveConfig({ clearEmbeddingApiKey: true })}
                      className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  ) : null}
                </div>
                <input
                  type="password"
                  value={embeddingKeyInput}
                  onChange={(e) => setEmbeddingKeyInput(e.target.value)}
                  placeholder={
                    config.embedding.hasApiKey
                      ? config.embedding.apiKeyPreview
                      : isZh
                        ? "留空则复用模型页密钥"
                        : "Blank reuses provider key"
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
              testResults.embedding.ok
                ? "bg-success/15 text-success"
                : "bg-danger/15 text-danger",
            )}
          >
            {testResults.embedding.ok ? <Check size={13} /> : <AlertCircle size={13} />}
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
            {isZh ? "测试 Reranker" : "Test Reranker"}
          </button>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className={labelCls}>{isZh ? "驱动" : "Driver"}</label>
            <SelectDropdown
              value={config.reranker.provider}
              onChange={(v) =>
                setConfig({
                  ...config,
                  reranker: { ...config.reranker, provider: v as RerankerProvider },
                })
              }
              options={RERANKER_PROVIDER_OPTIONS.map((p) => ({
                value: p.id,
                label: isZh ? p.zh : p.en,
              }))}
              buttonClassName="rounded-lg"
            />
          </div>

          {config.reranker.provider === "local-onnx" && (
            <>
              <div>
                <label className={labelCls}>Model ID</label>
                <input
                  type="text"
                  value={config.reranker.modelId}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      reranker: { ...config.reranker, modelId: e.target.value },
                    })
                  }
                  placeholder="onnx-community/gte-multilingual-reranker-base"
                  className={inputCls}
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
                  placeholder="http://127.0.0.1:8000/v1"
                  className={inputCls}
                />
              </div>

              <div>
                <label className={labelCls}>Model ID</label>
                <input
                  type="text"
                  value={config.reranker.modelId}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      reranker: { ...config.reranker, modelId: e.target.value },
                    })
                  }
                  placeholder="jina-reranker-v3.5"
                  className={inputCls}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11.5px] font-medium text-fg-secondary">API Key</label>
                  {config.reranker.hasApiKey ? (
                    <button
                      type="button"
                      onClick={() => void saveConfig({ clearRerankerApiKey: true })}
                      className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  ) : null}
                </div>
                <input
                  type="password"
                  value={rerankerKeyInput}
                  onChange={(e) => setRerankerKeyInput(e.target.value)}
                  placeholder={
                    config.reranker.hasApiKey
                      ? config.reranker.apiKeyPreview
                      : isZh
                        ? "留空则复用模型页密钥"
                        : "Blank reuses provider key"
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
              testResults.reranker.ok
                ? "bg-success/15 text-success"
                : "bg-danger/15 text-danger",
            )}
          >
            {testResults.reranker.ok ? <Check size={13} /> : <AlertCircle size={13} />}
            <span>{testResults.reranker.message}</span>
          </div>
        )}
      </section>

      {/* 4. ASYNC SUMMARIZER */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-warning/15 text-warning">
              <Sparkles size={15} />
            </span>
            <div>
              <div className="text-[13px] font-semibold text-fg">
                {isZh ? "后台异步轻量归纳（可选）" : "Background Summarizer (optional)"}
              </div>
              <div className="text-[11.5px] text-fg-muted">
                {isZh
                  ? "仅读取几 KB 交付物异步提炼用途标签与避坑笔记，不占用选型会话上下文"
                  : "Reads a few KB of delivery artifacts to derive usage tags and pitfalls, never blocking the session"}
              </div>
            </div>
          </div>
          <Switch
            checked={config.summarizer.enabled}
            onChange={(next) =>
              setConfig({ ...config, summarizer: { ...config.summarizer, enabled: next } })
            }
            label={isZh ? "启用异步归纳" : "Enable summarizer"}
          />
        </div>

        {config.summarizer.enabled && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className={labelCls}>Provider</label>
              <input
                type="text"
                value={config.summarizer.provider}
                onChange={(e) =>
                  setConfig({
                    ...config,
                    summarizer: { ...config.summarizer, provider: e.target.value },
                  })
                }
                placeholder="deepseek"
                className={inputCls}
              />
            </div>

            <div>
              <label className={labelCls}>Base URL</label>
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
              <label className={labelCls}>Model ID</label>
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
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label className="text-[11.5px] font-medium text-fg-secondary">API Key</label>
                {config.summarizer.hasApiKey ? (
                  <button
                    type="button"
                    onClick={() => void saveConfig({ clearSummarizerApiKey: true })}
                    className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                  >
                    <Trash2 size={11} />
                    {isZh ? "清除" : "Clear"}
                  </button>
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
                      ? "留空则复用模型页密钥"
                      : "Blank reuses provider key"
                }
                className={inputCls}
              />
            </div>
          </div>
        )}
      </section>

      {/* 5. STORAGE HEALTH & MAINTENANCE */}
      <section className={sectionCls}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-success/15 text-success">
              <Wrench size={15} />
            </span>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-semibold text-fg">
                  {isZh ? "SQLite 存储健康与维护" : "SQLite Storage Health"}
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
                  ? "parts-memory.db 存物料与全文索引，parts-vectors.db 存各向量空间"
                  : "parts-memory.db holds parts + FTS index; parts-vectors.db holds each vector space"}
              </div>
            </div>
          </div>
          {onOpenLibrary && (
            <button type="button" onClick={onOpenLibrary} className={actionBtnCls}>
              <Database size={12} />
              {isZh ? "打开常用物料库" : "Open parts library"}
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
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">parts-memory.db</div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {formatBytes(stats.coreDbBytes)}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">parts-vectors.db</div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {formatBytes(stats.vectorDbBytes)}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">lcsc-catalog.db</div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {stats.catalogPartsCount
                    ? `${formatBytes(stats.catalogDbBytes)} · ${stats.catalogPartsCount} 料`
                    : isZh
                      ? "未安装（零 SQL 模式）"
                      : "Not installed (Zero-SQL)"}
                </div>
              </div>
              <div className="rounded-lg border border-line bg-panel/60 px-2.5 py-2">
                <div className="text-[10.5px] text-fg-faint">
                  {isZh ? "系列指针 / 待补向量" : "Series refs / Missing"}
                </div>
                <div className="mt-0.5 font-mono text-[12.5px] text-fg">
                  {stats.seriesRefsCount ?? 0} / {stats.missingCatalogSeriesForActiveSpace ?? stats.missingVectorsForActiveSpace ?? 0}
                </div>
              </div>
            </div>

            {stats.catalogReindexJob && stats.catalogReindexJob.status !== "idle" && (
              <div
                className={cn(
                  "rounded-lg border px-3 py-2 text-[11.5px]",
                  stats.catalogReindexJob.status === "error"
                    ? "border-danger/40 bg-danger/10 text-danger"
                    : stats.catalogReindexJob.status === "done"
                      ? "border-success/40 bg-success/10 text-success"
                      : "border-accent/40 bg-accent/10 text-fg",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium">
                    {stats.catalogReindexJob.status === "running"
                      ? isZh
                        ? "正在用当前 Embedding 模型从本地 SQL 生成向量空间..."
                        : "Building vector space from local SQL..."
                      : stats.catalogReindexJob.status === "done"
                        ? isZh
                          ? "本地 SQL 系列向量空间已生成完成"
                          : "Catalog series vector space ready"
                        : isZh
                          ? `生成失败：${stats.catalogReindexJob.error ?? "未知错误"}`
                          : `Rebuild failed: ${stats.catalogReindexJob.error ?? "unknown"}`}
                  </span>
                  <span className="font-mono text-[11px]">
                    {stats.catalogReindexJob.done}/{stats.catalogReindexJob.total}
                    {isZh
                      ? `（新算 ${stats.catalogReindexJob.embedded} · 复用 ${stats.catalogReindexJob.skipped}）`
                      : ` (new ${stats.catalogReindexJob.embedded} · reused ${stats.catalogReindexJob.skipped})`}
                    {stats.catalogReindexJob.elapsedMs
                      ? ` · ${(stats.catalogReindexJob.elapsedMs / 1000).toFixed(1)}s`
                      : ""}
                  </span>
                </div>
                {stats.catalogReindexJob.total > 0 && (
                  <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-raised">
                    <div
                      className="h-full bg-accent transition-all"
                      style={{
                        width: `${Math.min(100, Math.round((stats.catalogReindexJob.done / stats.catalogReindexJob.total) * 100))}%`,
                      }}
                    />
                  </div>
                )}
              </div>
            )}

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

            <div>
              <div className="mb-1 flex items-center justify-between text-[11.5px] font-medium text-fg-secondary">
                <span>{isZh ? "向量空间（点选可切换推理使用的向量）" : "Vector spaces (select active for inference)"}</span>
                {config.activeSpaceId && (
                  <button
                    type="button"
                    onClick={() => {
                      setConfig({ ...config, activeSpaceId: "" });
                      void saveConfig({ activeSpaceId: "" });
                    }}
                    className="text-[11px] font-normal text-fg-subtle hover:text-fg hover:underline"
                  >
                    {isZh ? "恢复自动选择" : "Reset auto"}
                  </button>
                )}
              </div>
              {(stats.spaces ?? []).length === 0 ? (
                <div className="rounded-lg border border-dashed border-line px-3 py-2 text-[11.5px] text-fg-subtle">
                  {isZh ? "尚无向量空间（未导入种子向量且库为空）" : "No vector space yet"}
                </div>
              ) : (
                <div className="space-y-1">
                  {(stats.spaces ?? []).map((sp) => {
                    const isActive = sp.space_id === stats.activeSpaceId;
                    const seriesVecs = sp.series_vectors ?? sp.entity_vectors ?? 0;
                    return (
                      <div
                        key={sp.space_id}
                        className={cn(
                          "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]",
                          isActive
                            ? "border-accent/45 bg-accent/14"
                            : "border-line bg-panel/60",
                        )}
                      >
                        <span className="min-w-0 truncate font-mono text-fg-secondary" title={sp.space_id}>
                          {sp.model_id || sp.space_id}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-fg-subtle">
                          <span className="font-mono">
                            {sp.dim}d · {sp.quant}
                          </span>
                          <span className="rounded bg-raised px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted">
                            {seriesVecs} {isZh ? "系列" : "series"} · {sp.vectors} {isZh ? "料" : "parts"}
                          </span>
                          {isActive ? (
                            <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] text-accent">
                              {isZh ? "当前推理" : "active"}
                            </span>
                          ) : (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                setConfig({ ...config, activeSpaceId: sp.space_id });
                                void saveConfig({ activeSpaceId: sp.space_id });
                              }}
                              className="btn-press rounded border border-line-strong/80 bg-panel px-1.5 py-0.5 text-[10.5px] text-fg-secondary hover:border-accent/60 hover:text-fg"
                            >
                              {isZh ? "切到此空间" : "Use space"}
                            </button>
                          )}
                        </span>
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

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={
              maintaining !== null ||
              !daemonOnline ||
              stats?.catalogReindexJob?.status === "running" ||
              config.embedding.provider === "disabled" ||
              !(stats?.catalogPartsCount && stats.catalogPartsCount > 0)
            }
            onClick={() => void runMaintenance("catalog_reindex")}
            className={actionBtnCls}
            title={
              config.embedding.provider === "disabled"
                ? isZh
                  ? "Lite 模式未启用 Embedding 模型，请先切换到本地 ONNX 或外部模型"
                  : "Enable local-onnx or external embedding first"
                : undefined
            }
          >
            {maintaining === "catalog_reindex" || stats?.catalogReindexJob?.status === "running" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Sparkles size={12} />
            )}
            {isZh ? "从本地 SQL 增量生成向量" : "Build vector space from SQL"}
          </button>
          <button
            type="button"
            disabled={
              maintaining !== null ||
              !daemonOnline ||
              stats?.catalogReindexJob?.status === "running" ||
              config.embedding.provider === "disabled" ||
              !(stats?.catalogPartsCount && stats.catalogPartsCount > 0)
            }
            onClick={() => void runMaintenance("catalog_reindex_force")}
            className={actionBtnCls}
          >
            {maintaining === "catalog_reindex_force" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Sparkles size={12} />
            )}
            {isZh ? "强制全量重算当前空间" : "Force rebuild current space"}
          </button>
          <button
            type="button"
            disabled={maintaining !== null || !daemonOnline}
            onClick={() => void runMaintenance("reindex")}
            className={actionBtnCls}
          >
            {maintaining === "reindex" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {isZh ? "重建私有库缺失向量" : "Reindex parts memory"}
          </button>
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
