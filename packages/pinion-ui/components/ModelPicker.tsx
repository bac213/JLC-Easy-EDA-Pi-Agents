"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, Check, ChevronDown, Cpu, RotateCcw, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import type { PiModel } from "@/lib/control/types";

/**
 * Model picker with a searchable, provider-grouped list.
 *
 * The composer docks it at the bottom-right, so the menu opens upward and
 * right-aligned. Settings has room below and opens downward; `placement:
 * "auto"` measures the nearest scroll container and flips when the menu
 * would be clipped. `onClear` adds a "use the default" row, which Settings
 * needs and the composer does not.
 */
export function ModelPicker({
  models,
  current,
  thinkingLevels,
  currentThinking,
  onOpen,
  onPick,
  onThinking,
  placement = "up",
  emptyLabel,
  onClear,
  clearLabel,
  emptyMessage,
  fullWidth = false,
  className,
}: {
  models: PiModel[];
  current: PiModel | null | undefined;
  thinkingLevels: string[];
  currentThinking?: string | null;
  /** Called when the picker opens — models are fetched on demand, not on mount. */
  onOpen?: () => void;
  onPick: (m: PiModel) => void;
  onThinking?: (level: string) => void;
  placement?: "up" | "down" | "auto";
  /** Trigger text when nothing is selected (defaults to the composer wording). */
  emptyLabel?: string;
  /** Adds a row that clears the selection back to the default. */
  onClear?: () => void;
  clearLabel?: string;
  /** Shown when the list itself is empty (as opposed to no search match). */
  emptyMessage?: string;
  fullWidth?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState<"up" | "down">(placement === "up" ? "up" : "down");
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  const filtered = models.filter((m) => {
    if (!q.trim()) return true;
    const s = `${m.provider ?? ""} ${m.id} ${m.name ?? ""}`.toLowerCase();
    return q.toLowerCase().split(/\s+/).every((t) => s.includes(t));
  });

  const byProvider = new Map<string, PiModel[]>();
  for (const m of filtered.slice(0, 300)) {
    const p = String(m.provider ?? "other");
    if (!byProvider.has(p)) byProvider.set(p, []);
    byProvider.get(p)!.push(m);
  }

  const label = current ? (current.name ?? current.id) : (emptyLabel ?? t("chat.selectModel"));

  /**
   * Flip the menu when the scroll container it lives in has no room below —
   * measured against that container, not the viewport, because a centred
   * modal clips long before the window does.
   */
  const measure = () => {
    if (placement !== "auto") return;
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let box: DOMRect | null = null;
    let p: HTMLElement | null = el.parentElement;
    while (p) {
      const oy = getComputedStyle(p).overflowY;
      if (oy === "auto" || oy === "scroll") {
        box = p.getBoundingClientRect();
        break;
      }
      p = p.parentElement;
    }
    const below = (box?.bottom ?? window.innerHeight) - r.bottom;
    const above = r.top - (box?.top ?? 0);
    setDir(below >= 240 || below >= above ? "down" : "up");
  };

  return (
    <div ref={ref} className={cn("relative", className)}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? `${current.provider ?? ""}/${current.id}` : label}
        onClick={() => {
          if (!open) {
            measure();
            onOpen?.(); // model list is loaded on demand
          }
          setOpen((o) => !o);
        }}
        className={cn(
          "group flex items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left transition",
          fullWidth ? "w-full" : "max-w-[170px] sm:max-w-[240px]",
          "focus:outline-none focus-visible:ring-1 focus-visible:ring-line-focus",
          open
            ? "border-line-strong bg-raised"
            : "border-line/70 bg-raised/40 hover:border-line-strong hover:bg-raised",
        )}
      >
        <Bot size={13} className="shrink-0 text-fg-muted" />
        <span className="truncate text-[12.5px] font-medium text-fg">{label}</span>
        {currentThinking && (
          <span className="hidden shrink-0 font-mono text-[10.5px] text-fg-subtle sm:inline">
            {currentThinking}
          </span>
        )}
        <ChevronDown
          size={13}
          className={cn(
            "shrink-0 text-fg-subtle transition group-hover:text-fg-muted",
            fullWidth && "ml-auto",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div
          className={cn(
            "absolute z-50 w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-line-strong/70 bg-panel shadow-2xl",
            // A full-width trigger (Settings) aligns left so the menu stays
            // inside its panel; the composer's narrow pill keeps right-aligning.
            dir === "up"
              ? cn("bottom-full mb-2", fullWidth ? "left-0" : "right-0")
              : "top-full left-0 mt-2",
          )}
        >
          <div className="border-b border-line p-2.5">
            <div className="flex items-center gap-2 rounded-lg bg-raised/70 px-2.5 py-1.5">
              <Search size={13} className="text-fg-subtle" />
              <input
                autoFocus
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search models…"
                className="w-full bg-transparent text-[13px] text-fg placeholder:text-fg-faint focus:outline-none"
              />
            </div>
            {onThinking && thinkingLevels.length > 0 && (
              <div className="mt-2 flex items-center gap-1.5 px-1">
                <Cpu size={12} className="text-fg-subtle" />
                <span className="mr-1 text-[11px] text-fg-subtle">Thinking</span>
                <div className="flex flex-wrap gap-1">
                  {thinkingLevels.map((lv) => (
                    <button
                      key={lv}
                      onClick={() => onThinking(lv)}
                      className={cn(
                        "rounded-md px-2 py-0.5 font-mono text-[11px] transition",
                        currentThinking === lv
                          ? "bg-primary text-primary-fg"
                          : "bg-raised text-fg-muted hover:text-fg",
                      )}
                    >
                      {lv}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <div className="max-h-[340px] overflow-y-auto p-1.5">
            {onClear && (
              <button
                type="button"
                onClick={() => {
                  onClear();
                  setOpen(false);
                }}
                className="mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-fg-subtle transition hover:bg-raised/60"
              >
                <RotateCcw size={13} className="shrink-0" />
                {clearLabel ?? emptyLabel ?? t("chat.selectModel")}
              </button>
            )}
            {Array.from(byProvider.entries()).map(([provider, list]) => (
              <div key={provider} className="mb-1">
                <div className="px-2 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
                  {provider}
                </div>
                {list.map((m) => {
                  const active = current?.id === m.id && current?.provider === m.provider;
                  return (
                    <button
                      key={`${m.provider}/${m.id}`}
                      onClick={() => {
                        onPick(m);
                        setOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition",
                        active ? "bg-raised" : "hover:bg-raised/60",
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] text-fg">
                          {m.name ?? m.id}
                        </span>
                        <span className="block truncate font-mono text-[10.5px] text-fg-subtle">
                          {m.id}
                          {m.contextWindow ? ` · ${(m.contextWindow / 1000).toFixed(0)}k ctx` : ""}
                        </span>
                      </span>
                      {active && <Check size={13} className="shrink-0 text-success" />}
                    </button>
                  );
                })}
              </div>
            ))}
            {models.length === 0 ? (
              <div className="px-3 py-6 text-center text-[12.5px] text-fg-subtle">
                {emptyMessage ?? "No models available"}
              </div>
            ) : (
              filtered.length === 0 && (
                <div className="px-3 py-6 text-center text-[12.5px] text-fg-subtle">
                  No models match “{q}”.
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
