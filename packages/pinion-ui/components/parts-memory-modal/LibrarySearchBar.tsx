"use client";

import { AlertCircle, Loader2, Search, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { CATALOG_CATEGORY_PILLS, SCOPE_PILLS } from "./helpers";
import type { LibraryScope, RagMeta } from "./types";

export function LibrarySearchBar({
  isZh,
  query,
  setQuery,
  pkgFilter,
  setPkgFilter,
  basicOnly,
  setBasicOnly,
  dedupeSeries,
  setDedupeSeries,
  ragMode,
  scope,
  category,
  seriesFilter,
  setSeriesFilter,
  loading,
  visibleCount,
  totalMatched,
  ragMeta,
  ragDisabled,
  degraded,
  error,
  scopeCount,
  onToggleRag,
  onScopeChange,
  onCategoryChange,
  onTriggerSearch,
  onRunRagSearch,
  onRunUnifiedQuery,
}: {
  isZh: boolean;
  query: string;
  setQuery: (q: string) => void;
  pkgFilter: string;
  setPkgFilter: (pkg: string) => void;
  basicOnly: boolean;
  setBasicOnly: (next: boolean) => void;
  dedupeSeries: boolean;
  setDedupeSeries: (next: boolean) => void;
  ragMode: boolean;
  scope: LibraryScope;
  category: string;
  seriesFilter: string;
  setSeriesFilter: (sid: string) => void;
  loading: boolean;
  visibleCount: number;
  totalMatched: number;
  ragMeta: RagMeta | null;
  ragDisabled: boolean;
  degraded: string[];
  error: string | null;
  scopeCount: (id: LibraryScope) => number | null;
  onToggleRag: () => void;
  onScopeChange: (scope: LibraryScope) => void;
  onCategoryChange: (cat: string) => void;
  onTriggerSearch: () => void;
  onRunRagSearch: (override?: { query?: string; basicOnly?: boolean }) => Promise<void>;
  onRunUnifiedQuery: (override?: { query?: string; seriesId?: string }) => Promise<void>;
}) {
  return (
    <>
      <div className="shrink-0 space-y-2 border-b border-line px-4 py-2.5">
        {/* ROW 1: Search + Package + Toggles + Search Button */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[220px] flex-1">
            <Search
              size={13}
              className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-fg-faint"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") onTriggerSearch();
              }}
              placeholder={
                ragMode
                  ? isZh
                    ? "混合 RAG 语义检索：描述用途 / 避坑笔记 / 标签 / 型号..."
                    : "Hybrid RAG search: usage / pitfall notes / tags / MPN..."
                  : isZh
                    ? "检索统一器件库：RT9013 / 4.99k / Si5351 / C47773 / 避坑关键词..."
                    : "Search unified library: RT9013 / 4.99k / Si5351 / C47773..."
              }
              className="w-full rounded-lg border border-line-strong/80 bg-panel py-1.5 pr-7 pl-8 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label={isZh ? "清空搜索" : "Clear search"}
                onClick={() => {
                  setQuery("");
                  if (ragMode) void onRunRagSearch({ query: "" });
                  else void onRunUnifiedQuery({ query: "", seriesId: "" });
                }}
                className="absolute top-1/2 right-2 -translate-y-1/2 text-fg-faint hover:text-fg"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <input
            type="text"
            value={pkgFilter}
            onChange={(e) => setPkgFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") onTriggerSearch();
            }}
            placeholder={isZh ? "封装，如 0402 / SOT-23" : "Package, e.g. 0402"}
            className="w-32 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none sm:w-36"
          />

          <label className="flex cursor-pointer items-center gap-1.5 text-[11.5px] text-fg-secondary">
            <input
              type="checkbox"
              checked={basicOnly}
              onChange={(e) => {
                const next = e.target.checked;
                setBasicOnly(next);
                if (ragMode) void onRunRagSearch({ basicOnly: next });
              }}
              className="rounded border-line-strong"
            />
            {isZh ? "仅基础/优选库" : "Basic/Preferred"}
          </label>

          <label
            className={cn(
              "flex items-center gap-1.5 text-[11.5px] text-fg-secondary",
              ragMode ? "cursor-not-allowed opacity-45" : "cursor-pointer",
            )}
            title={
              isZh
                ? "勾选后每个系列只展示 1 颗大族长代表；取消勾选展开同族全部型号"
                : "Collapse to 1 representative per series"
            }
          >
            <input
              type="checkbox"
              checked={dedupeSeries}
              onChange={(e) => setDedupeSeries(e.target.checked)}
              className="rounded border-line-strong"
            />
            {isZh ? "按系列折叠" : "Group series"}
          </label>

          <button
            type="button"
            onClick={onToggleRag}
            title={
              isZh
                ? "开启后对当前范围（全部器件或常用料）运行 FTS5 + 型号子串 + 语义向量 + Reranker 混合检索"
                : "Run hybrid FTS5 + MPN + semantic vector + reranker search across the active scope"
            }
            className={cn(
              "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition",
              ragMode
                ? "border-accent/55 bg-accent/15 text-accent"
                : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
            )}
          >
            <Sparkles size={12} />
            {isZh ? "混合 RAG 检索" : "Hybrid RAG"}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={onTriggerSearch}
            className="btn-press rounded-lg bg-primary px-3 py-1.5 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
          >
            {loading ? (
              <Loader2 size={12} className="animate-spin" />
            ) : isZh ? (
              "查询"
            ) : (
              "Search"
            )}
          </button>
        </div>

        {/* ROW 2: Scope Filter Bar */}
        <div className="flex flex-wrap items-center gap-1.5">
          {SCOPE_PILLS.map((sp) => {
            const cnt = scopeCount(sp.id);
            const active = scope === sp.id;
            return (
              <button
                key={sp.id}
                type="button"
                onClick={() => onScopeChange(sp.id)}
                className={cn(
                  "rounded-full border px-2.5 py-0.5 text-[11.5px] font-medium transition",
                  active
                    ? sp.id === "blacklisted"
                      ? "border-danger/50 bg-danger/15 text-danger"
                      : "border-accent/50 bg-accent/15 text-accent"
                    : "border-line-strong/70 bg-panel/70 text-fg-secondary hover:border-line-strong hover:text-fg",
                )}
              >
                <span>{isZh ? sp.zh : sp.en}</span>
                {cnt !== null && (sp.id === "all" || sp.id === "private" || cnt > 0) && (
                  <span className="ml-1 font-mono text-[10px] opacity-75">{cnt}</span>
                )}
              </button>
            );
          })}
          <span className="ml-auto font-mono text-[10.5px] text-fg-faint">
            {ragMode
              ? isZh
                ? `混合 RAG 命中 ${visibleCount} 颗`
                : `RAG: ${visibleCount} hits`
              : isZh
                ? `命中 ${totalMatched} 颗（展示前 ${visibleCount}）`
                : `${totalMatched} matched (showing ${visibleCount})`}
          </span>
        </div>

        {/* ROW 3: 12 Category Pills */}
        <div className="flex flex-wrap items-center gap-1">
          {CATALOG_CATEGORY_PILLS.map((c) => (
            <button
              key={c.id || "all"}
              type="button"
              onClick={() => onCategoryChange(c.id)}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px] transition",
                category === c.id
                  ? "border-accent/50 bg-accent/15 text-accent"
                  : "border-line bg-panel/60 text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? c.zh : c.en}
            </button>
          ))}
        </div>

        {/* Active Hybrid RAG Diagnostics Strip */}
        {ragMode && !ragDisabled && (
          <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-accent/25 bg-accent/8 px-2.5 py-1 text-[11px] text-fg-secondary">
            <Sparkles size={11} className="shrink-0 text-accent" />
            <span className="font-medium text-accent">
              {scope === "all"
                ? isZh
                  ? "全库混合 RAG"
                  : "Full-Library Hybrid RAG"
                : isZh
                  ? "私有常用料 RAG"
                  : "Private Parts RAG"}
            </span>
            <span className="text-fg-faint">·</span>
            <span className="text-fg-muted">
              {ragMeta?.embeddingProvider === "disabled"
                ? isZh
                  ? "Lite 零模型（FTS5 + 型号 + 系列召回"
                  : "Lite (FTS5 + MPN + Series"
                : isZh
                  ? "FTS5 + 型号 + 语义向量"
                  : "FTS5 + MPN + Vector"}
              {ragMeta?.reranked
                ? isZh
                  ? " + Reranker 精排"
                  : " + Reranker"
                : ragMeta?.embeddingProvider === "disabled"
                  ? "）"
                  : ""}
              {ragMeta?.embeddingProvider === "disabled" && ragMeta?.reranked ? "）" : ""}
            </span>
            {ragMeta?.spaceId && (
              <span
                className="ml-auto truncate font-mono text-[10px] text-fg-faint"
                title={ragMeta.spaceId}
              >
                {ragMeta.spaceId.split(":").slice(1).join(" · ")}
              </span>
            )}
          </div>
        )}

        {/* Active Series Family Banner */}
        {seriesFilter && !ragMode && (
          <div className="flex items-center gap-2 text-[11px] text-accent">
            <span>
              {isZh ? "当前正在查看同族全部成员：" : "Filtering series family: "}
              <code className="rounded bg-accent/15 px-1.5 py-0.5 font-mono">
                {seriesFilter}
              </code>
            </span>
            <button
              type="button"
              onClick={() => {
                setSeriesFilter("");
                void onRunUnifiedQuery({ seriesId: "" });
              }}
              className="text-fg-subtle hover:text-fg hover:underline"
            >
              {isZh ? "清除家族筛选" : "Clear"}
            </button>
          </div>
        )}

        {/* RAG Degraded / Disabled Warning */}
        {ragMode && (ragDisabled || degraded.length > 0) && (
          <div className="flex items-center gap-1.5 rounded-lg bg-warning/15 px-2.5 py-1 text-[11.5px] text-warning">
            <AlertCircle size={13} />
            <span>
              {ragDisabled
                ? isZh
                  ? "物料记忆已在设置中关闭，当前混合 RAG 检索返回空结果"
                  : "Parts memory is disabled in settings"
                : degraded.join(" · ")}
            </span>
          </div>
        )}
      </div>

      {error && (
        <div className="shrink-0 border-b border-line bg-danger/10 px-4 py-1.5 text-[11.5px] text-danger">
          {error}
        </div>
      )}
    </>
  );
}
