import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type EdaToolRuntime, asTextResult, attachLocalPngs } from "./runtime";

export const edaLibSearchFootprintParams = Type.Object({
  query: Type.String({
    description: "封装关键词，如 'QFN-24-EP'、'TSSOP-16'、'SOT-23-6'、'HDR-TH_4P-P2.54'",
  }),
  scope: Type.Optional(
    Type.Union([
      Type.Literal("system"),
      Type.Literal("project"),
      Type.Literal("personal"),
      Type.Literal("all"),
    ]),
  ),
  limit: Type.Optional(Type.Number({ description: "返回条数上限（1~20，默认 8）" })),
  include_geometry: Type.Optional(
    Type.Boolean({ description: "是否批量附带 lib_Footprint.getGeometry 实测几何，默认 true" }),
  ),
});

export async function executeEdaLibSearchFootprint(
  rt: EdaToolRuntime,
  params: Static<typeof edaLibSearchFootprintParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/eda/lib/search-footprint",
    {
      query: params.query,
      scope: params.scope ?? "system",
      limit: params.limit ?? 8,
      include_geometry: params.include_geometry !== false,
    },
    30000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaLibInspectParams = Type.Object({
  kind: Type.Union([Type.Literal("device"), Type.Literal("symbol"), Type.Literal("footprint")]),
  uuid: Type.String({ description: "目标器件 / 符号 / 封装的 UUID" }),
  library_uuid: Type.Optional(Type.String({ description: "所属库 UUID（不传默认查系统库）" })),
  render_png: Type.Optional(Type.Boolean({ description: "是否导出并附带 PNG 渲染预览图，默认 false" })),
});

export async function executeEdaLibInspect(
  rt: EdaToolRuntime,
  params: Static<typeof edaLibInspectParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/lib/inspect",
    {
      kind: params.kind,
      uuid: params.uuid,
      library_uuid: params.library_uuid,
      render_png: params.render_png === true,
      cwd: ctx.cwd,
    },
    30000,
    signal,
  )) as Record<string, unknown>;
  if (!result || result.ok === false) {
    return asTextResult(result ?? { ok: false, error: "库元素核查失败" }, true);
  }
  return attachLocalPngs(result, [
    { label: "符号渲染图", filePath: typeof result.render_symbol_path === "string" ? result.render_symbol_path : undefined },
    { label: "封装渲染图", filePath: typeof result.render_footprint_path === "string" ? result.render_footprint_path : undefined },
  ]);
}

export const edaLibManifestParams = Type.Object({});

