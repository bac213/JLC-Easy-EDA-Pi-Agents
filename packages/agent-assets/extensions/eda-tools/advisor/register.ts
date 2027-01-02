// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)

import { Type } from "typebox";
import type {
  AgentToolResult,
  CustomMessageEntryDraft,
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  ADVISOR_REVIEW_CUSTOM_TYPE,
  ADVISOR_STALL_COOLDOWN_STEPS,
  ADVISOR_STALL_NO_IMPROVEMENT_RUNS,
  ADVISOR_STALL_READONLY_AFTER_ERROR_STEPS,
  ADVISOR_TOOL_NAME,
  isAdvisorReviewMarker,
  isAdvisorReviewUserContent,
  type AdvisorReviewDetails,
  type AdvisorTriggerReason,
} from "./constants";
import {
  isAdvisorToolEnabledForRole,
  resolveRoleAdvisorConfig,
  type RoleAdvisorConfig,
} from "./config";
import {
  ADVISOR_SYSTEM_PROMPT_GUIDANCE,
  ADVISOR_TOOL_DESCRIPTION,
  COMPACTION_REVIEW_NOTE,
  DOES_NOT_FIT_TEXT,
  PROACTIVE_REVIEW_NOTE,
  buildProactiveAdvisorSystemPrompt,
  buildStallReviewClosingNote,
  buildToolAdvisorSystemPrompt,
  formatAdvisorReviewBody,
  formatAdvisorReviewContent,
  summarizeReviewText,
} from "./prompts";
import {
  buildAdvisorReviewDetails,
  canFitAdvisorReview,
  createSteerAbortReason,
  isToolErrorOutcome,
  projectMessagesForAdvisor,
  runAdvisorConsultation,
  type AdvisorLogger,
  type AdvisorModelLike,
  type AdvisorSettlement,
} from "./engine";
import type { AdvisorLlmMessage } from "./transcript";

// ---------------------------------------------------------------------------
// Locked Export Contract (consumed by harness-cache in eda-tools/index.ts)
// ---------------------------------------------------------------------------

export interface RegisterAdvisorOptions {
  role: string;
  piHomeDir?: string;
  isToolDisabledInWindow?: (toolName: string) => boolean;
  /** Optional clock override for deterministic tests. */
  nowMs?: () => number;
  /** Optional backoff delay override (ms) for transient network retries in tests. */
  retryDelayMs?: number;
  /** Optional diagnostic logger. */
  logger?: AdvisorLogger;
}

export interface AdvisorHandle {
  isToolModeActiveForRole(): boolean;
  getSystemPromptGuidance(): string | undefined;
  notifyExternalStall(reason: string): void;
}

export const edaAdvisorParams = Type.Object(
  {
    question: Type.Optional(
      Type.String({
        description: "Specific engineering question, trade-off, or deadlock to focus the review on.",
      }),
    ),
  },
  { additionalProperties: false },
);

// ---------------------------------------------------------------------------
// Step Counting & Message Predicates (ported from advisor-review.ts)
// ---------------------------------------------------------------------------

const SYSTEM_REMINDER_ONLY_RE = /<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu;

type AnyMessage = { readonly role?: unknown } & Record<string, unknown>;

function isCompactionSummary(message: AnyMessage): boolean {
  return (
    message.role === "compactionSummary" || Boolean(Reflect.get(message, "archonCompaction"))
  );
}

function hasAssistantToolCall(message: AnyMessage): boolean {
  if (message.role !== "assistant") return false;
  const content = Reflect.get(message, "content");
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block && typeof block === "object" && Reflect.get(block, "type") === "toolCall",
  );
}

function hasAdvisorToolCall(message: AnyMessage): boolean {
  if (message.role !== "assistant") return false;
  const content = Reflect.get(message, "content");
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block &&
      typeof block === "object" &&
      Reflect.get(block, "type") === "toolCall" &&
      Reflect.get(block, "name") === ADVISOR_TOOL_NAME,
  );
}

function isFinalAssistantReply(message: AnyMessage): boolean {
  if (message.role !== "assistant") return false;
  const stopReason = Reflect.get(message, "stopReason");
  if (stopReason === "toolUse") return false;
  return !hasAssistantToolCall(message);
}

function isReminderOnlyUserMessage(message: AnyMessage): boolean {
  if (message.role !== "user") return false;
  const content = Reflect.get(message, "content");
  const isOnlyReminders = (text: string) => text.replace(SYSTEM_REMINDER_ONLY_RE, "").trim() === "";
  if (typeof content === "string") return isOnlyReminders(content);
  if (!Array.isArray(content)) return false;
  return content.every(
    (part) =>
      part &&
      typeof part === "object" &&
      Reflect.get(part, "type") === "text" &&
      typeof Reflect.get(part, "text") === "string" &&
      isOnlyReminders(String(Reflect.get(part, "text"))),
  );
}

function isGenuineUserMessage(message: AnyMessage): boolean {
  if (message.role !== "user") return false;
  if (Reflect.get(message, "archonCompaction")) return false;
  const content = Reflect.get(message, "content");
  if (isAdvisorReviewUserContent(content)) return false;
  if (isReminderOnlyUserMessage(message)) return false;
  return true;
}

function followsCompaction(messages: readonly AnyMessage[], index: number): boolean {
  for (let before = index - 1; before >= 0; before -= 1) {
    const msg = messages[before];
    if (!msg) return false;
    if (isCompactionSummary(msg)) return true;
    if (msg.role !== "custom") return false;
  }
  return false;
}

/**
 * Assistant steps since the latest advisor review, `eda_advisor` tool call, final assistant reply,
 * compaction summary, or genuine user input, counting backwards from the end of history.
 */
export function stepsSinceReview(messages: readonly AnyMessage[]): {
  readonly steps: number;
  readonly compacted: boolean;
  readonly hasPriorReview: boolean;
} {
  let steps = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (isAdvisorReviewMarker(message) || hasAdvisorToolCall(message)) {
      return { steps, compacted: false, hasPriorReview: true };
    }
    if (isFinalAssistantReply(message)) {
      return { steps, compacted: false, hasPriorReview: false };
    }
    if (isCompactionSummary(message)) {
      return { steps, compacted: true, hasPriorReview: false };
    }
    if (isGenuineUserMessage(message)) {
      return {
        steps,
        compacted: followsCompaction(messages, index),
        hasPriorReview: false,
      };
    }
    if (message.role === "assistant") steps += 1;
  }
  return { steps, compacted: false, hasPriorReview: false };
}

function isCompletedWorkMessage(message: AnyMessage): boolean {
  return message.role === "toolResult" || message.role === "assistant";
}

function invalidatesBufferedReview(message: AnyMessage): boolean {
  return isGenuineUserMessage(message) || isFinalAssistantReply(message);
}

// ---------------------------------------------------------------------------
// EDA Stall Telemetry Tracker
// ---------------------------------------------------------------------------

