"use client";

import { Eye, EyeOff, RotateCcw, Undo2 } from "lucide-react";
import {
  PCB_LAYER_DESCRIPTORS,
  type PcbLayerKey,
  type PcbLayerVisibility,
} from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

export function PcbLayerBar({
  layers,
  onToggleLayer,
  hasCopperPreview,
  hasOccupancyFrame,
  editDepth,
  canEdit,
  onUndo,
  onReset,
}: {
  layers: PcbLayerVisibility;
  onToggleLayer: (key: PcbLayerKey) => void;
  hasCopperPreview: boolean;
  hasOccupancyFrame: boolean;
  editDepth: number;
  canEdit: boolean;
  onUndo?: () => void;
  onReset?: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 border-b border-line/80 bg-panel/80 px-3 py-1.5 backdrop-blur-md">
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" role="group" aria-label="画布图层开关">
        {PCB_LAYER_DESCRIPTORS.map((desc) => {
          if (desc.key === "occupancy" && !hasOccupancyFrame) return null;
          const on = layers[desc.key];
          const isCopperSlot = desc.key === "proposedCopper" || desc.key === "existingCopper";
          const muted = isCopperSlot && !hasCopperPreview;
          return (
            <button
              key={desc.key}
              type="button"
              aria-pressed={on}
              title={
                muted
                  ? `${desc.hint}（在补线预览中查看）`
                  : desc.hint
              }
              onClick={() => onToggleLayer(desc.key)}
              className={cn(
                "btn-press inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition",
                on
                  ? isCopperSlot
                    ? "border-warning/35 bg-warning/10 text-warning"
                    : "border-line-strong bg-raised text-fg"
                  : "border-transparent bg-transparent text-fg-faint hover:border-line hover:bg-raised/50 hover:text-fg-muted",
                muted && "opacity-60",
              )}
            >
              {on ? <Eye size={10.5} /> : <EyeOff size={10.5} />}
              <span>{desc.shortLabel}</span>
              {desc.badge && (
                <span className="rounded bg-app/70 px-1 font-mono text-[9px] text-fg-subtle">
                  {desc.badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {canEdit && onUndo && onReset ? (
        <div className="flex shrink-0 items-center gap-1 border-l border-line pl-2">
          <span className="hidden text-[11px] text-fg-subtle xl:inline">
            中心交换 · Alt 仅移动 · R 旋转
          </span>
          <button
            type="button"
            title="撤销上一步调整 (Ctrl+Z)"
            disabled={!editDepth}
            onClick={onUndo}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-raised px-2 py-0.5 text-[11px] font-medium text-fg transition hover:bg-active disabled:opacity-40"
          >
            <Undo2 size={11.5} />
            <span>撤销</span>
            {editDepth > 0 && (
              <span className="rounded-full bg-accent/15 px-1 font-mono text-[9.5px] text-accent">
                {editDepth}
              </span>
            )}
          </button>
          <button
            type="button"
            disabled={!editDepth}
            onClick={onReset}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line bg-panel px-2 py-0.5 text-[11px] text-fg-secondary transition hover:bg-raised disabled:opacity-40"
          >
            <RotateCcw size={11} />
            <span>重置</span>
          </button>
        </div>
      ) : (
        <div className="hidden shrink-0 items-center gap-2.5 border-l border-line pl-2.5 text-[11px] text-fg-muted sm:flex">
          <span className="inline-flex items-center gap-1">
            <span className="pcb-legend-dot-anchor inline-block h-2 w-2 rounded-xs" />
            固定主件
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="pcb-legend-dot-part inline-block h-2 w-2 rounded-xs" />
            拟放外围
          </span>
          {hasCopperPreview && (
            <span className="inline-flex items-center gap-1">
              <span className="pcb-legend-dot-copper inline-block h-2 w-2 rounded-xs" />
              拟增铜线
            </span>
          )}
        </div>
      )}
    </div>
  );
}
