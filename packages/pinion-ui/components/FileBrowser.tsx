"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { CSSProperties } from "react";
import {
  ArrowLeft,
  ChevronUp,
  FolderTree,
  Grid2x2,
  List,
  Loader2,
  Maximize2,
  Minimize2,
  RefreshCw,
  X,
} from "lucide-react";
import { useDirectoryListing, useFilePreview } from "@/hooks/useFileBrowser";
import { useEprj3File, useEprj3Tree } from "@/hooks/useEprj3";
import { useRightPanelWidth } from "@/hooks/useRightPanelWidth";
import { loadFileViewPreference, saveFileViewPreference } from "@/lib/layout";
import { baseName, cn } from "@/lib/utils";
import {
  breadcrumbs,
  fileKind,
  languageForFile,
  parentPath,
  type BrowseEntry,
  type FileView,
} from "@/lib/file-browser";
import {
  docPreviewData,
  isDocPath,
  revisionLabel,
  summarizeYamlDoc,
  type Eprj3Doc,
} from "@/lib/eda/eprj3";
import { EdaProjectTree, type EdaTreeSelection } from "./EdaProjectTree";
import { EasyEdaViewerFrame } from "./EasyEdaViewerFrame";
import { FileEntries } from "./FileEntries";
import { FilePreview } from "./FilePreview";
import {
  PanelIconButton as IconButton,
  RightPanelResizer,
  rightPanelClass,
  type RightPanelMode,
} from "./RightPanel";
import { useI18n } from "./I18nProvider";

export type FilePanelMode = RightPanelMode;

/** Which project browser the rail shows: the EDA tree or the classic listing. */
type BrowserScope = "eda" | "all";

/**
 * How long a parked viewer (a drawing that is no longer on screen) stays alive
 * before it is destroyed. Destroying the canvas app blocks the renderer for
 * about a second, so it must never happen on a click — only after a quiet
 * period, and the memory is released soon enough for low-end machines.
 */
const VIEWER_PARK_MS = 60_000;

/**
 * Right-hand file browser for the active session's project folder.
 *
 * Two personalities, one rail:
 *
 * - **`.eprj3` folders** default to the EasyEDA Pro project tree (boards →
 *   schematics → numbered sheets, PCBs, panels, plus the `MD` / `YAML`
 *   documents the agent writes). Picking a drawing widens the rail and mounts
 *   the offline `easyeda-viewer` iframe; documents reuse the normal preview.
 * - **Everything else** keeps the classic one-directory-level browser
 *   (breadcrumbs, list/gallery, image + code + markdown previews), with a
 *   documents-only filter one click away.
 *
 * Docked next to the chat from `md` up; on phones and in "full" mode it takes
 * over the viewport. The panel itself is never persisted: it always starts
 * collapsed.
 */
