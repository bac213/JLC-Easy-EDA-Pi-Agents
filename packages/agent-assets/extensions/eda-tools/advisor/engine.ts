// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)

import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  ADVISOR_CALL_TIMEOUT_MS,
  ADVISOR_PROBE_FILLER,
  ADVISOR_PROBE_LENGTH,
  isAdvisorAnsweredOutcome,
  isAdvisorCallTimeoutMs,
  type AdvisorOutcome,
  type AdvisorReviewDetails,
  type AdvisorTriggerReason,
} from "./constants";
import type { RoleAdvisorConfig } from "./config";
import {
  CANCELLED_TEXT,
  OVERFLOW_TEXT,
  STEERED_TEXT,
  TIMED_OUT_TEXT,
  TRUNCATED_NOTE,
  UNAVAILABLE_TEXT,
  WITHHELD_TEXT,
  formatAdvisorReviewContent,
  formatProactiveAdviceText,
  isNoConcernsAdvice,
  summarizeReviewText,
} from "./prompts";
import {
  buildAdvisorConsultationMessages,
  createDefaultAdvisorTokenCounter,
  estimateAdvisorSessionAnchorTokens,
  markTranscriptCachePrefix,
  resolveSnapshotBreakpoints,
  serializeAdvisorTranscript,
  type AdvisorAssistantMessage,
  type AdvisorLlmMessage,
  type AdvisorTranscriptContent,
  type AdvisorTranscriptTokenCounter,
  type AdvisorUsage,
} from "./transcript";

const MAX_REASON_LENGTH = 200;
const DEFAULT_TRANSIENT_RETRY_DELAY_MS = 1_200;
export const ADVISOR_TIMEOUT_REASON = "AdvisorCallTimeout";
export const ADVISOR_STEER_REASON = "AdvisorSteerInterrupt";

const VALID_REASONING_LEVELS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

const TRANSIENT_NETWORK_ERROR_RE =
  /ECONNRESET|ETIMEDOUT|socket disconnected|fetch failed|network/i;

const NON_RETRYABLE_ERROR_RE =
  /\b(?:400|401|402|403|404|422|429)\b|unauthorized|forbidden|invalid[_\s-]*api[_\s-]*key|auth(?:entication|orization)?\s*(?:fail|failed|error|invalid)|quota|rate[_\s-]*limit|insufficient[_\s-]*(?:balance|quota|credit)|abort(?:ed)?|AdvisorCallTimeout|AdvisorSteerInterrupt/i;

