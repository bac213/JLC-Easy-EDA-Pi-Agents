import type { Static } from "typebox";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactJson } from "../offload";
import { slimSchPlaceResult } from "../schSlim";
import {
  type EdaToolEnv,
  type EdaToolRuntime,
  DEFAULT_BLANK_PAGE_RE,
  PinAlignSchema,
  asTextResult,
  stringEnum,
} from "./runtime";

export const edaSchPlaceParams = Type.Object({
  block_action: Type.Optional(stringEnum(["status", "sandbox", "commit", "place", "reviewed"] as const,
    "status 查断点；sandbox 纯内存跑当前块真实走线+旗标+端口并出局部预览 PNG（零写入，可带 components 微调坐标/旋转）；commit 把验收好的当前块一次性 1:1 落盘并核验网表；place 仅落当前块器件（旧路径）；reviewed 修复后刷新网表复验。")),
  block_id: Type.Optional(Type.Integer({ minimum: 1, description: "sandbox/commit/place/reviewed 必填，使用最新回执的 block_id" })),
  wire_paths: Type.Optional(
    Type.Array(
      Type.Object({
        net: Type.String({ description: "要手工指定折线的局部网络名" }),
        points: Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), {
          minItems: 2,
          description: "正交折点序列 [[x1,y1],[x2,y2],...]",
        }),
        show_label: Type.Optional(
          Type.Boolean({
            description:
              "可选：是否在该直连线的最长水平段显示网络名称（默认 false，所有导线均保持纯绿线不印网名；网名由 NetPort/NetFlag 表达，一般不要传 true）",
          }),
        ),
      }),
      { description: "可选（sandbox/commit 专用）：手工指定某条局部线的折点路径以取代自动 A* 绕线" },
    ),
  ),
  flag_overrides: Type.Optional(
    Type.Array(
      Type.Object({
        net: Type.String({ description: "要微调的电源/地网络名（如 'VCC_3V3_S3'、'GND'）" }),
        pin: Type.Optional(Type.String({ description: "目标引脚，如 'U8.7'（覆盖该引脚的自动旗标）" })),
        pins: Type.Optional(Type.Array(Type.String(), { description: "多引脚共享电源/地干线列表" })),
        at: Type.Optional(Type.String({ description: "可选坐标锚点 'x,y'（默认 stub=0）" })),
        type: Type.Optional(
          Type.Union([
            Type.Literal("VCC"),
            Type.Literal("GND"),
            Type.Literal("AGND"),
            Type.Literal("PGND"),
            Type.Literal("NET"),
          ]),
        ),
        orientation: Type.Optional(
          Type.Union([
            Type.Literal("up"),
            Type.Literal("down"),
            Type.Literal("left"),
            Type.Literal("right"),
          ], { description: "强制旗标朝向（电源优先 up、地优先 down）" }),
        ),
        stub: Type.Optional(Type.Number({ description: "水平/引出段长度（10 mil 单位），如 160、240" })),
        bend_y: Type.Optional(Type.Number({ description: "垂直拐弯高度（正向上/负向下），如 120、-60" })),
        rotation: Type.Optional(Type.Number({ description: "可选角度 0/90/180/270" })),
      }),
      { description: "可选（sandbox/commit 专用）：直接在沙盒内微调指定电源/地旗标的朝向、stub、bend_y 或坐标锚点，免退回实盘盲调" },
    ),
  ),
  force: Type.Optional(Type.Boolean({ description: "可选（commit 专用）：默认 false，仅确认豁免非致命告警时传 true" })),
  block_title: Type.Optional(Type.String({ description: "推荐（commit/sandbox 专用）：本功能块简洁中文标题，落盘时自动绘于蓝色虚线框左上角，如 '电源输入与滤波'、'时基产生'、'复位与校时按键消抖'" })),
  block_description: Type.Optional(Type.String({ description: "推荐（commit/sandbox 专用）：本功能块一行简明中文功能说明，落盘时自动绘于标题下方，如 'Type-C 5V 输入 | TVS 保护 | 磁珠滤波 | CC1/CC2 独立 5.1k 下拉'" })),
  direct_nets: Type.Optional(Type.Array(Type.String(), { description: "可选：覆盖同一逻辑块内指定网络为物理直连导线（preview_only 与 block_action=sandbox/commit 阶段均可实时生效；跨逻辑模块的网络会自动强制解耦为 NetPort 或电源/地旗标，绝不跨模块拉飞线）" })),
  target_page: Type.Optional(
    Type.String({ description: "可选目标原理图页名或 UUID；不传则画在当前页" }),
  ),
  preview_only: Type.Optional(
    Type.Boolean({
      description:
        "设为 true 时仅预查图框安全区和所有器件的符号尺寸/引脚分布/默认朝向与内置 Draft 先验（不修改画布，components 只需填 ref 和 lcsc/eda_device_uuid）",
    }),
  ),
  use_draft_prior: Type.Optional(
    Type.Boolean({
      description: "是否启用内置 Draft+Draft-Judge 神经施工蓝图（preview_only 时生成并按页缓存；落件时对省略 x/y/align 的器件自动继承已校验坐标与朝向），默认启用",
    }),
  ),
  draft_nets: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ description: "网络名，如 VDD_3V3、SPI_MOSI" }),
        pins: Type.Array(Type.String(), { description: "该网络连接的引脚列表，如 ['U1.5','R1.1']" }),
      }),
      { description: "可选：在 preview_only 时提供来自 circuit.yaml 的网络连接表，以增强 Draft 先验的模块分块、信号流向与直连/端口预测" },
    ),
  ),
  components: Type.Optional(
    Type.Array(
      Type.Object({
        ref: Type.String({ description: "位号，如 U1、C1、R1" }),
        lcsc: Type.Optional(Type.String({ description: "立创 C 编号（推荐），如 C47773、C1525" })),
        eda_device_uuid: Type.Optional(Type.String({ description: "立创 EDA 器件 UUID（无 lcsc 时兜底）" })),
        library_uuid: Type.Optional(Type.String({ description: "可选库 UUID，默认立创系统库" })),
        short_flag: Type.Optional(
          Type.Boolean({
            description:
              "设为 true 时放置嘉立创原生零 BOM 短接标志（◇，2 脚对称，像 0Ω 电阻一样按坐标/朝向摆放在两条需要别名的电源/地网络之间，零 GLOBALNETSHORTED 警告）",
          }),
        ),
        x: Type.Optional(Type.Number({ description: "绝对 X 坐标（10 mil 单位；使用 align 或 preview_only 时可省略）" })),
        y: Type.Optional(Type.Number({ description: "绝对 Y 坐标（10 mil 单位；使用 align 或 preview_only 时可省略）" })),
        align: Type.Optional(PinAlignSchema),
        rotation: Type.Optional(Type.Number({ description: "逆时针旋转角度 0/90/180/270，默认 0" })),
        mirror: Type.Optional(Type.Boolean({ description: "是否水平镜像，默认 false" })),
        value: Type.Optional(
          Type.String({
            description:
              "可选显示值（如 '100nF'、'10k'，严禁夹带耐压/介质/精度）。已绑定立创 LCSC 库器件默认自动保留库规范短值不覆写（防叠字与 ATTRMATCHCODE 警告），通常可省略",
          }),
        ),
        force_value: Type.Optional(
          Type.Boolean({
            description: "仅在确需强制覆写立创库默认 Value 时传 true（默认 false，覆写可能触发 EasyEDA ATTRMATCHCODE 警告）",
          }),
        ),
        dnp: Type.Optional(Type.Boolean({ description: "是否不贴片（DNP，addIntoBom=false），默认 false" })),
        add_into_pcb: Type.Optional(Type.Boolean({ description: "是否转到 PCB，默认 true" })),
        sub_part: Type.Optional(Type.String({ description: "多单元器件子部件名（可选）" })),
      }),
      { description: "要预查或放置的器件清单（同批次中靠后的器件可直接 align 到靠前的器件）" },
    ),
  ),
  region_box: Type.Optional(
    Type.Object({
      x: Type.Optional(Type.Number({ description: "左上角 X（auto_fit=true 时自动计算）" })),
      y: Type.Optional(Type.Number({ description: "左上角 Y（最大 Y，auto_fit=true 时自动计算）" })),
      width: Type.Optional(Type.Number({ description: "宽度（auto_fit=true 时自动计算）" })),
      height: Type.Optional(Type.Number({ description: "高度（auto_fit=true 时自动计算）" })),
      auto_fit: Type.Optional(
        Type.Boolean({ description: "自动按本次放置器件或 refs 指定位号的外框 + margin 包裹生成模块框" }),
      ),
      refs: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "可选：指定画布上已放置的本模块全部位号（如 ['U3','R20','C20','C21','C22','C23','SW1','J20']），自动纳入其独占导线与旗标/端口包围盒并加框",
        }),
      ),
      exclude_refs: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "可选：显式排除/避让的邻近无关器件位号列表（防止 auto_fit 边距把隔壁电路如冒号 LED 圈进本模块框内）",
        }),
      ),
      margin: Type.Optional(Type.Number({ description: "auto_fit 外扩边距，默认 45" })),
      title: Type.Optional(Type.String({ description: "模块框标题（默认用简洁中文，保留芯片型号/网络名等专业缩写），如 'T3: CH32V003 主控与最小系统'" })),
      description: Type.Optional(
        Type.String({ description: "可选：模块框顶部一行简明中文功能描述，如 '内部HSI 24MHz | 单线SDI调试 | 10k+100nF复位'" }),
      ),
      color: Type.Optional(Type.String({ description: "边框颜色，默认 '#2563EB'" })),
      replace: Type.Optional(
        Type.Boolean({
          description: "为 true 时先自动删除与目标区域重叠或同标题的旧矩形外框及其配对标题/说明文本，再绘制新框（默认 false）",
        }),
      ),
    }),
  ),
  notes: Type.Optional(
    Type.Array(
      Type.Object({
        x: Type.Number(),
        y: Type.Number(),
        text: Type.String({ description: "说明备注文本（默认用简洁中文书写，仅芯片型号/网络名/封装/单位保留英文缩写）" }),
        color: Type.Optional(Type.String()),
      }),
      { description: "可选原理图中文文字注释列表（放在模块上方或空白处，避免压住器件与外框标题）" },
    ),
  ),
});