const ROUTING_OR_REWORK_TOOLS = new Set<string>([
  "eda_pcb_route",
  "eda_pcb_patch",
  "eda_pcb_block_build",
  "eda_pcb_block_pack",
  "eda_pcb_trial_edit",
  "eda_sch_place",
  "eda_sch_connect",
  "eda_sch_edit",
]);

const READ_ONLY_QUERY_TOOLS = new Set<string>([
  "eda_pcb_overview",
  "eda_project_overview",
  "eda_schematic_summary",
  "eda_netlist_query",
  "eda_component_pins",
  "eda_query",
  "eda_pcb_tool_spec",
  "eda_pcb_voxel_map",
  "eda_pcb_topology_matrix",
  "eda_pcb_load_module_digests",
  "eda_pcb_handoff_scan",
  "eda_agent_whoami",
  "read",
  "grep",
  "find",
  "ls",
]);

const WRITE_PROGRESS_TOOLS = new Set<string>([
  "eda_pcb_route",
  "eda_pcb_patch",
  "eda_pcb_block_build",
  "eda_pcb_block_pack",
  "eda_pcb_trial_edit",
  "eda_pcb_save_floorplan",
  "eda_pcb_set_board_outline",
  "eda_pcb_constraints",
  "eda_sch_place",
  "eda_sch_connect",
  "eda_sch_edit",
  "eda_sch_tidy",
  "eda_lib_build_device",
  "eda_lib_complete_module",
  "write",
  "edit",
]);

export const ADVISOR_PLATEAU_STOP_LOSS_RUNS = 3;
export const ADVISOR_PLATEAU_MIN_IMPROVEMENT_RATIO = 0.01;
export const ADVISOR_PLATEAU_STOP_LOSS_REASON =
  "plateau_stop_loss: 连续3轮净进展<1%，立即止损，停止盲目重跑，改用确定性尺子(qfn_escape/via_pockets/edit_explicit)或扩大局部沙盘返工/上报";

interface ReworkQualitySnapshot {
  unroutedNonGnd?: number;
  drcCount?: number;
  beforeUnroutedNonGnd?: number;
  beforeDrcCount?: number;
}

export class EdaStallDetector {
  private lastBaseline: { unroutedNonGnd?: number; drcCount?: number } | null = null;
  private stagnantReworkCalls = 0;
  private lastPlateauUnresolved: number | undefined;
  private plateauReworkCalls = 0;
  private pendingErrorTool: string | undefined;
  private readOnlyCallsAfterError = 0;
  private externalReason: string | undefined;
  private pendingReason: string | undefined;

  reset(): void {
    this.lastBaseline = null;
    this.stagnantReworkCalls = 0;
    this.lastPlateauUnresolved = undefined;
    this.plateauReworkCalls = 0;
    this.pendingErrorTool = undefined;
    this.readOnlyCallsAfterError = 0;
    this.externalReason = undefined;
    this.pendingReason = undefined;
  }

  clearPendingTrigger(): void {
    this.stagnantReworkCalls = 0;
    this.plateauReworkCalls = 0;
    this.pendingErrorTool = undefined;
    this.readOnlyCallsAfterError = 0;
    this.externalReason = undefined;
    this.pendingReason = undefined;
  }

  notifyExternal(reason: string): void {
    const clean = reason.trim();
    this.externalReason = clean || "external_stall";
  }

  observeToolResult(event: {
    readonly toolName: string;
    readonly input?: Record<string, unknown>;
    readonly content?: unknown;
    readonly isError?: boolean;
  }): void {
    const toolName = event.toolName || "";
    const parsed = extractJsonObjectFromContent(event.content);
    const rawText = extractRawTextFromContent(event.content);
    const isReadOnly = classifyReadOnlyTool(toolName, event.input);
    const isRoutingOrRework = classifyRoutingOrReworkTool(toolName, event.input);
    const isSubstantiveWrite =
      !isReadOnly && (isRoutingOrRework || WRITE_PROGRESS_TOOLS.has(toolName));

    const analysisObj = asRecord(parsed?.analysis);
    const metaObj = asRecord(parsed?.meta);
    const hasTimeoutOrError =
      event.isError === true ||
      parsed?.ok === false ||
      parsed?.degraded === true ||
      analysisObj?.ok === false ||
      analysisObj?.degraded === true ||
      metaObj?.ok === false ||
      metaObj?.degraded === true ||
      /\b(?:timed?\s*out|timeout|ETIMEDOUT)\b/iu.test(rawText);

    // Track Signal 2: tool timeout/failure (including analysis tools like analyze.congestion_probe)
    // followed by >= 3 consecutive read-only query calls without corrective write action.
    if (hasTimeoutOrError && (!isReadOnly || !this.pendingErrorTool)) {
      this.pendingErrorTool = formatToolIdentity(toolName, event.input);
      this.readOnlyCallsAfterError = 0;
    } else if (this.pendingErrorTool) {
      if (isReadOnly) {
        this.readOnlyCallsAfterError += 1;
        if (this.readOnlyCallsAfterError >= ADVISOR_STALL_READONLY_AFTER_ERROR_STEPS) {
          this.pendingReason = `tool failure/timeout (${this.pendingErrorTool}) followed by ${this.readOnlyCallsAfterError} consecutive read-only calls without corrective write action`;
        }
      } else if (isSubstantiveWrite && !hasTimeoutOrError) {
        this.pendingErrorTool = undefined;
        this.readOnlyCallsAfterError = 0;
      }
    }

    // Track Signal 1: no net improvement across >= 2 routing/rework calls.
    if (isRoutingOrRework && parsed) {
      const board = asRecord(parsed.routing_global);
      if (board?.outcome === "preview") {
        // Still observe sandbox routing_control stall counter on eda_pcb_block_pack previews
        const rc = asRecord(asRecord(parsed.diagnostics)?.routing_control);
        const rcStalled = finiteNonNeg(rc?.stalled_rounds ?? rc?.stalled);
        if (rcStalled !== undefined && rcStalled >= ADVISOR_PLATEAU_STOP_LOSS_RUNS) {
          this.pendingReason = `沙箱控制器连续 ${rcStalled} 轮未刷新最佳记录，请按 diagnostics.routing_control 检查责任网、改组或放宽布局。`;
        }
        return;
      }
      const stalled = finiteNonNeg(board?.stalled_rounds);
      if (stalled !== undefined && stalled >= ADVISOR_PLATEAU_STOP_LOSS_RUNS) {
        const strat = typeof board?.strategy === "string" && board.strategy.trim()
          ? board.strategy.trim()
          : "调整布线或局部布局策略";
        this.pendingReason = `整板连续 ${stalled} 轮未刷新最佳记录，建议 ${strat}。请比较 routing_global.layout 中的替代方案。`;
        return;
      }
      const metrics = extractReworkMetrics(parsed);
      const curUnrouted = metrics.unroutedNonGnd;
      const curDrc = metrics.drcCount;
      if (curUnrouted !== undefined || curDrc !== undefined) {
        const hasDefects = (curUnrouted ?? 0) > 0 || (curDrc ?? 0) > 0;
        if (!hasDefects) {
          this.stagnantReworkCalls = 0;
          this.lastBaseline = { unroutedNonGnd: curUnrouted, drcCount: curDrc };
        } else if (
          metrics.beforeUnroutedNonGnd !== undefined ||
          metrics.beforeDrcCount !== undefined
        ) {
          const improvedUnrouted =
            metrics.beforeUnroutedNonGnd !== undefined &&
            curUnrouted !== undefined &&
            curUnrouted < metrics.beforeUnroutedNonGnd;
          const improvedDrc =
            metrics.beforeDrcCount !== undefined &&
            curDrc !== undefined &&
            curDrc < metrics.beforeDrcCount;
          if (improvedUnrouted || improvedDrc) {
            this.stagnantReworkCalls = 0;
          } else {
            this.stagnantReworkCalls += 1;
          }
          this.lastBaseline = { unroutedNonGnd: curUnrouted, drcCount: curDrc };
        } else if (!this.lastBaseline) {
          // First observation with unresolved defects starts a plateau at 1.
          this.lastBaseline = { unroutedNonGnd: curUnrouted, drcCount: curDrc };
          this.stagnantReworkCalls = 1;
        } else {
          const improvedUnrouted =
            this.lastBaseline.unroutedNonGnd !== undefined &&
            curUnrouted !== undefined &&
            curUnrouted < this.lastBaseline.unroutedNonGnd;
          const improvedDrc =
            this.lastBaseline.drcCount !== undefined &&
            curDrc !== undefined &&
            curDrc < this.lastBaseline.drcCount;
          if (improvedUnrouted || improvedDrc) {
            this.stagnantReworkCalls = 0;
          } else {
            this.stagnantReworkCalls += 1;
          }
          this.lastBaseline = { unroutedNonGnd: curUnrouted, drcCount: curDrc };
        }

        if (this.stagnantReworkCalls >= ADVISOR_STALL_NO_IMPROVEMENT_RUNS) {
          this.pendingReason = `no net improvement across ${this.stagnantReworkCalls} routing/rework calls (unrouted_non_gnd=${curUnrouted ?? "n/a"}, drc=${curDrc ?? "n/a"})`;
        }

        // Track Plateau Stop-Loss: 3 consecutive routing/rework calls yielding < 1% net improvement
        // while unresolved > 0 -> immediately trigger stop-loss strategy switch.
        if (curUnrouted !== undefined) {
          if (curUnrouted <= 0) {
            this.plateauReworkCalls = 0;
            this.lastPlateauUnresolved = 0;
          } else {
            const beforeVal =
              metrics.beforeUnroutedNonGnd !== undefined
                ? metrics.beforeUnroutedNonGnd
                : this.lastPlateauUnresolved;
            if (beforeVal === undefined) {
              this.plateauReworkCalls = 1;
            } else {
              const delta = curUnrouted - beforeVal;
              const isSubOnePercent =
                delta >= 0 ||
                Math.abs(delta) / Math.max(1, beforeVal) < ADVISOR_PLATEAU_MIN_IMPROVEMENT_RATIO;
              if (isSubOnePercent) {
                this.plateauReworkCalls += 1;
              } else {
                this.plateauReworkCalls = 0;
              }
            }
            this.lastPlateauUnresolved = curUnrouted;
            if (this.plateauReworkCalls >= ADVISOR_PLATEAU_STOP_LOSS_RUNS) {
              this.pendingReason = ADVISOR_PLATEAU_STOP_LOSS_REASON;
            }
          }
        }
      }
    }
  }

