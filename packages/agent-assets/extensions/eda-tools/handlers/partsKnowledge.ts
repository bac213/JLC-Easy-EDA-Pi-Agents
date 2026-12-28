import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  type EdaToolEnv,
  type EdaToolRuntime,
  LESSON_VERIFIER_ROLES,
  asTextResult,
  normalizeLessonStageAlias,
  stringEnum,
} from "./runtime";

export const searchPartsParams = Type.Object({
  query: Type.Optional(
    Type.String({
      description: "搜索关键词或单个 C 编号，例如 'RT9013-33'、'3.3V LDO'、'100nF 0402' 或 'C47773'",
    }),
  ),
  lcsc_ids: Type.Optional(
    Type.Array(Type.String(), {
      description: "批量核验模式：一次传入最多 20 个立创 C 编号（如 ['C47773','C1525']），无需逐个查询",
    }),
  ),
  package: Type.Optional(
    Type.String({
      description: "按封装过滤（子串匹配），例如 '0402'、'0603'、'SOT-23-5'",
    }),
  ),
  basic_only: Type.Optional(
    Type.Boolean({
      description: "仅保留嘉立创基础库/优选库器件（阻容首选，省 SMT 换料费）",
    }),
  ),
  in_stock_only: Type.Optional(
    Type.Boolean({
      description: "仅保留当前有现货的器件（搜索模式下生效）",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: "搜索模式返回候选数量，默认 6，最多 12",
      minimum: 1,
      maximum: 12,
    }),
  ),
  inspect_eda_lib: Type.Optional(
    Type.Boolean({
      description: "是否尝试深入读取 EDA 器件库符号引脚元数据（查单颗 C 编号时默认自动开启）",
    }),
  ),
  include_radar: Type.Optional(
    Type.Boolean({
      description:
        "是否在搜索模式附带 5–8 条分槽选型雷达（同系列兄弟 + 跨厂同类 + 语义近邻，含相对锚点差异，默认 true）",
    }),
  ),
  radar_limit: Type.Optional(
    Type.Number({
      description: "选型雷达条数，范围 1~30，默认 6（需要大视野比选时可传 20~30）",
      minimum: 1,
      maximum: 30,
    }),
  ),
});

