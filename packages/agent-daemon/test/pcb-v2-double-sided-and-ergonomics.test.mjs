import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { executePcbSandboxScript } from '../dist/pcb/pcbToolSandbox.js';
import { buildModuleBlockVariantFromPoses, buildPartCollisionRectsMm } from '../dist/pcb/moduleBlock.js';
import { packNonRectModuleBlocks } from '../dist/pcb/blockMacroPacker.js';
import { analyzeNetBottleneck } from '../dist/pcb/bottleneckAnalyzer.js';
import { renderLocalBlockColorPng, renderMacroPackColorPng } from '../dist/pcb/blockVisualRenderer.js';
import { auditCliScriptSource, createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { applyNativeOps } from '../dist/pcb/pcbApplyNativeOps.js';
import { applyOutline } from '../dist/pcb/pcbApplyOutline.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { createBlockFirstService } from '../dist/pcb/blockFirstService.js';
import { removePcbConstraints, resolveNetRoutingRule, upsertPcbConstraints } from '../dist/pcb/localStageService.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { CanvasLockBusyError, createCanvasMutex } from '../dist/tools/edaInspectService.js';

const NM = 1_000_000;
const boxNm = (x, y, w, h) => ({
  minXNm: Math.round((x - w / 2) * NM),
  minYNm: Math.round((y - h / 2) * NM),
  maxXNm: Math.round((x + w / 2) * NM),
  maxYNm: Math.round((y + h / 2) * NM),
});

function makePart(ref, xMm, yMm, wMm, hMm, layer, rot, pins, extra = {}) {
  const b = boxNm(xMm, yMm, wMm, hMm);
  return {
    id: `id_${ref}`,
    ref,
    name: extra.name ?? '0805',
    xNm: Math.round(xMm * NM),
    yNm: Math.round(yMm * NM),
    rotation: rot,
    layer,
    fixed: false,
    addIntoBom: true,
    bounds: b,
    frame: b,
    pins: pins.map((p, idx) => ({
      id: `${ref}_p${idx + 1}`,
      number: String(p.number),
      net: p.net ?? '',
      layer: p.layer ?? layer,
      xNm: Math.round((xMm + p.dx) * NM),
      yNm: Math.round((yMm + p.dy) * NM),
      bounds: boxNm(xMm + p.dx, yMm + p.dy, p.w ?? 0.8, p.h ?? 0.8),
    })),
    ...(extra.holes ? { holes: extra.holes } : {}),
  };
}

function makeScene(parts, boardW = 95, boardH = 95, extra = {}) {
  return {
    target: { project: 'proj1', pcb: 'pcb1' },
    board: { minXNm: 0, minYNm: -boardH * NM, maxXNm: boardW * NM, maxYNm: 0 },
    boardOutlineKind: extra.boardPolygon ? 'polygon' : 'rect',
    ...(extra.boardPolygon ? { boardPolygon: extra.boardPolygon } : {}),
    boardHoles: extra.boardHoles ?? [],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    selected: [],
    parts,
    obstacles: extra.obstacles ?? [],
    tracks: extra.tracks ?? [],
    silk: [],
  };
}

// ---------------------------------------------------------------------------
// 1. Sandbox blockBuilder.placeByPin & getPinOffset (EasyEDA Pro native M_y)
// ---------------------------------------------------------------------------
test('F1: blockBuilder.placeByPin and getPinOffset follow EasyEDA native M_y on Top & Bottom', async () => {
  // Asymmetric 3-pin SOT-23 Q1 at (0,0) L1 rot=0: pin1=(-0.95,-1.1), pin2=(0.95,-1.1), pin3=(0,+1.1)
  const q1 = makePart('Q1', 0, 0, 3.0, 2.6, 1, 0, [
    { number: '1', net: 'BASE', dx: -0.95, dy: -1.1 },
    { number: '2', net: 'EMIT', dx: 0.95, dy: -1.1 },
    { number: '3', net: 'COLL', dx: 0, dy: 1.1 },
  ]);
  // 2-pin D1 at (0,0) L1 rot=0: pin1=(-1.2, 0), pin2=(+1.2, 0)
  const d1 = makePart('D1', 0, 0, 3.2, 1.6, 1, 0, [
    { number: '1', net: 'VBUS_5V', dx: -1.2, dy: 0 },
    { number: '2', net: 'GND', dx: 1.2, dy: 0 },
  ]);
  const scene = makeScene([q1, d1]);

  const sb = await executePcbSandboxScript({
    scene,
    scriptSource: `
      const offTop0 = blockBuilder.getPinOffset('Q1', '1', 0, 1);
      const offBot0 = blockBuilder.getPinOffset('Q1', '1', 0, 2);
      const offBot90 = blockBuilder.getPinOffset('Q1', '1', 90, 2);
      const placedD1 = blockBuilder.placeByPin('D1', '1', -1.28, -38.6, { facingDeg: 0, layer: 2 });
      const placedQ1 = blockBuilder.placeByPin('Q1', '1', 5.0, -10.0, { rotationDeg: 90, layer: 2 });
      const blk = blockBuilder.build({ title: 'pin-aware-test' });
      return { ...blk, meta: { offTop0, offBot0, offBot90, placedD1, placedQ1 } };
    `,
  });
  assert.equal(sb.ok, true, sb.error);
  const meta = sb.blockDraft.meta;
  // Top rot=0: (-0.95, -1.1)
  assert.ok(Math.abs(meta.offTop0.dxMm - -0.95) < 1e-3);
  assert.ok(Math.abs(meta.offTop0.dyMm - -1.1) < 1e-3);
  // Bottom M_y rot=0: (x, -y) = (-0.95, +1.1)
  assert.ok(Math.abs(meta.offBot0.dxMm - -0.95) < 1e-3);
  assert.ok(Math.abs(meta.offBot0.dyMm - 1.1) < 1e-3);
  // Bottom M_y rot=90: R(90)*(-0.95, +1.1) = (-1.1, -0.95)
  assert.ok(Math.abs(meta.offBot90.dxMm - -1.1) < 1e-3);
  assert.ok(Math.abs(meta.offBot90.dyMm - -0.95) < 1e-3);
  // D1 pin1 originally at (-1.2, 0). To face +X (0 deg) on Bottom (M_y keeps x=-1.2, y=0), needs rot=180 -> pin1 offset = (+1.2, 0)
  // So origin must be (-1.28 - 1.2, -38.6) = (-2.48, -38.6)
  assert.equal(meta.placedD1.rotationDeg, 180);
  assert.equal(meta.placedD1.layer, 2);
  assert.ok(Math.abs(meta.placedD1.xMm - -2.48) < 1e-3);
  assert.ok(Math.abs(meta.placedD1.yMm - -38.6) < 1e-3);
  // Q1 pin1 at rot=90 L2 has offset (-1.1, -0.95), so placing pin1 at (5, -10) puts origin at (6.1, -9.05)
  assert.ok(Math.abs(meta.placedQ1.xMm - 6.1) < 1e-3);
  assert.ok(Math.abs(meta.placedQ1.yMm - -9.05) < 1e-3);
});

// ---------------------------------------------------------------------------
// 2. Mixed SMD+THT Layered Collision Splitting (USB-C J1 + Bottom D1/C1)
// ---------------------------------------------------------------------------
test('F2: mixed SMD+THT USB-C allows Bottom protection under body while still guarding THT shell tabs', () => {
  // USB-C J1 on Top (8.94 x 7.35 mm): SMD pads at y=+2.5, 4 THT shell tabs at corners x=±4.3, y=±2.5
  const j1 = makePart(
    'J1',
    0,
    0,
    8.94,
    7.35,
    1,
    0,
    [
      { number: 'A9', net: 'VBUS_5V', layer: 1, dx: -1.5, dy: 2.8, w: 0.4, h: 1.0 },
      { number: 'B9', net: 'VBUS_5V', layer: 1, dx: 1.5, dy: 2.8, w: 0.4, h: 1.0 },
      { number: 'S1', net: 'GND', layer: 12, dx: -4.3, dy: 2.5, w: 0.9, h: 1.6 },
      { number: 'S2', net: 'GND', layer: 12, dx: 4.3, dy: 2.5, w: 0.9, h: 1.6 },
      { number: 'S3', net: 'GND', layer: 12, dx: -4.3, dy: -2.2, w: 0.9, h: 1.6 },
      { number: 'S4', net: 'GND', layer: 12, dx: 4.3, dy: -2.2, w: 0.9, h: 1.6 },
    ],
    { name: 'USB-C-16P' },
  );
  const d1 = makePart('D1', 0, 0, 2.0, 1.2, 2, 0, [
    { number: '1', net: 'VBUS_5V', layer: 2, dx: -0.8, dy: 0 },
    { number: '2', net: 'GND', layer: 2, dx: 0.8, dy: 0 },
  ]);
  const scene = makeScene([j1, d1]);

  // Verify split rects: 1 Top body + 4 L3 THT holes
  const j1Rects = buildPartCollisionRectsMm(j1, 0, 0, 0, 1);
  assert.equal(j1Rects.filter((r) => r.layer === 1).length, 1);
  assert.equal(j1Rects.filter((r) => r.layer === 3).length, 4);

  // D1 centered under J1 body (0, 0) on Bottom -> clears all 4 corner THT tabs -> 0 intra-block collisions!
  const vClear = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_clear',
    label: 'clear underside',
    poses: [
      { ref: 'J1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'D1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 2 },
    ],
  });
  assert.equal(vClear.intraBlockCollisions, 0);

  // D1 colliding with corner THT tab S1 (-4.3, 2.5) on Bottom -> MUST report collision!
  const vHitTab = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_hit_tab',
    label: 'hit tht tab',
    poses: [
      { ref: 'J1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'D1', xMm: -4.1, yMm: 2.5, rotationDeg: 0, layer: 2 },
    ],
  });
  assert.ok(vHitTab.intraBlockCollisions >= 1);
});

