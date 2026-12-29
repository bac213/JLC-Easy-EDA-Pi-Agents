import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  browseDistilledPack,
  calibrateRerankScore,
  formatCompactRagContext,
  getDistilledRagPackMeta,
  isDistilledRagPackAvailable,
  resetDistilledRagCache,
  searchDesignSchemes,
  searchDesignSchemesHybrid,
  searchPairedSubmodules,
  searchPairedSubmodulesHybrid,
  searchProjectSchemes,
  searchRecurringPitfalls,
} from '../dist/tools/distilledRagPack.js';
import {
  PcbGateScheduler,
  regionBoxesOverlap,
  validateModuleWorkOrders,
} from '../dist/scheduler/pcbGateScheduler.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACK_PATH = path.resolve(
  __dirname,
  '..',
  '..',
  'agent-assets',
  'subcircuits',
  'distilled-rag-pack.json',
);

// ============================================================================
// 1. 生产清洗包 distilled-rag-pack.json 完整性与零竞品红线实测（同时扫描 competitor literals）
// ============================================================================

test('distilled-rag-pack.json exists, parses, is compact <= 6 MB, and has strictly 0 competitor / local path hits', () => {
  assert.ok(fs.existsSync(PACK_PATH), `Missing pack file: ${PACK_PATH}`);
  const raw = fs.readFileSync(PACK_PATH, 'utf8');
  const sizeBytes = Buffer.byteLength(raw, 'utf8');
  assert.ok(sizeBytes > 100_000, `Pack unexpectedly tiny: ${sizeBytes} bytes`);
  assert.ok(sizeBytes <= 6 * 1024 * 1024, `Pack exceeds 6 MB budget: ${sizeBytes} bytes`);

  // 嘉立创 EDA 比赛零竞品铁律：全文正则 /competitor/i 与 /competitor simulator/i 命中严格为 0
  const competitorAMatches = raw.match(new RegExp(['ki', 'cad'].join(''), 'gi')) ?? [];
  assert.equal(competitorAMatches.length, 0, `Found forbidden competitor EDA hits: ${competitorAMatches.slice(0, 5)}`);
  const competitorBMatches = raw.match(new RegExp(['ng', 'spice'].join(''), 'gi')) ?? [];
  assert.equal(competitorBMatches.length, 0, `Found forbidden competitor simulator hits: ${competitorBMatches.slice(0, 5)}`);

  // 本机绝对路径零残留
  const pathMatches = raw.match(/(?:[A-Za-z]:\\|\/home\/|\/Users\/|\/mnt\/)/g) ?? [];
  assert.equal(pathMatches.length, 0, `Found forbidden local path hits: ${pathMatches.slice(0, 5)}`);

  const pack = JSON.parse(raw);
  assert.ok(['4.0.0', '4.1.0'].includes(pack.meta.schema_version), `unexpected schema_version=${pack.meta.schema_version}`);
  assert.equal(pack.meta.pure_permissive_verified, true);
  assert.equal(pack.meta.sanitization.verified_zero_competitor, true);
  assert.equal(pack.meta.sanitization.competitor_hits, 0);
  assert.equal(pack.meta.sanitization.local_path_hits, 0);
  assert.ok(Array.isArray(pack.schemes) && pack.schemes.length >= 500, `schemes=${pack.schemes?.length}`);
  assert.ok(Array.isArray(pack.submodules) && pack.submodules.length >= 500, `submodules=${pack.submodules?.length}`);
  assert.ok(Array.isArray(pack.project_schemes) && pack.project_schemes.length >= 200, `project_schemes=${pack.project_schemes?.length}`);
  const l2Schemes = pack.meta.stats.l2_categories_schemes ?? pack.meta.stats.l2_category_count_schemes;
  const l2Submods = pack.meta.stats.l2_categories_submodules ?? pack.meta.stats.l2_category_count_submodules;
  assert.equal(l2Schemes, 28);
  assert.equal(l2Submods, 28);

  // Also verify companion Apache-2.0 RAG lite files (seed-modules.json + recurring-pitfalls.json) pass zero-competitor & path gates
  const subDir = path.dirname(PACK_PATH);
  for (const extraName of ['seed-modules.json', 'recurring-pitfalls.json']) {
    const extraPath = path.join(subDir, extraName);
    assert.ok(fs.existsSync(extraPath), `Missing Apache-2.0 companion RAG file: ${extraPath}`);
    const extraRaw = fs.readFileSync(extraPath, 'utf8');
    assert.equal((extraRaw.match(new RegExp(['ki', 'cad'].join(''), 'gi')) ?? []).length, 0, `${extraName} leaked competitor A`);
    assert.equal((extraRaw.match(new RegExp(['ng', 'spice'].join(''), 'gi')) ?? []).length, 0, `${extraName} leaked competitor B`);
    assert.equal((extraRaw.match(/(?:[A-Za-z]:\\|\/home\/|\/Users\/|\/mnt\/)/g) ?? []).length, 0, `${extraName} leaked local path`);
  }
});

