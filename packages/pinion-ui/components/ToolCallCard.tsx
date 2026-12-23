"use client";

import { useEffect, useRef, useState } from "react";
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  CircleDashed,
  FileArchive,
  Loader2,
  Terminal,
  TriangleAlert,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { useSmoothText, useStreamFadeReveal } from "@/hooks/useSmoothStream";
import { cn } from "@/lib/utils";
import { isTruncatedMessage, type AgentMessage, type ToolCallContent } from "@/lib/control/types";
import { useI18n } from "./I18nProvider";
import { toolLabelZh } from "@/lib/tool-labels";
import { Markdown } from "./Markdown";
import { canParsePcbPayload, isPcbToolName, PcbChatToolCard } from "./pcb/PcbChatToolCard";

function formatArgs(args: Record<string, unknown>): string {
  try {
    const s = JSON.stringify(args, null, 2);
    return s.length > 4000 ? s.slice(0, 4000) + "\n…(truncated)" : s;
  } catch {
    return String(args);
  }
}

function toolSummary(name: string, args: Record<string, unknown>): string {
  const a = args as Record<string, unknown>;
  if (name === "read" && typeof a.path === "string") return a.path;
  if ((name === "write" || name === "edit") && typeof a.path === "string") return a.path;
  if (name === "bash" && typeof a.command === "string") return String(a.command).slice(0, 90);
  const keys = Object.keys(a);
  if (!keys.length) return "";
  const first = a[keys[0]];
  if (typeof first === "string") return first.slice(0, 90);
  return "";
}

type ResultImage = { type: "image"; data: string; mimeType: string };

function imageSrc(img: ResultImage): string {
  return "data:" + (img.mimeType || "image/png") + ";base64," + img.data;
}

type OffloadMeta = { path: string; original_bytes?: number; total_lines?: number };

function extractOffloadMeta(text: string): OffloadMeta | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.includes('"_offloaded"')) return null;
  try {
    const parsed = JSON.parse(trimmed) as {
      _offloaded?: { path?: unknown; original_bytes?: unknown; total_lines?: unknown };
    };
    const off = parsed?._offloaded;
    if (!off || typeof off.path !== "string" || !off.path) return null;
    return {
      path: off.path,
      original_bytes: typeof off.original_bytes === "number" ? off.original_bytes : undefined,
      total_lines: typeof off.total_lines === "number" ? off.total_lines : undefined,
    };
  } catch {
    return null;
  }
}

function extractOffloadMetas(texts: string[]): OffloadMeta[] {
  const seen = new Set<string>();
  const out: OffloadMeta[] = [];
  for (const text of texts) {
    const meta = extractOffloadMeta(text);
    if (meta && !seen.has(meta.path)) {
      seen.add(meta.path);
      out.push(meta);
    }
  }
  return out;
}

