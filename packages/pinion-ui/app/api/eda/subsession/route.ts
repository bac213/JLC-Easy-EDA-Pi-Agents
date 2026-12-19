import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable } from "@/lib/db/schema";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  normalizePcbRole,
  sessionProcessStates,
  type PcbSessionRole,
} from "@/lib/control/types";
import {
  getPendingDialogs,
  getSessionIdentityScope,
  setSessionIdentityScope,
} from "@/lib/pi/manager";
import { scheduleParentWakeup } from "@/lib/eda/subsessionCallback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function getDaemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

type SubsessionDispatchRole = "selection" | "script" | "audit" | PcbSessionRole;

function isPcbSubsessionRole(role: SubsessionDispatchRole): role is PcbSessionRole {
  return (
    role === "pcb_handoff" ||
    role === "pcb_floorplan" ||
    role === "pcb_layout" ||
    role === "pcb_review"
  );
}

function normalizeDispatchRole(raw?: string | null): SubsessionDispatchRole {
  const clean = (raw ?? "").trim().toLowerCase();
  if (clean === "script") return "script";
  if (clean === "audit") return "audit";
  const pcb = normalizePcbRole(clean);
  if (pcb) return pcb;
  return "selection";
}

interface PcbGateIdentityInput {
  workspacePath?: string;
  projectUuid?: string;
  pcbUuid?: string;
  boardRevision?: string;
}

interface PcbRegionBoxLike {
  minXMm?: number;
  minYMm?: number;
  maxXMm?: number;
  maxYMm?: number;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

interface PcbGateModuleSnapshot {
  moduleId: string;
  subType?: string;
  archetype?: string;
  refs?: string[];
  dnpRefs?: string[];
  regionBox?: PcbRegionBoxLike;
  regionBoxMm?: PcbRegionBoxLike;
  status?: string;
  dispatchEpoch?: number;
}

interface PcbGateStatusSnapshot {
  phase?: string;
  floorplanLocked?: boolean;
  boardRevision?: string | null;
  modules: PcbGateModuleSnapshot[];
}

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
    const res = await fetch(`${getDaemonUrl()}/api/workflow/plan?cwd=${encodeURIComponent(cwd)}`, {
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
      `${getDaemonUrl()}/api/workflow/module?cwd=${encodeURIComponent(cwd)}&task_id=${encodeURIComponent(taskId)}`,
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
    const res = await fetch(`${getDaemonUrl()}/api/workflow/task-status`, {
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

async function fetchDaemonPcbGateStatus(
  identity: PcbGateIdentityInput,
): Promise<PcbGateStatusSnapshot | null> {
  const url = `${getDaemonUrl()}/api/eda/pcb/gate/status`;
  const parseResponse = async (res: Response): Promise<PcbGateStatusSnapshot | null> => {
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      snapshot?: {
        phase?: unknown;
        floorplanLocked?: unknown;
        boardRevision?: unknown;
        modules?: unknown;
      };
    };
    if (!data?.ok || !data.snapshot || typeof data.snapshot !== "object") return null;
    const modules = Array.isArray(data.snapshot.modules)
      ? (data.snapshot.modules as PcbGateModuleSnapshot[])
      : [];
    return {
      phase: typeof data.snapshot.phase === "string" ? data.snapshot.phase : undefined,
      floorplanLocked:
        typeof data.snapshot.floorplanLocked === "boolean"
          ? data.snapshot.floorplanLocked
          : undefined,
      boardRevision:
        typeof data.snapshot.boardRevision === "string" ? data.snapshot.boardRevision : null,
      modules,
    };
  };

  try {
    const first = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "status", identity }),
      signal: AbortSignal.timeout(3000),
    });
    const parsedFirst = await parseResponse(first);
    if (parsedFirst) return parsedFirst;

    // Fallback for daemon versions where POST /api/eda/pcb/gate/status returns snapshot when action is omitted
    const second = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identity }),
      signal: AbortSignal.timeout(3000),
    });
    return await parseResponse(second);
  } catch {
    return null;
  }
}

type ProvisionPageAction =
  | "reused"
  | "renamed_blank"
  | "created"
  | "reused_blank_unrenamed"
  | "created_unrenamed";