export async function executeEdaLibManifest(
  rt: EdaToolRuntime,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const qs = new URLSearchParams({ cwd: ctx.cwd });
  const result = (await rt.getJson(`/api/eda/lib/manifest?${qs.toString()}`, 10000, signal)) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaLibBuildDeviceParams = Type.Object({
  device_name: Type.String({ description: "工程库器件名称（唯一、清晰，如 'TPS61023DRLR' 或 'OLED_096_I2C_4P'）" }),
  mpn: Type.Optional(Type.String({ description: "原厂型号 MPN" })),
  manufacturer: Type.Optional(Type.String({ description: "厂商名称" })),
  description: Type.Optional(Type.String({ description: "器件功能与封装简述" })),
  designator_prefix: Type.Optional(Type.String({ description: "位号前缀，如 'U'、'J'、'M'、'U'（默认 'U'）" })),
  task_id: Type.Optional(Type.String({ description: "关联任务 ID（如 T2-sensor），记入 manifest 溯源" })),
  ref: Type.Optional(Type.String({ description: "关联原理图位号（如 U3 / M1），记入 manifest 溯源" })),
  overwrite: Type.Optional(Type.Boolean({ description: "工程库已有同名器件时是否覆盖重建，默认 false（幂等复用）" })),
  also_copy_to_personal: Type.Optional(Type.Boolean({ description: "是否同步备份一份到个人库，默认 false（默认仅落工程库）" })),
  evidence: Type.Object({
    category: Type.Union([
      Type.Literal("ic"),
      Type.Literal("module"),
      Type.Literal("connector"),
      Type.Literal("other"),
    ]),
    datasheet_path: Type.Optional(Type.String({ description: "A类必填：.eda-agent/datasheets/... 原厂 PDF 路径" })),
    pinout_page: Type.Optional(Type.Number({ description: "A类必填：Datasheet 引脚定义表页码（>=1）" })),
    land_pattern_page: Type.Optional(Type.Number({ description: "Tier 2/3 必填：Datasheet 推荐焊盘/尺寸图页码（>=1）" })),
    source_note: Type.Optional(Type.String({ description: "B类模块/用户确认必填：规格来源摘要（搜索引擎/Wiki/用户确认尺寸说明）" })),
    human_confirmed: Type.Optional(Type.Boolean({ description: "用户是否已通过 ask_user 显式确认参数/渲染图，默认 false" })),
  }),
  symbol: Type.Object({
    name: Type.Optional(Type.String({ description: "符号名，默认 <device_name>_SYM" })),
    body_label: Type.Optional(Type.String({ description: "符号本体中心标签，默认器件名" })),
    pin_length: Type.Optional(Type.Number({ description: "引脚长度（10mil 单位，默认 20=200mil）" })),
    pin_spacing: Type.Optional(Type.Number({ description: "引脚间距（10mil 单位，默认 10=100mil）" })),
    pins: Type.Array(
      Type.Object({
        number: Type.String({ description: "引脚号（必须与封装焊盘编号 1:1 一致，如 '1'、'2'、'EP'）" }),
        name: Type.String({ description: "引脚功能名，如 'VIN'、'GND'、'SDA'、'SCL'" }),
        side: Type.Optional(
          Type.Union([
            Type.Literal("left"),
            Type.Literal("right"),
            Type.Literal("top"),
            Type.Literal("bottom"),
          ]),
        ),
        electrical_type: Type.Optional(
          Type.String({ description: "电气类型：IN / OUT / BI / Passive / Power / Ground / Open Collector / Undefined" }),
        ),
        shape: Type.Optional(Type.String({ description: "引脚形状：None / Inverted / Clock / Inverted Clock" })),
        group: Type.Optional(Type.String({ description: "同侧功能分组标签（相邻不同 group 自动留白一格），如 'i2c'、'ctrl'" })),
        nc: Type.Optional(Type.Boolean({ description: "是否为无电气连接 NC 脚" })),
      }),
    ),
  }),
  footprint: Type.Object({
    mode: Type.Union([Type.Literal("reuse"), Type.Literal("wizard"), Type.Literal("custom")]),
    footprint_uuid: Type.Optional(Type.String({ description: "Tier 1 (reuse) 必填：复用的封装 UUID" })),
    footprint_library_uuid: Type.Optional(Type.String({ description: "Tier 1 (reuse) 可选：复用封装所属库 UUID（默认系统库）" })),
    name: Type.Optional(Type.String({ description: "Tier 2/3 可选：封装名，默认 <device_name>_FP" })),
    wizard_params: Type.Optional(
      Type.Record(Type.String(), Type.Any(), {
        description:
          "Tier 2 (wizard) 必填：原生 17 类 IPC 向导参数（type 为 QFN/QFP/DFN-4/SOIC_SOP/SOT23/SOT223/SOD/BGA/Chip/ChipArray/TO-DPAK/DIP/Axial/Radial/E-Cap/Header-V/Header-H；全部长度字段单位为毫米 mm）",
      }),
    ),
    custom: Type.Optional(
      Type.Object({
        pads: Type.Optional(
          Type.Array(
            Type.Object({
              number: Type.String(),
              type: Type.Union([Type.Literal("smd"), Type.Literal("pth"), Type.Literal("npth")]),
              shape: Type.Optional(Type.Union([Type.Literal("rect"), Type.Literal("round"), Type.Literal("oval")])),
              x_mm: Type.Number(),
              y_mm: Type.Number(),
              width_mm: Type.Number(),
              height_mm: Type.Number(),
              rotation: Type.Optional(Type.Number()),
              corner_radius_mm: Type.Optional(Type.Number()),
              hole_diameter_mm: Type.Optional(Type.Number()),
              slot_length_mm: Type.Optional(Type.Number()),
              slot_width_mm: Type.Optional(Type.Number()),
              layer: Type.Optional(Type.Union([Type.Literal("top"), Type.Literal("bottom"), Type.Literal("multi")])),
            }),
          ),
        ),
        header_array: Type.Optional(
          Type.Object({
            count: Type.Number({ description: "排针总脚数，如 4" }),
            rows: Type.Optional(Type.Number({ description: "排数（1 或 2，默认 1）" })),
            pitch_mm: Type.Number({ description: "排针间距（mm），如 2.54 / 2.0 / 1.27" }),
            row_spacing_mm: Type.Optional(Type.Number({ description: "双排行距（mm），默认等于 pitch_mm" })),
            pad_diameter_mm: Type.Optional(Type.Number({ description: "焊盘外径（mm）" })),
            drill_mm: Type.Optional(Type.Number({ description: "钻孔直径（mm）" })),
            start_x_mm: Type.Optional(Type.Number({ description: "1脚起点 X（mm，省略则自动居中）" })),
            start_y_mm: Type.Optional(Type.Number({ description: "1脚起点 Y（mm，省略则自动居中）" })),
            direction: Type.Optional(Type.Union([Type.Literal("x"), Type.Literal("y")])),
            pad1_square: Type.Optional(Type.Boolean({ description: "1脚是否方形焊盘，默认 true" })),
            pin_numbers: Type.Optional(Type.Array(Type.String())),
            numbering: Type.Optional(Type.Union([Type.Literal("zig_zag"), Type.Literal("dip"), Type.Literal("sequential")])),
          }),
        ),
        mounting_holes: Type.Optional(
          Type.Array(
            Type.Object({
              x_mm: Type.Number(),
              y_mm: Type.Number(),
              drill_mm: Type.Number(),
              pad_diameter_mm: Type.Optional(Type.Number()),
              plated: Type.Optional(Type.Boolean()),
              number: Type.Optional(Type.String()),
            }),
          ),
        ),
        silkscreen_outline: Type.Optional(
          Type.Object({
            width_mm: Type.Number(),
            height_mm: Type.Number(),
            center_x_mm: Type.Optional(Type.Number()),
            center_y_mm: Type.Optional(Type.Number()),
            line_width_mm: Type.Optional(Type.Number()),
          }),
        ),
        pin1_marker: Type.Optional(
          Type.Object({
            x_mm: Type.Number(),
            y_mm: Type.Number(),
            radius_mm: Type.Optional(Type.Number()),
          }),
        ),
        silkscreen_label: Type.Optional(Type.String()),
        allow_offcenter_origin: Type.Optional(Type.Boolean()),
      }),
    ),
    allow_extra_thermal_pads: Type.Optional(Type.Boolean()),
    pin_pad_aliases: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
    min_clearance_mm: Type.Optional(Type.Number()),
    allow_offcenter_origin: Type.Optional(Type.Boolean()),
  }),
});

export async function executeEdaLibBuildDevice(
  rt: EdaToolRuntime,
  params: Static<typeof edaLibBuildDeviceParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/lib/build-device",
    {
      ...params,
      cwd: ctx.cwd,
    },
    60000,
    signal,
  )) as Record<string, unknown>;
  if (!result || result.ok === false) {
    return asTextResult(result ?? { ok: false, error: "构建工程库器件失败" }, true);
  }
  return attachLocalPngs(result, [
    { label: "符号渲染图", filePath: typeof result.render_symbol_path === "string" ? result.render_symbol_path : undefined },
    { label: "封装渲染图", filePath: typeof result.render_footprint_path === "string" ? result.render_footprint_path : undefined },
  ]);
}

