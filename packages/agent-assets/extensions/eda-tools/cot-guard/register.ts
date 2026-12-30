import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
  DEFAULT_MAX_AUTO_RECOVER,
  DEFAULT_SOFT_WARN_TOKENS,
  PCB_REWORK_TOOLS,
  PREFILL_CACHE_TTL_MS,
  WRITE_OR_VERIFY_TOOLS,
  buildPrefillCacheKey,
  estimateThinkingTokensFloat,
  formatInt,
  getCachedPrefillEntry,
  getRoleLabel,
  resolveEffectiveCotConfig,
  summarizeIssueList,
  truncateText,
  upsertPrefillCacheEntry,
  type CotModelLike,
  type CotPrefillProbeEntry,
  type CotTelemetry,
  type CotTriggerState,
  type EffectiveCotConfig,
  type RegisterCotGuardOptions,
  type ScriptActiveTelemetry,
} from "./config";
import { buildPrefillPrefix, buildTailAnchor } from "./roleAnchors";
import {
  capScriptMaxTokensPayload,
  collapseAbortedTailFragments,
  injectTailAnchorIntoPayload,
  isPrefillRejectionError,
  isStaticPrefillUnsupported,
  probePrefillSupport,
} from "./prefillAndPayload";

// ---------------------------------------------------------------------------
// Tool Result Telemetry Extraction Helpers
// ---------------------------------------------------------------------------

function extractJsonObjectFromToolContent(content: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      const trimmed = text.trim();
      if (!trimmed.startsWith("{")) continue;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // ignore non-JSON text
      }
    }
  }
  return undefined;
}

