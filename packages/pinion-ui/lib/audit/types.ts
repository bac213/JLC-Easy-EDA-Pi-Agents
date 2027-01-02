/**
 * Project Audit analytics types & pure aggregation/report helpers.
 *
 * Client-safe (zero `node:*`, zero `bun:*`, zero `next/server`) so both the
 * server scanner (`lib/audit/scanner.ts`) and Pinion Settings UI
 * (`components/ProjectAuditSection.tsx`) share one strict wire contract.
 */

export type AuditTimeRange = "24h" | "7d" | "30d" | "all";
export type AuditDomainFilter = "all" | "sch" | "pcb";
export type AuditDomain = "sch" | "pcb" | "unknown";

export interface AuditModelSlice {
  provider: string;
  model: string;
  turns: number;
  errorTurns: number;
  abortedTurns: number;
  durationMs: number;
  durationTurns: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
  advisorCalls?: number;
  advisorTokens?: number;
  advisorCostTotal?: number;
}

export interface AuditToolSlice {
  calls: number;
  hardErrors: number;
  softErrors: number;
  lastErrorSample?: string;
}

export interface AuditDaySlice {
  turns: number;
  errorTurns: number;
  abortedTurns: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costTotal: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  toolCalls: number;
  toolHardErrors: number;
  toolSoftErrors: number;
}

/**
 * Compact per-session summary cached on disk keyed by `(filePath, mtimeMs, size)`.
 */
export interface AuditSessionRecord {
  filePath: string;
  mtimeMs: number;
  size: number;
  piSessionId: string | null;
  sessionNameFromLog: string | null;
  cwdFromLog: string | null;
  startedAt: number;
  updatedAt: number;
  assistantTurns: number;
  toolUseTurns: number;
  abortedTurns: number;
  errorTurns: number;
  circuitBreakerCount: number;
  compactionCount: number;
  advisorReviews?: number;
  advisorAdviceCount?: number;
  advisorFreshInputTokens?: number;
  advisorInputTokens?: number;
  advisorCacheReadTokens?: number;
  advisorCacheWriteTokens?: number;
  advisorOutputTokens?: number;
  advisorReasoningTokens?: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  durationMs: number;
  durationTurns: number;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
  models: Record<string, AuditModelSlice>;
  tools: Record<string, AuditToolSlice>;
  byDay: Record<string, AuditDaySlice>;
}

/** Enriched session row (JSONL metrics joined with Pinion SQLite & `.eda-project.json`). */
export interface EnrichedAuditSession {
  sessionKey: string;
  webSessionId: string | null;
  piSessionId: string | null;
  name: string;
  cwd: string;
  projectKey: string;
  projectName: string;
  designDomain: AuditDomain;
  agentRole: string;
  parentSessionId: string | null;
  primaryModel: string;
  startedAt: number;
  updatedAt: number;
  record: AuditSessionRecord;
}

export interface AuditProjectOption {
  projectKey: string;
  projectName: string;
  cwd: string;
  sessions: number;
  schSessions: number;
  pcbSessions: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costTotal: number;
  advisorReviews?: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  toolCalls: number;
  toolHardErrors: number;
  toolSoftErrors: number;
  toolSuccessRate: number | null;
  abortedTurns: number;
  errorTurns: number;
  circuitBreakerCount: number;
  lastActiveAt: number;
}

export interface AuditSummaryMetrics {
  projectCount: number;
  sessionCount: number;
  assistantTurns: number;
  toolUseTurns: number;
  abortedTurns: number;
  errorTurns: number;
  turnSuccessRate: number | null;
  circuitBreakerCount: number;
  compactionCount: number;
  advisorReviews?: number;
  advisorAdviceCount?: number;
  advisorFreshInputTokens?: number;
  advisorInputTokens?: number;
  advisorCacheReadTokens?: number;
  advisorCacheWriteTokens?: number;
  advisorOutputTokens?: number;
  advisorReasoningTokens?: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  advisorCacheHitRate?: number | null;
  totalDurationMs: number;
  avgTurnMs: number | null;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costInput: number;
  costOutput: number;
  costCacheRead: number;
  costCacheWrite: number;
  costTotal: number;
  toolCalls: number;
  toolHardErrors: number;
  toolSoftErrors: number;
  toolSuccessRate: number | null;
  toolHardSuccessRate: number | null;
}

export interface AuditToolRow {
  toolName: string;
  calls: number;
  successCount: number;
  hardErrors: number;
  softErrors: number;
  totalErrors: number;
  successRate: number | null;
  shareOfCalls: number;
  sampleError?: string;
}

