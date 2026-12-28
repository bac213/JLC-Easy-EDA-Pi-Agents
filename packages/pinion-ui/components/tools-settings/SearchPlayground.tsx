"use client";

import { useState } from "react";
import {
  AlertCircle,
  Check,
  Cpu,
  ExternalLink,
  Loader2,
  Package,
  Play,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  extractHost,
  SEARCH_QUICK_PRESETS,
  TOOLS_INPUT_CLS,
  type ClearSecretPatch,
  type InheritedInfo,
  type SearchSecretInputs,
  type SearchTestOptions,
  type TestResult,
  type ToolsConfigView,
  type ToolsTestKind,
} from "./config";

interface SearchPlaygroundProps {
  isZh: boolean;
  config: ToolsConfigView;
  inherited: InheritedInfo | null;
  jinaKeyInput: string;
  onSetSearchSecret: (key: keyof SearchSecretInputs, value: string) => void;
  onUpdateSearch: (patch: Partial<ToolsConfigView["search"]>) => void;
  onClearSecret: (patch: ClearSecretPatch) => Promise<boolean>;
  searchTestQuery: string;
  onSearchTestQueryChange: (value: string) => void;
  hasUnsavedSearchDraft: boolean;
  testing: ToolsTestKind | null;
  testingSearchTarget: string | null;
  searchTestResult: TestResult | undefined;
  onTestSearch: (opts?: SearchTestOptions) => void;
}

