"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, TriangleAlert } from "lucide-react";
import { useEprj3File } from "@/hooks/useEprj3";
import type { Eprj3FilePayload } from "@/lib/eda/eprj3";
import { baseName, cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import {
  EasyEdaViewerFrame,
  renderOfflineSnapshot,
  type EasyEdaViewerApi,
} from "./EasyEdaViewerFrame";

/**
 * Visual A/B of one drawing between two revisions.
 *
 * **One iframe, always.** `新版预览` / `旧版预览` feed the live viewer. The
 * `卷帘对比` mode parks that same frame off-screen, exports both revisions as
 * PNG data URLs and compares them with two `<img>` layers plus a CSS
 * `clip-path` slider — 60fps dragging with zero extra Canvas/WebGL contexts,
 * which is what keeps low-end machines alive.
 */

export type DrawingCompareMode = "new" | "old" | "swipe";

const MODES: ReadonlyArray<{ id: DrawingCompareMode; labelKey: "eda.diff.mode.new" | "eda.diff.mode.old" | "eda.diff.mode.swipe" }> = [
  { id: "new", labelKey: "eda.diff.mode.new" },
  { id: "old", labelKey: "eda.diff.mode.old" },
  { id: "swipe", labelKey: "eda.diff.mode.swipe" },
];

export function EdaDrawingCompare({
  projectDir,
  relPath,
  baseRef,
  headRef,
  highlightDesignators,
  loadFile,
}: {
  projectDir: string;
  relPath: string;
  /** Revision on the left/before side (`HEAD` for the working tree). */
  baseRef: string;
  /** Revision on the right/after side ("" = working tree). */
  headRef: string;
  highlightDesignators?: string[];
  /**
   * Optional loader for callers whose two sides do not live in one project
   * (the worktree bench, the merge workbench). When given, the project hooks
   * stay idle so nothing is fetched twice.
   */
  loadFile?: (relPath: string, ref: string) => Promise<Eprj3FilePayload>;
}) {
  const { t } = useI18n();
  const [mode, setMode] = useState<DrawingCompareMode>("new");
  const [percent, setPercent] = useState(50);
  const [snapshot, setSnapshot] = useState<{
    loading: boolean;
    failed: boolean;
    oldUrl: string | null;
    newUrl: string | null;
  }>({ loading: false, failed: false, oldUrl: null, newUrl: null });

  const apiRef = useRef<EasyEdaViewerApi | null>(null);
  const [apiReady, setApiReady] = useState(false);

  const head = useEprj3File(projectDir, relPath, headRef || "", !loadFile);
  const base = useEprj3File(projectDir, relPath, baseRef || "HEAD", !loadFile);
  const fileName = baseName(relPath);

  const [custom, setCustom] = useState<{
    loading: boolean;
    error: string | null;
    head: Eprj3FilePayload | null;
    base: Eprj3FilePayload | null;
  }>({ loading: false, error: null, head: null, base: null });

  useEffect(() => {
    if (!loadFile) return;
    let cancelled = false;
    setCustom((prev) => ({ ...prev, loading: true, error: null }));
    void (async () => {
      try {
        const [nextHead, nextBase] = await Promise.all([
          loadFile(relPath, headRef || ""),
          loadFile(relPath, baseRef || "HEAD"),
        ]);
        if (cancelled) return;
        setCustom({ loading: false, error: null, head: nextHead, base: nextBase });
      } catch (err) {
        if (cancelled) return;
        setCustom({
          loading: false,
          error: err instanceof Error ? err.message : String(err),
          head: null,
          base: null,
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadFile, relPath, headRef, baseRef]);

  const headContent = (loadFile ? custom.head?.content : head.data?.content) ?? "";
  const baseContent = (loadFile ? custom.base?.content : base.data?.content) ?? "";

  // Both snapshots come from the *same* hidden frame, one after the other.
  useEffect(() => {
    if (mode !== "swipe") return;
    const api = apiRef.current;
    if (!api || !headContent || !baseContent) return;
    let cancelled = false;
    setSnapshot({ loading: true, failed: false, oldUrl: null, newUrl: null });
    void (async () => {
      try {
        const newUrl = await renderOfflineSnapshot(api, { fileName, content: headContent });
        const oldUrl = await renderOfflineSnapshot(api, { fileName, content: baseContent });
        if (cancelled) return;
        setSnapshot({ loading: false, failed: !newUrl || !oldUrl, oldUrl, newUrl });
      } catch {
        if (cancelled) return;
        setSnapshot({ loading: false, failed: true, oldUrl: null, newUrl: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, apiReady, fileName, headContent, baseContent]);

  const loadingContent = loadFile ? custom.loading : head.loading || base.loading;
  const error = loadFile ? custom.error : (head.error ?? base.error);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-line/60 px-2 py-1">
        <div className="flex items-center rounded-lg border border-line bg-panel/70 p-0.5">
          {MODES.map((m) => (
            <button
              key={m.id}
              type="button"
              aria-pressed={mode === m.id}
              onClick={() => setMode(m.id)}
              className={cn(
                "rounded-md px-1.5 py-0.5 text-[10.5px] transition",
                mode === m.id ? "bg-active text-fg" : "text-fg-subtle hover:text-fg-secondary",
              )}
            >
              {t(m.labelKey)}
            </button>
          ))}
        </div>
        <span className="ml-auto truncate font-mono text-[10px] text-fg-faint">
          {baseRef || "HEAD"} → {headRef || t("eda.diff.head")}
        </span>
      </div>

      <div className="relative min-h-0 flex-1">
        {loadingContent ? (
          <div className="flex h-full items-center justify-center gap-2 text-[12px] text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> {t("eda.viewer.loading")}
          </div>
        ) : error ? (
          <p className="px-4 py-10 text-center text-[12px] text-danger-soft">{error}</p>
        ) : mode === "swipe" ? (
          <div className="relative h-full min-h-[220px] w-full overflow-hidden bg-app">
            {snapshot.newUrl && (
              <img
                src={snapshot.newUrl}
                alt={t("eda.diff.mode.new")}
                className="absolute inset-0 h-full w-full object-contain"
              />
            )}
            {snapshot.oldUrl && (
              <img
                src={snapshot.oldUrl}
                alt={t("eda.diff.mode.old")}
                style={{ clipPath: `inset(0 ${100 - percent}% 0 0)` }}
                className="absolute inset-0 h-full w-full object-contain"
              />
            )}
            {snapshot.oldUrl && snapshot.newUrl && (
              <>
                <span className="pointer-events-none absolute left-2 top-2 rounded bg-panel/85 px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
                  {t("eda.diff.base")} · {baseRef || "HEAD"}
                </span>
                <span className="pointer-events-none absolute right-2 top-2 rounded bg-panel/85 px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
                  {t("eda.diff.head")} · {headRef || "worktree"}
                </span>
                <div
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-px bg-accent/70"
                  style={{ left: `${percent}%` }}
                />
              </>
            )}
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={percent}
              aria-label={t("eda.diff.swipeHint")}
              onChange={(e) => setPercent(Number(e.target.value))}
              title={t("eda.diff.swipeHint")}
              className="accent-accent absolute inset-x-2 bottom-1.5 h-4 cursor-ew-resize"
            />
            {snapshot.loading && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-app/85 text-[11.5px] text-fg-subtle">
                <Loader2 size={15} className="animate-spin" />
                {t("eda.diff.snapshotLoading")}
              </div>
            )}
            {snapshot.failed && (
              <div className="absolute inset-x-2 bottom-8 flex items-start gap-1.5 rounded-lg border border-warning/40 bg-warning-surface/70 px-2 py-1.5 text-[11px] text-warning-soft">
                <TriangleAlert size={12} className="mt-0.5 shrink-0" />
                <span>{t("eda.diff.snapshotFailed")}</span>
              </div>
            )}
          </div>
        ) : (
          <EasyEdaViewerFrame
            fileName={fileName}
            content={mode === "old" ? baseContent : headContent}
            revision={mode === "old" ? baseRef || "HEAD" : headRef || "worktree"}
            highlightDesignators={highlightDesignators}
          />
        )}

        {/* Snapshot source: the one and only live frame while comparing. */}
        {mode === "swipe" && (
          <EasyEdaViewerFrame
            hidden
            fileName={fileName}
            content={headContent}
            revision={headRef || "worktree"}
            onReady={(api) => {
              apiRef.current = api;
              setApiReady(true);
            }}
          />
        )}
      </div>
    </div>
  );
}
