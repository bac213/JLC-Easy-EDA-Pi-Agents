/**
 * Clean Block-First Level 3 + Library 5 Executable Tool RAG Service.
 *
 * Unifies:
 * - Stage 1: Board-free non-rectangular `ModuleBlock` synthesis & persistence (`.eda-agent/pcb-blocks/*.json`)
 * - Stage 2: Exact sub-rect Tetris Macro packing (`packNonRectModuleBlocks`) + atomic `PcbPatch` commit
 * - Stage 3: Library 5 built-in solvers (waking up Rust `ROUTE3D`, `BUS_PLAN`, `TUNE_SINGLE`,
 *            `TUNE_DIFF`, `TUNE_BUS`, `BUS_DIAG`, plus `pour.gnd_plane` and `silk.auto_designators`)
 *            + isolated Worker/VM sandbox script execution & verified persistence
 * - Unified `PcbPatch` validation, atomic canvas commit, undo stack, v4.1 native ops, and 3-strike breaker
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getPcbToolLibraryStore,
  type BuiltinPcbToolDef,
  type PcbToolKind,
  type PcbToolLibraryStore,
  type SearchPcbToolsInput,
  type UpsertScriptToolInput,
} from '../tools/toolLibraryStore.js';
import {
  packNonRectModuleBlocks,
  packNonRectModuleBlocksWithMacroPrior,
  type BlockMacroPackOptions,
  type BlockMacroPackResult,
  type MacroPriorSummary,
} from './blockMacroPacker.js';
import {
  applyNudgesToModuleBlock,
  buildBlockFromSandboxDraft,
  flipBlockSmdToLayer,
  inferBlockStrategy,
  runBlockPreviewRoute,
  scoreAndAutoPolishModuleBlock,
  synthesizeCircularArrayBlock,
  synthesizeEdgeConnectorBankBlock,
  synthesizeIcStarMicroBlock,
  synthesizePassiveArrayBlock,
  synthesizePowerLoopBlock,
  type BlockPartNudge,
} from './blockSynthesizer.js';
import {
  renderLocalBlockColorPng,
  renderMacroPackColorPng,
  type ColorBlockRenderResult,
} from './blockVisualRenderer.js';
import { readPcbBrief, readPcbConstraints } from './briefStore.js';
import { resolveNetRoutingRule } from './localStageService.js';
import { evaluateProposalWithMicroJudge } from './microLayoutPlacer.js';
import {
  previewRouteToLocalCopper,
  type BlockPreviewRoute,
  type CardinalSide,
  type ModuleBlock,
  type ModuleBlockVariant,
  type PlacedModuleBlock,
} from './moduleBlock.js';
import {
  normalizeRefKey,
  validatePcbPatchOffline,
  type PcbPatch,
} from './pcbPatch.js';
import { auditCliScriptSource, type PcbPatchService } from './pcbPatchService.js';
import {
  executePcbSandboxScript,
  staticAuditSandboxScript,
} from './pcbToolSandbox.js';
import {
  diagnoseBusWindowWithRustWorker,
  route3DWithRustWorker,
  runBusPlanRust,
  runTuneBusRust,
  tuneDiffPairWithRustWorker,
  tuneSingleWithRustWorker,
  type BusLaneInput,
  type BusPlanRequestInput,
  type Route3DConnectionInput,
  type TuneBusRequestInput,
  type TuneDiffRequestInput,
  type TuneSingleRequestInput,
} from './rustCoreBridge.js';
import { EDGE, expand, resolveDefaultGndPourLayers, resolveDefaultRoutingLayers, type Scene } from './scene.js';

const PCB_BLOCKS_DIR_REL = '.eda-agent/pcb-blocks';
const PCB_STAGED_DIR_REL = '.eda-agent/pcb-staged';
const SAFE_BLOCK_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,62}[a-zA-Z0-9_-])?$/;
const SAFE_STAGED_ID_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9_.-]{0,78}[a-zA-Z0-9_-])?$/;
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const DEFAULT_CLEARANCE_MM = 0.15;
const MAX_STAGED_HISTORY = 25;

export interface StagedPcbPatchRecord {
  staged_id: string;
  created_at: string;
  source: string;
  label: string;
  status: 'pending_review' | 'applied' | 'superseded';
  applied_checkpoint_id?: string;
  scene_stamp?: string;
  validation_ok: boolean;
  validation_errors: string[];
  patch_summary: ReturnType<typeof validatePcbPatchOffline>['summary'];
  patch: PcbPatch;
  placed_blocks?: PlacedModuleBlock[];
  macro_prior?: MacroPriorSummary;
}

function normalizeIdMapKey(id: string): string {
  return process.platform === 'win32' ? id.toLowerCase() : id;
}

function computeSceneStamp(scene: Scene, lockedRefs: ReadonlyArray<string>): string {
  const refs = scene.parts
    .map(
      (p) =>
        `${normalizeRefKey(p.ref)}:${p.addIntoBom === false ? 'dnp' : 'act'}:${p.fixed ? '1' : '0'}:${Math.round(p.xNm / 1e4)},${Math.round(p.yNm / 1e4)},${Math.round(p.rotation)},${p.layer}`,
    )
    .sort();
  const locks = [...new Set(lockedRefs.map(normalizeRefKey))].sort();
  const liveTrackCount = scene.tracks?.length ?? 0;
  const liveViaCount = (scene.obstacles ?? []).filter((o) => o.type === 'Via').length;
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        board: scene.board,
        outlineMissing: Boolean(scene.outlineMissing),
        holes: scene.boardHoles?.length ?? 0,
        refs,
        locks,
        liveTrackCount,
        liveViaCount,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

function assertValidStagedId(stagedId: string): string {
  const clean = String(stagedId ?? '').trim();
  if (!SAFE_STAGED_ID_RE.test(clean) || clean.includes('..') || WINDOWS_RESERVED_RE.test(clean)) {
    throw new Error(`非法 staged_id "${clean}"`);
  }
  return clean;
}

function assertValidBlockId(blockId: string): string {
  const clean = String(blockId ?? '').trim();
  if (!SAFE_BLOCK_ID_RE.test(clean) || clean.includes('..') || WINDOWS_RESERVED_RE.test(clean)) {
    throw new Error(`非法 block_id "${clean}"：须为字母数字开头、禁止 .. 及系统保留名`);
  }
  return clean;
}

function finiteOr(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function assertCleanRustNumber(val: unknown, label: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(`Rust 求解器参数 ${label} 必须为有限数字`);
  }
  return val;
}

function assertNoControlChars(val: unknown, label: string): void {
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
    summary: '沿圆周或圆弧径向排布 LED/传感器等器件，中心保持中空允许宏观搭积木内嵌其它模块或安装孔',
    tags: ['block', 'circular', 'ring', 'led', 'radial', 'hollow', 'non_rect'],
    builtin_key: 'block.circular_array',
    params_schema: {
      type: 'object',
      required: ['block_id', 'refs'],
      properties: {
        block_id: { type: 'string' },
        refs: { type: 'array', items: { type: 'string' } },
        radius_mm: { type: 'number', description: '可选：半径 mm，省略自动估算最小无碰撞半径' },
        start_deg: { type: 'number', description: '起始角度，默认 0' },
        end_deg: { type: 'number', description: '终止角度，默认 360' },
        inward: { type: 'boolean', description: '是否朝向圆心，默认 true' },
      },
    },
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
        nets: { type: 'array', items: { type: 'string' }, description: '待布线网络名列表' },
        layers: {
          type: 'array',
          items: { type: 'number' },
          description:
            '允许铜层（开放支持 2~8 层：1=Top, 2=Bottom, 15..20=Inner1..Inner6）；省略时自动从实板叠层读取全部启用可布铜层（默认保护专职内层 GND 平面，如 4 层 Top/GND/PWR/Bottom 自动启用 [1, 2, 16]）',
        },
        track_width_mm: { type: 'number', description: '默认线宽 mm，默认 0.20' },
        clearance_mm: { type: 'number', description: '默认间距 mm，默认 0.15' },
        net_widths_mm: { type: 'object', description: '按网络名或前缀通配覆写线宽 mm（如 {"VBUS*": 0.5, "CC*": 0.18}），优先级高于 pcb-constraints.yaml net_rules；粗电源网在细间距焊盘端会自动颈缩出线' },
        net_clearances_mm: { type: 'object', description: '按网络名或前缀通配覆写间距 mm（如 {"VBUS*": 0.2}）' },
        allow_vias: { type: 'boolean', description: '是否允许打过孔换层，默认 true' },
        via_hole_mm: { type: 'number', description: '过孔内径 mm，默认 0.30' },
        via_diameter_mm: { type: 'number', description: '过孔外径 mm，默认 0.60' },
        lock_tracks: { type: 'boolean', description: '是否为关键网导线加锁，默认 false' },
        timeout_ms: { type: 'number', description: '单次路由超时毫秒数（默认 45000，范围 5000~90000）' },
        incremental: {
          type: 'boolean',
          description: '是否开启增量布线（默认 true）：自动识别实板上已继承的块内铜皮与既有过孔，跳过已连通的块内网，仅补跨块未连走廊',
        },
      },
    },
    returns_spec: 'PcbPatch（addTracks + addVias）、already_routed_nets 已连通跳过清单及 unresolved 未布通明细',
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
    tool_id: 'silk.auto_designators',
    kind: 'patch',
    category: 'silkscreen',
    title: '丝印位号防压焊盘自动整理器',
    summary: '为全板或指定器件自动计算不压焊盘、不互相重叠的位号丝印坐标与旋转方向，输出 PcbPatch.moveDesignators',
    tags: ['silkscreen', 'designator', 'ref', 'tidy', 'dfm'],
    builtin_key: 'silk.auto_designators',
    params_schema: {
      type: 'object',
      properties: {
        refs: { type: 'array', items: { type: 'string' }, description: '可选：仅整理指定位号，省略则全板整理' },
        offset_mm: { type: 'number', description: '位号距封装边缘偏移 mm，默认 0.6' },
      },
    },
    returns_spec: 'PcbPatch（moveDesignators）',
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
  // ---- Built-in High-Frequency EasyEDA CLI Recipes (kind = 'cli_script') ----
  {
    tool_id: 'cli.open_or_switch_pcb',
    kind: 'cli_script',
    category: 'cli',
    title: '自动打开或切回 PCB 画布界面（CLI 全功能脚本 + 教学范例）',
    summary: '自动检查当前嘉立创标签页，若停留在原理图/其他页则自动打开并激活本工程 PCB 画布（无 PCB 时可选自动创建）；同时作为库 5 标准 CLI 脚本教学范例，可用 eda_pcb_tool_spec(include_source=true) 查看源码写法',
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
    returns_spec: 'unroutedCount、ratlinesSample 与 drcSummary',
  },
];

const r4 = (n: number) => Math.round(n * 10000) / 10000;

function normalizeWsKey(workspaceDir?: string): string {
  const raw = (workspaceDir ?? '').trim();
  if (!raw) return 'default';
  const abs = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function safeBlockFilePath(workspaceDir: string, blockId: string): string {
  const clean = assertValidBlockId(blockId);
  const dir = path.resolve(workspaceDir, PCB_BLOCKS_DIR_REL);
  const full = path.resolve(dir, `${clean}.json`);
  const rel = path.relative(dir, full);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`block_id 路径越界：${clean}`);
  }
  return full;
}

function projectNetMetaFromBrief(workspaceDir?: string): Record<
  string,
  { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }
> {
  if (!workspaceDir) return {};
  const brief = readPcbBrief(workspaceDir);
  if (!brief) return {};
  const out: Record<
    string,
    { signal_class?: string; priority?: 'critical' | 'high' | 'normal' | 'low' }
  > = {};
  for (const n of brief.nets ?? []) {
    out[n.name] = { signal_class: n.signal_class, priority: n.priority };
  }
  return out;
}

function parseNumericMap(raw: unknown): Record<string, number> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const n = Number(v);
    if (k.trim() && Number.isFinite(n) && n > 0) out[k.trim()] = n;
  }
  return Object.keys(out).length ? out : undefined;
}

function summarizeBlock(block: ModuleBlock) {
  const active =
    block.variants.find((v) => v.variantId === block.activeVariantId) ?? block.variants[0];
  return {
    block_id: block.blockId,
    title: block.title,
    strategy: block.strategy,
    ref_count: block.refs.length,
    refs: block.refs,
    anchor_ref: block.anchorRef,
    edge_preference: block.edgePreference ?? null,
    domain: block.domain ?? 'neutral',
    ...(block.microStatus ? { micro_status: block.microStatus } : {}),
    ...(block.microFallbackReason ? { micro_fallback_reason: block.microFallbackReason } : {}),
    active_variant_id: block.activeVariantId,
    active_variant: active
      ? {
          variant_id: active.variantId,
          label: active.label,
          aabb_mm: { w: active.aabb.width, h: active.aabb.height },
          real_area_mm2: active.realAreaMm2,
          fill_ratio: active.fillRatio,
          collision_rect_count: active.collisionRects.length,
          intra_block_collisions: active.intraBlockCollisions,
          port_count: active.ports.length,
          ports: active.ports.map((p) => ({
            net: p.net,
            side: p.side,
            x_mm: p.localXMm,
            y_mm: p.localYMm,
            ...(p.signalClass ? { signal_class: p.signalClass } : {}),
          })),
          ...(active.judgeScore !== undefined ? { judge_score: active.judgeScore } : {}),
          ...(active.judgeAlertCount !== undefined ? { judge_alert_count: active.judgeAlertCount } : {}),
          ...(active.judgeSummary ? { judge_summary: active.judgeSummary } : {}),
          ...(active.judgeAlerts?.length
            ? {
                judge_alerts: active.judgeAlerts.slice(0, 8).map((a) => ({
                  ref: a.ref,
                  code: a.code,
                  severity: a.severity,
                  hint: a.message,
                  ...(a.suggestedAction ? { fix: a.suggestedAction } : {}),
                })),
              }
            : {}),
          ...(active.previewRoute
            ? {
                preview_route: {
                  engine: active.previewRoute.engine,
                  routed_conns: active.previewRoute.routedConns,
                  total_conns: active.previewRoute.totalConns,
                  via_count: active.previewRoute.viaCount,
                  wirelength_mm: active.previewRoute.totalWirelengthMm,
                  duration_ms: active.previewRoute.durationMs,
                  net_widths_mm: active.previewRoute.netWidthsMm,
                  ...(active.previewRoute.unresolved.length
                    ? { unresolved: active.previewRoute.unresolved }
                    : {}),
                },
              }
            : {}),
          ...(active.localTracks?.length || active.localVias?.length
            ? {
                local_copper: {
                  source: active.localCopperSource ?? 'script',
                  track_polylines: active.localTracks?.length ?? 0,
                  track_segments: (active.localTracks ?? []).reduce(
                    (acc, t) => acc + Math.max(0, t.pointsMm.length - 1),
                    0,
                  ),
                  vias: active.localVias?.length ?? 0,
                },
              }
            : {}),
        }
      : null,
    variants: block.variants.map((v) => ({
      variant_id: v.variantId,
      label: v.label,
      w_mm: v.aabb.width,
      h_mm: v.aabb.height,
      fill_ratio: v.fillRatio,
      intra_collisions: v.intraBlockCollisions,
      ...(v.judgeScore !== undefined ? { judge_score: v.judgeScore } : {}),
    })),
  };
}

function attachPreviewRouteToVariant(
  variant: ModuleBlockVariant,
  previewRoute: BlockPreviewRoute,
): ModuleBlockVariant {
  const hasExplicitScriptCopper =
    variant.localCopperSource === 'script' ||
    (variant.localCopperSource === undefined &&
      Boolean(variant.localTracks?.length || variant.localVias?.length));
  if (hasExplicitScriptCopper) {
    return {
      ...variant,
      localCopperSource: 'script',
      previewRoute,
    };
  }
  const bridged = previewRouteToLocalCopper(previewRoute);
  return {
    ...variant,
    previewRoute,
    localTracks: bridged.localTracks.length ? bridged.localTracks : undefined,
    localVias: bridged.localVias.length ? bridged.localVias : undefined,
    localCopperSource:
      bridged.localTracks.length || bridged.localVias.length ? 'preview_route' : undefined,
  };
}

function layersConnect25D(a: number, b: number): boolean {
  if (a === 0 || a === 12 || a === 3 || b === 0 || b === 12 || b === 3) return true;
  return a === b;
}

function pointToSegDistNm(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const vx = bx - ax;
  const vy = by - ay;
  const lenSq = vx * vx + vy * vy;
  if (lenSq <= 1) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / lenSq));
  return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
}

function segsIntersectNm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const onSeg = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    qx >= Math.min(ox, px) - 1 &&
    qx <= Math.max(ox, px) + 1 &&
    qy >= Math.min(oy, py) - 1 &&
    qy <= Math.max(oy, py) + 1;
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  if (Math.abs(d1) <= 1 && onSeg(cx, cy, dx, dy, ax, ay)) return true;
  if (Math.abs(d2) <= 1 && onSeg(cx, cy, dx, dy, bx, by)) return true;
  if (Math.abs(d3) <= 1 && onSeg(ax, ay, bx, by, cx, cy)) return true;
  if (Math.abs(d4) <= 1 && onSeg(ax, ay, bx, by, dx, dy)) return true;
  return false;
}

function segToSegDistNm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segsIntersectNm(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegDistNm(ax, ay, cx, cy, dx, dy),
    pointToSegDistNm(bx, by, cx, cy, dx, dy),
    pointToSegDistNm(cx, cy, ax, ay, bx, by),
    pointToSegDistNm(dx, dy, ax, ay, bx, by),
  );
}

function pointToBoxDistNm(px: number, py: number, box: Scene['board']): number {
  const dx = px < box.minXNm ? box.minXNm - px : px > box.maxXNm ? px - box.maxXNm : 0;
  const dy = py < box.minYNm ? box.minYNm - py : py > box.maxYNm ? py - box.maxYNm : 0;
  return Math.hypot(dx, dy);
}

function boxToBoxDistNm(a: Scene['board'], b: Scene['board']): number {
  const dx = a.maxXNm < b.minXNm ? b.minXNm - a.maxXNm : b.maxXNm < a.minXNm ? a.minXNm - b.maxXNm : 0;
  const dy = a.maxYNm < b.minYNm ? b.minYNm - a.maxYNm : b.maxYNm < a.minYNm ? a.minYNm - b.maxYNm : 0;
  return Math.hypot(dx, dy);
}

function segToBoxDistNm(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  box: Scene['board'],
): number {
  if (
    (ax >= box.minXNm && ax <= box.maxXNm && ay >= box.minYNm && ay <= box.maxYNm) ||
    (bx >= box.minXNm && bx <= box.maxXNm && by >= box.minYNm && by <= box.maxYNm)
  ) {
    return 0;
  }
  return Math.min(
    segToSegDistNm(ax, ay, bx, by, box.minXNm, box.minYNm, box.maxXNm, box.minYNm),
    segToSegDistNm(ax, ay, bx, by, box.maxXNm, box.minYNm, box.maxXNm, box.maxYNm),
    segToSegDistNm(ax, ay, bx, by, box.maxXNm, box.maxYNm, box.minXNm, box.maxYNm),
    segToSegDistNm(ax, ay, bx, by, box.minXNm, box.maxYNm, box.minXNm, box.minYNm),
  );
}

/**
 * 2.5D copper-aware incremental netlist connection planner for `route.rust_3d`.
 *
 * Detects pads already electrically bridged by inherited intra-block tracks + vias (or manual copper)
 * using layer-aware Union-Find so `route.rust_3d`:
 * 1. Completely skips nets whose pads already belong to a single connected island (`alreadyRoutedNets`).
 * 2. Emits ONLY cross-component MST edges for partially-routed nets (connecting islands across blocks
 *    without ever re-routing already-routed intra-block spans).
 */