test('production source directory packages/agent-daemon/src has strictly 0 competitor literals literal hits', () => {
  const srcRoot = path.resolve(__dirname, '..', 'src');
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (/\.(ts|js|mjs|cjs|json)$/i.test(ent.name)) {
        const content = fs.readFileSync(full, 'utf8');
        const m = content.match(new RegExp([['ki', 'cad'].join(''), ['ng', 'spice'].join('')].join('|'), 'gi'));
        if (m) hits.push(`${path.relative(srcRoot, full)}: ${m.slice(0, 5).join(',')}`);
      }
    }
  };
  walk(srcRoot);
  assert.deepEqual(hits, [], `Found residual competitor literals in src/: ${hits.join('; ')}`);
});

// ============================================================================
// 2. 毫秒级词法快查（Stage 1）与缺失文件优雅降级
// ============================================================================

test('Stage-1 lexical search returns high-relevance schemes and paired PCB rules in milliseconds across hardware queries', () => {
  resetDistilledRagCache();
  assert.equal(isDistilledRagPackAvailable(PACK_PATH), true);
  assert.ok(['4.0.0', '4.1.0'].includes(getDistilledRagPackMeta(PACK_PATH)?.schema_version));

  // Warm lazy load once
  searchDesignSchemes('buck converter', { packPath: PACK_PATH, limit: 3 });

  const cases = [
    {
      query: 'buck converter',
      expectSchemeL2: /buck/i,
      expectDomain: 'power',
    },
    {
      query: 'LDO low noise',
      expectSchemeL2: /ldo/i,
      expectDomain: 'power',
    },
    {
      query: 'USB-C ESD',
      expectSchemeL2: /usb/i,
      expectDomain: 'interface',
    },
    {
      query: 'RS-485',
      expectSchemeL2: /rs485|can_rs485/i,
      expectDomain: 'interface',
    },
    {
      query: 'RF bandpass filter antenna',
      expectSchemeL2: /rf_|gnss_or_antenna|opamp_filter/i,
      expectDomain: null,
    },
    {
      query: 'MCU STM32',
      expectSchemeL2: /mcu|clock|can_rs485/i,
      expectDomain: null,
    },
    {
      query: '降压 电源 去耦',
      expectSchemeL2: /buck|ldo|power|mcu/i,
      expectDomain: null,
    },
  ];

  for (const tc of cases) {
    const sRes = searchDesignSchemes(tc.query, { packPath: PACK_PATH, limit: 5 });
    assert.equal(sRes.available, true, `schemes unavailable for ${tc.query}`);
    assert.ok(sRes.hits.length > 0, `no scheme hits for "${tc.query}"`);
    assert.ok(sRes.latencyMs < 50, `slow scheme search (${sRes.latencyMs}ms) for "${tc.query}"`);
    assert.ok(
      sRes.hits.some((h) => tc.expectSchemeL2.test(h.l2_category)),
      `query "${tc.query}" missed expected L2 ${tc.expectSchemeL2}, got: ${sRes.hits.map((h) => h.l2_category).join(', ')}`,
    );
    if (tc.expectDomain) {
      assert.equal(sRes.hits[0].domain, tc.expectDomain, `top hit domain mismatch for "${tc.query}"`);
    }

    const pRes = searchPairedSubmodules(tc.query, { packPath: PACK_PATH, limit: 4 });
    assert.equal(pRes.available, true);
    assert.ok(pRes.hits.length > 0, `no paired submodule hits for "${tc.query}"`);
    assert.ok(pRes.latencyMs < 50, `slow paired search (${pRes.latencyMs}ms) for "${tc.query}"`);
    assert.ok(
      pRes.hits[0].pcb_layout_rules.length > 0 || pRes.hits[0].sch_drawing_rules.length > 0,
      `paired hit missing actionable rules for "${tc.query}"`,
    );
  }

  // Domain + minScore + limit + compact context budget
  const rfOnly = searchPairedSubmodules('antenna matching', {
    packPath: PACK_PATH,
    domain: 'rf',
    minScore: 0.25,
    limit: 3,
  });
  assert.ok(rfOnly.hits.length > 0 && rfOnly.hits.length <= 3);
  assert.ok(rfOnly.hits.every((h) => h.domain === 'rf' && h.score >= 0.25));

  const compactMd = formatCompactRagContext(rfOnly.hits, 900);
  assert.ok(compactMd.length > 0 && compactMd.length <= 900, `compact context exceeded budget: ${compactMd.length}`);
});

