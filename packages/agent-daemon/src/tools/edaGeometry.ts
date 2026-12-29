import type { EdaBridge } from '../bridge/edaBridge.js';

export interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export type PinSide = 'left' | 'right' | 'top' | 'bottom' | 'unknown';

export interface SymbolPinGeom {
  pinNumber: string;
  pinName: string;
  /** Pin connection endpoint X in schematic local coordinates (+X right, +Y up, 10-mil units) */
  x: number;
  /** Pin connection endpoint Y in schematic local coordinates (+X right, +Y up, 10-mil units) */
  y: number;
  /** Outward wire direction angle (0=right, 90=up, 180=left, 270=down) */
  rotation: number;
  side: PinSide;
  length: number;
  /** Optional official electrical pin direction (e.g. 'IN', 'OUT', 'Bidirectional', 'Power', 'Undefined') */
  direction?: string;
  /** Optional official pin ID from lib_Symbol.getGeometry / sch_SourcePin.getGeometry */
  pinId?: string;
}

export interface SymbolTextAnchor {
  /** Attribute key, e.g. 'Designator' | 'Name' | 'Value' */
  key: string;
  /** Local anchor X in schematic units (+X right, +Y up, 10-mil units) */
  x: number;
  /** Local anchor Y in schematic units (+X right, +Y up, 10-mil units) */
  y: number;
  /** Text rotation angle in degrees */
  rotation: number;
  alignHorizontal?: 'left' | 'center' | 'right';
  alignVertical?: 'top' | 'middle' | 'bottom';
  /** False when explicitly hidden in `.esym` ATTR */
  valueVisible?: boolean;
  fontSize?: number;
}

export interface ResolvedComponentTextLabel {
  key: string;
  text: string;
  /** World schematic X (+X right, 10-mil units) */
  x: number;
  /** World schematic Y (+Y up, 10-mil units) */
  y: number;
  /** World text rotation angle in degrees (CCW) */
  rotation: number;
  alignHorizontal: 'left' | 'center' | 'right';
  alignVertical: 'top' | 'middle' | 'bottom';
  fontSize?: number;
  bbox: BBox;
}

export interface SymbolGeometry {
  symbolUuid: string;
  bodyBBox: BBox;
  fullBBox: BBox;
  pins: SymbolPinGeom[];
  twoPinOrientation?: 'horizontal' | 'vertical';
  /** Default component-level text anchors (`Designator` / `Name` / `Value`) from EasyEDA Pro or `.esym` */
  textAnchors?: SymbolTextAnchor[];
}

export interface CompactSymbolGeometrySummary {
  body_size: string;
  full_size: string;
  body_bbox: [number, number, number, number];
  full_bbox: [number, number, number, number];
  default_orientation?: 'horizontal' | 'vertical';
  rotate_hint?: string;
  pins_by_side: Partial<Record<PinSide, string[]>>;
}

export interface SheetSafeArea {
  has_sheet: boolean;
  /** 图幅标签：以实际图框几何或页面宽高属性为准（无法测量时才回退到标题栏文本） */
  page_size?: string;
  /** page_size 的来源：实测图纸符号几何 / 图页宽高属性(Width×Height) / 标题栏元数据文本 / 默认值 */
  page_size_source?:
    | 'sheet_symbol_geometry'
    | 'title_block_dimensions'
    | 'title_block_text'
    | 'default';
  /** 实测或属性声明的图框尺寸（10mil 单位），在明确可得时给出 */
  sheet_size?: { width: number; height: number };
  /** 是否显示右下角明细表 */
  show_title_block?: boolean;
  /** 是否显示图纸外边框 */
  show_border?: boolean;
  /** 标题栏 / 图纸属性里的图页尺寸文本（可能与实际图框不一致） */
  page_size_text?: string;
  /** 文本与实际图框不一致时的说明 */
  note?: string;
  coord_system?: string;
  estimated?: boolean;
  sheet_bbox?: BBox;
  drawable_bbox?: BBox;
  title_block_bbox?: BBox;
  recommended_main_area?: BBox;
  occupied_bbox?: BBox;
}

export interface PlacedObstacle {
  ref: string;
  primitiveId: string;
  x: number;
  y: number;
  rotation: number;
  mirror: boolean;
  bodyBBox: BBox;
  fullBBox: BBox;
  pinCount: number;
  /** Optional displayed schematic value/name text (for accurate silkscreen/label collision checks) */
  displayValue?: string;
  /** Optional symbol-local default text anchors (`Designator` / `Name` / `Value`) */
  textAnchors?: SymbolTextAnchor[];
  /** Optional actual live attribute text labels read from `sch_PrimitiveAttribute.getAll()` */
  textLabels?: ResolvedComponentTextLabel[];
  /** Optional world pins (used only for pin-free-side fallback when no anchors/live labels exist) */
  pins?: ReadonlyArray<{ x: number; y: number; rotation: number }>;
}

export function roundHalf(n: number): number {
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 2) / 2;
  return Object.is(r, -0) ? 0 : r;
}

export function normalizeRotation90(rotation: number): 0 | 90 | 180 | 270 {
  const deg = (((Math.round(rotation / 90) * 90) % 360) + 360) % 360;
  if (deg === 90) return 90;
  if (deg === 180) return 180;
  if (deg === 270) return 270;
  return 0;
}

export function dirVectorFromRotation(rotation: number): { dx: number; dy: number } {
  const deg = normalizeRotation90(rotation);
  if (deg === 0) return { dx: 1, dy: 0 };
  if (deg === 90) return { dx: 0, dy: 1 };
  if (deg === 180) return { dx: -1, dy: 0 };
  return { dx: 0, dy: -1 };
}

export function sideFromRotation(rotation: number): PinSide {
  const deg = normalizeRotation90(rotation);
  if (deg === 0) return 'right';
  if (deg === 90) return 'top';
  if (deg === 180) return 'left';
  if (deg === 270) return 'bottom';
  return 'unknown';
}

/**
 * Rotate point (x, y) counter-clockwise in EasyEDA Pro schematic coordinates (+X right, +Y up).
 */
export function rotatePointCCW(x: number, y: number, rotation: number): { x: number; y: number } {
  const deg = normalizeRotation90(rotation);
  if (deg === 0) return { x: roundHalf(x), y: roundHalf(y) };
  if (deg === 90) return { x: roundHalf(-y), y: roundHalf(x) };
  if (deg === 180) return { x: roundHalf(-x), y: roundHalf(-y) };
  return { x: roundHalf(y), y: roundHalf(-x) };
}

export function transformLocalPoint(
  lx: number,
  ly: number,
  originX: number,
  originY: number,
  rotation = 0,
  mirror = false,
): { x: number; y: number } {
  const mx = mirror ? -lx : lx;
  const r = rotatePointCCW(mx, ly, rotation);
  return { x: roundHalf(originX + r.x), y: roundHalf(originY + r.y) };
}

export function transformLocalBBox(
  bbox: BBox,
  originX: number,
  originY: number,
  rotation = 0,
  mirror = false,
): BBox {
  const corners = [
    transformLocalPoint(bbox.minX, bbox.minY, originX, originY, rotation, mirror),
    transformLocalPoint(bbox.minX, bbox.maxY, originX, originY, rotation, mirror),
    transformLocalPoint(bbox.maxX, bbox.minY, originX, originY, rotation, mirror),
    transformLocalPoint(bbox.maxX, bbox.maxY, originX, originY, rotation, mirror),
  ];
  return {
    minX: Math.min(...corners.map((c) => c.x)),
    minY: Math.min(...corners.map((c) => c.y)),
    maxX: Math.max(...corners.map((c) => c.x)),
    maxY: Math.max(...corners.map((c) => c.y)),
  };
}

/**
 * Given a symbol's local pin offset and desired world pin position, solve the component anchor (x, y).
 */
export const SCHEMATIC_GRID = 10;

export function solveOriginForPinAlign(
  localPinX: number,
  localPinY: number,
  desiredPinX: number,
  desiredPinY: number,
  rotation = 0,
  mirror = false,
): { x: number; y: number } {
  const mx = mirror ? -localPinX : localPinX;
  const r = rotatePointCCW(mx, localPinY, rotation);
  return {
    x: roundHalf(desiredPinX - r.x),
    y: roundHalf(desiredPinY - r.y),
  };
}

/**
 * Snap a component origin by at most ±(grid/2) along each axis so that the maximum number
 * of its pins land squarely on `grid` (0.1 inch = 10 schematic units) intersections.
 * Handles symbols whose internal origin is shifted by 5 units from their 10-mil pin pitch (e.g. J1 Type-C).
 */
export function snapOriginToPinGrid(
  originX: number,
  originY: number,
  geom: SymbolGeometry,
  rotation = 0,
  mirror = false,
  grid = SCHEMATIC_GRID,
): { x: number; y: number; dx: number; dy: number } {
  if (!geom.pins || geom.pins.length === 0) {
    const sx = Math.round(originX / grid) * grid;
    const sy = Math.round(originY / grid) * grid;
    return { x: sx, y: sy, dx: roundHalf(sx - originX), dy: roundHalf(sy - originY) };
  }

  const worldPins = geom.pins.map((p) =>
    transformLocalPoint(p.x, p.y, originX, originY, rotation, mirror),
  );

  const bestAxisDelta = (vals: number[]): number => {
    const counts = new Map<number, number>();
    for (const v of vals) {
      const snapped = Math.round(v / grid) * grid;
      const d = roundHalf(snapped - v);
      counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    let bestDelta = 0;
    let bestCount = -1;
    for (const [d, cnt] of counts.entries()) {
      if (
        cnt > bestCount ||
        (cnt === bestCount && Math.abs(d) < Math.abs(bestDelta)) ||
        (cnt === bestCount && Math.abs(d) === Math.abs(bestDelta) && d > bestDelta)
      ) {
        bestCount = cnt;
        bestDelta = d;
      }
    }
    return bestDelta;
  };

  const dx = bestAxisDelta(worldPins.map((p) => p.x));
  const dy = bestAxisDelta(worldPins.map((p) => p.y));
  return {
    x: roundHalf(originX + dx),
    y: roundHalf(originY + dy),
    dx,
    dy,
  };
}

export function expandBBox(b: BBox, pad: number): BBox {
  return {
    minX: b.minX - pad,
    minY: b.minY - pad,
    maxX: b.maxX + pad,
    maxY: b.maxY + pad,
  };
}

export function bboxesOverlap(a: BBox, b: BBox, strict = false): boolean {
  if (strict) {
    return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
  }
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

export function bboxGap(a: BBox, b: BBox): { dx: number; dy: number; dist: number } {
  const dx = Math.max(0, b.minX - a.maxX, a.minX - b.maxX);
  const dy = Math.max(0, b.minY - a.maxY, a.minY - b.maxY);
  return { dx, dy, dist: Math.hypot(dx, dy) };
}

export function mergeBBoxes(boxes: BBox[]): BBox | undefined {
  if (boxes.length === 0) return undefined;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const b of boxes) {
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { minX: roundHalf(minX), minY: roundHalf(minY), maxX: roundHalf(maxX), maxY: roundHalf(maxY) };
}

function finalizeTwoPinOrientation(pins: SymbolPinGeom[]): 'horizontal' | 'vertical' | undefined {
  if (pins.length !== 2) return undefined;
  const dx = Math.abs(pins[0].x - pins[1].x);
  const dy = Math.abs(pins[0].y - pins[1].y);
  if (dx >= dy) return 'horizontal';
  return 'vertical';
}

function sortPinsNaturally(pins: SymbolPinGeom[]): SymbolPinGeom[] {
  return [...pins].sort((a, b) => {
    const na = Number(a.pinNumber);
    const nb = Number(b.pinNumber);
    if (Number.isFinite(na) && Number.isFinite(nb) && a.pinNumber !== '' && b.pinNumber !== '') {
      return na - nb;
    }
    return a.pinNumber.localeCompare(b.pinNumber);
  });
}

/**
 * Fallback parser for raw EasyEDA Pro `.esym` JSONL symbol source.
 * Supports BOTH:
 * - Format A (EasyEDA Pro v2/v3 JSON array lines `["PART", ...]`, `["PIN", ...]`, `["ATTR", ...]`, `["RECT", ...]`, ...): Y-up natively.
 * - Format B (`head||body|` JSONL stream): Y-down by default unless `CANVAS` declares `yAxisDirection: "up"`.
 * In both formats, pin `rotation` points INWARD toward the body; schematic canvas pins point OUTWARD (+180°).
 */
export function parseEsymGeometry(
  symbolUuid: string,
  source: string,
  subPartName?: string,
): SymbolGeometry | undefined {
  if (!source || typeof source !== 'string') return undefined;

  interface PartBucket {
    rawPins: Map<string, { x: number; y: number; rotation: number; length: number }>;
    pinNum: Map<string, string>;
    pinName: Map<string, string>;
    textAnchors: SymbolTextAnchor[];
    partBodyBBox?: BBox;
    geomXs: number[];
    geomYs: number[];
  }

  const makeBucket = (): PartBucket => ({
    rawPins: new Map(),
    pinNum: new Map(),
    pinName: new Map(),
    textAnchors: [],
    geomXs: [],
    geomYs: [],
  });

  const fontStyles = new Map<
    string,
    {
      fontSize?: number;
      alignHorizontal?: 'left' | 'center' | 'right';
      alignVertical?: 'top' | 'middle' | 'bottom';
    }
  >();

  const isSymbolTextKey = (k: string): boolean => {
    const low = k.trim().toLowerCase();
    return low === 'designator' || low === 'name' || low === 'value';
  };

  const buckets = new Map<string, PartBucket>();
  const partOrder: string[] = [];
  const getBucket = (partKey: string): PartBucket => {
    let b = buckets.get(partKey);
    if (!b) {
      b = makeBucket();
      buckets.set(partKey, b);
      partOrder.push(partKey);
    }
    return b;
  };

  // Pre-scan for Format B CANVAS yAxisDirection hint & Format A FONTSTYLE records (Format A is always Y-up)
  let formatBYSign = -1; // default Y-down -> flip to schematic Y-up
  const lines = source.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('["FONTSTYLE"')) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        if (arr[0] === 'FONTSTYLE' && typeof arr[1] === 'string' && arr[1].trim()) {
          const style: {
            fontSize?: number;
            alignHorizontal?: 'left' | 'center' | 'right';
            alignVertical?: 'top' | 'middle' | 'bottom';
          } = {};
          const fsNum = Number(arr[5]);
          if (Number.isFinite(fsNum) && fsNum > 0) style.fontSize = fsNum;
          // EasyEDA Pro v2/v3 FONTSTYLE: [10]=vAlign (0=top,1=middle,2=bottom), [11]=hAlign (0=left,1=center,2=right)
          if (arr.length >= 12) {
            if (arr[10] === 0) style.alignVertical = 'top';
            else if (arr[10] === 1) style.alignVertical = 'middle';
            else if (arr[10] === 2) style.alignVertical = 'bottom';
            if (arr[11] === 0) style.alignHorizontal = 'left';
            else if (arr[11] === 1) style.alignHorizontal = 'center';
            else if (arr[11] === 2) style.alignHorizontal = 'right';
          }
          fontStyles.set(arr[1].trim(), style);
        }
      } catch {
        // ignore malformed font style lines
      }
      continue;
    }
    const sep = rawLine.indexOf('||');
    if (sep <= 0) continue;
    if (!rawLine.includes('"CANVAS"')) continue;
    try {
      const head = JSON.parse(rawLine.slice(0, sep)) as { type?: string };
      if (head.type !== 'CANVAS') continue;
      const bodyEnd = rawLine.endsWith('|') ? rawLine.length - 1 : rawLine.length;
      const body = JSON.parse(rawLine.slice(sep + 2, bodyEnd)) as Record<string, unknown>;
      const yd = String(body.yAxisDirection ?? '').trim().toLowerCase();
      if (yd === 'up') formatBYSign = 1;
      else if (yd === 'down') formatBYSign = -1;
    } catch {
      // ignore
    }
  }

  let curPart = '_default';
  const pushGeomPt = (bucket: PartBucket, ex: unknown, ey: unknown, ySign: number) => {
    const x = Number(ex);
    const y = Number(ey);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      bucket.geomXs.push(x);
      bucket.geomYs.push(ySign * y);
    }
  };

  // Pin outward rotation in schematic Y-up coordinates
  const toOutwardRot = (erot: number, ySign: number): number => {
    // When flipping Y-down -> Y-up, vertical angles mirror (90 <-> 270) before +180;
    // notice (360 - erot + 180) === (540 - erot), while horizontal (0 <-> 180) stay identical.
    // Wait: empirically verified in SAMPLE_TPS63031_ESYM (Format B) that erot=0 -> 180,
    // and in Format A (Y-up) erot=270 (top pin pointing down into body) -> 90 (outward up),
    // erot=90 (bottom pin pointing up into body) -> 270 (outward down), erot=0 -> 180, erot=180 -> 0.
    if (ySign > 0) return normalizeRotation90(erot + 180);
    return normalizeRotation90(erot + 180);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // Format A: EasyEDA Pro JSON array lines `["PIN", ...]`, `["ATTR", ...]`, `["RECT", ...]`, `["PART", ...]`
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        const tag = String(arr[0] ?? '');
        if (tag === 'PART' && typeof arr[1] === 'string' && arr[1].trim()) {
          curPart = arr[1].trim();
          const bucket = getBucket(curPart);
          const meta = arr[2] && typeof arr[2] === 'object' ? (arr[2] as Record<string, unknown>) : null;
          if (meta && Array.isArray(meta.BBOX) && meta.BBOX.length === 4) {
            const [x1, y1, x2, y2] = meta.BBOX.map(Number);
            if ([x1, y1, x2, y2].every(Number.isFinite)) {
              bucket.partBodyBBox = {
                minX: roundHalf(Math.min(x1, x2)),
                minY: roundHalf(Math.min(y1, y2)),
                maxX: roundHalf(Math.max(x1, x2)),
                maxY: roundHalf(Math.max(y1, y2)),
              };
            }
          }
        } else if (tag === 'PIN' && arr.length >= 8 && typeof arr[1] === 'string') {
          const id = arr[1];
          const px = Number(arr[4]);
          const py = Number(arr[5]);
          const len = Number(arr[6] ?? 10);
          const erot = Number(arr[7] ?? 0);
          if (Number.isFinite(px) && Number.isFinite(py)) {
            const bucket = getBucket(curPart);
            bucket.rawPins.set(id, {
              x: roundHalf(px),
              y: roundHalf(py),
              rotation: toOutwardRot(erot, 1),
              length: Number.isFinite(len) ? len : 10,
            });
          }
        } else if (tag === 'ATTR' && arr.length >= 5) {
          const parentId = typeof arr[2] === 'string' ? arr[2].trim() : '';
          const k = String(arr[3] ?? '').trim();
          const val = String(arr[4] ?? '').trim();
          const bucket = getBucket(curPart);
          if (parentId) {
            if (k === 'NUMBER' || k === 'Pin Number') bucket.pinNum.set(parentId, val);
            else if (k === 'NAME' || k === 'Pin Name') bucket.pinName.set(parentId, val);
          } else if (isSymbolTextKey(k) && arr.length >= 9) {
            const rawX = arr[7];
            const rawY = arr[8];
            const ax = rawX === null || rawX === undefined || rawX === '' ? NaN : Number(rawX);
            const ay = rawY === null || rawY === undefined || rawY === '' ? NaN : Number(rawY);
            if (Number.isFinite(ax) && Number.isFinite(ay)) {
              const rotNum = Number(arr[9] ?? 0);
              const rawShowVal = arr[6];
              const valueVisible =
                rawShowVal === undefined || rawShowVal === null
                  ? undefined
                  : rawShowVal !== 0 && rawShowVal !== false;
              const styleId = typeof arr[10] === 'string' ? arr[10].trim() : '';
              const st = styleId ? fontStyles.get(styleId) : undefined;
              bucket.textAnchors.push({
                key: k,
                x: roundHalf(ax),
                y: roundHalf(ay),
                rotation: Number.isFinite(rotNum) ? ((Math.round(rotNum) % 360) + 360) % 360 : 0,
                ...(st?.alignHorizontal ? { alignHorizontal: st.alignHorizontal } : {}),
                ...(st?.alignVertical ? { alignVertical: st.alignVertical } : {}),
                ...(valueVisible !== undefined ? { valueVisible } : {}),
                ...(st?.fontSize ? { fontSize: st.fontSize } : {}),
              });
            }
          }
        } else if (tag === 'RECT' && arr.length >= 6) {
          const bucket = getBucket(curPart);
          pushGeomPt(bucket, arr[2], arr[3], 1);
          pushGeomPt(bucket, arr[4], arr[5], 1);
        } else if (tag === 'POLY' && arr.length >= 3 && Array.isArray(arr[2])) {
          const bucket = getBucket(curPart);
          const rawPts = arr[2] as unknown[];
          for (let i = 0; i + 1 < rawPts.length; i += 2) {
            pushGeomPt(bucket, rawPts[i], rawPts[i + 1], 1);
          }
        } else if (tag === 'CIRCLE' && arr.length >= 5) {
          const cx = Number(arr[2]);
          const cy = Number(arr[3]);
          const r = Math.abs(Number(arr[4] ?? 0));
          if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r)) {
            const bucket = getBucket(curPart);
            pushGeomPt(bucket, cx - r, cy - r, 1);
            pushGeomPt(bucket, cx + r, cy + r, 1);
          }
        } else if (tag === 'ARC' && arr.length >= 4 && Array.isArray(arr[2])) {
          const bucket = getBucket(curPart);
          const rawPts = arr[2] as unknown[];
          for (let i = 0; i + 1 < rawPts.length; i += 2) {
            pushGeomPt(bucket, rawPts[i], rawPts[i + 1], 1);
          }
        }
      } catch {
        // ignore malformed array lines
      }
      continue;
    }

    // Format B: `head||body|` JSONL stream
    const sep = rawLine.indexOf('||');
    if (sep <= 0) continue;
    const headStr = rawLine.slice(0, sep);
    const bodyEnd = rawLine.endsWith('|') ? rawLine.length - 1 : rawLine.length;
    const bodyStr = rawLine.slice(sep + 2, bodyEnd);
    try {
      const head = JSON.parse(headStr) as { type?: string; id?: string };
      const body = JSON.parse(bodyStr) as Record<string, unknown>;
      const t = head.type;
      const explicitPart = typeof body.partId === 'string' && body.partId.trim() ? body.partId.trim() : '';

      if (t === 'PART') {
        const pid = explicitPart || (typeof head.id === 'string' && head.id.trim() ? head.id.trim() : curPart);
        curPart = pid;
        const bucket = getBucket(curPart);
        if (Array.isArray(body.BBOX) && body.BBOX.length === 4) {
          const [x1, ey1, x2, ey2] = body.BBOX.map(Number);
          if ([x1, ey1, x2, ey2].every(Number.isFinite)) {
            bucket.partBodyBBox = {
              minX: roundHalf(Math.min(x1, x2)),
              minY: roundHalf(Math.min(formatBYSign * ey1, formatBYSign * ey2)),
              maxX: roundHalf(Math.max(x1, x2)),
              maxY: roundHalf(Math.max(formatBYSign * ey1, formatBYSign * ey2)),
            };
          }
        }
      } else if (t === 'PIN' && head.id) {
        const bucket = getBucket(explicitPart || curPart);
        const px = Number(body.x ?? 0);
        const py = Number(body.y ?? 0);
        const erot = Number(body.rotation ?? 0);
        const len = Number(body.length ?? 10);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          bucket.rawPins.set(head.id, {
            x: roundHalf(px),
            y: roundHalf(formatBYSign * py),
            rotation: toOutwardRot(erot, formatBYSign),
            length: Number.isFinite(len) ? len : 10,
          });
        }
      } else if (t === 'ATTR') {
        const parentId = typeof body.parentId === 'string' ? body.parentId.trim() : '';
        const bucket = getBucket(explicitPart || curPart);
        const k = String(body.key ?? '').trim();
        if (parentId) {
          if (k === 'Pin Number' || k === 'NUMBER') {
            bucket.pinNum.set(parentId, String(body.value ?? '').trim());
          } else if (k === 'Pin Name' || k === 'NAME') {
            bucket.pinName.set(parentId, String(body.value ?? '').trim());
          }
        } else if (isSymbolTextKey(k)) {
          const rawX = body.positionX ?? body.x;
          const rawY = body.positionY ?? body.y;
          const ax = rawX === null || rawX === undefined || rawX === '' ? NaN : Number(rawX);
          const ay = rawY === null || rawY === undefined || rawY === '' ? NaN : Number(rawY);
          if (Number.isFinite(ax) && Number.isFinite(ay)) {
            const rotNum = Number(body.angle ?? body.rotation ?? 0);
            const rawShowVal = body.valueVisible ?? body.showValue;
            const valueVisible =
              rawShowVal === undefined || rawShowVal === null
                ? undefined
                : rawShowVal !== 0 && rawShowVal !== false;
            const align = mapEdaTextAlignMode(body.alignMode);
            const fsNum = Number(body.fontSize);
            bucket.textAnchors.push({
              key: k,
              x: roundHalf(ax),
              y: roundHalf(formatBYSign * ay),
              rotation: Number.isFinite(rotNum) ? ((Math.round(rotNum) % 360) + 360) % 360 : 0,
              ...(align ? { alignHorizontal: align.alignHorizontal, alignVertical: align.alignVertical } : {}),
              ...(valueVisible !== undefined ? { valueVisible } : {}),
              ...(Number.isFinite(fsNum) && fsNum > 0 ? { fontSize: fsNum } : {}),
            });
          }
        }
      } else if (t === 'RECT') {
        const bucket = getBucket(explicitPart || curPart);
        pushGeomPt(bucket, body.dotX1 ?? body.x, body.dotY1 ?? body.y, formatBYSign);
        pushGeomPt(
          bucket,
          body.dotX2 ?? Number(body.x) + Number(body.width),
          body.dotY2 ?? Number(body.y) + Number(body.height),
          formatBYSign,
        );
      } else if (t === 'POLY' && Array.isArray(body.points)) {
        const bucket = getBucket(explicitPart || curPart);
        for (const pt of body.points as Array<Record<string, unknown>>) {
          pushGeomPt(bucket, pt?.x, pt?.y, formatBYSign);
        }
      } else if (t === 'ARC') {
        const bucket = getBucket(explicitPart || curPart);
        pushGeomPt(bucket, body.startX, body.startY, formatBYSign);
        pushGeomPt(bucket, body.referX, body.referY, formatBYSign);
        pushGeomPt(bucket, body.endX, body.endY, formatBYSign);
      } else if (t === 'CIRCLE') {
        const bucket = getBucket(explicitPart || curPart);
        const cx = Number(body.centerX ?? body.x);
        const cy = Number(body.centerY ?? body.y);
        const r = Math.abs(Number(body.radius ?? 0));
        if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r)) {
          pushGeomPt(bucket, cx - r, cy - r, formatBYSign);
          pushGeomPt(bucket, cx + r, cy + r, formatBYSign);
        }
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  // Pick target part bucket (honor subPartName when multi-part; otherwise first non-empty part)
  let chosen: PartBucket | undefined;
  const reqSub = subPartName?.trim().toLowerCase();
  if (reqSub) {
    for (const pk of partOrder) {
      if (pk.toLowerCase() === reqSub || pk.toLowerCase().endsWith(`.${reqSub}`)) {
        chosen = buckets.get(pk);
        break;
      }
    }
  }
  if (!chosen) {
    for (const pk of partOrder) {
      const b = buckets.get(pk)!;
      if (b.rawPins.size > 0 || b.partBodyBBox || b.geomXs.length > 0) {
        chosen = b;
        break;
      }
    }
  }
  if (!chosen) return undefined;

  const pins: SymbolPinGeom[] = sortPinsNaturally(
    Array.from(chosen.rawPins.entries()).map(([id, p]) => ({
      pinNumber: chosen!.pinNum.get(id) ?? '',
      pinName: chosen!.pinName.get(id) ?? '',
      x: p.x,
      y: p.y,
      rotation: p.rotation,
      side: sideFromRotation(p.rotation),
      length: p.length,
    })),
  );

  if (pins.length === 0 && !chosen.partBodyBBox && chosen.geomXs.length === 0) {
    return undefined;
  }

  let bodyBBox: BBox;
  if (chosen.geomXs.length > 0 && chosen.geomYs.length > 0) {
    bodyBBox = {
      minX: roundHalf(Math.min(...chosen.geomXs)),
      minY: roundHalf(Math.min(...chosen.geomYs)),
      maxX: roundHalf(Math.max(...chosen.geomXs)),
      maxY: roundHalf(Math.max(...chosen.geomYs)),
    };
  } else if (chosen.partBodyBBox) {
    bodyBBox = chosen.partBodyBBox;
  } else {
    // Derive approximate body from pin inner roots
    const innerXs: number[] = [];
    const innerYs: number[] = [];
    for (const p of pins) {
      const vec = dirVectorFromRotation(p.rotation);
      innerXs.push(p.x - vec.dx * p.length);
      innerYs.push(p.y - vec.dy * p.length);
    }
    bodyBBox = {
      minX: roundHalf(Math.min(...innerXs)),
      minY: roundHalf(Math.min(...innerYs)),
      maxX: roundHalf(Math.max(...innerXs)),
      maxY: roundHalf(Math.max(...innerYs)),
    };
  }

  const allXs = [bodyBBox.minX, bodyBBox.maxX, ...pins.map((p) => p.x)];
  const allYs = [bodyBBox.minY, bodyBBox.maxY, ...pins.map((p) => p.y)];
  const fullBBox: BBox = {
    minX: roundHalf(Math.min(...allXs)),
    minY: roundHalf(Math.min(...allYs)),
    maxX: roundHalf(Math.max(...allXs)),
    maxY: roundHalf(Math.max(...allYs)),
  };

  const defaultBucket = buckets.get('_default');
  const textAnchors =
    chosen.textAnchors.length > 0
      ? chosen.textAnchors
      : defaultBucket && defaultBucket !== chosen && defaultBucket.textAnchors.length > 0
        ? defaultBucket.textAnchors
        : [];

  return {
    symbolUuid,
    bodyBBox,
    fullBBox,
    pins,
    twoPinOrientation: finalizeTwoPinOrientation(pins),
    ...(textAnchors.length > 0 ? { textAnchors } : {}),
  };
}

