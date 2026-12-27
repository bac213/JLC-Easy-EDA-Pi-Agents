import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { control } from "@/lib/control";
import { getDb } from "@/lib/db";
import { sessions as sessionsTable, settings as settingsTable } from "@/lib/db/schema";
import { mapControlError, ok, readJson } from "@/lib/api";
import {
  normalizePcbRole,
  sessionProcessStates,
  type PcbSessionRole,
} from "@/lib/control/types";
import {
  cancelAllPendingDialogs,
  clearSessionIdentityScope,
  getPendingDialogs,
  getSessionIdentityScope,
  setSessionIdentityScope,
  stopProcess,
} from "@/lib/pi/manager";
import { resolveControlSecret } from "@/lib/pi/identityClient";
import { normalizeAgentRole } from "@/lib/pi/roles";
import { cancelParentWakeup, scheduleParentWakeup } from "@/lib/eda/subsessionCallback";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normCwdPath(p: string): string {
  const clean = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

function buildDaemonInternalHeaders(json = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (json) headers["Content-Type"] = "application/json";
  const secret = resolveControlSecret();
  if (secret) {
    headers["x-eda-caller"] = "human_ui";
    headers["x-eda-control-secret"] = secret;
  }
  return headers;
}

function handoffInFlightMap(): Map<string, boolean> {
  const g = globalThis as typeof globalThis & { __pinionPcbHandoffInFlight?: Map<string, boolean> };
  if (!g.__pinionPcbHandoffInFlight) {
    g.__pinionPcbHandoffInFlight = new Map();
  }
  return g.__pinionPcbHandoffInFlight;
}

const CLOSED_SUBSESSIONS_SETTINGS_KEY = "eda_closed_subsessions_v1";

interface ClosedSubsessionRecord {
  closed: true;
  closedAt: string;
  reason?: string;
  closedBy?: string | null;
}

function readClosedSubsessions(
  db: Awaited<ReturnType<typeof getDb>>,
): Record<string, ClosedSubsessionRecord> {
  const row = db
    .select()
    .from(settingsTable)
    .where(eq(settingsTable.key, CLOSED_SUBSESSIONS_SETTINGS_KEY))
    .get();
  if (!row?.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, ClosedSubsessionRecord>;
  } catch {
    return {};
  }
}

function writeClosedSubsessions(
  db: Awaited<ReturnType<typeof getDb>>,
  map: Record<string, ClosedSubsessionRecord>,
): void {
  const entries = Object.entries(map);
  const pruned =
    entries.length > 500
      ? Object.fromEntries(
          entries
            .sort(([, a], [, b]) => (b.closedAt || "").localeCompare(a.closedAt || ""))
            .slice(0, 500),
        )
      : map;
  const value = JSON.stringify(pruned);
  db.insert(settingsTable)
    .values({ key: CLOSED_SUBSESSIONS_SETTINGS_KEY, value })
    .onConflictDoUpdate({ target: settingsTable.key, set: { value } })
    .run();
}

function getDaemonUrl(): string {
  return (process.env.EDA_DAEMON_URL?.trim() || "http://127.0.0.1:49620").replace(/\/+$/, "");
}

type SubsessionDispatchRole = "selection" | "library" | "script" | "audit" | PcbSessionRole;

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
  if (clean === "library") return "library";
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
  target_page?: string;
  canvas_region?: { x: number; y: number; width: number; height: number };
}

interface PlanYaml {
  project: string;
  version: number;
  tasks: PlanTask[];
}

interface NeedsBuildSpecSummary {
  ref: string;
  part?: string;
  pkg?: string;
  category?: string;
  mpn?: string;
  datasheet_path?: string;
  pinout_page?: number;
  land_pattern_page?: number;
  source_note?: string;
  pins?: Record<string, string>;
  note?: string;
}

interface ModuleArtifactSummary {
  ok: boolean;
  exists: boolean;
  circuit_yaml_path?: string;
  design_md_path?: string;
  stats?: { components: number; dnp_components: number; nets: number; ports: number };
  plan_changes?: string[];
  ports?: string[];
  needs_build_refs?: string[];
  custom_built_refs?: string[];
  needs_build_specs?: NeedsBuildSpecSummary[];
  error?: string;
}

