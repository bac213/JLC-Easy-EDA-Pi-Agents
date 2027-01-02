import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { COT_CIRCUIT_BREAKER_CUSTOM_TYPE, registerCotGuard, resolvePiHomeDir } from "./cotGuard";
import { registerAdvisor } from "./advisor/register";
import { isAdvisorToolEnabledForRole } from "./advisor/config";
import {
  buildUnavailableToolResult,
  registerHarnessEfficiency,
  type HarnessEfficiencyHandle,
} from "./harness";
import { registerSchScript } from "./schScriptAgent";
import { pruneHistoricalImagesBatch } from "./offload";
import {
  buildIdentityHeadersForEnv,
  createOwnedPagesState,
  createToolRuntime,
  LESSON_VERIFIER_ROLES,
  postJsonForEnv,
  readEdaToolEnv,
} from "./handlers/runtime";
import { handleToolResultOffload } from "./handlers/toolResultHook";
import {
  edaAgentWhoamiParams,
  executeEdaAgentWhoami,
  edaProjectOverviewParams,
  executeEdaProjectOverview,
  edaSchematicSummaryParams,
  executeEdaSchematicSummary,
  edaNetlistQueryParams,
  executeEdaNetlistQuery,
  edaComponentPinsParams,
  executeEdaComponentPins,
  edaDrcCheckParams,
  executeEdaDrcCheck,
  edaRenderSchematicParams,
  executeEdaRenderSchematic,
  edaQueryParams,
  executeEdaQuery,
} from "./handlers/schRead";
import {
  edaSchAuditParams,
  executeEdaSchAudit,
  edaSchElectricalVerifyParams,
  executeEdaSchElectricalVerify,
  buildEdaSchTidyParams,
  executeEdaSchTidy,
} from "./handlers/schAuditTidy";
import {
  edaSchPlaceParams,
  executeEdaSchPlace,
  edaSchConnectParams,
  executeEdaSchConnect,
  buildEdaSchEditParams,
  executeEdaSchEdit,
  edaMutateParams,
  executeEdaMutate,
} from "./handlers/schDraw";
import {
  edaLibSearchFootprintParams,
  executeEdaLibSearchFootprint,
  edaLibInspectParams,
  executeEdaLibInspect,
  edaLibManifestParams,
  executeEdaLibManifest,
  edaLibBuildDeviceParams,
  executeEdaLibBuildDevice,
  edaLibCompleteModuleParams,
  executeEdaLibCompleteModule,
} from "./handlers/library";
import {
  searchPartsParams,
  executeSearchParts,
  queryPartsCatalogParams,
  executeQueryPartsCatalog,
  searchSubcircuitsParams,
  executeSearchSubcircuits,
  searchDesignSchemesParams,
  executeSearchDesignSchemes,
  instantiateSubcircuitParams,
  executeInstantiateSubcircuit,
  recordDatasheetFactParams,
  executeRecordDatasheetFact,
  searchDesignLessonsParams,
  executeSearchDesignLessons,
  buildRecordDesignLessonParams,
  executeRecordDesignLesson,
  recordLessonFeedbackParams,
  executeRecordLessonFeedback,
  searchPartsMemoryParams,
  executeSearchPartsMemory,
  fetchDatasheetParams,
  executeFetchDatasheet,
  ocrDatasheetPagesParams,
  executeOcrDatasheetPages,
  edaAnalyzeImageParams,
  executeEdaAnalyzeImage,
  webSearchParams,
  executeWebSearch,
} from "./handlers/partsKnowledge";
import {
  updatePlanParams,
  executeUpdatePlan,
  buildSubsessionParams,
  executeSubsession,
  buildSubmitArtifactParams,
  executeSubmitArtifact,
  edaSyncModuleBlueprintParams,
  executeEdaSyncModuleBlueprint,
  edaEcoPinSwapParams,
  executeEdaEcoPinSwap,
  askUserParams,
  executeAskUser,
} from "./handlers/workflow";
import {
  edaPcbOverviewParams,
  executeEdaPcbOverview,
  edaPcbHandoffScanParams,
  executeEdaPcbHandoffScan,
  edaPcbSaveBriefParams,
  executeEdaPcbSaveBrief,
  buildEdaPcbInspectSelectionParams,
  executeEdaPcbInspectSelection,
  edaPcbVoxelMapParams,
  executeEdaPcbVoxelMap,
  edaPcbTrialEditParams,
  executeEdaPcbTrialEdit,
  edaPcbPreviewCopperParams,
  executeEdaPcbPreviewCopper,
  edaPcbVoxelPlanParams,
  executeEdaPcbVoxelPlan,
  edaPcbExportModuleDigestParams,
  executeEdaPcbExportModuleDigest,
} from "./handlers/pcbHandoffVoxel";
import {
  buildEdaPcbConstraintsParams,
  executeEdaPcbConstraints,
  edaPcbTopologyMatrixParams,
  executeEdaPcbTopologyMatrix,
  edaPcbLoadModuleDigestsParams,
  executeEdaPcbLoadModuleDigests,
  edaPcbFloorplanPreviewParams,
  executeEdaPcbFloorplanPreview,
  edaPcbSaveFloorplanParams,
  executeEdaPcbSaveFloorplan,
  edaPcbTrunkRoutePreviewParams,
  executeEdaPcbTrunkRoutePreview,
  edaPcbFullAuditParams,
  executeEdaPcbFullAudit,
  edaPcbSetBoardOutlineParams,
  executeEdaPcbSetBoardOutline,
  edaPcbFloorplanDraftParams,
  executeEdaPcbFloorplanDraft,
} from "./handlers/pcbFloorplan";
import {
  edaPcbWorkorderReconcileParams,
  executeEdaPcbWorkorderReconcile,
  edaPcbGateParams,
  executeEdaPcbGate,
  edaPcbTicketContextParams,
  executeEdaPcbTicketContext,
  edaPcbPassiveArrayPlanParams,
  executeEdaPcbPassiveArrayPlan,
} from "./handlers/pcbGates";
import {
  buildEdaPcbBlockBuildParams,
  executeEdaPcbBlockBuild,
  buildEdaPcbBlockPackParams,
  executeEdaPcbBlockPack,
  edaPcbPatchParams,
  edaPcbSilkPatchParams,
  executeEdaPcbPatch,
  edaPcbDfmCheckParams,
  edaPcbSilkDfmCheckParams,
  executeEdaPcbDfmCheck,
  edaPcbSimulateParams,
  executeEdaPcbSimulate,
  edaPcbReviewSubmitParams,
  executeEdaPcbReviewSubmit,
} from "./handlers/pcbBlocks";
import {
  edaPcbToolSearchParams,
  executeEdaPcbToolSearch,
  edaPcbToolSpecParams,
  executeEdaPcbToolSpec,
  buildEdaPcbToolRunParams,
  executeEdaPcbToolRun,
  buildEdaPcbToolSaveParams,
  executeEdaPcbToolSave,
} from "./handlers/pcbDynamicTools";

const EXTENSION_DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV = readEdaToolEnv(EXTENSION_DIR);
const AGENT_ROLE = ENV.agentRole;
const CURRENT_SESSION_ID = ENV.currentSessionId;
const BOUND_TARGET_PAGE = ENV.boundTargetPage;
const BOUND_TARGET_PAGE_UUID = ENV.boundTargetPageUuid;
const BOUND_MODULE_ID = ENV.boundModuleId;
const LEGACY_PCB_GATES = process.env.EDA_PCB_LEGACY_GATES === "1";
const ownedPages = createOwnedPagesState(ENV);

/**
 * Immutable process-level identity headers injected on every daemon / Pinion HTTP request.
 * Model-supplied tool arguments can never overwrite these values.
 */
export function buildIdentityHeaders(extra?: Record<string, string>): Record<string, string> {
  return buildIdentityHeadersForEnv(ENV, extra);
}

