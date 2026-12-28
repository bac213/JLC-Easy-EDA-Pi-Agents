import {
  COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
  PREFILL_CACHE_TTL_MS,
  buildPrefillCacheKey,
  upsertPrefillCacheEntry,
  type CotModelLike,
  type CotPrefillProbeEntry,
  type CotTailAnchor,
} from "./config";

// ---------------------------------------------------------------------------
// Prefill Static Blacklist, Error Classification & Lazy Probe
// ---------------------------------------------------------------------------

export function isStaticPrefillUnsupported(
  model: Pick<CotModelLike, "provider" | "api" | "baseUrl" | "id"> | undefined,
  thinkingEnabled: boolean,
): { unsupported: boolean; reason?: string } {
  if (!model) return { unsupported: true, reason: "no_model" };
  const api = (model.api || "").trim().toLowerCase();
  const provider = (model.provider || "").trim().toLowerCase();
  const baseUrl = (model.baseUrl || "").trim().toLowerCase();

  if (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  ) {
    return { unsupported: true, reason: "openai_responses_no_prefill" };
  }
  if (api.startsWith("google-")) {
    return { unsupported: true, reason: "google_api_no_prefill" };
  }
  if (provider === "amazon-bedrock" || api === "bedrock-converse-stream") {
    return { unsupported: true, reason: "bedrock_no_prefill" };
  }
  const isOfficialAnthropic =
    provider === "anthropic" ||
    (api === "anthropic-messages" && baseUrl.includes("api.anthropic.com"));
  if (isOfficialAnthropic && thinkingEnabled) {
    return { unsupported: true, reason: "anthropic_thinking_no_prefill" };
  }
  return { unsupported: false };
}

export function isPrefillRejectionError(
  errorMessage: string | undefined,
  httpStatus?: number,
): boolean {
  if (httpStatus === 400 || httpStatus === 422) {
    if (!errorMessage) return true;
    const lower = errorMessage.toLowerCase();
    // Exclude clearly unrelated 400 errors like context length overflow
    if (lower.includes("context_length") || lower.includes("maximum context")) return false;
    return true;
  }
  if (!errorMessage) return false;
  const lower = errorMessage.toLowerCase();
  if (lower.includes("prefill")) return true;
  if (lower.includes("final message") || lower.includes("last message") || lower.includes("must end with")) {
    return true;
  }
  const has400 = /\b400\b/.test(lower) || lower.includes("bad request") || lower.includes("invalid_request");
  if (has400 && (lower.includes("assistant") || lower.includes("role") || lower.includes("message"))) {
    return true;
  }
  return false;
}

function buildProbeEndpoint(model: CotModelLike): { url: string; kind: "openai" | "anthropic" } | null {
  const api = (model.api || "").trim().toLowerCase();
  const base = (model.baseUrl || "").trim().replace(/\/+$/, "");
  if (!base) return null;
  if (api === "openai-completions") {
    const url = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
    return { url, kind: "openai" };
  }
  if (api === "anthropic-messages") {
    const url = /\/messages$/i.test(base)
      ? base
      : /\/v1$/i.test(base)
        ? `${base}/messages`
        : `${base}/v1/messages`;
    return { url, kind: "anthropic" };
  }
  return null;
}

export interface ProbePrefillOptions {
  thinkingEnabled: boolean;
  apiKey?: string;
  piHomeDir?: string | null;
  fetcher?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}

