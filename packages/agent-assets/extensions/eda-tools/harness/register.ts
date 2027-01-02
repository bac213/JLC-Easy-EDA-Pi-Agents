// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// Unified Pi Extension registration for WindowFreeze, PrefixComparator telemetry,
// 0.6 Lmax Early Compaction, and the External EDA Constraint Ledger.

import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readAgentHarnessConfig, type AgentHarnessConfigFile } from "./config";
import type { ConstraintLedgerWriteResult } from "./constraintLedger";
import {
  EarlyCompactController,
  POST_COMPACT_REMINDER_CUSTOM_TYPE,
  type EarlyCompactDiagnosticState,
} from "./earlyCompact";
import {
  TOOL_AVAILABILITY_CUSTOM_TYPE,
  WindowFreezeController,
  unavailableFrozenToolMessage,
  type PrefixTelemetrySnapshot,
} from "./windowFreeze";

export interface RegisterHarnessEfficiencyOptions {
  readonly role: string;
  readonly piHomeDir?: string;
  readonly readToolsEnabledState: () => {
    visionEnabled: boolean;
    ocrEnabled: boolean;
    memoryEnabled: boolean;
  };
  readonly isAdvisorToolEnabled?: () => boolean;
  readonly getAdvisorSystemPromptGuidance?: () => string | undefined;
  readonly onBeforeAgentStartReset?: (event: BeforeAgentStartEvent, ctx: ExtensionContext) => void;
  readonly now?: () => number;
  readonly cooldownTurns?: number;
}

export interface HarnessEfficiencyHandle {
  isToolDisabledInWindow(toolName: string): boolean;
  getDisabledToolsInWindow(): string[];
  getFrozenTools(): readonly string[] | undefined;
  getPrefixTelemetry(): PrefixTelemetrySnapshot;
  getEarlyCompactState(): EarlyCompactDiagnosticState;
  refreshConstraintLedgerNow(cwd: string): ConstraintLedgerWriteResult | null;
  resetWindow(sessionId?: string): void;
}

function resolveSessionId(ctx?: Pick<ExtensionContext, "sessionManager">): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    if (typeof id === "string" && id.trim()) return id.trim();
  } catch {
    // ignore
  }
  return process.env.EDA_SESSION_ID?.trim() || "default";
}

function resolveModelKey(ctx?: Pick<ExtensionContext, "model">): string {
  const m = ctx?.model;
  if (!m) return "default";
  return `${m.provider ?? ""}:${m.api ?? ""}:${m.id ?? ""}`;
}

