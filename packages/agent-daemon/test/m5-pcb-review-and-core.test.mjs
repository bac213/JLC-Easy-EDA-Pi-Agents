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
const { savePcbFloorplan, previewInterModuleTrunks } = await use('floorplanService');
const { getRustCoreStatus, solvePeripheralsBatchWithRust, solvePeripheralsWithRust } = await use('rustCoreBridge');
const { solvePeripherals } = await use('peripheralSolver');
const { placementPolicy } = await use('peripheralPolicy');
const { peripheralScope } = await use('peripheralScope');
const { EDGE, expand, GAP, GRID, REACH } = await use('scene');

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
