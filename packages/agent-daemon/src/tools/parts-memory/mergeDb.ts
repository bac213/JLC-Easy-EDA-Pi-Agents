import fs from 'node:fs';
import type { DatabaseSync } from '../sqliteCompat.js';
import type { PartTrustLevel } from '../toolsConfig.js';
import {
  LIBRARY_TIERS,
  TRUST_RANK,
  computePartContentHash,
  isProjectUsage,
  mergeNotes,
  mergeProjects,
  mergeTags,
  normalizeLcscId,
  parseJsonArray,
  parseJsonObject,
  pickText,
  rowToRecord,
  stableJsonArray,
  stableJsonRecord,
  toSemanticValues,
  type KnowledgePackageMergeReport,
  type PartProjectUsage,
  type PartsLibraryTier,
} from './typesAndHelpers.js';
import { refreshPartFtsRow } from './vectorAndFts.js';
import {
  PARTS_COLUMNS_ALL,
  buildLessonFtsTextFromRow,
  buildModuleFtsTextFromRow,
  buildSeriesFtsText,
  listTables,
} from './schema.js';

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
