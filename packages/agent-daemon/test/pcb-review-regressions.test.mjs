import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { register } from 'tsx/esm/api';
import { applyNativeOps } from '../dist/pcb/pcbApplyNativeOps.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { createBlockFirstService } from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { insetBoardOutlineNm } from '../dist/pcb/boardGeometry.js';
import { buildModuleBlockVariantFromPoses, filterSafeInheritedCopper, transformBlockVariant } from '../dist/pcb/moduleBlock.js';
import { computeMovedPartBoundsNm, transformPartSubObbMm } from '../dist/pcb/pcbPatch.js';
import { pose } from '../dist/pcb/pose.js';
import { invContinuousPose, poseTokenToEdaRotationDeg, quantizePoseToken } from '../dist/pcb/macroFloorplanAdvisor.js';
import { DEFAULT_VIA_SPEC_NM } from '../dist/pcb/rustCoreBridge.js';

const pcb = { documentType: 3, parentProjectUuid: 'p', uuid: 'b', tabId: 't' };
const canvas = {
  dmt_SelectControl: { getCurrentDocumentInfo: async () => pcb },
  dmt_Pcb: { getCurrentPcbInfo: async () => pcb },
  pcb_PrimitiveComponent: { getAll: async () => [] },
};
const scene = {
  target: { project: 'p', pcb: 'b', tab: 't' }, outlineId: 'board',
  board: { minXNm: 0, minYNm: -95e6, maxXNm: 95e6, maxYNm: 0 },
  selected: [], parts: [], silk: [], obstacles: [],
};
const cc1 = { net: 'USB_CC1', start: { x: 1808, y: -3412 }, end: { x: 1808, y: -3412 }, length: 0 };
const native = (getRatlines, drc) => ({
  ...canvas,
  pcb_Document: { getCalculatingRatlineStatus: async () => 'active', getRatlines },
  pcb_Drc: { checkDetailed: async () => drc },
});
const issues = (errorType, count) => Array.from({ length: count }, () => ({ errorType }));
const drc41 = {
  state: 'failed', failedItems: 0, totalCount: 100,
  violations: [...issues('Safe Spacing', 21), ...issues('Other Spacing', 1),
    ...issues('Via Size', 24), ...issues('No Connection', 54)],
  groups: [12, 4, 1, 0, 0, 0, 0, 0].map(count => ({ count })),
};

test('ratlines aggregates all pages even beyond 8 cursors, independent of sample size', async () => {
  const items = [...Array(50).fill({ net: 'GND' }), ...Array(13).fill({ net: 'VCC_5V' }), cc1];
  const eda = native(async ({ cursor = '0', limit }) => {
    assert.equal(limit, 500);
    const start = Number(cursor);
    const end = start + 7;
    return { items: items.slice(start, end), total: 64, hasMore: end < 64,
      nextCursor: end < 64 ? String(end) : undefined };
  }, drc41);
  for (const cap of [0, 1, 10, 50, 120]) {
    const res = await applyNativeOps(eda, { action: 'ratlines', maxRatlines: cap });
    assert.equal(res.unroutedCount, 64);
    assert.equal(res.ratlines.length, Math.min(cap, 64));
    assert.equal(res.truncated, cap < 64);
    assert.equal(res.complete, true);
    assert.deepEqual(res.byNet, { GND: 50, VCC_5V: 13, USB_CC1: 1 });
    assert.deepEqual(res.zeroLengthByNet, { USB_CC1: 1 });
  }
  const service = createBlockFirstService({ patchService: {
    runNativeOp: async ({ op }) => applyNativeOps(eda, op),
  } });
  const combined = await service.runTool({ tool_id: 'cli.drc_ratlines_read', params: { max_ratlines: 1 } });
  assert.equal(combined.byNet.VCC_5V, 13);
  assert.equal(combined.ratlinesSample.length, 1);
  assert.equal(combined.drcSummary.errorCount, 100);
  assert.equal(combined.drcSummary.byType['Via Size'], 24);
});

