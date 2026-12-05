"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, Check, ChevronDown, ChevronRight, RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";
import { mergeThinkingLevels, thinkingLabel } from "@/lib/thinking";
import { useI18n } from "./I18nProvider";
import type { PiModel } from "@/lib/control/types";

/** Side panel geometry, used to place it beside the row that is pointed at. */
const PANEL_W = 256;
/** The rail is inset so dots and thumb never hang over the panel edge. */
const RAIL_INSET = 8;
const PANEL_H = 104;
const HOVER_GRACE_MS = 140;

type PanelSide = "right" | "left" | "inside";

const rowKey = (m: PiModel) => (m.provider ?? "") + "/" + m.id;

/**
 * Reasoning-effort slider: the ladder as a track, weakest on the left. It is a
 * real drag bar — press anywhere on the track, drag, or use the arrow keys —
 * because effort is something you sweep through, not a setting you retype.
 * Only the strongest step is decorated: the fill takes the accent gradient and
 * the thumb and label take the accent, so "you are at the ceiling" reads at a
 * glance.
 */
function EffortSlider({
  levels,
  current,
  onChange,
  isZh,
  label,
  faster,
  stronger,
}: {
  levels: string[];
  current: string | null | undefined;
  onChange: (level: string) => void;
  isZh: boolean;
  label: string;
  faster: string;
  stronger: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const [active, setActive] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [seen, setSeen] = useState(current);

  // The parent answers asynchronously. Drop the optimistic step as soon as its
  // own value moves, so a level pi refuses snaps back on its own.
  if (seen !== current) {
    setSeen(current);
    setDraft(null);
  }

  const shown = draft ?? current;
  const last = levels.length - 1;
  const idx = shown ? levels.indexOf(shown) : -1;
  const at = idx >= 0 ? idx : 0;
  const frac = last > 0 ? at / last : 0;
  const atMax = shown === "max";

  const step = (i: number) => {
    const lv = levels[Math.min(last, Math.max(0, i))];
    if (!lv || lv === shown) return;
    setDraft(lv);
    onChange(lv);
  };

  /** Step under a pointer position, measured against the inset rail. */
  const indexAt = (clientX: number) => {
    const el = track.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const w = r.width - RAIL_INSET * 2;
    if (!(w > 0)) return null;
    const ratio = Math.min(1, Math.max(0, (clientX - r.left - RAIL_INSET) / w));
    return Math.round(ratio * last);
  };

  const stepAt = (clientX: number) => {
    const i = indexAt(clientX);
    if (i !== null) step(i);
  };

  const leftAt = (i: number) =>
    "calc(" +
    RAIL_INSET +
    "px + (100% - " +
    RAIL_INSET * 2 +
    "px) * " +
    (last > 0 ? i / last : 0) +
    ")";

  const grab = (e: React.PointerEvent<HTMLDivElement>) => {
    dragging.current = true;
    setActive(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer events have no capturable pointer */
    }
    stepAt(e.clientX);
  };

  const release = () => {
    dragging.current = false;
    setActive(false);
  };

  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-fg-subtle">{label}</span>
        <span
          className={cn(
            "text-[13px] font-semibold tracking-tight transition-colors",
            atMax ? "text-accent-2" : "text-fg",
          )}
        >
          {thinkingLabel(shown, isZh)}
        </span>
      </div>
      {/* The nearer end reads brighter, so the label row doubles as a position cue. */}
      <div className="mt-1 flex items-center justify-between text-[10px]">
        <span className={cn("transition-colors", at <= last / 2 ? "text-fg-subtle" : "text-fg-faint")}>
          {faster}
        </span>
        <span className={cn("transition-colors", at >= last / 2 ? "text-fg-subtle" : "text-fg-faint")}>
          {stronger}
        </span>
      </div>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={at}
        aria-valuetext={thinkingLabel(shown, isZh)}
        onPointerDown={grab}
        onPointerMove={(e) => {
          if (dragging.current) stepAt(e.clientX);
          else setHoverIdx(indexAt(e.clientX));
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={() => setHoverIdx(null)}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight" || e.key === "ArrowUp") {
            e.preventDefault();
            step(at + 1);
          } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
            e.preventDefault();
            step(at - 1);
          } else if (e.key === "Home") {
            e.preventDefault();
            step(0);
          } else if (e.key === "End") {
            e.preventDefault();
            step(last);
          }
        }}
        className="group relative mt-1.5 h-7 cursor-grab touch-none select-none rounded-full focus:outline-none focus-visible:ring-1 focus-visible:ring-line-focus active:cursor-grabbing"
      >
        {/* Channel: a recessed groove, not a line — it should read as something the thumb rides in. */}
        <div className="absolute inset-x-0 top-1/2 h-2.5 -translate-y-1/2 rounded-full border border-line/60 bg-raised shadow-inner" />
        <div
          className={cn(
            "absolute top-1/2 h-2.5 -translate-y-1/2 rounded-full",
            !atMax && "bg-fg-muted/60",
            // No transition while dragging: the fill must not trail the pointer.
            active
              ? "transition-none"
              : "transition-[width] duration-150 ease-out motion-reduce:transition-none",
          )}
          style={{
            left: RAIL_INSET + "px",
            width: "calc((100% - " + RAIL_INSET * 2 + "px) * " + frac + ")",
            // Dotted accent gradient for the ceiling step; every other step is
            // a plain fill. Tokens only — no palette or hex in components.
            ...(atMax
              ? {
                  backgroundImage:
                    "radial-gradient(circle, var(--color-accent-2) 0.75px, transparent 0.9px), linear-gradient(to right, color-mix(in oklab, var(--color-accent) 30%, transparent), var(--color-accent), var(--color-accent-2))",
                  backgroundSize: "4px 4px, 100% 100%",
                  boxShadow:
                    "0 0 14px color-mix(in oklab, var(--color-accent) 30%, transparent)",
                }
              : {}),
          }}
        />
        {levels.map((lv, i) => (
          <span
            key={lv}
            aria-hidden="true"
            style={{ left: leftAt(i) }}
            className={cn(
              "pointer-events-none absolute top-1/2 h-1 w-1 -translate-x-1/2 -translate-y-1/2 rounded-full transition-colors",
              i <= at ? "bg-fg/85" : i === hoverIdx ? "bg-fg-muted" : "bg-fg-subtle/60",
            )}
          />
        ))}
        <span
          aria-hidden="true"
          style={{ left: leftAt(at) }}
          className={cn(
            "pointer-events-none absolute top-1/2 h-5 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full shadow-md",
            atMax ? "bg-accent-2 ring-2 ring-accent/40" : "bg-fg ring-1 ring-line-strong/50",
            active
              ? "scale-110 transition-none"
              : "transition-[left,scale,background-color] duration-150 ease-out group-hover:scale-105 motion-reduce:transition-none",
          )}
        />
      </div>
    </div>
  );
}