async function ensureDaemonSchematicPage(
  targetPage: string,
): Promise<{
  ok: boolean;
  action?: ProvisionPageAction;
  pageName?: string;
  pageUuid?: string;
  requestedName?: string;
  renameWarning?: string;
  error?: string;
}> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/eda/sch/ensure-page`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: "orchestrator", target_page: targetPage }),
      signal: AbortSignal.timeout(30000),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      action?: ProvisionPageAction;
      pageName?: string;
      pageUuid?: string;
      requestedName?: string;
      renameWarning?: string;
      error?: string;
    };
    return {
      ok: Boolean(res.ok && data.ok),
      action: data.action,
      pageName: data.pageName,
      pageUuid: data.pageUuid,
      requestedName: data.requestedName,
      renameWarning: data.renameWarning,
      error: data.error,
    };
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
      ? "全工程整体审计与 PCB 交接建档（S4 终审交接二合一，跨全部分页）"
      : `单页完工整理与审计${targetPage?.trim() ? `（目标页：${targetPage.trim()}）` : "（当前打开页）"}`;
  lines.push(`【派发任务】原理图审图审计：${scopeDesc}（角色：审计）`);
  lines.push("- 标准作业流（不增删 BOM 器件，但拥有完整版面/走线动手重布权）：");
  lines.push(
    `  1. 先调 \`eda_agent_whoami\` 确认身份，再调 \`eda_sch_audit(scope="${auditScope}"${targetPage?.trim() ? `, page="${targetPage.trim()}"` : ""}, compare_blueprints=true, run_drc=true)\` 获取全景静态体检（出页、偏栅、重叠、导线侵入本体、DRC、跨页孤立端口、蓝图对账），必要时辅以 \`eda_sch_electrical_verify\` 核验关键供电与接口电气规则；`,
  );
  lines.push(
    "  2. 整页出页/重叠/偏栅先调 `eda_sch_tidy(..., dry_run=true)` 预览，无 `sheet_overflow` 再 `dry_run=false` 执行；若 `sheet_overflow: true`，立刻调 `ask_user` 请用户拍板「放大图幅 vs 拆新页」；",
  );
  lines.push(
    "  3. 对完工图页调 `eda_render_schematic(mode=\"full\")` 肉眼看图：若发现麻花绕线、U 型自环、倒插废段、倒置/横躺旗标、局部拥挤撞字或悬空标签天线，**直接批量用 `eda_sch_edit` + `eda_sch_connect` 当场挪开重布修净**，改完重跑 `eda_sch_audit(compare_blueprints=true, run_drc=true)` 确保 0 蓝图差异与 0 DRC 错误（注意：已物理直连的局部内部自动网名 `$1Nxx` 属正常，严禁判 P1）；",
  );
  if (auditScope === "project") {
    lines.push(
      "  4. **S4 终审 + PCB 交接二合一**：全工程原理图审计达标（0 P0 阻塞且 0 DRC 错误）后，顺手调用 `eda_pcb_handoff_scan` 梳理信号分类、电源树与退耦归属，并用 `eda_pcb_save_brief` 落盘 `.eda-agent/pcb-brief.yaml` 交接契约（若板卡已同步可一并执行 `eda_pcb_workorder_reconcile` / `eda_pcb_gate` 推进 P1 门禁）；",
    );
    lines.push(
      `  5. 最后调用 \`submit_artifact(audit_scope="${auditScope}", verdict, report_md, summary)\` 落盘 \`.eda-agent/audit-report.md\` 并回调主会话（摘要中注明 \`.eda-agent/audit-report.md\` 与 \`.eda-agent/pcb-brief.yaml\` 交付状态）。仅将真正的选型/原理硬伤或需增删换料的拓扑问题定责打回。`,
    );
  } else {
    lines.push(
      `  4. 最后调用 \`submit_artifact(audit_scope="${auditScope}"${targetPage?.trim() ? `, target_page="${targetPage.trim()}"` : ""}, verdict, report_md, summary)\` 落盘 \`.eda-agent/audit-report.md\` 并回调主会话。仅将真正的选型/原理硬伤或需增删换料的拓扑问题定责打回。`,
    );
  }
  if (brief?.trim()) {
    lines.push(`- 主会话补充关注点：\n  ${brief.trim()}`);
  }
  return lines.join("\n");
}

