import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import {
  type EdaToolRuntime,
  PCB_WRITE_TIMEOUT_MS,
  asTextResult,
  describeUnconfirmedWrite,
} from "./runtime";

export const edaPcbToolSearchParams = Type.Object({
  query: Type.Optional(Type.String({ description: "中英文检索词，如 差分等长 / NFC 线圈 / 无线充电 / 环形 LED / 铺铜 / 转板 / 叠层 / 规则" })),
  kind: Type.Optional(
    Type.Union(
      [
        Type.Literal("block"),
        Type.Literal("patch"),
        Type.Literal("analyze"),
        Type.Literal("cli_script"),
      ],
      {
        description: "按类型过滤：block（局部成块）/ patch（布线铺铜丝印）/ analyze（诊断）/ cli_script（实机 CLI 复合脚本）",
      },
    ),
  ),
  category: Type.Optional(Type.String({ description: "可选类别：block_synth / routing / tuning / pour / silkscreen / analysis / cli / custom" })),
  tags: Type.Optional(Type.Array(Type.String())),
  source: Type.Optional(Type.Union([Type.Literal("builtin"), Type.Literal("script")])),
  limit: Type.Optional(Type.Number({ description: "返回条数上限，默认 12" })),
});

export async function executeEdaPcbToolSearch(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbToolSearchParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson("/api/eda/pcb/tools/search", params, 15000, signal)) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaPcbToolSpecParams = Type.Object({
  tool_id: Type.String({ description: "PCB 脚本工具库工具 ID，如 cli.open_or_switch_pcb / cli.import_changes / route.rust_3d / coil.planar_spiral / via.resize / block.circular_array" }),
  include_source: Type.Optional(Type.Boolean({ description: "是否附带脚本源码（用于学习 CLI 教学范例或调试/改写脚本），默认 false" })),
});

export async function executeEdaPcbToolSpec(
  rt: EdaToolRuntime,
  params: Static<typeof edaPcbToolSpecParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson("/api/eda/pcb/tools/spec", params, 15000, signal)) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export function buildEdaPcbToolRunParams(
  canApplyTool: boolean,
  canCliDoc: boolean,
  canCliScript: boolean,
  canSandbox: boolean,
  silkOnly = false,
) {
  return Type.Object({
    mode: Type.Optional(
      canCliScript && canSandbox
        ? Type.Union(
            [
              Type.Literal("tool"),
              Type.Literal("sandbox"),
              Type.Literal("cli_doc"),
              Type.Literal("cli_script"),
            ],
            {
              description:
                "执行模式：tool（按 tool_id 自动路由：布线/铺铜/微操/CLI/分析）/ sandbox（离线沙盒 JS）/ cli_doc（渐进查 API）/ cli_script（全量开放实机 CLI 脚本）",
            },
          )
        : canSandbox
          ? Type.Union([Type.Literal("tool"), Type.Literal("sandbox")], {
              description: "执行模式：tool（按 tool_id 自动路由）/ sandbox（离线沙盒 JS）",
            })
          : Type.Literal("tool", {
              description: silkOnly
                ? "丝印与板面美工专属执行模式：仅允许 mode='tool' 调用 silk.*（auto_designators / auto_annotations / draw_svg / annotate / preview）或白名单只读 cli.*"
                : "纯只读终审执行模式：仅允许 mode='tool' 调用白名单只读 cli.* 查询或 analyze.* 诊断",
            }),
    ),
    tool_id: Type.Optional(
      Type.String({
        description: silkOnly
          ? "mode=tool 时必传：丝印工具（silk.preview / silk.auto_designators / silk.auto_annotations / silk.draw_svg / silk.annotate）或白名单只读查板工具（cli.open_or_switch_pcb / cli.board_outline_read / cli.components_summary_read / cli.components_geometry_read）"
          : "mode=tool 时必传：PCB 脚本工具库工具 ID（如 cli.open_or_switch_pcb / cli.import_changes / route.rust_3d / via.resize / analyze.micro_judge）",
      }),
    ),
    ...(canSandbox || canCliScript
      ? {
          script: Type.Optional(
            Type.String({
              description:
                "mode=sandbox 时写纯沙盒 JS（pcb/geometry/blockBuilder/patchBuilder）；mode=cli_script 时写实机异步函数体（async (eda, args) => { ... return ...; }，eda.<小写前缀> 如 eda.pcb_Layer，单位 mil，取值 getState_*()，即写即跑无需先保存）",
            }),
          ),
        }
      : {}),
    neighbor_block_ids: Type.Optional(
      Type.Array(Type.String(), {
        description: "可选：已通过 pinned_world_pos_mm 定位的邻块 ID 列表，预览布线会自动避开邻块碰撞体，降低 Stage-2 全板校验降级率",
      }),
    ),
    params: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "传递给工具或脚本的参数对象（cli_script 里对应 args）" })),
    ...(canCliDoc
      ? {
          doc_target: Type.Optional(
            Type.Union([Type.Literal("api"), Type.Literal("format")], {
              description: "mode=cli_doc 时指定查 api（默认）还是 format（设计文件格式）",
            }),
          ),
          doc_search: Type.Optional(
            Type.String({ description: "mode=cli_doc 第一步：英文关键词检索（至少 2 字符，与 doc_class 互斥）" }),
          ),
          doc_class: Type.Optional(
            Type.String({ description: "mode=cli_doc 第二步：查单个类/枚举方法列表（如 DMT_Board / PCB_Drc）" }),
          ),
          doc_method: Type.Optional(
            Type.String({ description: "mode=cli_doc 第三步：配合 doc_class 查单个方法完整签名与示例" }),
          ),
          ...(canCliScript
            ? {
                read_only: Type.Optional(
                  Type.Boolean({ description: "mode=cli_script 可选开关：默认 false（全量开放切屏/建板/属性配置与图元快速微调）；仅纯查询脚本可传 true 以跳过事务并禁止写入 API" }),
                ),
              }
            : {}),
        }
      : {}),
    ...(canSandbox
      ? {
          block_id: Type.Optional(Type.String({ description: "当脚本产出 ModuleBlock 时注册保存用的 block_id" })),
        }
      : {}),
    ...(canApplyTool
      ? {
          apply: Type.Optional(
            Type.Boolean({ description: "仅 pcb_floorplan/general 可用：patch 类布线/铺铜/丝印/精修工具校验通过时直接原子写入实板，默认 false（否则自动暂存返回 staged_id）" }),
          ),
        }
      : {}),
    timeout_ms: Type.Optional(Type.Number({ description: "超时毫秒数（沙盒 100~5000，CLI 2000~45000，route.rust_3d 5000~90000）" })),
    session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  });
}

