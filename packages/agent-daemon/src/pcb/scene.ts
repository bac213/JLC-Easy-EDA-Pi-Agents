import type {} from '@jlceda/pro-api-types';
import {
  buildBoardVoidObstaclesNm,
  isAxisAlignedRectPolygon,
  parseEasyEdaArcSegmentNm,
  parseEasyEdaLineSegmentNm,
  parseEasyEdaPolygonSourceNm,
  stitchOutlinePathsToLoopsNm,
  type BoardOutlineKind,
  type ParsedOutlinePathNm,
} from './boardGeometry.js';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import type { PlacementTarget } from './placementIr.js';

export const NM = 25400;
export const GAP = 300_000, EDGE = 500_000, GRID = 50_800, REACH = 8_000_000;
export type Pin = PointNm & {
  id: string;
  number: string;
  net: string;
  layer: number;
  bounds: BoundsNm;
  /** Optional physical drill hole dimensions in nm for PTH/NPTH pads (captured when EasyEDA exposes `getState_Hole`). */
  holeWidthNm?: number;
  holeHeightNm?: number;
  metallized?: boolean;
};
export type BodyHole = {
  id: string;
  layer: number;
  kind: 'npth' | 'slot' | 'via' | 'cutout' | 'copper';
  /** Optional electrical net of footprint-internal via or embedded copper (e.g. GND thermal vias inside WSON EP pad). */
  net?: string;
  bounds: BoundsNm;
};
export type BodyFixedReason = 'primitive_lock' | 'child_lock' | 'child_copper' | 'group_or_reuse';
export type Body = PointNm & {
  id: string; ref: string; name?: string; layer: number; rotation: number; fixed: boolean;
  fixedReason?: BodyFixedReason;
  addIntoBom?: boolean; uniqueId?: string;
  // Component.bbox for display; bounds adds non-silkscreen child geometry for clearance.
  frame: BoundsNm; bounds: BoundsNm; pins: Pin[];
  /** Internal mechanical drill holes / NPTH positioning pegs / slots / footprint thermal vias / embedded copper that move atomically with the footprint. */
  holes?: BodyHole[];
};
// Board convention for review only. A missing BOM flag is not evidence of DNP.
export const bomLabel = (part: Body) => part.addIntoBom === false ? { dnp: true } : {};
export type VerifiedDecoupling = { ref: string; targetIc: string; targetPin: string; net: string };
export type CopperLayerInfo = { id: number; name: string; signal: boolean };
/** Open multi-layer stackup support up to 8 copper layers: Top(1), Bottom(2), Inner1..Inner6(15..20). */
export const MAX_SUPPORTED_COPPER_LAYERS = 8;
export const MAX_SUPPORTED_INNER_LAYER_ID = 20;

export function isSupportedCopperLayerId(id: number): boolean {
  return id === 1 || id === 2 || (Number.isInteger(id) && id >= 15 && id <= MAX_SUPPORTED_INNER_LAYER_ID);
}

const DEDICATED_GND_NAME_RE = /^(?:[adp]?gnd|ground|gnd[_-]?\d*|vss)$/i;

/**
 * Identify an inner copper layer (15..20) acting as a dedicated GND reference plane:
 * - marked `PLANE`/`INTERNAL_ELECTRICAL` (`signal === false`), OR
 * - named `GND`/`AGND`/`DGND`/`PGND`/`GROUND`, OR
 * - already carries a dynamic `GND` Pour on the board.
 */
export function isDedicatedGndPlaneLayer(scene: Pick<Scene, 'obstacles'>, layer: CopperLayerInfo): boolean {
  if (layer.id < 15) return false;
  if (!layer.signal) return true;
  if (DEDICATED_GND_NAME_RE.test(layer.name.trim())) return true;
  return (scene.obstacles ?? []).some(
    (o) =>
      (o.type === 'Pour' || o.type === 'Poured') &&
      o.layer === layer.id &&
      DEDICATED_GND_NAME_RE.test((o.net ?? '').trim()),
  );
}

/**
 * Resolve active routing copper layers (2~8 layers: Top=1, Bottom=2, Inner1..Inner6=15..20).
 * - Respects explicit `requestedLayers` when provided (filtered to supported 2~8 layer IDs).
 * - Otherwise auto-detects from `scene.copperLayers`, preserving dedicated inner GND reference
 *   planes intact unless `includeDedicatedGndPlanes` is true (e.g. 4L Top/GND/PWR/Bottom -> [1, 2, 16]).
 */
export function resolveDefaultRoutingLayers(
  scene: Pick<Scene, 'copperLayers' | 'obstacles'>,
  opts?: {
    requestedLayers?: ReadonlyArray<number>;
    includeDedicatedGndPlanes?: boolean;
    maxLayers?: number;
  },
): number[] {
  const maxLayers = Math.max(1, Math.min(MAX_SUPPORTED_COPPER_LAYERS, opts?.maxLayers ?? MAX_SUPPORTED_COPPER_LAYERS));
  if (opts?.requestedLayers && opts.requestedLayers.length > 0) {
    const explicit = [...new Set(opts.requestedLayers.filter((n) => isSupportedCopperLayerId(n)))];
    if (explicit.length > 0) return explicit.slice(0, maxLayers);
  }
  const copper = (scene.copperLayers ?? []).filter((l) => isSupportedCopperLayerId(l.id));
  if (copper.length === 0) return [1, 2];

  const includeGndPlanes = opts?.includeDedicatedGndPlanes === true;
  const routable = copper
    .filter((l) => {
      if (l.id === 1 || l.id === 2) return true;
      if (!l.signal) return false;
      if (!includeGndPlanes && isDedicatedGndPlaneLayer(scene, l)) return false;
      return true;
    })
    .map((l) => l.id);

  // Order outer layers first (Top 1, Bottom 2), then inner layers ascending (15..20)
  const ordered = [...new Set(routable)].sort((a, b) => {
    const rank = (x: number) => (x === 1 ? 0 : x === 2 ? 1 : x);
    return rank(a) - rank(b);
  });
  return ordered.length > 0 ? ordered.slice(0, maxLayers) : [1, 2];
}

/**
 * Resolve default GND pour layer(s):
 * - 2-layer board: [2] (Bottom GND pour).
 * - 4/6/8-layer board: dedicated inner GND plane layer(s) (e.g. [15]), avoiding sealing outer signal layers prematurely.
 */
export function resolveDefaultGndPourLayers(
  scene: Pick<Scene, 'copperLayers' | 'obstacles'>,
  requestedLayers?: ReadonlyArray<number>,
): number[] {
  if (requestedLayers && requestedLayers.length > 0) {
    const explicit = [...new Set(requestedLayers.filter((n) => isSupportedCopperLayerId(n)))];
    if (explicit.length > 0) return explicit;
  }
  const inner = (scene.copperLayers ?? []).filter((l) => l.id >= 15 && l.id <= MAX_SUPPORTED_INNER_LAYER_ID);
  if (inner.length > 0) {
    const gndNamed = inner.filter((l) => DEDICATED_GND_NAME_RE.test(l.name.trim()) || !l.signal);
    if (gndNamed.length > 0) return gndNamed.map((l) => l.id);
    return [inner[0].id];
  }
  return [2];
}
export type SceneTrack = {
  id: string;
  net: string;
  layer: number;
  widthNm: number;
  a: PointNm;
  b: PointNm;
};
export type SceneVia = {
  id: string;
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
  viaType?: number;
};
export type ScenePour = {
  id: string;
  net: string;
  layer: number;
  bounds: BoundsNm;
};
export type EditorDesignRules = {
  source: 'easyeda_drc' | 'constraints_cache';
  unit: 'mm';
  minTrackWidthMm?: number;
  defaultTrackWidthMm?: number;
  maxTrackWidthMm?: number;
  minViaHoleMm?: number;
  defaultViaHoleMm?: number;
  minViaDiameterMm?: number;
  defaultViaDiameterMm?: number;
  minClearanceMm?: number;
  trackToTrackClearanceMm?: number;
  trackToPadClearanceMm?: number;
  boardOutlineClearanceMm?: number;
  capturedAt?: string;
};

