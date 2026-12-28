"use client";

import { useEffect, useRef } from "react";
import { Check, ChevronDown, Download, Loader2, Play, Trash2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  SEARCH_ENGINE_META,
  TOOLS_INPUT_CLS,
  TOOLS_LABEL_CLS,
  type ClearSecretPatch,
  type EngineKeyState,
  type InheritedInfo,
  type ModelFetchTarget,
  type RemoteModelOption,
  type SearchEngineId,
  type SearchSecretInputs,
  type SearchTestOptions,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";

interface SearchEngineConfigPanelProps {
  isZh: boolean;
  config: ToolsConfigView;
  inherited: InheritedInfo | null;
  selectedEngineId: SearchEngineId;
  selectedRankIdx: number;
  searchSecrets: SearchSecretInputs;
  onSetSearchSecret: (key: keyof SearchSecretInputs, value: string) => void;
  onUpdateSearch: (patch: Partial<ToolsConfigView["search"]>) => void;
  onClearSecret: (patch: ClearSecretPatch) => Promise<boolean>;
  onEnableEngine: (id: SearchEngineId) => void;
  onDisableEngine: (id: SearchEngineId) => void;
  keyStates: {
    gemini: EngineKeyState;
    serper: EngineKeyState;
    bocha: EngineKeyState;
    zhipu: EngineKeyState;
    tavily: EngineKeyState;
    deepseek: EngineKeyState;
    searxng: EngineKeyState;
  };
  testing: ToolsTestKind | null;
  testingSearchTarget: string | null;
  onTestSearch: (opts?: SearchTestOptions) => void;
  fetchingModels: ModelFetchTarget | null;
  fetchedGeminiModels: RemoteModelOption[] | undefined;
  modelFilter: string;
  onModelFilterChange: (value: string) => void;
  pickerOpen: ModelFetchTarget | null;
  onSetPickerOpen: (target: ModelFetchTarget | null) => void;
  onFetchGeminiModels: () => void;
  geminiModelsStatus: { ok: boolean; message: string } | null;
}

export function SearchEngineConfigPanel({
  isZh,
  config,
  inherited,
  selectedEngineId,
  selectedRankIdx,
  searchSecrets,
  onSetSearchSecret,
  onUpdateSearch,
  onClearSecret,
  onEnableEngine,
  onDisableEngine,
  keyStates,
  testing,
  testingSearchTarget,
  onTestSearch,
  fetchingModels,
  fetchedGeminiModels,
  modelFilter,
  onModelFilterChange,
  pickerOpen,
  onSetPickerOpen,
  onFetchGeminiModels,
  geminiModelsStatus,
}: SearchEngineConfigPanelProps) {
  const geminiComboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pickerOpen !== "gemini_grounding") return;
    const onDown = (e: MouseEvent) => {
      if (!geminiComboRef.current?.contains(e.target as Node)) {
        onSetPickerOpen(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onSetPickerOpen(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pickerOpen, onSetPickerOpen]);

  const renderKeyStatusBadge = (
    state: EngineKeyState,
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

  const selectedMeta = SEARCH_ENGINE_META[selectedEngineId];
  const selectedIsEnabled = selectedRankIdx >= 0;

  return (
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
                  keyStates.gemini,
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
                {renderKeyStatusBadge(keyStates.serper, "已继承环境变量", "Inherited env")}
              </>
            )}
            {selectedEngineId === "bocha" &&
              renderKeyStatusBadge(keyStates.bocha, "已继承环境变量", "Inherited env")}
            {selectedEngineId === "zhipu" &&
              renderKeyStatusBadge(keyStates.zhipu, "已自动复用智谱 Key", "Reusing Zhipu Key")}
            {selectedEngineId === "tavily" &&
              renderKeyStatusBadge(keyStates.tavily, "已继承环境变量", "Inherited env")}
            {selectedEngineId === "deepseek" &&
              renderKeyStatusBadge(keyStates.deepseek, "已复用 DeepSeek 密钥", "Reusing DeepSeek Key")}
            {selectedEngineId === "searxng" &&
              renderKeyStatusBadge(keyStates.searxng, "已继承环境变量", "Inherited env")}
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
                ? onDisableEngine(selectedEngineId)
                : onEnableEngine(selectedEngineId)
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
              onTestSearch({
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
                  onClick={() => void onClearSecret({ clearGeminiApiKey: true })}
                  className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              )}
            </div>
            <input
              type="password"
              value={searchSecrets.gemini}
              onChange={(e) => onSetSearchSecret("gemini", e.target.value)}
              placeholder={
                config.search.hasGeminiApiKey
                  ? config.search.geminiApiKeyPreview
                  : isZh
                    ? "留空则自动复用模型页 Google / Gemini Key"
                    : "Leave blank to reuse Google / Gemini key"
              }
              className={TOOLS_INPUT_CLS}
            />
          </div>

          <div ref={geminiComboRef} className="relative">
            <label className={TOOLS_LABEL_CLS}>
              {isZh ? "Grounding 模型" : "Grounding Model"}
            </label>
            <div className="flex items-center gap-1.5">
              <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
                <input
                  type="text"
                  value={config.search.geminiModel}
                  onChange={(e) => onUpdateSearch({ geminiModel: e.target.value })}
                  placeholder={isZh ? "点击右侧获取或手动输入模型 ID" : "Fetch or type model ID"}
                  className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 font-mono text-[12px] text-fg placeholder:text-fg-faint focus:outline-none"
                />
                <button
                  type="button"
                  aria-label={isZh ? "展开 Gemini 模型列表" : "Toggle Gemini model list"}
                  aria-expanded={pickerOpen === "gemini_grounding"}
                  onClick={() =>
                    onSetPickerOpen(
                      pickerOpen === "gemini_grounding" ? null : "gemini_grounding",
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
                onClick={onFetchGeminiModels}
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
                    value={modelFilter}
                    onChange={(e) => onModelFilterChange(e.target.value)}
                    placeholder={
                      isZh
                        ? "筛选模型 ID（如 flash / pro）..."
                        : "Filter model IDs (e.g. flash / pro)..."
                    }
                    className="w-full rounded-lg border border-line bg-app/60 px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => onSetPickerOpen(null)}
                    className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
                  >
                    <X size={13} />
                  </button>
                </div>

                <div className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
                  {(() => {
                    const remoteAll = fetchedGeminiModels ?? [];
                    if (remoteAll.length === 0) {
                      return (
                        <div className="px-2 py-3 text-center text-[11px] text-fg-muted">
                          {isZh
                            ? "尚未拉取模型列表，请点击右侧「获取模型」实时获取当前渠道支持的最新 Gemini 模型"
                            : "Click Fetch to load live Gemini models from your endpoint"}
                        </div>
                      );
                    }
                    const q = modelFilter.trim().toLowerCase();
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
                            onUpdateSearch({ geminiModel: m.id });
                            onSetPickerOpen(null);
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
            <label className={TOOLS_LABEL_CLS}>
              {isZh ? "Base URL / 中转代理（可选）" : "Base URL / Proxy (Optional)"}
            </label>
            <input
              type="url"
              value={config.search.geminiBaseUrl}
              onChange={(e) => onUpdateSearch({ geminiBaseUrl: e.target.value })}
              placeholder={
                inherited?.geminiBaseUrl || "https://generativelanguage.googleapis.com"
              }
              className={TOOLS_INPUT_CLS}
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
                onClick={() => void onClearSecret({ clearSerperApiKey: true })}
                className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
              >
                <Trash2 size={11} />
                {isZh ? "清除" : "Clear"}
              </button>
            )}
          </div>
          <input
            type="password"
            value={searchSecrets.serper}
            onChange={(e) => onSetSearchSecret("serper", e.target.value)}
            placeholder={
              config.search.hasSerperApiKey
                ? config.search.serperApiKeyPreview
                : isZh
                  ? "输入 serper.dev API Key（或配置 SERPER_API_KEY 环境变量）"
                  : "Enter serper.dev API Key (or set SERPER_API_KEY)"
            }
            className={TOOLS_INPUT_CLS}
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
                onClick={() => void onClearSecret({ clearBochaApiKey: true })}
                className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
              >
                <Trash2 size={11} />
                {isZh ? "清除" : "Clear"}
              </button>
            )}
          </div>
          <input
            type="password"
            value={searchSecrets.bocha}
            onChange={(e) => onSetSearchSecret("bocha", e.target.value)}
            placeholder={
              config.search.hasBochaApiKey ? config.search.bochaApiKeyPreview : "sk-..."
            }
            className={TOOLS_INPUT_CLS}
          />
        </div>
      )}

      {selectedEngineId === "zhipu" && (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <label className={TOOLS_LABEL_CLS}>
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
                    onClick={() => onUpdateSearch({ zhipuSearchEngine: tier.id })}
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
                  onClick={() => void onClearSecret({ clearZhipuApiKey: true })}
                  className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              )}
            </div>
            <input
              type="password"
              value={searchSecrets.zhipu}
              onChange={(e) => onSetSearchSecret("zhipu", e.target.value)}
              placeholder={
                config.search.hasZhipuApiKey
                  ? config.search.zhipuApiKeyPreview
                  : isZh
                    ? "留空则复用模型页智谱 / Z.AI Key"
                    : "Leave blank to reuse Zhipu / Z.AI key"
              }
              className={TOOLS_INPUT_CLS}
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
                onClick={() => void onClearSecret({ clearTavilyApiKey: true })}
                className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
              >
                <Trash2 size={11} />
                {isZh ? "清除" : "Clear"}
              </button>
            )}
          </div>
          <input
            type="password"
            value={searchSecrets.tavily}
            onChange={(e) => onSetSearchSecret("tavily", e.target.value)}
            placeholder={
              config.search.hasTavilyApiKey ? config.search.tavilyApiKeyPreview : "tvly-..."
            }
            className={TOOLS_INPUT_CLS}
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
                onClick={() => void onClearSecret({ clearDeepseekApiKey: true })}
                className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
              >
                <Trash2 size={11} />
                {isZh ? "清除" : "Clear"}
              </button>
            )}
          </div>
          <input
            type="password"
            value={searchSecrets.deepseek}
            onChange={(e) => onSetSearchSecret("deepseek", e.target.value)}
            placeholder={
              config.search.hasDeepseekApiKey
                ? config.search.deepseekApiKeyPreview
                : isZh
                  ? "留空则自动复用模型页的 DeepSeek Key"
                  : "Leave blank to reuse DeepSeek key"
            }
            className={TOOLS_INPUT_CLS}
          />
        </div>
      )}

      {selectedEngineId === "searxng" && (
        <div>
          <label className={TOOLS_LABEL_CLS}>
            {isZh ? "SearXNG 实例地址" : "SearXNG Base URL"}
          </label>
          <input
            type="url"
            value={config.search.searxngUrl}
            onChange={(e) => onUpdateSearch({ searxngUrl: e.target.value })}
            placeholder="http://127.0.0.1:8080"
            className={TOOLS_INPUT_CLS}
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
  );
}
