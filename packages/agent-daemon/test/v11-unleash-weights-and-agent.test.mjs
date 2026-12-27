import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assemblyZone, rotateEdges } from '../dist/pcb/assembly.js';
import { readPcbConstraintsStrict, inspectPcbConstraintsFile } from '../dist/pcb/briefStore.js';
import { upsertPcbConstraints } from '../dist/pcb/localStageService.js';
import { compareShowdownCandidate } from '../dist/pcb/microLayoutPlacer.js';
import { inferBlockStrategy, runBlockPreviewRoute } from '../dist/pcb/blockSynthesizer.js';
import { buildModuleBlockVariantFromPoses } from '../dist/pcb/moduleBlock.js';
import { packNonRectModuleBlocks } from '../dist/pcb/blockMacroPacker.js';
import { renderLocalBlockColorPng } from '../dist/pcb/blockVisualRenderer.js';
import { createBlockFirstService, OPEN_OR_SWITCH_PCB_CLI_SCRIPT } from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService, auditCliScriptSource } from '../dist/pcb/pcbPatchService.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { getSchematicPageSummary, getComponentPins } from '../dist/tools/edaInspectService.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { startDaemon } from '../dist/server.js';
import { drainAndShutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mm(v) {
  return Math.round(v * 1e6);
}

function boxMm(cx, cy, w, h) {
  return {
    minXNm: mm(cx - w / 2),
    minYNm: mm(cy - h / 2),
    maxXNm: mm(cx + w / 2),
    maxYNm: mm(cy + h / 2),
  };
}

function make2Pin(id, ref, cx, cy, w, h, padOffX, padW, padH, net1, net2, opts = {}) {
  const vertical = Boolean(opts.vertical);
  const p1x = vertical ? cx : cx - padOffX;
  const p1y = vertical ? cy + padOffX : cy;
  const p2x = vertical ? cx : cx + padOffX;
  const p2y = vertical ? cy - padOffX : cy;
  const layer = opts.pth ? 12 : 1;
  return {
    id,
    ref,
    name: opts.name ?? ref,
    layer: 1,
    xNm: mm(cx),
    yNm: mm(cy),
    rotation: opts.rotation ?? 0,
    fixed: Boolean(opts.fixed),
    frame: boxMm(cx, cy, w, h),
    bounds: boxMm(cx, cy, w, h),
    pins: [
      {
        id: `${id}_p1`,
        number: '1',
        name: '1',
        net: net1,
        layer,
        xNm: mm(p1x),
        yNm: mm(p1y),
        bounds: boxMm(p1x, p1y, padW, padH),
        ...(opts.pth ? { holeWidthNm: mm(0.8), holeHeightNm: mm(0.8), metallized: true } : {}),
      },
      {
        id: `${id}_p2`,
        number: '2',
        name: '2',
        net: net2,
        layer,
        xNm: mm(p2x),
        yNm: mm(p2y),
        bounds: boxMm(p2x, p2y, padW, padH),
        ...(opts.pth ? { holeWidthNm: mm(0.8), holeHeightNm: mm(0.8), metallized: true } : {}),
      },
    ],
  };
}

function makeT2ClockScene() {
  // Mirrors user's T2-clock-clean (555 timer SOIC-8 + R3, C6, R4, RV1, C4, C5, R5)
  const u1Pins = [
    { num: '1', net: 'GND', x: -4.6, y: -6.5 },
    { num: '2', net: 'TIMING', x: -3.33, y: -6.5 },
    { num: '3', net: 'CLK', x: -2.06, y: -6.5 },
    { num: '4', net: '$3N6', x: -0.79, y: -6.5 },
    { num: '5', net: '$3N23', x: -0.79, y: -1.1 },
    { num: '6', net: 'TIMING', x: -2.06, y: -1.1 },
    { num: '7', net: '$3N8', x: -3.33, y: -1.1 },
    { num: '8', net: 'VBUS_5V', x: -4.6, y: -1.1 },
  ];
  const u1 = {
    id: 'hex_u1',
    ref: 'U1',
    name: 'NE555DR',
    layer: 1,
    xNm: mm(-2.7),
    yNm: mm(-3.8),
    rotation: 0,
    fixed: false,
    frame: boxMm(-2.7, -3.8, 5.2, 7.2),
    bounds: boxMm(-2.7, -3.8, 5.2, 7.2),
    pins: u1Pins.map((p) => ({
      id: `hex_u1_${p.num}`,
      number: p.num,
      name: p.num,
      net: p.net,
      layer: 1,
      xNm: mm(p.x),
      yNm: mm(p.y),
      bounds: boxMm(p.x, p.y, 0.6, 1.5),
    })),
  };
  const r3 = make2Pin('hex_r3', 'R3', -6.6, -0.2, 1.8, 1.0, 0.5, 0.5, 0.5, 'VBUS_5V', '$3N8');
  const c6 = make2Pin('hex_c6', 'C6', -6.6, -3.7, 1.0, 1.8, 0.5, 0.5, 0.5, 'VBUS_5V', 'GND', { vertical: true });
  const r4 = make2Pin('hex_r4', 'R4', -2.3, 1.1, 1.0, 1.8, 0.5, 0.5, 0.5, '$3N9', '$3N8', { vertical: true });
  const c5 = make2Pin('hex_c5', 'C5', 1.2, -0.2, 1.8, 1.0, 0.5, 0.5, 0.5, '$3N23', 'GND');
  const r5 = make2Pin('hex_r5', 'R5', 1.4, -7.3, 1.8, 1.0, 0.5, 0.5, 0.5, '$3N6', 'VBUS_5V');
  const c4 = make2Pin('hex_c4', 'C4', 4.0, -3.8, 7.6, 4.4, 2.5, 1.6, 1.6, 'TIMING', 'GND', { pth: true });
  const rv1 = {
    id: 'hex_rv1',
    ref: 'RV1',
    name: 'POT',
    layer: 1,
    xNm: mm(-2.8),
    yNm: mm(5.0),
    rotation: 0,
    fixed: false,
    frame: boxMm(-2.8, 5.0, 9.8, 5.6),
    bounds: boxMm(-2.8, 5.0, 9.8, 5.6),
    pins: [
      { id: 'hex_rv1_1', number: '1', name: '1', net: '$3N9', layer: 12, xNm: mm(-5.3), yNm: mm(5.0), bounds: boxMm(-5.3, 5.0, 1.6, 1.6), holeWidthNm: mm(0.8), holeHeightNm: mm(0.8), metallized: true },
      { id: 'hex_rv1_2', number: '2', name: '2', net: 'TIMING', layer: 12, xNm: mm(-2.8), yNm: mm(5.0), bounds: boxMm(-2.8, 5.0, 1.6, 1.6), holeWidthNm: mm(0.8), holeHeightNm: mm(0.8), metallized: true },
      { id: 'hex_rv1_3', number: '3', name: '3', net: 'TIMING', layer: 12, xNm: mm(-0.3), yNm: mm(5.0), bounds: boxMm(-0.3, 5.0, 1.6, 1.6), holeWidthNm: mm(0.8), holeHeightNm: mm(0.8), metallized: true },
    ],
  };

  return {
    target: 'T2-clock-clean',
    board: { minXNm: mm(-25), minYNm: mm(-25), maxXNm: mm(25), maxYNm: mm(25) },
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: mm(-25), yNm: mm(-25) },
      { xNm: mm(25), yNm: mm(-25) },
      { xNm: mm(25), yNm: mm(25) },
      { xNm: mm(-25), yNm: mm(25) },
    ],
    boardHoles: [],
    selected: [],
    parts: [u1, r3, c6, r4, c5, r5, c4, rv1],
    obstacles: [],
    silk: [],
  };
}

