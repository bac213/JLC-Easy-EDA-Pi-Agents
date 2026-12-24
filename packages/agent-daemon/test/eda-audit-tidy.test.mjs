import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  shiftWireLine,
  discoverClusters,
  computePinFirstGridOffset,
  planHomingAndReflow,
  computeNetlistFingerprint,
  diffNetlistFingerprints,
  compareBlueprintsWithNetlist,
  findSimilarNetName,
  analyzeElectricalIntent,
  auditSchematic,
  tidySchematic,
} from '../dist/tools/edaAuditTidyService.js';
import { submitModuleArtifact } from '../dist/tools/workflowService.js';
import {
  analyzeLayoutCollisions,
  checkHardPlacementCollisions,
  computeSheetSafeArea,
  routeOrthogonalWire,
  snapOriginToPinGrid,
} from '../dist/tools/edaGeometry.js';
import {
  connectSchematicNets,
  editSchematicPrimitives,
  placeSchematicComponents,
} from '../dist/tools/edaSchematicWriteService.js';
import {
  CanvasLockCancelledError,
  createCanvasMutex,
  ensureOrCreateSchematicPage,
  getComponentPins,
  getSchematicPageSummary,
  renameSchematicPageVerified,
} from '../dist/tools/edaInspectService.js';
import { EdaBridge } from '../dist/bridge/edaBridge.js';
import { parseSessionTitle } from '../dist/bridge/cliTransport.js';

test('shiftWireLine translates both flat and nested EasyEDA polyline arrays cleanly', () => {
  assert.deepEqual(shiftWireLine([100, 200, 150, 200], 20, -10), [120, 190, 170, 190]);
  assert.deepEqual(
    shiftWireLine(
      [
        [100, 200, 150, 200],
        [150, 200, 150, 240],
      ],
      -5,
      15,
    ),
    [
      [95, 215, 145, 215],
      [145, 215, 145, 255],
    ],
  );
});

test('discoverClusters groups wired parts + blueprints, merges cross-module bridge wires safely, and detects orphans', () => {
  const obstacles = [
    {
      ref: 'U1',
      primitiveId: 'pU1',
      x: 200,
      y: 500,
      rotation: 0,
      mirror: false,
      bodyBBox: { minX: 180, minY: 480, maxX: 220, maxY: 520 },
      fullBBox: { minX: 170, minY: 470, maxX: 230, maxY: 530 },
      pinCount: 2,
    },
    {
      ref: 'C1',
      primitiveId: 'pC1',
      x: 260,
      y: 500,
      rotation: 0,
      mirror: false,
      bodyBBox: { minX: 255, minY: 490, maxX: 265, maxY: 510 },
      fullBBox: { minX: 250, minY: 480, maxX: 270, maxY: 520 },
      pinCount: 2,
    },
    {
      ref: 'U2',
      primitiveId: 'pU2',
      x: 500,
      y: 500,
      rotation: 0,
      mirror: false,
      bodyBBox: { minX: 480, minY: 480, maxX: 520, maxY: 520 },
      fullBBox: { minX: 470, minY: 470, maxX: 530, maxY: 530 },
      pinCount: 2,
    },
  ];
  const pins = [
    { designator: 'U1', primitiveId: 'pU1', pinNumber: '1', pinName: 'OUT', x: 230, y: 500, rotation: 0 },
    { designator: 'C1', primitiveId: 'pC1', pinNumber: '1', pinName: '1', x: 260, y: 520, rotation: 90 },
    { designator: 'U2', primitiveId: 'pU2', pinNumber: '1', pinName: 'IN', x: 470, y: 500, rotation: 180 },
  ];
  const wires = [
    // Physical bridge wire directly connecting U1 (T1) and U2 (T2)
    {
      primitiveId: 'wBridge',
      net: 'VDD_3V3',
      rawLine: [230, 500, 470, 500],
      segments: [[{ x: 230, y: 500 }, { x: 470, y: 500 }]],
      bbox: { minX: 230, minY: 500, maxX: 470, maxY: 500 },
    },
    // Completely disconnected stray wire
    {
      primitiveId: 'wOrphan',
      net: '',
      rawLine: [900, 700, 940, 700],
      segments: [[{ x: 900, y: 700 }, { x: 940, y: 700 }]],
      bbox: { minX: 900, minY: 700, maxX: 940, maxY: 700 },
    },
  ];
  const rectangles = [
    // Empty stale box
    {
      primitiveId: 'rOrphan',
      topLeftX: 800,
      topLeftY: 780,
      width: 100,
      height: 80,
      bbox: { minX: 800, minY: 700, maxX: 900, maxY: 780 },
    },
  ];
  const blueprints = [
    {
      taskId: 'T1-power',
      module: 'Power',
      refs: ['U1', 'C1'],
      circuit: { task_id: 'T1-power', module: 'Power', plan_changes: [], ports: [], components: [], nets: {} },
    },
    {
      taskId: 'T2-mcu',
      module: 'MCU',
      refs: ['U2'],
      circuit: { task_id: 'T2-mcu', module: 'MCU', plan_changes: [], ports: [], components: [], nets: {} },
    },
  ];

  const res = discoverClusters({
    obstacles,
    pins,
    wires,
    flagsAndPorts: [],
    rectangles,
    texts: [],
    polygons: [],
    blueprintModules: blueprints,
  });

  // Bridge wire caused T1-power and T2-mcu to merge safely into 1 rigid cluster with warning
  assert.equal(res.clusters.length, 1);
  assert.equal(res.clusters[0].id, 'T1-power+T2-mcu');
  assert.equal(res.bridgeWireWarnings.length, 1);
  assert.match(res.bridgeWireWarnings[0], /跨模块直连物理导线/);
  assert.deepEqual(res.orphanWires.map((w) => w.primitiveId), ['wOrphan']);
  assert.deepEqual(res.orphanRects.map((r) => r.primitiveId), ['rOrphan']);
});

test('computePinFirstGridOffset aligns uniform off-grid pins to 10-grid and protects half-grid odd-width symbols', () => {
  // Case 1: Uniform off-grid pins (+2, -3) -> snaps cleanly by (-2, +3) onto 10-grid
  const p1 = computePinFirstGridOffset(
    [
      { x: 102, y: 197 },
      { x: 122, y: 217 },
      { x: 142, y: 197 },
    ],
    'auto',
  );
  assert.equal(p1.dx, -2);
  assert.equal(p1.dy, 3);
  assert.equal(p1.effectiveGridX, 10);
  assert.equal(p1.effectiveGridY, 10);
  assert.equal(p1.offGridPinCountAfter, 0);

  // Case 2: Odd-width symbol with pins at x=100, 105, 110 (already clean on 5-mil grid!)
  // Auto mode MUST recognize mixed {0,5} mod 10 and keep dx=0 on 5-grid instead of breaking half the pins!
  const p2 = computePinFirstGridOffset(
    [
      { x: 100, y: 200 },
      { x: 105, y: 200 },
      { x: 110, y: 200 },
    ],
    'auto',
  );
  assert.equal(p2.dx, 0);
  assert.equal(p2.dy, 0);
  assert.equal(p2.effectiveGridX, 5);
  assert.equal(p2.offGridPinCountBefore, 0);

  // Case 3: Odd-width symbol shifted off 5-grid by +1.5 -> snaps cleanly by -1.5 onto 5-grid
  const p3 = computePinFirstGridOffset(
    [
      { x: 101.5, y: 200 },
      { x: 106.5, y: 200 },
    ],
    'auto',
  );
  assert.equal(p3.dx, -1.5);
  assert.equal(p3.effectiveGridX, 5);
  assert.equal(p3.offGridPinCountAfter, 0);
});

test('planHomingAndReflow homes out-of-sheet modules, avoids title block, and refuses to cram on genuine sheet overflow', () => {
  const safeA4 = computeSheetSafeArea(
    [{ componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } }],
    { showTitleBlock: true },
  );

  // 1. Out-of-sheet homing: T2 sits outside right edge of A4 (maxX=1350 > 1140)
  const homeRes = planHomingAndReflow(
    [
      { id: 'T1', title: 'Power', contentBBox: { minX: 100, minY: 460, maxX: 360, maxY: 660 } },
      { id: 'T2', title: 'Sensor', contentBBox: { minX: 1150, minY: 480, maxX: 1350, maxY: 640 } },
    ],
    safeA4,
    { mode: 'home_only' },
  );
  assert.equal(homeRes.ok, true);
  assert.equal(homeRes.sheet_overflow, false);
  assert.equal(homeRes.moves.length, 1);
  assert.equal(homeRes.moves[0].cluster_id, 'T2');
  assert.ok(homeRes.moves[0].after_bbox.maxX <= safeA4.drawable_bbox.maxX - 10);

  // 2. Genuine overflow: 5 large modules on a single A4 -> MUST refuse cramming & suggest bigger sheet / split!
  const hugeModules = [1, 2, 3, 4, 5].map((i) => ({
    id: `M${i}`,
    title: `Huge ${i}`,
    contentBBox: { minX: 0, minY: 0, maxX: 480, maxY: 320 },
  }));
  const overflowRes = planHomingAndReflow(hugeModules, safeA4, { mode: 'reflow', moduleGap: 110 });
  assert.equal(overflowRes.ok, false);
  assert.equal(overflowRes.sheet_overflow, true);
  assert.ok(overflowRes.suggested_sheet_size && overflowRes.suggested_sheet_size !== 'A4');
  assert.ok((overflowRes.suggested_split_clusters?.length ?? 0) >= 1);
});

