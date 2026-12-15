import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractSeriesMetadata,
  parseOfficialAttr,
  parseQuantity,
  resolveCanonicalKey,
} from '../dist/tools/lcscParamParser.js';
import { LcscCatalogStore } from '../dist/tools/lcscCatalogStore.js';
import { PartsMemoryStore } from '../dist/tools/partsMemoryStore.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePart(overrides) {
  return {
    lcscId: 'C100001',
    itemId: 100001,
    catalogCode: '011501',
    catalogName: '线性稳压器(LDO)',
    catalogNameEn: 'LDO',
    productModel: 'RT9013-33GB',
    productName: 'RT9013-33GB',
    package: 'SOT-23-5',
    description: 'CMOS 低压差线性稳压器，500mA 输出',
    featureBullets: ['低静态电流', '高纹波抑制比'],
    stock: 10000,
    brand: 'Richtek',
    attrs: [],
    datasheetUrl: 'https://atta.szlcsc.com/test.pdf',
    fetchedAt: Date.now(),
    ...overrides,
  };
}

test('SI unit normalization prevents 1.3V from matching <= 200mV and separates %Vout vs Vrms', () => {
  const dpVolt = parseOfficialAttr({ code: 'param_13309_nt', name: '压差', value: '1.3V@(1A)' })[0];
  const dpMv = parseOfficialAttr({ code: 'param_13309_nt', name: '压差', value: '180mV@(200mA)' })[0];
  assert.equal(dpVolt.canonicalUnit, 'V');
  assert.equal(dpMv.canonicalUnit, 'V');
  assert.ok(dpVolt.valueMin > 1.29 && dpVolt.valueMin < 1.31);
  assert.ok(dpMv.valueMin > 0.179 && dpMv.valueMin < 0.181);
  assert.equal(dpVolt.condNum, 1);
  assert.equal(dpMv.condNum, 0.2);

  // 多工况点拆分
  const multiDp = parseOfficialAttr({
    code: 'param_13309_nt',
    name: '压差',
    value: '160mV@(100mA)；320mV@(200mA)',
  });
  assert.equal(multiDp.length, 2);
  assert.equal(multiDp[0].condText, '100mA');
  assert.equal(multiDp[1].condText, '200mA');

  // 噪声量纲隔离（uVrms vs %Vout）
  const nRms = parseOfficialAttr({ code: 'param_13313', name: '噪声', value: '8.5uVrms' })[0];
  const nPct = parseOfficialAttr({ code: 'param_13313', name: '噪声', value: '0.003%Vout' })[0];
  assert.equal(nRms.canonicalUnit, 'Vrms');
  assert.equal(nPct.canonicalUnit, '%Vout');

  // 区间值 & 拓扑比值 8/2
  const rng = parseQuantity('2.3V~3.6V', 'vin');
  assert.deepEqual({ min: rng.min, max: rng.max, unit: rng.canonicalUnit }, { min: 2.3, max: 3.6, unit: 'V' });
  const ratio = parseOfficialAttr({ code: 'param_15050_s', name: '输入数/输出数', value: '8/2' })[0];
  assert.equal(ratio.canonicalUnit, 'in/out');
  assert.equal(ratio.valueMin, 8);
  assert.equal(ratio.valueMax, 2);
});