// In-memory LRU-like cache for symbol geometries (symbols rarely change within a session)
const SYMBOL_GEOM_CACHE_MAX = 300;
const symbolGeomCache = new Map<string, SymbolGeometry>();

export function clearSymbolGeometryCache(): void {
  symbolGeomCache.clear();
}

function parseNativeSymbolGeometry(
  symbolUuid: string,
  raw: Record<string, unknown>,
): SymbolGeometry | undefined {
  const b = raw.bodyBBox as Record<string, unknown> | undefined;
  const f = raw.fullBBox as Record<string, unknown> | undefined;
  const rawPins = Array.isArray(raw.pins) ? (raw.pins as Array<Record<string, unknown>>) : [];

  const toBBox = (o?: Record<string, unknown>): BBox | undefined => {
    if (!o) return undefined;
    const minX = Number(o.minX);
    const minY = Number(o.minY);
    const maxX = Number(o.maxX);
    const maxY = Number(o.maxY);
    if (![minX, minY, maxX, maxY].every(Number.isFinite)) return undefined;
    return {
      minX: roundHalf(Math.min(minX, maxX)),
      minY: roundHalf(Math.min(minY, maxY)),
      maxX: roundHalf(Math.max(minX, maxX)),
      maxY: roundHalf(Math.max(minY, maxY)),
    };
  };

  const bodyBBox = toBBox(b);
  const fullBBox = toBBox(f);
  if (!bodyBBox && !fullBBox && rawPins.length === 0) return undefined;

  const pins: SymbolPinGeom[] = sortPinsNaturally(
    rawPins.map((p) => {
      const rot = normalizeRotation90(Number(p.rotation ?? 0));
      const rawSide = typeof p.side === 'string' ? p.side.toLowerCase() : '';
      const side: PinSide =
        rawSide === 'left' || rawSide === 'right' || rawSide === 'top' || rawSide === 'bottom'
          ? rawSide
          : sideFromRotation(rot);
      return {
        pinNumber: String(p.pinNumber ?? '').trim(),
        pinName: String(p.pinName ?? '').trim(),
        x: roundHalf(Number(p.x ?? 0)),
        y: roundHalf(Number(p.y ?? 0)),
        rotation: rot,
        side,
        length: Number.isFinite(Number(p.length)) ? Number(p.length) : 10,
        ...(typeof p.direction === 'string' && p.direction.trim()
          ? { direction: p.direction.trim() }
          : {}),
        ...(typeof p.pinId === 'string' && p.pinId.trim() ? { pinId: p.pinId.trim() } : {}),
      };
    }),
  );

  const fallbackBox: BBox = bodyBBox ??
    fullBBox ?? {
      minX: Math.min(...pins.map((p) => p.x)),
      minY: Math.min(...pins.map((p) => p.y)),
      maxX: Math.max(...pins.map((p) => p.x)),
      maxY: Math.max(...pins.map((p) => p.y)),
    };

  const rawTextAnchors = Array.isArray(raw.textAnchors)
    ? (raw.textAnchors as Array<Record<string, unknown>>)
    : [];
  const textAnchors: SymbolTextAnchor[] = [];
  for (const ta of rawTextAnchors) {
    if (!ta || typeof ta !== 'object') continue;
    const key = String(ta.key ?? '').trim();
    const ax = Number(ta.x);
    const ay = Number(ta.y);
    if (!key || !Number.isFinite(ax) || !Number.isFinite(ay)) continue;
    const rotNum = Number(ta.rotation ?? 0);
    const h = ta.alignHorizontal;
    const v = ta.alignVertical;
    const fsNum = Number(ta.fontSize);
    textAnchors.push({
      key,
      x: roundHalf(ax),
      y: roundHalf(ay),
      rotation: Number.isFinite(rotNum) ? ((Math.round(rotNum) % 360) + 360) % 360 : 0,
      ...(h === 'left' || h === 'center' || h === 'right' ? { alignHorizontal: h } : {}),
      ...(v === 'top' || v === 'middle' || v === 'bottom' ? { alignVertical: v } : {}),
      ...(typeof ta.valueVisible === 'boolean' ? { valueVisible: ta.valueVisible } : {}),
      ...(Number.isFinite(fsNum) && fsNum > 0 ? { fontSize: fsNum } : {}),
    });
  }

  return {
    symbolUuid,
    bodyBBox: bodyBBox ?? fallbackBox,
    fullBBox: fullBBox ?? fallbackBox,
    pins,
    twoPinOrientation: finalizeTwoPinOrientation(pins),
    ...(textAnchors.length > 0 ? { textAnchors } : {}),
  };
}

/**
 * Fetch exact symbol geometry (bodyBBox, fullBBox, pins in schematic local coordinates).
 * Prefers native EasyEDA Pro `lib_Symbol.getGeometry`; falls back to `.esym` JSONL source parsing
 * via `lib_Symbol.getDocumentSource` (which also covers extension libraries `libraryType=3` where
 * `lib_Symbol.getGeometry` returns `undefined`!).
 */
export async function getSymbolGeometry(
  bridge: EdaBridge,
  symbolUuid: string,
  libraryUuid?: string,
  subPartName?: string,
  fallbackLibraryUuids?: ReadonlyArray<string | undefined>,
): Promise<SymbolGeometry | undefined> {
  if (!symbolUuid) return undefined;
  const candidateLibs: Array<string | undefined> = [];
  const seenLibs = new Set<string>();
  const addLib = (lib?: string) => {
    const clean = typeof lib === 'string' && lib.trim() ? lib.trim() : undefined;
    const key = clean ?? '__default__';
    if (seenLibs.has(key)) return;
    seenLibs.add(key);
    candidateLibs.push(clean);
  };
  addLib(libraryUuid);
  for (const fb of fallbackLibraryUuids ?? []) addLib(fb);
  addLib(undefined); // allow default system library lookup as final fallback

  const cacheKey = `${candidateLibs[0] ?? ''}:${symbolUuid}:${subPartName ?? ''}`;
  const cached = symbolGeomCache.get(cacheKey);
  if (cached) return cached;

  let geom: SymbolGeometry | undefined;

  // 1. Try native lib_Symbol.getGeometry across candidate libraryUuids (fast path for system/project/personal libs)
  let matchedLibForGeom: string | undefined;
  for (const lib of candidateLibs) {
    if (!lib) continue;
    try {
      const args = subPartName ? [symbolUuid, lib, subPartName] : [symbolUuid, lib];
      const native = (await bridge.callEda('lib_Symbol.getGeometry', args, 5000)) as
        | Record<string, unknown>
        | undefined;
      if (native && typeof native === 'object') {
        geom = parseNativeSymbolGeometry(symbolUuid, native);
        if (geom) {
          matchedLibForGeom = lib;
          break;
        }
      }
    } catch {
      // Fallback to next candidate or esym parsing below
    }
  }

  // 1b. If native getGeometry succeeded WITHOUT `textAnchors`, enrich exact EasyEDA Pro text anchors
  //     (position & alignment of Designator / Name) from `.esym` source once (cached per symbol!)
  //     so sandbox text placement & obstacle avoidance match the real EasyEDA Pro canvas 1:1.
  if (geom && (!geom.textAnchors || geom.textAnchors.length === 0)) {
    const enrichLibs = matchedLibForGeom
      ? [matchedLibForGeom, ...candidateLibs.filter((l) => l !== matchedLibForGeom)]
      : candidateLibs;
    for (const lib of enrichLibs) {
      try {
        const source = await bridge.callEda(
          'lib_Symbol.getDocumentSource',
          lib ? [symbolUuid, lib] : [symbolUuid],
          4000,
        );
        if (typeof source === 'string' && source) {
          const parsedEsym = parseEsymGeometry(symbolUuid, source, subPartName);
          if (parsedEsym?.textAnchors && parsedEsym.textAnchors.length > 0) {
            geom = { ...geom, textAnchors: parsedEsym.textAnchors };
            break;
          }
        }
      } catch {
        // Optional enrichment
      }
    }
  }

  // 2. Fallback: parse raw .esym JSONL (Format A array lines + Format B head||body|) via lib_Symbol.getDocumentSource.
  // Crucial for extension libraries where lib_Symbol.getGeometry officially returns undefined!
  if (!geom) {
    for (const lib of candidateLibs) {
      try {
        const source = await bridge.callEda(
          'lib_Symbol.getDocumentSource',
          lib ? [symbolUuid, lib] : [symbolUuid],
          8000,
        );
        if (typeof source === 'string' && source) {
          geom = parseEsymGeometry(symbolUuid, source, subPartName);
          if (geom) break;
        }
      } catch {
        // try next libraryUuid
      }
    }
  }

  if (geom) {
    if (symbolGeomCache.size >= SYMBOL_GEOM_CACHE_MAX) {
      const oldest = symbolGeomCache.keys().next().value;
      if (oldest) symbolGeomCache.delete(oldest);
    }
    symbolGeomCache.set(cacheKey, geom);
  }

  return geom;
}

const symbolSubPartsCache = new Map<string, string[]>();

/**
 * Extract sub-part names (e.g. `["OPA1662AIDR.1", "OPA1662AIDR.2"]`) from raw `.esym` JSONL source.
 */
export function extractEsymSubPartNames(source: string): string[] {
  if (!source || typeof source !== 'string') return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of source.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Format A: EasyEDA JSON array lines `["PART", "OPA1662AIDR.1", {...}]`
    if (trimmed.startsWith('[')) {
      try {
        const arr = JSON.parse(trimmed) as unknown[];
        if (arr[0] === 'PART' && typeof arr[1] === 'string' && arr[1].trim()) {
          const n = arr[1].trim();
          if (!seen.has(n)) {
            seen.add(n);
            names.push(n);
          }
        }
      } catch {
        // ignore
      }
      continue;
    }
    // Format B: `head||body|` JSONL with `{"type":"PART"}`
    const sep = trimmed.indexOf('||');
    if (sep <= 0) continue;
    try {
      const head = JSON.parse(trimmed.slice(0, sep)) as { type?: string; id?: string };
      if (head.type !== 'PART') continue;
      const bodyEnd = trimmed.endsWith('|') ? trimmed.length - 1 : trimmed.length;
      const body = JSON.parse(trimmed.slice(sep + 2, bodyEnd)) as Record<string, unknown>;
      const cand = String(body.name ?? body.subPartName ?? body.id ?? head.id ?? '').trim();
      if (cand && !seen.has(cand)) {
        seen.add(cand);
        names.push(cand);
      }
    } catch {
      // ignore
    }
  }
  return names;
}

/**
 * Discover available sub-part names for a library symbol (cached). Returns >1 entries for multi-part ICs.
 */