const EXPLICIT_OVERFLOW_RE =
  /context[_\s-]*length|maximum context|prompt is too long|input is too long|too many tokens|exceeds? (?:the )?(?:model'?s? )?(?:maximum )?(?:context|token|input) (?:length|limit|window)|request too large|token limit exceeded/iu;

const CONTENT_REVIEW_RE =
  /content[_\s-]*(?:filter|policy|review|moderation|blocked)|safety[_\s-]*(?:filter|policy|block)|risk[_\s-]*control|inappropriate content|output blocked|sensitive content|内容审核|敏感内容/iu;

export interface AdvisorModelLike {
  readonly id: string;
  readonly api: string;
  readonly provider: string;
  readonly input?: readonly string[];
  readonly contextWindow?: number;
  readonly maxTokens?: number;
}

export interface AdvisorSettlement {
  readonly outcome: AdvisorOutcome;
  readonly text: string;
  readonly final?: AdvisorAssistantMessage;
  readonly omittedMessages?: number;
}

export interface AdvisorConsultationResult {
  readonly settlement: AdvisorSettlement;
  readonly durationMs: number;
  readonly details: AdvisorReviewDetails;
  readonly advisorModel?: AdvisorModelLike;
}

export interface AdvisorAdmissionResult {
  readonly fits: boolean;
  readonly probeContent: string;
  readonly probeTokens: number;
  readonly remainingTokens: number;
}

export interface AdvisorLogger {
  info?(fields: Record<string, unknown>, message: string): void;
  warn?(fields: Record<string, unknown>, message: string): void;
}

export interface RunAdvisorConsultationInput {
  readonly pi: Pick<ExtensionAPI, "appendUsage">;
  readonly ctx: Pick<ExtensionContext, "modelRegistry" | "model" | "sessionManager">;
  readonly config: RoleAdvisorConfig;
  readonly triggerReason: AdvisorTriggerReason;
  readonly sessionId: string;
  readonly systemPrompt: string;
  /** Raw session/agent messages (pre-projection) used to compute lag-aligned cache breakpoints. */
  readonly sourceMessages: readonly ({ readonly role?: unknown } & object)[];
  /** Optional already-projected LLM messages; when omitted, projected via `projectMessagesForAdvisor`. */
  readonly projectedMessages?: readonly AdvisorLlmMessage[];
  readonly canAskUser?: boolean;
  /** Override whether main model kept images; defaults to inspecting `ctx.model.input`. */
  readonly imagesKept?: boolean;
  readonly systemPromptBuilder: (seesImages: boolean) => string;
  readonly closingNote?: string;
  readonly signal?: AbortSignal;
  readonly steps?: number;
  readonly lagMessages?: number;
  readonly nowMs?: () => number;
  readonly logger?: AdvisorLogger;
  /** Optional backoff delay (ms) before 1 transient network retry; defaults to 1200ms. */
  readonly retryDelayMs?: number;
  /** When true, maps exact `NO_CONCERNS` advice responses to `outcome: "no_concerns"`. */
  readonly detectNoConcerns?: boolean;
}

/** Creates an AbortError marking user-steer interruption (distinct from cancellation & timeout). */
export function createSteerAbortReason(): Error {
  const err = new Error("User sent a new message.");
  err.name = ADVISOR_STEER_REASON;
  return err;
}

export function isSteerAbortSignal(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === ADVISOR_STEER_REASON) return true;
  if (reason && typeof reason === "object" && Reflect.get(reason, "isSteer") === true) return true;
  return false;
}

/**
 * Builds the `'审'.repeat(6001)` admission probe payload used to verify remaining context budget
 * before spending an advisor consultation call.
 */
export function buildAdmissionProbeContent(): string {
  return formatAdvisorReviewContent(
    formatProactiveAdviceText(ADVISOR_PROBE_FILLER.repeat(ADVISOR_PROBE_LENGTH)),
  );
}

/**
 * Checks whether an advisor review message (by default the `'审'.repeat(6001)` worst-case probe)
 * fits inside the main model's remaining context window budget.
 */
