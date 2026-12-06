import type { AgentMessage } from "@/lib/control/types";

export interface RewindOptions {
  /** Number of messages to keep (cut right before message at index `keepCount`). */
  keepCount?: number;
  /** Optional timestamp of the target message being rewound (disambiguates compacted transcripts). */
  targetTimestamp?: number;
  /** Optional role of the target message being rewound. */
  targetRole?: string;
  /**
   * "before" (default): cut cleanly before the target message.
   * "error_recovery": cut before the error message, and if it was a 400/invalid-content
   *   request error immediately following a toolResult, also strip the offending toolCall + toolResult.
   */
  mode?: "before" | "error_recovery";
}

export interface RewindResult {
  jsonl: string;
  keptMessages: AgentMessage[];
  originalMessageCount: number;
  keptMessageCount: number;
  removedMessageCount: number;
  adjustedCut: boolean;
}

const POISONING_ERROR_RE =
  /\b400\b|invalid_request|invalid image|invalid param|unknown format|bad request|content.*too large|unsupported.*image/i;

export function hasToolCalls(m: AgentMessage | undefined): boolean {
  if (!m || m.role !== "assistant") return false;
  const content = (m as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "toolCall"),
  );
}

export function isPoisoningRequestError(m: AgentMessage | undefined): boolean {
  if (!m || m.role !== "assistant") return false;
  const am = m as { stopReason?: unknown; errorMessage?: unknown };
  if (am.stopReason !== "error") return false;
  const err = typeof am.errorMessage === "string" ? am.errorMessage : "";
  return POISONING_ERROR_RE.test(err);
}

/**
 * Adjust a requested message cut count so we NEVER split an `assistant(toolCall)` + `toolResult...`
 * group (which would cause LLM APIs to reject subsequent turns with tool_call_id mismatch errors).
 */
export function computeSafeRewindCount(
  messages: AgentMessage[],
  requestedKeepCount: number,
): number {
  let keep = Math.max(0, Math.min(Math.floor(requestedKeepCount), messages.length));

  while (keep > 0) {
    // 1. First removed message is a toolResult -> we split a toolCall/toolResult group mid-way.
    if (keep < messages.length && messages[keep]?.role === "toolResult") {
      while (keep > 0 && messages[keep - 1]?.role === "toolResult") {
        keep--;
      }
      if (keep > 0 && hasToolCalls(messages[keep - 1])) {
        keep--;
      }
      continue;
    }

    // 2. Last kept message is an assistant message with toolCalls -> its toolResults were dropped.
    if (hasToolCalls(messages[keep - 1])) {
      keep--;
      continue;
    }

    break;
  }

  return keep;
}

/**
 * Compute the safe rewind point for an error assistant message.
 * When a 400 / invalid_request / invalid image error occurs immediately after a toolResult,
 * automatically walks back past the poisoning toolCall + toolResult pair as well.
 */
export function computeErrorRewindCount(
  messages: AgentMessage[],
  errorIndex: number,
): number {
  const idx = Math.max(0, Math.min(Math.floor(errorIndex), messages.length - 1));
  let cut = idx;
  if (isPoisoningRequestError(messages[idx]) && cut > 0 && messages[cut - 1]?.role === "toolResult") {
    while (cut > 0 && messages[cut - 1]?.role === "toolResult") {
      cut--;
    }
    if (cut > 0 && hasToolCalls(messages[cut - 1])) {
      cut--;
    }
  }
  return computeSafeRewindCount(messages, cut);
}

interface ParsedLine {
  lineIdx: number;
  raw: string;
  obj: Record<string, unknown>;
  id: string | null;
  parentId: string | null;
  type: string;
}

function getActiveBranchIndices(entries: ParsedLine[]): number[] {
  if (entries.length === 0) return [];

  const byId = new Map<string, ParsedLine>();
  for (const e of entries) {
    if (e.id && e.type !== "session") {
      byId.set(e.id, e);
    }
  }

  const last = entries[entries.length - 1];
  if (!last.id || last.type === "session" || byId.size === 0) {
    return entries.map((e) => e.lineIdx);
  }

  // Walk parentId chain backward from the latest leaf
  const chain: number[] = [];
  const seen = new Set<number>();
  let cur: ParsedLine | undefined = last;
  while (cur && !seen.has(cur.lineIdx)) {
    seen.add(cur.lineIdx);
    chain.push(cur.lineIdx);
    if (!cur.parentId) break;
    cur = byId.get(cur.parentId);
  }
  chain.reverse();

  // Always preserve the leading `session` header record (line 0)
  if (entries[0].type === "session" && !seen.has(0)) {
    chain.unshift(0);
  }

  return chain;
}

