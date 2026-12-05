"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, Check, ChevronDown, Cpu, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import type { PiModel } from "@/lib/control/types";

/**
 * Model + thinking-level picker, docked at the composer's bottom-right.
 *
 * The trigger is a single-line pill: the composer footer is a control row,
 * not a place for a two-line card. The menu opens upward and right-aligned,
 * because at the bottom of the viewport a downward menu is clipped and the
 * trigger sits against the right edge.
 */
export function ModelPicker({
  models,
  current,
  thinkingLevels,
  currentThinking,
  onOpen,
  onPick,
  onThinking,
}: {
  models: PiModel[];
  current: PiModel | null | undefined;
  thinkingLevels: string[];
  currentThinking?: string | null;
  /** Called when the picker opens — models are fetched on demand, not on mount. */
  onOpen?: () => void;
  onPick: (m: PiModel) => void;
  onThinking: (level: string) => void;
}) {
  const [open, setOpen] = useState(false);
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

  const label = current ? (current.name ?? current.id) : t("chat.selectModel");

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? `${current.provider ?? ""}/${current.id}` : label}
        onClick={() => {
          if (!open) onOpen?.(); // model list is loaded on demand
          setOpen((o) => !o);
        }}
        className={cn(
          "group flex max-w-[170px] items-center gap-1.5 rounded-lg border px-2 py-1.5 text-left transition sm:max-w-[240px]",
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
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className="absolute bottom-full right-0 z-50 mb-2 w-[min(380px,calc(100vw-2rem))] overflow-hidden rounded-2xl border border-line-strong/70 bg-panel shadow-2xl">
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
            {thinkingLevels.length > 0 && (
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
                        "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition",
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
            {filtered.length === 0 && (
              <div className="px-3 py-6 text-center text-[12.5px] text-fg-subtle">
                No models match “{q}”.
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