/**
 * Browser-safe best-effort extractor of active EasyEDA Pro DRC rule minimums & defaults
 * from `eda.pcb_Drc.getCurrentRuleConfiguration()` response. Never throws on missing/exotic decks.
 */
export function extractEditorDesignRulesFromConfig(raw: unknown): EditorDesignRules | undefined {
  try {
    const cfg = (raw as { config?: Record<string, unknown> } | null | undefined)?.config;
    if (!cfg || typeof cfg !== 'object') return undefined;
    const pos = (v: unknown): number | undefined => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 && n <= 100 ? Math.round(n * 10000) / 10000 : undefined;
    };
    const pickDefault = (group: unknown): Record<string, unknown> | undefined => {
      if (!group || typeof group !== 'object') return undefined;
      const rec = group as Record<string, unknown>;
      if (rec.isSetDefault === true) return rec;
      const vals = Object.values(rec as Record<string, Record<string, unknown>>);
      return vals.find((v) => v?.isSetDefault === true) ?? vals[0];
    };
    const toMm = (val: number | undefined, unit: unknown): number | undefined => {
      if (val === undefined) return undefined;
      const u = typeof unit === 'string' ? unit.trim().toLowerCase() : 'mm';
      if (u === 'mil') return Math.round(val * 0.0254 * 10000) / 10000;
      if (u === 'inch' || u === 'in') return Math.round(val * 25.4 * 10000) / 10000;
      return val;
    };
    const out: EditorDesignRules = { source: 'easyeda_drc', unit: 'mm' };

    const physics = cfg.Physics as Record<string, unknown> | undefined;
    const trackDef = pickDefault(physics?.Track);
    if (trackDef) {
      const u = trackDef.unit;
      const form = trackDef.form as Record<string, unknown> | undefined;
      const dataObj = form?.data as Record<string, Record<string, unknown>> | undefined;
      const firstRow = dataObj ? (dataObj['1'] ?? Object.values(dataObj)[0]) : undefined;
      const minW = toMm(pos(firstRow?.minValue ?? form?.minValue), u);
      const defW = toMm(pos(firstRow?.defaultValue ?? form?.defaultValue), u);
      const maxW = toMm(pos(firstRow?.maxValue ?? form?.maxValue), u);
      if (minW !== undefined) out.minTrackWidthMm = minW;
      if (defW !== undefined) out.defaultTrackWidthMm = defW;
      if (maxW !== undefined) out.maxTrackWidthMm = maxW;
    }

    const viaDef = pickDefault(physics?.Via);
    if (viaDef) {
      const u = viaDef.unit;
      const form = viaDef.form as Record<string, unknown> | undefined;
      const dataObj = form?.data as Record<string, Record<string, unknown>> | undefined;
      const firstRow = dataObj ? (dataObj['1'] ?? Object.values(dataObj)[0]) : undefined;
      const minHole = toMm(
        pos(
          firstRow?.holeMinValue ??
            firstRow?.drillMinValue ??
            form?.holeMinValue ??
            form?.minHoleDiameter ??
            firstRow?.holeDefaultValue ??
            form?.holeDefaultValue,
        ),
        u,
      );
      const defHole = toMm(
        pos(
          form?.holeDefaultValue ??
            form?.holeDiameter ??
            firstRow?.holeDefaultValue ??
            firstRow?.holeDiameter ??
            firstRow?.drillDefaultValue,
        ),
        u,
      );
      const minDia = toMm(
        pos(
          firstRow?.minValue ??
            firstRow?.outerMinValue ??
            form?.minValue ??
            form?.minDiameter ??
            firstRow?.defaultValue ??
            form?.defaultValue,
        ),
        u,
      );
      const defDia = toMm(
        pos(
          form?.defaultValue ??
            form?.diameter ??
            firstRow?.defaultValue ??
            firstRow?.diameter ??
            firstRow?.outerDefaultValue,
        ),
        u,
      );
      if (minHole !== undefined) out.minViaHoleMm = minHole;
      if (defHole !== undefined) out.defaultViaHoleMm = defHole;
      if (minDia !== undefined) out.minViaDiameterMm = minDia;
      if (defDia !== undefined) out.defaultViaDiameterMm = defDia;
    }

    const spacing = cfg.Spacing as Record<string, unknown> | undefined;
    const safeDef = pickDefault(spacing?.['Safe Spacing']);
    if (safeDef) {
      const u = safeDef.unit;
      const tables = safeDef.tables as Record<string, { content?: unknown[][] }> | undefined;
      const rows = Array.isArray(safeDef.row) ? (safeDef.row as string[]) : [];
      const cols = Array.isArray(safeDef.column) ? (safeDef.column as string[]) : [];
      const tbl = tables ? (tables['1'] ?? Object.values(tables)[0]) : undefined;
      const content = tbl?.content;
      const trackCol = Math.max(0, cols.indexOf('Track'));
      const pickGap = (label: string) => {
        const ri = rows.indexOf(label);
        if (ri < 0 || !Array.isArray(content?.[ri])) return undefined;
        return toMm(pos(content[ri][trackCol] ?? content[ri][0]), u);
      };
      const tt = pickGap('Track');
      const tp = pickGap('SMD Pad');
      const edge = pickGap('Board Outline');
      if (tt !== undefined) out.trackToTrackClearanceMm = tt;
      if (tp !== undefined) out.trackToPadClearanceMm = tp;
      if (edge !== undefined) out.boardOutlineClearanceMm = edge;
      const minC = Math.max(tt ?? 0, tp ?? 0);
      if (minC > 0) out.minClearanceMm = minC;
    }

    const hasAny =
      out.minTrackWidthMm !== undefined ||
      out.minViaHoleMm !== undefined ||
      out.minViaDiameterMm !== undefined ||
      out.minClearanceMm !== undefined ||
      out.boardOutlineClearanceMm !== undefined;
    if (!hasAny) return undefined;
    out.capturedAt = new Date().toISOString();
    return out;
  } catch {
    return undefined;
  }
}

