// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// Sources:
// - packages/harness/src/agent-host/execution/turn-state-layer/prefix-freeze.ts
// - packages/agent-tools/src/skill-catalog-window/notice.ts

import {
  compareContextPrefix,
  resolveComparableApiId,
  type ComparableCall,
  type PrefixComparison,
  type PrefixRelation,
} from "./prefixComparator";

// ---------------------------------------------------------------------------
// Upstream FrozenTurnPrefixes & Prompt Cache TTL
// ---------------------------------------------------------------------------

/** Messages protocol routes cache a prompt for five minutes ("short"). */
export const MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS = 5 * 60_000;

/** A request that asked for `cacheRetention: long` keeps its prompt cached for an hour. */
export const LONG_PROMPT_CACHE_TTL_MS = 60 * 60_000;

/**
 * The prompt-cache lifetime of a route, or undefined while it is not known.
 * Managed routes and the Responses protocol have no measured value yet; an
 * unknown lifetime never refreshes on time alone.
 *
 * `cacheRetention: 'long'` is the request's own opt-in into the one-hour cache and
 * overrides the route's short default; it says nothing about routes with no measured
 * lifetime, which stay unknown.
 */
export function resolvePromptCacheTtlMs(route: {
  readonly api: string;
  readonly managedProvider?: boolean;
  readonly cacheRetention?: "none" | "short" | "long";
}): number | undefined {
  if (route.managedProvider === true) return undefined;
  if (route.cacheRetention === "long") return LONG_PROMPT_CACHE_TTL_MS;
  return route.api.endsWith("-messages") ? MESSAGES_PROTOCOL_PROMPT_CACHE_TTL_MS : undefined;
}

export type PrefixRefreshReason =
  | "first-turn"
  | "segment-rebuild"
  | "cache-expired"
  | "model-changed"
  | "memory-edited"
  /** The frozen prompt left out memory that could not be read, and it reads again. */
  | "memory-readable"
  | "tool-settings-changed";

export interface FrozenPrefixInput<TTool> {
  readonly sessionId: string;
  readonly nowMs: number;
  /** Route lifetime from `resolvePromptCacheTtlMs`; undefined never expires. */
  readonly cacheTtlMs: number | undefined;
  /** When this conversation last sent a model request, if known. */
  readonly lastModelRequestAtMs: number | undefined;
  /** Identity of the model the Turn calls; a switch starts a new cache. */
  readonly modelKey: string;
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly tools: readonly TTool[];
  readonly toolName: (tool: TTool) => string;
  readonly freezeTool: (current: TTool, frozen: TTool) => TTool;
  /**
   * Builds an inert placeholder keeping `frozen`'s definition in place when the
   * tool is absent from this Turn's live `tools`, preventing `/tools` prefix drift
   * while dropping stale closure references from prior Turns.
   */
  readonly unavailableTool?: (frozen: TTool) => TTool;
  /**
   * The live system prompt left out memory that could not be read this Turn,
   * and an unreadable item is skipped on its own.
   */
  readonly memoryUnreadable?: boolean;
}

const unavailableFrozenTools = new WeakSet<object>();

export function markUnavailableFrozenTool<T>(tool: T): T {
  if (typeof tool === "object" && tool !== null) {
    unavailableFrozenTools.add(tool);
  }
  return tool;
}

export function isUnavailableFrozenTool(tool: unknown): boolean {
  return typeof tool === "object" && tool !== null && unavailableFrozenTools.has(tool);
}

export function unavailableFrozenToolMessage(toolName: string): string {
  return `Tool "${toolName}" is unavailable in this turn (disabled in current settings while keeping the prompt-cache tool declarations frozen). Do not retry it in this turn; continue with the currently available tools.`;
}

function createDefaultUnavailableImpl(name: string, message: string) {
  return {
    execute: async () => ({
      tool_name: name,
      text: message,
      content: [{ type: "text" as const, text: message }],
      isError: true,
      details: { is_error: true, unavailableInCurrentTurn: true },
    }),
  };
}

