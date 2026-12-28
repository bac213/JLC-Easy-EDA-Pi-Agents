"use client";

import { useState } from "react";
import { Globe, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  ALL_SEARCH_ENGINES,
  SEARCH_ENGINE_META,
  type ClearSecretPatch,
  type EngineKeyState,
  type EngineReadyState,
  type InheritedInfo,
  type ModelFetchTarget,
  type RemoteModelOption,
  type SearchEngineId,
  type SearchSecretInputs,
  type SearchTestOptions,
  type TestResult,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";
import { SearchEngineBoard } from "./SearchEngineBoard";
import { SearchEngineConfigPanel } from "./SearchEngineConfigPanel";
import { SearchPlayground } from "./SearchPlayground";

interface SearchSettingsCardProps {
  isZh: boolean;
  config: ToolsConfigView;
  inherited: InheritedInfo | null;
  searchSecrets: SearchSecretInputs;
  onSetSearchSecret: (key: keyof SearchSecretInputs, value: string) => void;
  onUpdateSearch: (patch: Partial<ToolsConfigView["search"]>) => void;
  onClearSecret: (patch: ClearSecretPatch) => Promise<boolean>;
  hasUnsavedSearchDraft: boolean;
  testing: ToolsTestKind | null;
  testingSearchTarget: string | null;
  searchTestResult: TestResult | undefined;
  onTestSearch: (opts?: SearchTestOptions) => void;
  fetchingModels: ModelFetchTarget | null;
  fetchedGeminiModels: RemoteModelOption[] | undefined;
  geminiModelFilter: string;
  onGeminiModelFilterChange: (value: string) => void;
  pickerOpen: ModelFetchTarget | null;
  onSetPickerOpen: (target: ModelFetchTarget | null) => void;
  onFetchGeminiModels: () => void;
  geminiModelsStatus: { ok: boolean; message: string } | null;
}

export function SearchSettingsCard({
  isZh,
  config,
  inherited,
  searchSecrets,
  onSetSearchSecret,
  onUpdateSearch,
  onClearSecret,
  hasUnsavedSearchDraft,
  testing,
  testingSearchTarget,
  searchTestResult,
  onTestSearch,
  fetchingModels,
  fetchedGeminiModels,
  geminiModelFilter,
  onGeminiModelFilterChange,
  pickerOpen,
  onSetPickerOpen,
  onFetchGeminiModels,
  geminiModelsStatus,
}: SearchSettingsCardProps) {
  const [selectedEngineId, setSelectedEngineId] = useState<SearchEngineId>("gemini_grounding");
  const [searchTestQuery, setSearchTestQuery] = useState("TPS61023 datasheet pdf");

  const keyStates: {
    gemini: EngineKeyState;
    serper: EngineKeyState;
    bocha: EngineKeyState;
    zhipu: EngineKeyState;
    tavily: EngineKeyState;
    deepseek: EngineKeyState;
    searxng: EngineKeyState;
  } = {
    gemini: config.search.hasGeminiApiKey
      ? "configured"
      : inherited?.geminiKey
        ? "inherited"
        : "unset",
    serper: config.search.hasSerperApiKey
      ? "configured"
      : inherited?.serperEnv
        ? "inherited"
        : "unset",
    bocha: config.search.hasBochaApiKey
      ? "configured"
      : inherited?.bochaEnv
        ? "inherited"
        : "unset",
    zhipu: config.search.hasZhipuApiKey
      ? "configured"
      : inherited?.zhipuKey
        ? "inherited"
        : "unset",
    tavily: config.search.hasTavilyApiKey
      ? "configured"
      : inherited?.tavilyEnv
        ? "inherited"
        : "unset",
    deepseek: config.search.hasDeepseekApiKey
      ? "configured"
      : inherited?.deepseekKey
        ? "inherited"
        : "unset",
    searxng: config.search.searxngUrl.trim()
      ? "configured"
      : inherited?.searxngEnv
        ? "inherited"
        : "unset",
  };

  const getEngineReadyState = (id: SearchEngineId): EngineReadyState => {
    if (SEARCH_ENGINE_META[id].isFree) return "free";
    if (id === "gemini_grounding") return keyStates.gemini;
    if (id === "serper") return keyStates.serper;
    if (id === "bocha") return keyStates.bocha;
    if (id === "zhipu") return keyStates.zhipu;
    if (id === "tavily") return keyStates.tavily;
    if (id === "deepseek") return keyStates.deepseek;
    return keyStates.searxng;
  };

  const enabledEngines = config.search.enabledEngines;
  const disabledEngines = ALL_SEARCH_ENGINES.filter((id) => !enabledEngines.includes(id));

  const updateEnabledEngines = (nextEnabled: SearchEngineId[]) => {
    onUpdateSearch({
      provider: "auto",
      enabledEngines: nextEnabled,
      hasCustomEnabledEngines: true,
    });
  };

  const enableEngine = (id: SearchEngineId, insertBeforeId?: SearchEngineId) => {
    const without = enabledEngines.filter((x) => x !== id);
    if (insertBeforeId && without.includes(insertBeforeId)) {
      const idx = without.indexOf(insertBeforeId);
      const next = [...without.slice(0, idx), id, ...without.slice(idx)];
      updateEnabledEngines(next);
    } else {
      updateEnabledEngines([...without, id]);
    }
  };

  const disableEngine = (id: SearchEngineId) => {
    if (!enabledEngines.includes(id)) return;
    updateEnabledEngines(enabledEngines.filter((x) => x !== id));
  };

  const moveEnabledEngine = (id: SearchEngineId, delta: -1 | 1) => {
    const idx = enabledEngines.indexOf(id);
    if (idx < 0) return;
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= enabledEngines.length) return;
    const next = [...enabledEngines];
    const [moved] = next.splice(idx, 1);
    next.splice(nextIdx, 0, moved!);
    updateEnabledEngines(next);
  };

  const resetDefaultEngineOrder = () => {
    const defaults: SearchEngineId[] = [];
    const add = (id: SearchEngineId) => {
      if (!defaults.includes(id)) defaults.push(id);
    };
    if (keyStates.gemini !== "unset") add("gemini_grounding");
    if (keyStates.bocha !== "unset") add("bocha");
    if (keyStates.zhipu !== "unset") add("zhipu");
    if (keyStates.serper !== "unset") add("serper");
    if (keyStates.tavily !== "unset") add("tavily");
    if (config.search.hasDeepseekApiKey) add("deepseek");
    if (keyStates.searxng !== "unset") add("searxng");
    add("bing");
    add("duckduckgo");
    add("sogou");
    add("baidu");
    updateEnabledEngines(defaults);
  };

  const runSearchTestWithQuery = (opts?: SearchTestOptions) => {
    onTestSearch({
      ...opts,
      query: opts?.query ?? searchTestQuery,
    });
  };

  return (
    <section className="rounded-xl border border-line bg-app/50 p-4">
      {/* Card Header + Active Count & Reset */}
      <div className="mb-3.5 flex flex-wrap items-start justify-between gap-2.5">
        <div className="flex items-start gap-2.5">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-info/15 text-info ring-1 ring-info/20">
            <Globe size={16} />
          </span>
          <div>
            <div className="text-[13.5px] font-semibold tracking-tight text-fg">
              {isZh ? "网络搜索与引擎调度" : "Web Search & Engine Pipeline"}
            </div>
            <div className="mt-0.5 text-[11.5px] text-fg-muted">
              {isZh
                ? "上方启用栏按 #1 → #N 顺序依次请求，下方禁用栏不会发起调用；自由拖动可启停或排优先级，单击卡片打开对应配置"
                : "Enabled lane runs in #1 → #N priority order; disabled engines are never queried. Drag to enable/reorder, click any card to configure."}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium",
              enabledEngines.length > 0
                ? "border-success/30 bg-success/12 text-success"
                : "border-danger/35 bg-danger/12 text-danger",
            )}
          >
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                enabledEngines.length > 0 ? "bg-success" : "bg-danger",
              )}
            />
            {enabledEngines.length > 0
              ? isZh
                ? `已启用 ${enabledEngines.length} 个渠道`
                : `${enabledEngines.length} enabled`
              : isZh
                ? "未启用任何渠道"
                : "No engines enabled"}
          </span>
          <button
            type="button"
            onClick={resetDefaultEngineOrder}
            title={isZh ? "按已配置密钥与免费兜底恢复推荐顺序" : "Reset to recommended order"}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2 py-1 text-[11px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
          >
            <RotateCcw size={11} />
            {isZh ? "推荐排序" : "Reset"}
          </button>
        </div>
      </div>

      <SearchEngineBoard
        isZh={isZh}
        enabledEngines={enabledEngines}
        disabledEngines={disabledEngines}
        selectedEngineId={selectedEngineId}
        getEngineReadyState={getEngineReadyState}
        onSelectEngine={setSelectedEngineId}
        onEnableEngine={enableEngine}
        onDisableEngine={disableEngine}
        onMoveEnabledEngine={moveEnabledEngine}
      />

      <SearchEngineConfigPanel
        isZh={isZh}
        config={config}
        inherited={inherited}
        selectedEngineId={selectedEngineId}
        selectedRankIdx={enabledEngines.indexOf(selectedEngineId)}
        searchSecrets={searchSecrets}
        onSetSearchSecret={onSetSearchSecret}
        onUpdateSearch={onUpdateSearch}
        onClearSecret={onClearSecret}
        onEnableEngine={enableEngine}
        onDisableEngine={disableEngine}
        keyStates={keyStates}
        testing={testing}
        testingSearchTarget={testingSearchTarget}
        onTestSearch={runSearchTestWithQuery}
        fetchingModels={fetchingModels}
        fetchedGeminiModels={fetchedGeminiModels}
        modelFilter={geminiModelFilter}
        onModelFilterChange={onGeminiModelFilterChange}
        pickerOpen={pickerOpen}
        onSetPickerOpen={onSetPickerOpen}
        onFetchGeminiModels={onFetchGeminiModels}
        geminiModelsStatus={geminiModelsStatus}
      />

      <SearchPlayground
        isZh={isZh}
        config={config}
        inherited={inherited}
        jinaKeyInput={searchSecrets.jina}
        onSetSearchSecret={onSetSearchSecret}
        onUpdateSearch={onUpdateSearch}
        onClearSecret={onClearSecret}
        searchTestQuery={searchTestQuery}
        onSearchTestQueryChange={setSearchTestQuery}
        hasUnsavedSearchDraft={hasUnsavedSearchDraft}
        testing={testing}
        testingSearchTarget={testingSearchTarget}
        searchTestResult={searchTestResult}
        onTestSearch={runSearchTestWithQuery}
      />
    </section>
  );
}