test('ratlines keeps legacy arrays and rejects incomplete pagination instead of reporting zero', async () => {
  const run = page => applyNativeOps(native(async () => page), { action: 'ratlines', maxRatlines: 1 });
  assert.equal((await run([])).unroutedCount, 0);
  assert.deepEqual((await run([{ netName: 'GND' }, { net: 'VCC_5V' }])).byNet, { GND: 1, VCC_5V: 1 });
  for (const page of [null, {}, { items: [], total: 1 }, { items: [], hasMore: true },
    { items: [cc1], nextCursor: 'same' }]) await assert.rejects(run(page), /飞线/);
  const inactive = native(async () => []);
  inactive.pcb_Document.getCalculatingRatlineStatus = async () => 'inactive';
  inactive.pcb_Document.startCalculatingRatline = async () => false;
  await assert.rejects(applyNativeOps(inactive, { action: 'ratlines' }), /飞线计算/);
});

test('v4.1 DRC reads violations, not group counts, with incomplete and legacy results', async () => {
  const check = drc => applyNativeOps(native(null, drc), { action: 'detailed_drc' });
  const result = await check(drc41);
  assert.equal(result.errorCount, 100);
  assert.equal(result.totalCount, 100);
  assert.equal(result.nonEmptyGroupCount, 3);
  assert.equal(result.passed, false);
  assert.equal(result.byType['No Connection'], 54);
  assert.equal(result.violations.length, 40);
  assert.equal(result.violationsTruncated, true);
  assert.match(String(result.groupCountNote), /totalCount/);
  const filtered = await applyNativeOps(native(null, drc41), {
    action: 'detailed_drc',
    filterType: 'Via Size',
    maxViolations: 10,
  });
  assert.equal(filtered.totalCount, 100);
  assert.equal(filtered.filteredCount, 24);
  assert.equal(filtered.violations.length, 10);
  assert.equal(filtered.violationsTruncated, true);
  assert.equal((await check({ totalCount: 100, violations: drc41.violations.slice(0, 1) })).errorCount, 100);
  assert.equal((await check({ violations: drc41.violations })).errorCount, 100);
  const legacy = await check({ groups: [{ count: 0 }, { count: 3 }, { severity: 'warning', items: [1, 2] }] });
  assert.deepEqual([legacy.errorCount, legacy.warningCount], [3, 2]);
  for (const drc of [{}, { state: 'checking', totalCount: 0 }, { state: 'incomplete', totalCount: 0 },
    { state: 'passed', totalCount: 0, violations: [{ errorType: 'No Connection' }] },
    { state: 'passed', totalCount: 0, failedItems: 1 }]) {
    assert.equal((await check(drc)).passed, false);
  }
  assert.equal((await check({ state: 'passed', totalCount: 0, failedItems: 0, violations: [] })).passed, true);
});

// Reproduce the 95 mm board with 42.75 mm corner radii and eight segments per quarter.
const outline = Array.from({ length: 36 }, (_, i) => {
  const q = Math.floor(i / 9);
  const angle = (q - 1 + (i % 9) / 8) * Math.PI / 2;
  return {
    xNm: Math.round(47.5e6 + (q < 2 ? 4.75e6 : -4.75e6) + 42.75e6 * Math.cos(angle)),
    yNm: Math.round(-47.5e6 + (q === 1 || q === 2 ? 4.75e6 : -4.75e6) + 42.75e6 * Math.sin(angle)),
  };
});
const stagePour = (service, workspaceDir, boardPolygon) => service.runTool({
  mode: 'tool', tool_id: 'pour.gnd_plane', params: { layers: [1, 2], inset_mm: 0.5 },
  sceneOverride: { ...scene, boardPolygon }, include_patch: true, apply: false, workspaceDir,
});

