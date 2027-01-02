/**
 * Server-side Pi session `.jsonl` scanner & incremental mtime/size cache for
 * Project Audit analytics.
 *
 * Scans both Pinion's SQLite `sessions` table and Pi's ground-truth
 * `<piHome>/sessions/**\/*.jsonl` transcripts, strips multi-MB base64 image
 * payloads before JSON.parse, caches per-file summaries on disk + memory, and
 * aggregates project / tool / model / role / session audit metrics.
 */

import fs from "node:fs";
import path from "node:path";
import type { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";

type PinionDb = Awaited<ReturnType<typeof getDb>>;
import {
  aggregateAuditSessions,
  type AuditDaySlice,
  type AuditDomain,
  type AuditDomainFilter,
  type AuditModelSlice,
  type AuditSessionRecord,
  type AuditTimeRange,
  type AuditToolSlice,
  type EnrichedAuditSession,
  type ProjectAuditResponse,
} from "./types";

export const AUDIT_STATS_CACHE_FILENAME = "audit-stats-cache.json";
const AUDIT_CACHE_VERSION = 2;
const LONG_LINE_STRIP_THRESHOLD = 32_768;
const BASE64_DATA_RE = /"data"\s*:\s*"[^"]{512,}"/g;
const HEX_HASH_RE = /^[0-9a-f]{32,64}$/i;
const SESSION_UUID_IN_NAME_RE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

interface AuditDiskCacheFile {
  version: number;
  updatedAt: number;
  entries: Record<string, AuditSessionRecord>;
}

interface SqliteSessionMeta {
  id: string;
  name: string;
  cwd: string;
  parentSessionId: string | null;
  designDomain: string | null;
  agentRole: string | null;
  provider: string | null;
  modelId: string | null;
  piSessionId: string | null;
  piSessionFile: string | null;
  createdAt: number;
  updatedAt: number;
  lastTurnMs: number | null;
}

declare global {
  var __pinionAuditMemCache: Map<string, AuditSessionRecord> | undefined;
  var __pinionAuditDiskLoadedDir: string | undefined;
}

function getMemCache(): Map<string, AuditSessionRecord> {
  if (!globalThis.__pinionAuditMemCache) {
    globalThis.__pinionAuditMemCache = new Map<string, AuditSessionRecord>();
  }
  return globalThis.__pinionAuditMemCache;
}

export function resolveAuditPiHome(): string {
  const configured =
    process.env.PI_CODING_AGENT_DIR?.trim() || process.env.EDA_PI_HOME?.trim();
  if (configured) return configured;
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), "..", "..", "release", "agent", "pi-home");
}

function normPathKey(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function toFiniteNumber(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

function parseTimestampMs(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  if (typeof v === "string" && v.trim()) {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function localDayKey(tsMs: number): string {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "unknown";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function cleanErrorSnippet(text: string, max = 140): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

function extractFirstTextBlock(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const txt = (block as { text?: unknown }).text;
      if (typeof txt === "string" && txt.trim()) return txt;
    }
  }
  return "";
}

function extractErrorSampleFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{") && trimmed.length <= 24_576) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const msg =
        (typeof obj.error === "string" && obj.error) ||
        (typeof obj.message === "string" && obj.message) ||
        (typeof obj.reason === "string" && obj.reason) ||
        (typeof obj.detail === "string" && obj.detail);
      if (msg) return cleanErrorSnippet(msg);
    } catch {
      // fall through to plain snippet
    }
  }
  return cleanErrorSnippet(trimmed);
}

/**
 * Detects top-level `{"ok": false, ...}` semantic failures inside tool results
 * that returned `isError: false`.
 */
function detectSoftToolFailure(text: string): { failed: boolean; sample?: string } {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{")) return { failed: false };
  // Fast check before attempting JSON parse: top-level JSON objects with `"ok":false`
  if (trimmed.length <= 24_576) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && parsed.ok === false) {
        const msg =
          (typeof parsed.error === "string" && parsed.error) ||
          (typeof parsed.message === "string" && parsed.message) ||
          (typeof parsed.reason === "string" && parsed.reason) ||
          (typeof parsed.status === "string" && parsed.status) ||
          "ok: false";
        return { failed: true, sample: cleanErrorSnippet(msg) };
      }
      return { failed: false };
    } catch {
      // fall through to head probe
    }
  }
  const head = trimmed.slice(0, 260);
  if (/^\{\s*"ok"\s*:\s*false\b/.test(head)) {
    const errMatch = /"(?:error|message|reason)"\s*:\s*"([^"]{1,180})"/.exec(trimmed.slice(0, 1024));
    return { failed: true, sample: cleanErrorSnippet(errMatch?.[1] ?? "ok: false") };
  }
  return { failed: false };
}

function emptyDaySlice(): AuditDaySlice {
  return {
    turns: 0,
    errorTurns: 0,
    abortedTurns: 0,
    freshInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costTotal: 0,
    advisorTotalTokens: 0,
    advisorCostTotal: 0,
    toolCalls: 0,
    toolHardErrors: 0,
    toolSoftErrors: 0,
  };
}