test('netlist invariance fingerprint ignores auto-net renumbering but catches disconnects & shorts', () => {
  const makeNetlist = (r1p2Net, u1p1Net) => ({
    fetchedAt: Date.now(),
    projectId: 'p1',
    schematicName: 'S1',
    schematicPages: ['P1'],
    otherSchematics: [],
    components: [
      {
        uniqueId: 'c1',
        designator: 'R1',
        sheetIndex: 1,
        part: '10k',
        value: '10k',
        lcsc: '',
        footprint: '0603',
        manufacturer: '',
        description: '',
        datasheet: '',
        addIntoBom: true,
        addIntoPcb: true,
        dnp: false,
        isSimplePassive: true,
        pins: [
          { number: '1', name: '1', net: 'VDD_3V3' },
          { number: '2', name: '2', net: r1p2Net },
        ],
      },
      {
        uniqueId: 'c2',
        designator: 'U1',
        sheetIndex: 1,
        part: 'MCU',
        value: 'MCU',
        lcsc: '',
        footprint: 'TSSOP-20',
        manufacturer: '',
        description: '',
        datasheet: '',
        addIntoBom: true,
        addIntoPcb: true,
        dnp: false,
        isSimplePassive: false,
        pins: [
          { number: '1', name: 'NRST', net: u1p1Net },
          { number: '2', name: 'VDD', net: 'VDD_3V3' },
        ],
      },
    ],
    nets: new Map(),
  });

  const fpBefore = computeNetlistFingerprint(makeNetlist('$1N10', '$1N10'));
  // Auto-net renamed $1N10 -> $1N99 with identical connected pins -> MUST be equivalent!
  const fpRenamedAuto = computeNetlistFingerprint(makeNetlist('$1N99', '$1N99'));
  assert.equal(diffNetlistFingerprints(fpBefore, fpRenamedAuto).equivalent, true);

  // Disconnected pin -> MUST be detected!
  const fpBroken = computeNetlistFingerprint(makeNetlist('$1N10', ''));
  const brokenDiff = diffNetlistFingerprints(fpBefore, fpBroken);
  assert.equal(brokenDiff.equivalent, false);
  assert.ok(brokenDiff.disconnected.length >= 1);

  // Shorted to VDD_3V3 -> MUST be detected!
  const fpShort = computeNetlistFingerprint(makeNetlist('VDD_3V3', 'VDD_3V3'));
  const shortDiff = diffNetlistFingerprints(fpBefore, fpShort);
  assert.equal(shortDiff.equivalent, false);
  assert.ok(shortDiff.shorted.length >= 1);
});

test('compareBlueprintsWithNetlist verifies unnamed internal nets, respects DNP, and flags splits/shorts', () => {
  const blueprints = [
    {
      taskId: 'T4-sensor',
      module: 'DS18B20',
      refs: ['U4', 'R30', 'R_DNP'],
      circuit: {
        task_id: 'T4-sensor',
        module: 'DS18B20',
        plan_changes: [],
        ports: [],
        components: [
          { ref: 'U4', pkg: 'TO-92' },
          { ref: 'R30', pkg: '0603', value: '4.7k' },
          { ref: 'R_DNP', pkg: '0603', dnp: true },
        ],
        nets: {
          VDD_3V3: ['U4.3', 'R30.1'],
          ONEWIRE_DQ: ['U4.2', 'R30.2'],
          LOCAL_INTERNAL: ['U4.1', 'R_DNP.1'],
        },
      },
    },
  ];

  const liveNetlist = {
    fetchedAt: Date.now(),
    projectId: 'p1',
    schematicName: 'S1',
    schematicPages: ['P1'],
    otherSchematics: [],
    components: [
      {
        uniqueId: '1',
        designator: 'U4',
        sheetIndex: 1,
        part: 'DS18B20',
        value: 'DS18B20',
        lcsc: '',
        footprint: 'TO-92',
        manufacturer: '',
        description: '',
        datasheet: '',
        addIntoBom: true,
        addIntoPcb: true,
        dnp: false,
        isSimplePassive: false,
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'DQ', net: 'ONEWIRE_DQ' },
          { number: '3', name: 'VDD', net: 'VDD_3V3' },
        ],
      },
      {
        uniqueId: '2',
        designator: 'R30',
        sheetIndex: 1,
        part: '4.7k',
        value: '4.7k',
        lcsc: '',
        footprint: '0603',
        manufacturer: '',
        description: '',
        datasheet: '',
        addIntoBom: true,
        addIntoPcb: true,
        dnp: false,
        isSimplePassive: true,
        pins: [
          { number: '1', name: '1', net: 'VDD_3V3' },
          { number: '2', name: '2', net: 'WRONG_NET' }, // split!
        ],
      },
      {
        uniqueId: '3',
        designator: 'R_DNP',
        sheetIndex: 1,
        part: '0R',
        value: 'DNP',
        lcsc: '',
        footprint: '0603',
        manufacturer: '',
        description: '',
        datasheet: '',
        addIntoBom: false,
        addIntoPcb: false,
        dnp: true,
        isSimplePassive: false,
        pins: [{ number: '1', name: '1', net: '' }],
      },
    ],
    nets: new Map(),
  };

  const diff = compareBlueprintsWithNetlist(blueprints, liveNetlist);
  assert.equal(diff.missing_components.length, 0);
  assert.equal(diff.dnp_mismatches.length, 0);
  assert.equal(diff.net_issues.length, 1);
  assert.equal(diff.net_issues[0].blueprint_net, 'ONEWIRE_DQ');
  assert.equal(diff.net_issues[0].kind, 'split');

  // Typo similarity check
  assert.equal(findSimilarNetName('1WIRE_DQ', ['GND', 'VDD_3V3', 'ONEWIRE_DQ'], 3), 'ONEWIRE_DQ');
  assert.equal(findSimilarNetName('UART_TX1', ['GND', 'UART_TX', 'VDD_3V3'], 2), 'UART_TX');
});

test('tidySchematic automatically rolls back all coordinates if post-tidy netlist changes', async () => {
  // Mock bridge where moving component breaks the simulated netlist -> auto-rollback MUST restore original coords!
  const state = {
    comp: { primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 1202, y: 500, rotation: 0 },
    wire: { primitiveId: 'w1', net: 'SIG_A', line: [1202, 500, 1242, 500] },
    netlistCalls: 0,
  };

  const mockBridge = {
    async callEda(method, args = []) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg1', name: 'P1', showTitleBlock: true };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'sh1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
          { ...state.comp },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [{ pinNumber: '1', pinName: '1', x: state.comp.x, y: state.comp.y, rotation: 0 }];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [{ ...state.wire }];
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'dmt_Schematic.getCurrentSchematicInfo') return { uuid: 's1', name: 'S1', page: [] };
      if (method === 'dmt_Schematic.getAllSchematicsInfo') return [];
      if (method === 'sch_Netlist.getNetlist') {
        state.netlistCalls++;
        // Simulate accidental disconnect on the post-move netlist read!
        const net = state.netlistCalls === 1 ? 'SIG_A' : '';
        return JSON.stringify({
          projectId: 'proj1',
          components: {
            u1: {
              props: { Designator: 'R1', 'Add into BOM': 'Yes', 'Convert to PCB': 'Yes' },
              pinInfoMap: { '1': { number: '1', name: '1', net } },
            },
          },
        });
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, props] = args;
        if (pid === 'pR1') {
          state.comp.x = props.x;
          state.comp.y = props.y;
          return { ...state.comp };
        }
      }
      if (method === 'sch_PrimitiveWire.modify') {
        const [pid, props] = args;
        if (pid === 'w1') {
          state.wire.line = props.line;
          return { ...state.wire };
        }
      }
      return true;
    },
  };

  const res = await tidySchematic(mockBridge, {
    operations: ['snap_grid', 'home_to_sheet'],
    verify_netlist: true,
    auto_rollback: true,
  });

  assert.equal(res.ok, false);
  assert.equal(res.rolled_back, true);
  // Coordinates MUST be restored to exact initial values!
  assert.equal(state.comp.x, 1202);
  assert.equal(state.comp.y, 500);
  assert.deepEqual(state.wire.line, [1202, 500, 1242, 500]);
});

test('submitModuleArtifact persists audit-report.md and archive for audit role without task_id', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-audit-test-'));
  try {
    const res = await submitModuleArtifact(tmp, {
      role: 'audit',
      audit_scope: 'project',
      verdict: 'pass',
      summary: '全工程 2 页整修并复核通过',
      report_md: '# 全工程审计报告\n\n- DRC: 0 错误\n- 蓝图对账: 100% 一致\n',
    });
    assert.equal(res.ok, true);
    assert.equal(res.verdict, 'pass');
    assert.ok(res.report_md_path?.endsWith('.eda-agent/audit-report.md'));
    assert.ok(res.archive_path?.includes('.eda-agent/audits/'));
    const written = await fs.readFile(path.join(tmp, '.eda-agent', 'audit-report.md'), 'utf8');
    assert.match(written, /DRC: 0 错误/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('auditSchematic computes real netflag bounding boxes without swapped (rot, x, y) arguments', async () => {
  const mockBridge = {
    async callEda(method) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-power', name: 'P1_Power_USB', showTitleBlock: true };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-power', name: 'P1_Power_USB', showTitleBlock: true }];
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'sh1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
          { primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 200, y: 575, rotation: 0 },
          { primitiveId: 'fGnd', componentType: 'netflag', net: 'GND', name: 'GND', x: 115, y: 575, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: '1', x: 180, y: 575, rotation: 180 },
          { pinNumber: '2', pinName: '2', x: 220, y: 575, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [{ primitiveId: 'w1', net: 'GND', line: [115, 575, 180, 575] }];
      }
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_Netlist.getNetlist') {
        return JSON.stringify({
          c1: { props: { Designator: 'R1' }, pinInfoMap: { '1': { name: '1', number: '1', net: 'GND' } } },
        });
      }
      if (method === 'sch_Drc.check') return [];
      return [];
    },
  };

  const res = await auditSchematic(mockBridge, {
    scope: 'page',
    page: 'P1_Power_USB',
    run_drc: false,
    compare_blueprints: false,
  });

  assert.equal(res.ok, true);
  const occ = res.pages[0].geometry.occupied_bbox;
  // GND flag at (115, 575, rot=0) has minX = 115 - 12 = 103, minY = 575 - 24 = 551 (NEVER -24 / 113!)
  assert.ok(occ.minX >= 100, `expected occupied_bbox.minX >= 100, got ${occ.minX}`);
  assert.ok(occ.minY >= 540, `expected occupied_bbox.minY >= 540, got ${occ.minY}`);
  assert.equal(res.summary.out_of_sheet_clusters, 0);
  assert.equal(res.summary.sheet_overflow, false);
});

