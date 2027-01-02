import fs from "node:fs/promises";
import path from "node:path";
import type { PcbSessionRole } from "@/lib/control/types";
import { buildDaemonInternalHeaders, getDaemonUrl } from "@/lib/eda/subsession/daemonClient";
import { isPcbSubsessionRole } from "@/lib/eda/subsession/helpers";
import type {
  ModuleArtifactSummary,
  PageProvisionedSummary,
  PcbRegionBoxLike,
  PcbReviewStage,
  PlanTask,
  SubsessionDispatchRole,
} from "@/lib/eda/subsession/types";

export function buildAuditDispatchBrief(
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

export function formatRegionBoxSummary(box?: PcbRegionBoxLike | null): string | null {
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

export function buildPcbDispatchBrief(
  role: PcbSessionRole,
  opts: {
    moduleId?: string;
    dispatchEpoch?: number;
    stagedId?: string;
    reviewStage?: PcbReviewStage;
    authorizeApply?: boolean;
    exportKinds?: string[];
    fixNotes?: string[];
    regionBox?: PcbRegionBoxLike | null;
    refs?: string[];
    reworkMode?: boolean;
    archetype?: string;
    gatePhase?: string;
    brief?: string;
  },
): string {
  const lines: string[] = [];
  if (role === "pcb_layout") {
    const modId = opts.moduleId?.trim() || "(unspecified)";
    if (opts.reworkMode) {
      lines.push(
        `【PCB 实板热区原地返工（Stage 3 · 纯沙箱 ` +
          `\`place.rework_region\`）】热区 ID：${modId}（严禁触碰实板/严禁传 \`apply=true\`，作用域已硬锁定以下器件）`,
      );
      if (opts.refs && opts.refs.length > 0) {
        lines.push(`- 可动热区器件清单 (${opts.refs.length})：${opts.refs.join(", ")}`);
      }
      lines.push(
        "- 请直接调 `eda_pcb_tool_run(mode=\"tool\", tool_id=\"place.rework_region\", params={ refs: [...], moves: [...], ripup_mode: \"region_clip\", auto_spread_from_anchor_mm?, auto_legalize? }, apply=false)` 在带真实实板邻居与已有走线的原地沙盘里大胆拆封死旧线、批量调布局/翻面（双面板允许时）并联合 3D 重布（热区单次尽量聚焦 `<= 12` 颗拥堵核心器件以提速）；",
      );
      lines.push(
        "- 若怀疑是被外围前序走线挡路而非纯器件拥挤，也可在纯沙箱内调 `eda_pcb_tool_run(mode=\"tool\", tool_id=\"route.joint_reroute\", params={ target_nets: [...] }, apply=false)` 验证拆挡路网后能否通（严禁传 `apply=true`）；",
      );
      lines.push(
        "- 收敛（4~8 轮内）后请简洁回报结构化分诊结论：`triage_status`（`solved` + 可直接落盘的 `staged_id` / `boundary_blocked` + `blocking_outside_nets` 建议扩区 / `physically_infeasible` + 几何证据），随后结束本轮自动回调 `pcb_floorplan`。",
      );
    } else {
      lines.push(`【PCB 局部成块】模块：${modId}（纯沙盒 \`eda_pcb_block_build\`，写入绑定 \`block_id="${modId}"\`）`);
      if (opts.refs && opts.refs.length > 0) {
        lines.push(`- 器件清单 (${opts.refs.length})：${opts.refs.join(", ")}`);
      }
      lines.push(
        "- 若本模块含 ≥3 颗多脚 IC（逻辑阵列/计数器/译码器/驱动器/存储排），优先使用 `strategy=\"block.ic_bus_bank\"`（或省略由引擎自动选型），它会自动按信号流分排与 1D 质心排布、翻转 0°/180° 引脚面、留足行间布线街道并将退耦阻容离街排布；如补充要求中指定了上下游相邻模块方位，可传 `params={ port_side_hints: { north?: [...], south?: [...] } }` 对齐出线面。",
      );
      lines.push("- 完成后简洁汇报最终尺寸、`fill_ratio`、四向出线口、预览布线与 `Micro-Judge` 结论并结束本轮。");
    }
  } else if (role === "pcb_handoff") {
    lines.push("【PCB 交接建档】请扫描并落盘 `.eda-agent/pcb-brief.yaml`。");
  } else if (role === "pcb_floorplan") {
    lines.push("【PCB 编排接棒】请直接接管本工程 PCB 阶段（查览/同步实板 → 局部成块 → 定板框与宏观拼板 → 实板电气布线/铺铜 → 移交 `pcb_review` 终审签收；电气签收通过后按需派发 `pcb_silkscreen` 进行 P5 丝印与板面美工）。");
  } else if (role === "pcb_silkscreen") {
    const now = new Date();
    const localYmd = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const localYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
    lines.push("【PCB 丝印与板面美工（P5 · 铜皮绝对只读）】");
    lines.push("- 严格遵守铜皮不可变边界（严禁改动焊盘/铜线/过孔/铺铜/板框/器件封装坐标）。");
    lines.push(`- 当前本地日期：${localYmd}（铭牌日期请直接取 \`${localYm}\` 或传 \`date_text="auto"\`，严禁凭训练记忆臆造年月）。`);
    lines.push("- 请先调 `eda_pcb_overview` 与 `eda_pcb_constraints` 了解板面尺寸与丝印区，按需通过 `eda_pcb_tool_search` / `eda_pcb_tool_spec` / `eda_pcb_tool_run` 完成位号避焊盘排布、极性/接口标注与 SVG 板面图案创作。");
    lines.push("- 完工前必须跑 `eda_pcb_dfm_check(scope=\"silkscreen\")` 并用 `eda_pcb_patch(action=\"screenshot\")` 视觉复核顶底层丝印，确认无压焊盘/压孔/裁切/镜像错误后汇报结果。");
  } else {
    const stage: PcbReviewStage =
      opts.reviewStage ?? (opts.stagedId ? "land_placement" : "electrical_signoff");
    if (stage === "land_placement") {
      lines.push("【PCB 终审派发契约 · 阶段：land_placement（沙箱审单与唯一原子落盘）】");
      if (opts.stagedId) {
        lines.push(`- 待审沙箱暂存单 (staged_id)：\`${opts.stagedId}\``);
      }
      lines.push(
        opts.authorizeApply === true
          ? "- 落盘授权：`authorize_apply=true`（用户已预授权审单通过后直接落盘，无需再弹 `ask_user`）"
          : "- 落盘授权：未预授权（审单 0 P0 通过后请简洁汇报并 `ask_user` 确认再落盘）",
      );
      lines.push("- 必走流程：");
      lines.push("  1. 调 `eda_pcb_patch(action=\"review_staged\", staged_id=...)` 核验原理图一致性、物理底线、板边接口与人工锁；");
      lines.push("  2. 通过则调 `eda_pcb_patch(action=\"apply\", staged_id=...)` 原子落盘，不通过严禁落盘；");
      lines.push("  3. **必须调用 `eda_pcb_review_submit(review_stage=\"land_placement\", verdict=\"landed\"|\"rejected\", staged_id=..., summary=..., defects=[...])` 正式交卷**（落盘结构化契约单并自动精准回调 `pcb_floorplan` 进入实板布线）。");
    } else if (stage === "electrical_signoff") {
      lines.push("【PCB 终审派发契约 · 阶段：electrical_signoff（实板电气四重真机终审 · 零微操）】");
      lines.push("- **无需再调 `review_staged`**（摆件与布线已在实板完成）。");
      lines.push("- 必走四重只读真机闸门：");
      lines.push("  1. `eda_pcb_patch(action=\"ratlines\")` + `eda_pcb_patch(action=\"detailed_drc\")`（官方飞线 0、DRC 0 错，绝对不可豁免）；");
      lines.push("  2. `eda_pcb_dfm_check(scope=\"electrical\")`（电气/钻孔/铜皮/SMT/盘中线/过孔避钻孔，丝印延后至 P5）；");
      lines.push("  3. `eda_pcb_simulate()`（IR/温升/阻抗/串扰/PDN/通道仿真）；");
      lines.push("  4. 按需 `eda_pcb_patch(action=\"screenshot\")` 视觉复核 + 经验卡 `record_lesson_feedback`。");
      lines.push("- **必须调用 `eda_pcb_review_submit(review_stage=\"electrical_signoff\", verdict=\"pass\"|\"needs_fix\", ...)` 正式交卷**：");
      lines.push("  - 四重全过才允许传 `verdict=\"pass\"`（服务端硬核验 4 项真机证据均匹配当前 `copper_revision`）；如静态 DFM/仿真存在确证误判，请在 `waivers[]` 逐条登记 `finding_id + reason` 工程依据（严禁口头跳过，也尽量减少无谓 `ask_user` 打断）；");
      lines.push("  - 有任何真实阻断请传 `verdict=\"needs_fix\"` + `recommended_scope=\"live_micro\"|\"sandbox_repack\"` + 结构化 `defects[]`（服务端会自动合并机器缺陷并落盘 `.eda-agent/pcb-review-report.md`，绝不截断！）。");
    } else {
      lines.push("【PCB 终审派发契约 · 阶段：final_export（丝印轻复核与制板文件导出）】");
      if (opts.exportKinds?.length) {
        lines.push(`- 导出清单：${opts.exportKinds.join(", ")}`);
      }
      lines.push("- 必走流程：");
      lines.push("  1. 若电气签收后改动过丝印，先跑 `eda_pcb_dfm_check(scope=\"silkscreen\")` + 按需 `screenshot` 确认 0 丝印阻断（无需重跑 SI/PI 仿真）；");
      lines.push("  2. 调 `eda_pcb_patch(action=\"export\", export_kind=...)` 导出所需制板文件；");
      lines.push("  3. **必须调用 `eda_pcb_review_submit(review_stage=\"final_export\", verdict=\"exported\"|\"needs_fix\", summary=...)` 正式交卷收官**。");
    }
    if (opts.fixNotes && opts.fixNotes.length > 0) {
      lines.push("- 本轮 `pcb_floorplan` 已完成的定向修复清单：");
      for (const note of opts.fixNotes.slice(0, 12)) {
        lines.push(`  - ${note}`);
      }
    }
  }
  if (opts.brief?.trim()) {
    lines.push(`- 补充要求：\n  ${opts.brief.trim()}`);
  }
  return lines.join("\n");
}

export function formatPcbReviewMessageEnvelope(
  prompt: string,
  opts: {
    reviewStage?: PcbReviewStage;
    stagedId?: string;
    authorizeApply?: boolean;
    fixNotes?: string[];
    exportKinds?: string[];
  },
): string {
  if (
    !opts.reviewStage &&
    !opts.stagedId &&
    opts.authorizeApply === undefined &&
    !(opts.fixNotes?.length) &&
    !(opts.exportKinds?.length)
  ) {
    return prompt;
  }
  const header: string[] = [];
  if (opts.reviewStage) {
    header.push(`【阶段契约更新 · review_stage=${opts.reviewStage}】`);
  }
  if (opts.stagedId) header.push(`- staged_id: \`${opts.stagedId}\``);
  if (opts.authorizeApply !== undefined) {
    header.push(`- authorize_apply: ${opts.authorizeApply ? "true（审过直接落盘）" : "false"}`);
  }
  if (opts.exportKinds?.length) {
    header.push(`- export_kinds: ${opts.exportKinds.join(", ")}`);
  }
  if (opts.fixNotes?.length) {
    header.push("- 本轮已修复项：");
    for (const n of opts.fixNotes.slice(0, 12)) header.push(`  - ${n}`);
  }
  header.push("- 请在复验/落盘/导出完成后，务必调用 `eda_pcb_review_submit(...)` 正式提交结构化结论并自动回调主会话。");
  return `${header.join("\n")}\n\n${prompt}`;
}

export async function summarizeWorkspaceRefOccupancy(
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

export function buildLibraryDispatchBrief(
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

export function buildDispatchBrief(
  task: PlanTask,
  role: "selection" | "script",
  brief?: string,
  targetPage?: string,
  pageProvisioned?: PageProvisionedSummary | null,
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

export async function appendDispatchRecall(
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
