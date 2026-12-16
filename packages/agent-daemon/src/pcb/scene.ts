import type {} from '@jlceda/pro-api-types';
import type { BoundsNm } from './padBounds.js';
import type { PointNm } from './peripheralTypes.js';
import type { PlacementTarget } from './placementIr.js';

export const NM = 25400;
export const GAP = 300_000, EDGE = 500_000, GRID = 50_800, REACH = 8_000_000;
export type Pin = PointNm & { id: string; number: string; net: string; layer: number; bounds: BoundsNm };
export type Body = PointNm & {
  id: string; ref: string; name?: string; layer: number; rotation: number; fixed: boolean;
  addIntoBom?: boolean; uniqueId?: string;
  // Component.bbox for display; bounds adds non-silkscreen child geometry for clearance.
  frame: BoundsNm; bounds: BoundsNm; pins: Pin[];
};
// Board convention for review only. A missing BOM flag is not evidence of DNP.
export const bomLabel = (part: Body) => part.addIntoBom === false ? { dnp: true } : {};
export type VerifiedDecoupling = { ref: string; targetIc: string; targetPin: string; net: string };
export type CopperLayerInfo = { id: number; name: string; signal: boolean };
export type Scene = {
  // Local preview constraints, never part of the captured editor revision.
  assembly?: {ref:string;edges:number[]}[];
  // Verified IC <-> decoupling bindings projected from `.eda-agent/pcb-brief.yaml`.
  decoupling?: VerifiedDecoupling[];
  // Actual copper stackup reported by EasyEDA Pro `pcb_Layer.getAllLayers()`.
  copperLayers?: CopperLayerInfo[];
  target: PlacementTarget; selected: string[]; board: BoundsNm; outlineId: string;
  // Track ink for consent and post-write checks, never for placement or framing.
  silk: { id: string; owner: string; type: string; layer: number; locked: boolean; bounds: BoundsNm }[];
  parts: Body[]; obstacles: { id: string; type: string; net: string; layer: number; bounds: BoundsNm }[];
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
  options?: { ignoreSelection?: boolean },
): Promise<Scene> {
  const target = await assertCanvas(eda, expected);
  const selected = options?.ignoreSelection ? [] : await selectedIds(eda);
  const outlines = await eda.pcb_PrimitivePolyline.getAll(undefined, 11);
  requireState(outlines.length === 1, '只支持单个独立矩形板框');
  const outline = outlines[0], outlineId = outline.getState_PrimitiveId();
  const rows = await collect(eda, target);
  const edge = rows.get(outlineId);
  requireState(edge && !edge.componentId && edge.layerId === 11, '未找到独立板框');
  const board = rectangle(outline.getState_Polygon().getSource(), outline.getState_LineWidth(), edge.bbox);
  const {free,names} = componentMetadata(await eda.sys_FileManager.getDocumentSource(), target.pcb);
  const bodies = new Map<string, Body>(), contacts = new Map<string, string>();
  for (const part of await eda.pcb_PrimitiveComponent.getAll()) {
    const id = part.getState_PrimitiveId(), r = rows.get(id), layer = part.getState_Layer(), rotation = part.getState_Rotation();
    requireState(r?.type === 'Component' && r.layerId === layer && r.locked === part.getState_PrimitiveLock() &&
      Number.isFinite(rotation) && !bodies.has(id), '器件状态不一致');
    const frame = box(r.bbox);
    const bom = part.getState_AddIntoBom?.();
    const uniqueId = part.getState_UniqueId?.();
    const body: Body = { id, name: displayName(part,names.get(id)), ref: part.getState_Designator() ?? '', layer, rotation, xNm: nm(part.getState_X()),
      addIntoBom: typeof bom === 'boolean' ? bom : undefined,
      uniqueId: typeof uniqueId === 'string' && uniqueId.trim() ? uniqueId : undefined,
      yNm: nm(part.getState_Y()), fixed: r.locked || !free.has(id), frame, bounds: frame, pins: [] };
    bodies.set(id, body);
    const pads = part.getState_Pads();
    requireState(Array.isArray(pads), '器件缺少触点');
    for (const pad of pads) {
      const key = id + pad.primitiveId, pin = rows.get(key);
      requireState(pad.primitiveId && pin?.componentId === id && !contacts.has(key) && pin.net === pad.net &&
        (pin.type === 'ComponentPad' || pin.type === 'Via'), '触点归属或网络不符');
      contacts.set(key, pad.padNumber);
    }
  }
  const obstacles: Scene['obstacles'] = [], silk: Scene['silk'] = [];
  // Explicit artwork only. Never relax pads, vias, copper text or unknown layers.
  const artwork = new Set<string>(['Attribute','String','Line','Arc','Polyline','Fill','Region','Image','Dimension']);
  for (const r of rows.values()) {
    const id = r.primitiveId;
    if (id === outlineId) continue;
    if (r.type === 'Component') { requireState(bodies.has(id), '器件快照不完整'); continue; }
    // Invisible attributes may be points at the origin or at the text anchor.
    if (r.type === 'Attribute' && r.bbox.left === r.bbox.right && r.bbox.top === r.bbox.bottom && Number.isFinite(r.bbox.left) && Number.isFinite(r.bbox.top)) continue;
    const bounds = box(r.bbox);
    if ((r.layerId === 3 || r.layerId === 4) && !r.net && artwork.has(r.type)) {
      if (r.componentId) {
        const owner = bodies.get(r.componentId);
        requireState(owner, '丝印归属缺失');
        if (r.locked) owner.fixed = true;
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
    if (r.locked || r.layerId === 11 || r.layerId === 12 || r.type === 'Via' || r.type === 'Line' || r.type === 'Arc') owner.fixed = true;
    if (r.type === 'ComponentPad') {
      const number = contacts.get(id);
      requireState(number && typeof r.net === 'string', '缺少脚号或网络');
      owner.pins.push({ id, number, net: r.net, layer: r.layerId, bounds,
        xNm: Math.round((bounds.minXNm + bounds.maxXNm) / 2), yNm: Math.round((bounds.minYNm + bounds.maxYNm) / 2) });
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
  return {
    target,
    selected,
    board,
    outlineId,
    ...(copperLayers ? { copperLayers } : {}),
    parts,
    silk: silk.sort(order),
    obstacles: obstacles.sort(order),
  };
}
