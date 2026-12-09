import fs from 'node:fs';
import { PDFDocument } from 'pdf-lib';

export interface SlicedPdfResult {
  bytes: Uint8Array;
  extractedPages: number[];
  totalPages: number;
}

export interface RenderedPdfPagePng {
  page: number;
  pngBase64: string;
  width: number;
  height: number;
}

/**
 * Extract only the requested 1-indexed pages into a compact standalone PDF.
 * Avoids uploading entire 100-page datasheets when only 1-5 pages are needed.
 */
export async function slicePdfPages(
  pdfPath: string,
  pages1Indexed: number[],
): Promise<SlicedPdfResult> {
  const rawBytes = fs.readFileSync(pdfPath);
  const srcDoc = await PDFDocument.load(rawBytes, { ignoreEncryption: true });
  const totalPages = srcDoc.getPageCount();
  const validPages = Array.from(
    new Set(pages1Indexed.filter((p) => Number.isInteger(p) && p >= 1 && p <= totalPages)),
  ).sort((a, b) => a - b);

  if (validPages.length === 0) {
    throw new Error(`请求的页码 [${pages1Indexed.join(', ')}] 超出 PDF 总页数 (${totalPages})`);
  }

  // Fast path: requesting the entire document as-is
  if (validPages.length === totalPages) {
    return {
      bytes: new Uint8Array(rawBytes),
      extractedPages: validPages,
      totalPages,
    };
  }

  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(
    srcDoc,
    validPages.map((p) => p - 1),
  );
  for (const page of copied) {
    outDoc.addPage(page);
  }
  const bytes = await outDoc.save();
  return {
    bytes,
    extractedPages: validPages,
    totalPages,
  };
}

/**
 * Render requested 1-indexed PDF pages into crisp white-background PNG buffers
 * using pdfjs-dist + @napi-rs/canvas (for vision models that accept images but not native PDF).
 */
export async function renderPdfPagesToPng(
  pdfPath: string,
  pages1Indexed: number[],
  options?: { scale?: number; maxEdgePx?: number },
): Promise<{ pages: RenderedPdfPagePng[]; totalPages: number }> {
  const baseScale = options?.scale ?? 2.0;
  const maxEdgePx = options?.maxEdgePx ?? 1800;

  const [{ createCanvas }, pdfjs] = await Promise.all([
    import('@napi-rs/canvas'),
    import('pdfjs-dist/legacy/build/pdf.mjs'),
  ]);

  const rawBytes = new Uint8Array(fs.readFileSync(pdfPath));
  const loadingTask = pdfjs.getDocument({
    data: rawBytes,
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  });
  const doc = await loadingTask.promise;

  try {
    const totalPages = doc.numPages;
    const validPages = Array.from(
      new Set(pages1Indexed.filter((p) => Number.isInteger(p) && p >= 1 && p <= totalPages)),
    ).sort((a, b) => a - b);

    if (validPages.length === 0) {
      throw new Error(`请求的页码 [${pages1Indexed.join(', ')}] 超出 PDF 总页数 (${totalPages})`);
    }

    const rendered: RenderedPdfPagePng[] = [];
    for (const pageNum of validPages) {
      const page = await doc.getPage(pageNum);
      try {
        const vp1 = page.getViewport({ scale: 1 });
        const maxDim = Math.max(vp1.width, vp1.height, 1);
        const clampedScale = Math.min(baseScale, maxEdgePx / maxDim);
        const viewport = page.getViewport({ scale: Math.max(0.75, clampedScale) });
        const width = Math.max(1, Math.ceil(viewport.width));
        const height = Math.max(1, Math.ceil(viewport.height));

        const canvas = createCanvas(width, height);
        const ctx = canvas.getContext('2d');
        // Solid white background so transparent PDFs render crisply for vision models
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);

        await page.render({
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport,
          canvas: canvas as unknown as HTMLCanvasElement,
        }).promise;

        const pngBuf = canvas.toBuffer('image/png');
        rendered.push({
          page: pageNum,
          pngBase64: pngBuf.toString('base64'),
          width,
          height,
        });
      } finally {
        page.cleanup();
      }
    }

    return { pages: rendered, totalPages };
  } finally {
    await doc.destroy().catch(() => {});
  }
}