export function registerHarnessEfficiency(
  pi: ExtensionAPI,
  opts: RegisterHarnessEfficiencyOptions,
): HarnessEfficiencyHandle {
  const role = (opts.role || "general").trim().toLowerCase() || "general";
  const nowFn = opts.now ?? Date.now;

  const windowFreeze = new WindowFreezeController();
  const earlyCompact = new EarlyCompactController({
    role,
    cooldownTurns: opts.cooldownTurns,
    now: nowFn,
  });

  function readLiveConfig(): AgentHarnessConfigFile {
    return readAgentHarnessConfig(opts.piHomeDir);
  }

  function resetAllWindows(ctx?: Pick<ExtensionContext, "sessionManager">, resetSessionCounters = true): void {
    windowFreeze.resetWindow(resolveSessionId(ctx), { resetTelemetryBaseline: true });
    if (resetSessionCounters) {
      earlyCompact.resetSession();
    }
  }

  // Compaction window & session lifecycle boundaries
  pi.on("session_start", (_event, ctx) => {
    resetAllWindows(ctx, true);
  });
  pi.on("session_before_switch", (_event, ctx) => {
    resetAllWindows(ctx, true);
  });
  pi.on("session_before_fork", (_event, ctx) => {
    resetAllWindows(ctx, true);
  });
  pi.on("session_tree", (_event, ctx) => {
    resetAllWindows(ctx, true);
  });
  pi.on("session_before_compact", (event, ctx) => {
    earlyCompact.handleBeforeCompact(event, ctx, readLiveConfig());
  });
  pi.on("session_compact", (_event, ctx) => {
    // Compaction starts a brand-new prompt-cache window; unfreeze tools & prompt cleanly.
    windowFreeze.resetWindow(resolveSessionId(ctx), { resetTelemetryBaseline: true });
    earlyCompact.handleAfterCompact(readLiveConfig());
  });
  pi.on("session_compact_failed", () => {
    earlyCompact.handleCompactFailed();
  });

  // Freeze tool loadout + advisor system prompt guidance once per compaction window
  pi.on("before_agent_start", (event, ctx) => {
    opts.onBeforeAgentStartReset?.(event, ctx);

    const cfg = readLiveConfig();
    const flags = opts.readToolsEnabledState();
    const advisorToolEnabled = opts.isAdvisorToolEnabled?.();
    const advisorGuidance = opts.getAdvisorSystemPromptGuidance?.();

    const currentActiveTools = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : [];
    const registeredToolNames =
      typeof pi.getAllTools === "function"
        ? new Set(pi.getAllTools().map((t) => t.name))
        : undefined;

    const decision = windowFreeze.evaluateBeforeAgentStart({
      sessionId: resolveSessionId(ctx),
      role,
      nowMs: nowFn(),
      modelKey: resolveModelKey(ctx),
      api: ctx.model?.api,
      windowFreezeEnabled: cfg.windowFreezeEnabled,
      currentActiveTools,
      registeredToolNames,
      flags: {
        visionEnabled: flags.visionEnabled,
        ocrEnabled: flags.ocrEnabled,
        memoryEnabled: flags.memoryEnabled,
        ...(advisorToolEnabled !== undefined ? { advisorToolEnabled } : {}),
      },
      baseSystemPrompt: event.systemPrompt ?? "",
      advisorGuidance,
    });

    if (decision.shouldSetActiveTools && decision.activeToolsToSet && typeof pi.setActiveTools === "function") {
      pi.setActiveTools(decision.activeToolsToSet);
    }

    const postCompactReminder = earlyCompact.consumePostCompactReminder();
    const trailingParts: string[] = [];
    if (postCompactReminder) trailingParts.push(postCompactReminder);
    if (decision.noticeText) trailingParts.push(decision.noticeText);

    const result: {
      systemPrompt?: string;
      message?: {
        customType: string;
        content: string;
        display: boolean;
        details?: unknown;
      };
    } = {};

    if (decision.systemPromptOverride !== undefined) {
      result.systemPrompt = decision.systemPromptOverride;
    }

    if (trailingParts.length > 0) {
      const customType = decision.noticeText
        ? TOOL_AVAILABILITY_CUSTOM_TYPE
        : POST_COMPACT_REMINDER_CUSTOM_TYPE;
      result.message = {
        customType,
        content: trailingParts.join("\n\n"),
        display: false,
        details: {
          ...(decision.noticeDelta ? { delta: decision.noticeDelta } : {}),
          ...(postCompactReminder ? { postCompactAnchor: true } : {}),
        },
      };
    }

    if (result.systemPrompt !== undefined || result.message !== undefined) {
      return result;
    }
    return undefined;
  });

  // Safety guard: block calls to any tool disabled mid-window while keeping its frozen declaration
  pi.on("tool_call", (event) => {
    if (windowFreeze.isToolDisabledInWindow(event.toolName)) {
      return {
        block: true,
        reason: unavailableFrozenToolMessage(event.toolName),
      };
    }
    return undefined;
  });

  // Passive dead-end capture + repeated unchanged `read` polling guard on tool_result
  pi.on("tool_result", (event) => {
    const warning = earlyCompact.observeToolResult(
      event.toolName,
      event.content,
      Boolean(event.isError),
      (event as { input?: Record<string, unknown> }).input,
    );
    if (!warning) return undefined;
    const blocks = Array.isArray(event.content) ? event.content : [];
    return {
      content: [...blocks, { type: "text" as const, text: warning }],
    };
  });

  // Read-only prefix stability diagnostics via compareContextPrefix
  pi.on("before_provider_request", (event, ctx) => {
    const cfg = readLiveConfig();
    windowFreeze.observeProviderRequest({
      payload: event.payload,
      providerId: ctx.model?.provider,
      modelId: ctx.model?.id,
      apiId: ctx.model?.api,
      nowMs: nowFn(),
      enabled: cfg.prefixTelemetryEnabled,
    });
    // Pure read-only observer: never alter provider request payload.
    return undefined;
  });

  // 0.6 Lmax early compaction check on safe turn boundaries
  pi.on("turn_end", (event, ctx) => {
    earlyCompact.handleTurnEnd(event, ctx, readLiveConfig());
  });

  return {
    isToolDisabledInWindow: (toolName: string) => windowFreeze.isToolDisabledInWindow(toolName),
    getDisabledToolsInWindow: () => windowFreeze.getDisabledToolsInWindow(),
    getFrozenTools: () => windowFreeze.getFrozenTools(),
    getPrefixTelemetry: () => windowFreeze.getPrefixTelemetry(),
    getEarlyCompactState: () => earlyCompact.getDiagnosticState(),
    refreshConstraintLedgerNow: (cwd: string) => earlyCompact.refreshLedger(cwd),
    resetWindow: (sessionId?: string) => windowFreeze.resetWindow(sessionId),
  };
}