export type Scene = {
  // Local preview constraints, never part of the captured editor revision.
  assembly?: {ref:string;edges:number[]}[];
  // Verified IC <-> decoupling bindings projected from `.eda-agent/pcb-brief.yaml`.
  decoupling?: VerifiedDecoupling[];
  // Actual copper stackup reported by EasyEDA Pro `pcb_Layer.getAllLayers()`.
  copperLayers?: CopperLayerInfo[];
  // Active EasyEDA Pro DRC rule deck minimums/defaults captured alongside the scene (P0-1).
  editorRules?: EditorDesignRules;
  target: PlacementTarget; selected: string[]; board: BoundsNm; outlineId: string;
  /** True only when `readScene(..., { allowMissingOutline: true })` captured an outline-less fresh PCB for sandbox-only Block-First synthesis. */
  outlineMissing?: boolean;
  /** Optional exact outline metadata (populated for rounded_rect / chamfered / irregular polygon outlines). */
  outlineIds?: string[];
  boardOutlineKind?: BoardOutlineKind;
  boardPolygon?: PointNm[];
  boardHoles?: PointNm[][];
  boardAreaMm2?: number;
  // Track ink for consent and post-write checks, never for placement or framing.
  silk: {
    id: string;
    owner: string;
    type: string;
    layer: number;
    locked: boolean;
    bounds: BoundsNm;
    mirror?: boolean;
    text?: string;
    rotationDeg?: number;
  }[];
  parts: Body[]; obstacles: { id: string; type: string; net: string; layer: number; bounds: BoundsNm }[];
  /** Exact free signal-layer copper track segments (when available from `pcb_PrimitiveLine.getAll`). */
  tracks?: SceneTrack[];
  /** Exact free board vias with drill hole & outer diameter (when available from `pcb_PrimitiveVia.getAll`). */
  vias?: SceneVia[];
  /** Copper pour metadata on live board (when available from `pcb_PrimitivePour.getAll` or obstacles). */
  pours?: ScenePour[];
};
export function requireState(ok: unknown, why: string): asserts ok {
  if (!ok) throw new Error(why);
}
export function contains(a: BoundsNm, b: BoundsNm) {
  return a.minXNm <= b.minXNm && a.minYNm <= b.minYNm && a.maxXNm >= b.maxXNm && a.maxYNm >= b.maxYNm;
}
export function clear(a: BoundsNm, b: BoundsNm, gap: number) {
  return a.maxXNm + gap <= b.minXNm || b.maxXNm + gap <= a.minXNm ||
    a.maxYNm + gap <= b.minYNm || b.maxYNm + gap <= a.minYNm;
}
export function expand(a: BoundsNm, n: number): BoundsNm {
  return { minXNm: a.minXNm - n, minYNm: a.minYNm - n, maxXNm: a.maxXNm + n, maxYNm: a.maxYNm + n };
}
export function translate(a: BoundsNm, dx: number, dy: number): BoundsNm {
  return { minXNm: a.minXNm + dx, minYNm: a.minYNm + dy, maxXNm: a.maxXNm + dx, maxYNm: a.maxYNm + dy };
}
function union(a: BoundsNm, b: BoundsNm): BoundsNm {
  return { minXNm: Math.min(a.minXNm, b.minXNm), minYNm: Math.min(a.minYNm, b.minYNm),
    maxXNm: Math.max(a.maxXNm, b.maxXNm), maxYNm: Math.max(a.maxYNm, b.maxYNm) };
}
function nm(x: number) {
  const n = Math.round(x * NM);
  requireState(Number.isFinite(x) && Number.isSafeInteger(n), '非法几何坐标');
  return n;
}
function box(b: IPCB_BBox): BoundsNm {
  const result = { minXNm: nm(b.left), maxXNm: nm(b.right), minYNm: nm(b.bottom), maxYNm: nm(b.top) };
  requireState(result.minXNm < result.maxXNm && result.minYNm < result.maxYNm, '图元缺少有效边界');
  return result;
}

// Supported EasyEDA R source: top-left, width, height, zero corner/angle.
export function rectangle(src: unknown, width: number, actual: IPCB_BBox) {
  requireState(Array.isArray(src) && src.length === 7 && src[0] === 'R' && src[5] === 0 && src[6] === 0 &&
    src.slice(1).every(Number.isFinite) && src[3] > 0 && src[4] > 0 && Number.isFinite(width) && width >= 0,
    '当前只支持单个无圆角、未旋转的矩形板框');
  const board = box({ left: src[1], top: src[2], right: src[1] + src[3], bottom: src[2] - src[4] });
  const outer = expand(board, nm(width / 2));
  requireState(contains(expand(outer, 10), box(actual)) && contains(expand(box(actual), 10), outer), '板框与官方边界不符');
  return board;
}

export async function assertCanvas(eda: EDA, target?: PlacementTarget) {
  const d = await eda.dmt_SelectControl.getCurrentDocumentInfo();
  requireState(d?.documentType === 3 && d.parentProjectUuid && d.uuid && d.tabId, '请先打开 PCB');
  const current = { project: d.parentProjectUuid, pcb: d.uuid, tab: d.tabId };
  const info = await eda.dmt_Pcb.getCurrentPcbInfo();
  requireState(info?.uuid === current.pcb && info.parentProjectUuid === current.project && (!target ||
    (current.pcb === target.pcb && current.project === target.project && current.tab === target.tab)), '目标 PCB 已切换');
  return current;
}
export async function selectedIds(eda: EDA) {
  const ids = await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId();
  requireState(Array.isArray(ids) && ids.every(Boolean) && new Set(ids).size === ids.length, '选区不可用');
  return ids.slice().sort();
}
const order = (a: {id: string}, b: {id: string}) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

// Project labels can be formulas. Only resolve known display fields, never
// evaluate expressions or forward the full library record to the workbench.
function label(value: unknown) {
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
  return text && !text.startsWith('=') ? text : undefined;
}
function deviceName(raw: unknown) {
  if (typeof raw !== 'string') return;
  try { return label(JSON.parse(raw)?.name); } catch { return undefined; }
}
function displayName(part: IPCB_PrimitiveComponent, device: string | undefined) {
  const name = part.getState_Name?.()?.trim();
  if (name === '={Value}') {
    const value = label(part.getState_OtherProperty?.()?.Value);
    if (value) return value;
  }
  return label(name) ?? label(part.getState_ManufacturerId?.()) ?? device;
}

// Extract an exact Layer 11 POLY source array by primitiveId from EasyEDA Pro `.epcb` JSONL
// document source (used as authoritative recovery when EasyEDA Pro v4.1.128's `getState_Polygon()`
// leaks a newly added Layer 3/4 silkscreen polyline's geometry onto the Layer 11 board outline).
function extractOutlinePolygonSourceFromDocSource(source: string | undefined, primId: string): unknown | null {
  if (!source || !primId) return null;
  for (const line of source.split(/\r?\n/)) {
    if (!line || !line.includes(primId)) continue;
    const pos = line.indexOf('||');
    if (pos <= 0) continue;
    try {
      const h = JSON.parse(line.slice(0, pos)) as Record<string, unknown>;
      const v = JSON.parse(line.slice(pos + 2).replace(/\|$/, '')) as Record<string, unknown>;
      const recId = String(h.id ?? v.id ?? v.primitiveId ?? '');
      if (recId !== primId) continue;
      const rawPath = v.path ?? v.polygon ?? v.source ?? v.points;
      if (!Array.isArray(rawPath) || rawPath.length === 0) continue;
      // Already flat EasyEDA source array: ['R', ...] | ['CIRCLE', ...] | [x0, y0, 'L', x1, y1, ...]
      if (typeof rawPath[0] === 'string' || typeof rawPath[0] === 'number') {
        return rawPath;
      }
      // Nested token/pair array format: [[x0, y0], ['L', x1, y1], ...] -> flatten into EasyEDA source array
      if (Array.isArray(rawPath[0])) {
        const flat: unknown[] = [];
        for (const item of rawPath) {
          if (Array.isArray(item)) flat.push(...item);
          else flat.push(item);
        }
        if (flat.length >= 4) return flat;
      }
    } catch {
      /* ignore malformed lines */
    }
  }
  return null;
}

// Only the source exposes group membership and some library names in 4.1.128.
// Unknown membership is read-only. Missing names do not affect placement.
function componentMetadata(source: string | undefined, pcb: string) {
  const free = new Set<string>(), names = new Map<string,string | undefined>();
  let headers = 0;
  requireState(source, '无法核对编组信息');
  for (const line of source.split(/\r?\n/)) {
    if (!line) continue;
    const pos = line.indexOf('||');
    requireState(pos > 0, '文档记录缺失');
    const h = JSON.parse(line.slice(0, pos));
    if (h.type !== 'DOCHEAD' && h.type !== 'COMPONENT') continue;
    const v = JSON.parse(line.slice(pos + 2).replace(/\|$/, ''));
    if (h.type === 'DOCHEAD') requireState(++headers === 1 && v.uuid === pcb && v.docType === 'PCB', '文档来源不一致');
    else {
      requireState(h.id && !names.has(h.id), '重复器件记录');
      names.set(h.id,deviceName(v.attrs?.DeviceName));
      if (v.groupId === 0 && v.partitionId === '' && v.locked === false && v.attrs &&
        v.attrs['Group ID'] === '' && v.attrs['Reuse Block'] === '') free.add(h.id);
    }
  }
  requireState(headers === 1, '缺少文档标识');
  return {free,names};
}

