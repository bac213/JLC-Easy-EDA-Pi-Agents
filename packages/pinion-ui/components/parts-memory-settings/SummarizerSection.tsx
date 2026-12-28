"use client";

import { useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Download,
  Loader2,
  Play,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { PiModel } from "@/lib/control/types";
import { ModelPicker } from "../ModelPicker";
import { SelectDropdown } from "../SelectDropdown";
import { cn } from "@/lib/utils";
import {
  SUMMARIZER_PROVIDER_PRESETS,
  hasInheritedForProvider,
  isLocalUrl,
  providerDisplayName,
} from "./presets";
import type {
  InheritedInfo,
  MemoryConfigView,
  MemoryTarget,
  RemoteModelOption,
  SaveConfigPatch,
  TestResult,
} from "./types";
import { ACTION_BTN_CLS, INPUT_CLS, LABEL_CLS, SECTION_CLS } from "./ui";

export function SummarizerSection({
  config,
  onConfigChange,
  inherited,
  configuredModels,
  modelsLoading,
  matchedSummarizerModel,
  onReloadModels,
  summarizerKeyInput,
  onSummarizerKeyInputChange,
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
  configuredModels: PiModel[];
  modelsLoading: boolean;
  matchedSummarizerModel: PiModel | null;
  onReloadModels: () => Promise<void>;
  summarizerKeyInput: string;
  onSummarizerKeyInputChange: (next: string) => void;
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
  const [summarizerAdvancedOpen, setSummarizerAdvancedOpen] = useState(false);

  const sumInheritsKey =
    !config.summarizer.hasApiKey && hasInheritedForProvider(inherited, config.summarizer.provider);
  const sumIsLocal = isLocalUrl(config.summarizer.baseUrl);

  return (
    <section className={SECTION_CLS}>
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
                    onConfigChange({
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
          onClick={() => void onRunTest("summarizer")}
          disabled={testing !== null}
          className={ACTION_BTN_CLS}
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
              onClick={() => void onReloadModels()}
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
              onConfigChange({
                ...config,
                summarizer: { ...config.summarizer, modelId: "", baseUrl: "" },
              });
            }}
            onPick={(m) => {
              onConfigChange({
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
                <label className={LABEL_CLS}>{isZh ? "归纳模型提供商" : "Summarizer Provider"}</label>
                <SelectDropdown
                  value={config.summarizer.provider}
                  onChange={(nextProv) => {
                    const preset = SUMMARIZER_PROVIDER_PRESETS.find((p) => p.id === nextProv);
                    onConfigChange({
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
                <label className={LABEL_CLS}>{isZh ? "模型 ID" : "Model ID"}</label>
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={config.summarizer.modelId}
                    onChange={(e) =>
                      onConfigChange({
                        ...config,
                        summarizer: { ...config.summarizer, modelId: e.target.value },
                      })
                    }
                    placeholder="deepseek-chat"
                    className={INPUT_CLS}
                  />
                  <button
                    type="button"
                    onClick={() => void onFetchModels("summarizer")}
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

              {pickerOpen === "summarizer" && (fetchedModels?.length ?? 0) > 0 && (
                <div className="rounded-lg border border-line-strong/80 bg-panel p-2 sm:col-span-2">
                  <div className="mb-1.5 flex items-center gap-2">
                    <input
                      type="text"
                      value={modelFilter}
                      onChange={(e) => onModelFilterChange(e.target.value)}
                      placeholder={
                        isZh ? "筛选模型 ID（如 deepseek / flash / mini）..." : "Filter model IDs..."
                      }
                      className="w-full rounded-md border border-line bg-app/50 px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => onTogglePicker(null)}
                      className="rounded p-1 text-fg-muted hover:bg-raised hover:text-fg"
                    >
                      <X size={13} />
                    </button>
                  </div>
                  <div className="max-h-40 space-y-0.5 overflow-y-auto pr-1">
                    {(fetchedModels ?? [])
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
                            onConfigChange({
                              ...config,
                              summarizer: { ...config.summarizer, modelId: m.id },
                            });
                            onTogglePicker(null);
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
                <label className={LABEL_CLS}>
                  {isZh ? "Base URL（OpenAI 兼容，留空按提供商自动推断）" : "Base URL (Optional, auto-inferred)"}
                </label>
                <input
                  type="url"
                  value={config.summarizer.baseUrl}
                  onChange={(e) =>
                    onConfigChange({
                      ...config,
                      summarizer: { ...config.summarizer, baseUrl: e.target.value },
                    })
                  }
                  placeholder="https://api.deepseek.com/v1"
                  className={INPUT_CLS}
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
                      onClick={() => void onSaveConfig({ clearSummarizerApiKey: true })}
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
                  onChange={(e) => onSummarizerKeyInputChange(e.target.value)}
                  placeholder={
                    config.summarizer.hasApiKey
                      ? config.summarizer.apiKeyPreview
                      : isZh
                        ? `留空则自动复用 ${config.summarizer.provider} 密钥`
                        : `Leave blank to reuse ${config.summarizer.provider} key`
                  }
                  className={INPUT_CLS}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {testResult && (
        <div
          className={cn(
            "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
            testResult.ok
              ? "bg-success/15 text-success"
              : "bg-danger/15 text-danger",
          )}
        >
          {testResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
          <span>{testResult.message}</span>
        </div>
      )}
    </section>
  );
}
