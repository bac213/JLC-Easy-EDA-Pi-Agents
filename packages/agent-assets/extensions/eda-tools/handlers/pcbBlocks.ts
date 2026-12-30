import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import {
  type EdaToolEnv,
  type EdaToolRuntime,
  PCB_WRITE_TIMEOUT_MS,
  asTextResult,
  describeUnconfirmedWrite,
} from "./runtime";

export function buildEdaPcbBlockBuildParams(env: EdaToolEnv) {
  return Type.Object({
    action: Type.Optional(
      Type.Union([Type.Literal("build"), Type.Literal("list"), Type.Literal("delete")], {
        description: "build（默认：构建/重塑拼块）、list（列出已构建拼块）或 delete（删除过期历史块缓存，支持 block_id / block_ids / clear_all）",
      }),
    ),
    block_id: Type.Optional(Type.String({ description: "模块拼块 ID，如 T1-power / T2-mcu / T3-io" })),
    block_ids: Type.Optional(
      Type.Array(Type.String(), { description: "action=delete 可选：批量删除的拼块 ID 列表" }),
    ),
    clear_all: Type.Optional(
      Type.Boolean({ description: "action=delete 可选（仅 pcb_floorplan/general）：设为 true 清空当前工程 .eda-agent/pcb-blocks 全部历史缓存块" }),
    ),
    refs: Type.Optional(
      Type.Array(Type.String(), { description: "块内器件位号列表（省略时自动从 pcb-brief.yaml 按 block_id 查找）" }),
    ),
    strategy: Type.Optional(
      Type.String({ description: "可选：PCB 脚本工具库成块工具 ID（如 block.ic_star_micro / block.power_loop / block.edge_connector_bank / block.passive_array / block.circular_array）；省略时自动按器件特征选择最优策略" }),
    ),
    script: Type.Optional(
      Type.String({
        description:
          "可选：内联沙盒 JS 脚本。支持 blockBuilder.place(ref, xMm, yMm, rotationDeg, layer)、blockBuilder.placeByPin(ref, pinNum, pinXMm, pinYMm, { facingDeg?, rotationDeg?, layer? }) 与 blockBuilder.getPinOffset(ref, pinNum, rotationDeg, layer) + return blockBuilder.build()。底层(layer=2)严格采用 EasyEDA Pro 原生 Y 轴镜像 M_y（先 y=-y 再逆时针转 rotationDeg），优先用 placeByPin 免手算镜像坐标。",
      }),
    ),
    nudges: Type.Optional(
      Type.Array(
        Type.Object({
          ref: Type.String({ description: "目标位号" }),
          dx_mm: Type.Optional(Type.Number({ description: "相对 X 偏移 mm" })),
          dy_mm: Type.Optional(Type.Number({ description: "相对 Y 偏移 mm" })),
          x_mm: Type.Optional(Type.Number({ description: "局部绝对 X 坐标 mm" })),
          y_mm: Type.Optional(Type.Number({ description: "局部绝对 Y 坐标 mm" })),
          rotate_deg: Type.Optional(Type.Number({ description: "相对逆时针旋转角度（90/180/270）" })),
          rotation_deg: Type.Optional(Type.Number({ description: "绝对旋转角度（0/90/180/270）" })),
          layer: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2)])),
        }),
        { description: "可选：直接在已有拼块骨架上做轻量原地微调，无需重写脚本，即时重出局部色块图并重跑 Micro-Judge" },
      ),
    ),
    select_variant: Type.Optional(
      Type.String({ description: "可选：一键切换该拼块已有备选变体（如 v_alt_1 / v_micro_best）" }),
    ),
    auto_polish: Type.Optional(
      Type.Boolean({ description: "是否启用 1 轮确定性反装自修（Micro-Judge 发现反装时自动试旋 180° 择优），默认 false（绝不私自改动权重或你的位姿，仅如实上报 Micro-Judge 告警）" }),
    ),
    allow_bottom_flip: Type.Optional(
      Type.Boolean({
        description:
          "是否允许 Micro + Rust pcb_legalize 自动将块内小阻容翻至底层（Layer 2）叠放；省略时默认单面舒展（仅当整板 double_sided 且主锚点为 ≥16 引脚 IC 时自动允许直连去耦电容翻背），需要强开全块阻容双面混叠时显式传 true",
      }),
    ),
    default_layer: Type.Optional(
      Type.Union([Type.Literal(1), Type.Literal(2)], {
        description:
          "可选：指定本块 SMD 器件默认摆放面（1=顶层，2=底层）；传入 2 可一键将次要/阻容模块翻到底面，在宏观拼板中与顶面 SMD 模块正反叠放互不碰撞",
      }),
    ),
    title: Type.Optional(Type.String({ description: "可选：模块中文名称" })),
    anchor_ref: Type.Optional(Type.String({ description: "可选：主 IC 位号" })),
    edge_preference: Type.Optional(
      Type.Union([Type.Literal("N"), Type.Literal("S"), Type.Literal("E"), Type.Literal("W")], {
        description: "可选：贴齐板边方向偏好（N/S/E/W）",
      }),
    ),
    domain: Type.Optional(
      Type.Union(
        [
          Type.Literal("analog"),
          Type.Literal("digital"),
          Type.Literal("power"),
          Type.Literal("rf"),
          Type.Literal("io"),
          Type.Literal("neutral"),
        ],
        { description: "可选：电气域，供宏观拼板做模数/热隔离" },
      ),
    ),
    heat_weight: Type.Optional(Type.Number({ description: "可选：发热权重 0~1" })),
    ...(env.agentRole !== "pcb_layout"
      ? {
          pinned_world_pos_mm: Type.Optional(
            Type.Object(
              {
                xMm: Type.Number(),
                yMm: Type.Number(),
                rotationDeg: Type.Optional(
                  Type.Union([Type.Literal(0), Type.Literal(90), Type.Literal(180), Type.Literal(270)], {
                    description: "可选刚体旋转角度，仅支持 0 / 90 / 180 / 270",
                  }),
                ),
              },
              { description: "可选（仅 pcb_floorplan）：机械定位硬锁坐标（宏观搭积木时零漂移）" },
            ),
          ),
        }
      : {}),
    neighbor_block_ids: Type.Optional(
      Type.Array(Type.String(), {
        description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
      }),
    ),
    params: Type.Optional(
      Type.Record(Type.String(), Type.Any(), {
        description:
          "传递给成块策略、脚本或预览布线的参数对象（支持 net_widths_mm 如 {\"VBUS*\": 0.5, \"CC*\": 0.18}、net_clearances_mm、via_hole_mm、via_diameter_mm、net_via_holes_mm、net_via_diameters_mm、preview_route: false、allow_vias: false、micro_tier、judge_mode 等）",
      }),
    ),
    session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  });
}

