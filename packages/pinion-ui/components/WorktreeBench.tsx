"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, GitBranch, GitMerge, Loader2, Plus, Trash2, TriangleAlert } from "lucide-react";
import { pinion } from "@/lib/client";
import { useWorktreeDiff, useWorktreeList, useWorktreeScore } from "@/hooks/useWorktrees";
import { baseName, cn } from "@/lib/utils";
import { isEdaDrawingPath } from "@/lib/eda/eprj3";
import {
  WORKTREE_METRICS,
  normalizeWorktreeMerge,
  type WorktreeMergeResult,
} from "@/lib/eda/worktree";
import { EdaSemanticDiff } from "./EdaSemanticDiff";
import { useI18n } from "./I18nProvider";

/**
 * Worktree 选优台 (M2-B).
 *
 * Candidates live in an isolated root outside the project; the daemon creates,
 * lists, scores, merges and removes them. This panel only asks: it shows the
 * quantified score card of the selected candidate against the main branch, the
 * changed files (click one to compare the drawings) and the merge result.
 */

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

export function WorktreeBench({
  projectDir,
  refreshToken,
  onWiden,
  onChanged,
}: {
  projectDir: string;
  /** Bumped by the rail header's refresh button. */
  refreshToken: number;
  /** Reports whether the rail should widen for a drawing comparison. */
  onWiden: (widen: boolean) => void;
  /** Fired after a merge or a removal so the outer rails refresh. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const { list, loading, error, reload: reloadList } = useWorktreeList(projectDir);
  const [selected, setSelected] = useState("");
  const [pendingName, setPendingName] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState<null | "create" | "remove" | "merge">(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [previewRelPath, setPreviewRelPath] = useState("");

  const score = useWorktreeScore(projectDir, selected || null);
  const diff = useWorktreeDiff(projectDir, selected || null, {
    baseRef: list.baseBranch ?? "",
    relPath: previewRelPath || undefined,
  });
  const { reload: reloadScore } = score;
  const { reload: reloadDiff } = diff;

  // Keep the selection valid; a just-created candidate wins once it shows up.
  useEffect(() => {
    const candidates = list.worktrees;
    if (pendingName && candidates.some((item) => item.name === pendingName)) {
      setSelected(pendingName);
      setPendingName(null);
      return;
    }
    if (candidates.length === 0) {
      if (selected) setSelected("");
      return;
    }
    if (!candidates.some((item) => item.name === selected)) setSelected(candidates[0]!.name);
  }, [list.worktrees, selected, pendingName]);

  useEffect(() => {
    setPreviewRelPath("");
    setConfirmMerge(false);
    setConflicts([]);
  }, [selected]);

  useEffect(() => {
    if (refreshToken === 0) return;
    reloadList();
    reloadScore();
    reloadDiff();
  }, [refreshToken, reloadList, reloadScore, reloadDiff]);

  const drawingSelected = Boolean(previewRelPath) && isEdaDrawingPath(previewRelPath);
  useEffect(() => {
    onWiden(drawingSelected);
  }, [drawingSelected, onWiden]);

  const loadFile = useCallback(
    (relPath: string, ref: string) =>
      pinion.eda.worktrees.file(projectDir, selected, relPath, ref || undefined),
    [projectDir, selected],
  );

  const create = useCallback(async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    setBusy("create");
    setActionError(null);
    setNotice(null);
    setWarning(null);
    setConflicts([]);
    try {
      const created = await pinion.eda.worktrees.create(projectDir, trimmed);
      const createdName = created.worktree?.name ?? trimmed;
      setName("");
      setPendingName(createdName);
      setNotice(t("eda.wt.createDone", { name: createdName }));
      reloadList();
    } catch (err) {
      setActionError(t("eda.wt.createFailed", { message: errorText(err) }));
    } finally {
      setBusy(null);
    }
  }, [name, projectDir, reloadList, t]);

  const remove = useCallback(async () => {
    if (!selected) return;
    setBusy("remove");
    setActionError(null);
    setNotice(null);
    setWarning(null);
    setConflicts([]);
    try {
      await pinion.eda.worktrees.remove(projectDir, selected);
      setNotice(t("eda.wt.removeDone", { name: selected }));
      setSelected("");
      reloadList();
      onChanged?.();
    } catch (err) {
      setActionError(t("eda.wt.removeFailed", { message: errorText(err) }));
    } finally {
      setBusy(null);
    }
  }, [selected, projectDir, reloadList, onChanged, t]);

  const merge = useCallback(async () => {
    if (!selected) return;
    setBusy("merge");
    setActionError(null);
    setNotice(null);
    setWarning(null);
    setConflicts([]);
    try {
      const raw = await pinion.eda.worktrees.merge(projectDir, selected);
      const result: WorktreeMergeResult = normalizeWorktreeMerge(raw);
      if (!result.merged) {
        setConflicts(result.conflicts);
        setActionError(result.message ?? t("eda.wt.mergeConflict"));
        return;
      }
      setNotice(
        result.alreadyUpToDate
          ? t("eda.wt.mergeUpToDate", { name: result.name })
          : t("eda.wt.mergeDone", { name: result.name, hash: result.shortHash ?? "" }),
      );
      if (result.syncWarning) setWarning(t("eda.wt.syncWarning", { message: result.syncWarning }));
      setConfirmMerge(false);
      reloadList();
      reloadScore();
      reloadDiff();
      onChanged?.();
    } catch (err) {
      setActionError(t("eda.wt.mergeFailed", { message: errorText(err) }));
    } finally {
      setBusy(null);
    }
  }, [selected, projectDir, reloadList, reloadScore, reloadDiff, onChanged, t]);

  const status = (notice || warning || actionError) && (
    <div className="flex shrink-0 flex-col gap-0.5 border-b border-line/60 px-2 py-1 text-[11px]">
      {actionError && (
        <span className="flex items-start gap-1 text-danger-soft">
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
        <span className="flex items-start gap-1 text-success">
          <Check size={11} className="mt-0.5 shrink-0" />
          <span className="min-w-0">{notice}</span>
        </span>
      )}
      {conflicts.length > 0 && (
        <ul className="pl-4 font-mono text-[10.5px] text-fg-muted">
          {conflicts.map((file) => (
            <li key={file} className="truncate">
              {file}
            </li>
          ))}
        </ul>
      )}
    </div>
  );

  const createRow = (
    <div className="flex shrink-0 items-center gap-1 border-b border-line/70 px-2 py-1.5">
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && busy === null) void create();
        }}
        placeholder={t("eda.wt.namePlaceholder")}
        aria-label={t("eda.wt.namePlaceholder")}
        data-action="wt-create-input"
        className="min-w-0 flex-1 rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
      />
      <button
        type="button"
        data-action="wt-create"
        onClick={() => void create()}
        disabled={busy !== null || !name.trim()}
        className="flex shrink-0 items-center gap-1 rounded-md border border-line px-1.5 py-1 text-[10.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
      >
        {busy === "create" ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />}
        {t("eda.wt.create")}
      </button>
    </div>
  );

  if (loading && list.worktrees.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="worktree-bench">
        {createRow}
        <div className="flex flex-1 items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
          <Loader2 size={14} className="animate-spin" /> {t("git.loading")}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="worktree-bench">
        {createRow}
        {status}
        <div className="px-4 py-10 text-center">
          <p className="text-[12px] text-danger-soft">{error}</p>
          <button
            type="button"
            onClick={reloadList}
            className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
          >
            {t("action.retry")}
          </button>
        </div>
      </div>
    );
  }

  if (!list.isGit) {
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="worktree-bench">
        {createRow}
        <div className="px-4 py-10 text-center">
          <GitBranch size={20} className="mx-auto mb-3 text-fg-faint" />
          <p className="text-[12px] text-fg-secondary">{t("eda.wt.notGit")}</p>
        </div>
      </div>
    );
  }

  const metricText = (value: number | null | undefined): string =>
    value === null || value === undefined ? t("eda.wt.unknown") : String(value);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="worktree-bench">
      {createRow}
      {status}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <div className="min-h-0 max-h-[40%] overflow-y-auto border-line/60 md:max-h-none md:w-[240px] md:shrink-0 md:border-r">
          {list.worktrees.length === 0 ? (
            <div className="px-3 py-8 text-center">
              <p className="text-[12px] text-fg-secondary">{t("eda.wt.empty")}</p>
              <p className="mt-1 text-[11px] text-fg-faint">{t("eda.wt.emptyDesc")}</p>
            </div>
          ) : (
            list.worktrees.map((item) => (
              <button
                key={item.name}
                type="button"
                data-worktree={item.name}
                onClick={() => setSelected(item.name)}
                title={item.path}
                className={cn(
                  "flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11.5px] transition",
                  selected === item.name
                    ? "bg-active text-fg"
                    : "text-fg-secondary hover:bg-raised/60 hover:text-fg",
                )}
              >
                <GitBranch size={11} className="shrink-0 text-fg-subtle" />
                <span className="min-w-0 flex-1 truncate">{item.name}</span>
                <span className="shrink-0 font-mono text-[10px] text-fg-faint">
                  {item.shortHash ?? "—"}
                </span>
                {item.dirty && (
                  <span
                    title={t("eda.wt.dirty")}
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                  />
                )}
              </button>
            ))
          )}

          {selected && (
            <div className="border-t border-line/60">
              <div className="flex flex-wrap items-center gap-1.5 px-2 py-1.5">
                <button
                  type="button"
                  data-action="wt-merge-toggle"
                  onClick={() => setConfirmMerge((v) => !v)}
                  disabled={busy !== null}
                  aria-pressed={confirmMerge}
                  className={cn(
                    "flex items-center gap-1 rounded-lg border border-line px-1.5 py-0.5 text-[10.5px] transition",
                    confirmMerge
                      ? "bg-active text-fg"
                      : "text-fg-muted hover:bg-raised hover:text-fg",
                  )}
                >
                  <GitMerge size={11} />
                  {t("eda.wt.merge")}
                </button>
                <button
                  type="button"
                  data-action="wt-remove"
                  onClick={() => void remove()}
                  disabled={busy !== null}
                  className="flex items-center gap-1 rounded-lg border border-line px-1.5 py-0.5 text-[10.5px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busy === "remove" ? (
                    <Loader2 size={11} className="animate-spin" />
                  ) : (
                    <Trash2 size={11} />
                  )}
                  {t("eda.wt.remove")}
                </button>
              </div>

              {confirmMerge && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-line/60 bg-raised/30 px-2 py-1.5 text-[11px]">
                  <span className="min-w-0 flex-1">
                    {t("eda.wt.mergeConfirm", {
                      name: selected,
                      branch: list.baseBranch ?? "main",
                    })}
                  </span>
                  <button
                    type="button"
                    data-action="wt-merge-confirm"
                    onClick={() => void merge()}
                    disabled={busy !== null}
                    className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
                  >
                    {busy === "merge" ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : (
                      <Check size={11} />
                    )}
                    {t("eda.wt.merge")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmMerge(false)}
                    className="shrink-0 rounded-md px-1.5 py-1 text-[11px] text-fg-subtle transition hover:bg-raised hover:text-fg"
                  >
                    {t("action.cancel")}
                  </button>
                </div>
              )}

              <div className="border-t border-line/60 px-2 py-1.5" data-testid="wt-score">
                <div className="flex items-center gap-1.5 text-[10.5px] font-semibold text-fg-muted">
                  <span>{t("eda.wt.score")}</span>
                  <span className="min-w-0 truncate font-mono text-[10px] font-normal text-fg-faint">
                    {score.score.branch ?? "—"} → {score.score.baseBranch || "—"}
                  </span>
                  {score.loading && <Loader2 size={11} className="animate-spin" />}
                </div>

                {score.error ? (
                  <p className="mt-1 text-[11px] text-danger-soft">{score.error}</p>
                ) : (
                  <>
                    <div className="mt-1 grid grid-cols-[1fr_auto_auto_auto] gap-x-2 gap-y-0.5 text-[11px]">
                      <span />
                      <span className="text-right text-[10px] text-fg-faint">
                        {t("eda.wt.candidate")}
                      </span>
                      <span className="text-right text-[10px] text-fg-faint">
                        {t("eda.wt.base")}
                      </span>
                      <span className="text-right text-[10px] text-fg-faint">
                        {t("eda.wt.delta")}
                      </span>
                      {WORKTREE_METRICS.map((metric) => {
                        const candidate = score.score.worktree[metric.key];
                        const base = score.score.base[metric.key];
                        const delta = score.score.delta[metric.key] ?? null;
                        return (
                          <div key={metric.key} className="contents" data-metric={metric.key}>
                            <span className="text-fg-secondary">{t(metric.labelKey)}</span>
                            <span className="text-right font-mono">{metricText(candidate)}</span>
                            <span className="text-right font-mono text-fg-muted">
                              {metricText(base)}
                            </span>
                            <span
                              className={cn(
                                "text-right font-mono",
                                delta === null
                                  ? "text-fg-faint"
                                  : delta > 0
                                    ? "text-success"
                                    : delta < 0
                                      ? "text-warning"
                                      : "text-fg-faint",
                              )}
                            >
                              {delta === null ? "—" : signed(delta)}
                            </span>
                          </div>
                        );
                      })}
                    </div>

                    {!score.score.drc.available && (
                      <p className="mt-1.5 flex items-start gap-1 text-[10.5px] text-fg-faint">
                        <TriangleAlert size={11} className="mt-0.5 shrink-0" />
                        <span>
                          {t("eda.wt.drcUnavailable")}
                          {score.score.drc.reason ? ` · ${score.score.drc.reason}` : ""}
                        </span>
                      </p>
                    )}

                    <div className="mt-1.5 flex flex-wrap items-center gap-x-2 font-mono text-[10.5px]">
                      <span className="text-success">{`+${score.score.diff.added}`}</span>
                      <span className="text-danger-soft">{`-${score.score.diff.removed}`}</span>
                      <span className="text-warning">{`~${score.score.diff.moved}`}</span>
                      <span className="text-accent">{`Δ${score.score.diff.modified}`}</span>
                      <span className="font-sans text-fg-faint">
                        {t("eda.wt.changedFiles", {
                          count: score.score.diff.changedFiles.length,
                        })}
                      </span>
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1 flex-col">
          {selected && score.score.diff.changedFiles.length > 0 && (
            <div className="max-h-[30%] shrink-0 overflow-y-auto border-b border-line/60">
              {score.score.diff.changedFiles.map((file) => (
                <button
                  key={file.relPath}
                  type="button"
                  data-path={file.relPath}
                  onClick={() => setPreviewRelPath(file.relPath)}
                  title={file.relPath}
                  className={cn(
                    "flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11.5px] transition",
                    previewRelPath === file.relPath
                      ? "bg-active text-fg"
                      : "text-fg-secondary hover:bg-raised/60 hover:text-fg",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{baseName(file.relPath)}</span>
                  {file.semanticSummary && (
                    <span className="shrink-0 font-mono text-[10px]">
                      <span className="text-success">{`+${file.semanticSummary.added}`}</span>{" "}
                      <span className="text-danger-soft">
                        {`-${file.semanticSummary.removed}`}
                      </span>{" "}
                      <span className="text-warning">{`~${file.semanticSummary.moved}`}</span>
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

          {diff.loading && !diff.diff.selectedFileDiff ? (
            <div className="flex flex-1 items-center justify-center gap-2 py-10 text-[12px] text-fg-subtle">
              <Loader2 size={14} className="animate-spin" /> {t("git.loading")}
            </div>
          ) : diff.error ? (
            <p className="px-4 py-10 text-center text-[12px] text-danger-soft">{diff.error}</p>
          ) : diff.diff.selectedFileDiff ? (
            <EdaSemanticDiff
              projectDir={projectDir}
              fileDiff={diff.diff.selectedFileDiff}
              baseRef={list.baseBranch ?? "HEAD"}
              headRef=""
              loadFile={loadFile}
            />
          ) : (
            <p className="px-3 py-10 text-center text-[11.5px] text-fg-faint">
              {selected ? t("eda.wt.pickFile") : t("eda.wt.empty")}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
