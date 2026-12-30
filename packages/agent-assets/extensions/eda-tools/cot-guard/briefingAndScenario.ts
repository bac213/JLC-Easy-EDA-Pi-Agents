import {
  COT_PLAN_TAG,
  DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
  DEFAULT_MAX_AUTO_RECOVER,
  DEFAULT_SOFT_WARN_TOKENS,
  DEFAULT_STALL_TIMEOUT_MS,
  formatInt,
  formatIssuesPhrase,
  formatPartsPhrase,
  formatSceneContext,
  type CotDynamicScenario,
  type CotTelemetry,
  type CotTriggerState,
} from "./config";

export function buildSysBriefing(
  state: CotTriggerState,
  telemetry: CotTelemetry,
  maxTokens = DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
): string {
  const scene = formatSceneContext(telemetry);
  const issues = formatIssuesPhrase(telemetry);
  const limitLabel = maxTokens >= 1024 ? `${Math.round(maxTokens / 1024)}k` : `${maxTokens}`;

  switch (state) {
    case "CIRCUIT_BREAKER_32K": {
      const tokens = formatInt(telemetry.prevCotTokens ?? maxTokens);
      const elapsedPart = telemetry.prevElapsedSec ? `，耗时 ${telemetry.prevElapsedSec}s` : "";
      const attempt = telemetry.recoverAttempt ?? 1;
      const maxRecover = telemetry.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
      return `⚠ [系统情况通报 · 32k 思考熔断] 上一轮单步思考已达 ~${tokens} tokens（超过 ${limitLabel} 红线${elapsedPart}）仍未输出工具调用，判定为陷入思考自旋；系统已自动熔断并清理残缺草稿，现启动第 ${attempt}/${maxRecover} 次收敛重跑。当前现场：${scene}${issues ? `，${issues}` : ""}。`;
    }
    case "STALL_TIMEOUT": {
      const stallSec = telemetry.stallSec ?? Math.round(DEFAULT_STALL_TIMEOUT_MS / 1000);
      const tokens = formatInt(telemetry.prevCotTokens ?? 0);
      const attempt = telemetry.recoverAttempt ?? 1;
      const maxRecover = telemetry.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
      return `⚠ [系统情况通报 · 流式思考停滞] 上一轮思考流静默超过 ${stallSec}s 未返回新内容（累计 ~${tokens} tokens），系统已自动中断并启动第 ${attempt}/${maxRecover} 次续跑。当前现场：${scene}${issues ? `，${issues}` : ""}。`;
    }
    case "REWORK_GATED": {
      const phasePart = telemetry.phase ? `，阶段=${telemetry.phase}` : "";
      const attemptPart = telemetry.attemptCount && telemetry.attemptCount >= 2 ? `，已是第 ${telemetry.attemptCount} 轮迭代` : "";
      const issuePart = issues ? `，最新回执${issues}` : "";
      return `ℹ [系统情况通报 · 返工收敛] 当前推进 ${scene}${phasePart}${attemptPart}${issuePart}。`;
    }
    case "SOFT_WARN_16K": {
      const tokens = formatInt(telemetry.prevCotTokens ?? DEFAULT_SOFT_WARN_TOKENS);
      const elapsedPart = telemetry.prevElapsedSec ? `耗时 ${telemetry.prevElapsedSec}s，` : "";
      return `ℹ [系统情况通报 · 思考节奏预警] 上一轮思考消耗 ${tokens} tokens（${elapsedPart}已超 16k 预警线）。当前现场：${scene}，本轮请显式压缩推演篇幅。`;
    }
    case "NORMAL_ACTIVE":
    default: {
      const phasePart = telemetry.phase ? `，阶段=${telemetry.phase}` : "";
      const issuePart = typeof telemetry.issueCount === "number" ? `，当前缺陷=${telemetry.issueCount} 项` : "";
      return `ℹ [系统情况通报 · 当前进度] ${telemetry.roleLabel}｜${scene}${phasePart}${issuePart}。`;
    }
  }
}