test('lexical tokenization splits glued CJK/ASCII and keeps IC model boundaries exact', () => {
  const production = JSON.parse(fs.readFileSync(PACK_PATH, 'utf8'));
  const base = production.schemes[0];
  const makeScheme = (id, title, mpn) => ({
    ...base,
    id,
    title,
    anchor_ic: { ...(base.anchor_ic ?? {}), value: mpn },
    electrical_specs: { ...(base.electrical_specs ?? {}), key_ic_mpn: mpn },
    key_ics: [mpn],
    tags: [mpn.toLowerCase()],
    summary_zh: `${title} 的可复用工程方案`,
    summary_en: `${title} reusable engineering scheme`,
  });
  const fixture = path.join(__dirname, `.distilled-rag-token-fixture-${process.pid}.json`);
  const fixturePack = {
    meta: production.meta,
    schemes: [
      makeScheme('fixture-ne555', 'NE555 流水灯多谐振荡器', 'NE555'),
      makeScheme('fixture-ne5534', 'NE5534 精密运算放大器', 'NE5534'),
      makeScheme('fixture-cd4017', 'CD4017 十进制计数器', 'CD4017'),
      makeScheme('fixture-stm32f401', 'STM32F401 MCU 最小系统', 'STM32F401'),
      makeScheme('fixture-ams1117', 'AMS1117 线性稳压器', 'AMS1117'),
    ],
    submodules: production.submodules.slice(0, 1),
  };
  fs.writeFileSync(fixture, JSON.stringify(fixturePack), 'utf8');
  try {
    resetDistilledRagCache();
    const glued = searchDesignSchemes('555流水灯', { packPath: fixture, limit: 5 });
    assert.equal(glued.hits[0]?.id, 'fixture-ne555', 'glued CJK/ASCII query must recall NE555');

    for (const [query, expected] of [
      ['NE555', 'fixture-ne555'],
      ['CD4017', 'fixture-cd4017'],
      ['STM32F401', 'fixture-stm32f401'],
      ['AMS1117', 'fixture-ams1117'],
    ]) {
      const exact = searchDesignSchemes(query, { packPath: fixture, limit: 5 });
      assert.equal(exact.hits[0]?.id, expected, `${query} must use a complete model boundary`);
    }
    const buck = searchDesignSchemes('buck converter', { packPath: PACK_PATH, limit: 3 });
    assert.equal(buck.hits[0]?.domain, 'power', 'buck converter top hit must be in power domain');
    assert.match(buck.hits[0]?.l2_category ?? '', /buck/i, 'buck converter top hit must match buck L2');

    // Whole-project RAG (250 project_schemes) + recurring pitfalls (oxme-v1.0.0: 240 entries) fast lexical recall
    const projRes = searchProjectSchemes('USB Type-C STM32 buck sensor', { packPath: PACK_PATH, limit: 3 });
    assert.equal(projRes.available, true);
    assert.ok(projRes.totalCandidates >= 200, `expected >=200 project_schemes, got ${projRes.totalCandidates}`);
    assert.ok(projRes.hits.length >= 1 && projRes.latencyMs < 50);
    const projBrowse = browseDistilledPack({ collection: 'project_schemes', packPath: PACK_PATH, limit: 5 });
    assert.equal(projBrowse.available, true);
    assert.ok(projBrowse.collectionTotal >= 200);
    assert.equal(projBrowse.items.length, 5);

    const pitRes = searchRecurringPitfalls('ground plane copper pour decoupling', { kinds: ['pcb_defect', 'review_pitfall'], limit: 3 });
    assert.equal(pitRes.available, true);
    assert.ok(pitRes.totalCandidates >= 200, `expected >=200 pitfalls, got ${pitRes.totalCandidates}`);
    assert.ok(pitRes.hits.length >= 1 && pitRes.latencyMs < 250, `pitfalls cold search latencyMs=${pitRes.latencyMs}`);
  } finally {
    resetDistilledRagCache();
    fs.rmSync(fixture, { force: true });
  }
});

test('graceful degradation when distilled-rag-pack.json is missing (sync and hybrid never throw)', async () => {
  const missingPath = path.resolve(__dirname, 'non-existent-distilled-rag-pack-404.json');
  const s = searchDesignSchemes('buck converter', { packPath: missingPath });
  assert.equal(s.available, false);
  assert.deepEqual(s.hits, []);

  const p = searchPairedSubmodules('USB-C ESD', { packPath: missingPath });
  assert.equal(p.available, false);
  assert.deepEqual(p.hits, []);

  const h = await searchDesignSchemesHybrid('buck converter', {
    packPath: missingPath,
    useConfigDrivers: false,
  });
  assert.equal(h.available, false);
  assert.equal(h.reranked, false);
  assert.deepEqual(h.hits, []);
});

// ============================================================================
// 3. 三段式混合检索（EmbeddingDriver RRF + RerankerDriver 精排 + 零崩溃降级）
// ============================================================================

