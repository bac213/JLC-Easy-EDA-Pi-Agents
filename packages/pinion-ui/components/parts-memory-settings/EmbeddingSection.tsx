"use client";

import { AlertCircle, Check, Cpu, Loader2, Play, Trash2 } from "lucide-react";
import { SelectDropdown } from "../SelectDropdown";
import { cn } from "@/lib/utils";
import {
  DIMENSION_OPTIONS,
  EMBEDDING_API_PRESETS,
  EMBEDDING_PROVIDER_OPTIONS,
  LOCAL_ONNX_EMBEDDING_PRESETS,
  ONNX_DEVICE_OPTIONS,
  guessProviderFromUrl,
  hasInheritedForProvider,
  isLocalUrl,
  providerDisplayName,
  resolveServicePresetId,
} from "./presets";
import type {
  EmbeddingProvider,
  InheritedInfo,
  LocalModelsCached,
  MemoryConfigView,
  MemoryTarget,
  OnnxDevice,
  RemoteModelOption,
  SaveConfigPatch,
  TestResult,
} from "./types";
import { ACTION_BTN_CLS, INPUT_CLS, LABEL_CLS, ModelComboBox, SECTION_CLS } from "./ui";

export function EmbeddingSection({
  config,
  onConfigChange,
  inherited,
  localModelsCached,
  customDim,
  onCustomDimChange,
  embeddingKeyInput,
  onEmbeddingKeyInputChange,
  testing,
  testResult,
  onRunTest,
  fetchingModels,
  fetchedModels,
  onFetchModels,
  pickerOpen,
  onTogglePicker,
  modelFilter,
  onModelFilterChange,
  onSaveConfig,
  isZh,
}: {
  config: MemoryConfigView;
  onConfigChange: (next: MemoryConfigView) => void;
  inherited: InheritedInfo | null;
  localModelsCached: LocalModelsCached;
  customDim: boolean;
  onCustomDimChange: (next: boolean) => void;
  embeddingKeyInput: string;
  onEmbeddingKeyInputChange: (next: string) => void;
  testing: MemoryTarget | null;
  testResult?: TestResult;
  onRunTest: (kind: MemoryTarget) => Promise<void>;
  fetchingModels: MemoryTarget | null;
  fetchedModels?: RemoteModelOption[];
  onFetchModels: (target: MemoryTarget) => Promise<void>;
  pickerOpen: MemoryTarget | null;
  onTogglePicker: (next: MemoryTarget | null) => void;
  modelFilter: string;
  onModelFilterChange: (next: string) => void;
  onSaveConfig: (patch?: SaveConfigPatch) => Promise<boolean>;
  isZh: boolean;
}) {
  const embPresetId = resolveServicePresetId(
    config.embedding.apiProvider,
    config.embedding.baseUrl,
    EMBEDDING_API_PRESETS,
  );
  const embPreset =
    EMBEDDING_API_PRESETS.find((p) => p.id === embPresetId) ??
    EMBEDDING_API_PRESETS[EMBEDDING_API_PRESETS.length - 1]!;
  const embAuthProvider =
    embPreset.authProvider ?? guessProviderFromUrl(config.embedding.baseUrl);
  const embInheritsKey =
    !config.embedding.hasApiKey && hasInheritedForProvider(inherited, embAuthProvider);
  const embIsLocal = isLocalUrl(config.embedding.baseUrl) || embPresetId === "ollama";

  return (
    <section className={SECTION_CLS}>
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
          onClick={() => void onRunTest("embedding")}
          disabled={testing !== null}
          className={ACTION_BTN_CLS}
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
          <label className={LABEL_CLS}>{isZh ? "驱动模式" : "Driver"}</label>
          <SelectDropdown
            value={config.embedding.provider}
            onChange={(v) => {
              onConfigChange({
                ...config,
                embedding: { ...config.embedding, provider: v as EmbeddingProvider },
              });
              onTogglePicker(null);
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
              <label className={LABEL_CLS}>{isZh ? "本地 ONNX 模型 ID" : "Local ONNX Model ID"}</label>
              <ModelComboBox
                value={config.embedding.modelId}
                onChange={(modelId) =>
                  onConfigChange({ ...config, embedding: { ...config.embedding, modelId } })
                }
                placeholder="onnx-community/embeddinggemma-2-ONNX"
                presets={LOCAL_ONNX_EMBEDDING_PRESETS}
                recommendedId="onnx-community/embeddinggemma-2-ONNX"
                open={pickerOpen === "embedding"}
                onToggleOpen={(open) => onTogglePicker(open ? "embedding" : null)}
                filter={modelFilter}
                onFilterChange={onModelFilterChange}
                isZh={isZh}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>{isZh ? "MRL 维度" : "MRL dimensions"}</label>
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
                      onCustomDimChange(true);
                      return;
                    }
                    onCustomDimChange(false);
                    onConfigChange({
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
                      onConfigChange({
                        ...config,
                        embedding: {
                          ...config.embedding,
                          dimensions: Number(e.target.value) || 256,
                        },
                      })
                    }
                    className={cn(INPUT_CLS, "w-24 shrink-0")}
                  />
                )}
              </div>
            </div>

            <div>
              <label className={LABEL_CLS}>{isZh ? "存盘量化" : "Stored quantization"}</label>
              <SelectDropdown
                value={config.embedding.quantization}
                onChange={(v) =>
                  onConfigChange({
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
              <label className={LABEL_CLS}>
                {isZh ? "推理设备 / GPU 加速" : "Inference device / GPU"}
              </label>
              <SelectDropdown
                value={config.embedding.device ?? "cpu"}
                onChange={(v) =>
                  onConfigChange({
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
              <label className={LABEL_CLS}>
                {isZh ? "HF 镜像源（可选）" : "HF endpoint (optional)"}
              </label>
              <input
                type="url"
                value={config.embedding.hfEndpoint}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    embedding: { ...config.embedding, hfEndpoint: e.target.value },
                  })
                }
                placeholder="https://hf-mirror.com"
                className={INPUT_CLS}
              />
            </div>
          </>
        )}

        {config.embedding.provider === "openai-compatible" && (
          <>
            <div>
              <label className={LABEL_CLS}>
                {isZh ? "服务商预设" : "Service Provider Preset"}
              </label>
              <SelectDropdown
                value={embPresetId}
                onChange={(nextId) => {
                  const preset = EMBEDDING_API_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  const configuredBase =
                    preset.authProvider && inherited?.providerBaseUrls?.[preset.authProvider];
                  onConfigChange({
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
                  onTogglePicker(null);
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
              <label className={LABEL_CLS}>{isZh ? "Embedding 模型 ID" : "Embedding Model ID"}</label>
              <ModelComboBox
                value={config.embedding.modelId}
                onChange={(modelId) =>
                  onConfigChange({ ...config, embedding: { ...config.embedding, modelId } })
                }
                placeholder={embPreset.defaultModel || "BAAI/bge-m3"}
                presets={embPreset.modelPresets}
                recommendedId={embPreset.defaultModel}
                remoteModels={fetchedModels}
                targetTag="embedding"
                onFetch={() => void onFetchModels("embedding")}
                fetching={fetchingModels === "embedding"}
                open={pickerOpen === "embedding"}
                onToggleOpen={(open) => onTogglePicker(open ? "embedding" : null)}
                filter={modelFilter}
                onFilterChange={onModelFilterChange}
                isZh={isZh}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>Base URL</label>
              <input
                type="url"
                value={config.embedding.baseUrl}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    embedding: { ...config.embedding, baseUrl: e.target.value },
                  })
                }
                placeholder={embPreset.defaultBaseUrl || "https://api.siliconflow.cn/v1"}
                className={INPUT_CLS}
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
                    onClick={() => void onSaveConfig({ clearEmbeddingApiKey: true })}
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
                onChange={(e) => onEmbeddingKeyInputChange(e.target.value)}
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
                className={INPUT_CLS}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>
                {isZh ? "截断维度（可选）" : "Truncate dimensions (optional)"}
              </label>
              <input
                type="number"
                min={1}
                max={4096}
                value={config.embedding.dimensions}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    embedding: {
                      ...config.embedding,
                      dimensions: Number(e.target.value) || 256,
                    },
                  })
                }
                className={INPUT_CLS}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>{isZh ? "存盘量化" : "Stored quantization"}</label>
              <SelectDropdown
                value={config.embedding.quantization}
                onChange={(v) =>
                  onConfigChange({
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
              <label className={LABEL_CLS}>Query Prefix</label>
              <input
                type="text"
                value={config.embedding.queryPrefix}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    embedding: { ...config.embedding, queryPrefix: e.target.value },
                  })
                }
                className={INPUT_CLS}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>Doc Prefix</label>
              <input
                type="text"
                value={config.embedding.docPrefix}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    embedding: { ...config.embedding, docPrefix: e.target.value },
                  })
                }
                className={INPUT_CLS}
              />
            </div>
          </>
        )}
      </div>

      {testResult && (
        <div
          className={cn(
            "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
            !testResult.ok
              ? "bg-danger/15 text-danger"
              : testResult.warning
                ? "bg-warning/15 text-warning"
                : "bg-success/15 text-success",
          )}
        >
          {testResult.ok && !testResult.warning ? (
            <Check size={13} className="shrink-0" />
          ) : (
            <AlertCircle size={13} className="shrink-0" />
          )}
          <span>{testResult.message}</span>
        </div>
      )}
    </section>
  );
}
