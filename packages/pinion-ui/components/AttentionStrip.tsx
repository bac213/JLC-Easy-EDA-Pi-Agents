"use client";

import { useEffect, useState } from "react";
import { ArrowRight, BellRing, ChevronDown, CornerDownRight, X } from "lucide-react";
import { formatWait, type AttentionAlert } from "@/lib/attention";
import type { MessageKey } from "@/lib/i18n";
import { cn, truncate } from "@/lib/utils";
import { useI18n } from "./I18nProvider";

const ROLE_KEYS: Record<string, MessageKey> = {
  orchestrator: "sidebar.roleOrchestrator",
  selection: "sidebar.roleSelection",
  script: "sidebar.roleScript",
  audit: "sidebar.roleAudit",
};

/** Amber beacon: a solid dot with an expanding ring. */
export function AwaitingDot({ className, label }: { className?: string; label?: string }) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      title={label}
      className={cn("relative inline-flex h-2 w-2 shrink-0", className)}
    >
      <span className="ack-ping absolute inset-0 rounded-full bg-attention" />
      <span className="relative inline-flex h-2 w-2 rounded-full bg-attention shadow-[0_0_8px_var(--pinion-attention)]" />
    </span>
  );
}

/** Ticks every `ms` so "waiting 3m" stays honest without a global clock. */
function useNow(ms: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const COLLAPSED_LIMIT = 3;

/**
 * The sidebar's ACK pop-up strip: one card per session that is blocked on a
 * decision. Cards slide in, glow once, and disappear by themselves as soon as
 * the request is answered (or are snoozed until the next request).
 */
export function AttentionStrip({
  alerts,
  onOpen,
  onDismiss,
  variant = "sidebar",
}: {
  alerts: AttentionAlert[];
  onOpen: (sessionId: string) => void;
  onDismiss: (key: string) => void;
  variant?: "sidebar" | "floating";
}) {
  const { t } = useI18n();
  const now = useNow(10_000);
  const [expanded, setExpanded] = useState(false);
  if (alerts.length === 0) return null;

  const shown = expanded ? alerts : alerts.slice(0, COLLAPSED_LIMIT);
  const hidden = alerts.length - shown.length;

  return (
    <section
      aria-live="polite"
      aria-label={t("ack.stripTitle")}
      className={cn(
        "ack-strip ack-border-glow glass-card relative overflow-hidden rounded-2xl border border-attention/40 bg-attention-surface/75 shadow-[0_14px_38px_-16px_var(--pinion-attention),0_4px_16px_-6px_var(--pinion-shadow-color)]",
        variant === "sidebar"
          ? "mx-3 mb-2.5"
          : "pointer-events-auto w-[min(340px,calc(100vw-2rem))]",
      )}
    >
      <header className="flex items-center gap-2 px-3 pb-1.5 pt-2.5">
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-attention/20 text-attention ring-1 ring-attention/30">
          <BellRing size={11.5} className="ack-bell" />
        </span>
        <span className="text-[11.5px] font-semibold tracking-tight text-attention">
          {t("ack.stripTitle")}
        </span>
        <span className="rounded-full bg-attention px-1.5 py-px font-mono text-[10px] font-bold tabular-nums text-attention-fg shadow-[0_0_10px_-2px_var(--pinion-attention)]">
          {alerts.length}
        </span>
      </header>

      <ul className="max-h-[44vh] space-y-1.5 overflow-y-auto px-1.5 pb-1.5">
        {shown.map((a, idx) => {
          const roleKey = a.role ? ROLE_KEYS[a.role] : undefined;
          return (
            <li
              key={a.key}
              className="ack-card"
              style={{ animationDelay: `${Math.min(idx, 4) * 55}ms` }}
            >
              <div
                role="button"
                tabIndex={0}
                data-glass-glare=""
                onClick={() => onOpen(a.sessionId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpen(a.sessionId);
                  }
                }}
                className="group/ack glass-subtle btn-press relative cursor-pointer overflow-hidden rounded-xl border border-attention/25 px-2.5 py-2 transition duration-200 hover:-translate-y-px hover:border-attention/55 hover:shadow-[0_6px_18px_-10px_var(--pinion-attention)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-attention/45"
              >
                <div className="flex items-center gap-1.5">
                  <AwaitingDot />
                  {roleKey && (
                    <span className="shrink-0 rounded-md border border-line-strong/70 bg-raised px-1 py-px text-[9.5px] font-semibold leading-tight text-fg-muted">
                      {t(roleKey)}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-fg">
                    {a.sessionName}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-fg-subtle">
                    {t("ack.waiting", { time: formatWait(now - a.since) })}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDismiss(a.key);
                    }}
                    title={t("ack.dismiss")}
                    aria-label={t("ack.dismiss")}
                    className="-mr-1 rounded-md p-0.5 text-fg-faint opacity-60 transition hover:bg-raised hover:text-fg group-hover/ack:opacity-100"
                  >
                    <X size={12} />
                  </button>
                </div>
                {a.parentName && (
                  <div className="mt-0.5 flex items-center gap-1 truncate pl-3.5 text-[10.5px] text-fg-faint">
                    <CornerDownRight size={10} className="shrink-0" />
                    <span className="truncate">{a.parentName}</span>
                  </div>
                )}
                <p className="mt-1 line-clamp-2 pl-3.5 text-[11.5px] leading-snug text-fg-secondary">
                  {truncate(a.title || t("ack.fallbackTitle"), 140)}
                </p>
                <div className="mt-1.5 flex items-center justify-between pl-3.5">
                  <span className="text-[10.5px] text-fg-subtle">
                    {a.count > 1 ? t("ack.moreQuestions", { count: a.count }) : ""}
                  </span>
                  <span className="inline-flex items-center gap-1 rounded-lg bg-attention px-2 py-0.5 text-[11px] font-semibold text-attention-fg shadow-[0_2px_10px_-3px_var(--pinion-attention)] transition group-hover/ack:gap-1.5">
                    {t("ack.go")}
                    <ArrowRight size={11} />
                  </span>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      {(hidden > 0 || expanded) && alerts.length > COLLAPSED_LIMIT && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center justify-center gap-1 border-t border-attention/15 py-1.5 text-[11px] font-medium text-attention/90 transition hover:bg-attention/10"
        >
          <ChevronDown size={12} className={cn("transition-transform", expanded && "rotate-180")} />
          {expanded ? "−" : `+${hidden}`}
        </button>
      )}
    </section>
  );
}