function isAdvisorErrorOutcome(outcome: string): boolean {
  return (
    outcome === "provider_error" ||
    outcome === "timed_out" ||
    outcome === "context_overflow" ||
    outcome === "model_unavailable"
  );
}

function isAdvisorAbortedOutcome(outcome: string): boolean {
  return outcome === "cancelled" || outcome === "steered";
}

function extractUsageNumbers(usage: Record<string, unknown> | undefined): {
  uFresh: number;
  uCacheRead: number;
  uCacheWrite: number;
  uOutput: number;
  uReasoning: number;
  uTotal: number;
  cInput: number;
  cOutput: number;
  cCacheRead: number;
  cCacheWrite: number;
  cTotal: number;
} {
  const costObj =
    usage?.cost && typeof usage.cost === "object"
      ? (usage.cost as Record<string, unknown>)
      : undefined;
  const uFresh = Math.max(0, toFiniteNumber(usage?.input));
  const uCacheRead = Math.max(0, toFiniteNumber(usage?.cacheRead));
  const uCacheWrite = Math.max(0, toFiniteNumber(usage?.cacheWrite));
  const uOutput = Math.max(0, toFiniteNumber(usage?.output));
  const uReasoning = Math.max(0, toFiniteNumber(usage?.reasoning));
  const uTotal = Math.max(
    0,
    toFiniteNumber(usage?.totalTokens) || uFresh + uCacheRead + uCacheWrite + uOutput,
  );
  const cInput = Math.max(0, toFiniteNumber(costObj?.input));
  const cOutput = Math.max(0, toFiniteNumber(costObj?.output));
  const cCacheRead = Math.max(0, toFiniteNumber(costObj?.cacheRead));
  const cCacheWrite = Math.max(0, toFiniteNumber(costObj?.cacheWrite));
  const cTotal = Math.max(
    0,
    toFiniteNumber(costObj?.total) || cInput + cOutput + cCacheRead + cCacheWrite,
  );
  return {
    uFresh,
    uCacheRead,
    uCacheWrite,
    uOutput,
    uReasoning,
    uTotal,
    cInput,
    cOutput,
    cCacheRead,
    cCacheWrite,
    cTotal,
  };
}

/**
 * Parse one Pi `.jsonl` transcript into a compact `AuditSessionRecord`.
 * Strips multi-KB base64 image fields before `JSON.parse` so 10 MB render logs
 * parse in a few milliseconds.
 */
