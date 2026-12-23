import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from './sqliteCompat.js';
import { resolveMemoryDir,
  resolvePiHomeDir,
  type MemoryTrustLevel,
  type MemoryVectorQuant,
  type PartTrustLevel,
} from './toolsConfig.js';

export const LCSC_ID_RE = /^C\d{3,}$/i;
const LIBRARY_TIERS = new Set(['basic', 'preferred', 'extended', 'unknown']);
const TRUST_RANK: Record<PartTrustLevel, number> = {
  catalog: 0,
  candidate: 1,
  verified: 2,
  pinned: 3,
};

export type EntityVectorType = 'part_series' | 'part' | 'module' | 'lesson';
export type PartsLibraryTier = 'basic' | 'preferred' | 'extended' | 'unknown';

export const PRIVATE_PART_SQL_PREDICATE = "(trust_level <> 'catalog' OR blacklisted = 1)";

export interface DatasheetFactRecord {
  fact_id: string;
  lcsc_id: string;
  canonical_key: string;
  param_name: string;
  value_text: string;
  value_min: number | null;
  value_max: number | null;
  canonical_unit: string;
  cond_text: string;
  caveat: string;
  page_ref: string;
  quote: string;
  verified_at: number;
}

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
  trust_level: PartTrustLevel;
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
  trust_level?: PartTrustLevel;
  blacklisted?: boolean;
  use_count?: number;
  increment_use_count?: boolean;
  last_used_at?: number;
  allow_trust_downgrade?: boolean;
  /** Explicit UI patch mode: overwrite/clear editable private fields instead of additive merge. */
  replace?: boolean;
  replace_notes?: boolean;
  replace_tags?: boolean;
  replace_pins?: boolean;
  replace_params?: boolean;
}

export interface PartUpsertResult {
  ok: boolean;
  created: boolean;
  contentChanged: boolean;
  part: PartMemoryRecord;
}

export type PartsSearchScope = 'all' | 'private' | 'pinned' | 'verified' | 'candidate' | 'blacklisted';

export interface PartsMemorySearchFilters {
  scope?: PartsSearchScope;
  catalog_prefixes?: string[];
  pkg?: string;
  basic_only?: boolean;
  verified_only?: boolean;
  include_blacklisted?: boolean;
}

