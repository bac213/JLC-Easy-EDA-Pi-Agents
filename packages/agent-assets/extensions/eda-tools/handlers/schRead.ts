import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import {
  slimComponentPinsResult,
  slimDrcCheckResult,
  slimNetlistQueryResult,
  slimSchematicSummaryResult,
} from "../schSlim";
import { type EdaToolRuntime, asTextResult, resolveCanonicalStage } from "./runtime";

export const edaAgentWhoamiParams = Type.Object({});

export async function executeEdaAgentWhoami(
  rt: EdaToolRuntime,
  signal: AbortSignal | undefined,
) {
  const canonicalStage = resolveCanonicalStage(rt.env.agentRole);
  const localCard = {
    role: rt.env.agentRole,
    canonicalStage,
    sessionId: rt.env.currentSessionId || null,
    boundTargetPage: rt.env.boundTargetPage || null,
    boundModuleId: rt.env.boundModuleId || null,
    boundDispatchEpoch: rt.env.boundDispatchEpoch ?? null,
  };
  const raw = (await rt.getJson("/api/agent/whoami", 10000, signal)) as Record<string, unknown> | null;
  if (raw && raw.ok === true && typeof raw.role === "string") {
    const card = {
      ok: true,
      verified: Boolean(raw.verified ?? true),
      authMode: typeof raw.authMode === "string" ? raw.authMode : rt.env.identityToken ? "token" : "header",
      role: raw.role,
      canonicalStage: typeof raw.canonicalStage === "string" ? raw.canonicalStage : canonicalStage,
      sessionId: (raw.sessionId as string | null | undefined) ?? localCard.sessionId,
      boundTargetPage:
        (raw.boundTargetPage as string | null | undefined) ??
        (raw.targetPage as string | null | undefined) ??
        localCard.boundTargetPage,
      boundModuleId:
        (raw.boundModuleId as string | null | undefined) ??
        (raw.moduleId as string | null | undefined) ??
        localCard.boundModuleId,
      boundDispatchEpoch:
        (raw.boundDispatchEpoch as number | null | undefined) ??
        (raw.dispatchEpoch as number | null | undefined) ??
        localCard.boundDispatchEpoch,
      runtimeHealth: raw.runtimeHealth ?? null,
      optionalTools: rt.readToolsEnabledState(),
      ...(Array.isArray(raw.allowedCapabilities) ? { allowedCapabilities: raw.allowedCapabilities } : {}),
      ...(Array.isArray(raw.forbiddenCapabilities) ? { forbiddenCapabilities: raw.forbiddenCapabilities } : {}),
      ...(Array.isArray(raw.allowedTools) ? { allowedTools: raw.allowedTools } : {}),
      ...(Array.isArray(raw.forbiddenActions) ? { forbiddenActions: raw.forbiddenActions } : {}),
    };
    return asTextResult(card, false);
  }

  if (raw && raw.ok === false && typeof raw.status === "number" && (raw.status === 401 || raw.status === 403)) {
    return asTextResult(
      {
        ok: false,
        verified: false,
        status: raw.status,
        ...(typeof raw.code === "string" ? { code: raw.code } : {}),
        ...(typeof raw.error === "string" ? { error: raw.error } : {}),
        ...localCard,
      },
      true,
    );
  }

  // Graceful fallback when daemon lacks /api/agent/whoami or is unreachable
  let runtimeHealth: Record<string, unknown> = { daemonReachable: false };
  if (raw && typeof raw.status === "number" && raw.status === 404) {
    const [rustStatus, neuralStatus] = await Promise.all([
      rt.getJson("/api/eda/pcb/rust-core/status", 2500, signal),
      rt.getJson("/api/eda/neural/status", 2500, signal),
    ]);
    runtimeHealth = {
      daemonReachable: true,
      whoamiEndpointAvailable: false,
      rustCore: rustStatus && typeof rustStatus === "object" ? rustStatus : null,
      neuralModels: neuralStatus && typeof neuralStatus === "object" ? neuralStatus : null,
    };
  } else if (raw && typeof raw.error === "string") {
    runtimeHealth = { daemonReachable: false, error: raw.error };
  }

  return asTextResult(
    {
      ok: true,
      verified: false,
      authMode: "local_fallback",
      ...localCard,
      runtimeHealth,
    },
    false,
  );
}

export const edaProjectOverviewParams = Type.Object({});