test('Hybrid Stage-2 EmbeddingDriver boosts semantic hit via RRF and reuses spaceId cache without re-embedding', async () => {
  resetDistilledRagCache();
  // Pick a real RF submodule so we can test pure semantic recall against a lexical-miss query
  const rfList = searchPairedSubmodules('antenna', { packPath: PACK_PATH, domain: 'rf', limit: 3 });
  assert.ok(rfList.hits.length > 0);
  const targetTitle = rfList.hits[0].title;

  let queryEmbedCalls = 0;
  let docEmbedCalls = 0;
  let totalDocsEmbedded = 0;

  const mockEmbeddingDriver = {
    provider: 'local-onnx',
    detectedDim: 4,
    lastError: null,
    async embed(texts, kind) {
      if (kind === 'query') {
        queryEmbedCalls += 1;
        return texts.map(() => [1, 0, 0, 0]);
      }
      docEmbedCalls += 1;
      totalDocsEmbedded += texts.length;
      return texts.map((t) => (t.includes(targetTitle) ? [0.99, 0.1, 0, 0] : [0, 1, 0, 0]));
    },
    dispose() {},
  };

  // Query has ZERO lexical overlap with RF records, yet vector RRF must promote targetTitle to #1!
  const first = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', {
    packPath: PACK_PATH,
    domain: 'rf',
    limit: 5,
    embeddingDriver: mockEmbeddingDriver,
    useConfigDrivers: false,
    spaceId: 'test-space:rf-v1',
    maxLazyEmbed: 250,
  });

  assert.equal(first.available, true);
  assert.equal(first.embedding_provider, 'local-onnx');
  assert.equal(first.space_id, 'test-space:rf-v1');
  assert.ok(first.embedded_count > 0, 'first call should lazily embed corpus');
  assert.ok(first.hits.length > 0, 'vector recall should retrieve semantic hit despite 0 lexical match');
  assert.equal(first.hits[0].title, targetTitle);
  assert.ok(first.hits[0].sources.includes('vector'));
  assert.ok((first.hits[0].vector_score ?? 0) > 0.9);
  assert.equal(queryEmbedCalls, 1);
  assert.equal(docEmbedCalls, 1);

  // Second call in the same spaceId must hit vector cache with ZERO doc re-embedding
  const second = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', {
    packPath: PACK_PATH,
    domain: 'rf',
    limit: 5,
    embeddingDriver: mockEmbeddingDriver,
    useConfigDrivers: false,
    spaceId: 'test-space:rf-v1',
    maxLazyEmbed: 250,
  });

  assert.equal(second.embedded_count, 0, 'cached docs must NOT be re-embedded');
  assert.equal(docEmbedCalls, 1, 'doc embed count must stay unchanged on cache hit');
  assert.ok(second.cache_hits >= totalDocsEmbedded);
  assert.equal(second.hits[0].title, targetTitle);
});

test('Hybrid Stage-3 RerankerDriver calibrates local-onnx logits via sigmoid and enforces rerankThreshold', async () => {
  resetDistilledRagCache();
  // Verify calibrateRerankScore directly (local-onnx logit vs rerank-api [0,1])
  assert.ok(calibrateRerankScore(3.0, 'local-onnx') > 0.95);
  assert.ok(calibrateRerankScore(-2.5, 'local-onnx') < 0.08);
  assert.equal(calibrateRerankScore(0.73, 'rerank-api'), 0.73);

  // Inject local-onnx reranker that flips rank #2 -> high logit (+3.2) and demotes others to negative logits (-2.0)
  let capturedDocsCount = 0;
  const mockOnnxReranker = {
    provider: 'local-onnx',
    lastError: null,
    async rerank(_query, documents) {
      capturedDocsCount = documents.length;
      return documents.map((_, idx) => ({
        index: idx,
        score: idx === 2 ? 3.2 : idx === 0 ? 0.8 : -2.2,
      }));
    },
    dispose() {},
  };

  const baseline = searchDesignSchemes('buck converter', { packPath: PACK_PATH, limit: 5 });
  assert.ok(baseline.hits.length >= 3);
  const expectedWinnerId = baseline.hits[2].id;

  const reranked = await searchDesignSchemesHybrid('buck converter', {
    packPath: PACK_PATH,
    limit: 5,
    rerankerDriver: mockOnnxReranker,
    useConfigDrivers: false,
    rerankThreshold: 0.6,
  });

  assert.equal(reranked.reranked, true);
  assert.equal(reranked.reranker_provider, 'local-onnx');
  assert.ok(capturedDocsCount >= 3);
  assert.equal(reranked.hits.length, 2, 'negative-logit docs (< 0.6 after sigmoid) must be filtered out');
  assert.equal(reranked.hits[0].id, expectedWinnerId);
  assert.ok((reranked.hits[0].rerank_score ?? 0) > 0.95);
  assert.ok(reranked.hits[0].sources.includes('rerank'));
});

