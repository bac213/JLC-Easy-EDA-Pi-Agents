import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import { slimSchAuditResult } from "../schSlim";
import { type EdaToolRuntime, asTextResult, computeModuleCircuitYamlHash } from "./runtime";

export const edaSchAuditParams = Type.Object({
  scope: Type.Optional(
    Type.Union([Type.Literal("page"), Type.Literal("project")], {
      description: "'page'（默认，检查单页）或 'project'（跨全工程所有原理图页体检并自动切回原标签页）",
    }),
  ),
  page: Type.Optional(
    Type.String({ description: "scope='page' 时可选：目标原理图页名称或 UUID；省略则检查当前页" }),
  ),
  grid: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal(5), Type.Literal(10)], {
      description: "Pin-First 栅格检测基准：'auto'（默认，优先10、遇半格符号退守5）、5 或 10",
    }),
  ),
  compare_blueprints: Type.Optional(
    Type.Boolean({ description: "是否与 .eda-agent/modules/*/circuit.yaml 做逐件逐脚蓝图对账，默认 true" }),
  ),
  run_drc: Type.Optional(
    Type.Boolean({ description: "是否附带执行严格原理图 DRC，默认 true" }),
  ),
});

export async function executeEdaSchAudit(
  rt: EdaToolRuntime,
  params: Static<typeof edaSchAuditParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const bound = rt.resolveBoundPage(params.page, false);
  const result = (await rt.postJson(
    "/api/eda/sch/audit",
    {
      ...params,
      ...(params.scope !== "project" && bound.ok && bound.page ? { page: bound.page } : {}),
      role: rt.env.agentRole,
      cwd: ctx.cwd,
    },
    120000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const targetState = rt.selectSchState(reqEpoch, reqSessionId, ctx);
  const slim = slimSchAuditResult(result, targetState, {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaSchElectricalVerifyParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  taskId: Type.Optional(Type.String({ description: "绑定任务 ID（如 T1-power），用于服务端证据台账归属与自动哈希绑定" })),
  moduleId: Type.Optional(Type.String({ description: "可选：绑定模块 ID" })),
  contentHash: Type.Optional(
    Type.String({ description: "可选：目标 circuit.yaml 内容 SHA-256 哈希（省略且提供 taskId 时自动读取已落盘 circuit.yaml 计算）" }),
  ),
  circuitYamlHash: Type.Optional(Type.String({ description: "可选：circuit.yaml 的 SHA-256 哈希" })),
  template: Type.Optional(
    Type.String({
      description:
        "单模板快捷调用名称（13 模板之一：i2c_pullup / lc_filter / rc_filter / ldo_feedback / buck_power_stage / crystal_osc / esd_stub / logic_levels / led_series / sar_adc_bucket / thermal_budget / inrush_slew / pmos_revpol）",
    }),
  ),
  neighbor_block_ids: Type.Optional(
    Type.Array(Type.String(), {
      description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
    }),
  ),
  params: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description:
        "配合单模板 template 传入的最坏角参数对象。形状铁律：① 区间字段(iv)必须写对象 {\"min\":数,\"nom\":数,\"max\":数}（nom可省，min<=max，禁[min,max]数组）；② 标量(num)写单个裸JSON number（禁引号/数组）；③ 缺边界报UNKNOWN。13模板精确字段速查（?可省）：\n" +
        "- i2c_pullup: net:str(或target), vpuV:iv, pullupResistorsOhm:iv[](对象数组!), busCapacitancePf?:iv, maxRiseTimeNs:num, volMaxV:num, iolGuaranteedMa?:num\n" +
        "- lc_filter: target:str, inductanceH:num, capacitanceF:num, loadResistanceOhm?:num, targetCutoffHz?:iv, maxPeakingDb?:num\n" +
        "- rc_filter: target:str, resistorOhm:iv, effectiveCapF:iv, sourceResistanceOhm?:iv, loadResistanceOhm?:iv, targetCutoffHz:iv\n" +
        "- ldo_feedback: target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, ifbA?:iv, vinV:iv, vdropMaxV?:num, ioutMaxA?:num, igndMaxA?:num, targetVoutV:iv, maxPowerW?:num\n" +
        "- buck_power_stage: target:str, vrefV:iv, rTopOhm:iv, rBotOhm:iv, vinV:iv, inductanceH:iv, fswHz:iv, ioutMaxA:num, targetVoutV:iv, inductorIsatA?:num, minIsatRatio?:num, efficiencyEta?:num, maxDutyCycle?:num, ilimMinA?:num, coutEffectiveF?:iv, esrMaxOhm?:num, maxRippleVpp?:num, loadDumpDeltaIA?:num, maxLoadDumpOvershootV?:num\n" +
        "- crystal_osc: target:str, freqHz:num, clSpecPf:num, cl1Pf:num, cl2Pf:num, cStrayPf:iv, c0Pf:num, esrMaxOhm:num, rExtOhm?:num, gmAV?:num, gmCritMaxAV?:num, minGainMargin?:num, iqRmsA?:num, dlCrystalMaxW?:num\n" +
        "- esd_stub: target:str, vbrTvsV:num, rDynTvsOhm:num, iEsdPeakA:num, diDtAs:num, lStubNh:num, lGndNh:num, protectedIcAbsMaxV?:num\n" +
        "- logic_levels: target:str, vohMinV:num, volMaxV:num, vihMinV:num, vilMaxV:num, vddDriverMaxV:num, vinAbsMaxReceiverV:num, minNoiseMarginV?:num\n" +
        "- led_series: target:str, vsV:iv, vfV:iv, vDriverDropV?:iv, rOhm:iv, maxLedCurrentMa:num, rRatedPowerW:num, powerDerating?:num\n" +
        "- sar_adc_bucket: target:str, resolutionBits:num, sampleRateHz:num, tConvMaxS:num, tAcqDeviceMinS?:num, rFltOhm:iv, rSourceOhm?:iv, cFltEffectiveF:iv, cShF:num, targetCutoffHz?:iv\n" +
        "- thermal_budget: target:str, powerMaxW:num, tjMaxC:num, safetyMarginC?:num, ambientMaxC?:num, thetaJaCW?:num, thetaJcCW?:num, thetaCsCW?:num, thetaSaCW?:num, measuredTopTempC?:num, psiJtCW?:num\n" +
        "- inrush_slew: target:str, vRailV:iv, cLoadF?:iv, riseTimeS?:iv, maxInrushA:num\n" +
        "- pmos_revpol: target:str, vinV:iv(正值供电范围如{min:4.75,nom:5,max:5.25}，反接-vinV.max由工具自动验算，勿填负min), vZenerClampV?:iv, vgsAbsMaxV:num, vgsFullOnReqV:num, iLoadMaxA:num, rdsOnMaxOhm:num, maxPowerW:num",
    }),
  ),
  checks: Type.Optional(
    Type.Array(
      Type.Object({
        template: Type.String({ description: "Tier-1 验算模板名" }),
        params: Type.Record(Type.String(), Type.Any(), {
          description:
            "模板参数对象，形状同顶层 params：区间字段写 {\"min\":数,\"nom\":数,\"max\":数} 对象（禁止 [min, max] 数组），标量字段写单个裸 JSON number（禁止字符串与数组）；建议填 target。",
        }),
      }),
      { description: "批量 Tier-1 最坏角验算清单（推荐一次提交本模块所有关键子电路检查）" },
    ),
  ),
  mna: Type.Optional(
    Type.Object(
      {
        mode: Type.Union([
          Type.Literal("SPARAM2"),
          Type.Literal("PDN_Z11"),
          Type.Literal("TIAN_AC"),
          Type.Literal("TRAN"),
        ]),
        p1: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: f_start_hz；TRAN: dt_s" }),
        p2: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: f_stop_hz；TRAN: t_stop_s" }),
        p3: Type.Number({ description: "SPARAM2/PDN_Z11/TIAN_AC: n_pts；TRAN: out_stride" }),
        elements: Type.Array(Type.Any(), {
          description:
            "MNA 线性网表元件数组（每项必填唯一 id 与 kind，参考地节点名写 \"0\"）。仅支持以下 10 种合法元件及字段：\n" +
            "- R: { kind:\"R\", id, n1, n2, ohm }\n" +
            "- C: { kind:\"C\", id, n1, n2, farad, vInit?, esrOhm?, eslH? }\n" +
            "- L: { kind:\"L\", id, n1, n2, henry, rSerOhm?, qFactor? }\n" +
            "- V: { kind:\"V\", id, nPos, nNeg, dcV, acRe?, acIm? }\n" +
            "- I: { kind:\"I\", id, nFrom, nTo, dcA, acRe?, acIm? }\n" +
            "- VCCS: { kind:\"VCCS\", id, outP, outN, ctrlP, ctrlN, gmS }\n" +
            "- VCVS: { kind:\"VCVS\", id, outP, outN, ctrlP, ctrlN, gain }\n" +
            "- CCCS: { kind:\"CCCS\", id, outP, outN, ctrlElemId, gain }\n" +
            "- CCVS: { kind:\"CCVS\", id, outP, outN, ctrlElemId, rmOhm }\n" +
            "- K: { kind:\"K\", id, l1Id, l2Id, couplingK }",
        }),
        ports: Type.Optional(
          Type.Array(Type.Any(), {
            description: "SPARAM2/PDN_Z11 端口定义 [{ idx: 1|2, nPos: \"VDD\", nNeg: \"0\", z0Ohm: 50 }]",
          }),
        ),
        tianProbe: Type.Optional(
          Type.Object({ nodeE: Type.String(), nodeF: Type.String() }, { description: "TIAN_AC 环路探针节点" }),
        ),
        probeNodes: Type.Optional(
          Type.Array(Type.Object({ label: Type.String(), nodeName: Type.String() }), {
            description: "TRAN 瞬态观测节点列表",
          }),
        ),
        missingEvidence: Type.Optional(Type.Array(Type.String())),
        specs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：内嵌 Tier-2 MNA 验收指标（结构同 mnaSpecs）" })),
      },
      { description: "可选：Tier-2 纯安全 Rust 微型 MNA 线性 AC 扫频或瞬态仿真请求" },
    ),
  ),
  mnaSpecs: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description:
        "可选：显式 Tier-2 MNA 验收门槛（缺门槛则仅测量返回 UNKNOWN 不放行 PASS）：\n" +
        "- pdnZ11: { maxImpedanceOhm: number }\n" +
        "- sparam2: { f0Hz?: {min,max}, minBandwidthHz?, maxIlF0Db?, maxS11F0Db?, maxRippleDb? }\n" +
        "- tianAc: { minPhaseMarginDeg?, minGainMarginDb?, f0dbHz?: {min,max}, maxRevDb? }\n" +
        "- tran: { probeSpecs?: [{ label, vFinal?: {min,max}, maxOvershootPct?, maxSettle12bS?, maxSettle16bS? }] }",
    }),
  ),
});