export async function executeEdaPcbBlockBuild(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbBlockBuildParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveBlockId =
    typeof params.block_id === "string" && params.block_id.trim()
      ? params.block_id.trim()
      : rt.env.agentRole === "pcb_layout" && rt.env.boundModuleId
        ? rt.env.boundModuleId
        : undefined;
  const result = (await rt.postJson(
    "/api/eda/pcb/blocks/build",
    {
      cwd: ctx.cwd,
      ...params,
      ...(effectiveBlockId ? { block_id: effectiveBlockId } : {}),
    },
    60000,
    signal,
  )) as Record<string, unknown>;
  const { preview_png_base64, ...rest } = result ?? {};
  if (
    rt.env.agentRole === "pcb_layout" &&
    rt.env.currentSessionId &&
    (params.action ?? "build") !== "list" &&
    params.action !== "delete" &&
    rest?.ok === true
  ) {
    const blockObj =
      rest.block && typeof rest.block === "object"
        ? (rest.block as Record<string, unknown>)
        : undefined;
    const activeVar =
      blockObj?.active_variant && typeof blockObj.active_variant === "object"
        ? (blockObj.active_variant as Record<string, unknown>)
        : undefined;
    const blockId =
      (typeof blockObj?.block_id === "string" && blockObj.block_id.trim()) ||
      (typeof rest.block_id === "string" && rest.block_id.trim()) ||
      effectiveBlockId ||
      rt.env.boundModuleId ||
      "block";
    rt.pcbTurn.lastBlockId = blockId;
    const partCount =
      typeof blockObj?.ref_count === "number"
        ? blockObj.ref_count
        : Array.isArray(blockObj?.refs)
          ? blockObj.refs.length
          : undefined;
    const fillRatioNum =
      typeof activeVar?.fill_ratio === "number"
        ? activeVar.fill_ratio
        : typeof blockObj?.fill_ratio === "number"
          ? blockObj.fill_ratio
          : undefined;
    const fillRatio =
      typeof fillRatioNum === "number" ? `${Math.round(fillRatioNum * 100)}%` : undefined;
    const collisions =
      typeof activeVar?.intra_block_collisions === "number"
        ? activeVar.intra_block_collisions
        : 0;
    const judgeAlerts =
      typeof activeVar?.judge_alert_count === "number"
        ? activeVar.judge_alert_count
        : 0;
    const judgeScore =
      typeof activeVar?.judge_score === "number" ? activeVar.judge_score : undefined;
    const converged = collisions === 0 && judgeAlerts === 0;
    const summaryParts = [`模块拼块 ${blockId} 已构建落盘`];
    if (partCount !== undefined) summaryParts.push(`${partCount} 件`);
    if (fillRatio) summaryParts.push(`填充率 ${fillRatio}`);
    if (collisions > 0) summaryParts.push(`块内碰撞 ${collisions} 处`);
    if (judgeAlerts > 0) {
      summaryParts.push(`Micro-Judge 告警 ${judgeAlerts} 项`);
    } else if (judgeScore !== undefined) {
      summaryParts.push(`Micro-Judge 通过 (${judgeScore.toFixed(2)})`);
    } else {
      summaryParts.push("Micro-Judge 通过");
    }
    const notified = await rt.notifyPcbParent(
      ctx.cwd,
      {
        task_id: blockId,
        module_id: blockId,
        gate_action: "block_ready",
        verdict: converged ? "pass" : "needs_review",
        summary: summaryParts.join(" · "),
      },
      signal,
    );
    if (notified) {
      rest.parent_callback_scheduled = true;
    }
  }
  if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
    return {
      content: [
        { type: "text" as const, text: compactJson(rest) },
        { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
      ],
      details: rest,
    };
  }
  return asTextResult(rest, rest?.ok === false);
}

