import fs from "node:fs/promises";
import path from "node:path";
import { control } from "@/lib/control";
import { ok } from "@/lib/api";
import type { PcbSessionRole } from "@/lib/control/types";
import { setSessionIdentityScope } from "@/lib/pi/manager";
import { fetchDaemonPlan } from "@/lib/eda/subsession/daemonClient";
import {
  appendDispatchRecall,
  buildAuditDispatchBrief,
  buildPcbDispatchBrief,
} from "@/lib/eda/subsession/dispatchBriefs";
import type { SubsessionRequestContext } from "@/lib/eda/subsession/types";

export async function handleDispatchPcb(
  ctxReq: SubsessionRequestContext,
  role: PcbSessionRole,
  taskId: string,
): Promise<Response> {
  const { body, effectiveBrief, parentSessionId, cwd } = ctxReq;

  if (role === "pcb_handoff") {
    const briefExists = await fs
      .access(path.join(cwd, ".eda-agent", "pcb-brief.yaml"))
      .then(() => true)
      .catch(() => false);
    return ok(
      {
        ok: false,
        code: "deprecated_role_superseded",
        recommended_role: briefExists ? "pcb_floorplan" : "audit",
        error: briefExists
          ? '门禁拦截：PCB 交接（pcb_handoff）已被 S4 终审（audit）取代，且 `.eda-agent/pcb-brief.yaml` 已落盘，禁止再派发 pcb_handoff！请直接调用 `subsession(action="handoff_to_pcb")` 拉起顶层「PCB 编排」（`pcb_floorplan`）接棒协商板框与宏观布局。'
          : '门禁拦截：PCB 交接（pcb_handoff）已被 S4 终审与交接官（`role="audit"`, `audit_scope="project"`）统一取代，禁止再单独派发 pcb_handoff。请改派 `subsession(action="dispatch", role="audit", audit_scope="project")` 一次完成终审与 `.eda-agent/pcb-brief.yaml` 建档。',
      },
      { status: 409 },
    );
  }
  const requestedModuleId = body.module_id?.trim() || taskId || "";
  if (role === "pcb_layout" && !requestedModuleId) {
    return ok(
      {
        ok: false,
        error: 'pcb_layout 派发必须提供 module_id（或 task_id）以绑定局部拼块模块 ID',
      },
      { status: 400 },
    );
  }

  // Block-First lean dispatch: ZERO legacy pcbGate / dispatchEpoch / regionBox bureaucracy!
  // Only bind `moduleId` write isolation onto `pcb_layout` so parallel subsessions never clobber each other.
  const lockedRefs = Array.isArray(body.refs)
    ? body.refs.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [];

  const pcbRoleTag: Record<PcbSessionRole, string> = {
    pcb_handoff: "PCB交接",
    pcb_floorplan: "PCB规划",
    pcb_layout: "PCB局部",
    pcb_review: "PCB终审",
  };
  const sessionTitle =
    role === "pcb_layout"
      ? `[${pcbRoleTag[role]}] ${requestedModuleId}`
      : `[${pcbRoleTag[role]}] ${requestedModuleId || (role === "pcb_floorplan" ? "整板规划" : "终审调优")}`;

  const created = await control.sessions.create({
    name: sessionTitle,
    cwd,
    parentSessionId,
    designDomain: "pcb",
    agentRole: role,
    provider: body.provider,
    model: body.model,
    thinkingLevel: body.thinking_level,
  });

  if (role === "pcb_layout" && requestedModuleId) {
    setSessionIdentityScope(created.session.id, {
      moduleId: requestedModuleId,
      dispatchEpoch: null,
    });
  }

  const requestedStagedId = body.staged_id?.trim() || undefined;
  let dispatchPrompt = buildPcbDispatchBrief(role, {
    moduleId: requestedModuleId || undefined,
    stagedId: requestedStagedId,
    refs: lockedRefs,
    brief: effectiveBrief,
  });

  const pcbRecallQuery = [
    role,
    requestedModuleId,
    ...lockedRefs.slice(0, 8),
    effectiveBrief,
  ]
    .filter(Boolean)
    .join(" ");
  dispatchPrompt = await appendDispatchRecall(dispatchPrompt, role, pcbRecallQuery);

  const ctx = parentSessionId
    ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
    : { source: "ui" as const, chain: [] };

  try {
    await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);
  } catch (promptErr) {
    await control.sessions.delete(created.session.id).catch(() => {});
    throw promptErr;
  }

  return ok({
    ok: true,
    action: "dispatch",
    role,
    ...(requestedModuleId ? { module_id: requestedModuleId } : {}),
    ...(requestedStagedId ? { staged_id: requestedStagedId } : {}),
    ...(lockedRefs.length > 0 ? { refs: lockedRefs } : {}),
    session_id: created.session.id,
    session_name: created.session.name,
    model_resolved: {
      provider: created.session.provider,
      modelId: created.session.modelId,
      thinkingLevel: created.session.thinkingLevel,
    },
    auto_callback_enabled: true,
    note: `已派发 ${pcbRoleTag[role]} 子会话并挂载至侧边栏。请结束本轮等待子会话推进并避免轮询。`,
  });
}