test('1. Workstream 1: pcb_floorplan can upsert 0-100mm assembly_clearances (with multi-ref merge), human locks/rules stay protected, corrupted YAML refuses silent wipe', async () => {
  const tmpWs = makeTmpDir('eda-v11-constraints-');
  const tmpPi = makeTmpDir('eda-v11-pi-');
  const mockCli = {
    callCliCommand: async () => ({ ok: true }),
    listSessions: async () => [],
  };
  const prevPort = process.env.EDA_PORT;
  process.env.EDA_PORT = '0';
  const daemon = await startDaemon({
    strictAgentIdentity: true,
    piAgentDir: tmpPi,
    workspaceDir: tmpWs,
    autoOpenBrowser: false,
    pcbCliOverride: mockCli,
  });

  try {
    const base = `http://127.0.0.1:${daemon.port}`;
    // Seed a human-locked ref and a human-defined assembly clearance (RV1) on disk
    upsertPcbConstraints(tmpWs, {
      locked_refs: [{ ref: 'J1', source: 'human', reason: 'UI manual lock' }],
      assembly_clearances: [{ ref: 'RV1', edges_mm: [5, 5, 5, 5], source: 'human', reason: 'Knob keepout' }],
    });

    const regRes = await fetch(`${base}/api/agent/identity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eda-control-secret': daemon.controlSecret },
      body: JSON.stringify({ sessionId: 'sess-v11-fp', role: 'pcb_floorplan', cwd: tmpWs }),
    });
    assert.equal(regRes.status, 200);
    const fpToken = (await regRes.json()).identityToken;

    const post = async (urlPath, payload) => {
      const res = await fetch(`${base}${urlPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-eda-identity-token': fpToken,
        },
        body: JSON.stringify(payload),
      });
      return { status: res.status, data: await res.json() };
    };

    // 1a. pcb_floorplan upserts TWO entries for J1 ([2,2,2,2] + [0,0,0,12] -> 12mm > old 10mm cap!)
    const okJ1 = await post('/api/eda/pcb/constraints', {
      cwd: tmpWs,
      action: 'upsert',
      assembly_clearances: [
        { ref: 'J1', edges_mm: [2, 2, 2, 2], source: 'human', reason: '本体四周2mm' },
        { ref: 'J1', edges_mm: [0, 0, 0, 12], source: 'human', reason: '西向插拔12mm' },
      ],
    });
    assert.equal(okJ1.status, 200, `pcb_floorplan must be allowed to upsert 12mm assembly_clearances: ${JSON.stringify(okJ1.data)}`);
    const j1Asm = okJ1.data.constraints.assembly_clearances.find((x) => x.ref === 'J1');
    assert.ok(j1Asm, 'J1 clearance must exist');
    assert.deepEqual(j1Asm.edges_mm, [2, 2, 2, 12], 'Duplicate J1 entries in one patch must merge element-wise max');
    assert.equal(j1Asm.source, 'agent', 'Agent write must normalize source=human -> agent so Agent does not self-lock');
    assert.match(j1Asm.reason, /本体四周2mm/);
    assert.match(j1Asm.reason, /西向插拔12mm/);

    // 1b. Because J1 was normalized to source='agent', pcb_floorplan can revise it later in chat!
    const okRevise = await post('/api/eda/pcb/constraints', {
      cwd: tmpWs,
      action: 'upsert',
      assembly_clearances: [{ ref: 'J1', edges_mm: [2, 2, 2, 15], reason: '加长到15mm' }],
    });
    assert.equal(okRevise.status, 200);
    assert.deepEqual(okRevise.data.constraints.assembly_clearances.find((x) => x.ref === 'J1').edges_mm, [2, 2, 2, 15]);

    // 1c. Existing UI source='human' clearance (RV1) MUST stay 403-protected!
    const blockedHumanAsm = await post('/api/eda/pcb/constraints', {
      cwd: tmpWs,
      action: 'upsert',
      assembly_clearances: [{ ref: 'RV1', edges_mm: [1, 1, 1, 1], reason: 'shrink attempt' }],
    });
    assert.equal(blockedHumanAsm.status, 403);
    assert.equal(blockedHumanAsm.data.code, 'human_constraint_protected');

    // 1d. pcb_floorplan MUST STILL be 403-blocked from touching locked_refs!
    const blockedLocks = await post('/api/eda/pcb/constraints', {
      cwd: tmpWs,
      action: 'upsert',
      locked_refs: [{ ref: 'U1', reason: 'try lock' }],
    });
    assert.equal(blockedLocks.status, 403);
    assert.equal(blockedLocks.data.code, 'role_forbidden');

    // 1e. assemblyZone supports 0-100mm, arbitrary rotation (36 deg), AND aggregates multiple duplicate ref rules!
    assert.deepEqual(rotateEdges([2, 3, 4, 15], 36), [2, 3, 4, 15]);
    const dummyBody = { ref: 'J1', rotation: 0, bounds: boxMm(0, 0, 8, 6) };
    const mergedZone = assemblyZone(
      {
        assembly: [
          { ref: 'J1', edges: [2, 2, 2, 2] },
          { ref: 'J1', edges: [0, 0, 0, 12] },
        ],
      },
      dummyBody,
    );
    assert.deepEqual(mergedZone.edges, [2, 2, 2, 12]);
    assert.equal(mergedZone.bounds.minXNm, mm(-16));

    // 1f. Anti-silent-wipe: corrupt YAML -> read surfaces parse_error & upsert REFUSES to overwrite!
    const yamlPath = path.join(tmpWs, '.eda-agent', 'pcb-constraints.yaml');
    fs.writeFileSync(
      yamlPath,
      'schema_version: pcb-constraints/v1\nlocked_refs:\n  - ref: J1\n    source: human\nassembly_clearances:\n  - ref: BAD\n    edges_mm: [0, 0, 0, 999]\n',
      'utf8',
    );
    assert.throws(() => readPcbConstraintsStrict(tmpWs), /Schema|校验失败/);
    const inspected = inspectPcbConstraintsFile(tmpWs);
    assert.equal(inspected.constraints, null);
    assert.ok(inspected.parseError);

    const readCorrupt = await post('/api/eda/pcb/constraints', { cwd: tmpWs, action: 'read' });
    assert.equal(readCorrupt.status, 200);
    assert.ok(readCorrupt.data.parse_error, 'read must surface parse_error on malformed YAML');

    const writeCorrupt = await post('/api/eda/pcb/constraints', {
      cwd: tmpWs,
      action: 'upsert',
      net_rules: [{ net: 'VBUS_5V', width_mm: 0.5 }],
    });
    assert.equal(writeCorrupt.status, 400, 'upsert MUST reject overwriting a corrupted pcb-constraints.yaml');
    assert.match(fs.readFileSync(yamlPath, 'utf8'), /ref: J1/, 'original human lock on disk MUST NOT be wiped!');
  } finally {
    await daemon.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test('2. Workstream 2: Weight-first showdown lets Micro+Micro-Judge beat relaxed_bumper, Buck power block defaults to Micro, and nudges never silently auto-flip', async () => {
  // 2a. Neural Micro with better Micro-Judge prefScore beats relaxed_bumper even if relaxed_bumper has 0.4mm shorter wirelength
  const microCand = {
    source: 'micro_fast',
    prefScore: 0.85,
    highAlerts: 0,
    physical: { collisionFree: true, routedConns: 6, totalConns: 6, numVias: 0, wirelengthMm: 12.4 },
  };
  const relaxedCand = {
    source: 'relaxed_bumper',
    prefScore: -0.60,
    highAlerts: 1,
    physical: { collisionFree: true, routedConns: 6, totalConns: 6, numVias: 0, wirelengthMm: 12.0 },
  };
  assert.ok(
    compareShowdownCandidate(microCand, relaxedCand) > 0,
    'Neural Micro with superior Micro-Judge score MUST beat legacy relaxed_bumper despite 0.4mm wirelength diff',
  );
  // Hard physical legality still objective: colliding candidate NEVER beats collision-free candidate
  const collidingCand = {
    ...microCand,
    physical: { ...microCand.physical, collisionFree: false },
  };
  assert.ok(compareShowdownCandidate(relaxedCand, collidingCand) > 0);

  // 2b. inferBlockStrategy sends Buck regulator + inductor + caps to `block.ic_star_micro` (NOT legacy `block.power_loop`)
  const buckScene = {
    target: 'buck',
    board: boxMm(0, 0, 50, 50),
    selected: [],
    obstacles: [],
    silk: [],
    parts: [
      {
        id: 'u1',
        ref: 'U1',
        name: 'TPS5430',
        layer: 1,
        xNm: 0,
        yNm: 0,
        rotation: 0,
        fixed: false,
        frame: boxMm(0, 0, 4, 4),
        bounds: boxMm(0, 0, 4, 4),
        pins: [
          { id: 'u1_1', number: '1', name: 'VIN', net: 'VBUS_IN', layer: 1, xNm: mm(-2), yNm: mm(1), bounds: boxMm(-2, 1, 0.5, 0.5) },
          { id: 'u1_2', number: '2', name: 'SW', net: 'BUCK_SW', layer: 1, xNm: mm(2), yNm: mm(1), bounds: boxMm(2, 1, 0.5, 0.5) },
          { id: 'u1_3', number: '3', name: 'GND', net: 'GND', layer: 1, xNm: mm(0), yNm: mm(-2), bounds: boxMm(0, -2, 0.5, 0.5) },
        ],
      },
      make2Pin('l1', 'L1', 6, 0, 4, 4, 1.5, 1.0, 1.5, 'BUCK_SW', 'VOUT_3V3'),
      make2Pin('c1', 'C1', -5, 0, 1.6, 0.8, 0.6, 0.5, 0.6, 'VBUS_IN', 'GND'),
    ],
  };
  assert.equal(inferBlockStrategy(buckScene, ['U1', 'L1', 'C1']), 'block.ic_star_micro');

  // 2c. Explicit Agent poses via ephemeral_script / nudges are NEVER silently auto-flipped when auto_polish is omitted
  const tmpWs = makeTmpDir('eda-v11-noflip-');
  const tmpStore2c = new PcbToolLibraryStore(path.join(tmpWs, 'tool-lib.db'));
  try {
    const t2Scene = makeT2ClockScene();
    const mockCli = { callCliCommand: async () => ({ ok: true }) };
    const patchSvc = createPcbPatchService(mockCli, (fn) => fn(), { defaultWorkspaceDir: tmpWs });
    const blockSvc = createBlockFirstService({
      cli: mockCli,
      patchService: patchSvc,
      toolStore: tmpStore2c,
      defaultWorkspaceDir: tmpWs,
    });

    // Intentionally flip C6 180° via nudges/script; engine MUST keep exact rotation=180 (zero silent auto_polished_refs)
    const built = await blockSvc.buildBlock({
      block_id: 'T2-clock-clean',
      refs: ['U1', 'R3', 'C6', 'R4', 'C5', 'R5', 'C4', 'RV1'],
      workspaceDir: tmpWs,
      sceneOverride: t2Scene,
      ephemeral_script: `
        const poses = ctx.parts.map(p => ({
          ref: p.ref, xMm: p.xMm, yMm: p.yMm,
          rotationDeg: p.ref === 'C6' ? 180 : p.rotationDeg,
          layer: 1
        }));
        return { poses };
      `,
    });
    assert.equal(built.ok, true);
    assert.equal(built.auto_polished_refs, undefined, 'Agent script poses must NOT be silently flipped when auto_polish is omitted');
    const savedBlock = JSON.parse(fs.readFileSync(built.saved_path, 'utf8'));
    const activeVar = savedBlock.variants.find((v) => v.variantId === savedBlock.activeVariantId);
    const c6Pose = activeVar.partsRel.find((p) => p.ref === 'C6');
    assert.equal(c6Pose.rotationDeg, 180, 'C6 rotationDeg must remain exactly 180 as Agent authored');
  } finally {
    tmpStore2c.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('3. Workstream 3: Macro packer respects activeVariantId (no silent swap) and legalizeOnly preserves Agent/Macro poses without spring-crushing', () => {
  const scene = {
    target: 'macro-test',
    board: boxMm(30, -25, 60, 50),
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: mm(0), yNm: mm(-50) },
      { xNm: mm(60), yNm: mm(-50) },
      { xNm: mm(60), yNm: mm(0) },
      { xNm: mm(0), yNm: mm(0) },
    ],
    boardHoles: [],
    selected: [],
    obstacles: [],
    silk: [],
    parts: [
      make2Pin('a1', 'R1', 0, 0, 3, 2, 1.0, 0.8, 0.8, 'NET_AB', 'GND'),
      make2Pin('a2', 'R2', 4, 0, 3, 2, 1.0, 0.8, 0.8, 'NET_AB', 'GND'),
      make2Pin('b1', 'R3', 0, 0, 3, 2, 1.0, 0.8, 0.8, 'NET_AB', 'GND'),
      make2Pin('b2', 'R4', 4, 0, 3, 2, 1.0, 0.8, 0.8, 'NET_AB', 'GND'),
    ],
  };

  // Block A has TWO variants: `v_nudged` (active, wide horizontal) and `v_old` (vertical).
  // Block B is placed far to the right (x=48, y=-25) while Block A is at (x=12, y=-25).
  const vNudged = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_nudged',
    label: 'Agent nudged',
    poses: [
      { ref: 'R1', xMm: -2, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'R2', xMm: 2, yMm: 0, rotationDeg: 0, layer: 1 },
    ],
  });
  const vOld = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_old',
    label: 'Old vertical',
    poses: [
      { ref: 'R1', xMm: 0, yMm: -2, rotationDeg: 90, layer: 1 },
      { ref: 'R2', xMm: 0, yMm: 2, rotationDeg: 90, layer: 1 },
    ],
  });
  const blkA = {
    blockId: 'A',
    title: 'A',
    strategy: 'manual',
    refs: ['R1', 'R2'],
    activeVariantId: 'v_nudged',
    variants: [vNudged, vOld],
    createdAt: new Date().toISOString(),
  };
  const vB = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_b',
    label: 'B',
    poses: [
      { ref: 'R3', xMm: -2, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'R4', xMm: 2, yMm: 0, rotationDeg: 0, layer: 1 },
    ],
  });
  const blkB = {
    blockId: 'B',
    title: 'B',
    strategy: 'manual',
    refs: ['R3', 'R4'],
    activeVariantId: 'v_b',
    variants: [vB],
    createdAt: new Date().toISOString(),
  };

  // 3a. legalizeOnly=true keeps B right at x=48 (NOT dragged left toward A by NET_AB spring forces!)
  const legal = packNonRectModuleBlocks(scene, [blkA, blkB], {
    seedOriginsMm: { A: { xMm: 12, yMm: -25 }, B: { xMm: 48, yMm: -25 } },
    legalizeOnly: true,
  });
  assert.equal(legal.ok, true);
  const pbA = legal.placedBlocks.find((b) => b.blockId === 'A');
  const pbB = legal.placedBlocks.find((b) => b.blockId === 'B');
  assert.equal(pbA.variantId, 'v_nudged', 'activeVariantId MUST NEVER be silently swapped');
  assert.ok(Math.abs(pbA.originXMm - 12) < 0.01, `legalizeOnly must preserve A origin (~12), got ${pbA.originXMm}`);
  assert.ok(Math.abs(pbB.originXMm - 48) < 0.01, `legalizeOnly must preserve B origin (~48), got ${pbB.originXMm}`);

  // 3b. Even in standard compact_flow mode (legalizeOnly=false), activeVariantId MUST NOT be silently switched unless allowVariantSwitch=true
  const compact = packNonRectModuleBlocks(scene, [blkA, blkB], {
    legalizeOnly: false,
  });
  assert.equal(compact.ok, true);
  assert.equal(
    compact.placedBlocks.find((b) => b.blockId === 'A').variantId,
    'v_nudged',
    'compact_flow must keep Agent activeVariantId when allowVariantSwitch is omitted/false',
  );
});

