import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';

import {
  generateCam350AutoImportMacro,
  runPcbDfmOnScene,
} from '../dist/pcb/pcbDfmService.js';
import { runPcbSimulationOnScene } from '../dist/pcb/pcbSimulateService.js';
import { findEdaCoreBinary, runSiPiAuditWithRustWorker } from '../dist/pcb/rustCoreBridge.js';
import { startDaemon } from '../dist/server.js';

const mm = (v) => Math.round(v * 1e6);

function makePin(id, number, net, xMm, yMm, wMm = 0.8, hMm = 0.8, layer = 1, extra = {}) {
  return {
    id,
    number,
    net,
    layer,
    xNm: mm(xMm),
    yNm: mm(yMm),
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    ...extra,
  };
}

function makePart(ref, name, xMm, yMm, wMm, hMm, pins, layer = 1, extra = {}) {
  const frame = {
    minXNm: mm(xMm - wMm / 2),
    minYNm: mm(yMm - hMm / 2),
    maxXNm: mm(xMm + wMm / 2),
    maxYNm: mm(yMm + hMm / 2),
  };
  return {
    id: `comp_${ref}`,
    ref,
    name,
    layer,
    rotation: 0,
    xNm: mm(xMm),
    yNm: mm(yMm),
    fixed: false,
    addIntoBom: true,
    frame,
    bounds: frame,
    pins,
    ...extra,
  };
}

function makeTrack(id, net, layer, axMm, ayMm, bxMm, byMm, widthMm = 0.2) {
  return {
    id,
    net,
    layer,
    widthNm: mm(widthMm),
    a: { xNm: mm(axMm), yNm: mm(ayMm) },
    b: { xNm: mm(bxMm), yNm: mm(byMm) },
  };
}

function makeVia(id, net, xMm, yMm, holeMm = 0.3, diaMm = 0.6) {
  return {
    id,
    net,
    xNm: mm(xMm),
    yNm: mm(yMm),
    holeNm: mm(holeMm),
    diameterNm: mm(diaMm),
  };
}

function makeBoardScene({ parts, tracks = [], vias = [], copperLayers, boardW = 50, boardH = 35, obstacles = [] }) {
  const layers = copperLayers ?? [
    { id: 1, name: 'TopLayer', signal: true },
    { id: 2, name: 'BottomLayer', signal: true },
  ];
  return {
    target: { project: 'proj-sim-1', pcb: 'pcb-sim-1', tab: 'tab-sim-1' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(boardW), maxYNm: mm(boardH) },
    outlineId: 'outline_1',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: mm(boardW), yNm: 0 },
      { xNm: mm(boardW), yNm: mm(boardH) },
      { xNm: 0, yNm: mm(boardH) },
    ],
    copperLayers: layers,
    parts,
    silk: [],
    obstacles: [
      ...obstacles,
      ...vias.map((v) => ({
        id: v.id,
        type: 'Via',
        net: v.net,
        layer: 12,
        bounds: {
          minXNm: v.xNm - Math.round(v.diameterNm / 2),
          minYNm: v.yNm - Math.round(v.diameterNm / 2),
          maxXNm: v.xNm + Math.round(v.diameterNm / 2),
          maxYNm: v.yNm + Math.round(v.diameterNm / 2),
        },
      })),
    ],
    tracks,
    vias,
  };
}