// ---------------------------------------------------------------------------
// 3. Packer pinnedBlockIds, displacements, sideUtilization, circular overhang
// ---------------------------------------------------------------------------
test('F3: blockMacroPacker honors pinnedBlockIds, reports displacements & sideUtilization', () => {
  const j1 = makePart('J1', 0, 0, 9.0, 7.0, 1, 0, [
    { number: '1', net: 'VBUS_5V', layer: 1, dx: 0, dy: 2.5 },
  ], { name: 'USB-C' });
  const r1 = makePart('R1', 0, 0, 3.0, 2.0, 2, 0, [
    { number: '1', net: 'VBUS_5V', layer: 2, dx: -1, dy: 0 },
  ]);
  const scene = makeScene([j1, r1], 80, 60);
  const v1 = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v1',
    label: 'j1',
    poses: [{ ref: 'J1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 }],
  });
  const v2 = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v2',
    label: 'r1',
    poses: [{ ref: 'R1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 2 }],
  });
  const blk1 = {
    blockId: 'M_USB',
    strategy: 'test',
    refs: ['J1'],
    activeVariantId: 'v1',
    variants: [v1],
    createdAt: new Date().toISOString(),
  };
  const blk2 = {
    blockId: 'M_BOT',
    strategy: 'test',
    refs: ['R1'],
    activeVariantId: 'v2',
    variants: [v2],
    createdAt: new Date().toISOString(),
  };

  const packed = packNonRectModuleBlocks(scene, [blk1, blk2], {
    pinnedBlockIds: ['M_USB'],
    seedOriginsMm: { M_USB: { xMm: 40, yMm: -57.0 }, M_BOT: { xMm: 40, yMm: -55.0 } },
    legalizeOnly: true,
  });
  assert.equal(packed.ok, true);
  const usbDisp = packed.displacements.find((d) => d.blockId === 'M_USB');
  assert.ok(usbDisp);
  assert.equal(usbDisp.pinned, true);
  assert.equal(usbDisp.distMm, 0);
  assert.equal(usbDisp.finalXMm, 40);
  assert.equal(usbDisp.finalYMm, -57);
  assert.ok(packed.sideUtilization.topBlocks.includes('M_USB'));
  assert.ok(packed.sideUtilization.bottomBlocks.includes('M_BOT'));
  assert.ok(packed.sideUtilization.topPct > 0 && packed.sideUtilization.bottomPct > 0);
});

