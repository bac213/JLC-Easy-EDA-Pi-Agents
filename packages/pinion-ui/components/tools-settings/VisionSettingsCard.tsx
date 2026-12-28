"use client";

import { useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Download,
  Eye,
  Loader2,
  Play,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import type { PiModel } from "@/lib/control/types";
import { cn } from "@/lib/utils";
import { ModelPicker } from "../ModelPicker";
import { SelectDropdown } from "../SelectDropdown";
import {
  TOOLS_INPUT_CLS,
  TOOLS_LABEL_CLS,
  VISION_PROVIDER_PRESETS,
  type ClearSecretPatch,
  type InheritedInfo,
  type ModelFetchTarget,
  type RemoteModelOption,
  type TestResult,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";

interface VisionSettingsCardProps {
  isZh: boolean;
  config: ToolsConfigView;
  inherited: InheritedInfo | null;
  configuredModels: PiModel[];
  matchedVisionModel: PiModel | null;
  modelsLoading: boolean;
  onRefreshModels: () => void;
  visionKeyInput: string;
  onVisionKeyInputChange: (value: string) => void;
  onUpdateVision: (patch: Partial<ToolsConfigView["vision"]>) => void;
  onClearSecret: (patch: ClearSecretPatch) => Promise<boolean>;
  testing: ToolsTestKind | null;
  visionTestResult: TestResult | undefined;
  onTestVision: () => void;
  fetchingModels: ModelFetchTarget | null;
  fetchedVisionModels: RemoteModelOption[] | undefined;
  modelFilter: string;
  onModelFilterChange: (value: string) => void;
  pickerOpen: ModelFetchTarget | null;
  onSetPickerOpen: (target: ModelFetchTarget | null) => void;
  onFetchVisionModels: () => void;
}

export function VisionSettingsCard({
  isZh,
  config,
  inherited,
  configuredModels,
  matchedVisionModel,
  modelsLoading,
  onRefreshModels,
  visionKeyInput,
  onVisionKeyInputChange,
  onUpdateVision,
  onClearSecret,
  testing,
  visionTestResult,
  onTestVision,
  fetchingModels,
  fetchedVisionModels,
  modelFilter,
  onModelFilterChange,
  pickerOpen,
  onSetPickerOpen,
  onFetchVisionModels,
}: VisionSettingsCardProps) {
  const [visionAdvancedOpen, setVisionAdvancedOpen] = useState(false);

  return (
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
                  onChange={(e) => onUpdateVision({ enabled: e.target.checked })}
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
          onClick={onTestVision}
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
              {isZh
                ? "选择已配置模型（自动标出视觉 / 原生 PDF）"
                : "Select Configured Model (Vision / PDF tagged)"}
            </label>
            <button
              type="button"
              onClick={onRefreshModels}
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
            emptyLabel={
              isZh ? "— 从已配置模型中选择视觉模型 —" : "— Select a configured vision model —"
            }
            emptyMessage={
              isZh
                ? "暂无已配置模型，请先在「模型」页添加提供商，或展开下方自定义接口"
                : "No configured models — add a provider in Models or use custom override below"
            }
            onPick={(m) => {
              onUpdateVision({
                provider: m.provider ?? config.vision.provider,
                modelId: m.id,
                baseUrl: "",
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
                  {isZh
                    ? `已复用 ${config.vision.provider} 密钥`
                    : `Reusing ${config.vision.provider} key`}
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
                <label className={TOOLS_LABEL_CLS}>
                  {isZh ? "视觉模型提供商" : "Vision Provider"}
                </label>
                <SelectDropdown
                  value={config.vision.provider}
                  onChange={(nextProv) => {
                    const preset = VISION_PROVIDER_PRESETS.find((p) => p.id === nextProv);
                    onUpdateVision({
                      provider: nextProv,
                      modelId: preset?.defaultModel || config.vision.modelId,
                      baseUrl: preset?.defaultBaseUrl ?? config.vision.baseUrl,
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
                <label className={TOOLS_LABEL_CLS}>{isZh ? "模型 ID" : "Model ID"}</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={config.vision.modelId}
                    onChange={(e) => onUpdateVision({ modelId: e.target.value })}
                    placeholder="mistral-large-4"
                    className={TOOLS_INPUT_CLS}
                  />
                  <button
                    type="button"
                    onClick={onFetchVisionModels}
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

              {pickerOpen === "vision" && (fetchedVisionModels?.length ?? 0) > 0 && (
                <div className="rounded-lg border border-line-strong/80 bg-panel p-2 sm:col-span-2">
                  <div className="mb-1.5 flex items-center gap-2">
                    <input
                      type="text"
                      value={modelFilter}
                      onChange={(e) => onModelFilterChange(e.target.value)}
                      placeholder={
                        isZh ? "筛选模型 ID（如 large-4 / vl / pixtral）..." : "Filter model IDs..."
                      }
                      className="w-full rounded-md border border-line bg-app/50 px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => onSetPickerOpen(null)}
                      className="rounded p-1 text-fg-muted hover:bg-raised hover:text-fg"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="max-h-40 space-y-0.5 overflow-y-auto pr-1">
                    {(fetchedVisionModels ?? [])
                      .filter((m) =>
                        !modelFilter.trim()
                          ? true
                          : m.id.toLowerCase().includes(modelFilter.trim().toLowerCase()),
                      )
                      .slice(0, 60)
                      .map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => {
                            onUpdateVision({ modelId: m.id });
                            onSetPickerOpen(null);
                          }}
                          className={cn(
                            "flex w-full items-center justify-between rounded-md px-2 py-1 text-left font-mono text-[11.5px] transition hover:bg-raised",
                            config.vision.modelId === m.id
                              ? "bg-accent/15 text-accent"
                              : "text-fg-secondary",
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
                <label className={TOOLS_LABEL_CLS}>
                  Base URL（OpenAI 兼容，留空按提供商自动推断）
                </label>
                <input
                  type="url"
                  value={config.vision.baseUrl}
                  onChange={(e) => onUpdateVision({ baseUrl: e.target.value })}
                  placeholder="https://api.mistral.ai/v1"
                  className={TOOLS_INPUT_CLS}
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
                      onClick={() => void onClearSecret({ clearVisionKey: true })}
                      className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                    >
                      <Trash2 size={11} />
                      {isZh ? "清除" : "Clear"}
                    </button>
                  ) : inherited?.visionProviderKey ? (
                    <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                      {isZh
                        ? `已复用 ${config.vision.provider} 密钥`
                        : `Reusing ${config.vision.provider} key`}
                    </span>
                  ) : null}
                </div>
                <input
                  type="password"
                  value={visionKeyInput}
                  onChange={(e) => onVisionKeyInputChange(e.target.value)}
                  placeholder={
                    config.vision.hasApiKey
                      ? config.vision.apiKeyPreview
                      : isZh
                        ? `留空则自动复用 ${config.vision.provider} 密钥`
                        : `Leave blank to reuse ${config.vision.provider} key`
                  }
                  className={TOOLS_INPUT_CLS}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {visionTestResult && (
        <div
          className={cn(
            "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
            visionTestResult.ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
          )}
        >
          {visionTestResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
          <span>{visionTestResult.message}</span>
        </div>
      )}
    </section>
  );
}
