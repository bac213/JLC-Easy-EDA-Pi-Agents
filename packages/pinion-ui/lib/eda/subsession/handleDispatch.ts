import fs from "node:fs/promises";
import path from "node:path";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { ok } from "@/lib/api";
import { sessionProcessStates } from "@/lib/control/types";
import { getPendingDialogs, setSessionIdentityScope } from "@/lib/pi/manager";
import {
  ensureDaemonSchematicPage,
  fetchDaemonModule,
  fetchDaemonPlan,
  updateDaemonTaskStatus,
} from "@/lib/eda/subsession/daemonClient";
import {
  appendDispatchRecall,
  buildDispatchBrief,
  buildLibraryDispatchBrief,
  summarizeWorkspaceRefOccupancy,
} from "@/lib/eda/subsession/dispatchBriefs";
import {
  handleDispatchAudit,
  handleDispatchPcb,
} from "@/lib/eda/subsession/handleDispatchPcbAudit";
import {
  isPcbSubsessionRole,
  LOCKED_OR_LATER,
  normalizeDispatchRole,
  normCwdPath,
  readClosedSubsessions,
  scriptDispatchLockMap,
  SELECTION_ACTIVE_STATUSES,
} from "@/lib/eda/subsession/helpers";
import type {
  ModuleArtifactSummary,
  PageProvisionedSummary,
  PlanTask,
  SubsessionRequestContext,
} from "@/lib/eda/subsession/types";

