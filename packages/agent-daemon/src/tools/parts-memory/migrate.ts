import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from '../sqliteCompat.js';
import { TRUST_RANK, normalizeLcscId } from './typesAndHelpers.js';
import { refreshPartFtsRow } from './vectorAndFts.js';
import {
  UNIFIED_CORE_SCHEMA,
  listColumns,
  listTables,
  renameWithSidecarsToBak,
} from './schema.js';
import { mergeBusinessDatabase } from './mergeDb.js';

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
