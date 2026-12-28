"use client";

import { useState, type DragEvent } from "react";
import { ArrowLeft, ArrowRight, GripVertical, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  SEARCH_ENGINE_META,
  VALID_SEARCH_ENGINE_SET,
  type EngineReadyState,
  type SearchEngineId,
} from "./config";

interface SearchEngineBoardProps {
  isZh: boolean;
  enabledEngines: SearchEngineId[];
  disabledEngines: SearchEngineId[];
  selectedEngineId: SearchEngineId;
  getEngineReadyState: (id: SearchEngineId) => EngineReadyState;
  onSelectEngine: (id: SearchEngineId) => void;
  onEnableEngine: (id: SearchEngineId, insertBeforeId?: SearchEngineId) => void;
  onDisableEngine: (id: SearchEngineId) => void;
  onMoveEnabledEngine: (id: SearchEngineId, delta: -1 | 1) => void;
}

export function SearchEngineBoard({
  isZh,
  enabledEngines,
  disabledEngines,
  selectedEngineId,
  getEngineReadyState,
  onSelectEngine,
  onEnableEngine,
  onDisableEngine,
  onMoveEnabledEngine,
}: SearchEngineBoardProps) {
  const [draggingEngineId, setDraggingEngineId] = useState<SearchEngineId | null>(null);
  const [dragOverZone, setDragOverZone] = useState<"enabled" | "disabled" | null>(null);
  const [dragOverEngineId, setDragOverEngineId] = useState<SearchEngineId | null>(null);

  const handleEngineDragStart = (
    e: DragEvent<HTMLDivElement>,
    id: SearchEngineId,
  ) => {
    setDraggingEngineId(id);
    e.dataTransfer.effectAllowed = "move";
    try {
      e.dataTransfer.setData("text/plain", id);
    } catch {
      /* ignore */
    }
  };

  const resolveDraggedEngineId = (e: DragEvent): SearchEngineId | null => {
    if (draggingEngineId) return draggingEngineId;
    try {
      const raw = e.dataTransfer.getData("text/plain").trim();
      if (raw && VALID_SEARCH_ENGINE_SET.has(raw)) return raw as SearchEngineId;
    } catch {
      /* ignore */
    }
    return null;
  };

  const clearDragState = () => {
    setDraggingEngineId(null);
    setDragOverZone(null);
    setDragOverEngineId(null);
  };

  const handleDropOnEnabledLane = (
    e: DragEvent,
    targetId?: SearchEngineId,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const dragged = resolveDraggedEngineId(e);
    clearDragState();
    if (!dragged) return;
    if (targetId && targetId === dragged) return;
    onEnableEngine(dragged, targetId);
    onSelectEngine(dragged);
  };

  const handleDropOnDisabledLane = (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const dragged = resolveDraggedEngineId(e);
    clearDragState();
    if (!dragged) return;
    onDisableEngine(dragged);
    onSelectEngine(dragged);
  };

  const renderEngineBoardCard = (
    id: SearchEngineId,
    lane: "enabled" | "disabled",
    rankIndex?: number,
  ) => {
    const meta = SEARCH_ENGINE_META[id];
    const readyState = getEngineReadyState(id);
    const isSelected = selectedEngineId === id;
    const isDragging = draggingEngineId === id;
    const isDragTarget = lane === "enabled" && dragOverEngineId === id && draggingEngineId !== id;

    const dotCls =
      readyState === "configured" || readyState === "free"
        ? "bg-success"
        : readyState === "inherited"
          ? "bg-info"
          : "bg-warning/75";
    const readyText =
      readyState === "free"
        ? isZh
          ? "免 Key 可用"
          : "No key needed"
        : readyState === "configured"
          ? isZh
            ? "已配置"
            : "Configured"
          : readyState === "inherited"
            ? isZh
              ? "已自动复用"
              : "Inherited"
            : isZh
              ? "需填 Key"
              : "Needs key";
    const tagCls =
      meta.tagTone === "info"
        ? "border-info/25 bg-info/12 text-info"
        : meta.tagTone === "success"
          ? "border-success/25 bg-success/12 text-success"
          : meta.tagTone === "accent"
            ? "border-accent/25 bg-accent/12 text-accent"
            : "border-line bg-app/60 text-fg-muted";

    return (
      <div
        key={id}
        role="button"
        tabIndex={0}
        draggable
        data-engine-id={id}
        data-engine-lane={lane}
        aria-pressed={isSelected}
        onDragStart={(e) => handleEngineDragStart(e, id)}
        onDragEnd={clearDragState}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDragOverZone(lane);
          if (lane === "enabled") setDragOverEngineId(id);
        }}
        onDrop={(e) => {
          if (lane === "enabled") handleDropOnEnabledLane(e, id);
          else handleDropOnDisabledLane(e);
        }}
        onClick={() => onSelectEngine(id)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectEngine(id);
          }
        }}
        className={cn(
          "group relative flex cursor-grab select-none flex-col gap-1.5 rounded-xl border px-3 py-2.5 transition active:cursor-grabbing",
          lane === "enabled"
            ? isSelected
              ? "border-accent/65 bg-accent/12 shadow-xs ring-2 ring-accent/25"
              : "border-line-strong/75 bg-app/75 hover:border-line-strong hover:bg-raised/80"
            : isSelected
              ? "border-accent/55 bg-accent/8 ring-2 ring-accent/20"
              : "border-line/80 bg-panel/50 opacity-85 hover:border-line-strong hover:bg-panel/90 hover:opacity-100",
          isDragging && "opacity-40 ring-1 ring-info/50",
          isDragTarget && "border-info bg-info/12 ring-2 ring-info/40",
        )}
      >
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <GripVertical
              size={13}
              className="shrink-0 text-fg-faint transition group-hover:text-fg-secondary"
            />
            {lane === "enabled" && typeof rankIndex === "number" && (
              <span className="inline-flex h-4.5 min-w-5 shrink-0 items-center justify-center rounded-md bg-success/15 px-1 font-mono text-[10px] font-bold text-success">
                #{rankIndex + 1}
              </span>
            )}
            <span className="truncate text-[12px] font-semibold text-fg">
              {isZh ? meta.nameZh : meta.nameEn}
            </span>
          </div>

          <div
            className="flex shrink-0 items-center gap-0.5"
            onClick={(e) => e.stopPropagation()}
          >
            {lane === "enabled" ? (
              <>
                <button
                  type="button"
                  aria-label={isZh ? `提高 ${meta.nameZh} 优先级` : `Move ${meta.nameEn} earlier`}
                  title={isZh ? "前移优先级" : "Higher priority"}
                  disabled={rankIndex === 0}
                  onClick={() => onMoveEnabledEngine(id, -1)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-raised hover:text-fg disabled:opacity-25"
                >
                  <ArrowLeft size={11} />
                </button>
                <button
                  type="button"
                  aria-label={isZh ? `降低 ${meta.nameZh} 优先级` : `Move ${meta.nameEn} later`}
                  title={isZh ? "后移优先级" : "Lower priority"}
                  disabled={rankIndex === enabledEngines.length - 1}
                  onClick={() => onMoveEnabledEngine(id, 1)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-raised hover:text-fg disabled:opacity-25"
                >
                  <ArrowRight size={11} />
                </button>
                <button
                  type="button"
                  aria-label={isZh ? `禁用 ${meta.nameZh}` : `Disable ${meta.nameEn}`}
                  title={isZh ? "移入下方禁用栏" : "Move to Disabled"}
                  onClick={() => onDisableEngine(id)}
                  className="rounded p-0.5 text-fg-faint transition hover:bg-danger/15 hover:text-danger"
                >
                  <X size={11} />
                </button>
              </>
            ) : (
              <button
                type="button"
                aria-label={isZh ? `启用 ${meta.nameZh}` : `Enable ${meta.nameEn}`}
                title={isZh ? "移入上方启用栏" : "Move to Enabled"}
                onClick={() => onEnableEngine(id)}
                className="inline-flex items-center gap-0.5 rounded-md border border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success transition hover:bg-success/20"
              >
                <Plus size={10} />
                {isZh ? "启用" : "Enable"}
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 pl-4.5">
          <span className={cn("rounded border px-1.5 py-px text-[10px] font-medium", tagCls)}>
            {isZh ? meta.tagZh : meta.tagEn}
          </span>
          <span className="inline-flex items-center gap-1 text-[10.5px] text-fg-muted">
            <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dotCls)} />
            <span>{readyText}</span>
          </span>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3">
      {/* UPPER LANE: ENABLED (PRIORITY ORDER) */}
      <div
        data-testid="search-enabled-lane"
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDragOverZone("enabled");
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOverZone((cur) => (cur === "enabled" ? null : cur));
            setDragOverEngineId(null);
          }
        }}
        onDrop={(e) => handleDropOnEnabledLane(e)}
        className={cn(
          "min-h-[96px] rounded-xl border p-3 transition-colors",
          dragOverZone === "enabled"
            ? "border-success/65 bg-success/10 ring-2 ring-success/20"
            : "border-success/25 bg-panel/70",
        )}
      >
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-success" />
            <span className="text-[12px] font-semibold text-fg">
              {isZh
                ? "已启用 · 优先级排序（工具调用按序号依次请求）"
                : "Enabled · Priority Order (Queried #1 → #N)"}
            </span>
            <span className="rounded-full bg-success/15 px-1.5 py-px font-mono text-[10.5px] font-semibold text-success">
              {enabledEngines.length}
            </span>
          </div>
          <span className="text-[10.5px] text-fg-muted">
            {isZh
              ? "拖拽卡片调顺序 · 拖入下栏即禁用 · 单击展开配置"
              : "Drag to reorder · Drop below to disable · Click to configure"}
          </span>
        </div>

        {enabledEngines.length === 0 ? (
          <div className="flex min-h-[54px] items-center justify-center rounded-lg border border-dashed border-danger/35 bg-danger/5 px-3 py-3 text-center text-[11.5px] text-danger">
            {isZh
              ? "当前未启用任何搜索引擎 — 请将下方任意渠道（含带「免费免 Key」标签的渠道）拖入此处，或点击卡片上的「+ 启用」"
              : "No search engines enabled — drag any engine (including Free · No Key channels) from below to activate"}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {enabledEngines.map((id, idx) => renderEngineBoardCard(id, "enabled", idx))}
          </div>
        )}
      </div>

      {/* LOWER LANE: DISABLED (NEVER QUERIED) */}
      <div
        data-testid="search-disabled-lane"
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setDragOverZone("disabled");
          setDragOverEngineId(null);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOverZone((cur) => (cur === "disabled" ? null : cur));
          }
        }}
        onDrop={handleDropOnDisabledLane}
        className={cn(
          "min-h-[76px] rounded-xl border border-dashed p-3 transition-colors",
          dragOverZone === "disabled"
            ? "border-warning/65 bg-warning/10 ring-2 ring-warning/20"
            : "border-line-strong/80 bg-app/35",
        )}
      >
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-fg-faint" />
            <span className="text-[12px] font-semibold text-fg-secondary">
              {isZh ? "已禁用 · 不会发起请求" : "Disabled · Never Queried"}
            </span>
            <span className="rounded-full bg-raised px-1.5 py-px font-mono text-[10.5px] text-fg-muted">
              {disabledEngines.length}
            </span>
          </div>
          <span className="text-[10.5px] text-fg-muted">
            {isZh
              ? "拖入上方栏或点「+ 启用」即可开启（带「免费免 Key」标签的渠道无需配置密钥）"
              : "Drag up or click + Enable (Free · No Key engines work out of the box)"}
          </span>
        </div>

        {disabledEngines.length === 0 ? (
          <div className="flex min-h-[42px] items-center justify-center rounded-lg border border-dashed border-line/70 px-3 py-2 text-[11px] text-fg-faint">
            {isZh
              ? "全部搜索引擎均已启用，可将不需要的渠道拖到此处禁用"
              : "All search engines are enabled; drop any card here to disable"}
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {disabledEngines.map((id) => renderEngineBoardCard(id, "disabled"))}
          </div>
        )}
      </div>
    </div>
  );
}