export function FileBrowser({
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
  mode: FilePanelMode;
  /** Caller override for the wide docked rail (drawings also widen it). */
  expanded?: boolean;
  onClose: () => void;
  onCollapse: () => void;
  onExpand: () => void;
}) {
  const { t } = useI18n();
  const [dir, setDir] = useState("");
  const [selected, setSelected] = useState<BrowseEntry | null>(null);
  const [lightbox, setLightbox] = useState(false);
  // null = not hydrated yet: SSR and the first client render show the list.
  const [view, setView] = useState<FileView | null>(null);
  const [scope, setScope] = useState<BrowserScope | null>(null);
  const [docsOnly, setDocsOnly] = useState(false);
  const [edaSelection, setEdaSelection] = useState<EdaTreeSelection | null>(null);
  /**
   * The last drawing that finished loading. The viewer stays mounted on it
   * while a document (or nothing) is selected: tearing the heavy canvas app
   * down on every click used to freeze the rail for ~1s.
   */
  const [viewer, setViewer] = useState<{
    relPath: string;
    title: string;
    content: string;
    revision: string;
  } | null>(null);
  const panelWidth = useRightPanelWidth();

  useEffect(() => {
    setView(loadFileViewPreference());
  }, []);
  const effectiveView: FileView = view ?? "list";
  const pickView = (v: FileView) => {
    setView(v);
    saveFileViewPreference(v);
  };

  const { tree, loading: treeLoading, error: treeError, reload: reloadTree } = useEprj3Tree(cwd);
  const isEda = tree.isEprj3;
  const activeScope: BrowserScope = scope ?? (isEda ? "eda" : "all");
  const edaView = isEda && activeScope === "eda";

  const listing = useDirectoryListing(sessionId, dir);
  const previewState = useFilePreview(
    sessionId,
    selected && selected.kind !== "image" ? selected.path : null,
  );

  const fileEntries = useMemo(() => {
    const files = listing.entries.filter((e) => e.type === "file");
    return docsOnly ? files.filter((e) => isDocPath(e.path)) : files;
  }, [listing.entries, docsOnly]);
  const index = selected ? fileEntries.findIndex((e) => e.path === selected.path) : -1;

  const go = useCallback(
    (delta: number) => {
      const next = fileEntries[index + delta];
      if (!next) return;
      setSelected(next);
      setLightbox(false);
    },
    [fileEntries, index],
  );

  const openDir = (entry: BrowseEntry) => {
    setDir(entry.path);
    setSelected(null);
    setLightbox(false);
  };

  const closePreview = useCallback(() => {
    setEdaSelection(null);
    setSelected(null);
    setLightbox(false);
  }, []);

  const edaDrawing = edaSelection?.kind === "drawing" ? edaSelection : null;
  const edaDocSel = edaSelection?.kind === "doc" ? edaSelection : null;
  const edaFile = useEprj3File(cwd, edaView && edaSelection ? edaSelection.relPath : null);
  const edaContent = edaFile.data?.content ?? "";

  // Latch the drawing once it is on disk-backed state, so opening a document
  // next to it never re-loads (or destroys) the viewer.
  useEffect(() => {
    if (!edaDrawing) return;
    const content = edaFile.data?.content;
    if (!content) return;
    setViewer({
      relPath: edaDrawing.relPath,
      title: edaDrawing.title,
      content,
      revision: revisionLabel(edaFile.data?.ref),
    });
  }, [edaDrawing, edaFile.data]);

  useEffect(() => {
    if (edaDrawing || !viewer) return;
    const timer = setTimeout(() => setViewer(null), VIEWER_PARK_MS);
    return () => clearTimeout(timer);
  }, [edaDrawing, viewer]);
  const yamlSummary = useMemo(
    () => (edaDocSel ? summarizeYamlDoc(edaDocSel.relPath, edaContent) : null),
    [edaDocSel, edaContent],
  );

  // A drawing or a document needs room: in the narrow docked rail the tree
  // column alone leaves ~100px for the preview. Clip this to docked mode only —
  // "full" already owns the viewport. A width the user dragged to always wins
  // over the automatic one.
  const wide =
    panelWidth.width === null && (Boolean(expanded) || Boolean(edaView && edaSelection));

  // Escape unwinds one layer at a time: lightbox → preview → full → closed.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing) return;
      if (e.key === "Escape") {
        if (lightbox) setLightbox(false);
        else if (edaSelection || selected) closePreview();
        else if (mode === "full") onCollapse();
        else onClose();
        return;
      }
      if (!edaSelection && selected && e.key === "ArrowRight") go(1);
      if (!edaSelection && selected && e.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lightbox, edaSelection, selected, mode, onCollapse, onClose, go, closePreview]);

  const crumbs = breadcrumbs(dir);

  const openDrawing = (relPath: string, title: string) => {
    setEdaSelection({ kind: "drawing", relPath, title });
    setSelected(null);
  };

  const openDoc = (doc: Eprj3Doc) => {
    setEdaSelection({
      kind: "doc",
      relPath: doc.relPath,
      title: doc.name || baseName(doc.relPath),
    });
  };

  const docEntry: BrowseEntry | null = edaDocSel
    ? {
        name: baseName(edaDocSel.relPath),
        path: edaDocSel.relPath,
        type: "file",
        kind: fileKind(baseName(edaDocSel.relPath), "file"),
        size: edaFile.data?.size ?? null,
        mtimeMs: null,
        language: languageForFile(baseName(edaDocSel.relPath)),
        mime: null,
      }
    : null;

  // The viewer renders the latched drawing; while a document is open it is
  // parked (`hidden` + `paused`) instead of being destroyed.
  const drawingPane = viewer && (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !edaDrawing && "hidden")}>
      <div className="flex shrink-0 items-center gap-1.5 border-b border-line/70 bg-app px-2 py-1">
        <button
          type="button"
          onClick={closePreview}
          title={t("eda.viewer.backToTree")}
          className="shrink-0 rounded-lg p-1 text-fg-subtle transition hover:bg-raised hover:text-fg md:hidden"
        >
          <ArrowLeft size={13} />
        </button>
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-fg">
          {viewer.title}
        </span>
        <span className="hidden shrink-0 truncate font-mono text-[10px] text-fg-faint sm:block">
          {viewer.relPath}
        </span>
        {edaDrawing && edaFile.loading && viewer.relPath !== edaDrawing.relPath && (
          <Loader2 size={12} className="shrink-0 animate-spin text-fg-subtle" />
        )}
      </div>
      <div className="min-h-0 flex-1">
        {edaDrawing && edaFile.error ? (
          <p className="px-4 py-10 text-center text-[12px] text-danger-soft">{edaFile.error}</p>
        ) : edaDrawing && !edaFile.loading && !edaContent ? (
          <p className="px-4 py-10 text-center text-[12px] text-fg-faint">
            {t("eda.viewer.empty")}
          </p>
        ) : !viewer.content ? (
          <div className="flex items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> {t("eda.viewer.loading")}
          </div>
        ) : (
          <EasyEdaViewerFrame
            fileName={baseName(viewer.relPath)}
            content={viewer.content}
            projectId={cwd}
            revision={viewer.revision}
            paused={!edaDrawing}
          />
        )}
      </div>
    </div>
  );

  const docPane = docEntry && (
    <FilePreview
      sessionId={sessionId}
      entry={docEntry}
      preview={
        edaDocSel && edaFile.data?.content != null
          ? docPreviewData(edaDocSel.relPath, edaContent, { size: edaFile.data.size })
          : null
      }
      loading={edaFile.loading}
      error={edaFile.error}
      lightboxOpen={false}
      onToggleLightbox={() => {}}
      onBack={closePreview}
      summaryBar={
        yamlSummary ? (
          <div
            data-testid="yaml-summary"
            className="flex flex-wrap items-center gap-1.5 text-[10.5px]"
          >
            <span className="rounded bg-warning/15 px-1.5 py-0.5 font-mono font-semibold uppercase tracking-wide text-warning-soft">
              {baseName(edaDocSel?.relPath ?? edaDocSel?.title ?? "")}
            </span>
            {yamlSummary.items.map((item) => (
              <span
                key={item.labelKey}
                className="rounded-full bg-raised px-1.5 py-0.5 text-fg-muted"
              >
                {t(item.labelKey)} <span className="font-mono text-fg">{item.count}</span>
              </span>
            ))}
          </div>
        ) : undefined
      }
    />
  );

  const edaBody = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col md:flex-row">
      <div
        className={cn(
          "min-h-0 min-w-0 flex-col overflow-y-auto border-line/60 pb-2 md:border-r",
          edaSelection ? "hidden md:flex md:w-[240px] md:shrink-0" : "flex flex-1",
        )}
      >
        {treeLoading && !isEda ? (
          <div className="flex items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
            <Loader2 size={14} className="animate-spin" /> {t("eda.tree.loading")}
          </div>
        ) : treeError ? (
          <div className="px-4 py-12 text-center">
            <p className="text-[12px] text-danger-soft">{treeError}</p>
            <button
              type="button"
              onClick={reloadTree}
              className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
            >
              {t("action.retry")}
            </button>
          </div>
        ) : (
          <EdaProjectTree
            tree={tree}
            selected={edaSelection}
            onOpenDrawing={openDrawing}
            onOpenDoc={openDoc}
          />
        )}
      </div>
      {(edaSelection || viewer) && (
        <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !edaSelection && "hidden")}>
          {drawingPane}
          {edaDocSel && (
            // The document is the only scrollable surface of the pane: without
            // it the markdown just overflowed the rail and the wheel did nothing.
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">{docPane}</div>
          )}
        </div>
      )}
    </div>
  );

  const legacyBody = selected ? (
    <FilePreview
      sessionId={sessionId}
      entry={selected}
      preview={previewState.data}
      loading={previewState.loading}
      error={previewState.error}
      lightboxOpen={lightbox}
      onToggleLightbox={setLightbox}
      onBack={() => {
        setSelected(null);
        setLightbox(false);
      }}
      onPrev={() => go(-1)}
      onNext={() => go(1)}
      hasPrev={index > 0}
      hasNext={index >= 0 && index < fileEntries.length - 1}
    />
  ) : listing.loading && listing.entries.length === 0 ? (
    <div className="flex items-center justify-center gap-2 py-16 text-[12px] text-fg-subtle">
      <Loader2 size={14} className="animate-spin" /> Loading…
    </div>
  ) : listing.error ? (
    <div className="px-4 py-12 text-center">
      <p className="text-[12px] text-danger-soft">{listing.error}</p>
      <button
        type="button"
        onClick={listing.reload}
        className="mt-3 rounded-lg border border-line-strong px-3 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised"
      >
        Retry
      </button>
    </div>
  ) : listing.entries.length === 0 ? (
    <p className="px-4 py-12 text-center text-[12px] text-fg-faint">This folder is empty.</p>
  ) : (
    <>
      <FileEntries
        sessionId={sessionId}
        entries={docsOnly ? listing.entries.filter((e) => e.type === "dir" || isDocPath(e.path)) : listing.entries}
        view={effectiveView}
        wide={mode === "full"}
        onOpenDir={openDir}
        onOpenFile={(entry) => {
          setSelected(entry);
          setLightbox(false);
        }}
      />
      {listing.truncated && (
        <p className="px-3 pb-3 pt-1 text-center text-[10.5px] text-warning/80">
          Showing the first {listing.entries.length} entries.
        </p>
      )}
    </>
  );

  return (
    <aside
      aria-label="File browser"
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
        {!edaView && (
          <IconButton
            title="Parent folder"
            onClick={() => {
              setDir(parentPath(dir));
              setSelected(null);
            }}
            disabled={dir === ""}
            className="shrink-0"
          >
            <ChevronUp size={14} />
          </IconButton>
        )}
        <FolderTree size={13} className="shrink-0 text-fg-subtle" />
        {edaView ? (
          <span
            className="min-w-0 flex-1 truncate text-[11.5px] text-fg-muted"
            title={tree.indexRelPath ?? cwd}
          >
            {tree.projectName ?? baseName(cwd)}
          </span>
        ) : (
          <nav className="flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden text-[11.5px]">
            <button
              type="button"
              onClick={() => {
                setDir("");
                setSelected(null);
              }}
              title={cwd}
              className={cn(
                "shrink-0 rounded px-1 py-0.5 transition hover:bg-raised",
                dir === "" ? "text-fg" : "text-fg-muted",
              )}
            >
              {baseName(cwd)}
            </button>
            {crumbs.map((c, i) => (
              <span key={c.path} className="flex min-w-0 items-center gap-0.5">
                <span className="shrink-0 text-fg-faint">/</span>
                <button
                  type="button"
                  onClick={() => {
                    setDir(c.path);
                    setSelected(null);
                  }}
                  className={cn(
                    "truncate rounded px-1 py-0.5 transition hover:bg-raised",
                    i === crumbs.length - 1 ? "text-fg" : "text-fg-muted",
                  )}
                >
                  {c.name}
                </button>
              </span>
            ))}
          </nav>
        )}

        {isEda ? (
          <div className="flex shrink-0 items-center rounded-lg border border-line bg-panel/70 p-0.5">
            {(["eda", "all"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={activeScope === s}
                onClick={() => {
                  setScope(s);
                  closePreview();
                }}
                className={cn(
                  "rounded-md px-1.5 py-0.5 text-[10.5px] transition",
                  activeScope === s ? "bg-active text-fg" : "text-fg-subtle hover:text-fg-secondary",
                )}
              >
                {s === "eda" ? t("eda.view.eda") : t("eda.view.all")}
              </button>
            ))}
          </div>
        ) : (
          <button
            type="button"
            aria-pressed={docsOnly}
            onClick={() => setDocsOnly((v) => !v)}
            title={t("eda.view.docsOnlyTitle")}
            className={cn(
              "shrink-0 rounded-lg border border-line px-1.5 py-0.5 text-[10.5px] transition",
              docsOnly ? "bg-active text-fg" : "text-fg-subtle hover:text-fg-secondary",
            )}
          >
            {docsOnly ? t("eda.view.docsOnly") : t("eda.view.all")}
          </button>
        )}

        {!edaView && !selected && (
          <>
            <IconButton
              title="List view"
              onClick={() => pickView("list")}
              active={effectiveView === "list"}
              className="shrink-0"
            >
              <List size={13} />
            </IconButton>
            <IconButton
              title="Gallery view"
              onClick={() => pickView("gallery")}
              active={effectiveView === "gallery"}
              className="shrink-0"
            >
              <Grid2x2 size={13} />
            </IconButton>
            <IconButton title="Refresh folder" onClick={listing.reload} className="shrink-0">
              <RefreshCw size={13} className={cn(listing.loading && "animate-spin")} />
            </IconButton>
          </>
        )}
        {edaView && (
          <IconButton title={t("action.refresh")} onClick={reloadTree} className="shrink-0">
            <RefreshCw size={13} className={cn(treeLoading && "animate-spin")} />
          </IconButton>
        )}

        {mode === "full" ? (
          <IconButton title="Collapse to side panel" onClick={onCollapse} className="shrink-0">
            <Minimize2 size={13} />
          </IconButton>
        ) : (
          <IconButton
            title="Expand to full size"
            onClick={onExpand}
            className="hidden shrink-0 md:flex"
          >
            <Maximize2 size={13} />
          </IconButton>
        )}
        <IconButton title="Close file browser" onClick={onClose} className="shrink-0">
          <X size={14} />
        </IconButton>
      </div>

      {edaView ? edaBody : <div className="min-h-0 flex-1 overflow-y-auto">{legacyBody}</div>}
    </aside>
  );
}