function formatRegionBoxSummary(box?: PcbRegionBoxLike | null): string | null {
  if (!box || typeof box !== "object") return null;
  if (
    typeof box.minXMm === "number" &&
    typeof box.minYMm === "number" &&
    typeof box.maxXMm === "number" &&
    typeof box.maxYMm === "number"
  ) {
    return `[${box.minXMm.toFixed(2)}, ${box.minYMm.toFixed(2)}] → [${box.maxXMm.toFixed(2)}, ${box.maxYMm.toFixed(2)}] mm`;
  }
  if (
    typeof box.x === "number" &&
    typeof box.y === "number" &&
    typeof box.w === "number" &&
    typeof box.h === "number"
  ) {
    return `origin=(${box.x.toFixed(2)}, ${box.y.toFixed(2)}), size=${box.w.toFixed(2)}×${box.h.toFixed(2)} mm`;
  }
  return null;
}

function buildPcbDispatchBrief(
  role: PcbSessionRole,
  opts: {
    moduleId?: string;
    dispatchEpoch?: number;
    regionBox?: PcbRegionBoxLike | null;
    refs?: string[];
    archetype?: string;
    gatePhase?: string;
    brief?: string;
  },
): string {
  const lines: string[] = [];
  if (role === "pcb_layout") {
    const modId = opts.moduleId?.trim() || "(unspecified)";
    lines.push(`【V4 PCB 工单派发】局部精修模块：${modId}（角色：pcb_layout）`);
    if (typeof opts.dispatchEpoch === "number" && opts.dispatchEpoch > 0) {
      lines.push(`- 工单代次 (dispatch_epoch)：${opts.dispatchEpoch}`);
    }
    if (opts.archetype) {
      lines.push(`- 模块分型：${opts.archetype}`);
    }
    if (opts.gatePhase) {
      lines.push(`- 当前门禁阶段：${opts.gatePhase}`);
    }
    const boxText = formatRegionBoxSummary(opts.regionBox);
    if (boxText) {
      lines.push(`- 锁定独占区域 (region_box)：${boxText}`);
    }
    if (opts.refs && opts.refs.length > 0) {
      lines.push(`- 锁定独占位号 (refs[${opts.refs.length}])：${opts.refs.join(", ")}`);
    }
    lines.push("- 严格执行纪律（V4 异区并发隔离红线）：");
    lines.push(
      "  1. 开工第一步必须先后调用 `eda_agent_whoami` 与 `eda_pcb_ticket_context`，确认签名身份、`module_id` / `dispatch_epoch` 与当前锁定工单范围；",
    );
    lines.push(
      "  2. 严禁越出锁定 `region_box` 与 `refs[]` 边界，严禁触碰或抢占其他模块的器件与走廊；",
    );
    lines.push(
      "  3. 按模块分型选用 V4 局部引擎：无源阵列优先 `eda_pcb_passive_array_plan`（2B），主 IC 星型/功率环使用 `eda_pcb_trial_edit` / `eda_pcb_voxel_map` / `eda_pcb_voxel_plan` / `eda_pcb_preview_copper`（2A/2C）；",
    );
    lines.push(
      "  4. 局部方案确认落板后，务必调用 `eda_pcb_export_module_digest` 导出保护盒摘要并通过 `eda_pcb_gate` 汇报本工单状态。",
    );
  } else if (role === "pcb_handoff") {
    lines.push("【V4 PCB 阶段派发】PCB 交接建档（角色：pcb_handoff）");
    lines.push("- 标准作业流：");
    lines.push("  1. 先调用 `eda_agent_whoami` 核验身份；");
    lines.push(
      "  2. 调用 `eda_pcb_handoff_scan` 与 `search_design_schemes` 核对原理图信号分类、电源树与退耦电容归属；",
    );
    lines.push(
      "  3. 调用 `eda_pcb_save_brief` 落盘 `.eda-agent/pcb-brief.yaml`，必要时用 `eda_pcb_workorder_reconcile` 与 `eda_pcb_gate` 完成 P1 对账就绪。",
    );
  } else if (role === "pcb_floorplan") {
    lines.push("【V4 PCB 阶段派发】整板宏规划与跨模组干线（角色：pcb_floorplan）");
    lines.push("- 标准作业流：");
    lines.push("  1. 先调用 `eda_agent_whoami` 与 `eda_pcb_gate` 确认当前门禁阶段（P1 规划 vs P3 干线）；");
    lines.push(
      "  2. P1 阶段调用 `eda_pcb_floorplan_draft` + `eda_pcb_workorder_reconcile` 生成并校验零重叠、零抢件互斥工单，确认后 `eda_pcb_save_floorplan` 锁单；",
    );
    lines.push(
      "  3. P3 阶段调用 `eda_pcb_load_module_digests` 与 `eda_pcb_trunk_route_preview` 核查跨模组干线走廊，若发现出口受阻明确指出需回派的 `module_id`。",
    );
  } else {
    lines.push("【V4 PCB 阶段派发】整板终审与经验回写（角色：pcb_review）");
    lines.push("- 标准作业流：");
    lines.push("  1. 先调用 `eda_agent_whoami` 与 `eda_pcb_gate` 确认进入 P4 终审门禁；");
    lines.push(
      "  2. 调用 `eda_pcb_full_audit` 汇总全板 DRC/DFM 与跨模组摘要，并核验嘉立创官方 PCB DRC 结果；",
    );
    lines.push(
      "  3. 调用 `record_lesson_feedback` 完成经验库反馈闭环；如需返工，仅通过 `eda_pcb_gate` 提交待用户勾选确认的回派清单，严禁静默自动回派。",
    );
  }
  if (opts.brief?.trim()) {
    lines.push(`- 主会话补充指令：\n  ${opts.brief.trim()}`);
  }
  return lines.join("\n");
}