test('ground pour follows actual board geometry on both layers and closes each polygon exactly once', async () => {
  const service = createBlockFirstService({ patchService: createPcbPatchService(null, fn => fn()) });
  const rect = await stagePour(service);
  assert.deepEqual(rect.patch.addPours[0].polygonMm, [[0.5, -94.5], [94.5, -94.5], [94.5, -0.5], [0.5, -0.5]]);
  const { patch } = await stagePour(service, undefined, [...outline, outline[0]].reverse());
  assert.deepEqual(patch.addPours.map(p => p.layer), [1, 2]);
  const ring = patch.addPours[0].polygonMm;
  assert.equal(ring.length, 36);
  assert.deepEqual(ring, patch.addPours[1].polygonMm);
  assert.ok(ring.every(([x, y]) => x >= 0.5 && x <= 94.5 && y >= -94.5 && y <= -0.5));
  assert.ok(ring.every(([x, y]) => Math.hypot(x - 47.5, y + 47.5) < 50));
  assert.equal(Math.max(...ring.map(([x]) => x)), 94.5);
  patch.addPours[1].polygonMm = [...ring, ring[0]];
  const calls = [];
  const eda = {
    ...canvas,
    pcb_MathPolygon: { createPolygon: async src => ({ src }) },
    pcb_PrimitivePour: {
      create: async (net, layer, { src }, ...args) => {
        assert.equal(net, 'GND');
        assert.deepEqual(src.slice(-2), src.slice(0, 2));
        assert.equal(src.length, 2 + 35 * 3 + 2);
        assert.equal(args.at(-1), false);
        calls.push(layer);
        return { primitiveId: 'pour-' + layer };
      },
      rebuildAllCopperRegions: async () => calls.push('rebuild'),
    },
  };
  await applyPatch(eda, { patch });
  assert.deepEqual(calls, [1, 2, 'rebuild']);
  const square = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => ({ xNm: x * 1e6, yNm: y * 1e6 }));
  assert.throws(() => insetBoardOutlineNm(square, 600000), /板框/);
  assert.throws(() => insetBoardOutlineNm([square[0], square[2], square[1], square[3]], 100000), /板框/);
  const circle = Array.from({ length: 64 }, (_, i) => ({
    xNm: Math.round(10e6 * Math.cos(i * Math.PI / 32)),
    yNm: Math.round(10e6 * Math.sin(i * Math.PI / 32)),
  }));
  const offset = insetBoardOutlineNm(circle, 500000);
  assert.ok(offset.every(({ xNm, yNm }) => Math.abs(Math.hypot(xNm, yNm) - (10e6 - 5e5 / Math.cos(Math.PI / 64))) < 2));
});

test('repacking a legacy auto-route defers the entire affected net and leaves script vias alone', () => {
  function inherit(localCopperSource, diameterMm = 0.45, holeMm = 0.25) {
    const variant = {
      localCopperSource, variantId: 'v', partsRel: [], ports: [],
      collisionRects: [{ minX: -2, minY: -2, maxX: 2, maxY: 2 }],
      localTracks: [
        { net: 'CLK_A', layer: 1, widthMm: 0.2, pointsMm: [[0, 0], [1, 0]] },
        { net: 'CLK_B', layer: 1, widthMm: 0.2, pointsMm: [[0, 2], [1, 2]] },
      ],
      localVias: [{ net: 'CLK_A', xMm: 1, yMm: 0, diameterMm, holeMm }],
    };
    const placed = transformBlockVariant({ blockId: 'ring' }, variant, 40, -40, 0);
    return filterSafeInheritedCopper({ scene, placedBlocks: [placed], boardBoundsNm: scene.board });
  }
  const legacy = inherit('preview_route');
  assert.deepEqual(legacy.placedBlocks[0].localTracksWorld.map(t => t.net), ['CLK_B']);
  assert.equal(legacy.summary.totalVias, 0);
  assert.match(legacy.summary.droppedNets[0].reason, /0\.45\/0\.25/);
  assert.equal(inherit('script').summary.totalVias, 1);
  assert.equal(inherit('preview_route', 0.6, 0.3).summary.totalVias, 1);
});

