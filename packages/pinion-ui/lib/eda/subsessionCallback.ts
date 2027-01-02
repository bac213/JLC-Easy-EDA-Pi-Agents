import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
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
  | "pcb_review"
  | "pcb_silkscreen";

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
  reviewStage?: "land_placement" | "electrical_signoff" | "final_export";
  recommendedScope?: string;
  round?: number;
  copperRevision?: number;
  silkRevision?: number;
  contractJsonPath?: string;
  openBlockers?: Array<{
    id: string;
    source: string;
    rule_code: string;
    severity?: string;
    ref?: string;
    net?: string;
    x_mm?: number;
    y_mm?: number;
    primitive_id?: string;
    actual?: string;
    standard?: string;
    scope?: string;
    message: string;
    fix_hint?: string;
  }>;
  waivedCount?: number;
  gateSnapshot?: Record<string, string>;
  moduleId?: string;
  dispatchEpoch?: number;
  pendingModules?: PcbPendingModuleHint[];
  blockedModules?: string[];
  dispatchQueue?: PcbDispatchQueueHint[];
}

export interface LatestReviewContractSubmission {
  round?: number;
  review_stage?: "land_placement" | "electrical_signoff" | "final_export";
  verdict?: string;
  recommended_scope?: string;
  staged_id?: string;
  copper_revision?: number;
  silk_revision?: number;
  summary?: string;
  open_blockers?: ArtifactCallbackPayload["openBlockers"];
  waived_items?: unknown[];
  gate_snapshot?: Record<string, string>;
  submitted_at?: string;
}

export interface LatestReviewContractSnapshot {
  copper_revision?: number;
  silk_revision?: number;
  latest_submission?: LatestReviewContractSubmission;
  rounds?: LatestReviewContractSubmission[];
  contractJsonPath?: string;
  reportMdPath?: string;
}