export function canFitAdvisorReview(input: {
  readonly ctx: Pick<ExtensionContext, "getContextUsage" | "model">;
  readonly content?: string;
  readonly messages?: readonly AdvisorLlmMessage[];
  readonly systemPrompt?: string;
  readonly counter?: AdvisorTranscriptTokenCounter;
  readonly canAppend?: (probeContent: string) => boolean;
}): AdvisorAdmissionResult {
  const counter = input.counter ?? createDefaultAdvisorTokenCounter();
  const probeContent = input.content ?? buildAdmissionProbeContent();
  const probeTokens = counter.estimateTextTokens(probeContent);

  if (input.canAppend) {
    const fits = input.canAppend(probeContent);
    return {
      fits,
      probeContent,
      probeTokens,
      remainingTokens: fits ? probeTokens : 0,
    };
  }

  const usage = input.ctx.getContextUsage?.();
  const mainModel = input.ctx.model as AdvisorModelLike | undefined;
  const contextWindow =
    (usage && typeof usage.contextWindow === "number" && usage.contextWindow > 0
      ? usage.contextWindow
      : undefined) ??
    (mainModel && typeof mainModel.contextWindow === "number" && mainModel.contextWindow > 0
      ? mainModel.contextWindow
      : 0);

  if (contextWindow <= 0) {
    return { fits: true, probeContent, probeTokens, remainingTokens: Number.POSITIVE_INFINITY };
  }

  const reserveOutput =
    mainModel && typeof mainModel.maxTokens === "number" && mainModel.maxTokens > 0
      ? Math.min(mainModel.maxTokens, Math.floor(contextWindow * 0.25))
      : Math.min(4_096, Math.floor(contextWindow * 0.25));
  const maxInputTokens = Math.max(0, contextWindow - reserveOutput);

  let usedTokens = 0;
  if (usage && typeof usage.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens >= 0) {
    usedTokens = usage.tokens;
  } else if (
    usage &&
    typeof usage.percent === "number" &&
    Number.isFinite(usage.percent) &&
    usage.percent >= 0
  ) {
    usedTokens = Math.round((usage.percent / 100) * contextWindow);
  } else if (input.messages) {
    const serialized = serializeAdvisorTranscript(
      {
        systemPrompt: input.systemPrompt ?? "",
        messages: input.messages,
      },
      { supportsImages: false },
    );
    usedTokens = serialized.content.reduce(
      (sum, part) =>
        sum +
        (part.type === "text"
          ? counter.estimateTextTokens(part.text)
          : counter.estimateVisualTokens()),
      0,
    );
  }

  const remainingTokens = maxInputTokens - usedTokens;
  return {
    fits: remainingTokens >= probeTokens,
    probeContent,
    probeTokens,
    remainingTokens,
  };
}

/**
 * Projects raw Pi `AgentMessage[]` (including `custom`, `compactionSummary`, `branchSummary`,
 * `bashExecution`) into provider-visible LLM messages suitable for the advisor transcript,
 * omitting `system` messages (carried in the volatile `<system_prompt>` trailer).
 */
export function projectMessagesForAdvisor(
  messages: readonly ({ readonly role?: unknown } & object)[],
): AdvisorLlmMessage[] {
  if (messages.length === 0) return [];
  let converted: readonly unknown[];
  try {
    converted = convertToLlm(messages as Parameters<typeof convertToLlm>[0]);
  } catch {
    converted = messages;
  }
  const out: AdvisorLlmMessage[] = [];
  for (const item of converted) {
    if (!item || typeof item !== "object") continue;
    const role = Reflect.get(item, "role");
    if (role === "user" || role === "assistant" || role === "toolResult") {
      out.push(item as AdvisorLlmMessage);
    }
  }
  return out;
}

/**
 * Determines whether the main model supports image inputs (absent metadata defaults to true,
 * matching upstream `imagesKept !== false` semantics).
 */
export function modelSupportsImages(model: AdvisorModelLike | undefined): boolean {
  if (!model) return true;
  if (!Array.isArray(model.input)) return true;
  return model.input.includes("image");
}

/**
 * Strict, zero-fallback model resolver.
 * Looks up the exact `(provider, modelId)` in `ctx.modelRegistry.find(...)` and verifies auth.
 * Returns `undefined` if missing, mismatched, or unauthenticated — NEVER falls back to `ctx.model`.
 */
