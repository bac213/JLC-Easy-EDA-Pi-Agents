import path from "node:path";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { ok } from "@/lib/api";
import { sessionProcessStates } from "@/lib/control/types";
import { normalizeAgentRole } from "@/lib/pi/roles";
import { fetchDaemonPcbGateStatus } from "@/lib/eda/subsession/daemonClient";
import {
  appendDispatchRecall,
  buildPcbDispatchBrief,
} from "@/lib/eda/subsession/dispatchBriefs";
import {
  handoffInFlightMap,
  normCwdPath,
  readClosedSubsessions,
} from "@/lib/eda/subsession/helpers";
import type { SubsessionRequestContext } from "@/lib/eda/subsession/types";

export async function handleHandoffToPcb(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, action, effectiveBrief, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;

  if (callerRole === "pcb_floorplan") {
    return ok(
      {
        ok: false,
        code: "self_handoff_forbidden",
        error: "当前会话本身就是顶层 PCB 编排主脑，无需再次拉起 pcb_floorplan；请直接在本会话推进板框/基础属性、局部成块、宏观非矩形拼板或派发 pcb_layout / pcb_review / pcb_silkscreen。",
      },
      { status: 403 },
    );
  }
  if (!isHumanUi && callerRole !== null && callerRole !== "orchestrator" && callerRole !== "general") {
    return ok(
      {
        ok: false,
        code: "role_boundary_violation",
        error: `角色 ${callerRole} 无权调用 handoff_to_pcb 拉起顶层 PCB 编排主脑（仅限 SCH orchestrator / general / 人工 UI）。`,
      },
      { status: 403 },
    );
  }
  if (!cwd) {
    return ok({ ok: false, error: "handoff_to_pcb 缺少工作目录 cwd" }, { status: 400 });
  }

  const handoffKey = normCwdPath(cwd);
  const inFlight = handoffInFlightMap();
  if (inFlight.get(handoffKey)) {
    return ok(
      {
        ok: false,
        code: "handoff_in_progress",
        error: "当前工程已有正在执行的 handoff_to_pcb 交接请求，请勿重复并发拉起 PCB 编排主会话。",
      },
      { status: 409 },
    );
  }
  inFlight.set(handoffKey, true);

  try {
    const db = await getDb();
    const closedMap = readClosedSubsessions(db);
    const existingPcbRoots = db
      .select()
      .from(sessionsTable)
      .all()
      .filter(
        (r) =>
          !closedMap[r.id]?.closed &&
          normCwdPath(r.cwd) === handoffKey &&
          normalizeAgentRole(r.agentRole) === "pcb_floorplan" &&
          !r.parentSessionId &&
          r.id !== parentSessionId,
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    const procStates = sessionProcessStates((await control.processes.list()).processes);
    const reusableRoot =
      body.rework === true
        ? undefined
        : (existingPcbRoots.find((r) => {
            const st = procStates[r.id];
            return st === "working" || st === "awaiting" || st === "idle";
          }) ?? existingPcbRoots[0]);

    const gateStatus = await fetchDaemonPcbGateStatus({
      workspacePath: cwd,
      ...(body.identity && typeof body.identity === "object" ? body.identity : {}),
    });
    let dispatchPrompt = buildPcbDispatchBrief("pcb_floorplan", {
      gatePhase: gateStatus?.phase,
      brief: effectiveBrief,
    });
    dispatchPrompt = await appendDispatchRecall(
      dispatchPrompt,
      "pcb_floorplan",
      ["pcb_floorplan", "board_outline", "macro", effectiveBrief].filter(Boolean).join(" "),
    );

    if (reusableRoot) {
      const ctx = parentSessionId
        ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
        : { source: "ui" as const, chain: [] };
      await control.sessions.prompt(
        reusableRoot.id,
        { message: dispatchPrompt, streamingBehavior: "steer" },
        ctx,
      );
      return ok({
        ok: true,
        action: action === "handoff_to_pcb" ? "handoff_to_pcb" : "dispatch",
        handed_off: true,
        reused_existing: true,
        role: "pcb_floorplan",
        design_domain: "pcb",
        parent_session_id: null,
        session_id: reusableRoot.id,
        session_name: reusableRoot.name,
        auto_callback_enabled: false,
        note: "已唤醒侧边栏「PCB」分组下已有的顶层「PCB 编排」主会话接棒。SCH 编排已完成原理图交接，请向用户简洁汇报成果并提示切到「PCB 编排」会话继续，随后退场。",
      });
    }

    const projectLabel = path.basename(cwd) || "整板规划";
    const created = await control.sessions.create({
      name: `[PCB编排] ${projectLabel}`,
      cwd,
      parentSessionId: null,
      designDomain: "pcb",
      agentRole: "pcb_floorplan",
      provider: body.provider,
      model: body.model,
      thinkingLevel: body.thinking_level,
    });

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
      action: action === "handoff_to_pcb" ? "handoff_to_pcb" : "dispatch",
      handed_off: true,
      reused_existing: false,
      role: "pcb_floorplan",
      design_domain: "pcb",
      parent_session_id: null,
      session_id: created.session.id,
      session_name: created.session.name,
      model_resolved: {
        provider: created.session.provider,
        modelId: created.session.modelId,
        thinkingLevel: created.session.thinkingLevel,
      },
      auto_callback_enabled: false,
      note: "已在侧边栏「PCB」分组下启动同档独立顶层「PCB 编排」主会话接棒（由其与用户协商板框、统筹 Block-First 局部成块、宏观非矩形拼板并移交 pcb_review 终审签收，签收后按需派发 P5 pcb_silkscreen 丝印美工）。SCH 编排已完成全部原理图阶段职责，请向用户简洁汇报交付成果并提示切换至「PCB 编排」会话继续，随后干净退场。",
    });
  } finally {
    inFlight.delete(handoffKey);
  }
}