/**
 * Model picker: a provider-grouped list.
 *
 * The composer docks it at the bottom-right, so the menu opens upward and
 * right-aligned. Settings has room below and opens downward; placement:
 * "auto" measures the nearest scroll container and flips when the menu
 * would be clipped. onClear adds a "use the default" row, which Settings
 * needs and the composer does not.
 *
 * With onThinking, pointing at a model row opens the reasoning-effort slider
 * beside it — no click, no second menu — and dragging it picks "this model, at
 * this effort" in one gesture. The row's effort chip stays for touch and
 * keyboard, where there is no hover to lean on.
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
  /** Shown when the list itself is empty. */
  emptyMessage?: string;
  fullWidth?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState<"up" | "down">(placement === "up" ? "up" : "down");
  const { t, locale } = useI18n();
  const isZh = locale === "zh-CN";
  const [effort, setEffort] = useState<{
    key: string;
    top: number;
    side: PanelSide;
    model: PiModel;
    pinned: boolean;
  } | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pickedFor = useRef<string | null>(null);

  // pi reports only the levels the current model maps; the ladder stays whole.
  const levels = onThinking ? mergeThinkingLevels(thinkingLevels) : [];

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        setOpen(false);
        setEffort(null);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );

  const byProvider = new Map<string, PiModel[]>();
  for (const m of models.slice(0, 300)) {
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

  const close = () => {
    setOpen(false);
    setEffort(null);
    pickedFor.current = null;
  };

  const cancelHide = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };

  /** Open the effort panel beside a row; hovering pins nothing, a click does. */
  const showEffort = (m: PiModel, row: HTMLElement | null, pinned = false) => {
    cancelHide();
    const key = rowKey(m);
    if (pickedFor.current !== key) pickedFor.current = null;
    const menu = menuRef.current;
    let side: PanelSide = "right";
    let top = 0;
    if (menu) {
      const r = menu.getBoundingClientRect();
      if (r.right + 8 + PANEL_W > window.innerWidth - 8) {
        side = r.left - 8 - PANEL_W >= 8 ? "left" : "inside";
      }
      top = Math.max(0, Math.min(row?.offsetTop ?? 0, Math.max(0, menu.offsetHeight - PANEL_H)));
    }
    setEffort({ key, top, side, model: m, pinned });
  };

  const hideEffort = () => {
    cancelHide();
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      setEffort((prev) => (prev?.pinned ? prev : null));
    }, HOVER_GRACE_MS);
  };

  return (
    <div
      ref={ref}
      className={cn("relative", className)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (effort) setEffort(null);
        else close();
      }}
    >
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={current ? (current.provider ?? "") + "/" + current.id : label}
        onClick={() => {
          if (!open) {
            measure();
            onOpen?.(); // model list is loaded on demand
          }
          setEffort(null);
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
          <span className="hidden shrink-0 text-[10.5px] text-fg-subtle sm:inline">
            {thinkingLabel(currentThinking, isZh)}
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
          ref={menuRef}
          className={cn(
            "absolute z-50 w-[min(380px,calc(100vw-2rem))] rounded-2xl border border-line-strong/70 bg-panel shadow-2xl",
            // A full-width trigger (Settings) aligns left so the menu stays
            // inside its panel; the composer's narrow pill keeps right-aligning.
            dir === "up"
              ? cn("bottom-full mb-2", fullWidth ? "left-0" : "right-0")
              : "top-full left-0 mt-2",
          )}
        >
          <div className="max-h-[340px] overflow-y-auto rounded-2xl p-1.5">
            {onClear && (
              <button
                type="button"
                onClick={() => {
                  onClear();
                  close();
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
                  const key = rowKey(m);
                  const pointed = effort?.key === key;
                  return (
                    <div
                      key={key}
                      data-row
                      onMouseEnter={(e) => showEffort(m, e.currentTarget)}
                      onMouseLeave={hideEffort}
                      className={cn(
                        "flex items-center gap-1 rounded-lg transition",
                        active || pointed ? "bg-raised" : "hover:bg-raised/60",
                      )}
                    >
                      <button
                        onClick={() => {
                          onPick(m);
                          close();
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[12.5px] text-fg">
                            {m.name ?? m.id}
                          </span>
                          <span className="block truncate font-mono text-[10.5px] text-fg-subtle">
                            {m.id}
                            {m.contextWindow ? " · " + (m.contextWindow / 1000).toFixed(0) + "k ctx" : ""}
                          </span>
                        </span>
                      </button>
                      {onThinking && (
                        <button
                          type="button"
                          aria-label={t("model.effortMenu")}
                          aria-expanded={pointed}
                          onClick={(e) => {
                            const row = e.currentTarget.closest("[data-row]") as HTMLElement | null;
                            if (pointed && effort?.pinned) setEffort(null);
                            else showEffort(m, row, true);
                          }}
                          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-fg-subtle transition hover:bg-raised hover:text-fg"
                        >
                          {thinkingLabel(currentThinking, isZh)}
                          <ChevronRight size={12} />
                        </button>
                      )}
                      {active && <Check size={13} className="mr-2 shrink-0 text-success" />}
                    </div>
                  );
                })}
              </div>
            ))}
            {models.length === 0 && (
              <div className="px-3 py-6 text-center text-[12.5px] text-fg-subtle">
                {emptyMessage ?? "No models available"}
              </div>
            )}
          </div>

          {/* Effort slider for the pointed-at row: "this model, at this effort". */}
          {effort && onThinking && levels.length > 0 && (
            <div
              style={{ top: effort.top }}
              onMouseEnter={cancelHide}
              onMouseLeave={hideEffort}
              className={cn(
                "absolute z-10 w-[256px] rounded-2xl border border-line-strong/70 bg-panel p-3.5 shadow-2xl",
                effort.side === "right" && "left-full ml-2",
                effort.side === "left" && "right-full mr-2",
                effort.side === "inside" && "right-1",
              )}
            >
              <EffortSlider
                levels={levels}
                current={currentThinking}
                onChange={(lv) => {
                  const m = effort.model;
                  const key = rowKey(m);
                  if (
                    !(current?.id === m.id && current?.provider === m.provider) &&
                    pickedFor.current !== key
                  ) {
                    pickedFor.current = key;
                    onPick(m);
                  }
                  onThinking(lv);
                }}
                isZh={isZh}
                label={t("model.effort")}
                faster={t("model.effortFaster")}
                stronger={t("model.effortStronger")}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
