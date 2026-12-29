import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { ok } from "@/lib/api";
import { sessionProcessStates } from "@/lib/control/types";
import {
  cancelAllPendingDialogs,
  clearSessionIdentityScope,
  getPendingDialogs,
  getSessionIdentityScope,
  stopProcess,
} from "@/lib/pi/manager";
import { normalizeAgentRole } from "@/lib/pi/roles";
import { cancelParentWakeup, scheduleParentWakeup } from "@/lib/eda/subsessionCallback";
import {
  fetchDaemonModule,
  fetchDaemonPcbReviewContract,
  fetchDaemonPlan,
  updateDaemonTaskStatus,
} from "@/lib/eda/subsession/daemonClient";
import { formatPcbReviewMessageEnvelope } from "@/lib/eda/subsession/dispatchBriefs";
import {
  countFileLinesSafe,
  extractLastAssistantExcerpt,
  LOCKED_OR_LATER,
  normCwdPath,
  readClosedSubsessions,
  SELECTION_ACTIVE_STATUSES,
  writeClosedSubsessions,
} from "@/lib/eda/subsession/helpers";
import type { PcbReviewStage, SubsessionRequestContext } from "@/lib/eda/subsession/types";

declare global {
  var __pinionStatusPollGuard: Map<string, { lastPollAt: number; consecutiveWorkingPolls: number }> | undefined;
}

const STATUS_POLL_THROTTLE_WINDOW_MS = 20_000;

function statusPollGuardMap() {
  if (!globalThis.__pinionStatusPollGuard) {
    globalThis.__pinionStatusPollGuard = new Map();
  }
  return globalThis.__pinionStatusPollGuard;
}

/** Test helper to reset anti-polling throttle state cleanly between runs. */
export function resetStatusPollGuard(): void {
  globalThis.__pinionStatusPollGuard?.clear();
}

