import type { DatabaseSync } from '../sqliteCompat.js';
import {
  parseJsonArray,
  parseJsonObject,
  type PartMemoryRecord,
} from './typesAndHelpers.js';

/* ------------------------------------------------------------------ *
 * Vector quantization (pure TS, no native deps)
 * ------------------------------------------------------------------ */
const F32 = new Float32Array(1);
const U32 = new Uint32Array(F32.buffer);

function floatToHalf(value: number): number {
  F32[0] = value;
  const x = U32[0];
  const sign = (x >>> 16) & 0x8000;
  const rawExp = (x >>> 23) & 0xff;
  let mant = x & 0x007fffff;
  if (rawExp === 0xff) {
    return sign | 0x7c00 | (mant ? 0x0200 : 0);
  }
  const exp = rawExp - 127 + 15;
  if (exp >= 0x1f) {
    return sign | 0x7c00;
  }
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant |= 0x00800000;
    const shift = 14 - exp;
    let half = mant >>> shift;
    const rem = mant & ((1 << shift) - 1);
    const halfway = 1 << (shift - 1);
    if (rem > halfway || (rem === halfway && (half & 1) === 1)) half += 1;
    return sign | half;
  }
  let half = (exp << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && (half & 1) === 1)) half += 1;
  return sign | half;
}

function halfToFloat(half: number): number {
  const sign = half & 0x8000 ? -1 : 1;
  const exp = (half >>> 10) & 0x1f;
  const mant = half & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (mant / 1024);
  if (exp === 0x1f) return mant ? Number.NaN : sign * Number.POSITIVE_INFINITY;
  return sign * Math.pow(2, exp - 15) * (1 + mant / 1024);
}

export function encodeFloat16(values: ArrayLike<number>): Uint8Array {
  const out = new Uint8Array(values.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < values.length; i++) {
    view.setUint16(i * 2, floatToHalf(values[i]), true);
  }
  return out;
}

export function decodeFloat16(blob: Uint8Array, dim: number): Float32Array {
  const out = new Float32Array(dim);
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const n = Math.min(dim, Math.floor(blob.byteLength / 2));
  for (let i = 0; i < n; i++) {
    out[i] = halfToFloat(view.getUint16(i * 2, true));
  }
  return out;
}

export interface QuantizedInt8 {
  blob: Uint8Array;
  scale: number;
}