export async function resolveAdvisorModelStrict(
  ctx: Pick<ExtensionContext, "modelRegistry">,
  config: Pick<RoleAdvisorConfig, "provider" | "modelId">,
  logger?: AdvisorLogger,
): Promise<AdvisorModelLike | undefined> {
  const provider = config.provider.trim();
  const modelId = config.modelId.trim();
  if (!provider || !modelId) return undefined;

  const registry = ctx.modelRegistry;
  if (!registry || typeof registry.find !== "function") {
    logger?.warn?.({ provider, modelId }, "[advisor] modelRegistry.find unavailable");
    return undefined;
  }

  let found: AdvisorModelLike | undefined;
  try {
    found = registry.find(provider, modelId) as AdvisorModelLike | undefined;
  } catch (err) {
    logger?.warn?.(
      { provider, modelId, error: shortReason(err) },
      "[advisor] modelRegistry.find threw",
    );
    return undefined;
  }

  // Strict identity verification: never accept a fallback to a different provider or model id.
  if (!found || found.provider !== provider || found.id !== modelId) {
    logger?.warn?.(
      {
        requested: `${provider}/${modelId}`,
        resolved: found ? `${found.provider}/${found.id}` : "none",
      },
      "[advisor] selected advisor model not found; refusing fallback",
    );
    return undefined;
  }

  if (typeof registry.hasConfiguredAuth === "function") {
    try {
      if (!registry.hasConfiguredAuth(found as Parameters<typeof registry.hasConfiguredAuth>[0])) {
        logger?.warn?.(
          { advisor_model: `${provider}/${modelId}` },
          "[advisor] selected advisor model has no configured auth; refusing fallback",
        );
        return undefined;
      }
    } catch (err) {
      logger?.warn?.(
        { advisor_model: `${provider}/${modelId}`, error: shortReason(err) },
        "[advisor] hasConfiguredAuth check failed",
      );
      return undefined;
    }
  }

  if (typeof registry.getApiKeyAndHeaders === "function") {
    try {
      const auth = await registry.getApiKeyAndHeaders(
        found as Parameters<typeof registry.getApiKeyAndHeaders>[0],
      );
      if (!auth || auth.ok === false) {
        logger?.warn?.(
          {
            advisor_model: `${provider}/${modelId}`,
            error: auth && "error" in auth ? auth.error : "missing credentials",
          },
          "[advisor] advisor model credentials unavailable; refusing fallback",
        );
        return undefined;
      }
    } catch (err) {
      logger?.warn?.(
        { advisor_model: `${provider}/${modelId}`, error: shortReason(err) },
        "[advisor] credential resolution failed",
      );
      return undefined;
    }
  }

  if (typeof registry.streamSimple !== "function") {
    logger?.warn?.(
      { advisor_model: `${provider}/${modelId}` },
      "[advisor] modelRegistry.streamSimple unavailable",
    );
    return undefined;
  }

  return found;
}

/**
 * Executes one read-only, zero-tool advisor consultation under the hard call timeout.
 * Never throws; every failure path converges to a structured `AdvisorConsultationResult`.
 * Records independent token usage via `pi.appendUsage(...)` when available.
 */