export async function handleStatus(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;
  const db = await getDb();
  const closedMap = readClosedSubsessions(db);
  const includeClosed = body.include_closed === true;
  const normWs = cwd ? normCwdPath(cwd) : "";
  const rows = parentSessionId
    ? db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.parentSessionId, parentSessionId))
        .all()
    : normWs
      ? db
          .select()
          .from(sessionsTable)
          .all()
          .filter((r) => normCwdPath(r.cwd) === normWs)
      : [];

  const allChildRows = rows.filter(
    (r) =>
      r.id !== parentSessionId &&
      (r.agentRole === "selection" ||
        r.agentRole === "script" ||
        r.agentRole === "audit" ||
        r.agentRole === "pcb_handoff" ||
        r.agentRole === "pcb_floorplan" ||
        r.agentRole === "pcb_layout" ||
        r.agentRole === "pcb_review" ||
        r.agentRole === "pcb_silkscreen"),
  );
  const closedCount = allChildRows.filter((r) => Boolean(closedMap[r.id]?.closed)).length;
  const childRows = includeClosed
    ? allChildRows
    : allChildRows.filter((r) => !closedMap[r.id]?.closed);

  const procList = (await control.processes.list()).processes;
  const procStates = sessionProcessStates(procList);
  const isPcbCaller = callerRole === "pcb_floorplan";
  const plan = cwd && !isPcbCaller ? await fetchDaemonPlan(cwd) : null;
  const hasPcbChild = childRows.some(
    (r) =>
      r.agentRole === "pcb_review" ||
      r.agentRole === "pcb_layout" ||
      r.agentRole === "pcb_silkscreen",
  );
  const pcbContractRes = cwd && (isPcbCaller || hasPcbChild) ? await fetchDaemonPcbReviewContract(cwd) : null;

  // Gate 6: Anti-polling circuit breaker when an AI parent spams `subsession(status)` while children are actively working
  if (!isHumanUi) {
    const workingIds = childRows
      .filter((r) => (procStates[r.id] ?? "idle") === "working")
      .map((r) => r.id)
      .sort();
    const pollKey = `${parentSessionId || normWs || "global"}::${workingIds.join(",")}`;
    const guard = statusPollGuardMap();
    if (workingIds.length > 0) {
      const now = Date.now();
      const prev = guard.get(pollKey);
      if (prev && now - prev.lastPollAt < STATUS_POLL_THROTTLE_WINDOW_MS) {
        prev.lastPollAt = now;
        prev.consecutiveWorkingPolls += 1;
        const retryAfterSec = Math.max(5, Math.ceil(STATUS_POLL_THROTTLE_WINDOW_MS / 1000));
        return ok(
          {
            ok: false,
            code: "poll_throttled",
            retry_after_sec: retryAfterSec,
            consecutive_polls: prev.consecutiveWorkingPolls,
            working_session_ids: workingIds,
            ...(pcbContractRes?.contract ? { pcb_review_contract: pcbContractRes.contract } : {}),
            error: `门禁拦截（Gate 6 · 禁止空轮询）：子会话 ${workingIds.join(", ")} 仍在后台运行中（已连续空轮询 ${prev.consecutiveWorkingPolls} 次）。子会话完成并调用交卷工具后系统会自动回调唤醒你，请立即结束本轮回复等待自动回调，严禁循环调 subsession(status)！`,
          },
          { status: 429 },
        );
      }
      guard.set(pollKey, { lastPollAt: now, consecutiveWorkingPolls: 1 });
    } else {
      // Clear stale poll records for this parent once children are idle
      const prefix = `${parentSessionId || normWs || "global"}::`;
      for (const k of guard.keys()) {
        if (k.startsWith(prefix)) guard.delete(k);
      }
    }
  }

  const subsessions = await Promise.all(
    childRows.map(async (r) => {
      // Infer task_id from "[选型] T1-power: ..." or "[PCB局部] M1" title prefix
      const taskMatch = r.name.match(/^\[(?:选型|脚本|PCB局部)\]\s*([^:：\s]+)/);
      const scope = getSessionIdentityScope(r.id);
      const inferredTaskId = scope?.moduleId ?? taskMatch?.[1];
      const task = inferredTaskId ? plan?.tasks.find((t) => t.id === inferredTaskId) : undefined;
      const isSchRole = r.agentRole === "selection" || r.agentRole === "script";
      const artifact =
        cwd && inferredTaskId && isSchRole ? await fetchDaemonModule(cwd, inferredTaskId) : null;

      let lastReply: string | null = null;
      try {
        const snap = await control.sessions.getMessages(r.id);
        lastReply = extractLastAssistantExcerpt(snap.messages);
      } catch {
        lastReply = null;
      }

      const pendingDialogs = getPendingDialogs(r.id);
      const procState = procStates[r.id] ?? "idle";
      const closedMeta = closedMap[r.id];
      const isEmptyShell =
        !lastReply && procState !== "working" && pendingDialogs.length === 0;
      const planChangesCount = artifact?.plan_changes?.length ?? 0;

      return {
        session_id: r.id,
        name: r.name,
        role: r.agentRole,
        task_id: inferredTaskId ?? null,
        ...(r.targetPage ? { target_page: r.targetPage } : {}),
        ...(scope?.moduleId ? { module_id: scope.moduleId } : {}),
        ...(scope?.dispatchEpoch ? { dispatch_epoch: scope.dispatchEpoch } : {}),
        plan_status: task?.status ?? null,
        process_state: procState,
        waiting_for_user_dialog: pendingDialogs.length > 0,
        ...(closedMeta?.closed
          ? {
              closed: true,
              closed_at: closedMeta.closedAt,
              ...(closedMeta.reason ? { close_reason: closedMeta.reason } : {}),
            }
          : {}),
        ...(isEmptyShell ? { empty_shell: true } : {}),
        model: r.modelId ? `${r.provider ? `${r.provider}/` : ""}${r.modelId}` : null,
        ...(!isEmptyShell && artifact?.exists
          ? {
              artifact: {
                circuit_yaml: artifact.circuit_yaml_path,
                design_md: artifact.design_md_path,
                stats: artifact.stats,
                plan_changes_count: planChangesCount,
                ...(task?.status === "selection_review" &&
                Array.isArray(artifact.plan_changes) &&
                artifact.plan_changes.length > 0
                  ? {
                      plan_changes_preview: artifact.plan_changes
                        .slice(0, 3)
                        .map((c) => (c.length > 100 ? `${c.slice(0, 97)}...` : c)),
                    }
                  : {}),
                ...(artifact.error ? { error: artifact.error } : {}),
              },
            }
          : {}),
        ...(lastReply ? { last_reply_excerpt: lastReply } : {}),
      };
    }),
  );

  const waitingDialogSubs = subsessions.filter((s) => s.waiting_for_user_dialog);
  const workingSubs = subsessions.filter((s) => s.process_state === "working");
  const activeScriptTasks = Array.from(
    new Set(
      subsessions
        .filter(
          (s) =>
            s.role === "script" &&
            (s.process_state === "working" || s.waiting_for_user_dialog),
        )
        .map((s) => s.task_id)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const statusHint =
    waitingDialogSubs.length > 0
      ? `子会话 ${waitingDialogSubs.map((s) => s.task_id || s.session_id).join("、")} 正等待用户在侧边栏子会话中拍板决策卡，请先结束本轮提醒用户处理，不要轮询。`
      : workingSubs.length > 0
        ? "子会话仍在后台推进，本轮完成后系统会自动回调唤醒主会话，请立即结束本轮等待自动回调，严禁循环轮询。"
        : undefined;

  return ok({
    ok: true,
    action: "status",
    concurrency: {
      active_selection_task:
        plan?.tasks.find((t) => SELECTION_ACTIVE_STATUSES.has(t.status))?.id ?? null,
      active_script_tasks: activeScriptTasks,
      working_count: workingSubs.length,
    },
    ...(isPcbCaller
      ? {}
      : {
          plan_tasks: (plan?.tasks ?? []).map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            ...(t.target_page ? { target_page: t.target_page } : {}),
            depends_on: t.depends_on,
          })),
        }),
    ...(pcbContractRes?.contract ? { pcb_review_contract: pcbContractRes.contract } : {}),
    subsessions,
    ...(closedCount > 0 ? { closed_count: closedCount } : {}),
    ...(statusHint ? { hint: statusHint } : {}),
  });
}