export async function discoverSymbolSubParts(
  bridge: EdaBridge,
  symbolUuid: string,
  libraryUuid?: string,
  fallbackLibraryUuids?: ReadonlyArray<string | undefined>,
): Promise<string[]> {
  if (!symbolUuid) return [];
  const libs = Array.from(
    new Set([libraryUuid, ...(fallbackLibraryUuids ?? []), undefined].map((l) => (l?.trim() ? l.trim() : undefined))),
  );
  const key = `${libs[0] ?? ''}:${symbolUuid}`;
  const cached = symbolSubPartsCache.get(key);
  if (cached) return cached;
  let names: string[] = [];
  for (const lib of libs) {
    try {
      const source = await bridge.callEda(
        'lib_Symbol.getDocumentSource',
        lib ? [symbolUuid, lib] : [symbolUuid],
        5000,
      );
      if (typeof source === 'string' && source) {
        names = extractEsymSubPartNames(source);
        if (names.length > 0) break;
      }
    } catch {
      // Non-fatal
    }
  }
  if (symbolSubPartsCache.size >= SYMBOL_GEOM_CACHE_MAX) {
    const oldest = symbolSubPartsCache.keys().next().value;
    if (oldest) symbolSubPartsCache.delete(oldest);
  }
  symbolSubPartsCache.set(key, names);
  return names;
}

/**
 * Resolve shorthand `sub_part` inputs (`"1"`, `"2"`, `"A"`, `"B"`, `".2"`) to the exact EasyEDA
 * sub-part name (e.g. `"OPA1662AIDR.2"`) using discovered symbol sub-parts or device name.
 */
export function resolveSubPartShorthand(
  requested: string | undefined,
  availableSubParts: readonly string[],
  deviceName?: string,
): string | undefined {
  const raw = requested?.trim();
  if (!raw) return undefined;
  const exact = availableSubParts.find((s) => s.toLowerCase() === raw.toLowerCase());
  if (exact) return exact;

  // Map numeric ("1", "2", ".2") or letter ("A", "B", ".B") shorthand to 1-based index
  let idx = -1;
  const cleaned = raw.replace(/^\./, '').toUpperCase();
  if (/^\d+$/.test(cleaned)) {
    idx = Number(cleaned) - 1;
  } else if (/^[A-Z]$/.test(cleaned)) {
    idx = cleaned.charCodeAt(0) - 65;
  }
  if (idx >= 0) {
    if (idx < availableSubParts.length) return availableSubParts[idx];
    const suffixHit = availableSubParts.find((s) => s.endsWith(`.${idx + 1}`));
    if (suffixHit) return suffixHit;
    if (deviceName && deviceName.trim()) {
      return `${deviceName.trim()}.${idx + 1}`;
    }
  }
  return raw;
}

export function formatCompactPinLabels(geom: SymbolGeometry): string[] {
  return geom.pins
    .slice(0, 128)
    .map((p) => {
      if (!p.pinNumber && !p.pinName) return '';
      return p.pinNumber && p.pinName && p.pinName !== p.pinNumber
        ? `${p.pinNumber}:${p.pinName}`
        : p.pinNumber || p.pinName;
    })
    .filter(Boolean);
}

export function formatCompactSymbolSummary(geom: SymbolGeometry): CompactSymbolGeometrySummary {
  const bw = roundHalf(geom.bodyBBox.maxX - geom.bodyBBox.minX);
  const bh = roundHalf(geom.bodyBBox.maxY - geom.bodyBBox.minY);
  const fw = roundHalf(geom.fullBBox.maxX - geom.fullBBox.minX);
  const fh = roundHalf(geom.fullBBox.maxY - geom.fullBBox.minY);

  const pinsBySide: Partial<Record<PinSide, string[]>> = {};
  for (const p of geom.pins.slice(0, 128)) {
    const label =
      p.pinNumber && p.pinName && p.pinName !== p.pinNumber
        ? `${p.pinNumber}:${p.pinName}@(${p.x},${p.y})`
        : `${p.pinNumber || p.pinName}@(${p.x},${p.y})`;
    if (!pinsBySide[p.side]) pinsBySide[p.side] = [];
    pinsBySide[p.side]!.push(label);
  }

  let rotateHint: string | undefined;
  if (geom.pins.length === 2 && geom.twoPinOrientation === 'horizontal') {
    const p1 = geom.pins[0];
    const p2 = geom.pins[1];
    if (p1.x < p2.x) {
      rotateHint = `0°水平(${p1.pinNumber}左/${p2.pinNumber}右); 270°竖直(${p1.pinNumber}上/${p2.pinNumber}下); 90°竖直(${p2.pinNumber}上/${p1.pinNumber}下)`;
    } else {
      rotateHint = `0°水平(${p2.pinNumber}左/${p1.pinNumber}右); 90°竖直(${p1.pinNumber}上/${p2.pinNumber}下); 270°竖直(${p2.pinNumber}上/${p1.pinNumber}下)`;
    }
  }

  return {
    body_size: `${bw}x${bh}`,
    full_size: `${fw}x${fh}`,
    body_bbox: [geom.bodyBBox.minX, geom.bodyBBox.minY, geom.bodyBBox.maxX, geom.bodyBBox.maxY],
    full_bbox: [geom.fullBBox.minX, geom.fullBBox.minY, geom.fullBBox.maxX, geom.fullBBox.maxY],
    ...(geom.twoPinOrientation ? { default_orientation: geom.twoPinOrientation } : {}),
    ...(rotateHint ? { rotate_hint: rotateHint } : {}),
    pins_by_side: pinsBySide,
  };
}

// ============================================================================
// Standard EasyEDA Pro Schematic Sheet Sizes & Safe Drawable Area
// ============================================================================

export interface SheetPreset {
  width: number;
  height: number;
  margin: number;
  titleBlockWidth: number;
  titleBlockHeight: number;
}

// Dimensions in EasyEDA Pro schematic units (10 mil = 0.254 mm)
// A4 = 1170x825 per @jlceda/pro-api-types ("图页尺寸是硬约束（如 A4 = 1170×825，单位 10mil）");
// A3 = 1655x1170 measured live via lib_Symbol.getGeometry on a real A3 page.
// EasyEDA Pro A-series sheet title block TABLE is fixed at 700x180 regardless of sheet size.
// These presets are only a fallback + label matcher: real frame geometry / Width×Height attrs win whenever available.
export const SHEET_PRESETS: Record<string, SheetPreset> = {
  A4: { width: 1170, height: 825, margin: 25, titleBlockWidth: 700, titleBlockHeight: 180 },
  A3: { width: 1655, height: 1170, margin: 25, titleBlockWidth: 700, titleBlockHeight: 180 },
  A2: { width: 2335, height: 1650, margin: 25, titleBlockWidth: 700, titleBlockHeight: 180 },
  A1: { width: 3305, height: 2335, margin: 25, titleBlockWidth: 700, titleBlockHeight: 180 },
  A0: { width: 4675, height: 3305, margin: 25, titleBlockWidth: 700, titleBlockHeight: 180 },
  LETTER: { width: 1100, height: 850, margin: 25, titleBlockWidth: 520, titleBlockHeight: 155 },
};

export function isExplicitlyDisabledFlag(v: unknown): boolean {
  if (v === false || v === 0) return true;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    return s === '0' || s === 'false' || s === 'no' || s === 'off';
  }
  return false;
}

function extractTitleBlockDimensions(
  sheetComp: Record<string, unknown> | undefined,
  pageInfo: Record<string, unknown> | null | undefined,
): { width: number; height: number } | undefined {
  const tb =
    pageInfo?.titleBlockData && typeof pageInfo.titleBlockData === 'object'
      ? (pageInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;
  const sheetOther =
    sheetComp?.otherProperty && typeof sheetComp.otherProperty === 'object'
      ? (sheetComp.otherProperty as Record<string, unknown>)
      : undefined;

  const parseDim = (v: unknown): number => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v.trim());
      if (Number.isFinite(n)) return n;
    }
    return NaN;
  };

  const wCandidates = [tb?.Width?.value, sheetOther?.Width];
  const hCandidates = [tb?.Height?.value, sheetOther?.Height];
  const width = wCandidates.map(parseDim).find((n) => Number.isFinite(n) && n >= SHEET_MIN_DIMENSION);
  const height = hCandidates.map(parseDim).find((n) => Number.isFinite(n) && n >= SHEET_MIN_DIMENSION);
  if (width !== undefined && height !== undefined) {
    return { width: roundHalf(width), height: roundHalf(height) };
  }
  return undefined;
}