test('vias precede both S73 track endpoints, with no geometry extension and atomic rollback', async () => {
  const calls = [];
  const eda = {
    ...canvas,
    pcb_Document: {
      beginCommandGroup: async () => ({ groupId: 'g' }),
      commitCommandGroup: async () => { calls.push('commit'); return true; },
      rollbackCommandGroup: async () => { calls.push('rollback'); return true; },
    },
    pcb_PrimitiveVia: { create: async (...args) => { calls.push(args); return 'via'; } },
    pcb_PrimitiveLine: { create: async (...args) => { calls.push(args); return 'line' + args[1]; } },
  };
  const mm = mil => mil * 0.0254;
  const center = [mm(1808), mm(-3412)];
  const { holeNm, diameterNm } = DEFAULT_VIA_SPEC_NM;
  const patch = {
    addVias: [{ net: cc1.net, xMm: center[0], yMm: center[1], holeMm: holeNm / 1e6, diameterMm: diameterNm / 1e6 }],
    addTracks: [
      { net: cc1.net, layer: 1, widthMm: 0.2, pointsMm: [[mm(1838.48), mm(-3442.48)], center] },
      { net: cc1.net, layer: 2, widthMm: 0.2, pointsMm: [center, [mm(1813.906), mm(-3412)]] },
    ],
  };
  await applyPatch(eda, { patch });
  assert.deepEqual(calls[0], ['USB_CC1', 1808, -3412, 11.811, 23.622]);
  assert.deepEqual(calls[1].slice(4, 6), calls[0].slice(1, 3));
  assert.deepEqual(calls[2].slice(2, 4), calls[0].slice(1, 3));
  assert.equal(calls[3], 'commit');
  eda.pcb_PrimitiveLine.create = async () => undefined;
  await assert.rejects(applyPatch(eda, { patch }), /已整组回滚/);
  assert.equal(calls.at(-1), 'rollback');
});

test('oversized Agent replies keep all net counts and DRC totals after YAML offload', async t => {
  const loader = register({ namespace: 'pcb-review-regressions' });
  t.after(() => loader.unregister());
  const { maybeOffloadToolText } = await loader.import('../../agent-assets/extensions/eda-tools/offload.ts', import.meta.url);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-offload-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const nets = Array.from({ length: 119 }, (_, i) => ({ net: 'SENSOR_CH_' + i, payload: 'x'.repeat(180) }));
  const res = await applyNativeOps(native(async () => [...nets, { net: 'VCC_5V' }]), { action: 'ratlines' });
  const offload = data => JSON.parse(maybeOffloadToolText({
    toolName: 'eda_pcb_patch', text: JSON.stringify(data), cwd, sessionId: 'review', thresholdBytes: 2048,
  }).replacementText);
  const slim = offload(res);
  assert.equal(slim.byNet.VCC_5V, 1);
  assert.equal(slim.unroutedCount, 120);
  assert.equal(slim.complete, true);
  assert.ok(slim._offloaded.path);
  const drc = await applyNativeOps(native(null, drc41), { action: 'detailed_drc' });
  const summary = offload({ ...drc, groups: [{ text: 'g'.repeat(20000) }] });
  assert.equal(summary.totalCount, 100);
  assert.equal(summary.passed, false);
  assert.equal(summary.byType['Via Size'], 24);
});

test('813 operations allow a longer canvas invoke, missing acknowledgments cannot create a success', async () => {
  let timeout, response = { ok: true };
  const patchService = createPcbPatchService({
    async callCliCommand(name, input, timeoutMs) {
      if (name === 'session.list') return [{ sessionId: 'mock', status: 'alive', headless: false }];
      if (input.args.ignoreSelection) return { scene, stamp: 's1' };
      assert.equal(input.timeout, timeoutMs);
      timeout = timeoutMs;
      return response;
    },
  }, fn => fn());
  const patch = { deleteTrackIds: Array.from({ length: 813 }, (_, i) => 'line' + i) };
  const result = await patchService.applyPatch({ patch, recordUndo: false });
  assert.equal(result.ok, true);
  assert.equal(result.validation.summary.totalOps, 813);
  assert.ok(timeout >= 120000 && timeout <= 240000);
  response = undefined;
  await assert.rejects(patchService.applyPatch({ patch }), /回执异常/);
});