  getPendingStallReason(): string | undefined {
    return this.externalReason ?? this.pendingReason;
  }
}

function classifyReadOnlyTool(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (READ_ONLY_QUERY_TOOLS.has(toolName)) return true;
  if (toolName === "eda_pcb_tool_run") {
    const mode = typeof input?.mode === "string" ? input.mode.trim().toLowerCase() : "";
    const toolId = typeof input?.tool_id === "string" ? input.tool_id.trim().toLowerCase() : "";
    if (mode === "cli_doc") return true;
    if (mode === "cli_script") return input?.read_only === true;
    if (toolId.startsWith("cli.") || toolId.startsWith("analyze.")) return true;
  }
  return false;
}

function classifyRoutingOrReworkTool(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (ROUTING_OR_REWORK_TOOLS.has(toolName)) return true;
  if (toolName === "eda_pcb_tool_run") {
    const toolId = typeof input?.tool_id === "string" ? input.tool_id.trim().toLowerCase() : "";
    if (
      toolId.startsWith("route.") ||
      toolId === "place.rework_region" ||
      toolId.startsWith("place.") ||
      toolId.startsWith("via.") ||
      toolId.startsWith("pour.")
    ) {
      return true;
    }
  }
  return false;
}

function formatToolIdentity(
  toolName: string,
  input: Record<string, unknown> | undefined,
): string {
  const toolId = typeof input?.tool_id === "string" ? input.tool_id.trim() : "";
  return toolId ? `${toolName}(${toolId})` : toolName;
}

function extractRawTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) =>
      b && typeof b === "object" && Reflect.get(b, "type") === "text"
        ? String(Reflect.get(b, "text") ?? "")
        : "",
    )
    .join("\n");
}

function extractJsonObjectFromContent(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block && typeof block === "object" && Reflect.get(block, "type") === "text") {
      const text = Reflect.get(block, "text");
      if (typeof text !== "string") continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON content
      }
    }
  }
  return undefined;
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function countNonGndUnresolved(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  let count = 0;
  for (const item of value) {
    if (typeof item === "string") {
      if (!/^(?:A|P|D)?GND(?:_|$|\d)/iu.test(item.trim())) count += 1;
    } else if (item && typeof item === "object") {
      const net = Reflect.get(item, "net");
      if (typeof net === "string" && /^(?:A|P|D)?GND(?:_|$|\d)/iu.test(net.trim())) continue;
      count += 1;
    } else {
      count += 1;
    }
  }
  return count;
}