export async function executeSearchParts(
  rt: EdaToolRuntime,
  params: Static<typeof searchPartsParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/parts/search",
    {
      query: params.query,
      lcsc_ids: params.lcsc_ids,
      package: params.package,
      basic_only: params.basic_only,
      in_stock_only: params.in_stock_only,
      limit: params.limit ?? 6,
      inspect_eda_lib: params.inspect_eda_lib,
      include_radar: params.include_radar,
      radar_limit: params.radar_limit,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const queryPartsCatalogParams = Type.Object({
  catalog: Type.Optional(
    Type.String({
      description:
        "品类编码前缀（如 '011501'、'013209'、'010201'）或别名（ldo / mlcc / resistor / inductor / tvs / mosfet / switch / mcu / usb）",
    }),
  ),
  scope: Type.Optional(
    stringEnum(
      ["all", "private", "pinned", "verified", "candidate", "blacklisted"],
      "按公私作用域筛选：默认 'all'；'private' 仅查已收藏/常用料，'pinned'/'verified' 仅查置顶/已验证料。只能取下列字面量之一（区分大小写、不得带空格或其他字符）：all / private / pinned / verified / candidate / blacklisted",
    ),
  ),
  exclude_blacklisted: Type.Optional(
    Type.Boolean({ description: "是否自动排除已拉黑物料（默认 true）" }),
  ),
  series_id: Type.Optional(
    Type.String({ description: "按指定 series_id（如 '011501|1117'）展开同族全部电压/封装/厂家变体" }),
  ),
  dedupe_series: Type.Optional(
    Type.Boolean({ description: "有源器件是否按系列折叠每族只出 1 颗代表（默认 true；展开同族时可设 false）" }),
  ),
  query: Type.Optional(
    Type.String({
      description: "可选型号/品牌/关键词补充过滤（单品类/语义查询自动融合向量近邻）",
    }),
  ),
  package: Type.Optional(
    Type.String({
      description: "按封装过滤，如 '0402'、'SOT-23-5'、'SOP-8'",
    }),
  ),
  basic_only: Type.Optional(
    Type.Boolean({
      description: "仅限嘉立创基础库/优选库",
    }),
  ),
  in_stock_only: Type.Optional(
    Type.Boolean({
      description: "仅限有库存快照的器件",
    }),
  ),
  filters: Type.Optional(
    Type.Array(
      Type.Object({
        param: Type.String({
          description:
            "参数语义键（如 vout / vin / iout / dropout / iq / noise / psrr / capacitance / resistance / voltage_rating / temp_coeff / io_ratio / polarity / vrwm / rdson / series）或 param_code",
        }),
        op: stringEnum(
          ["=", "!=", "<", "<=", ">", ">=", "contains", "covers"],
          "比较运算符，只能取下列 8 个字面量之一（区分大小写、不得带空格或其他字符）：= / != / < / <= / > / >= / contains / covers",
        ),
        value: Type.Union([Type.String(), Type.Number()], {
          description: "带单位的值（自动归一 SI 单位），如 '200mV'、'100uA'、'20uVrms'、'100nF'、'8/2'、'X7R'",
        }),
      }),
      { description: "结构化数值/枚举过滤条件列表" },
    ),
  ),
  sort_by: Type.Optional(
    Type.String({
      description: "排序字段，如 'psrr'、'dropout'、'noise'、'iq'、'stock'、'price'",
    }),
  ),
  sort_dir: Type.Optional(stringEnum(["asc", "desc"], "排序方向，只能取 asc（升序）或 desc（降序）")),
  anchor_lcsc_id: Type.Optional(
    Type.String({
      description: "指定某颗锚点 C 编号直接拉取其 5–8 条选型雷达",
    }),
  ),
  include_radar: Type.Optional(Type.Boolean({ description: "是否附带 5–8 条选型雷达，默认 true" })),
  radar_limit: Type.Optional(
    Type.Number({ description: "选型雷达条数，范围 1~30，默认 6", minimum: 1, maximum: 30 }),
  ),
  limit: Type.Optional(Type.Number({ description: "返回条数，默认 10，最多 30", minimum: 1, maximum: 30 })),
});

export async function executeQueryPartsCatalog(
  rt: EdaToolRuntime,
  params: Static<typeof queryPartsCatalogParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/parts/query",
    {
      catalog: params.catalog,
      scope: params.scope,
      exclude_blacklisted: params.exclude_blacklisted ?? true,
      series_id: params.series_id,
      dedupe_series: params.dedupe_series,
      query: params.query,
      package: params.package,
      basic_only: params.basic_only,
      in_stock_only: params.in_stock_only,
      filters: params.filters,
      sort_by: params.sort_by,
      sort_dir: params.sort_dir,
      anchor_lcsc_id: params.anchor_lcsc_id,
      include_radar: params.include_radar,
      radar_limit: params.radar_limit,
      limit: params.limit ?? 10,
    },
    20000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const searchSubcircuitsParams = Type.Object({
  query: Type.String({ description: "电路场景描述，如 '5V转3.3V 低噪LDO'、'USB-C 5V输入ESD保护'" }),
  domain: Type.Optional(
    Type.Union([
      Type.Literal("power"),
      Type.Literal("interface"),
      Type.Literal("mcu_min"),
      Type.Literal("analog"),
      Type.Literal("driver"),
      Type.Literal("sensor"),
      Type.Literal("rf"),
      Type.Literal("digital"),
      Type.Literal("other"),
    ]),
  ),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 10 })),
});