// ---------------------------------------------------------------------------
// 4. Block cache delete (action="delete") + RBAC module scope
// ---------------------------------------------------------------------------
test('F4: blockFirstService.deleteBlocks removes stale cache files and respects pcb_layout scope', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-blocks-del-'));
  try {
    const dir = path.join(ws, '.eda-agent', 'pcb-blocks');
    fs.mkdirSync(dir, { recursive: true });
    const dummy = (id) => JSON.stringify({
      blockId: id,
      strategy: 'test',
      refs: ['R1'],
      activeVariantId: 'v1',
      variants: [{ variantId: 'v1', label: 'v1', collisionRects: [], aabb: { minX: 0, minY: 0, maxX: 1, maxY: 1, width: 1, height: 1 }, realAreaMm2: 1, fillRatio: 1, ports: [], partsRel: [], intraBlockCollisions: 0 }],
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(dir, 'OLD_1.json'), dummy('OLD_1'));
    fs.writeFileSync(path.join(dir, 'OLD_2.json'), dummy('OLD_2'));
    fs.writeFileSync(path.join(dir, 'KEEP_1.json'), dummy('KEEP_1'));

    const svc = createBlockFirstService({ patchService: createPcbPatchService(null, (fn) => fn()) });
    // pcb_layout cannot delete another module or clear_all
    assert.throws(
      () => svc.deleteBlocks({ workspaceDir: ws, block_id: 'OLD_1', allowedModuleId: 'KEEP_1' }),
      /权限拦截/,
    );
    assert.throws(
      () => svc.deleteBlocks({ workspaceDir: ws, clear_all: true, allowedModuleId: 'KEEP_1' }),
      /权限拦截/,
    );
    // Floorplan deletes OLD_1 & OLD_2
    const res = svc.deleteBlocks({ workspaceDir: ws, block_ids: ['OLD_1', 'OLD_2', 'MISSING'] });
    assert.deepEqual(res.deleted_block_ids, ['OLD_1', 'OLD_2']);
    assert.deepEqual(res.not_found_block_ids, ['MISSING']);
    assert.deepEqual(res.remaining_block_ids, ['KEEP_1']);
    assert.equal(fs.existsSync(path.join(dir, 'OLD_1.json')), false);
    assert.equal(fs.existsSync(path.join(dir, 'KEEP_1.json')), true);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Dual-panel Local & Macro Visual Renderer + Global Power Spiderweb Removal + Zoom
// ---------------------------------------------------------------------------
test('B: Local & Macro PNG renderers split Top/Bottom dual-panel, omit global power spiderweb, and support zoomRegionMm', async () => {
  const parts = [
    makePart('U1', 0, 0, 8, 8, 1, 0, [
      { number: '1', net: 'VCC_5V', layer: 1, dx: -3, dy: 0 },
      { number: '2', net: 'SIG_A', layer: 1, dx: 3, dy: 0 },
    ]),
    makePart('C1', 0, 0, 2, 1.2, 2, 0, [
      { number: '1', net: 'VCC_5V', layer: 2, dx: -0.7, dy: 0 },
      { number: '2', net: 'GND', layer: 2, dx: 0.7, dy: 0 },
    ]),
    makePart('R1', 20, 0, 2, 1.2, 1, 0, [
      { number: '1', net: 'VCC_5V', layer: 1, dx: -0.7, dy: 0 },
      { number: '2', net: 'SIG_A', layer: 1, dx: 0.7, dy: 0 },
    ]),
    makePart('R2', 40, 0, 2, 1.2, 1, 0, [
      { number: '1', net: 'VCC_5V', layer: 1, dx: -0.7, dy: 0 },
      { number: '2', net: 'SIG_B', layer: 1, dx: 0.7, dy: 0 },
    ]),
  ];
  const scene = makeScene(parts, 80, 60);

  // Local dual-sided block (U1 Top + C1 Bottom) -> 1440px side-by-side dual panel!
  const vDual = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_dual',
    label: 'dual',
    poses: [
      { ref: 'U1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'C1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 2 },
    ],
  });
  const localDual = await renderLocalBlockColorPng({
    block: { blockId: 'B_DUAL', strategy: 'test', refs: ['U1', 'C1'], anchorRef: 'U1', activeVariantId: 'v_dual', variants: [vDual], createdAt: '' },
    scene,
  });
  assert.ok(localDual);
  assert.equal(localDual.widthPx, 1440);

  // Local single-sided block -> 960px single panel!
  const vTop = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_top',
    label: 'top',
    poses: [{ ref: 'R1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 }],
  });
  const localSingle = await renderLocalBlockColorPng({
    block: { blockId: 'B_TOP', strategy: 'test', refs: ['R1'], activeVariantId: 'v_top', variants: [vTop], createdAt: '' },
    scene,
  });
  assert.ok(localSingle);
  assert.equal(localSingle.widthPx, 960);

  // Macro pack with 3 blocks all sharing VCC_5V -> VCC_5V omitted to powerRailsSummary, dual panel 1440px
  const mkPlaced = (id, x, y, layer, nets) => ({
    blockId: id,
    variantId: 'v1',
    strategy: 'test',
    originXMm: x,
    originYMm: y,
    rotationDeg: 0,
    pinned: false,
    edgePreference: null,
    collisionRects: [{ minX: x - 4, minY: y - 4, maxX: x + 4, maxY: y + 4, ref: id, layer, kind: 'part' }],
    aabb: { minX: x - 4, minY: y - 4, maxX: x + 4, maxY: y + 4, width: 8, height: 8 },
    realAreaMm2: 64,
    fillRatio: 1,
    ports: nets.map((net) => ({ net, side: 'E', localXMm: 4, localYMm: 0, worldXMm: x + 4, worldYMm: y })),
    partsWorld: [],
  });
  const macroDual = await renderMacroPackColorPng({
    boardBoundsNm: scene.board,
    placedBlocks: [
      mkPlaced('B1', 15, -20, 1, ['VCC_5V', 'SIG_A']),
      mkPlaced('B2', 40, -20, 1, ['VCC_5V', 'SIG_A']),
      mkPlaced('B3', 40, -20, 2, ['VCC_5V']),
    ],
  });
  assert.ok(macroDual);
  assert.equal(macroDual.widthPx, 1440);
  assert.match(String(macroDual.powerRailsSummary), /VCC_5V/);
  assert.ok(macroDual.netLegend.every((n) => !n.net.includes('VCC_5V')));

  // Macro zoomed viewport -> single-panel 1040px
  const macroZoom = await renderMacroPackColorPng({
    boardBoundsNm: scene.board,
    placedBlocks: [mkPlaced('B1', 15, -20, 1, ['SIG_A']), mkPlaced('B3', 15, -20, 2, [])],
    zoomRegionMm: { minXMm: 5, minYMm: -30, maxXMm: 25, maxYMm: -10 },
  });
  assert.ok(macroZoom);
  assert.equal(macroZoom.widthPx, 1040);
});

// ---------------------------------------------------------------------------
// 6. R1 read_only Map.set() / Set.add() + R7 analyzeNetBottleneck
// ---------------------------------------------------------------------------
test('R1: auditCliScriptSource read_only allows Map.set/Set.add while blocking eda.*.create with matched token', () => {
  const okReadOnly = auditCliScriptSource(
    `
    const m = new Map();
    const s = new Set();
    m.set('k', 1);
    s.add('x');
    m.delete('k');
    s.clear();
    const pads = await eda.pcb_PrimitivePad.getAll();
    return { n: pads.length };
    `,
    { readOnly: true },
  );
  assert.equal(okReadOnly.ok, true);

  const blocked = auditCliScriptSource(
    `await eda.pcb_PrimitiveLine.create('START_OUT', 1, 0, 0, 100, 100, 10, false);`,
    { readOnly: true },
  );
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /eda\.pcb_PrimitiveLine\.create/);
});

