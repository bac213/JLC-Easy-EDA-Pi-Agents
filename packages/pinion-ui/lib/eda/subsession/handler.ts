import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { mapControlError, ok, readJson } from "@/lib/api";
import { resolveControlSecret } from "@/lib/pi/identityClient";
import { normalizeAgentRole } from "@/lib/pi/roles";
import { handleDispatch } from "@/lib/eda/subsession/handleDispatch";
import { handleHandoffToPcb } from "@/lib/eda/subsession/handleHandoffToPcb";
import { handleCompleteSchEco, handleRequestSchEco } from "@/lib/eda/subsession/handleSchEco";
import {
  handleClose,
  handleLock,
  handleMessage,
  handleNotifyParent,
  handleStatus,
} from "@/lib/eda/subsession/handleLifecycle";
import { normalizeDispatchRole } from "@/lib/eda/subsession/helpers";
import type {
  SubsessionRequestBody,
  SubsessionRequestContext,
} from "@/lib/eda/subsession/types";

export async function handleSubsessionPost(req: Request): Promise<Response> {
  try {
    const body = await readJson<SubsessionRequestBody>(req);

    const action = body.action;
    const effectiveBrief = body.brief?.trim() || body.prompt?.trim() || undefined;
    const headerSessionId = req.headers.get("x-eda-session-id")?.trim() || null;
    const headerRoleRaw = req.headers.get("x-eda-agent-role")?.trim() || null;
    const controlSecret = resolveControlSecret();
    const isHumanUi = Boolean(
      controlSecret &&
        req.headers.get("x-eda-caller") === "human_ui" &&
        req.headers.get("x-eda-control-secret") === controlSecret,
    );

    const bodyParentSessionId = body.parent_session_id?.trim() || null;
    if (
      !isHumanUi &&
      action !== "notify_parent" &&
      headerSessionId &&
      bodyParentSessionId &&
      headerSessionId !== bodyParentSessionId
    ) {
      return ok(
        { ok: false, code: "session_id_mismatch", error: "请求头会话 ID 与 parent_session_id 不一致" },
        { status: 403 },
      );
    }
    const parentSessionId =
      action === "notify_parent"
        ? bodyParentSessionId
        : (headerSessionId || bodyParentSessionId);

    const rawCwd = body.cwd?.trim() || "";
    let cwd = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "");

    let callerRole: string | null = null;
    if (parentSessionId) {
      const db = await getDb();
      const parentRow = db
        .select({ cwd: sessionsTable.cwd, agentRole: sessionsTable.agentRole })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, parentSessionId))
        .get();
      if (parentRow?.cwd) {
        cwd = parentRow.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
      }
      callerRole = parentRow?.agentRole ? normalizeAgentRole(parentRow.agentRole) : null;
    }
    if (!callerRole && headerRoleRaw && !isHumanUi) {
      callerRole = normalizeAgentRole(headerRoleRaw);
    }

    if (!action) {
      return ok(
        { ok: false, error: "缺少 action（支持 dispatch / handoff_to_pcb / request_sch_eco / complete_sch_eco / status / message / lock / close）" },
        { status: 400 },
      );
    }

    // In strict identity mode, reject unauthenticated mutating actions lacking both human_ui secret and caller session
    if (
      process.env.EDA_STRICT_AGENT_IDENTITY === "1" &&
      !isHumanUi &&
      !callerRole &&
      action !== "status" &&
      action !== "notify_parent"
    ) {
      return ok(
        { ok: false, code: "missing_agent_identity", error: "严格身份模式下 subsession 写入动作必须携带有效会话身份" },
        { status: 403 },
      );
    }

    const ctxReq: SubsessionRequestContext = {
      body,
      action,
      effectiveBrief,
      headerSessionId,
      isHumanUi,
      parentSessionId,
      cwd,
      callerRole,
    };

    // Peer handoff: SCH Orchestrator -> independent top-level PCB Orchestrator (`pcb_floorplan`, parentSessionId = null, designDomain = "pcb")
    const isHandoffToPcb =
      action === "handoff_to_pcb" ||
      (action === "dispatch" &&
        normalizeDispatchRole(body.role) === "pcb_floorplan" &&
        callerRole !== "pcb_floorplan");

    if (isHandoffToPcb) {
      return handleHandoffToPcb(ctxReq);
    }
    if (action === "request_sch_eco") {
      return handleRequestSchEco(ctxReq);
    }
    if (action === "complete_sch_eco") {
      return handleCompleteSchEco(ctxReq);
    }
    if (action === "dispatch") {
      return handleDispatch(ctxReq);
    }
    if (action === "status") {
      return handleStatus(ctxReq);
    }
    if (action === "close") {
      return handleClose(ctxReq);
    }
    if (action === "message") {
      return handleMessage(ctxReq);
    }
    if (action === "notify_parent") {
      return handleNotifyParent(ctxReq);
    }
    if (action === "lock") {
      return handleLock(ctxReq);
    }

    return ok({ ok: false, error: `未知 action: ${action}` }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
