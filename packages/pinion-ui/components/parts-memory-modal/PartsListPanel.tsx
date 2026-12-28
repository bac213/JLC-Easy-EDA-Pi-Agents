"use client";

import { Loader2, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { isPrivatePart, sourceBadgeClass, sourceBadgeLabel, TRUST_BADGES } from "./helpers";
import type { LibraryScope, UnifiedPartItem } from "./types";

export function PartsListPanel({
  isZh,
  loading,
  ragMode,
  scope,
  visibleItems,
  selectedId,
  onSelect,
  onScopeChange,
}: {
  isZh: boolean;
  loading: boolean;
  ragMode: boolean;
  scope: LibraryScope;
  visibleItems: UnifiedPartItem[];
  selectedId: string | undefined;
  onSelect: (lcscId: string) => void;
  onScopeChange: (scope: LibraryScope) => void;
}) {
  return (
    <div className="min-h-0 overflow-y-auto p-2">
      {loading && visibleItems.length === 0 ? (
        <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-fg-subtle">
          <Loader2 size={14} className="animate-spin" />
          {ragMode
            ? isZh
              ? "正在运行混合 RAG 检索..."
              : "Running hybrid RAG search..."
            : isZh
              ? "正在查询统一器件库..."
              : "Querying unified library..."}
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="space-y-2.5 py-12 text-center text-[12px] text-fg-subtle">
          <div>
            {scope === "private" || scope === "pinned" || scope === "verified" || scope === "candidate"
              ? isZh
                ? "当前筛选范围暂无常用物料，可切换到「全部器件」浏览并置顶/收藏"
                : "No parts in this scope yet — switch to All Parts to pin or verify parts"
              : isZh
                ? "没有匹配的器件，换个关键词或筛选条件试试"
                : "No matching parts"}
          </div>
          {scope !== "all" && (
            <button
              type="button"
              onClick={() => onScopeChange("all")}
              className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent/12 px-3 py-1 text-[11.5px] font-medium text-accent transition hover:bg-accent/20"
            >
              <Sparkles size={11} />
              {isZh
                ? ragMode
                  ? "切换到「全部器件」做全库 RAG 检索"
                  : "切换到「全部器件」浏览全部物料"
                : ragMode
                  ? "Switch to All Parts for Full-Library RAG"
                  : "Switch to All Parts"}
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-1">
          {visibleItems.map((item) => {
            const active = item.lcsc_id === selectedId;
            const priv = isPrivatePart(item);
            const trustBadge = item.blacklisted
              ? { zh: "已拉黑", en: "Blacklisted", cls: "bg-danger/15 text-danger" }
              : TRUST_BADGES[item.trust_level];

            return (
              <button
                key={item.lcsc_id}
                type="button"
                onClick={() => onSelect(item.lcsc_id)}
                className={cn(
                  "w-full rounded-lg border px-2.5 py-2 text-left transition",
                  active
                    ? "border-accent/55 bg-accent/12"
                    : "border-transparent bg-panel/45 hover:border-line hover:bg-panel/80",
                )}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <span className="truncate font-mono text-[12px] font-semibold text-fg">
                    {item.mpn || item.value || item.lcsc_id}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-accent">
                    {item.lcsc_id}
                  </span>
                </div>

                <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px] text-fg-subtle">
                  {item.package && (
                    <span className="rounded bg-raised px-1 py-0.2 font-mono">
                      {item.package}
                    </span>
                  )}
                  {item.value && !item.mpn.includes(item.value) && (
                    <span className="rounded bg-raised px-1 py-0.2 font-mono">
                      {item.value}
                    </span>
                  )}
                  {item.library_type === "basic" && (
                    <span className="rounded bg-success/15 px-1 py-0.2 text-success">
                      {isZh ? "基础库" : "Basic"}
                    </span>
                  )}
                  {item.library_type === "preferred" && (
                    <span className="rounded bg-info/15 px-1 py-0.2 text-info">
                      {isZh ? "优选库" : "Preferred"}
                    </span>
                  )}
                  {priv && (
                    <span className={cn("rounded px-1 py-0.2", trustBadge.cls)}>
                      {isZh ? trustBadge.zh : trustBadge.en}
                    </span>
                  )}
                  {item.match_source === "vector_fusion" && (
                    <span className="rounded bg-accent/15 px-1 py-0.2 font-mono text-accent">
                      {isZh
                        ? `向量关联${typeof item.vector_score === "number" ? ` ${Math.round(item.vector_score * 100)}%` : ""}`
                        : `Vec${typeof item.vector_score === "number" ? ` ${Math.round(item.vector_score * 100)}%` : ""}`}
                    </span>
                  )}
                  {(item.match_sources ?? []).map((src) => (
                    <span
                      key={src}
                      className={cn(
                        "rounded px-1 py-0.2 font-mono text-[10px]",
                        sourceBadgeClass(src),
                      )}
                    >
                      {sourceBadgeLabel(src, isZh)}
                    </span>
                  ))}
                  {typeof item.rerank_score === "number" ? (
                    <span className="rounded bg-accent/12 px-1 py-0.2 font-mono text-[10px] text-accent">
                      {Math.round(item.rerank_score * 100)}%
                    </span>
                  ) : typeof item.vector_score === "number" &&
                    item.match_source !== "vector_fusion" ? (
                    <span className="rounded bg-info/12 px-1 py-0.2 font-mono text-[10px] text-info">
                      {Math.round(item.vector_score * 100)}%
                    </span>
                  ) : typeof item.score === "number" ? (
                    <span className="rounded bg-raised px-1 py-0.2 font-mono text-[10px] text-fg-muted">
                      {item.score.toFixed(3)}
                    </span>
                  ) : null}
                  {item.catalog_name && (
                    <span className="truncate">{item.catalog_name}</span>
                  )}
                  <span className="ml-auto shrink-0 font-mono text-fg-faint">
                    {item.stock !== null
                      ? `${isZh ? "库存" : "stk"} ${item.stock}`
                      : `×${item.use_count ?? 0}`}
                  </span>
                </div>

                {(item.tags.length > 0 || item.notes) && (
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    {item.tags.slice(0, 3).map((tag) => (
                      <span
                        key={tag}
                        className="rounded border border-line px-1.5 py-0.2 text-[10px] text-fg-subtle"
                      >
                        {tag}
                      </span>
                    ))}
                    {item.notes && (
                      <span className="truncate text-[10px] text-fg-faint">
                        {item.notes.slice(0, 28)}
                        {item.notes.length > 28 ? "…" : ""}
                      </span>
                    )}
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