export async function probePrefillSupport(
  model: CotModelLike,
  opts: ProbePrefillOptions,
): Promise<CotPrefillProbeEntry | undefined> {
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();
  const key = buildPrefillCacheKey(model, opts.thinkingEnabled);
  const staticCheck = isStaticPrefillUnsupported(model, opts.thinkingEnabled);
  if (staticCheck.unsupported) {
    const entry: CotPrefillProbeEntry = {
      key,
      provider: model.provider,
      api: model.api,
      modelId: model.id,
      thinkingEnabled: opts.thinkingEnabled,
      status: "unsupported",
      reason: staticCheck.reason,
      probedAt: now,
      expiresAt: now + PREFILL_CACHE_TTL_MS,
    };
    upsertPrefillCacheEntry(opts.piHomeDir, entry);
    return entry;
  }

  const endpoint = buildProbeEndpoint(model);
  const fetchFn = opts.fetcher ?? globalThis.fetch;
  if (!endpoint || typeof fetchFn !== "function") return undefined;

  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(model.headers ?? {}),
  };
  if (endpoint.kind === "openai") {
    if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  } else {
    if (opts.apiKey) headers["x-api-key"] = opts.apiKey;
    if (!headers["anthropic-version"]) headers["anthropic-version"] = "2023-06-01";
  }

  const body =
    endpoint.kind === "openai"
      ? {
          model: model.id,
          max_tokens: 1,
          stream: false,
          messages: [
            { role: "user", content: "Reply ok." },
            { role: "assistant", content: "o" },
          ],
        }
      : {
          model: model.id,
          max_tokens: 1,
          messages: [
            { role: "user", content: [{ type: "text", text: "Reply ok." }] },
            { role: "assistant", content: [{ type: "text", text: "o" }] },
          ],
        };

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 8000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const res = await fetchFn(endpoint.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => "");
    if (res.ok) {
      let hasReasoning = false;
      try {
        const json = JSON.parse(text) as Record<string, unknown>;
        const firstChoice = Array.isArray(json.choices)
          ? (json.choices[0] as Record<string, unknown> | undefined)
          : undefined;
        const choiceMsg = firstChoice?.message as Record<string, unknown> | undefined;
        if (
          (choiceMsg && ("reasoning_content" in choiceMsg || "reasoning" in choiceMsg)) ||
          (Array.isArray(json.content) &&
            (json.content as Array<Record<string, unknown>>).some((b) => b?.type === "thinking"))
        ) {
          hasReasoning = true;
        }
      } catch {
        // treat valid 200 as supported_text
      }
      const entry: CotPrefillProbeEntry = {
        key,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        thinkingEnabled: opts.thinkingEnabled,
        status: hasReasoning || (opts.thinkingEnabled && model.reasoning) ? "supported_reasoning" : "supported_text",
        reason: "probe_ok",
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      };
      upsertPrefillCacheEntry(opts.piHomeDir, entry);
      return entry;
    }

    if (res.status === 400 || res.status === 422 || isPrefillRejectionError(text, res.status)) {
      const entry: CotPrefillProbeEntry = {
        key,
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        thinkingEnabled: opts.thinkingEnabled,
        status: "unsupported",
        reason: `probe_http_${res.status}`,
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      };
      upsertPrefillCacheEntry(opts.piHomeDir, entry);
      return entry;
    }
    return undefined;
  } catch {
    // Transient network / timeout error: do not poison cache
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Context Tail Cleanup (Collapse/Drop Aborted Spin Fragments)
// ---------------------------------------------------------------------------

function isAbortedAssistantMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { role?: unknown; stopReason?: unknown };
  return m.role === "assistant" && m.stopReason === "aborted";
}

function isCircuitBreakerMessage(msg: unknown): boolean {
  if (!msg || typeof msg !== "object") return false;
  const m = msg as { role?: unknown; customType?: unknown };
  return m.role === "custom" && m.customType === COT_CIRCUIT_BREAKER_CUSTOM_TYPE;
}

/** Removes any `stopReason === "aborted"` assistant fragment that immediately precedes an
 *  `eda.cot.circuit_breaker` recovery message, leaving all earlier history untouched for KV cache. */
export function collapseAbortedTailFragments<T>(messages: readonly T[]): T[] | undefined {
  if (!Array.isArray(messages) || messages.length < 2) return undefined;
  let changed = false;
  const out: T[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (
      i + 1 < messages.length &&
      isAbortedAssistantMessage(messages[i]) &&
      isCircuitBreakerMessage(messages[i + 1])
    ) {
      changed = true;
      continue;
    }
    out.push(messages[i]);
  }
  return changed ? out : undefined;
}

// ---------------------------------------------------------------------------
// Wire-Level Payload Injection (All Supported Provider Protocols)
// ---------------------------------------------------------------------------

function shouldIncludeReasoningContent(model: CotModelLike): boolean {
  const provider = (model.provider || "").trim().toLowerCase();
  if (model.reasoning === true) return true;
  if (model.reasoning === false) return false;
  // OpenAI-compatible reasoning proxies (DeepSeek / OpenCode-Go / OpenRouter / vLLM / Moonshot / Qwen)
  // tolerate or require `reasoning_content: ""`; official OpenAI non-reasoning endpoints should omit it.
  return provider !== "openai";
}

function appendUserTextOpenAI(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: msg.content ? `${msg.content}\n\n${extraText}` : extraText,
    };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "text", text: extraText }],
    };
  }
  return { ...msg, content: extraText };
}

function appendUserTextAnthropic(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    const blocks: Array<Record<string, unknown>> = [];
    if (msg.content.trim().length > 0) blocks.push({ type: "text", text: msg.content });
    blocks.push({ type: "text", text: extraText });
    return { ...msg, content: blocks };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "text", text: extraText }],
    };
  }
  return { ...msg, content: [{ type: "text", text: extraText }] };
}

function appendUserTextResponses(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: [
        ...(msg.content ? [{ type: "input_text", text: msg.content }] : []),
        { type: "input_text", text: extraText },
      ],
    };
  }
  if (Array.isArray(msg.content)) {
    return {
      ...msg,
      content: [...msg.content, { type: "input_text", text: extraText }],
    };
  }
  return { ...msg, content: [{ type: "input_text", text: extraText }] };
}

function appendUserTextGoogle(msg: Record<string, unknown>, extraText: string): Record<string, unknown> {
  const parts = Array.isArray(msg.parts) ? [...msg.parts] : [];
  parts.push({ text: extraText });
  return { ...msg, parts };
}

