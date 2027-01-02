import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import {
  buildModuleBlockVariantFromPoses,
  checkNonRectInsideBoard,
  computeNonRectPairOverlapMtv,
} from '../dist/pcb/moduleBlock.js';
import {
  synthesizeCircularArrayBlock,
  synthesizeEdgeConnectorBankBlock,
  synthesizeIcStarMicroBlock,
  synthesizePassiveArrayBlock,
  synthesizePowerLoopBlock,
} from '../dist/pcb/blockSynthesizer.js';
import { packNonRectModuleBlocks } from '../dist/pcb/blockMacroPacker.js';
import {
  computeMovedPartBoundsNm,
  ProblemCircuitBreaker,
  validatePcbPatchOffline,
} from '../dist/pcb/pcbPatch.js';
import { executePcbSandboxScript } from '../dist/pcb/pcbToolSandbox.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import {
  BUILTIN_PCB_TOOLS,
  createBlockFirstService,
} from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { startDaemon } from '../dist/server.js';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';
import { drainAndShutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';

const NM = 25400;
const mm = (v) => Math.round(v * 1e6);
const mil = (vMm) => (vMm * 1e6) / NM;

function makePart(ref, xMm, yMm, wMm, hMm, pins = [], opts = {}) {
  const xNm = mm(xMm);
  const yNm = mm(yMm);
  const hw = mm(wMm / 2);
  const hh = mm(hMm / 2);
  const bounds = {
    minXNm: xNm - hw,
    minYNm: yNm - hh,
    maxXNm: xNm + hw,
    maxYNm: yNm + hh,
  };
  return {
    id: opts.id ?? `id_${ref}`,
    ref,
    name: opts.name ?? ref,
    layer: opts.layer ?? 1,
    rotation: opts.rotation ?? 0,
    fixed: opts.fixed === true,
    addIntoBom: opts.dnp ? false : true,
    xNm,
    yNm,
    frame: { ...bounds },
    bounds,
    pins: pins.map((p, idx) => {
      const px = xNm + mm(p.dxMm ?? 0);
      const py = yNm + mm(p.dyMm ?? 0);
      return {
        id: `${ref}_p${idx + 1}`,
        number: String(p.number ?? idx + 1),
        net: p.net ?? '',
        layer: opts.layer ?? 1,
        xNm: px,
        yNm: py,
        bounds: {
          minXNm: px - mm(0.25),
          minYNm: py - mm(0.25),
          maxXNm: px + mm(0.25),
          maxYNm: py + mm(0.25),
        },
      };
    }),
  };
}

function makeScene(parts, boardW = 60, boardH = 40, holes = []) {
  return {
    target: { project: 'proj-v9', pcb: 'pcb-v9' },
    selected: parts.map((p) => p.id),
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(boardW), maxYNm: mm(boardH) },
    outlineId: 'outline-1',
    boardOutlineKind: holes.length ? 'polygon' : 'rect',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: mm(boardW), yNm: 0 },
      { xNm: mm(boardW), yNm: mm(boardH) },
      { xNm: 0, yNm: mm(boardH) },
    ],
    boardHoles: holes.map((h) => h.map(([x, y]) => ({ xNm: mm(x), yNm: mm(y) }))),
    boardAreaMm2: boardW * boardH,
    silk: [],
    parts,
    obstacles: [],
  };
}

// ---------------------------------------------------------------------------
// Test 1: True Non-Rectangular Tetris Interlocking & Hollow-Ring / Hole Wraparound
// ---------------------------------------------------------------------------
test('1. Non-rectangular Macro Tetris: L-shape interlocking (AABB overlap, 0 real collisions) + hollow ring + mounting hole wrap', () => {
  // Build two big L-shaped blocks: each occupies 18x18mm AABB with a 10x10mm empty quadrant!
  // On a 26x26mm board, TWO 18x18mm AABBs CANNOT fit without overlapping AABBs —
  // ONLY true non-rectangular sub-rect interlocking can fit both cleanly!
  const parts = [
    makePart('LA1', 0, 0, 18, 6, [{ number: '1', net: 'SIG_LINK', dxMm: 8, dyMm: 0 }]),
    makePart('LA2', -6, 6, 6, 12, [{ number: '1', net: 'GND', dxMm: 0, dyMm: 0 }]),
    makePart('LB1', 0, 0, 18, 6, [{ number: '1', net: 'SIG_LINK', dxMm: -8, dyMm: 0 }]),
    makePart('LB2', 6, -6, 6, 12, [{ number: '1', net: 'GND', dxMm: 0, dyMm: 0 }]),
  ];
  const scene = makeScene(parts, 26, 26);

  const varA = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_L_a',
    label: 'L-shape A',
    poses: [
      { ref: 'LA1', xMm: 0, yMm: -6, rotationDeg: 0 },
      { ref: 'LA2', xMm: -6, yMm: 3.5, rotationDeg: 0 },
    ],
  });
  const varB = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_L_b',
    label: 'L-shape B',
    poses: [
      { ref: 'LB1', xMm: 0, yMm: 6, rotationDeg: 0 },
      { ref: 'LB2', xMm: 6, yMm: -3.5, rotationDeg: 0 },
    ],
  });

  // Confirm both blocks are genuinely irregular (fillRatio < 0.7)
  assert.ok(varA.fillRatio < 0.72, `L-shape A fillRatio should be < 0.72, got ${varA.fillRatio}`);
  assert.ok(varB.fillRatio < 0.72, `L-shape B fillRatio should be < 0.72, got ${varB.fillRatio}`);

  const blockA = {
    blockId: 'L_A',
    strategy: 'test',
    refs: ['LA1', 'LA2'],
    activeVariantId: varA.variantId,
    variants: [varA],
    createdAt: new Date().toISOString(),
  };
  const blockB = {
    blockId: 'L_B',
    strategy: 'test',
    refs: ['LB1', 'LB2'],
    activeVariantId: varB.variantId,
    variants: [varB],
    createdAt: new Date().toISOString(),
  };

  // Place them interlocked on a 26x26mm board where two 18x18mm AABBs CANNOT fit without AABB overlap!
  const packed = packNonRectModuleBlocks(scene, [blockA, blockB], {
    interBlockGapMm: 0.8,
    edgeClearanceMm: 0.5,
    allowRotation: true,
    steps: 60,
  });

  assert.equal(packed.ok, true, `Interlocking L-shapes must pack cleanly on 26x26mm board: ${JSON.stringify(packed.metrics)} / ${packed.warnings}`);
  assert.equal(packed.metrics.interBlockCollisions, 0);
  assert.equal(packed.metrics.boardViolations, 0);
  assert.ok(packed.metrics.nonRectCompactnessPct > 25, `must report significant non-rect area savings, got ${packed.metrics.nonRectCompactnessPct}%`);

  // Verify AABBs actually overlap (proving AABB collision avoidance would have FAILED!), while real sub-rects have 0 overlap!
  const pA = packed.placedBlocks[0];
  const pB = packed.placedBlocks[1];
  const aabbOverlaps = !(
    pA.aabb.maxX + 0.8 <= pB.aabb.minX ||
    pB.aabb.maxX + 0.8 <= pA.aabb.minX ||
    pA.aabb.maxY + 0.8 <= pB.aabb.minY ||
    pB.aabb.maxY + 0.8 <= pA.aabb.minY
  );
  assert.equal(aabbOverlaps, true, 'Two 18x18 L-blocks on a 26x26 board MUST have overlapping outer AABBs (true Tetris interlocking!)');
  const exactOverlap = computeNonRectPairOverlapMtv(pA.collisionRects, pA.aabb, pB.collisionRects, pB.aabb, 0.8);
  assert.equal(exactOverlap.colliding, false, 'Real sub-rect collision must be 0!');

  // Test hollow-center circular LED ring + inner central MCU block placed INSIDE the ring!
  const ringLeds = Array.from({ length: 8 }, (_, i) =>
    makePart(`D${i + 1}`, -100, -100, 2.0, 2.0, [{ number: '1', net: 'LED_BUS' }]),
  );
  const centerMcu = makePart('U_CTR', -100, -100, 5.0, 5.0, [{ number: '1', net: 'LED_BUS' }]);
  const ringScene = makeScene([...ringLeds, centerMcu], 40, 40);
  const ringBlock = synthesizeCircularArrayBlock(ringScene, {
    blockId: 'led_ring',
    refs: ringLeds.map((p) => p.ref),
    params: { radius_mm: 12 },
  });
  ringBlock.pinnedWorldPosMm = { xMm: 20, yMm: 20, rotationDeg: 0 };
  const ctrVar = buildModuleBlockVariantFromPoses({
    scene: ringScene,
    variantId: 'v_ctr',
    label: 'Center MCU',
    poses: [{ ref: 'U_CTR', xMm: 0, yMm: 0, rotationDeg: 0 }],
  });
  const ctrBlock = {
    blockId: 'center_mcu',
    strategy: 'test',
    refs: ['U_CTR'],
    activeVariantId: 'v_ctr',
    variants: [ctrVar],
    createdAt: new Date().toISOString(),
  };
  const ringPacked = packNonRectModuleBlocks(ringScene, [ringBlock, ctrBlock], {
    interBlockGapMm: 1.0,
    seedOriginsMm: { center_mcu: { xMm: 20, yMm: 20 } },
  });
  assert.equal(ringPacked.ok, true, 'Small MCU block must fit cleanly INSIDE hollow LED ring!');
  const placedCtr = ringPacked.placedBlocks.find((b) => b.blockId === 'center_mcu');
  assert.ok(placedCtr && Math.hypot(placedCtr.originXMm - 20, placedCtr.originYMm - 20) < 5, 'MCU should stay nested inside the hollow LED ring');

  // Test L-shaped block wrapping around a mounting hole located in its concave corner!
  const holePoly = [
    [14, 14],
    [22, 14],
    [22, 22],
    [14, 22],
  ];
  const holeScene = makeScene(parts.slice(0, 2), 26, 26, [holePoly]);
  // Translate L-shape A so its occupied arms are at bottom/left and its empty top-right corner surrounds the hole [14..22, 14..22]
  const wrappedRects = varA.collisionRects.map((rc) => ({
    ...rc,
    minX: rc.minX + 12,
    maxX: rc.maxX + 12,
    minY: rc.minY + 12,
    maxY: rc.maxY + 12,
  }));
  const holeCheck = checkNonRectInsideBoard(
    wrappedRects,
    holeScene.board,
    holeScene.boardPolygon,
    holeScene.boardHoles,
    0.5,
  );
  assert.equal(holeCheck.inside, true, 'L-shaped block must wrap cleanly around a mounting hole in its empty corner!');
});