test('Hybrid pipeline degrades gracefully without throwing when embedding/reranker drivers return null or throw', async () => {
  resetDistilledRagCache();
  const nullEmbedding = {
    provider: 'openai-compatible',
    detectedDim: null,
    lastError: 'mock 503 upstream',
    async embed() {
      return null;
    },
    dispose() {},
  };
  const throwingReranker = {
    provider: 'rerank-api',
    lastError: null,
    async rerank() {
      throw new Error('simulated rerank timeout');
    },
    dispose() {},
  };

  const res1 = await searchDesignSchemesHybrid('LDO low noise', {
    packPath: PACK_PATH,
    limit: 4,
    embeddingDriver: nullEmbedding,
    rerankerDriver: throwingReranker,
    useConfigDrivers: false,
  });
  assert.equal(res1.available, true);
  assert.equal(res1.reranked, false);
  assert.ok(res1.hits.length > 0, 'must fall back cleanly to Stage-1 lexical hits');
  assert.ok((res1.degraded_reason?.length ?? 0) >= 2);

  const throwingEmbedding = {
    provider: 'local-onnx',
    detectedDim: null,
    lastError: null,
    async embed() {
      throw new Error('onnx init failed');
    },
    dispose() {},
  };
  const nullReranker = {
    provider: 'local-onnx',
    lastError: 'model missing',
    async rerank() {
      return null;
    },
    dispose() {},
  };
  const res2 = await searchPairedSubmodulesHybrid('USB-C ESD', {
    packPath: PACK_PATH,
    limit: 4,
    embeddingDriver: throwingEmbedding,
    rerankerDriver: nullReranker,
    useConfigDrivers: false,
  });
  assert.equal(res2.available, true);
  assert.equal(res2.reranked, false);
  assert.ok(res2.hits.length > 0);
  assert.ok((res2.degraded_reason?.length ?? 0) >= 2);
});

// ============================================================================
// 4. PcbGateScheduler V4 四阶段互斥工单并发门禁状态机全覆盖测试
// ============================================================================

function makeValidWorkOrders() {
  return [
    {
      moduleId: 'mod_psu',
      subType: 'power_loop',
      refs: ['U1', 'L1', 'C1', 'C2', 'D1'],
      regionBox: [0, 0, 25, 20],
      lessonIds: ['lesson-si-pi-r6-power-loop'],
    },
    {
      moduleId: 'mod_mcu',
      subType: 'ic_star',
      refs: ['U2', 'Y1', 'C10', 'C11', 'R10'],
      // Tightly adjacent to mod_psu along x=25 (touching edge allowed, zero interior overlap!)
      regionBox: { x: 25, y: 0, w: 30, h: 20 },
      lessonIds: ['lesson-mcu-xtal-guard'],
    },
    {
      moduleId: 'mod_bpf',
      subType: 'hybrid_bank',
      refs: ['U9', 'U10', 'L2', 'L4', 'C20', 'C21'],
      regionBox: { x: 0, y: 20, w: 30, h: 25 },
      subUnits: [
        { id: 'bpf_switches', kind: 'ic_star', refs: ['U9', 'U10'] },
        { id: 'bpf_toroids', kind: 'passive_array', refs: ['L2', 'L4', 'C20', 'C21'] },
      ],
      lessonIds: ['lesson-rf-toroid-orthogonal', 'lesson-rf-agnd-shield'],
    },
    {
      moduleId: 'mod_usb',
      subType: 'ic_star',
      refs: ['J1', 'U5', 'R21', 'R22', 'C30'],
      regionBox: { x: 30, y: 20, w: 25, h: 25 },
      lessonIds: ['lesson-usb-esd-placement'],
    },
  ];
}

test('PcbGateScheduler P1 gate blocks before briefReady / blocking drift, and enforces mutex work orders', () => {
  const sched = new PcbGateScheduler();
  assert.equal(sched.getSnapshot().phase, 'awaiting_brief');

  // Block P1 before briefReady
  const p1BeforeBrief = sched.startFloorplan();
  assert.equal(p1BeforeBrief.ok, false);
  assert.match(p1BeforeBrief.error ?? '', /briefReady/);

  // Block P1 when 1-second reconcile has blocking drift
  const briefWithDrift = sched.markBriefReady({ briefReady: true, blockingDriftCount: 2 });
  assert.equal(briefWithDrift.ok, false);
  assert.equal(sched.canStartFloorplan().allowed, false);

  // Clear blocking drift -> P1 allowed
  const briefOk = sched.markBriefReady({
    briefReady: true,
    blockingDriftCount: 0,
    briefPath: '.eda-agent/pcb-brief.yaml',
    lessonIds: ['lesson-board-4layer-stackup'],
  });
  assert.equal(briefOk.ok, true);
  assert.equal(sched.startFloorplan().ok, true);
  assert.equal(sched.getSnapshot().phase, 'p1_floorplan');

  // Hard reject duplicate refs across modules
  const dupRefOrders = makeValidWorkOrders();
  dupRefOrders[1].refs.push('U1');
  const dupRes = sched.lockFloorplan(dupRefOrders);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.conflicts?.some((c) => c.kind === 'duplicate_ref' && c.ref === 'U1'));
  assert.equal(sched.getSnapshot().floorplanLocked, false);

  // Hard reject overlapping region boxes
  assert.equal(regionBoxesOverlap({ x: 0, y: 0, w: 25, h: 20 }, { x: 25, y: 0, w: 30, h: 20 }), false);
  const overlapOrders = makeValidWorkOrders();
  overlapOrders[1].regionBox = { x: 20, y: 0, w: 30, h: 20 }; // overlaps x=[20..25]
  const ovRes = sched.lockFloorplan(overlapOrders);
  assert.equal(ovRes.ok, false);
  assert.ok(ovRes.conflicts?.some((c) => c.kind === 'overlapping_region'));

  // Validate helper directly as well
  assert.equal(validateModuleWorkOrders(makeValidWorkOrders()).ok, true);

  // Lock valid mutex work orders -> transitions to p2_local_layout
  const locked = sched.lockFloorplan(makeValidWorkOrders());
  assert.equal(locked.ok, true);
  assert.equal(locked.phase, 'p2_local_layout');
  assert.deepEqual(locked.lockedModuleIds, ['mod_psu', 'mod_mcu', 'mod_bpf', 'mod_usb']);
});