test('extractSeriesMetadata isolates RT9013 LDO vs 9013 BJT and keeps ME6211 / XC6206 / LD1117 intact', () => {
  const ldoRt9013 = extractSeriesMetadata('011501', 'RT9013-33GB');
  const ldoRt9078 = extractSeriesMetadata('011501', 'RT9078-33GJ5');
  const bjt9013 = extractSeriesMetadata('010503', 'S9013');
  assert.equal(ldoRt9013.brandPrefix, 'RT90');
  assert.equal(ldoRt9078.brandPrefix, 'RT90');
  assert.notEqual(ldoRt9013.seriesId, bjt9013.seriesId);
  assert.ok(ldoRt9013.seriesId.startsWith('011501|'));
  assert.ok(bjt9013.seriesId.startsWith('010503|'));

  // 回归修复旧正则炸碎 LDO 的坑
  assert.equal(extractSeriesMetadata('011501', 'ME6211C28M5G-N').subSeries, 'ME6211');
  assert.equal(extractSeriesMetadata('011501', 'ME6211C33M5G-N').subSeries, 'ME6211');
  assert.equal(extractSeriesMetadata('011501', 'XC6206P332MR-G').subSeries, 'XC6206');
  assert.equal(extractSeriesMetadata('011501', 'XC6206P182MR').subSeries, 'XC6206');
  assert.equal(extractSeriesMetadata('011501', 'LD1117S33TR').subSeries, '1117');
  assert.equal(extractSeriesMetadata('011501', 'AMS1117-3.3').subSeries, '1117');

  // Nexperia 卷带尾缀 ,215 剥离后 BAV99 与 BAV70 绝不误并
  assert.equal(extractSeriesMetadata('010409', 'BAV99,215').subSeries, 'BAV99');
  assert.equal(extractSeriesMetadata('010409', 'BAV70,215').subSeries, 'BAV70');

  // 被动件不进系列向量库
  assert.equal(extractSeriesMetadata('010201', 'CL05B104KO5NNNC').isPassive, true);
  assert.equal(extractSeriesMetadata('010106', 'RC0402FR-07100KL').isPassive, true);
});

