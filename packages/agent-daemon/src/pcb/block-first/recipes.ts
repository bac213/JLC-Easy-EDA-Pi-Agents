import type { BuiltinPcbToolDef } from '../../tools/toolLibraryStore.js';
import type { MacroPriorSummary } from '../blockMacroPacker.js';
import { PLANAR_COIL_SANDBOX_RECIPE_JS } from '../coilGenerator.js';
import type { PlacedModuleBlock } from '../moduleBlock.js';
import type { PackGuard } from './packConnectivity.js';
import type { PcbPatch, validatePcbPatchOffline } from '../pcbPatch.js';

export const PCB_BLOCKS_DIR_REL = '.eda-agent/pcb-blocks';
export const PCB_STAGED_DIR_REL = '.eda-agent/pcb-staged';
const SAFE_BLOCK_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,62}[a-zA-Z0-9_-])?$/;
const SAFE_STAGED_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,78}[a-zA-Z0-9_-])?$/;
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
export const DEFAULT_CLEARANCE_MM = 0.15;
export const MAX_STAGED_HISTORY = 25;

export interface StagedPcbPatchRecord {
  staged_id: string;
  created_at: string;
  source: string;
  label: string;
  status: 'pending_review' | 'applying' | 'unconfirmed' | 'applied' | 'superseded';
  applied_checkpoint_id?: string;
  scene_stamp?: string;
  allow_global_regression?: boolean;
  validation_ok: boolean;
  validation_errors: string[];
  patch_summary: ReturnType<typeof validatePcbPatchOffline>['summary'];
  patch: PcbPatch;
  placed_blocks?: PlacedModuleBlock[];
  pack_guard?: PackGuard;
  macro_prior?: MacroPriorSummary;
  rework_scope?: {
    allowed_refs: string[];
    rework_box_mm: { min_x: number; min_y: number; max_x: number; max_y: number };
    triage_status: string;
  };
}

export function assertValidStagedId(stagedId: string): string {
  const clean = String(stagedId ?? '').trim();
  if (!SAFE_STAGED_ID_RE.test(clean) || clean.includes('..') || WINDOWS_RESERVED_RE.test(clean)) {
    throw new Error(`非法 staged_id "${clean}"`);
  }
  return clean;
}

export function assertValidBlockId(blockId: string): string {
  const clean = String(blockId ?? '').trim();
  if (!SAFE_BLOCK_ID_RE.test(clean) || clean.includes('..') || WINDOWS_RESERVED_RE.test(clean)) {
    throw new Error(`非法 block_id "${clean}"：须为字母数字开头、禁止 .. 及系统保留名`);
  }
  return clean;
}