test('netflag/netport recreate in eda_sch_edit & tidySchematic avoids EasyEDA modify error, plus wire_updates & include_wires', async () => {
  let seq = 1;
  const comps = [
    { primitiveId: 'sh1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
    { primitiveId: 'pR1', componentType: 'part', designator: 'R1', x: 1202, y: 500, rotation: 0 },
    {
      primitiveId: 'fVbus',
      componentType: 'netflag',
      net: 'VBUS_CONN',
      name: 'VBUS_CONN',
      x: 1242,
      y: 500,
      rotation: 270,
      mirror: false,
      component: { name: 'Power-5V' },
    },
  ];
  const wires = [{ primitiveId: 'w1', net: '', line: [1202, 500, 1242, 500] }];
  const page = { uuid: 'pg1', name: 'P1', showTitleBlock: true };

  const mockBridge = {
    async callEda(method, args = []) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { ...page };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return [{ ...page }];
      if (method === 'dmt_Schematic.modifySchematicPageName') {
        page.name = args[1];
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps.map((c) => ({ ...c }));
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const p = comps.find((c) => c.primitiveId === args[0]);
        return p ? [{ pinNumber: '1', pinName: '1', x: p.x, y: p.y, rotation: 0 }] : [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return wires.map((w) => ({ ...w }));
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_Netlist.getNetlist') {
        return JSON.stringify({
          c1: { props: { Designator: 'R1' }, pinInfoMap: { '1': { name: '1', number: '1', net: 'VBUS_CONN' } } },
        });
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, props] = args;
        const target = comps.find((c) => c.primitiveId === pid);
        if (!target) throw new Error('not found');
        if (target.componentType !== 'part') {
          throw new Error('仅当器件类型为元件时允许使用该函数进行修改');
        }
        Object.assign(target, props);
        return { ...target };
      }
      if (method === 'sch_PrimitiveComponent.createNetFlag') {
        const [ident, net, x, y, cwRot, mirror] = args;
        const newPid = `fNew_${seq++}`;
        const storedRot = (360 - cwRot) % 360;
        const created = {
          primitiveId: newPid,
          componentType: 'netflag',
          net,
          name: net,
          x,
          y,
          rotation: storedRot,
          mirror: Boolean(mirror),
          component: { name: ident },
        };
        comps.push(created);
        return { ...created };
      }
      if (method === 'sch_PrimitiveComponent.delete') {
        const ids = new Set(Array.isArray(args[0]) ? args[0] : [args[0]]);
        for (let i = comps.length - 1; i >= 0; i--) {
          if (ids.has(comps[i].primitiveId)) comps.splice(i, 1);
        }
        return true;
      }
      if (method === 'sch_PrimitiveWire.modify') {
        const [wid, props] = args;
        const w = wires.find((x) => x.primitiveId === wid);
        if (w) Object.assign(w, props);
        return w ? { ...w } : undefined;
      }
      return true;
    },
  };

  // 1. eda_schematic_summary(include_wires=true) returns wires cleanly
  const sum = await getSchematicPageSummary(mockBridge, { include_coords: true, include_wires: true });
  assert.equal(sum.ok, true);
  assert.equal(sum.wires.length, 1);
  assert.equal(sum.wires[0].primitiveId, 'w1');

  // 2. eda_sch_edit(modify) rotates netflag from 270 -> 0 AND attaches wire net label 'CC1' WITHOUT deleting wires or calling modify on netflag!
  const editRes = await editSchematicPrimitives(mockBridge, {
    action: 'modify',
    updates: [{ primitive_id: 'fVbus', rotation: 0 }],
    wire_updates: [{ wire_id: 'w1', net: 'CC1' }],
  });
  assert.equal(editRes.ok, true);
  assert.equal(editRes.modified_count, 2);
  assert.equal(wires.length, 1, 'rotating a netflag must NOT delete attached wires');
  assert.equal(wires[0].net, 'CC1');
  const flagAfterEdit = comps.find((c) => c.componentType === 'netflag');
  assert.equal(flagAfterEdit?.rotation, 0);
  assert.equal(flagAfterEdit?.net, 'VBUS_CONN');

  // 3. tidySchematic shifts cluster (including netflag) cleanly without throwing EasyEDA modify error
  const tidyRes = await tidySchematic(mockBridge, {
    operations: ['snap_grid', 'home_to_sheet'],
    verify_netlist: true,
    auto_rollback: true,
  });
  assert.equal(tidyRes.ok, true);
  assert.equal(Boolean(tidyRes.rolled_back), false);
  const flagAfterTidy = comps.find((c) => c.componentType === 'netflag');
  assert.ok(flagAfterTidy.x < 1140, `netflag should have homed into A4 sheet, got x=${flagAfterTidy.x}`);

  // 4. rename_page reuses default P1 page
  const renRes = await editSchematicPrimitives(mockBridge, {
    action: 'rename_page',
    target_page: 'P1',
    new_page_name: 'P1_Power_USB',
  });
  assert.equal(renRes.ok, true);
  assert.equal(page.name, 'P1_Power_USB');
});

test('routeOrthogonalWire enforces pin-direction lead-out >= 10 units instead of 90-degree bend at pin tip', () => {
  // Vertically stacked right-facing pins (like U4.1 and R15.2): must lead out +X first, NOT go straight vertical!
  const p1 = { x: 740, y: 400, rotation: 0, hasPinDirection: true };
  const p2 = { x: 740, y: 520, rotation: 0, hasPinDirection: true };
  const route = routeOrthogonalWire(p1, p2);
  assert.ok(Array.isArray(route) && Array.isArray(route[0]), 'should produce multi-segment lead-out route');
  const firstSeg = route[0];
  assert.equal(firstSeg[0], 740);
  assert.equal(firstSeg[1], 400);
  assert.ok(firstSeg[2] >= 750 && firstSeg[3] === 400, `first segment must exit +X >= 10 units, got ${JSON.stringify(firstSeg)}`);
  const lastSeg = route[route.length - 1];
  assert.ok(lastSeg[0] >= 750 && lastSeg[1] === 520 && lastSeg[2] === 740 && lastSeg[3] === 520, `last segment must enter p2 along +X, got ${JSON.stringify(lastSeg)}`);

  // Left-facing pins (like U4.4 -> R15.1): first step from U4.4 must go -X >= 10, never straight +Y at pin tip
  const u4Pin4 = { x: 660, y: 410, rotation: 180, hasPinDirection: true };
  const r15Pin1 = { x: 700, y: 520, rotation: 180, hasPinDirection: true };
  const route2 = routeOrthogonalWire(u4Pin4, r15Pin1);
  assert.ok(Array.isArray(route2) && Array.isArray(route2[0]));
  assert.ok(route2[0][2] <= 650 && route2[0][3] === 410, `U4.4 must exit -X >= 10 before turning up, got ${JSON.stringify(route2[0])}`);
});

test('connectSchematicNets avoids slicing through placed netflags AND skips redundant parallel U-loop wires', async () => {
  const createdWires = [];
  let wSeq = 1;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-1', name: 'P3_LED_Driver', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cR41', componentType: 'part', designator: 'R41', x: 200, y: 400, rotation: 0 },
          { primitiveId: 'cQ20', componentType: 'part', designator: 'Q20', x: 360, y: 400, rotation: 0 },
          // A VOUT netflag placed right between (220,400) and (340,400) at (280,400)
          { primitiveId: 'fVout', componentType: 'netflag', net: 'VOUT', name: 'VCC', x: 280, y: 400, rotation: 270 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cR41') {
          return [
            { pinNumber: '1', pinName: '1', x: 180, y: 400, rotation: 180 },
            { pinNumber: '2', pinName: '2', x: 220, y: 400, rotation: 0 },
          ];
        }
        if (args[0] === 'cQ20') {
          return [
            { pinNumber: '1', pinName: 'G', x: 340, y: 400, rotation: 180 },
            { pinNumber: '2', pinName: 'S', x: 360, y: 380, rotation: 270 },
          ];
        }
        return [];
      }
      if (method === 'sch_PrimitiveWire.getAll') return createdWires.map((w) => ({ ...w }));
      if (method === 'sch_PrimitiveWire.create') {
        const [line, net] = args;
        const w = { primitiveId: `w_${wSeq++}`, line, net: net ?? '' };
        createdWires.push(w);
        return { ...w };
      }
      return true;
    },
  };

  // First connect: R41.2 (220,400) -> Q20.1 (340,400) must detour around fVout at (280,400), NOT slice straight along y=400 through x=280!
  const res1 = await connectSchematicNets(mockBridge, {
    wires: [{ from: 'R41.2', to: 'Q20.1' }],
  });
  assert.equal(res1.ok, true);
  assert.ok(createdWires.length > 0);
  const slicesFlag = createdWires.some((w) => {
    const l = w.line;
    return Array.isArray(l) && l.length === 4 && l[1] === 400 && l[3] === 400 && Math.min(l[0], l[2]) < 280 && Math.max(l[0], l[2]) > 280;
  });
  assert.equal(slicesFlag, false, `wire should detour around VOUT flag at (280,400), got ${JSON.stringify(createdWires)}`);

  // Second connect between same already-connected pins must be skipped (anti-U-loop guard!)
  const countBefore = createdWires.length;
  const res2 = await connectSchematicNets(mockBridge, {
    wires: [{ from: 'R41.2', to: 'Q20.1' }],
  });
  assert.equal(res2.ok, true);
  assert.equal(createdWires.length, countBefore, 'duplicate connect must not add redundant U-loop wires');
  assert.ok((res2.style_corrections ?? []).some((s) => s.includes('防自环跳过')));
});

