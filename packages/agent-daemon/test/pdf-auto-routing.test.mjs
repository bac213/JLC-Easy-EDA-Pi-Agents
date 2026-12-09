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
import { analyzeImageWithVision } from '../dist/tools/ocrVisionService.js';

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
