"use client";

import { AlertCircle, Check, Layers, Loader2, Play, Trash2 } from "lucide-react";
import { SelectDropdown } from "../SelectDropdown";
import { cn } from "@/lib/utils";
import {
  LOCAL_ONNX_RERANKER_PRESETS,
  ONNX_DEVICE_OPTIONS,
  RERANKER_API_PRESETS,
  RERANKER_PROVIDER_OPTIONS,
  guessProviderFromUrl,
  hasInheritedForProvider,
  isLocalUrl,
  providerDisplayName,
  resolveServicePresetId,
} from "./presets";
import type {
  InheritedInfo,
  LocalModelsCached,
  MemoryConfigView,
  MemoryTarget,
  OnnxDevice,
  RemoteModelOption,
  RerankerProvider,
  SaveConfigPatch,
  TestResult,
} from "./types";
import { ACTION_BTN_CLS, INPUT_CLS, LABEL_CLS, ModelComboBox, SECTION_CLS } from "./ui";

export function RerankerSection({
  config,
  onConfigChange,
  inherited,
  localModelsCached,
  rerankerKeyInput,
  onRerankerKeyInputChange,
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
  rerankerKeyInput: string;
  onRerankerKeyInputChange: (next: string) => void;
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
  const rerPresetId = resolveServicePresetId(
    config.reranker.apiProvider,
    config.reranker.baseUrl,
    RERANKER_API_PRESETS,
  );
  const rerPreset =
    RERANKER_API_PRESETS.find((p) => p.id === rerPresetId) ??
    RERANKER_API_PRESETS[RERANKER_API_PRESETS.length - 1]!;
  const rerAuthProvider =
    rerPreset.authProvider ?? guessProviderFromUrl(config.reranker.baseUrl);
  const rerInheritsKey =
    !config.reranker.hasApiKey && hasInheritedForProvider(inherited, rerAuthProvider);
  const rerIsLocal = isLocalUrl(config.reranker.baseUrl) || rerPresetId === "ollama";

  return (
    <section className={SECTION_CLS}>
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
          onClick={() => void onRunTest("reranker")}
          disabled={testing !== null}
          className={ACTION_BTN_CLS}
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
          <label className={LABEL_CLS}>{isZh ? "驱动模式" : "Driver"}</label>
          <SelectDropdown
            value={config.reranker.provider}
            onChange={(v) => {
              onConfigChange({
                ...config,
                reranker: { ...config.reranker, provider: v as RerankerProvider },
              });
              onTogglePicker(null);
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
              <label className={LABEL_CLS}>{isZh ? "本地 ONNX 精排模型 ID" : "Local ONNX Model ID"}</label>
              <ModelComboBox
                value={config.reranker.modelId}
                onChange={(modelId) =>
                  onConfigChange({ ...config, reranker: { ...config.reranker, modelId } })
                }
                placeholder="onnx-community/gte-multilingual-reranker-base"
                presets={LOCAL_ONNX_RERANKER_PRESETS}
                recommendedId="onnx-community/gte-multilingual-reranker-base"
                open={pickerOpen === "reranker"}
                onToggleOpen={(open) => onTogglePicker(open ? "reranker" : null)}
                filter={modelFilter}
                onFilterChange={onModelFilterChange}
                isZh={isZh}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>
                {isZh ? "推理设备 / GPU 加速" : "Inference device / GPU"}
              </label>
              <SelectDropdown
                value={config.reranker.device ?? "cpu"}
                onChange={(v) =>
                  onConfigChange({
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
              <label className={LABEL_CLS}>
                {isZh ? "HF 镜像源（可选）" : "HF endpoint (optional)"}
              </label>
              <input
                type="url"
                value={config.reranker.hfEndpoint}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    reranker: { ...config.reranker, hfEndpoint: e.target.value },
                  })
                }
                placeholder="https://hf-mirror.com"
                className={INPUT_CLS}
              />
            </div>
          </>
        )}

        {config.reranker.provider === "rerank-api" && (
          <>
            <div>
              <label className={LABEL_CLS}>
                {isZh ? "服务商预设" : "Service Provider Preset"}
              </label>
              <SelectDropdown
                value={rerPresetId}
                onChange={(nextId) => {
                  const preset = RERANKER_API_PRESETS.find((p) => p.id === nextId);
                  if (!preset) return;
                  const configuredBase =
                    preset.authProvider && inherited?.providerBaseUrls?.[preset.authProvider];
                  onConfigChange({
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
                  onTogglePicker(null);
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
              <label className={LABEL_CLS}>{isZh ? "Reranker 模型 ID" : "Reranker Model ID"}</label>
              <ModelComboBox
                value={config.reranker.modelId}
                onChange={(modelId) =>
                  onConfigChange({ ...config, reranker: { ...config.reranker, modelId } })
                }
                placeholder={rerPreset.defaultModel || "BAAI/bge-reranker-v2-m3"}
                presets={rerPreset.modelPresets}
                recommendedId={rerPreset.defaultModel}
                remoteModels={fetchedModels}
                targetTag="reranker"
                onFetch={() => void onFetchModels("reranker")}
                fetching={fetchingModels === "reranker"}
                open={pickerOpen === "reranker"}
                onToggleOpen={(open) => onTogglePicker(open ? "reranker" : null)}
                filter={modelFilter}
                onFilterChange={onModelFilterChange}
                isZh={isZh}
              />
            </div>

            <div>
              <label className={LABEL_CLS}>Base URL</label>
              <input
                type="url"
                value={config.reranker.baseUrl}
                onChange={(e) =>
                  onConfigChange({
                    ...config,
                    reranker: { ...config.reranker, baseUrl: e.target.value },
                  })
                }
                placeholder={rerPreset.defaultBaseUrl || "https://api.siliconflow.cn/v1"}
                className={INPUT_CLS}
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
                    onClick={() => void onSaveConfig({ clearRerankerApiKey: true })}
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
                onChange={(e) => onRerankerKeyInputChange(e.target.value)}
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
                className={INPUT_CLS}
              />
            </div>
          </>
        )}

        <div>
          <label className={LABEL_CLS}>
            {isZh ? "送排候选上限 topK" : "Candidates sent to reranker (topK)"}
          </label>
          <input
            type="number"
            min={4}
            max={50}
            value={config.reranker.topK}
            onChange={(e) =>
              onConfigChange({
                ...config,
                reranker: { ...config.reranker, topK: Number(e.target.value) || 16 },
              })
            }
            className={INPUT_CLS}
          />
        </div>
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