export function capScriptMaxTokensPayload(
  payload: unknown,
  model: Pick<CotModelLike, "api"> | undefined,
  role: string,
  activeScriptBlock: boolean,
): Record<string, unknown> | undefined {
  if (
    role !== "script" ||
    !activeScriptBlock ||
    !model ||
    model.api !== "openai-completions" ||
    !payload ||
    typeof payload !== "object"
  ) {
    return undefined;
  }
  const p = payload as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  if (typeof p.max_tokens === "number" && p.max_tokens > 16384) {
    next = { ...(next ?? p), max_tokens: Math.min(p.max_tokens, 16384) };
  }
  if (typeof p.max_completion_tokens === "number" && p.max_completion_tokens > 16384) {
    next = { ...(next ?? p), max_completion_tokens: Math.min(p.max_completion_tokens, 16384) };
  }
  return next;
}

export function injectTailAnchorIntoPayload(
  payload: unknown,
  model: CotModelLike | undefined,
  anchor: CotTailAnchor,
  prefillText?: string,
): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object" || !model) return undefined;
  const p = payload as Record<string, unknown>;
  const api = (model.api || "").trim().toLowerCase();

  if (api === "openai-completions") {
    if (!Array.isArray(p.messages)) return undefined;
    const msgs = [...(p.messages as Array<Record<string, unknown>>)];
    const includeReasoningField = shouldIncludeReasoningContent(model);
    const sysMsg: Record<string, unknown> = { role: "system", content: anchor.sys };
    const astMsg: Record<string, unknown> = {
      role: "assistant",
      content: anchor.assistant,
      ...(includeReasoningField ? { reasoning_content: "" } : {}),
    };
    const userMsg: Record<string, unknown> = { role: "user", content: anchor.user };
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;

    if (last && last.role === "user") {
      // Place system -> assistant directly before the final user turn (merged with confirmation),
      // keeping strict role alternation and preserving prior N-1 turns untouched for KV cache.
      msgs.splice(msgs.length - 1, 1, sysMsg, astMsg, appendUserTextOpenAI(last, anchor.user));
    } else {
      msgs.push(sysMsg, astMsg, userMsg);
    }

    if (prefillText) {
      msgs.push({
        role: "assistant",
        content: prefillText,
        ...(includeReasoningField ? { reasoning_content: "" } : {}),
      });
    }
    return { ...p, messages: msgs };
  }

  if (
    api === "openai-responses" ||
    api === "azure-openai-responses" ||
    api === "openai-codex-responses"
  ) {
    if (!Array.isArray(p.input)) return undefined;
    const input = [...(p.input as Array<Record<string, unknown>>)];
    const instructionRole = model.reasoning !== false ? "developer" : "system";
    const sysItem: Record<string, unknown> = { role: instructionRole, content: anchor.sys };
    const astItem: Record<string, unknown> = {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: anchor.assistant, annotations: [] }],
      status: "completed",
    };
    const userItem: Record<string, unknown> = {
      role: "user",
      content: [{ type: "input_text", text: anchor.user }],
    };
    const last = input.length > 0 ? input[input.length - 1] : undefined;
    if (last && last.role === "user" && last.type !== "function_call_output") {
      input.splice(input.length - 1, 1, sysItem, astItem, appendUserTextResponses(last, anchor.user));
    } else {
      input.push(sysItem, astItem, userItem);
    }
    return { ...p, input };
  }

  if (api === "anthropic-messages") {
    if (!Array.isArray(p.messages)) return undefined;
    const msgs = [...(p.messages as Array<Record<string, unknown>>)];
    const statusText = `<system-status>\n${anchor.sys}\n</system-status>`;
    const astMsg: Record<string, unknown> = {
      role: "assistant",
      content: [{ type: "text", text: anchor.assistant }],
    };
    const userMsg: Record<string, unknown> = {
      role: "user",
      content: [{ type: "text", text: anchor.user }],
    };
    const last = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;

    if (last && last.role === "user") {
      // Merge <system-status> into the existing trailing user message (e.g. tool_result turn)
      // to guarantee zero consecutive `user` messages.
      msgs[msgs.length - 1] = appendUserTextAnthropic(last, statusText);
      msgs.push(astMsg, userMsg);
    } else {
      msgs.push(
        { role: "user", content: [{ type: "text", text: statusText }] },
        astMsg,
        userMsg,
      );
    }

    if (prefillText) {
      msgs.push({
        role: "assistant",
        content: [{ type: "text", text: prefillText }],
      });
    }
    return { ...p, messages: msgs };
  }

  if (api === "google-generative-ai" || api === "google-vertex") {
    if (!Array.isArray(p.contents)) return undefined;
    const contents = [...(p.contents as Array<Record<string, unknown>>)];
    const statusText = `<system-status>\n${anchor.sys}\n</system-status>`;
    const modelMsg: Record<string, unknown> = {
      role: "model",
      parts: [{ text: anchor.assistant }],
    };
    const userMsg: Record<string, unknown> = {
      role: "user",
      parts: [{ text: anchor.user }],
    };
    const last = contents.length > 0 ? contents[contents.length - 1] : undefined;

    if (last && last.role === "user") {
      contents[contents.length - 1] = appendUserTextGoogle(last, statusText);
      contents.push(modelMsg, userMsg);
    } else {
      contents.push(
        { role: "user", parts: [{ text: statusText }] },
        modelMsg,
        userMsg,
      );
    }
    return { ...p, contents };
  }

  return undefined;
}
