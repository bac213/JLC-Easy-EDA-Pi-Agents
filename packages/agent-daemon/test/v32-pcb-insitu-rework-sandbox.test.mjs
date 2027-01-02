import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildPatchSemanticDiff,
  createBlockFirstService,
} from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import {
  buildJointReroutePatchFromScene,
  buildRegionReworkPatchFromScene,
  runCongestionProbeOnScene,
} from '../dist/pcb/regionRework.js';
import { getRustCoreStatus } from '../dist/pcb/rustCoreBridge.js';

const tmpDirs = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const mm = (v) => Math.round(v * 1e6);

function makePart(ref, xMm, yMm, wMm, hMm, pins, opts = {}) {
  const layer = opts.layer ?? 1;
  return {
    id: `part_${ref}`,
    ref,
    name: opts.name ?? ref,
    layer,
    rotation: opts.rotation ?? 0,
    xNm: mm(xMm),
    yNm: mm(yMm),
    fixed: Boolean(opts.fixed),
    addIntoBom: opts.addIntoBom ?? true,
    frame: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
    pins: pins.map((p) => ({
      id: `${ref}.${p.num}`,
      number: p.num,
      net: p.net,
      layer: p.layer ?? layer,
      xNm: mm(xMm + p.dx),
      yNm: mm(yMm + p.dy),
      bounds: {
        minXNm: mm(xMm + p.dx - (p.w ?? 0.5) / 2),
        maxXNm: mm(xMm + p.dx + (p.w ?? 0.5) / 2),
        minYNm: mm(yMm + p.dy - (p.h ?? 0.5) / 2),
        maxYNm: mm(yMm + p.dy + (p.h ?? 0.5) / 2),
      },
    })),
  };
}

function makeTrack(id, net, layer, widthMm, x1Mm, y1Mm, x2Mm, y2Mm) {
  return {
    id,
    net,
    layer,
    widthNm: mm(widthMm),
    a: { xNm: mm(x1Mm), yNm: mm(y1Mm) },
    b: { xNm: mm(x2Mm), yNm: mm(y2Mm) },
  };
}

function makeViaObstacle(id, net, xMm, yMm, diamMm = 0.6) {
  const r = diamMm / 2;
  return {
    id,
    type: 'Via',
    net,
    layer: 12,
    bounds: {
      minXNm: mm(xMm - r),
      maxXNm: mm(xMm + r),
      minYNm: mm(yMm - r),
      maxYNm: mm(yMm + r),
    },
  };
}

const rustAvailable = getRustCoreStatus().available;