function detectPageSizeKey(
  sheetComp: Record<string, unknown> | undefined,
  pageInfo: Record<string, unknown> | null | undefined,
): string | undefined {
  const sheetOther =
    sheetComp?.otherProperty && typeof sheetComp.otherProperty === 'object'
      ? (sheetComp.otherProperty as Record<string, unknown>)
      : undefined;
  const sheetSub =
    sheetComp?.component && typeof sheetComp.component === 'object'
      ? (sheetComp.component as Record<string, unknown>)
      : undefined;
  const tb =
    pageInfo?.titleBlockData && typeof pageInfo.titleBlockData === 'object'
      ? (pageInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;

  // Prefer border `Size` over title-block text `Page Size` (in EasyEDA Pro, `Page Size` often stays stale "A4").
  const candidates = [
    tb?.['Size']?.value,
    sheetOther?.['Size'],
    sheetOther?.['Page Size'],
    tb?.['Page Size']?.value,
    sheetSub?.name,
    tb?.Symbol?.value,
    tb?.Device?.value,
  ]
    .map((v) => (typeof v === 'string' ? v.trim().toUpperCase() : ''))
    .filter(Boolean);

  for (const c of candidates) {
    if (SHEET_PRESETS[c]) return c;
    const m = /(A[0-4]|LETTER)/i.exec(c);
    if (m && SHEET_PRESETS[m[1].toUpperCase()]) {
      return m[1].toUpperCase();
    }
  }
  return undefined;
}

/**
 * Real drawn sheet frame size, measured from the page's sheet symbol geometry.
 */
export interface SheetFrameMeasurement {
  width: number;
  height: number;
  source: 'sheet_symbol_geometry';
}

/** A sheet frame is never smaller than this (A4 = 1170x825); guards against bogus symbol bboxes. */
const SHEET_MIN_DIMENSION = 300;

function isUsableLibraryUuid(v: unknown): v is string {
  return typeof v === 'string' && v.trim() !== '' && v.trim() !== 'undefined';
}

/**
 * Match measured frame dimensions to the closest known sheet preset (either orientation).
 * Returns undefined for custom sizes.
 */
export function matchSheetPresetKey(width: number, height: number): string | undefined {
  let best: string | undefined;
  let bestErr = Infinity;
  for (const [key, p] of Object.entries(SHEET_PRESETS)) {
    for (const [w, h] of [
      [p.width, p.height],
      [p.height, p.width],
    ] as const) {
      const err = Math.abs(width - w) / w + Math.abs(height - h) / h;
      if (err < bestErr) {
        bestErr = err;
        best = key;
      }
    }
  }
  // ~3% per side tolerance absorbs EDA rounding (e.g. A3 measured 1655x1170)
  return bestErr <= 0.06 ? best : undefined;
}

/**
 * Measure the real drawn sheet frame of the current page via `lib_Symbol.getGeometry` on its sheet symbol.
 *
 * Why: the title block / `otherProperty['Page Size']` text is user-editable metadata and can disagree with
 * the drawn frame. Verified live: a page whose frame measured 1655x1170 (A3) still reported "A4" in both
 * `otherProperty['Page Size']` and `titleBlockData['Page Size']`, which made every boundary check wrong.
 */
export async function fetchSheetFrameMeasurement(
  bridge: EdaBridge,
  rawComps: Array<Record<string, unknown>>,
): Promise<SheetFrameMeasurement | undefined> {
  const sheetComp = rawComps.find((c) => String(c.componentType ?? '').trim() === 'sheet');
  if (!sheetComp) return undefined;

  const symbol =
    sheetComp.symbol && typeof sheetComp.symbol === 'object'
      ? (sheetComp.symbol as Record<string, unknown>)
      : undefined;
  const component =
    sheetComp.component && typeof sheetComp.component === 'object'
      ? (sheetComp.component as Record<string, unknown>)
      : undefined;

  const symbolUuid = [symbol?.uuid, component?.uuid]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .find((v) => v !== '');
  if (!symbolUuid) return undefined;

  // 'project' = current project's library, which is where the page's sheet symbol lives.
  const libraryUuids = Array.from(
    new Set(
      ['project', symbol?.libraryUuid, component?.libraryUuid]
        .map((v) => (isUsableLibraryUuid(v) ? v.trim() : ''))
        .filter((v) => v !== ''),
    ),
  );

  const dimsFromBox = (box: unknown): { w: number; h: number } | undefined => {
    if (!box || typeof box !== 'object') return undefined;
    const b = box as Record<string, unknown>;
    const minX = Number(b.minX);
    const minY = Number(b.minY);
    const maxX = Number(b.maxX);
    const maxY = Number(b.maxY);
    if (![minX, minY, maxX, maxY].every(Number.isFinite)) return undefined;
    const w = Math.abs(maxX - minX);
    const h = Math.abs(maxY - minY);
    if (w < SHEET_MIN_DIMENSION || h < SHEET_MIN_DIMENSION) return undefined;
    return { w, h };
  };

  for (const libraryUuid of libraryUuids) {
    try {
      const geom = (await bridge.callEda('lib_Symbol.getGeometry', [symbolUuid, libraryUuid], 5000)) as
        | Record<string, unknown>
        | undefined;
      if (!geom || typeof geom !== 'object') continue;
      // bodyBBox covers the drawn graphics only (no pin overhang) -> the frame itself
      const dims = dimsFromBox(geom.bodyBBox) ?? dimsFromBox(geom.fullBBox);
      if (!dims) continue;
      const rot = normalizeRotation90(Number(sheetComp.rotation ?? 0));
      const swapped = rot === 90 || rot === 270;
      return {
        width: roundHalf(swapped ? dims.h : dims.w),
        height: roundHalf(swapped ? dims.w : dims.h),
        source: 'sheet_symbol_geometry',
      };
    } catch {
      // try the next library candidate
    }
  }
  return undefined;
}

export function computeSheetSafeArea(
  rawComps: Array<Record<string, unknown>>,
  pageInfo?: Record<string, unknown> | null,
  occupiedBBox?: BBox,
  frame?: SheetFrameMeasurement | null,
): SheetSafeArea {
  const sheetComp = rawComps.find((c) => String(c.componentType ?? '').trim() === 'sheet');
  const tb =
    pageInfo?.titleBlockData && typeof pageInfo.titleBlockData === 'object'
      ? (pageInfo.titleBlockData as Record<string, { value?: unknown }>)
      : undefined;
  const sheetOther =
    sheetComp?.otherProperty && typeof sheetComp.otherProperty === 'object'
      ? (sheetComp.otherProperty as Record<string, unknown>)
      : undefined;

  const showTitleBlock =
    pageInfo?.showTitleBlock !== false &&
    !isExplicitlyDisabledFlag(tb?.['Title Block']?.value) &&
    !isExplicitlyDisabledFlag(sheetOther?.['Title Block']);
  const showBorder =
    !isExplicitlyDisabledFlag(tb?.Border?.value) && !isExplicitlyDisabledFlag(sheetOther?.Border);

  const tbDims = extractTitleBlockDimensions(sheetComp, pageInfo);
  if (!sheetComp && !showTitleBlock && !tbDims) {
    return {
      has_sheet: false,
      show_title_block: false,
      show_border: showBorder,
      ...(occupiedBBox ? { occupied_bbox: occupiedBBox } : {}),
    };
  }

  const sx = typeof sheetComp?.x === 'number' && Number.isFinite(sheetComp.x) ? sheetComp.x : 0;
  const sy = typeof sheetComp?.y === 'number' && Number.isFinite(sheetComp.y) ? sheetComp.y : 0;

  const textKey = detectPageSizeKey(sheetComp, pageInfo);
  const measured =
    frame &&
    Number.isFinite(frame.width) &&
    Number.isFinite(frame.height) &&
    frame.width > 0 &&
    frame.height > 0
      ? frame
      : undefined;
  const effectiveDims = measured ?? tbDims;
  const measuredKey = effectiveDims
    ? matchSheetPresetKey(effectiveDims.width, effectiveDims.height)
    : undefined;

  // Priority: real symbol geometry -> page Width/Height attributes -> Size/Page Size text -> A4 fallback.
  const presetKey = (effectiveDims ? measuredKey : textKey) ?? 'A4';
  const preset = SHEET_PRESETS[presetKey] ?? SHEET_PRESETS.A4;
  const sheetWidth = effectiveDims ? effectiveDims.width : preset.width;
  const sheetHeight = effectiveDims ? effectiveDims.height : preset.height;

  const sheetBBox: BBox = {
    minX: roundHalf(sx),
    minY: roundHalf(sy),
    maxX: roundHalf(sx + sheetWidth),
    maxY: roundHalf(sy + sheetHeight),
  };

  const drawableBBox: BBox = {
    minX: roundHalf(sx + preset.margin),
    minY: roundHalf(sy + preset.margin),
    maxX: roundHalf(sx + sheetWidth - preset.margin),
    maxY: roundHalf(sy + sheetHeight - preset.margin),
  };

  const titleBlockBBox: BBox | undefined = showTitleBlock
    ? {
        minX: roundHalf(drawableBBox.maxX - preset.titleBlockWidth),
        minY: roundHalf(drawableBBox.minY),
        maxX: roundHalf(drawableBBox.maxX),
        maxY: roundHalf(drawableBBox.minY + preset.titleBlockHeight),
      }
    : undefined;

  const recommendedMainArea: BBox = {
    minX: roundHalf(drawableBBox.minX + 15),
    minY: roundHalf(titleBlockBBox ? titleBlockBBox.maxY + 25 : drawableBBox.minY + 15),
    maxX: roundHalf(drawableBBox.maxX - 15),
    maxY: roundHalf(drawableBBox.maxY - 15),
  };

  const pageSizeLabel = effectiveDims
    ? (measuredKey ?? `自定义(${roundHalf(sheetWidth)}x${roundHalf(sheetHeight)})`)
    : (textKey ?? 'A4');
  const pageSizeSource: SheetSafeArea['page_size_source'] = measured
    ? 'sheet_symbol_geometry'
    : tbDims
      ? 'title_block_dimensions'
      : textKey
        ? 'title_block_text'
        : 'default';
  const textMismatch = Boolean(effectiveDims && textKey && textKey !== measuredKey);

  return {
    has_sheet: true,
    page_size: pageSizeLabel,
    page_size_source: pageSizeSource,
    show_title_block: showTitleBlock,
    show_border: showBorder,
    ...(effectiveDims
      ? { sheet_size: { width: roundHalf(sheetWidth), height: roundHalf(sheetHeight) } }
      : {}),
    ...(textMismatch
      ? {
          page_size_text: textKey,
          note: `标题栏/图纸属性里的图页尺寸文本为 ${textKey}，但实际图框为 ${roundHalf(sheetWidth)}×${roundHalf(sheetHeight)}（${measuredKey ?? '自定义幅面'}），已按实际图框计算安全区；可调用 eda_sch_edit(action="update_page") 同步图页属性。`,
        }
      : {}),
    coord_system: showTitleBlock
      ? '+X 向右, +Y 向上（y=0 在页面底部/标题栏，y 越大越靠上方）'
      : '+X 向右, +Y 向上（明细表已关闭，底部全宽均可绘图，y 越大越靠上方）',
    estimated: !effectiveDims,
    sheet_bbox: sheetBBox,
    drawable_bbox: drawableBBox,
    ...(titleBlockBBox ? { title_block_bbox: titleBlockBBox } : {}),
    recommended_main_area: recommendedMainArea,
    ...(occupiedBBox ? { occupied_bbox: occupiedBBox } : {}),
  };
}

/**
 * Live variant: measures the real sheet frame first, then computes the safe area.
 * Never throws - falls back to metadata-text detection when measurement is unavailable.
 */
export async function computeSheetSafeAreaLive(
  bridge: EdaBridge,
  rawComps: Array<Record<string, unknown>>,
  pageInfo?: Record<string, unknown> | null,
  occupiedBBox?: BBox,
): Promise<SheetSafeArea> {
  let frame: SheetFrameMeasurement | undefined;
  try {
    frame = await fetchSheetFrameMeasurement(bridge, rawComps);
  } catch {
    // fall back to metadata text below
  }
  return computeSheetSafeArea(rawComps, pageInfo, occupiedBBox, frame);
}

// ============================================================================
// Layout Collision & Boundary Diagnostics
// ============================================================================

export function analyzeLayoutCollisions(
  obstacles: PlacedObstacle[],
  safeArea: SheetSafeArea,
  notes: Array<{ x: number; y: number; text: string }> = [],
  focusRefs?: Set<string>,
): string[] {
  const warnings: string[] = [];
  const shouldReport = (refA: string, refB?: string) => {
    if (!focusRefs || focusRefs.size === 0) return true;
    return focusRefs.has(refA) || (refB ? focusRefs.has(refB) : false);
  };

  // 1. Pairwise component overlap / crowding check
  for (let i = 0; i < obstacles.length; i++) {
    const a = obstacles[i];
    for (let j = i + 1; j < obstacles.length; j++) {
      const b = obstacles[j];
      if (!shouldReport(a.ref, b.ref)) continue;

      if (bboxesOverlap(a.bodyBBox, b.bodyBBox, true)) {
        warnings.push(`器件本体重叠: ${a.ref} 与 ${b.ref} 发生几何重叠，请拉开距离`);
        continue;
      }

      if (bboxesOverlap(a.fullBBox, b.fullBBox, false)) {
        warnings.push(`引脚区域碰撞: ${a.ref} 与 ${b.ref} 引脚范围重叠或贴死，极易造成走线短路/叠字`);
        continue;
      }

      // Check IC-to-IC clearance (multi-pin parts >= 6 pins need generous routing corridor >= 120)
      const g = bboxGap(a.fullBBox, b.fullBBox);
      if (a.pinCount >= 6 && b.pinCount >= 6 && g.dist < 100) {
        warnings.push(
          `大器件间距偏小: ${a.ref} 与 ${b.ref} 外缘净空仅 ${Math.round(g.dist)}（原理图画布免费，建议拉开到 >= 120~180 以留足走线/旗标/端口空间）`,
        );
      } else if (g.dx < 15 && g.dy < 15 && g.dist < 15) {
        warnings.push(
          `器件偏挤: ${a.ref} 与 ${b.ref} 间距仅 ${Math.round(g.dist)}（建议拉开到 >= 20~40 防阻值字与旗标叠字）`,
        );
      } else if (a.pinCount === 2 && b.pinCount === 2 && g.dy === 0) {
        const aVert = a.fullBBox.maxY - a.fullBBox.minY > a.fullBBox.maxX - a.fullBBox.minX;
        const bVert = b.fullBBox.maxY - b.fullBBox.minY > b.fullBBox.maxX - b.fullBBox.minX;
        const centerDx = Math.abs(a.x - b.x);
        if (aVert && bVert && centerDx < 45) {
          warnings.push(
            `并排竖直阻容/二极管间距过窄: ${a.ref} 与 ${b.ref} 水平中心距仅 ${Math.round(centerDx)}（左侧器件的位号/参数标注会叠撞右侧器件，建议水平中心距 >= 50~60）`,
          );
        }
      }
    }
  }

  // 2. Sheet boundary & title block checks
  if (safeArea.has_sheet && safeArea.drawable_bbox) {
    const db = safeArea.drawable_bbox;
    const tb = safeArea.title_block_bbox;
    for (const o of obstacles) {
      if (!shouldReport(o.ref)) continue;
      if (tb && bboxesOverlap(o.fullBBox, tb, true)) {
        warnings.push(
          `侵入标题栏: ${o.ref} (y=${o.fullBBox.minY}..${o.fullBBox.maxY}, x=${o.fullBBox.minX}..${o.fullBBox.maxX}) 侵入右下角图框标题栏 (x>=${tb.minX}, y<=${tb.maxY})`,
        );
      } else if (
        o.fullBBox.minX < db.minX ||
        o.fullBBox.minY < db.minY
      ) {
        warnings.push(
          `超出图框左/下边界: ${o.ref} 超出 ${safeArea.page_size ?? 'A4'} 可绘区 (${db.minX}..${db.maxX}, ${db.minY}..${db.maxY})`,
        );
      } else if (
        o.fullBBox.maxX > db.maxX ||
        o.fullBBox.maxY > db.maxY
      ) {
        warnings.push(
          `暂落于图框外草稿区: ${o.ref} 当前位于 ${safeArea.page_size ?? 'A4'} 右/上边界外（施工期无墙草稿桌允许继续舒展画图，全部连线完工后调用 eda_sch_tidy(operations=["reflow_modules"]) 自动扩图幅并整块平移排齐）`,
        );
      }
    }
  }

  // 3. Note text overlap check (rough glyph width ~6 units per char, height ~15)
  for (const n of notes) {
    const approxW = Math.max(30, Math.min(400, n.text.length * 6));
    const noteBox: BBox = {
      minX: n.x,
      minY: n.y - 12,
      maxX: n.x + approxW,
      maxY: n.y + 6,
    };
    const hit = obstacles.find((o) => bboxesOverlap(noteBox, o.bodyBBox, true));
    if (hit) {
      warnings.push(`注释文字压住器件: "${n.text.slice(0, 22)}" 与 ${hit.ref} 重叠，请挪至空白处`);
    }
  }

  return warnings.slice(0, 12);
}

/**
 * Hard pre-placement collision check (dry-run before mutating the EasyEDA canvas).
 * Blocks only genuine hard collisions (body overlap, interior pin-zone intersection,
 * glued <10 gap next to >=6-pin ICs or nose-to-nose passives, severe >=6-pin IC crowding <45,
 * and title-block / true sheet-border invasions). Moderate tightness is left to soft layout_warnings
 * so script agents don't burn retries on harmless 10~20 unit spacing (e.g. voltage dividers or gate resistors).
 */
export function checkHardPlacementCollisions(
  existingObstacles: PlacedObstacle[],
  proposedObstacles: PlacedObstacle[],
  safeArea: SheetSafeArea,
): string[] {
  const blockers: string[] = [];

  const checkPair = (a: PlacedObstacle, b: PlacedObstacle) => {
    if (bboxesOverlap(a.bodyBBox, b.bodyBBox, true)) {
      blockers.push(
        `本体重叠: ${a.ref} [${a.bodyBBox.minX}..${a.bodyBBox.maxX}, ${a.bodyBBox.minY}..${a.bodyBBox.maxY}] 与 ${b.ref} [${b.bodyBBox.minX}..${b.bodyBBox.maxX}, ${b.bodyBBox.minY}..${b.bodyBBox.maxY}] 重叠！请拉大间距或换用 align`,
      );
      return;
    }
    if (bboxesOverlap(a.fullBBox, b.fullBBox, true)) {
      blockers.push(
        `引脚区重叠: ${a.ref} 与 ${b.ref} 引脚外框交叉重叠，请适当拉开间距`,
      );
      return;
    }
    const g = bboxGap(a.fullBBox, b.fullBBox);
    if (a.pinCount >= 6 && b.pinCount >= 6 && g.dist < 45) {
      blockers.push(
        `大器件贴脸: ${a.ref} 与 ${b.ref} 外缘净空仅 ${Math.round(g.dist)}（两颗多引脚 IC 间距过近，请至少拉开到 >= 50~100）`,
      );
      return;
    }
    // Only hard-block when glued (< 10 units) right onto a real >=6-pin IC (do NOT block 3-pin MOSFET/BJT/pots or >=10 unit decoupling caps!)
    if ((a.pinCount >= 6 || b.pinCount >= 6) && g.dist < 10) {
      blockers.push(
        `器件贴靠IC过近: ${a.ref} 与 ${b.ref} 外缘净空仅 ${Math.round(g.dist)}（几乎零间隙，请至少拉开到 >= 15~30）`,
      );
      return;
    }
    // Block 2-pin passives only when practically glued (< 10 units, no room for even a 1-grid wire)
    if (a.pinCount === 2 && b.pinCount === 2) {
      const aVert = a.fullBBox.maxY - a.fullBBox.minY > a.fullBBox.maxX - a.fullBBox.minX;
      const bVert = b.fullBBox.maxY - b.fullBBox.minY > b.fullBBox.maxX - b.fullBBox.minX;
      if (aVert && bVert && g.dx === 0 && g.dy < 10) {
        blockers.push(
          `纵向阻容顶头过挤: ${a.ref} 与 ${b.ref} 上下引脚净空仅 ${Math.round(g.dy)}（不足 1 格无法出线，请上下至少拉开 >= 15~20）`,
        );
        return;
      }
      if (!aVert && !bVert && g.dy === 0 && g.dx < 10) {
        blockers.push(
          `横向阻容顶头过挤: ${a.ref} 与 ${b.ref} 左右引脚净空仅 ${Math.round(g.dx)}（不足 1 格无法出线，请左右至少拉开 >= 15~20）`,
        );
        return;
      }
    }
  };

  // Proposed vs existing
  for (const prop of proposedObstacles) {
    for (const ex of existingObstacles) {
      checkPair(prop, ex);
    }
  }
  // Proposed vs proposed
  for (let i = 0; i < proposedObstacles.length; i++) {
    for (let j = i + 1; j < proposedObstacles.length; j++) {
      checkPair(proposedObstacles[i], proposedObstacles[j]);
    }
  }

  // Title block invasion & sheet edge margin checks (allow up to 5-unit margin inside drawable_bbox)
  const tb = safeArea.title_block_bbox;
  const db = safeArea.drawable_bbox;
  if (safeArea.has_sheet) {
    for (const prop of proposedObstacles) {
      if (tb && bboxesOverlap(prop.fullBBox, tb, true)) {
        blockers.push(
          `侵入标题栏: ${prop.ref} (x=${prop.fullBBox.minX}..${prop.fullBBox.maxX}, y=${prop.fullBBox.minY}..${prop.fullBBox.maxY}) 落入右下角标题栏区 (x>=${tb.minX}, y<=${tb.maxY})，请摆在 y>=${tb.maxY + 40} 或 x<=${tb.minX - 40}`,
        );
      } else if (
        db &&
        (prop.fullBBox.minX < db.minX + 5 ||
          prop.fullBBox.minY < db.minY + 5)
      ) {
        // Only hard-block the left/bottom sheet origin edge (prevents negative/off-origin coords).
        // Right (+X) and top (+Y) borders remain wall-free during active construction so agents never
        // cram components into a corner; post-build `eda_sch_tidy(operations=["reflow_modules"])`
        // auto-enlarges the sheet and centers all rigid blocks cleanly!
        blockers.push(
          `贴边越界: ${prop.ref} 引脚外框 [${prop.fullBBox.minX}..${prop.fullBBox.maxX}, ${prop.fullBBox.minY}..${prop.fullBBox.maxY}] 越过 ${safeArea.page_size ?? 'A4'} 左/下安全边界 (minX>=${db.minX + 5}, minY>=${db.minY + 5})`,
        );
      }
    }
  }

  return blockers.slice(0, 10);
}

export interface CanvasOccupancySummary {
  occupied_bbox: [number, number, number, number];
  next_right_origin?: [number, number];
  next_left_origin?: [number, number];
  next_above_origin?: [number, number];
  next_below_origin?: [number, number];
  suggest_new_page?: boolean;
  suggest_enlarge_sheet?: string;
  tip: string;
}

/**
 * Compute current occupied canvas bounding box and generous whitespace starting points for the NEXT micro-block / module.
 */
export function computeCanvasOccupancy(
  obstacles: PlacedObstacle[],
  safeArea: SheetSafeArea,
): CanvasOccupancySummary | undefined {
  const union = mergeBBoxes(obstacles.map((o) => o.fullBBox));
  if (!union) return undefined;

  const db = safeArea.drawable_bbox;
  const tb = safeArea.title_block_bbox;

  const rightX = Math.round((union.maxX + 260) / 10) * 10;
  const midY = Math.round(((union.minY + union.maxY) / 2) / 10) * 10;
  let nextRight: [number, number] | undefined;
  if (!db || rightX <= db.maxX - 180) {
    const safeY = tb && rightX >= tb.minX - 60 && midY <= tb.maxY + 140 ? Math.max(midY, tb.maxY + 180) : midY;
    if (!db || safeY <= db.maxY - 100) {
      nextRight = [rightX, safeY];
    }
  }

  const leftX = Math.round((union.minX - 260) / 10) * 10;
  let nextLeft: [number, number] | undefined;
  if (db && leftX >= db.minX + 140) {
    const safeY = tb && leftX >= tb.minX - 60 && midY <= tb.maxY + 140 ? Math.max(midY, tb.maxY + 180) : midY;
    if (safeY <= db.maxY - 100 && safeY >= db.minY + 100) {
      nextLeft = [leftX, safeY];
    }
  }

  const colX = Math.round((Math.max(db ? db.minX + 140 : 140, union.minX + 80)) / 10) * 10;
  const aboveY = Math.round((union.maxY + 240) / 10) * 10;
  let nextAbove: [number, number] | undefined;
  if (!db || aboveY <= db.maxY - 120) {
    nextAbove = [colX, aboveY];
  }

  const belowY = Math.round((union.minY - 240) / 10) * 10;
  let nextBelow: [number, number] | undefined;
  if ((!db || belowY >= db.minY + 120) && !(tb && colX >= tb.minX - 60 && belowY <= tb.maxY + 100)) {
    nextBelow = [colX, belowY];
  }

  const sheetW = db ? db.maxX - db.minX : 1605;
  const sheetH = db ? db.maxY - db.minY : 1120;
  const occupiedRatio =
    ((union.maxX - union.minX) * (union.maxY - union.minY)) / Math.max(1, sheetW * sheetH);
  const suggestNewPage = (!nextRight && !nextLeft && !nextAbove && !nextBelow) || occupiedRatio > 0.55;

  const curPageSize = (safeArea.page_size ?? '').toUpperCase();
  const nextLargerSize =
    curPageSize === 'A4' || curPageSize === 'LETTER'
      ? 'A3'
      : curPageSize === 'A3'
        ? 'A2'
        : curPageSize === 'A2'
          ? 'A1'
          : undefined;

  const spots: string[] = [];
  if (nextRight) spots.push(`右侧 (${nextRight[0]}, ${nextRight[1]})`);
  if (nextLeft) spots.push(`左侧 (${nextLeft[0]}, ${nextLeft[1]})`);
  if (nextAbove) spots.push(`上方 (${nextAbove[0]}, ${nextAbove[1]})`);
  if (nextBelow) spots.push(`下方 (${nextBelow[0]}, ${nextBelow[1]})`);

  let tip: string;
  if (spots.length > 0 && !suggestNewPage) {
    tip = `当前占用 [${union.minX}..${union.maxX}, ${union.minY}..${union.maxY}]，下一块可优先从 ${spots.join(' 或 ')} 起步（跨模块留白 >= 220；施工期为无墙无限草稿桌，不必为了塞进当前图框挤压器件，全部连线完工后可调用 eda_sch_tidy(operations=["reflow_modules"]) 自动扩图幅并整块平移排齐）。`;
  } else if (nextLargerSize) {
    const tbHint = safeArea.show_title_block !== false ? ', show_title_block: false' : '';
    tip = `施工期为无墙无限草稿桌：当前 ${safeArea.page_size ?? 'A4'} 图幅内空位较满，请继续向右侧 (${rightX}, ${midY}) 或宽敞空地舒展画图（严禁挤压器件！）；全部连线完工后直接调用 eda_sch_tidy(operations=["reflow_modules"]) 自动扩至 ${nextLargerSize} 并整块居中排齐（也可随时调 eda_sch_edit(action="update_page", page_properties={ page_size: "${nextLargerSize}"${tbHint} })）。`;
  } else {
    tip = `施工期为无墙无限草稿桌：可继续向右侧 (${rightX}, ${midY}) 舒展画图，全部连线完工后由 eda_sch_tidy(operations=["reflow_modules"]) 整块居中排齐，绝不要硬塞挤成一团！`;
  }

  return {
    occupied_bbox: [union.minX, union.minY, union.maxX, union.maxY],
    ...(nextRight ? { next_right_origin: nextRight } : {}),
    ...(nextLeft ? { next_left_origin: nextLeft } : {}),
    ...(nextAbove ? { next_above_origin: nextAbove } : {}),
    ...(nextBelow ? { next_below_origin: nextBelow } : {}),
    ...(suggestNewPage ? { suggest_new_page: true } : {}),
    ...(suggestNewPage && nextLargerSize ? { suggest_enlarge_sheet: nextLargerSize } : {}),
    tip,
  };
}

// ============================================================================
// Obstacle-Aware Orthogonal Wire Router
// ============================================================================

export interface Point2D {
  x: number;
  y: number;
}

export interface RouteEndpoint {
  x: number;
  y: number;
  rotation: number;
  hasPinDirection: boolean;
}

export function segmentIntersectsRect(a: Point2D, b: Point2D, r: BBox): boolean {
  // Orthogonal or general AABB intersection
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);

  if (maxX <= r.minX || minX >= r.maxX || maxY <= r.minY || minY >= r.maxY) {
    return false;
  }

  // For axis-aligned segments, AABB strict overlap already guarantees intersection
  if (Math.abs(a.x - b.x) < 1e-6 || Math.abs(a.y - b.y) < 1e-6) {
    return true;
  }
  return true;
}

export function pointOnSegment(p: Point2D, a: Point2D, b: Point2D, eps = 0.5): boolean {
  const minX = Math.min(a.x, b.x) - eps;
  const maxX = Math.max(a.x, b.x) + eps;
  const minY = Math.min(a.y, b.y) - eps;
  const maxY = Math.max(a.y, b.y) + eps;
  if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) return false;
  if (Math.abs(a.x - b.x) < eps) return Math.abs(p.x - a.x) <= eps;
  if (Math.abs(a.y - b.y) < eps) return Math.abs(p.y - a.y) <= eps;
  const cross = Math.abs((p.y - a.y) * (b.x - a.x) - (p.x - a.x) * (b.y - a.y));
  return cross <= eps * Math.hypot(b.x - a.x, b.y - a.y);
}

function simplifyPolyline(pts: Point2D[]): Point2D[] {
  const dedup: Point2D[] = [];
  for (const p of pts) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 0.01) {
      dedup.push({ x: roundHalf(p.x), y: roundHalf(p.y) });
    }
  }
  if (dedup.length <= 2) return dedup;

  const out: Point2D[] = [dedup[0]];
  for (let i = 1; i < dedup.length - 1; i++) {
    const a = out[out.length - 1];
    const b = dedup[i];
    const c = dedup[i + 1];
    const colH = Math.abs(a.y - b.y) < 0.01 && Math.abs(b.y - c.y) < 0.01;
    const colV = Math.abs(a.x - b.x) < 0.01 && Math.abs(b.x - c.x) < 0.01;
    // Also fold exact backtracks if not needed
    if ((colH && (b.x - a.x) * (c.x - b.x) >= 0) || (colV && (b.y - a.y) * (c.y - b.y) >= 0)) {
      continue;
    }
    out.push(b);
  }
  out.push(dedup[dedup.length - 1]);
  return out;
}

function polylineToWireSegments(pts: Point2D[]): number[] | number[][] {
  const clean = simplifyPolyline(pts);
  if (clean.length <= 2) {
    const a = clean[0] ?? { x: 0, y: 0 };
    const b = clean[clean.length - 1] ?? a;
    return [a.x, a.y, b.x, b.y];
  }
  const segs: number[][] = [];
  for (let i = 0; i < clean.length - 1; i++) {
    segs.push([clean[i].x, clean[i].y, clean[i + 1].x, clean[i + 1].y]);
  }
  return segs;
}

export function segmentsCollinearOverlap(a1: Point2D, a2: Point2D, b1: Point2D, b2: Point2D, eps = 0.5): boolean {
  const aVert = Math.abs(a1.x - a2.x) <= eps;
  const bVert = Math.abs(b1.x - b2.x) <= eps;
  if (aVert && bVert && Math.abs(a1.x - b1.x) <= eps) {
    const aMin = Math.min(a1.y, a2.y);
    const aMax = Math.max(a1.y, a2.y);
    const bMin = Math.min(b1.y, b2.y);
    const bMax = Math.max(b1.y, b2.y);
    return Math.min(aMax, bMax) - Math.max(aMin, bMin) > eps;
  }
  const aHoriz = Math.abs(a1.y - a2.y) <= eps;
  const bHoriz = Math.abs(b1.y - b2.y) <= eps;
  if (aHoriz && bHoriz && Math.abs(a1.y - b1.y) <= eps) {
    const aMin = Math.min(a1.x, a2.x);
    const aMax = Math.max(a1.x, a2.x);
    const bMin = Math.min(b1.x, b2.x);
    const bMax = Math.max(b1.x, b2.x);
    return Math.min(aMax, bMax) - Math.max(aMin, bMin) > eps;
  }
  return false;
}

