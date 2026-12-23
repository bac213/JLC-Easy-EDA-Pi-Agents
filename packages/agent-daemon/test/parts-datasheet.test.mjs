import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildOfficialDirectPdfCandidates,
  buildPartBaseVariants,
  clearPartDetailCache,
  extractJsPdfRedirectUrl,
  fetchDatasheet,
  normalizeJlcpcbDetail,
  searchParts,
} from '../dist/tools/partsService.js';
import { encodeRpcArgs } from '../dist/bridge/cliTransport.js';

test('normalizeJlcpcbDetail maps JLCPCB component JSON to LCSC detail shape with direct file PDF first', () => {
  const normalized = normalizeJlcpcbDetail({
    componentCode: 'C2687423',
    componentModelEn: 'SHT30-DIS-B10KS',
    componentBrandEn: 'Sensirion',
    componentSpecificationEn: 'DFN-8-EP(2.5x2.5)',
    stockCount: 18098,
    componentLibraryType: 'expand',
    describe: 'Temp & Humidity Sensor I2C',
    dataManualFileAccessId: '8588894415343116288',
    dataManualUrl:
      'https://wmsc.lcsc.com/wmsc/upload/file/pdf/v2/lcsc/2304140030_Sensirion-SHT30-DIS-B10KS_C2687423.pdf',
    dataManualOfficialLink: '',
    prices: [{ startNumber: 1, productPrice: 2.5667 }],
    attributes: [{ attribute_name_en: 'Voltage - Supply', attribute_value_name: '2.15V~5.5V' }],
  });

  assert.equal(normalized.productModel, 'SHT30-DIS-B10KS');
  assert.equal(normalized.brandNameEn, 'Sensirion');
  assert.equal(normalized.encapStandard, 'DFN-8-EP(2.5x2.5)');
  assert.equal(normalized.stockNumber, 18098);
  assert.equal(normalized.smtLabel, 'expand');
  assert.equal(
    normalized.pdfUrl,
    'https://jlcpcb.com/api/file/downloadByFileSystemAccessId/8588894415343116288',
  );
  assert.deepEqual(normalized.pdfUrls, [
    'https://jlcpcb.com/api/file/downloadByFileSystemAccessId/8588894415343116288',
    'https://wmsc.lcsc.com/wmsc/upload/file/pdf/v2/lcsc/2304140030_Sensirion-SHT30-DIS-B10KS_C2687423.pdf',
  ]);
  assert.equal(normalized._detailSource, 'jlcpcb');
  assert.deepEqual(normalized.productPriceList, [
    { ladder: 1, productPrice: 2.5667, currencySymbol: '$' },
  ]);
  assert.deepEqual(normalized.paramVOList, [
    { paramNameEn: 'Voltage - Supply', paramValueEn: '2.15V~5.5V' },
  ]);
});

test('extractJsPdfRedirectUrl parses LCSC single-line PDF redirect and rejects non-PDF or HTML pages', () => {
  const valid = Buffer.from(
    "<script>window.top.location.href='https://datasheet.lcsc.com/datasheet/pdf/30f37d80777b1387a4e7b52f8fac5993.pdf?productCode=C2687423'</script>",
    'utf8',
  );
  assert.equal(
    extractJsPdfRedirectUrl(valid),
    'https://datasheet.lcsc.com/datasheet/pdf/30f37d80777b1387a4e7b52f8fac5993.pdf?productCode=C2687423',
  );

  const nonPdf = Buffer.from(
    "<script>window.top.location.href='https://www.lcsc.com/index.html'</script>",
    'utf8',
  );
  assert.equal(extractJsPdfRedirectUrl(nonPdf), null);

  const insecureHttp = Buffer.from(
    "<script>window.top.location.href='http://datasheet.lcsc.com/test.pdf'</script>",
    'utf8',
  );
  assert.equal(extractJsPdfRedirectUrl(insecureHttp), null);

  const htmlPage = Buffer.from('<!doctype html><html><body>blocked</body></html>', 'utf8');
  assert.equal(extractJsPdfRedirectUrl(htmlPage), null);
});

test('buildPartBaseVariants strips tape-and-reel quantity suffixes like 10KS and 2.5KS', () => {
  const v1 = buildPartBaseVariants('SHT30-DIS-B10KS');
  assert.ok(v1.includes('SHT30-DIS-B10KS'));
  assert.ok(v1.includes('SHT30-DIS-B'));
  assert.ok(v1.includes('SHT30'));

  const v2 = buildPartBaseVariants('SHT30-DIS-B2.5KS');
  assert.ok(v2.includes('SHT30-DIS-B2.5KS'));
  assert.ok(v2.includes('SHT30-DIS-B'));
  assert.ok(v2.includes('SHT30'));
});

