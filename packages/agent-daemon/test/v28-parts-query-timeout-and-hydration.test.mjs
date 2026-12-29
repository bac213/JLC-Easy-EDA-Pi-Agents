import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearPartDetailCache, searchParts } from '../dist/tools/partsService.js';
import { PartsMemoryService, getPartsMemoryService, resetPartsMemoryService } from '../dist/tools/partsMemoryService.js';
import { handlePartsSearchRoutes } from '../dist/server/routes/partsSearch.js';
import { resetLcscCatalogStore } from '../dist/tools/lcscCatalogStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('searchParts respects explicit inspect_eda_lib: false in small batch mode while preserving default pin inspection when omitted', async () => {
  clearPartDetailCache();
  const origFetch = globalThis.fetch;
  const calledMethods = [];

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('wmsc.lcsc.com')) {
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productCode: 'C316054',
            productModel: '0603ESDA-05N',
            brandNameEn: 'TECH PUBLIC',
            encapStandard: '0603',
            stockNumber: 12000,
            paramVOList: [
              { paramName: '反向截止电压(Vrwm)', paramValue: '5V' },
              { paramName: '类型', paramValue: '单向' },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  };

  const mockBridge = {
    getContext: () => ({ connected: true }),
    callEda: async (method, args) => {
      calledMethods.push(method);
      if (method === 'lib_Device.getByLcscIds') {
        return [
          {
            uuid: 'dev-tvs-1',
            libraryUuid: 'lib-sys',
            supplierId: 'C316054',
            symbolUuid: 'sym-tvs-1',
            footprintName: '0603',
          },
        ];
      }
      if (method === 'lib_Symbol.getGeometry') {
        return {
          pins: [
            { pinNumber: '1', pinName: 'A', x: -20, y: 0, rotation: 180, side: 'left' },
            { pinNumber: '2', pinName: 'K', x: 20, y: 0, rotation: 0, side: 'right' },
          ],
          bodyBBox: { minX: -10, maxX: 10, minY: -10, maxY: 10 },
          fullBBox: { minX: -20, maxX: 20, minY: -10, maxY: 10 },
        };
      }
      return null;
    },
  };

  try {
    const resFalse = await searchParts(mockBridge, {
      lcsc_ids: ['C316054'],
      inspect_eda_lib: false,
      include_radar: false,
    });
    expect(resFalse.ok).toBe(true);
    expect(resFalse.results[0].eda_symbol_pins).toBeUndefined();
    expect(calledMethods.filter((m) => m === 'lib_Symbol.getGeometry').length).toBe(0);

    calledMethods.length = 0;
    const resDefault = await searchParts(mockBridge, {
      lcsc_ids: ['C316054'],
      include_radar: false,
    });
    expect(resDefault.ok).toBe(true);
    expect(resDefault.results[0].eda_symbol_pins).toEqual(['1:A', '2:K']);
    expect(calledMethods.filter((m) => m === 'lib_Symbol.getGeometry').length).toBe(1);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
  }
});

test('searchVectorSeriesRefs enforces embedBudgetMs and degrades to Path 3 keyword hits without stalling', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v28-vec-budget-'));
  const svc = new PartsMemoryService({
    memoryDir: tmpDir,
    configLoader: () => ({
      enabled: true,
      autoIngestOnSelectionFinalize: false,
      defaultTrustOnIngest: 'candidate',
      rerankSearchParts: false,
      maxVectorSpaces: 2,
      embedding: {
        provider: 'local-onnx',
        modelId: 'stub/embed',
        dimensions: 4,
        quantization: 'int8',
        device: 'cpu',
      },
      reranker: {
        provider: 'disabled',
        modelId: 'stub/rerank',
        topK: 8,
        device: 'cpu',
      },
      summarizer: { enabled: false, provider: 'deepseek', modelId: '' },
    }),
    transformersLoader: async () => ({
      env: {},
      async pipeline() {
        return async () => new Promise(() => {}); // intentionally hangs
      },
    }),
  });

  try {
    const store = svc.getStore();
    store.upsertSeriesVectorRef({
      series_id: '010525|0603ESDA',
      catalog_code: '010525',
      catalog_name: '静电和浪涌保护(TVS/ESD)',
      rep_lcsc_id: 'C316054',
      display_name: '0603ESDA-05N 5V ESD TVS 0603 单向',
      member_count: 1,
    });

    const t0 = Date.now();
    const hits = await svc.searchVectorSeriesRefs({
      query: '0603ESDA 5V ESD TVS',
      catalog: 'tvs',
      limit: 5,
      embedBudgetMs: 80,
    });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(1500);
    expect(hits.length).toBe(1);
    expect(hits[0].rep_lcsc_id).toBe('C316054');
    expect(hits[0].mode).toBe('lite_rerank');
  } finally {
    svc.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore windows handle cleanup
    }
  }
});

