// Adapted from MiniMax-AI/minimax-code (MIT License, Copyright (c) 2026 MiniMax Code)
// 0.6 Lmax Early Compaction + External EDA Constraint Ledger integration.

import { createHash } from "node:crypto";
import type {
  ContextUsage,
  ExtensionContext,
  SessionBeforeCompactEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_EARLY_COMPACT_COOLDOWN_TURNS,
  isEarlyCompactEnabledForRole,
  type AgentHarnessConfigFile,
} from "./config";
import {
  CONSTRAINT_LEDGER_REL_PATH,
  buildCompactionCustomInstructions,
  writeConstraintLedger,
  type ConstraintLedgerWriteResult,
} from "./constraintLedger";

export const POST_COMPACT_REMINDER_CUSTOM_TYPE = "eda.harness.post_compact_ledger";
export const REPEATED_READ_POLL_THRESHOLD = 3;

const MAX_SESSION_DEAD_ENDS = 8;

const NON_MUTATING_READ_POLL_TOOLS = new Set<string>([
  "read",
  "ls",
  "find",
  "grep",
  "eda_pcb_overview",
  "eda_project_overview",
  "eda_schematic_summary",
  "eda_netlist_query",
  "eda_component_pins",
  "eda_query",
  "eda_pcb_tool_spec",
  "eda_pcb_tool_search",
  "eda_pcb_load_module_digests",
  "eda_pcb_handoff_scan",
  "eda_pcb_topology_matrix",
  "eda_agent_whoami",
]);

function extractCombinedTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function isMutatingToolBetweenReads(
  toolName: string,
  input: Record<string, unknown> | undefined,
): boolean {
  if (NON_MUTATING_READ_POLL_TOOLS.has(toolName)) return false;
  if (toolName === "subsession") {
    const action = typeof input?.action === "string" ? input.action.trim().toLowerCase() : "";
    return action !== "status";
  }
  if (toolName === "eda_pcb_tool_run") {
    const mode = typeof input?.mode === "string" ? input.mode.trim().toLowerCase() : "";
    const toolId = typeof input?.tool_id === "string" ? input.tool_id.trim().toLowerCase() : "";
    if (input?.read_only === true || mode === "cli_doc" || toolId.startsWith("analyze.")) {
      return false;
    }
    if (input?.apply !== true && toolId.startsWith("cli.") && toolId.endsWith("_read")) {
      return false;
    }
  }
  return true;
}

export function renderRepeatedReadPollWarning(filePath: string, repeatCount: number): string {
  return [
    "<system-reminder>",
    `[anti-poll] 已连续 ${repeatCount} 次 \`read("${filePath}")\` 且输出内容完全未变化。严禁循环读取文件轮询外部或子会话进度；请立即停止重复 \`read\`，直接结束本轮回复等待系统自动回调唤醒，或改用实质性修改动作。`,
    "</system-reminder>",
  ].join("\n");
}

export interface EarlyCompactBeforeHookRecord {
  readonly refreshedAtMs: number;
  readonly ledgerResult: ConstraintLedgerWriteResult | null;
  readonly transcriptPath?: string;
  readonly customInstructions: string;
  readonly reason?: string;
}

export interface EarlyCompactDiagnosticState {
  readonly turnsCompleted: number;
  readonly lastAutoCompactTurn: number | null;
  readonly compactionInFlight: boolean;
  readonly autoCompactTriggerCount: number;
  readonly recordedDeadEnds: readonly string[];
  readonly lastBeforeCompact?: EarlyCompactBeforeHookRecord;
  readonly hasPendingPostCompactReminder: boolean;
}

/**
 * Compute context occupancy ratio in [0, +inf) from Pi's `ContextUsage`.
 */
export function computeContextUsageRatio(usage: ContextUsage | undefined): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.percent === "number" && Number.isFinite(usage.percent)) {
    return usage.percent / 100;
  }
  if (
    typeof usage.tokens === "number" &&
    Number.isFinite(usage.tokens) &&
    typeof usage.contextWindow === "number" &&
    Number.isFinite(usage.contextWindow) &&
    usage.contextWindow > 0
  ) {
    return usage.tokens / usage.contextWindow;
  }
  return undefined;
}

