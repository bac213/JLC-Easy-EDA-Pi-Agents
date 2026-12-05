import { control } from "@/lib/control";
import { getLiveClient, subscribe } from "@/lib/pi/manager";
import type { PiEvent } from "@/lib/pi/types";

export interface ArtifactCallbackPayload {
  childSessionId: string;
  childSessionName?: string;
  parentSessionId: string;
  taskId: string;
  role: "selection" | "script" | "audit";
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
  const roleLabel =
    payload.role === "selection"
      ? "选型子会话"
      : payload.role === "audit"
        ? "审图审计子会话"
        : "脚本施工子会话";
  const lines: string[] = [
    `【系统自动回调】${roleLabel}已完成交付并提交产物，现自动唤醒主会话进行验收与下游推进：`,
    payload.role === "audit"
      ? `- 审计范围：${payload.auditScope === "project" ? "全工程整体审计" : `图页完工审计${payload.targetPage ? ` (${payload.targetPage})` : ""}`}`
      : `- 任务 ID：${payload.taskId}`,
    `- 子会话：${payload.childSessionName ? `${payload.childSessionName} (${payload.childSessionId})` : payload.childSessionId}`,
    payload.role === "audit"
      ? `- 审计结论：${payload.verdict ?? payload.newStatus ?? "pass_with_warnings"}`
      : `- 任务状态：${payload.newStatus ?? (payload.role === "selection" ? "selection_review" : "completed")}`,
  ];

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
  if (payload.role === "selection") {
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