test('tidySchematic uses two-phase atomic wire delete+recreate preserving net labels on shift AND rollback', async () => {
  let seq = 1;
  let wireModifyCalled = false;
  let forceBreakNetlistAfterMove = true;
  const comps = [
    { primitiveId: 'cU1', componentType: 'part', designator: 'U1', x: 1220, y: 500, rotation: 0 },
  ];
  let wires = [
    // Multi-branch named wire (CC1) like real EasyEDA Pro flat 8-number line
    { primitiveId: 'wCC1', net: 'CC1', line: [1180, 500, 1210, 500, 1210, 500, 1210, 540] },
  ];

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-1', name: 'P1', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return comps.map((c) => ({ ...c }));
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const u = comps[0];
        return [{ pinNumber: '1', pinName: 'CC1', x: u.x - 10, y: u.y, rotation: 180 }];
      }
      if (method === 'sch_PrimitiveWire.getAll') return wires.map((w) => ({ ...w }));
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_Netlist.getNetlist') {
        const moved = comps[0].x !== 1220;
        if (moved && forceBreakNetlistAfterMove) {
          return JSON.stringify({
            projectId: 'p1',
            components: {
              cU1: { props: { Designator: 'U1' }, pinInfoMap: { '1': { number: '1', name: 'CC1', net: '$1N99' } } },
              cR1: { props: { Designator: 'R1' }, pinInfoMap: { '1': { number: '1', name: '1', net: 'CC1' } } },
            },
          });
        }
        return JSON.stringify({
          projectId: 'p1',
          components: {
            cU1: { props: { Designator: 'U1' }, pinInfoMap: { '1': { number: '1', name: 'CC1', net: 'CC1' } } },
            cR1: { props: { Designator: 'R1' }, pinInfoMap: { '1': { number: '1', name: '1', net: 'CC1' } } },
          },
        });
      }
      if (method === 'sch_PrimitiveComponent.modify') {
        const [pid, props] = args;
        const c = comps.find((x) => x.primitiveId === pid);
        if (c) Object.assign(c, props);
        return { ...c };
      }
      if (method === 'sch_PrimitiveWire.modify') {
        wireModifyCalled = true;
        throw new Error('tidySchematic must not use in-place sch_PrimitiveWire.modify');
      }
      if (method === 'sch_PrimitiveWire.delete') {
        const ids = new Set(Array.isArray(args[0]) ? args[0] : [args[0]]);
        wires = wires.filter((w) => !ids.has(w.primitiveId));
        return true;
      }
      if (method === 'sch_PrimitiveWire.create') {
        const [line, net] = args;
        const w = { primitiveId: `w_new_${seq++}`, line, net: net ?? '' };
        wires.push(w);
        return { ...w };
      }
      return true;
    },
  };

  // Case 1: Rollback path restores both segments AND preserves net='CC1' without calling wire.modify
  const rbRes = await tidySchematic(mockBridge, {
    operations: ['home_to_sheet'],
    verify_netlist: true,
    auto_rollback: true,
  });
  assert.equal(rbRes.ok, false);
  assert.equal(rbRes.rolled_back, true);
  assert.equal(wireModifyCalled, false);
  assert.equal(comps[0].x, 1220);
  assert.equal(wires.length, 2, 'original 2 segments should be restored cleanly');
  assert.ok(wires.some((w) => w.net === 'CC1' && w.line[0] === 1180 && w.line[2] === 1210), `CC1 net label & coords must survive rollback: ${JSON.stringify(wires)}`);

  // Case 2: Successful shift translates all segments AND keeps net='CC1'
  forceBreakNetlistAfterMove = false;
  const okRes = await tidySchematic(mockBridge, {
    operations: ['home_to_sheet'],
    verify_netlist: true,
    auto_rollback: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(wireModifyCalled, false);
  assert.ok(comps[0].x < 1220);
  assert.ok(wires.some((w) => w.net === 'CC1'), 'CC1 net label must be preserved after shift');
});

test('auditSchematic keeps blueprint clustering when compare_blueprints=false, detects wire body intrusion, and audit role blocks BOM deletion', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-audit-bp-'));
  try {
    const modDir = path.join(tmpDir, '.eda-agent', 'modules', 'T3-led');
    await fs.mkdir(modDir, { recursive: true });
    await fs.writeFile(
      path.join(modDir, 'circuit.yaml'),
      [
        'task_id: T3-led',
        'module: LED Array',
        'ports: []',
        'components:',
        '  - ref: LED20',
        '    value: White',
        '    pkg: 0805',
        '    lcsc: C51933312',
        '  - ref: R32',
        '    value: 100R',
        '    pkg: 0805',
        '    lcsc: C17408',
        '  - ref: C99',
        '    value: 100nF',
        '    pkg: 0805',
        '    lcsc: C49678',
        'nets:',
        '  LED_B20:',
        '    - LED20.2',
        '    - R32.1',
      ].join('\n'),
      'utf8',
    );

    let activePage = 'pg-2';
    const pages = [
      { uuid: 'pg-1', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } },
      { uuid: 'pg-2', name: 'P3_LED', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } },
    ];
    const p3Comps = [
      { primitiveId: 'cLED20', componentType: 'part', designator: 'LED20', x: 860, y: 760, rotation: 180 },
      { primitiveId: 'cR32', componentType: 'part', designator: 'R32', x: 930, y: 760, rotation: 0 },
      // C99 is physically disconnected from LED20/R32 (only shares blueprint T3-led) — proves blueprint clustering works even when compare_blueprints=false!
      { primitiveId: 'cC99', componentType: 'part', designator: 'C99', x: 500, y: 500, rotation: 0 },
      { primitiveId: 'fGnd', componentType: 'netflag', net: 'GND', name: 'GND', x: 960, y: 720, rotation: 0 },
    ];
    let p3Wires = [
      // Intruding wire: segment [860,760 -> 880,760] plunges into LED20 center (860,760)
      { primitiveId: 'wBadLed', net: 'LED_B20', line: [910, 760, 880, 760, 860, 760, 880, 760] },
    ];

    const mockBridge = {
      async callEda(method, args) {
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return pages;
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return pages.find((p) => p.uuid === activePage);
        if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: activePage };
        if (method === 'dmt_EditorControl.openDocument') {
          activePage = args[0];
          return true;
        }
        if (method === 'sch_PrimitiveComponent.getAll') {
          return activePage === 'pg-2' ? p3Comps.map((c) => ({ ...c })) : [];
        }
        if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
          if (args[0] === 'cLED20') {
            return [
              { pinNumber: '1', pinName: 'A', x: 840, y: 760, rotation: 180 },
              { pinNumber: '2', pinName: 'C', x: 880, y: 760, rotation: 0 },
            ];
          }
          if (args[0] === 'cR32') {
            return [
              { pinNumber: '1', pinName: '1', x: 910, y: 760, rotation: 180 },
              { pinNumber: '2', pinName: '2', x: 950, y: 760, rotation: 0 },
            ];
          }
          if (args[0] === 'cC99') {
            return [
              { pinNumber: '1', pinName: '1', x: 500, y: 520, rotation: 90 },
              { pinNumber: '2', pinName: '2', x: 500, y: 480, rotation: 270 },
            ];
          }
          return [];
        }
        if (method === 'sch_PrimitiveWire.getAll') return activePage === 'pg-2' ? p3Wires.map((w) => ({ ...w })) : [];
        if (method === 'sch_PrimitiveRectangle.getAll') return [];
        if (method === 'sch_PrimitiveText.getAll') return [];
        if (method === 'sch_PrimitivePolygon.getAll') return [];
        if (method === 'sch_PrimitiveAttribute.getAll') return [];
        if (method === 'sch_Netlist.getNetlist') return JSON.stringify({});
        if (method === 'sch_PrimitiveWire.delete') {
          const ids = new Set(Array.isArray(args[0]) ? args[0] : [args[0]]);
          p3Wires = p3Wires.filter((w) => !ids.has(w.primitiveId));
          return true;
        }
        return true;
      },
    };

    // 1. auditSchematic(compare_blueprints=false) still groups LED20 + R32 into 1 blueprint cluster AND flags wBadLed intrusion
    const aud = await auditSchematic(mockBridge, {
      scope: 'page',
      page: 'P3_LED',
      compare_blueprints: false,
      run_drc: false,
      cwd: tmpDir,
    });
    assert.equal(aud.ok, true);
    assert.equal(aud.pages[0].geometry.cluster_count, 1);
    assert.equal(aud.pages[0].geometry.clusters[0].id, 'T3-led');
    assert.equal(aud.summary.wire_intrusion_issues, 1);
    assert.equal(aud.pages[0].geometry.wire_intrusion_issues[0].wire_id, 'wBadLed');
    assert.equal(aud.pages[0].geometry.wire_intrusion_issues[0].ref, 'LED20');

    // 2. getSchematicPageSummary(target_page='P1_Power') switches to P1_Power cleanly
    const sumP1 = await getSchematicPageSummary(mockBridge, { target_page: 'P1_Power' });
    assert.equal(sumP1.ok, true);
    assert.equal(sumP1.page.name, 'P1_Power');

    // 3. audit role is blocked from deleting BOM parts (by designator or primitive_id), but allowed to delete wires!
    const blocked1 = await editSchematicPrimitives(mockBridge, {
      role: 'audit',
      target_page: 'P3_LED',
      action: 'delete',
      designators: ['LED20'],
    });
    assert.equal(blocked1.ok, false);
    const blocked2 = await editSchematicPrimitives(mockBridge, {
      role: 'audit',
      target_page: 'P3_LED',
      action: 'delete',
      primitive_ids: ['cR32'],
    });
    assert.equal(blocked2.ok, false);
    const allowedWireDel = await editSchematicPrimitives(mockBridge, {
      role: 'audit',
      target_page: 'P3_LED',
      action: 'delete',
      wire_ids: ['wBadLed'],
    });
    assert.equal(allowedWireDel.ok, true);
    assert.equal(p3Wires.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('checkHardPlacementCollisions allows compact clean layouts (dy=20 divider, 10-unit cap/MOSFET) while still blocking real overlaps', () => {
  const safeArea = computeSheetSafeArea([], {
    titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } },
  });
  const mkObs = (ref, pinCount, minX, minY, maxX, maxY) => ({
    ref,
    primitiveId: `p_${ref}`,
    pinCount,
    bodyBBox: { minX: minX + 5, minY: minY + 5, maxX: maxX - 5, maxY: maxY - 5 },
    fullBBox: { minX, minY, maxX, maxY },
  });

  // 1. R12 & R13 stacked vertically with dy=20 (voltage divider) -> MUST NOT hard-block!
  const r12 = mkObs('R12', 2, 190, 500, 210, 540);
  const r13 = mkObs('R13', 2, 190, 440, 210, 480); // gap dy = 20
  assert.deepEqual(checkHardPlacementCollisions([], [r12, r13], safeArea), []);

  // 2. 3-pin MOSFET Q20 & gate resistor R40 at dist=10 -> MUST NOT hard-block!
  const q20 = mkObs('Q20', 3, 300, 400, 340, 440);
  const r40 = mkObs('R40', 2, 250, 410, 290, 430); // gap dx = 10
  assert.deepEqual(checkHardPlacementCollisions([q20], [r40], safeArea), []);

  // 3. 8-pin IC U6 & decoupling cap C21 at dist=10 -> MUST NOT hard-block!
  const u6 = mkObs('U6', 8, 400, 500, 480, 580);
  const c21 = mkObs('C21', 2, 490, 520, 510, 560); // gap dx = 10
  assert.deepEqual(checkHardPlacementCollisions([u6], [c21], safeArea), []);

  // 4. Glued dy=5 vertical passives STILL hard-blocked!
  const rBad = mkObs('R99', 2, 190, 455, 210, 495); // gap to r12 (minY=500) is dy=5
  const blockers = checkHardPlacementCollisions([r12], [rBad], safeArea);
  assert.ok(blockers.some((b) => b.includes('纵向阻容顶头过挤')));
});