export function buildRoleProtocol(role: string, t: CotTelemetry): string {
  const partsPhrase = formatPartsPhrase(t);
  const tagNote = `原生思考模型直接在思考通道内顺着这个节奏收束即可；若无独立思考通道，则用唯一标签 <${COT_PLAN_TAG}>...</${COT_PLAN_TAG}> 包裹后直接调工具`;

  switch (role) {
    case "script":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `动工具前只做极简 3 步收束，避免在脑内陷入自由发散心算（${tagNote}）：`,
        `1. [现状锚点] 快速看清${partsPhrase}当前最关键的 1~3 个客观问题（若 clean=true 且目视无大绕线/错层/孤岛电源符，直接 commit）。`,
        `2. [低成本试错边界] 沙盒重渲仅需 50ms，且原理图允许清晰 90° 正交交叉；优先按 placements[].pins 粗调 1~3 颗核心件跑一次 sandbox 看真实渲染图，不把精力耗在脑内穷举旋转与逐段交叉上（≤2 轮收口）。`,
        `3. [阻塞快切] 若遇外部已落盘锚点缺失 / update_page 明细表未就绪等限制，直接切兼容路径（place+connect 或当前图幅安全区），不反复空算。`,
      ].join("\n");
    case "pcb_layout":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `纯沙箱局部成块收敛遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 锁定${partsPhrase}在 CAM 色块图或 Micro-Judge 里最扎眼的 1 个主矛盾（拥堵/极性/外露接口朝向/底层镜像）。`,
        `2. [低成本试错边界] 优先用 nudges / select_variant（底层翻面直接用 placeByPin 免手算 M_y 镜像）单步验证；局部块以 0 碰撞、退耦就近、出口畅通为准，不为个别弱 warn 或 0.1mm 坐标反复推翻，也不写暴力枚举脚本。`,
        `3. [止损收口] preview_route 连续 2 次超时/异常即凭 0 碰撞几何收口并如实回报主脑，不死磕。`,
      ].join("\n");
    case "pcb_review":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `纯终审与落盘签收遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前处于「沙箱审单/原子落盘」还是「落盘后四重真机终审（官方 DRC/飞线 → DFM → 后仿真 → 截图）」。`,
        `2. [零微操硬边界] 严禁尝试布线、挪件、铺铜、改丝印或写板 CLI；任何阻断缺陷一律提取精准坐标/网名/位号与 recommended_repair_scope（live_micro / sandbox_repack）直接结构化打回 pcb_floorplan。`,
        `3. [达标即签收] 四重闸门全部 0 阻断错误时，立即 record_lesson_feedback 并按需 export / 拉起外部生态客户端复核。`,
      ].join("\n");
    case "selection":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `单模块选型与核验遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前缺的是哪一项硬证据（库存与 EDA 封装 UUID、官方 PDF 手册引脚页，还是 eda_sch_electrical_verify 验算回执）。`,
        `2. [达标即锁] 电气裕量、实时库存与基础库均达标的成熟料直接锁定，不在等价候选料之间反复横向拉扯；手册存疑直接按页精读，绝不凭印象盲猜。`,
        `3. [早暴露硬伤] 发现压差/发热/停产/电压域硬冲突时，直接整理 2~3 个备选调 ask_user 拍板。`,
      ].join("\n");
    case "audit":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `S4 终审与 PCB 交接建档遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 三关分报（机器电气底线 / 逐脚未知项三态 / 独立视觉四问），第一时间把真硬伤与轻微瑕疵分开。`,
        `2. [克制动刀] 0 电气错误、0 重叠穿件即果断收口，未核实项如实记入 open_items 绝不涂绿；不为了无害 90° 正交交叉或顶部朝上 GND 大拆重画。`,
        `3. [交接清晰] pcb-brief.yaml 遇共享电源退耦归属歧义直接标 uncertain_items 一次性 ask_user，不靠容值盲猜。`,
      ].join("\n");
    case "orchestrator":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `SCH 总控编排遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确主会话此刻需要推进的唯一宏观动作（拆页规划 / 锁定蓝图 / 派发子会话 / S4 收口交棒 PCB）。`,
        `2. [守住边界] 选型、画图、逐页审计均交子会话处理，不在主会话脑内替下游推演阻容参数或逐条走线细节；派发后直接收尾等自动回调，不循环轮询。`,
        `3. [打包决策] 架构级关键取舍用 ask_user 一次性打包确认。`,
      ].join("\n");
    case "pcb_floorplan":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `PCB 总编排与主施工遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 明确当前处在开局转板/板框约束、局部成块调度、宏观拼板、跨块布线铺铜，还是响应终审打回的分级修正。`,
        `2. [施工策略优先于死磕] 局部难块派 pcb_layout 不代算；实板布线线宽挡道立即用 net_widths_mm 局部降宽，2 层板非 GND 全通后立刻 pour.gnd_plane 铺地闭环再补少数孤岛，单网连撞 2 次 NoPath 立即查 analyze.bottleneck 或 route.ripup_nets 换路，严禁手搓大斜线。`,
        `3. [分级响应打回] 收到 pcb_review 的 DRC/DFM/仿真打回单时，轻度尾项在实板精准微操秒修，重度结构问题退回沙盘改块重拼再交审。`,
      ].join("\n");
    case "pcb_silkscreen":
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `PCB 丝印与板面美工遵循 3 步短节奏（${tagNote}）：`,
        `1. [现状锚点] 核对当前板面空白区、位号整理结果或丝印专图上的洋红告警（压盘/压孔/字撞字/底层镜像/出框）。`,
        `2. [先跑引擎再精修] 绝不靠脑算手工排列全板位号——先用 silk.auto_designators 与 silk.auto_annotations 打底，SVG 图案先用 silk.draw_svg(apply=false) 看预演图确认造型与无压盘，再做 1~2 轮 silk.annotate 精修。`,
        `3. [DFM 收口] 跑完 eda_pcb_dfm_check(scope="silkscreen") 确认 0 Blocker 并拍真板 screenshot 复核观感后直接收口。`,
      ].join("\n");
    default:
      return [
        `[工程思考收敛协议｜${t.roleLabel}]`,
        `动工具前只做极简 3 步收束（${tagNote}）：`,
        `1. [现状锚点] 1 句话看清${partsPhrase}当前最核心的诉求或客观卡点。`,
        `2. [最小试错边界] 避免在脑内反复推演全部替代方案；挑最稳妥的最小可行一步先用工具实测。`,
        `3. [开始动手] 理清即直接发出下一条工具调用或明确提问。`,
      ].join("\n");
  }
}

