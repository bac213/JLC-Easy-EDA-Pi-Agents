"use client";

import { Activity, ArrowRight, FolderGit2, Loader2, RefreshCw, ServerCog, X } from "lucide-react";
import { baseName, cn, timeAgo } from "@/lib/utils";
import type { ProcessLimits, RunningProcessInfo } from "@/lib/control/types";
import { AwaitingDot } from "./AttentionStrip";
import { useI18n } from "./I18nProvider";

/** Sentinel busy key for the session-less server process. */
export const SERVER_PROCESS_KEY = "__server__";

function idlePolicy(ms: number, neverLabel: string): string {
  if (!(ms > 0)) return neverLabel;
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  return `${Math.round(m / 60)}h`;
}

function ProcessRow({
  p,
  busy,
  onStop,
  onOpenSession,
}: {
  p: RunningProcessInfo;
  busy: boolean;
  onStop: (sessionId: string | null, force: boolean) => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const awaitingCount = p.pendingDialogs?.length ?? 0;
  return (
    <div
      className={cn(
        "rounded-xl border p-3 transition",
        awaitingCount > 0
          ? "border-attention/40 bg-attention-surface/45"
          : "border-line bg-app/60",
      )}
    >
      <div className="flex items-center gap-2">
        {p.kind === "server" ? (
          <ServerCog size={13} className="shrink-0 text-fg-subtle" />
        ) : (
          <FolderGit2 size={13} className="shrink-0 text-fg-subtle" />
        )}
        <span className="truncate text-[13px] font-medium text-fg">{p.name}</span>
        {p.kind === "server" && (
          <span className="rounded-full bg-raised px-1.5 py-0.5 text-[9.5px] uppercase tracking-wide text-fg-subtle">
            {t("proc.serverBadge")}
          </span>
        )}
        {awaitingCount > 0 ? (
          <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-attention/35 bg-attention/15 px-2 py-0.5 text-[9.5px] font-semibold text-attention">
            <AwaitingDot /> {t("ack.badge")}
          </span>
        ) : p.busy ? (
          <span className="flex shrink-0 items-center gap-1 rounded-full bg-warning/10 px-1.5 py-0.5 text-[9.5px] text-warning-soft">
            <Loader2 size={9} className="animate-spin" /> {t("proc.working")}
          </span>
        ) : (
          <span className="shrink-0 rounded-full bg-raised/80 px-1.5 py-0.5 text-[9.5px] text-fg-subtle">
            {t("proc.idle")}
          </span>
        )}
        <span className="ml-auto shrink-0 font-mono text-[10.5px] text-fg-subtle">
          pid {p.pid ?? "—"}
        </span>
      </div>

      {awaitingCount > 0 && p.pendingDialogs?.[0]?.title && (
        <p className="mt-1.5 truncate rounded-lg border border-attention/20 bg-panel/75 px-2.5 py-1 text-[11px] text-fg-secondary">
          {p.pendingDialogs[0].title}
        </p>
      )}

      <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-fg-subtle">
        <span className="shrink-0 font-mono text-fg-muted">{baseName(p.cwd)}</span>
        <span className="text-fg-faint">·</span>
        <span className="truncate font-mono">{p.cwd}</span>
      </div>

      <div className="mt-2.5 flex items-center gap-1.5">
        {awaitingCount > 0 && p.sessionId && onOpenSession && (
          <button
            type="button"
            onClick={() => onOpenSession(p.sessionId!)}
            className="btn-press inline-flex items-center gap-1 rounded-lg bg-attention px-2.5 py-1 text-[11.5px] font-semibold text-attention-fg transition hover:opacity-90"
          >
            {t("ack.go")}
            <ArrowRight size={11} />
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          onClick={() => onStop(p.sessionId, false)}
          className="rounded-lg border border-line-strong px-2.5 py-1 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          title={t("proc.stopTitle")}
        >
          {t("action.stop")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onStop(p.sessionId, true)}
          className="rounded-lg border border-danger/30 px-2.5 py-1 text-[11.5px] text-danger-soft transition hover:bg-danger/10 disabled:opacity-50"
          title={t("proc.killTitle")}
        >
          {t("action.kill")}
        </button>
        <span className="ml-auto text-[10.5px] text-fg-faint">
          {t("proc.lastActive")} {timeAgo(p.lastActivity)}
        </span>
      </div>
    </div>
  );
}

/**
 * Running pi subprocesses for the whole app: which project/session each one
 * serves, whether it is working, and per-process Stop (SIGTERM) / Kill
 * (SIGKILL). Pure/presentational — AppShell owns polling and the API calls.
 */
export function ProcessPanel({
  processes,
  limits,
  loading,
  busyKey,
  onStop,
  onOpenSession,
  onRefresh,
  onClose,
}: {
  processes: RunningProcessInfo[];
  limits: ProcessLimits;
  loading?: boolean;
  /** Key currently being stopped: a session id or SERVER_PROCESS_KEY. */
  busyKey?: string | null;
  onStop: (sessionId: string | null, force: boolean) => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      className="modal-scrim-in glass-scrim fixed inset-0 z-[60] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="modal-glass-in glass-modal flex max-h-[85vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-line px-5 py-3.5">
          <Activity size={14} className="text-fg-muted" />
          <h3 className="text-[14px] font-semibold text-fg">{t("proc.title")}</h3>
          <span className="rounded-full bg-raised px-2 py-0.5 font-mono text-[10.5px] text-fg-muted">
            {processes.length}
            {limits.maxProcesses > 0 ? ` / ${limits.maxProcesses}` : ""}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            title={t("action.refresh")}
            className="ml-auto rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg"
          >
            <RefreshCw size={13} className={cn(loading && "animate-spin")} />
          </button>
          <button
            type="button"
            onClick={onClose}
            title={t("action.close")}
            className="rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg"
          >
            <X size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-3">
          {processes.length === 0 ? (
            <p className="px-2 py-10 text-center text-[12.5px] text-fg-subtle">
              {t("proc.empty")}
            </p>
          ) : (
            <div className="space-y-2">
              {processes.map((p) => (
                <ProcessRow
                  key={p.sessionId ?? SERVER_PROCESS_KEY}
                  p={p}
                  busy={busyKey === (p.sessionId ?? SERVER_PROCESS_KEY)}
                  onStop={onStop}
                  onOpenSession={onOpenSession}
                />
              ))}
            </div>
          )}
        </div>

        <div className="border-t border-line px-5 py-2.5 text-[10.5px] text-fg-subtle">
          {t("proc.footerPrefix")} {idlePolicy(limits.idleTimeoutMs, t("proc.never"))}
          {t("proc.footerSuffix")}
        </div>
      </div>
    </div>
  );
}