/**
 * Detect whether two orthogonal wire segments would create an unintended electrical short in EasyEDA Pro:
 * - Collinear overlap (parallel wires touching/overlapping along the same line)
 * - Endpoint / T-junction touch (an endpoint or bend vertex of either segment lands on the other segment)
 * A clean interior X-crossing (neither endpoint lies on the other segment) returns false.
 */
export function segmentsFormUnintendedJunction(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
  eps = 0.5,
): boolean {
  if (segmentsCollinearOverlap(a1, a2, b1, b2, eps)) return true;
  if (pointOnSegment(a1, b1, b2, eps) || pointOnSegment(a2, b1, b2, eps)) return true;
  if (pointOnSegment(b1, a1, a2, eps) || pointOnSegment(b2, a1, a2, eps)) return true;
  return false;
}

/**
 * Detect a strict interior perpendicular X-crossing (electrically isolated in EasyEDA Pro,
 * penalized lightly for visual cleanliness).
 */
export function segmentsCrossInterior(
  a1: Point2D,
  a2: Point2D,
  b1: Point2D,
  b2: Point2D,
  eps = 0.5,
): boolean {
  const aVert = Math.abs(a1.x - a2.x) <= eps;
  const aHoriz = Math.abs(a1.y - a2.y) <= eps;
  const bVert = Math.abs(b1.x - b2.x) <= eps;
  const bHoriz = Math.abs(b1.y - b2.y) <= eps;
  if (aVert && bHoriz) {
    const ix = a1.x;
    const iy = b1.y;
    return (
      ix > Math.min(b1.x, b2.x) + eps &&
      ix < Math.max(b1.x, b2.x) - eps &&
      iy > Math.min(a1.y, a2.y) + eps &&
      iy < Math.max(a1.y, a2.y) - eps
    );
  }
  if (aHoriz && bVert) {
    const ix = b1.x;
    const iy = a1.y;
    return (
      ix > Math.min(a1.x, a2.x) + eps &&
      ix < Math.max(a1.x, a2.x) - eps &&
      iy > Math.min(b1.y, b2.y) + eps &&
      iy < Math.max(b1.y, b2.y) - eps
    );
  }
  return false;
}

function scorePolyline(
  pts: Point2D[],
  p1: RouteEndpoint,
  p2: RouteEndpoint,
  bodyObstacles: BBox[],
  forbiddenPins: Point2D[],
  avoidWireSegments: Array<[Point2D, Point2D]>,
  preferHorizontalForLabelWidth = 0,
): number {
  const clean = simplifyPolyline(pts);
  if (clean.length < 2) return 1e9;

  let cost = 0;

  // Check initial departure direction from p1 and final arrival into p2:
  // Wires MUST leave/enter along the pin's outward direction first (>= 10 units when turning)
  // rather than bending 90 degrees directly at the pin tip or plunging backwards into the body!
  const hasBend = clean.length > 2;
  if (p1.hasPinDirection) {
    const v1 = dirVectorFromRotation(p1.rotation);
    const step1 = { x: clean[1].x - clean[0].x, y: clean[1].y - clean[0].y };
    const dot1 = step1.x * v1.dx + step1.y * v1.dy;
    if (dot1 < -0.01) {
      cost += 6000; // immediately plunges backwards into component body!
    } else if (dot1 <= 0.01) {
      cost += 2500; // 90-degree bend right at the pin tip — forbid!
    } else if (hasBend && dot1 < 9.5) {
      cost += 800; // too short a lead-out stub before turning
    }
  }
  if (p2.hasPinDirection) {
    const v2 = dirVectorFromRotation(p2.rotation);
    const last = clean[clean.length - 1];
    const prev = clean[clean.length - 2];
    // Direction from p2 going outward along the wire back to prev should align with v2
    const step2 = { x: prev.x - last.x, y: prev.y - last.y };
    const dot2 = step2.x * v2.dx + step2.y * v2.dy;
    if (dot2 < -0.01) {
      cost += 6000;
    } else if (dot2 <= 0.01) {
      cost += 2500; // 90-degree bend right at the pin tip — forbid!
    } else if (hasBend && dot2 < 9.5) {
      cost += 800;
    }
  }

  let totalLen = 0;
  let maxHorizLen = 0;
  for (let i = 0; i < clean.length - 1; i++) {
    const a = clean[i];
    const b = clean[i + 1];
    const dx = Math.abs(b.x - a.x);
    const dy = Math.abs(b.y - a.y);
    totalLen += dx + dy;
    if (dy <= 0.5 && dx > maxHorizLen) {
      maxHorizLen = dx;
    }

    // Forbid 180-degree immediate reversal / dead hair-spike!
    if (i > 0) {
      const prevA = clean[i - 1];
      const vPrevX = a.x - prevA.x;
      const vPrevY = a.y - prevA.y;
      const vCurX = b.x - a.x;
      const vCurY = b.y - a.y;
      if (vPrevX * vCurX + vPrevY * vCurY < -0.01) {
        cost += 120000;
      }
    }
    // Forbid self-overlap with earlier segments in the same polyline
    for (let j = 0; j < i - 1; j++) {
      if (segmentsCollinearOverlap(a, b, clean[j], clean[j + 1], 0.5)) {
        cost += 120000;
      }
    }

    // Penalize passing through component bodies
    for (const obs of bodyObstacles) {
      if (segmentIntersectsRect(a, b, obs)) {
        cost += 12000;
      }
    }

    // Heavily penalize touching ANY unrelated component pin (prevents accidental shorts!)
    for (const fp of forbiddenPins) {
      if (pointOnSegment(fp, a, b, 0.5)) {
        cost += 100000;
      }
    }

    // Heavily penalize collinear overlap AND unintended T-junction / endpoint touches with unrelated wires
    for (const [wa, wb] of avoidWireSegments) {
      if (segmentsFormUnintendedJunction(a, b, wa, wb)) {
        cost += 80000;
      } else if (segmentsCrossInterior(a, b, wa, wb)) {
        cost += 250;
      }
    }
  }

  const bends = Math.max(0, clean.length - 2);
  cost += bends * 45 + totalLen;
  if (preferHorizontalForLabelWidth > 0 && maxHorizLen < preferHorizontalForLabelWidth) {
    cost += (preferHorizontalForLabelWidth - maxHorizLen) * 2.5;
  }
  return cost;
}

// ============================================================================
// 0.1-inch (10-unit) Integer 2D Grid Directional A* Router
// ============================================================================

const DIR_DX = [1, 0, -1, 0] as const; // 0:RIGHT, 1:UP, 2:LEFT, 3:DOWN
const DIR_DY = [0, 1, 0, -1] as const;
const DIR_OPP = [2, 3, 0, 1] as const;

const CELL_BLOCKED = 1;
const CELL_AVOID_H = 2;
const CELL_AVOID_V = 4;
const CELL_AVOID_VERTEX = 8;
const CELL_NEAR_WIRE = 16;
const CELL_TEXT_SOFT = 32;
const CELL_TRUNK_GOAL = 64;
const CELL_PIN_EXIT_H = 128;
const CELL_PIN_EXIT_V = 256;

function dirIndexFromVector(dx: number, dy: number): number {
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 0 : 2;
  }
  return dy >= 0 ? 1 : 3;
}

function isOnGrid(val: number, grid = SCHEMATIC_GRID): boolean {
  return Math.abs(val - Math.round(val / grid) * grid) < 0.05;
}

interface GridPinAdapter {
  gx: number;
  gy: number;
  /** Direction entering the grid (from p outward) for start, or direction arriving from grid into p for goal */
  dir: number; // -1 if unconstrained (bare coordinate point)
  /** World-space stub points from pin p to grid cell (gx*10, gy*10), inclusive of both */
  stubToGrid: Point2D[];
  extraCost: number;
}

function buildPinGridAdapters(
  ep: RouteEndpoint,
  other: Point2D,
  bodyObstacles: BBox[],
  forbiddenPins: Point2D[],
  avoidWireSegments: Array<[Point2D, Point2D]>,
  grid = SCHEMATIC_GRID,
): GridPinAdapter[] {
  const out: GridPinAdapter[] = [];
  const checkStubPenalty = (stub: Point2D[]): number => {
    let pen = 0;
    for (let i = 0; i < stub.length - 1; i++) {
      const a = stub[i];
      const b = stub[i + 1];
      if (Math.hypot(a.x - b.x, a.y - b.y) < 0.01) continue;
      for (const obs of bodyObstacles) {
        if (segmentIntersectsRect(a, b, obs)) pen += 12000;
      }
      for (const fp of forbiddenPins) {
        if (pointOnSegment(fp, a, b, 0.5)) pen += 100000;
      }
      for (const [wa, wb] of avoidWireSegments) {
        if (segmentsFormUnintendedJunction(a, b, wa, wb)) pen += 80000;
      }
    }
    return pen;
  };

  if (!ep.hasPinDirection) {
    // Bare coordinate point: attach to nearest 10-grid cell(s)
    const gxs = isOnGrid(ep.x, grid)
      ? [Math.round(ep.x / grid)]
      : [Math.floor(ep.x / grid), Math.ceil(ep.x / grid)];
    const gys = isOnGrid(ep.y, grid)
      ? [Math.round(ep.y / grid)]
      : [Math.floor(ep.y / grid), Math.ceil(ep.y / grid)];
    for (const gx of gxs) {
      for (const gy of gys) {
        const gp = { x: gx * grid, y: gy * grid };
        const stub =
          Math.abs(gp.x - ep.x) < 0.01 || Math.abs(gp.y - ep.y) < 0.01
            ? [ep, gp]
            : [ep, { x: gp.x, y: ep.y }, gp];
        out.push({
          gx,
          gy,
          dir: -1,
          stubToGrid: simplifyPolyline(stub),
          extraCost: checkStubPenalty(stub) + Math.abs(gp.x - ep.x) + Math.abs(gp.y - ep.y),
        });
      }
    }
    return out;
  }

  const v = dirVectorFromRotation(ep.rotation);
  const vDir = dirIndexFromVector(v.dx, v.dy);
  // Step outward by at least 1 grid (10 units); also add a 2-grid lead option if 1-grid cell is blocked
  const leads = [grid - 0.01, grid * 2 - 0.01];
  const seen = new Set<string>();

  for (let li = 0; li < leads.length; li++) {
    const minLead = leads[li];
    if (Math.abs(v.dx) > 0.5) {
      const gx = v.dx > 0 ? Math.ceil((ep.x + minLead) / grid) : Math.floor((ep.x - minLead) / grid);
      const tx = gx * grid;
      const gys = isOnGrid(ep.y, grid)
        ? [Math.round(ep.y / grid)]
        : [Math.floor(ep.y / grid), Math.ceil(ep.y / grid)];
      // Sort off-grid perpendicular choices so the side toward `other` is tried first
      gys.sort((a, b) => Math.abs(a * grid - other.y) - Math.abs(b * grid - other.y));
      for (const gy of gys) {
        const key = `${gx},${gy}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const gp = { x: tx, y: gy * grid };
        // Always leave straight outward along v to (tx, ep.y) FIRST, then step onto grid Y if ep.y was off-grid
        const stub = simplifyPolyline(
          Math.abs(gp.y - ep.y) < 0.01 ? [ep, gp] : [ep, { x: tx, y: ep.y }, gp],
        );
        const offAxisPen = Math.abs(gp.y - ep.y) < 0.01 ? 0 : 12;
        out.push({
          gx,
          gy,
          dir: vDir,
          stubToGrid: stub,
          extraCost: checkStubPenalty(stub) + Math.abs(tx - ep.x) + offAxisPen + li * 8,
        });
      }
    } else {
      const gy = v.dy > 0 ? Math.ceil((ep.y + minLead) / grid) : Math.floor((ep.y - minLead) / grid);
      const ty = gy * grid;
      const gxs = isOnGrid(ep.x, grid)
        ? [Math.round(ep.x / grid)]
        : [Math.floor(ep.x / grid), Math.ceil(ep.x / grid)];
      gxs.sort((a, b) => Math.abs(a * grid - other.x) - Math.abs(b * grid - other.x));
      for (const gx of gxs) {
        const key = `${gx},${gy}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const gp = { x: gx * grid, y: ty };
        const stub = simplifyPolyline(
          Math.abs(gp.x - ep.x) < 0.01 ? [ep, gp] : [ep, { x: ep.x, y: ty }, gp],
        );
        const offAxisPen = Math.abs(gp.x - ep.x) < 0.01 ? 0 : 12;
        out.push({
          gx,
          gy,
          dir: vDir,
          stubToGrid: stub,
          extraCost: checkStubPenalty(stub) + Math.abs(ty - ep.y) + offAxisPen + li * 8,
        });
      }
    }
  }
  return out;
}

class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size(): number {
    return this.keys.length;
  }
  push(key: number, val: number): void {
    const keys = this.keys;
    const vals = this.vals;
    let i = keys.length;
    keys.push(key);
    vals.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (vals[p] <= vals[i]) break;
      const tk = keys[p]; keys[p] = keys[i]; keys[i] = tk;
      const tv = vals[p]; vals[p] = vals[i]; vals[i] = tv;
      i = p;
    }
  }
  pop(): number {
    const keys = this.keys;
    const vals = this.vals;
    const top = keys[0];
    const lastK = keys.pop()!;
    const lastV = vals.pop()!;
    if (keys.length > 0) {
      keys[0] = lastK;
      vals[0] = lastV;
      let i = 0;
      const n = keys.length;
      while (true) {
        let best = i;
        const l = (i << 1) + 1;
        const r = l + 1;
        if (l < n && vals[l] < vals[best]) best = l;
        if (r < n && vals[r] < vals[best]) best = r;
        if (best === i) break;
        const tk = keys[i]; keys[i] = keys[best]; keys[best] = tk;
        const tv = vals[i]; vals[i] = vals[best]; vals[best] = tv;
        i = best;
      }
    }
    return top;
  }
}

