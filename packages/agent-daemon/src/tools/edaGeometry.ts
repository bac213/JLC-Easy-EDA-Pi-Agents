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
}

export interface SymbolGeometry {
  symbolUuid: string;
  bodyBBox: BBox;
  fullBBox: BBox;
  pins: SymbolPinGeom[];
  twoPinOrientation?: 'horizontal' | 'vertical';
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
  /** 图幅标签：以实际图框几何为准（无法测量时才回退到标题栏文本） */
  page_size?: string;
  /** page_size 的来源：实测图纸符号几何 / 标题栏元数据文本 / 默认值 */
  page_size_source?: 'sheet_symbol_geometry' | 'title_block_text' | 'default';
  /** 实测图框尺寸（10mil 单位），仅在测量成功时给出 */
  sheet_size?: { width: number; height: number };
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
 * Verified empirically: `.esym` uses Y-down and inward pin rotation; schematic canvas uses Y-up and outward pin rotation (+180°).
 */
export function parseEsymGeometry(symbolUuid: string, source: string): SymbolGeometry | undefined {
  if (!source || typeof source !== 'string') return undefined;

  const rawPins = new Map<string, { x: number; y: number; rotation: number; length: number }>();
  const pinNum = new Map<string, string>();
  const pinName = new Map<string, string>();

  let partBodyBBox: BBox | undefined;
  const geomXs: number[] = [];
  const geomYs: number[] = [];

  const pushGeomPt = (ex: unknown, ey: unknown) => {
    const x = Number(ex);
    const y = Number(ey);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      geomXs.push(x);
      geomYs.push(-y); // flip esym Y-down -> schematic Y-up
    }
  };