test('1. JLC Ecosystem DFM engine: clean 2L board passes, defective 2L flags blockers, 6L downgrades VIPPO to info, CAM350 macro generated', () => {
  const cleanScene = makeBoardScene({
    parts: [
      makePart('U1', 'STM32F103C8T6', 25, 18, 7, 7, [
        makePin('u1p1', '1', 'VDD_3V3', 21.5, 19, 0.5, 1.0),
        makePin('u1p2', '2', 'GND', 21.5, 17, 0.5, 1.0),
        makePin('u1p3', '3', 'SIG_A', 28.5, 18, 0.5, 1.0),
      ]),
      makePart('C1', '100nF_0603', 18, 18, 1.6, 0.8, [
        makePin('c1p1', '1', 'VDD_3V3', 18.6, 18, 0.6, 0.8),
        makePin('c1p2', '2', 'GND', 17.4, 18, 0.6, 0.8),
      ]),
      makePart('R1', '10k_0603', 34, 18, 1.6, 0.8, [
        makePin('r1p1', '1', 'SIG_A', 33.4, 18, 0.6, 0.8),
        makePin('r1p2', '2', 'GND', 34.6, 18, 0.6, 0.8),
      ]),
    ],
    tracks: [
      makeTrack('t1', 'VDD_3V3', 1, 18.6, 18, 21.5, 19, 0.30),
      makeTrack('t2', 'SIG_A', 1, 28.5, 18, 33.4, 18, 0.20),
    ],
    vias: [makeVia('v1', 'GND', 15, 15, 0.3, 0.6)],
  });

  const cleanRep = runPcbDfmOnScene(cleanScene, { material: 'FR4', board_thickness_mm: 1.6, include_smt: true });
  assert.equal(cleanRep.ok, true);
  assert.equal(cleanRep.verdict, 'pass', `Expected clean 2L pass, got blockers: ${JSON.stringify(cleanRep.findings.filter((f) => f.severity === 'blocker'))}`);
  assert.equal(cleanRep.counts.blocker, 0);
  assert.equal(cleanRep.pcb_checks.length, 18, 'Must report all 18 official JLCPCB PCB DFM items');
  assert.equal(cleanRep.smt_checks.length, 7, 'Must report all 7 official JLCPCB SMT DFM items');

  // Defective 2L scene: ultra-thin 0.06mm trace, acute <45° bend, via-in-pad on SMD pad, copper near edge
  const buggyScene = makeBoardScene({
    parts: [
      makePart('U1', 'SOIC8', 25, 18, 6, 5, [
        makePin('u1p1', '1', 'VDD_3V3', 22, 18, 0.8, 1.2),
        makePin('u1p2', '2', 'GND', 28, 18, 0.8, 1.2),
      ]),
      makePart('C1', '0603', 25, 18, 1.6, 0.8, [
        makePin('c1p1', '1', 'VDD_3V3', 24.4, 18, 0.6, 0.8),
        makePin('c1p2', '2', 'GND', 25.6, 18, 0.6, 0.8),
      ]),
    ],
    tracks: [
      makeTrack('t_thin', 'VDD_3V3', 1, 10, 10, 16, 10, 0.06),
      makeTrack('t_acute1', 'SIG_X', 1, 10, 20, 18, 20, 0.2),
      makeTrack('t_acute2', 'SIG_X', 1, 18, 20, 12, 22, 0.2), // ~18 deg acute acid trap
      makeTrack('t_edge', 'SIG_E', 1, 0.05, 5, 0.05, 15, 0.2),
    ],
    vias: [
      makeVia('v_vip', 'VDD_3V3', 22, 18, 0.2, 0.35), // directly inside U1 pad 1 + 2L micro-via
    ],
  });

  const buggyRep = runPcbDfmOnScene(buggyScene, { material: 'FR4', include_smt: true });
  assert.equal(buggyRep.verdict, 'fail');
  assert.ok(buggyRep.counts.blocker >= 3, `Expected >=3 blockers, got ${buggyRep.counts.blocker}`);
  assert.ok(buggyRep.findings.some((f) => f.code === 'jlc_via_in_pad' && f.severity === 'blocker'));
  assert.ok(buggyRep.findings.some((f) => f.code === 'jlc_acute_angle' && f.severity === 'blocker'));
  assert.ok(buggyRep.repair_tickets.length > 0);
  assert.notEqual(buggyRep.recommended_repair_scope, 'none');

  // 6-layer board downgrades via-in-pad to info (JLCPCB free resin-plugged VIPPO)
  const scene6L = makeBoardScene({
    parts: [
      makePart('U1', 'QFN16', 25, 18, 4, 4, [
        makePin('u1p1', '1', 'VDD_3V3', 23, 18, 0.8, 1.0),
      ]),
    ],
    vias: [makeVia('v_vip6', 'VDD_3V3', 23, 18, 0.2, 0.35)],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 15, name: 'GND', signal: false },
      { id: 16, name: 'Inner2', signal: true },
      { id: 17, name: 'Inner3', signal: true },
      { id: 18, name: 'PWR', signal: false },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
  });
  const rep6L = runPcbDfmOnScene(scene6L, { material: 'FR4', include_smt: false });
  const vip6 = rep6L.findings.find((f) => f.code === 'jlc_via_in_pad');
  assert.ok(vip6, '6L scene should still report via-in-pad observation');
  assert.equal(vip6.severity, 'info', '6L board should auto-downgrade via-in-pad to info');

  // CAM350 AutoImport macro generation
  const macro = generateCam350AutoImportMacro('C:\\temp\\gerbers_cam350');
  assert.ok(macro.macroContent.includes('autoimport_dir@'), 'CAM350 macro must invoke autoimport_dir@');
  assert.ok(macro.macroContent.includes('gerbers_cam350'));
});