export function planIncrementalNetConnections(
  scene: Scene,
  nets: ReadonlyArray<string>,
  opts: {
    effectiveLayers: ReadonlyArray<number>;
    constraints?: ReturnType<typeof readPcbConstraints>;
    overrideWidthsMm?: Record<string, number>;
    overrideClearancesMm?: Record<string, number>;
    defaultWidthMm: number;
    defaultClearanceMm: number;
    usePowerSmartDefault: boolean;
    incremental?: boolean;
  },
): {
  connections: Route3DConnectionInput[];
  alternateConnections: Map<string, Route3DConnectionInput[]>;
  alreadyRoutedNets: string[];
  skippedIntraBlockEdges: number;
  resolvedNetWidthsMm: Record<string, number>;
  minConnWidthNm: number;
  minConnClearNm: number;
  eligibleNetCount: number;
} {
  const incremental = opts.incremental !== false;
  const netSet = new Set(nets);
  const padsByNet = new Map<string, Array<{ partRef: string; pin: Scene['parts'][number]['pins'][number] }>>();
  for (const part of scene.parts) {
    if (part.addIntoBom === false) continue;
    for (const pin of part.pins) {
      if (pin.net && netSet.has(pin.net)) {
        const list = padsByNet.get(pin.net) ?? [];
        list.push({ partRef: part.ref, pin });
        padsByNet.set(pin.net, list);
      }
    }
  }

  // Index existing copper primitives by net for fast 2.5D connectivity Union-Find
  const exactTracksByNet = new Map<string, NonNullable<Scene['tracks']>>();
  const exactTrackIds = new Set<string>();
  for (const tr of scene.tracks ?? []) {
    exactTrackIds.add(tr.id);
    if (!tr.net || !netSet.has(tr.net)) continue;
    const arr = exactTracksByNet.get(tr.net) ?? [];
    arr.push(tr);
    exactTracksByNet.set(tr.net, arr);
  }
  const viasByNet = new Map<string, Array<{ cxNm: number; cyNm: number; radiusNm: number }>>();
  const fallbackBoxesByNet = new Map<string, Array<{ layer: number; bounds: Scene['board'] }>>();
  for (const o of scene.obstacles ?? []) {
    if (!o.net || !netSet.has(o.net)) continue;
    if (o.type === 'Via') {
      const arr = viasByNet.get(o.net) ?? [];
      arr.push({
        cxNm: Math.round((o.bounds.minXNm + o.bounds.maxXNm) * 0.5),
        cyNm: Math.round((o.bounds.minYNm + o.bounds.maxYNm) * 0.5),
        radiusNm: Math.max(
          150_000,
          Math.round(Math.max(o.bounds.maxXNm - o.bounds.minXNm, o.bounds.maxYNm - o.bounds.minYNm) * 0.5),
        ),
      });
      viasByNet.set(o.net, arr);
    } else if (
      // P0-2: Only trust thin axis-aligned Line/Track AABBs when exact `scene.tracks` wasn't captured.
      // Never trust diagonal line AABBs or concave Fill/Region bounding boxes (prevents false air-gap merges!).
      !exactTrackIds.has(o.id) &&
      (o.type === 'Line' || o.type === 'Track') &&
      (o.layer === 1 || o.layer === 2 || o.layer === 12 || (o.layer >= 15 && o.layer <= 44))
    ) {
      const dx = Math.abs(o.bounds.maxXNm - o.bounds.minXNm);
      const dy = Math.abs(o.bounds.maxYNm - o.bounds.minYNm);
      if (Math.min(dx, dy) <= 600_000) {
        const arr = fallbackBoxesByNet.get(o.net) ?? [];
        arr.push({ layer: o.layer, bounds: o.bounds });
        fallbackBoxesByNet.set(o.net, arr);
      }
    }
  }

  // P0-2: 8 µm touch tolerance safely absorbs r4/mil rounding while NEVER bridging real open-circuit air gaps!
  const TOUCH_TOL_NM = 8_000;
  const connections: Route3DConnectionInput[] = [];
  const alternateConnections = new Map<string, Route3DConnectionInput[]>();
  const alreadyRoutedNets: string[] = [];
  let skippedIntraBlockEdges = 0;
  let eligibleNetCount = 0;
  const resolvedNetWidthsMm: Record<string, number> = {};
  let minConnWidthNm = Infinity;
  let minConnClearNm = Infinity;
  let connIdx = 0;

  // P1-1: Preserve Layer 12 for Through-Hole pads so Rust ROUTE3D can exit on any copper layer without gratuitous vias
  const resolvePinLayer = (pinLayer: number): number => {
    if (pinLayer === 12 || pinLayer === 3) return 12;
    if (opts.effectiveLayers.includes(pinLayer)) return pinLayer;
    return pinLayer === 2 ? 2 : 1;
  };

  // P2-1: Iterate deduplicated `netSet` so duplicate entries in `nets[]` never emit duplicate edges
  for (const net of netSet) {
    const list = padsByNet.get(net) ?? [];
    if (list.length < 2) continue;
    eligibleNetCount++;
    const rule = resolveNetRoutingRule(net, {
      constraints: opts.constraints,
      overrideWidthsMm: opts.overrideWidthsMm,
      overrideClearancesMm: opts.overrideClearancesMm,
      defaultWidthMm: opts.defaultWidthMm,
      defaultClearanceMm: opts.defaultClearanceMm,
      usePowerSmartDefault: opts.usePowerSmartDefault,
    });
    resolvedNetWidthsMm[net] = rule.widthMm;

    const padCount = list.length;
    const netTracks = incremental ? (exactTracksByNet.get(net) ?? []) : [];
    const netVias = incremental ? (viasByNet.get(net) ?? []) : [];
    const netBoxes = incremental ? (fallbackBoxesByNet.get(net) ?? []) : [];
    const totalNodes = padCount + netTracks.length + netVias.length + netBoxes.length;
    const parent = Int32Array.from({ length: totalNodes }, (_, idx) => idx);
    const find = (x: number): number => {
      let r = x;
      while (parent[r] !== r) r = parent[r];
      let c = x;
      while (parent[c] !== r) {
        const nxt = parent[c];
        parent[c] = r;
        c = nxt;
      }
      return r;
    };
    const unite = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[ra] = rb;
    };

    if (incremental && (netTracks.length > 0 || netVias.length > 0 || netBoxes.length > 0)) {
      const trackOff = padCount;
      const viaOff = padCount + netTracks.length;
      const boxOff = viaOff + netVias.length;

      // Pad <-> Track / Via / FallbackBox
      for (let pi = 0; pi < padCount; pi++) {
        const pin = list[pi].pin;
        const pLayer = pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1;
        for (let ti = 0; ti < netTracks.length; ti++) {
          const tr = netTracks[ti];
          if (!layersConnect25D(pLayer, tr.layer)) continue;
          if (segToBoxDistNm(tr.a.xNm, tr.a.yNm, tr.b.xNm, tr.b.yNm, pin.bounds) <= tr.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(pi, trackOff + ti);
          }
        }
        for (let vi = 0; vi < netVias.length; vi++) {
          const v = netVias[vi];
          if (pointToBoxDistNm(v.cxNm, v.cyNm, pin.bounds) <= v.radiusNm + TOUCH_TOL_NM) {
            unite(pi, viaOff + vi);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          const bx = netBoxes[bi];
          if (!layersConnect25D(pLayer, bx.layer)) continue;
          if (boxToBoxDistNm(pin.bounds, bx.bounds) <= TOUCH_TOL_NM) {
            unite(pi, boxOff + bi);
          }
        }
      }

      // Track <-> Track / Via / FallbackBox
      for (let i = 0; i < netTracks.length; i++) {
        const t1 = netTracks[i];
        for (let j = i + 1; j < netTracks.length; j++) {
          const t2 = netTracks[j];
          if (!layersConnect25D(t1.layer, t2.layer)) continue;
          if (
            segToSegDistNm(t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm, t2.a.xNm, t2.a.yNm, t2.b.xNm, t2.b.yNm) <=
            (t1.widthNm + t2.widthNm) * 0.5 + TOUCH_TOL_NM
          ) {
            unite(trackOff + i, trackOff + j);
          }
        }
        for (let vi = 0; vi < netVias.length; vi++) {
          const v = netVias[vi];
          if (pointToSegDistNm(v.cxNm, v.cyNm, t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm) <= v.radiusNm + t1.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(trackOff + i, viaOff + vi);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          const bx = netBoxes[bi];
          if (!layersConnect25D(t1.layer, bx.layer)) continue;
          if (segToBoxDistNm(t1.a.xNm, t1.a.yNm, t1.b.xNm, t1.b.yNm, bx.bounds) <= t1.widthNm * 0.5 + TOUCH_TOL_NM) {
            unite(trackOff + i, boxOff + bi);
          }
        }
      }

      // Via <-> Via / FallbackBox
      for (let i = 0; i < netVias.length; i++) {
        const v1 = netVias[i];
        for (let j = i + 1; j < netVias.length; j++) {
          const v2 = netVias[j];
          if (Math.hypot(v1.cxNm - v2.cxNm, v1.cyNm - v2.cyNm) <= v1.radiusNm + v2.radiusNm + TOUCH_TOL_NM) {
            unite(viaOff + i, viaOff + j);
          }
        }
        for (let bi = 0; bi < netBoxes.length; bi++) {
          if (pointToBoxDistNm(v1.cxNm, v1.cyNm, netBoxes[bi].bounds) <= v1.radiusNm + TOUCH_TOL_NM) {
            unite(viaOff + i, boxOff + bi);
          }
        }
      }

      // FallbackBox <-> FallbackBox
      for (let i = 0; i < netBoxes.length; i++) {
        for (let j = i + 1; j < netBoxes.length; j++) {
          if (!layersConnect25D(netBoxes[i].layer, netBoxes[j].layer)) continue;
          if (boxToBoxDistNm(netBoxes[i].bounds, netBoxes[j].bounds) <= TOUCH_TOL_NM) {
            unite(boxOff + i, boxOff + j);
          }
        }
      }
    }

    // Group pads into already-connected islands
    const compMap = new Map<number, number[]>();
    for (let pi = 0; pi < padCount; pi++) {
      const root = find(pi);
      const arr = compMap.get(root) ?? [];
      arr.push(pi);
      compMap.set(root, arr);
    }
    const components = [...compMap.values()];
    const totalFullEdges = padCount - 1;
    const neededCrossEdges = Math.max(0, components.length - 1);
    skippedIntraBlockEdges += totalFullEdges - neededCrossEdges;

    if (components.length <= 1) {
      alreadyRoutedNets.push(net);
      continue;
    }

    // P2-1: Only active unrouted nets determine base width/clearance for Rust ROUTE3D
    if (rule.widthNm < minConnWidthNm) minConnWidthNm = rule.widthNm;
    if (rule.clearanceNm < minConnClearNm) minConnClearNm = rule.clearanceNm;

    // Component-level Prim's MST: connect only disconnected islands via their closest pad pair,
    // while recording ranked alternate pad pairs (P1-3) for fallback if the closest pad is boxed in!
    const visitedComps = new Set<number>([0]);
    while (visitedComps.size < components.length) {
      let bestCompU = -1;
      let bestCompV = -1;
      let bestD = Infinity;
      for (const cu of visitedComps) {
        for (let cv = 0; cv < components.length; cv++) {
          if (visitedComps.has(cv)) continue;
          for (const u of components[cu]) {
            for (const v of components[cv]) {
              const d = Math.hypot(
                list[u].pin.xNm - list[v].pin.xNm,
                list[u].pin.yNm - list[v].pin.yNm,
              );
              if (d < bestD) {
                bestD = d;
                bestCompU = cu;
                bestCompV = cv;
              }
            }
          }
        }
      }
      if (bestCompU < 0 || bestCompV < 0) break;
      visitedComps.add(bestCompV);

      const pairs: Array<{ u: number; v: number; d: number }> = [];
      for (const u of components[bestCompU]) {
        for (const v of components[bestCompV]) {
          pairs.push({
            u,
            v,
            d: Math.hypot(list[u].pin.xNm - list[v].pin.xNm, list[u].pin.yNm - list[v].pin.yNm),
          });
        }
      }
      pairs.sort((p1, p2) => p1.d - p2.d);
      const id = `c_${++connIdx}`;
      const makeConn = (pair: { u: number; v: number }, altSuffix?: number): Route3DConnectionInput => {
        const a = list[pair.u].pin;
        const b = list[pair.v].pin;
        return {
          id: altSuffix ? `${id}_alt${altSuffix}` : id,
          net,
          fromLayer: resolvePinLayer(a.layer),
          toLayer: resolvePinLayer(b.layer),
          fromPt: { xNm: a.xNm, yNm: a.yNm },
          toPt: { xNm: b.xNm, yNm: b.yNm },
          fromBounds: a.bounds,
          toBounds: b.bounds,
          priority: 1,
          widthNm: rule.widthNm,
          clearanceNm: rule.clearanceNm,
        };
      };
      connections.push(makeConn(pairs[0]));
      if (pairs.length > 1) {
        alternateConnections.set(
          id,
          pairs.slice(1, 4).map((p, idx) => makeConn(p, idx + 1)),
        );
      }
    }
  }

  return {
    connections,
    alternateConnections,
    alreadyRoutedNets,
    skippedIntraBlockEdges,
    resolvedNetWidthsMm,
    minConnWidthNm: Number.isFinite(minConnWidthNm) ? minConnWidthNm : Math.round(opts.defaultWidthMm * 1e6),
    minConnClearNm: Number.isFinite(minConnClearNm) ? minConnClearNm : Math.round(opts.defaultClearanceMm * 1e6),
    eligibleNetCount,
  };
}

async function buildRoute3DPatchFromScene(
  scene: Scene,
  params: Record<string, unknown>,
  workspaceDir?: string,
): Promise<{
  patch: PcbPatch;
  routedSegments: number;
  viaCount: number;
  unresolved: Array<{ id: string; net: string; reason: string }>;
  alreadyRoutedNets: string[];
  skippedIntraBlockEdges: number;
  existingTracksRespected: number;
  durationMs: number;
  netWidthsMm: Record<string, number>;
  layersUsed: number[];
}> {
  const nets = Array.isArray(params.nets)
    ? (params.nets as unknown[]).map((s) => String(s ?? '').trim()).filter(Boolean)
    : [];
  if (nets.length === 0) {
    throw new Error('route.rust_3d 需要非空 nets[] 网络列表');
  }
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
    : undefined;
  const effectiveLayers = resolveDefaultRoutingLayers(scene, {
    ...(explicitLayers?.length ? { requestedLayers: explicitLayers } : {}),
  });
  const routeTimeoutMs = Math.max(5_000, Math.min(90_000, finiteOr(params.timeout_ms, 45_000)));
  const explicitTrackWidth = params.track_width_mm !== undefined;
  const trackWidthMm = Math.max(0.1, Math.min(5, finiteOr(params.track_width_mm, 0.2)));
  const clearanceMm = Math.max(0.1, Math.min(2, finiteOr(params.clearance_mm, 0.15)));
  const viaHoleMm = Math.max(0.15, Math.min(1.5, finiteOr(params.via_hole_mm, 0.3)));
  const viaDiamMm = Math.max(viaHoleMm + 0.2, Math.min(3.0, finiteOr(params.via_diameter_mm, 0.6)));
  const allowVias = params.allow_vias !== false;
  const lockTracks = params.lock_tracks === true;
  const incremental = params.incremental !== false;
  const overrideWidthsMm = parseNumericMap(params.net_widths_mm);
  const overrideClearancesMm = parseNumericMap(params.net_clearances_mm);
  const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;

  // Pass exact existing track capsules via `existingLines` and exclude their IDs from bloated AABB `obstacles`
  const exactTrackIds = new Set<string>();
  const existingLines = (scene.tracks ?? []).map((tr) => {
    exactTrackIds.add(tr.id);
    return {
      layer: tr.layer,
      net: tr.net,
      widthNm: tr.widthNm,
      a: tr.a,
      b: tr.b,
    };
  });

  const sceneHasPours = (scene.obstacles ?? []).some((o) => o.type === 'Pour' || o.type === 'Poured');
  const allPads: Array<{ id: string; net: string; layer: number; center: { xNm: number; yNm: number }; bounds: Scene['parts'][number]['pins'][number]['bounds'] }> = [];
  // P0-1: Exclude dynamic copper pours (`Pour`/`Poured`) so copper layers remain routable and repour automatically
  const allObstacles: Array<{ layer: number; net: string; bounds: Scene['board'] }> = scene.obstacles
    .filter((o) => !exactTrackIds.has(o.id) && o.type !== 'Pour' && o.type !== 'Poured')
    .map((o) => ({
      layer: o.type === 'Via' || o.type === 'BoardVoid' || o.layer === 11 ? 12 : o.layer,
      net: o.net,
      bounds: o.bounds,
    }));

  for (const part of scene.parts) {
    if (part.addIntoBom === false) continue;
    for (const pin of part.pins) {
      allPads.push({
        id: `${part.ref}.${pin.number}`,
        net: pin.net,
        layer: pin.layer === 12 || pin.layer === 3 ? 12 : pin.layer === 2 ? 2 : 1,
        center: { xNm: pin.xNm, yNm: pin.yNm },
        bounds: pin.bounds,
      });
    }
    for (const hole of part.holes ?? []) {
      allObstacles.push({
        layer: hole.kind === 'copper' ? hole.layer : 12,
        net: hole.net ?? '',
        bounds: hole.bounds,
      });
    }
  }

  const plan = planIncrementalNetConnections(scene, nets, {
    effectiveLayers,
    constraints,
    overrideWidthsMm,
    overrideClearancesMm,
    defaultWidthMm: trackWidthMm,
    defaultClearanceMm: clearanceMm,
    usePowerSmartDefault: !explicitTrackWidth,
    incremental,
  });

  if (plan.eligibleNetCount === 0) {
    throw new Error(`指定网络 ${nets.join(', ')} 在当前 PCB 上不足 2 个可连焊盘`);
  }
  if (plan.connections.length === 0) {
    return {
      patch: {
        label: `route-rust3d-${nets.length}-nets-already-routed`,
        source: 'library_tool',
      },
      routedSegments: 0,
      viaCount: 0,
      unresolved: [],
      alreadyRoutedNets: plan.alreadyRoutedNets,
      skippedIntraBlockEdges: plan.skippedIntraBlockEdges,
      existingTracksRespected: existingLines.length,
      durationMs: 0,
      netWidthsMm: plan.resolvedNetWidthsMm,
      layersUsed: effectiveLayers,
    };
  }

  const usable = expand(scene.board, -EDGE);
  // Keep grid base width at a fine-pitch neck-down floor (<= 0.15 mm) whenever wide power nets are present
  const hasWideConn = plan.connections.some((c) => (c.widthNm ?? plan.minConnWidthNm) > 200_000);
  const gridBaseWidthNm = hasWideConn
    ? Math.max(100_000, Math.min(plan.minConnWidthNm, 150_000))
    : Math.max(100_000, plan.minConnWidthNm);

  // Adaptive tight routing window (+14 mm apron around target connections, clamped to board)
  // speeds up regional multi-layer batches dramatically; falls back to full board if cropped run leaves unresolved edges.
  let cMinX = Infinity, cMinY = Infinity, cMaxX = -Infinity, cMaxY = -Infinity;
  for (const c of plan.connections) {
    cMinX = Math.min(cMinX, c.fromBounds.minXNm, c.toBounds.minXNm);
    cMinY = Math.min(cMinY, c.fromBounds.minYNm, c.toBounds.minYNm);
    cMaxX = Math.max(cMaxX, c.fromBounds.maxXNm, c.toBounds.maxXNm);
    cMaxY = Math.max(cMaxY, c.fromBounds.maxYNm, c.toBounds.maxYNm);
  }
  const APRON_NM = 14_000_000;
  const croppedWindow = {
    minXNm: Math.max(scene.board.minXNm, cMinX - APRON_NM),
    minYNm: Math.max(scene.board.minYNm, cMinY - APRON_NM),
    maxXNm: Math.min(scene.board.maxXNm, cMaxX + APRON_NM),
    maxYNm: Math.min(scene.board.maxYNm, cMaxY + APRON_NM),
  };
  const boardArea = Math.max(1, (scene.board.maxXNm - scene.board.minXNm) * (scene.board.maxYNm - scene.board.minYNm));
  const cropArea = Math.max(1, (croppedWindow.maxXNm - croppedWindow.minXNm) * (croppedWindow.maxYNm - croppedWindow.minYNm));
  const useCropped = cropArea < boardArea * 0.72;
  const initialWindow = useCropped ? croppedWindow : scene.board;

  const boxOverlaps = (a: Scene['board'], b: Scene['board']) =>
    a.maxXNm >= b.minXNm && a.minXNm <= b.maxXNm && a.maxYNm >= b.minYNm && a.minYNm <= b.maxYNm;
  const filterForWindow = (
    win: Scene['board'],
    lines: typeof existingLines,
    obs: typeof allObstacles,
    pads: typeof allPads,
  ) => {
    if (win === scene.board) return { lines, obs, pads };
    const ext = expand(win, 2_000_000);
    return {
      lines: lines.filter((l) => {
        const lxMin = Math.min(l.a.xNm, l.b.xNm) - l.widthNm;
        const lxMax = Math.max(l.a.xNm, l.b.xNm) + l.widthNm;
        const lyMin = Math.min(l.a.yNm, l.b.yNm) - l.widthNm;
        const lyMax = Math.max(l.a.yNm, l.b.yNm) + l.widthNm;
        return lxMax >= ext.minXNm && lxMin <= ext.maxXNm && lyMax >= ext.minYNm && lyMin <= ext.maxYNm;
      }),
      obs: obs.filter((o) => boxOverlaps(o.bounds, ext)),
      pads: pads.filter((p) => boxOverlaps(p.bounds, ext)),
    };
  };

  const initFiltered = filterForWindow(initialWindow, existingLines, allObstacles, allPads);
  let res = await route3DWithRustWorker(
    {
      gridNm: 50_800,
      trackWidthNm: gridBaseWidthNm,
      clearanceNm: Math.max(100_000, plan.minConnClearNm),
      viaHoleNm: Math.round(viaHoleMm * 1e6),
      viaDiameterNm: Math.round(viaDiamMm * 1e6),
      allowVias,
      layers: effectiveLayers,
      window: initialWindow,
      usable,
      obstacles: initFiltered.obs,
      existingLines: initFiltered.lines,
      pads: initFiltered.pads,
      connections: plan.connections,
    },
    { timeoutMs: routeTimeoutMs },
  );
  if (!res) {
    throw new Error('Rust eda-core-cli 二进制不可用，无法执行 route.rust_3d');
  }

  let allTracks = [...res.tracks];
  let allVias = [...res.vias];
  let totalDurationMs = res.durationMs;
  let remainingUnresolved = res.unresolved;

  // If cropped regional window left unresolved connections (e.g. needed a wider detour), retry them on full board!
  if (useCropped && remainingUnresolved.length > 0) {
    const unresolvedIdSet = new Set(remainingUnresolved.map((u) => u.connId));
    const retryConns = plan.connections.filter((c) => unresolvedIdSet.has(c.id));
    if (retryConns.length > 0) {
      const runningLines = [
        ...existingLines,
        ...allTracks.map((t) => ({ layer: t.layer, net: t.net, widthNm: t.widthNm, a: t.a, b: t.b })),
      ];
      const runningObs = [
        ...allObstacles,
        ...allVias.map((v) => {
          const vr = Math.round(v.diameterNm * 0.5);
          return {
            layer: 12,
            net: v.net,
            bounds: { minXNm: v.xNm - vr, minYNm: v.yNm - vr, maxXNm: v.xNm + vr, maxYNm: v.yNm + vr },
          };
        }),
      ];
      const fullRetry = await route3DWithRustWorker(
        {
          gridNm: 50_800,
          trackWidthNm: gridBaseWidthNm,
          clearanceNm: Math.max(100_000, plan.minConnClearNm),
          viaHoleNm: Math.round(viaHoleMm * 1e6),
          viaDiameterNm: Math.round(viaDiamMm * 1e6),
          allowVias,
          layers: effectiveLayers,
          window: scene.board,
          usable,
          obstacles: runningObs,
          existingLines: runningLines,
          pads: allPads,
          connections: retryConns,
        },
        { timeoutMs: routeTimeoutMs },
      );
      if (fullRetry) {
        totalDurationMs += fullRetry.durationMs;
        allTracks.push(...fullRetry.tracks);
        allVias.push(...fullRetry.vias);
        remainingUnresolved = fullRetry.unresolved;
      }
    }
  }

  const finalUnresolved: Array<{ id: string; net: string; reason: string }> = [];

  // P1-3: Alternate-pad fallback for multi-pad islands when the closest pad was boxed in by Stage-1 traces
  if (remainingUnresolved.length > 0 && plan.alternateConnections.size > 0) {
    const runningExistingLines = [
      ...existingLines,
      ...allTracks.map((t) => ({
        layer: t.layer,
        net: t.net,
        widthNm: t.widthNm,
        a: t.a,
        b: t.b,
      })),
    ];
    const runningObstacles = [
      ...allObstacles,
      ...allVias.map((v) => {
        const vr = Math.round(v.diameterNm * 0.5);
        return {
          layer: 12,
          net: v.net,
          bounds: {
            minXNm: v.xNm - vr,
            minYNm: v.yNm - vr,
            maxXNm: v.xNm + vr,
            maxYNm: v.yNm + vr,
          },
        };
      }),
    ];
    for (const u of remainingUnresolved) {
      const alts = plan.alternateConnections.get(u.connId) ?? [];
      let rescued = false;
      for (const altConn of alts) {
        const altWidthNm = altConn.widthNm ?? plan.minConnWidthNm;
        const altBaseWidthNm =
          altWidthNm > 200_000 ? Math.max(100_000, Math.min(altWidthNm, 150_000)) : Math.max(100_000, altWidthNm);
        const retryRes = await route3DWithRustWorker(
          {
            gridNm: 50_800,
            trackWidthNm: altBaseWidthNm,
            clearanceNm: Math.max(100_000, altConn.clearanceNm ?? plan.minConnClearNm),
            viaHoleNm: Math.round(viaHoleMm * 1e6),
            viaDiameterNm: Math.round(viaDiamMm * 1e6),
            allowVias,
            layers: effectiveLayers,
            window: scene.board,
            usable,
            obstacles: runningObstacles,
            existingLines: runningExistingLines,
            pads: allPads,
            connections: [altConn],
          },
          { timeoutMs: routeTimeoutMs },
        );
        if (retryRes) {
          totalDurationMs += retryRes.durationMs;
          if (retryRes.unresolved.length === 0 && retryRes.tracks.length > 0) {
            allTracks.push(...retryRes.tracks);
            allVias.push(...retryRes.vias);
            for (const t of retryRes.tracks) {
              runningExistingLines.push({ layer: t.layer, net: t.net, widthNm: t.widthNm, a: t.a, b: t.b });
            }
            for (const v of retryRes.vias) {
              const vr = Math.round(v.diameterNm * 0.5);
              runningObstacles.push({
                layer: 12,
                net: v.net,
                bounds: { minXNm: v.xNm - vr, minYNm: v.yNm - vr, maxXNm: v.xNm + vr, maxYNm: v.yNm + vr },
              });
            }
            rescued = true;
            break;
          }
        }
      }
      if (!rescued) {
        finalUnresolved.push({ id: u.connId, net: u.net, reason: u.reason });
      }
    }
  } else {
    for (const u of remainingUnresolved) {
      finalUnresolved.push({ id: u.connId, net: u.net, reason: u.reason });
    }
  }

  const addTracks: NonNullable<PcbPatch['addTracks']> = allTracks.map((t) => ({
    net: t.net,
    layer: t.layer,
    widthMm: r4(t.widthNm / 1e6),
    pointsMm: [
      [r4(t.a.xNm / 1e6), r4(t.a.yNm / 1e6)],
      [r4(t.b.xNm / 1e6), r4(t.b.yNm / 1e6)],
    ],
    ...(lockTracks ? { lock: true } : {}),
  }));
  const addVias: NonNullable<PcbPatch['addVias']> = allVias.map((v) => ({
    net: v.net,
    xMm: r4(v.xNm / 1e6),
    yMm: r4(v.yNm / 1e6),
    holeMm: r4(v.holeNm / 1e6),
    diameterMm: r4(v.diameterNm / 1e6),
  }));
  return {
    patch: {
      label: `route-rust3d-${nets.length}-nets`,
      source: 'library_tool',
      ...(addTracks.length ? { addTracks } : {}),
      ...(addVias.length ? { addVias } : {}),
      ...(sceneHasPours && (addTracks.length > 0 || addVias.length > 0) ? { rebuildCopper: true } : {}),
    },
    routedSegments: addTracks.length,
    viaCount: addVias.length,
    unresolved: finalUnresolved,
    alreadyRoutedNets: plan.alreadyRoutedNets,
    skippedIntraBlockEdges: plan.skippedIntraBlockEdges,
    existingTracksRespected: existingLines.length,
    durationMs: totalDurationMs,
    netWidthsMm: plan.resolvedNetWidthsMm,
    layersUsed: effectiveLayers,
  };
}

function buildGndPlanePourPatch(scene: Scene, params: Record<string, unknown>): PcbPatch {
  const net = typeof params.net === 'string' && params.net.trim() ? params.net.trim() : 'GND';
  const explicitLayers = Array.isArray(params.layers)
    ? (params.layers as unknown[]).map(Number).filter((n) => n === 1 || n === 2 || (n >= 15 && n <= 44))
    : undefined;
  const insetMm = Math.max(0.2, Math.min(5, finiteOr(params.inset_mm, 0.5)));
  const fillMethod = params.fill_method === 'grid' ? 'grid' : 'solid';

  const minX = r4(scene.board.minXNm / 1e6 + insetMm);
  const minY = r4(scene.board.minYNm / 1e6 + insetMm);
  const maxX = r4(scene.board.maxXNm / 1e6 - insetMm);
  const maxY = r4(scene.board.maxYNm / 1e6 - insetMm);
  if (minX >= maxX || minY >= maxY) {
    throw new Error('当前板框过小，内缩后无法生成有效铺铜区域');
  }
  const rectPoly: Array<[number, number]> = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
  ];

  const targetLayers = resolveDefaultGndPourLayers(scene, explicitLayers);
  return {
    label: `pour-${net}-L${targetLayers.join('+')}`,
    source: 'library_tool',
    addPours: targetLayers.map((layer) => ({
      net,
      layer,
      polygonMm: rectPoly,
      fillMethod,
      pourName: `PI_${net}_L${layer}`,
      priority: 1,
    })),
    rebuildCopper: true,
  };
}