export async function executeEdaSchPlace(
  rt: EdaToolRuntime,
  params: Static<typeof edaSchPlaceParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const reqEpoch = rt.getBaselineEpoch();
  const reqSessionId = rt.resolveLiveSessionId(ctx);
  const bound = rt.resolveBoundPage(params.target_page, params.preview_only !== true, ctx.cwd);
  if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
  const result = await rt.script!.place(params, { cwd: ctx.cwd, signal, page: bound.page });
  const previewImg =
    result && typeof result.preview_png_base64 === "string" && result.preview_png_base64.length > 0
      ? result.preview_png_base64
      : undefined;
  const cleanResult = previewImg
    ? (() => {
        const { preview_png_base64: _drop, ...rest } = result;
        return rest;
      })()
    : result;
  if (!cleanResult || cleanResult.ok === false) {
    if (previewImg) {
      return {
        content: [
          { type: "text" as const, text: compactJson(cleanResult) },
          { type: "image" as const, data: previewImg, mimeType: "image/png" },
        ],
        details: cleanResult,
        isError: true,
      };
    }
    return asTextResult(cleanResult, true);
  }
  if (previewImg) {
    return {
      content: [
        { type: "text" as const, text: compactJson(cleanResult) },
        { type: "image" as const, data: previewImg, mimeType: "image/png" },
      ],
      details: cleanResult,
    };
  }
  const targetState = rt.selectSchState(reqEpoch, reqSessionId, ctx);
  const slim = slimSchPlaceResult(cleanResult, targetState, {
    cwd: ctx.cwd,
    sessionId: reqSessionId,
  });
  if (cleanResult.block && cleanResult.preview_only) {
    // Full geometry remains in details and the historical YAML, not in the next model request.
    const { ok, page, canvas, symbols_total, preview_only, title_block_ready, page_state_warning } = slim;
    return {
      content: [
        {
          type: "text" as const,
          text: compactJson({
            ok,
            page,
            canvas,
            symbols_total,
            preview_only,
            ...(title_block_ready !== undefined ? { title_block_ready } : {}),
            ...(page_state_warning !== undefined ? { page_state_warning } : {}),
            block: cleanResult.block,
          }),
        },
      ],
      details: cleanResult,
    };
  }
  return {
    content: [{ type: "text" as const, text: compactJson(slim) }],
    details: cleanResult,
  };
}