test('2. Post-landing PCB simulation & Rust eda-core SIPI_AUDIT + MNA_SIM integration', async () => {
  const rustBin = findEdaCoreBinary();
  assert.ok(rustBin, 'Compiled Rust eda-core-cli binary must be present for SIPI_AUDIT & MNA_SIM tests');

  // Direct Rust SIPI_AUDIT IPC check
  const directSiPi = await runSiPiAuditWithRustWorker(
    {
      mode: 'DECOUPLE_LOOP',
      ruleId: 'R2_TEST',
      icRef: 'U1',
      capRef: 'C1',
      maxLoopAreaMm2: 20,
      hasReferencePlaneGeometry: true,
      hasContinuousReturnCopper: true,
      loopVertices: [
        { xNm: 0, yNm: 0, zNm: 0 },
        { xNm: mm(2), yNm: 0, zNm: 0 },
        { xNm: mm(2), yNm: mm(2), zNm: 0 },
        { xNm: 0, yNm: mm(2), zNm: 0 },
      ],
    },
    { binPath: rustBin },
  );
  assert.equal(directSiPi.ok, true);
  assert.equal(directSiPi.status, 'Pass');

  // Full board post-layout simulation with:
  // - Thin 0.10mm VBUS_5V trace carrying 2.0A -> triggers DC IR-drop & IPC-2152 temp rise blocker
  // - Foreign CLK_SCK trace intruding 0.1mm from crystal Y1 -> triggers Rust R4 crystal guard blocker
  // - Long parallel CLK_SCK & ADC_IN traces -> triggers crosstalk warning/blocker
  // - Decoupling caps C1 (100nF) & C2 (10uF) on VDD_3V3 -> exercises Rust MNA PDN_Z11
  // - Long high-speed SPI_SCK -> exercises Rust MNA SPARAM2 + TRAN
  const simScene = makeBoardScene({
    parts: [
      makePart('J1', 'USB_C', 4, 18, 4, 8, [
        makePin('j1p1', '1', 'VBUS_5V', 5, 19, 0.8, 1.0),
        makePin('j1p2', '2', 'GND', 5, 17, 0.8, 1.0),
      ]),
      makePart('U1', 'STM32F103', 32, 18, 8, 8, [
        makePin('u1p1', '1', 'VBUS_5V', 28, 19, 0.6, 0.8),
        makePin('u1p2', '2', 'VDD_3V3', 28, 17, 0.6, 0.8),
        makePin('u1p3', '3', 'GND', 36, 17, 0.6, 0.8),
        makePin('u1p4', '4', 'SPI_SCK', 36, 19, 0.6, 0.8),
      ]),
      makePart('C1', '100nF', 26, 16, 1.6, 0.8, [
        makePin('c1p1', '1', 'VDD_3V3', 25.4, 16, 0.6, 0.8),
        makePin('c1p2', '2', 'GND', 26.6, 16, 0.6, 0.8),
      ]),
      makePart('C2', '10uF', 24, 16, 2.0, 1.2, [
        makePin('c2p1', '1', 'VDD_3V3', 23.2, 16, 0.6, 0.8),
        makePin('c2p2', '2', 'GND', 24.8, 16, 0.6, 0.8),
      ]),
      makePart('Y1', '8MHz_XTAL', 15, 28, 3.2, 2.5, [
        makePin('y1p1', '1', 'XTAL_IN', 14, 28, 0.8, 0.8),
        makePin('y1p2', '2', 'XTAL_OUT', 16, 28, 0.8, 0.8),
      ]),
    ],
    tracks: [
      makeTrack('t_vbus', 'VBUS_5V', 1, 5, 19, 28, 19, 0.10), // 23mm x 0.10mm carrying 2.0A -> hot!
      makeTrack('t_vdd', 'VDD_3V3', 1, 23.2, 16, 28, 17, 0.30),
      makeTrack('t_xtal_agg', 'CLK_SCK', 1, 14.1, 25, 14.1, 31, 0.15), // intrudes right across Y1 pin 1!
      makeTrack('t_par_clk', 'SPI_SCK', 1, 10, 6, 36, 6, 0.15),
      makeTrack('t_par_adc', 'ADC_IN', 1, 10, 6.32, 36, 6.32, 0.15), // 26mm parallel @ 0.17mm edge gap!
    ],
    vias: [
      makeVia('v_gnd1', 'GND', 26.6, 15, 0.3, 0.6),
      makeVia('v_spi', 'SPI_SCK', 36, 12, 0.3, 0.6),
    ],
  });

  const rep = await runPcbSimulationOnScene(simScene, {
    power_loads: [{ net: 'VBUS_5V', current_a: 2.0, voltage_v: 5.0, max_drop_pct: 5.0 }],
    critical_nets: ['SPI_SCK'],
    binPath: rustBin,
  });

  assert.equal(rep.ok, true);
  assert.equal(rep.verdict, 'fail', 'Defective power rail + crystal intrusion must fail simulation gate');
  assert.ok(rep.findings.some((f) => f.suite === 'dc_ir_drop' && f.severity === 'blocker'), 'Must flag DC IR-drop / temp-rise blocker on VBUS_5V');
  assert.ok(rep.findings.some((f) => f.suite === 'si_pi_geometry' && f.rule_id === 'R4_Y1' && f.severity === 'blocker'), 'Rust R4 must flag crystal keepout intrusion');
  assert.ok(rep.findings.some((f) => f.suite === 'impedance_crosstalk' && f.rule_id === 'SIM_PARALLEL_CROSSTALK'), 'Must flag parallel crosstalk between SPI_SCK and ADC_IN');
  assert.ok((rep.summary_metrics.pdn_ac?.length ?? 0) >= 1, 'Rust MNA PDN_Z11 must return summary metrics for VDD_3V3');
  assert.ok((rep.summary_metrics.signal_channel?.length ?? 0) >= 1, 'Rust MNA SPARAM2/TRAN must return metrics for SPI_SCK');
  assert.ok(rep.scope_limitations.length >= 1, 'Must always surface honest scope limitations');
  assert.ok(rep.repair_tickets.length >= 1, 'Must produce structured bounce-back repair tickets');
});