export function buildEdaPcbBlockPackParams(canApplyPack: boolean) {
  return Type.Object({
    block_ids: Type.Optional(
      Type.Array(Type.String(), { description: "可选：指定参与拼板的 block_id 列表，省略则拼合全部已构建拼块" }),
    ),
    inter_block_gap_mm: Type.Optional(
      Type.Number({ description: "拼块之间预留走线走廊间隙 mm，默认 1.0" }),
    ),
    edge_clearance_mm: Type.Optional(
      Type.Number({ description: "拼块距板边/挖槽安全边距 mm，默认 0.5" }),
    ),
    allow_rotation: Type.Optional(
      Type.Boolean({ description: "是否允许未锁定拼块做 0/90/180/270° 刚体旋转，默认 true" }),
    ),
    allow_variant_switch: Type.Optional(
      Type.Boolean({ description: "是否允许求解器替你切换块的历史变体，默认 false（尊重当前选定/微调变体）" }),
    ),
    legalize_only: Type.Optional(
      Type.Boolean({ description: "纯最小位移物理合法化模式（仅消除 OBB 碰撞与越界，绝不施加弹簧拉扯；Macro 先验默认开启，手传 seed_origins_mm 时建议传 true）" }),
    ),
    include_local_copper: Type.Optional(
      Type.Boolean({ description: "是否自动继承 Stage 1 沙盒预布好的块内安全铜线/过孔进入 staged_id 补丁（经全板板框/焊盘/禁盘中孔/跨块间距原子校验），默认 true" }),
    ),
    use_macro_prior: Type.Optional(
      Type.Boolean({ description: "是否启用 Macro ONNX 宏观先验与钉死块条件补全，默认 true" }),
    ),
    style: Type.Optional(
      Type.Union([Type.Literal("auto"), Type.Literal("macro_prior"), Type.Literal("compact_flow")], {
        description: "布局风格：auto（默认，Macro 物理合法时直接采用 Macro，同时附带 compact_flow 客观指标对比）/ macro_prior / compact_flow",
      }),
    ),
    virtual_board_mm: Type.Optional(
      Type.Object(
        {
          width: Type.Number({ description: "虚拟板宽 (mm, >=10)" }),
          height: Type.Number({ description: "虚拟板高 (mm, >=10)" }),
          originX: Type.Optional(Type.Number({ description: "虚拟板左边界 minX (mm)，默认 0" })),
          originY: Type.Optional(
            Type.Number({
              description:
                "虚拟板下边界 minY (mm)；嘉立创默认顶左原点为 (0,0) 向 -Y 延伸（即 y∈[-height, 0]），省略时默认 -height。若所有 seed_origins_mm 均在 -Y 象限而误传 originY=0，服务端会自动对齐到 -height",
            }),
          ),
        },
        { description: "可选：尚未画板框前先按虚拟板框尺寸试拼（y 默认遵循嘉立创 [-height, 0] 坐标系）" },
      ),
    ),
    seed_origins_mm: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object({ xMm: Type.Number(), yMm: Type.Number() }),
        { description: "可选：指定部分或全部拼块的参考中心坐标 (mm)（优先于 Macro 预测，配合 legalize_only=true 精准落位）" },
      ),
    ),
    seed_rotations_deg: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Union([Type.Literal(0), Type.Literal(90), Type.Literal(180), Type.Literal(270)]),
        { description: "可选：指定各拼块的初始刚体旋转角（块级刚体旋转仅支持 0/90/180/270°）" },
      ),
    ),
    pinned_block_ids: Type.Optional(
      Type.Array(Type.String(), {
        description: "可选：本次拼板硬钉不动的 block_id 列表（配合 seed_origins_mm / seed_rotations_deg 零位移锁死，无需改写块文件）",
      }),
    ),
    zoom_region_mm: Type.Optional(
      Type.Object(
        {
          minXMm: Type.Number(),
          minYMm: Type.Number(),
          maxXMm: Type.Number(),
          maxYMm: Type.Number(),
        },
        { description: "可选：仅将宏观预览 PNG 局部放大裁剪到指定毫米视口，便于核查板边接口与毫米级间隙" },
      ),
    ),
    ...(canApplyPack
      ? {
          apply: Type.Optional(
            Type.Boolean({ description: "仅 general 可用：审完后直接原子写入实板，默认 false" }),
          ),
        }
      : {}),
    session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  });
}

