"use client";

import { useEffect, useRef, useState } from "react";
import { cn, formatCost, formatTokens, tokenBreakdown, type TokenUsageLike } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

type ContextUsage = {
  percent?: number | null;
  tokens?: number | null;
  contextWindow?: number | null;
} | null;

/** Full grouped digits for the readout: 114,899,552 — the strip is a ledger. */
function exact(n?: number | null): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-[2px]">
      <span className="text-fg-subtle">{label}</span>
      <span className="font-mono tabular-nums text-fg-secondary">{value}</span>
    </div>
  );
}

/**
 * Context-window meter: a ring that fills as the window fills, so "how close
 * am I to a compaction" reads at a glance instead of needing the number
 * parsed. Past 80% the arc turns warning-coloured.
 */
function ContextRing({ percent, hot }: { percent: number; hot: boolean }) {
  const r = 5;
  const circumference = 2 * Math.PI * r;
  const filled = Math.max(0, Math.min(100, percent)) / 100;
  return (
    <svg viewBox="0 0 14 14" className="h-3.5 w-3.5 -rotate-90" aria-hidden="true">
      <circle cx="7" cy="7" r={r} fill="none" strokeWidth={1.75} className="stroke-line-strong" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - filled)}
        className={cn(
          "motion-safe:transition-[stroke-dashoffset] motion-safe:duration-500",
          hot ? "stroke-warning" : "stroke-fg-muted",
        )}
      />
    </svg>
  );
}

/**
 * Popover body: context window first (the number that decides when to
 * compact), then the session counters, then the token ledger.
 */
