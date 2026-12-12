"use client";

import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import type { MessageKey } from "@/lib/i18n";
import {
  groupSemanticChanges,
  isEdaDrawingPath,
  parseUnifiedDiff,
  type DiffRowKind,
  type EdaChangeType,
  type EdaFileDiff,
  type EdaSemanticChange,
  type Eprj3FilePayload,
} from "@/lib/eda/eprj3";
import { EdaDrawingCompare } from "./EdaDrawingCompare";
import { useI18n } from "./I18nProvider";

/**
 * One file's diff: the semantic primitive groups (元件 / 走线与过孔 / 网络 /
 * 铺铜 / 板框与注释) next to the drawing itself, or a plain text diff for
 * markdown / YAML / anything else.
 *
 * Clicking a row that carries a `designator` highlights that component in the
 * live viewer; the save-round-trip noise the daemon filtered out is reported
 * as a count so a "nothing moved" diff still explains itself.
 */

const CHANGE_TONE: Record<EdaChangeType, string> = {
  added: "bg-success/15 text-success",
  removed: "bg-danger/15 text-danger-soft",
  moved: "bg-warning/15 text-warning",
  modified: "bg-accent/15 text-accent",
  unchanged: "bg-raised text-fg-faint",
};

const CHANGE_LABEL: Record<EdaChangeType, MessageKey> = {
  added: "eda.diff.change.added",
  removed: "eda.diff.change.removed",
  moved: "eda.diff.change.moved",
  modified: "eda.diff.change.modified",
  unchanged: "eda.diff.change.unchanged",
};

const ROW_CLASS: Record<DiffRowKind, string> = {
  add: "bg-success/10 text-success",
  del: "bg-danger/10 text-danger-soft",
  meta: "text-warning/80",
  context: "text-fg-secondary",
};

function SummaryChips({
  added,
  removed,
  moved,
  modified,
  noise,
}: {
  added: number;
  removed: number;
  moved: number;
  modified: number;
  noise: number;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-line/60 px-2 py-1.5 font-mono text-[10.5px]">
      <span className="text-success">{`+${added}`}</span>
      <span className="text-danger-soft">{`-${removed}`}</span>
      <span className="text-warning">{`~${moved}`}</span>
      <span className="text-accent">{`Δ${modified}`}</span>
      {noise > 0 && (
        <span className="font-sans text-fg-faint">{t("eda.git.noiseFiltered", { count: noise })}</span>
      )}
    </div>
  );
}

export function EdaSemanticDiff({
  projectDir,
  fileDiff,
  baseRef,
  headRef,
  loadFile,
}: {
  projectDir: string;
  fileDiff: EdaFileDiff;
  baseRef: string;
  headRef: string;
  /** Optional loader for sides that do not live in one project (M2-B). */
  loadFile?: (relPath: string, ref: string) => Promise<Eprj3FilePayload>;
}) {
  const { t } = useI18n();
  const [activeId, setActiveId] = useState<string | null>(null);

  const groups = useMemo(() => groupSemanticChanges(fileDiff.changes), [fileDiff.changes]);
  const rows = useMemo(
    () => (fileDiff.textDiff ? parseUnifiedDiff(fileDiff.textDiff.unified) : []),
    [fileDiff.textDiff],
  );

  const isDrawing = isEdaDrawingPath(fileDiff.relPath);
  const active = fileDiff.changes.find((c) => c.id === activeId) ?? null;
  const highlight = active?.designator ? [active.designator] : [];

  const onPick = (change: EdaSemanticChange) => {
    setActiveId((prev) => (prev === change.id ? null : change.id));
  };

  const changeList = (
    <>
      <SummaryChips
        added={fileDiff.summary.added}
        removed={fileDiff.summary.removed}
        moved={fileDiff.summary.moved}
        modified={fileDiff.summary.modified}
        noise={fileDiff.summary.noiseFilteredCount}
      />
      {groups.length === 0 ? (
        <p className="px-3 py-6 text-center text-[11.5px] text-fg-faint">
          {t("eda.diff.semanticEmpty")}
        </p>
      ) : (
        groups.map((group) => (
          <div key={group.id} data-group={group.id} className="pb-1">
            <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-2 text-[10.5px] font-semibold text-fg-muted">
              <span>{t(group.labelKey)}</span>
              <span className="font-mono text-[10px] text-fg-faint">{group.changes.length}</span>
            </div>
            {group.changes.map((change) => (
              <button
                key={change.id}
                type="button"
                onClick={() => onPick(change)}
                data-change-id={change.id}
                data-designator={change.designator ?? undefined}
                data-active={activeId === change.id ? "true" : undefined}
                title={[change.summary, change.net, change.layer].filter(Boolean).join(" · ")}
                className={cn(
                  "flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11.5px] transition",
                  activeId === change.id
                    ? "bg-active text-fg"
                    : "text-fg-secondary hover:bg-raised/60 hover:text-fg",
                )}
              >
                <span
                  className={cn(
                    "shrink-0 rounded px-1 py-px text-[9.5px] font-semibold",
                    CHANGE_TONE[change.changeType],
                  )}
                >
                  {t(CHANGE_LABEL[change.changeType])}
                </span>
                <span className="min-w-0 flex-1 truncate">{change.summary}</span>
                {change.designator && (
                  <span className="shrink-0 rounded bg-raised px-1 py-px font-mono text-[9.5px] text-fg-muted">
                    {change.designator}
                  </span>
                )}
                {change.delta && (
                  <span className="shrink-0 font-mono text-[10px] text-fg-faint">{change.delta}</span>
                )}
              </button>
            ))}
          </div>
        ))
      )}
    </>
  );

  if (!isDrawing) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b border-line/60 px-2 py-1">
          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-muted">
            {fileDiff.relPath}
          </span>
          {fileDiff.textDiff && (
            <span className="shrink-0 font-mono text-[10px]">
              <span className="text-success">{`+${fileDiff.textDiff.addedLines}`}</span>{" "}
              <span className="text-danger-soft">{`-${fileDiff.textDiff.removedLines}`}</span>
            </span>
          )}
        </div>
        <div data-testid="eda-text-diff" className="min-h-0 flex-1 overflow-auto">
          {rows.length === 0 ? (
            <p className="px-3 py-6 text-center text-[11.5px] text-fg-faint">
              {t("eda.diff.textEmpty")}
            </p>
          ) : (
            <pre className="min-w-0 px-2 py-2 font-mono text-[11px] leading-[17px]">
              {rows.map((row, i) => (
                <div key={i} className={cn("whitespace-pre-wrap break-words", ROW_CLASS[row.kind])}>
                  {row.text || " "}
                </div>
              ))}
            </pre>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
      <div className="min-h-0 max-h-[45%] overflow-y-auto border-line/60 xl:max-h-none xl:w-[300px] xl:shrink-0 xl:border-r">
        {changeList}
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        <EdaDrawingCompare
          projectDir={projectDir}
          relPath={fileDiff.relPath}
          baseRef={baseRef}
          headRef={headRef}
          highlightDesignators={highlight}
          loadFile={loadFile}
        />
      </div>
    </div>
  );
}
