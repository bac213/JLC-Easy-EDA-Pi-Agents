import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type EdaToolRuntime,
  asTextResult,
  describeUnconfirmedWrite,
  pcbIdentitySchema,
} from "./runtime";

export function buildEdaPcbConstraintsParams(canWriteAny: boolean, canWriteFullConstraints: boolean) {
  return Type.Object({
    action: canWriteAny
      ? Type.Union([Type.Literal("read"), Type.Literal("upsert"), Type.Literal("remove")], {
          description: canWriteFullConstraints
            ? "操作类型：read 读取；upsert 合并写入；remove 删除指定非人工条目"
            : "操作类型：read 读取全部约束；upsert/remove 读写非人工设计约束（禁止 locked_refs）",
        })
      : Type.Literal("read", {
          description: "当前角色仅允许只读查询（read）",
        }),
    ...(canWriteFullConstraints
      ? {
          locked_refs: Type.Optional(
            Type.Union([
              Type.Array(
                Type.Object({
                  ref: Type.String(),
                  source: Type.Optional(Type.Union([Type.Literal("human"), Type.Literal("circuit"), Type.Literal("agent")])),
                  reason: Type.Optional(Type.String()),
                }),
              ),
              Type.Array(Type.String()),
            ]),
          ),
        }
      : {}),
    ...(canWriteAny
      ? {
          assembly_sides: Type.Optional(
            Type.Union([Type.Literal("single_top"), Type.Literal("double_sided")], {
              description:
                "贴片面别策略：single_top（仅顶面贴片）或 double_sided（允许双面贴片，自动解锁背面去耦/阻容翻面与底面次要块）",
            }),
          ),
          default_via_hole_mm: Type.Optional(
            Type.Number({
              description:
                "整板默认过孔钻孔内径 mm（0.10~3.00，如嘉立创 2 层免费标准推荐 0.30、4/6/8 层紧凑推荐 0.20、4+层工艺极限 0.15；未设时默认 0.30）",
            }),
          ),
          default_via_diameter_mm: Type.Optional(
            Type.Number({
              description:
                "整板默认过孔外径/焊盘 mm（0.20~4.00，须至少比内径大 0.10 mm；如 0.30/0.60、0.30/0.50、0.20/0.40、0.20/0.35、0.15/0.25；未设时默认 0.60）",
            }),
          ),
          default_via: Type.Optional(
            Type.Boolean({
              description: "仅 action=remove 时传入 true，用于清除整板默认过孔内外径配置并恢复 0.30/0.60 mm 默认值",
            }),
          ),
          assembly_clearances: Type.Optional(
            Type.Union(
              [
                Type.Array(
                  Type.Object({
                    ref: Type.String(),
                    edges_mm: Type.Array(Type.Number(), {
                      minItems: 4,
                      maxItems: 4,
                      description:
                        "四边留空 [上, 右, 下, 左] 4 个数字（单位 mm，范围 0~100，按器件 0° 姿态；同一位号建议合并写单条如 [2,2,2,12]）",
                    }),
                    source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
                    reason: Type.Optional(Type.String()),
                  }),
                ),
                Type.Array(Type.String({ description: "action=remove 时传入待删除装配留空的位号列表" })),
              ],
              { description: "器件四边装配/插拔留空约束（0~100 mm）" },
            ),
          ),
          protected_exits: Type.Optional(
            Type.Array(
              Type.Object({
                ref: Type.String(),
                pin: Type.String(),
                net: Type.String(),
                preferred_dir: Type.Optional(
                  Type.Union([Type.Literal("left"), Type.Literal("right"), Type.Literal("top"), Type.Literal("bottom")]),
                ),
                source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
                reason: Type.Optional(Type.String()),
              }),
            ),
          ),
          priority_targets: Type.Optional(
            Type.Union([
              Type.Array(
                Type.Object({
                  ref: Type.String(),
                  target_ic: Type.String(),
                  target_pin: Type.Optional(Type.String()),
                  source: Type.Optional(Type.Union([Type.Literal("agent"), Type.Literal("circuit"), Type.Literal("human")])),
                  reason: Type.Optional(Type.String()),
                }),
              ),
              Type.Array(Type.String()),
            ]),
          ),
          pin_name_overrides: Type.Optional(
            Type.Array(
              Type.Object({
                ref: Type.String(),
                pin: Type.String(),
                name: Type.Optional(Type.String()),
                source: Type.Optional(
                  Type.Union([
                    Type.Literal("brief"),
                    Type.Literal("schematic"),
                    Type.Literal("agent"),
                    Type.Literal("circuit"),
                    Type.Literal("human"),
                  ]),
                ),
              }),
            ),
          ),
          net_rules: Type.Optional(
            Type.Union(
              [
                Type.Array(
                  Type.Object({
                    net: Type.String({ description: "精确网络名或通配模式（如 VBUS_5V / VBUS* / USB_D* / *）" }),
                    width_mm: Type.Optional(Type.Number({ description: "可选目标线宽 mm（默认信号 0.15，逻辑电源 ≤0.5A 用 0.25~0.30，大电流 ≥1A 才设 0.5~1.0；GND 严禁在 net_rules 锁死粗线宽，2层靠铺铜+0.15~0.25短桥/过孔，4+层靠内层平面；仅改过孔内外径时可省略）" })),
                    clearance_mm: Type.Optional(Type.Number({ description: "可选安全间距 mm（默认 0.15）" })),
                    impedance_ohm: Type.Optional(Type.Number({ description: "可选单端/差分阻抗目标（Ω，如 50 / 90 / 100）" })),
                    diff_gap_mm: Type.Optional(Type.Number({ description: "可选差分线对内间距 mm" })),
                    via_hole_mm: Type.Optional(Type.Number({ description: "可选按网络/通配指定过孔钻孔内径 mm（如信号 0.20、大电流电源 0.30~0.40）" })),
                    via_diameter_mm: Type.Optional(Type.Number({ description: "可选按网络/通配指定过孔外径 mm（须至少比内径大 0.10 mm，如 0.35/0.40/0.60/0.80）" })),
                    source: Type.Optional(
                      Type.Union([
                        Type.Literal("agent"),
                        Type.Literal("circuit"),
                        Type.Literal("brief"),
                        Type.Literal("human"),
                      ]),
                    ),
                    reason: Type.Optional(Type.String({ description: "可选工程依据（如 2A 载流 / USB 90Ω 差分 / JLC 4层 0.20/0.35 过孔）" })),
                  }),
                ),
                Type.Array(Type.String({ description: "action=remove 时传入待删除的 net 模式名列表" })),
              ],
              { description: "按网络或通配符配置线宽/间距/阻抗/过孔内外径规则（upsert 传对象数组；remove 传字符串数组）" },
            ),
          ),
        }
      : {}),
  });
}

