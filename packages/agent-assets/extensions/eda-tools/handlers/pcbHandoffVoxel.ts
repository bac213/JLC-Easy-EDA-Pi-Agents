import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import { slimInspectSelectionResult, slimTrialEditResult, slimVoxelResult } from "../interactiveSlim";
import {
  type EdaToolEnv,
  type EdaToolRuntime,
  asTextResult,
  pcbIdentitySchema,
  singleEditSchema,
} from "./runtime";

export const edaPcbOverviewParams = Type.Object({
  session: Type.Optional(
    Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" }),
  ),
});

export async function executeEdaPcbOverview(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbOverviewParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/overview",
    {
      cwd: ctx.cwd,
      session: params.session,
    },
    25000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbHandoffScanParams = Type.Object({
  session: Type.Optional(
    Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" }),
  ),
  include_pcb: Type.Optional(
    Type.Boolean({
      description: "是否同时采集当前打开的 PCB 画布网表与器件，默认 true",
    }),
  ),
});

export async function executeEdaPcbHandoffScan(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbHandoffScanParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/handoff/scan",
    {
      cwd: ctx.cwd,
      session: params.session,
      include_pcb: params.include_pcb ?? true,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbSaveBriefParams = Type.Object({
  brief: Type.Optional(
    Type.Record(Type.String(), Type.Any(), {
      description:
        "推荐：符合 PcbBriefSchema (pcb-brief/v1) 的结构化 JSON 对象（与 brief_yaml 二选一，优先使用本参数避免手写 YAML 缩进错误）",
    }),
  ),
  brief_yaml: Type.Optional(
    Type.String({
      description:
        "兼容：符合 PcbBriefSchema (pcb-brief/v1) 的 YAML 1.2 字符串（与 brief 二选一）",
    }),
  ),
});

export async function executeEdaPcbSaveBrief(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbSaveBriefParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  if (!params.brief && !(typeof params.brief_yaml === "string" && params.brief_yaml.trim())) {
    return asTextResult({ ok: false, error: "缺少必填参数：请提供结构化对象 `brief`（推荐）或 `brief_yaml`" }, true);
  }
  const result = (await rt.postJson(
    "/api/eda/pcb/handoff/save",
    {
      cwd: ctx.cwd,
      ...(params.brief ? { brief: params.brief } : {}),
      ...(params.brief_yaml ? { brief_yaml: params.brief_yaml } : {}),
    },
    20000,
    signal,
  )) as { ok?: boolean; parent_callback_scheduled?: boolean; [k: string]: unknown };
  // If a pcb_handoff subsession saves pcb-brief.yaml directly, schedule parent wakeup
  // (subsequent eda_pcb_gate(mark_brief_ready) in the same turn supersedes cleanly).
  if (result?.ok === true && rt.env.agentRole === "pcb_handoff" && rt.env.currentSessionId) {
    try {
      const cb = (await rt.postPinionJson(
        "/api/eda/subsession",
        {
          action: "notify_parent",
          session_id: rt.env.currentSessionId,
          cwd: ctx.cwd,
          task_id: "pcb-brief",
          role: rt.env.agentRole,
          gate_action: "mark_brief_ready",
          gate_phase: "p1_ready",
          summary: "PCB 交接契约 .eda-agent/pcb-brief.yaml 已校验落盘",
        },
        5000,
        signal,
      )) as { ok?: boolean; notified?: boolean };
      if (cb?.notified) {
        result.parent_callback_scheduled = true;
      }
    } catch {
      // Non-fatal: brief is already persisted on disk
    }
  }
  return asTextResult(result, result?.ok === false);
}

export function buildEdaPcbInspectSelectionParams(env: EdaToolEnv) {
  return Type.Object({
    session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
    ticket: Type.Optional(
      Type.String({
        description:
          "可选：工作台已有 live ticket 时务必传入以复用实时快照（传 candidate_label 可零重算切候选，传 micro_tier/judge_mode/layout_mode 可按新档位重抽）",
      }),
    ),
    module_id: Type.Optional(
      Type.String({
        description:
          "可选：V4 P2 目标模块工单 ID（绑定工单会话默认自动使用 BOUND_MODULE_ID，免人工框选画布）",
      }),
    ),
    anchor_ref: Type.Optional(
      Type.String({
        description:
          "可选：多主件模块内指定聚焦的单个主件/锚点位号（如 'U1'、'J1'、'U3'、'Y1'），留空自动选模块主锚点",
      }),
    ),
    dispatch_epoch: Type.Optional(
      Type.Number({
        description: "可选：派发代次（绑定工单会话默认自动使用 BOUND_DISPATCH_EPOCH）",
      }),
    ),
    ...(env.agentRole !== "pcb_review"
      ? {
          layout_mode: Type.Optional(
            Type.Union([Type.Literal("relaxed"), Type.Literal("compact")], {
              description: "可选：局部排布模式，默认 'relaxed'（自动启用 Micro + Micro-Judge + Rust RELAXED 闭环）",
            }),
          ),
          micro_tier: Type.Optional(
            Type.Union([Type.Literal("auto"), Type.Literal("fast"), Type.Literal("turbo")], {
              description: "可选：Micro 档位，默认 'auto'（难板自动升 turbo K=12 + DoMinO 阻尼投影；可显式指定 'fast' 或 'turbo'）",
            }),
          ),
          judge_mode: Type.Optional(
            Type.Union([Type.Literal("balanced"), Type.Literal("copper")], {
              description: "可选：Micro-Judge 裁判档位，默认 'balanced'（均衡 v2.6），极端高密铜线可传 'copper'（v2.7-ListCal）",
            }),
          ),
          candidate_label: Type.Optional(
            Type.String({
              description:
                "可选（必须配合已有 ticket）：零重算一键切换到 micro_summary.candidates_compact 中的备选方案（如 Corridor-NMS 第 2 套 'micro_fast_nms2_k3' 或 'relaxed_bumper'），切换后会返回新 ticket",
            }),
          ),
        }
      : {}),
    cwd: Type.Optional(Type.String({ description: "可选：工程根目录，默认当前工作区" })),
    identity: pcbIdentitySchema,
    use_canvas_selection: Type.Optional(
      Type.Boolean({
        description: "可选（默认 false）：仅当需强制按画布人工框选而不是按锁定工单取件时设为 true",
      }),
    ),
  });
}

export async function executeEdaPcbInspectSelection(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbInspectSelectionParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const effectiveModuleId =
    params.module_id?.trim() || (rt.env.agentRole === "pcb_layout" && rt.env.boundModuleId ? rt.env.boundModuleId : undefined);
  const effectiveDispatchEpoch =
    params.dispatch_epoch ?? (rt.env.agentRole === "pcb_layout" ? rt.env.boundDispatchEpoch : undefined);
  const result = (await rt.postJson(
    "/api/eda/pcb/inspect-selection",
    {
      session: params.session,
      ticket: params.ticket,
      cwd: params.cwd ?? ctx.cwd,
      ...(params.identity ? { identity: params.identity } : {}),
      ...(effectiveModuleId ? { module_id: effectiveModuleId } : {}),
      ...(params.anchor_ref?.trim() ? { anchor_ref: params.anchor_ref.trim() } : {}),
      ...(effectiveDispatchEpoch !== undefined ? { dispatch_epoch: effectiveDispatchEpoch } : {}),
      ...(rt.env.agentRole !== "pcb_review" && params.layout_mode ? { layout_mode: params.layout_mode } : {}),
      ...(rt.env.agentRole !== "pcb_review" && params.micro_tier ? { micro_tier: params.micro_tier } : {}),
      ...(rt.env.agentRole !== "pcb_review" && params.judge_mode ? { judge_mode: params.judge_mode } : {}),
      ...(rt.env.agentRole !== "pcb_review" && typeof params.candidate_label === "string" && params.candidate_label.trim()
        ? { candidate_label: params.candidate_label.trim() }
        : {}),
      ...(params.use_canvas_selection === true ? { use_canvas_selection: true } : {}),
      source_session_id: process.env.EDA_SESSION_ID,
    },
    60000,
    signal,
  )) as { ok?: boolean; preview_png_base64?: string; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result ?? { ok: false, error: "读取 PCB 局部选区失败" }, true);
  }
  const { preview_png_base64, ...meta } = result;
  const slimMeta = slimInspectSelectionResult(meta, {
    cwd: ctx.cwd,
    sessionId: rt.resolveLiveSessionId(ctx),
  });
  if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
    return {
      content: [
        { type: "text" as const, text: compactJson(slimMeta) },
        { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
      ],
      details: meta,
    };
  }
  return {
    content: [{ type: "text" as const, text: compactJson(slimMeta) }],
    details: meta,
  };
}

export const edaPcbVoxelMapParams = Type.Object({
  ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
  proposal_id: Type.Optional(
    Type.String({ description: "可选：查看指定多步精修 proposal_id 对应的 3D 体素字符矩阵" }),
  ),
  cell_mm: Type.Optional(
    Type.Number({ description: "宏观格大小（毫米），默认 0.50（范围 0.25~2.0）" }),
  ),
});

export async function executeEdaPcbVoxelMap(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbVoxelMapParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const result = (await rt.postJson(
    "/api/eda/pcb/voxel-map",
    {
      ticket: params.ticket,
      proposal_id: params.proposal_id,
      cell_mm: params.cell_mm,
    },
    35000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const targetState = rt.selectInteractiveState(reqEpoch, reqSessionId, ctx);
  const slim = slimVoxelResult(result, targetState, "eda_pcb_voxel_map", {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaPcbTrialEditParams = Type.Object({
  ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
  edit: Type.Union([
    singleEditSchema,
    Type.Object({
      kind: Type.Literal("batch"),
      edits: Type.Array(singleEditSchema, {
        minItems: 2,
        maxItems: 3,
        description: "2~3 步协同非嵌套编辑（如成对旋转或同步让位）",
      }),
    }),
  ]),
  reason: Type.Optional(Type.String({ description: "中文工程调整依据（例如：为 MCLK 让出直出走廊 / 纠正 100nF 内圈次序）" })),
  chain_from_proposal_id: Type.Optional(
    Type.String({
      description:
        "可选（多步串联核心参数）：传入上一步 eda_pcb_trial_edit 返回的 proposal_id，在该步结果之上继续叠加本步编辑，形成完整多步精修链",
    }),
  ),
  prior: Type.Optional(Type.Literal("before", { description: "可选：基于让位前方案试排" })),
});

export async function executeEdaPcbTrialEdit(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbTrialEditParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/trial-edit",
    {
      ticket: params.ticket,
      edit: params.edit,
      reason: params.reason,
      chain_from_proposal_id: params.chain_from_proposal_id,
      source_session_id: process.env.EDA_SESSION_ID,
      prior: params.prior,
    },
    30000,
    signal,
  )) as { ok?: boolean; collision?: boolean; preview_png_base64?: string; [k: string]: unknown };
  if (!result || result.ok === false) {
    // Geometric collision rejection includes actionable `nearest_free_offsets_mm` + `blockers`
    // sandbox guidance; return structured feedback without raising a red tool crash error.
    const isCrash = !result || result.collision !== true;
    return asTextResult(result ?? { ok: false, error: "PCB 沙盒试排失败" }, isCrash);
  }
  const { preview_png_base64, ...meta } = result;
  const slimMeta = slimTrialEditResult(meta);
  if (typeof preview_png_base64 === "string" && preview_png_base64.length > 0) {
    return {
      content: [
        { type: "text" as const, text: compactJson(slimMeta) },
        { type: "image" as const, data: preview_png_base64, mimeType: "image/png" },
      ],
      details: meta,
    };
  }
  return {
    content: [{ type: "text" as const, text: compactJson(slimMeta) }],
    details: meta,
  };
}

export const edaPcbPreviewCopperParams = Type.Object({
  ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
  proposal_id: Type.Optional(
    Type.String({
      description:
        "可选（多步后补引线核心参数）：传入 eda_pcb_trial_edit 返回的 proposal_id，直接对多步精修后的最新位姿做 M4b 实板规则同层补线核验，并同步挂到工作台待审卡片",
    }),
  ),
  choice: Type.Optional(
    Type.Union([Type.Literal("best"), Type.Literal("translation"), Type.Literal("before")], {
      description: "未传 proposal_id 时预览哪个基线方案的铜线，默认 best",
    }),
  ),
});

export async function executeEdaPcbPreviewCopper(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbPreviewCopperParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/preview-copper",
    {
      ticket: params.ticket,
      proposal_id: params.proposal_id,
      choice: params.choice ?? "best",
    },
    35000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbVoxelPlanParams = Type.Object({
  ticket: Type.String({ description: "来自 eda_pcb_inspect_selection 的有效票据" }),
  proposal_id: Type.Optional(
    Type.String({ description: "可选：在上一步 proposal_id 基础上继续叠加网格摆件与布线调整" }),
  ),
  part_moves: Type.Optional(
    Type.Array(
      Type.Object({
        ref: Type.String({ description: "外围器件位号，例如 C85 / R30" }),
        col: Type.Optional(Type.Number({ description: "目标列格号（与 row 配合做绝对定位）" })),
        row: Type.Optional(Type.Number({ description: "目标行格号（row 0 为上方，与 col 配合）" })),
        dcol: Type.Optional(Type.Number({ description: "相对横向挪格数（+向右，-向左）" })),
        drow: Type.Optional(Type.Number({ description: "相对纵向挪格数（-向上，+向下）" })),
        turn: Type.Optional(
          Type.Number({
            description: "可选逆时针旋转角度，仅支持 90、180 或 270",
          }),
        ),
      }),
      { description: "按 3D 字符矩阵格点挪动/旋转的器件列表（建议每次 2~5 颗）" },
    ),
  ),
  route_hints: Type.Optional(
    Type.Array(
      Type.Object({
        kind: Type.String({ description: "提示类型：'corridor'（走线走廊）、'via'（过孔换层点）或 'keepout'（禁布区）" }),
        net: Type.Optional(Type.String({ description: "目标网络名（corridor / via 必填）" })),
        layer: Type.Optional(Type.Number({ description: "层号：1=顶层, 2=底层, 15..=内层, 0=全层" })),
        col: Type.Optional(Type.Number({ description: "via 目标列格号（优先选矩阵中标 v 的格子）" })),
        row: Type.Optional(Type.Number({ description: "via 目标行格号" })),
        cells: Type.Optional(
          Type.Array(Type.Array(Type.Number()), {
            description: "corridor/keepout 格点序列 [[col, row], ...]",
          }),
        ),
        rect: Type.Optional(
          Type.Array(Type.Number(), {
            description: "corridor/keepout 矩形格区 [col0, row0, col1, row1]",
          }),
        ),
        allow_net: Type.Optional(
          Type.String({ description: "keepout 仅放行的网络名（留空则拦截全部网络）" }),
        ),
      }),
      { description: "涂绘在 3D 体素数组上的走线走廊、推荐过孔或局部禁布区（建议在摆件消碰后单独一次调用）" },
    ),
  ),
  clear_hints: Type.Optional(
    Type.Boolean({ description: "是否先清空此前涂绘的走廊/过孔提示再应用本轮 hints，默认 false" }),
  ),
  cell_mm: Type.Optional(
    Type.Number({ description: "可选：网格步长 (mm)，范围 0.25~2.0，默认 0.5（需与 eda_pcb_voxel_map 保持一致）" }),
  ),
  reason: Type.Optional(Type.String({ description: "本步 3D 规划目的（中文简述，将展示给用户）" })),
});

export async function executeEdaPcbVoxelPlan(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbVoxelPlanParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const result = (await rt.postJson(
    "/api/eda/pcb/voxel-plan",
    {
      ticket: params.ticket,
      proposal_id: params.proposal_id,
      part_moves: params.part_moves,
      route_hints: params.route_hints,
      clear_hints: params.clear_hints,
      ...(params.cell_mm !== undefined ? { cell_mm: params.cell_mm } : {}),
      reason: params.reason,
      source_session_id: process.env.EDA_SESSION_ID || undefined,
    },
    40000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const targetState = rt.selectInteractiveState(reqEpoch, reqSessionId, ctx);
  const slim = slimVoxelResult(result, targetState, "eda_pcb_voxel_plan", {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaPcbExportModuleDigestParams = Type.Object({
  ticket: Type.Optional(Type.String({ description: "来自 eda_pcb_inspect_selection 的票据（留空时自动只读采集当前选区）" })),
  session: Type.Optional(Type.String({ description: "可选：无 ticket 时指定嘉立创窗口 ID" })),
  module_id: Type.Optional(Type.String({ description: "模块 ID（留空时自动按主件反查 pcb-brief.yaml 或生成 mod_<ref>）" })),
  include_copper: Type.Optional(Type.Boolean({ description: "是否附带执行一次 M4b 只读补线统计，默认 false" })),
  human_notes: Type.Optional(Type.Array(Type.String(), { description: "附加给 P3 的关键备注（如禁布/特殊回流要求）" })),
});

export async function executeEdaPcbExportModuleDigest(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbExportModuleDigestParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/export-module-digest",
    {
      cwd: ctx.cwd,
      ticket: params.ticket,
      session: params.session,
      module_id: params.module_id,
      include_copper: params.include_copper ?? false,
      human_notes: params.human_notes,
    },
    35000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
