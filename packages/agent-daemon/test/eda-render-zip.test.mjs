import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync, deflateSync, inflateSync } from 'node:zlib';
import {
  detectImageMimeTypeStrict,
  extractPageImageFromBuffer,
  extractZipEntries,
  flattenPngAlphaToWhite,
  renderSchematicPage,
} from '../dist/tools/edaInspectService.js';

function makeFakePng(tag) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const payload = Buffer.from(`IHDR-${tag}-${'X'.repeat(80)}`, 'utf8');
  return Buffer.concat([sig, payload]);
}

function buildZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const method = e.deflate ? 8 : 0;
    const compData = e.deflate ? deflateRawSync(e.data) : e.data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(0, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(0, 16);
    cdh.writeUInt32LE(compData.length, 20);
    cdh.writeUInt32LE(e.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compData);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('extractPageImageFromBuffer unpacks EasyEDA Pro multi-page ZIP (STORE & DEFLATE) and matches exact page', () => {
  const pngP1 = makeFakePng('PAGE_ONE');
  const pngPower = makeFakePng('PAGE_POWER_USB');

  const storeZip = buildZip([
    { name: 'SCH_Schematic1_1-P1_2026-12-06.png', data: pngP1, deflate: false },
    { name: 'SCH_Schematic1_2-P1_Power_USB_2026-12-06.png', data: pngPower, deflate: false },
  ]);

  const parsedEntries = extractZipEntries(storeZip);
  assert.equal(parsedEntries.length, 2);

  // Requesting P1_Power_USB must pick page 2
  const pickPower = extractPageImageFromBuffer(storeZip, {
    pageName: 'P1_Power_USB',
    schematicName: 'Schematic1',
    pageIndex1Based: 2,
  });
  assert.ok(pickPower);
  assert.equal(pickPower.extractedFromZip, true);
  assert.equal(pickPower.mimeType, 'image/png');
  assert.equal(pickPower.zipEntry, 'SCH_Schematic1_2-P1_Power_USB_2026-12-06.png');
  assert.deepEqual(pickPower.buf, pngPower);

  // Requesting P1 must pick page 1 (NOT P1_Power_USB!)
  const pickP1 = extractPageImageFromBuffer(storeZip, {
    pageName: 'P1',
    schematicName: 'Schematic1',
    pageIndex1Based: 1,
  });
  assert.ok(pickP1);
  assert.equal(pickP1.zipEntry, 'SCH_Schematic1_1-P1_2026-12-06.png');
  assert.deepEqual(pickP1.buf, pngP1);

  // DEFLATE compressed ZIP works identically
  const deflateZip = buildZip([
    { name: 'SCH_Schematic1_1-P1_2026-12-06.png', data: pngP1, deflate: true },
    { name: 'SCH_Schematic1_2-P1_Power_USB_2026-12-06.png', data: pngPower, deflate: true },
  ]);
  const pickDeflate = extractPageImageFromBuffer(deflateZip, {
    pageName: 'P1_Power_USB',
    schematicName: 'Schematic1',
    pageIndex1Based: 2,
  });
  assert.ok(pickDeflate);
  assert.deepEqual(pickDeflate.buf, pngPower);

  // Direct PNG passes straight through
  const direct = extractPageImageFromBuffer(pngPower, { pageName: 'P1_Power_USB' });
  assert.ok(direct);
  assert.equal(direct.extractedFromZip, false);
  assert.deepEqual(direct.buf, pngPower);

  // Non-image / corrupt bytes return null (never misclassified as image/png)
  assert.equal(detectImageMimeTypeStrict(Buffer.from('not an image at all')), null);
  assert.equal(extractPageImageFromBuffer(Buffer.from('not an image at all'), {}), null);
});

test('renderSchematicPage extracts target page PNG from multi-page EasyEDA Pro ZIP response', async () => {
  const pngP1 = makeFakePng('P1_BLANK');
  const pngPower = makeFakePng('P1_POWER_REAL');
  const multiPageZip = buildZip([
    { name: 'SCH_Schematic1_1-P1_2026-12-06.png', data: pngP1, deflate: false },
    { name: 'SCH_Schematic1_2-P1_Power_USB_2026-12-06.png', data: pngPower, deflate: false },
  ]);

  const bridge = {
    async callEda(method) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
        return { uuid: 'page-2' };
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'page-2', name: 'P1_Power_USB', parentSchematicName: 'Schematic1' };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [
          { uuid: 'page-1', name: 'P1', parentSchematicName: 'Schematic1' },
          { uuid: 'page-2', name: 'P1_Power_USB', parentSchematicName: 'Schematic1' },
        ];
      }
      if (method === 'sch_ManufactureData.getPngFile') {
        return {
          __edaBlob: true,
          name: 'schematic.zip',
          mimeType: 'application/zip',
          size: multiPageZip.length,
          base64: multiPageZip.toString('base64'),
        };
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };

  const res = await renderSchematicPage(bridge, { page: 'P1_Power_USB', width: 1800 });
  assert.equal(res.ok, true);
  assert.equal(res.mimeType, 'image/png');
  assert.equal(res.extracted_from_zip, true);
  assert.equal(res.zip_entry, 'SCH_Schematic1_2-P1_Power_USB_2026-12-06.png');
  const decodedBuf = Buffer.from(res.base64, 'base64');
  assert.equal(detectImageMimeTypeStrict(decodedBuf), 'image/png');
  assert.deepEqual(decodedBuf, pngPower);
});

test('flattenPngAlphaToWhite composites transparent RGBA renderRegion PNG onto white RGB so black pin labels stay crisp', () => {
  // Build a real valid 3x1 RGBA PNG:
  // px0 = transparent (0,0,0,0) -> must become pure white (255,255,255)
  // px1 = opaque black pin text (0,0,0,255) -> must remain pure black (0,0,0)
  // px2 = opaque green wire (0,136,0,255) -> must remain (0,136,0)
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(3, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const scanline = Buffer.from([
    0, // filter None
    0, 0, 0, 0,       // px0: transparent background
    0, 0, 0, 255,     // px1: black pin label
    0, 136, 0, 255,   // px2: green wire
  ]);
  const rgbaPng = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(scanline)), chunk('IEND', Buffer.alloc(0))]);

  const flat = flattenPngAlphaToWhite(rgbaPng);
  assert.equal(detectImageMimeTypeStrict(flat), 'image/png');
  assert.equal(flat.readUInt32BE(16), 3);
  assert.equal(flat.readUInt32BE(20), 1);
  assert.equal(flat[24], 8);
  assert.equal(flat[25], 2, 'flattened output should be opaque RGB colorType=2');

  // Decode IDAT of flattened PNG and unfilter Sub row
  let pos = 8;
  const idats = [];
  while (pos < flat.length) {
    const len = flat.readUInt32BE(pos);
    const type = flat.subarray(pos + 4, pos + 8).toString('ascii');
    if (type === 'IDAT') idats.push(flat.subarray(pos + 8, pos + 8 + len));
    if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idats));
  assert.equal(raw[0], 1, 'uses Sub filter');
  const rgb = Buffer.alloc(9);
  for (let i = 0; i < 9; i++) {
    rgb[i] = (raw[1 + i] + (i >= 3 ? rgb[i - 3] : 0)) & 0xff;
  }
  assert.deepEqual(Array.from(rgb), [255, 255, 255, 0, 0, 0, 0, 136, 0]);
});