export function encodeInt8(values: ArrayLike<number>): QuantizedInt8 {
  let maxAbs = 0;
  for (let i = 0; i < values.length; i++) {
    const a = Math.abs(values[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = Math.round(values[i] / scale);
    q[i] = Math.max(-127, Math.min(127, v));
  }
  return { blob: new Uint8Array(q.buffer.slice(0)), scale };
}

export function decodeInt8(blob: Uint8Array, dim: number, scale: number): Float32Array {
  const out = new Float32Array(dim);
  const src = new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
  const n = Math.min(dim, src.length);
  for (let i = 0; i < n; i++) out[i] = src[i] * scale;
  return out;
}

export function decodeVector(
  blob: Uint8Array,
  dim: number,
  quant: string,
  scale: number,
): Float32Array {
  return quant === 'int8' ? decodeInt8(blob, dim, scale) : decodeFloat16(blob, dim);
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i];
    const y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/* ------------------------------------------------------------------ *
 * Text helpers (CJK friendly FTS5)
 * ------------------------------------------------------------------ */
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;

export function buildCjkBigrams(text: string): string {
  const runs = text.match(CJK_RUN_RE) ?? [];
  const out: string[] = [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      out.push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      out.push(chars[i] + chars[i + 1]);
    }
    out.push(run);
  }
  return out.join(' ');
}

export function buildCompactFtsText(parts: Array<string | undefined | null>): string {
  const base = parts
    .filter((s): s is string => typeof s === 'string' && Boolean(s.trim()))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return '';
  const extra = base.includes('_')
    ? Array.from(new Set(base.match(/[A-Za-z0-9]+_[A-Za-z0-9_]+/g) ?? []))
        .map((tok) => tok.replace(/_/g, ' '))
        .join(' ')
    : '';
  const uniqBigrams = Array.from(
    new Set(buildCjkBigrams(base).split(/\s+/).filter(Boolean)),
  ).join(' ');
  return [base, extra, uniqBigrams].filter(Boolean).join(' ');
}

function normalizeForFts(text: string): string {
  return text.replace(/[-_./\\,;:()[\]{}<>"'`*?^=+|#@!$&~%]+/g, ' ');
}

/** Pin entries are the noisiest slice of the searchable text: a 40-pin IC contributes 40
 *  mostly-repeated tokens (GND, VDD...). Cap them at the same window the embedding
 *  document uses so large packages cannot drown the part's own identity. */
const MAX_INDEXED_PINS = 24;

export function buildPartSearchText(part: {
  lcsc_id: string;
  mpn: string;
  brand: string;
  category: string;
  pkg: string;
  value: string;
  library_type: string;
  pins: Record<string, string>;
  params: Record<string, string>;
  tags: string[];
  notes: string;
  summary: string;
}): string {
  const paramText = Object.entries(part.params ?? {})
    .map(([k, v]) => `${k} ${v}`)
    .join(' ');
  const pinText = Object.entries(part.pins ?? {})
    .slice(0, MAX_INDEXED_PINS)
    .map(([k, v]) => `${k} ${v}`)
    .join(' ');
  return buildCompactFtsText([
    part.lcsc_id,
    part.mpn,
    part.brand,
    part.category,
    part.pkg,
    part.value,
    part.library_type,
    (part.tags ?? []).join(' '),
    part.notes,
    part.summary,
    paramText,
    pinText,
  ]);
}

export function buildUnifiedPartFtsText(
  row: Record<string, unknown>,
  attrValues: string[] = [],
): string {
  const bullets = parseJsonArray<string>(row.feature_bullets_json, (v): v is string => typeof v === 'string');
  const tags = parseJsonArray<string>(row.tags_json, (v): v is string => typeof v === 'string');
  const pins = parseJsonObject(row.pins_json);
  const params = parseJsonObject(row.params_json);
  const paramText = Object.entries(params)
    .slice(0, 16)
    .map(([k, v]) => `${k} ${v}`)
    .join(' ');
  const pinText = Object.entries(pins)
    .slice(0, MAX_INDEXED_PINS)
    .map(([k, v]) => `${k} ${v}`)
    .join(' ');
  return buildCompactFtsText([
    String(row.lcsc_id ?? ''),
    String(row.model ?? ''),
    String(row.brand ?? ''),
    String(row.catalog_name ?? ''),
    String(row.catalog_name_en ?? ''),
    String(row.category ?? ''),
    String(row.package ?? ''),
    String(row.value ?? ''),
    String(row.library_type ?? ''),
    String(row.description ?? '').slice(0, 240),
    bullets.slice(0, 4).join(' ').slice(0, 220),
    attrValues.join(' ').slice(0, 220),
    tags.join(' '),
    String(row.summary ?? ''),
    String(row.notes ?? ''),
    paramText,
    pinText,
  ]);
}

export function refreshPartFtsRow(db: DatabaseSync, lcscId: string): void {
  const row = db
    .prepare('SELECT * FROM parts WHERE lcsc_id = ?')
    .get(lcscId) as Record<string, unknown> | undefined;
  db.prepare('DELETE FROM parts_fts WHERE lcsc_id = ?').run(lcscId);
  if (!row) return;
  const attrRows = db
    .prepare('SELECT value_text FROM parts_attrs WHERE lcsc_id = ? ORDER BY param_code, point_idx LIMIT 24')
    .all(lcscId) as Array<{ value_text?: string }>;
  const attrValues = attrRows.map((a) => String(a.value_text ?? '')).filter(Boolean);
  const searchText = buildUnifiedPartFtsText(row, attrValues);
  db.prepare('INSERT INTO parts_fts (lcsc_id, catalog_code, search_text) VALUES (?, ?, ?)').run(
    lcscId,
    String(row.catalog_code ?? ''),
    searchText,
  );
}

export function buildPartDocumentText(part: PartMemoryRecord): string {
  const lines: string[] = [];
  lines.push(`lcsc_id: ${part.lcsc_id}`);
  if (part.mpn) lines.push(`mpn: ${part.mpn}`);
  if (part.brand) lines.push(`brand: ${part.brand}`);
  if (part.category) lines.push(`category: ${part.category}`);
  if (part.pkg) lines.push(`package: ${part.pkg}`);
  if (part.value) lines.push(`value: ${part.value}`);
  if (part.library_type && part.library_type !== 'unknown') {
    lines.push(`library_type: ${part.library_type}`);
  }
  if (part.tags.length > 0) lines.push(`tags: ${part.tags.join(', ')}`);
  if (part.summary) lines.push(`summary: ${part.summary}`);
  if (part.notes) lines.push(`notes: ${part.notes}`);
  const params = Object.entries(part.params)
    .slice(0, 12)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (params) lines.push(`params: ${params}`);
  const pins = Object.entries(part.pins)
    .slice(0, MAX_INDEXED_PINS)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (pins) lines.push(`pins: ${pins}`);
  return lines.join('\n');
}

export function tokenizeFtsQuery(query: string): string[] {
  const tokens: string[] = [];
  const raw = String(query ?? '');
  const runs = raw.match(CJK_RUN_RE) ?? [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.push(chars[0]);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
    tokens.push(run);
  }
  const ascii = normalizeForFts(raw.replace(CJK_RUN_RE, ' '));
  for (const chunk of ascii.split(/\s+/)) {
    const t = chunk.trim();
    if (t.length >= 2) tokens.push(t);
  }
  return Array.from(new Set(tokens));
}

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export function buildFtsMatchExpressions(query: string): { and: string | null; or: string | null } {
  const tokens = tokenizeFtsQuery(query);
  if (tokens.length === 0) return { and: null, or: null };
  const quoted = tokens.map(quoteFtsTerm);
  return {
    and: quoted.join(' AND '),
    or: quoted.join(' OR '),
  };
}