function runGridAStar(
  p1: RouteEndpoint,
  p2: RouteEndpoint,
  options: {
    bodyObstacles: BBox[];
    forbiddenPins: Point2D[];
    forbiddenPinExits?: Array<{ x: number; y: number; axis: 'H' | 'V' }>;
    avoidWireSegments: Array<[Point2D, Point2D]>;
    targetTrunkSegments: Array<[Point2D, Point2D]>;
    softPenaltyBoxes: BBox[];
    preferHorizontalForLabelWidth: number;
    strictObstacles: boolean;
  },
): Point2D[] | null {
  const GRID = SCHEMATIC_GRID;
  const snap10 = (n: number) => Math.round(n / GRID) * GRID;
  const {
    bodyObstacles,
    forbiddenPins,
    forbiddenPinExits = [],
    avoidWireSegments,
    targetTrunkSegments,
    softPenaltyBoxes,
    preferHorizontalForLabelWidth,
    strictObstacles,
  } = options;

  const starts = buildPinGridAdapters(p1, p2, bodyObstacles, forbiddenPins, avoidWireSegments, GRID);
  const goals = buildPinGridAdapters(p2, p1, bodyObstacles, forbiddenPins, avoidWireSegments, GRID);
  if (starts.length === 0 || goals.length === 0) return null;

  // Determine routing window covering endpoints, adapters, relevant trunks, and intervening obstacles
  let minWx = Math.min(p1.x, p2.x);
  let maxWx = Math.max(p1.x, p2.x);
  let minWy = Math.min(p1.y, p2.y);
  let maxWy = Math.max(p1.y, p2.y);
  for (const s of starts) {
    minWx = Math.min(minWx, s.gx * GRID);
    maxWx = Math.max(maxWx, s.gx * GRID);
    minWy = Math.min(minWy, s.gy * GRID);
    maxWy = Math.max(maxWy, s.gy * GRID);
  }
  for (const g of goals) {
    minWx = Math.min(minWx, g.gx * GRID);
    maxWx = Math.max(maxWx, g.gx * GRID);
    minWy = Math.min(minWy, g.gy * GRID);
    maxWy = Math.max(maxWy, g.gy * GRID);
  }

  // Include nearby target trunk segments in window
  const trunkLimitSpan = Math.hypot(p2.x - p1.x, p2.y - p1.y) + 250;
  const relevantTrunks: Array<[Point2D, Point2D]> = [];
  for (const [ta, tb] of targetTrunkSegments) {
    const segDist = Math.min(
      Math.hypot(ta.x - p1.x, ta.y - p1.y),
      Math.hypot(tb.x - p1.x, tb.y - p1.y),
      Math.hypot((ta.x + tb.x) / 2 - p1.x, (ta.y + tb.y) / 2 - p1.y),
    );
    if (segDist <= trunkLimitSpan) {
      relevantTrunks.push([ta, tb]);
      minWx = Math.min(minWx, ta.x, tb.x);
      maxWx = Math.max(maxWx, ta.x, tb.x);
      minWy = Math.min(minWy, ta.y, tb.y);
      maxWy = Math.max(maxWy, ta.y, tb.y);
    }
  }

  // Expand window around relevant blocking obstacles (keeps outer corridor around multi-row blocks)
  const spanBox: BBox = {
    minX: minWx - 100,
    minY: minWy - 100,
    maxX: maxWx + 100,
    maxY: maxWy + 100,
  };
  const relBodyObstacles: BBox[] = [];
  for (const obs of bodyObstacles) {
    if (bboxesOverlap(obs, spanBox, false)) {
      relBodyObstacles.push(obs);
      minWx = Math.min(minWx, obs.minX - 40);
      maxWx = Math.max(maxWx, obs.maxX + 40);
      minWy = Math.min(minWy, obs.minY - 40);
      maxWy = Math.max(maxWy, obs.maxY + 40);
    }
  }

  const boundBox: BBox = {
    minX: snap10(minWx) - 120,
    minY: snap10(minWy) - 120,
    maxX: snap10(maxWx) + 120,
    maxY: snap10(maxWy) + 120,
  };
  // Include any additional obstacles/wires/pins/softBoxes inside the expanded outer corridor
  for (const obs of bodyObstacles) {
    if (!relBodyObstacles.includes(obs) && bboxesOverlap(obs, boundBox, false)) {
      relBodyObstacles.push(obs);
    }
  }
  const relForbiddenPins = forbiddenPins.filter(
    (fp) => fp.x >= boundBox.minX - 10 && fp.x <= boundBox.maxX + 10 && fp.y >= boundBox.minY - 10 && fp.y <= boundBox.maxY + 10,
  );
  const relAvoidWires = avoidWireSegments.filter(([wa, wb]) => {
    const wBox: BBox = {
      minX: Math.min(wa.x, wb.x) - 15,
      minY: Math.min(wa.y, wb.y) - 15,
      maxX: Math.max(wa.x, wb.x) + 15,
      maxY: Math.max(wa.y, wb.y) + 15,
    };
    return bboxesOverlap(wBox, boundBox, false);
  });
  const relSoftBoxes = softPenaltyBoxes.filter((sb) => bboxesOverlap(sb, boundBox, false));

  // Build Coordinate-Compressed Hanan + Open-Alley Grid (all coordinates on 10-unit integer grid).
  // Replaces dense 10-mil cell-by-cell stepping so A4/A2/A1 cross-sheet routes solve in ~1-3ms
  // without ever exhausting search budget, and naturally snap into clean inter-row/inter-column alleys!
  const essentialX = new Set<number>();
  const essentialY = new Set<number>();
  const xSet = new Set<number>();
  const ySet = new Set<number>();
  const addX = (v: number, essential = false) => {
    const s = snap10(v);
    if (s < boundBox.minX || s > boundBox.maxX) return;
    xSet.add(s);
    if (essential) essentialX.add(s);
  };
  const addY = (v: number, essential = false) => {
    const s = snap10(v);
    if (s < boundBox.minY || s > boundBox.maxY) return;
    ySet.add(s);
    if (essential) essentialY.add(s);
  };

  // 1. Start & goal adapters + local 10-mil freedom around endpoints
  for (const s of starts) {
    addX(s.gx * GRID, true);
    addY(s.gy * GRID, true);
  }
  for (const g of goals) {
    addX(g.gx * GRID, true);
    addY(g.gy * GRID, true);
  }
  for (const ep of [p1, p2]) {
    for (const d of [-20, -10, 0, 10, 20]) {
      addX(ep.x + d, Math.abs(d) <= 10);
      addY(ep.y + d, Math.abs(d) <= 10);
    }
  }

  // 2. Target trunk tracks & orthogonal tap projections
  for (const [ta, tb] of relevantTrunks) {
    addX(ta.x, true);
    addX(tb.x, true);
    addY(ta.y, true);
    addY(tb.y, true);
    addX((ta.x + tb.x) / 2);
    addY((ta.y + tb.y) / 2);
    if (Math.abs(ta.y - tb.y) <= 0.5) {
      addY(ta.y - GRID);
      addY(ta.y + GRID);
    }
    if (Math.abs(ta.x - tb.x) <= 0.5) {
      addX(ta.x - GRID);
      addX(ta.x + GRID);
    }
  }

  // 3. Obstacle escape rails (skip outer ±20 rails for thin 1-unit pin-leg shanks)
  for (const obs of relBodyObstacles) {
    const loX = Math.floor(obs.minX / GRID) * GRID;
    const hiX = Math.ceil(obs.maxX / GRID) * GRID;
    const loY = Math.floor(obs.minY / GRID) * GRID;
    const hiY = Math.ceil(obs.maxY / GRID) * GRID;
    const isThinLeg = obs.maxX - obs.minX <= 2 || obs.maxY - obs.minY <= 2;
    addX(loX - GRID);
    addX(hiX + GRID);
    addY(loY - GRID);
    addY(hiY + GRID);
    if (!isThinLeg) {
      addX(loX - 2 * GRID);
      addX(hiX + 2 * GRID);
      addY(loY - 2 * GRID);
      addY(hiY + 2 * GRID);
    }
  }

  // 4. Local pin escape tracks near endpoints (preserves dense 10-mil IC pin fans like USB-C)
  for (const fp of relForbiddenPins) {
    const nearEnd =
      Math.hypot(fp.x - p1.x, fp.y - p1.y) <= 120 || Math.hypot(fp.x - p2.x, fp.y - p2.y) <= 120;
    if (nearEnd) {
      addX(fp.x - GRID);
      addX(fp.x);
      addX(fp.x + GRID);
      addY(fp.y - GRID);
      addY(fp.y);
      addY(fp.y + GRID);
    }
  }

  // 5. Foreign wire bypass tracks
  for (const [wa, wb] of relAvoidWires) {
    const isH = Math.abs(wa.y - wb.y) <= 0.5;
    const isV = Math.abs(wa.x - wb.x) <= 0.5;
    if (isH) {
      addY(wa.y - GRID);
      addY(wa.y + GRID);
      addX(Math.min(wa.x, wb.x) - GRID);
      addX(Math.max(wa.x, wb.x) + GRID);
    } else if (isV) {
      addX(wa.x - GRID);
      addX(wa.x + GRID);
      addY(Math.min(wa.y, wb.y) - GRID);
      addY(Math.max(wa.y, wb.y) + GRID);
    }
  }

  // 6. Outer sheet/module perimeter escape corridors (enables clean right/left/top/bottom wrap)
  addX(minWx - 20, true);
  addX(minWx - 60, true);
  addX(maxWx + 20, true);
  addX(maxWx + 60, true);
  addY(minWy - 20, true);
  addY(minWy - 60, true);
  addY(maxWy + 20, true);
  addY(maxWy + 60, true);

  // 7. Open-alley centerlines across every wide gap (>= 40 units) so long cross-row/cross-column
  //    wires naturally cruise right down the center of empty alleys between module rows/columns!
  const insertAlleyMidpoints = (coords: Set<number>, essentials: Set<number>) => {
    const sorted = Array.from(coords).sort((a, b) => a - b);
    for (let i = 0; i + 1 < sorted.length; i++) {
      const gap = sorted[i + 1] - sorted[i];
      if (gap >= 40) {
        const mid = snap10((sorted[i] + sorted[i + 1]) / 2);
        coords.add(mid);
        if (gap >= 80) essentials.add(mid);
      }
    }
  };
  insertAlleyMidpoints(xSet, essentialX);
  insertAlleyMidpoints(ySet, essentialY);

  const compactAxis = (coords: Set<number>, essentials: Set<number>, maxCount: number): number[] => {
    const sorted = Array.from(coords).sort((a, b) => a - b);
    if (sorted.length <= maxCount) return sorted;
    // Retain all essential tracks plus evenly spaced intermediate tracks
    const keep = new Set<number>(essentials);
    const nonEss = sorted.filter((v) => !keep.has(v));
    const budget = Math.max(0, maxCount - keep.size);
    if (budget > 0 && nonEss.length > 0) {
      const stride = nonEss.length / budget;
      for (let i = 0; i < budget; i++) {
        keep.add(nonEss[Math.min(nonEss.length - 1, Math.floor(i * stride))]);
      }
    }
    return Array.from(keep).sort((a, b) => a - b);
  };

  const MAX_AXIS = 150;
  const xs = compactAxis(xSet, essentialX, MAX_AXIS);
  const ys = compactAxis(ySet, essentialY, MAX_AXIS);
  const W = xs.length;
  const H = ys.length;
  if (W <= 0 || H <= 0) return null;

  const xIdxMap = new Map<number, number>();
  const yIdxMap = new Map<number, number>();
  for (let i = 0; i < W; i++) xIdxMap.set(xs[i], i);
  for (let j = 0; j < H; j++) yIdxMap.set(ys[j], j);

  const cellIdx = (ix: number, iy: number) => iy * W + ix;
  const flags = new Uint16Array(W * H);

  // Classify vertices: body interiors, forbidden pins, pin exit gates, and foreign wire overlays
  for (const obs of relBodyObstacles) {
    for (let iy = 0; iy < H; iy++) {
      const wy = ys[iy];
      if (wy <= obs.minY || wy >= obs.maxY) continue;
      for (let ix = 0; ix < W; ix++) {
        const wx = xs[ix];
        if (wx <= obs.minX || wx >= obs.maxX) continue;
        flags[cellIdx(ix, iy)] |= CELL_BLOCKED;
      }
    }
  }
  for (const fp of relForbiddenPins) {
    for (let iy = 0; iy < H; iy++) {
      const dy = ys[iy] - fp.y;
      if (Math.abs(dy) > 5.5) continue;
      for (let ix = 0; ix < W; ix++) {
        const dx = xs[ix] - fp.x;
        if (dx * dx + dy * dy <= 5.5 * 5.5) {
          flags[cellIdx(ix, iy)] |= CELL_BLOCKED;
        }
      }
    }
  }
  // Prevent intermediate traversal from looping back over p1 or p2's own pin tip
  for (const ep of [p1, p2]) {
    if (ep.hasPinDirection && isOnGrid(ep.x, GRID) && isOnGrid(ep.y, GRID)) {
      const ix = xIdxMap.get(snap10(ep.x));
      const iy = yIdxMap.get(snap10(ep.y));
      if (ix !== undefined && iy !== undefined) flags[cellIdx(ix, iy)] |= CELL_BLOCKED;
    }
  }

  // Unrelated pin 1-grid exit gates
  if (forbiddenPinExits.length > 0) {
    const ownGateKeys = new Set<string>();
    for (const s of starts) ownGateKeys.add(`${s.gx * GRID},${s.gy * GRID}`);
    for (const g of goals) ownGateKeys.add(`${g.gx * GRID},${g.gy * GRID}`);
    for (const ex of forbiddenPinExits) {
      const sx = snap10(ex.x);
      const sy = snap10(ex.y);
      if (Math.abs(ex.x - sx) > 2.5 || Math.abs(ex.y - sy) > 2.5) continue;
      if (ownGateKeys.has(`${sx},${sy}`)) continue;
      const ix = xIdxMap.get(sx);
      const iy = yIdxMap.get(sy);
      if (ix !== undefined && iy !== undefined) {
        flags[cellIdx(ix, iy)] |= ex.axis === 'H' ? CELL_PIN_EXIT_H : CELL_PIN_EXIT_V;
      }
    }
  }

  // Mark vertices sitting on foreign wires (prevents 90° turns/T-junctions onto foreign wires)
  interface ClassifiedAvoidWire {
    a: Point2D;
    b: Point2D;
    isH: boolean;
    isV: boolean;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }
  const avoidInfos: ClassifiedAvoidWire[] = [];
  for (const [wa, wb] of relAvoidWires) {
    const isH = Math.abs(wa.y - wb.y) <= 0.5;
    const isV = Math.abs(wa.x - wb.x) <= 0.5;
    const minX = Math.min(wa.x, wb.x);
    const maxX = Math.max(wa.x, wb.x);
    const minY = Math.min(wa.y, wb.y);
    const maxY = Math.max(wa.y, wb.y);
    avoidInfos.push({ a: wa, b: wb, isH, isV, minX, maxX, minY, maxY });
    if (isH) {
      for (let iy = 0; iy < H; iy++) {
        if (Math.abs(ys[iy] - wa.y) > 2.5) continue;
        for (let ix = 0; ix < W; ix++) {
          const wx = xs[ix];
          if (wx < minX - 2.5 || wx > maxX + 2.5) continue;
          const idx = cellIdx(ix, iy);
          flags[idx] |= CELL_AVOID_H;
          if (Math.abs(wx - wa.x) <= 2.5 || Math.abs(wx - wb.x) <= 2.5) {
            flags[idx] |= CELL_AVOID_VERTEX;
          }
        }
      }
    } else if (isV) {
      for (let ix = 0; ix < W; ix++) {
        if (Math.abs(xs[ix] - wa.x) > 2.5) continue;
        for (let iy = 0; iy < H; iy++) {
          const wy = ys[iy];
          if (wy < minY - 2.5 || wy > maxY + 2.5) continue;
          const idx = cellIdx(ix, iy);
          flags[idx] |= CELL_AVOID_V;
          if (Math.abs(wy - wa.y) <= 2.5 || Math.abs(wy - wb.y) <= 2.5) {
            flags[idx] |= CELL_AVOID_VERTEX;
          }
        }
      }
    }
  }

  // Register same-net target trunk goal vertices (Multi-target T-junction tap)
  const trunkGoalPoints = new Map<number, { pt: Point2D; tapPenalty: number }>();
  const allKnownPins = [...relForbiddenPins, p1, p2];
  const registerTrunkCell = (ix: number, iy: number) => {
    const idx = cellIdx(ix, iy);
    if ((flags[idx] & (CELL_BLOCKED | CELL_AVOID_VERTEX | CELL_AVOID_H | CELL_AVOID_V)) !== 0) return;
    const wx = xs[ix];
    const wy = ys[iy];
    const nearPin = allKnownPins.some((pin) => Math.hypot(wx - pin.x, wy - pin.y) <= GRID + 0.5);
    const tapPenalty = nearPin ? 25 : -15;
    const prev = trunkGoalPoints.get(idx);
    if (!prev || tapPenalty < prev.tapPenalty) {
      flags[idx] |= CELL_TRUNK_GOAL;
      trunkGoalPoints.set(idx, { pt: { x: wx, y: wy }, tapPenalty });
    }
  };
  for (const [ta, tb] of relevantTrunks) {
    const isH = Math.abs(ta.y - tb.y) <= 0.5;
    const isV = Math.abs(ta.x - tb.x) <= 0.5;
    if (isH && isOnGrid(ta.y, GRID)) {
      const iy = yIdxMap.get(snap10(ta.y));
      if (iy !== undefined) {
        const loX = Math.min(ta.x, tb.x) - 0.5;
        const hiX = Math.max(ta.x, tb.x) + 0.5;
        for (let ix = 0; ix < W; ix++) {
          if (xs[ix] >= loX && xs[ix] <= hiX) registerTrunkCell(ix, iy);
        }
      }
    } else if (isV && isOnGrid(ta.x, GRID)) {
      const ix = xIdxMap.get(snap10(ta.x));
      if (ix !== undefined) {
        const loY = Math.min(ta.y, tb.y) - 0.5;
        const hiY = Math.max(ta.y, tb.y) + 0.5;
        for (let iy = 0; iy < H; iy++) {
          if (ys[iy] >= loY && ys[iy] <= hiY) registerTrunkCell(ix, iy);
        }
      }
    }
  }

  // Map p2 pin-entry goal adapters onto compressed grid indices
  const pinGoalMap = new Map<number, GridPinAdapter[]>();
  let hMinX = Infinity;
  let hMaxX = -Infinity;
  let hMinY = Infinity;
  let hMaxY = -Infinity;
  for (const g of goals) {
    const wx = g.gx * GRID;
    const wy = g.gy * GRID;
    const ix = xIdxMap.get(wx);
    const iy = yIdxMap.get(wy);
    if (ix === undefined || iy === undefined) continue;
    const idx = cellIdx(ix, iy);
    const list = pinGoalMap.get(idx) ?? [];
    list.push(g);
    pinGoalMap.set(idx, list);
    hMinX = Math.min(hMinX, wx);
    hMaxX = Math.max(hMaxX, wx);
    hMinY = Math.min(hMinY, wy);
    hMaxY = Math.max(hMaxY, wy);
  }
  for (const idx of trunkGoalPoints.keys()) {
    const wx = xs[idx % W];
    const wy = ys[Math.floor(idx / W)];
    hMinX = Math.min(hMinX, wx);
    hMaxX = Math.max(hMaxX, wx);
    hMinY = Math.min(hMinY, wy);
    hMaxY = Math.max(hMaxY, wy);
  }
  if (!Number.isFinite(hMinX)) return null;

  const STEP_H_UNIT = preferHorizontalForLabelWidth > 0 ? 0.95 : 1.0;
  const STEP_V_UNIT = preferHorizontalForLabelWidth > 0 ? 1.05 : 1.0;
  const BEND_COST = 45;
  const CROSS_COST = 160;
  const NEAR_WIRE_COST = 6;
  const TEXT_SOFT_COST = 55;

  const heuristic = (wx: number, wy: number, dir: number): number => {
    const dx = wx < hMinX ? hMinX - wx : wx > hMaxX ? wx - hMaxX : 0;
    const dy = wy < hMinY ? hMinY - wy : wy > hMaxY ? wy - hMaxY : 0;
    let turns = 0;
    if (dx > 0 && dy > 0) turns = 1;
    else if (dx > 0 && ((dir === 0 && wx > hMaxX) || (dir === 2 && wx < hMinX))) turns = 2;
    else if (dy > 0 && ((dir === 1 && wy > hMaxY) || (dir === 3 && wy < hMinY))) turns = 2;
    else if ((dx > 0 && (dir === 1 || dir === 3)) || (dy > 0 && (dir === 0 || dir === 2))) turns = 1;
    return (dx + dy) * 0.98 + turns * BEND_COST * 0.85;
  };

  // Evaluate a compressed grid edge (ix,iy) -> (nix,niy) lazily and cache it (-1 uncomputed, -2 blocked)
  const edgeCache = new Float32Array(W * H * 4);
  edgeCache.fill(-1);
  const evalEdge = (ix: number, iy: number, nix: number, niy: number, nd: number): number => {
    const cacheKey = (cellIdx(ix, iy) << 2) | nd;
    const cached = edgeCache[cacheKey];
    if (cached !== -1) return cached;

    const aPt: Point2D = { x: xs[ix], y: ys[iy] };
    const bPt: Point2D = { x: xs[nix], y: ys[niy] };
    const isHoriz = nd === 0 || nd === 2;
    const segLen = Math.abs(bPt.x - aPt.x) + Math.abs(bPt.y - aPt.y);
    const nIdx = cellIdx(nix, niy);
    const nf = flags[nIdx];

    let cost = segLen * (isHoriz ? STEP_H_UNIT : STEP_V_UNIT);

    if ((nf & CELL_BLOCKED) !== 0) {
      if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
      cost += 12000;
    }
    if ((nf & CELL_AVOID_VERTEX) !== 0) {
      if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
      cost += 80000;
    }
    if ((isHoriz && (nf & CELL_AVOID_H) !== 0) || (!isHoriz && (nf & CELL_AVOID_V) !== 0)) {
      if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
      cost += 80000;
    }
    if ((isHoriz && (nf & CELL_PIN_EXIT_H) !== 0) || (!isHoriz && (nf & CELL_PIN_EXIT_V) !== 0)) {
      if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
      cost += 18000;
    } else if ((nf & (CELL_PIN_EXIT_H | CELL_PIN_EXIT_V)) !== 0) {
      cost += 180;
    }

    // Body & pin-leg obstacle intersection along the entire compressed segment
    for (const obs of relBodyObstacles) {
      if (segmentIntersectsRect(aPt, bPt, obs)) {
        if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
        cost += 12000;
      }
    }

    // Unrelated pin intersection along the compressed segment
    for (const fp of relForbiddenPins) {
      if (pointOnSegment(fp, aPt, bPt, 0.5)) {
        if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
        cost += 120000;
      }
    }

    // Foreign wire collinear/T-junction/crossing check along the compressed segment
    const eMinX = Math.min(aPt.x, bPt.x);
    const eMaxX = Math.max(aPt.x, bPt.x);
    const eMinY = Math.min(aPt.y, bPt.y);
    const eMaxY = Math.max(aPt.y, bPt.y);
    for (const w of avoidInfos) {
      if (w.maxX < eMinX - 11 || w.minX > eMaxX + 11 || w.maxY < eMinY - 11 || w.minY > eMaxY + 11) continue;
      if (isHoriz && w.isH) {
        if (Math.abs(aPt.y - w.a.y) <= 0.5 && eMaxX >= w.minX - 0.5 && eMinX <= w.maxX + 0.5) {
          if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
          cost += 80000;
        } else if (
          Math.abs(aPt.y - w.a.y) <= GRID + 0.5 &&
          Math.min(eMaxX, w.maxX) - Math.max(eMinX, w.minX) >= GRID - 0.5
        ) {
          cost += NEAR_WIRE_COST;
        }
      } else if (!isHoriz && w.isV) {
        if (Math.abs(aPt.x - w.a.x) <= 0.5 && eMaxY >= w.minY - 0.5 && eMinY <= w.maxY + 0.5) {
          if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
          cost += 80000;
        } else if (
          Math.abs(aPt.x - w.a.x) <= GRID + 0.5 &&
          Math.min(eMaxY, w.maxY) - Math.max(eMinY, w.minY) >= GRID - 0.5
        ) {
          cost += NEAR_WIRE_COST;
        }
      } else if (isHoriz && w.isV) {
        const wx = w.a.x;
        const ay = aPt.y;
        if (wx >= eMinX - 0.5 && wx <= eMaxX + 0.5 && ay >= w.minY - 0.5 && ay <= w.maxY + 0.5) {
          if (Math.abs(ay - w.minY) <= 0.5 || Math.abs(ay - w.maxY) <= 0.5) {
            if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
            cost += 80000;
          } else if (wx > eMinX + 0.5 && wx < eMaxX - 0.5) {
            cost += CROSS_COST;
          } else if (Math.abs(wx - bPt.x) <= 0.5) {
            cost += CROSS_COST;
          }
        }
      } else if (!isHoriz && w.isH) {
        const wy = w.a.y;
        const ax = aPt.x;
        if (wy >= eMinY - 0.5 && wy <= eMaxY + 0.5 && ax >= w.minX - 0.5 && ax <= w.maxX + 0.5) {
          if (Math.abs(ax - w.minX) <= 0.5 || Math.abs(ax - w.maxX) <= 0.5) {
            if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
            cost += 80000;
          } else if (wy > eMinY + 0.5 && wy < eMaxY - 0.5) {
            cost += CROSS_COST;
          } else if (Math.abs(wy - bPt.y) <= 0.5) {
            cost += CROSS_COST;
          }
        }
      } else {
        // Non-orthogonal foreign segment fallback
        if (segmentsFormUnintendedJunction(aPt, bPt, w.a, w.b, 0.5)) {
          if (strictObstacles) { edgeCache[cacheKey] = -2; return -2; }
          cost += 80000;
        } else if (segmentsCrossInterior(aPt, bPt, w.a, w.b, 0.5)) {
          cost += CROSS_COST;
        }
      }
    }

    // Soft silkscreen / ref-value text penalty boxes
    for (const sb of relSoftBoxes) {
      if (segmentIntersectsRect(aPt, bPt, sb)) cost += TEXT_SOFT_COST;
    }

    edgeCache[cacheKey] = cost;
    return cost;
  };

  // Directional state space: state = cellIdx * 4 + dir
  const totalStates = W * H * 4;
  const gScore = new Float32Array(totalStates);
  gScore.fill(Infinity);
  const parentState = new Int32Array(totalStates);
  parentState.fill(-1);
  const startAdapterForState = new Map<number, GridPinAdapter>();

  const heap = new MinHeap();
  for (const s of starts) {
    const ix = xIdxMap.get(s.gx * GRID);
    const iy = yIdxMap.get(s.gy * GRID);
    if (ix === undefined || iy === undefined) continue;
    const idx = cellIdx(ix, iy);
    const cf = flags[idx];
    if (strictObstacles && (cf & (CELL_BLOCKED | CELL_AVOID_VERTEX)) !== 0) continue;
    const initDirs = s.dir >= 0 ? [s.dir] : [0, 1, 2, 3];
    for (const d of initDirs) {
      if (strictObstacles) {
        if ((d === 0 || d === 2) && (cf & CELL_AVOID_H) !== 0) continue;
        if ((d === 1 || d === 3) && (cf & CELL_AVOID_V) !== 0) continue;
      }
      const st = (idx << 2) | d;
      const baseCost = s.extraCost + ((cf & CELL_BLOCKED) ? 12000 : 0);
      if (baseCost < gScore[st]) {
        gScore[st] = baseCost;
        parentState[st] = -2;
        startAdapterForState.set(st, s);
        heap.push(st, baseCost + heuristic(xs[ix], ys[iy], d));
      }
    }
  }

  let bestFinishCost = Infinity;
  let bestFinishState = -1;
  let bestFinishGoal: GridPinAdapter | null = null;
  let bestFinishTrunkPoint: Point2D | null = null;

  const MAX_POP = 30000;
  let pops = 0;

  while (heap.size > 0 && pops < MAX_POP) {
    const st = heap.pop();
    pops++;
    const curG = gScore[st];
    if (curG >= bestFinishCost) break;

    const dir = st & 3;
    const idx = st >> 2;
    const ix = idx % W;
    const iy = Math.floor(idx / W);
    const cf = flags[idx];

    // Check 1: Reached a same-net target trunk cell (semi-way T-junction tap)
    if ((cf & CELL_TRUNK_GOAL) !== 0) {
      const trunkInfo = trunkGoalPoints.get(idx)!;
      const tapPt = trunkInfo.pt;
      if (Math.hypot(tapPt.x - p1.x, tapPt.y - p1.y) > 0.5) {
        const finishCost = curG + trunkInfo.tapPenalty;
        if (finishCost < bestFinishCost) {
          bestFinishCost = finishCost;
          bestFinishState = st;
          bestFinishGoal = null;
          bestFinishTrunkPoint = tapPt;
        }
      }
    }

    // Check 2: Reached a direct p2 pin-entry goal adapter
    const goalAdapters = pinGoalMap.get(idx);
    if (goalAdapters) {
      for (const ga of goalAdapters) {
        let turnCost = 0;
        if (ga.dir >= 0) {
          const finalDir = DIR_OPP[ga.dir];
          if (dir === ga.dir) continue;
          if (dir !== finalDir) {
            if (strictObstacles && (cf & (CELL_AVOID_H | CELL_AVOID_V | CELL_AVOID_VERTEX)) !== 0) continue;
            turnCost = BEND_COST;
          }
        }
        const finishCost = curG + turnCost + ga.extraCost;
        if (finishCost < bestFinishCost) {
          bestFinishCost = finishCost;
          bestFinishState = st;
          bestFinishGoal = ga;
          bestFinishTrunkPoint = null;
        }
      }
    }

    // Expand compressed grid neighbors (never 180-degree backtrack)
    for (let nd = 0; nd < 4; nd++) {
      if (nd === DIR_OPP[dir]) continue;

      const isTurn = nd !== dir;
      if (isTurn && (cf & (CELL_AVOID_H | CELL_AVOID_V | CELL_AVOID_VERTEX)) !== 0) {
        if (strictObstacles) continue;
      }
      if (isTurn && (cf & (CELL_PIN_EXIT_H | CELL_PIN_EXIT_V)) !== 0) {
        if (strictObstacles) continue;
      }

      const nix = ix + DIR_DX[nd];
      const niy = iy + DIR_DY[nd];
      if (nix < 0 || nix >= W || niy < 0 || niy >= H) continue;

      const edgeCost = evalEdge(ix, iy, nix, niy, nd);
      if (edgeCost < 0) continue;

      let stepCost = edgeCost;
      if (isTurn) {
        stepCost += BEND_COST;
        if ((cf & (CELL_PIN_EXIT_H | CELL_PIN_EXIT_V)) !== 0) stepCost += 18000;
      }

      const nIdx = cellIdx(nix, niy);
      const nState = (nIdx << 2) | nd;
      const ng = curG + stepCost;
      if (ng < gScore[nState]) {
        gScore[nState] = ng;
        parentState[nState] = st;
        heap.push(nState, ng + heuristic(xs[nix], ys[niy], nd));
      }
    }
  }

  if (bestFinishState < 0) return null;

  // Reconstruct world-coordinate path backwards
  const revCells: Point2D[] = [];
  let cur = bestFinishState;
  let rootState = cur;
  while (cur >= 0) {
    rootState = cur;
    const idx = cur >> 2;
    revCells.push({ x: xs[idx % W], y: ys[Math.floor(idx / W)] });
    const prev = parentState[cur];
    if (prev === -2) break;
    cur = prev;
  }
  revCells.reverse();

  const startAdapter = startAdapterForState.get(rootState);
  const fullPts: Point2D[] = [];
  if (startAdapter) {
    fullPts.push(...startAdapter.stubToGrid);
  } else {
    fullPts.push(p1);
  }
  fullPts.push(...revCells);
  if (bestFinishTrunkPoint) {
    fullPts.push(bestFinishTrunkPoint);
  } else if (bestFinishGoal) {
    const tail = [...bestFinishGoal.stubToGrid].reverse();
    fullPts.push(...tail);
  } else {
    fullPts.push(p2);
  }

  return simplifyPolyline(fullPts);
}

