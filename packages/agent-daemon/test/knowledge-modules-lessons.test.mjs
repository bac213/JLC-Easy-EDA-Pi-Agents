import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from '../dist/tools/sqliteCompat.js';
import { LcscCatalogStore } from '../dist/tools/lcscCatalogStore.js';
import { extractSeriesMetadata } from '../dist/tools/lcscParamParser.js';
import { sanitizePartsMemoryConfig } from '../dist/tools/toolsConfig.js';
import {
  computeTopologyHash,
  normalizeBlueprintRefs,
  resetSubcircuitStore,
  SubcircuitStore,
} from '../dist/tools/subcircuitStore.js';
import { LessonSkillStore, resetLessonSkillStore } from '../dist/tools/lessonSkillStore.js';
import { PartsMemoryStore } from '../dist/tools/partsMemoryStore.js';
import { createPartsMemoryService, resetPartsMemoryService } from '../dist/tools/partsMemoryService.js';
import { closeWorkflowResources, submitModuleArtifact } from '../dist/tools/workflowService.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('SubcircuitStore normalizes refs, ignores passive vendor lcsc in topology_hash, and links domain 1 on out-of-stock', async () => {
  const dir = makeTmpDir('subckt-');
  const catalog = new LcscCatalogStore({ memoryDir: dir });
  const mods = new SubcircuitStore({ memoryDir: dir });
  try {
    // 准备域 1 里的同规格基础库电容 + 备选 LDO
    catalog.upsertOfficialPart(
      {
        lcscId: 'C1525',
        itemId: 1525,
        catalogCode: '010201',
        catalogName: '贴片电容(MLCC)',
        catalogNameEn: 'MLCC',
        productModel: 'CL05B104KO5NNNC',
        productName: '100nF 50V X7R',
        package: '0402',
        description: '',
        featureBullets: [],
        stock: 5000000,
        brand: 'Samsung',
        attrs: [
          { code: 'param_10951_n', name: '容值', value: '100nF' },
          { code: 'param_10953_n', name: '额定电压', value: '50V' },
          { code: 'param_10954', name: '温度系数', value: 'X7R' },
        ],
        datasheetUrl: '',
        fetchedAt: Date.now(),
      },
      { library_type: 'basic' },
    );
    catalog.upsertOfficialPart({
      lcscId: 'C47773',
      itemId: 47773,
      catalogCode: '011501',
      catalogName: '线性稳压器(LDO)',
      catalogNameEn: 'LDO',
      productModel: 'RT9013-33GB',
      productName: 'RT9013-33GB',
      package: 'SOT-23-5',
      description: 'LDO',
      featureBullets: [],
      stock: 0,
      brand: 'Richtek',
      attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      datasheetUrl: '',
      fetchedAt: Date.now(),
    });
    catalog.upsertOfficialPart({
      lcscId: 'C180820',
      itemId: 180820,
      catalogCode: '011501',
      catalogName: '线性稳压器(LDO)',
      catalogNameEn: 'LDO',
      productModel: 'RT9078-33GJ5',
      productName: 'RT9078-33GJ5',
      package: 'SOT-23-5',
      description: 'Low Iq LDO',
      featureBullets: [],
      stock: 40000,
      brand: 'Richtek',
      attrs: [
        { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
        { code: 'param_13310_n', name: '静态电流(Iq)', value: '2uA' },
      ],
      datasheetUrl: '',
      fetchedAt: Date.now(),
    });

    const bpA = {
      ports: [
        { name: 'VBUS_5V', dir: 'power' },
        { name: 'VDD_3V3', dir: 'power' },
      ],
      components: [
        { ref: 'U101', part: 'RT9013-33GB', lcsc: 'C47773', pkg: 'SOT-23-5', is_core: true },
        {
          ref: 'C101',
          value: '100nF 16V',
          lcsc: 'C5137468',
          pkg: '0402',
          passive_spec: { kind: 'capacitor', value: '100nF', package: '0402', voltage_min: '16V', dielectric: 'X7R' },
        },
      ],
      nets: { VBUS_5V: ['U101.1', 'C101.1'], VDD_3V3: ['U101.5'] },
    };
    const bpB = {
      ...bpA,
      components: [
        bpA.components[0],
        { ...bpA.components[1], lcsc: 'C999111' }, // 仅电容厂商 C 编号不同
      ],
    };

    const normA = normalizeBlueprintRefs(bpA);
    assert.equal(normA.blueprint.components[0].ref, 'U$1');
    assert.equal(normA.blueprint.components[1].ref, 'C$1');
    assert.deepEqual(normA.blueprint.nets.VBUS_5V, ['U$1.1', 'C$1.1']);

    // 换阻容厂家哈希一致，换输出轨（3.3V -> 5.0V）哈希不同
    assert.equal(
      computeTopologyHash(normA.blueprint, ['3.3V']),
      computeTopologyHash(normalizeBlueprintRefs(bpB).blueprint, ['3.3V']),
    );
    assert.notEqual(
      computeTopologyHash(normA.blueprint, ['3.3V']),
      computeTopologyHash(normA.blueprint, ['5.0V']),
    );

    const saved = mods.upsertModule({
      title: '5V转3.3V 低压差 LDO 模块',
      domain: 'power',
      summary: '基于 RT9013-33GB 的 5V 转 3.3V 稳压供电模块',
      output_rails: ['3.3V'],
      blueprint: bpA,
      trust_level: 'verified',
    });
    assert.equal(saved.created, true);

    // 实例化（默认全局连续顺延，不再默认跳 100/200/300 百位段）：已有 U1/R1/R2 -> U2 / C1；模拟缺货推替身 & 雷达
    const inst = await mods.instantiateModule(saved.module.module_id, {
      existing_refs: ['U1', 'R1', 'R2'],
      catalogStore: catalog,
      verifyLiveParts: async () =>
        new Map([
          ['C47773', { stock: 0, library_type: 'extended' }],
          ['C5137468', { stock: 0, library_type: 'extended' }],
        ]),
    });
    assert.equal(inst.ref_block_start, 0);
    assert.equal(inst.components[0].ref, 'U2');
    assert.equal(inst.components[1].ref, 'C1');
    assert.equal(inst.components[1].suggested_passive_substitutes[0].lcsc_id, 'C1525');
    assert.equal(inst.components[0].suggested_ic_radar[0].lcsc_id, 'C180820');

    // 显式指定 ref_block_start=100 时仍兼容百位段避让（已有 U101 -> 200 段 U201/C201）
    const instBlock = await mods.instantiateModule(saved.module.module_id, {
      ref_block_start: 100,
      existing_refs: ['U101', 'R101'],
      catalogStore: catalog,
    });
    assert.equal(instBlock.ref_block_start, 200);
    assert.equal(instBlock.components[0].ref, 'U201');
    assert.equal(instBlock.components[1].ref, 'C201');
  } finally {
    mods.close();
    catalog.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LessonSkillStore persists Markdown skills, enforces word-boundary nets, blocker trust guard, waiver bypass, and stale demotion', () => {
  const dir = makeTmpDir('lessons-');
  const store = new LessonSkillStore({ memoryDir: dir, seedDefaults: true });
  try {
    // 默认内置 SRV05-4 + CC1/CC2 经验应落盘为可读 .md
    const seedFile = path.join(dir, 'lessons', 'usbc-cc-rail-to-rail-esd.md');
    assert.equal(fs.existsSync(seedFile), true);

    // 词边界防误杀：VCC 不应命中 CC1/CC2
    const falseHit = store.matchCircuitDesign({
      components: [{ ref: 'D1', part: 'SRV05-4', lcsc: 'C85364' }],
      nets: { VCC: ['D1.1'], GND: ['D1.2'] },
    });
    assert.equal(falseHit.length, 0);

    // 真实命中 CC1
    const trueHit = store.matchCircuitDesign({
      components: [{ ref: 'D1', part: 'SRV05-4', lcsc: 'C85364' }],
      nets: { USB_CC1: ['D1.1'], GND: ['D1.2'] },
    });
    assert.equal(trueHit.length, 1);

    // 安全栓 ①：candidate 即使标 severity=blocker，effective_severity 也强制降级为 caution
    store.recordLesson({
      lesson_id: 'cand-blocker-test',
      title: '候选经验不能直接阻断',
      severity: 'blocker',
      trust_level: 'candidate',
      mpn_patterns: ['FOO123*'],
      scenario: 'test',
      pitfall: 'test pitfall',
      remedy: 'test remedy',
    });
    const candHit = store.matchCircuitDesign({
      components: [{ ref: 'U1', part: 'FOO123A' }],
      nets: { SIG: ['U1.1'] },
    });
    assert.equal(candHit[0].effective_severity, 'caution');

    // 安全栓 ③：verified blocker 可拦截，但显式 waiver 可豁免降级为 caution
    store.recordLesson({
      lesson_id: 'verified-blocker-test',
      title: '已核验硬红线',
      severity: 'blocker',
      trust_level: 'verified',
      mpn_patterns: ['BAR999*'],
      scenario: 'test',
      pitfall: 'hard fault',
      remedy: 'fix it',
    });
    const blocked = store.matchCircuitDesign({
      components: [{ ref: 'U2', part: 'BAR999' }],
      nets: { SIG: ['U2.1'] },
    });
    assert.equal(blocked[0].effective_severity, 'blocker');

    const waived = store.matchCircuitDesign({
      components: [{ ref: 'U2', part: 'BAR999' }],
      nets: { SIG: ['U2.1'] },
      waivers: { 'verified-blocker-test': '纯 5V 专用场景已人工确认' },
    });
    assert.equal(waived[0].effective_severity, 'caution');
    assert.equal(waived[0].waived, true);

    // 安全栓 ④：高注入零采纳（>= 10 次）自动标 stale 退出自动匹配
    for (let i = 0; i < 10; i += 1) {
      store.recordFeedback('cand-blocker-test', 'injected');
    }
    assert.equal(store.getLesson('cand-blocker-test').stale, true);
    assert.equal(
      store.matchCircuitDesign({ components: [{ ref: 'U1', part: 'FOO123A' }], nets: {} }).length,
      0,
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PartsMemoryStore persists datasheet facts and partitioned entity_embeddings', () => {
  const dir = makeTmpDir('mem-ext-');
  const mem = new PartsMemoryStore({ memoryDir: dir });
  try {
    mem.recordDatasheetFact({
      lcsc_id: 'C39833138',
      canonical_key: 'noise',
      param_name: '噪声',
      value_text: '8.5uVrms',
      value_min: 8.5e-6,
      value_max: 8.5e-6,
      canonical_unit: 'Vrms',
      cond_text: '10Hz~100kHz',
      caveat: 'EN 脚需上拉不可悬空',
      page_ref: 'p.5',
      quote: 'Output noise voltage = 8.5 uVrms (10Hz to 100kHz)',
    });
    const facts = mem.listDatasheetFacts('C39833138');
    assert.equal(facts.length, 1);
    assert.equal(facts[0].page_ref, 'p.5');

    // 品类分区向量隔离验证
    mem.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '011501|RT9013',
      partitionKey: '011501',
      spaceId: 'test-space',
      vector: [1, 0, 0],
      quant: 'fp16',
      contentHash: 'h1',
    });
    mem.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '010503|S9013',
      partitionKey: '010503',
      spaceId: 'test-space',
      vector: [1, 0, 0],
      quant: 'fp16',
      contentHash: 'h2',
    });
    const ldoOnly = mem.searchEntityVectors({
      entityType: 'part_series',
      spaceId: 'test-space',
      queryVector: [1, 0, 0],
      partitionKey: '011501',
    });
    assert.deepEqual(ldoOnly.map((x) => x.entity_id), ['011501|RT9013']);
  } finally {
    mem.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LessonSkillStore loads all pinned guideline seed cards (including PCB/HW Wave-4 skills), supports stage/kind filtering, and exempts pinned guidelines from stale', () => {
  const dir = makeTmpDir('lessons-seeds-');
  const seedDir = path.resolve(process.cwd(), 'packages', 'agent-assets', 'lessons');
  const resolvedSeedDir = fs.existsSync(seedDir)
    ? seedDir
    : path.resolve(process.cwd(), '..', 'agent-assets', 'lessons');
  const store = new LessonSkillStore({ memoryDir: dir, seedDir: resolvedSeedDir, seedDefaults: true });
  try {
    const guidelines = store.searchLessons('', { kind: 'guideline', limit: 50 });
    const ids = guidelines.map((g) => g.lesson.lesson_id).sort();
    assert.deepEqual(ids, [
      'guideline-hw-corner-electrical-verification',
      'guideline-hw-inrush-current-and-power-sequencing',
      'guideline-hw-ldo-stability-esr-psrr',
      'guideline-hw-rs485-can-industrial-bus-protection',
      'guideline-pcb-bead-pi-damping-layout',
      'guideline-pcb-dcdc-switching-layout',
      'guideline-pcb-highspeed-diffpair-return-path',
      'guideline-pcb-nfc-wireless-coil-layout',
      'guideline-pcb-passive-array-signal-flow',
      'guideline-pcb-qfn-son-dfm-reflow',
      'guideline-pcb-rf-digital-boundary-return',
      'guideline-pcb-thermal-pad-and-high-current',
      'guideline-rf-24ghz-matching-and-pcb-antenna-layout',
      'guideline-rf-bpf-switch-dnp-isolation',
      'guideline-rf-bpf-toroid-coupling',
      'guideline-sch-optcomp-rule-gated-completion',
      'guideline-st-an2867-crystal-gain-drive-layout',
      'guideline-st-an4488-stm32f4-minimum-hardware',
      'guideline-ti-mixed-signal-grounding-and-power-filtering',
      'guideline-ti-slva680-esd-direct-tvspath',
      'guideline-ti-snla387-ethernet-phy-layout',
      'guideline-ti-szza009-emi-return-loop',
      'hardware-planning-paging-spec',
      'pcb-easyeda-cli-spec',
      'pcb-layout-anti-degradation-spec',
      'sch-audit-boundary-spec',
      'sch-wiring-and-layout-spec',
      'selection-datasheet-and-ref-spec',
      'yaml-contracts',
    ]);
    for (const g of guidelines) {
      assert.equal(g.lesson.kind, 'guideline');
      assert.equal(g.lesson.pinned, true);
      assert.ok(g.lesson.body.length > 100, `guideline ${g.lesson.lesson_id} should preserve full body`);
    }

    // Wave-4C S2: recordFeedback MUST NOT overwrite content updated_at
    const beforeUpdatedAt = store.getLesson('pitfall-i2c-pullup-open-drain').updated_at;
    store.recordFeedback('pitfall-i2c-pullup-open-drain', 'injected');
    assert.equal(store.getLesson('pitfall-i2c-pullup-open-drain').updated_at, beforeUpdatedAt);

    // stage 过滤：pcb 阶段应命中 PCB 局部防降质规范、TI Layout/QFN 指南与 PCB 避坑卡
    const pcbLessons = store.searchLessons('', { stage: 'pcb', limit: 50 });
    assert.ok(pcbLessons.length >= 12);
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'pcb-easyeda-cli-spec'));
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'pcb-layout-anti-degradation-spec'));
    const cliHits = store.searchLessons('easyeda-cli cli_script mil getState', { stage: 'pcb', limit: 10 });
    assert.ok(cliHits.some((h) => h.lesson.lesson_id === 'pcb-easyeda-cli-spec'), 'easyeda-cli search should recall pcb-easyeda-cli-spec');
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'guideline-pcb-dcdc-switching-layout'));
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'guideline-pcb-highspeed-diffpair-return-path'));
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'guideline-pcb-thermal-pad-and-high-current'));
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'pitfall-pcb-clock-exit-blocked'));
    assert.ok(pcbLessons.some((h) => h.lesson.lesson_id === 'pitfall-pcb-dcdc-hotloop-sw-fb-coupling'));

    // 硬锚点触发：高速 USB 差分 / Buck SW+FB / 功率热焊盘 EPAD 应精确命中新增避坑卡
    const usbChecklist = store.matchAuditChecklist(
      { components: [{ ref: 'J1', part: 'USB-C' }], nets: { USB_DP: ['J1.A6', 'U1.12'], USB_DM: ['J1.A7', 'U1.11'] } },
      10,
    );
    assert.ok(usbChecklist.some((h) => h.lesson_id === 'pitfall-pcb-diffpair-split-plane-and-skew-end'));
    const buckChecklist = store.matchAuditChecklist(
      { components: [{ ref: 'U2', part: 'TPS54331DR' }], nets: { SW: ['U2.8', 'L1.1'], FB: ['U2.5', 'R1.2'] } },
      10,
    );
    assert.ok(buckChecklist.some((h) => h.lesson_id === 'pitfall-pcb-dcdc-hotloop-sw-fb-coupling'));

    // stage 过滤：audit 阶段应命中审图规范，不含 orchestrator 专属规划规范
    const auditHits = store.searchLessons('渲染 预算 动刀 边界 DRC', { stage: 'audit', limit: 5 });
    assert.ok(auditHits.length >= 1);
    assert.equal(auditHits[0].lesson.lesson_id, 'sch-audit-boundary-spec');
    assert.ok(!auditHits.some((h) => h.lesson.lesson_id === 'hardware-planning-paging-spec'));

    // guideline / pinned 卡即使连续 15 次注入零采纳也绝不标 stale
    for (let i = 0; i < 15; i += 1) {
      const fb = store.recordFeedback('yaml-contracts', 'injected');
      assert.equal(fb.stale, false);
    }
    assert.equal(store.getLesson('yaml-contracts').stale, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PartsMemoryService.hybridRankEntities lazily embeds entity_embeddings, recalls pure vector hits, and gates local-onnx logits at 0.55', async () => {
  const dir = makeTmpDir('hybrid-entity-');
  let embedCalls = 0;
  const stubEmbedding = {
    provider: 'local-onnx',
    lastError: null,
    detectedDim: 3,
    async embed(texts) {
      embedCalls += 1;
      return texts.map((t) => {
        if (t.includes('审图') || t.includes('渲染') || t.includes('边界')) return [1, 0, 0];
        if (t.includes('电源') || t.includes('LDO') || t.includes('稳压')) return [0, 1, 0];
        return [0, 0, 1];
      });
    },
    dispose() {},
  };
  const stubReranker = {
    provider: 'local-onnx',
    lastError: null,
    async rerank(query, docs) {
      // local-onnx 输出原始 logit：正相关 +2.0 (sigmoid=0.88)，不相关 -2.5 (sigmoid=0.076)
      return docs.map((d, index) => ({
        index,
        score: (query.includes('渲染') && d.includes('审图')) || (query.includes('稳压') && d.includes('LDO')) ? 2.0 : -2.5,
      }));
    },
    dispose() {},
  };

  const svc = createPartsMemoryService({
    memoryDir: dir,
    embeddingDriver: stubEmbedding,
    rerankerDriver: stubReranker,
    configLoader: () => ({
      enabled: true,
      rerankSearchParts: true,
      maxVectorSpaces: 3,
      embedding: { provider: 'local-onnx', modelId: 'stub-embed', quantization: 'fp16', dim: 3 },
      reranker: { provider: 'local-onnx', modelId: 'stub-rerank', topK: 8 },
      summarizer: { provider: 'disabled', modelId: '' },
    }),
  });

  try {
    const corpus = [
      {
        id: 'audit-spec',
        contentHash: 'h-audit-1',
        docText: '原理图审图体检与动刀边界规范',
        item: { id: 'audit-spec', title: '审图规范' },
      },
      {
        id: 'ldo-spec',
        contentHash: 'h-ldo-1',
        docText: '低噪声 LDO 稳压电源选型',
        item: { id: 'ldo-spec', title: 'LDO 选型' },
      },
    ];

    // 1. FTS 为空时纯靠向量余弦召回 + local-onnx logit sigmoid 校准通过 0.55 阈值闸
    const r1 = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: '渲染 复核',
      corpus,
      ftsHits: [],
      limit: 3,
      rerankThreshold: 0.55,
    });
    assert.equal(r1.reranked, true);
    assert.equal(r1.embedded_count, 2);
    assert.deepEqual(r1.results.map((x) => x.id), ['audit-spec']);
    assert.ok(r1.results[0].score > 0.8);
    assert.ok(r1.results[0].sources.includes('vector'));
    assert.ok(r1.results[0].sources.includes('rerank'));

    // 2. 二次查询同一 contentHash 命中缓存，不再重复写入文档向量 (embedded_count === 0)
    const callsBefore = embedCalls;
    const r2 = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: '完全无关的噪音词 xyz123',
      corpus,
      ftsHits: [{ id: 'audit-spec', score: 0.6 }],
      limit: 3,
      rerankThreshold: 0.55,
    });
    assert.equal(r2.embedded_count, 0);
    assert.equal(embedCalls, callsBefore + 1); // 仅 embed 了 query 1 次
    assert.equal(r2.results.length, 0); // logit=-2.5 → sigmoid=0.076 < 0.55 → 注入 0 条！

    // 3. recallPartitionedSeriesIds 严格按 catalog_code 隔离（011501 LDO 绝不混入 010503 BJT）
    const seriesIds = await svc.recallPartitionedSeriesIds({
      catalogCode: '011501',
      query: '低噪声 LDO 稳压电源',
      excludeSeriesId: '011501|RT9013',
      seriesPool: [
        {
          series_id: '011501|RT9013',
          catalog_code: '011501',
          catalog_name: 'LDO',
          display_name: 'RT9013',
          official_series: 'RT9013',
          overview_text: '低噪声 LDO 稳压',
          feature_bullets: [],
          function_tags: [],
          content_hash: 's1',
        },
        {
          series_id: '011501|LP5907',
          catalog_code: '011501',
          catalog_name: 'LDO',
          display_name: 'LP5907',
          official_series: 'LP5907',
          overview_text: '超低噪声 LDO 稳压电源',
          feature_bullets: [],
          function_tags: [],
          content_hash: 's2',
        },
        {
          series_id: '010503|S9013',
          catalog_code: '010503',
          catalog_name: '三极管',
          display_name: 'S9013',
          official_series: 'S9013',
          overview_text: '低噪声 LDO 稳压电源 混淆测试',
          feature_bullets: [],
          function_tags: [],
          content_hash: 's3',
        },
      ],
      limit: 5,
    });
    assert.deepEqual(seriesIds, ['011501|LP5907']);

    // 4. recallVerifiedPartsForDispatch 仅召回 verified/pinned 并经过 0.55 Reranker 闸门
    svc.getStore().upsertPart({
      lcsc_id: 'C82942',
      mpn: 'ME6211C33M5G-N',
      brand: 'MICRONE',
      pkg: 'SOT-23-5',
      library_type: 'basic',
      trust_level: 'pinned',
      summary: '3.3V 低功耗 LDO 稳压',
      notes: '实测静态电流 40uA',
    });
    svc.getStore().upsertPart({
      lcsc_id: 'C99999',
      mpn: 'CAND-LDO-33',
      brand: 'TEST',
      pkg: 'SOT-23-5',
      library_type: 'extended',
      trust_level: 'candidate',
      summary: '3.3V 低功耗 LDO 稳压',
    });
    const pHit = await svc.recallVerifiedPartsForDispatch('3.3V LDO 稳压', { rerankThreshold: 0.55 });
    assert.deepEqual(pHit.results.map((x) => x.lcsc_id), ['C82942']);
    const pMiss = await svc.recallVerifiedPartsForDispatch('无关菜单', { rerankThreshold: 0.55 });
    assert.equal(pMiss.results.length, 0);
  } finally {
    svc.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit verdict=pass auto-harvests verified circuit.yaml modules into SubcircuitStore with topology_hash dedup', async () => {
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const fakePiHome = makeTmpDir('pi-home-harvest-');
  const projDir = makeTmpDir('proj-harvest-');
  process.env.PI_CODING_AGENT_DIR = fakePiHome;
  resetPartsMemoryService();
  try {
    const modDir = path.join(projDir, '.eda-agent', 'modules', 'T1-power');
    fs.mkdirSync(modDir, { recursive: true });
    fs.writeFileSync(
      path.join(modDir, 'circuit.yaml'),
      [
        'task_id: T1-power',
        'module: "5V转3.3V 低压差 LDO 稳压模块"',
        'plan_changes:',
        '  - "选用低静态电流 ME6211"',
        'ports:',
        '  - name: VBUS_5V',
        '    dir: power',
        '  - name: VDD_3V3',
        '    dir: power',
        '  - name: GND',
        '    dir: power',
        'components:',
        '  - ref: U101',
        '    part: "ME6211C33M5G-N"',
        '    lcsc: "C82942"',
        '    pkg: "SOT-23-5"',
        '  - ref: C101',
        '    value: "1uF 16V"',
        '    lcsc: "C52923"',
        '    pkg: "0402"',
        'nets:',
        '  VBUS_5V: ["U101.1", "C101.1"]',
        '  GND: ["U101.2", "C101.2"]',
        '  VDD_3V3: ["U101.5"]',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(modDir, 'design.md'),
      '# 电源模块\n\n采用 ME6211C33M5G-N 实现 5V 到 3.3V/500mA 稳压供电。\n',
      'utf8',
    );

    const auditRes = await submitModuleArtifact(projDir, {
      role: 'audit',
      audit_scope: 'project',
      verdict: 'pass',
      report_md: '# 审计通过\n0 DRC, 0 蓝图硬伤。\n',
      summary: '全工程通过',
      finalize: true,
    });
    assert.equal(auditRes.ok, true);
    assert.ok(Array.isArray(auditRes.modules_harvested));
    assert.equal(auditRes.modules_harvested.length, 1);
    assert.equal(auditRes.modules_harvested[0].created, true);

    // 同一拓扑再次 pass 时应按 topology_hash 去重而非重复入库
    const auditRes2 = await submitModuleArtifact(projDir, {
      role: 'audit',
      audit_scope: 'project',
      verdict: 'pass',
      report_md: '# 二次复核通过\n',
      summary: '复核通过',
      finalize: true,
    });
    assert.equal(auditRes2.modules_harvested[0].created, false);
    assert.equal(auditRes2.modules_harvested[0].deduped, true);

    const sub = new SubcircuitStore({ memoryDir: path.join(fakePiHome, 'memory') });
    try {
      const saved = sub.getModule(auditRes.modules_harvested[0].module_id);
      assert.ok(saved);
      // P0-02 Voyager gate: unreceipted audit harvest without electrical/live-parts evidence stays candidate
      assert.equal(saved.trust_level, 'candidate');
      assert.equal(auditRes.modules_harvested[0].receipt_verified, false);
      assert.equal(auditRes.modules_harvested[0].trust_level, 'candidate');
      assert.equal(saved.domain, 'power');
      assert.equal(saved.blueprint.components[0].ref, 'U$1');
      assert.equal(saved.blueprint.components[1].ref, 'C$1');
    } finally {
      sub.close();
    }
  } finally {
    closeWorkflowResources({ force: true });
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    fs.rmSync(fakePiHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(projDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Seed vector DB auto-imports via ATTACH without lcsc-catalog.db and recalls catalog-isolated series C-codes across int8/fp16', async () => {
  const seedDir = makeTmpDir('vec-seed-src-');
  const userDir = makeTmpDir('vec-user-dst-');
  const seedStore = new PartsMemoryStore({ memoryDir: seedDir, seedVectors: false });
  try {
    // 构造一个 int8 种子向量库（模拟 packages/agent-assets/memory/parts-vectors-seed.db）
    const int8Space = 'local-onnx:stub-embed:3:int8';
    seedStore.touchSpace(int8Space, { provider: 'local-onnx', modelId: 'stub-embed', dim: 3, quant: 'int8' });
    seedStore.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '011501|RT9078',
      partitionKey: '011501',
      spaceId: int8Space,
      vector: [1, 0, 0],
      quant: 'int8',
      contentHash: 'v1',
    });
    seedStore.upsertSeriesVectorRef({
      series_id: '011501|RT9078',
      catalog_code: '011501',
      catalog_name: '线性稳压器(LDO)',
      display_name: 'RT9078',
      rep_lcsc_id: 'C110427',
    });
    seedStore.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '010503|S9013',
      partitionKey: '010503',
      spaceId: int8Space,
      vector: [1, 0, 0],
      quant: 'int8',
      contentHash: 'v2',
    });
    seedStore.upsertSeriesVectorRef({
      series_id: '010503|S9013',
      catalog_code: '010503',
      catalog_name: '三极管(BJT)',
      display_name: 'S9013',
      rep_lcsc_id: 'C2147',
    });
    seedStore.close();

    // 用户侧完全没有 lcsc-catalog.db，且默认配的是 fp16（与 int8 种子跨量化），放入 seed 文件后应自动导入并精准按品类召回 C 编号
    const userSeedPath = path.join(userDir, 'parts-vectors-seed.db');
    fs.copyFileSync(path.join(seedDir, 'parts-vectors.db'), userSeedPath);

    const userSvc = createPartsMemoryService({
      memoryDir: userDir,
      seedVectorPath: userSeedPath,
      embeddingDriver: {
        provider: 'local-onnx',
        lastError: null,
        detectedDim: 3,
        async embed(texts) {
          return texts.map(() => [1, 0, 0]);
        },
        dispose() {},
      },
      readConfig: () => ({
        search: { provider: 'auto' },
        vision: { enabled: false, provider: 'mistral', modelId: '' },
        ocr: { enabled: false, provider: 'mistral', modelId: '', autoFallbackScanned: false },
        memory: {
          enabled: true,
          autoIngestOnSelectionFinalize: true,
          defaultTrustOnIngest: 'candidate',
          rerankSearchParts: false,
          maxVectorSpaces: 2,
          embedding: { provider: 'local-onnx', modelId: 'stub-embed', dimensions: 3, quantization: 'fp16' },
          reranker: { provider: 'disabled', modelId: '', topK: 8 },
          summarizer: { enabled: false, provider: 'deepseek', modelId: '' },
        },
      }),
    });
    try {
      // 按中文 catalogName 自动解析出 011501 并严格隔离，绝不混出 010503 S9013
      const hits = await userSvc.searchVectorSeriesRefs({
        query: 'RT9013 低噪 LDO',
        catalogName: '线性稳压器(LDO)',
        limit: 5,
      });
      assert.deepEqual(hits.map((h) => `${h.display_name}:${h.rep_lcsc_id}`), ['RT9078:C110427']);
    } finally {
      userSvc.close();
    }
  } finally {
    fs.rmSync(seedDir, { recursive: true, force: true });
    fs.rmSync(userDir, { recursive: true, force: true });
  }
});