async function collect(eda: EDA, target: PlacementTarget) {
  const types = ['Arc','Component','Pad','ComponentPad','Polyline','Pour','Fill','Region','Line','Via',
    'Dimension','Image','Object','Poured','String','Attribute'] as EPCB_PrimitiveType[];
  const rows = new Map<string, IPCB_PrimitiveSummary>(), cursors = new Set<string>();
  let cursor: string | undefined, total: number | undefined;
  do {
    await assertCanvas(eda, target);
    const page = await eda.pcb_Primitive.findPrimitives({ types, limit: 1000, cursor });
    total ??= page.total;
    requireState(total !== undefined && total === page.total && total <= 100000 && page.items.length &&
      !!page.nextCursor === page.hasMore && !cursors.has(page.nextCursor ?? ''), '图元分页变动或不完整');
    for (const r of page.items) {
      requireState(r.primitiveId && !rows.has(r.primitiveId), '重复图元 ID');
      rows.set(r.primitiveId, r);
    }
    cursor = page.nextCursor;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  requireState(rows.size === total, '图元计数不符');
  return rows;
}

export async function readScene(
  eda: EDA,
  expected?: PlacementTarget,
  options?: { ignoreSelection?: boolean; allowMissingOutline?: boolean },
): Promise<Scene> {
  const target = await assertCanvas(eda, expected);
  const selected = options?.ignoreSelection ? [] : await selectedIds(eda);
  const rows = await collect(eda, target);

  // Collect all free (non-component) Layer 11 board outline primitives: Polylines, Lines, and Arcs
  let rawPolylines = (await eda.pcb_PrimitivePolyline.getAll(undefined, 11)) ?? [];
  const hasFreeLayer11PolyInRows = [...rows.values()].some(
    (r) => r.type === 'Polyline' && !r.componentId && r.layerId === 11,
  );
  if (rawPolylines.length === 0 && hasFreeLayer11PolyInRows) {
    rawPolylines = (await eda.pcb_PrimitivePolyline.getAll()) ?? [];
  }
  const rawLines =
    typeof eda.pcb_PrimitiveLine?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveLine.getAll(undefined, 11)) ?? [])
      : [];
  const rawArcs =
    typeof eda.pcb_PrimitiveArc?.getAll === 'function'
      ? ((await eda.pcb_PrimitiveArc.getAll(undefined, 11)) ?? [])
      : [];

  const isLayer11Prim = (prim: { getState_Layer?: () => number }, row: IPCB_PrimitiveSummary | undefined): boolean => {
    if (!row || row.componentId || row.layerId !== 11) return false;
    if (typeof prim.getState_Layer === 'function') {
      const stateLayer = Number(prim.getState_Layer());
      if (Number.isFinite(stateLayer) && stateLayer !== 11) return false;
    }
    return true;
  };

  const freePolylines = rawPolylines
    .filter((p) => isLayer11Prim(p as unknown as { getState_Layer?: () => number }, rows.get(p.getState_PrimitiveId())))
    .sort((a, b) => a.getState_PrimitiveId().localeCompare(b.getState_PrimitiveId()));
  const freeLines = rawLines
    .filter((l) => isLayer11Prim(l as unknown as { getState_Layer?: () => number }, rows.get(l.getState_PrimitiveId())))
    .sort((a, b) => a.getState_PrimitiveId().localeCompare(b.getState_PrimitiveId()));
  const freeArcs = rawArcs
    .filter((a) => isLayer11Prim(a as unknown as { getState_Layer?: () => number }, rows.get(a.getState_PrimitiveId())))
    .sort((a, b) => a.getState_PrimitiveId().localeCompare(b.getState_PrimitiveId()));

  const outlineIdSet = new Set<string>();
  for (const p of freePolylines) outlineIdSet.add(p.getState_PrimitiveId());
  for (const l of freeLines) outlineIdSet.add(l.getState_PrimitiveId());
  for (const a of freeArcs) outlineIdSet.add(a.getState_PrimitiveId());
  const outlineMissing = outlineIdSet.size === 0;
  if (outlineMissing && !options?.allowMissingOutline) {
    requireState(false, '未找到板框（边框层 Layer 11 为空）');
  }

  let board: BoundsNm;
  let outlineId: string;
  let boardOutlineKind: BoardOutlineKind = 'rect';
  let boardPolygon: PointNm[] | undefined;
  let boardHoles: PointNm[][] | undefined;
  let boardAreaMm2: number | undefined;
  let voidObstacles: Scene['obstacles'] = [];

  let cachedDocSource: string | undefined;
  let docSourceLoaded = false;
  const getDocSourceOnce = async (): Promise<string | undefined> => {
    if (!docSourceLoaded) {
      docSourceLoaded = true;
      cachedDocSource = await eda.sys_FileManager.getDocumentSource();
    }
    return cachedDocSource;
  };

  if (outlineMissing) {
    // Placeholder 100x100 mm virtual canvas in EasyEDA's standard top-left (0,0) -> -Y quadrant
    // for board-free Phase 1 local block synthesis before the user confirms the real board outline.
    outlineId = '__missing_outline__';
    board = { minXNm: 0, minYNm: -100_000_000, maxXNm: 100_000_000, maxYNm: 0 };
  } else {
    // Fast path: single plain axis-aligned unrounded rectangle preserves 100% legacy stamp & behavior
    const singlePoly =
      freePolylines.length === 1 && freeLines.length === 0 && freeArcs.length === 0
        ? freePolylines[0]
        : null;
    const singleSrc = singlePoly ? singlePoly.getState_Polygon().getSource() : null;
    const isPlainRectFastPath =
      Boolean(singlePoly) &&
      Array.isArray(singleSrc) &&
      singleSrc.length === 7 &&
      singleSrc[0] === 'R' &&
      singleSrc[5] === 0 &&
      singleSrc[6] === 0;

    const readAuthoritativeBbox = async (primId: string): Promise<IPCB_BBox | null> => {
      const primApi = eda.pcb_Primitive as unknown as {
        getPrimitivesBBox?: (ids: string[]) => Promise<Record<string, unknown> | null | undefined>;
      };
      if (typeof primApi?.getPrimitivesBBox !== 'function') return null;
      try {
        const raw = await primApi.getPrimitivesBBox([primId]);
        if (!raw || typeof raw !== 'object') return null;
        const left = Number(raw.left ?? raw.minX);
        const right = Number(raw.right ?? raw.maxX);
        const bottom = Number(raw.bottom ?? raw.minY);
        const top = Number(raw.top ?? raw.maxY);
        if ([left, right, bottom, top].every(Number.isFinite) && left < right && bottom < top) {
          return { left, right, bottom, top };
        }
      } catch {
        /* ignore fallback lookup errors */
      }
      return null;
    };

    if (isPlainRectFastPath && singlePoly) {
      outlineId = singlePoly.getState_PrimitiveId();
      const edge = rows.get(outlineId)!;
      try {
        board = rectangle(singleSrc, singlePoly.getState_LineWidth(), edge.bbox);
      } catch (rectErr) {
        const apiBb = await readAuthoritativeBbox(outlineId);
        if (apiBb) {
          board = rectangle(singleSrc, singlePoly.getState_LineWidth(), apiBb);
        } else {
          throw rectErr;
        }
      }
    } else {
    const parsedPaths: ParsedOutlinePathNm[] = [];
    const pointsExtentNm = (pts: ReadonlyArray<PointNm>) => {
      let pMinX = Infinity, pMinY = Infinity, pMaxX = -Infinity, pMaxY = -Infinity;
      for (const pt of pts) {
        if (pt.xNm < pMinX) pMinX = pt.xNm;
        if (pt.yNm < pMinY) pMinY = pt.yNm;
        if (pt.xNm > pMaxX) pMaxX = pt.xNm;
        if (pt.yNm > pMaxY) pMaxY = pt.yNm;
      }
      return { pMinX, pMinY, pMaxX, pMaxY };
    };
    const bboxMatchesGiven = (pts: ReadonlyArray<PointNm>, candidate: IPCB_BBox | undefined | null, lineWidthMil: number): boolean => {
      if (!candidate || pts.length === 0) return true;
      const rBox = box(candidate);
      const { pMinX, pMinY, pMaxX, pMaxY } = pointsExtentNm(pts);
      const halfStrokeNm = Math.max(0, Math.round((Number.isFinite(lineWidthMil) ? lineWidthMil : 10) * NM * 0.5));
      const tolNm = halfStrokeNm + 300_000;
      return (
        Math.abs(pMinX - rBox.minXNm) <= tolNm &&
        Math.abs(pMaxX - rBox.maxXNm) <= tolNm &&
        Math.abs(pMinY - rBox.minYNm) <= tolNm &&
        Math.abs(pMaxY - rBox.maxYNm) <= tolNm
      );
    };
    const bboxMatchesRow = (pts: ReadonlyArray<PointNm>, primId: string, lineWidthMil: number): boolean =>
      bboxMatchesGiven(pts, rows.get(primId)?.bbox, lineWidthMil);

    for (const poly of freePolylines) {
      const polyId = poly.getState_PrimitiveId();
      const polyObj = poly.getState_Polygon();
      const src = polyObj.getSource();
      const srcParsed = parseEasyEdaPolygonSourceNm(src);
      let parsed: ParsedOutlinePathNm | null = null;
      // Prefer official EasyEDA discretize() for arcs/rounded/complex polylines ONLY when its bbox
      // agrees with EasyEDA's own primitive bbox (guards against SVG Y-down flips in @beta discretize())
      if (
        typeof polyObj.discretize === 'function' &&
        !(Array.isArray(src) && src[0] === 'R' && Number(src[5] ?? 0) === 0 && Number(src[6] ?? 0) === 0)
      ) {
        try {
          const pts = await polyObj.discretize({ tolerance: 4 });
          if (Array.isArray(pts) && pts.length >= 3) {
            const nmPts = pts
              .filter((pt) => Number.isFinite(pt.x) && Number.isFinite(pt.y))
              .map((pt) => ({ xNm: nm(pt.x), yNm: nm(pt.y) }));
            if (nmPts.length >= 3 && bboxMatchesRow(nmPts, polyId, poly.getState_LineWidth())) {
              const first = nmPts[0];
              const last = nmPts[nmPts.length - 1];
              const closed =
                Math.hypot(first.xNm - last.xNm, first.yNm - last.yNm) <= 150_000 ||
                Boolean(srcParsed?.closed) ||
                (Array.isArray(src) && (src[0] === 'R' || src[0] === 'CIRCLE'));
              const isRoundedR =
                Array.isArray(src) && src[0] === 'R' && Number(src[5] ?? 0) === 0 && Number(src[6] ?? 0) > 0;
              parsed = {
                points: nmPts,
                closed,
                kind: isRoundedR ? 'rounded_rect' : 'polygon',
                ...(isRoundedR ? { cornerRadiusMm: Math.round(Number(src[6]) * 0.0254 * 1000) / 1000 } : {}),
              };
            }
          }
        } catch {
          // Fall back to deterministic pure-TS parser
        }
      }
      if (!parsed) {
        parsed = srcParsed;
      }
      requireState(parsed, '无法解析边框层多边形图元');
      const lwMil = poly.getState_LineWidth();
      let bboxOk = bboxMatchesRow(parsed.points, polyId, lwMil);
      let apiBbox: IPCB_BBox | null = null;
      if (!bboxOk) {
        // EasyEDA Pro v4.1.128 has TWO known multi-polyline quirks once a Layer 3/4 silkscreen polyline exists:
        // (A) `findPrimitives()` returns a stale Polyline bbox (solved by `getPrimitivesBBox([polyId])`).
        // (B) `poly.getState_Polygon().getSource()` from `getAll()` leaks the NEWEST Layer 3/4 silkscreen
        //     polyline's vertices onto the Layer 11 outline object, even while `rowBbox` & `apiBbox` agree
        //     on the real Layer 11 board outline!
        apiBbox = await readAuthoritativeBbox(polyId);
        if (apiBbox && bboxMatchesGiven(parsed.points, apiBbox, lwMil)) {
          bboxOk = true;
        }

        // Recovery 1: re-fetch the single Layer 11 outline primitive by ID (`pcb_PrimitivePolyline.get(polyId)`)
        if (!bboxOk) {
          const polyGetApi = eda.pcb_PrimitivePolyline as unknown as {
            get?: (id: string) => Promise<unknown>;
          };
          if (typeof polyGetApi?.get === 'function') {
            try {
              const single = await polyGetApi.get(polyId);
              const singleRec = (Array.isArray(single) ? single[0] : single) as
                | { getState_Polygon?: () => { getSource?: () => unknown } }
                | undefined;
              const altSrc = singleRec?.getState_Polygon?.()?.getSource?.();
              const altParsed = altSrc ? parseEasyEdaPolygonSourceNm(altSrc) : null;
              if (
                altParsed &&
                (bboxMatchesRow(altParsed.points, polyId, lwMil) ||
                  (apiBbox && bboxMatchesGiven(altParsed.points, apiBbox, lwMil)))
              ) {
                parsed = altParsed;
                bboxOk = true;
              }
            } catch {
              /* fall through to docSource recovery */
            }
          }
        }

        // Recovery 2: parse the exact Layer 11 POLY record from `.epcb` document source (preserves rounded/polygon!)
        if (!bboxOk) {
          const srcFromDoc = extractOutlinePolygonSourceFromDocSource(await getDocSourceOnce(), polyId);
          const docParsed = srcFromDoc ? parseEasyEdaPolygonSourceNm(srcFromDoc) : null;
          if (
            docParsed &&
            (bboxMatchesRow(docParsed.points, polyId, lwMil) ||
              (apiBbox && bboxMatchesGiven(docParsed.points, apiBbox, lwMil)))
          ) {
            parsed = docParsed;
            bboxOk = true;
          }
        }

        // Recovery 3: if `parsed` demonstrably leaked from a foreign non-Layer-11 Polyline in `rows` AND
        // `rowBbox` & `apiBbox` strictly agree on the real Layer 11 outline envelope, reconstruct the board
        // envelope from the agreed authoritative bbox (inset by half stroke width) so silkscreen polylines
        // never deadlock `readScene()` / `silk.preview` / `eda_pcb_dfm_check`.
        if (!bboxOk && freePolylines.length === 1 && freeLines.length === 0 && freeArcs.length === 0) {
          const rowBb = rows.get(polyId)?.bbox;
          const bboxesAgree =
            Boolean(rowBb && apiBbox) &&
            Math.abs(rowBb!.left - apiBbox!.left) <= 5 &&
            Math.abs(rowBb!.right - apiBbox!.right) <= 5 &&
            Math.abs(rowBb!.bottom - apiBbox!.bottom) <= 5 &&
            Math.abs(rowBb!.top - apiBbox!.top) <= 5;
          const parsedMatchesForeignPoly = [...rows.values()].some(
            (r) =>
              r.primitiveId !== polyId &&
              r.type === 'Polyline' &&
              r.layerId !== 11 &&
              bboxMatchesGiven(parsed!.points, r.bbox, 20),
          );
          if (bboxesAgree && parsedMatchesForeignPoly && apiBbox) {
            const halfStrokeMil = Math.max(0, Number.isFinite(lwMil) ? lwMil * 0.5 : 5);
            const inLeft = apiBbox.left + halfStrokeMil;
            const inRight = apiBbox.right - halfStrokeMil;
            const inBottom = apiBbox.bottom + halfStrokeMil;
            const inTop = apiBbox.top - halfStrokeMil;
            if (inRight > inLeft + 20 && inTop > inBottom + 20) {
              const lNm = nm(inLeft);
              const rNm = nm(inRight);
              const bNm = nm(inBottom);
              const tNm = nm(inTop);
              parsed = {
                points: [
                  { xNm: lNm, yNm: bNm },
                  { xNm: rNm, yNm: bNm },
                  { xNm: rNm, yNm: tNm },
                  { xNm: lNm, yNm: tNm },
                ],
                closed: true,
                kind: 'rect',
              };
              bboxOk = true;
            }
          }
        }
      }
      if (!bboxOk) {
        const ext = pointsExtentNm(parsed.points);
        const rowBb = rows.get(polyId)?.bbox;
        const fmtMm = (v: number) => Math.round((v / 1e6) * 100) / 100;
        const fmtBb = (b: IPCB_BBox | null | undefined) =>
          b
            ? `[${Math.round(b.left * 0.0254 * 100) / 100},${Math.round(b.bottom * 0.0254 * 100) / 100},${Math.round(b.right * 0.0254 * 100) / 100},${Math.round(b.top * 0.0254 * 100) / 100}]`
            : 'null';
        requireState(
          false,
          `边框层多边形解析包络与嘉立创图元 bbox 不一致 (id=${polyId}, lwMil=${lwMil}, parsedMm=[${fmtMm(ext.pMinX)},${fmtMm(ext.pMinY)},${fmtMm(ext.pMaxX)},${fmtMm(ext.pMaxY)}], rowBboxMm=${fmtBb(rowBb)}, apiBboxMm=${fmtBb(apiBbox)})`,
        );
      }
      parsedPaths.push(parsed);
    }
    for (const line of freeLines) {
      const parsed = parseEasyEdaLineSegmentNm(
        line.getState_StartX(),
        line.getState_StartY(),
        line.getState_EndX(),
        line.getState_EndY(),
      );
      if (parsed) parsedPaths.push(parsed);
    }
    for (const arc of freeArcs) {
      const parsed = parseEasyEdaArcSegmentNm(
        arc.getState_StartX(),
        arc.getState_StartY(),
        arc.getState_EndX(),
        arc.getState_EndY(),
        arc.getState_ArcAngle(),
      );
      if (parsed) parsedPaths.push(parsed);
    }

    const stitched = stitchOutlinePathsToLoopsNm(parsedPaths);
    requireState(
      stitched && stitched.allClosed && stitched.outer.length >= 3,
      '边框层（Layer 11）未形成单个闭合有效板框（请确保外框首尾闭合，且不存在多块分离板框）',
    );
    board = stitched.bbox;
    outlineId =
      freePolylines[0]?.getState_PrimitiveId() ??
      freeLines[0]?.getState_PrimitiveId() ??
      freeArcs[0]!.getState_PrimitiveId();
    boardOutlineKind = stitched.kind;
    boardAreaMm2 = stitched.areaMm2;
    if (stitched.kind !== 'rect' || stitched.holes.length > 0 || !isAxisAlignedRectPolygon(stitched.outer)) {
      boardPolygon = stitched.outer;
      boardHoles = stitched.holes;
      const voidBoxes = buildBoardVoidObstaclesNm(board, stitched.outer, stitched.holes);
      voidObstacles = voidBoxes.map((bounds, idx) => ({
        id: `__board_void_${idx}`,
        type: 'BoardVoid',
        net: '',
        layer: 11,
        bounds,
      }));
    }
    }
  }
  const {free,names} = componentMetadata(await getDocSourceOnce(), target.pcb);
  const bodies = new Map<string, Body>(), contacts = new Map<string, string>();
  const padDrillMeta = new Map<string, { holeWidthNm?: number; holeHeightNm?: number; metallized?: boolean }>();
  const parseHoleDimsNm = (raw: unknown): { holeWidthNm?: number; holeHeightNm?: number } => {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      const d = nm(raw);
      return { holeWidthNm: d, holeHeightNm: d };
    }
    if (Array.isArray(raw)) {
      const nums = raw.filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
      if (nums.length >= 2) return { holeWidthNm: nm(nums[0]), holeHeightNm: nm(nums[1]) };
      if (nums.length === 1) {
        const d = nm(nums[0]);
        return { holeWidthNm: d, holeHeightNm: d };
      }
    }
    if (raw && typeof raw === 'object') {
      const rec = raw as Record<string, unknown>;
      const w = Number(rec.width ?? rec.diameter ?? rec.d ?? rec.x ?? 0);
      const h = Number(rec.height ?? rec.diameter ?? rec.d ?? rec.y ?? w);
      if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        return { holeWidthNm: nm(w), holeHeightNm: nm(h) };
      }
    }
    return {};
  };
  for (const part of await eda.pcb_PrimitiveComponent.getAll()) {
    const id = part.getState_PrimitiveId(), r = rows.get(id), layer = part.getState_Layer(), rotation = part.getState_Rotation();
    requireState(r?.type === 'Component' && r.layerId === layer && r.locked === part.getState_PrimitiveLock() &&
      Number.isFinite(rotation) && !bodies.has(id), '器件状态不一致');
    const frame = box(r.bbox);
    const bom = part.getState_AddIntoBom?.();
    const uniqueId = part.getState_UniqueId?.();
    const fixedReason: BodyFixedReason | undefined = r.locked
      ? 'primitive_lock'
      : !free.has(id)
        ? 'group_or_reuse'
        : undefined;
    const body: Body = { id, name: displayName(part,names.get(id)), ref: part.getState_Designator() ?? '', layer, rotation, xNm: nm(part.getState_X()),
      addIntoBom: typeof bom === 'boolean' ? bom : undefined,
      uniqueId: typeof uniqueId === 'string' && uniqueId.trim() ? uniqueId : undefined,
      yNm: nm(part.getState_Y()), fixed: Boolean(fixedReason), ...(fixedReason ? { fixedReason } : {}), frame, bounds: frame, pins: [] };
    bodies.set(id, body);
    const pads = part.getState_Pads();
    requireState(Array.isArray(pads), '器件缺少触点');
    for (const pad of pads) {
      const key = id + pad.primitiveId, pin = rows.get(key);
      requireState(
        pad.primitiveId &&
          pin?.componentId === id &&
          !contacts.has(key) &&
          (pin.net ?? '') === (pad.net ?? '') &&
          (pin.type === 'ComponentPad' || pin.type === 'Via'),
        '触点归属或网络不符',
      );
      contacts.set(key, pad.padNumber);
    }
    // Best-effort read of exact pad drill hole & metallization metadata when available in EasyEDA Pro
    const getAllPinsFn = (part as unknown as { getAllPins?: () => Promise<unknown[]> }).getAllPins;
    if (typeof getAllPinsFn === 'function') {
      try {
        const detailedPins = await getAllPinsFn.call(part);
        if (Array.isArray(detailedPins)) {
          for (const dp of detailedPins) {
            if (!dp || typeof dp !== 'object') continue;
            const rec = dp as Record<string, (() => unknown) | undefined>;
            const dpId = typeof rec.getState_PrimitiveId === 'function' ? String(rec.getState_PrimitiveId() ?? '') : '';
            if (!dpId) continue;
            const key = contacts.has(dpId) ? dpId : contacts.has(id + dpId) ? id + dpId : '';
            if (!key) continue;
            const holeRaw = typeof rec.getState_Hole === 'function' ? rec.getState_Hole() : undefined;
            const metRaw = typeof rec.getState_Metallization === 'function' ? rec.getState_Metallization() : undefined;
            const dims = parseHoleDimsNm(holeRaw);
            const metallized = typeof metRaw === 'boolean' ? metRaw : undefined;
            if (dims.holeWidthNm || metallized !== undefined) {
              padDrillMeta.set(key, { ...dims, ...(metallized !== undefined ? { metallized } : {}) });
            }
          }
        }
      } catch {
        // Optional metadata: ignore on older clients or test mocks
      }
    }
  }
  const obstacles: Scene['obstacles'] = [...voidObstacles], silk: Scene['silk'] = [];
  // Explicit artwork only. Never relax pads, vias, copper text or unknown layers.
  const artwork = new Set<string>(['Attribute','String','Line','Arc','Polyline','Fill','Region','Image','Dimension']);
  for (const r of rows.values()) {
    const id = r.primitiveId;
    if (outlineIdSet.has(id)) continue;
    if (r.type === 'Component') { requireState(bodies.has(id), '器件快照不完整'); continue; }
    // Invisible attributes may be points at the origin or at the text anchor.
    if (r.type === 'Attribute' && r.bbox.left === r.bbox.right && r.bbox.top === r.bbox.bottom && Number.isFinite(r.bbox.left) && Number.isFinite(r.bbox.top)) continue;
    const bounds = box(r.bbox);
    if ((r.layerId === 3 || r.layerId === 4) && !r.net && artwork.has(r.type)) {
      if (r.componentId) {
        const owner = bodies.get(r.componentId);
        requireState(owner, '丝印归属缺失');
        if (r.locked) {
          owner.fixed = true;
          owner.fixedReason ??= 'child_lock';
        }
      }
      silk.push({ id, owner: r.componentId ?? '', type: r.type, layer: r.layerId, locked: r.locked, bounds });
      continue;
    }
    if (!r.componentId) {
      requireState(r.layerId !== 11 && r.type !== 'ComponentPad', '存在额外板框或孤立器件焊盘');
      obstacles.push({ id, type: r.type, net: typeof r.net === 'string' ? r.net : '', layer: r.layerId, bounds });
      continue;
    }
    const owner = bodies.get(r.componentId);
    requireState(owner, '封装图元归属缺失');
    owner.bounds = union(owner.bounds, bounds);
    // Only explicit `PrimitiveLock` on the component/child or EasyEDA group/reuse membership locks a component.
    // All footprint-internal geometry (`r.componentId === owner.id`) — including WSON/QFN EP thermal vias (`Via`),
    // module PCB antenna copper (`Line`/`Fill`/`Region`/`Polyline` on copper layers), NPTH pegs/slots (layer 12),
    // board-edge alignment marks (layer 11), and assembly/silk graphics — moves atomically with
    // `pcb_PrimitiveComponent.modify`, so NEVER falsely mark such components `fixed = true`!
    // Instead, record footprint-internal vias, holes, cutouts, and embedded copper in `owner.holes` so
    // `ROUTE3D`, inherited-copper validation, and visual render enforce exact physical clearances.
    if (r.locked) {
      owner.fixed = true;
      owner.fixedReason ??= 'child_lock';
    }
    const isEmbeddedCopper =
      r.type !== 'ComponentPad' &&
      r.type !== 'Via' &&
      (r.layerId === 1 || r.layerId === 2 || (r.layerId >= 15 && r.layerId <= 44));
    const isFootprintHole =
      (r.layerId === 12 && r.type !== 'ComponentPad') ||
      r.type === 'Via' ||
      isEmbeddedCopper ||
      (r.layerId === 11 && (r.type === 'Region' || r.type === 'Fill' || r.type === 'Polyline'));
    if (isFootprintHole) {
      const bw = Math.max(1, bounds.maxXNm - bounds.minXNm);
      const bh = Math.max(1, bounds.maxYNm - bounds.minYNm);
      const aspect = Math.max(bw, bh) / Math.min(bw, bh);
      const kind: BodyHole['kind'] =
        r.type === 'Via'
          ? 'via'
          : isEmbeddedCopper
            ? 'copper'
            : r.layerId === 11
              ? 'cutout'
              : aspect > 1.3
                ? 'slot'
                : 'npth';
      const holeNet = typeof r.net === 'string' && r.net.trim() ? r.net.trim() : undefined;
      owner.holes ??= [];
      owner.holes.push({
        id,
        layer: r.layerId,
        kind,
        ...(holeNet ? { net: holeNet } : {}),
        bounds,
      });
    }
    if (r.type === 'ComponentPad') {
      const number = contacts.get(id);
      const drill = padDrillMeta.get(id);
      const safeNet = typeof r.net === 'string' ? r.net : '';
      if (!number) {
        // Mechanical/NPTH/unnumbered pad inside a footprint (e.g. mounting holes or custom tie-down drills):
        // preserve as a physical obstacle in `owner.holes` instead of aborting whole-board capture!
        const bw = Math.max(1, bounds.maxXNm - bounds.minXNm);
        const bh = Math.max(1, bounds.maxYNm - bounds.minYNm);
        const aspect = Math.max(bw, bh) / Math.min(bw, bh);
        const hasDrill = Boolean(drill?.holeWidthNm || drill?.holeHeightNm);
        const kind: BodyHole['kind'] =
          drill?.metallized === false || (r.layerId === 12 && hasDrill)
            ? aspect > 1.3
              ? 'slot'
              : 'npth'
            : 'copper';
        const holeNet = safeNet.trim() || undefined;
        owner.holes ??= [];
        owner.holes.push({
          id,
          layer: drill?.metallized === false ? 12 : r.layerId,
          kind,
          ...(holeNet ? { net: holeNet } : {}),
          bounds,
        });
      } else {
        owner.pins.push({
          id,
          number,
          net: safeNet,
          layer: r.layerId,
          bounds,
          ...(drill?.holeWidthNm ? { holeWidthNm: drill.holeWidthNm } : {}),
          ...(drill?.holeHeightNm ? { holeHeightNm: drill.holeHeightNm } : {}),
          ...(drill?.metallized !== undefined ? { metallized: drill.metallized } : {}),
          xNm: Math.round((bounds.minXNm + bounds.maxXNm) / 2),
          yNm: Math.round((bounds.minYNm + bounds.maxYNm) / 2),
        });
      }
    }
  }
  const parts = [...bodies.values()].sort(order);
  for (const part of parts) part.pins.sort(order);
  await assertCanvas(eda, target);
  if (!options?.ignoreSelection) {
    requireState(JSON.stringify(selected) === JSON.stringify(await selectedIds(eda)), '读取期间选区已变化');
  }
  let copperLayers: CopperLayerInfo[] | undefined;
  try {
    const rawLayers = await eda.pcb_Layer?.getAllLayers?.();
    if (Array.isArray(rawLayers) && rawLayers.length) {
      const parsed = rawLayers
        .filter((l) => {
          if (!l || !(l.id === 1 || l.id === 2 || (l.id >= 15 && l.id <= 44))) return false;
          // EasyEDA Pro `pcb_Layer.getAllLayers()` returns ALL 32 copper layer slots (1, 2, 15..44),
          // marking inactive inner layers with `layerStatus === 0` (`EPCB_LayerStatus.NOT_USED`).
          const status = (l as unknown as { layerStatus?: unknown }).layerStatus;
          if (status === 0 || status === 'NOT_USED') return false;
          return true;
        })
        .map((l) => {
          const layerType = String(l.type ?? 'SIGNAL').toUpperCase();
          // EasyEDA Pro runtime enum value for `EPCB_LayerType.INTERNAL_ELECTRICAL` is `'PLANE'`.
          const isPlane = layerType === 'PLANE' || layerType === 'INTERNAL_ELECTRICAL';
          return {
            id: l.id,
            name: l.name || (l.id === 1 ? 'TopLayer' : l.id === 2 ? 'BottomLayer' : `Inner${l.id - 14}`),
            signal: !isPlane,
          };
        })
        .sort((a, b) => a.id - b.id);
      if (parsed.length) copperLayers = parsed;
    }
  } catch {
    /* optional in older EasyEDA Pro builds or minimal mocks */
  }
  // Best-effort read of exact free copper track endpoints (for incremental routing & diagonal clearance).
  // Pure read-only: gracefully omitted if mock or older client lacks `pcb_PrimitiveLine.getAll`.
  const tracks: SceneTrack[] = [];
  if (typeof eda.pcb_PrimitiveLine?.getAll === 'function') {
    const freeCopperLineIds = new Set<string>();
    for (const o of obstacles) {
      if (o.type === 'Line' && (o.layer === 1 || o.layer === 2 || (o.layer >= 15 && o.layer <= 44))) {
        freeCopperLineIds.add(o.id);
      }
    }
    if (freeCopperLineIds.size > 0) {
      try {
        const rawAllLines = (await eda.pcb_PrimitiveLine.getAll()) ?? [];
        for (const ln of rawAllLines) {
          if (!ln || typeof ln !== 'object') continue;
          const id = typeof ln.getState_PrimitiveId === 'function' ? String(ln.getState_PrimitiveId.call(ln) ?? '') : '';
          if (!id || !freeCopperLineIds.has(id)) continue;
          const sx = typeof ln.getState_StartX === 'function' ? Number(ln.getState_StartX.call(ln)) : NaN;
          const sy = typeof ln.getState_StartY === 'function' ? Number(ln.getState_StartY.call(ln)) : NaN;
          const ex = typeof ln.getState_EndX === 'function' ? Number(ln.getState_EndX.call(ln)) : NaN;
          const ey = typeof ln.getState_EndY === 'function' ? Number(ln.getState_EndY.call(ln)) : NaN;
          const wMil = typeof ln.getState_LineWidth === 'function' ? Number(ln.getState_LineWidth.call(ln)) : NaN;
          const row = rows.get(id);
          if (!Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(ex) || !Number.isFinite(ey)) continue;
          const net =
            typeof ln.getState_Net === 'function' && typeof ln.getState_Net.call(ln) === 'string'
              ? String(ln.getState_Net.call(ln))
              : (row?.net ?? '');
          const layer =
            typeof ln.getState_Layer === 'function' && Number.isFinite(Number(ln.getState_Layer.call(ln)))
              ? Number(ln.getState_Layer.call(ln))
              : (row?.layerId ?? 1);
          const widthNm = Number.isFinite(wMil) && wMil > 0 ? Math.max(50_000, nm(wMil)) : 200_000;
          tracks.push({
            id,
            net: typeof net === 'string' ? net : '',
            layer,
            widthNm,
            a: { xNm: nm(sx), yNm: nm(sy) },
            b: { xNm: nm(ex), yNm: nm(ey) },
          });
        }
      } catch {
        /* optional metadata */
      }
    }
  }
  // Best-effort read of exact free vias (drill hole & outer diameter for DFM & post-layout SI/PI).
  const vias: SceneVia[] = [];
  const freeViaIds = new Set<string>();
  for (const o of obstacles) {
    if (o.type === 'Via' && o.id) freeViaIds.add(o.id);
  }
  if (freeViaIds.size > 0 && typeof eda.pcb_PrimitiveVia?.getAll === 'function') {
    try {
      const rawAllVias = (await eda.pcb_PrimitiveVia.getAll()) ?? [];
      for (const v of rawAllVias) {
        if (!v || typeof v !== 'object') continue;
        const id = typeof v.getState_PrimitiveId === 'function' ? String(v.getState_PrimitiveId.call(v) ?? '') : '';
        if (!id || !freeViaIds.has(id)) continue;
        const xMil = typeof v.getState_X === 'function' ? Number(v.getState_X.call(v)) : NaN;
        const yMil = typeof v.getState_Y === 'function' ? Number(v.getState_Y.call(v)) : NaN;
        const holeMil = typeof v.getState_HoleDiameter === 'function' ? Number(v.getState_HoleDiameter.call(v)) : NaN;
        const diaMil = typeof v.getState_Diameter === 'function' ? Number(v.getState_Diameter.call(v)) : NaN;
        if (!Number.isFinite(xMil) || !Number.isFinite(yMil) || !Number.isFinite(diaMil) || diaMil <= 0) continue;
        const row = rows.get(id);
        const net =
          typeof v.getState_Net === 'function' && typeof v.getState_Net.call(v) === 'string'
            ? String(v.getState_Net.call(v))
            : (row?.net ?? '');
        const viaTypeRaw =
          typeof (v as unknown as { getState_ViaType?: () => unknown }).getState_ViaType === 'function'
            ? Number((v as unknown as { getState_ViaType: () => unknown }).getState_ViaType())
            : undefined;
        const holeNm = Number.isFinite(holeMil) && holeMil > 0 ? nm(holeMil) : Math.max(100_000, Math.round(nm(diaMil) * 0.5));
        vias.push({
          id,
          net: typeof net === 'string' ? net : '',
          xNm: nm(xMil),
          yNm: nm(yMil),
          holeNm,
          diameterNm: nm(diaMil),
          ...(viaTypeRaw !== undefined && Number.isFinite(viaTypeRaw) ? { viaType: viaTypeRaw } : {}),
        });
      }
    } catch {
      /* optional metadata */
    }
  }
  const pours: ScenePour[] = [];
  for (const o of obstacles) {
    if ((o.type === 'Pour' || o.type === 'Poured') && o.id) {
      pours.push({ id: o.id, net: o.net, layer: o.layer, bounds: o.bounds });
    }
  }
  // Best-effort read of exact silkscreen text metadata (mirror/text/rotation) for L4 mirror validation & preview.
  const silkTextById = new Map<string, (typeof silk)[number]>();
  for (const s of silk) {
    if (s.type === 'String' || s.type === 'Attribute') silkTextById.set(s.id, s);
  }
  if (silkTextById.size > 0) {
    const readSilkTextMeta = async (api: { getAll?: () => Promise<unknown[]> } | undefined, isAttr: boolean) => {
      if (typeof api?.getAll !== 'function') return;
      try {
        const items = await api.getAll();
        if (!Array.isArray(items)) return;
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, (() => unknown) | undefined>;
          const id = typeof rec.getState_PrimitiveId === 'function' ? String(rec.getState_PrimitiveId.call(item) ?? '') : '';
          const entry = id ? silkTextById.get(id) : undefined;
          if (!entry) continue;
          if (typeof rec.getState_Mirror === 'function') {
            entry.mirror = Boolean(rec.getState_Mirror.call(item));
          }
          if (typeof rec.getState_Rotation === 'function') {
            const rot = Number(rec.getState_Rotation.call(item));
            if (Number.isFinite(rot)) entry.rotationDeg = ((Math.round(rot) % 360) + 360) % 360;
          }
          const txtFn = isAttr ? rec.getState_Value : rec.getState_Text;
          if (typeof txtFn === 'function') {
            const txt = String(txtFn.call(item) ?? '').trim();
            if (txt) entry.text = txt;
          }
        }
      } catch {
        // Optional metadata: ignore on mock or older EDA clients
      }
    };
    await readSilkTextMeta(eda.pcb_PrimitiveString as unknown as { getAll?: () => Promise<unknown[]> }, false);
    await readSilkTextMeta(eda.pcb_PrimitiveAttribute as unknown as { getAll?: () => Promise<unknown[]> }, true);
  }

  // Best-effort read of active EasyEDA Pro DRC rule deck (P0-1 unified design rule floor).
  let editorRules: EditorDesignRules | undefined;
  try {
    const drcApi = eda.pcb_Drc as unknown as { getCurrentRuleConfiguration?: () => Promise<unknown> } | undefined;
    if (typeof drcApi?.getCurrentRuleConfiguration === 'function') {
      editorRules = extractEditorDesignRulesFromConfig(await drcApi.getCurrentRuleConfiguration());
    }
  } catch {
    // Optional metadata: ignore on mock or older EDA clients
  }

  const outlineIdsArr = outlineIdSet.size > 1 ? [...outlineIdSet].sort() : undefined;
  return {
    target,
    selected,
    board,
    outlineId,
    ...(outlineMissing ? { outlineMissing: true } : {}),
    ...(outlineIdsArr ? { outlineIds: outlineIdsArr } : {}),
    ...(boardOutlineKind !== 'rect' ? { boardOutlineKind } : {}),
    ...(boardPolygon ? { boardPolygon } : {}),
    ...(boardHoles && boardHoles.length > 0 ? { boardHoles } : {}),
    ...(boardAreaMm2 !== undefined ? { boardAreaMm2 } : {}),
    ...(copperLayers ? { copperLayers } : {}),
    ...(editorRules ? { editorRules } : {}),
    parts,
    silk: silk.sort(order),
    obstacles: obstacles.sort(order),
    ...(tracks.length > 0 ? { tracks: tracks.sort(order) } : {}),
    ...(vias.length > 0 ? { vias: vias.sort(order) } : {}),
    ...(pours.length > 0 ? { pours: pours.sort(order) } : {}),
  };
}
