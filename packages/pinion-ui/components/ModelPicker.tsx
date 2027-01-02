"use client";

import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Layers,
  RotateCcw,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { mergeThinkingLevels, orderThinkingLevels, thinkingLabel } from "@/lib/thinking";
import { useI18n } from "./I18nProvider";
import type { PiModel } from "@/lib/control/types";

/** Side panel geometry, used to place it beside the row that is pointed at. */
const PANEL_W = 296;
const PANEL_GAP = 8;
/** Half-width of the circular knob so it sits flush with the track ends. */
const RAIL_INSET = 10;
const RAIL_PAD = 4;
const PANEL_H = 160;
const HOVER_GRACE_MS = 220;
const AIM_GRACE_MS = 220;
const TRAIL_MAX_AGE_MS = 180;
const ALL_PROVIDERS = "__all__";
const AUTO_COLLAPSE_MODEL_THRESHOLD = 8;

type PanelSide = "right" | "left" | "inside";
type EffortTier = "off" | "cool" | "accent" | "peak" | "max";

interface PointerSample {
  x: number;
  y: number;
  t: number;
}

function appendPointerSample(trail: PointerSample[], x: number, y: number): PointerSample[] {
  if (x === 0 && y === 0) return trail;
  const now = Date.now();
  const next = trail.filter((p) => now - p.t <= TRAIL_MAX_AGE_MS);
  const last = next[next.length - 1];
  if (!last || last.x !== x || last.y !== y) {
    next.push({ x, y, t: now });
    if (next.length > 8) next.shift();
  }
  return next;
}

function selectPointerAnchor(
  trail: PointerSample[],
  curr: { x: number; y: number },
): { trail: PointerSample[]; anchor: { x: number; y: number } | null } {
  const now = Date.now();
  const next = trail.filter((p) => now - p.t <= TRAIL_MAX_AGE_MS);
  for (const sample of next) {
    if (Math.hypot(curr.x - sample.x, curr.y - sample.y) >= 4) {
      return { trail: next, anchor: sample };
    }
  }
  return { trail: next, anchor: next[0] ?? null };
}

function triangleSign(
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  p3: { x: number; y: number },
): number {
  return (p1.x - p3.x) * (p2.y - p3.y) - (p2.x - p3.x) * (p1.y - p3.y);
}

