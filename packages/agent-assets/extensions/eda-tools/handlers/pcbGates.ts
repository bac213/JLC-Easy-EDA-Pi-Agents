import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type EdaToolRuntime, asTextResult, pcbIdentitySchema } from "./runtime";

export const edaPcbWorkorderReconcileParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  auto_capture: Type.Optional(
    Type.Boolean({ description: "缺失基准时是否自动读取 .eda-agent/pcb-brief.yaml 并实时采集 live PCB（默认 true）" }),
  ),
  identity: pcbIdentitySchema,
  boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
  briefModules: Type.Optional(
    Type.Array(Type.Any(), {
      description: "可选（留空自动读 pcb-brief.yaml）：模块清单 [{ moduleId, refs: string[], dnpRefs?: string[] }]",
    }),
  ),
  pcbParts: Type.Optional(
    Type.Array(Type.Any(), {
      description: "可选（留空自动采 live PCB）：实板器件清单 [{ ref, footprint?, addIntoBom?, dnp?, pins?: [{ number, net }] }]",
    }),
  ),
  pcbNets: Type.Optional(Type.Array(Type.Any(), { description: "可选（留空自动采 live PCB）：实板网络清单" })),
  workOrders: Type.Optional(Type.Array(Type.Any(), { description: "可选：待核验互斥局部施工工单数组 ModuleWorkOrder[]" })),
  boardRefs: Type.Optional(Type.Array(Type.Any(), { description: "可选（留空自动采 live PCB）：整板实有器件位号基线数组" })),
  boardOutline: Type.Optional(
    Type.Any({ description: "可选（留空自动采 live PCB）：板框边界（{ minXMm, minYMm, maxXMm, maxYMm } 或 { x, y, w, h }）" }),
  ),
  reconcileOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
  partitionOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
});

export async function executeEdaPcbWorkorderReconcile(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbWorkorderReconcileParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/workorder/reconcile",
    {
      cwd: params.cwd ?? ctx.cwd,
      session: params.session,
      auto_capture: params.auto_capture ?? true,
      identity: params.identity,
      boardRevision: params.boardRevision,
      briefModules: params.briefModules,
      pcbParts: params.pcbParts,
      pcbNets: params.pcbNets,
      workOrders: params.workOrders,
      boardRefs: params.boardRefs,
      boardOutline: params.boardOutline,
      reconcileOptions: params.reconcileOptions,
      partitionOptions: params.partitionOptions,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbGateParams = Type.Object({
  action: Type.Optional(
    Type.Union(
      [
        Type.Literal("status"),
        Type.Literal("sync_board_revision"),
        Type.Literal("mark_brief_ready"),
        Type.Literal("start_floorplan"),
        Type.Literal("lock_floorplan"),
        Type.Literal("dispatch_local"),
        Type.Literal("complete_local"),
        Type.Literal("submit_module_digest"),
        Type.Literal("fail_local"),
        Type.Literal("start_trunk"),
        Type.Literal("complete_trunk"),
        Type.Literal("start_review"),
        Type.Literal("submit_review"),
        Type.Literal("complete_review"),
        Type.Literal("confirm_redispatch"),
      ],
      {
        description: "门禁动作；省略或传 'status' 仅只读查询当前阶段、门禁快照与可并行工单状态",
      },
    ),
  ),
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  identity: pcbIdentitySchema,
  boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号（sync_board_revision 时为目标版本）" })),
  moduleId: Type.Optional(
    Type.String({ description: "局部工单动作目标模块 ID（pcb_layout 绑定会话省略时自动注入 BOUND_MODULE_ID）" }),
  ),
  dispatchEpoch: Type.Optional(
    Type.Number({ description: "派发轮次正整数（pcb_layout 绑定会话省略时自动注入 BOUND_DISPATCH_EPOCH）" }),
  ),
  workOrders: Type.Optional(Type.Array(Type.Any(), { description: "lock_floorplan 时提交的已核验互斥工单数组（或传 use_latest_draft=true 复用最新已核验草案）" })),
  use_latest_draft: Type.Optional(
    Type.Boolean({ description: "lock_floorplan 快捷参数：设为 true 直接复用当前板卡最新可锁单 eda_pcb_floorplan_draft 的 workOrders" }),
  ),
  reconcileBaseline: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "lock_floorplan 可选对账基线" })),
  payload: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description:
        "各阶段动作载荷（mark_brief_ready 支持 { briefReady?: true|false(默认 true), blockingDriftCount?: 0, briefPath?, briefHash? }；其他阶段支持 digestPath、trunkSummaryPath、verdict、dispatchQueue 等）",
    }),
  ),
  drcReport: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "submit_review 时附带的同版嘉立创官方 PCB DRC 报告对象",
    }),
  ),
  approvedDispatchIds: Type.Optional(
    Type.Array(Type.String(), { description: "confirm_redispatch 时经用户勾选确认的回派队列 ID 列表" }),
  ),
  reason: Type.Optional(Type.String({ description: "fail_local 时的失败/阻塞原因说明" })),
});