export function SearchPlayground({
  isZh,
  config,
  inherited,
  jinaKeyInput,
  onSetSearchSecret,
  onUpdateSearch,
  onClearSecret,
  searchTestQuery,
  onSearchTestQueryChange,
  hasUnsavedSearchDraft,
  testing,
  testingSearchTarget,
  searchTestResult,
  onTestSearch,
}: SearchPlaygroundProps) {
  const [jinaConfigOpen, setJinaConfigOpen] = useState(false);

  return (
    <>
      {/* COMPACT WEB READER BAR (Jina Reader & Login-Wall Protection) */}
      <div className="mt-3 rounded-xl border border-line/85 bg-panel/45 px-3 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <ShieldCheck size={14} className="shrink-0 text-success" />
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-fg">
                {isZh
                  ? "网页抓取增强（Jina Reader & 登录墙保护）"
                  : "Web Reader Enhancement (Jina Reader & Login-Wall Guard)"}
              </div>
              <div className="text-[10.5px] text-fg-muted">
                {isZh
                  ? "JS 渲染的原厂产品页自动提取 Markdown；淘宝/天猫/1688 自动跳过登录墙只读搜索富摘要"
                  : "Converts JS-rendered vendor pages to Markdown; skips Taobao/Tmall/1688 login walls"}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setJinaConfigOpen((v) => !v)}
              className="rounded-md border border-line bg-app/60 px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
            >
              {jinaConfigOpen
                ? isZh
                  ? "收起 Key"
                  : "Hide Key"
                : config.search.hasJinaApiKey || inherited?.jinaEnv
                  ? isZh
                    ? "已配 Jina Key"
                    : "Jina Key Set"
                  : isZh
                    ? "可选 Key"
                    : "Optional Key"}
            </button>
            <button
              type="button"
              role="switch"
              aria-label={isZh ? "启用 Jina Reader (r.jina.ai) 抓取兜底" : "Enable Jina Reader"}
              aria-checked={config.search.jinaReaderEnabled}
              onClick={() =>
                onUpdateSearch({ jinaReaderEnabled: !config.search.jinaReaderEnabled })
              }
              className="inline-flex items-center gap-1.5 text-[11px] font-medium text-fg-secondary"
            >
              <span
                className={cn(
                  "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors",
                  config.search.jinaReaderEnabled
                    ? "border-success/40 bg-success/80"
                    : "border-line-strong bg-raised",
                )}
              >
                <span
                  className={cn(
                    "inline-block h-3.5 w-3.5 rounded-full bg-white shadow-xs transition-transform",
                    config.search.jinaReaderEnabled ? "translate-x-4" : "translate-x-0.5",
                  )}
                />
              </span>
            </button>
          </div>
        </div>

        {jinaConfigOpen && (
          <div className="mt-2.5 border-t border-line/60 pt-2.5">
            <div className="mb-1 flex items-center justify-between gap-2">
              <label className="text-[11px] font-medium text-fg-secondary">
                {isZh ? "Jina API Key（可选，提升限额）" : "Jina API Key (Optional)"}
              </label>
              {config.search.hasJinaApiKey ? (
                <button
                  type="button"
                  onClick={() => void onClearSecret({ clearJinaApiKey: true })}
                  className="inline-flex items-center gap-0.5 text-[11px] text-danger hover:underline"
                >
                  <Trash2 size={11} />
                  {isZh ? "清除" : "Clear"}
                </button>
              ) : inherited?.jinaEnv ? (
                <span className="rounded bg-info/15 px-1.5 py-0.5 text-[10.5px] text-info">
                  {isZh ? "已继承环境变量" : "Inherited env"}
                </span>
              ) : null}
            </div>
            <input
              type="password"
              value={jinaKeyInput}
              onChange={(e) => onSetSearchSecret("jina", e.target.value)}
              placeholder={
                config.search.hasJinaApiKey
                  ? config.search.jinaApiKeyPreview
                  : isZh
                    ? "jina_...（留空即可免费使用基础额度）"
                    : "jina_... (optional, free tier works without key)"
              }
              className={TOOLS_INPUT_CLS}
            />
          </div>
        )}
      </div>

      {/* Interactive Live Search Playground / Verification Bar */}
      <div className="mt-3.5 rounded-lg border border-line/90 bg-panel/65 p-3">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
            <Search size={12} className="text-info" />
            <span>{isZh ? "实时试搜验证" : "Live Search Playground"}</span>
            {hasUnsavedSearchDraft && (
              <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10px] text-warning">
                {isZh ? "试搜时将自动保存当前改动" : "Unsaved changes auto-save on test"}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {SEARCH_QUICK_PRESETS.map((preset) => {
              const PresetIcon = preset.id === "datasheet" ? Cpu : Package;
              return (
                <button
                  key={preset.id}
                  type="button"
                  disabled={testing !== null}
                  onClick={() => {
                    onSearchTestQueryChange(preset.query);
                    onTestSearch({
                      query: preset.query,
                      targetKey: `preset:${preset.id}`,
                    });
                  }}
                  className="btn-press inline-flex items-center gap-1 rounded-md border border-line-strong/75 bg-app/60 px-2 py-0.5 text-[11px] font-medium text-fg-secondary transition hover:border-info/45 hover:bg-info/10 hover:text-fg disabled:opacity-50"
                >
                  <PresetIcon size={11} className="text-info" />
                  {isZh ? preset.labelZh : preset.labelEn}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="text"
            aria-label={isZh ? "测试搜索关键词" : "Test search query"}
            value={searchTestQuery}
            onChange={(e) => onSearchTestQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && testing === null) {
                e.preventDefault();
                onTestSearch({ query: searchTestQuery, targetKey: "route" });
              }
            }}
            placeholder="TPS61023 datasheet pdf"
            className={TOOLS_INPUT_CLS}
          />
          <button
            type="button"
            onClick={() => onTestSearch({ query: searchTestQuery, targetKey: "route" })}
            disabled={testing !== null}
            className="btn-press inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-info/35 bg-info/15 px-3 py-1.5 text-[11.5px] font-semibold text-info transition hover:bg-info/22 disabled:opacity-50"
          >
            {testing === "search" && testingSearchTarget === "route" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {isZh ? "测试当前启用链路" : "Test Active Pipeline"}
          </button>
        </div>

        {searchTestResult && (
          <div className="mt-2.5 space-y-2">
            {/* Top summary line */}
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11.5px]",
                searchTestResult.ok
                  ? "border-success/25 bg-success/12 text-success"
                  : "border-danger/25 bg-danger/12 text-danger",
              )}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                {searchTestResult.ok ? <Check size={13} /> : <AlertCircle size={13} />}
                <span className="font-medium">{searchTestResult.message}</span>
                {searchTestResult.providerUsed && (
                  <span className="rounded bg-app/50 px-1.5 py-0.5 font-mono text-[10.5px] text-fg">
                    {searchTestResult.providerUsed}
                  </span>
                )}
                {typeof searchTestResult.elapsedMs === "number" && (
                  <span className="font-mono text-[10.5px] opacity-85">
                    {searchTestResult.elapsedMs}ms
                  </span>
                )}
              </div>

              {searchTestResult.tried && searchTestResult.tried.length > 0 && (
                <div className="flex flex-wrap items-center gap-1 text-[10px]">
                  <span className="text-fg-muted">{isZh ? "链路:" : "Tried:"}</span>
                  {searchTestResult.tried.map((entry, idx) => {
                    const statusCls =
                      entry.status === "ok"
                        ? "border-success/30 bg-success/10 text-success"
                        : entry.status === "error"
                          ? "border-danger/30 bg-danger/10 text-danger"
                          : "border-line/80 bg-app/50 text-fg-secondary";
                    const shortReason = entry.reason
                      ? entry.reason.length > 48
                        ? `${entry.reason.slice(0, 48)}…`
                        : entry.reason
                      : "";
                    return (
                      <span
                        key={`${entry.provider}-${idx}`}
                        title={entry.reason || entry.status || entry.provider}
                        className={cn(
                          "rounded border px-1.5 py-px font-mono",
                          statusCls,
                        )}
                      >
                        {entry.provider}
                        {entry.status === "ok" && typeof entry.count === "number"
                          ? ` (${entry.count})`
                          : entry.status === "empty"
                            ? " (0)"
                            : shortReason
                              ? `: ${shortReason}`
                              : ""}
                      </span>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Grounded / Synthesized Summary Callout */}
            {searchTestResult.synthesizedSummary && (
              <div className="rounded-lg border border-info/25 bg-info/8 p-2.5">
                <div className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-info">
                  <Sparkles size={12} />
                  <span>{isZh ? "服务端富摘要 / Grounded Summary" : "Grounded Summary"}</span>
                </div>
                <div className="max-h-36 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-relaxed text-fg-secondary">
                  {searchTestResult.synthesizedSummary}
                </div>
              </div>
            )}

            {/* Sample Results Cards */}
            {searchTestResult.sampleResults && searchTestResult.sampleResults.length > 0 && (
              <div className="max-h-64 space-y-1.5 overflow-y-auto pr-0.5">
                {searchTestResult.sampleResults.slice(0, 3).map((item, idx) => {
                  const host = extractHost(item.url);
                  return (
                    <a
                      key={`${item.url}-${idx}`}
                      href={item.url || "#"}
                      target="_blank"
                      rel="noreferrer"
                      className="block rounded-lg border border-line/80 bg-app/55 p-2 transition hover:border-line-strong hover:bg-raised/60"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="line-clamp-1 text-[12px] font-medium text-fg">
                          {item.title || item.url}
                        </span>
                        <ExternalLink size={11} className="mt-0.5 shrink-0 text-fg-subtle" />
                      </div>
                      {(host || item.source) && (
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                          {host && (
                            <span className="rounded bg-panel px-1.5 py-px font-mono text-fg-muted">
                              {host}
                            </span>
                          )}
                          {item.source && (
                            <span className="rounded border border-info/25 bg-info/10 px-1.5 py-px font-mono text-info">
                              {item.source}
                            </span>
                          )}
                        </div>
                      )}
                      {item.snippet && (
                        <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-fg-muted">
                          {item.snippet}
                        </p>
                      )}
                    </a>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