function extractReworkMetrics(parsed: Record<string, unknown>): ReworkQualitySnapshot {
  const result: ReworkQualitySnapshot = {};
  const board = asRecord(parsed.routing_global);
  const estimate = asRecord(board?.estimate);
  const hasBoardEstimate = Boolean(estimate && board?.scope === "board");
  if (hasBoardEstimate) {
    // Local solver output may describe a discarded patch or a subset of nets.
    result.beforeUnroutedNonGnd = finiteNonNeg(estimate?.before);
    result.unroutedNonGnd = finiteNonNeg(estimate?.non_gnd);
    const official = asRecord(board?.official);
    if (official && official.stale !== true) {
      const offDrc = finiteNonNeg(official.drc_errors ?? official.drc);
      if (offDrc !== undefined) result.drcCount = offDrc;
    }
  }
  const sources = [parsed, asRecord(parsed.meta), asRecord(parsed.analysis)].filter(
    (s): s is Record<string, unknown> => Boolean(s),
  );

  // 1. Check semantic_diff ({ unrouted_non_gnd: { before, after }, drc: { before, after } })
  for (const src of sources) {
    const semanticDiff = asRecord(src.semantic_diff);
    if (!semanticDiff) continue;
    const diffUnrouted = asRecord(semanticDiff.unrouted_non_gnd);
    if (!hasBoardEstimate && diffUnrouted && result.unroutedNonGnd === undefined) {
      result.beforeUnroutedNonGnd = finiteNonNeg(diffUnrouted.before);
      result.unroutedNonGnd = finiteNonNeg(diffUnrouted.after);
    }
    const diffDrc = asRecord(semanticDiff.drc);
    if (diffDrc && result.drcCount === undefined) {
      result.beforeDrcCount = finiteNonNeg(diffDrc.before);
      result.drcCount = finiteNonNeg(diffDrc.after);
    }
  }
  if (hasBoardEstimate) return result;

  // 2. Check before_unresolved / after_unresolved (place.rework_region & route.joint_reroute meta/analysis)
  for (const src of sources) {
    if (result.beforeUnroutedNonGnd === undefined) {
      const before = finiteNonNeg(src.before_unresolved);
      if (before !== undefined) result.beforeUnroutedNonGnd = before;
    }
    if (result.unroutedNonGnd === undefined) {
      const after = finiteNonNeg(src.after_unresolved);
      if (after !== undefined) result.unroutedNonGnd = after;
    }
  }

  // 3. Extract unrouted non-GND count from top-level, meta, or analysis fields / unresolved / byNet
  if (result.unroutedNonGnd === undefined) {
    for (const src of sources) {
      const direct =
        finiteNonNeg(src.unrouted_non_gnd) ??
        finiteNonNeg(src.non_gnd_unrouted) ??
        finiteNonNeg(src.unrouted_count) ??
        finiteNonNeg(src.unrouted) ??
        finiteNonNeg(src.unroutedCount) ??
        finiteNonNeg(src.unresolved_count);
      if (direct !== undefined) {
        result.unroutedNonGnd = direct;
        break;
      }
      const unresolvedCnt = countNonGndUnresolved(src.unresolved);
      if (unresolvedCnt !== undefined) {
        result.unroutedNonGnd = unresolvedCnt;
        break;
      }
      const byNet = asRecord(src.byNet);
      if (byNet) {
        let nonGnd = 0;
        for (const [netName, val] of Object.entries(byNet)) {
          const cnt = finiteNonNeg(val) ?? 0;
          if (cnt > 0 && !/^(?:A|P|D)?GND(?:_|$|\d)/iu.test(netName.trim())) {
            nonGnd += cnt;
          }
        }
        result.unroutedNonGnd = nonGnd;
        break;
      }
    }
  }

  // 4. Extract DRC / collision / validation_errors count from top-level, meta, or analysis
  if (result.drcCount === undefined) {
    for (const src of sources) {
      const direct =
        finiteNonNeg(src.drc_count) ??
        finiteNonNeg(src.violation_count) ??
        finiteNonNeg(src.errorCount) ??
        finiteNonNeg(src.drc_errors) ??
        finiteNonNeg(src.intra_block_collisions) ??
        finiteNonNeg(src.issue_count);
      if (direct !== undefined) {
        result.drcCount = direct;
        break;
      }
      if (Array.isArray(src.validation_errors) && src.validation_errors.length > 0) {
        result.drcCount = src.validation_errors.length;
        break;
      }
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Snapshot Tail Matching & Lag Measurement (for timed background reviews)
// ---------------------------------------------------------------------------

function snapshotToolIdentity(message: AnyMessage): string | undefined {
  if (message.role === "toolResult") {
    const id = Reflect.get(message, "toolCallId");
    return typeof id === "string" ? `toolResult:${id}` : undefined;
  }
  if (message.role === "assistant") {
    const content = Reflect.get(message, "content");
    if (!Array.isArray(content)) return undefined;
    const ids: string[] = [];
    for (const block of content) {
      if (
        block &&
        typeof block === "object" &&
        Reflect.get(block, "type") === "toolCall" &&
        typeof Reflect.get(block, "id") === "string"
      ) {
        ids.push(String(Reflect.get(block, "id")));
      }
    }
    return ids.length > 0 ? `assistant:${ids.join(",")}` : undefined;
  }
  return undefined;
}

function matchesSnapshotTail(candidate: AnyMessage, target: AnyMessage): boolean {
  if (candidate.role !== target.role) return false;
  const targetContent: unknown = Reflect.get(target, "content");
  if (
    typeof targetContent === "object" &&
    targetContent !== null &&
    Reflect.get(candidate, "content") === targetContent
  ) {
    return true;
  }
  const key = snapshotToolIdentity(target);
  return key !== undefined && snapshotToolIdentity(candidate) === key;
}

function findSnapshotTailIndex(messages: readonly AnyMessage[], snapshotTail: AnyMessage): number {
  const exact = messages.lastIndexOf(snapshotTail);
  if (exact >= 0) return exact;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (candidate && matchesSnapshotTail(candidate, snapshotTail)) return i;
  }
  return -1;
}

interface PendingTimedReview {
  readonly settlement: AdvisorSettlement;
  readonly durationMs: number;
  readonly advisorModel?: AdvisorModelLike;
  readonly config: RoleAdvisorConfig;
  readonly steps: number;
  readonly snapshotTail: AnyMessage;
  readonly snapshotProjectedLength: number;
  readonly compactedAtSnapshot: boolean;
}

// ---------------------------------------------------------------------------
// Main Registration Entry: registerAdvisor
// ---------------------------------------------------------------------------

export function registerAdvisor(
  pi: ExtensionAPI,
  opts: RegisterAdvisorOptions,
): AdvisorHandle {
  const role = (opts.role || "general").trim().toLowerCase() || "general";
  const nowMs = opts.nowMs ?? Date.now;
  const stallDetector = new EdaStallDetector();

  // Live capture state (updated across context / message_end / turn_end)
  let latestContextMessages: AnyMessage[] = [];
  let latestAssistantMessage: AnyMessage | undefined;
  let latestSystemPrompt = "";
  let latestCtx: ExtensionContext | undefined;

  // Step & compaction tracking
  let pendingPostCompaction = false;
  let stepsSinceLastReview = 0;
  let hasCompletedAnyReview = false;

  // Background timed review state
  let timedClosed = false;
  let timedTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOverdue = false;
  let lastReviewAtMs = nowMs();
  let lastReviewedTail: AnyMessage | undefined;
  let lastReviewedLength = -1;
  let compactedSinceSnapshot = false;
  let inFlightTimed: Promise<void> | undefined;
  let inFlightAbort: AbortController | undefined;
  let pendingTimed: PendingTimedReview | undefined;

  function clearTimedTimer(): void {
    if (timedTimer !== undefined) {
      clearTimeout(timedTimer);
      timedTimer = undefined;
    }
  }

  function abortInFlightTimed(reason?: unknown): void {
    if (inFlightAbort && !inFlightAbort.signal.aborted) {
      inFlightAbort.abort(reason);
    }
    inFlightAbort = undefined;
    inFlightTimed = undefined;
  }

  function invalidateBufferedTimed(reason?: unknown): void {
    pendingTimed = undefined;
    abortInFlightTimed(reason);
  }

  function resetTimedRunState(stopOnly = false): void {
    clearTimedTimer();
    invalidateBufferedTimed(createSteerAbortReason());
    timedOverdue = false;
    lastReviewedTail = undefined;
    lastReviewedLength = -1;
    compactedSinceSnapshot = false;
    lastReviewAtMs = nowMs();
    if (stopOnly) return;
    timedClosed = false;
  }

  function resetAllSessionState(): void {
    resetTimedRunState(false);
    stallDetector.reset();
    latestContextMessages = [];
    latestAssistantMessage = undefined;
    latestSystemPrompt = "";
    pendingPostCompaction = false;
    stepsSinceLastReview = 0;
    hasCompletedAnyReview = false;
  }

  function markReviewSettled(): void {
    hasCompletedAnyReview = true;
    stepsSinceLastReview = 0;
    pendingPostCompaction = false;
    lastReviewAtMs = nowMs();
    stallDetector.clearPendingTrigger();
  }

  function getActiveRoleConfig(): RoleAdvisorConfig | null {
    return resolveRoleAdvisorConfig(role, opts.piHomeDir);
  }

  function isProactiveActive(cfg: RoleAdvisorConfig | null): cfg is RoleAdvisorConfig {
    return Boolean(cfg && (cfg.mode === "proactive" || cfg.mode === "hybrid"));
  }

  function readSessionMessages(ctx: ExtensionContext): AnyMessage[] {
    try {
      const projection = ctx.sessionManager?.buildSessionProjection?.();
      if (projection && Array.isArray(projection.messages) && projection.messages.length > 0) {
        return [...(projection.messages as AnyMessage[])];
      }
    } catch {
      // fall through
    }
    try {
      const branch = ctx.sessionManager?.getBranch?.();
      if (Array.isArray(branch) && branch.length > 0) {
        const msgs: AnyMessage[] = [];
        for (const entry of branch) {
          if (!entry || typeof entry !== "object") continue;
          const type = Reflect.get(entry, "type");
          if (type === "message") {
            const m = Reflect.get(entry, "message");
            if (m && typeof m === "object") msgs.push(m as AnyMessage);
          } else if (type === "custom_message") {
            msgs.push({
              role: "custom",
              customType: Reflect.get(entry, "customType"),
              content: Reflect.get(entry, "content"),
              display: Reflect.get(entry, "display"),
              details: Reflect.get(entry, "details"),
              timestamp: Date.parse(String(Reflect.get(entry, "timestamp") ?? "")) || 0,
            });
          } else if (type === "compaction") {
            msgs.push({
              role: "compactionSummary",
              summary: String(Reflect.get(entry, "summary") ?? ""),
              tokensBefore: Number(Reflect.get(entry, "tokensBefore") ?? 0),
              timestamp: Date.parse(String(Reflect.get(entry, "timestamp") ?? "")) || 0,
            });
          }
        }
        return msgs;
      }
    } catch {
      // ignore
    }
    return [];
  }

  function getSessionId(ctx: ExtensionContext): string {
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (typeof id === "string" && id.trim()) return id.trim();
    } catch {
      // ignore
    }
    return `${role}-session`;
  }

  function getCanAskUser(): boolean {
    try {
      const active = pi.getActiveTools?.();
      return Array.isArray(active) && active.includes("ask_user");
    } catch {
      return false;
    }
  }

  function buildCustomMessageDraft(input: {
    readonly settlement: AdvisorSettlement;
    readonly durationMs: number;
    readonly triggerReason: AdvisorTriggerReason;
    readonly config: RoleAdvisorConfig;
    readonly advisorModel?: AdvisorModelLike;
    readonly steps?: number;
    readonly lagged?: boolean;
    readonly lagMessages?: number;
    readonly ctx: ExtensionContext;
    readonly systemPrompt: string;
    readonly projectedMessages: readonly AdvisorLlmMessage[];
  }): CustomMessageEntryDraft | undefined {
    // Steered or cancelled consultations are not emitted as advice messages.
    if (input.settlement.outcome === "steered" || input.settlement.outcome === "cancelled") {
      return undefined;
    }

    const body = formatAdvisorReviewBody(
      input.settlement.outcome,
      input.settlement.text,
      Boolean(input.lagged),
    );
    let content = formatAdvisorReviewContent(body);
    let finalOutcome = input.settlement.outcome;

    // Post-call fit verification: ensure actual review message fits inside main context window.
    const fitCheck = canFitAdvisorReview({
      ctx: input.ctx,
      content,
      messages: input.projectedMessages,
      systemPrompt: input.systemPrompt,
    });
    if (!fitCheck.fits) {
      finalOutcome = "context_overflow";
      content = formatAdvisorReviewContent(DOES_NOT_FIT_TEXT);
    }

    const details: AdvisorReviewDetails = buildAdvisorReviewDetails({
      outcome: finalOutcome,
      triggerReason: input.triggerReason,
      providerId: input.advisorModel?.provider ?? (input.config.provider || undefined),
      modelId: input.advisorModel?.id ?? (input.config.modelId || undefined),
      durationMs: input.durationMs,
      final: input.settlement.final,
      steps: input.steps,
      lagMessages: input.lagMessages,
      omittedMessages: input.settlement.omittedMessages,
      summaryText: summarizeReviewText(
        finalOutcome,
        finalOutcome === "context_overflow" ? DOES_NOT_FIT_TEXT : input.settlement.text,
      ),
    });

    return {
      type: "custom_message",
      customType: ADVISOR_REVIEW_CUSTOM_TYPE,
      content,
      display: true,
      details,
    };
  }

  // -------------------------------------------------------------------------
  // Background Non-Blocking Timed Review Coordinator
  // -------------------------------------------------------------------------

  function armTimedTimer(intervalMs: number, delayMs = intervalMs): void {
    clearTimedTimer();
    if (timedClosed) return;
    timedTimer = setTimeout(() => {
      timedTimer = undefined;
      onTimedIntervalElapsed();
    }, Math.max(1, delayMs));
    timedTimer.unref?.();
  }

  function hasNewTimedWork(canonical: readonly AnyMessage[]): number | undefined {
    if (timedClosed || canonical.length === 0) return undefined;
    const info = stepsSinceReview(canonical);
    if (!info.compacted && info.steps < 1) return undefined;
    const tail = canonical.at(-1);
    if (canonical.length === lastReviewedLength && tail === lastReviewedTail) {
      return undefined;
    }
    return info.steps;
  }

  function launchTimedBackgroundReview(
    ctx: ExtensionContext,
    cfg: RoleAdvisorConfig,
    canonical: readonly AnyMessage[],
    steps: number,
  ): void {
    const tail = canonical.at(-1);
    if (!tail) return;
    clearTimedTimer();
    timedOverdue = false;
    lastReviewedTail = tail;
    lastReviewedLength = canonical.length;
    compactedSinceSnapshot = false;

    const systemPrompt = ctx.getSystemPrompt?.() || latestSystemPrompt || "";
    const projected = projectMessagesForAdvisor(canonical);

    // Pre-call `'审'.repeat(6001)` admission probe before spending an advisor call.
    const admission = canFitAdvisorReview({
      ctx,
      messages: projected,
      systemPrompt,
    });
    if (!admission.fits) {
      opts.logger?.info?.(
        { steps, remaining_tokens: admission.remainingTokens, probe_tokens: admission.probeTokens },
        "[advisor] timed proactive review skipped (does_not_fit)",
      );
      lastReviewAtMs = nowMs();
      armTimedTimer(cfg.reviewIntervalMs);
      return;
    }

    const controller = new AbortController();
    inFlightAbort = controller;
    const combinedSignal = ctx.signal
      ? AbortSignal.any([ctx.signal, controller.signal])
      : controller.signal;

    const snapshotCopy = [...canonical];
    const snapshotProjectedLen = projected.length;

    let tracked: Promise<void> | undefined;
    const run = async (): Promise<void> => {
      try {
        const res = await runAdvisorConsultation({
          pi,
          ctx,
          config: cfg,
          triggerReason: "time",
          sessionId: getSessionId(ctx),
          systemPrompt,
          sourceMessages: snapshotCopy,
          projectedMessages: projected,
          canAskUser: getCanAskUser(),
          systemPromptBuilder: (seesImages) => buildProactiveAdvisorSystemPrompt(seesImages, role),
          closingNote: PROACTIVE_REVIEW_NOTE,
          signal: combinedSignal,
          steps,
          nowMs,
          retryDelayMs: opts.retryDelayMs,
          logger: opts.logger,
          detectNoConcerns: true,
        });

        if (timedClosed || controller.signal.aborted) return;
        lastReviewAtMs = nowMs();

        if (res.settlement.outcome === "steered" || res.settlement.outcome === "cancelled") {
          lastReviewedTail = undefined;
          lastReviewedLength = -1;
          armTimedTimer(cfg.reviewIntervalMs);
          return;
        }

        pendingTimed = {
          settlement: res.settlement,
          durationMs: res.durationMs,
          advisorModel: res.advisorModel,
          config: cfg,
          steps,
          snapshotTail: tail,
          snapshotProjectedLength: snapshotProjectedLen,
          compactedAtSnapshot: compactedSinceSnapshot,
        };
      } catch (err) {
        opts.logger?.warn?.(
          { error: err instanceof Error ? err.message : String(err) },
          "[advisor] timed background review failed unexpectedly",
        );
        if (!timedClosed && !controller.signal.aborted) {
          armTimedTimer(cfg.reviewIntervalMs);
        }
      } finally {
        if (inFlightTimed === tracked) {
          inFlightTimed = undefined;
          inFlightAbort = undefined;
        }
      }
    };
    tracked = run();
    inFlightTimed = tracked;
  }

  function tryLaunchCurrentTimedSnapshot(): boolean {
    const ctx = latestCtx;
    const cfg = getActiveRoleConfig();
    if (!ctx || !isProactiveActive(cfg) || cfg.reviewSchedule !== "time") return false;
    if (timedClosed || inFlightTimed || pendingTimed) return false;
    if (ctx.hasPendingMessages?.()) return false;
    const canonical = latestContextMessages.length > 0 ? latestContextMessages : readSessionMessages(ctx);
    const steps = hasNewTimedWork(canonical);
    if (steps === undefined) return false;
    launchTimedBackgroundReview(ctx, cfg, canonical, steps);
    return true;
  }

  function onTimedIntervalElapsed(): void {
    const cfg = getActiveRoleConfig();
    if (timedClosed || inFlightTimed || pendingTimed || !isProactiveActive(cfg) || cfg.reviewSchedule !== "time") {
      return;
    }
    if (latestCtx?.hasPendingMessages?.()) {
      armTimedTimer(cfg.reviewIntervalMs);
      return;
    }
    if (!tryLaunchCurrentTimedSnapshot()) {
      timedOverdue = true;
    }
  }

  function planTimedReviewConsumption(
    canonical: readonly AnyMessage[],
    projected: readonly AdvisorLlmMessage[],
    item: PendingTimedReview,
  ): { readonly lagged: boolean; readonly lagMessages: number } | undefined {
    const tailIdx = findSnapshotTailIndex(canonical, item.snapshotTail);
    if (tailIdx < 0) return undefined;
    const afterSnapshot = canonical.slice(tailIdx + 1);
    if (afterSnapshot.some(invalidatesBufferedReview)) {
      return undefined;
    }
    const lagged = afterSnapshot.some(isCompletedWorkMessage);
    const compacted = item.compactedAtSnapshot || compactedSinceSnapshot;
    const lagMessages = compacted
      ? 0
      : Math.max(0, projected.length - item.snapshotProjectedLength);
    return { lagged, lagMessages };
  }

  // -------------------------------------------------------------------------
  // 1. Register `eda_advisor` Tool (tool / hybrid mode)
  // -------------------------------------------------------------------------

  pi.registerTool({
    name: ADVISOR_TOOL_NAME,
    label: "咨询顾问模型 (Advisor)",
    description: ADVISOR_TOOL_DESCRIPTION,
    parameters: edaAdvisorParams,
    annotations: { readOnlyHint: true, idempotentHint: true },
    executionMode: "sequential",
    execute: async (toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<AdvisorReviewDetails>> => {
      // NEVER bypass WindowFreeze window disable guard.
      if (opts.isToolDisabledInWindow?.(ADVISOR_TOOL_NAME)) {
        const disabledDetails = buildAdvisorReviewDetails({
          outcome: "model_unavailable",
          triggerReason: "tool",
          durationMs: 0,
          summaryText: "eda_advisor disabled in current compaction window",
        });
        return {
          content: [
            {
              type: "text",
              text: "The `eda_advisor` tool is disabled in the current compaction window. Continue with your own judgement.",
            },
          ],
          details: disabledDetails,
          isError: true,
        };
      }

      const cfg = getActiveRoleConfig();
      if (!cfg || (cfg.mode !== "tool" && cfg.mode !== "hybrid")) {
        const offDetails = buildAdvisorReviewDetails({
          outcome: "model_unavailable",
          triggerReason: "tool",
          durationMs: 0,
          summaryText: "advisor tool not enabled for role",
        });
        return {
          content: [
            {
              type: "text",
              text: "The advisor tool is not enabled for this role. Continue with your own judgement.",
            },
          ],
          details: offDetails,
          isError: true,
        };
      }

      const sessionMsgs = readSessionMessages(ctx);
      const baseMessages =
        latestContextMessages.length >= sessionMsgs.length
          ? [...latestContextMessages]
          : [...sessionMsgs];

      // Include the assistant message that invoked `eda_advisor` if not yet in `baseMessages`.
      if (latestAssistantMessage && !baseMessages.includes(latestAssistantMessage)) {
        const content = Reflect.get(latestAssistantMessage, "content");
        const matchesCall =
          Array.isArray(content) &&
          content.some(
            (b) =>
              b &&
              typeof b === "object" &&
              Reflect.get(b, "type") === "toolCall" &&
              Reflect.get(b, "id") === toolCallId,
          );
        if (matchesCall || baseMessages.at(-1)?.role !== "assistant") {
          baseMessages.push(latestAssistantMessage);
        }
      }

      const systemPrompt = ctx.getSystemPrompt?.() || latestSystemPrompt || "";
      const question = params.question?.trim();
      const closingNote = question
        ? `The agent asks: ${JSON.stringify(question)}`
        : undefined;

      const result = await runAdvisorConsultation({
        pi,
        ctx,
        config: cfg,
        triggerReason: "tool",
        sessionId: getSessionId(ctx),
        systemPrompt,
        sourceMessages: baseMessages,
        canAskUser: getCanAskUser(),
        systemPromptBuilder: (seesImages) => buildToolAdvisorSystemPrompt(seesImages, role),
        ...(closingNote ? { closingNote } : {}),
        signal,
        nowMs,
        retryDelayMs: opts.retryDelayMs,
        logger: opts.logger,
      });

      markReviewSettled();

      return {
        content: [{ type: "text", text: result.settlement.text }],
        details: result.details,
        ...(isToolErrorOutcome(result.settlement.outcome) ? { isError: true } : {}),
      };
    },
  });

  // -------------------------------------------------------------------------
  // 2. Lifecycle & Telemetry Hooks
  // -------------------------------------------------------------------------

  pi.on("session_start", () => resetAllSessionState());
  pi.on("session_before_switch", () => {
    resetAllSessionState();
  });
  pi.on("session_before_fork", () => {
    resetAllSessionState();
  });
  pi.on("session_tree", () => resetAllSessionState());
  pi.on("session_shutdown", () => {
    timedClosed = true;
    resetTimedRunState(true);
  });

  pi.on("session_compact", () => {
    latestContextMessages = [];
    latestAssistantMessage = undefined;
    pendingPostCompaction = true;
    compactedSinceSnapshot = true;
  });

  pi.on("input", (event) => {
    // Any new user input during streaming invalidates in-flight / buffered timed reviews.
    if (event.source !== "extension" || event.streamingBehavior === "steer") {
      invalidateBufferedTimed(createSteerAbortReason());
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    latestCtx = ctx;
    latestSystemPrompt = event.systemPrompt || ctx.getSystemPrompt?.() || latestSystemPrompt;
    timedClosed = false;
    if (event.messageType === "user") {
      invalidateBufferedTimed(createSteerAbortReason());
      timedOverdue = false;
      lastReviewedTail = undefined;
      lastReviewedLength = -1;
      compactedSinceSnapshot = false;
      lastReviewAtMs = nowMs();
    }
    const cfg = getActiveRoleConfig();
    if (isProactiveActive(cfg) && cfg.reviewSchedule === "time" && !inFlightTimed && !pendingTimed) {
      armTimedTimer(cfg.reviewIntervalMs);
    }
  });

  pi.on("context", (event, ctx) => {
    latestCtx = ctx;
    if (Array.isArray(event.messages)) {
      latestContextMessages = [...(event.messages as AnyMessage[])];
    }
  });

  pi.on("message_end", (event, ctx) => {
    latestCtx = ctx;
    const msg = event.message as AnyMessage | undefined;
    if (!msg) return;
    if (msg.role === "assistant") {
      latestAssistantMessage = msg;
    }
    if (!latestContextMessages.includes(msg)) {
      latestContextMessages = [...latestContextMessages, msg];
    }
  });

  pi.on("tool_result", (event, ctx) => {
    latestCtx = ctx;
    stallDetector.observeToolResult({
      toolName: event.toolName,
      input: event.input,
      content: event.content,
      isError: event.isError,
    });
    if (timedOverdue && !inFlightTimed && !pendingTimed) {
      tryLaunchCurrentTimedSnapshot();
    }
  });

  pi.on("agent_end", () => {
    clearTimedTimer();
    abortInFlightTimed(createSteerAbortReason());
    pendingTimed = undefined;
  });

  pi.on("agent_settled", () => {
    clearTimedTimer();
    abortInFlightTimed(createSteerAbortReason());
    pendingTimed = undefined;
  });

  // -------------------------------------------------------------------------
  // 3. Turn-End Boundary Hook: Proactive Step / Compaction / Stall / Timed Flush
  // -------------------------------------------------------------------------

  pi.on("turn_end", async (event: TurnEndEvent, ctx) => {
    latestCtx = ctx;

    // Only review mid-work boundaries (after completed tool results, never after final reply/abort/error).
    const toolResults = Array.isArray(event.toolResults) ? event.toolResults : [];
    const outcome = event.outcome ?? "completed";
    if (outcome !== "completed" || toolResults.length === 0) return undefined;

    // Update live message snapshot from boundary context when available.
    const canonical: AnyMessage[] =
      Array.isArray(event.context?.contextMessages) && event.context.contextMessages.length > 0
        ? [...(event.context.contextMessages as AnyMessage[])]
        : latestContextMessages.length > 0
          ? [...latestContextMessages]
          : readSessionMessages(ctx);

    const projected: AdvisorLlmMessage[] =
      Array.isArray(event.context?.llmMessages) && event.context.llmMessages.length > 0
        ? (event.context.llmMessages as AdvisorLlmMessage[]).filter(
            (m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult",
          )
        : projectMessagesForAdvisor(canonical);

    latestContextMessages = canonical;

    // If this turn itself called `eda_advisor`, do not double-fire a proactive review right away.
    if (event.message && hasAdvisorToolCall(event.message as AnyMessage)) {
      return undefined;
    }

    stepsSinceLastReview += 1;

    const cfg = getActiveRoleConfig();
    if (!isProactiveActive(cfg)) return undefined;

    const systemPrompt = ctx.getSystemPrompt?.() || latestSystemPrompt || "";
    const emitReview = (draft: CustomMessageEntryDraft | undefined) => {
      if (!draft) return undefined;
      markReviewSettled();
      if (Array.isArray(event.entries)) {
        return {
          entries: [...event.entries, draft],
          continue: event.continue,
        };
      }
      // Fallback for lightweight harnesses that do not wire BoundaryResult entries.
      pi.sendMessage?.(
        {
          customType: draft.customType,
          content: draft.content,
          display: draft.display,
          details: draft.details,
        },
        { deliverAs: "steer" },
      );
      return undefined;
    };

    // (A) Timed proactive schedule: flush buffered background review first if ready.
    if (cfg.reviewSchedule === "time") {
      if (pendingTimed) {
        const ready = pendingTimed;
        pendingTimed = undefined;
        const plan = planTimedReviewConsumption(canonical, projected, ready);
        if (!plan) {
          opts.logger?.info?.(
            { steps: ready.steps, reason: "superseded_before_delivery" },
            "[advisor] timed proactive review invalidated before delivery",
          );
          armTimedTimer(cfg.reviewIntervalMs);
        } else {
          const draft = buildCustomMessageDraft({
            settlement: ready.settlement,
            durationMs: ready.durationMs,
            triggerReason: "time",
            config: ready.config,
            advisorModel: ready.advisorModel,
            steps: ready.steps,
            lagged: plan.lagged,
            lagMessages: plan.lagMessages,
            ctx,
            systemPrompt,
            projectedMessages: projected,
          });
          armTimedTimer(cfg.reviewIntervalMs);
          if (draft) return emitReview(draft);
        }
      }

      // Check stall trigger (even under timed schedule) when stall trigger is enabled and cooldown met.
      const stallReason = cfg.stallTriggerEnabled ? stallDetector.getPendingStallReason() : undefined;
      const cooldownMet =
        !hasCompletedAnyReview || stepsSinceLastReview >= ADVISOR_STALL_COOLDOWN_STEPS;
      if (stallReason && cooldownMet && !inFlightTimed) {
        return await runSynchronousReview({
          triggerReason: "stall",
          closingNote: buildStallReviewClosingNote(stallReason),
          steps: stepsSinceReview(canonical).steps,
          cfg,
          ctx,
          canonical,
          projected,
          systemPrompt,
          emitReview,
        });
      }

      // Otherwise check if wall-clock interval elapsed and launch non-blocking background review.
      if (!inFlightTimed && !ctx.hasPendingMessages?.()) {
        const elapsed = nowMs() - lastReviewAtMs;
        if (timedOverdue || elapsed >= cfg.reviewIntervalMs) {
          const dueSteps = hasNewTimedWork(canonical);
          if (dueSteps !== undefined) {
            launchTimedBackgroundReview(ctx, cfg, canonical, dueSteps);
          }
        } else if (!timedTimer) {
          armTimedTimer(cfg.reviewIntervalMs, Math.max(1, cfg.reviewIntervalMs - elapsed));
        }
      }
      return undefined;
    }

    // (B) Step-scheduled proactive review (+ post-compaction + EDA stall trigger).
    const stepInfo = stepsSinceReview(canonical);
    const effectiveSteps = Math.max(stepInfo.steps, stepsSinceLastReview);
    const isCompactionDue = pendingPostCompaction || stepInfo.compacted;
    const stallReason = cfg.stallTriggerEnabled ? stallDetector.getPendingStallReason() : undefined;
    const stallCooldownMet =
      !hasCompletedAnyReview || stepsSinceLastReview >= ADVISOR_STALL_COOLDOWN_STEPS;

    let triggerReason: AdvisorTriggerReason | undefined;
    let closingNote: string = PROACTIVE_REVIEW_NOTE;

    if (isCompactionDue) {
      triggerReason = "compaction";
      closingNote = COMPACTION_REVIEW_NOTE;
    } else if (stallReason && stallCooldownMet) {
      triggerReason = "stall";
      closingNote = buildStallReviewClosingNote(stallReason);
    } else if (stepInfo.steps >= cfg.reviewEverySteps) {
      triggerReason = "steps";
      closingNote = PROACTIVE_REVIEW_NOTE;
    }

    if (!triggerReason) return undefined;

    return await runSynchronousReview({
      triggerReason,
      closingNote,
      steps: triggerReason === "steps" ? stepInfo.steps : effectiveSteps,
      cfg,
      ctx,
      canonical,
      projected,
      systemPrompt,
      emitReview,
    });
  });

  async function runSynchronousReview(args: {
    readonly triggerReason: AdvisorTriggerReason;
    readonly closingNote: string;
    readonly steps: number;
    readonly cfg: RoleAdvisorConfig;
    readonly ctx: ExtensionContext;
    readonly canonical: readonly AnyMessage[];
    readonly projected: readonly AdvisorLlmMessage[];
    readonly systemPrompt: string;
    readonly emitReview: (draft: CustomMessageEntryDraft | undefined) =>
      | { entries: TurnEndEvent["entries"]; continue: boolean }
      | undefined;
  }) {
    // Admission probe (`'审'.repeat(6001)`) before spending an advisor consultation call.
    const admission = canFitAdvisorReview({
      ctx: args.ctx,
      messages: args.projected,
      systemPrompt: args.systemPrompt,
    });
    if (!admission.fits) {
      opts.logger?.info?.(
        {
          trigger_reason: args.triggerReason,
          steps: args.steps,
          remaining_tokens: admission.remainingTokens,
          probe_tokens: admission.probeTokens,
        },
        "[advisor] proactive review skipped (does_not_fit)",
      );
      return undefined;
    }

    const res = await runAdvisorConsultation({
      pi,
      ctx: args.ctx,
      config: args.cfg,
      triggerReason: args.triggerReason,
      sessionId: getSessionId(args.ctx),
      systemPrompt: args.systemPrompt,
      sourceMessages: args.canonical,
      projectedMessages: args.projected,
      canAskUser: getCanAskUser(),
      systemPromptBuilder: (seesImages) => buildProactiveAdvisorSystemPrompt(seesImages, role),
      closingNote: args.closingNote,
      signal: args.ctx.signal,
      steps: args.steps,
      nowMs,
      retryDelayMs: opts.retryDelayMs,
      logger: opts.logger,
      detectNoConcerns: true,
    });

    const draft = buildCustomMessageDraft({
      settlement: res.settlement,
      durationMs: res.durationMs,
      triggerReason: args.triggerReason,
      config: args.cfg,
      advisorModel: res.advisorModel,
      steps: args.steps,
      ctx: args.ctx,
      systemPrompt: args.systemPrompt,
      projectedMessages: args.projected,
    });

    return args.emitReview(draft);
  }

  // -------------------------------------------------------------------------
  // 4. Return AdvisorHandle (consumed by harness-cache in eda-tools/index.ts)
  // -------------------------------------------------------------------------

  return {
    isToolModeActiveForRole(): boolean {
      return isAdvisorToolEnabledForRole(role, opts.piHomeDir);
    },
    getSystemPromptGuidance(): string | undefined {
      return isAdvisorToolEnabledForRole(role, opts.piHomeDir)
        ? ADVISOR_SYSTEM_PROMPT_GUIDANCE
        : undefined;
    },
    notifyExternalStall(reason: string): void {
      stallDetector.notifyExternal(reason);
    },
  };
}