export async function executeEdaPcbBlockPack(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbBlockPackParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
  canApplyPack: boolean,
) {
  const isWrite = canApplyPack && params.apply === true;
  const result = (await rt.postJson(
    "/api/eda/pcb/blocks/pack",
    {
      cwd: ctx.cwd,
      ...params,
      ...(!canApplyPack ? { apply: false } : {}),
    },
    isWrite ? PCB_WRITE_TIMEOUT_MS : 60000,
    signal,
  )) as Record<string, unknown>;
  if (isWrite) describeUnconfirmedWrite(result);
  const { preview_png_base64, ...rest } = result ?? {};
  if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
    return {
      content: [
        { type: "text" as const, text: compactJson(rest) },
        { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
      ],
      details: rest,
    };
  }
  return asTextResult(rest, rest?.ok === false);
}

export const edaPcbPatchParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("list_staged"),
      Type.Literal("review_staged"),
      Type.Literal("dry_run"),
      Type.Literal("apply"),
      Type.Literal("undo"),
      Type.Literal("list_undo"),
      Type.Literal("breaker_status"),
      Type.Literal("record_attempt"),
      Type.Literal("import_changes"),
      Type.Literal("detailed_drc"),
      Type.Literal("ratlines"),
      Type.Literal("screenshot"),
      Type.Literal("export"),
    ],
    { description: "执行动作类型" },
  ),
  staged_id: Type.Optional(
    Type.String({ description: "action 为 review_staged / apply 时指定沙箱暂存单 ID（review_staged 省略则审最新一单）" }),
  ),
  patch: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description: "action 为 dry_run/apply 时的统一 PcbPatch（省略时若传 staged_id 则直接应用暂存单）",
    }),
  ),
  checkpoint_id: Type.Optional(Type.String({ description: "action=undo 时指定撤销检查点 ID，省略则撤回最近一次" })),
  min_clearance_mm: Type.Optional(Type.Number({ description: "校验最小器件间距 mm，默认 0.20" })),
  enforce_board_containment: Type.Optional(Type.Boolean({ description: "是否强制所有移动器件位于板框内，默认 true" })),
  schematic_uuid: Type.Optional(Type.String({ description: "action=import_changes 可选指定原理图 UUID" })),
  force: Type.Optional(Type.Boolean({ description: "action=import_changes 是否强制免弹窗同步，默认 true" })),
  include_groups: Type.Optional(Type.Boolean({ description: "action=detailed_drc 是否按违规分组返回，默认 true" })),
  filter_net: Type.Optional(Type.String({ description: "action=detailed_drc 可选：按网络名过滤返回的违规明细（不影响全板 totalCount/byType）" })),
  filter_type: Type.Optional(Type.String({ description: "action=detailed_drc 可选：按违规类型/规则名过滤返回的违规明细" })),
  limit: Type.Optional(Type.Number({ description: "action=detailed_drc 可选：返回违规明细上限（1~200，默认 40）" })),
  max_ratlines: Type.Optional(Type.Number({ description: "action=ratlines 仅限制明细样本（0~120，默认 120），unroutedCount 和 byNet 始终统计全板" })),
  mode_3d: Type.Optional(Type.Boolean({ description: "action=screenshot 是否截取 3D 预览，默认 false (2D)" })),
  zoom_region_mm: Type.Optional(
    Type.Object(
      {
        minXMm: Type.Number(),
        minYMm: Type.Number(),
        maxXMm: Type.Number(),
        maxYMm: Type.Number(),
      },
      { description: "action=screenshot 或 review_staged 可选：放大到指定毫米局部区域，核对板边间隙与精细焊盘" },
    ),
  ),
  export_kind: Type.Optional(
    Type.Union([
      Type.Literal("gerber"),
      Type.Literal("bom"),
      Type.Literal("pick_place"),
      Type.Literal("step"),
      Type.Literal("pdf"),
      Type.Literal("netlist"),
    ]),
  ),
  export_format: Type.Optional(Type.String({ description: "导出格式，如 csv / xlsx / Protel2" })),
  output_dir: Type.Optional(Type.String({ description: "可选：导出目标目录，省略默认落盘到 .eda-agent/pcb-exports" })),
  file_name: Type.Optional(Type.String({ description: "可选：导出文件名" })),
  stage: Type.Optional(Type.String({ description: "action=record_attempt 问题阶段" })),
  category: Type.Optional(Type.String({ description: "action=record_attempt 问题类别，如 drc / route / pack" })),
  refs: Type.Optional(Type.Array(Type.String(), { description: "action=record_attempt 相关位号" })),
  nets: Type.Optional(Type.Array(Type.String(), { description: "action=record_attempt 相关网络" })),
  metric: Type.Optional(Type.Number({ description: "action=record_attempt 当前误差指标（越小越好，如 DRC 错误数）" })),
  summary: Type.Optional(Type.String({ description: "action=record_attempt 摘要" })),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export async function executeEdaPcbPatch(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbPatchParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const isWrite = params.action === "apply" || params.action === "undo";
  const result = (await rt.postJson(
    "/api/eda/pcb/patch",
    {
      cwd: ctx.cwd,
      ...params,
    },
    isWrite ? PCB_WRITE_TIMEOUT_MS : 60000,
    signal,
  )) as Record<string, unknown>;
  if (isWrite) describeUnconfirmedWrite(result);
  const { preview_png_base64, imageBase64, base64, dataUrl, ...rest } = result ?? {};
  if (rt.env.agentRole === "pcb_review" && rt.env.currentSessionId) {
    const stagedId =
      (typeof params.staged_id === "string" && params.staged_id.trim()) ||
      (typeof rest.staged_id === "string" && rest.staged_id.trim()) ||
      rt.pcbTurn.lastStagedId ||
      "pcb-review";
    if (stagedId !== "pcb-review") rt.pcbTurn.lastStagedId = stagedId;
    if (params.action === "review_staged" && rest.ready_to_land === true) {
      rt.pcbTurn.pendingPassReview = true;
    } else if (params.action === "apply" || params.action === "undo") {
      rt.pcbTurn.pendingPassReview = false;
    }
    // No premature single-tool parent wakeups! pcb_review formally delivers its verified
    // contract receipt & wakes pcb_floorplan once via `eda_pcb_review_submit(...)`.
  }
  let img: string | null = null;
  let mimeType = "image/png";
  if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
    img = preview_png_base64;
  } else if (typeof dataUrl === "string" && dataUrl.length > 0) {
    const m = dataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s);
    if (m) {
      mimeType = m[1];
      img = m[2];
    }
  } else if (typeof imageBase64 === "string" && imageBase64.length > 0) {
    img = imageBase64;
  } else if (typeof base64 === "string" && base64.length > 100) {
    img = base64;
  }
  if (img) {
    return {
      content: [
        { type: "text" as const, text: compactJson(rest) },
        { type: "image" as const, data: img, mimeType },
      ],
      details: rest,
    };
  }
  return asTextResult(rest, rest?.ok === false);
}