  for (const rawLine of source.split(/\r?\n/)) {
    const sep = rawLine.indexOf('||');
    if (sep <= 0) continue;
    const headStr = rawLine.slice(0, sep);
    const bodyEnd = rawLine.endsWith('|') ? rawLine.length - 1 : rawLine.length;
    const bodyStr = rawLine.slice(sep + 2, bodyEnd);
    try {
      const head = JSON.parse(headStr) as { type?: string; id?: string };
      const body = JSON.parse(bodyStr) as Record<string, unknown>;
      const t = head.type;

      if (t === 'PART' && Array.isArray(body.BBOX) && body.BBOX.length === 4) {
        const [x1, ey1, x2, ey2] = body.BBOX.map(Number);
        if ([x1, ey1, x2, ey2].every(Number.isFinite)) {
          partBodyBBox = {
            minX: roundHalf(Math.min(x1, x2)),
            minY: roundHalf(Math.min(-ey1, -ey2)),
            maxX: roundHalf(Math.max(x1, x2)),
            maxY: roundHalf(Math.max(-ey1, -ey2)),
          };
        }
      } else if (t === 'PIN' && head.id) {
        const px = Number(body.x ?? 0);
        const py = Number(body.y ?? 0);
        const erot = Number(body.rotation ?? 0);
        const len = Number(body.length ?? 10);
        if (Number.isFinite(px) && Number.isFinite(py)) {
          rawPins.set(head.id, {
            x: roundHalf(px),
            y: roundHalf(-py),
            rotation: normalizeRotation90(erot + 180),
            length: Number.isFinite(len) ? len : 10,
          });
        }
      } else if (t === 'ATTR') {
        const parentId = typeof body.parentId === 'string' ? body.parentId : '';
        if (!parentId) continue;
        if (body.key === 'Pin Number') pinNum.set(parentId, String(body.value ?? '').trim());
        else if (body.key === 'Pin Name') pinName.set(parentId, String(body.value ?? '').trim());
      } else if (t === 'RECT') {
        pushGeomPt(body.dotX1 ?? body.x, body.dotY1 ?? body.y);
        pushGeomPt(body.dotX2 ?? (Number(body.x) + Number(body.width)), body.dotY2 ?? (Number(body.y) + Number(body.height)));
      } else if (t === 'POLY' && Array.isArray(body.points)) {
        for (const pt of body.points as Array<Record<string, unknown>>) {
          pushGeomPt(pt?.x, pt?.y);
        }
      } else if (t === 'ARC') {
        pushGeomPt(body.startX, body.startY);
        pushGeomPt(body.referX, body.referY);
        pushGeomPt(body.endX, body.endY);
      } else if (t === 'CIRCLE') {
        const cx = Number(body.centerX ?? body.x);
        const cy = Number(body.centerY ?? body.y);
        const r = Number(body.radius ?? 0);
        if (Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r)) {
          pushGeomPt(cx - r, cy - r);
          pushGeomPt(cx + r, cy + r);
        }
      }
    } catch {
      // ignore non-JSON lines
    }
  }

  const pins: SymbolPinGeom[] = sortPinsNaturally(
    Array.from(rawPins.entries()).map(([id, p]) => ({
      pinNumber: pinNum.get(id) ?? '',
      pinName: pinName.get(id) ?? '',
      x: p.x,
      y: p.y,
      rotation: p.rotation,
      side: sideFromRotation(p.rotation),
      length: p.length,
    })),
  );

  if (pins.length === 0 && !partBodyBBox && geomXs.length === 0) {
    return undefined;
  }

  let bodyBBox: BBox;
  if (geomXs.length > 0 && geomYs.length > 0) {
    bodyBBox = {
      minX: roundHalf(Math.min(...geomXs)),
      minY: roundHalf(Math.min(...geomYs)),
      maxX: roundHalf(Math.max(...geomXs)),
      maxY: roundHalf(Math.max(...geomYs)),
    };
  } else if (partBodyBBox) {
    bodyBBox = partBodyBBox;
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

  return {
    symbolUuid,
    bodyBBox,
    fullBBox,
    pins,
    twoPinOrientation: finalizeTwoPinOrientation(pins),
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

  return {
    symbolUuid,
    bodyBBox: bodyBBox ?? fallbackBox,
    fullBBox: fullBBox ?? fallbackBox,
    pins,
    twoPinOrientation: finalizeTwoPinOrientation(pins),
  };
}

/**
 * Fetch exact symbol geometry (bodyBBox, fullBBox, pins in schematic local coordinates).
 * Prefers native EasyEDA Pro `lib_Symbol.getGeometry`; falls back to `.esym` JSONL source parsing.
 */
export async function getSymbolGeometry(
  bridge: EdaBridge,
  symbolUuid: string,
  libraryUuid?: string,
  subPartName?: string,
): Promise<SymbolGeometry | undefined> {
  if (!symbolUuid) return undefined;
  const cacheKey = `${libraryUuid ?? ''}:${symbolUuid}:${subPartName ?? ''}`;
  const cached = symbolGeomCache.get(cacheKey);
  if (cached) return cached;

  let geom: SymbolGeometry | undefined;

  // 1. Try native lib_Symbol.getGeometry (verified available on modern EasyEDA Pro)
  if (libraryUuid) {
    try {
      const args = subPartName ? [symbolUuid, libraryUuid, subPartName] : [symbolUuid, libraryUuid];
      const native = (await bridge.callEda('lib_Symbol.getGeometry', args, 5000)) as
        | Record<string, unknown>
        | undefined;
      if (native && typeof native === 'object') {
        geom = parseNativeSymbolGeometry(symbolUuid, native);
      }
    } catch {
      // Fallback to esym parsing below
    }
  }

  // 2. Fallback: parse raw .esym JSONL from lib_Symbol.getDocumentSource
  if (!geom) {
    try {
      const source = await bridge.callEda(
        'lib_Symbol.getDocumentSource',
        libraryUuid ? [symbolUuid, libraryUuid] : [symbolUuid],
        5000,
      );
      if (typeof source === 'string' && source) {
        geom = parseEsymGeometry(symbolUuid, source);
      }
    } catch {
      // ignore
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

interface SheetPreset {
  width: number;
  height: number;
  margin: number;
  titleBlockWidth: number;
  titleBlockHeight: number;
}

// Dimensions in EasyEDA Pro schematic units (10 mil = 0.254 mm)
// A4 = 1170x825 per @jlceda/pro-api-types ("图页尺寸是硬约束（如 A4 = 1170×825，单位 10mil）");
// A3 = 1655x1170 measured live via lib_Symbol.getGeometry on a real A3 page.
// These presets are only a fallback + label matcher: real frame geometry wins whenever measurable.
const SHEET_PRESETS: Record<string, SheetPreset> = {
  A4: { width: 1170, height: 825, margin: 25, titleBlockWidth: 665, titleBlockHeight: 165 },
  A3: { width: 1655, height: 1170, margin: 25, titleBlockWidth: 665, titleBlockHeight: 165 },
  A2: { width: 2335, height: 1650, margin: 25, titleBlockWidth: 665, titleBlockHeight: 165 },
  A1: { width: 3305, height: 2335, margin: 25, titleBlockWidth: 665, titleBlockHeight: 165 },
  A0: { width: 4675, height: 3305, margin: 25, titleBlockWidth: 665, titleBlockHeight: 165 },
  LETTER: { width: 1100, height: 850, margin: 25, titleBlockWidth: 520, titleBlockHeight: 155 },
};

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

  // NOTE: these are user-editable metadata texts, NOT the drawn frame size.
  const candidates = [
    sheetOther?.['Page Size'],
    sheetOther?.['Size'],
    tb?.['Page Size']?.value,
    tb?.['Size']?.value,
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
  const showTitleBlock = pageInfo?.showTitleBlock !== false;

  if (!sheetComp && !showTitleBlock) {
    return {
      has_sheet: false,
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
  const measuredKey = measured ? matchSheetPresetKey(measured.width, measured.height) : undefined;

  // Real frame geometry wins; metadata text is only a fallback when measurement is unavailable.
  const presetKey = (measured ? measuredKey : textKey) ?? 'A4';
  const preset = SHEET_PRESETS[presetKey] ?? SHEET_PRESETS.A4;
  const sheetWidth = measured ? measured.width : preset.width;
  const sheetHeight = measured ? measured.height : preset.height;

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

  const pageSizeLabel = measured
    ? (measuredKey ?? `自定义(${roundHalf(sheetWidth)}x${roundHalf(sheetHeight)})`)
    : (textKey ?? 'A4');
  const textMismatch = Boolean(measured && textKey && textKey !== measuredKey);

  return {
    has_sheet: true,
    page_size: pageSizeLabel,
    page_size_source: measured ? 'sheet_symbol_geometry' : textKey ? 'title_block_text' : 'default',
    ...(measured
      ? { sheet_size: { width: roundHalf(sheetWidth), height: roundHalf(sheetHeight) } }
      : {}),
    ...(textMismatch
      ? {
          page_size_text: textKey,
          note: `标题栏/图纸属性里的图页尺寸文本为 ${textKey}，但实际图框为 ${roundHalf(sheetWidth)}×${roundHalf(sheetHeight)}（${measuredKey ?? '自定义幅面'}），已按实际图框计算安全区；该文本只是元数据，如需一致请在 EDA 图页属性里把"尺寸"改为 ${measuredKey ?? '实际幅面'}。`,
        }
      : {}),
    coord_system: '+X 向右, +Y 向上（y=0 在页面底部/标题栏，y 越大越靠上方）',
    estimated: !measured,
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
      } else if (g.dx < 25 && g.dy < 25 && g.dist < 25) {
        warnings.push(
          `器件过挤: ${a.ref} 与 ${b.ref} 间距仅 ${Math.round(g.dist)}（建议拉开到 >= 35~50 防阻值字与旗标叠字）`,
        );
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
        o.fullBBox.maxX > db.maxX ||
        o.fullBBox.minY < db.minY ||
        o.fullBBox.maxY > db.maxY
      ) {
        warnings.push(
          `超出图框安全区: ${o.ref} 超出 ${safeArea.page_size ?? 'A4'} 可绘区 (${db.minX}..${db.maxX}, ${db.minY}..${db.maxY})`,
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
 * Blocks severe overlaps, pin-zone collisions, IC face-to-face crowding (< 60), and title-block invasions.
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
        `引脚区重叠: ${a.ref} 与 ${b.ref} 引脚外框相交，请至少拉开 40~80 单位`,
      );
      return;
    }
    const g = bboxGap(a.fullBBox, b.fullBBox);
    if (a.pinCount >= 6 && b.pinCount >= 6 && g.dist < 95) {
      blockers.push(
        `大器件贴脸: ${a.ref} 与 ${b.ref} 外缘净空仅 ${Math.round(g.dist)}（原理图画布免费，大器件间距至少需 >= 120~180 以留足走线与旗标空间！）`,
      );
      return;
    }
    if ((a.pinCount >= 3 || b.pinCount >= 3) && g.dist < 20) {
      blockers.push(
        `器件贴靠IC过近: ${a.ref} 与 ${b.ref} 外缘净空仅 ${Math.round(g.dist)}（易与引脚旗标/导线撞车，请至少拉开到 >= 35~60）`,
      );
      return;
    }
    // Block 2-pin passives stacked nose-to-nose along their pin-exit axis with no room for flags/wires
    if (a.pinCount === 2 && b.pinCount === 2) {
      const aVert = a.fullBBox.maxY - a.fullBBox.minY > a.fullBBox.maxX - a.fullBBox.minX;
      const bVert = b.fullBBox.maxY - b.fullBBox.minY > b.fullBBox.maxX - b.fullBBox.minX;
      if (aVert && bVert && g.dx === 0 && g.dy < 30) {
        blockers.push(
          `纵向阻容顶头过挤: ${a.ref} 与 ${b.ref} 上下引脚净空仅 ${Math.round(g.dy)}（无空间放电源/地符号，请上下拉开 >= 50 或改横向并排）`,
        );
        return;
      }
      if (!aVert && !bVert && g.dy === 0 && g.dx < 30) {
        blockers.push(
          `横向阻容顶头过挤: ${a.ref} 与 ${b.ref} 左右引脚净空仅 ${Math.round(g.dx)}（无空间放导线/旗标，请左右拉开 >= 50）`,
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

  // Title block invasion & sheet edge margin checks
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
        (prop.fullBBox.minX < db.minX + 15 ||
          prop.fullBBox.maxX > db.maxX - 15 ||
          prop.fullBBox.minY < db.minY + 15 ||
          prop.fullBBox.maxY > db.maxY - 15)
      ) {
        blockers.push(
          `贴边越界: ${prop.ref} 引脚外框 [${prop.fullBBox.minX}..${prop.fullBBox.maxX}, ${prop.fullBBox.minY}..${prop.fullBBox.maxY}] 过近或超出 ${safeArea.page_size ?? 'A4'} 图框边缘（需保留 >= 15 留白供外引旗标/端口，安全区 [${db.minX + 15}..${db.maxX - 15}, ${db.minY + 15}..${db.maxY - 15}]）`,
        );
      }
    }
  }

  return blockers.slice(0, 10);
}

export interface CanvasOccupancySummary {
  occupied_bbox: [number, number, number, number];
  next_right_origin?: [number, number];
  next_above_origin?: [number, number];
  next_below_origin?: [number, number];
  suggest_new_page?: boolean;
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

  const sheetW = db ? db.maxX - db.minX : 1100;
  const sheetH = db ? db.maxY - db.minY : 760;
  const occupiedRatio =
    ((union.maxX - union.minX) * (union.maxY - union.minY)) / Math.max(1, sheetW * sheetH);
  const suggestNewPage = (!nextRight && !nextAbove && !nextBelow) || occupiedRatio > 0.55;

  const spots: string[] = [];
  if (nextRight) spots.push(`右侧 (${nextRight[0]}, ${nextRight[1]})`);
  if (nextAbove) spots.push(`上方 (${nextAbove[0]}, ${nextAbove[1]})`);
  if (nextBelow) spots.push(`下方 (${nextBelow[0]}, ${nextBelow[1]})`);

  const tip =
    spots.length > 0 && !suggestNewPage
      ? `当前占用 [${union.minX}..${union.maxX}, ${union.minY}..${union.maxY}]；画布免费请大方留白，下一块可优先从 ${spots.join(' 或 ')} 起步（跨模块留白 >= 220，绝不重叠；不够宽敞可直接建新页）。`
      : '当前页已较充实，强烈建议调用 eda_sch_edit(action="create_page") 新建原理图页继续绘制新模块（电源/地符号与同名端口天然跨页互通），绝不要硬塞挤在同一页！';

  return {
    occupied_bbox: [union.minX, union.minY, union.maxX, union.maxY],
    ...(nextRight ? { next_right_origin: nextRight } : {}),
    ...(nextAbove ? { next_above_origin: nextAbove } : {}),
    ...(nextBelow ? { next_below_origin: nextBelow } : {}),
    ...(suggestNewPage ? { suggest_new_page: true } : {}),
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

function segmentIntersectsRect(a: Point2D, b: Point2D, r: BBox): boolean {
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

  // Check initial departure direction from p1 and final arrival into p2
  if (p1.hasPinDirection) {
    const v1 = dirVectorFromRotation(p1.rotation);
    const step1 = { x: clean[1].x - clean[0].x, y: clean[1].y - clean[0].y };
    const dot1 = step1.x * v1.dx + step1.y * v1.dy;
    if (dot1 < -0.01) cost += 6000; // immediately plunges backwards into component body!
  }
  if (p2.hasPinDirection) {
    const v2 = dirVectorFromRotation(p2.rotation);
    const last = clean[clean.length - 1];
    const prev = clean[clean.length - 2];
    // Direction from p2 going outward along the wire back to prev should align with v2
    const step2 = { x: prev.x - last.x, y: prev.y - last.y };
    const dot2 = step2.x * v2.dx + step2.y * v2.dy;
    if (dot2 < -0.01) cost += 6000;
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

/**
 * Compute clean obstacle-aware orthogonal wire route between p1 and p2.
 * Never snaps exact pin coordinates to 10-grid, avoiding half-grid disconnects.
 */
export function routeOrthogonalWire(
  p1: RouteEndpoint,
  p2: RouteEndpoint,
  options: {
    style?: 'L_HV' | 'L_VH' | 'direct';
    bodyObstacles?: BBox[];
    forbiddenPins?: Point2D[];
    avoidWireSegments?: Array<[Point2D, Point2D]>;
    preferHorizontalForLabelWidth?: number;
  } = {},
): number[] | number[][] {
  if (options.style === 'direct') {
    return [p1.x, p1.y, p2.x, p2.y];
  }

  const bodyObstacles = options.bodyObstacles ?? [];
  const avoidWireSegments = options.avoidWireSegments ?? [];
  const forbiddenPins = (options.forbiddenPins ?? []).filter(
    (fp) =>
      (Math.abs(fp.x - p1.x) > 0.5 || Math.abs(fp.y - p1.y) > 0.5) &&
      (Math.abs(fp.x - p2.x) > 0.5 || Math.abs(fp.y - p2.y) > 0.5),
  );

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

  const candidates: Point2D[][] = [];

  // 1. Direct straight line if collinear
  if (Math.abs(p1.x - p2.x) < 0.01 || Math.abs(p1.y - p2.y) < 0.01) {
    candidates.push([p1, p2]);
  }

  // 2. Simple 2-segment L routes
  candidates.push([p1, { x: p2.x, y: p1.y }, p2]);
  candidates.push([p1, { x: p1.x, y: p2.y }, p2]);

  // 3. Lead-out aware Z / U routes respecting pin directions (try staggered corridors 20/35/50 to avoid parallel overlap)
  const v1 = p1.hasPinDirection ? dirVectorFromRotation(p1.rotation) : { dx: 0, dy: 0 };
  const v2 = p2.hasPinDirection ? dirVectorFromRotation(p2.rotation) : { dx: 0, dy: 0 };
  let e1: Point2D = p1;
  let e2: Point2D = p2;
  for (const lead of [20, 35, 50]) {
    const c1: Point2D = { x: roundHalf(p1.x + v1.dx * lead), y: roundHalf(p1.y + v1.dy * lead) };
    const c2: Point2D = { x: roundHalf(p2.x + v2.dx * lead), y: roundHalf(p2.y + v2.dy * lead) };
    if (lead === 20) {
      e1 = c1;
      e2 = c2;
    }
    const midX = roundHalf((c1.x + c2.x) / 2);
    const midY = roundHalf((c1.y + c2.y) / 2);
    candidates.push([p1, c1, { x: midX, y: c1.y }, { x: midX, y: c2.y }, c2, p2]);
    candidates.push([p1, c1, { x: c1.x, y: midY }, { x: c2.x, y: midY }, c2, p2]);
    candidates.push([p1, c1, { x: c2.x, y: c1.y }, c2, p2]);
    candidates.push([p1, c1, { x: c1.x, y: c2.y }, c2, p2]);
  }

  // 4. Obstacle perimeter detour candidates (above/below/left/right of blocking boxes)
  const routeSpan: BBox = {
    minX: Math.min(p1.x, p2.x, e1.x, e2.x) - 30,
    minY: Math.min(p1.y, p2.y, e1.y, e2.y) - 30,
    maxX: Math.max(p1.x, p2.x, e1.x, e2.x) + 30,
    maxY: Math.max(p1.y, p2.y, e1.y, e2.y) + 30,
  };
  const relevantObs = bodyObstacles.filter((obs) => bboxesOverlap(obs, routeSpan, false));
  if (relevantObs.length > 0) {
    const pad = 20;
    const ys = new Set<number>();
    const xs = new Set<number>();
    for (const o of relevantObs) {
      ys.add(roundHalf(o.maxY + pad));
      ys.add(roundHalf(o.minY - pad));
      xs.add(roundHalf(o.minX - pad));
      xs.add(roundHalf(o.maxX + pad));
    }
    // Also union perimeter of all relevant obstacles
    const union = mergeBBoxes(relevantObs);
    if (union) {
      ys.add(roundHalf(union.maxY + pad));
      ys.add(roundHalf(union.minY - pad));
      xs.add(roundHalf(union.minX - pad));
      xs.add(roundHalf(union.maxX + pad));
    }

    for (const cy of ys) {
      candidates.push([p1, e1, { x: e1.x, y: cy }, { x: e2.x, y: cy }, e2, p2]);
      candidates.push([p1, { x: p1.x, y: cy }, { x: p2.x, y: cy }, p2]);
    }
    for (const cx of xs) {
      candidates.push([p1, e1, { x: cx, y: e1.y }, { x: cx, y: e2.y }, e2, p2]);
      candidates.push([p1, { x: cx, y: p1.y }, { x: cx, y: p2.y }, p2]);
    }
  }

  const labelWidth = options.preferHorizontalForLabelWidth ?? 0;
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