function buildDispatchBrief(
  task: PlanTask,
  role: "selection" | "script",
  brief?: string,
  targetPage?: string,
  pageProvisioned?: {
    action?: string;
    pageName?: string;
    pageUuid?: string;
    requestedName?: string;
    renameWarning?: string;
  } | null,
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
    if (targetPage?.trim()) {
      const provNote =
        pageProvisioned?.action === "created"
          ? "（服务端已自动新建该空白图页）"
          : pageProvisioned?.action === "renamed_blank"
            ? "（服务端已自动复用空白默认页并改名）"
            : pageProvisioned?.action === "reused"
              ? "（服务端已确认该图页就绪）"
              : pageProvisioned?.action === "reused_blank_unrenamed" ||
                  pageProvisioned?.action === "created_unrenamed"
                ? `（嘉立创 EDA 暂未接受改名为 "${pageProvisioned.requestedName ?? ""}"，服务端已直接为你绑定真实存在的空白专属页 "${targetPage.trim()}"，直接在此页施工即可，无需反复改名或新建页）`
                : "";
      lines.push(`- 专属隔离图页（已底层强绑定 EDA_TARGET_PAGE，严禁越界修改其他模块页面；支持多页并行施工）${provNote}：`);
      lines.push(
        `  - target_page: ${targetPage.trim()}${pageProvisioned?.pageUuid ? ` (uuid=${pageProvisioned.pageUuid})` : ""}`,
      );
      if (task.canvas_region) {
        const r = task.canvas_region;
        lines.push(`  - 软性方位提示（仅作粗略参考，以 preview_only 返回的 suggested_start / canvas_occupancy 为准自由舒展）: 约 (${r.x}, ${r.y}) 附近`);
      }
    } else if (task.canvas_region) {
      const r = task.canvas_region;
      lines.push("- 目标页与空间提示（底线是绝不与已有模块重叠且留白 >= 220；当前页不够宽敞直接新建图页 `create_page`）：");
      lines.push(`  - 软性方位提示（以 preview_only 返回的 suggested_start / canvas_occupancy 为准自由舒展）: 约 (${r.x}, ${r.y}) 附近`);
    } else {
      lines.push("- 画布空间原则：直接以 `preview_only` 返回的 `suggested_start` / `occupied_bbox` 留白 >= 220 自由舒展；页满直接 `eda_sch_edit(action=\"create_page\")` 新建原理图页，整页版面后续交 `audit` 重排。");
    }
    lines.push("- 施工节奏（防过度思考 & 反屎山连线）：先跑一次 `preview_only=true`，本轮只规划并落笔第 1 个微子块（2~5 颗）→ 立刻连线，严禁脑算全模块坐标；同页信号优先物理导线直连、克制网络标签（禁止悬空短线天线，已直连的局部内部节点无需贴网名）；上拉电阻竖放节点正上方挂朝上电源；批量合并 `edit`/`connect` 调用。");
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

async function appendDispatchRecall(
  dispatchPrompt: string,
  stage: SubsessionDispatchRole,
  query: string,
): Promise<string> {
  const cleanQuery = query.trim();
  if (!cleanQuery) return dispatchPrompt;
  try {
    const endpoint = `${getDaemonUrl()}/api/knowledge/dispatch-recall`;
    let recallRes = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: cleanQuery, stage }),
      signal: AbortSignal.timeout(15000),
    });
    // Graceful fallback when daemon stage allowlist covers SCH stages only:
    // retry without stage filter so PCB dispatches still receive dual-RAG hints.
    if (recallRes.status === 400 && isPcbSubsessionRole(stage)) {
      recallRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: cleanQuery }),
        signal: AbortSignal.timeout(15000),
      });
    }
    if (!recallRes.ok) return dispatchPrompt;
    const recalled = (await recallRes.json()) as {
      parts?: Array<{
        lcsc_id: string;
        mpn: string;
        brand?: string;
        pkg?: string;
        library_type?: string;
        trust_level: string;
        summary?: string;
        notes?: string;
      }>;
      modules?: Array<{
        module_id: string;
        title: string;
        trust_level: string;
        summary: string;
        key_tradeoffs?: string;
      }>;
      lessons?: Array<{
        lesson_id: string;
        kind?: "guideline" | "pitfall";
        title: string;
        severity: string;
        scenario?: string;
        pitfall?: string;
        remedy?: string;
        body?: string;
      }>;
    };
    const extraBlocks: string[] = [];
    if (stage === "selection" && Array.isArray(recalled.parts) && recalled.parts.length > 0) {
      extraBlocks.push(
        "【本工程已验证私藏物料（可直接复用并调 search_parts(lcsc_ids=[...]) 核验实时库存）】",
        ...recalled.parts.map(
          (p) =>
            `- ${p.lcsc_id} (${p.trust_level}${p.library_type && p.library_type !== "unknown" ? `/${p.library_type}` : ""}) ${p.mpn}${p.pkg ? ` [${p.pkg}]` : ""}${p.summary ? ` — ${p.summary}` : ""}${p.notes ? `（备注：${p.notes.slice(0, 120)}）` : ""}`,
        ),
      );
    }
    if (stage === "selection" && Array.isArray(recalled.modules) && recalled.modules.length > 0) {
      extraBlocks.push(
        "【参考已验证子电路模块（可直接 instantiate_subcircuit 实例化并自动验实时库存）】",
        ...recalled.modules.map(
          (m) =>
            `- ${m.module_id} (${m.trust_level})：${m.title} — ${m.summary}${m.key_tradeoffs ? `（取舍：${m.key_tradeoffs}）` : ""}`,
        ),
      );
    }
    const lessons = Array.isArray(recalled.lessons) ? recalled.lessons : [];
    const guidelines = lessons.filter((l) => l.kind === "guideline");
    const pitfalls = lessons.filter((l) => l.kind !== "guideline");
    if (guidelines.length > 0) {
      extraBlocks.push(
        "【本阶段动态召回的工程规范卡（需全文可调用 search_design_lessons(lesson_id=...)）】",
        ...guidelines.map((g) => {
          const bodyText = (g.body ?? "").trim();
          const preview =
            bodyText.length > 650
              ? `${bodyText.slice(0, 650).trim()}…（完整规范请调 search_design_lessons(lesson_id="${g.lesson_id}")）`
              : bodyText;
          return `### [${g.lesson_id}] ${g.title}${g.scenario ? `\n适用场景：${g.scenario}` : ""}${preview ? `\n${preview}` : ""}`;
        }),
      );
    }
    if (pitfalls.length > 0) {
      extraBlocks.push(
        "【本场景高频避坑提醒】",
        ...pitfalls.map(
          (l) => `- [${l.severity}] ${l.title}：${l.pitfall ?? ""} → ${l.remedy ?? ""}`,
        ),
      );
    }
    if (extraBlocks.length > 0) {
      return `${dispatchPrompt}\n\n${extraBlocks.join("\n")}`;
    }
  } catch {
    // 知识库召回失败不影响正常派发
  }
  return dispatchPrompt;
}