export const edaLibCompleteModuleParams = Type.Object({
  task_id: Type.String({ description: "目标模块任务 ID，如 T2-sensor" }),
  built_devices: Type.Array(
    Type.Object({
      ref: Type.String({ description: "circuit.yaml 中的位号，如 U3 / M1" }),
      device_uuid: Type.String({ description: "eda_lib_build_device 返回的 device_uuid" }),
      library_uuid: Type.String({ description: "eda_lib_build_device 返回的 library_uuid（工程库 UUID）" }),
      symbol_uuid: Type.Optional(Type.String()),
      footprint_uuid: Type.Optional(Type.String()),
      tier: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)])),
      render_symbol_path: Type.Optional(Type.String()),
      render_footprint_path: Type.Optional(Type.String()),
      human_confirmed: Type.Optional(Type.Boolean()),
      note: Type.Optional(Type.String()),
    }),
  ),
  summary: Type.Optional(Type.String({ description: "向 S1 编排主脑汇报的建库完成摘要" })),
});

export async function executeEdaLibCompleteModule(
  rt: EdaToolRuntime,
  params: Static<typeof edaLibCompleteModuleParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/eda/lib/complete-module",
    {
      cwd: ctx.cwd,
      task_id: params.task_id,
      built_devices: params.built_devices,
      summary: params.summary,
    },
    25000,
    signal,
  )) as {
    ok?: boolean;
    all_ready?: boolean;
    patched_refs?: string[];
    remaining_needs_build?: string[];
    circuit_yaml_path?: string;
    parent_callback_scheduled?: boolean;
    [k: string]: unknown;
  };

  if (
    result?.ok === true &&
    result?.all_ready === true &&
    rt.env.agentRole === "library" &&
    rt.env.currentSessionId
  ) {
    try {
      const patchedText = Array.isArray(result.patched_refs) ? result.patched_refs.join(", ") : "";
      const cb = (await rt.postPinionJson(
        "/api/eda/subsession",
        {
          action: "notify_parent",
          session_id: rt.env.currentSessionId,
          cwd: ctx.cwd,
          task_id: params.task_id,
          role: rt.env.agentRole,
          summary:
            params.summary?.trim() ||
            `S2.5 建库已完成并回填 ${patchedText || "自定义器件"} 至 circuit.yaml（已全量就绪，可派发 S3 脚本施工）`,
          circuit_yaml_path: result.circuit_yaml_path,
        },
        5000,
        signal,
      )) as { ok?: boolean; notified?: boolean };
      if (cb?.notified) {
        result.parent_callback_scheduled = true;
      }
    } catch {
      // Non-fatal: circuit.yaml is already patched on disk
    }
  }
  return asTextResult(result, result?.ok === false);
}