test('R7: analyzeNetBottleneck identifies tight neckdown clearance and exact blocking component', () => {
  const src = makePart('D4', 10, -20, 1.6, 1.0, 1, 0, [{ number: '1', net: 'START_OUT', layer: 1, dx: 0, dy: 0, w: 0.6, h: 0.6 }]);
  const dst = makePart('Q7', 22, -20, 1.6, 1.0, 1, 0, [{ number: '3', net: 'START_OUT', layer: 1, dx: 0, dy: 0, w: 0.6, h: 0.6 }]);
  // Two foreign pads forming a vertical fence at x=16 with a 0.50 mm gap between pad edges -> for 0.20 mm track, max clearance is 0.15 mm!
  const wallTop = makePart('R10', 16, -15, 2.0, 9.5, 1, 0, [{ number: '1', net: 'VCC_5V', layer: 1, dx: 0, dy: 0, w: 1.5, h: 9.5 }]);
  const wallBot = makePart('R11', 16, -25, 2.0, 9.5, 1, 0, [{ number: '1', net: 'VCC_5V', layer: 1, dx: 0, dy: 0, w: 1.5, h: 9.5 }]);
  // Block Bottom layer at x=16 too so via escape is blocked
  const botShield = makePart('C7', 16, -20, 4.0, 24.0, 2, 0, [{ number: '1', net: 'GND', layer: 2, dx: 0, dy: 0, w: 3.5, h: 24.0 }]);
  const scene = makeScene([src, dst, wallTop, wallBot, botShield], 40, 40);

  const diag = analyzeNetBottleneck(scene, {
    net: 'START_OUT',
    requiredClearanceMm: 0.25,
    minDrcClearanceMm: 0.12,
    trackWidthMm: 0.2,
    gridStepMm: 0.1,
  });
  assert.equal(diag.ok, false);
  assert.equal(diag.status, 'neckdown_possible');
  assert.ok(diag.widestClearanceMm >= 0.12 && diag.widestClearanceMm < 0.25);
  assert.ok(diag.blockers.some((b) => b.ref === 'R10' || b.ref === 'R11'));
});

