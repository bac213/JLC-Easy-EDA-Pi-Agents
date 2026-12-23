import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from '../dist/tools/sqliteCompat.js';
import {
  PartsMemoryStore,
  cosineSimilarity,
  decodeFloat16,
  decodeInt8,
  encodeFloat16,
  encodeInt8,
} from '../dist/tools/partsMemoryStore.js';
import { computeEmbeddingSpaceId } from '../dist/tools/partsMemoryProviders.js';
import {
  createPartsMemoryService,
  getPartsMemoryService,
  resetPartsMemoryService,
} from '../dist/tools/partsMemoryService.js';
import { LcscCatalogStore } from '../dist/tools/lcscCatalogStore.js';
import { SubcircuitStore } from '../dist/tools/subcircuitStore.js';
import { LessonSkillStore } from '../dist/tools/lessonSkillStore.js';
import { sanitizeToolsConfig } from '../dist/tools/toolsConfig.js';
import { submitModuleArtifact } from '../dist/tools/workflowService.js';

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeEmbed(text) {
  const v = new Array(8).fill(0);
  const s = String(text);
  if (s.includes('降压')) v[0] = 1;
  if (s.includes('贴片电阻')) v[1] = 1;
  if (s.includes('AMS1117')) v[2] = 1;
  if (s.includes('100nF')) v[3] = 1;
  const norm = Math.hypot(...v) || 1;
  return v.map((x) => x / norm);
}

