import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { mapControlError, ok, readJson } from "@/lib/api";
import { sessionProcessStates } from "@/lib/control/types";
import { getPendingDialogs } from "@/lib/pi/manager";
import { scheduleParentWakeup } from "@/lib/eda/subsessionCallback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DAEMON_URL = (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(
  /\/+$/,
  "",
);

interface PlanTask {
  id: string;
  title: string;
  in_scope: string[];
  out_of_scope: string[];
  depends_on: string[];
  gate_mode: "after_selection_locked" | "after_completed";
  status:
    | "pending"
    | "selecting"
    | "waiting_user"
    | "selection_review"
    | "selection_locked"
    | "scripting"
    | "completed";
  canvas_region?: { x: number; y: number; width: number; height: number };
}

interface PlanYaml {
  project: string;
  version: number;
  tasks: PlanTask[];
}

interface ModuleArtifactSummary {
  ok: boolean;
  exists: boolean;
  circuit_yaml_path?: string;
  design_md_path?: string;
  stats?: { components: number; dnp_components: number; nets: number; ports: number };
  plan_changes?: string[];
  ports?: string[];
  error?: string;
}

const SELECTION_ACTIVE_STATUSES = new Set(["selecting", "waiting_user", "selection_review"]);
const LOCKED_OR_LATER = new Set(["selection_locked", "scripting", "completed"]);