test('concurrent apply and unconfirmed timeout cannot replay the same staged patch', async t => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-once-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workspaceDir, '.eda-agent'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, '.eda-agent/pcb-brief.yaml'), [
    'schema_version: pcb-brief/v1', 'source: agent_contract', 'project_name: regression',
    'modules: []', 'nets:', '  - name: GND', '    signal_class: power_gnd', '    priority: normal',
  ].join('\n'));
  let writes = 0;
  const service = createBlockFirstService({ patchService: {
    ...createPcbPatchService(null, fn => fn()),
    captureLiveScene: async () => ({ scene }),
    applyPatch: async () => {
      writes++;
      if (writes === 1) return { ok: true, checkpointId: 'done' };
      throw new Error('EasyEDA CLI MCP timeout');
    },
  } });
  const stage = async () => ({ workspaceDir, staged_id: (await stagePour(service, workspaceDir)).staged_id });
  const first = await stage();
  const pending = service.applyStagedPatch(first);
  assert.equal((await service.applyStagedPatch(first)).status, 'applying');
  assert.equal((await pending).ok, true);
  assert.equal((await service.applyStagedPatch(first)).ok, false);
  assert.equal(writes, 1);
  const second = await stage();
  await assert.rejects(service.applyStagedPatch(second), /未确认/);
  assert.equal((await service.applyStagedPatch(second)).status, 'unconfirmed');
  assert.equal(writes, 2);
});

