import { control } from "@/lib/control";
import { getLiveClient, subscribe } from "@/lib/pi/manager";
import type { PiEvent } from "@/lib/pi/types";

export type CallbackSubsessionRole =
  | "selection"
  | "script"
  | "audit"
  | "pcb_handoff"
  | "pcb_floorplan"
  | "pcb_layout"
  | "pcb_review";

export interface PcbPendingModuleHint {
  moduleId: string;
  status?: string;
  dispatchEpoch?: number;
  archetype?: string;
}

export interface PcbDispatchQueueHint {
  id?: string;
  targetStage?: string;
  moduleId?: string;
  reason?: string;
}

export interface ArtifactCallbackPayload {
  childSessionId: string;
  childSessionName?: string;
  parentSessionId: string;
  taskId: string;
  role: CallbackSubsessionRole;
  summary?: string;
  newStatus?: string;
  circuitYamlPath?: string;
  designMdPath?: string;
  reportMdPath?: string;
  auditScope?: "page" | "project";
  targetPage?: string;
  verdict?: string;
  stats?: { components: number; dnp_components: number; nets: number; ports: number };
  planChanges?: string[];
  ports?: string[];
  warnings?: string[];
  /** V4 PCB stage relay metadata */
  gateAction?: string;
  gatePhase?: string;
  moduleId?: string;
  dispatchEpoch?: number;
  pendingModules?: PcbPendingModuleHint[];
  blockedModules?: string[];
  dispatchQueue?: PcbDispatchQueueHint[];
}

export interface ParentWakeupDeps {
  isChildLive?: (childId: string) => boolean;
  subscribeChild?: (childId: string, fn: (ev: PiEvent) => void) => () => void;
  getChildLastReply?: (childId: string) => Promise<string | null>;
  promptParent?: (parentId: string, message: string) => Promise<void>;
  fallbackDelayMs?: number;
}

interface PendingWakeup {
  cancel: () => void;
}

declare global {
  var __pinionPendingParentWakeups: Map<string, PendingWakeup> | undefined;
}

function pendingWakeupsMap(): Map<string, PendingWakeup> {
  if (!globalThis.__pinionPendingParentWakeups) {
    globalThis.__pinionPendingParentWakeups = new Map();
  }
  return globalThis.__pinionPendingParentWakeups;
}

export function extractAssistantExcerpt(messages: unknown[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role !== "assistant") continue;
    let text = "";
    if (typeof m.content === "string") {
      text = m.content;
    } else if (Array.isArray(m.content)) {
      text = m.content
        .filter((b): b is { type: string; text?: string } => Boolean(b && typeof b === "object"))
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
    }
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) {
      return clean.length > 320 ? `${clean.slice(0, 317)}...` : clean;
    }
  }
  return null;
}