test('buildOfficialDirectPdfCandidates respects brand for generic commodity prefixes like SMAJ/SS14', () => {
  assert.equal(
    buildOfficialDirectPdfCandidates('SMAJ5.0A', 'FOSAN').some((c) => c.vendor === 'ST'),
    false,
  );
  assert.equal(
    buildOfficialDirectPdfCandidates('SMAJ5.0A', 'STMicroelectronics').some((c) => c.vendor === 'ST'),
    true,
  );
  assert.equal(
    buildOfficialDirectPdfCandidates('STM32F103C8T6', '').some((c) => c.vendor === 'ST'),
    true,
  );
  assert.equal(
    buildOfficialDirectPdfCandidates('SS14', 'MDD').some((c) => c.vendor === 'Diodes'),
    false,
  );
});

const FAKE_PDF_BYTES = Buffer.concat([
  Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'utf8'),
  Buffer.alloc(600, 0x20),
]);

test('fetchDatasheet retries transient wmsc ECONNRESET and fetches LCSC PDF even when JLCPCB lacks manual URL', async () => {
  clearPartDetailCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-ds-retry-'));
  const origFetch = globalThis.fetch;
  let wmscCalls = 0;
  let stCalls = 0;
  let pdfCalls = 0;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('wmsc.lcsc.com/ftps/wm/product/detail')) {
      wmscCalls += 1;
      if (wmscCalls === 1) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'ECONNRESET', message: 'Client network socket disconnected before secure TLS connection was established' };
        throw err;
      }
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productModel: 'SMAJ5.0A',
            brandNameEn: 'FOSAN',
            pdfUrl: 'https://datasheet.lcsc.com/datasheet/pdf/mock_smaj5.pdf?productCode=C55145598',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('cart.jlcpcb.com/shoppingCart/smtGood/getComponentDetail')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            componentCode: 'C55145598',
            componentBrandEn: 'FOSAN',
            componentModelEn: 'SMAJ5.0A',
            dataManualUrl: null,
            dataManualFileAccessId: '',
            dataManualOfficialLink: '',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('datasheet.lcsc.com/datasheet/pdf/mock_smaj5.pdf')) {
      pdfCalls += 1;
      if (pdfCalls === 1) {
        const err = new TypeError('fetch failed');
        err.cause = { code: 'ECONNRESET' };
        throw err;
      }
      return new Response(FAKE_PDF_BYTES, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    if (url.includes('st.com')) {
      stCalls += 1;
      return new Response('blocked', { status: 503 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const res = await fetchDatasheet(tmpDir, { lcsc_id: 'C55145598' });
    assert.equal(res.ok, true, `expected ok=true, got: ${JSON.stringify(res)}`);
    assert.equal(res.source, 'LCSC');
    assert.equal(res.mpn, 'SMAJ5.0A');
    assert.equal(wmscCalls, 2);
    assert.equal(pdfCalls, 2);
    assert.equal(stCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('searchParts caches part detail and fetchDatasheet reuses it without duplicate detail HTTP calls', async () => {
  clearPartDetailCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-ds-cache-'));
  const origFetch = globalThis.fetch;
  let detailCalls = 0;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('wmsc.lcsc.com/ftps/wm/product/detail')) {
      detailCalls += 1;
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productModel: 'TPM8205ATS6-1',
            brandNameEn: 'TECH PUBLIC',
            encapStandard: 'SOT-23-6',
            stockNumber: 2230,
            pdfUrl: 'https://datasheet.lcsc.com/datasheet/pdf/mock_8205.pdf?productCode=C5123968',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('datasheet.lcsc.com/datasheet/pdf/mock_8205.pdf')) {
      return new Response(FAKE_PDF_BYTES, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    return new Response('not found', { status: 404 });
  };

  const mockBridge = {
    getContext: () => ({ connected: true }),
    callEda: async (method) => {
      if (method === 'lib_Device.getByLcscIds') {
        return [
          {
            uuid: 'dev-uuid-8205',
            libraryUuid: 'lib-sys',
            supplierId: 'C5123968',
            symbolUuid: 'sym-uuid-8205',
            footprintName: 'SOT-23-6',
          },
        ];
      }
      if (method === 'lib_Symbol.getGeometry') {
        return {
          pins: [
            { pinNumber: '1', pinName: 'D1', x: -30, y: 10, rotation: 180, side: 'left' },
            { pinNumber: '2', pinName: 'S1', x: -30, y: -10, rotation: 180, side: 'left' },
          ],
          bodyBBox: { minX: -20, maxX: 20, minY: -20, maxY: 20 },
          fullBBox: { minX: -30, maxX: 30, minY: -20, maxY: 20 },
        };
      }
      return null;
    },
  };

  try {
    const searchRes = await searchParts(mockBridge, {
      lcsc_ids: ['C5123968'],
      inspect_eda_lib: true,
    });
    assert.equal(searchRes.ok, true);
    assert.equal(searchRes.results.length, 1);
    assert.equal(searchRes.results[0].has_datasheet, true);
    assert.deepEqual(searchRes.results[0].eda_symbol_pins, ['1:D1', '2:S1']);
    assert.equal(detailCalls, 1);

    const dsRes = await fetchDatasheet(tmpDir, { lcsc_id: 'C5123968' }, undefined, mockBridge);
    assert.equal(dsRes.ok, true);
    assert.equal(dsRes.source, 'LCSC');
    // Must reuse cached detail from searchParts without hitting wmsc again!
    assert.equal(detailCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('fetchDatasheet surfaces real detail network errors instead of misleading 无可用来源', async () => {
  clearPartDetailCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-ds-diag-'));
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('wmsc.lcsc.com')) {
      const err = new TypeError('fetch failed');
      err.cause = { code: 'ECONNRESET' };
      throw err;
    }
    if (url.includes('cart.jlcpcb.com')) {
      return new Response('service unavailable', { status: 503 });
    }
    return new Response('not found', { status: 404 });
  };

  try {
    const res = await fetchDatasheet(tmpDir, { lcsc_id: 'C9999999' });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /LCSC详情.*ECONNRESET/);
    assert.match(res.error ?? '', /JLCPCB详情.*HTTP 503/);
    assert.doesNotMatch(res.error ?? '', /无可用来源/);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('encodeRpcArgs trims trailing undefined and preserves interior undefined slots across JSON serialization', () => {
  assert.deepEqual(encodeRpcArgs(['0402', undefined, undefined]), ['0402']);
  const encoded = encodeRpcArgs(['0402', undefined, undefined, undefined, 12, 1]);
  const roundTripped = JSON.parse(JSON.stringify(encoded));
  assert.equal(roundTripped[0], '0402');
  assert.deepEqual(roundTripped[1], { __edaUndefined: true });
  assert.deepEqual(roundTripped[2], { __edaUndefined: true });
  assert.deepEqual(roundTripped[3], { __edaUndefined: true });
  assert.equal(roundTripped[4], 12);
  assert.equal(roundTripped[5], 1);

  // Decode logic mirrors CALL_EDA_WRAPPER_CODE / CALL_EDA_BATCH_WRAPPER_CODE
  const decoded = roundTripped.map((v) =>
    v && typeof v === 'object' && v.__edaUndefined === true ? undefined : v,
  );
  assert.deepEqual(decoded, ['0402', undefined, undefined, undefined, 12, 1]);

  // Genuine null arguments remain untouched
  const withNull = JSON.parse(JSON.stringify(encodeRpcArgs(['title', null, undefined, 12])));
  const decodedNull = withNull.map((v) =>
    v && typeof v === 'object' && v.__edaUndefined === true ? undefined : v,
  );
  assert.deepEqual(decodedNull, ['title', null, undefined, 12]);
});

test('searchParts does not fall back to lib_Device.search when batchSearchDevices succeeds with empty hits, and returns null footprint on getByLcscIds failure', async () => {
  clearPartDetailCache();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('pro.lceda.cn/api/eda/product/search')) {
      return new Response(JSON.stringify({ result: { productList: [] } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('wmsc.lcsc.com/ftps/wm/product/detail')) {
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productModel: 'MOCK-PART',
            brandNameEn: 'MOCK',
            encapStandard: '0805',
            stockNumber: 1000,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  };

  const calledMethods = [];
  const mockBridge = {
    getContext: () => ({ connected: true }),
    callEda: async (method, args) => {
      calledMethods.push({ method, args });
      if (method === 'lib_Device.batchSearchDevices') {
        return [];
      }
      if (method === 'lib_Device.getByLcscIds') {
        throw new Error('EDA RPC timeout');
      }
      return null;
    },
  };

  try {
    await searchParts(mockBridge, {
      query: 'PPTC 0.25A 0805 resettable fuse',
      limit: 6,
      include_radar: false,
    });
    assert.equal(
      calledMethods.filter((c) => c.method === 'lib_Device.search').length,
      0,
      'Must not call legacy lib_Device.search when batchSearchDevices is supported and returned []',
    );

    calledMethods.length = 0;
    await searchParts(mockBridge, {
      query: '1uF 0805 25V X7R',
      basic_only: true,
      limit: 6,
      include_radar: false,
    });
    assert.equal(
      calledMethods.filter((c) => c.method === 'lib_Device.batchSearchDevices').length,
      2,
      'Should retry batchSearchDevices without basic suffix before giving up',
    );
    assert.equal(
      calledMethods.filter((c) => c.method === 'lib_Device.search').length,
      0,
    );

    const batchRes = await searchParts(mockBridge, {
      lcsc_ids: ['C9876543'],
      inspect_eda_lib: false,
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.results[0].has_eda_footprint, null);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
  }
});