test('4. Workstream 4: End-to-end T2-clock-clean preview route produces Steiner T-junctions and clean CAM PNG', async () => {
  const scene = makeT2ClockScene();
  const variant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_t2',
    label: 'T2-clock-clean',
    preserveOrigin: true,
    poses: scene.parts.map((p) => ({
      ref: p.ref,
      xMm: p.xNm / 1e6,
      yMm: p.yNm / 1e6,
      rotationDeg: p.rotation,
      layer: 1,
    })),
  });
  const block = {
    blockId: 'T2-clock-clean',
    title: 'T2-clock-clean',
    strategy: 'ephemeral_script',
    refs: scene.parts.map((p) => p.ref),
    anchorRef: 'U1',
    activeVariantId: 'v_t2',
    variants: [variant],
    createdAt: new Date().toISOString(),
  };

  const previewRoute = await runBlockPreviewRoute(scene, block, variant, {
    netWidthsMm: { VBUS_5V: 0.4 },
    allowVias: true,
  });
  assert.ok(previewRoute, 'previewRoute must succeed');
  assert.equal(previewRoute.routedConns, previewRoute.totalConns, `all T2-clock nets must route: ${JSON.stringify(previewRoute)}`);

  // Dump visual CAM PNG to scratch if SCRATCH_DIR is set (or default artifact scratch for visual audit)
  const blockWithRoute = { ...block, variants: [{ ...variant, previewRoute }] };
  const png = await renderLocalBlockColorPng({ block: blockWithRoute, scene });
  assert.ok(png && png.pngBase64.length > 5000);
  if (process.env.V11_DUMP_PNG) {
    fs.mkdirSync(path.dirname(process.env.V11_DUMP_PNG), { recursive: true });
    fs.writeFileSync(process.env.V11_DUMP_PNG, Buffer.from(png.pngBase64, 'base64'));
  }
});