/**
 * Compute clean obstacle-aware orthogonal wire route between p1 and p2 on a 0.1-inch (10-unit) integer grid.
 * - Never snaps real pin tips off their exact electrical coordinates (uses clean Pin Stub Adapters for off-grid pins).
 * - Guarantees >= 10-unit pin outward lead-out (zero 90° pin-tip bends, zero 180° hair-spikes).
 * - Automatically taps into existing same-net trunk wires (`targetTrunkSegments`) with clean T-junctions.
 */
export function routeOrthogonalWire(
  p1: RouteEndpoint,
  p2: RouteEndpoint,
  options: {
    style?: 'L_HV' | 'L_VH' | 'direct';
    bodyObstacles?: BBox[];
    forbiddenPins?: Point2D[];
    forbiddenPinExits?: Array<{ x: number; y: number; axis: 'H' | 'V' }>;
    avoidWireSegments?: Array<[Point2D, Point2D]>;
    targetTrunkSegments?: Array<[Point2D, Point2D]>;
    softPenaltyBoxes?: BBox[];
    preferHorizontalForLabelWidth?: number;
  } = {},
): number[] | number[][] {
  if (options.style === 'direct') {
    return [p1.x, p1.y, p2.x, p2.y];
  }

  const bodyObstacles = options.bodyObstacles ?? [];
  const avoidWireSegments = options.avoidWireSegments ?? [];
  const targetTrunkSegments = options.targetTrunkSegments ?? [];
  const softPenaltyBoxes = options.softPenaltyBoxes ?? [];
  const forbiddenPins = (options.forbiddenPins ?? []).filter(
    (fp) =>
      (Math.abs(fp.x - p1.x) > 0.5 || Math.abs(fp.y - p1.y) > 0.5) &&
      (Math.abs(fp.x - p2.x) > 0.5 || Math.abs(fp.y - p2.y) > 0.5),
  );
  const forbiddenPinExits = options.forbiddenPinExits ?? [];

  // Explicit L_HV or L_VH override when caller specifically asked for it
  if (options.style === 'L_HV') {
    if (Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01) {
      return [p1.x, p1.y, p2.x, p2.y];
    }
    return polylineToWireSegments([p1, { x: p2.x, y: p1.y }, p2]);
  }
  if (options.style === 'L_VH') {
    if (Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01) {
      return [p1.x, p1.y, p2.x, p2.y];
    }
    return polylineToWireSegments([p1, { x: p1.x, y: p2.y }, p2]);
  }

  // Fast-path 1: Clean direct collinear straight wire ONLY when both pins genuinely face each other
  // (or have no pin direction) AND the direct line is completely obstacle/pin/wire clear.
  const isCollinear = Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01;
  if (isCollinear && Math.hypot(p2.x - p1.x, p2.y - p1.y) > 0.01) {
    const dot1 = p1.hasPinDirection
      ? (p2.x - p1.x) * dirVectorFromRotation(p1.rotation).dx +
        (p2.y - p1.y) * dirVectorFromRotation(p1.rotation).dy
      : 1;
    const dot2 = p2.hasPinDirection
      ? (p1.x - p2.x) * dirVectorFromRotation(p2.rotation).dx +
        (p1.y - p2.y) * dirVectorFromRotation(p2.rotation).dy
      : 1;
    // Fast-path 1: Clean direct collinear straight wire when endpoints face each other OR form a clean
    // collinear T-tap onto a perpendicular pin tip (at least one side faces along the line, neither
    // plunges backward into its own body) AND the straight line is completely obstacle/pin/wire clear.
    // Keeps strict outward lead-out when BOTH pins are parallel-perpendicular (e.g. stacked same-side IC pins).
    const facingOrCleanPerpTap =
      dot1 >= -0.01 && dot2 >= -0.01 && (dot1 > 0.01 || dot2 > 0.01);
    if (facingOrCleanPerpTap) {
      const clearBody = bodyObstacles.every((obs) => !segmentIntersectsRect(p1, p2, obs));
      const clearPins = forbiddenPins.every((fp) => !pointOnSegment(fp, p1, p2, 0.5));
      const clearWires = avoidWireSegments.every(
        ([wa, wb]) => !segmentsFormUnintendedJunction(p1, p2, wa, wb, 0.5),
      );
      if (clearBody && clearPins && clearWires) {
        return [p1.x, p1.y, p2.x, p2.y];
      }
    }
  }

  const labelWidth = options.preferHorizontalForLabelWidth ?? 0;

  // Primary engine: 0.1-inch (10-unit) integer 2D grid directional A* (Pass 1: strict obstacle avoidance)
  const strictPath = runGridAStar(p1, p2, {
    bodyObstacles,
    forbiddenPins,
    forbiddenPinExits,
    avoidWireSegments,
    targetTrunkSegments,
    softPenaltyBoxes,
    preferHorizontalForLabelWidth: labelWidth,
    strictObstacles: true,
  });
  if (strictPath && strictPath.length >= 2) {
    return polylineToWireSegments(strictPath);
  }

  // Pass 2: Relaxed 0.1-inch grid A* (when a pin is boxed in tightly by obstacles/wires)
  const relaxedPath = runGridAStar(p1, p2, {
    bodyObstacles,
    forbiddenPins,
    forbiddenPinExits,
    avoidWireSegments,
    targetTrunkSegments,
    softPenaltyBoxes,
    preferHorizontalForLabelWidth: labelWidth,
    strictObstacles: false,
  });
  if (relaxedPath && relaxedPath.length >= 2) {
    return polylineToWireSegments(relaxedPath);
  }

  // Ultimate fallback: grid-aligned lead-out candidates scored with strict anti-backtrack penalty
  const candidates: Point2D[][] = [];
  const snap10 = (n: number) => Math.round(n / SCHEMATIC_GRID) * SCHEMATIC_GRID;
  const v1 = p1.hasPinDirection ? dirVectorFromRotation(p1.rotation) : { dx: 0, dy: 0 };
  const v2 = p2.hasPinDirection ? dirVectorFromRotation(p2.rotation) : { dx: 0, dy: 0 };
  for (const lead of [10, 20, 40]) {
    const c1: Point2D = { x: roundHalf(p1.x + v1.dx * lead), y: roundHalf(p1.y + v1.dy * lead) };
    const c2: Point2D = { x: roundHalf(p2.x + v2.dx * lead), y: roundHalf(p2.y + v2.dy * lead) };
    const midX = snap10((c1.x + c2.x) / 2);
    const midY = snap10((c1.y + c2.y) / 2);
    candidates.push([p1, c1, { x: midX, y: c1.y }, { x: midX, y: c2.y }, c2, p2]);
    candidates.push([p1, c1, { x: c1.x, y: midY }, { x: c2.x, y: midY }, c2, p2]);
    candidates.push([p1, c1, { x: c2.x, y: c1.y }, c2, p2]);
    candidates.push([p1, c1, { x: c1.x, y: c2.y }, c2, p2]);
  }
  candidates.push([p1, { x: p2.x, y: p1.y }, p2]);
  candidates.push([p1, { x: p1.x, y: p2.y }, p2]);

  let bestPts = candidates[0];
  let bestScore = Infinity;
  for (const cand of candidates) {
    const sc = scorePolyline(cand, p1, p2, bodyObstacles, forbiddenPins, avoidWireSegments, labelWidth);
    if (sc < bestScore) {
      bestScore = sc;
      bestPts = cand;
    }
  }
  return polylineToWireSegments(bestPts);
}

// ============================================================================
// Single-Source Visual Bounds, Pin-Exit Bend Check (S-22) & Crossing Telemetry
// ============================================================================

/**
 * Single authoritative estimator for free/label text bounding boxes in EasyEDA Pro 10-mil units.
 * Shared across `edaAuditTidyService`, `edaSchematicWriteService`, and `schNeuralAdvisor` so
 * placement, connect-time overlap warnings, and audit never disagree on text extents.
 */
export function estimateSchematicTextBBox(x: number, y: number, content: string, fontSize = 10): BBox {
  const lines = content.split(/\r?\n/);
  const maxLen = lines.reduce((m, l) => Math.max(m, l.length), 1);
  const charW = Math.max(4, fontSize * 0.58);
  const lineH = Math.max(10, fontSize * 1.35);
  const w = Math.min(480, Math.max(15, maxLen * charW));
  const h = Math.max(10, lines.length * lineH);
  return {
    minX: roundHalf(x),
    minY: roundHalf(y - h * 0.2),
    maxX: roundHalf(x + w),
    maxY: roundHalf(y + h * 0.9),
  };
}

export function mapEdaTextAlignMode(
  mode: unknown,
): { alignHorizontal: 'left' | 'center' | 'right'; alignVertical: 'top' | 'middle' | 'bottom' } | undefined {
  if (typeof mode === 'number') {
    switch (mode) {
      case 1:
        return { alignHorizontal: 'left', alignVertical: 'top' };
      case 2:
        return { alignHorizontal: 'left', alignVertical: 'middle' };
      case 3:
        return { alignHorizontal: 'left', alignVertical: 'bottom' };
      case 4:
        return { alignHorizontal: 'center', alignVertical: 'top' };
      case 5:
        return { alignHorizontal: 'center', alignVertical: 'middle' };
      case 6:
        return { alignHorizontal: 'center', alignVertical: 'bottom' };
      case 7:
        return { alignHorizontal: 'right', alignVertical: 'top' };
      case 8:
        return { alignHorizontal: 'right', alignVertical: 'middle' };
      case 9:
        return { alignHorizontal: 'right', alignVertical: 'bottom' };
      default:
        return undefined;
    }
  }
  if (typeof mode === 'string') {
    const up = mode.trim().toUpperCase();
    if (!up) return undefined;
    if (up === 'CENTER') return { alignHorizontal: 'center', alignVertical: 'middle' };
    const h = up.includes('RIGHT') ? 'right' : up.includes('CENTER') ? 'center' : up.includes('LEFT') ? 'left' : undefined;
    const v = up.includes('TOP') ? 'top' : up.includes('BOTTOM') ? 'bottom' : up.includes('MIDDLE') ? 'middle' : undefined;
    if (h && v) return { alignHorizontal: h, alignVertical: v };
  }
  return undefined;
}

export function computeAnchoredTextBBox(
  x: number,
  y: number,
  text: string,
  alignHorizontal: 'left' | 'center' | 'right' = 'left',
  alignVertical: 'top' | 'middle' | 'bottom' = 'bottom',
  fontSize = 10,
  rotation = 0,
): BBox {
  const cleanLen = Math.max(1, text.trim().length);
  const charW = Math.max(4, fontSize * 0.58);
  const w = Math.min(200, Math.max(16, Math.ceil(cleanLen * charW) + 3));
  const h = Math.max(10, fontSize * 1.15);

  let lx0 = 0;
  if (alignHorizontal === 'center') lx0 = -w / 2;
  else if (alignHorizontal === 'right') lx0 = -w;
  const lx1 = lx0 + w;

  let ly0 = 0;
  if (alignVertical === 'middle') ly0 = -h / 2;
  else if (alignVertical === 'top') ly0 = -h;
  const ly1 = ly0 + h;

  const deg = ((Math.round(rotation) % 360) + 360) % 360;
  if (deg === 0) {
    return {
      minX: roundHalf(x + lx0),
      minY: roundHalf(y + ly0),
      maxX: roundHalf(x + lx1),
      maxY: roundHalf(y + ly1),
    };
  }
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const corners = [
    [lx0, ly0],
    [lx1, ly0],
    [lx1, ly1],
    [lx0, ly1],
  ].map(([dx, dy]) => ({
    x: x + dx * cos - dy * sin,
    y: y + dx * sin + dy * cos,
  }));
  return {
    minX: roundHalf(Math.min(...corners.map((c) => c.x))),
    minY: roundHalf(Math.min(...corners.map((c) => c.y))),
    maxX: roundHalf(Math.max(...corners.map((c) => c.x))),
    maxY: roundHalf(Math.max(...corners.map((c) => c.y))),
  };
}

export interface ComponentTextLayoutExtras {
  originX?: number;
  originY?: number;
  rotation?: number;
  mirror?: boolean;
  textAnchors?: ReadonlyArray<SymbolTextAnchor>;
  /** Actual live attribute primitives read from EasyEDA Pro `sch_PrimitiveAttribute.getAll()` */
  liveLabels?: ReadonlyArray<ResolvedComponentTextLabel>;
  /** World-space pins (used for pin-free-side fallback on 3-pin parts when no anchors/live labels exist) */
  pins?: ReadonlyArray<{ x: number; y: number; rotation: number }>;
}

function transformTextAnchorToWorld(
  anchor: SymbolTextAnchor,
  originX: number,
  originY: number,
  compRotation: number,
  mirror: boolean,
): {
  x: number;
  y: number;
  rotation: number;
  alignHorizontal: 'left' | 'center' | 'right';
  alignVertical: 'top' | 'middle' | 'bottom';
} {
  const pos = transformLocalPoint(anchor.x, anchor.y, originX, originY, compRotation, mirror);
  const rotNorm = normalizeRotation90(compRotation);
  const rawH = anchor.alignHorizontal ?? 'left';
  const rawV = anchor.alignVertical ?? 'bottom';

  // Transform alignment outward-direction vector through mirror + CCW rotation so text stays clear of the body
  let dx = rawH === 'left' ? 1 : rawH === 'right' ? -1 : 0;
  let dy = rawV === 'bottom' ? 1 : rawV === 'top' ? -1 : 0;
  if (mirror) dx = -dx;
  const rVec = rotatePointCCW(dx, dy, rotNorm);
  const alignHorizontal: 'left' | 'center' | 'right' =
    rVec.x > 0.1 ? 'left' : rVec.x < -0.1 ? 'right' : 'center';
  const alignVertical: 'top' | 'middle' | 'bottom' =
    rVec.y > 0.1 ? 'bottom' : rVec.y < -0.1 ? 'top' : 'middle';

  // Keep rendered text upright (0° or 90°) matching EasyEDA Pro schematic readability convention
  let worldRot = (((Math.round(anchor.rotation + (mirror ? -rotNorm : rotNorm)) % 360) + 360) % 360);
  if (worldRot === 180) worldRot = 0;
  else if (worldRot === 270) worldRot = 90;

  return { x: pos.x, y: pos.y, rotation: worldRot, alignHorizontal, alignVertical };
}