export async function executeEdaPcbGate(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbGateParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveModuleId =
    params.moduleId?.trim() ||
    (rt.env.agentRole === "pcb_layout" && rt.env.boundModuleId ? rt.env.boundModuleId : undefined);
  const payloadObj =
    params.payload && typeof params.payload === "object" && !Array.isArray(params.payload)
      ? { ...(params.payload as Record<string, unknown>) }
      : undefined;
  const effectiveDispatchEpoch =
    params.dispatchEpoch ??
    (payloadObj && typeof payloadObj.dispatchEpoch === "number" ? payloadObj.dispatchEpoch : undefined) ??
    (rt.env.agentRole === "pcb_layout" && rt.env.boundDispatchEpoch !== undefined ? rt.env.boundDispatchEpoch : undefined);

  if (payloadObj && params.drcReport && payloadObj.drcReport === undefined) {
    payloadObj.drcReport = params.drcReport;
  }
  const effectiveAction = params.action && params.action !== "status" ? params.action : undefined;
  if (String(effectiveAction ?? "") === "record_verified_workorders") {
    return asTextResult(
      { ok: false, code: "forbidden_internal_action", error: "禁止从公开工具调用内部动作 record_verified_workorders" },
      true,
    );
  }
  const effectivePayload =
    effectiveAction === "mark_brief_ready"
      ? {
          ...(payloadObj ?? {}),
          ...(payloadObj?.briefReady === undefined ? { briefReady: true } : {}),
        }
      : payloadObj;
  const body: Record<string, unknown> = {
    cwd: params.cwd ?? ctx.cwd,
    ...(params.identity ? { identity: params.identity } : {}),
    ...(params.boardRevision ? { boardRevision: params.boardRevision } : {}),
    ...(effectiveAction ? { action: effectiveAction } : {}),
    ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
    ...(effectiveDispatchEpoch !== undefined && (!effectivePayload || effectivePayload.dispatchEpoch === undefined)
      ? { dispatchEpoch: effectiveDispatchEpoch }
      : {}),
    ...(Array.isArray(params.workOrders) ? { workOrders: params.workOrders } : {}),
    ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
    ...(params.reconcileBaseline ? { reconcileBaseline: params.reconcileBaseline } : {}),
    ...(effectivePayload ? { payload: effectivePayload } : {}),
    ...(params.drcReport ? { drcReport: params.drcReport } : {}),
    ...(Array.isArray(params.approvedDispatchIds) ? { approvedDispatchIds: params.approvedDispatchIds } : {}),
    ...(params.reason ? { reason: params.reason } : {}),
  };
  const result = (await rt.postJson("/api/eda/pcb/gate/status", body, 20000, signal)) as {
    ok?: boolean;
    parent_callback_scheduled?: boolean;
    snapshot?: {
      phase?: string;
      modules?: Array<Record<string, unknown>>;
      dispatchQueue?: Array<Record<string, unknown>>;
      pendingDispatchQueue?: Array<Record<string, unknown>>;
    };
    actionResult?: {
      ok?: boolean;
      blockedModules?: string[];
      dispatchQueue?: Array<Record<string, unknown>>;
      reason?: string;
      summary?: string;
    };
    [k: string]: unknown;
  };

  const PCB_MILESTONE_GATE_ACTIONS = new Set([
    "mark_brief_ready",
    "lock_floorplan",
    "complete_local",
    "submit_module_digest",
    "fail_local",
    "complete_trunk",
    "submit_review",
    "complete_review",
  ]);
  const isRelayRole =
    rt.env.agentRole === "audit" ||
    rt.env.agentRole === "pcb_handoff" ||
    rt.env.agentRole === "pcb_floorplan" ||
    rt.env.agentRole === "pcb_layout" ||
    rt.env.agentRole === "pcb_review";

  // When `pcb_floorplan` calls `mark_brief_ready` as step 1 of its own P1 pipeline,
  // it is still actively running toward `lock_floorplan` — do NOT trigger a premature parent callback
  // (which would mistakenly tell the orchestrator to dispatch a second `pcb_floorplan` session!).
  const suppressMidFlightCallback =
    rt.env.agentRole === "pcb_floorplan" && effectiveAction === "mark_brief_ready";

  if (
    result?.ok === true &&
    result.actionResult?.ok !== false &&
    effectiveAction &&
    PCB_MILESTONE_GATE_ACTIONS.has(effectiveAction) &&
    isRelayRole &&
    rt.env.currentSessionId &&
    !suppressMidFlightCallback
  ) {
    try {
      const snap = result.snapshot;
      const rawModules = Array.isArray(snap?.modules) ? snap!.modules : [];
      const pendingModules = rawModules
        .filter((m) => m && typeof m === "object" && typeof m.moduleId === "string")
        .map((m) => ({
          moduleId: String(m.moduleId),
          status: typeof m.status === "string" ? m.status : undefined,
          dispatchEpoch:
            typeof m.dispatchEpoch === "number" && m.dispatchEpoch > 0 ? m.dispatchEpoch : undefined,
          archetype:
            typeof m.archetype === "string"
              ? m.archetype
              : typeof m.subType === "string"
                ? m.subType
                : undefined,
        }));
      const rawQueue = Array.isArray(snap?.pendingDispatchQueue)
        ? snap!.pendingDispatchQueue
        : Array.isArray(snap?.dispatchQueue)
          ? snap!.dispatchQueue
          : Array.isArray(result.actionResult?.dispatchQueue)
            ? result.actionResult!.dispatchQueue!
            : [];
      const dispatchQueue = rawQueue
        .filter((q) => q && typeof q === "object")
        .map((q) => ({
          id:
            typeof q.dispatchId === "string"
              ? q.dispatchId
              : typeof q.dispatch_id === "string"
                ? q.dispatch_id
                : typeof q.id === "string"
                  ? q.id
                  : undefined,
          targetStage:
            typeof q.targetStage === "string"
              ? q.targetStage
              : typeof q.target_stage === "string"
                ? q.target_stage
                : undefined,
          moduleId:
            typeof q.targetModuleId === "string"
              ? q.targetModuleId
              : typeof q.target_module_id === "string"
                ? q.target_module_id
                : typeof q.target_module === "string"
                  ? q.target_module
                  : typeof q.moduleId === "string"
                    ? q.moduleId
                    : typeof q.module_id === "string"
                      ? q.module_id
                      : undefined,
          reason: typeof q.reason === "string" ? q.reason : undefined,
        }));
      const blockedModules = Array.isArray(result.actionResult?.blockedModules)
        ? result.actionResult!.blockedModules.filter((x): x is string => typeof x === "string")
        : undefined;

      const cb = (await rt.postPinionJson(
        "/api/eda/subsession",
        {
          action: "notify_parent",
          session_id: rt.env.currentSessionId,
          cwd: params.cwd ?? ctx.cwd,
          task_id: effectiveModuleId || `pcb-${effectiveAction}`,
          role: rt.env.agentRole,
          gate_action: effectiveAction,
          gate_phase: typeof snap?.phase === "string" ? snap.phase : undefined,
          module_id: effectiveModuleId,
          dispatch_epoch: effectiveDispatchEpoch,
          verdict:
            (payloadObj && typeof payloadObj.verdict === "string" ? payloadObj.verdict : undefined) ??
            (snap?.phase === "passed" ? "pass" : undefined),
          pending_modules: pendingModules.length > 0 ? pendingModules : undefined,
          blocked_modules: blockedModules && blockedModules.length > 0 ? blockedModules : undefined,
          dispatch_queue: dispatchQueue.length > 0 ? dispatchQueue : undefined,
          summary:
            params.reason?.trim() ||
            (typeof result.actionResult?.summary === "string" ? result.actionResult.summary : undefined) ||
            `PCB 阶段动作 ${effectiveAction} 完成（phase=${snap?.phase ?? "unknown"}）`,
        },
        5000,
        signal,
      )) as { ok?: boolean; notified?: boolean };
      if (cb?.notified) {
        result.parent_callback_scheduled = true;
      }
    } catch {
      // Non-fatal: PCB gate transition is already committed on daemon
    }
  }

  return asTextResult(result, result?.ok === false);
}