// ---------------------------------------------------------------------------
// 7. R8 Export Unicode filename + host fallback write + F8 Outline idempotency + CANVAS_BUSY
// ---------------------------------------------------------------------------
test('R8: export supports Chinese filenames, deduplicates output_dir prefix, and writes via host fs fallback', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-export-test-'));
  try {
    const csvText = 'Designator,Value\nR1,10k\n';
    const eda = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p1', uuid: 'b1', tabId: 't1' }) },
      dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'b1', parentProjectUuid: 'p1' }) },
      pcb_ManufactureData: {
        getBomFile: async () => ({
          name: 'bom.csv',
          size: csvText.length,
          arrayBuffer: async () => new TextEncoder().encode(csvText).buffer,
        }),
      },
      sys_FileSystem: {
        saveFileToFileSystem: async () => false, // Simulate Windows LCEDA native save failure
      },
    };
    const nativeRes = await applyNativeOps(eda, {
      action: 'export',
      exportKind: 'bom',
      outputDir: path.join(ws, '.eda-agent', 'pcb-exports'),
      fileName: '流水灯_BOM.csv',
    });
    assert.equal(nativeRes.ok, true);
    assert.equal(nativeRes.needsHostSave, true);
    assert.equal(typeof nativeRes.fileBase64, 'string');

    // Now test full host-side write + prefix deduplication in pcbPatchService.runNativeOp
    const fakeCli = {
      callCliCommand: async (cmd, input) => {
        if (cmd === 'session.list' || cmd === 'sessions') {
          return [{ sessionId: 's1', status: 'alive', headless: false, title: 'PCB1' }];
        }
        if (cmd === 'invoke') return nativeRes;
        throw new Error(`unexpected ${cmd} ${JSON.stringify(input)}`);
      },
    };
    const svc = createPcbPatchService(fakeCli, (fn) => fn(), { defaultWorkspaceDir: ws });
    const hostRes = await svc.runNativeOp({
      op: {
        action: 'export',
        exportKind: 'bom',
        outputDir: '.eda-agent/pcb-exports/out',
        fileName: '流水灯_BOM.csv',
      },
      workspaceDir: ws,
    });
    assert.equal(hostRes.ok, true);
    assert.equal(hostRes.savedBy, 'host_fs');
    assert.equal(hostRes.fileBase64, undefined);
    const expectedPath = path.join(ws, '.eda-agent', 'pcb-exports', 'out', '流水灯_BOM.csv');
    assert.equal(fs.existsSync(expectedPath), true);
    assert.equal(fs.readFileSync(expectedPath, 'utf8'), csvText);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('F8: applyOutline geometric idempotency returns ok+COMMITTED instead of 409; createCanvasMutex throws CANVAS_BUSY', async () => {
  // 1. Canvas mutex CANVAS_BUSY distinction
  const mutex = createCanvasMutex();
  let releaseHolder;
  const holderDone = mutex(
    () => new Promise((resolve) => { releaseHolder = resolve; }),
    { operation: 'pcb_patch_apply' },
  );
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(mutex.getStatus().busy, true);
  assert.equal(mutex.getStatus().holderOperation, 'pcb_patch_apply');

  await assert.rejects(
    () => mutex(async () => 'never', { operation: 'cli_board_info', acquireTimeoutMs: 40 }),
    (err) => {
      assert.ok(err instanceof CanvasLockBusyError);
      assert.equal(err.code, 'CANVAS_BUSY');
      assert.equal(err.holderOperation, 'pcb_patch_apply');
      return true;
    },
  );
  releaseHolder('done');
  await holderDone;
  assert.equal(mutex.getStatus().busy, false);

  // 2. applyOutline geometric idempotency check
  const MIL = 1 / 0.0254;
  const existingPoly = {
    getState_PrimitiveId: () => 'poly1',
    getState_PrimitiveLock: () => false,
    getState_Layer: () => 11,
    getState_LineWidth: () => 0,
    getState_Polygon: () => ({
      getSource: () => ['R', 0, 0, 80 * MIL, 60 * MIL, 0, 0],
    }),
  };
  const mockEda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p1', uuid: 'b1', tabId: 't1' }) },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'b1', parentProjectUuid: 'p1' }) },
    sys_FileManager: { getDocumentSource: async () => '{"type":"DOCHEAD"}||{"uuid":"b1","docType":"PCB"}|\n' },
    pcb_MathPolygon: { createPolygon: (src) => ({ src }) },
    pcb_Primitive: {
      findPrimitives: async ({ layers } = {}) =>
        !layers || layers.includes(11)
          ? {
              total: 1,
              hasMore: false,
              items: [{ primitiveId: 'poly1', type: 'Polyline', layerId: 11, locked: false, bbox: { left: 0, right: 80 * MIL, top: 0, bottom: -60 * MIL } }],
            }
          : { total: 0, hasMore: false, items: [] },
    },
    pcb_PrimitivePolyline: { getAll: async () => [existingPoly] },
    pcb_PrimitiveLine: { getAll: async () => [] },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveComponent: { getAll: async () => [] },
    pcb_PrimitivePad: { getAll: async () => [] },
    pcb_PrimitiveVia: { getAll: async () => [] },
    pcb_PrimitivePour: { getAll: async () => [] },
    pcb_PrimitiveFill: { getAll: async () => [] },
    pcb_PrimitiveRegion: { getAll: async () => [] },
    pcb_PrimitiveString: { getAll: async () => [] },
    pcb_PrimitiveObject: { getAll: async () => [] },
    pcb_Layer: { getAllLayers: async () => [{ id: 1, name: 'TopLayer', type: 'SIGNAL', layerStatus: 1 }] },
    pcb_SelectControl: { getAllSelectedPrimitives: async () => [] },
  };
  const sameOutline = await applyOutline(mockEda, {
    shape: 'rect',
    widthMm: 80,
    heightMm: 60,
    originXMm: 0,
    originYMm: 0,
    replaceExisting: false,
  });
  assert.equal(sameOutline.ok, true);
  assert.equal(sameOutline.idempotent, true);
  assert.equal(sameOutline.commit_state, 'COMMITTED');

  const diffOutline = await applyOutline(mockEda, {
    shape: 'rect',
    widthMm: 100,
    heightMm: 60,
    originXMm: 0,
    originYMm: 0,
    replaceExisting: false,
  });
  assert.equal(diffOutline.ok, false);
  assert.equal(diffOutline.code, 'outline_already_exists');
  assert.ok(diffOutline.existing_board_mm);
});