test('LcscCatalogStore SQL filtering passes 5 benchmark queries & radar activates RT9078/RT9058/74CBTLV3253/basic MLCC without cross-catalog leak', () => {
  const dir = makeTmpDir('lcsc-cat-');
  const store = new LcscCatalogStore({ memoryDir: dir });
  try {
    // 1. LDOs (011501) + BJT 9013 (010503) 强隔离干扰项
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C47773',
        productModel: 'RT9013-33GB',
        package: 'SOT-23-5',
        stock: 50000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '5.5V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
          { code: 'param_13309_nt', name: '压差', value: '250mV@(500mA)' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '25uA' },
          { code: 'param_13312_nt', name: '电源纹波抑制比(PSRR)', value: '70dB@(1kHz)' },
        ],
      }),
      { library_type: 'extended' },
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C180820',
        productModel: 'RT9078-33GJ5',
        package: 'SOT-23-5',
        stock: 20000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '5.5V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '300mA' },
          { code: 'param_13309_nt', name: '压差', value: '190mV@(300mA)' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '2uA' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C531390',
        productModel: 'RT9058-33GX',
        package: 'SOT-89-3',
        stock: 12000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '36V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '100mA' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '2uA' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C82942',
        productModel: 'ME6211C33M5G-N',
        brand: 'Microne',
        package: 'SOT-23-5',
        stock: 300000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '6V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
          { code: 'param_13309_nt', name: '压差', value: '160mV@(100mA)' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '40uA' },
          { code: 'param_13312_nt', name: '电源纹波抑制比(PSRR)', value: '60dB@(1kHz)' },
        ],
      }),
      { library_type: 'basic' },
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C39833138',
        productModel: 'GM12071ARDZ-3.3-R7',
        brand: 'GONGMOSEMI',
        package: 'SOP-8',
        stock: 5000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '20V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
          { code: 'param_13309_nt', name: '压差', value: '190mV@(500mA)' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '22uA' },
          { code: 'param_13312_nt', name: '电源纹波抑制比(PSRR)', value: '92dB@(10kHz)' },
          { code: 'param_13313', name: '噪声', value: '8.5uVrms' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C6067465',
        productModel: 'AMS1117-3.3',
        brand: 'AMS',
        package: 'SOT-223',
        stock: 900000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '15V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '1A' },
          { code: 'param_13309_nt', name: '压差', value: '1.3V@(1A)' },
          { code: 'param_13310_n', name: '静态电流(Iq)', value: '3mA' },
          { code: 'param_13313', name: '噪声', value: '0.003%Vout' },
        ],
      }),
    );
    // 干扰项：010503 BJT 9013，绝不能串进 RT9013 雷达
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C2146',
        catalogCode: '010503',
        catalogName: '三极管(BJT)',
        productModel: 'S9013',
        package: 'SOT-23',
        stock: 800000,
        attrs: [{ code: 'param_bjt_vceo', name: '额定电压', value: '25V' }],
      }),
    );

    // 2. 信号开关 013209：74CBTLV3257D vs 74CBTLV3253PW,118
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C546449',
        catalogCode: '013209',
        catalogName: '信号开关/编解码器/多路复用器',
        productModel: '74CBTLV3257BQ,115',
        package: 'DHVQFN-16',
        stock: 40000,
        attrs: [
          { code: 'param_14180_s', name: '工作电压', value: '2.3V~3.6V' },
          { code: 'param_15050_s', name: '输入数/输出数', value: '4/8' },
          { code: 'param_34561', name: '系列', value: '74CBTLV' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C2653268',
        catalogCode: '013209',
        catalogName: '信号开关/编解码器/多路复用器',
        productModel: '74CBTLV3253PW,118',
        package: 'TSSOP-16',
        stock: 25000,
        attrs: [
          { code: 'param_14180_s', name: '工作电压', value: '2.3V~3.6V' },
          { code: 'param_15050_s', name: '输入数/输出数', value: '8/2' },
          { code: 'param_34561', name: '系列', value: '74CBTLV' },
        ],
      }),
    );

    // 3. MLCC 010201（16V vs 50V 基础库 vs 6.3V 不可向下推）
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C5137468',
        catalogCode: '010201',
        catalogName: '贴片电容(MLCC)',
        productModel: 'FCC0402B104K160AT',
        package: '0402',
        stock: 50000,
        attrs: [
          { code: 'param_10951_n', name: '容值', value: '100nF' },
          { code: 'param_10953_n', name: '额定电压', value: '16V' },
          { code: 'param_10954', name: '温度系数', value: 'X7R' },
        ],
      }),
      { library_type: 'extended' },
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C1525',
        catalogCode: '010201',
        catalogName: '贴片电容(MLCC)',
        productModel: 'CL05B104KO5NNNC',
        package: '0402',
        stock: 9999999,
        attrs: [
          { code: 'param_10951_n', name: '容值', value: '100nF' },
          { code: 'param_10953_n', name: '额定电压', value: '50V' },
          { code: 'param_10954', name: '温度系数', value: 'X7R' },
        ],
      }),
      { library_type: 'basic' },
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C999900',
        catalogCode: '010201',
        catalogName: '贴片电容(MLCC)',
        productModel: 'CAP0402_6V3',
        package: '0402',
        stock: 999999,
        attrs: [
          { code: 'param_10951_n', name: '容值', value: '100nF' },
          { code: 'param_10953_n', name: '额定电压', value: '6.3V' },
          { code: 'param_10954', name: '温度系数', value: 'X7R' },
        ],
      }),
      { library_type: 'basic' },
    );

    // 4. TVS 010525
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C85364',
        catalogCode: '010525',
        catalogName: '静电和浪涌保护(TVS/ESD)',
        productModel: 'PESD5V0S2BT,215',
        package: 'SOT-23',
        stock: 150000,
        attrs: [
          { code: 'param_19066', name: '极性', value: '双向' },
          { code: 'param_13427_nt', name: '反向工作电压(Vrwm)', value: '5V' },
        ],
      }),
    );

    // 题 1：3.3V LDO，压差 < 200mV，Iq < 100uA → AMS1117(1.3V / 3mA) 必须被过滤掉！
    const q1 = store.queryCatalog({
      catalog: 'ldo',
      filters: [
        { param: 'vout', op: 'covers', value: '3.3V' },
        { param: 'dropout', op: '<', value: '200mV' },
        { param: 'iq', op: '<', value: '100uA' },
      ],
      sort_by: 'psrr',
      sort_dir: 'desc',
    });
    const q1Ids = q1.results.map((r) => r.lcsc_id);
    assert.ok(q1Ids.includes('C82942'));
    assert.ok(q1Ids.includes('C39833138'));
    assert.equal(q1Ids.includes('C6067465'), false, '1.3V dropout must NEVER match < 200mV');
    assert.ok(q1.unknown_counts.dropout >= 1, 'RT9058 missing dropout must be reported in unknown_counts');

    // 题 2：3.3V 4:1 双通道总线开关（输入/输出 = 8/2）
    const q2 = store.queryCatalog({
      catalog: 'switch',
      filters: [
        { param: 'vin', op: 'covers', value: '3.3V' },
        { param: 'io_ratio', op: '=', value: '8/2' },
      ],
    });
    assert.deepEqual(q2.results.map((r) => r.lcsc_id), ['C2653268']);

    // 题 3：噪声 < 20uVrms → 命中 GM12071 (8.5uVrms)，且 AMS1117 (0.003%Vout) 不会因量纲不同误命中
    const q3 = store.queryCatalog({
      catalog: 'ldo',
      filters: [
        { param: 'vout', op: 'covers', value: '3.3V' },
        { param: 'noise', op: '<', value: '20uVrms' },
      ],
    });
    assert.deepEqual(q3.results.map((r) => r.lcsc_id), ['C39833138']);

    // 题 4：0402 100nF >=16V X7R 基础库
    const q4 = store.queryCatalog({
      catalog: 'mlcc',
      package: '0402',
      basic_only: true,
      filters: [
        { param: 'capacitance', op: '=', value: '100nF' },
        { param: 'voltage_rating', op: '>=', value: '16V' },
        { param: 'temp_coeff', op: '=', value: 'X7R' },
      ],
    });
    assert.deepEqual(q4.results.map((r) => r.lcsc_id), ['C1525']);

    // 题 5：5V 双向 TVS SOT-23
    const q5 = store.queryCatalog({
      catalog: 'tvs',
      package: 'SOT-23',
      filters: [
        { param: 'polarity', op: '=', value: '双向' },
        { param: 'vrwm', op: '=', value: '5V' },
      ],
    });
    assert.deepEqual(q5.results.map((r) => r.lcsc_id), ['C85364']);

    // 雷达验证 1：RT9013-33GB 看到 RT9078、RT9058、ME6211、GM12071，但绝不看到 BJT S9013
    const rtRadar = store.getRelatedRadar('C47773', { limit: 6 });
    const rtRadarIds = rtRadar.map((x) => x.lcsc_id);
    assert.ok(rtRadarIds.includes('C180820'), 'RT9078 sibling should appear');
    assert.ok(rtRadarIds.includes('C531390'), 'RT9058 sibling should appear');
    assert.ok(rtRadarIds.includes('C82942'), 'ME6211 mainstream competitor should appear');
    assert.ok(rtRadarIds.includes('C39833138'), 'GM12071 low-noise pareto should appear');
    assert.equal(rtRadarIds.includes('C2146'), false, 'BJT S9013 must NEVER leak into LDO radar');
    assert.ok(
      rtRadar.find((x) => x.lcsc_id === 'C531390').diff_vs_anchor.some((d) => d.includes('36V')),
      'diff_vs_anchor should highlight Vin 36V vs 5.5V',
    );

    // 雷达验证 2：74CBTLV3257D 看到 74CBTLV3253PW,118 且明确标出 8/2 (锚点: 4/8)
    const swRadar = store.getRelatedRadar('C546449', { limit: 6 });
    assert.equal(swRadar.length, 1);
    assert.equal(swRadar[0].lcsc_id, 'C2653268');
    assert.ok(swRadar[0].diff_vs_anchor.some((d) => d.includes('8/2') && d.includes('4/8')));

    // 雷达验证 3：0402 100nF 16V 看到 50V 基础库 C1525，绝不推荐降压的 6.3V 电容
    const capRadar = store.getRelatedRadar('C5137468', { limit: 6 });
    assert.deepEqual(capRadar.map((x) => x.lcsc_id), ['C1525']);

    // C 编号主键去重验证（重复 upsert 不产生第二条）
    store.upsertOfficialPart(makePart({ lcscId: 'C47773', stock: 88888 }));
    assert.equal(store.getPart('C47773').stock, 88888);

    // 雷达验证 4：向量 × 参数融合（无需任何正则特判前缀，TPRT9013 通过向量直接优先召回 RT9013，
    // 且 3.3V 同压同封装的 RT9193 融合分压过仅 5.0V 的高余弦系列，同时保留跨厂主流与低噪亮点）
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C587158',
        productModel: 'TPRT9013-33GB',
        brand: 'TECH PUBLIC',
        package: 'SOT-23-5',
        stock: 68000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '7V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '500mA' },
          { code: 'param_13309_nt', name: '压差', value: '300mV@(200mA)' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C15651',
        productModel: 'RT9193-33GB',
        brand: 'Richtek',
        package: 'SOT-23-5',
        stock: 40000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '5.5V' },
          { code: 'param_13306_s', name: '输出电压', value: '3.3V' },
          { code: 'param_13311_n', name: '输出电流', value: '300mA' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C20617283',
        productModel: 'TPBL9198-50BAPRN',
        brand: 'TECH PUBLIC',
        package: 'SOT-23-5',
        stock: 30000,
        attrs: [
          { code: 'param_13305_n', name: '工作电压', value: '5.5V' },
          { code: 'param_13306_s', name: '输出电压', value: '5V' },
          { code: 'param_13311_n', name: '输出电流', value: '300mA' },
        ],
      }),
    );

    const tpRadar = store.getRelatedRadar('C587158', {
      limit: 6,
      semanticSeriesHits: [
        { series_id: '011501|RT9013', score: 0.9375, mode: 'vec_to_vec' },
        { series_id: '011501|TPBL9198', score: 0.8952, mode: 'vec_to_vec' },
        { series_id: '011501|RT9193', score: 0.8832, mode: 'vec_to_vec' },
        { series_id: '011501|RT9078', score: 0.868, mode: 'vec_to_vec' },
      ],
    });
    assert.equal(tpRadar[0].lcsc_id, 'C47773', 'TPRT9013 must rank original RT9013-33GB #1 via vector fusion');
    assert.ok(tpRadar[0].relation_label.includes('向量近邻') && tpRadar[0].relation_label.includes('94%'));
    const rt9193Idx = tpRadar.findIndex((x) => x.lcsc_id === 'C15651');
    const tpbl5vIdx = tpRadar.findIndex((x) => x.lcsc_id === 'C20617283');
    assert.ok(rt9193Idx >= 0 && rt9193Idx < 3, '3.3V SOT-23-5 RT9193 should land in front-row vector slots');
    assert.ok(
      tpbl5vIdx === -1 || rt9193Idx < tpbl5vIdx,
      '3.3V aligned RT9193 should outrank 5.0V TPBL9198 under vector+param fusion',
    );
    assert.ok(
      tpRadar.some((x) => x.lcsc_id === 'C82942'),
      'Complementary mainstream competitor (ME6211) should still be preserved',
    );
    assert.ok(
      tpRadar.some((x) => x.lcsc_id === 'C39833138'),
      'Complementary low-noise pareto highlight (GM12071) should still be preserved',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Unified 1-SQL catalog supports scope filtering, in-place promotion, and public re-upsert never clobbers private overlay', () => {
  const dir = makeTmpDir('lcsc-unified-scope-');
  const cat = new LcscCatalogStore({ memoryDir: dir });
  const mem = new PartsMemoryStore({ memoryDir: dir, seedVectors: false });
  try {
    cat.upsertOfficialPart(
      makePart({
        lcscId: 'C47773',
        productModel: 'RT9013-33GB',
        stock: 50000,
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      }),
      { library_type: 'extended' },
    );
    cat.upsertOfficialPart(
      makePart({
        lcscId: 'C82942',
        productModel: 'ME6211C33M5G-N',
        brand: 'Microne',
        stock: 300000,
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      }),
      { library_type: 'basic' },
    );
    cat.upsertOfficialPart(
      makePart({
        lcscId: 'C180820',
        productModel: 'RT9078-33GJ5',
        stock: 20000,
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      }),
    );
    cat.upsertOfficialPart(
      makePart({
        lcscId: 'C531390',
        productModel: 'RT9058-33GX',
        stock: 12000,
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      }),
    );

    // Promote in place on the unified `parts` row (zero duplication)
    mem.patchPart('C47773', {
      trust_level: 'pinned',
      notes: '主力 3.3V 500mA LDO',
      tags: ['ldo', 'main'],
      eda_device_uuid: 'uuid-c47773',
    });
    mem.patchPart('C82942', { trust_level: 'verified', notes: '低成本基础库' });
    mem.patchPart('C180820', { trust_level: 'candidate', blacklisted: true, notes: '封装太小慎用' });

    // Re-upserting public official data must NEVER wipe private columns
    cat.upsertOfficialPart(
      makePart({
        lcscId: 'C47773',
        productModel: 'RT9013-33GB',
        stock: 77777,
        attrs: [{ code: 'param_13306_s', name: '输出电压', value: '3.3V' }],
      }),
    );
    const rt = cat.getPart('C47773');
    assert.equal(rt.stock, 77777);
    assert.equal(rt.trust_level, 'pinned');
    assert.equal(rt.notes, '主力 3.3V 500mA LDO');
    assert.deepEqual(rt.tags, ['ldo', 'main']);
    assert.equal(rt.eda_device_uuid, 'uuid-c47773');

    // Scope filters on unified queryCatalog
    const allQ = cat.queryCatalog({ catalog: 'ldo', scope: 'all', limit: 20 });
    assert.equal(allQ.results.length, 4);

    const noBlackQ = cat.queryCatalog({ catalog: 'ldo', scope: 'all', exclude_blacklisted: true, limit: 20 });
    assert.equal(noBlackQ.results.some((r) => r.lcsc_id === 'C180820'), false);

    const privQ = cat.queryCatalog({ scope: 'private', limit: 20 });
    assert.deepEqual(privQ.results.map((r) => r.lcsc_id).sort(), ['C180820', 'C47773', 'C82942']);
    assert.equal(privQ.results[0].lcsc_id, 'C47773', 'pinned part should rank #1 in private scope');

    const privNoBlackQ = cat.queryCatalog({ scope: 'private', exclude_blacklisted: true, limit: 20 });
    assert.deepEqual(privNoBlackQ.results.map((r) => r.lcsc_id).sort(), ['C47773', 'C82942']);

    const pinnedQ = cat.queryCatalog({ scope: 'pinned', limit: 20 });
    assert.deepEqual(pinnedQ.results.map((r) => r.lcsc_id), ['C47773']);

    const verifiedQ = cat.queryCatalog({ scope: 'verified', limit: 20 });
    assert.deepEqual(verifiedQ.results.map((r) => r.lcsc_id), ['C82942']);

    const blackQ = cat.queryCatalog({ scope: 'blacklisted', limit: 20 });
    assert.deepEqual(blackQ.results.map((r) => r.lcsc_id), ['C180820']);

    const stats = cat.getStats();
    assert.equal(stats.totalParts, 4);
    assert.equal(stats.totalPrivateParts, 3);
    assert.deepEqual(stats.byTrust, { candidate: 1, verified: 1, pinned: 1 });
    assert.equal(stats.blacklisted, 1);
  } finally {
    mem.close();
    cat.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('canonical key ordering, ± signed vs unsigned semantics, MΩ/ppb units, and cross-brand inductor rated_current', () => {
  // 1. Vrwm MUST precede 工作电压 -> vin even without hard-coded param_13427_nt
  assert.equal(resolveCanonicalKey('', '反向工作电压(Vrwm)'), 'vrwm');
  assert.equal(resolveCanonicalKey('param_99999_nt', '反向截止电压(Vrwm)'), 'vrwm');
  assert.equal(resolveCanonicalKey('', '反向关断电压'), 'vrwm');
  assert.equal(resolveCanonicalKey('', '工作电压'), 'vin');
  assert.equal(resolveCanonicalKey('', '额定电压'), 'voltage_rating');

  // 2. Cross-brand inductor / bead rated_current + freq_stability + vgs_max + esd + 误差
  assert.equal(resolveCanonicalKey('param_11295_n', '额定电流'), 'rated_current');
  assert.equal(resolveCanonicalKey('param_34829_n', '额定电流'), 'rated_current');
  assert.equal(resolveCanonicalKey('', '温升电流(Irms)'), 'rated_current');
  assert.equal(resolveCanonicalKey('', '频率稳定度'), 'freq_stability');
  assert.equal(resolveCanonicalKey('', '常温频差'), 'freq_stability');
  assert.equal(resolveCanonicalKey('', '标称频率'), 'frequency');
  assert.equal(resolveCanonicalKey('param_33353_s', '栅极电压(Vgs)'), 'vgs_max');
  assert.equal(resolveCanonicalKey('', '阈值电压(Vgs(th))'), 'vgs_th');
  assert.equal(resolveCanonicalKey('param_14115_s', '静电保护'), 'esd');
  assert.equal(resolveCanonicalKey('param_12994_s', '误差'), 'tolerance');
  assert.equal(resolveCanonicalKey('param_34607_n', '增益误差'), 'param_34607_n');

  // 3. MΩ / mΩ case sensitivity (after removing dead key mω_big) + ppb -> ppm
  const rMega = parseQuantity('10MΩ', 'resistance');
  const rMilli = parseQuantity('10mΩ', 'resistance');
  assert.deepEqual(rMega, { min: 1e7, max: 1e7, canonicalUnit: 'Ω', rawUnit: 'MΩ' });
  assert.deepEqual(rMilli, { min: 0.01, max: 0.01, canonicalUnit: 'Ω', rawUnit: 'mΩ' });
  const stabPpb = parseQuantity('±100ppb', 'freq_stability');
  assert.ok(stabPpb && Math.abs(stabPpb.min - 0.1) < 1e-9 && stabPpb.max === stabPpb.min && stabPpb.canonicalUnit === 'ppm');

  // 4. ± semantics: unsigned half-width magnitude for tolerance/temp_coeff/freq_stability/esd,
  //    signed symmetric interval [-X, +X] for physical bipolar voltages/currents (Vgs, Vout, Vee~Vcc)
  assert.deepEqual(parseQuantity('±10%', 'tolerance'), { min: 10, max: 10, canonicalUnit: '%', rawUnit: '%' });
  assert.deepEqual(parseQuantity('±100ppm/℃', 'temp_coeff'), { min: 100, max: 100, canonicalUnit: 'ppm/℃', rawUnit: 'ppm/℃' });
  assert.deepEqual(parseQuantity('±15kV', 'esd'), { min: 15000, max: 15000, canonicalUnit: 'V', rawUnit: 'kV' });
  assert.deepEqual(parseQuantity('±10V', 'vgs_max'), { min: -10, max: 10, canonicalUnit: 'V', rawUnit: 'V' });
  assert.deepEqual(parseQuantity('±12V', 'vout'), { min: -12, max: 12, canonicalUnit: 'V', rawUnit: 'V' });

  // 5. End-to-end SQL filtering on rated_current, vrwm (non-hardcoded code), tolerance <=, and bipolar vgs_max covers
  const dir = makeTmpDir('lcsc-parser-fix-');
  const dbPath = path.join(dir, 'parts-memory.db');
  const store = new LcscCatalogStore({ dbPath, memoryDir: dir });
  try {
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C110001',
        catalogCode: '010305',
        catalogName: '功率电感',
        productModel: 'SWPA4018S4R7MT',
        package: '4018',
        attrs: [
          { code: 'param_11295_n', name: '额定电流', value: '2.5A' },
          { code: 'param_11296_n', name: '饱和电流(Isat)', value: '3.2A' },
          { code: 'param_12994_s', name: '误差', value: '±20%' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C110002',
        catalogCode: '010324',
        catalogName: '一体成型电感',
        productModel: 'MWSA0402S-4R7MT',
        package: '0420',
        attrs: [
          { code: 'param_34829_n', name: '额定电流', value: '1.2A' },
          { code: 'param_34830_n', name: '饱和电流(Isat)', value: '1.8A' },
          { code: 'param_12994_s', name: '误差', value: '±1%' },
        ],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C110003',
        catalogCode: '010510',
        catalogName: 'MOSFET',
        productModel: 'AO3401A',
        package: 'SOT-23',
        attrs: [{ code: 'param_33353_s', name: '栅极电压(Vgs)', value: '±12V' }],
      }),
    );
    store.upsertOfficialPart(
      makePart({
        lcscId: 'C110004',
        catalogCode: '010525',
        catalogName: 'TVS',
        productModel: 'ESD5Z5.0',
        package: 'SOD-523',
        attrs: [{ code: 'param_custom_vrwm', name: '反向工作电压(Vrwm)', value: '5V' }],
      }),
    );

    // Cross-subclass inductor rated_current filter works!
    const indQ = store.queryCatalog({
      catalog: 'inductor',
      filters: [{ param: 'rated_current', op: '>=', value: '2A' }],
    });
    assert.deepEqual(indQ.results.map((r) => r.lcsc_id), ['C110001']);

    // Tolerance <= 5% keeps ±1% and rejects ±20% (unsigned magnitude prevents -20 <= 5 false positive!)
    const tolQ = store.queryCatalog({
      catalog: 'inductor',
      filters: [{ param: 'tolerance', op: '<=', value: '5%' }],
    });
    assert.deepEqual(tolQ.results.map((r) => r.lcsc_id), ['C110002']);

    // Bipolar Vgs ±12V supports both negative covers (-8V) and >= 10V!
    const vgsQ = store.queryCatalog({
      catalog: 'mosfet',
      filters: [
        { param: 'vgs_max', op: 'covers', value: '-8V' },
        { param: 'vgs_max', op: '>=', value: '10V' },
      ],
    });
    assert.deepEqual(vgsQ.results.map((r) => r.lcsc_id), ['C110003']);

    // TVS with non-hardcoded param_code still resolves to vrwm (NOT vin)!
    const tvsQ = store.queryCatalog({
      catalog: 'tvs',
      filters: [{ param: '反向工作电压(Vrwm)', op: '<=', value: '5V' }],
    });
    assert.deepEqual(tvsQ.results.map((r) => r.lcsc_id), ['C110004']);
    const tvsVinQ = store.queryCatalog({
      catalog: 'tvs',
      filters: [{ param: 'vin', op: '<=', value: '5V' }],
    });
    assert.deepEqual(tvsVinQ.results.map((r) => r.lcsc_id), []);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