export function parseSessionJsonlText(
  rawText: string,
  meta: { filePath: string; mtimeMs: number; size: number },
): AuditSessionRecord {
  let piSessionId: string | null = null;
  let sessionNameFromLog: string | null = null;
  let cwdFromLog: string | null = null;
  let startedAt = 0;
  let updatedAt = 0;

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
  let durationMs = 0;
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

  let lastAssistantProvider = "";
  let lastAssistantModel = "";

  const models: Record<string, AuditModelSlice> = {};
  const tools: Record<string, AuditToolSlice> = {};
  const byDay: Record<string, AuditDaySlice> = {};

  interface PendingAdvisorUsage {
    tsMs: number;
    modelKey: string;
    totalInput: number;
    cacheRead: number;
    output: number;
    totalTokens: number;
    hasActivity: boolean;
    outcomeFromNote: string;
  }
  const pendingAdvisorUsages: PendingAdvisorUsage[] = [];

  const ensureModelSlice = (
    rawProvider: string,
    rawModel: string,
  ): { key: string; slice: AuditModelSlice } => {
    const provider = rawProvider.trim();
    const model = rawModel.trim();
    const key = provider && model ? `${provider}/${model}` : model || provider || "unknown";
    let slice = models[key];
    if (!slice) {
      slice = {
        provider: provider || "unknown",
        model: model || key,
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
      models[key] = slice;
    }
    return { key, slice };
  };

  const applyUsageToBuckets = (opts: {
    modelSlice: AuditModelSlice;
    dayKey: string;
    u: ReturnType<typeof extractUsageNumbers>;
    isAdvisor?: boolean;
  }): void => {
    const { modelSlice, dayKey, u, isAdvisor } = opts;
    freshInputTokens += u.uFresh;
    cacheReadTokens += u.uCacheRead;
    cacheWriteTokens += u.uCacheWrite;
    outputTokens += u.uOutput;
    reasoningTokens += u.uReasoning;
    totalTokens += u.uTotal;
    costInput += u.cInput;
    costOutput += u.cOutput;
    costCacheRead += u.cCacheRead;
    costCacheWrite += u.cCacheWrite;
    costTotal += u.cTotal;

    modelSlice.freshInputTokens += u.uFresh;
    modelSlice.cacheReadTokens += u.uCacheRead;
    modelSlice.cacheWriteTokens += u.uCacheWrite;
    modelSlice.outputTokens += u.uOutput;
    modelSlice.reasoningTokens += u.uReasoning;
    modelSlice.totalTokens += u.uTotal;
    modelSlice.costInput += u.cInput;
    modelSlice.costOutput += u.cOutput;
    modelSlice.costCacheRead += u.cCacheRead;
    modelSlice.costCacheWrite += u.cCacheWrite;
    modelSlice.costTotal += u.cTotal;
    if (isAdvisor) {
      modelSlice.advisorTokens = (modelSlice.advisorTokens ?? 0) + u.uTotal;
      modelSlice.advisorCostTotal = (modelSlice.advisorCostTotal ?? 0) + u.cTotal;
    }

    const dSlice = (byDay[dayKey] ??= emptyDaySlice());
    dSlice.freshInputTokens += u.uFresh;
    dSlice.cacheReadTokens += u.uCacheRead;
    dSlice.cacheWriteTokens += u.uCacheWrite;
    dSlice.outputTokens += u.uOutput;
    dSlice.reasoningTokens += u.uReasoning;
    dSlice.totalTokens += u.uTotal;
    dSlice.costTotal += u.cTotal;
    if (isAdvisor) {
      dSlice.advisorTotalTokens = (dSlice.advisorTotalTokens ?? 0) + u.uTotal;
      dSlice.advisorCostTotal = (dSlice.advisorCostTotal ?? 0) + u.cTotal;
    }
  };

  /**
   * Pairs an `eda.advisor.review` custom_message (or `eda_advisor` toolResult)
   * with any immediately preceding `type: "usage", kind: "advisor"` entry so
   * tokens & cost are never double-counted while still falling back to `details`
   * for legacy or synthetic transcripts without `type: "usage"` entries.
   */
  const recordAdvisorReview = (details: unknown, reviewTsMs: number) => {
    advisorReviews += 1;
    if (!details || typeof details !== "object" || Array.isArray(details)) return;
    const d = details as Record<string, unknown>;
    const outcome = typeof d.outcome === "string" ? d.outcome.trim() : "";
    if (outcome === "advice" || outcome === "truncated") {
      advisorAdviceCount += 1;
    }
    const providerId = typeof d.providerId === "string" ? d.providerId.trim() : "";
    const modelId = typeof d.modelId === "string" ? d.modelId.trim() : "";
    const detailModelKey =
      providerId && modelId ? `${providerId}/${modelId}` : modelId || providerId || "";
    const reviewDur = toFiniteNumber(d.durationMs);

    const inTok = Math.max(0, toFiniteNumber(d.inputTokens));
    const cacheTok = Math.max(0, toFiniteNumber(d.cacheReadTokens));
    const outTok = Math.max(0, toFiniteNumber(d.outputTokens));
    // `details.inputTokens` from advisor/engine.ts is total input (already including cacheReadTokens).
    const totalInput = Math.max(inTok, cacheTok);
    const totalTok = totalInput + outTok;

    // Look for an unmatched preceding `type: "usage", kind: "advisor"` entry from the same consultation.
    let matchedIdx = -1;
    for (let i = pendingAdvisorUsages.length - 1; i >= 0; i -= 1) {
      const cand = pendingAdvisorUsages[i]!;
      const dt = Math.abs(reviewTsMs - cand.tsMs);
      if (dt > 120_000) continue;
      const modelOk = !detailModelKey || cand.modelKey === detailModelKey;
      const tokensOk =
        (cand.totalInput === totalInput && cand.output === outTok) ||
        (cand.totalTokens === totalTok && cand.cacheRead === cacheTok);
      if (modelOk && tokensOk) {
        matchedIdx = i;
        break;
      }
    }

    if (matchedIdx >= 0) {
      const matched = pendingAdvisorUsages.splice(matchedIdx, 1)[0]!;
      const mSlice = models[matched.modelKey];
      if (mSlice && reviewDur > 0 && reviewDur < 3_600_000) {
        mSlice.durationMs += reviewDur;
        mSlice.durationTurns += 1;
      }
      return;
    }

    // Fallback path: transcript has `eda.advisor.review` without a paired `type: "usage"` line.
    const freshTok = Math.max(0, totalInput - cacheTok);
    advisorFreshInputTokens += freshTok;
    advisorInputTokens += totalInput;
    advisorCacheReadTokens += cacheTok;
    advisorOutputTokens += outTok;
    advisorTotalTokens += totalTok;

    if (totalTok > 0 || detailModelKey) {
      const { slice: mSlice } = ensureModelSlice(providerId, modelId);
      mSlice.advisorCalls = (mSlice.advisorCalls ?? 0) + 1;
      if (isAdvisorErrorOutcome(outcome)) mSlice.errorTurns += 1;
      else if (isAdvisorAbortedOutcome(outcome)) mSlice.abortedTurns += 1;
      if (reviewDur > 0 && reviewDur < 3_600_000) {
        mSlice.durationMs += reviewDur;
        mSlice.durationTurns += 1;
      }
      if (totalTok > 0) {
        applyUsageToBuckets({
          modelSlice: mSlice,
          dayKey: localDayKey(reviewTsMs || meta.mtimeMs),
          u: {
            uFresh: freshTok,
            uCacheRead: cacheTok,
            uCacheWrite: 0,
            uOutput: outTok,
            uReasoning: 0,
            uTotal: totalTok,
            cInput: 0,
            cOutput: 0,
            cCacheRead: 0,
            cCacheWrite: 0,
            cTotal: 0,
          },
          isAdvisor: true,
        });
      }
    }
  };

  let pos = 0;
  const len = rawText.length;
  while (pos < len) {
    let nl = rawText.indexOf("\n", pos);
    if (nl === -1) nl = len;
    const rawLine = rawText.slice(pos, nl).trim();
    pos = nl + 1;
    if (!rawLine || rawLine[0] !== "{") continue;

    const cleanLine =
      rawLine.length > LONG_LINE_STRIP_THRESHOLD && rawLine.includes('"data"')
        ? rawLine.replace(BASE64_DATA_RE, '"data":""')
        : rawLine;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(cleanLine) as Record<string, unknown>;
    } catch {
      continue;
    }

    const entryType = typeof obj.type === "string" ? obj.type : "";
    const entryTs = parseTimestampMs(obj.timestamp);
    if (entryTs > 0) {
      if (startedAt === 0 || entryTs < startedAt) startedAt = entryTs;
      if (entryTs > updatedAt) updatedAt = entryTs;
    }

    if (entryType === "session") {
      if (typeof obj.id === "string" && obj.id.trim()) piSessionId = obj.id.trim();
      if (typeof obj.cwd === "string" && obj.cwd.trim()) cwdFromLog = obj.cwd.trim();
      continue;
    }

    if (entryType === "session_info") {
      if (typeof obj.name === "string" && obj.name.trim()) {
        sessionNameFromLog = obj.name.trim();
      }
      continue;
    }

    if (entryType === "compaction" || entryType === "branch_summary") {
      if (entryType === "compaction") compactionCount += 1;
      if (obj.usage && typeof obj.usage === "object") {
        const u = extractUsageNumbers(obj.usage as Record<string, unknown>);
        if (u.uTotal > 0 || u.cTotal > 0) {
          const { slice: mSlice } = ensureModelSlice(lastAssistantProvider, lastAssistantModel);
          applyUsageToBuckets({
            modelSlice: mSlice,
            dayKey: localDayKey(entryTs || meta.mtimeMs),
            u,
          });
        }
      }
      continue;
    }

    if (entryType === "usage") {
      const usageTs = entryTs || meta.mtimeMs;
      const dayKey = localDayKey(usageTs);
      const kind = typeof obj.kind === "string" ? obj.kind.trim().toLowerCase() : "";
      const provider = typeof obj.provider === "string" ? obj.provider.trim() : "";
      const model = typeof obj.model === "string" ? obj.model.trim() : "";
      const note = typeof obj.note === "string" ? obj.note.trim() : "";
      const u = extractUsageNumbers(
        obj.usage && typeof obj.usage === "object"
          ? (obj.usage as Record<string, unknown>)
          : undefined,
      );
      const isAdvisor = kind === "advisor";
      const hasActivity = u.uTotal > 0 || u.cTotal > 0;

      if (hasActivity || (isAdvisor && (provider || model))) {
        const { key: modelKey, slice: mSlice } = ensureModelSlice(provider, model);
        if (hasActivity) {
          applyUsageToBuckets({
            modelSlice: mSlice,
            dayKey,
            u,
            isAdvisor,
          });
        }

        if (isAdvisor) {
          const totalInput = u.uFresh + u.uCacheRead + u.uCacheWrite;
          advisorFreshInputTokens += u.uFresh;
          advisorInputTokens += totalInput;
          advisorCacheReadTokens += u.uCacheRead;
          advisorCacheWriteTokens += u.uCacheWrite;
          advisorOutputTokens += u.uOutput;
          advisorReasoningTokens += u.uReasoning;
          advisorTotalTokens += u.uTotal;
          advisorCostTotal += u.cTotal;

          const outcomeFromNote = note.includes(":")
            ? note.slice(note.lastIndexOf(":") + 1).trim()
            : "";
          mSlice.advisorCalls = (mSlice.advisorCalls ?? 0) + 1;
          if (isAdvisorErrorOutcome(outcomeFromNote)) mSlice.errorTurns += 1;
          else if (isAdvisorAbortedOutcome(outcomeFromNote)) mSlice.abortedTurns += 1;

          pendingAdvisorUsages.push({
            tsMs: usageTs,
            modelKey,
            totalInput,
            cacheRead: u.uCacheRead,
            output: u.uOutput,
            totalTokens: u.uTotal,
            hasActivity,
            outcomeFromNote,
          });
        }
      }
      continue;
    }

    if (entryType === "custom" || entryType === "custom_message") {
      if (obj.customType === "eda.cot.circuit_breaker") {
        circuitBreakerCount += 1;
      } else if (obj.customType === "eda.advisor.review") {
        recordAdvisorReview(obj.details, entryTs || meta.mtimeMs);
      }
      continue;
    }

    if (entryType !== "message") continue;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") continue;

    const msgTs = parseTimestampMs(msg.timestamp) || entryTs || meta.mtimeMs;
    if (msgTs > 0) {
      if (startedAt === 0 || msgTs < startedAt) startedAt = msgTs;
      if (msgTs > updatedAt) updatedAt = msgTs;
    }
    const dayKey = localDayKey(msgTs);

    const role = typeof msg.role === "string" ? msg.role : "";

    if (role === "custom") {
      if (msg.customType === "eda.cot.circuit_breaker") {
        circuitBreakerCount += 1;
      } else if (msg.customType === "eda.advisor.review") {
        recordAdvisorReview(msg.details, msgTs);
      }
      continue;
    }

    if (role === "assistant") {
      assistantTurns += 1;
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : "";
      if (stopReason === "toolUse") toolUseTurns += 1;
      else if (stopReason === "aborted") abortedTurns += 1;
      else if (stopReason === "error") errorTurns += 1;

      const turnDur = toFiniteNumber(msg.durationMs);
      if (turnDur > 0 && turnDur < 3_600_000) {
        durationMs += turnDur;
        durationTurns += 1;
      }

      const provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      const model = typeof msg.model === "string" ? msg.model.trim() : "";
      if (provider) lastAssistantProvider = provider;
      if (model) lastAssistantModel = model;

      const u = extractUsageNumbers(
        msg.usage && typeof msg.usage === "object"
          ? (msg.usage as Record<string, unknown>)
          : undefined,
      );

      const { slice: mSlice } = ensureModelSlice(provider, model);
      mSlice.turns += 1;
      if (stopReason === "error") mSlice.errorTurns += 1;
      if (stopReason === "aborted") mSlice.abortedTurns += 1;
      if (turnDur > 0 && turnDur < 3_600_000) {
        mSlice.durationMs += turnDur;
        mSlice.durationTurns += 1;
      }
      applyUsageToBuckets({ modelSlice: mSlice, dayKey, u });

      const dSlice = (byDay[dayKey] ??= emptyDaySlice());
      dSlice.turns += 1;
      if (stopReason === "error") dSlice.errorTurns += 1;
      if (stopReason === "aborted") dSlice.abortedTurns += 1;
      continue;
    }

    if (role === "toolResult") {
      const toolName =
        typeof msg.toolName === "string" && msg.toolName.trim()
          ? msg.toolName.trim()
          : "unknown";
      const tSlice = (tools[toolName] ??= { calls: 0, hardErrors: 0, softErrors: 0 });
      tSlice.calls += 1;

      const dSlice = (byDay[dayKey] ??= emptyDaySlice());
      dSlice.toolCalls += 1;

      const isHardErr = msg.isError === true;
      if (isHardErr) {
        tSlice.hardErrors += 1;
        dSlice.toolHardErrors += 1;
        const txt = extractFirstTextBlock(msg.content);
        const sample = extractErrorSampleFromText(txt);
        if (sample) tSlice.lastErrorSample = sample;
      } else {
        const txt = extractFirstTextBlock(msg.content);
        const soft = detectSoftToolFailure(txt);
        if (soft.failed) {
          tSlice.softErrors += 1;
          dSlice.toolSoftErrors += 1;
          if (soft.sample) tSlice.lastErrorSample = soft.sample;
        }
      }

      if (toolName === "eda_advisor" && msg.details && typeof msg.details === "object") {
        recordAdvisorReview(msg.details, msgTs);
      }
    }
  }

  // Count unmatched non-zero `type: "usage", kind: "advisor"` entries (e.g. tool-mode calls
  // without persisted details, or steered/timed-out calls that spent tokens before aborting).
  for (const unmatched of pendingAdvisorUsages) {
    if (!unmatched.hasActivity) continue;
    advisorReviews += 1;
    if (unmatched.outcomeFromNote === "advice" || unmatched.outcomeFromNote === "truncated") {
      advisorAdviceCount += 1;
    }
  }

  if (!piSessionId) {
    const m = SESSION_UUID_IN_NAME_RE.exec(meta.filePath);
    if (m?.[1]) piSessionId = m[1];
  }

  return {
    filePath: meta.filePath,
    mtimeMs: meta.mtimeMs,
    size: meta.size,
    piSessionId,
    sessionNameFromLog,
    cwdFromLog,
    startedAt: startedAt || meta.mtimeMs,
    updatedAt: updatedAt || meta.mtimeMs,
    assistantTurns,
    toolUseTurns,
    abortedTurns,
    errorTurns,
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
    durationMs,
    durationTurns,
    freshInputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    totalTokens,
    costInput,
    costOutput,
    costCacheRead,
    costCacheWrite,
    costTotal,
    models,
    tools,
    byDay,
  };
}

