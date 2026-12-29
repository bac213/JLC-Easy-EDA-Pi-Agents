"use client";

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  CornerLeftUp,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Folder,
  Loader2,
  Paperclip,
  Send,
  Square,
  Upload,
  X,
} from "lucide-react";
import { useAppearancePrefs } from "@/hooks/useAppearance";
import { useSmoothCaret } from "@/hooks/useSmoothCaret";
import {
  composeMessageWithAttachments,
  encodeFileToBase64,
  formatAttachmentSize,
  MAX_FILE_BYTES,
  MAX_FILE_COUNT,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_COUNT,
  type UploadedAttachment,
} from "@/lib/attachments";
import { measureTextareaHeight } from "@/lib/caret-measure";
import { pinion } from "@/lib/client";
import { cn, truncate } from "@/lib/utils";
import {
  applyDirMention,
  applyFileMention,
  filterMentionEntries,
  mentionToken,
  normalizeMentionDir,
  parentMentionDir,
  splitMentionPath,
  type MentionEntry,
} from "@/lib/file-mentions";
import {
  filterSlashCommands,
  insertSlashCommand,
  slashQuery,
  type SlashCommand,
} from "@/lib/slash-commands";
import { useI18n } from "./I18nProvider";

export interface OutgoingImage {
  data: string;
  mimeType: string;
}

interface Props {
  streaming: boolean;
  aborting?: boolean;
  compacting: boolean;
  queueCounts: { steering: number; followUp: number };
  /** Extension commands, prompts and skills offered when the input starts with `/`. */
  commands?: SlashCommand[];
  /** Current session — needed to list the working directory for `@` mentions. */
  sessionId?: string;
  /** Fired when the input gains focus — the cue to start a sleeping pi process. */
  onIntent?: () => void;
  onSend: (text: string, images: OutgoingImage[], queueMode: "direct" | "steer" | "follow_up") => void;
  onAbort: () => void;
  disabled?: boolean;
  /**
   * Controls docked at the right of the footer, just before stop/send — the
   * session usage readout and the model picker live here, where the hand
   * already is. Their popovers open upward, so nothing is clipped.
   */
  footerControls?: ReactNode;
}

const MAX_MENU_ITEMS = 50;
const PARENT_PATH = "..";
const PARENT_ENTRY: MentionEntry = { name: PARENT_PATH, type: "dir", path: PARENT_PATH };

interface PendingFileItem {
  localId: string;
  name: string;
  size: number;
  status: "uploading" | "ready" | "error";
  attachment?: UploadedAttachment;
  error?: string;
}

const ACCEPTED_FILE_TYPES =
  "image/*,.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.ods,.csv,.tsv,.md,.markdown,.txt,.json,.yaml,.yml,.xml,.zip,.eprj,.eprj3,.sch,.pcb,.net,.bom,.c,.h,.py,.ts,.tsx,.js,.jsx";

