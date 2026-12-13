import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDatasheetUrl,
  extractAttrs,
  extractFeatureBullets,
  fetchOfficialPart,
  isWafChallengeHtml,
  normalizeLcscId,
  parseItemId,
  parseWebData,
  parseWmscProductId,
} from '../dist/tools/lcscOfficial.js';

// 真实结构取样自 C39833137（GM12071ARDZ-5.0-R7）商品页 SSR，字段名与顺序照抄。
const WEB_DATA = {
  currentCatalog: {
    catalogName: '线性稳压器(LDO)',
    catalogId: 387,
    catalogCode: '011501',
    catalogNameEn: 'Voltage Regulators - Linear, Low Drop Out (LDO) Regulators',
    groupProductCount: 65451,
  },
  productRecord: {
    productModel: 'GM12071ARDZ-5.0-R7',
    productArrange: '编带',
    stockNumber: 1055,
    encapsulationModel: 'SOP-8',
    remark: 'GM12071ARDZ-5.0-R7 是一款 CMOS、低压差（LDO）线性稳压器。',
  },
  brandVO: { brandName: 'GONGMOSEMI(共模半导体)', brandId: 13157 },
  pdfFileDetailVO: {
    fileName: 'GM12071.pdf',
    fileUrl: '/upload/public/pdf/source/20261209/AACABB74E03513A7541237CD66A8F42A.pdf',
    urlSign: '?Expires=4070880000&OSSAccessKeyId=LTAIJDIkh7KmGS1H&Signature=FWH6Cxep',
  },
  paramList: [
    { parameterName: '输出极性', parameterCode: 'param_13303', parameterValue: '正极', parameterDetailValue: '正极' },
    { parameterName: '工作电压', parameterCode: 'param_13305_n', parameterValue: '20V' },
    { parameterName: '输出电压', parameterCode: 'param_13306_s', parameterValue: '5V' },
    { parameterName: '输出电流', parameterCode: 'param_13311_n', parameterValue: '500mA' },
    { parameterName: '电源纹波抑制比(PSRR)', parameterCode: 'param_13312_nt', parameterValue: '92dB@(10kHz)' },
    { parameterName: '压差', parameterCode: 'param_13309_nt', parameterValue: '480mV@(500mA)' },
    { parameterName: '静态电流(Iq)', parameterCode: 'param_13310_n', parameterValue: '22uA' },
    { parameterName: '噪声', parameterCode: 'param_13313', parameterValue: '8.5uVrms' },
    { parameterName: '功能特性', parameterCode: 'param_13316', parameterValue: '使能控制；内置软启动；过流保护；热关断' },
    { parameterName: '工作温度', parameterCode: 'param_13317_st', parameterValue: '-40℃~+150℃@(TJ)' },
    { parameterName: '输出类型', parameterCode: 'param_10849', parameterValue: '固定' },
    { parameterName: '输出通道数', parameterCode: 'param_13304_n', parameterValue: '1' },
    { parameterName: '无编码参数', parameterValue: '1.5%' },
    { parameterName: '空值参数', parameterCode: 'param_x', parameterValue: '-' },
  ],
};

function buildHtml(webData, scriptAttrs = 'type="application/json" crossorigin="anonymous"') {
  const nextData = { props: { pageProps: { webData } } };
  return `<!DOCTYPE html><html><head><title>商品</title></head><body><div id="__next"></div><script id="__NEXT_DATA__" ${scriptAttrs}>${JSON.stringify(nextData)}</script><script src="/a.js"></script></body></html>`;
}

test('normalizeLcscId trims, upper-cases and rejects non-LCSC ids', () => {
  assert.equal(normalizeLcscId(' c39833137 '), 'C39833137');
  assert.equal(normalizeLcscId('C1525'), 'C1525');
  assert.equal(normalizeLcscId('C12'), null);
  assert.equal(normalizeLcscId('39833137'), null);
  assert.equal(normalizeLcscId(''), null);
  assert.equal(normalizeLcscId(undefined), null);
});

test('parseItemId reads result.szlcsc.id in both number and string form', () => {
  assert.equal(parseItemId({ result: { szlcsc: { id: 41565350 } } }), 41565350);
  assert.equal(parseItemId({ result: { szlcsc: { id: '41565350' } } }), 41565350);
  assert.equal(parseItemId({ result: {} }), null);
  assert.equal(parseItemId({ result: { szlcsc: { id: 0 } } }), null);
  assert.equal(parseItemId(null), null);
});