test('schematic worktree isolation: ensureOrCreateSchematicPage, FIFO createCanvasMutex, and getComponentPins(target_page)', async () => {
  // 1. Test FIFO canvas mutex strictly serializes concurrent page writes and survives errors
  const withLock = createCanvasMutex();
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  const task = (label, delayMs, shouldFail = false) =>
    withLock(async () => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      order.push(`start:${label}`);
      await new Promise((r) => setTimeout(r, delayMs));
      order.push(`end:${label}`);
      inFlight--;
      if (shouldFail) throw new Error(`boom:${label}`);
      return label;
    });

  const [r1, r2, r3] = await Promise.allSettled([
    task('P1', 20, false),
    task('P2', 10, true),
    task('P3', 5, false),
  ]);
  assert.equal(maxInFlight, 1, 'canvas mutex must allow at most 1 active page operation at a time');
  assert.deepEqual(order, ['start:P1', 'end:P1', 'start:P2', 'end:P2', 'start:P3', 'end:P3']);
  assert.equal(r1.status, 'fulfilled');
  assert.equal(r2.status, 'rejected');
  assert.equal(r3.status, 'fulfilled');

  // 2. Test ensureOrCreateSchematicPage: rename blank P1 -> reuse P1_Power -> create P2_Breath -> getComponentPins(target_page)
  let seq = 1;
  let activeUuid = 'pg-1';
  const pages = [{ uuid: 'pg-1', name: 'P1', parentSchematicUuid: 'sch-1' }];
  const compsByPage = new Map([['pg-1', []]]);

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') return pages.map((p) => ({ ...p }));
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        const cur = pages.find((p) => p.uuid === activeUuid);
        return cur ? { ...cur } : undefined;
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: activeUuid };
      if (method === 'dmt_EditorControl.openDocument') {
        activeUuid = args[0];
        return true;
      }
      if (method === 'dmt_Schematic.modifySchematicPageName') {
        const p = pages.find((x) => x.uuid === args[0]);
        if (p) p.name = args[1];
        return true;
      }
      if (method === 'dmt_Schematic.createSchematicPage') {
        const id = `pg-new-${seq++}`;
        pages.push({ uuid: id, name: `P${pages.length + 1}`, parentSchematicUuid: args[0] });
        compsByPage.set(id, []);
        return id;
      }
      if (method === 'sch_PrimitiveComponent.getAll') return compsByPage.get(activeUuid) ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cU3') {
          return [{ pinNumber: '1', pinName: 'GND', x: 300, y: 400, rotation: 180 }];
        }
        return [];
      }
      if (method === 'sch_Netlist.getNetlist') return JSON.stringify({});
      return true;
    },
  };

  // Renames blank P1 to P1_Power
  const p1 = await ensureOrCreateSchematicPage(mockBridge, 'P1_Power');
  assert.equal(p1.ok, true);
  assert.equal(p1.action, 'renamed_blank');
  assert.equal(p1.pageName, 'P1_Power');
  assert.equal(pages.length, 1);

  // Reuses P1_Power when requested again
  const p1Again = await ensureOrCreateSchematicPage(mockBridge, 'P1_Power');
  assert.equal(p1Again.ok, true);
  assert.equal(p1Again.action, 'reused');
  assert.equal(p1Again.pageUuid, 'pg-1');

  // Creates P2_Breath as a brand new page
  const p2 = await ensureOrCreateSchematicPage(mockBridge, 'P2_Breath');
  assert.equal(p2.ok, true);
  assert.equal(p2.action, 'created');
  assert.equal(p2.pageName, 'P2_Breath');
  assert.equal(pages.length, 2);

  // Put U3 on P2_Breath, switch active tab back to P1_Power, then query getComponentPins(target_page='P2_Breath')
  compsByPage.get(p2.pageUuid).push({
    primitiveId: 'cU3',
    componentType: 'part',
    designator: 'U3',
    x: 320,
    y: 400,
    rotation: 0,
  });
  activeUuid = 'pg-1';
  const pinRes = await getComponentPins(mockBridge, {
    target_page: 'P2_Breath',
    designators: ['U3'],
  });
  assert.equal(pinRes.ok, true);
  assert.equal(pinRes.components[0].designator, 'U3');
  assert.equal(activeUuid, p2.pageUuid);
});

test('0.1-inch 2D grid A* allows clean collinear perpendicular tap AND forbids 180-degree hair-spikes on offset routes', () => {
  // Flush collinear tap: U1.1 (610,630, LEFT 180°) -> R6.1 (420,630, UP 90°) connects straight cleanly without ear detour
  const flushRoute = routeOrthogonalWire(
    { x: 610, y: 630, rotation: 180, hasPinDirection: true },
    { x: 420, y: 630, rotation: 90, hasPinDirection: true },
  );
  const flushSegs = Array.isArray(flushRoute[0]) ? flushRoute : [flushRoute];
  assert.deepEqual(flushSegs, [[610, 630, 420, 630]]);

  // Offset horizontal-to-vertical pins: U1.1 (610,630, LEFT 180°) -> R6.1 (420,610, UP 90°)
  const route = routeOrthogonalWire(
    { x: 610, y: 630, rotation: 180, hasPinDirection: true },
    { x: 420, y: 610, rotation: 90, hasPinDirection: true },
  );
  const segs = Array.isArray(route[0]) ? route : [route];
  assert.ok(segs.length >= 2, `expected routed polyline, got ${JSON.stringify(segs)}`);

  // Verify NO 180-degree reversal / hair spike between consecutive segments
  for (let i = 1; i < segs.length; i++) {
    const [ax, ay, bx, by] = segs[i - 1];
    const [cx, cy, dx, dy] = segs[i];
    const dot = (bx - ax) * (dx - cx) + (by - ay) * (dy - cy);
    assert.ok(dot >= -0.01, `forbidden 180-degree backtrack between seg ${i - 1} and ${i}: ${JSON.stringify(segs)}`);
  }

  // Verify departure leaves U1.1 LEFT by >= 10 units and arrives into R6.1 DOWN from above by >= 10 units
  const first = segs[0];
  assert.equal(first[1], 630);
  assert.ok(first[0] - first[2] >= 10, `expected >= 10 LEFT lead-out from U1.1, got ${JSON.stringify(first)}`);
  const last = segs[segs.length - 1];
  assert.equal(last[0], 420);
  assert.equal(last[2], 420);
  assert.ok(last[1] - last[3] >= 10, `expected >= 10 DOWN arrival into R6.1 from above, got ${JSON.stringify(last)}`);

  // Verify every single coordinate is an integer multiple of 10 (0.1 inch)
  for (const s of segs) {
    for (const v of s) {
      assert.equal(v % 10, 0, `expected 0.1-inch 10-grid coord, got ${v} in ${JSON.stringify(segs)}`);
    }
  }
});