function buildSilkAutoDesignatorsPatch(
  scene: Scene,
  params: Record<string, unknown>,
  lockedSet: ReadonlySet<string> = new Set(),
): PcbPatch {
  const filterSet = Array.isArray(params.refs)
    ? new Set((params.refs as unknown[]).map((r) => normalizeRefKey(String(r ?? ''))).filter(Boolean))
    : null;
  const offsetMm = Math.max(0.3, Math.min(3.0, finiteOr(params.offset_mm, 0.65)));

  const occupied: Array<{ minX: number; minY: number; maxX: number; maxY: number }> = scene.parts.map(
    (p) => ({
      minX: p.bounds.minXNm / 1e6,
      minY: p.bounds.minYNm / 1e6,
      maxX: p.bounds.maxXNm / 1e6,
      maxY: p.bounds.maxYNm / 1e6,
    }),
  );
  const bMinX = scene.board.minXNm / 1e6 + 0.4;
  const bMinY = scene.board.minYNm / 1e6 + 0.4;
  const bMaxX = scene.board.maxXNm / 1e6 - 0.4;
  const bMaxY = scene.board.maxYNm / 1e6 - 0.4;

  const moveDesignators: NonNullable<PcbPatch['moveDesignators']> = [];
  for (const part of scene.parts) {
    if (part.addIntoBom === false) continue;
    if (part.fixed || lockedSet.has(normalizeRefKey(part.ref))) continue;
    if (filterSet && !filterSet.has(normalizeRefKey(part.ref))) continue;
    const minX = part.bounds.minXNm / 1e6;
    const minY = part.bounds.minYNm / 1e6;
    const maxX = part.bounds.maxXNm / 1e6;
    const maxY = part.bounds.maxYNm / 1e6;
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const textW = Math.max(1.2, part.ref.length * 0.55);
    const textH = 0.9;

    const candidates: Array<{ x: number; y: number; rot: number }> = [
      { x: cx, y: maxY + offsetMm + textH * 0.5, rot: 0 },
      { x: cx, y: minY - offsetMm - textH * 0.5, rot: 0 },
      { x: maxX + offsetMm + textW * 0.5, y: cy, rot: 0 },
      { x: minX - offsetMm - textW * 0.5, y: cy, rot: 0 },
      { x: cx, y: cy, rot: 0 },
    ];
    let picked: { x: number; y: number; rot: number } | null = null;
    for (const c of candidates) {
      const box = {
        minX: c.x - textW * 0.5,
        minY: c.y - textH * 0.5,
        maxX: c.x + textW * 0.5,
        maxY: c.y + textH * 0.5,
      };
      if (box.minX < bMinX || box.maxX > bMaxX || box.minY < bMinY || box.maxY > bMaxY) continue;
      const hits = occupied.some(
        (o) =>
          !(box.maxX + 0.15 <= o.minX || o.maxX + 0.15 <= box.minX || box.maxY + 0.15 <= o.minY || o.maxY + 0.15 <= box.minY),
      );
      if (!hits || (c.x === cx && c.y === cy)) {
        picked = c;
        occupied.push(box);
        break;
      }
    }
    if (!picked) {
      const clampedX = Math.max(bMinX + textW * 0.5, Math.min(bMaxX - textW * 0.5, cx));
      const clampedY = Math.max(bMinY + textH * 0.5, Math.min(bMaxY - textH * 0.5, cy));
      picked = { x: clampedX, y: clampedY, rot: 0 };
      occupied.push({
        minX: clampedX - textW * 0.5,
        minY: clampedY - textH * 0.5,
        maxX: clampedX + textW * 0.5,
        maxY: clampedY + textH * 0.5,
      });
    }
    moveDesignators.push({
      ref: part.ref,
      xMm: r4(picked.x),
      yMm: r4(picked.y),
      rotationDeg: picked.rot,
    });
  }

  return {
    label: `silk-tidy-${moveDesignators.length}`,
    source: 'library_tool',
    moveDesignators,
  };
}

