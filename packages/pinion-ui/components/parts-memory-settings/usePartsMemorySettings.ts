"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { PiModel } from "@/lib/control/types";
import type { ConfigPresetItem } from "../ConfigPresetsBar";
import {
  EMBEDDING_API_PRESETS,
  RERANKER_API_PRESETS,
  formatBytes,
  resolveServicePresetId,
  triggerBase64Download,
} from "./presets";
import type {
  EmbeddingProvider,
  ExportPrivateResult,
  InheritedInfo,
  LocalModelsCached,
  MaintenanceAction,
  MemoryConfigView,
  MemorySpaceInfo,
  MemoryStatsView,
  MemoryTarget,
  MergePackageResult,
  RemoteModelOption,
  SaveConfigPatch,
  TestResult,
  UnifiedReindexJobView,
} from "./types";

export function usePartsMemorySettings({
  isZh,
  onFeedback,
}: {
  isZh: boolean;
  onFeedback?: (msg: string) => void;
}) {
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
  const [deletingSpaceId, setDeletingSpaceId] = useState<string | null>(null);
  const [spaceBanner, setSpaceBanner] = useState<{ ok: boolean; text: string } | null>(null);
  const [mergeResult, setMergeResult] = useState<MergePackageResult | null>(null);
  const [exportResult, setExportResult] = useState<ExportPrivateResult | null>(null);
  const [customDim, setCustomDim] = useState(false);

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

  const saveConfig = async (patch?: SaveConfigPatch): Promise<boolean> => {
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

  const runMaintenance = async (action: MaintenanceAction) => {
    setMaintaining(action);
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

  return {
    loading,
    loadError,
    saving,
    config,
    setConfig,
    inherited,
    presets,
    activePresetId,
    localModelsCached,
    stats,
    daemonOnline,
    configPath,
    configuredModels,
    modelsLoading,
    embeddingKeyInput,
    setEmbeddingKeyInput,
    rerankerKeyInput,
    setRerankerKeyInput,
    summarizerKeyInput,
    setSummarizerKeyInput,
    testing,
    testResults,
    fetchingModels,
    fetchedModels,
    modelFilter,
    setModelFilter,
    pickerOpen,
    setPickerOpen,
    maintaining,
    switchingSpaceId,
    deletingSpaceId,
    spaceBanner,
    setSpaceBanner,
    mergeResult,
    exportResult,
    customDim,
    setCustomDim,
    activeReindexJob,
    matchedSummarizerModel,
    load,
    loadConfiguredModels,
    saveConfig,
    handleSwitchSpace,
    handleResetAutoSpace,
    handleDeleteSpace,
    handleSavePreset,
    handleApplyPreset,
    handleDeletePreset,
    fetchRemoteModels,
    runTest,
    runMaintenance,
    handleMergePackageFile,
    handleExportPrivate,
    applyTemplate,
  };
}
