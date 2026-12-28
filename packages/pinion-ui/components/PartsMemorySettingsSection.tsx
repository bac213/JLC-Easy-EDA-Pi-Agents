"use client";

import { AlertCircle, Check, Database, Layers, Loader2 } from "lucide-react";
import { ConfigPresetsBar } from "./ConfigPresetsBar";
import { useI18n } from "./I18nProvider";
import { SelectDropdown } from "./SelectDropdown";
import { EmbeddingSection } from "./parts-memory-settings/EmbeddingSection";
import { RerankerSection } from "./parts-memory-settings/RerankerSection";
import { StorageHealthSection } from "./parts-memory-settings/StorageHealthSection";
import { SummarizerSection } from "./parts-memory-settings/SummarizerSection";
import type { TrustLevel } from "./parts-memory-settings/types";
import { LABEL_CLS, SECTION_CLS, Switch } from "./parts-memory-settings/ui";
import { usePartsMemorySettings } from "./parts-memory-settings/usePartsMemorySettings";

export function PartsMemorySettingsSection({
  onFeedback,
  onOpenLibrary,
}: {
  onFeedback?: (msg: string) => void;
  onOpenLibrary?: () => void;
}) {
  const { locale } = useI18n();
  const isZh = locale === "zh-CN";

  const state = usePartsMemorySettings({ isZh, onFeedback });
  const { loading, loadError, saving, config, setConfig } = state;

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
          onClick={() => void state.load()}
          className="btn-press rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
        >
          {isZh ? "重试" : "Retry"}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <ConfigPresetsBar
        title={isZh ? "物料记忆与混合 RAG" : "Parts Memory & Hybrid RAG"}
        description={
          isZh
            ? "配置保存在 pi-home/tools-config.json 的 memory 段，daemon 实时热读取。外部 API Key 留空时自动复用「模型」页中对应提供商的密钥。"
            : "Stored in the memory section of pi-home/tools-config.json and hot-reloaded by daemon. Blank API keys automatically inherit from configured provider credentials."
        }
        isZh={isZh}
        saving={saving}
        onSave={async () => {
          await state.saveConfig();
        }}
        onRefresh={async () => {
          await Promise.all([state.load(), state.loadConfiguredModels()]);
        }}
        refreshing={loading || state.modelsLoading}
        presets={state.presets}
        activePresetId={state.activePresetId}
        onApplyPreset={state.handleApplyPreset}
        onSavePreset={state.handleSavePreset}
        onDeletePreset={state.handleDeletePreset}
        placeholderZh="输入方案名，如 本地离线 / SiliconFlow 语义"
        placeholderEn="Profile name, e.g. Local offline / SiliconFlow"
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
            onClick={() => state.applyTemplate("lite")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Lite 零模型（随包种子向量 + 重排）" : "Tier 1 · Lite (Seed vectors + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => state.applyTemplate("standard")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Standard 本地 ONNX（Gemma2 + 重排）" : "Tier 2 · Standard (Local ONNX + Rerank)"}
          </button>
          <button
            type="button"
            onClick={() => state.applyTemplate("pro")}
            className="btn-press rounded-lg border border-line-strong/75 bg-panel px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:border-accent/60 hover:text-fg"
          >
            {isZh ? "Pro 外部 API（云端 / vLLM 语义 + 重排）" : "Tier 3 · Pro (External API + Rerank)"}
          </button>
        </div>
      </div>

      {/* 1. BASIC BEHAVIOR */}
      <section className={SECTION_CLS}>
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
                ? "控制选型交付时如何把常用料沉淀进统一 SQLite 物料库"
                : "How finalized selections are ingested into the unified SQLite parts library"}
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
            <label className={LABEL_CLS}>{isZh ? "默认入库信任等级" : "Default trust level on ingest"}</label>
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
      <EmbeddingSection
        config={config}
        onConfigChange={setConfig}
        inherited={state.inherited}
        localModelsCached={state.localModelsCached}
        customDim={state.customDim}
        onCustomDimChange={state.setCustomDim}
        embeddingKeyInput={state.embeddingKeyInput}
        onEmbeddingKeyInputChange={state.setEmbeddingKeyInput}
        testing={state.testing}
        testResult={state.testResults.embedding}
        onRunTest={state.runTest}
        fetchingModels={state.fetchingModels}
        fetchedModels={state.fetchedModels.embedding}
        onFetchModels={state.fetchRemoteModels}
        pickerOpen={state.pickerOpen}
        onTogglePicker={state.setPickerOpen}
        modelFilter={state.modelFilter.embedding}
        onModelFilterChange={(v) => state.setModelFilter((prev) => ({ ...prev, embedding: v }))}
        onSaveConfig={state.saveConfig}
        isZh={isZh}
      />

      {/* 3. RERANKER ENGINE */}
      <RerankerSection
        config={config}
        onConfigChange={setConfig}
        inherited={state.inherited}
        localModelsCached={state.localModelsCached}
        rerankerKeyInput={state.rerankerKeyInput}
        onRerankerKeyInputChange={state.setRerankerKeyInput}
        testing={state.testing}
        testResult={state.testResults.reranker}
        onRunTest={state.runTest}
        fetchingModels={state.fetchingModels}
        fetchedModels={state.fetchedModels.reranker}
        onFetchModels={state.fetchRemoteModels}
        pickerOpen={state.pickerOpen}
        onTogglePicker={state.setPickerOpen}
        modelFilter={state.modelFilter.reranker}
        onModelFilterChange={(v) => state.setModelFilter((prev) => ({ ...prev, reranker: v }))}
        onSaveConfig={state.saveConfig}
        isZh={isZh}
      />

      {/* 4. ASYNC SUMMARIZER */}
      <SummarizerSection
        config={config}
        onConfigChange={setConfig}
        inherited={state.inherited}
        configuredModels={state.configuredModels}
        modelsLoading={state.modelsLoading}
        matchedSummarizerModel={state.matchedSummarizerModel}
        onReloadModels={state.loadConfiguredModels}
        summarizerKeyInput={state.summarizerKeyInput}
        onSummarizerKeyInputChange={state.setSummarizerKeyInput}
        testing={state.testing}
        testResult={state.testResults.summarizer}
        onRunTest={state.runTest}
        fetchingModels={state.fetchingModels}
        fetchedModels={state.fetchedModels.summarizer}
        onFetchModels={state.fetchRemoteModels}
        pickerOpen={state.pickerOpen}
        onTogglePicker={state.setPickerOpen}
        modelFilter={state.modelFilter.summarizer}
        onModelFilterChange={(v) => state.setModelFilter((prev) => ({ ...prev, summarizer: v }))}
        onSaveConfig={state.saveConfig}
        isZh={isZh}
      />

      {/* 5. UNIFIED STORAGE HEALTH, VECTOR SPACES & KNOWLEDGE PACKAGES */}
      <StorageHealthSection
        config={config}
        onConfigChange={setConfig}
        stats={state.stats}
        daemonOnline={state.daemonOnline}
        activeReindexJob={state.activeReindexJob}
        saving={saving}
        maintaining={state.maintaining}
        switchingSpaceId={state.switchingSpaceId}
        deletingSpaceId={state.deletingSpaceId}
        spaceBanner={state.spaceBanner}
        onDismissBanner={() => state.setSpaceBanner(null)}
        mergeResult={state.mergeResult}
        exportResult={state.exportResult}
        onOpenLibrary={onOpenLibrary}
        onSwitchSpace={state.handleSwitchSpace}
        onResetAutoSpace={state.handleResetAutoSpace}
        onDeleteSpace={state.handleDeleteSpace}
        onRunMaintenance={state.runMaintenance}
        onMergePackageFile={state.handleMergePackageFile}
        onExportPrivate={state.handleExportPrivate}
        isZh={isZh}
      />

      {/* UNIFIED SAVE */}
      <div className="flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void state.saveConfig()}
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

      {state.configPath && (
        <div className="text-[11px] text-fg-faint">
          {isZh ? "配置文件：" : "Config file: "}
          <code className="font-mono text-fg-subtle">{state.configPath}</code>
        </div>
      )}
    </div>
  );
}