export default function edaToolsExtension(pi: ExtensionAPI) {
  const script = AGENT_ROLE === "script"
    ? registerSchScript(
        pi,
        (endpoint, body, timeoutMs, signal) => postJsonForEnv(ENV, endpoint, body, timeoutMs, signal),
        BOUND_TARGET_PAGE,
        BOUND_TARGET_PAGE_UUID,
        process.env.EDA_TASK_ID?.trim() ?? "",
        { managedByCotGuard: true },
      )
    : undefined;
  const rt = createToolRuntime(ENV, ownedPages, script);
  const rawSchThinkTimeout = process.env.EDA_SCH_THINK_TIMEOUT_MS?.trim();
  const parsedSchThinkTimeout = rawSchThinkTimeout ? Number(rawSchThinkTimeout) : undefined;
  const piHomeDir = resolvePiHomeDir() ?? undefined;
  let harness: HarnessEfficiencyHandle | undefined;
  registerCotGuard(pi, {
    role: AGENT_ROLE,
    taskId: process.env.EDA_TASK_ID?.trim() || BOUND_MODULE_ID || BOUND_TARGET_PAGE || undefined,
    moduleId: BOUND_MODULE_ID || undefined,
    pageName: BOUND_TARGET_PAGE || undefined,
    piHomeDir,
    hardTimeoutOverrideMs:
      AGENT_ROLE === "script" &&
      parsedSchThinkTimeout !== undefined &&
      Number.isFinite(parsedSchThinkTimeout) &&
      parsedSchThinkTimeout > 0
        ? parsedSchThinkTimeout
        : undefined,
    getScriptTelemetry: () => script?.getActiveTelemetry(),
  });
  const advisor = registerAdvisor(pi, {
    role: AGENT_ROLE,
    piHomeDir,
    isToolDisabledInWindow: (toolName) => harness?.isToolDisabledInWindow(toolName) ?? false,
  });

  // Reset stateful delta baselines across all session lifecycle transitions
  // (start, switch, fork, compact, tree rewind) so stale baselines never leak across branches.
  pi.on("session_start", () => rt.resetAllDeltaBaselines());
  pi.on("session_before_switch", () => rt.resetAllDeltaBaselines());
  pi.on("session_before_fork", () => rt.resetAllDeltaBaselines());
  pi.on("session_compact", () => rt.resetAllDeltaBaselines());
  pi.on("session_tree", () => rt.resetAllDeltaBaselines());

  // 0. Epoch/batch image pruning:
  // Keeps existing message prefixes immutable within each batch window (reducing KV cache resets)
  // while also enforcing a strict total-image-block ceiling across multi-image tool results.
  const KEEP_RECENT_TOOL_IMAGES = AGENT_ROLE === "audit" ? 3 : 2;
  const IMAGE_PRUNE_BATCH_SIZE = 4;
  pi.on("context", (event) => {
    const nextMessages = pruneHistoricalImagesBatch(event.messages, {
      keepRecent: KEEP_RECENT_TOOL_IMAGES,
      batchSize: IMAGE_PRUNE_BATCH_SIZE,
    });
    if (!nextMessages) return;
    return { messages: nextMessages };
  });

  // 0.5 Track B write-time context offloading for oversized static queries & MCP outputs (>8 KB):
  // Persists full output as lossless .yaml with line-numbered section index under `.eda-agent/offload/`
  // and returns a compact valid-JSON summary + file path at tool-return time (append-only; avoids mutating prior history prefix).
  pi.on("tool_result", (event, ctx) => handleToolResultOffload(rt, event, ctx));

  // 0.9 Agent identity self-verification & runtime health card (ALL roles — always registered)
  pi.registerTool({
    name: "eda_agent_whoami",
    label: "核验当前 Agent 身份、绑定范围与运行时健康",
    description:
      "按需诊断查询当前 Agent 进程的身份绑定与运行时健康（Rust 核心、神经权重、RAG 在线情况）；权限由服务端自动校验，正常开工无需首轮调用。",
    parameters: edaAgentWhoamiParams,
    execute: (_toolCallId, _params, signal) =>
      executeEdaAgentWhoami(rt, signal),
  });

  // 0A. High-level EDA project & pages overview (available to all roles)
  pi.registerTool({
    name: "eda_project_overview",
    label: "EDA 工程与图纸总览",
    description:
      "一步获取当前嘉立创 EDA 工程名、当前打开页面、全部原理图页清单（名称+UUID）、PCB 清单、当前页器件/导线/文本统计及整工程网表规模。查工程结构时优先调用本工具，不要盲猜底层 eda_query 方法名。",
    parameters: edaProjectOverviewParams,
    execute: (_toolCallId, _params, signal) =>
      executeEdaProjectOverview(rt, signal),
  });

  // 0B. Compact summary of current schematic page (parts, netflags, netports, designer notes)
  pi.registerTool({
    name: "eda_schematic_summary",
    label: "当前原理图页精简清单",
    description:
      "读取当前打开原理图页的精简结构：当前页图框边界与绘图安全区 canvas（含 drawable_bbox、右下角标题栏 title_block_bbox、推荐主绘图区 recommended_main_area 及已有器件占用区）、器件清单（位号/型号/值/立创C编号/封装/primitiveId 及 dnp 标记）、电源与网络标签统计（netflag）、端口符号（netport）及文字注释（texts）。支持按关键词 filter（传 include_wires=true 时自动顺着匹配旗标/端口连通追踪无名电源干线）、空间矩形 region 或引脚邻域 near_pin（如 'U1.AC10'）精准定位局部导线 primitiveId 且零截断。",
    parameters: edaSchematicSummaryParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeEdaSchematicSummary(rt, params, signal, ctx),
  });

  // 0C. Cross-page real electrical netlist query (works across ALL schematic pages without switching pages!)
  pi.registerTool({
    name: "eda_netlist_query",
    label: "全工程跨页网表查询",
    description:
      "基于嘉立创 EDA 真实网表进行跨页查询（无需切页），按页分组并区分主动器件与阻容以兼顾可读性与上下文效率。支持按位号（designators）、网络名（nets，一次查多条网络时自动计算网络间是否独立及跨接器件 net_relations）、型号/关键词（search，也可搜 'DNP'）检索；默认紧凑视图 detail='compact'，需要展开全部阻容引脚号时传 detail='full'。",
    parameters: edaNetlistQueryParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeEdaNetlistQuery(rt, params, signal, ctx),
  });

  // 0D. Exact component pin coordinates + net names on current schematic page
  pi.registerTool({
    name: "eda_component_pins",
    label: "器件引脚坐标与网络查询",
    description:
      AGENT_ROLE === "script"
        ? "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名。原理图连线施工或核对已摆器件引脚坐标时使用（查未放置库器件的符号引脚请用 eda_sch_place(preview_only=true)）。"
        : AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
          ? "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名（查未放置库器件的符号引脚请用 search_parts(lcsc_ids=[...], inspect_eda_lib=true)）。"
          : "查询当前原理图页上【已放置】器件的精确引脚编号、引脚名、画布绝对坐标 (x, y) 及所属网络名。审图核对或 PCB 逆向梳理已摆器件引脚坐标时使用。",
    parameters: edaComponentPinsParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeEdaComponentPins(rt, params, signal, ctx),
  });

  // 0E. Unambiguous schematic DRC check with page-name mapped error/warning details
  pi.registerTool({
    name: "eda_drc_check",
    label: "原理图 DRC 检查",
    description:
      "执行嘉立创 EDA 原理图 DRC 电气规则检查，直接明确返回「通过」或「不通过」及每一条错误/警告的规则名、所在原理图页名与器件/网络名（避免底层 sch_Drc.check 返回布尔值产生歧义）。支持传 target_page（script 子会话默认自动绑定专属页），返回 target_page_passed / target_page_errors 与 other_pages_error_count，避免其他规划页尚未施工时被他页错误干扰。",
    parameters: edaDrcCheckParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeEdaDrcCheck(rt, params, signal, ctx),
  });

  // 0F. Render any schematic page as a PNG image directly into multimodal model input
  pi.registerTool({
    name: "eda_render_schematic",
    label: "渲染原理图页为图片",
    description:
      "将指定原理图页或围绕某器件位号（ref，如 'CODER'、'U1'）的局部电路渲染为高清 PNG 图片，直接作为视觉图像返回并保存到 .eda-agent/renders/（仅当视觉能力开启且 eda_analyze_image 在当前可用工具中时，纯文本模型可将返回的 local_path 传给其解读）。⚠️ 建议优先传入 ref（主件位号，如 'CODER'）或 page（图页名称）；传入 ref 时自动跨页定位器件及周边外围件并免切标签页直出局部高清图。",
    parameters: edaRenderSchematicParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeEdaRenderSchematic(rt, params, signal, ctx),
  });

  // 1. Low-level read-only EDA bridge query (escape hatch for advanced APIs)
  pi.registerTool({
    name: "eda_query",
    label: "EDA 底层只读 RPC",
    description:
      "底层只读调用嘉立创 EDA 专业版扩展 API（严禁写方法）。查工程/原理图/网表/引脚/DRC 以及获取旗标/端口/注释的 primitiveId 请优先用 eda_project_overview、eda_schematic_summary(include_coords=true)、eda_netlist_query、eda_component_pins、eda_drc_check" +
      (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
        ? "；查立创料/封装/eda_device_uuid 请直接用 search_parts(query 或 lcsc_ids)"
        : "") +
      "。常用合法底层 API：dmt_Project.getCurrentProjectInfo、dmt_SelectControl.getCurrentDocumentInfo、dmt_Schematic.getAllSchematicPagesInfo、sch_PrimitiveComponent.get(primitiveId)、sch_PrimitiveComponent.getAllPrimitiveId('part'|'netflag'|'netport')、sch_PrimitiveComponent.getAllPinsByPrimitiveId(primitiveId)、sch_PrimitiveWire.getAll、sch_PrimitiveText.getAll、sch_PrimitiveRectangle.getAll。注意：不存在 sch_Net / sch_SchematicPage / sch_PrimitiveNetFlag / sch_PrimitiveNetPort / sch_PrimitiveNetLabel / getAllByPrimitiveId。",
    parameters: edaQueryParams,
    execute: (_toolCallId, params, signal) =>
      executeEdaQuery(rt, params, signal),
  });

  // 1B. Full-page / Full-project deterministic schematic audit (read-only)
  if (
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_sch_audit",
      label: "原理图全景静态与蓝图审计",
      description:
        "只读一键全景体检（支持单页 scope='page' 或跨全工程分页 scope='project'）：自动聚类页面功能模块岛，精准检测出页/压标题栏、Pin-First 偏栅格、模块重叠/间距过紧、朝下倒置电源旗标（顶部边缘或干线上方朝上 180° GND 属正常）、竖排线标、0脚孤立废线、缺模块框、严格 DRC、跨页孤立 NetPort（含拼写近似纠错）、单脚孤立网，以及与 .eda-agent/modules/*/circuit.yaml 的逐脚蓝图对账（尊重 DNP）。整修版面前务必先调本工具定位问题。",
      parameters: edaSchAuditParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchAudit(rt, params, signal, ctx),
    });
  }

  // 1B.5 Dual-tier deterministic electrical verification (Tier-1 13 worst-case calculators + Tier-2 pure safe Rust MNA)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_sch_electrical_verify",
      label: "原理图双级物理电气验算与 Rust MNA 仿真门禁",
      description:
        "纯自研零外部依赖的双级电气验证工具：Tier-1 内置 13 项最坏角解析计算器（i2c_pullup / lc_filter / rc_filter / ldo_feedback / buck_power_stage / crystal_osc / esd_stub / logic_levels / led_series / sar_adc_bucket / thermal_budget / inrush_slew / pmos_revpol）；Tier-2 纯安全 Rust 微型 MNA 线性 AC/瞬态引擎（<0.2ms，支持 SPARAM2 / PDN_Z11 / TIAN_AC / TRAN，须附带 mnaSpecs 验收指标否则仅返回 MEASURED_ONLY->UNKNOWN）。服务端签发带同版 contentHash 与有效期的权威 reportId，供 S2/S4 直接传入 submit_artifact 通过验证门禁。入参形状铁律：区间字段必须是对象 {min, nom?, max}（禁止 [min, max] 数组），标量字段必须是单个裸 JSON number（禁止字符串与数组），详见 params 字段说明。",
      parameters: edaSchElectricalVerifyParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchElectricalVerify(rt, params, signal, ctx),
    });
  }

  // 1C. Topology-preserving geometric tidy engine (audit & script roles ONLY)
  if (AGENT_ROLE === "audit" || AGENT_ROLE === "script") {
    const canReannotate = AGENT_ROLE === "audit";
    pi.registerTool({
      name: "eda_sch_tidy",
      label: "保拓扑版面整修引擎（归位/重排/栅格/外框）",
      description: canReannotate
        ? "确定性保拓扑几何整修引擎：以「功能模块岛」为刚体原子平移器件+内部导线+旗标+端口+注释（自动保护跨模块桥接线不断线），内置整修前后网表不变量 Diff 门禁与自动回滚！支持 operations 任意组合：home_to_sheet（出页与撞标题栏模块刚体归位）、reflow_modules（全页宽松 2D 重排与居中）、snap_grid（Pin-First 真实引脚栅格对齐，避开半格器件陷阱）、sync_frames（按新位置自动重绘整齐模块外框+标题+简述并清残框）、clean_orphan_wires（仅清理0脚孤立废线）、reannotate（按图页顺序与从左到右/从上到下空间顺序两阶段无冲突连续重排位号 U1/R1/C1...，并原子同步更新所有模块 circuit.yaml）。强烈建议先传 dry_run=true 预览方案；若报 sheet_overflow=true 绝不强压叠图，当前图幅小于 A2（如 A4/A3）时优先调 eda_sch_edit(action='update_page', page_properties={ page_size: suggested_sheet_size, show_title_block: false }) 放大图幅后重试，若已扩图仍溢页或需拆页再调 ask_user 请用户拍板。"
        : "确定性保拓扑单页几何整修引擎（仅限本专属页：home_to_sheet / reflow_modules / snap_grid / sync_frames / clean_orphan_wires，内置整修前后网表不变量 Diff 门禁与自动回滚）。施工期可在无墙无限草稿桌上放心舒展画各子块，全部连线完工后调用 `operations=['reflow_modules']` 即可按物理连通子块自动扩图幅（A3→A2→A1）并整块平移居中排齐！",
      parameters: buildEdaSchTidyParams(canReannotate),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchTidy(rt, params, signal, ctx),
    });
  }

  // 2A. High-level declarative schematic placement (script role ONLY — audit cannot add BOM parts)
  if (AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_sch_place",
      label: "原理图几何预查与对齐放器件",
      description:
        "新任务先 preview_only=true，自动读取锁定 circuit.yaml 并规划左下起步往右上生长的独立功能块（跨块默认 NetPort，direct_nets 仅列同块短线网）。每块优先用 block_action=sandbox 在内存沙盒跑真实 A* 走线并看局部图（可传 components 微调坐标/角度或 wire_paths 调折线，毫秒重渲零画布污染），满意直接 block_action=commit 一次落盘到预计槽位并自动验收推进！也兼容旧式 block_action=place + eda_sch_connect。notes、region_box 可独立调用。",
      parameters: edaSchPlaceParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchPlace(rt, params, signal, ctx),
    });
  }

  // 2A-2. Declarative schematic wiring & edit/re-layout (script AND audit roles)
  // Audit can move/rotate/align parts and delete/re-route messy wires/flags/ports directly,
  // while server-side guards block audit from deleting BOM parts.
  if (AGENT_ROLE === "script" || AGENT_ROLE === "audit") {
    pi.registerTool({
      name: "eda_sch_connect",
      label: "原理图避障连线与汇流旗标",
      description:
        "批量连线与挂旗标。物理直连用 nets 或 wires，多脚网可自动生成共享干线和 T 接。flags 和 ports 按器件分组，同器件同侧相邻脚可共用引出，紧邻的滤波电容排可共用电源轨。无安全通道时检查 errors，移开障碍后只补未接项。分块施工以 block.phase 为准，创建成功和 Draft-Judge 评分均不能代替电气验收。",
      parameters: edaSchConnectParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchConnect(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_sch_edit",
      label: "原理图修改、清理与图页管理",
      description:
        "用于视觉/碰撞/DRC 自检后的局部返工、审计挪件重布与图页管理：modify（按位号/ID 移动、引脚对齐 align、旋转、改位号/值/DNP；原生支持按 primitive_id 移动/旋转/改名 netflag 与 netport 旗标端口、通过 wire_updates 批量改导线网络标签、以及通过 text_updates 或直接传文本 primitive_id 移动/修改文字注释；移动/旋转已连线器件时默认自动清理遗留旧导线与旧旗标防悬空残线和穿件短路）、delete（精准删除局部废线/旗标/端口/文本/外框重画；audit 角色受服务端保护严禁删除真实 BOM 器件）、switch_page / create_page（新建页默认 A3 且关闭明细表，可传 page_properties 覆写）/ rename_page / delete_page / update_page（修改本页图幅尺寸 A4/A3/A2/A1/A0/Custom、图纸宽高、边框/明细表显示与明细表字段）。",
      parameters: buildEdaSchEditParams(ENV),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSchEdit(rt, params, signal, ctx),
    });
  }

  // 2B. Low-level EDA canvas mutations escape hatch (script role ONLY)
  if (AGENT_ROLE === "script") {
    pi.registerTool({
      name: "eda_mutate",
      label: "EDA 底层写入（高级兜底）",
      description:
        "底层按顺序执行嘉立创 EDA 专业版写操作。日常放器件/连线/挂旗标/改删图请优先使用 eda_sch_place、eda_sch_connect、eda_sch_edit；仅在特殊高级图元时再用本工具。",
      parameters: edaMutateParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaMutate(rt, params, signal, ctx),
    });
  }

  if (
    AGENT_ROLE === "library" ||
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_lib_search_footprint",
      label: "检索立创 EDA 标准封装与实测几何",
      description:
        "在立创 EDA 系统库 / 当前工程库 / 个人库中搜索现成封装（如 'QFN-24-EP_L4.0-W4.0-P0.50'、'MSOP-10'、'SOT-23-6'），并批量调 lib_Footprint.getGeometry 返回实测焊盘数、估算 pitch(mm)、本体/外廓尺寸(mm)、是否含散热焊盘(EP)与焊盘编号预览。S2.5 建库 Tier 1 首选复用标准封装，绝不重复造轮子。",
      parameters: edaLibSearchFootprintParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaLibSearchFootprint(rt, params, signal),
    });

    pi.registerTool({
      name: "eda_lib_inspect",
      label: "核查库内器件/符号/封装几何与渲染图",
      description:
        "按 UUID 深度读取立创 EDA 库内指定器件、符号或封装的完整引脚/焊盘几何、嘉立创 0.127mm 焊盘间距与焊环校验报告，并可选导出高清 PNG 渲染图直接目视复核。",
      parameters: edaLibInspectParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaLibInspect(rt, params, signal, ctx),
    });
  }

  if (
    AGENT_ROLE === "library" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_lib_manifest",
      label: "读取当前工程自定义器件建库清单",
      description:
        "读取 .eda-agent/custom-lib/manifest.json，列出本工程由 S2.5 构建并登记的所有自定义工程库器件（含 Tier 级别、Datasheet 页码/来源、实测最小焊盘净距、人工确认状态与双渲染图路径），供 S4 终审生成打板前复核表与编排核验。",
      parameters: edaLibManifestParams,
      execute: (_toolCallId, _params, signal, _onUpdate, ctx) =>
        executeEdaLibManifest(rt, signal, ctx),
    });
  }

  if (AGENT_ROLE === "library" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_lib_build_device",
      label: "构建工程库符号/封装/绑定器件（4道硬校验+渲染）",
      description:
        "在当前立创 EDA 工程库中一站式构建零幻觉自定义器件：自动生成 10 栅格功能分区符号，并支持封装三级降级——Tier 1 (footprint.mode='reuse' 复用系统标准封装)、Tier 2 (footprint.mode='wizard' 调用原生 17 类 IPC 向导，全部毫米 mm)、Tier 3 (footprint.mode='custom' 声明式毫米焊盘/排针阵列/定位孔/丝印外框)。内置 4 道硬门禁：①真源证据校验 ②Pin↔Pad 1:1 映射 ③嘉立创 0.127mm 焊盘间距与焊环红线 ④自动导出并返回 symbol.png + footprint.png 渲染图供立即目视自检，同时登记 manifest.json。所有操作自动加画布锁并在结束后无痕恢复用户原标签页。",
      parameters: edaLibBuildDeviceParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaLibBuildDevice(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_lib_complete_module",
      label: "回填已建工程库器件 UUID 并回调主会话",
      description:
        "本模块全部 needs_build 器件建完并视觉核查（Tier 3/模块获用户确认）后调用：校验每个 (device_uuid, library_uuid) 均已在 .eda-agent/custom-lib/manifest.json 真实登记，原子回填 .eda-agent/modules/<task_id>/circuit.yaml 的 eda_device_uuid / library_uuid / library_status='custom_built'；全部收口（all_ready=true）后自动唤醒 S1 编排主脑推进 S3 施工。",
      parameters: edaLibCompleteModuleParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaLibCompleteModule(rt, params, signal, ctx),
    });
  }

  // 3. LCSC + EDA fuzzy/exact/batch parts search (selection, library, orchestrator & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "search_parts",
      label: "立创物料检索与批量核验",
      description:
        AGENT_ROLE === "orchestrator"
          ? "立创商城实时在产现货与冷门料补充检索工具（规划期优先用本地毫秒级 query_parts_catalog 与 search_parts_memory；仅冷门料未命中或需核对实时库存/价格时补调本工具，精细 BOM 比选与啃 PDF 手册交由 selection 子会话完成）。"
          : "一站式查询立创商城、嘉立创 EDA 器件库与本地 8,700+ 官方参数库（在线缺漏或限流时自动本地补召回）：支持关键词搜索或 lcsc_ids 批量核验最多 20 颗 C 编号。自动返回库存、基础库/优选库/扩展库标识、阶梯价、电气参数、EDA 封装与 eda_device_uuid，并自动叠加私有验证态/手册留档事实（datasheet_facts）、避坑告警（pitfall_warnings）与 5–8 条向量+结构化选型雷达（related_radar）。",
      parameters: searchPartsParams,
      execute: (_toolCallId, params, signal) =>
        executeSearchParts(rt, params, signal),
    });

    pi.registerTool({
      name: "query_parts_catalog",
      label: "统一器件库参数选型与向量雷达查询",
      description:
        "按品类强隔离与结构化数值条件（压差/噪声/PSRR/静态电流/容值/耐压/输入输出比值 8/2 等）在本地统一器件库（parts-memory.db，公有立创参数与私有常用料合一）执行确定性 SQL 过滤与排序，支持按 scope 筛选私藏/置顶/已验证料与排除拉黑料，并附带 5–8 条向量×工程参数融合选型雷达（天然打通跨厂前缀与同系列兄弟，非直接替代，用于激活选型视野；拍板仍需核验实时库存与 PDF 手册）。",
      parameters: queryPartsCatalogParams,
      execute: (_toolCallId, params, signal) =>
        executeQueryPartsCatalog(rt, params, signal),
    });
  }

  // 3.2 SCH Subcircuits & Distilled Design Schemes RAG (orchestrator, selection, audit, pcb_handoff & general)
  if (
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "search_subcircuits",
      label: "子电路模块库检索",
      description:
        "检索已验证的可复用子电路模块包（L1 语义索引 + L2 模板蓝图 + 适用边界与配对 PCB 布局提示）。命中合适模块后，S2 可调用 instantiate_subcircuit 实例化并自动核验实时库存，S4 可核对拓扑完整性并提取配对 PCB 要点。",
      parameters: searchSubcircuitsParams,
      execute: (_toolCallId, params, signal) =>
        executeSearchSubcircuits(rt, params, signal),
    });

    pi.registerTool({
      name: "search_design_schemes",
      label: "检索成熟硬件系统设计方案 RAG 库",
      description:
        "检索蒸馏后的成熟系统设计方案库（电源树策略、核心 IC 角色、子模块拆分、原理图与 PCB 综合工程评分及配对布局提示），供 S1 架构定型、S2 选型参考及 S4 终审交接对标。",
      parameters: searchDesignSchemesParams,
      execute: (_toolCallId, params, signal) =>
        executeSearchDesignSchemes(rt, params, signal),
    });
  }

  if (AGENT_ROLE === "selection" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "instantiate_subcircuit",
      label: "实例化子电路模块并实时验库存",
      description:
        "将已验证的子电路模块模板（U$1/R$1/C$1）按本工程已占用位号每前缀自动连续顺延分配不冲突短位号（如已有 U1/R1~R3 → 自动分 U2/R4/C1；不再默认跳 100/200/300 百位段），并强制并发调用立创实时核验库存与 EDA UUID；若被动件缺货自动查参数库给出基础库替身，若核心 IC 缺货附带选型雷达供决策。",
      parameters: instantiateSubcircuitParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeInstantiateSubcircuit(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "record_datasheet_fact",
      label: "沉淀 PDF 手册核验结论",
      description:
        "把精读 PDF 数据手册核验出的关键参数（尤其是官网缺失的噪声/压差/引脚暗坑）连同页码与原文摘录留档到本地知识库，下次选型直接可用无需重读手册。",
      parameters: recordDatasheetFactParams,
      execute: (_toolCallId, params, signal) =>
        executeRecordDatasheetFact(rt, params, signal),
    });
  }

  // 3.4 Unified Experience & Guideline Library (available to all roles for on-demand lookup & capture)
  pi.registerTool({
    name: "search_design_lessons",
    label: "检索工程规范与避坑经验库",
    description:
      "按需检索统一经验库中的工程规范卡（kind='guideline'，如 YAML 契约、原理图布线规范、审图动刀边界、选型手册规范、分页规划规范）与跨器件避坑经验卡（kind='pitfall'）。支持按关键词 query、角色阶段 stage、类型 kind 检索，或传 lesson_id 精准读取完整规范正文；留空 query 可列出当前角色的全部可用规范/经验目录。",
    parameters: searchDesignLessonsParams,
    execute: (_toolCallId, params, signal) =>
      executeSearchDesignLessons(rt, params, signal),
  });

  // 3.44 Record cross-part design lessons / guidelines (restricted to reviewer/coordinator roles)
  if (
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "record_design_lesson",
      label: "沉淀工程规范或避坑经验卡",
      description:
        "将跨器件通用避坑经验（kind='pitfall'）或可复用的工程规范/原理图布线准则（kind='guideline'）沉淀到本地经验库（Markdown 卡片 + 自动索引，无需人工维护 SQL）。仅沉淀跨器件通用经验/规范（单料 PDF 手册参数由选型阶段留档）。",
      parameters: buildRecordDesignLessonParams(ENV),
      execute: (_toolCallId, params, signal) =>
        executeRecordDesignLesson(rt, params, signal),
    });
  }

  // 3.45 Lesson & guideline outcome feedback loop (pcb_review, audit, orchestrator & general)
  if (
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "record_lesson_feedback",
      label: "回写经验/规范卡片采纳与淘汰反馈",
      description:
        "在终审或复盘验收阶段逐条回写 `pcb-brief.yaml` 或派发召回的 `lesson_id` 实际执行结果（adopted 已采纳生效 / rejected 不适用或未采纳），驱动经验库统计与长期低效卡片自动衰减进化闭环。",
      parameters: recordLessonFeedbackParams,
      execute: (_toolCallId, params, signal) =>
        executeRecordLessonFeedback(rt, params, signal),
    });
  }

  // 3.5 Parts memory archive search (hybrid RAG over previously validated parts)
  if (
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "pcb_handoff" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "search_parts_memory",
      label: "常用物料记忆库检索",
      defaultActive: rt.readToolsEnabledState().memoryEnabled,
      description:
        "检索本工程沉淀的常用物料记忆库（混合 RAG：FTS5 关键词 + 向量语义 + 精排）。" +
        (AGENT_ROLE === "selection" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general"
          ? "检索本地私有已验证常用料（配合 query_parts_catalog 规划期快速摸底；selection 阶段在命中成熟方案/子电路后优先复用记忆库已核验料号，再按需用 search_parts(lcsc_ids: [...]) 核对实时库存与价格）。"
          : "用于复核已有物料的引脚、封装、验证状态与避坑笔记。") +
        "支持按封装、基础库、已验证等级过滤。",
      parameters: searchPartsMemoryParams,
      execute: (_toolCallId, params, signal) => {
        if (harness?.isToolDisabledInWindow("search_parts_memory")) {
          return Promise.resolve(buildUnavailableToolResult("search_parts_memory"));
        }
        return executeSearchPartsMemory(rt, params, signal);
      },
    });
  }

  // 4. Fetch official PDF datasheet by C-number, MPN (auto vendor direct URLs), or explicit PDF URL (selection, library & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "fetch_datasheet",
      label: "下载芯片 PDF 手册与目录导航",
      description:
        "一站式下载芯片官方 PDF 数据手册到 .eda-agent/datasheets/ 并自动提取总页数、目录大纲与关键章节页码。支持按立创 C 编号（lcsc_id）、芯片型号（mpn，内置 TI / ST / ADI / NXP / Nexperia / onsemi / Diodes / Espressif 乐鑫原厂官方直链快车道，以及 Microchip / Infineon / Sensirion / Bosch / Rohm / MPS / GigaDevice / SGMICRO 等原厂 PDF 自动搜下）、或直链 pdf_url。下载后配合 mcp__pdf_reader__read / inspect 按页精读或看原图。",
      parameters: fetchDatasheetParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeFetchDatasheet(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "ocr_datasheet_pages",
      label: "按页 OCR 识别芯片 PDF 手册",
      defaultActive: rt.readToolsEnabledState().ocrEnabled,
      description:
        "当芯片 PDF 手册为扫描版、转曲字体或复杂跨行表格导致本地 mcp__pdf_reader__read 抽字乱码/空白时，按页调用设置中配置的文档 OCR（支持 Mistral OCR / 智谱 GLM-OCR / 通用 OpenAI 兼容端点）提取干净 Markdown 与表格，并自动缓存到 .eda-agent/datasheets/。单次最多 12 页，请先查目录精选 Pinout / 电气特性等关键页码。",
      parameters: ocrDatasheetPagesParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) => {
        if (harness?.isToolDisabledInWindow("ocr_datasheet_pages")) {
          return Promise.resolve(buildUnavailableToolResult("ocr_datasheet_pages"));
        }
        return executeOcrDatasheetPages(rt, params, signal, ctx);
      },
    });
  }

  pi.registerTool({
    name: "eda_analyze_image",
    label: "调用专用视觉模型分析原理图/芯片手册页面",
    defaultActive: rt.readToolsEnabledState().visionEnabled,
    description:
      "当主力模型不支持视觉或需要更高精度视觉/PDF 复核时，将本地原理图 PNG/JPG（传 image_path）或芯片 PDF 手册的指定页码（传 pdf_path 或 lcsc_id + pages，最多 6 页）发送给设置中配置的专用视觉模型并返回分析结论。传 PDF 页码时服务端会自动分流：目标模型支持原生 PDF 则无损切片那几页 PDF 直传，仅支持视觉则自动渲染那几页白底高清 PNG 传入。",
    parameters: edaAnalyzeImageParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) => {
      if (harness?.isToolDisabledInWindow("eda_analyze_image")) {
        return Promise.resolve(buildUnavailableToolResult("eda_analyze_image"));
      }
      return executeEdaAnalyzeImage(rt, params, signal, ctx);
    },
  });

  // 4.5 Unified multi-source web search & page fetch (selection, library, orchestrator auxiliary & general)
  if (AGENT_ROLE === "selection" || AGENT_ROLE === "library" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "web_search",
      label: "多源联网调研与网页抓取",
      description:
        AGENT_ROLE === "orchestrator"
          ? "辅助联网调研工具（意图路由：Gemini Search Grounding / Serper / 博查 / 智谱 / Tavily / DeepSeek / SearXNG → 免 Key 开源多源 Bing/Sogou/DuckDuckGo/Baidu/CSDN，支持 Jina Reader 正文补抓与硬件结果重排；仅在 query_parts_catalog / search_parts 无法覆盖的架构拓扑、第三方模块引脚尺寸、协议规范或应用笔记对比时补充使用）。可传 mode='module'|'datasheet'，可设 fetch_top=1~2 或传 fetch_urls 抓正文（淘宝/京东等登录墙站点会被自动拦截，请直接参考搜索引擎返回的富摘要或查立创开源/微雪Wiki/GitHub）。⚠️ 严禁用本工具抓取 PDF/数据手册链接（.pdf、datasheet 站点、application/octet-stream）：数据手册一律交由 selection 子会话用 fetch_datasheet + mcp__pdf_reader__ 逐页精读。fetch_urls 仅用于 HTML/文本页面。"
          : "一站式联网方案调研与网页正文提取（中英文意图智能路由：中文/模块查询优先 Gemini Grounding → 博查 → 智谱 → Serper → DeepSeek → Tavily → SearXNG → 免 Key Bing/Sogou/DuckDuckGo/Baidu/CSDN；英文/芯片手册查询优先 Gemini Grounding → Serper → Tavily → 博查 → 智谱 → DeepSeek → SearXNG → Bing/DuckDuckGo/Sogou/Baidu/CSDN，并内置硬件权威源重排、内容农场降权与 Jina Reader 渲染补抓）。适合查芯片方案对比、第三方模块引脚/尺寸、应用笔记与避坑经验；可传 mode='module'|'datasheet'，可设 fetch_top=1~2 或传 fetch_urls 抓取干净正文（淘宝/天猫/1688/京东等需登录站点会被直接拦截，请利用服务端富摘要或改查 oshwhub.com / waveshare / DFRobot Wiki / GitHub）。⚠️ 严禁用本工具抓取 PDF/数据手册链接（.pdf、datasheet 站点、application/octet-stream）：数据手册请一律改用 fetch_datasheet(pdf_url=...) 下载后配合 mcp__pdf_reader__ 按页精读。fetch_urls 仅用于 HTML/文本页面。",
      parameters: webSearchParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeWebSearch(rt, params, signal, ctx),
    });
  }

  // 5. Update global plan.yaml + plan.md (orchestrator ONLY)
  if (AGENT_ROLE === "orchestrator") {
    pi.registerTool({
      name: "update_plan",
      label: "更新项目计划 (plan.yaml + plan.md)",
      description:
        "校验并落盘当前项目的任务门控表 .eda-agent/plan.yaml 和人类可读说明 .eda-agent/plan.md。",
      parameters: updatePlanParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeUpdatePlan(rt, params, signal, ctx),
    });
  }

  // 5.5 Subsession orchestration: dispatch / status / message / lock / handoff_to_pcb (orchestrator, pcb_floorplan & general)
  if (AGENT_ROLE === "orchestrator" || AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "subsession",
      label: "子会话派发与门禁验收",
      description:
        "双主脑分级编排工具：\n" +
        "- **SCH 编排 (`orchestrator`)**：管理 SCH 子会话（`selection` / `library` / `script` / `audit`），验收锁定选型 (`lock`)；若锁定后的模块存在 `needs_build` 缺库器件，先派 `role='library'`（S2.5 按需建库专员，与 `script` 共享单画布锁）建库并回填 UUID 后再派 `script`；S4 `audit` 落盘 `.eda-agent/pcb-brief.yaml` 后，调用 `action='handoff_to_pcb'` 在侧边栏 PCB 分组下自动拉起同档独立顶层「PCB 编排」主会话交棒，随后 SCH 编排干净退场。\n" +
        "- **PCB 编排 (`pcb_floorplan`)**：在 Block-First PCB 域内直接管理下游子会话——并发派发局部异形成块 `role='pcb_layout'`（传 `module_id`）、派发沙箱终审与唯一落盘闸门 `role='pcb_review'`（传 `staged_id` 与 `brief`；若外部手绘图尚无 `pcb-brief.yaml` 也可派发 `role='audit'` 补建档）、`status` 查看子会话进度、`message` 发返工/纠偏指令（忙时自动 steer 介入）。\n" +
        "- 派发后请立即结束本轮等待自动回调，严禁循环轮询。",
      parameters: buildSubsessionParams(ENV),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeSubsession(rt, params, signal, ctx),
    });
  }

  // 6. Submit module artifact or audit report (selection, script, orchestrator, and audit)
  if (
    AGENT_ROLE === "selection" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "audit"
  ) {
    pi.registerTool({
      name: "submit_artifact",
      label:
        AGENT_ROLE === "orchestrator"
          ? "主会话受控修订模块蓝图"
          : AGENT_ROLE === "audit"
            ? "提交原理图审计报告"
            : "提交模块产物",
      description:
        AGENT_ROLE === "selection"
          ? "选型产物落盘与正式交付工具（支持多步分片写入，单文件可多次覆盖 replace 或追加 append，避免单次大参数触发模型超时）。流程：可先用 finalize=false 分多次写入/追加 modules/<task_id>/circuit.yaml 和 design.md（write_mode='replace'|'append'），全部写完后再调用 finalize=true（默认）执行 Zod 与电气防呆自检、流转状态至 selection_review 并唤醒主会话；内容简短时也可一次性 finalize=true 提交；对已经成功暂存的模块，重试或检查点调用可以省略本次分片，工具会保留现有文件。"
          : AGENT_ROLE === "orchestrator"
            ? "主会话受控修订口子：修订 modules/<task_id>/circuit.yaml 和/或 design.md（支持 write_mode='replace'|'append' 与 finalize=false 分步暂存，finalize=true 时执行 Zod 与电气自检并保持任务当前状态不变）。"
            : AGENT_ROLE === "audit"
              ? "图页整理与全图复核完成后，将 Markdown 审计报告落盘至 .eda-agent/audit-report.md（支持 finalize=false + write_mode='replace'|'append' 分段写入长报告；最后一次调用 finalize=true 完成归档至 .eda-agent/audits/ 并自动唤醒主会话）。"
              : "脚本绘制并回读自检完成后，将验收结论追加写入 modules/<task_id>/design.md（支持 finalize=false 分段追加，最后 finalize=true 标记为 completed 并唤醒主会话；无权覆写 circuit.yaml）。遇蓝图引脚/网表写错、库符号冲突、UUID 失效或工具门禁阻断时，请传 status='blocked' + blocker_kind + summary + suggested_fix 立即上报唤醒主会话（编排）修正，严禁弹 ask_user 打断用户。",
      parameters: buildSubmitArtifactParams(ENV),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeSubmitArtifact(rt, params, signal, ctx),
    });
  }

  // 6.5 BOM-locked module blueprint sync for audit & orchestrator (syncs ports/nets/plan_changes into circuit.yaml)
  if (AGENT_ROLE === "audit" || AGENT_ROLE === "orchestrator" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_sync_module_blueprint",
      label: "同步回写模块蓝图 (circuit.yaml，审计锁死 BOM)",
      description:
        "同步更新已有模块的 `.eda-agent/modules/<task_id>/circuit.yaml`（支持结构化增量 `patch` 或完整 `circuit_yaml`，保持任务原状态不变）。当审计或编排在画布上修正了网络名、电源归属、NC 脚或端口说明后，直接调用本工具回写蓝图，随后重跑 `eda_sch_audit(compare_blueprints=true)` 完成闭环；审计角色下服务端强制锁死 BOM 不变性，严禁增删件或改 `part`/`value`/`lcsc`/`pkg`/`dnp`/`UUID`。",
      parameters: edaSyncModuleBlueprintParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaSyncModuleBlueprint(rt, params, signal, ctx),
    });
  }

  // 6.6 P1 PCB<->SCH Equivalent Pin/Channel Swap ECO closed loop
  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "orchestrator" ||
    AGENT_ROLE === "script" ||
    AGENT_ROLE === "audit" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_eco_pin_swap",
      label: "PCB↔原理图 等价引脚/排阻通道交换 ECO",
      description:
        "管理并落地由 `analyze.pin_swap_candidates` 生成的等价引脚/排阻通道 0 交叉换脚 ECO 提案（严格图同构 + BOM 零变更）：`list`/`inspect` 查提案 → `apply_blueprint` 锁死 BOM 同步回写 `circuit.yaml` → `apply_schematic` 在原理图页原子交换独立网络标签/端口（遇直接硬连线自动保护回退并输出 `sch_handoff_brief` 交原理图侧改线）→ `sync_to_pcb` 拉回 PCB 并逐脚核验全部焊盘已切换。",
      parameters: edaEcoPinSwapParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaEcoPinSwap(rt, params, signal, ctx),
    });
  }

  pi.registerTool({
    name: "ask_user",
    label: "请求用户决策",
    description:
      "当发现上游计划冲突、芯片停产/无封装、引脚不一致或需要用户拍板关键设计取舍时，弹出非阻塞决策卡片请用户拍板（支持一次提出多个问题，支持单选/多选，并在最后由用户补充说明后统一确认提交）。建议把默认推荐方案放在首项、标注“(推荐)”或通过 `recommended` 字段指定，以便开启挂机模式时超时自动采纳。有多个待决问题时请务必用 questions 数组一次提出，不要把多个问题混在同一个选项列表里。",
    parameters: askUserParams,
    execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
      executeAskUser(rt, params, signal, ctx),
  });

  // 8. Stage 1 PCB Handoff & Read-Only Overview Tools (pcb_*, audit [S4 unified] & general — zero direct board write)
  if (AGENT_ROLE.startsWith("pcb_") || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_overview",
      label: "读取 PCB 窗口与板级概览（只读）",
      description:
        "列出当前运行中的嘉立创专业版窗口，并在单窗口或指定 session 时只读采集当前 PCB 板框尺寸、器件与网络总数、当前选中位号及工程 `.eda-agent/pcb-brief.yaml` 交接契约状态。绝不修改画布。",
      parameters: edaPcbOverviewParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbOverview(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "audit" || AGENT_ROLE === "pcb_handoff" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_handoff_scan",
      label: "扫描原理图契约与 PCB 网表以生成交接档案（S4）",
      description:
        "S4 PCB 交接建档专用只读扫描工具：自动检测工程是否已有 `.eda-agent/plan.yaml` 与 `circuit.yaml`（路径 A），并与当前 PCB 实体网表对比差异；若为人工手绘原理图（路径 B），则提取全板主件/IC、共享电源轨退耦电容歧义清单、阻容外围连接与按优先级排序的网络信号初步分类。绝不修改画布。",
      parameters: edaPcbHandoffScanParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbHandoffScan(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_save_brief",
      label: "校验并落盘 PCB 交接契约 (pcb-brief.yaml + .md)",
      description:
        "按 PcbBriefSchema (pcb-brief/v1) 强类型校验并落盘 `.eda-agent/pcb-brief.yaml` 与 `.eda-agent/pcb-brief.md`（供 PCB Block-First 规划、局部成块与终审对账使用）。⚠️ 强烈推荐直接传结构化 JSON 对象参数 `brief`（服务端自动序列化为合法 YAML，彻底避免手写长 YAML 缩进错误）；也兼容传 `brief_yaml`。精确顶层字段（勿自造未定义顶层键，额外说明写进 `notes`）：\n" +
        "- schema_version?: 'pcb-brief/v1'\n" +
        "- source: 'agent_contract' | 'human_schematic' | 'hybrid'（必须是枚举字符串，非对象！）\n" +
        "- project_name: string（必填）, pcb_id?: string, dnp_refs?: string[], notes?: string\n" +
        "- modules: [{ id, name, role?, archetype?: 'ic_star'|'passive_array'|'power_loop'|'hybrid_bank', anchor_refs: string[], refs: string[], dnp_refs?: string[], power_domains?: string[], layout_guidelines?: (string | { lesson_id?, rule })[], isolation_note?, summary? }]\n" +
        "- nets: [{ name, signal_class: 'clock'|'diff_pair'|'analog_sensitive'|'rf'|'power_rail'|'power_gnd'|'high_speed'|'reset_ctrl'|'gpio'|'misc', priority: 'critical'|'high'|'normal'|'low', module_ids?: string[], source_pin?, sink_pins?: string[], current_ma?, trace_width_mm?, clearance_mm?, diff_peer?, route_note? }]\n" +
        "- decoupling_and_peripherals: [{ ref, value?, role: 'decoupling'|'series'|'pullup'|'pulldown'|'rc_filter'|'bias'|'feed'|'termination'|'other', target_ic, target_pin?, target_pin_name?, net(必填), return_net?, priority_near?, dnp?, verified: boolean, uncertain_reason? }]\n" +
        "- pin_functions?: [{ ref, pin, name, net?, note? }]\n" +
        "- uncertain_items?: [{ id, target(必填), question(必填), candidates?: string[], resolved_answer?, verified: boolean }]",
      parameters: edaPcbSaveBriefParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbSaveBrief(rt, params, signal, ctx),
    });
  }

  // 8.5 Legacy Macro-First Local Inspection/Voxel Tools (hidden from Block-First roles to eliminate context pollution!)
  if (
    AGENT_ROLE === "general" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_inspect_selection",
      label: "读取当前 PCB 局部选区快照与 Micro/Micro-Judge 体检（只读）",
      description:
        "只读采集 PCB 局部布局沙盒快照并默认启用 **`Micro + Micro-Judge + Rust RELAXED + ROUTE3D` 真布线 PK** 生成 live `ticket`、最优初始摆件方案、`micro_summary`（含 Corridor-NMS Top-2 多样化候选对比）、`micro_judge`（8 类硬件缺陷逐器件定位）与预览图（自动灌入 `.eda-agent/pcb-brief.yaml` 与 `.eda-agent/pcb-constraints.yaml`），绝不修改画布。" +
        "**在 P2 `pcb_layout` 绑定工单会话中，默认自动按绑定 `module_id` 锁定工单取件并在 `region_box` 内合法化（免人工框选！）；若主件尚在板框外，会自动读取 `.eda-agent/pcb-floorplan.yaml` 目标坐标做虚拟预落位并排外围，多主件模块传 `anchor_ref` 逐个预览。在已有 `ticket` 上可传 `candidate_label` 零重算一键切换 Corridor-NMS 备选候选或 `relaxed_bumper`，也可传 `micro_tier: 'turbo'` / `judge_mode: 'copper'` 难板重抽！**",
      parameters: buildEdaPcbInspectSelectionParams(ENV),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbInspectSelection(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_voxel_map",
      label: "3D 体素语义字符矩阵查看（多铜层）",
      description:
        "由 Rust 2-mil 三维体素网格实时降采样导出 0.5mm 宏观多铜层（L1 Top / L2 Bottom / Inner）ASCII 字符矩阵、器件符号坐标对照表、未连通线路告警 (!)、全层可打孔空位 (v) 以及当前 `Micro-Judge` 8 类硬件缺陷定位。比连续毫米浮点坐标更直观，方便规划器件挪格、走线走廊与过孔换层。严格只读，不写板。",
      parameters: edaPcbVoxelMapParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbVoxelMap(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_layout")) {

    pi.registerTool({
      name: "eda_pcb_trial_edit",
      label: "沙盒试排单步或组合姿态并对比指标 Diff（零写板）",
      description:
        "基于 eda_pcb_inspect_selection 返回的 ticket，在非华容道自由沙盒中试算 move / rotate / swap / batch（最多 3 步）编辑操作：中间步骤允许临时与邻件重叠（会正常落位、渲染新图并返回 pending_collisions 提示与推荐空位），且自动附带毫秒级 `Micro-Judge` 微裁判前后对比（`score_delta`、已消除/新增的 8 类硬件缺陷位号）；你可以继续串联 chain_from_proposal_id 把邻件挪开；收尾前把 pending_collisions 清零（ready_to_adopt=true）后再做 M4b 补引线核验与工作台一键采纳（全程零写板）。",
      parameters: edaPcbTrialEditParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaPcbTrialEdit(rt, params, signal),
    });

    pi.registerTool({
      name: "eda_pcb_preview_copper",
      label: "M4b 同层可核验铜线只读预览",
      description:
        "针对当前局部 ticket 触发嘉立创实板规则 + 焊盘回读的 M4b 同层可核验补线预览：返回官方线宽/间距规则、可直连线段数、不可自动生成铜线的未决项原因。严格只读，绝不写入铜线。",
      parameters: edaPcbPreviewCopperParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaPcbPreviewCopper(rt, params, signal),
    });

    pi.registerTool({
      name: "eda_pcb_voxel_plan",
      label: "3D 网格摆件微调与布线走廊/过孔规划",
      description:
        "与 eda_pcb_voxel_map 三维字符矩阵直接联动的离散规划工具：1) 按矩阵格点 (dcol/drow 或 col/row) 挪动/旋转外围器件（非华容道，中间可暂叠再消碰），挪件后自动执行毫秒级 `Micro-Judge` 微裁判并回报 `score_delta` 与 8 类硬件缺陷（消除/新增/残留位号）；2) 在三维数组上为指定网络涂走线走廊 (corridor)、指定过孔点 (via) 或局部禁布区 (keepout)，Rust 2-mil 路由器即时重算铜线并回传最新矩阵，同时把走廊同步到工作台。⚠️ 建议分小步调用：先用 part_moves（每次 2~5 颗件）完成摆件消碰，再单独一次传 route_hints 涂走廊/过孔，避免单次混塞超长 JSON。",
      parameters: edaPcbVoxelPlanParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbVoxelPlan(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_export_module_digest",
      label: "导出 P2 → P3 压缩模块交接摘要",
      description:
        "将当前局部模块的已定型几何占区（occupied_bbox_mm）、外引出口坐标/方向/信号类/优先级（exit_ports）、局部连线状态及人工锁定备注压缩落盘到 `.eda-agent/pcb-modules/<module_id>.yaml`（30~60 行 YAML），供 P3 整板跨模组连线消费，杜绝上下文膨胀。",
      parameters: edaPcbExportModuleDigestParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbExportModuleDigest(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE.startsWith("pcb_") || AGENT_ROLE === "audit" || AGENT_ROLE === "general") {
    const canWriteFullConstraints = AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const canWriteDesignConstraints = AGENT_ROLE === "pcb_floorplan";
    const canWriteAny = canWriteFullConstraints || canWriteDesignConstraints;
    pi.registerTool({
      name: "eda_pcb_constraints",
      label: canWriteFullConstraints
        ? "读写工程持久化 PCB 约束 (pcb-constraints.yaml)"
        : canWriteDesignConstraints
          ? "读写工程非锁 PCB 设计约束与线宽/留空规则 (pcb-constraints.yaml)"
          : "只读查询工程持久化 PCB 约束 (pcb-constraints.yaml)",
      description: canWriteFullConstraints
        ? "读写 `.eda-agent/pcb-constraints.yaml`（严禁删除或覆写已存在的 source='human' 人工锁定件或人工规则）：持久化锁定件（locked_refs）、器件四边装配留空（assembly_clearances，edges_mm 为 [上,右,下,左] 0~100 mm，同位号多条自动按边取最大合并，建议直接写单条合并值如 [2,2,2,12]）、受保护关键出口（protected_exits）、优先近脚（priority_targets）、脚名覆写（pin_name_overrides）与按网络/通配的线宽/间距/阻抗规则（net_rules）。"
        : canWriteDesignConstraints
          ? "读取 `.eda-agent/pcb-constraints.yaml` 全部约束，并支持 upsert/remove 除 `locked_refs` 外的全部非人工设计约束：器件四边装配留空（assembly_clearances，edges_mm 为 [上,右,下,左] 0~100 mm，支持插拔空间如 12mm，同位号建议直接合并写单条如 [2,2,2,12]）、网络线宽/间距/阻抗规则（net_rules）、受保护关键出口（protected_exits）、优先近脚（priority_targets）与脚名覆写（pin_name_overrides）；严禁触碰 locked_refs 或覆写已有 source='human' 条目。"
          : "只读查询 `.eda-agent/pcb-constraints.yaml`：查看人工锁定件（locked_refs）、装配留空（assembly_clearances）、受保护出口、优先近脚与网络线宽/阻抗规则（net_rules），确保规划/审单不触碰人工锁。",
      parameters: buildEdaPcbConstraintsParams(canWriteAny, canWriteFullConstraints),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbConstraints(rt, params, signal, ctx, canWriteAny, canWriteDesignConstraints),
    });
  }

  // 8.6 Legacy Macro-First Topology / Floorplan / Digest / Trunk Tools (hidden from Block-First roles!)
  if (
    AGENT_ROLE === "general" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_topology_matrix",
      label: "计算模块间耦合矩阵、电源树与宏观交叉热点（P1）",
      description:
        "基于 `.eda-agent/pcb-brief.yaml`（并可选结合当前实板主件坐标），计算模块间加权飞线耦合矩阵（时钟/差分/模拟高权重）、电源树供需拓扑及当前板面跨模块大交叉热点，为整板分区规划提供确定性依据。",
      parameters: edaPcbTopologyMatrixParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbTopologyMatrix(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_load_module_digests",
      label: "打包加载 P2 压缩模块边界摘要（P3）",
      description:
        "一次性读取 `.eda-agent/pcb-modules/*.yaml` 的全部压缩模块交接摘要（仅含占区包络 occupied_bbox_mm 与外引出口坐标/方向/优先级，不含局部微调过程），自动检查尚未完工的模块缺口并生成跨模组端口配对清单。",
      parameters: edaPcbLoadModuleDigestsParams,
      execute: (_toolCallId, _params, signal, _onUpdate, ctx) =>
        executeEdaPcbLoadModuleDigests(rt, signal, ctx),
    });
  }

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_floorplan")) {
    pi.registerTool({
      name: "eda_pcb_floorplan_preview",
      label: "几何核验整板分区与主件宏观落位预览（P1）",
      description:
        "按 PcbFloorplanSchema (pcb-floorplan/v1) 校验拟定的整板规划方案：检查分区是否超板框/同层重叠、主件是否超边距或中心距过近，并量化对比规划前后的跨模块宏观交叉数与加权曼哈顿长度。纯只读预览，不写画布。推荐直接传结构化 JSON 对象 `floorplan`（免手写 YAML 缩进错误）。\n" +
        "精确顶层字段：{ schema_version?: 'pcb-floorplan/v1', board_outline_mm?: { width, height, min_x?, min_y?, max_x?, max_y? }, power_tree?: [{ rail, from_ref, to_refs[], max_current_ma?, note? }], zones: [{ module_id, label, x_mm, y_mm, width_mm, height_mm, layer?: 'top'|'bottom'|'both', keepout_note? }], anchors: [{ ref, module_id, x_mm, y_mm, rotation_deg?, layer?: 'top'|'bottom', fixed?, rationale? }], inter_module_flows?: [{ from_module, to_module, nets[], signal_class?, preferred_corridor?, note? }], notes? }",
      parameters: edaPcbFloorplanPreviewParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbFloorplanPreview(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_save_floorplan",
      label: "校验并落盘整板布局规划契约 (pcb-floorplan.yaml + .md)",
      description:
        "在几何核验无阻断冲突且用户确认方案后，将整板电源树、模块分区、主件宏观坐标与跨区通信走廊落盘到 `.eda-agent/pcb-floorplan.yaml` 与 `.eda-agent/pcb-floorplan.md`，供 P2 局部布局与 P3 跨模组连线共同遵循。支持传 `use_latest_draft: true` 直接采纳最新 `eda_pcb_floorplan_draft` 合成的 `suggestedFloorplan`（免手抄长 YAML），或直接传结构化 JSON 对象 `floorplan`。",
      parameters: edaPcbSaveFloorplanParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbSaveFloorplan(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_trunk_route_preview",
      label: "基于压缩模块摘要规划跨模组主干信号与电源干线（P3 只读）",
      description:
        "仅消费 P2 产出的压缩模块出口摘要与占区包络，按信号优先级（时钟/差分/模拟 > 电源干线 > 低速）绕开异模块占区规划跨模组主干走廊、自动分配换层过孔坐标并暴露受阻出口，同时落盘 `.eda-agent/pcb-trunk-summary.yaml` 供 P4 终审。严格只读预览，绝不静默写铜。",
      parameters: edaPcbTrunkRoutePreviewParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbTrunkRoutePreview(rt, params, signal, ctx),
    });
  }

  // 8.7 P4 PCB Final Review & Full-Board Audit Tool (pcb_review & general — strictly read-only + report output)
  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_review")) {
    pi.registerTool({
      name: "eda_pcb_full_audit",
      label: "执行全板 DRC/DFM、跨 SCH/PCB 与信号完整性终审体检（P4）",
      description:
        "P4 PCB 终审专用全板体检工具：交叉核验 `.eda-agent/pcb-brief.yaml`、`.eda-agent/pcb-floorplan.yaml`、全部 `.eda-agent/pcb-modules/*.yaml` 压缩摘要、`.eda-agent/pcb-trunk-summary.yaml`、`.eda-agent/pcb-constraints.yaml`、实板几何间距/装配留空/丝印压焊盘及可选嘉立创官方 PCB DRC，自动输出签收结论（pass / needs_fix）、结构化可回派整改队列并自动落盘 `.eda-agent/pcb-review-report.md`。",
      parameters: edaPcbFullAuditParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbFullAudit(rt, params, signal, ctx),
    });
  }

  // 8.8 V4 Top-Down Macro Floorplan Draft, Work-Order Reconcile, PCB Gate, Ticket Context & Passive Array Planner

  // 8.8A P0 Board Outline & P1 Macro Floorplan Draft (pcb_floorplan & general)
  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_set_board_outline",
      label: "绘制或替换 PCB 矩形/圆角/倒角板框（边框层 Layer 11）",
      description:
        "PCB 编排专用板框绘制工具：在用户明确确认板框尺寸与倒角方式后，直接在嘉立创当前打开的 PCB 边框层（Layer 11）绘制直角矩形 (`rect`)、圆角矩形 (`rounded_rect`) 或 45° 斜角倒角矩形 (`chamfered_rect`)，并自动回读验证几何与器件数。支持几何幂等：若目标板框已存在且尺寸/形态一致（≤0.08 mm），直接返回 ok=true, idempotent=true, commit_state='COMMITTED' 而非报错；仅当现有板框不同且未传 replace_existing=true 时拒绝覆盖。",
      parameters: edaPcbSetBoardOutlineParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaPcbSetBoardOutline(rt, params, signal),
    });
  }

  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_floorplan")) {
    pi.registerTool({
      name: "eda_pcb_floorplan_draft",
      label: "生成 V4 宏观布局先验草案与互斥工单 (Macro + Rust Legalize)",
      description:
        "P1 宏观布局副驾驶工具：融合 `.eda-agent/pcb-brief.yaml`、自动加载的原理图空间先验 (`has_sch`)、`Macro` (`BoardFlow-HG v2.1`) 神经全局先验、25 步 `ref4_damped` 物理精修（去耦弹簧+8×8异形板网格密度+热分散+模数隔离+软板边吸引）与保长边 Guillotine / Rust `pcb_legalize` 多方案打分，一次生成合法零重叠互斥工单 `workOrders`、可直接落盘的 `suggestedFloorplan` 与可读 `asciiMap` 供与用户讨论迭代。传 `edgePreferences`（如 `{ J1:'W', J2:'S', 'T3-io':'S' }`）即可按用户意图调整接口/模块板边朝向！",
      parameters: edaPcbFloorplanDraftParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbFloorplanDraft(rt, params, signal, ctx),
    });
  }

  // 8.8B Legacy Macro-First Work-Order Partition Reconcile (hidden from Block-First roles!)
  if (
    AGENT_ROLE === "general" ||
    AGENT_ROLE === "pcb_handoff" ||
    (LEGACY_PCB_GATES && (AGENT_ROLE === "audit" || AGENT_ROLE === "pcb_floorplan"))
  ) {
    pi.registerTool({
      name: "eda_pcb_workorder_reconcile",
      label: "1 秒确定性位号/网表与互斥工单分区对账",
      description:
        "纯代码确定性对账引擎（支持零手抄一键自动采集）：\n" +
        "(1) **SCH 交接档案 vs PCB 实板对账**：直接传 `{}`（省略 `briefModules` / `pcbParts` / `pcbNets`）时，服务端自动读取 `.eda-agent/pcb-brief.yaml` 并实时采集当前打开的 PCB 画布完成权威对账——**严禁用 `eda_query` 逐颗抓取器件/焊盘再手工拼参**！\n" +
        "(2) **互斥工单分区对账**：仅传 `workOrders` 即可自动补齐实板 `boardRefs` 与 `boardOutline` 核验 100% 无漏件、零重叠、无越界；核验通过且附带板级身份时，服务端自动登记权威 `verifiedWorkOrdersHash` 供 `eda_pcb_gate(lock_floorplan)` 锁单。",
      parameters: edaPcbWorkorderReconcileParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbWorkorderReconcile(rt, params, signal, ctx),
    });
  }

  // 8.8C Legacy V4 PCB Gate State Machine Controller (hidden from Block-First & SCH roles!)
  if (
    AGENT_ROLE === "general" ||
    AGENT_ROLE === "pcb_handoff" ||
    (LEGACY_PCB_GATES &&
      (AGENT_ROLE === "orchestrator" ||
        AGENT_ROLE === "audit" ||
        AGENT_ROLE === "pcb_floorplan" ||
        AGENT_ROLE === "pcb_layout" ||
        AGENT_ROLE === "pcb_review"))
  ) {
    pi.registerTool({
      name: "eda_pcb_gate",
      label: "查询与推进 V4 PCB 阶段门禁与互斥工单状态机",
      description:
        "查询或推进 PCB V4 四阶段门禁状态机（S4/P1 交接就绪 mark_brief_ready[仅 audit/pcb_floorplan 可调，主会话勿调] → P1 宏观开局 start_floorplan / 锁工单 lock_floorplan → P2 异区并发派工 dispatch_local / 提交封盒摘要 submit_module_digest / 结单 complete_local / 失败上报 fail_local → P3 干线 start_trunk / complete_trunk → P4 终审 start_review / submit_review / 人工勾选回派 confirm_redispatch）。`pcb_layout` 角色省略 moduleId/dispatchEpoch 时自动使用进程绑定工单。",
      parameters: edaPcbGateParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbGate(rt, params, signal, ctx),
    });
  }

  // 8.8D P2 Bound Work-Order & Ticket Context Inspector (pcb_layout & general)
  if (AGENT_ROLE === "general" || (LEGACY_PCB_GATES && AGENT_ROLE === "pcb_layout")) {
    pi.registerTool({
      name: "eda_pcb_ticket_context",
      label: "读取当前 P2 绑定工单疆界与预览票据上下文",
      description:
        "P2 局部调优开工首选工具：核验本会话绑定的互斥模块工单（`moduleId`、`dispatchEpoch`、`refs[]` 白名单、`dnpRefs[]`、`regionBox` 物理疆界、`boundaryPorts` 进出口边、`subUnits[]` 子工种及 `layoutGuidelines`），并可选查询/续期当前工作台 live `ticket` 上下文。",
      parameters: edaPcbTicketContextParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbTicketContext(rt, params, signal, ctx),
    });

    // 8.8E P2-2B Deterministic Passive Array & Multi-Channel Flow Placer (pcb_layout & general)
    pi.registerTool({
      name: "eda_pcb_passive_array_plan",
      label: "2B 无源链与多通道对称阵列确定性流向排布器",
      description:
        "P2-2B 子工种专用确定性排布工具（`passive_array` / `hybrid_bank` 滤波、阵列及通用 IO 排针/按键/LED 单元）：" +
        "**强烈推荐零抄写直接传 `{}`（或仅传 `{ moduleId }`）**，默认 `auto_capture=true` 自动从门禁锁定工单与当前嘉立创 PCB 实板采集完整 `workOrder` + `parts` + `nets`！" +
        "沿工单 `boundaryPorts` 预设流向拉直通道实现天生 0 交叉、自动分离大磁环与 SMD 翼区、强制相邻磁环 90° 正交防互感（>=3.0mm 间距）、自动识别并脱敏 DNP 兼容件，并兼容排针/按键/LED 等通用 IO 阵列的确定性零碰撞排布。严格在工单 `regionBox` 内求解，只读预览不直接写板。",
      parameters: edaPcbPassiveArrayPlanParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbPassiveArrayPlan(rt, params, signal, ctx),
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_block_build",
      label: "局部异形成块或单块重塑（ModuleBlock）",
      description:
        "Block-First 局部成块工具：脱离板框在纯局部坐标系 (0,0) 为单个功能模块生成边界清晰的异形大拼块 ModuleBlock（精确子矩形碰撞体 collisionRects[]、真实凹凸边界出线口 ports[]、fillRatio 与多变体，绝不用假外接矩形替代）。自动无感运行 Micro + Micro-Judge + 毫秒级 Rust ROUTE3D 真实线宽沙盒预览布线（识别真实焊盘大小、封装内 NPTH 定位孔与元件腹下走线通道，按每网线宽/间距检查真实铜皮体积碰撞），返回 CAM 级语义色块 PNG。支持 PCB 脚本工具库内置成块器、已沉淀脚本、内联沙盒 script 或原地微调 nudges（微调保持原坐标系不漂移）；传 action=\"list\" 查看全部已构建拼块。主脑首次派工前用 action=plan 检查分组，选用候选时以 draft 建草案，后续携带 plan_revision，必要时 rollback。",
      parameters: buildEdaPcbBlockBuildParams(ENV),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbBlockBuild(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general") {
    const canApplyPack = AGENT_ROLE === "general";
    pi.registerTool({
      name: "eda_pcb_block_pack",
      label: "宏观异形搭积木拼板（Macro + 非矩形沙箱色块图）",
      description:
        "Block-First 宏观搭积木沙箱工具：以 Macro ONNX 整板先验（含已钉死块 Lock Inpainting）及 Agent 给定坐标为主权基准，仅做最小位移 OBB 刚体避碰与异形板框/挖槽合法化（块级刚体旋转仅支持 0/90/180/270°；任意径向角度须在块内计算）。存在底面器件时自动渲染左右并排 TOP/BOTTOM 双面高清色块图（去全局电源蜘蛛网、标明精准碰撞编号 C1..CN），顶层返回 diagnostics（碰撞对/越界/正反面利用率/逐块位移 displacement_mm/降级铜皮明细）与暂存单号 staged_id。可用 joint_escape 分配共同出口、试布并保存完整信号网，传 joint_escape_id 续布或复验。物理草案在复验时加 accept_plan=true 统一切换。多方案比较时配合 routing_control，逐轮试布、保留最佳并在未改善时恢复。",
      parameters: buildEdaPcbBlockPackParams(canApplyPack),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbBlockPack(rt, params, signal, ctx, canApplyPack),
    });
  }

  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "pcb_silkscreen" || AGENT_ROLE === "general") {
    const isSilkOnly = AGENT_ROLE === "pcb_silkscreen";
    pi.registerTool({
      name: "eda_pcb_patch",
      label: isSilkOnly
        ? "实板 2D/3D 截图与丝印检查点撤销（铜皮不可变）"
        : "沙箱终审对照 / 原子落盘 / 实板 DRC 与导出（pcb_review 专属闸门）",
      description: isSilkOnly
        ? "pcb_silkscreen 专属的只读真板 2D/3D 截图与自身丝印检查点撤销工具：仅开放 screenshot（支持 mode_3d 与 zoom_region_mm）、list_undo 与 undo（硬锁保护铜皮与布局检查点，绝不允许改动电气图元）。"
        : "pcb_review 专属的「沙箱→实板」唯一落盘闸门与验收工具：支持列出待审沙箱方案 (list_staged)、对照实际原理图与全板 Micro-Judge 审单并出高清色块图 (review_staged)、审毕经用户确认后按 staged_id 或 patch 原子落盘到实际 PCB (apply)、落盘后实板回读核对与挂起解除 (reconcile_landing，支持 accept_observed_stamp)、LIFO 一键撤销 (undo / list_undo)、3 次问题熔断追踪 (record_attempt / breaker_status)，以及实板官方详细分组 DRC (detailed_drc)、精准剩余飞线 (ratlines)、2D/3D 真板截图 (screenshot) 与制板文件导出 (export)。",
      parameters: (isSilkOnly ? edaPcbSilkPatchParams : edaPcbPatchParams) as typeof edaPcbPatchParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbPatch(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "pcb_silkscreen" || AGENT_ROLE === "general") {
    const isSilkOnly = AGENT_ROLE === "pcb_silkscreen";
    pi.registerTool({
      name: "eda_pcb_dfm_check",
      label: "PCB DFM 制造性检查",
      description: isSilkOnly
        ? "嘉立创生态丝印专项 DFM 复核工具（只读，强制 scope='silkscreen'）：核验 #18 丝印字符高度(≥0.80mm)/笔画线宽(≥0.15mm)/压焊盘(ss2pad)、本机 jlc-dfm 丝印距孔(ss2pth)/线宽(ssl_w)/器件本体压字(comp_body_has_ss)，以及文字互压、底层漏镜像与出板框。"
        : "pcb_review 专属的嘉立创生态实板 DFM 制造性与装配检查工具（全只读，绝不改板）：支持 scope='electrical'（P4 电气终审延后丝印）/ 'silkscreen'（P5 丝印复核）/ 'all'（全量）。1) L1 自动探测 EasyEDA Pro 原生官方 eda.pcb_Dfm；2) L2 运行嘉立创官方开源「嘉立创下单检查」无界面核心（18 项 PCB DFM + 7 项 SMT DFM + 可选同网络焊盘间距）并叠加本机 jlc-dfm 盘中孔/锐角/板边/装配与丝印补强，输出精确坐标/位号/网络/成本加价提示与可回派缺陷单；3) L3 可选传 open_in_external_dfm='jlc'|'cam350' 导出 Gerber 并一键拉起本机嘉立创 DFM 或 CAM350。",
      parameters: (isSilkOnly ? edaPcbSilkDfmCheckParams : edaPcbDfmCheckParams) as typeof edaPcbDfmCheckParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbDfmCheck(rt, params, signal, ctx),
    });
  }

  if (AGENT_ROLE === "pcb_review" || AGENT_ROLE === "general") {
    pi.registerTool({
      name: "eda_pcb_simulate",
      label: "PCB 后仿真与 SI/PI",
      description:
        "pcb_review 专属的落盘后实板后仿真与 SI/PI 核验工具（全只读，绝不改板，纯安全 Rust eda-core 驱动）：自动按实板铜层叠层与提取的真实走线/过孔/焊盘几何运行五大套件——1) dc_ir_drop（真实铜皮电阻网直流压降 ΔV 与 IPC-2152 走线温升 ΔT）；2) impedance_crosstalk（嘉立创叠层微带/差分特征阻抗 Z0/Zdiff 与同层长并行串扰 NEXT）；3) si_pi_geometry（Rust 确定性 SI/PI 几何审计：R2 3D 退耦环路、R3 差分等长耦合、R4 晶振敏感区入侵、R5 IC 退耦二分覆盖、R7 参考面回流、R8 散热焊盘过孔）；4) pdn_ac & signal_channel（寄生 RLC 提取 → Rust MNA 求解 PDN |Z11(f)| 反谐振与高速通道 S21/阶跃过冲）；5) thermal（功率器件稳态结温与热敏晶振邻距）。缺实测参数时严格披露 assumptions/missing_evidence，不伪造通过。",
      parameters: edaPcbSimulateParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbSimulate(rt, params, signal, ctx),
    });

    pi.registerTool({
      name: "eda_pcb_review_submit",
      label: "PCB 终审正式交卷与签收契约（写报告+硬门禁+精准回调）",
      description:
        "pcb_review 向 pcb_floorplan 正式提交终审结论的唯一结构化契约工具：按 review_stage（land_placement / electrical_signoff / final_export）在服务端强制核验当前铜皮/丝印版本的真机证据（electrical_signoff 签发 pass 时要求 ratlines/detailed_drc/dfm_electrical/simulate 4 项均在当前 copper_revision 下跑齐；官方飞线与 DRC 错误绝对不可豁免；静态 DFM/仿真确证误判可在 waivers[] 逐条登记 ≥8 字工程依据并落盘供用户审计），自动合并机器缺陷落盘 .eda-agent/pcb-review-contract.json 与完整不截断的 .eda-agent/pcb-review-report.md，并精准回调唤醒 pcb_floorplan。",
      parameters: edaPcbReviewSubmitParams,
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbReviewSubmit(rt, params, signal, ctx),
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "pcb_silkscreen" ||
    AGENT_ROLE === "general"
  ) {
    pi.registerTool({
      name: "eda_pcb_tool_search",
      label: "检索 PCB 脚本工具库索引（L1 渐进）",
      description:
        "PCB 脚本工具库（可执行工具 RAG）L1 轻量检索：按关键字、类别或类型（block / patch / analyze / cli_script）检索内置 Rust/神经求解器、丝印/SVG 绘图工具、高频 CLI 复合脚本与已沉淀脚本，仅返回极短摘要与使用统计（零上下文污染）。",
      parameters: edaPcbToolSearchParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaPcbToolSearch(rt, params, signal),
    });

    pi.registerTool({
      name: "eda_pcb_tool_spec",
      label: "读取 PCB 脚本工具库调用契约与参数 Schema（L2）",
      description:
        "PCB 脚本工具库 L2 契约按需加载：命中 tool_id 后读取其参数 JSON Schema、返回值约定、前置条件与示例；常规调用默认不返回 L3 源码，传 include_source=true 可查阅脚本源码（推荐先看 cli.open_or_switch_pcb 学习全功能 EasyEDA CLI 脚本写法）。",
      parameters: edaPcbToolSpecParams,
      execute: (_toolCallId, params, signal) =>
        executeEdaPcbToolSpec(rt, params, signal),
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "pcb_review" ||
    AGENT_ROLE === "pcb_silkscreen" ||
    AGENT_ROLE === "general"
  ) {
    const canCliDoc = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canCliScript = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canSandbox = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const isSilkOnly = AGENT_ROLE === "pcb_silkscreen";
    const canApplyTool = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_silkscreen" || AGENT_ROLE === "general";
    const toolRunDesc =
      AGENT_ROLE === "pcb_layout"
        ? "PCB 脚本工具库 L3 局部纯沙盒执行器（严禁写实板，仅限 apply=false 纯沙箱成块、局部返工与只读诊断）：1) mode='tool'（传 tool_id）：运行成块器（block.ic_bus_bank / block.ic_star_micro / block.circular_array 等）、局部返工与对齐尺子（place.rework_region / place.relative / place.array / route.joint_reroute，限 apply=false）或只读诊断（analyze.micro_judge / analyze.part_escape_hints 等）；2) mode='sandbox'（传 script）：在隔离纯 VM 沙盒用只读 pcb/geometry/blockBuilder 产出本绑定模块的 ModuleBlock（自动返回局部色块 PNG）或只读诊断。"
        : AGENT_ROLE === "pcb_review"
          ? "PCB 脚本工具库 L3 纯只读终审诊断与查板执行器（严禁微操改板！仅支持 mode='tool'）：仅限运行只读诊断工具（analyze.micro_judge / analyze.diagnose_bus / analyze.bottleneck / analyze.routing_global）与白名单只读查板/切屏工具（cli.open_or_switch_pcb / cli.board_info / cli.board_outline_read / cli.layers_stackup_read / cli.design_rules_summary / cli.components_summary_read / cli.components_geometry_read / cli.drc_ratlines_read）。严禁调用布线/铺铜/丝印/写板 CLI，发现问题一律结构化打回 pcb_floorplan！"
          : isSilkOnly
            ? "PCB 丝印与板面美工专属执行器（仅支持 mode='tool'，服务端强制铜皮不可变硬锁）：支持 silk.preview（只读双面丝印专图与空白区扫描）、silk.auto_designators（工业级分面摆位号）、silk.auto_annotations（排针引脚/交互/极性/铭牌标注）、silk.draw_svg（SVG 矢量/彩印绘图）、silk.annotate（声明式单件/文字/框线/填充/贴图精修，传 apply=true 原子写入实板或省略预演看图）以及白名单只读查板工具（cli.open_or_switch_pcb / cli.board_info / cli.board_outline_read / cli.components_summary_read / cli.components_geometry_read）。"
            : "PCB 脚本工具库 L3、全板布线/铺铜/电气精修与全量开放 EasyEDA CLI 统一入口（自动推断 mode，临时脚本直接即写即跑、无需先 eda_pcb_tool_save）：1) mode='tool'（传 tool_id）：1 步调用全板电气施工与确定性尺子工具（place.array / place.relative / place.rework_region / route.qfn_escape / route.power_fanout / route.bus_river / route.rust_3d / route.joint_reroute / route.edit_explicit / route.prune_redundant / route.gloss_45 / route.bus_plan / route.tune_* / coil.planar_spiral / route.gloss_tracks / route.ripup_nets / via.stitch_gnd / via.add / via.nudge_off_pad / via.resize / pour.gnd_plane，传 apply=true 原子写入实板或省略暂存为 staged_id）、只读诊断（analyze.routing_global / analyze.congestion_probe / analyze.via_pockets / analyze.bundle_inspect / analyze.part_escape_hints / analyze.micro_judge）、高频 CLI JS 脚本（cli.open_or_switch_pcb / cli.import_changes / cli.board_info / cli.design_rules_summary / cli.board_outline_read / cli.layers_stackup_read / cli.components_summary_read / cli.components_geometry_read / cli.drc_ratlines_read 及已沉淀脚本）与成块器（block.*）；2) mode='cli_doc'（传 doc_search 或 doc_class+doc_method）：三步渐进查本机权威 API/格式文档；3) mode='cli_script'（传 script，即写即跑）：全量开放实机 EasyEDA CLI 接口；4) mode='sandbox'（传 script）：隔离纯 VM 沙盒编写局部成块或只读诊断脚本。";
    pi.registerTool({
      name: "eda_pcb_tool_run",
      label: "统一执行器（PCB 脚本工具库 / 沙盒脚本 / 全量 CLI 查文档与脚本）",
      description: toolRunDesc,
      parameters: buildEdaPcbToolRunParams(canApplyTool, canCliDoc, canCliScript, canSandbox, isSilkOnly),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbToolRun(rt, params, signal, ctx, canApplyTool),
    });
  }

  if (
    AGENT_ROLE === "pcb_floorplan" ||
    AGENT_ROLE === "pcb_layout" ||
    AGENT_ROLE === "general"
  ) {
    const canSaveCli = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    const canSaveSandbox = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "pcb_layout" || AGENT_ROLE === "general";
    const canSavePatch = AGENT_ROLE === "pcb_floorplan" || AGENT_ROLE === "general";
    pi.registerTool({
      name: "eda_pcb_tool_save",
      label: "校验并沉淀可复用沙盒/CLI 脚本入 PCB 脚本工具库",
      description:
        canSaveCli && canSaveSandbox
          ? "将跑通的 PCB 沙盒脚本（block / patch / analyze）或全功能实机快速微调 CLI JS 脚本（cli_script）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，下次 1 步检索复用。"
          : canSaveCli
            ? "将跑通的全功能实机快速微调 CLI JS 脚本（cli_script）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，供后续快速微调 1 步检索复用。"
            : "将跑通的纯局部沙盒脚本（block / analyze）经安全审计与校验后沉淀为 PCB 脚本工具库 verified 工具，下次 1 步检索复用。",
      parameters: buildEdaPcbToolSaveParams(canSaveCli, canSavePatch),
      execute: (_toolCallId, params, signal, _onUpdate, ctx) =>
        executeEdaPcbToolSave(rt, params, signal, ctx),
    });
  }

  // WindowFreeze + PrefixComparator telemetry + 0.6 Lmax early compaction + external constraint ledger:
  // Freezes optional tools (`eda_analyze_image`, `ocr_datasheet_pages`, `search_parts_memory`, `eda_advisor`)
  // and advisor system-prompt guidance once per compaction window so mid-window settings toggles never
  // bust the provider prompt cache.
  harness = registerHarnessEfficiency(pi, {
    role: AGENT_ROLE,
    piHomeDir,
    readToolsEnabledState: () => rt.readToolsEnabledState(),
    isAdvisorToolEnabled: () =>
      isAdvisorToolEnabledForRole(AGENT_ROLE, piHomeDir) && advisor.isToolModeActiveForRole(),
    getAdvisorSystemPromptGuidance: () => advisor.getSystemPromptGuidance(),
    onBeforeAgentStartReset: (event) => {
      rt.pcbTurn.parentNotified = false;
      rt.pcbTurn.pendingPassReview = false;
      if (
        event.messageType === "custom" &&
        event.message?.customType === COT_CIRCUIT_BREAKER_CUSTOM_TYPE
      ) {
        const details = event.message.details as { reason?: unknown } | undefined;
        const reason =
          typeof details?.reason === "string" && details.reason.trim()
            ? details.reason.trim()
            : "COT_CIRCUIT_BREAKER";
        if (reason !== "PREFILL_DOWNGRADE") {
          advisor.notifyExternalStall(reason);
        }
      }
    },
  });

  // Seamless zero-new-tool fallback wakeup for Block-First PCB child sessions (`pcb_layout` / `pcb_review`):
  // If the child finishes a turn (after any `ask_user` interaction completes) without an earlier tool-hook
  // having scheduled `notify_parent` (e.g. review passed but user deferred landing, or child hit a blocker),
  // schedule parent wakeup right before `agent_settled` fires. Skips cleanly if user explicitly aborted.
  pi.on("agent_end", async (event, ctx) => {
    if (!rt.env.currentSessionId || rt.pcbTurn.parentNotified) return;
    if (
      rt.env.agentRole !== "pcb_layout" &&
      rt.env.agentRole !== "pcb_review" &&
      rt.env.agentRole !== "pcb_silkscreen"
    ) {
      return;
    }
    const msgs = Array.isArray((event as { messages?: unknown[] })?.messages)
      ? ((event as { messages: Array<{ stopReason?: string }> }).messages)
      : [];
    const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : undefined;
    if (lastMsg?.stopReason === "aborted") return;
    if (rt.env.agentRole === "pcb_layout") {
      const modId = rt.pcbTurn.lastBlockId || rt.env.boundModuleId || "pcb-layout";
      const isReworkSession = rt.env.boundReworkRefs.length > 0;
      const reworkStagedId = rt.pcbTurn.lastStagedId || "";
      const isErr = lastMsg?.stopReason === "error";
      await rt.notifyPcbParent(ctx.cwd, {
        task_id: isReworkSession && reworkStagedId ? reworkStagedId : modId,
        module_id: modId,
        gate_action: isReworkSession ? "region_rework_ready" : "layout_feedback",
        verdict: isErr ? "error" : isReworkSession && reworkStagedId ? "pass" : "needs_review",
        summary: isErr
          ? `${isReworkSession ? "热区原地返工" : "局部成块"}子会话 (${modId}) 本轮执行异常中断，请查看详情`
          : isReworkSession && reworkStagedId
            ? `热区原地返工子会话 (${modId}) 已完成沙箱推演并产出 staged_id=${reworkStagedId}，请审核预览图与分诊摘要后决定是否一步原子落盘`
            : `${isReworkSession ? "热区原地返工" : "局部成块"}子会话 (${modId}) 本轮已结束，请查看回复摘要与分诊结论`,
      });
    } else if (rt.env.agentRole === "pcb_silkscreen") {
      const isErr = lastMsg?.stopReason === "error";
      await rt.notifyPcbParent(ctx.cwd, {
        task_id: "pcb-silkscreen",
        gate_action: isErr ? "silkscreen_feedback" : "silkscreen_landed",
        verdict: isErr ? "error" : "pass",
        summary: isErr
          ? "pcb_silkscreen 丝印与板面美工子会话执行异常中断，请查看详情"
          : "pcb_silkscreen 丝印整理/标注/SVG美工已完成（铜皮零改动），可触发 pcb_review 最终导出",
      });
    } else {
      const stagedId = rt.pcbTurn.lastStagedId || "pcb-review";
      await rt.notifyPcbParent(ctx.cwd, {
        task_id: stagedId,
        gate_action: "review_feedback",
        verdict: "incomplete_no_submit",
        summary: rt.pcbTurn.pendingPassReview
          ? `沙箱暂存单 ${stagedId} 本轮已完成审单但尚未调用 eda_pcb_review_submit 正式交卷，请查看最新回复摘录决定下一步`
          : `pcb_review 本轮已结束但未调用 eda_pcb_review_submit 正式交卷（服务端未签收），请查看摘要或催其补交`,
      });
    }
  });
}