export async function executeEdaSchElectricalVerify(
  rt: EdaToolRuntime,
  params: Static<typeof edaSchElectricalVerifyParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveCwd = (params.cwd ?? ctx.cwd ?? "").trim() || undefined;
  const effectiveTaskId = (params.taskId ?? process.env.EDA_TASK_ID ?? "").trim() || undefined;
  const autoHash =
    !params.contentHash && !params.circuitYamlHash
      ? computeModuleCircuitYamlHash(effectiveCwd, effectiveTaskId)
      : undefined;
  const effectiveContentHash = params.contentHash?.trim() || params.circuitYamlHash?.trim() || autoHash;
  const effectiveYamlHash = params.circuitYamlHash?.trim() || autoHash;

  const body: Record<string, unknown> = {
    ...(effectiveCwd ? { cwd: effectiveCwd, projectDir: effectiveCwd } : {}),
    ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
    ...(params.moduleId?.trim() ? { moduleId: params.moduleId.trim() } : {}),
    ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
    ...(effectiveYamlHash ? { circuitYamlHash: effectiveYamlHash } : {}),
    ...(params.template ? { template: params.template } : {}),
    ...(params.params ? { params: params.params } : {}),
    ...(Array.isArray(params.checks) ? { checks: params.checks } : {}),
    ...(params.mna ? { mna: params.mna } : {}),
    ...(params.mnaSpecs ? { mnaSpecs: params.mnaSpecs } : {}),
  };

  const result = (await rt.postJson(
    "/api/eda/sch/electrical-verify",
    body,
    30000,
    signal,
  )) as Record<string, unknown> | null;
  if (!result || result.ok === false) {
    return asTextResult(result ?? { ok: false, error: "电气验证调用失败" }, true);
  }

  const tier1Raw = Array.isArray(result.tier1) ? (result.tier1 as Array<Record<string, unknown>>) : [];
  const tier1Compact = tier1Raw.map((t) => ({
    template: t.template,
    target: t.target,
    verdict: t.verdict,
    missingEvidence: Array.isArray(t.missingEvidence) && t.missingEvidence.length > 0 ? t.missingEvidence : undefined,
    ...(typeof t.expectedSchema === "string" ? { expectedSchema: t.expectedSchema } : {}),
    assertions: Array.isArray(t.assertions)
      ? (t.assertions as Array<Record<string, unknown>>).map((a) => ({
          id: a.id,
          metric: a.metric,
          verdict: a.verdict,
          ...(a.worstValue !== undefined ? { worstValue: a.worstValue } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
          ...(a.margin !== undefined ? { margin: a.margin } : {}),
          ...(a.unit ? { unit: a.unit } : {}),
          detail: a.detail,
        }))
      : [],
  }));

  let tier2Compact: Record<string, unknown> | undefined;
  if (result.tier2Mna || result.tier2Evaluation) {
    const mnaRaw = (result.tier2Mna ?? {}) as Record<string, unknown>;
    const evalRaw = (result.tier2Evaluation ?? {}) as Record<string, unknown>;
    const stripPoints = (obj: unknown) => {
      if (!obj || typeof obj !== "object") return undefined;
      const { points, samples, ...rest } = obj as Record<string, unknown>;
      return {
        ...rest,
        ...(Array.isArray(points) ? { pointCount: points.length } : {}),
        ...(Array.isArray(samples) ? { sampleCount: samples.length } : {}),
      };
    };
    tier2Compact = {
      mode: mnaRaw.mode,
      status: mnaRaw.status,
      durationMs: mnaRaw.durationMs,
      ...(evalRaw.verdict ? { verdict: evalRaw.verdict } : {}),
      ...(evalRaw.measurementStatus ? { measurementStatus: evalRaw.measurementStatus } : {}),
      ...(Array.isArray(evalRaw.assertions) ? { assertions: evalRaw.assertions } : {}),
      ...(Array.isArray(evalRaw.missingEvidence) && evalRaw.missingEvidence.length > 0
        ? { missingEvidence: evalRaw.missingEvidence }
        : {}),
      ...(mnaRaw.sparam2 ? { sparam2: stripPoints(mnaRaw.sparam2) } : {}),
      ...(mnaRaw.pdnZ11 ? { pdnZ11: stripPoints(mnaRaw.pdnZ11) } : {}),
      ...(mnaRaw.tianAc ? { tianAc: stripPoints(mnaRaw.tianAc) } : {}),
      ...(mnaRaw.tran ? { tran: stripPoints(mnaRaw.tran) } : {}),
    };
  }

  const compact = {
    ok: true,
    overallVerdict: result.overallVerdict,
    reportId: result.reportId,
    ...(effectiveContentHash ? { contentHash: effectiveContentHash } : {}),
    ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
    verifiedAt: result.verifiedAt,
    expiresAt: result.expiresAt,
    missingEvidence: result.missingEvidence ?? [],
    tier1: tier1Compact,
    ...(tier2Compact ? { tier2: tier2Compact } : {}),
  };
  return {
    content: [{ type: "text" as const, text: compactJson(compact) }],
    details: result,
  };
}

export function buildEdaSchTidyParams(canReannotate: boolean) {
  return Type.Object({
    target_page: Type.Optional(
      Type.String({
        description: canReannotate
          ? "目标原理图页名称或 UUID；省略则整理当前页（reannotate 省略时默认全工程按页重排）"
          : "目标原理图页名称或 UUID（须为本会话专属页）",
      }),
    ),
    operations: Type.Optional(
      Type.Array(
        canReannotate
          ? Type.Union([
              Type.Literal("home_to_sheet"),
              Type.Literal("reflow_modules"),
              Type.Literal("snap_grid"),
              Type.Literal("sync_frames"),
              Type.Literal("clean_orphan_wires"),
              Type.Literal("reannotate"),
            ])
          : Type.Union([
              Type.Literal("home_to_sheet"),
              Type.Literal("reflow_modules"),
              Type.Literal("snap_grid"),
              Type.Literal("sync_frames"),
              Type.Literal("clean_orphan_wires"),
            ]),
        {
          description: canReannotate
            ? "要执行的整修动作列表，默认 ['home_to_sheet', 'snap_grid']；整页完工精修常用 ['snap_grid', 'reflow_modules', 'sync_frames', 'clean_orphan_wires']；S4 全板终审位号规整可传 ['reannotate']"
            : "要执行的单页几何整修动作列表，默认 ['home_to_sheet', 'snap_grid']",
        },
      ),
    ),
    ...(canReannotate
      ? {
          reannotate_scope: Type.Optional(
            Type.Union([Type.Literal("page"), Type.Literal("project")], {
              description:
                "reannotate 作用范围：'project' 全工程所有页连续重排（未传 target_page 时默认），或 'page' 仅重排 target_page 并避开其他页已有位号",
            }),
          ),
        }
      : {}),
    dry_run: Type.Optional(
      Type.Boolean({ description: "为 true 时仅预览刚体移动向量、前后 bbox 与是否溢页，不改画布（推荐先跑）" }),
    ),
    grid: Type.Optional(
      Type.Union([Type.Literal("auto"), Type.Literal(5), Type.Literal(10)], {
        description: "Pin-First 栅格精度：'auto'（默认，优先10、半格器件退守5）、5 或 10",
      }),
    ),
    module_gap: Type.Optional(
      Type.Number({ description: "重排时模块外框之间的目标间距（10 mil 单位），reflow_modules 默认 150 留足呼吸感" }),
    ),
    auto_enlarge_sheet: Type.Optional(
      Type.Boolean({ description: "reflow_modules 超出当前图幅时是否自动升级标准图幅（如 A3→A2→A1）并整块居中排齐，默认 true" }),
    ),
    split_subclusters: Type.Optional(
      Type.Boolean({ description: "单模块页执行 reflow_modules 时是否按物理连通子块独立切分排齐（默认 true）" }),
    ),
    group_by: Type.Optional(
      Type.Union(
        [
          Type.Literal("physical"),
          Type.Literal("frame"),
          Type.Literal("net"),
          Type.Literal("proximity"),
        ],
        {
          description:
            "可选：模块岛聚类方式，默认 'physical'（按物理导线连通）；'frame' 把同一虚线外框矩形内的器件强绑为一个整体一起平移；'proximity' 把邻近（<=160）且共享同一非地电源轨的退耦电容/测试焊盘并入主 IC 群组；'net' 按共享非地电源轨合并邻近电源子块",
        },
      ),
    ),
    cluster_order: Type.Optional(
      Type.Array(Type.String(), {
        description: "可选：指定重排时的模块岛排列顺序（按 eda_sch_audit 返回的 cluster.id，从左上到右下）",
      }),
    ),
    explicit_moves: Type.Optional(
      Type.Array(
        Type.Object({
          cluster_id: Type.String({ description: "模块岛 ID（来自 eda_sch_audit）" }),
          dx: Type.Number({ description: "X 方向刚体平移量（+X 向右）" }),
          dy: Type.Number({ description: "Y 方向刚体平移量（+Y 向上）" }),
        }),
        { description: "可选：手动指定某些模块岛的精确刚体平移向量（跳过自动重排）" },
      ),
    ),
    frame_descriptions: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({
          title: Type.Optional(Type.String({ description: "模块外框标题（用简洁中文，仅芯片型号/网络名等保留英文缩写）" })),
          description: Type.Optional(Type.String({ description: "模块一行简明中文功能说明" })),
          color: Type.Optional(Type.String({ description: "外框颜色，默认 #2563EB" })),
        }),
        { description: "可选：sync_frames 时为指定 cluster_id 自定义标题与一句话功能描述" },
      ),
    ),
    verify_netlist: Type.Optional(
      Type.Boolean({ description: "整修前后是否自动执行网表等价性校验门禁，默认 true" }),
    ),
    auto_rollback: Type.Optional(
      Type.Boolean({ description: "若网表门禁检测到任何连线变化是否自动回滚全部坐标，默认 true" }),
    ),
  });
}

export async function executeEdaSchTidy(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaSchTidyParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(params.target_page, true, ctx.cwd);
  if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
  const write = rt.schematicWrite(bound.page, ctx.cwd, signal, !params.dry_run);
  const result = (await write(
    "/api/eda/sch/tidy",
    {
      ...params,
      target_page: bound.page,
      role: rt.env.agentRole,
      cwd: ctx.cwd,
    },
    120000,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
