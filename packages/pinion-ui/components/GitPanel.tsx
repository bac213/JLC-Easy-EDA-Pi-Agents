"use client";

import { useCallback, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { GitBranch, Loader2, Maximize2, Minimize2, RefreshCw, X } from "lucide-react";
import { useEprj3Tree } from "@/hooks/useEprj3";
import { useGitStatus } from "@/hooks/useGitStatus";
import { useRightPanelWidth } from "@/hooks/useRightPanelWidth";
import {
  dirName,
  statusLetter,
  type GitChangeKind,
  type GitChangedFile,
  type GitStatusSnapshot,
} from "@/lib/git-status";
import { baseName, cn } from "@/lib/utils";
import {
  PanelIconButton,
  RightPanelResizer,
  rightPanelClass,
  type RightPanelMode,
} from "./RightPanel";
import { GitEdaWorkbench } from "./GitEdaWorkbench";
import { useI18n } from "./I18nProvider";

/** Badge color per change kind (semantic token utilities only). */
const KIND_COLOR: Record<GitChangeKind, string> = {
  modified: "text-warning-soft",
  added: "text-success",
  deleted: "text-danger-soft",
  renamed: "text-accent",
  copied: "text-accent",
  untracked: "text-success",
  conflicted: "text-danger",
  unknown: "text-fg-subtle",
};

function ChangeRow({ file }: { file: GitChangedFile }) {
  const dir = dirName(file.path);
  return (
    <li
      data-path={file.path}
      data-kind={file.kind}
      className="flex items-center gap-2 px-3 py-1.5 transition hover:bg-raised/60"
    >
      <span
        className={cn(
          "w-3 shrink-0 text-center font-mono text-[11px] font-semibold",
          KIND_COLOR[file.kind],
        )}
        title={file.kind}
      >
        {statusLetter(file.kind)}
      </span>
      <span className="min-w-0 flex-1 truncate text-[12px]" title={file.path}>
        {dir && <span className="text-fg-faint">{dir}/</span>}
        <span className="text-fg">{baseName(file.path)}</span>
      </span>
      {file.origPath && (
        <span className="shrink-0 text-[10.5px] text-fg-faint" title={file.origPath}>
          {`← ${baseName(file.origPath)}`}
        </span>
      )}
      <span className="shrink-0 font-mono text-[10.5px]">
        {file.added === null ? (
          <span className="text-fg-faint" title="Binary or unreadable">
            —
          </span>
        ) : (
          <span className="text-success">{`+${file.added}`}</span>
        )}
      </span>
      <span className="shrink-0 font-mono text-[10.5px]">
        {file.removed === null ? (
          <span className="text-fg-faint" title="Binary or unreadable">
            —
          </span>
        ) : (
          <span className="text-danger-soft">{`−${file.removed}`}</span>
        )}
      </span>
    </li>
  );
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="px-4 py-12 text-center text-[12px]">{children}</div>;
}

function ErrorState({ message, onRetry }: { message: string; onRetry: () => void }) {
  const { t } = useI18n();
  return (
    <Centered>
      <p className="text-danger-soft">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
      >
        {t("action.retry")}
      </button>
    </Centered>
  );
}

/**
 * Body of the git rail: the change list, or one of the explanatory states.
 * Presentational — `GitPanel` owns fetching so this renders under SSR.
 */
export function GitPanelBody({
  status,
  loading,
  error,
  cwd,
  onRetry,
}: {
  status: GitStatusSnapshot | null;
  loading: boolean;
  error: string | null;
  cwd: string;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  if (error) return <ErrorState message={error} onRetry={onRetry} />;

  if (!status) {
    return (
      <div className="flex items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
        <Loader2 size={14} className={cn(loading && "animate-spin")} /> {t("git.loading")}
      </div>
    );
  }

  if (!status.isRepo) {
    return (
      <Centered>
        <p className="text-fg-secondary">{t("git.notRepo")}</p>
        <p className="mt-1.5 break-all font-mono text-[10.5px] text-fg-faint" title={cwd}>
          {cwd}
        </p>
        <p className="mt-1 text-[11.5px] text-fg-faint">
          {t("git.notRepoDesc")}
        </p>
      </Centered>
    );
  }

  if (status.error) return <ErrorState message={status.error} onRetry={onRetry} />;

  if (status.files.length === 0) {
    return (
      <Centered>
        <p className="text-fg-secondary">{t("git.noChanges")}</p>
        <p className="mt-1.5 text-[11.5px] text-fg-faint">{t("git.cleanTree")}</p>
      </Centered>
    );
  }

  return (
    <>
      <ul className="py-1">
        {status.files.map((file) => (
          <ChangeRow key={file.path} file={file} />
        ))}
      </ul>
      <div className="border-t border-line/60 px-3 py-2 text-[10.5px] text-fg-subtle">
        <span>
          {t("git.filesSummary", { count: status.files.length })}
          <span className="font-mono text-success">{`+${status.added}`}</span>{" "}
          <span className="font-mono text-danger-soft">{`−${status.removed}`}</span>
        </span>
      </div>
      {status.truncated && (
        <p className="px-3 pb-3 text-center text-[10.5px] text-warning/80">
          {t("git.truncated", { count: status.files.length })}
        </p>
      )}
    </>
  );
}

/**
 * Right-hand git rail for the active session.
 *
 * Two personalities, one rail:
 *
 * - plain code repositories keep the change list (`GitPanelBody`: files with
 *   +/- line counts, no diff text);
 * - an `.eprj3` project upgrades to the EDA workbench — semantic diff of the
 *   drawings, a checkpoint timeline, and the offline viewer's old/new/swipe
 *   comparison (`GitEdaWorkbench`).
 *
 * Shares the file browser's slot and footprint — only one of the two is ever
 * mounted. Refreshes on its own (and via the header button), so it can stay
 * open while the agent edits.
 */
export function GitPanel({
  sessionId,
  cwd,
  mode,
  expanded,
  onClose,
  onCollapse,
  onExpand,
}: {
  sessionId: string;
  cwd: string;
  mode: RightPanelMode;
  /** Caller override for the wide docked rail (a drawing diff also widens it). */
  expanded?: boolean;
  onClose: () => void;
  onCollapse: () => void;
  onExpand: () => void;
}) {
  const { status, loading, refreshing, error, reload } = useGitStatus(sessionId);
  const { tree, reload: reloadTree } = useEprj3Tree(cwd);
  const { t } = useI18n();
  const [refreshToken, setRefreshToken] = useState(0);
  const [autoWide, setAutoWide] = useState(false);

  const panelWidth = useRightPanelWidth();
  const isEda = tree.isEprj3;
  // A width the user dragged to always wins over the automatic one.
  const wide = panelWidth.width === null && (Boolean(expanded) || (isEda && autoWide));
  const onWiden = useCallback((next: boolean) => setAutoWide(next), []);

  // Escape unwinds one layer at a time, mirroring the file browser:
  // full → docked → closed.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const target = e.target as HTMLElement | null;
      const typing =
        !!target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing) return;
      if (mode === "full") onCollapse();
      else onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mode, onCollapse, onClose]);

  const refreshAll = () => {
    reload();
    reloadTree();
    setRefreshToken((n) => n + 1);
  };

  return (
    <aside
      aria-label="Git changes"
      className={rightPanelClass(mode, wide, panelWidth.width !== null, panelWidth.dragging)}
      style={
        panelWidth.width !== null
          ? ({ "--rp-width": `${panelWidth.width}px` } as CSSProperties)
          : undefined
      }
    >
      {mode === "docked" && (
        <RightPanelResizer
          label={t("panel.resize")}
          title={t("panel.resize")}
          onPreview={panelWidth.preview}
          onCommit={panelWidth.commit}
          onReset={panelWidth.reset}
          onDragging={panelWidth.setDragging}
          currentWidth={panelWidth.width}
        />
      )}
      <div className="flex shrink-0 items-center gap-1 border-b border-line/80 bg-app px-2 py-1.5">
        <GitBranch size={13} className="shrink-0 text-fg-subtle" />
        <span
          className="min-w-0 flex-1 truncate text-[11.5px] text-fg-muted"
          title={isEda ? (tree.indexRelPath ?? cwd) : "Working tree changes vs HEAD"}
        >
          {isEda ? (tree.projectName ?? cwd) : (status?.branch ?? t("git.changes"))}
        </span>
        {!isEda && status?.isRepo && status.files.length > 0 && (
          <span className="shrink-0 rounded-full bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
            {status.files.length}
          </span>
        )}
        <PanelIconButton title={t("git.refreshTitle")} onClick={refreshAll} className="shrink-0">
          <RefreshCw size={13} className={cn((loading || refreshing) && "animate-spin")} />
        </PanelIconButton>
        {mode === "full" ? (
          <PanelIconButton title={t("git.collapseTitle")} onClick={onCollapse} className="shrink-0">
            <Minimize2 size={13} />
          </PanelIconButton>
        ) : (
          <PanelIconButton
            title={t("git.expandTitle")}
            onClick={onExpand}
            className="hidden shrink-0 md:flex"
          >
            <Maximize2 size={13} />
          </PanelIconButton>
        )}
        <PanelIconButton title={t("git.closeTitle")} onClick={onClose} className="shrink-0">
          <X size={14} />
        </PanelIconButton>
      </div>

      {isEda ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <GitEdaWorkbench
            projectDir={cwd}
            refreshToken={refreshToken}
            onWiden={onWiden}
          />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <GitPanelBody status={status} loading={loading} error={error} cwd={cwd} onRetry={reload} />
        </div>
      )}
    </aside>
  );
}
