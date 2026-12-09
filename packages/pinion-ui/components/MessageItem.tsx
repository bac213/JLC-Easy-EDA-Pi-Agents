"use client";

import { useRef } from "react";
import { AlertTriangle, Undo2, User } from "lucide-react";
import { useSmoothText, useStreamFadeReveal } from "@/hooks/useSmoothStream";
import { cn } from "@/lib/utils";
import type { AgentMessage, AssistantMessage, ToolCallContent } from "@/lib/control/types";
import { Markdown } from "./Markdown";
import { BashExecutionBlock, ThinkingBlock, ToolCallCard } from "./ToolCallCard";

function StreamingMarkdown({ text, streaming }: { text: string; streaming: boolean }) {
  const { text: shown, active } = useSmoothText(text, streaming);
  const boxRef = useRef<HTMLDivElement>(null);
  useStreamFadeReveal(boxRef, shown, active);

  return (
    <div ref={boxRef} className="min-w-0 text-fg">
      <Markdown text={shown} />
      {active && (
        <span className="streaming-caret ml-1 inline-block h-[1.05em] w-[2px] translate-y-[2px] rounded-full bg-accent shadow-[0_0_8px_var(--pinion-accent)]" />
      )}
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

export function MessageItem({
  message,
  toolResults,
  toolLive,
  streaming,
  onRewind,
  onBlockExpand,
}: {
  message: AgentMessage;
  toolResults: Map<string, AgentMessage>;
  toolLive: Record<string, { name: string; text: string }>;
  streaming?: boolean;
  onRewind?: (mode: "before" | "error_recovery") => void;
  onBlockExpand?: (el: HTMLElement | null) => void;
}) {
  const role = (message as { role?: string }).role ?? "unknown";

  if (role === "user") {
    const { text, hasImage } = userText(message);
    // Skip internal bash-context echoes? No — bashExecution covers those.
    return (
      <div className="msg-user-enter group flex justify-end">
        <div
          data-glass-glare=""
          className="glass-subtle max-w-[82%] rounded-2xl rounded-br-sm border border-accent/30 bg-accent/[0.09] px-4 py-3 shadow-[0_6px_22px_-10px_var(--pinion-shadow-color)] transition duration-200 hover:border-accent/45"
        >
          <div className="mb-1 flex items-center justify-end gap-2 text-[11px] font-medium text-fg-subtle">
            {onRewind && !streaming && (
              <button
                type="button"
                onClick={() => onRewind("before")}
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
          <div className="whitespace-pre-wrap text-[14px] leading-relaxed text-fg">{text}</div>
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
    const errText =
      typeof m.errorMessage === "string" && m.errorMessage.trim()
        ? m.errorMessage.trim()
        : m.stopReason === "error"
          ? "模型调用返回错误（无详细内容）"
          : null;
    if (!blocks.length && !errText) return null;
    return (
      <div className="fade-up group relative min-w-0">
        {onRewind && !streaming && !errText && (
          <div className="mb-1 flex justify-end opacity-0 transition group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              onClick={() => onRewind("before")}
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
              {onRewind && !streaming && (
                <button
                  type="button"
                  onClick={() => onRewind("error_recovery")}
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
              streaming={streaming && i === thinkings.length - 1 && texts.length === 0 && calls.length === 0}
              onExpand={onBlockExpand}
            />
          ))}
          {texts.map((t, i) => (
            <StreamingMarkdown
              key={`tx-${i}`}
              text={t.type === "text" ? t.text : ""}
              streaming={Boolean(streaming && i === texts.length - 1 && calls.length === 0)}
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
      <div className="fade-up">
        <BashExecutionBlock message={message} onExpand={onBlockExpand} />
      </div>
    );
  }

  return null;
}