export async function runAdvisorConsultation(
  input: RunAdvisorConsultationInput,
): Promise<AdvisorConsultationResult> {
  const nowMs = input.nowMs ?? Date.now;
  const startedAtMs = nowMs();
  const effectiveTimeoutMs = isAdvisorCallTimeoutMs(input.config.timeoutMs)
    ? input.config.timeoutMs
    : ADVISOR_CALL_TIMEOUT_MS;

  let resolvedModel: AdvisorModelLike | undefined;

  const settlement = await withCallLimit(input.signal, effectiveTimeoutMs, async (callSignal) => {
    try {
      if (callSignal.aborted) return abortedSettlement(callSignal);

      const advisorModel = await resolveAdvisorModelStrict(input.ctx, input.config, input.logger);
      if (callSignal.aborted) return abortedSettlement(callSignal);
      if (!advisorModel) {
        return { outcome: "model_unavailable", text: UNAVAILABLE_TEXT };
      }
      resolvedModel = advisorModel;

      const mainImagesKept =
        input.imagesKept !== undefined
          ? input.imagesKept
          : modelSupportsImages(input.ctx.model as AdvisorModelLike | undefined);
      const advisorSupportsImages =
        Array.isArray(advisorModel.input) && advisorModel.input.includes("image");
      const seesImages = mainImagesKept && advisorSupportsImages;

      const advisorSystemPrompt = input.systemPromptBuilder(seesImages);
      const projected = input.projectedMessages ?? projectMessagesForAdvisor(input.sourceMessages);
      const snapshotEndsBeforeIndices = resolveSnapshotBreakpoints(input.sourceMessages, projected);
      const counter = createDefaultAdvisorTokenCounter();
      const maxTokens = computeTranscriptBudget(
        advisorModel,
        advisorSystemPrompt,
        input.sessionId,
        counter,
      );

      const transcript = serializeAdvisorTranscript(
        {
          systemPrompt: input.systemPrompt,
          messages: projected,
          ...(snapshotEndsBeforeIndices ? { snapshotEndsBeforeIndices } : {}),
          ...(input.canAskUser !== undefined ? { canAskUser: input.canAskUser } : {}),
        },
        {
          supportsImages: seesImages,
          budget: { maxTokens, counter },
          ...(input.closingNote ? { closingNote: input.closingNote } : {}),
        },
      );

      const messages = buildAdvisorConsultationMessages({
        sessionId: input.sessionId,
        model: {
          api: advisorModel.api,
          provider: advisorModel.provider,
          id: advisorModel.id,
        },
        content: transcript.content,
        timestamp: nowMs(),
      });

      const final = await invokeAdvisorStream({
        ctx: input.ctx,
        advisorModel,
        systemPrompt: advisorSystemPrompt,
        messages,
        sessionId: input.sessionId,
        thinkingLevel: input.config.thinkingLevel,
        timeoutMs: effectiveTimeoutMs,
        signal: callSignal,
        retryDelayMs: input.retryDelayMs,
        logger: input.logger,
      });

      const settled = settleFinalMessage(final, advisorModel, callSignal, input.detectNoConcerns);
      return transcript.omittedMessages > 0
        ? { ...settled, final, omittedMessages: transcript.omittedMessages }
        : { ...settled, final };
    } catch (error) {
      if (callSignal.aborted) return abortedSettlement(callSignal);
      if (isExplicitInputTooLargeError(error)) {
        return { outcome: "context_overflow", text: OVERFLOW_TEXT };
      }
      if (isContentReviewError(error)) {
        return { outcome: "withheld", text: WITHHELD_TEXT };
      }
      return { outcome: "provider_error", text: providerFailureText(shortReason(error)) };
    }
  });

  const durationMs = Math.max(0, nowMs() - startedAtMs);

  // Independent usage accounting via `pi.appendUsage(...)` (never inflates main context window).
  if (resolvedModel && settlement.final?.usage && typeof input.pi.appendUsage === "function") {
    try {
      input.pi.appendUsage({
        kind: "advisor",
        provider: resolvedModel.provider,
        model: resolvedModel.id,
        usage: settlement.final.usage as Parameters<ExtensionAPI["appendUsage"]>[0]["usage"],
        note: `${input.triggerReason}:${settlement.outcome}`,
      });
    } catch {
      // Non-fatal in minimal test harnesses
    }
  }

  const details = buildAdvisorReviewDetails({
    outcome: settlement.outcome,
    triggerReason: input.triggerReason,
    providerId: resolvedModel?.provider ?? (input.config.provider || undefined),
    modelId: resolvedModel?.id ?? (input.config.modelId || undefined),
    durationMs,
    final: settlement.final,
    steps: input.steps,
    lagMessages: input.lagMessages,
    omittedMessages: settlement.omittedMessages,
    summaryText: summarizeReviewText(settlement.outcome, settlement.text),
  });

  input.logger?.info?.(
    {
      session_id: input.sessionId,
      trigger_reason: input.triggerReason,
      advisor_model:
        details.providerId && details.modelId
          ? `${details.providerId}/${details.modelId}`
          : undefined,
      outcome: details.outcome,
      duration_ms: details.durationMs,
      input_tokens: details.inputTokens,
      cache_read_tokens: details.cacheReadTokens,
      output_tokens: details.outputTokens,
      ...(details.steps !== undefined ? { steps: details.steps } : {}),
    },
    "[advisor] consultation settled",
  );

  return {
    settlement,
    durationMs,
    details,
    ...(resolvedModel ? { advisorModel: resolvedModel } : {}),
  };
}