export const edaPcbSilkPatchParams = Type.Object({
  action: Type.Union(
    [
      Type.Literal("screenshot"),
      Type.Literal("list_undo"),
      Type.Literal("undo"),
    ],
    {
      description:
        "pcb_silkscreen 专属只读截图与丝印撤销操作：screenshot（实板 2D/3D 真机截图，支持 mode_3d 与 zoom_region_mm）、list_undo（查可撤销丝印检查点）、undo（按 LIFO 撤销自身丝印检查点，铜皮检查点受硬锁保护）",
    },
  ),
  checkpoint_id: Type.Optional(Type.String({ description: "action=undo 可选：回滚到并包含指定丝印检查点 ID" })),
  mode_3d: Type.Optional(Type.Boolean({ description: "action=screenshot 是否截取 3D 预览，默认 false (2D)" })),
  zoom_region_mm: Type.Optional(
    Type.Object(
      {
        minXMm: Type.Number(),
        minYMm: Type.Number(),
        maxXMm: Type.Number(),
        maxYMm: Type.Number(),
      },
      { description: "action=screenshot 可选：放大到指定毫米局部区域核对丝印清晰度与引脚标注" },
    ),
  ),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export const edaPcbSilkDfmCheckParams = Type.Object({
  scope: Type.Optional(
    Type.Literal("silkscreen", {
      description: "固定 silkscreen：仅执行嘉立创 DFM 丝印全套核验（#18 字高/线宽/ss2pad、ss2pth 距孔、ssl_w 线宽、comp_body_has_ss、文字互压、底层镜像与出板框）",
    }),
  ),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export const edaPcbDfmCheckParams = Type.Object({
  scope: Type.Optional(
    Type.Union(
      [
        Type.Literal("electrical"),
        Type.Literal("silkscreen"),
        Type.Literal("all"),
      ],
      {
        description:
          "检查范围：electrical（P4 电气终审推荐：延后丝印，聚焦 17 项电气/钻孔/铜皮 + SMT + 补强）、silkscreen（P5 丝印专项复核：#18 + ss2pth + ssl_w + comp_body_has_ss + 文字互压/底层镜像/出框）、all（全量，默认）",
      },
    ),
  ),
  board_material: Type.Optional(
    Type.Union(
      [
        Type.Literal("FR4"),
        Type.Literal("HDI"),
        Type.Literal("HIGH_FREQ"),
        Type.Literal("ALUMINUM"),
        Type.Literal("COPPER"),
      ],
      { description: "板材类型，默认 FR4" },
    ),
  ),
  board_thickness_mm: Type.Optional(Type.Number({ description: "板厚 (mm)，默认 1.6" })),
  copper_weight_oz: Type.Optional(Type.Number({ description: "外层铜厚 (oz)，默认 1" })),
  inner_copper_weight_oz: Type.Optional(Type.Number({ description: "多层板内层铜厚 (oz)，默认 0.5" })),
  smt_tier: Type.Optional(
    Type.Union([Type.Literal("economic"), Type.Literal("standard")], {
      description: "SMT 贴片标准档位：economic（经济型，0402 起）或 standard（标准型，0201 起），默认 economic",
    }),
  ),
  include_smt: Type.Optional(Type.Boolean({ description: "是否执行 7 项嘉立创 SMT DFM 检查，默认 true" })),
  allow_via_in_pad: Type.Optional(
    Type.Boolean({ description: "是否允许 2/4 层盘中孔（6 层及以上默认按嘉立创免费沉金树脂塞孔自动降级为 info），默认 false" }),
  ),
  check_same_net_pad_spacing_mm: Type.Optional(
    Type.Number({ description: "可选：开启同网络同层焊盘间距专项检查的最小阈值 (mm)，如 0.15" }),
  ),
  open_in_external_dfm: Type.Optional(
    Type.Union([Type.Literal("none"), Type.Literal("jlc"), Type.Literal("cam350")], {
      description: "可选 L3 生态联动：导出最新 Gerber 后一键拉起本机嘉立创 DFM (jlc) 或 CAM350+AutoImport 宏 (cam350)，默认 none",
    }),
  ),
  external_dfm_path: Type.Optional(
    Type.String({ description: "可选：显式指定本机 dfmapp.exe 或 cam350.exe 路径（省略自动探测）" }),
  ),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export async function executeEdaPcbDfmCheck(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbDfmCheckParams> | Static<typeof edaPcbSilkDfmCheckParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveParams =
    rt.env.agentRole === "pcb_silkscreen"
      ? { ...params, scope: "silkscreen" as const }
      : params;
  const result = (await rt.postJson(
    "/api/eda/pcb/dfm",
    {
      cwd: ctx.cwd,
      ...effectiveParams,
    },
    90000,
    signal,
  )) as Record<string, unknown>;
  return asTextResult(result, result?.ok === false);
}

export const edaPcbSimulateParams = Type.Object({
  analyses: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("dc_ir_drop"),
        Type.Literal("impedance_crosstalk"),
        Type.Literal("si_pi_geometry"),
        Type.Literal("pdn_ac"),
        Type.Literal("signal_channel"),
        Type.Literal("thermal"),
      ]),
      { description: "可选：指定运行的仿真套件子集，省略则全部运行" },
    ),
  ),
  stackup_preset: Type.Optional(
    Type.Union(
      [
        Type.Literal("jlc_2l_16"),
        Type.Literal("jlc_4l_7628"),
        Type.Literal("jlc_4l_3313"),
        Type.Literal("jlc_6l_3313"),
      ],
      { description: "可选：嘉立创标准叠层预设（省略按实板铜层数自动匹配）" },
    ),
  ),
  copper_weight_oz: Type.Optional(Type.Number({ description: "外层铜厚 (oz)，默认 1" })),
  ambient_temp_c: Type.Optional(Type.Number({ description: "环境温度 (°C)，默认 25" })),
  power_loads: Type.Optional(
    Type.Array(
      Type.Object({
        net: Type.String(),
        current_a: Type.Number(),
        voltage_v: Type.Optional(Type.Number()),
        source_ref: Type.Optional(Type.String()),
        max_drop_pct: Type.Optional(Type.Number()),
        target_impedance_ohm: Type.Optional(Type.Number()),
      }),
      { description: "可选：已知电源轨负载电流与目标阻抗/压降预算" },
    ),
  ),
  diff_pairs: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.Optional(Type.String()),
        pos_net: Type.String(),
        neg_net: Type.String(),
        target_zdiff_ohm: Type.Optional(Type.Number()),
        max_skew_mm: Type.Optional(Type.Number()),
        min_parallel_ratio: Type.Optional(Type.Number()),
      }),
      { description: "可选：显式指定差分对（省略时也会自动识别 USB/DP-DM/P-N/CAN 等）" },
    ),
  ),
  critical_nets: Type.Optional(Type.Array(Type.String(), { description: "可选：重点做阻抗与阶跃通道仿真的高速/时钟网络列表" })),
  power_dissipation: Type.Optional(
    Type.Array(
      Type.Object({
        ref: Type.String(),
        power_w: Type.Number(),
        max_tj_c: Type.Optional(Type.Number()),
      }),
      { description: "可选：功率器件已知功耗 (W) 与结温上限 (°C)" },
    ),
  ),
  session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
});