async function fetchDaemonPlan(cwd: string): Promise<PlanYaml | null> {
  try {
    const res = await fetch(`${DAEMON_URL}/api/workflow/plan?cwd=${encodeURIComponent(cwd)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { plan?: PlanYaml | null };
    return data.plan ?? null;
  } catch {
    return null;
  }
}

async function fetchDaemonModule(cwd: string, taskId: string): Promise<ModuleArtifactSummary | null> {
  try {
    const res = await fetch(
      `${DAEMON_URL}/api/workflow/module?cwd=${encodeURIComponent(cwd)}&task_id=${encodeURIComponent(taskId)}`,
      { signal: AbortSignal.timeout(5000) },
    );
    if (!res.ok) return null;
    return (await res.json()) as ModuleArtifactSummary;
  } catch {
    return null;
  }
}

async function updateDaemonTaskStatus(
  cwd: string,
  taskId: string,
  status: PlanTask["status"],
): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(`${DAEMON_URL}/api/workflow/task-status`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, task_id: taskId, status }),
      signal: AbortSignal.timeout(5000),
    });
    const data = (await res.json()) as { ok?: boolean; error?: string };
    return { ok: Boolean(res.ok && data.ok), error: data.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function buildAuditDispatchBrief(
  auditScope: "page" | "project",
  targetPage?: string,
  brief?: string,
): string {
  const lines: string[] = [];
  const scopeDesc =
    auditScope === "project"
      ? "全工程整体审计（跨全部分页）"
      : `单页完工整理与审计${targetPage?.trim() ? `（目标页：${targetPage.trim()}）` : "（当前打开页）"}`;
  lines.push(`【派发任务】原理图审图审计：${scopeDesc}（角色：审计）`);
  lines.push("- 标准作业流（严守「拓扑零破坏」红线）：");
  lines.push(
    `  1. 先调 \`eda_sch_audit(scope="${auditScope}"${targetPage?.trim() ? `, page="${targetPage.trim()}"` : ""}, compare_blueprints=true, run_drc=true)\` 获取全景静态体检（出页、偏栅、重叠、DRC、跨页孤立端口、蓝图对账）；`,
  );
  lines.push(
    "  2. 若存在出页、撞标题栏、模块重叠、偏栅格、缺模块外框或 0 脚废线，先调 `eda_sch_tidy(..., dry_run=true)` 预览方案；若报 `sheet_overflow: true`，立刻调 `ask_user` 请用户拍板「放大图幅 vs 拆新页」，绝不强压叠图；",
  );
  lines.push(
    "  3. 方案合理后再调 `eda_sch_tidy(..., dry_run=false, verify_netlist=true, auto_rollback=true)` 执行刚体归位/重排/栅格对齐/外框同步，确保整修前后网表 100% 等价；",
  );
  lines.push(
    "  4. 对完工图页调 `eda_render_schematic(mode=\"full\")` 肉眼看图复核，并对照 `.eda-agent/plan.md` 与各模块 `design.md` 做硬件常识复核；",
  );
  lines.push(
    `  5. 最后调用 \`submit_artifact(audit_scope="${auditScope}"${targetPage?.trim() ? `, target_page="${targetPage.trim()}"` : ""}, verdict, report_md, summary)\` 落盘 \`.eda-agent/audit-report.md\` 并回调主会话。任何 P0 电气错线/缺件/需拆线重画的问题请写清归属 \`task_id\` 交主会话派单返工。`,
  );
  if (brief?.trim()) {
    lines.push(`- 主会话补充关注点：\n  ${brief.trim()}`);
  }
  return lines.join("\n");
}

function buildDispatchBrief(
  task: PlanTask,
  role: "selection" | "script",
  brief?: string,
  targetPage?: string,
): string {
  const lines: string[] = [];
  if (role === "selection") {
    lines.push(`【派发任务】${task.id}：${task.title}（角色：选型）`);
    if (task.in_scope.length > 0) {
      lines.push("- 本次范围 (in_scope)：");
      for (const s of task.in_scope) lines.push(`  - ${s}`);
    }
    if (task.out_of_scope.length > 0) {
      lines.push("- 禁止越界 (out_of_scope)：");
      for (const s of task.out_of_scope) lines.push(`  - ${s}`);
    }
    lines.push("- 必读真源（请先用 read 读取）：");
    lines.push("  - .eda-agent/plan.yaml 与 .eda-agent/plan.md");
    for (const dep of task.depends_on) {
      lines.push(`  - 前置模块：.eda-agent/modules/${dep}/circuit.yaml`);
    }
    if (brief?.trim()) {
      lines.push(`- 主会话补充约束：\n  ${brief.trim()}`);
    }
    lines.push("- 交付契约：");
    lines.push("  1. 发现方案硬伤、缺货或需工程取舍时，直接调 `ask_user` 请用户拍板，并写入 `plan_changes`；");
    lines.push(
      `  2. 完成后调用 \`submit_artifact(task_id="${task.id}", circuit_yaml, design_md, summary)\` 过电气防呆自检并落盘；`,
    );
    lines.push("  3. 最终回复给出克制摘要：核心器件与基础库状态、对外端口、plan_changes 与注意事项。");
  } else {
    lines.push(`【派发任务】${task.id}：${task.title}（角色：脚本施工）`);
    lines.push("- 唯一施工蓝图（请先用 read 读取，禁止擅自改料）：");
    lines.push(`  - .eda-agent/modules/${task.id}/circuit.yaml`);
    lines.push(`  - .eda-agent/modules/${task.id}/design.md`);
    if (targetPage?.trim() || task.canvas_region) {
      lines.push("- 目标页与空间提示（脚本串行施工，底线是绝不与已有模块重叠且留白 >= 220；当前页不够宽敞直接新建图页 `create_page`，不必硬塞在狭小框内）：");
      if (targetPage?.trim()) lines.push(`  - target_page: ${targetPage.trim()}`);
      if (task.canvas_region) {
        const r = task.canvas_region;
        lines.push(`  - 参考起步区（宽松建议，可按真实器件尺寸大方舒展或分页）: x=${r.x}, y=${r.y}, width=${r.width}, height=${r.height}`);
      }
    } else {
      lines.push("- 画布空间原则（脚本串行施工）：先查当前页真实 `occupied_bbox`，与已有模块留白 >= 220；当前页不够宽敞直接 `eda_sch_edit(action=\"create_page\")` 新建原理图页，画布免费绝不挤在一起。");
    }
    if (brief?.trim()) {
      lines.push(`- 主会话补充约束：\n  ${brief.trim()}`);
    }
    lines.push("- 交付契约：");
    lines.push("  1. 严格按 circuit.yaml 放置器件、回读真实引脚坐标、连线与贴网络标签（上拉电阻顶端就近挂电源符，不要绕远拉长线）；");
    lines.push("  2. 模块全部摆完连好线后，在空间允许时用 `eda_sch_place(region_box={auto_fit:true, refs:[...本模块全部位号], title, description})` 加上模块外框与简明描述；");
    lines.push("  3. 若器件库符号引脚或 UUID 与蓝图不符，立刻调 `ask_user` 停机询问；");
    lines.push(
      `  4. 完工后跑 \`eda_render_schematic\` + \`eda_netlist_query(refresh=true)\` + \`eda_drc_check\` 自检，调 \`submit_artifact(task_id="${task.id}", summary)\` 交卷。`,
    );
  }
  return lines.join("\n");
}

function extractLastAssistantExcerpt(messages: unknown[]): string | null {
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
      return clean.length > 260 ? `${clean.slice(0, 257)}...` : clean;
    }
  }
  return null;
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?: "dispatch" | "status" | "message" | "lock" | "notify_parent";
      parent_session_id?: string;
      cwd?: string;
      task_id?: string;
      role?: "selection" | "script" | "audit";
      audit_scope?: "page" | "project";
      brief?: string;
      target_page?: string;
      session_id?: string;
      prompt?: string;
      provider?: string;
      model?: string;
      thinking_level?: string;
      summary?: string;
      new_status?: string;
      verdict?: string;
      circuit_yaml_path?: string;
      design_md_path?: string;
      report_md_path?: string;
      warnings?: string[];
    }>(req);

    const action = body.action;
    const parentSessionId = body.parent_session_id?.trim() || null;
    const rawCwd = body.cwd?.trim() || "";
    let cwd = rawCwd.replace(/\\/g, "/").replace(/\/+$/, "");

    if (parentSessionId) {
      const db = await getDb();
      const parentRow = db
        .select({ cwd: sessionsTable.cwd })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, parentSessionId))
        .get();
      if (parentRow?.cwd) {
        cwd = parentRow.cwd.replace(/\\/g, "/").replace(/\/+$/, "");
      }
    }

    if (!action) {
      return ok({ ok: false, error: "缺少 action（支持 dispatch / status / message / lock）" }, { status: 400 });
    }

    if (action === "dispatch") {
      const taskId = body.task_id?.trim() || "";
      const role =
        body.role === "script" ? "script" : body.role === "audit" ? "audit" : "selection";
      if (!cwd) {
        return ok({ ok: false, error: "dispatch 缺少工作目录 cwd" }, { status: 400 });
      }

      // Dedicated audit dispatch path: does NOT require task_id or plan.yaml
      if (role === "audit") {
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

        const dispatchPrompt = buildAuditDispatchBrief(auditScope, targetPage, body.brief);
        const ctx = parentSessionId
          ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
          : { source: "ui" as const, chain: [] };

        await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);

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
      if (role === "selection") {
        if (task.status !== "pending") {
          return ok(
            {
              ok: false,
              error: `任务 ${taskId} 当前状态为 ${task.status}，不可重复派发选型（若需返工请对已有子会话调用 action="message"）。`,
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
      } else {
        // script role requires locked selection + valid circuit.yaml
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
        if (task.status !== "selection_locked" && task.status !== "selection_review") {
          return ok(
            {
              ok: false,
              error: `任务 ${taskId} 当前状态为 ${task.status}，请先验收并锁定选型（action="lock"）后再派发脚本。`,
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
      }

      const roleTag = role === "selection" ? "选型" : "脚本";
      const created = await control.sessions.create({
        name: `[${roleTag}] ${task.id}: ${task.title}`,
        cwd,
        parentSessionId,
        agentRole: role,
        provider: body.provider,
        model: body.model,
        thinkingLevel: body.thinking_level,
      });

      const nextStatus: PlanTask["status"] = role === "selection" ? "selecting" : "scripting";
      await updateDaemonTaskStatus(cwd, task.id, nextStatus);

      const dispatchPrompt = buildDispatchBrief(task, role, body.brief, body.target_page);
      const ctx = parentSessionId
        ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
        : { source: "ui" as const, chain: [] };

      await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);

      return ok({
        ok: true,
        action: "dispatch",
        task_id: task.id,
        role,
        plan_status: nextStatus,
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
    }

    if (action === "status") {
      const db = await getDb();
      const rows = parentSessionId
        ? db
            .select()
            .from(sessionsTable)
            .where(eq(sessionsTable.parentSessionId, parentSessionId))
            .all()
        : cwd
          ? db.select().from(sessionsTable).where(eq(sessionsTable.cwd, cwd)).all()
          : [];

      const childRows = rows.filter(
        (r) =>
          r.id !== parentSessionId &&
          (r.agentRole === "selection" || r.agentRole === "script" || r.agentRole === "audit"),
      );

      const procList = (await control.processes.list()).processes;
      const procStates = sessionProcessStates(procList);
      const plan = cwd ? await fetchDaemonPlan(cwd) : null;

      const subsessions = await Promise.all(
        childRows.map(async (r) => {
          // Infer task_id from "[选型] T1-power: ..." title prefix
          const taskMatch = r.name.match(/^\[(?:选型|脚本)\]\s*([^:：\s]+)/);
          const inferredTaskId = taskMatch?.[1];
          const task = inferredTaskId ? plan?.tasks.find((t) => t.id === inferredTaskId) : undefined;
          const artifact =
            cwd && inferredTaskId ? await fetchDaemonModule(cwd, inferredTaskId) : null;

          let lastReply: string | null = null;
          try {
            const snap = await control.sessions.getMessages(r.id);
            lastReply = extractLastAssistantExcerpt(snap.messages);
          } catch {
            lastReply = null;
          }

          const pendingDialogs = getPendingDialogs(r.id);

          return {
            session_id: r.id,
            name: r.name,
            role: r.agentRole,
            task_id: inferredTaskId ?? null,
            plan_status: task?.status ?? null,
            process_state: procStates[r.id] ?? "idle",
            waiting_for_user_dialog: pendingDialogs.length > 0,
            model: r.modelId ? `${r.provider ? `${r.provider}/` : ""}${r.modelId}` : null,
            ...(artifact?.exists
              ? {
                  artifact: {
                    circuit_yaml: artifact.circuit_yaml_path,
                    design_md: artifact.design_md_path,
                    stats: artifact.stats,
                    plan_changes: artifact.plan_changes,
                    ports: artifact.ports,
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
      const statusHint =
        waitingDialogSubs.length > 0
          ? `子会话 ${waitingDialogSubs.map((s) => s.task_id || s.session_id).join("、")} 正等待用户在侧边栏子会话中拍板决策卡，请先结束本轮提醒用户处理，不要轮询。`
          : workingSubs.length > 0
            ? "子会话仍在后台推进，调用 submit_artifact 提交交付物后系统会自动回调唤醒主会话，请立即结束本轮等待自动回调，严禁循环轮询。"
            : undefined;

      return ok({
        ok: true,
        action: "status",
        plan_tasks: (plan?.tasks ?? []).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          depends_on: t.depends_on,
        })),
        subsessions,
        ...(statusHint ? { hint: statusHint } : {}),
      });
    }

    if (action === "message") {
      const sessionId = body.session_id?.trim() || "";
      const prompt = body.prompt?.trim() || "";
      if (!sessionId || !prompt) {
        return ok({ ok: false, error: "message 必须提供 session_id 与 prompt" }, { status: 400 });
      }
      const ctx = parentSessionId
        ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
        : { source: "ui" as const, chain: [] };
      // Pass streamingBehavior="steer" so intervening on an actively working child queues cleanly instead of 409!
      await control.sessions.prompt(sessionId, { message: prompt, streamingBehavior: "steer" }, ctx);
      return ok({
        ok: true,
        action: "message",
        session_id: sessionId,
        auto_callback_enabled: true,
        note: "已向子会话发送指令（若子会话正忙将自动以 steer 介入）。子会话提交交付物后会自动回调唤醒你，请先结束本轮不要轮询。",
      });
    }

    if (action === "notify_parent") {
      const childSessionId = body.session_id?.trim() || "";
      const role =
        body.role === "script" ? "script" : body.role === "audit" ? "audit" : "selection";
      const taskId =
        body.task_id?.trim() ||
        (role === "audit"
          ? body.audit_scope === "project"
            ? "project-audit"
            : `page-audit-${body.target_page?.trim() || "current"}`
          : "");
      if (!childSessionId || !taskId) {
        return ok(
          { ok: false, error: "notify_parent 必须提供 session_id 与 task_id" },
          { status: 400 },
        );
      }

      const db = await getDb();
      const childRow = db
        .select({
          id: sessionsTable.id,
          name: sessionsTable.name,
          cwd: sessionsTable.cwd,
          parentSessionId: sessionsTable.parentSessionId,
        })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, childSessionId))
        .get();

      const resolvedParentId = childRow?.parentSessionId?.trim() || parentSessionId || null;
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
        role !== "audit" && effectiveCwd ? await fetchDaemonModule(effectiveCwd, taskId) : null;

      const scheduled = scheduleParentWakeup({
        childSessionId,
        childSessionName: childRow?.name,
        parentSessionId: parentRow.id,
        taskId,
        role,
        summary: body.summary,
        newStatus: body.new_status,
        verdict: body.verdict,
        auditScope: body.audit_scope,
        targetPage: body.target_page,
        reportMdPath: body.report_md_path,
        circuitYamlPath: body.circuit_yaml_path || mod?.circuit_yaml_path,
        designMdPath: body.design_md_path || mod?.design_md_path,
        stats: mod?.stats,
        planChanges: mod?.plan_changes,
        ports: mod?.ports,
        warnings: Array.isArray(body.warnings) ? body.warnings : undefined,
      });

      return ok({
        ok: true,
        action: "notify_parent",
        notified: true,
        parent_session_id: parentRow.id,
        delivery: scheduled.delivery,
      });
    }

    if (action === "lock") {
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
        },
        unlocked_next_selection_tasks: nextReady,
        note: `任务 ${taskId} 选型已锁定！现在可以派发 ${taskId} 的脚本施工子会话，或开启下一个已解锁的选型任务。`,
      });
    }

    return ok({ ok: false, error: `未知 action: ${action}` }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