export function buildAdvisorReviewDetails(input: {
  readonly outcome: AdvisorOutcome;
  readonly triggerReason: AdvisorTriggerReason;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly durationMs: number;
  readonly final?: AdvisorAssistantMessage;
  readonly steps?: number;
  readonly lagMessages?: number;
  readonly omittedMessages?: number;
  readonly summaryText?: string;
}): AdvisorReviewDetails {
  const usage: AdvisorUsage | undefined = input.final?.usage;
  const inputTokens = usage
    ? positiveCount(usage.input) + positiveCount(usage.cacheRead) + positiveCount(usage.cacheWrite)
    : 0;
  const cacheReadTokens = usage ? positiveCount(usage.cacheRead) : 0;
  const outputTokens = usage ? positiveCount(usage.output) : 0;

  return {
    version: 1,
    outcome: input.outcome,
    triggerReason: input.triggerReason,
    ...(input.providerId ? { providerId: input.providerId } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    inputTokens,
    cacheReadTokens,
    outputTokens,
    ...(typeof input.steps === "number" ? { steps: input.steps } : {}),
    ...(typeof input.lagMessages === "number" && input.lagMessages > 0
      ? { lagMessages: input.lagMessages }
      : {}),
    ...(typeof input.omittedMessages === "number" && input.omittedMessages > 0
      ? { omittedMessages: input.omittedMessages }
      : {}),
    ...(input.summaryText ? { summaryText: input.summaryText } : {}),
  };
}

function computeTranscriptBudget(
  model: AdvisorModelLike,
  systemPrompt: string,
  sessionId: string,
  counter: AdvisorTranscriptTokenCounter,
): number {
  const contextWindow =
    typeof model.contextWindow === "number" && model.contextWindow > 0
      ? model.contextWindow
      : 128_000;
  const maxOutput =
    typeof model.maxTokens === "number" && model.maxTokens > 0
      ? Math.min(model.maxTokens, Math.floor(contextWindow * 0.25))
      : Math.min(8_192, Math.floor(contextWindow * 0.25));
  const inputLimit = Math.max(2_048, contextWindow - maxOutput);
  const overhead =
    counter.estimateTextTokens(systemPrompt) +
    estimateAdvisorSessionAnchorTokens(sessionId, counter) +
    256;
  return Math.max(512, inputLimit - overhead);
}

async function invokeAdvisorStream(input: {
  readonly ctx: Pick<ExtensionContext, "modelRegistry">;
  readonly advisorModel: AdvisorModelLike;
  readonly systemPrompt: string;
  readonly messages: AdvisorLlmMessage[];
  readonly sessionId: string;
  readonly thinkingLevel?: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly retryDelayMs?: number;
  readonly logger?: AdvisorLogger;
}): Promise<AdvisorAssistantMessage> {
  const reasoning = normalizeReasoningLevel(input.thinkingLevel);
  const streamOptions: Record<string, unknown> = {
    signal: input.signal,
    sessionId: `${input.sessionId}:advisor`,
    timeoutMs: input.timeoutMs,
    onPayload: (params: unknown) => markTranscriptCachePrefix(params),
    ...(reasoning ? { reasoning } : {}),
  };
  const retryDelayMs =
    typeof input.retryDelayMs === "number" && Number.isFinite(input.retryDelayMs) && input.retryDelayMs >= 0
      ? input.retryDelayMs
      : DEFAULT_TRANSIENT_RETRY_DELAY_MS;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // Strictly read-only, zero tools passed in Context.
      const stream = input.ctx.modelRegistry.streamSimple(
        input.advisorModel as Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[0],
        {
          systemPrompt: input.systemPrompt,
          messages: input.messages as Parameters<
            ExtensionContext["modelRegistry"]["streamSimple"]
          >[1]["messages"],
        },
        streamOptions as Parameters<ExtensionContext["modelRegistry"]["streamSimple"]>[2],
      );
      const result = (await stream.result()) as unknown as AdvisorAssistantMessage;
      if (
        attempt === 0 &&
        !input.signal.aborted &&
        result?.stopReason === "error" &&
        typeof result.errorMessage === "string" &&
        isTransientAdvisorNetworkError(result.errorMessage)
      ) {
        input.logger?.warn?.(
          {
            advisor_model: `${input.advisorModel.provider}/${input.advisorModel.id}`,
            error: shortReason(result.errorMessage),
            retry_delay_ms: retryDelayMs,
          },
          "[advisor] transient network stream error; retrying once",
        );
        await sleepAbortable(retryDelayMs, input.signal);
        if (input.signal.aborted) return result;
        continue;
      }
      return result;
    } catch (error) {
      if (attempt === 0 && !input.signal.aborted && isTransientAdvisorNetworkError(error)) {
        input.logger?.warn?.(
          {
            advisor_model: `${input.advisorModel.provider}/${input.advisorModel.id}`,
            error: shortReason(error),
            retry_delay_ms: retryDelayMs,
          },
          "[advisor] transient network error; retrying once",
        );
        await sleepAbortable(retryDelayMs, input.signal);
        if (input.signal.aborted) throw error;
        continue;
      }
      throw error;
    }
  }

  throw new Error("Advisor stream retry exhausted");
}