export function buildParentWakeupPrompt(
  payload: ArtifactCallbackPayload,
  lastReplyExcerpt?: string | null,
): string {
  const isPcbCallback =
    payload.role === "pcb_handoff" ||
    payload.role === "pcb_floorplan" ||
    payload.role === "pcb_layout" ||
    payload.role === "pcb_review" ||
    (payload.role === "audit" && Boolean(payload.gateAction));

  const roleLabelMap: Record<CallbackSubsessionRole, string> = {
    selection: "选型子会话",
    script: "脚本施工子会话",
    audit: "审图审计子会话",
    pcb_handoff: "PCB 交接建档子会话",
    pcb_floorplan: "PCB 整板规划/干线子会话",
    pcb_layout: "PCB 局部调优子会话",
    pcb_review: "PCB 整体终审子会话",
  };
  const roleLabel = roleLabelMap[payload.role] ?? "子会话";

  const lines: string[] = [
    `【系统自动回调】${roleLabel}已完成交付并提交产物，现自动唤醒主会话进行验收与下游推进：`,
    payload.role === "audit" && !payload.gateAction
      ? `- 审计范围：${payload.auditScope === "project" ? "全工程整体审计" : `图页完工审计${payload.targetPage ? ` (${payload.targetPage})` : ""}`}`
      : isPcbCallback && payload.moduleId
        ? `- 模块 ID：${payload.moduleId}${payload.dispatchEpoch ? ` (dispatchEpoch=${payload.dispatchEpoch})` : ""}`
        : `- 任务 ID：${payload.taskId}`,
    `- 子会话：${payload.childSessionName ? `${payload.childSessionName} (${payload.childSessionId})` : payload.childSessionId}`,
    isPcbCallback
      ? `- PCB 门禁状态：action=${payload.gateAction ?? "milestone"} → phase=${payload.gatePhase ?? payload.newStatus ?? "updated"}`
      : payload.role === "audit"
        ? `- 审计结论：${payload.verdict ?? payload.newStatus ?? "pass_with_warnings"}`
        : `- 任务状态：${payload.newStatus ?? (payload.role === "selection" ? "selection_review" : "completed")}`,
  ];

  if (payload.pendingModules && payload.pendingModules.length > 0) {
    const formatted = payload.pendingModules
      .slice(0, 12)
      .map(
        (m) =>
          `${m.moduleId}${m.archetype ? `[${m.archetype}]` : ""}${m.status ? `:${m.status}` : ""}${m.dispatchEpoch ? `#e${m.dispatchEpoch}` : ""}`,
      )
      .join(", ");
    lines.push(`- 当前模块工单列表：${formatted}`);
  }
  if (payload.blockedModules && payload.blockedModules.length > 0) {
    lines.push(`- 出口受阻待返工模块：${payload.blockedModules.join(", ")}`);
  }
  if (payload.dispatchQueue && payload.dispatchQueue.length > 0) {
    lines.push(`- P4 终审建议回派队列（${payload.dispatchQueue.length} 项，须经人工勾选确认）：`);
    for (const item of payload.dispatchQueue.slice(0, 8)) {
      lines.push(
        `  - [${item.id ?? "?"}] ${item.targetStage ?? "p2_local_layout"}${item.moduleId ? ` / ${item.moduleId}` : ""}：${item.reason ?? "需局部返工"}`,
      );
    }
  }

  if (payload.reportMdPath) {
    lines.push(`- 审计报告：${payload.reportMdPath}`);
  }
  if (payload.circuitYamlPath) {
    lines.push(`- 蓝图文件：${payload.circuitYamlPath}`);
  }
  if (payload.designMdPath) {
    lines.push(`- 设计说明：${payload.designMdPath}`);
  }
  if (payload.stats) {
    const s = payload.stats;
    lines.push(
      `- 规模统计：器件 ${s.components} 颗（DNP ${s.dnp_components}），网络 ${s.nets} 条，对外端口 ${s.ports} 个`,
    );
  }
  if (payload.ports && payload.ports.length > 0) {
    lines.push(`- 对外端口：${payload.ports.join(", ")}`);
  }
  if (payload.planChanges && payload.planChanges.length > 0) {
    lines.push("- 子会话已由用户拍板的 plan_changes：");
    for (const ch of payload.planChanges.slice(0, 8)) {
      lines.push(`  - ${ch}`);
    }
  }
  if (payload.warnings && payload.warnings.length > 0) {
    lines.push(`- 交付自检提示：${payload.warnings.slice(0, 4).join("；")}`);
  }
  if (payload.summary?.trim()) {
    lines.push(`- 交付摘要：${payload.summary.trim()}`);
  }
  if (lastReplyExcerpt?.trim()) {
    lines.push(`- 子会话最终回复摘录：${lastReplyExcerpt.trim()}`);
  }

  lines.push("");
  if (isPcbCallback) {
    if (payload.role === "pcb_handoff" || payload.gateAction === "mark_brief_ready") {
      lines.push(
        `PCB 交接档案 \`.eda-agent/pcb-brief.yaml\` 已就绪。请先调 \`eda_pcb_gate(action="status")\` 确认处于 \`p1_ready\`，` +
          `随后调用 \`subsession(action="dispatch", role="pcb_floorplan")\` 启动 P1 宏观布局（Mode 1）划区并签发互斥工单；派发后立即结束本轮等待自动回调，不要轮询。`,
      );
    } else if (payload.role === "pcb_floorplan" && payload.gateAction === "lock_floorplan") {
      lines.push(
        `P1 宏观布局已锁定互斥工单。请先调 \`eda_pcb_gate(action="status")\` 与 \`dispatch_local\` 为可并行模块分配 \`dispatchEpoch\`，` +
          `再调用 \`subsession(action="dispatch", role="pcb_layout", module_id=..., dispatch_epoch=...)\` 异区并行派发局部调优（最多 3 个互斥模块并行）；派发后立即结束本轮等待自动回调。`,
      );
    } else if (payload.role === "pcb_layout") {
      if (payload.gateAction === "fail_local") {
        lines.push(
          `局部模块 \`${payload.moduleId ?? payload.taskId}\` 上报执行失败/阻塞。请调 \`eda_pcb_gate(action="status")\` 查看阻塞原因并决定重派或通过 \`ask_user\` 交由人工介入。`,
        );
      } else if (payload.gatePhase === "p3_trunk_routing") {
        lines.push(
          `全部局部模块已完成真实画布回读并封盒导出压缩摘要，门禁已进入 \`p3_trunk_routing\`。` +
            `请立即调用 \`subsession(action="dispatch", role="pcb_floorplan")\` 启动 P3 跨模组干线连接（Mode 2，只读 \`pcb-modules/*.yaml\` 摘要）；派发后立即结束本轮等待自动回调。`,
        );
      } else {
        lines.push(
          `局部模块 \`${payload.moduleId ?? payload.taskId}\` 已结单。请调 \`eda_pcb_gate(action="status")\` 检查是否还有待派发的 \`pending\` 互斥模块（若有空位则继续派发 \`pcb_layout\`），` +
            `若其余并行模块仍在运行则简报进展并立即结束本轮等待下次自动回调，不要轮询。`,
        );
      }
    } else if (payload.role === "pcb_floorplan" && payload.gateAction === "complete_trunk") {
      if (payload.blockedModules && payload.blockedModules.length > 0) {
        lines.push(
          `P3 干线发现受阻出口模块（${payload.blockedModules.join(", ")}）。请调 \`eda_pcb_gate(action="status")\` 核对受阻原因并定向派发对应 \`pcb_layout\` 模块返工，派发后结束本轮等待自动回调。`,
        );
      } else {
        lines.push(
          `P3 跨模组干线已完成并落盘 \`.eda-agent/pcb-trunk-summary.yaml\`，门禁已进入 \`p4_review\`。` +
            `请立即调用 \`subsession(action="dispatch", role="pcb_review")\` 启动 P4 整体终审（五契约交叉审计 + 同版官方 DRC + 经验回写）；派发后立即结束本轮等待自动回调。`,
        );
      }
    } else if (payload.role === "pcb_review") {
      if (payload.gatePhase === "passed") {
        lines.push(
          `P4 整体终审与同版官方 DRC 已全部通过（\`passed\`）！请用 \`read\` 核对 \`.eda-agent/pcb-review-report.md\` 后向用户汇报全链路验收通过与制板准备就绪。`,
        );
      } else if (
        payload.gatePhase === "awaiting_user_redispatch_confirm" ||
        (payload.dispatchQueue && payload.dispatchQueue.length > 0)
      ) {
        lines.push(
          `P4 终审生成了返工队列并进入 \`awaiting_user_redispatch_confirm\` 暂停态。**严禁静默自动回派！**` +
            `请立即用 \`ask_user\` 列出返工项请用户勾选确认，待用户确认后再调用 \`eda_pcb_gate(action="confirm_redispatch", approvedDispatchIds=[...])\` 精准回派对应阶段/模块。`,
        );
      } else if (payload.gatePhase === "manual_intervention_required") {
        lines.push(
          `P4 终审已达最大自动收敛轮次（2 轮），门禁转为 \`manual_intervention_required\`。请阅读 \`.eda-agent/pcb-review-report.md\` 并向用户清楚汇报残余问题，交由人工接管微调。`,
        );
      } else {
        lines.push(
          `P4 终审状态已更新（\`${payload.gatePhase ?? "p4_review"}\`）。请先调 \`eda_pcb_gate(action="status")\` 与 \`read\` 审阅终审报告再决定下一步。`,
        );
      }
    } else {
      lines.push(
        `请先调 \`eda_pcb_gate(action="status")\` 确认当前 PCB 阶段并推进下游子会话；派发后立即结束本轮等待下次自动回调，不要轮询。`,
      );
    }
  } else if (payload.role === "selection") {
    lines.push(
      `请立即用 \`read\` 审阅 \`.eda-agent/modules/${payload.taskId}/circuit.yaml\` 与 \`design.md\`：` +
        `若有用户已拍板的 \`plan_changes\`，先调用 \`update_plan\` 同步并协调下游接口；` +
        `验收通过后调用 \`subsession(action="lock", task_id="${payload.taskId}")\` 锁定选型，并按流水线派发脚本施工子会话（及下一已解锁选型任务，若无阻塞）。` +
        `派发完新子会话后请立即结束本轮等待下次自动回调，不要轮询。`,
    );
  } else if (payload.role === "audit") {
    lines.push(
      `请立即用 \`read\` 审阅 \`.eda-agent/audit-report.md\`：` +
        `若结论为 \`pass\`（或仅剩无害 P2 提示），即可向用户汇报图页/全工程验收通过；` +
        `若为全工程 S4 终审且已同步落盘 \`.eda-agent/pcb-brief.yaml\`（调 \`eda_pcb_gate(action="status")\` 确认为 \`p1_ready\`），可直接调用 \`subsession(action="dispatch", role="pcb_floorplan")\` 进入 PCB 宏观布局阶段；` +
        `若发现 P0 电气错线、缺件或单模块内部穿模需拆线重画，请按报告指明的归属 \`task_id\` 定向通过 \`subsession(action="message")\` 或 \`dispatch\` 安排 \`script\` / \`selection\` 返工，派发后立即结束本轮等待自动回调。`,
    );
  } else {
    lines.push(
      `请用 \`read\` 核对 \`.eda-agent/modules/${payload.taskId}/design.md\` 末尾施工验收记录（必要时可调 \`eda_drc_check\` 或 \`eda_schematic_summary\` 抽查），` +
        `确认无遗留阻塞后向用户汇报验收结果并按需推进下一个待执行任务；若派发了新子会话请立即结束本轮等待自动回调。`,
    );
  }

  return lines.join("\n");
}