export async function executeEdaPcbSimulate(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbSimulateParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/simulate",
    {
      cwd: ctx.cwd,
      ...params,
    },
    90000,
    signal,
  )) as Record<string, unknown>;
  return asTextResult(result, result?.ok === false);
}

export const edaPcbReviewSubmitParams = Type.Object({
  review_stage: Type.Union(
    [
      Type.Literal("land_placement"),
      Type.Literal("electrical_signoff"),
      Type.Literal("final_export"),
    ],
    {
      description:
        "必填：本次终审交卷对应的阶段契约：land_placement（沙箱审单与摆件落盘）/ electrical_signoff（实板四重电气终审）/ final_export（丝印复核与制板文件导出）",
    },
  ),
  verdict: Type.Union(
    [
      Type.Literal("landed"),
      Type.Literal("rejected"),
      Type.Literal("pass"),
      Type.Literal("needs_fix"),
      Type.Literal("exported"),
      Type.Literal("reverted"),
    ],
    {
      description:
        "必填：本轮结论：land_placement 用 landed/rejected；electrical_signoff 用 pass/needs_fix；final_export 用 exported/needs_fix；回滚后用 reverted",
    },
  ),
  summary: Type.String({
    description: "必填：简洁明确的本轮终审结论摘要（自动落盘至 .eda-agent/pcb-review-report.md 并回传主会话）",
  }),
  staged_id: Type.Optional(
    Type.String({ description: "land_placement 推荐：对应审单/落盘的 staged_id" }),
  ),
  recommended_scope: Type.Optional(
    Type.Union(
      [
        Type.Literal("none"),
        Type.Literal("live_micro"),
        Type.Literal("sandbox_repack"),
        Type.Literal("sch_sync"),
        Type.Literal("silk_fix"),
      ],
      {
        description:
          "打回时强烈建议指定：live_micro（实板精准微调修线/修孔/铺铜，严禁退回拼板）、sandbox_repack（退回沙盘重排）、sch_sync（原理图/BOM 漂移）、silk_fix（丝印微调）；通过时用 none",
      },
    ),
  ),
  defects: Type.Optional(
    Type.Array(
      Type.Object({
        id: Type.Optional(Type.String({ description: "缺陷编号，如 DFM-001 / DRC-001 / REV-001" })),
        source: Type.Optional(
          Type.Union([
            Type.Literal("ratlines"),
            Type.Literal("drc"),
            Type.Literal("dfm"),
            Type.Literal("sim"),
            Type.Literal("staged"),
            Type.Literal("silk"),
            Type.Literal("review"),
          ]),
        ),
        rule_code: Type.Optional(Type.String({ description: "规则码，如 jlc_pcb_pad_to_line_spacing / smd_between_pads_trace" })),
        severity: Type.Optional(Type.Union([Type.Literal("blocker"), Type.Literal("warn")])),
        ref: Type.Optional(Type.String({ description: "涉及器件位号，如 R17 / J1" })),
        net: Type.Optional(Type.String({ description: "涉及网络名，如 VDD_SYS / GND" })),
        x_mm: Type.Optional(Type.Number({ description: "精确 X 坐标 (mm)" })),
        y_mm: Type.Optional(Type.Number({ description: "精确 Y 坐标 (mm)" })),
        primitive_id: Type.Optional(Type.String({ description: "图元 primitiveId" })),
        actual: Type.Optional(Type.String({ description: "实测值，如 0.083mm" })),
        standard: Type.Optional(Type.String({ description: "标准阈值，如 ≥0.10mm" })),
        scope: Type.Optional(
          Type.Union([
            Type.Literal("live_micro"),
            Type.Literal("sandbox_repack"),
            Type.Literal("sch_sync"),
            Type.Literal("silk_fix"),
          ]),
        ),
        message: Type.String({ description: "缺陷描述" }),
        fix_hint: Type.Optional(Type.String({ description: "建议精准修复动作" })),
      }),
      {
        description:
          "结构化阻断缺陷清单（服务端还会自动合并最新机器检出的未豁免阻断并完整落盘，彻底杜绝 320 字截断丢信息）",
      },
    ),
  ),
  waivers: Type.Optional(
    Type.Array(
      Type.Object({
        finding_id: Type.String({ description: "待豁免的静态 DFM/仿真 finding_id 或 rule_code（官方 ratlines/DRC 绝对不可豁免）" }),
        rule_code: Type.Optional(Type.String({ description: "可选：对应规则码" })),
        reason: Type.String({ description: "必填（≥8字）：明确工程误判依据或设计取舍理由，持久写入终审报告供用户审计" }),
        evidence_note: Type.Optional(Type.String({ description: "可选：实板截图/官方 DRC/数据手册佐证说明" })),
      }),
      {
        description:
          "显式工程豁免清单（仅限静态 DFM/仿真确证误判，逐条写明工程理由并自动记入报告供用户审计，避免无谓弹窗打断用户）",
      },
    ),
  ),
});

