import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';
import { PcbBriefSchema } from '@eda-pi/protocol';
import { casesV1 } from '../scripts/pcb-cases-v1.mjs';

const loader = register({ namespace: 'pcb-m5' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const { runPcbFullAudit } = await use('reviewAuditService');
const { savePcbBrief, savePcbConstraints } = await use('briefStore');
const { savePcbModuleDigest } = await use('localStageService');
const { savePcbFloorplan, previewInterModuleTrunks, computeTopologyMatrix } = await use('floorplanService');
const {
  buildBriefModulesFromPcbBrief,
  buildPcbBaselineFromScene,
  coerceMacroWorkOrder,
  normalizeLayoutGuidelineRef,
  runWorkOrderReconcileSuite,
} = await use('macroWorkOrder');
const { planPassiveArrayLayout } = await use('passiveArrayPlacer');
const { getRustCoreStatus, solvePeripheralsBatchWithRust, solvePeripheralsWithRust } = await use('rustCoreBridge');
const { solvePeripherals } = await use('peripheralSolver');
const { placementPolicy, verifyAndStageAnchorMove } = await use('peripheralPolicy');
const { peripheralScope, stageWorkOrderAnchorForSandbox } = await use('peripheralScope');
const { EDGE, expand, GAP, GRID, REACH } = await use('scene');
const {
  PcbGateSchedulerRegistry,
  isPcbUuidSuffixAlias,
  validateSceneMatchesIdentity,
} = await loader.import('../src/scheduler/pcbGateScheduler.ts', import.meta.url);

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-s5-'));
}

test('Stage 5 runPcbFullAudit catches cross-SCH/PCB, DFM, assembly keepout, silkscreen-over-pad, trunk and official DRC issues and groups dispatch tickets', () => {
  const dir = tempWorkspace();
  try {
    savePcbBrief(dir, {
      source: 'agent_contract',
      project_name: 'AuditBoard',
      modules: [
        { id: 'mcu', name: 'MCU', anchor_refs: ['U1'] },
        { id: 'codec', name: 'Codec', anchor_refs: ['U2'] },
      ],
      decoupling_and_peripherals: [
        { ref: 'C10', role: 'decoupling', target_ic: 'U1', net: '3V3', verified: false },
      ],
      uncertain_items: [
        { id: 'u-1', target: 'C10', question: '归属 U1 还是 U2？', candidates: ['U1', 'U2'], verified: false },
      ],
    });
    savePcbConstraints(dir, {
      assembly_clearances: [{ ref: 'U1', edges_mm: [0, 3, 0, 0], source: 'human', reason: '连接器插口' }],
    });
    savePcbModuleDigest(dir, {
      module_id: 'mcu',
      anchor_ref: 'U1',
      occupied_bbox_mm: { min_x: 5, min_y: 5, max_x: 15, max_y: 15 },
      exit_ports: [
        { net: 'MCLK', signal_class: 'clock', ref: 'U1', pin: '1', x_mm: 15, y_mm: 10, layer: 'top', exit_dir: 'right', priority: 'critical', clearance_ok: false, note: '被电容挡住' },
      ],
      local_copper_status: { placed_count: 2, connected_local_nets: [], unresolved_nets: ['S1'], preserved_copper_count: 0 },
      human_notes: [],
    });
    savePcbModuleDigest(dir, {
      module_id: 'codec',
      anchor_ref: 'U2',
      occupied_bbox_mm: { min_x: 35, min_y: 5, max_x: 45, max_y: 15 },
      exit_ports: [
        { net: 'MCLK', signal_class: 'clock', ref: 'U2', pin: '16', x_mm: 35, y_mm: 10, layer: 'top', exit_dir: 'left', priority: 'critical', clearance_ok: true },
      ],
      local_copper_status: { placed_count: 2, connected_local_nets: ['S2'], unresolved_nets: [], preserved_copper_count: 2 },
      human_notes: [],
    });
    // Generate trunk summary (MCLK will be blocked because mcu exit is blocked)
    previewInterModuleTrunks({ workspaceDir: dir, saveSummary: true });

    const mm = (n) => Math.round(n * 1e6);
    const box = (x, y, w, h) => ({ minXNm: mm(x - w / 2), minYNm: mm(y - h / 2), maxXNm: mm(x + w / 2), maxYNm: mm(y + h / 2) });
    // Synthetic PCB scene with: missing U2, edge violation on R_EDGE, collision U1<->C_BAD, silk over pad!
    const scene = {
      target: { project: 'p', pcb: 'b', tab: 't' },
      board: { minXNm: 0, minYNm: 0, maxXNm: mm(50), maxYNm: mm(30) },
      outlineId: 'edge',
      selected: [],
      obstacles: [],
      parts: [
        {
          id: 'U1',
          ref: 'U1',
          layer: 1,
          rotation: 0,
          fixed: true,
          addIntoBom: true,
          xNm: mm(10),
          yNm: mm(15),
          frame: box(10, 15, 6, 6),
          bounds: box(10, 15, 6, 6),
          pins: [{ id: 'U1.1', number: '1', net: 'MCLK', layer: 1, xNm: mm(13), yNm: mm(15), bounds: box(13, 15, 0.6, 0.6) }],
        },
        {
          // Intrudes into U1's 3mm right assembly keepout AND collides within 0.3mm!
          id: 'C_BAD',
          ref: 'C_BAD',
          layer: 1,
          rotation: 0,
          fixed: false,
          addIntoBom: true,
          xNm: mm(13.6),
          yNm: mm(15),
          frame: box(13.6, 15, 1.0, 1.0),
          bounds: box(13.6, 15, 1.0, 1.0),
          pins: [],
        },
        {
          // Encroaches on board edge (< 0.5mm from x=0)
          id: 'R_EDGE',
          ref: 'R_EDGE',
          layer: 1,
          rotation: 0,
          fixed: false,
          addIntoBom: true,
          xNm: mm(0.4),
          yNm: mm(10),
          frame: box(0.4, 10, 0.6, 0.6),
          bounds: box(0.4, 10, 0.6, 0.6),
          pins: [],
        },
      ],
      silk: [
        {
          id: 's1',
          owner: 'U1',
          type: 'Attribute',
          layer: 3,
          locked: false,
          bounds: box(13, 15, 1.0, 0.6), // directly overlaps U1.1 pad!
        },
      ],
    };

    const report = runPcbFullAudit({
      workspaceDir: dir,
      scene,
      officialDrc: { passed: false, errorCount: 2, warningCount: 1, summary: '2 clearance errors' },
    });

    assert.equal(report.verdict, 'needs_fix');
    assert.ok(report.counts.blocker >= 5);
    assert.ok(report.findings.some((f) => f.category === 'cross_sch_pcb' && f.refs.includes('U2')));
    assert.ok(report.findings.some((f) => f.category === 'dfm_clearance' && f.refs.includes('R_EDGE')));
    assert.ok(report.findings.some((f) => f.category === 'assembly_keepout' && f.refs.includes('C_BAD')));
    assert.ok(report.findings.some((f) => f.category === 'silkscreen'));
    assert.ok(report.findings.some((f) => f.category === 'inter_module_trunk' && f.nets.includes('MCLK')));
    assert.ok(report.findings.some((f) => f.category === 'official_drc' && f.severity === 'blocker'));
    assert.ok(report.dispatch_queue.some((d) => d.target_role === 'pcb_handoff'));
    assert.ok(report.dispatch_queue.some((d) => d.target_role === 'pcb_layout'));
    assert.ok(report.dispatch_queue.some((d) => d.target_role === 'pcb_floorplan'));
    assert.ok(fs.existsSync(report.report_md_path));
    assert.ok(fs.existsSync(report.report_yaml_path));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Stage 5 runPcbFullAudit returns pass on a clean verified board', () => {
  const dir = tempWorkspace();
  try {
    savePcbBrief(dir, {
      source: 'agent_contract',
      project_name: 'CleanBoard',
      modules: [{ id: 'mcu', name: 'MCU', anchor_refs: ['U1'] }],
      decoupling_and_peripherals: [
        { ref: 'C1', role: 'decoupling', target_ic: 'U1', target_pin: '1', net: '3V3', verified: true },
      ],
    });
    savePcbFloorplan(dir, {
      board_outline_mm: { width: 40, height: 30, min_x: 0, min_y: 0 },
      zones: [{ module_id: 'mcu', label: 'MCU', x_mm: 5, y_mm: 5, width_mm: 20, height_mm: 20 }],
      anchors: [{ ref: 'U1', module_id: 'mcu', x_mm: 15, y_mm: 15 }],
    });
    savePcbModuleDigest(dir, {
      module_id: 'mcu',
      anchor_ref: 'U1',
      occupied_bbox_mm: { min_x: 10, min_y: 10, max_x: 20, max_y: 20 },
      exit_ports: [],
      local_copper_status: { placed_count: 1, connected_local_nets: ['3V3'], unresolved_nets: [], preserved_copper_count: 1 },
      human_notes: [],
    });
    const report = runPcbFullAudit({
      workspaceDir: dir,
      officialDrc: { passed: true, errorCount: 0, warningCount: 0 },
    });
    assert.equal(report.verdict, 'pass');
    assert.equal(report.counts.blocker, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Rust eda-core-cli batch bridge matches TS solvePeripherals identically in nm and supports AbortSignal + fallback', async () => {
  const status = getRustCoreStatus();
  assert.equal(status.available, true, 'expected compiled Rust eda-core-cli binary to be available');

  const problems = [];
  const scenes = [];
  for (const [, scene] of casesV1()) {
    const { anchor, active } = peripheralScope(scene);
    if (!active.length) continue;
    const usable = expand(scene.board, -EDGE);
    const activeIds = new Set(active.map((a) => a.body.id));
    const obstacles = [
      ...scene.parts.filter((c) => c !== anchor && !activeIds.has(c.id)).map((c) => c.bounds),
      ...scene.obstacles.map((o) => o.bounds),
    ];
    problems.push({
      usable,
      anchor: anchor.bounds,
      obstacles,
      parts: active.map(({ body, pin, target }) => ({ id: body.id, bounds: body.bounds, pin, target })),
      gapNm: GAP,
      gridNm: GRID,
      maxReachNm: REACH,
    });
    scenes.push(scene);
  }

  // Batch solve all fixture problems in ONE Rust process invocation
  const batch = await solvePeripheralsBatchWithRust(problems);
  assert.equal(batch.engine, 'rust');
  assert.equal(batch.solutions.length, problems.length);

  for (let i = 0; i < problems.length; i++) {
    const tsMoves = solvePeripherals(problems[i]);
    const rustMoves = batch.solutions[i];
    assert.deepEqual(rustMoves, tsMoves, `Rust vs TS parity mismatch on case #${i}`);
    // Independently validate Rust output through placementPolicy
    const checked = placementPolicy(scenes[i]).check(() => rustMoves);
    assert.equal(checked.moves.length, rustMoves.length);
  }

  // Fallback to TS when binary path does not exist
  const fallback = await solvePeripheralsWithRust(problems[0], {
    binPath: path.join(os.tmpdir(), 'definitely-missing-eda-core.exe'),
  });
  assert.equal(fallback.engine, 'ts');
  assert.deepEqual(fallback.moves, batch.solutions[0]);

  // AbortSignal cancellation
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(solvePeripheralsWithRust(problems[0], { signal: ctrl.signal }), /取消/);
});

test('PcbBriefSchema preserves V4 module fields (archetype, refs, dnp_refs, layout_guidelines, rf signal_class) and computeTopologyMatrix consumes refs', () => {
  const dir = tempWorkspace();
  try {
    const saved = savePcbBrief(dir, {
      source: 'agent_contract',
      project_name: 'APM32F4_Smoke',
      dnp_refs: ['R99'],
      modules: [
        {
          id: 'T1-power',
          name: 'USB-C 与 3.3V 电源',
          archetype: 'power_loop',
          anchor_refs: ['J1', 'U1'],
          refs: ['J1', 'U1', 'C1', 'C2', 'R1'],
          dnp_refs: ['R99'],
          power_domains: ['VBUS_5V', 'VDD_3V3', 'GND'],
          layout_guidelines: [
            { lesson_id: 'guideline-pcb-dcdc-switching-layout', rule: '功率热环面积最小化' },
            '输入输出电容紧邻 VIN/VOUT 引脚',
          ],
        },
        {
          id: 'T2-rf',
          name: '2.4GHz 射频前端',
          archetype: 'passive_array',
          anchor_refs: ['U2'],
          refs: ['U2', 'L1', 'C10'],
          power_domains: ['VDD_3V3', 'GND'],
          layout_guidelines: ['50 欧姆馈线连续参考地平面'],
        },
      ],
      nets: [
        {
          name: 'RF_ANT_50R',
          signal_class: 'rf',
          priority: 'critical',
          module_ids: ['T1-power', 'T2-rf'],
          source_pin: 'C1.1',
          sink_pins: ['L1.1'],
        },
      ],
      decoupling_and_peripherals: [
        { ref: 'C1', value: '100nF', role: 'decoupling', target_ic: 'U1', net: 'VDD_3V3', verified: true },
      ],
    });

    assert.equal(saved.brief.modules[0].archetype, 'power_loop');
    assert.deepEqual(saved.brief.modules[0].refs, ['J1', 'U1', 'C1', 'C2', 'R1']);
    assert.deepEqual(saved.brief.modules[0].dnp_refs, ['R99']);
    assert.equal(saved.brief.modules[0].layout_guidelines.length, 2);
    assert.deepEqual(saved.brief.dnp_refs, ['R99']);
    assert.equal(saved.brief.nets[0].signal_class, 'rf');

    const md = fs.readFileSync(saved.mdPath, 'utf8');
    assert.match(md, /power_loop/);
    assert.match(md, /guideline-pcb-dcdc-switching-layout/);
    assert.match(md, /DNP: R99/);

    const topo = computeTopologyMatrix(saved.brief, null);
    assert.equal(topo.coupling_edges.length, 1);
    assert.ok(topo.coupling_edges[0].weight_score >= 5, `rf net coupling should carry high weight, got ${topo.coupling_edges[0].weight_score}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildBriefModulesFromPcbBrief + buildPcbBaselineFromScene reconcile cleanly without DNP false conflicts or mod.refs crash', () => {
  // 1. Legacy brief where DNP ref R99 appears inside anchor_refs while decoupling_and_peripherals marks dnp: true
  const brief = PcbBriefSchema.parse({
    source: 'agent_contract',
    project_name: 'ReconcileAutoTest',
    modules: [
      {
        id: 'T1-power',
        name: 'Power',
        anchor_refs: ['U1', 'C1', 'R99'],
        power_domains: ['VDD_3V3', 'GND'],
      },
    ],
    decoupling_and_peripherals: [
      { ref: 'C1', role: 'decoupling', target_ic: 'U1', net: 'VDD_3V3', verified: true },
      { ref: 'R99', role: 'other', target_ic: 'U1', net: 'VDD_3V3', dnp: true, verified: true },
    ],
  });
  const briefModules = buildBriefModulesFromPcbBrief(brief);
  assert.deepEqual(briefModules[0].refs, ['U1', 'C1']);
  assert.deepEqual(briefModules[0].dnpRefs, ['R99']);

  const mockScene = {
    target: { project: 'p1', pcb: 'b1', revision: 'rev1' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: 80_000_000, maxYNm: 50_000_000 },
    outlineId: 'out1',
    silk: [],
    obstacles: [],
    parts: [
      {
        id: 'pU1', ref: 'U1', name: 'LDO', layer: 1, rotation: 0, fixed: false, addIntoBom: true,
        xNm: 10_000_000, yNm: 10_000_000,
        frame: { minXNm: 8_000_000, minYNm: 8_000_000, maxXNm: 12_000_000, maxYNm: 12_000_000 },
        bounds: { minXNm: 8_000_000, minYNm: 8_000_000, maxXNm: 12_000_000, maxYNm: 12_000_000 },
        pins: [{ id: '1', number: '1', net: 'VDD_3V3', layer: 1, xNm: 10_000_000, yNm: 10_000_000, bounds: { minXNm: 9_000_000, minYNm: 9_000_000, maxXNm: 11_000_000, maxYNm: 11_000_000 } }],
      },
      {
        id: 'pC1', ref: 'C1', name: '100nF', layer: 1, rotation: 0, fixed: false, addIntoBom: true,
        xNm: 16_000_000, yNm: 10_000_000,
        frame: { minXNm: 15_000_000, minYNm: 9_000_000, maxXNm: 17_000_000, maxYNm: 11_000_000 },
        bounds: { minXNm: 15_000_000, minYNm: 9_000_000, maxXNm: 17_000_000, maxYNm: 11_000_000 },
        pins: [{ id: '2', number: '1', net: 'VDD_3V3', layer: 1, xNm: 16_000_000, yNm: 10_000_000, bounds: { minXNm: 15_500_000, minYNm: 9_500_000, maxXNm: 16_500_000, maxYNm: 10_500_000 } }],
      },
      {
        id: 'pR99', ref: 'R99', name: '0R', layer: 1, rotation: 0, fixed: false, addIntoBom: false,
        xNm: 22_000_000, yNm: 10_000_000,
        frame: { minXNm: 21_000_000, minYNm: 9_000_000, maxXNm: 23_000_000, maxYNm: 11_000_000 },
        bounds: { minXNm: 21_000_000, minYNm: 9_000_000, maxXNm: 23_000_000, maxYNm: 11_000_000 },
        pins: [{ id: '3', number: '1', net: 'VDD_3V3', layer: 1, xNm: 22_000_000, yNm: 10_000_000, bounds: { minXNm: 21_500_000, minYNm: 9_500_000, maxXNm: 22_500_000, maxYNm: 10_500_000 } }],
      },
    ],
  };

  const baseline = buildPcbBaselineFromScene(mockScene);
  const suite = runWorkOrderReconcileSuite({
    briefModules,
    pcbParts: baseline.pcbParts,
    pcbNets: baseline.pcbNets,
  });
  assert.equal(suite.ok, true);
  assert.equal(suite.status, 'passed');
  assert.equal(suite.reconcile.dnpConflicts.length, 0);

  // 2. Passing snake_case anchor_refs without `refs` must NOT crash with `mod.refs is not iterable`
  const legacyRes = runWorkOrderReconcileSuite({
    briefModules: [{ id: 'T1-power', anchor_refs: ['U1', 'C1'], dnp_refs: ['R99'] }],
    pcbParts: baseline.pcbParts,
    pcbNets: baseline.pcbNets,
  });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.status, 'passed');
});

test('PcbGateSchedulerRegistry resolves 8-char legacy pcb_id suffix & bare workspace lookups without breaking multi-board isolation', () => {
  const reg = new PcbGateSchedulerRegistry({ requireVerifiedReconcile: false, requireStrictEvidence: false });
  const ws = path.join(os.tmpdir(), 'eda-gate-alias-ws');
  const suffixId = { workspacePath: ws, projectUuid: '12c6be0f7e038dbb', pcbUuid: '34151899' };
  const fullId = { workspacePath: ws, projectUuid: '12c6be0f7e038dbb', pcbUuid: '305c8f4334151899' };
  const bareWsId = { workspacePath: ws };
  const otherBoardId = { workspacePath: ws, projectUuid: '12c6be0f7e038dbb', pcbUuid: '9999888877776666' };

  assert.equal(isPcbUuidSuffixAlias('34151899', '305c8f4334151899'), true);
  assert.equal(isPcbUuidSuffixAlias('pcb-A', 'pcb-B'), false);
  assert.equal(
    validateSceneMatchesIdentity({ target: { project: '12c6be0f7e038dbb', pcb: '305c8f4334151899' } }, suffixId).ok,
    true,
  );
  assert.equal(
    validateSceneMatchesIdentity({ target: { project: '12c6be0f7e038dbb', pcb: '9999888877776666' } }, suffixId).ok,
    false,
  );

  // Child writes mark_brief_ready using legacy 8-char pcb_id
  const r1 = reg.executeAction(suffixId, 'mark_brief_ready', { payload: { briefReady: true, blockingDriftCount: 0 } });
  assert.equal(r1.ok, true);
  assert.equal(r1.snapshot.phase, 'p1_ready');

  // Orchestrator querying with bare workspacePath sees the SAME p1_ready state!
  const byBare = reg.get(bareWsId);
  assert.ok(byBare);
  assert.equal(byBare.getSnapshot().phase, 'p1_ready');

  // Orchestrator querying with full 16-char pcbUuid ALSO sees the SAME p1_ready state & upgrades canonical key
  const r2 = reg.executeAction(fullId, 'start_floorplan', {});
  assert.equal(r2.ok, true);
  assert.equal(r2.snapshot.phase, 'p1_floorplan');
  assert.ok(r2.partitionKey.includes('pcb=305c8f4334151899'));

  // A genuinely distinct second board remains strictly isolated
  assert.equal(reg.get(otherBoardId), undefined);
});

test('normalizeLayoutGuidelineRef converts plain strings and recovers char-spread objects without indexing characters', () => {
  const fromStr = normalizeLayoutGuidelineRef('Preserve the existing single rectangular board outline X=0..80 mm', 0, 'floorplan');
  assert.equal(fromStr?.lessonId, 'inline-guideline-1');
  assert.equal(fromStr?.ruleSummary, 'Preserve the existing single rectangular board outline X=0..80 mm');

  const charSpread = Object.fromEntries([...'Keep USB ESD close to J1'].map((ch, idx) => [String(idx), ch]));
  const recovered = normalizeLayoutGuidelineRef(charSpread, 1, 'floorplan');
  assert.equal(recovered?.ruleSummary, 'Keep USB ESD close to J1');

  const wo = coerceMacroWorkOrder({
    moduleId: 'T3-io',
    archetype: 'hybrid_bank',
    refs: ['R9'],
    regionBox: { x: 0.8, y: -44.2, w: 78.4, h: 19 },
    layoutGuidelines: ['Keep headers along south edge', charSpread],
  });
  assert.equal(wo.layoutGuidelines.length, 2);
  assert.equal(wo.layoutGuidelines[0].ruleSummary, 'Keep headers along south edge');
  assert.equal(wo.layoutGuidelines[1].ruleSummary, 'Keep USB ESD close to J1');
  assert.equal(Object.keys(wo.layoutGuidelines[0]).includes('0'), false);
});

test('planPassiveArrayLayout accepts {x,y,w,h} regionBox, pin aliases, and places general GPIO/header/switch/LED modules cleanly', () => {
  const res = planPassiveArrayLayout(
    {
      moduleId: 'T3-io',
      archetype: 'hybrid_bank',
      refs: ['J2', 'SW1', 'D2', 'R9', 'R10'],
      dnpRefs: [],
      regionBox: { x: 0.8, y: -44.2, w: 78.4, h: 19 },
      boundaryPorts: [
        { net: 'PA8', edge: 'N', direction: 'in', signalClass: 'gpio' },
        { net: 'NRST', edge: 'N', direction: 'bi', signalClass: 'reset_ctrl' },
        { net: 'VDD_3V3', edge: 'W', direction: 'in', signalClass: 'power_rail' },
      ],
      subUnits: [],
      layoutGuidelines: [],
    },
    [
      { ref: 'J2', width: 25.4, height: 5.0, role: 'connector', pins: [{ pin: '1', net: 'PA8', x: -10, y: 0 }, { pin: '2', net: 'GND', x: 10, y: 0 }] },
      { ref: 'SW1', widthMm: 6.0, heightMm: 4.5, role: 'switch', pins: [{ id: '1', net: 'NRST', xMm: -2, yMm: 0 }, { id: '2', net: 'GND', xMm: 2, yMm: 0 }] },
      { ref: 'D2', widthMm: 1.6, heightMm: 0.8, pins: [{ name: '1', net: 'LED_A', dxMm: -0.6, dyMm: 0 }, { name: '2', net: 'GND', dxMm: 0.6, dyMm: 0 }] },
      { ref: 'R9', widthMm: 1.0, heightMm: 0.5, pins: [{ pin: '1', x: -0.4, y: 0 }, { pin: '2', x: 0.4, y: 0 }] },
      { ref: 'R10', widthMm: 1.0, heightMm: 0.5, pins: [{ pin: '1', x: -0.4, y: 0 }, { pin: '2', x: 0.4, y: 0 }] },
    ],
    [
      { name: 'PA8', pins: [{ ref: 'R9', pin: '1' }] },
      { name: 'LED_A', pins: [{ ref: 'R9', pin: '2' }] },
      { name: 'VDD_3V3', pins: [{ ref: 'R10', pin: '1' }] },
      { name: 'NRST', pins: [{ ref: 'R10', pin: '2' }] },
    ],
  );
  assert.equal(res.ok, true, res.message);
  assert.equal(res.placements.length, 5);
  assert.equal(res.collisions.length, 0);
  assert.equal(res.outOfBoundsRefs.length, 0);
  assert.equal(res.metrics.clearanceViolationCount, 0);
});

test('Plan A stageWorkOrderAnchorForSandbox virtually stages off-board anchor inside regionBox without manual selection and verifies atomic apply', () => {
  const mkPin = (id, number, net, xNm, yNm) => ({
    id, number, net, layer: 1, xNm, yNm,
    bounds: { minXNm: xNm - 250_000, minYNm: yNm - 250_000, maxXNm: xNm + 250_000, maxYNm: yNm + 250_000 },
  });
  const mkPart = (id, ref, xMm, yMm, wMm, hMm, pins) => {
    const xNm = Math.round(xMm * 1e6);
    const yNm = Math.round(yMm * 1e6);
    const hw = Math.round((wMm * 1e6) / 2);
    const hh = Math.round((hMm * 1e6) / 2);
    const bounds = { minXNm: xNm - hw, minYNm: yNm - hh, maxXNm: xNm + hw, maxYNm: yNm + hh };
    return {
      id, ref, name: ref, layer: 1, rotation: 0, fixed: false, addIntoBom: true,
      xNm, yNm, frame: bounds, bounds,
      pins: pins.map((p, idx) => mkPin(`${id}-p${idx}`, p.num, p.net, xNm + Math.round(p.dx * 1e6), yNm + Math.round(p.dy * 1e6))),
    };
  };

  // Fresh SCH->PCB board: board outline is X=0..80, Y=-45..0, ALL parts are outside the board (X < 0)!
  const scene = {
    target: { project: 'proj-planA', pcb: '305c8f4334151899', tab: 'tab1' },
    selected: [], // ZERO manual canvas selection!
    board: { minXNm: 0, minYNm: -45_000_000, maxXNm: 80_000_000, maxYNm: 0 },
    outlineId: 'out-1',
    silk: [],
    obstacles: [],
    parts: [
      mkPart('pU1', 'U1', -20, -10, 4, 4, [
        { num: '1', net: 'VBUS_5V', dx: -1.5, dy: 0 },
        { num: '2', net: 'GND', dx: 0, dy: -1.5 },
        { num: '3', net: 'VDD_3V3', dx: 1.5, dy: 0 },
        { num: '4', net: 'LDO_EN', dx: 0, dy: 1.5 },
      ]),
      mkPart('pJ1', 'J1', -35, -10, 8, 6, [
        { num: '1', net: 'VBUS_5V', dx: 0, dy: 2 },
        { num: '2', net: 'GND', dx: 0, dy: -2 },
        { num: '3', net: 'USB_DP', dx: 2, dy: 0 },
      ]),
      mkPart('pR3', 'R3', -20, -20, 1.6, 0.8, [
        { num: '1', net: 'LDO_EN', dx: -0.6, dy: 0 },
        { num: '2', net: 'GND', dx: 0.6, dy: 0 },
      ]),
    ],
  };
  const workOrder = {
    moduleId: 'T1-power',
    archetype: 'power_loop',
    refs: ['J1', 'U1', 'R3'],
    dnpRefs: [],
    regionBox: { minXMm: 1, minYMm: -24, maxXMm: 28, maxYMm: -1 },
    boundaryPorts: [],
    subUnits: [],
    layoutGuidelines: [],
  };

  // 1. Default call (no anchorRef, empty scene.selected) auto-picks U1 and virtually stages it at floorplan target (14, -12)
  const staged = stageWorkOrderAnchorForSandbox(scene, workOrder, {
    floorplanAnchors: [{ ref: 'U1', x_mm: 14, y_mm: -12 }],
    discover: true,
  });
  assert.equal(staged.selectedAnchorRef, 'U1');
  assert.ok(staged.virtualAnchorMove);
  assert.equal(staged.virtualAnchorMove.ref, 'U1');
  assert.equal(staged.virtualAnchorMove.source, 'floorplan');
  assert.equal(Math.abs(staged.virtualAnchorMove.dxNm % GRID), 0);
  assert.equal(Math.abs(staged.virtualAnchorMove.dyNm % GRID), 0);
  assert.ok(Math.abs(staged.virtualAnchorMove.targetXMm - 14) <= 0.15);
  assert.ok(Math.abs(staged.virtualAnchorMove.targetYMm - -12) <= 0.15);
  assert.equal(staged.moduleAnchors.length, 2); // U1 + J1
  assert.ok(staged.stagedScene.selected.includes('pU1'));
  assert.ok(staged.stagedScene.selected.includes('pR3'));
  assert.equal(staged.stagedScene.selected.includes('pJ1'), false);

  // 2. peripheralScope + placementPolicy succeed cleanly on the staged scene!
  const sc = peripheralScope(staged.stagedScene, []);
  assert.equal(sc.anchor.ref, 'U1');
  const policy = placementPolicy(staged.stagedScene, [], workOrder);
  const plan = policy.check((prob) => solvePeripherals(prob));
  assert.equal(plan.anchor, 'pU1');
  assert.equal(plan.moves.length, 1);
  assert.equal(plan.moves[0].ref, 'R3');

  // 3. Symmetrical confirm/apply verification: verifyAndStageAnchorMove reproduces staged scene from real scene!
  const confirmedScene = verifyAndStageAnchorMove(
    { ...scene, selected: staged.stagedScene.selected },
    {
      id: staged.virtualAnchorMove.id,
      dxNm: staged.virtualAnchorMove.dxNm,
      dyNm: staged.virtualAnchorMove.dyNm,
      ref: staged.virtualAnchorMove.ref,
      net: staged.virtualAnchorMove.net,
      pin: staged.virtualAnchorMove.pin,
      target: staged.virtualAnchorMove.target,
    },
    workOrder,
  );
  const verified = placementPolicy(confirmedScene, [], workOrder).checkEdits(plan.moves);
  assert.deepEqual(verified, plan);

  // 4. Explicit anchorRef='J1' switches cleanly to USB connector J1
  const stagedJ1 = stageWorkOrderAnchorForSandbox(scene, workOrder, {
    anchorRef: 'J1',
    floorplanAnchors: [{ ref: 'J1', x_mm: 6, y_mm: -12 }],
    discover: true,
  });
  assert.equal(stagedJ1.selectedAnchorRef, 'J1');
  assert.ok(stagedJ1.virtualAnchorMove);
  assert.equal(stagedJ1.virtualAnchorMove.ref, 'J1');
});

test('PcbGateSchedulerRegistry reloadFromDisk folds legacy 8-char suffix duplicate & crashed_recovery resumes same dispatchEpoch cleanly', () => {
  const dir = tempWorkspace();
  const persistPath = path.join(dir, 'pcb-gate-state.json');
  try {
    const ws = path.join(dir, 'ws');
    const shortId = { workspacePath: ws, projectUuid: '12c6be0f7e038dbb', pcbUuid: '34151899' };
    const fullId = { workspacePath: ws, projectUuid: '12c6be0f7e038dbb', pcbUuid: '305c8f4334151899' };

    // Build two separate registries so we can simulate a legacy pre-fix disk file containing BOTH 8-char and 16-char partitions
    const regShort = new PcbGateSchedulerRegistry({ requireVerifiedReconcile: false, requireStrictEvidence: false });
    regShort.executeAction(shortId, 'mark_brief_ready', { payload: { briefReady: true, blockingDriftCount: 0 } });

    const regFull = new PcbGateSchedulerRegistry({ requireVerifiedReconcile: false, requireStrictEvidence: false });
    regFull.executeAction(fullId, 'mark_brief_ready', { payload: { briefReady: true, blockingDriftCount: 0 } });
    regFull.executeAction(fullId, 'start_floorplan', {});
    regFull.executeAction(fullId, 'lock_floorplan', {
      workOrders: [
        { moduleId: 'T1-power', archetype: 'power_loop', refs: ['U1'], regionBox: { minXMm: 1, minYMm: -24, maxXMm: 28, maxYMm: -1 }, boundaryPorts: [], subUnits: [], layoutGuidelines: [] },
        { moduleId: 'T2-mcu', archetype: 'ic_star', refs: ['U3'], regionBox: { minXMm: 29, minYMm: -24, maxXMm: 79, maxYMm: -1 }, boundaryPorts: [], subUnits: [], layoutGuidelines: [] },
      ],
    });
    const d1 = regFull.executeAction(fullId, 'dispatch_local', { moduleId: 'T2-mcu' });
    assert.equal(d1.ok, true);
    const origEpoch = d1.actionResult.dispatchEpoch;

    const rawFile = {
      schemaVersion: 'pcb-gate-registry/v1',
      savedAt: new Date().toISOString(),
      partitions: {
        [regShort.listPartitions()[0].partitionKey]: regShort.get(shortId).exportState(),
        [regFull.listPartitions()[0].partitionKey]: regFull.get(fullId).exportState(),
      },
    };
    fs.writeFileSync(persistPath, JSON.stringify(rawFile, null, 2), 'utf8');

    // Reloading into a fresh registry must fold the 8-char suffix duplicate into the 16-char full partition!
    const reloaded = new PcbGateSchedulerRegistry({
      persistPath,
      requireVerifiedReconcile: false,
      requireStrictEvidence: false,
    });
    assert.equal(reloaded.listPartitions().length, 1);
    assert.ok(reloaded.listPartitions()[0].partitionKey.includes('pcb=305c8f4334151899'));

    // Bare workspace query immediately resolves the sole canonical partition
    const sched = reloaded.get({ workspacePath: ws });
    assert.ok(sched);
    assert.equal(sched.getSnapshot().phase, 'p2_local_layout');
    assert.equal(sched.getModuleGateState('T2-mcu')?.status, 'needs_rework');
    assert.equal(sched.getModuleGateState('T2-mcu')?.needsReworkReason, 'crashed_recovery');

    // Resuming the exact crashed_recovery dispatchEpoch preserves epoch instead of silently jumping!
    const resumed = sched.dispatchLocalLayout('T2-mcu', { resumeDispatchEpoch: origEpoch });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.dispatchEpoch, origEpoch);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readScene keeps through-hole ComponentPad (layer 12), non-copper assembly Line, and footprint-embedded copper movable while capturing embedded copper in body.holes[]', async () => {
  const { readScene } = await use('scene');
  const box = (cx, cy, hx, hy) => ({ left: cx - hx, right: cx + hx, top: cy + hy, bottom: cy - hy });
  const parts = [
    { id: 'pJ2', ref: 'J2', x: 5000, y: -500, locked: false, pads: [{ primitiveId: 'pad1', padNumber: '1', net: 'PA0' }], extra: [
      { primitiveId: 'pJ2pad1', type: 'ComponentPad', layerId: 12, componentId: 'pJ2', net: 'PA0', locked: false, bbox: box(5000, -500, 30, 30) },
      { primitiveId: 'pJ2asm', type: 'Line', layerId: 48, componentId: 'pJ2', net: '', locked: false, bbox: box(5000, -500, 50, 50) },
    ] },
    { id: 'pCopper', ref: 'J9', x: 6000, y: -500, locked: false, pads: [{ primitiveId: 'pad2', padNumber: '1', net: 'PA1' }], extra: [
      { primitiveId: 'pCopperpad2', type: 'ComponentPad', layerId: 12, componentId: 'pCopper', net: 'PA1', locked: false, bbox: box(6000, -500, 30, 30) },
      { primitiveId: 'pCopperLine', type: 'Line', layerId: 1, componentId: 'pCopper', net: 'PA1', locked: false, bbox: box(6000, -500, 40, 10) },
    ] },
  ];
  const rows = [
    { primitiveId: 'edge', type: 'Region', layerId: 11, locked: false, bbox: { left: -5, right: 3155, top: 5, bottom: -1777 } },
    ...parts.flatMap((p) => [
      { primitiveId: p.id, type: 'Component', layerId: 1, locked: p.locked, bbox: box(p.x, p.y, 40, 40) },
      ...p.extra,
    ]),
  ];
  const docSource = [
    `{"type":"DOCHEAD"}||${JSON.stringify({ uuid: 'pcb1', docType: 'PCB' })}`,
    ...parts.map((p) =>
      `{"type":"COMPONENT","id":"${p.id}"}||${JSON.stringify({
        groupId: 0,
        partitionId: '',
        locked: p.locked,
        attrs: { DeviceName: 'Header', 'Group ID': '', 'Reuse Block': '' },
      })}`,
    ),
  ].join('\n');
  const mockEda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'proj1', uuid: 'pcb1', tabId: 'tab1' }) },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ parentProjectUuid: 'proj1', uuid: 'pcb1' }) },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => [] },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => 'edge',
          getState_Layer: () => 11,
          getState_LineWidth: () => 10,
          getState_Polygon: () => ({ getSource: () => ['R', 0, 0, 3150, 1772, 0, 0] }),
        },
      ],
    },
    pcb_Primitive: { findPrimitives: async () => ({ items: rows, total: rows.length, hasMore: false }) },
    sys_FileManager: { getDocumentSource: async () => docSource },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        parts.map((p) => ({
          getState_PrimitiveId: () => p.id,
          getState_Layer: () => 1,
          getState_Rotation: () => 0,
          getState_PrimitiveLock: () => p.locked,
          getState_Designator: () => p.ref,
          getState_X: () => p.x,
          getState_Y: () => p.y,
          getState_AddIntoBom: () => true,
          getState_UniqueId: () => p.id,
          getState_Name: () => 'Header',
          getState_Pads: () => p.pads,
        })),
    },
    pcb_Layer: { getAllLayers: async () => [{ id: 1, name: 'TopLayer', isUsed: true }, { id: 2, name: 'BottomLayer', isUsed: true }] },
  };
  const scene = await readScene(mockEda, undefined, { ignoreSelection: true });
  const j2 = scene.parts.find((p) => p.ref === 'J2');
  const j9 = scene.parts.find((p) => p.ref === 'J9');
  assert.ok(j2);
  assert.equal(j2.fixed, false, 'Through-hole pin header J2 (layer 12 ComponentPad + layer 48 Line) must NOT be forced fixed');
  assert.ok(j9);
  assert.equal(j9.fixed, false, 'Component with unlocked footprint-embedded copper Line on layer 1 moves atomically and must NOT be falsely locked');
  assert.ok(
    Array.isArray(j9.holes) && j9.holes.some((h) => h.kind === 'copper' && h.layer === 1 && h.net === 'PA1'),
    'Footprint-embedded copper Line on layer 1 must be captured into body.holes[] for physical copper clearance',
  );
});
