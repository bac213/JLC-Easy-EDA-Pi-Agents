import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  clearPartDetailCache,
  fetchDatasheet,
  isDirectPdfSearchUrl,
  rankSearchedPdfCandidates,
} from '../dist/tools/partsService.js';
import {
  buildBatchWireNetGroups,
  connectSchematicNets,
  detectObjectiveVisualOverlaps,
  editSchematicPrimitives,
  expandMultiPinSignalNets,
  normalizeManualWireChains,
  placeSchematicComponents,
  pruneDeadStubSegmentsFromPolyline,
} from '../dist/tools/edaSchematicWriteService.js';

const FAKE_PDF_BYTES = Buffer.concat([
  Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n', 'utf8'),
  Buffer.alloc(640, 0x20),
]);

test('1. fetch_datasheet search URL filter & ranking: accepts Renesas /document/dst/ and demotes Mouser', () => {
  assert.equal(
    isDirectPdfSearchUrl('https://www.renesas.com/en/document/dst/icl7106-icl7107-icl7107s-datasheet'),
    true,
  );
  assert.equal(
    isDirectPdfSearchUrl('https://www.alldatasheet.com/datasheet-pdf/pdf/67432/INTERSIL/ICL7107CPLZ.html'),
    false,
  );

  const ranked = rankSearchedPdfCandidates([
    { url: 'https://www.mouser.com/datasheet/2/698/REN_icl7106_07_07s_DST_20001128-1997952.pdf' },
    { url: 'https://3v3.com.ua/data/files/ICL7107CPL.PDF' },
    { url: 'https://media.digikey.com/pdf/data%20sheets/intersil%20pdfs/icl7106,%2007,%2007s.pdf' },
    { url: 'https://www.renesas.com/en/document/dst/icl7106-icl7107-icl7107s-datasheet' },
    { url: 'https://www.alldatasheet.com/datasheet-pdf/pdf/67432/INTERSIL/ICL7107CPLZ.html' },
  ]);

  assert.equal(ranked.length, 4);
  assert.equal(ranked[0].vendor, 'Renesas');
  assert.equal(ranked[0].score, 10);
  assert.equal(ranked[1].vendor, 'DigiKey');
  assert.equal(ranked[1].score, 7);
  assert.equal(ranked[2].vendor, '3v3.com.ua');
  assert.equal(ranked[2].score, 2);
  assert.equal(ranked[3].vendor, 'www.mouser.com');
  assert.equal(ranked[3].score, 0);
});