export async function handleClose(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;
  const sessionId = body.session_id?.trim() || "";
  const reason = body.reason?.trim() || undefined;
  const force = body.force === true;
  if (!sessionId) {
    return ok({ ok: false, error: "close 必须提供 session_id" }, { status: 400 });
  }
  if (parentSessionId && sessionId === parentSessionId) {
    return ok(
      { ok: false, code: "cannot_close_self", error: "禁止关闭当前主会话自身" },
      { status: 400 },
    );
  }

  if (
    !isHumanUi &&
    callerRole !== null &&
    callerRole !== "orchestrator" &&
    callerRole !== "pcb_floorplan" &&
    callerRole !== "general"
  ) {
    return ok(
      {
        ok: false,
        code: "role_boundary_violation",
        error: `角色 ${callerRole} 无权关闭子会话（仅限 orchestrator / pcb_floorplan / general）。`,
      },
      { status: 403 },
    );
  }

  const db = await getDb();
  const targetRow = db
    .select({
      id: sessionsTable.id,
      name: sessionsTable.name,
      cwd: sessionsTable.cwd,
      parentSessionId: sessionsTable.parentSessionId,
      agentRole: sessionsTable.agentRole,
    })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
    .get();
  if (!targetRow) {
    return ok(
      { ok: false, code: "session_not_found", error: `未找到子会话 ${sessionId}` },
      { status: 404 },
    );
  }

  if (!isHumanUi) {
    const sameWorkspace = !cwd || normCwdPath(targetRow.cwd) === normCwdPath(cwd);
    let inParentLineage = false;
    if (parentSessionId) {
      let cursorParent = targetRow.parentSessionId?.trim() || null;
      for (let hop = 0; hop < 4 && cursorParent; hop++) {
        if (cursorParent === parentSessionId) {
          inParentLineage = true;
          break;
        }
        const anc = db
          .select({ parentSessionId: sessionsTable.parentSessionId })
          .from(sessionsTable)
          .where(eq(sessionsTable.id, cursorParent))
          .get();
        cursorParent = anc?.parentSessionId?.trim() || null;
      }
    }
    const isSubsessionRow = Boolean(targetRow.parentSessionId);
    const allowed = parentSessionId
      ? inParentLineage && sameWorkspace
      : isSubsessionRow && sameWorkspace;
    if (!allowed) {
      return ok(
        {
          ok: false,
          code: "session_ownership_violation",
          error: `无权关闭非同工作区或非直属派生的子会话 ${sessionId}`,
        },
        { status: 403 },
      );
    }
  }

  const procList = (await control.processes.list()).processes;
  const procStates = sessionProcessStates(procList);
  const hasLiveProc = procList.some((p) => p.sessionId === sessionId);
  const pendingDialogs = getPendingDialogs(sessionId);
  const previousState: "working" | "awaiting" | "idle" | "stopped" =
    pendingDialogs.length > 0
      ? "awaiting"
      : (procStates[sessionId] ?? (hasLiveProc ? "idle" : "stopped"));

  const closedMap = readClosedSubsessions(db);
  const existingClosed = closedMap[sessionId];
  if (!existingClosed?.closed && (previousState === "working" || previousState === "awaiting") && !force) {
    return ok(
      {
        ok: false,
        code: "subsession_busy",
        session_id: sessionId,
        previous_state: previousState,
        error: `子会话 ${sessionId} 当前状态为 ${previousState}（仍在运行或等待用户决策），默认不强行中断；若确认终止并归档，请传 force=true。`,
      },
      { status: 409 },
    );
  }

  const wakeupCancelled = cancelParentWakeup(sessionId);
  let processStopped = false;
  if (hasLiveProc) {
    if (force) {
      cancelAllPendingDialogs(sessionId);
      processStopped = stopProcess(sessionId, { force: true, reason: "aborted" });
    } else if (previousState === "idle" || existingClosed?.closed) {
      processStopped = stopProcess(sessionId, { force: false, reason: "closed" });
    }
  }
  clearSessionIdentityScope(sessionId);

  const closedAt = existingClosed?.closedAt ?? new Date().toISOString();
  closedMap[sessionId] = {
    closed: true,
    closedAt,
    ...(reason ? { reason } : existingClosed?.reason ? { reason: existingClosed.reason } : {}),
    ...(parentSessionId
      ? { closedBy: parentSessionId }
      : existingClosed?.closedBy
        ? { closedBy: existingClosed.closedBy }
        : {}),
  };
  writeClosedSubsessions(db, closedMap);

  return ok({
    ok: true,
    action: "close",
    session_id: sessionId,
    previous_state: previousState,
    closed: true,
    closed_at: closedAt,
    ...(existingClosed?.closed ? { already_closed: true } : {}),
    ...(processStopped ? { process_stopped: true } : {}),
    ...(wakeupCancelled ? { wakeup_cancelled: true } : {}),
    ...(force ? { forced: true } : {}),
    ...(reason ? { reason } : {}),
  });
}

