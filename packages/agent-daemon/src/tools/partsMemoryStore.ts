import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  resolvePiHomeDir,
  type MemoryTrustLevel,
  type MemoryVectorQuant,
} from './toolsConfig.js';
export const LCSC_ID_RE = /^C\d{3,}$/i;
const LIBRARY_TIERS = new Set(['basic', 'preferred', 'extended', 'unknown']);
const TRUST_RANK: Record<MemoryTrustLevel, number> = { candidate: 1, verified: 2, pinned: 3 };
export type PartsLibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';
export interface PartProjectUsage {
  project: string;
  taskId: string;
  module: string;
  usedAt: number;
  /** Designators this part occupied in that module. Kept here, not in `notes`, because
   *  designators are project-scoped and `mergeProjects` replaces a project entry instead
   *  of appending to it. */
  refs?: string[];
}
export interface PartMemoryRecord {
  lcsc_id: string;
  mpn: string;
  brand: string;
  category: string;
  pkg: string;
  value: string;
  library_type: PartsLibraryTier;
  eda_device_uuid: string;
  datasheet_path: string;
  pins: Record<string, string>;
  params: Record<string, string>;
  tags: string[];
  notes: string;
  summary: string;
  projects: PartProjectUsage[];
  trust_level: MemoryTrustLevel;
  blacklisted: boolean;
  use_count: number;
  last_used_at: number;
  created_at: number;
  updated_at: number;
  content_hash: string;
}
export interface PartUpsertInput {
  lcsc_id: string;
  mpn?: string;
  brand?: string;
  category?: string;
  pkg?: string;
  value?: string;
  library_type?: string;
  eda_device_uuid?: string;
  datasheet_path?: string;
  pins?: Record<string, string>;
  params?: Record<string, string>;
  tags?: string[];
  notes?: string;
  summary?: string;
  projects?: PartProjectUsage[];
  trust_level?: MemoryTrustLevel;
  blacklisted?: boolean;
  use_count?: number;
  increment_use_count?: boolean;
  last_used_at?: number;
  allow_trust_downgrade?: boolean;
}
export interface PartUpsertResult {
  ok: boolean;
  created: boolean;
  contentChanged: boolean;
  part: PartMemoryRecord;
}
export interface PartsMemorySearchFilters {
  pkg?: string;
  basic_only?: boolean;
  verified_only?: boolean;
  include_blacklisted?: boolean;
}
export interface ListPartsFilter {
  query?: string;
  pkg?: string;
  library_type?: string;
  trust_level?: string;
  include_blacklisted?: boolean;
  offset?: number;
  limit?: number;
}
export interface PartCandidate {
  part: PartMemoryRecord;
  score: number;
}
export interface EmbeddingSpaceInfo {
  space_id: string;
  provider: string;
  model_id: string;
  dim: number;
  quant: string;
  vectors: number;
  last_used_at: number;
  created_at: number;
}
export interface PartsMemoryStats {
  memoryDir: string;
  coreDbPath: string;
  vectorDbPath: string;
  coreDbBytes: number;
  vectorDbBytes: number;
  totalBytes: number;
  totalParts: number;
  byTrust: Record<MemoryTrustLevel, number>;
  blacklisted: number;
  spaces: EmbeddingSpaceInfo[];
  activeSpaceId?: string;
  missingVectorsForActiveSpace?: number;
}
export function normalizeLcscId(raw: string): string {
  const trimmed = String(raw ?? '').trim().toUpperCase();
  if (/^\d{3,}$/.test(trimmed)) return `C${trimmed}`;
  return trimmed;
}
export function isValidLcscId(raw: string): boolean {
  return LCSC_ID_RE.test(normalizeLcscId(raw));
}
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
  const base = [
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
  ]
    .filter((s) => typeof s === 'string' && s.trim())
    .join(' ');
  const normalized = normalizeForFts(base);
  return [base, normalized, buildCjkBigrams(base)].filter(Boolean).join(' \n ');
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
/* ------------------------------------------------------------------ *
 * Content hash (semantic fields only)
 * ------------------------------------------------------------------ */