export function buildRecoveryAssistantAnchor(state: "CIRCUIT_BREAKER_32K" | "STALL_TIMEOUT", t: CotTelemetry): string {
  const scene = formatSceneContext(t);
  const issues = formatIssuesPhrase(t) || "先看眼下最直接的下一步";
  const attempt = t.recoverAttempt ?? 1;
  const maxRecover = t.maxRecover ?? DEFAULT_MAX_AUTO_RECOVER;
  const reasonLead =
    state === "STALL_TIMEOUT"
      ? `收到系统停滞通报了——上一轮思考流静默超过 ${t.stallSec ?? 90}s（累计 ~${formatInt(t.prevCotTokens ?? 0)} tokens）卡住没推进，先把之前的分支放一放。`
      : `收到系统熔断通报了——上一轮确实越算越细，思考飙到 ~${formatInt(t.prevCotTokens ?? DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS)} tokens${t.prevElapsedSec ? `（${t.prevElapsedSec}s）` : ""}还在打转，反倒没出手验证。`;

  return [
    `${reasonLead}这轮（第 ${attempt}/${maxRecover} 次自动续跑）不追求一步想透全部细节，退回最简单、最稳妥的一步先动起来试试看：`,
    "",
    `<${COT_PLAN_TAG}>`,
    `├── [刚才卡在哪]: ${scene}；眼下真正要面对的其实就这几项（${issues}），不用一口气把所有完美细节全算透。`,
    `├── [最小可行一步]: 挑成本最低、最稳妥的 1 步先动手试一次（无害 90° 交叉先接受；真撞工具或内核硬限制就直接切兼容路径或 ask_user），跑完看实测反馈再说吧？`,
    `└── [开始动手]: 直接发出这 1 条工具调用（或向用户简洁确认）。`,
    `</${COT_PLAN_TAG}>`,
    "",
    `好，先把刚才纠结的分支全收起来，直接动手走这一步。`,
  ].join("\n");
}

