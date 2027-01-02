"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  BarChart3,
  Check,
  CheckCircle2,
  Coins,
  Copy,
  Download,
  FileText,
  FolderKanban,
  Layers,
  RefreshCw,
  Search,
  ShieldAlert,
  Wrench,
} from "lucide-react";
import {
  projectAuditExportUrl,
  sessionAuditExportUrl,
  type AuditExportFormat,
} from "@/lib/audit/export-urls";
import {
  buildAuditMarkdownReport,
  type AuditDomain,
  type AuditDomainFilter,
  type AuditTimeRange,
  type ProjectAuditResponse,
} from "@/lib/audit/types";
import { pinion } from "@/lib/client/pinion";
import { toolLabelZh } from "@/lib/tool-labels";
import { cn, formatCost, formatDuration, formatTokens, timeAgo } from "@/lib/utils";
import { SelectDropdown } from "./SelectDropdown";

type AuditSubTab = "overview" | "tools" | "models" | "sessions";
type TrendMetric = "tokens" | "tools" | "cost";
type ToolSort = "errors" | "rate_asc" | "calls";
type SessionSort = "recent" | "tokens" | "errors";

const ROLE_LABELS: Record<string, { zh: string; en: string; cls: string }> = {
  orchestrator: {
    zh: "SCH 编排",
    en: "SCH Orch",
    cls: "bg-accent/15 text-accent border-accent/30",
  },
  selection: {
    zh: "选型",
    en: "Selection",
    cls: "bg-warning/15 text-warning border-warning/30",
  },
  library: {
    zh: "S2.5 建库",
    en: "Library",
    cls: "bg-info/15 text-info border-info/30",
  },
  script: {
    zh: "SCH 脚本",
    en: "SCH Script",
    cls: "bg-success/15 text-success border-success/30",
  },
  audit: {
    zh: "SCH 终审",
    en: "SCH Audit",
    cls: "bg-info/15 text-info border-info/30",
  },
  pcb_floorplan: {
    zh: "PCB 编排",
    en: "PCB Orch",
    cls: "bg-accent/15 text-accent border-accent/30",
  },
  pcb_layout: {
    zh: "PCB 局部",
    en: "PCB Layout",
    cls: "bg-success/15 text-success border-success/30",
  },
  pcb_review: {
    zh: "PCB 终审",
    en: "PCB Review",
    cls: "bg-warning/15 text-warning border-warning/30",
  },
  pcb_silkscreen: {
    zh: "PCB 丝印",
    en: "PCB Silkscreen",
    cls: "bg-info/15 text-info border-info/30",
  },
  pcb_handoff: {
    zh: "PCB 交接",
    en: "PCB Handoff",
    cls: "bg-info/15 text-info border-info/30",
  },
  general: {
    zh: "通用",
    en: "General",
    cls: "bg-raised text-fg-muted border-line-strong",
  },
};

function formatPct(rate: number | null | undefined): string {
  if (rate == null || !Number.isFinite(rate)) return "—";
  return `${(rate * 100).toFixed(1)}%`;
}

function exactInt(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "—";
  return Math.round(n).toLocaleString("en-US");
}

function rateToneClass(rate: number | null): string {
  if (rate === null) return "text-fg-muted";
  if (rate >= 0.95) return "text-success";
  if (rate >= 0.85) return "text-warning";
  return "text-danger";
}

function rateBarClass(rate: number | null): string {
  if (rate === null) return "bg-fg-faint/40";
  if (rate >= 0.95) return "bg-success";
  if (rate >= 0.85) return "bg-warning";
  return "bg-danger";
}

function roleBadgeInfo(role: string, isZh: boolean): { label: string; cls: string } {
  const norm = role.trim().toLowerCase();
  const meta = ROLE_LABELS[norm];
  if (meta) return { label: isZh ? meta.zh : meta.en, cls: meta.cls };
  return {
    label: role || (isZh ? "未知" : "Unknown"),
    cls: "bg-raised text-fg-muted border-line-strong",
  };
}

function DomainPill({ domain }: { domain: AuditDomain }) {
  if (domain === "pcb") {
    return (
      <span className="rounded border border-success/30 bg-success/10 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-success">
        PCB
      </span>
    );
  }
  if (domain === "sch") {
    return (
      <span className="rounded border border-info/30 bg-info/10 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-info">
        SCH
      </span>
    );
  }
  return (
    <span className="rounded border border-line-strong bg-raised px-1.5 py-0.5 font-mono text-[9.5px] text-fg-faint">
      GEN
    </span>
  );
}

