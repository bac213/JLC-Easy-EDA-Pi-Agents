import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { deflateSync, inflateRawSync, inflateSync } from 'node:zlib';
import type { EdaBridge } from '../../bridge/edaBridge.js';
import { computeSheetSafeAreaLive, type BBox } from '../edaGeometry.js';
import { fetchAllSchematicComponents, str } from './netlist.js';

const require = createRequire(import.meta.url);

interface SerializedEdaBlob {
  __edaBlob?: boolean;
  name?: string;
  mimeType?: string;
  size?: number;
  base64?: string;
}

export function detectImageMimeTypeStrict(
  buf: Buffer,
): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

export function isZipBuffer(buf: Buffer): boolean {
  return buf.length >= 22 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

/**
 * Pure Node.js ZIP entry extractor supporting STORE (0) and DEFLATE (8) via Central Directory.
 * EasyEDA Pro's `sch_ManufactureData.getPngFile` returns a `.zip` archive whenever a schematic
 * contains multiple pages (e.g. `SCH_Schematic1_1-P1_2026-12-06.png`, `SCH_Schematic1_2-P1_Power_USB_2026-12-06.png`).
 */
export function extractZipEntries(buf: Buffer): Array<{ name: string; data: Buffer }> {
  if (buf.length < 22) return [];

  // Locate End of Central Directory (EOCD) signature 0x06054b50 scanning backward
  const minPos = Math.max(0, buf.length - 65557);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return [];

  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (cdOffset >= buf.length) return [];

  const entries: Array<{ name: string; data: Buffer }> = [];
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries && pos + 46 <= buf.length; idx++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;

    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
    if (localHeaderOffset + 30 > buf.length) continue;
    if (buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    try {
      if (method === 0) {
        entries.push({ name, data: Buffer.from(rawSlice) });
      } else if (method === 8) {
        entries.push({ name, data: inflateRawSync(rawSlice) });
      }
    } catch {
      /* skip corrupt entry */
    }
  }
  return entries;
}

function normalizePageMatchToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

export function extractPageImageFromBuffer(
  rawBuf: Buffer,
  target: { pageName?: string; schematicName?: string; pageIndex1Based?: number },
): {
  buf: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  extractedFromZip: boolean;
  zipEntry?: string;
} | null {
  const directMime = detectImageMimeTypeStrict(rawBuf);
  if (directMime) {
    return { buf: rawBuf, mimeType: directMime, extractedFromZip: false };
  }

  if (!isZipBuffer(rawBuf)) {
    return null;
  }

  const entries = extractZipEntries(rawBuf);
  const imageEntries = entries
    .map((entry) => {
      const mime = detectImageMimeTypeStrict(entry.data);
      return mime ? { ...entry, mime } : null;
    })
    .filter((e): e is { name: string; data: Buffer; mime: 'image/png' | 'image/jpeg' | 'image/webp' } => Boolean(e));

  if (imageEntries.length === 0) return null;
  if (imageEntries.length === 1) {
    return {
      buf: imageEntries[0].data,
      mimeType: imageEntries[0].mime,
      extractedFromZip: true,
      zipEntry: imageEntries[0].name,
    };
  }

  const wantPageRaw = (target.pageName ?? '').trim().toLowerCase();
  const wantPageNorm = normalizePageMatchToken(target.pageName ?? '');
  const wantSchNorm = normalizePageMatchToken(target.schematicName ?? '');
  const wantIdx = target.pageIndex1Based;

  let best = imageEntries[0];
  let bestScore = -1;

  for (const entry of imageEntries) {
    const base = path.posix.basename(entry.name.replace(/\\/g, '/'));
    const stem = base.replace(/\.(png|jpe?g|webp)$/i, '');
    const stemNoDate = stem.replace(/_\d{4}-\d{2}-\d{2}$/, '');
    let score = 0;

    // EasyEDA Pro multi-page ZIP naming: SCH_<schematic>_<1-based-index>-<pageName>_<YYYY-MM-DD>.png
    const m = stemNoDate.match(/^(?:SCH_)?(.*?)_(\d+)-(.+)$/i);
    if (m) {
      const entrySchNorm = normalizePageMatchToken(m[1] ?? '');
      const entryIdx = Number(m[2]);
      const entryPageRaw = (m[3] ?? '').trim().toLowerCase();
      const entryPageNorm = normalizePageMatchToken(m[3] ?? '');

      if (wantPageRaw && entryPageRaw === wantPageRaw) score += 1000;
      else if (wantPageNorm && entryPageNorm === wantPageNorm) score += 800;

      if (wantIdx && Number.isFinite(entryIdx) && entryIdx === wantIdx) score += 400;
      if (wantSchNorm && entrySchNorm === wantSchNorm) score += 150;
    }

    if (score === 0 && wantPageNorm) {
      const stemNorm = normalizePageMatchToken(stemNoDate);
      if (stemNorm === wantPageNorm) score += 700;
      else if (stemNorm.endsWith(`_${wantPageNorm}`)) score += 350;
      else if (stemNorm.includes(wantPageNorm)) score += 100;
    }

    if (score > bestScore) {
      bestScore = score;
      best = entry;
    }
  }

  return {
    buf: best.data,
    mimeType: best.mime,
    extractedFromZip: true,
    zipEntry: best.name,
  };
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
let pngCrcTable: Uint32Array | null = null;

function computePngCrc32(buf: Buffer): number {
  if (!pngCrcTable) {
    pngCrcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      pngCrcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = pngCrcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  const crc = computePngCrc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc, 8 + data.length);
  return chunk;
}

/**
 * Flatten a transparent RGBA / Gray+Alpha PNG (such as EasyEDA Pro's `SCH_Document.renderRegion` output,
 * which renders black pin names & numbers onto an alpha=0 transparent canvas!) over pure white (#FFFFFF)
 * and re-encode as opaque 8-bit RGB PNG so black pin labels never vanish in dark UI boxes or vision encoders.
 * Fast zero-dependency implementation; returns `pngBuf` unchanged if already opaque or non-standard.
 */
export function flattenPngAlphaToWhite(pngBuf: Buffer): Buffer {
  try {
    if (pngBuf.length < 33 || !pngBuf.subarray(0, 8).equals(PNG_SIGNATURE)) return pngBuf;
    if (pngBuf.subarray(12, 16).toString('ascii') !== 'IHDR') return pngBuf;
    const width = pngBuf.readUInt32BE(16);
    const height = pngBuf.readUInt32BE(20);
    const bitDepth = pngBuf[24];
    const colorType = pngBuf[25];
    const compression = pngBuf[26];
    const filterMethod = pngBuf[27];
    const interlace = pngBuf[28];

    // Only transform standard non-interlaced 8-bit RGBA (6) or Gray+Alpha (4)
    if (
      bitDepth !== 8 ||
      (colorType !== 6 && colorType !== 4) ||
      compression !== 0 ||
      filterMethod !== 0 ||
      interlace !== 0 ||
      width <= 0 ||
      height <= 0 ||
      width * height > 25_000_000
    ) {
      return pngBuf;
    }

    const idatChunks: Buffer[] = [];
    let pos = 8;
    while (pos + 12 <= pngBuf.length) {
      const len = pngBuf.readUInt32BE(pos);
      const type = pngBuf.subarray(pos + 4, pos + 8).toString('ascii');
      const dataStart = pos + 8;
      const dataEnd = dataStart + len;
      if (dataEnd + 4 > pngBuf.length) return pngBuf;
      if (type === 'IDAT') idatChunks.push(pngBuf.subarray(dataStart, dataEnd));
      if (type === 'IEND') break;
      pos = dataEnd + 4;
    }
    if (idatChunks.length === 0) return pngBuf;

    const srcBpp = colorType === 6 ? 4 : 2;
    const srcRowBytes = width * srcBpp;
    const srcStride = 1 + srcRowBytes;
    const raw = inflateSync(Buffer.concat(idatChunks));
    if (raw.length < height * srcStride) return pngBuf;

    // Unfilter scanlines and composite over pure white (255, 255, 255) into Sub-filtered RGB rows
    const prevRow = Buffer.alloc(srcRowBytes);
    const curRow = Buffer.alloc(srcRowBytes);
    const dstRowBytes = width * 3;
    const dstStride = 1 + dstRowBytes;
    const filteredRgb = Buffer.allocUnsafe(height * dstStride);
    let sawTransparency = false;

    for (let y = 0; y < height; y++) {
      const filterType = raw[y * srcStride];
      const inOff = y * srcStride + 1;

      if (filterType === 0) {
        raw.copy(curRow, 0, inOff, inOff + srcRowBytes);
      } else if (filterType === 1) {
        for (let i = 0; i < srcRowBytes; i++) {
          const left = i >= srcBpp ? curRow[i - srcBpp] : 0;
          curRow[i] = (raw[inOff + i] + left) & 0xff;
        }
      } else if (filterType === 2) {
        for (let i = 0; i < srcRowBytes; i++) {
          curRow[i] = (raw[inOff + i] + prevRow[i]) & 0xff;
        }
      } else if (filterType === 3) {
        for (let i = 0; i < srcRowBytes; i++) {
          const left = i >= srcBpp ? curRow[i - srcBpp] : 0;
          curRow[i] = (raw[inOff + i] + ((left + prevRow[i]) >> 1)) & 0xff;
        }
      } else if (filterType === 4) {
        for (let i = 0; i < srcRowBytes; i++) {
          const a = i >= srcBpp ? curRow[i - srcBpp] : 0;
          const b = prevRow[i];
          const c = i >= srcBpp ? prevRow[i - srcBpp] : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          curRow[i] = (raw[inOff + i] + pr) & 0xff;
        }
      } else {
        return pngBuf;
      }

      // Composite onto white and apply PNG Sub filter (filter=1) for compact encoding
      const outBase = y * dstStride;
      filteredRgb[outBase] = 1; // Sub filter
      let prevR = 0;
      let prevG = 0;
      let prevB = 0;

      if (colorType === 6) {
        for (let x = 0; x < width; x++) {
          const si = x * 4;
          const a = curRow[si + 3];
          let r: number;
          let g: number;
          let b: number;
          if (a === 255) {
            r = curRow[si];
            g = curRow[si + 1];
            b = curRow[si + 2];
          } else if (a === 0) {
            sawTransparency = true;
            r = 255;
            g = 255;
            b = 255;
          } else {
            sawTransparency = true;
            const inv = 255 - a;
            r = ((curRow[si] * a + 255 * inv + 127) / 255) | 0;
            g = ((curRow[si + 1] * a + 255 * inv + 127) / 255) | 0;
            b = ((curRow[si + 2] * a + 255 * inv + 127) / 255) | 0;
          }
          const di = outBase + 1 + x * 3;
          filteredRgb[di] = (r - prevR) & 0xff;
          filteredRgb[di + 1] = (g - prevG) & 0xff;
          filteredRgb[di + 2] = (b - prevB) & 0xff;
          prevR = r;
          prevG = g;
          prevB = b;
        }
      } else {
        for (let x = 0; x < width; x++) {
          const si = x * 2;
          const gray = curRow[si];
          const a = curRow[si + 1];
          let v: number;
          if (a === 255) {
            v = gray;
          } else if (a === 0) {
            sawTransparency = true;
            v = 255;
          } else {
            sawTransparency = true;
            v = ((gray * a + 255 * (255 - a) + 127) / 255) | 0;
          }
          const di = outBase + 1 + x * 3;
          filteredRgb[di] = (v - prevR) & 0xff;
          filteredRgb[di + 1] = (v - prevG) & 0xff;
          filteredRgb[di + 2] = (v - prevB) & 0xff;
          prevR = v;
          prevG = v;
          prevB = v;
        }
      }

      curRow.copy(prevRow);
    }

    // If completely opaque already, keep original bytes untouched
    if (!sawTransparency) return pngBuf;

    const ihdr = Buffer.allocUnsafe(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bitDepth
    ihdr[9] = 2; // colorType = RGB (opaque)
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const compressed = deflateSync(filteredRgb, { level: 6 });
    return Buffer.concat([
      PNG_SIGNATURE,
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', compressed),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);
  } catch {
    return pngBuf;
  }
}

export interface SchematicGridOverlayMeta {
  applied: boolean;
  minor_step?: number;
  major_step?: number;
  units?: '10mil';
  coord_box?: { minX: number; minY: number; maxX: number; maxY: number };
}

/**
 * Detect EasyEDA Pro's outer sheet frame rectangle in a full-page rendered PNG via row/column
 * border-stroke projection, verified against the live `sheet_bbox` aspect ratio (±3.5%).
 * Immune to stray components/frames extending outside the right/top sheet border!
 */
export function detectSheetBorderPixelRect(
  rgba: Uint8ClampedArray,
  w: number,
  h: number,
  expectedAspect: number,
): { x: number; y: number; w: number; h: number } | null {
  if (w < 100 || h < 100 || !Number.isFinite(expectedAspect) || expectedAspect <= 0) return null;
  const isBorderPixel = (idx: number): boolean => {
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    // Exclude white background, pure blue module frames (#2563EB), and pure green wires (#008000)
    if (r > 210 && g > 210 && b > 210) return false;
    if (b > 170 && r < 110) return false;
    if (g > 110 && r < 65 && b < 65) return false;
    // Match EasyEDA sheet frame maroon/red/brown or dark charcoal stroke
    return (r > 55 && g < 115 && b < 115) || (r < 95 && g < 95 && b < 95);
  };

  const rowThreshold = Math.floor(w * 0.42);
  let topY = -1;
  let botY = -1;
  for (let y = 0; y < h; y++) {
    let count = 0;
    const rowBase = y * w * 4;
    for (let x = 0; x < w; x++) {
      if (isBorderPixel(rowBase + x * 4)) count++;
    }
    if (count >= rowThreshold) {
      if (topY < 0) topY = y;
      botY = y;
    }
  }
  if (topY < 0 || botY - topY < h * 0.45) return null;

  const spanY = botY - topY + 1;
  const colThreshold = Math.floor(spanY * 0.42);
  let leftX = -1;
  let rightX = -1;
  for (let x = 0; x < w; x++) {
    let count = 0;
    for (let y = topY; y <= botY; y++) {
      if (isBorderPixel((y * w + x) * 4)) count++;
    }
    if (count >= colThreshold) {
      if (leftX < 0) leftX = x;
      rightX = x;
    }
  }
  if (leftX < 0 || rightX - leftX < w * 0.45) return null;

  const rw = rightX - leftX;
  const rh = botY - topY;
  const aspect = rw / rh;
  if (Math.abs(aspect / expectedAspect - 1) > 0.035) return null;

  return { x: leftX, y: topY, w: rw, h: rh };
}

function isStructurallyValidPng(buf: Buffer): boolean {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  const ihdrLen = buf.readUInt32BE(8);
  if (ihdrLen !== 13 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return false;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  if (w < 16 || h < 16 || w > 16384 || h > 16384) return false;
  let pos = 8;
  let sawIdat = false;
  let sawIend = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    const next = pos + 12 + len;
    if (next > buf.length || next < pos + 12) return false;
    if (type === 'IDAT') sawIdat = true;
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    pos = next;
  }
  return sawIdat && sawIend;
}

/**
 * Composite an unobtrusive, high-precision EasyEDA coordinate grid + labeled X/Y rulers onto a
 * rendered schematic PNG (`region` or `full` mode) using `multiply` blending so wires, pins, and
 * text stay 100% sharp on top of the grid while VLMs can read exact 10mil coordinates & distances.
 */
export async function overlaySchematicGridOnPng(
  pngBuf: Buffer,
  opts: {
    mode: 'region' | 'full';
    coordBox: { minX: number; minY: number; maxX: number; maxY: number };
    detectSheetBorder?: boolean;
  },
): Promise<{ buf: Buffer; meta: SchematicGridOverlayMeta }> {
  try {
    if (!isStructurallyValidPng(pngBuf)) {
      return { buf: pngBuf, meta: { applied: false } };
    }
    let createCanvas: ((w: number, h: number) => any) | undefined;
    let loadImage: ((src: Buffer) => Promise<any>) | undefined;
    try {
      ({ createCanvas, loadImage } = require('@napi-rs/canvas'));
    } catch {
      return { buf: pngBuf, meta: { applied: false } };
    }
    if (!createCanvas || !loadImage) {
      return { buf: pngBuf, meta: { applied: false } };
    }

    const spanX = opts.coordBox.maxX - opts.coordBox.minX;
    const spanY = opts.coordBox.maxY - opts.coordBox.minY;
    if (!(spanX > 0) || !(spanY > 0)) {
      return { buf: pngBuf, meta: { applied: false } };
    }

    const img = await loadImage(pngBuf);
    const imgW = Number(img?.width ?? 0);
    const imgH = Number(img?.height ?? 0);
    if (imgW < 64 || imgH < 64) {
      return { buf: pngBuf, meta: { applied: false } };
    }

    let plotRect = { x: 0, y: 0, w: imgW, h: imgH };
    if (opts.detectSheetBorder) {
      const probeCanvas = createCanvas(imgW, imgH);
      const probeCtx = probeCanvas.getContext('2d');
      probeCtx.drawImage(img, 0, 0);
      const rgba = probeCtx.getImageData(0, 0, imgW, imgH).data as Uint8ClampedArray;
      const detected = detectSheetBorderPixelRect(rgba, imgW, imgH, spanX / spanY);
      if (!detected) {
        return { buf: pngBuf, meta: { applied: false } };
      }
      plotRect = detected;
    }

    const scaleX = plotRect.w / spanX;
    const scaleY = plotRect.h / spanY;
    const pxPerUnit = Math.min(scaleX, scaleY);
    if (!Number.isFinite(pxPerUnit) || pxPerUnit <= 0.15) {
      return { buf: pngBuf, meta: { applied: false } };
    }

    // Choose clean EasyEDA 10-mil multiples so minor lines stay >= 15px apart and never clutter
    let minorStep: number;
    let majorStep: number;
    if (pxPerUnit >= 1.6) {
      minorStep = 10;
      majorStep = 50;
    } else if (pxPerUnit >= 0.85) {
      minorStep = 50;
      majorStep = 100;
    } else {
      minorStep = 100;
      majorStep = 200;
    }

    const padL = 58;
    const padR = 18;
    const padT = 30;
    const padB = 30;
    const outW = imgW + padL + padR;
    const outH = imgH + padT + padB;
    const rulerFontPx = Math.min(16, Math.max(12, Math.round(Math.min(outW, outH) / 95)));
    const headerFontPx = Math.min(16, Math.max(12, Math.round(outW / 115)));

    const canvas = createCanvas(outW, outH);
    const ctx = canvas.getContext('2d');

    // Pure white base + clean subtle ruler bands outside the schematic image
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, outW, padT);
    ctx.fillRect(0, padT, padL, imgH + padB);
    ctx.fillRect(padL, padT + imgH, imgW + padR, padB);
    ctx.fillRect(padL + imgW, padT, padR, imgH);

    // Coordinate transforms between EasyEDA schematic units (+X right, +Y up) and output canvas pixels
    const toPx = (sx: number) => padL + plotRect.x + (sx - opts.coordBox.minX) * scaleX;
    const toPy = (sy: number) => padT + plotRect.y + plotRect.h - (sy - opts.coordBox.minY) * scaleY;

    const visMinX = opts.coordBox.minX - plotRect.x / scaleX;
    const visMaxX = opts.coordBox.minX + (imgW - plotRect.x) / scaleX;
    const visMinY = opts.coordBox.minY - (imgH - (plotRect.y + plotRect.h)) / scaleY;
    const visMaxY = opts.coordBox.minY + (plotRect.y + plotRect.h) / scaleY;

    const startGx = Math.ceil(visMinX / minorStep) * minorStep;
    const endGx = Math.floor(visMaxX / minorStep) * minorStep;
    const startGy = Math.ceil(visMinY / minorStep) * minorStep;
    const endGy = Math.floor(visMaxY / minorStep) * minorStep;

    // 1. Draw subtle engineering grid lines clipped strictly inside the schematic area
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, imgW, imgH);
    ctx.clip();

    // Minor grid lines
    ctx.strokeStyle = '#E4EBF3';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let gx = startGx; gx <= endGx; gx += minorStep) {
      if (gx % majorStep === 0) continue;
      const px = Math.round(toPx(gx)) + 0.5;
      ctx.moveTo(px, padT);
      ctx.lineTo(px, padT + imgH);
    }
    for (let gy = startGy; gy <= endGy; gy += minorStep) {
      if (gy % majorStep === 0) continue;
      const py = Math.round(toPy(gy)) + 0.5;
      ctx.moveTo(padL, py);
      ctx.lineTo(padL + imgW, py);
    }
    ctx.stroke();

    // Major grid lines
    ctx.strokeStyle = '#C2CFE0';
    ctx.lineWidth = 1.15;
    ctx.beginPath();
    for (let gx = Math.ceil(visMinX / majorStep) * majorStep; gx <= visMaxX; gx += majorStep) {
      const px = Math.round(toPx(gx)) + 0.5;
      ctx.moveTo(px, padT);
      ctx.lineTo(px, padT + imgH);
    }
    for (let gy = Math.ceil(visMinY / majorStep) * majorStep; gy <= visMaxY; gy += majorStep) {
      const py = Math.round(toPy(gy)) + 0.5;
      ctx.moveTo(padL, py);
      ctx.lineTo(padL + imgW, py);
    }
    ctx.stroke();
    ctx.restore();

    // 2. Multiply-blend original schematic PNG on top: white background reveals crisp grid,
    //    while colored wires, pins, symbols, and text stay razor-sharp on top!
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(img, padL, padT, imgW, imgH);
    ctx.restore();

    // 3. Plot frame hairline + crisp coordinate ticks & labels on Left (Y) and Bottom (X) rulers
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL - 0.5, padT - 0.5, imgW + 1, imgH + 1);

    ctx.fillStyle = '#1E293B';
    ctx.font = `bold ${rulerFontPx}px sans-serif`;
    ctx.textBaseline = 'middle';

    // Bottom X ruler ticks + labels
    let lastLabelPx = -999;
    ctx.textAlign = 'center';
    for (let gx = startGx; gx <= endGx; gx += minorStep) {
      const px = toPx(gx);
      if (px < padL + 2 || px > padL + imgW - 2) continue;
      const isMajor = gx % majorStep === 0;
      ctx.strokeStyle = isMajor ? '#475569' : '#94A3B8';
      ctx.beginPath();
      ctx.moveTo(Math.round(px) + 0.5, padT + imgH);
      ctx.lineTo(Math.round(px) + 0.5, padT + imgH + (isMajor ? 6 : 3));
      ctx.stroke();
      if (isMajor && px - lastLabelPx >= 42) {
        ctx.fillText(String(gx), px, padT + imgH + Math.round(padB * 0.62));
        lastLabelPx = px;
      }
    }

    // Left Y ruler ticks + labels (+Y upward)
    let lastLabelPy = 999999;
    ctx.textAlign = 'right';
    for (let gy = startGy; gy <= endGy; gy += minorStep) {
      const py = toPy(gy);
      if (py < padT + 2 || py > padT + imgH - 2) continue;
      const isMajor = gy % majorStep === 0;
      ctx.strokeStyle = isMajor ? '#475569' : '#94A3B8';
      ctx.beginPath();
      ctx.moveTo(padL, Math.round(py) + 0.5);
      ctx.lineTo(padL - (isMajor ? 6 : 3), Math.round(py) + 0.5);
      ctx.stroke();
      if (isMajor && lastLabelPy - py >= 22) {
        ctx.fillText(String(gy), padL - 9, py);
        lastLabelPy = py;
      }
    }

    // Top compact scale legend
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = `bold ${headerFontPx}px sans-serif`;
    const boxTag = `[X:${Math.round(opts.coordBox.minX)}..${Math.round(opts.coordBox.maxX)}, Y:${Math.round(opts.coordBox.minY)}..${Math.round(opts.coordBox.maxY)}]`;
    ctx.fillText(
      `SCH GRID: minor=${minorStep} / major=${majorStep} (EasyEDA 10mil units, +X right, +Y up) | ${opts.mode === 'region' ? 'Region' : 'Sheet'} ${boxTag}`,
      padL,
      Math.round(padT / 2),
    );

    const outBuf: Buffer = canvas.toBuffer('image/png');
    return {
      buf: outBuf,
      meta: {
        applied: true,
        minor_step: minorStep,
        major_step: majorStep,
        units: '10mil',
        coord_box: {
          minX: Math.round(opts.coordBox.minX),
          minY: Math.round(opts.coordBox.minY),
          maxX: Math.round(opts.coordBox.maxX),
          maxY: Math.round(opts.coordBox.maxY),
        },
      },
    };
  } catch {
    return { buf: pngBuf, meta: { applied: false } };
  }
}

export async function renderSchematicPage(
  bridge: EdaBridge,
  options: {
    page?: string;
    ref?: string;
    refs?: string[];
    neighbor_refs?: string[];
    margin?: number;
    mode?: 'full' | 'viewport';
    width?: number;
    region?: { minX: number; minY: number; maxX: number; maxY: number };
    grid?: boolean;
    restore_tab?: boolean;
    cwd?: string;
  } = {},
) {
  const mode = options.mode === 'viewport' ? 'viewport' : 'full';
  const width = Math.min(Math.max(800, Math.round(options.width ?? 1800)), 3200);
  const restoreTab = options.restore_tab !== false;
  const wantGrid = options.grid !== false;

  const [curDocRes, curPageRes, pagesRes] = await Promise.allSettled([
    bridge.callEda('dmt_SelectControl.getCurrentDocumentInfo', [], 5000),
    bridge.callEda('dmt_Schematic.getCurrentSchematicPageInfo', [], 5000),
    bridge.callEda('dmt_Schematic.getAllSchematicPagesInfo', [], 6000),
  ]);

  const curDoc =
    curDocRes.status === 'fulfilled' && curDocRes.value && typeof curDocRes.value === 'object'
      ? (curDocRes.value as Record<string, unknown>)
      : null;
  const curPage =
    curPageRes.status === 'fulfilled' && curPageRes.value && typeof curPageRes.value === 'object'
      ? (curPageRes.value as Record<string, unknown>)
      : null;
  const allPages = (
    pagesRes.status === 'fulfilled' && Array.isArray(pagesRes.value)
      ? (pagesRes.value as Array<Record<string, unknown>>)
      : []
  ).map((p) => ({
    uuid: str(p.uuid),
    name: str(p.name),
    schematic: str(p.parentSchematicName),
  }));

  const currentDocUuid = str(curDoc?.uuid);
  const currentDocTabId = str(curDoc?.tabId);
  const currentPageUuid = str(curPage?.uuid);
  const currentPageName = str(curPage?.name);
  const currentSchematicName = str(curPage?.parentSchematicName);

  let targetPage: { uuid: string; name: string; schematic: string } | null = null;
  let effectiveRegion = options.region;
  let resolvedRef: string | undefined;
  let resolvedNeighbors: string[] | undefined;
  const wanted = (options.page ?? '').trim();
  const explicitGroupRefs = (options.refs ?? []).map((r) => str(r).trim()).filter(Boolean);
  const normalizedNeighbors = Array.from(
    new Set([
      ...explicitGroupRefs,
      ...(options.neighbor_refs ?? []).map((r) => str(r).trim()).filter(Boolean),
    ]),
  );
  const hasExplicitGroupRefs = explicitGroupRefs.length > 0;
  // Tolerant fallback: if caller passed `refs` or `neighbor_refs` without `ref`, promote the first ref as anchor
  // so callers can simply pass `refs: ["U13", "DS1", "R11", ...]` for exact group auto-crop!
  const wantedRef = (options.ref ?? '').trim() || normalizedNeighbors[0] || '';

  // Zero-tab-switch `ref` auto-crop: locate a component (e.g. "CODER") across schematic pages
  // via `sch_Document.getElementsInRegion` + `sch_SourcePin.getGeometry` and compute a clean
  // local region covering the IC symbol, surrounding R/C passives, net flags, and designer notes.
  if (wantedRef) {
    const refUpper = wantedRef.toUpperCase();
    const neighborSet = new Set(
      normalizedNeighbors
        .map((r) => r.toUpperCase())
        .filter((r) => Boolean(r) && r !== refUpper),
    );
    const padMargin = Math.min(Math.max(120, Math.round(options.margin ?? 380)), 1200);
    const [projInfoRes, schListRes] = await Promise.allSettled([
      bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000),
      bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000),
    ]);
    const projectId =
      projInfoRes.status === 'fulfilled' && projInfoRes.value && typeof projInfoRes.value === 'object'
        ? str((projInfoRes.value as Record<string, unknown>).uuid)
        : '';
    const schList =
      schListRes.status === 'fulfilled' && Array.isArray(schListRes.value)
        ? (schListRes.value as Array<Record<string, unknown>>)
        : [];
    const resolveSchName = (p: { uuid: string; name: string; schematic: string }) => {
      if (p.schematic) return p.schematic;
      const found = schList.find(
        (s) =>
          Array.isArray(s.page) &&
          (s.page as Array<Record<string, unknown>>).some((pg) => str(pg.uuid) === p.uuid),
      );
      return str(found?.name) || str(schList[0]?.name);
    };

    const orderedPages = (() => {
      if (!wanted) return allPages;
      const q = wanted.toLowerCase();
      const first = allPages.filter(
        (p) =>
          p.uuid.toLowerCase() === q ||
          `${p.schematic}/${p.name}`.toLowerCase() === q ||
          p.name.toLowerCase() === q ||
          p.name.toLowerCase().includes(q),
      );
      const rest = allPages.filter((p) => !first.includes(p));
      return [...first, ...rest];
    })();

    const matchesRef = (des: string) => {
      const u = des.trim().toUpperCase();
      if (!u) return false;
      if (u === refUpper) return true;
      if (u.startsWith(`${refUpper}.`)) return true;
      // Multi-unit IC suffix like U1A / U1B when searching for U1
      if (u.length === refUpper.length + 1 && u.startsWith(refUpper) && /[A-Z]/.test(u[u.length - 1])) {
        return true;
      }
      return false;
    };

    const extractElBox = (el: Record<string, unknown>) => {
      const bbox =
        (el.bbox && typeof el.bbox === 'object' ? (el.bbox as Record<string, unknown>) : null) ??
        (el.bounds && typeof el.bounds === 'object' ? (el.bounds as Record<string, unknown>) : null);
      if (bbox) {
        const minX = Number(bbox.minX ?? bbox.left ?? bbox.x1);
        const maxX = Number(bbox.maxX ?? bbox.right ?? bbox.x2);
        const minY = Number(bbox.minY ?? bbox.bottom ?? bbox.y1);
        const maxY = Number(bbox.maxY ?? bbox.top ?? bbox.y2);
        if ([minX, maxX, minY, maxY].every(Number.isFinite)) {
          return {
            minX: Math.min(minX, maxX),
            maxX: Math.max(minX, maxX),
            minY: Math.min(minY, maxY),
            maxY: Math.max(minY, maxY),
          };
        }
      }
      const x = Number(el.x);
      const y = Number(el.y);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        return { minX: x - 90, maxX: x + 90, minY: y - 90, maxY: y + 90 };
      }
      return null;
    };

    if (projectId) {
      for (const pg of orderedPages) {
        const schName = resolveSchName(pg);
        if (!schName) continue;
        try {
          const elemRes = (await bridge.callEda(
            'sch_Document.getElementsInRegion',
            [
              {
                projectId,
                schematicName: schName,
                pageName: pg.name,
                region: { minX: -5000, minY: -5000, maxX: 10000, maxY: 10000 },
              },
            ],
            10000,
          )) as Record<string, unknown> | undefined;
          if (!elemRes || elemRes.ok !== true || !Array.isArray(elemRes.value)) continue;
          const elems = elemRes.value as Array<Record<string, unknown>>;
          const matched = elems.filter((el) => str(el.type) === 'Component' && matchesRef(str(el.designator)));
          if (!matched.length) continue;

          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          const includeBox = (b: { minX: number; minY: number; maxX: number; maxY: number } | null) => {
            if (!b) return;
            minX = Math.min(minX, b.minX);
            minY = Math.min(minY, b.minY);
            maxX = Math.max(maxX, b.maxX);
            maxY = Math.max(maxY, b.maxY);
          };
          for (const el of matched) {
            includeBox(extractElBox(el));
            const pid = str(el.primitiveId);
            if (pid) {
              try {
                const pgRes = (await bridge.callEda(
                  'sch_SourcePin.getGeometry',
                  [{ projectId, schematicName: schName, pageName: pg.name, primitiveId: pid }],
                  5000,
                )) as Record<string, unknown> | undefined;
                const rawPins =
                  pgRes && pgRes.ok === true && pgRes.value && typeof pgRes.value === 'object'
                    ? ((pgRes.value as Record<string, unknown>).pins as Array<Record<string, unknown>> | undefined)
                    : undefined;
                if (Array.isArray(rawPins)) {
                  for (const pin of rawPins) {
                    const px = Number(pin.x);
                    const py = Number(pin.y);
                    if (Number.isFinite(px) && Number.isFinite(py)) {
                      minX = Math.min(minX, px);
                      maxX = Math.max(maxX, px);
                      minY = Math.min(minY, py);
                      maxY = Math.max(maxY, py);
                    }
                  }
                }
              } catch {
                /* pin geometry enrichment is optional */
              }
            }
          }

          if (Number.isFinite(minX) && Number.isFinite(maxX)) {
            const anchorCx = (minX + maxX) / 2;
            const anchorCy = (minY + maxY) / 2;
            const foundNeighbors: string[] = [];
            if (neighborSet.size > 0) {
              for (const el of elems) {
                if (str(el.type) !== 'Component') continue;
                const des = str(el.designator).trim();
                if (!neighborSet.has(des.toUpperCase())) continue;
                const nb = extractElBox(el);
                if (!nb) continue;
                const ncx = (nb.minX + nb.maxX) / 2;
                const ncy = (nb.minY + nb.maxY) / 2;
                // Explicit `refs[]` group crops include ALL listed refs without distance truncation;
                // `neighbor_refs` keeps a 950-unit guard so an unrelated distant part won't blow up zoom.
                if (hasExplicitGroupRefs || Math.hypot(ncx - anchorCx, ncy - anchorCy) <= 950) {
                  includeBox(nb);
                  foundNeighbors.push(des);
                  const npid = str(el.primitiveId);
                  if (hasExplicitGroupRefs && npid) {
                    try {
                      const pgRes = (await bridge.callEda(
                        'sch_SourcePin.getGeometry',
                        [{ projectId, schematicName: schName, pageName: pg.name, primitiveId: npid }],
                        5000,
                      )) as Record<string, unknown> | undefined;
                      const rawPins =
                        pgRes && pgRes.ok === true && pgRes.value && typeof pgRes.value === 'object'
                          ? ((pgRes.value as Record<string, unknown>).pins as Array<Record<string, unknown>> | undefined)
                          : undefined;
                      if (Array.isArray(rawPins)) {
                        for (const pin of rawPins) {
                          const px = Number(pin.x);
                          const py = Number(pin.y);
                          if (Number.isFinite(px) && Number.isFinite(py)) {
                            minX = Math.min(minX, px);
                            maxX = Math.max(maxX, px);
                            minY = Math.min(minY, py);
                            maxY = Math.max(maxY, py);
                          }
                        }
                      }
                    } catch {
                      /* optional */
                    }
                  }
                }
              }
            }
            targetPage = { ...pg, schematic: schName };
            resolvedRef = str(matched[0].designator) || wantedRef;
            if (foundNeighbors.length) resolvedNeighbors = [...new Set(foundNeighbors)];
            if (!effectiveRegion) {
              const effPad =
                options.margin !== undefined
                  ? padMargin
                  : foundNeighbors.length
                    ? Math.min(padMargin, 180)
                    : padMargin;
              effectiveRegion = {
                minX: Math.round(minX - effPad),
                minY: Math.round(minY - effPad),
                maxX: Math.round(maxX + effPad),
                maxY: Math.round(maxY + effPad),
              };
            }
            break;
          }
        } catch {
          /* try next page */
        }
      }
    }

    if (!targetPage && !wanted) {
      return {
        ok: false,
        error: `在工程全部原理图页中未定位到器件位号 "${wantedRef}"，可改传 page 参数整页查看。`,
        available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
      };
    }
  }

  if (!targetPage && !wanted) {
    if (currentPageUuid) {
      targetPage = {
        uuid: currentPageUuid,
        name: currentPageName || currentPageUuid,
        schematic: currentSchematicName,
      };
    } else {
      return {
        ok: false,
        error: '当前未打开原理图页，请通过 ref（如 "CODER"）或 page 参数指定要渲染的原理图页。',
        available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
      };
    }
  } else if (!targetPage && wanted) {
    const q = wanted.toLowerCase();
    targetPage =
      allPages.find((p) => p.uuid.toLowerCase() === q) ??
      allPages.find((p) => `${p.schematic}/${p.name}`.toLowerCase() === q) ??
      allPages.find((p) => p.name.toLowerCase() === q) ??
      allPages.find((p) => p.name.toLowerCase().includes(q)) ??
      null;

    if (!targetPage) {
      return {
        ok: false,
        error: `未找到原理图页 "${wanted}"`,
        available_pages: allPages.map((p) => ({
          name: p.name,
          schematic: p.schematic,
          uuid: p.uuid,
        })),
      };
    }
  }

  if (!targetPage) {
    return {
      ok: false,
      error: '未找到可渲染的目标原理图页',
      available_pages: allPages.map((p) => (p.schematic ? `${p.schematic}/${p.name}` : p.name)),
    };
  }

  let switched = false;
  try {
    const safeFileName =
      targetPage.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5._-]+/g, '_').slice(0, 64) || 'schematic';

    // Fast cross-page zoomed region render via EasyEDA Pro v4.1.83+ SCH_Document.renderRegion (no tab switch needed!)
    if (
      effectiveRegion &&
      effectiveRegion.maxX > effectiveRegion.minX &&
      effectiveRegion.maxY > effectiveRegion.minY
    ) {
      try {
        const [projInfo, schList] = await Promise.all([
          bridge.callEda('dmt_Project.getCurrentProjectInfo', [], 5000) as Promise<
            Record<string, unknown> | undefined
          >,
          bridge.callEda('dmt_Schematic.getAllSchematicsInfo', [], 6000) as Promise<
            Array<Record<string, unknown>> | undefined
          >,
        ]);
        const projectId = str(projInfo?.uuid);
        let schematicName = targetPage.schematic;
        if (!schematicName && Array.isArray(schList)) {
          const foundSch = schList.find(
            (s) =>
              Array.isArray(s.page) &&
              (s.page as Array<Record<string, unknown>>).some((p) => str(p.uuid) === targetPage!.uuid),
          );
          schematicName = str(foundSch?.name) || str(schList[0]?.name);
        }
        if (projectId && schematicName) {
          const regRes = (await bridge.callEda(
            'sch_Document.renderRegion',
            [
              {
                projectId,
                schematicName,
                pageName: targetPage.name,
                region: effectiveRegion,
                width,
                format: 'png',
              },
            ],
            25000,
          )) as Record<string, unknown> | SerializedEdaBlob | undefined;

          const candidateBlob =
            regRes && typeof regRes === 'object' && 'ok' in regRes && regRes.ok === true
              ? (regRes.value as SerializedEdaBlob | undefined)
              : (regRes as SerializedEdaBlob | undefined);

          if (
            candidateBlob &&
            candidateBlob.__edaBlob === true &&
            typeof candidateBlob.base64 === 'string' &&
            candidateBlob.base64.length > 64
          ) {
            const rawBuf = Buffer.from(candidateBlob.base64, 'base64');
            const mimeType = candidateBlob.mimeType || 'image/png';
            let buf = mimeType === 'image/png' ? flattenPngAlphaToWhite(rawBuf) : rawBuf;
            let gridMeta: SchematicGridOverlayMeta | undefined;
            if (wantGrid && mimeType === 'image/png') {
              const overlaid = await overlaySchematicGridOnPng(buf, {
                mode: 'region',
                coordBox: effectiveRegion,
                detectSheetBorder: false,
              });
              buf = overlaid.buf;
              gridMeta = overlaid.meta;
            }
            const ext = mimeType.includes('svg') ? 'svg' : mimeType.includes('jpeg') ? 'jpg' : 'png';
            let localPath: string | undefined;
            if (options.cwd && options.cwd.trim()) {
              const outDir = path.join(options.cwd.trim(), '.eda-agent', 'renders');
              await fs.mkdir(outDir, { recursive: true });
              const refSlug = resolvedRef
                ? `ref_${resolvedRef.replace(/[^a-zA-Z0-9._-]+/g, '_')}_`
                : '';
              const tag = `${Math.round(effectiveRegion.minX)}_${Math.round(effectiveRegion.minY)}_${Math.round(effectiveRegion.maxX)}_${Math.round(effectiveRegion.maxY)}`;
              const filePath = path.join(outDir, `${safeFileName}_${refSlug}region_${tag}.${ext}`);
              await fs.writeFile(filePath, buf);
              localPath = filePath.replace(/\\/g, '/');
            }
            return {
              ok: true,
              page: targetPage.name,
              schematic: schematicName,
              page_uuid: targetPage.uuid,
              mode: 'region' as const,
              region: effectiveRegion,
              ...(resolvedRef ? { resolved_ref: resolvedRef } : {}),
              ...(resolvedNeighbors?.length ? { resolved_neighbors: resolvedNeighbors } : {}),
              width,
              mimeType,
              size_kb: Math.round(buf.length / 1024),
              ...(gridMeta?.applied ? { grid: gridMeta } : {}),
              ...(localPath ? { local_path: localPath } : {}),
              base64: buf.toString('base64'),
            };
          }
        }
      } catch {
        // Fall through to full-page render if renderRegion is unavailable on older client
      }
    }

    if (targetPage.uuid && targetPage.uuid !== currentDocUuid) {
      await bridge.callEda('dmt_EditorControl.openDocument', [targetPage.uuid], 10000);
      switched = true;
      try {
        await bridge.callEda('dmt_EditorControl.waitForDocumentReady', [targetPage.uuid, 8000], 9000);
      } catch {
        /* fallback to short settle delay */
      }
      await new Promise((r) => setTimeout(r, 350));
    }

    const sameSchematicPages = allPages.filter((p) => p.schematic === targetPage!.schematic);
    const pageIndexInSchematic = sameSchematicPages.findIndex((p) => p.uuid === targetPage!.uuid);
    const pageIndex1Based = pageIndexInSchematic >= 0 ? pageIndexInSchematic + 1 : undefined;

    const decodeBlobToPageImage = (candidate: unknown) => {
      const b = candidate && typeof candidate === 'object' ? (candidate as SerializedEdaBlob) : null;
      if (!b || b.__edaBlob !== true || typeof b.base64 !== 'string' || !b.base64) {
        return { missingBlob: true as const, extracted: null };
      }
      const rawBuf = Buffer.from(b.base64, 'base64');
      if (rawBuf.length < 64) {
        return { missingBlob: false as const, extracted: null };
      }
      return {
        missingBlob: false as const,
        extracted: extractPageImageFromBuffer(rawBuf, {
          pageName: targetPage!.name,
          schematicName: targetPage!.schematic,
          pageIndex1Based,
        }),
      };
    };

    let rawBlob: unknown = null;
    let actualMode: 'full' | 'viewport' = mode;
    let decoded: ReturnType<typeof decodeBlobToPageImage> = { missingBlob: true, extracted: null };

    if (mode === 'full') {
      try {
        rawBlob = await bridge.callEda(
          'sch_ManufactureData.getPngFile',
          [`${safeFileName}.png`, { width }],
          30000,
        );
        decoded = decodeBlobToPageImage(rawBlob);
      } catch {
        decoded = { missingBlob: false, extracted: null };
      }
      // If full-page export threw, returned undefined, or returned non-image bytes we couldn't unpack, fall back to viewport capture
      if (!decoded.extracted) {
        actualMode = 'viewport';
        rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
        decoded = decodeBlobToPageImage(rawBlob);
      }
    } else {
      rawBlob = await bridge.callEda('dmt_EditorControl.getCurrentRenderedAreaImage', [], 12000);
      decoded = decodeBlobToPageImage(rawBlob);
    }

    if (decoded.missingBlob) {
      return {
        ok: false,
        error:
          '嘉立创 EDA 扩展壳未返回图片二进制数据（当前安装的可能是旧版 v0.1.0 .eext）。请在嘉立创 EDA 扩展管理器重新导入最新版 release/ext/eda-pi-bridge.eext (v0.2.0) 并重连桥接。',
      };
    }

    if (!decoded.extracted) {
      return {
        ok: false,
        error: '渲染出的原理图数据不是有效的 PNG/JPEG/WebP 图片（或未能从多页 ZIP 压缩包中解出目标页图片），请确认目标页已正常加载。',
      };
    }

    const { buf: extractedBuf, mimeType, extractedFromZip, zipEntry } = decoded.extracted;
    let buf = mimeType === 'image/png' ? flattenPngAlphaToWhite(extractedBuf) : extractedBuf;
    let gridMeta: SchematicGridOverlayMeta | undefined;
    if (wantGrid && actualMode === 'full' && mimeType === 'image/png') {
      try {
        const [rawComps, pageInfo] = await Promise.all([
          fetchAllSchematicComponents(bridge).catch(() => []),
          bridge.callEda('sch_Document.getCurrentPageInfo', [], 4000).catch(() => null),
        ]);
        const safeArea = await computeSheetSafeAreaLive(
          bridge,
          Array.isArray(rawComps) ? rawComps : [],
          pageInfo && typeof pageInfo === 'object' ? (pageInfo as Record<string, unknown>) : null,
        );
        const sheetBox: BBox | undefined = safeArea.has_sheet ? safeArea.sheet_bbox : undefined;
        if (sheetBox && sheetBox.maxX > sheetBox.minX && sheetBox.maxY > sheetBox.minY) {
          const overlaid = await overlaySchematicGridOnPng(buf, {
            mode: 'full',
            coordBox: sheetBox,
            detectSheetBorder: true,
          });
          buf = overlaid.buf;
          gridMeta = overlaid.meta;
        }
      } catch {
        // Non-fatal: keep clean rendered schematic if sheet calibration fails
      }
    }
    const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType === 'image/webp' ? 'webp' : 'png';

    let localPath: string | undefined;
    if (options.cwd && options.cwd.trim()) {
      const outDir = path.join(options.cwd.trim(), '.eda-agent', 'renders');
      await fs.mkdir(outDir, { recursive: true });
      const filePath = path.join(outDir, `${safeFileName}.${ext}`);
      await fs.writeFile(filePath, buf);
      localPath = filePath.replace(/\\/g, '/');
    }

    return {
      ok: true,
      page: targetPage.name,
      schematic: targetPage.schematic,
      page_uuid: targetPage.uuid,
      mode: actualMode,
      width: actualMode === 'full' ? width : undefined,
      mimeType,
      size_kb: Math.round(buf.length / 1024),
      ...(gridMeta?.applied ? { grid: gridMeta } : {}),
      ...(extractedFromZip ? { extracted_from_zip: true, zip_entry: zipEntry } : {}),
      ...(localPath ? { local_path: localPath } : {}),
      base64: buf.toString('base64'),
    };
  } catch (err) {
    return {
      ok: false,
      error: `渲染原理图页失败: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (switched && restoreTab && (currentDocTabId || currentDocUuid)) {
      try {
        if (currentDocTabId) {
          await bridge.callEda('dmt_EditorControl.activateDocument', [currentDocTabId], 5000).catch(() => {});
        }
        if (currentDocUuid) {
          const openRes = await bridge.callEda('dmt_EditorControl.openDocument', [currentDocUuid], 8000);
          if (typeof openRes === 'string' && openRes.trim()) {
            await bridge
              .callEda('dmt_EditorControl.activateDocument', [openRes.trim()], 5000)
              .catch(() => {});
          }
          await bridge
            .callEda('dmt_EditorControl.waitForDocumentReady', [currentDocUuid, 5000], 6000)
            .catch(() => {});
        }
      } catch {
        /* ignore restore failure */
      }
    }
  }
}
