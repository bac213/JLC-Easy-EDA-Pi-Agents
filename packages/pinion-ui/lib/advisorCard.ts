import type {
  AdvisorReviewDetails,
  AdvisorReviewOutcome,
  AdvisorTriggerReason,
  AgentMessage,
  CustomMessage,
} from "@/lib/control/types";

export const ADVISOR_REVIEW_CUSTOM_TYPE = "eda.advisor.review";

export type AdvisorCardVariant = "ok" | "advice" | "notice";

const VALID_OUTCOMES = new Set<AdvisorReviewOutcome>([
  "advice",
  "truncated",
  "no_concerns",
  "context_overflow",
  "provider_error",
  "model_unavailable",
  "cancelled",
  "steered",
  "timed_out",
  "withheld",
]);

const VALID_TRIGGER_REASONS = new Set<AdvisorTriggerReason>([
  "tool",
  "steps",
  "time",
  "compaction",
  "stall",
]);

export interface AdvisorReviewCardView {
  variant: AdvisorCardVariant;
  outcome: AdvisorReviewOutcome;
  triggerReason: AdvisorTriggerReason;
  triggerLabel: string;
  title: string;
  modelLabel: string | null;
  durationLabel: string | null;
  tokenStatsLabel: string | null;
  metrics: string[];
  adviceText: string | null;
  defaultOpen: boolean;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  durationMs: number;
  lagMessages: number;
  omittedMessages: number;
}

function customContentToText(content: CustomMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && b.type === "text" ? String(b.text ?? "") : ""))
      .join("");
  }
  return "";
}

const NO_CONCERNS_CONTENT_RE =
  /^(?:NO_CONCERNS|A stronger reviewer model looked at your work so far and has no concerns\.\s*Continue\.?)$/i;

const ADVICE_BLOCK_RE = /<advice>([\s\S]*?)<\/advice>/i;

const ESCAPED_REVIEW_TAG_RE = /&lt;(\/?\s*(?:system-reminder|advisor-review|advice)\b[^&]*)&gt;/gi;

function unescapeReviewTags(text: string): string {
  return text.replace(ESCAPED_REVIEW_TAG_RE, "<$1>");
}

/**
 * Strip wrapping `<advisor-review>...</advisor-review>` XML markers and, when
 * present, extract the inner `<advice>...</advice>` payload (dropping the English
 * runtime preamble and unescaping any escaped review tags) so chat cards and audit
 * timelines render clean advice text without leaking protocol envelopes.
 */
export function stripAdvisorReviewTags(raw: string): string {
  if (!raw) return "";
  let text = raw.trim();
  text = text.replace(/^<advisor-review>\s*/i, "");
  text = text.replace(/\s*<\/advisor-review>$/i, "");
  text = text.trim();
  const adviceMatch = ADVICE_BLOCK_RE.exec(text);
  if (adviceMatch && typeof adviceMatch[1] === "string") {
    return unescapeReviewTags(adviceMatch[1]).trim();
  }
  return unescapeReviewTags(text).trim();
}

function fmtCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function readNonNegativeNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;
}

function readOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key];
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

export function formatAdvisorTriggerLabel(
  reason: AdvisorTriggerReason,
  steps?: number,
): string {
  switch (reason) {
    case "tool":
      return "主动求助";
    case "steps":
      return steps && steps > 0 ? `每 ${Math.round(steps)} 步巡检` : "按步巡检";
    case "time":
      return "定时巡检";
    case "stall":
      return "策略停滞";
    case "compaction":
      return "压缩后复核";
    default:
      return "顾问巡检";
  }
}

function titleForOutcome(outcome: AdvisorReviewOutcome): string {
  switch (outcome) {
    case "no_concerns":
      return "顾问巡检通过 · NO_CONCERNS";
    case "advice":
      return "顾问审阅建议";
    case "truncated":
      return "顾问审阅建议（已截断）";
    case "model_unavailable":
      return "顾问跳过 · 模型不可用或缺少凭据";
    case "timed_out":
      return "顾问巡检超时跳过";
    case "context_overflow":
      return "顾问跳过 · 上下文超出窗口";
    case "provider_error":
      return "顾问调用异常";
    case "cancelled":
      return "顾问审阅已取消";
    case "steered":
      return "顾问审阅已跳过（新用户输入）";
    case "withheld":
      return "顾问建议已暂缓";
    default:
      return "顾问审阅";
  }
}

function variantForOutcome(outcome: AdvisorReviewOutcome): AdvisorCardVariant {
  if (outcome === "no_concerns") return "ok";
  if (outcome === "advice" || outcome === "truncated") return "advice";
  return "notice";
}