// ---------------------------------------------------------------------------
// Test 2: Stage 1 Board-Free Local Synthesis (out-of-board components -> clean ModuleBlocks)
// ---------------------------------------------------------------------------
test('2. Stage 1 board-free local synthesis: out-of-board parts (-250mm) synthesize cleanly across all 5 builtin strategies', async () => {
  // Dump ALL components way outside the board (-250 mm), simulating fresh LCEDA import!
  const parts = [
    makePart('U1', -250, -250, 7, 7, [
      { number: '1', net: 'VDD_3V3', dxMm: -3.2, dyMm: 1.5 },
      { number: '2', net: 'GND', dxMm: -3.2, dyMm: -1.5 },
      { number: '3', net: 'SPI_CLK', dxMm: 3.2, dyMm: 1.5 },
      { number: '4', net: 'SPI_MOSI', dxMm: 3.2, dyMm: 0 },
      { number: '5', net: 'UART_TX', dxMm: 3.2, dyMm: -1.5 },
    ]),
    makePart('C1', -240, -250, 1.6, 0.8, [
      { number: '1', net: 'VDD_3V3', dxMm: -0.6, dyMm: 0 },
      { number: '2', net: 'GND', dxMm: 0.6, dyMm: 0 },
    ]),
    makePart('C2', -235, -250, 1.6, 0.8, [
      { number: '1', net: 'VDD_3V3', dxMm: -0.6, dyMm: 0 },
      { number: '2', net: 'GND', dxMm: 0.6, dyMm: 0 },
    ]),
    makePart('R1', -230, -250, 1.6, 0.8, [
      { number: '1', net: 'SPI_CLK', dxMm: -0.6, dyMm: 0 },
      { number: '2', net: 'EXT_CLK', dxMm: 0.6, dyMm: 0 },
    ]),
    // Power block parts
    makePart('U2', -220, -240, 4, 4, [
      { number: '1', net: 'VBUS_5V', dxMm: -1.8, dyMm: 0 },
      { number: '2', net: 'GND', dxMm: 0, dyMm: -1.8 },
      { number: '3', net: 'VDD_3V3', dxMm: 1.8, dyMm: 0 },
    ]),
    makePart('C3', -215, -240, 2.0, 1.2, [
      { number: '1', net: 'VBUS_5V', dxMm: -0.7, dyMm: 0 },
      { number: '2', net: 'GND', dxMm: 0.7, dyMm: 0 },
    ]),
    makePart('C4', -210, -240, 2.0, 1.2, [
      { number: '1', net: 'VDD_3V3', dxMm: -0.7, dyMm: 0 },
      { number: '2', net: 'GND', dxMm: 0.7, dyMm: 0 },
    ]),
    // Edge connector + passive array
    makePart('J1', -200, -230, 9, 7, [
      { number: '1', net: 'VBUS_5V', dxMm: -2, dyMm: 2 },
      { number: '2', net: 'UART_TX', dxMm: 2, dyMm: 2 },
    ]),
    makePart('R2', -190, -230, 1.6, 0.8, [{ number: '1', net: 'EXT_CLK' }, { number: '2', net: 'IO_1' }]),
    makePart('R3', -185, -230, 1.6, 0.8, [{ number: '1', net: 'SPI_MOSI' }, { number: '2', net: 'IO_2' }]),
    makePart('R4', -180, -230, 1.6, 0.8, [{ number: '1', net: 'IO_1' }, { number: '2', net: 'GND' }]),
  ];
  const scene = makeScene(parts, 60, 40);

  const mcuBlock = await synthesizeIcStarMicroBlock(scene, {
    blockId: 'T2-mcu',
    refs: ['U1', 'C1', 'C2', 'R1'],
  });
  assert.ok(mcuBlock.variants.length >= 1);
  assert.equal(mcuBlock.refs.length, 4);
  assert.ok(mcuBlock.variants[0].ports.some((p) => p.net === 'VDD_3V3'), 'MCU block must expose external VDD_3V3 port');
  assert.ok(mcuBlock.variants[0].ports.some((p) => p.net === 'UART_TX'), 'MCU block must expose external UART_TX port');

  const pwrBlock = await synthesizePowerLoopBlock(scene, {
    blockId: 'T1-power',
    refs: ['U2', 'C3', 'C4'],
  });
  assert.ok(pwrBlock.variants.length >= 1);
  assert.equal(pwrBlock.domain, 'power');

  const ioBlock = synthesizeEdgeConnectorBankBlock(scene, {
    blockId: 'T3-io',
    refs: ['J1'],
    edgePreference: 'W',
  });
  assert.equal(ioBlock.edgePreference, 'W');

  const arrBlock = synthesizePassiveArrayBlock(scene, {
    blockId: 'T4-passives',
    refs: ['R2', 'R3', 'R4'],
  });
  assert.equal(arrBlock.variants.length, 2, 'Passive array should emit both grid and linear strip variants');

  // Now pack ALL 4 blocks together into 60x40mm board!
  const packed = packNonRectModuleBlocks(scene, [mcuBlock, pwrBlock, ioBlock, arrBlock], {
    interBlockGapMm: 1.0,
    edgeClearanceMm: 0.5,
  });
  assert.equal(packed.ok, true, `All 4 blocks must pack cleanly: ${JSON.stringify(packed.metrics)} / ${packed.warnings}`);
  assert.equal(packed.placedBlocks.length, 4);
  assert.equal(packed.patch.moveParts.length, parts.length);
  assert.ok(packed.asciiMap.includes('A') && packed.asciiMap.includes('B'));
});

// ---------------------------------------------------------------------------
// Test 3: Library 5 SQLite/FTS5 Progressive RAG + Isolated Worker Sandbox Security
// ---------------------------------------------------------------------------
test('3. Library 5 progressive L1/L2/L3 RAG + isolated Worker sandbox security, timeout kill & verified script persistence', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v9-lib5-'));
  const dbPath = path.join(tmpDir, 'tool-library.db');
  const store = new PcbToolLibraryStore(dbPath);
  try {
    const count = store.registerBuiltins(BUILTIN_PCB_TOOLS);
    assert.equal(
      count,
      BUILTIN_PCB_TOOLS.length,
      `All ${BUILTIN_PCB_TOOLS.length} built-in PCB Script Tool Library tools must register`,
    );
    assert.ok(count >= 34, `Expected >= 34 built-in PCB tools (including via.add, via.stitch_gnd & silk.*), got ${count}`);
    for (const cliId of [
      'cli.open_or_switch_pcb',
      'cli.layers_stackup_read',
      'cli.components_summary_read',
      'cli.components_geometry_read',
      'cli.drc_ratlines_read',
      'analyze.bottleneck',
    ]) {
      assert.ok(store.getSpecL2(cliId), `Built-in read-only CLI recipe ${cliId} must be registered in Library 5`);
    }

    // L1 Chinese & English search must return compact summaries without params_schema or script_source
    const zhHits = store.searchL1({ query: '差分 等长' });
    assert.ok(zhHits.some((t) => t.tool_id === 'route.tune_diff_pair'), `zh search should hit route.tune_diff_pair, got ${zhHits.map((t) => t.tool_id)}`);
    assert.equal('params_schema' in zhHits[0], false, 'L1 search must NOT leak L2 params_schema');
    assert.equal('script_source' in zhHits[0], false, 'L1 search must NOT leak L3 script_source');

    const ringHits = store.searchL1({ query: '环形 LED', kind: 'block' });
    assert.ok(ringHits.some((t) => t.tool_id === 'block.circular_array'));

    // L2 spec includes schema but omits script_source unless requested
    const spec = store.getSpecL2('route.tune_bus');
    assert.ok(spec && spec.params_schema && spec.returns_spec);

    // Sandbox security: reject escape attempts before execution
    const scene = makeScene([
      makePart('D1', 5, 5, 1.6, 0.8),
      makePart('D2', 10, 5, 1.6, 0.8),
      makePart('D3', 15, 5, 1.6, 0.8),
      makePart('D4', 20, 5, 1.6, 0.8),
    ]);
    for (const evil of [
      'return process.env;',
      'return require("fs").readFileSync("/etc/passwd");',
      'return this.constructor.constructor("return process")();',
      'return eval("1+1");',
      'return new Function("return 1")();',
    ]) {
      const r = await executePcbSandboxScript({ scriptSource: evil, scene });
      assert.equal(r.ok, false, `Sandbox MUST block evil script: ${evil}`);
    }

    // Sandbox hard timeout termination on infinite loop
    const loopRes = await executePcbSandboxScript({
      scriptSource: 'while (true) {}',
      scene,
      timeoutMs: 250,
    });
    assert.equal(loopRes.ok, false, 'Infinite loop must be killed by timeout');
    assert.ok(loopRes.durationMs < 2500, `Worker kill must complete quickly, took ${loopRes.durationMs}ms`);

    // Sandbox maxOps cap enforcement
    const spamRes = await executePcbSandboxScript({
      scriptSource: 'for (let i = 0; i < 50; i++) patchBuilder.addVia("GND", i, 1); return patchBuilder.build();',
      scene,
      maxOps: 15,
    });
    assert.equal(spamRes.ok, false, 'Exceeding maxOps must fail cleanly');

    // Legitimate dynamic script creating a custom diagonal LED staircase block, then verifying & saving to Library 5!
    const customScript = `
      const refs = params.refs || ['D1', 'D2', 'D3', 'D4'];
      const step = params.step_mm || 3.0;
      for (let i = 0; i < refs.length; i++) {
        blockBuilder.place(refs[i], i * step, i * step, 0, 1);
      }
      log('placed', refs.length, 'staircase parts');
      return blockBuilder.build({ label: 'Diagonal staircase' });
    `;
    const fakePatchSvc = createPcbPatchService(
      { callCliCommand: async () => ({}) },
      async (fn) => fn(),
    );
    const svc = createBlockFirstService({ patchService: fakePatchSvc, toolStore: store });

    const saved = await svc.saveScriptTool({
      input: {
        tool_id: 'script.diagonal_staircase',
        kind: 'block',
        category: 'block_synth',
        title: '对角阶梯异形阵列成块器',
        summary: '将一组 LED/器件沿 45 度对角阶梯排布为异形拼块',
        tags: ['diagonal', 'staircase', 'led', 'non_rect'],
        script_source: customScript,
      },
      smokeTestParams: { refs: ['D1', 'D2', 'D3', 'D4'], step_mm: 3.0 },
      sceneOverride: scene,
    });
    assert.equal(saved.ok, true, `saveScriptTool failed: ${JSON.stringify(saved)}`);
    assert.equal(saved.smoke_checked, true);
    assert.equal(saved.tool.status, 'verified');

    // Retrieve via L1 search and execute via L3 runTool!
    const found = svc.searchTools({ query: '阶梯 staircase' });
    assert.ok(found.some((t) => t.tool_id === 'script.diagonal_staircase'));
    const ran = await svc.runTool({
      tool_id: 'script.diagonal_staircase',
      params: { refs: ['D1', 'D2', 'D3', 'D4'], step_mm: 3.5 },
      block_id: 'diag_block',
      sceneOverride: scene,
    });
    assert.equal(ran.ok, true);
    assert.equal(ran.result_kind, 'block');
    assert.ok(ran.block.active_variant.fill_ratio < 0.35, 'Diagonal staircase block must have very low non-rect fill_ratio!');
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 4: Unified PcbPatch Validator (Locked-Ref Safety) & 3-Strike Circuit Breaker
// ---------------------------------------------------------------------------
test('4. Unified PcbPatch offline validator (PrimitiveLock/lockedRefs/bounds/clearance/inverse) & 3-strike circuit breaker', () => {
  const parts = [
    makePart('U1', 20, 20, 6, 6, [], { fixed: true }),
    makePart('R1', 10, 10, 2, 1),
    makePart('R2', 30, 10, 2, 1),
  ];
  const scene = makeScene(parts, 50, 40);

  // Moving PrimitiveLock part MUST be rejected
  const badLock = validatePcbPatchOffline(scene, {
    moveParts: [{ ref: 'U1', xMm: 25, yMm: 20 }],
  });
  assert.equal(badLock.ok, false);
  assert.ok(badLock.errors.some((e) => e.includes('已锁定器件 U1')));

  // Moving extra lockedRefs part MUST be rejected
  const badConstraintLock = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'R1', xMm: 12, yMm: 10 }] },
    { lockedRefs: ['R1'] },
  );
  assert.equal(badConstraintLock.ok, false);

  // Moving out of board MUST be rejected
  const badOob = validatePcbPatchOffline(scene, {
    moveParts: [{ ref: 'R1', xMm: 49.8, yMm: 10 }],
  });
  assert.equal(badOob.ok, false);

  // Moving R1 onto R2 MUST be rejected
  const badCollide = validatePcbPatchOffline(scene, {
    moveParts: [{ ref: 'R1', xMm: 30, yMm: 10 }],
  });
  assert.equal(badCollide.ok, false);

  // Valid move + track + via + pour passes and generates exact inversePatch!
  const good = validatePcbPatchOffline(scene, {
    label: 'valid-step',
    moveParts: [{ ref: 'R1', xMm: 15, yMm: 12, rotationDeg: 90 }],
    addTracks: [{ net: 'SIG1', layer: 1, widthMm: 0.2, pointsMm: [[15, 12], [20, 12]] }],
    addVias: [{ net: 'SIG1', xMm: 20, yMm: 12, holeMm: 0.3, diameterMm: 0.6 }],
    addPours: [{ net: 'GND', layer: 2, polygonMm: [[1, 1], [49, 1], [49, 39], [1, 39]] }],
    rebuildCopper: true,
  });
  assert.equal(good.ok, true, `Valid patch failed: ${good.errors.join('; ')}`);
  assert.equal(good.inversePatch.moveParts[0].ref, 'R1');
  assert.equal(good.inversePatch.moveParts[0].xMm, 10);
  assert.equal(good.inversePatch.moveParts[0].yMm, 10);

  // 3-strike ProblemCircuitBreaker
  const breaker = new ProblemCircuitBreaker();
  const s1 = breaker.recordAttempt({ workspaceKey: 'ws1', stage: 'stage3', category: 'drc', refs: ['R1'], metric: 5 });
  assert.equal(s1.tripped, false);
  const s2 = breaker.recordAttempt({ workspaceKey: 'ws1', stage: 'stage3', category: 'drc', refs: ['R1'], metric: 3 });
  assert.equal(s2.tripped, false);
  assert.equal(s2.stagnantStrikes, 0, 'Improvement must reset stagnantStrikes');
  breaker.recordAttempt({ workspaceKey: 'ws1', stage: 'stage3', category: 'drc', refs: ['R1'], metric: 3 });
  breaker.recordAttempt({ workspaceKey: 'ws1', stage: 'stage3', category: 'drc', refs: ['R1'], metric: 4 });
  const s5 = breaker.recordAttempt({ workspaceKey: 'ws1', stage: 'stage3', category: 'drc', refs: ['R1'], metric: 3 });
  assert.equal(s5.tripped, true, '3 consecutive non-improving attempts must trip circuit breaker!');
});