test('PcbGateScheduler P2 allows true multi-module concurrency (up to 3) and hard-blocks duplicate, ref poaching, and overlap', () => {
  const sched = new PcbGateScheduler({ maxConcurrentLocal: 3 });
  // Cannot dispatch P2 before P1 lock
  assert.equal(sched.dispatchLocalLayout('mod_psu').ok, false);

  sched.markBriefReady({ briefReady: true, blockingDriftCount: 0 });
  sched.startFloorplan();
  assert.equal(sched.lockFloorplan(makeValidWorkOrders()).ok, true);

  // True parallel dispatch of 3 non-overlapping modules
  const d1 = sched.dispatchLocalLayout('mod_psu');
  const d2 = sched.dispatchLocalLayout('mod_mcu');
  const d3 = sched.dispatchLocalLayout('mod_bpf');
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  assert.equal(d3.ok, true);
  assert.deepEqual(d3.activeModuleIds, ['mod_psu', 'mod_mcu', 'mod_bpf']);

  // Hard block duplicate dispatch of already running module
  const dupRun = sched.dispatchLocalLayout('mod_psu');
  assert.equal(dupRun.ok, false);
  assert.match(dupRun.error ?? '', /重复派发/);

  // Hard block 4th concurrent module (maxConcurrentLocal = 3)
  const capHit = sched.dispatchLocalLayout('mod_usb');
  assert.equal(capHit.ok, false);
  assert.match(capHit.error ?? '', /3\/3/);

  // Complete mod_psu to free 1 concurrency slot
  assert.equal(
    sched.completeLocalLayout('mod_psu', {
      digestPath: '.eda-agent/pcb-modules/mod_psu.yaml',
      digestExported: true,
      blockedExitPorts: 0,
      appliedLessonIds: ['lesson-si-pi-r6-power-loop'],
    }).ok,
    true,
  );

  // Hard block cross-module ref poaching (mod_usb trying to touch U1 owned by mod_psu)
  const poach = sched.dispatchLocalLayout('mod_usb', { refsOverride: ['J1', 'U1'] });
  assert.equal(poach.ok, false);
  assert.match(poach.error ?? '', /跨模块抢件/);

  // Hard block overlapping / out-of-bounds regionBoxOverride colliding with active mod_bpf
  const boxEscape = sched.dispatchLocalLayout('mod_usb', { regionBoxOverride: { x: 25, y: 20, w: 20, h: 20 } });
  assert.equal(boxEscape.ok, false);
  assert.match(boxEscape.error ?? '', /越出|重叠/);

  // Clean dispatch of mod_usb succeeds
  assert.equal(sched.dispatchLocalLayout('mod_usb').ok, true);
});