export async function executeEdaPcbReviewSubmit(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbReviewSubmitParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/review/submit",
    {
      cwd: ctx.cwd,
      ...params,
    },
    20000,
    signal,
  )) as Record<string, unknown>;

  if (result?.ok === true && rt.env.agentRole === "pcb_review" && rt.env.currentSessionId) {
    rt.pcbTurn.pendingPassReview = false;
    const sub = (result.submission && typeof result.submission === "object"
      ? result.submission
      : {}) as Record<string, unknown>;
    const openBlockers = Array.isArray(sub.open_blockers) ? sub.open_blockers : [];
    const waivedItems = Array.isArray(sub.waived_items) ? sub.waived_items : [];
    const gateSnapshot =
      sub.gate_snapshot && typeof sub.gate_snapshot === "object"
        ? (sub.gate_snapshot as Record<string, string>)
        : undefined;
    const notified = await rt.notifyPcbParent(
      ctx.cwd,
      {
        task_id:
          (typeof sub.staged_id === "string" && sub.staged_id.trim()) ||
          `pcb-${params.review_stage}`,
        gate_action: "review_submitted",
        review_stage: params.review_stage,
        verdict: params.verdict,
        recommended_scope:
          typeof sub.recommended_scope === "string"
            ? sub.recommended_scope
            : params.recommended_scope,
        round: typeof sub.round === "number" ? sub.round : undefined,
        copper_revision:
          typeof sub.copper_revision === "number" ? sub.copper_revision : undefined,
        silk_revision: typeof sub.silk_revision === "number" ? sub.silk_revision : undefined,
        report_md_path:
          typeof result.report_md_path === "string" ? result.report_md_path : undefined,
        contract_json_path:
          typeof result.contract_json_path === "string"
            ? result.contract_json_path
            : undefined,
        open_blockers: openBlockers,
        waived_count: waivedItems.length,
        gate_snapshot: gateSnapshot,
        summary: params.summary,
      },
      signal,
    );
    if (notified) result.parent_callback_scheduled = true;
  }

  return asTextResult(result, result?.ok === false);
}
