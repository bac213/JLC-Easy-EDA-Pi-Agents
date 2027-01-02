import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { ok } from "@/lib/api";
import { sessionProcessStates } from "@/lib/control/types";
import { getSessionIdentityScope } from "@/lib/pi/manager";
import { normalizeAgentRole } from "@/lib/pi/roles";
import {
  normCwdPath,
  readClosedSubsessions,
} from "@/lib/eda/subsession/helpers";
import type { SubsessionRequestContext } from "@/lib/eda/subsession/types";

interface EcoTargetScriptInfo {
  taskId: string;
  sessionId?: string;
  sessionName?: string;
  targetPage?: string;
  messageCount?: number;
  recommendedAction: "message" | "dispatch_rework";
  reason?: string;
}

interface StoredPinSwapEco {
  ecoId: string;
  status: string;
  updatedAt?: string;
  summary?: string;
  schHandoffBrief?: string;
  equivalenceProof?: {
    verified?: boolean;
    classesChecked?: number;
    edgeCountPreserved?: number;
  };
  totals?: {
    eligibleGroups?: number;
    changedChannels?: number;
    changedPins?: number;
    crossingsBefore?: number;
    crossingsAfter?: number;
    crossingsEliminated?: number;
    hpwlSavedMm?: number;
  };
  groups?: Array<{
    refs?: string[];
    channelCount?: number;
    changedChannels?: number;
    crossingsBefore?: number;
    crossingsAfter?: number;
  }>;
  pinRemaps?: Array<{
    ref?: string;
    pin?: string;
    oldNet?: string;
    newNet?: string;
    taskId?: string;
  }>;
  blueprintPatches?: Array<{
    taskId?: string;
    netsUpsert?: Record<string, string[]>;
  }>;
  ecoDispatch?: {
    originPcbSessionId?: string;
    schOrchestratorSessionId?: string;
    requestedAt?: string;
    completedAt?: string;
    schSummary?: string;
    targetScriptSessions?: EcoTargetScriptInfo[];
  };
  [key: string]: unknown;
}

const SAFE_ECO_ID_RE = /^[A-Za-z0-9._-]{3,120}$/;

function resolveEcoFilePath(cwd: string, ecoId: string): string | null {
  if (!SAFE_ECO_ID_RE.test(ecoId)) return null;
  const dir = path.join(cwd, ".eda-agent", "eco", "pin-swap");
  const full = path.resolve(dir, `${ecoId}.json`);
  const rel = path.relative(path.resolve(dir), full);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return full;
}

function readEcoProposal(cwd: string, ecoId: string): { path: string; eco: StoredPinSwapEco } | null {
  const full = resolveEcoFilePath(cwd, ecoId);
  if (!full || !fs.existsSync(full)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(full, "utf8")) as StoredPinSwapEco;
    if (!raw || typeof raw !== "object" || !raw.ecoId) return null;
    return { path: full, eco: raw };
  } catch {
    return null;
  }
}

function writeEcoProposal(fullPath: string, eco: StoredPinSwapEco): void {
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, `${JSON.stringify(eco, null, 2)}\n`, "utf8");
}

function extractAffectedTaskIds(eco: StoredPinSwapEco): string[] {
  const set = new Set<string>();
  for (const bp of eco.blueprintPatches ?? []) {
    const tid = typeof bp?.taskId === "string" ? bp.taskId.trim() : "";
    if (tid) set.add(tid);
  }
  for (const r of eco.pinRemaps ?? []) {
    const tid = typeof r?.taskId === "string" ? r.taskId.trim() : "";
    if (tid) set.add(tid);
  }
  return [...set];
}

function inferScriptTaskIdFromRow(row: { id: string; name: string }): string | null {
  const scope = getSessionIdentityScope(row.id);
  if (scope?.moduleId?.trim()) return scope.moduleId.trim();
  const m = row.name.match(/^\[脚本\]\s*([^:：\s]+)/);
  return m?.[1]?.trim() || null;
}

/**
 * Peer ECO Handoff: PCB Orchestrator (`pcb_floorplan`) -> SCH Orchestrator (`orchestrator`).
 *
 * Keeps strict schematic-source-of-truth isolation:
 *   PCB Orchestrator proposes ECO (`analyze.pin_swap_candidates`)
 *   -> `subsession(action="request_sch_eco", eco_id=...)`
 *   -> SCH Orchestrator updates `circuit.yaml` (`apply_blueprint`) & wakes the original responsible
 *      `script` subsession to rework the schematic page and pass page audit
 *   -> SCH Orchestrator calls `subsession(action="complete_sch_eco", eco_id=...)`
 *   -> PCB Orchestrator wakes automatically and runs `eda_eco_pin_swap(action="sync_to_pcb")`
 *      (official EasyEDA Pro `importChanges` + live PCB pad-by-pad verification).
 */