function defaultUnavailableFrozenTool<TTool>(frozen: TTool, name: string): TTool {
  if (typeof frozen !== "object" || frozen === null) return frozen;
  if (!("impl" in frozen)) return markUnavailableFrozenTool({ ...frozen });
  return markUnavailableFrozenTool({
    ...frozen,
    impl: createDefaultUnavailableImpl(name, unavailableFrozenToolMessage(name)),
  });
}

export interface FrozenPrefixResult<TTool> {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly tools: readonly TTool[];
  /** Why each part was re-rendered for this Turn; absent when it stayed frozen. */
  readonly refreshed: {
    readonly systemPrompt?: PrefixRefreshReason;
    readonly tools?: PrefixRefreshReason;
  };
  /** The system prompt this Turn sends has no memory: it could not be read. */
  readonly memoryLeftOut?: true;
}

interface FrozenPrompt {
  readonly systemPrompt: string;
  readonly contextUsagePromptRanges?: readonly unknown[];
  readonly memoryEpoch: number;
  /** Rendered while memory could not be read: refreshed once it reads again. */
  readonly memoryMissing?: true;
}

interface FrozenTools {
  /** Inert baseline keeping exact first-turn order and definitions without live `impl` closures. */
  readonly baseline: readonly unknown[];
  readonly toolSettingsEpoch: number;
}

interface FrozenPrefix {
  readonly modelKey: string;
  readonly prompt: FrozenPrompt;
  readonly tools: FrozenTools;
}

/**
 * Process-local frozen prefixes, one per main conversation / compaction window.
 * Within a compaction window, the system prompt and tool declarations stay
 * byte-identical so the provider keeps hitting the same prompt cache.
 */
export class FrozenTurnPrefixes {
  private readonly frozen = new Map<string, FrozenPrefix>();
  private readonly rebuilt = new Set<string>();
  private memoryEpoch = 0;
  private toolSettingsEpoch = 0;

  /** The user edited or deleted memory in settings: the next Turn renders it. */
  memoryEdited(): void {
    this.memoryEpoch += 1;
  }

  /** The user changed plugins or tools in settings: the next Turn takes the new tools. */
  toolSettingsChanged(): void {
    this.toolSettingsEpoch += 1;
  }

  /** A segment rebuild (e.g. compaction) committed for this conversation. */
  segmentRebuilt(sessionId: string): void {
    if (this.frozen.has(sessionId)) this.rebuilt.add(sessionId);
  }

  forget(sessionId: string): void {
    this.frozen.delete(sessionId);
    this.rebuilt.delete(sessionId);
  }

  apply<TTool>(input: FrozenPrefixInput<TTool>): FrozenPrefixResult<TTool> {
    const previous = this.frozen.get(input.sessionId);
    const shared = sharedRefreshReason(previous, input, this.rebuilt.has(input.sessionId));
    this.rebuilt.delete(input.sessionId);
    const prompt = this.nextPrompt(previous, shared, input);
    const tools = this.nextTools(previous, shared, input);
    this.frozen.set(input.sessionId, {
      modelKey: input.modelKey,
      prompt: prompt.frozen,
      tools: tools.frozen,
    });
    return {
      systemPrompt: prompt.frozen.systemPrompt,
      ...(prompt.frozen.contextUsagePromptRanges
        ? { contextUsagePromptRanges: prompt.frozen.contextUsagePromptRanges }
        : {}),
      tools: tools.resolved,
      refreshed: {
        ...(prompt.reason ? { systemPrompt: prompt.reason } : {}),
        ...(tools.reason ? { tools: tools.reason } : {}),
      },
      ...(prompt.frozen.memoryMissing ? { memoryLeftOut: true as const } : {}),
    };
  }

  private nextPrompt(
    previous: FrozenPrefix | undefined,
    shared: PrefixRefreshReason | undefined,
    input: Pick<
      FrozenPrefixInput<unknown>,
      "systemPrompt" | "contextUsagePromptRanges" | "memoryUnreadable"
    >,
  ): { frozen: FrozenPrompt; reason?: PrefixRefreshReason } {
    const reason = shared ?? this.memoryRefresh(previous?.prompt, input.memoryUnreadable === true);
    if (previous && !reason) return { frozen: previous.prompt };
    return {
      frozen: {
        systemPrompt: input.systemPrompt,
        ...(input.contextUsagePromptRanges
          ? { contextUsagePromptRanges: input.contextUsagePromptRanges }
          : {}),
        memoryEpoch: this.memoryEpoch,
        ...(input.memoryUnreadable ? { memoryMissing: true as const } : {}),
      },
      ...(reason ? { reason } : {}),
    };
  }

