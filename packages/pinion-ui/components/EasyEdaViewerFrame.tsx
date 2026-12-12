"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Crosshair, Layers, Loader2, Maximize, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { useI18n } from "./I18nProvider";
import { useTheme } from "./ThemeProvider";

/**
 * Offline EasyEDA Pro viewer, embedded as a same-origin iframe.
 *
 * The single-file Apache-2.0 `easyeda-viewer` build lives in
 * `public/vendor/easyeda-viewer/`, so a schematic (`.esch2`) or PCB
 * (`.epcb2`) renders with zero network access. The iframe is told to hide its
 * own logo, open button and left tree (`logo=0&open=0&left=0`) because the
 * Pinion EDA tree replaces that chrome; its right rail and status bar stay.
 *
 * **One live viewer per page.** WebGL/Canvas instances are heavy on low-end
 * machines, so callers mount exactly one — the file rail *or* the git diff
 * surface, never both — and unmount it when the selection clears. Visual
 * A/B comparison goes through `renderOfflineSnapshot()` (a PNG data URL from
 * the same instance), never a second iframe.
 */

/** The subset of `window.easyedaViewer` (v0.7.17) that Pinion drives. */
export interface EasyEdaViewerApi {
  version?: string;
  loadProject?: (
    files: File[],
    opts?: { projectId?: string; revision?: string },
  ) => Promise<unknown>;
  fit?: () => void;
  selectByDesignators?: (designators: string[]) => Promise<number> | number;
  clearSelection?: () => void;
  exportImage?: (opts?: {
    format?: "png" | "svg";
    width?: number;
    padding?: number;
    background?: string | null;
  }) => Promise<{ dataURL?: string } | string | null>;
  listDocuments?: () => unknown;
}

/** How long we wait for `window.easyedaViewer` after the frame loads. */
const API_POLL_MS = 80;
const API_TIMEOUT_MS = 5_000;
const SNAPSHOT_WIDTH = 1_600;

/** Same-origin URL of the vendor build (query flags control its own chrome). */
export function easyEdaViewerSrc(opts: { theme: string; lang: string }): string {
  const params = new URLSearchParams({
    theme: opts.theme === "light" ? "light" : "dark",
    lang: opts.lang === "en" ? "en" : "zh",
    logo: "0",
    open: "0",
    left: "0",
    right: "1",
    status: "1",
  });
  return `/vendor/easyeda-viewer/index.html?${params.toString()}`;
}

function viewerApi(frame: HTMLIFrameElement | null): EasyEdaViewerApi | null {
  const win = frame?.contentWindow as { easyedaViewer?: EasyEdaViewerApi } | null;
  const api = win?.easyedaViewer;
  return api && typeof api.loadProject === "function" ? api : null;
}

/**
 * Load `content` into the viewer and export a PNG data URL.
 *
 * Used by the git rail's visual diff (swipe / old / new), so the comparison is
 * a pair of static images drawn with CSS `clip-path` instead of two live
 * canvas instances.
 */
export async function renderOfflineSnapshot(
  api: EasyEdaViewerApi | null,
  opts: { fileName: string; content: string; width?: number },
): Promise<string | null> {
  if (!api?.loadProject || !api.exportImage) return null;
  if (typeof File === "undefined") return null;
  const file = new File([opts.content], opts.fileName);
  await api.loadProject([file], { projectId: "eda-snapshot", revision: "worktree" });
  const out = await api.exportImage({ format: "png", width: opts.width ?? SNAPSHOT_WIDTH });
  if (!out) return null;
  return typeof out === "string" ? out : (out.dataURL ?? null);
}

