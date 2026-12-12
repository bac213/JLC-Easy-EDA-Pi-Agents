"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowLeft, Check, GitMerge, Loader2, Trash2, TriangleAlert } from "lucide-react";
import { pinion } from "@/lib/client";
import { useMergeComparison, useMergeFileDiff } from "@/hooks/useMergeSession";
import type { MessageKey } from "@/lib/i18n";
import { baseName, cn } from "@/lib/utils";
import { normalizeEprj3File, type Eprj3FilePayload } from "@/lib/eda/eprj3";
import {
  MERGE_FILE_STATUS_LABEL_KEY,
  MERGE_SESSION_STATUS_LABEL_KEY,
  isMergeSelectable,
  mergeChoicePlan,
  mergeIncomingPaths,
  normalizeMergeApply,
  type MergeApplyResult,
  type MergeChoice,
  type MergeFileEntry,
  type MergeFileStatus,
  type MergeGate,
  type MergeSession,
  type MergeSide,
} from "@/lib/eda/merge";
import { EdaSemanticDiff } from "./EdaSemanticDiff";
import { useI18n } from "./I18nProvider";

/**
 * 文件级合并工作台 (M2-B).
 *
 * The daemon imported the incoming project into an isolated folder; this panel
 * only asks: it lists the four states of every file, lets the user keep the
 * local side or take the incoming one per file, previews the two drawings side
 * by side, and then applies the merge (one revertible Git commit).
 */

const LOCAL_REF = "local";
const INCOMING_REF = "incoming";

const STATUS_TONE: Record<MergeFileStatus, string> = {
  changed: "bg-warning/15 text-warning",
  "only-incoming": "bg-accent/15 text-accent",
  "only-local": "bg-raised text-fg-muted",
  identical: "bg-success/15 text-success",
};

const GATE_LABEL_KEY: Record<MergeGate, MessageKey> = {
  "format-validate": "eda.merge.gate.format-validate",
  structural: "eda.merge.gate.structural",
};

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function shortHash(hash: string | null): string {
  return hash ? hash.slice(0, 7) : "—";
}