function collectErrorTextWithCause(error: unknown, depth = 0): string {
  if (depth > 3 || error === null || error === undefined) return "";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return "";
  const parts: string[] = [];
  const name = Reflect.get(error, "name");
  const status = Reflect.get(error, "status");
  const code = Reflect.get(error, "code");
  const message = Reflect.get(error, "message");
  const errorMessage = Reflect.get(error, "errorMessage");
  if (typeof name === "string" && name) parts.push(name);
  if (typeof status === "number" && Number.isFinite(status)) parts.push(String(status));
  if (typeof code === "string" && code) parts.push(code);
  if (typeof message === "string" && message) parts.push(message);
  if (typeof errorMessage === "string" && errorMessage) parts.push(errorMessage);
  const cause = Reflect.get(error, "cause");
  if (cause !== undefined && cause !== error) {
    const causeText = collectErrorTextWithCause(cause, depth + 1);
    if (causeText) parts.push(causeText);
  }
  return parts.join(" ");
}

export function isTransientAdvisorNetworkError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof Error) {
    if (
      error.name === "AbortError" ||
      error.name === ADVISOR_TIMEOUT_REASON ||
      error.name === ADVISOR_STEER_REASON
    ) {
      return false;
    }
  }
  const combined = collectErrorTextWithCause(error);
  if (!combined) return false;
  if (isExplicitInputTooLargeError(combined) || isContentReviewError(combined)) {
    return false;
  }
  if (NON_RETRYABLE_ERROR_RE.test(combined)) {
    return false;
  }
  return TRANSIENT_NETWORK_ERROR_RE.test(combined);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeReasoningLevel(level: string | undefined): string | undefined {
  if (!level) return undefined;
  const norm = level.trim().toLowerCase();
  if (!norm || norm === "off") return undefined;
  return VALID_REASONING_LEVELS.has(norm) ? norm : undefined;
}