export function Composer({
  streaming,
  aborting = false,
  compacting,
  queueCounts,
  commands = [],
  sessionId,
  onIntent,
  onSend,
  onAbort,
  disabled,
  footerControls,
}: Props) {
  const { t } = useI18n();
  const appearance = useAppearancePrefs();
  const smoothInput = appearance.motion !== "reduced" && appearance.smoothInput;
  const [text, setText] = useState("");
  const [sendGhost, setSendGhost] = useState<{ id: number; text: string } | null>(null);
  const ghostSeq = useRef(0);
  const ghostTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [cursor, setCursor] = useState(0);
  const [images, setImages] = useState<Array<OutgoingImage & { name?: string }>>([]);
  const [attachedFiles, setAttachedFiles] = useState<PendingFileItem[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const uploadSeqRef = useRef(0);
  const [queueMode, setQueueMode] = useState<"direct" | "steer" | "follow_up">("direct");
  const [activeIdx, setActiveIdx] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [files, setFiles] = useState<{
    dir: string;
    entries: MentionEntry[];
    loading: boolean;
    error: string | null;
  }>({ dir: "", entries: [], loading: false, error: null });
  const filesCache = useRef(new Map<string, MentionEntry[]>());
  const taRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useSmoothCaret(taRef, text);
  const fileRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // `/command-name` while it is still being typed; null once a space turns
  // the rest into the command's custom message (or when not in command position).
  const query = commands.length > 0 ? slashQuery(text) : null;
  const matches = useMemo(
    () => (query == null ? [] : filterSlashCommands(commands, query).slice(0, MAX_MENU_ITEMS)),
    [commands, query],
  );
  const menuOpen = query != null && !menuDismissed;

  // `@path` before the cursor browses the session working directory.
  const mention = sessionId ? mentionToken(text, cursor) : null;
  const mentionPath = mention ? splitMentionPath(mention.query) : null;
  const mentionDir = mentionPath?.dir ?? "";
  const mentionFilter = mentionPath?.filter ?? "";
  const mentionOpen = mention != null && !mentionDismissed;
  const normalizedDir = normalizeMentionDir(mentionDir);
  const filesLoading = files.loading || files.dir !== mentionDir;

  const mentionRows = useMemo<MentionEntry[]>(() => {
    if (!mentionOpen) return [];
    const base = files.dir === mentionDir ? files.entries : [];
    const filtered = filterMentionEntries(base, mentionFilter).slice(0, MAX_MENU_ITEMS);
    return normalizedDir && !mentionFilter ? [PARENT_ENTRY, ...filtered] : filtered;
  }, [mentionOpen, files, mentionDir, mentionFilter, normalizedDir]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, mentionDir, mentionFilter, mentionOpen]);

  useEffect(() => {
    if (!menuOpen && !mentionOpen) return;
    menuRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIdx, menuOpen, mentionOpen]);

  // One request per folder (cached); typing a filter never refetches.
  useEffect(() => {
    if (!mentionOpen || !sessionId) return;
    const cached = filesCache.current.get(mentionDir);
    if (cached) {
      setFiles({ dir: mentionDir, entries: cached, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setFiles({ dir: mentionDir, entries: [], loading: true, error: null });
    void (async () => {
      try {
        const data = await pinion.files.mentions(sessionId, mentionDir);
        if (cancelled) return;
        filesCache.current.set(mentionDir, data.entries);
        setFiles({ dir: mentionDir, entries: data.entries, loading: false, error: null });
      } catch (err) {
        if (cancelled) return;
        setFiles({
          dir: mentionDir,
          entries: [],
          loading: false,
          error: err instanceof Error ? err.message : "Could not list this folder",
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, mentionDir, sessionId]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    if (smoothInput) {
      const measured = measureTextareaHeight(ta, 200);
      if (measured != null) {
        ta.style.height = `${measured}px`;
        return;
      }
    }
    ta.style.height = "auto";
    ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
  }, [text, smoothInput]);

  useEffect(
    () => () => {
      if (ghostTimer.current) clearTimeout(ghostTimer.current);
    },
    [],
  );

  const uploadingCount = attachedFiles.filter((f) => f.status === "uploading").length;
  const readyAttachments = useMemo(
    () => attachedFiles.filter((f) => f.status === "ready" && f.attachment).map((f) => f.attachment!),
    [attachedFiles],
  );
  const canSend =
    (text.trim().length > 0 || images.length > 0 || readyAttachments.length > 0) &&
    uploadingCount === 0 &&
    !disabled &&
    !compacting;

  const accept = (command: SlashCommand) => {
    setText(insertSlashCommand(command.name));
    setMenuDismissed(false);
    taRef.current?.focus();
  };

  /** Folders navigate one level deeper; files complete the mention and close it. */
  const activateMention = (entry: MentionEntry) => {
    if (!mention) return;
    const isParent = entry.path === PARENT_PATH;
    const next =
      entry.type === "file"
        ? applyFileMention(text, mention, cursor, entry.path)
        : applyDirMention(text, mention, cursor, isParent ? parentMentionDir(mentionDir) : entry.path);
    setText(next.text);
    setCursor(next.cursor);
    setMentionDismissed(false);
    requestAnimationFrame(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus();
      try {
        ta.setSelectionRange(next.cursor, next.cursor);
      } catch {
        /* ignore */
      }
    });
  };

  const submit = () => {
    if (!canSend) return;
    const trimmed = text.trim();
    const composed = composeMessageWithAttachments(trimmed, readyAttachments);
    const mode = streaming ? (queueMode === "direct" ? "steer" : queueMode) : "direct";
    const ghostLabel =
      trimmed ||
      (readyAttachments.length > 0
        ? `[附件] ${readyAttachments.map((a) => a.name).join(", ")}`
        : "");
    if (smoothInput && ghostLabel) {
      const id = ++ghostSeq.current;
      setSendGhost({ id, text: truncate(ghostLabel.replace(/\s+/g, " "), 72) });
      if (ghostTimer.current) clearTimeout(ghostTimer.current);
      ghostTimer.current = setTimeout(() => {
        ghostTimer.current = null;
        setSendGhost(null);
      }, 280);
    }
    onSend(
      composed,
      images.map(({ data, mimeType }) => ({ data, mimeType })),
      mode,
    );
    setText("");
    setCursor(0);
    setImages([]);
    setAttachedFiles([]);
    setAttachError(null);
    setQueueMode("direct");
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const uploadDocumentFile = async (f: File) => {
    if (!sessionId) {
      setAttachError(`无法上传「${f.name}」：请先选择或创建会话`);
      return;
    }
    if (f.size === 0) {
      setAttachError(`「${f.name}」是空文件，无法附加`);
      return;
    }
    if (f.size > MAX_FILE_BYTES) {
      setAttachError(
        `「${f.name}」超过单个文件 ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB 上限（当前 ${formatAttachmentSize(f.size)}）`,
      );
      return;
    }

    const localId = `up_${++uploadSeqRef.current}_${Date.now()}`;
    setAttachedFiles((prev) => [
      ...prev,
      { localId, name: f.name, size: f.size, status: "uploading" },
    ]);

    try {
      const form = new FormData();
      form.append("file", f, f.name);
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`, {
        method: "POST",
        body: form,
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        data?: { attachment?: UploadedAttachment };
      } | null;
      if (!res.ok || !json?.ok || !json.data?.attachment) {
        throw new Error(json?.error || `上传失败（HTTP ${res.status}）`);
      }
      const attachment = json.data.attachment;
      setAttachedFiles((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, name: attachment.name, size: attachment.size, status: "ready", attachment }
            : item,
        ),
      );
      // Invalidate @ mention cache for `.eda-agent/uploads` so uploaded files show up immediately
      filesCache.current.delete(".eda-agent/uploads");
      filesCache.current.delete(".eda-agent");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setAttachedFiles((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "error", error: msg } : item,
        ),
      );
      setAttachError(`「${f.name}」上传失败：${msg}`);
    }
  };

  const handleIncomingFiles = async (rawList: FileList | File[] | null) => {
    if (!rawList) return;
    const incoming = Array.from(rawList);
    if (incoming.length === 0) return;
    setAttachError(null);

    const imageBatch: File[] = [];
    const docBatch: File[] = [];
    for (const f of incoming) {
      if (f.type.startsWith("image/")) imageBatch.push(f);
      else docBatch.push(f);
    }

    if (imageBatch.length > 0) {
      const remain = Math.max(0, MAX_IMAGE_COUNT - images.length);
      if (remain === 0) {
        setAttachError(`最多同时附加 ${MAX_IMAGE_COUNT} 张图片`);
      } else {
        const added: Array<OutgoingImage & { name?: string }> = [];
        for (const f of imageBatch.slice(0, remain)) {
          if (f.size > MAX_IMAGE_BYTES) {
            setAttachError(
              `图片「${f.name}」超过 ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB 上限`,
            );
            continue;
          }
          try {
            const b64 = await encodeFileToBase64(f);
            added.push({ data: b64, mimeType: f.type || "image/png", name: f.name });
          } catch (err) {
            setAttachError(`读取图片「${f.name}」失败：${err instanceof Error ? err.message : String(err)}`);
          }
        }
        if (added.length > 0) {
          setImages((prev) => [...prev, ...added].slice(0, MAX_IMAGE_COUNT));
        }
      }
    }

    if (docBatch.length > 0) {
      const remainDocs = Math.max(0, MAX_FILE_COUNT - attachedFiles.length);
      if (remainDocs === 0) {
        setAttachError(`最多同时附加 ${MAX_FILE_COUNT} 个文件`);
      } else {
        for (const f of docBatch.slice(0, remainDocs)) {
          void uploadDocumentFile(f);
        }
      }
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const pastedFiles: File[] = [];
    if (dt.files && dt.files.length > 0) {
      pastedFiles.push(...Array.from(dt.files));
    } else if (dt.items && dt.items.length > 0) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
    }
    if (pastedFiles.length > 0) {
      const plain = dt.getData("text/plain");
      if (!plain) e.preventDefault();
      void handleIncomingFiles(pastedFiles);
    }
  };

  const handleDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setDragActive(false);
    void handleIncomingFiles(e.dataTransfer.files);
  };

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="group/composer relative z-20 rounded-[22px]"
    >
      {dragActive && (
        <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center gap-2 rounded-[22px] border-2 border-dashed border-accent bg-panel/90 text-[13px] font-medium text-accent backdrop-blur-sm">
          <Upload size={16} />
          <span>{t("composer.dropHint")}</span>
        </div>
      )}
      {/* Dedicated glass surface leaf so `backdrop-filter` never creates a
          containing block for fixed popovers (e.g. ModelPicker's EffortSlider). */}
      <div
        aria-hidden="true"
        data-glass-glare=""
        className="glass-card pointer-events-none absolute inset-0 -z-10 rounded-[22px] border transition duration-200 group-focus-within/composer:border-line-focus/80 group-focus-within/composer:ring-4 group-focus-within/composer:ring-accent/15"
      />
      {menuOpen && (
        <div
          ref={menuRef}
          className="panel-pop glass-popover absolute inset-x-0 bottom-full z-50 mb-2 max-h-[280px] overflow-y-auto rounded-2xl border p-1.5"
        >
          <div className="flex items-center justify-between px-2.5 pb-1 pt-1.5">
            <span className="text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
              Slash commands
            </span>
            <span className="font-mono text-[10px] text-fg-faint">↑↓ navigate · Enter pick</span>
          </div>
          {matches.length === 0 ? (
            <div className="px-2.5 py-3 text-[12px] text-fg-subtle">No commands match “{query}”.</div>
          ) : (
            <div role="listbox" aria-label="Slash commands">
              {matches.map((c, i) => (
                <button
                  key={`${c.source}:${c.name}`}
                  type="button"
                  role="option"
                  aria-selected={i === activeIdx}
                  data-cmd-index={i}
                  onMouseEnter={() => setActiveIdx(i)}
                  onClick={() => accept(c)}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition",
                    i === activeIdx ? "bg-raised" : "hover:bg-raised/60",
                  )}
                >
                  <code className="shrink-0 font-mono text-[12px] text-accent">/{c.name}</code>
                  <span className="min-w-0 flex-1 truncate text-[11.5px] text-fg-subtle">
                    {c.description ?? ""}
                  </span>
                  <span className="shrink-0 rounded-full bg-raised px-1.5 py-px font-mono text-[10px] text-fg-subtle">
                    {c.source}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {mentionOpen && (
        <div
          ref={menuRef}
          className="panel-pop glass-popover absolute inset-x-0 bottom-full z-50 mb-2 max-h-[280px] overflow-y-auto rounded-2xl border p-1.5"
        >
          <div className="flex items-center justify-between gap-2 px-2.5 pb-1 pt-1.5">
            <span className="truncate text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
              Files · {normalizedDir ? `${normalizedDir}/` : "project root"}
            </span>
            <span className="shrink-0 font-mono text-[10px] text-fg-faint">
              {filesLoading ? "loading…" : "↑↓ navigate · Enter open"}
            </span>
          </div>
          {filesLoading ? (
            <div className="flex items-center gap-2 px-2.5 py-3 text-[12px] text-fg-subtle">
              <Loader2 size={12} className="animate-spin" /> Loading…
            </div>
          ) : files.error ? (
            <div className="px-2.5 py-3 text-[12px] text-warning-soft/90">{files.error}</div>
          ) : mentionRows.length === 0 ? (
            <div className="px-2.5 py-3 text-[12px] text-fg-subtle">
              {mentionFilter ? `Nothing matches “${mentionFilter}”.` : "Empty folder."}
            </div>
          ) : (
            <div role="listbox" aria-label="Files and folders">
              {mentionRows.map((entry, i) => {
                const isParent = entry.path === PARENT_PATH;
                return (
                  <button
                    key={entry.path}
                    type="button"
                    role="option"
                    aria-selected={i === activeIdx}
                    data-mention-path={entry.path}
                    onMouseEnter={() => setActiveIdx(i)}
                    onClick={() => activateMention(entry)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition",
                      i === activeIdx ? "bg-raised" : "hover:bg-raised/60",
                    )}
                  >
                    {isParent ? (
                      <CornerLeftUp size={13} className="shrink-0 text-fg-subtle" />
                    ) : entry.type === "dir" ? (
                      <Folder size={13} className="shrink-0 text-warning-soft/80" />
                    ) : (
                      <FileText size={13} className="shrink-0 text-fg-subtle" />
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg">
                      {isParent ? ".." : entry.name}
                      {entry.type === "dir" && !isParent ? "/" : ""}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {(images.length > 0 || attachedFiles.length > 0 || attachError) && (
        <div className="space-y-2 px-3 pt-3">
          {(images.length > 0 || attachedFiles.length > 0) && (
            <div className="flex flex-wrap items-center gap-2">
              {images.map((img, i) => (
                <div
                  key={`img-${i}`}
                  title={img.name ?? `image ${i + 1}`}
                  className="relative overflow-hidden rounded-lg border border-line-strong"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={img.name ?? `attachment ${i + 1}`}
                    className="h-14 w-14 object-cover"
                  />
                  <button
                    type="button"
                    onClick={() => setImages((arr) => arr.filter((_, j) => j !== i))}
                    className="absolute right-0.5 top-0.5 rounded-full bg-overlay/75 p-0.5 text-fg-secondary hover:text-primary-fg"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              {attachedFiles.map((item) => {
                const kind = item.attachment?.kind ?? (item.name.toLowerCase().endsWith(".pdf") ? "pdf" : "binary");
                const isPdf = kind === "pdf";
                const isOffice = kind === "office";
                const isArchive = kind === "archive";
                return (
                  <div
                    key={item.localId}
                    className={cn(
                      "flex max-w-[280px] items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11.5px]",
                      item.status === "error"
                        ? "border-danger/45 bg-danger/10 text-danger-soft"
                        : isPdf
                          ? "border-danger/30 bg-danger/[0.06] text-fg"
                          : "border-line-strong/80 bg-raised/70 text-fg",
                    )}
                  >
                    {item.status === "uploading" ? (
                      <Loader2 size={14} className="shrink-0 animate-spin text-accent" />
                    ) : item.status === "error" ? (
                      <AlertTriangle size={14} className="shrink-0 text-danger" />
                    ) : isOffice ? (
                      <FileSpreadsheet size={14} className="shrink-0 text-success" />
                    ) : isArchive ? (
                      <FileArchive size={14} className="shrink-0 text-warning" />
                    ) : (
                      <FileText
                        size={14}
                        className={cn("shrink-0", isPdf ? "text-danger" : "text-accent")}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium leading-tight">{item.name}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-fg-subtle">
                        <span className="font-mono">{formatAttachmentSize(item.size)}</span>
                        {item.status === "uploading" && <span>{t("composer.uploading")}</span>}
                        {item.status === "error" && (
                          <span className="truncate text-danger">{item.error}</span>
                        )}
                        {item.status === "ready" && item.attachment?.pageCount && (
                          <span className="font-mono">{item.attachment.pageCount} 页</span>
                        )}
                        {item.status === "ready" && item.attachment?.lineCount && (
                          <span className="font-mono">{item.attachment.lineCount} 行</span>
                        )}
                        {item.status === "ready" && item.attachment?.likelyScanned ? (
                          <span className="rounded bg-warning/20 px-1 py-px text-[9.5px] font-medium text-warning">
                            {t("composer.pdfScanned")}
                          </span>
                        ) : item.status === "ready" && item.attachment?.extractedMdRelPath ? (
                          <span className="inline-flex items-center gap-0.5 rounded bg-success/15 px-1 py-px text-[9.5px] font-medium text-success">
                            <CheckCircle2 size={9} />
                            {t("composer.pdfParsed")}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setAttachedFiles((prev) => prev.filter((f) => f.localId !== item.localId))
                      }
                      className="shrink-0 rounded-full p-0.5 text-fg-subtle transition hover:bg-panel hover:text-fg"
                    >
                      <X size={12} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {attachError && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11.5px] text-warning-soft">
              <span className="flex items-center gap-1.5">
                <AlertTriangle size={12} className="shrink-0" />
                {attachError}
              </span>
              <button
                type="button"
                onClick={() => setAttachError(null)}
                className="shrink-0 rounded p-0.5 hover:bg-warning/20"
              >
                <X size={12} />
              </button>
            </div>
          )}
        </div>
      )}
      <div className="relative">
        {sendGhost && (
          <div
            key={sendGhost.id}
            aria-hidden="true"
            className="composer-send-ghost glass-pill pointer-events-none absolute -top-2 right-4 z-30 max-w-[70%] truncate rounded-2xl border border-accent/40 bg-accent/[0.12] px-3 py-1.5 text-[12.5px] font-medium text-fg"
          >
            {sendGhost.text}
          </div>
        )}
        <textarea
          ref={taRef}
          onFocus={() => onIntent?.()}
          onPaste={handlePaste}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCursor(e.target.selectionStart ?? e.target.value.length);
            setMenuDismissed(false);
            setMentionDismissed(false);
          }}
          onSelect={(e) => setCursor(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (mentionOpen && mentionRows.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % mentionRows.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + mentionRows.length) % mentionRows.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                activateMention(mentionRows[Math.min(activeIdx, mentionRows.length - 1)]);
                return;
              }
            }
            if (mentionOpen && e.key === "Escape") {
              // Cancel the picker, but keep the `@` the user typed.
              e.preventDefault();
              setMentionDismissed(true);
              return;
            }
            if (menuOpen && matches.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % matches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + matches.length) % matches.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                accept(matches[Math.min(activeIdx, matches.length - 1)]);
                return;
              }
            }
            if (menuOpen && e.key === "Escape") {
              e.preventDefault();
              setMenuDismissed(true);
              return;
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          rows={1}
          placeholder={
            streaming ? t("composer.placeholderStreaming") : t("composer.placeholderIdle")
          }
          className={cn(
            "max-h-[200px] w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-[14px] leading-relaxed text-fg placeholder:text-fg-faint focus:outline-none",
            smoothInput && "composer-textarea-smooth",
          )}
        />
        <span ref={caretRef} aria-hidden="true" className="composer-caret" />
      </div>
      <div className="flex flex-wrap items-center gap-2 px-3 pb-3 pt-1">
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          className="btn-press inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-fg-subtle transition hover:bg-raised hover:text-fg-secondary"
          title={t("composer.attachFiles")}
          aria-label={t("composer.attachFiles")}
        >
          <Paperclip size={16} />
        </button>
        <input
          ref={fileRef}
          type="file"
          accept={ACCEPTED_FILE_TYPES}
          multiple
          className="hidden"
          onChange={(e) => {
            void handleIncomingFiles(e.target.files);
            e.target.value = "";
          }}
        />
        {streaming && (
          <div className="flex items-center gap-1 rounded-lg bg-raised/80 p-0.5 text-[11.5px]">
            {(
              [
                ["direct", t("composer.steer")],
                ["follow_up", t("composer.followUp")],
              ] as const
            ).map(([v, label]) => (
              <button
                key={v}
                onClick={() => setQueueMode(v)}
                className={cn(
                  "rounded-md px-2 py-1 font-medium transition",
                  queueMode === v
                    ? "bg-active text-fg"
                    : "text-fg-subtle hover:text-fg-secondary",
                )}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        {(queueCounts.steering > 0 || queueCounts.followUp > 0) && (
          <span className="text-[11px] text-fg-subtle">
            {queueCounts.steering > 0 && t("composer.steeringCount", { count: queueCounts.steering })}
            {queueCounts.steering > 0 && queueCounts.followUp > 0 && " · "}
            {queueCounts.followUp > 0 && t("composer.queuedCount", { count: queueCounts.followUp })}
          </span>
        )}
        <div className="ml-auto flex items-center gap-2">
          {footerControls}
          {(streaming || aborting) && (
            <button
              onClick={onAbort}
              title={aborting ? t("action.stopping") : t("action.stop")}
              className={cn(
                "btn-press flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition",
                aborting
                  ? "border-danger/50 bg-danger/20 text-danger-soft hover:bg-danger/30"
                  : "border-danger/30 bg-danger/10 text-danger-soft hover:bg-danger/20",
              )}
            >
              {aborting ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Square size={13} className="fill-current" />
              )}
              {aborting ? t("action.stopping") : t("action.stop")}
            </button>
          )}
          <button
            onClick={submit}
            disabled={!canSend}
            className={cn(
              "btn-press flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-[13px] font-medium transition",
              canSend
                ? "bg-primary text-primary-fg shadow-[0_4px_14px_-4px_var(--pinion-shadow-color)] hover:bg-primary-hover"
                : "cursor-not-allowed border border-line/80 bg-raised/70 text-fg-faint",
            )}
          >
            {compacting ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
            {t("action.send")}
          </button>
        </div>
      </div>
    </div>
  );
}