export function EdaMergeWorkbench({
  session,
  onClose,
  onChanged,
}: {
  session: MergeSession;
  onClose: () => void;
  /** Fired after an apply or an abort so the session list refreshes. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const { comparison, loading, error, reload } = useMergeComparison(session.id);
  const [selected, setSelected] = useState("");
  const [picked, setPicked] = useState<Record<string, MergeChoice>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<null | "apply" | "abort">(null);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [result, setResult] = useState<MergeApplyResult | null>(null);

  const diff = useMergeFileDiff(session.id, selected || null);

  // A file that vanished from the comparison must not stay selected.
  useEffect(() => {
    if (!selected) return;
    if (comparison.files.some((file) => file.relPath === selected)) return;
    setSelected("");
  }, [comparison.files, selected]);

  const plan = useMemo(
    () => mergeChoicePlan(comparison.files, picked),
    [comparison.files, picked],
  );
  const incoming = useMemo(
    () => mergeIncomingPaths(comparison.files, picked),
    [comparison.files, picked],
  );

  const loadFile = useCallback(
    async (relPath: string, ref: string): Promise<Eprj3FilePayload> => {
      const side: MergeSide = ref === INCOMING_REF ? "incoming" : "local";
      return normalizeEprj3File(await pinion.eda.merge.file(session.id, relPath, side));
    },
    [session.id],
  );

  const apply = useCallback(async () => {
    setBusy("apply");
    setActionError(null);
    setNotice(null);
    setWarning(null);
    try {
      const trimmed = message.trim();
      const raw = await pinion.eda.merge.apply({
        sessionId: session.id,
        choices: plan,
        ...(trimmed ? { message: trimmed } : {}),
      });
      const applied = normalizeMergeApply(raw);
      setResult(applied);
      setConfirm(false);
      setNotice(
        t("eda.merge.applyDone", {
          count: applied.applied.length,
          hash: shortHash(applied.commitHash),
        }),
      );
      if (applied.syncWarning) {
        setWarning(t("eda.merge.syncWarning", { message: applied.syncWarning }));
      }
      reload();
      onChanged?.();
    } catch (err) {
      setActionError(t("eda.merge.applyFailed", { message: errorText(err) }));
      reload();
    } finally {
      setBusy(null);
    }
  }, [session.id, plan, message, reload, onChanged, t]);

  const abort = useCallback(async () => {
    setBusy("abort");
    setActionError(null);
    setNotice(null);
    setWarning(null);
    try {
      await pinion.eda.merge.abort(session.id);
      setNotice(t("eda.merge.abortDone"));
      onChanged?.();
      onClose();
    } catch (err) {
      setActionError(t("eda.merge.abortFailed", { message: errorText(err) }));
    } finally {
      setBusy(null);
    }
  }, [session.id, onChanged, onClose, t]);

  const finished = session.status === "merged" || session.status === "aborted";

  const banners = (
    <div className="flex shrink-0 flex-col gap-0.5 border-b border-line/60 px-3 py-1.5 text-[11px]">
      {actionError && (
        <span className="flex items-start gap-1 text-danger-soft" data-testid="merge-error">
          <TriangleAlert size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{actionError}</span>
        </span>
      )}
      {warning && (
        <span className="flex items-start gap-1 text-warning-soft">
          <TriangleAlert size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{warning}</span>
        </span>
      )}
      {notice && (
        <span className="flex items-start gap-1 text-success" data-testid="merge-notice">
          <Check size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{notice}</span>
        </span>
      )}
      {!actionError && session.lastError && (
        <span className="flex items-start gap-1 text-danger-soft">
          <TriangleAlert size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{t("eda.merge.lastError", { message: session.lastError })}</span>
        </span>
      )}
    </div>
  );

  const header = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-line px-3 py-2">
      <button
        type="button"
        data-action="merge-back"
        onClick={onClose}
        className="flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-[11px] text-fg-muted transition hover:bg-raised hover:text-fg"
      >
        <ArrowLeft size={11} />
        {t("eda.merge.back")}
      </button>
      <GitMerge size={14} className="shrink-0 text-accent" />
      <span className="min-w-0 truncate text-[12.5px] font-semibold text-fg">{session.name}</span>
      {session.source && (
        <span className="max-w-[180px] truncate rounded bg-raised px-1.5 py-px font-mono text-[10px] text-fg-muted">
          {session.source}
        </span>
      )}
      <span className="rounded bg-accent/15 px-1.5 py-px text-[10px] text-accent">
        {t(MERGE_SESSION_STATUS_LABEL_KEY[session.status])}
      </span>
      <button
        type="button"
        data-action="merge-abort"
        onClick={() => void abort()}
        disabled={busy !== null || finished}
        className="ml-auto flex items-center gap-1 rounded-lg border border-line px-2 py-1 text-[11px] text-fg-muted transition hover:bg-raised hover:text-danger disabled:cursor-not-allowed disabled:opacity-45"
      >
        {busy === "abort" ? (
          <Loader2 size={11} className="animate-spin" />
        ) : (
          <Trash2 size={11} />
        )}
        {t("eda.merge.abort")}
      </button>
    </div>
  );

  const footer = (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-line px-3 py-2">
      <input
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        placeholder={t("eda.merge.messagePlaceholder")}
        aria-label={t("eda.merge.messagePlaceholder")}
        className="min-w-0 flex-1 rounded-lg border border-line bg-panel px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
      />
      {confirm ? (
        <>
          <span className="text-[11px] text-fg-secondary">
            {t("eda.merge.applyConfirm", { count: incoming.length })}
          </span>
          <button
            type="button"
            data-action="merge-apply-confirm"
            onClick={() => void apply()}
            disabled={busy !== null}
            className="flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
          >
            {busy === "apply" ? (
              <Loader2 size={11} className="animate-spin" />
            ) : (
              <Check size={11} />
            )}
            {t("eda.merge.apply")}
          </button>
          <button
            type="button"
            onClick={() => setConfirm(false)}
            className="rounded-lg px-2 py-1 text-[11px] text-fg-subtle transition hover:bg-raised hover:text-fg"
          >
            {t("action.cancel")}
          </button>
        </>
      ) : (
        <button
          type="button"
          data-action="merge-apply-toggle"
          onClick={() => setConfirm(true)}
          disabled={busy !== null || comparison.files.length === 0}
          className="flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
        >
          <GitMerge size={11} />
          {t("eda.merge.apply")}
        </button>
      )}
    </div>
  );

  const resultPanel = result && (
    <div
      className="shrink-0 border-t border-line/60 bg-success/10 px-3 py-2 text-[11px]"
      data-testid="merge-result"
    >
      <div className="flex flex-wrap items-center gap-2">
        {result.commitHash && (
          <span className="font-mono text-fg-secondary">
            {t("eda.merge.commit", { hash: shortHash(result.commitHash) })}
          </span>
        )}
        {result.gate && (
          <span className="rounded bg-raised px-1.5 py-px text-fg-muted">
            {t(GATE_LABEL_KEY[result.gate])}
          </span>
        )}
        {result.indexUpdated && (
          <span className="rounded bg-raised px-1.5 py-px text-fg-muted">
            {t("eda.merge.indexUpdated")}
          </span>
        )}
      </div>
      {result.gateNote && (
        <p className="mt-1 text-[10.5px] text-fg-faint">
          {t("eda.merge.gateNote", { note: result.gateNote })}
        </p>
      )}
    </div>
  );

  if (loading && comparison.files.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="merge-workbench">
        {header}
        {banners}
        <div className="flex flex-1 items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
          <Loader2 size={14} className="animate-spin" /> {t("git.loading")}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="merge-workbench">
        {header}
        {banners}
        <div className="px-4 py-10 text-center">
          <p className="text-[12px] text-danger-soft">{error}</p>
          <button
            type="button"
            onClick={reload}
            className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
          >
            {t("action.retry")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="merge-workbench">
      {header}
      {banners}

      <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
        <div className="min-h-0 max-h-[45%] overflow-y-auto border-line/60 lg:max-h-none lg:w-[340px] lg:shrink-0 lg:border-r">
          <div
            className="border-b border-line/60 px-2 py-1.5 text-[11px] text-fg-muted"
            data-testid="merge-counts"
          >
            {t("eda.merge.counts", {
              changed: comparison.counts.changed,
              onlyIncoming: comparison.counts.onlyIncoming,
              onlyLocal: comparison.counts.onlyLocal,
              identical: comparison.counts.identical,
            })}
          </div>
          {comparison.truncated && (
            <p className="px-2 py-1 text-[10.5px] text-fg-faint">
              {t("eda.merge.truncated", { count: comparison.files.length })}
            </p>
          )}
          {comparison.files.length === 0 ? (
            <p className="px-3 py-8 text-center text-[11.5px] text-fg-faint">
              {t("eda.merge.empty")}
            </p>
          ) : (
            comparison.files.map((file) => (
              <MergeFileRow
                key={file.relPath}
                file={file}
                selected={selected === file.relPath}
                choice={plan[file.relPath] ?? null}
                onSelect={() => setSelected(file.relPath)}
                onPick={(choice) =>
                  setPicked((prev) => ({ ...prev, [file.relPath]: choice }))
                }
              />
            ))
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {diff.loading && !diff.diff.fileDiff ? (
            <div className="flex flex-1 items-center justify-center gap-2 py-10 text-[12px] text-fg-subtle">
              <Loader2 size={14} className="animate-spin" /> {t("git.loading")}
            </div>
          ) : diff.error ? (
            <p className="px-4 py-10 text-center text-[12px] text-danger-soft">{diff.error}</p>
          ) : diff.diff.fileDiff ? (
            <EdaSemanticDiff
              projectDir={session.localDir}
              fileDiff={diff.diff.fileDiff}
              baseRef={LOCAL_REF}
              headRef={INCOMING_REF}
              loadFile={loadFile}
            />
          ) : (
            <p className="px-3 py-10 text-center text-[11.5px] text-fg-faint">
              {t("eda.merge.pickFile")}
            </p>
          )}
        </div>
      </div>

      {resultPanel}
      {footer}
    </div>
  );
}

function MergeFileRow({
  file,
  selected,
  choice,
  onSelect,
  onPick,
}: {
  file: MergeFileEntry;
  selected: boolean;
  choice: MergeChoice | null;
  onSelect: () => void;
  onPick: (choice: MergeChoice) => void;
}) {
  const { t } = useI18n();
  const selectable = isMergeSelectable(file.status);
  return (
    <div
      data-path={file.relPath}
      data-status={file.status}
      className={cn(
        "flex flex-col gap-1 border-b border-line/40 px-2 py-1.5 transition",
        selected ? "bg-active" : "hover:bg-raised/60",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        title={file.relPath}
        className="flex w-full items-center gap-1.5 text-left text-[11.5px]"
      >
        <span
          className={cn(
            "shrink-0 rounded px-1 py-px text-[9.5px] font-medium",
            STATUS_TONE[file.status],
          )}
        >
          {t(MERGE_FILE_STATUS_LABEL_KEY[file.status])}
        </span>
        <span className="min-w-0 flex-1 truncate text-fg-secondary">
          {baseName(file.relPath)}
        </span>
        {file.noiseOnly && (
          <span className="shrink-0 text-[9.5px] text-fg-faint">
            {t("eda.merge.noiseOnly")}
          </span>
        )}
        {file.semanticSummary && (
          <span className="shrink-0 font-mono text-[10px]">
            <span className="text-success">{"+" + file.semanticSummary.added}</span>{" "}
            <span className="text-danger-soft">{"-" + file.semanticSummary.removed}</span>{" "}
            <span className="text-warning">{"~" + file.semanticSummary.moved}</span>
          </span>
        )}
      </button>

      {selectable ? (
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-choice="local"
            aria-pressed={choice === "local"}
            onClick={() => onPick("local")}
            className={cn(
              "rounded-md border border-line px-1.5 py-0.5 text-[10.5px] transition",
              choice === "local"
                ? "bg-active text-fg"
                : "text-fg-muted hover:bg-raised hover:text-fg",
            )}
          >
            {t("eda.merge.choice.local")}
          </button>
          <button
            type="button"
            data-choice="incoming"
            aria-pressed={choice === "incoming"}
            onClick={() => onPick("incoming")}
            className={cn(
              "rounded-md border border-line px-1.5 py-0.5 text-[10.5px] transition",
              choice === "incoming"
                ? "bg-active text-fg"
                : "text-fg-muted hover:bg-raised hover:text-fg",
            )}
          >
            {t("eda.merge.choice.incoming")}
          </button>
        </div>
      ) : (
        file.status === "only-local" && (
          <p className="text-[10px] text-fg-faint">{t("eda.merge.choice.local")}</p>
        )
      )}
    </div>
  );
}