test('3. Purified 3-role HTTP RBAC: pcb_review owns DFM/Sim/read-only inspection and is 403-blocked from ALL micro-ops; pcb_floorplan owns routing/pour/CLI micro-ops', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-rbac-ws-'));
  const tmpPi = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-pcb-rbac-pi-'));
  const dbPath = path.join(tmpPi, 'tool-library-test.db');
  const prevEdaPort = process.env.EDA_PORT;
  const prevPiDir = process.env.PI_CODING_AGENT_DIR;

  const mockScene = makeBoardScene({
    parts: [
      makePart('U1', 'SOIC8', 25, 18, 6, 5, [
        makePin('u1p1', '1', 'VDD_3V3', 22, 18, 0.8, 1.0),
        makePin('u1p2', '2', 'GND', 28, 18, 0.8, 1.0),
      ]),
    ],
    tracks: [makeTrack('t1', 'VDD_3V3', 1, 15, 18, 22, 18, 0.25)],
    vias: [makeVia('v1', 'GND', 29, 18, 0.3, 0.6)],
  });

  const mockCli = {
    async callCliCommand(cmd, args) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'mock-pcb-1', status: 'alive', headless: false, title: 'MockPCB' }];
      }
      if (cmd === 'doc.api' || cmd === 'doc.format') {
        return { total: 1, matches: [{ name: 'PCB_Layer' }] };
      }
      if (cmd === 'invoke') {
        const code = String(args?.code ?? '');
        if (code.includes('piLayout.capture')) {
          return { scene: mockScene, stamp: 'mock-stamp-1' };
        }
        if (code.includes('piLayout.applyPatch')) {
          return { ok: true, createdPourIds: ['pour_1'], createdTrackIds: [], createdViaIds: [] };
        }
        if (code.includes('getDfmAvailability')) {
          return { available: false, reason: 'NOT_PRIVATE' };
        }
        if (code.includes('dmt_SelectControl?.getCurrentDocumentInfo')) {
          return { ok: true, switched: false, created: false, pcbUuid: 'pcb-sim-1', tabId: 'tab-sim-1' };
        }
        return { ok: true, value: { ok: true, board: 'MockPCB' }, rolledBack: false };
      }
      return { ok: true };
    },
  };

  let daemon;
  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: mockCli,
      toolLibraryDbPath: dbPath,
    });
    const base = `http://127.0.0.1:${daemon.port}`;

    const reg = async (role, sid) => {
      const r = await fetch(`${base}/api/agent/identity/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eda-control-secret': daemon.controlSecret },
        body: JSON.stringify({ sessionId: sid, role, cwd: tmpWs }),
      });
      const j = await r.json();
      assert.equal(r.status, 200, `register ${role} failed: ${JSON.stringify(j)}`);
      assert.ok(j.identityToken, `missing identityToken for ${role}: ${JSON.stringify(j)}`);
      return j.identityToken;
    };

    const post = async (urlPath, body, token) => {
      const r = await fetch(`${base}${urlPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eda-identity-token': token },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };

    const fpTok = await reg('pcb_floorplan', 'sid-fp');
    const layTok = await reg('pcb_layout', 'sid-lay');
    const revTok = await reg('pcb_review', 'sid-rev');

    // A. pcb_review ALLOWED on DFM, Simulate, and allowlisted read-only CLI tools
    const dfmRes = await post('/api/eda/pcb/dfm', { cwd: tmpWs, board_material: 'FR4' }, revTok);
    assert.equal(dfmRes.status, 200, `pcb_review /dfm failed: ${JSON.stringify(dfmRes.data)}`);
    assert.equal(dfmRes.data.ok, true);
    assert.equal(dfmRes.data.pcb_checks.length, 18);

    const simRes = await post('/api/eda/pcb/simulate', { cwd: tmpWs, analyses: ['dc_ir_drop', 'impedance_crosstalk'] }, revTok);
    assert.equal(simRes.status, 200, `pcb_review /simulate failed: ${JSON.stringify(simRes.data)}`);
    assert.equal(simRes.data.ok, true);

    const roCli = await post('/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'cli.board_info', cwd: tmpWs }, revTok);
    assert.equal(roCli.status, 200, `pcb_review must be allowed read-only cli.board_info: ${JSON.stringify(roCli.data)}`);

    // B. pcb_review STRICTLY 403-BLOCKED from ALL micro-ops, write CLI, routing/pour/via/silk tools & tool saving
    for (const [label, url, body] of [
      ['rev cli_script', '/api/eda/pcb/tools/run', { mode: 'cli_script', script: 'return 1;', cwd: tmpWs }],
      ['rev cli_doc', '/api/eda/pcb/tools/run', { mode: 'cli_doc', doc_search: 'PCB_Layer', cwd: tmpWs }],
      ['rev cli.import_changes', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'cli.import_changes', cwd: tmpWs }],
      ['rev route.rust_3d apply', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'route.rust_3d', params: { nets: ['VDD_3V3'] }, apply: true, cwd: tmpWs }],
      ['rev pour.gnd_plane apply', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'pour.gnd_plane', apply: true, cwd: tmpWs }],
      ['rev via.resize apply', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'via.resize', apply: true, cwd: tmpWs }],
      ['rev silk.auto_designators', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'silk.auto_designators', cwd: tmpWs }],
      ['rev save cli_script', '/api/eda/pcb/tools/save', { tool_id: 'cli.rev_no', kind: 'cli_script', title: 'x', summary: 'x', script_source: 'return 1;', cwd: tmpWs }],
    ]) {
      const denied = await post(url, body, revTok);
      assert.equal(denied.status, 403, `Purified pcb_review MUST be 403-blocked on ${label}, got ${denied.status}`);
    }

    // C. pcb_floorplan ALLOWED on routing/pour/CLI micro-ops, 403-BLOCKED from DFM/Sim/patch landing
    const fpPour = await post('/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'pour.gnd_plane', params: { net: 'GND', layers: [2] }, apply: true, cwd: tmpWs }, fpTok);
    assert.equal(fpPour.status, 200, `pcb_floorplan MUST be allowed pour.gnd_plane(apply=true): ${JSON.stringify(fpPour.data)}`);
    assert.equal(fpPour.data.applied, true);

    const fpCli = await post('/api/eda/pcb/tools/run', { mode: 'cli_script', script: 'return { tweaked: true };', cwd: tmpWs }, fpTok);
    assert.equal(fpCli.status, 200, `pcb_floorplan MUST keep full cli_script access: ${JSON.stringify(fpCli.data)}`);

    for (const [label, tok, url] of [
      ['fp /dfm', fpTok, '/api/eda/pcb/dfm'],
      ['fp /simulate', fpTok, '/api/eda/pcb/simulate'],
      ['lay /dfm', layTok, '/api/eda/pcb/dfm'],
      ['lay /simulate', layTok, '/api/eda/pcb/simulate'],
    ]) {
      const denied = await post(url, { cwd: tmpWs }, tok);
      assert.equal(denied.status, 403, `${label} MUST be 403-blocked, got ${denied.status}`);
    }
  } finally {
    if (daemon) await daemon.close();
    if (prevEdaPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevEdaPort;
    if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiDir;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});