test('/api/parts/query reuses first-pass vecRefs on local SQL miss instead of calling searchVectorSeriesRefs twice', async () => {
  const prevMemDir = process.env.EDA_MEMORY_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v28-query-reuse-'));
  process.env.EDA_MEMORY_DIR = tmpDir;
  resetPartsMemoryService();
  resetLcscCatalogStore();
  clearPartDetailCache();

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('wmsc.lcsc.com')) {
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productCode: 'C316054',
            productModel: '0603ESDA-05N',
            brandNameEn: 'TECH PUBLIC',
            encapStandard: '0603',
            stockNumber: 50000,
            paramVOList: [{ paramName: '反向截止电压(Vrwm)', paramValue: '5V' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response('{}', { status: 404 });
  };

  try {
    const mem = getPartsMemoryService();
    let vecCalls = 0;
    const origSearch = mem.searchVectorSeriesRefs.bind(mem);
    mem.searchVectorSeriesRefs = async (input) => {
      vecCalls += 1;
      return [
        {
          series_id: '010525|0603ESDA',
          catalog_code: '010525',
          catalog_name: '静电和浪涌保护(TVS/ESD)',
          rep_lcsc_id: 'C316054',
          display_name: '0603ESDA-05N',
          member_count: 1,
          score: 0.88,
          mode: 'text_vec',
        },
      ];
    };

    let responseStatus = 0;
    let responsePayload = null;
    const handled = await handlePartsSearchRoutes(
      {
        options: {},
        bridge: {
          getContext: () => ({ connected: false }),
          callEda: async () => null,
        },
      },
      {
        req: { method: 'POST' },
        urlPath: '/api/parts/query',
        readJsonBody: async () => ({
          catalog: 'tvs',
          query: '5V ESD TVS 0603 单向',
          in_stock_only: true,
          basic_only: true,
          limit: 10,
        }),
        sendJson: (status, payload) => {
          responseStatus = status;
          responsePayload = payload;
        },
      },
    );

    mem.searchVectorSeriesRefs = origSearch;
    expect(handled).toBe(true);
    expect(responseStatus).toBe(200);
    expect(responsePayload?.ok).toBe(true);
    expect(responsePayload?.source).toBe('vector_seed_live_hydration');
    expect(responsePayload?.results?.[0]?.lcsc_id).toBe('C316054');
    expect(vecCalls).toBe(1);
  } finally {
    globalThis.fetch = origFetch;
    clearPartDetailCache();
    resetPartsMemoryService();
    resetLcscCatalogStore();
    if (prevMemDir === undefined) delete process.env.EDA_MEMORY_DIR;
    else process.env.EDA_MEMORY_DIR = prevMemDir;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

test('query_parts_catalog extension handler uses 45000ms timeout aligned with search_parts', () => {
  const src = fs.readFileSync(
    path.resolve(__dirname, '..', '..', 'agent-assets', 'extensions', 'eda-tools', 'handlers', 'partsKnowledge.ts'),
    'utf8',
  );
  const idx = src.indexOf('export async function executeQueryPartsCatalog');
  expect(idx).toBeGreaterThan(-1);
  const snippet = src.slice(idx, idx + 900);
  expect(snippet).toContain('"/api/parts/query"');
  expect(snippet).toContain('45000');
  expect(snippet).not.toContain('20000');
});