/**
 * True when `turn_end` occurred mid-tool-chain or on an aborted/errored turn,
 * where calling `ctx.compact()` would interrupt an active tool execution loop.
 */
export function isMidToolChainTurn(
  event: Partial<TurnEndEvent>,
  ctx?: Pick<ExtensionContext, "hasPendingMessages">,
): boolean {
  if (event.outcome === "aborted" || event.outcome === "error") return true;
  if (Array.isArray(event.toolResults) && event.toolResults.length > 0) return true;

  const msg = event.message as
    | { role?: string; stopReason?: string; content?: unknown }
    | undefined;
  if (msg) {
    if (
      msg.stopReason === "toolUse" ||
      msg.stopReason === "aborted" ||
      msg.stopReason === "error"
    ) {
      return true;
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part && typeof part === "object") {
          const type = (part as { type?: unknown }).type;
          if (type === "toolCall" || type === "tool_use") return true;
        }
      }
    }
  }

  if (typeof ctx?.hasPendingMessages === "function" && ctx.hasPendingMessages()) {
    return true;
  }
  return false;
}

function extractJsonObjectFromContent(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    if ((part as { type?: unknown }).type !== "text") continue;
    const text = (part as { text?: unknown }).text;
    if (typeof text !== "string") continue;
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // ignore non-JSON
    }
  }
  return undefined;
}

/**
 * Render a concise post-compaction anchor injected ONCE on the first turn after
 * compaction so compacted sessions retain exact constraints and know where to
 * `read` archived full details without bloating or mutating the prefix.
 */
export function renderPostCompactReminder(opts: {
  readonly ledgerMarkdown?: string;
  readonly ledgerRelPath: string;
  readonly transcriptPath?: string;
}): string {
  const lines: string[] = [
    "<system-reminder>",
    "<eda-post-compaction-anchor>",
    `External EDA constraint ledger refreshed at \`${opts.ledgerRelPath}\`. Treat it as authoritative for board outline, layers, locked refs, DNP, copper_revision, open blockers, and failed routes.`,
  ];
  if (opts.transcriptPath?.trim()) {
    lines.push(
      `Archived pre-compaction transcript: \`${opts.transcriptPath.trim()}\` — use \`read\` on demand if you need verbatim historical tool outputs or coordinates.`,
    );
  }
  if (opts.ledgerMarkdown?.trim()) {
    lines.push("", opts.ledgerMarkdown.trim());
  }
  lines.push("</eda-post-compaction-anchor>", "</system-reminder>");
  return lines.join("\n");
}

export interface EarlyCompactControllerOptions {
  readonly role: string;
  readonly cooldownTurns?: number;
  readonly now?: () => number;
}

/**
 * Manages 0.6 Lmax early compaction triggers, cooldowns, dead-end observation,
 * and external EDA constraint ledger synchronization across compaction windows.
 */
export class EarlyCompactController {
  private readonly role: string;
  private readonly cooldownTurns: number;
  private readonly nowFn: () => number;

  private turnsCompleted = 0;
  private lastAutoCompactTurn: number | null = null;
  private compactionInFlight = false;
  private autoCompactTriggerCount = 0;
  private readonly recordedDeadEnds: string[] = [];
  private lastBeforeCompact: EarlyCompactBeforeHookRecord | undefined;
  private pendingPostCompactReminder: string | undefined;
  private lastCompactedLedger: ConstraintLedgerWriteResult | null = null;
  private lastCompactedTranscriptPath: string | undefined;
  private lastReadPoll:
    | {
        normalizedPath: string;
        displayPath: string;
        contentFingerprint: string;
        count: number;
      }
    | undefined;

  constructor(opts: EarlyCompactControllerOptions) {
    this.role = (opts.role || "general").trim().toLowerCase() || "general";
    this.cooldownTurns = Math.max(1, opts.cooldownTurns ?? DEFAULT_EARLY_COMPACT_COOLDOWN_TURNS);
    this.nowFn = opts.now ?? Date.now;
  }

