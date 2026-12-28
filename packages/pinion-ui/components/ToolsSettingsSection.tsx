"use client";

import { Loader2 } from "lucide-react";
import { ConfigPresetsBar } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import type { ToolsConfigView } from "./tools-settings/config";
import { OcrSettingsCard } from "./tools-settings/OcrSettingsCard";
import { SearchSettingsCard } from "./tools-settings/SearchSettingsCard";
import { useToolsSettings } from "./tools-settings/useToolsSettings";
import { VisionSettingsCard } from "./tools-settings/VisionSettingsCard";

export function ToolsSettingsSection({
  onFeedback,
}: {
  onFeedback?: (msg: string) => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const {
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
  } = useToolsSettings({ isZh, onFeedback });

  if (loading) {
    return (
      <div className="flex items-center gap-2 py-8 text-[12.5px] text-fg-muted">
        <Loader2 size={14} className="animate-spin" />
        {isZh ? "正在读取搜索与视觉配置..." : "Loading tools configuration..."}
      </div>
    );
  }

  if (!config) {
    return (
      <div className="flex items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/10 px-4 py-3 text-[12.5px] text-danger">
        <span>
          {isZh ? "读取搜索与视觉配置失败：" : "Failed to load tools config: "}
          {loadError || "Unknown error"}
        </span>
        <button
          type="button"
          onClick={() => void load()}
          className="btn-press rounded-lg border border-danger/40 px-2.5 py-1 text-[11.5px] font-medium hover:bg-danger/15"
        >
          {isZh ? "重试" : "Retry"}
        </button>
      </div>
    );
  }

  const updateSearch = (patch: Partial<ToolsConfigView["search"]>) => {
    setConfig((prev) =>
      prev ? { ...prev, search: { ...prev.search, ...patch } } : prev,
    );
  };

  const updateOcr = (patch: Partial<ToolsConfigView["ocr"]>) => {
    setConfig((prev) =>
      prev ? { ...prev, ocr: { ...prev.ocr, ...patch } } : prev,
    );
  };

  const updateVision = (patch: Partial<ToolsConfigView["vision"]>) => {
    setConfig((prev) =>
      prev ? { ...prev, vision: { ...prev.vision, ...patch } } : prev,
    );
  };

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "网络搜索、视觉模型与文档 OCR" : "Web Search, Vision Model & Document OCR"}
        description={
          isZh
            ? "配置保存在 pi-home/tools-config.json，daemon 实时热读取无需重启。API Key 留空时将自动复用「模型」页中对应提供商的密钥。"
            : "Stored in pi-home/tools-config.json and hot-reloaded by daemon. Blank API keys automatically inherit from configured provider credentials."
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
        placeholderZh="输入方案名，如 Mistral OCR / 智谱全套"
        placeholderEn="Profile name, e.g. Mistral OCR"
      />

      <SearchSettingsCard
        isZh={isZh}
        config={config}
        inherited={inherited}
        searchSecrets={searchSecrets}
        onSetSearchSecret={setSearchSecret}
        onUpdateSearch={updateSearch}
        onClearSecret={(patch) => saveConfig(patch)}
        hasUnsavedSearchDraft={hasUnsavedSearchDraft}
        testing={testing}
        testingSearchTarget={testingSearchTarget}
        searchTestResult={testResults.search}
        onTestSearch={(opts) => void runTest("search", opts)}
        fetchingModels={fetchingModels}
        fetchedGeminiModels={fetchedModels.gemini_grounding}
        geminiModelFilter={modelFilter.gemini_grounding}
        onGeminiModelFilterChange={(value) =>
          setModelFilter((prev) => ({ ...prev, gemini_grounding: value }))
        }
        pickerOpen={pickerOpen}
        onSetPickerOpen={setPickerOpen}
        onFetchGeminiModels={() => void fetchRemoteModels("gemini_grounding")}
        geminiModelsStatus={geminiModelsStatus}
      />

      <OcrSettingsCard
        isZh={isZh}
        config={config}
        inherited={inherited}
        ocrKeyInput={ocrKeyInput}
        onOcrKeyInputChange={setOcrKeyInput}
        onUpdateOcr={updateOcr}
        onClearSecret={(patch) => saveConfig(patch)}
        testing={testing}
        ocrTestResult={testResults.ocr}
        onTestOcr={() => void runTest("ocr")}
        fetchingModels={fetchingModels}
        fetchedOcrModels={fetchedModels.ocr}
        modelFilter={modelFilter.ocr}
        onModelFilterChange={(value) =>
          setModelFilter((prev) => ({ ...prev, ocr: value }))
        }
        pickerOpen={pickerOpen}
        onSetPickerOpen={setPickerOpen}
        onFetchOcrModels={() => void fetchRemoteModels("ocr")}
      />

      <VisionSettingsCard
        isZh={isZh}
        config={config}
        inherited={inherited}
        configuredModels={configuredModels}
        matchedVisionModel={matchedVisionModel}
        modelsLoading={modelsLoading}
        onRefreshModels={() => void loadConfiguredModels()}
        visionKeyInput={visionKeyInput}
        onVisionKeyInputChange={setVisionKeyInput}
        onUpdateVision={updateVision}
        onClearSecret={(patch) => saveConfig(patch)}
        testing={testing}
        visionTestResult={testResults.vision}
        onTestVision={() => void runTest("vision")}
        fetchingModels={fetchingModels}
        fetchedVisionModels={fetchedModels.vision}
        modelFilter={modelFilter.vision}
        onModelFilterChange={(value) =>
          setModelFilter((prev) => ({ ...prev, vision: value }))
        }
        pickerOpen={pickerOpen}
        onSetPickerOpen={setPickerOpen}
        onFetchVisionModels={() => void fetchRemoteModels("vision")}
      />

      {configPath && (
        <div className="text-[11px] text-fg-faint">
          {isZh ? "配置文件：" : "Config file: "}
          <code className="font-mono text-fg-subtle">{configPath}</code>
        </div>
      )}
    </div>
  );
}
