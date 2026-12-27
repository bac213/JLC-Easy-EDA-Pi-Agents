import { control } from "@/lib/control";
import { getLiveClient, getPendingDialogs, subscribe } from "@/lib/pi/manager";
import type { PiEvent } from "@/lib/pi/types";

export type CallbackSubsessionRole =
  | "selection"
  | "library"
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

export type ChildProcessState = "working" | "idle" | "stopped" | "unknown";

export interface ArtifactCallbackPayload {
  childSessionId: string;
  childSessionName?: string;
  parentSessionId: string;
  parentRole?: string | null;
  taskId: string;
  role: CallbackSubsessionRole;
  processState?: ChildProcessState;
  summary?: string;
  newStatus?: string;
  circuitYamlPath?: string;
  designMdPath?: string;
  designMdLines?: number;
  reportMdPath?: string;
  auditScope?: "page" | "project";
  targetPage?: string;
  verdict?: string;
  stats?: { components: number; dnp_components: number; nets: number; ports: number };
  planChanges?: string[];
  ports?: string[];
  needsBuildRefs?: string[];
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
  getChildProcessState?: (childId: string) => ChildProcessState;
  hasPendingDialog?: (childId: string) => boolean;
  subscribeChild?: (childId: string, fn: (ev: PiEvent) => void) => () => void;
  getChildLastReply?: (childId: string) => Promise<string | null>;
  promptParent?: (parentId: string, message: string) => Promise<void>;
  fallbackDelayMs?: number;
  /** @deprecated Kept for backward compatibility; active children are never force-declared complete by a hard cap. */
  maxFallbackMs?: number;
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

/** Cancel and remove any pending parent wakeup scheduled for `childSessionId`. */
export function cancelParentWakeup(childSessionId: string): boolean {
  const id = childSessionId.trim();
  if (!id) return false;
  const map = pendingWakeupsMap();
  const pending = map.get(id);
  if (!pending) return false;
  pending.cancel();
  map.delete(id);
  return true;
}

function defaultGetChildProcessState(childId: string): ChildProcessState {
  const managed = (
    globalThis as unknown as {
      __pinionManaged?: Map<string, { client?: { alive?: boolean } | null; busy?: boolean }>;
    }
  ).__pinionManaged;
  const entry = managed?.get(childId);
  if (entry) {
    if (!entry.client?.alive) return "stopped";
    return entry.busy === true ? "working" : "idle";
  }
  return getLiveClient(childId) ? "unknown" : "stopped";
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
  processStateOverride?: ChildProcessState,
): string {
  const processState: ChildProcessState = processStateOverride ?? payload.processState ?? "idle";
  const isPcbCallback =
    payload.role === "pcb_handoff" ||
    payload.role === "pcb_floorplan" ||
    payload.role === "pcb_layout" ||
    payload.role === "pcb_review" ||
    (payload.role === "audit" && Boolean(payload.gateAction));

  const roleLabelMap: Record<CallbackSubsessionRole, string> = {
    selection: "选型子会话",
    library: "建库专员子会话",
    script: "脚本施工子会话",
    audit: "审图审计子会话",
    pcb_handoff: "PCB 交接建档子会话",
    pcb_floorplan: "PCB 编排与宏观拼板子会话",
    pcb_layout: "PCB 局部成块子会话",
    pcb_review: "PCB 终审落盘子会话",
  };
  const roleLabel = roleLabelMap[payload.role] ?? "子会话";

  const isBlockFirstPcbCallback =
    payload.gateAction === "block_ready" ||
    payload.gateAction === "layout_feedback" ||
    payload.gateAction === "review_landed" ||
    payload.gateAction === "review_feedback";

  const lines: string[] = [
    `【系统自动回调】${roleLabel}已完成本轮处理，现自动唤醒主会话进行验收与下游推进：`,
    payload.role === "audit" && !payload.gateAction
      ? `- 审计范围：${payload.auditScope === "project" ? "全工程整体审计" : `图页完工审计${payload.targetPage ? ` (${payload.targetPage})` : ""}`}`
      : isPcbCallback && payload.moduleId
        ? `- 模块 ID：${payload.moduleId}`
        : `- 任务 ID：${payload.taskId}`,
    `- 子会话：${payload.childSessionName ? `${payload.childSessionName} (${payload.childSessionId})` : payload.childSessionId}`,
    `- 子会话当前状态：${processState}`,
    isBlockFirstPcbCallback
      ? `- PCB 回调状态：action=${payload.gateAction}${payload.verdict ? ` · verdict=${payload.verdict}` : ""}`
      : isPcbCallback
        ? `- PCB 状态：${payload.verdict ?? payload.gateAction ?? payload.newStatus ?? "updated"}`
        : payload.role === "audit"
          ? `- 审计结论：${payload.verdict ?? payload.newStatus ?? "pass_with_warnings"}`
          : payload.role === "library"
            ? `- 建库结论：自定义工程库器件已校验落盘并回填 circuit.yaml`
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
    const linesSuffix =
      typeof payload.designMdLines === "number" && payload.designMdLines > 0
        ? `（共 ${payload.designMdLines} 行）`
        : "";
    lines.push(`- 设计说明：${payload.designMdPath}${linesSuffix}`);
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
  if (payload.needsBuildRefs && payload.needsBuildRefs.length > 0) {
    lines.push(`- 待建库器件 (needs_build)：${payload.needsBuildRefs.join(", ")}`);
  }
  if (payload.planChanges && payload.planChanges.length > 0) {
    lines.push("- 子会话已由用户拍板的 plan_changes：");
    for (const ch of payload.planChanges.slice(0, 8)) {
      lines.push(`  - ${ch}`);
    }
  }
  if (payload.warnings && payload.warnings.length > 0) {
    const countLabel =
      payload.warnings.length > 4
        ? `（共 ${payload.warnings.length} 条，以下展示前 4 条）`
        : "";
    lines.push(`- 交付自检提示${countLabel}：${payload.warnings.slice(0, 4).join("；")}`);
  }
  if (payload.summary?.trim()) {
    lines.push(`- 交付摘要：${payload.summary.trim()}`);
  }
  if (lastReplyExcerpt?.trim()) {
    lines.push(`- 子会话最终回复摘录：${lastReplyExcerpt.trim()}`);
  }

  const normalizedParentRole =
    payload.parentRole === "pcb_orchestrator"
      ? "pcb_floorplan"
      : payload.parentRole?.trim().toLowerCase() || null;

  lines.push("");
  if (isPcbCallback) {
    if (
      payload.role === "pcb_handoff" ||
      (payload.gateAction === "mark_brief_ready" && payload.role !== "pcb_floorplan")
    ) {
      if (normalizedParentRole === "pcb_floorplan") {
        lines.push(
          `前置 S4 审计/交接已完成，\`.eda-agent/pcb-brief.yaml\` 已就绪。` +
            `请直接在本 PCB 编排会话中调用 \`eda_pcb_overview\` 与 \`eda_pcb_tool_run(mode="tool", tool_id="cli.import_changes")\` 同步实板，` +
            `随后按 Block-First 流程推进局部成块 (\`eda_pcb_block_build\`)、定板框与宏观搭积木 (\`eda_pcb_block_pack\`)（切勿重复派发 \`pcb_floorplan\`）。`,
        );
      } else {
        lines.push(
          `PCB 交接档案 \`.eda-agent/pcb-brief.yaml\` 已就绪。请直接调用 \`subsession(action="handoff_to_pcb")\`（同档顶层交接，\`auto_callback_enabled: false\`）` +
            `在侧边栏「PCB」分组下拉起独立「PCB 编排」主会话接棒，随后向用户简洁汇报成果并干净退场（无需等待回调，严禁轮询）。`,
        );
      }
    } else if (payload.role === "pcb_floorplan") {
      lines.push(
        `PCB 编排进度已更新，请查看摘要继续推进或等待后续回调。`,
      );
    } else if (payload.role === "pcb_layout") {
      const modId = payload.moduleId ?? payload.taskId;
      if (payload.gateAction === "block_ready") {
        const needsCheck = payload.verdict && payload.verdict !== "pass";
        lines.push(
          `局部拼块 \`${modId}\` 已落盘至 \`.eda-agent/pcb-blocks/${modId}.json\`${needsCheck ? `（状态：\`${payload.verdict}\`，请先核查摘要中的碰撞/Micro-Judge 提示，按需 \`subsession(action="message", session_id="${payload.childSessionId}", ...)\` 指导返工或亲自 \`eda_pcb_block_build\` 微调）` : "（已收敛）"}。` +
            `请调 \`eda_pcb_block_build(action="list")\` / \`subsession(action="status")\` 检查其余模块；齐备后直接 \`eda_pcb_block_pack\` 拼板。`,
        );
      } else if (payload.gateAction === "layout_feedback" || payload.gateAction === "fail_local") {
        lines.push(
          `局部成块子会话 \`${modId}\` 本轮已回报（\`${payload.verdict ?? payload.gateAction}\`）。请结合摘要按需用 \`subsession(action="message", session_id="${payload.childSessionId}", ...)\` 跟进或调 \`ask_user\`。`,
        );
      } else {
        lines.push(
          `局部模块 \`${modId}\` 本轮已回报。请调 \`eda_pcb_block_build(action="list")\` / \`subsession(action="status")\` 检查进度，齐备后直接 \`eda_pcb_block_pack\` 拼板。`,
        );
      }
    } else if (payload.role === "pcb_review") {
      if (payload.gateAction === "review_landed") {
        const hasDrcIssues = payload.verdict === "needs_fix" || payload.verdict === "fail";
        lines.push(
          hasDrcIssues
            ? `\`pcb_review\` 已落盘但实板复核存在待修项（\`${payload.verdict}\`），请按摘要决定重修或让 \`pcb_review\` 回滚/复查。`
            : `\`pcb_review\` 已完成终审并落盘实板（${payload.verdict ?? "pass"}），请向用户简洁汇报结果。`,
        );
      } else if (payload.gateAction === "review_feedback") {
        lines.push(
          `\`pcb_review\` 审单已回报（\`${payload.verdict ?? "needs_rework"}\`）。请按摘要定向修正拼块、重跑 \`eda_pcb_block_pack\` 再交复审（若属原理图/BOM 漂移，先 \`cli.import_changes\` 或 \`ask_user\` 请用户在 SCH 修改）。`,
        );
      } else {
        lines.push(
          `\`pcb_review\` 本轮已回报（\`${payload.verdict ?? payload.gatePhase ?? "updated"}\`），请查看摘要决定下一步。`,
        );
      }
    } else {
      lines.push(
        `请调 \`subsession(action="status")\` 与 \`eda_pcb_block_build(action="list")\` 核对进度并推进下一步，派发后立即结束本轮等待回调。`,
      );
    }
  } else if (payload.role === "selection") {
    const hasNeedsBuild = Array.isArray(payload.needsBuildRefs) && payload.needsBuildRefs.length > 0;
    lines.push(
      `请立即用 \`read\` 审阅 \`.eda-agent/modules/${payload.taskId}/circuit.yaml\` 与 \`design.md\`：` +
        `若有用户已拍板的 \`plan_changes\`，先调用 \`update_plan\` 同步并协调下游接口；` +
        `验收通过后调用 \`subsession(action="lock", task_id="${payload.taskId}")\` 锁定选型；` +
        (hasNeedsBuild
          ? `⚠️ 注意本模块包含缺库待建器件（\`${payload.needsBuildRefs!.join(", ")}\`），锁定后请**先派发 S2.5 建库专员** \`subsession(action="dispatch", role="library", task_id="${payload.taskId}")\`（与脚本共享单画布串行锁，待建库回填 UUID 后再派 \`script\`），同时可并行派发下一已解锁选型任务。`
          : `若当前无其他运行中的建库/脚本施工子会话（单画布同一时间仅运行 1 个占画布子会话），可派发本任务脚本施工，同时可并行派发下一已解锁选型任务。`) +
        `派发完新子会话后请立即结束本轮等待下次自动回调，不要轮询。`,
    );
  } else if (payload.role === "library") {
    lines.push(
      `S2.5 建库专员已为 \`${payload.taskId}\` 构建完成工程库器件并原子回填 \`eda_device_uuid\` / \`library_uuid\` 至 \`.eda-agent/modules/${payload.taskId}/circuit.yaml\`。` +
        `若当前无其他运行中的脚本/建库子会话，请直接调用 \`subsession(action="dispatch", role="script", task_id="${payload.taskId}")\` 推进原理图施工，派发完立即结束本轮等待自动回调。`,
    );
  } else if (payload.role === "audit") {
    if (normalizedParentRole === "pcb_floorplan") {
      if (payload.verdict === "fail") {
        lines.push(
          `外部手绘图 S4 审计结论为 \`fail\`（存在阻断电气错误或未解问题），**严禁强行转板！**请阅读上述审计摘要与 \`.eda-agent/audit-report.md\`，通过 \`ask_user\` 向用户说明阻断项，待原理图修正后再继续。`,
        );
      } else {
        lines.push(
          `外部手绘图 S4 审计与交接建档已完成（verdict=\`${payload.verdict ?? "pass"}\`）并落盘 \`.eda-agent/pcb-brief.yaml\`。请调 \`eda_pcb_overview\` 与 \`eda_pcb_tool_run(mode="tool", tool_id="cli.import_changes")\` 同步实板，随后推进 Block-First 局部成块与宏观搭积木。`,
        );
      }
    } else {
      lines.push(
        `请立即用 \`read\` 审阅 \`.eda-agent/audit-report.md\`：` +
          `若结论为 \`pass\`（或仅剩无害 P2 提示），即可向用户汇报图页/全工程验收通过；` +
          `若为全工程 S4 终审且已同步落盘 \`.eda-agent/pcb-brief.yaml\`，**严禁再派 \`pcb_handoff\` 或重复派 \`audit\`，也不要在 SCH 主会话里操心板框或 PCB 细节**——直接调用 \`subsession(action="handoff_to_pcb", brief="...附关键设计摘要、电源/接口约束与推荐尺寸...")\` 在侧边栏「PCB」分组下自动拉起同档独立「PCB 编排」主会话接棒，随后向用户简洁汇报原理图已收口并干净退场；` +
          `若发现 P0 电气错线、缺件或单模块内部穿模需拆线重画，请按报告指明的归属 \`task_id\` 定向通过 \`subsession(action="message")\` 或 \`dispatch\` 安排 \`script\` / \`selection\` 返工，派发后立即结束本轮等待自动回调。`,
      );
    }
  } else {
    lines.push(
      `请用 \`read\` 核对 \`.eda-agent/modules/${payload.taskId}/design.md\` 末尾施工验收记录（必要时可调 \`eda_schematic_summary\` 或 \`eda_netlist_query\` 抽查），` +
        `确认无遗留阻塞后向用户汇报验收结果并按需推进下一个待执行任务；若派发了新子会话请立即结束本轮等待自动回调。`,
    );
  }

  return lines.join("\n");
}

const DEFAULT_FALLBACK_MS = 45_000;
const ACTIVE_CHILD_STREAM_EVENTS = new Set<string>([
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "extension_ui_request",
]);

/**
 * Schedule an automatic parent-orchestrator wakeup once the subsession finishes
 * its current turn (`agent_settled`), or after a silence fallback when the child
 * is verified to no longer be `working` and has no pending user dialog.
 *
 * Non-blocking: returns immediately so `submit_artifact` completes fast.
 */
export function scheduleParentWakeup(
  payload: ArtifactCallbackPayload,
  deps: ParentWakeupDeps = {},
): { scheduled: true; delivery: "immediate" | "on_child_settle" } {
  const isChildLive = deps.isChildLive ?? ((id) => Boolean(getLiveClient(id)));
  const getChildProcessState = deps.getChildProcessState ?? defaultGetChildProcessState;
  const hasPendingDialog = deps.hasPendingDialog ?? ((id) => getPendingDialogs(id).length > 0);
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

  const trigger = (resolvedState: ChildProcessState) => {
    if (settled) return;
    settled = true;
    cleanup();
    void (async () => {
      try {
        const excerpt = await getChildLastReply(payload.childSessionId);
        const payloadWithState: ArtifactCallbackPayload = {
          ...payload,
          processState: resolvedState,
        };
        const msg = buildParentWakeupPrompt(payloadWithState, excerpt, resolvedState);
        await promptParent(payload.parentSessionId, msg);
        console.log(
          `[subsession-callback] woke parent=${payload.parentSessionId} for task=${payload.taskId} (${payload.role}, state=${resolvedState}) from child=${payload.childSessionId}`,
        );
      } catch (err) {
        console.error(
          `[subsession-callback] failed to wake parent=${payload.parentSessionId} for task=${payload.taskId}:`,
          err,
        );
      }
    })();
  };

  const armIdleFallbackTimer = () => {
    if (settled) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (settled) return;
      if (hasPendingDialog(payload.childSessionId)) {
        // Child is awaiting a human `ask_user` decision card; do not prematurely wake parent.
        armIdleFallbackTimer();
        return;
      }
      const procState = getChildProcessState(payload.childSessionId);
      if (procState === "working") {
        // Child is actively working (e.g. long-running tool call or streaming turn);
        // NEVER fabricate a completion callback while process_state === "working".
        armIdleFallbackTimer();
        return;
      }
      const resolvedState: ChildProcessState =
        procState === "stopped" && isChildLive(payload.childSessionId) ? "idle" : procState;
      trigger(resolvedState);
    }, fallbackDelayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  if (!isChildLive(payload.childSessionId)) {
    queueMicrotask(() => trigger("stopped"));
    return { scheduled: true, delivery: "immediate" };
  }

  map.set(payload.childSessionId, { cancel });

  unsub = subscribeChild(payload.childSessionId, (ev) => {
    if (ev.type === "agent_settled") {
      trigger("idle");
      return;
    }
    if (ev.type === "client_exit") {
      const reason = typeof ev.reason === "string" ? ev.reason : "";
      if (reason === "aborted" || reason === "killed") {
        // User explicitly aborted/killed the child; respect user intent and do not auto-wake parent
        cancel();
      } else {
        trigger("stopped");
      }
      return;
    }
    if (ACTIVE_CHILD_STREAM_EVENTS.has(ev.type)) {
      // Child is still streaming its wrap-up or second submit; slide the idle fallback window.
      armIdleFallbackTimer();
    }
  });

  armIdleFallbackTimer();

  return { scheduled: true, delivery: "on_child_settle" };
}
