import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeCacheHitRate, computeRate, type AuditDomain } from "../types";
import { parseSessionJsonlText, resolveAuditPiHome } from "../scanner";
import { renderAuditReportHtml } from "../reportHtml";
import { buildZip, type ZipInputEntry } from "../zip";
import { sha256Hex, verifyOpsLedgerText } from "./crypto";
import {
  normPathKey,
  readGitMetadata,
  readPinionVersion,
  readRedactedRoleAndCotSettings,
  resolveProjectNameFromCwd,
  resolvePromptHashes,
  safeSlug,
} from "./discovery";
import { extractVerdictFromToolOrLedger, processPiJsonlForBundle } from "./transcript";
import { buildCanvasReplayV2, CANVAS_SNAPSHOT_SCHEMA } from "./canvasReplayV2";
import { collectWorkspaceFiles } from "./workspace";
import {
  AUDIT_BUNDLE_SCHEMA,
  REPLAY_PLAN_SCHEMA,
  REPRO_CASE_SCHEMA,
  type AuditBundleManifest,
  type AuditBundleSessionNode,
  type AuditExportFormat,
  type AuditReplayPlan,
  type AuditReplayStep,
  type AuditReproCase,
  type AuditTimelineEvent,
  type BuiltAuditExport,
  type ExtractedMediaItem,
  type OpsLedgerEntry,
  type OpsLedgerVerification,
  type PinionDb,
  type ResolvedSessionSource,
} from "./types";

// ============================================================================
// 7. Markdown Summary & Final Bundle Assembly
// ============================================================================

export function renderAuditSummaryMarkdown(
  manifest: AuditBundleManifest,
  sessions: AuditBundleSessionNode[],
  replayPlan: AuditReplayPlan,
): string {
  const s = manifest.summary;
  const fmtPct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
  const fmtUsd = (v: number) => (v === 0 ? "$0.00" : v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`);
  const lv = manifest.ledger_verification;
  const lines: string[] = [
    `# EDA-Pi 审计与复现报告 · ${manifest.project.name}`,
    "",
    `- **Bundle ID**: \`${manifest.bundle_id}\``,
    `- **导出范围**: \`${manifest.scope}\` · 工程域: \`${manifest.project.domain}\``,
    `- **导出时间**: ${manifest.exported_at}`,
    ...(manifest.environment.git_commit
      ? [`- **代码版本**: \`${manifest.environment.git_commit.slice(0, 12)}\`${manifest.environment.git_dirty ? " (dirty)" : ""} (${manifest.environment.git_branch ?? "HEAD"})`]
      : []),
    `- **实板操作哈希链**: ${
      !lv.present
        ? "未发现 Daemon 台账（历史会话已从 Pi 日志抽取重放步骤）"
        : lv.valid
          ? `✅ 校验通过（${lv.entry_count} 条记录，tail=\`${lv.tail_hash?.slice(0, 16)}\`）`
          : `❌ 校验异常（seq=${lv.broken_seq}: ${lv.error ?? "unknown"}）`
    }`,
    "",
    "## 核心指标",
    "| 指标 | 数值 |",
    "| --- | --- |",
    `| 会话数 / 推理轮次 | ${manifest.sessions_count} / ${s.assistantTurns} |`,
    `| Token 总消耗 / 缓存命中率 | ${s.totalTokens.toLocaleString("en-US")} / ${fmtPct(s.cacheHitRate)} |`,
    `| 工具总调用 / 综合成功率 | ${s.toolCalls} / ${fmtPct(s.toolSuccessRate)}（硬错 ${s.toolHardErrors} · 软败 ${s.toolSoftErrors}） |`,
    `| 异常 / 32k 熔断 / 压缩 | 报错 ${s.errorTurns} · 中断 ${s.abortedTurns} · 熔断 ${s.circuitBreakerCount} · 压缩 ${s.compactionCount} |`,
    `| 顾问巡检 (Advisor) | ${s.advisor_reviews} 次 · 顾问 Token ${s.advisorTotalTokens.toLocaleString("en-US")}（缓存读 ${s.advisorCacheReadTokens.toLocaleString("en-US")} · 输出 ${s.advisorOutputTokens.toLocaleString("en-US")}） |`,
    `| API 等效费用 | ${fmtUsd(s.costTotal)} |`,
    `| 可重放操作步骤 | ${replayPlan.steps.length} 步（来源: \`${replayPlan.source}\`） |`,
    "",
  ];

  const verdictEntries = Object.entries(manifest.verdicts).filter(([, v]) => Boolean(v));
  if (verdictEntries.length > 0) {
    lines.push("## 门禁验证结论");
    for (const [k, v] of verdictEntries) {
      lines.push(`- **${k}**: \`${v}\``);
    }
    lines.push("");
  }

  lines.push("## 多 Agent 会话树");
  lines.push("| 会话 | 角色 | 模型 | 轮次 | Token | 工具成功率 | 归档文件 |");
  lines.push("| --- | --- | --- | ---: | ---: | ---: | --- |");
  for (const node of sessions) {
    const prefix = node.depth > 0 ? `${"  ".repeat(Math.min(3, node.depth))}↳ ` : "";
    lines.push(
      `| ${prefix}${node.name} | \`${node.agentRole}\` | \`${node.primaryModel}\` | ${node.turns} | ${node.totalTokens.toLocaleString("en-US")} | ${fmtPct(node.toolSuccessRate)} (${node.toolCalls}) | \`${node.archiveFile ?? "—"}\` |`,
    );
  }
  lines.push("");
  lines.push("## 离线校验与复现命令");
  lines.push("```bash");
  lines.push("bun run audit:bundle verify <bundle.zip>");
  lines.push("bun run audit:bundle inspect <bundle.zip>");
  lines.push("bun run audit:bundle diff <baseline.zip> <candidate.zip>");
  lines.push("bun run audit:bundle replay <bundle.zip> --dry-run");
  lines.push("```");
  lines.push("");
  return lines.join("\n");
}

