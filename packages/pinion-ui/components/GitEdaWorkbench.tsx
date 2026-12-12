"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Check,
  GitBranch,
  GitCommitHorizontal,
  History,
  Loader2,
  Plus,
  TriangleAlert,
} from "lucide-react";
import { pinion } from "@/lib/client";
import { useEprj3Diff, useEprj3History } from "@/hooks/useEprj3";
import { baseName, cn, timeAgo } from "@/lib/utils";
import {
  edaFileTypeLabelKey,
  isEdaDrawingPath,
  type EdaFileType,
  type EdaGitFile,
} from "@/lib/eda/eprj3";
import { EdaSemanticDiff } from "./EdaSemanticDiff";
import { WorktreeBench } from "./WorktreeBench";
import { useI18n } from "./I18nProvider";

/**
 * EDA Git workbench for an `.eprj3` project (M2-A).
 *
 * Two tabs over the same project: the semantic diff of the working tree (or of
 * any commit) and the checkpoint timeline. Drawings open the offline viewer's
 * old/new/swipe comparison; documents fall back to a colored text diff.
 * "打检查点" posts `action: "checkpoint"` to `/api/eda/workspace`, which makes
 * the daemon archive the session digest and commit, then both tabs refresh.
 */

type Tab = "diff" | "log" | "worktree";

const TYPE_TONE: Record<EdaFileType, string> = {
  sch: "bg-info/15 text-info",
  pcb: "bg-success/15 text-success",
  panel: "bg-warning/15 text-warning-soft",
  eprj3: "bg-accent/15 text-accent",
  md: "bg-raised text-fg-muted",
  yaml: "bg-raised text-fg-muted",
  other: "bg-raised text-fg-faint",
};

function FileRow({
  file,
  active,
  onSelect,
}: {
  file: EdaGitFile;
  active: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const summary = file.semanticSummary;
  return (
    <button
      type="button"
      onClick={onSelect}
      data-path={file.relPath}
      data-file-type={file.fileType}
      data-noise-only={file.noiseOnly ? "true" : undefined}
      title={file.relPath}
      className={cn(
        "flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11.5px] transition",
        active ? "bg-active text-fg" : "text-fg-secondary hover:bg-raised/60 hover:text-fg",
        file.noiseOnly && !active && "opacity-60",
      )}
    >
      <span
        className={cn(
          "shrink-0 rounded px-1 py-px text-[9.5px] font-semibold",
          TYPE_TONE[file.fileType],
        )}
      >
        {t(edaFileTypeLabelKey(file.fileType))}
      </span>
      <span className="min-w-0 flex-1 truncate">{baseName(file.relPath)}</span>
      {file.noiseOnly ? (
        <span className="shrink-0 text-[9.5px] text-fg-faint">{t("eda.git.noiseOnly")}</span>
      ) : (
        summary && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-[10px]">
            <span className="text-success">{`+${summary.added}`}</span>{" "}
            <span className="text-danger-soft">{`-${summary.removed}`}</span>{" "}
            <span className="text-warning">{`~${summary.moved}`}</span>
            {summary.noiseFilteredCount > 0 && (
              <span
                title={t("eda.git.noiseFiltered", { count: summary.noiseFilteredCount })}
                className="font-sans text-[9.5px] text-fg-faint"
              >{`⌀${summary.noiseFilteredCount}`}</span>
            )}
          </span>
        )
      )}
    </button>
  );
}