export function ProjectAuditSection({
  isZh,
  onFeedback,
}: {
  isZh: boolean;
  onFeedback: (msg: string) => void;
}) {
  const [projectKey, setProjectKey] = useState("");
  const [range, setRange] = useState<AuditTimeRange>("all");
  const [domain, setDomain] = useState<AuditDomainFilter>("all");
  const [subTab, setSubTab] = useState<AuditSubTab>("overview");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("tokens");
  const [toolSort, setToolSort] = useState<ToolSort>("errors");
  const [toolOnlyErrors, setToolOnlyErrors] = useState(false);
  const [toolQuery, setToolQuery] = useState("");
  const [sessionSort, setSessionSort] = useState<SessionSort>("recent");
  const [sessionQuery, setSessionQuery] = useState("");

  const [data, setData] = useState<ProjectAuditResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const reqSeqRef = useRef(0);

  const fetchReport = useCallback(
    async (opts?: { refresh?: boolean }) => {
      const seq = ++reqSeqRef.current;
      try {
        const res = await pinion.settings.projectAudit({
          project: projectKey || undefined,
          range,
          domain,
          refresh: opts?.refresh,
        });
        if (seq !== reqSeqRef.current) return;
        setData(res);
        setError(null);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [projectKey, range, domain],
  );

  const load = useCallback(
    async (opts?: { refresh?: boolean }) => {
      setLoading(true);
      setError(null);
      await fetchReport(opts);
    },
    [fetchReport],
  );

  useEffect(() => {
    let active = true;
    const seq = ++reqSeqRef.current;
    void (async () => {
      try {
        const res = await pinion.settings.projectAudit({
          project: projectKey || undefined,
          range,
          domain,
        });
        if (!active || seq !== reqSeqRef.current) return;
        setData(res);
        setError(null);
      } catch (err) {
        if (!active || seq !== reqSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active && seq === reqSeqRef.current) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [projectKey, range, domain]);

  const projectOptions = useMemo(() => {
    const list = data?.projects ?? [];
    const totalSessions = list.reduce((sum, p) => sum + p.sessions, 0);
    return [
      {
        value: "",
        label: isZh
          ? `全部项目（${list.length} 个 · ${totalSessions} 会话）`
          : `All Projects (${list.length} · ${totalSessions} sessions)`,
      },
      ...list.map((p) => ({
        value: p.projectKey,
        label: `${p.projectName} · ${p.sessions}${isZh ? " 会话" : " sess"} · ${formatTokens(p.totalTokens)}`,
      })),
    ];
  }, [data?.projects, isZh]);

  const filteredTools = useMemo(() => {
    const q = toolQuery.trim().toLowerCase();
    const rows = (data?.byTool ?? []).filter((row) => {
      if (toolOnlyErrors && row.totalErrors === 0) return false;
      if (!q) return true;
      const zh = toolLabelZh(row.toolName)?.toLowerCase() ?? "";
      return (
        row.toolName.toLowerCase().includes(q) ||
        zh.includes(q) ||
        (row.sampleError?.toLowerCase().includes(q) ?? false)
      );
    });
    const sorted = [...rows];
    if (toolSort === "errors") {
      sorted.sort((a, b) => b.totalErrors - a.totalErrors || b.calls - a.calls);
    } else if (toolSort === "rate_asc") {
      sorted.sort(
        (a, b) =>
          (a.successRate ?? 1) - (b.successRate ?? 1) ||
          b.totalErrors - a.totalErrors ||
          b.calls - a.calls,
      );
    } else {
      sorted.sort((a, b) => b.calls - a.calls || b.totalErrors - a.totalErrors);
    }
    return sorted;
  }, [data?.byTool, toolOnlyErrors, toolQuery, toolSort]);

  const topRiskTools = useMemo(() => {
    return [...(data?.byTool ?? [])]
      .filter((t) => t.totalErrors > 0)
      .sort((a, b) => b.totalErrors - a.totalErrors || (a.successRate ?? 1) - (b.successRate ?? 1))
      .slice(0, 5);
  }, [data?.byTool]);

  const filteredSessions = useMemo(() => {
    const q = sessionQuery.trim().toLowerCase();
    const rows = (data?.sessions ?? []).filter((s) => {
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.projectName.toLowerCase().includes(q) ||
        s.primaryModel.toLowerCase().includes(q) ||
        s.agentRole.toLowerCase().includes(q)
      );
    });
    const sorted = [...rows];
    if (sessionSort === "tokens") {
      sorted.sort((a, b) => b.totalTokens - a.totalTokens || b.updatedAt - a.updatedAt);
    } else if (sessionSort === "errors") {
      sorted.sort(
        (a, b) =>
          b.toolErrors + b.errorTurns + b.abortedTurns -
            (a.toolErrors + a.errorTurns + a.abortedTurns) ||
          b.updatedAt - a.updatedAt,
      );
    } else {
      sorted.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return sorted;
  }, [data?.sessions, sessionQuery, sessionSort]);

  const handleCopyMarkdown = async () => {
    if (!data) return;
    const md = buildAuditMarkdownReport(data, isZh);
    try {
      await navigator.clipboard.writeText(md);
      setCopied(true);
      onFeedback(isZh ? "已复制 Markdown 项目审计报告" : "Copied Markdown audit report");
      setTimeout(() => setCopied(false), 1800);
    } catch {
      onFeedback(isZh ? "剪贴板写入失败，请改用导出 JSON" : "Clipboard copy failed");
    }
  };

  const handleExportJson = () => {
    if (!data) return;
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date(data.generatedAt).toISOString().slice(0, 10);
    a.href = url;
    a.download = `eda-pi-audit-${data.filters.range}-${stamp}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    onFeedback(isZh ? "已导出项目审计 JSON" : "Exported audit JSON");
  };

  const handleExportProjectBundle = (format: AuditExportFormat) => {
    if (!data) return;
    const url = projectAuditExportUrl({
      project: projectKey || undefined,
      range,
      domain,
      format,
      includeArtifacts: true,
      includeMedia: true,
    });
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    onFeedback(
      format === "zip"
        ? isZh
          ? "正在下载项目级审计复现包 (.zip)…"
          : "Downloading project audit bundle (.zip)..."
        : isZh
          ? "正在下载离线项目审计报告 (.html)…"
          : "Downloading offline audit report (.html)...",
    );
  };

  const handleExportSessionBundle = (sessionIdOrKey: string, format: AuditExportFormat) => {
    const url = sessionAuditExportUrl(sessionIdOrKey, {
      format,
      scope: "tree",
      includeArtifacts: true,
      includeMedia: true,
    });
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    onFeedback(
      format === "zip"
        ? isZh
          ? "正在下载会话复现包 (.zip)…"
          : "Downloading session audit bundle (.zip)..."
        : isZh
          ? "正在下载离线会话报告 (.html)…"
          : "Downloading offline session report (.html)...",
    );
  };

  const s = data?.summary;
  const tokenTotalForBar = s
    ? s.freshInputTokens + s.cacheReadTokens + s.cacheWriteTokens + s.outputTokens
    : 0;
  const pct = (part: number) =>
    tokenTotalForBar > 0 ? Math.max(0, Math.min(100, (part / tokenTotalForBar) * 100)) : 0;

  const daily = useMemo(() => data?.dailyTrend ?? [], [data?.dailyTrend]);
  const maxDailyVal = useMemo(() => {
    if (daily.length === 0) return 1;
    let m = 0;
    for (const d of daily) {
      const v =
        trendMetric === "tokens"
          ? d.totalTokens
          : trendMetric === "tools"
            ? d.toolCalls
            : d.costTotal;
      if (v > m) m = v;
    }
    return m > 0 ? m : 1;
  }, [daily, trendMetric]);

  return (
    <div className="space-y-4" data-project-audit="">
      {/* Header + Actions */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <BarChart3 size={16} className="shrink-0 text-accent" />
            <h3 className="text-[14px] font-semibold text-fg">
              {isZh ? "项目审计与运行数据" : "Project Audit & Telemetry"}
            </h3>
          </div>
          <p className="mt-0.5 text-[11.5px] text-fg-subtle">
            {isZh
              ? "直接聚合本地 Pi 会话日志（.jsonl）与工程元数据，统计主模型与顾问模型（Advisor）的 Token 构成、缓存命中、费用、工具成功率及异常熔断。"
              : "Aggregates local Pi session transcripts (.jsonl) and project metadata for main & advisor model token breakdown, cache efficiency, cost, tool success rates, and guard events."}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={loading}
            onClick={() => void load({ refresh: true })}
            title={isZh ? "强制重新扫描会话日志" : "Force rescan session logs"}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            <RefreshCw size={12} className={cn(loading && "animate-spin")} />
            {isZh ? "刷新" : "Refresh"}
          </button>
          <button
            type="button"
            disabled={!data}
            onClick={() => void handleCopyMarkdown()}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            {copied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
            {isZh ? "复制报告" : "Copy MD"}
          </button>
          <button
            type="button"
            disabled={!data}
            onClick={handleExportJson}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel/70 px-2.5 py-1.5 text-[11.5px] text-fg-secondary transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            <Download size={12} />
            {isZh ? "导出 JSON" : "JSON"}
          </button>
          <button
            type="button"
            disabled={!data || (data.summary.sessionCount ?? 0) === 0}
            onClick={() => handleExportProjectBundle("zip")}
            title={
              isZh
                ? "导出包含 SHA-256 清单、操作哈希链、重放计划、会话日志与工程产物的可审计复现包 (.zip)"
                : "Export tamper-evident project audit & repro bundle (.zip)"
            }
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/45 bg-accent/15 px-2.5 py-1.5 text-[11.5px] font-medium text-fg transition hover:bg-accent/25 disabled:opacity-50"
          >
            <Archive size={12} className="text-accent" />
            {isZh ? "复现包 (.zip)" : "Bundle (.zip)"}
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-line-strong/75 bg-app/55 p-2.5">
        <div className="min-w-[200px] flex-1">
          <SelectDropdown
            value={projectKey}
            onChange={(v) => setProjectKey(v)}
            options={projectOptions}
            ariaLabel={isZh ? "筛选项目" : "Filter project"}
            buttonClassName="text-[12px]"
          />
        </div>

        {/* Time range selector */}
        <div
          className="inline-flex rounded-xl border border-line-strong/70 bg-panel/60 p-0.5 text-[11px]"
          role="group"
          aria-label={isZh ? "时间范围" : "Time range"}
        >
          {(
            [
              ["24h", "24h", "24h"],
              ["7d", "7 天", "7d"],
              ["30d", "30 天", "30d"],
              ["all", "全部", "All"],
            ] as const
          ).map(([val, zh, en]) => (
            <button
              key={val}
              type="button"
              onClick={() => setRange(val)}
              className={cn(
                "rounded-lg px-2 py-1 font-medium transition",
                range === val
                  ? "bg-accent/20 text-fg shadow-xs"
                  : "text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? zh : en}
            </button>
          ))}
        </div>

        {/* Domain filter */}
        <div
          className="inline-flex rounded-xl border border-line-strong/70 bg-panel/60 p-0.5 text-[11px]"
          role="group"
          aria-label={isZh ? "工程域" : "Domain"}
        >
          {(
            [
              ["all", "全部域", "All"],
              ["sch", "SCH", "SCH"],
              ["pcb", "PCB", "PCB"],
            ] as const
          ).map(([val, zh, en]) => (
            <button
              key={val}
              type="button"
              onClick={() => setDomain(val)}
              className={cn(
                "rounded-lg px-2 py-1 font-medium transition",
                domain === val
                  ? "bg-accent/20 text-fg shadow-xs"
                  : "text-fg-subtle hover:text-fg",
              )}
            >
              {isZh ? zh : en}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-danger/35 bg-danger/10 px-3.5 py-2.5 text-[12px] text-danger-soft">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="truncate">{error}</span>
        </div>
      )}

      {loading && !data ? (
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {[0, 1, 2, 3].map((idx) => (
            <div
              key={idx}
              className="h-[92px] animate-pulse rounded-2xl border border-line-strong/60 bg-app/50"
            />
          ))}
        </div>
      ) : s && s.sessionCount === 0 ? (
        <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-line-strong/70 bg-app/40 px-6 py-10 text-center">
          <BarChart3 size={22} className="text-fg-faint" />
          <div className="mt-2 text-[13px] font-medium text-fg-secondary">
            {isZh ? "当前筛选条件下暂无会话记录" : "No sessions match the current filters"}
          </div>
          <p className="mt-1 text-[11.5px] text-fg-subtle">
            {isZh
              ? "可切换时间范围到「全部」或切回「全部项目」查看历史工程数据。"
              : "Switch the range to All or select All Projects to view historical data."}
          </p>
        </div>
      ) : s ? (
        <>
          {/* 4 Primary KPI Cards */}
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {/* KPI 1: Tool Success Rate */}
            <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3">
              <div className="flex items-center justify-between text-[11px] text-fg-subtle">
                <span>{isZh ? "工具成功率" : "Tool Success"}</span>
                <Wrench size={13} className="text-fg-faint" />
              </div>
              <div
                className={cn(
                  "mt-1.5 font-mono text-[20px] font-semibold tracking-tight tabular-nums",
                  rateToneClass(s.toolSuccessRate),
                )}
              >
                {formatPct(s.toolSuccessRate)}
              </div>
              <div className="mt-1 text-[10.5px] text-fg-faint tabular-nums">
                {isZh
                  ? `${exactInt(s.toolCalls)} 次 · 硬错 ${s.toolHardErrors} · 软败 ${s.toolSoftErrors}`
                  : `${exactInt(s.toolCalls)} calls · ${s.toolHardErrors} hard · ${s.toolSoftErrors} soft`}
              </div>
            </div>

            {/* KPI 2: Total Tokens & Cache Hit */}
            <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3">
              <div className="flex items-center justify-between text-[11px] text-fg-subtle">
                <span>{isZh ? "Token 总消耗" : "Total Tokens"}</span>
                <Layers size={13} className="text-fg-faint" />
              </div>
              <div className="mt-1.5 font-mono text-[20px] font-semibold tracking-tight text-fg tabular-nums">
                {formatTokens(s.totalTokens)}
              </div>
              <div className="mt-1 text-[10.5px] text-fg-faint tabular-nums">
                {isZh
                  ? `缓存命中 ${formatPct(s.cacheHitRate)} · 输出 ${formatTokens(s.outputTokens)}`
                  : `Cache ${formatPct(s.cacheHitRate)} · Out ${formatTokens(s.outputTokens)}`}
              </div>
              {((s.advisorTotalTokens ?? 0) > 0 || (s.advisorReviews ?? 0) > 0) && (
                <div className="mt-0.5 text-[10px] text-info tabular-nums">
                  {isZh
                    ? `含顾问 ${formatTokens(s.advisorTotalTokens ?? 0)} (${exactInt(s.advisorReviews ?? 0)} 次)`
                    : `Incl. Advisor ${formatTokens(s.advisorTotalTokens ?? 0)} (${exactInt(s.advisorReviews ?? 0)}x)`}
                </div>
              )}
            </div>

            {/* KPI 3: API Cost & Volume */}
            <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3">
              <div className="flex items-center justify-between text-[11px] text-fg-subtle">
                <span>{isZh ? "API 等效费用" : "API Cost"}</span>
                <Coins size={13} className="text-fg-faint" />
              </div>
              <div className="mt-1.5 font-mono text-[20px] font-semibold tracking-tight text-fg tabular-nums">
                {formatCost(s.costTotal)}
              </div>
              <div className="mt-1 text-[10.5px] text-fg-faint tabular-nums">
                {isZh
                  ? `${s.sessionCount} 会话 · ${exactInt(s.assistantTurns)} 轮${s.avgTurnMs ? ` · 均 ${formatDuration(s.avgTurnMs)}` : ""}`
                  : `${s.sessionCount} sess · ${exactInt(s.assistantTurns)} turns${s.avgTurnMs ? ` · avg ${formatDuration(s.avgTurnMs)}` : ""}`}
              </div>
              {(s.advisorCostTotal ?? 0) > 0 && (
                <div className="mt-0.5 text-[10px] text-info tabular-nums">
                  {isZh
                    ? `含顾问费用 ${formatCost(s.advisorCostTotal ?? 0)}`
                    : `Incl. Advisor ${formatCost(s.advisorCostTotal ?? 0)}`}
                </div>
              )}
            </div>

            {/* KPI 4: Turn Stability & CoT Breaker */}
            <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3">
              <div className="flex items-center justify-between text-[11px] text-fg-subtle">
                <span>{isZh ? "推理收敛率" : "Turn Reliability"}</span>
                <ShieldAlert size={13} className="text-fg-faint" />
              </div>
              <div
                className={cn(
                  "mt-1.5 font-mono text-[20px] font-semibold tracking-tight tabular-nums",
                  rateToneClass(s.turnSuccessRate),
                )}
              >
                {formatPct(s.turnSuccessRate)}
              </div>
              <div className="mt-1 text-[10.5px] text-fg-faint tabular-nums">
                {isZh
                  ? `报错 ${s.errorTurns} · 中断 ${s.abortedTurns} · 熔断 ${s.circuitBreakerCount}`
                  : `Err ${s.errorTurns} · Abort ${s.abortedTurns} · Guard ${s.circuitBreakerCount}`}
              </div>
            </div>
          </div>

          {/* Sub-view Switcher */}
          <div className="flex items-center gap-1 border-b border-line pb-2 text-[12px]">
            {(
              [
                ["overview", isZh ? "审计总览" : "Overview", Activity],
                [
                  "tools",
                  isZh ? `工具成功率 (${data.byTool.length})` : `Tools (${data.byTool.length})`,
                  Wrench,
                ],
                [
                  "models",
                  isZh ? `模型与角色 (${data.byModel.length})` : `Models & Roles (${data.byModel.length})`,
                  Layers,
                ],
                [
                  "sessions",
                  isZh ? `会话明细 (${data.sessions.length})` : `Sessions (${data.sessions.length})`,
                  FolderKanban,
                ],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                onClick={() => setSubTab(id)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition",
                  subTab === id
                    ? "bg-accent/18 text-fg"
                    : "text-fg-subtle hover:bg-raised/60 hover:text-fg",
                )}
              >
                <Icon size={13} className={cn(subTab === id && "text-accent")} />
                <span>{label}</span>
              </button>
            ))}
          </div>

          {/* SUB-TAB 1: OVERVIEW */}
          {subTab === "overview" && (
            <div className="space-y-4">
              {/* Token Composition Bar */}
              <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[12px] font-semibold text-fg">
                    {isZh ? "Token 构成与 KV 缓存效率" : "Token Composition & Prompt Cache"}
                  </div>
                  <div className="font-mono text-[11px] text-fg-subtle tabular-nums">
                    {isZh ? "总计 " : "Total "}
                    <span className="font-semibold text-fg">{exactInt(s.totalTokens)}</span>
                    {s.reasoningTokens > 0 && (
                      <span className="ml-2 text-accent">
                        {isZh ? "含思考 " : "incl. reasoning "}
                        {formatTokens(s.reasoningTokens)}
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-2.5 flex h-2.5 w-full overflow-hidden rounded-full bg-raised">
                  <div
                    className="h-full bg-success/85 transition-all"
                    style={{ width: `${pct(s.cacheReadTokens)}%` }}
                    title={`Cache Read: ${exactInt(s.cacheReadTokens)}`}
                  />
                  <div
                    className="h-full bg-accent/85 transition-all"
                    style={{ width: `${pct(s.freshInputTokens)}%` }}
                    title={`Fresh Input: ${exactInt(s.freshInputTokens)}`}
                  />
                  <div
                    className="h-full bg-info/85 transition-all"
                    style={{ width: `${pct(s.cacheWriteTokens)}%` }}
                    title={`Cache Write: ${exactInt(s.cacheWriteTokens)}`}
                  />
                  <div
                    className="h-full bg-warning/85 transition-all"
                    style={{ width: `${pct(s.outputTokens)}%` }}
                    title={`Output: ${exactInt(s.outputTokens)}`}
                  />
                </div>
                <div className="mt-2.5 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-4">
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-success/85" />
                    <span className="text-fg-subtle">{isZh ? "缓存读" : "Cache Read"}</span>
                    <span className="ml-auto font-mono text-fg-secondary tabular-nums">
                      {formatTokens(s.cacheReadTokens)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-accent/85" />
                    <span className="text-fg-subtle">{isZh ? "新输入" : "Fresh In"}</span>
                    <span className="ml-auto font-mono text-fg-secondary tabular-nums">
                      {formatTokens(s.freshInputTokens)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-info/85" />
                    <span className="text-fg-subtle">{isZh ? "缓存写" : "Cache Write"}</span>
                    <span className="ml-auto font-mono text-fg-secondary tabular-nums">
                      {formatTokens(s.cacheWriteTokens)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="h-2 w-2 rounded-full bg-warning/85" />
                    <span className="text-fg-subtle">{isZh ? "输出" : "Output"}</span>
                    <span className="ml-auto font-mono text-fg-secondary tabular-nums">
                      {formatTokens(s.outputTokens)}
                    </span>
                  </div>
                </div>
                {((s.advisorReviews ?? 0) > 0 || (s.advisorTotalTokens ?? 0) > 0) && (
                  <div
                    data-audit-advisor-usage=""
                    className="mt-2.5 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl border border-info/25 bg-info/5 px-3 py-2 text-[11px] tabular-nums"
                  >
                    <div className="flex items-center gap-2">
                      <span className="rounded border border-info/35 bg-info/15 px-1.5 py-0.5 text-[10px] font-medium text-info">
                        {isZh ? "顾问模型 (Advisor)" : "Advisor Model"}
                      </span>
                      <span className="font-mono font-semibold text-fg">
                        {formatTokens(s.advisorTotalTokens ?? 0)}
                      </span>
                      {s.totalTokens > 0 && (s.advisorTotalTokens ?? 0) > 0 && (
                        <span className="font-mono text-[10.5px] text-fg-faint">
                          ({(((s.advisorTotalTokens ?? 0) / s.totalTokens) * 100).toFixed(1)}%)
                        </span>
                      )}
                      <span className="text-fg-subtle">
                        · {exactInt(s.advisorReviews ?? 0)} {isZh ? "次巡检" : "reviews"}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10.5px] text-fg-subtle">
                      <span>
                        {isZh ? "新输入 " : "Fresh "}
                        {formatTokens(s.advisorFreshInputTokens ?? 0)}
                      </span>
                      <span>
                        {isZh ? "缓存读 " : "Cache "}
                        {formatTokens(s.advisorCacheReadTokens ?? 0)}
                        {s.advisorCacheHitRate != null && ` (${formatPct(s.advisorCacheHitRate)})`}
                      </span>
                      {(s.advisorCacheWriteTokens ?? 0) > 0 && (
                        <span>
                          {isZh ? "缓存写 " : "Write "}
                          {formatTokens(s.advisorCacheWriteTokens ?? 0)}
                        </span>
                      )}
                      <span>
                        {isZh ? "输出 " : "Out "}
                        {formatTokens(s.advisorOutputTokens ?? 0)}
                      </span>
                      {(s.advisorCostTotal ?? 0) > 0 && (
                        <span className="text-fg-secondary">
                          {formatCost(s.advisorCostTotal ?? 0)}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Daily Activity Trend */}
              {daily.length > 0 && (
                <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[12px] font-semibold text-fg">
                      {isZh
                        ? `按日趋势（最近 ${daily.length} 个活跃日）`
                        : `Daily Activity (${daily.length} active days)`}
                    </div>
                    <div className="inline-flex rounded-lg border border-line-strong/70 bg-panel/60 p-0.5 text-[10.5px]">
                      {(
                        [
                          ["tokens", "Token", "Tokens"],
                          ["tools", "工具调用", "Tools"],
                          ["cost", "费用", "Cost"],
                        ] as const
                      ).map(([m, zh, en]) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setTrendMetric(m)}
                          className={cn(
                            "rounded-md px-2 py-0.5 font-medium transition",
                            trendMetric === m
                              ? "bg-accent/20 text-fg"
                              : "text-fg-subtle hover:text-fg",
                          )}
                        >
                          {isZh ? zh : en}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="mt-3 flex h-[96px] items-end gap-1.5 overflow-x-auto pb-1">
                    {daily.map((d) => {
                      const val =
                        trendMetric === "tokens"
                          ? d.totalTokens
                          : trendMetric === "tools"
                            ? d.toolCalls
                            : d.costTotal;
                      const heightPct = Math.max(4, Math.round((val / maxDailyVal) * 100));
                      const errPct =
                        trendMetric === "tools" && d.toolCalls > 0
                          ? Math.min(100, Math.round((d.toolErrors / d.toolCalls) * 100))
                          : 0;
                      const labelVal =
                        trendMetric === "tokens"
                          ? formatTokens(d.totalTokens)
                          : trendMetric === "tools"
                            ? `${d.toolCalls} (${d.toolErrors} err)`
                            : formatCost(d.costTotal);
                      const advNote =
                        trendMetric === "tokens" && (d.advisorTotalTokens ?? 0) > 0
                          ? `\n${isZh ? "含顾问" : "Advisor"}: ${formatTokens(d.advisorTotalTokens ?? 0)}`
                          : trendMetric === "cost" && (d.advisorCostTotal ?? 0) > 0
                            ? `\n${isZh ? "含顾问" : "Advisor"}: ${formatCost(d.advisorCostTotal ?? 0)}`
                            : "";
                      return (
                        <div
                          key={d.date}
                          title={`${d.date}\n${labelVal}${advNote}\n${d.turns} turns`}
                          className="group flex min-w-[18px] flex-1 flex-col items-center gap-1"
                        >
                          <div className="relative flex h-[72px] w-full max-w-[28px] items-end justify-center">
                            <div
                              className="relative w-full overflow-hidden rounded-t-md bg-accent/70 transition-colors group-hover:bg-accent"
                              style={{ height: `${heightPct}%` }}
                            >
                              {errPct > 0 && (
                                <div
                                  className="absolute inset-x-0 bottom-0 bg-danger/85"
                                  style={{ height: `${errPct}%` }}
                                />
                              )}
                            </div>
                          </div>
                          <span className="font-mono text-[9.5px] text-fg-faint">
                            {d.date.slice(5)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* High-Error Tools Watchlist */}
              <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[12px] font-semibold text-fg">
                    {isZh ? "高失败工具预警（Top 5）" : "Top Failing Tools (Top 5)"}
                  </div>
                  <button
                    type="button"
                    onClick={() => setSubTab("tools")}
                    className="text-[11px] font-medium text-accent hover:underline"
                  >
                    {isZh ? "查看全部工具 →" : "All tools →"}
                  </button>
                </div>
                {topRiskTools.length === 0 ? (
                  <div className="mt-2 flex items-center gap-2 rounded-xl border border-success/25 bg-success/5 px-3 py-2 text-[11.5px] text-success">
                    <CheckCircle2 size={14} />
                    <span>
                      {isZh
                        ? "当前筛选范围内所有工具调用均 100% 成功，无失败记录。"
                        : "100% tool success rate in the current scope."}
                    </span>
                  </div>
                ) : (
                  <div className="mt-2.5 space-y-1.5">
                    {topRiskTools.map((t) => {
                      const zhName = isZh ? toolLabelZh(t.toolName) : undefined;
                      return (
                        <div
                          key={t.toolName}
                          className="rounded-xl border border-line bg-panel/50 px-3 py-2"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                            <div className="min-w-0">
                              <span className="font-mono font-medium text-fg">{t.toolName}</span>
                              {zhName && (
                                <span className="ml-2 text-[11px] text-fg-subtle">{zhName}</span>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                              <span className="text-danger-soft">
                                {isZh
                                  ? `失败 ${t.totalErrors}/${t.calls}`
                                  : `${t.totalErrors}/${t.calls} fail`}
                              </span>
                              <span
                                className={cn(
                                  "rounded border px-1.5 py-0.5 text-[10.5px] font-semibold",
                                  t.successRate !== null && t.successRate < 0.85
                                    ? "border-danger/35 bg-danger/10 text-danger-soft"
                                    : "border-warning/35 bg-warning/10 text-warning",
                                )}
                              >
                                {formatPct(t.successRate)}
                              </span>
                            </div>
                          </div>
                          {t.sampleError && (
                            <div className="mt-1 truncate font-mono text-[10.5px] text-fg-faint">
                              {t.sampleError}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Per-Project Audit Rollup (when viewing all projects) */}
              {!projectKey && data.projects.length > 0 && (
                <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                  <div className="text-[12px] font-semibold text-fg">
                    {isZh
                      ? "按项目汇总（点击单行下钻审计）"
                      : "Projects Rollup (click a row to drill down)"}
                  </div>
                  <div className="mt-2.5 overflow-x-auto">
                    <table className="w-full text-left text-[11.5px]">
                      <thead>
                        <tr className="border-b border-line text-[10.5px] text-fg-faint">
                          <th className="pb-1.5 pr-2 font-medium">{isZh ? "项目" : "Project"}</th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "会话" : "Sess"}
                          </th>
                          <th className="pb-1.5 px-2 text-right font-medium">Token</th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "缓存命中" : "Cache"}
                          </th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "工具成功率" : "Tool OK"}
                          </th>
                          <th className="pb-1.5 pl-2 text-right font-medium">
                            {isZh ? "费用" : "Cost"}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/60">
                        {data.projects.map((p) => (
                          <tr
                            key={p.projectKey}
                            onClick={() => setProjectKey(p.projectKey)}
                            className="cursor-pointer transition hover:bg-raised/60"
                          >
                            <td className="max-w-[220px] py-2 pr-2">
                              <div className="truncate font-medium text-fg">{p.projectName}</div>
                              <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-fg-faint">
                                {p.schSessions > 0 && <span>SCH {p.schSessions}</span>}
                                {p.pcbSessions > 0 && <span>PCB {p.pcbSessions}</span>}
                                {(p.advisorTotalTokens ?? 0) > 0 && (
                                  <span className="text-info">
                                    {isZh ? "顾问 " : "Adv "}
                                    {formatTokens(p.advisorTotalTokens ?? 0)}
                                  </span>
                                )}
                                {p.lastActiveAt > 0 && <span>· {timeAgo(p.lastActiveAt)}</span>}
                              </div>
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {p.sessions}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg">
                              {formatTokens(p.totalTokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {formatPct(p.cacheHitRate)}
                            </td>
                            <td
                              className={cn(
                                "px-2 py-2 text-right font-mono font-medium tabular-nums",
                                rateToneClass(p.toolSuccessRate),
                              )}
                            >
                              {formatPct(p.toolSuccessRate)}
                            </td>
                            <td className="pl-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {formatCost(p.costTotal)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* SUB-TAB 2: TOOLS AUDIT */}
          {subTab === "tools" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[180px] flex-1">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint"
                  />
                  <input
                    type="text"
                    value={toolQuery}
                    onChange={(e) => setToolQuery(e.target.value)}
                    placeholder={
                      isZh ? "搜索工具名、中文标签或报错片段…" : "Search tool name or error..."
                    }
                    className="w-full rounded-xl border border-line-strong/80 bg-panel/70 py-1.5 pl-8 pr-3 text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                  />
                </div>

                <div className="inline-flex rounded-xl border border-line-strong/70 bg-panel/60 p-0.5 text-[11px]">
                  {(
                    [
                      ["errors", "按失败数", "Failures"],
                      ["rate_asc", "成功率低→高", "Lowest Rate"],
                      ["calls", "按调用量", "Calls"],
                    ] as const
                  ).map(([val, zh, en]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setToolSort(val)}
                      className={cn(
                        "rounded-lg px-2 py-1 font-medium transition",
                        toolSort === val
                          ? "bg-accent/20 text-fg"
                          : "text-fg-subtle hover:text-fg",
                      )}
                    >
                      {isZh ? zh : en}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setToolOnlyErrors((v) => !v)}
                  className={cn(
                    "rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition",
                    toolOnlyErrors
                      ? "border-danger/40 bg-danger/15 text-danger-soft"
                      : "border-line-strong/70 bg-panel/60 text-fg-subtle hover:text-fg",
                  )}
                >
                  {isZh ? "仅看有失败" : "Errors Only"}
                </button>
              </div>

              <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3">
                {filteredTools.length === 0 ? (
                  <div className="py-6 text-center text-[12px] text-fg-subtle">
                    {isZh ? "没有匹配的工具调用记录" : "No matching tool calls"}
                  </div>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-[11.5px]">
                      <thead>
                        <tr className="border-b border-line text-[10.5px] text-fg-faint">
                          <th className="pb-1.5 pr-2 font-medium">{isZh ? "工具" : "Tool"}</th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "调用" : "Calls"}
                          </th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "硬错" : "Hard"}
                          </th>
                          <th className="pb-1.5 px-2 text-right font-medium">
                            {isZh ? "软败" : "Soft"}
                          </th>
                          <th className="pb-1.5 pl-2 text-right font-medium">
                            {isZh ? "成功率" : "Success"}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-line/60">
                        {filteredTools.map((t) => {
                          const zhName = isZh ? toolLabelZh(t.toolName) : undefined;
                          return (
                            <tr key={t.toolName} className="align-top">
                              <td className="max-w-[300px] py-2 pr-2">
                                <div className="font-mono font-medium text-fg">{t.toolName}</div>
                                {zhName && (
                                  <div className="truncate text-[10.5px] text-fg-subtle">
                                    {zhName}
                                  </div>
                                )}
                                {t.sampleError && (
                                  <div
                                    title={t.sampleError}
                                    className="mt-0.5 truncate font-mono text-[10px] text-danger-soft/90"
                                  >
                                    ↳ {t.sampleError}
                                  </div>
                                )}
                              </td>
                              <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                                {exactInt(t.calls)}
                              </td>
                              <td
                                className={cn(
                                  "px-2 py-2 text-right font-mono tabular-nums",
                                  t.hardErrors > 0 ? "text-danger-soft" : "text-fg-faint",
                                )}
                              >
                                {t.hardErrors}
                              </td>
                              <td
                                className={cn(
                                  "px-2 py-2 text-right font-mono tabular-nums",
                                  t.softErrors > 0 ? "text-warning" : "text-fg-faint",
                                )}
                              >
                                {t.softErrors}
                              </td>
                              <td className="pl-2 py-2 text-right">
                                <div className="flex flex-col items-end gap-1">
                                  <span
                                    className={cn(
                                      "font-mono font-semibold tabular-nums",
                                      rateToneClass(t.successRate),
                                    )}
                                  >
                                    {formatPct(t.successRate)}
                                  </span>
                                  <div className="h-1.5 w-16 overflow-hidden rounded-full bg-raised">
                                    <div
                                      className={cn("h-full rounded-full", rateBarClass(t.successRate))}
                                      style={{
                                        width: `${Math.round((t.successRate ?? 0) * 100)}%`,
                                      }}
                                    />
                                  </div>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 3: MODELS & ROLES */}
          {subTab === "models" && (
            <div className="space-y-4">
              {/* By Model */}
              <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                <div className="text-[12px] font-semibold text-fg">
                  {isZh ? "按模型统计（Token / 缓存 / 费用 / 耗时）" : "By Model"}
                </div>
                <div className="mt-2.5 overflow-x-auto">
                  <table className="w-full text-left text-[11.5px]">
                    <thead>
                      <tr className="border-b border-line text-[10.5px] text-fg-faint">
                        <th className="pb-1.5 pr-2 font-medium">{isZh ? "模型" : "Model"}</th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "轮次" : "Turns"}
                        </th>
                        <th className="pb-1.5 px-2 text-right font-medium">Token</th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "缓存命中" : "Cache"}
                        </th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "均耗" : "Avg"}
                        </th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "错/断" : "Err/Abr"}
                        </th>
                        <th className="pb-1.5 pl-2 text-right font-medium">
                          {isZh ? "费用" : "Cost"}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {data.byModel.map((m) => {
                        const advCalls = m.advisorCalls ?? 0;
                        const advTokens = m.advisorTokens ?? 0;
                        const isPureAdvisor = advCalls > 0 && m.turns === 0;
                        const isHybridAdvisor = advCalls > 0 && m.turns > 0;
                        return (
                          <tr key={m.key}>
                            <td className="max-w-[230px] py-2 pr-2">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-mono font-medium text-fg">
                                  {m.model}
                                </span>
                                {isPureAdvisor && (
                                  <span className="shrink-0 rounded border border-info/35 bg-info/15 px-1.5 py-0.5 text-[9.5px] font-medium text-info">
                                    {isZh ? "顾问" : "Advisor"}
                                  </span>
                                )}
                                {isHybridAdvisor && (
                                  <span className="shrink-0 rounded border border-info/35 bg-info/15 px-1.5 py-0.5 text-[9.5px] font-medium text-info">
                                    {isZh ? "含顾问" : "+Advisor"}
                                  </span>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-fg-faint">
                                <span className="truncate">{m.provider}</span>
                                <span>· {(m.shareOfTokens * 100).toFixed(0)}%</span>
                                {isHybridAdvisor && advTokens > 0 && (
                                  <span className="text-info">
                                    · {isZh ? `顾问 ${exactInt(advCalls)}次/` : `Adv ${exactInt(advCalls)}x/`}
                                    {formatTokens(advTokens)}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td
                              className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary"
                              title={
                                isHybridAdvisor
                                  ? isZh
                                    ? `主模型 ${m.turns} 轮 + 顾问 ${advCalls} 次`
                                    : `Main ${m.turns} turns + Advisor ${advCalls} calls`
                                  : isPureAdvisor
                                    ? isZh
                                      ? `顾问调用 ${advCalls} 次`
                                      : `Advisor ${advCalls} calls`
                                    : undefined
                              }
                            >
                              {isPureAdvisor
                                ? exactInt(advCalls)
                                : isHybridAdvisor
                                  ? `${exactInt(m.turns)}+${exactInt(advCalls)}`
                                  : exactInt(m.turns)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg">
                              {formatTokens(m.totalTokens)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {formatPct(m.cacheHitRate)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-subtle">
                              {m.avgTurnMs ? formatDuration(m.avgTurnMs) : "—"}
                            </td>
                            <td
                              className={cn(
                                "px-2 py-2 text-right font-mono tabular-nums",
                                m.errorTurns + m.abortedTurns > 0
                                  ? "text-warning"
                                  : "text-fg-faint",
                              )}
                            >
                              {m.errorTurns}/{m.abortedTurns}
                            </td>
                            <td className="pl-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {formatCost(m.costTotal)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* By Agent Role */}
              <div className="rounded-2xl border border-line-strong/80 bg-app/55 p-3.5">
                <div className="text-[12px] font-semibold text-fg">
                  {isZh ? "按 Agent 角色统计" : "By Agent Role"}
                </div>
                <div className="mt-2.5 overflow-x-auto">
                  <table className="w-full text-left text-[11.5px]">
                    <thead>
                      <tr className="border-b border-line text-[10.5px] text-fg-faint">
                        <th className="pb-1.5 pr-2 font-medium">{isZh ? "角色" : "Role"}</th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "会话/轮" : "Sess/Turn"}
                        </th>
                        <th className="pb-1.5 px-2 text-right font-medium">Token</th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "工具成功率" : "Tool OK"}
                        </th>
                        <th className="pb-1.5 px-2 text-right font-medium">
                          {isZh ? "熔断/断" : "Grd/Abr"}
                        </th>
                        <th className="pb-1.5 pl-2 text-right font-medium">
                          {isZh ? "费用" : "Cost"}
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line/60">
                      {data.byRole.map((r) => {
                        const badge = roleBadgeInfo(r.role, isZh);
                        return (
                          <tr key={r.role}>
                            <td className="py-2 pr-2">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={cn(
                                    "rounded border px-1.5 py-0.5 text-[10.5px] font-medium",
                                    badge.cls,
                                  )}
                                >
                                  {badge.label}
                                </span>
                                <span className="font-mono text-[10px] text-fg-faint">
                                  {r.role}
                                </span>
                              </div>
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {r.sessions}/{exactInt(r.turns)}
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg">
                              <div>{formatTokens(r.totalTokens)}</div>
                              {(r.advisorTotalTokens ?? 0) > 0 && (
                                <div className="text-[9.5px] text-info">
                                  {isZh
                                    ? `含顾问 ${formatTokens(r.advisorTotalTokens ?? 0)}`
                                    : `Adv ${formatTokens(r.advisorTotalTokens ?? 0)}`}
                                </div>
                              )}
                            </td>
                            <td
                              className={cn(
                                "px-2 py-2 text-right font-mono font-medium tabular-nums",
                                rateToneClass(r.toolSuccessRate),
                              )}
                            >
                              {formatPct(r.toolSuccessRate)}
                              <span className="ml-1 text-[10px] font-normal text-fg-faint">
                                ({r.toolCalls})
                              </span>
                            </td>
                            <td className="px-2 py-2 text-right font-mono tabular-nums text-fg-subtle">
                              {r.circuitBreakerCount}/{r.abortedTurns}
                            </td>
                            <td className="pl-2 py-2 text-right font-mono tabular-nums text-fg-secondary">
                              {formatCost(r.costTotal)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* SUB-TAB 4: SESSION LEDGER */}
          {subTab === "sessions" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative min-w-[180px] flex-1">
                  <Search
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-faint"
                  />
                  <input
                    type="text"
                    value={sessionQuery}
                    onChange={(e) => setSessionQuery(e.target.value)}
                    placeholder={
                      isZh ? "搜索会话名、项目、角色或模型…" : "Search session, project, role, model..."
                    }
                    className="w-full rounded-xl border border-line-strong/80 bg-panel/70 py-1.5 pl-8 pr-3 text-[12px] text-fg placeholder:text-fg-faint focus:border-line-focus focus:outline-none"
                  />
                </div>
                <div className="inline-flex rounded-xl border border-line-strong/70 bg-panel/60 p-0.5 text-[11px]">
                  {(
                    [
                      ["recent", "最近活跃", "Recent"],
                      ["tokens", "Token 最多", "Top Tokens"],
                      ["errors", "异常最多", "Most Issues"],
                    ] as const
                  ).map(([val, zh, en]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setSessionSort(val)}
                      className={cn(
                        "rounded-lg px-2 py-1 font-medium transition",
                        sessionSort === val
                          ? "bg-accent/20 text-fg"
                          : "text-fg-subtle hover:text-fg",
                      )}
                    >
                      {isZh ? zh : en}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-2">
                {filteredSessions.length === 0 ? (
                  <div className="rounded-2xl border border-line-strong/80 bg-app/55 py-6 text-center text-[12px] text-fg-subtle">
                    {isZh ? "没有匹配的会话记录" : "No matching sessions"}
                  </div>
                ) : (
                  filteredSessions.map((sess) => {
                    const badge = roleBadgeInfo(sess.agentRole, isZh);
                    return (
                      <div
                        key={sess.sessionKey}
                        className="rounded-2xl border border-line-strong/75 bg-app/55 px-3.5 py-2.5"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <DomainPill domain={sess.designDomain} />
                            <span
                              className={cn(
                                "shrink-0 rounded border px-1.5 py-0.5 text-[10px] font-medium",
                                badge.cls,
                              )}
                            >
                              {badge.label}
                            </span>
                            <span className="truncate text-[12px] font-medium text-fg">
                              {sess.name}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                handleExportSessionBundle(
                                  sess.webSessionId ?? sess.sessionKey,
                                  "zip",
                                )
                              }
                              title={
                                isZh
                                  ? "导出该会话及关联子会话树的审计复现包 (.zip)"
                                  : "Export auditable repro bundle (.zip)"
                              }
                              className="btn-press inline-flex items-center gap-1 rounded-lg border border-accent/35 bg-accent/10 px-2 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent/20"
                            >
                              <Archive size={11} />
                              {isZh ? "复现包" : "ZIP"}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleExportSessionBundle(
                                  sess.webSessionId ?? sess.sessionKey,
                                  "html",
                                )
                              }
                              title={
                                isZh
                                  ? "导出离线交互审计报告 (.html)"
                                  : "Export offline interactive audit report (.html)"
                              }
                              className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong/80 bg-panel/70 px-2 py-0.5 text-[10.5px] text-fg-secondary transition hover:bg-raised hover:text-fg"
                            >
                              <FileText size={11} />
                              HTML
                            </button>
                            <span className="font-mono text-[10.5px] text-fg-faint">
                              {timeAgo(sess.updatedAt)}
                            </span>
                          </div>
                        </div>
                        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-subtle tabular-nums">
                          <span className="truncate text-fg-secondary">{sess.projectName}</span>
                          <span className="font-mono text-fg-faint">{sess.primaryModel}</span>
                          <span className="font-mono">
                            {formatTokens(sess.totalTokens)} tok
                            {sess.cacheHitRate !== null && ` (${formatPct(sess.cacheHitRate)} hit)`}
                          </span>
                          {((sess.advisorTotalTokens ?? 0) > 0 || (sess.advisorReviews ?? 0) > 0) && (
                            <span className="font-mono text-info">
                              {isZh
                                ? `顾问 ${exactInt(sess.advisorReviews ?? 0)}次·${formatTokens(sess.advisorTotalTokens ?? 0)}`
                                : `Adv ${exactInt(sess.advisorReviews ?? 0)}x·${formatTokens(sess.advisorTotalTokens ?? 0)}`}
                            </span>
                          )}
                          <span className="font-mono">{formatCost(sess.costTotal)}</span>
                          <span className={cn("font-mono", rateToneClass(sess.toolSuccessRate))}>
                            {isZh ? "工具 " : "Tools "}
                            {formatPct(sess.toolSuccessRate)} ({sess.toolCalls})
                          </span>
                          {(sess.abortedTurns > 0 ||
                            sess.errorTurns > 0 ||
                            sess.circuitBreakerCount > 0) && (
                            <span className="font-mono text-warning">
                              {isZh
                                ? `错${sess.errorTurns}/断${sess.abortedTurns}/熔${sess.circuitBreakerCount}`
                                : `err:${sess.errorTurns} abr:${sess.abortedTurns} grd:${sess.circuitBreakerCount}`}
                            </span>
                          )}
                          {sess.durationMs > 0 && (
                            <span className="ml-auto font-mono text-fg-faint">
                              {formatDuration(sess.durationMs)}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Scan telemetry footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-[10.5px] text-fg-faint tabular-nums">
            <span>
              {isZh
                ? `已扫描 ${data.totalFilesScanned} 份本地 Pi 会话日志（缓存命中 ${data.cacheHits} · 新解析 ${data.cacheMisses} · ${data.scanMs} ms）`
                : `Scanned ${data.totalFilesScanned} local Pi transcripts (${data.cacheHits} cached · ${data.cacheMisses} parsed · ${data.scanMs} ms)`}
            </span>
            <span>
              {isZh
                ? "硬错 = isError:true · 软败 = 返回 ok:false"
                : "Hard = isError:true · Soft = ok:false"}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}
