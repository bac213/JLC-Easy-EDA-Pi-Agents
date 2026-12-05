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
  tidySchematic,
} from '../dist/tools/edaAuditTidyService.js';
import { submitModuleArtifact } from '../dist/tools/workflowService.js';
import { computeSheetSafeArea } from '../dist/tools/edaGeometry.js';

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