export async function executeSearchSubcircuits(
  rt: EdaToolRuntime,
  params: Static<typeof searchSubcircuitsParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/knowledge/modules/search",
    { query: params.query, domain: params.domain, limit: params.limit ?? 5 },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const searchDesignSchemesParams = Type.Object({
  query: Type.String({ description: "系统或子系统方案检索词，如 'ESP32-S3 电池供电 USB-C'、'HF SDR 带通滤波'" }),
  domain: Type.Optional(
    Type.Union([
      Type.Literal("power"),
      Type.Literal("interface"),
      Type.Literal("mcu_min"),
      Type.Literal("analog"),
      Type.Literal("rf"),
      Type.Literal("sensor"),
      Type.Literal("driver"),
      Type.Literal("other"),
    ]),
  ),
  l2Category: Type.Optional(
    Type.String({ description: "可选二级分类过滤（如 'Buck'、'LDO'、'USB-C'、'RF_Filter'）" }),
  ),
  limit: Type.Optional(Type.Number({ description: "返回条数，默认 5，最多 12", minimum: 1, maximum: 12 })),
  hybrid: Type.Optional(Type.Boolean({ description: "是否启用混合检索（FTS+向量+精排），默认 true" })),
  compact_context: Type.Optional(Type.Boolean({ description: "是否附带压缩上下文摘要，默认 false" })),
});

export async function executeSearchDesignSchemes(
  rt: EdaToolRuntime,
  params: Static<typeof searchDesignSchemesParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/knowledge/schemes/search",
    {
      query: params.query,
      domain: params.domain,
      ...(params.l2Category ? { l2Category: params.l2Category, l2_category: params.l2Category } : {}),
      limit: params.limit ?? 5,
      ...(params.hybrid !== undefined ? { hybrid: params.hybrid } : {}),
      ...(params.compact_context !== undefined ? { compact_context: params.compact_context } : {}),
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const instantiateSubcircuitParams = Type.Object({
  module_id: Type.String({ description: "目标模块 module_id（来自 search_subcircuits 或派发注入）" }),
  ref_block_start: Type.Optional(
    Type.Number({ description: "可选：仅在用户明确要求按百位段分通道编号时传入（如 100 / 200）；默认省略采用全局连续顺延" }),
  ),
  existing_refs: Type.Optional(
    Type.Array(Type.String(), { description: "本工程已占用位号列表（服务端也会自动合并扫描 .eda-agent/modules/*/circuit.yaml 中已占用的位号）" }),
  ),
});

export async function executeInstantiateSubcircuit(
  rt: EdaToolRuntime,
  params: Static<typeof instantiateSubcircuitParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/knowledge/modules/instantiate",
    {
      module_id: params.module_id,
      ref_block_start: params.ref_block_start,
      existing_refs: params.existing_refs,
      cwd: ctx.cwd,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const recordDatasheetFactParams = Type.Object({
  lcsc_id: Type.String({ description: "立创 C 编号，如 'C39833138'" }),
  param_name: Type.String({ description: "参数名称，如 '噪声'、'压差'、'EN使能电平'、'引脚暗坑'" }),
  canonical_key: Type.Optional(Type.String({ description: "可选标准键名，如 'noise'、'dropout'、'iq'" })),
  value_text: Type.String({ description: "实测/规格值，如 '8.5uVrms'、'EN脚不可悬空，须10k上拉'" }),
  cond_text: Type.Optional(Type.String({ description: "测试条件，如 '10Hz~100kHz, Iout=100mA'" })),
  caveat: Type.Optional(Type.String({ description: "单料避坑提醒（下次查到此料自动提示）" })),
  page_ref: Type.String({ description: "手册页码出处，如 'p.5 Table 6.5'" }),
  quote: Type.String({ description: "手册原文关键摘录（≤600字）" }),
});

export async function executeRecordDatasheetFact(
  rt: EdaToolRuntime,
  params: Static<typeof recordDatasheetFactParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/parts/datasheet-facts",
    {
      action: "record",
      lcsc_id: params.lcsc_id,
      param_name: params.param_name,
      canonical_key: params.canonical_key,
      value_text: params.value_text,
      cond_text: params.cond_text,
      caveat: params.caveat,
      page_ref: params.page_ref,
      quote: params.quote,
    },
    15000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const searchDesignLessonsParams = Type.Object({
  query: Type.Optional(
    Type.String({
      description: "检索关键词，如 '原理图 布线'、'yaml 契约'、'审图 动刀边界'、'USB-C CC1'；留空则按角色列目录",
    }),
  ),
  lesson_id: Type.Optional(
    Type.String({ description: "已知卡片 ID 时直接精准读取全文，如 'sch-wiring-and-layout-spec'、'yaml-contracts'" }),
  ),
  stage: Type.Optional(
    Type.Union([
      Type.Literal("orchestrator"),
      Type.Literal("selection"),
      Type.Literal("library"),
      Type.Literal("script"),
      Type.Literal("validate"),
      Type.Literal("audit"),
      Type.Literal("pcb"),
      Type.Literal("pcb_handoff"),
      Type.Literal("pcb_floorplan"),
      Type.Literal("pcb_layout"),
      Type.Literal("pcb_review"),
    ]),
  ),
  stages: Type.Optional(
    Type.Array(
      Type.Union([
        Type.Literal("orchestrator"),
        Type.Literal("selection"),
        Type.Literal("library"),
        Type.Literal("script"),
        Type.Literal("validate"),
        Type.Literal("audit"),
        Type.Literal("pcb"),
        Type.Literal("pcb_handoff"),
        Type.Literal("pcb_floorplan"),
        Type.Literal("pcb_layout"),
        Type.Literal("pcb_review"),
      ]),
      { description: "可选多阶段联合过滤（OR 语义；pcb_* 子阶段会自动归一化为 pcb）" },
    ),
  ),
  kind: Type.Optional(Type.Union([Type.Literal("guideline"), Type.Literal("pitfall")])),
  limit: Type.Optional(Type.Number({ description: "返回条数上限（默认 5，最大 15）" })),
  include_body: Type.Optional(Type.Boolean({ description: "规范卡是否返回完整正文（默认 true）" })),
});

export async function executeSearchDesignLessons(
  rt: EdaToolRuntime,
  params: Static<typeof searchDesignLessonsParams>,
  signal: AbortSignal | undefined,
) {
  const normalizedStages = Array.isArray(params.stages)
    ? Array.from(
        new Set(
          params.stages
            .map((s) => normalizeLessonStageAlias(s))
            .filter((s): s is string => Boolean(s)),
        ),
      )
    : undefined;
  const normalizedStage = normalizeLessonStageAlias(params.stage);
  const defaultStage =
    !normalizedStage &&
    (!normalizedStages || normalizedStages.length === 0) &&
    !params.lesson_id &&
    !params.query?.trim()
      ? rt.env.agentRole.startsWith("pcb_")
        ? "pcb"
        : ["orchestrator", "selection", "script", "audit"].includes(rt.env.agentRole)
          ? rt.env.agentRole
          : undefined
      : normalizedStage;
  const result = (await rt.postJson(
    "/api/knowledge/lessons/search",
    {
      query: params.query ?? "",
      lesson_id: params.lesson_id,
      stage: defaultStage,
      ...(normalizedStages && normalizedStages.length > 0 ? { stages: normalizedStages } : {}),
      kind: params.kind,
      limit: params.limit ?? 5,
      include_body: params.include_body ?? true,
    },
    15000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export function buildRecordDesignLessonParams(env: EdaToolEnv) {
  return Type.Object({
    lesson_id: Type.Optional(Type.String({ description: "英文短 slug，如 'usbc-cc-esd-voltage' 或 'sch-wiring-and-layout-spec'" })),
    kind: Type.Optional(
      Type.Union([Type.Literal("pitfall"), Type.Literal("guideline")], {
        description: "卡片类型：'pitfall'（跨器件避坑，默认）或 'guideline'（工程规范/布线准则）",
      }),
    ),
    title: Type.String({ description: "一句话经验/规范标题" }),
    stages: Type.Optional(
      Type.Array(
        Type.Union([
          Type.Literal("orchestrator"),
          Type.Literal("selection"),
          Type.Literal("script"),
          Type.Literal("validate"),
          Type.Literal("audit"),
          Type.Literal("pcb"),
        ]),
        { description: "适用阶段，如 ['script', 'audit']、['selection', 'validate', 'audit'] 或 ['pcb']" },
      ),
    ),
    tags: Type.Optional(Type.Array(Type.String(), { description: "检索标签，如 ['原理图', '布线', 'NetPort']" })),
    pinned: Type.Optional(Type.Boolean({ description: "是否豁免 stale 自动衰减（guideline 默认 true）" })),
    scenario: Type.Optional(Type.String({ description: "适用电路或工程场景" })),
    pitfall: Type.Optional(Type.String({ description: "pitfall 类型必填：坑点与物理根因" })),
    remedy: Type.Optional(Type.String({ description: "pitfall 类型必填：正确做法与替代方案" })),
    body: Type.Optional(Type.String({ description: "guideline 类型必填：完整 Markdown 规范正文" })),
    severity: Type.Optional(Type.Union([Type.Literal("caution"), Type.Literal("blocker")])),
    trust_level: Type.Optional(
      LESSON_VERIFIER_ROLES.has(env.agentRole)
        ? Type.Union([Type.Literal("candidate"), Type.Literal("verified"), Type.Literal("board_proven")], {
            description: "可信等级：candidate / verified / board_proven（审签角色可直签 verified/board_proven）",
          })
        : Type.Literal("candidate", {
            description: "当前角色统一以 candidate 落盘候选经验（待 S4/P4 审图或主会话复核晋级 verified）",
          }),
    ),
    lcsc_ids: Type.Optional(Type.Array(Type.String())),
    mpn_patterns: Type.Optional(Type.Array(Type.String(), { description: "型号通配符，如 ['SRV05-4*']" })),
    net_patterns: Type.Optional(Type.Array(Type.String(), { description: "网名词边界锚点，如 ['CC1', 'CC2']" })),
  });
}

export async function executeRecordDesignLesson(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildRecordDesignLessonParams>>,
  signal: AbortSignal | undefined,
) {
  const kind = params.kind ?? (params.body && !params.pitfall ? "guideline" : "pitfall");
  const canVerifyLesson = LESSON_VERIFIER_ROLES.has(rt.env.agentRole);
  const requestedTrust = typeof params.trust_level === "string" ? params.trust_level : undefined;
  const effectiveTrust = canVerifyLesson
    ? (requestedTrust ?? (kind === "guideline" ? "verified" : "candidate"))
    : "candidate";
  const clampedFrom =
    !canVerifyLesson && requestedTrust && requestedTrust !== "candidate" ? requestedTrust : undefined;
  const result = (await rt.postJson(
    "/api/knowledge/lessons/record",
    {
      lesson_id: params.lesson_id,
      kind,
      title: params.title,
      stages: params.stages,
      tags: params.tags ?? [],
      pinned: params.pinned,
      scenario: params.scenario ?? params.title,
      pitfall: params.pitfall ?? "",
      remedy: params.remedy ?? "",
      body: params.body ?? "",
      severity: params.severity ?? "caution",
      trust_level: effectiveTrust,
      lcsc_ids: params.lcsc_ids ?? [],
      mpn_patterns: params.mpn_patterns ?? [],
      net_patterns: params.net_patterns ?? [],
    },
    15000,
    signal,
  )) as { ok?: boolean; [k: string]: unknown };
  if (result?.ok === true && clampedFrom) {
    result.note = `已自动以 trust_level="candidate" 落盘（当前角色 ${rt.env.agentRole} 无权直接签发 ${clampedFrom}，待 S4/P4 终审或主会话验收晋级）。`;
  }
  return asTextResult(result, result?.ok === false);
}

export const recordLessonFeedbackParams = Type.Object({
  lesson_id: Type.Optional(Type.String({ description: "经验/规范卡片 ID（与 lessonId 二选一，建议传 lesson_id）" })),
  lessonId: Type.Optional(Type.String({ description: "经验/规范卡片 ID（lesson_id 的驼峰别名）" })),
  outcome: Type.Union([Type.Literal("adopted"), Type.Literal("rejected")], {
    description: "验收反馈结果：'adopted'（实际采纳并有效）或 'rejected'（未采纳/不适用于本板）",
  }),
  reason: Type.Optional(Type.String({ description: "可选：采纳证据或未采纳原因说明" })),
  projectId: Type.Optional(Type.String({ description: "可选：工程 ID 或工程名标识" })),
  stage: Type.Optional(Type.String({ description: "可选：反馈来源阶段（默认当前 Agent 角色）" })),
});

export async function executeRecordLessonFeedback(
  rt: EdaToolRuntime,
  params: Static<typeof recordLessonFeedbackParams>,
  signal: AbortSignal | undefined,
) {
  const resolvedLessonId = (params.lesson_id ?? params.lessonId ?? "").trim();
  if (!resolvedLessonId) {
    return asTextResult({ ok: false, error: "缺少必填参数 lesson_id / lessonId" }, true);
  }
  const resolvedKind = params.outcome === "adopted" ? "adopted" : "injected";
  const result = (await rt.postJson(
    "/api/knowledge/lessons/feedback",
    {
      lesson_id: resolvedLessonId,
      lessonId: resolvedLessonId,
      outcome: params.outcome,
      kind: resolvedKind,
      ...(params.reason ? { reason: params.reason } : {}),
      ...(params.projectId ? { projectId: params.projectId } : {}),
      stage: params.stage ?? rt.env.agentRole,
    },
    15000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const searchPartsMemoryParams = Type.Object({
  query: Type.String({
    description: "检索关键词，例如 '3.3V 降压 LDO'、'0402 100nF'、'防反接'",
  }),
  package: Type.Optional(
    Type.String({
      description: "按封装过滤（子串匹配），如 '0402'、'SOT-23-5'",
    }),
  ),
  basic_only: Type.Optional(
    Type.Boolean({
      description: "仅保留嘉立创基础库/优选库物料",
    }),
  ),
  verified_only: Type.Optional(
    Type.Boolean({
      description: "仅保留已通过审图验证（verified / pinned）的物料",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: "返回条数，默认 8，最多 50",
      minimum: 1,
      maximum: 50,
    }),
  ),
});

export async function executeSearchPartsMemory(
  rt: EdaToolRuntime,
  params: Static<typeof searchPartsMemoryParams>,
  signal: AbortSignal | undefined,
) {
  const result = (await rt.postJson(
    "/api/memory/parts/search",
    {
      query: params.query,
      package: params.package,
      basic_only: params.basic_only,
      verified_only: params.verified_only,
      limit: params.limit ?? 8,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const fetchDatasheetParams = Type.Object({
  lcsc_id: Type.Optional(
    Type.String({
      description: "立创商城商品 C 编号（如 C47773）；若立创无手册会自动按型号回退到原厂官网下载",
    }),
  ),
  mpn: Type.Optional(
    Type.String({
      description: "芯片原厂型号（如 TPS61023DRLR、STM32F103C8T6、ESP32-S3、AP2112K-3.3、PESD5V0S1BL、NCP1117）",
    }),
  ),
  pdf_url: Type.Optional(
    Type.String({
      description: "可选：直接指定 PDF 下载链接（仅限 PDF 文件，支持不同直链独立缓存；读取 JSON/HTML/代码原文请改用 web_search(fetch_urls=[...])）",
    }),
  ),
  prefer_official: Type.Optional(
    Type.Boolean({
      description: "当同时传了 lcsc_id 时，是否优先下载原厂官网最新版 PDF 而非立创镜像，默认 false",
    }),
  ),
});

export async function executeFetchDatasheet(
  rt: EdaToolRuntime,
  params: Static<typeof fetchDatasheetParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/parts/datasheet",
    {
      lcsc_id: params.lcsc_id,
      mpn: params.mpn,
      pdf_url: params.pdf_url,
      prefer_official: params.prefer_official,
      cwd: ctx.cwd,
    },
    60000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const ocrDatasheetPagesParams = Type.Object({
  lcsc_id: Type.Optional(
    Type.String({ description: "立创 C 编号（如 C7473158，自动定位 .eda-agent/datasheets/<C编号>.pdf）" }),
  ),
  local_path: Type.Optional(
    Type.String({ description: "可选：PDF 文件的绝对或相对路径（与 lcsc_id 二选一）" }),
  ),
  pages: Type.String({
    description: "要识别的页码（1-indexed，单次最多 12 页），例如 '1-4' 或 '2,4,8'",
  }),
  force_refresh: Type.Optional(
    Type.Boolean({ description: "是否忽略本地 OCR 缓存重新识别，默认 false" }),
  ),
});

export async function executeOcrDatasheetPages(
  rt: EdaToolRuntime,
  params: Static<typeof ocrDatasheetPagesParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/parts/ocr",
    {
      lcsc_id: params.lcsc_id,
      local_path: params.local_path,
      pages: params.pages,
      force_refresh: params.force_refresh,
      cwd: ctx.cwd,
    },
    65000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const edaAnalyzeImageParams = Type.Object({
  image_path: Type.Optional(
    Type.String({
      description: "本地图片路径（绝对路径或相对工作区路径，如 eda_render_schematic 返回的 local_path）",
    }),
  ),
  pdf_path: Type.Optional(
    Type.String({
      description: "可选：本地 PDF 文件路径（与 pages 配合按页分析，自动按模型能力传切片 PDF 或高清 PNG）",
    }),
  ),
  lcsc_id: Type.Optional(
    Type.String({
      description: "可选：立创 C 编号（如 C7473158，自动定位 .eda-agent/datasheets/<C编号>.pdf 并与 pages 配合）",
    }),
  ),
  pages: Type.Optional(
    Type.String({
      description: "分析 PDF 时的页码（1-indexed，最多 6 页），例如 '1,4' 或 '2-3'",
    }),
  ),
  prompt: Type.String({
    description: "请视觉模型核查的具体问题（如核对封装引脚图、典型应用电路连线、原理图走线重叠或文字碰撞）",
  }),
});

export async function executeEdaAnalyzeImage(
  rt: EdaToolRuntime,
  params: Static<typeof edaAnalyzeImageParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/vision/analyze",
    {
      image_path: params.image_path,
      pdf_path: params.pdf_path,
      lcsc_id: params.lcsc_id,
      pages: params.pages,
      prompt: params.prompt,
      cwd: ctx.cwd,
    },
    70000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export const webSearchParams = Type.Object({
  query: Type.Optional(
    Type.String({
      description: "搜索词（支持中英文与 site: 语法），例如 'SN74CBT3253 vs SN74CB3Q3253 QSD' 或 '微雪 0.96寸 OLED 模块 引脚 尺寸'",
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal("auto"), Type.Literal("module"), Type.Literal("datasheet")], {
      description:
        "可选意图路由模式：'auto'（默认自动识别中英文与模块/芯片意图）、'module'（第三方模块引脚/尺寸/淘宝资料，优先中文富摘要源）、'datasheet'（英文芯片/数据手册发现，优先英文原厂权威源）",
    }),
  ),
  limit: Type.Optional(
    Type.Number({
      description: "返回结果条数，默认 5，最多 10",
      minimum: 1,
      maximum: 10,
    }),
  ),
  fetch_top: Type.Optional(
    Type.Number({
      description: "搜完后顺带抓取排名前 N 条网页的精简正文（0~2，默认 0）",
      minimum: 0,
      maximum: 2,
    }),
  ),
  fetch_urls: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "直接抓取指定 1~3 个网页或原始文本/JSON/代码链接（如 GitHub raw .json/.h/.md，可不传 query 单独使用）；超长正文自动无损落盘至 .eda-agent/offload/web/ 并返回 saved_path，随后用 read(path, offset, limit) 分段读取。PDF 二进制链接请改用 fetch_datasheet",
    }),
  ),
  max_content_chars: Type.Optional(
    Type.Number({
      description: "单页内联预览最大字符数（默认 3500，最高 12000；超出部分会自动完整落盘至 saved_path 供 read 分段读取）",
      minimum: 500,
      maximum: 12000,
    }),
  ),
  engines: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "可选指定搜索源，如 ['gemini_grounding']、['serper']、['bocha']、['zhipu']、['tavily']、['deepseek']、['searxng']、['bing']、['sogou']、['duckduckgo']、['baidu']、['csdn']；留空则自动按意图与优先级路由",
    }),
  ),
});

export async function executeWebSearch(
  rt: EdaToolRuntime,
  params: Static<typeof webSearchParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const result = (await rt.postJson(
    "/api/web/search",
    {
      query: params.query,
      mode: params.mode,
      limit: params.limit ?? 5,
      fetch_top: params.fetch_top ?? 0,
      fetch_urls: params.fetch_urls,
      max_content_chars: params.max_content_chars,
      engines: params.engines,
      cwd: ctx.cwd,
    },
    45000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