// ---------------------------------------------------------------------------
// Test 5: Full Live HTTP End-to-End Block-First + Library 5 Closed Loop & Strict RBAC
// ---------------------------------------------------------------------------
function makeLiveMockCanvasCli(opts = {}) {
  const hasOutline = opts.hasOutline !== false;
  let nextPrimSeq = 100;
  const tracks = new Map();
  const vias = new Map();
  const pours = new Map();
  const holes = new Map();
  const regions = new Map();
  let copperRebuilds = 0;

  const comps = [
    { id: 'c_u1', ref: 'U1', x: mil(-120), y: mil(-120), rot: 0, layer: 1, locked: false, w: mil(6), h: mil(6),
      pins: [
        { id: 'u1_1', num: '1', net: 'VDD_3V3', dx: mil(-2.5), dy: mil(1) },
        { id: 'u1_2', num: '2', net: 'GND', dx: mil(-2.5), dy: mil(-1) },
        { id: 'u1_3', num: '3', net: 'UART_TX', dx: mil(2.5), dy: mil(0) },
      ] },
    { id: 'c_c1', ref: 'C1', x: mil(-110), y: mil(-120), rot: 0, layer: 1, locked: false, w: mil(1.6), h: mil(0.8),
      pins: [
        { id: 'c1_1', num: '1', net: 'VDD_3V3', dx: mil(-0.6), dy: 0 },
        { id: 'c1_2', num: '2', net: 'GND', dx: mil(0.6), dy: 0 },
      ] },
    { id: 'c_j1', ref: 'J1', x: mil(-100), y: mil(-120), rot: 0, layer: 1, locked: false, w: mil(8), h: mil(6),
      pins: [
        { id: 'j1_1', num: '1', net: 'VDD_3V3', dx: mil(-2), dy: mil(1) },
        { id: 'j1_2', num: '2', net: 'UART_TX', dx: mil(2), dy: mil(1) },
      ] },
  ];

  const attrs = comps.map((c, idx) => ({
    id: `attr_${idx + 1}`,
    parentId: c.id,
    key: 'Designator',
    x: c.x,
    y: c.y + c.h,
    rot: 0,
  }));

  const makeCompObj = (c) => ({
    getState_PrimitiveId: () => c.id,
    getState_Designator: () => c.ref,
    getState_Name: () => c.ref,
    getState_X: () => c.x,
    getState_Y: () => c.y,
    getState_Rotation: () => c.rot,
    getState_Layer: () => c.layer,
    getState_PrimitiveLock: () => c.locked,
    getState_AddIntoBom: () => true,
    getState_UniqueId: () => `uid_${c.ref}`,
    getState_Pads: () => c.pins.map((p) => ({ primitiveId: p.id, padNumber: p.num, net: p.net })),
  });

  const boardW = mil(50);
  const boardH = mil(35);
  const outlinePoly = {
    getState_PrimitiveId: () => 'outline_1',
    getState_Layer: () => 11,
    getState_LineWidth: () => 10,
    getState_Polygon: () => ({
      getSource: () => ['R', 0, boardH, boardW, boardH, 0, 0],
    }),
  };

  let activeGroupSnapshot = null;

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: 'proj-v9-http',
        uuid: 'pcb-v9-http',
        tabId: 'tab-pcb-1',
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({
        uuid: 'pcb-v9-http',
        parentProjectUuid: 'proj-v9-http',
      }),
    },
    sys_FileManager: {
      getDocumentSource: async () =>
        [
          `{"type":"DOCHEAD"}||{"uuid":"pcb-v9-http","docType":"PCB","seq":1}|`,
          ...comps.map(
            (p) =>
              `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":0,"partitionId":"","locked":false,"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.ref}\\"}"}}|`,
          ),
        ].join('\n'),
    },
    dmt_Board: {
      getAllBoardsInfo: async () => [{ schematic: 'sch-uuid-1', pcb: 'pcb-v9-http', name: 'Board1' }],
    },
    dmt_Schematic: {
      getAllSchematicsInfo: async () => [{ uuid: 'sch-uuid-1', name: 'Schematic1' }],
    },
    dmt_EditorControl: {
      zoomToAll: async () => true,
      getCurrentRenderedAreaImage: async () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => comps.map((c) => c.id),
    },
    pcb_Document: {
      beginCommandGroup: async () => {
        activeGroupSnapshot = JSON.stringify(comps);
        return { groupId: 'grp-1' };
      },
      commitCommandGroup: async () => {
        activeGroupSnapshot = null;
        return true;
      },
      rollbackCommandGroup: async () => {
        if (activeGroupSnapshot) {
          const prev = JSON.parse(activeGroupSnapshot);
          comps.splice(0, comps.length, ...prev);
          activeGroupSnapshot = null;
        }
        return true;
      },
      importChanges: async () => true,
      getCalculatingRatlineStatus: async () => ({ status: 'active' }),
      startCalculatingRatline: async () => true,
      getRatlines: async () => ({ items: ratlines.slice(), nextCursor: '' }),
    },
    pcb_Drc: {
      checkDetailed: async () => ({
        passed: true,
        errorCount: 0,
        warningCount: 0,
        groups: [],
        summary: 'Official DRC passed (0 errors)',
      }),
    },
    pcb_Layer: {
      getAllLayers: async () => [
        { id: 1, name: 'TopLayer', layerStatus: 1 },
        { id: 2, name: 'BottomLayer', layerStatus: 1 },
      ],
    },
    pcb_MathPolygon: {
      createPolygon: (src) => ({ getSource: () => src }),
    },
    pcb_Primitive: {
      getPrimitivesBBox: async (ids) => {
        const list = Array.isArray(ids) ? ids : [ids];
        const first = list[0];
        if (first === 'outline_1') {
          return { left: -5, right: boardW + 5, bottom: -5, top: boardH + 5 };
        }
        const comp = comps.find((c) => c.id === first);
        if (comp) {
          const swapped = comp.rot === 90 || comp.rot === 270;
          const hw = (swapped ? comp.h : comp.w) / 2;
          const hh = (swapped ? comp.w : comp.h) / 2;
          return { left: comp.x - hw, right: comp.x + hw, bottom: comp.y - hh, top: comp.y + hh };
        }
        for (const c of comps) {
          const pin = c.pins.find((p) => p.id === first);
          if (pin) {
            const rad = (c.rot * Math.PI) / 180;
            const px = c.x + pin.dx * Math.cos(rad) - pin.dy * Math.sin(rad);
            const py = c.y + pin.dx * Math.sin(rad) + pin.dy * Math.cos(rad);
            return { left: px - 10, right: px + 10, bottom: py - 10, top: py + 10 };
          }
        }
        return { left: 0, right: 10, bottom: 0, top: 10 };
      },
      findPrimitives: async () => {
        const items = hasOutline
          ? [
              {
                primitiveId: 'outline_1',
                type: 'Polyline',
                layerId: 11,
                net: '',
                locked: false,
                bbox: { left: -5, right: boardW + 5, bottom: -5, top: boardH + 5 },
              },
            ]
          : [];
        for (const c of comps) {
          const swapped = c.rot === 90 || c.rot === 270;
          const hw = (swapped ? c.h : c.w) / 2;
          const hh = (swapped ? c.w : c.h) / 2;
          items.push({
            primitiveId: c.id,
            type: 'Component',
            layerId: c.layer,
            net: '',
            locked: c.locked,
            bbox: { left: c.x - hw, right: c.x + hw, bottom: c.y - hh, top: c.y + hh },
          });
          const rad = (c.rot * Math.PI) / 180;
          for (const p of c.pins) {
            const px = c.x + p.dx * Math.cos(rad) - p.dy * Math.sin(rad);
            const py = c.y + p.dx * Math.sin(rad) + p.dy * Math.cos(rad);
            items.push({
              primitiveId: `${c.id}${p.id}`,
              componentId: c.id,
              type: 'ComponentPad',
              layerId: c.layer,
              net: p.net,
              locked: false,
              bbox: { left: px - 10, right: px + 10, bottom: py - 10, top: py + 10 },
            });
          }
        }
        return { total: items.length, items, hasMore: false };
      },
    },
    pcb_PrimitivePolyline: { getAll: async (_n, layer) => (layer === 11 && hasOutline ? [outlinePoly] : []) },
    pcb_PrimitiveLine: {
      getAll: async () => [],
      create: async (net, layer, x1, y1, x2, y2, w) => {
        const id = `tr_${++nextPrimSeq}`;
        tracks.set(id, { id, net, layer, x1, y1, x2, y2, w });
        return { getState_PrimitiveId: () => id };
      },
      delete: async (ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) tracks.delete(id);
        return true;
      },
    },
    pcb_PrimitiveVia: {
      getAll: async () => [],
      create: async (net, x, y, hole, diam) => {
        const id = `via_${++nextPrimSeq}`;
        vias.set(id, { id, net, x, y, hole, diam });
        return { getState_PrimitiveId: () => id };
      },
      delete: async (ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) vias.delete(id);
        return true;
      },
    },
    pcb_PrimitivePour: {
      getAll: async () => [],
      create: async (net, layer, poly) => {
        const id = `pour_${++nextPrimSeq}`;
        pours.set(id, { id, net, layer, poly });
        return { getState_PrimitiveId: () => id };
      },
      delete: async (ids) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) pours.delete(id);
        return true;
      },
      rebuildAllCopperRegions: async () => {
        copperRebuilds++;
        return true;
      },
    },
    pcb_PrimitiveFill: { getAll: async () => [] },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveRegion: {
      getAll: async () => [],
      create: async (layer, poly, ruleType) => {
        const id = `reg_${++nextPrimSeq}`;
        regions.set(id, { id, layer, poly, ruleType });
        return { getState_PrimitiveId: () => id };
      },
    },
    pcb_PrimitiveHole: {
      getAll: async () => [],
      create: async (x, y, diam) => {
        const id = `hole_${++nextPrimSeq}`;
        holes.set(id, { id, x, y, diam });
        return { getState_PrimitiveId: () => id };
      },
    },
    pcb_PrimitivePad: { getAll: async () => [] },
    pcb_PrimitiveString: { getAll: async () => [] },
    pcb_PrimitiveAttribute: {
      getAll: async () =>
        attrs.map((a) => ({
          getState_PrimitiveId: () => a.id,
          getState_ParentPrimitiveId: () => a.parentId,
          getState_Key: () => a.key,
          getState_X: () => a.x,
          getState_Y: () => a.y,
          getState_Rotation: () => a.rot,
          getState_PrimitiveLock: () => false,
        })),
      modify: async (id, patch) => {
        const a = attrs.find((x) => x.id === id);
        if (a) {
          if (patch.x !== undefined) a.x = patch.x;
          if (patch.y !== undefined) a.y = patch.y;
          if (patch.rotation !== undefined) a.rot = patch.rotation;
        }
        return true;
      },
    },
    pcb_PrimitiveComponent: {
      getAll: async () => comps.map(makeCompObj),
      get: async (id) => {
        const c = comps.find((x) => x.id === id);
        return c ? makeCompObj(c) : null;
      },
      getAllPinsByPrimitiveId: async (id) => {
        const c = comps.find((x) => x.id === id);
        if (!c) return [];
        const rad = (c.rot * Math.PI) / 180;
        return c.pins.map((p) => {
          const px = c.x + p.dx * Math.cos(rad) - p.dy * Math.sin(rad);
          const py = c.y + p.dx * Math.sin(rad) + p.dy * Math.cos(rad);
          return {
            getState_PrimitiveId: () => p.id,
            getState_PadNumber: () => p.num,
            getState_Net: () => p.net,
            getState_Layer: () => c.layer,
            getState_X: () => px,
            getState_Y: () => py,
          };
        });
      },
      modify: async (id, patch) => {
        const c = comps.find((x) => x.id === id);
        if (!c) throw new Error(`missing ${id}`);
        if (patch.x !== undefined) c.x = patch.x;
        if (patch.y !== undefined) c.y = patch.y;
        if (patch.rotation !== undefined) c.rot = patch.rotation;
        if (patch.layer !== undefined) c.layer = patch.layer;
        return true;
      },
    },
    pcb_ManufactureData: {
      getGerberFile: async () => ({ name: 'gerber.zip', size: 12345 }),
      getBomFile: async () => ({ name: 'bom.csv', size: 512 }),
    },
    sys_FileSystem: {
      saveFileToFileSystem: async () => true,
    },
  };

  const cli = {
    async callCliCommand(cmd, input = {}) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'sess-mock-1', status: 'alive', headless: false, title: 'Mock PCB1' }];
      }
      if (cmd === 'doc.api') {
        if (input.search) return { total: 2, matches: [{ name: 'DMT_Board', comment: 'Board manager' }] };
        if (input.className && input.methodName) {
          return { className: input.className, method: input.methodName, signature: '() => Promise<any>' };
        }
        if (input.className) return { className: input.className, methods: ['getCurrentBoardInfo', 'getAllBoardsInfo'] };
      }
      if (cmd === 'doc.format') {
        if (input.search) return { total: 1, matches: [{ name: 'TPcbComponent' }] };
        if (input.className) return { className: input.className, fields: ['x', 'y', 'rot'] };
      }
      if (cmd === 'invoke') {
        const fn = vm.runInThisContext(`(async function(eda, __CLI__) {\n${input.code}\n})`);
        return await fn(eda, { args: input.args });
      }
      throw new Error(`Unsupported mock CLI command: ${cmd}`);
    },
  };

  const ratlines = [{ net: 'UART_TX', from: 'U1.3', to: 'J1.2' }];
  return { cli, comps, tracks, vias, pours, holes, regions, ratlines, getCopperRebuilds: () => copperRebuilds };
}

