"use client";

import { useEffect, useRef } from "react";
import { Check, ChevronDown, Download, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { RemoteModelOption } from "./types";

export const INPUT_CLS =
  "w-full rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none focus:ring-2 focus:ring-accent/15";
export const LABEL_CLS = "mb-1 block text-[11.5px] font-medium text-fg-secondary";
export const SECTION_CLS = "rounded-xl border border-line bg-app/50 p-4";
export const ACTION_BTN_CLS =
  "btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50";

export function Switch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "btn-press relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition",
        checked ? "border-accent/60 bg-accent" : "border-line-strong bg-raised",
      )}
    >
      <span
        className={cn(
          "inline-block h-3.5 w-3.5 rounded-full shadow-sm transition-transform",
          checked ? "translate-x-[18px] bg-primary-fg" : "translate-x-[2px] bg-fg-muted",
        )}
      />
    </button>
  );
}

export function ModelComboBox({
  value,
  onChange,
  placeholder,
  presets,
  recommendedId,
  remoteModels,
  targetTag,
  onFetch,
  fetching,
  open,
  onToggleOpen,
  filter,
  onFilterChange,
  isZh,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  presets: readonly string[];
  recommendedId?: string;
  remoteModels?: RemoteModelOption[];
  targetTag?: "embedding" | "reranker";
  onFetch?: () => void;
  fetching?: boolean;
  open: boolean;
  onToggleOpen: (next: boolean) => void;
  filter: string;
  onFilterChange: (next: string) => void;
  isZh: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!containerRef.current?.contains(e.target as Node)) {
        onToggleOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onToggleOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onToggleOpen]);

  const q = filter.trim().toLowerCase();
  const filteredPresets = presets.filter((id) => (!q ? true : id.toLowerCase().includes(q)));
  const filteredRemote = (remoteModels ?? []).filter(
    (m) => !presets.includes(m.id) && (!q ? true : m.id.toLowerCase().includes(q)),
  );

  return (
    <div ref={containerRef} className="relative">
      <div className="flex items-center gap-1.5">
        <div className="flex min-w-0 flex-1 items-stretch overflow-hidden rounded-lg border border-line-strong/80 bg-panel transition focus-within:border-accent/60 focus-within:ring-2 focus-within:ring-accent/15">
          <input
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={placeholder}
            className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-[12.5px] text-fg placeholder:text-fg-faint focus:outline-none"
          />
          <button
            type="button"
            aria-label={isZh ? "展开模型预设列表" : "Toggle model presets"}
            aria-expanded={open}
            onClick={() => onToggleOpen(!open)}
            className={cn(
              "flex shrink-0 items-center justify-center border-l border-line/70 px-2.5 text-fg-muted transition hover:bg-raised hover:text-fg",
              open && "bg-raised text-fg",
            )}
          >
            <ChevronDown
              size={14}
              className={cn("transition-transform duration-150", open && "rotate-180 text-accent")}
            />
          </button>
        </div>
        {onFetch && (
          <button
            type="button"
            onClick={onFetch}
            disabled={fetching}
            title={isZh ? "从当前接口拉取可用模型列表" : "Fetch available models"}
            className="btn-press flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-line-strong/80 bg-panel px-2.5 py-1.5 text-[11.5px] font-medium text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {fetching ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
            {isZh ? "获取模型" : "Fetch"}
          </button>
        )}
      </div>

      {open && (
        <div className="panel-pop glass-popover absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-xl border border-line-strong/80 p-2 shadow-lg">
          <div className="mb-1.5 flex items-center gap-1.5">
            <input
              type="text"
              value={filter}
              onChange={(e) => onFilterChange(e.target.value)}
              placeholder={isZh ? "筛选模型 ID..." : "Filter model IDs..."}
              className="w-full rounded-lg border border-line bg-app/60 px-2.5 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-accent/60 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => onToggleOpen(false)}
              className="rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg"
            >
              <X size={13} />
            </button>
          </div>

          <div className="max-h-56 space-y-2 overflow-y-auto pr-0.5">
            {filteredPresets.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                  {isZh ? "常用预设" : "Presets"}
                </div>
                <div className="space-y-0.5">
                  {filteredPresets.map((id) => {
                    const selected = value === id;
                    const isRec = recommendedId === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          onChange(id);
                          onToggleOpen(false);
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

            {filteredRemote.length > 0 && (
              <div>
                <div className="px-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
                  {isZh
                    ? `接口返回模型（${filteredRemote.length}）`
                    : `Remote Models (${filteredRemote.length})`}
                </div>
                <div className="space-y-0.5">
                  {filteredRemote.slice(0, 80).map((m) => {
                    const selected = value === m.id;
                    const badge =
                      targetTag === "embedding" && m.embedding
                        ? "Embedding"
                        : targetTag === "reranker" && m.reranker
                          ? "Rerank"
                          : null;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          onChange(m.id);
                          onToggleOpen(false);
                        }}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left font-mono text-[11.5px] transition hover:bg-raised",
                          selected ? "bg-accent/14 text-accent" : "text-fg-secondary",
                        )}
                      >
                        <span className="truncate">{m.id}</span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {badge && (
                            <span className="rounded border border-accent/25 bg-accent/12 px-1.5 py-px font-sans text-[10px] text-accent">
                              {badge}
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

            {onFetch && (remoteModels?.length ?? 0) === 0 && (
              <button
                type="button"
                onClick={onFetch}
                disabled={fetching}
                className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong/80 px-2.5 py-1.5 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
              >
                {fetching ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                {isZh ? "从当前接口拉取全部可用模型" : "Fetch all models from API"}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