test('parseWmscProductId reads productId from wmsc detail payload', () => {
  assert.equal(parseWmscProductId({ result: { productId: 41565350 } }), 41565350);
  assert.equal(parseWmscProductId({ result: { productId: '41565350' } }), 41565350);
  assert.equal(parseWmscProductId({ productId: 20552579 }), 20552579);
  assert.equal(parseWmscProductId({ result: {} }), null);
  assert.equal(parseWmscProductId(null), null);
});

test('parseWebData tolerates extra script attributes such as crossorigin', () => {
  for (const attrs of [
    'type="application/json" crossorigin="anonymous"',
    'crossorigin="anonymous" type="application/json"',
    'type="application/json"',
  ]) {
    const parsed = parseWebData(buildHtml(WEB_DATA, attrs));
    assert.ok(parsed, `attributes rejected: ${attrs}`);
    assert.equal(parsed.paramList.length, WEB_DATA.paramList.length);
  }
});

test('parseWebData returns null instead of throwing on unusable pages', () => {
  assert.equal(parseWebData('<html><body>no next data</body></html>'), null);
  assert.equal(parseWebData('<script id="__NEXT_DATA__">{broken json</script>'), null);
  assert.equal(parseWebData('<script id="__NEXT_DATA__">{"props":{}}</script>'), null);
});

test('extractAttrs keeps every parameter, drops placeholders, falls back to name as code', () => {
  const attrs = extractAttrs(WEB_DATA);
  // 14 条里丢 1 条 "-"，剩 13；不按个数截断。
  assert.equal(attrs.length, 13);
  assert.deepEqual(
    attrs.find((a) => a.code === 'param_13312_nt'),
    { code: 'param_13312_nt', name: '电源纹波抑制比(PSRR)', value: '92dB@(10kHz)' },
  );
  assert.equal(attrs.find((a) => a.name === '压差')?.value, '480mV@(500mA)');
  assert.equal(attrs.find((a) => a.name === '噪声')?.value, '8.5uVrms');
  assert.equal(attrs.find((a) => a.name === '无编码参数')?.code, '无编码参数');
  assert.equal(attrs.some((a) => a.value === '-'), false);
});

test('buildDatasheetUrl glues fileUrl and urlSign onto atta.szlcsc.com', () => {
  assert.equal(
    buildDatasheetUrl(WEB_DATA),
    'https://atta.szlcsc.com/upload/public/pdf/source/20261209/AACABB74E03513A7541237CD66A8F42A.pdf?Expires=4070880000&OSSAccessKeyId=LTAIJDIkh7KmGS1H&Signature=FWH6Cxep',
  );
  assert.equal(buildDatasheetUrl({}), '');
  assert.equal(buildDatasheetUrl({ pdfFileDetailVO: { urlSign: '?x=1' } }), '');
  assert.equal(
    buildDatasheetUrl({ pdfFileDetailVO: { fileUrl: 'https://cdn.example.com/a.pdf', urlSign: '?s=1' } }),
    'https://cdn.example.com/a.pdf?s=1',
  );
});

test('fetchOfficialPart resolves null on a malformed code without hitting the network', async () => {
  assert.equal(await fetchOfficialPart('not-a-code'), null);
  assert.equal(await fetchOfficialPart(''), null);
});

test('isWafChallengeHtml distinguishes 23KB WAF challenge pages from normal SSR pages', () => {
  const wafHtml = '<html><body><textarea id="renderData">var arg1="ABC";</textarea></body></html>';
  assert.equal(isWafChallengeHtml(wafHtml), true);
  assert.equal(isWafChallengeHtml(buildHtml(WEB_DATA)), false);
});

test('extractFeatureBullets parses <h2>商品特性</h2> list items without relying on hashed CSS classes', () => {
  const html = `
    <section>
      <h2>商品特性</h2>
      <div class="markdown-container prose">
        <ul>
          <li>全速 <b>USB</b> 设备接口，兼容 USB V2.0</li>
          <li>内置时钟，无需外部晶振 &amp; 电容</li>
          <li>支持 IrDA SIR 红外线通讯</li>
        </ul>
      </div>
      <h2>商品参数</h2>
    </section>
  `;
  const bullets = extractFeatureBullets(html);
  assert.equal(bullets.length, 3);
  assert.equal(bullets[0], '全速 USB 设备接口，兼容 USB V2.0');
  assert.equal(bullets[1], '内置时钟，无需外部晶振 & 电容');
  assert.equal(bullets[2], '支持 IrDA SIR 红外线通讯');
});