export const edaSchConnectParams = Type.Object({
  target_page: Type.Optional(
    Type.String({ description: "可选目标原理图页名或 UUID；不传则操作当前页" }),
  ),
  wires: Type.Optional(
    Type.Array(
      Type.Object({
        from: Type.String({ description: "起点：'位号.引脚号'（如 'U1.5'）或坐标 'x,y'" }),
        to: Type.String({ description: "终点：'位号.引脚号'（如 'C1.1'）或坐标 'x,y'" }),
        net: Type.Optional(
          Type.String({
            description:
              "可选普通信号导线网名（仅用于内部连通/防短路校核）。所有导线默认不显示网络名称，保持纯绿线；跨模块信号一律用 ports，电源/地用 flags",
          }),
        ),
        show_label: Type.Optional(
          Type.Boolean({
            description: "可选：显式控制是否在导线上显示网络名称（默认 false 纯绿线不标，一般不要传 true；仅确需特例印字时传 true 在最长水平段标 1 处）",
          }),
        ),
        style: Type.Optional(
          Type.Union([Type.Literal("L_HV"), Type.Literal("L_VH"), Type.Literal("direct")], {
            description:
              "日常建议留空让 A* 自动顺向引出与避障；纯坐标正交走廊段（'x1,y1'->'x2,y2'）与同朝向并联电容排水平/竖直直连（如 C28.1->C29.1）会忠实直画不绕偏",
          }),
        ),
      }),
      { description: "引脚间正交连线清单（自动避让器件本体与其他引脚；3+ 脚信号网更推荐用 nets）" },
    ),
  ),
  nets: Type.Optional(
    Type.Array(
      Type.Object({
        net: Type.Optional(
          Type.String({
            description:
              "可选普通信号网名（如 'I2C_SCL'、'CLK_1HZ'、'CC1'，仅用于内部连通/防短路校核）；所有导线默认不显示网络名称，保持纯绿线",
          }),
        ),
        show_label: Type.Optional(
          Type.Boolean({
            description: "可选：显式控制是否在导线上显示网络名称（默认 false 纯绿线不标，一般不要传 true；仅确需特例印字时传 true 在最长水平段标 1 处）",
          }),
        ),
        pins: Type.Array(Type.String(), {
          minItems: 2,
          description: "同一张信号网的 2 个及以上引脚（如 ['J1.A5','R1.1','D2.1']），引擎自动生成最短共享干线与 T 接",
        }),
      }),
      { description: "声明式多引脚信号网清单（免手算裸坐标碎片，一次自动出干线+T 接；电源/地请用 flags.pins）" },
    ),
  ),
  flags: Type.Optional(
    Type.Array(
      Type.Object({
        pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.2' 或多子单元精准寻址 'U8.1:4'（多引脚共享干线/旗标请用 pins；直接按坐标挂符请用 at）" })),
        pins: Type.Optional(
          Type.Array(Type.String(), {
            description:
              "同器件相邻电源或地脚。紧邻且对齐的滤波电容排也可共享电源轨。远距离器件分别挂符。",
          }),
        ),
        at: Type.Optional(
          Type.String({
            description:
              "可选坐标锚点 'x,y'（如 '350,820'）：直接在该坐标处落电源/地符号（默认 stub=0，可配 orientation 指定朝向）",
          }),
        ),
        on_wire: Type.Optional(
          Type.String({
            description:
              "可选已有导线 primitiveId：自动 10 格对齐导线最长段中点挂电源/地符号（竖直导线上挂朝上/朝下旗标时会自动侧向 L 拐弯引出，防止导线穿过电源横杠）",
          }),
        ),
        net: Type.String({ description: "电源或地网络名，如 'GND'、'VCC_5V'、'VDD_3V3'" }),
        type: Type.Optional(
          Type.Union(
            [
              Type.Literal("VCC"),
              Type.Literal("GND"),
              Type.Literal("AGND"),
              Type.Literal("PGND"),
              Type.Literal("NET"),
            ],
            {
              description:
                "电源/地旗标类型；留空按网络名自动推断（电源→VCC 标准电源符号，地→GND/AGND/PGND 标准地符号）。普通信号跨区/跨页请一律用 ports（网络端口），不要用 flags(NET) 网络标号",
            },
          ),
        ),
        orientation: Type.Optional(
          Type.Union(
            [
              Type.Literal("up"),
              Type.Literal("down"),
              Type.Literal("left"),
              Type.Literal("right"),
            ],
            {
              description:
                "可选强制符号朝向（'up'=电源向上 / 'down'=地向下 / 'left' / 'right'）；显式传入时服务端严格尊重，绝不被自动纠偏覆盖",
            },
          ),
        ),
        stub: Type.Optional(
          Type.Number({
            description:
              "可选引出短导线长度（10 mil 单位）；日常强烈建议留空让服务端自动等长对称与碰撞避让（避免相邻引脚一长一短不对称）",
          }),
        ),
        bend_y: Type.Optional(
          Type.Number({
            description:
              "可选水平引出后的竖直直角拐弯偏移（10 mil 单位，仅在夹缝避让确有需要时传；日常请留空让符号自然顺线对齐，无需为强掰竖直而手动传值）",
          }),
        ),
        rotation: Type.Optional(
          Type.Number({
            description:
              "日常请留空！所有连在引脚/导线末端的旗标会由服务端自动按末端导线方向顺线朝外对齐（乱传反方向会被自动纠偏）；仅孤立坐标且 stub=0 时生效",
          }),
        ),
      }),
      { description: "电源/地标准符号清单（同网相邻多引脚优先用 pins 合并汇流；普通信号请用 ports 而非 NET 标签）" },
    ),
  ),
  ports: Type.Optional(
    Type.Array(
      Type.Object({
        pin: Type.Optional(Type.String({ description: "单个目标引脚，如 'U1.3'" })),
        pins: Type.Optional(
          Type.Array(Type.String(), { description: "同一器件的同网引脚，按侧就近引出，通道受阻时分开挂端口" }),
        ),
        net: Type.String({ description: "端口网络名，如 'EN_3V3'" }),
        dir: Type.Optional(
          Type.Union([Type.Literal("IN"), Type.Literal("OUT"), Type.Literal("BI")], {
            description: "端口方向：IN / OUT / BI，默认 BI",
          }),
        ),
        stub: Type.Optional(
          Type.Number({
            description:
              "可选引出短导线长度（默认 30）；强烈建议留空让服务端将同侧相邻端口自动对齐到同一 X/Y 保持平行整齐",
          }),
        ),
        rotation: Type.Optional(
          Type.Number({
            description:
              "日常请留空！端口（含 IN/OUT/BI 各自符号朝向差异）会由服务端自动按末端导线方向顺线朝外对齐，防倒转扎件",
          }),
        ),
      }),
      {
        description:
          "子块间及跨页普通信号端口清单（请按实际信号流向准确选 IN / OUT / BI，如 USB_DP/DM 用 BI、VBAT_ADC 用 OUT、USB_DET_IN 用 IN；严禁放电源或 GND！）",
      },
    ),
  ),
  no_connect: Type.Optional(
    Type.Array(Type.String(), {
      description:
        "显式标记为非连接（No-Connect 红色 ×）的悬空引脚列表，如 ['J1.B8','J1.B7','U7.3']，用于消除刻意悬空脚的 DRC 警告",
    }),
  ),
  use_draft_judge: Type.Optional(
    Type.Boolean({
      description: "是否在连线后自动执行毫秒级 Draft-Judge 实时审美微裁判（默认 true）",
    }),
  ),
});