function pointInTriangle(
  pt: { x: number; y: number },
  v1: { x: number; y: number },
  v2: { x: number; y: number },
  v3: { x: number; y: number },
): boolean {
  const d1 = triangleSign(pt, v1, v2);
  const d2 = triangleSign(pt, v2, v3);
  const d3 = triangleSign(pt, v3, v1);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

/**
 * Safe-corridor (aim-triangle) check: returns true while the pointer moves
 * diagonally from a list row toward the open side effort panel, so grazing an
 * adjacent row on the way to the slider does not dismiss or hijack it.
 */
function isMovingTowardPanel(
  anchor: { x: number; y: number } | null,
  curr: { x: number; y: number },
  panelRect: DOMRect | null,
  side: PanelSide,
): boolean {
  if (!anchor || !panelRect || panelRect.width <= 0 || panelRect.height <= 0) return false;
  if (side !== "right" && side !== "left") return false;
  const padY = 16;
  if (side === "right") {
    if (curr.x <= anchor.x || anchor.x >= panelRect.left) return false;
    return pointInTriangle(
      curr,
      anchor,
      { x: panelRect.left, y: panelRect.top - padY },
      { x: panelRect.left, y: panelRect.bottom + padY },
    );
  }
  if (curr.x >= anchor.x || anchor.x <= panelRect.right) return false;
  return pointInTriangle(
    curr,
    anchor,
    { x: panelRect.right, y: panelRect.top - padY },
    { x: panelRect.right, y: panelRect.bottom + padY },
  );
}

interface EffortMeta {
  short: string;
  bars: number;
  tier: EffortTier;
  hintZh: string;
  hintEn: string;
}

const EFFORT_META: Record<string, EffortMeta> = {
  off: { short: "Off", bars: 0, tier: "off", hintZh: "关闭思考 · 极速直答", hintEn: "No thinking · Fastest" },
  minimal: { short: "Min", bars: 1, tier: "cool", hintZh: "极简思考 · 轻量校验", hintEn: "Lightest check · Very fast" },
  low: { short: "Low", bars: 2, tier: "cool", hintZh: "轻度推理 · 兼顾速度", hintEn: "Brief reasoning · Snappy" },
  medium: { short: "Med", bars: 3, tier: "accent", hintZh: "均衡推理 · 日常推荐", hintEn: "Balanced depth · Everyday" },
  high: { short: "High", bars: 4, tier: "accent", hintZh: "深度思考 · 复杂分析", hintEn: "Deep reasoning · Thorough" },
  xhigh: { short: "XH", bars: 5, tier: "peak", hintZh: "超高强度 · 疑难攻坚", hintEn: "Extended depth · Hard tasks" },
  max: { short: "Max", bars: 6, tier: "max", hintZh: "极限推理 · 满载算力", hintEn: "Maximum budget · Full power" },
};

function effortMetaOf(level: string | null | undefined, idx: number, last: number): EffortMeta {
  if (level && EFFORT_META[level]) return EFFORT_META[level]!;
  const ratio = last > 0 ? idx / last : 0;
  const tier: EffortTier =
    idx <= 0 ? "off" : ratio < 0.4 ? "cool" : ratio < 0.75 ? "accent" : ratio < 1 ? "peak" : "max";
  return {
    short: (level ?? "Off").slice(0, 4),
    bars: Math.round(ratio * 6),
    tier,
    hintZh: "自定义推理强度",
    hintEn: "Custom reasoning effort",
  };
}

function tierBadgeClass(tier: EffortTier): string {
  switch (tier) {
    case "off":
      return "border-line-strong/80 bg-raised/90 text-fg-muted";
    case "cool":
      return "border-info/35 bg-info/12 text-info";
    case "accent":
      return "border-accent/40 bg-accent/14 text-accent";
    case "peak":
      return "border-accent-2/45 bg-accent-2/16 text-accent-2";
    case "max":
      return "border-accent-2/55 bg-accent-2/20 text-accent-2 shadow-[0_0_16px_-4px_var(--pinion-accent-2)]";
  }
}

function tierBarColor(tier: EffortTier): string {
  switch (tier) {
    case "off":
      return "bg-fg-faint";
    case "cool":
      return "bg-info";
    case "accent":
      return "bg-accent";
    case "peak":
    case "max":
      return "bg-accent-2";
  }
}

function tierFillStyle(tier: EffortTier): React.CSSProperties {
  switch (tier) {
    case "off":
      return {};
    case "cool":
      return {
        backgroundImage:
          "linear-gradient(90deg, color-mix(in srgb, var(--pinion-info) 60%, transparent), var(--pinion-info))",
        boxShadow: "0 0 10px -2px var(--pinion-info)",
      };
    case "accent":
      return {
        backgroundImage: "linear-gradient(90deg, var(--pinion-info), var(--pinion-accent))",
        boxShadow: "0 0 12px -2px var(--pinion-accent)",
      };
    case "peak":
      return {
        backgroundImage:
          "linear-gradient(90deg, var(--pinion-info), var(--pinion-accent) 55%, var(--pinion-accent-2))",
        boxShadow: "0 0 14px -2px var(--pinion-accent-2)",
      };
    case "max":
      return {
        backgroundImage:
          "linear-gradient(90deg, var(--pinion-info), var(--pinion-accent) 46%, var(--pinion-accent-2))",
        boxShadow: "0 0 18px -2px var(--pinion-accent-2)",
      };
  }
}

function tierKnobClasses(tier: EffortTier): { ring: string; core: string; halo: string } {
  switch (tier) {
    case "off":
      return { ring: "border-fg-subtle", core: "bg-fg-subtle", halo: "ring-fg-subtle/20" };
    case "cool":
      return { ring: "border-info", core: "bg-info", halo: "ring-info/25" };
    case "accent":
      return { ring: "border-accent", core: "bg-accent", halo: "ring-accent/25" };
    case "peak":
      return { ring: "border-accent-2", core: "bg-accent-2", halo: "ring-accent-2/30" };
    case "max":
      return {
        ring: "border-accent-2",
        core: "bg-accent-2 streaming-dot",
        halo: "ring-accent-2/35",
      };
  }
}

function tierAmbientBg(tier: EffortTier): string {
  switch (tier) {
    case "off":
      return "transparent";
    case "cool":
      return "radial-gradient(240px 90px at 85% 0%, color-mix(in srgb, var(--pinion-info) 12%, transparent), transparent 75%)";
    case "accent":
      return "radial-gradient(260px 95px at 85% 0%, color-mix(in srgb, var(--pinion-accent) 14%, transparent), transparent 75%)";
    case "peak":
    case "max":
      return "radial-gradient(280px 110px at 85% 0%, color-mix(in srgb, var(--pinion-accent-2) 18%, transparent), transparent 78%)";
  }
}

const rowKey = (m: PiModel) => (m.provider ?? "") + "/" + m.id;

function modelSupportsVision(m: PiModel | null | undefined): boolean {
  if (!m) return false;
  if (typeof m.supportsVision === "boolean") return m.supportsVision;
  return Array.isArray(m.input) && m.input.includes("image");
}

function modelSupportsPdf(m: PiModel | null | undefined): boolean {
  if (!m) return false;
  if (typeof m.supportsPdf === "boolean") return m.supportsPdf;
  return Array.isArray(m.input) && m.input.includes("pdf");
}

/**
 * Precision reasoning-effort dial: a spectrum track with flush-aligned fill,
 * circular jewel knob, clickable step calibration labels, signal-strength bars,
 * and live scrub tooltip. Supports drag, click, and keyboard arrows.
 */
function EffortSlider({
  levels,
  current,
  onChange,
  onDragChange,
  isZh,
  label,
  faster,
  stronger,
}: {
  levels: string[];
  current: string | null | undefined;
  onChange: (level: string) => void;
  onDragChange?: (dragging: boolean) => void;
  isZh: boolean;
  label: string;
  faster: string;
  stronger: string;
}) {
  const track = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const onDragChangeRef = useRef(onDragChange);
  const [active, setActive] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [seen, setSeen] = useState(current);

  useEffect(() => {
    onDragChangeRef.current = onDragChange;
  }, [onDragChange]);

  useEffect(
    () => () => {
      if (dragging.current) {
        dragging.current = false;
        onDragChangeRef.current?.(false);
      }
    },
    [],
  );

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
  const meta = effortMetaOf(levels[at] ?? shown, at, last);
  const previewIdx = !active && hoverIdx !== null ? hoverIdx : at;
  const previewMeta = effortMetaOf(levels[previewIdx], previewIdx, last);
  const knob = tierKnobClasses(meta.tier);
  const isPeak = meta.tier === "peak" || meta.tier === "max";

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
    onDragChange?.(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointer events have no capturable pointer */
    }
    stepAt(e.clientX);
  };

  const release = () => {
    if (dragging.current) {
      dragging.current = false;
      onDragChange?.(false);
    }
    setActive(false);
  };

  return (
    <div
      className="relative overflow-hidden rounded-2xl p-3.5 transition-all duration-300"
      style={{ backgroundImage: tierAmbientBg(meta.tier) }}
    >
      {/* Header: title + active effort pill with mini rising signal meter */}
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11.5px] font-medium text-fg-secondary">
          <span
            className={cn(
              "flex h-5 w-5 items-center justify-center rounded-md border transition-colors duration-200",
              tierBadgeClass(meta.tier),
            )}
          >
            {isPeak ? <Sparkles size={11} /> : <Brain size={11} />}
          </span>
          {label}
        </span>

        <span
          key={levels[at] ?? shown ?? "default"}
          className={cn(
            "effort-badge-bump inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11.5px] font-semibold tracking-tight transition-colors duration-200",
            tierBadgeClass(meta.tier),
          )}
        >
          {/* 6-bar rising micro meter */}
          <span className="inline-flex h-2.5 items-end gap-[1.5px]" aria-hidden="true">
            {[1, 2, 3, 4, 5, 6].map((n) => (
              <span
                key={n}
                style={{ height: `${3 + n * 1.15}px` }}
                className={cn(
                  "w-[2px] rounded-full transition-colors duration-200",
                  n <= meta.bars ? tierBarColor(meta.tier) : "bg-line-strong/70",
                )}
              />
            ))}
          </span>
          <span>{thinkingLabel(shown, isZh)}</span>
        </span>
      </div>

      {/* Interactive precision track */}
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
        className="group relative mt-3 h-7 cursor-grab touch-none select-none rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-line-focus/60 active:cursor-grabbing"
      >
        {/* Recessed slim groove */}
        <div
          style={{ left: `${RAIL_PAD}px`, right: `${RAIL_PAD}px` }}
          className="absolute top-1/2 h-[6px] -translate-y-1/2 rounded-full border border-line/90 bg-raised/95 shadow-[inset_0_1px_2px_var(--pinion-shadow-color)]"
        />

        {/* Active spectrum beam — flush with groove start, terminating at knob center */}
        {at > 0 && (
          <div
            className={cn(
              "pointer-events-none absolute top-1/2 h-[6px] -translate-y-1/2 rounded-full",
              isPeak && "effort-fill-shimmer",
              active
                ? "transition-none"
                : "transition-[width,box-shadow] duration-200 ease-out motion-reduce:transition-none",
            )}
            style={{
              left: `${RAIL_PAD}px`,
              width: `calc(${RAIL_INSET - RAIL_PAD}px + (100% - ${RAIL_INSET * 2}px) * ${frac})`,
              ...tierFillStyle(meta.tier),
            }}
          />
        )}

        {/* Subtle hover ghost target on the rail */}
        {!active && hoverIdx !== null && hoverIdx !== at && (
          <span
            aria-hidden="true"
            style={{ left: leftAt(hoverIdx) }}
            className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border border-accent/45 bg-accent/15 transition-all duration-100"
          />
        )}

        {/* Circular precision jewel knob */}
        <span
          aria-hidden="true"
          style={{ left: leftAt(at) }}
          className={cn(
            "pointer-events-none absolute top-1/2 flex h-[18px] w-[18px] -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 bg-panel shadow-[0_2px_8px_var(--pinion-shadow-color)]",
            knob.ring,
            active
              ? cn("scale-[1.16] ring-4 transition-none", knob.halo)
              : cn(
                  "transition-[left,transform,border-color,box-shadow] duration-200 ease-out group-hover:scale-110 group-hover:ring-4 motion-reduce:transition-none",
                  knob.halo,
                ),
          )}
        >
          <span className={cn("h-1.5 w-1.5 rounded-full transition-colors duration-200", knob.core)} />
        </span>
      </div>

      {/* Clickable calibration ticks + short tier labels directly under every notch */}
      <div className="relative mt-0.5 h-6 select-none">
        {levels.map((lv, i) => {
          const itemMeta = effortMetaOf(lv, i, last);
          const isCurrent = i === at;
          const isHovered = hoverIdx === i;
          return (
            <button
              key={lv}
              type="button"
              tabIndex={-1}
              onClick={() => step(i)}
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
              style={{ left: leftAt(i) }}
              className="group/tick absolute top-0 flex -translate-x-1/2 flex-col items-center gap-0.5 focus:outline-none"
            >
              <span
                className={cn(
                  "block rounded-full transition-all duration-150",
                  isCurrent
                    ? cn("h-1.5 w-[2px]", tierBarColor(meta.tier))
                    : i < at
                      ? "h-1 w-px bg-fg-muted/60"
                      : isHovered
                        ? "h-1.5 w-px bg-fg-muted"
                        : "h-1 w-px bg-line-strong",
                )}
              />
              <span
                className={cn(
                  "font-mono text-[9.5px] leading-none tracking-tight transition-colors duration-150",
                  isCurrent
                    ? meta.tier === "max" || meta.tier === "peak"
                      ? "font-bold text-accent-2"
                      : meta.tier === "accent"
                        ? "font-bold text-accent"
                        : meta.tier === "cool"
                          ? "font-bold text-info"
                          : "font-semibold text-fg"
                    : isHovered
                      ? "font-medium text-fg"
                      : "text-fg-faint group-hover/tick:text-fg-secondary",
                )}
              >
                {itemMeta.short}
              </span>
            </button>
          );
        })}
      </div>

      {/* Whisper-clean footer: Faster ← tier description → Stronger */}
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-line/60 pt-2 text-[10px]">
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 transition-colors",
            previewIdx <= last / 2 ? "text-fg-muted" : "text-fg-faint",
          )}
        >
          <Zap size={9.5} />
          {faster}
        </span>
        <span className="min-w-0 truncate text-center text-[10px] text-fg-subtle">
          {isZh ? previewMeta.hintZh : previewMeta.hintEn}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-0.5 transition-colors",
            previewIdx >= last / 2 ? "text-fg-muted" : "text-fg-faint",
          )}
        >
          {stronger}
          <Sparkles size={9.5} />
        </span>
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
  prioritizeVision = false,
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
  /** Sort vision/PDF-capable models first within each provider group. */
  prioritizeVision?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [dir, setDir] = useState<"up" | "down">(placement === "up" ? "up" : "down");
  const [selectedProvider, setSelectedProvider] = useState<string>(ALL_PROVIDERS);
  const [providerMenuOpen, setProviderMenuOpen] = useState(false);
  const [expandedProviders, setExpandedProviders] = useState<Set<string> | null>(null);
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
  const listRef = useRef<HTMLDivElement>(null);
  const effortCardRef = useRef<HTMLDivElement>(null);
  const effortRowRef = useRef<HTMLElement | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerTrailRef = useRef<PointerSample[]>([]);
  const draggingEffortRef = useRef(false);
  const pickedFor = useRef<string | null>(null);

  // Fallback ladder when a model does not carry explicit per-model thinkingLevels.
  const fallbackLevels = onThinking ? mergeThinkingLevels(thinkingLevels) : [];

  const levelsForModel = (m: PiModel | null | undefined): string[] => {
    if (!onThinking) return [];
    if (Array.isArray(m?.thinkingLevels) && m.thinkingLevels.length > 0) {
      return orderThinkingLevels(m.thinkingLevels);
    }
    if (m?.reasoning === false) {
      return ["off"];
    }
    return fallbackLevels;
  };

  const currentLevels = levelsForModel(current);

  useEffect(() => {
    const onOutsideMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        if (switchTimer.current) clearTimeout(switchTimer.current);
        hideTimer.current = null;
        switchTimer.current = null;
        draggingEffortRef.current = false;
        effortRowRef.current = null;
        pointerTrailRef.current = [];
        setOpen(false);
        setProviderMenuOpen(false);
        setSelectedProvider(ALL_PROVIDERS);
        setExpandedProviders(null);
        setEffort(null);
        pickedFor.current = null;
      }
    };
    document.addEventListener("mousedown", onOutsideMouseDown);
    return () => document.removeEventListener("mousedown", onOutsideMouseDown);
  }, []);

  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
      if (switchTimer.current) clearTimeout(switchTimer.current);
    },
    [],
  );

  const byProvider = new Map<string, PiModel[]>();
  for (const m of models) {
    const p = String(m.provider ?? "other");
    if (!byProvider.has(p)) byProvider.set(p, []);
    byProvider.get(p)!.push(m);
  }
  if (prioritizeVision) {
    for (const list of byProvider.values()) {
      list.sort((a, b) => {
        const sa = (modelSupportsVision(a) ? 0 : 2) + (modelSupportsPdf(a) ? 0 : 1);
        const sb = (modelSupportsVision(b) ? 0 : 2) + (modelSupportsPdf(b) ? 0 : 1);
        return sa - sb;
      });
    }
  }

  const providerEntries = Array.from(byProvider.entries());
  const hasMultipleProviders = providerEntries.length > 1;
  const activeProviderFilter =
    selectedProvider !== ALL_PROVIDERS && byProvider.has(selectedProvider)
      ? selectedProvider
      : ALL_PROVIDERS;
  const visibleProviders =
    activeProviderFilter === ALL_PROVIDERS
      ? providerEntries
      : providerEntries.filter(([p]) => p === activeProviderFilter);

  const defaultExpanded = new Set<string>();
  if (!hasMultipleProviders || models.length <= AUTO_COLLAPSE_MODEL_THRESHOLD) {
    for (const [p] of providerEntries) defaultExpanded.add(p);
  } else if (current?.provider && byProvider.has(current.provider)) {
    defaultExpanded.add(current.provider);
  }
  const effectiveExpanded = expandedProviders ?? defaultExpanded;
  const allVisibleExpanded =
    visibleProviders.length > 0 && visibleProviders.every(([p]) => effectiveExpanded.has(p));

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

  const cancelHide = () => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };

  const cancelPendingSwitch = () => {
    if (switchTimer.current) clearTimeout(switchTimer.current);
    switchTimer.current = null;
  };

  const cancelAllTimers = () => {
    cancelHide();
    cancelPendingSwitch();
  };

  const close = () => {
    cancelAllTimers();
    draggingEffortRef.current = false;
    effortRowRef.current = null;
    pointerTrailRef.current = [];
    setOpen(false);
    setProviderMenuOpen(false);
    setSelectedProvider(ALL_PROVIDERS);
    setExpandedProviders(null);
    setEffort(null);
    pickedFor.current = null;
  };

  const toggleProviderSection = (provider: string) => {
    setProviderMenuOpen(false);
    const next = new Set(effectiveExpanded);
    if (next.has(provider)) {
      next.delete(provider);
      if (effort?.model.provider === provider) {
        cancelAllTimers();
        effortRowRef.current = null;
        setEffort(null);
      }
    } else {
      next.add(provider);
    }
    setExpandedProviders(next);
  };

  const selectProviderFilter = (provider: string) => {
    cancelAllTimers();
    effortRowRef.current = null;
    setEffort(null);
    setSelectedProvider(provider);
    setProviderMenuOpen(false);
    if (provider !== ALL_PROVIDERS) {
      const next = new Set(effectiveExpanded);
      next.add(provider);
      setExpandedProviders(next);
    }
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  const toggleExpandAllProviders = () => {
    cancelAllTimers();
    effortRowRef.current = null;
    setEffort(null);
    setProviderMenuOpen(false);
    if (allVisibleExpanded) {
      setExpandedProviders(new Set());
    } else {
      setExpandedProviders(new Set(providerEntries.map(([p]) => p)));
    }
  };

  const recordPointer = (x: number, y: number) => {
    pointerTrailRef.current = appendPointerSample(pointerTrailRef.current, x, y);
  };

  const pointerAnchorFor = (curr: { x: number; y: number }): { x: number; y: number } | null => {
    const { trail, anchor } = selectPointerAnchor(pointerTrailRef.current, curr);
    pointerTrailRef.current = trail;
    return anchor;
  };

  const computeEffortGeometry = (
    row: HTMLElement | null,
    fixedSide?: PanelSide,
  ): { top: number; side: PanelSide } => {
    const menu = menuRef.current;
    if (!menu) return { top: 0, side: fixedSide ?? "right" };

    const menuRect = menu.getBoundingClientRect();
    let side: PanelSide = fixedSide ?? "right";
    if (!fixedSide) {
      if (
        menuRect.width > 0 &&
        menuRect.right + PANEL_GAP + PANEL_W > window.innerWidth - 8
      ) {
        side = menuRect.left - PANEL_GAP - PANEL_W >= 8 ? "left" : "inside";
      } else {
        side = "right";
      }
    }

    const menuHeight = menuRect.height > 0 ? menuRect.height : menu.offsetHeight;
    const panelHeight = effortCardRef.current?.offsetHeight || PANEL_H;

    let rowVisibleTop = 0;
    let rowHeight = 44;
    if (row) {
      const rowRect = row.getBoundingClientRect();
      if (menuRect.height > 0 && rowRect.height > 0) {
        // Viewport-relative difference accounts for scrollTop, borders, and padding.
        rowVisibleTop = rowRect.top - menuRect.top;
        rowHeight = rowRect.height;
      } else {
        rowVisibleTop = row.offsetTop - (listRef.current?.scrollTop ?? 0);
        rowHeight = row.offsetHeight || 44;
      }
    }

    // Center the slider panel around the row, clamped inside the menu height so
    // moving horizontally from any visible row lands directly on the panel.
    const idealTop = rowVisibleTop + rowHeight / 2 - panelHeight / 2;
    const maxTop = Math.max(0, menuHeight - panelHeight);
    let top = Math.max(0, Math.min(idealTop, maxTop));

    if (menuRect.height > 0 && typeof window !== "undefined" && window.innerHeight > 0) {
      const overflowBottom = menuRect.top + top + panelHeight - (window.innerHeight - 8);
      if (overflowBottom > 0) top -= overflowBottom;
      const overflowTop = 8 - (menuRect.top + top);
      if (overflowTop > 0) top += overflowTop;
    }

    return { top: Math.round(top), side };
  };

  /** Open the effort panel beside a row; hovering pins nothing, a click does. */
  const showEffort = (m: PiModel, row: HTMLElement | null, pinned = false) => {
    cancelAllTimers();
    const rowLevels = levelsForModel(m);
    if (rowLevels.length <= 1 && rowLevels[0] === "off") {
      effortRowRef.current = null;
      setEffort(null);
      return;
    }
    const key = rowKey(m);
    if (pickedFor.current !== key) pickedFor.current = null;
    effortRowRef.current = row;
    const { top, side } = computeEffortGeometry(row);
    setEffort({ key, top, side, model: m, pinned });
  };

  const handleRowHover = (
    m: PiModel | null,
    row: HTMLElement | null,
    canAdjust: boolean,
    e: React.MouseEvent<HTMLElement>,
  ) => {
    cancelHide();
    const curr = { x: e.clientX, y: e.clientY };
    const anchor = curr.x !== 0 || curr.y !== 0 ? pointerAnchorFor(curr) : null;
    recordPointer(curr.x, curr.y);

    // Keep an explicitly pinned panel intact while the pointer moves over rows.
    if (effort?.pinned) return;

    const nextKey = m ? rowKey(m) : null;
    if (effort && nextKey === effort.key && canAdjust) {
      cancelPendingSwitch();
      return;
    }

    const applyNext = () => {
      switchTimer.current = null;
      if (m && canAdjust) showEffort(m, row, false);
      else {
        effortRowRef.current = null;
        setEffort(null);
      }
    };

    if (
      effort &&
      isMovingTowardPanel(
        anchor,
        curr,
        effortCardRef.current?.getBoundingClientRect() ?? null,
        effort.side,
      )
    ) {
      cancelPendingSwitch();
      switchTimer.current = setTimeout(applyNext, AIM_GRACE_MS);
      return;
    }

    applyNext();
  };

  const syncEffortOnScroll = () => {
    if (!effort || !effortRowRef.current) return;
    const row = effortRowRef.current;
    const list = listRef.current;
    if (list) {
      const listRect = list.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      if (
        listRect.height > 0 &&
        rowRect.height > 0 &&
        (rowRect.bottom <= listRect.top || rowRect.top >= listRect.bottom)
      ) {
        if (!effort.pinned) {
          effortRowRef.current = null;
          setEffort(null);
        }
        return;
      }
    }
    const { top } = computeEffortGeometry(row, effort.side);
    setEffort((prev) => (prev && prev.top !== top ? { ...prev, top } : prev));
  };

  const hideEffort = () => {
    if (draggingEffortRef.current) return;
    cancelAllTimers();
    hideTimer.current = setTimeout(() => {
      hideTimer.current = null;
      if (draggingEffortRef.current) return;
      setEffort((prev) => {
        if (prev?.pinned) return prev;
        effortRowRef.current = null;
        return null;
      });
    }, HOVER_GRACE_MS);
  };

  return (
    <div
      ref={ref}
      className={cn("relative", className)}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (providerMenuOpen) {
          setProviderMenuOpen(false);
        } else if (effort) {
          cancelAllTimers();
          effortRowRef.current = null;
          setEffort(null);
        } else {
          close();
        }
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
          cancelAllTimers();
          draggingEffortRef.current = false;
          effortRowRef.current = null;
          pointerTrailRef.current = [];
          setEffort(null);
          setProviderMenuOpen(false);
          setSelectedProvider(ALL_PROVIDERS);
          setExpandedProviders(null);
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
          <span
            className={cn(
              "hidden shrink-0 rounded-md border px-1.5 py-px text-[10px] font-medium leading-tight sm:inline-flex",
              tierBadgeClass(
                effortMetaOf(
                  currentThinking,
                  Math.max(0, currentLevels.indexOf(currentThinking)),
                  Math.max(1, currentLevels.length - 1),
                ).tier,
              ),
            )}
          >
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
          onMouseEnter={cancelHide}
          onMouseLeave={hideEffort}
          onMouseMove={(e) => recordPointer(e.clientX, e.clientY)}
          className={cn(
            "panel-pop glass-popover absolute z-50 w-[min(380px,calc(100vw-2rem))] rounded-2xl border",
            // A full-width trigger (Settings) aligns left so the menu stays
            // inside its panel; the composer's narrow pill keeps right-aligning.
            dir === "up"
              ? cn("bottom-full mb-2", fullWidth ? "left-0" : "right-0")
              : "top-full left-0 mt-2",
          )}
        >
          {hasMultipleProviders && (
            <div
              data-provider-toolbar=""
              onMouseEnter={(e) => handleRowHover(null, null, false, e)}
              className="relative flex items-center gap-1.5 border-b border-line/80 px-2 py-1.5"
            >
              <button
                type="button"
                data-provider-filter-trigger=""
                aria-haspopup="menu"
                aria-expanded={providerMenuOpen}
                onClick={() => {
                  cancelAllTimers();
                  effortRowRef.current = null;
                  setEffort(null);
                  setProviderMenuOpen((v) => !v);
                }}
                className={cn(
                  "flex min-w-0 flex-1 items-center gap-1.5 rounded-lg border px-2 py-1 text-left text-[11px] transition",
                  activeProviderFilter !== ALL_PROVIDERS
                    ? "border-accent/40 bg-accent/12 text-fg"
                    : "border-line/80 bg-raised/50 text-fg-secondary hover:border-line-strong hover:bg-raised hover:text-fg",
                )}
              >
                <Layers size={11.5} className="shrink-0 text-fg-subtle" />
                <span className="min-w-0 flex-1 truncate font-medium">
                  {activeProviderFilter === ALL_PROVIDERS
                    ? isZh
                      ? `全部渠道 (${providerEntries.length} · ${models.length})`
                      : `All Providers (${providerEntries.length} · ${models.length})`
                    : activeProviderFilter.toUpperCase()}
                </span>
                {activeProviderFilter !== ALL_PROVIDERS && (
                  <span className="shrink-0 rounded bg-panel/80 px-1 py-px font-mono text-[10px] text-fg-subtle">
                    {byProvider.get(activeProviderFilter)?.length ?? 0}
                  </span>
                )}
                <ChevronDown
                  size={12}
                  className={cn(
                    "shrink-0 text-fg-subtle transition-transform",
                    providerMenuOpen && "rotate-180",
                  )}
                />
              </button>

              {activeProviderFilter !== ALL_PROVIDERS ? (
                <button
                  type="button"
                  data-provider-filter-clear=""
                  title={isZh ? "显示全部渠道" : "Show all providers"}
                  onClick={() => selectProviderFilter(ALL_PROVIDERS)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line/80 bg-raised/50 px-2 py-1 text-[11px] text-fg-subtle transition hover:border-line-strong hover:bg-raised hover:text-fg"
                >
                  <X size={11} />
                  {isZh ? "全部" : "All"}
                </button>
              ) : (
                <button
                  type="button"
                  data-provider-expand-all=""
                  onClick={toggleExpandAllProviders}
                  title={
                    allVisibleExpanded
                      ? isZh
                        ? "折叠全部渠道分组"
                        : "Collapse all provider groups"
                      : isZh
                        ? "展开全部渠道分组"
                        : "Expand all provider groups"
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-line/80 bg-raised/50 px-2 py-1 text-[11px] text-fg-subtle transition hover:border-line-strong hover:bg-raised hover:text-fg"
                >
                  {allVisibleExpanded ? (
                    <ChevronsDownUp size={11.5} />
                  ) : (
                    <ChevronsUpDown size={11.5} />
                  )}
                  <span>
                    {allVisibleExpanded
                      ? isZh
                        ? "折叠"
                        : "Collapse"
                      : isZh
                        ? "展开"
                        : "Expand"}
                  </span>
                </button>
              )}

              {providerMenuOpen && (
                <div
                  role="menu"
                  data-provider-filter-menu=""
                  className="panel-pop absolute inset-x-2 top-full z-20 mt-1 max-h-[240px] overflow-y-auto rounded-xl border border-line-strong bg-panel p-1 shadow-xl"
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={activeProviderFilter === ALL_PROVIDERS}
                    data-provider-option={ALL_PROVIDERS}
                    onClick={() => selectProviderFilter(ALL_PROVIDERS)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] transition",
                      activeProviderFilter === ALL_PROVIDERS
                        ? "bg-accent/15 font-medium text-fg"
                        : "text-fg-secondary hover:bg-raised",
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {isZh ? "全部渠道" : "All Providers"}
                    </span>
                    <span className="font-mono text-[10px] text-fg-faint">
                      {providerEntries.length} / {models.length}
                    </span>
                    {activeProviderFilter === ALL_PROVIDERS && (
                      <Check size={12} className="shrink-0 text-success" />
                    )}
                  </button>
                  <div className="my-1 h-px bg-line/70" />
                  {providerEntries.map(([provider, list]) => {
                    const isSelected = activeProviderFilter === provider;
                    const hasCurrent = current?.provider === provider;
                    return (
                      <button
                        key={provider}
                        type="button"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        data-provider-option={provider}
                        onClick={() => selectProviderFilter(provider)}
                        className={cn(
                          "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] transition",
                          isSelected
                            ? "bg-accent/15 font-medium text-fg"
                            : "text-fg-secondary hover:bg-raised",
                        )}
                      >
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] uppercase tracking-wide">
                          {provider}
                        </span>
                        {hasCurrent && (
                          <span className="shrink-0 rounded border border-success/35 bg-success/12 px-1 py-px text-[9.5px] font-medium text-success">
                            {isZh ? "当前" : "Active"}
                          </span>
                        )}
                        <span className="shrink-0 font-mono text-[10px] text-fg-faint">
                          {list.length}
                        </span>
                        {isSelected && <Check size={12} className="shrink-0 text-success" />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div
            ref={listRef}
            onScroll={syncEffortOnScroll}
            className="max-h-[340px] overflow-y-auto rounded-2xl p-1.5"
          >
            {onClear && (
              <button
                type="button"
                onMouseEnter={(e) => handleRowHover(null, null, false, e)}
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
            {visibleProviders.map(([provider, list]) => {
              const isExpanded =
                activeProviderFilter !== ALL_PROVIDERS || effectiveExpanded.has(provider);
              const hasCurrent = current?.provider === provider;
              return (
                <div key={provider} className="mb-1">
                  {hasMultipleProviders ? (
                    <button
                      type="button"
                      data-provider-header={provider}
                      aria-expanded={isExpanded}
                      onMouseEnter={(e) => handleRowHover(null, null, false, e)}
                      onClick={() => toggleProviderSection(provider)}
                      className={cn(
                        "flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left transition",
                        isExpanded
                          ? "text-fg-secondary hover:bg-raised/60"
                          : "bg-raised/35 text-fg-subtle hover:bg-raised/70 hover:text-fg",
                      )}
                    >
                      <ChevronRight
                        size={12}
                        className={cn(
                          "shrink-0 text-fg-faint transition-transform duration-150",
                          isExpanded && "rotate-90 text-fg-muted",
                        )}
                      />
                      <span className="min-w-0 flex-1 truncate text-[10.5px] font-semibold uppercase tracking-wider">
                        {provider}
                      </span>
                      {hasCurrent && (
                        <span className="shrink-0 rounded border border-success/35 bg-success/12 px-1 py-px text-[9.5px] font-medium text-success">
                          {isZh ? "当前" : "Active"}
                        </span>
                      )}
                      <span className="shrink-0 rounded-full bg-raised/90 px-1.5 py-px font-mono text-[10px] text-fg-faint">
                        {list.length}
                      </span>
                    </button>
                  ) : (
                    <div className="px-2 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
                      {provider}
                    </div>
                  )}
                  {isExpanded &&
                    list.map((m) => {
                      const active = current?.id === m.id && current?.provider === m.provider;
                      const key = rowKey(m);
                      const pointed = effort?.key === key;
                      const isVision = modelSupportsVision(m);
                      const isPdf = modelSupportsPdf(m);
                      const rowLevels = levelsForModel(m);
                      const canAdjustThinking =
                        Boolean(onThinking) && !(rowLevels.length <= 1 && rowLevels[0] === "off");
                      return (
                        <div
                          key={key}
                          data-row
                          onMouseEnter={(e) =>
                            handleRowHover(m, e.currentTarget, canAdjustThinking, e)
                          }
                          className={cn(
                            "flex items-center gap-1 rounded-lg transition",
                            active || pointed ? "bg-raised" : "hover:bg-raised/60",
                            prioritizeVision && !isVision && !isPdf && "opacity-60",
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              onPick(m);
                              close();
                            }}
                            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                          >
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-1.5">
                                <span className="truncate text-[12.5px] text-fg">
                                  {m.name ?? m.id}
                                </span>
                                {isVision && (
                                  <span
                                    title={isZh ? "支持图片/视觉输入" : "Supports vision input"}
                                    className="shrink-0 rounded border border-accent/25 bg-accent/12 px-1 py-px text-[9.5px] font-medium leading-tight text-accent"
                                  >
                                    {isZh ? "视觉" : "Vision"}
                                  </span>
                                )}
                                {isPdf && (
                                  <span
                                    title={isZh ? "支持原生 PDF 输入" : "Supports native PDF input"}
                                    className="shrink-0 rounded border border-warning/25 bg-warning/12 px-1 py-px text-[9.5px] font-medium leading-tight text-warning"
                                  >
                                    PDF
                                  </span>
                                )}
                              </span>
                              <span className="block truncate font-mono text-[10.5px] text-fg-subtle">
                                {m.id}
                                {m.contextWindow
                                  ? " · " + (m.contextWindow / 1000).toFixed(0) + "k ctx"
                                  : ""}
                              </span>
                            </span>
                          </button>
                          {canAdjustThinking && (
                            <button
                              type="button"
                              aria-label={t("model.effortMenu")}
                              aria-expanded={pointed}
                              onClick={(e) => {
                                const row = e.currentTarget.closest(
                                  "[data-row]",
                                ) as HTMLElement | null;
                                if (pointed && effort?.pinned) setEffort(null);
                                else showEffort(m, row, true);
                              }}
                              className={cn(
                                "flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] transition",
                                pointed
                                  ? "bg-active/80 text-fg"
                                  : "text-fg-subtle hover:bg-raised hover:text-fg",
                              )}
                            >
                              {thinkingLabel(currentThinking, isZh)}
                              <ChevronRight
                                size={12}
                                className={cn(
                                  "transition-transform duration-150",
                                  pointed && "translate-x-0.5 text-accent",
                                )}
                              />
                            </button>
                          )}
                          {onThinking && !canAdjustThinking && (
                            <span className="mr-1 shrink-0 rounded px-1.5 py-0.5 text-[10px] text-fg-faint">
                              {isZh ? "无思考" : "No think"}
                            </span>
                          )}
                          {active && <Check size={13} className="mr-2 shrink-0 text-success" />}
                        </div>
                      );
                    })}
                </div>
              );
            })}
            {models.length === 0 && (
              <div className="px-3 py-6 text-center text-[12.5px] text-fg-subtle">
                {emptyMessage ?? "No models available"}
              </div>
            )}
          </div>

          {/* Effort slider for the pointed-at row: "this model, at this effort".
              The outer wrapper uses padding (pl-2/pr-2) instead of margin so the
              8px visual gap acts as an unbroken hover bridge from the list. */}
          {effort && onThinking && levelsForModel(effort.model).length > 0 && (
            <div
              data-effort-bridge=""
              style={{ top: effort.top }}
              onMouseEnter={cancelAllTimers}
              className={cn(
                "absolute z-10",
                effort.side === "right" && "left-full pl-2",
                effort.side === "left" && "right-full pr-2",
                effort.side === "inside" && "right-1",
              )}
            >
              <div
                ref={effortCardRef}
                data-glass-glare=""
                className="panel-pop glass-popover w-[296px] overflow-hidden rounded-2xl border"
              >
                <EffortSlider
                  levels={levelsForModel(effort.model)}
                  current={currentThinking}
                  onDragChange={(isDragging) => {
                    draggingEffortRef.current = isDragging;
                    if (isDragging) cancelAllTimers();
                  }}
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
            </div>
          )}
        </div>
      )}
    </div>
  );
}