export interface ParentWakeupDeps {
  isChildLive?: (childId: string) => boolean;
  getChildProcessState?: (childId: string) => ChildProcessState;
  hasPendingDialog?: (childId: string) => boolean;
  subscribeChild?: (childId: string, fn: (ev: PiEvent) => void) => () => void;
  getChildLastReply?: (childId: string) => Promise<string | null>;
  promptParent?: (parentId: string, message: string) => Promise<void>;
  readLatestReviewContract?: (
    childSessionId: string,
    payload: ArtifactCallbackPayload,
  ) => Promise<LatestReviewContractSnapshot | null> | LatestReviewContractSnapshot | null;
  nowMs?: () => number;
  fallbackDelayMs?: number;
  /** Grace window after `agent_settled` to absorb transient CoT 32k circuit-breaker / prefill-400 auto-reruns (~50ms). */
  settleDebounceMs?: number;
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
    payload.role === "pcb_silkscreen" ||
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
    pcb_silkscreen: "PCB 丝印与板面美工子会话",
  };
  const roleLabel = roleLabelMap[payload.role] ?? "子会话";

  const isBlockFirstPcbCallback =
    payload.gateAction === "block_ready" ||
    payload.gateAction === "layout_feedback" ||
    payload.gateAction === "review_submitted" ||
    payload.gateAction === "review_landed" ||
    payload.gateAction === "review_feedback" ||
    payload.gateAction === "silkscreen_landed" ||
    payload.gateAction === "silkscreen_feedback";

  const isScriptBlockedCallback =
    payload.role === "script" &&
    (payload.gateAction === "script_blocked" || payload.newStatus === "blocked");

  const lines: string[] = [
    isScriptBlockedCallback
      ? `【系统自动回调 · 施工阻塞上报】${roleLabel}在蓝图/门禁校验处受阻（脚本无权自行修改蓝图），现自动唤醒主会话由编排裁决并修正：`
      : `【系统自动回调】${roleLabel}已完成本轮处理，现自动唤醒主会话进行验收与下游推进：`,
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
            : isScriptBlockedCallback
              ? `- 阻塞状态：blocked${payload.verdict && payload.verdict !== "blocked" ? `（类别：${payload.verdict}）` : ""}（任务仍保持 scripting，未标记 completed）`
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
    lines.push(`- ${payload.role === "pcb_review" ? "结构化终审报告（完整不截断）" : "审计报告"}：${payload.reportMdPath}`);
  }
  if (payload.contractJsonPath) {
    lines.push(`- PCB 终审契约账本：${payload.contractJsonPath}`);
  }
  if (payload.reviewStage) {
    lines.push(
      `- 终审阶段与版本：review_stage=\`${payload.reviewStage}\`${typeof payload.round === "number" ? ` · 第 ${payload.round} 轮` : ""}${typeof payload.copperRevision === "number" ? ` · copper_revision=${payload.copperRevision}` : ""}${typeof payload.silkRevision === "number" ? ` · silk_revision=${payload.silkRevision}` : ""}${payload.recommendedScope ? ` · recommended_scope=\`${payload.recommendedScope}\`` : ""}${typeof payload.waivedCount === "number" && payload.waivedCount > 0 ? ` · 已登记豁免=${payload.waivedCount} 条` : ""}`,
    );
  }
  if (payload.gateSnapshot && Object.keys(payload.gateSnapshot).length > 0) {
    const gs = payload.gateSnapshot;
    const parts = [
      gs.ratlines ? `飞线:${gs.ratlines}` : "",
      gs.detailed_drc ? `DRC:${gs.detailed_drc}` : "",
      gs.dfm_electrical ? `电气DFM:${gs.dfm_electrical}` : "",
      gs.simulate ? `仿真:${gs.simulate}` : "",
      gs.dfm_silkscreen ? `丝印DFM:${gs.dfm_silkscreen}` : "",
    ].filter(Boolean);
    if (parts.length > 0) {
      lines.push(`- 四重真机闸门快照：${parts.join(" ｜ ")}`);
    }
  }
  if (payload.openBlockers && payload.openBlockers.length > 0) {
    lines.push(`- 结构化未解阻断缺陷（共 ${payload.openBlockers.length} 条，以下展示前 ${Math.min(10, payload.openBlockers.length)} 条，全量见报告文件）：`);
    for (const d of payload.openBlockers.slice(0, 10)) {
      const target = [d.ref, d.net].filter(Boolean).join("/") || "-";
      const coord = typeof d.x_mm === "number" && typeof d.y_mm === "number" ? `(${d.x_mm},${d.y_mm})` : "";
      const pid = d.primitive_id ? ` id=${d.primitive_id}` : "";
      const vals = d.actual ? ` [${d.actual}${d.standard ? ` vs ${d.standard}` : ""}]` : "";
      lines.push(
        `  - [${d.id}] ${d.source}/${d.rule_code}｜${target}${coord ? `｜${coord}` : ""}${pid}${vals}｜scope=${d.scope ?? "live_micro"}｜${d.message}${d.fix_hint ? ` → ${d.fix_hint}` : ""}`,
      );
    }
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
            `请调 \`eda_pcb_block_build(action="list")\` / \`subsession(action="status")\` 检查其余模块与各块实际的 \`active_variant_id\` / \`variants\`（调 \`select_variant\` 前须以 list 返回的真实变体名为准）；齐备后直接 \`eda_pcb_block_pack\` 拼板。`,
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
      const stage = payload.reviewStage;
      const v = (payload.verdict ?? "").toLowerCase();
      const scope = (payload.recommendedScope ?? "").toLowerCase();
      if (v === "incomplete_no_submit") {
        lines.push(
          `\`pcb_review\` 本轮已结束但**尚未调用 \`eda_pcb_review_submit\` 正式交卷**（服务端未签收）。请结合摘录检查是否异常中断或等待补交，必要时用 \`subsession(action="message", session_id="${payload.childSessionId}", ...)\` 要求完成交卷。`,
        );
      } else if (stage === "land_placement") {
        if (v === "landed") {
          lines.push(
            `摆件暂存单已由 \`pcb_review\` 审单并原子落盘至实际 PCB！请**立即进入阶段三实板跨块布线、铺铜与精修**（\`route.rust_3d\` / \`pour.gnd_plane\` / \`via.stitch_gnd\` / \`route.gloss_tracks\`），**切勿提前派发 \`pcb_silkscreen\`**（丝印须等电气四重终审通过后解锁）。`,
          );
        } else {
          lines.push(
            `沙箱审单未通过（\`${v || "rejected"}\`，建议路径：\`${scope || "sandbox_repack"}\`），已拦截落盘。请按上方结构化缺陷单${payload.reportMdPath ? `或 \`read("${payload.reportMdPath}")\`` : ""}定向修正拼块重跑 \`eda_pcb_block_pack\`（若属原理图/BOM 漂移先 \`cli.import_changes\` 或 \`ask_user\`），完成后用 \`subsession(action="message", session_id="${payload.childSessionId}", review_stage="land_placement", staged_id="<新staged_id>", prompt="...")\` 复审。`,
          );
        }
      } else if (stage === "electrical_signoff") {
        if (v === "pass") {
          lines.push(
            `🎉 **实板电气四重终审已正式签收通过**（\`copper_revision=${payload.copperRevision ?? "?"}\`，已解锁 \`pcb_silkscreen\` 与 \`final_export\`）！请向用户简洁汇报四重闸门指标${typeof payload.waivedCount === "number" && payload.waivedCount > 0 ? `（含 ${payload.waivedCount} 条工程豁免说明）` : ""}，并立即调 \`ask_user\` 询问用户：① 启动 \`pcb_silkscreen\` 丝印与板面美工（推荐）；② 仅整理位号防压盘；③ 跳过丝印直接通知 \`pcb_review\` 执行 \`final_export\` 导出制板文件。`,
          );
        } else if (scope === "sandbox_repack") {
          lines.push(
            `实板电气四重终审未通过（\`${v || "needs_fix"}\`，建议路径：\`sandbox_repack\` 结构性重排）。请阅读上方结构化缺陷单${payload.reportMdPath ? `及 \`read("${payload.reportMdPath}")\`` : ""}，按需先请 \`pcb_review\` 执行 \`undo\` 回滚，退回沙盘修改对应模块并重跑 \`eda_pcb_block_pack\` 后再交审。`,
          );
        } else {
          lines.push(
            `实板电气四重终审未通过（\`${v || "needs_fix"}\`，建议路径：\`${scope || "live_micro"}\` 实板精准微调）。**严禁退回 \`eda_pcb_block_pack\` 重拼**——请直接按上方结构化缺陷单${payload.reportMdPath ? `（全量见 \`read("${payload.reportMdPath}")\`）` : ""}在实板用 \`route.ripup_nets\` / \`route.rust_3d\` / \`via.nudge_off_pad\` / \`via.stitch_gnd\` / \`route.gloss_tracks\` / \`cli_script\` 逐条修净，自检无误后调 \`subsession(action="message", session_id="${payload.childSessionId}", review_stage="electrical_signoff", fix_notes=[...], prompt="...")\` 复验，发完立即结束本轮等自动回调（禁止轮询 \`status\`）。`,
          );
        }
      } else if (stage === "final_export") {
        if (v === "exported") {
          lines.push(
            `✅ **终审导出已正式收官**（\`final_export=exported\`）！请向用户汇报导出的制板文件路径与最终签收摘要。`,
          );
        } else {
          lines.push(
            `\`final_export\` 复核未通过（\`${v || "needs_fix"}\`，建议路径：\`${scope || "silk_fix"}\`）。若为丝印问题请继续通过 \`pcb_silkscreen\` 微调后重交 \`final_export\`；若涉及铜皮改动则须先重跑 \`electrical_signoff\`。`,
          );
        }
      } else if (payload.gateAction === "review_landed") {
        const hasDrcIssues = v === "needs_fix" || v === "fail";
        lines.push(
          hasDrcIssues
            ? `\`pcb_review\` 已落盘但实板复核存在待修项（\`${payload.verdict}\`），请按摘要决定重修或让 \`pcb_review\` 回滚/复查。`
            : `\`pcb_review\` 已完成终审并落盘实板（${payload.verdict ?? "pass"}），若尚未完成跨块布线请进入阶段三实板布线/铺铜；若电气四重终审已签收则按需询问用户是否派发 \`pcb_silkscreen\`。`,
        );
      } else if (payload.gateAction === "review_feedback") {
        lines.push(
          `\`pcb_review\` 审单已回报（\`${payload.verdict ?? "needs_rework"}\`）。请按上方结构化缺陷单或摘要定向修正（若为沙箱审单拦截请改块重跑 \`eda_pcb_block_pack\` 再交复审；若属原理图漂移请先 \`cli.import_changes\`；若为实板电气问题请在实板微操修复）。`,
        );
      } else {
        lines.push(
          `\`pcb_review\` 本轮已回报（\`${payload.verdict ?? payload.gatePhase ?? "updated"}\`），请查看摘要决定下一步。`,
        );
      }
    } else if (payload.role === "pcb_silkscreen") {
      if (payload.gateAction === "silkscreen_landed") {
        const hasSilkIssues = payload.verdict === "needs_fix" || payload.verdict === "fail";
        lines.push(
          hasSilkIssues
            ? `\`pcb_silkscreen\` 已完成丝印写入但丝印 DFM 复核仍有待修项（\`${payload.verdict}\`），请按摘要决定通过 \`subsession(action="message", session_id="${payload.childSessionId}", ...)\` 继续微调或回退丝印检查点。`
            : `\`pcb_silkscreen\`（P5 铜皮绝对只读）已完成板面丝印排布与美工施工并通过丝印 DFM 核验（${payload.verdict ?? "pass"}），请向用户简洁汇报成果并按需确认导出制板文件。`,
        );
      } else if (payload.gateAction === "silkscreen_feedback") {
        lines.push(
          `\`pcb_silkscreen\` 本轮已回报（\`${payload.verdict ?? "info"}\`）。请查看摘要决定是否通过 \`subsession(action="message", session_id="${payload.childSessionId}", ...)\` 继续指导丝印/SVG 细节或结束收口。`,
        );
      } else {
        lines.push(
          `\`pcb_silkscreen\` 本轮已回报（\`${payload.verdict ?? payload.gatePhase ?? "updated"}\`），请查看摘要决定下一步。`,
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
  } else if (isScriptBlockedCallback) {
    lines.push(
      `⚠️ 脚本施工子会话已按规程将蓝图/门禁问题自动上报给编排（未打断用户），请由主会话直接核实并解决：` +
        `先用 \`read\` 核对 \`.eda-agent/modules/${payload.taskId}/circuit.yaml\` 与 \`design.md\` 末尾阻塞记录，必要时调 \`eda_query\` / \`eda_netlist_query\` 核实立创库真实引脚定义：` +
        `\n1. **蓝图网表/引脚写反或端口错漏（BOM 器件不变）**：直接调 \`eda_sync_module_blueprint(task_id="${payload.taskId}", patch={...})\` 修正 \`circuit.yaml\`，随即调 \`subsession(action="message", session_id="${payload.childSessionId}", prompt="蓝图已修正（...），请先调用 eda_sch_place(block_action='status') 同步最新蓝图后再继续补线与剩余分块施工")\` 唤醒原脚本继续（工具会自动同步新蓝图哈希与 wiring，不再死锁）；` +
        `\n2. **选型缺料 / 封装器件错误 / 需增删替换 BOM**：派发 \`selection\` 返工或 \`library\` 补建库修正后再继续（若画布上旧器件已落盘需换料，修正后用 \`dispatch(..., rework=true)\` 或先说明清理旧件）；` +
        `\n3. 仅当存在无法由数据手册与库引脚唯一判定的用户需求/架构权衡时，才由主会话调 \`ask_user\` 请用户拍板。` +
        `\n处理完毕并下发指令后立即结束本轮等待自动回调，严禁轮询。`,
    );
  } else {
    lines.push(
      `请用 \`read\` 核对 \`.eda-agent/modules/${payload.taskId}/design.md\` 末尾施工验收记录（必要时可调 \`eda_schematic_summary\` 或 \`eda_netlist_query\` 抽查），` +
        `确认无遗留阻塞后向用户汇报验收结果并按需推进下一个待执行任务；若派发了新子会话请立即结束本轮等待自动回调。`,
    );
  }

  return lines.join("\n");
}

const DEFAULT_FALLBACK_MS = 45_000;
const DEFAULT_SETTLE_DEBOUNCE_MS = 600;
const FRESH_REVIEW_SUBMISSION_WINDOW_MS = 120_000;

async function readContractFileSafe(jsonPath: string): Promise<LatestReviewContractSnapshot | null> {
  try {
    const text = await fs.readFile(jsonPath, "utf8");
    const parsed = JSON.parse(text) as LatestReviewContractSnapshot;
    if (!parsed || typeof parsed !== "object") return null;
    const reportCandidate = path.join(path.dirname(jsonPath), "pcb-review-report.md");
    const hasReport = await fs
      .access(reportCandidate)
      .then(() => true)
      .catch(() => false);
    return {
      ...parsed,
      contractJsonPath: jsonPath,
      ...(hasReport ? { reportMdPath: reportCandidate } : {}),
    };
  } catch {
    return null;
  }
}

async function defaultReadLatestReviewContract(
  childSessionId: string,
  payload: ArtifactCallbackPayload,
): Promise<LatestReviewContractSnapshot | null> {
  const rawContractPath = payload.contractJsonPath?.trim();
  if (rawContractPath && path.isAbsolute(rawContractPath)) {
    const direct = await readContractFileSafe(rawContractPath);
    if (direct) return direct;
  }

  let resolvedCwd: string | null = null;
  try {
    const db = await getDb();
    const childRow = db
      .select({ cwd: sessionsTable.cwd })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, childSessionId))
      .get();
    if (childRow?.cwd?.trim()) {
      resolvedCwd = childRow.cwd.trim();
    } else if (payload.parentSessionId?.trim()) {
      const parentRow = db
        .select({ cwd: sessionsTable.cwd })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, payload.parentSessionId.trim()))
        .get();
      if (parentRow?.cwd?.trim()) {
        resolvedCwd = parentRow.cwd.trim();
      }
    }
  } catch {
    // Non-fatal in minimal unit-test environments
  }

  const candidates: string[] = [];
  if (resolvedCwd) {
    if (rawContractPath && !path.isAbsolute(rawContractPath)) {
      candidates.push(path.resolve(resolvedCwd, rawContractPath));
    }
    candidates.push(path.join(resolvedCwd, ".eda-agent", "pcb-review-contract.json"));
  } else if (rawContractPath && !path.isAbsolute(rawContractPath)) {
    candidates.push(path.resolve(rawContractPath));
  }

  for (const candidate of new Set(candidates)) {
    const parsed = await readContractFileSafe(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function resolveContractLatestRound(contract: LatestReviewContractSnapshot | null): number | undefined {
  if (!contract) return undefined;
  let latest: number | undefined;
  if (
    typeof contract.latest_submission?.round === "number" &&
    Number.isFinite(contract.latest_submission.round)
  ) {
    latest = contract.latest_submission.round;
  }
  if (Array.isArray(contract.rounds) && contract.rounds.length > 0) {
    latest = latest === undefined ? contract.rounds.length : Math.max(latest, contract.rounds.length);
    for (const r of contract.rounds) {
      if (typeof r?.round === "number" && Number.isFinite(r.round)) {
        latest = latest === undefined ? r.round : Math.max(latest, r.round);
      }
    }
  }
  return latest;
}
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
  const readLatestReviewContract =
    deps.readLatestReviewContract ?? defaultReadLatestReviewContract;
  const nowMs = deps.nowMs ?? Date.now;
  const fallbackDelayMs =
    typeof deps.fallbackDelayMs === "number" && deps.fallbackDelayMs >= 0
      ? deps.fallbackDelayMs
      : DEFAULT_FALLBACK_MS;
  const settleDebounceMs =
    typeof deps.settleDebounceMs === "number" && deps.settleDebounceMs >= 0
      ? deps.settleDebounceMs
      : DEFAULT_SETTLE_DEBOUNCE_MS;

  const map = pendingWakeupsMap();
  // Replace any un-fired wakeup for the same child session with the latest submission
  map.get(payload.childSessionId)?.cancel();

  let settled = false;
  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSettleTimer = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
  };

  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    clearSettleTimer();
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
        let effectivePayload: ArtifactCallbackPayload = payload;
        const shouldCheckReviewContract =
          payload.role === "pcb_review" &&
          (typeof payload.round === "number" ||
            payload.verdict === "incomplete_no_submit" ||
            Boolean(deps.readLatestReviewContract));

        if (shouldCheckReviewContract) {
          let contract: LatestReviewContractSnapshot | null = null;
          try {
            contract = await readLatestReviewContract(payload.childSessionId, payload);
          } catch {
            contract = null;
          }

          const latestRound = resolveContractLatestRound(contract);
          if (
            typeof effectivePayload.round === "number" &&
            Number.isFinite(effectivePayload.round) &&
            typeof latestRound === "number" &&
            effectivePayload.round < latestRound
          ) {
            console.log(
              `[subsession-callback] skipped stale pcb_review callback for parent=${payload.parentSessionId} child=${payload.childSessionId} (round=${effectivePayload.round} < latestRound=${latestRound})`,
            );
            return;
          }

          if (effectivePayload.verdict === "incomplete_no_submit" && contract) {
            const latestSub =
              contract.latest_submission ??
              (Array.isArray(contract.rounds) && contract.rounds.length > 0
                ? contract.rounds[contract.rounds.length - 1]
                : undefined);
            const submittedAtMs =
              typeof latestSub?.submitted_at === "string"
                ? Date.parse(latestSub.submitted_at)
                : Number.NaN;
            if (
              latestSub &&
              Number.isFinite(submittedAtMs) &&
              submittedAtMs >= nowMs() - FRESH_REVIEW_SUBMISSION_WINDOW_MS
            ) {
              const validStage =
                latestSub.review_stage === "land_placement" ||
                latestSub.review_stage === "electrical_signoff" ||
                latestSub.review_stage === "final_export"
                  ? latestSub.review_stage
                  : effectivePayload.reviewStage;
              effectivePayload = {
                ...effectivePayload,
                gateAction: "review_submitted",
                ...(validStage ? { reviewStage: validStage } : {}),
                ...(typeof latestSub.verdict === "string" && latestSub.verdict.trim()
                  ? { verdict: latestSub.verdict.trim() }
                  : {}),
                ...(typeof latestSub.recommended_scope === "string" &&
                latestSub.recommended_scope.trim()
                  ? { recommendedScope: latestSub.recommended_scope.trim() }
                  : {}),
                ...(typeof latestSub.round === "number" && Number.isFinite(latestSub.round)
                  ? { round: latestSub.round }
                  : {}),
                ...(typeof latestSub.copper_revision === "number" &&
                Number.isFinite(latestSub.copper_revision)
                  ? { copperRevision: latestSub.copper_revision }
                  : typeof contract.copper_revision === "number" &&
                      Number.isFinite(contract.copper_revision)
                    ? { copperRevision: contract.copper_revision }
                    : {}),
                ...(typeof latestSub.silk_revision === "number" &&
                Number.isFinite(latestSub.silk_revision)
                  ? { silkRevision: latestSub.silk_revision }
                  : typeof contract.silk_revision === "number" &&
                      Number.isFinite(contract.silk_revision)
                    ? { silkRevision: contract.silk_revision }
                    : {}),
                ...(typeof latestSub.summary === "string" && latestSub.summary.trim()
                  ? { summary: latestSub.summary.trim() }
                  : {}),
                ...(Array.isArray(latestSub.open_blockers)
                  ? { openBlockers: latestSub.open_blockers }
                  : {}),
                ...(Array.isArray(latestSub.waived_items)
                  ? { waivedCount: latestSub.waived_items.length }
                  : {}),
                ...(latestSub.gate_snapshot && typeof latestSub.gate_snapshot === "object"
                  ? { gateSnapshot: latestSub.gate_snapshot }
                  : {}),
                ...(contract.contractJsonPath && !effectivePayload.contractJsonPath
                  ? { contractJsonPath: contract.contractJsonPath }
                  : {}),
                ...(contract.reportMdPath && !effectivePayload.reportMdPath
                  ? { reportMdPath: contract.reportMdPath }
                  : {}),
              };
              console.log(
                `[subsession-callback] upgraded false incomplete_no_submit to review_submitted (stage=${effectivePayload.reviewStage ?? "?"}, verdict=${effectivePayload.verdict ?? "?"}, round=${effectivePayload.round ?? "?"}) for child=${payload.childSessionId}`,
              );
            }
          }
        }

        const excerpt = await getChildLastReply(effectivePayload.childSessionId);
        const payloadWithState: ArtifactCallbackPayload = {
          ...effectivePayload,
          processState: resolvedState,
        };
        const msg = buildParentWakeupPrompt(payloadWithState, excerpt, resolvedState);
        await promptParent(effectivePayload.parentSessionId, msg);
        console.log(
          `[subsession-callback] woke parent=${effectivePayload.parentSessionId} for task=${effectivePayload.taskId} (${effectivePayload.role}, state=${resolvedState}) from child=${effectivePayload.childSessionId}`,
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
      // Debounce `agent_settled` so transient aborts from CoT 32k circuit-breaker / prefill-400
      // auto-reruns (~50ms gap before `agent_start` resumes) NEVER prematurely wake the parent as "idle".
      clearSettleTimer();
      const confirmSettle = () => {
        settleTimer = null;
        if (settled) return;
        if (hasPendingDialog(payload.childSessionId)) {
          armIdleFallbackTimer();
          return;
        }
        const procState = getChildProcessState(payload.childSessionId);
        if (procState === "working") {
          armIdleFallbackTimer();
          return;
        }
        trigger("idle");
      };
      if (settleDebounceMs === 0) {
        confirmSettle();
      } else {
        settleTimer = setTimeout(confirmSettle, settleDebounceMs);
        (settleTimer as unknown as { unref?: () => void }).unref?.();
      }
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
      // Child resumed streaming (e.g. CoT circuit-breaker auto-rerun or follow-up tool turn):
      // cancel any pending settle confirmation and slide the idle fallback window.
      clearSettleTimer();
      armIdleFallbackTimer();
    }
  });

  armIdleFallbackTimer();

  return { scheduled: true, delivery: "on_child_settle" };
}
