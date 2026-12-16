"use client";

import { useState } from "react";
import { ArrowRight, ChevronDown, ChevronUp, Cpu, Crosshair, LockKeyhole, Scan } from "lucide-react";
import {
  chooseReview,
  editWarnings,
  feedLabel,
  pairNotes,
  poseLabel,
  priorityLabel,
  reliefLabel,
  routeSummary,
  type AgentReport,
  type Approval,
  type ChatPcbProposalItem,
  type Choice,
  type Ownership,
  type PcbLayoutSessionState,
  type PlacementEdit,
  type Review,
  type Scope,
} from "@/lib/eda/pcb-layout";
import type {
  PcbConstraintItem,
  PcbCopperPreview,
  PcbCopperSegment,
  PcbEvidenceItem,
  PcbInspectorTab,
} from "@/lib/eda/pcb-workbench";
import { cn } from "@/lib/utils";
import { PcbAgentTrialCard } from "./PcbAgentTrialCard";
import { PcbAssemblyEditor } from "./PcbAssemblyEditor";
import { PcbRoutesCopperTab } from "./PcbRoutesCopperTab";
import { PcbScopeEvidenceTab } from "./PcbScopeEvidenceTab";

export function PcbInspector({
  approval,
  review,
  details,
  scope,
  links,
  included,
  choice,
  panel,
  active,
  stage,
  isDemo,
  isTrialView,
  agentRunning,
  agentReport,
  selectedProposal,
  onSelectProposal,
  agentError,
  evidence,
  constraints,
  copperSegments,
  copper,
  copperMessage,
  copperLoading,
  onRefreshCopper,
  onSelectChoice,
  onToggleRelief,
  onSelectPanel,
  onHighlight,
  onFocusNet,
  onToggleOwnership,
  onClearance,
  onRestoreClearance,
  onRunAgent,
  onToggleAgentView,
  onAcceptAgent,
  onDismissAgent,
  layoutSession,
  sessionProposals,
  onStartLayoutSession,
  onStopLayoutSession,
  onApplyChatProposal,
  onDismissChatProposal,
}: {
  approval: Approval;
  review: Review;
  details: Review;
  scope?: Scope;
  links: Ownership[];
  included: number;
  choice: Choice;
  panel: PcbInspectorTab;
  active: string;
  stage: string;
  isDemo: boolean;
  isTrialView: boolean;
  agentRunning: boolean;
  agentReport?: AgentReport;
  selectedProposal: number;
  onSelectProposal: (index: number) => void;
  agentError?: string;
  evidence: PcbEvidenceItem[];
  constraints: PcbConstraintItem[];
  copperSegments: PcbCopperSegment[];
  copper?: PcbCopperPreview;
  copperMessage?: string;
  copperLoading?: boolean;
  onRefreshCopper?: () => void;
  onSelectChoice: (choice: Choice) => void;
  onToggleRelief: () => void;
  onSelectPanel: (tab: PcbInspectorTab) => void;
  onHighlight: (ref: string) => void;
  onFocusNet: (net: string) => void;
  onToggleOwnership: (ref: string, group?: true) => void;
  onClearance: (ref: string, edges: number[]) => void;
  onRestoreClearance: () => void;
  onRunAgent: () => void;
  onToggleAgentView: () => void;
  onAcceptAgent: (edit: PlacementEdit) => void;
  onDismissAgent: () => void;
  layoutSession?: PcbLayoutSessionState | null;
  sessionProposals?: ChatPcbProposalItem[];
  onStartLayoutSession?: () => void;
  onStopLayoutSession?: () => void;
  onApplyChatProposal?: (proposal: ChatPcbProposalItem, openCopper?: boolean) => void;
  onDismissChatProposal?: (id: string) => void;
}) {
  const [skippedOpen, setSkippedOpen] = useState(false);
  const canAgent =
    (isDemo || (Boolean(approval.ticket) && approval.editDepth !== undefined)) &&
    choice !== "translation" &&
    review.moves.length > 0 &&
    stage === "ready";

  const routeUnresolved = (details.routes ?? []).filter((r) => Boolean(r.reason)).length;
  const copperPending = copperSegments.filter((s) => s.status === "unsupported").length;
  const copperProposed = copperSegments.filter((s) => s.status === "proposed").length;
  const activeTabId: PcbInspectorTab = panel === "skipped" ? "scope" : panel;
  // 3 plain-Chinese workflow tabs replacing cryptic 拟放 / 归属 / 引线 / 保留
  const tabDefs: ReadonlyArray<{ id: PcbInspectorTab; label: string; count?: number; warn?: boolean }> = [
    {
      id: "scope",
      label: "1. 范围",
      count: links.length > 0 ? links.length : review.skipped.length || undefined,
    },
    { id: "plan", label: "2. 摆件", count: review.moves.length },
    {
      id: "routes",
      label: "3. 走线",
      count: copper ? copperPending || copperProposed : routeUnresolved || details.routes?.length,
      warn: copper ? copperPending > 0 : routeUnresolved > 0,
    },
  ];

  return (
    <aside className="glass-sidebar flex min-h-0 w-full flex-col border-t border-line md:w-[356px] md:shrink-0 md:border-l md:border-t-0 lg:w-[392px]">
      {/* Anchor header */}
      <div className="border-b border-line px-4 pb-3 pt-3.5">
        <div className="flex items-center gap-2">
          <Cpu size={17} className="shrink-0 text-accent" />
          <b className="font-mono text-[15px] font-semibold text-fg">
            {review.anchor.ref}
            {review.anchor.dnp && " · DNP"}
          </b>
          {review.anchor.name && (
            <span
              title={review.anchor.name}
              className="min-w-0 flex-1 truncate text-[12px] text-fg-secondary"
            >
              {review.anchor.name}
            </span>
          )}
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-line bg-active/80 px-2 py-0.5 text-[10.5px] font-medium text-fg-muted">
            <LockKeyhole size={10.5} />
            固定主件
          </span>
        </div>
        {scope && (
          <p className="mt-1 text-[11px] text-fg-subtle">
            {scope.single ? "单选 · 遍历直连外围" : "框选 · 仅整理所选器件"}
            {scope.outline && " · 已忽略板框"}
          </p>
        )}

        {/* Plan comparison toggle */}
        {approval.translation && (
          <div className="mt-2.5 grid grid-cols-2 gap-1.5" role="group" aria-label="摆放方案">
            {(["best", "translation"] as const).map((key) => {
              const option = chooseReview(approval, key);
              const sum = option.moves.reduce((n, m) => n + m.mm, 0);
              const pressed = choice === key || (key === "best" && choice === "before");
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={pressed}
                  disabled={stage !== "ready"}
                  title="同一选区，各方案目标脚中心距之和，不是实际走线长度"
                  onClick={() => onSelectChoice(key)}
                  className={cn(
                    "btn-press flex flex-col items-start rounded-xl border px-2.5 py-1.5 text-left transition disabled:opacity-50",
                    pressed
                      ? "border-success/45 bg-success/10 text-success"
                      : "border-line bg-raised/70 text-fg-secondary hover:border-line-strong hover:text-fg",
                  )}
                >
                  <span className="text-[12px] font-medium">
                    {key === "translation"
                      ? "仅平移"
                      : approval.editDepth
                        ? "已微调"
                        : poseLabel(option)}
                  </span>
                  <span className="font-mono text-[10.5px] tabular-nums text-fg-muted">
                    {option.moves.length} 件 · Σ {sum.toFixed(2)} mm
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* 3 Plain-Chinese Workflow Tabs */}
        <div
          className="mt-2.5 grid grid-cols-3 gap-1 rounded-xl border border-line bg-app/75 p-0.5"
          role="tablist"
          aria-label="局部布局步骤"
        >
          {tabDefs.map((tab) => {
            const activeTab = activeTabId === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab}
                onClick={() => onSelectPanel(tab.id)}
                className={cn(
                  "btn-press flex items-center justify-center gap-1 rounded-lg px-1.5 py-1 text-[11.5px] font-medium transition",
                  activeTab
                    ? "bg-active text-fg shadow-[0_1px_2px_var(--pinion-shadow-color)]"
                    : "text-fg-muted hover:text-fg",
                )}
              >
                <span className="truncate">{tab.label}</span>
                {tab.count !== undefined && (
                  <span
                    className={cn(
                      "rounded-full px-1 font-mono text-[9.5px] tabular-nums",
                      tab.warn
                        ? "bg-danger/15 text-danger"
                        : activeTab
                          ? "bg-panel/80 text-fg-secondary"
                          : "bg-raised text-fg-subtle",
                    )}
                  >
                    {tab.count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Inspector Body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {panel === "plan" && (
          <div>
            {canAgent && (
              <PcbAgentTrialCard
                running={agentRunning}
                report={agentReport}
                selected={selectedProposal}
                onSelect={onSelectProposal}
                error={agentError}
                showingProposal={isTrialView}
                isDemo={isDemo}
                onRun={onRunAgent}
                onToggleView={onToggleAgentView}
                onAccept={onAcceptAgent}
                onDismiss={onDismissAgent}
                layoutSession={layoutSession}
                sessionProposals={sessionProposals}
                onStartSession={onStartLayoutSession}
                onStopSession={onStopLayoutSession}
                onApplyProposal={onApplyChatProposal}
                onDismissProposal={onDismissChatProposal}
              />
            )}

            {/* Quick route summary strip */}
            {details.access && (
              <div className="border-b border-line px-4 py-2.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <b className="font-medium text-fg">
                    {details !== review && "试放 · "}
                    {details.routes
                      ? routeSummary(details.routes)
                      : `直连遮挡 ${details.access.blocked.length} · 飞线交叉 ${details.access.crossings}`}
                  </b>
                  <button
                    type="button"
                    onClick={() => onSelectPanel("routes")}
                    className="text-[11px] font-medium text-accent hover:underline"
                  >
                    引线详情 →
                  </button>
                </div>
                {editWarnings(details) && (
                  <p className="mt-1 text-[11.5px] text-warning">{editWarnings(details)}</p>
                )}
              </div>
            )}

            {/* Relief toggle */}
            {approval.relief && choice !== "translation" && (
              <div
                className="border-b border-line px-4 py-2.5 text-[12px]"
                onMouseEnter={() => onHighlight(approval.relief!.ref)}
                onMouseLeave={() => onHighlight("")}
              >
                <button
                  type="button"
                  aria-pressed={choice === "best"}
                  disabled={stage !== "ready"}
                  onClick={onToggleRelief}
                  className="btn-press rounded-lg border border-line-strong bg-raised px-2.5 py-1 text-[11.5px] font-medium text-fg transition hover:bg-active disabled:opacity-50"
                >
                  {approval.relief.ref} ·{" "}
                  {choice === "before" ? "让位前，点击试让位" : "已让位，点击还原"}
                </button>
                <p className="mt-1 text-[11.5px] text-fg-muted">{reliefLabel(approval.relief)}</p>
              </div>
            )}

            {/* Feeds & pair notes */}
            {details.feeds?.map((f) => (
              <div
                key={f.ref}
                data-active={active === f.ref}
                onMouseEnter={() => onHighlight(f.ref)}
                onMouseLeave={() => onHighlight("")}
                className={cn(
                  "border-b border-line px-4 py-2 text-[11.5px]",
                  active === f.ref && "bg-success/[0.08] shadow-[inset_2px_0_0_var(--pinion-success)]",
                )}
              >
                <div className={cn("font-medium", f.side ? "text-fg-secondary" : "text-warning")}>
                  {feedLabel(f)}
                </div>
                {f.reason && <p className="mt-0.5 text-fg-muted">{f.reason}</p>}
              </div>
            ))}

            {pairNotes(details).map((note, i) => (
              <div key={note} className="border-b border-line px-4 py-2 text-[11.5px]">
                <span
                  className={
                    i >= (details.channels?.length ?? 0)
                      ? "font-medium text-warning"
                      : "text-fg-muted"
                  }
                >
                  {note}
                </span>
              </div>
            ))}

            {/* Target pin moves */}
            <div className="sticky top-0 z-10 flex items-center justify-between bg-raised/90 px-4 py-1.5 text-[11px] font-medium text-fg-muted backdrop-blur-sm">
              <span>{review.moves.length > 0 ? "目标引脚" : "暂无拟放器件，请查看归属或保留原因"}</span>
              {review.moves.length > 0 && <span>中心距</span>}
            </div>
            <div className="divide-y divide-line/60">
              {details.moves.map((m) => (
                <div
                  key={m.ref}
                  data-active={active === m.ref}
                  onMouseEnter={() => onHighlight(m.ref)}
                  onMouseLeave={() => onHighlight("")}
                  className={cn(
                    "px-4 py-2.5 text-[12.5px] transition",
                    active === m.ref
                      ? "bg-success/[0.08] shadow-[inset_2px_0_0_var(--pinion-success)]"
                      : "hover:bg-raised/45",
                  )}
                >
                  <div className="flex items-center gap-1.5 font-mono">
                    <b className="text-fg">
                      {m.ref}.{m.pin}
                      {m.dnp && " · DNP"}
                    </b>
                    <ArrowRight size={12} className="shrink-0 text-fg-subtle" />
                    <span className="text-fg-secondary">
                      {review.anchor.ref}.{m.target}
                    </span>
                    <span className="ml-auto shrink-0 text-[11.5px] tabular-nums text-success">
                      {m.mm.toFixed(2)} mm
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-fg-muted">
                    {m.to !== undefined && (
                      <span className="rounded bg-warning/12 px-1.5 py-px font-mono text-[10.5px] font-semibold text-warning">
                        {m.from}° → {m.to}°
                      </span>
                    )}
                    <span className="font-mono">{m.net}</span>
                  </div>
                  {details.priorities
                    ?.filter((p) => p.ref === m.ref)
                    .map((p) => (
                      <p key={p.ref} className="mt-1 text-[11px] text-fg-muted">
                        <strong className={p.met ? "text-fg-secondary" : "text-warning"}>
                          {priorityLabel(p)}
                        </strong>{" "}
                        · {p.reason}
                      </p>
                    ))}
                </div>
              ))}
            </div>
          </div>
        )}

        {panel === "scope" && !isDemo && (
          <>
            <PcbAssemblyEditor review={review} onApply={onClearance}
              change={approval.clearanceChange} onRestore={onRestoreClearance}
              disabled={stage !== "ready" || !approval.ticket || !!approval.editDepth || choice !== "best"} />
            {(!!approval.editDepth || choice !== "best") && (
              <p className="px-3.5 py-2 text-[11.5px] text-warning">
                请先回到拟放的推荐方案并重置微调，再设置留空。
              </p>
            )}
          </>
        )}
        {(panel === "scope" || panel === "skipped") && (
          <div>
            <PcbScopeEvidenceTab
              anchorRef={review.anchor.ref}
              scope={scope}
              links={links}
              included={included}
              editDepth={approval.editDepth ?? 0}
              canToggle={!isDemo && stage === "ready"}
              evidence={evidence}
              constraints={constraints}
              onHighlight={onHighlight}
              onToggle={onToggleOwnership}
            />
            {review.skipped.length > 0 && (
              <div className="border-t border-line">
                <button
                  type="button"
                  onClick={() => setSkippedOpen((v) => !v)}
                  className="flex w-full items-center justify-between bg-raised/85 px-4 py-2 text-left text-[11.5px] font-medium text-fg-muted transition hover:text-fg"
                >
                  <span>未纳入调整的器件及原因（{review.skipped.length} 件）</span>
                  {skippedOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
                {(skippedOpen || panel === "skipped") && (
                  <div className="divide-y divide-line/60 border-t border-line/60">
                    {review.skipped.map((s, i) => (
                      <div key={i} className="px-4 py-2 text-[12px]">
                        <b className="font-mono text-fg">{s.ref}</b>
                        <p className="mt-0.5 text-[11.5px] text-fg-muted">{s.reason}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {panel === "routes" && (
          <PcbRoutesCopperTab
            details={details}
            isHoverPreview={details !== review}
            copperSegments={copperSegments}
            copper={copper}
            copperMessage={copperMessage}
            copperLoading={copperLoading}
            onRefreshCopper={onRefreshCopper}
            onFocusNet={onFocusNet}
          />
        )}
      </div>

      {/* Physical rule baseline */}
      <div className="border-t border-line bg-panel/70 px-4 py-2.5 text-[11px] text-fg-muted">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono tabular-nums text-fg-secondary">
          <span className="inline-flex items-center gap-1">
            <Scan size={12} className="text-success" />
            间距 ≥ {review.gap.toFixed(2)} mm
          </span>
          <span className="inline-flex items-center gap-1">
            <Crosshair size={12} className="text-success" />
            板边 {review.edge.toFixed(2)} mm
          </span>
        </div>
        <p className="mt-1 text-[10.5px] text-fg-subtle">
          {review.silkDeferred
            ? "位号仅作标注，丝印待布局布线后整理 · 仅作布局预检，不替代官方 DRC"
            : "仅作布局预检，不替代官方 DRC"}
        </p>
      </div>
    </aside>
  );
}