const SELECTION_ACTIVE_STATUSES = new Set(["selecting", "waiting_user", "selection_review"]);
const LOCKED_OR_LATER = new Set(["selection_locked", "scripting", "completed"]);

declare global {
  var __pinionScriptDispatchInFlight: Map<string, string> | undefined;
}

function scriptDispatchLockMap(): Map<string, string> {
  if (!globalThis.__pinionScriptDispatchInFlight) {
    globalThis.__pinionScriptDispatchInFlight = new Map();
  }
  return globalThis.__pinionScriptDispatchInFlight;
}

async function countFileLinesSafe(filePath?: string | null): Promise<number | undefined> {
  if (!filePath?.trim()) return undefined;
  try {
    const content = await fs.readFile(filePath, "utf8");
    if (!content) return 0;
    return content.split(/\r?\n/).length;
  } catch {
    return undefined;
  }
}

async function fetchDaemonPlan(cwd: string): Promise<PlanYaml | null> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/workflow/plan?cwd=${encodeURIComponent(cwd)}`, {
      headers: buildDaemonInternalHeaders(false),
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
      { headers: buildDaemonInternalHeaders(false), signal: AbortSignal.timeout(5000) },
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
      headers: buildDaemonInternalHeaders(true),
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
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ action: "status", identity }),
      signal: AbortSignal.timeout(3000),
    });
    const parsedFirst = await parseResponse(first);
    if (parsedFirst) return parsedFirst;

    // Fallback for daemon versions where POST /api/eda/pcb/gate/status returns snapshot when action is omitted
    const second = await fetch(url, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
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
  pageConfig?: {
    applied: boolean;
    page_size?: string;
    width?: number;
    height?: number;
    show_title_block?: boolean;
    warning?: string;
  };
  error?: string;
}> {
  try {
    const res = await fetch(`${getDaemonUrl()}/api/eda/sch/ensure-page`, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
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
      pageConfig?: {
        applied: boolean;
        page_size?: string;
        width?: number;
        height?: number;
        show_title_block?: boolean;
        warning?: string;
      };
      error?: string;
    };
    return {
      ok: Boolean(res.ok && data.ok),
      action: data.action,
      pageName: data.pageName,
      pageUuid: data.pageUuid,
      requestedName: data.requestedName,
      renameWarning: data.renameWarning,
      pageConfig: data.pageConfig,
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
  pageTaskIds?: string[],
): string {
  const lines: string[] = [];
  const scopeDesc =
    auditScope === "project"
      ? "全工程整体审计与 PCB 交接建档（S4，跨全部分页，含 `.eda-agent/pcb-brief.yaml`）"
      : `单页完工整理与审计${targetPage?.trim() ? `（目标页：${targetPage.trim()}）` : "（当前打开页）"}`;
  lines.push(`【派发任务】原理图审计：${scopeDesc}`);
  if (auditScope === "page" && pageTaskIds && pageTaskIds.length > 0) {
    lines.push(`- 关联任务 ID（submit_artifact 必填）：${pageTaskIds.join(", ")}`);
  }
  if (targetPage?.trim()) {
    lines.push(`- 目标图页：${targetPage.trim()}`);
  }
  if (brief?.trim()) {
    lines.push(`- 补充关注点：\n  ${brief.trim()}`);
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
    stagedId?: string;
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
    lines.push(`【PCB 局部成块】模块：${modId}（纯沙盒 \`eda_pcb_block_build\`，写入绑定 \`block_id="${modId}"\`）`);
    if (opts.refs && opts.refs.length > 0) {
      lines.push(`- 器件清单 (${opts.refs.length})：${opts.refs.join(", ")}`);
    }
    lines.push("- 完成后简洁汇报最终尺寸、`fill_ratio`、四向出线口、预览布线与 `Micro-Judge` 结论并结束本轮。");
  } else if (role === "pcb_handoff") {
    lines.push("【PCB 交接建档】请扫描并落盘 `.eda-agent/pcb-brief.yaml`。");
  } else if (role === "pcb_floorplan") {
    lines.push("【PCB 编排接棒】请直接接管本工程 PCB 阶段（查览/同步实板 → 局部成块 → 定板框与宏观拼板 → 移交 `pcb_review` 终审落盘）。");
  } else {
    lines.push("【PCB 终审与落盘】");
    if (opts.stagedId) {
      lines.push(`- 待审沙箱暂存单 (staged_id)：${opts.stagedId}`);
    }
    lines.push("- 请先调 `eda_pcb_patch(action=\"review_staged\")` 核验原理图一致性、物理底线与人工锁，通过后按授权落盘并完成实板收口验收。");
  }
  if (opts.brief?.trim()) {
    lines.push(`- 补充要求：\n  ${opts.brief.trim()}`);
  }
  return lines.join("\n");
}