export function UsagePanel({
  tokens,
  cost,
  ctx,
  messages,
  toolCalls,
}: {
  tokens?: TokenUsageLike | null;
  cost?: number | null;
  ctx?: ContextUsage;
  messages?: number | null;
  toolCalls?: number | null;
}) {
  const { t } = useI18n();
  const b = tokenBreakdown(tokens);
  const percent = ctx?.percent ?? null;
  const hot = (percent ?? 0) > 80;
  const hasContext = percent != null || ctx?.tokens != null;

  if (!b && !hasContext && cost == null) {
    return <div className="w-64 px-1 py-0.5 text-[11px] text-fg-subtle">{t("usage.empty")}</div>;
  }

  return (
    <div className="w-64 text-[11px]">
      {hasContext && (
        <>
          <div className="flex items-baseline justify-between gap-4">
            <span className="text-fg-subtle">
              {t("usage.contextUsed")}
              {percent != null && (
                <span className={cn("ml-1.5 font-mono tabular-nums text-fg", hot && "text-warning-soft")}>
                  {Math.round(percent)}%
                </span>
              )}
            </span>
            <span className="font-mono tabular-nums text-fg-secondary">
              {formatTokens(ctx?.tokens)} / {formatTokens(ctx?.contextWindow)}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-raised">
            <div
              className={cn(
                "h-full rounded-full motion-safe:transition-[width] motion-safe:duration-500",
                hot ? "bg-warning" : "bg-fg-muted",
              )}
              style={{ width: `${Math.max(0, Math.min(100, percent ?? 0))}%` }}
            />
          </div>
        </>
      )}

      {(messages != null || toolCalls != null) && (
        <>
          <div className="my-2 h-px bg-line/70" />
          <div className="pb-1 text-[10px] font-medium uppercase tracking-wider text-fg-faint">
            {t("usage.sessionStats")}
          </div>
          {messages != null && <Row label={t("usage.messages")} value={exact(messages)} />}
          {toolCalls != null && <Row label={t("usage.toolCalls")} value={exact(toolCalls)} />}
        </>
      )}

      {b && (
        <>
          <div className="my-2 h-px bg-line/70" />
          <div className="pb-1 text-[10px] font-medium uppercase tracking-wider text-fg-faint">
            {t("usage.tokenUsage")}
          </div>
          {cost != null && <Row label={t("usage.cost")} value={formatCost(cost)} />}
          {b.hitRate != null && (
            <Row label={t("usage.cacheHit")} value={`${(b.hitRate * 100).toFixed(1)}%`} />
          )}
          <Row label={t("usage.uncachedInput")} value={`${exact(b.uncached)} tok`} />
          {b.cached > 0 && <Row label={t("usage.cacheRead")} value={`${exact(b.cached)} tok`} />}
          {b.cacheWrite > 0 && <Row label={t("usage.cacheWrite")} value={`${exact(b.cacheWrite)} tok`} />}
          <Row label={t("usage.output")} value={`${exact(b.output)} tok`} />
          <div className="my-1.5 h-px bg-line/70" />
          <div className="flex items-baseline justify-between gap-4 py-[2px]">
            <span className="text-fg-secondary">{t("usage.total")}</span>
            <span className="font-mono tabular-nums text-fg">{`${exact(b.total)} tok`}</span>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * One-line usage ledger under the composer, in the shape agent CLIs use:
 * counters separated by hairlines, context last as a ring. Hovering,
 * focusing or tapping it opens the breakdown above the input. Tap-opened
 * popovers are dismissed by a pointerdown outside, because iOS Safari never
 * focuses a tapped button (so `onBlur` alone left the panel stranded open).
 */
export function UsageStrip({
  tokens,
  cost,
  ctx,
  messages,
  toolCalls,
  className,
}: {
  tokens?: TokenUsageLike | null;
  cost?: number | null;
  ctx?: ContextUsage;
  messages?: number | null;
  toolCalls?: number | null;
  className?: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const b = tokenBreakdown(tokens);
  const percent = ctx?.percent ?? null;
  const hot = (percent ?? 0) > 80;

  const items: string[] = [];
  if (messages != null) items.push(`${exact(messages)} ${t("usage.messagesUnit")}`);
  if (toolCalls != null) items.push(`${exact(toolCalls)} ${t("usage.toolCallsUnit")}`);
  if (b) {
    items.push(`${exact(b.total)} tok`);
    items.push(`${exact(b.output)} tok`);
  }
  if (cost != null) items.push(formatCost(cost));
  if (b?.hitRate != null) items.push(`${t("usage.cacheHit")} ${(b.hitRate * 100).toFixed(0)}%`);

  return (
    <div
      ref={ref}
      className={cn("relative shrink-0", className)}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={t("usage.details")}
        aria-expanded={open}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
        className={cn(
          "flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-0.5 rounded-lg px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-fg-faint transition",
          "hover:bg-raised/70 hover:text-fg-muted focus:outline-none focus-visible:ring-1 focus-visible:ring-line-focus",
          open && "bg-raised/70 text-fg-muted",
        )}
      >
        {items.map((item, i) => (
          // Index-prefixed: two counters can print the same text ("0 tok" for
          // total and output on a fresh session), and a value-only key makes
          // React log a duplicate-key error.
          <span key={`${i}:${item}`} className="flex items-center gap-2 whitespace-nowrap">
            {i > 0 && <span aria-hidden="true" className="text-line-strong">|</span>}
            {item}
          </span>
        ))}
        {percent != null && (
          <span className={cn("flex items-center gap-1 whitespace-nowrap text-fg-muted", hot && "text-warning-soft")}>
            {items.length > 0 && <span aria-hidden="true" className="text-line-strong">|</span>}
            <ContextRing percent={percent} hot={hot} />
            {Math.round(percent)}%
          </span>
        )}
      </button>
      {open && (
        // Padding on the wrapper bridges the gap to the strip so the pointer
        // can travel into the panel without a mouseleave flicker.
        <div className="absolute bottom-full right-0 z-50 pb-1.5">
          <div className="rounded-xl border border-line-strong/70 bg-panel p-3 shadow-2xl">
            <UsagePanel
              tokens={tokens}
              cost={cost}
              ctx={ctx}
              messages={messages}
              toolCalls={toolCalls}
            />
          </div>
        </div>
      )}
    </div>
  );
}