test('PcbGateScheduler P3 blocks missing digests & blocked exit ports (returning exact redispatch moduleIds)', () => {
  const sched = new PcbGateScheduler();
  sched.markBriefReady({ briefReady: true, blockingDriftCount: 0 });
  sched.startFloorplan();
  sched.lockFloorplan(makeValidWorkOrders());

  // Dispatch and complete 3 modules, leave mod_usb missing digest and mod_bpf with 2 blocked exits
  for (const id of ['mod_psu', 'mod_mcu', 'mod_bpf']) {
    assert.equal(sched.dispatchLocalLayout(id).ok, true);
  }
  sched.completeLocalLayout('mod_psu', {
    digestPath: '.eda-agent/pcb-modules/mod_psu.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });
  sched.completeLocalLayout('mod_mcu', {
    digestPath: '.eda-agent/pcb-modules/mod_mcu.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });
  sched.completeLocalLayout('mod_bpf', {
    digestPath: '.eda-agent/pcb-modules/mod_bpf.yaml',
    digestExported: true,
    blockedExitPorts: 2,
    blockedPortNames: ['ANT', 'BPF_OUT'],
  });

  // Missing digest for mod_usb blocks P3
  const p3Missing = sched.startTrunkRouting();
  assert.equal(p3Missing.ok, false);
  assert.deepEqual(p3Missing.missingDigestModuleIds, ['mod_usb']);

  // Complete mod_usb cleanly -> now P3 blocks strictly due to mod_bpf blockedExitPorts=2
  assert.equal(sched.dispatchLocalLayout('mod_usb').ok, true);
  sched.completeLocalLayout('mod_usb', {
    digestPath: '.eda-agent/pcb-modules/mod_usb.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });

  const p3Blocked = sched.startTrunkRouting();
  assert.equal(p3Blocked.ok, false);
  assert.deepEqual(p3Blocked.redispatchModuleIds, ['mod_bpf']);
  assert.equal(p3Blocked.phase, 'p2_local_layout');

  // Re-run ONLY mod_bpf (other modules remain completed!) and clear blocked exits
  assert.equal(sched.dispatchLocalLayout('mod_mcu').ok, false);
  assert.equal(sched.dispatchLocalLayout('mod_bpf').ok, true);
  sched.completeLocalLayout('mod_bpf', {
    digestPath: '.eda-agent/pcb-modules/mod_bpf.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });

  assert.equal(sched.startTrunkRouting().ok, true);
  assert.equal(sched.getSnapshot().phase, 'p3_trunk_routing');

  // Mid-P3 trunk routing discovers blocked exit on mod_mcu -> auto bounces ONLY mod_mcu
  const bounce = sched.completeTrunkRouting({
    trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml',
    blockedExitPorts: 1,
    blockedModuleIds: ['mod_mcu'],
  });
  assert.equal(bounce.ok, false);
  assert.deepEqual(bounce.redispatchModuleIds, ['mod_mcu']);
  assert.equal(bounce.phase, 'p2_local_layout');

  // Fix mod_mcu and complete P3 cleanly
  assert.equal(sched.dispatchLocalLayout('mod_mcu').ok, true);
  sched.completeLocalLayout('mod_mcu', {
    digestPath: '.eda-agent/pcb-modules/mod_mcu.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });
  assert.equal(sched.startTrunkRouting().ok, true);
  assert.equal(
    sched.completeTrunkRouting({
      trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml',
      blockedExitPorts: 0,
    }).ok,
    true,
  );
  assert.equal(sched.getSnapshot().phase, 'p4_review');
});

test('PcbGateScheduler P4 blocks fake PASS without official DRC, enforces manual user redispatch confirm, 2-round cap, and lesson feedback', () => {
  function runUpToP4() {
    const s = new PcbGateScheduler({ maxConcurrentLocal: 3, maxReviewRounds: 2 });
    s.markBriefReady({
      briefReady: true,
      blockingDriftCount: 0,
      lessonIds: ['lesson-board-4layer-stackup'],
    });
    s.startFloorplan();
    s.lockFloorplan(makeValidWorkOrders());
    for (const id of ['mod_psu', 'mod_mcu', 'mod_bpf']) s.dispatchLocalLayout(id);
    for (const id of ['mod_psu', 'mod_mcu', 'mod_bpf']) {
      s.completeLocalLayout(id, {
        digestPath: `.eda-agent/pcb-modules/${id}.yaml`,
        digestExported: true,
        blockedExitPorts: 0,
      });
    }
    s.dispatchLocalLayout('mod_usb');
    s.completeLocalLayout('mod_usb', {
      digestPath: '.eda-agent/pcb-modules/mod_usb.yaml',
      digestExported: true,
      blockedExitPorts: 0,
      rejectedLessonIds: ['lesson-usb-esd-placement'],
    });
    s.startTrunkRouting();
    s.completeTrunkRouting({ trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml', blockedExitPorts: 0 });
    return s;
  }

  // Case A: Fake PASS without official DRC -> HARD BLOCKED, then user-confirmed Round 1 rework -> Round 2 DRC-verified PASS
  const schedA = runUpToP4();
  assert.equal(schedA.startFinalReview().reviewRound, 1);

  const fakePass = schedA.submitFinalReview({
    verdict: 'pass',
    officialDrcRan: false,
  });
  assert.equal(fakePass.ok, false);
  assert.equal(fakePass.phase, 'p4_review');
  assert.match(fakePass.error ?? '', /officialDrcRan/);

  const drcFailedPass = schedA.submitFinalReview({
    verdict: 'pass',
    officialDrcRan: true,
    officialDrcPassed: false,
    officialDrcErrorCount: 3,
  });
  assert.equal(drcFailedPass.ok, false);
  assert.equal(drcFailedPass.phase, 'p4_review');

  // Round 1 emits dispatch_queue -> MUST pause in awaiting_user_redispatch_confirm (NO silent auto-redispatch!)
  const r1Fix = schedA.submitFinalReview({
    verdict: 'needs_fix',
    officialDrcRan: true,
    officialDrcPassed: false,
    officialDrcErrorCount: 2,
    reviewLessonIds: ['lesson-drc-silkscreen-check'],
    dispatchQueue: [
      {
        dispatchId: 'disp-bpf-1',
        targetStage: 'p2_local_layout',
        targetModuleId: 'mod_bpf',
        reason: 'L2/L4 磁环间距不足需正交拉大',
        severity: 'blocker',
      },
      {
        dispatchId: 'disp-usb-2',
        targetStage: 'p2_local_layout',
        targetModuleId: 'mod_usb',
        reason: '丝印轻微压焊盘（可选修复）',
        severity: 'warn',
      },
    ],
  });
  assert.equal(r1Fix.ok, true);
  assert.equal(r1Fix.phase, 'awaiting_user_redispatch_confirm');
  assert.equal(r1Fix.awaitingUserConfirm, true);

  // Silent auto-redispatch attempts MUST ALL BE BLOCKED while awaiting user confirmation
  assert.equal(schedA.startFloorplan().ok, false);
  assert.equal(schedA.dispatchLocalLayout('mod_bpf').ok, false);
  assert.equal(schedA.startTrunkRouting().ok, false);

  // User checks ONLY disp-bpf-1 (skips disp-usb-2)
  const confirmed = schedA.confirmUserRedispatch(['disp-bpf-1']);
  assert.equal(confirmed.ok, true);
  assert.equal(confirmed.phase, 'p2_local_layout');
  assert.deepEqual(confirmed.approvedDispatchIds, ['disp-bpf-1']);
  assert.deepEqual(confirmed.skippedDispatchIds, ['disp-usb-2']);
  assert.deepEqual(confirmed.unlockedModuleIds, ['mod_bpf']);

  // Only mod_bpf is unlocked; mod_usb remains completed and locked
  assert.equal(schedA.dispatchLocalLayout('mod_usb').ok, false);
  assert.equal(schedA.dispatchLocalLayout('mod_bpf').ok, true);
  schedA.completeLocalLayout('mod_bpf', {
    digestPath: '.eda-agent/pcb-modules/mod_bpf.yaml',
    digestExported: true,
    blockedExitPorts: 0,
    appliedLessonIds: ['lesson-rf-toroid-orthogonal'],
  });
  assert.equal(schedA.startTrunkRouting().ok, true);
  assert.equal(
    schedA.completeTrunkRouting({ trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml', blockedExitPorts: 0 }).ok,
    true,
  );

  // Round 2 PASS with official JLCEDA DRC verified -> emits batch lessons/feedback payload
  assert.equal(schedA.startFinalReview().reviewRound, 2);
  const r2Pass = schedA.submitFinalReview({
    verdict: 'pass',
    officialDrcRan: true,
    officialDrcPassed: true,
    officialDrcErrorCount: 0,
    lessonEvaluations: [
      { lessonId: 'lesson-rf-toroid-orthogonal', outcome: 'adopted', note: 'Orthogonal layout passed' },
      { lessonId: 'lesson-usb-esd-placement', outcome: 'rejected', note: 'Board edge kept original ESD order' },
    ],
  });
  assert.equal(r2Pass.ok, true);
  assert.equal(r2Pass.phase, 'passed');
  assert.equal(r2Pass.lessonFeedbackPayloads?.endpoint, '/api/knowledge/lessons/feedback');
  const items = r2Pass.lessonFeedbackPayloads?.items ?? [];
  assert.ok(items.length >= 5, `expected tracked lessons across board+modules+review, got ${items.length}`);
  const rfFb = items.find((i) => i.lesson_id === 'lesson-rf-toroid-orthogonal');
  const usbFb = items.find((i) => i.lesson_id === 'lesson-usb-esd-placement');
  assert.equal(rfFb?.outcome, 'adopted');
  assert.equal(rfFb?.store_kind, 'adopted');
  assert.equal(usbFb?.outcome, 'rejected');
  assert.equal(usbFb?.store_kind, 'injected');

  // Case B: Max convergence limit (maxReviewRounds = 2) -> Round 2 needs_fix hard-locks into manual_intervention_required
  const schedB = runUpToP4();
  schedB.startFinalReview(); // Round 1
  schedB.submitFinalReview({
    verdict: 'needs_fix',
    officialDrcRan: true,
    officialDrcPassed: false,
    officialDrcErrorCount: 1,
    dispatchQueue: [
      { dispatchId: 'd-1', targetStage: 'p3_trunk_routing', reason: 'Trunk clearance warning' },
    ],
  });
  assert.equal(schedB.confirmUserRedispatch(['d-1']).phase, 'p3_trunk_routing');
  assert.equal(
    schedB.completeTrunkRouting({ trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml', blockedExitPorts: 0 }).ok,
    true,
  );
  assert.equal(schedB.startFinalReview().reviewRound, 2); // Round 2 (at maxReviewRounds=2)
  const r2StillFail = schedB.submitFinalReview({
    verdict: 'needs_fix',
    officialDrcRan: true,
    officialDrcPassed: false,
    officialDrcErrorCount: 1,
    dispatchQueue: [
      { dispatchId: 'd-2', targetStage: 'p3_trunk_routing', reason: 'Still unresolved trunk clearance' },
    ],
  });
  assert.equal(r2StillFail.ok, true);
  assert.equal(r2StillFail.phase, 'manual_intervention_required');
  assert.equal(r2StillFail.escalatedToHuman, true);
  // All further automated dispatches are permanently locked
  assert.equal(schedB.startFloorplan().ok, false);
  assert.equal(schedB.dispatchLocalLayout('mod_psu').ok, false);
  assert.equal(schedB.startTrunkRouting().ok, false);
});