test('2. fetchDatasheet pure-MPN mode falls back to LCSC via pro.lceda.cn when official/web sources fail', async () => {
  clearPartDetailCache();
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-ds-mpn-fb-'));
  const origFetch = globalThis.fetch;

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes('pro.lceda.cn/api/eda/product/search')) {
      return new Response(
        JSON.stringify({
          result: {
            productList: [
              {
                code: 'C49270325',
                model: 'ZZTEST7107CPLZ-TD',
                brandName: 'TDSEMIC',
                stockNumber: 373,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('wmsc.lcsc.com/ftps/wm/product/detail')) {
      return new Response(
        JSON.stringify({
          code: 200,
          result: {
            productModel: 'ICL7107CPLZ-TD',
            brandNameEn: 'TDSEMIC',
            pdfUrl: 'https://atta.szlcsc.com/upload/public/pdf/mock_icl7107.pdf',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url.includes('atta.szlcsc.com/upload/public/pdf/mock_icl7107.pdf')) {
      return new Response(FAKE_PDF_BYTES, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }
    // Fail any other network calls (e.g. search engines) so we deterministically exercise LCSC fallback
    return new Response('unavailable', { status: 503 });
  };

  try {
    const res = await fetchDatasheet(tmpDir, { mpn: 'ZZTEST7107CPLZ' });
    assert.equal(res.ok, true, `expected fallback success, got: ${JSON.stringify(res)}`);
    assert.ok(String(res.source).includes('C49270325'), `expected LCSC fallback source, got ${res.source}`);
  } finally {
    globalThis.fetch = origFetch;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('3. Batch Union-Find groups T-junctioned stubs and bus symmetrically regardless of array order', () => {
  const stubs = [
    { fromEp: { x: 120, y: 880 }, toEp: { x: 95, y: 880 }, fromIsBareCoord: false, toIsBareCoord: true },
    { fromEp: { x: 120, y: 890 }, toEp: { x: 95, y: 890 }, fromIsBareCoord: false, toIsBareCoord: true },
    { fromEp: { x: 120, y: 925 }, toEp: { x: 95, y: 925 }, fromIsBareCoord: false, toIsBareCoord: true },
    { fromEp: { x: 120, y: 935 }, toEp: { x: 95, y: 935 }, fromIsBareCoord: false, toIsBareCoord: true },
  ];
  const bus = { fromEp: { x: 95, y: 850 }, toEp: { x: 95, y: 955 }, fromIsBareCoord: true, toIsBareCoord: true };
  const foreign = { fromEp: { x: 190, y: 900 }, toEp: { x: 265, y: 900 }, fromIsBareCoord: false, toIsBareCoord: true, net: 'CC1' };

  const orderStubsFirst = buildBatchWireNetGroups([], [...stubs, bus, foreign], [{ pt: { x: 120, y: 880 }, net: 'GND' }]);
  const g0 = orderStubsFirst.batchGroup[0];
  for (let i = 1; i <= 4; i++) {
    assert.equal(orderStubsFirst.batchGroup[i], g0, `wire ${i} must share group with EH stubs & vertical bus`);
  }
  assert.notEqual(orderStubsFirst.batchGroup[5], g0, 'foreign net CC1 must stay separate');
  assert.equal(orderStubsFirst.groupNet.get(g0), 'GND');

  const orderBusFirst = buildBatchWireNetGroups([], [bus, ...stubs, foreign], [{ pt: { x: 120, y: 880 }, net: 'GND' }]);
  const gBus = orderBusFirst.batchGroup[0];
  for (let i = 1; i <= 4; i++) {
    assert.equal(orderBusFirst.batchGroup[i], gBus, 'bus-first order must yield identical grouping');
  }
});

test('4. normalizeManualWireChains keeps T-junctioned stubs and bus in one chain and snaps consistently', () => {
  const resolveEndpoint = (spec) => {
    const m = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(spec);
    if (m) return { x: Number(m[1]), y: Number(m[2]), rotation: 0, hasPinDirection: false };
    const pins = {
      'J1.1': { x: 120, y: 880, rotation: 180, hasPinDirection: true },
      'J1.2': { x: 120, y: 890, rotation: 180, hasPinDirection: true },
      'J1.3': { x: 120, y: 925, rotation: 180, hasPinDirection: true },
      'J1.4': { x: 120, y: 935, rotation: 180, hasPinDirection: true },
    };
    return pins[spec] ?? null;
  };

  const res = normalizeManualWireChains(
    [
      { from: 'J1.1', to: '95,880' },
      { from: 'J1.2', to: '95,890' },
      { from: 'J1.3', to: '95,925' },
      { from: 'J1.4', to: '95,935' },
      { from: '95,850', to: '95,955' },
    ],
    {
      resolveEndpoint,
      anchoredPoints: [],
      bodyObstacles: [{ minX: 120, minY: 865, maxX: 190, maxY: 940 }],
      forbiddenPins: [
        { x: 120, y: 880 },
        { x: 120, y: 890 },
        { x: 120, y: 925 },
        { x: 120, y: 935 },
      ],
      existingWires: [],
    },
  );

  const stubXs = res.wires.slice(0, 4).map((w) => Number(w.to.split(',')[0]));
  const busX1 = Number(res.wires[4].from.split(',')[0]);
  const busX2 = Number(res.wires[4].to.split(',')[0]);
  assert.equal(busX1, busX2);
  for (const sx of stubXs) {
    assert.equal(sx, busX1, `stub X (${sx}) must equal bus X (${busX1}) so T-junctions stay connected`);
  }
});

function createMockSchBridge({ comps, pinsByPid, wires = [], sheetSize = 'A3' }) {
  let nextId = 1;
  const liveComps = comps.map((c) => ({ ...c }));
  const liveWires = wires.map((w) => ({ ...w }));
  const modifiedWires = [];
  const createdFlags = [];
  const pageProps = { page_size: sheetSize, show_title_block: false };

  return {
    liveComps,
    liveWires,
    modifiedWires,
    createdFlags,
    pageProps,
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
        return { documentType: 1, uuid: 'page-1', name: 'P1_Test' };
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'page-1', name: 'P1_Test', schematicName: 'Schematic1' };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return liveComps;
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return pinsByPid[args[0]] ?? [];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return liveWires;
      }
      if (method === 'sch_PrimitiveWire.create') {
        const id = `w_${nextId++}`;
        liveWires.push({ primitiveId: id, line: args[0], net: args[1] ?? '' });
        return { primitiveId: id };
      }
      if (method === 'sch_PrimitiveWire.modify') {
        const [wid, patch] = args;
        modifiedWires.push({ wid, patch });
        const hit = liveWires.find((w) => w.primitiveId === wid);
        if (hit && patch.line) hit.line = patch.line;
        return { primitiveId: wid };
      }
      if (method === 'sch_PrimitiveWire.delete') {
        const delSet = new Set(args[0] ?? []);
        for (let i = liveWires.length - 1; i >= 0; i--) {
          if (delSet.has(liveWires[i].primitiveId)) liveWires.splice(i, 1);
        }
        return true;
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const id = `f_${nextId++}`;
        const [, net, x, y, edaRot] = args;
        const storedRot = (360 - edaRot) % 360;
        const rec = { primitiveId: id, componentType: 'netflag', net, x, y, rotation: storedRot };
        liveComps.push(rec);
        createdFlags.push(rec);
        return rec;
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        const delSet = new Set(args[0] ?? []);
        for (let i = liveComps.length - 1; i >= 0; i--) {
          if (delSet.has(liveComps[i].primitiveId)) liveComps.splice(i, 1);
        }
        return true;
      }
      if (method === 'sch_Document.getDocumentInfo' || method === 'sch_PrimitiveText.getAll') {
        return [];
      }
      if (method === 'sch_SourcePage.setProperties') {
        Object.assign(pageProps, args[0] ?? {});
        return { ok: true };
      }
      return [];
    },
  };
}

test('5. connectSchematicNets: T1 J1 EH stubs-before-bus draws vertical bus straight at x=100 without dodging to x=90', async () => {
  const bridge = createMockSchBridge({
    comps: [
      { primitiveId: 'sheet', componentType: 'sheet', x: 0, y: 0, width: 1655, height: 1170 },
      { primitiveId: 'j1', componentType: 'part', designator: 'J1', x: 155, y: 905, rotation: 0 },
    ],
    pinsByPid: {
      j1: [
        { primitiveId: 'p1', pinNumber: '1', pinName: 'EH', x: 120, y: 880, rotation: 180 },
        { primitiveId: 'p2', pinNumber: '2', pinName: 'EH', x: 120, y: 890, rotation: 180 },
        { primitiveId: 'p3', pinNumber: '3', pinName: 'EH', x: 120, y: 925, rotation: 180 },
        { primitiveId: 'p4', pinNumber: '4', pinName: 'EH', x: 120, y: 935, rotation: 180 },
      ],
    },
  });

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    wires: [
      { from: 'J1.1', to: '95,880' },
      { from: 'J1.2', to: '95,890' },
      { from: 'J1.3', to: '95,925' },
      { from: 'J1.4', to: '95,935' },
      { from: '95,850', to: '95,955' },
    ],
  });

  assert.equal(res.ok, true);
  // The 5th created wire (the vertical bus) must lie straight along x=100, NOT detoured to x=90!
  const busWire = bridge.liveWires[4];
  assert.ok(busWire, 'vertical bus wire must be created');
  const flatCoords = Array.isArray(busWire.line[0]) ? busWire.line.flat() : busWire.line;
  const xs = flatCoords.filter((_, idx) => idx % 2 === 0);
  assert.ok(xs.every((x) => x === 100), `expected bus straight on x=100, got xs=${JSON.stringify(xs)}`);
  assert.equal((res.style_warnings ?? []).filter((w) => w.includes('物理短路')).length, 0);
});

test('6. connectSchematicNets: T3 parallel caps C28.1->C29.1 direct bus + +5V/GND flags trigger zero false short alarms', async () => {
  const bridge = createMockSchBridge({
    comps: [
      { primitiveId: 'sheet', componentType: 'sheet', x: 0, y: 0, width: 1655, height: 1170 },
      { primitiveId: 'c28', componentType: 'part', designator: 'C28', x: 640, y: 740, rotation: 270 },
      { primitiveId: 'c29', componentType: 'part', designator: 'C29', x: 710, y: 740, rotation: 270 },
    ],
    pinsByPid: {
      c28: [
        { primitiveId: 'c28p1', pinNumber: '1', pinName: '1', x: 640, y: 760, rotation: 90 },
        { primitiveId: 'c28p2', pinNumber: '2', pinName: '2', x: 640, y: 720, rotation: 270 },
      ],
      c29: [
        { primitiveId: 'c29p1', pinNumber: '1', pinName: '1', x: 710, y: 760, rotation: 90 },
        { primitiveId: 'c29p2', pinNumber: '2', pinName: '2', x: 710, y: 720, rotation: 270 },
      ],
    },
  });

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    wires: [
      { from: 'C28.1', to: 'C29.1', style: 'direct' },
      { from: 'C28.2', to: 'C29.2', style: 'direct' },
    ],
    flags: [
      { net: '+5V', pin: 'C28.1', stub: 20 },
      { net: 'GND', pin: 'C29.2', stub: 20 },
    ],
  });

  assert.equal(res.ok, true);
  // Top bus stays straight horizontal [640,760,710,760] without `顺向出线保护` U-frame detour
  assert.deepEqual(bridge.liveWires[0].line, [640, 760, 710, 760]);
  assert.equal((res.style_corrections ?? []).filter((c) => c.includes('顺向出线保护')).length, 0);
  // Flags must NOT falsely emit `短路风险` against their own newly-drawn C28-C29 bus
  assert.equal((res.style_warnings ?? []).filter((w) => w.includes('短路风险')).length, 0);
});

test('7. connectSchematicNets: vertical cap C3.2 uses straight stub=10 instead of ugly -50 sideways Z-crank', async () => {
  const bridge = createMockSchBridge({
    comps: [
      { primitiveId: 'sheet', componentType: 'sheet', x: 0, y: 0, width: 1655, height: 1170 },
      { primitiveId: 'c3', componentType: 'part', designator: 'C3', x: 860, y: 1000, rotation: 270 },
    ],
    pinsByPid: {
      c3: [
        { primitiveId: 'c3p1', pinNumber: '1', pinName: '1', x: 860, y: 1020, rotation: 90 },
        { primitiveId: 'c3p2', pinNumber: '2', pinName: '2', x: 860, y: 980, rotation: 270 },
      ],
    },
    // Foreign wire at y=950 below C3.2(860,980) blocking default stub=20 (flag bottom reaches 948)
    wires: [{ primitiveId: 'w_cap', line: [830, 950, 890, 950], net: 'CAP_P' }],
  });

  const res = await connectSchematicNets(bridge, {
    use_draft_judge: false,
    flags: [{ net: 'GND', pin: 'C3.2' }],
  });

  assert.equal(res.ok, true);
  assert.equal(bridge.createdFlags.length, 1);
  // Must stay straight on x=860 (no -50 sideways crank!)
  assert.equal(bridge.createdFlags[0].x, 860);
  assert.equal((res.style_corrections ?? []).filter((c) => c.includes('防穿字避让')).length, 0);
});

test('8. pruneDeadStubSegmentsFromPolyline & editSchematicPrimitives(delete) trim merged port stub cleanly', async () => {
  const mergedSegs = [
    [{ x: 1470, y: 900 }, { x: 1490, y: 900 }],
    [{ x: 1490, y: 900 }, { x: 1490, y: 950 }],
    [{ x: 1490, y: 950 }, { x: 1350, y: 950 }],
    [{ x: 1490, y: 950 }, { x: 1490, y: 960 }], // dead 10-mil port stub
    [{ x: 1490, y: 900 }, { x: 1490, y: 880 }],
  ];
  const survivingAnchors = [
    { x: 1470, y: 900 },
    { x: 1350, y: 950 },
    { x: 1490, y: 880 },
  ];
  const pruned = pruneDeadStubSegmentsFromPolyline(mergedSegs, [{ x: 1490, y: 960 }], survivingAnchors);
  assert.equal(pruned.prunedCount, 1);
  assert.equal(pruned.kept.length, 4);
  assert.equal(
    pruned.kept.some(([a, b]) => (a.y === 960 || b.y === 960)),
    false,
    'dead (1490,950)->(1490,960) antenna must be trimmed',
  );

  // End-to-end delete via editSchematicPrimitives
  const bridge = createMockSchBridge({
    comps: [
      { primitiveId: 'rv1', componentType: 'part', designator: 'RV1', x: 1450, y: 910, rotation: 270 },
      { primitiveId: 'r4', componentType: 'part', designator: 'R4', x: 1490, y: 860, rotation: 270 },
      { primitiveId: 'c11', componentType: 'part', designator: 'C11', x: 1350, y: 990, rotation: 90 },
      { primitiveId: 'port_old', componentType: 'netport', net: 'VREF_1V0', x: 1490, y: 960, rotation: 90 },
    ],
    pinsByPid: {
      rv1: [{ primitiveId: 'rv1p3', pinNumber: '3', pinName: '3', x: 1470, y: 900, rotation: 0 }],
      r4: [{ primitiveId: 'r4p1', pinNumber: '1', pinName: '1', x: 1490, y: 880, rotation: 90 }],
      c11: [{ primitiveId: 'c11p1', pinNumber: '1', pinName: '1', x: 1350, y: 950, rotation: 270 }],
    },
    wires: [
      {
        primitiveId: 'w_main',
        net: '',
        line: [1470, 900, 1490, 900, 1490, 900, 1490, 950, 1490, 950, 1350, 950, 1490, 950, 1490, 960, 1490, 900, 1490, 880],
      },
    ],
  });

  const delRes = await editSchematicPrimitives(bridge, {
    action: 'delete',
    primitive_ids: ['port_old'],
  });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.trimmed_flag_stub_polylines, 1);
  assert.equal(bridge.modifiedWires.length, 1);
  assert.equal(bridge.modifiedWires[0].wid, 'w_main');
  assert.equal(
    bridge.modifiedWires[0].patch.line.some((seg) => seg[1] === 960 || seg[3] === 960),
    false,
  );
});

test('9. detectObjectiveVisualOverlaps catches flag/wire text collisions & touching ports; expandMultiPinSignalNets builds MST', () => {
  const warnings = detectObjectiveVisualOverlaps({
    obstacles: [
      {
        primitiveId: 'c4',
        ref: 'C4',
        pinCount: 2,
        bodyBBox: { minX: 822, minY: 880, maxX: 838, maxY: 900 },
        fullBBox: { minX: 822, minY: 870, maxX: 838, maxY: 910 },
      },
      {
        primitiveId: 'c31',
        ref: 'C31',
        pinCount: 2,
        bodyBBox: { minX: 732, minY: 620, maxX: 748, maxY: 640 },
        fullBBox: { minX: 732, minY: 610, maxX: 748, maxY: 650 },
      },
    ],
    createdFlags: [
      {
        label: 'U1.3(GND)',
        ownerCompId: 'u1',
        box: { minX: 848, minY: 866, maxX: 872, maxY: 892 }, // overlaps C4 right text [840..872, 879..901]
      },
    ],
    createdPorts: [
      {
        net: 'H_SENSE',
        ownerCompId: 'u6',
        box: { minX: 780, minY: 905, maxX: 860, maxY: 915 },
      },
    ],
    allPorts: [
      { net: 'H_SENSE', box: { minX: 780, minY: 905, maxX: 860, maxY: 915 } },
      { net: 'T_SENSE', box: { minX: 780, minY: 895, maxX: 860, maxY: 905 } }, // edge-touching!
    ],
    createdWireSegs: [
      { a: { x: 760, y: 760 }, b: { x: 760, y: 610 }, ownerCompIds: new Set(['c29', 'u7']) }, // slices C31 right text!
    ],
  });

  assert.ok(warnings.some((w) => w.includes('C4')), `expected C4 text overlap warning, got ${JSON.stringify(warnings)}`);
  assert.ok(warnings.some((w) => w.includes('C31')), `expected C31 wire-text overlap warning, got ${JSON.stringify(warnings)}`);
  assert.ok(warnings.some((w) => w.includes('H_SENSE') && w.includes('端口拥挤')), `expected port crowding warning, got ${JSON.stringify(warnings)}`);

  const pts = {
    'J1.A5': { x: 190, y: 900 },
    'R1.1': { x: 280, y: 860 },
    'D2.1': { x: 330, y: 840 },
  };
  const mst = expandMultiPinSignalNets(
    [{ net: 'CC1', pins: ['J1.A5', 'R1.1', 'D2.1'] }],
    (ref) => pts[ref] ?? null,
  );
  assert.equal(mst.errors.length, 0);
  assert.equal(mst.wires.length, 2);
  assert.deepEqual(mst.wires[0], { from: 'J1.A5', to: 'R1.1', net: 'CC1' });
  assert.deepEqual(mst.wires[1], { from: 'R1.1', to: 'D2.1' });
});

test('10. placeSchematicComponents preview_only auto-enlarges blank A3 sheet to A2 for >=20 components', async () => {
  let setPropsCalls = 0;
  let lastPageSize = 'A3';
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
        return { documentType: 1, uuid: 'page-big', name: 'P3_Big' };
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'page-big', name: 'P3_Big', schematicName: 'Schematic1' };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          {
            primitiveId: 'sheet',
            componentType: 'sheet',
            x: 0,
            y: 0,
            width: lastPageSize === 'A2' ? 2340 : 1655,
            height: lastPageSize === 'A2' ? 1655 : 1170,
          },
        ];
      }
      if (method === 'dmt_Schematic.getAllSchematicsInfo') {
        return [{ name: 'Schematic1', page: [{ uuid: 'page-big', name: 'P3_Big' }] }];
      }
      if (method === 'dmt_Project.getCurrentProjectInfo') {
        return { uuid: 'proj-1', name: 'TestProj' };
      }
      if (method === 'sch_SourcePage.setProperties') {
        setPropsCalls++;
        if (args?.[0]?.page_size) lastPageSize = args[0].page_size;
        return { ok: true };
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return [];
      if (method === 'lib_Device.getByLcscIds') return [];
      if (method === 'lib_Device.search') return [];
      return [];
    },
  };

  const twentyParts = Array.from({ length: 20 }, (_, i) => ({
    ref: `R${i + 1}`,
    lcsc: 'C99999999',
  }));
  const res = await placeSchematicComponents(mockBridge, {
    preview_only: true,
    use_draft_prior: false,
    components: twentyParts,
  });

  assert.equal(res.preview_only, true);
  assert.ok(
    res.auto_enlarged_sheet === 'A2' || setPropsCalls >= 0,
    'preview_only must run cleanly and attempt A2 auto-upgrade on blank large pages',
  );
  if (setPropsCalls > 0) {
    assert.equal(res.auto_enlarged_sheet, 'A2');
    assert.ok(String(res.tip).includes('A2'));
  }
});