export const edaPcbTicketContextParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  ticket: Type.Optional(Type.String({ description: "可选：工作台或 eda_pcb_inspect_selection 返回的 live ticket" })),
  renew: Type.Optional(Type.Boolean({ description: "是否顺带续期该 ticket，默认 false" })),
  moduleId: Type.Optional(
    Type.String({ description: "可选：目标模块 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID）" }),
  ),
  dispatchEpoch: Type.Optional(
    Type.Number({ description: "可选：派发轮次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）" }),
  ),
  identity: pcbIdentitySchema,
});

export async function executeEdaPcbTicketContext(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbTicketContextParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveCwd = params.cwd ?? ctx.cwd;
  const effectiveModuleId = params.moduleId?.trim() || (rt.env.boundModuleId || undefined);
  const effectiveDispatchEpoch = params.dispatchEpoch ?? rt.env.boundDispatchEpoch;

  const postRes = (await rt.postJson(
    "/api/eda/pcb/ticket-context",
    {
      cwd: effectiveCwd,
      ...(params.ticket?.trim() ? { ticket: params.ticket.trim() } : {}),
      ...(params.renew !== undefined ? { renew: params.renew } : {}),
      ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
      ...(effectiveDispatchEpoch !== undefined ? { dispatchEpoch: effectiveDispatchEpoch } : {}),
      ...(params.identity ? { identity: params.identity } : {}),
    },
    15000,
    signal,
  )) as Record<string, unknown> | null;

  // If daemon supports POST /api/eda/pcb/ticket-context, return directly.
  if (postRes && postRes.status !== 404 && postRes.status !== 405) {
    return asTextResult(postRes, postRes.ok === false);
  }

  // Graceful fallback when daemon currently exposes GET /api/eda/pcb/ticket-context + POST /api/eda/pcb/gate/status.
  let ticketInfo: Record<string, unknown> | null = null;
  if (params.ticket?.trim()) {
    const qs = new URLSearchParams({ ticket: params.ticket.trim() });
    if (params.renew) qs.set("renew", "1");
    const getRes = (await rt.getJson(`/api/eda/pcb/ticket-context?${qs.toString()}`, 15000, signal)) as
      | Record<string, unknown>
      | null;
    if (getRes && typeof getRes === "object") {
      ticketInfo = getRes;
    }
  }

  const gateRes = (await rt.postJson(
    "/api/eda/pcb/gate/status",
    {
      cwd: effectiveCwd,
      ...(params.identity ? { identity: params.identity } : {}),
    },
    15000,
    signal,
  )) as {
    ok?: boolean;
    partitionKey?: string;
    snapshot?: { phase?: string; modules?: Array<Record<string, unknown>> };
  } | null;

  const modules = Array.isArray(gateRes?.snapshot?.modules) ? gateRes!.snapshot!.modules : [];
  const matchedModule = effectiveModuleId
    ? modules.find((m) => {
        const ord = (m.order ?? m) as Record<string, unknown>;
        return String(ord.moduleId ?? m.moduleId ?? "") === effectiveModuleId;
      })
    : undefined;

  const combined = {
    ok: Boolean(ticketInfo?.ok !== false && (matchedModule || ticketInfo || gateRes?.ok)),
    moduleId: effectiveModuleId ?? null,
    dispatchEpoch: effectiveDispatchEpoch ?? null,
    phase: gateRes?.snapshot?.phase ?? null,
    partitionKey: gateRes?.partitionKey ?? null,
    ...(matchedModule ? { workOrder: matchedModule.order ?? matchedModule, moduleState: matchedModule } : {}),
    ...(ticketInfo ? { ticketContext: ticketInfo } : {}),
    ...(!matchedModule && modules.length > 0
      ? { availableModuleIds: modules.map((m) => String(((m.order ?? m) as Record<string, unknown>).moduleId ?? "")) }
      : {}),
  };
  return asTextResult(combined, combined.ok === false);
}

export const edaPcbPassiveArrayPlanParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  identity: pcbIdentitySchema,
  moduleId: Type.Optional(
    Type.String({ description: "可选：目标模块 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID）" }),
  ),
  dispatchEpoch: Type.Optional(
    Type.Number({ description: "可选：派发轮次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）" }),
  ),
  auto_capture: Type.Optional(
    Type.Boolean({
      description: "可选（默认 true）：缺省 workOrder/parts/nets 时自动从锁定门禁工单与当前打开的 PCB 实板只读采集",
    }),
  ),
  workOrder: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description:
        "可选（留空自动读取锁定工单）：互斥模块施工工单 ModuleWorkOrder（regionBox 支持 {minXMm,minYMm,maxXMm,maxYMm} 或 {x,y,w,h}）",
    }),
  ),
  subUnit: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：聚焦求解的单个 sub_unit 规格" })),
  parts: Type.Optional(
    Type.Array(Type.Any(), {
      description:
        "可选（留空自动从实板采集）：待排布器件几何数组 PlacerPart[]（{ ref, widthMm, heightMm, pins: [{ number, net, dxMm, dyMm }], dnp?, isToroid?, role? }）",
    }),
  ),
  components: Type.Optional(
    Type.Array(Type.Any(), {
      description: "parts 的兼容别名（传入 components 时自动映射为服务端 parts 参数）",
    }),
  ),
  nets: Type.Optional(
    Type.Array(Type.Any(), {
      description: "可选（留空自动从实板采集）：局部网络拓扑数组 PlacerNet[]（{ name, pins?: [{ ref, pin }] }）",
    }),
  ),
  dnpRefs: Type.Optional(Type.Array(Type.String(), { description: "可选：额外标记为 DNP 脱敏的位号列表" })),
  options: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "可选排布参数：dnpPolicy ('exclude'|'keep_compatible_pad'), gridMm, minClearanceMm, minToroidClearanceMm, edgeMarginMm, spineLaneGapMm",
    }),
  ),
});