export async function POST(req: Request) {
  try {
    const body = await readJson<{
      action?: "dispatch" | "status" | "message" | "lock" | "notify_parent";
      parent_session_id?: string;
      cwd?: string;
      task_id?: string;
      module_id?: string;
      dispatch_epoch?: number;
      identity?: PcbGateIdentityInput;
      region_box?: PcbRegionBoxLike;
      refs?: string[];
      role?: SubsessionDispatchRole | string;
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
      gate_action?: string;
      gate_phase?: string;
      pending_modules?: Array<{ moduleId: string; status?: string; dispatchEpoch?: number; archetype?: string }>;
      blocked_modules?: string[];
      dispatch_queue?: Array<{ id?: string; targetStage?: string; moduleId?: string; reason?: string }>;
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
      const role = normalizeDispatchRole(body.role);
      if (!cwd) {
        return ok({ ok: false, error: "dispatch 缺少工作目录 cwd" }, { status: 400 });
      }

      // Dedicated V4 PCB stage dispatch path (pcb_handoff / pcb_floorplan / pcb_layout / pcb_review)
      if (isPcbSubsessionRole(role)) {
        const requestedModuleId = body.module_id?.trim() || taskId || "";
        if (role === "pcb_layout" && !requestedModuleId) {
          return ok(
            {
              ok: false,
              error: 'pcb_layout 派发必须提供 module_id（或 task_id）以绑定 V4 局部工单范围',
            },
            { status: 400 },
          );
        }

        const explicitEpoch =
          typeof body.dispatch_epoch === "number" &&
          Number.isFinite(body.dispatch_epoch) &&
          body.dispatch_epoch > 0
            ? Math.floor(body.dispatch_epoch)
            : undefined;

        let gateStatus: PcbGateStatusSnapshot | null = null;
        if (body.identity && typeof body.identity === "object") {
          gateStatus = await fetchDaemonPcbGateStatus({
            workspacePath: cwd,
            ...body.identity,
          });
        }

        const matchedGateModule =
          role === "pcb_layout" && requestedModuleId
            ? gateStatus?.modules.find((m) => m.moduleId === requestedModuleId)
            : undefined;

        const resolvedEpoch =
          explicitEpoch ??
          (typeof matchedGateModule?.dispatchEpoch === "number" &&
          matchedGateModule.dispatchEpoch > 0
            ? Math.floor(matchedGateModule.dispatchEpoch)
            : undefined);
        const lockedRegionBox =
          matchedGateModule?.regionBoxMm ??
          matchedGateModule?.regionBox ??
          body.region_box ??
          null;
        const lockedRefs =
          Array.isArray(matchedGateModule?.refs) && matchedGateModule.refs.length > 0
            ? matchedGateModule.refs
            : Array.isArray(body.refs)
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
            : `[${pcbRoleTag[role]}] ${requestedModuleId || (role === "pcb_handoff" ? "交接建档" : role === "pcb_floorplan" ? "整板规划" : "终审调优")}`;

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
            dispatchEpoch: resolvedEpoch ?? null,
          });
        }

        let dispatchPrompt = buildPcbDispatchBrief(role, {
          moduleId: requestedModuleId || undefined,
          dispatchEpoch: resolvedEpoch,
          regionBox: lockedRegionBox,
          refs: lockedRefs,
          archetype: matchedGateModule?.archetype ?? matchedGateModule?.subType,
          gatePhase: gateStatus?.phase,
          brief: body.brief,
        });

        const pcbRecallQuery = [
          role,
          requestedModuleId,
          matchedGateModule?.archetype ?? matchedGateModule?.subType,
          ...lockedRefs.slice(0, 8),
          body.brief,
        ]
          .filter(Boolean)
          .join(" ");
        dispatchPrompt = await appendDispatchRecall(dispatchPrompt, role, pcbRecallQuery);

        const ctx = parentSessionId
          ? { source: "supervisor" as const, fromSessionId: parentSessionId, chain: [parentSessionId] }
          : { source: "ui" as const, chain: [] };

        await control.sessions.prompt(created.session.id, { message: dispatchPrompt }, ctx);

        return ok({
          ok: true,
          action: "dispatch",
          role,
          ...(requestedModuleId ? { module_id: requestedModuleId } : {}),
          ...(resolvedEpoch ? { dispatch_epoch: resolvedEpoch } : {}),
          ...(gateStatus?.phase ? { gate_phase: gateStatus.phase } : {}),
          ...(lockedRefs.length > 0 ? { locked_refs: lockedRefs } : {}),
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

        let dispatchPrompt = buildAuditDispatchBrief(auditScope, targetPage, body.brief);
        const auditRecallQuery = [label, targetPage, body.brief].filter(Boolean).join(" ");
        dispatchPrompt = await appendDispatchRecall(dispatchPrompt, "audit", auditRecallQuery);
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
        if (
          task.status !== "selection_locked" &&
          task.status !== "selection_review" &&
          task.status !== "completed"
        ) {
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

      // Schematic "worktree" auto-provisioning: when dispatching a script subsession with target_page,
      // automatically create/reuse/rename-blank that schematic page BEFORE spawning the child agent,
      // and bind EDA_TARGET_PAGE permanently to the child session so it can never draw onto another module's sheet!
      let boundTargetPage: string | null = null;
      let pageProvisioned: {
        action?: string;
        pageName?: string;
        pageUuid?: string;
        requestedName?: string;
        renameWarning?: string;
      } | null = null;
      let pageProvisionWarning: string | null = null;
      if (role === "script" && body.target_page?.trim()) {
        const reqPage = body.target_page.trim();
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

      const roleTag = role === "selection" ? "选型" : "脚本";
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

      const nextStatus: PlanTask["status"] = role === "selection" ? "selecting" : "scripting";
      await updateDaemonTaskStatus(cwd, task.id, nextStatus);

      let dispatchPrompt = buildDispatchBrief(
        task,
        role,
        body.brief,
        boundTargetPage ?? body.target_page,
        pageProvisioned,
      );

      // 挂载点 ①：派发 selection / script 任务书时走统一向量+Reranker 阈值闸动态召回（未达阈值注入 0 条）
      if (role === "selection" || role === "script") {
        const recallQuery = [task.title, ...(task.in_scope ?? []), body.brief]
          .filter(Boolean)
          .join(" ");
        dispatchPrompt = await appendDispatchRecall(dispatchPrompt, role, recallQuery);
      }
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
          (r.agentRole === "selection" ||
            r.agentRole === "script" ||
            r.agentRole === "audit" ||
            r.agentRole === "pcb_handoff" ||
            r.agentRole === "pcb_floorplan" ||
            r.agentRole === "pcb_layout" ||
            r.agentRole === "pcb_review"),
      );

      const procList = (await control.processes.list()).processes;
      const procStates = sessionProcessStates(procList);
      const plan = cwd ? await fetchDaemonPlan(cwd) : null;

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

          return {
            session_id: r.id,
            name: r.name,
            role: r.agentRole,
            task_id: inferredTaskId ?? null,
            ...(scope?.moduleId ? { module_id: scope.moduleId } : {}),
            ...(scope?.dispatchEpoch ? { dispatch_epoch: scope.dispatchEpoch } : {}),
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
      const rawRole = typeof body.role === "string" ? body.role.trim().toLowerCase() : "";
      const role =
        rawRole === "script" ||
        rawRole === "audit" ||
        rawRole === "selection" ||
        rawRole === "pcb_handoff" ||
        rawRole === "pcb_floorplan" ||
        rawRole === "pcb_layout" ||
        rawRole === "pcb_review"
          ? rawRole
          : "selection";
      const isPcbRole =
        role === "pcb_handoff" ||
        role === "pcb_floorplan" ||
        role === "pcb_layout" ||
        role === "pcb_review";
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
        (role === "selection" || role === "script") && effectiveCwd
          ? await fetchDaemonModule(effectiveCwd, taskId)
          : null;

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
        gateAction: typeof body.gate_action === "string" ? body.gate_action.trim() : undefined,
        gatePhase: typeof body.gate_phase === "string" ? body.gate_phase.trim() : undefined,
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