function makeMockFetch(calls) {
  return async (url, init) => {
    const body = init && init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: String(url), body });
    if (String(url).endsWith('/embeddings')) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({ data: inputs.map((t) => ({ embedding: fakeEmbed(t) })) }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (String(url).endsWith('/rerank')) {
      const docs = Array.isArray(body.documents) ? body.documents : [];
      const results = docs
        .map((d, index) => ({
          index,
          relevance_score: String(d).includes('AMS1117') ? 0.9 : 0.1,
        }))
        .sort((a, b) => b.relevance_score - a.relevance_score);
      return new Response(JSON.stringify({ results }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('{}', { status: 404 });
  };
}

function mockMemoryConfig() {
  return sanitizeToolsConfig({
    memory: {
      enabled: true,
      embedding: {
        provider: 'openai-compatible',
        modelId: 'mock-embed',
        baseUrl: 'https://mock.local',
        dimensions: 8,
        quantization: 'fp16',
      },
      reranker: {
        provider: 'rerank-api',
        modelId: 'mock-rerank',
        baseUrl: 'https://mock.local',
        topK: 8,
      },
    },
  });
}

function seedParts(store) {
  store.upsertPart({
    lcsc_id: 'C2687116',
    mpn: 'AMS1117-3.3',
    brand: 'AMS',
    pkg: 'SOT-223',
    value: '3.3V',
    library_type: 'basic',
    notes: '降压线性稳压器，输入端需 10uF 陶瓷电容',
    trust_level: 'verified',
  });
  store.upsertPart({
    lcsc_id: 'C14663',
    mpn: 'RC0402FR-0710KL',
    brand: 'YAGEO',
    pkg: '0402',
    value: '10k',
    library_type: 'basic',
    notes: '贴片电阻 低噪 精密',
  });
  store.upsertPart({
    lcsc_id: 'C1525',
    mpn: 'CL10B104KB8NNNC',
    brand: 'Samsung',
    pkg: '0603',
    value: '100nF',
    library_type: 'extended',
    notes: '贴片电容 可用于防反接保护旁路',
  });
}

test('tools-config memory section is sanitized with safe defaults and clamping', () => {
  const cfg = sanitizeToolsConfig({
    search: { provider: 'tavily' },
    vision: { enabled: true, provider: 'mistral' },
    ocr: { enabled: true },
    memory: {
      maxVectorSpaces: 99,
      reranker: { topK: 999 },
      embedding: { provider: 'bogus-provider', quantization: 'nope' },
    },
  });
  assert.equal(cfg.memory.enabled, true);
  assert.equal(cfg.memory.autoIngestOnSelectionFinalize, true);
  assert.equal(cfg.memory.defaultTrustOnIngest, 'candidate');
  assert.equal(cfg.memory.rerankSearchParts, true);
  assert.equal(cfg.memory.maxVectorSpaces, 10);
  assert.equal(cfg.memory.reranker.topK, 50);
  assert.equal(cfg.memory.embedding.provider, 'disabled');
  assert.equal(cfg.memory.embedding.quantization, 'int8');
  assert.equal(cfg.memory.embedding.modelId, 'onnx-community/embeddinggemma-2-ONNX');
  assert.equal(cfg.memory.reranker.modelId, 'onnx-community/gte-multilingual-reranker-base');
  assert.equal(cfg.memory.summarizer.enabled, false);
  // existing sections must be preserved
  assert.equal(cfg.search.provider, 'tavily');
  assert.equal(cfg.vision.enabled, true);
  assert.equal(cfg.ocr.enabled, true);

  const legacy = sanitizeToolsConfig({});
  assert.equal(legacy.memory.enabled, true);
  assert.equal(legacy.memory.maxVectorSpaces, 2);
  assert.equal(legacy.memory.reranker.topK, 16);
  assert.equal(legacy.memory.embedding.dimensions, 256);

  const low = sanitizeToolsConfig({ memory: { maxVectorSpaces: 0, reranker: { topK: 1 } } });
  assert.equal(low.memory.maxVectorSpaces, 1);
  assert.equal(low.memory.reranker.topK, 4);

  const webgpuCfg = sanitizeToolsConfig({
    memory: {
      embedding: { provider: 'local-onnx', device: 'webgpu' },
      reranker: { provider: 'local-onnx', device: 'auto' },
    },
  });
  assert.equal(webgpuCfg.memory.embedding.device, 'webgpu');
  assert.equal(webgpuCfg.memory.reranker.device, 'auto');
});

test('parts memory uses two physically separate SQLite DBs with anti-bloat pragmas', () => {
  const dir = tmpDir('parts-mem-split-');
  const store = new PartsMemoryStore({ memoryDir: dir });
  let snapshot;
  try {
    seedParts(store);
    const corePath = path.join(dir, 'parts-memory.db');
    const vectorPath = path.join(dir, 'parts-vectors.db');
    assert.ok(fs.existsSync(corePath));
    assert.ok(fs.existsSync(vectorPath));
    snapshot = store.getPragmaSnapshot();
  } finally {
    store.close();
  }

  const core = new DatabaseSync(path.join(dir, 'parts-memory.db'));
  const vectors = new DatabaseSync(path.join(dir, 'parts-vectors.db'));
  try {
    assert.equal(String(core.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(String(vectors.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
    assert.equal(Number(core.prepare('PRAGMA auto_vacuum').get().auto_vacuum), 2);
    assert.equal(Number(vectors.prepare('PRAGMA auto_vacuum').get().auto_vacuum), 2);
    // connection scoped pragmas must be verified on the live store connections
    assert.equal(Number(snapshot.core.synchronous), 1);
    assert.equal(Number(snapshot.vectors.synchronous), 1);
    assert.equal(Number(snapshot.core.journal_size_limit), 16777216);
    assert.equal(Number(snapshot.vectors.journal_size_limit), 16777216);
    assert.equal(Number(snapshot.core.wal_autocheckpoint), 1000);
    assert.equal(Number(snapshot.vectors.wal_autocheckpoint), 1000);

    assert.ok(core.prepare("SELECT name FROM sqlite_master WHERE name = 'parts_fts'").get());
    assert.ok(core.prepare("SELECT name FROM sqlite_master WHERE name = 'parts'").get());
    assert.equal(core.prepare("SELECT name FROM sqlite_master WHERE name = 'parts_memory'").get(), undefined);
    assert.equal(vectors.prepare("SELECT name FROM sqlite_master WHERE name = 'parts_fts'").get(), undefined);
    assert.equal(vectors.prepare("SELECT name FROM sqlite_master WHERE name = 'part_embeddings'").get(), undefined);
    const vecTables = vectors
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    assert.deepEqual(vecTables, ['embedding_spaces', 'entity_embeddings', 'series_vector_refs']);
  } finally {
    core.close();
    vectors.close();
  }
});

test('FTS5 recalls CJK + English queries and honours hard filters', () => {
  const dir = tmpDir('parts-mem-fts-');
  const store = new PartsMemoryStore({ memoryDir: dir });
  try {
    seedParts(store);
    store.upsertPart({
      lcsc_id: 'C99999',
      mpn: 'BAD-PART',
      pkg: '0402',
      notes: '降压 贴片电阻 黑名单料',
      blacklisted: true,
    });

    const zh = store.searchFtsCandidates('降压', {}, 10);
    assert.ok(zh.some((c) => c.part.lcsc_id === 'C2687116'));

    const zh2 = store.searchFtsCandidates('贴片电阻', {}, 10);
    assert.ok(zh2.some((c) => c.part.lcsc_id === 'C14663'));

    const en = store.searchFtsCandidates('AMS1117', {}, 10);
    assert.equal(en[0].part.lcsc_id, 'C2687116');

    const pkgFiltered = store.searchFtsCandidates('贴片', { pkg: '0402' }, 10);
    assert.deepEqual(pkgFiltered.map((c) => c.part.lcsc_id), ['C14663']);

    const basicOnly = store.searchFtsCandidates('贴片', { basic_only: true }, 10);
    assert.ok(basicOnly.length > 0);
    assert.ok(basicOnly.every((c) => ['basic', 'preferred'].includes(c.part.library_type)));

    const verifiedOnly = store.searchFtsCandidates('降压', { verified_only: true }, 10);
    assert.deepEqual(verifiedOnly.map((c) => c.part.lcsc_id), ['C2687116']);

    // blacklisted parts are excluded by default
    const withBlack = store.searchFtsCandidates('降压', { include_blacklisted: true }, 10);
    assert.ok(withBlack.some((c) => c.part.lcsc_id === 'C99999'));
    assert.ok(!zh.some((c) => c.part.lcsc_id === 'C99999'));

    // FTS special characters must be escaped, never raise
    const escaped = store.searchFtsCandidates('AMS1117-3.3/SOT-223*', {}, 10);
    assert.ok(escaped.some((c) => c.part.lcsc_id === 'C2687116'));

    // empty query degrades to trust + use_count ordering
    const empty = store.searchFtsCandidates('', {}, 10);
    assert.equal(empty.length, 3);
    assert.equal(empty[0].part.lcsc_id, 'C2687116');

    const listed = store.listParts({ query: '贴片电容', limit: 5 });
    assert.ok(listed.items.some((p) => p.lcsc_id === 'C1525'));
  } finally {
    store.close();
  }
});

test('hot-field-only updates keep content_hash, FTS row and derived vectors intact', () => {
  const dir = tmpDir('parts-mem-hot-');
  const store = new PartsMemoryStore({ memoryDir: dir });
  try {
    const created = store.upsertPart({
      lcsc_id: 'C14663',
      mpn: 'RC0402FR-0710KL',
      pkg: '0402',
      notes: '贴片电阻 低噪',
    });
    const spaceId = 'openai-compatible:mock:8:fp16';
    store.touchSpace(spaceId, { provider: 'openai-compatible', modelId: 'mock', dim: 8, quant: 'fp16' });
    store.saveEmbedding('C14663', spaceId, fakeEmbed('贴片电阻'), 'fp16', created.part.content_hash);

    const before = store.getPart('C14663');
    const hot = store.upsertPart({
      lcsc_id: 'C14663',
      increment_use_count: true,
      trust_level: 'verified',
      blacklisted: true,
      projects: [{ project: 'Demo', taskId: 'T1', module: 'Power', usedAt: Date.now() }],
    });
    const after = store.getPart('C14663');

    assert.equal(hot.contentChanged, false);
    assert.equal(after.content_hash, before.content_hash);
    assert.equal(after.use_count, before.use_count + 1);
    assert.equal(after.trust_level, 'verified');
    assert.equal(after.blacklisted, true);
    assert.equal(after.projects.length, 1);

    // vector survived the hot update
    const vecHits = store.searchVectorCandidates(
      spaceId,
      fakeEmbed('贴片电阻'),
      { include_blacklisted: true },
      5,
    );
    assert.equal(vecHits.length, 1);
    assert.equal(vecHits[0].part.lcsc_id, 'C14663');
    assert.ok(vecHits[0].score > 0.99);

    // FTS row survived the hot update
    const ftsHits = store.searchFtsCandidates('贴片电阻', { include_blacklisted: true }, 5);
    assert.equal(ftsHits.length, 1);

    // a semantic change must invalidate the derived vector
    const semantic = store.upsertPart({ lcsc_id: 'C14663', notes: '改用 0603 封装' });
    assert.equal(semantic.contentChanged, true);
    assert.notEqual(semantic.part.content_hash, before.content_hash);
    const afterSemantic = store.searchVectorCandidates(
      spaceId,
      fakeEmbed('贴片电阻'),
      { include_blacklisted: true },
      5,
    );
    assert.equal(afterSemantic.length, 0);
  } finally {
    store.close();
  }
});

test('a re-ingest that only fills datasheet_path still persists it and keeps FTS/vectors intact', () => {
  const dir = tmpDir('parts-mem-dsheet-');
  const store = new PartsMemoryStore({ memoryDir: dir });
  try {
    const base = {
      lcsc_id: 'C6186',
      mpn: 'AMS1117-3.3',
      pkg: 'SOT-223',
      pins: { '1': 'GND', '2': 'VOUT' },
      eda_device_uuid: 'uuid-u1',
      notes: '低压差线性稳压器',
    };
    const created = store.upsertPart(base);
    assert.equal(created.created, true);
    assert.equal(created.part.datasheet_path, '');

    const spaceId = 'openai-compatible:mock:8:fp16';
    store.touchSpace(spaceId, {
      provider: 'openai-compatible',
      modelId: 'mock',
      dim: 8,
      quant: 'fp16',
    });
    store.saveEmbedding('C6186', spaceId, fakeEmbed('降压'), 'fp16', created.part.content_hash);

    // datasheet_path is excluded from content_hash, so this lands in the hot-field branch
    // and used to be dropped without any error.
    const filled = store.upsertPart({
      ...base,
      datasheet_path: '.eda-agent/datasheets/C6186.pdf',
    });
    assert.equal(filled.contentChanged, false);
    assert.equal(filled.part.datasheet_path, '.eda-agent/datasheets/C6186.pdf');
    assert.equal(filled.part.content_hash, created.part.content_hash);

    assert.equal(store.searchFtsCandidates('低压差', {}, 5).length, 1);
    const vecHits = store.searchVectorCandidates(spaceId, fakeEmbed('降压'), {}, 5);
    assert.equal(vecHits.length, 1);
    assert.equal(vecHits[0].part.lcsc_id, 'C6186');
  } finally {
    store.close();
  }
});

test('fp16 / int8 quantization round-trips and cosine similarity ranks correctly', () => {
  const vec = Array.from({ length: 64 }, (_, i) => Math.sin(i / 3) * 0.9);

  const fp16 = encodeFloat16(vec);
  assert.equal(fp16.byteLength, 128);
  const decoded = decodeFloat16(fp16, 64);
  let maxErr = 0;
  for (let i = 0; i < vec.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(decoded[i] - vec[i]));
  }
  assert.ok(maxErr < 1e-2, `fp16 error too large: ${maxErr}`);

  const q8 = encodeInt8(vec);
  assert.equal(q8.blob.byteLength, 64);
  const maxAbs = Math.max(...vec.map((v) => Math.abs(v)));
  assert.ok(Math.abs(q8.scale - maxAbs / 127) < 1e-12);
  const decoded8 = decodeInt8(q8.blob, 64, q8.scale);
  let maxErr8 = 0;
  for (let i = 0; i < vec.length; i++) {
    maxErr8 = Math.max(maxErr8, Math.abs(decoded8[i] - vec[i]));
  }
  assert.ok(maxErr8 < 0.02, `int8 error too large: ${maxErr8}`);

  const a = [1, 0, 0];
  const b = [0.9, 0.1, 0];
  const c = [0, 1, 0];
  assert.ok(cosineSimilarity(a, b) > cosineSimilarity(a, c));
  assert.ok(Math.abs(cosineSimilarity(a, a) - 1) < 1e-9);
  assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);

  // quantization must preserve ranking
  const query = fakeEmbed('降压 AMS1117');
  const docA = fakeEmbed('降压 AMS1117');
  const docB = fakeEmbed('贴片电阻');
  const simA = cosineSimilarity(query, decodeFloat16(encodeFloat16(docA), 8));
  const simB = cosineSimilarity(query, decodeFloat16(encodeFloat16(docB), 8));
  assert.ok(simA > simB);
});

test('vector spaces are physically isolated, LRU pruned and compactable', () => {
  const dir = tmpDir('parts-mem-spaces-');
  const store = new PartsMemoryStore({ memoryDir: dir });
  try {
    seedParts(store);
    const spaceA = 'openai-compatible:model-a:8:fp16';
    const spaceB = 'openai-compatible:model-b:8:int8';
    store.touchSpace(spaceA, { provider: 'openai-compatible', modelId: 'model-a', dim: 8, quant: 'fp16' });
    store.touchSpace(spaceB, { provider: 'openai-compatible', modelId: 'model-b', dim: 8, quant: 'int8' });

    for (const part of ['C2687116', 'C14663', 'C1525']) {
      const rec = store.getPart(part);
      store.saveEmbedding(part, spaceA, fakeEmbed(rec.notes), 'fp16', rec.content_hash);
      store.saveEmbedding(part, spaceB, fakeEmbed(rec.notes), 'int8', rec.content_hash);
    }

    assert.equal(store.listSpaces().length, 2);
    const hitsA = store.searchVectorCandidates(spaceA, fakeEmbed('降压'), {}, 5);
    const hitsB = store.searchVectorCandidates(spaceB, fakeEmbed('降压'), {}, 5);
    assert.ok(hitsA.length > 0);
    assert.ok(hitsB.length > 0);
    assert.equal(hitsA[0].part.lcsc_id, hitsB[0].part.lcsc_id);

    const stats = store.getStats(spaceA);
    assert.equal(stats.totalParts, 3);
    assert.equal(stats.spaces.length, 2);
    assert.equal(stats.missingVectorsForActiveSpace, 0);
    assert.ok(stats.coreDbBytes > 0);
    assert.ok(stats.vectorDbBytes > 0);

    // LRU: keeping only the active space drops the idle one
    const pruned = store.pruneIdleSpaces(spaceB, 1);
    assert.deepEqual(pruned.removed, [spaceA]);
    assert.equal(store.listSpaces().length, 1);
    assert.equal(store.searchVectorCandidates(spaceA, fakeEmbed('降压'), {}, 5).length, 0);
    assert.ok(store.searchVectorCandidates(spaceB, fakeEmbed('降压'), {}, 5).length > 0);

    const compacted = store.compact();
    assert.equal(compacted.ok, true);
    assert.ok(compacted.coreDbBytes > 0);
    assert.equal(store.getPart('C14663').lcsc_id, 'C14663');
  } finally {
    store.close();
  }
});

test('hybrid RRF + reranker retrieval works end-to-end and degrades gracefully', async () => {
  const dir = tmpDir('parts-mem-hybrid-');
  const calls = [];
  const cfg = mockMemoryConfig();
  const service = createPartsMemoryService({
    memoryDir: dir,
    readConfig: () => cfg,
    fetchImpl: makeMockFetch(calls),
  });
  try {
    service.importParts([
      {
        lcsc_id: 'C2687116',
        mpn: 'AMS1117-3.3',
        brand: 'AMS',
        pkg: 'SOT-223',
        value: '3.3V',
        library_type: 'basic',
        notes: '降压线性稳压器',
      },
      {
        lcsc_id: 'C14663',
        mpn: 'RC0402FR-0710KL',
        brand: 'YAGEO',
        pkg: '0402',
        value: '10k',
        library_type: 'basic',
        notes: '贴片电阻 低噪',
      },
      {
        lcsc_id: 'C1525',
        mpn: 'CL10B104KB8NNNC',
        brand: 'Samsung',
        pkg: '0603',
        value: '100nF',
        library_type: 'extended',
        notes: '贴片电容 旁路',
      },
    ]);

    const reindex = await service.reindexActiveSpace();
    assert.equal(reindex.inProgress, false);
    assert.equal(reindex.total, 3);
    assert.equal(reindex.processed, 3);
    assert.equal(reindex.spaceId, computeEmbeddingSpaceId(cfg.memory.embedding, 8));

    const result = await service.searchPartsMemory({ query: 'AMS1117 降压', limit: 5 });
    assert.equal(result.ok, true);
    assert.ok(result.results.length > 0);
    assert.equal(result.results[0].lcsc_id, 'C2687116');
    assert.ok(result.results[0].match_sources.includes('fts'));
    assert.ok(result.results[0].match_sources.includes('vector'));
    assert.ok(result.results[0].match_sources.includes('rerank'));
    assert.equal(result.space_id, 'openai-compatible:mock-embed:8:fp16');

    // base URL normalization must have produced /v1/embeddings and /v1/rerank
    assert.ok(calls.some((c) => c.url.endsWith('/v1/embeddings')));
    assert.ok(calls.some((c) => c.url.endsWith('/v1/rerank')));

    const stats = service.getStats();
    assert.equal(stats.totalParts, 3);
    assert.equal(stats.spaces.length, 1);
    assert.equal(stats.missingVectorsForActiveSpace, 0);
  } finally {
    service.close();
  }

  // external services down => FTS only, no throw
  const dir2 = tmpDir('parts-mem-degraded-');
  const degraded = createPartsMemoryService({
    memoryDir: dir2,
    readConfig: () => mockMemoryConfig(),
    fetchImpl: async () => {
      throw new Error('ECONNREFUSED mock');
    },
  });
  try {
    degraded.importParts([
      { lcsc_id: 'C2687116', mpn: 'AMS1117-3.3', pkg: 'SOT-223', notes: '低压差线性稳压器' },
    ]);
    const res = await degraded.searchPartsMemory({ query: 'AMS1117', limit: 5 });
    assert.equal(res.ok, true);
    assert.ok(res.results.length >= 1);
    assert.equal(res.results[0].lcsc_id, 'C2687116');
    assert.ok(Array.isArray(res.degraded_reason));
    assert.ok(res.degraded_reason.length >= 1);
  } finally {
    degraded.close();
  }
});

test('selection finalize auto-ingests deduped parts and audit pass promotes them', async () => {
  const piHome = tmpDir('parts-mem-pihome-');
  fs.writeFileSync(
    path.join(piHome, 'tools-config.json'),
    JSON.stringify({ memory: { enabled: true } }, null, 2),
    'utf8',
  );
  const projectDir = tmpDir('parts-mem-project-');
  fs.mkdirSync(path.join(projectDir, '.eda-agent'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, '.eda-project.json'),
    JSON.stringify({ name: 'RadioTest', uuid: 'uuid-1' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(projectDir, '.eda-agent', 'plan.yaml'),
    [
      'project: RadioTest',
      'summary: test',
      'power_rails:',
      '  - name: VDD_3V3',
      '    voltage: 3.3V',
      'tasks:',
      '  - id: T1-power',
      '    title: Power stage',
      '    status: pending',
      '    in_scope: [LDO]',
      '    out_of_scope: []',
      '    depends_on: []',
    ].join('\n') + '\n',
    'utf8',
  );

  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = piHome;
  resetPartsMemoryService();
  try {
    const service = getPartsMemoryService();
    // pre-seed a verified part: ingestion must never downgrade it
    service.importParts([{ lcsc_id: 'C6186', mpn: 'AMS1117-3.3', trust_level: 'verified' }]);

    const circuitYaml = [
      'task_id: T1-power',
      'module: PowerTree',
      'ports:',
      '  - name: VBUS',
      '    dir: in',
      'components:',
      '  - ref: U1',
      '    part: AMS1117-3.3',
      '    lcsc: C6186',
      '    eda_device_uuid: uuid-u1',
      '    pkg: SOT-223',
      '    pins:',
      '      "1": GND',
      '      "2": VOUT',
      '  - ref: R101',
      '    part: RC0402',
      '    lcsc: C14663',
      '    eda_device_uuid: uuid-r101',
      '    pkg: 0402',
      '  - ref: R102',
      '    part: RC0402',
      '    lcsc: C14663',
      '    eda_device_uuid: uuid-r102',
      '    pkg: 0402',
      '  - ref: R103',
      '    part: RC0402',
      '    lcsc: C14663',
      '    eda_device_uuid: uuid-r103',
      '    pkg: 0402',
      '  - ref: R104',
      '    part: RC0402',
      '    lcsc: C14663',
      '    eda_device_uuid: uuid-r104',
      '    pkg: 0402',
      '  - ref: R105',
      '    part: RC0402',
      '    lcsc: C14663',
      '    eda_device_uuid: uuid-r105',
      '    pkg: 0402',
      '  - ref: C900',
      '    part: NC',
      '    lcsc: C1525',
      '    pkg: 0603',
      '    dnp: true',
      '  - ref: U9',
      '    part: NO-LCSC',
      '    pkg: 0603',
      'nets:',
      '  GND:',
      '    - U1.1',
      '    - R101.2',
      '    - R102.2',
      '  VOUT:',
      '    - U1.2',
      '    - R101.1',
    ].join('\n');

    const submitted = await submitModuleArtifact(projectDir, {
      task_id: 'T1-power',
      role: 'selection',
      finalize: true,
      circuit_yaml: circuitYaml,
      design_md: '# PowerTree\n\n降压方案选型说明\n',
    });

    assert.equal(submitted.ok, true);
    assert.ok(submitted.memory_ingested);
    assert.equal(submitted.memory_ingested.count, 2);
    assert.deepEqual(submitted.memory_ingested.lcsc_ids.slice().sort(), ['C14663', 'C6186']);

    const resistor = service.getPart('C14663');
    assert.ok(resistor);
    assert.equal(resistor.use_count, 1);
    assert.equal(resistor.trust_level, 'candidate');
    assert.equal(resistor.eda_device_uuid, 'uuid-r101');
    // Designators belong to the project entry; `notes` must stay free of them so
    // re-ingesting the same part under new designators cannot inflate it.
    assert.equal(resistor.notes, '');
    assert.deepEqual(resistor.projects[0].refs.slice().sort(), [
      'R101',
      'R102',
      'R103',
      'R104',
      'R105',
    ]);
    // Pin map is inverted from `nets` (component.pins is optional and usually absent).
    // First designator wins, so R101's routing sticks and R102 cannot splice its own in.
    assert.deepEqual(resistor.pins, { '2': 'GND', '1': 'VOUT' });
    assert.equal(resistor.projects.length, 1);
    assert.equal(resistor.projects[0].project, 'RadioTest');

    const ldo = service.getPart('C6186');
    assert.equal(ldo.trust_level, 'verified');
    assert.deepEqual(ldo.pins, { '1': 'GND', '2': 'VOUT' });

    // DNP + invalid lcsc must not be archived
    assert.equal(service.getPart('C1525'), null);

    const audit = await submitModuleArtifact(projectDir, {
      task_id: 'T1-power',
      role: 'audit',
      finalize: true,
      audit_scope: 'page',
      verdict: 'pass',
      report_md: '# 审计通过\n',
    });
    assert.equal(audit.ok, true);
    assert.ok(audit.memory_promoted.includes('C14663'));
    assert.equal(service.getPart('C14663').trust_level, 'verified');
    assert.equal(service.getPart('C6186').trust_level, 'verified');
  } finally {
    resetPartsMemoryService();
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
  }
});

test('maybeRerankSearchResults reorders live results and falls back on failure', async () => {
  const cfg = mockMemoryConfig();
  const results = [
    { lcsc_id: 'C14663', mpn: 'RC0402FR-0710KL', package: '0402', summary: '贴片电阻' },
    { lcsc_id: 'C2687116', mpn: 'AMS1117-3.3', package: 'SOT-223', summary: '低压差线性稳压器' },
  ];

  const dir = tmpDir('parts-mem-rerank-');
  const ok = createPartsMemoryService({
    memoryDir: dir,
    readConfig: () => cfg,
    fetchImpl: makeMockFetch([]),
  });
  try {
    const reranked = await ok.maybeRerankSearchResults('3.3V LDO', results);
    assert.equal(reranked[0].lcsc_id, 'C2687116');
    assert.equal(reranked.length, 2);
  } finally {
    ok.close();
  }

  const dir2 = tmpDir('parts-mem-rerank-fail-');
  const broken = createPartsMemoryService({
    memoryDir: dir2,
    readConfig: () => cfg,
    fetchImpl: async () => {
      throw new Error('rerank service down');
    },
  });
  try {
    const same = await broken.maybeRerankSearchResults('3.3V LDO', results);
    assert.deepEqual(same.map((r) => r.lcsc_id), ['C14663', 'C2687116']);
  } finally {
    broken.close();
  }
});

test('auto-migrates legacy parts_memory, lcsc_datasheet_facts, lcsc-catalog.db and part_embeddings with zero data loss', () => {
  const dir = tmpDir('parts-mem-migrate-');
  const corePath = path.join(dir, 'parts-memory.db');
  const legacyCatPath = path.join(dir, 'lcsc-catalog.db');
  const vecPath = path.join(dir, 'parts-vectors.db');

  // 1. Construct legacy parts-memory.db (parts_memory + 2-col parts_fts + lcsc_datasheet_facts)
  const legacyCore = new DatabaseSync(corePath);
  try {
    legacyCore.exec(`
      CREATE TABLE parts_memory (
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
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 100,
        updated_at INTEGER NOT NULL DEFAULT 200,
        content_hash TEXT NOT NULL DEFAULT 'legacy-hash-1'
      );
      CREATE VIRTUAL TABLE parts_fts USING fts5(lcsc_id UNINDEXED, search_text);
      CREATE TABLE lcsc_datasheet_facts (
        fact_id TEXT PRIMARY KEY,
        lcsc_id TEXT NOT NULL,
        canonical_key TEXT NOT NULL,
        param_name TEXT NOT NULL,
        value_text TEXT NOT NULL,
        value_min REAL,
        value_max REAL,
        canonical_unit TEXT NOT NULL DEFAULT '',
        cond_text TEXT NOT NULL DEFAULT '',
        caveat TEXT NOT NULL DEFAULT '',
        page_ref TEXT NOT NULL DEFAULT '',
        quote TEXT NOT NULL DEFAULT '',
        verified_at INTEGER NOT NULL DEFAULT 1000
      );
    `);
    legacyCore
      .prepare(
        `INSERT INTO parts_memory (
          lcsc_id, mpn, brand, pkg, library_type, eda_device_uuid, notes, tags_json, trust_level, use_count, content_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'C47773',
        'RT9013-33GB',
        'Richtek',
        'SOT-23-5',
        'extended',
        'uuid-rt9013-legacy',
        '老库实测压差低',
        JSON.stringify(['ldo', 'audio']),
        'pinned',
        7,
        'hash-rt9013',
      );
    legacyCore
      .prepare(
        `INSERT INTO lcsc_datasheet_facts (
          fact_id, lcsc_id, canonical_key, param_name, value_text, value_min, value_max, canonical_unit, page_ref, verified_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('fact-1', 'C47773', 'psrr', 'PSRR', '70dB', 70, 70, 'dB', 'p.4', 1234);
  } finally {
    legacyCore.close();
  }

  // 2. Construct legacy sibling lcsc-catalog.db (lcsc_parts + lcsc_attrs + lcsc_series)
  const legacyCat = new DatabaseSync(legacyCatPath);
  try {
    legacyCat.exec(`
      CREATE TABLE lcsc_parts (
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
        source TEXT NOT NULL DEFAULT 'lcsc',
        fetched_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE lcsc_attrs (
        lcsc_id TEXT NOT NULL,
        param_code TEXT NOT NULL,
        point_idx INTEGER NOT NULL DEFAULT 0,
        param_name TEXT NOT NULL DEFAULT '',
        canonical_key TEXT NOT NULL DEFAULT '',
        value_text TEXT NOT NULL DEFAULT '',
        value_min REAL,
        value_max REAL,
        canonical_unit TEXT NOT NULL DEFAULT '',
        raw_unit TEXT NOT NULL DEFAULT '',
        cond_text TEXT NOT NULL DEFAULT '',
        cond_num REAL,
        cond_unit TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (lcsc_id, param_code, point_idx)
      );
      CREATE TABLE lcsc_series (
        series_id TEXT PRIMARY KEY,
        catalog_code TEXT NOT NULL DEFAULT '',
        catalog_name TEXT NOT NULL DEFAULT '',
        display_name TEXT NOT NULL DEFAULT '',
        brand_prefix TEXT NOT NULL DEFAULT '',
        official_series TEXT NOT NULL DEFAULT '',
        rep_lcsc_id TEXT NOT NULL DEFAULT '',
        overview_text TEXT NOT NULL DEFAULT '',
        feature_bullets_json TEXT NOT NULL DEFAULT '[]',
        function_tags_json TEXT NOT NULL DEFAULT '[]',
        content_hash TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    legacyCat
      .prepare(
        `INSERT INTO lcsc_parts (
          lcsc_id, item_id, catalog_code, catalog_name, model, normalized_model, brand,
          brand_prefix, official_series, sub_series, series_id, package, library_type,
          stock, unit_price, description, param_count, source, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'C47773',
        47773,
        '011501',
        '线性稳压器(LDO)',
        'RT9013-33GB',
        'RT901333GB',
        'Richtek',
        'RT90',
        'RT9013',
        'RT9013',
        '011501|RT9013',
        'SOT-23-5',
        'extended',
        55000,
        0.45,
        '500mA LDO',
        2,
        'lcsc_seed',
        5000,
      );
    legacyCat
      .prepare(
        `INSERT INTO lcsc_parts (
          lcsc_id, item_id, catalog_code, catalog_name, model, normalized_model, brand,
          brand_prefix, official_series, sub_series, series_id, package, library_type,
          stock, unit_price, description, param_count, source, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'C82942',
        82942,
        '011501',
        '线性稳压器(LDO)',
        'ME6211C33M5G-N',
        'ME6211C33M5GN',
        'Microne',
        'ME62',
        'ME6211',
        'ME6211',
        '011501|ME6211',
        'SOT-23-5',
        'basic',
        300000,
        0.15,
        '基础库 LDO',
        1,
        'lcsc_seed',
        5000,
      );
    legacyCat
      .prepare(
        `INSERT INTO lcsc_attrs (
          lcsc_id, param_code, point_idx, param_name, canonical_key, value_text, value_min, value_max, canonical_unit
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run('C47773', 'param_13306_s', '输出电压', 'vout', '3.3V', 3.3, 3.3, 'V');
    legacyCat
      .prepare(
        `INSERT INTO lcsc_attrs (
          lcsc_id, param_code, point_idx, param_name, canonical_key, value_text, value_min, value_max, canonical_unit
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      )
      .run('C82942', 'param_13306_s', '输出电压', 'vout', '3.3V', 3.3, 3.3, 'V');
    legacyCat
      .prepare(
        `INSERT INTO lcsc_series (
          series_id, catalog_code, catalog_name, display_name, brand_prefix, official_series,
          rep_lcsc_id, overview_text, content_hash, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('011501|RT9013', '011501', '线性稳压器(LDO)', 'RT9013', 'RT90', 'RT9013', 'C47773', '500mA LDO', 'sh1', 5000);
  } finally {
    legacyCat.close();
  }

  // 3. Construct legacy parts-vectors.db with legacy `part_embeddings` table
  const legacyVec = new DatabaseSync(vecPath);
  try {
    legacyVec.exec(`
      CREATE TABLE embedding_spaces (
        space_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model_id TEXT NOT NULL,
        dim INTEGER NOT NULL,
        quant TEXT NOT NULL,
        last_used_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE part_embeddings (
        lcsc_id TEXT NOT NULL,
        space_id TEXT NOT NULL,
        dim INTEGER NOT NULL,
        quant TEXT NOT NULL,
        scale REAL,
        vec_blob BLOB NOT NULL,
        content_hash TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (lcsc_id, space_id)
      );
    `);
    const sp = 'openai-compatible:legacy-m:8:fp16';
    legacyVec
      .prepare(
        'INSERT INTO embedding_spaces (space_id, provider, model_id, dim, quant, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(sp, 'openai-compatible', 'legacy-m', 8, 'fp16', 1000, 1000);
    const blob = encodeFloat16(fakeEmbed('降压'));
    legacyVec
      .prepare(
        'INSERT INTO part_embeddings (lcsc_id, space_id, dim, quant, scale, vec_blob, content_hash, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      )
      .run('C47773', sp, 8, 'fp16', blob, 'hash-rt9013', 1000);
  } finally {
    legacyVec.close();
  }

  // 4. Open unified PartsMemoryStore -> auto-migrates everything idempotently
  const store = new PartsMemoryStore({ memoryDir: dir, seedVectors: false });
  const cat = new LcscCatalogStore({ memoryDir: dir });
  try {
    // Legacy sibling lcsc-catalog.db renamed to .migrated.bak
    assert.equal(fs.existsSync(legacyCatPath), false);
    assert.equal(fs.existsSync(`${legacyCatPath}.migrated.bak`), true);

    // Private overlay on C47773 survived AND merged public catalog metadata + attrs without duplication
    const privRt = store.getPart('C47773');
    assert.ok(privRt);
    assert.equal(privRt.trust_level, 'pinned');
    assert.equal(privRt.notes, '老库实测压差低');
    assert.deepEqual(privRt.tags, ['ldo', 'audio']);
    assert.equal(privRt.eda_device_uuid, 'uuid-rt9013-legacy');
    assert.equal(privRt.use_count, 7);

    // Public catalog row C82942 exists in unified `parts` but does NOT pollute private parts listing/stats
    assert.equal(store.getPart('C82942'), null);
    assert.ok(store.getPart('C82942', { includeCatalog: true }));
    assert.equal(store.listParts({}).total, 1);

    const catRt = cat.getPart('C47773');
    assert.ok(catRt);
    assert.equal(catRt.stock, 55000);
    assert.equal(catRt.trust_level, 'pinned');
    assert.equal(catRt.notes, '老库实测压差低');
    assert.equal(catRt.attrs.length, 1);
    assert.equal(catRt.attrs[0].canonicalKey, 'vout');

    const catStats = cat.getStats();
    assert.equal(catStats.totalParts, 2);
    assert.equal(catStats.totalPrivateParts, 1);
    assert.equal(catStats.totalSeries, 1);

    // Datasheet facts migrated cleanly
    const facts = store.listDatasheetFacts('C47773');
    assert.equal(facts.length, 1);
    assert.equal(facts[0].page_ref, 'p.4');

    // Legacy part_embeddings migrated into entity_embeddings(entity_type='part') and dropped
    const spaces = store.listSpaces();
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].part_vectors, 1);
    const vecHits = store.searchVectorCandidates('openai-compatible:legacy-m:8:fp16', fakeEmbed('降压'), {}, 5);
    assert.equal(vecHits.length, 1);
    assert.equal(vecHits[0].part.lcsc_id, 'C47773');
  } finally {
    cat.close();
    store.close();
  }

  // Verify DB schema directly: legacy tables dropped, strictly 3 tables in parts-vectors.db
  const checkCore = new DatabaseSync(corePath, { readOnly: true });
  const checkVec = new DatabaseSync(vecPath, { readOnly: true });
  try {
    const coreTables = new Set(
      checkCore
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    );
    assert.equal(coreTables.has('parts'), true);
    assert.equal(coreTables.has('parts_datasheet_facts'), true);
    assert.equal(coreTables.has('parts_memory'), false);
    assert.equal(coreTables.has('lcsc_datasheet_facts'), false);
    const ftsCols = checkCore
      .prepare('PRAGMA table_info(parts_fts)')
      .all()
      .map((r) => String(r.name));
    assert.ok(ftsCols.includes('catalog_code'), 'parts_fts must be upgraded to 3-column unified FTS');

    const vecTables = checkVec
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    assert.deepEqual(vecTables, ['embedding_spaces', 'entity_embeddings', 'series_vector_refs']);
  } finally {
    checkCore.close();
    checkVec.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeKnowledgePackage diff-merge protects fresher local attrs and private overlay, and exportPrivateAssets round-trips cleanly', () => {
  const localDir = tmpDir('parts-merge-local-');
  const stalePackDir = tmpDir('parts-merge-stale-');
  const freshPackDir = tmpDir('parts-merge-fresh-');
  const teamPackDir = tmpDir('parts-merge-team-');
  const restoreDir = tmpDir('parts-merge-restore-');

  const localStore = new PartsMemoryStore({ memoryDir: localDir, seedVectors: false });
  const localCat = new LcscCatalogStore({ memoryDir: localDir });
  const localMods = new SubcircuitStore({ memoryDir: localDir });
  const localLessons = new LessonSkillStore({ memoryDir: localDir, seedDefaults: false });

  try {
    // Seed local unified DB: 1 public+private pinned part (fetchedAt=2000) + 1 pure public catalog part
    localCat.upsertOfficialPart(
      {
        lcscId: 'C47773',
        itemId: 47773,
        catalogCode: '011501',
        catalogName: '线性稳压器(LDO)',
        catalogNameEn: 'LDO',
        productModel: 'RT9013-33GB',
        productName: 'RT9013-33GB',
        package: 'SOT-23-5',
        description: 'Local fresher desc',
        featureBullets: ['低噪声'],
        stock: 50000,
        brand: 'Richtek',
        attrs: [
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
        ],
        datasheetUrl: 'https://atta.szlcsc.com/rt9013.pdf',
        fetchedAt: 2000,
      },
      { library_type: 'extended' },
    );
    localCat.upsertOfficialPart(
      {
        lcscId: 'C1525',
        itemId: 1525,
        catalogCode: '010201',
        catalogName: '贴片电容(MLCC)',
        catalogNameEn: 'MLCC',
        productModel: 'CL05B104KO5NNNC',
        productName: '100nF 50V X7R',
        package: '0402',
        description: 'Public catalog MLCC',
        featureBullets: [],
        stock: 900000,
        brand: 'Samsung',
        attrs: [{ code: 'param_10951_n', name: '容值', value: '100nF' }],
        datasheetUrl: '',
        fetchedAt: 2000,
      },
      { library_type: 'basic' },
    );
    // In-place promotion of C47773 with private engineering assets
    localStore.patchPart('C47773', {
      trust_level: 'pinned',
      notes: '本地核心音频 LDO 避坑笔记',
      tags: ['audio', 'ldo'],
      eda_device_uuid: 'uuid-local-pinned',
      datasheet_path: '.eda-agent/datasheets/RT9013.pdf',
    });
    // Record fact + module + lesson on local DB
    localStore.recordDatasheetFact({
      lcsc_id: 'C47773',
      canonical_key: 'noise',
      param_name: '噪声',
      value_text: '30uVrms',
      page_ref: 'p.6',
      quote: '30uVrms output noise',
    });
    localMods.upsertModule({
      title: '3.3V 音频供电模组',
      domain: 'power',
      summary: 'RT9013 低噪声供电',
      output_rails: ['3.3V'],
      blueprint: {
        ports: [{ name: 'VDD_3V3', dir: 'power' }],
        components: [{ ref: 'U1', part: 'RT9013-33GB', lcsc: 'C47773', pkg: 'SOT-23-5', is_core: true }],
        nets: { VDD_3V3: ['U1.5'] },
      },
      trust_level: 'verified',
    });
    localLessons.recordLesson({
      lesson_id: 'rt9013-en-pullup',
      title: 'RT9013 EN 脚必须上拉',
      severity: 'caution',
      trust_level: 'verified',
      mpn_patterns: ['RT9013*'],
      scenario: '3.3V LDO',
      pitfall: 'EN 悬空导致输出关断',
      remedy: '10k 上拉至 VIN',
    });

    // Pack 1: Stale public pack (fetchedAt=1000 < local 2000) trying to downgrade C47773 & add new C180820
    const staleCat = new LcscCatalogStore({ memoryDir: stalePackDir });
    try {
      staleCat.upsertOfficialPart({
        lcscId: 'C47773',
        itemId: 47773,
        catalogCode: '011501',
        catalogName: '线性稳压器(LDO)',
        catalogNameEn: 'LDO',
        productModel: 'RT9013-33GB',
        productName: 'RT9013-33GB',
        package: 'SOT-23-5',
        description: 'STALE_DESC_SHOULD_NOT_WIN',
        featureBullets: [],
        stock: 111,
        brand: 'Richtek',
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
        datasheetUrl: '',
        fetchedAt: 1000,
      });
      staleCat.upsertOfficialPart({
        lcscId: 'C180820',
        itemId: 180820,
        catalogCode: '011501',
        catalogName: '线性稳压器(LDO)',
        catalogNameEn: 'LDO',
        productModel: 'RT9078-33GJ5',
        productName: 'RT9078-33GJ5',
        package: 'SOT-23-5',
        description: 'New LDO from pack',
        featureBullets: [],
        stock: 22000,
        brand: 'Richtek',
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
        datasheetUrl: '',
        fetchedAt: 1000,
      });
    } finally {
      staleCat.close();
    }

    const rStale = localStore.mergeKnowledgePackage(path.join(stalePackDir, 'parts-memory.db'));
    assert.equal(rStale.ok, true);
    assert.equal(rStale.insertedParts, 1);
    assert.equal(rStale.updatedParts, 0);
    assert.equal(rStale.skippedParts, 1);
    // Stale pack did NOT overwrite fresher local stock/desc or ANY private field
    const afterStale = localCat.getPart('C47773');
    assert.equal(afterStale.stock, 50000);
    assert.equal(afterStale.description, 'Local fresher desc');
    assert.equal(afterStale.trust_level, 'pinned');
    assert.equal(afterStale.notes, '本地核心音频 LDO 避坑笔记');
    assert.equal(afterStale.eda_device_uuid, 'uuid-local-pinned');
    assert.deepEqual(afterStale.tags, ['audio', 'ldo']);
    // New part C180820 inserted as public catalog row
    assert.equal(localCat.getPart('C180820').trust_level, 'catalog');

    // Pack 2: Fresher public pack (fetchedAt=5000 > local 2000) updates public attrs/stock while preserving 100% private overlay
    const freshCat = new LcscCatalogStore({ memoryDir: freshPackDir });
    try {
      freshCat.upsertOfficialPart({
        lcscId: 'C47773',
        itemId: 47773,
        catalogCode: '011501',
        catalogName: '线性稳压器(LDO)',
        catalogNameEn: 'LDO',
        productModel: 'RT9013-33GB',
        productName: 'RT9013-33GB',
        package: 'SOT-23-5',
        description: 'Fresh official LCSC desc',
        featureBullets: ['超低噪声'],
        stock: 99999,
        brand: 'Richtek',
        attrs: [
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '25uA' },
        ],
        datasheetUrl: 'https://atta.szlcsc.com/rt9013-v2.pdf',
        fetchedAt: 5000,
      });
    } finally {
      freshCat.close();
    }

    const rFresh = localStore.mergeKnowledgePackage(path.join(freshPackDir, 'parts-memory.db'));
    assert.equal(rFresh.ok, true);
    assert.equal(rFresh.updatedParts, 1);
    const afterFresh = localCat.getPart('C47773');
    assert.equal(afterFresh.stock, 99999);
    assert.equal(afterFresh.description, 'Fresh official LCSC desc');
    assert.equal(afterFresh.attrs.length, 3);
    assert.equal(afterFresh.trust_level, 'pinned');
    assert.equal(afterFresh.notes, '本地核心音频 LDO 避坑笔记');
    assert.equal(afterFresh.eda_device_uuid, 'uuid-local-pinned');

    // Pack 3: Private/team pack merges notes/tags/trust cleanly without losing local notes
    const teamStore = new PartsMemoryStore({ memoryDir: teamPackDir, seedVectors: false });
    try {
      teamStore.upsertPart({
        lcsc_id: 'C47773',
        mpn: 'RT9013-33GB',
        trust_level: 'verified',
        notes: '团队补充：输出电容 >= 1uF X5R',
        tags: ['team-verified', 'ldo'],
      });
      teamStore.upsertPart({
        lcsc_id: 'C180820',
        mpn: 'RT9078-33GJ5',
        trust_level: 'verified',
        notes: '低功耗待机首选',
        tags: ['low-iq'],
      });
    } finally {
      teamStore.close();
    }
    const rTeam = localStore.mergeKnowledgePackage(path.join(teamPackDir, 'parts-memory.db'));
    assert.equal(rTeam.ok, true);
    assert.equal(rTeam.mergedPrivateParts, 2);
    const afterTeamRt = localStore.getPart('C47773');
    assert.equal(afterTeamRt.trust_level, 'pinned', 'higher local trust_level pinned must not be downgraded to verified');
    assert.ok(afterTeamRt.notes.includes('本地核心音频 LDO 避坑笔记'));
    assert.ok(afterTeamRt.notes.includes('团队补充：输出电容 >= 1uF X5R'));
    assert.ok(afterTeamRt.tags.includes('audio') && afterTeamRt.tags.includes('team-verified'));
    assert.equal(localStore.getPart('C180820').trust_level, 'verified');

    // Also test in-place patch with replace=true & deletePart demoting catalog-backed row vs deleting pure-private row
    localStore.patchPart('C180820', { notes: '已覆盖笔记', tags: ['only-one'], replace: true });
    assert.equal(localStore.getPart('C180820').notes, '已覆盖笔记');
    assert.deepEqual(localStore.getPart('C180820').tags, ['only-one']);
    assert.equal(localStore.deletePart('C180820'), true);
    assert.equal(localStore.getPart('C180820'), null, 'demoted catalog part disappears from private view');
    assert.equal(localCat.getPart('C180820').trust_level, 'catalog', 'catalog-backed row demotes back to catalog');

    localStore.upsertPart({ lcsc_id: 'C777777', mpn: 'PURE-PRIVATE', notes: '无目录纯私有' });
    assert.equal(localStore.deletePart('C777777'), true);
    assert.equal(localCat.getPart('C777777'), null, 'pure-private row is deleted completely');

    // Export private assets -> ONLY private parts (C47773, NOT public C1525 or C180820) + attrs + facts + modules + lessons
    const exportPath = path.join(localDir, 'private-backup.db');
    const exported = localStore.exportPrivateAssets(exportPath);
    assert.equal(exported.ok, true);
    assert.ok(exported.bytes > 0 && exported.bytes < 1024 * 1024);
    assert.deepEqual(exported.counts, { parts: 1, attrs: 3, facts: 1, modules: 1, lessons: 1 });

    // Round-trip exported backup into a clean fresh DB via mergeKnowledgePackage
    const restoreStore = new PartsMemoryStore({ memoryDir: restoreDir, seedVectors: false });
    const restoreCat = new LcscCatalogStore({ memoryDir: restoreDir });
    const restoreMods = new SubcircuitStore({ memoryDir: restoreDir });
    const restoreLessons = new LessonSkillStore({ memoryDir: restoreDir, seedDefaults: false });
    try {
      const merged = restoreStore.mergeKnowledgePackage(exportPath);
      assert.equal(merged.ok, true);
      assert.equal(merged.insertedParts, 1);
      assert.equal(merged.mergedPrivateParts, 1);
      assert.equal(merged.mergedFacts, 1);
      assert.equal(merged.mergedModules, 1);
      assert.equal(merged.mergedLessons, 1);

      assert.equal(restoreCat.getPart('C1525'), null, 'public catalog-only part must NOT be exported');
      const rt = restoreCat.getPart('C47773');
      assert.ok(rt);
      assert.equal(rt.trust_level, 'pinned');
      assert.equal(rt.eda_device_uuid, 'uuid-local-pinned');
      assert.equal(rt.attrs.length, 3);
      assert.equal(restoreStore.listDatasheetFacts('C47773').length, 1);
      assert.equal(restoreMods.listModules({}).length, 1);
      assert.equal(restoreLessons.getLesson('rt9013-en-pullup')?.title, 'RT9013 EN 脚必须上拉');
    } finally {
      restoreLessons.close();
      restoreMods.close();
      restoreCat.close();
      restoreStore.close();
    }
  } finally {
    localLessons.close();
    localMods.close();
    localCat.close();
    localStore.close();
    for (const d of [localDir, stalePackDir, freshPackDir, teamPackDir, restoreDir]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

test('startUnifiedReindex rebuilds all 4 entity types into new space, updates activeSpaceId, and pruneIdleSpaces protects activeSpaceId & seed flag', async () => {
  const dir = tmpDir('parts-unified-reindex-');
  const seedDir = tmpDir('parts-unified-seed-');
  const seedDbPath = path.join(seedDir, 'parts-vectors-seed.db');

  // Create a minimal seed vector DB to verify prune suppression + restoreSeedVectors
  const seedBuilder = new PartsMemoryStore({ memoryDir: seedDir, seedVectors: false });
  const seedSpace = 'local-onnx:seed-gemma:8:int8';
  try {
    seedBuilder.touchSpace(seedSpace, { provider: 'local-onnx', modelId: 'seed-gemma', dim: 8, quant: 'int8' });
    seedBuilder.upsertSeriesVectorRef({
      series_id: '011501|RT9013',
      catalog_code: '011501',
      catalog_name: '线性稳压器(LDO)',
      display_name: 'RT9013',
      rep_lcsc_id: 'C47773',
    });
    seedBuilder.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '011501|RT9013',
      partitionKey: '011501',
      spaceId: seedSpace,
      vector: fakeEmbed('降压'),
      quant: 'int8',
      contentHash: 'seed-h1',
    });
  } finally {
    seedBuilder.close();
  }
  fs.copyFileSync(path.join(seedDir, 'parts-vectors.db'), seedDbPath);

  const cfg = sanitizeToolsConfig({
    memory: {
      enabled: true,
      maxVectorSpaces: 2,
      embedding: {
        provider: 'openai-compatible',
        apiProvider: 'siliconflow',
        modelId: 'Qwen/Qwen3-Embedding-0.6B',
        baseUrl: 'https://mock.local/v1',
        dimensions: 8,
        quantization: 'int8',
      },
      reranker: { provider: 'disabled', modelId: '', topK: 8 },
    },
  });

  const service = createPartsMemoryService({
    memoryDir: dir,
    seedVectorPath: seedDbPath,
    readConfig: () => cfg,
    fetchImpl: makeMockFetch([]),
  });
  const cat = new LcscCatalogStore({ memoryDir: dir });
  const mods = new SubcircuitStore({ memoryDir: dir });
  const lessons = new LessonSkillStore({ memoryDir: dir, seedDefaults: false });

  try {
    // Seed 1 public+series part, 1 private part, 1 module, 1 lesson
    cat.upsertOfficialPart({
      lcscId: 'C47773',
      itemId: 47773,
      catalogCode: '011501',
      catalogName: '线性稳压器(LDO)',
      catalogNameEn: 'LDO',
      productModel: 'RT9013-33GB',
      productName: 'RT9013-33GB',
      package: 'SOT-23-5',
      description: '降压 LDO',
      featureBullets: [],
      stock: 10000,
      brand: 'Richtek',
      attrs: [],
      datasheetUrl: '',
      fetchedAt: Date.now(),
    });
    service.importParts([
      {
        lcsc_id: 'C2687116',
        mpn: 'AMS1117-3.3',
        pkg: 'SOT-223',
        notes: '降压线性稳压器',
        trust_level: 'verified',
      },
    ]);
    mods.upsertModule({
      title: '3.3V 降压模组',
      domain: 'power',
      summary: 'AMS1117 供电',
      output_rails: ['3.3V'],
      blueprint: {
        ports: [{ name: 'VDD', dir: 'power' }],
        components: [{ ref: 'U1', part: 'AMS1117-3.3', lcsc: 'C2687116', pkg: 'SOT-223', is_core: true }],
        nets: { VDD: ['U1.2'] },
      },
    });
    lessons.recordLesson({
      lesson_id: 'ams1117-cap-esr',
      title: 'AMS1117 输出电容要求',
      severity: 'caution',
      trust_level: 'verified',
      mpn_patterns: ['AMS1117*'],
      scenario: '降压电源',
      pitfall: '无输出电容易振荡',
      remedy: '加 10uF 陶瓷电容',
    });

    const started = service.startUnifiedReindex({ rebuildSeries: true, force: true });
    assert.ok(started.status === 'running' || started.status === 'done');
    const finished = await service.waitForUnifiedReindex();
    assert.equal(finished.status, 'done');
    assert.equal(finished.phase, 'done');
    const expectedSpace = computeEmbeddingSpaceId(cfg.memory.embedding, 8);
    assert.equal(finished.spaceId, expectedSpace);
    assert.equal(finished.breakdown.part.embedded, 1);
    assert.equal(finished.breakdown.module.embedded, 1);
    assert.equal(finished.breakdown.lesson.embedded, 1);
    assert.equal(finished.breakdown.part_series.embedded, 1);
    // activeSpaceId auto-updated on completion!
    assert.equal(cfg.memory.activeSpaceId, expectedSpace);

    const stats = service.getStats();
    assert.equal(stats.activeSpaceId, expectedSpace);
    assert.equal(stats.totalPrivateParts, 1);
    assert.equal(stats.totalCatalogParts, 2);
    assert.equal(stats.totalSeries, 1);
    assert.equal(stats.totalModules, 1);
    assert.equal(stats.totalLessons, 1);
    const activeInfo = stats.spaces.find((s) => s.space_id === expectedSpace);
    assert.ok(activeInfo);
    assert.equal(activeInfo.part_vectors, 1);
    assert.equal(activeInfo.module_vectors, 1);
    assert.equal(activeInfo.lesson_vectors, 1);
    assert.equal(activeInfo.series_vectors, 1);
    assert.equal(activeInfo.entity_vectors, 4);

    // Prune down to 1 space: MUST protect activeSpaceId and drop the older seedSpace
    const pruned = service.pruneSpaces(1);
    assert.deepEqual(pruned.kept, [expectedSpace]);
    assert.deepEqual(pruned.removed, [seedSpace]);
  } finally {
    lessons.close();
    mods.close();
    cat.close();
    service.close();
  }

  // Reopen store: pruned seedSpace must NOT auto-reimport until explicit restoreSeedVectors()!
  const reopened = new PartsMemoryStore({ memoryDir: dir, seedVectorPath: seedDbPath });
  try {
    assert.equal(reopened.listSpaces().some((s) => s.space_id === seedSpace), false);
    const restored = reopened.restoreSeedVectors(seedDbPath);
    assert.equal(restored.ok, true);
    assert.ok(restored.importedVectors >= 1);
    assert.equal(reopened.listSpaces().some((s) => s.space_id === seedSpace), true);
  } finally {
    reopened.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(seedDir, { recursive: true, force: true });
  }
});

test('searchPartsMemory supports full-library hybrid RAG (scope=all, substring MPN, part_series vectors, rerank) while preserving private default', async () => {
  const dir = tmpDir('parts-mem-full-rag-');
  const cfg = sanitizeToolsConfig({
    memory: {
      enabled: true,
      embedding: {
        provider: 'local-onnx',
        modelId: 'test/emb-rag',
        dimensions: 4,
        quantization: 'int8',
      },
      reranker: {
        provider: 'rerank-api',
        modelId: 'test/rerank-rag',
        topK: 10,
      },
    },
  });

  const makeVec = (text) => {
    const t = String(text ?? '').toLowerCase();
    if (t.includes('低噪') || t.includes('rt9013') || t.includes('rf')) return [0.95, 0.2, 0.05, 0.0];
    if (t.includes('1117') || t.includes('ams1117')) return [0.2, 0.95, 0.05, 0.0];
    return [0.1, 0.1, 0.95, 0.0];
  };

  const embeddingDriver = {
    provider: 'local-onnx',
    modelId: cfg.memory.embedding.modelId,
    detectedDim: 4,
    lastError: null,
    async embed(texts) {
      return texts.map(makeVec);
    },
    dispose() {},
  };
  const rerankerDriver = {
    provider: 'rerank-api',
    modelId: cfg.memory.reranker.modelId,
    lastError: null,
    async rerank(query, docs) {
      const q = query.toLowerCase();
      return docs
        .map((doc, index) => ({
          index,
          score:
            q.includes('低噪') && doc.toLowerCase().includes('rt9013')
              ? 0.97
              : q.includes('1117') && doc.toLowerCase().includes('ams1117')
                ? 0.96
                : 0.42,
        }))
        .sort((a, b) => b.score - a.score);
    },
    dispose() {},
  };

  const service = createPartsMemoryService({
    memoryDir: dir,
    seedVectors: false,
    readConfig: () => cfg,
    embeddingDriver,
    rerankerDriver,
  });
  const cat = new LcscCatalogStore({ dbPath: service.getStore().coreDbPath, memoryDir: dir });
  try {
    cat.upsertOfficialPart({
      lcscId: 'C6186',
      itemId: 6186,
      catalogCode: '011501',
      catalogName: '线性稳压器(LDO)',
      catalogNameEn: 'LDO',
      productModel: 'AMS1117-3.3',
      productName: 'AMS1117-3.3',
      brand: 'AMS',
      package: 'SOT-223',
      libraryType: 'basic',
      stock: 300000,
      unitPrice: 0.12,
      description: '经典 1A 3.3V 线性稳压器',
      featureBullets: [],
      datasheetUrl: '',
      fetchedAt: Date.now(),
      attrs: [
        { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
        { code: 'param_13311_n', name: '输出电流', value: '1A' },
      ],
    }, { library_type: 'basic' });
    cat.upsertOfficialPart({
      lcscId: 'C47773',
      itemId: 47773,
      catalogCode: '011501',
      catalogName: '线性稳压器(LDO)',
      catalogNameEn: 'LDO',
      productModel: 'RT9013-33GB',
      productName: 'RT9013-33GB',
      brand: 'RICHTEK',
      package: 'SOT-23-5',
      stock: 210000,
      unitPrice: 0.25,
      description: '超低噪声 500mA RF LDO 稳压器',
      featureBullets: [],
      datasheetUrl: '',
      fetchedAt: Date.now(),
      attrs: [
        { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
        { code: 'param_noise', name: '噪声', value: '25uVrms' },
      ],
    }, { library_type: 'extended' });
    cat.rebuildSeriesIndex();

    // Sync series vectors into the active space (0 private parts!)
    const job = service.startUnifiedReindex({ rebuildSeries: false, force: true });
    assert.ok(job.status === 'running' || job.status === 'done');
    const done = await service.waitForUnifiedReindex();
    assert.equal(done.status, 'done');

    // 1. Default scope='private' still returns 0 when user has 0 private parts (backward compatibility)
    const privRes = await service.searchPartsMemory({ query: '1117', limit: 10 });
    assert.equal(privRes.ok, true);
    assert.equal(privRes.results.length, 0);

    // 2. Full-library RAG (scope='all') finds AMS1117-3.3 by infix substring '1117' with full catalog enrichment!
    const subRes = await service.searchPartsMemory({ query: '1117', scope: 'all', limit: 10 });
    assert.equal(subRes.ok, true);
    assert.ok(subRes.results.length >= 1);
    assert.equal(subRes.results[0].lcsc_id, 'C6186');
    assert.equal(subRes.results[0].catalog_code, '011501');
    assert.equal(subRes.results[0].stock, 300000);
    assert.equal(subRes.results[0].params?.['输出电压'], '3.3V');
    assert.ok(subRes.results[0].match_sources.includes('mpn'));

    // 3. Semantic natural-language query hits RT9013-33GB via part_series vector + reranker!
    const semRes = await service.searchPartsMemory({
      query: '低噪声 RF 稳压',
      scope: 'all',
      catalog: 'ldo',
      dedupe_series: true,
      limit: 10,
    });
    assert.equal(semRes.ok, true);
    assert.equal(semRes.reranked, true);
    assert.ok(semRes.results.length >= 1);
    assert.equal(semRes.results[0].lcsc_id, 'C47773');
    assert.ok(semRes.results[0].match_sources.includes('series_vec'));
    assert.ok(semRes.results[0].match_sources.includes('rerank'));
    assert.ok((semRes.results[0].rerank_score ?? 0) > 0.9);
  } finally {
    cat.close();
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('getStats exposes per-space blob_bytes & 4-entity missing breakdown, and deleteSpace removes target space cleanly', () => {
  const dir = tmpDir('parts-mem-del-space-');
  const cfg = sanitizeToolsConfig({
    memory: {
      enabled: true,
      activeSpaceId: 'local-onnx:model-a:4:int8',
    },
  });
  const service = createPartsMemoryService({
    memoryDir: dir,
    seedVectors: false,
    readConfig: () => cfg,
  });
  const store = service.getStore();
  const mods = new SubcircuitStore({ memoryDir: dir, seedDefaults: false });
  const lessons = new LessonSkillStore({ memoryDir: dir, seedDefaults: false });
  try {
    mods.upsertModule({
      module_id: 'mod_test_del_1',
      title: 'Test LDO',
      domain: 'power',
      summary: 'Test module',
      blueprint: { ports: [], components: [], nets: {} },
    });
    lessons.recordLesson({
      lesson_id: 'les_test_del_1',
      kind: 'pitfall',
      title: 'Test Pitfall',
      stages: ['selection'],
      scenario: 'LDO',
      pitfall: 'test',
      remedy: 'fix',
    });

    const spaceA = 'local-onnx:model-a:4:int8';
    const spaceB = 'local-onnx:model-b:8:fp16';
    store.touchSpace(spaceA, { provider: 'local-onnx', modelId: 'model-a', dim: 4, quant: 'int8' });
    store.touchSpace(spaceB, { provider: 'local-onnx', modelId: 'model-b', dim: 8, quant: 'fp16' });
    store.upsertEntityEmbedding({
      entityType: 'lesson',
      entityId: 'les_test_del_1',
      spaceId: spaceA,
      vector: [1, 0, 0, 0],
      quant: 'int8',
      contentHash: lessons.getLesson('les_test_del_1')?.content_hash ?? '',
    });
    store.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '011501|RT9013',
      partitionKey: '011501',
      spaceId: spaceB,
      vector: [1, 0, 0, 0, 0, 0, 0, 0],
      quant: 'fp16',
      contentHash: 'h1',
    });

    const before = service.getStats();
    assert.equal(before.spaces.length, 2);
    const infoA = before.spaces.find((s) => s.space_id === spaceA);
    const infoB = before.spaces.find((s) => s.space_id === spaceB);
    assert.ok(infoA && infoA.blob_bytes === 4);
    assert.ok(infoB && infoB.blob_bytes === 16);
    // spaceA has lesson synced (0 missing) but module missing (1 missing)
    assert.equal(before.missingByEntityForActiveSpace?.lesson, 0);
    assert.equal(before.missingByEntityForActiveSpace?.module, 1);
    assert.equal(before.missingByEntityForActiveSpace?.total, 1);

    // Delete spaceB
    const delB = service.deleteSpace(spaceB);
    assert.equal(delB.ok, true);
    assert.equal(delB.deleted, true);
    assert.equal(delB.removedVectors, 1);
    assert.equal(cfg.memory.activeSpaceId, spaceA);
    assert.equal(service.getStats().spaces.length, 1);

    // Deleting active spaceA clears cfg.memory.activeSpaceId
    const delA = service.deleteSpace(spaceA);
    assert.equal(delA.ok, true);
    assert.equal(cfg.memory.activeSpaceId, '');
    assert.equal(service.getStats().spaces.length, 0);
  } finally {
    lessons.close();
    mods.close();
    service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});