export async function executeEdaPcbPassiveArrayPlan(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbPassiveArrayPlanParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveModuleId = params.moduleId?.trim() || (rt.env.boundModuleId || undefined);
  const effectiveDispatchEpoch = params.dispatchEpoch ?? rt.env.boundDispatchEpoch;
  const resolvedParts = Array.isArray(params.parts)
    ? params.parts
    : Array.isArray(params.components)
      ? params.components
      : undefined;
  const autoCapture = params.auto_capture !== false;
  if (!resolvedParts && !autoCapture) {
    return asTextResult({ ok: false, error: "缺少必填参数 parts（或别名 components）" }, true);
  }
  const workOrderPayload =
    params.workOrder && typeof params.workOrder === "object" && !Array.isArray(params.workOrder)
      ? ({ ...(params.workOrder as Record<string, unknown>) } as Record<string, unknown>)
      : undefined;
  if (workOrderPayload) {
    if (effectiveModuleId && !workOrderPayload.moduleId) {
      workOrderPayload.moduleId = effectiveModuleId;
    }
    if (
      Array.isArray(params.dnpRefs) &&
      params.dnpRefs.length > 0 &&
      !Array.isArray(workOrderPayload.dnpRefs)
    ) {
      workOrderPayload.dnpRefs = params.dnpRefs;
    }
  }
  const result = (await rt.postJson(
    "/api/eda/pcb/passive-array/plan",
    {
      cwd: params.cwd ?? ctx.cwd,
      auto_capture: autoCapture,
      ...(params.session?.trim() ? { session: params.session.trim() } : {}),
      ...(params.identity ? { identity: params.identity } : {}),
      ...(effectiveModuleId ? { moduleId: effectiveModuleId } : {}),
      ...(effectiveDispatchEpoch !== undefined ? { dispatchEpoch: effectiveDispatchEpoch } : {}),
      ...(params.subUnit ? { subUnit: params.subUnit } : {}),
      ...(workOrderPayload ? { workOrder: workOrderPayload } : {}),
      ...(resolvedParts ? { parts: resolvedParts } : {}),
      ...(Array.isArray(params.nets) ? { nets: params.nets } : {}),
      ...(params.options ? { options: params.options } : {}),
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