export async function executeEdaPcbConstraints(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbConstraintsParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
  canWriteAny: boolean,
  canWriteDesignConstraints: boolean,
) {
  if (params.action !== "read") {
    if (!canWriteAny) {
      return asTextResult({ ok: false, error: `角色 ${rt.env.agentRole} 仅允许只读查询 pcb-constraints.yaml` }, true);
    }
    if (canWriteDesignConstraints && (params as Record<string, unknown>).locked_refs !== undefined) {
      return asTextResult(
        { ok: false, error: "pcb_floorplan 禁止修改 locked_refs（人工/器件锁定清单），仅允许读写非锁设计约束" },
        true,
      );
    }
  }
  const result = (await rt.postJson(
    "/api/eda/pcb/constraints",
    {
      cwd: ctx.cwd,
      ...params,
    },
    15000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbTopologyMatrixParams = Type.Object({
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  include_pcb: Type.Optional(Type.Boolean({ description: "是否结合当前 PCB 主件实际位置统计现状交叉，默认 true" })),
});

export async function executeEdaPcbTopologyMatrix(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbTopologyMatrixParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/topology-matrix",
    {
      cwd: ctx.cwd,
      session: params.session,
      include_pcb: params.include_pcb ?? true,
    },
    25000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbLoadModuleDigestsParams = Type.Object({});

export async function executeEdaPcbLoadModuleDigests(
  rt: EdaToolRuntime,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/module-digests/load",
    { cwd: ctx.cwd },
    15000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbFloorplanPreviewParams = Type.Object({
  use_latest_draft: Type.Optional(
    Type.Boolean({
      description: "快捷推荐：设为 true 直接核验当前板卡最新一次 eda_pcb_floorplan_draft 合成的 suggestedFloorplan（无需重复手抄长 YAML）",
    }),
  ),
  notes: Type.Optional(
    Type.String({
      description: "可选：覆盖或补充规划备注（配合 use_latest_draft=true 使用）",
    }),
  ),
  floorplan: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "推荐：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的结构化 JSON 对象（与 use_latest_draft / floorplan_yaml 三选一）",
    }),
  ),
  floorplan_yaml: Type.Optional(
    Type.String({
      description: "兼容：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
    }),
  ),
  session: Type.Optional(Type.String({ description: "可选：结合实板板框与现状主件坐标做前后交叉对比" })),
});

export async function executeEdaPcbFloorplanPreview(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbFloorplanPreviewParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  if (
    params.use_latest_draft !== true &&
    !params.floorplan &&
    !(typeof params.floorplan_yaml === "string" && params.floorplan_yaml.trim())
  ) {
    return asTextResult(
      { ok: false, error: "缺少必填参数：请提供 `use_latest_draft=true`、`floorplan`（推荐）或 `floorplan_yaml`" },
      true,
    );
  }
  const result = (await rt.postJson(
    "/api/eda/pcb/floorplan/preview",
    {
      cwd: ctx.cwd,
      ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
      ...(typeof params.notes === "string" && params.notes.trim() ? { notes: params.notes.trim() } : {}),
      ...(params.floorplan ? { floorplan: params.floorplan } : {}),
      ...(params.floorplan_yaml ? { floorplan_yaml: params.floorplan_yaml } : {}),
      session: params.session,
    },
    25000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbSaveFloorplanParams = Type.Object({
  use_latest_draft: Type.Optional(
    Type.Boolean({
      description: "快捷推荐：设为 true 直接采纳本工作区最新一次 eda_pcb_floorplan_draft 自动合成的 suggestedFloorplan 并落盘",
    }),
  ),
  notes: Type.Optional(
    Type.String({ description: "可选：与 use_latest_draft=true 联用时补充全局规划备注" }),
  ),
  floorplan: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "推荐：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的结构化 JSON 对象（与 use_latest_draft / floorplan_yaml 三选一）",
    }),
  ),
  floorplan_yaml: Type.Optional(
    Type.String({
      description: "兼容：符合 PcbFloorplanSchema (pcb-floorplan/v1) 的完整 YAML 文本",
    }),
  ),
});

export async function executeEdaPcbSaveFloorplan(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbSaveFloorplanParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  if (
    params.use_latest_draft !== true &&
    !params.floorplan &&
    !(typeof params.floorplan_yaml === "string" && params.floorplan_yaml.trim())
  ) {
    return asTextResult(
      { ok: false, error: "缺少必填参数：请提供 `use_latest_draft: true`、`floorplan`（推荐）或 `floorplan_yaml`" },
      true,
    );
  }
  const result = (await rt.postJson(
    "/api/eda/pcb/floorplan/save",
    {
      cwd: ctx.cwd,
      ...(params.use_latest_draft === true ? { use_latest_draft: true } : {}),
      ...(typeof params.notes === "string" && params.notes.trim() ? { notes: params.notes.trim() } : {}),
      ...(params.floorplan ? { floorplan: params.floorplan } : {}),
      ...(params.floorplan_yaml ? { floorplan_yaml: params.floorplan_yaml } : {}),
    },
    20000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbTrunkRoutePreviewParams = Type.Object({
  save_summary: Type.Optional(
    Type.Boolean({ description: "是否同步写入 .eda-agent/pcb-trunk-summary.yaml，默认 true" }),
  ),
});

export async function executeEdaPcbTrunkRoutePreview(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbTrunkRoutePreviewParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/trunk-route/preview",
    {
      cwd: ctx.cwd,
      save_summary: params.save_summary ?? true,
    },
    25000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbFullAuditParams = Type.Object({
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  include_pcb: Type.Optional(Type.Boolean({ description: "是否实时采集 PCB 几何做板边/间距/装配/丝印核查，默认 true" })),
  include_official_drc: Type.Optional(Type.Boolean({ description: "是否顺带调用嘉立创官方 PCB DRC，默认 true" })),
});

export async function executeEdaPcbFullAudit(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbFullAuditParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/full-audit",
    {
      cwd: ctx.cwd,
      session: params.session,
      include_pcb: params.include_pcb ?? true,
      include_official_drc: params.include_official_drc ?? true,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbSetBoardOutlineParams = Type.Object({
  shape: Type.Union(
    [Type.Literal("rect"), Type.Literal("rounded_rect"), Type.Literal("chamfered_rect")],
    {
      description: "板框形态：rect（直角矩形）/ rounded_rect（圆角矩形，推荐）/ chamfered_rect（45°倒斜角矩形）",
    },
  ),
  width_mm: Type.Number({ description: "板宽 (mm)，范围 10~600" }),
  height_mm: Type.Number({ description: "板高 (mm)，范围 10~600" }),
  corner_mm: Type.Optional(
    Type.Number({ description: "圆角半径或 45° 倒角尺寸 (mm)，rect 时忽略，默认 2.0 mm" }),
  ),
  origin_x_mm: Type.Optional(
    Type.Number({ description: "可选：板框左上角 X 原点 (mm)，默认 0" }),
  ),
  origin_y_mm: Type.Optional(
    Type.Number({ description: "可选：板框左上角 Y 原点 (mm)，默认 0（板框向 -Y 延伸）" }),
  ),
  line_width_mm: Type.Optional(
    Type.Number({ description: "可选：边框线宽 (mm)，默认 0.254 mm (10 mil)" }),
  ),
  replace_existing: Type.Optional(
    Type.Boolean({ description: "仅当用户明确同意替换现有板框时设为 true，默认 false（安全不覆盖）" }),
  ),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export async function executeEdaPcbSetBoardOutline(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbSetBoardOutlineParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/board-outline",
    {
      shape: params.shape,
      width_mm: params.width_mm,
      height_mm: params.height_mm,
      ...(params.corner_mm !== undefined ? { corner_mm: params.corner_mm } : {}),
      ...(params.origin_x_mm !== undefined ? { origin_x_mm: params.origin_x_mm } : {}),
      ...(params.origin_y_mm !== undefined ? { origin_y_mm: params.origin_y_mm } : {}),
      ...(params.line_width_mm !== undefined ? { line_width_mm: params.line_width_mm } : {}),
      ...(params.replace_existing === true ? { replace_existing: true } : {}),
      ...(params.session ? { session: params.session } : {}),
    },
    60000,
    signal,
  )) as Record<string, unknown>;
  describeUnconfirmedWrite(result);
  return asTextResult(result, result?.ok === false);
}

export const edaPcbFloorplanDraftParams = Type.Object({
  cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  identity: pcbIdentitySchema,
  boardRevision: Type.Optional(Type.String({ description: "可选：板级版本号" })),
  moduleMap: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "可选：位号→模块 ID 显式覆盖映射" })),
  edgePreferences: Type.Optional(
    Type.Record(Type.String(), Type.String(), {
      description:
        "强烈推荐（与用户讨论布局迭代时使用）：器件位号或模块 ID 到板边的软方位偏好映射，如 { J1: 'W', J2: 'S', 'T1-power': 'W', 'T3-io': 'S' }（支持 N/S/E/W 或 top/bottom/left/right）",
    }),
  ),
  lockedRefs: Type.Optional(
    Type.Array(Type.String(), {
      description: "可选：已在板框内定死位置、严禁移动的位号列表（注意：刚转板仍在板框外的连接器请用 edgePreferences，不要传 lockedRefs）",
    }),
  ),
  densityFactor: Type.Optional(Type.Number({ description: "可选：模块面积膨胀系数（默认 1.9）" })),
  minModuleGapMm: Type.Optional(Type.Number({ description: "可选：模块保护盒最小安全间距 (mm)" })),
  edgeMarginMm: Type.Optional(Type.Number({ description: "可选：板边安全留空 (mm)" })),
  refinerSteps: Type.Optional(Type.Number({ description: "可选：ref4_damped 物理精修步数（默认 25）" })),
  legalizeWithRust: Type.Optional(Type.Boolean({ description: "是否调用纯安全 Rust pcb_legalize 执行确定性几何合法化，默认 true" })),
  save_floorplan: Type.Optional(Type.Boolean({ description: "可选：用户已确认草案后设为 true，同步落盘 suggestedFloorplan 到 pcb-floorplan.yaml + .md" })),
  lock: Type.Optional(Type.Boolean({ description: "若草案 lockable=true 且用户已拍板，是否同步执行 PCB 门禁 lock_floorplan 锁单，默认 false" })),
  moduleSpecs: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "可选：模块级子类型/隔离域补充规格" })),
  layoutGuidelines: Type.Optional(
    Type.Array(Type.Any(), {
      description:
        "可选：挂载到工单的 layoutGuidelines 列表，推荐对象 { lessonId, ruleSummary, severity?: 'must'|'caution', stage?: 'floorplan'|'layout'|'review' }（也兼容纯字符串并自动转为结构化条目）",
    }),
  ),
  partitionOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
  reconcileOptions: Type.Optional(Type.Record(Type.String(), Type.Any())),
});

export async function executeEdaPcbFloorplanDraft(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbFloorplanDraftParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/floorplan/draft",
    {
      cwd: params.cwd ?? ctx.cwd,
      session: params.session,
      identity: params.identity,
      boardRevision: params.boardRevision,
      moduleMap: params.moduleMap,
      edgePreferences: params.edgePreferences,
      lockedRefs: params.lockedRefs,
      densityFactor: params.densityFactor,
      minModuleGapMm: params.minModuleGapMm,
      edgeMarginMm: params.edgeMarginMm,
      refinerSteps: params.refinerSteps,
      legalizeWithRust: params.legalizeWithRust,
      save_floorplan: params.save_floorplan,
      lock: params.lock,
      moduleSpecs: params.moduleSpecs,
      layoutGuidelines: params.layoutGuidelines,
      partitionOptions: params.partitionOptions,
      reconcileOptions: params.reconcileOptions,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
