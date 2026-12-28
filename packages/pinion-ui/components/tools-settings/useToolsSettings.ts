"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { PiModel } from "@/lib/control/types";
import type { ConfigPresetItem } from "../ConfigPresetsBar";
import {
  buildToolsUpdatePayload,
  EMPTY_SEARCH_SECRETS,
  normalizeClientToolsConfig,
  normalizeTriedEntries,
  serializeSearchDraft,
  type ClearSecretPatch,
  type InheritedInfo,
  type ModelFetchTarget,
  type RemoteModelOption,
  type SearchSampleResult,
  type SearchSecretInputs,
  type SearchTestOptions,
  type TestResult,
  type ToolsConfigEnvelope,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";

export function useToolsSettings(args: {
  isZh: boolean;
  onFeedback?: (msg: string) => void;
}) {
  const { isZh, onFeedback } = args;

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<ToolsConfigView | null>(null);
  const [inherited, setInherited] = useState<InheritedInfo | null>(null);
  const [presets, setPresets] = useState<ConfigPresetItem[]>([]);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [configPath, setConfigPath] = useState("");

  // Draft input fields for secrets (empty = keep existing)
  const [searchSecrets, setSearchSecrets] = useState<SearchSecretInputs>(EMPTY_SEARCH_SECRETS);
  const [visionKeyInput, setVisionKeyInput] = useState("");
  const [ocrKeyInput, setOcrKeyInput] = useState("");

  const setSearchSecret = useCallback((key: keyof SearchSecretInputs, value: string) => {
    setSearchSecrets((prev) => ({ ...prev, [key]: value }));
  }, []);

  const [testingSearchTarget, setTestingSearchTarget] = useState<string | null>(null);
  const [savedSearchSnapshot, setSavedSearchSnapshot] = useState("");

  // Test states
  const [testing, setTesting] = useState<ToolsTestKind | null>(null);
  const [testResults, setTestResults] = useState<Partial<Record<ToolsTestKind, TestResult>>>({});

  // Remote model fetching states
  const [fetchingModels, setFetchingModels] = useState<ModelFetchTarget | null>(null);
  const [fetchedModels, setFetchedModels] = useState<
    Partial<Record<ModelFetchTarget, RemoteModelOption[]>>
  >({});
  const [modelFilter, setModelFilter] = useState<Record<ModelFetchTarget, string>>({
    ocr: "",
    vision: "",
    gemini_grounding: "",
  });
  const [pickerOpen, setPickerOpen] = useState<ModelFetchTarget | null>(null);
  const [geminiModelsStatus, setGeminiModelsStatus] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Configured models from Agent Models API (shared picker for Vision Model card)
  const [configuredModels, setConfiguredModels] = useState<PiModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);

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
      const raw = (await res.json()) as ToolsConfigEnvelope;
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
    if (Object.values(searchSecrets).some((v) => v.trim().length > 0)) {
      return true;
    }
    return savedSearchSnapshot !== "" && serializeSearchDraft(config.search) !== savedSearchSnapshot;
  }, [config, savedSearchSnapshot, searchSecrets]);

  const buildUpdatePayload = (patch?: ClearSecretPatch) =>
    buildToolsUpdatePayload({
      config,
      activePresetId,
      searchSecrets,
      visionKeyInput,
      ocrKeyInput,
      patch,
    });

  const applyServerView = (raw: unknown) => {
    const wrapped = raw as ToolsConfigEnvelope;
    const payload = wrapped.data ?? wrapped;
    if (payload.config) {
      const normalized = normalizeClientToolsConfig(payload.config);
      setConfig(normalized);
      setSavedSearchSnapshot(serializeSearchDraft(normalized.search));
    }
    if (payload.inherited) setInherited(payload.inherited);
    if (payload.presets) setPresets(payload.presets);
    if ("activePresetId" in payload) setActivePresetId(payload.activePresetId ?? null);
    setSearchSecrets(EMPTY_SEARCH_SECRETS);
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
          onFeedback?.(
            isZh
              ? "已保存搜索 / 视觉 / OCR 配置（立即生效）"
              : "Saved Search / Vision / OCR config",
          );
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
          ? searchSecrets.gemini.trim()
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

  const runTest = async (kind: ToolsTestKind, searchOpts?: SearchTestOptions) => {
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
        const q = (searchOpts?.query ?? "").trim() || "TPS61023 datasheet pdf";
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

  return {
    loading,
    loadError,
    saving,
    config,
    setConfig,
    inherited,
    presets,
    activePresetId,
    configPath,
    searchSecrets,
    setSearchSecret,
    visionKeyInput,
    setVisionKeyInput,
    ocrKeyInput,
    setOcrKeyInput,
    testing,
    testingSearchTarget,
    testResults,
    fetchingModels,
    fetchedModels,
    modelFilter,
    setModelFilter,
    pickerOpen,
    setPickerOpen,
    geminiModelsStatus,
    configuredModels,
    modelsLoading,
    matchedVisionModel,
    hasUnsavedSearchDraft,
    load,
    loadConfiguredModels,
    saveConfig,
    handleSavePreset,
    handleApplyPreset,
    handleDeletePreset,
    fetchRemoteModels,
    runTest,
  };
}