export async function executeEdaSchConnect(
  rt: EdaToolRuntime,
  params: Static<typeof edaSchConnectParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(params.target_page, true, ctx.cwd);
  if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
  if (rt.script) {
    const receipt = await rt.script.connect(params, { cwd: ctx.cwd, signal, page: bound.page });
    return asTextResult(receipt, receipt.ok === false);
  }
  const result = (await rt.postJson(
    "/api/eda/sch/connect",
    {
      role: rt.env.agentRole,
      target_page: bound.page,
      wires: params.wires,
      nets: params.nets,
      flags: params.flags,
      ports: params.ports,
      no_connect: params.no_connect,
      ...(params.use_draft_judge !== undefined ? { use_draft_judge: params.use_draft_judge } : {}),
    },
    180000,
    signal,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}

export function buildEdaSchEditParams(env: EdaToolEnv) {
  return Type.Object({
    action: Type.Union([
      Type.Literal("modify"),
      Type.Literal("delete"),
      Type.Literal("switch_page"),
      Type.Literal("create_page"),
      Type.Literal("rename_page"),
      Type.Literal("delete_page"),
      Type.Literal("update_page"),
    ]),
    target_page: Type.Optional(Type.String({ description: "可选目标原理图页" })),
    page_name: Type.Optional(Type.String({ description: "switch_page / create_page / delete_page / update_page 的目标页名" })),
    new_page_name: Type.Optional(Type.String({ description: "rename_page 必填：改名后的新图页名" })),
    page_properties: Type.Optional(
      Type.Object(
        {
          page_size: Type.Optional(
            Type.String({
              description:
                "图幅预设尺寸：A4 (1170×825) / A3 (1655×1170) / A2 (2335×1650) / A1 (3305×2335) / A0 (4675×3305) / LETTER / Custom",
            }),
          ),
          width: Type.Optional(
            Type.Number({ description: "自定义或显式图纸宽度（单位 10mil，如 A3=1655、A4=1170）" }),
          ),
          height: Type.Optional(
            Type.Number({ description: "自定义或显式图纸高度（单位 10mil，如 A3=1170、A4=825）" }),
          ),
          show_title_block: Type.Optional(
            Type.Boolean({ description: "是否显示右下角明细表（默认新建页为 false 释放画布空间）" }),
          ),
          show_border: Type.Optional(
            Type.Boolean({ description: "是否显示图纸外边框（对应图页属性「边框 显示」）" }),
          ),
          title_block_position: Type.Optional(
            Type.String({ description: "明细表位置编码（如 \"3\"=右下）" }),
          ),
          region_start: Type.Optional(
            Type.String({ description: "分区起点编码（如 \"1\"=左上）" }),
          ),
          x_region_count: Type.Optional(Type.Number({ description: "X 轴分区数量（如 6）" })),
          y_region_count: Type.Optional(Type.Number({ description: "Y 轴分区数量（如 4）" })),
          blade_width: Type.Optional(
            Type.Number({ description: "刃带宽（单位 10mil，如 10 对应 0.1inch）" }),
          ),
          border_color: Type.Optional(Type.String({ description: "图纸边框颜色，如 \"#A000\"" })),
          title_block_fields: Type.Optional(
            Type.Record(
              Type.String(),
              Type.Any(),
              {
                description:
                  "可选明细表字段字典（如 Company / Version / Drawed / Reviewed / Part Number / Name / Description / Page Size），值可为标量或 { value, showTitle?, showValue? }",
              },
            ),
          ),
        },
        {
          description:
            "update_page（必填）或 create_page（可选覆写默认 A3+关明细表）的图页属性配置",
        },
      ),
    ),
    force: Type.Optional(Type.Boolean({ description: "delete_page 可选：设为 true 允许强制删除非空页（默认 false 仅允许删空页）" })),
    cleanup_wires: Type.Optional(
      Type.Boolean({
        description:
          "modify 移动/旋转器件时是否自动清理附着在旧引脚位置的残留导线与旗标/端口（默认 true，防悬空残线和穿件短路；仅改 netflag/netport 时不会误删导线）",
      }),
    ),
    cascade_exclusive: Type.Optional(
      Type.Boolean({
        description:
          "delete 删除器件/旗标/端口时是否自动级联清理其独占连接线、回剪 EasyEDA 合并线死尾并移除孤立旗标/端口（默认 true）",
      }),
    ),
    updates: Type.Optional(
      Type.Array(
        Type.Object({
          designator: Type.Optional(Type.String({ description: "当前位号，如 C1" })),
          primitive_id: Type.Optional(Type.String({ description: "器件/netflag/netport 的 primitiveId（二选一）" })),
          ...(env.agentRole !== "audit"
            ? {
                new_designator: Type.Optional(Type.String({ description: "改名后的新位号" })),
              }
            : {}),
          x: Type.Optional(Type.Number()),
          y: Type.Optional(Type.Number()),
          align: Type.Optional(PinAlignSchema),
          rotation: Type.Optional(Type.Number()),
          mirror: Type.Optional(Type.Boolean()),
          ...(env.agentRole !== "audit"
            ? {
                value: Type.Optional(
                  Type.String({
                    description: "仅写纯净标称值（如 '100nF'、'10k'，禁夹耐压/介质/精度）；已绑定立创 LCSC 库器件尽量勿覆写",
                  }),
                ),
                dnp: Type.Optional(Type.Boolean()),
                add_into_pcb: Type.Optional(Type.Boolean()),
              }
            : {}),
          net: Type.Optional(Type.String({ description: "仅 netflag/netport 生效：修改其绑定网络名" })),
        }),
      ),
    ),
    wire_updates: Type.Optional(
      Type.Array(
        Type.Object({
          wire_id: Type.String({ description: "导线 primitiveId（可从 eda_schematic_summary(include_wires=true) 获取）" }),
          net: Type.Optional(
            Type.String({
              description: "要挂载或修改的普通信号导线标签名（禁用于电源/地网络；须留足水平线长，防压盖器件本体或引脚数字）",
            }),
          ),
          line: Type.Optional(Type.Any({ description: "可选：修改导线折线坐标" })),
        }),
        { description: "modify 专用：批量修改导线网络标签或路径，无需删线重画" },
      ),
    ),
    text_updates: Type.Optional(
      Type.Array(
        Type.Object({
          text_id: Type.String({ description: "文字注释 primitiveId（可从 eda_schematic_summary(include_coords=true) 获取）" }),
          x: Type.Optional(Type.Number()),
          y: Type.Optional(Type.Number()),
          content: Type.Optional(
            Type.String({ description: "修改后的文本内容（说明备注用简洁中文书写，芯片型号/网络名/封装/单位保留英文缩写）" }),
          ),
          rotation: Type.Optional(Type.Number()),
          color: Type.Optional(Type.String()),
          font_size: Type.Optional(Type.Number()),
          bold: Type.Optional(Type.Boolean()),
        }),
        { description: "modify 专用：批量移动或修改原理图文字注释（底层调用 sch_PrimitiveText.modify），无需删掉重写" },
      ),
    ),
    designators: Type.Optional(Type.Array(Type.String(), { description: "delete：按位号删除器件" })),
    primitive_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：按 primitiveId 删除器件/旗标/端口" })),
    wire_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定导线 ID" })),
    text_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定文本 ID" })),
    rect_ids: Type.Optional(Type.Array(Type.String(), { description: "delete：删除指定矩形框 ID" })),
    use_draft_judge: Type.Optional(
      Type.Boolean({ description: "modify 专用：未删空旧导线时是否附带毫秒级 Draft-Judge 实时微裁判（默认 true）" }),
    ),
  });
}

export async function executeEdaSchEdit(
  rt: EdaToolRuntime,
  params: Static<ReturnType<typeof buildEdaSchEditParams>>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  rt.hydrateOwnedScriptPages(ctx.cwd);
  const isPageCreation = params.action === "create_page";
  const isSwitchOnly = params.action === "switch_page";
  const isRenamePage = params.action === "rename_page";
  const isUpdatePage = params.action === "update_page";
  const renameSource = (params.target_page || params.page_name || "").trim();
  const renameDest = (params.new_page_name || "").trim();
  const isClaimingBlankPageForBound =
    isRenamePage &&
    rt.env.agentRole === "script" &&
    Boolean(rt.env.boundTargetPage) &&
    DEFAULT_BLANK_PAGE_RE.test(renameSource) &&
    Boolean(renameDest) &&
    rt.ownedPages.ownedScriptPages.has(renameDest.toLowerCase());

  const rawTarget =
    isSwitchOnly || params.action === "delete_page" || isUpdatePage
      ? params.target_page || params.page_name
      : isRenamePage
        ? renameSource || undefined
        : params.target_page;
  const bound =
    isPageCreation || isClaimingBlankPageForBound
      ? { ok: true as const, page: rawTarget }
      : rt.resolveBoundPage(rawTarget, !isSwitchOnly, ctx.cwd);
  if (!bound.ok) return asTextResult({ ok: false, error: bound.error }, true);
  const write = rt.schematicWrite(bound.page, ctx.cwd, signal, !isSwitchOnly && !isPageCreation && !isUpdatePage);
  const result = (await write(
    "/api/eda/sch/edit",
    {
      role: rt.env.agentRole,
      action: params.action,
      target_page: isPageCreation || isClaimingBlankPageForBound ? rawTarget : bound.page,
      page_name:
        isSwitchOnly || params.action === "delete_page" || isUpdatePage
          ? (bound.page ?? params.page_name)
          : params.page_name,
      new_page_name: params.new_page_name,
      page_properties: params.page_properties,
      force: params.force,
      cleanup_wires: params.cleanup_wires,
      cascade_exclusive: params.cascade_exclusive,
      updates: params.updates,
      wire_updates: params.wire_updates,
      text_updates: params.text_updates,
      designators: params.designators,
      primitive_ids: params.primitive_ids,
      wire_ids: params.wire_ids,
      text_ids: params.text_ids,
      rect_ids: params.rect_ids,
      ...(params.use_draft_judge !== undefined ? { use_draft_judge: params.use_draft_judge } : {}),
    },
    120000,
  )) as {
    ok?: boolean;
    pageName?: string;
    pageUuid?: string;
    page_name?: string;
    page_uuid?: string;
    new_name?: string;
    new_page_name?: string;
    provisioned_action?: string;
  };
  if (params.action === "create_page") {
    // Do NOT claim an already-existing other module's page if ensureOrCreateSchematicPage returned "reused"
    const isNewlyOwned = result?.provisioned_action !== "reused";
    if (isNewlyOwned) {
      const createdUuid = result?.page_uuid || result?.pageUuid;
      if (createdUuid) rt.ownedPages.ownedScriptPages.add(createdUuid.toLowerCase());
      if (result?.ok) {
        const createdName = result.page_name || result.pageName || params.page_name?.trim();
        if (createdName) rt.ownedPages.ownedScriptPages.add(createdName.toLowerCase());
      }
      rt.persistOwnedScriptPages(ctx.cwd);
    }
  } else if (result?.ok && params.action === "rename_page") {
    const renamed = result.new_name || result.new_page_name || params.new_page_name?.trim();
    const renamedUuid = result.page_uuid || result.pageUuid;
    if (renamed) rt.ownedPages.ownedScriptPages.add(renamed.toLowerCase());
    if (renamedUuid) rt.ownedPages.ownedScriptPages.add(renamedUuid.toLowerCase());
    rt.persistOwnedScriptPages(ctx.cwd);
  }
  return asTextResult(result, result?.ok === false);
}

export const edaMutateParams = Type.Object({
  operations: Type.Array(
    Type.Object({
      method: Type.String({
        description: "EDA API 写方法路径（不含前缀 eda.），例如 sch_PrimitiveComponent.create",
      }),
      args: Type.Optional(
        Type.Array(Type.Any(), { description: "方法参数数组" }),
      ),
    }),
    { minItems: 1, description: "按顺序执行的写操作列表" },
  ),
});

export async function executeEdaMutate(
  rt: EdaToolRuntime,
  params: Static<typeof edaMutateParams>,
  signal: AbortSignal | undefined,
  ctx: ExtensionToolContext,
) {
  const bound = rt.resolveBoundPage(undefined, true);
  const write = rt.schematicWrite(bound.ok ? bound.page : undefined, ctx.cwd, signal);
  const result = (await write(
    "/api/eda/rpc",
    {
      mode: "mutate",
      role: rt.env.agentRole,
      ...(bound.ok && bound.page ? { target_page: bound.page } : {}),
      operations: params.operations,
    },
    60000,
  )) as { ok?: boolean };
  return asTextResult(result, result?.ok === false);
}
