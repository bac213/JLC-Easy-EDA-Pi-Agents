"use client";

import { memo } from "react";
import {
  STREAMING_MESSAGE_ID,
  type AgentMessage,
  type AssistantMessage,
} from "@/lib/control/types";
import { MessageItem } from "./MessageItem";

/** Shared frozen empty map so settled rows never re-render on unrelated tool output. */
export const EMPTY_TOOL_LIVE: Record<string, { name: string; text: string }> = Object.freeze({});

/** Only the most recent tail messages auto-expand image/PCB tool cards on load. */
export const RECENT_MEDIA_TAIL_COUNT = 4;

/**
 * Stable React key for a transcript row.
 *
 * The in-flight assistant draft is rebuilt on every streamed delta, so keying
 * it by `index-timestamp` (its timestamp is `Date.now()` per update) remounts
 * the row on every token: the `.fade-up` animation replays (blinking) and any
 * expanded thinking/tool state collapses. Drafts carry a synthetic `id` — key
 * on it so the moving row keeps its identity until the message settles.
 */
export function messageKey(m: AgentMessage, index: number): string {
  const id = (m as { id?: unknown }).id;
  if (typeof id === "string" && id) return `id:${id}`;
  const ts = (m as { timestamp?: number }).timestamp ?? 0;
  return `${index}-${ts}`;
}

/** True if `m` is an assistant message referencing at least one active tool call id. */
export function messageHasActiveTool(
  m: AgentMessage,
  toolLive: Record<string, { name: string; text: string }>,
): boolean {
  if ((m as { role?: string }).role !== "assistant") return false;
  const blocks = (m as AssistantMessage).content;
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!;
    if (b.type === "toolCall" && b.id in toolLive) return true;
  }
  return false;
}

export const MessageList = memo(function MessageList({
  messages,
  sessionId,
  indexOffset = 0,
  totalCount,
  toolResults,
  toolLive = EMPTY_TOOL_LIVE,
  streaming,
  canRewind,
  onRewindMessage,
  onBlockExpand,
}: {
  messages: AgentMessage[];
  sessionId?: string;
  indexOffset?: number;
  totalCount?: number;
  toolResults: Map<string, AgentMessage>;
  toolLive?: Record<string, { name: string; text: string }>;
  streaming: boolean;
  canRewind?: boolean;
  onRewindMessage?: (
    index: number,
    message: AgentMessage,
    mode: "before" | "error_recovery",
  ) => void;
  onBlockExpand?: (el: HTMLElement | null) => void;
}) {
  const effectiveTotal = totalCount ?? indexOffset + messages.length;
  const hasLiveTools = Object.keys(toolLive).length > 0;

  return (
    <>
      {messages.map((m, i) => {
        const globalIndex = indexOffset + i;
        const rowStreaming = streaming && i === messages.length - 1;
        const isRecentTail = globalIndex >= effectiveTotal - RECENT_MEDIA_TAIL_COUNT;
        const rowToolLive =
          hasLiveTools && messageHasActiveTool(m, toolLive) ? toolLive : EMPTY_TOOL_LIVE;
        return (
          <MessageItem
            key={messageKey(m, globalIndex)}
            message={m}
            messageIndex={globalIndex}
            sessionId={sessionId}
            toolResults={toolResults}
            toolLive={rowToolLive}
            streaming={rowStreaming}
            canRewind={canRewind}
            onRewindMessage={onRewindMessage}
            onBlockExpand={onBlockExpand}
            autoExpandMedia={rowStreaming || isRecentTail}
            settled={!rowStreaming && !isRecentTail}
          />
        );
      })}
    </>
  );
});

/**
 * Decoupled live streaming draft row rendered below the settled `MessageList`.
 * Incoming token deltas update ONLY this single row without invalidating or
 * iterating over historical settled messages.
 */
export const StreamingDraftMessage = memo(function StreamingDraftMessage({
  message,
  toolResults,
  toolLive,
  onBlockExpand,
}: {
  message: AgentMessage;
  toolResults: Map<string, AgentMessage>;
  toolLive: Record<string, { name: string; text: string }>;
  onBlockExpand?: (el: HTMLElement | null) => void;
}) {
  return (
    <MessageItem
      key={STREAMING_MESSAGE_ID}
      message={message}
      toolResults={toolResults}
      toolLive={toolLive}
      streaming={true}
      autoExpandMedia={true}
      settled={false}
      onBlockExpand={onBlockExpand}
    />
  );
});
