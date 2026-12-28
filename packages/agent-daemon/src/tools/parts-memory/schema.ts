import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DatabaseSync } from '../sqliteCompat.js';
import { parseJsonArray } from './typesAndHelpers.js';
import { buildCompactFtsText } from './vectorAndFts.js';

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

export const EXPORT_PRIVATE_SCHEMA = `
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
export const VECTOR_SCHEMA = `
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
      const assetSeed = path.resolve(here, '..', '..', '..', '..', 'agent-assets', 'memory', 'parts-vectors-seed.db');
      if (fs.existsSync(assetSeed)) return assetSeed;
    } catch {
      // ignore
    }
  }
  return null;
}

export function fileSizeWithSidecars(filePath: string): number {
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

export function listTables(db: DatabaseSync, schema = 'main'): Set<string> {
  const rows = db
    .prepare(`SELECT name FROM ${schema}.sqlite_master WHERE type IN ('table', 'view')`)
    .all() as Array<{ name?: string }>;
  return new Set(rows.map((r) => String(r.name ?? '')));
}

export function listColumns(db: DatabaseSync, table: string, schema = 'main'): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name?: string }>;
    return new Set(rows.map((r) => String(r.name ?? '')));
  } catch {
    return new Set();
  }
}

export function renameWithSidecarsToBak(filePath: string): void {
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

export const PARTS_COLUMNS_ALL = [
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

export function buildSeriesFtsText(s: Record<string, unknown>): string {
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

export function buildModuleFtsTextFromRow(m: Record<string, unknown>): string {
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

export function buildLessonFtsTextFromRow(l: Record<string, unknown>): string {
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
