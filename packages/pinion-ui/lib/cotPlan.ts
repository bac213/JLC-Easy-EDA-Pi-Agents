import type { AgentMessage, CustomMessage } from "@/lib/control/types";

/**
 * Single canonical `<cot_plan>` extraction regexes shared between live streaming
 * rendering and settled transcript messages.
 */
export const COT_PLAN_CLOSED_RE = /<cot_plan>([\s\S]*?)<\/cot_plan>/gi;
export const COT_PLAN_STREAMING_RE = /<cot_plan>([\s\S]*?)(?:<\/cot_plan>|$)/gi;

export const COT_CIRCUIT_BREAKER_CUSTOM_TYPE = "eda.cot.circuit_breaker";

export interface CotPlanExtractionResult {
  visibleText: string;
  cotPlans: string[];
}

/**
 * Extract `<cot_plan>...</cot_plan>` blocks out of assistant text so they can
 * be folded into `ThinkingBlock` without leaking raw XML into the chat bubble.
 *
 * - Settled messages (`streaming = false`): matches closed tags only
 *   (`/<cot_plan>([\s\S]*?)<\/cot_plan>/gi`).
 * - Live streaming (`streaming = true`): also catches an unclosed trailing
 *   `<cot_plan>...` block (`/<cot_plan>([\s\S]*?)(?:<\/cot_plan>|$)/gi`).
 */
export function extractCotPlanBlocks(
  text: string,
  streaming: boolean,
): CotPlanExtractionResult {
  if (!text) return { visibleText: "", cotPlans: [] };

  const rx = streaming
    ? new RegExp(COT_PLAN_STREAMING_RE.source, "gi")
    : new RegExp(COT_PLAN_CLOSED_RE.source, "gi");

  const cotPlans: string[] = [];
  let matched = false;

  const replaced = text.replace(rx, (_fullMatch, inner: string) => {
    matched = true;
    const cleaned = typeof inner === "string" ? inner.trim() : "";
    if (cleaned) cotPlans.push(cleaned);
    return "";
  });

  if (!matched) {
    return { visibleText: text, cotPlans: [] };
  }

  const visibleText = replaced.replace(/\n{3,}/g, "\n\n").trim();
  return { visibleText, cotPlans };
}

/**
 * True when `text` ends with an unclosed `<cot_plan>` opening tag (used during
 * streaming to animate the folded `ThinkingBlock` until `</cot_plan>` arrives).
 */
export function hasUnclosedCotPlanTag(text: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  const lastOpen = lower.lastIndexOf("<cot_plan>");
  if (lastOpen < 0) return false;
  const lastClose = lower.lastIndexOf("</cot_plan>");
  return lastClose < lastOpen;
}

export interface CotCircuitBreakerView {
  title: string;
  metrics: string[];
  detailText: string | null;
  isPaused: boolean;
}

function readFiniteNumber(obj: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isFinite(val)) return val;
  }
  return undefined;
}

function readNonEmptyString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function customContentToText(content: CustomMessage["content"]): string {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && b.type === "text" ? String(b.text ?? "") : ""))
      .join("")
      .trim();
  }
  return "";
}

/**
 * Parse a Pi extension custom message emitted by `cotGuard.ts`
 * (`customType === "eda.cot.circuit_breaker"`) into a friendly amber status card.
 */
export function parseCotCircuitBreakerMessage(
  message: AgentMessage,
): CotCircuitBreakerView | null {
  if (!message || typeof message !== "object") return null;
  if ((message as { role?: unknown }).role !== "custom") return null;
  const custom = message as CustomMessage<Record<string, unknown>>;
  if (custom.customType !== COT_CIRCUIT_BREAKER_CUSTOM_TYPE) return null;
  if (custom.display === false) return null;

  const details =
    custom.details && typeof custom.details === "object" && !Array.isArray(custom.details)
      ? custom.details
      : {};

  const attempt = readFiniteNumber(details, [
    "recoverAttempt",
    "attempt",
    "recoveryAttempt",
    "rerunCount",
  ]);
  const maxAttempts =
    readFiniteNumber(details, [
      "maxRecover",
      "maxAttempts",
      "maxRecoveries",
      "maxReruns",
    ]) ?? (attempt !== undefined ? 2 : undefined);

  const tokens = readFiniteNumber(details, [
    "estThinkingTokens",
    "thinkingTokens",
    "prevCotTokens",
    "tokens",
  ]);

  const rawElapsedSec = readFiniteNumber(details, ["elapsedSec", "prevElapsedSec"]);
  const rawElapsedMs = readFiniteNumber(details, ["elapsedMs", "durationMs"]);
  const elapsedSec =
    rawElapsedSec !== undefined
      ? Math.round(rawElapsedSec)
      : rawElapsedMs !== undefined
        ? Math.round(rawElapsedMs / 1000)
        : undefined;

  const reason = (readNonEmptyString(details, ["reason", "trigger", "kind"]) ?? "").toLowerCase();
  const isPaused =
    details.exhausted === true ||
    details.paused === true ||
    details.autoRerun === false ||
    reason.includes("exhaust") ||
    reason.includes("pause") ||
    reason.includes("limit") ||
    (attempt !== undefined && maxAttempts !== undefined && attempt > maxAttempts);

  const isStall = reason.includes("stall");
  const isHardTimeout = !isStall && (reason.includes("hard") || reason.includes("timeout"));

  const attemptTag =
    attempt !== undefined && maxAttempts !== undefined
      ? isPaused
        ? `（已达自动重跑上限 ${Math.min(attempt, maxAttempts)}/${maxAttempts}）`
        : `（第 ${attempt}/${maxAttempts} 次）`
      : attempt !== undefined
        ? `（第 ${attempt} 次）`
        : "";

  let title: string;
  if (isPaused) {
    title = `32k CoT 思考熔断已暂停${attemptTag}`;
  } else if (isStall) {
    title = `CoT 流式思考停滞自动续跑${attemptTag}`;
  } else if (isHardTimeout) {
    title = `CoT 思考超时熔断自动续跑${attemptTag}`;
  } else {
    title = `32k CoT 思考熔断自动续跑${attemptTag}`;
  }

  const metrics: string[] = [];
  if (tokens !== undefined && tokens > 0) {
    metrics.push(`约 ${Math.round(tokens).toLocaleString("en-US")} tokens`);
  }
  if (elapsedSec !== undefined && elapsedSec > 0) {
    metrics.push(`耗时 ${elapsedSec}s`);
  }
  const stage = readNonEmptyString(details, ["blockLabel", "taskLabel", "phase", "roleLabel"]);
  if (stage) {
    metrics.push(stage);
  }

  const rawText = customContentToText(custom.content);
  const detailText = rawText && rawText !== title ? rawText : null;

  return { title, metrics, detailText, isPaused };
}
