"use client";

import { useEffect, useRef } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Download,
  FileScan,
  Loader2,
  Play,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { SelectDropdown } from "../SelectDropdown";
import {
  OCR_MODEL_PRESETS,
  OCR_PROVIDER_PRESETS,
  TOOLS_INPUT_CLS,
  TOOLS_LABEL_CLS,
  type ClearSecretPatch,
  type InheritedInfo,
  type ModelFetchTarget,
  type RemoteModelOption,
  type TestResult,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";

interface OcrSettingsCardProps {
  isZh: boolean;
  config: ToolsConfigView;
  inherited: InheritedInfo | null;
  ocrKeyInput: string;
  onOcrKeyInputChange: (value: string) => void;
  onUpdateOcr: (patch: Partial<ToolsConfigView["ocr"]>) => void;
  onClearSecret: (patch: ClearSecretPatch) => Promise<boolean>;
  testing: ToolsTestKind | null;
  ocrTestResult: TestResult | undefined;
  onTestOcr: () => void;
  fetchingModels: ModelFetchTarget | null;
  fetchedOcrModels: RemoteModelOption[] | undefined;
  modelFilter: string;
  onModelFilterChange: (value: string) => void;
  pickerOpen: ModelFetchTarget | null;
  onSetPickerOpen: (target: ModelFetchTarget | null) => void;
  onFetchOcrModels: () => void;
}

export function OcrSettingsCard({
  isZh,
  config,
  inherited,
  ocrKeyInput,
  onOcrKeyInputChange,
  onUpdateOcr,
  onClearSecret,
  testing,
  ocrTestResult,
  onTestOcr,
  fetchingModels,
  fetchedOcrModels,
  modelFilter,
  onModelFilterChange,
  pickerOpen,
  onSetPickerOpen,
  onFetchOcrModels,
}: OcrSettingsCardProps) {
  const ocrComboRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (pickerOpen !== "ocr") return;
    const onDown = (e: MouseEvent) => {
      if (!ocrComboRef.current?.contains(e.target as Node)) {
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

  return (
    <section className="rounded-xl border border-line bg-app/50 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-warning/15 text-warning">
            <FileScan size={15} />
          </span>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-fg">
                {isZh ? "数据手册 OCR" : "Datasheet OCR"}
              </span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
                <input
                  type="checkbox"
                  checked={config.ocr.enabled}
                  onChange={(e) => onUpdateOcr({ enabled: e.target.checked })}
                  className="h-3.5 w-3.5 accent-accent"
                />
                {isZh ? "启用" : "Enabled"}
              </label>
            </div>
            <div className="text-[11.5px] text-fg-muted">
              {isZh
                ? "按页把扫描版/复杂表格芯片 PDF 转成干净 Markdown 并本地缓存，让纯文本模型（DS/GLM）也能精准读手册"
                : "Extracts scanned/table-heavy datasheet pages into cached Markdown for text-only or multimodal agents"}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onTestOcr}
          disabled={testing !== null}
          className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
        >
          {testing === "ocr" ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />}
          {isZh ? "测试连接" : "Test"}
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div>
          <label className={TOOLS_LABEL_CLS}>{isZh ? "OCR 引擎" : "OCR Provider"}</label>
          <SelectDropdown
            value={config.ocr.provider}
            onChange={(v) => {
              const nextProv = v as "mistral" | "zhipu" | "openai_compat" | "vision_fallback";
              const preset = OCR_PROVIDER_PRESETS.find((p) => p.id === nextProv);
              onUpdateOcr({
                provider: nextProv,
                modelId: preset?.defaultModel || config.ocr.modelId,
                baseUrl: preset?.defaultBaseUrl ?? config.ocr.baseUrl,
              });
              onSetPickerOpen(null);
            }}
            options={OCR_PROVIDER_PRESETS.map((p) => ({
              value: p.id,
              label: isZh ? p.zh : p.en,
            }))}
            buttonClassName="rounded-lg"
          />
        </div>

        <div ref={ocrComboRef} className="relative">
          <label className={TOOLS_LABEL_CLS}>{isZh ? "OCR 模型 ID" : "OCR Model ID"}</label>
          <div className="flex items-center gap-1.5">
            <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
              <input
                type="text"
                value={config.ocr.modelId}
                onChange={(e) => onUpdateOcr({ modelId: e.target.value })}
                placeholder="mistral-ocr-4-1"
                className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
              />
              <button
                type="button"
                aria-label={isZh ? "选择 OCR 模型" : "Select OCR model"}
                aria-expanded={pickerOpen === "ocr"}
                onClick={() => onSetPickerOpen(pickerOpen === "ocr" ? null : "ocr")}
                className={cn(
                  "flex shrink-0 items-center justify-center border-l border-line/70 px-2.5 text-fg-muted transition hover:bg-raised hover:text-fg",
                  pickerOpen === "ocr" && "bg-raised text-fg",
                )}
              >
                <ChevronDown
                  size={14}
                  className={cn(
                    "transition-transform duration-150",
                    pickerOpen === "ocr" && "rotate-180 text-accent",
                  )}
                />
              </button>
            </div>
            <button
              type="button"
              onClick={onFetchOcrModels}
              disabled={fetchingModels !== null}
              title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
              className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
            >
              {fetchingModels === "ocr" ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Download size={12} />
              )}
              {isZh ? "获取模型" : "Fetch"}
            </button>
          </div>

          {pickerOpen === "ocr" && (
            <div className="panel-pop glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-line-strong/80 p-2 shadow-lg">
              <div className="mb-1.5 flex items-center gap-1.5">
                <input
                  type="text"
                  value={modelFilter}
                  onChange={(e) => onModelFilterChange(e.target.value)}
                  placeholder={isZh ? "筛选模型 ID（如 ocr / glm）..." : "Filter model IDs..."}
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

              <div className="max-h-52 space-y-2 overflow-y-auto pr-0.5">
                {(() => {
                  const q = modelFilter.trim().toLowerCase();
                  const presets = OCR_MODEL_PRESETS.filter((id) =>
                    !q ? true : id.toLowerCase().includes(q),
                  );
                  const remote = (fetchedOcrModels ?? []).filter(
                    (m) =>
                      !OCR_MODEL_PRESETS.includes(m.id) &&
                      (!q ? true : m.id.toLowerCase().includes(q)),
                  );
                  const recommendedId = OCR_PROVIDER_PRESETS.find(
                    (p) => p.id === config.ocr.provider,
                  )?.defaultModel;
                  return (
                    <>
                      {presets.length > 0 && (
                        <div>
                          <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                            {isZh ? "常用 OCR 预设" : "Presets"}
                          </div>
                          <div className="space-y-0.5">
                            {presets.map((id) => {
                              const selected = config.ocr.modelId === id;
                              const isRec = recommendedId === id;
                              return (
                                <button
                                  key={id}
                                  type="button"
                                  onClick={() => {
                                    onUpdateOcr({ modelId: id });
                                    onSetPickerOpen(null);
                                  }}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[12px] transition hover:bg-raised",
                                    selected ? "bg-accent/14 text-accent" : "text-fg",
                                  )}
                                >
                                  <span className="truncate">{id}</span>
                                  <span className="flex shrink-0 items-center gap-1.5">
                                    {isRec && (
                                      <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-px font-sans text-[10px] text-warning">
                                        {isZh ? "推荐" : "Rec"}
                                      </span>
                                    )}
                                    {selected && <Check size={13} className="text-success" />}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {remote.length > 0 && (
                        <div>
                          <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                            {isZh
                              ? `接口返回模型（${remote.length}）`
                              : `Remote Models (${remote.length})`}
                          </div>
                          <div className="space-y-0.5">
                            {remote.slice(0, 60).map((m) => {
                              const selected = config.ocr.modelId === m.id;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  onClick={() => {
                                    onUpdateOcr({ modelId: m.id });
                                    onSetPickerOpen(null);
                                  }}
                                  className={cn(
                                    "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[11.5px] transition hover:bg-raised",
                                    selected ? "bg-accent/14 text-accent" : "text-fg-secondary",
                                  )}
                                >
                                  <span className="truncate">{m.id}</span>
                                  <span className="flex shrink-0 items-center gap-1.5">
                                    {m.ocr && (
                                      <span className="rounded border border-warning/25 bg-warning/12 px-1.5 py-px font-sans text-[10px] text-warning">
                                        OCR
                                      </span>
                                    )}
                                    {selected && <Check size={13} className="text-success" />}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {(fetchedOcrModels?.length ?? 0) === 0 && (
                        <button
                          type="button"
                          onClick={onFetchOcrModels}
                          disabled={fetchingModels !== null}
                          className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong/80 px-2.5 py-1.5 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
                        >
                          {fetchingModels === "ocr" ? (
                            <Loader2 size={12} className="animate-spin" />
                          ) : (
                            <Download size={12} />
                          )}
                          {isZh ? "从当前接口拉取全部可用模型" : "Fetch all models from API"}
                        </button>
                      )}
                    </>
                  );
                })()}
              </div>
            </div>
          )}
        </div>

        <div>
          <label className={TOOLS_LABEL_CLS}>Base URL</label>
          <input
            type="url"
            value={config.ocr.baseUrl}
            onChange={(e) => onUpdateOcr({ baseUrl: e.target.value })}
            placeholder="https://api.mistral.ai/v1"
            className={TOOLS_INPUT_CLS}
          />
        </div>

        <div>
          <div className="mb-1 flex items-center justify-between">
            <label className="text-[11.5px] font-medium text-fg-secondary">
              {isZh ? "API Key（可选覆盖）" : "API Key (Optional)"}
            </label>
            {config.ocr.hasApiKey ? (
              <button
                type="button"
                onClick={() => void onClearSecret({ clearOcrKey: true })}
                className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
              >
                <Trash2 size={11} />
                {isZh ? "清除" : "Clear"}
              </button>
            ) : config.ocr.provider === "mistral" && inherited?.mistralKey ? (
              <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                {isZh ? "已复用 Mistral 密钥" : "Reusing Mistral key"}
              </span>
            ) : config.ocr.provider === "zhipu" && inherited?.zhipuKey ? (
              <span className="rounded bg-success/15 px-1.5 py-0.5 text-[10.5px] text-success">
                {isZh ? "已复用智谱密钥" : "Reusing Zhipu key"}
              </span>
            ) : null}
          </div>
          <input
            type="password"
            value={ocrKeyInput}
            onChange={(e) => onOcrKeyInputChange(e.target.value)}
            placeholder={
              config.ocr.hasApiKey
                ? config.ocr.apiKeyPreview
                : isZh
                  ? "留空则自动复用模型页的对应提供商密钥"
                  : "Leave blank to reuse provider key"
            }
            className={TOOLS_INPUT_CLS}
          />
        </div>

        <div className="sm:col-span-2">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[12px] text-fg-secondary">
            <input
              type="checkbox"
              checked={config.ocr.autoFallbackScanned}
              onChange={(e) => onUpdateOcr({ autoFallbackScanned: e.target.checked })}
              className="h-3.5 w-3.5 accent-accent"
            />
            {isZh
              ? "检测到扫描版 / 无文本层 PDF 时，在 fetch_datasheet 中提示并优先建议按页调用 OCR"
              : "Recommend page-level OCR automatically when a scanned / textless datasheet PDF is detected"}
          </label>
        </div>
      </div>

      {ocrTestResult && (
        <div
          className={cn(
            "mt-3 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[11.5px]",
            ocrTestResult.ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
          )}
        >
          {ocrTestResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
          <span>{ocrTestResult.message}</span>
        </div>
      )}
    </section>
  );
}
