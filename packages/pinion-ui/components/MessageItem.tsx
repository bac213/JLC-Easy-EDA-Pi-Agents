"use client";

import { memo, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Compass,
  FileArchive,
  FileSpreadsheet,
  FileText,
  Info,
  Undo2,
  User,
  Zap,
} from "lucide-react";
import { useSmoothText, useStreamFadeReveal } from "@/hooks/useSmoothStream";
import {
  parseAdvisorReviewMessage,
  type AdvisorReviewCardView,
} from "@/lib/advisorCard";
import { parseAttachedFilesFromMessage } from "@/lib/attachments";
import { rawFileUrl } from "@/lib/file-browser";
import {
  extractCotPlanBlocks,
  hasUnclosedCotPlanTag,
  parseCotCircuitBreakerMessage,
} from "@/lib/cotPlan";
import { splitMarkdownBlocks } from "@/lib/markdown-blocks";
import { cn } from "@/lib/utils";
import type { AgentMessage, AssistantMessage, ToolCallContent } from "@/lib/control/types";
import { Markdown } from "./Markdown";
import { BashExecutionBlock, ThinkingBlock, ToolCallCard } from "./ToolCallCard";

const StableMarkdownBlock = memo(function StableMarkdownBlock({ text }: { text: string }) {
  return <Markdown text={text} />;
});