  private memoryRefresh(
    frozen: FrozenPrompt | undefined,
    memoryUnreadable: boolean,
  ): PrefixRefreshReason | undefined {
    if (frozen?.memoryEpoch !== this.memoryEpoch) return "memory-edited";
    return frozen.memoryMissing && !memoryUnreadable ? "memory-readable" : undefined;
  }

  private nextTools<TTool>(
    previous: FrozenPrefix | undefined,
    shared: PrefixRefreshReason | undefined,
    input: FrozenPrefixInput<TTool>,
  ): { frozen: FrozenTools; resolved: readonly TTool[]; reason?: PrefixRefreshReason } {
    const reason =
      shared ??
      (previous?.tools.toolSettingsEpoch !== this.toolSettingsEpoch
        ? "tool-settings-changed"
        : undefined);
    const makeStub = (tool: TTool): TTool =>
      input.unavailableTool
        ? markUnavailableFrozenTool(input.unavailableTool(tool))
        : defaultUnavailableFrozenTool(tool, input.toolName(tool));
    if (previous && !reason) {
      const baseline = previous.tools.baseline as readonly TTool[];
      return {
        frozen: previous.tools,
        resolved: freezeTools(input, baseline, makeStub),
      };
    }
    const baseline = input.tools.map((tool) => makeStub(tool));
    return {
      frozen: { baseline, toolSettingsEpoch: this.toolSettingsEpoch },
      resolved: input.tools,
      ...(reason ? { reason } : {}),
    };
  }
}

function sharedRefreshReason(
  previous: FrozenPrefix | undefined,
  input: Pick<
    FrozenPrefixInput<unknown>,
    "nowMs" | "cacheTtlMs" | "lastModelRequestAtMs" | "modelKey"
  >,
  rebuilt: boolean,
): PrefixRefreshReason | undefined {
  if (!previous) return "first-turn";
  if (rebuilt) return "segment-rebuild";
  if (previous.modelKey !== input.modelKey) return "model-changed";
  if (
    input.cacheTtlMs !== undefined &&
    input.lastModelRequestAtMs !== undefined &&
    input.nowMs - input.lastModelRequestAtMs > input.cacheTtlMs
  ) {
    return "cache-expired";
  }
  return undefined;
}

function freezeTools<TTool>(
  input: FrozenPrefixInput<TTool>,
  baseline: readonly TTool[],
  makeUnavailableStub: (frozen: TTool) => TTool,
): TTool[] {
  const current = new Map(input.tools.map((tool) => [input.toolName(tool), tool]));
  return baseline.map((tool) => {
    const live = current.get(input.toolName(tool));
    return live ? input.freezeTool(live, tool) : makeUnavailableStub(tool);
  });
}

// ---------------------------------------------------------------------------
// Trailing Tool Availability Update Notice (adapted from skill-catalog-window/notice.ts)
// ---------------------------------------------------------------------------

export const TOOL_AVAILABILITY_NOTICE_TAG = "<tool-availability-update>";
export const TOOL_AVAILABILITY_CUSTOM_TYPE = "eda.harness.tool_availability";

export interface ToolAvailabilityDelta {
  /** Tools declared in this window's frozen baseline that are currently disabled in settings. */
  readonly disabledInWindow: readonly string[];
  /** Previously disabled tools that were re-enabled in this window. */
  readonly reenabledInWindow: readonly string[];
  /** Newly enabled optional tools omitted from this window's frozen declarations (active next compaction/session). */
  readonly pendingNextWindow: readonly string[];
}