export async function handleRequestSchEco(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, effectiveBrief, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;

  if (
    !isHumanUi &&
    callerRole !== null &&
    callerRole !== "pcb_floorplan" &&
    callerRole !== "general"
  ) {
    return ok(
      {
        ok: false,
        code: "role_boundary_violation",
        error: `角色 ${callerRole} 无权调用 request_sch_eco 发起跨主脑原理图换脚 ECO（仅限顶层 PCB 编排 pcb_floorplan / general / 人工 UI）。`,
      },
      { status: 403 },
    );
  }

  if (!cwd) {
    return ok({ ok: false, error: "request_sch_eco 缺少工作目录 cwd" }, { status: 400 });
  }

  const ecoId = body.eco_id?.trim() || "";
  if (!ecoId) {
    return ok(
      { ok: false, error: "request_sch_eco 必须提供由 analyze.pin_swap_candidates 生成的 eco_id" },
      { status: 400 },
    );
  }

  const loaded = readEcoProposal(cwd, ecoId);
  if (!loaded) {
    return ok(
      { ok: false, code: "eco_not_found", error: `未找到 Pin-Swap ECO 提案文件：${ecoId}` },
      { status: 404 },
    );
  }
  const { path: ecoPath, eco } = loaded;
  if (eco.equivalenceProof?.verified !== true) {
    return ok(
      {
        ok: false,
        code: "eco_unverified",
        error: `ECO ${ecoId} 未通过电气图同构校验（equivalenceProof.verified !== true），拒绝提交给 SCH 编排。`,
      },
      { status: 400 },
    );
  }
  const pinRemaps = Array.isArray(eco.pinRemaps) ? eco.pinRemaps : [];
  if (pinRemaps.length === 0) {
    return ok(
      {
        ok: false,
        code: "eco_no_changes",
        error: `ECO ${ecoId} 没有任何需要互换的引脚（changedPins=0），无需打扰 SCH 编排。`,
      },
      { status: 400 },
    );
  }

  const db = await getDb();
  const closedMap = readClosedSubsessions(db);
  const wsKey = normCwdPath(cwd);
  const allRows = db.select().from(sessionsTable).all();
  const procStates = sessionProcessStates((await control.processes.list()).processes);

  // 1. Locate (or create) the top-level SCH Orchestrator root session for this workspace
  const existingSchRoots = allRows
    .filter(
      (r) =>
        !closedMap[r.id]?.closed &&
        normCwdPath(r.cwd) === wsKey &&
        normalizeAgentRole(r.agentRole) === "orchestrator" &&
        !r.parentSessionId &&
        r.id !== parentSessionId,
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  const reusableSchRoot =
    body.rework === true
      ? undefined
      : (existingSchRoots.find((r) => {
          const st = procStates[r.id];
          return st === "working" || st === "awaiting" || st === "idle";
        }) ?? existingSchRoots[0]);

  let schOrchId: string;
  let schOrchName: string;
  let reusedExisting = false;

  if (reusableSchRoot) {
    schOrchId = reusableSchRoot.id;
    schOrchName = reusableSchRoot.name;
    reusedExisting = true;
  } else {
    const projectLabel = path.basename(cwd) || "原理图编排";
    const created = await control.sessions.create({
      name: `[SCH编排] ${projectLabel}`,
      cwd,
      parentSessionId: null,
      designDomain: "sch",
      agentRole: "orchestrator",
      provider: body.provider,
      model: body.model,
      thinkingLevel: body.thinking_level,
    });
    schOrchId = created.session.id;
    schOrchName = created.session.name;
  }

  // 2. Discover the original responsible `script` subsession(s) under that SCH Orchestrator
  const affectedTasks = extractAffectedTaskIds(eco);
  const scriptRows = allRows
    .filter(
      (r) =>
        r.parentSessionId === schOrchId &&
        normalizeAgentRole(r.agentRole) === "script",
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  const targetScriptSessions: EcoTargetScriptInfo[] = [];
  for (const taskId of affectedTasks) {
    const taskLower = taskId.toLowerCase();
    const matching = scriptRows.filter((r) => {
      const inferred = inferScriptTaskIdFromRow(r);
      return inferred ? inferred.toLowerCase() === taskLower : false;
    });
    const openCandidate = matching.find((r) => !closedMap[r.id]?.closed);
    if (!openCandidate) {
      targetScriptSessions.push({
        taskId,
        targetPage: matching[0]?.targetPage ?? undefined,
        recommendedAction: "dispatch_rework",
        reason: matching.length > 0 ? "原脚本子会话已关闭归档，需新开 rework 脚本会话" : "未找到历史脚本子会话，需按 task_id 新派 script 返工",
      });
      continue;
    }

    let messageCount = 0;
    try {
      const snap = await control.sessions.getMessages(openCandidate.id);
      messageCount = snap.messages.length;
    } catch {
      messageCount = 0;
    }

    const tooLong = messageCount >= 80;
    targetScriptSessions.push({
      taskId,
      sessionId: openCandidate.id,
      sessionName: openCandidate.name,
      ...(openCandidate.targetPage ? { targetPage: openCandidate.targetPage } : {}),
      messageCount,
      recommendedAction: tooLong ? "dispatch_rework" : "message",
      ...(tooLong
        ? { reason: `原脚本会话已有 ${messageCount} 条消息（≥80），建议 dispatch(role="script", rework=true) 开干净会话返工` }
        : { reason: `可复用原负责脚本会话（消息数 ${messageCount}）` }),
    });
  }

  // 3. Persist ECO dispatch provenance durably on disk so `complete_sch_eco` can always wake PCB Orchestrator
  const nowIso = new Date().toISOString();
  const updatedEco: StoredPinSwapEco = {
    ...eco,
    status: "requested_sch_eco",
    updatedAt: nowIso,
    ecoDispatch: {
      ...(eco.ecoDispatch ?? {}),
      ...(parentSessionId ? { originPcbSessionId: parentSessionId } : {}),
      schOrchestratorSessionId: schOrchId,
      requestedAt: nowIso,
      targetScriptSessions,
    },
  };
  writeEcoProposal(ecoPath, updatedEco);

  // 4. Build concise, actionable ECO workorder prompt for SCH Orchestrator
  const affectedRefs = Array.from(
    new Set((eco.groups ?? []).flatMap((g) => g.refs ?? [])),
  );
  const crossBefore = eco.totals?.crossingsBefore ?? 0;
  const crossAfter = eco.totals?.crossingsAfter ?? 0;
  const hpwlSaved = eco.totals?.hpwlSavedMm ?? 0;

  const scriptLines =
    targetScriptSessions.length > 0
      ? targetScriptSessions.map((t) => {
          if (t.recommendedAction === "message" && t.sessionId) {
            return `- 模块 \`${t.taskId}\`${t.targetPage ? `（页：\`${t.targetPage}\`）` : ""}：复用原脚本会话 \`${t.sessionId}\`（${t.sessionName ?? "script"}，${t.messageCount ?? 0} 条消息）→ 调 \`subsession(action="message", session_id="${t.sessionId}", prompt="...")\``;
          }
          return `- 模块 \`${t.taskId}\`${t.targetPage ? `（页：\`${t.targetPage}\`）` : ""}：${t.reason ?? "新开返工会话"} → 调 \`subsession(action="dispatch", role="script", task_id="${t.taskId}", rework=true${t.targetPage ? `, target_page="${t.targetPage}"` : ""}, brief="...")\``;
        })
      : [
          `- ECO 未匹配到独立模块 task_id（可能为外部手绘原理图）：请先调 \`eda_eco_pin_swap(action="inspect", eco_id="${ecoId}")\` 核对器件所属页面并派对应 \`script\` 返工。`,
        ];

  const promptLines = [
    `【系统跨主脑工单 · PCB→SCH 等价换脚 ECO（${ecoId}）】`,
    `PCB 编排主会话${parentSessionId ? `（\`${parentSessionId}\`）` : ""}提出了一份 **100% 电气图同构已验证、零 BOM 变更** 的等价引脚/排阻通道互换提案：`,
    `- **ECO 编号**：\`${ecoId}\`（持久化路径：\`.eda-agent/eco/pin-swap/${ecoId}.json\`）`,
    `- **涉及器件**：${affectedRefs.length > 0 ? affectedRefs.join("、") : "见 inspect 详情"}（共 ${eco.totals?.changedChannels ?? 0} 通道 / ${pinRemaps.length} 脚）`,
    `- **布线收益**：局部交叉 \`${crossBefore} → ${crossAfter}\`（消除 ${eco.totals?.crossingsEliminated ?? Math.max(0, crossBefore - crossAfter)} 处），飞线缩短 \`${hpwlSaved} mm\`；已验证保留全部 ${eco.equivalenceProof?.edgeCountPreserved ?? 0} 条无向电阻边。`,
    ...(effectiveBrief ? [`- **PCB 编排补充说明**：${effectiveBrief}`] : []),
    ``,
    `### 定位到的原负责脚本会话`,
    ...scriptLines,
    ``,
    `### 请严格按以下三步闭环执行（SCH 编排不直接写原理图画布）`,
    `1. **同步蓝图**：先调 \`eda_eco_pin_swap(action="apply_blueprint", eco_id="${ecoId}")\`（BOM 不可变门禁将原子更新 \`circuit.yaml\` 的 \`nets\` 与 \`plan_changes\`，绝不改料/不改阻值）。`,
    `2. **唤醒原本负责的脚本返工**：按上方定位结果唤醒对应 \`script\` 会话（单画布串行，逐模块推进），在指令中明确要求脚本：`,
    `   - 先调 \`eda_eco_pin_swap(action="inspect", eco_id="${ecoId}")\` 与 \`eda_sch_place(block_action="status")\` 同步最新蓝图；`,
    `   - 先尝试 \`eda_eco_pin_swap(action="apply_schematic", eco_id="${ecoId}")\`（若待换脚全为独占标号/端口短线将 1 秒原子换完；若存在硬连线会安全零修改拦停并返回 \`blocked_pins\` 与 \`sch_handoff_brief\`，此时由脚本在原页用 \`eda_sch_edit\` / \`eda_sch_connect\` 局部改线）；`,
    `   - 改完后跑页级 \`eda_sch_audit\` / \`eda_drc_check\` / \`eda_netlist_query\` 确认 0 短路且所有待换引脚网络与 ECO 100% 一致，最后调 \`submit_artifact(role="script", task_id=..., script_status="completed", summary="...")\` 交卷；`,
    `   - 派发脚本后请**立刻结束本轮等待自动回调**，勿轮询。`,
    `3. **回调唤醒 PCB 编排**：收到全部相关脚本验收完工回调后，立即调用 \`subsession(action="complete_sch_eco", eco_id="${ecoId}", summary="...")\`，系统会自动唤醒等待中的 PCB 编排去执行官方「从原理图更新 PCB（\`sync_to_pcb\`）」与实板逐脚校验！`,
  ];

  const promptCtx = parentSessionId
    ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
    : { source: "ui" as const, chain: [] };

  try {
    await control.sessions.prompt(
      schOrchId,
      { message: promptLines.join("\n"), streamingBehavior: "steer" },
      promptCtx,
    );
  } catch (err) {
    if (!reusedExisting) {
      await control.sessions.delete(schOrchId).catch(() => {});
    }
    throw err;
  }

  return ok({
    ok: true,
    action: "request_sch_eco",
    eco_id: ecoId,
    status: "requested_sch_eco",
    sch_orchestrator_session_id: schOrchId,
    sch_orchestrator_session_name: schOrchName,
    reused_existing: reusedExisting,
    affected_tasks: affectedTasks,
    target_script_sessions: targetScriptSessions,
    auto_callback_enabled: true,
    note: `已将等价换脚 ECO 工单 ${ecoId} 投递给 SCH 编排（${schOrchName}），由其同步 circuit.yaml 并唤醒原本负责的脚本返工修改原理图。待 SCH 完工后将通过 complete_sch_eco 自动回调唤醒你执行 sync_to_pcb（官方原理图导入 PCB），请立即结束本轮等待自动回调，不要轮询，也不要直接修改原理图。`,
  });
}