export function detectLiveScenario(role: string, t: CotTelemetry): CotDynamicScenario {
  const normRole = role.trim().toLowerCase() || "general";
  const issuesText = t.issuesSummary ?? "";
  const hasIssues = typeof t.issueCount === "number" ? t.issueCount > 0 : Boolean(issuesText.trim());
  const tool = (t.lastToolName ?? "").trim().toLowerCase();

  switch (normRole) {
    case "script": {
      if (
        /未找到端点|外部跨块锚点缺失|not found.*endpoint/i.test(issuesText) ||
        (t.blockedBySandbox && /未找到端点|锚点/i.test(issuesText))
      ) {
        return "script:cross_block_missing";
      }
      if (t.sheetUninitialized || /明细表定义尚未就绪|title_block_uninitialized|sheet_overflow/i.test(issuesText)) {
        return "script:sheet_uninitialized";
      }
      if (t.phase === "verify") {
        return "script:verify";
      }
      if (t.phase === "review" || /错网|未接|悬空|electrical_issues/i.test(issuesText)) {
        return "script:review_electrical";
      }
      if (hasIssues) return "script:sandbox_issues";
      if (t.phase === "sandbox" || t.issueCount === 0) return "script:sandbox_clean";
      return "default";
    }
    case "pcb_layout": {
      if ((t.previewRouteFailCount ?? 0) >= 2) return "pcb_layout:preview_stopped_2x";
      if ((t.intraBlockCollisions ?? 0) > 0) return "pcb_layout:hard_collision";
      if ((t.previewRouteFailCount ?? 0) === 1) return "pcb_layout:preview_failed_1x";
      if (Boolean(t.microJudgeDefects) || hasIssues) return "pcb_layout:micro_judge_warn";
      if (t.intraBlockCollisions === 0) return "pcb_layout:clean_ready";
      return "default";
    }
    case "pcb_review": {
      if ((tool === "eda_pcb_dfm_check" || tool === "eda_pcb_simulate") && hasIssues) {
        return "pcb_review:dfm_or_sim_failed";
      }
      if ((t.drcCount ?? 0) > 0 || (t.unroutedCount ?? 0) > 0 || (t.zeroLengthCount ?? 0) > 0) {
        return "pcb_review:drc_violations";
      }
      if (tool === "eda_pcb_patch" && t.phase === "staged_review") return "pcb_review:staged_review";
      return "default";
    }
    case "selection": {
      if (t.verifyStatus === "FAIL" || t.verifyStatus === "UNKNOWN" || tool === "eda_sch_electrical_verify" && hasIssues) {
        return "selection:verify_failed";
      }
      if (tool.startsWith("mcp__pdf_reader__") || tool === "ocr_datasheet_pages") {
        return "selection:datasheet_ready";
      }
      if (tool === "search_parts" || tool === "query_parts_catalog" || tool === "search_subcircuits") {
        return "selection:parts_ready";
      }
      return "default";
    }
    case "library": {
      if (tool === "eda_lib_build_device" && hasIssues) {
        return "library:gate_blocked";
      }
      if (tool === "eda_lib_build_device" && !hasIssues) {
        return "library:built_review";
      }
      if (tool === "eda_lib_search_footprint") {
        return "library:footprint_search";
      }
      return "default";
    }

    case "audit": {
      if (tool === "eda_pcb_handoff_scan" || tool === "eda_pcb_overview" || tool === "eda_pcb_save_brief") {
        return "audit:handoff_brief";
      }
      if ((t.auditHardBlockerCount ?? 0) > 0 || (t.drcCount ?? 0) > 0 || hasIssues) {
        return "audit:hard_blockers";
      }
      if (t.auditHardBlockerCount === 0 || (tool === "eda_sch_audit" && !hasIssues)) {
        return "audit:zero_hard_blockers";
      }
      return "default";
    }
    case "orchestrator": {
      if (tool === "subsession" || Boolean(t.activeSubsessions)) return "orchestrator:subsession_callback";
      if (tool === "update_plan" || tool === "search_design_schemes" || tool === "eda_project_overview") {
        return "orchestrator:planning";
      }
      return "default";
    }
    case "pcb_floorplan": {
      if (
        (t.layerCount === 2) &&
        t.nonGndUnroutedCount === 0 &&
        (t.gndUnroutedCount ?? 0) > 0
      ) {
        return "pcb_floorplan:two_layer_gnd_only";
      }
      if ((t.zeroLengthCount ?? 0) > 0) return "pcb_floorplan:zero_length_ratlines";
      if (Boolean(t.failedRouteNets) || /NoPath|BudgetExceeded/i.test(`${issuesText} ${t.routingHints ?? ""}`)) {
        return "pcb_floorplan:route_nopath";
      }
      if ((t.packConflictCount ?? 0) > 0 || (tool === "eda_pcb_block_pack" && hasIssues)) {
        return "pcb_floorplan:pack_conflict";
      }
      if (tool === "subsession" || tool === "eda_pcb_block_build") {
        return "pcb_floorplan:block_dispatch";
      }
      return "default";
    }
    default:
      return "default";
  }
}