export async function handleDispatchAudit(
  ctxReq: SubsessionRequestContext,
  taskId: string,
): Promise<Response> {
  const { body, effectiveBrief, parentSessionId, cwd } = ctxReq;

  const auditScope: "page" | "project" =
    body.audit_scope === "project"
      ? "project"
      : body.audit_scope === "page"
        ? "page"
        : body.target_page?.trim()
          ? "page"
          : "project";
  const targetPage = body.target_page?.trim() || undefined;
  const label =
    auditScope === "project"
      ? "全工程整体审计"
      : `图页审计: ${targetPage || "当前页"}`;

  const created = await control.sessions.create({
    name: `[审计] ${label}`,
    cwd,
    parentSessionId,
    agentRole: "audit",
    provider: body.provider,
    model: body.model,
    thinkingLevel: body.thinking_level,
  });

  // Resolve task_id(s) belonging to targetPage from plan.yaml so single-page audit
  // can bind exact task scope for part promotion & subcircuit harvesting (no audit_task_scope failure).
  let pageTaskIds: string[] = [];
  if (auditScope === "page") {
    if (taskId) {
      pageTaskIds = [taskId];
    } else if (targetPage) {
      const planForAudit = await fetchDaemonPlan(cwd);
      if (planForAudit?.tasks?.length) {
        const normPage = targetPage.toLowerCase();
        pageTaskIds = planForAudit.tasks
          .filter((t) => (t.target_page ?? "").trim().toLowerCase() === normPage)
          .map((t) => t.id);
      }
    }
  }

  let dispatchPrompt = buildAuditDispatchBrief(auditScope, targetPage, effectiveBrief, pageTaskIds);
  const auditRecallQuery = [label, targetPage, effectiveBrief].filter(Boolean).join(" ");
  dispatchPrompt = await appendDispatchRecall(dispatchPrompt, "audit", auditRecallQuery);
  const ctx = parentSessionId
    ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
    : { source: "ui" as const, chain: [] };

  try {
    await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);
  } catch (promptErr) {
    await control.sessions.delete(created.session.id).catch(() => {});
    throw promptErr;
  }

  return ok({
    ok: true,
    action: "dispatch",
    role: "audit",
    audit_scope: auditScope,
    ...(targetPage ? { target_page: targetPage } : {}),
    session_id: created.session.id,
    session_name: created.session.name,
    model_resolved: {
      provider: created.session.provider,
      modelId: created.session.modelId,
      thinkingLevel: created.session.thinkingLevel,
    },
    auto_callback_enabled: true,
    note: "已派发审图审计子会话并挂载至侧边栏二级菜单。审计完成后调用 submit_artifact 落盘报告会自动回调唤醒你——现在请立即结束本轮回复，向用户简要说明已启动审计即可，严禁循环轮询。",
  });
}