export function assertCleanRustNumber(val: unknown, label: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Rust 求解器参数 ${label} 必须为有限数字`);
  }
  return val;
}

export function assertNoControlChars(val: unknown, label: string): void {
  if (typeof val === 'string' && /[\r\n\t\0]/.test(val)) {
    throw new Error(`Rust 求解器参数 ${label} 包含非法控制字符`);
  }
}

/**
 * Canonical EasyEDA Pro CLI script to open or switch the active editor tab to a PCB document.
 * Also stored in Library 5 (`cli.open_or_switch_pcb`) as `script_source` so agents can inspect
 * it via `eda_pcb_tool_spec(tool_id="cli.open_or_switch_pcb", include_source=true)` as a live
 * teaching example of calling full-capability EasyEDA Pro APIs (`eda.dmt_*` / `eda.pcb_*`).
 */
export const OPEN_OR_SWITCH_PCB_CLI_SCRIPT = `
// 教学范例：EasyEDA CLI 是全功能实机接口（不仅只读，也可切换/新建文档、查改层叠/规则/安装孔/禁布区/视口等）。
// 1) 检查当前激活文档是否已经是 PCB（documentType === 3）
const currentDoc = eda.dmt_SelectControl?.getCurrentDocumentInfo
  ? await eda.dmt_SelectControl.getCurrentDocumentInfo()
  : null;
const preferredUuid = typeof args?.pcb_uuid === 'string' ? args.pcb_uuid.trim() : '';
if (currentDoc && Number(currentDoc.documentType) === 3) {
  const curUuid = String(currentDoc.uuid ?? '').trim();
  if (!preferredUuid || curUuid === preferredUuid) {
    return {
      ok: true,
      switched: false,
      created: false,
      alreadyActive: true,
      pcbUuid: curUuid || null,
      tabId: currentDoc.tabId ?? null,
      name: currentDoc.name ?? null,
    };
  }
}

// 2) 查找工程里已有 PCB 文档（优先按 pcb_uuid，其次按 Board 列表，最后按所有 PCB 列表）
const pickUuid = (v) => (typeof v === 'string' ? v.trim() : (v && typeof v.uuid === 'string' ? v.uuid.trim() : ''));
let targetPcbUuid = preferredUuid;
if (!targetPcbUuid && eda.dmt_Board?.getAllBoardsInfo) {
  const boards = await eda.dmt_Board.getAllBoardsInfo();
  if (Array.isArray(boards)) {
    for (const b of boards) {
      const u = pickUuid(b?.pcb);
      if (u) { targetPcbUuid = u; break; }
    }
  }
}
if (!targetPcbUuid && eda.dmt_Pcb?.getAllPcbsInfo) {
  const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
  if (Array.isArray(pcbs)) {
    for (const p of pcbs) {
      const u = pickUuid(p);
      if (u) { targetPcbUuid = u; break; }
    }
  }
}

// 3) 若工程尚无 PCB 且允许创建（create_if_missing !== false），自动关联原理图创建新板
let created = false;
if (!targetPcbUuid && args?.create_if_missing !== false) {
  let schUuid = typeof args?.schematic_uuid === 'string' ? args.schematic_uuid.trim() : '';
  if (!schUuid && eda.dmt_Schematic?.getAllSchematicsInfo) {
    const schs = await eda.dmt_Schematic.getAllSchematicsInfo();
    if (Array.isArray(schs)) {
      for (const s of schs) {
        const u = pickUuid(s);
        if (u) { schUuid = u; break; }
      }
    }
  }
  if (schUuid && eda.dmt_Board?.createBoard) {
    try {
      await eda.dmt_Board.createBoard(schUuid);
      created = true;
    } catch {}
  }
  if (!created && eda.dmt_Pcb?.createPcb) {
    const createdUuid = await eda.dmt_Pcb.createPcb();
    const u = pickUuid(createdUuid);
    if (u) {
      targetPcbUuid = u;
      created = true;
    }
  }
  if (!targetPcbUuid && eda.dmt_Board?.getAllBoardsInfo) {
    const boards = await eda.dmt_Board.getAllBoardsInfo();
    if (Array.isArray(boards)) {
      for (const b of boards) {
        const u = pickUuid(b?.pcb);
        if (u) { targetPcbUuid = u; break; }
      }
    }
  }
  if (!targetPcbUuid && eda.dmt_Pcb?.getAllPcbsInfo) {
    const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
    if (Array.isArray(pcbs)) {
      for (const p of pcbs) {
        const u = pickUuid(p);
        if (u) { targetPcbUuid = u; break; }
      }
    }
  }
}

if (!targetPcbUuid) {
  return {
    ok: false,
    switched: false,
    created,
    error: '当前工程未找到可打开的 PCB 文档（且未能自动创建），请确认工程中已存在原理图或 PCB 文档',
  };
}

// 4) 打开并激活 PCB 标签页，轮询确认当前文档已切换到 PCB（documentType === 3）
let openedTabId = null;
if (eda.dmt_EditorControl?.openDocument) {
  const openRes = await eda.dmt_EditorControl.openDocument(targetPcbUuid);
  if (typeof openRes === 'string' && openRes.trim()) {
    openedTabId = openRes.trim();
  }
}
if (openedTabId && eda.dmt_EditorControl?.activateDocument) {
  try {
    await eda.dmt_EditorControl.activateDocument(openedTabId);
  } catch {}
}
if (eda.dmt_EditorControl?.waitForDocumentReady) {
  try {
    await eda.dmt_EditorControl.waitForDocumentReady(targetPcbUuid, 6000);
  } catch {}
}
let finalDoc = null;
for (let i = 0; i < 15; i++) {
  if (eda.dmt_SelectControl?.getCurrentDocumentInfo) {
    try {
      finalDoc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
      if (finalDoc && Number(finalDoc.documentType) === 3) break;
    } catch {}
  }
  await new Promise((r) => setTimeout(r, 120));
}

const isPcbNow = Boolean(finalDoc && Number(finalDoc.documentType) === 3);
return {
  ok: isPcbNow,
  switched: isPcbNow,
  created,
  alreadyActive: false,
  pcbUuid: String(finalDoc?.uuid ?? targetPcbUuid),
  tabId: finalDoc?.tabId ?? openedTabId,
  name: finalDoc?.name ?? null,
  documentType: finalDoc?.documentType ?? null,
  ...(isPcbNow ? {} : { error: '已请求打开 PCB 文档但客户端尚未切换至 PCB 画布，请稍后重试' }),
};
`.trim();

export const BUILTIN_PCB_TOOLS: BuiltinPcbToolDef[] = [
  // ---- Stage 1: Non-Rectangular Block Synthesizers (kind = 'block') ----
  {
    tool_id: 'block.ic_star_micro',
    kind: 'block',
    category: 'block_synth',
    title: 'IC 星型功能块成块器（Micro + Micro-Judge + RELAXED）',
    summary: '脱离板框在局部坐标系跑 Micro + Micro-Judge + Rust RELAXED，产出带多变体与精确子矩形轮廓的异形 ModuleBlock',
    tags: ['block', 'micro', 'ic_star', 'mcu', 'decoupling', 'non_rect'],
    builtin_key: 'block.ic_star_micro',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string', description: '模块 ID，如 T2-mcu' },
        refs: { type: 'array', items: { type: 'string' }, description: '块内全部器件位号' },
        anchor_ref: { type: 'string', description: '可选：主 IC 位号，省略自动选最高脚数 IC' },
        edge_preference: { type: 'string', enum: ['N', 'S', 'E', 'W'] },
        micro_tier: { type: 'string', enum: ['fast', 'turbo'] },
        judge_mode: { type: 'string', enum: ['balanced', 'copper'] },
      },
    },
    returns_spec: 'ModuleBlock（含 exact collisionRects[]、fillRatio、真实出线口 ports[]、多变体与 Micro-Judge 分数）',
    preconditions: ['已打开目标 PCB 或传入 scene'],
    examples: [
      { title: 'MCU 最小系统成块', params: { block_id: 'T2-mcu', refs: ['U1', 'C1', 'C2', 'R1', 'Y1'], micro_tier: 'fast' } },
    ],
  },
  {
    tool_id: 'block.ic_bus_bank',
    kind: 'block',
    category: 'block_synth',
    title: '多 IC 逻辑阵列 / 总线级联成块器（走廊感知 + 质心排布 + 阻容离街）',
    summary:
      '专为 ≥3 颗多脚 IC 组成的计数器/译码器/驱动器/存储阵模块设计：按信号流分层与 3 轮 1D 质心列排序消除排间大 X 飞线交叉，逐颗优选 0°/180° 引脚朝向，按排间总线带宽自动预留 3.5~10 mm 纯空行间布线街道，并将退耦电容/上拉电阻强制放于 IC 左右端头（或双面板背面）严禁堵占引脚前方的水平总线跑道',
    tags: ['block', 'bus_bank', 'logic', 'array', 'routing_street', 'barycenter', 'sop', 'non_rect'],
    builtin_key: 'block.ic_bus_bank',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string', description: '模块 ID，如 T3-counter-bank' },
        refs: { type: 'array', items: { type: 'string' }, description: '块内全部 IC 与配套阻容位号' },
        rows: { type: 'number', description: '可选：强制排数（省略自动按 IC 数量选均衡排数）' },
        cols: { type: 'number', description: '可选：强制每排列数' },
        row_street_mm: { type: 'number', description: '可选：显式指定行间布线走廊净宽 mm（省略则按排间总线数自动计算 3.5~10 mm）' },
        col_gap_mm: { type: 'number', description: '可选：同排 IC 单元格列间距 mm，默认 1.4' },
        ic_rotation_deg: { type: 'number', enum: [0, 90, 180, 270], description: '可选：强制统一 IC 朝向角' },
        port_side_hints: {
          type: 'object',
          description: '可选：上下游模块端口方位提示 { north?: string[], south?: string[] }（支持末尾通配 *）',
        },
        allow_bottom_flip: { type: 'boolean', description: '双面板时额外产出背面退耦变体' },
        edge_preference: { type: 'string', enum: ['N', 'S', 'E', 'W'] },
      },
    },
    returns_spec: 'ModuleBlock（含自动行间布线走廊、离街退耦、多排/单排及可选背面退耦变体）',
  },
  {
    tool_id: 'block.passive_array',
    kind: 'block',
    category: 'block_synth',
    title: '无源链 / 阻容阵列成块器',
    summary: '按有序多行网格与单行条带两种变体排布无源滤波链/排阻/IO 组，供宏观搭积木自动择优',
    tags: ['block', 'passive', 'array', 'filter', 'resistor', 'capacitor', 'io'],
    builtin_key: 'block.passive_array',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        cols: { type: 'number', description: '可选：紧凑网格列数' },
        gap_mm: { type: 'number', description: '件间距 mm，默认 0.55' },
        edge_preference: { type: 'string', enum: ['N', 'S', 'E', 'W'] },
      },
    },
    returns_spec: 'ModuleBlock（含紧凑多行与单行条带 2 种变体）',
  },
  {
    tool_id: 'block.power_loop',
    kind: 'block',
    category: 'block_synth',
    title: '开关/LDO 功率热环直通成块器',
    summary: '按 VIN → 输入电容 → 主控/电感 → 输出电容 → VOUT 一字直通 + Micro 双候选生成紧凑电源块',
    tags: ['block', 'power', 'buck', 'ldo', 'hot_loop', 'thermal'],
    builtin_key: 'block.power_loop',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        anchor_ref: { type: 'string' },
        gap_mm: { type: 'number' },
        edge_preference: { type: 'string', enum: ['N', 'S', 'E', 'W'] },
      },
    },
    returns_spec: 'ModuleBlock（power 域 + heatWeight=0.8，含直通流与 Micro 双变体）',
  },
  {
    tool_id: 'block.edge_connector_bank',
    kind: 'block',
    category: 'block_synth',
    title: '板边接口 / 按键 / 指示灯成块器',
    summary: '沿指定板边（N/S/E/W）等距对齐连接器、按键或 LED，并带出贴边偏好约束',
    tags: ['block', 'connector', 'usb', 'button', 'edge', 'io'],
    builtin_key: 'block.edge_connector_bank',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        edge: { type: 'string', enum: ['N', 'S', 'E', 'W'], description: '贴齐板边方向，默认 S' },
        gap_mm: { type: 'number', description: '接口间距 mm，默认 1.2' },
      },
    },
    returns_spec: 'ModuleBlock（带 edgePreference 与真实贴边出线口）',
  },
  {
    tool_id: 'block.circular_array',
    kind: 'block',
    category: 'block_synth',
    title: '环形 / 圆弧径向阵列成块器（中空异形块）',
    summary:
      '沿圆周或圆弧径向排布单器件环形阵（如 LED1~LED16），圆心固定为局部 (0,0)、0° 指向 +X 并按逆时针递增，中心保持中空允许宏观搭积木内嵌其他模块或安装孔；若每级含多个跟随器件（如 LED+三极管+阻容径向同构单元），请用内联 script + blockBuilder.place / placeByPin 编写（注意 block_pack 块级刚体旋转仅支持 0/90/180/270°，非 90° 步进径向环必须在块内直接算好各件角度）',
    tags: ['block', 'circular', 'ring', 'led', 'radial', 'hollow', 'non_rect'],
    builtin_key: 'block.circular_array',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string', description: '拼块 ID，如 RING_LEDS' },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description: '待排布器件位号列表（内部按自然序 LED1, LED2, ... 排序依次落位）',
        },
        radius_mm: {
          type: 'number',
          description: '圆环半径 mm（相对局部原点 (0,0)）；省略时按最大器件外径自动估算最小无碰撞半径',
        },
        start_deg: {
          type: 'number',
          description:
            '起始角（度，数学极坐标：0°=+X 右，90°=+Y 上/12点，180°=-X 左，270°=-Y 下/6点）；正跨度逆时针、负跨度顺时针（如 12点顺时针满圆传 start_deg=90, end_deg=-270），默认 0',
        },
        end_deg: {
          type: 'number',
          description: '终止角（度，|end_deg - start_deg| === 360 时按闭合圆 N 等分不重叠首尾），默认 360',
        },
        inward: {
          type: 'boolean',
          description: '器件径向朝向：true（默认）rotationDeg = angle + 180°（朝向圆心）；false rotationDeg = angle（朝外）',
        },
      },
    },
    examples: [
      {
        title: '16 颗 LED 沿半径 36 mm 圆环从 12 点顺时针排布并朝向圆心',
        params: {
          block_id: 'RING_LEDS',
          refs: ['LED1', 'LED2', 'LED3', 'LED4'],
          radius_mm: 36,
          start_deg: 90,
          end_deg: -270,
          inward: true,
        },
      },
    ],
    notes:
      '几何约定：圆心=(0,0)，x = R*cos(ang), y = R*sin(ang)。block_pack 块级刚体旋转仅支持 0/90/180/270°，任意径向角度（如 22.5°）须在本工具或沙盒脚本内计算。',
    returns_spec: '中空异形 ModuleBlock（fillRatio 极低，中心区域不产生虚假碰撞）',
  },

  // ---- Stage 3: Routing, Tuning, Copper Pour, Silkscreen (kind = 'patch') ----
  {
    tool_id: 'route.rust_3d',
    kind: 'patch',
    category: 'routing',
    title: 'Rust 3D 体素多铜层真布线器（ROUTE3D）',
    summary: '调用 Rust eda-core 2-mil 3D 体素路由器，为指定网络列表在多铜层求解无碰撞导线与换层过孔，输出 PcbPatch',
    tags: ['route', 'rust', '3d', 'voxel', 'tracks', 'vias', 'copper'],
    builtin_key: 'route.rust_3d',
    params_schema: {
      type: 'object',
      required: ['nets'],
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '待布线网络名列表（自动按 P0→P5 电气优先级与 pcb-brief.yaml 排序；P0/P1 进入 Rust ≥100 保护通道）' },
        priority_nets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：显式置顶的最高优先级网络列表（顺序即优先序，直接进入 Rust priority≥150 保护通道，如 ["NFC_ANT","NFC_AC0","NFC_AC1"]）',
        },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description:
            '允许铜层（开放支持 2~8 层：1=Top, 2=Bottom, 15..20=Inner1..Inner6）；省略时自动从实板叠层读取全部启用可布铜层（默认保护专职内层 GND 平面，如 4 层 Top/GND/PWR/Bottom 自动启用 [1, 2, 16]）',
        },
        track_width_mm: {
          type: 'number',
          description:
            '默认信号线宽 mm（默认 0.15 mm = 6 mil，电源轨自动默认 0.30 mm）；注意：仅作用于未在 pcb-constraints.yaml 建专规的网络，若要强制覆写已有 net_rules（如降宽 GND/VDD 支路），请传 net_widths_mm',
        },
        clearance_mm: {
          type: 'number',
          description: '默认安全间距 mm（默认 0.15 mm）；若要覆写已有 net_rules 间距，请传 net_clearances_mm',
        },
        net_widths_mm: {
          type: 'object',
          description:
            '按网络名、前缀/后缀通配或 "*" 覆写线宽 mm（如 {"VDD_5V": 0.25, "GND": 0.20} 或 {"*": 0.15}），优先级高于 pcb-constraints.yaml net_rules；支路/拥塞段遇堵时可直接降宽重布；粗电源网在细间距焊盘端也会自动颈缩出线',
        },
        net_clearances_mm: {
          type: 'object',
          description: '按网络名、通配或 "*" 覆写安全间距 mm（如 {"GND": 0.15, "VDD_5V": 0.15}），优先级高于 pcb-constraints.yaml net_rules',
        },
        allow_vias: { type: 'boolean', description: '是否允许打过孔换层，默认 true' },
        via_hole_mm: { type: 'number', description: '默认过孔钻孔内径 mm（省略时继承 pcb-constraints.yaml 的 default_via_hole_mm 或默认 0.30；支持 0.10~3.00）' },
        via_diameter_mm: { type: 'number', description: '默认过孔外径 mm（省略时继承 default_via_diameter_mm 或默认 0.60；须 ≥ 内径 + 0.10 mm）' },
        net_via_holes_mm: { type: 'object', description: '按网络名或通配覆写过孔内径 mm（如 {"VBUS*": 0.40, "USB_*": 0.20}），优先级高于 pcb-constraints.yaml net_rules' },
        net_via_diameters_mm: { type: 'object', description: '按网络名或通配覆写过孔外径 mm（如 {"VBUS*": 0.80, "USB_*": 0.35}），优先级高于 pcb-constraints.yaml net_rules' },
        lock_tracks: { type: 'boolean', description: '是否为关键网导线加锁，默认 false' },
        timeout_ms: { type: 'number', description: '单次路由超时毫秒数（默认 45000，范围 5000~90000）' },
        incremental: {
          type: 'boolean',
          description: '是否开启增量布线（默认 true）：自动识别实板上已继承的块内铜皮与既有过孔，跳过已连通的块内网，仅补跨块未连走廊',
        },
        corner_style: {
          type: 'string',
          enum: ['chamfer45', 'bezier', 'none'],
          description:
            '布线后自动平滑拐角风格：chamfer45（默认，自动将残留 90° 直角切 45° 安全倒角并消除微台阶）、bezier（二次贝塞尔曲线平滑，将 90°/135° 拐角转为丝滑切向连续弧线，严格避障）、none（保持原始折线）',
        },
        chamfer_mm: {
          type: 'number',
          description: 'corner_style="chamfer45" 时的 45° 倒角尺寸 mm（默认 0.45，范围 0.15~1.20）',
        },
        bezier_radius_mm: {
          type: 'number',
          description: 'corner_style="bezier" 时的贝塞尔拐角切距 mm（默认 0.60，范围 0.18~1.80）',
        },
        bezier_segments: {
          type: 'number',
          description: 'corner_style="bezier" 时每个拐角的平滑弦段数（默认 6，范围 3~12）',
        },
      },
    },
    returns_spec:
      'PcbPatch（addTracks + addVias，已自动执行拐角平滑）、already_routed_nets 已连通跳过清单、routing_priority_plan（P0→P5 多实例分组布线优先级队列）、net_widths_mm / net_clearances_mm / net_vias_mm 生效规格、unresolved 未布通明细及 routing_hints 调宽/铺铜建议',
  },
  {
    tool_id: 'via.resize',
    kind: 'patch',
    category: 'routing',
    title: '实板过孔内外径批量修改器（支持按网络/通配/全板 + 原子撤销）',
    summary: '按网络名/通配模式、图元 ID 或全板批量调整实板已有过孔的钻孔内径（hole_mm）与外径（diameter_mm），自动核验焊环底线、保护锁定过孔并支持无损撤销',
    tags: ['via', 'resize', 'hole', 'diameter', 'drill', 'copper', 'jlc'],
    builtin_key: 'via.resize',
    params_schema: {
      type: 'object',
      properties: {
        nets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：待修改过孔的网络名或通配列表（如 ["VBUS*", "VCC_5V"]）；与 via_ids 均省略时默认匹配全板过孔',
        },
        via_ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：精确指定待修改的过孔图元 primitiveId 列表',
        },
        via_hole_mm: {
          type: 'number',
          description: '目标过孔钻孔内径 mm（0.10~3.00，如 JLC 2层标准 0.30、4/6/8层紧凑 0.20、极限 0.15；省略时按 pcb-constraints.yaml 自动解析）',
        },
        via_diameter_mm: {
          type: 'number',
          description: '目标过孔外径 mm（0.20~4.00，须 ≥ 内径 + 0.10 mm；如 0.60 / 0.50 / 0.40 / 0.35 / 0.25）',
        },
        net_via_holes_mm: {
          type: 'object',
          description: '可选：按网络名或通配分别指定钻孔内径 mm（如 {"VBUS*": 0.40, "*": 0.20}）',
        },
        net_via_diameters_mm: {
          type: 'object',
          description: '可选：按网络名或通配分别指定外径 mm（如 {"VBUS*": 0.80, "*": 0.35}）',
        },
        rebuild_copper: {
          type: 'boolean',
          description: '改完后是否自动重建铺铜（当实板已有铺铜时默认 true）',
        },
      },
    },
    returns_spec: 'PcbPatch（modifyVias[]，含改前/改后规格统计与原子撤销点）',
  },
  {
    tool_id: 'route.gloss_tracks',
    kind: 'patch',
    category: 'routing',
    title: '实板走线自动平滑与 DFM 精修（自动 45° 倒角 / 贝塞尔曲线平滑 + 消微台阶 + 清死线头）',
    summary: '按网络/通配/区域对实板已有走线做严格碰撞校验后的自动平滑精修：支持自动 45° 倒角（chamfer45）或二次贝塞尔曲线平滑（bezier），同步拉平微台阶/Z 字抖动、避开两脚贴片盘中禁区并清理冗余重复线与悬空死线头，原子落盘可撤销',
    tags: ['route', 'gloss', 'smooth', 'bezier', 'curve', 'chamfer', 'miter', 'dfm', '90deg', 'jog', 'stub', 'cleanup'],
    builtin_key: 'route.gloss_tracks',
    params_schema: {
      type: 'object',
      properties: {
        nets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：待精修的网络名或通配列表（如 ["MIN_T_Q1", "SET_*"]）；省略则扫描全板信号走线',
        },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description: '可选：限定铜层 ID（如 [1] 或 [1, 2]）',
        },
        region_mm: {
          type: 'object',
          description: '可选：局部精修区域 { min_x, min_y, max_x, max_y }（mm）',
        },
        corner_style: {
          type: 'string',
          enum: ['chamfer45', 'bezier'],
          description: '拐角平滑模式：chamfer45（默认，90° 自动切 45° 安全倒角）或 bezier（二次贝塞尔曲线平滑，90°/135° 拐角转为丝滑切向连续弧线，支持幂等重跑）',
        },
        chamfer_mm: {
          type: 'number',
          description: 'corner_style="chamfer45" 时的 45° 倒角尺寸 mm（默认 0.45，范围 0.15~1.20）',
        },
        bezier_radius_mm: {
          type: 'number',
          description: 'corner_style="bezier" 时的贝塞尔拐角切距 mm（默认 0.60，范围 0.18~1.80）',
        },
        bezier_segments: {
          type: 'number',
          description: 'corner_style="bezier" 时每个 90° 拐角的切向平滑段数（默认 6，范围 3~12；135° 拐角自动适配约 2/3 段数）',
        },
        max_jog_mm: {
          type: 'number',
          description: '自动拉平微台阶/短竖段上限 mm（默认 0.28，范围 0.05~0.60）',
        },
        clearance_mm: {
          type: 'number',
          description: '精修替换段必须满足的最小异网间距 mm（默认 0.15）',
        },
        remove_dangling_stubs: {
          type: 'boolean',
          description: '是否清理无焊盘/无过孔悬空死线头（默认 true）',
        },
      },
    },
    returns_spec: 'PcbPatch（deleteTrackIds + addTracks）与精修统计（corner_style / 倒角或曲线数 / 消台阶数 / 清死线头数）',
  },
  {
    tool_id: 'route.ripup_nets',
    kind: 'patch',
    category: 'routing',
    title: '按网络/局部区域精准拆线回飞线（原子可撤销 + 护锁）',
    summary: '一键拆除指定网络（支持通配符）或指定矩形区域内的既有走线与过孔，安全回退为飞线以便重排布线顺序，严格避开人工锁并自动生成可撤销检查点，取代手写 cli_script 删线',
    tags: ['route', 'ripup', 'unroute', 'delete', 'reroute', 'cleanup'],
    builtin_key: 'route.ripup_nets',
    params_schema: {
      type: 'object',
      required: ['nets'],
      properties: {
        allow_global_regression: { type: 'boolean', description: '仅在明确需要分步拆线且已有恢复计划时允许临时增加整板非地未通数。默认拦截，优先联合重布。' },
        nets: {
          type: 'array',
          items: { type: 'string' },
          description: '必填：待拆除走线的网络名或通配列表（如 ["MIN_U_Q3", "MIN_T_Q1"]）',
        },
        region_mm: {
          type: 'object',
          description: '可选：仅拆除与该矩形区域 { min_x, min_y, max_x, max_y }（mm）相交的铜皮',
        },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description: '可选：仅拆除指定铜层上的走线（如 [1]）',
        },
        include_vias: {
          type: 'boolean',
          description: '是否同步拆除匹配网络的过孔（未指定 layers 时默认 true；限定单层时默认 false）',
        },
      },
    },
    returns_spec: 'PcbPatch（deleteTrackIds + deleteViaIds）与按网络拆除明细',
  },
  {
    tool_id: 'via.nudge_off_pad',
    kind: 'patch',
    category: 'routing',
    title: '擦边盘中孔/贴钻孔过孔安全推离并自动重连（DFM 防盘中孔与防破孔）',
    summary: '扫描压在/紧贴 SMD 焊盘或过近机械钻孔/槽孔/安装孔（如 Type-C 外壳槽孔、PTH 通孔、NPTH 定位孔，同网亦须避让防破孔）的过孔，在安全空位内微挪过孔并按“先建过孔后接走线”顺序原子重连所有相连走线（0 飞线、0 盘中孔、0 孔壁破孔风险）',
    tags: ['via', 'nudge', 'pad', 'drill', 'slot', 'pth', 'dfm', 'via-in-pad', 'clearance'],
    builtin_key: 'via.nudge_off_pad',
    params_schema: {
      type: 'object',
      properties: {
        nets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：待检查/推离过孔的网络名或通配列表；省略则扫描全板过孔',
        },
        via_ids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：精确指定待微挪的过孔 primitiveId 列表',
        },
        min_pad_clearance_mm: {
          type: 'number',
          description: '过孔外缘到任意焊盘边缘的最小目标净距 mm（默认 0.15，凡小于该值或压焊盘的过孔均会尝试推离）',
        },
        max_shift_mm: {
          type: 'number',
          description: '最大允许推离半径 mm（默认 1.20，范围 0.25~2.50）',
        },
        clearance_mm: {
          type: 'number',
          description: '新过孔位及重连走线须满足的异网最小净距 mm（默认 0.15）',
        },
      },
    },
    returns_spec: 'PcbPatch（deleteViaIds + deleteTrackIds + addVias + addTracks）与推离/跳过明细',
  },
  {
    tool_id: 'via.add',
    kind: 'patch',
    category: 'routing',
    title: '精准补放单个/批量过孔（自动避障微移 + 可选焊盘短桥 + 自动重铺铜）',
    summary: '按坐标 (x_mm, y_mm) 或锚定焊盘 (ref, pin) 精准补放 1~N 颗过孔，内置焊盘/异网/安装孔/挖槽净距校验、可选自动就近避让与 0/45/90° 短出线桥，按“先建过孔后接走线”原子写入并在有铺铜时自动重建铺铜',
    tags: ['via', 'add', 'place', 'fanout', 'stitch', 'gnd', 'copper', 'bridge'],
    builtin_key: 'via.add',
    params_schema: {
      type: 'object',
      properties: {
        vias: {
          type: 'array',
          description: '批量过孔列表（单孔也可直接在顶层传 net + x_mm/y_mm 或 ref/pin）',
          items: {
            type: 'object',
            properties: {
              net: { type: 'string', description: '过孔网络名（省略则取顶层 net 或锚定焊盘网络）' },
              x_mm: { type: 'number', description: '目标 X 坐标 mm（传 ref/pin 时可省略自动在焊盘旁择优找位）' },
              y_mm: { type: 'number', description: '目标 Y 坐标 mm' },
              ref: { type: 'string', description: '可选：锚定器件位号（如 C10 / R7），自动从该焊盘拉短桥到过孔心' },
              pin: { type: 'string', description: '可选：锚定焊盘脚号（省略时按 net 自动匹配该器件对应脚）' },
              hole_mm: { type: 'number', description: '钻孔内径 mm（省略按 pcb-constraints 规则，2层默认 0.30）' },
              diameter_mm: { type: 'number', description: '过孔外径 mm（须 ≥ hole_mm + 0.10，2层默认 0.60）' },
              bridge_from_pad: { type: 'boolean', description: '是否从锚定焊盘自动拉一条无碰撞 0/45/90° 短桥连到过孔中心（传 ref 时默认 true）' },
              bridge_width_mm: { type: 'number', description: '短桥线宽 mm（GND 默认 0.25，其他按网络规则 0.15~0.40）' },
              bridge_layer: { type: 'number', description: '短桥所在铜层（默认跟焊盘同层 1 或 2）' },
              auto_nudge_mm: { type: 'number', description: '坐标略擦障碍时的最大自动避让搜索半径 mm（传坐标默认 0.8，仅传 ref 默认 2.0，传 0 禁微移）' },
            },
          },
        },
        net: { type: 'string', description: '单孔简写或批量默认网络名（如 GND / VCC_3V3）' },
        x_mm: { type: 'number', description: '单孔简写：目标 X 坐标 mm' },
        y_mm: { type: 'number', description: '单孔简写：目标 Y 坐标 mm' },
        ref: { type: 'string', description: '单孔简写：锚定器件位号' },
        pin: { type: 'string', description: '单孔简写：锚定焊盘脚号' },
        hole_mm: { type: 'number', description: '默认过孔钻孔内径 mm' },
        diameter_mm: { type: 'number', description: '默认过孔外径 mm' },
        bridge_from_pad: { type: 'boolean', description: '是否默认从锚定焊盘拉短桥到过孔中心' },
        bridge_width_mm: { type: 'number', description: '默认短桥线宽 mm' },
        min_pad_clearance_mm: { type: 'number', description: '过孔外缘到任意焊盘最小净距 mm（默认 0.15，防盘中孔）' },
        clearance_mm: { type: 'number', description: '过孔及短桥到异网铜/过孔/挖槽最小净距 mm（默认 0.15）' },
        auto_nudge_mm: { type: 'number', description: '默认自动避让搜索半径 mm（默认 0.8）' },
        allow_via_in_pad: { type: 'boolean', description: '是否允许同网盘中孔（仅 6/8 层树脂塞孔工艺开启，默认 false）' },
        rebuild_copper: { type: 'boolean', description: '是否在补孔后重建全板铺铜（板上已有铺铜时默认 true）' },
      },
    },
    returns_spec: 'PcbPatch（addVias + 可选 addTracks + rebuildCopper）与落孔/跳过明细',
  },
  {
    tool_id: 'via.stitch_gnd',
    kind: 'patch',
    category: 'pour',
    title: '铺铜后 GND 孤岛一键自动缝合过孔 + 短桥 + 重建铺铜',
    summary: '专门收尾 2/4/6/8 层板铺铜后残余的少数 GND（或指定地网）孤岛飞线：自动读取实板未连通飞线焊盘（或指定 refs/pads），在焊盘旁安全空位（优先落入对侧开阔铺铜区）打缝合过孔并拉 0/45/90° 短桥（邻近孤岛焊盘自动共用同孔），最后原子重建全板铺铜一步清零',
    tags: ['via', 'stitch', 'gnd', 'island', 'pour', 'ground', 'ratline', 'copper'],
    builtin_key: 'via.stitch_gnd',
    params_schema: {
      type: 'object',
      properties: {
        net: { type: 'string', description: '目标地网名，默认 GND（也可填 AGND / PGND / GND_BAT）' },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：显式指定待缝合的器件位号列表（如 ["C10","R2","R7"]）；省略时自动读取实板 ratlines 识别所有未连通 GND 孤岛焊盘',
        },
        pads: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：显式指定 "Ref.Pin" 列表（如 ["C10.2","R7.2"]）',
        },
        hole_mm: { type: 'number', description: '过孔钻孔内径 mm（省略按 pcb-constraints 规则，2层默认 0.30）' },
        diameter_mm: { type: 'number', description: '过孔外径 mm（省略按 pcb-constraints 规则，2层默认 0.60）' },
        bridge_width_mm: { type: 'number', description: '焊盘到缝合过孔短桥线宽 mm（默认 0.25）' },
        max_offset_mm: { type: 'number', description: '焊盘周边搜索合规过孔位的最大半径 mm（默认 2.5，范围 0.6~5.0）' },
        share_via_radius_mm: { type: 'number', description: '相邻孤岛焊盘复用同批已放缝合过孔的最大桥接半径 mm（默认 1.8）' },
        min_pad_clearance_mm: { type: 'number', description: '防盘中孔焊盘最小净距 mm（默认 0.15）' },
        clearance_mm: { type: 'number', description: '异网走线/过孔/挖槽最小净距 mm（默认 0.15）' },
        max_vias: { type: 'number', description: '单次最多新增缝合过孔数量上限（默认 24）' },
        rebuild_copper: { type: 'boolean', description: '是否在打孔后自动重建全板铺铜（默认 true）' },
      },
    },
    returns_spec: 'PcbPatch（addVias + addTracks + rebuildCopper: true）与每个孤岛焊盘缝合/复用/跳过明细',
  },
  {
    tool_id: 'route.bus_plan',
    kind: 'patch',
    category: 'routing',
    title: 'Rust 多层并行总线拓扑规划器（BUS_PLAN）',
    summary: '唤醒 Rust eda-core BUS_PLAN 引擎，对平行总线通道做最少交叉与最少过孔分层规划，返回拓扑与走廊/过孔建议',
    tags: ['route', 'bus', 'parallel', 'rust', 'topology', 'layers'],
    builtin_key: 'route.bus_plan',
    params_schema: {
      type: 'object',
      required: ['request'],
      properties: {
        request: {
          type: 'object',
          required: ['frame', 'lanes', 'availableLayers', 'laneWidthNm', 'clearanceNm', 'viaDiameterNm', 'viaHoleNm', 'viaGapNm'],
          properties: {
            frame: {
              type: 'object',
              description: 'BusPlanFrameInput（{ originNm: { xNm, yNm }, uAxis: { x, y }, vAxis: { x, y }, startUNm, endUNm, minVNm, maxVNm }）',
            },
            lanes: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'net', 'startRank', 'endRank', 'startLayer', 'endLayer'],
                properties: {
                  id: { type: 'string' },
                  net: { type: 'string' },
                  startRank: { type: 'number' },
                  endRank: { type: 'number' },
                  startLayer: { type: 'number' },
                  endLayer: { type: 'number' },
                },
              },
            },
            availableLayers: { type: 'array', items: { type: 'number' }, description: '可用信号层号列表（支持 2~8 层，如 [1, 2] 或 [1, 2, 16, 17]）' },
            laneWidthNm: { type: 'number', description: '线宽 nm（如 150000 = 0.15mm）' },
            clearanceNm: { type: 'number', description: '线间距 nm（如 150000 = 0.15mm）' },
            viaDiameterNm: { type: 'number', description: '过孔外径 nm（如 600000 = 0.6mm）' },
            viaHoleNm: { type: 'number', description: '过孔钻孔 nm（如 300000 = 0.3mm）' },
            viaGapNm: { type: 'number', description: '过孔间距 nm（如 250000 = 0.25mm）' },
          },
        },
      },
    },
    returns_spec: 'BusPlanResultOutput + 可落盘的过孔摘要（无新增过孔时返回 analyze 诊断）',
  },
  {
    tool_id: 'route.tune_single',
    kind: 'patch',
    category: 'tuning',
    title: 'Rust 单端信号蛇形等长器（TUNE_SINGLE）',
    summary: '唤醒 Rust eda-core TUNE_SINGLE 在指定区域内对单端高速线（如时钟/数据）绕等长，直接吐出 PcbPatch.addTracks',
    tags: ['tune', 'length_match', 'serpentine', 'clock', 'rust', 'single'],
    builtin_key: 'route.tune_single',
    params_schema: {
      type: 'object',
      required: ['request'],
      properties: {
        request: {
          type: 'object',
          required: ['net', 'zone', 'start', 'end', 'targetLenNm', 'tolNm'],
          properties: {
            net: { type: 'string' },
            zone: {
              type: 'object',
              required: ['minXNm', 'minYNm', 'maxXNm', 'maxYNm', 'layer', 'widthNm', 'clearanceNm'],
              description: 'TuningZoneInput（minXNm, minYNm, maxXNm, maxYNm, layer, widthNm, clearanceNm, pitchNm?, style?）',
            },
            start: { type: 'object', required: ['xNm', 'yNm'], description: '起点 { xNm, yNm }' },
            end: { type: 'object', required: ['xNm', 'yNm'], description: '终点 { xNm, yNm }' },
            targetLenNm: { type: 'number', description: '目标总长 nm' },
            tolNm: { type: 'number', description: '允许误差 nm' },
          },
        },
      },
    },
    returns_spec: 'PcbPatch（addTracks 蛇形等长折线）与实测线长/精度指标',
  },
  {
    tool_id: 'route.tune_diff_pair',
    kind: 'patch',
    category: 'tuning',
    title: 'Rust 差分对等长与相位匹配器（TUNE_DIFF）',
    summary: '唤醒 Rust eda-core TUNE_DIFF 对 USB/MIPI/以太网差分对做严格耦合等长与相位补偿，输出 PcbPatch.addTracks',
    tags: ['tune', 'diff_pair', 'usb', 'length_match', 'phase', 'rust'],
    builtin_key: 'route.tune_diff_pair',
    params_schema: {
      type: 'object',
      required: ['request'],
      properties: {
        request: {
          type: 'object',
          required: ['pairName', 'posNet', 'negNet', 'zone', 'posStart', 'posEnd', 'negStart', 'negEnd', 'targetLenNm', 'tolNm', 'maxSkewMm', 'minEdgeGapMm', 'maxEdgeGapMm', 'minParallelRatio'],
          properties: {
            pairName: { type: 'string' },
            posNet: { type: 'string' },
            negNet: { type: 'string' },
            zone: { type: 'object', description: 'TuningZoneInput（minXNm, minYNm, maxXNm, maxYNm, layer, widthNm, clearanceNm）' },
            posStart: { type: 'object', required: ['xNm', 'yNm'] },
            posEnd: { type: 'object', required: ['xNm', 'yNm'] },
            negStart: { type: 'object', required: ['xNm', 'yNm'] },
            negEnd: { type: 'object', required: ['xNm', 'yNm'] },
            targetLenNm: { type: 'number' },
            tolNm: { type: 'number' },
            maxSkewMm: { type: 'number' },
            minEdgeGapMm: { type: 'number' },
            maxEdgeGapMm: { type: 'number' },
            minParallelRatio: { type: 'number', description: '最小耦合平行率 0~1' },
          },
        },
      },
    },
    returns_spec: 'PcbPatch（正/负两根差分蛇形线 addTracks）与耦合率/偏斜指标',
  },
  {
    tool_id: 'route.tune_bus',
    kind: 'patch',
    category: 'tuning',
    title: 'Rust 多线组飞秒级叠层等时调谐器（TUNE_BUS）',
    summary: '唤醒 Rust eda-core TUNE_BUS（支持嘉立创 jlc_2l / jlc_4l_7628 / jlc_4l_3313 / jlc_6l_3313 叠层预设）做组内等时调谐',
    tags: ['tune', 'bus', 'skew', 'delay', 'stackup', 'jlcpcb', 'rust'],
    builtin_key: 'route.tune_bus',
    params_schema: {
      type: 'object',
      required: ['request'],
      properties: {
        request: {
          type: 'object',
          required: ['groupName', 'lanes', 'regions', 'target', 'interLaneClearanceNm', 'obstacleClearanceNm'],
          properties: {
            groupName: { type: 'string' },
            stackupPreset: { type: 'string', enum: ['jlc_2l', 'jlc_4l_7628', 'jlc_4l_3313', 'jlc_6l_3313'] },
            interLaneClearanceNm: { type: 'number', description: '同组相邻通道最小间距 nm' },
            obstacleClearanceNm: { type: 'number', description: '避障最小间距 nm' },
            target: { type: 'object', description: '目标等时/等长规格（{ mode, targetPs? | targetLenNm?, tolPs? | tolNm? }）' },
            regions: { type: 'array', items: { type: 'object' }, description: '可用蛇形绕线区数组' },
            lanes: { type: 'array', items: { type: 'object' }, description: '各通道起点/终点/基线延迟数组' },
          },
        },
      },
    },
    returns_spec: 'PcbPatch（全部总线通道调谐后的 addTracks）与最大组内偏斜 maxGroupSkewFs',
  },
  {
    tool_id: 'pour.gnd_plane',
    kind: 'patch',
    category: 'pour',
    title: '全板 / 区域地平面动态铺铜生成器',
    summary: '按当前板框内缩安全边距生成实心动态铺铜（默认 Bottom L2 GND，可选 Top/内层）并触发全板重铺，输出 PcbPatch',
    tags: ['pour', 'copper', 'gnd', 'plane', 'ground', 'rebuild'],
    builtin_key: 'pour.gnd_plane',
    params_schema: {
      type: 'object',
      properties: {
        net: { type: 'string', description: '铺铜网络名，默认 GND' },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description: '铺铜层列表（2~8 层：1=Top, 2=Bottom, 15..20=Inner1..Inner6）；省略时 2 层板默认 [2]，4~8 层板默认铺内层 GND 平面（如 [15]），避免过早封死外层走线',
        },
        inset_mm: { type: 'number', description: '相对板框内缩距离 mm，默认 0.5' },
        fill_method: { type: 'string', enum: ['solid', 'grid'] },
      },
    },
    returns_spec: 'PcbPatch（addPours + rebuildCopper: true）',
  },
  {
    tool_id: 'coil.planar_spiral',
    kind: 'patch',
    category: 'routing',
    title: 'PCB 平面螺旋线圈生成器（NFC 13.56MHz / Qi 无线充电 / RFID / 平面电感）',
    summary:
      '一键生成矩形/圆角矩形/跑道/圆形/椭圆/六角/八角平面螺旋 PCB 线圈，支持 1~8 层同向增磁串联（Series-Aiding）、单层自动背面回桥与防短路错位过孔、Qi 大电流多过孔并联、3D Neumann 局部电感精确求解、按目标电感或 NFC 芯片内部电容 C_chip 自动寻匝、全层禁铺铜防涡流区域（addRegions）及高清预览图 PNG',
    tags: [
      'coil',
      'nfc',
      'qi',
      'wpc',
      'wireless',
      'charging',
      'rfid',
      'inductor',
      'spiral',
      'antenna',
      '13.56mhz',
      'planar',
      'keepout',
      '线圈',
      '无线充电',
      '天线',
      '平面电感',
    ],
    builtin_key: 'coil.planar_spiral',
    script_source: PLANAR_COIL_SANDBOX_RECIPE_JS,
    params_schema: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['nfc_13m56', 'qi_rx', 'wireless_charging_rx', 'qi_tx', 'wireless_charging_tx', 'rfid_125khz', 'custom'],
          description:
            '工程预设：nfc_13m56（13.56MHz NFC 圆角矩形天线，目标≈2.0µH）、qi_rx / wireless_charging_rx（Qi 无线充接收圆盘双层线圈，目标≈10µH）、qi_tx / wireless_charging_tx（WPC A11 发射圆盘双层线圈，目标≈6.3µH）、rfid_125khz（125kHz 密绕线圈）、custom',
        },
        shape: {
          type: 'string',
          enum: ['rect', 'rounded_rect', 'racetrack', 'circle', 'ellipse', 'octagon', 'hexagon'],
          description: '线圈几何形状（NFC 常用 rounded_rect/rect/octagon；Qi 无线充电常用 circle/racetrack/ellipse）',
        },
        net: { type: 'string', description: '线圈归属网络名（省略时优先继承 connect_start_pad 网络，否则按预设如 NFC_ANT / WPC_COIL）' },
        center_x_mm: { type: 'number', description: '线圈中心 X 坐标 mm（省略时默认当前板框中心）' },
        center_y_mm: { type: 'number', description: '线圈中心 Y 坐标 mm（省略时默认当前板框中心）' },
        outer_width_mm: { type: 'number', description: '外框总宽 mm（如 NFC 40、Qi Tx 43）' },
        outer_height_mm: { type: 'number', description: '外框总高 mm（circle 时与 outer_width_mm 相等）' },
        outer_diameter_mm: { type: 'number', description: '外径简写 mm（同时设置 outer_width_mm 与 outer_height_mm）' },
        corner_radius_mm: { type: 'number', description: '圆角半径 mm（rounded_rect 有效；racetrack 自动取短边一半）' },
        corner_style: { type: 'string', enum: ['chamfer', 'arc', 'sharp'], description: 'rect 拐角风格，默认 chamfer（45° 倒角）' },
        turns: { type: 'number', description: '每层匝数（省略时自动根据 target_inductance_uh 或 chip_capacitance_pf 寻优）' },
        target_inductance_uh: { type: 'number', description: '目标总电感 µH（省略 turns 时自动寻匝，如 NFC 2.0、Qi A11 6.3、Qi Rx 10.0）' },
        chip_capacitance_pf: {
          type: 'number',
          description: 'NFC/RFID 标签芯片内部调谐电容 C_chip (pF)，如 ST25DV=28.5、NTAG213=50、NT3H2111=23.5、MIFARE=17；传入且省 turns 时自动计入线圈寄生电容求解谐振匝数',
        },
        external_capacitance_pf: { type: 'number', description: '额外外部并联电容 pF（配合 chip_capacitance_pf 使用，默认 0）' },
        freq_mhz: { type: 'number', description: '工作/谐振频率 MHz（NFC 默认 13.56；Qi Rx 默认 0.15；Qi Tx/RFID 默认 0.125）' },
        track_width_mm: { type: 'number', description: '铜线宽 mm（NFC 常用 0.3~0.6；Qi 无线充常用 0.5~1.0）' },
        track_spacing_mm: { type: 'number', description: '相邻匝边到边间距 mm（常用 0.2~0.4）' },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description: '串联增磁铜层序列表，如 [1]（单层+背面回桥）、[1, 2]（双层同向串联）、[1, 15, 16, 2]（4层同向串联，自动在空心区/外圈错位落过孔防通孔短路）',
        },
        bridge_layer: { type: 'number', description: '单层/奇数层线圈的背面回桥铜层（默认顶层线圈走底层 2，底层线圈走顶层 1）' },
        return_bridge: { type: 'boolean', description: '奇数层线圈是否自动从中心打孔拉直线回桥到馈电口 T2（默认 true；芯片放在线圈正中时可设 false）' },
        feed_side: { type: 'string', enum: ['S', 'N', 'E', 'W'], description: '双端口 T1/T2 馈电开口朝向，默认 S（下边）' },
        rotation_deg: { type: 'number', description: '可选：任意逆时针旋转角度（度，覆盖 feed_side）' },
        terminal_spacing_mm: { type: 'number', description: '馈电口 T1/T2 中心距 mm' },
        lead_length_mm: { type: 'number', description: '馈电端伸出外圈的直引线长度 mm（默认 1.5）' },
        via_hole_mm: { type: 'number', description: '换层过孔钻孔内径 mm（默认 0.30）' },
        via_diameter_mm: { type: 'number', description: '换层过孔外径 mm（默认 0.60）' },
        via_count: { type: 'number', description: '每处换层并联过孔数（1~4；NFC 默认 1，Qi 无线充默认 2~3 以承载 1A+ 大电流）' },
        copper_oz: { type: 'number', description: '外层铜厚 oz（默认 1.0；Qi 无线充可设 2.0）' },
        board_thickness_mm: { type: 'number', description: '板厚 mm（默认 1.6，用于精确 3D 层间互感 k 与层间寄生电容估算）' },
        add_keepout: { type: 'boolean', description: '是否自动创建全层禁铺铜/禁内电层区域 addRegions([6,7,8]) 防止铺地铜产生涡流，默认 true' },
        keepout_margin_mm: { type: 'number', description: '禁铺铜区相对线圈外缘外扩净距 mm（NFC 默认 2.0，Qi 默认 1.5）' },
        lock_tracks: { type: 'boolean', description: '是否锁定生成的线圈走线，默认 false' },
        connect_start_pad: {
          type: 'object',
          properties: { ref: { type: 'string' }, pin: { type: 'string' } },
          description: '可选：起点连接焊盘 { ref, pin }，用于自动朝向对齐、继承网络名并检测异网短路风险',
        },
        connect_end_pad: {
          type: 'object',
          properties: { ref: { type: 'string' }, pin: { type: 'string' } },
          description: '可选：终点连接焊盘 { ref, pin }，用于自动检测异网直流短路风险',
        },
      },
    },
    examples: [
      {
        title: '13.56 MHz NFC 圆角矩形天线（自动寻匝命中 2.0 µH + 全层禁铺铜）',
        params: {
          preset: 'nfc_13m56',
          shape: 'rounded_rect',
          outer_width_mm: 42,
          outer_height_mm: 28,
          corner_radius_mm: 3.0,
          target_inductance_uh: 2.0,
          layers: [1],
          feed_side: 'S',
        },
      },
      {
        title: 'ST25DV 无源 NFC 标签（按芯片 28.5 pF 内部电容自动求解 13.56 MHz 谐振匝数）',
        params: {
          preset: 'nfc_13m56',
          shape: 'rounded_rect',
          outer_width_mm: 35,
          outer_height_mm: 25,
          chip_capacitance_pf: 28.5,
          layers: [1, 2],
        },
      },
      {
        title: 'Qi 无线充电发射圆盘双层线圈（WPC A11 风格 43mm OD · 6.3 µH · 3 孔并联）',
        params: {
          preset: 'qi_tx',
          shape: 'circle',
          outer_diameter_mm: 43,
          target_inductance_uh: 6.3,
          track_width_mm: 0.8,
          track_spacing_mm: 0.25,
          layers: [1, 2],
          via_count: 3,
          copper_oz: 2,
        },
      },
    ],
    notes:
      '核心物理铁律：1) 多层线圈必须保持各层电流环绕方向一致（CCW 入 + CCW 出 = 同向增磁 M>0）；2) 线圈本体与中心孔径上下所有铜层严禁铺地铜/内电层（默认已自动生成 addRegions([6,7,8]) 禁铺铜区防涡流）；3) 平面铜线圈在直流下为单导体，若原理图两端网络名不同需通过 2 脚线圈封装、0Ω/Net-Tie 或对称中点串容过渡避免 DRC 短路；4) 可传 include_source=true 查看沙盒自定义线圈教学范例。',
    returns_spec:
      'PcbPatch（addVias + addTracks + addRegions 禁铺铜区 + 可选 rebuildCopper）+ 精确 3D Neumann 电磁报告（L/Rdc/Rac/Q/Cp/f_SRF/Cres/IPC-2152 载流）+ 双端口 T1/T2 坐标 + 碰撞审计 + 高清预览 PNG',
  },
  {
    tool_id: 'silk.auto_designators',
    kind: 'patch',
    category: 'silkscreen',
    title: '工业级位号丝印分面自动摆位器（仅 0°/90° · 底层镜像 · 防压盘）',
    summary: '按 Top/Bottom 分面独立避让露铜焊盘、通孔/安装孔、大过孔与板边，统一居中对齐与 0°/90° 阅读方向、底层自动保持嘉立创原生正面阅读（Layer 4 传 mirror=false 防双重反字）、同排阻容对齐、高密自动降档至 0.80/0.15mm 及邻域腾挪，放不下默认转装配层；自动附双面丝印专图 PNG',
    tags: ['silkscreen', 'designator', 'ref', 'tidy', 'dfm', 'assembly'],
    builtin_key: 'silk.auto_designators',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可选：仅整理指定位号，省略则全板整理' },
        sides: { type: 'string', enum: ['top', 'bottom', 'both'], description: '整理面别，默认 both' },
        font_size_mm: { type: 'number', description: '常规位号字高 mm，默认 1.0（大 IC/接插件自动提至 1.2）' },
        min_font_size_mm: { type: 'number', description: '高密降档最小字高 mm，默认 0.80（嘉立创底线）' },
        line_width_mm: { type: 'number', description: '笔画线宽 mm，默认 0.15（嘉立创 ssl_w 底线）' },
        offset_mm: { type: 'number', description: '位号距封装边缘初始偏移 mm，默认 0.42' },
        pad_clearance_mm: { type: 'number', description: '距焊盘/孔硬净距 mm，默认 0.18' },
        ic_center: { type: 'string', enum: ['prefer', 'fallback', 'never'], description: '大 IC 居中放位号策略，默认 prefer' },
        overflow_policy: { type: 'string', enum: ['move_to_assembly', 'inside_body', 'hide'], description: '极密区放不下时的降级策略，默认 move_to_assembly（移至装配层，丝印层保持洁净）' },
      },
    },
    returns_spec: 'PcbPatch（moveDesignators）+ 分项统计 + 溢出清单 + 双面高对比丝印预览图 PNG',
  },
  {
    tool_id: 'silk.auto_annotations',
    kind: 'patch',
    category: 'silkscreen',
    title: '语义丝印标注自动规划器（排针引脚 / 按键 LED / 极性 / 板级铭牌）',
    summary: '结合实板网表与 pcb-brief.yaml 自动为排针/调试口生成精简引脚标注（5V/GND/TX/RX/DIO/CLK）、电源极性与按键/LED 说明，并在最大空白区自动排布板名与版本号铭牌（可选反相白底条）；自动附双面丝印专图 PNG',
    tags: ['silkscreen', 'annotation', 'pinout', 'header', 'nameplate', 'polarity', 'reverse'],
    builtin_key: 'silk.auto_annotations',
    params_schema: {
      type: 'object',
      properties: {
        include_pin_labels: { type: 'boolean', description: '是否为排针/调试口自动生成引脚标注，默认 true' },
        include_interactive_labels: { type: 'boolean', description: '是否为按键/LED 自动生成功能标注，默认 true' },
        include_nameplate: { type: 'boolean', description: '是否在最大空白区自动排布板名+版本号铭牌，默认 true' },
        board_title: { type: 'string', description: '板级铭牌标题（省略则取 pcb-brief.yaml 工程名）' },
        revision: { type: 'string', description: '版本号文本，默认 "Rev 1.0"' },
        date_text: { type: 'string', description: '可选日期文本：传 "auto" 自动填入本机当前年月（YYYY-MM），或传用户指定的日期文本；严禁凭记忆编造旧年月' },
        nameplate_side: { type: 'string', enum: ['top', 'bottom', 'auto'], description: '铭牌摆放面，默认 auto（优先更宽敞一面）' },
        use_reverse_bars: { type: 'boolean', description: '是否启用反相白底丝印条（reverse=true，自动切 Arial 字体），默认 false' },
        pin_label_font_size_mm: { type: 'number', description: '引脚标注字高 mm，默认 0.85' },
        nameplate_font_size_mm: { type: 'number', description: '铭牌标题字高 mm，默认 1.4' },
        replace_managed_text_ids: { type: 'array', items: { type: 'string' }, description: '可选：重跑前原子清理的旧丝印文本 ID 列表' },
        replace_managed_polyline_ids: { type: 'array', items: { type: 'string' }, description: '可选：重跑前原子清理的旧丝印折线 ID 列表' },
      },
    },
    returns_spec: 'PcbPatch（addSilkTexts + addSilkPolylines + 可选清理）+ 推荐空白区 + 双面丝印预览图 PNG',
  },
  {
    tool_id: 'silk.draw_svg',
    kind: 'patch',
    category: 'silkscreen',
    title: '丝印层 SVG 矢量绘图 / 彩印编译器（Logo / 图标 / 板面插画）',
    summary: '将内联 <svg> 或工作区 .svg 文件直接编译为 Gerber 级原生丝印折线+实心多边形+文本（默认 vector 免费单色工艺，自动 Y 轴翻转、底层镜像、笔画线宽≥0.15mm 钳位、最大空白区自动选址与防压焊盘预检；可选 color_image 走嘉立创彩印丝印）；自动附双面丝印专图 PNG',
    tags: ['silkscreen', 'svg', 'art', 'logo', 'vector', 'draw', 'graphic', 'color'],
    builtin_key: 'silk.draw_svg',
    params_schema: {
      type: 'object',
      properties: {
        svg: { type: 'string', description: '内联完整 <svg viewBox="...">...</svg> 字符串（与 svg_file 二选一）' },
        svg_file: { type: 'string', description: '可选：工作区内的 .svg 文件相对路径（与 svg 二选一）' },
        side: { type: 'string', enum: ['top', 'bottom', 'auto'], description: '绘制面别，默认 auto（优先背面大空白区）' },
        mode: { type: 'string', enum: ['vector', 'color_image'], description: 'vector=纯矢量单色丝印折线+填充（免费工艺，默认）；color_image=光栅化透明底 PNG 走嘉立创彩色丝印' },
        x_mm: { type: 'number', description: '可选：目标中心 X (mm)；与 y_mm 同省则自动在最大干净空白区居中' },
        y_mm: { type: 'number', description: '可选：目标中心 Y (mm)' },
        width_mm: { type: 'number', description: '可选：目标宽度 mm（保持宽高比缩放）' },
        height_mm: { type: 'number', description: '可选：目标高度 mm' },
        rotation_deg: { type: 'number', description: '可选：旋转角度（度），默认 0' },
        min_stroke_width_mm: { type: 'number', description: '最小笔画线宽钳位 mm，默认 0.15（嘉立创 ssl_w 红线）' },
        max_primitives: { type: 'number', description: '单幅 SVG 最大图元预算，默认 360' },
        tag: { type: 'string', description: '可选标签名（如 "pelican_bike" / "board_logo"）' },
      },
    },
    returns_spec: 'PcbPatch（addSilkPolylines + addSilkFills + addSilkTexts 或 addSilkObjects）+ 碰撞预检 + 双面丝印预览图 PNG',
  },
  {
    tool_id: 'silk.annotate',
    kind: 'patch',
    category: 'silkscreen',
    title: '声明式丝印精修编辑器（单件位号微调 / 文字 / 框线箭头 / 贴图）',
    summary: '在单一原子可撤销 PcbPatch 内批量精修指定位号、增改删自由丝印文本（支持反相白底字）、绘制功能分区框线/箭头/引线/Pin-1 实心三角或贴工作区 PNG 图标；自动附双面丝印专图 PNG',
    tags: ['silkscreen', 'annotate', 'edit', 'text', 'polyline', 'fill', 'logo', 'fine-tune'],
    builtin_key: 'silk.annotate',
    params_schema: {
      type: 'object',
      properties: {
        move_designators: { type: 'array', items: { type: 'object' }, description: '可选：点名微调位号 [{ ref, x_mm, y_mm, rotation_deg?, font_size_mm?, line_width_mm?, align_mode?, mirror?, visible?, layer? }]（注意：嘉立创底层丝印 Layer 4 原生已自动镜像，mirror 须保持 false 或省略，切勿传 true 导致 3D 背面反字）' },
        add_texts: { type: 'array', items: { type: 'object' }, description: '可选：新增丝印文字 [{ side?, layer?, x_mm, y_mm, text, font_size_mm?, line_width_mm?, rotation_deg?, align_mode?, mirror?, reverse?, expansion_mm?, font_family? }]（注意：底层 side="bottom"/layer=4 原生已自动镜像，mirror 须为 false 或省略，切勿传 true 导致实板背面反字）' },
        modify_texts: { type: 'array', items: { type: 'object' }, description: '可选：修改已有丝印文字 [{ id, x_mm?, y_mm?, text?, font_size_mm?, line_width_mm?, rotation_deg?, mirror?, reverse?, layer? }]' },
        delete_text_ids: { type: 'array', items: { type: 'string' }, description: '可选：待删除丝印文本图元 ID 列表' },
        add_polylines: { type: 'array', items: { type: 'object' }, description: '可选：新增丝印折线/边框/箭头 [{ side?, layer?, points_mm: [[x,y],...], closed?, line_width_mm? }]' },
        delete_polyline_ids: { type: 'array', items: { type: 'string' }, description: '可选：待删除丝印折线 ID 列表' },
        add_fills: { type: 'array', items: { type: 'object' }, description: '可选：新增丝印实心多边形/Pin-1 三角 [{ side?, layer?, polygons_mm: [[[x,y],...]], line_width_mm? }]' },
        delete_fill_ids: { type: 'array', items: { type: 'string' }, description: '可选：待删除丝印实心填充 ID 列表' },
        add_objects: { type: 'array', items: { type: 'object' }, description: '可选：贴 PNG 图片到丝印 [{ side?, layer?, top_left_x_mm, top_left_y_mm, width_mm, height_mm, rotation_deg?, mirror?, data_uri?, image_file?, file_name? }]' },
        delete_object_ids: { type: 'array', items: { type: 'string' }, description: '可选：待删除丝印图片对象 ID 列表' },
      },
    },
    returns_spec: 'PcbPatch（丝印增量精修补丁）+ 双面高对比丝印预览图 PNG',
  },
  {
    tool_id: 'silk.preview',
    kind: 'analyze',
    category: 'silkscreen',
    title: '双面高对比丝印专项沙箱预演图与空白区扫描（纯只读）',
    summary: '渲染深绿阻焊底 + 金色露铜焊盘 + 位号/标注/矢量图形真实外框 + 洋红压盘撞字红框 + 最大可画空白区虚线框的高清 PNG（支持 zoom_region_mm 局部放大）',
    tags: ['silkscreen', 'preview', 'visual', 'empty_zone', 'readonly', 'inspect'],
    builtin_key: 'silk.preview',
    params_schema: {
      type: 'object',
      properties: {
        side: { type: 'string', enum: ['top', 'bottom', 'both'], description: '渲染面别，默认 both' },
        zoom_region_mm: {
          type: 'object',
          description: '可选：局部放大毫米框 { min_x, min_y, max_x, max_y }，专门复核排针标注或 SVG 细节',
        },
        show_empty_zones: { type: 'boolean', description: '是否在图上标注推荐最大空白区虚线框，默认 true' },
      },
    },
    returns_spec: '只读分析（文字/图形统计、推荐空白区、洋红告警清单）+ 双面丝印专项 PNG',
  },

  // ---- Diagnostics & Critics (kind = 'analyze') ----
  {
    tool_id: 'analyze.diagnose_bus',
    kind: 'analyze',
    category: 'analysis',
    title: 'Rust 总线窗口交叉与过孔下界诊断器（BUS_DIAG）',
    summary: '唤醒 Rust eda-core BUS_DIAG 计算总线窗口逆序对、强制先后序、平面主干与双层同侧过孔理论下界',
    tags: ['analyze', 'bus', 'crossing', 'via', 'rust', 'diagnosis'],
    builtin_key: 'analyze.diagnose_bus',
    params_schema: {
      type: 'object',
      required: ['lanes'],
      properties: {
        lanes: {
          type: 'array',
          items: {
            type: 'object',
            required: ['id', 'net', 'startRank', 'endRank', 'startLayer', 'endLayer'],
            properties: {
              id: { type: 'string' },
              net: { type: 'string' },
              startRank: { type: 'number' },
              endRank: { type: 'number' },
              startLayer: { type: 'number' },
              endLayer: { type: 'number' },
            },
          },
          description: 'BusLaneInput[]',
        },
        available_layers: { type: 'array', items: { type: 'number' }, description: '可用信号层（支持 2~8 层），省略时自动从实板叠层读取' },
      },
    },
    returns_spec: 'BusCrossingDiagnosisOutput（inversions, lisLength, twoLayerSameSideViaLowerBound, planarBackboneLanes）',
  },
  {
    tool_id: 'analyze.micro_judge',
    kind: 'analyze',
    category: 'analysis',
    title: 'Micro-Judge 8 类硬件布局缺陷实时诊断',
    summary: '对指定沙箱拼块（block_id）、待审暂存单（staged_id）或实板位姿运行毫秒级 Micro-Judge，返回 pref_score 与 8 类逐器件硬件缺陷定位',
    tags: ['analyze', 'micro_judge', 'defect', 'placement', 'quality'],
    builtin_key: 'analyze.micro_judge',
    params_schema: {
      type: 'object',
      properties: {
        staged_id: { type: 'string', description: '推荐（pcb_review）：对指定沙箱暂存单的落位态运行 Micro-Judge（不传且无 block_id 时默认评实板现状）' },
        block_id: { type: 'string', description: '推荐（pcb_layout / pcb_floorplan）：对指定已构建沙箱拼块运行 Micro-Judge' },
        refs: { type: 'array', items: { type: 'string' }, description: '目标局部模块位号列表（可选，用于筛查特定子集）' },
        judge_mode: { type: 'string', enum: ['balanced', 'copper'] },
      },
    },
    returns_spec: 'MicroJudgeReport（status, pref_score, alert_count, alerts[], summary）',
  },
  {
    tool_id: 'analyze.bottleneck',
    kind: 'analyze',
    category: 'analysis',
    title: '单网最大可通间隙（Widest-Path 瓶颈）与阻挡器件诊断',
    summary:
      '基于实板实时几何在多铜层求解指定未通网络的最大可通间隙（Widest-Path），直接给出瓶颈坐标、实测最大净距、是否可通过局部降距/收颈通过，以及卡死起点/瓶颈处的具体阻挡器件与走线清单（免手写 A*/泛洪脚本）',
    tags: ['analyze', 'bottleneck', 'widest_path', 'clearance', 'escape', 'routing', '瓶颈', '逃逸', '阻挡'],
    builtin_key: 'analyze.bottleneck',
    params_schema: {
      type: 'object',
      required: ['net'],
      properties: {
        net: { type: 'string', description: '待诊断网络名（如 START_OUT / CLK_A）' },
        required_clearance_mm: { type: 'number', description: '目标约束间距 mm（省略时自动读取 pcb-constraints.yaml 或 0.20）' },
        min_drc_clearance_mm: { type: 'number', description: '板级最小工艺间距 mm，默认 0.15' },
        track_width_mm: { type: 'number', description: '走线宽度 mm（省略时自动读取约束或 0.15）' },
        via_diameter_mm: { type: 'number', description: '过孔外径 mm，默认 0.60' },
        grid_step_mm: { type: 'number', description: '可选网格步长 mm，默认 0.15' },
      },
    },
    returns_spec: 'BottleneckAnalysisResult（status, widestClearanceMm, bottleneckPoint, blockers[], chokepointBlockers[], sourcePadBlockers[], recommendation）',
  },
  {
    tool_id: 'place.rework_region',
    kind: 'patch',
    category: 'block_pack',
    title: '实板原地局部沙盘返工（区外冻结 + 大胆拆封死线 + 边界锚点续接 + 批量挪件 + 3D重布）',
    summary:
      '将当前已落盘/已布线的实板切入内存沙盘，冻结手术区外的所有邻居器件、板框与完好走线，自动大胆拆除区内封死逃逸的旧铜线/过孔（region_clip 默认精确裁剪边界并生成同层边界锚点无缝续接），支持批量挪件/旋转/翻面/自动防碰撞合法化 + Rust 3D 联合重布 + 局部高清预览图；pcb_layout 在热区返工模式下仅限 apply=false 产出暂存单 staged_id，pcb_floorplan 可传 apply_staged_id 一次原子落盘（带无损 undo）',
    tags: ['place', 'rework', 'sandbox', 'region', 'ripup', 'reroute', 'move', 'legalize', '原地沙盘', '局部返工', '拆线挪件'],
    builtin_key: 'place.rework_region',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可动热区器件位号清单（如 ["U1","C10","C11","C12","R8","Y1"]）' },
        moves: {
          type: 'array',
          description: '批量器件位姿调整列表（支持绝对坐标 x_mm/y_mm 或相对偏移 dx_mm/dy_mm、rotation_deg、layer: 1|2）',
          items: {
            type: 'object',
            required: ['ref'],
            properties: {
              ref: { type: 'string' },
              x_mm: { type: 'number' },
              y_mm: { type: 'number' },
              dx_mm: { type: 'number' },
              dy_mm: { type: 'number' },
              rotation_deg: { type: 'number' },
              layer: { type: 'number', enum: [1, 2] },
            },
          },
        },
        anchor_ref: { type: 'string', description: '可选：热区中心主器件（配合 radius_mm 自动收集周边可动件，或配合 auto_spread_from_anchor_mm 拉宽引脚逃逸走廊）' },
        radius_mm: { type: 'number', description: '围绕 anchor_ref 自动框选热区半径 mm，默认 8' },
        region_mm: {
          type: 'object',
          description: '可选：显式指定手术区边界框 { min_x, min_y, max_x, max_y }（mm）',
          properties: { min_x: { type: 'number' }, min_y: { type: 'number' }, max_x: { type: 'number' }, max_y: { type: 'number' } },
        },
        margin_mm: { type: 'number', description: '手术区在动件外包络之外的裁剪余量 mm，默认 1.5' },
        ripup_mode: {
          type: 'string',
          enum: ['region_clip', 'affected_nets', 'none'],
          description: '拆线力度：region_clip（默认，大胆裁剪拆除手术区内全部非锁定走线/过孔并在边界锚点无缝续接）/ affected_nets（整网拆受影响网络）/ none',
        },
        extra_ripup_nets: { type: 'array', items: { type: 'string' }, description: '可选：额外强制整网拆除参与联合重布的挡路网络名列表' },
        ripup_gnd: { type: 'boolean', description: '是否同时拆除区内 GND 走线/过孔（未铺铜时默认 true；已铺地铜时自动 rebuildCopper）' },
        auto_spread_from_anchor_mm: { type: 'number', description: '可选：自动将紧贴 anchor_ref 引脚排的小阻容向外拉宽至该最小净距（mm，如 1.2~1.8）' },
        auto_legalize: { type: 'boolean', description: '可选：设为 true 自动迭代推开区内重叠器件至 0 碰撞' },
        legalize_gap_mm: { type: 'number', description: 'auto_legalize 器件最小间隙 mm，默认 0.25' },
        skip_route: { type: 'boolean', description: '仅验证摆件与拆线不跑 3D 重布，默认 false' },
        apply_staged_id: { type: 'string', description: '仅 pcb_floorplan 可用：校验实板 scene_stamp 无漂移后，一键原子落盘由 pcb_layout 或先前沙盘推演生成的 place.rework_region 暂存单 ID' },
        layers: { type: 'array', items: { type: 'number' }, description: '可选：限定重布铜层列表（省略时自动读取全部启用可布层）' },
        net_widths_mm: { type: 'object', description: '可选：按网络名覆写线宽 mm' },
        net_clearances_mm: { type: 'object', description: '可选：按网络名覆写间距 mm' },
        corner_style: { type: 'string', enum: ['chamfer45', 'bezier', 'none'], description: '走线平滑风格，默认 chamfer45' },
        render_layer: {
          description: '可选：预览图渲染层筛选（省略时默认按实际铜层严格分栏渲染 TOP/INNER1/INNER2/BOTTOM；传 1/2/15..20 或 "top"/"bottom"/"inner1".."inner6" 可单独高清渲染指定铜层）',
        },
        timeout_ms: { type: 'number', description: '重布超时 ms，默认 35000' },
      },
    },
    returns_spec: 'staged_id + triage_status(geometry_only|solved|partial|boundary_blocked|physically_infeasible) + before/after未通数 + blocking_outside_nets[] + 局部高清预览 PNG',
    examples: [
      {
        title: '沙盘推演 U1 热区：大胆裁剪旧线 + 外推紧贴阻容 + 自动合法化 + 联合重布',
        params: {
          anchor_ref: 'U1',
          refs: ['U1', 'C10', 'C11', 'C12', 'R8'],
          ripup_mode: 'region_clip',
          auto_spread_from_anchor_mm: 1.5,
          auto_legalize: true,
        },
      },
      { title: '一键原子落盘已验真返工暂存单', params: { apply_staged_id: 'staged_xxx' } },
    ],
  },
  {
    tool_id: 'route.joint_reroute',
    kind: 'patch',
    category: 'routing',
    title: '自动识别挡路网并拆线联合协商重布（零回归门禁）',
    summary:
      '针对当前未通飞线，自动筛出穿过其瓶颈/逃逸口的 Top-K 已布阻挡网络，在内存沙盘中将“阻挡网 + 未通网”一起拆除并交给 Rust 8 轮 PathFinder 联合协商重布；仅当零回归且未通数严格下降时才允许落盘，否则返回拥堵热点与建议改用 place.rework_region 的器件清单',
    tags: ['route', 'reroute', 'ripup', 'joint', 'pathfinder', 'deadlock', '联合重布', '拆挡路网'],
    builtin_key: 'route.joint_reroute',
    params_schema: {
      type: 'object',
      properties: {
        target_nets: { type: 'array', items: { type: 'string' }, description: '待解救的未通网络名列表（省略时自动扫描全板所有当前未通非地网）' },
        blocking_nets: { type: 'array', items: { type: 'string' }, description: '可选：显式指定需一并拆除联合协商的挡路网络名列表' },
        max_blocking_nets: { type: 'number', description: '自动抽取的挡路网数量上限（1~12），默认 5' },
        search_radius_mm: { type: 'number', description: '飞线周边搜寻挡路网半径 mm，默认 4.0' },
        ripup_target_nets: { type: 'boolean', description: '是否同时拆除目标网已有半截铜线重新全局协商，默认 true' },
        layers: { type: 'array', items: { type: 'number' }, description: '可选：允许布线的铜层列表' },
        net_widths_mm: { type: 'object', description: '可选：按网络名覆写线宽 mm' },
        net_clearances_mm: { type: 'object', description: '可选：按网络名覆写间距 mm' },
        corner_style: { type: 'string', enum: ['chamfer45', 'bezier', 'none'], description: '走线平滑风格，默认 chamfer45' },
        timeout_ms: { type: 'number', description: '联合重布超时 ms，默认 45000' },
      },
    },
    returns_spec: 'improved、ripped_blocking_nets[]、before/after未通数、regressed_blocking_nets[]、hotspots_mm[] 与 recommended_rework_refs[]',
  },
  {
    tool_id: 'analyze.routing_global',
    kind: 'analyze',
    category: 'analysis',
    title: '整板布线进度、历史最佳与布局替代方案',
    summary: '读取整板非地未通估算、最近官方飞线和 DRC、停滞轮数、可疏散器件与模块旋转收益。只读，不推进轮次。',
    tags: ['analyze', 'routing', 'global', 'history', '全局', '停滞', '拓扑'],
    builtin_key: 'analyze.routing_global',
    params_schema: { type: 'object', properties: {} },
    returns_spec: 'routing_global 全局摘要，analysis.recent 最近实板尝试记录',
  },
  {
    tool_id: 'analyze.congestion_probe',
    kind: 'analyze',
    category: 'analysis',
    title: '零落盘全板内存试跑与拥堵热图探针',
    summary:
      '不修改实板任何铜皮，在内存里快速试跑全部（或指定）非地网络的 Rust 3D PathFinder，直接输出未通死点清单、拥堵热点坐标（hotspots_mm）、器件推挤建议（nudge_proposals_mm）及推荐送入 place.rework_region / pcb_layout 的热区器件清单',
    tags: ['analyze', 'congestion', 'probe', 'heatmap', 'dryrun', '预演', '拥堵热图', '防死锁'],
    builtin_key: 'analyze.congestion_probe',
    params_schema: {
      type: 'object',
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '可选：指定试跑网络列表（省略时自动探测全板全部非地多焊盘网络）' },
        layers: { type: 'array', items: { type: 'number' }, description: '可选：限定铜层列表' },
        track_width_mm: { type: 'number', description: '默认线宽 mm，默认 0.15' },
        clearance_mm: { type: 'number', description: '默认间距 mm，默认 0.15' },
        timeout_ms: { type: 'number', description: '探测超时 ms，默认 25000' },
      },
    },
    returns_spec: 'rescue_state、routed/total、unresolved_nets[]、hotspots_mm[]、nudge_proposals_mm[]、recommended_rework_refs[] 与 recommendation',
  },
  // ---- Deterministic CAD Drafting Rulers & Declarative Surgical Editor ----
  {
    tool_id: 'place.relative',
    kind: 'patch',
    category: 'block_pack',
    title: '确定性相对锚点紧贴摆件尺子（零隐藏挪件 + OBB / 安装孔 1.3mm 禁布核验）',
    summary:
      '相对指定 anchor_ref（或 anchor_bbox_mm）沿 N/S/E/W 方向按精确间距（默认 0.35mm）与 start/center/end 对齐顺排 refs[]，通过 BoardObstacleIndex 核验旋转 OBB、板边与安装孔 +1.3mm 禁布区，冲突如实上报绝不乱挪其他件；pcb_layout 仅限 apply=false 沙箱推演',
    tags: ['place', 'relative', 'ruler', 'obb', 'align', 'spacing', 'mounting_hole', '相对摆件', '尺子'],
    builtin_key: 'place.relative',
    params_schema: {
      type: 'object',
      required: ['refs'],
      properties: {
        anchor_ref: { type: 'string', description: '锚点器件位号（与 anchor_bbox_mm 二选一）' },
        anchor_bbox_mm: { type: 'array', items: { type: 'number' }, description: '显式锚点框 [minX, minY, maxX, maxY]（mm）' },
        refs: { type: 'array', items: { type: 'string' }, description: '待顺排器件位号列表（也可传 { ref, rotation_deg }）' },
        side: { type: 'string', enum: ['N', 'S', 'E', 'W'], description: '贴靠锚点的方位，默认 E' },
        align: { type: 'string', enum: ['start', 'center', 'end'], description: '沿垂直轴对齐方式，默认 center' },
        rotation_deg: { type: 'number', description: '可选：统一旋转角度（度）' },
        board_side: { type: 'string', enum: ['top', 'bottom'], description: '可选：目标贴装面，省略跟随锚点面' },
        spacing_mm: { type: 'number', description: '首件距锚点净距 mm，默认 0.35' },
        chain_gap_mm: { type: 'number', description: '相邻串联件净距 mm，默认同 spacing_mm' },
        measure_layer: { type: 'string', enum: ['body', 'silk', 'pad'], description: '外框测量基准层，默认 body' },
        clearance_mm: { type: 'number', description: '碰撞校验最小件间距 mm，默认 0.25' },
        hole_keepout_mm: { type: 'number', description: '安装孔螺帽禁布环半径 mm，默认 1.3' },
      },
    },
    returns_spec: 'PcbPatch（moveParts[]）+ items[] 坐标明细 + conflicts[] 精确碰撞清单',
  },
  {
    tool_id: 'place.array',
    kind: 'patch',
    category: 'block_pack',
    title: 'IPC-7351 阻容阵列 + 28mil 过孔街道尺子（零自动挪件）',
    summary:
      '按显式 origin_mm、side、rotation_deg、cols 展开精确多行阻容阵列，强制 body_gap_mm >= 0.25（默认 0.36）与默认 0.72mm (28mil) 行间过孔街道，经 BoardObstacleIndex 核验板障与安装孔禁布环；pcb_layout 仅限 apply=false 沙箱推演',
    tags: ['place', 'array', 'ruler', 'ipc7351', 'via_street', 'passive', '阵列', '过孔街道', '尺子'],
    builtin_key: 'place.array',
    params_schema: {
      type: 'object',
      required: ['refs', 'origin_mm'],
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '有序器件位号列表（或 { ref, rotation_deg }）' },
        origin_mm: { type: 'array', items: { type: 'number' }, description: '阵列第 0 行第 0 列中心坐标 [x_mm, y_mm]' },
        side: { type: 'string', enum: ['top', 'bottom'], description: '贴装面，默认 top' },
        rotation_deg: { type: 'number', description: '默认旋转角度（度），默认 0' },
        cols: { type: 'number', description: '每行列数（默认全部放 1 行）' },
        body_gap_mm: { type: 'number', description: '同行列间件距 mm，默认 0.36（底线 >= 0.25）' },
        row_gap_mm: { type: 'number', description: '行间过孔街道净距 mm，默认 0.72（28mil，放 0.6/0.3mm 过孔防焊盘死锁）' },
        col_dir: { type: 'string', enum: ['+x', '-x'], description: '列递增方向，默认 +x' },
        row_dir: { type: 'string', enum: ['+y', '-y'], description: '行递增方向，默认 +y' },
        clearance_mm: { type: 'number', description: '碰撞校验最小件间距 mm，默认 0.25' },
        hole_keepout_mm: { type: 'number', description: '安装孔螺帽禁布环 mm，默认 1.3' },
      },
    },
    returns_spec: 'PcbPatch（moveParts[]）+ items[] + conflicts[] + via_street_ready 摘要',
  },
  {
    tool_id: 'route.qfn_escape',
    kind: 'patch',
    category: 'routing',
    title: '细间距 QFN / UDFN / TSSOP 奇偶双排错位逃逸尺子（自适应颈缩 + 45° 外扇）',
    summary:
      '专为 0.5mm/0.4mm 细间距 IC（如 U4/U5/U1）开路：自动按 N/S/E/W 四边排序周边 SMD 焊盘，偶数脚近排、奇数脚远排错位打孔，线宽自动自适应 min(netWidth, padWidth)，可选 45° 外向错位扇出，全程经 BoardObstacleIndex 与阻焊坝核验，放不下的脚列进 blocked[] 绝不撞焊盘',
    tags: ['route', 'qfn', 'udfn', 'escape', 'fanout', 'fine_pitch', 'ruler', '细间距', '双排逃逸', '尺子'],
    builtin_key: 'route.qfn_escape',
    params_schema: {
      type: 'object',
      required: ['refs'],
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '目标 IC 位号列表（如 ["U4", "U5"]）' },
        nets: { type: 'array', items: { type: 'string' }, description: '可选：仅扇出指定网络集合' },
        exclude_nets: { type: 'array', items: { type: 'string' }, description: '可选：跳过的网络列表' },
        edges: { type: 'array', items: { type: 'string', enum: ['N', 'S', 'E', 'W'] }, description: '可选：限定扇出边' },
        near_offset_mm: { type: 'number', description: '偶数脚近排过孔中心偏移 mm，默认 0.66' },
        far_offset_mm: { type: 'number', description: '奇数脚远排过孔中心偏移 mm，默认 1.17' },
        stub_width_mm: { type: 'number', description: '可选：出线颈宽 mm（省略自动取 min(netWidth, padWidth)）' },
        via_diameter_mm: { type: 'number', description: '过孔外径 mm（省略读约束默认）' },
        via_hole_mm: { type: 'number', description: '过孔钻孔内径 mm（省略读约束默认）' },
        clearance_mm: { type: 'number', description: '安全间距 mm，默认 0.15' },
        splay_45: { type: 'boolean', description: '直出受阻时是否启用 45° 外向扇出，默认 true' },
        enforce_solder_dam: { type: 'boolean', description: '是否强制阻焊坝净距校验，默认 true' },
      },
    },
    returns_spec: 'PcbPatch（addVias + addTracks）+ placed[] + blocked[] + summary',
  },
  {
    tool_id: 'analyze.via_pockets',
    kind: 'analyze',
    category: 'analysis',
    title: '确定性空闲过孔口袋扫描器（单孔 + 差分双孔 · 纯只读）',
    summary:
      '零寻路空间格点扫描，毫秒级返回指定区域或锚点周边所有经 BoardObstacleIndex 实证合法的单过孔坐标与配对差分双过孔坐标（满足铜距、孔壁距、板边、槽孔与阻焊坝），直接喂给 route.edit_explicit 精准打孔',
    tags: ['analyze', 'via', 'pockets', 'diff_pair', 'readonly', 'ruler', '过孔口袋', '空位扫描'],
    builtin_key: 'analyze.via_pockets',
    params_schema: {
      type: 'object',
      properties: {
        bbox_mm: { type: 'array', items: { type: 'number' }, description: '扫描范围 [minX, minY, maxX, maxY]（mm）' },
        near_mm: { type: 'array', items: { type: 'number' }, description: '可选：锚点 [x, y]（mm），结果按距锚点由近到远排序' },
        radius_mm: { type: 'number', description: '传 near_mm 且省 bbox_mm 时的扫描半径 mm，默认 5.0' },
        net: { type: 'string', description: '可选：目标过孔网络名（自动跳过同网铜皮）' },
        layers: { type: 'array', items: { type: 'number' }, description: '可选：校验铜层列表' },
        via_diameter_mm: { type: 'number', description: '过孔外径 mm' },
        via_hole_mm: { type: 'number', description: '过孔孔径 mm' },
        clearance_mm: { type: 'number', description: '最小铜距 mm，默认 0.15' },
        stride_mm: { type: 'number', description: '格点扫描步长 mm，默认 0.25' },
        find_pairs: { type: 'boolean', description: '是否同时搜索差分对双过孔口袋，默认 false' },
        pair_pitch_mm: { type: 'number', description: '可选：差分对双孔目标中心距 mm' },
        limit: { type: 'number', description: '最大返回条数，默认 50' },
      },
    },
    returns_spec: '{ single_pockets[], paired_pockets[], bbox_mm, rules, summary }',
  },
  {
    tool_id: 'route.power_fanout',
    kind: 'patch',
    category: 'routing',
    title: '去耦电容 / 电源 / 地焊盘短颈罗盘打孔扇出尺子',
    summary:
      '沿显式罗盘方向（auto_clear 或 N/S/E/W/NE/NW/SE/SW）为指定 refs[] 或 pads[]（如 ["C21.2","C23.2"]）拉短颈并落盘外过孔，经 BoardObstacleIndex 与同批碰撞校验，受阻焊盘清晰列进 blocked[]',
    tags: ['route', 'power', 'gnd', 'decoupling', 'fanout', 'via', 'ruler', '电源扇出', '去耦打孔'],
    builtin_key: 'route.power_fanout',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '目标器件位号列表（自动选择其电源/地焊盘）' },
        pads: { type: 'array', description: '目标焊盘列表，如 ["C21.2", "C23.2"] 或 { ref, pin, direction?, offset_mm? }' },
        nets: { type: 'array', items: { type: 'string' }, description: '可选：按网络过滤目标焊盘' },
        direction: {
          type: 'string',
          enum: ['auto_clear', 'N', 'S', 'E', 'W', 'NE', 'NW', 'SE', 'SW'],
          description: '出线打孔方向，默认 auto_clear（优先正交四向且取最大安全余量）',
        },
        offset_mm: { type: 'number', description: '焊盘中心到过孔中心距离 mm（省略自动按焊盘+过孔+阻焊坝计算）' },
        stub_width_mm: { type: 'number', description: '短颈线宽 mm' },
        via_diameter_mm: { type: 'number', description: '过孔外径 mm' },
        via_hole_mm: { type: 'number', description: '过孔孔径 mm' },
        clearance_mm: { type: 'number', description: '安全间距 mm，默认 0.15' },
      },
    },
    returns_spec: 'PcbPatch（addVias + addTracks）+ placed[] + blocked[] + summary',
  },
  {
    tool_id: 'analyze.bundle_inspect',
    kind: 'analyze',
    category: 'analysis',
    title: '多网 / 差分总线规划眼（自然无交叉线序 + 障碍清单 + 5mm 网格高清图 · 纯只读）',
    summary:
      '只读分析一组总线网络或差分对的源/宿端焊盘排布，计算自然无交叉线序（recommended_net_order 与 natural_crossing_count）、通道内障碍明细，并可选渲染带 5mm 坐标网格与 REF.PIN 标注的规划预览图 PNG',
    tags: ['analyze', 'bundle', 'bus', 'diff_pair', 'order', 'crossing', 'png', 'readonly', '总线规划'],
    builtin_key: 'analyze.bundle_inspect',
    params_schema: {
      type: 'object',
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '待分析总线网络名列表' },
        pairs: { type: 'array', description: '可选：差分对列表 [[p_net, n_net], ...]' },
        layer: { type: 'number', description: '可选：限定检视铜层（1=Top, 2=Bottom, 15..20=Inner1..Inner6）' },
        render_layer: { description: '可选：与 layer 等价，支持传数字(1/2/15..20)或层名("top"/"bottom"/"inner1".."inner6")单独渲染该层' },
        bbox_mm: { type: 'array', items: { type: 'number' }, description: '可选：显式检视范围 [minX, minY, maxX, maxY]' },
        margin_mm: { type: 'number', description: '自动包络外扩边距 mm，默认 4.0' },
        render_png: { type: 'boolean', description: '是否渲染带 5mm 网格 + REF.PIN 标注的规划图 PNG，默认 false' },
        grid_step_mm: { type: 'number', description: 'PNG 坐标网格步距 mm，默认 5.0' },
      },
    },
    returns_spec: '{ recommended_net_order, natural_crossing_count, recommended_pair_order, obstacles_summary } + 可选 preview_png_base64',
  },
  {
    tool_id: 'analyze.part_escape_hints',
    kind: 'analyze',
    category: 'analysis',
    title: '单件微调逃逸提示器（2脚阻容旋转 / P1-P3 空位口袋 + 局部 ±5mm 高亮图 · 纯只读）',
    summary:
      '扫描未通网端点/瓶颈周边 3.5mm 内的未锁定 2 脚贴片阻容（R/C/L），自动评估原地 0°/90°/180°/270° 旋转消交叉与 ±5mm 周边 P1/P2/P3 无碰撞空位口袋（按同网焊盘/过孔/地铜亲和度排序），并默认渲染局部 ±5mm 高清 PNG（黄圈标出推荐微调件 + 绿虚线框标出 P1/P2/P3 空位与 REF.PIN 标签）',
    tags: [
      'analyze',
      'escape',
      'hints',
      'pocket',
      'passive',
      'rotate',
      'slide',
      'c21',
      'readonly',
      'png',
      '单件微调',
      '空位口袋',
      '旋转消交叉',
    ],
    builtin_key: 'analyze.part_escape_hints',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可选：限定评估的 2 脚阻容位号列表（如 ["C21", "C23"]）' },
        nets: { type: 'array', items: { type: 'string' }, description: '可选：目标未通网络名列表（省略则自动探测当前未通非地网）' },
        radius_mm: { type: 'number', description: '搜索空位口袋半径 mm，默认 5.0' },
        max_parts: { type: 'number', description: '最多返回建议件数，默认 3' },
        render_png: { type: 'boolean', description: '是否渲染带黄圈 + 绿虚线 P1/P2/P3 口袋的高清局部 PNG，默认 true' },
        render_layer: { description: '可选：单层渲染筛选（1/2/15..20 或 "top"/"bottom"/"inner1".."inner6"）；省略时全部铜层按各层色带区分渲染' },
      },
    },
    returns_spec: '{ hints: SinglePartEscapeHint[], target_nets[], summary } + 默认局部 ±5mm preview_png_base64',
  },
  {
    tool_id: 'analyze.render_layer',
    kind: 'analyze',
    category: 'analysis',
    title: '多层铜皮分栏 / 单层独立高清渲染器（Top / Inner1..6 / Bottom · 纯只读）',
    summary:
      '默认按叠层顺序严格分栏渲染全板或局部视口内的全部启用铜层（Top L1 / Inner1 L15 / Inner2 L16 / Bottom L2，2×2 四宫格零串层），也支持传入 render_layer（如 15 / "inner1" / 16 / "bottom"）单独高清渲染任意单层铜皮、过孔、铺铜与指定焦点网络/器件',
    tags: [
      'analyze',
      'render',
      'layer',
      'inner',
      'inner1',
      'inner2',
      'split',
      'png',
      'visual',
      'readonly',
      '分栏渲染',
      '单层渲染',
      '内层渲染',
    ],
    builtin_key: 'analyze.render_layer',
    params_schema: {
      type: 'object',
      properties: {
        render_layer: {
          description: '可选：单独渲染某一层（1=Top, 2=Bottom, 15..20=Inner1..Inner6，或 "top"/"bottom"/"inner1".."inner6"）；省略时默认分栏渲染所有铜层',
        },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description: '可选：自定义分栏对比的铜层列表（如 [15, 16] 仅并排对比内层一/二）',
        },
        bbox_mm: {
          type: 'array',
          items: { type: 'number' },
          description: '可选：视口裁剪范围 [minX_mm, minY_mm, maxX_mm, maxY_mm]',
        },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：聚焦器件位号列表（自动框选周边视口并高亮）',
        },
        nets: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：聚焦高亮网络名列表（其他网络淡灰，焦点网络带编号胶囊）',
        },
        include_pours: {
          type: 'boolean',
          description: '是否在所属铜层淡色显示铺铜区域，默认 true',
        },
      },
    },
    returns_spec: '{ rendered_layers, render_mode, track_counts_by_layer, viewport_mm } + 分栏或单层高清 preview_png_base64',
    examples: [
      { title: '默认四层分栏检查 U34/R34 周边', params: { refs: ['U34', 'R34'] } },
      { title: '单独高清渲染内层 Inner1 (L15)', params: { render_layer: 15, refs: ['U34', 'R34'] } },
    ],
  },
  {
    tool_id: 'analyze.pin_swap_candidates',
    kind: 'analyze',
    category: 'analysis',
    title: '等价引脚 / 排阻通道 0 交叉换脚分析与 ECO 提案（PCB↔SCH · 纯只读）',
    summary:
      '自动识别隔离型等值排阻（如 RN6..RN16 4联独立排阻 1-8/2-7/3-6/4-5，同 BOM 同阻值支持跨排阻重分配）及可选无极性 2 脚阻容，基于真实焊盘坐标求解最小交叉重映射表并严格验证电路图 100% 同构、BOM 零变更；支持针对 Stage-1 局部块（传 block_id）或实板分析，并自动落盘 eco_id 供 eda_eco_pin_swap 执行蓝图/原理图/PCB 同步闭环',
    tags: [
      'analyze',
      'pin_swap',
      'eco',
      'resistor_array',
      'rn',
      'crossing',
      'back_annotation',
      'readonly',
      '排阻换脚',
      '等价引脚',
      '零交叉',
    ],
    builtin_key: 'analyze.pin_swap_candidates',
    params_schema: {
      type: 'object',
      properties: {
        block_id: {
          type: 'string',
          description: '可选：对指定 Stage-1 拼块（如 "T4-time-display"）的沙箱坐标进行分析，提前在成块期消除排阻交叉；省略时基于实板坐标分析',
        },
        refs: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：限定分析的器件位号清单（如 ["RN6","RN7","RN8"]）',
        },
        allow_cross_package: {
          type: 'boolean',
          description: '是否允许同 BOM 同阻值隔离排阻之间跨颗重分通道（如 RN6..RN16 统一按物理 X 顺序分配），默认 true',
        },
        include_two_pin_passives: {
          type: 'boolean',
          description: '是否同时评估无极性 2 脚阻容 1<->2 引脚互换，默认 false',
        },
        save_proposal: {
          type: 'boolean',
          description: '发现可消交叉的换脚方案时是否落盘保存为 .eda-agent/eco/pin-swap/<eco_id>.json，默认 true',
        },
      },
    },
    returns_spec: '{ eco_id, saved_path?, summary, totals, equivalence_proof, groups[], pin_remaps[], blueprint_patches[], sch_handoff_brief? }',
    examples: [
      { title: '分析 T4 块内全部排阻并生成跨排阻 0 交叉 ECO 提案', params: { block_id: 'T4-time-display', allow_cross_package: true } },
    ],
  },
  {
    tool_id: 'route.bus_river',
    kind: 'patch',
    category: 'routing',
    title: '多线并行 45° 同心总线丝带尺子（含单调 45° 扇入扇出）',
    summary:
      '按有序 nets[] 与骨架折点 waypoints_mm 生成等距同心 45° 平行丝带走线，支持自动 45° 单调扇入/扇出至端点焊盘，并经 BoardObstacleIndex 逐段校验真实板障与线间净距（零寻路）',
    tags: ['route', 'bus', 'river', 'ribbon', 'parallel', '45deg', 'ruler', '并行总线', '丝带'],
    builtin_key: 'route.bus_river',
    params_schema: {
      type: 'object',
      required: ['nets', 'waypoints_mm'],
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '有序总线网络名列表（推荐先用 analyze.bundle_inspect 获取自然无交叉顺序）' },
        waypoints_mm: { type: 'array', description: '总线中心骨架折点 [[x_mm, y_mm], ...]（至少 2 点）' },
        layer: { type: 'number', description: '目标铜层（1=Top, 2=Bottom, 15..20=Inner），默认 1' },
        track_width_mm: { type: 'number', description: '单线宽 mm，默认 0.15' },
        gap_mm: { type: 'number', description: '线间净距 mm，默认 0.15' },
        auto_fanin: { type: 'boolean', description: '是否自动从起点附近同网焊盘生成 45° 单调扇入，默认 false' },
        auto_fanout: { type: 'boolean', description: '是否自动扇出到终点附近同网焊盘，默认 false' },
        starts: { description: '可选：显式起点映射 { net: "REF.PIN"|[x,y] } 或与 nets 等长的数组' },
        ends: { description: '可选：显式终点映射 { net: "REF.PIN"|[x,y] } 或与 nets 等长的数组' },
      },
    },
    returns_spec: 'PcbPatch（addTracks[]）+ net_metrics[] + collisions[] + summary',
  },
  {
    tool_id: 'route.prune_redundant',
    kind: 'patch',
    category: 'routing',
    title: '并查集连通守恒零损冗余走线 / 过孔剪枝器（自动保护线圈与关键网）',
    summary:
      '按长度降序尝试删除冗余绕行链、死线头与多余过孔，每步用并查集严格证明焊盘连通分量与铺铜锚点 100% 不变；自动保护 protected_nets（含平面线圈）、差分对、晶振、电源/地网与锁定图元',
    tags: ['route', 'prune', 'redundant', 'cleanup', 'union_find', 'ruler', '剪枝', '去冗余'],
    builtin_key: 'route.prune_redundant',
    params_schema: {
      type: 'object',
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '可选：限定剪枝的网络名列表；省略则扫描全板普通信号网' },
        exclude_nets: { type: 'array', items: { type: 'string' }, description: '可选：额外排除的网络列表' },
        protected_nets: { type: 'array', items: { type: 'string' }, description: '可选：受保护网络（自动合并已登记线圈）' },
        protect_diff_pairs: { type: 'boolean', description: '自动保护差分对，默认 true' },
        protect_crystals: { type: 'boolean', description: '自动保护晶振网络，默认 true' },
        protect_power_gnd: { type: 'boolean', description: '未显式指定 nets 时自动保护电源/地网，默认 true' },
        prune_tracks: { type: 'boolean', description: '是否剪枝冗余走线，默认 true' },
        prune_vias: { type: 'boolean', description: '是否剪枝冗余过孔，默认 true' },
      },
    },
    returns_spec: 'PcbPatch（deleteTrackIds + deleteViaIds）+ per_net[] + protected_nets + saved_track_length_mm',
  },
  {
    tool_id: 'route.gloss_45',
    kind: 'patch',
    category: 'routing',
    title: '锚点锁定 45° 几何光滑与去锯齿 / 消锐角尺子（经 BoardObstacleIndex 逐段核验）',
    summary:
      '锁定所有焊盘、过孔与 T 结锚点，消除 <0.25mm 网格微台阶与 <60° 锐角抖动；每条 0°/45°/90° 替换弦段必须通过 BoardObstacleIndex.checkSegment 无碰撞核验才替换，保证零拓扑损失',
    tags: ['route', 'gloss', '45deg', 'acute', 'staircase', 'smooth', 'dfm', 'ruler', '光滑', '消锐角'],
    builtin_key: 'route.gloss_45',
    params_schema: {
      type: 'object',
      properties: {
        nets: { type: 'array', items: { type: 'string' }, description: '可选：待光滑网络名列表；省略则扫描全板信号线' },
        layers: { type: 'array', items: { type: 'number' }, description: '可选：限定铜层' },
        clearance_mm: { type: 'number', description: '替换弦段必须满足的最小异网间距 mm，默认 0.15' },
        staircase_max_seg_mm: { type: 'number', description: '微台阶清理段长阈值 mm，默认 0.25' },
        acute_angle_deg: { type: 'number', description: '锐角/尖角清理阈值（度），默认 89（含 <60° 锐角）' },
      },
    },
    returns_spec: 'PcbPatch（deleteTrackIds + addTracks）+ staircases_collapsed / acute_angles_fixed 统计',
  },
  {
    tool_id: 'route.edit_explicit',
    kind: 'patch',
    category: 'routing',
    title: '声明式手术刀显式编辑器 + 护栏式外层铺地铜（全面取代手写 cli_script 画铜线）',
    summary:
      '单事务原子执行精准改件（strict authored_only）、画折线 tracks[]、打过孔 vias[]、画实心功率铜块 fills[]、建禁铜护栏区 regions[]、护栏式外层铺地 outer_layer_gnd_pour（自动绕开晶振/高速/线圈生成 PROHIBIT COPPER/POUR 护栏）及删线/删孔/删网（自动保护线圈）；落盘前强制经 localDifftest 拦截任何新增短路（D1）、自封锁（D2）与保护铜皮入侵（D3）',
    tags: [
      'route',
      'edit',
      'explicit',
      'surgical',
      'tracks',
      'vias',
      'fills',
      'regions',
      'pour',
      'gnd',
      '手术刀',
      '显式编辑',
      '取代cli_script',
    ],
    builtin_key: 'route.edit_explicit',
    params_schema: {
      type: 'object',
      properties: {
        units: { type: 'string', enum: ['mm', 'mil'], description: '输入坐标单位，默认 mm' },
        placements: {
          type: 'array',
          description: '严格 authored_only 精准挪件 [{ ref, x_mm, y_mm, rotation_deg?, layer? }]',
        },
        tracks: {
          type: 'array',
          description: '显式走线 [{ net, layer, width_mm?, points: [[x, y], ...], lock? }]',
        },
        vias: {
          type: 'array',
          description: '显式过孔 [{ net, x_mm, y_mm, diameter_mm?, hole_mm? }]',
        },
        fills: {
          type: 'array',
          description: '显式实心功率铜块 [{ net?, layer, polygon: [[x, y], ...], fill_mode? }]',
        },
        regions: {
          type: 'array',
          description: '显式禁铜/禁铺铜护栏区 [{ layer, polygon: [[x, y], ...], prohibit_types: ["COPPER","POUR"] }]',
        },
        outer_layer_gnd_pour: {
          type: 'object',
          description:
            '护栏式外层铺地铜 { enabled: true, net?: "GND", layers?: [1,2], edge_inset_mm?: 0.5, hs_clearance_mm?: 0.5, crystal_clearance_mm?: 0.8, keep_island?: false }',
        },
        remove_track_ids: { type: 'array', items: { type: 'string' }, description: '显式删除指定走线 ID' },
        remove_via_ids: { type: 'array', items: { type: 'string' }, description: '显式删除指定过孔 ID' },
        remove_nets: { type: 'array', items: { type: 'string' }, description: '按网络名/通配拆线与过孔（自动跳过 protected_nets）' },
        rebuild_copper: { type: 'boolean', description: '是否在落盘末尾重建铺铜' },
        force_apply_partial: { type: 'boolean', description: '仅在人工确认反例后强制跳过局部快验隔离，默认 false' },
      },
    },
    returns_spec: 'PcbPatch + difftest（D1/D2/D3 快验报告）+ 原子落盘回执或 quarantined 隔离暂存单',
  },
  // ---- Built-in High-Frequency EasyEDA CLI Recipes (kind = 'cli_script') ----
  {
    tool_id: 'cli.open_or_switch_pcb',
    kind: 'cli_script',
    category: 'cli',
    title: '自动打开或切回 PCB 画布界面（CLI 全功能脚本 + 教学范例）',
    summary: '自动检查当前嘉立创标签页，若停留在原理图/其他页则自动打开并激活本工程 PCB 画布（无 PCB 时可选自动创建）；同时作为 PCB 脚本工具库标准 CLI 脚本教学范例，可用 eda_pcb_tool_spec(include_source=true) 查看源码写法',
    tags: ['cli', 'pcb', 'open', 'switch', 'tab', 'document', 'create', '切回PCB', '打开PCB', '切换画布', '教学范例'],
    builtin_key: 'cli.open_or_switch_pcb',
    script_source: OPEN_OR_SWITCH_PCB_CLI_SCRIPT,
    params_schema: {
      type: 'object',
      properties: {
        pcb_uuid: { type: 'string', description: '可选：指定要切换的目标 PCB 文档 UUID，省略则自动选用当前工程首个 PCB' },
        schematic_uuid: { type: 'string', description: '可选：工程尚无 PCB 且自动创建时关联的原理图 UUID' },
        create_if_missing: { type: 'boolean', description: '当工程尚无 PCB 文档时是否自动新建，默认 true' },
      },
    },
    returns_spec: '{ ok, switched, created, alreadyActive, pcbUuid, tabId, name }',
    examples: [
      { title: '开局一键切回或自动创建 PCB 画布', params: {} },
      { title: '仅切换到已有 PCB（不自动新建）', params: { create_if_missing: false } },
    ],
    notes: '全功能 EasyEDA CLI 脚本标准范例：展示了如何通过 eda.dmt_SelectControl / dmt_Board / dmt_Pcb / dmt_EditorControl 完成文档检查、新建与切屏；可传 include_source=true 阅读源码后举一反三编写自定义 mode="cli_script" 自动化脚本。',
  },
  {
    tool_id: 'cli.import_changes',
    kind: 'cli_script',
    category: 'cli',
    title: '原理图自动转 PCB / 同步网表变更（v4.1 原生 CLI）',
    summary: '自动检测当前板对应原理图并调用 importChanges(schUuid, force) 同步器件与网表，免除手工点菜单',
    tags: ['cli', 'import', 'schematic', 'pcb', 'sync', 'netlist', '转板'],
    builtin_key: 'cli.import_changes',
    params_schema: {
      type: 'object',
      properties: {
        schematic_uuid: { type: 'string', description: '可选：原理图 UUID，省略自动从当前板反查' },
        force: { type: 'boolean', description: '是否强制同步，默认 true' },
      },
    },
    returns_spec: '同步结果与当前 PCB 器件/网络计数',
  },
  {
    tool_id: 'cli.board_info',
    kind: 'cli_script',
    category: 'cli',
    title: '读取实板基础属性与层叠概况（只读 CLI）',
    summary: '一键读取当前 PCB 文档名、板框外接尺寸、层定义/叠层列表、器件/走线/过孔/铺铜数量',
    tags: ['cli', 'board', 'stackup', 'layer', 'properties', '板厚', '叠层', '基础属性'],
    builtin_key: 'cli.board_info',
    params_schema: { type: 'object', properties: {} },
    returns_spec: '板名、层信息、板框尺寸与对象统计',
  },
  {
    tool_id: 'cli.design_rules_summary',
    kind: 'cli_script',
    category: 'cli',
    title: '读取当前 PCB 设计规则概况（只读 CLI）',
    summary: '读取当前嘉立创 PCB 的默认线宽、间距、过孔与铜皮规则，供布线和 DRC 对齐基准',
    tags: ['cli', 'drc', 'rules', 'clearance', 'track_width', 'via', '规则'],
    builtin_key: 'cli.design_rules_summary',
    params_schema: { type: 'object', properties: {} },
    returns_spec: '当前工程设计规则 JSON 摘要',
  },
  {
    tool_id: 'cli.board_outline_read',
    kind: 'cli_script',
    category: 'cli',
    title: '读取实板精确板框与挖槽/安装孔列表（只读 CLI）',
    summary: '直接从实板读取板框边界、异形折点与所有挖槽/安装孔轮廓（无板框时安全返回 has_outline: false），用于核对机械边界',
    tags: ['cli', 'outline', 'board', 'hole', 'cutout', '板框', '安装孔', '挖槽'],
    builtin_key: 'cli.board_outline_read',
    params_schema: { type: 'object', properties: {} },
    returns_spec: 'has_outline、板框 mm 尺寸、多边形折点与挖槽/安装孔列表',
  },
  {
    tool_id: 'cli.layers_stackup_read',
    kind: 'cli_script',
    category: 'cli',
    title: '读取实板启用层列表与叠层结构（只读 CLI）',
    summary: '一键读取当前 PCB 所有启用铜层、内电层、丝印/阻焊/机械层及层类型与状态，免手写查询脚本',
    tags: ['cli', 'layers', 'stackup', 'copper', 'plane', '叠层', '层定义', '只读'],
    builtin_key: 'cli.layers_stackup_read',
    params_schema: { type: 'object', properties: {} },
    returns_spec: 'enabledCopperLayers、allActiveLayers 与层数统计',
  },
  {
    tool_id: 'cli.components_summary_read',
    kind: 'cli_script',
    category: 'cli',
    title: '读取实板全量器件位号、封装、层与锁定统计（只读 CLI）',
    summary: '一键汇总实板全部器件的位号、封装、顶/底层、坐标、旋转、锁定态（PrimitiveLock）与 DNP 计数，支持按位号过滤',
    tags: ['cli', 'components', 'parts', 'lock', 'dnp', 'footprint', '器件', '位号', '只读'],
    builtin_key: 'cli.components_summary_read',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可选：仅返回指定位号列表' },
        limit: { type: 'number', description: '最大返回条数，默认 120' },
      },
    },
    returns_spec: 'total、lockedCount、dnpCount 及精简器件清单',
  },
  {
    tool_id: 'cli.components_geometry_read',
    kind: 'cli_script',
    category: 'cli',
    title: '读取实板器件实体外框、完整焊盘几何与最紧器件间隙 Top-N（只读 CLI）',
    summary:
      '一键聚合 findPrimitives(Component) 真实外框 bbox（mm）与 Pad.getAll() 完整焊盘几何（x/y/w/h/layer/rotation，自动避开 getState_Pads 截断 ID 陷阱），并可选输出同层最紧器件间隙 Top-N，供终审精准核验装配间距与板边净距',
    tags: ['cli', 'components', 'bounds', 'bbox', 'pads', 'clearance', 'gap', 'geometry', '外框', '焊盘', '间隙', '只读'],
    builtin_key: 'cli.components_geometry_read',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可选：仅返回指定位号列表的完整外框与焊盘明细' },
        include_pads: { type: 'boolean', description: '是否附带每颗器件的完整焊盘坐标/尺寸列表，默认传 refs 时为 true，全板时为 false' },
        top_tightest_gaps: { type: 'number', description: '返回全板同层最紧器件外框间隙 Top-N，默认 12（0 关闭）' },
        limit: { type: 'number', description: '器件明细最大条数，默认 80' },
      },
    },
    returns_spec: 'total、components[{ref, footprint, layer, xMm, yMm, rotationDeg, boundsMm, pads[]}] 与 tightestGaps[]',
  },
  {
    tool_id: 'cli.drc_ratlines_read',
    kind: 'cli_script',
    category: 'cli',
    title: '一键只读实板剩余飞线数与 DRC 概况（只读 CLI）',
    summary: '通过原生 CLI 只读检查当前 PCB 剩余未布通飞线条数与在线 DRC 违规概况，不修改任何图元',
    tags: ['cli', 'drc', 'ratlines', 'unrouted', 'check', '飞线', '只读'],
    builtin_key: 'cli.drc_ratlines_read',
    params_schema: {
      type: 'object',
      properties: {
        max_ratlines: { type: 'number', description: '返回飞线明细上限，默认 100' },
      },
    },
    returns_spec: '全板 unroutedCount、byNet、zeroLengthByNet，另附 ratlinesSample 与 drcSummary',
  },
];