test('EasyEDA Pro native M_y bottom mirror matches live board 0/90/180/270 pads and 2D SOT-23 round-trip', () => {
  const mm = v => Math.round(v * 1e6);
  const makeTwoPin = (ref, halfSpanMm, net1, net2) => ({
    id: 'id_' + ref, ref, layer: 1, rotation: 0, fixed: false, addIntoBom: true,
    xNm: 0, yNm: 0,
    bounds: { minXNm: mm(-halfSpanMm - 0.4), minYNm: mm(-0.6), maxXNm: mm(halfSpanMm + 0.4), maxYNm: mm(0.6) },
    frame: { minXNm: mm(-halfSpanMm - 0.4), minYNm: mm(-0.6), maxXNm: mm(halfSpanMm + 0.4), maxYNm: mm(0.6) },
    pins: [
      { id: ref + '_1', number: '1', net: net1, layer: 1, xNm: mm(-halfSpanMm), yNm: 0,
        bounds: { minXNm: mm(-halfSpanMm - 0.3), minYNm: mm(-0.4), maxXNm: mm(-halfSpanMm + 0.3), maxYNm: mm(0.4) } },
      { id: ref + '_2', number: '2', net: net2, layer: 1, xNm: mm(halfSpanMm), yNm: 0,
        bounds: { minXNm: mm(halfSpanMm - 0.3), minYNm: mm(-0.4), maxXNm: mm(halfSpanMm + 0.3), maxYNm: mm(0.4) } },
    ],
  });
  // Exact live v4.1 EasyEDA Pro measurements from S57 (C5=0°, R9=90°, C6=180°, C7=270° on Layer 2)
  const cases = [
    { part: makeTwoPin('C5', 0.7, 'MV_K1_NODE', 'MV_B2_NODE'), rot: 0, p1: [-0.7, 0], p2: [0.7, 0] },
    { part: makeTwoPin('R9', 0.433, 'SEED_BASE_NODE', 'GND'), rot: 90, p1: [0, -0.433], p2: [0, 0.433] },
    { part: makeTwoPin('C6', 0.7, 'MV_K2_NODE', 'MV_B1_NODE'), rot: 180, p1: [0.7, 0], p2: [-0.7, 0] },
    { part: makeTwoPin('C7', 1.0, 'VCC_5V', 'SEED_BASE_NODE'), rot: 270, p1: [0, 1.0], p2: [0, -1.0] },
  ];
  for (const tc of cases) {
    const moved = pose(tc.part, { dxNm: 0, dyNm: 0, ...(tc.rot ? { turn: tc.rot } : {}), layer: 2 });
    assert.equal(moved.layer, 2);
    assert.equal(moved.rotation, tc.rot);
    assert.ok(Math.abs(moved.pins[0].xNm / 1e6 - tc.p1[0]) < 1e-4, `${tc.part.ref} pin1 x`);
    assert.ok(Math.abs(moved.pins[0].yNm / 1e6 - tc.p1[1]) < 1e-4, `${tc.part.ref} pin1 y`);
    assert.ok(Math.abs(moved.pins[1].xNm / 1e6 - tc.p2[0]) < 1e-4, `${tc.part.ref} pin2 x`);
    assert.ok(Math.abs(moved.pins[1].yNm / 1e6 - tc.p2[1]) < 1e-4, `${tc.part.ref} pin2 y`);
    const obb1 = transformPartSubObbMm(tc.part, tc.part.pins[0].bounds, 10, -20, tc.rot, 2);
    assert.ok(Math.abs(obb1.cx - (10 + tc.p1[0])) < 1e-4 && Math.abs(obb1.cy - (-20 + tc.p1[1])) < 1e-4);
    const obb2 = transformPartSubObbMm(tc.part, tc.part.pins[1].bounds, 10, -20, tc.rot, 2);
    assert.ok(Math.abs(obb2.cx - (10 + tc.p2[0])) < 1e-4 && Math.abs(obb2.cy - (-20 + tc.p2[1])) < 1e-4);
    const extPeer = makeTwoPin('U_EXT', 1.0, tc.part.pins[0].net, tc.part.pins[1].net);
    const bv = buildModuleBlockVariantFromPoses({
      scene: { ...scene, parts: [tc.part, extPeer] },
      variantId: 'v_' + tc.part.ref,
      label: tc.part.ref,
      poses: [{ ref: tc.part.ref, xMm: 0, yMm: 0, rotationDeg: tc.rot, layer: 2 }],
      preserveOrigin: true,
    });
    const p1Port = bv.ports.find(p => p.net === tc.part.pins[0].net);
    assert.ok(p1Port && Math.abs(p1Port.localXMm - tc.p1[0]) < 1e-3 && Math.abs(p1Port.localYMm - tc.p1[1]) < 1e-3,
      `moduleBlock port for ${tc.part.ref}: ${JSON.stringify(p1Port)}`);
  }

  // 2D asymmetric SOT-23: pin1(-0.95,-1.0), pin2(+0.95,-1.0), pin3(0,+1.0)
  const sot = {
    id: 'q1', ref: 'Q1', layer: 1, rotation: 0, fixed: false, addIntoBom: true,
    xNm: 0, yNm: 0,
    bounds: { minXNm: mm(-1.5), minYNm: mm(-1.4), maxXNm: mm(1.5), maxYNm: mm(1.4) },
    frame: { minXNm: mm(-1.5), minYNm: mm(-1.4), maxXNm: mm(1.5), maxYNm: mm(1.4) },
    pins: [
      { id: 'p1', number: '1', net: 'B', layer: 1, xNm: mm(-0.95), yNm: mm(-1.0),
        bounds: { minXNm: mm(-1.2), minYNm: mm(-1.3), maxXNm: mm(-0.7), maxYNm: mm(-0.7) } },
      { id: 'p2', number: '2', net: 'E', layer: 1, xNm: mm(0.95), yNm: mm(-1.0),
        bounds: { minXNm: mm(0.7), minYNm: mm(-1.3), maxXNm: mm(1.2), maxYNm: mm(-0.7) } },
      { id: 'p3', number: '3', net: 'C', layer: 1, xNm: 0, yNm: mm(1.0),
        bounds: { minXNm: mm(-0.25), minYNm: mm(0.7), maxXNm: mm(0.25), maxYNm: mm(1.3) } },
    ],
  };
  // Bottom rot=0° applies M_y: y flips (-1 -> +1, +1 -> -1), x stays same
  const sotBot0 = pose(sot, { dxNm: 0, dyNm: 0, layer: 2 });
  assert.deepEqual(sotBot0.pins.map(p => [p.xNm / 1e6, p.yNm / 1e6]), [[-0.95, 1.0], [0.95, 1.0], [0, -1.0]]);
  // Flipping back to Top rot=0° restores exact original coordinates
  const sotBack = pose(sotBot0, { dxNm: 0, dyNm: 0, layer: 1 });
  assert.deepEqual(sotBack.pins.map(p => [p.xNm / 1e6, p.yNm / 1e6]), [[-0.95, -1.0], [0.95, -1.0], [0, 1.0]]);
  // computeMovedPartBoundsNm agrees with pose on Bottom rot=90°
  const sotBot90 = pose(sot, { dxNm: 0, dyNm: 0, turn: 90, layer: 2 });
  const moved90 = computeMovedPartBoundsNm(sot, 0, 0, 90, 2);
  assert.deepEqual(moved90.bounds, sotBot90.bounds);
});