/**
 * Rewind a Pi session JSONL file safely to an earlier point in the active branch.
 * Preserves session headers and metadata entries while removing target + subsequent messages
 * and guaranteeing toolCall / toolResult pairing integrity.
 */
export function rewindPiSessionJsonl(rawJsonl: string, opts: RewindOptions): RewindResult {
  const rawLines = rawJsonl
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);

  const parsed: ParsedLine[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    try {
      const obj = JSON.parse(rawLines[i]) as Record<string, unknown>;
      parsed.push({
        lineIdx: i,
        raw: rawLines[i],
        obj,
        id: typeof obj.id === "string" ? obj.id : null,
        parentId: typeof obj.parentId === "string" ? obj.parentId : null,
        type: typeof obj.type === "string" ? obj.type : "",
      });
    } catch {
      /* skip malformed line */
    }
  }

  const activeIndices = getActiveBranchIndices(parsed);
  const activeEntries = activeIndices.map((idx) => parsed[idx]);

  const msgEntries: Array<{ lineIdx: number; branchPos: number; msg: AgentMessage }> = [];
  for (let pos = 0; pos < activeEntries.length; pos++) {
    const e = activeEntries[pos];
    if (e.type === "message" && e.obj.message && typeof e.obj.message === "object") {
      msgEntries.push({
        lineIdx: e.lineIdx,
        branchPos: pos,
        msg: e.obj.message as AgentMessage,
      });
    }
  }

  const activeMessages = msgEntries.map((m) => m.msg);
  const originalMessageCount = activeMessages.length;

  // Resolve target cut index (supports both direct index and timestamp+role disambiguation)
  let requestedCut =
    typeof opts.keepCount === "number" && Number.isFinite(opts.keepCount)
      ? Math.max(0, Math.min(Math.floor(opts.keepCount), originalMessageCount))
      : originalMessageCount;

  if (typeof opts.targetTimestamp === "number" && Number.isFinite(opts.targetTimestamp)) {
    const atIndex = activeMessages[requestedCut] as { timestamp?: unknown; role?: unknown } | undefined;
    const indexMatches =
      atIndex &&
      atIndex.timestamp === opts.targetTimestamp &&
      (!opts.targetRole || atIndex.role === opts.targetRole);
    if (!indexMatches) {
      // Search from the end so repeated timestamps prefer the latest matching entry
      for (let i = activeMessages.length - 1; i >= 0; i--) {
        const m = activeMessages[i] as { timestamp?: unknown; role?: unknown };
        if (m.timestamp === opts.targetTimestamp && (!opts.targetRole || m.role === opts.targetRole)) {
          requestedCut = i;
          break;
        }
      }
    }
  }

  const safeKeep =
    opts.mode === "error_recovery" && requestedCut < originalMessageCount
      ? computeErrorRewindCount(activeMessages, requestedCut)
      : computeSafeRewindCount(activeMessages, requestedCut);

  let keepBranchEndPos: number;
  if (safeKeep === 0) {
    // Keep all non-message metadata entries before the first message
    const firstMsgPos = msgEntries[0]?.branchPos ?? activeEntries.length;
    keepBranchEndPos = firstMsgPos - 1;
  } else {
    keepBranchEndPos = msgEntries[safeKeep - 1].branchPos;
  }

  const keptActiveEntries = activeEntries.slice(0, keepBranchEndPos + 1);
  const jsonl = keptActiveEntries.map((e) => e.raw).join("\n") + (keptActiveEntries.length > 0 ? "\n" : "");
  const keptMessages = activeMessages.slice(0, safeKeep);

  return {
    jsonl,
    keptMessages,
    originalMessageCount,
    keptMessageCount: safeKeep,
    removedMessageCount: originalMessageCount - safeKeep,
    adjustedCut: safeKeep !== requestedCut,
  };
}
