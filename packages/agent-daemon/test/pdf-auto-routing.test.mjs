import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { slicePdfPages, renderPdfPagesToPng } from '../dist/tools/pdfPageUtils.js';
import {
  clearToolsConfigCache,
  resolveModelModalities,
} from '../dist/tools/toolsConfig.js';
import {
  analyzeImageWithVision,
  hasUnexpandedMistralTableRefs,
  ocrDatasheetPages,
  renderMistralOcrPageMarkdown,
} from '../dist/tools/ocrVisionService.js';
import {
  deriveExplicitPdfUrlFileKey,
  detectNonPdfExplicitUrl,
  fetchDatasheet,
} from '../dist/tools/partsService.js';

async function createMultiPageTestPdf(dir, pageCount = 5) {
  const doc = await PDFDocument.create();
  for (let i = 1; i <= pageCount; i++) {
    const p = doc.addPage([400, 300]);
    p.drawText(`Datasheet Page ${i}`, { x: 40, y: 240, size: 18 });
  }
  const pdfPath = path.join(dir, 'sample.pdf');
  fs.writeFileSync(pdfPath, await doc.save());
  return pdfPath;
}

test('slicePdfPages extracts only requested pages into a compact valid PDF', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pdf-slice-'));
  try {
    const pdfPath = await createMultiPageTestPdf(tmpDir, 6);
    const res = await slicePdfPages(pdfPath, [2, 5]);
    assert.equal(res.totalPages, 6);
    assert.deepEqual(res.extractedPages, [2, 5]);

    const reloaded = await PDFDocument.load(res.bytes);
    assert.equal(reloaded.getPageCount(), 2, 'sliced PDF must contain exactly 2 pages');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('renderPdfPagesToPng renders requested pages into valid white-bg PNGs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pdf-png-'));
  try {
    const pdfPath = await createMultiPageTestPdf(tmpDir, 4);
    const res = await renderPdfPagesToPng(pdfPath, [1, 3], { scale: 1.5 });
    assert.equal(res.totalPages, 4);
    assert.equal(res.pages.length, 2);
    assert.equal(res.pages[0].page, 1);
    assert.equal(res.pages[1].page, 3);

    const pngHeader = Buffer.from(res.pages[0].pngBase64, 'base64').subarray(0, 8);
    assert.deepEqual(
      Array.from(pngHeader),
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      'output must be a real PNG image',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('analyzeImageWithVision auto-routes native PDF slice vs rendered PNG pages by model capability', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-vision-route-'));
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  const origFetch = globalThis.fetch;

  try {
    const pdfPath = await createMultiPageTestPdf(tmpDir, 5);
    const piHome = path.join(tmpDir, 'pi-home');
    fs.mkdirSync(piHome, { recursive: true });
    fs.writeFileSync(
      path.join(piHome, 'models-dev-cache.json'),
      JSON.stringify({
        mistral: {
          id: 'mistral',
          models: {
            'mistral-large-4': {
              id: 'mistral-large-4',
              modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
            },
          },
        },
        minimax: {
          id: 'minimax',
          models: {
            'MiniMax-M4': {
              id: 'MiniMax-M4',
              modalities: { input: ['text', 'image'], output: ['text'] },
            },
          },
        },
      }),
    );

    process.env.PI_CODING_AGENT_DIR = piHome;
    clearToolsConfigCache();

    // Sanity check modality resolver
    assert.equal(resolveModelModalities('mistral', 'mistral-large-4').supportsPdf, true);
    assert.equal(resolveModelModalities('minimax', 'MiniMax-M4').supportsPdf, false);
    assert.equal(resolveModelModalities('minimax', 'MiniMax-M4').supportsVision, true);

    const capturedBodies = [];
    globalThis.fetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response(
        JSON.stringify({
          model: 'mock-model',
          choices: [{ message: { content: 'Pin 1 is VCC' } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    // Case 1: Native PDF model (mistral-large-4) -> must send sliced 2-page PDF as type:"file"
    fs.writeFileSync(
      path.join(piHome, 'tools-config.json'),
      JSON.stringify({
        search: { provider: 'auto' },
        vision: {
          enabled: true,
          provider: 'mistral',
          modelId: 'mistral-large-4',
          baseUrl: 'https://api.mistral.ai/v1',
          apiKey: 'test-key',
        },
        ocr: { enabled: false, provider: 'mistral', modelId: 'mistral-ocr-4-1', autoFallbackScanned: true },
      }),
    );
    clearToolsConfigCache();

    const r1 = await analyzeImageWithVision({
      pdf_path: pdfPath,
      pages: '2,4',
      prompt: 'Check pinout',
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.transport, 'native_pdf_slice');
    assert.deepEqual(r1.pages_analyzed, [2, 4]);
    const parts1 = capturedBodies[0].messages[0].content;
    const filePart = parts1.find((p) => p.type === 'file');
    assert.ok(filePart, 'native PDF model must receive type:"file"');
    const sentPdfBytes = Buffer.from(
      filePart.file.file_data.replace(/^data:application\/pdf;base64,/, ''),
      'base64',
    );
    assert.equal((await PDFDocument.load(sentPdfBytes)).getPageCount(), 2);

    // Case 2: Vision-only model (MiniMax-M4) -> must send 2 rendered PNGs as type:"image_url"
    fs.writeFileSync(
      path.join(piHome, 'tools-config.json'),
      JSON.stringify({
        search: { provider: 'auto' },
        vision: {
          enabled: true,
          provider: 'minimax',
          modelId: 'MiniMax-M4',
          baseUrl: 'https://api.minimax.chat/v1',
          apiKey: 'test-key',
        },
        ocr: { enabled: false, provider: 'mistral', modelId: 'mistral-ocr-4-1', autoFallbackScanned: true },
      }),
    );
    clearToolsConfigCache();

    const r2 = await analyzeImageWithVision({
      pdf_path: pdfPath,
      pages: '2,4',
      prompt: 'Check pinout',
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.transport, 'rendered_png_pages');
    assert.deepEqual(r2.pages_analyzed, [2, 4]);
    const parts2 = capturedBodies[1].messages[0].content;
    const imgParts = parts2.filter((p) => p.type === 'image_url');
    assert.equal(imgParts.length, 2, 'vision-only model must receive 2 rendered PNG image_url blocks');
    assert.ok(imgParts[0].image_url.url.startsWith('data:image/png;base64,'));
  } finally {
    globalThis.fetch = origFetch;
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    clearToolsConfigCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Mistral OCR inlines page.tables, replaces unpersisted img links, and bypasses legacy broken caches', async () => {
  // Unit check of renderMistralOcrPageMarkdown
  const rendered = renderMistralOcrPageMarkdown({
    index: 10,
    markdown: [
      '## 6.2 Pin Attributes',
      'Table 6-1',
      '[tbl-0.md](tbl-0.md)',
      'Table 6-2',
      '[tbl-1.md](tbl-1.md)',
      '![img-0.jpeg](img-0.jpeg)',
    ].join('\n\n'),
    tables: [
      { id: 'tbl-0.md', content: '| IO | Type |\n|---|---|\n| SDIO | Standard |' },
      { id: 'tbl-1.md', content: '| Pin | Name |\n|---|---|\n| 32 | VCORE |\n| 38 | NRST |' },
      { id: 'tbl-extra.md', content: '| Extra | Note |\n|---|---|\n| 1 | Appended |' },
    ],
  });
  assert.equal(hasUnexpandedMistralTableRefs(rendered), false);
  assert.ok(rendered.includes('| 32 | VCORE |'), 'tbl-1.md must be inlined');
  assert.ok(rendered.includes('| IO | Type |'), 'tbl-0.md must be inlined');
  assert.ok(rendered.includes('| 1 | Appended |'), 'unreferenced table must still be appended');
  assert.ok(!rendered.includes('![img-0.jpeg](img-0.jpeg)'), 'broken local img link must be replaced');
  assert.ok(rendered.includes('mcp__pdf_reader__inspect'), 'image replacement must guide to inspect tool');

  // Integration check: stale cache containing `[tbl-1.md](tbl-1.md)` must auto-bypass and re-OCR cleanly
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-mistral-ocr-tbl-'));
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;
  const origFetch = globalThis.fetch;
  try {
    const pdfPath = await createMultiPageTestPdf(tmpDir, 3);
    const piHome = path.join(tmpDir, 'pi-home');
    fs.mkdirSync(piHome, { recursive: true });
    fs.writeFileSync(
      path.join(piHome, 'tools-config.json'),
      JSON.stringify({
        search: { provider: 'auto' },
        vision: { enabled: false },
        ocr: {
          enabled: true,
          provider: 'mistral',
          modelId: 'mistral-ocr-latest',
          baseUrl: 'https://api.mistral.ai/v1',
          apiKey: 'test-key',
          autoFallbackScanned: true,
        },
      }),
    );
    process.env.PI_CODING_AGENT_DIR = piHome;
    clearToolsConfigCache();

    // Seed a legacy broken cache file (as produced before table inlining fix)
    const legacyCache = path.join(tmpDir, 'sample_ocr_p1_2.md');
    fs.writeFileSync(legacyCache, '## Page 1\n\nTable 1\n\n[tbl-0.md](tbl-0.md)\n', 'utf8');
    assert.equal(hasUnexpandedMistralTableRefs(fs.readFileSync(legacyCache, 'utf8')), true);

    let fetchCalls = 0;
    globalThis.fetch = async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          model: 'mistral-ocr-latest',
          pages: [
            {
              index: 0,
              markdown: 'Table 1\n\n[tbl-0.md](tbl-0.md)\n\n![img-1.jpeg](img-1.jpeg)',
              tables: [{ id: 'tbl-0.md', content: '| Pin | Signal |\n|---|---|\n| 24 | PA23/VREF+ |' }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await ocrDatasheetPages({ local_path: pdfPath, pages: '1-2', cwd: tmpDir });
    assert.equal(res.ok, true);
    assert.equal(res.cached, false, 'legacy broken cache must be bypassed');
    assert.equal(fetchCalls, 1);
    assert.ok(res.markdown?.includes('| 24 | PA23/VREF+ |'));
    assert.equal(hasUnexpandedMistralTableRefs(res.markdown ?? ''), false);

    // Second call MUST hit the repaired cache cleanly without another HTTP call
    const res2 = await ocrDatasheetPages({ local_path: pdfPath, pages: '1-2', cwd: tmpDir });
    assert.equal(res2.ok, true);
    assert.equal(res2.cached, true);
    assert.equal(fetchCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    clearToolsConfigCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('fetchDatasheet isolates explicit pdf_url caches by URL hash and rejects non-PDF URLs', async () => {
  const k1 = deriveExplicitPdfUrlFileKey('https://www.ti.com/lit/ug/slau873d/slau873d.pdf');
  const k2 = deriveExplicitPdfUrlFileKey('https://www.ti.com/lit/pdf/slaae76');
  assert.notEqual(k1, k2, 'distinct pdf_url inputs must never collide on datasheet.pdf');
  assert.match(k1, /^url_slau873d_[a-f0-9]{8}$/);
  assert.match(k2, /^url_slaae76_[a-f0-9]{8}$/);

  assert.equal(
    detectNonPdfExplicitUrl(
      'https://raw.githubusercontent.com/TexasInstruments/mspm0-sdk/main/source/ti/boards/.meta/LP_MSPM0G3507.syscfg.json',
    ),
    '.json',
  );
  assert.equal(detectNonPdfExplicitUrl('https://www.ti.com/lit/pdf/slaae76'), null);
  assert.equal(detectNonPdfExplicitUrl('https://www.ti.com/lit/ug/slau873d/slau873d.pdf'), null);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-fetch-ds-url-'));
  const origFetch = globalThis.fetch;
  try {
    const doc1 = await PDFDocument.create();
    doc1.addPage([200, 200]).drawText('Doc 1', { x: 20, y: 100, size: 14 });
    const bytes1 = Buffer.from(await doc1.save());
    const doc2 = await PDFDocument.create();
    doc2.addPage([200, 200]).drawText('Doc 2 p1', { x: 20, y: 100, size: 14 });
    doc2.addPage([200, 200]).drawText('Doc 2 p2', { x: 20, y: 100, size: 14 });
    const bytes2 = Buffer.from(await doc2.save());

    globalThis.fetch = async (url) => {
      const s = String(url);
      const body = s.includes('slaae76') ? bytes2 : bytes1;
      return new Response(body, { status: 200, headers: { 'content-type': 'application/pdf' } });
    };

    const r1 = await fetchDatasheet(tmpDir, { pdf_url: 'https://www.ti.com/lit/ug/slau873d/slau873d.pdf' });
    assert.equal(r1.ok, true);
    assert.equal(r1.cached, false);
    assert.equal(r1.page_count, 1);

    // Non-PDF URL must be rejected cleanly instead of returning r1's cached PDF!
    const rJson = await fetchDatasheet(tmpDir, {
      pdf_url: 'https://raw.githubusercontent.com/TexasInstruments/mspm0-sdk/main/LP_MSPM0G3507.syscfg.json',
    });
    assert.equal(rJson.ok, false);
    assert.match(rJson.error ?? '', /非 PDF.*web_search/);

    // Second distinct PDF URL must NOT collide with r1's cached PDF!
    const r2 = await fetchDatasheet(tmpDir, { pdf_url: 'https://www.ti.com/lit/pdf/slaae76' });
    assert.equal(r2.ok, true);
    assert.equal(r2.cached, false);
    assert.equal(r2.page_count, 2);
    assert.notEqual(r1.local_path, r2.local_path);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