const DEFAULT_FALLBACK_MS = 12_000;

/**
 * Schedule an automatic parent-orchestrator wakeup once the subsession finishes
 * its current turn (`agent_settled`), with a bounded fallback timer so delivery
 * never gets stuck even if the child starts extra post-submit work.
 *
 * Non-blocking: returns immediately so `submit_artifact` completes fast.
 */
export function scheduleParentWakeup(
  payload: ArtifactCallbackPayload,
  deps: ParentWakeupDeps = {},
): { scheduled: true; delivery: "immediate" | "on_child_settle" } {
  const isChildLive = deps.isChildLive ?? ((id) => Boolean(getLiveClient(id)));
  const subscribeChild = deps.subscribeChild ?? subscribe;
  const getChildLastReply =
    deps.getChildLastReply ??
    (async (childId) => {
      try {
        const snap = await control.sessions.getMessages(childId);
        return extractAssistantExcerpt(snap.messages);
      } catch {
        return null;
      }
    });
  const promptParent =
    deps.promptParent ??
    (async (parentId, message) => {
      await control.sessions.prompt(
        parentId,
        { message, streamingBehavior: "followUp" },
        { source: "system", chain: [] },
      );
    });
  const fallbackDelayMs =
    typeof deps.fallbackDelayMs === "number" && deps.fallbackDelayMs >= 0
      ? deps.fallbackDelayMs
      : DEFAULT_FALLBACK_MS;

  const map = pendingWakeupsMap();
  // Replace any un-fired wakeup for the same child session with the latest submission
  map.get(payload.childSessionId)?.cancel();

  let settled = false;
  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (unsub) {
      unsub();
      unsub = null;
    }
    if (map.get(payload.childSessionId)?.cancel === cancel) {
      map.delete(payload.childSessionId);
    }
  };

  const cancel = () => {
    settled = true;
    cleanup();
  };

  const trigger = () => {
    if (settled) return;
    settled = true;
    cleanup();
    void (async () => {
      try {
        const excerpt = await getChildLastReply(payload.childSessionId);
        const msg = buildParentWakeupPrompt(payload, excerpt);
        await promptParent(payload.parentSessionId, msg);
        console.log(
          `[subsession-callback] woke parent=${payload.parentSessionId} for task=${payload.taskId} (${payload.role}) from child=${payload.childSessionId}`,
        );
      } catch (err) {
        console.error(
          `[subsession-callback] failed to wake parent=${payload.parentSessionId} for task=${payload.taskId}:`,
          err,
        );
      }
    })();
  };

  if (!isChildLive(payload.childSessionId)) {
    queueMicrotask(trigger);
    return { scheduled: true, delivery: "immediate" };
  }

  map.set(payload.childSessionId, { cancel });

  unsub = subscribeChild(payload.childSessionId, (ev) => {
    if (ev.type === "agent_settled") {
      trigger();
      return;
    }
    if (ev.type === "client_exit") {
      const reason = typeof ev.reason === "string" ? ev.reason : "";
      if (reason === "aborted" || reason === "killed") {
        // User explicitly aborted/killed the child; respect user intent and do not auto-wake parent
        cancel();
      } else {
        trigger();
      }
    }
  });

  timer = setTimeout(trigger, fallbackDelayMs);
  (timer as unknown as { unref?: () => void }).unref?.();

  return { scheduled: true, delivery: "on_child_settle" };
}
