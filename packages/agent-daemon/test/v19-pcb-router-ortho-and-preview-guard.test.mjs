import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildModuleBlockVariantFromPoses } from '../dist/pcb/moduleBlock.js';
import {
  filterMultiIcSingleAnchorAlerts,
  runBlockPreviewRoute,
} from '../dist/pcb/blockSynthesizer.js';
import {
  findEdaCoreBinary,
  route3DWithRustWorker,
} from '../dist/pcb/rustCoreBridge.js';
import {
  buildGlossTracksPatchFromScene,
  buildNudgeViaOffPadPatchFromScene,
  buildRipupNetsPatchFromScene,
} from '../dist/pcb/pcbTrackMicroOps.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { BUILTIN_PCB_TOOLS, createBlockFirstService } from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { isGndNetName, resolveNetRoutingRule, upsertPcbConstraints } from '../dist/pcb/localStageService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');

function makeBody(ref, xMm, yMm, wMm, hMm, pins) {
  const xNm = Math.round(xMm * 1e6);
  const yNm = Math.round(yMm * 1e6);
  const hw = Math.round((wMm / 2) * 1e6);
  const hh = Math.round((hMm / 2) * 1e6);
  const bounds = { minXNm: xNm - hw, minYNm: yNm - hh, maxXNm: xNm + hw, maxYNm: yNm + hh };
  return {
    id: `id_${ref}`,
    ref,
    name: ref,
    footprint: ref.startsWith('U') ? 'SOIC-14' : 'C0402',
    xNm,
    yNm,
    rotation: 0,
    layer: 1,
    fixed: false,
    bounds,
    frame: bounds,
    pins: pins.map((p) => {
      const px = xNm + Math.round(p.dxMm * 1e6);
      const py = yNm + Math.round(p.dyMm * 1e6);
      const phw = Math.round(((p.wMm ?? 0.5) / 2) * 1e6);
      const phh = Math.round(((p.hMm ?? 0.5) / 2) * 1e6);
      return {
        number: String(p.number),
        net: p.net,
        layer: p.layer ?? 1,
        xNm: px,
        yNm: py,
        bounds: { minXNm: px - phw, minYNm: py - phh, maxXNm: px + phw, maxYNm: py + phh },
      };
    }),
  };
}

function makeMultiIcScene() {
  const mkIcPins = (prefix) => [
    { number: '1', net: `${prefix}_A`, dxMm: -3.0, dyMm: 2.5 },
    { number: '2', net: `${prefix}_B`, dxMm: -3.0, dyMm: 1.5 },
    { number: '3', net: `${prefix}_C`, dxMm: -3.0, dyMm: 0.5 },
    { number: '4', net: `${prefix}_D`, dxMm: -3.0, dyMm: -0.5 },
    { number: '5', net: `${prefix}_E`, dxMm: -3.0, dyMm: -1.5 },
    { number: '7', net: 'GND', dxMm: -3.0, dyMm: -2.5 },
    { number: '8', net: `${prefix}_Q0`, dxMm: 3.0, dyMm: -2.5 },
    { number: '14', net: 'VDD_5V', dxMm: 3.0, dyMm: 2.5 },
  ];
  const u7 = makeBody('U7', 0, 0, 6.0, 8.0, mkIcPins('U7'));
  const u8 = makeBody('U8', 12, 0, 6.0, 8.0, mkIcPins('U8'));
  const u9 = makeBody('U9', 0, -12, 6.0, 8.0, mkIcPins('U9'));
  // C15 next to U7.14 (3, 2.5), C17 next to U9.14 (3, -9.5), C16 intentionally FAR from all ICs (22, -16)
  const c15 = makeBody('C15', 4.5, 2.5, 1.0, 0.6, [
    { number: '1', net: 'VDD_5V', dxMm: -0.45, dyMm: 0 },
    { number: '2', net: 'GND', dxMm: 0.45, dyMm: 0 },
  ]);
  const c17 = makeBody('C17', 4.5, -9.5, 1.0, 0.6, [
    { number: '1', net: 'VDD_5V', dxMm: -0.45, dyMm: 0 },
    { number: '2', net: 'GND', dxMm: 0.45, dyMm: 0 },
  ]);
  const c16Far = makeBody('C16', 22.0, -16.0, 1.0, 0.6, [
    { number: '1', net: 'VDD_5V', dxMm: -0.45, dyMm: 0 },
    { number: '2', net: 'GND', dxMm: 0.45, dyMm: 0 },
  ]);
  return {
    board: { minXNm: -30e6, minYNm: -30e6, maxXNm: 40e6, maxYNm: 20e6 },
    layers: [1, 2],
    parts: [u7, u8, u9, c15, c17, c16Far],
    tracks: [],
    vias: [],
  };
}