export async function handleDispatch(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, effectiveBrief, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;
  const taskId = body.task_id?.trim() || "";
  const role = normalizeDispatchRole(body.role);

  if (!cwd) {
    return ok({ ok: false, error: "dispatch 缺少工作目录 cwd" }, { status: 400 });
  }
  if (!isHumanUi && callerRole !== null) {
    if (callerRole === "pcb_floorplan") {
      if (role === "selection" || role === "script" || role === "pcb_floorplan") {
        return ok(
          {
            ok: false,
            code: "pcb_orchestrator_role_scope",
            error: `PCB 编排主脑无权派发 ${role} 角色；仅允许派发 pcb_layout、pcb_review、pcb_silkscreen（或外部手绘图缺 pcb-brief.yaml 时派发全工程 audit）。`,
          },
          { status: 403 },
        );
      }
      if (role === "audit") {
        const briefExists = await fs
          .access(path.join(cwd, ".eda-agent", "pcb-brief.yaml"))
          .then(() => true)
          .catch(() => false);
        const scope = body.audit_scope === "page" || body.target_page?.trim() ? "page" : "project";
        if (briefExists || scope !== "project") {
          return ok(
            {
              ok: false,
              code: "pcb_orchestrator_role_scope",
              error: briefExists
                ? "当前工程已存在 .eda-agent/pcb-brief.yaml，PCB 编排主脑无需也不得再派发 SCH audit 改图。"
                : "PCB 编排主脑仅可在缺少 pcb-brief.yaml 时派发 audit_scope=\"project\" 补建档，不可派发单页 SCH 审计。",
            },
            { status: 403 },
          );
        }
      }
    } else if (callerRole === "orchestrator") {
      if (role === "pcb_layout" || role === "pcb_review" || role === "pcb_silkscreen") {
        return ok(
          {
            ok: false,
            code: "sch_orchestrator_role_scope",
            error: `SCH 编排主脑 (orchestrator) 无权直接派发 ${role}；原理图终审建档后请调用 subsession(action="handoff_to_pcb", brief="...") 交棒给独立顶层「PCB 编排」主会话 (pcb_floorplan) 统筹下游 PCB 子会话。`,
          },
          { status: 403 },
        );
      }
    } else if (callerRole !== "general") {
      return ok(
        {
          ok: false,
          code: "role_boundary_violation",
          error: `执行角色 ${callerRole} 无权派发下级子会话 ${role}（仅限 orchestrator / pcb_floorplan / general）。`,
        },
        { status: 403 },
      );
    }
  }

  // Dedicated V4/P5 PCB stage dispatch path (pcb_floorplan / pcb_layout / pcb_review / pcb_silkscreen; legacy pcb_handoff superseded by S4 audit)
  if (isPcbSubsessionRole(role)) {
    return handleDispatchPcb(ctxReq, role, taskId);
  }

  // Dedicated audit dispatch path: does NOT require task_id or plan.yaml
  if (role === "audit") {
    return handleDispatchAudit(ctxReq, taskId);
  }

  if (!taskId) {
    return ok({ ok: false, error: "dispatch 必须提供 task_id（选型/脚本角色必填；审计角色请传 role=\"audit\" + audit_scope）" }, { status: 400 });
  }

  const plan = await fetchDaemonPlan(cwd);
  if (!plan) {
    return ok(
      { ok: false, error: "尚未生成 .eda-agent/plan.yaml，请先调用 update_plan 落盘任务规划。" },
      { status: 400 },
    );
  }

  const task = plan.tasks.find((t) => t.id === taskId);
  if (!task) {
    return ok(
      {
        ok: false,
        error: `plan.yaml 中未找到任务 ${taskId}（当前任务：${plan.tasks.map((t) => t.id).join(", ")}）`,
      },
      { status: 400 },
    );
  }

  // Gate checks
  const isRework = body.rework === true;
  const prevStatus = task.status;

  // Synchronous per-workspace lock for canvas-owning dispatch (`script` / `library`) so two concurrent
  // canvas workers issued in the same orchestrator turn can never slip past the single-canvas gate together.
  let releaseScriptDispatchLock: (() => void) | null = null;
  if (role === "script" || role === "library") {
    const lockMap = scriptDispatchLockMap();
    const lockKey = cwd.toLowerCase();
    const inflightTaskId = lockMap.get(lockKey);
    if (inflightTaskId) {
      return ok(
        {
          ok: false,
          error: `门禁拦截：立创 EDA 桌面端为单画布独占会话，同一时间最多运行 1 个活跃画布子会话（S2.5 建库与 S3 脚本共享单画布锁，防止切页竞态）。任务 ${inflightTaskId} 正在派发中，请先等待其自动回调完工后再派发 ${taskId}（不影响并行推进下一个已解锁的选型任务）。`,
        },
        { status: 409 },
      );
    }
    lockMap.set(lockKey, taskId);
    releaseScriptDispatchLock = () => {
      if (lockMap.get(lockKey) === taskId) {
        lockMap.delete(lockKey);
      }
    };
  }

  let modSnapshotForLibrary: ModuleArtifactSummary | null = null;
  try {
    if (role === "selection") {
      if (task.status !== "pending" && !isRework) {
        return ok(
          {
            ok: false,
            error: `任务 ${taskId} 当前状态为 ${task.status}，不可重复派发选型（若需继续原会话请调 action="message"；若旧会话过长/需新开子会话返工，请传 rework=true）。`,
          },
          { status: 400 },
        );
      }
      const activeSel = plan.tasks.find(
        (t) => t.id !== taskId && SELECTION_ACTIVE_STATUSES.has(t.status),
      );
      if (activeSel) {
        return ok(
          {
            ok: false,
            error: `门禁拦截：同一时间最多 1 个活跃选型子会话。当前进行中：${activeSel.id} (${activeSel.title}，状态 ${activeSel.status})。请先验收锁定后再开启下一个。`,
          },
          { status: 409 },
        );
      }
      for (const depId of task.depends_on) {
        const dep = plan.tasks.find((t) => t.id === depId);
        if (!dep) {
          return ok({ ok: false, error: `前置依赖任务 ${depId} 不存在` }, { status: 400 });
        }
        if (task.gate_mode === "after_completed" && dep.status !== "completed") {
          return ok(
            {
              ok: false,
              error: `门禁拦截：${taskId} 依赖 ${depId} 施工完成（当前状态：${dep.status}）。`,
            },
            { status: 409 },
          );
        }
        if (task.gate_mode === "after_selection_locked" && !LOCKED_OR_LATER.has(dep.status)) {
          return ok(
            {
              ok: false,
              error: `门禁拦截：${taskId} 依赖 ${depId} 先完成选型锁定（当前状态：${dep.status}）。`,
            },
            { status: 409 },
          );
        }
      }
    } else if (role === "library") {
      // S2.5 library builder requires locked selection + valid circuit.yaml with needs_build parts (or rework=true)
      const mod = await fetchDaemonModule(cwd, taskId);
      if (!mod?.exists || !mod.circuit_yaml_path || mod.error) {
        return ok(
          {
            ok: false,
            error: `门禁拦截：${taskId} 尚未交付有效的 circuit.yaml，不可派发 S2.5 建库。`,
          },
          { status: 409 },
        );
      }
      if (task.status === "selection_review") {
        return ok(
          {
            ok: false,
            error: `任务 ${taskId} 处于 selection_review，请先审阅产物并调用 subsession(action="lock", task_id="${taskId}") 锁定选型后再派发 S2.5 建库。`,
          },
          { status: 409 },
        );
      }
      if (!LOCKED_OR_LATER.has(task.status) && !isRework) {
        return ok(
          {
            ok: false,
            error: `任务 ${taskId} 当前状态为 ${task.status}，请先验收并锁定选型（action="lock"）后再派发 S2.5 建库。`,
          },
          { status: 409 },
        );
      }
      const pendingBuildRefs = mod.needs_build_refs ?? [];
      if (pendingBuildRefs.length === 0 && !isRework) {
        return ok(
          {
            ok: false,
            error: `模块 ${taskId} 的 circuit.yaml 中没有 library_status="needs_build" 的缺库器件，无需派发 S2.5 建库，请直接派发 role="script" 进入原理图施工（如需重建已有自定义器件请传 rework=true）。`,
          },
          { status: 400 },
        );
      }

      // Single-canvas mutex shared with both `script` and `library`
      const db = await getDb();
      const closedMap = readClosedSubsessions(db);
      const normWs = normCwdPath(cwd);
      const siblingRows = db
        .select({
          id: sessionsTable.id,
          name: sessionsTable.name,
          cwd: sessionsTable.cwd,
          agentRole: sessionsTable.agentRole,
          targetPage: sessionsTable.targetPage,
        })
        .from(sessionsTable)
        .all()
        .filter((r) => normCwdPath(r.cwd) === normWs && !closedMap[r.id]?.closed);
      const procStates = sessionProcessStates((await control.processes.list()).processes);
      const activeOtherCanvasWorker = siblingRows.find((r) => {
        if (r.agentRole !== "script" && r.agentRole !== "library") return false;
        const m = r.name.match(/^\[(?:脚本|建库)\]\s*([^:：\s]+)/);
        const otherTaskId = m?.[1] ?? "";
        if (r.agentRole === "library" && otherTaskId === taskId && isRework) return false;
        return procStates[r.id] === "working" || getPendingDialogs(r.id).length > 0;
      });
      if (activeOtherCanvasWorker) {
        return ok(
          {
            ok: false,
            error: `门禁拦截：立创 EDA 为单画布独占会话，S2.5 建库与 S3 脚本共享串行画布锁。当前已有运行中的画布子会话：${activeOtherCanvasWorker.name}（${activeOtherCanvasWorker.id}）。请先等待其自动回调完工后再派发 ${taskId}（不影响并行推进下一个选型任务）。`,
          },
          { status: 409 },
        );
      }
      modSnapshotForLibrary = mod;
    } else {
      // script role requires locked selection + valid circuit.yaml + ZERO unresolved needs_build parts
      const mod = await fetchDaemonModule(cwd, taskId);
      if (!mod?.exists || !mod.circuit_yaml_path || mod.error) {
        return ok(
          {
            ok: false,
            error: `门禁拦截：${taskId} 尚未交付有效的 circuit.yaml，不可派发脚本施工。`,
          },
          { status: 409 },
        );
      }
      if (task.status === "selection_review") {
        return ok(
          {
            ok: false,
            error: `任务 ${taskId} 处于 selection_review，请先审阅产物并调用 subsession(action="lock", task_id="${taskId}") 锁定选型后再派发脚本。`,
          },
          { status: 409 },
        );
      }
      if (Array.isArray(mod.needs_build_refs) && mod.needs_build_refs.length > 0) {
        return ok(
          {
            ok: false,
            code: "custom_library_build_required",
            needs_build_refs: mod.needs_build_refs,
            error: `门禁拦截：模块 ${taskId} 仍有未建库的缺库器件（${mod.needs_build_refs.join(", ")}），必须先派发 S2.5 建库专员 subsession(action="dispatch", role="library", task_id="${taskId}") 将器件建入工程库并回填 UUID 后，再派发脚本施工！`,
          },
          { status: 409 },
        );
      }
      // Query sibling script/library sessions in the same workspace once for both:
      // (1) single active canvas-worker gate (Plan A: exclusive LCEDA Pro canvas)
      // (2) allowing re-dispatch of a previously stopped/exited script session for this task
      const db = await getDb();
      const closedMap = readClosedSubsessions(db);
      const normWs = normCwdPath(cwd);
      const siblingRows = db
        .select({
          id: sessionsTable.id,
          name: sessionsTable.name,
          cwd: sessionsTable.cwd,
          agentRole: sessionsTable.agentRole,
          targetPage: sessionsTable.targetPage,
        })
        .from(sessionsTable)
        .all()
        .filter((r) => normCwdPath(r.cwd) === normWs && !closedMap[r.id]?.closed);
      const procStates = sessionProcessStates((await control.processes.list()).processes);
      const activeOtherScript = siblingRows.find((r) => {
        if (r.agentRole !== "script" && r.agentRole !== "library") return false;
        const m = r.name.match(/^\[(?:脚本|建库)\]\s*([^:：\s]+)/);
        const otherTaskId = m?.[1] ?? "";
        if (r.agentRole === "script" && otherTaskId === taskId) return false;
        return procStates[r.id] === "working" || getPendingDialogs(r.id).length > 0;
      });
      if (activeOtherScript) {
        const otherTaskMatch = activeOtherScript.name.match(/^\[(?:脚本|建库)\]\s*([^:：\s]+)/);
        const otherTaskLabel = otherTaskMatch?.[1] || activeOtherScript.name;
        return ok(
          {
            ok: false,
            error: `门禁拦截：立创 EDA 桌面端为单画布独占会话，同一时间最多运行 1 个活跃画布子会话（S2.5 建库或 S3 脚本）。当前进行中：${otherTaskLabel}（子会话 ${activeOtherScript.id}${activeOtherScript.targetPage ? `，图页 ${activeOtherScript.targetPage}` : ""}）。请先等待其自动回调完工后再派发 ${taskId}（不影响并行推进下一个已解锁的选型任务）。`,
          },
          { status: 409 },
        );
      }

      let allowStoppedScripting = false;
      if (task.status === "scripting") {
        if (isRework) {
          allowStoppedScripting = true;
        } else {
          // Allow re-dispatching when a previous script session stopped/exited without calling submit_artifact
          const hasLiveWorkingScript = siblingRows.some((r) => {
            if (r.agentRole !== "script") return false;
            const m = r.name.match(/^\[脚本\]\s*([^:：\s]+)/);
            return (
              m?.[1] === taskId &&
              (procStates[r.id] === "working" || getPendingDialogs(r.id).length > 0)
            );
          });
          allowStoppedScripting = !hasLiveWorkingScript;
        }
      }
      if (
        task.status !== "selection_locked" &&
        task.status !== "completed" &&
        !allowStoppedScripting
      ) {
        return ok(
          {
            ok: false,
            error:
              task.status === "scripting"
                ? `任务 ${taskId} 已有正在运行中的脚本子会话；如需中断重来请传 rework=true 或先用 action="message" 介入。`
                : `任务 ${taskId} 当前状态为 ${task.status}，请先验收并锁定选型（action="lock"）后再派发脚本。`,
          },
          { status: 409 },
        );
      }
    }

    // Schematic "worktree" auto-provisioning: when dispatching a script subsession with target_page,
    // automatically create/reuse/rename-blank that schematic page BEFORE spawning the child agent,
    // and bind EDA_TARGET_PAGE permanently to the child session so it can never draw onto another module's sheet!
    let boundTargetPage: string | null = null;
    let pageProvisioned: PageProvisionedSummary | null = null;
    let pageProvisionWarning: string | null = null;
    const requestedTargetPage = (body.target_page?.trim() || task.target_page?.trim() || "");
    if (role === "script" && requestedTargetPage) {
      const reqPage = requestedTargetPage;
      const prov = await ensureDaemonSchematicPage(reqPage);
      if (prov.ok && prov.pageName) {
        boundTargetPage = prov.pageName;
        pageProvisioned = {
          action: prov.action,
          pageName: prov.pageName,
          pageUuid: prov.pageUuid,
          ...(prov.requestedName ? { requestedName: prov.requestedName } : {}),
          ...(prov.renameWarning ? { renameWarning: prov.renameWarning } : {}),
        };
        if (prov.renameWarning) {
          pageProvisionWarning = prov.renameWarning;
        }
      } else {
        // Never spawn a script subsession locked onto a non-existent page (would deadlock every write call)
        return ok(
          {
            ok: false,
            error: `专属图页 "${reqPage}" 创建/准备失败，已中止派发以防脚本子会话死锁：${prov.error ?? "未知错误"}。请检查嘉立创 EDA 连接状态后重试，或省略 target_page 在当前页施工。`,
          },
          { status: 502 },
        );
      }
    }

    const roleTag = role === "selection" ? "选型" : role === "library" ? "建库" : "脚本";
    const created = await control.sessions.create({
      name: `[${roleTag}] ${task.id}: ${task.title}`,
      cwd,
      parentSessionId,
      agentRole: role,
      targetPage: boundTargetPage,
      provider: body.provider,
      model: body.model,
      thinkingLevel: body.thinking_level,
    });

    setSessionIdentityScope(created.session.id, {
      taskId: task.id,
      ...(role === "script" && pageProvisioned?.pageUuid
        ? { targetPageUuid: pageProvisioned.pageUuid }
        : {}),
    });

    const nextStatus: PlanTask["status"] =
      role === "selection" ? "selecting" : role === "library" ? prevStatus : "scripting";
    if (nextStatus !== prevStatus) {
      await updateDaemonTaskStatus(cwd, task.id, nextStatus);
    }

    const refOccupancyHint =
      role === "selection" ? await summarizeWorkspaceRefOccupancy(cwd, task.id) : null;
    let dispatchPrompt =
      role === "library"
        ? buildLibraryDispatchBrief(task, modSnapshotForLibrary ?? { ok: true, exists: true }, effectiveBrief)
        : buildDispatchBrief(
            task,
            role,
            effectiveBrief,
            boundTargetPage ?? requestedTargetPage,
            pageProvisioned,
            refOccupancyHint,
          );

    // 挂载点 ①：派发 selection / library / script 任务书时走统一向量+Reranker 阈值闸动态召回（未达阈值注入 0 条）
    if (role === "selection" || role === "library" || role === "script") {
      const recallQuery = [task.title, ...(task.in_scope ?? []), effectiveBrief]
        .filter(Boolean)
        .join(" ");
      dispatchPrompt = await appendDispatchRecall(dispatchPrompt, role, recallQuery);
    }
    const ctx = parentSessionId
      ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
      : { source: "ui" as const, chain: [] };

    try {
      await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);
    } catch (promptErr) {
      // Prevent orphan 0-message sessions and stuck `selecting`/`scripting` status on startup failure
      await control.sessions.delete(created.session.id).catch(() => {});
      await updateDaemonTaskStatus(cwd, task.id, prevStatus).catch(() => {});
      throw promptErr;
    }

    return ok({
      ok: true,
      action: "dispatch",
      task_id: task.id,
      role,
      plan_status: nextStatus,
      ...(boundTargetPage ? { target_page: boundTargetPage } : {}),
      ...(pageProvisioned ? { page_provisioned: pageProvisioned } : {}),
      ...(pageProvisionWarning ? { page_provision_warning: pageProvisionWarning } : {}),
      session_id: created.session.id,
      session_name: created.session.name,
      model_resolved: {
        provider: created.session.provider,
        modelId: created.session.modelId,
        thinkingLevel: created.session.thinkingLevel,
      },
      auto_callback_enabled: true,
      note: `已派发${roleTag}子会话并挂载至侧边栏二级菜单。子会话提交交付物（submit_artifact）后系统会自动回调唤醒你——现在请立即结束本轮回复，向用户简要汇报已派发的任务即可，严禁循环轮询 subsession(action="status") 或反复 read 尚未生成的 circuit.yaml。`,
    });
  } finally {
    releaseScriptDispatchLock?.();
  }
}