  /** Reset session-scoped counters on session_start / switch / fork / tree. */
  resetSession(): void {
    this.turnsCompleted = 0;
    this.lastAutoCompactTurn = null;
    this.compactionInFlight = false;
    this.recordedDeadEnds.length = 0;
    this.lastBeforeCompact = undefined;
    this.pendingPostCompactReminder = undefined;
    this.lastCompactedLedger = null;
    this.lastCompactedTranscriptPath = undefined;
    this.lastReadPoll = undefined;
  }

  /** Record a failed route or dead-end note (deduplicated, bounded). */
  recordDeadEnd(entry: string): void {
    const clean = entry.replace(/\s+/g, " ").trim();
    if (!clean) return;
    const clipped = clean.length > 100 ? `${clean.slice(0, 99)}…` : clean;
    if (this.recordedDeadEnds.includes(clipped)) return;
    this.recordedDeadEnds.push(clipped);
    if (this.recordedDeadEnds.length > MAX_SESSION_DEAD_ENDS) {
      this.recordedDeadEnds.splice(0, this.recordedDeadEnds.length - MAX_SESSION_DEAD_ENDS);
    }
  }

  /**
   * Detect repeated unchanged-file `read` polling (e.g. reading `.eda-agent/pcb-review-contract.json`
   * repeatedly while waiting for a subsession). Returns a concise `<system-reminder>` warning once
   * the same file path is read >= 3 consecutive times with identical output hash/length and no
   * mutating tool in between.
   */
  observeReadToolResult(
    toolName: string,
    input: Record<string, unknown> | undefined,
    content: unknown,
  ): string | undefined {
    try {
      if (toolName !== "read") {
        if (isMutatingToolBetweenReads(toolName, input)) {
          this.lastReadPoll = undefined;
        }
        return undefined;
      }

      const rawPath =
        typeof input?.path === "string"
          ? input.path
          : typeof input?.file_path === "string"
            ? input.file_path
            : "";
      const displayPath = rawPath.trim();
      if (!displayPath) return undefined;

      const normalizedPath = displayPath.replace(/\\/g, "/").replace(/\/+$/, "");
      const text = extractCombinedTextFromContent(content);
      const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
      const contentFingerprint = `${text.length}:${digest}`;

      if (
        this.lastReadPoll &&
        this.lastReadPoll.normalizedPath === normalizedPath &&
        this.lastReadPoll.contentFingerprint === contentFingerprint
      ) {
        this.lastReadPoll.count += 1;
      } else {
        this.lastReadPoll = {
          normalizedPath,
          displayPath,
          contentFingerprint,
          count: 1,
        };
      }

      if (this.lastReadPoll.count >= REPEATED_READ_POLL_THRESHOLD) {
        return renderRepeatedReadPollWarning(this.lastReadPoll.displayPath, this.lastReadPoll.count);
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Passive observer on `tool_result` to capture routing dead-ends and guard repeated unchanged `read` polling. */
  observeToolResult(
    toolName: string,
    content: unknown,
    isError: boolean,
    input?: Record<string, unknown>,
  ): string | undefined {
    const readPollWarning = this.observeReadToolResult(toolName, input, content);
    if (toolName === "read") {
      return readPollWarning;
    }
    try {
      const parsed = extractJsonObjectFromContent(content);
      if (!parsed) return undefined;

      const scopes: Record<string, unknown>[] = [parsed];
      for (const nestedKey of ["meta", "analysis"] as const) {
        const nested = parsed[nestedKey];
        if (nested && typeof nested === "object" && !Array.isArray(nested)) {
          scopes.push(nested as Record<string, unknown>);
        }
      }

      const extractNetNames = (raw: unknown): string[] => {
        if (!Array.isArray(raw)) return [];
        const out: string[] = [];
        for (const item of raw) {
          const name =
            typeof item === "string"
              ? item.trim()
              : item && typeof item === "object" && typeof (item as { net?: unknown }).net === "string"
                ? String((item as { net?: unknown }).net).trim()
                : "";
          if (name && !out.includes(name)) out.push(name);
          if (out.length >= 4) break;
        }
        return out;
      };

      for (const obj of scopes) {
        const failedNets = extractNetNames(obj.failed_nets);
        if (failedNets.length > 0) {
          this.recordDeadEnd(`${toolName}: failed nets [${failedNets.join(", ")}]`);
        }

        const unresolvedNets = extractNetNames(obj.unresolved_nets ?? obj.unresolved);
        if (unresolvedNets.length > 0) {
          this.recordDeadEnd(`${toolName}: unresolved nets [${unresolvedNets.join(", ")}]`);
        }

        const triage = typeof obj.triage_status === "string" ? obj.triage_status : "";
        if (triage === "physically_infeasible" || triage === "boundary_blocked") {
          const blocking = Array.isArray(obj.blocking_outside_nets)
            ? obj.blocking_outside_nets.filter((x): x is string => typeof x === "string").slice(0, 4)
            : [];
          const detail = blocking.length > 0 ? ` (blocked by ${blocking.join(", ")})` : "";
          this.recordDeadEnd(`${toolName}: ${triage}${detail}`);
        }

        if (obj.degraded === true && Array.isArray(obj.recommended_rework_refs)) {
          const refs = obj.recommended_rework_refs
            .filter((x): x is string => typeof x === "string")
            .slice(0, 5);
          if (refs.length > 0) {
            this.recordDeadEnd(`congestion hotspot refs [${refs.join(", ")}]`);
          }
        }

        if (
          (isError || obj.ok === false) &&
          typeof obj.error === "string" &&
          /no[_\s-]?path|infeasible|deadlock/i.test(obj.error)
        ) {
          this.recordDeadEnd(`${toolName}: ${obj.error}`);
        }
      }
    } catch {
      // pure passive observer; never throws
    }
    return undefined;
  }

  /** Refresh `.eda-agent/constraint-ledger.md` immediately. */
  refreshLedger(cwd: string): ConstraintLedgerWriteResult | null {
    return writeConstraintLedger(cwd, { deadEnds: this.recordedDeadEnds });
  }

  /**
   * Handle `session_before_compact`: refresh `constraint-ledger.md`, capture transcript path,
   * and prepare compaction instructions / post-compaction anchor.
   */
  handleBeforeCompact(
    event: Partial<SessionBeforeCompactEvent>,
    ctx: Pick<ExtensionContext, "cwd" | "sessionManager">,
    cfg: AgentHarnessConfigFile,
  ): EarlyCompactBeforeHookRecord {
    const ledgerResult = cfg.constraintLedgerEnabled ? this.refreshLedger(ctx.cwd) : null;
    let transcriptPath: string | undefined;
    try {
      const raw = ctx.sessionManager?.getSessionFile?.();
      if (typeof raw === "string" && raw.trim()) transcriptPath = raw.trim();
    } catch {
      transcriptPath = undefined;
    }

    const customInstructions = buildCompactionCustomInstructions({
      ledgerMarkdown: ledgerResult?.markdown,
      ledgerRelPath: ledgerResult?.relPath ?? CONSTRAINT_LEDGER_REL_PATH,
      transcriptPath,
      existingInstructions: event.customInstructions,
    });

    if (event && !event.customInstructions) {
      event.customInstructions = customInstructions;
    }

    this.lastCompactedLedger = ledgerResult;
    this.lastCompactedTranscriptPath = transcriptPath;
    const record: EarlyCompactBeforeHookRecord = {
      refreshedAtMs: this.nowFn(),
      ledgerResult,
      ...(transcriptPath ? { transcriptPath } : {}),
      customInstructions,
      ...(event.reason ? { reason: event.reason } : {}),
    };
    this.lastBeforeCompact = record;
    return record;
  }

  /**
   * Handle `session_compact`: clear in-flight flag, record cooldown baseline, and stage
   * a one-shot post-compaction reminder for Turn 1 of the new window when enabled.
   */
  handleAfterCompact(cfg: AgentHarnessConfigFile): void {
    this.compactionInFlight = false;
    this.lastAutoCompactTurn = this.turnsCompleted;
    if (cfg.constraintLedgerEnabled && (this.lastCompactedLedger?.hasContent || this.lastCompactedTranscriptPath)) {
      this.pendingPostCompactReminder = renderPostCompactReminder({
        ledgerMarkdown: this.lastCompactedLedger?.markdown,
        ledgerRelPath: this.lastCompactedLedger?.relPath ?? CONSTRAINT_LEDGER_REL_PATH,
        transcriptPath: this.lastCompactedTranscriptPath,
      });
    }
  }

  /** Handle `session_compact_failed`: release re-entrancy lock cleanly. */
  handleCompactFailed(): void {
    this.compactionInFlight = false;
  }

  /** Consume the staged one-shot post-compaction reminder (if any) on Turn 1 of a fresh window. */
  consumePostCompactReminder(): string | undefined {
    const reminder = this.pendingPostCompactReminder;
    this.pendingPostCompactReminder = undefined;
    return reminder;
  }

  /**
   * Handle `turn_end`: evaluate 0.6 Lmax early compaction threshold, role eligibility,
   * mid-tool-chain guard, and cooldown before calling `ctx.compact({ customInstructions })`.
   */
  handleTurnEnd(
    event: Partial<TurnEndEvent>,
    ctx: Pick<
      ExtensionContext,
      "cwd" | "sessionManager" | "getContextUsage" | "compact" | "hasPendingMessages"
    >,
    cfg: AgentHarnessConfigFile,
  ): { triggered: boolean; reason: string; ratio?: number; customInstructions?: string } {
    this.turnsCompleted += 1;

    if (!isEarlyCompactEnabledForRole(cfg, this.role)) {
      return { triggered: false, reason: "role_or_feature_disabled" };
    }
    if (this.compactionInFlight) {
      return { triggered: false, reason: "compaction_in_flight" };
    }
    if (isMidToolChainTurn(event, ctx)) {
      return { triggered: false, reason: "mid_tool_chain" };
    }
    if (
      this.lastAutoCompactTurn !== null &&
      this.turnsCompleted - this.lastAutoCompactTurn < this.cooldownTurns
    ) {
      return { triggered: false, reason: "cooldown_active" };
    }

    let usage: ContextUsage | undefined;
    try {
      usage = ctx.getContextUsage?.();
    } catch {
      return { triggered: false, reason: "usage_unavailable" };
    }

    const ratio = computeContextUsageRatio(usage);
    if (ratio === undefined) {
      return { triggered: false, reason: "usage_unknown" };
    }
    if (ratio + 1e-9 < cfg.earlyCompactRatio) {
      return { triggered: false, reason: "below_threshold", ratio };
    }

    if (typeof ctx.compact !== "function") {
      return { triggered: false, reason: "compact_unavailable", ratio };
    }

    const ledgerResult = cfg.constraintLedgerEnabled ? this.refreshLedger(ctx.cwd) : null;
    let transcriptPath: string | undefined;
    try {
      const raw = ctx.sessionManager?.getSessionFile?.();
      if (typeof raw === "string" && raw.trim()) transcriptPath = raw.trim();
    } catch {
      transcriptPath = undefined;
    }

    const customInstructions = buildCompactionCustomInstructions({
      ledgerMarkdown: ledgerResult?.markdown,
      ledgerRelPath: ledgerResult?.relPath ?? CONSTRAINT_LEDGER_REL_PATH,
      transcriptPath,
    });

    this.compactionInFlight = true;
    this.lastAutoCompactTurn = this.turnsCompleted;
    this.autoCompactTriggerCount += 1;
    this.lastCompactedLedger = ledgerResult;
    this.lastCompactedTranscriptPath = transcriptPath;

    try {
      ctx.compact({
        customInstructions,
        onComplete: () => {
          this.compactionInFlight = false;
        },
        onError: () => {
          this.compactionInFlight = false;
        },
      });
    } catch {
      this.compactionInFlight = false;
      return { triggered: false, reason: "compact_threw", ratio };
    }

    return {
      triggered: true,
      reason: "early_compact_triggered",
      ratio,
      customInstructions,
    };
  }

  getDiagnosticState(): EarlyCompactDiagnosticState {
    return {
      turnsCompleted: this.turnsCompleted,
      lastAutoCompactTurn: this.lastAutoCompactTurn,
      compactionInFlight: this.compactionInFlight,
      autoCompactTriggerCount: this.autoCompactTriggerCount,
      recordedDeadEnds: [...this.recordedDeadEnds],
      ...(this.lastBeforeCompact ? { lastBeforeCompact: this.lastBeforeCompact } : {}),
      hasPendingPostCompactReminder: Boolean(this.pendingPostCompactReminder),
    };
  }
}