test('Macro EasyEDA(M_y) <-> Model(M_x) 180-deg boundary adapter round-trips U25 and all 8 poses at 0.000 mm', () => {
  // Exact golden check from E:\oxme jlc_macro_boardflow_v2.pt.gz U25 (rot_jlc=0°, layer=2 -> poseToken=6)
  assert.equal(quantizePoseToken(0, true), 6);
  assert.equal(poseTokenToEdaRotationDeg(6), 0);
  // Model canonical forward A_z = R(k*90°) * M_x^b
  const modelForward = (lx, ly, z) => {
    const kx = (z & 4) ? -lx : lx;
    const ky = ly;
    const k = z & 3;
    if (k === 0) return [kx, ky];
    if (k === 1) return [-ky, kx];
    if (k === 2) return [-kx, -ky];
    return [ky, -kx];
  };
  // EasyEDA native forward A_EDA = R(rot) * M_y^b
  const edaForward = (lx, ly, rot, isBottom) => {
    const my = isBottom ? -ly : ly;
    const rad = (rot * Math.PI) / 180;
    return [lx * Math.cos(rad) - my * Math.sin(rad), lx * Math.sin(rad) + my * Math.cos(rad)];
  };
  for (const isBottom of [false, true]) {
    for (const edaRot of [0, 90, 180, 270]) {
      const z = quantizePoseToken(edaRot, isBottom);
      assert.equal(poseTokenToEdaRotationDeg(z), edaRot);
      const [wx, wy] = edaForward(2.3, -1.7, edaRot, isBottom);
      const [lx, ly] = invContinuousPose(wx, wy, edaRot, isBottom);
      assert.ok(Math.hypot(lx - 2.3, ly - (-1.7)) < 1e-9, `invContinuousPose failed for rot=${edaRot} bot=${isBottom}`);
      const [mx, my] = modelForward(lx, ly, z);
      assert.ok(Math.hypot(mx - wx, my - wy) < 1e-9, `modelForward mismatch for rot=${edaRot} bot=${isBottom} z=${z}`);
    }
  }
});

test('ratlines handles non-status status objects and sub-0.001-mil float-jitter zero-length ratlines', async () => {
  let started = false;
  const jitter = { net: 'CLK_A', start: { x: 1808, y: -3412 }, end: { x: 1808.0000000002, y: -3412 }, length: 2e-10 };
  const eda = native(async () => [jitter]);
  eda.pcb_Document.getCalculatingRatlineStatus = async () => ({ calculating: false });
  eda.pcb_Document.startCalculatingRatline = async () => { started = true; return true; };
  const res = await applyNativeOps(eda, { action: 'ratlines' });
  assert.equal(started, true);
  assert.equal(res.zeroLengthCount, 1);
  assert.deepEqual(res.zeroLengthByNet, { CLK_A: 1 });
});