export async function executeEdaPcbToolRun(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbToolRunParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
  canApplyTool: boolean,
) {
  const defaultBlockId =
    rt.env.agentRole === "pcb_layout" && rt.env.boundModuleId && !(typeof params.block_id === "string" && params.block_id.trim())
      ? rt.env.boundModuleId
      : undefined;
  const innerParamTimeout =
    params.params && typeof params.params === "object" && typeof (params.params as Record<string, unknown>).timeout_ms === "number"
      ? Number((params.params as Record<string, unknown>).timeout_ms)
      : undefined;
  const requestedTimeout =
    typeof params.timeout_ms === "number"
      ? params.timeout_ms
      : innerParamTimeout ?? (params.tool_id === "route.rust_3d" ? 45000 : 40000);
  const httpTimeoutMs = Math.max(65000, Math.min(120000, requestedTimeout + 20000));
  const isWrite = canApplyTool && params.apply === true;
  const result = (await rt.postJson(
    "/api/eda/pcb/tools/run",
    {
      cwd: ctx.cwd,
      ...params,
      ...(defaultBlockId ? { block_id: defaultBlockId } : {}),
      ...(!canApplyTool ? { apply: false } : {}),
    },
    isWrite ? PCB_WRITE_TIMEOUT_MS + httpTimeoutMs : httpTimeoutMs,
    signal,
  )) as Record<string, unknown>;
  if (isWrite) describeUnconfirmedWrite(result);
  const { preview_png_base64, ...rest } = result ?? {};
  if (
    rt.env.agentRole === "pcb_layout" &&
    rest?.tool_id === "place.rework_region" &&
    typeof rest?.staged_id === "string" &&
    rest.staged_id.trim()
  ) {
    rt.pcbTurn.lastStagedId = rest.staged_id.trim();
  }
  if (
    rt.env.agentRole === "pcb_layout" &&
    rt.env.currentSessionId &&
    rest?.ok === true &&
    rest?.result_kind === "block"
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
      defaultBlockId ||
      rt.env.boundModuleId ||
      "block";
    rt.pcbTurn.lastBlockId = blockId;
    const collisions =
      typeof activeVar?.intra_block_collisions === "number" ? activeVar.intra_block_collisions : 0;
    const judgeAlerts =
      typeof activeVar?.judge_alert_count === "number" ? activeVar.judge_alert_count : 0;
    const converged = collisions === 0 && judgeAlerts === 0;
    const tid = typeof params.tool_id === "string" && params.tool_id.trim() ? params.tool_id.trim() : "sandbox";
    const notified = await rt.notifyPcbParent(
      ctx.cwd,
      {
        task_id: blockId,
        module_id: blockId,
        gate_action: "block_ready",
        verdict: converged ? "pass" : "needs_review",
        summary: `模块拼块 ${blockId} 已通过 ${tid} 构建落盘（碰撞=${collisions}，Micro-Judge 告警=${judgeAlerts}）`,
      },
      signal,
    );
    if (notified) rest.parent_callback_scheduled = true;
  }
  if (
    rt.env.agentRole === "pcb_review" &&
    rt.env.currentSessionId &&
    rest?.ok === true &&
    rest?.applied === true
  ) {
    rt.pcbTurn.pendingPassReview = false;
    const tid = typeof params.tool_id === "string" && params.tool_id.trim() ? params.tool_id.trim() : "pcb-tool";
    const metaObj =
      rest.meta && typeof rest.meta === "object" ? (rest.meta as Record<string, unknown>) : undefined;
    const unresolved = Array.isArray(metaObj?.unresolved) ? metaObj.unresolved : [];
    const hasUnresolved = unresolved.length > 0;
    const notified = await rt.notifyPcbParent(
      ctx.cwd,
      {
        task_id: rt.pcbTurn.lastStagedId || tid,
        gate_action: hasUnresolved ? "review_feedback" : "review_landed",
        verdict: hasUnresolved ? "needs_fix" : "pass",
        summary: hasUnresolved
          ? `pcb_review 通过 ${tid} 落盘了部分布线，但仍有 ${unresolved.length} 条网络未布通，请查看详情`
          : `pcb_review 已通过 PCB 脚本工具库工具 ${tid} 校验并原子落盘至实际 PCB`,
      },
      signal,
    );
    if (notified) rest.parent_callback_scheduled = true;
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

export function buildEdaPcbToolSaveParams(canSaveCli: boolean, canSavePatch: boolean) {
  return Type.Object({
    tool_id: Type.String({ description: "唯一工具 ID（小写字母开头，推荐 script.<name> 或 cli.<name>，禁覆盖内置工具）" }),
    kind:
      canSavePatch
        ? Type.Union([
            Type.Literal("block"),
            Type.Literal("patch"),
            Type.Literal("analyze"),
            Type.Literal("cli_script"),
          ])
        : canSaveCli
          ? Type.Literal("cli_script")
          : Type.Union([Type.Literal("block"), Type.Literal("analyze")]),
    category: Type.Optional(Type.String({ description: "类别：block_synth / routing / tuning / pour / silkscreen / analysis / cli / custom" })),
    title: Type.String({ description: "简短中文标题" }),
    summary: Type.String({ description: "L1 一句话用途摘要（用于检索召回）" }),
    tags: Type.Optional(Type.Array(Type.String(), { description: "检索标签列表" })),
    params_schema: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "L2 参数 JSON Schema" })),
    returns_spec: Type.Optional(Type.String({ description: "L2 返回值约定说明" })),
    preconditions: Type.Optional(Type.Array(Type.String())),
    examples: Type.Optional(
      Type.Array(
        Type.Object({
          title: Type.String(),
          params: Type.Record(Type.String(), Type.Any()),
        }),
      ),
    ),
    notes: Type.Optional(Type.String()),
    script_source: Type.String({ description: "经验证的纯沙盒或 CLI JS 脚本源码" }),
    smoke_test_params: Type.Optional(
      Type.Record(Type.String(), Type.Any(), { description: "入库前冒烟自测用的参数对象" }),
    ),
    session: Type.Optional(Type.String({ description: "可选：多窗口时指定嘉立创会话 ID" })),
  });
}

export async function executeEdaPcbToolSave(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaPcbToolSaveParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/pcb/tools/save",
    {
      cwd: ctx.cwd,
      ...params,
    },
    60000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