test('1. filterMultiIcSingleAnchorAlerts suppresses false single-anchor decoupling/IC noise while keeping genuinely far caps', () => {
  const scene = makeMultiIcScene();
  const poses = scene.parts.map((p) => ({
    ref: p.ref,
    xMm: p.xNm / 1e6,
    yMm: p.yNm / 1e6,
    rotationDeg: 0,
    layer: 1,
  }));
  const variant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_test',
    label: 'test',
    poses,
    preserveOrigin: true,
  });
  const block = {
    blockId: 'T3-min',
    strategy: 'ephemeral_script',
    refs: scene.parts.map((p) => p.ref),
    anchorRef: 'U7',
    activeVariantId: 'v_test',
    variants: [variant],
    createdAt: new Date().toISOString(),
  };

  const rawAlerts = [
    {
      code: 'decoupling_pushed_far',
      ref: 'C17',
      severity: 'error',
      message: 'C17 距目标脚 U7.14 偏远，建议向内贴近以缩短供电/信号回路',
    },
    {
      code: 'pad_polarity_flipped',
      ref: 'C17',
      severity: 'warn',
      message: 'C17 目标信号焊盘背对 U7.14，优先原地旋转 180°',
      suggestedAction: 'rotate 180°',
    },
    {
      code: 'decoupling_pushed_far',
      ref: 'U8',
      severity: 'warn',
      message: 'U8 距目标脚 U7.14 偏远',
    },
    {
      code: 'decoupling_pushed_far',
      ref: 'C16',
      severity: 'error',
      message: 'C16 距目标脚 U7.14 偏远',
    },
  ];

  const { alerts, notes } = filterMultiIcSingleAnchorAlerts(scene, block, variant, rawAlerts, null);

  // C17 is 1.05mm from U9.14 with VDD pad facing U9.14 -> BOTH C17 single-anchor alerts suppressed!
  assert.equal(alerts.some((a) => a.ref === 'C17'), false, `C17 alerts should be suppressed: ${JSON.stringify(alerts)}`);
  assert.ok(notes.some((n) => n.includes('C17→U9.14')), `expected multi-IC verification note, got ${JSON.stringify(notes)}`);
  // Sibling IC U8 must never be flagged as a decoupling cap!
  assert.equal(alerts.some((a) => a.ref === 'U8'), false, 'sibling IC U8 should not receive decoupling_pushed_far');
  // C16 really IS far from every IC -> alert MUST be preserved and retargeted to its true nearest IC (U8.14)!
  const c16Alert = alerts.find((a) => a.ref === 'C16');
  assert.ok(c16Alert, 'genuinely far cap C16 must keep its alert');
  assert.match(c16Alert.message, /U8\.14/, `C16 alert should point to nearest IC U8.14, got: ${c16Alert.message}`);
});