/**
 * Parse a Pi extension custom message emitted by `advisor/register.ts`
 * (`customType === "eda.advisor.review"`) into a structured collapsible chat card view.
 */
export function parseAdvisorReviewMessage(
  message: AgentMessage,
): AdvisorReviewCardView | null {
  if (!message || typeof message !== "object") return null;
  if ((message as { role?: unknown }).role !== "custom") return null;
  const custom = message as CustomMessage<Partial<AdvisorReviewDetails> & Record<string, unknown>>;
  if (custom.customType !== ADVISOR_REVIEW_CUSTOM_TYPE) return null;
  if (custom.display === false) return null;

  const details: Record<string, unknown> =
    custom.details && typeof custom.details === "object" && !Array.isArray(custom.details)
      ? custom.details
      : {};

  const strippedContent = stripAdvisorReviewTags(customContentToText(custom.content));
  const rawOutcome = readOptionalString(details, "outcome");
  const outcome: AdvisorReviewOutcome =
    rawOutcome && VALID_OUTCOMES.has(rawOutcome as AdvisorReviewOutcome)
      ? (rawOutcome as AdvisorReviewOutcome)
      : NO_CONCERNS_CONTENT_RE.test(strippedContent)
        ? "no_concerns"
        : "advice";

  const rawTrigger = readOptionalString(details, "triggerReason");
  const triggerReason: AdvisorTriggerReason =
    rawTrigger && VALID_TRIGGER_REASONS.has(rawTrigger as AdvisorTriggerReason)
      ? (rawTrigger as AdvisorTriggerReason)
      : "steps";

  const providerId = readOptionalString(details, "providerId");
  const modelId = readOptionalString(details, "modelId");
  const modelLabel =
    providerId && modelId ? `${providerId}/${modelId}` : modelId || providerId || null;

  const durationMs = readNonNegativeNumber(details, "durationMs");
  const rawInputTokens = readNonNegativeNumber(details, "inputTokens");
  const cacheReadTokens = readNonNegativeNumber(details, "cacheReadTokens");
  // `details.inputTokens` from advisor/engine.ts is total input (already including cacheReadTokens).
  const inputTokens = Math.max(rawInputTokens, cacheReadTokens);
  const outputTokens = readNonNegativeNumber(details, "outputTokens");
  const steps = readNonNegativeNumber(details, "steps") || undefined;
  const lagMessages = Math.round(readNonNegativeNumber(details, "lagMessages"));
  const omittedMessages = Math.round(readNonNegativeNumber(details, "omittedMessages"));

  const durationLabel = fmtDuration(durationMs);

  let tokenStatsLabel: string | null = null;
  if (inputTokens > 0 || cacheReadTokens > 0 || outputTokens > 0) {
    const parts: string[] = [];
    if (inputTokens > 0) {
      if (cacheReadTokens > 0) {
        const hitPct = Math.min(100, Math.round((cacheReadTokens / inputTokens) * 100));
        parts.push(
          `输入 ${fmtCompactTokens(inputTokens)} (缓存 ${fmtCompactTokens(cacheReadTokens)} · ${hitPct}%)`,
        );
      } else {
        parts.push(`输入 ${fmtCompactTokens(inputTokens)}`);
      }
    }
    if (outputTokens > 0) {
      parts.push(`输出 ${fmtCompactTokens(outputTokens)}`);
    }
    tokenStatsLabel = parts.join(" · ");
  }

  const triggerLabel = formatAdvisorTriggerLabel(triggerReason, steps);
  const variant = variantForOutcome(outcome);
  const title = titleForOutcome(outcome);

  const metrics: string[] = [];
  if (durationLabel) metrics.push(durationLabel);
  if (tokenStatsLabel) metrics.push(tokenStatsLabel);
  if (lagMessages > 0) metrics.push(`滞后 +${lagMessages} 条`);
  if (omittedMessages > 0) metrics.push(`省略 ${omittedMessages} 条`);

  const summaryText = readOptionalString(details, "summaryText");
  let adviceText: string | null = null;
  if (outcome !== "no_concerns") {
    if (strippedContent && !NO_CONCERNS_CONTENT_RE.test(strippedContent)) {
      adviceText = strippedContent;
    } else if (summaryText && !NO_CONCERNS_CONTENT_RE.test(summaryText)) {
      adviceText = summaryText;
    }
  }

  return {
    variant,
    outcome,
    triggerReason,
    triggerLabel,
    title,
    modelLabel,
    durationLabel,
    tokenStatsLabel,
    metrics,
    adviceText,
    defaultOpen: variant === "advice",
    inputTokens,
    cacheReadTokens,
    outputTokens,
    durationMs,
    lagMessages,
    omittedMessages,
  };
}
