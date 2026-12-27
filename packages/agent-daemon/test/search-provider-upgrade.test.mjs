import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  clearToolsConfigCache,
  resolveProviderApiKey,
  sanitizeToolsConfig,
  writeToolsConfig,
} from '../dist/tools/toolsConfig.js';
import {
  clearSearchProviderCooldowns,
  fetchPageWithJinaReader,
  fetchWebPage,
  isAuthoritativeHardwareHost,
  isChineseOrModuleQuery,
  isContentFarmHost,
  isLoginWallHost,
  rerankHardwareSearchResults,
  shouldContinueAfterBingOnEnglishQuery,
  unifiedWebSearch,
} from '../dist/tools/searchProvider.js';
import {
  buildOfficialDirectPdfCandidates,
  discoverOfficialPdfViaWebSearch,
  extractPdfLinksFromHtml,
  rankSearchedPdfCandidates,
} from '../dist/tools/partsService.js';

async function withIsolatedPiHome(fn) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-search-upgrade-'));
  const prevEnv = {
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
    SERPER_API_KEY: process.env.SERPER_API_KEY,
    BOCHA_API_KEY: process.env.BOCHA_API_KEY,
    ZHIPU_API_KEY: process.env.ZHIPU_API_KEY,
    ZAI_API_KEY: process.env.ZAI_API_KEY,
    TAVILY_API_KEY: process.env.TAVILY_API_KEY,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    SEARXNG_URL: process.env.SEARXNG_URL,
    JINA_API_KEY: process.env.JINA_API_KEY,
    EDA_SEARCH_PROVIDER: process.env.EDA_SEARCH_PROVIDER,
  };
  process.env.PI_CODING_AGENT_DIR = tmpDir;
  for (const k of Object.keys(prevEnv)) {
    if (k !== 'PI_CODING_AGENT_DIR') delete process.env[k];
  }
  clearToolsConfigCache();
  clearSearchProviderCooldowns();

  try {
    return await fn(tmpDir);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearToolsConfigCache();
    clearSearchProviderCooldowns();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

test('sanitizeToolsConfig preserves all new search fields and enforces defaults', () => {
  const empty = sanitizeToolsConfig({});
  assert.equal(empty.search.provider, 'auto');
  assert.equal(empty.search.jinaReaderEnabled, true);
  assert.equal(empty.search.zhipuSearchEngine, 'search_pro');
  assert.equal(empty.search.geminiBaseUrl, undefined);
  assert.equal(empty.search.geminiModel, undefined);

  const full = sanitizeToolsConfig({
    search: {
      provider: 'gemini_grounding',
      geminiApiKey: '  gm-key-123  ',
      geminiBaseUrl: '  https://relay.example.com/google///  ',
      geminiModel: '  gemini-2.5-pro  ',
      serperApiKey: '  serp-456 ',
      bochaApiKey: '  bocha-789 ',
      zhipuApiKey: '  zp-000 ',
      zhipuSearchEngine: 'search_std',
      tavilyApiKey: ' tv-1 ',
      deepseekApiKey: ' ds-2 ',
      searxngUrl: ' https://sx.example.com ',
      jinaReaderEnabled: false,
      jinaApiKey: ' jina-secret ',
    },
  });

  assert.equal(full.search.provider, 'gemini_grounding');
  assert.equal(full.search.geminiApiKey, 'gm-key-123');
  assert.equal(full.search.geminiBaseUrl, 'https://relay.example.com/google');
  assert.equal(full.search.geminiModel, 'gemini-2.5-pro');
  assert.equal(full.search.serperApiKey, 'serp-456');
  assert.equal(full.search.bochaApiKey, 'bocha-789');
  assert.equal(full.search.zhipuApiKey, 'zp-000');
  assert.equal(full.search.zhipuSearchEngine, 'search_std');
  assert.equal(full.search.tavilyApiKey, 'tv-1');
  assert.equal(full.search.deepseekApiKey, 'ds-2');
  assert.equal(full.search.searxngUrl, 'https://sx.example.com');
  assert.equal(full.search.jinaReaderEnabled, false);
  assert.equal(full.search.jinaApiKey, 'jina-secret');

  for (const prov of ['serper', 'bocha', 'zhipu', 'gemini_grounding', 'tavily', 'deepseek', 'searxng', 'bing', 'sogou', 'duckduckgo', 'baidu']) {
    assert.equal(sanitizeToolsConfig({ search: { provider: prov } }).search.provider, prov);
  }
  assert.equal(sanitizeToolsConfig({ search: { provider: 'nonexistent' } }).search.provider, 'auto');
  assert.equal(sanitizeToolsConfig({ search: { zhipuSearchEngine: 'invalid' } }).search.zhipuSearchEngine, 'search_pro');
  assert.equal(sanitizeToolsConfig({ search: { jinaReaderEnabled: 'false' } }).search.jinaReaderEnabled, true);
});

test('resolveProviderApiKey resolves google and gemini via GEMINI_API_KEY and GOOGLE_API_KEY', async () => {
  await withIsolatedPiHome(async () => {
    process.env.GOOGLE_API_KEY = 'google-env-key';
    assert.equal(resolveProviderApiKey('google'), 'google-env-key');
    assert.equal(resolveProviderApiKey('gemini'), 'google-env-key');

    process.env.GEMINI_API_KEY = 'gemini-env-key';
    assert.equal(resolveProviderApiKey('google'), 'gemini-env-key');
    assert.equal(resolveProviderApiKey('gemini'), 'gemini-env-key');
  });
});

test('gemini_grounding uses x-goog-api-key header, strips inherited /v1beta/openai, and parses chunks + supports + synthesized_summary', async () => {
  await withIsolatedPiHome(async (piHome) => {
    await fs.writeFile(
      path.join(piHome, 'models.json'),
      JSON.stringify({
        providers: {
          google: {
            apiKey: 'gm-secret-xyz',
            baseUrl: 'https://gemini-proxy.example.com/v1beta/openai/',
          },
        },
      }),
      'utf8',
    );

    const origFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedHeaders = null;
    let capturedBody = null;

    const longSupportA =
      'TPS61023 is a synchronous boost converter with 0.5V to 5.5V input voltage range, 3.7A valley switch current limit, ' +
      'and 2.2V to 5.5V output voltage range in a 1.2mm x 1.6mm SOT563 package. '.repeat(3);

    globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = init?.headers ?? {};
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'TPS61023 is a 3.7A synchronous boost converter from TI.' },
                  { text: 'Pinout: 1=SW, 2=GND, 3=FB, 4=EN, 5=VOUT, 6=VIN.' },
                ],
              },
              groundingMetadata: {
                groundingChunks: [
                  { web: { uri: 'https://www.ti.com/lit/ds/symlink/tps61023.pdf', title: 'TPS61023 Datasheet' } },
                  { web: { uri: 'https://www.lcsc.com/product-detail/TPS61023.html', title: 'LCSC TPS61023' } },
                ],
                groundingSupports: [
                  { segment: { text: longSupportA }, groundingChunkIndices: [0] },
                  { segment: { text: 'Pinout: 1=SW, 2=GND, 3=FB, 4=EN, 5=VOUT, 6=VIN.' }, groundingChunkIndices: [0, 1] },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      const res = await unifiedWebSearch({
        query: 'TPS61023 pinout and current limit',
        engines: ['gemini_grounding'],
        limit: 5,
      });

      assert.equal(res.ok, true);
      assert.equal(res.provider_used, 'gemini_grounding');
      assert.equal(
        capturedUrl,
        'https://gemini-proxy.example.com/v1beta/models/gemini-2.5-flash:generateContent',
      );
      assert.ok(!capturedUrl.includes('gm-secret-xyz'), 'API key must never appear in URL query string');
      assert.equal(capturedHeaders['x-goog-api-key'], 'gm-secret-xyz');
      assert.deepEqual(capturedBody.tools, [{ googleSearch: {} }]);
      assert.match(res.synthesized_summary ?? '', /TPS61023 is a 3\.7A synchronous boost converter/);
      assert.equal(res.results.length, 2);
      assert.equal(res.results[0].url, 'https://www.ti.com/lit/ds/symlink/tps61023.pdf');
      assert.ok(res.results[0].snippet.length > 360, 'Rich groundingSupports snippet (>360 chars) must be preserved');
      assert.match(res.results[0].snippet, /Pinout: 1=SW/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('gemini_grounding treats non-empty synthesized_summary with empty groundingChunks as ok=true and trips cooldown on 403', async () => {
  await withIsolatedPiHome(async () => {
    process.env.GEMINI_API_KEY = 'gm-summary-only-key';
    const origFetch = globalThis.fetch;
    let calls = 0;

    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: { parts: [{ text: 'CH224K supports USB PD 5V/9V/12V/15V/20V via CFG1/CFG2/CFG3.' }] },
                groundingMetadata: { groundingChunks: [] },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('Forbidden', { status: 403 });
    };

    try {
      const okRes = await unifiedWebSearch({
        query: 'CH224K CFG resistor table',
        engines: ['gemini_grounding'],
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.provider_used, 'gemini_grounding');
      assert.match(okRes.synthesized_summary ?? '', /CH224K supports USB PD/);

      const fail1 = await unifiedWebSearch({
        query: 'CH224K pinout',
        engines: ['gemini_grounding'],
      });
      assert.equal(fail1.ok, false);
      assert.equal(calls, 2);

      // Next call must hit cooldown without issuing another network request
      const fail2 = await unifiedWebSearch({
        query: 'CH224K pinout again',
        engines: ['gemini_grounding'],
      });
      assert.equal(fail2.ok, false);
      assert.equal(calls, 2, 'Should skip network call during cooldown');
      assert.match(fail2.tried?.[0]?.reason ?? '', /已熔断跳过/);
      assert.ok(!(fail2.tried?.[0]?.reason ?? '').includes('gm-summary-only-key'));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('serper maps organic, answerBox, knowledgeGraph and localizes gl/hl for EN vs CJK', async () => {
  await withIsolatedPiHome(async () => {
    process.env.SERPER_API_KEY = 'serp-secret-1';
    const origFetch = globalThis.fetch;
    const seenBodies = [];
    let seenKey = '';

    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://google.serper.dev/search');
      seenKey = init?.headers?.['X-API-KEY'] ?? '';
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          answerBox: {
            title: 'INA226 Specs',
            answer: '36V bidirectional current/power monitor',
            snippet: 'I2C interface, 16-bit ADC, 0.1% gain error max',
          },
          knowledgeGraph: {
            title: 'Texas Instruments INA226',
            description: 'High-Side or Low-Side Measurement, Bi-Directional Current and Power Monitor',
          },
          organic: [
            {
              title: 'INA226 Datasheet - TI',
              link: 'https://www.ti.com/lit/ds/symlink/ina226.pdf',
              snippet: 'The INA226 is a current shunt and power monitor with an I2C- or SMBUS-compatible interface.',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      const enRes = await unifiedWebSearch({
        query: 'INA226 datasheet pdf',
        engines: ['serper'],
        limit: 5,
      });
      assert.equal(enRes.ok, true);
      assert.equal(seenKey, 'serp-secret-1');
      assert.equal(seenBodies[0].gl, 'us');
      assert.equal(seenBodies[0].hl, 'en');
      assert.equal(enRes.results[0].source, 'serper');
      assert.match(enRes.results[0].snippet, /36V bidirectional/);

      await unifiedWebSearch({
        query: '微雪 0.96寸 OLED 引脚',
        engines: ['serper'],
        limit: 5,
      });
      assert.equal(seenBodies[1].gl, 'cn');
      assert.equal(seenBodies[1].hl, 'zh-cn');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('bocha parses both nested data.webPages.value and flat value shapes and preserves rich >360 char snippets', async () => {
  await withIsolatedPiHome(async () => {
    process.env.BOCHA_API_KEY = 'bocha-secret-key';
    const origFetch = globalThis.fetch;
    const richPinoutSpec =
      '微雪 0.96inch OLED Module (B) 引脚定义与机械尺寸详情：' +
      '1-VCC(3.3V/5V供电), 2-GND(地), 3-DIN(MOSI数据输入), 4-CLK(SCLK时钟), 5-CS(片选低有效), 6-DC(数据/命令选择), 7-RST(复位低有效)。' +
      '驱动芯片 SSD1306，分辨率 128x64，通信接口支持 4线SPI / 3线SPI / I2C（通过板载 BS0/BS1 0欧姆电阻切换）。' +
      'PCB 外形尺寸 33.0mm x 33.5mm，有效显示区 21.744mm x 10.864mm，定位孔 M2 x 4（孔距 28.0mm x 28.5mm），排针间距 2.54mm 7Pin 直插/弯针可选。' +
      '工作温度 -30°C ~ +70°C，逻辑电平兼容 3.3V/5V，自带 LDO 稳压与电平转换电路。';
    assert.ok(richPinoutSpec.length > 360 && richPinoutSpec.length < 900);

    let mode = 'nested';
    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://api.bochaai.com/v1/web-search');
      assert.equal(init?.headers?.Authorization, 'Bearer bocha-secret-key');
      const body = JSON.parse(String(init?.body ?? '{}'));
      assert.equal(body.summary, true);
      if (mode === 'nested') {
        return new Response(
          JSON.stringify({
            code: 200,
            data: {
              webPages: {
                value: [
                  {
                    name: '0.96inch OLED Module - Waveshare Wiki',
                    url: 'https://www.waveshare.net/wiki/0.96inch_OLED_Module',
                    summary: richPinoutSpec,
                    snippet: 'short fallback snippet',
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          value: [
            {
              title: '淘宝 0.96寸 OLED 模块参数',
              url: 'https://item.taobao.com/item.htm?id=99999',
              summary: richPinoutSpec,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      const r1 = await unifiedWebSearch({ query: '微雪 0.96 OLED 引脚 尺寸', engines: ['bocha'] });
      assert.equal(r1.ok, true);
      assert.equal(r1.results[0].source, 'bocha');
      assert.ok(r1.results[0].snippet.length > 360, 'Nested Bocha rich summary must not be cut to 360 chars');
      assert.match(r1.results[0].snippet, /33\.0mm x 33\.5mm/);

      mode = 'flat';
      const r2 = await unifiedWebSearch({ query: '淘宝 0.96 OLED 模块', engines: ['bocha'] });
      assert.equal(r2.ok, true);
      assert.equal(r2.results[0].source, 'bocha');
      assert.ok(r2.results[0].snippet.length > 360, 'Flat Bocha rich summary must not be cut to 360 chars');
      assert.match(r2.results[0].snippet, /2\.54mm 7Pin/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('zhipu auto-falls back from search_pro to search_std on HTTP 403/429 and preserves rich content', async () => {
  await withIsolatedPiHome(async () => {
    process.env.ZHIPU_API_KEY = 'zhipu-key-999';
    const origFetch = globalThis.fetch;
    const requestedEngines = [];
    const longContent = '立创开源广场 ESP32-S3 扩展板资料：包含原理图、PCB封装、排针引脚定义与供电跳线说明。'.repeat(12);
    assert.ok(longContent.length > 360);

    globalThis.fetch = async (input, init) => {
      assert.equal(String(input), 'https://open.bigmodel.cn/api/paas/v4/web_search');
      assert.equal(init?.headers?.Authorization, 'Bearer zhipu-key-999');
      const body = JSON.parse(String(init?.body ?? '{}'));
      requestedEngines.push(body.search_engine);
      assert.equal(body.content_size, 'high');
      assert.ok(body.search_query.length <= 70);
      if (body.search_engine === 'search_pro') {
        return new Response(JSON.stringify({ error: { message: 'search_pro not enabled' } }), { status: 403 });
      }
      return new Response(
        JSON.stringify({
          result: [
            {
              title: 'ESP32-S3 开源板 - 立创开源硬件平台',
              link: 'https://oshwhub.com/demo/esp32-s3-board',
              content: longContent,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      const res = await unifiedWebSearch({
        query: '立创开源 ESP32-S3 核心板 排针 引脚 定义 尺寸 原理图 '.repeat(3),
        engines: ['zhipu'],
      });
      assert.equal(res.ok, true);
      assert.deepEqual(requestedEngines, ['search_pro', 'search_std']);
      assert.equal(res.results[0].source, 'zhipu');
      assert.ok(res.results[0].snippet.length > 360);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('intent-aware routing prefers Bocha for Chinese/module queries and Serper for English/datasheet queries', async () => {
  assert.equal(isChineseOrModuleQuery('微雪 屏幕 引脚', 'auto'), true);
  assert.equal(isChineseOrModuleQuery('SSD1306 breakout pinout', 'module'), true);
  assert.equal(isChineseOrModuleQuery('TPS61023 datasheet pdf', 'auto'), false);
  assert.equal(isChineseOrModuleQuery('TPS61023 数据手册', 'datasheet'), false);

  await withIsolatedPiHome(async () => {
    process.env.BOCHA_API_KEY = 'bocha-route-key';
    process.env.SERPER_API_KEY = 'serper-route-key';
    const origFetch = globalThis.fetch;
    const hitHosts = [];

    globalThis.fetch = async (input) => {
      const url = String(input);
      hitHosts.push(new URL(url).hostname);
      if (url.includes('bochaai.com')) {
        return new Response(
          JSON.stringify({
            data: {
              webPages: {
                value: [
                  { name: '微雪模块 1', url: 'https://www.waveshare.net/wiki/Mod1', summary: 'Pin 1 VCC, Pin 2 GND' },
                  { name: '立创开源 2', url: 'https://oshwhub.com/demo/mod2', summary: '尺寸 25x30mm' },
                  { name: 'DFRobot 3', url: 'https://wiki.dfrobot.com.cn/mod3', summary: 'I2C 接口 0x3C' },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('serper.dev')) {
        return new Response(
          JSON.stringify({
            organic: [
              { title: 'TI TPS61023', link: 'https://www.ti.com/lit/ds/symlink/tps61023.pdf', snippet: 'Boost converter' },
              { title: 'TI Product', link: 'https://www.ti.com/product/TPS61023', snippet: 'TI official page' },
              { title: 'DigiKey', link: 'https://www.digikey.com/en/products/detail/ti/tps61023', snippet: 'Distributor' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    try {
      const zhRes = await unifiedWebSearch({ query: '微雪 1.3寸 OLED 模块 排针 尺寸', limit: 3 });
      assert.equal(zhRes.ok, true);
      assert.equal(zhRes.provider_used, 'bocha');
      assert.equal(hitHosts[0], 'api.bochaai.com');

      hitHosts.length = 0;
      const enRes = await unifiedWebSearch({ query: 'TPS61023 datasheet pdf', limit: 3 });
      assert.equal(enRes.ok, true);
      assert.equal(enRes.provider_used, 'serper');
      assert.equal(hitHosts[0], 'google.serper.dev');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('isLoginWallHost guards e-commerce & doc login walls in fetchWebPage without network calls', async () => {
  for (const blocked of [
    'https://item.taobao.com/item.htm?id=123456',
    'https://detail.tmall.com/item.htm?id=654321',
    'https://detail.1688.com/offer/777.html',
    'https://item.jd.com/10001234.html',
    'https://mobile.yangkeduo.com/goods.html?goods_id=1',
    'https://www.pinduoduo.com/home',
    'https://www.xiaohongshu.com/explore/abc',
    'https://wenku.baidu.com/view/12345.html',
    'https://www.docin.com/p-12345.html',
  ]) {
    assert.equal(isLoginWallHost(blocked), true, `Expected login wall for ${blocked}`);
  }
  for (const open of [
    'https://oshwhub.com/demo/project',
    'https://www.waveshare.net/wiki/ESP32-S3',
    'https://wiki.dfrobot.com.cn/SKU_DFR0001',
    'https://github.com/espressif/esp-idf',
  ]) {
    assert.equal(isLoginWallHost(open), false, `Expected open site for ${open}`);
  }

  const origFetch = globalThis.fetch;
  let fetchCalled = 0;
  globalThis.fetch = async () => {
    fetchCalled += 1;
    throw new Error('Must not issue network request for login-wall host');
  };

  try {
    const res = await fetchWebPage('https://item.taobao.com/item.htm?id=123456');
    assert.equal(res.ok, false);
    assert.equal(res.source, 'login-wall-guard');
    assert.match(res.error ?? '', /登录\/有访问限制/);
    assert.equal(fetchCalled, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('fetchPageWithJinaReader blocks private/login-wall/pdf URLs and serves as thin-shell fallback in fetchWebPage', async () => {
  await withIsolatedPiHome(async () => {
    const origFetch = globalThis.fetch;
    let jinaCalls = 0;
    let jinaAuth = '';

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith('https://r.jina.ai/')) {
        jinaCalls += 1;
        jinaAuth = init?.headers?.Authorization ?? '';
        assert.equal(init?.headers?.Accept, 'text/markdown');
        assert.equal(init?.headers?.['X-Return-Format'], 'markdown');
        return new Response(
          'Title: Waveshare 2.13inch e-Paper HAT\n\n# Specifications\n- Operating voltage: 3.3V/5V\n- Interface: 3-wire SPI, 4-wire SPI\n- Outline dimension: 65mm x 30.2mm\n' +
            'Pinout table: VCC=3.3V, GND=GND, DIN=MOSI, CLK=SCLK, CS=Chip Select, DC=Data/Command, RST=Reset, BUSY=Busy Output.\n'.repeat(4),
          { status: 200, headers: { 'Content-Type': 'text/markdown' } },
        );
      }
      // Direct fetch returns an ultra-thin SPA shell (< 250 chars)
      return new Response('<!doctype html><html><head><title>App</title></head><body><div id="app">Loading...</div></body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    };

    try {
      // Safety guards on Jina Reader
      assert.equal((await fetchPageWithJinaReader('http://127.0.0.1:8080/secret')).ok, false);
      assert.equal((await fetchPageWithJinaReader('https://item.taobao.com/item.htm?id=1')).source, 'login-wall-guard');
      assert.equal((await fetchPageWithJinaReader('https://www.ti.com/lit/ds/symlink/tps61023.pdf')).ok, false);
      assert.equal(jinaCalls, 0);

      // Configure jinaApiKey + jinaReaderEnabled=true (default)
      writeToolsConfig(sanitizeToolsConfig({ search: { jinaApiKey: 'jina-tok-77' } }));

      const fallbackRes = await fetchWebPage('https://spa-module.example.invalid/epaper', 3500);
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.source, 'jina-reader');
      assert.equal(fallbackRes.title, 'Waveshare 2.13inch e-Paper HAT');
      assert.equal(jinaAuth, 'Bearer jina-tok-77');
      assert.match(fallbackRes.content ?? '', /65mm x 30\.2mm/);
      assert.equal(jinaCalls, 1);

      // Disable jinaReaderEnabled -> should NOT invoke Jina Reader
      writeToolsConfig(sanitizeToolsConfig({ search: { jinaReaderEnabled: false } }));
      const noJinaRes = await fetchWebPage('https://spa-module.example.invalid/epaper', 3500);
      assert.equal(jinaCalls, 1, 'Jina Reader must not run when jinaReaderEnabled=false');
      assert.equal(noJinaRes.source, 'direct');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('rerankHardwareSearchResults boosts vendor/PDF/open-hardware sources over docin/wenku content farms', () => {
  assert.equal(isContentFarmHost('https://www.docin.com/p-123.html'), true);
  assert.equal(isContentFarmHost('https://wenku.baidu.com/view/abc.html'), true);
  assert.equal(isContentFarmHost('https://www.doc88.com/p-999.html'), true);
  assert.equal(isAuthoritativeHardwareHost('https://www.ti.com/lit/ds/symlink/tps61023.pdf'), true);
  assert.equal(isAuthoritativeHardwareHost('https://oshwhub.com/demo/board'), true);
  assert.equal(isAuthoritativeHardwareHost('https://www.waveshare.net/wiki/OLED'), true);

  const input = [
    { title: '豆丁网文档', url: 'https://www.docin.com/p-111.html', snippet: 'spam', source: 'bing' },
    { title: '普通博客', url: 'https://random-blog.example.com/post', snippet: 'blog', source: 'bing' },
    { title: '百度文库', url: 'https://wenku.baidu.com/view/222.html', snippet: 'spam2', source: 'bing' },
    { title: '立创开源项目', url: 'https://oshwhub.com/demo/tps61023', snippet: 'open hardware', source: 'bing' },
    { title: 'TI 官方手册', url: 'https://www.ti.com/lit/ds/symlink/tps61023.pdf', snippet: 'pdf', source: 'bing' },
    { title: '某PDF镜像', url: 'https://mirror.example.org/tps61023.pdf', snippet: 'mirror pdf', source: 'bing' },
  ];

  const ranked = rerankHardwareSearchResults(input);
  assert.equal(ranked[0].url, 'https://www.ti.com/lit/ds/symlink/tps61023.pdf');
  assert.equal(ranked[1].url, 'https://oshwhub.com/demo/tps61023');
  assert.equal(ranked[2].url, 'https://mirror.example.org/tps61023.pdf');
  assert.equal(ranked[3].url, 'https://random-blog.example.com/post');
  // Content farms pushed to the very bottom in stable order
  assert.equal(ranked[4].url, 'https://www.docin.com/p-111.html');
  assert.equal(ranked[5].url, 'https://wenku.baidu.com/view/222.html');

  // English Bing anti-choke: all low-quality/content-farm hits should NOT early-break
  assert.equal(
    shouldContinueAfterBingOnEnglishQuery([
      { title: '豆丁', url: 'https://www.docin.com/p-1.html', snippet: 'x', source: 'bing' },
      { title: '文库', url: 'https://wenku.baidu.com/view/2.html', snippet: 'y', source: 'bing' },
      { title: '杂站', url: 'https://spam.example.cn/3', snippet: 'z', source: 'bing' },
    ]),
    true,
  );
  // As soon as an authoritative hardware hit or PDF is present, allow normal stop
  assert.equal(
    shouldContinueAfterBingOnEnglishQuery([
      { title: '豆丁', url: 'https://www.docin.com/p-1.html', snippet: 'x', source: 'bing' },
      { title: 'TI', url: 'https://www.ti.com/product/TPS61023', snippet: 'y', source: 'bing' },
    ]),
    false,
  );
});

test('partsService expands TRUSTED_VENDOR_DOMAINS and buildOfficialDirectPdfCandidates with strict brand guards', () => {
  const ranked = rankSearchedPdfCandidates([
    { url: 'https://www.mouser.com/datasheet/2/3Peak_TP5551.pdf' },
    { url: 'https://www.3peak.com/uploads/TP5551.pdf' },
    { url: 'https://www.waveshare.net/w/upload/oled.pdf' },
    { url: 'https://www.southchip.com/files/SC8905.pdf' },
  ]);
  assert.equal(ranked[0].vendor, '3PEAK');
  assert.equal(ranked[0].score, 10);
  assert.equal(ranked[1].vendor, 'Southchip');
  assert.equal(ranked[1].score, 10);
  assert.equal(ranked[2].vendor, 'Waveshare');
  assert.equal(ranked[2].score, 7);
  assert.equal(ranked[3].score, 0);

  // Deterministic patterns for WCH / GigaDevice / SGMICRO / Richtek / MPS
  assert.ok(buildOfficialDirectPdfCandidates('CH340G', 'WCH').some((c) => c.vendor === 'WCH' && c.url.includes('CH340DS1.PDF')));
  assert.ok(buildOfficialDirectPdfCandidates('CH32V003F4P6', '').some((c) => c.vendor === 'WCH' && c.url.includes('CH32V003DS0.PDF')));
  assert.ok(buildOfficialDirectPdfCandidates('GD32F103C8T6', 'GigaDevice').some((c) => c.vendor === 'GigaDevice'));
  assert.ok(buildOfficialDirectPdfCandidates('SGM2019-3.3YN5G/TR', 'SGMICRO').some((c) => c.vendor === 'SGMICRO' && c.url.includes('SGM2019.pdf')));
  assert.ok(buildOfficialDirectPdfCandidates('RT9013-33GB', 'Richtek').some((c) => c.vendor === 'Richtek' && c.url.includes('RT9013')));
  assert.ok(buildOfficialDirectPdfCandidates('MP1584EN-LF-Z', 'MPS').some((c) => c.vendor === 'MPS' && c.url.includes('MP1584')));

  // Strict brand conflict guards & resistor exclusion
  assert.equal(buildOfficialDirectPdfCandidates('CH340G', 'TI').some((c) => c.vendor === 'WCH'), false);
  assert.equal(buildOfficialDirectPdfCandidates('GD32F103C8T6', 'ST').some((c) => c.vendor === 'GigaDevice'), false);
  assert.equal(buildOfficialDirectPdfCandidates('SGM2019-3.3', 'TI').some((c) => c.vendor === 'SGMICRO'), false);
  assert.equal(buildOfficialDirectPdfCandidates('RT0603FRE0710KL', 'Yageo').some((c) => c.vendor === 'Richtek'), false);
  assert.equal(buildOfficialDirectPdfCandidates('RT9013-33GB', 'Yageo').some((c) => c.vendor === 'Richtek'), false);
  assert.equal(buildOfficialDirectPdfCandidates('MP1584EN', 'TI').some((c) => c.vendor === 'MPS'), false);
});

test('extractPdfLinksFromHtml parses relative/raw PDFs, ranks MPN datasheet highest, and blocks bot-gated/login-wall hosts', () => {
  const html = `
    <html><body>
      <a href="https://www.mouser.com/datasheet/SGM2019.pdf">Mouser Blocked</a>
      <a href="https://www.docin.com/SGM2019.pdf">Docin Blocked</a>
      <a href="/docs/company-brochure-2025.pdf">Company Brochure</a>
      <a href="../uploads/soft/SGM2019.pdf">Download SGM2019 Datasheet PDF</a>
      <script>var spec = "https://datasheet.lcsc.com/lcsc/SGM2019-3.3_C12345.pdf";</script>
    </body></html>
  `;
  const links = extractPdfLinksFromHtml(html, 'https://www.sg-micro.com/product/SGM2019.html', 'SGM2019-3.3YN5G');
  assert.equal(links.length, 3);
  assert.equal(links[0], 'https://www.sg-micro.com/uploads/soft/SGM2019.pdf');
  assert.ok(links.includes('https://datasheet.lcsc.com/lcsc/SGM2019-3.3_C12345.pdf'));
  assert.ok(!links.some((u) => u.includes('mouser.com') || u.includes('docin.com')));
});

test('discoverOfficialPdfViaWebSearch performs 1-hop HTML-to-PDF extraction on trusted open hardware pages while skipping bot-gated/login-wall pages', async () => {
  await withIsolatedPiHome(async () => {
    process.env.SERPER_API_KEY = 'serp-onehop-key';
    const origFetch = globalThis.fetch;
    const fetchedUrls = [];

    globalThis.fetch = async (input) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('google.serper.dev')) {
        return new Response(
          JSON.stringify({
            organic: [
              { title: 'Mouser Page', link: 'https://www.mouser.com/ProductDetail/SC8905', snippet: 'Blocked distributor' },
              { title: 'Taobao Listing', link: 'https://item.taobao.com/item.htm?id=555', snippet: 'Login wall' },
              { title: 'Waveshare Wiki SC8905', link: 'https://www.waveshare.net/wiki/SC8905_Module', snippet: 'Open hardware wiki' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url === 'https://www.waveshare.net/wiki/SC8905_Module') {
        return new Response(
          '<html><body><a href="/w/upload/SC8905_Datasheet_V1.2.pdf">SC8905 Datasheet</a></body></html>',
          { status: 200, headers: { 'Content-Type': 'text/html' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    try {
      const candidates = await discoverOfficialPdfViaWebSearch('SC8905QDER');
      assert.ok(
        candidates.some((c) => c.url === 'https://www.waveshare.net/w/upload/SC8905_Datasheet_V1.2.pdf'),
        `Expected extracted 1-hop PDF, got: ${JSON.stringify(candidates)}`,
      );
      assert.ok(!fetchedUrls.some((u) => u.includes('mouser.com')), 'Must never fetch bot-gated distributor HTML');
      assert.ok(!fetchedUrls.some((u) => u.includes('taobao.com')), 'Must never fetch login-wall HTML');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('enabledEngines strictly enforces user drag priority and disables unlisted engines, plus bypass_cooldown resets cooldown', async () => {
  await withIsolatedPiHome(async () => {
    const origFetch = globalThis.fetch;
    const calledProviders = [];

    globalThis.fetch = async (input) => {
      const url = String(input);
      if (url.includes('api.bochaai.com')) {
        calledProviders.push('bocha');
        return new Response(
          JSON.stringify({
            value: [
              { name: 'Bocha Hit 1', url: 'https://oshwhub.com/a', summary: 'Pinout VCC GND SDA SCL 2.54mm' },
              { name: 'Bocha Hit 2', url: 'https://waveshare.net/b', summary: '3.3V module specs' },
              { name: 'Bocha Hit 3', url: 'https://github.com/c', summary: 'Driver repo' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('google.serper.dev')) {
        calledProviders.push('serper');
        return new Response('unauthorized', { status: 403 });
      }
      if (url.includes('api.deepseek.com')) {
        calledProviders.push('deepseek');
        return new Response('payment required', { status: 402 });
      }
      return new Response('not found', { status: 404 });
    };

    try {
      // Configure keys for serper, bocha, deepseek — but ONLY enable ['bocha'] (deepseek & serper are disabled!)
      writeToolsConfig(
        sanitizeToolsConfig({
          search: {
            provider: 'auto',
            enabledEngines: ['bocha'],
            serperApiKey: 'serp-disabled-key',
            bochaApiKey: 'bocha-enabled-key',
            deepseekApiKey: 'ds-disabled-key',
          },
        }),
      );

      const res = await unifiedWebSearch({ query: 'TPS61023 datasheet pdf', limit: 3 });
      assert.equal(res.ok, true);
      assert.equal(res.provider_used, 'bocha');
      assert.deepEqual(calledProviders, ['bocha']);

      // Empty enabledEngines returns clear Chinese error without hitting any network
      writeToolsConfig(
        sanitizeToolsConfig({
          search: {
            provider: 'auto',
            enabledEngines: [],
            serperApiKey: 'serp-disabled-key',
            bochaApiKey: 'bocha-enabled-key',
          },
        }),
      );
      const emptyRes = await unifiedWebSearch({ query: 'TPS61023', limit: 3 });
      assert.equal(emptyRes.ok, false);
      assert.match(emptyRes.error ?? '', /未启用任何搜索引擎/);

      // Trip serper 403 cooldown, then verify bypass_cooldown retries fresh instead of returning cooldown skip
      const firstFail = await unifiedWebSearch({ query: 'TPS61023', engines: ['serper'], limit: 3 });
      assert.equal(firstFail.ok, false);
      const cooled = await unifiedWebSearch({ query: 'TPS61023', engines: ['serper'], limit: 3 });
      assert.match(cooled.tried?.[0]?.reason ?? '', /已熔断跳过/);
      const bypassed = await unifiedWebSearch({
        query: 'TPS61023',
        engines: ['serper'],
        limit: 3,
        bypass_cooldown: true,
      });
      assert.doesNotMatch(bypassed.tried?.[0]?.reason ?? '', /已熔断跳过/);
      assert.equal(calledProviders.filter((p) => p === 'serper').length, 2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

test('gemini_grounding uses minimal thinkingConfig for Gemini 3+/4+ (and skips thought parts) with HTTP 400 fallback', async () => {
  await withIsolatedPiHome(async () => {
    const origFetch = globalThis.fetch;
    const seenBodies = [];
    let attempt = 0;

    globalThis.fetch = async (_input, init) => {
      attempt += 1;
      seenBodies.push(JSON.parse(String(init?.body ?? '{}')));
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'thinkingConfig not supported' } }), { status: 400 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'internal reasoning should be filtered out', thought: true },
                  { text: '0.96寸 OLED I2C 引脚为 GND/VCC/SCL/SDA，尺寸 27.3x27.8mm。' },
                ],
              },
              groundingMetadata: {
                groundingChunks: [{ web: { uri: 'https://wiki.example.cn/oled', title: 'OLED 规格' } }],
                groundingSupports: [
                  { segment: { text: '0.96寸 OLED I2C 引脚为 GND/VCC/SCL/SDA。' }, groundingChunkIndices: [0] },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    try {
      writeToolsConfig(
        sanitizeToolsConfig({
          search: {
            enabledEngines: ['gemini_grounding'],
            geminiApiKey: 'AIzaTestThinkingKey',
            geminiModel: 'gemini-4-helium',
          },
        }),
      );

      const res = await unifiedWebSearch({
        query: '0.96寸 OLED I2C 模块 引脚定义 尺寸',
        limit: 3,
        bypass_cooldown: true,
      });
      assert.equal(res.ok, true);
      assert.equal(seenBodies.length, 2);
      assert.deepEqual(seenBodies[0].generationConfig.thinkingConfig, { thinkingLevel: 'minimal' });
      assert.equal(seenBodies[1].generationConfig.thinkingConfig, undefined);
      assert.equal(seenBodies[1].generationConfig.maxOutputTokens, 4096);
      assert.doesNotMatch(res.synthesized_summary ?? '', /internal reasoning/);
      assert.match(res.synthesized_summary ?? '', /GND\/VCC\/SCL\/SDA/);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