async function withCallLimit(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  run: (callSignal: AbortSignal) => Promise<AdvisorSettlement>,
): Promise<AdvisorSettlement> {
  const limit = new AbortController();
  const callSignal = signal ? AbortSignal.any([signal, limit.signal]) : limit.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timedOut = new Promise<AdvisorSettlement>((resolve) => {
    timer = setTimeout(() => {
      const reason = new Error("The advisor call reached its time limit.");
      reason.name = ADVISOR_TIMEOUT_REASON;
      limit.abort(reason);
      resolve(abortedSettlement(callSignal));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
  });

  try {
    return await Promise.race([run(callSignal), timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function settleFinalMessage(
  final: AdvisorAssistantMessage,
  model: AdvisorModelLike,
  signal: AbortSignal,
  detectNoConcerns?: boolean,
): AdvisorSettlement {
  if (isFinalContextOverflow(final, model.contextWindow)) {
    return { outcome: "context_overflow", text: OVERFLOW_TEXT };
  }
  if (signal.aborted) return abortedSettlement(signal);
  if (isContentReviewError(final)) {
    return { outcome: "withheld", text: WITHHELD_TEXT };
  }
  if (final.stopReason === "error" || final.stopReason === "aborted") {
    return {
      outcome: "provider_error",
      text: providerFailureText(
        shortReason(final.errorMessage ?? `stopped with ${final.stopReason}`),
      ),
    };
  }
  const advice = (Array.isArray(final.content) ? final.content : [])
    .flatMap((block) => (block && block.type === "text" ? [block.text] : []))
    .join("")
    .trim();

  if (!advice) {
    return {
      outcome: "provider_error",
      text: providerFailureText(
        final.stopReason === "length"
          ? "the advisor model reached its output limit before writing advice"
          : "the advisor model returned an empty response",
      ),
    };
  }
  if (final.stopReason === "length") {
    return { outcome: "truncated", text: `${advice}${TRUNCATED_NOTE}` };
  }
  if (detectNoConcerns && isNoConcernsAdvice(advice)) {
    return { outcome: "no_concerns", text: advice };
  }
  return { outcome: "advice", text: advice };
}

function abortedSettlement(signal: AbortSignal): AdvisorSettlement {
  if (isSteerAbortSignal(signal)) return { outcome: "steered", text: STEERED_TEXT };
  const reason: unknown = signal.reason;
  if (reason instanceof Error && reason.name === ADVISOR_TIMEOUT_REASON) {
    return { outcome: "timed_out", text: TIMED_OUT_TEXT };
  }
  return { outcome: "cancelled", text: CANCELLED_TEXT };
}

function isFinalContextOverflow(
  final: AdvisorAssistantMessage,
  contextWindow: number | undefined,
): boolean {
  if (final.errorMessage && EXPLICIT_OVERFLOW_RE.test(final.errorMessage)) return true;
  if (
    final.stopReason === "error" &&
    typeof contextWindow === "number" &&
    contextWindow > 0 &&
    final.usage &&
    final.usage.input > contextWindow
  ) {
    return true;
  }
  return false;
}

export function isExplicitInputTooLargeError(error: unknown): boolean {
  return EXPLICIT_OVERFLOW_RE.test(errorText(error));
}

export function isContentReviewError(errorOrMessage: unknown): boolean {
  if (errorOrMessage && typeof errorOrMessage === "object") {
    const errMsg = Reflect.get(errorOrMessage, "errorMessage");
    if (typeof errMsg === "string" && CONTENT_REVIEW_RE.test(errMsg)) return true;
  }
  return CONTENT_REVIEW_RE.test(errorText(errorOrMessage));
}

export function providerFailureText(reason: string): string {
  return `The advisor returned no advice (${reason}). Continue with your own judgement.`;
}

export function shortReason(error: unknown): string {
  const firstLine = errorText(error)
    .split(/\r?\n/u)
    .find((line) => line.trim())
    ?.trim();
  if (!firstLine) return "the request failed";
  return firstLine.length > MAX_REASON_LENGTH
    ? `${firstLine.slice(0, MAX_REASON_LENGTH - 1)}…`
    : firstLine;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "";
}

function positiveCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export function isToolErrorOutcome(outcome: AdvisorOutcome): boolean {
  return !isAdvisorAnsweredOutcome(outcome) && outcome !== "steered";
}

export { type AdvisorTranscriptContent };
