import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPartBaseVariants,
  extractJsPdfRedirectUrl,
  normalizeJlcpcbDetail,
} from '../dist/tools/partsService.js';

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