test('2. runBlockPreviewRoute emits explicit diagnostic status/error instead of silently returning undefined on timeout', async () => {
  const scene = makeMultiIcScene();
  // Create two connected pads on a signal net so runBlockPreviewRoute executes Rust ROUTE3D
  const p1 = makeBody('R1', 0, 0, 1.0, 0.6, [
    { number: '1', net: 'SIG_A', dxMm: -0.4, dyMm: 0 },
    { number: '2', net: 'GND', dxMm: 0.4, dyMm: 0 },
  ]);
  const p2 = makeBody('R2', 8, 6, 1.0, 0.6, [
    { number: '1', net: 'SIG_A', dxMm: -0.4, dyMm: 0 },
    { number: '2', net: 'GND', dxMm: 0.4, dyMm: 0 },
  ]);
  const miniScene = { ...scene, parts: [p1, p2] };
  const variant = buildModuleBlockVariantFromPoses({
    scene: miniScene,
    variantId: 'v_mini',
    label: 'mini',
    poses: [
      { ref: 'R1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1 },
      { ref: 'R2', xMm: 8, yMm: 6, rotationDeg: 0, layer: 1 },
    ],
    preserveOrigin: true,
  });
  const block = {
    blockId: 'T_preview_diag',
    strategy: 'ephemeral_script',
    refs: ['R1', 'R2'],
    activeVariantId: 'v_mini',
    variants: [variant],
    createdAt: new Date().toISOString(),
  };

  // Pass an explicit nonexistent binPath to verify unavailable diagnostic payload (never silent undefined!)
  const diag = await runBlockPreviewRoute(miniScene, block, variant, {
    allowVias: true,
    binPath: path.join(REPO_ROOT, '__nonexistent_eda_core_bin__.exe'),
  });
  assert.ok(diag, 'runBlockPreviewRoute must return explicit diagnostic object instead of undefined');
  assert.equal(diag.status, 'unavailable');
  assert.ok(typeof diag.error === 'string' && diag.error.includes('局部沙盒预览布线'), `unexpected error text: ${diag.error}`);
  assert.equal(diag.totalConns, 1);
  assert.equal(diag.routedConns, 0);

  // Also verify normal preview succeeds with status='ok' and reports gridMm
  const okRes = await runBlockPreviewRoute(miniScene, block, variant, { allowVias: true });
  assert.ok(okRes && okRes.status === 'ok', `expected normal preview status='ok', got: ${JSON.stringify(okRes)}`);
  assert.equal(okRes.routedConns, 1);
  assert.ok(typeof okRes.gridMm === 'number' && okRes.gridMm > 0);
});

test('3. compiled Rust eda-core-cli routes cross-board diagonal endpoints orthogonally with <=0.65mm corner chamfers', async () => {
  const releaseBin = path.join(REPO_ROOT, 'packages/eda-core/target/release', process.platform === 'win32' ? 'eda-core-cli.exe' : 'eda-core-cli');
  const binPath = fs.existsSync(releaseBin) ? releaseBin : findEdaCoreBinary();
  assert.ok(binPath, 'eda-core-cli binary must be built for E2E router check');

  const padBox = (x, y) => ({
    minXNm: x - 300_000,
    minYNm: y - 300_000,
    maxXNm: x + 300_000,
    maxYNm: y + 300_000,
  });
  const res = await route3DWithRustWorker(
    {
      gridNm: 50_000,
      trackWidthNm: 200_000,
      clearanceNm: 150_000,
      viaHoleNm: 300_000,
      viaDiameterNm: 600_000,
      allowVias: true,
      layers: [1, 2],
      window: { minXNm: -2_000_000, minYNm: -2_000_000, maxXNm: 12_000_000, maxYNm: 10_000_000 },
      usable: { minXNm: -2_000_000, minYNm: -2_000_000, maxXNm: 12_000_000, maxYNm: 10_000_000 },
      obstacles: [],
      existingLines: [],
      pads: [
        { id: 'P1', net: 'CLK_A', layer: 1, center: { xNm: 0, yNm: 0 }, bounds: padBox(0, 0) },
        { id: 'P2', net: 'CLK_A', layer: 1, center: { xNm: 10_000_000, yNm: 8_000_000 }, bounds: padBox(10_000_000, 8_000_000) },
      ],
      connections: [
        {
          id: 'c1',
          net: 'CLK_A',
          fromLayer: 1,
          toLayer: 1,
          fromPt: { xNm: 0, yNm: 0 },
          toPt: { xNm: 10_000_000, yNm: 8_000_000 },
          fromBounds: padBox(0, 0),
          toBounds: padBox(10_000_000, 8_000_000),
          priority: 20,
        },
      ],
    },
    { binPath, timeoutMs: 15_000 },
  );
  assert.ok(res && res.unresolved.length === 0, `expected clean route, got: ${JSON.stringify(res?.unresolved)}`);
  let maxDiagSpanNm = 0;
  for (const t of res.tracks) {
    const dx = Math.abs(t.b.xNm - t.a.xNm);
    const dy = Math.abs(t.b.yNm - t.a.yNm);
    if (dx > 0 && dy > 0) maxDiagSpanNm = Math.max(maxDiagSpanNm, Math.max(dx, dy));
  }
  assert.ok(
    maxDiagSpanNm <= 650_000,
    `expected orthogonal trunk + <=0.65mm corner chamfer (no long 45° slash), got maxDiagSpanNm=${maxDiagSpanNm}`,
  );
});

test('4. PCB prompts enforce convergence budgets, layer=3 TH semantics, H/V routing, and zero legacy tool refs', () => {
  const layoutPrompt = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/prompts/pcb-layout.md'), 'utf8');
  const floorplanPrompt = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/prompts/pcb-floorplan.md'), 'utf8');
  const reviewPrompt = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/prompts/pcb-review.md'), 'utf8');
  const antiDegSpec = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/lessons/pcb-layout-anti-degradation-spec.md'), 'utf8');

  assert.match(layoutPrompt, /轮次预算/);
  assert.match(layoutPrompt, /2 次/);
  assert.match(layoutPrompt, /preview_route|block\.delivery/);

  assert.match(floorplanPrompt, /layer\s*=\s*3|3`=全层/);
  assert.match(floorplanPrompt, /验收克制|分支级三级成块验收/);

  assert.match(floorplanPrompt, /横平竖直走主干/);
  assert.match(floorplanPrompt, /长 45° 斜切板面|45° 大斜线/);
  assert.match(reviewPrompt, /严禁做任何布线\/铺铜\/挪件\/丝印\/CLI 改板微操/);

  for (const legacy of ['eda_pcb_trial_edit', 'eda_pcb_voxel_map', 'eda_pcb_voxel_plan', 'eda_pcb_export_module_digest']) {
    assert.equal(antiDegSpec.includes(legacy), false, `anti-degradation spec must not reference legacy tool ${legacy}`);
  }
});

test('5. route.gloss_tracks collapses 45->micro-vert->90 stub, chamfers safe 90° corners, prunes dead stubs, and respects foreign copper', () => {
  const mkTrack = (id, net, layer, x1, y1, x2, y2, w = 0.2) => ({
    id,
    net,
    layer,
    widthNm: Math.round(w * 1e6),
    a: { xNm: Math.round(x1 * 1e6), yNm: Math.round(y1 * 1e6) },
    b: { xNm: Math.round(x2 * 1e6), yNm: Math.round(y2 * 1e6) },
  });
  const padA = makeBody('U8', 0, 0, 1.0, 1.0, [
    { number: '1', net: 'MIN_T_Q1', dxMm: 0, dyMm: 0, wMm: 0.6, hMm: 0.6 },
    { number: '2', net: 'SIG_B', dxMm: 0, dyMm: 6.0, wMm: 0.6, hMm: 0.6 },
  ]);
  const padB = makeBody('U15', 10, 6, 1.0, 1.0, [
    { number: '1', net: 'MIN_T_Q1', dxMm: 0, dyMm: -4.2, wMm: 0.6, hMm: 0.6 }, // (10, 1.8)
    { number: '2', net: 'SIG_B', dxMm: 0, dyMm: 3.0, wMm: 0.6, hMm: 0.6 },     // (10, 9.0)
  ]);
  // Foreign pad tucked right inside the inner corner of SIG_B's 90° turn at (5, 9) so chamfering SIG_B MUST be skipped!
  const blocker = makeBody('R99', 5.25, 8.75, 0.5, 0.5, [
    { number: '1', net: 'GND', dxMm: 0, dyMm: 0, wMm: 0.4, hMm: 0.4 },
  ]);

  const scene = {
    board: { minXNm: -5e6, minYNm: -5e6, maxXNm: 20e6, maxYNm: 15e6 },
    layers: [1, 2],
    parts: [padA, padB, blocker],
    obstacles: [],
    tracks: [
      // MIN_T_Q1 exact screenshot pattern: horiz (0,0)->(3,0) -> 45° (3,0)->(4.6,1.6) -> micro-vert (4.6,1.6)->(4.6,1.8) -> 90° horiz (4.6,1.8)->(8,1.8) -> 90° sharp corner? No, add a clean 90° bend at (10,0)->(10,1.8)
      mkTrack('t1', 'MIN_T_Q1', 1, 0, 0, 3.0, 0),
      mkTrack('t2', 'MIN_T_Q1', 1, 3.0, 0, 4.6, 1.6),
      mkTrack('t3', 'MIN_T_Q1', 1, 4.6, 1.6, 4.6, 1.8), // 0.20mm micro-vertical stub forming 90° into horiz!
      mkTrack('t4', 'MIN_T_Q1', 1, 4.6, 1.8, 10.0, 1.8),
      // Dead dangling stub branching off (3,0) into nowhere
      mkTrack('t_stub', 'MIN_T_Q1', 1, 3.0, 0, 3.0, -1.2),
      // Safe 90° corner on SIG_OK (0,12)->(5,12)->(5,10) with pad anchors at both ends
      mkTrack('t_ok1', 'SIG_OK', 1, 0, 12, 5, 12),
      mkTrack('t_ok2', 'SIG_OK', 1, 5, 12, 5, 10),
      // Blocked 90° corner on SIG_B (0,6)->(5,6)->(5,9)->(10,9): inner corner at (5,9) has blocker at (5.25, 8.75)
      mkTrack('tb1', 'SIG_B', 1, 0, 6, 5, 6),
      mkTrack('tb2', 'SIG_B', 1, 5, 6, 5, 9),
      mkTrack('tb3', 'SIG_B', 1, 5, 9, 10, 9),
    ],
  };
  // Anchor SIG_OK endpoints so it isn't pruned as dangling
  scene.parts.push(
    makeBody('P_OK', 0, 12, 0.8, 0.8, [
      { number: '1', net: 'SIG_OK', dxMm: 0, dyMm: 0, wMm: 0.5, hMm: 0.5 },
      { number: '2', net: 'SIG_OK', dxMm: 5, dyMm: -2, wMm: 0.5, hMm: 0.5 },
    ]),
  );

  const res = buildGlossTracksPatchFromScene(scene, { chamfer_mm: 0.4, max_jog_mm: 0.28, clearance_mm: 0.15 });
  assert.ok(res.collapsedJogs >= 1, `expected MIN_T_Q1 micro-stub collapse, got ${JSON.stringify(res)}`);
  assert.ok(res.removedStubs >= 1, 'expected dead dangling stub removal');
  assert.ok(res.chamferedCorners >= 1, 'expected safe 90° corner chamfer on SIG_OK');

  // Verify MIN_T_Q1 replacement polyline has NO vertical 0.2mm stub at x=4.6!
  const q1Add = (res.patch.addTracks ?? []).find((t) => t.net === 'MIN_T_Q1');
  assert.ok(q1Add, 'MIN_T_Q1 glossed polyline should be emitted');
  const hasMicroVert = q1Add.pointsMm.some((p, idx) => {
    if (idx === 0) return false;
    const prev = q1Add.pointsMm[idx - 1];
    return Math.abs(p[0] - prev[0]) < 0.01 && Math.abs(p[1] - prev[1]) > 0.05 && Math.abs(p[1] - prev[1]) < 0.3;
  });
  assert.equal(hasMicroVert, false, `MIN_T_Q1 must no longer have 0.2mm vertical stub: ${JSON.stringify(q1Add.pointsMm)}`);

  // Verify SIG_B corner at (5,9) was NOT chamfered through the blocker at (5.25, 8.75)
  const sigBAdd = (res.patch.addTracks ?? []).find((t) => t.net === 'SIG_B');
  if (sigBAdd) {
    // Only the unobstructed (5,6) corner may be chamfered; (5,9) must remain intact
    const keptBlockedCorner = sigBAdd.pointsMm.some((p) => Math.abs(p[0] - 5) < 0.02 && Math.abs(p[1] - 9) < 0.02);
    assert.equal(keptBlockedCorner, true, `blocked corner (5,9) must not be cut across foreign pad: ${JSON.stringify(sigBAdd.pointsMm)}`);
  }
});

test('6. route.ripup_nets supports glob/region/layer filtering and refuses empty nets[]', () => {
  const scene = {
    board: { minXNm: 0, minYNm: -50e6, maxXNm: 50e6, maxYNm: 0 },
    layers: [1, 2],
    parts: [],
    obstacles: [
      { id: 'v1', type: 'Via', net: 'MIN_T_Q1', layer: 12, bounds: { minXNm: 9.7e6, minYNm: -10.3e6, maxXNm: 10.3e6, maxYNm: -9.7e6 } },
      { id: 'v2', type: 'Via', net: 'CLK_1HZ', layer: 12, bounds: { minXNm: 19.7e6, minYNm: -10.3e6, maxXNm: 20.3e6, maxYNm: -9.7e6 } },
    ],
    tracks: [
      { id: 't1', net: 'MIN_T_Q1', layer: 1, widthNm: 200_000, a: { xNm: 5e6, yNm: -10e6 }, b: { xNm: 10e6, yNm: -10e6 } },
      { id: 't2', net: 'MIN_T_Q1', layer: 2, widthNm: 200_000, a: { xNm: 10e6, yNm: -10e6 }, b: { xNm: 30e6, yNm: -10e6 } },
      { id: 't3', net: 'CLK_1HZ', layer: 1, widthNm: 200_000, a: { xNm: 15e6, yNm: -10e6 }, b: { xNm: 25e6, yNm: -10e6 } },
    ],
  };

  assert.throws(() => buildRipupNetsPatchFromScene(scene, { nets: [] }), /非空 nets/);

  // Single-layer ripup preserves vias by default!
  const topOnly = buildRipupNetsPatchFromScene(scene, { nets: ['MIN_T_*'], layers: [1] });
  assert.deepEqual(topOnly.patch.deleteTrackIds, ['t1']);
  assert.equal(topOnly.deletedVias, 0);

  // Full net ripup deletes matching tracks + vias while leaving CLK_1HZ untouched
  const full = buildRipupNetsPatchFromScene(scene, { nets: ['MIN_T_*'] });
  assert.deepEqual(full.patch.deleteTrackIds, ['t1', 't2']);
  assert.deepEqual(full.patch.deleteViaIds, ['v1']);
});

test('7. via.nudge_off_pad pushes pad-grazing via safely off SMD pad and reconnects incident tracks with 0 DRC errors', () => {
  const u8 = makeBody('U8', 10, -10, 4.0, 5.0, [
    // U8.14 VDD_5V SMD pad spanning x=[9.7, 10.3], y=[-11.0, -9.0]
    { number: '14', net: 'VDD_5V', dxMm: 0, dyMm: 0, wMm: 0.6, hMm: 2.0 },
  ]);
  // Via diameter 0.6mm centered at (10.0, -11.05) -> overlaps bottom edge of U8.14 (gap = -0.25mm)!
  const scene = {
    board: { minXNm: 0, minYNm: -25e6, maxXNm: 25e6, maxYNm: 0 },
    layers: [1, 2],
    parts: [u8],
    silk: [],
    obstacles: [
      {
        id: 'via_u8_14',
        type: 'Via',
        net: 'VDD_5V',
        layer: 12,
        bounds: { minXNm: 9.7e6, minYNm: -11.35e6, maxXNm: 10.3e6, maxYNm: -10.75e6 },
      },
    ],
    tracks: [
      // Bottom layer trace coming from west into the via
      { id: 'tr_bot', net: 'VDD_5V', layer: 2, widthNm: 400_000, a: { xNm: 4e6, yNm: -11.05e6 }, b: { xNm: 10e6, yNm: -11.05e6 } },
      // Top layer stub from pad center to via
      { id: 'tr_top', net: 'VDD_5V', layer: 1, widthNm: 400_000, a: { xNm: 10e6, yNm: -10e6 }, b: { xNm: 10e6, yNm: -11.05e6 } },
      // Foreign track blocking immediate east side of via
      { id: 'tr_for', net: 'SET_MIN', layer: 1, widthNm: 200_000, a: { xNm: 10.8e6, yNm: -14e6 }, b: { xNm: 10.8e6, yNm: -9e6 } },
    ],
  };

  const res = buildNudgeViaOffPadPatchFromScene(scene, { min_pad_clearance_mm: 0.15, max_shift_mm: 1.2, clearance_mm: 0.15 });
  assert.equal(res.nudgedVias.length, 1, `expected via_u8_14 nudged off pad: ${JSON.stringify(res)}`);
  const rep = res.nudgedVias[0];
  assert.ok(rep.old_pad_gap_mm < 0, `expected initial overlap, got ${rep.old_pad_gap_mm}`);
  assert.ok(rep.new_pad_gap_mm >= 0.15, `expected new gap >= 0.15mm, got ${rep.new_pad_gap_mm}`);
  assert.equal(rep.reconnected_tracks, 2);
  assert.deepEqual(res.patch.deleteViaIds, ['via_u8_14']);
  assert.equal(res.patch.addVias?.length, 1);
  assert.equal(res.patch.addTracks?.length, 2);

  // Every reconnected track must terminate strictly at the new via center for EasyEDA v4.1 connectivity
  const nv = res.patch.addVias[0];
  for (const tr of res.patch.addTracks) {
    const last = tr.pointsMm[tr.pointsMm.length - 1];
    assert.ok(Math.hypot(last[0] - nv.xMm, last[1] - nv.yMm) < 0.002, `track must end at new via center (${nv.xMm},${nv.yMm}), got ${JSON.stringify(last)}`);
  }

  // Offline PcbPatch validator must approve the patch with 0 errors (strict Via-in-Pad ban enforced!)
  const val = validatePcbPatchOffline(scene, res.patch);
  assert.equal(val.ok, true, `nudged patch failed offline validation: ${JSON.stringify(val.errors)}`);
});

test('8. BUILTIN_PCB_TOOLS registers route.gloss_tracks, route.ripup_nets, and via.nudge_off_pad', () => {
  const ids = new Set(BUILTIN_PCB_TOOLS.map((t) => t.tool_id));
  assert.ok(ids.has('route.gloss_tracks'));
  assert.ok(ids.has('route.ripup_nets'));
  assert.ok(ids.has('via.nudge_off_pad'));
});

test('9. Default trace widths use 0.15mm signal / 0.30mm logic power, "*" override works, and GND stays uninflated', () => {
  const sig = resolveNetRoutingRule('SET_MIN', {});
  assert.equal(sig.widthMm, 0.15);
  assert.equal(sig.clearanceMm, 0.15);
  assert.equal(sig.source, 'default');

  const pwr = resolveNetRoutingRule('VDD_5V', {});
  assert.equal(pwr.widthMm, 0.3);
  assert.equal(pwr.source, 'power_default');

  const gnd = resolveNetRoutingRule('GND', {});
  assert.equal(gnd.widthMm, 0.15);
  assert.equal(gnd.source, 'default');
  assert.equal(isGndNetName('GND'), true);
  assert.equal(isGndNetName('AGND'), true);
  assert.equal(isGndNetName('VDD_5V'), false);

  // Persisted net_rule "*" must NOT shadow smart power default or explicit track_width_mm,
  // whereas call-level net_widths_mm: { "*": 0.18 } MUST override persisted net_rules!
  const fakeConstraints = {
    schema_version: 'pcb-constraints/v1',
    locked_refs: [],
    net_rules: [
      { net: '*', width_mm: 0.25, clearance_mm: 0.2, source: 'agent' },
      { net: 'GND', width_mm: 0.5, clearance_mm: 0.2, source: 'agent' },
    ],
  };
  const pwrNoCatchAll = resolveNetRoutingRule('VDD_5V', { constraints: fakeConstraints });
  assert.equal(pwrNoCatchAll.widthMm, 0.3);
  assert.equal(pwrNoCatchAll.source, 'power_default');

  const gndOverridden = resolveNetRoutingRule('GND', {
    constraints: fakeConstraints,
    overrideWidthsMm: { '*': 0.18 },
    overrideClearancesMm: { '*': 0.15 },
  });
  assert.equal(gndOverridden.widthMm, 0.18);
  assert.equal(gndOverridden.clearanceMm, 0.15);
  assert.equal(gndOverridden.source, 'override');
});

test('10. route.rust_3d emits net_clearances_mm, corridor width, shadowed-rule warning, and 2L GND pour hint on failure + prompts align', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'v19-gnd-width-hints-'));
  try {
    upsertPcbConstraints(ws, {
      net_rules: [{ net: 'GND', width_mm: 0.5, clearance_mm: 0.2, source: 'agent', reason: 'legacy fat GND test' }],
    });
    // Construct a 2-layer board with a tight 0.65mm channel: blocks 0.50mm+0.20mm GND (0.90mm corridor),
    // but passes cleanly when overridden to 0.15mm+0.15mm!
    const scene = {
      board: { minXNm: 0, minYNm: -14e6, maxXNm: 18e6, maxYNm: 0 },
      layers: [1, 2],
      parts: [
        makeBody('U1', 3, -7, 1.2, 1.2, [{ number: '1', net: 'GND', dxMm: 0, dyMm: 0, wMm: 0.5, hMm: 0.5 }]),
        makeBody('U2', 15, -7, 1.2, 1.2, [{ number: '1', net: 'GND', dxMm: 0, dyMm: 0, wMm: 0.5, hMm: 0.5 }]),
      ],
      silk: [],
      tracks: [],
      obstacles: [
        // Full-board dual-layer barrier wall leaving ONLY a 0.62mm slit at y=[-7.31, -6.69]
        {
          id: 'wall_top_n',
          type: 'BoardVoid',
          layer: 12,
          net: '',
          bounds: { minXNm: 8.5e6, minYNm: -6.69e6, maxXNm: 9.5e6, maxYNm: 0 },
        },
        {
          id: 'wall_top_s',
          type: 'BoardVoid',
          layer: 12,
          net: '',
          bounds: { minXNm: 8.5e6, minYNm: -14e6, maxXNm: 9.5e6, maxYNm: -7.31e6 },
        },
      ],
    };

    const bf = createBlockFirstService({ patchService: createPcbPatchService(null, async (_s, fn) => fn()) });

    // Attempt 1: caller passes track_width_mm: 0.18 (shadowed by persisted GND=0.5/0.2 net_rule) -> fails + emits hints
    const blocked = await bf.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: { nets: ['GND'], layers: [1, 2], track_width_mm: 0.18, clearance_mm: 0.15 },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    assert.equal(blocked.meta.net_widths_mm.GND, 0.5);
    assert.equal(blocked.meta.net_clearances_mm.GND, 0.2);
    assert.ok(blocked.meta.unresolved.length > 0, 'fat 0.5/0.2mm GND must not pass 0.62mm slit');
    assert.ok(Array.isArray(blocked.meta.routing_hints) && blocked.meta.routing_hints.length >= 3, `expected shadowed+width+2L-GND hints, got ${JSON.stringify(blocked.meta.routing_hints)}`);
    const hintsText = blocked.meta.routing_hints.join('\n');
    assert.match(hintsText, /不会覆盖 pcb-constraints\.yaml/);
    assert.match(hintsText, /net_widths_mm/);
    assert.match(hintsText, /pour\.gnd_plane/);
    assert.equal(blocked.meta.bottleneck_diagnostics[0].corridor_footprint_mm, 0.9);
    assert.equal(blocked.meta.bottleneck_diagnostics[0].width_source, 'net_rule');

    // Attempt 2: caller follows hint and overrides with net_widths_mm + net_clearances_mm -> routes cleanly!
    const rescued = await bf.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: {
        nets: ['GND'],
        layers: [1, 2],
        net_widths_mm: { GND: 0.15 },
        net_clearances_mm: { GND: 0.15 },
      },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    assert.equal(rescued.ok, true, `narrowed GND override should succeed: ${JSON.stringify(rescued)}`);
    assert.equal(rescued.meta.unresolved.length, 0);
    assert.equal(rescued.meta.net_widths_mm.GND, 0.15);
    assert.equal(rescued.meta.net_clearances_mm.GND, 0.15);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Prompt guards: verify floorplan + review + layout document 0.15/0.30 defaults, net_widths_mm override, and 2L GND pour
  const fpPrompt = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/prompts/pcb-floorplan.md'), 'utf8');
  const revPrompt = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent-assets/prompts/pcb-review.md'), 'utf8');
  assert.match(fpPrompt, /严禁在 `net_rules` 给 `GND` 锁死粗线宽/);
  assert.match(fpPrompt, /0\.15 mm/);
  assert.match(fpPrompt, /0\.30 mm/);
  assert.match(fpPrompt, /pour\.gnd_plane.*layers: \[2\]/);
  assert.match(fpPrompt, /`net_rules` 不会被标量 `track_width_mm`\/`clearance_mm` 覆盖/);
  assert.match(revPrompt, /严禁做任何布线\/铺铜\/挪件\/丝印\/CLI 改板微操/);
});