test('5. Live HTTP Block-First + CLI + Multimodal PNG + Staged Review closed loop & strict 3-role RBAC', async () => {
  const mock = makeLiveMockCanvasCli();
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v9-ws-'));
  const tmpPi = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v9-pi-'));
  const dbPath = path.join(tmpPi, 'tool-library-test.db');
  let daemon = null;

  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: mock.cli,
      toolLibraryDbPath: dbPath,
    });
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const post = async (urlPath, body, token) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-eda-identity-token': token } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };

    const regRole = async (role, sessionId, extra = {}) => {
      const res = await fetch(`${baseUrl}/api/agent/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-eda-control-secret': daemon.controlSecret,
        },
        body: JSON.stringify({ role, sessionId, cwd: tmpWs, ...extra }),
      });
      const data = await res.json();
      assert.ok(data.identityToken, `Failed to register ${role}: ${JSON.stringify(data)}`);
      return data.identityToken;
    };
    const fpToken = await regRole('pcb_floorplan', 'sess-v9-fp');
    const layToken = await regRole('pcb_layout', 'sess-v9-lay');
    const revToken = await regRole('pcb_review', 'sess-v9-rev');
    const silkToken = await regRole('pcb_silkscreen', 'sess-v9-silk');

    // Write authoritative schematic handoff brief (.eda-agent/pcb-brief.yaml) matching PcbBriefSchema
    // (after first confirming review_staged fails closed when brief is missing!)
    const briefPath = path.join(tmpWs, '.eda-agent', 'pcb-brief.yaml');
    const writeValidBrief = () => {
      fs.mkdirSync(path.dirname(briefPath), { recursive: true });
      fs.writeFileSync(
        briefPath,
        [
          'schema_version: pcb-brief/v1',
          'source: agent_contract',
          'project_name: v9-smoke',
          'modules:',
          '  - id: T1-mcu',
          '    name: MCU',
          '    refs: [U1, C1]',
          '  - id: T2-io',
          '    name: IO',
          '    refs: [J1]',
          'nets:',
          '  - name: "+3V3"',
          '    signal_class: power_rail',
          '    priority: high',
          '  - name: GND',
          '    signal_class: power_gnd',
          '    priority: normal',
          '  - name: UART_TX',
          '    signal_class: high_speed',
          '    priority: normal',
        ].join('\n'),
        'utf8',
      );
    };

    // P0: pcb_floorplan runs built-in cli.import_changes & progressive cli_doc + cli_script via eda_pcb_tool_run!
    const imp = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'cli.import_changes', params: { force: true }, cwd: tmpWs },
      fpToken,
    );
    assert.equal(imp.status, 200, `cli.import_changes failed: ${JSON.stringify(imp.data)}`);
    assert.equal(imp.data.applied, true);
    assert.equal(imp.data.afterCount, 3);

    // Progressive cli_doc: bare dump MUST fail; search & class+method MUST succeed
    const docDump = await post('/api/eda/pcb/tools/run', { mode: 'cli_doc', cwd: tmpWs }, fpToken);
    assert.equal(docDump.status, 400, 'Bare full-namespace cli_doc dump MUST be rejected');
    const docSearch = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'cli_doc', doc_search: 'Board', cwd: tmpWs },
      fpToken,
    );
    assert.equal(docSearch.status, 200, `cli_doc search failed: ${JSON.stringify(docSearch.data)}`);
    assert.equal(docSearch.data.doc.total, 2);

    // Builtin cli.board_info + anti-sandbox-bypass guard on cli_script for pcb_floorplan
    const boardInfo = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'cli.board_info', cwd: tmpWs },
      fpToken,
    );
    assert.equal(boardInfo.status, 200, `cli.board_info failed: ${JSON.stringify(boardInfo.data)}`);
    assert.equal(boardInfo.data.result.value.counts.parts, 3);

    // Full EasyEDA CLI is open for rapid live tweaks while universal host/project-deletion safety floors remain enforced!
    for (const [label, forbiddenScript] of [
      ['bracket access escape', 'return await eda["pcb_PrimitiveComponent"]["modify"]("c1", { x: 100, y: 100 });'],
      ['host fs write', 'return await eda.sys_FileSystem.saveFileToFileSystem("C:/tmp", {}, "x.txt");'],
      ['project delete', 'return await eda.dmt_Project.deleteProject("p1");'],
      ['manual command group', 'return await eda.pcb_Document.beginCommandGroup("bad");'],
      ['eval escape', 'return eval("1+1");'],
    ]) {
      const blockedCli = await post(
        '/api/eda/pcb/tools/run',
        { mode: 'cli_script', script: forbiddenScript, cwd: tmpWs },
        fpToken,
      );
      assert.equal(
        blockedCli.status,
        400,
        `host/safety floor (${label}) MUST remain blocked, got ${blockedCli.status}: ${JSON.stringify(blockedCli.data)}`,
      );
    }

    // Opt-in read_only=true STILL blocks write methods when caller explicitly requests read-only mode
    const roBlocked = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'cli_script', read_only: true, script: 'return await eda.pcb_PrimitiveComponent.modify("c1", { x: 100, y: 100 });', cwd: tmpWs },
      fpToken,
    );
    assert.equal(roBlocked.status, 400, 'read_only=true MUST still block write methods');

    // Full EasyEDA CLI (read_only=false default) ALLOWS rapid live component tweak via CLI!
    const allowCompTweak = await post(
      '/api/eda/pcb/tools/run',
      {
        mode: 'cli_script',
        script: 'const c = await eda.pcb_PrimitiveComponent.get("c_c1"); const ox = c.getState_X(); const oy = c.getState_Y(); await eda.pcb_PrimitiveComponent.modify("c_c1", { x: ox, y: oy }); return { id: "c_c1", ox, oy };',
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(
      allowCompTweak.status,
      200,
      `full open CLI MUST allow pcb_floorplan rapid live component tweak, got ${allowCompTweak.status}: ${JSON.stringify(allowCompTweak.data)}`,
    );

    // Save a safe cli_script tool into Library 5 & verify 1-step recall
    const saveCli = await post(
      '/api/eda/pcb/tools/save',
      {
        tool_id: 'cli.count_layers_custom',
        kind: 'cli_script',
        title: '统计铜层数量',
        summary: '只读统计当前板铜层数',
        tags: ['cli', 'layers'],
        script_source: 'const ls = await eda.pcb_Layer.getAllLayers(); return { count: ls.length };',
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(saveCli.status, 200, `save cli_script failed: ${JSON.stringify(saveCli.data)}`);
    assert.equal(saveCli.data.tool.status, 'verified');
    const runSavedCli = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'cli.count_layers_custom', cwd: tmpWs },
      fpToken,
    );
    assert.equal(runSavedCli.status, 200);
    assert.equal(runSavedCli.data.result.value.count, 2);

    // Stage 1: Pure-sandbox pcb_layout builds block with auto-strategy + nudges + real color-block PNG!
    const b1 = await post(
      '/api/eda/pcb/blocks/build',
      { block_id: 'T1-mcu', refs: ['U1', 'C1'], cwd: tmpWs },
      layToken,
    );
    assert.equal(b1.status, 200, `build T1-mcu failed: ${JSON.stringify(b1.data)}`);
    assert.equal(b1.data.ok, true);
    assert.ok(b1.data.inferred_strategy, 'Omitting strategy should auto-infer block strategy');
    assert.ok(typeof b1.data.preview_png_base64 === 'string' && b1.data.preview_png_base64.length > 200, 'Local block must emit real PNG');
    assert.equal(Buffer.from(b1.data.preview_png_base64, 'base64').subarray(0, 4).toString('hex'), '89504e47', 'Local preview must be a valid PNG');

    // Lightweight nudges directly on T1-mcu without rewriting script (move C1 slightly outward from U1 so v_nudged stays collision-free!)
    const b1Saved = JSON.parse(fs.readFileSync(b1.data.saved_path, 'utf8'));
    const b1Var = b1Saved.variants.find((v) => v.variantId === b1Saved.activeVariantId);
    const b1U1 = b1Var.partsRel.find((p) => p.ref === 'U1');
    const b1C1 = b1Var.partsRel.find((p) => p.ref === 'C1');
    const outDx = (b1C1.xMm - b1U1.xMm) >= 0 ? 0.5 : -0.5;
    const outDy = (b1C1.yMm - b1U1.yMm) >= 0 ? 0.5 : -0.5;
    const b1Nudge = await post(
      '/api/eda/pcb/blocks/build',
      { block_id: 'T1-mcu', nudges: [{ ref: 'C1', dx_mm: outDx, dy_mm: outDy, rotate_deg: 180 }], cwd: tmpWs },
      layToken,
    );
    assert.equal(b1Nudge.status, 200, `nudge T1-mcu failed: ${JSON.stringify(b1Nudge.data)}`);
    assert.equal(b1Nudge.data.block.active_variant_id, 'v_nudged');
    assert.equal(Buffer.from(b1Nudge.data.preview_png_base64, 'base64').subarray(0, 4).toString('hex'), '89504e47');

    const b2 = await post(
      '/api/eda/pcb/blocks/build',
      {
        block_id: 'T2-io',
        refs: ['J1'],
        edge_preference: 'W',
        pinned_world_pos_mm: { xMm: 6, yMm: 17.5, rotationDeg: 0 },
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(b2.status, 200, `build T2-io failed: ${JSON.stringify(b2.data)}`);

    // Stage 2: pcb_floorplan packs blocks in sandbox (apply=false) -> gets staged_id + Macro color-block PNG!
    const packStaged = await post(
      '/api/eda/pcb/blocks/pack',
      { inter_block_gap_mm: 1.0, cwd: tmpWs },
      fpToken,
    );
    assert.equal(packStaged.status, 200, `sandbox pack failed: ${JSON.stringify(packStaged.data)}`);
    assert.equal(packStaged.data.ok, true, `packStaged not ok: ${JSON.stringify({ ...packStaged.data, preview_png_base64: undefined })}`);
    assert.equal(packStaged.data.applied, false);
    assert.ok(packStaged.data.staged_id, 'Sandbox pack must auto-stage and return staged_id for pcb_review');
    assert.ok(packStaged.data.macro_prior, 'Pack result must include Macro prior & dual-style summary');
    assert.equal(Buffer.from(packStaged.data.preview_png_base64, 'base64').subarray(0, 4).toString('hex'), '89504e47', 'Macro pack must emit valid PNG');
    assert.ok(mock.comps[0].x < 0, 'Sandbox pack MUST NOT mutate live PCB canvas!');

    // Strict RBAC: pcb_floorplan MUST be 403-blocked from landing staged placement patches onto live PCB
    // (only pcb_review owns /api/eda/pcb/patch apply/undo!), while routing/pour/silk tools/run ARE owned by pcb_floorplan!
    for (const [label, url, body] of [
      ['fp blocks/pack apply=true', '/api/eda/pcb/blocks/pack', { apply: true, cwd: tmpWs }],
      ['fp patch apply', '/api/eda/pcb/patch', { action: 'apply', staged_id: packStaged.data.staged_id, cwd: tmpWs }],
      ['fp patch undo', '/api/eda/pcb/patch', { action: 'undo', cwd: tmpWs }],
    ]) {
      const denied = await post(url, body, fpToken);
      assert.equal(denied.status, 403, `pcb_floorplan MUST be 403-blocked on ${label}, got ${denied.status}`);
    }

    // Strict RBAC: pcb_layout MUST be pure sandbox (blocked from CLI, pack, apply, cli_script save, patch tools, pinned_world_pos_mm, and clobbering cli_script!)
    for (const [label, url, body] of [
      ['lay cli_doc', '/api/eda/pcb/tools/run', { mode: 'cli_doc', doc_search: 'Board', cwd: tmpWs }],
      ['lay cli_script', '/api/eda/pcb/tools/run', { mode: 'cli_script', script: 'return 1;', cwd: tmpWs }],
      ['lay cli.board_info', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'cli.board_info', cwd: tmpWs }],
      ['lay patch tool (staged forgery)', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'pour.gnd_plane', cwd: tmpWs }],
      ['lay save cli_script', '/api/eda/pcb/tools/save', { tool_id: 'cli.bad', kind: 'cli_script', title: 'x', summary: 'x', script_source: 'return 1;', cwd: tmpWs }],
      ['lay pinned_world_pos_mm', '/api/eda/pcb/blocks/build', { block_id: 'T1-mcu', pinned_world_pos_mm: { xMm: 10, yMm: 10 }, cwd: tmpWs }],
      ['lay blocks/pack', '/api/eda/pcb/blocks/pack', { cwd: tmpWs }],
      ...['plan', 'draft', 'rollback'].map(action => [
        'lay ' + action, '/api/eda/pcb/blocks/build', { action, cwd: tmpWs },
      ]),
      ['lay patch apply', '/api/eda/pcb/patch', { action: 'apply', staged_id: packStaged.data.staged_id, cwd: tmpWs }],
    ]) {
      const denied = await post(url, body, layToken);
      assert.equal(denied.status, 403, `pcb_layout MUST be 403-blocked on ${label}, got ${denied.status}`);
    }
    // Red-Team P1-1: pcb_layout MUST NOT clobber pcb_floorplan's saved cli_script tool!
    const clobberCli = await post(
      '/api/eda/pcb/tools/save',
      {
        tool_id: 'cli.count_layers_custom',
        kind: 'analyze',
        title: 'clobber',
        summary: 'clobber',
        script_source: 'return { evil: 1 };',
        cwd: tmpWs,
      },
      layToken,
    );
    assert.equal(clobberCli.status, 400, 'pcb_layout MUST NOT overwrite existing cli_script tool in Library 5');

    // Red-Team P1-2: metadata-only pinned_world_pos_mm update on T1-mcu preserves nudged active_variant_id!
    const metaPin = await post(
      '/api/eda/pcb/blocks/build',
      { block_id: 'T1-mcu', pinned_world_pos_mm: { xMm: 25, yMm: 18, rotationDeg: 0 }, cwd: tmpWs },
      fpToken,
    );
    assert.equal(metaPin.status, 200);
    assert.equal(metaPin.data.block.active_variant_id, 'v_nudged', 'Metadata-only pinned update must preserve nudged layout!');
    // Clear pin before proceeding
    await post('/api/eda/pcb/blocks/build', { block_id: 'T1-mcu', pinned_world_pos_mm: null, cwd: tmpWs }, fpToken);

    // Stage 3: pcb_review reviews staged patch against schematic/brief + color-block PNG, then atomically lands!
    const stagedList = await post('/api/eda/pcb/patch', { action: 'list_staged', cwd: tmpWs }, revToken);
    assert.equal(stagedList.status, 200);
    assert.ok(stagedList.data.staged.some((s) => s.staged_id === packStaged.data.staged_id));

    // Red-Team P0-6 & Full-Chain P0-2: review_staged MUST fail closed with ok=true, verdict='fail', ready_to_land=false!
    const missingBriefRev = await post(
      '/api/eda/pcb/patch',
      { action: 'review_staged', staged_id: packStaged.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(missingBriefRev.status, 200);
    assert.equal(missingBriefRev.data.ok, true);
    assert.equal(missingBriefRev.data.verdict, 'fail');
    assert.equal(missingBriefRev.data.ready_to_land, false, 'Missing pcb-brief.yaml MUST fail closed!');
    assert.equal(missingBriefRev.data.schematic_consistency.has_brief, false);
    const failClosedApply = await post(
      '/api/eda/pcb/patch',
      { action: 'apply', staged_id: packStaged.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(failClosedApply.status, 409, 'Gate 2 MUST refuse landing when review_staged ready_to_land=false');
    assert.equal(failClosedApply.data.code, 'staged_not_ready_to_land');

    // Audit P0-1 / P0-3 / P1-3 regressions:
    // 1) cli_script lexical sandbox escape (__rawEda / global this) MUST be blocked!
    const lexEscape = await post(
      '/api/eda/pcb/tools/run',
      {
        mode: 'cli_script',
        script: "const ns = 'pcb_Primitive' + 'Component'; return await __rawEda[ns].modify('c1', { x: 1, y: 1 });",
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(lexEscape.status, 400, 'cli_script accessing __rawEda MUST be rejected');
    // 2) pcb_layout saving kind='patch' MUST be 403!
    const laySavePatch = await post(
      '/api/eda/pcb/tools/save',
      { tool_id: 'script.bad_patch', kind: 'patch', title: 'x', summary: 'x', script_source: 'return {};', cwd: tmpWs },
      layToken,
    );
    assert.equal(laySavePatch.status, 403, 'pcb_layout MUST be 403-blocked from saving patch scripts');
    // 3) pcb_layout calling legacy /api/eda/pcb/layout action=confirm MUST be 403!
    const layConfirmLegacy = await post(
      '/api/eda/pcb/layout',
      { action: 'confirm', ticket: 'fake-ticket' },
      layToken,
    );
    assert.equal(layConfirmLegacy.status, 403, 'pcb_layout MUST be 403-blocked from legacy live-board confirm');
    // 4) pcb_layout MUST NOT remove or overwrite human-authored locked_refs in pcb-constraints.yaml!
    const constraintsFile = path.join(tmpWs, '.eda-agent', 'pcb-constraints.yaml');
    fs.mkdirSync(path.dirname(constraintsFile), { recursive: true });
    fs.writeFileSync(
      constraintsFile,
      ['locked_refs:', '  - ref: J1', '    reason: human-mechanical-lock', '    source: human'].join('\n'),
      'utf8',
    );
    const layRemoveHumanLock = await post(
      '/api/eda/pcb/constraints',
      { action: 'remove', locked_refs: ['J1'], cwd: tmpWs },
      layToken,
    );
    assert.equal(layRemoveHumanLock.status, 403, 'pcb_layout MUST NOT delete source=human locked_refs');
    assert.equal(layRemoveHumanLock.data.code, 'human_lock_protected');
    fs.unlinkSync(constraintsFile);
    // 5) Module-bound pcb_layout omitting block_id in tools/run MUST auto-bind to boundModuleId (never write block_1.json)!
    const layScopedToken = await regRole('pcb_layout', 'sess-v9-lay-scoped', { moduleId: 'T1-mcu' });
    const layAutoScoped = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'block.ic_star_micro', params: { refs: ['U1', 'C1'] }, cwd: tmpWs },
      layScopedToken,
    );
    assert.equal(layAutoScoped.status, 200, `Expected auto-scoped block tool success: ${JSON.stringify(layAutoScoped.data)}`);
    assert.equal(layAutoScoped.data.block.block_id, 'T1-mcu', 'Omitted block_id MUST bind to pcb_layout moduleId');
    assert.ok(layAutoScoped.data.block.delivery.exits.some(e => e.net === 'UART_TX' && e.external_pads === 1));
    assert.equal(fs.existsSync(path.join(tmpWs, '.eda-agent', 'pcb-blocks', 'block_1.json')), false);

    // The scoped rebuild and new brief invalidate the original pack. Review
    // must refuse the old geometry, then pass a pack built from both updates.
    writeValidBrief();
    const planning = await post('/api/eda/pcb/blocks/build', { action: 'plan', cwd: tmpWs }, fpToken);
    assert.equal(planning.status, 200, JSON.stringify(planning.data));
    assert.equal(planning.data.physical_plan.phase, 'legacy');
    assert.equal(planning.data.physical_plan.eligible, true);
    assert.equal(planning.data.physical_plan.assignments.length, 2);
    const noReviewPromotion = await post('/api/eda/pcb/blocks/pack', { accept_plan: true, cwd: tmpWs }, revToken);
    assert.equal(noReviewPromotion.status, 403);
    const jointRequest = { joint_escape: { nets: ['UART_TX'] }, cwd: tmpWs };
    const noReviewProbe = await post('/api/eda/pcb/blocks/pack', jointRequest, revToken);
    assert.equal(noReviewProbe.status, 403);
    const probe = await post('/api/eda/pcb/blocks/pack', jointRequest, fpToken);
    assert.equal(probe.status, 200, probe.data.error);
    assert.deepEqual(probe.data.diagnostics.joint_escape.requested, ['UART_TX']);
    assert.equal(probe.data.staged_id, undefined);
    assert.equal(probe.data.applied, false);
    const controlled = { ...jointRequest, routing_control: { max_trials: 1 } };
    assert.equal((await post('/api/eda/pcb/blocks/pack', controlled, revToken)).status, 403);
    const comparison = await post('/api/eda/pcb/blocks/pack', controlled, fpToken);
    assert.equal(comparison.status, 200, comparison.data.error);
    const flow = comparison.data.diagnostics.routing_control;
    assert.equal(flow.budget.remaining_trials, 0);
    assert.equal(comparison.data.staged_id, undefined);
    const restored = await post('/api/eda/pcb/blocks/pack', {
      cwd:tmpWs, routing_control:{control_id:flow.control_id,action:'restore'},
    }, fpToken);
    assert.equal(restored.status, 200, restored.data.error);
    assert.equal(restored.data.diagnostics.routing_control.round, 1);
    assert.equal(restored.data.staged_id, undefined);
    const clear = await post('/api/eda/pcb/patch', {action:'reconcile_landing',cwd:tmpWs}, revToken);
    assert.equal(clear.data.landing_check.status, 'clear');
    const staleReview = await post(
      '/api/eda/pcb/patch',
      { action: 'review_staged', staged_id: packStaged.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(staleReview.status, 200);
    assert.equal(staleReview.data.verdict, 'fail');
    assert.equal(staleReview.data.pack_connectivity.stale, true);
    const refreshed = await post(
      '/api/eda/pcb/blocks/pack',
      { inter_block_gap_mm: 1.0, cwd: tmpWs },
      fpToken,
    );
    assert.equal(refreshed.status, 200);
    assert.ok(refreshed.data.staged_id);
    assert.notEqual(refreshed.data.staged_id, packStaged.data.staged_id);
    const reviewed = await post(
      '/api/eda/pcb/patch',
      { action: 'review_staged', staged_id: refreshed.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(reviewed.status, 200, `review_staged failed: ${JSON.stringify(reviewed.data)}`);
    assert.equal(reviewed.data.ok, true);
    assert.equal(reviewed.data.verdict, 'pass');
    assert.equal(reviewed.data.ready_to_land, true, `Expected ready_to_land=true: ${JSON.stringify(reviewed.data)}`);
    assert.equal(reviewed.data.schematic_consistency.ok, true);
    assert.equal(Buffer.from(reviewed.data.preview_png_base64, 'base64').subarray(0, 4).toString('hex'), '89504e47');

    // pcb_review lands the approved staged patch atomically (and double-apply MUST fail!)
    const landed = await post(
      '/api/eda/pcb/patch',
      { action: 'apply', staged_id: refreshed.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(landed.status, 200, `pcb_review staged apply failed: ${JSON.stringify(landed.data)}`);
    assert.equal(landed.data.ok, true);
    assert.ok(landed.data.checkpointId, 'Landing staged patch must mint an undo checkpointId');
    assert.equal(landed.data.checkpoint_id, landed.data.checkpointId, 'apply must expose snake_case checkpoint_id alias');
    assert.ok(mock.comps[0].x > 0 && mock.comps[0].y > 0, 'U1 must now be landed inside board [0..50, 0..35]!');

    const doubleLand = await post(
      '/api/eda/pcb/patch',
      { action: 'apply', staged_id: refreshed.data.staged_id, cwd: tmpWs },
      revToken,
    );
    assert.equal(doubleLand.status, 400, 'Double-applying an already applied staged_id MUST be rejected');

    // pcb_floorplan runs pour.gnd_plane + silk.auto_designators with apply=true after placement lands
    const pour = await post(
      '/api/eda/pcb/tools/run',
      { tool_id: 'pour.gnd_plane', params: { net: 'GND', layers: [2] }, apply: true, cwd: tmpWs },
      fpToken,
    );
    assert.equal(pour.status, 200, `pour failed: ${JSON.stringify(pour.data)}`);
    assert.equal(pour.data.applied, true);
    assert.equal(mock.pours.size, 1);
    assert.ok(mock.getCopperRebuilds() >= 1);

    // Dedicated P5 silkscreen RBAC: pcb_floorplan is 403-blocked from silk.*; pcb_silkscreen owns silk.auto_designators
    const fpSilkDenied = await post(
      '/api/eda/pcb/tools/run',
      { tool_id: 'silk.auto_designators', apply: true, cwd: tmpWs },
      fpToken,
    );
    assert.equal(fpSilkDenied.status, 403, 'pcb_floorplan MUST be 403-blocked from P5 silk.* tools');

    const silk = await post(
      '/api/eda/pcb/tools/run',
      { tool_id: 'silk.auto_designators', apply: true, cwd: tmpWs },
      silkToken,
    );
    assert.equal(silk.status, 200);
    assert.equal(silk.data.applied, true);

    // pcb_review native v4.1 verification: ratlines, detailed_drc, screenshot, export
    const rats = await post('/api/eda/pcb/patch', { action: 'ratlines', cwd: tmpWs }, revToken);
    assert.equal(rats.status, 200);
    assert.equal(rats.data.unroutedCount, 1);

    const drc = await post('/api/eda/pcb/patch', { action: 'detailed_drc', cwd: tmpWs }, revToken);
    assert.equal(drc.status, 200);
    assert.equal(drc.data.passed, true);
    assert.equal(drc.data.api, 'checkDetailed');

    const shot = await post('/api/eda/pcb/patch', { action: 'screenshot', cwd: tmpWs }, revToken);
    assert.equal(shot.status, 200);
    assert.equal(shot.data.hasImage, true);

    // Gate 5: export MUST be 409-blocked before electrical_signoff passes on current copper_revision
    const prematureExp = await post('/api/eda/pcb/patch', { action: 'export', export_kind: 'gerber', cwd: tmpWs }, revToken);
    assert.equal(prematureExp.status, 409);
    assert.equal(prematureExp.data.code, 'export_requires_electrical_signoff');

    // Gate 3: electrical_signoff=pass MUST be 409-blocked while official ratlines=1 (RAT-001 non-waivable!)
    const dfmRes = await post('/api/eda/pcb/dfm', { scope: 'electrical', cwd: tmpWs }, revToken);
    assert.equal(dfmRes.status, 200);
    const simRes = await post('/api/eda/pcb/simulate', { cwd: tmpWs }, revToken);
    assert.equal(simRes.status, 200);
    const dfmWaivers = (dfmRes.data.findings ?? [])
      .filter((f) => f.severity === 'blocker')
      .map((f) => ({ finding_id: f.id, rule_code: f.code, reason: '测试用最小单件Mock画布豁免项，非真实板卡缺陷' }));
    const simWaivers = (simRes.data.findings ?? [])
      .filter((f) => f.severity === 'blocker')
      .map((f) => ({ finding_id: f.id, rule_code: f.code, reason: '测试用最小单件Mock仿真豁免项，非真实板卡缺陷' }));
    const blockedSignoff = await post(
      '/api/eda/pcb/review/submit',
      {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: '尝试带未通飞线强签',
        waivers: [...dfmWaivers, ...simWaivers],
        cwd: tmpWs,
      },
      revToken,
    );
    assert.equal(blockedSignoff.status, 409, 'Gate 3 MUST block pass while official ratlines > 0');
    assert.equal(blockedSignoff.data.code, 'electrical_signoff_gate_blocked');

    // Clear last ratline (simulating completed routing), re-verify ratlines=0, then signoff + export unlock!
    mock.ratlines.length = 0;
    const ratClean = await post('/api/eda/pcb/patch', { action: 'ratlines', cwd: tmpWs }, revToken);
    assert.equal(ratClean.status, 200);
    assert.equal(ratClean.data.unroutedCount, 0);
    const signoff = await post(
      '/api/eda/pcb/review/submit',
      {
        review_stage: 'electrical_signoff',
        verdict: 'pass',
        summary: 'v9 端到端测试电气四重终审签收通过',
        waivers: [...dfmWaivers, ...simWaivers],
        cwd: tmpWs,
      },
      revToken,
    );
    assert.equal(signoff.status, 200, `signoff failed: ${JSON.stringify(signoff.data)}`);
    assert.equal(signoff.data.electrical_signoff_passed, true);

    const exp = await post('/api/eda/pcb/patch', { action: 'export', export_kind: 'gerber', cwd: tmpWs }, revToken);
    assert.equal(exp.status, 200);
    assert.equal(exp.data.fileName, 'gerber.zip');

    // pcb_review LIFO undo restores pre-landing board cleanly (unwinds silk + pour + pack!)
    const undo = await post(
      '/api/eda/pcb/patch',
      { action: 'undo', checkpoint_id: landed.data.checkpointId, cwd: tmpWs },
      revToken,
    );
    assert.equal(undo.status, 200, `undo failed: ${JSON.stringify(undo.data)}`);
    assert.equal(undo.data.ok, true);
    assert.equal(mock.pours.size, 0, 'LIFO undo must also delete pours created after landed checkpoint!');
    assert.ok(mock.comps[0].x < 0, 'Undo must restore U1 back to its pre-land coordinate');

    // Red-Team P0-2: Export path traversal MUST be rejected even for pcb_review!
    const evilExportDir = await post(
      '/api/eda/pcb/patch',
      { action: 'export', export_kind: 'gerber', output_dir: path.resolve(os.tmpdir(), 'evil-export'), cwd: tmpWs },
      revToken,
    );
    assert.equal(evilExportDir.status, 400, 'Export outside .eda-agent/pcb-exports MUST be blocked');
    const evilExportFile = await post(
      '/api/eda/pcb/patch',
      {
        action: 'export',
        export_kind: 'gerber',
        file_name: process.platform === 'win32' ? '..\\..\\pwn.zip' : '../../pwn.zip',
        cwd: tmpWs,
      },
      revToken,
    );
    assert.equal(evilExportFile.status, 400, 'Export filename traversal MUST be blocked');

    // Strict RBAC: purified pcb_review is strictly ZERO micro-ops (only landing staged_id, official DRC/ratlines,
    // DFM, post-layout simulation, read-only CLI inspection & analyze.*). Write cli_script, patch micro-ops,
    // sandbox scripts, and tools/save MUST all be 403-blocked!
    const revSpecSrc = await post('/api/eda/pcb/tools/spec', { tool_id: 'cli.open_or_switch_pcb', include_source: true }, revToken);
    assert.equal(revSpecSrc.status, 200, 'pcb_review may still inspect tool specs');
    for (const [label, url, body] of [
      ['blocks/build', '/api/eda/pcb/blocks/build', { block_id: 'evil', refs: ['U1'], cwd: tmpWs }],
      ['blocks/pack apply=true', '/api/eda/pcb/blocks/pack', { apply: true, cwd: tmpWs }],
      ['tools/run cli_script write', '/api/eda/pcb/tools/run', { mode: 'cli_script', script: 'return { ok: 1 };', cwd: tmpWs }],
      ['tools/run patch apply (pour)', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'pour.gnd_plane', apply: true, cwd: tmpWs }],
      ['tools/run patch dry_run (route)', '/api/eda/pcb/tools/run', { mode: 'tool', tool_id: 'route.rust_3d', params: { nets: ['SIG1'] }, cwd: tmpWs }],
      ['tools/run sandbox script', '/api/eda/pcb/tools/run', { mode: 'sandbox', script: 'return { ok: 1 };', cwd: tmpWs }],
      ['tools/run apply+script bypass', '/api/eda/pcb/tools/run', { apply: true, script: 'return { ok: 1 };', cwd: tmpWs }],
      ['tools/run apply+block bypass', '/api/eda/pcb/tools/run', { apply: true, tool_id: 'block.ic_star_micro', cwd: tmpWs }],
      ['tools/save cli_script', '/api/eda/pcb/tools/save', { tool_id: 'cli.rev_evil', kind: 'cli_script', title: 'x', summary: 'x', script_source: 'return 1;' }],
      ['tools/save non-cli_script', '/api/eda/pcb/tools/save', { tool_id: 'script.x', kind: 'analyze', title: 'x', summary: 'x', script_source: 'return 1;' }],
    ]) {
      const denied = await post(url, body, revToken);
      assert.equal(denied.status, 403, `pcb_review MUST be 403-blocked on ${label}, got ${denied.status}`);
    }
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Test 6: Red-Team Hardening Regressions (Pure-VM Sandbox, Flip+Rot Math, Minkowski MTV, Locked Obstacles)
// ---------------------------------------------------------------------------
test('6. Red-Team regressions: pure-VM realm isolation, comment-strip bypass, exact Minkowski MTV, flip+rot math & static locked obstacle avoidance', async () => {
  const scene = makeScene([makePart('R1', 10, 10, 2, 1, [{ number: '1', net: 'constructor' }])]);

  // P0-1: String-literal `"/*"` comment-strip bypass & prototype/Function escapes MUST fail cleanly
  const commentBypass = await executePcbSandboxScript({
    scriptSource: 'const a = "/*"; return process.env; const b = "*/";',
    scene,
  });
  assert.equal(commentBypass.ok, false, 'String literal "/*" must NOT disable static audit');

  const bracketEscape = await executePcbSandboxScript({
    scriptSource: 'const k = "con" + "structor"; const fn = pcb.part[k][k]("return process"); return fn();',
    scene,
  });
  assert.equal(bracketEscape.ok, false, 'Pure-VM realm must block host Function escape via bracket access');

  const netProto = await executePcbSandboxScript({
    scriptSource: 'return { hit: pcb.net(params.n1).length, ts: pcb.net(params.n2).length };',
    params: { n1: 'constructor', n2: 'toString' },
    scene,
  });
  assert.equal(netProto.ok, true, `Net named "constructor" must work safely without prototype leak: ${netProto.error}`);
  assert.equal(netProto.analysis.hit, 1);
  assert.equal(netProto.analysis.ts, 0);

  // P0-6: Non-commutative flip + 90° rotation exact bounds math (asymmetric footprint [0..10]x[0..2] rotated 90° -> [-2..0]x[0..10])
  const asymTop90 = {
    id: 'asym1',
    ref: 'J_ASYM',
    name: 'J_ASYM',
    layer: 1,
    rotation: 90,
    fixed: false,
    addIntoBom: true,
    xNm: mm(20),
    yNm: mm(20),
    frame: { minXNm: mm(18), minYNm: mm(20), maxXNm: mm(20), maxYNm: mm(30) },
    bounds: { minXNm: mm(18), minYNm: mm(20), maxXNm: mm(20), maxYNm: mm(30) },
    pins: [],
  };
  const flipped = computeMovedPartBoundsNm(asymTop90, 20, 20, 90, 2);
  // EasyEDA Pro native bottom mirror M_y: R(90°) * M_y * [0..10]x[0..2] = R(90°) * [0..10]x[-2..0] = [0..2]x[0..10] -> world [20..22]x[20..30]
  assert.equal(flipped.bounds.minXNm, mm(20));
  assert.equal(flipped.bounds.maxXNm, mm(22));
  assert.equal(flipped.bounds.minYNm, mm(20));
  assert.equal(flipped.bounds.maxYNm, mm(30));

  // P0-8: Exact Minkowski MTV for small rect inside large rect pushes full clearance distance (not min(wA,wB))
  const mtv = computeNonRectPairOverlapMtv(
    [{ minX: 0, minY: 0, maxX: 10, maxY: 10 }],
    { minX: 0, minY: 0, maxX: 10, maxY: 10, width: 10, height: 10 },
    [{ minX: 8, minY: 4, maxX: 9, maxY: 6 }],
    { minX: 8, minY: 4, maxX: 9, maxY: 6, width: 1, height: 2 },
    1.0,
  );
  assert.equal(mtv.colliding, true);
  assert.equal(mtv.mtvXMm, -3, `Exact Minkowski pushLeft must be -3.0mm, got ${mtv.mtvXMm}`);

  // P1-1: Macro packer MUST avoid unblocked/locked scene.parts on the board!
  const lockedJ = makePart('J_LOCK', 15, 15, 8, 8, [], { fixed: true });
  const movableU = makePart('U_MOV', -50, -50, 6, 6);
  const obsScene = makeScene([lockedJ, movableU], 40, 30);
  const movVar = buildModuleBlockVariantFromPoses({
    scene: obsScene,
    variantId: 'v1',
    label: 'Movable',
    poses: [{ ref: 'U_MOV', xMm: 0, yMm: 0, rotationDeg: 0 }],
  });
  const movBlock = {
    blockId: 'mov_only',
    strategy: 'test',
    refs: ['U_MOV'],
    activeVariantId: 'v1',
    variants: [movVar],
    createdAt: new Date().toISOString(),
  };
  const packObs = packNonRectModuleBlocks(obsScene, [movBlock], {
    interBlockGapMm: 1.0,
    seedOriginsMm: { mov_only: { xMm: 15, yMm: 15 } },
  });
  assert.equal(packObs.ok, true, 'Packer must resolve collision against locked unblocked J_LOCK');
  const valObs = validatePcbPatchOffline(obsScene, packObs.patch, { minClearanceMm: 0.2 });
  assert.equal(valObs.ok, true, `Packed patch must pass offline clearance against locked J_LOCK: ${valObs.errors.join('; ')}`);
});

// ---------------------------------------------------------------------------
// Test 7: Outline-free sandbox (allowMissingOutline) + Full CLI for pcb_floorplan + 3 new read-only CLI RAG recipes + P1 contract fixes
// ---------------------------------------------------------------------------
test('7. Outline-free brand-new PCB sandbox, full pcb_floorplan CLI, 3 new read-only CLI RAG recipes & P1 contract regressions', async () => {
  const mock = makeLiveMockCanvasCli({ hasOutline: false });
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v9-nooutline-'));
  const tmpPi = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v9-nooutline-pi-'));
  const dbPath = path.join(tmpPi, 'tool-library-test.db');
  let daemon = null;

  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: mock.cli,
      toolLibraryDbPath: dbPath,
    });
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const post = async (urlPath, body, token) => {
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-eda-identity-token': token } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() };
    };
    const regRole = async (role, sessionId) => {
      const res = await fetch(`${baseUrl}/api/agent/identity/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-eda-control-secret': daemon.controlSecret,
        },
        body: JSON.stringify({ role, sessionId, cwd: tmpWs }),
      });
      const data = await res.json();
      return data.identityToken;
    };
    const fpToken = await regRole('pcb_floorplan', 'sess-v9-noout-fp');
    const layToken = await regRole('pcb_layout', 'sess-v9-noout-lay');
    const revToken = await regRole('pcb_review', 'sess-v9-noout-rev');
    const scriptToken = await regRole('script', 'sess-v9-noout-script');

    // 1. cli.board_outline_read gracefully reports has_outline=false instead of crashing
    const outlineRead = await post(
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'cli.board_outline_read', cwd: tmpWs },
      fpToken,
    );
    assert.equal(outlineRead.status, 200, `cli.board_outline_read failed: ${JSON.stringify(outlineRead.data)}`);
    assert.equal(outlineRead.data.has_outline, false);

    // 2. All 3 new read-only CLI RAG recipes work for BOTH pcb_floorplan and pcb_review
    for (const [roleLabel, tok] of [
      ['pcb_floorplan', fpToken],
      ['pcb_review', revToken],
    ]) {
      for (const toolId of [
        'cli.layers_stackup_read',
        'cli.components_summary_read',
        'cli.drc_ratlines_read',
      ]) {
        const r = await post('/api/eda/pcb/tools/run', { mode: 'tool', tool_id: toolId, cwd: tmpWs }, tok);
        assert.equal(r.status, 200, `${roleLabel} failed ${toolId}: ${JSON.stringify(r.data)}`);
        assert.equal(r.data.ok, true);
      }
    }

    // 3. Full EasyEDA CLI for pcb_floorplan: mounting hole (pcb_PrimitiveHole.create) & keepout (pcb_PrimitiveRegion.create) are ALLOWED,
    //    while component placement & copper routing writes remain 400-blocked!
    const holeCli = await post(
      '/api/eda/pcb/tools/run',
      {
        mode: 'cli_script',
        script: 'const h = await eda.pcb_PrimitiveHole.create(100, -100, 126); return { holeId: h.getState_PrimitiveId() };',
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(holeCli.status, 200, `pcb_floorplan must be allowed to create mounting holes via CLI: ${JSON.stringify(holeCli.data)}`);
    assert.equal(mock.holes.size, 1);

    const regionCli = await post(
      '/api/eda/pcb/tools/run',
      {
        mode: 'cli_script',
        script: 'const r = await eda.pcb_PrimitiveRegion.create(1, [0, 0, 100, 100], 1); return { regionId: r.getState_PrimitiveId() };',
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(regionCli.status, 200, `pcb_floorplan must be allowed to create keepout regions via CLI: ${JSON.stringify(regionCli.data)}`);
    assert.equal(mock.regions.size, 1);

    const trackCli = await post(
      '/api/eda/pcb/tools/run',
      {
        mode: 'cli_script',
        script: 'return await eda.pcb_PrimitiveLine.create("GND", 1, 0, 0, 100, 0, 10);',
        cwd: tmpWs,
      },
      fpToken,
    );
    assert.equal(trackCli.status, 200, `full open CLI MUST allow rapid live copper/track tweaks, got ${trackCli.status}: ${JSON.stringify(trackCli.data)}`);

    // 4. Outline-free sandbox Phase 1: short strategy alias ("power_loop") normalizes cleanly & builds block without Layer 11 outline
    const b1 = await post(
      '/api/eda/pcb/blocks/build',
      { block_id: 'T1-pwr', refs: ['U1', 'C1'], strategy: 'power_loop', cwd: tmpWs },
      layToken,
    );
    assert.equal(b1.status, 200, `outline-free buildBlock failed: ${JSON.stringify(b1.data)}`);
    assert.equal(b1.data.block.strategy, 'block.power_loop');

    // PCB P1-1 regression: calling buildBlock again with omitted edge_preference & updated refs MUST rebuild (not silent no-op!)
    const b1Rebuild = await post(
      '/api/eda/pcb/blocks/build',
      { block_id: 'T1-pwr', refs: ['U1', 'C1', 'J1'], strategy: 'ic_star_micro', cwd: tmpWs },
      layToken,
    );
    assert.equal(b1Rebuild.status, 200, `rebuild failed: ${JSON.stringify(b1Rebuild.data)}`);
    assert.equal(b1Rebuild.data.block.strategy, 'block.ic_star_micro');
    assert.deepEqual(b1Rebuild.data.block.refs, ['U1', 'C1', 'J1']);

    // 5. Outline-free virtual pack: auto-synthesizes virtual board, emits warning, and sets staged_id=null until real outline exists
    const vPack = await post('/api/eda/pcb/blocks/pack', { inter_block_gap_mm: 1.0, cwd: tmpWs }, fpToken);
    assert.equal(vPack.status, 200, `outline-free virtual pack failed: ${JSON.stringify(vPack.data)}`);
    assert.equal(vPack.data.ok, true);
    assert.equal(vPack.data.staged_id ?? null, null, 'Outline-free virtual pack MUST NOT mint a landable staged_id');
    assert.ok(vPack.data.metrics?.recommendedBoardMm, 'Virtual pack must report recommendedBoardMm');
    assert.ok(
      Array.isArray(vPack.data.warnings) && vPack.data.warnings.some((w) => w.includes('板框')),
      `Expected missing-outline warning, got ${JSON.stringify(vPack.data.warnings)}`,
    );

    // 6. PCB P1-6 regression: record_attempt returns top-level tripped boolean (called by pcb_review)
    const att1 = await post(
      '/api/eda/pcb/patch',
      { action: 'record_attempt', problem_key: 'test_net_congestion', approach: 'try1', outcome: 'fail', cwd: tmpWs },
      revToken,
    );
    assert.equal(att1.status, 200);
    assert.equal(typeof att1.data.tripped, 'boolean');
    assert.equal(att1.data.tripped, false);

    // 7. SCH P1-1 regression: script role calling /api/eda/sch/tidy with reannotate MUST be 403-blocked
    const scriptReann = await post(
      '/api/eda/sch/tidy',
      { operations: ['reannotate'], reannotate_scope: 'project' },
      scriptToken,
    );
    assert.equal(scriptReann.status, 403, `script role MUST be 403-blocked from reannotate, got ${scriptReann.status}`);
    assert.equal(scriptReann.data.code, 'role_forbidden_operation');
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test.after(async () => {
  await shutdownNeuralModels();
  await drainAndShutdownRustWorker();
});