export function assembleAuditBundle(opts: {
  scope: "session_single" | "session_tree" | "project";
  sessions: ResolvedSessionSource[];
  db?: PinionDb | null;
  piHomeDir?: string;
  format: AuditExportFormat;
  includeArtifacts: boolean;
  includeMedia: boolean;
  includeDatasheets: boolean;
}): BuiltAuditExport {
  const piHome = opts.piHomeDir?.trim() || resolveAuditPiHome();
  const now = new Date();
  const exportedAt = now.toISOString();
  const bundleId = `aud_${now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14)}_${crypto
    .randomBytes(4)
    .toString("hex")}`;

  const primaryCwd =
    opts.sessions.find((s) => s.cwd && s.cwd !== "(unknown)")?.cwd ?? "(unknown)";
  const projectName = resolveProjectNameFromCwd(primaryCwd);
  const projectKey = normPathKey(primaryCwd);

  const mediaMap = new Map<string, ExtractedMediaItem>();
  const verdicts: AuditBundleManifest["verdicts"] = {};
  const sessionNodes: AuditBundleSessionNode[] = [];
  const allEvents: AuditTimelineEvent[] = [];
  const allFallbackSteps: AuditReplayStep[] = [];
  const initialPrompts: AuditReproCase["initial_prompts"] = [];
  const sessionZipEntries: ZipInputEntry[] = [];

  let sumTurns = 0;
  let sumFresh = 0;
  let sumCacheRead = 0;
  let sumCacheWrite = 0;
  let sumOut = 0;
  let sumTotalTokens = 0;
  let sumCost = 0;
  let sumDurationMs = 0;
  let sumToolCalls = 0;
  let sumHardErr = 0;
  let sumSoftErr = 0;
  let sumBreakers = 0;
  let sumCompactions = 0;
  let sumAborted = 0;
  let sumErrorTurns = 0;
  let sumAdvisorReviews = 0;
  let sumAdvisorInput = 0;
  let sumAdvisorCacheRead = 0;
  let sumAdvisorOutput = 0;
  let sumAdvisorTotal = 0;

  let minStartedAt = Number.POSITIVE_INFINITY;
  let maxUpdatedAt = 0;
  const sessionIdSet = new Set<string>();
  const domainsSeen = new Set<AuditDomain>();
  const rolesSeen = new Set<string>();
  const modelsSeen = new Set<string>();
  const targetPages = new Set<string>();

  for (let idx = 0; idx < opts.sessions.length; idx++) {
    const src = opts.sessions[idx]!;
    sessionIdSet.add(src.sessionId);
    if (src.piSessionId) sessionIdSet.add(src.piSessionId);
    domainsSeen.add(src.designDomain);
    rolesSeen.add(src.agentRole);
    if (src.targetPage) targetPages.add(src.targetPage);

    let archiveFile: string | null = null;
    let turns = 0;
    let abortedTurns = 0;
    let errorTurns = 0;
    let circuitBreakerCount = 0;
    let compactionCount = 0;
    let advisorReviewCount = 0;
    let advisorIn = 0;
    let advisorCacheRead = 0;
    let advisorOut = 0;
    let advisorTotal = 0;
    let durationMs = 0;
    let freshIn = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let outTok = 0;
    let totalTokens = 0;
    let costTotal = 0;
    let toolCalls = 0;
    let toolHardErrors = 0;
    let toolSoftErrors = 0;
    let primaryModel =
      src.provider && src.modelId
        ? `${src.provider}/${src.modelId}`
        : src.modelId || src.provider || "—";
    let startedAt = src.createdAt;
    let updatedAt = src.updatedAt;

    if (src.jsonlPath && fs.existsSync(/*turbopackIgnore: true*/ src.jsonlPath)) {
      try {
        const stat = fs.statSync(/*turbopackIgnore: true*/ src.jsonlPath);
        const raw = fs.readFileSync(/*turbopackIgnore: true*/ src.jsonlPath, "utf8");
        const metrics = parseSessionJsonlText(raw, {
          filePath: src.jsonlPath,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
        });
        turns = metrics.assistantTurns;
        abortedTurns = metrics.abortedTurns;
        errorTurns = metrics.errorTurns;
        circuitBreakerCount = metrics.circuitBreakerCount;
        compactionCount = metrics.compactionCount;
        advisorReviewCount = metrics.advisorReviews ?? 0;
        advisorIn = metrics.advisorInputTokens ?? 0;
        advisorCacheRead = metrics.advisorCacheReadTokens ?? 0;
        advisorOut = metrics.advisorOutputTokens ?? 0;
        advisorTotal = metrics.advisorTotalTokens ?? 0;
        durationMs = metrics.durationMs;
        freshIn = metrics.freshInputTokens;
        cacheRead = metrics.cacheReadTokens;
        cacheWrite = metrics.cacheWriteTokens;
        outTok = metrics.outputTokens;
        totalTokens = metrics.totalTokens;
        costTotal = metrics.costTotal;
        startedAt = Math.min(startedAt || metrics.startedAt, metrics.startedAt);
        updatedAt = Math.max(updatedAt || 0, metrics.updatedAt);

        for (const t of Object.values(metrics.tools)) {
          toolCalls += t.calls;
          toolHardErrors += t.hardErrors;
          toolSoftErrors += t.softErrors;
        }

        let bestMainTok = -1;
        let bestMainTurns = -1;
        let bestMainModel = "";
        for (const [mKey, m] of Object.entries(metrics.models)) {
          modelsSeen.add(mKey);
          const mainTok = Math.max(0, m.totalTokens - (m.advisorTokens ?? 0));
          if (
            m.turns > 0 &&
            (mainTok > bestMainTok || (mainTok === bestMainTok && m.turns > bestMainTurns))
          ) {
            bestMainTok = mainTok;
            bestMainTurns = m.turns;
            bestMainModel = mKey;
          }
        }
        if (bestMainModel) primaryModel = bestMainModel;

        const processed = processPiJsonlForBundle({
          rawText: raw,
          session: src,
          includeMedia: opts.includeMedia,
          mediaMap,
          verdicts,
        });
        archiveFile = `sessions/${String(idx + 1).padStart(2, "0")}-${safeSlug(src.agentRole, 20)}-${safeSlug(src.sessionId, 24)}.jsonl`;
        sessionZipEntries.push({
          path: archiveFile,
          data: processed.sanitizedJsonl,
          mtime: stat.mtimeMs,
        });
        allEvents.push(...processed.events);
        allFallbackSteps.push(...processed.fallbackReplaySteps);
        if (processed.initialPrompt) {
          initialPrompts.push(processed.initialPrompt);
        }
      } catch {
        // tolerate unreadable transcript cleanly
      }
    }

    if (primaryModel && primaryModel !== "—") modelsSeen.add(primaryModel);
    if (startedAt > 0 && startedAt < minStartedAt) minStartedAt = startedAt;
    if (updatedAt > maxUpdatedAt) maxUpdatedAt = updatedAt;

    sumTurns += turns;
    sumFresh += freshIn;
    sumCacheRead += cacheRead;
    sumCacheWrite += cacheWrite;
    sumOut += outTok;
    sumTotalTokens += totalTokens;
    sumCost += costTotal;
    sumDurationMs += durationMs;
    sumToolCalls += toolCalls;
    sumHardErr += toolHardErrors;
    sumSoftErr += toolSoftErrors;
    sumBreakers += circuitBreakerCount;
    sumCompactions += compactionCount;
    sumAborted += abortedTurns;
    sumErrorTurns += errorTurns;
    sumAdvisorReviews += advisorReviewCount;
    sumAdvisorInput += advisorIn;
    sumAdvisorCacheRead += advisorCacheRead;
    sumAdvisorOutput += advisorOut;
    sumAdvisorTotal += advisorTotal;

    sessionNodes.push({
      sessionId: src.sessionId,
      piSessionId: src.piSessionId,
      parentSessionId: src.parentSessionId,
      depth: src.depth,
      name: src.name,
      cwd: src.cwd,
      designDomain: src.designDomain,
      agentRole: src.agentRole,
      targetPage: src.targetPage,
      primaryModel,
      thinkingLevel: src.thinkingLevel,
      startedAt,
      updatedAt,
      turns,
      abortedTurns,
      errorTurns,
      circuitBreakerCount,
      compactionCount,
      advisorReviewCount,
      advisorTotalTokens: advisorTotal,
      durationMs,
      totalTokens,
      cacheHitRate: computeCacheHitRate(freshIn, cacheRead, cacheWrite),
      costTotal,
      toolCalls,
      toolHardErrors,
      toolSoftErrors,
      toolSuccessRate: computeRate(toolCalls - toolHardErrors - toolSoftErrors, toolCalls),
      archiveFile,
    });
  }

  // Read & verify daemon hash-chained ops-ledger.jsonl (if present in workspace)
  let ledgerVerification: OpsLedgerVerification = {
    present: false,
    valid: true,
    entry_count: 0,
    head_hash: null,
    tail_hash: null,
  };
  let rawLedgerText: string | null = null;
  let scopedLedgerEntries: OpsLedgerEntry[] = [];

  if (primaryCwd !== "(unknown)") {
    const ledgerPath = path.join(
      /*turbopackIgnore: true*/ primaryCwd,
      ".eda-agent",
      "history",
      "ops-ledger.jsonl",
    );
    if (fs.existsSync(/*turbopackIgnore: true*/ ledgerPath)) {
      try {
        rawLedgerText = fs.readFileSync(/*turbopackIgnore: true*/ ledgerPath, "utf8");
        const verified = verifyOpsLedgerText(rawLedgerText);
        ledgerVerification = verified.verification;

        scopedLedgerEntries =
          opts.scope === "project"
            ? verified.entries
            : verified.entries.filter((e) => {
                if (e.session_id && sessionIdSet.has(e.session_id)) return true;
                const eMs = Date.parse(e.ts);
                if (
                  !e.session_id &&
                  Number.isFinite(eMs) &&
                  minStartedAt < Number.POSITIVE_INFINITY &&
                  eMs >= minStartedAt - 10_000 &&
                  eMs <= maxUpdatedAt + 10_000
                ) {
                  return true;
                }
                return false;
              });

        for (const e of scopedLedgerEntries) {
          extractVerdictFromToolOrLedger(e.endpoint, e.response_summary, verdicts);
          const eMs = Date.parse(e.ts) || Date.now();
          allEvents.push({
            seq: 0,
            ts: e.ts,
            tsMs: eMs,
            sessionId: e.session_id,
            role: e.role || "daemon",
            kind: "daemon_op",
            method: e.method,
            endpoint: e.endpoint,
            category: e.category,
            mutating: e.mutating,
            isError: !e.ok || e.status >= 400,
            status: e.status,
            durationMs: e.duration_ms,
            argsPreview: JSON.stringify(e.request, null, 2),
            resultPreview: JSON.stringify(e.response_summary, null, 2),
            ledgerSeq: e.seq,
            ledgerEntryHash: e.entry_hash,
          });
        }
      } catch (err) {
        ledgerVerification = {
          present: true,
          valid: false,
          entry_count: 0,
          head_hash: null,
          tail_hash: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  // Sort unified timeline chronologically and assign contiguous 1-based seq
  allEvents.sort((a, b) => a.tsMs - b.tsMs);
  for (let i = 0; i < allEvents.length; i++) {
    allEvents[i]!.seq = i + 1;
  }

  // Build deterministic replay plan (prefer daemon ground-truth ledger, fall back to Pi tool calls)
  const daemonReplaySteps: AuditReplayStep[] = scopedLedgerEntries
    .filter((e) => e.mutating || e.category.endsWith("_verify"))
    .map((e) => {
      const m = e.method.toUpperCase();
      const method: AuditReplayStep["method"] =
        m === "PATCH" || m === "DELETE" || m === "GET" ? m : "POST";
      const hasOmittedBlob = JSON.stringify(e.request ?? {}).includes('"__omitted_blob":true');
      return {
        step: 0,
        source: "daemon_ledger",
        ts: e.ts,
        session_id: e.session_id,
        role: e.role || "general",
        ...(e.module_id ? { module_id: e.module_id } : {}),
        kind: e.mutating ? "mutate" : "verify_gate",
        category: e.category,
        method,
        endpoint: e.endpoint,
        body: e.request,
        expected_status: e.status,
        expected_ok: e.ok,
        expected_verdict:
          typeof e.response_summary?.verdict === "string" ? e.response_summary.verdict : null,
        ledger_seq: e.seq,
        ledger_entry_hash: e.entry_hash,
        replayable: !hasOmittedBlob,
        ...(hasOmittedBlob ? { skip_reason: "request contained omitted large binary blob" } : {}),
      };
    });

  const replaySource: AuditReplayPlan["source"] =
    daemonReplaySteps.length > 0 ? "daemon_ledger" : "pi_transcript_fallback";
  const replaySteps = (daemonReplaySteps.length > 0 ? daemonReplaySteps : allFallbackSteps).map(
    (st, i) => ({ ...st, step: i + 1 }),
  );
  const replayPlan: AuditReplayPlan = {
    schema: REPLAY_PLAN_SCHEMA,
    source: replaySource,
    project_cwd: primaryCwd,
    generated_at: exportedAt,
    steps: replaySteps,
  };

  // Resolve aggregate domain
  const hasSch = domainsSeen.has("sch");
  const hasPcb = domainsSeen.has("pcb");
  const aggDomain: AuditBundleManifest["project"]["domain"] =
    hasSch && hasPcb ? "mixed" : hasPcb ? "pcb" : hasSch ? "sch" : "unknown";

  const promptHashes = resolvePromptHashes(piHome);
  const gitMeta = readGitMetadata();
  const redactedSettings = readRedactedRoleAndCotSettings(opts.db, piHome);

  const totalToolErr = sumHardErr + sumSoftErr;
  const cacheHitRate = computeCacheHitRate(sumFresh, sumCacheRead, sumCacheWrite);
  const toolSuccessRate = computeRate(sumToolCalls - totalToolErr, sumToolCalls);

  const reproCase: AuditReproCase = {
    schema: REPRO_CASE_SCHEMA,
    case_id: `case_${safeSlug(projectName, 24)}_${bundleId.slice(-8)}`,
    project_name: projectName,
    domain: aggDomain,
    initial_prompts: initialPrompts.slice(0, 12),
    target_pages: [...targetPages].sort(),
    roles_used: [...rolesSeen].sort(),
    models_used: [...modelsSeen].sort(),
    prompt_hashes: promptHashes,
    baseline_kpis: {
      sessions: sessionNodes.length,
      turns: sumTurns,
      total_tokens: sumTotalTokens,
      cache_hit_rate: cacheHitRate,
      cost_total: sumCost,
      duration_ms: sumDurationMs,
      tool_calls: sumToolCalls,
      tool_errors: totalToolErr,
      tool_success_rate: toolSuccessRate,
      circuit_breakers: sumBreakers,
      aborted_turns: sumAborted,
      error_turns: sumErrorTurns,
      advisor_reviews: sumAdvisorReviews,
      advisor_total_tokens: sumAdvisorTotal,
    },
    baseline_verdicts: Object.fromEntries(
      Object.entries(verdicts).filter(([, v]) => typeof v === "string" && v.length > 0),
    ) as Record<string, string>,
  };

  // Collect workspace engineering files & media
  const workspaceEntries = collectWorkspaceFiles({
    cwd: primaryCwd,
    includeArtifacts: opts.includeArtifacts,
    includeMedia: opts.includeMedia,
    includeDatasheets: opts.includeDatasheets,
    mediaMap,
  });

  // Assemble manifest skeleton (files array populated once all payload files are finalized)
  const manifest: AuditBundleManifest = {
    schema: AUDIT_BUNDLE_SCHEMA,
    bundle_id: bundleId,
    exported_at: exportedAt,
    scope: opts.scope,
    project: {
      name: projectName,
      key: projectKey,
      cwd: primaryCwd,
      domain: aggDomain,
    },
    environment: {
      platform: `${process.platform}/${process.arch}`,
      node_version: process.version,
      pinion_version: readPinionVersion(),
      ...gitMeta,
      prompt_hashes: promptHashes,
      ...redactedSettings,
    },
    sessions_count: sessionNodes.length,
    timeline_events_count: allEvents.length,
    replay_steps_count: replaySteps.length,
    summary: {
      assistantTurns: sumTurns,
      freshInputTokens: sumFresh,
      cacheReadTokens: sumCacheRead,
      cacheWriteTokens: sumCacheWrite,
      outputTokens: sumOut,
      totalTokens: sumTotalTokens,
      cacheHitRate,
      costTotal: sumCost,
      durationMs: sumDurationMs,
      toolCalls: sumToolCalls,
      toolHardErrors: sumHardErr,
      toolSoftErrors: sumSoftErr,
      toolSuccessRate,
      circuitBreakerCount: sumBreakers,
      compactionCount: sumCompactions,
      abortedTurns: sumAborted,
      errorTurns: sumErrorTurns,
      advisor_reviews: sumAdvisorReviews,
      advisorInputTokens: sumAdvisorInput,
      advisorCacheReadTokens: sumAdvisorCacheRead,
      advisorOutputTokens: sumAdvisorOutput,
      advisorTotalTokens: sumAdvisorTotal,
    },
    verdicts,
    ledger_verification: ledgerVerification,
    files: [],
  };

  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const slug = safeSlug(projectName || opts.sessions[0]?.name || "session", 32);

  // Standalone JSON export (fast, lightweight)
  if (opts.format === "json") {
    const jsonPayload = {
      manifest,
      sessions: sessionNodes,
      replay_plan: replayPlan,
      repro_case: reproCase,
      timeline: allEvents,
    };
    return {
      format: "json",
      fileName: `eda-audit-${slug}-${stamp}.json`,
      contentType: "application/json; charset=utf-8",
      body: Buffer.from(JSON.stringify(jsonPayload, null, 2), "utf8"),
      manifest,
      replayPlan,
      reproCase,
    };
  }

  // Build media preview descriptors (for standalone HTML embed inline data URIs up to 24 small renders)
  const mediaList = [...mediaMap.values()];
  const mediaPreviewsForHtml = mediaList.slice(0, 48).map((m, i) => ({
    path: m.path,
    label: m.label,
    bytes: m.bytes,
    sha256: m.sha256,
    ...(opts.format === "html" && i < 24 && m.bytes <= 1_200_000
      ? { dataUri: `data:${m.mimeType};base64,${m.data.toString("base64")}` }
      : {}),
  }));

  const htmlString = renderAuditReportHtml({
    manifest,
    sessions: sessionNodes,
    timeline: allEvents,
    replayPlan,
    reproCase,
    mediaPreviews: mediaPreviewsForHtml,
  });

  if (opts.format === "html") {
    return {
      format: "html",
      fileName: `eda-audit-report-${slug}-${stamp}.html`,
      contentType: "text/html; charset=utf-8",
      body: Buffer.from(htmlString, "utf8"),
      manifest,
      replayPlan,
      reproCase,
    };
  }

  // Load optional pre-captured cross-version canvas snapshot (`eda-canvas-snapshot/v1`)
  type CanvasSnapshotLike = {
    schema: string;
    easyeda_version?: string | null;
    meta?: Record<string, unknown>;
    native_ops: Array<Record<string, unknown>>;
  };
  let canvasSnapshotRaw: string | null = null;
  let canvasSnapshotObj: CanvasSnapshotLike | null = null;
  if (primaryCwd && primaryCwd !== "(unknown)") {
    const snapPath = path.join(/*turbopackIgnore: true*/ primaryCwd, ".eda-agent", "replay", "canvas-snapshot.json");
    if (fs.existsSync(/*turbopackIgnore: true*/ snapPath)) {
      try {
        const text = fs.readFileSync(/*turbopackIgnore: true*/ snapPath, "utf8");
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed && parsed.schema === CANVAS_SNAPSHOT_SCHEMA && Array.isArray(parsed.native_ops)) {
          canvasSnapshotRaw = text;
          canvasSnapshotObj = parsed as unknown as CanvasSnapshotLike;
        }
      } catch {
        // Ignore unreadable or malformed optional snapshot
      }
    }
  }

  const canvasReplayV2 = buildCanvasReplayV2({
    manifest,
    replaySteps,
    ledgerEntries: scopedLedgerEntries,
    timeline: allEvents,
    sessionEntries: sessionZipEntries,
    workspaceEntries,
    canvasSnapshot: canvasSnapshotObj,
  });

  // Build full tamper-evident `.zip` Audit & Repro Bundle
  const payloadEntries: ZipInputEntry[] = [
    { path: "audit-report.html", data: htmlString, mtime: now },
    {
      path: "summary.md",
      data: renderAuditSummaryMarkdown(manifest, sessionNodes, replayPlan),
      mtime: now,
    },
    {
      path: "timeline.jsonl",
      data: allEvents.map((e) => JSON.stringify(e)).join("\n") + (allEvents.length ? "\n" : ""),
      mtime: now,
    },
    {
      path: "operations/replay-plan.json",
      data: JSON.stringify(replayPlan, null, 2),
      mtime: now,
    },
    {
      path: "operations/canvas-replay.json",
      data: JSON.stringify(canvasReplayV2, null, 2),
      mtime: now,
    },
    {
      path: "repro/repro-case.json",
      data: JSON.stringify(reproCase, null, 2),
      mtime: now,
    },
    {
      path: "sessions/tree.json",
      data: JSON.stringify(sessionNodes, null, 2),
      mtime: now,
    },
    ...sessionZipEntries,
    ...workspaceEntries,
  ];

  if (canvasSnapshotRaw !== null) {
    payloadEntries.push({
      path: "operations/canvas-snapshot.json",
      data: canvasSnapshotRaw,
      mtime: now,
    });
  }

  if (rawLedgerText !== null) {
    payloadEntries.push({
      path: "operations/ops-ledger.jsonl",
      data: rawLedgerText,
      mtime: now,
    });
  }

  for (const m of mediaList) {
    payloadEntries.push({
      path: m.path,
      data: m.data,
      mtime: now,
      store: true,
    });
  }

  // Deduplicate paths deterministically & sort
  const byPath = new Map<string, ZipInputEntry>();
  for (const ent of payloadEntries) {
    if (!byPath.has(ent.path)) byPath.set(ent.path, ent);
  }
  const sortedEntries = [...byPath.values()].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  // Hash every payload file for manifest.files + SHA256SUMS.txt
  const checksumLines: string[] = [];
  manifest.files = sortedEntries.map((ent) => {
    const buf =
      typeof ent.data === "string"
        ? Buffer.from(ent.data, "utf8")
        : Buffer.isBuffer(ent.data)
          ? ent.data
          : Buffer.from(ent.data);
    const hash = sha256Hex(buf);
    checksumLines.push(`${hash}  ${ent.path}`);
    return { path: ent.path, bytes: buf.length, sha256: hash };
  });

  const manifestStr = JSON.stringify(manifest, null, 2);
  const manifestBuf = Buffer.from(manifestStr, "utf8");
  checksumLines.unshift(`${sha256Hex(manifestBuf)}  manifest.json`);

  const finalEntries: ZipInputEntry[] = [
    { path: "manifest.json", data: manifestBuf, mtime: now },
    { path: "SHA256SUMS.txt", data: `${checksumLines.join("\n")}\n`, mtime: now },
    ...sortedEntries,
  ];

  const zipBuf = buildZip(finalEntries);
  return {
    format: "zip",
    fileName: `eda-audit-bundle-${slug}-${stamp}.zip`,
    contentType: "application/zip",
    body: zipBuf,
    manifest,
    replayPlan,
    reproCase,
  };
}
