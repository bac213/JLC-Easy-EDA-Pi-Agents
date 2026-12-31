import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { ok } from "@/lib/api";
import { sessionProcessStates, type PcbSessionRole } from "@/lib/control/types";
import { getPendingDialogs, setSessionIdentityScope } from "@/lib/pi/manager";
import {
  fetchDaemonPcbReviewContract,
  fetchDaemonPlan,
} from "@/lib/eda/subsession/daemonClient";
import {
  appendDispatchRecall,
  buildAuditDispatchBrief,
  buildPcbDispatchBrief,
} from "@/lib/eda/subsession/dispatchBriefs";
import { normCwdPath, readClosedSubsessions } from "@/lib/eda/subsession/helpers";
import type { PcbReviewStage, SubsessionRequestContext } from "@/lib/eda/subsession/types";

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
  const isPcbLayoutReworkMode = role === "pcb_layout" && body.rework_mode === true;
  if (role === "pcb_layout" && !requestedModuleId) {
    return ok(
      {
        ok: false,
        error: 'pcb_layout 派发必须提供 module_id（或 task_id）以绑定局部拼块或热区返工 ID',
      },
      { status: 400 },
    );
  }
  const lockedRefsCheck = Array.isArray(body.refs)
    ? body.refs.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [];
  if (isPcbLayoutReworkMode && lockedRefsCheck.length === 0) {
    return ok(
      {
        ok: false,
        error: 'pcb_layout 热区返工模式（rework_mode=true）必须提供非空 refs[] 器件清单以锁定沙箱作用域',
      },
      { status: 400 },
    );
  }

  // Gate 1 (pcb_review / pcb_silkscreen single-active mutex + stage prerequisites) & Gate 4 (silkscreen requires electrical signoff)
  const requestedStagedId = body.staged_id?.trim() || undefined;
  const resolvedReviewStage: PcbReviewStage | undefined =
    role === "pcb_review"
      ? body.review_stage === "land_placement" ||
        body.review_stage === "electrical_signoff" ||
        body.review_stage === "final_export"
        ? body.review_stage
        : requestedStagedId
          ? "land_placement"
          : "electrical_signoff"
      : undefined;

  if ((role === "pcb_review" || role === "pcb_silkscreen") && cwd) {
    const db = await getDb();
    const closedMap = readClosedSubsessions(db);
    const normWs = normCwdPath(cwd);
    const existingRows = (parentSessionId
      ? db
          .select({
            id: sessionsTable.id,
            name: sessionsTable.name,
            cwd: sessionsTable.cwd,
            agentRole: sessionsTable.agentRole,
          })
          .from(sessionsTable)
          .where(eq(sessionsTable.parentSessionId, parentSessionId))
          .all()
      : db
          .select({
            id: sessionsTable.id,
            name: sessionsTable.name,
            cwd: sessionsTable.cwd,
            agentRole: sessionsTable.agentRole,
          })
          .from(sessionsTable)
          .all()
    ).filter(
      (r) =>
        r.agentRole === role &&
        normCwdPath(r.cwd) === normWs &&
        !closedMap[r.id]?.closed,
    );

    if (existingRows.length > 0) {
      const procList = (await control.processes.list()).processes;
      const procStates = sessionProcessStates(procList);
      const activeBusy = existingRows.find(
        (r) => procStates[r.id] === "working" || getPendingDialogs(r.id).length > 0,
      );
      if (activeBusy) {
        return ok(
          {
            ok: false,
            code: `${role}_already_working`,
            active_session_id: activeBusy.id,
            active_session_name: activeBusy.name,
            error: `门禁拦截（Gate 1 · 单画布互斥）：当前已有正在运行/等待交互的 ${role} 子会话 ${activeBusy.name} (${activeBusy.id})，严禁重复派发并发抢画布！如需补充或纠偏请改用 subsession(action="message", session_id="${activeBusy.id}", ...)。`,
          },
          { status: 409 },
        );
      }
      if (body.rework !== true) {
        const reusable = existingRows[existingRows.length - 1];
        return ok(
          {
            ok: false,
            code: `${role}_reuse_existing`,
            existing_session_id: reusable.id,
            existing_session_name: reusable.name,
            error: `门禁拦截（Gate 1 · 复用既有会话）：已存在未关闭的 ${role} 子会话 ${reusable.name} (${reusable.id})，请直接复用 subsession(action="message", session_id="${reusable.id}", ${role === "pcb_review" ? `review_stage="${resolvedReviewStage ?? "electrical_signoff"}", ` : ""}prompt="...") 保持上下文连续；如确需开全新会话请先 close 旧会话或传 rework=true。`,
          },
          { status: 409 },
        );
      }
    }
  }

  if (role === "pcb_review" && resolvedReviewStage === "land_placement") {
    if (!requestedStagedId) {
      return ok(
        {
          ok: false,
          code: "land_placement_requires_staged_id",
          error: '门禁拦截（Gate 1）：review_stage="land_placement" 必须提供由 eda_pcb_block_pack 生成的 staged_id！若已完成摆件落盘与布线，请改传 review_stage="electrical_signoff"。',
        },
        { status: 400 },
      );
    }
    const stagedPath = path.join(cwd, ".eda-agent", "pcb-staged", `${requestedStagedId}.json`);
    try {
      const stagedRaw = JSON.parse(await fs.readFile(stagedPath, "utf8")) as { status?: string };
      if (stagedRaw.status === "applied") {
        return ok(
          {
            ok: false,
            code: "staged_patch_already_applied",
            staged_id: requestedStagedId,
            error: `门禁拦截（Gate 1）：暂存单 ${requestedStagedId} 已落盘（status="applied"），不可重复派发 land_placement！若要终审实板布线请传 review_stage="electrical_signoff"；若需重排请先重跑 eda_pcb_block_pack 生成新 staged_id。`,
          },
          { status: 409 },
        );
      }
    } catch {
      return ok(
        {
          ok: false,
          code: "staged_patch_not_found",
          staged_id: requestedStagedId,
          error: `门禁拦截（Gate 1）：未在 .eda-agent/pcb-staged/ 找到暂存单 ${requestedStagedId}！请先运行 eda_pcb_block_pack 生成有效 staged_id。`,
        },
        { status: 409 },
      );
    }
  }

  if (role === "pcb_review" && resolvedReviewStage === "final_export") {
    const expCheck = await fetchDaemonPcbReviewContract(cwd, "silkscreen_dispatch");
    if (!expCheck.ok) {
      return ok(
        {
          ok: false,
          code: expCheck.code || "export_requires_electrical_signoff",
          error: `门禁拦截（Gate 1/5）：尚未通过当前铜皮版本的 electrical_signoff 签收，禁止直接派发 final_export！请先派发 review_stage="electrical_signoff" 完成四重终审。`,
          contract: expCheck.contract,
        },
        { status: 409 },
      );
    }
  }

  if (role === "pcb_silkscreen") {
    const silkGate = await fetchDaemonPcbReviewContract(cwd, "silkscreen_dispatch");
    if (!silkGate.ok) {
      return ok(
        {
          ok: false,
          code: silkGate.code || "silkscreen_requires_electrical_signoff",
          error:
            silkGate.error ||
            '门禁拦截（Gate 4）：电气绝对优先！必须先由 pcb_review 完成当前铜皮版本的 electrical_signoff 签收后才允许派发 pcb_silkscreen。',
          contract: silkGate.contract,
        },
        { status: 409 },
      );
    }
  }

  // Block-First lean dispatch: ZERO legacy pcbGate / dispatchEpoch / regionBox bureaucracy!
  // Only bind `moduleId` write isolation onto `pcb_layout` so parallel subsessions never clobber each other.
  const lockedRefs = Array.isArray(body.refs)
    ? body.refs.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [];
  const fixNotes = Array.isArray(body.fix_notes)
    ? body.fix_notes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  const exportKinds = Array.isArray(body.export_kinds)
    ? body.export_kinds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];

  const pcbRoleTag: Record<PcbSessionRole, string> = {
    pcb_handoff: "PCB交接",
    pcb_floorplan: "PCB规划",
    pcb_layout: "PCB局部",
    pcb_review: "PCB终审",
    pcb_silkscreen: "PCB丝印",
  };
  const reviewStageLabel: Record<PcbReviewStage, string> = {
    land_placement: "审单落盘",
    electrical_signoff: "电气四重终审",
    final_export: "终审导出",
  };
  const sessionTitle =
    role === "pcb_layout"
      ? `[${isPcbLayoutReworkMode ? "PCB热区返工" : pcbRoleTag[role]}] ${requestedModuleId}`
      : `[${pcbRoleTag[role]}] ${
          requestedModuleId ||
          (role === "pcb_floorplan"
            ? "整板规划"
            : role === "pcb_silkscreen"
              ? "丝印与板面美工"
              : resolvedReviewStage
                ? reviewStageLabel[resolvedReviewStage]
                : "终审调优")
        }`;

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
      ...(isPcbLayoutReworkMode && lockedRefs.length > 0 ? { reworkRefs: lockedRefs } : {}),
      dispatchEpoch: null,
    });
  }

  let dispatchPrompt = buildPcbDispatchBrief(role, {
    moduleId: requestedModuleId || undefined,
    stagedId: requestedStagedId,
    reviewStage: resolvedReviewStage,
    authorizeApply: body.authorize_apply === true,
    exportKinds,
    fixNotes,
    refs: lockedRefs,
    reworkMode: isPcbLayoutReworkMode,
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
    ...(resolvedReviewStage ? { review_stage: resolvedReviewStage } : {}),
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
