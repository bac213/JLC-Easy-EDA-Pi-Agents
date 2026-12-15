"use client";

import { useState } from "react";
import { Check, ChevronDown, ChevronUp, Cpu, ExternalLink, Eye, LoaderCircle, Route, Sparkles, Square, X } from "lucide-react";
import {
  agentEditLabel,
  trialChoices,
  type AgentReport,
  type ChatPcbProposalItem,
  type PcbLayoutSessionState,
  type PlacementEdit,
} from "@/lib/eda/pcb-layout";
import { computeAgentMetricDeltas } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

const TOOL_LABELS: Record<string, string> = {
  eda_pcb_inspect_selection: "读取局部选区与降质体检",
  eda_pcb_trial_edit: "沙盒试排摆件",
  eda_pcb_preview_copper: "M4b 同层补引线核验",
  eda_pcb_constraints: "同步持久化约束",
  eda_pcb_export_module_digest: "导出模块压缩摘要",
  search_design_lessons: "查阅 PCB 反降质规范",
};

export function PcbAgentTrialCard({
  running,
  report,
  selected,
  onSelect,
  error,
  showingProposal,
  isDemo,
  onRun,
  onToggleView,
  onAccept,
  onDismiss,
  layoutSession,
  sessionProposals = [],
  onStartSession,
  onStopSession,
  onApplyProposal,
  onDismissProposal,
}: {
  running: boolean;
  report?: AgentReport;
  selected: number;
  onSelect: (index: number) => void;
  error?: string;
  showingProposal: boolean;
  isDemo: boolean;
  onRun: () => void;
  onToggleView: () => void;
  onAccept: (edit: PlacementEdit) => void;
  onDismiss: () => void;
  layoutSession?: PcbLayoutSessionState | null;
  sessionProposals?: ChatPcbProposalItem[];
  onStartSession?: () => void;
  onStopSession?: () => void;
  onApplyProposal?: (proposal: ChatPcbProposalItem, openCopper?: boolean) => void;
  onDismissProposal?: (id: string) => void;
}) {
  const choices = trialChoices(report);
  const proposal = choices[selected];
  const deltas = report && proposal ? computeAgentMetricDeltas(report.baseline, proposal.metrics) : [];
  const multiActive = Boolean(layoutSession?.starting || layoutSession?.isStreaming);
  const [traceExpanded, setTraceExpanded] = useState(false);

  const openSessionLive = (sessionId: string, sessionUrl: string) => {
    if (typeof BroadcastChannel !== "undefined" && sessionId) {
      try {
        const ch = new BroadcastChannel("pinion-session-nav");
        ch.postMessage({ type: "open-session", sessionId });
        ch.close();
      } catch {
        /* ignore */
      }
    }
    if (typeof window !== "undefined") {
      const opened = window.open(sessionUrl, "_blank", "noopener,noreferrer");
      if (!opened) {
        setTraceExpanded(true);
      }
    }
  };

  return (
    <div className="border-b border-line bg-accent/[0.045] px-3.5 py-3 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-1.5">
        {!isDemo && onStartSession ? (
          <>
            <button
              type="button"
              disabled={multiActive || running}
              onClick={onStartSession}
              className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/15 px-2.5 py-1 text-[12px] font-medium text-accent transition hover:bg-accent/25 disabled:opacity-50"
            >
              {multiActive ? <LoaderCircle size={13} className="animate-spin" /> : <Sparkles size={13} />}
              <span>{multiActive ? "多步会话执行中…" : "Agent 多步布局与补线"}</span>
            </button>
            {multiActive && onStopSession ? (
              <button
                type="button"
                onClick={onStopSession}
                className="inline-flex items-center gap-1 rounded-lg border border-line-strong px-2 py-1 text-[11.5px] text-fg-muted hover:bg-raised"
              >
                <Square size={10} />
                停止
              </button>
            ) : (
              <button
                type="button"
                disabled={running}
                onClick={onRun}
                title="仅执行单轮快速摆件试排（不建会话）"
                className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel/70 px-2 py-1 text-[11px] text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
              >
                {running ? <LoaderCircle size={11} className="animate-spin" /> : null}
                <span>{running ? "单轮中…" : "单轮快试"}</span>
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            disabled={running}
            onClick={onRun}
            className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent/12 px-2.5 py-1 text-[12px] font-medium text-accent transition hover:bg-accent/20 disabled:opacity-50"
          >
            {running ? <LoaderCircle size={13} className="animate-spin" /> : <Sparkles size={13} />}
            <span>{running ? "试排中…" : isDemo ? "模拟 Agent 试排" : "Agent 试排"}</span>
          </button>
        )}
        {running && (
          <button type="button" onClick={onDismiss}
            className="inline-flex items-center gap-1 rounded-lg border border-line-strong px-2 py-1 text-fg-muted hover:bg-raised">
            <X size={12} />停止试排
          </button>
        )}
        <span
          className={cn(
            "rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium",
            showingProposal
              ? "border-accent/35 bg-accent/12 text-accent"
              : "border-line bg-panel/70 text-fg-muted",
          )}
        >
          {showingProposal ? "建议预览 · 写板已锁" : "仅试放，不写板"}
        </span>
      </div>

      {running && <p role="status" className="mt-2 text-[11.5px] text-fg-muted">
        后台试排中，最长 6 分钟。可继续手动拖动，暂存修改会终止本次试排。
      </p>}
      {!running && !layoutSession && !report && !error && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-fg-subtle">
          {!isDemo && onStartSession
            ? "自动创建独立「PCB 局部布局 (pcb_layout)」会话，复用当前选区多步精修摆件、识别脚本降质并联动 M4b 同层补引线核验。"
            : "点击后将局部器件、网络与引线发给「PCB 局部布局 (pcb_layout)」角色模型（支持视觉时附局部渲染图），在当前基线上独立复核。"}
        </p>
      )}

      {layoutSession && (
        <div className="mt-2.5 space-y-2 rounded-xl border border-accent/30 bg-panel/90 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              {multiActive ? (
                <LoaderCircle size={12.5} className="shrink-0 animate-spin text-accent" />
              ) : layoutSession.error ? (
                <X size={12.5} className="shrink-0 text-danger" />
              ) : (
                <Check size={12.5} className="shrink-0 text-success" />
              )}
              <span className="truncate text-[12px] font-semibold text-fg">
                {layoutSession.sessionName}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {(layoutSession.steps?.length || layoutSession.fullAssistantText || layoutSession.lastAssistantText) ? (
                <button
                  type="button"
                  onClick={() => setTraceExpanded((v) => !v)}
                  className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-line-strong bg-raised/70 px-1.5 py-0.5 text-[10.5px] text-fg-muted transition hover:bg-raised hover:text-fg"
                >
                  <span>{traceExpanded ? "收起" : "展开"}</span>
                  {traceExpanded ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
                </button>
              ) : null}
              {layoutSession.sessionUrl && (
                <a
                  href={layoutSession.sessionUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault();
                    openSessionLive(layoutSession.sessionId, layoutSession.sessionUrl);
                  }}
                  title="在 Pinion 主窗口打开此会话实况"
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/35 bg-accent/12 px-2 py-0.5 text-[10.5px] font-medium text-accent transition hover:bg-accent/20"
                >
                  <span>对话实况</span>
                  <ExternalLink size={10} />
                </a>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10.5px] text-fg-muted">
            <Cpu size={11} className="shrink-0 text-accent" />
            <span className="truncate">{layoutSession.model}</span>
            <span className="text-fg-faint">·</span>
            <span>
              {multiActive
                ? `已执行 ${layoutSession.toolCalls} 步${layoutSession.lastToolName ? ` · ${TOOL_LABELS[layoutSession.lastToolName] ?? layoutSession.lastToolName}` : ""}`
                : layoutSession.error
                  ? "会话异常"
                  : `已完成 (${layoutSession.toolCalls} 步工具调用)`}
            </span>
          </div>
          {layoutSession.error && (
            <div className="rounded-lg border border-danger/30 bg-danger/10 px-2 py-1 text-[11.5px] text-danger-soft">
              {layoutSession.error}
            </div>
          )}
          {traceExpanded && layoutSession.steps && layoutSession.steps.length > 0 && (
            <ol className="max-h-40 space-y-1 overflow-y-auto rounded-lg border border-line/80 bg-app/70 px-2 py-1.5 font-mono text-[10.5px]">
              {layoutSession.steps.map((st, idx) => (
                <li key={`${st.tool}-${idx}`} className="flex items-start gap-1.5">
                  <span className={cn(
                    "mt-px shrink-0",
                    st.status === "error"
                      ? "text-danger"
                      : st.status === "running"
                        ? "text-accent"
                        : "text-success",
                  )}>
                    {idx + 1}.
                  </span>
                  <div className="min-w-0 flex-1">
                    <span className="font-medium text-fg">{TOOL_LABELS[st.tool] ?? st.tool}</span>
                    {st.detail && (
                      <p className="truncate text-[10px] text-fg-subtle">{st.detail}</p>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          )}
          {(layoutSession.fullAssistantText || layoutSession.lastAssistantText) && (
            <p
              className={cn(
                "whitespace-pre-wrap rounded-lg border border-line/80 bg-app/65 px-2 py-1.5 text-[11.5px] leading-relaxed text-fg-secondary",
                traceExpanded ? "max-h-60 overflow-y-auto" : "line-clamp-4",
              )}
            >
              {traceExpanded
                ? (layoutSession.fullAssistantText || layoutSession.lastAssistantText)
                : layoutSession.lastAssistantText}
            </p>
          )}
          {sessionProposals.length > 0 && onApplyProposal && (
            <div className="space-y-1.5 pt-1">
              {sessionProposals.slice(0, 2).map((sp) => (
                <div
                  key={sp.id}
                  className="rounded-lg border border-line-strong/75 bg-raised/60 p-2 text-[11.5px]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="font-medium text-fg">{sp.summary}</span>
                    {(sp.stepCount ?? 1) > 1 && (
                      <span className="rounded bg-accent/15 px-1.5 py-px font-mono text-[10px] text-accent">
                        {sp.stepCount} 步联动
                      </span>
                    )}
                  </div>
                  {sp.readyToAdopt === false && (sp.pendingCollisionsCount ?? 0) > 0 && (
                    <div className="mt-1 inline-flex items-center gap-1 rounded border border-warning/40 bg-warning/10 px-1.5 py-0.5 font-mono text-[10.5px] text-warning">
                      <span>整理中 · 尚有 {sp.pendingCollisionsCount} 处临时重叠待收尾消除</span>
                    </div>
                  )}
                  {sp.copperSummary && (
                    <div className="mt-1 inline-flex items-center gap-1 rounded border border-success/35 bg-success/10 px-1.5 py-0.5 font-mono text-[10.5px] text-success">
                      <Route size={10.5} />
                      <span>
                        M4b 铜线 {sp.copperSummary.proposedCount} 段可直连
                        {sp.copperSummary.unsupportedCount > 0
                          ? ` · 待处理 ${sp.copperSummary.unsupportedCount}`
                          : ""}
                      </span>
                    </div>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={sp.readyToAdopt === false}
                      title={sp.readyToAdopt === false ? "等待 Agent 收尾消除全部临时重叠后即可一键采纳" : undefined}
                      onClick={() => onApplyProposal(sp, true)}
                      className="btn-press inline-flex items-center gap-1 rounded-lg bg-success px-2.5 py-1 text-[11px] font-medium text-primary-fg transition hover:brightness-110 disabled:opacity-45"
                    >
                      <Route size={11} />
                      <span>采纳{(sp.stepCount ?? 1) > 1 ? `全部 ${sp.stepCount} 步` : ""}并补引线</span>
                    </button>
                    <button
                      type="button"
                      disabled={sp.readyToAdopt === false}
                      title={sp.readyToAdopt === false ? "等待 Agent 收尾消除全部临时重叠后即可一键采纳" : undefined}
                      onClick={() => onApplyProposal(sp, false)}
                      className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2 py-1 text-[11px] text-fg transition hover:bg-raised disabled:opacity-45"
                    >
                      <Check size={11} />
                      <span>仅采纳摆件</span>
                    </button>
                    {onDismissProposal && (
                      <button
                        type="button"
                        onClick={() => onDismissProposal(sp.id)}
                        className="rounded-lg px-1.5 py-1 text-[11px] text-fg-muted hover:bg-raised hover:text-fg"
                      >
                        忽略
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {(error || report?.summary) && (
        <div
          role="status"
          className={cn(
            "mt-2 rounded-lg border px-2.5 py-1.5 text-[12px] leading-relaxed",
            error
              ? "border-danger/30 bg-danger/10 text-danger-soft"
              : "border-line bg-panel/75 text-fg-secondary",
          )}
        >
          {error || report?.summary}
        </div>
      )}

      {report && (
        <div className="mt-2.5 space-y-2">
          <div className="flex items-center gap-1.5 font-mono text-[10.5px] text-fg-muted">
            <Cpu size={11.5} className="shrink-0 text-accent" />
            <span className="truncate">{report.model}</span>
            <span className="text-fg-faint">·</span>
            <span className="shrink-0">{report.attempts.length} 次试放</span>
            {!proposal && <span className="text-warning">· 无可试放建议</span>}
          </div>

          {proposal && (
            <div className="rounded-xl border border-accent/25 bg-panel/85 p-2.5">
              {choices.length > 1 && (
                <div className="mb-2 flex flex-wrap gap-1.5">
                  {choices.map((p, index) => (
                    <button
                      key={index}
                      type="button"
                      aria-pressed={index === selected}
                      title={agentEditLabel(p.edit)}
                      onClick={() => onSelect(index)}
                      className={cn(
                        "rounded-md border px-2 py-1 font-mono text-[11px]",
                        index === selected
                          ? "border-accent/40 bg-accent/15 text-accent"
                          : "border-line bg-raised text-fg-muted hover:bg-active",
                      )}
                    >
                      {index + 1} · {p.edit.kind === "batch" ? `组合 ${p.edit.edits.length} 步` : p.edit.ref}
                    </button>
                  ))}
                </div>
              )}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-mono text-[12px] font-semibold text-fg">
                    Agent 建议 · {agentEditLabel(proposal.edit)}
                  </div>
                  <p className="mt-0.5 text-[11.5px] leading-relaxed text-fg-subtle">
                    {proposal.reason}
                  </p>
                </div>
              </div>

              {proposal.warning && (
                <p className="mt-2 rounded-md bg-warning/10 px-2 py-1 text-[11.5px] text-warning">
                  脚本提示 · {proposal.warning}。仅为预估，仍可采纳。
                </p>
              )}

              {/* Structured Baseline -> Proposed Metrics Delta Grid */}
              <div className="mt-2.5 grid grid-cols-2 gap-1.5">
                {deltas.map((d) => (
                  <div
                    key={d.key}
                    className={cn(
                      "flex items-center justify-between gap-1 rounded-lg border px-2 py-1 font-mono text-[10.5px] tabular-nums",
                      d.trend === "improved"
                        ? "border-success/30 bg-success/10 text-success"
                        : d.trend === "regressed"
                          ? "border-warning/30 bg-warning/10 text-warning"
                          : "border-line/80 bg-app/60 text-fg-muted",
                    )}
                  >
                    <span className="font-sans text-[10.5px] text-fg-secondary">{d.label}</span>
                    <span>
                      {d.before} → {d.after}
                    </span>
                  </div>
                ))}
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  aria-pressed={showingProposal}
                  onClick={onToggleView}
                  className={cn(
                    "btn-press inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition",
                    showingProposal
                      ? "border-accent/40 bg-accent/15 text-accent"
                      : "border-line-strong bg-raised text-fg hover:bg-active",
                  )}
                >
                  <Eye size={11.5} />
                  <span>{showingProposal ? "看原案" : "看建议"}</span>
                </button>
                {showingProposal && (
                  <button
                    type="button"
                    onClick={() => onAccept(proposal.edit)}
                    className="btn-press inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
                  >
                    <Check size={11.5} />
                    <span>{isDemo ? "应用到演示预览" : "采纳到预览"}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onDismiss}
                  className="btn-press inline-flex items-center gap-1 rounded-lg border border-line bg-panel px-2 py-1 text-[11.5px] text-fg-muted transition hover:bg-raised hover:text-fg"
                >
                  <X size={11.5} />
                  <span>保留原案</span>
                </button>
              </div>
            </div>
          )}

          {report.attempts.length > 0 && (
            <details className="rounded-lg border border-line/80 bg-panel/55 px-2.5 py-1.5 text-[11.5px] text-fg-muted">
              <summary className="cursor-pointer font-medium text-fg-secondary">
                试排记录（{report.attempts.length}）
              </summary>
              <div className="mt-2 space-y-1.5">
                {report.attempts.map((a, i) => (
                  <div
                    key={i}
                    className="rounded-md border border-line/60 bg-app/55 px-2 py-1.5 text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2 font-mono">
                      <span className="font-medium text-fg">{agentEditLabel(a.edit)}</span>
                      <span
                        className={cn(
                          "rounded px-1.5 py-px text-[10px]",
                          a.status === "改善"
                            ? "bg-success/15 text-success"
                            : "bg-raised text-fg-subtle",
                        )}
                      >
                        {a.status}
                      </span>
                    </div>
                    <p className="mt-0.5 text-fg-subtle">{a.reason}</p>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}