function AdvisorReviewCard({
  view,
  onExpand,
  settled,
}: {
  view: AdvisorReviewCardView;
  onExpand?: (el: HTMLElement | null) => void;
  settled?: boolean;
}) {
  const [open, setOpen] = useState(view.defaultOpen);
  const cardRef = useRef<HTMLDivElement>(null);

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev;
      if (next) onExpand?.(cardRef.current);
      return next;
    });
  };

  const isErrorNotice =
    view.variant === "notice" &&
    (view.outcome === "model_unavailable" ||
      view.outcome === "timed_out" ||
      view.outcome === "context_overflow" ||
      view.outcome === "provider_error");

  const shellCls =
    view.variant === "ok"
      ? "border-emerald-500/30 bg-emerald-500/[0.06]"
      : view.variant === "advice"
        ? "border-indigo-500/35 bg-indigo-500/[0.07]"
        : isErrorNotice
          ? "border-warning/35 bg-warning/[0.06]"
          : "border-line-strong/80 bg-panel/60";

  const titleCls =
    view.variant === "ok"
      ? "text-emerald-600 dark:text-emerald-400"
      : view.variant === "advice"
        ? "text-indigo-600 dark:text-indigo-300"
        : isErrorNotice
          ? "text-warning"
          : "text-fg-muted";

  const pillCls =
    view.variant === "ok"
      ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
      : view.variant === "advice"
        ? "border-indigo-500/30 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
        : isErrorNotice
          ? "border-warning/25 bg-warning/10 text-warning"
          : "border-line-strong/70 bg-raised/70 text-fg-muted";

  const bodyDividerCls =
    view.variant === "ok"
      ? "border-emerald-500/20"
      : view.variant === "advice"
        ? "border-indigo-500/20"
        : isErrorNotice
          ? "border-warning/20"
          : "border-line/70";

  return (
    <div
      ref={cardRef}
      data-custom-type="eda.advisor.review"
      data-advisor-outcome={view.outcome}
      data-advisor-variant={view.variant}
      className={cn(
        "fade-up overflow-hidden rounded-xl border text-[12.5px] transition-colors",
        shellCls,
        settled && "chat-msg-settled",
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left transition hover:bg-white/[0.03]"
      >
        <div className={cn("flex min-w-0 flex-wrap items-center gap-1.5", titleCls)}>
          {view.variant === "ok" ? (
            <CheckCircle2 size={14} className="shrink-0" />
          ) : view.variant === "advice" ? (
            <Compass size={14} className="shrink-0" />
          ) : isErrorNotice ? (
            <AlertTriangle size={14} className="shrink-0" />
          ) : (
            <Info size={14} className="shrink-0" />
          )}
          <span className="font-medium">{view.title}</span>
          <span className={cn("rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium", pillCls)}>
            {view.triggerLabel}
          </span>
          {view.modelLabel && (
            <span className="max-w-[220px] truncate rounded-md border border-line-strong/60 bg-panel/65 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted">
              {view.modelLabel}
            </span>
          )}
          {view.variant === "advice" && view.durationLabel && (
            <span className="font-mono text-[10.5px] text-fg-subtle">{view.durationLabel}</span>
          )}
          {view.variant === "advice" && view.tokenStatsLabel && (
            <span className="font-mono text-[10.5px] text-fg-subtle">{view.tokenStatsLabel}</span>
          )}
        </div>
        <ChevronDown
          size={14}
          className={cn(
            "shrink-0 text-fg-subtle transition-transform duration-150",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div className={cn("border-t px-3.5 py-2.5", bodyDividerCls)}>
          {view.metrics.length > 0 && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-fg-subtle">
              {view.modelLabel && (
                <span className="rounded-md border border-line-strong/60 bg-panel/70 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted">
                  {view.modelLabel}
                </span>
              )}
              <span className="rounded-md border border-line-strong/60 bg-panel/70 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted">
                trigger: {view.triggerReason}
              </span>
              {view.metrics.map((metric, idx) => (
                <span
                  key={idx}
                  className="rounded-md border border-line-strong/60 bg-panel/70 px-1.5 py-0.5 font-mono text-[10.5px] text-fg-muted"
                >
                  {metric}
                </span>
              ))}
            </div>
          )}
          {view.adviceText ? (
            <div className="min-w-0 text-[12.5px] leading-relaxed text-fg">
              <Markdown text={view.adviceText} />
            </div>
          ) : (
            <div className="text-[11.5px] text-fg-subtle">
              {view.variant === "ok"
                ? "顾问巡检未发现实质风险或策略偏航，主模型可继续当前执行。"
                : "无附加说明。"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function StreamingActiveTail({ text, streaming }: { text: string; streaming: boolean }) {
  const { text: shown, active } = useSmoothText(text, streaming);
  const tailRef = useRef<HTMLDivElement>(null);
  useStreamFadeReveal(tailRef, shown, active);

  return (
    <div ref={tailRef} className="min-w-0">
      <Markdown text={shown} />
      {active && (
        <span className="streaming-caret ml-1 inline-block h-[1.05em] w-[2px] translate-y-[2px] rounded-full bg-accent shadow-[0_0_8px_var(--pinion-accent)]" />
      )}
    </div>
  );
}

function StreamingMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const split = useMemo(
    () => (streaming ? splitMarkdownBlocks(text) : null),
    [streaming, text],
  );

  // Settled historical messages bypass block splitting, smooth pacing, and CSS
  // highlights completely for instant zero-overhead rendering.
  if (!streaming || !split) {
    return (
      <div className="min-w-0 text-fg">
        <Markdown text={text} />
      </div>
    );
  }

  return (
    <div className="min-w-0 space-y-2.5 text-fg">
      {split.stable.map((block, idx) => (
        <StableMarkdownBlock key={idx} text={block} />
      ))}
      <StreamingActiveTail key={split.stable.length} text={split.active} streaming={true} />
    </div>
  );
}

function userText(m: AgentMessage): { text: string; hasImage: boolean } {
  const c = (m as { content?: unknown }).content;
  if (typeof c === "string") return { text: c, hasImage: false };
  if (Array.isArray(c)) {
    const parts: string[] = [];
    let hasImage = false;
    for (const b of c as Array<{ type?: string; text?: string }>) {
      if (typeof b === "string") parts.push(b);
      else if (b?.type === "text") parts.push(String(b.text ?? ""));
      else if (b?.type === "image") hasImage = true;
    }
    return { text: parts.join(""), hasImage };
  }
  return { text: "", hasImage: false };
}

export interface MessageItemProps {
  message: AgentMessage;
  messageIndex?: number;
  sessionId?: string;
  toolResults: Map<string, AgentMessage>;
  toolLive: Record<string, { name: string; text: string }>;
  streaming?: boolean;
  canRewind?: boolean;
  onRewindMessage?: (
    index: number,
    message: AgentMessage,
    mode: "before" | "error_recovery",
  ) => void;
  /** Legacy callback prop kept for direct callers/tests. */
  onRewind?: (mode: "before" | "error_recovery") => void;
  onBlockExpand?: (el: HTMLElement | null) => void;
  /** Whether image/PCB tool cards inside this row should auto-expand. */
  autoExpandMedia?: boolean;
  /** Apply offscreen CSS containment on settled non-tail historical rows. */
  settled?: boolean;
}

function areMessageItemPropsEqual(prev: MessageItemProps, next: MessageItemProps): boolean {
  if (
    prev.message !== next.message ||
    prev.messageIndex !== next.messageIndex ||
    prev.sessionId !== next.sessionId ||
    prev.streaming !== next.streaming ||
    prev.canRewind !== next.canRewind ||
    prev.onRewindMessage !== next.onRewindMessage ||
    prev.onRewind !== next.onRewind ||
    prev.onBlockExpand !== next.onBlockExpand ||
    prev.autoExpandMedia !== next.autoExpandMedia ||
    prev.settled !== next.settled
  ) {
    return false;
  }

  const role = (next.message as { role?: string }).role ?? "unknown";
  if (role === "user" || role === "bashExecution" || role === "custom") {
    return true;
  }

  if (role === "toolResult") {
    const id = String((next.message as { toolCallId?: unknown }).toolCallId ?? "");
    if (!id) return true;
    return prev.toolResults.has(id) === next.toolResults.has(id);
  }

  if (role === "assistant") {
    if (prev.toolResults === next.toolResults && prev.toolLive === next.toolLive) {
      return true;
    }
    const blocks = (next.message as AssistantMessage).content ?? [];
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.type !== "toolCall") continue;
      if (prev.toolResults.get(b.id) !== next.toolResults.get(b.id)) {
        return false;
      }
      const prevLive = prev.toolLive[b.id];
      const nextLive = next.toolLive[b.id];
      if (prevLive !== nextLive && (prevLive?.text !== nextLive?.text || prevLive?.name !== nextLive?.name)) {
        return false;
      }
    }
    return true;
  }

  return prev.toolResults === next.toolResults && prev.toolLive === next.toolLive;
}

export const MessageItem = memo(function MessageItem({
  message,
  messageIndex,
  sessionId,
  toolResults,
  toolLive,
  streaming,
  canRewind,
  onRewindMessage,
  onRewind,
  onBlockExpand,
  autoExpandMedia = true,
  settled = false,
}: MessageItemProps) {
  const role = (message as { role?: string }).role ?? "unknown";
  const allowRewind =
    !streaming &&
    Boolean(onRewind || (canRewind && onRewindMessage && typeof messageIndex === "number"));

  const triggerRewind = (mode: "before" | "error_recovery") => {
    if (onRewind) {
      onRewind(mode);
    } else if (onRewindMessage && typeof messageIndex === "number") {
      onRewindMessage(messageIndex, message, mode);
    }
  };

  if (role === "user") {
    const { text, hasImage } = userText(message);
    const { bodyText, attachments } = parseAttachedFilesFromMessage(text);
    return (
      <div className={cn("msg-user-enter group flex justify-end", settled && "chat-msg-settled")}>
        <div
          data-glass-glare=""
          className="glass-subtle max-w-[82%] rounded-2xl rounded-br-sm border border-accent/30 bg-accent/[0.09] px-4 py-3 shadow-[0_6px_22px_-10px_var(--pinion-shadow-color)] transition duration-200 hover:border-accent/45"
        >
          <div className="mb-1 flex items-center justify-end gap-2 text-[11px] font-medium text-fg-subtle">
            {allowRewind && (
              <button
                type="button"
                onClick={() => triggerRewind("before")}
                title="回退会话到此消息之前（移除此条及后续所有记录）"
                className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] text-fg-subtle opacity-0 transition hover:bg-panel hover:text-fg group-hover:opacity-100 focus:opacity-100"
              >
                <Undo2 size={11} />
                回退至此之前
              </button>
            )}
            <span className="inline-flex items-center gap-1 text-accent/85">
              <User size={11} />
              You
            </span>
          </div>
          {bodyText && (
            <div className="whitespace-pre-wrap text-[14px] leading-relaxed text-fg">{bodyText}</div>
          )}
          {attachments.length > 0 && (
            <div className={cn("flex flex-wrap gap-1.5", bodyText && "mt-2")}>
              {attachments.map((att, idx) => {
                const isPdf = att.kind === "pdf";
                const isOffice = att.kind === "office";
                const isArchive = att.kind === "archive";
                const href = sessionId ? rawFileUrl(sessionId, att.relPath) : undefined;
                const inner = (
                  <>
                    {isOffice ? (
                      <FileSpreadsheet size={13} className="shrink-0 text-success" />
                    ) : isArchive ? (
                      <FileArchive size={13} className="shrink-0 text-warning" />
                    ) : (
                      <FileText
                        size={13}
                        className={cn("shrink-0", isPdf ? "text-danger" : "text-accent")}
                      />
                    )}
                    <span className="max-w-[200px] truncate font-medium text-fg">{att.name}</span>
                    <span className="font-mono text-[10px] text-fg-subtle">
                      {[
                        att.pageCount ? `${att.pageCount}p` : null,
                        att.lineCount ? `${att.lineCount}L` : null,
                        att.sizeLabel ?? null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                    {att.likelyScanned && (
                      <span className="rounded bg-warning/20 px-1 py-px text-[9.5px] text-warning">
                        扫描件
                      </span>
                    )}
                  </>
                );
                const chipCls =
                  "inline-flex items-center gap-1.5 rounded-lg border border-line-strong/80 bg-panel/80 px-2 py-1 text-[11.5px] transition hover:border-accent/50 hover:bg-raised";
                return href ? (
                  <a
                    key={`${att.relPath}-${idx}`}
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={att.relPath}
                    className={chipCls}
                  >
                    {inner}
                  </a>
                ) : (
                  <span key={`${att.relPath}-${idx}`} title={att.relPath} className={chipCls}>
                    {inner}
                  </span>
                );
              })}
            </div>
          )}
          {hasImage && (
            <div className="mt-1.5 text-[11px] text-fg-subtle">+ attached image(s)</div>
          )}
        </div>
      </div>
    );
  }

  if (role === "assistant") {
    const m = message as AssistantMessage;
    const blocks = m.content ?? [];
    const texts = blocks.filter((b) => b.type === "text");
    const thinkings = blocks.filter((b) => b.type === "thinking");
    const calls = blocks.filter((b) => b.type === "toolCall") as ToolCallContent[];
    const extractedTexts: Array<{ text: string; keyIdx: number; isTail: boolean }> = [];
    const extractedCotPlans: string[] = [];
    let cotPlanStreaming = false;
    for (let i = 0; i < texts.length; i++) {
      const rawText = texts[i]!.type === "text" ? texts[i]!.text : "";
      const isTailBlock = Boolean(streaming && i === texts.length - 1 && calls.length === 0);
      const { visibleText, cotPlans } = extractCotPlanBlocks(rawText, isTailBlock);
      if (cotPlans.length > 0) {
        extractedCotPlans.push(...cotPlans);
        if (isTailBlock && !visibleText.trim() && hasUnclosedCotPlanTag(rawText)) {
          cotPlanStreaming = true;
        }
      }
      if (visibleText.trim()) {
        extractedTexts.push({ text: visibleText, keyIdx: i, isTail: i === texts.length - 1 });
      }
    }
    const mergedCotPlan = extractedCotPlans.join("\n\n");
    const errText =
      typeof m.errorMessage === "string" && m.errorMessage.trim()
        ? m.errorMessage.trim()
        : m.stopReason === "error"
          ? "模型调用返回错误（无详细内容）"
          : null;
    if (
      !thinkings.length &&
      !mergedCotPlan &&
      !extractedTexts.length &&
      !calls.length &&
      !errText
    ) {
      return null;
    }
    return (
      <div className={cn("fade-up group relative min-w-0", settled && "chat-msg-settled")}>
        {allowRewind && !errText && (
          <div className="mb-1 flex justify-end opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              onClick={() => triggerRewind("before")}
              title="回退会话到此步之前（移除此步、工具结果及后续所有记录）"
              className="inline-flex items-center gap-1 rounded-md border border-line/70 bg-panel/80 px-2 py-0.5 text-[10.5px] text-fg-subtle transition hover:border-line-strong hover:bg-raised hover:text-fg"
            >
              <Undo2 size={11} />
              回退至此之前
            </button>
          </div>
        )}
        <div className="space-y-2.5">
          {errText && (
            <div className="flex items-start justify-between gap-2.5 rounded-xl border border-danger/30 bg-danger-surface/80 px-3.5 py-2.5 text-[12.5px] text-danger-soft">
              <div className="flex min-w-0 items-start gap-2">
                <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                <div className="min-w-0 break-all font-mono text-[12px]">{errText}</div>
              </div>
              {allowRewind && (
                <button
                  type="button"
                  onClick={() => triggerRewind("error_recovery")}
                  title="回退掉这条错误记录（若由前一条工具返回损坏内容引起，会一并清理）"
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-danger/40 bg-danger/10 px-2 py-1 text-[11px] font-medium text-danger-soft transition hover:bg-danger/20"
                >
                  <Undo2 size={12} />
                  一键回退错误
                </button>
              )}
            </div>
          )}
          {thinkings.map((t, i) => (
            <ThinkingBlock
              key={`th-${i}`}
              text={t.type === "thinking" ? t.thinking : ""}
              streaming={
                streaming &&
                i === thinkings.length - 1 &&
                !mergedCotPlan &&
                extractedTexts.length === 0 &&
                calls.length === 0
              }
              onExpand={onBlockExpand}
            />
          ))}
          {mergedCotPlan && (
            <ThinkingBlock
              key="cot-plan"
              text={mergedCotPlan}
              streaming={cotPlanStreaming}
              onExpand={onBlockExpand}
            />
          )}
          {extractedTexts.map((t) => (
            <StreamingMarkdown
              key={`tx-${t.keyIdx}`}
              text={t.text}
              streaming={Boolean(streaming && t.isTail && calls.length === 0)}
            />
          ))}
          {calls.length > 0 && (
            <div className="space-y-2">
              {calls.map((c) => (
                <ToolCallCard
                  key={c.id}
                  call={c}
                  result={toolResults.get(c.id)}
                  liveText={toolLive[c.id]?.text}
                  defaultOpen={false}
                  autoExpandMedia={autoExpandMedia}
                  onExpand={onBlockExpand}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (role === "toolResult") {
    // Standalone tool results are already shown inside their ToolCallCard.
    // Only render orphan results (no matching call found).
    const id = String((message as { toolCallId?: unknown }).toolCallId ?? "");
    if (id && toolResults.has(id)) return null;
    const m = message as { toolName?: string; content?: Array<{ text?: string }>; isError?: boolean };
    const text = (m.content ?? []).map((b) => String(b.text ?? "")).join("");
    if (!text.trim()) return null;
    return (
      <div
        className={cn(
          "overflow-hidden rounded-xl border text-[12px]",
          m.isError ? "border-danger/25 bg-danger/[0.04]" : "border-line/80 bg-panel/40",
          settled && "chat-msg-settled",
        )}
      >
        <div className="flex items-center gap-2 px-3 py-1.5 text-[11px] text-fg-subtle">
          {m.isError && <AlertTriangle size={11} className="text-danger" />}
          <span className="font-mono">{m.toolName ?? "tool"} result</span>
        </div>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words border-t border-line/60 px-3 py-2 font-mono text-[11.5px] text-fg-muted">
          {text.slice(0, 4000)}
        </pre>
      </div>
    );
  }

  if (role === "bashExecution") {
    return (
      <div className={cn("fade-up", settled && "chat-msg-settled")}>
        <BashExecutionBlock message={message} onExpand={onBlockExpand} />
      </div>
    );
  }

  if (role === "custom") {
    const breaker = parseCotCircuitBreakerMessage(message);
    if (breaker) {
      return (
        <div
          data-custom-type="eda.cot.circuit_breaker"
          className={cn(
            "fade-up rounded-xl border border-warning/35 bg-warning/[0.08] px-3.5 py-2.5 text-[12.5px]",
            settled && "chat-msg-settled",
          )}
        >
          <div className="flex flex-wrap items-center gap-2 text-warning">
            <Zap size={14} className="shrink-0" />
            <span className="font-medium">{breaker.title}</span>
            {breaker.metrics.map((metric, idx) => (
              <span
                key={idx}
                className="rounded-md border border-warning/25 bg-warning/10 px-1.5 py-0.5 font-mono text-[11px] text-warning/90"
              >
                {metric}
              </span>
            ))}
          </div>
          {breaker.detailText && (
            <div className="mt-1 pl-[22px] text-[11.5px] leading-relaxed text-fg-muted">
              {breaker.detailText}
            </div>
          )}
        </div>
      );
    }

    const advisor = parseAdvisorReviewMessage(message);
    if (advisor) {
      return <AdvisorReviewCard view={advisor} onExpand={onBlockExpand} settled={settled} />;
    }

    return null;
  }

  return null;
}, areMessageItemPropsEqual);