function loadDiskCacheIntoMemory(piHome: string): void {
  const mem = getMemCache();
  if (globalThis.__pinionAuditDiskLoadedDir === piHome && mem.size > 0) return;
  globalThis.__pinionAuditDiskLoadedDir = piHome;
  const cachePath = path.join(/*turbopackIgnore: true*/ piHome, AUDIT_STATS_CACHE_FILENAME);
  try {
    if (!fs.existsSync(/*turbopackIgnore: true*/ cachePath)) return;
    const raw = JSON.parse(
      fs.readFileSync(/*turbopackIgnore: true*/ cachePath, "utf8"),
    ) as Partial<AuditDiskCacheFile>;
    if (raw?.version !== AUDIT_CACHE_VERSION || !raw.entries || typeof raw.entries !== "object") {
      return;
    }
    for (const [k, rec] of Object.entries(raw.entries)) {
      if (rec && typeof rec === "object" && typeof rec.filePath === "string") {
        mem.set(k, rec);
      }
    }
  } catch {
    // Ignore corrupt cache; will rebuild cleanly
  }
}

function persistDiskCache(piHome: string, validKeys: Set<string>): void {
  const mem = getMemCache();
  const entries: Record<string, AuditSessionRecord> = {};
  for (const [k, v] of mem.entries()) {
    if (validKeys.has(k)) entries[k] = v;
  }
  const cachePath = path.join(/*turbopackIgnore: true*/ piHome, AUDIT_STATS_CACHE_FILENAME);
  const payload: AuditDiskCacheFile = {
    version: AUDIT_CACHE_VERSION,
    updatedAt: Date.now(),
    entries,
  };
  try {
    fs.mkdirSync(/*turbopackIgnore: true*/ piHome, { recursive: true });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(/*turbopackIgnore: true*/ tmp, JSON.stringify(payload), "utf8");
    try {
      fs.renameSync(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ cachePath);
    } catch {
      fs.writeFileSync(/*turbopackIgnore: true*/ cachePath, JSON.stringify(payload), "utf8");
      try {
        fs.unlinkSync(/*turbopackIgnore: true*/ tmp);
      } catch {
        // ignore cleanup failure
      }
    }
  } catch {
    // Non-fatal on read-only environments
  }
}