export async function executeEdaProjectOverview(
  rt: EdaToolRuntime,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson("/api/eda/inspect/overview", {}, 90000, signal)) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaSchematicSummaryParams = Type.Object({
  target_page: Type.Optional(
    Type.String({
      description: "可选目标原理图页名或 UUID；传入时自动切换到该页再读取，避免读错当前活跃页",
    }),
  ),
  filter: Type.Optional(
    Type.String({
      description: "可选过滤关键词（按位号/型号/值/C编号/封装/端口名模糊匹配，如 'U'、'MS5351'、'CLK'）",
    }),
  ),
  include_coords: Type.Optional(
    Type.Boolean({
      description:
        "是否返回器件、旗标(netflag)、端口(netport)及文字注释(texts)的 primitiveId 与 (x, y, rotation) 坐标（用于定位或 eda_sch_edit 精准删改），默认 false",
    }),
  ),
  include_wires: Type.Optional(
    Type.Boolean({
      description:
        "是否同时返回当前页导线的精简清单（primitiveId、net 网络标签、line 坐标数组），便于直接传给 eda_sch_edit(modify/delete)。传 region 或 near_pin 时默认自动为 true；传 filter（如电源网名）时会自动顺着匹配旗标/端口连通追踪无名电源干线",
    }),
  ),
  region: Type.Optional(
    Type.Object(
      {
        minX: Type.Number({ description: "区域左边界 X" }),
        minY: Type.Number({ description: "区域下边界 Y" }),
        maxX: Type.Number({ description: "区域右边界 X" }),
        maxY: Type.Number({ description: "区域上边界 Y" }),
      },
      {
        description:
          "可选空间过滤矩形区域（自动开启 include_coords 与 include_wires）：仅返回与该矩形相交/落入其中的导线、旗标、端口与器件，适合在大型 SoC 页精准定位某局部导线的 primitiveId（无视 wire.net 为空、零截断）",
      },
    ),
  ),
  near_pin: Type.Optional(
    Type.String({
      description:
        "可选引脚邻域定位（自动开启 include_coords 与 include_wires）：如 'U1.AC10' 或 'U1.AC10,U1.AC24'，自动解析引脚绝对坐标并以 near_radius 框出局部导线、旗标与端口（支持多子符号大型 IC）",
    }),
  ),
  near_radius: Type.Optional(
    Type.Number({
      description: "配合 near_pin 使用的搜索半径（单位 10mil），默认 80，范围 10~500",
      minimum: 10,
      maximum: 500,
    }),
  ),
  limit: Type.Optional(
    Type.Number({ description: "最多返回器件数，默认 120，上限 300", minimum: 10, maximum: 300 }),
  ),
});

