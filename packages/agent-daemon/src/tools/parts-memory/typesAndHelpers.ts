import crypto from 'node:crypto';
import type { MemoryTrustLevel, PartTrustLevel } from '../toolsConfig.js';

export const LCSC_ID_RE = /^C\d{3,}$/i;
export const LIBRARY_TIERS = new Set(['basic', 'preferred', 'extended', 'unknown']);
export const TRUST_RANK: Record<PartTrustLevel, number> = {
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

export function stableJsonRecord(rec: Record<string, string> | undefined): string {
  if (!rec) return '{}';
  const out: Record<string, string> = {};
  for (const key of Object.keys(rec).sort()) {
    out[key] = String(rec[key] ?? '');
  }
  return JSON.stringify(out);
}

export function stableJsonArray(values: string[] | undefined): string {
  if (!values) return '[]';
  return JSON.stringify(values.map((v) => String(v ?? '')));
}

export function parseJsonObject(raw: unknown): Record<string, string> {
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

export function parseJsonArray<T>(raw: unknown, validate: (v: unknown) => v is T): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    if (Array.isArray(parsed)) return parsed.filter(validate);
  } catch {
    // ignore malformed json
  }
  return [];
}

export function isProjectUsage(value: unknown): value is PartProjectUsage {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.project === 'string' && typeof rec.taskId === 'string';
}

export function rowToRecord(row: Record<string, unknown>): PartMemoryRecord {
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

export function toSemanticValues(part: {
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
export const MAX_NOTES_CHARS = 2000;
const MAX_TAGS = 32;

export function mergeProjects(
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

export function mergeNotes(existing: string, incoming: string | undefined): string {
  const next = (incoming ?? '').trim();
  if (!next) return existing;
  if (!existing) return next.slice(0, MAX_NOTES_CHARS);
  if (existing.includes(next)) return existing;
  return `${existing} | ${next}`.slice(0, MAX_NOTES_CHARS);
}

export function mergeTags(existing: string[], incoming: string[] | undefined): string[] {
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

export function cleanTags(incoming: string[] | undefined): string[] {
  return mergeTags([], incoming);
}

export function cleanStringRecord(incoming: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(incoming ?? {})) {
    const key = String(k).trim();
    if (!key) continue;
    const val = String(v ?? '').trim();
    if (val) out[key] = val;
  }
  return out;
}

export function pickText(incoming: string | undefined, existing: string): string {
  const next = (incoming ?? '').trim();
  return next ? next : existing;
}