export interface AuditModelRow {
  key: string;
  provider: string;
  model: string;
  turns: number;
  advisorCalls?: number;
  advisorTokens?: number;
  advisorCostTotal?: number;
  errorTurns: number;
  abortedTurns: number;
  avgTurnMs: number | null;
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costTotal: number;
  shareOfTokens: number;
}

export interface AuditRoleRow {
  role: string;
  domain: AuditDomain;
  sessions: number;
  turns: number;
  errorTurns: number;
  abortedTurns: number;
  circuitBreakerCount: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costTotal: number;
  advisorReviews?: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  toolCalls: number;
  toolErrors: number;
  toolSuccessRate: number | null;
}

export interface AuditDailyPoint {
  date: string;
  turns: number;
  errorTurns: number;
  abortedTurns: number;
  totalTokens: number;
  cacheReadTokens: number;
  costTotal: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  toolCalls: number;
  toolErrors: number;
}

export interface AuditSessionRow {
  sessionKey: string;
  webSessionId: string | null;
  name: string;
  projectKey: string;
  projectName: string;
  designDomain: AuditDomain;
  agentRole: string;
  primaryModel: string;
  startedAt: number;
  updatedAt: number;
  turns: number;
  abortedTurns: number;
  errorTurns: number;
  circuitBreakerCount: number;
  advisorReviews?: number;
  advisorTotalTokens?: number;
  advisorCostTotal?: number;
  durationMs: number;
  totalTokens: number;
  cacheHitRate: number | null;
  costTotal: number;
  toolCalls: number;
  toolErrors: number;
  toolSuccessRate: number | null;
}

export interface ProjectAuditResponse {
  generatedAt: number;
  scanMs: number;
  cacheHits: number;
  cacheMisses: number;
  totalFilesScanned: number;
  filters: {
    projectKey: string;
    range: AuditTimeRange;
    domain: AuditDomainFilter;
  };
  projects: AuditProjectOption[];
  summary: AuditSummaryMetrics;
  dailyTrend: AuditDailyPoint[];
  byTool: AuditToolRow[];
  byModel: AuditModelRow[];
  byRole: AuditRoleRow[];
  sessions: AuditSessionRow[];
}

export function normalizeAuditTimeRange(raw: string | null | undefined): AuditTimeRange {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "24h":
      return "24h";
    case "7d":
      return "7d";
    case "30d":
      return "30d";
    case "all":
    default:
      return "all";
  }
}

export function normalizeAuditDomainFilter(raw: string | null | undefined): AuditDomainFilter {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "sch":
      return "sch";
    case "pcb":
      return "pcb";
    case "all":
    default:
      return "all";
  }
}

export function rangeCutoffMs(range: AuditTimeRange, nowMs: number): number | null {
  switch (range) {
    case "24h":
      return nowMs - 24 * 3600 * 1000;
    case "7d":
      return nowMs - 7 * 86400 * 1000;
    case "30d":
      return nowMs - 30 * 86400 * 1000;
    case "all":
    default:
      return null;
  }
}

export function computeCacheHitRate(
  freshInput: number,
  cacheRead: number,
  cacheWrite: number,
): number | null {
  const totalInput = freshInput + cacheRead + cacheWrite;
  if (totalInput <= 0 || (cacheRead <= 0 && cacheWrite <= 0)) return null;
  return cacheRead / totalInput;
}

export function computeRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.max(0, Math.min(1, numerator / denominator));
}