describe('v32: In-Situ PCB Rework Sandbox, SoftKeepout Escape Guards & Joint Reroute', () => {
  test('1. validatePcbPatchOffline rejects moving a part onto undeleted foreign tracks/vias and accepts when ripped in same patch', () => {
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      parts: [
        makePart('C11', 10, 10, 1.6, 0.8, [
          { num: '1', net: 'VSYS_3V0', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [makeTrack('tr_foreign', 'BUZZ_PWM', 1, 0.2, 16, 8, 16, 18)],
      obstacles: [makeViaObstacle('via_old', 'NFC_LPD', 22, 12, 0.6)],
    };

    // Moving C11 so pad 1 lands squarely on undeleted foreign track BUZZ_PWM -> MUST fail
    const hitTrack = validatePcbPatchOffline(scene, {
      moveParts: [{ ref: 'C11', xMm: 16.5, yMm: 12 }],
    });
    expect(hitTrack.ok).toBe(false);
    expect(hitTrack.errors.some((e) => e.includes('未删除的异网导线'))).toBe(true);

    // Moving C11 so pad 1 lands squarely on undeleted existing via -> MUST fail
    const hitVia = validatePcbPatchOffline(scene, {
      moveParts: [{ ref: 'C11', xMm: 22.5, yMm: 12 }],
    });
    expect(hitVia.ok).toBe(false);
    expect(hitVia.errors.some((e) => e.includes('未删除的既有过孔'))).toBe(true);

    // Deleting the conflicting track in the SAME atomic patch -> MUST pass
    const rippedMove = validatePcbPatchOffline(scene, {
      deleteTrackIds: ['tr_foreign'],
      moveParts: [{ ref: 'C11', xMm: 16.5, yMm: 12 }],
    });
    expect(rippedMove.ok).toBe(true);
  });

  test('2. Rust SoftKeepout protects unrouted neighboring IC power pin & short decoupling ratline across separate batches', async () => {
    if (!rustAvailable) return;
    // Mirrors screenshot: U4 pins on left edge (10=VSYS_3V0, 11=NFC_FD, 12=VSYS_3V0) + C23 right across Pin 12.
    // Batch 1 routes NFC_FD ALONE (to a destination down-right), BEFORE VSYS_3V0 is routed!
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      parts: [
        makePart('U4', 20, 16, 4, 4, [
          { num: '10', net: 'VSYS_3V0', dx: -1.8, dy: 0.8, w: 0.4, h: 0.35 },
          { num: '11', net: 'NFC_FD', dx: -1.8, dy: 0.0, w: 0.4, h: 0.35 },
          { num: '12', net: 'VSYS_3V0', dx: -1.8, dy: -0.8, w: 0.4, h: 0.35 },
          { num: '1', net: 'GND', dx: 1.8, dy: 0.0, w: 0.4, h: 0.35 },
        ]),
        makePart('C23', 15.6, 15.2, 1.6, 0.8, [
          { num: '1', net: 'VSYS_3V0', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
        makePart('R_DST', 24, 10, 1.6, 0.8, [
          { num: '1', net: 'NFC_FD', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [],
      obstacles: [],
    };

    // Batch 1: route ONLY NFC_FD on single layer (Layer 1) with unrouted escape guards enabled!
    const batch1 = await buildRoute3DPatchFromScene(scene, {
      nets: ['NFC_FD'],
      layers: [1, 2],
      track_width_mm: 0.15,
      clearance_mm: 0.15,
      allow_vias: true,
    });
    expect(batch1.unresolved.length).toBe(0);
    expect(batch1.unroutedGuardHintCount).toBeGreaterThan(0);

    // Apply Batch 1 tracks/vias into scene, then run Batch 2 for VSYS_3V0 -> MUST route cleanly (0 unresolved!)
    const sceneAfterBatch1 = {
      ...scene,
      tracks: (batch1.patch.addTracks ?? []).flatMap((tr, ti) =>
        tr.pointsMm.slice(1).map((pt, si) =>
          makeTrack(
            `b1_${ti}_${si}`,
            tr.net,
            tr.layer,
            tr.widthMm,
            tr.pointsMm[si][0],
            tr.pointsMm[si][1],
            pt[0],
            pt[1],
          ),
        ),
      ),
      obstacles: (batch1.patch.addVias ?? []).map((v, vi) =>
        makeViaObstacle(`v1_${vi}`, v.net, v.xMm, v.yMm, v.diameterMm),
      ),
    };
    const batch2 = await buildRoute3DPatchFromScene(sceneAfterBatch1, {
      nets: ['VSYS_3V0'],
      layers: [1, 2],
      net_widths_mm: { VSYS_3V0: 0.25 },
      allow_vias: true,
    });
    expect(batch2.unresolved.length).toBe(0);
    expect(batch2.routedSegments).toBeGreaterThan(0);
  });

  test('3. place.rework_region clips blocking pass-through & sealing tracks, preserves exterior stubs, spreads parts, and solves deadlock with valid PNG', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v32-rework-');
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(50), minYNm: mm(0), maxYNm: mm(40) },
      parts: [
        // Frozen exterior anchor on the left (J3)
        makePart(
          'J3',
          6,
          20,
          3,
          6,
          [
            { num: '1', net: 'RF24_EN', dx: 1.0, dy: 0, w: 0.8, h: 0.8 },
            { num: '2', net: 'PASS_BUS', dx: 1.0, dy: 2.0, w: 0.8, h: 0.8 },
          ],
          { fixed: true },
        ),
        // Frozen exterior destination on the right (J4) for pass-through bus + BUZZ_PWM_N
        makePart(
          'J4',
          44,
          20,
          3,
          8,
          [
            { num: '1', net: 'BUZZ_PWM_N', dx: -1.0, dy: 2.0, w: 0.8, h: 0.8 },
            { num: '2', net: 'PASS_BUS', dx: -1.0, dy: 0.0, w: 0.8, h: 0.8 },
          ],
          { fixed: true },
        ),
        // Main IC U1 in the center
        makePart('U1', 24, 20, 4, 4, [
          { num: '14', net: 'BUZZ_PWM_N', dx: -0.8, dy: 1.8, w: 0.4, h: 0.5 },
          { num: '13', net: 'RF24_EN', dx: 0.0, dy: 1.8, w: 0.4, h: 0.5 },
          { num: '12', net: 'SIG_A', dx: 0.8, dy: 1.8, w: 0.4, h: 0.5 },
          { num: '1', net: 'GND', dx: 0.0, dy: -1.8, w: 0.4, h: 0.5 },
        ]),
        // C11 jammed tightly right above U1 pins (0.3mm away)
        makePart('C11', 24.8, 22.8, 1.6, 0.8, [
          { num: '1', net: 'SIG_A', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [
        // Pre-routed BUZZ_PWM_N cuts straight across the top of Pin 13 (RF24_EN) and goes out to J4!
        makeTrack('tr_buzz_1', 'BUZZ_PWM_N', 1, 0.2, 23.2, 21.8, 23.2, 22.3),
        makeTrack('tr_buzz_2', 'BUZZ_PWM_N', 1, 0.2, 23.2, 22.3, 43.0, 22.0),
        // Pre-routed PASS_BUS runs horizontally right across the rework region between J3 and J4!
        makeTrack('tr_pass_1', 'PASS_BUS', 2, 0.2, 7.0, 22.0, 43.0, 20.0),
      ],
      obstacles: [],
    };

    const rework = await buildRegionReworkPatchFromScene(
      scene,
      {
        anchor_ref: 'U1',
        refs: ['U1', 'C11'],
        ripup_mode: 'region_clip',
        auto_spread_from_anchor_mm: 1.6,
        auto_legalize: true,
        layers: [1, 2],
      },
      { workspaceDir: ws, lockedRefs: ['J3', 'J4'] },
    );

    expect(rework.ok).toBe(true);
    expect(rework.triageStatus).toBe('solved');
    expect(rework.afterUnresolved).toBe(0);
    expect(rework.rippedTracks).toBeGreaterThanOrEqual(2);
    expect(rework.preservedExteriorStubs).toBeGreaterThanOrEqual(1);
    expect(rework.boundaryAnchors).toBeGreaterThanOrEqual(1);
    expect(rework.movedParts.some((m) => m.ref === 'C11')).toBe(true);
    expect((rework.patch.deleteTrackIds ?? []).length).toBeGreaterThanOrEqual(2);
    expect((rework.patch.addTracks ?? []).length).toBeGreaterThan(0);

    // Also test full service integration + PNG preview + RBAC scope guard + apply_staged_id
    const svc = createBlockFirstService({
      toolStore: new PcbToolLibraryStore(path.join(ws, 'tool-library.db')),
      patchService: {
        resolveLockedRefs: () => new Set(['J3', 'J4']),
        captureLiveScene: async () => ({ scene }),
        applyPatch: async ({ patch }) => ({
          ok: true,
          dryRun: false,
          checkpointId: 'ckpt_v32',
          validation: { ok: true, errors: [], warnings: [], summary: { totalOps: 1 } },
          canvasResult: { movedParts: patch.moveParts?.length ?? 0 },
        }),
      },
    });
    try {
      // pcb_layout within boundReworkRefs succeeds in sandbox (apply=false) and produces staged_id + valid PNG
      const layoutRun = await svc.runTool({
        mode: 'tool',
        tool_id: 'place.rework_region',
        params: {
          anchor_ref: 'U1',
          refs: ['U1', 'C11'],
          ripup_mode: 'region_clip',
          auto_spread_from_anchor_mm: 1.6,
          auto_legalize: true,
        },
        apply: false,
        callerRole: 'pcb_layout',
        boundModuleId: 'rework_U1',
        boundReworkRefs: ['U1', 'C11'],
        workspaceDir: ws,
        sceneOverride: scene,
      });
      expect(layoutRun.ok).toBe(true);
      expect(typeof layoutRun.staged_id).toBe('string');
      expect(typeof layoutRun.preview_png_base64).toBe('string');
      const pngBytes = Buffer.from(layoutRun.preview_png_base64, 'base64');
      expect(pngBytes.subarray(0, 4).toString('hex')).toBe('89504e47');

      // pcb_layout attempting to move out-of-scope J4 -> MUST throw scope violation
      await expect(
        svc.runTool({
          mode: 'tool',
          tool_id: 'place.rework_region',
          params: { moves: [{ ref: 'J4', dx_mm: -1 }] },
          apply: false,
          callerRole: 'pcb_layout',
          boundModuleId: 'rework_U1',
          boundReworkRefs: ['U1', 'C11'],
          workspaceDir: ws,
          sceneOverride: scene,
        }),
      ).rejects.toThrow(/作用域隔离拦截/);

      // pcb_layout attempting apply_staged_id -> MUST throw permission violation
      await expect(
        svc.runTool({
          mode: 'tool',
          tool_id: 'place.rework_region',
          params: { apply_staged_id: layoutRun.staged_id },
          apply: false,
          callerRole: 'pcb_layout',
          boundModuleId: 'rework_U1',
          boundReworkRefs: ['U1', 'C11'],
          workspaceDir: ws,
          sceneOverride: scene,
        }),
      ).rejects.toThrow(/权限拦截/);

      // pcb_floorplan lands staged_id atomically when live scene stamp matches
      const landed = await svc.runTool({
        mode: 'tool',
        tool_id: 'place.rework_region',
        params: { apply_staged_id: layoutRun.staged_id },
        apply: true,
        callerRole: 'pcb_floorplan',
        workspaceDir: ws,
        sceneOverride: scene,
      });
      expect(landed.ok).toBe(true);
      expect(landed.applied).toBe(true);
      expect(landed.checkpoint_id).toBe('ckpt_v32');
      expect(landed.semantic_diff).toBeDefined();
      expect(landed.semantic_diff.moved_refs).toContain('C11');
      expect(landed.semantic_diff.deleted_tracks).toBeGreaterThanOrEqual(2);
      expect(landed.semantic_diff.added_tracks).toBeGreaterThan(0);
      expect(landed.semantic_diff.unrouted_non_gnd).toBeDefined();
      expect(landed.semantic_diff.unrouted_non_gnd.after).toBe(0);
      expect(landed.semantic_diff.unrouted_non_gnd.delta).toBeLessThan(0);
      expect(typeof landed.semantic_diff.summary).toBe('string');
      expect(landed.semantic_diff.summary).toContain('unrouted_non_gnd');
      // Dry-run sandbox staging (apply=false) must NOT emit live post-action semantic_diff
      expect(layoutRun.semantic_diff).toBeUndefined();

      // If live scene drifted (extra track added), apply_staged_id rejects stale stamp!
      const driftedScene = {
        ...scene,
        tracks: [...scene.tracks, makeTrack('tr_drift', 'OTHER', 1, 0.15, 2, 2, 4, 2)],
      };
      await expect(
        svc.runTool({
          mode: 'tool',
          tool_id: 'place.rework_region',
          params: { apply_staged_id: layoutRun.staged_id },
          apply: true,
          callerRole: 'pcb_floorplan',
          workspaceDir: ws,
          sceneOverride: driftedScene,
        }),
      ).rejects.toThrow(/实板状态已漂移/);
    } finally {
      svc.toolStore.close();
    }
  });

  test('4. route.joint_reroute automatically rips blocking net and resolves single-layer deadlock with zero regression, and analyze.congestion_probe runs dry-run cleanly', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v32-joint-');
    // Single-layer (L1, no vias): BLOCKER_A cuts right across TARGET_B's pins in a boxed wall,
    // sealing TARGET_B completely on Layer 1. Ripping BLOCKER_A & routing jointly frees both!
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      parts: [
        makePart('P1', 10, 15, 2, 2, [{ num: '1', net: 'TARGET_B', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('P2', 26, 15, 2, 2, [{ num: '1', net: 'TARGET_B', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('Q1', 18, 8, 2, 2, [{ num: '1', net: 'BLOCKER_A', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('Q2', 18, 22, 2, 2, [{ num: '1', net: 'BLOCKER_A', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
      ],
      tracks: [
        // Pre-routed BLOCKER_A runs straight around P1 forming a closed-off U-wall boxing P1 on Layer 1
        makeTrack('blk_1', 'BLOCKER_A', 1, 0.2, 18, 8, 13, 8),
        makeTrack('blk_2', 'BLOCKER_A', 1, 0.2, 13, 8, 13, 22),
        makeTrack('blk_3', 'BLOCKER_A', 1, 0.2, 13, 22, 18, 22),
        makeTrack('blk_4', 'BLOCKER_A', 1, 0.2, 13, 8, 6, 8),
        makeTrack('blk_5', 'BLOCKER_A', 1, 0.2, 6, 8, 6, 22),
        makeTrack('blk_6', 'BLOCKER_A', 1, 0.2, 6, 22, 13, 22),
      ],
      obstacles: [],
    };

    // Confirm TARGET_B alone is completely deadlocked on Layer 1!
    const alone = await buildRoute3DPatchFromScene(scene, {
      nets: ['TARGET_B'],
      layers: [1],
      allow_vias: false,
    });
    expect(alone.unresolved.length).toBe(1);

    // route.joint_reroute automatically finds BLOCKER_A, rips it, and routes both cleanly with 0 regression!
    const jr = await buildJointReroutePatchFromScene(
      scene,
      {
        target_nets: ['TARGET_B'],
        layers: [1],
        allow_vias: false,
      },
      { workspaceDir: ws, lockedRefs: [] },
    );
    expect(jr.improved).toBe(true);
    expect(jr.rippedBlockingNets).toContain('BLOCKER_A');
    expect(jr.regressedBlockingNets.length).toBe(0);
    expect(jr.afterUnresolved).toBe(0);
    expect((jr.patch.deleteTrackIds ?? []).length).toBe(6);

    // analyze.congestion_probe runs cleanly on unrouted scene without mutating anything
    const unroutedScene = { ...scene, tracks: [] };
    const probe = await runCongestionProbeOnScene(
      unroutedScene,
      { layers: [1, 2] },
      { workspaceDir: ws, lockedRefs: [] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.degraded).toBe(false);
    expect(probe.probeMode).toBe(true);
    expect(probe.totalConnections).toBe(2);
    expect(probe.unresolvedCount).toBe(0);
    expect(probe.rescueState).toBe('verified_clean');
  });

  test('5. analyze.congestion_probe fast single-pass probe_mode runs on a 92x52mm partially routed 2-layer board without cascading retries', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v32-probe-fast-');
    // Synthetic 92x52mm partially routed 2-layer board with multi-pin IC, decoupling passives,
    // pre-routed buses, and an intentionally boxed-in single-layer-only corner to prove single-pass probe_mode
    // skips 14mm -> 28mm -> full -> alternate-pads retries (rustCalls === 1).
    const parts = [
      makePart(
        'J1',
        6,
        26,
        4,
        10,
        [
          { num: '1', net: 'VBUS_5V', dx: 1.5, dy: -3, w: 0.8, h: 0.8 },
          { num: '2', net: 'USB_DP', dx: 1.5, dy: -1, w: 0.8, h: 0.8 },
          { num: '3', net: 'USB_DM', dx: 1.5, dy: 1, w: 0.8, h: 0.8 },
          { num: '4', net: 'GND', dx: 1.5, dy: 3, w: 0.8, h: 0.8 },
        ],
        { fixed: true },
      ),
      makePart('U1', 46, 26, 8, 8, [
        { num: '1', net: 'VBUS_5V', dx: -3.6, dy: -2.4, w: 0.4, h: 0.4 },
        { num: '2', net: 'USB_DP', dx: -3.6, dy: -1.2, w: 0.4, h: 0.4 },
        { num: '3', net: 'USB_DM', dx: -3.6, dy: 0.0, w: 0.4, h: 0.4 },
        { num: '4', net: 'SPI_SCK', dx: -3.6, dy: 1.2, w: 0.4, h: 0.4 },
        { num: '5', net: 'SPI_MOSI', dx: -3.6, dy: 2.4, w: 0.4, h: 0.4 },
        { num: '6', net: 'I2C_SDA', dx: 3.6, dy: -2.4, w: 0.4, h: 0.4 },
        { num: '7', net: 'I2C_SCL', dx: 3.6, dy: -1.2, w: 0.4, h: 0.4 },
        { num: '8', net: 'UART_TX', dx: 3.6, dy: 0.0, w: 0.4, h: 0.4 },
        { num: '9', net: 'UART_RX', dx: 3.6, dy: 1.2, w: 0.4, h: 0.4 },
        { num: '10', net: 'GND', dx: 3.6, dy: 2.4, w: 0.4, h: 0.4 },
      ]),
      makePart('U2', 74, 26, 6, 6, [
        { num: '1', net: 'I2C_SDA', dx: -2.6, dy: -1.8, w: 0.5, h: 0.5 },
        { num: '2', net: 'I2C_SCL', dx: -2.6, dy: -0.6, w: 0.5, h: 0.5 },
        { num: '3', net: 'UART_TX', dx: -2.6, dy: 0.6, w: 0.5, h: 0.5 },
        { num: '4', net: 'UART_RX', dx: -2.6, dy: 1.8, w: 0.5, h: 0.5 },
        { num: '5', net: 'GND', dx: 2.6, dy: 0.0, w: 0.5, h: 0.5 },
      ]),
      makePart('U3', 24, 12, 5, 5, [
        { num: '1', net: 'SPI_SCK', dx: 2.1, dy: -1.0, w: 0.5, h: 0.5 },
        { num: '2', net: 'SPI_MOSI', dx: 2.1, dy: 1.0, w: 0.5, h: 0.5 },
        { num: '3', net: 'VBUS_5V', dx: -2.1, dy: 0.0, w: 0.5, h: 0.5 },
        { num: '4', net: 'GND', dx: 0.0, dy: -2.1, w: 0.5, h: 0.5 },
      ]),
      // Multi-pad passive bank so alternateConnections would normally exist on VBUS_5V
      makePart('C1', 38, 18, 1.6, 0.8, [
        { num: '1', net: 'VBUS_5V', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
      ]),
      makePart('C2', 41, 33, 1.6, 0.8, [
        { num: '1', net: 'VBUS_5V', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
      ]),
      // Extra localized cluster with an already-routed sealing ring around P_SEAL on L1
      makePart('P_SEAL', 60, 42, 1.6, 0.8, [
        { num: '1', net: 'SEALED_SIG', dx: 0, dy: 0, w: 0.5, h: 0.5 },
      ]),
      makePart('P_DST', 82, 42, 1.6, 0.8, [
        { num: '1', net: 'SEALED_SIG', dx: 0, dy: 0, w: 0.5, h: 0.5 },
      ]),
    ];
    const tracks = [
      // Pre-routed USB_DP & USB_DM (partially routed board)
      makeTrack('tr_dp', 'USB_DP', 1, 0.2, 7.5, 25.0, 42.4, 24.8),
      makeTrack('tr_dm', 'USB_DM', 1, 0.2, 7.5, 27.0, 42.4, 26.0),
      // Pre-routed sealing wall around P_SEAL on L1
      makeTrack('tr_wall_1', 'WALL_NET', 1, 0.2, 58.5, 40.5, 61.5, 40.5),
      makeTrack('tr_wall_2', 'WALL_NET', 1, 0.2, 61.5, 40.5, 61.5, 43.5),
      makeTrack('tr_wall_3', 'WALL_NET', 1, 0.2, 61.5, 43.5, 58.5, 43.5),
      makeTrack('tr_wall_4', 'WALL_NET', 1, 0.2, 58.5, 43.5, 58.5, 40.5),
    ];
    const scene92x52 = {
      board: { minXNm: mm(0), maxXNm: mm(92), minYNm: mm(0), maxYNm: mm(52) },
      parts,
      tracks,
      obstacles: [],
    };

    // 1) Direct buildRoute3DPatchFromScene with probe_mode=true: single Rust pass, capped rounds <= 4, fast
    const t0 = Date.now();
    const fastRes = await buildRoute3DPatchFromScene(
      scene92x52,
      {
        nets: ['VBUS_5V', 'SPI_SCK', 'SPI_MOSI', 'I2C_SDA', 'I2C_SCL', 'UART_TX', 'UART_RX', 'SEALED_SIG'],
        layers: [1, 2],
        allow_vias: true,
        probe_mode: true,
        timeout_ms: 15_000,
      },
      ws,
    );
    const elapsedMs = Date.now() - t0;
    expect(fastRes.probeMode).toBe(true);
    expect(fastRes.skippedFallbackRetries).toBe(true);
    expect(fastRes.maxRoundsCap).toBe(4);
    expect(fastRes.rustCalls).toBe(1);
    expect(elapsedMs).toBeLessThan(15_000);

    // 2) Full analyze.congestion_probe via runCongestionProbeOnScene + service tool dispatch on 92x52mm board
    const probe = await runCongestionProbeOnScene(
      scene92x52,
      { layers: [1, 2], timeout_ms: 15_000 },
      { workspaceDir: ws, lockedRefs: ['J1'] },
    );
    expect(probe.ok).toBe(true);
    expect(probe.degraded).toBe(false);
    expect(probe.probeMode).toBe(true);
    expect(probe.totalConnections).toBeGreaterThan(0);
    expect(probe.durationMs).toBeLessThan(15_000);
    // Locked J1 must never appear in recommendedReworkRefs
    expect(probe.recommendedReworkRefs).not.toContain('J1');

    const svc = createBlockFirstService({
      toolStore: new PcbToolLibraryStore(path.join(ws, 'probe-tool-lib.db')),
      patchService: {
        resolveLockedRefs: () => new Set(['J1']),
        captureLiveScene: async () => ({ scene: scene92x52 }),
      },
    });
    try {
      const svcProbe = await svc.runTool({
        mode: 'tool',
        tool_id: 'analyze.congestion_probe',
        params: { layers: [1, 2], timeout_ms: 15_000 },
        workspaceDir: ws,
        sceneOverride: scene92x52,
      });
      expect(svcProbe.ok).toBe(true);
      expect(svcProbe.analysis?.degraded).toBe(false);
      expect(svcProbe.analysis?.probe_mode).toBe(true);
      expect(Array.isArray(svcProbe.analysis?.hotspots_mm)).toBe(true);
      expect(Array.isArray(svcProbe.analysis?.recommended_rework_refs)).toBe(true);
    } finally {
      svc.toolStore.close();
    }
  });

  test('6. analyze.congestion_probe gracefully degrades on Rust timeout/error without throwing and returns actionable hotspots, pad-sealing candidates & rework refs', async () => {
    const ws = makeTmp('eda-v32-probe-degrade-');
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(92), minYNm: mm(0), maxYNm: mm(52) },
      parts: [
        makePart(
          'J1',
          8,
          26,
          4,
          8,
          [
            { num: '1', net: 'SIG_A', dx: 1.5, dy: -1, w: 0.7, h: 0.7 },
            { num: '2', net: 'SIG_B', dx: 1.5, dy: 1, w: 0.7, h: 0.7 },
          ],
          { fixed: true },
        ),
        makePart('U4', 44, 26, 6, 6, [
          { num: '1', net: 'SIG_A', dx: -2.6, dy: -1.0, w: 0.4, h: 0.4 },
          { num: '2', net: 'SIG_B', dx: -2.6, dy: 0.0, w: 0.4, h: 0.4 },
          { num: '3', net: 'SIG_C', dx: -2.6, dy: 1.0, w: 0.4, h: 0.4 },
          { num: '4', net: 'GND', dx: 2.6, dy: 0.0, w: 0.4, h: 0.4 },
        ]),
        // Moveable decoupling caps tightly flanking U4's sealed left edge
        makePart('C11', 39.8, 25.0, 1.6, 0.8, [
          { num: '1', net: 'SIG_C', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
        makePart('R22', 40.0, 27.2, 1.6, 0.8, [
          { num: '1', net: 'OTHER_NET', dx: 0.5, dy: 0, w: 0.5, h: 0.6 },
          { num: '2', net: 'GND', dx: -0.5, dy: 0, w: 0.5, h: 0.6 },
        ]),
      ],
      tracks: [
        // Pre-routed BUZZ_PWM wall sealing U4 pins 1..3 on Layer 1
        makeTrack('tr_seal_1', 'BUZZ_PWM', 1, 0.2, 40.8, 24.0, 40.8, 28.0),
        makeTrack('tr_seal_2', 'NFC_CLK', 1, 0.2, 40.4, 24.2, 42.6, 24.2),
      ],
      obstacles: [makeViaObstacle('via_seal', 'BUZZ_PWM', 40.9, 26.0, 0.6)],
    };

    let receivedProbeParams = null;
    const timeoutProbe = await runCongestionProbeOnScene(
      scene,
      { layers: [1, 2], timeout_ms: 20_000 },
      {
        workspaceDir: ws,
        lockedRefs: ['J1'],
        probeRunner: async (_scene, params) => {
          receivedProbeParams = params;
          throw new Error('eda-core worker request timed out (20000 ms)');
        },
      },
    );

    // Verify runCongestionProbeOnScene forwarded probe_mode=true & max_rounds<=4
    expect(receivedProbeParams?.probe_mode).toBe(true);
    expect(receivedProbeParams?.skip_fallback_retries).toBe(true);
    expect(receivedProbeParams?.max_rounds).toBeLessThanOrEqual(4);

    // Verify graceful degradation returned valid actionable CongestionProbeResult without throwing
    expect(timeoutProbe.ok).toBe(true);
    expect(timeoutProbe.degraded).toBe(true);
    expect(timeoutProbe.degraded_reason).toContain('probe_timeout');
    expect(timeoutProbe.totalConnections).toBe(3);
    expect(timeoutProbe.unresolvedCount).toBe(3);
    expect(timeoutProbe.hotspotsMm.length).toBeGreaterThan(0);
    expect(timeoutProbe.hotspotsMm[0].max_x).toBeGreaterThan(timeoutProbe.hotspotsMm[0].min_x);
    // Hotspots stay localized (<= 20mm span on 92x52mm board), never a board-wide blob
    expect(timeoutProbe.hotspotsMm[0].max_x - timeoutProbe.hotspotsMm[0].min_x).toBeLessThanOrEqual(20);
    expect(timeoutProbe.hotspotsMm[0].max_y - timeoutProbe.hotspotsMm[0].min_y).toBeLessThanOrEqual(20);
    expect(timeoutProbe.padSealingCandidates.length).toBeGreaterThan(0);
    expect(
      timeoutProbe.padSealingCandidates.some(
        (c) => c.ref === 'U4' && c.blocking_nets.includes('BUZZ_PWM'),
      ),
    ).toBe(true);
    expect(timeoutProbe.recommendedReworkRefs.length).toBeGreaterThan(0);
    expect(timeoutProbe.recommendedReworkRefs).not.toContain('J1');
    expect(
      timeoutProbe.recommendedReworkRefs.some((r) => r === 'C11' || r === 'U4' || r === 'R22'),
    ).toBe(true);
    expect(timeoutProbe.recommendation).toContain('place.rework_region');

    // Also verify generic non-timeout worker error degrades cleanly without throwing
    const errorProbe = await runCongestionProbeOnScene(
      scene,
      { layers: [1, 2] },
      {
        workspaceDir: ws,
        lockedRefs: ['J1'],
        probeRunner: async () => {
          throw new Error('Rust eda-core-cli 二进制不可用');
        },
      },
    );
    expect(errorProbe.ok).toBe(true);
    expect(errorProbe.degraded).toBe(true);
    expect(errorProbe.degraded_reason).toContain('probe_error');
    expect(errorProbe.hotspotsMm.length).toBeGreaterThan(0);
    expect(errorProbe.recommendedReworkRefs.length).toBeGreaterThan(0);
  });

  test('7. Mutating PCB tool receipts emit compact bounded semantic_diff (route.rust_3d, route.joint_reroute, silk, and buildPatchSemanticDiff)', async () => {
    const ws = makeTmp('eda-v32-semdiff-');
    const scene = {
      board: { minXNm: mm(0), maxXNm: mm(40), minYNm: mm(0), maxYNm: mm(30) },
      parts: [
        makePart('P1', 10, 15, 2, 2, [{ num: '1', net: 'SIG_1', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('P2', 26, 15, 2, 2, [{ num: '1', net: 'SIG_1', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('Q1', 18, 8, 2, 2, [{ num: '1', net: 'SIG_2', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('Q2', 18, 22, 2, 2, [{ num: '1', net: 'SIG_2', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
      ],
      tracks: [makeTrack('tr_old_q', 'SIG_2', 1, 0.2, 18, 8, 18, 22)],
      obstacles: [],
    };

    // 1) Pure unit check of buildPatchSemanticDiff (including moved_refs truncation bound)
    const manyParts = Array.from({ length: 30 }, (_, i) => ({
      ref: `R${i + 1}`,
      xMm: 5 + i,
      yMm: 5,
    }));
    const boundedDiff = buildPatchSemanticDiff(scene, {
      moveParts: manyParts,
      addTracks: [{ net: 'SIG_1', layer: 1, widthMm: 0.2, pointsMm: [[10, 15], [18, 15], [26, 15]] }],
      deleteTrackIds: ['tr_old_q'],
      addVias: [{ net: 'SIG_1', xMm: 18, yMm: 15, holeMm: 0.3, diameterMm: 0.6 }],
      deleteViaIds: [],
    });
    expect(boundedDiff.moved_refs.length).toBe(24);
    expect(boundedDiff.moved_refs_total).toBe(30);
    expect(boundedDiff.added_tracks).toBe(2);
    expect(boundedDiff.deleted_tracks).toBe(1);
    expect(boundedDiff.added_vias).toBe(1);
    expect(boundedDiff.deleted_vias).toBe(0);
    // SIG_1 became routed (-1), SIG_2 was ripped (+1) => net 1 -> 1 (delta 0)
    expect(boundedDiff.unrouted_non_gnd).toEqual({ before: 1, after: 1, delta: 0 });
    expect(boundedDiff.summary).toContain('moved 30');
    expect(boundedDiff.summary).toContain('tracks +2/-1');
    expect(boundedDiff.summary).toContain('vias +1');

    // 2) End-to-end mutating recipes through BlockFirstService (`eda_pcb_tool_run`)
    let captureCount = 0;
    const svc = createBlockFirstService({
      toolStore: new PcbToolLibraryStore(path.join(ws, 'tool-library.db')),
      patchService: {
        resolveLockedRefs: () => new Set(),
        captureLiveScene: async () => {
          captureCount += 1;
          return { scene };
        },
        applyPatch: async ({ patch, options }) => {
          const val = validatePcbPatchOffline(scene, patch, options);
          return {
            ok: val.ok,
            dryRun: false,
            checkpointId: 'ckpt_sd_1',
            validation: val,
            canvasResult: { ok: val.ok },
          };
        },
      },
    });
    try {
      // a) Mutating `route.ripup_nets` (apply=true): deletes SIG_2 track, unrouted_non_gnd increases 1 -> 2 (+1)
      const ripReceipt = await svc.runTool({
        mode: 'tool',
        tool_id: 'route.ripup_nets',
        params: { nets: ['SIG_2'], allow_global_regression: true },
        apply: true,
        callerRole: 'pcb_floorplan',
        workspaceDir: ws,
        sceneOverride: scene,
      });
      expect(ripReceipt.ok).toBe(true);
      expect(ripReceipt.applied).toBe(true);
      expect(ripReceipt.semantic_diff).toBeDefined();
      expect(ripReceipt.semantic_diff.moved_refs).toEqual([]);
      expect(ripReceipt.semantic_diff.deleted_tracks).toBe(1);
      expect(ripReceipt.semantic_diff.added_tracks).toBe(0);
      expect(ripReceipt.semantic_diff.unrouted_non_gnd).toEqual({ before: 1, after: 2, delta: 1 });
      expect(ripReceipt.semantic_diff.summary).toContain('tracks -1');
      expect(ripReceipt.semantic_diff.summary).toContain('1->2 (+1)');
      // Zero extra heavy scene fetches when scene is already in memory!
      expect(captureCount).toBe(0);

      // b) Mutating `route.rust_3d` (apply=true): routes SIG_1, unrouted_non_gnd drops 1 -> 0 (-1)
      if (rustAvailable) {
        const routeReceipt = await svc.runTool({
          mode: 'tool',
          tool_id: 'route.rust_3d',
          params: { nets: ['SIG_1'], layers: [1, 2], allow_vias: true },
          apply: true,
          callerRole: 'pcb_floorplan',
          workspaceDir: ws,
          sceneOverride: scene,
        });
        expect(routeReceipt.ok).toBe(true);
        expect(routeReceipt.applied).toBe(true);
        expect(routeReceipt.semantic_diff).toBeDefined();
        expect(routeReceipt.semantic_diff.added_tracks).toBeGreaterThan(0);
        expect(routeReceipt.semantic_diff.deleted_tracks).toBe(0);
        expect(routeReceipt.semantic_diff.unrouted_non_gnd).toEqual({ before: 1, after: 0, delta: -1 });
        expect(routeReceipt.semantic_diff.summary).toContain('1->0 (-1)');
      }

      // c) Preserve `pcb_silkscreen` copper-immutability invariant (cannot apply copper route patch)
      const silkBlocked = await svc.runTool({
        mode: 'tool',
        tool_id: 'route.ripup_nets',
        params: { nets: ['SIG_2'] },
        apply: true,
        callerRole: 'pcb_silkscreen',
        workspaceDir: ws,
        sceneOverride: scene,
      });
      expect(silkBlocked.ok).toBe(false);
      expect(silkBlocked.applied).toBe(false);
      expect(silkBlocked.semantic_diff).toBeUndefined();

      // d) applyStagedPatch (pcb_review landing) also emits compact semantic_diff
      fs.mkdirSync(path.join(ws, '.eda-agent'), { recursive: true });
      fs.writeFileSync(
        path.join(ws, '.eda-agent', 'pcb-brief.yaml'),
        [
          'schema_version: pcb-brief/v1',
          'source: agent_contract',
          'project_name: semdiff-test',
          'pcb_id: PCB1',
          'modules:',
          '  - id: m1',
          '    name: m1',
          '    role: test',
          '    archetype: passive_array',
          '    refs: [P1, P2, Q1, Q2]',
          'nets:',
          '  - name: SIG_1',
          '    pins: [P1.1, P2.1]',
          '  - name: SIG_2',
          '    pins: [Q1.1, Q2.1]',
        ].join('\n'),
        'utf8',
      );
      const stagedRip = await svc.runTool({
        mode: 'tool',
        tool_id: 'route.ripup_nets',
        params: { nets: ['SIG_2'], allow_global_regression: true },
        apply: false,
        callerRole: 'pcb_floorplan',
        workspaceDir: ws,
        sceneOverride: scene,
      });
      expect(stagedRip.ok).toBe(true);
      expect(stagedRip.applied).toBe(false);
      expect(stagedRip.semantic_diff).toBeUndefined();
      expect(typeof stagedRip.staged_id).toBe('string');

      const reviewLanded = await svc.applyStagedPatch({
        staged_id: stagedRip.staged_id,
        workspaceDir: ws,
      });
      expect(reviewLanded.ok).toBe(true);
      expect(reviewLanded.semantic_diff).toBeDefined();
      expect(reviewLanded.semantic_diff.deleted_tracks).toBe(1);
      expect(reviewLanded.semantic_diff.unrouted_non_gnd).toEqual({ before: 1, after: 2, delta: 1 });
      expect(reviewLanded.semantic_diff.summary).toContain('tracks -1');
    } finally {
      svc.toolStore.close();
    }
  });
});
