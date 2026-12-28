"use client";

import { BookOpen, CircuitBoard, Cpu, Layers, Plus, RefreshCw, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { LibraryScope, LibraryStats, PanelView } from "./types";

export function ModalHeader({
  isZh,
  view,
  setView,
  stats,
  totalCatalogCount,
  totalPrivateCount,
  pinnedCount,
  totalSeriesCount,
  daemonOffline,
  loading,
  onScopeChange,
  onOpenMemorySettings,
  onRefresh,
  onClose,
}: {
  isZh: boolean;
  view: PanelView;
  setView: (view: PanelView) => void;
  stats: LibraryStats | null;
  totalCatalogCount: number;
  totalPrivateCount: number;
  pinnedCount: number;
  totalSeriesCount: number;
  daemonOffline: boolean;
  loading: boolean;
  onScopeChange: (scope: LibraryScope) => void;
  onOpenMemorySettings?: () => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-4 py-3">
      <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-accent/15 text-accent">
        <Layers size={15} />
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setView("library")}
            className={cn(
              "rounded-lg px-2 py-0.5 text-left text-[13px] font-semibold transition",
              view === "library"
                ? "bg-accent/15 text-accent"
                : "text-fg hover:bg-raised hover:text-accent",
            )}
          >
            {isZh ? `器件库 (${totalCatalogCount})` : `Parts Library (${totalCatalogCount})`}
          </button>
          <button
            type="button"
            onClick={() => setView("modules")}
            className={cn(
              "flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-medium transition",
              view === "modules"
                ? "bg-accent/15 text-accent"
                : "text-fg-secondary hover:bg-raised hover:text-fg",
            )}
          >
            <CircuitBoard size={12} />
            {isZh
              ? `子电路模块 (${stats?.totalModules ?? 0})`
              : `Modules (${stats?.totalModules ?? 0})`}
          </button>
          <button
            type="button"
            onClick={() => setView("lessons")}
            className={cn(
              "flex items-center gap-1 rounded-lg px-2 py-0.5 text-[12px] font-medium transition",
              view === "lessons"
                ? "bg-accent/15 text-accent"
                : "text-fg-secondary hover:bg-raised hover:text-fg",
            )}
          >
            <BookOpen size={12} />
            {isZh
              ? `经验与避坑 (${stats?.totalLessons ?? 0})`
              : `Lessons (${stats?.totalLessons ?? 0})`}
          </button>
          <span className="text-fg-faint">·</span>
          <button
            type="button"
            onClick={() => {
              setView("library");
              onScopeChange("private");
            }}
            className="rounded bg-success/15 px-1.5 py-0.5 font-mono text-[10.5px] text-success transition hover:bg-success/25"
          >
            {isZh
              ? `已收藏/常用 (${totalPrivateCount})`
              : `Favorites (${totalPrivateCount})`}
          </button>
          <button
            type="button"
            onClick={() => {
              setView("library");
              onScopeChange("pinned");
            }}
            className="rounded bg-accent/15 px-1.5 py-0.5 font-mono text-[10.5px] text-accent transition hover:bg-accent/25"
          >
            {isZh ? `置顶 (${pinnedCount})` : `Pinned (${pinnedCount})`}
          </button>
          <span className="rounded bg-info/15 px-1.5 py-0.5 font-mono text-[10.5px] text-info">
            {isZh ? `系列 (${totalSeriesCount})` : `Series (${totalSeriesCount})`}
          </span>
          {daemonOffline && (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[10.5px] text-warning">
              {isZh ? "守护进程离线" : "daemon offline"}
            </span>
          )}
        </div>
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => setView(view === "import" ? "library" : "import")}
          className={cn(
            "btn-press flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition",
            view === "import"
              ? "border-accent/55 bg-accent/15 text-accent"
              : "border-line-strong/80 bg-panel text-fg-secondary hover:bg-raised hover:text-fg",
          )}
        >
          <Plus size={12} />
          {view === "import"
            ? isZh
              ? "返回器件库"
              : "Back to library"
            : isZh
              ? "录入物料"
              : "Add part"}
        </button>
        {onOpenMemorySettings && (
          <button
            type="button"
            onClick={onOpenMemorySettings}
            className="btn-press flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg"
          >
            <Cpu size={12} />
            {isZh ? "RAG 与包管理设置" : "RAG & Package Settings"}
          </button>
        )}
        <button
          type="button"
          onClick={onRefresh}
          title={isZh ? "刷新" : "Refresh"}
          className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
        >
          <RefreshCw size={13} className={cn(loading && "animate-spin")} />
        </button>
        <button
          type="button"
          onClick={onClose}
          title={isZh ? "关闭" : "Close"}
          className="btn-press rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised/70 hover:text-fg"
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