export function createBlockFirstService(args: {
  patchService: PcbPatchService;
  toolStore?: PcbToolLibraryStore;
}) {
  const toolStore = args.toolStore ?? getPcbToolLibraryStore();
  toolStore.registerBuiltins(BUILTIN_PCB_TOOLS);

  const memoryBlocks = new Map<string, Map<string, ModuleBlock>>();
  const memoryStaged = new Map<string, Map<string, StagedPcbPatchRecord>>();

  function safeStagedFilePath(workspaceDir: string, stagedId: string): string {
    const clean = assertValidStagedId(stagedId);
    const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
    const full = path.resolve(dir, `${clean}.json`);
    const rel = path.relative(dir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`staged_id 路径越界：${clean}`);
    }
    return full;
  }

  function saveStagedPatch(
    workspaceDir: string | undefined,
    record: Omit<StagedPcbPatchRecord, 'staged_id' | 'created_at' | 'status'> & { staged_id?: string },
  ): StagedPcbPatchRecord {
    const stagedId = assertValidStagedId(
      record.staged_id ??
        `stg_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    );
    const fullRecord: StagedPcbPatchRecord = {
      staged_id: stagedId,
      created_at: new Date().toISOString(),
      status: 'pending_review',
      source: record.source,
      label: record.label,
      ...(record.scene_stamp ? { scene_stamp: record.scene_stamp } : {}),
      validation_ok: record.validation_ok,
      validation_errors: record.validation_errors,
      patch_summary: record.patch_summary,
      patch: record.patch,
      ...(record.placed_blocks ? { placed_blocks: record.placed_blocks } : {}),
      ...(record.macro_prior ? { macro_prior: record.macro_prior } : {}),
    };
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryStaged.get(wsKey) ?? new Map<string, StagedPcbPatchRecord>();

    // Supersede earlier pending records from the same source so stale drafts never pile up
    for (const [mk, prev] of map.entries()) {
      if (prev.status === 'pending_review' && prev.source === record.source && mk !== normalizeIdMapKey(stagedId)) {
        const sup: StagedPcbPatchRecord = { ...prev, status: 'superseded' };
        map.set(mk, sup);
        if (workspaceDir) {
          try {
            fs.writeFileSync(safeStagedFilePath(workspaceDir, prev.staged_id), JSON.stringify(sup, null, 2), 'utf8');
          } catch { /* ignore */ }
        }
      }
    }

    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, stagedId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(fullRecord, null, 2), 'utf8');
      // Prune oldest files beyond MAX_STAGED_HISTORY
      try {
        const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
        const files = fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isFile() && e.name.endsWith('.json'))
          .map((e) => ({ name: e.name, mtime: fs.statSync(path.join(dir, e.name)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const stale of files.slice(MAX_STAGED_HISTORY)) {
          fs.rmSync(path.join(dir, stale.name), { force: true });
        }
      } catch { /* ignore */ }
    }
    map.set(normalizeIdMapKey(stagedId), fullRecord);
    memoryStaged.set(wsKey, map);
    return fullRecord;
  }

  function loadStagedPatch(workspaceDir: string | undefined, stagedId: string): StagedPcbPatchRecord | null {
    const clean = assertValidStagedId(stagedId);
    const wsKey = normalizeWsKey(workspaceDir);
    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, clean);
      if (fs.existsSync(fullPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as StagedPcbPatchRecord;
          if (parsed?.staged_id && parsed.patch) return parsed;
        } catch {
          /* ignore corrupted */
        }
      }
    }
    return memoryStaged.get(wsKey)?.get(normalizeIdMapKey(clean)) ?? null;
  }

  function listStagedPatches(workspaceDir?: string): Array<Omit<StagedPcbPatchRecord, 'patch' | 'placed_blocks'>> {
    const wsKey = normalizeWsKey(workspaceDir);
    const merged = new Map<string, StagedPcbPatchRecord>();
    if (workspaceDir) {
      const dir = path.resolve(workspaceDir, PCB_STAGED_DIR_REL);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as StagedPcbPatchRecord;
            if (raw?.staged_id && raw.patch) merged.set(normalizeIdMapKey(raw.staged_id), raw);
          } catch {
            /* ignore */
          }
        }
      }
    }
    const mem = memoryStaged.get(wsKey);
    if (mem) {
      for (const [k, v] of mem) merged.set(normalizeIdMapKey(k), v);
    }
    return [...merged.values()]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, 20)
      .map(({ patch: _p, placed_blocks: _pb, ...meta }) => meta);
  }

  function markStagedPatchApplied(
    workspaceDir: string | undefined,
    stagedId: string,
    checkpointId?: string,
  ): void {
    const existing = loadStagedPatch(workspaceDir, stagedId);
    if (!existing) return;
    const updated: StagedPcbPatchRecord = {
      ...existing,
      status: 'applied',
      ...(checkpointId ? { applied_checkpoint_id: checkpointId } : {}),
    };
    if (workspaceDir) {
      const fullPath = safeStagedFilePath(workspaceDir, stagedId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(updated, null, 2), 'utf8');
    }
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryStaged.get(wsKey) ?? new Map<string, StagedPcbPatchRecord>();
    map.set(normalizeIdMapKey(stagedId), updated);
    memoryStaged.set(wsKey, map);
  }

  async function executeBuiltinCliTool(
    builtinKey: string,
    params: Record<string, unknown>,
    workspaceDir?: string,
    session?: string,
  ): Promise<Record<string, unknown>> {
    switch (builtinKey) {
      case 'cli.open_or_switch_pcb': {
        return args.patchService.runCliScript({
          script: OPEN_OR_SWITCH_PCB_CLI_SCRIPT,
          params,
          session,
          callerRole: 'pcb_floorplan',
          readOnly: false,
          noCommandGroup: true,
        });
      }
      case 'cli.import_changes': {
        return args.patchService.runNativeOp({
          op: {
            action: 'import_changes',
            ...(typeof params.schematic_uuid === 'string' && params.schematic_uuid.trim()
              ? { schematicUuid: params.schematic_uuid.trim() }
              : {}),
            force: params.force !== false,
          },
          workspaceDir,
          session,
        });
      }
      case 'cli.board_info': {
        const script = `
const boardInfo = eda.dmt_Board && eda.dmt_Board.getCurrentBoardInfo ? await eda.dmt_Board.getCurrentBoardInfo() : null;
const layers = eda.pcb_Layer && eda.pcb_Layer.getAllLayers ? await eda.pcb_Layer.getAllLayers() : [];
const parts = eda.pcb_PrimitiveComponent && eda.pcb_PrimitiveComponent.getAll ? await eda.pcb_PrimitiveComponent.getAll() : [];
const lines = eda.pcb_PrimitiveLine && eda.pcb_PrimitiveLine.getAll ? await eda.pcb_PrimitiveLine.getAll() : [];
const vias = eda.pcb_PrimitiveVia && eda.pcb_PrimitiveVia.getAll ? await eda.pcb_PrimitiveVia.getAll() : [];
const pours = eda.pcb_PrimitivePour && eda.pcb_PrimitivePour.getAll ? await eda.pcb_PrimitivePour.getAll() : [];
return {
  board: boardInfo,
  layerCount: Array.isArray(layers) ? layers.length : 0,
  layers: Array.isArray(layers) ? layers.slice(0, 24).map((l) => ({ id: l.id, name: l.name, type: l.type, status: l.layerStatus ?? l.status })) : [],
  counts: { parts: parts.length, tracks: lines.length, vias: vias.length, pours: pours.length },
};`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.design_rules_summary': {
        const script = `
const drcApi = eda.pcb_Drc || {};
const cfg = typeof drcApi.getCurrentRuleConfiguration === 'function'
  ? await drcApi.getCurrentRuleConfiguration()
  : (typeof drcApi.getRuleConfiguration === 'function' ? await drcApi.getRuleConfiguration() : null);
return { ruleConfiguration: cfg };`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.board_outline_read': {
        const cap = await args.patchService.captureLiveScene(session, { allowMissingOutline: true });
        const s = cap.scene;
        if (s.outlineMissing) {
          return {
            ok: true,
            has_outline: false,
            board_mm: null,
            polygon_vertex_count: 0,
            hole_count: 0,
            board_area_mm2: null,
            note: '当前 PCB 边框层 (Layer 11) 尚未绘制板框；可直接继续 Phase 1 局部成块，试拼后用 eda_pcb_set_board_outline 绘制板框',
          };
        }
        return {
          ok: true,
          has_outline: true,
          board_mm: {
            minX: r4(s.board.minXNm / 1e6),
            minY: r4(s.board.minYNm / 1e6),
            maxX: r4(s.board.maxXNm / 1e6),
            maxY: r4(s.board.maxYNm / 1e6),
            width: r4((s.board.maxXNm - s.board.minXNm) / 1e6),
            height: r4((s.board.maxYNm - s.board.minYNm) / 1e6),
          },
          polygon_vertex_count: s.boardPolygon?.length ?? 0,
          hole_count: s.boardHoles?.length ?? 0,
          board_area_mm2: s.boardAreaMm2 ?? null,
        };
      }
      case 'cli.layers_stackup_read': {
        const script = `
const layers = eda.pcb_Layer?.getAllLayers ? await eda.pcb_Layer.getAllLayers() : [];
const active = (Array.isArray(layers) ? layers : []).filter((l) => l && l.layerStatus !== 0 && l.layerStatus !== 'NOT_USED');
const copper = active.filter((l) => l.id === 1 || l.id === 2 || (l.id >= 15 && l.id <= 44));
return {
  copperLayerCount: copper.length,
  enabledCopperLayers: copper.map((l) => ({ id: l.id, name: l.name, type: l.type, status: l.layerStatus ?? l.status })),
  allActiveLayers: active.slice(0, 40).map((l) => ({ id: l.id, name: l.name, type: l.type })),
};`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.components_summary_read': {
        const script = `
const comps = eda.pcb_PrimitiveComponent?.getAll ? await eda.pcb_PrimitiveComponent.getAll() : [];
const filterSet = Array.isArray(args.refs) && args.refs.length ? new Set(args.refs.map((r) => String(r).trim().toUpperCase())) : null;
const lim = typeof args.limit === 'number' && args.limit > 0 ? Math.min(300, Math.floor(args.limit)) : 120;
const items = [];
let lockedCount = 0;
let dnpCount = 0;
for (const c of (Array.isArray(comps) ? comps : [])) {
  const ref = String(c.getState_Designator ? c.getState_Designator() : (c.designator ?? '')).trim();
  const locked = Boolean(c.getState_PrimitiveLock ? c.getState_PrimitiveLock() : c.primitiveLock);
  const bom = c.getState_AddIntoBom ? c.getState_AddIntoBom() : c.addIntoBom;
  const dnp = bom === false;
  if (locked) lockedCount++;
  if (dnp) dnpCount++;
  if (filterSet && !filterSet.has(ref.toUpperCase())) continue;
  if (items.length < lim) {
    items.push({
      ref,
      layer: c.getState_Layer ? c.getState_Layer() : c.layer,
      xMil: c.getState_X ? c.getState_X() : c.x,
      yMil: c.getState_Y ? c.getState_Y() : c.y,
      rot: c.getState_Rotation ? c.getState_Rotation() : c.rotation,
      locked,
      dnp,
    });
  }
}
return { total: Array.isArray(comps) ? comps.length : 0, lockedCount, dnpCount, returned: items.length, components: items };`;
        return args.patchService.runCliScript({ script, params, session, readOnly: true });
      }
      case 'cli.drc_ratlines_read': {
        const [rats, drc] = await Promise.all([
          args.patchService.runNativeOp({
            op: {
              action: 'ratlines',
              maxRatlines: typeof params.max_ratlines === 'number' ? params.max_ratlines : 100,
            },
            session,
          }),
          args.patchService.runNativeOp({
            op: {
              action: 'detailed_drc',
              includeGroups: true,
            },
            session,
          }),
        ]);
        const ratList = Array.isArray(rats.ratlines) ? rats.ratlines : [];
        const drcGroups = Array.isArray(drc.groups) ? (drc.groups as Array<Record<string, unknown>>) : [];
        const nonEmptyDrcGroups = drcGroups.filter((g) => {
          const c = typeof g?.count === 'number' ? g.count : Array.isArray(g?.items) ? g.items.length : 0;
          return c > 0;
        });
        return {
          ok: true,
          unroutedCount: typeof rats.unroutedCount === 'number' ? rats.unroutedCount : ratList.length,
          ratlinesSample: ratList.slice(0, 30),
          drcSummary: {
            passed: drc.passed,
            errorCount: drc.errorCount,
            warningCount: drc.warningCount,
            groups: (nonEmptyDrcGroups.length > 0 ? nonEmptyDrcGroups : drcGroups).slice(0, 24),
          },
        };
      }
      default:
        throw new Error(`未知内置 CLI 工具：${builtinKey}`);
    }
  }

  function saveBlock(workspaceDir: string | undefined, block: ModuleBlock): string | null {
    // Validate blockId BEFORE mutating memoryBlocks or filesystem!
    const cleanId = assertValidBlockId(block.blockId);
    const normalizedBlock = cleanId === block.blockId ? block : { ...block, blockId: cleanId };
    let savedPath: string | null = null;
    if (workspaceDir) {
      const fullPath = safeBlockFilePath(workspaceDir, cleanId);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, JSON.stringify(normalizedBlock, null, 2), 'utf8');
      savedPath = fullPath;
    }
    const wsKey = normalizeWsKey(workspaceDir);
    const map = memoryBlocks.get(wsKey) ?? new Map<string, ModuleBlock>();
    map.set(normalizeIdMapKey(cleanId), normalizedBlock);
    memoryBlocks.set(wsKey, map);
    return savedPath;
  }

  function loadAllBlocks(workspaceDir?: string): ModuleBlock[] {
    const wsKey = normalizeWsKey(workspaceDir);
    const merged = new Map<string, ModuleBlock>();
    if (workspaceDir) {
      const dir = path.resolve(workspaceDir, PCB_BLOCKS_DIR_REL);
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(dir, entry.name), 'utf8')) as ModuleBlock;
            if (raw?.blockId && Array.isArray(raw.variants) && raw.variants.length > 0) {
              merged.set(normalizeIdMapKey(raw.blockId), raw);
            }
          } catch {
            /* ignore corrupted json */
          }
        }
      }
    }
    const mem = memoryBlocks.get(wsKey);
    if (mem) {
      for (const [k, v] of mem) merged.set(normalizeIdMapKey(k), v);
    }
    return [...merged.values()].sort((a, b) => a.blockId.localeCompare(b.blockId));
  }

  function getLockedRefs(scene: Scene | undefined, workspaceDir?: string): string[] {
    return [...args.patchService.resolveLockedRefs(scene, workspaceDir)];
  }

  async function resolveScene(
    sceneOverride?: Scene,
    session?: string,
    opts?: { allowMissingOutline?: boolean },
  ): Promise<Scene> {
    if (sceneOverride) return sceneOverride;
    const cap = await args.patchService.captureLiveScene(session, opts);
    return cap.scene;
  }

  /**
   * Dispatch any built-in Library 5 tool by `builtin_key`.
   */
  async function executeBuiltinTool(
    builtinKey: string,
    scene: Scene,
    params: Record<string, unknown>,
    workspaceDir?: string,
  ): Promise<{
    resultKind: PcbToolKind;
    block?: ModuleBlock;
    patch?: PcbPatch;
    meta?: Record<string, unknown>;
    analysis?: unknown;
  }> {
    const netMeta = projectNetMetaFromBrief(workspaceDir);
    const blockId = builtinKey.startsWith('block.')
      ? assertValidBlockId(String(params.block_id ?? params.blockId ?? 'block_1'))
      : String(params.block_id ?? params.blockId ?? 'block_1').trim();
    let refs = Array.isArray(params.refs)
      ? (params.refs as unknown[]).map((r) => String(r ?? '').trim()).filter(Boolean)
      : [];
    if (refs.length === 0 && builtinKey.startsWith('block.') && workspaceDir) {
      const brief = readPcbBrief(workspaceDir);
      const foundMod = brief?.modules?.find(
        (m) => m.id.toLowerCase() === blockId.toLowerCase() || m.name.toLowerCase() === blockId.toLowerCase(),
      );
      if (foundMod?.refs?.length) refs = foundMod.refs;
    }
    const edgePref =
      typeof (params.edge_preference ?? params.edge) === 'string' &&
      ['N', 'S', 'E', 'W'].includes(String(params.edge_preference ?? params.edge).toUpperCase())
        ? (String(params.edge_preference ?? params.edge).toUpperCase() as CardinalSide)
        : null;

    switch (builtinKey) {
      case 'block.ic_star_micro': {
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const block = await synthesizeIcStarMicroBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          anchorRef: typeof params.anchor_ref === 'string' ? params.anchor_ref : undefined,
          edgePreference: edgePref,
          microTier: params.micro_tier === 'turbo' ? 'turbo' : 'fast',
          judgeMode: params.judge_mode === 'copper' ? 'copper' : 'balanced',
          allowBottomFlip: typeof params.allow_bottom_flip === 'boolean' ? params.allow_bottom_flip : undefined,
          defaultLayer: params.default_layer === 1 || params.default_layer === 2 ? (params.default_layer as 1 | 2) : undefined,
          netMeta,
          constraints,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.passive_array': {
        const block = synthesizePassiveArrayBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.power_loop': {
        const block = await synthesizePowerLoopBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          anchorRef: typeof params.anchor_ref === 'string' ? params.anchor_ref : undefined,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.edge_connector_bank': {
        const block = synthesizeEdgeConnectorBankBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'block.circular_array': {
        const block = synthesizeCircularArrayBlock(scene, {
          blockId,
          title: typeof params.title === 'string' ? params.title : undefined,
          refs,
          edgePreference: edgePref,
          netMeta,
          params,
        });
        return { resultKind: 'block', block };
      }
      case 'route.rust_3d': {
        const routed = await buildRoute3DPatchFromScene(scene, params, workspaceDir);
        const meta = {
          routed_segments: routed.routedSegments,
          via_count: routed.viaCount,
          layers_used: routed.layersUsed,
          unresolved: routed.unresolved,
          already_routed_nets: routed.alreadyRoutedNets,
          skipped_intra_block_edges: routed.skippedIntraBlockEdges,
          existing_tracks_respected: routed.existingTracksRespected,
          duration_ms: routed.durationMs,
          net_widths_mm: routed.netWidthsMm,
        };
        if (routed.routedSegments === 0 && routed.viaCount === 0 && routed.unresolved.length === 0) {
          return {
            resultKind: 'analyze',
            analysis: {
              status: 'already_routed',
              message: `全部 ${routed.alreadyRoutedNets.length} 个目标网络已由继承块内铜皮或既有走线连通，无需重复布线。`,
              ...meta,
            },
            meta,
          };
        }
        return {
          resultKind: 'patch',
          patch: routed.patch,
          meta,
        };
      }
      case 'route.bus_plan': {
        const req = params.request as BusPlanRequestInput;
        if (!req || typeof req !== 'object' || !Array.isArray(req.lanes) || req.lanes.length === 0) {
          throw new Error('route.bus_plan 缺少有效 request: BusPlanRequestInput（需含 lanes[]）');
        }
        assertCleanRustNumber(req.gridNm, 'gridNm');
        assertCleanRustNumber(req.pitchNm, 'pitchNm');
        assertCleanRustNumber(req.laneWidthNm, 'laneWidthNm');
        assertCleanRustNumber(req.clearanceNm, 'clearanceNm');
        assertCleanRustNumber(req.viaDiameterNm, 'viaDiameterNm');
        assertCleanRustNumber(req.viaHoleNm, 'viaHoleNm');
        assertCleanRustNumber(req.viaGapNm, 'viaGapNm');
        const res = await runBusPlanRust(req);
        if (!res) throw new Error('Rust eda-core-cli 不可用，无法运行 BUS_PLAN');
        const laneNetById = new Map(req.lanes.map((l) => [l.laneId, l.net]));
        const addVias: NonNullable<PcbPatch['addVias']> = res.vias.map((v) => ({
          net: laneNetById.get(v.laneId) ?? v.laneId,
          xMm: r4(v.xNm / 1e6),
          yMm: r4(v.yNm / 1e6),
          holeMm: r4(req.viaHoleNm / 1e6),
          diameterMm: r4(req.viaDiameterNm / 1e6),
        }));
        const meta = {
          lane_count: res.laneCount,
          crossing_count: res.crossingCount,
          layer_changes: res.layerChanges,
          physical_barrels: res.physicalBarrels,
          optimality_proved: res.optimalityProved,
          plan_corridors: res.planCorridors,
          duration_ms: res.durationMs,
        };
        if (addVias.length === 0) {
          return { resultKind: 'analyze', analysis: { status: 'planar_zero_via', ...meta }, meta };
        }
        return {
          resultKind: 'patch',
          patch: {
            label: `bus-plan-${res.laneCount}-lanes`,
            source: 'library_tool',
            addVias,
          },
          meta,
        };
      }
      case 'route.tune_single': {
        const req = params.request as TuneSingleRequestInput;
        if (!req || typeof req !== 'object' || !req.zone || typeof req.zone !== 'object') {
          throw new Error('route.tune_single 缺少有效 request.zone 参数');
        }
        assertCleanRustNumber(req.zone.layer, 'zone.layer');
        assertCleanRustNumber(req.zone.widthNm, 'zone.widthNm');
        assertCleanRustNumber(req.targetLenNm, 'targetLenNm');
        assertNoControlChars(req.net, 'net');
        const res = await tuneSingleWithRustWorker(req);
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-single-${req.net}`,
            source: 'library_tool',
            addTracks: [
              {
                net: req.net,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.points.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
            ],
          },
          meta: {
            bumps_placed: res.bumpsPlaced,
            total_len_mm: res.totalLenMm,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'route.tune_diff_pair': {
        const req = params.request as TuneDiffRequestInput;
        if (!req || typeof req !== 'object' || !req.zone || typeof req.zone !== 'object') {
          throw new Error('route.tune_diff_pair 缺少有效 request.zone 参数');
        }
        assertCleanRustNumber(req.zone.layer, 'zone.layer');
        assertCleanRustNumber(req.zone.widthNm, 'zone.widthNm');
        assertCleanRustNumber(req.targetLenNm, 'targetLenNm');
        assertNoControlChars(req.pairName, 'pairName');
        assertNoControlChars(req.posNet, 'posNet');
        assertNoControlChars(req.negNet, 'negNet');
        const res = await tuneDiffPairWithRustWorker(req);
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-diff-${req.pairName}`,
            source: 'library_tool',
            addTracks: [
              {
                net: req.posNet,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.posPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
              {
                net: req.negNet,
                layer: req.zone.layer,
                widthMm: r4(req.zone.widthNm / 1e6),
                pointsMm: res.negPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
              },
            ],
          },
          meta: {
            bumps_placed: res.bumpsPlaced,
            delta_len_mm: res.deltaLenMm,
            parallel_ratio: res.parallelRatio,
            commit_ready: res.commitReady,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'route.tune_bus': {
        const req = params.request as TuneBusRequestInput;
        if (!req || typeof req !== 'object' || !Array.isArray(req.lanes) || req.lanes.length === 0) {
          throw new Error('route.tune_bus 缺少有效 request.lanes[] 参数');
        }
        assertCleanRustNumber(req.interLaneClearanceNm, 'interLaneClearanceNm');
        assertCleanRustNumber(req.obstacleClearanceNm, 'obstacleClearanceNm');
        assertNoControlChars(req.groupName, 'groupName');
        const res = await runTuneBusRust(req);
        if (!res) throw new Error('Rust eda-core-cli 不可用，无法运行 TUNE_BUS');
        const laneById = new Map(req.lanes.map((l) => [l.laneId, l]));
        const addTracks: NonNullable<PcbPatch['addTracks']> = [];
        for (const outLane of res.lanes) {
          const spec = laneById.get(outLane.laneId);
          const layer = spec?.tuneLayer ?? 1;
          const widthMm = r4((spec?.widthNm ?? 200_000) / 1e6);
          const primaryNet = spec ? (spec.kind === 'diff_pair' ? spec.posNet : spec.net) : outLane.laneId;
          if (outLane.posPoints.length >= 2) {
            addTracks.push({
              net: primaryNet,
              layer,
              widthMm,
              pointsMm: outLane.posPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
            });
          }
          if (outLane.negPoints.length >= 2 && spec?.kind === 'diff_pair') {
            addTracks.push({
              net: spec.negNet,
              layer,
              widthMm,
              pointsMm: outLane.negPoints.map((pt) => [r4(pt.xNm / 1e6), r4(pt.yNm / 1e6)] as [number, number]),
            });
          }
        }
        return {
          resultKind: 'patch',
          patch: {
            label: `tune-bus-${req.groupName}`,
            source: 'library_tool',
            addTracks,
          },
          meta: {
            lane_count: res.laneCount,
            target_delay_fs: res.targetDelayFs,
            max_group_skew_fs: res.maxGroupSkewFs,
            duration_ms: res.durationMs,
          },
        };
      }
      case 'pour.gnd_plane': {
        const patch = buildGndPlanePourPatch(scene, params);
        return { resultKind: 'patch', patch };
      }
      case 'silk.auto_designators': {
        const lockedSet = args.patchService.resolveLockedRefs(scene, workspaceDir);
        const patch = buildSilkAutoDesignatorsPatch(scene, params, lockedSet);
        return { resultKind: 'patch', patch };
      }
      case 'analyze.diagnose_bus': {
        const lanes = Array.isArray(params.lanes) ? (params.lanes as BusLaneInput[]) : [];
        if (lanes.length === 0) throw new Error('analyze.diagnose_bus 缺少非空 lanes[]');
        const rawLayers = Array.isArray(params.available_layers)
          ? (params.available_layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 64)
          : undefined;
        const layers = resolveDefaultRoutingLayers(scene, {
          ...(rawLayers?.length ? { requestedLayers: rawLayers } : {}),
        });
        const diag = await diagnoseBusWindowWithRustWorker(lanes, layers);
        return { resultKind: 'analyze', analysis: diag };
      }
      case 'analyze.micro_judge': {
        // Support auditing a staged patch (`staged_id`), a saved block (`block_id`), OR live PCB refs!
        const stagedIdParam = typeof params.staged_id === 'string' ? params.staged_id.trim() : '';
        const blockIdParam = typeof params.block_id === 'string' ? params.block_id.trim() : '';
        const judgeMode: 'balanced' | 'copper' = params.judge_mode === 'copper' ? 'copper' : 'balanced';

        if (blockIdParam) {
          const blk = loadAllBlocks(workspaceDir).find(
            (b) => normalizeIdMapKey(b.blockId) === normalizeIdMapKey(blockIdParam),
          );
          if (!blk) throw new Error(`analyze.micro_judge 未找到模块拼块：${blockIdParam}`);
          const scored = await scoreAndAutoPolishModuleBlock(scene, blk, { judgeMode, autoPolish: false, netMeta });
          const av = scored.block.variants.find((v) => v.variantId === scored.block.activeVariantId) ?? scored.block.variants[0];
          return {
            resultKind: 'analyze',
            analysis: {
              source: 'module_block',
              block_id: blk.blockId,
              judge_score: av?.judgeScore ?? null,
              alert_count: av?.judgeAlertCount ?? 0,
              summary: av?.judgeSummary ?? 'unavailable',
              alerts: av?.judgeAlerts ?? [],
            },
          };
        }

        if (stagedIdParam) {
          const staged = loadStagedPatch(workspaceDir, stagedIdParam);
          if (!staged) throw new Error(`analyze.micro_judge 未找到暂存单：${stagedIdParam}`);
          const blocksToEval: ModuleBlock[] = (staged.placed_blocks ?? []).map((pb) => ({
            blockId: pb.blockId,
            strategy: 'staged',
            refs: pb.partsWorld.map((p) => p.ref),
            activeVariantId: pb.variantId,
            variants: [
              {
                variantId: pb.variantId,
                label: 'staged',
                collisionRects: pb.collisionRects,
                aabb: pb.aabb,
                realAreaMm2: pb.realAreaMm2,
                fillRatio: pb.fillRatio,
                ports: [],
                partsRel: pb.partsWorld.map((pw) => ({
                  ref: pw.ref,
                  xMm: pw.xMm,
                  yMm: pw.yMm,
                  rotationDeg: pw.rotationDeg,
                  layer: pw.layer,
                  localBoundsMm: pb.aabb,
                })),
                intraBlockCollisions: 0,
              },
            ],
            createdAt: staged.created_at,
          }));
          const results: Array<Record<string, unknown>> = [];
          for (const blk of blocksToEval) {
            if (refs.length > 0 && !blk.refs.some((r) => refs.some((q) => normalizeRefKey(q) === normalizeRefKey(r)))) {
              continue;
            }
            const scored = await scoreAndAutoPolishModuleBlock(scene, blk, { judgeMode, autoPolish: false, netMeta });
            const av = scored.block.variants[0];
            results.push({
              block_id: blk.blockId,
              judge_score: av?.judgeScore ?? null,
              alert_count: av?.judgeAlertCount ?? 0,
              alerts: av?.judgeAlerts ?? [],
            });
          }
          return { resultKind: 'analyze', analysis: { source: 'staged_patch', staged_id: stagedIdParam, blocks: results } };
        }

        const scopedParts =
          refs.length > 0
            ? scene.parts.filter((p) => refs.some((r) => normalizeRefKey(r) === normalizeRefKey(p.ref)))
            : scene.parts;
        if (scopedParts.length === 0) throw new Error('当前快照无可用器件供 Micro-Judge 诊断');
        // Prefer IC / highest pin-count anchor instead of arbitrary first part
        const anchor = scopedParts
          .slice()
          .sort((a, b) => {
            const icA = /^(U|IC|MCU|DSP|FPGA)\d/i.test(a.ref) ? 1 : 0;
            const icB = /^(U|IC|MCU|DSP|FPGA)\d/i.test(b.ref) ? 1 : 0;
            if (icA !== icB) return icB - icA;
            return b.pins.length - a.pins.length;
          })[0];
        const scopedScene: Scene =
          refs.length > 0 ? { ...scene, selected: scopedParts.map((p) => p.id) } : scene;
        const constraints = workspaceDir ? readPcbConstraints(workspaceDir) : null;
        const evaluated = await evaluateProposalWithMicroJudge(
          scopedScene,
          { anchor: anchor.id, moves: [], skipped: [] },
          {
            judgeMode,
            moduleScope: { anchorRef: anchor.ref, refs: scopedParts.map((p) => p.ref) },
            constraints,
          },
        );
        return { resultKind: 'analyze', analysis: evaluated?.report ?? { status: 'unavailable' } };
      }
      default:
        throw new Error(`未知内置工具 builtin_key: ${builtinKey}`);
    }
  }

  /**
   * Stage 1 entrypoint: build, reshape, or nudge a single non-rectangular `ModuleBlock`.
   * - Auto-infers optimal strategy when omitted (`inferBlockStrategy`).
   * - Supports lightweight `nudges[]` directly on an existing block without script rewrites.
   * - Automatically runs full-block `Micro-Judge` + 1-round deterministic Auto-Polish.
   * - Renders a crisp multimodal semantic color-block PNG (`preview_png_base64`).
   */
  async function buildBlock(req: {
    block_id: string;
    refs?: string[];
    strategy?: string;
    script?: string;
    nudges?: BlockPartNudge[];
    select_variant?: string;
    auto_polish?: boolean;
    allow_bottom_flip?: boolean;
    default_layer?: 1 | 2;
    title?: string;
    anchor_ref?: string;
    edge_preference?: CardinalSide | null;
    domain?: ModuleBlock['domain'];
    heat_weight?: number;
    pinned_world_pos_mm?: ModuleBlock['pinnedWorldPosMm'];
    params?: Record<string, unknown>;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }) {
    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: true });
    const blockId = assertValidBlockId(req.block_id);
    const netMeta = projectNetMetaFromBrief(req.workspaceDir);
    const existingBlock =
      loadAllBlocks(req.workspaceDir).find((b) => normalizeIdMapKey(b.blockId) === normalizeIdMapKey(blockId)) ?? null;

    // Resolve refs: explicit refs, existing block refs, or look up module from pcb-brief.yaml
    const explicitRefs = Array.isArray(req.refs) ? req.refs.filter((r) => typeof r === 'string' && r.trim()) : [];
    let refs = explicitRefs.slice();
    if (refs.length === 0 && existingBlock?.refs?.length) {
      refs = existingBlock.refs;
    }
    if (refs.length === 0 && req.workspaceDir) {
      const brief = readPcbBrief(req.workspaceDir);
      const foundMod = brief?.modules?.find(
        (m) => m.id.toLowerCase() === blockId.toLowerCase() || m.name.toLowerCase() === blockId.toLowerCase(),
      );
      if (foundMod?.refs?.length) refs = foundMod.refs;
    }

    let block: ModuleBlock;
    let inferredStrategy: string | undefined;

    const hasMetadataOnlyUpdate =
      Boolean(existingBlock) &&
      !req.script?.trim() &&
      !req.strategy?.trim() &&
      explicitRefs.length === 0 &&
      !(Array.isArray(req.nudges) && req.nudges.length > 0) &&
      !req.select_variant &&
      req.default_layer === undefined &&
      req.allow_bottom_flip === undefined &&
      (req.pinned_world_pos_mm !== undefined ||
        req.edge_preference !== undefined ||
        req.domain !== undefined ||
        req.heat_weight !== undefined ||
        req.title !== undefined ||
        req.anchor_ref !== undefined);

    if (hasMetadataOnlyUpdate && existingBlock) {
      // Preserve hand-tuned/nudged layout when updating pinned pose or metadata only!
      block = { ...existingBlock, createdAt: new Date().toISOString() };
    } else if (
      existingBlock &&
      !req.script?.trim() &&
      !req.strategy?.trim() &&
      req.allow_bottom_flip === undefined &&
      (req.select_variant || (Array.isArray(req.nudges) && req.nudges.length > 0) || req.default_layer !== undefined)
    ) {
      // Compose select_variant FIRST, then default_layer flip, then explicit nudges cleanly!
      block = existingBlock;
      if (req.select_variant) {
        const foundVar = block.variants.find((v) => v.variantId === req.select_variant);
        if (!foundVar) {
          throw new Error(
            `ModuleBlock ${blockId} 未找到变体 "${req.select_variant}"（可用：${block.variants.map((v) => v.variantId).join(', ')}）`,
          );
        }
        block = { ...block, activeVariantId: foundVar.variantId, createdAt: new Date().toISOString() };
      }
      if (req.default_layer === 1 || req.default_layer === 2) {
        block = flipBlockSmdToLayer(scene, block, req.default_layer, netMeta);
      }
      if (Array.isArray(req.nudges) && req.nudges.length > 0) {
        block = applyNudgesToModuleBlock(scene, block, req.nudges, netMeta);
      }
    } else if (req.script?.trim()) {
      const sb = await executePcbSandboxScript({
        scriptSource: req.script,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params: { ...(req.params ?? {}), block_id: blockId, refs },
      });
      if (!sb.ok || !sb.blockDraft) {
        throw new Error(sb.error ?? '沙盒脚本未返回有效 ModuleBlock 草稿');
      }
      block = buildBlockFromSandboxDraft({
        scene,
        blockId,
        strategy: req.strategy ?? 'ephemeral_script',
        draft: sb.blockDraft,
        title: req.title,
        anchorRef: req.anchor_ref,
        edgePreference: req.edge_preference,
        domain: req.domain,
        netMeta,
      });
    } else {
      const rawStrat = req.strategy?.trim();
      const SHORT_BLOCK_STRATS = new Set([
        'ic_star_micro',
        'passive_array',
        'power_loop',
        'edge_connector_bank',
        'circular_array',
      ]);
      const strategy = rawStrat
        ? SHORT_BLOCK_STRATS.has(rawStrat)
          ? `block.${rawStrat}`
          : rawStrat
        : (() => {
            const auto = inferBlockStrategy(scene, refs, req.anchor_ref);
            inferredStrategy = auto;
            return auto;
          })();
      const runtime = toolStore.getRuntimeL3(strategy);
      if (!runtime) {
        throw new Error(`未在库 5 中找到成块工具：${strategy}（请先用 eda_pcb_tool_search 检索）`);
      }
      if (runtime.disabled) {
        throw new Error(`库 5 工具 ${strategy} 已被禁用`);
      }
      if (runtime.kind !== 'block') {
        throw new Error(`工具 ${strategy} 类型为 "${runtime.kind}"，不是成块工具 (kind="block")`);
      }
      if (runtime.source === 'script' && runtime.script_source) {
        const sb = await executePcbSandboxScript({
          scriptSource: runtime.script_source,
          scene,
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
          params: { ...(req.params ?? {}), block_id: blockId, refs },
        });
        toolStore.recordUsage(strategy, Boolean(sb.ok && sb.blockDraft));
        if (!sb.ok || !sb.blockDraft) {
          throw new Error(sb.error ?? `库 5 脚本工具 ${strategy} 未返回有效 ModuleBlock`);
        }
        block = buildBlockFromSandboxDraft({
          scene,
          blockId,
          strategy,
          draft: sb.blockDraft,
          title: req.title,
          anchorRef: req.anchor_ref,
          edgePreference: req.edge_preference,
          domain: req.domain,
          netMeta,
        });
      } else {
        const execParams: Record<string, unknown> = {
          ...(req.params ?? {}),
          block_id: blockId,
          refs,
          ...(req.title ? { title: req.title } : {}),
          ...(req.anchor_ref ? { anchor_ref: req.anchor_ref } : {}),
          ...(req.edge_preference ? { edge_preference: req.edge_preference } : {}),
          ...(typeof req.allow_bottom_flip === 'boolean' ? { allow_bottom_flip: req.allow_bottom_flip } : {}),
          ...(req.default_layer === 1 || req.default_layer === 2 ? { default_layer: req.default_layer } : {}),
        };
        try {
          const out = await executeBuiltinTool(runtime.builtin_key ?? strategy, scene, execParams, req.workspaceDir);
          if (!out.block) throw new Error(`工具 ${strategy} 未产出 ModuleBlock`);
          toolStore.recordUsage(strategy, true);
          block = out.block;
        } catch (err) {
          toolStore.recordUsage(strategy, false);
          throw err;
        }
      }
      if (req.select_variant) {
        const foundVar = block.variants.find((v) => v.variantId === req.select_variant);
        if (!foundVar) {
          throw new Error(
            `ModuleBlock ${blockId} 未找到变体 "${req.select_variant}"（可用：${block.variants.map((v) => v.variantId).join(', ')}）`,
          );
        }
        block = { ...block, activeVariantId: foundVar.variantId, createdAt: new Date().toISOString() };
      }
      if (req.default_layer === 1 || req.default_layer === 2) {
        block = flipBlockSmdToLayer(scene, block, req.default_layer, netMeta);
      }
      if (Array.isArray(req.nudges) && req.nudges.length > 0) {
        block = applyNudgesToModuleBlock(scene, block, req.nudges, netMeta);
      }
    }

    if (req.pinned_world_pos_mm !== undefined) {
      block = { ...block, pinnedWorldPosMm: req.pinned_world_pos_mm };
    }
    if (req.edge_preference !== undefined) {
      block = { ...block, edgePreference: req.edge_preference };
    }
    if (req.title !== undefined) {
      block = { ...block, title: req.title };
    }
    if (req.anchor_ref !== undefined) {
      block = { ...block, anchorRef: req.anchor_ref };
    }
    if (req.heat_weight !== undefined && Number.isFinite(req.heat_weight)) {
      block = { ...block, heatWeight: req.heat_weight };
    }
    if (req.domain) {
      block = { ...block, domain: req.domain };
    }

    const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;

    // Seamless full-block Micro-Judge objective audit (never silently rotates Agent/Micro poses unless auto_polish=true!)
    const judgeMode = req.params?.judge_mode === 'copper' ? 'copper' : 'balanced';
    const polished = await scoreAndAutoPolishModuleBlock(scene, block, {
      judgeMode,
      autoPolish: req.auto_polish === true,
      netMeta,
      constraints,
    });
    block = polished.block;

    // Millisecond Rust ROUTE3D sandbox preview routing (real pad sizes, NPTH holes, per-net copper widths)
    if (req.params?.preview_route !== false) {
      const activeIdx = Math.max(
        0,
        block.variants.findIndex((v) => v.variantId === block.activeVariantId),
      );
      const activeVar = block.variants[activeIdx];
      if (activeVar) {
        const previewExplicitLayers = Array.isArray(req.params?.layers)
          ? (req.params!.layers as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 1)
          : undefined;
        const previewRoute = await runBlockPreviewRoute(scene, block, activeVar, {
          constraints,
          netWidthsMm: parseNumericMap(req.params?.net_widths_mm),
          netClearancesMm: parseNumericMap(req.params?.net_clearances_mm),
          allowVias: req.params?.allow_vias !== false,
          ...(previewExplicitLayers?.length ? { layers: previewExplicitLayers } : {}),
        });
        if (previewRoute) {
          const nextVariants = block.variants.slice();
          nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
          block = { ...block, variants: nextVariants };
        }
      }
    }

    const savedPath = saveBlock(req.workspaceDir, block);
    const lockedSet = args.patchService.resolveLockedRefs(scene, req.workspaceDir);
    const rendered = await renderLocalBlockColorPng({
      block,
      scene,
      lockedRefs: lockedSet,
    });

    return {
      ok: true,
      ...(inferredStrategy ? { inferred_strategy: inferredStrategy } : {}),
      ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
      block: summarizeBlock(block),
      saved_path: savedPath,
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
            },
          }
        : {}),
    };
  }

  /**
   * Stage 2 entrypoint: Macro Tetris interlocking packer over exact non-rectangular `ModuleBlock[]`.
   * - Seamless `Macro` ONNX warm-start + Lock Inpainting for pinned blocks + dual-style comparison.
   * - Automatically stages valid sandbox patches to `.eda-agent/pcb-staged/` for `pcb_review` landing.
   * - Renders crisp multimodal macro color-block PNG (`preview_png_base64`).
   */
  async function packBlocks(req: {
    block_ids?: string[];
    options?: BlockMacroPackOptions;
    apply?: boolean;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<{
    ok: boolean;
    packed: Omit<BlockMacroPackResult, 'patch'>;
    patch_summary: ReturnType<typeof validatePcbPatchOffline>['summary'];
    validation_ok: boolean;
    validation_errors: string[];
    staged_id?: string;
    applied?: boolean;
    checkpoint_id?: string;
    canvas_result?: Record<string, unknown>;
    preview_png_base64?: string;
    visual_legend?: {
      width_px: number;
      height_px: number;
      nets: ColorBlockRenderResult['netLegend'];
      blocks?: ColorBlockRenderResult['blockLegend'];
    };
    patch: PcbPatch;
  }> {
    const all = loadAllBlocks(req.workspaceDir);
    const chosen =
      req.block_ids && req.block_ids.length > 0
        ? req.block_ids
            .map((id) => all.find((b) => b.blockId === id))
            .filter((b): b is ModuleBlock => Boolean(b))
        : all;
    if (chosen.length === 0) {
      throw new Error('尚无已构建的 ModuleBlock：请先调用 eda_pcb_block_build 为各功能模块成块');
    }

    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });
    const brief = req.workspaceDir ? readPcbBrief(req.workspaceDir) : null;
    const lockedRefs = getLockedRefs(scene, req.workspaceDir);
    let effectiveVirtualBoardMm = req.options?.virtualBoardMm;
    if (scene.outlineMissing && !effectiveVirtualBoardMm) {
      let totalBlockAreaMm2 = 0;
      for (const b of chosen) {
        const v = b.variants.find((x) => x.variantId === b.activeVariantId) ?? b.variants[0];
        if (v) {
          totalBlockAreaMm2 += Math.max(16, (v.aabb.maxX - v.aabb.minX) * (v.aabb.maxY - v.aabb.minY));
        }
      }
      const side = Math.max(40, Math.ceil((Math.sqrt(totalBlockAreaMm2 * 2.4) + 12) / 5) * 5);
      const wMm = Math.ceil((side * 1.2) / 5) * 5;
      const hMm = Math.ceil((side * 0.85) / 5) * 5;
      // Use EasyEDA's standard top-left (0, 0) -> -Y quadrant so preview coords match default eda_pcb_set_board_outline!
      effectiveVirtualBoardMm = { width: wMm, height: hMm, originX: 0, originY: -hMm };
    }
    const isVirtualPack = Boolean(effectiveVirtualBoardMm || scene.outlineMissing);
    const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
    const packed = await packNonRectModuleBlocksWithMacroPrior(scene, chosen, {
      ...(req.options ?? {}),
      ...(effectiveVirtualBoardMm ? { virtualBoardMm: effectiveVirtualBoardMm } : {}),
      brief,
      constraints,
      lockedRefs,
    });
    if (scene.outlineMissing) {
      packed.warnings.unshift(
        '实板尚未绘制板框（Layer 11 为空），本次已按虚拟试拼板框推演并给出 metrics.recommendedBoardMm；请先经 ask_user 与用户确认后调 eda_pcb_set_board_outline 画实板框，再重跑 eda_pcb_block_pack 生成待审 staged_id。',
      );
    }
    const validation = validatePcbPatchOffline(scene, packed.patch, {
      lockedRefs,
      enforceBoardContainment: !isVirtualPack,
      minClearanceMm: DEFAULT_CLEARANCE_MM,
    });

    const rendered = packed.boardInfo
      ? await renderMacroPackColorPng({
          boardBoundsNm: packed.boardInfo.boardBoundsNm,
          boardPolygonNm: packed.boardInfo.boardPolygonNm,
          boardHolesNm: packed.boardInfo.boardHolesNm,
          placedBlocks: packed.placedBlocks,
          staticObstacles: packed.boardInfo.staticObstacles,
          interBlockGapMm: req.options?.interBlockGapMm,
          edgeClearanceMm: req.options?.edgeClearanceMm,
          headerNote: packed.macroPrior
            ? `style=${packed.macroPrior.styleChosen}${packed.macroPrior.used ? ' (Macro ONNX)' : ''}`
            : undefined,
        })
      : null;

    let applied = false;
    let checkpointId: string | undefined;
    let canvasResult: Record<string, unknown> | undefined;
    let stagedId: string | undefined;

    if (req.apply === true) {
      if (!packed.ok || !validation.ok) {
        const { patch, ...restPacked } = packed;
        return {
          ok: false,
          packed: restPacked,
          patch_summary: validation.summary,
          validation_ok: validation.ok,
          validation_errors: validation.errors,
          applied: false,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                  blocks: rendered.blockLegend,
                },
              }
            : {}),
          patch,
        };
      }
      const res = await args.patchService.applyPatch({
        patch: packed.patch,
        workspaceDir: req.workspaceDir,
        session: req.session,
        options: { minClearanceMm: 0.15 },
      });
      applied = res.ok;
      checkpointId = res.checkpointId;
      canvasResult = res.canvasResult;
      if (!res.ok) {
        const { patch, ...restPacked } = packed;
        return {
          ok: false,
          packed: restPacked,
          patch_summary: res.validation.summary,
          validation_ok: false,
          validation_errors: res.validation.errors,
          applied: false,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                  blocks: rendered.blockLegend,
                },
              }
            : {}),
          patch,
        };
      }
    } else if (!isVirtualPack) {
      // Automatically stage real-board sandbox macro-pack result for `pcb_review` audit & landing
      // (Never pollute `.eda-agent/pcb-staged/` with `virtual_board_mm` or outline-less pre-outline estimates!)
      const staged = saveStagedPatch(req.workspaceDir, {
        source: 'block_pack',
        label: packed.patch.label ?? `block-pack-${chosen.length}`,
        scene_stamp: computeSceneStamp(scene, lockedRefs),
        validation_ok: packed.ok && validation.ok,
        validation_errors: validation.errors,
        patch_summary: validation.summary,
        patch: packed.patch,
        placed_blocks: packed.placedBlocks,
        macro_prior: packed.macroPrior,
      });
      stagedId = staged.staged_id;
    }

    const { patch, ...restPacked } = packed;
    return {
      ok: packed.ok && validation.ok,
      packed: restPacked,
      patch_summary: validation.summary,
      validation_ok: validation.ok,
      validation_errors: validation.errors,
      ...(stagedId ? { staged_id: stagedId } : {}),
      ...(req.apply === true ? { applied, checkpoint_id: checkpointId, canvas_result: canvasResult } : {}),
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
              blocks: rendered.blockLegend,
            },
          }
        : {}),
      patch,
    };
  }

  function checkSchematicConsistencyForPatch(
    scene: Scene,
    patch: PcbPatch,
    workspaceDir?: string,
  ): {
    hasBrief: boolean;
    ok: boolean;
    errors: string[];
    warnings: string[];
    missingOnPcb: string[];
    placedDnpRefs: string[];
    unplacedActiveRefs: string[];
    orphanPcbRefs: string[];
    layoutGuidelinesCount: number;
  } {
    const brief = workspaceDir ? readPcbBrief(workspaceDir) : null;
    const errors: string[] = [];
    const warnings: string[] = [];
    const pcbByKey = new Map(scene.parts.map((p) => [normalizeRefKey(p.ref), p]));
    const movedRefSet = new Set((patch.moveParts ?? []).map((m) => normalizeRefKey(m.ref)));

    // Two-pass DNP + active ref collection so cross-module & top-level DNP is never leaked into active refs
    const dnpSet = new Set<string>();
    for (const p of scene.parts) {
      if (p.addIntoBom === false) dnpSet.add(normalizeRefKey(p.ref));
    }
    for (const r of brief?.dnp_refs ?? []) dnpSet.add(normalizeRefKey(r));
    const briefModules = brief?.modules ?? [];
    for (const mod of briefModules) {
      for (const r of mod.dnp_refs ?? []) dnpSet.add(normalizeRefKey(r));
    }
    const expectedActiveRefs = new Set<string>();
    const allBriefRefs = new Set<string>([...dnpSet]);
    for (const mod of briefModules) {
      for (const r of mod.refs ?? []) {
        const k = normalizeRefKey(r);
        allBriefRefs.add(k);
        if (!dnpSet.has(k)) expectedActiveRefs.add(k);
      }
      for (const r of mod.dnp_refs ?? []) allBriefRefs.add(normalizeRefKey(r));
    }

    if (!brief) {
      errors.push('缺少原理图交接简报 .eda-agent/pcb-brief.yaml，无法核验原理图↔实板一致性（请先由 audit 生成简报）');
    }

    const missingOnPcb: string[] = [];
    const unplacedActiveRefs: string[] = [];
    for (const rk of expectedActiveRefs) {
      if (!pcbByKey.has(rk)) missingOnPcb.push(rk);
      else if (movedRefSet.size > 0 && !movedRefSet.has(rk)) unplacedActiveRefs.push(rk);
    }
    if (missingOnPcb.length > 0) {
      errors.push(`原理图简报中有 ${missingOnPcb.length} 颗器件尚未导入到实板 PCB：${missingOnPcb.slice(0, 12).join(', ')}`);
    }
    if (unplacedActiveRefs.length > 0) {
      warnings.push(`沙箱方案尚未覆盖 ${unplacedActiveRefs.length} 颗活动器件（如锁定件或未成块件）：${unplacedActiveRefs.slice(0, 12).join(', ')}`);
    }

    // Catch phantom moved refs AND illegally placed DNP refs!
    const phantomRefs: string[] = [];
    const placedDnpRefs: string[] = [];
    for (const m of patch.moveParts ?? []) {
      const k = normalizeRefKey(m.ref);
      if (!pcbByKey.has(k)) phantomRefs.push(m.ref);
      else if (dnpSet.has(k)) placedDnpRefs.push(m.ref);
    }
    for (const d of patch.moveDesignators ?? []) {
      const k = normalizeRefKey(d.ref);
      if (!pcbByKey.has(k)) phantomRefs.push(d.ref);
    }
    if (phantomRefs.length > 0) {
      errors.push(`沙箱补丁引用了实板不存在的位号：${phantomRefs.slice(0, 10).join(', ')}`);
    }
    if (placedDnpRefs.length > 0) {
      errors.push(`沙箱补丁违规移动了 DNP 不焊器件：${placedDnpRefs.slice(0, 10).join(', ')}`);
    }

    // Check copper net names against known PCB/brief nets
    const knownNets = new Set<string>();
    for (const p of scene.parts) {
      for (const pin of p.pins) {
        if (pin.net?.trim()) knownNets.add(pin.net.trim().toLowerCase());
      }
    }
    for (const n of brief?.nets ?? []) {
      if (n.name?.trim()) knownNets.add(n.name.trim().toLowerCase());
    }
    const unknownNets = new Set<string>();
    for (const tr of patch.addTracks ?? []) {
      if (tr.net && knownNets.size > 0 && !knownNets.has(tr.net.trim().toLowerCase())) unknownNets.add(tr.net);
    }
    for (const via of patch.addVias ?? []) {
      if (via.net && knownNets.size > 0 && !knownNets.has(via.net.trim().toLowerCase())) unknownNets.add(via.net);
    }
    for (const pour of patch.addPours ?? []) {
      if (pour.net && knownNets.size > 0 && !knownNets.has(pour.net.trim().toLowerCase())) unknownNets.add(pour.net);
    }
    if (unknownNets.size > 0) {
      errors.push(`沙箱补丁引用了未知网络名：${[...unknownNets].slice(0, 10).join(', ')}`);
    }

    // Flag orphan active PCB parts missing from brief
    const orphanPcbRefs: string[] = [];
    if (brief && allBriefRefs.size > 0) {
      for (const p of scene.parts) {
        if (p.addIntoBom === false) continue;
        const k = normalizeRefKey(p.ref);
        if (!allBriefRefs.has(k)) orphanPcbRefs.push(p.ref);
      }
      if (orphanPcbRefs.length > 0) {
        warnings.push(`实板存在 ${orphanPcbRefs.length} 颗未登记在 pcb-brief.yaml 中的器件：${orphanPcbRefs.slice(0, 10).join(', ')}`);
      }
    }

    return {
      hasBrief: Boolean(brief),
      ok: errors.length === 0,
      errors,
      warnings,
      missingOnPcb,
      placedDnpRefs,
      unplacedActiveRefs,
      orphanPcbRefs,
      layoutGuidelinesCount: briefModules.reduce((s, m) => s + (m.layout_guidelines?.length ?? 0), 0),
    };
  }

  /**
   * Stage 3 (`pcb_review`) Gatekeeper: cross-checks a staged sandbox patch against real
   * schematic brief (`pcb-brief.yaml` refs/DNP/nets/layout_guidelines), live PCB physical
   * bounds/locks/staleness, and full-board `Micro-Judge` on the STAGED poses (not stale disk blocks),
   * returning a multimodal review color-block PNG.
   */
  async function reviewStagedPatch(req: {
    staged_id?: string;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<Record<string, unknown>> {
    const allStaged = listStagedPatches(req.workspaceDir);
    const pendingFirst = allStaged.find((s) => s.status === 'pending_review') ?? allStaged[0];
    const targetId = req.staged_id?.trim() || pendingFirst?.staged_id;
    if (!targetId) {
      return {
        ok: false,
        error: '当前工程没有待审的沙箱暂存方案（.eda-agent/pcb-staged/ 为空）',
      };
    }
    const staged = loadStagedPatch(req.workspaceDir, targetId);
    if (!staged) {
      return { ok: false, error: `未找到指定沙箱暂存单：${targetId}` };
    }

    const scene = await resolveScene(req.sceneOverride, req.session);
    const lockedRefs = getLockedRefs(scene, req.workspaceDir);
    const currentStamp = computeSceneStamp(scene, lockedRefs);
    const staleBoard = Boolean(staged.scene_stamp && staged.scene_stamp !== currentStamp);

    const val = validatePcbPatchOffline(scene, staged.patch, {
      lockedRefs,
      minClearanceMm: DEFAULT_CLEARANCE_MM,
    });
    const sch = checkSchematicConsistencyForPatch(scene, staged.patch, req.workspaceDir);
    if (staleBoard) {
      sch.warnings.push('自该沙箱方案暂存以来，实板板框/器件集合/锁定约束已发生变化，建议确认或重拼');
    }

    // Run full-board Micro-Judge directly on the STAGED patch poses (NEVER stale disk blocks!)
    const blockJudgeSummary: Array<{
      block_id: string;
      judge_score?: number;
      alert_count: number;
      alerts: Array<{ ref: string; code: string; hint: string }>;
    }> = [];
    let totalJudgeAlerts = 0;
    const netMeta = projectNetMetaFromBrief(req.workspaceDir);
    const stagedBlocksToEval: ModuleBlock[] = (staged.placed_blocks ?? []).map((pb) => ({
      blockId: pb.blockId,
      strategy: 'staged',
      refs: pb.partsWorld.map((p) => p.ref),
      activeVariantId: pb.variantId,
      variants: [
        {
          variantId: pb.variantId,
          label: 'staged',
          collisionRects: pb.collisionRects,
          aabb: pb.aabb,
          realAreaMm2: pb.realAreaMm2,
          fillRatio: pb.fillRatio,
          ports: [],
          partsRel: pb.partsWorld.map((pw) => ({
            ref: pw.ref,
            xMm: pw.xMm,
            yMm: pw.yMm,
            rotationDeg: pw.rotationDeg,
            layer: pw.layer,
            localBoundsMm: pb.aabb,
          })),
          intraBlockCollisions: 0,
        },
      ],
      createdAt: staged.created_at,
    }));

    for (const blk of stagedBlocksToEval) {
      const scored = await scoreAndAutoPolishModuleBlock(scene, blk, {
        autoPolish: false,
        netMeta,
      });
      const av = scored.block.variants[0];
      const alerts = av?.judgeAlerts ?? [];
      totalJudgeAlerts += alerts.length;
      blockJudgeSummary.push({
        block_id: blk.blockId,
        ...(av?.judgeScore !== undefined ? { judge_score: av.judgeScore } : {}),
        alert_count: alerts.length,
        alerts: alerts.slice(0, 5).map((a) => ({ ref: a.ref, code: a.code, hint: a.message })),
      });
    }

    // Render multimodal review PNG with static obstacles included
    let rendered: ColorBlockRenderResult | null = null;
    if (staged.placed_blocks && staged.placed_blocks.length > 0) {
      const owned = new Set<string>();
      for (const pb of staged.placed_blocks) {
        for (const pw of pb.partsWorld) owned.add(normalizeRefKey(pw.ref));
      }
      const staticObs = scene.parts
        .filter((p) => p.addIntoBom !== false && !owned.has(normalizeRefKey(p.ref)))
        .map((p) => ({
          minX: r4(p.bounds.minXNm / 1e6),
          minY: r4(p.bounds.minYNm / 1e6),
          maxX: r4(p.bounds.maxXNm / 1e6),
          maxY: r4(p.bounds.maxYNm / 1e6),
          ref: p.ref,
          layer: p.pins.some((pin) => pin.layer === 12 || pin.layer === 3) ? 3 : p.layer === 2 ? 2 : 1,
          kind: 'part' as const,
        }));
      rendered = await renderMacroPackColorPng({
        boardBoundsNm: scene.board,
        boardPolygonNm: scene.boardPolygon,
        boardHolesNm: scene.boardHoles,
        placedBlocks: staged.placed_blocks,
        staticObstacles: staticObs,
        interBlockGapMm: 1.0,
        edgeClearanceMm: 0.5,
        headerNote: `REVIEW ${staged.staged_id} (${staged.status})`,
      });
    }

    const readyToLand = val.ok && sch.ok && staged.status !== 'applied';
    return {
      ok: true,
      verdict: readyToLand ? 'pass' : 'fail',
      ready_to_land: readyToLand,
      staged_id: staged.staged_id,
      status: staged.status,
      stale_board: staleBoard,
      source: staged.source,
      label: staged.label,
      created_at: staged.created_at,
      patch_summary: val.summary,
      physical_validation: {
        ok: val.ok,
        errors: val.errors,
        warnings: val.warnings,
      },
      schematic_consistency: {
        has_brief: sch.hasBrief,
        ok: sch.ok,
        errors: sch.errors,
        warnings: sch.warnings,
        missing_on_pcb: sch.missingOnPcb,
        placed_dnp_refs: sch.placedDnpRefs,
        unplaced_active_refs: sch.unplacedActiveRefs,
        orphan_pcb_refs: sch.orphanPcbRefs,
        layout_guidelines_count: sch.layoutGuidelinesCount,
      },
      micro_judge_overview: {
        blocks_checked: blockJudgeSummary.length,
        total_alerts: totalJudgeAlerts,
        blocks: blockJudgeSummary,
      },
      ...(rendered
        ? {
            preview_png_base64: rendered.pngBase64,
            visual_legend: {
              width_px: rendered.widthPx,
              height_px: rendered.heightPx,
              nets: rendered.netLegend,
              blocks: rendered.blockLegend,
            },
          }
        : {}),
    };
  }

  /**
   * Stage 3 (`pcb_review`) Gatekeeper: atomically land a reviewed staged patch onto the live PCB.
   * Rejects already-applied staged patches and enforces schematic/brief/DNP consistency before landing.
   */
  async function applyStagedPatch(req: {
    staged_id: string;
    workspaceDir?: string;
    session?: string;
    enforce_board_containment?: boolean;
    min_clearance_mm?: number;
  }) {
    const staged = loadStagedPatch(req.workspaceDir, req.staged_id);
    if (!staged) {
      return { ok: false, error: `未找到沙箱暂存单：${req.staged_id}` };
    }
    if (staged.status === 'applied') {
      return {
        ok: false,
        error: `沙箱暂存单 ${staged.staged_id} 已于此前落盘（checkpoint=${staged.applied_checkpoint_id ?? 'unknown'}），禁止重复落盘`,
      };
    }
    const scene = await resolveScene(undefined, req.session);
    const sch = checkSchematicConsistencyForPatch(scene, staged.patch, req.workspaceDir);
    if (!sch.ok) {
      return {
        ok: false,
        staged_id: staged.staged_id,
        error: `原理图一致性核验未通过，拒绝落盘：${sch.errors.join('；')}`,
        schematic_consistency: sch,
      };
    }
    const res = await args.patchService.applyPatch({
      patch: staged.patch,
      workspaceDir: req.workspaceDir,
      session: req.session,
      options: {
        enforceBoardContainment: req.enforce_board_containment,
        minClearanceMm: req.min_clearance_mm ?? DEFAULT_CLEARANCE_MM,
      },
    });
    if (res.ok) {
      markStagedPatchApplied(req.workspaceDir, staged.staged_id, res.checkpointId);
    }
    return {
      ...res,
      ...(res.checkpointId ? { checkpoint_id: res.checkpointId } : {}),
      staged_id: staged.staged_id,
    };
  }

  /**
   * Library 5 L3 unified runner:
   * - `mode: "cli_doc"`    -> progressive `lceda-pro doc` query (never dumps full namespace)
   * - `mode: "cli_script"` -> guarded live EasyEDA JS execution (board properties/setup/rules)
   * - `mode: "sandbox"`    -> isolated pure-VM sandbox JS (`pcb`, `geometry`, `blockBuilder`, `patchBuilder`)
   * - `mode: "tool"`       -> dispatches any Library 5 `tool_id` (builtin solver, sandbox script, or saved `cli_script`)
   */
  async function runTool(req: {
    mode?: 'tool' | 'sandbox' | 'cli_doc' | 'cli_script';
    tool_id?: string;
    script?: string;
    params?: Record<string, unknown>;
    doc_target?: 'api' | 'format';
    doc_search?: string;
    doc_class?: string;
    doc_method?: string;
    read_only?: boolean;
    block_id?: string;
    boundModuleId?: string;
    apply?: boolean;
    include_patch?: boolean;
    timeout_ms?: number;
    expectedKind?: PcbToolKind;
    callerRole?: string;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }): Promise<Record<string, unknown>> {
    const params = req.params ?? {};
    const inferredMode: 'tool' | 'sandbox' | 'cli_doc' | 'cli_script' =
      req.mode ??
      (req.doc_target || req.doc_search || req.doc_class
        ? 'cli_doc'
        : req.tool_id?.trim()
          ? 'tool'
          : 'sandbox');

    // Mode A: Progressive EasyEDA CLI `doc` lookup
    if (inferredMode === 'cli_doc') {
      return args.patchService.runCliDoc({
        target: req.doc_target,
        search: req.doc_search,
        className: req.doc_class,
        methodName: req.doc_method,
      });
    }

    // Mode B: Guarded inline EasyEDA CLI JS execution
    if (inferredMode === 'cli_script') {
      if (!req.script?.trim()) {
        throw new Error('mode="cli_script" 必须提供 script 源码');
      }
      return args.patchService.runCliScript({
        script: req.script,
        params,
        session: req.session,
        callerRole: req.callerRole,
        readOnly: req.read_only === true,
        timeoutMs: req.timeout_ms,
      });
    }

    // Mode C: Inline ephemeral sandbox script
    if (inferredMode === 'sandbox' && req.script?.trim()) {
      const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });
      const sb = await executePcbSandboxScript({
        scriptSource: req.script,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params,
        timeoutMs: req.timeout_ms,
      });
      if (!sb.ok) {
        return { ok: false, source: 'ephemeral_script', duration_ms: sb.durationMs, logs: sb.logs, error: sb.error };
      }
      if (req.expectedKind && sb.resultKind !== req.expectedKind) {
        return {
          ok: false,
          source: 'ephemeral_script',
          duration_ms: sb.durationMs,
          logs: sb.logs,
          error: `脚本输出类型不符：契约声明 kind="${req.expectedKind}"，实际返回 "${String(sb.resultKind)}"`,
        };
      }
      if (sb.resultKind === 'block' && sb.blockDraft) {
        const rawBlockId =
          req.block_id?.trim() ||
          (typeof params.block_id === 'string' && params.block_id.trim() ? params.block_id.trim() : '') ||
          (req.callerRole === 'pcb_layout' && req.boundModuleId?.trim() ? req.boundModuleId.trim() : '') ||
          'script_block';
        if (
          req.callerRole === 'pcb_layout' &&
          req.boundModuleId?.trim() &&
          rawBlockId !== req.boundModuleId.trim()
        ) {
          throw new Error(
            `模块隔离拦截：pcb_layout 仅允许写入绑定模块 ${req.boundModuleId.trim()}，禁止写入 ${rawBlockId}`,
          );
        }
        const blockId = assertValidBlockId(rawBlockId);
        const netMeta = projectNetMetaFromBrief(req.workspaceDir);
        let block = buildBlockFromSandboxDraft({
          scene,
          blockId,
          strategy: 'ephemeral_script',
          draft: sb.blockDraft,
          netMeta,
        });
        const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
        const polished = await scoreAndAutoPolishModuleBlock(scene, block, {
          autoPolish: req.params?.auto_polish === true,
          netMeta,
          constraints,
        });
        block = polished.block;
        if (req.params?.preview_route !== false) {
          const activeIdx = Math.max(
            0,
            block.variants.findIndex((v) => v.variantId === block.activeVariantId),
          );
          const activeVar = block.variants[activeIdx];
          if (activeVar) {
            const previewRoute = await runBlockPreviewRoute(scene, block, activeVar, {
              constraints,
              netWidthsMm: parseNumericMap(req.params?.net_widths_mm),
              netClearancesMm: parseNumericMap(req.params?.net_clearances_mm),
              allowVias: req.params?.allow_vias !== false,
            });
            if (previewRoute) {
              const nextVariants = block.variants.slice();
              nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
              block = { ...block, variants: nextVariants };
            }
          }
        }
        const savedPath = saveBlock(req.workspaceDir, block);
        const rendered = await renderLocalBlockColorPng({
          block,
          scene,
          lockedRefs: args.patchService.resolveLockedRefs(scene, req.workspaceDir),
        });
        return {
          ok: true,
          source: 'ephemeral_script',
          result_kind: 'block',
          duration_ms: sb.durationMs,
          logs: sb.logs,
          ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
          block: summarizeBlock(block),
          saved_path: savedPath,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                },
              }
            : {}),
        };
      }
      if (sb.resultKind === 'patch' && sb.patchDraft) {
        const val = validatePcbPatchOffline(scene, sb.patchDraft, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
        });
        if (req.apply === true && val.ok) {
          const applied = await args.patchService.applyPatch({
            patch: sb.patchDraft,
            workspaceDir: req.workspaceDir,
            session: req.session,
          });
          return {
            ok: applied.ok,
            source: 'ephemeral_script',
            result_kind: 'patch',
            duration_ms: sb.durationMs,
            logs: sb.logs,
            applied: applied.ok,
            checkpoint_id: applied.checkpointId,
            validation: applied.validation,
            canvas_result: applied.canvasResult,
            patch: sb.patchDraft,
            ...(applied.error ? { error: applied.error } : {}),
          };
        }
        if (req.callerRole === 'pcb_layout') {
          return {
            ok: false,
            source: 'ephemeral_script',
            result_kind: 'patch',
            error: '权限拦截：pcb_layout 仅限局部成块 (block) 与只读诊断 (analyze)，禁止生成整板待落盘 PcbPatch 暂存单',
          };
        }
        const staged = saveStagedPatch(req.workspaceDir, {
          source: 'ephemeral_script',
          label: sb.patchDraft.label ?? 'sandbox-script-patch',
          scene_stamp: computeSceneStamp(scene, getLockedRefs(scene, req.workspaceDir)),
          validation_ok: val.ok,
          validation_errors: val.errors,
          patch_summary: val.summary,
          patch: sb.patchDraft,
        });
        return {
          ok: val.ok,
          source: 'ephemeral_script',
          result_kind: 'patch',
          staged_id: staged.staged_id,
          duration_ms: sb.durationMs,
          logs: sb.logs,
          applied: false,
          validation: { ok: val.ok, errors: val.errors, warnings: val.warnings, summary: val.summary },
          ...(req.include_patch === true ? { patch: sb.patchDraft } : {}),
        };
      }
      return {
        ok: true,
        source: 'ephemeral_script',
        result_kind: 'analyze',
        duration_ms: sb.durationMs,
        logs: sb.logs,
        analysis: sb.analysis,
      };
    }

    // Mode D: Registered Library 5 tool_id (builtin solver, saved sandbox script, or builtin/saved cli_script)
    const toolId = req.tool_id?.trim() ?? '';
    if (!toolId) {
      throw new Error('eda_pcb_tool_run 必须提供 tool_id、script 或 doc_search/doc_class');
    }
    const runtime = toolStore.getRuntimeL3(toolId);
    if (!runtime) {
      throw new Error(`库 5 中未找到工具：${toolId}`);
    }
    if (runtime.disabled) {
      throw new Error(`库 5 工具 ${toolId} 已被禁用`);
    }

    // Saved or builtin `cli_script`
    if (runtime.kind === 'cli_script') {
      try {
        const res =
          runtime.source === 'script' && runtime.script_source
            ? await args.patchService.runCliScript({
                script: runtime.script_source,
                params,
                session: req.session,
                callerRole: req.callerRole,
                readOnly: req.read_only === true,
                timeoutMs: req.timeout_ms,
              })
            : await executeBuiltinCliTool(runtime.builtin_key ?? toolId, params, req.workspaceDir, req.session);
        toolStore.recordUsage(toolId, Boolean((res as { ok?: boolean })?.ok !== false));
        return {
          ok: (res as { ok?: boolean })?.ok !== false,
          tool_id: toolId,
          source: runtime.source,
          result_kind: 'cli_script',
          ...res,
        };
      } catch (err) {
        toolStore.recordUsage(toolId, false);
        throw err;
      }
    }

    const scene = await resolveScene(req.sceneOverride, req.session, { allowMissingOutline: req.apply !== true });

    if (runtime.source === 'script' && runtime.script_source) {
      if (runtime.status !== 'verified') {
        throw new Error(`库 5 脚本工具 ${toolId} 尚未通过沙盒自测验证（status=${runtime.status}），禁止直接执行`);
      }
      const res = await runTool({
        mode: 'sandbox',
        script: runtime.script_source,
        params,
        block_id: req.block_id,
        boundModuleId: req.boundModuleId,
        apply: req.apply,
        timeout_ms: req.timeout_ms,
        expectedKind: runtime.kind,
        callerRole: req.callerRole,
        workspaceDir: req.workspaceDir,
        session: req.session,
        sceneOverride: scene,
      });
      toolStore.recordUsage(toolId, Boolean(res.ok));
      return { ...res, tool_id: toolId, source: 'script' };
    }

    try {
      const requestedBlockId =
        req.block_id?.trim() ||
        (typeof params.block_id === 'string' && params.block_id.trim() ? params.block_id.trim() : '') ||
        (req.callerRole === 'pcb_layout' && req.boundModuleId?.trim() ? req.boundModuleId.trim() : '');
      if (
        runtime.kind === 'block' &&
        req.callerRole === 'pcb_layout' &&
        req.boundModuleId?.trim() &&
        requestedBlockId &&
        requestedBlockId !== req.boundModuleId.trim()
      ) {
        throw new Error(
          `模块隔离拦截：pcb_layout 仅允许写入绑定模块 ${req.boundModuleId.trim()}，禁止写入 ${requestedBlockId}`,
        );
      }
      const effectiveParams =
        (runtime.kind === 'block' || runtime.builtin_key === 'analyze.micro_judge') && requestedBlockId
          ? { ...params, block_id: requestedBlockId }
          : params;
      const out = await executeBuiltinTool(runtime.builtin_key ?? toolId, scene, effectiveParams, req.workspaceDir);
      toolStore.recordUsage(toolId, true);
      if (out.resultKind === 'block' && out.block) {
        const netMeta = projectNetMetaFromBrief(req.workspaceDir);
        const constraints = req.workspaceDir ? readPcbConstraints(req.workspaceDir) : null;
        const polished = await scoreAndAutoPolishModuleBlock(scene, out.block, {
          autoPolish: params.auto_polish === true,
          netMeta,
          constraints,
        });
        let finalBlock = polished.block;
        if (params.preview_route !== false) {
          const activeIdx = Math.max(
            0,
            finalBlock.variants.findIndex((v) => v.variantId === finalBlock.activeVariantId),
          );
          const activeVar = finalBlock.variants[activeIdx];
          if (activeVar) {
            const previewRoute = await runBlockPreviewRoute(scene, finalBlock, activeVar, {
              constraints,
              netWidthsMm: parseNumericMap(params.net_widths_mm),
              netClearancesMm: parseNumericMap(params.net_clearances_mm),
              allowVias: params.allow_vias !== false,
            });
            if (previewRoute) {
              const nextVariants = finalBlock.variants.slice();
              nextVariants[activeIdx] = attachPreviewRouteToVariant(activeVar, previewRoute);
              finalBlock = { ...finalBlock, variants: nextVariants };
            }
          }
        }
        const savedPath = saveBlock(req.workspaceDir, finalBlock);
        const rendered = await renderLocalBlockColorPng({
          block: finalBlock,
          scene,
          lockedRefs: args.patchService.resolveLockedRefs(scene, req.workspaceDir),
        });
        return {
          ok: true,
          tool_id: toolId,
          source: 'builtin',
          result_kind: 'block',
          ...(polished.autoPolishedRefs.length ? { auto_polished_refs: polished.autoPolishedRefs } : {}),
          block: summarizeBlock(finalBlock),
          saved_path: savedPath,
          ...(rendered
            ? {
                preview_png_base64: rendered.pngBase64,
                visual_legend: {
                  width_px: rendered.widthPx,
                  height_px: rendered.heightPx,
                  nets: rendered.netLegend,
                },
              }
            : {}),
        };
      }
      if (out.resultKind === 'patch' && out.patch) {
        const val = validatePcbPatchOffline(scene, out.patch, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
        });
        if (req.apply === true && val.ok) {
          const applied = await args.patchService.applyPatch({
            patch: out.patch,
            workspaceDir: req.workspaceDir,
            session: req.session,
          });
          return {
            ok: applied.ok,
            tool_id: toolId,
            source: 'builtin',
            result_kind: 'patch',
            applied: applied.ok,
            checkpoint_id: applied.checkpointId,
            validation: applied.validation,
            canvas_result: applied.canvasResult,
            meta: out.meta,
            patch: out.patch,
            ...(applied.error ? { error: applied.error } : {}),
          };
        }
        const staged = saveStagedPatch(req.workspaceDir, {
          source: toolId,
          label: out.patch.label ?? toolId,
          scene_stamp: computeSceneStamp(scene, getLockedRefs(scene, req.workspaceDir)),
          validation_ok: val.ok,
          validation_errors: val.errors,
          patch_summary: val.summary,
          patch: out.patch,
        });
        return {
          ok: val.ok,
          tool_id: toolId,
          source: 'builtin',
          result_kind: 'patch',
          staged_id: staged.staged_id,
          applied: false,
          validation: { ok: val.ok, errors: val.errors, warnings: val.warnings, summary: val.summary },
          meta: out.meta,
          ...(req.include_patch === true ? { patch: out.patch } : {}),
        };
      }
      return {
        ok: true,
        tool_id: toolId,
        source: 'builtin',
        result_kind: 'analyze',
        analysis: out.analysis,
        meta: out.meta,
      };
    } catch (err) {
      toolStore.recordUsage(toolId, false);
      throw err;
    }
  }

  /**
   * Library 5 script verification & persistence:
   * - Sandbox scripts (`block`/`patch`/`analyze`): static audit + real Worker sandbox smoke test.
   * - CLI scripts (`cli_script`): static CLI security audit + anti-bypass check + async JS parse check
   *   (does NOT destructively mutate the live board during save).
   */
  async function saveScriptTool(req: {
    input: UpsertScriptToolInput;
    smokeTestParams?: Record<string, unknown>;
    callerRole?: string;
    workspaceDir?: string;
    session?: string;
    sceneOverride?: Scene;
  }) {
    if (req.input.kind === 'cli_script') {
      const cliAudit = auditCliScriptSource(req.input.script_source, {
        callerRole: req.callerRole,
      });
      if (!cliAudit.ok) {
        return { ok: false, error: cliAudit.error };
      }
      const saved = toolStore.upsertScriptTool(
        {
          ...req.input,
          category: req.input.category ?? 'cli',
          status: 'verified',
        },
        { allowOverwriteCliScript: req.callerRole !== 'pcb_layout' },
      );
      return {
        ok: true,
        smoke_checked: true,
        smoke_result: { mode: 'cli_script_static_syntax_audit' },
        tool: saved,
      };
    }

    const audit = staticAuditSandboxScript(req.input.script_source);
    if (!audit.ok) {
      return { ok: false, error: audit.error };
    }

    // Capture scene separately so ONLY offline-EDA absence degrades to `ephemeral`,
    // never swallowing sandbox/validator crashes!
    let scene: Scene | null = req.sceneOverride ?? null;
    if (!scene) {
      try {
        scene = (await args.patchService.captureLiveScene(req.session)).scene;
      } catch {
        scene = null;
      }
    }

    let smokeChecked = false;
    let smokeResult: Record<string, unknown> | undefined;
    if (scene) {
      const sb = await executePcbSandboxScript({
        scriptSource: req.input.script_source,
        scene,
        lockedRefs: getLockedRefs(scene, req.workspaceDir),
        params: req.smokeTestParams ?? req.input.test_input ?? {},
      });
      if (!sb.ok) {
        return {
          ok: false,
          error: `脚本入库沙盒自测失败，拒绝晋级 verified：${sb.error}`,
          logs: sb.logs,
        };
      }
      if (sb.resultKind !== req.input.kind) {
        return {
          ok: false,
          error: `脚本自测输出类型与声明不符：声明 kind="${req.input.kind}"，实际返回 "${String(sb.resultKind)}"`,
        };
      }
      if (req.input.kind === 'block' && !sb.blockDraft) {
        return {
          ok: false,
          error: 'kind="block" 脚本自测未返回有效 block 结构（需用 blockBuilder.build() 或返回 { kind: "block", parts: [...] }）',
        };
      }
      if (req.input.kind === 'patch') {
        if (!sb.patchDraft) {
          return {
            ok: false,
            error: 'kind="patch" 脚本自测未返回有效 PcbPatch 结构（需用 patchBuilder.build()）',
          };
        }
        const val = validatePcbPatchOffline(scene, sb.patchDraft, {
          lockedRefs: getLockedRefs(scene, req.workspaceDir),
        });
        if (!val.ok) {
          return {
            ok: false,
            error: `脚本产出的 PcbPatch 未通过物理/锁安全校验：${val.errors.join('; ')}`,
          };
        }
      }
      smokeChecked = true;
      smokeResult = { duration_ms: sb.durationMs, result_kind: sb.resultKind, logs: sb.logs };
    }

    const saved = toolStore.upsertScriptTool(
      {
        ...req.input,
        status: smokeChecked ? 'verified' : 'ephemeral',
      },
      { allowOverwriteCliScript: req.callerRole !== 'pcb_layout' },
    );

    return {
      ok: true,
      smoke_checked: smokeChecked,
      smoke_result: smokeResult,
      tool: saved,
    };
  }

  return {
    toolStore,
    patchService: args.patchService,
    searchTools: (q: SearchPcbToolsInput) => toolStore.searchL1(q),
    getToolSpec: (toolId: string, includeSource = false) =>
      toolStore.getSpecL2(toolId, { includeSource }),
    getToolStats: () => toolStore.getStats(),
    listBlocks: (workspaceDir?: string) => loadAllBlocks(workspaceDir).map(summarizeBlock),
    getBlock: (workspaceDir: string | undefined, blockId: string) =>
      loadAllBlocks(workspaceDir).find((b) => b.blockId === blockId) ?? null,
    listStagedPatches,
    loadStagedPatch,
    reviewStagedPatch,
    applyStagedPatch,
    buildBlock,
    packBlocks,
    runTool,
    saveScriptTool,
  };
}

export type BlockFirstService = ReturnType<typeof createBlockFirstService>;