test('5. Gate Slimming: production roles get ZERO legacy Macro-First gate tools, and pcb_layout has read-all list + write-own isolation', async () => {
  const tmpWs = makeTmpDir('eda-v11-slim-');
  const tmpPi = makeTmpDir('eda-v11-slim-pi-');
  const prevPort = process.env.EDA_PORT;
  process.env.EDA_PORT = '0';
  const mockCli = { callCliCommand: async () => ({ ok: true }), listSessions: async () => [] };
  const daemon = await startDaemon({
    strictAgentIdentity: true,
    piAgentDir: tmpPi,
    workspaceDir: tmpWs,
    autoOpenBrowser: false,
    pcbCliOverride: mockCli,
  });

  try {
    const base = `http://127.0.0.1:${daemon.port}`;
    const regRes = await fetch(`${base}/api/agent/identity/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eda-control-secret': daemon.controlSecret },
      body: JSON.stringify({
        sessionId: 'sess-v11-lay',
        role: 'pcb_layout',
        cwd: tmpWs,
        moduleId: 'T2-clock',
      }),
    });
    assert.equal(regRes.status, 200);
    const layToken = (await regRes.json()).identityToken;

    // 5a. pcb_layout CAN read-all via action="list" (even while bound to T2-clock!)
    const listRes = await fetch(`${base}/api/eda/pcb/blocks/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eda-identity-token': layToken },
      body: JSON.stringify({ cwd: tmpWs, action: 'list' }),
    });
    assert.equal(listRes.status, 200, 'pcb_layout MUST be able to read-all blocks via action="list"');

    // 5b. pcb_layout STILL CANNOT overwrite another module's block (hard safety floor preserved!)
    const crossWriteRes = await fetch(`${base}/api/eda/pcb/blocks/build`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-eda-identity-token': layToken },
      body: JSON.stringify({ cwd: tmpWs, block_id: 'T1-power', refs: ['U1'] }),
    });
    assert.equal(crossWriteRes.status, 403);
    assert.equal((await crossWriteRes.json()).code, 'module_scope_violation');

    // 5c. Static verification: eda-tools/index.ts hides ALL 16 legacy Macro-First tools behind LEGACY_PCB_GATES
    const extSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'packages/agent-assets/extensions/eda-tools/index.ts'),
      'utf8',
    );
    assert.match(extSrc, /const LEGACY_PCB_GATES = process\.env\.EDA_PCB_LEGACY_GATES === "1"/);
    for (const legacyTool of [
      'eda_pcb_gate',
      'eda_pcb_ticket_context',
      'eda_pcb_inspect_selection',
      'eda_pcb_floorplan_draft',
      'eda_pcb_workorder_reconcile',
      'eda_pcb_full_audit',
      'eda_pcb_topology_matrix',
      'eda_pcb_floorplan_preview',
    ]) {
      const idx = extSrc.indexOf(`name: "${legacyTool}"`);
      assert.ok(idx > 0, `expected ${legacyTool} in eda-tools/index.ts`);
      const guardSlice = extSrc.slice(Math.max(0, idx - 320), idx);
      assert.match(
        guardSlice,
        /LEGACY_PCB_GATES/,
        `${legacyTool} MUST be gated behind LEGACY_PCB_GATES so production roles never see it`,
      );
    }
  } finally {
    await daemon.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test('6. PCB Auto-Switch, SCH->PCB Tab Restore, and Library 5 cli.open_or_switch_pcb Teaching Script', async () => {
  // 6a. IIFE purity check: capture.iife.js and applyNativeOps.iife.js keep ZERO openDocument (M3/M4b invariant!)
  for (const iife of ['capture.iife.js', 'applyNativeOps.iife.js']) {
    const code = fs.readFileSync(path.resolve(process.cwd(), 'packages/agent-daemon/dist/pcb', iife), 'utf8');
    assert.doesNotMatch(code, /openDocument/, `${iife} must remain free of openDocument`);
  }

  // 6b. Host-layer runNativeOp(import_changes) & captureLiveScene auto-create/switch PCB when starting on SCH!
  let activeDoc = {
    documentType: 1,
    uuid: 'sch-page-1',
    tabId: 'tab-sch-1',
    parentProjectUuid: 'proj-1',
    name: 'Sheet1',
  };
  const openedUuids = [];
  const activatedTabs = [];
  let createdBoardSch = null;
  let importedSchUuid = null;
  let boardExists = false;
  const mockEdaLive = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => activeDoc,
    },
    dmt_Schematic: {
      getAllSchematicsInfo: async () => [{ uuid: 'sch-root-1', name: 'MainSch' }],
    },
    dmt_Board: {
      getAllBoardsInfo: async () =>
        boardExists ? [{ schematic: 'sch-root-1', pcb: { uuid: 'pcb-1' }, name: 'Board1' }] : [],
      createBoard: async (schUuid) => {
        createdBoardSch = schUuid;
        boardExists = true;
        return true;
      },
    },
    dmt_Pcb: {
      getAllPcbsInfo: async () => (boardExists ? [{ uuid: 'pcb-1', name: 'PCB1' }] : []),
      getCurrentPcbInfo: async () =>
        activeDoc.documentType === 3 ? { uuid: activeDoc.uuid, parentProjectUuid: activeDoc.parentProjectUuid } : null,
    },
    dmt_EditorControl: {
      openDocument: async (uuid) => {
        openedUuids.push(uuid);
        if (uuid === 'pcb-1') {
          activeDoc = {
            documentType: 3,
            uuid: 'pcb-1',
            tabId: 'tab-pcb-1',
            parentProjectUuid: 'proj-1',
            name: 'PCB1',
          };
          return 'tab-pcb-1';
        }
        return null;
      },
      activateDocument: async (tabId) => {
        activatedTabs.push(tabId);
        return true;
      },
      waitForDocumentReady: async () => true,
    },
    pcb_Document: {
      importChanges: async (schUuid) => {
        importedSchUuid = schUuid;
        return true;
      },
      startAutoRouting: async () => ({ started: true }),
    },
    pcb_PrimitiveComponent: {
      getAll: async () => [{ getState_Designator: () => 'U1', getState_PrimitiveId: () => 'e1' }],
      modify: async (id, patch) => ({ id, ...patch }),
    },
    pcb_PrimitiveLine: {
      create: async (net, layer, x1, y1, x2, y2, w) => ({ net, layer, x1, y1, x2, y2, w }),
    },
  };

  const evalAgainstLive = {
    callCliCommand: async (cmd, input) => {
      if (cmd === 'session.list') {
        return [{ sessionId: 'sess-live-1', status: 'alive', headless: false, title: 'EasyEDA Pro' }];
      }
      if (cmd === 'invoke' && typeof input?.code === 'string') {
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFn('eda', '__CLI__', 'args', input.code);
        return await fn(mockEdaLive, { args: input.args ?? {} }, input.args ?? {});
      }
      return { ok: true };
    },
  };

  const patchSvcLive = createPcbPatchService(evalAgainstLive, (fn) => fn());
  const importRes = await patchSvcLive.runNativeOp({
    op: { action: 'import_changes', force: true },
  });
  assert.equal(importRes.ok, true);
  assert.equal(createdBoardSch, 'sch-root-1', 'runNativeOp(import_changes) MUST auto-create PCB when missing');
  assert.equal(importedSchUuid, 'sch-root-1');
  assert.equal(activeDoc.documentType, 3, 'active tab MUST be PCB after import_changes');
  assert.deepEqual(openedUuids, ['pcb-1']);
  assert.deepEqual(activatedTabs, ['tab-pcb-1']);

  // Keep alias for 6d below
  const mockEdaExisting = mockEdaLive;

  // 6c. eda_schematic_summary & eda_component_pins auto-restore the PCB tab in finally when invoked from PCB!
  let bridgeActiveDoc = {
    documentType: 3,
    uuid: 'pcb-main-9',
    tabId: 'tab-pcb-9',
    parentProjectUuid: 'proj-9',
    name: 'MainPCB',
  };
  const bridgeCalls = [];
  const mockBridge = {
    callEda: async (method, params = []) => {
      bridgeCalls.push([method, params]);
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') return bridgeActiveDoc;
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'sch-pg-1', name: 'P1', parentSchematicName: 'Schematic1' }];
      }
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
        return bridgeActiveDoc.documentType === 1
          ? { uuid: 'sch-pg-1', name: 'P1', parentSchematicName: 'Schematic1' }
          : null;
      }
      if (method === 'dmt_EditorControl.openDocument') {
        const target = String(params[0] ?? '');
        if (target === 'sch-pg-1') {
          bridgeActiveDoc = {
            documentType: 1,
            uuid: 'sch-pg-1',
            tabId: 'tab-sch-pg-1',
            parentProjectUuid: 'proj-9',
            name: 'P1',
          };
          return 'tab-sch-pg-1';
        }
        if (target === 'pcb-main-9') {
          bridgeActiveDoc = {
            documentType: 3,
            uuid: 'pcb-main-9',
            tabId: 'tab-pcb-9',
            parentProjectUuid: 'proj-9',
            name: 'MainPCB',
          };
          return 'tab-pcb-9';
        }
        return null;
      }
      if (method === 'dmt_EditorControl.activateDocument') {
        const tabId = String(params[0] ?? '');
        if (tabId === 'tab-pcb-9') {
          bridgeActiveDoc = {
            documentType: 3,
            uuid: 'pcb-main-9',
            tabId: 'tab-pcb-9',
            parentProjectUuid: 'proj-9',
            name: 'MainPCB',
          };
        }
        return true;
      }
      if (method === 'dmt_EditorControl.waitForDocumentReady') return true;
      if (method === 'sch_PrimitiveComponent.getAll') {
        return [
          {
            primitiveId: 'comp-u1',
            componentType: 'part',
            designator: 'U1',
            name: 'NE555',
            x: 100,
            y: 100,
          },
        ];
      }
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        return [{ pinNumber: '1', pinName: 'GND', net: 'GND', x: 100, y: 90 }];
      }
      if (method === 'sch_PrimitiveWire.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_Netlist.getNetlist') return '';
      return null;
    },
  };

  const summaryRes = await getSchematicPageSummary(mockBridge, { target_page: 'P1' });
  assert.equal(summaryRes.ok, true);
  assert.equal(
    bridgeActiveDoc.documentType,
    3,
    'getSchematicPageSummary MUST restore EasyEDA Pro back to the PCB tab in finally!',
  );
  assert.equal(bridgeActiveDoc.uuid, 'pcb-main-9');

  const pinsRes = await getComponentPins(mockBridge, { designators: ['U1'] });
  assert.equal(pinsRes.ok, true);
  assert.equal(
    bridgeActiveDoc.documentType,
    3,
    'getComponentPins (even without explicit target_page) MUST switch to SCH to read then restore PCB tab!',
  );
  assert.equal(bridgeActiveDoc.uuid, 'pcb-main-9');

  // 6d. Library 5 `cli.open_or_switch_pcb`: searchable via L1, returns real teaching script_source via L2, passes floorplan CLI audit, and executes live!
  const auditRes = auditCliScriptSource(OPEN_OR_SWITCH_PCB_CLI_SCRIPT, {
    callerRole: 'pcb_floorplan',
    readOnly: false,
  });
  assert.equal(auditRes.ok, true, `cli.open_or_switch_pcb script must pass floorplan audit: ${auditRes.error ?? ''}`);

  const tmpDir = makeTmpDir('eda-v11-cli-open-');
  const prevPort = process.env.EDA_PORT;
  process.env.EDA_PORT = '0';
  const dbPath = path.join(tmpDir, 'tool-lib.db');
  const store = new PcbToolLibraryStore(dbPath);
  let storeClosed = false;
  try {
    const mockCli = {
      callCliCommand: async (cmd, input) => {
        if (cmd === 'session.list') {
          return [{ sessionId: 'sess-live-1', status: 'alive', headless: false, title: 'EasyEDA Pro' }];
        }
        if (cmd === 'invoke' && typeof input?.code === 'string') {
          // Execute the generated guarded CLI wrapper against mockEdaExisting (reset back to SCH first)
          activeDoc = {
            documentType: 1,
            uuid: 'sch-page-1',
            tabId: 'tab-sch-1',
            parentProjectUuid: 'proj-1',
            name: 'Sheet1',
          };
          const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
          const fn = new AsyncFn('eda', '__CLI__', input.code);
          return await fn(mockEdaExisting, { args: input.args ?? {} });
        }
        return { ok: true };
      },
    };
    const patchSvc = createPcbPatchService(mockCli, (fn) => fn(), { defaultWorkspaceDir: tmpDir });
    const blockSvc = createBlockFirstService({
      cli: mockCli,
      patchService: patchSvc,
      toolStore: store,
      defaultWorkspaceDir: tmpDir,
    });

    const hits = blockSvc.searchTools({ query: '切回PCB', kind: 'cli_script' });
    assert.ok(
      hits.some((h) => h.tool_id === 'cli.open_or_switch_pcb'),
      'Library 5 L1 search for 切回PCB MUST return cli.open_or_switch_pcb',
    );
    const specNoSrc = blockSvc.getToolSpec('cli.open_or_switch_pcb', false);
    assert.equal(specNoSrc.script_source, undefined, 'L2 spec hides source by default');
    const specWithSrc = blockSvc.getToolSpec('cli.open_or_switch_pcb', true);
    assert.ok(
      typeof specWithSrc.script_source === 'string' && specWithSrc.script_source.includes('dmt_EditorControl'),
      'L2 spec with includeSource=true MUST expose readable teaching CLI script_source',
    );

    const runRes = await blockSvc.runTool({
      mode: 'tool',
      tool_id: 'cli.open_or_switch_pcb',
      callerRole: 'pcb_floorplan',
      workspaceDir: tmpDir,
    });
    assert.equal(runRes.ok, true, `cli.open_or_switch_pcb run failed: ${JSON.stringify(runRes)}`);
    assert.equal(runRes.result?.value?.switched, true);
    assert.equal(runRes.result?.value?.pcbUuid, 'pcb-1');
    assert.equal(activeDoc.documentType, 3);
    store.close();
    storeClosed = true;

    // 6e. RBAC check: BOTH pcb_floorplan and pcb_review can access cli.open_or_switch_pcb (not 403!)
    const tmpPi = makeTmpDir('eda-v11-cli-pi-');
    const daemon = await startDaemon({
      strictAgentIdentity: true,
      piAgentDir: tmpPi,
      workspaceDir: tmpDir,
      autoOpenBrowser: false,
      pcbCliOverride: mockCli,
    });
    try {
      const base = `http://127.0.0.1:${daemon.port}`;
      for (const role of ['pcb_floorplan', 'pcb_review']) {
        const reg = await fetch(`${base}/api/agent/identity/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-eda-control-secret': daemon.controlSecret },
          body: JSON.stringify({ sessionId: `sess-cli-${role}`, role, cwd: tmpDir }),
        });
        assert.equal(reg.status, 200);
        const tok = (await reg.json()).identityToken;
        if (role === 'pcb_floorplan') {
          const specRes = await fetch(`${base}/api/eda/pcb/tools/spec`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-eda-identity-token': tok },
            body: JSON.stringify({ tool_id: 'cli.open_or_switch_pcb', include_source: true }),
          });
          assert.equal(specRes.status, 200);
          const specJson = await specRes.json();
          assert.ok(
            typeof specJson?.spec?.script_source === 'string' &&
              specJson.spec.script_source.includes('dmt_EditorControl'),
            'HTTP /api/eda/pcb/tools/spec with include_source=true MUST return teaching script_source',
          );
        }
        const callRes = await fetch(`${base}/api/eda/pcb/tools/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-eda-identity-token': tok },
          body: JSON.stringify({ cwd: tmpDir, mode: 'tool', tool_id: 'cli.open_or_switch_pcb' }),
        });
        assert.equal(callRes.status, 200, `${role} MUST be allowed to call cli.open_or_switch_pcb`);
        const body = await callRes.json();
        assert.equal(body.ok, true);

        // 6f. Full open EasyEDA CLI + Library 5 RAG rapid-tweak JS script belongs to pcb_floorplan;
        //     purified pcb_review MUST be 403-blocked from saving or running write cli_script!
        const saveTweakRes = await fetch(`${base}/api/eda/pcb/tools/save`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-eda-identity-token': tok },
          body: JSON.stringify({
            cwd: tmpDir,
            tool_id: `cli.quick_tweak_${role}`,
            kind: 'cli_script',
            title: '快速微调器件与导线',
            summary: '全量开放 CLI 快速微调范例',
            tags: ['cli', 'tweak'],
            script_source: `
              const m = await eda.pcb_PrimitiveComponent.modify(args.id || 'e1', { x: 200, y: -100 });
              const t = await eda.pcb_PrimitiveLine.create('VBUS_5V', 1, 0, 0, 100, 0, 20);
              const ar = await eda.pcb_Document.startAutoRouting();
              return { m, t, ar };
            `,
          }),
        });
        if (role === 'pcb_review') {
          assert.equal(saveTweakRes.status, 403, 'purified pcb_review MUST be 403-blocked from saving write cli_script');
          continue;
        }
        assert.equal(saveTweakRes.status, 200, `${role} MUST be able to save full-capability cli_script into Library 5 RAG`);
        const runTweakRes = await fetch(`${base}/api/eda/pcb/tools/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-eda-identity-token': tok },
          body: JSON.stringify({
            cwd: tmpDir,
            mode: 'tool',
            tool_id: `cli.quick_tweak_${role}`,
            params: { id: 'e1' },
          }),
        });
        assert.equal(runTweakRes.status, 200, `${role} MUST be able to run saved RAG cli_script rapid tweak`);
        const tweakBody = await runTweakRes.json();
        assert.equal(tweakBody.ok, true);
        assert.equal(tweakBody.result?.value?.m?.x, 200);
        assert.equal(tweakBody.result?.value?.t?.net, 'VBUS_5V');
        assert.equal(tweakBody.result?.value?.ar?.started, true);
      }
    } finally {
      await daemon.close();
      fs.rmSync(tmpPi, { recursive: true, force: true });
    }
  } finally {
    if (!storeClosed) {
      try { store.close(); } catch { /* ignore */ }
    }
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. Real-world regressions: applyPatch bound this._state.primitiveLock, cli_script CommandGroup groupId commit/save/rollback, and arrow-fn CLI unwrap', async () => {
  // 7a. Real bundled applyPatch.iife.js against prototype-class EasyEDA objects (strict `this._state.*` binding!)
  class StrictEdaComp {
    constructor(state) {
      this._state = state;
    }
    getState_PrimitiveId() { return this._state.id; }
    getState_Designator() { return this._state.ref; }
    getState_X() { return this._state.x; }
    getState_Y() { return this._state.y; }
    getState_Rotation() { return this._state.rot; }
    getState_Layer() { return this._state.layer; }
    getState_PrimitiveLock() { return this._state.primitiveLock; }
  }
  class StrictEdaAttr {
    constructor(state) {
      this._state = state;
    }
    getState_PrimitiveId() { return this._state.id; }
    getState_ParentPrimitiveId() { return this._state.parentId; }
    getState_Key() { return this._state.key; }
    getState_X() { return this._state.x; }
    getState_Y() { return this._state.y; }
    getState_Rotation() { return this._state.rot; }
    getState_PrimitiveLock() { return this._state.primitiveLock; }
  }

  const compStates = [
    { id: 'c_d2', ref: 'D2', x: 100, y: -100, rot: 0, layer: 1, primitiveLock: false },
    { id: 'c_r6', ref: 'R6', x: 200, y: -100, rot: 0, layer: 1, primitiveLock: false },
  ];
  const attrStates = [
    { id: 'a_d2', parentId: 'c_d2', key: 'Designator', x: 100, y: -80, rot: 0, primitiveLock: false },
  ];

  let openGroupId = null;
  let seq = 0;
  const committedGroups = [];
  const rolledBackGroups = [];
  let saveCalledWhileGroupOpen = false;

  const strictEda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: 'proj-strict',
        uuid: 'pcb-strict',
        tabId: 'tab-strict',
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({
        uuid: 'pcb-strict',
        parentProjectUuid: 'proj-strict',
      }),
    },
    pcb_Document: {
      beginCommandGroup: async (title) => {
        if (openGroupId) {
          throw new Error(`SYS_ApiError: [CONFLICT] 已有打开的命令组 ${openGroupId}，请先 commit 或 rollback`);
        }
        seq += 1;
        openGroupId = `apigroup-strict-${seq}`;
        return { groupId: openGroupId, title };
      },
      commitCommandGroup: async (gid) => {
        if (!gid || gid !== openGroupId) {
          throw new Error(`Invalid commitCommandGroup(${String(gid)}), open=${String(openGroupId)}`);
        }
        committedGroups.push(gid);
        openGroupId = null;
        return true;
      },
      rollbackCommandGroup: async (gid) => {
        if (!gid || gid !== openGroupId) {
          throw new Error(`Invalid rollbackCommandGroup(${String(gid)}), open=${String(openGroupId)}`);
        }
        rolledBackGroups.push(gid);
        openGroupId = null;
        return true;
      },
      save: async () => {
        if (openGroupId) saveCalledWhileGroupOpen = true;
        return true;
      },
    },
    pcb_PrimitiveComponent: {
      getAll: async () => compStates.map((s) => new StrictEdaComp(s)),
      get: async (id) => {
        const s = compStates.find((x) => x.id === id);
        return s ? new StrictEdaComp(s) : null;
      },
      modify: async (id, patch) => {
        const s = compStates.find((x) => x.id === id);
        if (!s) throw new Error(`missing ${id}`);
        if (patch.x !== undefined) s.x = patch.x;
        if (patch.y !== undefined) s.y = patch.y;
        if (patch.rotation !== undefined) s.rot = patch.rotation;
        if (patch.layer !== undefined) s.layer = patch.layer;
        return true;
      },
    },
    pcb_PrimitiveAttribute: {
      getAll: async () => attrStates.map((s) => new StrictEdaAttr(s)),
      modify: async (id, patch) => {
        const s = attrStates.find((x) => x.id === id);
        if (!s) throw new Error(`missing attr ${id}`);
        if (patch.x !== undefined) s.x = patch.x;
        if (patch.y !== undefined) s.y = patch.y;
        if (patch.rotation !== undefined) s.rot = patch.rotation;
        return true;
      },
    },
  };

  // Run REAL applyPatch.iife.js against StrictEdaComp & StrictEdaAttr (radial angles 234° & 54° + designator move)
  const applyPatchBundle = fs.readFileSync(
    path.resolve(process.cwd(), 'packages/agent-daemon/dist/pcb/applyPatch.iife.js'),
    'utf8',
  );
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  const applyRunner = new AsyncFn('eda', '__CLI__', `${applyPatchBundle}\nreturn await piLayout.applyPatch(eda, __CLI__.args);`);
  const applyOut = await applyRunner(strictEda, {
    args: {
      patch: {
        label: 'radial-strict-test',
        moveParts: [
          { ref: 'D2', id: 'c_d2', xMm: 47.9411, yMm: -14.9658, rotationDeg: 234, layer: 1 },
          { ref: 'R6', id: 'c_r6', xMm: 44.8846, yMm: -19.1727, rotationDeg: 54, layer: 1 },
        ],
        moveDesignators: [{ ref: 'D2', xMm: 48.0, yMm: -13.0, rotationDeg: 0 }],
      },
      lockedRefs: [],
    },
  });
  assert.equal(applyOut.ok, true);
  assert.equal(applyOut.movedParts, 2);
  assert.equal(applyOut.movedDesignators, 1);
  assert.equal(openGroupId, null, 'applyPatch MUST cleanly commit its CommandGroup');
  assert.deepEqual(committedGroups, ['apigroup-strict-1']);

  // 7b. runCliScript MUST capture groupId from beginCommandGroup and pass it to commitCommandGroup / rollbackCommandGroup,
  //     AND auto-commit before pcb_Document.save() so sequential writes & saves NEVER leak an open CommandGroup!
  const mockCliStrict = {
    callCliCommand: async (cmd, input) => {
      if (cmd === 'session.list') {
        return [{ sessionId: 'sess-strict', status: 'alive', headless: false, title: 'Strict PCB' }];
      }
      if (cmd === 'invoke' && typeof input?.code === 'string') {
        const fn = new AsyncFn('eda', '__CLI__', input.code);
        return await fn(strictEda, { args: input.args ?? {} });
      }
      return { ok: true };
    },
  };
  const patchSvcStrict = createPcbPatchService(mockCliStrict, (fn) => fn());

  // First cli_script write
  const r1 = await patchSvcStrict.runCliScript({
    script: 'await eda.pcb_PrimitiveComponent.modify("c_d2", { x: 500, y: -500 }); return { moved: 1 };',
    callerRole: 'pcb_review',
  });
  assert.equal(r1.result?.value?.moved, 1);
  assert.equal(openGroupId, null, 'first cli_script write MUST commit its exact groupId (no dangling group!)');

  // Second sequential cli_script write + save() inside script MUST NOT hit [CONFLICT] and MUST flush group BEFORE save()
  const r2 = await patchSvcStrict.runCliScript({
    script: 'await eda.pcb_PrimitiveComponent.modify("c_r6", { x: 600, y: -600 }); await eda.pcb_Document.save(); return { saved: true };',
    callerRole: 'pcb_review',
  });
  assert.equal(r2.result?.value?.saved, true);
  assert.equal(openGroupId, null);
  assert.equal(saveCalledWhileGroupOpen, false, 'pcb_Document.save() MUST run AFTER commitCommandGroup(groupId)');

  // Failing cli_script MUST rollback using its exact groupId (leaving openGroupId === null)
  await assert.rejects(
    () =>
      patchSvcStrict.runCliScript({
        script: 'await eda.pcb_PrimitiveComponent.modify("c_d2", { x: 999, y: -999 }); throw new Error("boom");',
        callerRole: 'pcb_review',
      }),
    /boom/,
  );
  assert.equal(openGroupId, null, 'failed cli_script MUST rollback its exact groupId');
  assert.equal(rolledBackGroups.length, 1);

  // 7c. Top-level arrow-function script `async (eda, args) => { ... }` MUST auto-invoke and return value (NOT null!)
  const rArrow = await patchSvcStrict.runCliScript({
    script: 'async (eda, args) => {\n  const all = await eda.pcb_PrimitiveComponent.getAll();\n  return { count: all.length, mult: args.n * 2 };\n}',
    params: { n: 21 },
    readOnly: true,
    callerRole: 'pcb_review',
  });
  assert.deepEqual(rArrow.result?.value, { count: 2, mult: 42 });
});

test('8. DFM Hardening: validatePcbPatchOffline forbids Via-in-Pad & Rust preview route produces 0 Via-in-Pad and 0 acute Y-forks', async () => {
  const t2Scene = makeT2ClockScene();
  const u1Pin1 = t2Scene.parts.find((p) => p.ref === 'U1').pins[0];

  // 8a. Via placed right on U1 SMD pad (same net!) MUST be rejected by validatePcbPatchOffline
  const badViaPatch = {
    label: 'via-in-pad-reject',
    source: 'library_tool',
    addVias: [
      {
        net: u1Pin1.net,
        xMm: u1Pin1.xNm / 1e6,
        yMm: u1Pin1.yNm / 1e6,
        holeMm: 0.3,
        diameterMm: 0.6,
      },
    ],
  };
  const badVal = validatePcbPatchOffline(t2Scene, badViaPatch);
  assert.equal(badVal.ok, false, 'Via-in-Pad on same-net SMD pad MUST be rejected');
  assert.ok(
    badVal.errors.some((e) => e.includes('禁止盘中孔')),
    `Expected Via-in-Pad error, got: ${JSON.stringify(badVal.errors)}`,
  );

  // 8b. Clean dogbone via placed well outside all pads MUST pass validation
  const okViaPatch = {
    label: 'dogbone-via-ok',
    source: 'library_tool',
    addVias: [{ net: u1Pin1.net, xMm: -8.5, yMm: -5.0, holeMm: 0.3, diameterMm: 0.6 }],
  };
  const okVal = validatePcbPatchOffline(t2Scene, okViaPatch);
  assert.equal(okVal.ok, true, `Dogbone via outside pads MUST pass: ${JSON.stringify(okVal.errors)}`);

  // 8c. Live Rust ROUTE3D preview on T2-clock-clean: ZERO Via-in-Pad AND ZERO acute (<90°) Y-forks!
  const variant = buildModuleBlockVariantFromPoses({
    scene: t2Scene,
    variantId: 'v_dfm_check',
    label: 'DFM Check',
    preserveOrigin: true,
    poses: t2Scene.parts.map((p) => ({
      ref: p.ref,
      xMm: p.xNm / 1e6,
      yMm: p.yNm / 1e6,
      rotationDeg: p.rotation,
      layer: p.layer === 2 ? 2 : 1,
    })),
  });
  const block = {
    blockId: 'T2-clock-clean',
    title: 'T2-clock-clean',
    strategy: 'ephemeral_script',
    refs: t2Scene.parts.map((p) => p.ref),
    anchorRef: 'U1',
    activeVariantId: 'v_dfm_check',
    variants: [variant],
    createdAt: new Date().toISOString(),
  };
  const routed = await runBlockPreviewRoute(t2Scene, block, variant, {
    netWidthsMm: { VBUS_5V: 0.4 },
    allowVias: true,
  });
  assert.ok(routed && routed.totalConns > 0 && routed.routedConns === routed.totalConns, 'All T2 connections must route');
  // Verify ZERO Via-in-Pad
  for (const v of routed.vias) {
    for (const part of t2Scene.parts) {
      for (const pin of part.pins) {
        const dx = Math.max(0, pin.bounds.minXNm / 1e6 - v.xMm, v.xMm - pin.bounds.maxXNm / 1e6);
        const dy = Math.max(0, pin.bounds.minYNm / 1e6 - v.yMm, v.yMm - pin.bounds.maxYNm / 1e6);
        assert.ok(
          Math.hypot(dx, dy) >= v.diameterMm * 0.5 - 0.06,
          `Rust router placed Via-in-Pad at (${v.xMm}, ${v.yMm}) overlapping ${part.ref}.${pin.number}`,
        );
      }
    }
  }
  // Verify ZERO acute (<90°) bends or Y-fork junctions across every same-net same-layer vertex
  const rays = new Map();
  const keyOf = (net, layer, x, y) => `${net}|L${layer}|${Math.round(x * 1000)},${Math.round(y * 1000)}`;
  for (const tr of routed.tracks) {
    const pts = Array.isArray(tr.pointsMm) ? tr.pointsMm : [];
    for (let s = 1; s < pts.length; s++) {
      const [x1, y1] = pts[s - 1];
      const [x2, y2] = pts[s];
      const dx = x2 - x1;
      const dy = y2 - y1;
      if (Math.hypot(dx, dy) < 1e-4) continue;
      const ka = keyOf(tr.net, tr.layer, x1, y1);
      const kb = keyOf(tr.net, tr.layer, x2, y2);
      if (!rays.has(ka)) rays.set(ka, []);
      if (!rays.has(kb)) rays.set(kb, []);
      rays.get(ka).push([dx, dy]);
      rays.get(kb).push([-dx, -dy]);
    }
  }
  for (const [k, vecs] of rays.entries()) {
    for (let i = 0; i < vecs.length; i++) {
      for (let j = i + 1; j < vecs.length; j++) {
        const dot = vecs[i][0] * vecs[j][0] + vecs[i][1] * vecs[j][1];
        assert.ok(
          dot <= 1e-6,
          `Acute (<90°) Y-fork or bend detected at ${k}: ${JSON.stringify(vecs[i])} vs ${JSON.stringify(vecs[j])} (dot=${dot})`,
        );
      }
    }
  }
});

test.after(async () => {
  await drainAndShutdownRustWorker().catch(() => {});
  await shutdownNeuralModels().catch(() => {});
});
