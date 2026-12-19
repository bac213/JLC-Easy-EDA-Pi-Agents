"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircuitBoard,
  ExternalLink,
  FileCheck2,
  FolderOpen,
  Plus,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import {
  inferSessionDomain,
  normalizePcbRole,
  type AgentRole,
  type SessionListItem,
} from "@/lib/control/types";
import type {
  PcbWorkflowStage,
  PcbWorkflowStageId,
  PcbWorkflowStatusSnapshot,
} from "@/lib/eda/pcb-workflow";
import { cn } from "@/lib/utils";

function normalizeCwd(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").toLowerCase();
}

const STAGE_NUMS = ["①", "②", "③", "④", "⑤"] as const;

export function PcbWorkflowGuideBar({
  cwd,
  sessions,
  activeSessionId,
  activeRole,
  onOpenSession,
  onCreateRoleSession,
  initialSnapshot = null,
}: {
  cwd: string;
  sessions: SessionListItem[];
  activeSessionId: string | null;
  activeRole?: string | null;
  onOpenSession: (id: string) => void;
  onCreateRoleSession: (role: AgentRole) => void;
  initialSnapshot?: PcbWorkflowStatusSnapshot | null;
}) {
  const [snapshot, setSnapshot] = useState<PcbWorkflowStatusSnapshot | null>(initialSnapshot);
  const [loading, setLoading] = useState(false);
  const [selectedStageId, setSelectedStageId] = useState<PcbWorkflowStageId | null>(null);
  const [expanded, setExpanded] = useState(true);

  const fetchStatus = useCallback(async (targetCwd: string) => {
    if (!targetCwd.trim()) return;
    setLoading(true);
    try {
      const res = await fetch(
        `/api/eda/pcb/workflow-status?cwd=${encodeURIComponent(targetCwd)}`,
        { cache: "no-store" },
      );
      if (!res.ok) return;
      const data = (await res.json()) as PcbWorkflowStatusSnapshot & { ok?: boolean };
      if (data?.ok === true && Array.isArray(data.stages)) {
        setSnapshot(data);
      }
    } catch {
      /* keep last known snapshot on transient error */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialSnapshot && normalizeCwd(initialSnapshot.cwd) === normalizeCwd(cwd)) {
      return;
    }
    let cancelled = false;
    async function run() {
      if (!cwd.trim()) return;
      try {
        const res = await fetch(
          `/api/eda/pcb/workflow-status?cwd=${encodeURIComponent(cwd)}`,
          { cache: "no-store" },
        );
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as PcbWorkflowStatusSnapshot & { ok?: boolean };
        if (!cancelled && data?.ok === true && Array.isArray(data.stages)) {
          setSnapshot(data);
        }
      } catch {
        /* ignore transient */
      }
    }
    void run();
    return () => {
      cancelled = true;
    };
  }, [cwd, activeSessionId, initialSnapshot]);

  const workspacePcbSessions = useMemo(() => {
    const key = normalizeCwd(cwd);
    return sessions
      .filter((s) => inferSessionDomain(s) === "pcb" && normalizeCwd(s.cwd) === key)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }, [sessions, cwd]);

  const normalizeGuideRole = (raw?: string | null): AgentRole | null => {
    const pcb = normalizePcbRole(raw);
    if (pcb) return pcb === "pcb_handoff" ? "audit" : pcb;
    const v = (raw ?? "").trim().toLowerCase();
    return v === "audit" ? "audit" : null;
  };
  const currentRole = normalizeGuideRole(activeRole);

  if (!snapshot) return null;

  const focusedStage: PcbWorkflowStage =
    snapshot.stages.find((s) => s.id === selectedStageId) ??
    snapshot.stages.find((s) => s.id === snapshot.recommendedStage) ??
    snapshot.stages[0];

  const matchingSession = workspacePcbSessions.find(
    (s) => normalizeGuideRole(s.agentRole) === normalizeGuideRole(focusedStage.role),
  );
  const isAlreadyInFocusedRole = currentRole !== null && currentRole === normalizeGuideRole(focusedStage.role);

  return (
    <section
      aria-label="PCB 五阶段工作流引导"
      className="shrink-0 border-b border-line bg-panel/80 backdrop-blur-md"
    >
      {/* Compact stage pill strip */}
      <div className="flex flex-wrap items-center gap-1.5 px-3 py-1.5">
        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-success/30 bg-success/10 px-2 py-0.5 text-[11px] font-semibold text-success">
          <CircuitBoard size={12} />
          <span>PCB 五阶段</span>
          <span className="font-mono tabular-nums opacity-85">
            {snapshot.completedCount}/5
          </span>
        </span>

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {snapshot.stages.map((stage, idx) => {
            const focused = stage.id === focusedStage.id && expanded;
            const roleActive = currentRole === stage.role;
            return (
              <div key={stage.id} className="flex items-center gap-1">
                {idx > 0 && (
                  <ChevronRight size={11} className="hidden text-fg-subtle sm:inline" />
                )}
                <button
                  type="button"
                  onClick={() => {
                    if (selectedStageId === stage.id && expanded) {
                      setExpanded(false);
                    } else {
                      setSelectedStageId(stage.id);
                      setExpanded(true);
                    }
                  }}
                  title={`${stage.title} · ${stage.roleLabel}（${stage.artifactPath}）`}
                  className={cn(
                    "btn-press inline-flex items-center gap-1 rounded-lg border px-2 py-0.5 text-[11px] font-medium transition",
                    stage.status === "done"
                      ? "border-success/30 bg-success/10 text-success hover:bg-success/15"
                      : stage.status === "recommended"
                        ? "border-accent/40 bg-accent/12 text-accent hover:bg-accent/20"
                        : "border-line bg-raised/50 text-fg-muted hover:bg-raised hover:text-fg",
                    focused && "ring-1 ring-accent/60",
                    roleActive && !focused && "border-line-strong",
                  )}
                >
                  {stage.status === "done" ? (
                    <CheckCircle2 size={11} className="shrink-0" />
                  ) : (
                    <span className="font-mono text-[10.5px]">
                      {STAGE_NUMS[stage.index - 1]}
                    </span>
                  )}
                  <span>{stage.title}</span>
                  {stage.id === "local_layout" && (stage.artifactCount ?? 0) > 0 && (
                    <span className="rounded bg-success/15 px-1 font-mono text-[9.5px] tabular-nums">
                      {stage.artifactCount}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          {snapshot.v4Runtime?.rustCoreReady && (
            <span
              title="V4 Rust 布局与 3D 走线引擎已就绪"
              className="hidden rounded-md border border-success/30 bg-success/10 px-1.5 py-0.5 text-[10px] font-medium text-success xl:inline-flex"
            >
              Rust 核就绪
            </span>
          )}
          {snapshot.v4Runtime?.neuralReady && (
            <span
              title="V4 神经推理引擎已就绪"
              className="hidden rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10px] font-medium text-accent xl:inline-flex"
            >
              神经引擎就绪
            </span>
          )}
          {snapshot.v4Runtime?.gatePhase && (
            <span
              title={`V4 PCB 门禁当前阶段：${snapshot.v4Runtime.gatePhase}`}
              className="hidden rounded-md border border-line bg-panel px-1.5 py-0.5 font-mono text-[10px] text-fg-muted 2xl:inline-flex"
            >
              {snapshot.v4Runtime.gatePhase}
            </span>
          )}
          {snapshot.hasConstraints && (
            <span
              title="当前工作区存在 .eda-agent/pcb-constraints.yaml（持久化锁定/留空约束）"
              className="hidden rounded-md border border-warning/35 bg-warning/10 px-1.5 py-0.5 text-[10px] font-medium text-warning lg:inline-flex"
            >
              含板级约束
            </span>
          )}
          <button
            type="button"
            onClick={() => void fetchStatus(cwd)}
            disabled={loading}
            title="刷新各阶段交付物进度"
            className="btn-press rounded-lg p-1 text-fg-muted transition hover:bg-raised hover:text-fg disabled:opacity-50"
          >
            <RefreshCw size={12} className={loading ? "animate-spin" : undefined} />
          </button>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            className="btn-press inline-flex items-center gap-1 rounded-lg border border-line bg-raised/50 px-2 py-0.5 text-[11px] text-fg-muted transition hover:bg-raised hover:text-fg"
          >
            <span>{expanded ? "收起指引" : "展开指引"}</span>
            {expanded ? <ChevronUp size={11.5} /> : <ChevronDown size={11.5} />}
          </button>
        </div>
      </div>

      {/* Expandable 1-line human/agent guidance card */}
      {expanded && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/70 bg-raised/35 px-3 py-2 text-[11.5px]">
          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="inline-flex items-center gap-1 font-semibold text-fg">
                {focusedStage.status === "recommended" && (
                  <Sparkles size={11.5} className="text-accent" />
                )}
                <span>
                  阶段 {focusedStage.index} · {focusedStage.title}
                </span>
              </span>
              <span className="rounded-md border border-line bg-panel px-1.5 py-px text-[10.5px] text-fg-muted">
                负责角色：{focusedStage.roleLabel}
              </span>
              <span
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-1.5 py-px font-mono text-[10px]",
                  focusedStage.exists
                    ? "border-success/30 bg-success/10 text-success"
                    : "border-line bg-panel/70 text-fg-subtle",
                )}
              >
                <FileCheck2 size={10.5} />
                {focusedStage.exists
                  ? focusedStage.id === "local_layout"
                    ? `已记录 ${focusedStage.artifactCount ?? 0} 个模块`
                    : `已生成 ${focusedStage.artifactPath}`
                  : `待生成 ${focusedStage.artifactPath}`}
              </span>
            </div>
            <p className="text-fg-muted">
              <span className="font-medium text-fg">你这一步：</span>
              {focusedStage.humanAction}
              <span className="ml-2 hidden text-fg-subtle xl:inline">
                （Agent 职责：{focusedStage.agentTask}）
              </span>
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {focusedStage.opensWorkbench ? (
              <>
                <a
                  href="/pcb-layout"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
                >
                  <CircuitBoard size={12} />
                  <span>打开局部布局工作台</span>
                  <ExternalLink size={11} />
                </a>
                {matchingSession && matchingSession.id !== activeSessionId ? (
                  <button
                    type="button"
                    onClick={() => onOpenSession(matchingSession.id)}
                    className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg transition hover:bg-raised"
                  >
                    <FolderOpen size={11.5} />
                    <span>切到局部对话</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onCreateRoleSession(focusedStage.role)}
                    className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2.5 py-1 text-[11.5px] font-medium text-fg transition hover:bg-raised"
                  >
                    <Plus size={11.5} />
                    <span>新建局部对话</span>
                  </button>
                )}
              </>
            ) : matchingSession && matchingSession.id !== activeSessionId ? (
              <>
                <button
                  type="button"
                  onClick={() => onOpenSession(matchingSession.id)}
                  className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
                >
                  <span>切到「{focusedStage.roleLabel}」会话</span>
                  <ArrowRight size={11.5} />
                </button>
                <button
                  type="button"
                  onClick={() => onCreateRoleSession(focusedStage.role)}
                  className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2 py-1 text-[11.5px] font-medium text-fg-muted transition hover:bg-raised hover:text-fg"
                >
                  <Plus size={11.5} />
                  <span>新建</span>
                </button>
              </>
            ) : isAlreadyInFocusedRole ? (
              <>
                <span className="inline-flex items-center gap-1 rounded-lg border border-success/30 bg-success/10 px-2.5 py-1 text-[11px] font-medium text-success">
                  <CheckCircle2 size={11.5} />
                  <span>已在当前阶段会话中</span>
                </span>
                <button
                  type="button"
                  onClick={() => onCreateRoleSession(focusedStage.role)}
                  className="btn-press inline-flex items-center gap-1 rounded-lg border border-line-strong bg-panel px-2 py-1 text-[11px] font-medium text-fg-muted transition hover:bg-raised hover:text-fg"
                >
                  <Plus size={11.5} />
                  <span>另起会话</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => onCreateRoleSession(focusedStage.role)}
                className="btn-press inline-flex items-center gap-1.5 rounded-lg bg-primary px-2.5 py-1 text-[11.5px] font-medium text-primary-fg transition hover:bg-primary-hover"
              >
                <Plus size={12} />
                <span>{focusedStage.ctaLabel}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