test('Passive series family extraction, Lite zero-embedding vec-to-vec radar, and GPU/space config sanitization work end-to-end', async () => {
  // 1. 无源工程系列提取（剥离具体阻值/容值/感值后缀，但保留 isPassive=true 维护数值雷达）
  const r1 = extractSeriesMetadata('010106', '0402WGF4991TCE');
  const r2 = extractSeriesMetadata('010106', '0402WGF1002TCE');
  assert.equal(r1.isPassive, true);
  assert.equal(r1.seriesId, '010106|0402WGF');
  assert.equal(r2.seriesId, r1.seriesId);
  assert.equal(extractSeriesMetadata('010106', 'RT0603BRD0710KL').seriesId, '010106|RT0603');
  assert.equal(extractSeriesMetadata('010201', 'CL05B104KB54PNC').seriesId, '010201|CL05B');
  assert.equal(extractSeriesMetadata('010201', 'GRM155R71H104KE14D').seriesId, '010201|GRM155');
  assert.equal(extractSeriesMetadata('010302', 'LQW15AN15NG00D').seriesId, '010302|LQW15AN');
  assert.equal(extractSeriesMetadata('010302', '1210POC-223MRC').seriesId, '010302|1210POC');

  // 2. GPU device & activeSpaceId 配置清洗
  const sanitized = sanitizePartsMemoryConfig({
    enabled: true,
    activeSpaceId: 'openai-compatible:Qwen/Qwen3-Embedding-4B:1024:fp16',
    embedding: { provider: 'local-onnx', device: 'dml', quantization: 'int8', dimensions: 256 },
    reranker: { provider: 'local-onnx', device: 'auto', topK: 16 },
  });
  assert.equal(sanitized.activeSpaceId, 'openai-compatible:Qwen/Qwen3-Embedding-4B:1024:fp16');
  assert.equal(sanitized.embedding.device, 'dml');
  assert.equal(sanitized.reranker.device, 'auto');

  // 3. Tier 1 Lite（embedding=disabled 无任何嵌入模型！）依然能对已知锚点执行 0ms vec-to-vec 免推理雷达，且支持多空间切换
  const dir = makeTmpDir('lite-vec2vec-');
  const store = new PartsMemoryStore({ memoryDir: dir, seedVectors: false });
  const spaceA = 'local-onnx:seed:3:int8';
  const spaceB = 'openai-compatible:custom-qwen:3:fp16';
  try {
    store.touchSpace(spaceA, { provider: 'local-onnx', modelId: 'seed', dim: 3, quant: 'int8' });
    store.touchSpace(spaceB, { provider: 'openai-compatible', modelId: 'custom-qwen', dim: 3, quant: 'fp16' });
    for (const [sid, cat, name, c, vecA, vecB] of [
      ['011501|RT9013', '011501', 'RT9013', 'C47773', [1, 0, 0], [1, 0, 0]],
      ['011501|RT9078', '011501', 'RT9078', 'C110427', [0.95, 0.3, 0], [0.2, 0.98, 0]],
      ['011501|LT3045', '011501', 'LT3045', 'C666577', [0.2, 0.98, 0], [0.97, 0.24, 0]],
      ['010503|S9013', '010503', 'S9013', 'C2147', [1, 0, 0], [1, 0, 0]],
    ]) {
      store.upsertSeriesVectorRef({ series_id: sid, catalog_code: cat, catalog_name: cat, display_name: name, rep_lcsc_id: c });
      store.upsertEntityEmbedding({ entityType: 'part_series', entityId: sid, partitionKey: cat, spaceId: spaceA, vector: vecA, quant: 'int8', contentHash: 'h1' });
      store.upsertEntityEmbedding({ entityType: 'part_series', entityId: sid, partitionKey: cat, spaceId: spaceB, vector: vecB, quant: 'fp16', contentHash: 'h1' });
    }
    store.close();

    let chosenSpace = spaceA;
    const liteSvc = createPartsMemoryService({
      memoryDir: dir,
      seedVectors: false,
      readConfig: () => ({
        search: { provider: 'auto' },
        vision: { enabled: false, provider: 'mistral', modelId: '' },
        ocr: { enabled: false, provider: 'mistral', modelId: '', autoFallbackScanned: false },
        memory: {
          enabled: true,
          autoIngestOnSelectionFinalize: false,
          defaultTrustOnIngest: 'candidate',
          rerankSearchParts: false,
          maxVectorSpaces: 3,
          activeSpaceId: chosenSpace,
          embedding: { provider: 'disabled', modelId: '', dimensions: 3, quantization: 'int8', device: 'cpu' },
          reranker: { provider: 'disabled', modelId: '', topK: 8, device: 'cpu' },
          summarizer: { enabled: false, provider: 'deepseek', modelId: '' },
        },
      }),
    });
    try {
      // Space A: RT9013 最接近 RT9078，且 010503 S9013 绝不串品类
      const hitsA = await liteSvc.searchVectorSeriesRefs({
        query: 'RT9013',
        anchorMpn: 'RT9013-33GB',
        catalogCode: '011501',
        limit: 4,
      });
      assert.equal(hitsA[0]?.display_name, 'RT9078');
      assert.equal(hitsA[0]?.mode, 'vec_to_vec');
      assert.equal(hitsA.some((h) => h.catalog_code === '010503'), false);

      // 切换 activeSpaceId -> Space B：立刻切到用户自建空间推理，首位变为 LT3045！
      chosenSpace = spaceB;
      const hitsB = await liteSvc.searchVectorSeriesRefs({
        query: 'RT9013',
        anchorMpn: 'RT9013-33GB',
        catalogCode: '011501',
        limit: 4,
      });
      assert.equal(hitsB[0]?.display_name, 'LT3045');
      assert.equal(hitsB[0]?.mode, 'vec_to_vec');
    } finally {
      liteSvc.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Unified 1-Vector DB holds strictly 3 tables and stores all 4 entity types (part/part_series/module/lesson) in entity_embeddings', () => {
  const dir = makeTmpDir('unified-vec-4types-');
  const store = new PartsMemoryStore({ memoryDir: dir, seedVectors: false });
  const spaceId = 'openai-compatible:unified-test:3:int8';
  try {
    store.touchSpace(spaceId, { provider: 'openai-compatible', modelId: 'unified-test', dim: 3, quant: 'int8' });
    const created = store.upsertPart({
      lcsc_id: 'C47773',
      mpn: 'RT9013-33GB',
      pkg: 'SOT-23-5',
      notes: '3.3V 低噪 LDO',
      trust_level: 'verified',
    });
    store.saveEmbedding('C47773', spaceId, [1, 0, 0], 'int8', created.part.content_hash);
    store.upsertEntityEmbedding({
      entityType: 'part_series',
      entityId: '011501|RT9013',
      partitionKey: '011501',
      spaceId,
      vector: [1, 0, 0],
      quant: 'int8',
      contentHash: 'sh-1',
    });
    store.upsertEntityEmbedding({
      entityType: 'module',
      entityId: 'mod-ldo-3v3',
      partitionKey: 'power',
      spaceId,
      vector: [0, 1, 0],
      quant: 'int8',
      contentHash: 'mh-1',
    });
    store.upsertEntityEmbedding({
      entityType: 'lesson',
      entityId: 'lesson-ldo-en',
      partitionKey: 'pitfall',
      spaceId,
      vector: [0, 0, 1],
      quant: 'int8',
      contentHash: 'lh-1',
    });

    const spaces = store.listSpaces();
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].space_id, spaceId);
    assert.equal(spaces[0].part_vectors, 1);
    assert.equal(spaces[0].series_vectors, 1);
    assert.equal(spaces[0].module_vectors, 1);
    assert.equal(spaces[0].lesson_vectors, 1);
    assert.equal(spaces[0].entity_vectors, 4);
  } finally {
    store.close();
  }

  const vecDb = new DatabaseSync(path.join(dir, 'parts-vectors.db'), { readOnly: true });
  try {
    const tables = vecDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => String(r.name));
    assert.deepEqual(tables, ['embedding_spaces', 'entity_embeddings', 'series_vector_refs']);
    const types = vecDb
      .prepare('SELECT DISTINCT entity_type FROM entity_embeddings ORDER BY entity_type')
      .all()
      .map((r) => String(r.entity_type));
    assert.deepEqual(types, ['lesson', 'module', 'part', 'part_series']);
  } finally {
    vecDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Seed subcircuit modules & 10 classic pitfall cards load idempotently, support CRUD/board_proven/patch/delete, and sync series refs', () => {
  const dir = makeTmpDir('knowledge-polish-');
  const assetsRoot = fs.existsSync(path.resolve(process.cwd(), 'packages', 'agent-assets'))
    ? path.resolve(process.cwd(), 'packages', 'agent-assets')
    : path.resolve(process.cwd(), '..', 'agent-assets');
  const seedModPath = path.join(assetsRoot, 'subcircuits', 'seed-modules.json');
  const seedLessonDir = path.join(assetsRoot, 'lessons');

  const mods = new SubcircuitStore({ memoryDir: dir, seedDefaults: true, seedFilePath: seedModPath });
  const lessons = new LessonSkillStore({ memoryDir: dir, seedDefaults: true, seedDir: seedLessonDir });
  const mem = new PartsMemoryStore({ memoryDir: dir, seedVectors: false });
  const svc = createPartsMemoryService({
    store: mem,
    readConfig: () => ({
      search: { provider: 'auto' },
      vision: { enabled: false, provider: 'mistral', modelId: '' },
      ocr: { enabled: false, provider: 'mistral', modelId: '', autoFallbackScanned: true },
      memory: sanitizePartsMemoryConfig({ embedding: { provider: 'disabled' }, reranker: { provider: 'disabled' } }),
    }),
  });
  try {
    // 1. Seed subcircuit modules loaded & idempotent (696 Apache-2.0 v4mod golden modules)
    const allMods = mods.listModules({ limit: 200 });
    assert.equal(allMods.length, 200, `expected 200-capped page from 696 seed modules, got ${allMods.length}`);
    const reseed = mods.seedDefaultModules(seedModPath);
    assert.equal(reseed.seeded, 0);
    assert.ok(reseed.skipped >= 400, `expected >= 400 skipped on idempotent reseed, got ${reseed.skipped}`);
    const targetModId = allMods[0].module_id;
    const deleteModId = allMods[1].module_id;

    // Unreceipted PATCH cannot elevate to board_proven (P0-02 guard); must stay candidate until receipt is committed
    const patched = mods.patchModule(targetModId, {
      trust_level: 'board_proven',
      key_tradeoffs: '已打板实测温升正常',
    });
    assert.ok(patched);
    assert.equal(patched.trust_level, 'candidate');
    assert.equal(patched.key_tradeoffs, '已打板实测温升正常');

    // Valid VerificationReceipt bound to patched.content_hash promotes to board_proven
    const commitRes = mods.commitVerifiedModule({
      moduleId: targetModId,
      sourceContentHash: patched.content_hash,
      boardEvidenceContentHash: patched.content_hash,
      targetTrust: 'board_proven',
      verdict: 'pass',
      attempts: 1,
      verifierVersion: 'v4',
      createdAt: Date.now(),
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
        boardEvidence: '已打板实测温升正常 (rev1.0)',
        boardEvidenceContentHash: patched.content_hash,
      },
    });
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.promoted, true);
    assert.equal(commitRes.trust_level, 'board_proven');
    const promoted = mods.getModule(targetModId);
    assert.ok(promoted);
    assert.equal(promoted.trust_level, 'board_proven');
    assert.equal(promoted.key_tradeoffs, '已打板实测温升正常');
    assert.equal(mods.deleteModule(deleteModId), true);
    assert.equal(mods.getModule(deleteModId), null);

    // 2. 10 classic pitfall cards + 1 builtin pitfall + 5 guideline cards
    const allPitfalls = lessons.listLessons(false).filter((l) => l.kind === 'pitfall');
    assert.ok(allPitfalls.length >= 11, `expected >= 11 pitfall cards, got ${allPitfalls.length}`);
    assert.ok(lessons.getLesson('pitfall-usbc-cc-pulldown-5k1'));
    assert.ok(lessons.getLesson('pitfall-ldo-ams1117-dropout-esr'));
    assert.ok(lessons.getLesson('pitfall-pmos-reverse-polarity-vgs'));

    // Patch & delete lesson (syncs disk .md)
    const patchedLesson = lessons.patchLesson('pitfall-i2c-pullup-open-drain', {
      pinned: true,
      trust_level: 'board_proven',
      severity: 'blocker',
    });
    assert.ok(patchedLesson);
    assert.equal(patchedLesson.pinned, true);
    assert.equal(patchedLesson.trust_level, 'board_proven');
    assert.equal(patchedLesson.severity, 'blocker');
    assert.ok(fs.readFileSync(patchedLesson.file_path, 'utf8').includes('pinned: true'));
    const lessonFilePath = patchedLesson.file_path;
    assert.equal(lessons.deleteLesson('pitfall-i2c-pullup-open-drain'), true);
    assert.equal(fs.existsSync(lessonFilePath), false);

    // 3. embedEntityInBackground refreshes series_vector_refs even in Lite (disabled embedding) mode
    svc.embedEntityInBackground({
      entityType: 'part_series',
      entityId: '011501|NEWLDO',
      partitionKey: '011501',
      contentHash: 'h-new',
      docText: 'NEWLDO 3.3V low noise LDO',
      seriesRef: {
        catalogCode: '011501',
        catalogName: '线性稳压器(LDO)',
        displayName: 'NEWLDO',
        repLcscId: 'C123456',
      },
    });
    const refMap = mem.getSeriesVectorRefsByIds(['011501|NEWLDO']);
    assert.equal(refMap.get('011501|NEWLDO')?.rep_lcsc_id, 'C123456');
  } finally {
    mods.close();
    lessons.close();
    mem.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