function collectJsonlFilesUnder(sessionsRoot: string): string[] {
  const found: string[] = [];
  if (!fs.existsSync(/*turbopackIgnore: true*/ sessionsRoot)) return found;
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(/*turbopackIgnore: true*/ dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(/*turbopackIgnore: true*/ dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        found.push(full);
      }
    }
  }
  return found;
}

function inferRoleAndDomain(
  name: string,
  record: AuditSessionRecord,
  dbRole: string | null,
  dbDomain: string | null,
): { agentRole: string; designDomain: AuditDomain } {
  const normDbRole = (dbRole ?? "").trim().toLowerCase();
  const normDbDomain = (dbDomain ?? "").trim().toLowerCase();

  let designDomain: AuditDomain =
    normDbDomain === "sch" || normDbDomain === "pcb" ? normDbDomain : "unknown";
  let agentRole = normDbRole || "";

  if (!agentRole) {
    if (/^\[PCB编排\]/i.test(name)) {
      agentRole = "pcb_floorplan";
      designDomain = "pcb";
    } else if (/^\[PCB终审\]/i.test(name)) {
      agentRole = "pcb_review";
      designDomain = "pcb";
    } else if (/^\[(?:PCB丝印|丝印美工|PCB美工)\]/i.test(name)) {
      agentRole = "pcb_silkscreen";
      designDomain = "pcb";
    } else if (/^\[(?:PCB局部|PCB布局|局部布局)\]/i.test(name)) {
      agentRole = "pcb_layout";
      designDomain = "pcb";
    } else if (/^\[脚本\]/.test(name)) {
      agentRole = "script";
      designDomain = "sch";
    } else if (/^\[建库\]/.test(name)) {
      agentRole = "library";
      designDomain = "sch";
    } else if (/^\[选型\]/.test(name)) {
      agentRole = "selection";
      designDomain = "sch";
    } else if (/^\[(?:审计|终审)\]/.test(name)) {
      agentRole = "audit";
      designDomain = "sch";
    } else if (/^编排-/.test(name)) {
      agentRole = "orchestrator";
      designDomain = "sch";
    }
  }

  if (designDomain === "unknown") {
    if (agentRole.startsWith("pcb_")) {
      designDomain = "pcb";
    } else if (
      agentRole === "orchestrator" ||
      agentRole === "selection" ||
      agentRole === "library" ||
      agentRole === "script" ||
      agentRole === "audit"
    ) {
      designDomain = "sch";
    } else {
      let pcbTools = 0;
      let schTools = 0;
      for (const [toolName, slice] of Object.entries(record.tools)) {
        if (toolName.startsWith("eda_pcb_")) pcbTools += slice.calls;
        else if (
          toolName.startsWith("eda_sch_") ||
          toolName.startsWith("eda_lib_") ||
          toolName === "eda_drc_check" ||
          toolName === "eda_render_schematic" ||
          toolName === "search_parts"
        ) {
          schTools += slice.calls;
        }
      }
      if (pcbTools > schTools && pcbTools > 0) designDomain = "pcb";
      else if (schTools > 0) designDomain = "sch";
    }
  }

  if (!agentRole) {
    if (designDomain === "pcb") {
      if (record.tools.eda_pcb_patch || record.tools.eda_pcb_full_audit) agentRole = "pcb_review";
      else if (record.tools.eda_pcb_block_build && !record.tools.eda_pcb_block_pack) agentRole = "pcb_layout";
      else agentRole = "pcb_floorplan";
    } else if (designDomain === "sch") {
      if (record.tools.eda_sch_place || record.tools.eda_sch_connect) agentRole = "script";
      else if (record.tools.eda_sch_audit) agentRole = "audit";
      else if (record.tools.search_parts || record.tools.fetch_datasheet) agentRole = "selection";
      else agentRole = "orchestrator";
    } else {
      agentRole = "general";
    }
  }

  return { agentRole, designDomain };
}