export function GitEdaWorkbench({
  projectDir,
  refreshToken,
  onWiden,
}: {
  projectDir: string;
  /** Bumped by the rail header's refresh button. */
  refreshToken: number;
  /** Reports whether the rail should widen for a drawing diff. */
  onWiden: (widen: boolean) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>("diff");
  const [headRef, setHeadRef] = useState("");
  const [selectedRelPath, setSelectedRelPath] = useState("");
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<null | "checkpoint" | "git-init">(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const history = useEprj3History(projectDir);
  const diff = useEprj3Diff(projectDir, {
    headRef: headRef || undefined,
    relPath: selectedRelPath || undefined,
  });
  const { reload: reloadDiff } = diff;
  const { reload: reloadHistory } = history;

  useEffect(() => {
    if (refreshToken === 0) return;
    reloadDiff();
    reloadHistory();
  }, [refreshToken, reloadDiff, reloadHistory]);

  const drawingSelected = Boolean(selectedRelPath) && isEdaDrawingPath(selectedRelPath);
  useEffect(() => {
    onWiden(drawingSelected);
  }, [drawingSelected, onWiden]);

  const isGit = history.history.isGit;
  const branch = history.history.branch;
  const dirty = history.history.dirty;

  const refreshAll = useCallback(() => {
    reloadDiff();
    reloadHistory();
  }, [reloadDiff, reloadHistory]);

  const submitCheckpoint = useCallback(async () => {
    setBusy("checkpoint");
    setActionError(null);
    setNotice(null);
    try {
      await pinion.eda.workspace.checkpoint(projectDir, message.trim());
      setNotice(t("eda.git.checkpointDone"));
      setCheckpointOpen(false);
      setMessage("");
      refreshAll();
    } catch (err) {
      setActionError(
        t("eda.git.checkpointFailed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(null);
    }
  }, [projectDir, message, t, refreshAll]);

  const initGit = useCallback(async () => {
    setBusy("git-init");
    setActionError(null);
    setNotice(null);
    try {
      await pinion.eda.workspace.gitInit(projectDir);
      setNotice(t("eda.git.gitInitDone"));
      refreshAll();
    } catch (err) {
      setActionError(
        t("eda.git.gitInitFailed", {
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setBusy(null);
    }
  }, [projectDir, t, refreshAll]);

  const files = diff.diff.files;
  const fileDiff = diff.diff.selectedFileDiff;
  // The daemon resolves the parent of a historical commit; when it cannot
  // (e.g. a root commit) comparing the commit with itself is the honest answer.
  const compareBase = diff.diff.baseRef ?? (headRef || "HEAD");

  const toolbar = (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line/70 px-2 py-1.5">
      <div className="flex items-center rounded-lg border border-line bg-panel/70 p-0.5">
        {(["diff", "log", "worktree"] as const).map((id) => (
          <button
            key={id}
            type="button"
            data-tab={id}
            aria-pressed={tab === id}
            onClick={() => {
              setTab(id);
              if (id !== "diff") setSelectedRelPath("");
            }}
            className={cn(
              "rounded-md px-2 py-0.5 text-[10.5px] transition",
              tab === id ? "bg-active text-fg" : "text-fg-subtle hover:text-fg-secondary",
            )}
          >
            {id === "diff"
              ? t("eda.git.tab.diff")
              : id === "log"
                ? t("eda.git.tab.log")
                : t("eda.git.tab.worktree")}
          </button>
        ))}
      </div>

      <span className="flex min-w-0 items-center gap-1 text-[11px] text-fg-muted">
        <GitBranch size={11} className="shrink-0" />
        <span className="min-w-0 truncate font-mono text-[10.5px]">{branch ?? "—"}</span>
        <span
          title={dirty ? t("eda.git.tab.diff") : t("git.cleanTree")}
          className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dirty ? "bg-warning" : "bg-success/70")}
        />
      </span>

      {isGit && (
        <button
          type="button"
          data-action="checkpoint-toggle"
          onClick={() => setCheckpointOpen((v) => !v)}
          aria-pressed={checkpointOpen}
          className={cn(
            "ml-auto flex shrink-0 items-center gap-1 rounded-lg border border-line px-1.5 py-0.5 text-[10.5px] transition",
            checkpointOpen
              ? "bg-active text-fg"
              : "text-fg-muted hover:bg-raised hover:text-fg",
          )}
        >
          <Plus size={11} />
          {t("eda.git.checkpoint")}
        </button>
      )}
    </div>
  );

  const checkpointForm = checkpointOpen && (
    <div className="flex shrink-0 items-center gap-1 border-b border-line/60 bg-raised/30 px-2 py-1.5">
      <input
        value={message}
        onChange={(e) => setMessage(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && busy === null) void submitCheckpoint();
        }}
        placeholder={t("eda.git.checkpointPlaceholder")}
        aria-label={t("eda.git.checkpointPlaceholder")}
        className="min-w-0 flex-1 rounded-md border border-line bg-panel px-2 py-1 text-[11.5px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
      />
      <button
        type="button"
        data-action="checkpoint-submit"
        onClick={() => void submitCheckpoint()}
        disabled={busy !== null}
        className="flex shrink-0 items-center gap-1 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
      >
        {busy === "checkpoint" ? (
          <Loader2 size={11} className="animate-spin" />
        ) : (
          <Check size={11} />
        )}
        {t("eda.git.checkpointSubmit")}
      </button>
      <button
        type="button"
        onClick={() => setCheckpointOpen(false)}
        className="shrink-0 rounded-md px-1.5 py-1 text-[11px] text-fg-subtle transition hover:bg-raised hover:text-fg"
      >
        {t("action.cancel")}
      </button>
    </div>
  );

  const status =
    (notice || actionError) && (
      <div
        className={cn(
          "flex shrink-0 items-center gap-1 border-b border-line/60 px-2 py-1 text-[11px]",
          actionError ? "text-danger-soft" : "text-success",
        )}
      >
        {actionError ? <TriangleAlert size={11} /> : <Check size={11} />}
        <span className="min-w-0 truncate">{actionError ?? notice}</span>
      </div>
    );

  if (!isGit) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {toolbar}
        {status}
        <div className="px-4 py-10 text-center">
          <GitBranch size={22} className="mx-auto mb-3 text-fg-faint" />
          <p className="text-[12.5px] text-fg-secondary">{t("eda.git.noGit")}</p>
          <p className="mt-1 text-[11.5px] text-fg-faint">{t("eda.git.noGitDesc")}</p>
          <button
            type="button"
            data-action="git-init"
            onClick={() => void initGit()}
            disabled={busy !== null}
            className="mx-auto mt-4 flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-[12px] font-medium text-primary-fg transition hover:bg-primary-hover disabled:opacity-50"
          >
            {busy === "git-init" ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <GitBranch size={12} />
            )}
            {t("eda.git.gitInit")}
          </button>
        </div>
      </div>
    );
  }

  if (tab === "worktree") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {toolbar}
        {status}
        <WorktreeBench
          projectDir={projectDir}
          refreshToken={refreshToken}
          onWiden={onWiden}
          onChanged={refreshAll}
        />
      </div>
    );
  }

  if (tab === "log") {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {toolbar}
        {checkpointForm}
        {status}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {history.history.commits.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <History size={20} className="mx-auto mb-3 text-fg-faint" />
              <p className="text-[12px] text-fg-secondary">{t("eda.git.logEmpty")}</p>
              <p className="mt-1 text-[11px] text-fg-faint">{t("eda.git.logEmptyDesc")}</p>
            </div>
          ) : (
            <ul className="py-1">
              {history.history.commits.map((commit) => (
                <li key={commit.hash}>
                  <button
                    type="button"
                    data-hash={commit.hash}
                    onClick={() => {
                      setHeadRef(commit.hash);
                      setSelectedRelPath("");
                      setTab("diff");
                    }}
                    title={`${commit.hash} · ${commit.message}`}
                    className="block w-full px-2 py-1.5 text-left transition hover:bg-raised/60"
                  >
                    <span className="flex items-center gap-1.5">
                      <GitCommitHorizontal size={12} className="shrink-0 text-fg-subtle" />
                      <span className="shrink-0 font-mono text-[10.5px] text-fg-muted">
                        {commit.shortHash}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg">
                        {commit.message || "(no message)"}
                      </span>
                    </span>
                    <span className="mt-0.5 flex flex-wrap items-center gap-1 pl-[18px] text-[10px] text-fg-faint">
                      {commit.author && <span className="truncate">{commit.author}</span>}
                      {commit.date && <span>· {timeAgo(Date.parse(commit.date))}</span>}
                      {commit.edaSummary.schFiles > 0 && (
                        <span className="rounded bg-info/15 px-1 py-px text-info">
                          {t("eda.git.schCount", { count: commit.edaSummary.schFiles })}
                        </span>
                      )}
                      {commit.edaSummary.pcbFiles > 0 && (
                        <span className="rounded bg-success/15 px-1 py-px text-success">
                          {t("eda.git.pcbCount", { count: commit.edaSummary.pcbFiles })}
                        </span>
                      )}
                      {commit.edaSummary.docFiles > 0 && (
                        <span className="rounded bg-raised px-1 py-px text-fg-muted">
                          {t("eda.git.docCount", { count: commit.edaSummary.docFiles })}
                        </span>
                      )}
                      {commit.hasSessionDigest && (
                        <span className="rounded bg-accent/15 px-1 py-px text-accent">
                          {t("eda.git.sessionDigest")}
                        </span>
                      )}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {toolbar}
      {checkpointForm}
      {status}
      {headRef && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line/60 bg-raised/40 px-2 py-1 text-[11px] text-fg-muted">
          <History size={11} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {t("eda.git.historyFor", { ref: headRef.slice(0, 7) })}
          </span>
          <button
            type="button"
            onClick={() => {
              setHeadRef("");
              setSelectedRelPath("");
            }}
            className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-fg-subtle transition hover:bg-raised hover:text-fg"
          >
            {t("eda.git.backToWorktree")}
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        {diff.loading && files.length === 0 ? (
          <div className="flex flex-1 items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> {t("git.loading")}
          </div>
        ) : diff.error ? (
          <div className="flex-1 px-4 py-10 text-center">
            <p className="text-[12px] text-danger-soft">{diff.error}</p>
            <button
              type="button"
              onClick={refreshAll}
              className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
            >
              {t("action.retry")}
            </button>
          </div>
        ) : files.length === 0 ? (
          <div className="flex-1 px-4 py-10 text-center">
            <p className="text-[12px] text-fg-secondary">{t("eda.git.changesEmpty")}</p>
            <p className="mt-1 text-[11px] text-fg-faint">{t("eda.git.changesEmptyDesc")}</p>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <div className="min-h-0 max-h-[40%] overflow-y-auto border-line/60 md:max-h-none md:w-[240px] md:shrink-0 md:border-r">
              {files.map((file) => (
                <FileRow
                  key={file.relPath}
                  file={file}
                  active={selectedRelPath === file.relPath}
                  onSelect={() => setSelectedRelPath(file.relPath)}
                />
              ))}
            </div>
            <div className="flex min-h-0 flex-1 flex-col">
              {fileDiff ? (
                <EdaSemanticDiff
                  projectDir={projectDir}
                  fileDiff={fileDiff}
                  baseRef={compareBase}
                  headRef={headRef}
                />
              ) : (
                <p className="px-3 py-10 text-center text-[11.5px] text-fg-faint">
                  {t("eda.git.pickFile")}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