async function summarizeWorkspaceRefOccupancy(
  cwd: string,
  excludeTaskId?: string,
): Promise<string | null> {
  const modsDir = path.join(cwd, ".eda-agent", "modules");
  let entries: string[];
  try {
    entries = await fs.readdir(modsDir);
  } catch {
    return null;
  }
  const maxByPrefix = new Map<string, number>();
  const excludeNorm = excludeTaskId?.trim().toLowerCase();
  for (const name of entries) {
    if (excludeNorm && name.toLowerCase() === excludeNorm) continue;
    try {
      const text = await fs.readFile(path.join(modsDir, name, "circuit.yaml"), "utf8");
      for (const line of text.split(/\r?\n/)) {
        const m = /^\s*-\s*ref:\s*["']?([A-Za-z]+)(\d+)["']?\s*$/.exec(line);
        if (!m) continue;
        const prefix = m[1].toUpperCase();
        const num = Number(m[2]);
        if (Number.isFinite(num) && num > (maxByPrefix.get(prefix) ?? 0)) {
          maxByPrefix.set(prefix, num);
        }
      }
    } catch {
      // ignore missing/incomplete module dirs
    }
  }
  if (maxByPrefix.size === 0) return null;
  const order = ["U", "J", "R", "C", "L", "D", "Q", "F", "FB", "Y", "SW", "TP"];
  const prefixes = Array.from(maxByPrefix.keys()).sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b);
  });
  const usedSummary = prefixes.map((p) => `${p}1~${p}${maxByPrefix.get(p)}`).join("、");
  const nextSummary = prefixes.map((p) => `${p}${(maxByPrefix.get(p) ?? 0) + 1}`).join("、");
  return `已有模块位号占用（${usedSummary}）→ 本模块请从 ${nextSummary} 起连续顺延编号（新前缀从 1 起，严禁跨页重号，勿使用 100/200/300 百位段跳号）`;
}

