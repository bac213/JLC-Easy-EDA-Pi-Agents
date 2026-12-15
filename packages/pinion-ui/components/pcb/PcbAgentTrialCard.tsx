"use client";

import { Check, Cpu, Eye, LoaderCircle, Sparkles, X } from "lucide-react";
import { agentEditLabel, trialChoices, type AgentReport, type PlacementEdit } from "@/lib/eda/pcb-layout";
import { computeAgentMetricDeltas } from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";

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
}) {
  const choices = trialChoices(report);
  const proposal = choices[selected];
  const deltas = report && proposal ? computeAgentMetricDeltas(report.baseline, proposal.metrics) : [];

  return (
    <div className="border-b border-line bg-accent/[0.045] px-3.5 py-3 text-[12.5px]">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={running}
          onClick={onRun}
          className="btn-press inline-flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent/12 px-2.5 py-1 text-[12px] font-medium text-accent transition hover:bg-accent/20 disabled:opacity-50"
        >
          {running ? <LoaderCircle size={13} className="animate-spin" /> : <Sparkles size={13} />}
          <span>{running ? "试排中…" : isDemo ? "模拟 Agent 试排" : "Agent 试排"}</span>
        </button>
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
      {!running && !report && !error && (
        <p className="mt-2 text-[11.5px] leading-relaxed text-fg-subtle">
          点击后将局部器件、网络与引线发给「PCB 局部布局 (pcb_layout)」角色模型（支持视觉时附局部渲染图），在当前基线上独立复核。
        </p>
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
