import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from '../sqliteCompat.js';
import {
  resolveMemoryDir,
  type MemoryTrustLevel,
  type MemoryVectorQuant,
  type PartTrustLevel,
} from '../toolsConfig.js';
import {
  LCSC_ID_RE,
  LIBRARY_TIERS,
  MAX_NOTES_CHARS,
  PRIVATE_PART_SQL_PREDICATE,
  TRUST_RANK,
  cleanStringRecord,
  cleanTags,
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
  toSemanticValues,
  type DatasheetFactRecord,
  type EmbeddingSpaceInfo,
  type EntityMissingBreakdown,
  type EntityVectorType,
  type ExportPrivateAssetsResult,
  type IndexableLessonRow,
  type IndexableModuleRow,
  type IndexableSeriesRow,
  type KnowledgePackageMergeReport,
  type ListPartsFilter,
  type PartCandidate,
  type PartCatalogEnrichment,
  type PartMemoryRecord,
  type PartProjectUsage,
  type PartUpsertInput,
  type PartUpsertResult,
  type PartsLibraryTier,
  type PartsMemorySearchFilters,
  type PartsMemoryStats,
  type PartsSearchScope,
  type RestoreSeedVectorsResult,
} from './typesAndHelpers.js';
import {
  buildFtsMatchExpressions,
  cosineSimilarity,
  decodeVector,
  encodeFloat16,
  encodeInt8,
  refreshPartFtsRow,
} from './vectorAndFts.js';
import {
  CORE_PRAGMAS,
  EXPORT_PRIVATE_SCHEMA,
  PARTS_COLUMNS_ALL,
  VECTOR_SCHEMA,
  fileSizeWithSidecars,
  listTables,
  resolveDefaultVectorSeedPath,
  type SeriesVectorRef,
} from './schema.js';
import { mergeBusinessDatabase } from './mergeDb.js';
import { ensureUnifiedCoreSchemaAndMigrate } from './migrate.js';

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
