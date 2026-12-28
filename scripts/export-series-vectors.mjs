#!/usr/bin/env bun
/**
 * 离线导出可开源分发的轻量化系列向量种子库（parts-vectors-seed.db）。
 *
 * 严格合规与瘦身原则：
 * - 只写入：256 维不可逆 int8 数学向量（entity_embeddings）+ 三列最小指针（series_vector_refs: series_id, catalog_code, catalog_name, display_name, rep_lcsc_id）；
 * - 绝不写入：任何立创原始描述、参数表、价格、库存、PDF 链接或用户私有 part_embeddings；
 * - 单文件 VACUUM + journal_mode=DELETE 收敛，4,550 个系列仅 ~1.8 MB，随开源包分发零负担；
 * - 无本地 lcsc-catalog.db 时，运行时通过此向量库召回 C 编号，再现场向官方 pro.lceda.cn / wmsc 抓实时库存和价格。
 *
 * 用法：
 *   bun scripts/export-series-vectors.mjs
 *   bun scripts/export-series-vectors.mjs --catalog release/agent/pi-home/memory/lcsc-catalog.db --out packages/agent-assets/memory/parts-vectors-seed.db
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';

class DatabaseSync {
  constructor(location, opts = {}) {
    this.readonly = Boolean(opts.readOnly ?? opts.readonly);
    this.raw = new Database(location, this.readonly ? { readonly: true } : { create: true });
    this.closed = false;
  }
  exec(sql) {
    this.raw.exec(sql);
  }
  prepare(sql) {
    const stmt = this.raw.prepare(sql);
    return {
      all: (...params) => stmt.all(...params),
      get: (...params) => {
        const row = stmt.get(...params);
        return row === null ? undefined : row;
      },
      run: (...params) => stmt.run(...params),
    };
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.readonly) {
      try {
        this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // Ignore on locked or read-only databases.
      }
    }
    this.raw.close(true);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

const storeMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/partsMemoryStore.js`);
const provMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/partsMemoryProviders.js`);
const cfgMod = await import(`file:///${repoRoot.replace(/\\/g, '/')}/packages/agent-daemon/dist/tools/toolsConfig.js`);

function parseArgs(argv) {
  const defaultUnifiedDb = path.join(repoRoot, 'data', 'memory', 'parts-memory.db');
  const defaultLegacyDb = path.join(repoRoot, 'release', 'agent', 'pi-home', 'memory', 'lcsc-catalog.db');
  const args = {
    catalogDb: fs.existsSync(defaultUnifiedDb) ? defaultUnifiedDb : defaultLegacyDb,
    outDb: path.join(repoRoot, 'packages', 'agent-assets', 'memory', 'parts-vectors-seed.db'),
    modelsCacheDir: path.join(repoRoot, 'release', 'agent', 'pi-home', 'models-cache'),
    batchSize: 64,
    quant: 'int8',
    dimensions: 256,
    device: process.platform === 'win32' ? 'webgpu' : 'cpu',
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--catalog' && argv[i + 1]) args.catalogDb = path.resolve(argv[++i]);
    else if (a === '--out' && argv[i + 1]) args.outDb = path.resolve(argv[++i]);
    else if (a === '--models-cache' && argv[i + 1]) args.modelsCacheDir = path.resolve(argv[++i]);
    else if (a === '--batch-size' && argv[i + 1]) args.batchSize = Math.max(8, Math.min(256, Number(argv[++i]) || 64));
    else if (a === '--device' && argv[i + 1]) args.device = String(argv[++i]).trim().toLowerCase();
  }
  return args;
}

const args = parseArgs(process.argv);
if (!fs.existsSync(args.catalogDb)) {
  console.error(`找不到源参数库: ${args.catalogDb}`);
  process.exit(1);
}

// 只读打开源库（自动兼容统一 parts-memory.db 的 parts_series 表与历史 lcsc-catalog.db 的 lcsc_series 表）
const catDb = new DatabaseSync(args.catalogDb, { readOnly: true });
const existingSeriesTables = new Set(
  catDb
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('parts_series', 'lcsc_series')")
    .all()
    .map((r) => String(r.name)),
);
const seriesTable = existingSeriesTables.has('parts_series')
  ? 'parts_series'
  : existingSeriesTables.has('lcsc_series')
    ? 'lcsc_series'
    : null;
if (!seriesTable) {
  catDb.close();
  console.error(`源数据库 ${args.catalogDb} 中缺少 parts_series 或 lcsc_series 表`);
  process.exit(1);
}
const seriesRows = catDb
  .prepare(
    `SELECT series_id, catalog_code, catalog_name, display_name, official_series, rep_lcsc_id,
            overview_text, feature_bullets_json, function_tags_json, content_hash
     FROM ${seriesTable}
     WHERE catalog_code <> '' AND rep_lcsc_id <> ''
     ORDER BY catalog_code, series_id`,
  )
  .all();
catDb.close();

console.log(`[export-vectors] 读取源表 ${seriesTable} (${args.catalogDb}): ${seriesRows.length} 个系列 | 目标: ${args.outDb}`);

const embedCfg = {
  ...cfgMod.DEFAULT_PARTS_MEMORY_CONFIG.embedding,
  provider: 'local-onnx',
  modelId: 'onnx-community/embeddinggemma-2-ONNX',
  dimensions: args.dimensions,
  quantization: args.quant,
  device: args.device,
};

const driver = provMod.createEmbeddingDriver(embedCfg, { modelsCacheDir: args.modelsCacheDir });
console.log(`[export-vectors] 请求加速设备: ${embedCfg.device} | batchSize=${args.batchSize} | dim=${args.dimensions} | quant=${args.quant}`);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-seed-'));
const tmpStore = new storeMod.PartsMemoryStore({ memoryDir: tmpDir, seedVectors: false });

const safeArr = (raw) => {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
};

const t0 = Date.now();
let embedded = 0;
let reused = 0;
let spaceId = '';

// 增量复用现有种子库中 content_hash 未变的已算向量，大幅提速（仅重算新增/变更系列）
const reusableMap = new Map();
if (fs.existsSync(args.outDb)) {
  try {
    const prevDb = new DatabaseSync(args.outDb, { readOnly: true });
    const prevRows = prevDb
      .prepare(
        `SELECT entity_id, partition_key, space_id, dim, quant, scale, vec_blob, content_hash
         FROM entity_embeddings
         WHERE entity_type = 'part_series' AND dim = ? AND quant = ?`,
      )
      .all(args.dimensions, args.quant);
    for (const r of prevRows) {
      reusableMap.set(`${r.entity_id}\0${r.content_hash}`, r);
    }
    prevDb.close();
  } catch {
    // ignore incompatible previous seed DB
  }
}

try {
  const pendingRows = [];
  for (const s of seriesRows) {
    const key = `${s.series_id}\0${s.content_hash}`;
    const hit = reusableMap.get(key);
    if (hit) {
      if (!spaceId) {
        spaceId = String(hit.space_id);
        tmpStore.touchSpace(spaceId, {
          provider: embedCfg.provider,
          modelId: embedCfg.modelId,
          dim: Number(hit.dim),
          quant: String(hit.quant),
        });
      }
      // 直接原样拷贝已量化的 int8 向量 blob
      tmpStore.upsertRawEntityEmbedding({
        entityType: 'part_series',
        entityId: String(s.series_id),
        partitionKey: String(s.catalog_code),
        spaceId,
        dim: Number(hit.dim),
        quant: String(hit.quant),
        scale: Number(hit.scale),
        vecBlob: hit.vec_blob,
        contentHash: String(s.content_hash ?? ''),
      });
      tmpStore.upsertSeriesVectorRef({
        series_id: String(s.series_id),
        catalog_code: String(s.catalog_code),
        catalog_name: String(s.catalog_name ?? ''),
        display_name: String(s.display_name ?? ''),
        rep_lcsc_id: String(s.rep_lcsc_id ?? ''),
      });
      reused += 1;
    } else {
      pendingRows.push(s);
    }
  }
  console.log(`[export-vectors] 增量复用已有向量: ${reused} 个 | 本轮新算: ${pendingRows.length} 个`);

  for (let i = 0; i < pendingRows.length; i += args.batchSize) {
    const batch = pendingRows.slice(i, i + args.batchSize);
    const docs = batch.map((s) =>
      [
        s.display_name,
        s.official_series,
        s.catalog_name,
        String(s.overview_text ?? '').slice(0, 260),
        safeArr(s.feature_bullets_json).slice(0, 3).join(' ').slice(0, 220),
        safeArr(s.function_tags_json).slice(0, 10).join(' '),
      ]
        .filter(Boolean)
        .join(' | '),
    );

    const vecs = await driver.embed(docs, 'doc');
    if (!vecs || vecs.length !== batch.length) {
      throw new Error(`Batch ${i} embedding failed: ${driver.lastError ?? 'empty vectors'}`);
    }

    if (!spaceId) {
      spaceId = provMod.computeEmbeddingSpaceId(embedCfg, vecs[0].length);
      tmpStore.touchSpace(spaceId, {
        provider: embedCfg.provider,
        modelId: embedCfg.modelId,
        dim: vecs[0].length,
        quant: embedCfg.quantization,
      });
    }

    for (let j = 0; j < batch.length; j += 1) {
      const s = batch[j];
      const vec = vecs[j];
      if (!vec || vec.length === 0) continue;
      tmpStore.upsertEntityEmbedding({
        entityType: 'part_series',
        entityId: String(s.series_id),
        partitionKey: String(s.catalog_code),
        spaceId,
        vector: vec,
        quant: embedCfg.quantization,
        contentHash: String(s.content_hash ?? ''),
      });
      tmpStore.upsertSeriesVectorRef({
        series_id: String(s.series_id),
        catalog_code: String(s.catalog_code),
        catalog_name: String(s.catalog_name ?? ''),
        display_name: String(s.display_name ?? ''),
        rep_lcsc_id: String(s.rep_lcsc_id ?? ''),
      });
      embedded += 1;
    }

    if (i === 0) {
      console.log(
        `[export-vectors] 首个 batch 完成 | 实际设备=${driver.activeDevice ?? 'unknown'} (${driver.activeDtype ?? 'unknown'})${driver.fallbackWarning ? ` | 告警=${driver.fallbackWarning}` : ''}`,
      );
    }

    if ((i + batch.length) % 512 === 0 || i + batch.length >= pendingRows.length) {
      const sec = (Date.now() - t0) / 1000;
      const rate = embedded / Math.max(0.1, sec);
      const etaMin = ((pendingRows.length - embedded) / Math.max(0.1, rate) / 60).toFixed(1);
      console.log(
        `[export-vectors] 进度 新算 ${embedded}/${pendingRows.length} (总计 ${reused + embedded}/${seriesRows.length} | ${sec.toFixed(1)}s | ${rate.toFixed(1)}/s | ETA ${etaMin}m)`,
      );
    }
  }

  tmpStore.close();
  driver.dispose();

  // 收敛成纯净单文件（DELETE 日志 + 删除用不到的空表 part_embeddings + VACUUM）
  const packDb = new DatabaseSync(path.join(tmpDir, 'parts-vectors.db'));
  try {
    packDb.exec('DROP TABLE IF EXISTS part_embeddings;');
    packDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    packDb.exec('PRAGMA journal_mode = DELETE;');
    packDb.exec('VACUUM;');
  } finally {
    packDb.close();
  }

  fs.mkdirSync(path.dirname(args.outDb), { recursive: true });
  fs.copyFileSync(path.join(tmpDir, 'parts-vectors.db'), args.outDb);
  const sizeMb = (fs.statSync(args.outDb).size / (1024 * 1024)).toFixed(2);
  console.log(
    `[export-vectors] 导出完成: ${args.outDb} -> ${sizeMb} MB | series=${reused + embedded} (reused=${reused}, new=${embedded}) | space=${spaceId} | 耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`,
  );
} finally {
  try {
    tmpStore.close();
  } catch {
    // ignore
  }
  try {
    driver.dispose();
  } catch {
    // ignore
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