export function EasyEdaViewerFrame({
  fileName,
  content,
  projectId,
  revision,
  highlightDesignators,
  onReady,
  hidden = false,
  paused = false,
  className,
}: {
  fileName: string;
  content: string;
  projectId?: string;
  revision?: string;
  highlightDesignators?: string[];
  onReady?: (api: EasyEdaViewerApi) => void;
  /** Park the frame off-screen (snapshot mode) — it still stays mounted. */
  hidden?: boolean;
  /**
   * Park the frame with `display: none` while another surface (a document
   * preview) is on top. Tearing the heavy canvas app down blocks the renderer
   * for ~1s, so it is kept alive and only paused; resuming refits the canvas.
   */
  paused?: boolean;
  className?: string;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const apiRef = useRef<EasyEdaViewerApi | null>(null);
  const onReadyRef = useRef(onReady);

  useEffect(() => {
    onReadyRef.current = onReady;
  }, [onReady]);

  const [ready, setReady] = useState(false);
  const [loadCount, setLoadCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const { theme } = useTheme();
  const { locale, t } = useI18n();
  const src = useMemo(() => easyEdaViewerSrc({ theme, lang: locale }), [theme, locale]);

  // Wait for the vendor bundle to publish `window.easyedaViewer` (≤5s).
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadline = Date.now() + API_TIMEOUT_MS;

    const poll = () => {
      if (cancelled) return;
      const api = viewerApi(frameRef.current);
      if (api) {
        apiRef.current = api;
        setReady(true);
        onReadyRef.current?.(api);
        return;
      }
      if (Date.now() >= deadline) return;
      timer = setTimeout(poll, API_POLL_MS);
    };

    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [loadCount]);

  // A fresh document replaces whatever the frame holds, then fits the canvas.
  useEffect(() => {
    const api = apiRef.current;
    if (!ready || !api) return;
    let cancelled = false;
    setError(null);
    void (async () => {
      try {
        if (typeof File === "undefined") throw new Error("File API unavailable");
        const file = new File([content], fileName);
        await api.loadProject?.([file], {
          projectId: projectId || "eda-preview",
          revision: revision || "worktree",
        });
        if (cancelled) return;
        const docs = api.listDocuments?.();
        if (Array.isArray(docs) && docs.length === 0) {
          setError("该图纸为空或已被软删除，无可渲染图元");
          return;
        }
        api.fit?.();
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [ready, fileName, content, projectId, revision]);

  // Designator highlight (from the semantic diff) or cleared.
  const highlightKey = (highlightDesignators ?? []).filter(Boolean).join(",");
  useEffect(() => {
    const api = apiRef.current;
    if (!ready || !api) return;
    if (highlightKey) {
      const list = highlightKey.split(",");
      void api.selectByDesignators?.(list);
    } else {
      api.clearSelection?.();
    }
  }, [ready, highlightKey]);

  // Coming back from `paused` the canvas is laid out again: refit it.
  useEffect(() => {
    if (paused) return;
    const api = apiRef.current;
    if (!ready || !api) return;
    api.fit?.();
  }, [paused, ready]);

  const fit = useCallback(() => apiRef.current?.fit?.(), []);
  const clear = useCallback(() => apiRef.current?.clearSelection?.(), []);
  const highlighted = highlightKey ? highlightKey.split(",").length : 0;

  return (
    <div
      data-testid="easyeda-viewer"
      className={cn(
        "flex min-h-0 min-w-0 flex-col bg-panel",
        hidden && "pointer-events-none absolute -left-[10000px] top-0 h-[800px] w-[1200px] opacity-0",
        !hidden && "h-full w-full",
        paused && "hidden",
        className,
      )}
    >
      {!hidden && (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-line/70 bg-app/95 px-2 py-1 backdrop-blur">
          <span
            className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-fg-muted"
            title={fileName}
          >
            {fileName}
          </span>
          {revision && (
            <span className="shrink-0 rounded-full border border-line bg-raised px-1.5 py-0.5 font-mono text-[10px] text-fg-subtle">
              {revision}
            </span>
          )}
          {highlighted > 0 && (
            <span className="shrink-0 rounded-full bg-accent/15 px-1.5 py-0.5 font-mono text-[10px] text-accent">
              {t("eda.viewer.highlighted", { count: highlighted })}
            </span>
          )}
          <span
            className="hidden shrink-0 items-center gap-1 text-[10.5px] text-fg-faint sm:flex"
            title={t("eda.viewer.layers")}
          >
            <Layers size={11} />
          </span>
          <button
            type="button"
            onClick={fit}
            title={t("eda.viewer.fit")}
            className="shrink-0 rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg"
          >
            <Maximize size={12} />
          </button>
          <button
            type="button"
            onClick={clear}
            disabled={highlighted === 0}
            title={t("eda.viewer.clear")}
            className="shrink-0 rounded-lg p-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg disabled:opacity-30"
          >
            <Crosshair size={12} />
          </button>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <iframe
          ref={frameRef}
          data-testid="easyeda-viewer-frame"
          title={fileName}
          src={src}
          onLoad={() => setLoadCount((n) => n + 1)}
          className="h-full min-h-[240px] w-full border-0 bg-panel"
        />
        {!ready && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-app/85 text-[11.5px] text-fg-subtle">
            <Loader2 size={16} className="animate-spin" />
            {t("eda.viewer.loading")}
          </div>
        )}
        {error && (
          <div className="absolute inset-x-2 bottom-2 flex items-start gap-1.5 rounded-lg border border-danger/40 bg-danger-surface/80 px-2 py-1.5 text-[11px] text-danger-soft">
            <TriangleAlert size={12} className="mt-0.5 shrink-0" />
            <span className="min-w-0 break-words">{t("eda.viewer.error", { message: error })}</span>
          </div>
        )}
      </div>
    </div>
  );
}