/**
 * Peer ECO Callback: SCH Orchestrator (`orchestrator`) -> PCB Orchestrator (`pcb_floorplan`).
 *
 * Called once the responsible `script` subsession(s) have finished applying the schematic pin-swap
 * rework and passed page audit, automatically waking the waiting PCB Orchestrator to run
 * `eda_eco_pin_swap(action="sync_to_pcb")` (`importChanges` + pad verification).
 */
export async function handleCompleteSchEco(ctxReq: SubsessionRequestContext): Promise<Response> {
  const { body, effectiveBrief, isHumanUi, parentSessionId, cwd, callerRole } = ctxReq;

  if (
    !isHumanUi &&
    callerRole !== null &&
    callerRole !== "orchestrator" &&
    callerRole !== "audit" &&
    callerRole !== "general"
  ) {
    return ok(
      {
        ok: false,
        code: "role_boundary_violation",
        error: `角色 ${callerRole} 无权调用 complete_sch_eco 回调 PCB 编排（仅限 SCH orchestrator / audit / general / 人工 UI）。`,
      },
      { status: 403 },
    );
  }

  if (!cwd) {
    return ok({ ok: false, error: "complete_sch_eco 缺少工作目录 cwd" }, { status: 400 });
  }

  const ecoId = body.eco_id?.trim() || "";
  if (!ecoId) {
    return ok({ ok: false, error: "complete_sch_eco 必须提供 eco_id" }, { status: 400 });
  }

  const loaded = readEcoProposal(cwd, ecoId);
  if (!loaded) {
    return ok(
      { ok: false, code: "eco_not_found", error: `未找到 Pin-Swap ECO 提案文件：${ecoId}` },
      { status: 404 },
    );
  }
  const { path: ecoPath, eco } = loaded;

  const db = await getDb();
  const closedMap = readClosedSubsessions(db);
  const wsKey = normCwdPath(cwd);
  const originPcbId = eco.ecoDispatch?.originPcbSessionId?.trim() || "";

  let targetPcbRow = originPcbId
    ? db
        .select()
        .from(sessionsTable)
        .where(eq(sessionsTable.id, originPcbId))
        .get()
    : undefined;
  if (targetPcbRow && closedMap[targetPcbRow.id]?.closed) {
    targetPcbRow = undefined;
  }

  if (!targetPcbRow) {
    const pcbRoots = db
      .select()
      .from(sessionsTable)
      .all()
      .filter(
        (r) =>
          !closedMap[r.id]?.closed &&
          normCwdPath(r.cwd) === wsKey &&
          normalizeAgentRole(r.agentRole) === "pcb_floorplan" &&
          !r.parentSessionId &&
          r.id !== parentSessionId,
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    targetPcbRow = pcbRoots[0];
  }

  if (!targetPcbRow) {
    return ok(
      {
        ok: false,
        code: "pcb_orchestrator_not_found",
        error: `未找到当前工程活跃的顶层 PCB 编排主会话（origin=${originPcbId || "无"}），无法自动回调唤醒；请提示用户在 PCB 编排会话中执行 eda_eco_pin_swap(action="sync_to_pcb", eco_id="${ecoId}")。`,
      },
      { status: 404 },
    );
  }

  const schSummary = body.summary?.trim() || effectiveBrief || "原理图蓝图与对应图页脚本返工已完成并通过页级验收。";
  const nowIso = new Date().toISOString();
  const updatedEco: StoredPinSwapEco = {
    ...eco,
    status: "sch_rework_done",
    updatedAt: nowIso,
    ecoDispatch: {
      ...(eco.ecoDispatch ?? {}),
      originPcbSessionId: targetPcbRow.id,
      ...(parentSessionId ? { schOrchestratorSessionId: parentSessionId } : {}),
      completedAt: nowIso,
      schSummary,
    },
  };
  writeEcoProposal(ecoPath, updatedEco);

  const affectedRefs = Array.from(
    new Set((eco.groups ?? []).flatMap((g) => g.refs ?? [])),
  );
  const wakeupPrompt = [
    `【系统自动回调 · SCH 等价换脚 ECO 已完工（${ecoId}）】`,
    `SCH 编排主脑已完成 \`circuit.yaml\` 同步并由原本负责的脚本完成原理图改线与页级验收：`,
    `- **ECO 编号**：\`${ecoId}\``,
    `- **涉及器件**：${affectedRefs.length > 0 ? affectedRefs.join("、") : "见 inspect 详情"}（${eco.pinRemaps?.length ?? 0} 根引脚）`,
    `- **SCH 完工摘要**：${schSummary}`,
    ``,
    `### 请立即执行以下同步与复验步骤`,
    `1. 调用 \`eda_eco_pin_swap(action="sync_to_pcb", eco_id="${ecoId}")\`，通过嘉立创 EDA 官方 **「从原理图更新 PCB（\`import_changes\`）」** 拉取新网表并逐脚核验实板焊盘网络 100% 对齐；`,
    `2. 确认 \`ok: true\` 且 \`mismatches: []\` 后，重建受影响模块拼块（或刷新沙箱拼板/继续布线），并核对交叉消除效果。`,
  ].join("\n");

  const promptCtx = parentSessionId
    ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
    : { source: "ui" as const, chain: [] };

  await control.sessions.prompt(
    targetPcbRow.id,
    { message: wakeupPrompt, streamingBehavior: "steer" },
    promptCtx,
  );

  return ok({
    ok: true,
    action: "complete_sch_eco",
    eco_id: ecoId,
    status: "sch_rework_done",
    pcb_orchestrator_session_id: targetPcbRow.id,
    pcb_orchestrator_session_name: targetPcbRow.name,
    notified: true,
    note: `已自动回调唤醒顶层 PCB 编排主会话（${targetPcbRow.name}）执行官方「原理图导入 PCB（sync_to_pcb）」与逐脚复验。SCH 编排本次 ECO 协同已闭环，请向用户简洁汇报后收尾。`,
  });
}
