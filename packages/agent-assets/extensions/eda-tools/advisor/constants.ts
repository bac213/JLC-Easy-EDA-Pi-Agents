// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)

/**
 * Shared constants, wire contracts, and message predicates for the EDA Dual-Mode Advisor.
 * Matches locked contracts with `harness-cache` and `pinion-ui`.
 */

export const ADVISOR_TOOL_NAME = "eda_advisor";

/** Custom message type emitted by proactive/stall/compaction advisor reviews. */
export const ADVISOR_REVIEW_CUSTOM_TYPE = "eda.advisor.review";

/** Opening wrapper tag for every proactive/stall advisor review message. */
export const ADVISOR_REVIEW_OPENING_TAG = "<advisor-review>";

/** Closing wrapper tag matching {@link ADVISOR_REVIEW_OPENING_TAG}. */
export const ADVISOR_REVIEW_CLOSING_TAG = "</advisor-review>";

/** Sentinel returned by proactive advisor reviews when no course correction is needed. */
export const ADVISOR_NO_CONCERNS_TOKEN = "NO_CONCERNS";

/** Default hard timeout on one whole advisor consultation (5 minutes). */
export const ADVISOR_CALL_TIMEOUT_MS = 5 * 60_000;

/** Upper bound for integer-seconds inputs in Settings (24 hours). */
export const ADVISOR_SETTINGS_MAX_SECONDS = 86_400;

/** Upper bound for millisecond duration settings (24 hours). */
export const ADVISOR_MAX_DURATION_MS = ADVISOR_SETTINGS_MAX_SECONDS * 1_000;

/** Slow-tail UI hint threshold (~p90 advisor call duration). */
export const ADVISOR_LIMIT_HINT_MS = 35_000;

export type AdvisorMode = "off" | "tool" | "proactive" | "hybrid";

export type AdvisorReviewSchedule = "steps" | "time";

export type AdvisorOutcome =
  | "advice"
  | "truncated"
  | "no_concerns"
  | "context_overflow"
  | "provider_error"
  | "model_unavailable"
  | "cancelled"
  | "steered"
  | "timed_out"
  | "withheld";

export type AdvisorTriggerReason = "tool" | "steps" | "time" | "compaction" | "stall";

export interface AdvisorReviewDetails {
  version: 1;
  outcome: AdvisorOutcome;
  triggerReason: AdvisorTriggerReason;
  providerId?: string;
  modelId?: string;
  durationMs: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  steps?: number;
  lagMessages?: number;
  omittedMessages?: number;
  summaryText?: string;
}

export const ADVISOR_REVIEW_DEFAULT_SCHEDULE: AdvisorReviewSchedule = "steps";

export const ADVISOR_REVIEW_DEFAULT_EVERY_STEPS = 10;
export const ADVISOR_REVIEW_MIN_EVERY_STEPS = 1;
export const ADVISOR_REVIEW_MAX_EVERY_STEPS = 200;

/** Default wall-clock interval (4 minutes = 240s) for time-scheduled proactive reviews. */
export const ADVISOR_REVIEW_DEFAULT_INTERVAL_MS = 4 * 60_000;

/** Maximum character length of injected proactive advice before truncation. */
export const ADVISOR_MAX_ADVICE_CHARS = 6_000;

/**
 * CJK admission probe filler character. Each UTF-8 CJK char takes 3 bytes and does not merge
 * into multi-char ASCII BPE tokens, giving a conservative upper bound on advice size.
 */
export const ADVISOR_PROBE_FILLER = "审";

/** Exact length of the admission probe filler (`'审'.repeat(6001)`). */
export const ADVISOR_PROBE_LENGTH = ADVISOR_MAX_ADVICE_CHARS + 1;

/** Minimum assistant steps between consecutive stall-triggered reviews (and after any review). */
export const ADVISOR_STALL_COOLDOWN_STEPS = 3;

/** Consecutive routing/rework calls with zero net improvement required to trigger stall review. */
export const ADVISOR_STALL_NO_IMPROVEMENT_RUNS = 2;

/** Consecutive read-only calls after a tool error/timeout required to trigger stall review. */
export const ADVISOR_STALL_READONLY_AFTER_ERROR_STEPS = 3;

/** Consultation outcomes in which the advisor returned a valid answer. */
export const ADVISOR_ANSWERED_OUTCOMES: ReadonlySet<string> = new Set([
  "advice",
  "truncated",
  "no_concerns",
]);

export function isAdvisorMode(value: unknown): value is AdvisorMode {
  return value === "off" || value === "tool" || value === "proactive" || value === "hybrid";
}

export function isAdvisorReviewSchedule(value: unknown): value is AdvisorReviewSchedule {
  return value === "steps" || value === "time";
}

export function isAdvisorReviewEverySteps(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= ADVISOR_REVIEW_MIN_EVERY_STEPS &&
    (value as number) <= ADVISOR_REVIEW_MAX_EVERY_STEPS
  );
}

export function isAdvisorReviewIntervalMs(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_MAX_DURATION_MS
  );
}

export function isAdvisorCallTimeoutMs(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_MAX_DURATION_MS
  );
}

export function isAdvisorSettingsSeconds(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 1 &&
    (value as number) <= ADVISOR_SETTINGS_MAX_SECONDS
  );
}

export function isAdvisorAnsweredOutcome(outcome: unknown): boolean {
  return typeof outcome === "string" && ADVISOR_ANSWERED_OUTCOMES.has(outcome);
}

/**
 * Whether user-role content carries a proactive advisor review: string content or any text block
 * starts with `<advisor-review>`.
 */
export function isAdvisorReviewUserContent(content: unknown): boolean {
  const blocks: readonly unknown[] = Array.isArray(content)
    ? content
    : [{ type: "text", text: content }];
  return blocks.some((block) => {
    if (!block || typeof block !== "object") return false;
    const { type, text } = block as { readonly type?: unknown; readonly text?: unknown };
    return (
      type === "text" &&
      typeof text === "string" &&
      text.startsWith(ADVISOR_REVIEW_OPENING_TAG)
    );
  });
}

/**
 * Whether an AgentMessage or provider-visible Message is an advisor review marker
 * (`custom` `eda.advisor.review` / `advisor_review`, or projected `user` `<advisor-review>`).
 */
export function isAdvisorReviewMarker(message: { readonly role?: unknown } & object): boolean {
  if (message.role === "custom") {
    const customType = Reflect.get(message, "customType");
    return customType === ADVISOR_REVIEW_CUSTOM_TYPE || customType === "advisor_review";
  }
  return message.role === "user" && isAdvisorReviewUserContent(Reflect.get(message, "content"));
}

/**
 * Number of projected messages that arrived between a background timed review's snapshot end
 * and the boundary where its marker was inserted (`0` for synchronous step/stall reviews).
 */
export function readAdvisorReviewLag(message: { readonly role?: unknown } & object): number {
  const details = message.role === "custom" ? Reflect.get(message, "details") : undefined;
  const lag =
    details && typeof details === "object" ? Reflect.get(details, "lagMessages") : undefined;
  return typeof lag === "number" && Number.isSafeInteger(lag) && lag > 0 ? lag : 0;
}