function buildLibraryDispatchBrief(
  task: PlanTask,
  mod: ModuleArtifactSummary,
  brief?: string,
): string {
  const lines: string[] = [];
  lines.push(`【派发任务】${task.id}：${task.title}（角色：S2.5 器件与封装建库专员）`);
  lines.push(`- 目标模块蓝图：.eda-agent/modules/${task.id}/circuit.yaml`);
  if (mod.design_md_path) {
    lines.push(`- 设计说明参考：.eda-agent/modules/${task.id}/design.md`);
  }
  const specs = mod.needs_build_specs ?? [];
  if (specs.length > 0) {
    lines.push(`- 本次待建工程库器件清单（共 ${specs.length} 颗）：`);
    for (const s of specs) {
      const meta: string[] = [];
      if (s.part || s.mpn) meta.push(`型号=${s.mpn || s.part}`);
      if (s.pkg) meta.push(`封装=${s.pkg}`);
      if (s.category) meta.push(`类别=${s.category}`);
      if (s.datasheet_path) meta.push(`手册=${s.datasheet_path}${s.pinout_page ? ` (Pinout p.${s.pinout_page})` : ""}${s.land_pattern_page ? ` (Land p.${s.land_pattern_page})` : ""}`);
      if (s.source_note) meta.push(`来源=${s.source_note}`);
      lines.push(`  - **${s.ref}**：${meta.join(" · ") || "见 circuit.yaml"}`);
      if (s.pins && Object.keys(s.pins).length > 0) {
        const pinPreview = Object.entries(s.pins)
          .slice(0, 16)
          .map(([k, v]) => `${k}:${v}`)
          .join(", ");
        lines.push(`    - 蓝图引脚声明：${pinPreview}${Object.keys(s.pins).length > 16 ? " ..." : ""}`);
      }
      if (s.note) lines.push(`    - 备注：${s.note}`);
    }
  } else if (mod.needs_build_refs && mod.needs_build_refs.length > 0) {
    lines.push(`- 待建库位号：${mod.needs_build_refs.join(", ")}（请 read circuit.yaml 获取完整引脚与手册路径）`);
  }
  if (brief?.trim()) {
    lines.push(`- 主会话补充说明：\n  ${brief.trim()}`);
  }
  lines.push("- 交付契约：");
  lines.push("  1. A 类 IC/连接器必须核实原厂 PDF 手册（`fetch_datasheet` + `mcp__pdf_reader__read/inspect`），全网缺 PDF 直接 `ask_user` 绝不盲编尺寸；B 类淘宝模块走 `web_search(mode=\"module\")` 取富摘要/开源 Wiki 规格；");
  lines.push("  2. 封装遵循三级降级：先 `eda_lib_search_footprint` 查系统标准封装复用（Tier 1）→ 再考虑 17 类原生 IPC 向导（Tier 2，全毫米）→ 最后自定义毫米封装（Tier 3）；");
  lines.push("  3. 每颗建完立刻目视核对返回的 `symbol.png` 与 `footprint.png`：Tier 1/2 全过直接通过，Tier 3 / B 类淘宝模块发 `ask_user` 给用户 5 秒确认；");
  lines.push(
    `  4. 全部建完后调用 \`eda_lib_complete_module(task_id="${task.id}", built_devices=[...], summary="...")\` 原子回填 UUID 至 circuit.yaml 并自动唤醒主会话进入 S3 施工。`,
  );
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
  refOccupancyHint?: string | null,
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
    if (refOccupancyHint) {
      lines.push(`- 全局位号顺延提示（防跨页撞号）：${refOccupancyHint}`);
    } else {
      lines.push("- 位号与标称值规范：按标准短位号从 1 起连续编号（`U1/R1/C1/J1...`，勿用 `100/200/300` 百位段）；阻容 `value` 仅填纯标称值（如 `100nF`、`10k`），耐压/介质/精度写进 `note`。");
    }
    if (brief?.trim()) {
      lines.push(`- 主会话补充约束：\n  ${brief.trim()}`);
    }
    lines.push("- 交付契约：");
    lines.push("  1. 发现方案硬伤、缺货或需工程取舍时，直接调 `ask_user` 请用户拍板，并写入 `plan_changes`；");
    lines.push(
      `  2. 先用 \`submit_artifact(task_id="${task.id}", circuit_yaml=..., design_md=..., finalize=false)\` 暂存规范蓝图，再调用 \`eda_sch_electrical_verify(taskId="${task.id}", checks=[...])\` 完成关键子电路最坏角物理验算（无 FAIL；晋级 \`verified\` 需 PASS）；`,
    );
    lines.push(
      `  3. 验算通过后，**无需重复传一遍未改动的 \`circuit_yaml\`**，直接调 \`submit_artifact(task_id="${task.id}", summary, finalize=true, electrical_report=...)\` 完成最终校验与落盘；`,
    );
    lines.push("  4. 最终回复给出克制摘要：核心器件与基础库状态、电气验算结果、对外端口、plan_changes 与注意事项。");
  } else {
    lines.push(`【派发任务】${task.id}：${task.title}（角色：脚本施工）`);
    lines.push("- 绑定蓝图由预览自动读取，特殊约束按需查看，禁止擅自改料。");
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
      lines.push(`- 专属隔离图页（已底层强绑定 EDA_TARGET_PAGE，严禁越界修改其他模块页面；新建/空白页默认配置为 A3 且关闭明细表，如需调大图幅/开关边框或明细表可直接调用 \`eda_sch_edit(action="update_page", page_properties={...})\`）${provNote}：`);
      lines.push(
        `  - target_page: ${targetPage.trim()}${pageProvisioned?.pageUuid ? ` (uuid=${pageProvisioned.pageUuid})` : ""}`,
      );
      if (task.canvas_region) {
        const r = task.canvas_region;
        lines.push(`  - 软性方位提示（仅作粗略参考，以 preview_only 返回的 suggested_start / canvas_occupancy 为准自由舒展）: 约 (${r.x}, ${r.y}) 附近`);
      }
    } else if (task.canvas_region) {
      const r = task.canvas_region;
      lines.push("- 目标页与空间提示（底线是绝不与已有模块重叠且留白 >= 220；当前页不够宽敞优先 `eda_sch_edit(action=\"update_page\")` 放大图幅，仅确需拆独立子模块时再 `create_page`）：");
      lines.push(`  - 软性方位提示（以 preview_only 返回的 suggested_start / canvas_occupancy 为准自由舒展）: 约 (${r.x}, ${r.y}) 附近`);
    } else {
      lines.push("- 画布空间原则：以 `preview_only` 返回的 `suggested_start` / `canvas_occupancy` 留白 >= 220 自由舒展；空间偏紧优先用 `eda_sch_edit(action=\"update_page\", page_properties={ page_size: \"A3\"|\"A2\", show_title_block: false })` 放大本页图幅（勿随意新建计划外分页），整页版面后续交 `audit` 重排。");
    }
    lines.push("- 新任务先调 `eda_sch_place(preview_only=true, direct_nets=[...明确要求物理直连的内部网名])`。恢复时先查 `eda_sch_place(block_action='status')`。只执行最新 block.next，place 用 block_action='place' 加 block_id，connect 按 wiring 连线，flags/ports 按器件分组，跳过 deferred_nets。推进前自动复查已施工块的网表和物理连通性。review 按 electrical_issues 局部修复，用 block_action='reviewed' 加 block_id 复验，勿整批重画。verify 再做整页自检。未返回 block 时核实现场，按功能小批补画。");
    if (brief?.trim()) {
      lines.push(`- 主会话补充约束：\n  ${brief.trim()}`);
    }
    lines.push("- 交付契约：");
    lines.push("  1. 严格按 `circuit.yaml` 放置与连线，直接消费 `eda_sch_place` 返回的精确引脚坐标；电源符朝上、常规 GND 朝下（顶部边缘脚或干线上方竖放器件允许朝上 `180°` GND）；");
    lines.push("  2. 模块全部摆完连好线后，在空间允许时用 `eda_sch_place(region_box={auto_fit:true, refs:[...本模块全部位号], title, description})` 加上中文标题/简述模块外框（仅型号/位号/网络名/封装与单位保留英文）；");
    lines.push("  3. 若器件库符号引脚或 UUID 与蓝图不符，立刻调 `ask_user` 停机询问；");
    lines.push(
      `  4. 完工后跑 \`eda_render_schematic\` + \`eda_netlist_query(refresh=true)\` + \`eda_drc_check\`（核对本页 \`target_page_passed: true\`，他页未施工错误忽略）自检，调 \`submit_artifact(task_id="${task.id}", summary, design_md=...)\` 交卷。`,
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
    // Normalize pcb_* subsession roles to canonical "pcb" lesson stage so daemon never 400s
    // or falls back to unfiltered recall that leaks SCH-only lessons into PCB prompts!
    const recallStage = isPcbSubsessionRole(stage) ? "pcb" : stage;
    const recallRes = await fetch(endpoint, {
      method: "POST",
      headers: buildDaemonInternalHeaders(true),
      body: JSON.stringify({ query: cleanQuery, stage: recallStage }),
      signal: AbortSignal.timeout(15000),
    });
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
      action?: "dispatch" | "handoff_to_pcb" | "status" | "message" | "lock" | "notify_parent" | "close";
      parent_session_id?: string;
      cwd?: string;
      task_id?: string;
      module_id?: string;
      dispatch_epoch?: number;
      staged_id?: string;
      identity?: PcbGateIdentityInput;
      region_box?: PcbRegionBoxLike;
      refs?: string[];
      role?: SubsessionDispatchRole | string;
      audit_scope?: "page" | "project";
      brief?: string;
      target_page?: string;
      rework?: boolean;
      session_id?: string;
      reason?: string;
      force?: boolean;
      include_closed?: boolean;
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
        { ok: false, error: "缺少 action（支持 dispatch / handoff_to_pcb / status / message / lock / close）" },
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

    // Peer handoff: SCH Orchestrator -> independent top-level PCB Orchestrator (`pcb_floorplan`, parentSessionId = null, designDomain = "pcb")
    const isHandoffToPcb =
      action === "handoff_to_pcb" ||
      (action === "dispatch" &&
        normalizeDispatchRole(body.role) === "pcb_floorplan" &&
        callerRole !== "pcb_floorplan");

    if (isHandoffToPcb) {
      if (callerRole === "pcb_floorplan") {
        return ok(
          {
            ok: false,
            code: "self_handoff_forbidden",
            error: "当前会话本身就是顶层 PCB 编排主脑，无需再次拉起 pcb_floorplan；请直接在本会话推进板框/基础属性、局部成块、宏观非矩形拼板或派发 pcb_layout / pcb_review。",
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
          note: "已在侧边栏「PCB」分组下启动同档独立顶层「PCB 编排」主会话接棒（由其与用户协商板框、统筹 Block-First 局部成块、宏观非矩形拼板并移交 pcb_review 终审落盘）。SCH 编排已完成全部原理图阶段职责，请向用户简洁汇报交付成果并提示切换至「PCB 编排」会话继续，随后干净退场。",
        });
      } finally {
        inFlight.delete(handoffKey);
      }
    }

    if (action === "dispatch") {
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
                error: `PCB 编排主脑无权派发 ${role} 角色；仅允许派发 pcb_layout、pcb_review（或外部手绘图缺 pcb-brief.yaml 时派发全工程 audit）。`,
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
          if (role === "pcb_layout" || role === "pcb_review") {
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

      // Dedicated V4 PCB stage dispatch path (pcb_floorplan / pcb_layout / pcb_review; legacy pcb_handoff superseded by S4 audit)
      if (isPcbSubsessionRole(role)) {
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
      let pageProvisioned: {
        action?: string;
        pageName?: string;
        pageUuid?: string;
        requestedName?: string;
        renameWarning?: string;
      } | null = null;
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

    if (action === "status") {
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
            r.agentRole === "pcb_review"),
      );
      const closedCount = allChildRows.filter((r) => Boolean(closedMap[r.id]?.closed)).length;
      const childRows = includeClosed
        ? allChildRows
        : allChildRows.filter((r) => !closedMap[r.id]?.closed);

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
        plan_tasks: (plan?.tasks ?? []).map((t) => ({
          id: t.id,
          title: t.title,
          status: t.status,
          ...(t.target_page ? { target_page: t.target_page } : {}),
          depends_on: t.depends_on,
        })),
        subsessions,
        ...(closedCount > 0 ? { closed_count: closedCount } : {}),
        ...(statusHint ? { hint: statusHint } : {}),
      });
    }

    if (action === "close") {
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

    if (action === "message") {
      const sessionId = body.session_id?.trim() || "";
      const prompt = body.prompt?.trim() || body.brief?.trim() || "";
      if (!sessionId || !prompt) {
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
      if (!isHumanUi && parentSessionId) {
        const targetRow = db
          .select({ id: sessionsTable.id, parentSessionId: sessionsTable.parentSessionId })
          .from(sessionsTable)
          .where(eq(sessionsTable.id, sessionId))
          .get();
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
        note: "已向子会话发送指令（若子会话正忙将自动以 steer 介入）。子会话完成本轮交付后会自动回调唤醒你，请先结束本轮不要轮询。",
      });
    }

    if (action === "notify_parent") {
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

    return ok({ ok: false, error: `未知 action: ${action}` }, { status: 400 });
  } catch (err) {
    return mapControlError(err);
  }
}