function quoteToolName(name: string): string {
  const safe = name
    .replace(/[\r\n]+/g, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
  return `"${safe}"`;
}

/**
 * Render a complete-state trailing `<system-reminder><tool-availability-update>...</tool-availability-update></system-reminder>`
 * notice so the model knows about mid-window tool toggles without mutating the cached `/tools` prefix.
 */
export function renderToolAvailabilityNotice(delta: ToolAvailabilityDelta): string {
  const disabled = [...delta.disabledInWindow].sort();
  const reenabled = [...delta.reenabledInWindow].sort();
  const pending = [...delta.pendingNextWindow].sort();
  const hasDeviation = disabled.length > 0 || pending.length > 0;

  const lines: string[] = [
    "<system-reminder>",
    TOOL_AVAILABILITY_NOTICE_TAG,
    "Supersedes prior tool-availability updates; unlisted tools remain as declared.",
  ];

  if (!hasDeviation) {
    lines.push("All declared tools are back to baseline availability.");
  }
  if (disabled.length > 0) {
    lines.push(
      "Disabled now (schema kept for cache; do not call):",
      ...disabled.map((name) => `- ${quoteToolName(name)}`),
    );
  }
  if (reenabled.length > 0) {
    lines.push(
      "Re-enabled now:",
      ...reenabled.map((name) => `- ${quoteToolName(name)}`),
    );
  }
  if (pending.length > 0) {
    lines.push(
      "Enabled for next compaction/session (not declared in this window):",
      ...pending.map((name) => `- ${quoteToolName(name)}`),
    );
  }

  lines.push("</tool-availability-update>", "</system-reminder>");
  return lines.join("\n");
}

/**
 * Standard Pi tool result returned if a model calls a tool that is disabled
 * within the current frozen compaction window.
 */
export function buildUnavailableToolResult(toolName: string): {
  content: [{ type: "text"; text: string }];
  details: {
    ok: false;
    error: string;
    tool: string;
    unavailableInCurrentTurn: true;
    frozenWindowDisabled: true;
  };
  isError: true;
} {
  const message = unavailableFrozenToolMessage(toolName);
  return {
    content: [{ type: "text", text: message }],
    details: {
      ok: false,
      error: message,
      tool: toolName,
      unavailableInCurrentTurn: true,
      frozenWindowDisabled: true,
    },
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// Managed Optional Tool Resolution & WindowFreeze Session Controller
// ---------------------------------------------------------------------------

export interface OptionalToolsEnabledState {
  readonly visionEnabled: boolean;
  readonly ocrEnabled: boolean;
  readonly memoryEnabled: boolean;
  readonly advisorToolEnabled?: boolean;
}

const VISION_ELIGIBLE_ROLES = new Set<string>([
  "selection",
  "script",
  "audit",
  "pcb_handoff",
  "general",
]);

const OCR_ELIGIBLE_ROLES = new Set<string>(["selection", "library", "general"]);

const MEMORY_ELIGIBLE_ROLES = new Set<string>([
  "selection",
  "orchestrator",
  "audit",
  "pcb_handoff",
  "general",
]);

export const MANAGED_OPTIONAL_TOOL_NAMES = [
  "eda_analyze_image",
  "ocr_datasheet_pages",
  "search_parts_memory",
  "eda_advisor",
] as const;

/**
 * Compute desired active tool list for a role given current active tools and live settings flags.
 * Pure helper preserving tool ordering deterministically.
 */
export function computeDesiredActiveTools(opts: {
  readonly role: string;
  readonly currentActiveTools: readonly string[];
  readonly registeredToolNames?: ReadonlySet<string>;
  readonly flags: OptionalToolsEnabledState;
}): string[] {
  const role = (opts.role || "general").trim().toLowerCase();
  const reg = opts.registeredToolNames;
  const isRegistered = (name: string): boolean => !reg || reg.has(name);

  let next = [...opts.currentActiveTools];
  const syncTool = (toolName: string, wantActive: boolean) => {
    const has = next.includes(toolName);
    if (!wantActive && has) {
      next = next.filter((n) => n !== toolName);
    } else if (wantActive && !has && isRegistered(toolName)) {
      next = [...next, toolName];
    }
  };

  // eda_analyze_image is registered unconditionally in index.ts, so ineligible roles must strip it.
  syncTool("eda_analyze_image", VISION_ELIGIBLE_ROLES.has(role) && opts.flags.visionEnabled);

  if (OCR_ELIGIBLE_ROLES.has(role)) {
    syncTool("ocr_datasheet_pages", opts.flags.ocrEnabled);
  } else if (next.includes("ocr_datasheet_pages")) {
    syncTool("ocr_datasheet_pages", false);
  }

  if (MEMORY_ELIGIBLE_ROLES.has(role)) {
    syncTool("search_parts_memory", opts.flags.memoryEnabled);
  } else if (next.includes("search_parts_memory")) {
    syncTool("search_parts_memory", false);
  }

  if (opts.flags.advisorToolEnabled !== undefined) {
    syncTool("eda_advisor", opts.flags.advisorToolEnabled);
  }

  return next;
}

export interface PrefixTelemetryRecord {
  readonly callId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
  readonly comparison: PrefixComparison;
  readonly timestampMs: number;
}

export interface PrefixTelemetrySnapshot {
  readonly totalRequests: number;
  readonly counts: Record<PrefixRelation, number>;
  readonly lastComparison?: PrefixComparison;
  readonly lastCallId?: string;
  readonly divergences: readonly PrefixTelemetryRecord[];
}

interface FrozenToolDescriptor {
  readonly name: string;
}

export interface WindowFreezeTurnInput {
  readonly sessionId: string;
  readonly role: string;
  readonly nowMs: number;
  readonly modelKey: string;
  readonly api?: string;
  readonly cacheRetention?: "none" | "short" | "long";
  readonly windowFreezeEnabled: boolean;
  readonly currentActiveTools: readonly string[];
  readonly registeredToolNames?: ReadonlySet<string>;
  readonly flags: OptionalToolsEnabledState;
  readonly baseSystemPrompt: string;
  readonly advisorGuidance?: string;
}

export interface WindowFreezeTurnDecision {
  readonly shouldSetActiveTools: boolean;
  readonly activeToolsToSet?: string[];
  readonly frozenToolNames: readonly string[];
  readonly systemPromptOverride?: string;
  readonly noticeText?: string;
  readonly noticeDelta?: ToolAvailabilityDelta;
  readonly refreshedToolsReason?: PrefixRefreshReason;
  readonly refreshedPromptReason?: PrefixRefreshReason;
}

const MAX_RECORDED_DIVERGENCES = 20;

/**
 * Stateful compaction-window freeze & prefix-telemetry controller.
 * Wraps `FrozenTurnPrefixes` + `compareContextPrefix` cleanly for Pi's ExtensionAPI.
 */
export class WindowFreezeController {
  private readonly prefixes = new FrozenTurnPrefixes();
  private lastSessionId = "default";
  private lastModelRequestAtMs: number | undefined;
  private frozenToolNames: readonly string[] | undefined;
  private frozenPromptAugmented = false;
  private disabledTools = new Set<string>();
  private lastNotifiedSignature = "";

  // Prefix telemetry state
  private captureEpoch = 1;
  private requestCounter = 0;
  private lastComparableCall: ComparableCall | undefined;
  private readonly relationCounts: Record<PrefixRelation, number> = {
    EPOCH_START: 0,
    IDENTICAL: 0,
    APPEND_ONLY: 0,
    DIVERGED: 0,
    NOT_COMPARABLE: 0,
  };
  private lastComparison: PrefixComparison | undefined;
  private lastCallId: string | undefined;
  private readonly divergences: PrefixTelemetryRecord[] = [];

  /** Reset the current compaction window (called on session_start/compact/switch/fork/tree). */
  resetWindow(sessionId?: string, opts?: { resetTelemetryBaseline?: boolean }): void {
    const sid = sessionId || this.lastSessionId;
    this.prefixes.segmentRebuilt(sid);
    this.prefixes.forget(sid);
    this.frozenToolNames = undefined;
    this.frozenPromptAugmented = false;
    this.disabledTools.clear();
    this.lastNotifiedSignature = "";
    this.lastModelRequestAtMs = undefined;
    if (opts?.resetTelemetryBaseline !== false) {
      this.captureEpoch += 1;
      this.lastComparableCall = undefined;
    }
  }

  /** Whether a frozen-declared tool has been disabled mid-window and must return an error stub. */
  isToolDisabledInWindow(toolName: string): boolean {
    return this.disabledTools.has(toolName);
  }

  getDisabledToolsInWindow(): string[] {
    return [...this.disabledTools].sort();
  }

  getFrozenTools(): readonly string[] | undefined {
    return this.frozenToolNames ? [...this.frozenToolNames] : undefined;
  }

  /**
   * Evaluate one `before_agent_start` turn against the frozen compaction window.
   */
  evaluateBeforeAgentStart(input: WindowFreezeTurnInput): WindowFreezeTurnDecision {
    const sessionId = input.sessionId || "default";
    if (sessionId !== this.lastSessionId) {
      this.resetWindow(this.lastSessionId, { resetTelemetryBaseline: true });
      this.lastSessionId = sessionId;
    }

    const desiredTools = computeDesiredActiveTools({
      role: input.role,
      currentActiveTools: input.currentActiveTools,
      registeredToolNames: input.registeredToolNames,
      flags: input.flags,
    });

    // When WindowFreeze is explicitly disabled in config, let tool changes propagate live.
    if (!input.windowFreezeEnabled && this.frozenToolNames) {
      const changed =
        desiredTools.length !== this.frozenToolNames.length ||
        desiredTools.some((t, i) => t !== this.frozenToolNames![i]);
      if (changed) {
        this.prefixes.toolSettingsChanged();
      }
    }

    const cacheTtlMs = input.api
      ? resolvePromptCacheTtlMs({
          api: input.api,
          cacheRetention: input.cacheRetention,
        })
      : undefined;

    const candidateGuidance = input.advisorGuidance?.trim();
    const candidateSystemPrompt = candidateGuidance
      ? `${input.baseSystemPrompt}\n\n${candidateGuidance}`
      : input.baseSystemPrompt;

    const liveDescriptors: FrozenToolDescriptor[] = desiredTools.map((name) => ({ name }));
    const applied = this.prefixes.apply<FrozenToolDescriptor>({
      sessionId,
      nowMs: input.nowMs,
      cacheTtlMs,
      lastModelRequestAtMs: this.lastModelRequestAtMs,
      modelKey: input.modelKey,
      systemPrompt: candidateSystemPrompt,
      tools: liveDescriptors,
      toolName: (t) => t.name,
      freezeTool: (current) => current,
      unavailableTool: (frozen) => ({ name: frozen.name }),
    });

    const resolvedNames = applied.tools.map((t) => t.name);
    const refreshedTools = applied.refreshed.tools;
    const refreshedPrompt = applied.refreshed.systemPrompt;

    if (refreshedPrompt) {
      this.frozenPromptAugmented = Boolean(candidateGuidance);
    }

    // Track timestamp for cache TTL expiry calculation.
    this.lastModelRequestAtMs = input.nowMs;

    if (refreshedTools) {
      this.frozenToolNames = resolvedNames;
      this.disabledTools.clear();
      this.lastNotifiedSignature = "";

      const needsSetActive =
        resolvedNames.length !== input.currentActiveTools.length ||
        resolvedNames.some((name, idx) => name !== input.currentActiveTools[idx]);

      return {
        shouldSetActiveTools: needsSetActive,
        ...(needsSetActive ? { activeToolsToSet: [...resolvedNames] } : {}),
        frozenToolNames: [...resolvedNames],
        ...(this.frozenPromptAugmented ? { systemPromptOverride: applied.systemPrompt } : {}),
        refreshedToolsReason: refreshedTools,
        ...(refreshedPrompt ? { refreshedPromptReason: refreshedPrompt } : {}),
      };
    }

    // Mid-window frozen turn: NEVER call pi.setActiveTools; track disabled tools & emit trailing notice on delta.
    const prevDisabled = new Set(this.disabledTools);
    const nextDisabled = new Set<string>();
    for (const tool of applied.tools) {
      if (isUnavailableFrozenTool(tool)) {
        nextDisabled.add(tool.name);
      }
    }
    this.disabledTools = nextDisabled;

    const frozenSet = new Set(resolvedNames);
    const pendingNextWindow = desiredTools.filter(
      (name) =>
        !frozenSet.has(name) &&
        (MANAGED_OPTIONAL_TOOL_NAMES as readonly string[]).includes(name),
    );
    const reenabledInWindow = [...prevDisabled].filter((name) => !nextDisabled.has(name));
    const disabledList = [...nextDisabled].sort();
    const pendingList = [...pendingNextWindow].sort();
    const signature = JSON.stringify({ d: disabledList, p: pendingList });

    let noticeText: string | undefined;
    let noticeDelta: ToolAvailabilityDelta | undefined;
    if (signature !== this.lastNotifiedSignature) {
      const hadPriorNotice = this.lastNotifiedSignature !== "";
      const hasAnyDeviation = disabledList.length > 0 || pendingList.length > 0;
      if (hasAnyDeviation || hadPriorNotice) {
        noticeDelta = {
          disabledInWindow: disabledList,
          reenabledInWindow: reenabledInWindow.sort(),
          pendingNextWindow: pendingList,
        };
        noticeText = renderToolAvailabilityNotice(noticeDelta);
      }
      this.lastNotifiedSignature = signature;
    }

    return {
      shouldSetActiveTools: false,
      frozenToolNames: [...resolvedNames],
      ...(this.frozenPromptAugmented ? { systemPromptOverride: applied.systemPrompt } : {}),
      ...(noticeText ? { noticeText, noticeDelta } : {}),
      ...(refreshedPrompt ? { refreshedPromptReason: refreshedPrompt } : {}),
    };
  }

  /**
   * Pure read-only prefix stability telemetry observer for `before_provider_request`.
   * Never throws and never mutates the provider payload.
   */
  observeProviderRequest(opts: {
    readonly payload: unknown;
    readonly providerId?: string;
    readonly modelId?: string;
    readonly apiId?: string;
    readonly nowMs: number;
    readonly enabled: boolean;
  }): PrefixComparison | undefined {
    this.lastModelRequestAtMs = opts.nowMs;
    if (!opts.enabled) return undefined;

    try {
      this.requestCounter += 1;
      const callId = `req-${this.requestCounter}`;
      const apiId = resolveComparableApiId(opts.apiId, opts.payload);
      let requestJson: string | undefined;
      if (opts.payload !== undefined) {
        requestJson =
          typeof opts.payload === "string" ? opts.payload : JSON.stringify(opts.payload);
      }
      const current: ComparableCall = {
        callId,
        providerId: (opts.providerId ?? "unknown").trim() || "unknown",
        modelId: (opts.modelId ?? "unknown").trim() || "unknown",
        apiId,
        captureEpoch: this.captureEpoch,
        requestJson,
      };
      const comparison = compareContextPrefix(current, this.lastComparableCall);
      this.relationCounts[comparison.relation] += 1;
      this.lastComparison = comparison;
      this.lastCallId = callId;

      if (comparison.relation === "DIVERGED") {
        this.divergences.push({
          callId,
          providerId: current.providerId,
          modelId: current.modelId,
          apiId: current.apiId,
          comparison,
          timestampMs: opts.nowMs,
        });
        if (this.divergences.length > MAX_RECORDED_DIVERGENCES) {
          this.divergences.splice(0, this.divergences.length - MAX_RECORDED_DIVERGENCES);
        }
      }

      if (comparison.relation !== "NOT_COMPARABLE") {
        this.lastComparableCall = current;
      }
      return comparison;
    } catch {
      return undefined;
    }
  }

  getPrefixTelemetry(): PrefixTelemetrySnapshot {
    return {
      totalRequests: this.requestCounter,
      counts: { ...this.relationCounts },
      ...(this.lastComparison ? { lastComparison: this.lastComparison } : {}),
      ...(this.lastCallId ? { lastCallId: this.lastCallId } : {}),
      divergences: [...this.divergences],
    };
  }
}