function readEdaProjectNameFromDir(cwd: string, cache: Map<string, string | null>): string | null {
  const key = normPathKey(cwd);
  if (cache.has(key)) return cache.get(key) ?? null;
  let resolved: string | null = null;
  try {
    const metaPath = path.join(/*turbopackIgnore: true*/ cwd, ".eda-project.json");
    if (fs.existsSync(/*turbopackIgnore: true*/ metaPath)) {
      const parsed = JSON.parse(
        fs.readFileSync(/*turbopackIgnore: true*/ metaPath, "utf8"),
      ) as { name?: unknown };
      if (typeof parsed?.name === "string" && parsed.name.trim()) {
        resolved = parsed.name.trim();
      }
    }
  } catch {
    // ignore missing or malformed metadata
  }
  cache.set(key, resolved);
  return resolved;
}

function pickPrimaryModel(record: AuditSessionRecord, fallbackProvider: string | null, fallbackModel: string | null): string {
  let bestMainKey = "";
  let bestMainTokens = -1;
  let bestMainTurns = -1;
  let bestAnyKey = "";
  let bestAnyTokens = -1;
  for (const [key, m] of Object.entries(record.models)) {
    const mainTokens = Math.max(0, m.totalTokens - (m.advisorTokens ?? 0));
    if (
      m.turns > 0 &&
      (mainTokens > bestMainTokens || (mainTokens === bestMainTokens && m.turns > bestMainTurns))
    ) {
      bestMainKey = key;
      bestMainTokens = mainTokens;
      bestMainTurns = m.turns;
    }
    if (m.totalTokens > bestAnyTokens) {
      bestAnyKey = key;
      bestAnyTokens = m.totalTokens;
    }
  }
  if (bestMainKey) return bestMainKey;
  if (fallbackProvider && fallbackModel) return `${fallbackProvider}/${fallbackModel}`;
  if (fallbackModel || fallbackProvider) return fallbackModel || fallbackProvider || "—";
  return bestAnyKey || "—";
}