function buildFallbackTextLabels(
  bodyBBox: BBox,
  fullBBox: BBox,
  pinCount: number,
  refText: string,
  valueText: string,
  pins?: ReadonlyArray<{ x: number; y: number; rotation: number }>,
): ResolvedComponentTextLabel[] {
  const labels: ResolvedComponentTextLabel[] = [];
  const cy = roundHalf((bodyBBox.minY + bodyBBox.maxY) / 2);
  const cx = roundHalf((bodyBBox.minX + bodyBBox.maxX) / 2);
  const pushLabel = (
    key: string,
    text: string,
    x: number,
    y: number,
    alignHorizontal: 'left' | 'center' | 'right',
    alignVertical: 'top' | 'middle' | 'bottom',
  ) => {
    const t = text.trim();
    if (!t) return;
    labels.push({
      key,
      text: t,
      x: roundHalf(x),
      y: roundHalf(y),
      rotation: 0,
      alignHorizontal,
      alignVertical,
      bbox: computeAnchoredTextBBox(x, y, t, alignHorizontal, alignVertical, 10, 0),
    });
  };

  // Same-side 2-pin headers/connectors (e.g. 1x2P PZ254V-11-02P with both pins on left/right)
  // place Designator & Name LEFT-aligned like multi-pin ICs/connectors, NOT centered like a horizontal resistor!
  const isSameSide2PinHeader =
    pinCount === 2 &&
    pins !== undefined &&
    pins.length === 2 &&
    normalizeRotation90(pins[0].rotation) === normalizeRotation90(pins[1].rotation);

  if (pinCount === 2 && !isSameSide2PinHeader) {
    const isVert = fullBBox.maxY - fullBBox.minY > fullBBox.maxX - fullBBox.minX;
    if (isVert) {
      const lx = bodyBBox.maxX + 4;
      if (valueText.trim()) {
        pushLabel('Designator', refText, lx, cy + 5, 'left', 'middle');
        pushLabel('Name', valueText, lx, cy - 6, 'left', 'middle');
      } else {
        pushLabel('Designator', refText, lx, cy, 'left', 'middle');
      }
      return labels;
    }
    pushLabel('Designator', refText, cx, bodyBBox.maxY + 2, 'center', 'bottom');
    pushLabel('Name', valueText, cx, bodyBBox.minY - 2, 'center', 'top');
    return labels;
  }

  // 3-6 pin parts with pins on BOTH top and bottom (e.g. BJT/MOSFET or 4-pin wafer connector J2 with
  // mounting tabs on top/bottom): place labels on the pin-free side matching EasyEDA Pro's native layout.
  if (pinCount >= 3 && pinCount <= 6 && pins && pins.length >= 3) {
    const hasTop = pins.some((p) => normalizeRotation90(p.rotation) === 90);
    const hasBot = pins.some((p) => normalizeRotation90(p.rotation) === 270);
    const hasRight = pins.some((p) => normalizeRotation90(p.rotation) === 0);
    const hasLeft = pins.some((p) => normalizeRotation90(p.rotation) === 180);
    if (hasTop && hasBot && !hasRight) {
      const lx = bodyBBox.maxX + 4;
      if (valueText.trim()) {
        pushLabel('Designator', refText, lx, cy + 5, 'left', 'middle');
        pushLabel('Name', valueText, lx, cy - 6, 'left', 'middle');
      } else {
        pushLabel('Designator', refText, lx, cy, 'left', 'middle');
      }
      return labels;
    }
    if (hasTop && hasBot && !hasLeft) {
      const lx = bodyBBox.minX - 4;
      if (valueText.trim()) {
        pushLabel('Designator', refText, lx, cy + 5, 'right', 'middle');
        pushLabel('Name', valueText, lx, cy - 6, 'right', 'middle');
      } else {
        pushLabel('Designator', refText, lx, cy, 'right', 'middle');
      }
      return labels;
    }
  }

  // Multi-pin IC / connector: Ref above top edge, Value/Part below bottom edge
  pushLabel('Designator', refText, bodyBBox.minX, bodyBBox.maxY + 2, 'left', 'bottom');
  pushLabel('Name', valueText, bodyBBox.minX, bodyBBox.minY - 2, 'left', 'top');
  return labels;
}

/**
 * Single authoritative resolver for a component's rendered schematic text labels (position, rotation,
 * alignment, and world bbox). Priority:
 * 1. Live `sch_PrimitiveAttribute.getAll()` labels (100% EasyEDA Pro ground truth).
 * 2. Symbol `textAnchors` from `lib_Symbol.getGeometry()` or `.esym` fallback (note: rotated vertical
 *    2-pin passives follow EasyEDA Pro's stacked-right convention instead of splitting left/right).
 * 3. Deterministic fallback (vertical 2-pin right-side, BJT/MOSFET 3-pin pin-free side, else top/bottom).
 */
export function resolveComponentTextLabels(
  bodyBBox: BBox,
  fullBBox: BBox,
  pinCount: number,
  refText = '',
  valueText = '',
  extras?: ComponentTextLayoutExtras,
): ResolvedComponentTextLabel[] {
  if (extras?.liveLabels && extras.liveLabels.length > 0) {
    return extras.liveLabels.map((lbl) => ({ ...lbl, bbox: { ...lbl.bbox } }));
  }

  const anchors = extras?.textAnchors;
  const originX = extras?.originX;
  const originY = extras?.originY;
  const compRot = normalizeRotation90(extras?.rotation ?? 0);
  const mirror = Boolean(extras?.mirror);

  if (anchors && anchors.length > 0 && originX !== undefined && originY !== undefined) {
    const isVert2Pin =
      pinCount === 2 && fullBBox.maxY - fullBBox.minY > fullBBox.maxX - fullBBox.minX;
    // EasyEDA Pro places rotated vertical 2-pin passive labels stacked on the right (horizontal upright)
    if (isVert2Pin && (compRot !== 0 || mirror)) {
      return buildFallbackTextLabels(bodyBBox, fullBBox, pinCount, refText, valueText, extras?.pins);
    }

    const visible = anchors.filter((a) => a.valueVisible !== false);
    const desAnchor = visible.find((a) => a.key.trim().toLowerCase() === 'designator');
    const nameAnchor = visible.find((a) => a.key.trim().toLowerCase() === 'name');
    const valAnchor = visible.find((a) => a.key.trim().toLowerCase() === 'value');
    const secondaryAnchor =
      nameAnchor && valAnchor
        ? valAnchor.valueVisible === true && nameAnchor.valueVisible !== true
          ? valAnchor
          : nameAnchor
        : nameAnchor ?? valAnchor;

    const labels: ResolvedComponentTextLabel[] = [];
    const pushFromAnchor = (anchor: SymbolTextAnchor, text: string) => {
      const t = text.trim();
      if (!t) return;
      const world = transformTextAnchorToWorld(anchor, originX, originY, compRot, mirror);
      const fontSize = anchor.fontSize && anchor.fontSize > 0 ? anchor.fontSize : 10;
      labels.push({
        key: anchor.key,
        text: t,
        x: world.x,
        y: world.y,
        rotation: world.rotation,
        alignHorizontal: world.alignHorizontal,
        alignVertical: world.alignVertical,
        ...(anchor.fontSize ? { fontSize: anchor.fontSize } : {}),
        bbox: computeAnchoredTextBBox(
          world.x,
          world.y,
          t,
          world.alignHorizontal,
          world.alignVertical,
          fontSize,
          world.rotation,
        ),
      });
    };

    if (desAnchor) pushFromAnchor(desAnchor, refText);
    if (secondaryAnchor) pushFromAnchor(secondaryAnchor, valueText);

    // If symbol provided ONLY Designator (no Name/Value anchor at all), still reserve space for valueText
    if (desAnchor && !secondaryAnchor && valueText.trim()) {
      const desLbl = labels[0];
      const belowY = desLbl ? roundHalf(desLbl.y - 11) : roundHalf(bodyBBox.minY - 2);
      const vt = valueText.trim();
      const vx = desLbl ? desLbl.x : bodyBBox.minX;
      const vh = desLbl ? desLbl.alignHorizontal : 'left';
      const vv = desLbl ? desLbl.alignVertical : 'top';
      const vrot = desLbl ? desLbl.rotation : 0;
      labels.push({
        key: 'Name',
        text: vt,
        x: vx,
        y: belowY,
        rotation: vrot,
        alignHorizontal: vh,
        alignVertical: vv,
        bbox: computeAnchoredTextBBox(vx, belowY, vt, vh, vv, 10, vrot),
      });
    }

    if (labels.length > 0) return labels;
  }

  return buildFallbackTextLabels(bodyBBox, fullBBox, pinCount, refText, valueText, extras?.pins);
}

/**
 * Single authoritative estimator for a component's RefDes & Value text boxes in EasyEDA Pro units.
 * Prefers live `sch_PrimitiveAttribute` labels or symbol `textAnchors` when supplied via `extras`,
 * falling back to vertical 2-pin right-side / 3-pin pin-free-side / top-and-bottom boxes.
 */
export function estimateComponentTextBBoxes(
  bodyBBox: BBox,
  fullBBox: BBox,
  pinCount: number,
  refText?: string,
  valueText?: string,
  extras?: ComponentTextLayoutExtras,
): BBox[] {
  if (
    (extras?.liveLabels && extras.liveLabels.length > 0) ||
    (extras?.textAnchors &&
      extras.textAnchors.length > 0 &&
      extras.originX !== undefined &&
      extras.originY !== undefined)
  ) {
    return resolveComponentTextLabels(
      bodyBBox,
      fullBBox,
      pinCount,
      refText ?? '',
      valueText ?? '',
      extras,
    ).map((l) => l.bbox);
  }

  const charW = 5.8;
  const refLen = (refText ?? '').trim().length;
  const valLen = (valueText ?? '').trim().length;

  const isSameSide2PinHeaderEst =
    pinCount === 2 &&
    extras?.pins !== undefined &&
    extras.pins.length === 2 &&
    normalizeRotation90(extras.pins[0].rotation) === normalizeRotation90(extras.pins[1].rotation);

  if (pinCount === 2 && !isSameSide2PinHeaderEst) {
    const isVert = fullBBox.maxY - fullBBox.minY > fullBBox.maxX - fullBBox.minX;
    if (isVert) {
      const estW = Math.min(120, Math.max(34, Math.ceil(Math.max(refLen, valLen) * charW) + 4));
      return [
        {
          minX: roundHalf(bodyBBox.maxX + 2),
          maxX: roundHalf(bodyBBox.maxX + estW),
          minY: roundHalf(bodyBBox.minY - 1),
          maxY: roundHalf(bodyBBox.maxY + 1),
        },
      ];
    }
    const cx = (bodyBBox.minX + bodyBBox.maxX) / 2;
    const refHalf = Math.min(60, Math.max(18, Math.ceil((refLen * charW) / 2) + 3));
    const valHalf = Math.min(80, Math.max(22, Math.ceil((valLen * charW) / 2) + 4));
    return [
      {
        minX: roundHalf(cx - refHalf),
        maxX: roundHalf(cx + refHalf),
        minY: roundHalf(bodyBBox.maxY + 1),
        maxY: roundHalf(bodyBBox.maxY + 12),
      },
      {
        minX: roundHalf(cx - valHalf),
        maxX: roundHalf(cx + valHalf),
        minY: roundHalf(bodyBBox.minY - 13),
        maxY: roundHalf(bodyBBox.minY - 1),
      },
    ];
  }

  // 3-6 pin parts with pins on BOTH top and bottom (e.g. BJT/MOSFET or compact wafer connector J2) place labels on the pin-free side
  if (pinCount >= 3 && pinCount <= 6 && extras?.pins && extras.pins.length >= 3) {
    return buildFallbackTextLabels(
      bodyBBox,
      fullBBox,
      pinCount,
      refText ?? '',
      valueText ?? '',
      extras.pins,
    ).map((l) => l.bbox);
  }

  // Multi-pin IC / connector: Ref above top edge, Value/Part below bottom edge
  const bodyW = Math.max(20, bodyBBox.maxX - bodyBBox.minX);
  const refW = Math.min(140, Math.max(28, refLen > 0 ? Math.ceil(refLen * charW) + 4 : Math.min(bodyW, 40)));
  const valW = Math.min(180, Math.max(36, valLen > 0 ? Math.ceil(valLen * charW) + 4 : Math.min(bodyW, 64)));
  return [
    {
      minX: roundHalf(bodyBBox.minX),
      maxX: roundHalf(bodyBBox.minX + refW),
      minY: roundHalf(bodyBBox.maxY + 2),
      maxY: roundHalf(bodyBBox.maxY + 14),
    },
    {
      minX: roundHalf(bodyBBox.minX),
      maxX: roundHalf(bodyBBox.minX + valW),
      minY: roundHalf(bodyBBox.minY - 14),
      maxY: roundHalf(bodyBBox.minY - 2),
    },
  ];
}

export interface DraftEnvelopeOptions {
  refText?: string;
  valueText?: string;
  hasPowerFlag?: boolean;
  hasGndFlag?: boolean;
  /** Optional pin-attached power/GND clearance when planning slots before wiring */
  maxLabelLen?: number;
  textExtras?: ComponentTextLayoutExtras;
}

/**
 * Single authoritative physical envelope for a placed component during `Draft` slot decoding:
 * merges `fullBBox` + `estimateComponentTextBBoxes` + optional power/GND flag clearance so neural
 * slot placement naturally leaves room for labels and flags without hardcoding topology rules.
 */
export function estimateDraftComponentEnvelope(
  bodyBBox: BBox,
  fullBBox: BBox,
  pinCount: number,
  opts: DraftEnvelopeOptions = {},
): BBox {
  const boxes: BBox[] = [
    fullBBox,
    ...estimateComponentTextBBoxes(
      bodyBBox,
      fullBBox,
      pinCount,
      opts.refText,
      opts.valueText,
      opts.textExtras,
    ),
  ];
  const merged = mergeBBoxes(boxes) ?? fullBBox;
  const topExtra = opts.hasPowerFlag ? 24 : 0;
  const bottomExtra = opts.hasGndFlag ? 24 : 0;
  const sideLabelExtra =
    opts.maxLabelLen && opts.maxLabelLen > 0 && pinCount >= 3
      ? Math.min(60, Math.round(opts.maxLabelLen * 3.5))
      : 0;
  return {
    minX: roundHalf(merged.minX - sideLabelExtra),
    maxX: roundHalf(merged.maxX + sideLabelExtra),
    minY: roundHalf(merged.minY - bottomExtra),
    maxY: roundHalf(merged.maxY + topExtra),
  };
}

export interface PinExitBendIssue {
  ref: string;
  pin: string;
  x: number;
  y: number;
  pin_rotation: number;
  wire_id: string;
  reason: 'perpendicular_at_tip' | 'reverse_along_pin';
}

/**
 * Objective readability detector (inspired by S-22):
 * flags component pins whose attached wire immediately bends 90° at the pin tip (zero outward lead)
 * or reverses back into the pin body. If a valid straight-out shared trunk segment already exists at
 * the same pin tip, no false positive is emitted.
 */
export function detectPinExitBends(
  pins: ReadonlyArray<{ designator: string; pinNumber: string; x: number; y: number; rotation: number }>,
  wires: ReadonlyArray<{ primitiveId: string; segments: Array<[Point2D, Point2D]> }>,
): PinExitBendIssue[] {
  const issues: PinExitBendIssue[] = [];
  const near = (a: Point2D, b: Point2D) => Math.abs(a.x - b.x) <= 0.6 && Math.abs(a.y - b.y) <= 0.6;
  const seenKey = new Set<string>();

  for (const pin of pins) {
    if (!pin.designator || !pin.pinNumber) continue;
    const key = `${pin.designator.toUpperCase()}.${pin.pinNumber.toUpperCase()}`;
    if (seenKey.has(key)) continue;

    const out = dirVectorFromRotation(pin.rotation);
    const incident: Array<{ wireId: string; dot: number; len: number }> = [];

    for (const w of wires) {
      for (const [a, b] of w.segments) {
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        if (len < 1.0) continue;
        let dx = 0;
        let dy = 0;
        if (near(a, pin)) {
          dx = (b.x - a.x) / len;
          dy = (b.y - a.y) / len;
        } else if (near(b, pin)) {
          dx = (a.x - b.x) / len;
          dy = (a.y - b.y) / len;
        } else {
          continue;
        }
        const dot = dx * out.dx + dy * out.dy;
        incident.push({ wireId: w.primitiveId, dot, len });
      }
    }

    if (incident.length === 0) continue;
    // If at least one incident wire exits straight along the pin's outward axis, it forms a valid lead/trunk.
    if (incident.some((inc) => inc.dot >= 0.7)) continue;

    const worst = incident.reduce((a, b) => (b.dot < a.dot ? b : a));
    seenKey.add(key);
    issues.push({
      ref: pin.designator,
      pin: pin.pinNumber,
      x: roundHalf(pin.x),
      y: roundHalf(pin.y),
      pin_rotation: normalizeRotation90(pin.rotation),
      wire_id: worst.wireId,
      reason: worst.dot <= -0.5 ? 'reverse_along_pin' : 'perpendicular_at_tip',
    });
  }

  return issues;
}

export interface WireCrossingStats {
  crossing_sites: number;
  total_wire_segments: number;
  crossing_ratio: number;
}

/**
 * Pure objective telemetry for interior 90° wire crossings on a sheet.
 * Clean orthogonal crossings are explicitly allowed when visually preferable to detours;
 * this counter only reports facts and NEVER acts as a hard error or forces ugly U-bends.
 */
export function countWireCrossingSites(
  wires: ReadonlyArray<{ primitiveId: string; net?: string; segments: Array<[Point2D, Point2D]> }>,
): WireCrossingStats {
  const flat: Array<{ wireId: string; net: string; a: Point2D; b: Point2D }> = [];
  for (const w of wires) {
    const netKey = (w.net ?? '').trim().toUpperCase();
    for (const [a, b] of w.segments) {
      if (Math.hypot(b.x - a.x, b.y - a.y) >= 1.0) {
        flat.push({ wireId: w.primitiveId, net: netKey, a, b });
      }
    }
  }

  const pairSites = new Map<string, Point2D[]>();
  let totalSites = 0;

  for (let i = 0; i < flat.length; i++) {
    const s1 = flat[i];
    for (let j = i + 1; j < flat.length; j++) {
      const s2 = flat[j];
      if (s1.wireId === s2.wireId) continue;
      if (s1.net && s2.net && s1.net === s2.net) continue;
      if (!segmentsCrossInterior(s1.a, s1.b, s2.a, s2.b)) continue;

      // Compute exact orthogonal intersection point
      const s1H = Math.abs(s1.a.y - s1.b.y) <= 0.5;
      const ix = s1H ? (s2.a.x + s2.b.x) / 2 : (s1.a.x + s1.b.x) / 2;
      const iy = s1H ? (s1.a.y + s1.b.y) / 2 : (s2.a.y + s2.b.y) / 2;
      const pairKey = s1.wireId < s2.wireId ? `${s1.wireId}|${s2.wireId}` : `${s2.wireId}|${s1.wireId}`;
      const existing = pairSites.get(pairKey) ?? [];
      if (!existing.some((pt) => Math.hypot(pt.x - ix, pt.y - iy) <= 15)) {
        existing.push({ x: ix, y: iy });
        pairSites.set(pairKey, existing);
        totalSites++;
      }
    }
  }

  const totalSegs = flat.length;
  return {
    crossing_sites: totalSites,
    total_wire_segments: totalSegs,
    crossing_ratio: totalSegs > 0 ? Number((totalSites / totalSegs).toFixed(4)) : 0,
  };
}

// ---------------------------------------------------------------------------
// Native EasyEDA Pro Short-Circuit Flag (`short_symbol`) Logical Ref Registry
// EasyEDA Pro's `createShortCircuitFlag` creates a zero-BOM `short_symbol` without
// a `designator` property on canvas; this registry preserves logical `SH1`/`SH2`
// mapping across placement, `eda_sch_connect`, `eda_component_pins`, `edit`, and `tidy`.
// ---------------------------------------------------------------------------

const shortFlagRefByPid = new Map<string, string>();

export function registerShortFlagRef(primitiveId: string, ref: string): void {
  const pid = primitiveId.trim();
  const cleanRef = ref.trim();
  if (!pid || !cleanRef) return;
  shortFlagRefByPid.set(pid, cleanRef);
}

export function resolveShortFlagRef(primitiveId: string): string | undefined {
  const pid = primitiveId.trim();
  return pid ? shortFlagRefByPid.get(pid) : undefined;
}

export function remapShortFlagRef(
  oldPid: string,
  newPid: string,
  overrideRef?: string,
): string | undefined {
  const oldKey = oldPid.trim();
  const newKey = newPid.trim();
  const prev = oldKey ? shortFlagRefByPid.get(oldKey) : undefined;
  const next = overrideRef?.trim() || prev;
  if (oldKey) shortFlagRefByPid.delete(oldKey);
  if (newKey && next) shortFlagRefByPid.set(newKey, next);
  return next;
}

export function unregisterShortFlagRef(primitiveId: string): void {
  const pid = primitiveId.trim();
  if (pid) shortFlagRefByPid.delete(pid);
}