export interface PartCatalogEnrichment {
  catalog_code: string;
  catalog_name: string;
  series_id: string;
  stock: number | null;
  unit_price: number | null;
  description: string;
  datasheet_url: string;
  params: Record<string, string>;
  datasheet_facts: DatasheetFactRecord[];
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

export interface EntityMissingBreakdown {
  part: number;
  module: number;
  lesson: number;
  part_series: number;
  total: number;
}

export interface EmbeddingSpaceInfo {
  space_id: string;
  provider: string;
  model_id: string;
  dim: number;
  quant: string;
  vectors: number;
  part_vectors: number;
  series_vectors: number;
  module_vectors: number;
  lesson_vectors: number;
  entity_vectors: number;
  blob_bytes: number;
  missing?: EntityMissingBreakdown;
  last_used_at: number;
  created_at: number;
}

export interface UnifiedReindexBreakdownItem {
  total: number;
  done: number;
  embedded: number;
  skipped: number;
}

export interface UnifiedReindexJob {
  status: 'idle' | 'running' | 'done' | 'error';
  phase: 'idle' | 'parts' | 'modules' | 'lessons' | 'series' | 'done';
  spaceId?: string;
  total: number;
  done: number;
  embedded: number;
  skipped: number;
  breakdown: {
    part: UnifiedReindexBreakdownItem;
    module: UnifiedReindexBreakdownItem;
    lesson: UnifiedReindexBreakdownItem;
    part_series: UnifiedReindexBreakdownItem;
  };
  seriesNote?: string;
  startedAt?: number;
  finishedAt?: number;
  elapsedMs?: number;
  error?: string;
}

export interface KnowledgePackageMergeReport {
  ok: boolean;
  packPath: string;
  insertedParts: number;
  updatedParts: number;
  skippedParts: number;
  mergedPrivateParts: number;
  mergedFacts: number;
  mergedModules: number;
  mergedLessons: number;
  mergedSeries: number;
  mergedVectors: number;
  error?: string;
}

export interface ExportPrivateAssetsResult {
  ok: boolean;
  path: string;
  bytes: number;
  counts: {
    parts: number;
    attrs: number;
    facts: number;
    modules: number;
    lessons: number;
  };
  error?: string;
}

export interface RestoreSeedVectorsResult {
  ok: boolean;
  importedVectors: number;
  importedRefs: number;
  seedPath?: string;
  error?: string;
}

export interface PartsMemoryStats {
  memoryDir: string;
  coreDbPath: string;
  vectorDbPath: string;
  coreDbBytes: number;
  dbBytes: number;
  vectorDbBytes: number;
  totalBytes: number;
  totalParts: number;
  totalPrivateParts: number;
  totalCatalogParts: number;
  totalSeries: number;
  totalModules: number;
  totalLessons: number;
  byTrust: Record<MemoryTrustLevel, number>;
  blacklisted: number;
  spaces: EmbeddingSpaceInfo[];
  activeSpaceId?: string;
  configuredSpaceId?: string;
  missingVectorsForActiveSpace?: number;
  missingByEntityForActiveSpace?: EntityMissingBreakdown;
  seriesRefsCount?: number;
  catalogDbPath?: string;
  catalogDbBytes?: number;
  catalogPartsCount?: number;
  catalogSeriesCount?: number;
  missingCatalogSeriesForActiveSpace?: number;
  unifiedReindexJob?: UnifiedReindexJob;
  catalogReindexJob?: {
    status: 'idle' | 'running' | 'done' | 'error';
    spaceId?: string;
    total: number;
    done: number;
    embedded: number;
    skipped: number;
    startedAt?: number;
    finishedAt?: number;
    elapsedMs?: number;
    error?: string;
  };
}

export interface IndexableModuleRow {
  module_id: string;
  domain: string;
  title: string;
  summary: string;
  key_tradeoffs: string;
  input_rails: string[];
  output_rails: string[];
  interfaces: string[];
  core_lcsc_ids: string[];
  content_hash: string;
}

export interface IndexableLessonRow {
  lesson_id: string;
  kind: string;
  title: string;
  tags: string[];
  scenario: string;
  pitfall: string;
  remedy: string;
  body: string;
  content_hash: string;
}

export interface IndexableSeriesRow {
  series_id: string;
  catalog_code: string;
  catalog_name: string;
  display_name: string;
  official_series: string;
  rep_lcsc_id: string;
  overview_text: string;
  feature_bullets: string[];
  function_tags: string[];
  content_hash: string;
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

function isProjectUsage(value: unknown): value is PartProjectUsage {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.project === 'string' && typeof rec.taskId === 'string';
}

function rowToRecord(row: Record<string, unknown>): PartMemoryRecord {
  const trust = String(row.trust_level ?? 'catalog');
  return {
    lcsc_id: String(row.lcsc_id ?? ''),
    mpn: String(row.model ?? row.mpn ?? ''),
    brand: String(row.brand ?? ''),
    category: String(row.category || row.catalog_name || ''),
    pkg: String(row.package ?? row.pkg ?? ''),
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
    trust_level: (trust in TRUST_RANK ? trust : 'catalog') as PartTrustLevel,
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

function cleanTags(incoming: string[] | undefined): string[] {
  return mergeTags([], incoming);
}

function cleanStringRecord(incoming: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming ?? {})) {
    const key = String(k).trim();
    if (!key) continue;
    const val = String(v ?? '').trim();
    if (val) out[key] = val;
  }
  return out;
}

function pickText(incoming: string | undefined, existing: string): string {
  const next = (incoming ?? '').trim();
  return next ? next : existing;
}

/* ------------------------------------------------------------------ *
 * Unified 1-SQL Business DB Schema & 1-Vector DB Schema
 * ------------------------------------------------------------------ */
export const CORE_PRAGMAS = [
  // auto_vacuum must be set before the first table is created (and before WAL)
  'PRAGMA auto_vacuum = INCREMENTAL',
  'PRAGMA busy_timeout = 10000',
  'PRAGMA journal_mode = WAL',
  'PRAGMA synchronous = NORMAL',
  'PRAGMA journal_size_limit = 16777216',
  'PRAGMA wal_autocheckpoint = 1000',
];

export const UNIFIED_CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS parts (
  lcsc_id TEXT PRIMARY KEY,
  item_id INTEGER,
  catalog_code TEXT NOT NULL DEFAULT '',
  catalog_name TEXT NOT NULL DEFAULT '',
  catalog_name_en TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  normalized_model TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  brand_prefix TEXT NOT NULL DEFAULT '',
  official_series TEXT NOT NULL DEFAULT '',
  sub_series TEXT NOT NULL DEFAULT '',
  series_id TEXT NOT NULL DEFAULT '',
  package TEXT NOT NULL DEFAULT '',
  library_type TEXT NOT NULL DEFAULT 'unknown',
  stock INTEGER NOT NULL DEFAULT 0,
  unit_price REAL,
  description TEXT NOT NULL DEFAULT '',
  feature_bullets_json TEXT NOT NULL DEFAULT '[]',
  datasheet_url TEXT NOT NULL DEFAULT '',
  param_count INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'catalog',
  blacklisted INTEGER NOT NULL DEFAULT 0,
  eda_device_uuid TEXT NOT NULL DEFAULT '',
  has_footprint INTEGER,
  footprint_uuid TEXT NOT NULL DEFAULT '',
  datasheet_path TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  pins_json TEXT NOT NULL DEFAULT '{}',
  params_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  projects_json TEXT NOT NULL DEFAULT '[]',
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_parts_catalog ON parts(catalog_code);
CREATE INDEX IF NOT EXISTS idx_parts_cat_prefix ON parts(catalog_code, brand_prefix);
CREATE INDEX IF NOT EXISTS idx_parts_cat_series ON parts(catalog_code, official_series);
CREATE INDEX IF NOT EXISTS idx_parts_series_id ON parts(series_id);
CREATE INDEX IF NOT EXISTS idx_parts_pkg ON parts(package);
CREATE INDEX IF NOT EXISTS idx_parts_lib ON parts(library_type);
CREATE INDEX IF NOT EXISTS idx_parts_trust ON parts(trust_level);
CREATE INDEX IF NOT EXISTS idx_parts_blacklisted ON parts(blacklisted);

CREATE TABLE IF NOT EXISTS parts_attrs (
  lcsc_id TEXT NOT NULL,
  param_code TEXT NOT NULL,
  point_idx INTEGER NOT NULL DEFAULT 0,
  param_name TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  value_min REAL,
  value_max REAL,
  canonical_unit TEXT NOT NULL DEFAULT '',
  raw_unit TEXT NOT NULL DEFAULT '',
  cond_text TEXT NOT NULL DEFAULT '',
  cond_num REAL,
  cond_unit TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (lcsc_id, param_code, point_idx)
);
CREATE INDEX IF NOT EXISTS idx_parts_attrs_canon_val ON parts_attrs(canonical_key, value_min, value_max);
CREATE INDEX IF NOT EXISTS idx_parts_attrs_code_val ON parts_attrs(param_code, value_min, value_max);

CREATE TABLE IF NOT EXISTS parts_series (
  series_id TEXT PRIMARY KEY,
  catalog_code TEXT NOT NULL,
  catalog_name TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  brand_prefix TEXT NOT NULL DEFAULT '',
  official_series TEXT NOT NULL DEFAULT '',
  rep_lcsc_id TEXT NOT NULL,
  overview_text TEXT NOT NULL DEFAULT '',
  feature_bullets_json TEXT NOT NULL DEFAULT '[]',
  function_tags_json TEXT NOT NULL DEFAULT '[]',
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parts_series_cat ON parts_series(catalog_code);

CREATE TABLE IF NOT EXISTS parts_datasheet_facts (
  fact_id TEXT PRIMARY KEY,
  lcsc_id TEXT NOT NULL,
  canonical_key TEXT NOT NULL DEFAULT '',
  param_name TEXT NOT NULL DEFAULT '',
  value_text TEXT NOT NULL DEFAULT '',
  value_min REAL,
  value_max REAL,
  canonical_unit TEXT NOT NULL DEFAULT '',
  cond_text TEXT NOT NULL DEFAULT '',
  caveat TEXT NOT NULL DEFAULT '',
  page_ref TEXT NOT NULL DEFAULT '',
  quote TEXT NOT NULL DEFAULT '',
  verified_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_parts_datasheet_facts_lcsc ON parts_datasheet_facts(lcsc_id);
CREATE INDEX IF NOT EXISTS idx_parts_datasheet_facts_canon ON parts_datasheet_facts(canonical_key);

CREATE TABLE IF NOT EXISTS subcircuit_modules (
  module_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  domain TEXT NOT NULL,
  summary TEXT NOT NULL,
  key_tradeoffs TEXT NOT NULL DEFAULT '',
  input_rails TEXT NOT NULL DEFAULT '[]',
  output_rails TEXT NOT NULL DEFAULT '[]',
  interfaces TEXT NOT NULL DEFAULT '[]',
  core_lcsc_ids TEXT NOT NULL DEFAULT '[]',
  topology_hash TEXT NOT NULL,
  blueprint_json TEXT NOT NULL,
  layout_hints_json TEXT NOT NULL DEFAULT '[]',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  source_type TEXT NOT NULL DEFAULT 'local',
  source_url TEXT NOT NULL DEFAULT '',
  source_author TEXT NOT NULL DEFAULT '',
  source_license TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subcircuit_domain_trust ON subcircuit_modules(domain, trust_level);
CREATE INDEX IF NOT EXISTS idx_subcircuit_topo_hash ON subcircuit_modules(topology_hash);

CREATE TABLE IF NOT EXISTS design_lessons (
  lesson_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'pitfall',
  title TEXT NOT NULL,
  stages TEXT NOT NULL DEFAULT '["selection","validate","audit"]',
  severity TEXT NOT NULL DEFAULT 'caution',
  pinned INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  lcsc_ids TEXT NOT NULL DEFAULT '[]',
  mpn_patterns TEXT NOT NULL DEFAULT '[]',
  catalog_codes TEXT NOT NULL DEFAULT '[]',
  net_patterns TEXT NOT NULL DEFAULT '[]',
  scenario TEXT NOT NULL DEFAULT '',
  pitfall TEXT NOT NULL DEFAULT '',
  remedy TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  stale INTEGER NOT NULL DEFAULT 0,
  injected_count INTEGER NOT NULL DEFAULT 0,
  adopted_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  file_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts USING fts5(
  lcsc_id UNINDEXED,
  catalog_code UNINDEXED,
  search_text,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS parts_series_fts USING fts5(
  series_id UNINDEXED,
  catalog_code UNINDEXED,
  search_text,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS subcircuit_modules_fts USING fts5(
  module_id UNINDEXED,
  domain UNINDEXED,
  search_text,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS design_lessons_fts USING fts5(
  lesson_id UNINDEXED,
  search_text,
  tokenize='unicode61'
);
`;

const EXPORT_PRIVATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS parts (
  lcsc_id TEXT PRIMARY KEY,
  item_id INTEGER,
  catalog_code TEXT NOT NULL DEFAULT '',
  catalog_name TEXT NOT NULL DEFAULT '',
  catalog_name_en TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  normalized_model TEXT NOT NULL DEFAULT '',
  brand TEXT NOT NULL DEFAULT '',
  brand_prefix TEXT NOT NULL DEFAULT '',
  official_series TEXT NOT NULL DEFAULT '',
  sub_series TEXT NOT NULL DEFAULT '',
  series_id TEXT NOT NULL DEFAULT '',
  package TEXT NOT NULL DEFAULT '',
  library_type TEXT NOT NULL DEFAULT 'unknown',
  stock INTEGER NOT NULL DEFAULT 0,
  unit_price REAL,
  description TEXT NOT NULL DEFAULT '',
  feature_bullets_json TEXT NOT NULL DEFAULT '[]',
  datasheet_url TEXT NOT NULL DEFAULT '',
  param_count INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  fetched_at INTEGER NOT NULL DEFAULT 0,
  category TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'catalog',
  blacklisted INTEGER NOT NULL DEFAULT 0,
  eda_device_uuid TEXT NOT NULL DEFAULT '',
  has_footprint INTEGER,
  footprint_uuid TEXT NOT NULL DEFAULT '',
  datasheet_path TEXT NOT NULL DEFAULT '',
  value TEXT NOT NULL DEFAULT '',
  pins_json TEXT NOT NULL DEFAULT '{}',
  params_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  projects_json TEXT NOT NULL DEFAULT '[]',
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS parts_attrs (
  lcsc_id TEXT NOT NULL,
  param_code TEXT NOT NULL,
  point_idx INTEGER NOT NULL DEFAULT 0,
  param_name TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  value_min REAL,
  value_max REAL,
  canonical_unit TEXT NOT NULL DEFAULT '',
  raw_unit TEXT NOT NULL DEFAULT '',
  cond_text TEXT NOT NULL DEFAULT '',
  cond_num REAL,
  cond_unit TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (lcsc_id, param_code, point_idx)
);
CREATE TABLE IF NOT EXISTS parts_datasheet_facts (
  fact_id TEXT PRIMARY KEY,
  lcsc_id TEXT NOT NULL,
  canonical_key TEXT NOT NULL DEFAULT '',
  param_name TEXT NOT NULL DEFAULT '',
  value_text TEXT NOT NULL DEFAULT '',
  value_min REAL,
  value_max REAL,
  canonical_unit TEXT NOT NULL DEFAULT '',
  cond_text TEXT NOT NULL DEFAULT '',
  caveat TEXT NOT NULL DEFAULT '',
  page_ref TEXT NOT NULL DEFAULT '',
  quote TEXT NOT NULL DEFAULT '',
  verified_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subcircuit_modules (
  module_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  domain TEXT NOT NULL,
  summary TEXT NOT NULL,
  key_tradeoffs TEXT NOT NULL DEFAULT '',
  input_rails TEXT NOT NULL DEFAULT '[]',
  output_rails TEXT NOT NULL DEFAULT '[]',
  interfaces TEXT NOT NULL DEFAULT '[]',
  core_lcsc_ids TEXT NOT NULL DEFAULT '[]',
  topology_hash TEXT NOT NULL,
  blueprint_json TEXT NOT NULL,
  layout_hints_json TEXT NOT NULL DEFAULT '[]',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  source_type TEXT NOT NULL DEFAULT 'local',
  source_url TEXT NOT NULL DEFAULT '',
  source_author TEXT NOT NULL DEFAULT '',
  source_license TEXT NOT NULL DEFAULT '',
  use_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS design_lessons (
  lesson_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'pitfall',
  title TEXT NOT NULL,
  stages TEXT NOT NULL DEFAULT '["selection","validate","audit"]',
  severity TEXT NOT NULL DEFAULT 'caution',
  pinned INTEGER NOT NULL DEFAULT 0,
  tags TEXT NOT NULL DEFAULT '[]',
  lcsc_ids TEXT NOT NULL DEFAULT '[]',
  mpn_patterns TEXT NOT NULL DEFAULT '[]',
  catalog_codes TEXT NOT NULL DEFAULT '[]',
  net_patterns TEXT NOT NULL DEFAULT '[]',
  scenario TEXT NOT NULL DEFAULT '',
  pitfall TEXT NOT NULL DEFAULT '',
  remedy TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  trust_level TEXT NOT NULL DEFAULT 'candidate',
  stale INTEGER NOT NULL DEFAULT 0,
  injected_count INTEGER NOT NULL DEFAULT 0,
  adopted_count INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL,
  file_path TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// Strictly 3 tables in parts-vectors.db: embedding_spaces, entity_embeddings, series_vector_refs.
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
CREATE TABLE IF NOT EXISTS entity_embeddings (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  partition_key TEXT NOT NULL DEFAULT '',
  space_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  quant TEXT NOT NULL,
  scale REAL NOT NULL DEFAULT 1.0,
  vec_blob BLOB NOT NULL,
  content_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (entity_type, entity_id, space_id)
);
CREATE INDEX IF NOT EXISTS idx_entity_embeddings_lookup ON entity_embeddings(entity_type, space_id, partition_key);
CREATE INDEX IF NOT EXISTS idx_entity_embeddings_space ON entity_embeddings(space_id);
CREATE TABLE IF NOT EXISTS series_vector_refs (
  series_id TEXT PRIMARY KEY,
  catalog_code TEXT NOT NULL,
  catalog_name TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL,
  rep_lcsc_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_series_vector_refs_cat ON series_vector_refs(catalog_code);
CREATE INDEX IF NOT EXISTS idx_series_vector_refs_catname ON series_vector_refs(catalog_name);
`;

export interface SeriesVectorRef {
  series_id: string;
  catalog_code: string;
  catalog_name: string;
  display_name: string;
  rep_lcsc_id: string;
}

export function resolveDefaultVectorSeedPath(memoryDir: string, explicitDir: boolean): string | null {
  const localSeed = path.join(memoryDir, 'parts-vectors-seed.db');
  if (fs.existsSync(localSeed)) return localSeed;
  if (!explicitDir) {
    const envSeed = process.env.EDA_SEED_VECTOR_PATH?.trim();
    if (envSeed && fs.existsSync(envSeed)) return envSeed;
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const assetSeed = path.resolve(here, '..', '..', '..', 'agent-assets', 'memory', 'parts-vectors-seed.db');
      if (fs.existsSync(assetSeed)) return assetSeed;
    } catch {
      // ignore
    }
  }
  return null;
}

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

function listTables(db: DatabaseSync, schema = 'main'): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type IN ('table', 'view')`)
    .all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? '')));
}

function listColumns(db: DatabaseSync, table: string, schema = 'main'): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name?: string }>;
    return new Set(rows.map((r) => String(r.name ?? '')));
  } catch {
    return new Set();
  }
}

function renameWithSidecarsToBak(filePath: string): void {
  const baseBak = `${filePath}.migrated.bak`;
  const targetBase = fs.existsSync(baseBak) ? `${filePath}.${Date.now()}.migrated.bak` : baseBak;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${filePath}${suffix}`;
    if (!fs.existsSync(src)) continue;
    try {
      fs.renameSync(src, `${targetBase}${suffix}`);
    } catch {
      // ignore locked sidecars
    }
  }
}

const PARTS_COLUMNS_ALL = [
  'lcsc_id',
  'item_id',
  'catalog_code',
  'catalog_name',
  'catalog_name_en',
  'model',
  'normalized_model',
  'brand',
  'brand_prefix',
  'official_series',
  'sub_series',
  'series_id',
  'package',
  'library_type',
  'stock',
  'unit_price',
  'description',
  'feature_bullets_json',
  'datasheet_url',
  'param_count',
  'source',
  'fetched_at',
  'category',
  'trust_level',
  'blacklisted',
  'eda_device_uuid',
  'datasheet_path',
  'value',
  'pins_json',
  'params_json',
  'tags_json',
  'notes',
  'summary',
  'projects_json',
  'use_count',
  'last_used_at',
  'created_at',
  'updated_at',
  'content_hash',
] as const;

function buildSeriesFtsText(s: Record<string, unknown>): string {
  const bullets = parseJsonArray<string>(s.feature_bullets_json, (v): v is string => typeof v === 'string');
  const tags = parseJsonArray<string>(s.function_tags_json, (v): v is string => typeof v === 'string');
  return buildCompactFtsText([
    String(s.display_name ?? ''),
    String(s.official_series ?? ''),
    String(s.catalog_name ?? ''),
    String(s.overview_text ?? '').slice(0, 240),
    bullets.slice(0, 4).join(' ').slice(0, 220),
    tags.slice(0, 12).join(' '),
  ]);
}

function buildModuleFtsTextFromRow(m: Record<string, unknown>): string {
  const inRails = parseJsonArray<string>(m.input_rails, (v): v is string => typeof v === 'string');
  const outRails = parseJsonArray<string>(m.output_rails, (v): v is string => typeof v === 'string');
  const ifaces = parseJsonArray<string>(m.interfaces, (v): v is string => typeof v === 'string');
  const cores = parseJsonArray<string>(m.core_lcsc_ids, (v): v is string => typeof v === 'string');
  let compText = '';
  try {
    const bp = JSON.parse(String(m.blueprint_json ?? '{}')) as { components?: Array<{ part?: string; lcsc?: string }> };
    compText = (bp.components ?? []).map((c) => `${c.part ?? ''} ${c.lcsc ?? ''}`).join(' ');
  } catch {
    // ignore
  }
  return buildCompactFtsText([
    String(m.title ?? ''),
    String(m.domain ?? ''),
    String(m.summary ?? ''),
    String(m.key_tradeoffs ?? ''),
    inRails.join(' '),
    outRails.join(' '),
    ifaces.join(' '),
    cores.join(' '),
    compText,
  ]);
}

function buildLessonFtsTextFromRow(l: Record<string, unknown>): string {
  const tags = parseJsonArray<string>(l.tags, (v): v is string => typeof v === 'string');
  const lcscIds = parseJsonArray<string>(l.lcsc_ids, (v): v is string => typeof v === 'string');
  const mpnPats = parseJsonArray<string>(l.mpn_patterns, (v): v is string => typeof v === 'string');
  const netPats = parseJsonArray<string>(l.net_patterns, (v): v is string => typeof v === 'string');
  return buildCompactFtsText([
    String(l.lesson_id ?? ''),
    String(l.title ?? ''),
    tags.join(' '),
    String(l.scenario ?? ''),
    String(l.pitfall ?? ''),
    String(l.remedy ?? ''),
    String(l.body ?? ''),
    lcscIds.join(' '),
    mpnPats.join(' '),
    netPats.join(' '),
  ]);
}

const MODULE_TRUST_RANK: Record<string, number> = {
  candidate: 1,
  community_verified: 2,
  verified: 3,
  board_proven: 4,
};

/**
 * Diff-merge a knowledge package SQLite DB (supporting BOTH new unified `parts`/`parts_attrs`/`parts_series`/
 * `parts_datasheet_facts`/`subcircuit_modules`/`design_lessons` AND legacy `lcsc_parts`/`lcsc_attrs`/`lcsc_series`/
 * `parts_memory`/`lcsc_datasheet_facts`) into `coreDb` (and optionally merge matching vectors into `vectorDb`).
 */
export function mergeBusinessDatabase(
  coreDb: DatabaseSync,
  packDbPath: string,
  vectorDb?: DatabaseSync,
): KnowledgePackageMergeReport {
  const report: KnowledgePackageMergeReport = {
    ok: false,
    packPath: packDbPath,
    insertedParts: 0,
    updatedParts: 0,
    skippedParts: 0,
    mergedPrivateParts: 0,
    mergedFacts: 0,
    mergedModules: 0,
    mergedLessons: 0,
    mergedSeries: 0,
    mergedVectors: 0,
  };

  if (!packDbPath || !fs.existsSync(packDbPath)) {
    report.error = `找不到参数包文件: ${packDbPath}`;
    return report;
  }

  const escaped = packDbPath.replace(/'/g, "''");
  let hasVectorTables = false;

  try {
    coreDb.exec(`ATTACH DATABASE '${escaped}' AS pack`);
    try {
      const packTables = listTables(coreDb, 'pack');
      hasVectorTables =
        packTables.has('entity_embeddings') ||
        packTables.has('embedding_spaces') ||
        packTables.has('series_vector_refs') ||
        packTables.has('part_embeddings');

      const touchedPartIds = new Set<string>();
      const touchedSeriesIds = new Set<string>();

      const selectLocalPart = coreDb.prepare('SELECT * FROM main.parts WHERE lcsc_id = ?');
      const insertPartStmt = coreDb.prepare(
        `INSERT INTO main.parts (${PARTS_COLUMNS_ALL.join(', ')}) VALUES (${PARTS_COLUMNS_ALL.map(() => '?').join(', ')})`,
      );
      const updatePublicStmt = coreDb.prepare(
        `UPDATE main.parts SET
          item_id = COALESCE(?, item_id),
          catalog_code = CASE WHEN ? <> '' THEN ? ELSE catalog_code END,
          catalog_name = CASE WHEN ? <> '' THEN ? ELSE catalog_name END,
          catalog_name_en = CASE WHEN ? <> '' THEN ? ELSE catalog_name_en END,
          model = CASE WHEN ? <> '' THEN ? ELSE model END,
          normalized_model = CASE WHEN ? <> '' THEN ? ELSE normalized_model END,
          brand = CASE WHEN ? <> '' THEN ? ELSE brand END,
          brand_prefix = CASE WHEN ? <> '' THEN ? ELSE brand_prefix END,
          official_series = CASE WHEN ? <> '' THEN ? ELSE official_series END,
          sub_series = CASE WHEN ? <> '' THEN ? ELSE sub_series END,
          series_id = CASE WHEN ? <> '' THEN ? ELSE series_id END,
          package = CASE WHEN ? <> '' THEN ? ELSE package END,
          library_type = CASE WHEN ? <> 'unknown' THEN ? ELSE library_type END,
          stock = ?,
          unit_price = COALESCE(?, unit_price),
          description = CASE WHEN ? <> '' THEN ? ELSE description END,
          feature_bullets_json = CASE WHEN ? <> '[]' THEN ? ELSE feature_bullets_json END,
          datasheet_url = CASE WHEN ? <> '' THEN ? ELSE datasheet_url END,
          param_count = ?,
          source = CASE WHEN ? <> '' THEN ? ELSE source END,
          fetched_at = ?
        WHERE lcsc_id = ?`,
      );
      const updatePrivateStmt = coreDb.prepare(
        `UPDATE main.parts SET
          model = CASE WHEN model = '' AND ? <> '' THEN ? ELSE model END,
          brand = CASE WHEN brand = '' AND ? <> '' THEN ? ELSE brand END,
          package = CASE WHEN package = '' AND ? <> '' THEN ? ELSE package END,
          library_type = CASE WHEN library_type = 'unknown' AND ? <> 'unknown' THEN ? ELSE library_type END,
          category = ?,
          trust_level = ?,
          blacklisted = ?,
          eda_device_uuid = ?,
          datasheet_path = ?,
          value = ?,
          pins_json = ?,
          params_json = ?,
          tags_json = ?,
          notes = ?,
          summary = ?,
          projects_json = ?,
          use_count = ?,
          last_used_at = ?,
          created_at = ?,
          updated_at = ?,
          content_hash = ?
        WHERE lcsc_id = ?`,
      );

      const packAttrsTable = packTables.has('parts_attrs')
        ? 'parts_attrs'
        : packTables.has('lcsc_attrs')
          ? 'lcsc_attrs'
          : null;
      const delLocalAttrsStmt = coreDb.prepare('DELETE FROM main.parts_attrs WHERE lcsc_id = ?');
      const copyAttrsStmt = packAttrsTable
        ? coreDb.prepare(
            `INSERT OR REPLACE INTO main.parts_attrs (
              lcsc_id, param_code, point_idx, param_name, canonical_key,
              value_text, value_min, value_max, canonical_unit, raw_unit,
              cond_text, cond_num, cond_unit
            ) SELECT
              lcsc_id, param_code, point_idx, param_name, canonical_key,
              value_text, value_min, value_max, canonical_unit, raw_unit,
              cond_text, cond_num, cond_unit
            FROM pack.${packAttrsTable} WHERE lcsc_id = ?`,
          )
        : null;
      const hasPackAttrsStmt = packAttrsTable
        ? coreDb.prepare(`SELECT 1 AS hit FROM pack.${packAttrsTable} WHERE lcsc_id = ? LIMIT 1`)
        : null;

      coreDb.exec('BEGIN');
      try {
        const partSourceTables: Array<{ name: string; legacyMemory: boolean }> = [];
        if (packTables.has('parts')) partSourceTables.push({ name: 'parts', legacyMemory: false });
        if (packTables.has('lcsc_parts')) partSourceTables.push({ name: 'lcsc_parts', legacyMemory: false });
        if (packTables.has('parts_memory')) partSourceTables.push({ name: 'parts_memory', legacyMemory: true });

        const now = Date.now();
        for (const srcInfo of partSourceTables) {
          const srcRows = coreDb
            .prepare(`SELECT * FROM pack.${srcInfo.name}`)
            .all() as Array<Record<string, unknown>>;

          for (const raw of srcRows) {
            const lcscId = normalizeLcscId(String(raw.lcsc_id ?? ''));
            if (!lcscId) continue;

            const rawCatalogCode = String(raw.catalog_code ?? '');
            const rawFetchedAt = Number(raw.fetched_at ?? 0);
            const rawParamCount = Number(raw.param_count ?? 0);
            const incHasPublic = !srcInfo.legacyMemory && (
              rawCatalogCode !== '' || rawFetchedAt > 0 || rawParamCount > 0
            );

            const rawTrustStr = String(raw.trust_level ?? (srcInfo.legacyMemory ? 'candidate' : 'catalog'));
            const incTrust: PartTrustLevel =
              rawTrustStr in TRUST_RANK ? (rawTrustStr as PartTrustLevel) : (srcInfo.legacyMemory ? 'candidate' : 'catalog');
            const incBlacklisted = Number(raw.blacklisted ?? 0) === 1;
            const incNotes = String(raw.notes ?? '').trim();
            const incSummary = String(raw.summary ?? '').trim();
            const incEdaUuid = String(raw.eda_device_uuid ?? '').trim();
            const incDsPath = String(raw.datasheet_path ?? '').trim();
            const incValue = String(raw.value ?? '').trim();
            const incCategory = String(raw.category ?? '').trim();
            const incPins = parseJsonObject(raw.pins_json);
            const incParams = parseJsonObject(raw.params_json);
            const incTags = parseJsonArray<string>(raw.tags_json, (v): v is string => typeof v === 'string');
            const incProjects = parseJsonArray<PartProjectUsage>(raw.projects_json, isProjectUsage);
            const incUseCount = Number(raw.use_count ?? 0);
            const incLastUsed = Number(raw.last_used_at ?? 0);
            const incCreated = Number(raw.created_at ?? 0);
            const incUpdated = Number(raw.updated_at ?? 0);
            const incModel = String(raw.model ?? raw.mpn ?? '');
            const incPkg = String(raw.package ?? raw.pkg ?? '');
            const incBrand = String(raw.brand ?? '');
            const incLibRaw = String(raw.library_type ?? 'unknown').toLowerCase();
            const incLib: PartsLibraryTier = LIBRARY_TIERS.has(incLibRaw)
              ? (incLibRaw as PartsLibraryTier)
              : 'unknown';

            const incHasPrivate =
              incTrust !== 'catalog' ||
              incBlacklisted ||
              Boolean(incNotes) ||
              Boolean(incSummary) ||
              Boolean(incEdaUuid) ||
              Boolean(incDsPath) ||
              Boolean(incValue) ||
              incTags.length > 0 ||
              Object.keys(incPins).length > 0 ||
              Object.keys(incParams).length > 0 ||
              incProjects.length > 0;

            const local = selectLocalPart.get(lcscId) as Record<string, unknown> | undefined;

            if (!local) {
              const semHash = incHasPrivate
                ? String(raw.content_hash || '') ||
                  computePartContentHash(
                    toSemanticValues({
                      lcsc_id: lcscId,
                      mpn: incModel,
                      brand: incBrand,
                      category: incCategory || String(raw.catalog_name ?? ''),
                      pkg: incPkg,
                      value: incValue,
                      library_type: incLib,
                      pins: incPins,
                      params: incParams,
                      tags: incTags,
                      notes: incNotes,
                      summary: incSummary,
                    }),
                  )
                : '';
              insertPartStmt.run(
                lcscId,
                raw.item_id == null ? null : Number(raw.item_id),
                rawCatalogCode,
                String(raw.catalog_name ?? ''),
                String(raw.catalog_name_en ?? ''),
                incModel,
                String(raw.normalized_model ?? ''),
                incBrand,
                String(raw.brand_prefix ?? ''),
                String(raw.official_series ?? ''),
                String(raw.sub_series ?? ''),
                String(raw.series_id ?? ''),
                incPkg,
                incLib,
                Number(raw.stock ?? 0),
                raw.unit_price == null ? null : Number(raw.unit_price),
                String(raw.description ?? ''),
                String(raw.feature_bullets_json ?? '[]'),
                String(raw.datasheet_url ?? ''),
                rawParamCount,
                String(raw.source ?? (srcInfo.legacyMemory ? 'private' : '')),
                rawFetchedAt,
                incCategory,
                incTrust,
                incBlacklisted ? 1 : 0,
                incEdaUuid,
                incDsPath,
                incValue,
                stableJsonRecord(incPins),
                stableJsonRecord(incParams),
                stableJsonArray(incTags),
                incNotes,
                incSummary,
                JSON.stringify(incProjects),
                incUseCount,
                incLastUsed,
                incCreated || (incHasPrivate ? now : 0),
                incUpdated || (incHasPrivate ? now : 0),
                semHash,
              );
              if (copyAttrsStmt && hasPackAttrsStmt?.get(lcscId)) {
                copyAttrsStmt.run(lcscId);
              }
              report.insertedParts += 1;
              if (incHasPrivate) report.mergedPrivateParts += 1;
              touchedPartIds.add(lcscId);
              continue;
            }

            let changedPublic = false;
            let changedPrivate = false;

            const localFetched = Number(local.fetched_at ?? 0);
            const localParamCount = Number(local.param_count ?? 0);
            const localCatalogCode = String(local.catalog_code ?? '');

            if (
              incHasPublic &&
              (rawFetchedAt > localFetched ||
                rawParamCount > localParamCount ||
                (!localCatalogCode && Boolean(rawCatalogCode)))
            ) {
              const catName = String(raw.catalog_name ?? '');
              const catNameEn = String(raw.catalog_name_en ?? '');
              const normModel = String(raw.normalized_model ?? '');
              const brandPrefix = String(raw.brand_prefix ?? '');
              const officialSeries = String(raw.official_series ?? '');
              const subSeries = String(raw.sub_series ?? '');
              const seriesId = String(raw.series_id ?? '');
              const desc = String(raw.description ?? '');
              const bulletsJson = String(raw.feature_bullets_json ?? '[]');
              const dsUrl = String(raw.datasheet_url ?? '');
              const srcStr = String(raw.source ?? '');
              updatePublicStmt.run(
                raw.item_id == null ? null : Number(raw.item_id),
                rawCatalogCode,
                rawCatalogCode,
                catName,
                catName,
                catNameEn,
                catNameEn,
                incModel,
                incModel,
                normModel,
                normModel,
                incBrand,
                incBrand,
                brandPrefix,
                brandPrefix,
                officialSeries,
                officialSeries,
                subSeries,
                subSeries,
                seriesId,
                seriesId,
                incPkg,
                incPkg,
                incLib,
                incLib,
                Number(raw.stock ?? local.stock ?? 0),
                raw.unit_price == null ? null : Number(raw.unit_price),
                desc,
                desc,
                bulletsJson,
                bulletsJson,
                dsUrl,
                dsUrl,
                Math.max(rawParamCount, localParamCount),
                srcStr,
                srcStr,
                Math.max(rawFetchedAt, localFetched),
                lcscId,
              );
              if (copyAttrsStmt && hasPackAttrsStmt?.get(lcscId)) {
                delLocalAttrsStmt.run(lcscId);
                copyAttrsStmt.run(lcscId);
              }
              changedPublic = true;
              report.updatedParts += 1;
              touchedPartIds.add(lcscId);
            }

            // NEVER clobber private overlay from a public catalog pack; only merge when incoming row carries private overlay.
            if (incHasPrivate) {
              const localRec = rowToRecord(local);
              const incNewer = incUpdated > localRec.updated_at;
              const nextTrust: PartTrustLevel =
                TRUST_RANK[incTrust] > TRUST_RANK[localRec.trust_level] ? incTrust : localRec.trust_level;
              const nextBlacklisted =
                localRec.trust_level === 'catalog' && !localRec.blacklisted
                  ? incBlacklisted
                  : localRec.blacklisted || incBlacklisted;
              const nextCategory = incNewer ? pickText(incCategory, localRec.category) : (localRec.category || incCategory);
              const nextEdaUuid = incNewer ? pickText(incEdaUuid, localRec.eda_device_uuid) : (localRec.eda_device_uuid || incEdaUuid);
              const nextDsPath = incNewer ? pickText(incDsPath, localRec.datasheet_path) : (localRec.datasheet_path || incDsPath);
              const nextValue = incNewer ? pickText(incValue, localRec.value) : (localRec.value || incValue);
              const nextSummary = incNewer ? pickText(incSummary, localRec.summary) : (localRec.summary || incSummary);
              const nextNotes = mergeNotes(localRec.notes, incNotes);
              const nextTags = mergeTags(localRec.tags, incTags);
              const nextPins = incNewer ? { ...localRec.pins, ...incPins } : { ...incPins, ...localRec.pins };
              const nextParams = incNewer ? { ...localRec.params, ...incParams } : { ...incParams, ...localRec.params };
              const nextProjects = mergeProjects(localRec.projects, incProjects);
              const nextUseCount = Math.max(localRec.use_count, incUseCount);
              const nextLastUsed = Math.max(localRec.last_used_at, incLastUsed);
              const nextCreated =
                localRec.created_at > 0 && incCreated > 0
                  ? Math.min(localRec.created_at, incCreated)
                  : localRec.created_at || incCreated || now;
              const nextUpdated = Math.max(localRec.updated_at, incUpdated, now);

              const nextSem = toSemanticValues({
                lcsc_id: lcscId,
                mpn: localRec.mpn || incModel,
                brand: localRec.brand || incBrand,
                category: nextCategory || String(local.catalog_name ?? ''),
                pkg: localRec.pkg || incPkg,
                value: nextValue,
                library_type: localRec.library_type !== 'unknown' ? localRec.library_type : incLib,
                pins: nextPins,
                params: nextParams,
                tags: nextTags,
                notes: nextNotes,
                summary: nextSummary,
              });
              const nextHash = computePartContentHash(nextSem);

              const privateDiffers =
                nextTrust !== localRec.trust_level ||
                nextBlacklisted !== localRec.blacklisted ||
                nextEdaUuid !== localRec.eda_device_uuid ||
                nextDsPath !== localRec.datasheet_path ||
                nextValue !== localRec.value ||
                nextSummary !== localRec.summary ||
                nextNotes !== localRec.notes ||
                nextSem.tags_json !== stableJsonArray(localRec.tags) ||
                nextSem.pins_json !== stableJsonRecord(localRec.pins) ||
                nextSem.params_json !== stableJsonRecord(localRec.params) ||
                JSON.stringify(nextProjects) !== JSON.stringify(localRec.projects) ||
                nextUseCount !== localRec.use_count ||
                nextHash !== localRec.content_hash;

              if (privateDiffers) {
                updatePrivateStmt.run(
                  incModel,
                  incModel,
                  incBrand,
                  incBrand,
                  incPkg,
                  incPkg,
                  incLib,
                  incLib,
                  nextCategory,
                  nextTrust,
                  nextBlacklisted ? 1 : 0,
                  nextEdaUuid,
                  nextDsPath,
                  nextValue,
                  nextSem.pins_json,
                  nextSem.params_json,
                  nextSem.tags_json,
                  nextNotes,
                  nextSummary,
                  JSON.stringify(nextProjects),
                  nextUseCount,
                  nextLastUsed,
                  nextCreated,
                  nextUpdated,
                  nextHash,
                  lcscId,
                );
                changedPrivate = true;
                report.mergedPrivateParts += 1;
                touchedPartIds.add(lcscId);
              }
            }

            if (!changedPublic && !changedPrivate) {
              report.skippedParts += 1;
            }
          }
        }

        // B. Merge datasheet facts (unified parts_datasheet_facts and/or legacy lcsc_datasheet_facts)
        const factTables = ['parts_datasheet_facts', 'lcsc_datasheet_facts'].filter((t) => packTables.has(t));
        const upsertFactStmt = coreDb.prepare(
          `INSERT INTO main.parts_datasheet_facts (
            fact_id, lcsc_id, canonical_key, param_name, value_text,
            value_min, value_max, canonical_unit, cond_text, caveat,
            page_ref, quote, verified_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(fact_id) DO UPDATE SET
            value_text = excluded.value_text,
            value_min = excluded.value_min,
            value_max = excluded.value_max,
            canonical_unit = excluded.canonical_unit,
            cond_text = excluded.cond_text,
            caveat = excluded.caveat,
            page_ref = excluded.page_ref,
            quote = excluded.quote,
            verified_at = excluded.verified_at
          WHERE excluded.verified_at > main.parts_datasheet_facts.verified_at`,
        );
        for (const ft of factTables) {
          const rows = coreDb.prepare(`SELECT * FROM pack.${ft}`).all() as Array<Record<string, unknown>>;
          for (const f of rows) {
            const res = upsertFactStmt.run(
              String(f.fact_id ?? ''),
              normalizeLcscId(String(f.lcsc_id ?? '')),
              String(f.canonical_key ?? ''),
              String(f.param_name ?? ''),
              String(f.value_text ?? ''),
              f.value_min == null ? null : Number(f.value_min),
              f.value_max == null ? null : Number(f.value_max),
              String(f.canonical_unit ?? ''),
              String(f.cond_text ?? ''),
              String(f.caveat ?? ''),
              String(f.page_ref ?? ''),
              String(f.quote ?? ''),
              Number(f.verified_at ?? now),
            );
            report.mergedFacts += Number(res.changes ?? 0);
          }
        }

        // C. Merge subcircuit_modules
        if (packTables.has('subcircuit_modules')) {
          const modRows = coreDb
            .prepare('SELECT * FROM pack.subcircuit_modules')
            .all() as Array<Record<string, unknown>>;
          const selLocalMod = coreDb.prepare('SELECT * FROM main.subcircuit_modules WHERE module_id = ?');
          const upsertMod = coreDb.prepare(
            `INSERT INTO main.subcircuit_modules (
              module_id, title, domain, summary, key_tradeoffs,
              input_rails, output_rails, interfaces, core_lcsc_ids,
              topology_hash, blueprint_json, layout_hints_json,
              trust_level, source_type, source_url, source_author, source_license,
              use_count, content_hash, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(module_id) DO UPDATE SET
              title = excluded.title,
              domain = excluded.domain,
              summary = excluded.summary,
              key_tradeoffs = excluded.key_tradeoffs,
              input_rails = excluded.input_rails,
              output_rails = excluded.output_rails,
              interfaces = excluded.interfaces,
              core_lcsc_ids = excluded.core_lcsc_ids,
              topology_hash = excluded.topology_hash,
              blueprint_json = excluded.blueprint_json,
              layout_hints_json = CASE WHEN excluded.layout_hints_json <> '[]' THEN excluded.layout_hints_json ELSE main.subcircuit_modules.layout_hints_json END,
              trust_level = excluded.trust_level,
              source_url = CASE WHEN excluded.source_url <> '' THEN excluded.source_url ELSE main.subcircuit_modules.source_url END,
              source_author = CASE WHEN excluded.source_author <> '' THEN excluded.source_author ELSE main.subcircuit_modules.source_author END,
              source_license = CASE WHEN excluded.source_license <> '' THEN excluded.source_license ELSE main.subcircuit_modules.source_license END,
              use_count = MAX(main.subcircuit_modules.use_count, excluded.use_count),
              content_hash = excluded.content_hash,
              updated_at = excluded.updated_at`,
          );
          const delModFts = coreDb.prepare('DELETE FROM main.subcircuit_modules_fts WHERE module_id = ?');
          const insModFts = coreDb.prepare(
            'INSERT INTO main.subcircuit_modules_fts (module_id, domain, search_text) VALUES (?, ?, ?)',
          );
          for (const m of modRows) {
            const modId = String(m.module_id ?? '');
            if (!modId) continue;
            const localMod = selLocalMod.get(modId) as Record<string, unknown> | undefined;
            const incUpdated = Number(m.updated_at ?? now);
            const localUpdated = Number(localMod?.updated_at ?? 0);
            if (localMod && incUpdated <= localUpdated) continue;
            const localTrust = String(localMod?.trust_level ?? 'candidate');
            const incTrust = String(m.trust_level ?? 'candidate');
            const finalTrust =
              (MODULE_TRUST_RANK[incTrust] ?? 1) >= (MODULE_TRUST_RANK[localTrust] ?? 1)
                ? incTrust
                : localTrust;
            upsertMod.run(
              modId,
              String(m.title ?? ''),
              String(m.domain ?? 'other'),
              String(m.summary ?? ''),
              String(m.key_tradeoffs ?? ''),
              String(m.input_rails ?? '[]'),
              String(m.output_rails ?? '[]'),
              String(m.interfaces ?? '[]'),
              String(m.core_lcsc_ids ?? '[]'),
              String(m.topology_hash ?? ''),
              String(m.blueprint_json ?? '{}'),
              String(m.layout_hints_json ?? '[]'),
              finalTrust,
              String(m.source_type ?? 'local'),
              String(m.source_url ?? ''),
              String(m.source_author ?? ''),
              String(m.source_license ?? ''),
              Number(m.use_count ?? 0),
              String(m.content_hash ?? ''),
              Number(m.created_at ?? now),
              incUpdated,
            );
            delModFts.run(modId);
            insModFts.run(modId, String(m.domain ?? 'other'), buildModuleFtsTextFromRow(m));
            report.mergedModules += 1;
          }
        }

        // D. Merge design_lessons
        if (packTables.has('design_lessons')) {
          const lessonRows = coreDb
            .prepare('SELECT * FROM pack.design_lessons')
            .all() as Array<Record<string, unknown>>;
          const selLocalLesson = coreDb.prepare('SELECT updated_at FROM main.design_lessons WHERE lesson_id = ?');
          const upsertLesson = coreDb.prepare(
            `INSERT INTO main.design_lessons (
              lesson_id, kind, title, stages, severity, pinned, tags,
              lcsc_ids, mpn_patterns, catalog_codes, net_patterns,
              scenario, pitfall, remedy, body, trust_level, stale,
              injected_count, adopted_count, content_hash, file_path, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(lesson_id) DO UPDATE SET
              kind = excluded.kind,
              title = excluded.title,
              stages = excluded.stages,
              severity = excluded.severity,
              pinned = excluded.pinned,
              tags = excluded.tags,
              lcsc_ids = excluded.lcsc_ids,
              mpn_patterns = excluded.mpn_patterns,
              catalog_codes = excluded.catalog_codes,
              net_patterns = excluded.net_patterns,
              scenario = excluded.scenario,
              pitfall = excluded.pitfall,
              remedy = excluded.remedy,
              body = excluded.body,
              trust_level = excluded.trust_level,
              stale = excluded.stale,
              injected_count = MAX(main.design_lessons.injected_count, excluded.injected_count),
              adopted_count = MAX(main.design_lessons.adopted_count, excluded.adopted_count),
              content_hash = excluded.content_hash,
              updated_at = excluded.updated_at`,
          );
          const delLessonFts = coreDb.prepare('DELETE FROM main.design_lessons_fts WHERE lesson_id = ?');
          const insLessonFts = coreDb.prepare(
            'INSERT INTO main.design_lessons_fts (lesson_id, search_text) VALUES (?, ?)',
          );
          for (const l of lessonRows) {
            const lid = String(l.lesson_id ?? '');
            if (!lid) continue;
            const localLesson = selLocalLesson.get(lid) as { updated_at?: number } | undefined;
            const incUpdated = Number(l.updated_at ?? now);
            if (localLesson && incUpdated <= Number(localLesson.updated_at ?? 0)) continue;
            upsertLesson.run(
              lid,
              String(l.kind ?? 'pitfall'),
              String(l.title ?? lid),
              String(l.stages ?? '["selection","validate","audit"]'),
              String(l.severity ?? 'caution'),
              Number(l.pinned ?? 0),
              String(l.tags ?? '[]'),
              String(l.lcsc_ids ?? '[]'),
              String(l.mpn_patterns ?? '[]'),
              String(l.catalog_codes ?? '[]'),
              String(l.net_patterns ?? '[]'),
              String(l.scenario ?? ''),
              String(l.pitfall ?? ''),
              String(l.remedy ?? ''),
              String(l.body ?? ''),
              String(l.trust_level ?? 'candidate'),
              Number(l.stale ?? 0),
              Number(l.injected_count ?? 0),
              Number(l.adopted_count ?? 0),
              String(l.content_hash ?? ''),
              String(l.file_path ?? ''),
              Number(l.created_at ?? now),
              incUpdated,
            );
            delLessonFts.run(lid);
            insLessonFts.run(lid, buildLessonFtsTextFromRow(l));
            report.mergedLessons += 1;
          }
        }

        // E. Merge parts_series (unified parts_series or legacy lcsc_series)
        const seriesSourceTable = packTables.has('parts_series')
          ? 'parts_series'
          : packTables.has('lcsc_series')
            ? 'lcsc_series'
            : null;
        if (seriesSourceTable) {
          const seriesRows = coreDb
            .prepare(`SELECT * FROM pack.${seriesSourceTable}`)
            .all() as Array<Record<string, unknown>>;
          const selLocalSeries = coreDb.prepare(
            'SELECT updated_at, overview_text FROM main.parts_series WHERE series_id = ?',
          );
          const upsertSeries = coreDb.prepare(
            `INSERT INTO main.parts_series (
              series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
              rep_lcsc_id, overview_text, feature_bullets_json, function_tags_json, content_hash, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(series_id) DO UPDATE SET
              catalog_name = CASE WHEN excluded.catalog_name <> '' THEN excluded.catalog_name ELSE main.parts_series.catalog_name END,
              display_name = CASE WHEN excluded.display_name <> '' THEN excluded.display_name ELSE main.parts_series.display_name END,
              brand_prefix = CASE WHEN excluded.brand_prefix <> '' THEN excluded.brand_prefix ELSE main.parts_series.brand_prefix END,
              official_series = CASE WHEN excluded.official_series <> '' THEN excluded.official_series ELSE main.parts_series.official_series END,
              rep_lcsc_id = CASE WHEN excluded.rep_lcsc_id <> '' THEN excluded.rep_lcsc_id ELSE main.parts_series.rep_lcsc_id END,
              overview_text = CASE WHEN length(excluded.overview_text) >= length(main.parts_series.overview_text) THEN excluded.overview_text ELSE main.parts_series.overview_text END,
              feature_bullets_json = CASE WHEN length(excluded.feature_bullets_json) >= length(main.parts_series.feature_bullets_json) THEN excluded.feature_bullets_json ELSE main.parts_series.feature_bullets_json END,
              function_tags_json = CASE WHEN length(excluded.function_tags_json) >= length(main.parts_series.function_tags_json) THEN excluded.function_tags_json ELSE main.parts_series.function_tags_json END,
              content_hash = excluded.content_hash,
              updated_at = MAX(main.parts_series.updated_at, excluded.updated_at)`,
          );
          for (const s of seriesRows) {
            const sid = String(s.series_id ?? '');
            if (!sid) continue;
            const localS = selLocalSeries.get(sid) as
              | { updated_at?: number; overview_text?: string }
              | undefined;
            const incUpdated = Number(s.updated_at ?? now);
            const incOverview = String(s.overview_text ?? '');
            if (
              localS &&
              incUpdated <= Number(localS.updated_at ?? 0) &&
              incOverview.length <= String(localS.overview_text ?? '').length
            ) {
              continue;
            }
            upsertSeries.run(
              sid,
              String(s.catalog_code ?? ''),
              String(s.catalog_name ?? ''),
              String(s.display_name ?? ''),
              String(s.brand_prefix ?? ''),
              String(s.official_series ?? ''),
              normalizeLcscId(String(s.rep_lcsc_id ?? '')),
              incOverview,
              String(s.feature_bullets_json ?? '[]'),
              String(s.function_tags_json ?? '[]'),
              String(s.content_hash ?? ''),
              incUpdated,
            );
            report.mergedSeries += 1;
            touchedSeriesIds.add(sid);
          }
        }

        // F. Incremental FTS refresh for touched parts and series
        for (const lcscId of touchedPartIds) {
          refreshPartFtsRow(coreDb, lcscId);
        }
        if (touchedSeriesIds.size > 0) {
          const selSeries = coreDb.prepare('SELECT * FROM main.parts_series WHERE series_id = ?');
          const delSeriesFts = coreDb.prepare('DELETE FROM main.parts_series_fts WHERE series_id = ?');
          const insSeriesFts = coreDb.prepare(
            'INSERT INTO main.parts_series_fts (series_id, catalog_code, search_text) VALUES (?, ?, ?)',
          );
          for (const sid of touchedSeriesIds) {
            const row = selSeries.get(sid) as Record<string, unknown> | undefined;
            delSeriesFts.run(sid);
            if (row) {
              insSeriesFts.run(sid, String(row.catalog_code ?? ''), buildSeriesFtsText(row));
            }
          }
        }

        coreDb.exec('COMMIT');
      } catch (err) {
        try {
          coreDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    } finally {
      try {
        coreDb.exec('DETACH DATABASE pack');
      } catch {
        // ignore
      }
    }

    // G. Optional vector merge if package contains embedding tables and vectorDb handle is available
    if (hasVectorTables && vectorDb) {
      vectorDb.exec(`ATTACH DATABASE '${escaped}' AS pack_vec`);
      try {
        const vecTables = listTables(vectorDb, 'pack_vec');
        vectorDb.exec('BEGIN');
        try {
          if (vecTables.has('embedding_spaces')) {
            vectorDb.exec(
              `INSERT OR IGNORE INTO embedding_spaces (space_id, provider, model_id, dim, quant, last_used_at, created_at)
               SELECT space_id, provider, model_id, dim, quant, last_used_at, created_at FROM pack_vec.embedding_spaces`,
            );
          }
          if (vecTables.has('entity_embeddings')) {
            const res = vectorDb
              .prepare(
                `INSERT OR IGNORE INTO entity_embeddings (
                  entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
                ) SELECT
                  entity_type, entity_id, COALESCE(partition_key, ''), space_id, dim, quant, COALESCE(scale, 1.0), vec_blob, COALESCE(content_hash, ''), COALESCE(updated_at, 0)
                FROM pack_vec.entity_embeddings`,
              )
              .run();
            report.mergedVectors += Number(res.changes ?? 0);
          }
          if (vecTables.has('part_embeddings')) {
            const res = vectorDb
              .prepare(
                `INSERT OR IGNORE INTO entity_embeddings (
                  entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
                ) SELECT
                  'part', lcsc_id, '', space_id, dim, quant, COALESCE(scale, 1.0), vec_blob, COALESCE(content_hash, ''), COALESCE(updated_at, 0)
                FROM pack_vec.part_embeddings`,
              )
              .run();
            report.mergedVectors += Number(res.changes ?? 0);
          }
          if (vecTables.has('series_vector_refs')) {
            vectorDb.exec(
              `INSERT OR IGNORE INTO series_vector_refs (series_id, catalog_code, catalog_name, display_name, rep_lcsc_id, updated_at)
               SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id, updated_at FROM pack_vec.series_vector_refs`,
            );
          }
          vectorDb.exec('COMMIT');
        } catch (err) {
          try {
            vectorDb.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw err;
        }
      } finally {
        try {
          vectorDb.exec('DETACH DATABASE pack_vec');
        } catch {
          // ignore
        }
      }
    }

    // 大事务合并后自动截断 WAL，避免导入 60~500MB 参数包后 -wal 翻倍长期占盘
    try {
      if (
        report.insertedParts +
          report.updatedParts +
          report.mergedPrivateParts +
          report.mergedFacts +
          report.mergedModules +
          report.mergedLessons +
          report.mergedSeries >
        0
      ) {
        coreDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      }
    } catch {
      // best-effort WAL truncate (e.g. if another reader holds a snapshot)
    }
    if (report.mergedVectors > 0 && vectorDb) {
      try {
        vectorDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // best-effort
      }
    }

    report.ok = true;
    return report;
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    return report;
  }
}

/**
 * Idempotent schema initialization + legacy migration on `parts-memory.db`:
 * 1. Ensures unified `parts`, `parts_attrs`, `parts_series`, `parts_datasheet_facts`,
 *    `subcircuit_modules`, `design_lessons`, `parts_fts` (3-col), `parts_series_fts`, etc.
 * 2. Migrates legacy in-DB `parts_memory` / `lcsc_datasheet_facts` / `lcsc_parts` / `lcsc_attrs` / `lcsc_series`
 *    into unified tables and drops legacy tables.
 * 3. Rebuilds legacy 2-column `parts_fts` (missing `catalog_code`) into 3-column unified `parts_fts`.
 * 4. If legacy sibling `lcsc-catalog.db` exists alongside `parts-memory.db`, merges it via
 *    `mergeBusinessDatabase` and renames it (+ `-wal`/`-shm`) to `.migrated.bak`.
 */
export function ensureUnifiedCoreSchemaAndMigrate(
  coreDb: DatabaseSync,
  options: { coreDbPath?: string; memoryDir?: string; vectorDb?: DatabaseSync } = {},
): void {
  const existingTablesBefore = listTables(coreDb, 'main');

  // If an old 2-column parts_fts exists (lacking catalog_code), drop it BEFORE executing UNIFIED_CORE_SCHEMA
  let needFullPartsFtsRebuild = false;
  if (existingTablesBefore.has('parts_fts')) {
    const ftsCols = listColumns(coreDb, 'parts_fts', 'main');
    if (!ftsCols.has('catalog_code')) {
      coreDb.exec('DROP TABLE IF EXISTS parts_fts');
      needFullPartsFtsRebuild = true;
    }
  }

  coreDb.exec(UNIFIED_CORE_SCHEMA);

  const partCols = listColumns(coreDb, 'parts', 'main');
  const partAdditions: Array<[string, string]> = [
    ['has_footprint', 'INTEGER'],
    ['footprint_uuid', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of partAdditions) {
    if (partCols.size > 0 && !partCols.has(col)) {
      coreDb.exec(`ALTER TABLE parts ADD COLUMN ${col} ${def}`);
    }
  }
  coreDb.exec('CREATE INDEX IF NOT EXISTS idx_parts_has_fp ON parts(has_footprint)');

  // Ensure newer design_lessons columns exist on pre-existing DBs
  const lessonCols = listColumns(coreDb, 'design_lessons', 'main');
  const lessonAdditions: Array<[string, string]> = [
    ['kind', "TEXT NOT NULL DEFAULT 'pitfall'"],
    ['pinned', 'INTEGER NOT NULL DEFAULT 0'],
    ['tags', "TEXT NOT NULL DEFAULT '[]'"],
    ['body', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [col, def] of lessonAdditions) {
    if (lessonCols.size > 0 && !lessonCols.has(col)) {
      coreDb.exec(`ALTER TABLE design_lessons ADD COLUMN ${col} ${def}`);
    }
  }

  const tables = listTables(coreDb, 'main');

  // 1. Migrate legacy `parts_memory` -> `parts`
  if (tables.has('parts_memory')) {
    const legacyRows = coreDb
      .prepare('SELECT * FROM parts_memory')
      .all() as Array<Record<string, unknown>>;
    const touched: string[] = [];
    coreDb.exec('BEGIN');
    try {
      const upsert = coreDb.prepare(
        `INSERT INTO parts (
          lcsc_id, model, brand, category, package, value, library_type,
          source, fetched_at, eda_device_uuid, datasheet_path,
          pins_json, params_json, tags_json, notes, summary, projects_json,
          trust_level, blacklisted, use_count, last_used_at, created_at, updated_at, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'private', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(lcsc_id) DO UPDATE SET
          model = CASE WHEN parts.model = '' THEN excluded.model ELSE parts.model END,
          brand = CASE WHEN parts.brand = '' THEN excluded.brand ELSE parts.brand END,
          category = CASE WHEN parts.category = '' THEN excluded.category ELSE parts.category END,
          package = CASE WHEN parts.package = '' THEN excluded.package ELSE parts.package END,
          value = CASE WHEN parts.value = '' THEN excluded.value ELSE parts.value END,
          library_type = CASE WHEN parts.library_type = 'unknown' THEN excluded.library_type ELSE parts.library_type END,
          eda_device_uuid = CASE WHEN parts.eda_device_uuid = '' THEN excluded.eda_device_uuid ELSE parts.eda_device_uuid END,
          datasheet_path = CASE WHEN parts.datasheet_path = '' THEN excluded.datasheet_path ELSE parts.datasheet_path END,
          pins_json = CASE WHEN parts.pins_json = '{}' THEN excluded.pins_json ELSE parts.pins_json END,
          params_json = CASE WHEN parts.params_json = '{}' THEN excluded.params_json ELSE parts.params_json END,
          tags_json = CASE WHEN parts.tags_json = '[]' THEN excluded.tags_json ELSE parts.tags_json END,
          notes = CASE WHEN parts.notes = '' THEN excluded.notes ELSE parts.notes END,
          summary = CASE WHEN parts.summary = '' THEN excluded.summary ELSE parts.summary END,
          projects_json = CASE WHEN parts.projects_json = '[]' THEN excluded.projects_json ELSE parts.projects_json END,
          trust_level = CASE WHEN parts.trust_level = 'catalog' THEN excluded.trust_level ELSE parts.trust_level END,
          blacklisted = MAX(parts.blacklisted, excluded.blacklisted),
          use_count = MAX(parts.use_count, excluded.use_count),
          last_used_at = MAX(parts.last_used_at, excluded.last_used_at),
          created_at = CASE WHEN parts.created_at = 0 THEN excluded.created_at ELSE MIN(parts.created_at, excluded.created_at) END,
          updated_at = MAX(parts.updated_at, excluded.updated_at),
          content_hash = CASE WHEN parts.content_hash = '' THEN excluded.content_hash ELSE parts.content_hash END`,
      );
      for (const r of legacyRows) {
        const id = normalizeLcscId(String(r.lcsc_id ?? ''));
        if (!id) continue;
        const trust = String(r.trust_level ?? 'candidate');
        upsert.run(
          id,
          String(r.mpn ?? ''),
          String(r.brand ?? ''),
          String(r.category ?? ''),
          String(r.pkg ?? ''),
          String(r.value ?? ''),
          String(r.library_type ?? 'unknown'),
          String(r.eda_device_uuid ?? ''),
          String(r.datasheet_path ?? ''),
          String(r.pins_json ?? '{}'),
          String(r.params_json ?? '{}'),
          String(r.tags_json ?? '[]'),
          String(r.notes ?? ''),
          String(r.summary ?? ''),
          String(r.projects_json ?? '[]'),
          trust in TRUST_RANK ? trust : 'candidate',
          Number(r.blacklisted ?? 0),
          Number(r.use_count ?? 1),
          Number(r.last_used_at ?? 0),
          Number(r.created_at ?? 0),
          Number(r.updated_at ?? 0),
          String(r.content_hash ?? ''),
        );
        touched.push(id);
      }
      coreDb.exec('DROP TABLE IF EXISTS parts_memory');
      for (const id of touched) {
        refreshPartFtsRow(coreDb, id);
      }
      coreDb.exec('COMMIT');
    } catch (err) {
      try {
        coreDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  // 2. Migrate legacy `lcsc_datasheet_facts` -> `parts_datasheet_facts`
  if (tables.has('lcsc_datasheet_facts')) {
    coreDb.exec('BEGIN');
    try {
      coreDb.exec(
        `INSERT OR IGNORE INTO parts_datasheet_facts (
          fact_id, lcsc_id, canonical_key, param_name, value_text,
          value_min, value_max, canonical_unit, cond_text, caveat,
          page_ref, quote, verified_at
        ) SELECT
          fact_id, lcsc_id, canonical_key, param_name, value_text,
          value_min, value_max, canonical_unit, cond_text, caveat,
          page_ref, quote, verified_at
        FROM lcsc_datasheet_facts`,
      );
      coreDb.exec('DROP TABLE IF EXISTS lcsc_datasheet_facts');
      coreDb.exec('COMMIT');
    } catch (err) {
      try {
        coreDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  // 3. Migrate legacy in-DB `lcsc_parts` / `lcsc_attrs` / `lcsc_series` if present
  if (tables.has('lcsc_parts')) {
    coreDb.exec('BEGIN');
    try {
      coreDb.exec(
        `INSERT OR IGNORE INTO parts (
          lcsc_id, item_id, catalog_code, catalog_name, catalog_name_en,
          model, normalized_model, brand, brand_prefix, official_series, sub_series, series_id,
          package, library_type, stock, unit_price, description, feature_bullets_json,
          datasheet_url, param_count, source, fetched_at
        ) SELECT
          lcsc_id, item_id, catalog_code, catalog_name, catalog_name_en,
          model, normalized_model, brand, brand_prefix, official_series, sub_series, series_id,
          package, library_type, stock, unit_price, description, feature_bullets_json,
          datasheet_url, param_count, source, fetched_at
        FROM lcsc_parts`,
      );
      if (tables.has('lcsc_attrs')) {
        coreDb.exec(
          `INSERT OR IGNORE INTO parts_attrs (
            lcsc_id, param_code, point_idx, param_name, canonical_key,
            value_text, value_min, value_max, canonical_unit, raw_unit,
            cond_text, cond_num, cond_unit
          ) SELECT
            lcsc_id, param_code, point_idx, param_name, canonical_key,
            value_text, value_min, value_max, canonical_unit, raw_unit,
            cond_text, cond_num, cond_unit
          FROM lcsc_attrs`,
        );
      }
      if (tables.has('lcsc_series')) {
        coreDb.exec(
          `INSERT OR IGNORE INTO parts_series (
            series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
            rep_lcsc_id, overview_text, feature_bullets_json, function_tags_json, content_hash, updated_at
          ) SELECT
            series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
            rep_lcsc_id, overview_text, feature_bullets_json, function_tags_json, content_hash, updated_at
          FROM lcsc_series`,
        );
      }
      coreDb.exec('DROP TABLE IF EXISTS lcsc_parts');
      coreDb.exec('DROP TABLE IF EXISTS lcsc_attrs');
      coreDb.exec('DROP TABLE IF EXISTS lcsc_series');
      coreDb.exec('DROP TABLE IF EXISTS lcsc_parts_fts');
      coreDb.exec('DROP TABLE IF EXISTS lcsc_series_fts');
      needFullPartsFtsRebuild = true;
      coreDb.exec('COMMIT');
    } catch (err) {
      try {
        coreDb.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  // 4. Rebuild unified 3-column parts_fts if schema upgraded
  if (needFullPartsFtsRebuild) {
    const ids = coreDb.prepare('SELECT lcsc_id FROM parts').all() as Array<{ lcsc_id?: string }>;
    if (ids.length > 0) {
      coreDb.exec('BEGIN');
      try {
        for (const r of ids) {
          if (r.lcsc_id) refreshPartFtsRow(coreDb, String(r.lcsc_id));
        }
        coreDb.exec('COMMIT');
      } catch (err) {
        try {
          coreDb.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }
  }

  // 5. Auto-migrate sibling legacy `lcsc-catalog.db` when opening `parts-memory.db`
  // Always derive sibling lookup directory from `path.dirname(path.resolve(coreDbPath))` when `coreDbPath` is given
  // so opening a custom/temp DB can NEVER cross-migrate a different directory's `lcsc-catalog.db`.
  const coreDbPath = options.coreDbPath
    ? path.resolve(options.coreDbPath)
    : options.memoryDir
      ? path.join(path.resolve(options.memoryDir), 'parts-memory.db')
      : undefined;
  const siblingDir = coreDbPath ? path.dirname(coreDbPath) : undefined;
  if (siblingDir && coreDbPath && path.basename(coreDbPath).toLowerCase() === 'parts-memory.db') {
    const legacyCatalogPath = path.join(siblingDir, 'lcsc-catalog.db');
    if (
      fs.existsSync(legacyCatalogPath) &&
      path.resolve(legacyCatalogPath) !== coreDbPath
    ) {
      const report = mergeBusinessDatabase(coreDb, legacyCatalogPath, options.vectorDb);
      if (report.ok) {
        renameWithSidecarsToBak(legacyCatalogPath);
      }
    }
  }
}

export class PartsMemoryStore {
  readonly memoryDir: string;
  readonly coreDbPath: string;
  readonly vectorDbPath: string;
  private core: DatabaseSync;
  private vectors: DatabaseSync;
  private closed = false;
  private readonly explicitDir: boolean;
  private readonly configuredSeedPath?: string;

  constructor(options: { memoryDir?: string; seedVectorPath?: string; seedVectors?: boolean } = {}) {
    this.explicitDir = Boolean(options.memoryDir);
    this.configuredSeedPath = options.seedVectorPath;
    this.memoryDir = options.memoryDir ?? resolveMemoryDir();
    fs.mkdirSync(this.memoryDir, { recursive: true });
    this.coreDbPath = path.join(this.memoryDir, 'parts-memory.db');
    this.vectorDbPath = path.join(this.memoryDir, 'parts-vectors.db');
    this.core = new DatabaseSync(this.coreDbPath);
    this.vectors = new DatabaseSync(this.vectorDbPath);
    for (const pragma of CORE_PRAGMAS) {
      this.core.exec(pragma);
      this.vectors.exec(pragma);
    }

    // Initialize vector DB first (strictly 3 tables + migrate legacy part_embeddings)
    this.vectors.exec(VECTOR_SCHEMA);
    this.migrateLegacyVectorTables();

    // Initialize unified business DB + migrate legacy parts_memory / lcsc_datasheet_facts / lcsc-catalog.db
    ensureUnifiedCoreSchemaAndMigrate(this.core, {
      coreDbPath: this.coreDbPath,
      memoryDir: this.memoryDir,
      vectorDb: this.vectors,
    });

    // Respect PRAGMA user_version = 1 suppression flag when user intentionally pruned spaces
    if (options.seedVectors !== false && !this.isSeedAutoImportSuppressed()) {
      const seedPath =
        options.seedVectorPath ?? resolveDefaultVectorSeedPath(this.memoryDir, this.explicitDir);
      if (seedPath && fs.existsSync(seedPath) && path.resolve(seedPath) !== path.resolve(this.vectorDbPath)) {
        this.importSeedVectorsIfMissing(seedPath);
      }
    }
  }

  private migrateLegacyVectorTables(): void {
    const vecTables = listTables(this.vectors, 'main');
    if (vecTables.has('part_embeddings')) {
      this.vectors.exec('BEGIN');
      try {
        this.vectors.exec(
          `INSERT OR IGNORE INTO entity_embeddings (
            entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
          ) SELECT
            'part', lcsc_id, '', space_id, dim, quant, COALESCE(scale, 1.0), vec_blob, COALESCE(content_hash, ''), COALESCE(updated_at, 0)
          FROM part_embeddings`,
        );
        this.vectors.exec('DROP INDEX IF EXISTS idx_part_embeddings_space');
        this.vectors.exec('DROP TABLE IF EXISTS part_embeddings');
        this.vectors.exec('COMMIT');
      } catch (err) {
        try {
          this.vectors.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }
  }

  private isSeedAutoImportSuppressed(): boolean {
    try {
      const row = this.vectors.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      return Number(row?.user_version ?? 0) === 1;
    } catch {
      return false;
    }
  }

  private setSeedAutoImportSuppressed(suppressed: boolean): void {
    try {
      this.vectors.exec(`PRAGMA user_version = ${suppressed ? 1 : 0}`);
    } catch {
      // ignore
    }
  }

  /**
   * 启动时按需从轻量种子向量库（parts-vectors-seed.db，仅含不可逆向量 + series 名称/C 编号指针）
   * 增量导入缺失的 part_series 向量（支持老用户库在种子升级时自动增量吸收新系列），
   * 全程 INSERT OR IGNORE，绝不覆盖用户已有的私有实体向量或自定义空间向量。
   */
  importSeedVectorsIfMissing(
    seedDbPath: string,
    opts: { force?: boolean } = {},
  ): { importedVectors: number; importedRefs: number } {
    this.assertOpen();
    const existingRefs = Number(
      (this.vectors.prepare('SELECT COUNT(*) AS c FROM series_vector_refs').get() as { c?: number })?.c ?? 0,
    );

    const escaped = seedDbPath.replace(/'/g, "''");
    try {
      this.vectors.exec(`ATTACH DATABASE '${escaped}' AS seed_vec`);
      try {
        const seedRefs = Number(
          (this.vectors.prepare('SELECT COUNT(*) AS c FROM seed_vec.series_vector_refs').get() as { c?: number })?.c ?? 0,
        );
        if (seedRefs === 0) return { importedVectors: 0, importedRefs: 0 };

        if (!opts.force && existingRefs >= seedRefs) {
          const missingRef = this.vectors
            .prepare(
              `SELECT 1 AS m FROM seed_vec.series_vector_refs s
               WHERE NOT EXISTS (SELECT 1 FROM series_vector_refs l WHERE l.series_id = s.series_id)
               LIMIT 1`,
            )
            .get();
          const missingSpace = this.vectors
            .prepare(
              `SELECT 1 AS m FROM seed_vec.embedding_spaces s
               WHERE NOT EXISTS (SELECT 1 FROM embedding_spaces l WHERE l.space_id = s.space_id)
               LIMIT 1`,
            )
            .get();
          if (!missingRef && !missingSpace) return { importedVectors: 0, importedRefs: 0 };
        }

        this.vectors.exec('BEGIN');
        this.vectors.exec(
          `INSERT OR IGNORE INTO embedding_spaces (space_id, provider, model_id, dim, quant, last_used_at, created_at)
           SELECT space_id, provider, model_id, dim, quant, last_used_at, created_at FROM seed_vec.embedding_spaces`,
        );
        const vecRes = this.vectors
          .prepare(
            `INSERT OR IGNORE INTO entity_embeddings
             (entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at)
             SELECT entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
             FROM seed_vec.entity_embeddings`,
          )
          .run();
        const refRes = this.vectors
          .prepare(
            `INSERT OR IGNORE INTO series_vector_refs
             (series_id, catalog_code, catalog_name, display_name, rep_lcsc_id, updated_at)
             SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id, updated_at
             FROM seed_vec.series_vector_refs`,
          )
          .run();
        this.vectors.exec('COMMIT');
        return {
          importedVectors: Number(vecRes.changes ?? 0),
          importedRefs: Number(refRes.changes ?? 0),
        };
      } catch (err) {
        try {
          this.vectors.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      } finally {
        try {
          this.vectors.exec('DETACH DATABASE seed_vec');
        } catch {
          // ignore
        }
      }
    } catch {
      return { importedVectors: 0, importedRefs: 0 };
    }
  }

  /** 显式恢复默认种子向量空间（清除用户清理标记并重新增量导入缺失的种子向量）。 */
  restoreSeedVectors(explicitSeedPath?: string): RestoreSeedVectorsResult {
    this.assertOpen();
    const seedPath =
      explicitSeedPath ??
      this.configuredSeedPath ??
      resolveDefaultVectorSeedPath(this.memoryDir, this.explicitDir) ??
      resolveDefaultVectorSeedPath(this.memoryDir, false);
    if (!seedPath || !fs.existsSync(seedPath)) {
      return {
        ok: false,
        importedVectors: 0,
        importedRefs: 0,
        error: '未找到默认种子向量文件 parts-vectors-seed.db',
      };
    }
    this.setSeedAutoImportSuppressed(false);
    const res = this.importSeedVectorsIfMissing(seedPath, { force: true });
    return {
      ok: true,
      importedVectors: res.importedVectors,
      importedRefs: res.importedRefs,
      seedPath,
    };
  }

  /** 事务式 Diff-Merge 知识包（兼容新统一表与老 lcsc_parts/lcsc_attrs/lcsc_series 表，绝不覆盖私有资产）。 */
  mergeKnowledgePackage(packDbPath: string): KnowledgePackageMergeReport {
    this.assertOpen();
    if (
      path.resolve(packDbPath) === path.resolve(this.coreDbPath) ||
      path.resolve(packDbPath) === path.resolve(this.vectorDbPath)
    ) {
      return {
        ok: false,
        packPath: packDbPath,
        insertedParts: 0,
        updatedParts: 0,
        skippedParts: 0,
        mergedPrivateParts: 0,
        mergedFacts: 0,
        mergedModules: 0,
        mergedLessons: 0,
        mergedSeries: 0,
        mergedVectors: 0,
        error: '不能将当前运行中的数据库自身作为参数包合并',
      };
    }
    return mergeBusinessDatabase(this.core, packDbPath, this.vectors);
  }

  /** 导出精简私有资产备份（仅含私有/拉黑物料、对应参数、手册留档事实、子电路模组与经验卡，标准统一 Schema）。 */
  exportPrivateAssets(outDbPath: string): ExportPrivateAssetsResult {
    this.assertOpen();
    const targetPath = path.resolve(outDbPath);
    if (targetPath === path.resolve(this.coreDbPath) || targetPath === path.resolve(this.vectorDbPath)) {
      return {
        ok: false,
        path: targetPath,
        bytes: 0,
        counts: { parts: 0, attrs: 0, facts: 0, modules: 0, lessons: 0 },
        error: '导出路径不能覆盖当前运行中的数据库',
      };
    }

    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      for (const suffix of ['', '-wal', '-shm']) {
        const p = `${targetPath}${suffix}`;
        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      }

      const outDb = new DatabaseSync(targetPath);
      const counts = { parts: 0, attrs: 0, facts: 0, modules: 0, lessons: 0 };
      try {
        outDb.exec('PRAGMA journal_mode = DELETE');
        outDb.exec('PRAGMA synchronous = NORMAL');
        outDb.exec(EXPORT_PRIVATE_SCHEMA);

        const privParts = this.core
          .prepare(`SELECT * FROM parts WHERE ${PRIVATE_PART_SQL_PREDICATE}`)
          .all() as Array<Record<string, unknown>>;
        const privIds: string[] = [];

        outDb.exec('BEGIN');
        try {
          const insPart = outDb.prepare(
            `INSERT INTO parts (${PARTS_COLUMNS_ALL.join(', ')}) VALUES (${PARTS_COLUMNS_ALL.map(() => '?').join(', ')})`,
          );
          for (const row of privParts) {
            const id = String(row.lcsc_id ?? '');
            if (!id) continue;
            privIds.push(id);
            insPart.run(...PARTS_COLUMNS_ALL.map((col) => (row[col] === undefined ? null : (row[col] as never))));
            counts.parts += 1;
          }

          if (privIds.length > 0) {
            const selAttrs = this.core.prepare('SELECT * FROM parts_attrs WHERE lcsc_id = ?');
            const insAttr = outDb.prepare(
              `INSERT INTO parts_attrs (
                lcsc_id, param_code, point_idx, param_name, canonical_key,
                value_text, value_min, value_max, canonical_unit, raw_unit,
                cond_text, cond_num, cond_unit
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const id of privIds) {
              const attrs = selAttrs.all(id) as Array<Record<string, unknown>>;
              for (const a of attrs) {
                insAttr.run(
                  String(a.lcsc_id),
                  String(a.param_code),
                  Number(a.point_idx ?? 0),
                  String(a.param_name ?? ''),
                  String(a.canonical_key ?? ''),
                  String(a.value_text ?? ''),
                  a.value_min == null ? null : Number(a.value_min),
                  a.value_max == null ? null : Number(a.value_max),
                  String(a.canonical_unit ?? ''),
                  String(a.raw_unit ?? ''),
                  String(a.cond_text ?? ''),
                  a.cond_num == null ? null : Number(a.cond_num),
                  String(a.cond_unit ?? ''),
                );
                counts.attrs += 1;
              }
            }
          }

          const facts = this.core
            .prepare('SELECT * FROM parts_datasheet_facts')
            .all() as Array<Record<string, unknown>>;
          const insFact = outDb.prepare(
            `INSERT INTO parts_datasheet_facts (
              fact_id, lcsc_id, canonical_key, param_name, value_text,
              value_min, value_max, canonical_unit, cond_text, caveat,
              page_ref, quote, verified_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const f of facts) {
            insFact.run(
              String(f.fact_id),
              String(f.lcsc_id),
              String(f.canonical_key ?? ''),
              String(f.param_name ?? ''),
              String(f.value_text ?? ''),
              f.value_min == null ? null : Number(f.value_min),
              f.value_max == null ? null : Number(f.value_max),
              String(f.canonical_unit ?? ''),
              String(f.cond_text ?? ''),
              String(f.caveat ?? ''),
              String(f.page_ref ?? ''),
              String(f.quote ?? ''),
              Number(f.verified_at ?? 0),
            );
            counts.facts += 1;
          }

          const modules = this.core
            .prepare('SELECT * FROM subcircuit_modules')
            .all() as Array<Record<string, unknown>>;
          const insMod = outDb.prepare(
            `INSERT INTO subcircuit_modules (
              module_id, title, domain, summary, key_tradeoffs,
              input_rails, output_rails, interfaces, core_lcsc_ids,
              topology_hash, blueprint_json, layout_hints_json,
              trust_level, source_type, source_url, source_author, source_license,
              use_count, content_hash, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const m of modules) {
            insMod.run(
              String(m.module_id),
              String(m.title ?? ''),
              String(m.domain ?? 'other'),
              String(m.summary ?? ''),
              String(m.key_tradeoffs ?? ''),
              String(m.input_rails ?? '[]'),
              String(m.output_rails ?? '[]'),
              String(m.interfaces ?? '[]'),
              String(m.core_lcsc_ids ?? '[]'),
              String(m.topology_hash ?? ''),
              String(m.blueprint_json ?? '{}'),
              String(m.layout_hints_json ?? '[]'),
              String(m.trust_level ?? 'candidate'),
              String(m.source_type ?? 'local'),
              String(m.source_url ?? ''),
              String(m.source_author ?? ''),
              String(m.source_license ?? ''),
              Number(m.use_count ?? 0),
              String(m.content_hash ?? ''),
              Number(m.created_at ?? 0),
              Number(m.updated_at ?? 0),
            );
            counts.modules += 1;
          }

          const lessons = this.core
            .prepare('SELECT * FROM design_lessons')
            .all() as Array<Record<string, unknown>>;
          const insLesson = outDb.prepare(
            `INSERT INTO design_lessons (
              lesson_id, kind, title, stages, severity, pinned, tags,
              lcsc_ids, mpn_patterns, catalog_codes, net_patterns,
              scenario, pitfall, remedy, body, trust_level, stale,
              injected_count, adopted_count, content_hash, file_path, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          );
          for (const l of lessons) {
            insLesson.run(
              String(l.lesson_id),
              String(l.kind ?? 'pitfall'),
              String(l.title ?? ''),
              String(l.stages ?? '[]'),
              String(l.severity ?? 'caution'),
              Number(l.pinned ?? 0),
              String(l.tags ?? '[]'),
              String(l.lcsc_ids ?? '[]'),
              String(l.mpn_patterns ?? '[]'),
              String(l.catalog_codes ?? '[]'),
              String(l.net_patterns ?? '[]'),
              String(l.scenario ?? ''),
              String(l.pitfall ?? ''),
              String(l.remedy ?? ''),
              String(l.body ?? ''),
              String(l.trust_level ?? 'candidate'),
              Number(l.stale ?? 0),
              Number(l.injected_count ?? 0),
              Number(l.adopted_count ?? 0),
              String(l.content_hash ?? ''),
              String(l.file_path ?? ''),
              Number(l.created_at ?? 0),
              Number(l.updated_at ?? 0),
            );
            counts.lessons += 1;
          }

          outDb.exec('COMMIT');
        } catch (err) {
          try {
            outDb.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw err;
        }
        outDb.exec('VACUUM');
      } finally {
        outDb.close();
      }

      const bytes = fs.statSync(targetPath).size;
      return { ok: true, path: targetPath, bytes, counts };
    } catch (err) {
      return {
        ok: false,
        path: targetPath,
        bytes: 0,
        counts: { parts: 0, attrs: 0, facts: 0, modules: 0, lessons: 0 },
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error('PartsMemoryStore is closed');
  }

  private selectRawRow(lcscId: string): Record<string, unknown> | undefined {
    return this.core
      .prepare('SELECT * FROM parts WHERE lcsc_id = ?')
      .get(lcscId) as Record<string, unknown> | undefined;
  }

  getPart(lcscId: string, opts: { includeCatalog?: boolean } = {}): PartMemoryRecord | null {
    this.assertOpen();
    const row = this.selectRawRow(normalizeLcscId(lcscId));
    if (!row) return null;
    const rec = rowToRecord(row);
    if (!opts.includeCatalog && rec.trust_level === 'catalog' && !rec.blacklisted) {
      return null;
    }
    return rec;
  }

  upsertPart(input: PartUpsertInput): PartUpsertResult {
    this.assertOpen();
    const lcscId = normalizeLcscId(input.lcsc_id);
    if (!LCSC_ID_RE.test(lcscId)) {
      throw new Error(`Invalid lcsc_id: ${input.lcsc_id}`);
    }
    const existingRow = this.selectRawRow(lcscId);
    const existing = existingRow ? rowToRecord(existingRow) : null;
    const existingWasPrivate = Boolean(
      existing && (existing.trust_level !== 'catalog' || existing.blacklisted),
    );
    const now = Date.now();
    const replaceAll = input.replace === true;

    let pins: Record<string, string>;
    if (input.pins !== undefined && (replaceAll || input.replace_pins)) {
      pins = cleanStringRecord(input.pins);
    } else {
      pins = { ...(existing?.pins ?? {}) };
      for (const [k, v] of Object.entries(input.pins ?? {})) {
        const key = String(k).trim();
        if (!key) continue;
        const val = String(v ?? '').trim();
        if (val) pins[key] = val;
      }
    }

    let params: Record<string, string>;
    if (input.params !== undefined && (replaceAll || input.replace_params)) {
      params = cleanStringRecord(input.params);
    } else {
      params = { ...(existing?.params ?? {}) };
      for (const [k, v] of Object.entries(input.params ?? {})) {
        const key = String(k).trim();
        if (!key) continue;
        const val = String(v ?? '').trim();
        if (val) params[key] = val;
      }
    }

    const tags =
      input.tags !== undefined && (replaceAll || input.replace_tags)
        ? cleanTags(input.tags)
        : mergeTags(existing?.tags ?? [], input.tags);

    const notes =
      input.notes !== undefined && (replaceAll || input.replace_notes)
        ? String(input.notes).trim().slice(0, MAX_NOTES_CHARS)
        : mergeNotes(existing?.notes ?? '', input.notes);

    const summary =
      replaceAll && input.summary !== undefined
        ? String(input.summary).trim()
        : pickText(input.summary, existing?.summary ?? '');

    const value =
      replaceAll && input.value !== undefined
        ? String(input.value).trim()
        : pickText(input.value, existing?.value ?? '');

    const edaDeviceUuid =
      replaceAll && input.eda_device_uuid !== undefined
        ? String(input.eda_device_uuid).trim()
        : pickText(input.eda_device_uuid, existing?.eda_device_uuid ?? '');

    const datasheetPath =
      replaceAll && input.datasheet_path !== undefined
        ? String(input.datasheet_path).trim()
        : pickText(input.datasheet_path, existing?.datasheet_path ?? '');

    const projects =
      replaceAll && input.projects !== undefined
        ? mergeProjects([], input.projects)
        : mergeProjects(existing?.projects ?? [], input.projects);

    const incomingTrust = input.trust_level;
    let trustLevel: PartTrustLevel;
    if (!existing) {
      trustLevel = incomingTrust && incomingTrust in TRUST_RANK ? incomingTrust : 'candidate';
    } else if (incomingTrust && incomingTrust in TRUST_RANK) {
      if (input.allow_trust_downgrade) {
        trustLevel = incomingTrust;
      } else {
        trustLevel =
          TRUST_RANK[incomingTrust] >= TRUST_RANK[existing.trust_level]
            ? incomingTrust
            : existing.trust_level;
      }
    } else if (!input.allow_trust_downgrade && existing.trust_level === 'catalog' && input.blacklisted !== true) {
      // Auto-promote catalog row to candidate on non-patch ingestion
      trustLevel = 'candidate';
    } else {
      trustLevel = existing.trust_level;
    }

    const libraryTypeRaw = (input.library_type ?? '').trim().toLowerCase();
    const libraryType: PartsLibraryTier = LIBRARY_TIERS.has(libraryTypeRaw)
      ? (libraryTypeRaw as PartsLibraryTier)
      : (existing?.library_type ?? 'unknown');

    const blacklisted =
      typeof input.blacklisted === 'boolean' ? input.blacklisted : (existing?.blacklisted ?? false);

    const useCount =
      typeof input.use_count === 'number' && Number.isFinite(input.use_count)
        ? Math.max(0, Math.round(input.use_count))
        : (existing?.use_count ?? 0) + (input.increment_use_count ? 1 : 0);

    const lastUsedAt =
      typeof input.last_used_at === 'number' && Number.isFinite(input.last_used_at)
        ? Math.round(input.last_used_at)
        : input.allow_trust_downgrade && !input.increment_use_count && existing?.last_used_at
          ? existing.last_used_at
          : now;

    const merged = {
      lcsc_id: lcscId,
      mpn: pickText(input.mpn, existing?.mpn ?? ''),
      brand: pickText(input.brand, existing?.brand ?? ''),
      category: pickText(input.category, existing?.category ?? ''),
      pkg: pickText(input.pkg, existing?.pkg ?? ''),
      value,
      library_type: libraryType,
      eda_device_uuid: edaDeviceUuid,
      datasheet_path: datasheetPath,
      pins,
      params,
      tags,
      notes,
      summary,
      projects,
      trust_level: trustLevel,
      blacklisted,
      use_count: useCount,
      last_used_at: lastUsedAt,
      created_at: existing && existing.created_at > 0 ? existing.created_at : now,
      updated_at: now,
    };

    const semantic = toSemanticValues(merged);
    const contentHash = computePartContentHash(semantic);
    const contentChanged = !existing || existing.content_hash !== contentHash;

    if (!existing) {
      this.core
        .prepare(
          `INSERT INTO parts (
            lcsc_id, model, brand, category, package, value, library_type,
            source, fetched_at, eda_device_uuid, datasheet_path,
            pins_json, params_json, tags_json, notes, summary, projects_json,
            trust_level, blacklisted, use_count, last_used_at, created_at, updated_at, content_hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'private', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          merged.lcsc_id,
          merged.mpn,
          merged.brand,
          merged.category,
          merged.pkg,
          merged.value,
          merged.library_type,
          merged.eda_device_uuid,
          merged.datasheet_path,
          semantic.pins_json,
          semantic.params_json,
          semantic.tags_json,
          merged.notes,
          merged.summary,
          JSON.stringify(merged.projects),
          merged.trust_level,
          merged.blacklisted ? 1 : 0,
          merged.use_count,
          merged.last_used_at,
          merged.created_at,
          merged.updated_at,
          contentHash,
        );
      refreshPartFtsRow(this.core, lcscId);
    } else if (contentChanged) {
      // Preserve ALL public catalog columns when updating/promoting an existing row in place!
      this.core
        .prepare(
          `UPDATE parts SET
            model = ?,
            brand = ?,
            category = ?,
            package = ?,
            value = ?,
            library_type = ?,
            eda_device_uuid = ?,
            datasheet_path = ?,
            pins_json = ?,
            params_json = ?,
            tags_json = ?,
            notes = ?,
            summary = ?,
            projects_json = ?,
            trust_level = ?,
            blacklisted = ?,
            use_count = ?,
            last_used_at = ?,
            created_at = ?,
            updated_at = ?,
            content_hash = ?
          WHERE lcsc_id = ?`,
        )
        .run(
          merged.mpn,
          merged.brand,
          merged.category,
          merged.pkg,
          merged.value,
          merged.library_type,
          merged.eda_device_uuid,
          merged.datasheet_path,
          semantic.pins_json,
          semantic.params_json,
          semantic.tags_json,
          merged.notes,
          merged.summary,
          JSON.stringify(merged.projects),
          merged.trust_level,
          merged.blacklisted ? 1 : 0,
          merged.use_count,
          merged.last_used_at,
          merged.created_at,
          merged.updated_at,
          contentHash,
          lcscId,
        );
      refreshPartFtsRow(this.core, lcscId);
      // Derived vectors are stale once semantic content changes.
      this.vectors
        .prepare("DELETE FROM entity_embeddings WHERE entity_type = 'part' AND entity_id = ?")
        .run(lcscId);
    } else {
      // Hot-field only update: never touch parts_fts nor derived vectors (unless demoted to clean catalog).
      this.core
        .prepare(
          `UPDATE parts SET
            eda_device_uuid = ?,
            datasheet_path = ?,
            projects_json = ?,
            trust_level = ?,
            blacklisted = ?,
            use_count = ?,
            last_used_at = ?,
            updated_at = ?
          WHERE lcsc_id = ?`,
        )
        .run(
          merged.eda_device_uuid,
          merged.datasheet_path,
          JSON.stringify(merged.projects),
          merged.trust_level,
          merged.blacklisted ? 1 : 0,
          merged.use_count,
          merged.last_used_at,
          merged.updated_at,
          lcscId,
        );
      if (merged.trust_level === 'catalog' && !merged.blacklisted) {
        this.vectors
          .prepare("DELETE FROM entity_embeddings WHERE entity_type = 'part' AND entity_id = ?")
          .run(lcscId);
      }
    }

    const fresh = this.getPart(lcscId, { includeCatalog: true });
    if (!fresh) throw new Error(`Failed to persist part ${lcscId}`);
    return { ok: true, created: !existingWasPrivate, contentChanged, part: fresh };
  }

  patchPart(lcscId: string, patch: Omit<PartUpsertInput, 'lcsc_id'>): PartUpsertResult {
    return this.upsertPart({ ...patch, lcsc_id: lcscId, allow_trust_downgrade: true });
  }

  deletePart(lcscId: string): boolean {
    this.assertOpen();
    const id = normalizeLcscId(lcscId);
    const existing = this.selectRawRow(id);
    if (!existing) return false;

    const isCatalogBacked =
      String(existing.catalog_code ?? '').trim() !== '' ||
      Number(existing.fetched_at ?? 0) > 0 ||
      Number(existing.param_count ?? 0) > 0;

    if (isCatalogBacked) {
      const hasPrivateState =
        String(existing.trust_level ?? 'catalog') !== 'catalog' ||
        Number(existing.blacklisted ?? 0) === 1 ||
        String(existing.notes ?? '').trim() !== '' ||
        String(existing.summary ?? '').trim() !== '' ||
        String(existing.eda_device_uuid ?? '').trim() !== '' ||
        String(existing.datasheet_path ?? '').trim() !== '' ||
        String(existing.value ?? '').trim() !== '' ||
        String(existing.tags_json ?? '[]') !== '[]' ||
        String(existing.pins_json ?? '{}') !== '{}' ||
        String(existing.params_json ?? '{}') !== '{}';
      if (!hasPrivateState) return false;

      this.core
        .prepare(
          `UPDATE parts SET
            trust_level = 'catalog',
            blacklisted = 0,
            eda_device_uuid = '',
            datasheet_path = '',
            value = '',
            pins_json = '{}',
            params_json = '{}',
            tags_json = '[]',
            notes = '',
            summary = '',
            projects_json = '[]',
            use_count = 0,
            last_used_at = 0,
            updated_at = ?,
            content_hash = ''
          WHERE lcsc_id = ?`,
        )
        .run(Date.now(), id);
      refreshPartFtsRow(this.core, id);
      this.vectors
        .prepare("DELETE FROM entity_embeddings WHERE entity_type = 'part' AND entity_id = ?")
        .run(id);
      return true;
    }

    this.core.prepare('DELETE FROM parts WHERE lcsc_id = ?').run(id);
    this.core.prepare('DELETE FROM parts_attrs WHERE lcsc_id = ?').run(id);
    this.core.prepare('DELETE FROM parts_fts WHERE lcsc_id = ?').run(id);
    this.vectors
      .prepare("DELETE FROM entity_embeddings WHERE entity_type = 'part' AND entity_id = ?")
      .run(id);
    return true;
  }

  private buildFilterSql(
    filters: PartsMemorySearchFilters,
    alias: string,
  ): { sql: string; params: Array<string | number> } {
    const scope: PartsSearchScope = filters.scope ?? 'private';
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (scope === 'blacklisted') {
      clauses.push(`${alias}.blacklisted = 1`);
    } else if (scope === 'pinned') {
      clauses.push(`${alias}.trust_level = 'pinned'`);
      if (filters.include_blacklisted !== true) clauses.push(`${alias}.blacklisted = 0`);
    } else if (scope === 'verified') {
      clauses.push(`${alias}.trust_level = 'verified'`);
      if (filters.include_blacklisted !== true) clauses.push(`${alias}.blacklisted = 0`);
    } else if (scope === 'candidate') {
      clauses.push(`${alias}.trust_level = 'candidate'`);
      if (filters.include_blacklisted !== true) clauses.push(`${alias}.blacklisted = 0`);
    } else if (scope === 'all') {
      if (filters.include_blacklisted !== true) clauses.push(`${alias}.blacklisted = 0`);
    } else {
      // Default 'private' scope preserves backward compatibility for search_parts_memory tool & tests
      clauses.push(`(${alias}.trust_level <> 'catalog' OR ${alias}.blacklisted = 1)`);
      if (filters.include_blacklisted !== true) {
        clauses.push(`${alias}.blacklisted = 0`);
      }
    }

    const prefixes = (filters.catalog_prefixes ?? []).map((p) => p.trim()).filter(Boolean);
    if (prefixes.length > 0) {
      clauses.push(`(${prefixes.map(() => `${alias}.catalog_code LIKE ?`).join(' OR ')})`);
      for (const prefix of prefixes) params.push(`${prefix}%`);
    }

    const pkg = (filters.pkg ?? '').trim().toLowerCase();
    if (pkg) {
      clauses.push(`LOWER(${alias}.package) LIKE ?`);
      params.push(`%${pkg}%`);
    }
    if (filters.basic_only) {
      clauses.push(`${alias}.library_type IN ('basic', 'preferred')`);
    }
    if (filters.verified_only && scope !== 'pinned' && scope !== 'verified') {
      clauses.push(`${alias}.trust_level IN ('verified', 'pinned')`);
    }
    return {
      sql: clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : '',
      params,
    };
  }

  private listFilteredIds(filters: PartsMemorySearchFilters): Set<string> {
    const { sql, params } = this.buildFilterSql(filters, 'p');
    const rows = this.core
      .prepare(`SELECT p.lcsc_id AS id FROM parts p WHERE 1=1${sql}`)
      .all(...(params as never[])) as Array<Record<string, unknown>>;
    return new Set(rows.map((r) => String(r.id)));
  }

  listParts(filter: ListPartsFilter = {}): { total: number; items: PartMemoryRecord[] } {
    this.assertOpen();
    const limit = Math.min(Math.max(1, Math.round(filter.limit ?? 50)), 500);
    const offset = Math.max(0, Math.round(filter.offset ?? 0));
    const clauses: string[] = ["(p.trust_level <> 'catalog' OR p.blacklisted = 1)"];
    const params: Array<string | number> = [];
    if (filter.include_blacklisted !== true) clauses.push('p.blacklisted = 0');
    const pkg = (filter.pkg ?? '').trim().toLowerCase();
    if (pkg) {
      clauses.push('LOWER(p.package) LIKE ?');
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
    const whereSql = ` WHERE ${clauses.join(' AND ')}`;
    const query = (filter.query ?? '').trim();
    if (query) {
      const exprs = buildFtsMatchExpressions(query);
      if (!exprs.or) return { total: 0, items: [] };
      const run = (expr: string): { total: number; items: PartMemoryRecord[] } => {
        const countRow = this.core
          .prepare(
            `SELECT COUNT(*) AS n FROM parts_fts JOIN parts p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ? AND ${clauses.join(' AND ')}`,
          )
          .get(expr, ...(params as never[])) as Record<string, unknown> | undefined;
        const rows = this.core
          .prepare(
            `SELECT p.*, bm25(parts_fts) AS fts_rank FROM parts_fts JOIN parts p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ? AND ${clauses.join(' AND ')} ORDER BY fts_rank LIMIT ? OFFSET ?`,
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
      .prepare(`SELECT COUNT(*) AS n FROM parts p${whereSql}`)
      .get(...(params as never[])) as Record<string, unknown> | undefined;
    const rows = this.core
      .prepare(
        `SELECT p.* FROM parts p${whereSql} ORDER BY CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 WHEN 'candidate' THEN 1 ELSE 0 END DESC, p.use_count DESC, p.last_used_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...(params as never[]), limit as never, offset as never) as Array<
      Record<string, unknown>
    >;
    return { total: Number(countRow?.n ?? 0), items: rows.map(rowToRecord) };
  }

  /** 读取所有非黑名单私有物料（供统一重建索引使用）。 */
  listAllPrivatePartsForIndex(): PartMemoryRecord[] {
    this.assertOpen();
    const rows = this.core
      .prepare(
        "SELECT * FROM parts WHERE trust_level <> 'catalog' AND blacklisted = 0 ORDER BY updated_at DESC",
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToRecord);
  }

  /** 读取所有子电路模组（供统一重建索引使用，直接读同一 parts-memory.db）。 */
  listModulesForIndex(): IndexableModuleRow[] {
    this.assertOpen();
    const rows = this.core
      .prepare(
        'SELECT module_id, domain, title, summary, key_tradeoffs, input_rails, output_rails, interfaces, core_lcsc_ids, content_hash FROM subcircuit_modules ORDER BY updated_at DESC',
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      module_id: String(r.module_id ?? ''),
      domain: String(r.domain ?? 'other'),
      title: String(r.title ?? ''),
      summary: String(r.summary ?? ''),
      key_tradeoffs: String(r.key_tradeoffs ?? ''),
      input_rails: parseJsonArray<string>(r.input_rails, (v): v is string => typeof v === 'string'),
      output_rails: parseJsonArray<string>(r.output_rails, (v): v is string => typeof v === 'string'),
      interfaces: parseJsonArray<string>(r.interfaces, (v): v is string => typeof v === 'string'),
      core_lcsc_ids: parseJsonArray<string>(r.core_lcsc_ids, (v): v is string => typeof v === 'string'),
      content_hash: String(r.content_hash ?? ''),
    }));
  }

  /** 读取所有未过期的经验/规范卡（供统一重建索引使用，直接读同一 parts-memory.db）。 */
  listLessonsForIndex(): IndexableLessonRow[] {
    this.assertOpen();
    const rows = this.core
      .prepare(
        'SELECT lesson_id, kind, title, tags, scenario, pitfall, remedy, body, content_hash FROM design_lessons WHERE stale = 0 ORDER BY updated_at DESC',
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      lesson_id: String(r.lesson_id ?? ''),
      kind: String(r.kind ?? 'pitfall'),
      title: String(r.title ?? ''),
      tags: parseJsonArray<string>(r.tags, (v): v is string => typeof v === 'string'),
      scenario: String(r.scenario ?? ''),
      pitfall: String(r.pitfall ?? ''),
      remedy: String(r.remedy ?? ''),
      body: String(r.body ?? ''),
      content_hash: String(r.content_hash ?? ''),
    }));
  }

  /** 读取所有公开目录系列（供统一重建索引使用，直接读同一 parts-memory.db）。 */
  listSeriesForIndex(): IndexableSeriesRow[] {
    this.assertOpen();
    const rows = this.core
      .prepare(
        `SELECT series_id, catalog_code, catalog_name, display_name, official_series, rep_lcsc_id,
                overview_text, feature_bullets_json, function_tags_json, content_hash
         FROM parts_series
         WHERE catalog_code <> ''
         ORDER BY updated_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      series_id: String(r.series_id ?? ''),
      catalog_code: String(r.catalog_code ?? ''),
      catalog_name: String(r.catalog_name ?? ''),
      display_name: String(r.display_name ?? ''),
      official_series: String(r.official_series ?? ''),
      rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
      overview_text: String(r.overview_text ?? ''),
      feature_bullets: parseJsonArray<string>(r.feature_bullets_json, (v): v is string => typeof v === 'string'),
      function_tags: parseJsonArray<string>(r.function_tags_json, (v): v is string => typeof v === 'string'),
      content_hash: String(r.content_hash ?? ''),
    }));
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
          `SELECT p.* FROM parts p WHERE 1=1${sql} ORDER BY CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 WHEN 'candidate' THEN 1 ELSE 0 END DESC, p.use_count DESC, p.last_used_at DESC, CASE p.library_type WHEN 'basic' THEN 2 WHEN 'preferred' THEN 1 ELSE 0 END DESC, p.stock DESC LIMIT ?`,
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
          `SELECT p.*, bm25(parts_fts) AS fts_rank FROM parts_fts JOIN parts p ON p.lcsc_id = parts_fts.lcsc_id WHERE parts_fts MATCH ?${sql} ORDER BY fts_rank LIMIT ?`,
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

  /**
   * 型号/LCSC 编号/系列名子串词法召回（补足 FTS5 unicode61 对 `1117` -> `AMS1117-3.3` 等中缀子串的盲区）。
   */
  searchLexicalPartCandidates(
    query: string,
    filters: PartsMemorySearchFilters = {},
    limit = 40,
  ): PartCandidate[] {
    this.assertOpen();
    const trimmed = (query ?? '').trim();
    if (!trimmed) return [];
    const capped = Math.min(Math.max(1, Math.round(limit)), 200);
    const { sql, params } = this.buildFilterSql(filters, 'p');

    // Exact LCSC ID fast path
    if (LCSC_ID_RE.test(trimmed)) {
      const norm = normalizeLcscId(trimmed);
      const rows = this.core
        .prepare(`SELECT p.* FROM parts p WHERE p.lcsc_id = ?${sql} LIMIT ?`)
        .all(norm, ...(params as never[]), capped as never) as Array<Record<string, unknown>>;
      return rows.map((row) => ({ part: rowToRecord(row), score: 1.0 }));
    }

    const tokens = trimmed
      .toLowerCase()
      .split(/[\s,;/|]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
      .slice(0, 6);
    if (tokens.length === 0) return [];

    const firstNorm = tokens[0].replace(/[^a-z0-9]/g, '');
    const orderSql = `ORDER BY
      CASE
        WHEN LOWER(p.model) = ? THEN 5
        WHEN LOWER(p.model) LIKE ? THEN 4
        WHEN LOWER(p.official_series) = ? THEN 3
        WHEN LOWER(p.model) LIKE ? THEN 2
        ELSE 1
      END DESC,
      CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 WHEN 'candidate' THEN 1 ELSE 0 END DESC,
      CASE p.library_type WHEN 'basic' THEN 2 WHEN 'preferred' THEN 1 ELSE 0 END DESC,
      p.stock DESC,
      p.use_count DESC
      LIMIT ?`;

    const buildTokenClause = (tok: string): { clause: string; vals: string[] } => {
      const like = `%${tok}%`;
      const normTok = tok.replace(/[^a-z0-9]/g, '');
      if (normTok.length >= 2 && normTok !== tok) {
        return {
          clause:
            '(LOWER(p.lcsc_id) LIKE ? OR LOWER(p.model) LIKE ? OR LOWER(p.normalized_model) LIKE ? OR LOWER(p.official_series) LIKE ? OR LOWER(p.brand) LIKE ? OR LOWER(p.catalog_name) LIKE ? OR LOWER(p.description) LIKE ?)',
          vals: [like, like, `%${normTok}%`, like, like, like, like],
        };
      }
      return {
        clause:
          '(LOWER(p.lcsc_id) LIKE ? OR LOWER(p.model) LIKE ? OR LOWER(p.normalized_model) LIKE ? OR LOWER(p.official_series) LIKE ? OR LOWER(p.brand) LIKE ? OR LOWER(p.catalog_name) LIKE ? OR LOWER(p.description) LIKE ?)',
        vals: [like, like, like, like, like, like, like],
      };
    };

    const runMode = (joiner: 'AND' | 'OR'): PartCandidate[] => {
      const tokenParts = tokens.map(buildTokenClause);
      const tokenSql = tokenParts.map((t) => t.clause).join(` ${joiner} `);
      const tokenParams = tokenParts.flatMap((t) => t.vals);
      const orderParams = [
        tokens[0],
        `${tokens[0]}%`,
        firstNorm || tokens[0],
        `%${tokens[0]}%`,
        capped,
      ];
      const rows = this.core
        .prepare(`SELECT p.* FROM parts p WHERE (${tokenSql})${sql} ${orderSql}`)
        .all(...(tokenParams as never[]), ...(params as never[]), ...(orderParams as never[])) as Array<
        Record<string, unknown>
      >;
      return rows.map((row, idx) => ({
        part: rowToRecord(row),
        score: Number((1 / (1 + idx * 0.08)).toFixed(6)),
      }));
    };

    const strict = runMode('AND');
    if (strict.length > 0 || tokens.length === 1) return strict;
    return runMode('OR');
  }

  /** 按 series_id 在满足过滤条件的 parts 中选出最佳代表料（用于将 part_series 向量命中展开为可展示器件）。 */
  pickBestPartForSeries(
    seriesId: string,
    filters: PartsMemorySearchFilters = {},
    fallbackLcscId?: string,
  ): PartMemoryRecord | null {
    this.assertOpen();
    const sid = String(seriesId ?? '').trim();
    const { sql, params } = this.buildFilterSql(filters, 'p');
    const orderSql = `ORDER BY
      CASE p.trust_level WHEN 'pinned' THEN 3 WHEN 'verified' THEN 2 WHEN 'candidate' THEN 1 ELSE 0 END DESC,
      CASE p.library_type WHEN 'basic' THEN 2 WHEN 'preferred' THEN 1 ELSE 0 END DESC,
      p.stock DESC,
      p.param_count DESC
      LIMIT 1`;
    if (sid) {
      const row = this.core
        .prepare(`SELECT p.* FROM parts p WHERE p.series_id = ?${sql} ${orderSql}`)
        .get(sid, ...(params as never[])) as Record<string, unknown> | undefined;
      if (row) return rowToRecord(row);
    }
    const fallback = fallbackLcscId ? normalizeLcscId(fallbackLcscId) : '';
    if (fallback) {
      const row = this.core
        .prepare(`SELECT p.* FROM parts p WHERE p.lcsc_id = ?${sql} LIMIT 1`)
        .get(fallback, ...(params as never[])) as Record<string, unknown> | undefined;
      if (row) return rowToRecord(row);
    }
    return null;
  }

  /** 批量获取立创目录扩展字段、结构化 parts_attrs 参数与手册留档事实（供全库混合 RAG 精排与前端详情面板使用）。 */
  getCatalogEnrichmentMap(lcscIds: string[]): Map<string, PartCatalogEnrichment> {
    this.assertOpen();
    const out = new Map<string, PartCatalogEnrichment>();
    const ids = Array.from(new Set(lcscIds.map((id) => normalizeLcscId(id)).filter(Boolean)));
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = this.core
      .prepare(
        `SELECT lcsc_id, catalog_code, catalog_name, series_id, stock, unit_price, description, datasheet_url, params_json
         FROM parts
         WHERE lcsc_id IN (${placeholders})`,
      )
      .all(...(ids as never[])) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = String(row.lcsc_id ?? '');
      if (!id) continue;
      out.set(id, {
        catalog_code: String(row.catalog_code ?? ''),
        catalog_name: String(row.catalog_name ?? ''),
        series_id: String(row.series_id ?? ''),
        stock: typeof row.stock === 'number' ? row.stock : row.stock != null ? Number(row.stock) : null,
        unit_price:
          typeof row.unit_price === 'number'
            ? row.unit_price
            : row.unit_price != null
              ? Number(row.unit_price)
              : null,
        description: String(row.description ?? ''),
        datasheet_url: String(row.datasheet_url ?? ''),
        params: parseJsonObject(row.params_json),
        datasheet_facts: [],
      });
    }
    const attrRows = this.core
      .prepare(
        `SELECT lcsc_id, param_name, value_text
         FROM parts_attrs
         WHERE lcsc_id IN (${placeholders})
         ORDER BY param_code, point_idx`,
      )
      .all(...(ids as never[])) as Array<Record<string, unknown>>;
    for (const a of attrRows) {
      const id = String(a.lcsc_id ?? '');
      const entry = out.get(id);
      if (!entry) continue;
      const pname = String(a.param_name ?? '').trim();
      const val = String(a.value_text ?? '').trim();
      if (!pname || !val) continue;
      entry.params[pname] = entry.params[pname] && !entry.params[pname].includes(val)
        ? `${entry.params[pname]}；${val}`
        : val;
    }
    const factRows = this.core
      .prepare(
        `SELECT * FROM parts_datasheet_facts
         WHERE lcsc_id IN (${placeholders})
         ORDER BY verified_at DESC`,
      )
      .all(...(ids as never[])) as Array<Record<string, unknown>>;
    for (const f of factRows) {
      const id = String(f.lcsc_id ?? '');
      const entry = out.get(id);
      if (!entry) continue;
      entry.datasheet_facts.push({
        fact_id: String(f.fact_id ?? ''),
        lcsc_id: id,
        canonical_key: String(f.canonical_key ?? ''),
        param_name: String(f.param_name ?? ''),
        value_text: String(f.value_text ?? ''),
        value_min: f.value_min == null ? null : Number(f.value_min),
        value_max: f.value_max == null ? null : Number(f.value_max),
        canonical_unit: String(f.canonical_unit ?? ''),
        cond_text: String(f.cond_text ?? ''),
        caveat: String(f.caveat ?? ''),
        page_ref: String(f.page_ref ?? ''),
        quote: String(f.quote ?? ''),
        verified_at: Number(f.verified_at ?? 0),
      });
    }
    return out;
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
        "SELECT entity_id, dim, quant, scale, vec_blob FROM entity_embeddings WHERE entity_type = 'part' AND space_id = ?",
      )
      .all(spaceId) as Array<Record<string, unknown>>;
    const scored: Array<{ id: string; score: number }> = [];
    for (const row of rows) {
      const id = String(row.entity_id ?? '');
      if (!id || !allowed.has(id)) continue;
      const blob = row.vec_blob as Uint8Array;
      if (!blob) continue;
      const vec = decodeVector(
        new Uint8Array(blob),
        Number(row.dim ?? 0),
        String(row.quant ?? 'int8'),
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
    this.upsertEntityEmbedding({
      entityType: 'part',
      entityId: normalizeLcscId(lcscId),
      partitionKey: '',
      spaceId,
      vector: vec,
      quant,
      contentHash,
    });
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
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id AND e.entity_type = 'part') AS part_vectors,
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id AND e.entity_type = 'part_series') AS series_vectors,
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id AND e.entity_type = 'module') AS module_vectors,
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id AND e.entity_type = 'lesson') AS lesson_vectors,
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id) AS entity_vectors,
                (SELECT COALESCE(SUM(LENGTH(e.vec_blob)), 0) FROM entity_embeddings e WHERE e.space_id = s.space_id) AS blob_bytes
         FROM embedding_spaces s
         ORDER BY s.last_used_at DESC`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => {
      const partVectors = Number(row.part_vectors ?? 0);
      const seriesVectors = Number(row.series_vectors ?? 0);
      const moduleVectors = Number(row.module_vectors ?? 0);
      const lessonVectors = Number(row.lesson_vectors ?? 0);
      const entityVectors = Number(row.entity_vectors ?? 0);
      const blobBytes = Number(row.blob_bytes ?? 0);
      return {
        space_id: String(row.space_id ?? ''),
        provider: String(row.provider ?? ''),
        model_id: String(row.model_id ?? ''),
        dim: Number(row.dim ?? 0),
        quant: String(row.quant ?? 'int8'),
        vectors: partVectors,
        part_vectors: partVectors,
        series_vectors: seriesVectors,
        module_vectors: moduleVectors,
        lesson_vectors: lessonVectors,
        entity_vectors: entityVectors,
        blob_bytes: blobBytes,
        last_used_at: Number(row.last_used_at ?? 0),
        created_at: Number(row.created_at ?? 0),
      };
    });
  }

  getMissingVectorIds(spaceId: string): string[] {
    this.assertOpen();
    const rows = this.core
      .prepare("SELECT lcsc_id, content_hash FROM parts WHERE trust_level <> 'catalog' AND blacklisted = 0")
      .all() as Array<Record<string, unknown>>;
    const existing = this.getEntityEmbeddingHashes({ entityType: 'part', spaceId });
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

  private collectCoreEntityHashSnapshots(): {
    part: Array<{ id: string; hash: string }>;
    module: Array<{ id: string; hash: string }>;
    lesson: Array<{ id: string; hash: string }>;
    part_series: Array<{ id: string; hash: string }>;
  } {
    const mapRows = (rows: Array<Record<string, unknown>>, idKey: string) =>
      rows
        .map((r) => ({ id: String(r[idKey] ?? ''), hash: String(r.content_hash ?? '') }))
        .filter((r) => r.id.length > 0);
    return {
      part: mapRows(
        this.core
          .prepare("SELECT lcsc_id, content_hash FROM parts WHERE trust_level <> 'catalog' AND blacklisted = 0")
          .all() as Array<Record<string, unknown>>,
        'lcsc_id',
      ),
      module: mapRows(
        this.core
          .prepare('SELECT module_id, content_hash FROM subcircuit_modules')
          .all() as Array<Record<string, unknown>>,
        'module_id',
      ),
      lesson: mapRows(
        this.core
          .prepare('SELECT lesson_id, content_hash FROM design_lessons WHERE stale = 0')
          .all() as Array<Record<string, unknown>>,
        'lesson_id',
      ),
      part_series: mapRows(
        this.core
          .prepare("SELECT series_id, content_hash FROM parts_series WHERE catalog_code <> ''")
          .all() as Array<Record<string, unknown>>,
        'series_id',
      ),
    };
  }

  private computeMissingBreakdownFromSnapshot(
    spaceId: string,
    snap: {
      part: Array<{ id: string; hash: string }>;
      module: Array<{ id: string; hash: string }>;
      lesson: Array<{ id: string; hash: string }>;
      part_series: Array<{ id: string; hash: string }>;
    },
  ): EntityMissingBreakdown {
    const countMissing = (entityType: EntityVectorType, items: Array<{ id: string; hash: string }>): number => {
      if (items.length === 0) return 0;
      const existing = this.getEntityEmbeddingHashes({ entityType, spaceId });
      let missing = 0;
      for (const item of items) {
        const storedHash = existing.get(item.id);
        if (storedHash === undefined) {
          missing += 1;
        } else if (item.hash && storedHash !== item.hash) {
          missing += 1;
        }
      }
      return missing;
    };
    const part = countMissing('part', snap.part);
    const moduleCount = countMissing('module', snap.module);
    const lesson = countMissing('lesson', snap.lesson);
    const part_series = countMissing('part_series', snap.part_series);
    return {
      part,
      module: moduleCount,
      lesson,
      part_series,
      total: part + moduleCount + lesson + part_series,
    };
  }

  getMissingEntityBreakdown(spaceId: string): EntityMissingBreakdown {
    this.assertOpen();
    return this.computeMissingBreakdownFromSnapshot(spaceId, this.collectCoreEntityHashSnapshots());
  }

  deleteSpace(spaceId: string): {
    ok: boolean;
    deleted: boolean;
    spaceId: string;
    removedVectors: number;
    vectorDbBytes: number;
    error?: string;
  } {
    this.assertOpen();
    const target = String(spaceId ?? '').trim();
    if (!target) {
      return {
        ok: false,
        deleted: false,
        spaceId: '',
        removedVectors: 0,
        vectorDbBytes: fileSizeWithSidecars(this.vectorDbPath),
        error: '缺少要删除的向量空间 ID',
      };
    }
    const existing = this.vectors
      .prepare('SELECT space_id FROM embedding_spaces WHERE space_id = ? LIMIT 1')
      .get(target) as { space_id?: string } | undefined;
    const countRow = this.vectors
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN entity_type = 'part_series' THEN 1 ELSE 0 END) AS series_cnt
         FROM entity_embeddings
         WHERE space_id = ?`,
      )
      .get(target) as { total?: number; series_cnt?: number } | undefined;
    const removedVectors = Number(countRow?.total ?? 0);
    const hadSeries = Number(countRow?.series_cnt ?? 0) > 0;
    if (!existing && removedVectors === 0) {
      return {
        ok: false,
        deleted: false,
        spaceId: target,
        removedVectors: 0,
        vectorDbBytes: fileSizeWithSidecars(this.vectorDbPath),
        error: `未找到向量空间：${target}`,
      };
    }
    this.vectors.prepare('DELETE FROM entity_embeddings WHERE space_id = ?').run(target);
    this.vectors.prepare('DELETE FROM embedding_spaces WHERE space_id = ?').run(target);
    if (hadSeries) {
      this.setSeedAutoImportSuppressed(true);
    }
    try {
      this.vectors.exec('PRAGMA incremental_vacuum');
      this.vectors.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // best-effort space reclamation
    }
    return {
      ok: true,
      deleted: true,
      spaceId: target,
      removedVectors,
      vectorDbBytes: fileSizeWithSidecars(this.vectorDbPath),
    };
  }

  pruneIdleSpaces(activeSpaceId: string, maxSpaces: number): { removed: string[]; kept: string[] } {
    this.assertOpen();
    const cap = Math.max(1, Math.round(maxSpaces));
    const spaces = this.listSpaces();
    const kept = new Set<string>();
    const protectedId = String(activeSpaceId ?? '').trim();
    if (protectedId && spaces.some((s) => s.space_id === protectedId)) {
      kept.add(protectedId);
    }
    for (const space of spaces) {
      if (kept.size >= cap) break;
      kept.add(space.space_id);
    }
    const removed: string[] = [];
    let removedSeriesSpace = false;
    for (const space of spaces) {
      if (kept.has(space.space_id)) continue;
      if (space.series_vectors > 0) removedSeriesSpace = true;
      this.vectors.prepare('DELETE FROM entity_embeddings WHERE space_id = ?').run(space.space_id);
      this.vectors.prepare('DELETE FROM embedding_spaces WHERE space_id = ?').run(space.space_id);
      removed.push(space.space_id);
    }
    if (removed.length > 0) {
      if (removedSeriesSpace) {
        this.setSeedAutoImportSuppressed(true);
      }
      this.vectors.exec('PRAGMA incremental_vacuum(200)');
    }
    return { removed, kept: Array.from(kept) };
  }

  compact(): { ok: boolean; coreDbBytes: number; vectorDbBytes: number } {
    this.assertOpen();
    for (const fts of ['parts_fts', 'parts_series_fts', 'subcircuit_modules_fts', 'design_lessons_fts']) {
      try {
        this.core.prepare(`INSERT INTO ${fts}(${fts}) VALUES('optimize')`).run();
      } catch {
        // FTS optimize is best-effort
      }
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
        "SELECT lcsc_id, projects_json FROM parts WHERE trust_level = 'candidate' AND blacklisted = 0",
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
          "UPDATE parts SET trust_level = 'verified', updated_at = ? WHERE lcsc_id = ? AND trust_level = 'candidate'",
        )
        .run(now as never, id as never);
      promoted.push(id);
    }
    return { promoted };
  }

  getStats(activeSpaceId?: string): PartsMemoryStats {
    this.assertOpen();
    const privRow = this.core
      .prepare(`SELECT COUNT(*) AS n FROM parts WHERE ${PRIVATE_PART_SQL_PREDICATE}`)
      .get() as Record<string, unknown> | undefined;
    const catRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM parts')
      .get() as Record<string, unknown> | undefined;
    const trustRows = this.core
      .prepare("SELECT trust_level, COUNT(*) AS n FROM parts WHERE trust_level IN ('candidate', 'verified', 'pinned') GROUP BY trust_level")
      .all() as Array<Record<string, unknown>>;
    const blackRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM parts WHERE blacklisted = 1')
      .get() as Record<string, unknown> | undefined;
    const seriesRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM parts_series')
      .get() as Record<string, unknown> | undefined;
    const modulesRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM subcircuit_modules')
      .get() as Record<string, unknown> | undefined;
    const lessonsRow = this.core
      .prepare('SELECT COUNT(*) AS n FROM design_lessons WHERE stale = 0')
      .get() as Record<string, unknown> | undefined;

    const byTrust: Record<MemoryTrustLevel, number> = { candidate: 0, verified: 0, pinned: 0 };
    for (const row of trustRows) {
      const level = String(row.trust_level ?? '') as MemoryTrustLevel;
      if (level in byTrust) byTrust[level] = Number(row.n ?? 0);
    }

    const totalPrivateParts = Number(privRow?.n ?? 0);
    const totalCatalogParts = Number(catRow?.n ?? 0);
    const totalSeries = Number(seriesRow?.n ?? 0);
    const totalModules = Number(modulesRow?.n ?? 0);
    const totalLessons = Number(lessonsRow?.n ?? 0);
    const coreDbBytes = fileSizeWithSidecars(this.coreDbPath);
    const vectorDbBytes = fileSizeWithSidecars(this.vectorDbPath);
    const seriesRefsCount = Number(
      (this.vectors.prepare('SELECT COUNT(*) AS n FROM series_vector_refs').get() as { n?: number })?.n ?? 0,
    );
    const spaces = this.listSpaces();
    const hashSnapshot = this.collectCoreEntityHashSnapshots();
    for (const sp of spaces) {
      sp.missing = this.computeMissingBreakdownFromSnapshot(sp.space_id, hashSnapshot);
    }

    const stats: PartsMemoryStats = {
      memoryDir: this.memoryDir,
      coreDbPath: this.coreDbPath,
      vectorDbPath: this.vectorDbPath,
      coreDbBytes,
      dbBytes: coreDbBytes,
      vectorDbBytes,
      totalBytes: coreDbBytes + vectorDbBytes,
      totalParts: totalPrivateParts,
      totalPrivateParts,
      totalCatalogParts,
      totalSeries,
      totalModules,
      totalLessons,
      byTrust,
      blacklisted: Number(blackRow?.n ?? 0),
      spaces,
      seriesRefsCount,
      catalogDbPath: this.coreDbPath,
      catalogDbBytes: coreDbBytes,
      catalogPartsCount: totalCatalogParts,
      catalogSeriesCount: totalSeries,
    };
    if (activeSpaceId) {
      stats.activeSpaceId = activeSpaceId;
      const activeSpace = spaces.find((s) => s.space_id === activeSpaceId);
      const breakdown =
        activeSpace?.missing ?? this.computeMissingBreakdownFromSnapshot(activeSpaceId, hashSnapshot);
      stats.missingVectorsForActiveSpace = breakdown.part;
      stats.missingByEntityForActiveSpace = breakdown;
      if (totalSeries > 0) {
        stats.missingCatalogSeriesForActiveSpace = breakdown.part_series;
      }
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

  /** 记录精读 PDF 核验出的参数结论或单料暗坑（带页码与原文出处，下次不重读）。 */
  recordDatasheetFact(input: {
    lcsc_id: string;
    canonical_key?: string;
    param_name: string;
    value_text: string;
    value_min?: number | null;
    value_max?: number | null;
    canonical_unit?: string;
    cond_text?: string;
    caveat?: string;
    page_ref: string;
    quote: string;
  }): { fact_id: string; lcsc_id: string } {
    this.assertOpen();
    const lcscId = normalizeLcscId(input.lcsc_id);
    if (!LCSC_ID_RE.test(lcscId)) {
      throw new Error(`Invalid lcsc_id: ${input.lcsc_id}`);
    }
    const keySeed = `${lcscId}|${input.canonical_key ?? ''}|${input.param_name}|${input.cond_text ?? ''}|${input.page_ref}`;
    const factId = `df_${crypto.createHash('sha1').update(keySeed).digest('hex').slice(0, 14)}`;
    this.core
      .prepare(
        `INSERT INTO parts_datasheet_facts (
          fact_id, lcsc_id, canonical_key, param_name, value_text,
          value_min, value_max, canonical_unit, cond_text, caveat,
          page_ref, quote, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(fact_id) DO UPDATE SET
          value_text = excluded.value_text,
          value_min = excluded.value_min,
          value_max = excluded.value_max,
          canonical_unit = excluded.canonical_unit,
          caveat = excluded.caveat,
          quote = excluded.quote,
          verified_at = excluded.verified_at`,
      )
      .run(
        factId,
        lcscId,
        (input.canonical_key ?? '').trim(),
        input.param_name.trim(),
        input.value_text.trim(),
        input.value_min ?? null,
        input.value_max ?? null,
        (input.canonical_unit ?? '').trim(),
        (input.cond_text ?? '').trim(),
        (input.caveat ?? '').trim(),
        input.page_ref.trim(),
        input.quote.trim().slice(0, 600),
        Date.now(),
      );
    return { fact_id: factId, lcsc_id: lcscId };
  }

  listDatasheetFacts(lcscId: string): DatasheetFactRecord[] {
    this.assertOpen();
    const id = normalizeLcscId(lcscId);
    const rows = this.core
      .prepare('SELECT * FROM parts_datasheet_facts WHERE lcsc_id = ? ORDER BY verified_at DESC')
      .all(id) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      fact_id: String(r.fact_id),
      lcsc_id: String(r.lcsc_id),
      canonical_key: String(r.canonical_key ?? ''),
      param_name: String(r.param_name ?? ''),
      value_text: String(r.value_text ?? ''),
      value_min: r.value_min === null || r.value_min === undefined ? null : Number(r.value_min),
      value_max: r.value_max === null || r.value_max === undefined ? null : Number(r.value_max),
      canonical_unit: String(r.canonical_unit ?? ''),
      cond_text: String(r.cond_text ?? ''),
      caveat: String(r.caveat ?? ''),
      page_ref: String(r.page_ref ?? ''),
      quote: String(r.quote ?? ''),
      verified_at: Number(r.verified_at ?? 0),
    }));
  }

  /** 删除某实体在所有向量空间中的衍生向量（供删除模组 / 经验卡时同步清理）。 */
  deleteEntityEmbedding(entityType: EntityVectorType, entityId: string): number {
    this.assertOpen();
    const id = String(entityId ?? '').trim();
    if (!id) return 0;
    const res = this.vectors
      .prepare('DELETE FROM entity_embeddings WHERE entity_type = ? AND entity_id = ?')
      .run(entityType, id);
    return Number(res.changes ?? 0);
  }

  /** 多实体向量写入（part_series / part / module / lesson 统一写入 parts-vectors.db 的 entity_embeddings）。 */
  upsertEntityEmbedding(input: {
    entityType: EntityVectorType;
    entityId: string;
    partitionKey?: string;
    spaceId: string;
    vector: ArrayLike<number>;
    quant: MemoryVectorQuant;
    contentHash: string;
  }): void {
    this.assertOpen();
    const dim = input.vector.length;
    if (dim === 0) return;
    let blob: Uint8Array;
    let scale = 1.0;
    if (input.quant === 'int8') {
      const q = encodeInt8(input.vector);
      blob = q.blob;
      scale = q.scale;
    } else {
      blob = encodeFloat16(input.vector);
    }
    this.vectors
      .prepare(
        `INSERT INTO entity_embeddings (
          entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(entity_type, entity_id, space_id) DO UPDATE SET
          partition_key = excluded.partition_key,
          dim = excluded.dim,
          quant = excluded.quant,
          scale = excluded.scale,
          vec_blob = excluded.vec_blob,
          content_hash = excluded.content_hash,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.entityType,
        input.entityId,
        (input.partitionKey ?? '').trim(),
        input.spaceId,
        dim,
        input.quant,
        scale,
        blob,
        input.contentHash,
        Date.now(),
      );
  }

  /** 原样写入已量化的实体向量 blob（供离线导出脚本复用已有向量）。 */
  upsertRawEntityEmbedding(input: {
    entityType: EntityVectorType;
    entityId: string;
    partitionKey?: string;
    spaceId: string;
    dim: number;
    quant: string;
    scale: number;
    vecBlob: Uint8Array;
    contentHash: string;
  }): void {
    this.assertOpen();
    this.vectors
      .prepare(
        `INSERT OR REPLACE INTO entity_embeddings (
          entity_type, entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.entityType,
        input.entityId,
        (input.partitionKey ?? '').trim(),
        input.spaceId,
        input.dim,
        input.quant,
        input.scale,
        input.vecBlob,
        input.contentHash,
        Date.now(),
      );
  }

  /** 读取指定实体类型与向量空间已写入的 content_hash，用于按需增量向量化。 */
  getEntityEmbeddingHashes(input: {
    entityType: EntityVectorType;
    spaceId: string;
    partitionKey?: string;
  }): Map<string, string> {
    this.assertOpen();
    const rows = (
      input.partitionKey
        ? this.vectors
            .prepare(
              'SELECT entity_id, content_hash FROM entity_embeddings WHERE entity_type = ? AND space_id = ? AND partition_key = ?',
            )
            .all(input.entityType, input.spaceId, input.partitionKey)
        : this.vectors
            .prepare(
              'SELECT entity_id, content_hash FROM entity_embeddings WHERE entity_type = ? AND space_id = ?',
            )
            .all(input.entityType, input.spaceId)
    ) as Array<{ entity_id?: string; content_hash?: string }>;
    const map = new Map<string, string>();
    for (const r of rows) {
      if (r.entity_id) map.set(String(r.entity_id), String(r.content_hash ?? ''));
    }
    return map;
  }

  /** 在指定实体类型与可选分区键（如 catalog_code）内执行余弦相似度召回。 */
  searchEntityVectors(input: {
    entityType: EntityVectorType;
    spaceId: string;
    queryVector: ArrayLike<number>;
    partitionKey?: string;
    limit?: number;
  }): Array<{ entity_id: string; score: number }> {
    this.assertOpen();
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    const rows = (
      input.partitionKey
        ? this.vectors
            .prepare(
              'SELECT entity_id, dim, quant, scale, vec_blob FROM entity_embeddings WHERE entity_type = ? AND space_id = ? AND partition_key = ?',
            )
            .all(input.entityType, input.spaceId, input.partitionKey)
        : this.vectors
            .prepare(
              'SELECT entity_id, dim, quant, scale, vec_blob FROM entity_embeddings WHERE entity_type = ? AND space_id = ?',
            )
            .all(input.entityType, input.spaceId)
    ) as Array<Record<string, unknown>>;

    const scored: Array<{ entity_id: string; score: number }> = [];
    for (const r of rows) {
      const vec = decodeVector(
        r.vec_blob as Uint8Array,
        Number(r.dim),
        String(r.quant),
        Number(r.scale ?? 1.0),
      );
      const sim = cosineSimilarity(input.queryVector, vec);
      scored.push({ entity_id: String(r.entity_id), score: sim });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** 写入精简系列指针（仅存 series_id + catalog_code + 系列名 + 代表 C 编号，零立创原文描述/参数/价格）。 */
  upsertSeriesVectorRef(ref: SeriesVectorRef): void {
    this.assertOpen();
    this.vectors
      .prepare(
        `INSERT INTO series_vector_refs (series_id, catalog_code, catalog_name, display_name, rep_lcsc_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(series_id) DO UPDATE SET
           catalog_code = excluded.catalog_code,
           catalog_name = CASE WHEN excluded.catalog_name <> '' THEN excluded.catalog_name ELSE series_vector_refs.catalog_name END,
           display_name = excluded.display_name,
           rep_lcsc_id = excluded.rep_lcsc_id,
           updated_at = excluded.updated_at`,
      )
      .run(
        ref.series_id,
        ref.catalog_code,
        ref.catalog_name || '',
        ref.display_name,
        normalizeLcscId(ref.rep_lcsc_id),
        Date.now(),
      );
  }

  getSeriesVectorRefsByIds(seriesIds: string[]): Map<string, SeriesVectorRef> {
    this.assertOpen();
    const out = new Map<string, SeriesVectorRef>();
    const clean = Array.from(new Set(seriesIds.filter(Boolean)));
    if (clean.length === 0) return out;
    const placeholders = clean.map(() => '?').join(',');
    const rows = this.vectors
      .prepare(`SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs WHERE series_id IN (${placeholders})`)
      .all(...clean) as Array<Record<string, unknown>>;
    for (const r of rows) {
      const sid = String(r.series_id);
      out.set(sid, {
        series_id: sid,
        catalog_code: String(r.catalog_code ?? ''),
        catalog_name: String(r.catalog_name ?? ''),
        display_name: String(r.display_name ?? ''),
        rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
      });
    }
    return out;
  }

  resolveCatalogCodeByName(catalogName: string): string | null {
    this.assertOpen();
    const clean = catalogName.trim();
    if (!clean) return null;
    const exact = this.vectors
      .prepare('SELECT catalog_code FROM series_vector_refs WHERE catalog_name = ? LIMIT 1')
      .get(clean) as { catalog_code?: string } | undefined;
    if (exact?.catalog_code) return exact.catalog_code;
    const fuzzy = this.vectors
      .prepare('SELECT catalog_code FROM series_vector_refs WHERE catalog_name LIKE ? LIMIT 1')
      .get(`%${clean}%`) as { catalog_code?: string } | undefined;
    return fuzzy?.catalog_code ?? null;
  }

  /** 在无本地 SQL 时支持跨多个 catalog_code 前缀执行分区向量召回。 */
  searchEntityVectorsByPrefixes(input: {
    entityType: EntityVectorType;
    spaceId: string;
    queryVector: ArrayLike<number>;
    partitionPrefixes?: string[];
    limit?: number;
  }): Array<{ entity_id: string; score: number }> {
    this.assertOpen();
    const limit = Math.max(1, Math.min(50, input.limit ?? 10));
    const prefixes = (input.partitionPrefixes ?? []).map((p) => p.trim()).filter(Boolean);
    let rows: Array<Record<string, unknown>>;
    if (prefixes.length === 0) {
      rows = this.vectors
        .prepare('SELECT entity_id, dim, quant, scale, vec_blob FROM entity_embeddings WHERE entity_type = ? AND space_id = ?')
        .all(input.entityType, input.spaceId) as Array<Record<string, unknown>>;
    } else {
      const clauses = prefixes.map(() => 'partition_key LIKE ?').join(' OR ');
      rows = this.vectors
        .prepare(
          `SELECT entity_id, dim, quant, scale, vec_blob FROM entity_embeddings
           WHERE entity_type = ? AND space_id = ? AND (${clauses})`,
        )
        .all(input.entityType, input.spaceId, ...prefixes.map((p) => `${p}%`)) as Array<Record<string, unknown>>;
    }
    const scored: Array<{ entity_id: string; score: number }> = [];
    for (const r of rows) {
      const vec = decodeVector(
        r.vec_blob as Uint8Array,
        Number(r.dim),
        String(r.quant),
        Number(r.scale ?? 1.0),
      );
      scored.push({ entity_id: String(r.entity_id), score: cosineSimilarity(input.queryVector, vec) });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /** 读取单条预存实体向量（供 Lite 模式免 Embedding 模型直接 vec-to-vec 余弦检索）。 */
  getEntityVector(
    entityType: EntityVectorType,
    entityId: string,
    spaceId: string,
  ): Float32Array | null {
    this.assertOpen();
    if (!entityId || !spaceId) return null;
    const row = this.vectors
      .prepare(
        'SELECT dim, quant, scale, vec_blob FROM entity_embeddings WHERE entity_type = ? AND entity_id = ? AND space_id = ?',
      )
      .get(entityType, entityId, spaceId) as Record<string, unknown> | undefined;
    if (!row || !row.vec_blob) return null;
    return decodeVector(
      row.vec_blob as Uint8Array,
      Number(row.dim),
      String(row.quant),
      Number(row.scale ?? 1.0),
    );
  }

  /**
   * 解析当前推理空间 ID（优先用户显式选定的空间，其次按向量数最多的空间兜底）。
   * - requireSeries=true：仅返回含 part_series 向量的空间（用于料找料 vec-to-vec）；
   * - requireSeries=false：返回任一已存在空间（支持仅含私有料/模组/经验卡的统一空间）。
   */
  resolveInferenceSpaceId(
    preferredSpaceId?: string,
    opts: { requireSeries?: boolean } = {},
  ): string | null {
    this.assertOpen();
    const requireSeries = opts.requireSeries === true;
    const pref = String(preferredSpaceId ?? '').trim();
    if (pref) {
      if (requireSeries) {
        const hit = this.vectors
          .prepare("SELECT COUNT(*) AS c FROM entity_embeddings WHERE entity_type = 'part_series' AND space_id = ?")
          .get(pref) as { c?: number } | undefined;
        if (Number(hit?.c ?? 0) > 0) return pref;
      } else {
        const hit = this.vectors
          .prepare('SELECT 1 AS ok FROM embedding_spaces WHERE space_id = ? LIMIT 1')
          .get(pref) as { ok?: number } | undefined;
        if (hit?.ok) return pref;
      }
    }
    if (requireSeries) {
      const best = this.vectors
        .prepare(
          `SELECT space_id, COUNT(*) AS c
           FROM entity_embeddings
           WHERE entity_type = 'part_series'
           GROUP BY space_id
           ORDER BY c DESC
           LIMIT 1`,
        )
        .get() as { space_id?: string; c?: number } | undefined;
      return best?.space_id && Number(best.c ?? 0) > 0 ? best.space_id : null;
    }
    const bestAny = this.vectors
      .prepare(
        `SELECT s.space_id,
                (SELECT COUNT(*) FROM entity_embeddings e WHERE e.space_id = s.space_id) AS c
         FROM embedding_spaces s
         ORDER BY c DESC, s.last_used_at DESC
         LIMIT 1`,
      )
      .get() as { space_id?: string; c?: number } | undefined;
    return bestAny?.space_id ? String(bestAny.space_id) : null;
  }

  /** 在精简系列指针表中按 series_id / rep_lcsc_id / 型号前缀定位锚点系列（0 模型、< 0.5ms）。 */
  findSeriesRefByAnchor(input: {
    seriesId?: string;
    lcscId?: string;
    mpn?: string;
    catalogCode?: string;
  }): SeriesVectorRef | null {
    this.assertOpen();
    const mapRow = (r: Record<string, unknown> | undefined): SeriesVectorRef | null => {
      if (!r || !r.series_id) return null;
      return {
        series_id: String(r.series_id),
        catalog_code: String(r.catalog_code ?? ''),
        catalog_name: String(r.catalog_name ?? ''),
        display_name: String(r.display_name ?? ''),
        rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
      };
    };
    if (input.seriesId?.trim()) {
      const hit = mapRow(
        this.vectors
          .prepare('SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs WHERE series_id = ? LIMIT 1')
          .get(input.seriesId.trim()) as Record<string, unknown> | undefined,
      );
      if (hit) return hit;
    }
    if (input.lcscId?.trim()) {
      const norm = normalizeLcscId(input.lcscId);
      const hit = mapRow(
        this.vectors
          .prepare('SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs WHERE rep_lcsc_id = ? LIMIT 1')
          .get(norm) as Record<string, unknown> | undefined,
      );
      if (hit) return hit;
    }
    if (input.mpn?.trim()) {
      const upper = input.mpn.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
      const cat = input.catalogCode?.trim() || '';
      const candidates = cat
        ? (this.vectors
            .prepare('SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs WHERE catalog_code = ?')
            .all(cat) as Array<Record<string, unknown>>)
        : (this.vectors
            .prepare("SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs WHERE UPPER(display_name) = ? OR ? LIKE UPPER(display_name) || '%' LIMIT 20")
            .all(upper, upper) as Array<Record<string, unknown>>);
      let best: Record<string, unknown> | null = null;
      let bestLen = 0;
      for (const r of candidates) {
        const name = String(r.display_name ?? '').toUpperCase();
        if (!name || name.length < 3) continue;
        if (upper === name) return mapRow(r);
        if (upper.startsWith(name) && name.length > bestLen) {
          best = r;
          bestLen = name.length;
        }
      }
      if (best) return mapRow(best);
    }
    return null;
  }

  /** Lite 模式无 Embedding 时的关键词/品类指针宽召回（供 Reranker 精排）。 */
  searchSeriesRefsByKeyword(input: {
    query: string;
    catalogPrefixes?: string[];
    limit?: number;
  }): SeriesVectorRef[] {
    this.assertOpen();
    const limit = Math.max(1, Math.min(40, input.limit ?? 16));
    const prefixes = (input.catalogPrefixes ?? []).map((p) => p.trim()).filter(Boolean);
    const tokens = input.query
      .trim()
      .toUpperCase()
      .split(/[\s,，;；|/()（）]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2)
      .slice(0, 6);

    const rows = (
      prefixes.length > 0
        ? this.vectors
            .prepare(
              `SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id
               FROM series_vector_refs
               WHERE ${prefixes.map(() => 'catalog_code LIKE ?').join(' OR ')}
               LIMIT 400`,
            )
            .all(...prefixes.map((p) => `${p}%`))
        : this.vectors
            .prepare(
              'SELECT series_id, catalog_code, catalog_name, display_name, rep_lcsc_id FROM series_vector_refs',
            )
            .all()
    ) as Array<Record<string, unknown>>;

    const scored: Array<{ ref: SeriesVectorRef; score: number }> = [];
    for (const r of rows) {
      const display = String(r.display_name ?? '');
      const catName = String(r.catalog_name ?? '');
      const hay = `${display} ${catName}`.toUpperCase();
      let score = 0;
      for (const tok of tokens) {
        if (display.toUpperCase() === tok) score += 10;
        else if (display.toUpperCase().startsWith(tok)) score += 6;
        else if (tok.startsWith(display.toUpperCase()) && display.length >= 4) score += 5;
        else if (hay.includes(tok)) score += 2;
      }
      if (score > 0 || (tokens.length === 0 && prefixes.length > 0)) {
        scored.push({
          ref: {
            series_id: String(r.series_id),
            catalog_code: String(r.catalog_code ?? ''),
            catalog_name: catName,
            display_name: display,
            rep_lcsc_id: String(r.rep_lcsc_id ?? ''),
          },
          score: score || 1,
        });
      }
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.ref);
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
