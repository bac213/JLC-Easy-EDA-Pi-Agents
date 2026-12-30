import {
  COT_PLAN_TAG,
  DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
  formatIssuesPhrase,
  formatPartsPhrase,
  formatSceneContext,
  type CotTailAnchor,
  type CotTelemetry,
  type CotTriggerState,
} from "./config";
import {
  buildRecoveryAssistantAnchor,
  buildRoleProtocol,
  buildSysBriefing,
  detectLiveScenario,
} from "./briefingAndScenario";

function buildRoleAssistantAnchor(role: string, t: CotTelemetry): string {
  const scene = formatSceneContext(t);
  const partsPhrase = formatPartsPhrase(t);
  const issues = formatIssuesPhrase(t);
  const scenario = detectLiveScenario(role, t);

  switch (role) {
    case "script": {
      const issueClause = issues || "先核对最新回执里的客观指标与渲染图";
      if (scenario === "script:cross_block_missing") {
        return [
          `收到系统通报。当前 ${scene} 沙盒直接报了跨块外部端点缺失（${issueClause}），这种时候在沙盒里继续硬算坐标只会空转。直接退回兼容路径落地连线省事得多：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；沙盒找不到已落盘外块引脚（${issueClause}），先别在沙盒里死磕了。`,
          `├── [阻塞快切 & 停损检查]: 直接切兼容路径 eda_sch_place(block_action="place") 摆好本块，再用 eda_sch_connect 接上实板外块引脚试试看？`,
          `└── [开始动手]: 发出 eda_sch_place(block_action="place") 调用（如属蓝图引脚错配则直接 ask_user）。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `不空算了，直接切兼容路径动手。`,
        ].join("\n");
      }
      if (scenario === "script:sheet_uninitialized") {
        return [
          `收到系统通报。当前图页立创明细表定义未就绪，update_page 改不了 A3 也关不掉标题栏，再怎么重试扩图都会白耗轮次。直接按当前图幅可用安全区来排更稳：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；图幅升级已确认受内核限制（${issueClause}），停掉一切 update_page 重试。`,
          `├── [安全区收口 & 停损检查]: 先避开右下角 title_block_bbox，按当前图幅可用区用 explicit_moves 或局部挪位收进框内试试看？真装不下再考虑拆页。`,
          `└── [开始动手]: 下一条排布或挪位工具调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `放弃无效重试，直接按安全区动手。`,
        ].join("\n");
      }
      if (scenario === "script:verify") {
        return [
          `收到系统通报。当前全部分块均已落盘进入整页验收态（${scene}），切勿再调用 eda_sch_place(block_action="sandbox" / preview_only=true)：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；全部块已 commit，核对整页网表/DRC/审计/渲染是否还有未清零的硬伤（${issueClause}）。`,
          `├── [整页收口 & 停损检查]: 有具体错线/穿件就用 eda_sch_edit / eda_sch_connect 定点修，需整页居中排齐就调 eda_sch_tidy；若已 0 错 0 警且通过审计渲染，直接调 submit_artifact(finalize=true) 结束本轮，绝不回头重跑分块沙盒。`,
          `└── [开始动手]: 发出下一条定点修复、整页验收或 submit_artifact 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `全块已落盘，直接整页收口。`,
        ].join("\n");
      }
      if (scenario === "script:review_electrical") {
        return [
          `收到系统通报。现在已经落盘在连线/验收态（${scene}），重点就是修净这几处电气问题（${issueClause}），不用回头把通顺的布局大拆重来：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；现在哪几个端点还没通或错网？（${issueClause}），精准锁定。`,
          `├── [定点修网 & 停损检查]: 只补或改这几处异常引脚/旗标，不去大动已经连通好的器件与导线；修完立刻调 block_action="reviewed" 复验试试看？`,
          `└── [开始动手]: 下一条定点 eda_sch_connect / eda_sch_edit 或 reviewed 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修异常端点，直接动手。`,
        ].join("\n");
      }
      if (scenario === "script:sandbox_clean") {
        return [
          `收到系统通报。${partsPhrase} 沙盒已经 0 硬碰撞，快扫一眼渲染图确认没有明显别扭的地方就能干脆落盘：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；当前 0 项硬告警，快速目视扫一眼有没有跨件大 U 弯、孤岛电容排、错层或竖排电源符。`,
          `├── [审美快判 & 停损检查]: 画面顺眼就直接 block_action="commit" 一次落盘；真有 1~2 颗明显别扭的再按 placements[].pins 微调 1 次重渲看看？`,
          `└── [开始动手]: 直接 commit 或轻量 sandbox 微调。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看清就落盘，不拖泥带水。`,
        ].join("\n");
      }
      // script:sandbox_issues or default
      const specificHint = /绕线过长|U\s*弯/i.test(issues)
        ? "先把拉出大 U 弯的那 1~2 颗偏置/附属件直接挪到宿主引脚旁，按 placements[].pins 算坐标试试看？"
        : /电源符|竖排|倒置/i.test(issues)
          ? "先调整触发竖排/倒置电源符的那 1~2 颗器件朝向或位置，按 placements[].pins 算好坐标试试看？"
          : /失齐|错层/i.test(issues)
            ? "先把错层的那几颗电容对齐同一水平 Y，按 placements[].pins 核一下坐标试试看？"
            : "先解决直接引发告警的 1~3 颗核心件，按 placements[].pins 给的新坐标/朝向意见试试看？";
      const iterNudge =
        (t.attemptCount ?? 0) >= 2
          ? `这已经是第 ${t.attemptCount} 轮微调了，核心硬伤消掉、无害 90° 正交交叉就先接受，跑完这轮顺眼就落盘吧？`
          : "原理图的线是允许清晰 90° 正交交叉的，还是不要在脑内穷举多种旋转替代方案或逐段导线交叉；先跑 1 次 sandbox 看真实渲染图试试看吧？";
      return [
        `收到系统通报。眼下在推进${partsPhrase}${issues ? `，${issues}` : ""}。我最容易钻的牛角尖，就是对着这些器件在脑子里把各种旋转角和每条线交叉来回推翻重算十几遍，写了几万 token 还没出手——其实 sandbox 重渲只要 50 毫秒，先动手试一次看图比盲算省事多了。`,
        "",
        `待会儿我就顺着这个短节奏快速理一遍思路，理完直接调工具：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在是什么情况？（${issueClause}），快速看看现状。`,
        `├── [只改 1~3 颗 & 停损检查]:`,
        `│   ├── 改动目标: ${specificHint}`,
        `│   └── 停损线: ${iterNudge}`,
        `└── [开始动手]: 下一条工具调用（若遇硬阻塞则直接切兼容路径或 ask_user）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `就按这个节奏走，收完回执直接动手。`,
      ].join("\n");
    }

    case "pcb_layout": {
      const issueClause = issues || "快速扫一眼 CAM 色块图、焊盘朝向与 Micro-Judge 摘要";
      if (scenario === "pcb_layout:preview_stopped_2x") {
        return [
          `收到系统通报。preview_route 已经连续 ${t.previewRouteFailCount} 次超时/异常了，按 2 次止损红线别再做删件对照实验或盲猜底层超时原因：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；预览布线连续受限，先核对 intra_block_collisions 是否为 0、退耦与外露接口朝向是否到位。`,
          `├── [止损收口]: 局部沙盒不是全板布线验收——只要几何 0 碰撞、出口畅通，就直接凭当前拼块收口并如实注明预览受限原因回报主脑吧？`,
          `└── [开始动手]: 直接结束本轮回报主脑（若有硬碰撞则仅修碰撞后收口）。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `果断止损，不空转。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:hard_collision") {
        return [
          `收到系统通报。当前 ${scene} 还有 ${t.intraBlockCollisions} 处硬碰撞（洋红框），其他弱告警先放一边，先把碰撞彻底清零再看：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；洋红框硬碰撞在哪几颗之间？（${issueClause}），先盯紧重叠对。`,
          `├── [先清碰撞 & 停损检查]: 只用 nudges 把撞在一起的件拉开或调整到背面（底层用 placeByPin 免手算 M_y 镜像），先别顺手折腾 0.1mm 级美学微调，跑完看 0 碰撞再说吧？`,
          `└── [开始动手]: 下一条 eda_pcb_block_build(nudges=...) 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `先消碰撞，立刻试跑。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:preview_failed_1x") {
        return [
          `收到系统通报。${scene} 这次 preview_route 超时/异常，先看几何有没有硬拥挤，别急着写复杂脚本：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；预览受限（${issueClause}），先扫一眼色块图看通道是不是被堵死了。`,
          `├── [轻量试探 & 停损检查]: 稍微拉开拥挤口用 nudges 再试 1 次看看；如果下一次预览依然超时但几何 0 碰撞、出口畅通，就直接收口回报主脑吧？`,
          `└── [开始动手]: 下一条轻量 nudges 试跑或直接收口回报。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `试探一次，见好就收。`,
        ].join("\n");
      }
      if (scenario === "pcb_layout:clean_ready") {
        return [
          `收到系统通报。${scene} 已经 0 碰撞，扫一眼外露接口朝向和出线边是否贴合主脑要求，达标就直接收口吧：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；当前 0 碰撞，快速确认外露插口朝外、退耦紧贴、出线边对上 edge_preference。`,
          `├── [收口判断]: 关键硬指标全达标就不再为了 0.1mm 完美主义继续刷轮次，直接汇报拼块尺寸、填充率与实测距吧？`,
          `└── [开始动手]: 简洁回报主脑收尾。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `干净收敛，准备交卷。`,
        ].join("\n");
      }
      // pcb_layout:micro_judge_warn or default
      const mjText = `${t.microJudgeDefects ?? ""} ${issues}`;
      const mjHint = /FLIP|极性|镜像/i.test(mjText)
        ? "先处理极性翻转/底层镜像那 1~2 颗，直接用 nudges 旋转或脚本里用 placeByPin 定位免手算 M_y 镜像试试看？"
        : /CLK-BLK|时钟/i.test(mjText)
          ? "先把挡在晶振/时钟出口前方的外围件往旁让开一格，腾出干净直出走廊试试看？"
          : "这一轮先解最影响通畅度的 1 个拥堵或布局矛盾，直接用 nudges 或 select_variant 试试看？";
      const mjStop =
        (t.attemptCount ?? 0) >= 3
          ? `已经 0 碰撞且迭代第 ${t.attemptCount} 轮了，如果只剩多 IC 偶发弱 warn 且实测焊盘距没问题，就别强刷 0 告警，核实完直接收口回报吧？`
          : "局部块守住 0 碰撞、退耦就近、关键出口不堵就够了，不为多 IC 偶发弱 warn 做 0.1mm 来回微调；先跑 1 次 eda_pcb_block_build 看真实色块图吧？";
      return [
        `收到系统通报。当前局部块在推进 ${scene}${issues ? `，${issues}` : ""}。做局部沙盒最怕犯强迫症——为了刷“0 弱告警”在脑子里死磕 0.1mm 微调或写一大段枚举脚本，先动最扎眼的 1 个矛盾看色块图快得多。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在局部块卡在哪儿？（${issueClause}），快速核对一下外露接口朝向和退耦位置。`,
        `├── [主矛盾 & 停损检查]:`,
        `│   ├── 单步改动: ${mjHint}`,
        `│   └── 停损线: ${mjStop}`,
        `└── [开始动手]: 下一条工具调用（预览连续 2 次异常就直接凭 0 碰撞几何收口回报主脑）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `思路清了，直接按这步试跑看图。`,
      ].join("\n");
    }

    case "pcb_review": {
      const metrics: string[] = [];
      if (typeof t.unroutedCount === "number") metrics.push(`未连通=${t.unroutedCount}`);
      if (typeof t.drcCount === "number") metrics.push(`DRC=${t.drcCount}`);
      const detail = metrics.join("，") || issues || "先跑齐官方 DRC/飞线、DFM 与后仿真四重核验";

      if (scenario === "pcb_review:dfm_or_sim_failed") {
        return [
          `收到系统通报。刚跑完的 DFM / 后仿真检出了阻断项（${detail}）。终审的职责是客观把关、绝不下场微操改板：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；DFM 或后仿真检出阻断缺陷（${detail}）。`,
          `├── [零微操打回判断]: 核对 repair_tickets 里的精确坐标/网名/位号与 recommended_repair_scope（live_micro 实板微调 vs sandbox_repack 沙盘重排），记一次 record_attempt 后直接结构化打回 pcb_floorplan，是不是最干净？`,
          `└── [开始动手]: 记档 record_attempt（如需）并直接输出结构化缺陷清单结束本轮唤醒主脑。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `严守零微操边界，清晰列单打回。`,
        ].join("\n");
      }
      if (scenario === "pcb_review:drc_violations") {
        return [
          `收到系统通报。官方 DRC / 飞线核验尚未清零（${detail}）。终审严禁自己改线挪件，直接把精确清单打回给 pcb_floorplan 修：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；存在未过项（${detail}）。`,
          `├── [只审不改 & 熔断追踪]: 按需查一次只读分析或 record_attempt 记档（满 3 次同类未收敛即提示用户介入），明确标出哪些归 live_micro 实板微操、哪些需 sandbox_repack，直接打回主脑吧？`,
          `└── [开始动手]: 补跑缺失的只读闸门（或记档）后立即输出缺陷单交回 pcb_floorplan。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只判不改，精准打回。`,
        ].join("\n");
      }
      if (scenario === "pcb_review:staged_review") {
        return [
          `收到系统通报。现在在落盘前的沙箱审单关（${scene}），只守 3 条硬底线，不卡形式主义文件：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [审单底线]: 核对 ① 原理图一致性零漏件零幽灵 ② 物理 0 碰撞且不碰人工锁 ③ 色块图板边外露接口朝外可插拔。`,
          `├── [放行/打回判断]: 全过且已有授权就直接 apply 落盘（若是摆件阶段落盘，落完即交回 pcb_floorplan 布线）；真有硬伤就清晰列位号打回主脑吧？`,
          `└── [开始动手]: 下一条 apply / ask_user / 局部 zoom 核查或打回回报。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `三关分明，果断决断。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前处于纯终审与落盘闸门 ${scene}（${detail}）。记住你是唯一落盘口和四重验证官（官方 DRC/飞线 + 生态 DFM + 后仿真 + 截图），绝不做任何改板微操。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在处于审单落盘，还是落盘后的四重终审签收？（${detail}）。`,
        `├── [闸门收口检查]: 审单过即落盘；落盘后依次跑完 ratlines、detailed_drc、eda_pcb_dfm_check、eda_pcb_simulate；全过即 record_lesson_feedback + 导出，任一项有阻断即零微操打回 pcb_floorplan。`,
        `└── [开始动手]: 发出下一条审单 / 落盘 / 只读验证或签收导出调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `按闸门顺序直奔下一步。`,
      ].join("\n");
    }

    case "selection": {
      const target = t.pendingParts ? `待定物料：${t.pendingParts}` : scene;
      if (scenario === "selection:verify_failed") {
        return [
          `收到系统通报。电气验算刚报了 ${t.verifyStatus || "异常"}（${issues || "见验算明细"}）——先别动已经合格的其他料，只盯这一项超限或缺失的边界：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [验算卡点]: ${target}；具体哪一项返回 ${t.verifyStatus || "FAIL/UNKNOWN"}？（${issues || "查看报告明细"}）。`,
          `├── [定点修参 & 停损检查]: 缺 min/max 容差就去手册页补齐真实边界，耐压/温升超限就换一档规格重跑 eda_sch_electrical_verify 试试看？真属上游电压域硬冲突就直接整理备选 ask_user 吧？`,
          `└── [开始动手]: 下一条读手册页 / 换料 / 重跑验算或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修卡点，立刻复验。`,
        ].join("\n");
      }
      if (scenario === "selection:parts_ready") {
        return [
          `收到系统通报。${target} 已经查到有库存和封装的主流候选料了，别在七八颗等价料里反复横跳纠结：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [选型锚点]: ${target}；哪一颗耐压裕量、实时库存和基础库/封装 UUID 全都稳？`,
          `├── [达标即锁]: 首颗全达标的成熟料就直接锁定，核心 IC 紧接着拉官方 PDF 核引脚页，阻容直接落进 circuit.yaml 跑验算看看？`,
          `└── [开始动手]: 下一条 fetch_datasheet / search_parts 核封装或暂存验算调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `达标就锁，不横跳。`,
        ].join("\n");
      }
      if (scenario === "selection:datasheet_ready") {
        return [
          `收到系统通报。手册关键页刚读完（${target}），趁参数和引脚号都在眼前，直接落盘验证别反复重翻：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [证据就位]: 刚核实的引脚定义、极限耐压与典型外围是否已够写出本模块 circuit.yaml（注好出处页码）？`,
          `├── [闭环交付]: 够了就直接暂存 submit_artifact(finalize=false) 并跑 eda_sch_electrical_verify 拿同版 reportId；真撞上游硬冲突就整理 2~3 个方案 ask_user 拍板吧？`,
          `└── [开始动手]: 下一条暂存 / 电气验算或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `趁热落盘验算。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前选型现场：${target}。选型最容易耗轮次的，是手里已经有耐压、库存、封装全达标的成熟料了还在反复横跳，或者没翻手册页就在那儿猜引脚。缺什么证据就直查什么，达标了就干脆锁定。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [选型锚点]: ${target}；这一步手里还缺哪条硬证据（库存/封装 UUID、PDF 手册引脚页，还是电气验算回执）？快速确认一下。`,
        `├── [达标即定 & 停损检查]:`,
        `│   ├── 决策动作: 关键耐压裕量、实时库存和封装都达标的料就直接定下来，先暂存跑一次 eda_sch_electrical_verify 拿确定性验算结果看看？`,
        `│   └── 停损线: 等价候选料不用反复横跳比十遍，手册不确定直接按页精读；真查出压差/发热/停产等上游硬伤直接整理 2~3 个方案 ask_user 拍板吧？`,
        `└── [开始动手]: 下一条查料 / 读手册页 / 电气验算或 submit_artifact 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `清楚了，缺哪补哪直接推进。`,
      ].join("\n");
    }

    case "library": {
      const target = t.pendingParts ? `待建器件：${t.pendingParts}` : scene;
      if (scenario === "library:gate_blocked") {
        return [
          `收到系统通报。建库刚被服务端硬校验拦住了（${issues || "见报错明细"}）——别在脑子里重算整套焊盘坐标，只修报错指出的那一项就行：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [门禁卡点]: ${target}；被哪道门禁拦住（真源页码 / Pin↔Pad 缺脚 / 0.127mm 焊盘间距与焊环）？（${issues || "查看回执"}）。`,
          `├── [定点修正 & 停损检查]: 对照报错焊盘编号或缺失页码定向修参数重跑 eda_lib_build_device；若真查不到官方 PDF 或尺寸存疑就直接 ask_user 请用户提供，绝不盲编尺寸吧？`,
          `└── [开始动手]: 下一条补真源 / 修正参数重跑 eda_lib_build_device 或 ask_user 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `只修报错项，立刻复跑。`,
        ].join("\n");
      }
      if (scenario === "library:built_review") {
        return [
          `收到系统通报。工程库器件已建出并带回了符号+封装双渲染图（${target}），快核一遍就能收口：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [双图自检]: 核对 symbol.png（引脚名/号无叠字、电源上地朝下）和 footprint.png（Pin-1 标记、焊盘阵列、散热焊盘/丝印外框无偏心）。`,
          `├── [分级过关]: Tier 1/2 核对无误直接进入下一颗或 eda_lib_complete_module 回填；Tier 3 异形封装或淘宝模块把参数表+渲染图路径发 ask_user 请用户 5 秒确认吧？`,
          `└── [开始动手]: 下一条 ask_user / 建下一颗或 eda_lib_complete_module 回填调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看清双图就干脆推进。`,
        ].join("\n");
      }
      if (scenario === "library:footprint_search") {
        return [
          `收到系统通报。系统标准封装检索结果已回（${target}），先比 pad_count / estimated_pitch_mm / body_size_mm：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [降级快判]: 有完全吻合的标准封装就直接走 Tier 1 (mode="reuse")；没有精确匹配但属 17 类标准封装族就走 Tier 2 (mode="wizard"，全毫米)；仅异形/模块走 Tier 3 (mode="custom")。`,
          `├── [单颗闭环]: 一次只建好 1 颗、立刻看渲染图验证，别在脑子里反复推演所有焊盘坐标吧？`,
          `└── [开始动手]: 下一条 eda_lib_build_device 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `选好档位直接建库。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前建库现场：${target}。建库最怕两件事：一是没看原厂 PDF 就猜引脚尺寸，二是在脑子里手算几十个焊盘坐标自旋。严格走「真源核实 → Tier 1 查系统封装复用 / Tier 2 毫米向导 / Tier 3 声明式焊盘 → 看双渲染图」短循环：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [建库锚点]: ${target}；属于 A 类 IC/连接器（先拿 PDF Pinout/Land Pattern 页）还是 B 类淘宝模块（用 web_search(mode="module") 拿排针与外形）？`,
        `├── [先复用后自建 & 停损检查]: 先查 eda_lib_search_footprint 看能否 Tier 1 复用；不能再走 Tier 2/3；全网缺 PDF 立即 ask_user 绝不硬编吧？`,
        `└── [开始动手]: 下一条查手册 / 搜模块 / eda_lib_search_footprint 或 eda_lib_build_device 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `按短循环一步步建完看图。`,
      ].join("\n");
    }

    case "audit": {
      const detail = issues || "快速核对三关底线（电气/DRC、蓝图对账、视觉四问）";
      if (scenario === "audit:zero_hard_blockers") {
        return [
          `收到系统通报。${scene} 机器底线已经 0 电气错误、0 蓝图硬伤，千万别为了消除无害 90° 交叉或弱噪声告警把好好的图拆了重画：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [终审现状]: ${scene}；机器与电气底线已过，确认视觉四问无重叠穿件即可。`,
          `├── [果断收口]: 未核实的匿名电源轨等项如实记入 open_items 绝不涂绿，不用为了主观洁癖返工；单页就 submit_artifact 收口，全工程就转右手做 pcb-brief.yaml 吧？`,
          `└── [开始动手]: 下一条渲染复核 / 交接建档或 submit_artifact 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `0 硬伤果断收口。`,
        ].join("\n");
      }
      if (scenario === "audit:handoff_brief") {
        return [
          `收到系统通报。现在在右手 PCB 交接建档（${scene}），重点盯紧器件互斥归属和 archetype 别漏件重件：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [建档锚点]: ${scene}；活跃器件是否 100% 互斥归入模块、DNP 排除表和关键 layout_guidelines 是否齐备？`,
          `├── [歧义止损]: 共享电源轨退耦电容或匿名网归属只要拿不准，绝不靠容值武断瞎猜——标成 verified=false 记入 uncertain_items，一次性 ask_user 确认完再落盘 eda_pcb_save_brief 吧？`,
          `└── [开始动手]: 下一条查规范卡 / ask_user 或 eda_pcb_save_brief 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `归属零猜测，直接推进建档。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前终审 ${scene}（${detail}）。先只盯真正卡脖子的硬阻塞，别顺手去重构本来好好的模块：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [终审锚点]: ${scene}；三关里真正的硬伤有哪些？（${detail}），先把硬阻塞和轻微瑕疵分开。`,
        `├── [克制动刀 & 停损检查]:`,
        `│   ├── 处理边界: 确有出页/重叠/穿件/断网就用 eda_sch_tidy 或保拓扑一次修净，修完重跑同范围 eda_sch_audit 试试看？`,
        `│   └── 停损线: 清晰 90° 正交交叉、顶部朝上 GND 都是正常画法，就不纠结大拆重画了；未核实项如实写进 open_items 吧？`,
        `└── [开始动手]: 下一条保拓扑整修 / 复审或 submit_artifact 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓大放小，直接走下一步。`,
      ].join("\n");
    }

    case "orchestrator": {
      const sub = [
        t.activeSubsessions ? `活跃子会话=${t.activeSubsessions}` : "",
        t.pendingTasks ? `待派发=${t.pendingTasks}` : "",
      ].filter(Boolean).join("，") || scene;
      if (scenario === "orchestrator:subsession_callback") {
        return [
          `收到系统通报。子会话刚回报进展（${sub}），主会话只核关键交付结论和接口契约，别替子会话重算底层细节：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [回调锚点]: ${sub}；子会话有没有交出达标产物，还是带回了需要拍板的 plan_changes / 阻塞？`,
          `├── [干脆推进]: 选型达标就 lock 并派脚本，脚本达标看摘要就推进下一块（终审统一交 S4，不在主会话重复渲染审计），全工程过 S4 就 handoff_to_pcb 退场吧？`,
          `└── [开始动手]: 下一条 subsession(lock/dispatch/handoff_to_pcb) 或简报收尾。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `抓主线快推进。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前 SCH 编排现场：${sub}。当主脑最容易越界的，是在脑子里替选型或脚本把阻容数值、引脚细节全算一遍。把拆页边界和端口契约定清就行：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [编排锚点]: ${sub}；主会话此刻真正要拍板的是哪一件宏观推进（拆页规划 / 落盘 plan.yaml / 派发子会话）？`,
        `├── [守住边界 & 停损检查]: 单页控制在 15~45 颗甜点区，精细搜料和画图交子会话去做；关键架构取舍用 ask_user 一次性打包确认，派完就收尾等自动回调吧？`,
        `└── [开始动手]: 下一条 update_plan / subsession / ask_user 调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓稳主线，直接执行。`,
      ].join("\n");
    }

    case "pcb_floorplan": {
      const sub = [
        t.activeSubsessions ? `活跃子会话=${t.activeSubsessions}` : "",
        t.pendingTasks ? `待派发=${t.pendingTasks}` : "",
      ].filter(Boolean).join("，") || scene;
      const routeDetail = [
        typeof t.unroutedCount === "number" ? `未连通=${t.unroutedCount}` : "",
        t.routingHints ? `诊断=${t.routingHints}` : "",
      ].filter(Boolean).join("，") || issues || sub;

      if (scenario === "pcb_floorplan:two_layer_gnd_only") {
        return [
          `收到系统通报。现在是 2 层板，非 GND 信号和电源已经全通、只剩 ${t.gndUnroutedCount} 条 GND 飞线了！别再拿粗地线一根根硬拉：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；2 层板非 GND 已 0 飞线，仅剩 ${t.gndUnroutedCount} 条 GND 飞线。`,
          `├── [2 层板接地正道]: 立刻调 pour.gnd_plane({ layers: [2] }, apply=true) 铺底层地铜闭环 90%+ 地焊盘，再查 cli.drc_ratlines_read 只补少数孤岛，是不是立竿见影？`,
          `└── [开始动手]: 直接执行 pour.gnd_plane({ layers: [2] }, apply=true)。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `立刻铺地闭环。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:zero_length_ratlines") {
        return [
          `收到系统通报。实板存在 ${t.zeroLengthCount} 处零长度飞线（${t.zeroLengthNets || "见回执"}），按先孔后线规则定点重连这几处断口即可：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；零长度飞线集中在：${t.zeroLengthNets || routeDetail}。`,
          `├── [先孔后线定点修]: 先落过孔再把走线端点对齐孔心，只修这几处断口，不盲目拆整网。`,
          `└── [开始动手]: 下一条定点修补或 cli.drc_ratlines_read 复核调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `定点接通，不折腾整网。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:route_nopath") {
        const failedPart = t.failedRouteNets ? `受阻网：${t.failedRouteNets}；` : "";
        return [
          `收到系统通报。实板布线报了 NoPath / 超预算（${failedPart}${routeDetail}），别拿原粗线宽硬撞：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [现场锚点]: ${scene}；${failedPart}先看回执里的 routing_hints 与 bottleneck_diagnostics（${routeDetail}）。`,
          `├── [换策略不硬撞 & 停损检查]: 用 net_widths_mm/net_clearances_mm 局部降宽，或先 route.ripup_nets 拆 1~2 条拦路网；连撞 2 次就跑 analyze.bottleneck 查真实瓶颈，绝不手搓长斜线。`,
          `└── [开始动手]: 下一条降宽重布 / ripup / analyze.bottleneck 调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看诊断换策略，直接动手。`,
        ].join("\n");
      }
      if (scenario === "pcb_floorplan:pack_conflict") {
        return [
          `收到系统通报。宏观拼板刚报了碰撞或排布问题（${issues || sub}），直接看整板色块图和 displacement_mm 调冲突块最直观：`,
          "",
          `<${COT_PLAN_TAG}>`,
          `├── [拼板锚点]: ${scene}；具体哪 1~2 个块碰撞、越界或被合法化器推偏了？（${issues || sub}）。`,
          `├── [宏观微调 & 停损检查]: 外露板边接口先用 pinned_world_pos_mm 钉稳在板边，确认有没有废弃旧块忘删（block_build delete），只调那 1~2 个冲突块的 seed 或旋转再跑 1 次 eda_pcb_block_pack 看图吧？`,
          `└── [开始动手]: 下一条 eda_pcb_block_pack / 清理旧块或定向返工调用。`,
          `</${COT_PLAN_TAG}>`,
          "",
          `看整板图调主冲突，直接试跑。`,
        ].join("\n");
      }
      return [
        `收到系统通报。当前 PCB 总编排与主施工现场：${sub}。宏观统筹抓大放小，实板施工先看诊断再出手：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [编排/施工锚点]: ${sub}；现在停在板框约束、局部成块调度、宏观拼板、跨块布线铺铜，还是终审打回的分级修复？`,
        `├── [边界与策略]: 难块派 pcb_layout，拼板收敛交 pcb_review 落盘；实板布线/铺铜/电气返工用 route.*/via.*/pour.*/cli_script 精准解决，电气全部签收后再 ask_user 决定是否派 pcb_silkscreen，重度结构缺陷退回沙盘重排。`,
        `└── [开始动手]: 下一条约束 / 拼板 / 布线铺铜 / 派发调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `抓稳节奏，直接动手。`,
      ].join("\n");
    }

    case "pcb_silkscreen": {
      const detail = issues || "先看双面丝印专项预演图与空白区";
      return [
        `收到系统通报。当前在做 PCB 丝印与板面美工（${scene}；${detail}），铜皮已锁定零电气风险，先跑确定性工具看专图比盲猜坐标快得多：`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [丝印锚点]: ${scene}；现在处于位号整理、接口/铭牌标注、SVG 图案绘制，还是丝印 DFM 精修收口？（${detail}）。`,
        `├── [视觉闭环]: 先用 silk.auto_designators / silk.auto_annotations / silk.draw_svg 出预演图看红框与构图，仅用 silk.annotate 精修少数冲突点，最后跑 eda_pcb_dfm_check(scope="silkscreen") 与真板 screenshot 确认吧？`,
        `└── [开始动手]: 下一条 silk.* / eda_pcb_dfm_check / screenshot 工具调用。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `看图精修，直接动手。`,
      ].join("\n");
    }

    default: {
      const detail = issues || "先看看最新工具回执或用户诉求";
      return [
        `收到系统通报。眼下处理 ${scene}（${detail}）。先别在脑子里反复把所有备选分支推演一遍，挑最直接、最容易验证的一步先动手看看反馈。`,
        "",
        `<${COT_PLAN_TAG}>`,
        `├── [现场锚点]: ${scene}；现在最关键的是什么情况？（${detail}），快速理清现状。`,
        `├── [最小试错 & 停损检查]: 先挑最稳妥的 1 步改法或查询跑一次，不在脑内来回推翻重算替代方案，拿到实测结果再决定下一步吧？`,
        `└── [开始动手]: 直接发出下一条工具调用（或向用户简洁确认）。`,
        `</${COT_PLAN_TAG}>`,
        "",
        `理顺了，直接动手。`,
      ].join("\n");
    }
  }
}

export function buildTailAnchor(
  state: CotTriggerState,
  telemetry: CotTelemetry,
  maxTokens = DEFAULT_CIRCUIT_BREAKER_MAX_TOKENS,
): CotTailAnchor {
  const normRole = telemetry.role.trim().toLowerCase() || "general";
  const sysBriefing = buildSysBriefing(state, telemetry, maxTokens);
  const protocol = buildRoleProtocol(normRole, telemetry);
  const sys = `${sysBriefing}\n\n${protocol}`;
  const isRecovery = state === "CIRCUIT_BREAKER_32K" || state === "STALL_TIMEOUT";
  const assistant = isRecovery
    ? buildRecoveryAssistantAnchor(state, telemetry)
    : buildRoleAssistantAnchor(normRole, telemetry);
  const user = isRecovery
    ? "好，就按你刚定下的最小这一步直接动手，不用再回头推演刚才的分支了。"
    : "思路很清爽，就照你刚理顺的这个短节奏直接往下走，处理上面的最新回执并动手调工具吧。";
  return { state, sys, assistant, user };
}

export function buildPrefillPrefix(): string {
  return `<${COT_PLAN_TAG}>\n├── [现场锚点]: `;
}
