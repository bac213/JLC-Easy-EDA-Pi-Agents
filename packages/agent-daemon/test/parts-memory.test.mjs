import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
  assert.equal(cfg.memory.embedding.quantization, 'fp16');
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
    assert.ok(core.prepare("SELECT name FROM sqlite_master WHERE name = 'parts_memory'").get());
    assert.equal(vectors.prepare("SELECT name FROM sqlite_master WHERE name = 'parts_fts'").get(), undefined);
    assert.ok(vectors.prepare("SELECT name FROM sqlite_master WHERE name = 'part_embeddings'").get());
    assert.ok(vectors.prepare("SELECT name FROM sqlite_master WHERE name = 'embedding_spaces'").get());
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