export interface ScanProjectAuditOptions {
  db?: PinionDb | null;
  piHomeDir?: string;
  projectKey?: string;
  range?: AuditTimeRange;
  domain?: AuditDomainFilter;
  forceRescan?: boolean;
  nowMs?: number;
}

export function scanProjectAudit(opts: ScanProjectAuditOptions = {}): ProjectAuditResponse {
  const t0 = Date.now();
  const nowMs = opts.nowMs ?? t0;
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();

  loadDiskCacheIntoMemory(piHome);
  const mem = getMemCache();

  // 1. Read Pinion SQLite session metadata (when DB is available)
  const dbRows: SqliteSessionMeta[] = [];
  if (opts.db) {
    try {
      const rows = opts.db.select().from(sessionsTable).all();
      for (const r of rows) {
        dbRows.push({
          id: r.id,
          name: r.name,
          cwd: r.cwd,
          parentSessionId: r.parentSessionId ?? null,
          designDomain: r.designDomain ?? null,
          agentRole: r.agentRole ?? null,
          provider: r.provider ?? null,
          modelId: r.modelId ?? null,
          piSessionId: r.piSessionId ?? null,
          piSessionFile: r.piSessionFile ?? null,
          createdAt: r.createdAt,
          updatedAt: r.updatedAt,
          lastTurnMs: r.lastTurnMs ?? null,
        });
      }
    } catch {
      // Allow JSONL-only scan if DB query fails
    }
  }

  const dbByFile = new Map<string, SqliteSessionMeta>();
  const dbByPiId = new Map<string, SqliteSessionMeta>();
  for (const row of dbRows) {
    if (row.piSessionFile) dbByFile.set(normPathKey(row.piSessionFile), row);
    if (row.piSessionId) dbByPiId.set(row.piSessionId, row);
  }

  // 2. Discover all Pi JSONL transcript files (pi-home/sessions + any SQLite-referenced paths)
  const sessionsRoot = path.join(/*turbopackIgnore: true*/ piHome, "sessions");
  const fileSet = new Map<string, string>();
  for (const fp of collectJsonlFilesUnder(sessionsRoot)) {
    fileSet.set(normPathKey(fp), fp);
  }
  for (const row of dbRows) {
    if (row.piSessionFile) {
      const key = normPathKey(row.piSessionFile);
      if (!fileSet.has(key) && fs.existsSync(/*turbopackIgnore: true*/ row.piSessionFile)) {
        fileSet.set(key, row.piSessionFile);
      }
    }
  }

  // 3. Parse only new/modified JSONL files (hit mtime+size cache for unchanged files)
  let cacheHits = 0;
  let cacheMisses = 0;
  let dirtyCache = false;
  const parsedRecords: AuditSessionRecord[] = [];
  const validKeys = new Set<string>();

  for (const [normKey, filePath] of fileSet.entries()) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(/*turbopackIgnore: true*/ filePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size === 0) continue;
    validKeys.add(normKey);

    const cached = !opts.forceRescan ? mem.get(normKey) : undefined;
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      cacheHits += 1;
      parsedRecords.push(cached);
      continue;
    }

    cacheMisses += 1;
    try {
      const raw = fs.readFileSync(/*turbopackIgnore: true*/ filePath, "utf8");
      const rec = parseSessionJsonlText(raw, {
        filePath,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
      mem.set(normKey, rec);
      parsedRecords.push(rec);
      dirtyCache = true;
    } catch {
      // Skip unreadable file
    }
  }

  if (dirtyCache || opts.forceRescan) {
    persistDiskCache(piHome, validKeys);
  }

  // 4. Resolve human-readable project names per cwd
  const projectNameByDirCache = new Map<string, string | null>();
  const orchestratorTitleByCwd = new Map<string, string>();
  for (const row of dbRows) {
    const k = normPathKey(row.cwd);
    if (!orchestratorTitleByCwd.has(k) && /^编排-(.+)$/.test(row.name)) {
      const candidate = row.name.replace(/^编排-/, "").trim();
      if (candidate && !HEX_HASH_RE.test(candidate)) {
        orchestratorTitleByCwd.set(k, candidate);
      }
    }
  }

  // 5. Build enriched sessions
  const enriched: EnrichedAuditSession[] = [];
  for (const rec of parsedRecords) {
    // Skip empty stub sessions with zero turns, zero tool calls, and zero token usage
    if (
      rec.assistantTurns === 0 &&
      Object.keys(rec.tools).length === 0 &&
      rec.totalTokens === 0 &&
      (rec.advisorReviews ?? 0) === 0
    ) {
      continue;
    }

    const fileKey = normPathKey(rec.filePath);
    const dbMeta =
      dbByFile.get(fileKey) ?? (rec.piSessionId ? dbByPiId.get(rec.piSessionId) : undefined);

    const cwd = (dbMeta?.cwd || rec.cwdFromLog || "").trim() || "(unknown)";
    const projectKey = normPathKey(cwd);
    const baseName = path.basename(/*turbopackIgnore: true*/ cwd) || cwd;
    const fromEdaJson = cwd !== "(unknown)" ? readEdaProjectNameFromDir(cwd, projectNameByDirCache) : null;
    const projectName =
      fromEdaJson ||
      orchestratorTitleByCwd.get(projectKey) ||
      (HEX_HASH_RE.test(baseName) ? `工程-${baseName.slice(0, 8)}` : baseName);

    const rawName =
      dbMeta?.name ||
      rec.sessionNameFromLog ||
      path.basename(/*turbopackIgnore: true*/ rec.filePath, ".jsonl");
    const { agentRole, designDomain } = inferRoleAndDomain(
      rawName,
      rec,
      dbMeta?.agentRole ?? null,
      dbMeta?.designDomain ?? null,
    );

    enriched.push({
      sessionKey: dbMeta?.id || rec.piSessionId || fileKey,
      webSessionId: dbMeta?.id ?? null,
      piSessionId: rec.piSessionId ?? dbMeta?.piSessionId ?? null,
      name: rawName,
      cwd,
      projectKey,
      projectName,
      designDomain,
      agentRole,
      parentSessionId: dbMeta?.parentSessionId ?? null,
      primaryModel: pickPrimaryModel(rec, dbMeta?.provider ?? null, dbMeta?.modelId ?? null),
      startedAt: dbMeta?.createdAt ? Math.min(dbMeta.createdAt, rec.startedAt) : rec.startedAt,
      updatedAt: Math.max(dbMeta?.updatedAt ?? 0, rec.updatedAt),
      record: rec,
    });
  }

  return aggregateAuditSessions(enriched, {
    projectKey: opts.projectKey,
    range: opts.range ?? "all",
    domain: opts.domain ?? "all",
    nowMs,
    scanMs: Date.now() - t0,
    cacheHits,
    cacheMisses,
    totalFilesScanned: fileSet.size,
  });
}