export async function handleMessage(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, isHumanUi, parentSessionId, cwd } = ctxReq;
  const sessionId = body.session_id?.trim() || "";
  const rawPrompt = body.prompt?.trim() || body.brief?.trim() || "";
  if (!sessionId || !rawPrompt) {
    return ok({ ok: false, error: "message 必须提供 session_id 与 prompt" }, { status: 400 });
  }
  const db = await getDb();
  const closedMap = readClosedSubsessions(db);
  if (closedMap[sessionId]?.closed) {
    return ok(
      {
        ok: false,
        code: "subsession_closed",
        error: `子会话 ${sessionId} 已关闭归档，禁止继续发送指令；如需继续请重新 dispatch 新子会话。`,
      },
      { status: 409 },
    );
  }
  const targetRow = db
    .select({
      id: sessionsTable.id,
      parentSessionId: sessionsTable.parentSessionId,
      agentRole: sessionsTable.agentRole,
      cwd: sessionsTable.cwd,
    })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId))
    .get();
  if (!isHumanUi && parentSessionId) {
    if (!targetRow || targetRow.parentSessionId !== parentSessionId) {
      return ok(
        {
          ok: false,
          code: "session_ownership_violation",
          error: `会话 ${parentSessionId} 无权向非直属子会话 ${sessionId} 注入指令`,
        },
        { status: 403 },
      );
    }
  }

  let effectivePrompt = rawPrompt;
  const targetRole = targetRow?.agentRole ? normalizeAgentRole(targetRow.agentRole) : null;
  const targetCwd = (targetRow?.cwd || cwd || "").trim();
  if (targetRole === "pcb_review") {
    const reviewStage: PcbReviewStage | undefined =
      body.review_stage === "land_placement" ||
      body.review_stage === "electrical_signoff" ||
      body.review_stage === "final_export"
        ? body.review_stage
        : undefined;
    const stagedId = body.staged_id?.trim() || undefined;
    if (reviewStage === "land_placement" && targetCwd) {
      if (!stagedId) {
        return ok(
          {
            ok: false,
            code: "land_placement_requires_staged_id",
            error: '门禁拦截（Gate 1）：向 pcb_review 发 review_stage="land_placement" 消息时必须提供有效 staged_id！',
          },
          { status: 400 },
        );
      }
      const stagedPath = path.join(targetCwd, ".eda-agent", "pcb-staged", `${stagedId}.json`);
      const exists = await fs.access(stagedPath).then(() => true).catch(() => false);
      if (!exists) {
        return ok(
          {
            ok: false,
            code: "staged_patch_not_found",
            staged_id: stagedId,
            error: `门禁拦截（Gate 1）：未找到暂存单 ${stagedId}，请先运行 eda_pcb_block_pack 生成有效暂存单。`,
          },
          { status: 409 },
        );
      }
    }
    if (reviewStage === "final_export" && targetCwd) {
      const expCheck = await fetchDaemonPcbReviewContract(targetCwd, "silkscreen_dispatch");
      if (!expCheck.ok) {
        return ok(
          {
            ok: false,
            code: expCheck.code || "export_requires_electrical_signoff",
            error: '门禁拦截（Gate 1/5）：尚未通过当前铜皮版本的 electrical_signoff 签收，禁止直接指令 pcb_review 执行 final_export！',
            contract: expCheck.contract,
          },
          { status: 409 },
        );
      }
    }
    const fixNotes = Array.isArray(body.fix_notes)
      ? body.fix_notes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : undefined;
    const exportKinds = Array.isArray(body.export_kinds)
      ? body.export_kinds.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : undefined;
    effectivePrompt = formatPcbReviewMessageEnvelope(rawPrompt, {
      reviewStage,
      stagedId,
      authorizeApply: body.authorize_apply,
      fixNotes,
      exportKinds,
    });
  }

  const ctx = parentSessionId
    ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
    : { source: "ui" as const, chain: [] };
  // Pass streamingBehavior="steer" so intervening on an actively working child queues cleanly instead of 409!
  await control.sessions.prompt(sessionId, { message: effectivePrompt, streamingBehavior: "steer" }, ctx);
  return ok({
    ok: true,
    action: "message",
    session_id: sessionId,
    ...(body.review_stage ? { review_stage: body.review_stage } : {}),
    auto_callback_enabled: true,
    note: "已向子会话发送指令（若子会话正忙将自动以 steer 介入）。子会话完成本轮交付后会自动回调唤醒你，请立即结束本轮不要轮询。",
  });
}