export async function executeEdaSchematicSummary(
  rt: EdaToolRuntime,
  params: Static<typeof edaSchematicSummaryParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const bound = rt.resolveBoundPage(params.target_page, false);
  const hasSpatialFilter = Boolean(params.region || (params.near_pin && params.near_pin.trim()));
  const result = (await rt.postJson(
    "/api/eda/inspect/schematic",
    {
      target_page: bound.ok ? bound.page : params.target_page,
      filter: params.filter,
      include_coords: params.include_coords,
      include_wires: params.include_wires,
      region: params.region,
      near_pin: params.near_pin,
      near_radius: params.near_radius,
      limit: params.limit,
    },
    90000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const targetState = rt.selectSchState(reqEpoch, reqSessionId, ctx);
  const slim = slimSchematicSummaryResult(result, targetState, {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
    filter: params.filter,
    hasSpatialFilter,
    includeCoords: params.include_coords || hasSpatialFilter,
    includeWires: hasSpatialFilter ? params.include_wires !== false : params.include_wires,
    limit: params.limit ?? 120,
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaNetlistQueryParams = Type.Object({
  designators: Type.Optional(
    Type.Array(Type.String(), {
      description: "按位号精确查询器件所在页、BOM 与紧凑引脚连接，例如 ['U16', 'U14']",
    }),
  ),
  nets: Type.Optional(
    Type.Array(Type.String(), {
      description: "按网络名（精确或子串）查询按页分组的引脚及多网络间跨接关系，例如 ['D3V3', 'CORE_3V3', 'CORE_1V8']",
    }),
  ),
  search: Type.Optional(
    Type.String({
      description: "按型号/立创编号/描述/封装在当前原理图全部页中检索器件及引脚连接，例如 'ADC' 或 'DNP'",
    }),
  ),
  detail: Type.Optional(
    Type.Union([Type.Literal("compact"), Type.Literal("full")], {
      description: "输出详略度：'compact'（默认，按页分组并折叠常规阻容，直观省 token）或 'full'（逐脚展开全部阻容）",
    }),
  ),
  include_neighbors: Type.Optional(
    Type.Boolean({ description: "查器件引脚时是否附带同网络对端摘要，默认 true" }),
  ),
  include_auto_nets: Type.Optional(
    Type.Boolean({ description: "总览模式是否包含 $1Nxxx 自动网络名，默认 false" }),
  ),
  limit: Type.Optional(
    Type.Number({ description: "最多返回条数，默认 40，上限 120", minimum: 5, maximum: 120 }),
  ),
  refresh: Type.Optional(
    Type.Boolean({ description: "是否强制跳过 5 秒缓存重新向 EDA 拉取网表，默认 false" }),
  ),
});

export async function executeEdaNetlistQuery(
  rt: EdaToolRuntime,
  params: Static<typeof edaNetlistQueryParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const result = (await rt.postJson(
    "/api/eda/inspect/netlist",
    {
      designators: params.designators,
      nets: params.nets,
      search: params.search,
      detail: params.detail,
      include_neighbors: params.include_neighbors,
      include_auto_nets: params.include_auto_nets,
      limit: params.limit,
      refresh: params.refresh,
    },
    90000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const targeted = Boolean(
    (Array.isArray(params.designators) && params.designators.length > 0) ||
      (Array.isArray(params.nets) && params.nets.length > 0) ||
      (typeof params.search === "string" && params.search.trim().length > 0),
  );
  const targetState = rt.selectSchState(reqEpoch, reqSessionId, ctx);
  const slim = slimNetlistQueryResult(result, targetState, {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
    targeted,
    detail: params.detail,
    includeAutoNets: params.include_auto_nets,
    limit: params.limit ?? 40,
    refresh: params.refresh,
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaComponentPinsParams = Type.Object({
  target_page: Type.Optional(
    Type.String({
      description: "可选目标原理图页名或 UUID（脚本子会话若已绑定专属图页则默认自动锁定该页）",
    }),
  ),
  designators: Type.Optional(
    Type.Array(Type.String(), {
      description: "当前页器件位号列表，例如 ['U3', 'C12']",
    }),
  ),
  primitive_ids: Type.Optional(
    Type.Array(Type.String(), {
      description: "可选：按 primitiveId 列表查询（适合无位号或刚放置的器件）",
    }),
  ),
});

export async function executeEdaComponentPins(
  rt: EdaToolRuntime,
  params: Static<typeof edaComponentPinsParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(params.target_page, false);
  const result = (await rt.postJson(
    "/api/eda/inspect/pins",
    {
      target_page: bound.ok ? bound.page : params.target_page,
      designators: params.designators,
      primitive_ids: params.primitive_ids,
    },
    90000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const slim = slimComponentPinsResult(result, {
    cwd: ctx.cwd,
    sessionId: rt.resolveLiveSessionId(ctx),
  });
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
  };
}

export const edaDrcCheckParams = Type.Object({
  strict: Type.Optional(
    Type.Boolean({ description: "是否启用严格模式（警告也视为不通过），默认 false" }),
  ),
  target_page: Type.Optional(
    Type.String({
      description: "可选：重点核对的原理图页名或 UUID（script 子会话省略时默认自动聚焦当前绑定图页）",
    }),
  ),
  refresh: Type.Optional(
    Type.Boolean({
      description: "是否在执行 DRC 前先清空服务端网表缓存并按最新实时网表校验疑似过期 $1Nxx 自动网名，默认 false",
    }),
  ),
});

export async function executeEdaDrcCheck(
  rt: EdaToolRuntime,
  params: Static<typeof edaDrcCheckParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(params.target_page, false, ctx.cwd);
  const effectiveTargetPage = bound.ok ? bound.page : params.target_page;
  const result = (await rt.postJson(
    "/api/eda/inspect/drc",
    {
      strict: params.strict === true,
      ...(params.refresh === true ? { refresh: true } : {}),
      ...(effectiveTargetPage ? { target_page: effectiveTargetPage } : {}),
    },
    90000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (!result || result.ok === false) {
    return asTextResult(result, true);
  }
  const slim = slimDrcCheckResult(result, {
    cwd: ctx.cwd,
    sessionId: rt.resolveLiveSessionId(ctx),
  });
  const isDrcErr =
    slim.ok === false ||
    slim.drc_invalid_response === true ||
    slim.drc_execution_failed === true;
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: result,
    ...(isDrcErr ? { isError: true } : {}),
  };
}

export const edaRenderSchematicParams = Type.Object({
  page: Type.Optional(
    Type.String({
      description: "要渲染的原理图页名称（如 'QSD_LO'、'Core1106'、'Schematic1/BPF'）或页 UUID；传 ref 时可省略，自动跨页定位",
    }),
  ),
  ref: Type.Optional(
    Type.String({
      description:
        "可选主器件位号（如 'CODER'、'U1'）。传入后自动在原理图中定位该器件并裁剪其周围局部高清区域，无需切离当前 PCB 标签页",
    }),
  ),
  refs: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "可选整组器件位号列表（如 ['U13','DS1','R11','R12','R13','R14','R15','R16','R17','C21']）：自动计算该组全部器件及引脚的精确包围盒并加上 margin 局部裁剪渲染，免手算 region 坐标",
    }),
  ),
  neighbor_refs: Type.Optional(
    Type.Array(Type.String(), {
      description: "可选同模块周边外围件位号列表（如 ['R30','C85','C83','C84']），自动并入局部裁剪框内以便看清整条支路",
    }),
  ),
  margin: Type.Optional(
    Type.Number({
      description: "围绕 ref 裁剪的外扩原理图坐标边距（默认 380，范围 120~1200）",
      minimum: 120,
      maximum: 1200,
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("full"), Type.Literal("viewport")], {
      description: "'full'（默认，导出整页清晰原理图 PNG）或 'viewport'（快速截取当前编辑器视口画面）",
    }),
  ),
  width: Type.Optional(
    Type.Number({
      description: "整页或局部区域导出时的图片像素宽度，默认 1800，范围 800~3200",
      minimum: 800,
      maximum: 3200,
    }),
  ),
  region: Type.Optional(
    Type.Object(
      {
        minX: Type.Number({ description: "局部放大区域最小 X 坐标" }),
        minY: Type.Number({ description: "局部放大区域最小 Y 坐标" }),
        maxX: Type.Number({ description: "局部放大区域最大 X 坐标" }),
        maxY: Type.Number({ description: "局部放大区域最大 Y 坐标" }),
      },
      {
        description:
          "可选局部高清放大区域（基于 EasyEDA Pro CLI SCH_Document.renderRegion，跨页免切标签页直出局部高清图，特别适合审计员放大细看密集区/文字叠压/连线细节）",
      },
    ),
  ),
  grid: Type.Optional(
    Type.Boolean({
      description: "是否在渲染图上叠加 10mil 坐标网格与 X/Y 刻度标尺（默认 true，方便精确读坐标与间距；传 false 输出纯白无网格图）",
    }),
  ),
  restore_tab: Type.Optional(
    Type.Boolean({
      description: "渲染非当前页后是否自动切回用户原本打开的标签页，默认 true",
    }),
  ),
});

export async function executeEdaRenderSchematic(
  rt: EdaToolRuntime,
  params: Static<typeof edaRenderSchematicParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(params.page, false);
  const result = (await rt.postJson(
    "/api/eda/inspect/render",
    {
      page: bound.ok ? bound.page : params.page,
      ref: params.ref,
      refs: params.refs,
      neighbor_refs: params.neighbor_refs,
      margin: params.margin,
      mode: params.mode,
      width: params.width,
      region: params.region,
      grid: params.grid,
      restore_tab: params.restore_tab,
      cwd: ctx.cwd,
    },
    120000,
    signal,
  )) as {
    ok?: boolean;
    base64?: string;
    mimeType?: string;
    page?: string;
    schematic?: string;
    page_uuid?: string;
    mode?: string;
    width?: number;
    size_kb?: number;
    local_path?: string;
    error?: string;
  };

  if (!result || result.ok === false || !result.base64) {
    return asTextResult(result ?? { ok: false, error: "渲染原理图失败" }, true);
  }

  const { base64, ...meta } = result;
  const mimeType = result.mimeType || "image/png";
  return {
    content: [
      {
        type: "text" as const,
        text: compactJson(meta),
      },
      {
        type: "image" as const,
        data: base64,
        mimeType,
      },
    ],
    details: meta,
  };
}

export const edaQueryParams = Type.Object({
  method: Type.String({
    description: "合法 EDA API 方法路径（不含前缀 eda.），例如 sch_Drc.check 或 lib_Device.getByLcscIds",
  }),
  args: Type.Optional(
    Type.Array(Type.Any(), {
      description: "传给该 EDA API 方法的参数数组，默认为空数组 []",
    }),
  ),
});

export async function executeEdaQuery(
  rt: EdaToolRuntime,
  params: Static<typeof edaQueryParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/eda/rpc",
    {
      mode: "query",
      role: rt.env.agentRole,
      method: params.method,
      args: params.args ?? [],
    },
    90000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