test('Via-1: pcb-constraints default/per-net via sizing, annular-ring validation, and real Rust ROUTE3D mixed per-net vias', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-v2-via-rules-'));
  try {
    // 1. Annular ring floor (< 0.10 mm total) must be rejected by schema
    assert.throws(
      () => upsertPcbConstraints(ws, { default_via_hole_mm: 0.3, default_via_diameter_mm: 0.35 }),
      /单边焊环|default_via_diameter_mm/,
    );

    // 2. Persist JLC 4L compact board default (0.20/0.35 mm) + via-only per-net rule (VBUS* 0.40/0.80 mm)
    const saved = upsertPcbConstraints(ws, {
      default_via_hole_mm: 0.2,
      default_via_diameter_mm: 0.35,
      net_rules: [
        { net: 'VBUS*', via_hole_mm: 0.4, via_diameter_mm: 0.8, source: 'agent', reason: '2A power via' },
      ],
    });
    assert.equal(saved.constraints.default_via_hole_mm, 0.2);
    assert.equal(saved.constraints.default_via_diameter_mm, 0.35);

    const sigRule = resolveNetRoutingRule('SPI_CLK', { constraints: saved.constraints });
    assert.equal(sigRule.viaHoleMm, 0.2);
    assert.equal(sigRule.viaDiameterMm, 0.35);
    assert.equal(sigRule.viaSource, 'board_default');

    const pwrRule = resolveNetRoutingRule('VBUS_5V', { constraints: saved.constraints });
    assert.equal(pwrRule.viaHoleMm, 0.4);
    assert.equal(pwrRule.viaDiameterMm, 0.8);
    assert.equal(pwrRule.viaSource, 'net_rule');
    // Via-only rule must preserve smart power default trace width (0.30 mm)
    assert.equal(pwrRule.widthMm, 0.3);

    // Per-call override beats net_rules
    const ovRule = resolveNetRoutingRule('VBUS_5V', {
      constraints: saved.constraints,
      overrideViaHolesMm: { 'VBUS*': 0.3 },
      overrideViaDiametersMm: { 'VBUS*': 0.6 },
    });
    assert.equal(ovRule.viaHoleMm, 0.3);
    assert.equal(ovRule.viaDiameterMm, 0.6);
    assert.equal(ovRule.viaSource, 'override');

    // 3. Real Rust ROUTE3D routes SIG (0.20/0.35 mm) & VBUS_5V (0.40/0.80 mm) in a SINGLE call!
    const scene = makeScene(
      [
        makePart('U1', 4, -5, 1.2, 1.2, 1, 0, [{ number: '1', net: 'SPI_CLK', dx: 0, dy: 0 }]),
        makePart('U2', 16, -5, 1.2, 1.2, 1, 0, [{ number: '1', net: 'SPI_CLK', dx: 0, dy: 0 }]),
        makePart('P1', 4, -14, 1.2, 1.2, 1, 0, [{ number: '1', net: 'VBUS_5V', dx: 0, dy: 0 }]),
        makePart('P2', 16, -14, 1.2, 1.2, 1, 0, [{ number: '1', net: 'VBUS_5V', dx: 0, dy: 0 }]),
      ],
      20,
      20,
      {
        obstacles: [
          // Wall on Top Layer 1 forces both nets to drop vias to Bottom Layer 2 and return
          {
            id: 'wall_top',
            type: 'Line',
            layer: 1,
            net: 'WALL',
            bounds: { minXNm: Math.round(9.5 * NM), minYNm: -19 * NM, maxXNm: Math.round(10.5 * NM), maxYNm: -1 * NM },
          },
        ],
      },
    );

    const patchSvc = createPcbPatchService(null, async (_s, fn) => fn());
    const bf = createBlockFirstService({ patchService: patchSvc });
    const res = await bf.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: { nets: ['SPI_CLK', 'VBUS_5V'], layers: [1, 2] },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    assert.equal(res.ok, true, `mixed-via route.rust_3d failed: ${JSON.stringify(res)}`);
    assert.equal(res.meta.unresolved.length, 0);
    assert.deepEqual(res.meta.net_vias_mm.SPI_CLK, { holeMm: 0.2, diameterMm: 0.35 });
    assert.deepEqual(res.meta.net_vias_mm.VBUS_5V, { holeMm: 0.4, diameterMm: 0.8 });

    const staged = JSON.parse(
      fs.readFileSync(path.join(ws, '.eda-agent', 'pcb-staged', `${res.staged_id}.json`), 'utf8'),
    );
    const sigVias = (staged.patch.addVias ?? []).filter((v) => v.net === 'SPI_CLK');
    const pwrVias = (staged.patch.addVias ?? []).filter((v) => v.net === 'VBUS_5V');
    assert.ok(sigVias.length >= 2, 'SPI_CLK must emit >=2 vias');
    assert.ok(pwrVias.length >= 2, 'VBUS_5V must emit >=2 vias');
    for (const v of sigVias) {
      assert.equal(v.holeMm, 0.2);
      assert.equal(v.diameterMm, 0.35);
    }
    for (const v of pwrVias) {
      assert.equal(v.holeMm, 0.4);
      assert.equal(v.diameterMm, 0.8);
    }

    // 4. Clearing default_via resets back to 0.30/0.60 mm
    const cleared = removePcbConstraints(ws, { default_via: true });
    assert.equal(cleared.constraints.default_via_hole_mm, undefined);
    assert.equal(cleared.constraints.default_via_diameter_mm, undefined);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('Via-2: via.resize tool + PcbPatch.modifyVias validation & atomic pcbApplyPatch modify/undo', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-v2-via-resize-'));
  try {
    const scene = makeScene([], 20, 20, {
      obstacles: [
        { id: 'via_sig_1', type: 'Via', layer: 12, net: 'SPI_CLK', bounds: boxNm(5, -5, 0.6, 0.6) },
        { id: 'via_pwr_1', type: 'Via', layer: 12, net: 'VBUS_5V', bounds: boxNm(8, -8, 0.6, 0.6) },
      ],
    });
    const patchSvc = createPcbPatchService(null, async (_s, fn) => fn());
    const bf = createBlockFirstService({ patchService: patchSvc });

    // Offline annular-ring guard rejects invalid modifyVias
    const badVal = validatePcbPatchOffline(scene, {
      modifyVias: [{ id: 'via_sig_1', holeMm: 0.3, diameterMm: 0.34 }],
    });
    assert.equal(badVal.ok, false);
    assert.ok(badVal.errors.some((e) => e.includes('过孔内外径非法')));

    // via.resize filters by wildcard nets and stages modifyVias patch
    const res = await bf.runTool({
      mode: 'tool',
      tool_id: 'via.resize',
      params: { nets: ['SPI_*'], via_hole_mm: 0.2, via_diameter_mm: 0.35 },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    assert.equal(res.ok, true);
    assert.equal(res.meta.matched_vias, 1);
    const staged = JSON.parse(
      fs.readFileSync(path.join(ws, '.eda-agent', 'pcb-staged', `${res.staged_id}.json`), 'utf8'),
    );
    assert.deepEqual(staged.patch.modifyVias, [{ id: 'via_sig_1', holeMm: 0.2, diameterMm: 0.35, net: 'SPI_CLK' }]);

    // Atomic canvas applyPatch calls pcb_PrimitiveVia.modify and records previousVias for lossless undo
    const MIL = 1 / 0.0254;
    const state = { holeMil: 0.3 * MIL, diamMil: 0.6 * MIL };
    const mockVia = {
      getState_PrimitiveId: () => 'via_sig_1',
      getState_PrimitiveLock: () => false,
      getState_Net: () => 'SPI_CLK',
      getState_HoleDiameter: () => state.holeMil,
      getState_Diameter: () => state.diamMil,
    };
    const mockEda = {
      dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p1', uuid: 'b1', tabId: 't1' }) },
      dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'b1', parentProjectUuid: 'p1' }) },
      pcb_Document: {
        beginCommandGroup: async () => ({ groupId: 'g1' }),
        commitCommandGroup: async () => true,
        rollbackCommandGroup: async () => true,
      },
      pcb_PrimitiveComponent: { getAll: async () => [] },
      pcb_PrimitiveVia: {
        get: async () => [mockVia],
        modify: async (_id, prop) => {
          state.holeMil = prop.holeDiameter;
          state.diamMil = prop.diameter;
          return mockVia;
        },
      },
    };
    const applyRes = await applyPatch(mockEda, { patch: staged.patch });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.modifiedVias, 1);
    assert.ok(Math.abs(state.holeMil / MIL - 0.2) < 0.01);
    assert.ok(Math.abs(state.diamMil / MIL - 0.35) < 0.01);
    assert.equal(applyRes.previousVias.length, 1);
    assert.ok(Math.abs(applyRes.previousVias[0].holeMm - 0.3) < 0.01);
    assert.ok(Math.abs(applyRes.previousVias[0].diameterMm - 0.6) < 0.01);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});