export async function handleNotifyParent(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, headerSessionId, isHumanUi, parentSessionId, cwd } = ctxReq;
  const childSessionId = body.session_id?.trim() || "";
  if (!isHumanUi && headerSessionId && childSessionId && headerSessionId !== childSessionId) {
    return ok(
      { ok: false, code: "session_id_mismatch", error: "notify_parent 的 session_id 与调用者会话不匹配" },
      { status: 403 },
    );
  }
  const db = await getDb();
  const closedMap = readClosedSubsessions(db);
  if (childSessionId && closedMap[childSessionId]?.closed) {
    return ok({ ok: true, action: "notify_parent", notified: false, reason: "session_closed" });
  }
  const childRow = childSessionId
    ? db
        .select({
          id: sessionsTable.id,
          name: sessionsTable.name,
          cwd: sessionsTable.cwd,
          agentRole: sessionsTable.agentRole,
          parentSessionId: sessionsTable.parentSessionId,
        })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, childSessionId))
        .get()
    : undefined;

  const rawRole = childRow?.agentRole
    ? normalizeAgentRole(childRow.agentRole)
    : typeof body.role === "string"
      ? body.role.trim().toLowerCase()
      : "";
  const role =
    rawRole === "library" ||
    rawRole === "script" ||
    rawRole === "audit" ||
    rawRole === "selection" ||
    rawRole === "pcb_handoff" ||
    rawRole === "pcb_floorplan" ||
    rawRole === "pcb_layout" ||
    rawRole === "pcb_review" ||
    rawRole === "pcb_silkscreen"
      ? rawRole
      : "selection";
  const isPcbRole =
    role === "pcb_handoff" ||
    role === "pcb_floorplan" ||
    role === "pcb_layout" ||
    role === "pcb_review" ||
    role === "pcb_silkscreen";
  const taskId =
    body.task_id?.trim() ||
    body.module_id?.trim() ||
    (isPcbRole
      ? body.gate_action?.trim()
        ? `pcb-${body.gate_action.trim()}`
        : role
      : role === "audit"
        ? body.gate_action?.trim()
          ? `pcb-${body.gate_action.trim()}`
          : body.audit_scope === "project"
            ? "project-audit"
            : `page-audit-${body.target_page?.trim() || "current"}`
        : "");
  if (!childSessionId || !taskId) {
    return ok(
      { ok: false, error: "notify_parent 必须提供 session_id 与 task_id" },
      { status: 400 },
    );
  }

  // If childRow exists in DB, strictly trust its DB parentSessionId (never let a root session inject via body.parent_session_id)
  const resolvedParentId = childRow ? (childRow.parentSessionId?.trim() || null) : (parentSessionId || null);
  if (!resolvedParentId || resolvedParentId === childSessionId) {
    return ok({ ok: true, action: "notify_parent", notified: false, reason: "no_parent_session" });
  }

  const parentRow = db
    .select({ id: sessionsTable.id, agentRole: sessionsTable.agentRole })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, resolvedParentId))
    .get();

  if (!parentRow) {
    return ok({ ok: true, action: "notify_parent", notified: false, reason: "parent_not_found" });
  }

  const effectiveCwd =
    (childRow?.cwd || cwd || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const mod =
    (role === "selection" || role === "library" || role === "script") && effectiveCwd
      ? await fetchDaemonModule(effectiveCwd, taskId)
      : null;

  const resolvedDesignMdPath = body.design_md_path || mod?.design_md_path;
  const designMdLines = await countFileLinesSafe(resolvedDesignMdPath);

  const scheduled = scheduleParentWakeup({
    childSessionId,
    childSessionName: childRow?.name,
    parentSessionId: parentRow.id,
    parentRole: normalizeAgentRole(parentRow.agentRole),
    taskId,
    role,
    summary: body.summary,
    newStatus: body.new_status,
    verdict: body.verdict,
    auditScope: body.audit_scope,
    targetPage: body.target_page,
    reportMdPath: body.report_md_path,
    circuitYamlPath: body.circuit_yaml_path || mod?.circuit_yaml_path,
    designMdPath: resolvedDesignMdPath,
    ...(typeof designMdLines === "number" ? { designMdLines } : {}),
    stats: mod?.stats,
    planChanges: mod?.plan_changes,
    ports: mod?.ports,
    ...(mod?.needs_build_refs && mod.needs_build_refs.length > 0
      ? { needsBuildRefs: mod.needs_build_refs }
      : {}),
    warnings: Array.isArray(body.warnings) ? body.warnings : undefined,
    gateAction: typeof body.gate_action === "string" ? body.gate_action.trim() : undefined,
    gatePhase: typeof body.gate_phase === "string" ? body.gate_phase.trim() : undefined,
    reviewStage:
      body.review_stage === "land_placement" ||
      body.review_stage === "electrical_signoff" ||
      body.review_stage === "final_export"
        ? body.review_stage
        : undefined,
    recommendedScope: typeof body.recommended_scope === "string" ? body.recommended_scope.trim() : undefined,
    round: typeof body.round === "number" && Number.isFinite(body.round) ? body.round : undefined,
    copperRevision:
      typeof body.copper_revision === "number" && Number.isFinite(body.copper_revision)
        ? body.copper_revision
        : undefined,
    silkRevision:
      typeof body.silk_revision === "number" && Number.isFinite(body.silk_revision)
        ? body.silk_revision
        : undefined,
    contractJsonPath: typeof body.contract_json_path === "string" ? body.contract_json_path.trim() : undefined,
    openBlockers: Array.isArray(body.open_blockers) ? body.open_blockers : undefined,
    waivedCount:
      typeof body.waived_count === "number" && Number.isFinite(body.waived_count)
        ? body.waived_count
        : undefined,
    gateSnapshot:
      body.gate_snapshot && typeof body.gate_snapshot === "object"
        ? body.gate_snapshot
        : undefined,
    moduleId: typeof body.module_id === "string" ? body.module_id.trim() : undefined,
    dispatchEpoch:
      typeof body.dispatch_epoch === "number" && Number.isFinite(body.dispatch_epoch)
        ? body.dispatch_epoch
        : undefined,
    pendingModules: Array.isArray(body.pending_modules) ? body.pending_modules : undefined,
    blockedModules: Array.isArray(body.blocked_modules) ? body.blocked_modules : undefined,
    dispatchQueue: Array.isArray(body.dispatch_queue) ? body.dispatch_queue : undefined,
  });

  return ok({
    ok: true,
    action: "notify_parent",
    notified: true,
    role,
    parent_session_id: parentRow.id,
    delivery: scheduled.delivery,
  });
}