export function ToolCallCard({
  call,
  result,
  liveText,
  defaultOpen = false,
  onExpand,
}: {
  call: ToolCallContent;
  result?: AgentMessage | null;
  liveText?: string | null;
  defaultOpen?: boolean;
  onExpand?: (el: HTMLElement | null) => void;
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const [zoom, setZoom] = useState<number | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  /** Once the user folds or unfolds the card, stop deciding for them. */
  const userToggled = useRef(false);
  const isError = result != null && (result as { isError?: boolean }).isError === true;
  const running = !result && liveText !== undefined;
  const summary = toolSummary(call.name, call.arguments ?? {});
  /** 汉化对照只在中文模式启用；英文模式保持原始工具名不变。 */
  const zhLabel = locale === "zh-CN" ? toolLabelZh(call.name) : undefined;

  const resultBlocks = (result as {
    content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
  } | null)?.content ?? [];

  const resultImages = resultBlocks.filter(
    (b): b is ResultImage => b?.type === "image" && typeof b.data === "string" && b.data.length > 0,
  );

  const resultTextBlocks = resultBlocks
    .filter((b) => typeof b?.text === "string")
    .map((b) => String(b.text ?? ""));

  // Prefer finalized `result` over stale `liveText`; separate full text (for structured JSON parsing,
  // PCB card rendering, and per-block _offloaded extraction) from truncated <pre> display text.
  const rawResultText = result ? resultTextBlocks.join("\n") : (liveText ?? "");

  const resultText =
    rawResultText.length > 6000 ? rawResultText.slice(0, 6000) + "\n…(truncated)" : rawResultText;

  const pcbPayloadText = (() => {
    if (running || isError || !isPcbToolName(call.name)) return null;
    if (canParsePcbPayload(rawResultText)) return rawResultText;
    for (const blk of resultTextBlocks) {
      if (canParsePcbPayload(blk)) return blk;
    }
    return null;
  })();

  const isPcbCard = pcbPayloadText !== null;
  const offloadMetas = (() => {
    if (running) return [];
    const all = extractOffloadMetas(
      resultTextBlocks.length > 0 ? resultTextBlocks : rawResultText ? [rawResultText] : [],
    );
    if (!isPcbCard) return all;
    // Exclude the offload path already rendered inside PcbChatToolCard, keeping any additional receipts
    const pcbOwnOffload = pcbPayloadText ? extractOffloadMeta(pcbPayloadText)?.path : undefined;
    return pcbOwnOffload ? all.filter((m) => m.path !== pcbOwnOffload) : all;
  })();

  // A rendered schematic or PCB review card is worth looking at right away, so it
  // opens itself — unless the user already decided.
  useEffect(() => {
    if (!userToggled.current && (resultImages.length > 0 || isPcbCard)) setOpen(true);
  }, [resultImages.length, isPcbCard]);

  useEffect(() => {
    if (zoom === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom]);

  const truncated = isTruncatedMessage(result);

  return (
    <div
      ref={cardRef}
      className={cn(
        "overflow-hidden rounded-xl border text-left transition duration-200",
        running &&
          "glass-subtle thinking-shimmer tool-running-bar border-accent/40 shadow-[0_6px_20px_-10px_var(--pinion-accent)]",
        !running &&
          (isError
            ? "glass-subtle border-danger/35 bg-danger-surface/65"
            : "glass-subtle hover:border-line-strong"),
      )}
    >
      <button
        onClick={() => {
          userToggled.current = true;
          const next = !open;
          setOpen(next);
          if (next) onExpand?.(cardRef.current);
        }}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left transition hover:bg-raised/45"
      >
        <span
          className={cn(
            "flex h-6 w-6 shrink-0 items-center justify-center rounded-lg",
            running
              ? "bg-accent/15 text-accent"
              : isError
                ? "bg-danger/15 text-danger"
                : result
                  ? "bg-success/12 text-success"
                  : "bg-raised text-fg-secondary",
          )}
        >
          {running ? (
            <Loader2 size={13} className="animate-spin" />
          ) : isError ? (
            <XCircle size={13} />
          ) : result ? (
            <CheckCircle2 size={13} />
          ) : (
            <Wrench size={13} />
          )}
        </span>
        {/* Both parts are flex items so the summary can actually shrink; an
            inline truncate span overflowed the card on narrow screens. */}
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            title={zhLabel ? `${zhLabel}（${call.name}）` : call.name}
            className={cn(
              "max-w-[60%] shrink-0 truncate rounded-md border border-line/70 bg-panel/90 px-1.5 py-0.5 text-[11.5px] font-medium text-fg",
              zhLabel ? "tool-name-zh" : "font-mono",
            )}
          >
            {zhLabel ?? call.name}
          </span>
          {zhLabel && (
            <span className="hidden max-w-[30%] shrink-0 truncate font-mono text-[10.5px] text-fg-faint lg:inline">
              {call.name}
            </span>
          )}
          {summary && (
            <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-fg-muted">
              {summary}
            </span>
          )}
        </span>
        {running && (
          <span className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-[10.5px] font-medium text-accent">
            {t("tool.running")}
          </span>
        )}
        <ChevronDown
          size={14}
          className={cn("shrink-0 text-fg-subtle transition-transform duration-200", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="expand-reveal border-t border-line/75 bg-panel/80 px-3.5 py-3">
          {truncated && (
            <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-[11.5px] text-warning-soft">
              <TriangleAlert size={12} className="mt-0.5 shrink-0" />
              <span>{t("tool.truncated")}</span>
            </div>
          )}
          <div className="mb-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
            {t("tool.arguments")}
          </div>
          <pre className="overflow-x-auto rounded-lg border border-line/70 bg-code p-2.5 font-mono text-[11.5px] leading-relaxed text-fg-secondary">
            {formatArgs(call.arguments ?? {})}
          </pre>
          {(resultText || resultImages.length > 0 || running) && (
            <>
              <div className="mb-1.5 mt-3 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
                {running && !result ? t("tool.liveOutput") : t("tool.result")}
              </div>
              {isPcbCard && pcbPayloadText && (
                <PcbChatToolCard
                  toolName={call.name}
                  resultText={pcbPayloadText}
                  previewSrc={resultImages[0] ? imageSrc(resultImages[0]) : undefined}
                  onOpenImage={resultImages[0] ? () => setZoom(0) : undefined}
                />
              )}
              {resultImages.length > 0 && !isPcbCard && (
                <div className="mb-2 space-y-2">
                  {resultImages.map((img, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => setZoom(idx)}
                      title={t("tool.previewTitle")}
                      className="block w-full overflow-hidden rounded-lg border border-line-strong/80 bg-code transition hover:border-primary/60"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={imageSrc(img)}
                        alt={call.name + " image " + (idx + 1)}
                        className="max-h-96 w-full object-contain"
                      />
                    </button>
                  ))}
                </div>
              )}
              {offloadMetas.length > 0 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {offloadMetas.map((meta) => (
                    <div
                      key={meta.path}
                      className="inline-flex flex-wrap items-center gap-1.5 rounded-lg border border-line bg-raised/70 px-2.5 py-1 font-mono text-[11px] text-fg-secondary"
                    >
                      <FileArchive size={12} className="shrink-0 text-accent" />
                      <span>上下文卸载 → {meta.path}</span>
                      {meta.original_bytes !== undefined && (
                        <span className="text-fg-muted">
                          ({(meta.original_bytes / 1024).toFixed(1)} KB
                          {meta.total_lines !== undefined ? ` · ${meta.total_lines} 行` : ""})
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {(resultText || running) && (
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-app/80 p-2.5 font-mono text-[11.5px] leading-relaxed text-fg-secondary">
                  {resultText || <span className="text-fg-faint">…</span>}
                </pre>
              )}
            </>
          )}
        </div>
      )}
      {/* In-page preview: a data: URL cannot be opened in a new tab (Chromium
          blocks top-level data: navigation), so enlarge it here instead. */}
      {zoom !== null && resultImages[zoom] && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("tool.closePreview")}
          className="modal-scrim-in glass-scrim fixed inset-0 z-[70] flex items-center justify-center p-4"
          onClick={() => setZoom(null)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={imageSrc(resultImages[zoom])}
            alt={call.name + " image " + (zoom + 1)}
            className="modal-glass-in max-h-full max-w-full rounded-xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
          <button
            type="button"
            onClick={() => setZoom(null)}
            aria-label={t("tool.closePreview")}
            className="absolute right-4 top-4 rounded-lg bg-raised p-2 text-fg-secondary transition hover:bg-active hover:text-fg"
          >
            <X size={16} />
          </button>
        </div>
      )}
    </div>
  );
}

export function ThinkingBlock({
  text,
  streaming,
  onExpand,
}: {
  text: string;
  streaming?: boolean;
  onExpand?: (el: HTMLElement | null) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const cardRef = useRef<HTMLDivElement>(null);
  const { text: shown, active } = useSmoothText(text, Boolean(streaming));
  const bodyRef = useRef<HTMLDivElement>(null);
  useStreamFadeReveal(bodyRef, shown, active && open);
  const preview = shown.replace(/\s+/g, " ").slice(0, 110);
  return (
    <div
      ref={cardRef}
      className={cn(
        "glass-subtle overflow-hidden rounded-xl border transition-colors duration-200",
        streaming
          ? "thinking-shimmer border-accent-2/40 bg-accent-2/[0.08]"
          : "border-accent-2/25 bg-accent-2/[0.05] hover:border-accent-2/40",
      )}
    >
      <button
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onExpand?.(cardRef.current);
        }}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-accent-2/90 transition hover:bg-accent-2/[0.07]"
      >
        {streaming ? (
          <Loader2 size={12} className="shrink-0 animate-spin" />
        ) : (
          <Brain size={12} className="shrink-0" />
        )}
        <span className="shrink-0 font-medium">
          {streaming ? t("tool.thinking") : t("tool.reasoning")}
        </span>
        {!open && <span className="min-w-0 truncate text-accent-2/55">{preview}</span>}
        <ChevronDown
          size={13}
          className={cn("ml-auto shrink-0 text-accent-2/70 transition-transform duration-200", open && "rotate-180")}
        />
      </button>
      {open && (
        <div className="expand-reveal border-t border-accent-2/15 bg-panel/60 px-3.5 py-2.5 text-[12.5px] leading-relaxed text-fg-muted">
          <div ref={bodyRef} className="border-l-2 border-accent-2/30 pl-3">
            <Markdown text={shown} />
          </div>
        </div>
      )}
    </div>
  );
}

export function BashExecutionBlock({
  message,
  onExpand,
}: {
  message: AgentMessage;
  onExpand?: (el: HTMLElement | null) => void;
}) {
  const m = message as unknown as {
    command: string;
    output: string;
    exitCode: number;
    truncated?: boolean;
  };
  const [open, setOpen] = useState(true);
  const cardRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={cardRef} className="overflow-hidden rounded-xl border border-line bg-code">
      <button
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) onExpand?.(cardRef.current);
        }}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-raised/30"
      >
        <Terminal size={13} className="shrink-0 text-fg-muted" />
        <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg-secondary">
          $ {m.command}
        </code>
        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 font-mono text-[10.5px]",
            m.exitCode === 0 ? "bg-success/10 text-success" : "bg-danger/10 text-danger",
          )}
        >
          {m.exitCode === 0 ? "exit 0" : "exit " + m.exitCode}
        </span>
        <ChevronDown size={13} className={cn("shrink-0 text-fg-subtle transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <pre className="expand-reveal max-h-80 overflow-auto whitespace-pre-wrap break-words border-t border-line/70 px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-fg-muted">
          {m.output || <span className="text-fg-faint">(no output)</span>}
          {m.truncated && <span className="text-warning/80">{"\n…(truncated)"}</span>}
        </pre>
      )}
    </div>
  );
}

export function PendingBadge() {
  const { t } = useI18n();
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line-strong/60 bg-raised/60 px-2.5 py-1 text-[11px] text-fg-muted">
      <CircleDashed size={11} className="streaming-dot" />
      {t("tool.working")}
    </span>
  );
}