function collectStringIssues(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    const s = value.trim();
    if (s) out.push(s);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const s = item.trim();
        if (s) out.push(s);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const msg = obj.message ?? obj.detail ?? obj.reason ?? obj.summary ?? obj.label ?? obj.description;
        if (typeof msg === "string" && msg.trim()) out.push(msg.trim());
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Main Extension Registration: registerCotGuard
// ---------------------------------------------------------------------------

interface PendingRecoveryState {
  epoch: number;
  reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT";
  estTokens: number;
  elapsedSec: number;
  stallSec?: number;
  scopeKey: string;
}

interface ActiveRecoveryAnchorState {
  reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT";
  estTokens: number;
  elapsedSec: number;
  stallSec?: number;
  attempt: number;
  maxAttempts: number;
  scopeKey: string;
}

interface PendingPrefillRetryState {
  epoch: number;
  key: string;
  provider: string;
  modelId: string;
}

interface ActivePrefillDowngradeVerification {
  key: string;
  previousEntry: CotPrefillProbeEntry | undefined;
}

export function registerCotGuard(pi: ExtensionAPI, opts: RegisterCotGuardOptions) {
  const role = (opts.role || "general").trim().toLowerCase() || "general";
  const roleLabel = getRoleLabel(role);
  const maxAutoRecover = opts.maxAutoRecover ?? DEFAULT_MAX_AUTO_RECOVER;
  const softWarnTokens = opts.softWarnTokens ?? DEFAULT_SOFT_WARN_TOKENS;
  const rerunDelayMs = opts.rerunDelayMs ?? 50;
  const nowFn = opts.now ?? Date.now;

  let epoch = 0;

  // Streaming monitor state
  let streamingThinking = false;
  let thinkingStartedAt = 0;
  let estThinkingTokensFloat = 0;
  let abortedThisMessage = false;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let currentMessageCfg: EffectiveCotConfig | undefined;

  // Turn-to-turn telemetry & gating state
  let lastTurnUsageReasoning = 0;
  let lastTurnElapsedSec = 0;
  let lastToolName = "";
  let consecutiveSameToolCount = 0;
  let observedToolRework = false;
  let observedPhase: string | undefined;
  let observedBlockLabel: string | undefined;
  let observedPartCount: number | undefined;
  let observedRefsPreview: string | undefined;
  let observedIssues: string[] = [];
  let observedUnroutedCount: number | undefined;
  let observedDrcCount: number | undefined;
  let observedRoutingHints: string | undefined;
  let observedPendingParts: string | undefined;
  let observedActiveSubsessions: string | undefined;
  let observedPendingTasks: string | undefined;
  let observedScopeKey: string | undefined;
  let lastScriptScopeKey: string | undefined;
  let observedBlockedBySandbox = false;
  let observedSheetUninitialized = false;
  let observedIntraBlockCollisions: number | undefined;
  let observedPreviewRouteFailCount = 0;
  let observedMicroJudgeDefects: string | undefined;
  let observedLayerCount: number | undefined;
  let observedNonGndUnrouted: number | undefined;
  let observedGndUnrouted: number | undefined;
  let observedZeroLengthCount: number | undefined;
  let observedZeroLengthNets: string | undefined;
  let observedFailedRouteNets: string | undefined;
  let observedVerifyStatus: string | undefined;
  let observedAuditHardBlockers: number | undefined;
  let observedPackConflicts: number | undefined;

  // Circuit breaker & recovery state
  let pendingRecovery: PendingRecoveryState | null = null;
  let activeRecoveryAnchor: ActiveRecoveryAnchorState | null = null;
  const recoverAttemptsByScope = new Map<string, number>();

  // Prefill state
  const inFlightProbes = new Set<string>();
  const prefillDowngradeRetriedKeys = new Set<string>();
  let lastRequestUsedPrefill: {
    key: string;
    model: CotModelLike;
    thinkingEnabled: boolean;
  } | null = null;
  let lastProviderHttpStatus: number | undefined;
  let pendingPrefillRetry: PendingPrefillRetryState | null = null;
  let activeDowngradeVerification: ActivePrefillDowngradeVerification | null = null;

  function disarmThinkingTimers(): void {
    if (stallTimer) clearTimeout(stallTimer);
    if (hardTimer) clearTimeout(hardTimer);
    stallTimer = undefined;
    hardTimer = undefined;
  }

  function resetSessionState(): void {
    epoch += 1;
    disarmThinkingTimers();
    streamingThinking = false;
    thinkingStartedAt = 0;
    estThinkingTokensFloat = 0;
    abortedThisMessage = false;
    currentMessageCfg = undefined;
    lastTurnUsageReasoning = 0;
    lastTurnElapsedSec = 0;
    lastToolName = "";
    consecutiveSameToolCount = 0;
    observedToolRework = false;
    observedPhase = undefined;
    observedBlockLabel = undefined;
    observedPartCount = undefined;
    observedRefsPreview = undefined;
    observedIssues = [];
    observedUnroutedCount = undefined;
    observedDrcCount = undefined;
    observedRoutingHints = undefined;
    observedPendingParts = undefined;
    observedActiveSubsessions = undefined;
    observedPendingTasks = undefined;
    observedScopeKey = undefined;
    lastScriptScopeKey = undefined;
    observedBlockedBySandbox = false;
    observedSheetUninitialized = false;
    observedIntraBlockCollisions = undefined;
    observedPreviewRouteFailCount = 0;
    observedMicroJudgeDefects = undefined;
    observedLayerCount = undefined;
    observedNonGndUnrouted = undefined;
    observedGndUnrouted = undefined;
    observedZeroLengthCount = undefined;
    observedZeroLengthNets = undefined;
    observedFailedRouteNets = undefined;
    observedVerifyStatus = undefined;
    observedAuditHardBlockers = undefined;
    observedPackConflicts = undefined;
    pendingRecovery = null;
    activeRecoveryAnchor = null;
    recoverAttemptsByScope.clear();
    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;
    pendingPrefillRetry = null;
    activeDowngradeVerification = null;
    prefillDowngradeRetriedKeys.clear();
  }

  function getLiveConfig(): EffectiveCotConfig {
    return resolveEffectiveCotConfig(role, opts.piHomeDir, opts.hardTimeoutOverrideMs);
  }

  function computeCurrentScopeKey(scriptTel?: ScriptActiveTelemetry): string {
    if (scriptTel?.scopeKey) return scriptTel.scopeKey;
    if (observedScopeKey) return observedScopeKey;
    const label = opts.moduleId || opts.taskId || opts.pageName || "default";
    return `${role}:${label}`;
  }

  function collectTelemetry(): { telemetry: CotTelemetry; scriptTel?: ScriptActiveTelemetry } {
    const scriptTel = opts.getScriptTelemetry?.();
    if (scriptTel && scriptTel.scopeKey !== lastScriptScopeKey) {
      if (lastScriptScopeKey !== undefined) {
        consecutiveSameToolCount = 0;
        observedToolRework = false;
        observedIssues = [];
      }
      lastScriptScopeKey = scriptTel.scopeKey;
    }

    const issueCount =
      scriptTel !== undefined
        ? scriptTel.issueCount
        : observedIssues.length > 0
          ? observedIssues.length
          : undefined;
    const issuesSummary =
      scriptTel?.issuesSummary || (observedIssues.length > 0 ? summarizeIssueList(observedIssues) : undefined);

    const telemetry: CotTelemetry = {
      role,
      roleLabel,
      taskLabel: opts.taskId || undefined,
      moduleId: opts.moduleId || undefined,
      pageName: opts.pageName || undefined,
      blockLabel: scriptTel?.blockLabel || observedBlockLabel,
      partCount: scriptTel?.partCount ?? observedPartCount,
      refsPreview: scriptTel?.refsPreview || observedRefsPreview,
      phase: scriptTel?.phase || observedPhase,
      issueCount,
      issuesSummary,
      attemptCount: scriptTel?.attemptCount ?? (consecutiveSameToolCount >= 2 ? consecutiveSameToolCount : undefined),
      prevCotTokens: activeRecoveryAnchor?.estTokens ?? (lastTurnUsageReasoning > 0 ? lastTurnUsageReasoning : undefined),
      prevElapsedSec: activeRecoveryAnchor?.elapsedSec ?? (lastTurnElapsedSec > 0 ? lastTurnElapsedSec : undefined),
      recoverAttempt: activeRecoveryAnchor?.attempt,
      maxRecover: activeRecoveryAnchor?.maxAttempts ?? maxAutoRecover,
      stallSec: activeRecoveryAnchor?.stallSec,
      scopeKey: computeCurrentScopeKey(scriptTel),
      unroutedCount: observedUnroutedCount,
      drcCount: observedDrcCount,
      routingHints: observedRoutingHints,
      pendingParts: observedPendingParts,
      activeSubsessions: observedActiveSubsessions,
      pendingTasks: observedPendingTasks,
      lastToolName: lastToolName || undefined,
      blockedBySandbox: observedBlockedBySandbox || undefined,
      sheetUninitialized: observedSheetUninitialized || undefined,
      intraBlockCollisions: observedIntraBlockCollisions,
      previewRouteFailCount: observedPreviewRouteFailCount > 0 ? observedPreviewRouteFailCount : undefined,
      microJudgeDefects: observedMicroJudgeDefects,
      layerCount: observedLayerCount,
      nonGndUnroutedCount: observedNonGndUnrouted,
      gndUnroutedCount: observedGndUnrouted,
      zeroLengthCount: observedZeroLengthCount,
      zeroLengthNets: observedZeroLengthNets,
      failedRouteNets: observedFailedRouteNets,
      verifyStatus: observedVerifyStatus,
      auditHardBlockerCount: observedAuditHardBlockers,
      packConflictCount: observedPackConflicts,
    };
    return { telemetry, scriptTel };
  }

  function resolveTriggerState(
    cfg: EffectiveCotConfig,
    scriptTel: ScriptActiveTelemetry | undefined,
    hasActiveConversation: boolean,
  ): CotTriggerState | null {
    // Circuit breaker recovery anchor applies regardless of role's normal CoT mode
    // (as long as the global circuitBreakerEnabled safety net is active).
    if (activeRecoveryAnchor && cfg.circuitBreakerEnabled) {
      return activeRecoveryAnchor.reason;
    }

    if (cfg.mode === "off") return null;

    const hasScriptRework = Boolean(
      scriptTel &&
        (scriptTel.lastSandboxClean === false ||
          scriptTel.hasReworkSignal ||
          scriptTel.attemptCount >= 2 ||
          scriptTel.phase === "review" ||
          scriptTel.issueCount > 0),
    );
    const hasRework = hasScriptRework || observedToolRework || consecutiveSameToolCount >= 2;
    const hasSoftWarn = lastTurnUsageReasoning >= softWarnTokens;

    if (cfg.mode === "gated") {
      if (hasRework) return "REWORK_GATED";
      if (hasSoftWarn) return "SOFT_WARN_16K";
      return null;
    }

    // "always" or "prefill": mount on every active turn
    if (hasRework) return "REWORK_GATED";
    if (hasSoftWarn) return "SOFT_WARN_16K";
    if (hasActiveConversation || Boolean(scriptTel) || Boolean(opts.taskId) || Boolean(opts.moduleId)) {
      return "NORMAL_ACTIVE";
    }
    return null;
  }

  function triggerBreaker(
    ctx: ExtensionContext,
    reason: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT",
    stallSec?: number,
  ): void {
    if (abortedThisMessage) return;
    if (ctx.signal?.aborted || ctx.isIdle?.()) return;
    abortedThisMessage = true;
    disarmThinkingTimers();
    const elapsedSec = Math.max(1, Math.round((nowFn() - thinkingStartedAt) / 1000));
    const estTokens = Math.round(estThinkingTokensFloat);
    const scriptTel = opts.getScriptTelemetry?.();
    const scopeKey = computeCurrentScopeKey(scriptTel);
    pendingRecovery = {
      epoch,
      reason,
      estTokens,
      elapsedSec,
      stallSec,
      scopeKey,
    };
    ctx.abort();
  }

  function scheduleLazyPrefillProbe(model: CotModelLike, thinkingEnabled: boolean, ctx: ExtensionContext): void {
    const key = buildPrefillCacheKey(model, thinkingEnabled);
    if (inFlightProbes.has(key)) return;
    inFlightProbes.add(key);
    void (async () => {
      try {
        let apiKey: string | undefined;
        try {
          apiKey = await ctx.modelRegistry?.getApiKeyForProvider?.(model.provider);
        } catch {
          apiKey = undefined;
        }
        await probePrefillSupport(model, {
          thinkingEnabled,
          apiKey,
          piHomeDir: opts.piHomeDir,
          fetcher: opts.probeFetcher,
          now: nowFn,
        });
      } finally {
        inFlightProbes.delete(key);
      }
    })();
  }

  // Lifecycle resets
  pi.on("session_start", resetSessionState);
  pi.on("session_before_switch", resetSessionState);
  pi.on("session_before_fork", resetSessionState);
  pi.on("session_tree", resetSessionState);
  pi.on("session_shutdown", resetSessionState);

  // 1. Context hook: drop trailing aborted assistant spin fragments immediately preceding breaker messages
  pi.on("context", (event) => {
    const nextMessages = collapseAbortedTailFragments(event.messages);
    if (!nextMessages) return;
    return { messages: nextMessages };
  });

  // 2. Tool result observer (read-only): extracts real telemetry & rework triggers for all roles
  pi.on("tool_result", (event) => {
    const toolName = event.toolName || "";
    const parsed = extractJsonObjectFromToolContent(event.content);
    const rawText = Array.isArray(event.content)
      ? event.content
          .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
          .join("\n")
      : "";

    if (WRITE_OR_VERIFY_TOOLS.has(toolName)) {
      if (toolName === lastToolName) consecutiveSameToolCount += 1;
      else consecutiveSameToolCount = 1;
      lastToolName = toolName;
    } else {
      lastToolName = toolName;
      consecutiveSameToolCount = 0;
    }

    const collected: string[] = [];
    let isRework = Boolean(event.isError);

    if (parsed) {
      if (parsed.ok === false) isRework = true;
      collectStringIssues(parsed.error, collected);
      collectStringIssues(parsed.errors, collected);
      collectStringIssues(parsed.issues, collected);

      const block = parsed.block && typeof parsed.block === "object" ? (parsed.block as Record<string, unknown>) : undefined;
      if (block) {
        if (typeof block.phase === "string") observedPhase = block.phase;
        if (block.phase === "verify") {
          // Clear stale last-block label/refs once all blocks are committed so cot-guard never tells script to re-run Block N sandbox.
          observedBlockLabel =
            typeof block.total === "number" && block.total > 0
              ? `整页验收 (${block.total}/${block.total} 块已落盘)`
              : "整页验收 (all blocks committed)";
          observedScopeKey = `${role}:verify`;
          observedPartCount = undefined;
          observedRefsPreview = undefined;
        } else {
          if (typeof block.block_id === "number" && typeof block.total === "number") {
            observedBlockLabel = `Block ${block.block_id}/${block.total}`;
            observedScopeKey = `${role}:block:${block.block_id}`;
          }
          if (Array.isArray(block.refs) && block.refs.length > 0) {
            const refs = block.refs.filter((r): r is string => typeof r === "string");
            if (refs.length > 0) {
              observedPartCount = refs.length;
              observedRefsPreview = refs.slice(0, 8).join(", ");
            }
          }
        }
        collectStringIssues(block.electrical_issues, collected);
        if (typeof block.review === "string" && block.review.trim()) {
          collected.push(block.review.trim());
          isRework = true;
        }
        if (block.phase === "review") isRework = true;
      }

      // SCH sandbox, edit, tidy & connect specific fields
      if (toolName === "eda_sch_place") {
        observedBlockedBySandbox = parsed.blocked_by_sandbox === true;
        if (parsed.title_block_ready === false) observedSheetUninitialized = true;
        if (block?.phase !== "verify") {
          if (parsed.clean === false || parsed.blocked_by_sandbox === true) {
            isRework = true;
            observedPhase = "sandbox";
          } else if (parsed.clean === true && parsed.ok === true && collected.length === 0) {
            isRework = false;
            observedPhase = "sandbox";
          }
        }
      }
      if (toolName === "eda_sch_edit" || toolName === "eda_sch_tidy") {
        if (
          parsed.title_block_uninitialized === true ||
          parsed.auto_enlarge_available === false ||
          /明细表定义尚未就绪/.test(rawText)
        ) {
          observedSheetUninitialized = true;
          isRework = true;
        }
      }
      if (toolName === "eda_sch_connect") {
        const dj = parsed.draft_judge as Record<string, unknown> | undefined;
        if (dj) {
          collectStringIssues(dj.alerts, collected);
          if (typeof dj.status === "string" && dj.status !== "clean" && dj.status !== "ok") {
            isRework = true;
          }
        }
      }

      // Selection electrical verify signal
      if (toolName === "eda_sch_electrical_verify") {
        const status = String(parsed.overall_status ?? parsed.verdict ?? parsed.status ?? "").toUpperCase();
        if (status === "FAIL" || status === "UNKNOWN" || status === "PASS" || status === "WARN") {
          observedVerifyStatus = status;
          if (status === "FAIL" || status === "UNKNOWN") isRework = true;
        }
      }

      // Audit hard blockers signal
      if (toolName === "eda_sch_audit") {
        const summary = parsed.summary && typeof parsed.summary === "object"
          ? (parsed.summary as Record<string, unknown>)
          : undefined;
        if (summary) {
          const blockers = Array.isArray(summary.blockers) ? summary.blockers : [];
          const drcErr = typeof summary.drc_errors === "number" ? summary.drc_errors : 0;
          const bpHard = typeof summary.blueprint_hard_issues === "number" ? summary.blueprint_hard_issues : 0;
          observedAuditHardBlockers = blockers.length + drcErr + bpHard;
          observedDrcCount = drcErr;
          collectStringIssues(blockers, collected);
          if (observedAuditHardBlockers > 0) isRework = true;
        }
      }

      // PCB specific fields
      if (PCB_REWORK_TOOLS.has(toolName) || toolName === "eda_pcb_block_pack" || toolName === "eda_pcb_overview") {
        const modId =
          (typeof parsed.module_id === "string" && parsed.module_id) ||
          (typeof parsed.block_id === "string" && parsed.block_id) ||
          undefined;
        if (modId) {
          observedBlockLabel = modId;
          observedScopeKey = `${role}:${modId}`;
        }
        if (typeof parsed.copper_layers === "number" && parsed.copper_layers >= 2) {
          observedLayerCount = parsed.copper_layers;
        } else if (typeof parsed.layer_count === "number" && parsed.layer_count >= 2) {
          observedLayerCount = parsed.layer_count;
        } else if (Array.isArray(parsed.enabled_copper_layers) && parsed.enabled_copper_layers.length >= 2) {
          observedLayerCount = parsed.enabled_copper_layers.length;
        }
        if (Array.isArray(parsed.refs) && parsed.refs.length > 0) {
          const refs = parsed.refs.filter((r): r is string => typeof r === "string");
          if (refs.length > 0) {
            observedPartCount = refs.length;
            observedRefsPreview = refs.slice(0, 8).join(", ");
          }
        } else if (typeof parsed.part_count === "number" && parsed.part_count > 0) {
          observedPartCount = parsed.part_count;
        }
        // PCB block_build collisions & preview_route status
        if (typeof parsed.intra_block_collisions === "number") {
          observedIntraBlockCollisions = parsed.intra_block_collisions;
          if (parsed.intra_block_collisions > 0) isRework = true;
        }
        const pr = parsed.preview_route && typeof parsed.preview_route === "object"
          ? (parsed.preview_route as Record<string, unknown>)
          : undefined;
        if (pr && typeof pr.status === "string") {
          const st = pr.status.toLowerCase();
          if (st === "timeout" || st === "error" || st === "unavailable") {
            observedPreviewRouteFailCount += 1;
            isRework = true;
          } else if (st === "ok" || st === "routed" || st === "complete") {
            observedPreviewRouteFailCount = 0;
          }
        }
        // PCB block_pack conflicts
        if (toolName === "eda_pcb_block_pack") {
          const packCol =
            typeof parsed.collision_count === "number"
              ? parsed.collision_count
              : typeof parsed.collisions === "number"
                ? parsed.collisions
                : Array.isArray(parsed.collisions)
                  ? parsed.collisions.length
                  : 0;
          const outOfBounds = typeof parsed.out_of_bounds === "number" ? parsed.out_of_bounds : 0;
          observedPackConflicts = packCol + outOfBounds;
          if (observedPackConflicts > 0) isRework = true;
        }
        // PCB staged review / ratlines / zero-length / detailed_drc
        if (toolName === "eda_pcb_patch") {
          if (parsed.ready_to_land !== undefined || parsed.schematic_consistency !== undefined) {
            observedPhase = "staged_review";
          }
          const byNet = parsed.byNet && typeof parsed.byNet === "object"
            ? (parsed.byNet as Record<string, unknown>)
            : undefined;
          if (byNet) {
            let gndCnt = 0;
            let nonGndCnt = 0;
            for (const [netName, val] of Object.entries(byNet)) {
              const cnt = typeof val === "number" ? val : 0;
              if (cnt <= 0) continue;
              if (/^(?:A|P|D)?GND(?:_|$|\d)/i.test(netName.trim())) gndCnt += cnt;
              else nonGndCnt += cnt;
            }
            observedGndUnrouted = gndCnt;
            observedNonGndUnrouted = nonGndCnt;
          }
          const zlByNet = parsed.zeroLengthByNet && typeof parsed.zeroLengthByNet === "object"
            ? (parsed.zeroLengthByNet as Record<string, unknown>)
            : undefined;
          if (zlByNet) {
            const entries = Object.entries(zlByNet).filter(([, v]) => typeof v === "number" && v > 0);
            observedZeroLengthCount = entries.reduce((sum, [, v]) => sum + Number(v), 0);
            observedZeroLengthNets = entries.slice(0, 4).map(([k]) => k).join(", ") || undefined;
            if (observedZeroLengthCount > 0) isRework = true;
          } else {
            observedZeroLengthCount = undefined;
            observedZeroLengthNets = undefined;
          }
        }
        const mj = parsed.micro_judge as Record<string, unknown> | undefined;
        if (mj) {
          const mjIssues: string[] = [];
          collectStringIssues(mj.issues, mjIssues);
          collectStringIssues(mj.defects, mjIssues);
          collectStringIssues(mj.alerts, mjIssues);
          collected.push(...mjIssues);
          observedMicroJudgeDefects = mjIssues.length > 0 ? summarizeIssueList(mjIssues, 3, 120) : undefined;
          const verdict = String(mj.verdict ?? mj.status ?? "").toLowerCase();
          if (verdict === "fail" || verdict === "rework" || verdict === "needs_rework" || verdict === "needs_attention") {
            isRework = true;
          }
          if (mjIssues.length > 0) {
            isRework = true;
          }
        }
        const unrouted =
          typeof parsed.unrouted_count === "number"
            ? parsed.unrouted_count
            : typeof parsed.unrouted === "number"
              ? parsed.unrouted
              : typeof parsed.unroutedCount === "number"
                ? parsed.unroutedCount
                : undefined;
        if (unrouted !== undefined) {
          observedUnroutedCount = unrouted;
          if (unrouted > 0) isRework = true;
        }
        const drc =
          typeof parsed.drc_count === "number"
            ? parsed.drc_count
            : typeof parsed.violation_count === "number"
              ? parsed.violation_count
              : typeof parsed.errorCount === "number"
                ? parsed.errorCount
                : undefined;
        if (drc !== undefined) {
          observedDrcCount = drc;
          if (drc > 0) isRework = true;
        }
        if (Array.isArray(parsed.routing_hints) && parsed.routing_hints.length > 0) {
          const hints: string[] = [];
          collectStringIssues(parsed.routing_hints, hints);
          if (hints.length > 0) observedRoutingHints = summarizeIssueList(hints, 2, 120);
        }
        if (Array.isArray(parsed.failed_nets) && parsed.failed_nets.length > 0) {
          const fNets = parsed.failed_nets
            .map((x) => (typeof x === "string" ? x : typeof (x as Record<string, unknown>)?.net === "string" ? String((x as Record<string, unknown>).net) : ""))
            .filter(Boolean);
          observedFailedRouteNets = fNets.slice(0, 4).join(", ") || undefined;
          if (fNets.length > 0) isRework = true;
        } else if (/\bno[_\s-]?path\b/i.test(rawText)) {
          isRework = true;
          if (!collected.some((s) => /NoPath/i.test(s))) collected.push("存在 NoPath 布线受阻网络");
        } else if (toolName === "eda_pcb_dfm_check" || toolName === "eda_pcb_simulate") {
          const counts = (parsed.counts && typeof parsed.counts === "object"
            ? (parsed.counts as Record<string, unknown>)
            : null);
          const blockers = typeof counts?.blocker === "number" ? counts.blocker : 0;
          if (parsed.verdict === "fail" || blockers > 0) {
            isRework = true;
            const kindLabel = toolName === "eda_pcb_dfm_check" ? "DFM" : "后仿真/SI-PI";
            collected.push(`${kindLabel} 检出 ${blockers} 项阻断缺陷（建议路径：${String(parsed.recommended_repair_scope ?? "live_micro")}）`);
          }
        } else if (toolName === "eda_pcb_tool_run") {
          observedFailedRouteNets = undefined;
        }
      }

      // Audit / selection / orchestrator extras
      if (typeof parsed.pending_parts === "string") observedPendingParts = truncateText(parsed.pending_parts, 120);
      if (typeof parsed.active_subsessions === "string") observedActiveSubsessions = truncateText(parsed.active_subsessions, 120);
      if (typeof parsed.pending_tasks === "string") observedPendingTasks = truncateText(parsed.pending_tasks, 120);
    } else if (PCB_REWORK_TOOLS.has(toolName) && /\bno[_\s-]?path\b/i.test(rawText)) {
      isRework = true;
      collected.push("存在 NoPath 布线受阻网络");
    }

    if (collected.length > 0) isRework = true;
    observedToolRework = isRework;
    observedIssues = collected;
  });

  // 3. Track provider HTTP status for accurate runtime 400 prefill downgrade
  pi.on("after_provider_response", (ev) => {
    lastProviderHttpStatus = ev.status;
  });

  // 4. Streaming thinking monitor & 32k token / stall / hard timeout circuit breaker
  pi.on("message_update", (ev, ctx) => {
    const type = ev.assistantMessageEvent.type;
    if (type !== "thinking_start" && type !== "thinking_delta") {
      if (type === "text_start" || type === "toolcall_start" || type === "done" || type === "error") {
        disarmThinkingTimers();
        streamingThinking = false;
      }
      return;
    }

    if (!streamingThinking) {
      currentMessageCfg = getLiveConfig();
      if (!currentMessageCfg.circuitBreakerEnabled) {
        disarmThinkingTimers();
        return;
      }
      streamingThinking = true;
      thinkingStartedAt = nowFn();
      estThinkingTokensFloat = 0;
      abortedThisMessage = false;

      const startEpoch = epoch;
      const hardMs = currentMessageCfg.hardTimeoutMs;
      if (Number.isFinite(hardMs) && hardMs > 0) {
        hardTimer = setTimeout(() => {
          hardTimer = undefined;
          if (startEpoch !== epoch || !streamingThinking) return;
          triggerBreaker(ctx, "STALL_TIMEOUT", Math.round(hardMs / 1000));
        }, hardMs);
        hardTimer.unref?.();
      }
    }

    const cfg = currentMessageCfg ?? getLiveConfig();
    if (!cfg.circuitBreakerEnabled) {
      disarmThinkingTimers();
      return;
    }

    if (type === "thinking_delta") {
      const delta = (ev.assistantMessageEvent as { delta?: unknown }).delta;
      if (typeof delta === "string" && delta.length > 0) {
        estThinkingTokensFloat += estimateThinkingTokensFloat(delta);
      }
    }

    // Refresh silent-stall timer on every thinking event
    if (stallTimer) clearTimeout(stallTimer);
    const stallMs = cfg.stallTimeoutMs;
    if (Number.isFinite(stallMs) && stallMs > 0) {
      const turnEpoch = epoch;
      stallTimer = setTimeout(() => {
        stallTimer = undefined;
        if (turnEpoch !== epoch || !streamingThinking) return;
        triggerBreaker(ctx, "STALL_TIMEOUT", Math.round(stallMs / 1000));
      }, stallMs);
      stallTimer.unref?.();
    }

    // Primary 32k token ceiling check
    if (!abortedThisMessage && Math.round(estThinkingTokensFloat) >= cfg.circuitBreakerMaxTokens) {
      triggerBreaker(ctx, "CIRCUIT_BREAKER_32K");
    }
  });

  pi.on("tool_execution_start", () => {
    disarmThinkingTimers();
    streamingThinking = false;
  });

  // 5. Message completion: record real reasoning usage & handle runtime 400 prefill downgrade
  pi.on("message_end", (ev) => {
    disarmThinkingTimers();
    const estThisTurn = Math.round(estThinkingTokensFloat);
    const elapsedThisTurn = thinkingStartedAt > 0 ? Math.max(1, Math.round((nowFn() - thinkingStartedAt) / 1000)) : 0;
    streamingThinking = false;
    thinkingStartedAt = 0;
    estThinkingTokensFloat = 0;
    abortedThisMessage = false;
    currentMessageCfg = undefined;

    const msg = ev.message as {
      role?: string;
      stopReason?: string;
      errorMessage?: string;
      durationMs?: number;
      usage?: { reasoning?: number; output?: number };
    } | undefined;

    if (!msg || msg.role !== "assistant") return;

    const reportedReasoning =
      typeof msg.usage?.reasoning === "number" && Number.isFinite(msg.usage.reasoning) && msg.usage.reasoning > 0
        ? msg.usage.reasoning
        : estThisTurn;
    lastTurnUsageReasoning = reportedReasoning;
    lastTurnElapsedSec =
      typeof msg.durationMs === "number" && Number.isFinite(msg.durationMs) && msg.durationMs > 0
        ? Math.max(1, Math.round(msg.durationMs / 1000))
        : elapsedThisTurn;

    if (msg.stopReason === "toolUse" || msg.stopReason === "stop") {
      // Model converged cleanly -> reset recovery state for active scope
      const scopeKey = computeCurrentScopeKey(opts.getScriptTelemetry?.());
      recoverAttemptsByScope.delete(scopeKey);
      activeRecoveryAnchor = null;
      activeDowngradeVerification = null;
      lastRequestUsedPrefill = null;
      lastProviderHttpStatus = undefined;
      return;
    }

    if (
      msg.stopReason === "error" &&
      !lastRequestUsedPrefill &&
      activeDowngradeVerification &&
      isPrefillRejectionError(msg.errorMessage, lastProviderHttpStatus)
    ) {
      // Downgraded retry WITHOUT prefill STILL failed with 400 -> the 400 was NOT caused by prefill
      // (e.g. an unrelated tool schema / param error). Restore previous cache entry so we do not
      // falsely poison a prefill-capable provider as unsupported for 7 days.
      const verify = activeDowngradeVerification;
      activeDowngradeVerification = null;
      if (verify.previousEntry) {
        upsertPrefillCacheEntry(opts.piHomeDir, verify.previousEntry);
      }
      lastProviderHttpStatus = undefined;
      return;
    }

    if (
      msg.stopReason === "error" &&
      lastRequestUsedPrefill &&
      isPrefillRejectionError(msg.errorMessage, lastProviderHttpStatus)
    ) {
      const used = lastRequestUsedPrefill;
      lastRequestUsedPrefill = null;
      lastProviderHttpStatus = undefined;
      const now = nowFn();
      const previousEntry = getCachedPrefillEntry(opts.piHomeDir, used.key, now);
      upsertPrefillCacheEntry(opts.piHomeDir, {
        key: used.key,
        provider: used.model.provider,
        api: used.model.api,
        modelId: used.model.id,
        thinkingEnabled: used.thinkingEnabled,
        status: "unsupported",
        reason: "runtime_400_downgrade",
        probedAt: now,
        expiresAt: now + PREFILL_CACHE_TTL_MS,
      });
      if (!prefillDowngradeRetriedKeys.has(used.key)) {
        prefillDowngradeRetriedKeys.add(used.key);
        activeDowngradeVerification = { key: used.key, previousEntry };
        pendingPrefillRetry = {
          epoch,
          key: used.key,
          provider: used.model.provider,
          modelId: used.model.id,
        };
      }
      return;
    }

    activeDowngradeVerification = null;
    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;
  });

  // 6. Agent end: seamless auto-rerun on 32k/stall circuit breaker (max 2 attempts) or prefill 400 downgrade
  pi.on("agent_end", (ev) => {
    disarmThinkingTimers();
    streamingThinking = false;

    const msgs = Array.isArray(ev.messages) ? ev.messages : [];
    const lastMsg = msgs.length > 0 ? (msgs[msgs.length - 1] as { stopReason?: string } | undefined) : undefined;

    if (pendingRecovery && pendingRecovery.epoch === epoch) {
      const rec = pendingRecovery;
      pendingRecovery = null;
      if (lastMsg?.stopReason === "aborted") {
        const cfg = getLiveConfig();
        if (!cfg.circuitBreakerEnabled) return;
        const prevAttempts = recoverAttemptsByScope.get(rec.scopeKey) ?? 0;
        const scheduledEpoch = epoch;

        if (prevAttempts < maxAutoRecover) {
          const nextAttempt = prevAttempts + 1;
          recoverAttemptsByScope.set(rec.scopeKey, nextAttempt);
          activeRecoveryAnchor = {
            reason: rec.reason,
            estTokens: rec.estTokens,
            elapsedSec: rec.elapsedSec,
            stallSec: rec.stallSec,
            attempt: nextAttempt,
            maxAttempts: maxAutoRecover,
            scopeKey: rec.scopeKey,
          };
          const content =
            rec.reason === "STALL_TIMEOUT"
              ? `思考流静默超过 ${rec.stallSec ?? Math.round(cfg.stallTimeoutMs / 1000)}s 未返回新内容（累计约 ${formatInt(rec.estTokens)} tokens），已自动中断并启动第 ${nextAttempt}/${maxAutoRecover} 次收敛续跑。`
              : `单步思考已达约 ${formatInt(rec.estTokens)} tokens（耗时 ${rec.elapsedSec}s），触发 32k 思考熔断。系统已清理残缺草稿并注入收敛骨架，正在自动执行第 ${nextAttempt}/${maxAutoRecover} 次重跑。`;

          const t = setTimeout(() => {
            if (scheduledEpoch !== epoch) return;
            pi.sendMessage(
              {
                customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
                content,
                display: true,
                details: {
                  reason: rec.reason,
                  estTokens: rec.estTokens,
                  elapsedSec: rec.elapsedSec,
                  attempt: nextAttempt,
                  maxAttempts: maxAutoRecover,
                  scopeKey: rec.scopeKey,
                  autoRerun: true,
                },
              },
              { triggerTurn: true },
            );
          }, rerunDelayMs);
          t.unref?.();
          return;
        }

        // Reached auto-rerun ceiling: pause cleanly without infinite token burn
        activeRecoveryAnchor = null;
        const content =
          `已连续自动熔断重跑 ${maxAutoRecover} 次仍触发思考自旋（本轮约 ${formatInt(rec.estTokens)} tokens，耗时 ${rec.elapsedSec}s），为避免继续无效消耗已安全暂停。建议核对当前阻塞点、切换兼容路径或手动确认下一步。`;
        const t = setTimeout(() => {
          if (scheduledEpoch !== epoch) return;
          pi.sendMessage(
            {
              customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
              content,
              display: true,
              details: {
                reason: rec.reason,
                estTokens: rec.estTokens,
                elapsedSec: rec.elapsedSec,
                attempt: prevAttempts,
                maxAttempts: maxAutoRecover,
                scopeKey: rec.scopeKey,
                autoRerun: false,
              },
            },
            { triggerTurn: false },
          );
        }, rerunDelayMs);
        t.unref?.();
        return;
      }
    }

    if (pendingPrefillRetry && pendingPrefillRetry.epoch === epoch) {
      const retry = pendingPrefillRetry;
      pendingPrefillRetry = null;
      if (lastMsg?.stopReason === "error") {
        const scheduledEpoch = epoch;
        const t = setTimeout(() => {
          if (scheduledEpoch !== epoch) return;
          pi.sendMessage(
            {
              customType: COT_CIRCUIT_BREAKER_CUSTOM_TYPE,
              content: "当前渠道不支持末尾预填充（返回 400），已自动缓存标记为不支持并降级为三段尾锚重试。",
              display: true,
              details: {
                reason: "PREFILL_DOWNGRADE",
                provider: retry.provider,
                modelId: retry.modelId,
                autoRerun: true,
              },
            },
            { triggerTurn: true },
          );
        }, rerunDelayMs);
        t.unref?.();
      }
    }
  });

  // 7. Wire-level payload injection (zero history mutation, zero system-prompt mutation)
  pi.on("before_provider_request", (ev, ctx) => {
    lastRequestUsedPrefill = null;
    lastProviderHttpStatus = undefined;

    const model = ctx.model as CotModelLike | undefined;
    const { telemetry, scriptTel } = collectTelemetry();

    // Step A: Extend active micro-block max_tokens runaway cap to openai-completions
    let workingPayload: unknown = ev.payload;
    const capped = capScriptMaxTokensPayload(workingPayload, model, role, Boolean(scriptTel));
    if (capped) workingPayload = capped;

    // Step B: Decide whether to inject Layer 2 dynamic 3-segment tail anchor
    const cfg = getLiveConfig();
    const pObj = workingPayload && typeof workingPayload === "object" ? (workingPayload as Record<string, unknown>) : undefined;
    const hasActiveConversation = Boolean(
      pObj &&
        ((Array.isArray(pObj.messages) && pObj.messages.length > 0) ||
          (Array.isArray(pObj.input) && pObj.input.length > 0) ||
          (Array.isArray(pObj.contents) && pObj.contents.length > 0)),
    );
    const triggerState = resolveTriggerState(cfg, scriptTel, hasActiveConversation);
    if (!triggerState) {
      return capped ? workingPayload : undefined;
    }

    const anchor = buildTailAnchor(triggerState, telemetry, cfg.circuitBreakerMaxTokens);

    // Step C: Optional Layer 3 Prefill (only when mode === "prefill" & verified supported)
    let prefillText: string | undefined;
    if (cfg.mode === "prefill" && model) {
      const thinkingEnabled = Boolean(ctx.thinkingLevel && ctx.thinkingLevel !== "off");
      const staticCheck = isStaticPrefillUnsupported(model, thinkingEnabled);
      const key = buildPrefillCacheKey(model, thinkingEnabled);
      if (staticCheck.unsupported) {
        if (!getCachedPrefillEntry(opts.piHomeDir, key, nowFn())) {
          const now = nowFn();
          upsertPrefillCacheEntry(opts.piHomeDir, {
            key,
            provider: model.provider,
            api: model.api,
            modelId: model.id,
            thinkingEnabled,
            status: "unsupported",
            reason: staticCheck.reason,
            probedAt: now,
            expiresAt: now + PREFILL_CACHE_TTL_MS,
          });
        }
      } else {
        const cached = getCachedPrefillEntry(opts.piHomeDir, key, nowFn());
        if (!cached) {
          // Non-blocking background lazy probe (never stalls current first request)
          scheduleLazyPrefillProbe(model, thinkingEnabled, ctx);
        } else if (cached.status === "supported_reasoning" || cached.status === "supported_text") {
          prefillText = buildPrefillPrefix();
          lastRequestUsedPrefill = { key, model, thinkingEnabled };
        }
      }
    }

    const injected = injectTailAnchorIntoPayload(workingPayload, model, anchor, prefillText);
    if (injected) return injected;
    return capped ? workingPayload : undefined;
  });

  return {
    getState() {
      const { telemetry } = collectTelemetry();
      return {
        epoch,
        telemetry,
        activeRecoveryAnchor,
        lastTurnUsageReasoning,
        consecutiveSameToolCount,
        observedToolRework,
        recoverAttempts: Object.fromEntries(recoverAttemptsByScope.entries()),
      };
    },
  };
}