export async function handleLock(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, isHumanUi, cwd, callerRole } = ctxReq;
  if (!isHumanUi && callerRole !== null && callerRole !== "orchestrator" && callerRole !== "general") {
    return ok(
      {
        ok: false,
        code: "role_boundary_violation",
        error: `角色 ${callerRole} 无权执行 SCH plan.yaml 选型锁单（仅限 SCH orchestrator / general）。`,
      },
      { status: 403 },
    );
  }
  const taskId = body.task_id?.trim() || "";
  if (!taskId || !cwd) {
    return ok({ ok: false, error: "lock 必须提供 task_id 与 cwd" }, { status: 400 });
  }
  const mod = await fetchDaemonModule(cwd, taskId);
  if (!mod?.exists || !mod.circuit_yaml_path || mod.error) {
    return ok(
      {
        ok: false,
        error: `无法锁定 ${taskId}：尚未检测到合法的 circuit.yaml（${mod?.error ?? "文件不存在"}）。`,
      },
      { status: 400 },
    );
  }
  const upd = await updateDaemonTaskStatus(cwd, taskId, "selection_locked");
  if (!upd.ok) {
    return ok({ ok: false, error: upd.error || "更新任务状态失败" }, { status: 400 });
  }
  const plan = await fetchDaemonPlan(cwd);
  const nextReady = (plan?.tasks ?? [])
    .filter(
      (t) =>
        t.status === "pending" &&
        t.depends_on.every((d) => {
          const dep = plan?.tasks.find((x) => x.id === d);
          return dep && LOCKED_OR_LATER.has(dep.status);
        }),
    )
    .map((t) => t.id);

  const lockNeedsBuildRefs = mod.needs_build_refs ?? [];
  return ok({
    ok: true,
    action: "lock",
    task_id: taskId,
    plan_status: "selection_locked",
    artifact: {
      circuit_yaml: mod.circuit_yaml_path,
      stats: mod.stats,
      plan_changes: mod.plan_changes,
      ports: mod.ports,
      ...(lockNeedsBuildRefs.length > 0 ? { needs_build_refs: lockNeedsBuildRefs } : {}),
    },
    ...(lockNeedsBuildRefs.length > 0 ? { needs_build_refs: lockNeedsBuildRefs } : {}),
    unlocked_next_selection_tasks: nextReady,
    note:
      lockNeedsBuildRefs.length > 0
        ? `任务 ${taskId} 选型已锁定，但检测到缺库待建器件（${lockNeedsBuildRefs.join(", ")}）！请先派发 S2.5 建库专员 subsession(action="dispatch", role="library", task_id="${taskId}") 将器件建入工程库并回填 UUID 后再派发脚本施工；同时可并行开启下一个已解锁的选型任务。`
        : `任务 ${taskId} 选型已锁定！若当前无其他运行中的建库/脚本子会话（单画布同一时间仅运行 1 个占画布子会话），可派发 ${taskId} 的脚本施工；同时可并行开启下一个已解锁的选型任务。`,
  });
}