test('same-net multi-target trunk tapping eliminates parallel VBUS double-track railways AND draws clean R1/D2 T-branch', async () => {
  const createdWires = [];
  let wireSeq = 0;
  const comps = [
    { primitiveId: 'cJ1', componentType: 'part', designator: 'J1', x: 155, y: 505, rotation: 0 },
    { primitiveId: 'cD1', componentType: 'part', designator: 'D1', x: 300, y: 640, rotation: 270 },
    { primitiveId: 'cR1', componentType: 'part', designator: 'R1', x: 340, y: 490, rotation: 270 },
    { primitiveId: 'cD2', componentType: 'part', designator: 'D2', x: 400, y: 490, rotation: 270 },
  ];
  const pinMap = {
    cJ1: [
      { pinNumber: 'A4B9', pinName: 'VBUS', x: 190, y: 550, rotation: 0 },
      { pinNumber: 'A5', pinName: 'CC1', x: 190, y: 530, rotation: 0 },
      { pinNumber: 'B4A9', pinName: 'VBUS', x: 190, y: 460, rotation: 0 },
    ],
    cD1: [
      { pinNumber: '1', pinName: '1', x: 300, y: 660, rotation: 90 },
      { pinNumber: '2', pinName: '2', x: 300, y: 620, rotation: 270 },
    ],
    cR1: [
      { pinNumber: '1', pinName: '1', x: 340, y: 510, rotation: 90 },
      { pinNumber: '2', pinName: '2', x: 340, y: 470, rotation: 270 },
    ],
    cD2: [
      { pinNumber: '1', pinName: '1', x: 400, y: 510, rotation: 90 },
      { pinNumber: '2', pinName: '2', x: 400, y: 470, rotation: 270 },
    ],
  };

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg1', name: 'P1' };
      if (method === 'sch_PrimitiveComponent.getAll') return comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinMap[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return createdWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++wireSeq}`, line: args[0], net: args[1] };
        createdWires.push(w);
        return w;
      }
      return true;
    },
  };

  // Connect B4A9->D1.1 then A4B9->D1.1 (unnamed VBUS!) + J1.A5->R1.1 then R1.1->D2.1 (CC1 trunk!)
  const res = await connectSchematicNets(mockBridge, {
    wires: [
      { from: 'J1.B4A9', to: 'D1.1' },
      { from: 'J1.A4B9', to: 'D1.1' },
      { from: 'J1.A5', to: 'R1.1' },
      { from: 'R1.1', to: 'D2.1' },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(createdWires.length, 4);

  // Wire 2 (J1.A4B9 -> VBUS trunk) MUST tap directly into Wire 1's trunk (NOT run a second parallel rail all the way to D1.1 (300,660)!)
  const w2Line = createdWires[1].line;
  const w2Segs = Array.isArray(w2Line[0]) ? w2Line : [w2Line];
  const w2Last = w2Segs[w2Segs.length - 1];
  assert.ok(
    !(w2Last[2] === 300 && w2Last[3] === 660),
    `expected J1.A4B9 to T-tap into VBUS trunk mid-way instead of running a parallel rail to D1.1, got ${JSON.stringify(w2Segs)}`,
  );

  // Wire 3 (J1.A5 -> R1.1) runs clean horizontal trunk y=530 and drops straight into R1.1 (340,510)
  const w3Line = createdWires[2].line;
  const w3Segs = Array.isArray(w3Line[0]) ? w3Line : [w3Line];
  assert.deepEqual(w3Segs, [
    [190, 530, 340, 530],
    [340, 530, 340, 510],
  ]);

  // Wire 4 (R1.1 -> D2.1) extends the y=530 horizontal trunk cleanly to (400,530) -> (400,510)!
  const w4Line = createdWires[3].line;
  const w4Segs = Array.isArray(w4Line[0]) ? w4Line : [w4Line];
  const w4HasMainRail530 = w4Segs.some((s) => s[1] === 530 && s[3] === 530);
  assert.ok(
    w4HasMainRail530,
    `expected D2.1 to join main horizontal trunk y=530 (Figure 2!), got ${JSON.stringify(w4Segs)}`,
  );
});

test('snapOriginToPinGrid snaps offset-5 symbols (like J1) onto 0.1-inch grid AND audit catches wire slicing across component body', async () => {
  // 1. snapOriginToPinGrid shifts J1-like symbol (pins at x=35, y=55..45) by (+5, +5) -> pins land on 10-grid!
  const j1Geom = {
    pins: [
      { pinNumber: 'A1B12', pinName: 'GND', x: 35, y: 55, rotation: 0 },
      { pinNumber: 'A4B9', pinName: 'VBUS', x: 35, y: 45, rotation: 0 },
      { pinNumber: '1', pinName: 'EH', x: -35, y: -55, rotation: 180 },
    ],
    bodyBBox: { minX: -20, minY: -70, maxX: 20, maxY: 70 },
    fullBBox: { minX: -35, minY: -70, maxX: 35, maxY: 70 },
  };
  const snapped = snapOriginToPinGrid(150, 500, j1Geom, 0, false, 10);
  assert.equal((snapped.x + 35) % 10, 0);
  assert.equal((snapped.y + 55) % 10, 0);

  // 2. analyzeLayoutCollisions warns when two vertical 2-pin passives sit side-by-side at center dx=30 (R1 & D2!)
  const safeArea = computeSheetSafeArea([], { titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } });
  const crowdWarn = analyzeLayoutCollisions(
    [
      {
        ref: 'R1',
        primitiveId: 'cR1',
        x: 340,
        y: 500,
        rotation: 270,
        mirror: false,
        pinCount: 2,
        bodyBBox: { minX: 334, minY: 490, maxX: 346, maxY: 510 },
        fullBBox: { minX: 334, minY: 480, maxX: 346, maxY: 520 },
      },
      {
        ref: 'D2',
        primitiveId: 'cD2',
        x: 370,
        y: 500,
        rotation: 270,
        mirror: false,
        pinCount: 2,
        bodyBBox: { minX: 364, minY: 490, maxX: 376, maxY: 510 },
        fullBBox: { minX: 364, minY: 480, maxX: 376, maxY: 520 },
      },
    ],
    safeArea,
  );
  assert.ok(
    crowdWarn.some((w) => w.includes('并排竖直') && w.includes('R1') && w.includes('D2')),
    `expected side-by-side vertical crowding warning, got ${JSON.stringify(crowdWarn)}`,
  );

  // 3. auditSchematic detects a wire segment slicing straight across D3 body (even when both wire endpoints are far outside!)
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg1', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } }];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg1', name: 'P1_Power', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } };
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg1' };
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [{ primitiveId: 'cD3', componentType: 'part', designator: 'D3', x: 230, y: 445, rotation: 270 }];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: '1', x: 230, y: 465, rotation: 90 },
          { pinNumber: '2', pinName: '2', x: 230, y: 425, rotation: 270 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        // Horizontal VBUS wire at y=445 slicing straight across D3 center (230, 445)!
        return [{ primitiveId: 'wVbusSlice', net: 'VBUS', line: [180, 445, 280, 445] }];
      }
      if (
        method === 'sch_PrimitiveRectangle.getAll' ||
        method === 'sch_PrimitiveText.getAll' ||
        method === 'sch_PrimitivePolygon.getAll' ||
        method === 'sch_PrimitiveAttribute.getAll'
      ) {
        return [];
      }
      if (method === 'sch_Netlist.getNetlist') return JSON.stringify({});
      return true;
    },
  };
  const aud = await auditSchematic(mockBridge, {
    scope: 'page',
    page: 'P1_Power',
    compare_blueprints: false,
    run_drc: false,
  });
  assert.equal(aud.ok, true);
  assert.equal(aud.summary.wire_intrusion_issues, 1);
  assert.equal(aud.pages[0].geometry.wire_intrusion_issues[0].ref, 'D3');
  assert.ok(aud.pages[0].geometry.wire_intrusion_issues[0].detail.includes('横穿'));
});

test('renameSchematicPageVerified waits on DMT_Project.waitForReady and retries when first async rename fails (T3 fix)', async () => {
  const pages = [{ uuid: 'pg-new', name: 'P3', parentSchematicUuid: 'sch-1' }];
  let waitCalls = 0;
  let renameAttempts = 0;

  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Project.waitForReady') {
        waitCalls++;
        return true;
      }
      if (method === 'dmt_Schematic.modifySchematicPageName') {
        renameAttempts++;
        // Simulate EasyEDA Pro async tree rejecting attempt #1, succeeding on attempt #2
        if (renameAttempts === 1) return false;
        const p = pages.find((x) => x.uuid === args[0]);
        if (p) p.name = args[1];
        return true;
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return pages.map((p) => ({ ...p }));
      }
      return true;
    },
  };

  const res = await renameSchematicPageVerified(mockBridge, 'pg-new', 'P3_Mode_LED');
  assert.equal(res.ok, true);
  assert.equal(res.actualName, 'P3_Mode_LED');
  assert.equal(renameAttempts, 2);
  assert.ok(waitCalls >= 4, `expected waitForReady barriers before & after rename, got ${waitCalls}`);
});

test('EdaBridge prefers CLI transport when available, falls back seamlessly to WS, and parses session title', async () => {
  assert.deepEqual(parseSessionTitle('再来一次555 | 嘉立创EDA(专业版) - V4.1.126'), {
    projectName: '再来一次555',
    edaVersion: '4.1.126',
  });

  let cliCalls = 0;
  let cliAlive = true;
  const fakeCli = {
    isAvailable: () => true,
    getStatus: () => ({
      available: true,
      connected: cliAlive,
      executable: 'C:/Program Files/lceda-pro/lceda-pro.exe',
      edition: 'lceda-pro',
      version: '4.1.126',
      sessionId: cliAlive ? 'sess-1' : null,
      sessionOrigin: 'user',
      sessionTitle: '再来一次555 | 嘉立创EDA(专业版) - V4.1.126',
      projectName: '再来一次555',
      lastError: null,
    }),
    probeSession: async () =>
      cliAlive ? { sessionId: 'sess-1', origin: 'user', title: '再来一次555 | 嘉立创EDA(专业版) - V4.1.126' } : null,
    callEda: async (method) => {
      if (!cliAlive) throw new Error('EasyEDA Pro CLI 未发现活跃编辑器窗口');
      cliCalls++;
      return { via: 'cli', method };
    },
    evalScript: async () => ({ ok: true }),
    callCliCommand: async () => ({ ok: true }),
    dispose: () => {},
  };

  const bridge = new EdaBridge(
    () => {},
    () => {},
    { mode: 'auto', cliTransport: fakeCli },
  );
  const okProbe = await bridge.probeCliNow(true);
  assert.equal(okProbe, true);
  assert.equal(bridge.getContext().connected, true);
  assert.equal(bridge.getContext().projectName, '再来一次555');
  assert.equal(bridge.getTransportInfo().activeTransport, 'cli');

  const r1 = await bridge.callEda('dmt_Project.getCurrentProjectInfo', []);
  assert.deepEqual(r1, { via: 'cli', method: 'dmt_Project.getCurrentProjectInfo' });
  assert.equal(cliCalls, 1);

  // When CLI session disappears, bridge marks CLI disconnected cleanly
  cliAlive = false;
  const r2Probe = await bridge.probeCliNow(true);
  assert.equal(r2Probe, false);
  assert.equal(bridge.getTransportInfo().activeTransport, 'none');
});

test('cross-page getComponentPins uses zero-tab-switch Source API while getSchematicPageSummary reads full NetPorts/Texts/Value AND createCanvasMutex skips cancelled waiters', async () => {
  let switchCalls = 0;
  let activePageUuid = 'pg-2';
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Project.getCurrentProjectInfo') return { uuid: 'proj-1' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return activePageUuid === 'pg-1'
          ? { uuid: 'pg-1', name: 'P1_Power', parentSchematicName: 'Schematic1' }
          : { uuid: 'pg-2', name: 'P2_Breath', parentSchematicName: 'Schematic1' };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [
          { uuid: 'pg-1', name: 'P1_Power', parentSchematicName: 'Schematic1' },
          { uuid: 'pg-2', name: 'P2_Breath', parentSchematicName: 'Schematic1' },
        ];
      }
      if (method === 'dmt_Schematic.getAllSchematicsInfo') {
        return [{
          name: 'Schematic1',
          page: [
            { uuid: 'pg-1', name: 'P1_Power' },
            { uuid: 'pg-2', name: 'P2_Breath' },
          ],
        }];
      }
      if (method === 'dmt_EditorControl.openDocument') {
        switchCalls++;
        activePageUuid = args[0];
        return true;
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          {
            componentType: 'part',
            primitiveId: 'cU1',
            designator: 'U1',
            x: 670,
            y: 600,
            rotation: 0,
            otherProperty: { Value: 'MSPM0G3507', 'Supplier Part': 'C22389960' },
          },
          { componentType: 'netflag', primitiveId: 'f1', net: 'GND', x: 300, y: 400, rotation: 0 },
          {
            componentType: 'netport',
            primitiveId: 'np1',
            net: 'BP_J1_2',
            x: 330,
            y: 610,
            rotation: 0,
            otherProperty: { Description: 'netport-bi' },
          },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [{ primitiveId: 'w1', net: 'VBUS', line: [190, 550, 300, 550] }];
      }
      if (method === 'sch_PrimitiveText.getAll') {
        return [{ primitiveId: 't1', content: '电源模块说明', x: 100, y: 700 }];
      }
      if (method === 'sch_Document.getElementsInRegion') {
        assert.equal(args[0].pageName, 'P1_Power');
        return {
          ok: true,
          value: [
            { type: 'Component', primitiveId: 'cU1', designator: 'U1', x: 670, y: 600, rotation: 0 },
            { type: 'Wire', primitiveId: 'w1', net: 'VBUS', line: [[190, 550], [300, 550]] },
            { type: 'NetFlag', primitiveId: 'f1', net: 'GND', x: 300, y: 400, rotation: 0 },
          ],
        };
      }
      if (method === 'sch_SourcePin.getGeometry') {
        return {
          ok: true,
          value: [
            {
              pinId: 'cU1-e4',
              pinNumber: '1',
              pinName: 'TS',
              x: 610,
              y: 630,
              side: 'left',
              length: 20,
              direction: 'IN',
              bodyBBox: { minX: 630, minY: 520, maxX: 710, maxY: 670 },
            },
          ],
        };
      }
      if (method === 'sch_Netlist.getNetlist') return JSON.stringify({});
      return [];
    },
  };

  // 1. getComponentPins stays zero-tab-switch via Source API
  const pins = await getComponentPins(mockBridge, { target_page: 'P1_Power', designators: ['U1'] });
  assert.equal(pins.ok, true);
  assert.equal(pins.via, 'source_no_tab_switch');
  assert.equal(pins.components[0].pins[0].direction, 'IN');
  assert.equal(pins.components[0].pins[0].side, 'left');
  assert.deepEqual(pins.components[0].body_bbox, { minX: 630, minY: 520, maxX: 710, maxY: 670 });
  assert.equal(switchCalls, 0, 'cross-page getComponentPins must NOT switch active tab');

  // 2. getSchematicPageSummary switches to target_page instead of lossy getElementsInRegion so NetPorts/Texts/Value are never dropped!
  const sum = await getSchematicPageSummary(mockBridge, { target_page: 'P1_Power', include_wires: true, include_coords: true });
  assert.equal(sum.ok, true);
  assert.equal(sum.page.name, 'P1_Power');
  assert.equal(sum.counts.parts_total, 1);
  assert.equal(sum.counts.netports_unique, 1, 'NetPorts must NEVER be silently dropped on cross-page summary');
  assert.equal(sum.netports[0].name, 'BP_J1_2');
  assert.equal(sum.parts[0].lcsc, 'C22389960');
  assert.equal(sum.texts.length, 1);
  assert.equal(sum.counts.wires, 1);
  assert.equal(switchCalls, 1);

  // 3. createCanvasMutex skips cancelled queued waiters immediately without blocking later live callers
  const withLock = createCanvasMutex();
  let releaseFirst;
  const firstHold = new Promise((r) => { releaseFirst = r; });
  const executed = [];
  let cancelledFlag = false;

  const p1 = withLock(async () => {
    executed.push('first');
    await firstHold;
    return 'ok1';
  });
  const p2 = withLock(
    async () => {
      executed.push('should-not-run');
      return 'bad';
    },
    { isCancelled: () => cancelledFlag },
  );
  const p3 = withLock(async () => {
    executed.push('third');
    return 'ok3';
  });

  // Simulate HTTP client #2 timing out / disconnecting while waiting behind #1
  cancelledFlag = true;
  releaseFirst();

  assert.equal(await p1, 'ok1');
  await assert.rejects(p2, (err) => err instanceof CanvasLockCancelledError);
  assert.equal(await p3, 'ok3');
  assert.deepEqual(executed, ['first', 'third']);
});

test('eda_sch_connect marks no_connect pins via SCH_SourcePin.setNoConnect AND analyzeElectricalIntent flags E008/I001/I002', async () => {
  const ncCalls = [];
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Project.getCurrentProjectInfo') return { uuid: 'proj-1' };
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg-1', name: 'P1_Power' };
      if (method === 'dmt_Schematic.getAllSchematicsInfo') {
        return [{ name: 'Schematic1', page: [{ uuid: 'pg-1', name: 'P1_Power' }] }];
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [{ primitiveId: 'cJ1', componentType: 'part', designator: 'J1', x: 155, y: 505, rotation: 0 }];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { primitiveId: 'cJ1-e8', pinNumber: 'B8', pinName: 'SBU2', x: 190, y: 540, rotation: 0 },
          { primitiveId: 'cJ1-e7', pinNumber: 'B7', pinName: 'DN2', x: 190, y: 520, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_SourcePin.setNoConnect') {
        ncCalls.push(args[0]);
        return { ok: true, value: { primitiveId: args[0].primitiveId, pinId: args[0].pinId, noConnect: true } };
      }
      return true;
    },
  };

  const conn = await connectSchematicNets(mockBridge, { no_connect: ['J1.B8', 'J1.B7'] });
  assert.equal(conn.ok, true);
  assert.equal(conn.created.no_connects, 2);
  assert.deepEqual(conn.no_connect_pins, ['J1.B8', 'J1.B7']);
  assert.equal(ncCalls.length, 2);
  assert.equal(ncCalls[0].pinId, 'cJ1-e8');

  // Verify analyzeElectricalIntent catches E008 + I001 (LED + polarized cap, exempting TVS) + I002
  const nl = {
    components: [
      {
        designator: 'U1', name: 'MCU', value: 'MCU', mpn: 'MCU', dnp: false,
        pins: [
          { number: '1', name: 'VCC', net: 'VDD_3V3' },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'OUT1', net: 'SIG_X' },
          { number: '4', name: 'P4', net: 'N4' },
          { number: '5', name: 'P5', net: 'N5' },
          { number: '6', name: 'P6', net: 'N6' },
        ],
      },
      {
        designator: 'U2', name: 'BUF', value: '74HC14', mpn: '74HC14', dnp: false,
        pins: [{ number: '2', name: '1Y', net: 'SIG_X' }],
      },
      {
        designator: 'LED1', part: 'GL0805', value: 'WHITE', description: 'LED', dnp: false,
        pins: [
          { number: '1', name: 'A', net: 'GND' },
          { number: '2', name: 'K', net: 'VSYS' },
        ],
      },
      {
        designator: 'D1', part: 'PESD5V0S1BA', value: 'PESD5V0S1BA', description: 'TVS', dnp: false,
        pins: [
          { number: '1', name: 'A', net: 'GND' },
          { number: '2', name: 'K', net: 'VBUS' },
        ],
      },
    ],
    nets: new Map([
      ['SIG_X', [
        { designator: 'U1', pin: '3', pinName: 'OUT1', dnp: false },
        { designator: 'U2', pin: '2', pinName: '1Y', dnp: false },
      ]],
      ['GND', [
        { designator: 'U1', pin: '2', pinName: 'GND', dnp: false },
        { designator: 'LED1', pin: '1', pinName: 'A', dnp: false },
        { designator: 'D1', pin: '1', pinName: 'A', dnp: false },
      ]],
      ['VDD_3V3', [{ designator: 'U1', pin: '1', pinName: 'VCC', dnp: false }]],
    ]),
  };
  const issues = analyzeElectricalIntent(nl, new Map([['U1.3', 'OUT'], ['U2.2', 'OUTPUT']]));
  assert.ok(issues.some((i) => i.code === 'E008' && i.net === 'SIG_X'));
  assert.ok(issues.some((i) => i.code === 'I001' && i.refs.includes('LED1')));
  assert.ok(!issues.some((i) => i.code === 'I001' && i.refs.includes('D1')), 'TVS D1 anode on GND must be exempt');
  assert.ok(issues.some((i) => i.code === 'I002' && i.net === 'VDD_3V3'));
});

test('renameSchematicPageVerified polls patiently when waitForReady returns true before cloud tree propagates new name', async () => {
  let modifyCalls = 0;
  let readPolls = 0;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Project.waitForReady') return true;
      if (method === 'dmt_Schematic.modifySchematicPageName') {
        modifyCalls++;
        return true; // EasyEDA Pro accepted rename immediately
      }
      if (method === 'dmt_Schematic.getSchematicPageInfo') {
        readPolls++;
        // First 2 reads still return stale "P4" (simulating ~467ms cloud tree sync); 3rd read reflects new name!
        return { uuid: args[0], name: readPolls >= 3 ? 'P2_Battery_Path' : 'P4' };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-p4', name: readPolls >= 3 ? 'P2_Battery_Path' : 'P4' }];
      }
      return true;
    },
  };
  const res = await renameSchematicPageVerified(mockBridge, 'pg-p4', 'P2_Battery_Path');
  assert.equal(res.ok, true);
  assert.equal(res.actualName, 'P2_Battery_Path');
  assert.equal(modifyCalls, 1, 'must NOT re-blast modifySchematicPageName while waiting for async propagation');
  assert.ok(readPolls >= 3);
});

test('auditSchematic avoids false sheet_overflow when all clusters fit inside sheet with zero overlaps, and allows top-edge IC GND escape', async () => {
  // Two non-overlapping spacious clusters inside A4 drawable area [25..1145, 25..800] + a top-edge GND flag at rot=180
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg2', name: 'P2_Battery_Path', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } }];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg2', name: 'P2_Battery_Path', titleBlockData: { Symbol: { value: 'Drawing-Symbol_A4' } } };
      }
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg2' };
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'cU1', componentType: 'part', designator: 'U1', x: 250, y: 550, rotation: 0 },
          { primitiveId: 'cU2', componentType: 'part', designator: 'U2', x: 820, y: 550, rotation: 0 },
          // Top-edge IC GND escape pointing up at (320, 630) rot=180 (not on top of a 2-pin vertical passive!)
          { primitiveId: 'fTopGnd', componentType: 'netflag', net: 'GND', x: 320, y: 630, rotation: 180 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        if (args[0] === 'cU1') {
          return [
            { pinNumber: '1', pinName: 'GND', x: 290, y: 570, rotation: 0 },
            { pinNumber: '2', pinName: 'IN', x: 290, y: 550, rotation: 0 },
            { pinNumber: '3', pinName: 'OUT', x: 290, y: 530, rotation: 0 },
          ];
        }
        return [
          { pinNumber: '1', pinName: 'A', x: 780, y: 570, rotation: 180 },
          { pinNumber: '2', pinName: 'B', x: 780, y: 550, rotation: 180 },
          { pinNumber: '3', pinName: 'C', x: 780, y: 530, rotation: 180 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') {
        return [{ primitiveId: 'w1', net: 'GND', line: [290, 570, 320, 570, 320, 570, 320, 630] }];
      }
      if (
        method === 'sch_PrimitiveRectangle.getAll' ||
        method === 'sch_PrimitiveText.getAll' ||
        method === 'sch_PrimitivePolygon.getAll' ||
        method === 'sch_PrimitiveAttribute.getAll'
      ) {
        return [];
      }
      if (method === 'sch_Netlist.getNetlist') return JSON.stringify({});
      return true;
    },
  };
  const aud = await auditSchematic(mockBridge, {
    scope: 'page',
    page: 'P2_Battery_Path',
    compare_blueprints: false,
    run_drc: false,
  });
  assert.equal(aud.ok, true);
  assert.equal(aud.summary.sheet_overflow, false, 'spacious in-sheet page must NOT falsely report sheet_overflow');
  assert.ok(
    !(aud.pages[0].geometry.style_warnings ?? []).some((w) => w.includes('朝上倒置')),
    `top-edge IC GND escape should not trigger false upside-down warning, got ${JSON.stringify(aud.pages[0].geometry.style_warnings)}`,
  );
});

test('ensureOrCreateSchematicPage falls back cleanly to real blank page when EasyEDA rejects rename (ret=false)', async () => {
  let openCalls = 0;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Project.waitForReady') return true;
      if (method === 'dmt_EditorControl.openDocument') {
        openCalls++;
        return 'tab-p1';
      }
      if (method === 'dmt_EditorControl.waitForDocumentReady') return true;
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return { uuid: 'pg-blank-p1' };
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [
          { uuid: 'pg-p1-power', name: 'P1_Power_USB', parentSchematicUuid: 'sch-1' },
          { uuid: 'pg-blank-p1', name: 'P1', parentSchematicUuid: 'sch-1' },
        ];
      }
      if (method === 'dmt_Schematic.getSchematicPageInfo') {
        return { uuid: args[0], name: args[0] === 'pg-blank-p1' ? 'P1' : 'P1_Power_USB' };
      }
      if (method === 'sch_PrimitiveComponent.getAll') return [];
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'dmt_Schematic.modifySchematicPageName') return false;
      return true;
    },
  };
  const res = await ensureOrCreateSchematicPage(mockBridge, 'P2_Breath_Clock');
  assert.equal(res.ok, true, 'must gracefully fall back to existing blank page instead of deadlocking dispatch');
  assert.equal(res.action, 'reused_blank_unrenamed');
  assert.equal(res.pageName, 'P1');
  assert.equal(res.pageUuid, 'pg-blank-p1');
  assert.equal(res.requestedName, 'P2_Breath_Clock');
  assert.ok(res.renameWarning && res.renameWarning.includes('ret=false'));
  assert.ok(openCalls >= 1, 'should attempt openDocument before retrying rejected rename');
});

test('tidySchematic(reannotate) spatially renumbers multi-page disordered refs (L->R, T->B) via two-phase rename and syncs circuit.yaml', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eda-reannotate-'));
  try {
    const mod1Dir = path.join(dir, '.eda-agent', 'modules', 'T1-power');
    const mod2Dir = path.join(dir, '.eda-agent', 'modules', 'T2-mcu');
    await fs.mkdir(mod1Dir, { recursive: true });
    await fs.mkdir(mod2Dir, { recursive: true });
    await fs.writeFile(
      path.join(mod1Dir, 'circuit.yaml'),
      [
        'task_id: T1-power',
        'module: Power',
        'ports:',
        '  - name: VDD_3V3',
        '    dir: power',
        'components:',
        '  - ref: C105',
        '    value: 100nF',
        '    lcsc: C307331',
        '    pkg: "0402"',
        '  - ref: C104',
        '    value: 10uF',
        '    lcsc: C96446',
        '    pkg: "0603"',
        '  - ref: U101',
        '    part: TLV76733',
        '    lcsc: C2848334',
        '    pkg: WSON-6',
        'nets:',
        '  VDD_3V3: ["U101.1", "C105.1", "C104.1"]',
        '  GND: ["U101.3", "C105.2", "C104.2"]',
      ].join('\n'),
      'utf8',
    );
    await fs.writeFile(
      path.join(mod2Dir, 'circuit.yaml'),
      [
        'task_id: T2-mcu',
        'module: MCU',
        'ports:',
        '  - name: VDD_3V3',
        '    dir: power',
        'components:',
        '  - ref: U201',
        '    part: MCU',
        '    lcsc: C22389960',
        '    pkg: LQFP-64',
        '  - ref: C201',
        '    value: 100nF',
        '    lcsc: C307331',
        '    pkg: "0402"',
        'nets:',
        '  VDD_3V3: ["U201.1", "C201.1"]',
        '  GND: ["U201.2", "C201.2"]',
      ].join('\n'),
      'utf8',
    );

    const pages = {
      'pg-1': {
        name: 'P1_Power',
        comps: [
          { primitiveId: 'p_c105', componentType: 'part', designator: 'C105', x: 900, y: 490 },
          { primitiveId: 'p_c104', componentType: 'part', designator: 'C104', x: 1000, y: 490 },
          { primitiveId: 'p_u101', componentType: 'part', designator: 'U101', x: 800, y: 540 },
        ],
      },
      'pg-2': {
        name: 'P2_MCU',
        comps: [
          { primitiveId: 'p_u201', componentType: 'part', designator: 'U201', x: 400, y: 500 },
          { primitiveId: 'p_c201', componentType: 'part', designator: 'C201', x: 520, y: 500 },
        ],
      },
    };
    let activePg = 'pg-1';
    const modifyLog = [];

    const mockBridge = {
      async callEda(method, args) {
        if (method === 'dmt_Schematic.getCurrentSchematicPageInfo' || method === 'dmt_EditorControl.getCurrentDocumentInfo') {
          return { uuid: activePg, name: pages[activePg].name };
        }
        if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
          return Object.entries(pages).map(([uuid, p]) => ({ uuid, name: p.name }));
        }
        if (method === 'dmt_EditorControl.openDocument') {
          activePg = args[0];
          return activePg;
        }
        if (method === 'sch_PrimitiveComponent.getAll') {
          return pages[activePg].comps;
        }
        if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return [];
        if (method === 'sch_PrimitiveWire.getAll') return [];
        if (method === 'sch_PrimitiveText.getAll') return [];
        if (method === 'sch_PrimitiveRectangle.getAll') return [];
        if (method === 'sch_PrimitivePolygon.getAll') return [];
        if (method === 'sch_PrimitiveComponent.modify') {
          const [pid, patch] = args;
          modifyLog.push({ pg: activePg, pid, designator: patch.designator });
          const hit = pages[activePg].comps.find((c) => c.primitiveId === pid);
          if (hit && patch.designator) hit.designator = patch.designator;
          return hit;
        }
        return true;
      },
    };

    // 1. Dry-run preview across project
    const preview = await tidySchematic(mockBridge, {
      operations: ['reannotate'],
      reannotate_scope: 'project',
      dry_run: true,
      verify_netlist: false,
      cwd: dir,
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.reannotate_preview.renamed_count, 5);
    // C105 (x=900) is left of C104 (x=1000) -> C105 becomes C1, C104 becomes C2, C201 on page 2 becomes C3!
    assert.deepEqual(preview.reannotate_preview.ref_map, {
      U101: 'U1',
      C105: 'C1',
      C104: 'C2',
      U201: 'U2',
      C201: 'C3',
    });
    assert.equal(modifyLog.length, 0, 'dry_run must not modify canvas');

    // 2. Execute reannotate + verify two-phase rename & atomic circuit.yaml sync
    const applied = await tidySchematic(mockBridge, {
      operations: ['reannotate'],
      reannotate_scope: 'project',
      dry_run: false,
      verify_netlist: false,
      cwd: dir,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.reannotate.renamed_count, 5);
    assert.equal(applied.reannotate.circuit_yamls_updated.length, 2);
    assert.ok(modifyLog.some((m) => String(m.designator).startsWith('ZZTMP')), 'must perform collision-free two-phase rename');
    assert.deepEqual(
      pages['pg-1'].comps.map((c) => c.designator),
      ['C1', 'C2', 'U1'],
    );
    assert.deepEqual(
      pages['pg-2'].comps.map((c) => c.designator),
      ['U2', 'C3'],
    );
    assert.equal(activePg, 'pg-1', 'must restore original active page');

    const yaml1 = await fs.readFile(path.join(mod1Dir, 'circuit.yaml'), 'utf8');
    const yaml2 = await fs.readFile(path.join(mod2Dir, 'circuit.yaml'), 'utf8');
    assert.match(yaml1, /ref: C1/);
    assert.match(yaml1, /ref: C2/);
    assert.match(yaml1, /ref: U1/);
    assert.match(yaml1, /C1\.1/);
    assert.match(yaml1, /U1\.1/);
    assert.doesNotMatch(yaml1, /C105|C104|U101/);
    assert.match(yaml2, /ref: U2/);
    assert.match(yaml2, /ref: C3/);
    assert.match(yaml2, /C3\.1/);
    assert.doesNotMatch(yaml2, /U201|C201/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('tidySchematic overflow error recommends eda_sch_edit(update_page) and never prints empty split brackets', async () => {
  const mockBridge = {
    async callEda(method) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return { uuid: 'pg-a4', name: 'P2_MCU_Core', showTitleBlock: true };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'pg-a4', name: 'P2_MCU_Core', showTitleBlock: true }];
      }
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          { primitiveId: 'sh1', componentType: 'sheet', x: 0, y: 0, otherProperty: { 'Page Size': 'A4' } },
          // One single huge cluster (width=1050, height=700) that cannot fit A4 + title block
          { primitiveId: 'pU1', componentType: 'part', designator: 'U1', x: 550, y: 450, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [
          { pinNumber: '1', pinName: 'L', x: 30, y: 100, rotation: 180 },
          { pinNumber: '2', pinName: 'R', x: 1080, y: 800, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      return [];
    },
  };

  const res = await tidySchematic(mockBridge, {
    operations: ['home_to_sheet'],
    dry_run: true,
    verify_netlist: false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.sheet_overflow, true);
  assert.equal(res.suggested_sheet_size, 'A3');
  assert.match(res.error ?? '', /eda_sch_edit\(action="update_page"/);
  assert.doesNotMatch(res.error ?? '', /拆分 \[\]/, 'must not emit empty 拆分 [] when no split clusters exist');
});