export function aggregateAuditSessions(
  allSessions: readonly EnrichedAuditSession[],
  opts: {
    projectKey?: string;
    range?: AuditTimeRange;
    domain?: AuditDomainFilter;
    nowMs?: number;
    scanMs?: number;
    cacheHits?: number;
    cacheMisses?: number;
    totalFilesScanned?: number;
  } = {},
): ProjectAuditResponse {
  const nowMs = opts.nowMs ?? Date.now();
  const range = opts.range ?? "all";
  const domain = opts.domain ?? "all";
  const projectKey = (opts.projectKey ?? "").trim();
  const cutoff = rangeCutoffMs(range, nowMs);

  // Step 1: Filter by time range and domain to build the available project directory
  const timeAndDomainFiltered = allSessions.filter((s) => {
    if (cutoff !== null && s.updatedAt < cutoff) return false;
    if (domain !== "all" && s.designDomain !== domain) return false;
    return true;
  });

  // Build project options across the active time+domain scope (so project selector always lists all matching projects)
  const projMap = new Map<
    string,
    {
      projectKey: string;
      projectName: string;
      cwd: string;
      sessions: number;
      schSessions: number;
      pcbSessions: number;
      freshInput: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      costTotal: number;
      advisorReviews: number;
      advisorTotalTokens: number;
      advisorCostTotal: number;
      toolCalls: number;
      toolHardErrors: number;
      toolSoftErrors: number;
      abortedTurns: number;
      errorTurns: number;
      circuitBreakerCount: number;
      lastActiveAt: number;
    }
  >();

  for (const s of timeAndDomainFiltered) {
    let p = projMap.get(s.projectKey);
    if (!p) {
      p = {
        projectKey: s.projectKey,
        projectName: s.projectName,
        cwd: s.cwd,
        sessions: 0,
        schSessions: 0,
        pcbSessions: 0,
        freshInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        costTotal: 0,
        advisorReviews: 0,
        advisorTotalTokens: 0,
        advisorCostTotal: 0,
        toolCalls: 0,
        toolHardErrors: 0,
        toolSoftErrors: 0,
        abortedTurns: 0,
        errorTurns: 0,
        circuitBreakerCount: 0,
        lastActiveAt: 0,
      };
      projMap.set(s.projectKey, p);
    }
    const r = s.record;
    p.sessions += 1;
    if (s.designDomain === "sch") p.schSessions += 1;
    if (s.designDomain === "pcb") p.pcbSessions += 1;
    p.freshInput += r.freshInputTokens;
    p.cacheRead += r.cacheReadTokens;
    p.cacheWrite += r.cacheWriteTokens;
    p.totalTokens += r.totalTokens;
    p.costTotal += r.costTotal;
    p.advisorReviews += r.advisorReviews ?? 0;
    p.advisorTotalTokens += r.advisorTotalTokens ?? 0;
    p.advisorCostTotal += r.advisorCostTotal ?? 0;
    p.abortedTurns += r.abortedTurns;
    p.errorTurns += r.errorTurns;
    p.circuitBreakerCount += r.circuitBreakerCount;
    p.lastActiveAt = Math.max(p.lastActiveAt, s.updatedAt);
    for (const t of Object.values(r.tools)) {
      p.toolCalls += t.calls;
      p.toolHardErrors += t.hardErrors;
      p.toolSoftErrors += t.softErrors;
    }
  }

  const projects: AuditProjectOption[] = [...projMap.values()]
    .map((p) => {
      const totalErr = p.toolHardErrors + p.toolSoftErrors;
      return {
        projectKey: p.projectKey,
        projectName: p.projectName,
        cwd: p.cwd,
        sessions: p.sessions,
        schSessions: p.schSessions,
        pcbSessions: p.pcbSessions,
        totalTokens: p.totalTokens,
        cacheHitRate: computeCacheHitRate(p.freshInput, p.cacheRead, p.cacheWrite),
        costTotal: p.costTotal,
        advisorReviews: p.advisorReviews,
        advisorTotalTokens: p.advisorTotalTokens,
        advisorCostTotal: p.advisorCostTotal,
        toolCalls: p.toolCalls,
        toolHardErrors: p.toolHardErrors,
        toolSoftErrors: p.toolSoftErrors,
        toolSuccessRate: computeRate(p.toolCalls - totalErr, p.toolCalls),
        abortedTurns: p.abortedTurns,
        errorTurns: p.errorTurns,
        circuitBreakerCount: p.circuitBreakerCount,
        lastActiveAt: p.lastActiveAt,
      };
    })
    .sort((a, b) => b.lastActiveAt - a.lastActiveAt || b.totalTokens - a.totalTokens);

  // Step 2: Apply project filter for detailed drill-down
  const scoped = projectKey
    ? timeAndDomainFiltered.filter((s) => s.projectKey === projectKey)
    : timeAndDomainFiltered;

  const projectKeysInScope = new Set<string>();
  let assistantTurns = 0;
  let toolUseTurns = 0;
  let abortedTurns = 0;
  let errorTurns = 0;
  let circuitBreakerCount = 0;
  let compactionCount = 0;
  let advisorReviews = 0;
  let advisorAdviceCount = 0;
  let advisorFreshInputTokens = 0;
  let advisorInputTokens = 0;
  let advisorCacheReadTokens = 0;
  let advisorCacheWriteTokens = 0;
  let advisorOutputTokens = 0;
  let advisorReasoningTokens = 0;
  let advisorTotalTokens = 0;
  let advisorCostTotal = 0;
  let totalDurationMs = 0;
  let durationTurns = 0;
  let freshInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let totalTokens = 0;
  let costInput = 0;
  let costOutput = 0;
  let costCacheRead = 0;
  let costCacheWrite = 0;
  let costTotal = 0;
  let totalToolCalls = 0;
  let totalToolHardErrors = 0;
  let totalToolSoftErrors = 0;

  const toolAgg = new Map<
    string,
    { calls: number; hardErrors: number; softErrors: number; sampleError?: string; sampleTs: number }
  >();
  const modelAgg = new Map<string, AuditModelSlice>();
  const roleAgg = new Map<
    string,
    {
      role: string;
      domain: AuditDomain;
      sessions: number;
      turns: number;
      errorTurns: number;
      abortedTurns: number;
      circuitBreakerCount: number;
      freshInput: number;
      cacheRead: number;
      cacheWrite: number;
      totalTokens: number;
      costTotal: number;
      advisorReviews: number;
      advisorTotalTokens: number;
      advisorCostTotal: number;
      toolCalls: number;
      toolErrors: number;
    }
  >();
  const dayAgg = new Map<string, AuditDailyPoint>();

  const sessionRows: AuditSessionRow[] = [];

  for (const s of scoped) {
    projectKeysInScope.add(s.projectKey);
    const r = s.record;
    assistantTurns += r.assistantTurns;
    toolUseTurns += r.toolUseTurns;
    abortedTurns += r.abortedTurns;
    errorTurns += r.errorTurns;
    circuitBreakerCount += r.circuitBreakerCount;
    compactionCount += r.compactionCount;
    const recAdvisorInput = r.advisorInputTokens ?? 0;
    const recAdvisorCacheRead = r.advisorCacheReadTokens ?? 0;
    const recAdvisorCacheWrite = r.advisorCacheWriteTokens ?? 0;
    const recAdvisorFresh =
      r.advisorFreshInputTokens !== undefined
        ? r.advisorFreshInputTokens
        : Math.max(0, recAdvisorInput - recAdvisorCacheRead - recAdvisorCacheWrite);
    advisorReviews += r.advisorReviews ?? 0;
    advisorAdviceCount += r.advisorAdviceCount ?? 0;
    advisorFreshInputTokens += recAdvisorFresh;
    advisorInputTokens += recAdvisorInput;
    advisorCacheReadTokens += recAdvisorCacheRead;
    advisorCacheWriteTokens += recAdvisorCacheWrite;
    advisorOutputTokens += r.advisorOutputTokens ?? 0;
    advisorReasoningTokens += r.advisorReasoningTokens ?? 0;
    advisorTotalTokens += r.advisorTotalTokens ?? 0;
    advisorCostTotal += r.advisorCostTotal ?? 0;
    totalDurationMs += r.durationMs;
    durationTurns += r.durationTurns;
    freshInputTokens += r.freshInputTokens;
    cacheReadTokens += r.cacheReadTokens;
    cacheWriteTokens += r.cacheWriteTokens;
    outputTokens += r.outputTokens;
    reasoningTokens += r.reasoningTokens;
    totalTokens += r.totalTokens;
    costInput += r.costInput;
    costOutput += r.costOutput;
    costCacheRead += r.costCacheRead;
    costCacheWrite += r.costCacheWrite;
    costTotal += r.costTotal;

    let sessionToolCalls = 0;
    let sessionToolErrors = 0;
    for (const [toolName, t] of Object.entries(r.tools)) {
      sessionToolCalls += t.calls;
      const tErr = t.hardErrors + t.softErrors;
      sessionToolErrors += tErr;
      totalToolCalls += t.calls;
      totalToolHardErrors += t.hardErrors;
      totalToolSoftErrors += t.softErrors;

      const cur = toolAgg.get(toolName) ?? {
        calls: 0,
        hardErrors: 0,
        softErrors: 0,
        sampleError: undefined,
        sampleTs: 0,
      };
      cur.calls += t.calls;
      cur.hardErrors += t.hardErrors;
      cur.softErrors += t.softErrors;
      if (t.lastErrorSample && s.updatedAt >= cur.sampleTs) {
        cur.sampleError = t.lastErrorSample;
        cur.sampleTs = s.updatedAt;
      }
      toolAgg.set(toolName, cur);
    }

    for (const [mKey, m] of Object.entries(r.models)) {
      const cur = modelAgg.get(mKey) ?? {
        provider: m.provider,
        model: m.model,
        turns: 0,
        advisorCalls: 0,
        advisorTokens: 0,
        advisorCostTotal: 0,
        errorTurns: 0,
        abortedTurns: 0,
        durationMs: 0,
        durationTurns: 0,
        freshInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 0,
        costInput: 0,
        costOutput: 0,
        costCacheRead: 0,
        costCacheWrite: 0,
        costTotal: 0,
      };
      cur.turns += m.turns;
      cur.advisorCalls = (cur.advisorCalls ?? 0) + (m.advisorCalls ?? 0);
      cur.advisorTokens = (cur.advisorTokens ?? 0) + (m.advisorTokens ?? 0);
      cur.advisorCostTotal = (cur.advisorCostTotal ?? 0) + (m.advisorCostTotal ?? 0);
      cur.errorTurns += m.errorTurns;
      cur.abortedTurns += m.abortedTurns;
      cur.durationMs += m.durationMs;
      cur.durationTurns += m.durationTurns;
      cur.freshInputTokens += m.freshInputTokens;
      cur.cacheReadTokens += m.cacheReadTokens;
      cur.cacheWriteTokens += m.cacheWriteTokens;
      cur.outputTokens += m.outputTokens;
      cur.reasoningTokens += m.reasoningTokens;
      cur.totalTokens += m.totalTokens;
      cur.costInput += m.costInput;
      cur.costOutput += m.costOutput;
      cur.costCacheRead += m.costCacheRead;
      cur.costCacheWrite += m.costCacheWrite;
      cur.costTotal += m.costTotal;
      modelAgg.set(mKey, cur);
    }

    const roleKey = s.agentRole || "unknown";
    const curRole = roleAgg.get(roleKey) ?? {
      role: roleKey,
      domain: s.designDomain,
      sessions: 0,
      turns: 0,
      errorTurns: 0,
      abortedTurns: 0,
      circuitBreakerCount: 0,
      freshInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      costTotal: 0,
      advisorReviews: 0,
      advisorTotalTokens: 0,
      advisorCostTotal: 0,
      toolCalls: 0,
      toolErrors: 0,
    };
    curRole.sessions += 1;
    curRole.turns += r.assistantTurns;
    curRole.errorTurns += r.errorTurns;
    curRole.abortedTurns += r.abortedTurns;
    curRole.circuitBreakerCount += r.circuitBreakerCount;
    curRole.freshInput += r.freshInputTokens;
    curRole.cacheRead += r.cacheReadTokens;
    curRole.cacheWrite += r.cacheWriteTokens;
    curRole.totalTokens += r.totalTokens;
    curRole.costTotal += r.costTotal;
    curRole.advisorReviews += r.advisorReviews ?? 0;
    curRole.advisorTotalTokens += r.advisorTotalTokens ?? 0;
    curRole.advisorCostTotal += r.advisorCostTotal ?? 0;
    curRole.toolCalls += sessionToolCalls;
    curRole.toolErrors += sessionToolErrors;
    if (curRole.domain === "unknown" && s.designDomain !== "unknown") {
      curRole.domain = s.designDomain;
    }
    roleAgg.set(roleKey, curRole);

    for (const [day, d] of Object.entries(r.byDay)) {
      const curDay = dayAgg.get(day) ?? {
        date: day,
        turns: 0,
        errorTurns: 0,
        abortedTurns: 0,
        totalTokens: 0,
        cacheReadTokens: 0,
        costTotal: 0,
        advisorTotalTokens: 0,
        advisorCostTotal: 0,
        toolCalls: 0,
        toolErrors: 0,
      };
      curDay.turns += d.turns;
      curDay.errorTurns += d.errorTurns;
      curDay.abortedTurns += d.abortedTurns;
      curDay.totalTokens += d.totalTokens;
      curDay.cacheReadTokens += d.cacheReadTokens;
      curDay.costTotal += d.costTotal;
      curDay.advisorTotalTokens = (curDay.advisorTotalTokens ?? 0) + (d.advisorTotalTokens ?? 0);
      curDay.advisorCostTotal = (curDay.advisorCostTotal ?? 0) + (d.advisorCostTotal ?? 0);
      curDay.toolCalls += d.toolCalls;
      curDay.toolErrors += d.toolHardErrors + d.toolSoftErrors;
      dayAgg.set(day, curDay);
    }

    sessionRows.push({
      sessionKey: s.sessionKey,
      webSessionId: s.webSessionId,
      name: s.name,
      projectKey: s.projectKey,
      projectName: s.projectName,
      designDomain: s.designDomain,
      agentRole: s.agentRole,
      primaryModel: s.primaryModel,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      turns: r.assistantTurns,
      abortedTurns: r.abortedTurns,
      errorTurns: r.errorTurns,
      circuitBreakerCount: r.circuitBreakerCount,
      advisorReviews: r.advisorReviews ?? 0,
      advisorTotalTokens: r.advisorTotalTokens ?? 0,
      advisorCostTotal: r.advisorCostTotal ?? 0,
      durationMs: r.durationMs,
      totalTokens: r.totalTokens,
      cacheHitRate: computeCacheHitRate(
        r.freshInputTokens,
        r.cacheReadTokens,
        r.cacheWriteTokens,
      ),
      costTotal: r.costTotal,
      toolCalls: sessionToolCalls,
      toolErrors: sessionToolErrors,
      toolSuccessRate: computeRate(sessionToolCalls - sessionToolErrors, sessionToolCalls),
    });
  }

  const totalToolErrors = totalToolHardErrors + totalToolSoftErrors;
  const healthyTurns = Math.max(0, assistantTurns - errorTurns - abortedTurns);

  const summary: AuditSummaryMetrics = {
    projectCount: projectKeysInScope.size,
    sessionCount: scoped.length,
    assistantTurns,
    toolUseTurns,
    abortedTurns,
    errorTurns,
    turnSuccessRate: computeRate(healthyTurns, assistantTurns),
    circuitBreakerCount,
    compactionCount,
    advisorReviews,
    advisorAdviceCount,
    advisorFreshInputTokens,
    advisorInputTokens,
    advisorCacheReadTokens,
    advisorCacheWriteTokens,
    advisorOutputTokens,
    advisorReasoningTokens,
    advisorTotalTokens,
    advisorCostTotal,
    advisorCacheHitRate: computeCacheHitRate(
      advisorFreshInputTokens,
      advisorCacheReadTokens,
      advisorCacheWriteTokens,
    ),
    totalDurationMs,
    avgTurnMs: durationTurns > 0 ? Math.round(totalDurationMs / durationTurns) : null,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    cacheHitRate: computeCacheHitRate(freshInputTokens, cacheReadTokens, cacheWriteTokens),
    costInput,
    costOutput,
    costCacheRead,
    costCacheWrite,
    costTotal,
    toolCalls: totalToolCalls,
    toolHardErrors: totalToolHardErrors,
    toolSoftErrors: totalToolSoftErrors,
    toolSuccessRate: computeRate(totalToolCalls - totalToolErrors, totalToolCalls),
    toolHardSuccessRate: computeRate(totalToolCalls - totalToolHardErrors, totalToolCalls),
  };

  const byTool: AuditToolRow[] = [...toolAgg.entries()]
    .map(([toolName, t]) => {
      const totalErr = t.hardErrors + t.softErrors;
      return {
        toolName,
        calls: t.calls,
        successCount: Math.max(0, t.calls - totalErr),
        hardErrors: t.hardErrors,
        softErrors: t.softErrors,
        totalErrors: totalErr,
        successRate: computeRate(t.calls - totalErr, t.calls),
        shareOfCalls: totalToolCalls > 0 ? t.calls / totalToolCalls : 0,
        ...(t.sampleError ? { sampleError: t.sampleError } : {}),
      };
    })
    .sort((a, b) => b.calls - a.calls || b.totalErrors - a.totalErrors);

  const byModel: AuditModelRow[] = [...modelAgg.entries()]
    .map(([key, m]) => ({
      key,
      provider: m.provider,
      model: m.model,
      turns: m.turns,
      advisorCalls: m.advisorCalls ?? 0,
      advisorTokens: m.advisorTokens ?? 0,
      advisorCostTotal: m.advisorCostTotal ?? 0,
      errorTurns: m.errorTurns,
      abortedTurns: m.abortedTurns,
      avgTurnMs: m.durationTurns > 0 ? Math.round(m.durationMs / m.durationTurns) : null,
      freshInputTokens: m.freshInputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
      outputTokens: m.outputTokens,
      reasoningTokens: m.reasoningTokens,
      totalTokens: m.totalTokens,
      cacheHitRate: computeCacheHitRate(
        m.freshInputTokens,
        m.cacheReadTokens,
        m.cacheWriteTokens,
      ),
      costTotal: m.costTotal,
      shareOfTokens: totalTokens > 0 ? m.totalTokens / totalTokens : 0,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || (b.turns + (b.advisorCalls ?? 0)) - (a.turns + (a.advisorCalls ?? 0)));

  const byRole: AuditRoleRow[] = [...roleAgg.values()]
    .map((r) => ({
      role: r.role,
      domain: r.domain,
      sessions: r.sessions,
      turns: r.turns,
      errorTurns: r.errorTurns,
      abortedTurns: r.abortedTurns,
      circuitBreakerCount: r.circuitBreakerCount,
      totalTokens: r.totalTokens,
      cacheHitRate: computeCacheHitRate(r.freshInput, r.cacheRead, r.cacheWrite),
      costTotal: r.costTotal,
      advisorReviews: r.advisorReviews,
      advisorTotalTokens: r.advisorTotalTokens,
      advisorCostTotal: r.advisorCostTotal,
      toolCalls: r.toolCalls,
      toolErrors: r.toolErrors,
      toolSuccessRate: computeRate(r.toolCalls - r.toolErrors, r.toolCalls),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.sessions - a.sessions);

  const cutoffDateStr =
    cutoff !== null
      ? (() => {
          const d = new Date(cutoff);
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
        })()
      : null;

  const dailyTrend = [...dayAgg.values()]
    .filter((pt) => pt.date !== "unknown" && (!cutoffDateStr || pt.date >= cutoffDateStr))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-30);

  sessionRows.sort((a, b) => b.updatedAt - a.updatedAt || b.totalTokens - a.totalTokens);

  return {
    generatedAt: nowMs,
    scanMs: opts.scanMs ?? 0,
    cacheHits: opts.cacheHits ?? 0,
    cacheMisses: opts.cacheMisses ?? 0,
    totalFilesScanned: opts.totalFilesScanned ?? allSessions.length,
    filters: {
      projectKey,
      range,
      domain,
    },
    projects,
    summary,
    dailyTrend,
    byTool,
    byModel,
    byRole,
    sessions: sessionRows.slice(0, 100),
  };
}

function fmtPct(rate: number | null): string {
  return rate === null ? "—" : `${(rate * 100).toFixed(1)}%`;
}

function fmtTok(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtUsd(n: number): string {
  if (n === 0) return "$0.00";
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

/** Generate a concise Markdown project audit report suitable for copy-paste into issues / reviews. */
export function buildAuditMarkdownReport(data: ProjectAuditResponse, isZh: boolean): string {
  const s = data.summary;
  const activeProject = data.filters.projectKey
    ? data.projects.find((p) => p.projectKey === data.filters.projectKey)?.projectName ??
      data.filters.projectKey
    : isZh
      ? `全部项目（${s.projectCount} 个）`
      : `All Projects (${s.projectCount})`;

  const lines: string[] = [];
  if (isZh) {
    lines.push(`# EDA-Pi 项目审计报告`);
    lines.push(`- **审计范围**: ${activeProject} · 时间窗: \`${data.filters.range}\` · 工程域: \`${data.filters.domain}\``);
    lines.push(`- **生成时间**: ${new Date(data.generatedAt).toLocaleString("zh-CN", { hour12: false })}`);
    lines.push("");
    lines.push("## 核心指标");
    lines.push(`| 指标 | 数值 |`);
    lines.push(`| --- | --- |`);
    lines.push(`| 会话数 / 推理轮次 | ${s.sessionCount} 会话 / ${s.assistantTurns} 轮 |`);
    lines.push(`| 工具总调用 / 综合成功率 | ${s.toolCalls} 次 / **${fmtPct(s.toolSuccessRate)}**（硬错 ${s.toolHardErrors} · 软失败 ${s.toolSoftErrors}） |`);
    lines.push(`| Token 总消耗 / 缓存命中率 | **${fmtTok(s.totalTokens)}**（新输入 ${fmtTok(s.freshInputTokens)} · 缓存读 ${fmtTok(s.cacheReadTokens)} · 输出 ${fmtTok(s.outputTokens)} · 命中率 ${fmtPct(s.cacheHitRate)}） |`);
    if ((s.advisorReviews ?? 0) > 0 || (s.advisorTotalTokens ?? 0) > 0) {
      lines.push(
        `| 顾问模型用量 (Advisor) | ${s.advisorReviews ?? 0} 次 · **${fmtTok(s.advisorTotalTokens ?? 0)}**（新输入 ${fmtTok(s.advisorFreshInputTokens ?? 0)} · 缓存读 ${fmtTok(s.advisorCacheReadTokens ?? 0)} · 输出 ${fmtTok(s.advisorOutputTokens ?? 0)} · 命中率 ${fmtPct(s.advisorCacheHitRate ?? null)}${(s.advisorCostTotal ?? 0) > 0 ? ` · 费用 ${fmtUsd(s.advisorCostTotal ?? 0)}` : ""}） |`,
      );
    }
    lines.push(`| API 等效估算费用 | **${fmtUsd(s.costTotal)}** |`);
    lines.push(`| 异常轮次 / 32k 熔断 | 中断 ${s.abortedTurns} · 报错 ${s.errorTurns} · 32k 熔断 ${s.circuitBreakerCount} |`);
    lines.push("");
    if (data.byTool.length > 0) {
      lines.push("## 工具成功率 Top 15（按失败数 / 调用量）");
      lines.push(`| 工具 | 调用 | 成功 | 硬报错 | 软失败 | 成功率 |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      const topTools = [...data.byTool]
        .sort((a, b) => b.totalErrors - a.totalErrors || b.calls - a.calls)
        .slice(0, 15);
      for (const t of topTools) {
        lines.push(`| \`${t.toolName}\` | ${t.calls} | ${t.successCount} | ${t.hardErrors} | ${t.softErrors} | ${fmtPct(t.successRate)} |`);
      }
      lines.push("");
    }
    if (data.byModel.length > 0) {
      lines.push("## 模型消耗分布");
      lines.push(`| 模型 | 轮次 | 总 Token | 缓存命中 | 估算费用 | 报错/中断 |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      for (const m of data.byModel.slice(0, 10)) {
        const advCalls = m.advisorCalls ?? 0;
        const modelLabel =
          advCalls > 0 && m.turns === 0
            ? `\`${m.key}\` [顾问]`
            : advCalls > 0
              ? `\`${m.key}\` [含顾问]`
              : `\`${m.key}\``;
        const turnsLabel =
          advCalls > 0 && m.turns === 0
            ? `${advCalls} (顾问)`
            : advCalls > 0
              ? `${m.turns}+${advCalls}`
              : `${m.turns}`;
        lines.push(`| ${modelLabel} | ${turnsLabel} | ${fmtTok(m.totalTokens)} | ${fmtPct(m.cacheHitRate)} | ${fmtUsd(m.costTotal)} | ${m.errorTurns}/${m.abortedTurns} |`);
      }
      lines.push("");
    }
  } else {
    lines.push(`# EDA-Pi Project Audit Report`);
    lines.push(`- **Scope**: ${activeProject} · Range: \`${data.filters.range}\` · Domain: \`${data.filters.domain}\``);
    lines.push(`- **Generated**: ${new Date(data.generatedAt).toISOString()}`);
    lines.push("");
    lines.push("## Summary");
    lines.push(`| Metric | Value |`);
    lines.push(`| --- | --- |`);
    lines.push(`| Sessions / Turns | ${s.sessionCount} sessions / ${s.assistantTurns} turns |`);
    lines.push(`| Tool Calls / Success Rate | ${s.toolCalls} calls / **${fmtPct(s.toolSuccessRate)}** (hard ${s.toolHardErrors}, soft ${s.toolSoftErrors}) |`);
    lines.push(`| Total Tokens / Cache Hit | **${fmtTok(s.totalTokens)}** (fresh ${fmtTok(s.freshInputTokens)}, cache read ${fmtTok(s.cacheReadTokens)}, out ${fmtTok(s.outputTokens)}, hit ${fmtPct(s.cacheHitRate)}) |`);
    if ((s.advisorReviews ?? 0) > 0 || (s.advisorTotalTokens ?? 0) > 0) {
      lines.push(
        `| Advisor Model Usage | ${s.advisorReviews ?? 0} calls · **${fmtTok(s.advisorTotalTokens ?? 0)}** (fresh ${fmtTok(s.advisorFreshInputTokens ?? 0)}, cache read ${fmtTok(s.advisorCacheReadTokens ?? 0)}, out ${fmtTok(s.advisorOutputTokens ?? 0)}, hit ${fmtPct(s.advisorCacheHitRate ?? null)}${(s.advisorCostTotal ?? 0) > 0 ? `, cost ${fmtUsd(s.advisorCostTotal ?? 0)}` : ""}) |`,
      );
    }
    lines.push(`| API-Equivalent Cost | **${fmtUsd(s.costTotal)}** |`);
    lines.push(`| Aborted / Error / 32k Breakers | ${s.abortedTurns} / ${s.errorTurns} / ${s.circuitBreakerCount} |`);
    lines.push("");
    if (data.byTool.length > 0) {
      lines.push("## Tool Reliability (Top 15)");
      lines.push(`| Tool | Calls | OK | Hard Err | Soft Err | Success Rate |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      const topTools = [...data.byTool]
        .sort((a, b) => b.totalErrors - a.totalErrors || b.calls - a.calls)
        .slice(0, 15);
      for (const t of topTools) {
        lines.push(`| \`${t.toolName}\` | ${t.calls} | ${t.successCount} | ${t.hardErrors} | ${t.softErrors} | ${fmtPct(t.successRate)} |`);
      }
      lines.push("");
    }
    if (data.byModel.length > 0) {
      lines.push("## Model Breakdown");
      lines.push(`| Model | Turns | Total Tokens | Cache Hit | Cost | Err/Abort |`);
      lines.push(`| --- | ---: | ---: | ---: | ---: | ---: |`);
      for (const m of data.byModel.slice(0, 10)) {
        const advCalls = m.advisorCalls ?? 0;
        const modelLabel =
          advCalls > 0 && m.turns === 0
            ? `\`${m.key}\` [Advisor]`
            : advCalls > 0
              ? `\`${m.key}\` [+Advisor]`
              : `\`${m.key}\``;
        const turnsLabel =
          advCalls > 0 && m.turns === 0
            ? `${advCalls} (adv)`
            : advCalls > 0
              ? `${m.turns}+${advCalls}`
              : `${m.turns}`;
        lines.push(`| ${modelLabel} | ${turnsLabel} | ${fmtTok(m.totalTokens)} | ${fmtPct(m.cacheHitRate)} | ${fmtUsd(m.costTotal)} | ${m.errorTurns}/${m.abortedTurns} |`);
      }
      lines.push("");
    }
  }
  return lines.join("\n");
}