const SEMANTIC_FIELDS = [
  'lcsc_id',
  'mpn',
  'brand',
  'category',
  'pkg',
  'value',
  'library_type',
  'pins_json',
  'params_json',
  'tags_json',
  'notes',
  'summary',
] as const;
export interface SemanticHashValues {
  lcsc_id: string;
  mpn: string;
  brand: string;
  category: string;
  pkg: string;
  value: string;
  library_type: string;
  pins_json: string;
  params_json: string;
  tags_json: string;
  notes: string;
  summary: string;
}
export function computePartContentHash(values: SemanticHashValues): string {
  const hash = crypto.createHash('sha256');
  for (const field of SEMANTIC_FIELDS) {
    hash.update(field);
    hash.update('\u0001');
    hash.update(String(values[field] ?? ''));
    hash.update('\u0001');
  }
  return hash.digest('hex');
}
function stableJsonRecord(rec: Record<string, string> | undefined): string {
  if (!rec) return '{}';
  const out: Record<string, string> = {};
  for (const key of Object.keys(rec).sort()) {
    out[key] = String(rec[key] ?? '');
  }
  return JSON.stringify(out);
}
function stableJsonArray(values: string[] | undefined): string {
  if (!values) return '[]';
  return JSON.stringify(values.map((v) => String(v ?? '')));
}
function parseJsonObject(raw: unknown): Record<string, string> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        out[String(k)] = v == null ? '' : String(v);
      }
      return out;
    }
  } catch {
    // ignore malformed json
  }
  return {};
}
function parseJsonArray<T>(raw: unknown, validate: (v: unknown) => v is T): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    if (Array.isArray(parsed)) return parsed.filter(validate);
  } catch {
    // ignore malformed json
  }
  return [];
}
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}
function isProjectUsage(value: unknown): value is PartProjectUsage {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.project === 'string' && typeof rec.taskId === 'string';
}
function rowToRecord(row: Record<string, unknown>): PartMemoryRecord {
  const trust = String(row.trust_level ?? 'candidate');
  return {
    lcsc_id: String(row.lcsc_id ?? ''),
    mpn: String(row.mpn ?? ''),
    brand: String(row.brand ?? ''),
    category: String(row.category ?? ''),
    pkg: String(row.pkg ?? ''),
    value: String(row.value ?? ''),
    library_type: (LIBRARY_TIERS.has(String(row.library_type ?? 'unknown'))
      ? String(row.library_type)
      : 'unknown') as PartsLibraryTier,
    eda_device_uuid: String(row.eda_device_uuid ?? ''),
    datasheet_path: String(row.datasheet_path ?? ''),
    pins: parseJsonObject(row.pins_json),
    params: parseJsonObject(row.params_json),
    tags: parseJsonArray<string>(row.tags_json, (v): v is string => typeof v === 'string'),
    notes: String(row.notes ?? ''),
    summary: String(row.summary ?? ''),
    projects: parseJsonArray<PartProjectUsage>(row.projects_json, isProjectUsage),
    trust_level: (trust in TRUST_RANK ? trust : 'candidate') as MemoryTrustLevel,
    blacklisted: Number(row.blacklisted ?? 0) === 1,
    use_count: Number(row.use_count ?? 0),
    last_used_at: Number(row.last_used_at ?? 0),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    content_hash: String(row.content_hash ?? ''),
  };
}
function toSemanticValues(part: {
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
}): SemanticHashValues {
  return {
    lcsc_id: part.lcsc_id,
    mpn: part.mpn,
    brand: part.brand,
    category: part.category,
    pkg: part.pkg,
    value: part.value,
    library_type: part.library_type,
    pins_json: stableJsonRecord(part.pins),
    params_json: stableJsonRecord(part.params),
    tags_json: stableJsonArray(part.tags),
    notes: part.notes,
    summary: part.summary,
  };
}
const MAX_PROJECTS = 20;
const MAX_NOTES_CHARS = 2000;
const MAX_TAGS = 32;
function mergeProjects(
  existing: PartProjectUsage[],
  incoming: PartProjectUsage[] | undefined,
): PartProjectUsage[] {
  const byKey = new Map<string, PartProjectUsage>();
  for (const p of existing) {
    byKey.set(`${p.project}::${p.taskId}::${p.module}`, p);
  }
  for (const p of incoming ?? []) {
    const key = `${p.project}::${p.taskId}::${p.module}`;
    const prev = byKey.get(key);
    if (!prev || (p.usedAt ?? 0) >= (prev.usedAt ?? 0)) {
      byKey.set(key, { ...p, usedAt: Number(p.usedAt ?? Date.now()) });
    }
  }
  return Array.from(byKey.values())
    .sort((a, b) => (b.usedAt ?? 0) - (a.usedAt ?? 0))
    .slice(0, MAX_PROJECTS);
}
function mergeNotes(existing: string, incoming: string | undefined): string {
  const next = (incoming ?? '').trim();
  if (!next) return existing;
  if (!existing) return next.slice(0, MAX_NOTES_CHARS);
  if (existing.includes(next)) return existing;
  return `${existing} | ${next}`.slice(0, MAX_NOTES_CHARS);
}
function mergeTags(existing: string[], incoming: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of [...existing, ...(incoming ?? [])]) {
    const t = String(tag ?? '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}
function pickText(incoming: string | undefined, existing: string): string {
  const next = (incoming ?? '').trim();
  return next ? next : existing;
}
/* ------------------------------------------------------------------ *
 * Store
 * ------------------------------------------------------------------ */
const CORE_PRAGMAS = [
  // auto_vacuum must be set before the first table is created (and before WAL)
  'PRAGMA auto_vacuum = INCREMENTAL',
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA journal_size_limit = 16777216',
  'PRAGMA wal_autocheckpoint = 1000',
];
const CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS parts_memory (
  lcsc_id TEXT PRIMARY KEY,
  mpn TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  pkg TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  library_type TEXT NOT NULL DEFAULT 'unknown',
  eda_device_uuid TEXT NOT NULL DEFAULT '',
  datasheet_path TEXT NOT NULL DEFAULT '',
  pins_json TEXT NOT NULL DEFAULT '{}',
  params_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  projects_json TEXT NOT NULL DEFAULT '[]',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  blacklisted INTEGER NOT NULL DEFAULT 0,
  use_count INTEGER NOT NULL DEFAULT 1,
  last_used_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parts_trust ON parts_memory(trust_level);
CREATE INDEX IF NOT EXISTS idx_parts_pkg ON parts_memory(pkg);
CREATE INDEX IF NOT EXISTS idx_parts_library ON parts_memory(library_type);
CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts USING fts5(lcsc_id UNINDEXED, search_text, tokenize='unicode61');
`;
const VECTOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS embedding_spaces (
  space_id TEXT PRIMARY KEY,
  provider TEXT,
  model_id TEXT,
  dim INTEGER,
  quant TEXT,
  last_used_at INTEGER,
  created_at INTEGER
);
CREATE TABLE IF NOT EXISTS part_embeddings (
  lcsc_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  quant TEXT NOT NULL,
  scale REAL NOT NULL DEFAULT 1.0,
  vec_blob BLOB NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (lcsc_id, space_id)
);
CREATE INDEX IF NOT EXISTS idx_part_embeddings_space ON part_embeddings(space_id);
`;
function fileSizeWithSidecars(filePath: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += fs.statSync(`${filePath}${suffix}`).size;
    } catch {
      // missing sidecar is fine
    }
  }
  return total;
}
export class PartsMemoryStore {
  readonly memoryDir: string;
  readonly coreDbPath: string;
  readonly vectorDbPath: string;
  private core: DatabaseSync;
  private vectors: DatabaseSync;
  private closed = false;
  constructor(options: { memoryDir?: string } = {}) {
    this.memoryDir = options.memoryDir ?? path.join(resolvePiHomeDir(), 'memory');
    fs.mkdirSync(this.memoryDir, { recursive: true });
    this.coreDbPath = path.join(this.memoryDir, 'parts-memory.db');
    this.vectorDbPath = path.join(this.memoryDir, 'parts-vectors.db');
    this.core = new DatabaseSync(this.coreDbPath);
    this.vectors = new DatabaseSync(this.vectorDbPath);
    for (const pragma of CORE_PRAGMAS) {
      this.core.exec(pragma);
      this.vectors.exec(pragma);
    }
    this.core.exec(CORE_SCHEMA);
    this.vectors.exec(VECTOR_SCHEMA);
  }
  private assertOpen(): void {
    if (this.closed) throw new Error('PartsMemoryStore is closed');
  }
  private selectRow(lcscId: string): Record<string, unknown> | undefined {
    return this.core
      .prepare('SELECT * FROM parts_memory WHERE lcsc_id = ?')
      .get(lcscId) as Record<string, unknown> | undefined;
  }
  getPart(lcscId: string): PartMemoryRecord | null {
    this.assertOpen();
    const row = this.selectRow(normalizeLcscId(lcscId));
    return row ? rowToRecord(row) : null;
  }
  private writeFts(lcscId: string, searchText: string): void {
    this.core.prepare('DELETE FROM parts_fts WHERE lcsc_id = ?').run(lcscId);
    this.core
      .prepare('INSERT INTO parts_fts (lcsc_id, search_text) VALUES (?, ?)')
      .run(lcscId, searchText);
  }
  upsertPart(input: PartUpsertInput): PartUpsertResult {
    this.assertOpen();
    const lcscId = normalizeLcscId(input.lcsc_id);
    if (!LCSC_ID_RE.test(lcscId)) {
      throw new Error(`Invalid lcsc_id: ${input.lcsc_id}`);
    }
    const existingRow = this.selectRow(lcscId);
    const existing = existingRow ? rowToRecord(existingRow) : null;
    const now = Date.now();
    const pins: Record<string, string> = { ...(existing?.pins ?? {}) };
    for (const [k, v] of Object.entries(input.pins ?? {})) {
      const key = String(k).trim();
      if (!key) continue;
      const val = String(v ?? '').trim();
      if (val) pins[key] = val;
    }
    const params: Record<string, string> = { ...(existing?.params ?? {}) };
    for (const [k, v] of Object.entries(input.params ?? {})) {
      const key = String(k).trim();
      if (!key) continue;
      const val = String(v ?? '').trim();
      if (val) params[key] = val;
    }
    const incomingTrust = input.trust_level;
    let trustLevel: MemoryTrustLevel = existing?.trust_level ?? 'candidate';
    if (incomingTrust && incomingTrust in TRUST_RANK) {
      if (input.allow_trust_downgrade || !existing) {
        trustLevel = incomingTrust;
      } else {
        trustLevel =
          TRUST_RANK[incomingTrust] >= TRUST_RANK[existing.trust_level]
            ? incomingTrust
            : existing.trust_level;
      }
    }
    const libraryTypeRaw = (input.library_type ?? '').trim().toLowerCase();
    const libraryType: PartsLibraryTier = LIBRARY_TIERS.has(libraryTypeRaw)
      ? (libraryTypeRaw as PartsLibraryTier)
      : (existing?.library_type ?? 'unknown');
    const merged = {
      lcsc_id: lcscId,
      mpn: pickText(input.mpn, existing?.mpn ?? ''),
      brand: pickText(input.brand, existing?.brand ?? ''),
      category: pickText(input.category, existing?.category ?? ''),
      pkg: pickText(input.pkg, existing?.pkg ?? ''),
      value: pickText(input.value, existing?.value ?? ''),
      library_type: libraryType,
      eda_device_uuid: pickText(input.eda_device_uuid, existing?.eda_device_uuid ?? ''),
      datasheet_path: pickText(input.datasheet_path, existing?.datasheet_path ?? ''),
      pins,
      params,
      tags: mergeTags(existing?.tags ?? [], input.tags),
      notes: mergeNotes(existing?.notes ?? '', input.notes),
      summary: pickText(input.summary, existing?.summary ?? ''),
      projects: mergeProjects(existing?.projects ?? [], input.projects),
      trust_level: trustLevel,
      blacklisted:
        typeof input.blacklisted === 'boolean' ? input.blacklisted : (existing?.blacklisted ?? false),
      use_count:
        typeof input.use_count === 'number' && Number.isFinite(input.use_count)
          ? Math.max(0, Math.round(input.use_count))
          : (existing?.use_count ?? 0) + (input.increment_use_count ? 1 : 0),
      last_used_at:
        typeof input.last_used_at === 'number' && Number.isFinite(input.last_used_at)
          ? Math.round(input.last_used_at)
          : now,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
    const semantic = toSemanticValues(merged);
    const contentHash = computePartContentHash(semantic);
    const contentChanged = !existing || existing.content_hash !== contentHash;
    const columns = {
      lcsc_id: merged.lcsc_id,
      mpn: merged.mpn,
      brand: merged.brand,
      category: merged.category,
      pkg: merged.pkg,
      value: merged.value,
      library_type: merged.library_type,
      eda_device_uuid: merged.eda_device_uuid,
      datasheet_path: merged.datasheet_path,
      pins_json: semantic.pins_json,
      params_json: semantic.params_json,
      tags_json: semantic.tags_json,
      notes: merged.notes,
      summary: merged.summary,
      projects_json: JSON.stringify(merged.projects),
      trust_level: merged.trust_level,
      blacklisted: merged.blacklisted ? 1 : 0,
      use_count: merged.use_count,
      last_used_at: merged.last_used_at,
      created_at: merged.created_at,
      updated_at: merged.updated_at,
      content_hash: contentHash,
    };
    if (!existing) {
      const keys = Object.keys(columns);
      this.core
        .prepare(
          `INSERT INTO parts_memory (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
        )
        .run(...keys.map((k) => (columns as Record<string, unknown>)[k] as never));
      this.writeFts(lcscId, buildPartSearchText(merged));
    } else if (contentChanged) {
      const keys = Object.keys(columns).filter((k) => k !== 'lcsc_id');
      this.core
        .prepare(
          `UPDATE parts_memory SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE lcsc_id = ?`,
        )
        .run(
          ...keys.map((k) => (columns as Record<string, unknown>)[k] as never),
          lcscId as never,
        );
      this.writeFts(lcscId, buildPartSearchText(merged));
      // Derived vectors are stale once semantic content changes.
      this.vectors.prepare('DELETE FROM part_embeddings WHERE lcsc_id = ?').run(lcscId);
    } else {
      // Hot-field only update: never touch parts_fts nor derived vectors.
      // `eda_device_uuid` / `datasheet_path` are included on purpose: neither is part of
      // content_hash, so a re-ingest that only fills them in lands in this branch and
      // would otherwise be dropped silently.
      this.core
        .prepare(
          'UPDATE parts_memory SET eda_device_uuid = ?, datasheet_path = ?, projects_json = ?, trust_level = ?, blacklisted = ?, use_count = ?, last_used_at = ?, updated_at = ? WHERE lcsc_id = ?',
        )
        .run(
          columns.eda_device_uuid as never,
          columns.datasheet_path as never,
          columns.projects_json as never,
          columns.trust_level as never,
          columns.blacklisted as never,
          columns.use_count as never,
          columns.last_used_at as never,
          columns.updated_at as never,
          lcscId as never,
        );
    }
    const fresh = this.getPart(lcscId);
    if (!fresh) throw new Error(`Failed to persist part ${lcscId}`);
    return { ok: true, created: !existing, contentChanged, part: fresh };
  }
  patchPart(lcscId: string, patch: Omit<PartUpsertInput, 'lcsc_id'>): PartUpsertResult {
    return this.upsertPart({ ...patch, lcsc_id: lcscId, allow_trust_downgrade: true });
  }
  deletePart(lcscId: string): boolean {
    this.assertOpen();
    const id = normalizeLcscId(lcscId);
    const existing = this.selectRow(id);
    if (!existing) return false;
    this.core.prepare('DELETE FROM parts_memory WHERE lcsc_id = ?').run(id);
    this.core.prepare('DELETE FROM parts_fts WHERE lcsc_id = ?').run(id);
    this.vectors.prepare('DELETE FROM part_embeddings WHERE lcsc_id = ?').run(id);
    return true;
  }
  private buildFilterSql(
    filters: PartsMemorySearchFilters,
    alias: string,
  ): { sql: string; params: Array<string | number> } {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filters.include_blacklisted !== true) {
      clauses.push(`${alias}.blacklisted = 0`);
    }
    const pkg = (filters.pkg ?? '').trim().toLowerCase();
    if (pkg) {
      clauses.push(`LOWER(${alias}.pkg) LIKE ?`);
      params.push(`%${pkg}%`);
    }
    if (filters.basic_only) {
      clauses.push(`${alias}.library_type IN ('basic', 'preferred')`);
    }
    if (filters.verified_only) {
      clauses.push(`${alias}.trust_level IN ('verified', 'pinned')`);
    }
    return { sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '', params };
  }
  private listFilteredIds(filters: PartsMemorySearchFilters): Set<string> {
    const { sql, params } = this.buildFilterSql(filters, 'p');
    const rows = this.core
      .prepare(`SELECT p.lcsc_id AS id FROM parts_memory p WHERE 1=1${sql}`)
      .all(...(params as never[])) as Array<Record<string, unknown>>;
    return new Set(rows.map((r) => String(r.id)));
  }
  listParts(filter: ListPartsFilter = {}): { total: number; items: PartMemoryRecord[] } {
    this.assertOpen();
    const limit = Math.min(Math.max(1, Math.round(filter.limit ?? 50)), 500);
    const offset = Math.max(0, Math.round(filter.offset ?? 0));
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.include_blacklisted !== true) clauses.push('p.blacklisted = 0');
    const pkg = (filter.pkg ?? '').trim().toLowerCase();
    if (pkg) {
      clauses.push('LOWER(p.pkg) LIKE ?');
      params.push(`%${pkg}%`);
    }
    const libraryType = (filter.library_type ?? '').trim().toLowerCase();
    if (libraryType) {
      clauses.push('p.library_type = ?');
      params.push(libraryType);
    }
    const trustLevel = (filter.trust_level ?? '').trim().toLowerCase();
    if (trustLevel) {
      clauses.push('p.trust_level = ?');
      params.push(trustLevel);
    }
    const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(' AND ')}` : '';
    const query = (filter.query ?? '').trim();
    if (query) {
      const exprs = buildFtsMatchExpressions(query);
      if (!exprs.or) return { total: 0, items: [] };
      const run = (expr: string): { total: number; items: PartMemoryRecord[] } => {
        const countRow = this.core
          .prepare(
            `SELECT COUNT(*) AS n FROM parts_fts JOIN parts_memory p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ?${whereSql ? ` AND ${clauses.join(' AND ')}` : ''}`,
          )
          .get(expr, ...(params as never[])) as Record<string, unknown> | undefined;
        const rows = this.core
          .prepare(
            `SELECT p.*, bm25(parts_fts) AS fts_rank FROM parts_fts JOIN parts_memory p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ?${whereSql ? ` AND ${clauses.join(' AND ')}` : ''} ORDER BY fts_rank LIMIT ? OFFSET ?`,
          )
          .all(expr, ...(params as never[]), limit as never, offset as never) as Array<
          Record<string, unknown>
        >;
        return { total: Number(countRow?.n ?? 0), items: rows.map(rowToRecord) };
      };
      if (exprs.and) {
        const strict = run(exprs.and);
        if (strict.total > 0) return strict;
      }
      return run(exprs.or);
    }
    const countRow = this.core
      .prepare(`SELECT COUNT(*) AS n FROM parts_memory p${whereSql}`)
      .get(...(params as never[])) as Record<string, unknown> | undefined;
    const rows = this.core
      .prepare(
        `SELECT p.* FROM parts_memory p${whereSql} ORDER BY CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 ELSE 1 END DESC, p.use_count DESC, p.last_used_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(params as never[]), limit as never, offset as never) as Array<
      Record<string, unknown>
    >;
    return { total: Number(countRow?.n ?? 0), items: rows.map(rowToRecord) };
  }
  searchFtsCandidates(
    query: string,
    filters: PartsMemorySearchFilters = {},
    limit = 40,
  ): PartCandidate[] {
    this.assertOpen();
    const capped = Math.min(Math.max(1, Math.round(limit)), 200);
    const { sql, params } = this.buildFilterSql(filters, 'p');
    const trimmed = (query ?? '').trim();
    const exprs = buildFtsMatchExpressions(trimmed);
    if (!trimmed || !exprs.or) {
      const rows = this.core
        .prepare(
          `SELECT p.* FROM parts_memory p WHERE 1=1${sql} ORDER BY CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 ELSE 1 END DESC, p.use_count DESC, p.last_used_at DESC LIMIT ?`,
        )
        .all(...(params as never[]), capped as never) as Array<Record<string, unknown>>;
      return rows.map((row, idx) => ({
        part: rowToRecord(row),
        score: 1 / (60 + idx + 1),
      }));
    }
    const run = (expr: string): PartCandidate[] => {
      const rows = this.core
        .prepare(
          `SELECT p.*, bm25(parts_fts) AS fts_rank FROM parts_fts JOIN parts_memory p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ?${sql} ORDER BY fts_rank LIMIT ?`,
        )
        .all(expr, ...(params as never[]), capped as never) as Array<Record<string, unknown>>;
      return rows.map((row, idx) => ({
        part: rowToRecord(row),
        score: -Number(row.fts_rank ?? 0),
        rank: idx,
      })) as PartCandidate[];
    };
    if (exprs.and) {
      const strict = run(exprs.and);
      if (strict.length > 0) return strict;
    }
    return run(exprs.or);
  }
  searchVectorCandidates(
    spaceId: string,
    queryVec: ArrayLike<number>,
    filters: PartsMemorySearchFilters = {},
    limit = 40,
  ): PartCandidate[] {
    this.assertOpen();
    const capped = Math.min(Math.max(1, Math.round(limit)), 500);
    const allowed = this.listFilteredIds(filters);
    const rows = this.vectors
      .prepare(
        'SELECT lcsc_id, dim, quant, scale, vec_blob FROM part_embeddings WHERE space_id = ?',
      )
      .all(spaceId) as Array<Record<string, unknown>>;
    const scored: Array<{ id: string; score: number }> = [];
    for (const row of rows) {
      const id = String(row.lcsc_id ?? '');
      if (!id || !allowed.has(id)) continue;
      const blob = row.vec_blob as Uint8Array;
      if (!blob) continue;
      const vec = decodeVector(
        new Uint8Array(blob),
        Number(row.dim ?? 0),
        String(row.quant ?? 'fp16'),
        Number(row.scale ?? 1),
      );
      scored.push({ id, score: cosineSimilarity(queryVec, vec) });
    }
    scored.sort((a, b) => b.score - a.score);
    const out: PartCandidate[] = [];
    for (const item of scored.slice(0, capped)) {
      const part = this.getPart(item.id);
      if (part) out.push({ part, score: item.score });
    }
    return out;
  }
  saveEmbedding(
    lcscId: string,
    spaceId: string,
    vec: ArrayLike<number>,
    quant: MemoryVectorQuant,
    contentHash: string,
  ): void {
    this.assertOpen();
    const id = normalizeLcscId(lcscId);
    let blob: Uint8Array;
    let scale = 1;
    if (quant === 'int8') {
      const q = encodeInt8(vec);
      blob = q.blob;
      scale = q.scale;
    } else {
      blob = encodeFloat16(vec);
    }
    this.vectors
      .prepare(
        `INSERT INTO part_embeddings (lcsc_id, space_id, dim, quant, scale, vec_blob, content_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lcsc_id, space_id) DO UPDATE SET
           dim = excluded.dim,
           quant = excluded.quant,
           scale = excluded.scale,
           vec_blob = excluded.vec_blob,
           content_hash = excluded.content_hash,
           updated_at = excluded.updated_at`,
      )
      .run(
        id as never,
        spaceId as never,
        vec.length as never,
        quant as never,
        scale as never,
        blob as never,
        contentHash as never,
        Date.now() as never,
      );
  }
  touchSpace(
    spaceId: string,
    meta: { provider: string; modelId: string; dim: number; quant: string },
  ): void {
    this.assertOpen();
    const now = Date.now();
    this.vectors
      .prepare(
        `INSERT INTO embedding_spaces (space_id, provider, model_id, dim, quant, last_used_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(space_id) DO UPDATE SET
           provider = excluded.provider,
           model_id = excluded.model_id,
           dim = excluded.dim,
           quant = excluded.quant,
           last_used_at = excluded.last_used_at`,
      )
      .run(
        spaceId as never,
        meta.provider as never,
        meta.modelId as never,
        meta.dim as never,
        meta.quant as never,
        now as never,
        now as never,
      );
  }
  listSpaces(): EmbeddingSpaceInfo[] {
    this.assertOpen();
    const rows = this.vectors
      .prepare(
        `SELECT s.space_id, s.provider, s.model_id, s.dim, s.quant, s.last_used_at, s.created_at,
                (SELECT COUNT(*) FROM part_embeddings e WHERE e.space_id = s.space_id) AS vectors
         FROM embedding_spaces s
         ORDER BY s.last_used_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      space_id: String(row.space_id ?? ''),
      provider: String(row.provider ?? ''),
      model_id: String(row.model_id ?? ''),
      dim: Number(row.dim ?? 0),
      quant: String(row.quant ?? 'fp16'),
      vectors: Number(row.vectors ?? 0),
      last_used_at: Number(row.last_used_at ?? 0),
      created_at: Number(row.created_at ?? 0),
    }));
  }
  getMissingVectorIds(spaceId: string): string[] {
    this.assertOpen();
    const rows = this.core
      .prepare('SELECT lcsc_id, content_hash FROM parts_memory WHERE blacklisted = 0')
      .all() as Array<Record<string, unknown>>;
    const existing = new Map<string, string>();
    const vecRows = this.vectors
      .prepare('SELECT lcsc_id, content_hash FROM part_embeddings WHERE space_id = ?')
      .all(spaceId) as Array<Record<string, unknown>>;
    for (const r of vecRows) existing.set(String(r.lcsc_id), String(r.content_hash ?? ''));
    const missing: string[] = [];
    for (const row of rows) {
      const id = String(row.lcsc_id ?? '');
      const hash = String(row.content_hash ?? '');
      if (!id) continue;
      if (existing.get(id) !== hash) missing.push(id);
    }
    return missing;
  }
  countMissingVectors(spaceId: string): number {
    return this.getMissingVectorIds(spaceId).length;
  }
  pruneIdleSpaces(activeSpaceId: string, maxSpaces: number): { removed: string[]; kept: string[] } {
    this.assertOpen();
    const cap = Math.max(1, Math.round(maxSpaces));
    const spaces = this.listSpaces();
    const kept = new Set<string>();
    if (activeSpaceId) kept.add(activeSpaceId);
    for (const space of spaces) {
      if (kept.size >= cap) break;
      kept.add(space.space_id);
    }
    const removed: string[] = [];
    for (const space of spaces) {
      if (kept.has(space.space_id)) continue;
      this.vectors.prepare('DELETE FROM part_embeddings WHERE space_id = ?').run(space.space_id);
      this.vectors.prepare('DELETE FROM embedding_spaces WHERE space_id = ?').run(space.space_id);
      removed.push(space.space_id);
    }
    if (removed.length > 0) {
      this.vectors.exec('PRAGMA incremental_vacuum(200)');
    }
    return { removed, kept: Array.from(kept) };
  }
  compact(): { ok: boolean; coreDbBytes: number; vectorDbBytes: number } {
    this.assertOpen();
    try {
      this.core.prepare("INSERT INTO parts_fts(parts_fts) VALUES('optimize')").run();
    } catch {
      // FTS optimize is best-effort
    }
    this.core.exec('PRAGMA incremental_vacuum');
    this.vectors.exec('PRAGMA incremental_vacuum');
    this.core.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    this.vectors.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    return {
      ok: true,
      coreDbBytes: fileSizeWithSidecars(this.coreDbPath),
      vectorDbBytes: fileSizeWithSidecars(this.vectorDbPath),
    };
  }
  promoteProjectParts(
    project: string,
    taskId?: string,
  ): { promoted: string[] } {
    this.assertOpen();
    const rows = this.core
      .prepare(
        "SELECT lcsc_id, projects_json FROM parts_memory WHERE trust_level = 'candidate' AND blacklisted = 0",
      )
      .all() as Array<Record<string, unknown>>;
    const targetProject = project.trim().toLowerCase();
    const targetTask = (taskId ?? '').trim().toLowerCase();
    const promoted: string[] = [];
    const now = Date.now();
    for (const row of rows) {
      const id = String(row.lcsc_id ?? '');
      if (!id) continue;
      const projects = parseJsonArray<PartProjectUsage>(row.projects_json, isProjectUsage);
      const matched = projects.some((p) => {
        const pProject = String(p.project ?? '').trim().toLowerCase();
        const pTask = String(p.taskId ?? '').trim().toLowerCase();
        if (targetProject && pProject === targetProject) return true;
        if (targetTask && pTask === targetTask) return true;
        return false;
      });
      if (!matched) continue;
      this.core
        .prepare(
          "UPDATE parts_memory SET trust_level = 'verified', updated_at = ? WHERE lcsc_id = ? AND trust_level = 'candidate'",
        )
        .run(now as never, id as never);
      promoted.push(id);
    }
    return { promoted };
  }
  getStats(activeSpaceId?: string): PartsMemoryStats {
    this.assertOpen();
    const totalRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM parts_memory')
      .get() as Record<string, unknown> | undefined;
    const trustRows = this.core
      .prepare('SELECT trust_level, COUNT(*) AS n FROM parts_memory GROUP BY trust_level')
      .all() as Array<Record<string, unknown>>;
    const blackRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM parts_memory WHERE blacklisted = 1')
      .get() as Record<string, unknown> | undefined;
    const byTrust: Record<MemoryTrustLevel, number> = { candidate: 0, verified: 0, pinned: 0 };
    for (const row of trustRows) {
      const level = String(row.trust_level ?? 'candidate') as MemoryTrustLevel;
      if (level in byTrust) byTrust[level] = Number(row.n ?? 0);
    }
    const coreDbBytes = fileSizeWithSidecars(this.coreDbPath);
    const vectorDbBytes = fileSizeWithSidecars(this.vectorDbPath);
    const stats: PartsMemoryStats = {
      memoryDir: this.memoryDir,
      coreDbPath: this.coreDbPath,
      vectorDbPath: this.vectorDbPath,
      coreDbBytes,
      vectorDbBytes,
      totalBytes: coreDbBytes + vectorDbBytes,
      totalParts: Number(totalRow?.n ?? 0),
      byTrust,
      blacklisted: Number(blackRow?.n ?? 0),
      spaces: this.listSpaces(),
    };
    if (activeSpaceId) {
      stats.activeSpaceId = activeSpaceId;
      stats.missingVectorsForActiveSpace = this.countMissingVectors(activeSpaceId);
    }
    return stats;
  }
  /** Diagnostic snapshot of the anti-bloat pragmas on both live connections. */
  getPragmaSnapshot(): { core: Record<string, unknown>; vectors: Record<string, unknown> } {
    this.assertOpen();
    const names = [
      'journal_mode',
      'synchronous',
      'auto_vacuum',
      'journal_size_limit',
      'wal_autocheckpoint',
    ];
    const read = (db: DatabaseSync): Record<string, unknown> => {
      const out: Record<string, unknown> = {};
      for (const name of names) {
        const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
        out[name] = row ? row[name] : null;
      }
      return out;
    };
    return { core: read(this.core), vectors: read(this.vectors) };
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.core.close();
    } catch {
      // ignore
    }
    try {
      this.vectors.close();
    } catch {
      // ignore
    }
  }
}