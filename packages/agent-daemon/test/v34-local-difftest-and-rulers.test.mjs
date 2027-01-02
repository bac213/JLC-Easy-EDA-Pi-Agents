import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createBlockFirstService,
  PCB_PROTECTED_COPPER_REL,
} from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { getRustCoreStatus } from '../dist/pcb/rustCoreBridge.js';

const tmpDirs = [];
const openStores = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const s of openStores.splice(0)) {
    try {
      s.close();
    } catch {
      /* ignore */
    }
  }
  for (const d of tmpDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* best effort on Windows */
    }
  }
});

const mm = (v) => Math.round(v * 1e6);

function makeScene(opts = {}) {
  const w = opts.widthMm ?? 50;
  const h = opts.heightMm ?? 40;
  const minX = opts.minXMm ?? 0;
  const minY = opts.minYMm ?? 0;
  const maxX = minX + w;
  const maxY = minY + h;
  return {
    target: { project: 'proj-v34', pcb: 'pcb-v34', tab: 'tab-v34' },
    selected: [],
    board: { minXNm: mm(minX), minYNm: mm(minY), maxXNm: mm(maxX), maxYNm: mm(maxY) },
    outlineId: 'outline-v34',
    boardOutlineKind: opts.holes?.length ? 'polygon' : 'rect',
    boardPolygon: [
      { xNm: mm(minX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(maxY) },
      { xNm: mm(minX), yNm: mm(maxY) },
    ],
    boardHoles: (opts.holes ?? []).map((ring) => ring.map(([x, y]) => ({ xNm: mm(x), yNm: mm(y) }))),
    boardAreaMm2: w * h,
    copperLayers: opts.copperLayers ?? [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: opts.silk ?? [],
    parts: opts.parts ?? [],
    obstacles: opts.obstacles ?? [],
    tracks: opts.tracks ?? [],
    vias: opts.vias ?? [],
    pours: opts.pours ?? [],
  };
}

function makePart(ref, xMm, yMm, wMm, hMm, pins = [], opts = {}) {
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
      number: String(p.num),
      net: p.net ?? '',
      layer: p.layer ?? layer,
      xNm: mm(xMm + p.dx),
      yNm: mm(yMm + p.dy),
      bounds: {
        minXNm: mm(xMm + p.dx - (p.w ?? 0.5) / 2),
        maxXNm: mm(xMm + p.dx + (p.w ?? 0.5) / 2),
        minYNm: mm(yMm + p.dy - (p.h ?? 0.5) / 2),
        maxYNm: mm(yMm + p.dy + (p.h ?? 0.5) / 2),
      },
      ...(p.holeW ? { holeWidthNm: mm(p.holeW), holeHeightNm: mm(p.holeH ?? p.holeW) } : {}),
    })),
    ...(opts.holes ? { holes: opts.holes } : {}),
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

function makeVia(id, net, xMm, yMm, diameterMm = 0.6, holeMm = 0.3) {
  return {
    id,
    net,
    xNm: mm(xMm),
    yNm: mm(yMm),
    diameterNm: mm(diameterMm),
    holeNm: mm(holeMm),
  };
}

function makeCircleHoleRing(cx, cy, r, segs = 12) {
  const pts = [];
  for (let i = 0; i < segs; i++) {
    const a = (2 * Math.PI * i) / segs;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return pts;
}

function makeServiceWithSpy(scene, wsDir) {
  const appliedPatches = [];
  let seq = 0;
  const mockPatchService = {
    resolveLockedRefs: (s) => new Set((s?.parts ?? []).filter((p) => p.fixed).map((p) => p.ref.toUpperCase())),
    captureLiveScene: async () => ({ scene }),
    applyPatch: async ({ patch }) => {
      appliedPatches.push(patch);
      seq++;
      const createdTrackIds = [];
      let segIdx = 0;
      for (const tr of patch.addTracks ?? []) {
        for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
          createdTrackIds.push(`live_tr_${seq}_${++segIdx}`);
        }
      }
      const createdViaIds = (patch.addVias ?? []).map((_, idx) => `live_via_${seq}_${idx + 1}`);
      return {
        ok: true,
        checkpointId: `cp_${seq}`,
        validation: validatePcbPatchOffline(scene, patch),
        canvasResult: {
          ok: true,
          createdTrackIds,
          createdViaIds,
        },
      };
    },
    runNativeOp: async () => ({ ok: true }),
    runCliScript: async () => ({ ok: true }),
    runCliDoc: async () => ({ ok: true }),
  };
  const dbPath = path.join(wsDir, 'tool-library.db');
  const toolStore = new PcbToolLibraryStore(dbPath);
  openStores.push(toolStore);
  const svc = createBlockFirstService({ patchService: mockPatchService, toolStore });
  return { svc, appliedPatches, toolStore };
}

const rustAvailable = getRustCoreStatus().available;

describe('v34: Mandatory localDifftest Pre-Apply Gate, Coil Protection, 10 Drafting Rulers & RBAC', () => {
  // -------------------------------------------------------------------------
  // 1. Live Incident [2179]: D2 Self-Sealing Quarantine & Auto-Retry
  // -------------------------------------------------------------------------
  test('1a. D2 self-sealing quarantine blocks live commit when I2C_SDA seals NFC_ANT/NFC_AC0 escape corridor', async () => {
    const ws = makeTmp('eda-v34-d2-');
    // Reproduces live [2179]: U5 fine-pitch pins on West edge; NFC_ANT & NFC_AC0 are unrouted.
    // A new I2C_SDA trace cuts across the only open escape corridor right in front of NFC_ANT & NFC_AC0,
    // surrounded on top/bottom/back by existing foreign copper so escape drops below required corridor!
    const scene = makeScene({
      widthMm: 45,
      heightMm: 35,
      parts: [
        makePart('U5', 22, 18, 4.0, 4.0, [
          { num: '1', net: 'I2C_SDA', dx: -1.8, dy: 1.0, w: 0.45, h: 0.25 },
          { num: '2', net: 'NFC_ANT', dx: -1.8, dy: 0.0, w: 0.45, h: 0.25 },
          { num: '3', net: 'NFC_AC0', dx: -1.8, dy: -0.6, w: 0.45, h: 0.25 },
          { num: '4', net: 'GND', dx: 1.8, dy: 0.0, w: 0.45, h: 0.25 },
        ]),
        // Destination pads for unrouted NFC_ANT / NFC_AC0 / I2C_SDA
        makePart('J_ANT', 8, 18, 2.0, 3.0, [
          { num: '1', net: 'NFC_ANT', dx: 0.5, dy: 0.6, w: 0.5, h: 0.5 },
          { num: '2', net: 'NFC_AC0', dx: 0.5, dy: -0.6, w: 0.5, h: 0.5 },
        ]),
        makePart('U_MCU', 12, 26, 3.0, 3.0, [
          { num: '1', net: 'I2C_SDA', dx: 0.5, dy: -0.8, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        // Existing walls framing the top/bottom/east of NFC_ANT/NFC_AC0 so West is their ONLY open escape!
        makeTrack('wall_top', 'PWR_3V3', 1, 0.25, 19.0, 18.42, 21.0, 18.42),
        makeTrack('wall_bot', 'PWR_3V3', 1, 0.25, 19.0, 16.98, 21.0, 16.98),
        makeTrack('wall_east', 'PWR_3V3', 1, 0.25, 20.68, 16.98, 20.68, 18.42),
      ],
    });

    const { svc, appliedPatches } = makeServiceWithSpy(scene, ws);

    // Propose an I2C_SDA trace that passes DRC on its own (0.18mm clear of NFC_ANT pad edge!)
    // yet seals the West gate of NFC_ANT & NFC_AC0!
    const res = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        tracks: [
          {
            net: 'I2C_SDA',
            layer: 1,
            width_mm: 0.2,
            points: [
              [20.2, 19.0],
              [19.55, 19.0],
              [19.55, 16.5],
            ],
          },
        ],
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });

    expect(appliedPatches.length).toBe(0);
    expect(res.ok).toBe(false);
    expect(res.applied).toBe(false);
    expect(res.quarantined).toBe(true);
    expect(typeof res.staged_id).toBe('string');
    expect(res.difftest).toBeDefined();
    expect(res.difftest.ok).toBe(false);
    expect(res.difftest.d2_self_sealing_count).toBeGreaterThan(0);
    expect(res.difftest.offending_new_nets).toContain('I2C_SDA');
    expect(String(res.error ?? '')).toContain('D2');
    expect(String(res.error ?? '')).toContain('I2C_SDA');

    // Explicit force_apply_partial=true bypasses quarantine when user knowingly overrides
    const forced = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        tracks: [
          {
            net: 'I2C_SDA',
            layer: 1,
            width_mm: 0.2,
            points: [
              [20.2, 19.0],
              [19.55, 19.0],
              [19.55, 16.5],
            ],
          },
        ],
        force_apply_partial: true,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(forced.applied).toBe(true);
    expect(appliedPatches.length).toBe(1);
  });

  test('1b. Multi-net route.rust_3d(apply=true) attaches difftest and prevents live commit of self-sealing batches (auto-retry or quarantine)', async () => {
    if (!rustAvailable) return;
    const ws = makeTmp('eda-v34-rust3d-d2-');
    // Single-layer tight neck around U5 where I2C_SDA & NFC_ANT compete for a narrow gap
    const scene = makeScene({
      widthMm: 40,
      heightMm: 30,
      parts: [
        makePart('U5', 22, 15, 4, 4, [
          { num: '1', net: 'I2C_SDA', dx: -1.8, dy: 0.6, w: 0.4, h: 0.25 },
          { num: '2', net: 'NFC_ANT', dx: -1.8, dy: 0.0, w: 0.4, h: 0.25 },
          { num: '3', net: 'NFC_AC0', dx: -1.8, dy: -0.6, w: 0.4, h: 0.25 },
        ]),
        makePart('J_NFC', 8, 15, 2, 4, [
          { num: '1', net: 'NFC_ANT', dx: 0.6, dy: 0.8, w: 0.5, h: 0.5 },
          { num: '2', net: 'NFC_AC0', dx: 0.6, dy: -0.8, w: 0.5, h: 0.5 },
        ]),
        makePart('R_I2C', 14, 22, 1.6, 0.8, [
          { num: '1', net: 'I2C_SDA', dx: 0.5, dy: 0, w: 0.5, h: 0.5 },
        ]),
      ],
    });
    const { svc, appliedPatches } = makeServiceWithSpy(scene, ws);
    const res = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: {
        nets: ['I2C_SDA', 'NFC_ANT', 'NFC_AC0'],
        layers: [1, 2],
        track_width_mm: 0.15,
        clearance_mm: 0.15,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(res.difftest).toBeDefined();
    if (res.applied) {
      expect(res.difftest.ok).toBe(true);
      expect(appliedPatches.length).toBe(1);
    } else {
      expect(res.quarantined).toBe(true);
      expect(appliedPatches.length).toBe(0);
    }

    // 1c. Tight single-layer (allow_vias=false) corridor where I2C_SDA crosses NFC_ANT/NFC_AC0 escape:
    // proves route.rust_3d(apply=true) NEVER commits a poisoning D2 self-sealing patch!
    const tightL1Scene = makeScene({
      widthMm: 45,
      heightMm: 35,
      parts: [
        makePart('U5', 22, 18, 4.0, 4.0, [
          { num: '1', net: 'I2C_SDA', dx: -1.8, dy: 0.9, w: 0.45, h: 0.25 },
          { num: '2', net: 'NFC_ANT', dx: -1.8, dy: 0.0, w: 0.45, h: 0.25 },
          { num: '3', net: 'NFC_AC0', dx: -1.8, dy: -0.6, w: 0.45, h: 0.25 },
        ]),
        makePart('J_ANT', 8, 18, 2.0, 3.0, [
          { num: '1', net: 'NFC_ANT', dx: 0.5, dy: 0.6, w: 0.5, h: 0.5 },
          { num: '2', net: 'NFC_AC0', dx: 0.5, dy: -0.6, w: 0.5, h: 0.5 },
        ]),
        makePart('R_I2C_BOT', 16, 10, 1.6, 0.8, [
          { num: '1', net: 'I2C_SDA', dx: 0.5, dy: 0, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        makeTrack('wall_top', 'PWR_3V3', 1, 0.25, 19.0, 18.42, 21.0, 18.42),
        makeTrack('wall_bot', 'PWR_3V3', 1, 0.25, 19.0, 16.98, 21.0, 16.98),
        makeTrack('wall_east', 'PWR_3V3', 1, 0.25, 20.68, 16.98, 20.68, 18.42),
      ],
    });
    const { svc: svcL1, appliedPatches: appliedL1 } = makeServiceWithSpy(tightL1Scene, ws);
    const l1Res = await svcL1.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: {
        nets: ['I2C_SDA', 'NFC_ANT', 'NFC_AC0'],
        layers: [1],
        allow_vias: false,
        track_width_mm: 0.2,
        clearance_mm: 0.15,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: tightL1Scene,
    });
    expect(l1Res.difftest).toBeDefined();
    if (l1Res.applied) {
      expect(l1Res.difftest.ok).toBe(true);
      expect(l1Res.difftest.d2_self_sealing_count).toBe(0);
      expect(appliedL1.length).toBe(1);
    } else {
      expect(l1Res.quarantined).toBe(true);
      expect(l1Res.difftest.ok).toBe(false);
      expect(appliedL1.length).toBe(0);
    }

    // 1d. External-net D2 auto-retry: batch routes ['I2C_SDA', 'I2C_SCL'] while external 'NFC_ANT'
    // sits unrouted in a framed corridor that I2C_SDA seals! Auto-retry MUST exclude I2C_SDA, MUST NOT
    // inject external 'NFC_ANT', and cleanly commit ['I2C_SCL'] with difftest.ok === true!
    const extSealScene = makeScene({
      widthMm: 45,
      heightMm: 35,
      parts: [
        makePart('U5', 22, 18, 4.0, 4.0, [
          { num: '1', net: 'I2C_SDA', dx: -1.8, dy: 0.9, w: 0.45, h: 0.25 },
          { num: '2', net: 'NFC_ANT', dx: -1.8, dy: 0.0, w: 0.45, h: 0.25 },
          { num: '3', net: 'I2C_SCL', dx: 1.8, dy: 0.0, w: 0.45, h: 0.25 },
        ]),
        // External unrouted net NFC_ANT (NOT in params.nets!)
        makePart('J_ANT', 8, 18, 2.0, 3.0, [
          { num: '1', net: 'NFC_ANT', dx: 0.5, dy: 0.0, w: 0.5, h: 0.5 },
        ]),
        // I2C_SDA destination forces single-layer route straight down across NFC_ANT's West gate
        makePart('R_SDA', 19.6, 13.5, 1.6, 0.8, [
          { num: '1', net: 'I2C_SDA', dx: 0.0, dy: 0.0, w: 0.5, h: 0.5 },
        ]),
        // I2C_SCL cleanly on the East side (zero conflict)
        makePart('R_SCL', 32, 18, 1.6, 0.8, [
          { num: '1', net: 'I2C_SCL', dx: -0.5, dy: 0.0, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        makeTrack('ext_top', 'PWR_3V3', 1, 0.25, 19.0, 18.42, 21.0, 18.42),
        makeTrack('ext_bot', 'PWR_3V3', 1, 0.25, 19.0, 17.58, 21.0, 17.58),
        makeTrack('ext_east', 'PWR_3V3', 1, 0.25, 20.68, 17.58, 20.68, 18.42),
        // Guide I2C_SDA through the narrow West channel at x ≈ 19.55 so it seals NFC_ANT
        makeTrack('ext_outer_w', 'PWR_3V3', 1, 0.25, 18.85, 14.5, 18.85, 20.5),
      ],
    });
    const { svc: svcExt, appliedPatches: appliedExt } = makeServiceWithSpy(extSealScene, ws);
    const extRes = await svcExt.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: {
        nets: ['I2C_SDA', 'I2C_SCL'],
        layers: [1],
        allow_vias: false,
        track_width_mm: 0.2,
        clearance_mm: 0.15,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: extSealScene,
    });
    expect(extRes.difftest).toBeDefined();
    if (extRes.difftest_auto_retry) {
      expect(extRes.difftest_auto_retry.retried).toBe(true);
      expect(extRes.difftest_auto_retry.excluded_offending_nets).toContain('I2C_SDA');
      expect(extRes.difftest_auto_retry.retry_nets).toEqual(['I2C_SCL']);
      expect(extRes.difftest_auto_retry.retry_nets).not.toContain('NFC_ANT');
      expect(extRes.difftest_auto_retry.resolved).toBe(true);
      expect(extRes.applied).toBe(true);
      expect(extRes.difftest.ok).toBe(true);
      expect(appliedExt.length).toBe(1);
    } else {
      // If Rust itself respected SoftKeepout and kept NFC_ANT open, commit must still be D2-clean!
      expect(extRes.applied).toBe(true);
      expect(extRes.difftest.ok).toBe(true);
    }
  });

  // -------------------------------------------------------------------------
  // 2. D1 New-Short Rejection & Guarded Outer GND Pour in route.edit_explicit
  // -------------------------------------------------------------------------
  test('2. route.edit_explicit rejects D1 new shorts via quarantine, accepts valid surgical edits + mil units + guarded outer GND pour', async () => {
    const ws = makeTmp('eda-v34-d1-explicit-');
    const scene = makeScene({
      widthMm: 50,
      heightMm: 40,
      parts: [
        makePart('U1', 15, 20, 4, 4, [
          { num: '1', net: 'NET_A', dx: 1.5, dy: 0, w: 0.5, h: 0.5 },
          { num: '2', net: 'NET_B', dx: 1.5, dy: 1.2, w: 0.5, h: 0.5 },
          { num: '3', net: 'GND', dx: -1.5, dy: 0, w: 0.5, h: 0.5 },
        ]),
        makePart('Y1', 35, 28, 3.2, 2.5, [
          { num: '1', net: 'XTAL_IN', dx: -1.0, dy: 0, w: 0.6, h: 0.6 },
          { num: '2', net: 'XTAL_OUT', dx: 1.0, dy: 0, w: 0.6, h: 0.6 },
        ]),
        makePart('R1', 26, 20, 1.6, 0.8, [
          { num: '1', net: 'NET_B', dx: -0.5, dy: 0, w: 0.5, h: 0.5 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        makeTrack('tr_existing_a', 'NET_A', 1, 0.2, 16.5, 20, 32, 20),
        makeTrack('tr_usb_p', 'USB_DP', 1, 0.15, 10, 8, 22, 8),
        makeTrack('tr_usb_n', 'USB_DN', 1, 0.15, 10, 8.4, 22, 8.4),
      ],
    });
    const { svc, appliedPatches } = makeServiceWithSpy(scene, ws);

    // 2a. Deliberate D1 short: NET_B crosses NET_A at (22, 20) on Layer 1 -> MUST be quarantined!
    const shortRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        tracks: [
          {
            net: 'NET_B',
            layer: 1,
            width_mm: 0.2,
            points: [
              [22, 24],
              [22, 16],
            ],
          },
        ],
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(appliedPatches.length).toBe(0);
    expect(shortRes.ok).toBe(false);
    expect(shortRes.applied).toBe(false);
    expect(shortRes.quarantined).toBe(true);
    expect(shortRes.difftest.d1_new_shorts_count).toBeGreaterThan(0);
    expect(shortRes.difftest.triage_category).toBe('new_short');

    // 2b. Clean surgical edit with tracks + via + fill + PROHIBIT region + guarded outer GND pour -> MUST apply cleanly!
    const cleanRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        units: 'mm',
        placements: [{ ref: 'R1', x_mm: 28, y_mm: 14, rotation_deg: 0, layer: 1 }],
        tracks: [
          {
            net: 'NET_B',
            layer: 1,
            width_mm: 0.2,
            points: [
              [16.5, 21.2],
              [25.0, 21.2],
            ],
          },
        ],
        vias: [{ net: 'NET_B', x_mm: 25.0, y_mm: 21.2, diameter_mm: 0.6, hole_mm: 0.3 }],
        fills: [
          {
            net: 'GND',
            layer: 1,
            polygon: [
              [5, 30],
              [10, 30],
              [10, 34],
              [5, 34],
            ],
          },
        ],
        regions: [
          {
            layer: 1,
            polygon: [
              [30, 5],
              [36, 5],
              [36, 10],
              [30, 10],
            ],
            prohibit_types: ['COPPER', 'POUR'],
            name: 'ANT_KEEPOUT',
          },
        ],
        outer_layer_gnd_pour: {
          enabled: true,
          layers: [1, 2],
          edge_inset_mm: 0.5,
          hs_clearance_mm: 0.5,
          crystal_clearance_mm: 0.8,
          keep_island: false,
        },
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });

    expect(cleanRes.ok).toBe(true);
    expect(cleanRes.applied).toBe(true);
    expect(cleanRes.difftest.ok).toBe(true);
    expect(appliedPatches.length).toBe(1);
    const p = appliedPatches[0];
    // Strict authored_only: ONLY R1 moved
    expect(p.moveParts.map((m) => m.ref)).toEqual(['R1']);
    expect(p.addPours.length).toBe(2);
    expect(p.addPours.every((pr) => pr.preserveSilos === false)).toBe(true);
    // Guard regions include user PROHIBIT + auto crystal Y1 guard + auto HS USB_DP/DN guard!
    expect(p.addRegions.length).toBeGreaterThanOrEqual(3);
    expect(p.addRegions.every((r) => JSON.stringify(r.ruleTypes) === JSON.stringify([6, 7, 8]))).toBe(true);
    expect(p.rebuildCopper).toBe(true);

    // 2c. Explicit mil units support converts mil -> mm accurately (1000 mil = 25.4 mm, 8 mil = 0.2032 mm)
    const milRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        units: 'mil',
        tracks: [
          {
            net: 'NET_B',
            layer: 2,
            width: 8,
            points: [
              [400, 1000],
              [600, 1000],
            ],
          },
        ],
      },
      apply: false,
      include_patch: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(milRes.ok).toBe(true);
    expect(milRes.patch.addTracks[0].widthMm).toBeCloseTo(0.2032, 3);
    expect(milRes.patch.addTracks[0].pointsMm[0][0]).toBeCloseTo(10.16, 2);
    expect(milRes.patch.addTracks[0].pointsMm[0][1]).toBeCloseTo(25.4, 2);

    // 2d. Un-netted solid copper fill (net omitted) in clear region passes difftest cleanly (no self-collision!)
    const unNettedFillRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: {
        fills: [
          {
            layer: 2,
            polygon: [
              [4, 4],
              [9, 4],
              [9, 8],
              [4, 8],
            ],
          },
        ],
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(unNettedFillRes.ok).toBe(true);
    expect(unNettedFillRes.applied).toBe(true);
    expect(unNettedFillRes.difftest.ok).toBe(true);
    expect(unNettedFillRes.difftest.d1_new_shorts_count).toBe(0);
  });

  // -------------------------------------------------------------------------
  // 3. D3 Protected Coil Persistence & Guards across Tools
  // -------------------------------------------------------------------------
  test('3. coil.planar_spiral persists protected coil registry, warns on SCH netlist mismatch, and guards against edit_explicit / ripup_nets / prune_redundant / rework_region', async () => {
    const ws = makeTmp('eda-v34-d3-coil-');
    // Scene has SCH split nets NFC_ANT1 / NFC_ANT2 instead of single NFC_ANT
    const scene = makeScene({
      widthMm: 60,
      heightMm: 50,
      parts: [
        makePart('U5', 12, 12, 4, 4, [
          { num: '1', net: 'NFC_ANT1', dx: 1.5, dy: 0.5, w: 0.5, h: 0.5 },
          { num: '2', net: 'NFC_ANT2', dx: 1.5, dy: -0.5, w: 0.5, h: 0.5 },
        ]),
        makePart('R_SIG', 12, 24, 1.6, 0.8, [
          { num: '1', net: 'SIG_FREE', dx: -0.5, dy: 0, w: 0.5, h: 0.5 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.5 },
        ]),
      ],
    });

    const { svc, appliedPatches } = makeServiceWithSpy(scene, ws);

    // 3a. Generate and apply planar coil -> persists to .eda-agent/pcb-protected-copper.json + emits mismatch warning
    const coilRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'coil.planar_spiral',
      params: {
        preset: 'nfc_13m56',
        shape: 'rect',
        net: 'NFC_ANT',
        center_x_mm: 38,
        center_y_mm: 28,
        outer_width_mm: 24,
        outer_height_mm: 20,
        turns: 2,
        layers: [1],
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });

    expect(coilRes.ok).toBe(true);
    expect(coilRes.applied).toBe(true);
    expect(String(coilRes.meta?.netlist_mismatch_warning ?? '')).toContain('NFC_ANT1');
    expect(coilRes.protected_copper?.net).toBe('NFC_ANT');

    const regPath = path.join(ws, PCB_PROTECTED_COPPER_REL);
    expect(fs.existsSync(regPath)).toBe(true);
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    expect(reg.protected_nets).toContain('NFC_ANT');
    expect(reg.protected_primitive_ids.length).toBeGreaterThan(0);
    const firstProtectedTrackId = reg.entries[0].track_ids[0];

    // Now build a post-coil scene containing that coil track + a free SIG_FREE track
    const sceneWithCoil = {
      ...scene,
      tracks: [
        makeTrack(firstProtectedTrackId, 'NFC_ANT', 1, 0.4, 30, 20, 46, 20),
        makeTrack('tr_coil_extra', 'NFC_ANT', 1, 0.4, 46, 20, 46, 36),
        makeTrack('tr_free_1', 'SIG_FREE', 1, 0.15, 11.5, 24, 18, 24),
      ],
    };

    // 3b. D3 guard in route.edit_explicit when explicitly attempting remove_track_ids on protected coil track -> QUARANTINED!
    const beforeCount = appliedPatches.length;
    const delCoilRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: { remove_track_ids: [firstProtectedTrackId] },
      apply: true,
      workspaceDir: ws,
      sceneOverride: sceneWithCoil,
    });
    expect(appliedPatches.length).toBe(beforeCount);
    expect(delCoilRes.applied).toBe(false);
    expect(delCoilRes.quarantined).toBe(true);
    expect(delCoilRes.difftest.d3_protected_violations_count).toBeGreaterThan(0);
    expect(delCoilRes.difftest.triage_category).toBe('protected_violation');

    // 3c. remove_nets automatically skips protected NFC_ANT while deleting SIG_FREE cleanly
    const remNetsRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.edit_explicit',
      params: { remove_nets: ['NFC_ANT', 'SIG_FREE'] },
      apply: true,
      workspaceDir: ws,
      sceneOverride: sceneWithCoil,
    });
    expect(remNetsRes.ok).toBe(true);
    expect(remNetsRes.applied).toBe(true);
    expect(remNetsRes.meta?.skipped_protected_nets).toContain('NFC_ANT');
    const lastApplied = appliedPatches[appliedPatches.length - 1];
    expect(lastApplied.deleteTrackIds).toEqual(['tr_free_1']);

    // 3d. route.ripup_nets refuses to delete protected NFC_ANT
    const ripupRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.ripup_nets',
      params: { nets: ['NFC_ANT'] },
      apply: true,
      workspaceDir: ws,
      sceneOverride: sceneWithCoil,
    });
    expect(ripupRes.result_kind).toBe('analyze');
    expect(ripupRes.analysis?.status).toBe('protected_copper_skipped');

    // 3e. place.rework_region inside a box overlapping the coil MUST NOT delete protected coil tracks!
    const reworkRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'place.rework_region',
      params: {
        refs: ['R_SIG'],
        region_mm: { min_x: 10, min_y: 18, max_x: 48, max_y: 38 },
        ripup_mode: 'region_clip',
        skip_route: true,
      },
      apply: false,
      include_patch: true,
      workspaceDir: ws,
      sceneOverride: sceneWithCoil,
    });
    if (reworkRes.patch) {
      expect(reworkRes.patch.deleteTrackIds ?? []).not.toContain(firstProtectedTrackId);
      expect(reworkRes.patch.deleteTrackIds ?? []).not.toContain('tr_coil_extra');
    }
  });

  // -------------------------------------------------------------------------
  // 4. Deterministic Rulers: qfn_escape (0.5mm 12-pin UDFN) + via_pockets + power_fanout
  // -------------------------------------------------------------------------
  test('4. route.qfn_escape fans out 0.5mm-pitch 12-pin UDFN (U4-like) with staggered vias + analyze.via_pockets + route.power_fanout', async () => {
    const ws = makeTmp('eda-v34-qfn-pockets-');
    // 12-pin 0.5mm-pitch UDFN (6 pins on West edge, 6 pins on East edge + central thermal EPAD)
    const u4Pins = [];
    for (let i = 0; i < 6; i++) {
      const dy = (i - 2.5) * 0.5;
      u4Pins.push({ num: String(i + 1), net: `NET_W${i + 1}`, dx: -1.4, dy, w: 0.55, h: 0.25 });
      u4Pins.push({ num: String(i + 7), net: `NET_E${i + 1}`, dx: 1.4, dy, w: 0.55, h: 0.25 });
    }
    u4Pins.push({ num: 'EP', net: 'GND', dx: 0, dy: 0, w: 1.6, h: 2.2 });

    const scene = makeScene({
      widthMm: 45,
      heightMm: 35,
      parts: [
        makePart('U4', 22, 18, 3.6, 3.6, u4Pins),
        makePart('C21', 10, 12, 1.6, 0.8, [
          { num: '1', net: 'VCC_3V3', dx: -0.5, dy: 0, w: 0.5, h: 0.55 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.55 },
        ]),
        makePart('C23', 10, 24, 1.6, 0.8, [
          { num: '1', net: 'VCC_3V3', dx: -0.5, dy: 0, w: 0.5, h: 0.55 },
          { num: '2', net: 'GND', dx: 0.5, dy: 0, w: 0.5, h: 0.55 },
        ]),
      ],
    });
    const { svc } = makeServiceWithSpy(scene, ws);

    // 4a. route.qfn_escape on 0.5mm-pitch 12-pin UDFN U4
    const esc = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.qfn_escape',
      params: {
        refs: ['U4'],
        near_offset_mm: 0.66,
        far_offset_mm: 1.25,
        via_diameter_mm: 0.45,
        via_hole_mm: 0.20,
        clearance_mm: 0.13,
        splay_45: true,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(esc.ok).toBe(true);
    expect(esc.applied).toBe(true);
    expect(esc.difftest.ok).toBe(true);
    expect(esc.meta.summary.placed_count).toBe(12);
    expect(esc.meta.summary.blocked_count).toBe(0);
    expect(esc.meta.skipped.some((s) => s.pin === 'EP' && s.reason === 'thermal_epad')).toBe(true);
    // Adaptive stub width <= pad width (0.25mm)
    expect(esc.meta.placed.every((p) => p.stub_width_mm <= 0.25)).toBe(true);
    // Has both even_near and odd_far staggered rows
    expect(esc.meta.placed.some((p) => p.row === 'even_near')).toBe(true);
    expect(esc.meta.placed.some((p) => p.row === 'odd_far')).toBe(true);

    // 4b. analyze.via_pockets returns single & paired diff-via pockets in mm
    const pockets = await svc.runTool({
      mode: 'tool',
      tool_id: 'analyze.via_pockets',
      params: {
        near_mm: [22, 18],
        radius_mm: 8,
        via_diameter_mm: 0.5,
        via_hole_mm: 0.25,
        clearance_mm: 0.15,
        stride_mm: 0.5,
        find_pairs: true,
        limit: 20,
      },
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(pockets.ok).toBe(true);
    expect(pockets.result_kind).toBe('analyze');
    expect(pockets.analysis.single_pockets.length).toBeGreaterThan(0);
    expect(pockets.analysis.paired_pockets.length).toBeGreaterThan(0);

    // 4c. route.power_fanout on C21.2 and C23.1
    const pwr = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.power_fanout',
      params: {
        pads: ['C21.2', 'C23.1'],
        direction: 'auto_clear',
        via_diameter_mm: 0.6,
        via_hole_mm: 0.3,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(pwr.ok).toBe(true);
    expect(pwr.applied).toBe(true);
    expect(pwr.difftest.ok).toBe(true);
    expect(pwr.meta.summary.placed_count).toBe(2);
    expect(pwr.meta.summary.blocked_count).toBe(0);

    // 4d. Explicitly blocked compass direction reports cleanly in blocked[] without fabricating collisions
    const blockedScene = {
      ...scene,
      tracks: [makeTrack('blk_e', 'OTHER_NET', 1, 0.4, 11.4, 10, 11.4, 14)],
    };
    const pwrBlocked = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.power_fanout',
      params: {
        pads: ['C21.2'],
        direction: 'E',
        offset_mm: 0.9,
        via_diameter_mm: 0.6,
        via_hole_mm: 0.3,
      },
      apply: false,
      workspaceDir: ws,
      sceneOverride: blockedScene,
    });
    expect(pwrBlocked.result_kind).toBe('analyze');
    expect(pwrBlocked.analysis.status).toBe('blocked');
    expect(pwrBlocked.analysis.blocked.length).toBe(1);
    expect(pwrBlocked.analysis.blocked[0].ref).toBe('C21');
    expect(pwrBlocked.analysis.blocked[0].pin).toBe('2');
  });

  // -------------------------------------------------------------------------
  // 5. place.array (28mil via-street) & place.relative (mounting hole keepout)
  // -------------------------------------------------------------------------
  test('5. place.array builds 28mil via-street array and place.relative checks mounting hole +1.3mm keepout', async () => {
    const ws = makeTmp('eda-v34-place-');
    const m3HoleRing = makeCircleHoleRing(32, 20, 1.6); // M3 mounting hole centered at (32, 20), r=1.6mm -> keepout out to 2.9mm!
    const scene = makeScene({
      widthMm: 50,
      heightMm: 40,
      holes: [m3HoleRing],
      parts: [
        makePart('U1', 15, 20, 4, 4, [{ num: '1', net: 'SIG1', dx: 1.5, dy: 0, w: 0.5, h: 0.5 }]),
        // Real M3 mounting hole component MH1 at (32, 20) with 3.2mm drill (r=1.6mm -> +1.3mm keepout out to x=29.1mm)
        makePart(
          'MH1',
          32,
          20,
          3.2,
          3.2,
          [{ num: '1', net: '', dx: 0, dy: 0, w: 3.2, h: 3.2, holeW: 3.2, holeH: 3.2, layer: 12 }],
          { fixed: true },
        ),
        makePart('R1', 5, 5, 1.2, 0.6, []),
        makePart('R2', 5, 7, 1.2, 0.6, []),
        makePart('R3', 5, 9, 1.2, 0.6, []),
        makePart('R4', 5, 11, 1.2, 0.6, []),
        makePart('R5', 5, 13, 1.2, 0.6, []),
        makePart('R6', 5, 15, 1.2, 0.6, []),
        makePart('C1', 5, 30, 1.6, 0.8, []),
        makePart('C2', 5, 32, 1.6, 0.8, []),
      ],
    });
    const { svc } = makeServiceWithSpy(scene, ws);

    // 5a. place.array: 2x3 passive array with default 0.72mm (28mil) row_gap_mm
    const arr = await svc.runTool({
      mode: 'tool',
      tool_id: 'place.array',
      params: {
        refs: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'],
        origin_mm: [8, 28],
        side: 'top',
        rotation_deg: 0,
        cols: 3,
      },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(arr.ok).toBe(true);
    expect(arr.meta.rows).toBe(2);
    expect(arr.meta.cols).toBe(3);
    expect(arr.meta.row_gap_mm).toBeCloseTo(0.72, 2);
    expect(arr.meta.summary.via_street_ready).toBe(true);
    expect(arr.meta.conflicts.length).toBe(0);
    // Verify actual Y gap between row 0 and row 1 bboxes equals 0.72mm
    const r0MaxY = arr.meta.items[0].placed_bbox_mm[3];
    const r1MinY = arr.meta.items[3].placed_bbox_mm[1];
    expect(r1MinY - r0MaxY).toBeCloseTo(0.72, 2);

    // IPC-7351 hard floor rejects body_gap_mm < 0.25
    await expect(
      svc.runTool({
        mode: 'tool',
        tool_id: 'place.array',
        params: { refs: ['R1', 'R2'], origin_mm: [10, 10], body_gap_mm: 0.15 },
        apply: false,
        workspaceDir: ws,
        sceneOverride: scene,
      }),
    ).rejects.toThrow(/0\.25/);

    // 5b. place.relative cleanly stacks C1, C2 on East side of U1
    const relOk = await svc.runTool({
      mode: 'tool',
      tool_id: 'place.relative',
      params: {
        anchor_ref: 'U1',
        refs: ['C1', 'C2'],
        side: 'E',
        align: 'center',
        spacing_mm: 0.35,
        chain_gap_mm: 0.4,
        measure_layer: 'body',
      },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(relOk.ok).toBe(true);
    expect(relOk.meta.conflicts.length).toBe(0);
    expect(relOk.meta.items[0].placed_bbox_mm[0] - relOk.meta.anchor_bbox_mm[2]).toBeCloseTo(0.35, 2);
    expect(relOk.meta.items[1].placed_bbox_mm[0] - relOk.meta.items[0].placed_bbox_mm[2]).toBeCloseTo(0.4, 2);

    // 5c. place.relative reports mounting hole +1.3mm keepout conflict honestly AND quarantines on apply=true!
    const relHoleHit = await svc.runTool({
      mode: 'tool',
      tool_id: 'place.relative',
      params: {
        anchor_bbox_mm: [27.5, 19.0, 28.5, 21.0],
        refs: ['C1'],
        side: 'E',
        spacing_mm: 0.5,
      },
      apply: false,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(relHoleHit.ok).toBe(false);
    expect(relHoleHit.meta.conflicts.length).toBeGreaterThan(0);
    expect(relHoleHit.meta.summary.mounting_hole_conflicts).toBeGreaterThan(0);

    // On apply=true, M3 keepout conflict (where 0.5mm < gap < 1.3mm passes offline validator) MUST be quarantined!
    const { svc: svcHole, appliedPatches: holeApplied } = makeServiceWithSpy(scene, ws);
    const relHoleApply = await svcHole.runTool({
      mode: 'tool',
      tool_id: 'place.relative',
      params: {
        anchor_bbox_mm: [26.8, 19.0, 27.8, 21.0],
        refs: ['C1'],
        side: 'E',
        spacing_mm: 0.2,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(holeApplied.length).toBe(0);
    expect(relHoleApply.ok).toBe(false);
    expect(relHoleApply.applied).toBe(false);
    expect(relHoleApply.quarantined).toBe(true);
    expect(relHoleApply.ruler_conflicts.length).toBeGreaterThan(0);

    // 5d. pcb_layout boundReworkRefs scope enforcement on place.relative & place.array
    await expect(
      svc.runTool({
        mode: 'tool',
        tool_id: 'place.relative',
        params: { anchor_ref: 'U1', refs: ['C2'], side: 'E' },
        callerRole: 'pcb_layout',
        boundReworkRefs: ['C1'],
        apply: false,
        workspaceDir: ws,
        sceneOverride: scene,
      }),
    ).rejects.toThrow(/权限拦截/);
    await expect(
      svc.runTool({
        mode: 'tool',
        tool_id: 'place.array',
        params: { refs: ['R1', 'R2'], origin_mm: [8, 28], cols: 2 },
        callerRole: 'pcb_layout',
        boundReworkRefs: ['R1'],
        apply: false,
        workspaceDir: ws,
        sceneOverride: scene,
      }),
    ).rejects.toThrow(/权限拦截/);
  });

  // -------------------------------------------------------------------------
  // 6. analyze.bundle_inspect + route.bus_river + route.prune_redundant + route.gloss_45
  // -------------------------------------------------------------------------
  test('6. analyze.bundle_inspect (with PNG), route.bus_river (concentric 45deg), route.prune_redundant (Union-Find), and route.gloss_45', async () => {
    const ws = makeTmp('eda-v34-bus-prune-gloss-');
    const scene = makeScene({
      widthMm: 60,
      heightMm: 50,
      parts: [
        makePart('U_SRC', 10, 20, 4, 8, [
          { num: '1', net: 'BUS0', dx: 1.8, dy: -1.5, w: 0.5, h: 0.35 },
          { num: '2', net: 'BUS1', dx: 1.8, dy: -0.5, w: 0.5, h: 0.35 },
          { num: '3', net: 'BUS2', dx: 1.8, dy: 0.5, w: 0.5, h: 0.35 },
          { num: '4', net: 'BUS3', dx: 1.8, dy: 1.5, w: 0.5, h: 0.35 },
        ]),
        makePart('U_DST', 45, 34, 4, 8, [
          { num: '1', net: 'BUS0', dx: -1.8, dy: -1.5, w: 0.5, h: 0.35 },
          { num: '2', net: 'BUS1', dx: -1.8, dy: -0.5, w: 0.5, h: 0.35 },
          { num: '3', net: 'BUS2', dx: -1.8, dy: 0.5, w: 0.5, h: 0.35 },
          { num: '4', net: 'BUS3', dx: -1.8, dy: 1.5, w: 0.5, h: 0.35 },
        ]),
        // Parts for prune_redundant & gloss_45
        makePart('P1', 8, 8, 2, 2, [{ num: '1', net: 'SIG_PRUNE', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('P2', 24, 8, 2, 2, [{ num: '1', net: 'SIG_PRUNE', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('G1', 8, 42, 2, 2, [{ num: '1', net: 'SIG_GLOSS', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('G2', 24, 42, 2, 2, [{ num: '1', net: 'SIG_GLOSS', dx: 0, dy: 0, w: 0.6, h: 0.6 }]),
        makePart('D1', 35, 8, 2, 2, [
          { num: '1', net: 'USB_DP', dx: 0, dy: 0.5, w: 0.5, h: 0.5 },
          { num: '2', net: 'USB_DN', dx: 0, dy: -0.5, w: 0.5, h: 0.5 },
        ]),
        makePart('D2', 48, 8, 2, 2, [
          { num: '1', net: 'USB_DP', dx: 0, dy: 0.5, w: 0.5, h: 0.5 },
          { num: '2', net: 'USB_DN', dx: 0, dy: -0.5, w: 0.5, h: 0.5 },
        ]),
      ],
      tracks: [
        // SIG_PRUNE: direct path + redundant long detour loop + dead spur
        makeTrack('pr_direct', 'SIG_PRUNE', 1, 0.2, 8, 8, 24, 8),
        makeTrack('pr_detour_1', 'SIG_PRUNE', 1, 0.2, 8, 8, 8, 13),
        makeTrack('pr_detour_2', 'SIG_PRUNE', 1, 0.2, 8, 13, 24, 13),
        makeTrack('pr_detour_3', 'SIG_PRUNE', 1, 0.2, 24, 13, 24, 8),
        makeTrack('pr_spur', 'SIG_PRUNE', 1, 0.2, 16, 8, 16, 5),
        // USB_DP diff pair with redundant loop (MUST be auto-protected!)
        makeTrack('usb_p_1', 'USB_DP', 1, 0.15, 35, 8.5, 48, 8.5),
        makeTrack('usb_p_spur', 'USB_DP', 1, 0.15, 41, 8.5, 41, 10.5),
        makeTrack('usb_n_1', 'USB_DN', 1, 0.15, 35, 7.5, 48, 7.5),
        // SIG_GLOSS: micro <0.25mm staircase + sharp <60deg acute spike
        makeTrack('gl_1', 'SIG_GLOSS', 1, 0.2, 8, 42, 12, 42),
        makeTrack('gl_2', 'SIG_GLOSS', 1, 0.2, 12, 42, 12.15, 42.15),
        makeTrack('gl_3', 'SIG_GLOSS', 1, 0.2, 12.15, 42.15, 12.3, 42),
        makeTrack('gl_4', 'SIG_GLOSS', 1, 0.2, 12.3, 42, 16, 42),
        // Acute V-spike (< 45 deg corner at (18, 44.5) going back toward (17.2, 42))
        makeTrack('gl_5', 'SIG_GLOSS', 1, 0.2, 16, 42, 18.0, 44.5),
        makeTrack('gl_6', 'SIG_GLOSS', 1, 0.2, 18.0, 44.5, 17.6, 42),
        makeTrack('gl_7', 'SIG_GLOSS', 1, 0.2, 17.6, 42, 24, 42),
      ],
      vias: [makeVia('pr_redundant_via', 'SIG_PRUNE', 16, 8, 0.6, 0.3)],
    });

    const { svc } = makeServiceWithSpy(scene, ws);

    // 6a. analyze.bundle_inspect with scrambled net order + render_png: true
    const bi = await svc.runTool({
      mode: 'tool',
      tool_id: 'analyze.bundle_inspect',
      params: {
        nets: ['BUS3', 'BUS1', 'BUS2', 'BUS0'],
        layer: 1,
        render_png: true,
        grid_step_mm: 5,
      },
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(bi.ok).toBe(true);
    expect(bi.analysis.natural_crossing_count).toBe(0);
    expect(bi.analysis.current_input_order_crossings).toBeGreaterThan(0);
    expect(bi.analysis.recommended_net_order).toEqual(['BUS0', 'BUS1', 'BUS2', 'BUS3']);
    if (bi.preview_png_base64) {
      expect(bi.preview_png_base64.startsWith('iVBOR')).toBe(true);
    }

    // 6b. route.bus_river along concentric 45deg L-backbone with auto fan-in/fan-out
    const river = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.bus_river',
      params: {
        nets: bi.analysis.recommended_net_order,
        waypoints_mm: [
          [15, 20],
          [32, 20],
          [32, 34],
          [40, 34],
        ],
        layer: 1,
        track_width_mm: 0.15,
        gap_mm: 0.15,
        auto_fanin: true,
        auto_fanout: true,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(river.ok).toBe(true);
    expect(river.applied).toBe(true);
    expect(river.difftest.ok).toBe(true);
    expect(river.meta.summary.collision_count).toBe(0);
    expect(river.meta.summary.all_45deg).toBe(true);
    expect(river.meta.summary.min_lane_gap_mm).toBeGreaterThanOrEqual(0.145);

    // 6b-2. route.bus_river with positive-gap clearance collision MUST be quarantined on apply=true!
    const { svc: svcRiverBlock, appliedPatches: riverBlockApplied } = makeServiceWithSpy(scene, ws);
    const riverBlocked = await svcRiverBlock.runTool({
      mode: 'tool',
      tool_id: 'route.bus_river',
      params: {
        nets: ['BUS0', 'BUS1'],
        waypoints_mm: [
          [15, 0.3],
          [35, 0.3],
        ],
        layer: 1,
        track_width_mm: 0.15,
        gap_mm: 0.15,
      },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(riverBlockApplied.length).toBe(0);
    expect(riverBlocked.ok).toBe(false);
    expect(riverBlocked.applied).toBe(false);
    expect(riverBlocked.quarantined).toBe(true);
    expect(riverBlocked.ruler_conflicts.length).toBeGreaterThan(0);

    // 6c. route.prune_redundant removes detour + spur + redundant via while keeping pr_direct & protecting USB_DP
    const pruned = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.prune_redundant',
      params: {},
      apply: false,
      include_patch: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(pruned.ok).toBe(true);
    expect(pruned.meta.summary.connectivity_invariant_verified).toBe(true);
    expect(pruned.patch.deleteTrackIds).toContain('pr_detour_1');
    expect(pruned.patch.deleteTrackIds).toContain('pr_detour_2');
    expect(pruned.patch.deleteTrackIds).toContain('pr_detour_3');
    expect(pruned.patch.deleteTrackIds).toContain('pr_spur');
    expect(pruned.patch.deleteTrackIds).not.toContain('pr_direct');
    expect(pruned.patch.deleteTrackIds).not.toContain('usb_p_spur');
    expect(pruned.patch.deleteViaIds).toContain('pr_redundant_via');
    expect(pruned.meta.protected_nets.diff_pairs).toContain('USB_DP');

    // 6d. route.gloss_45 eliminates <0.25mm staircase & <60deg acute spike while locking pad anchors
    const glossed = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.gloss_45',
      params: { nets: ['SIG_GLOSS'] },
      apply: true,
      workspaceDir: ws,
      sceneOverride: scene,
    });
    expect(glossed.ok).toBe(true);
    expect(glossed.applied).toBe(true);
    expect(glossed.difftest.ok).toBe(true);
    expect(glossed.meta.summary.segments_reduced).toBeGreaterThan(0);
    expect(glossed.meta.summary.staircases_collapsed).toBeGreaterThan(0);
    expect(glossed.meta.summary.acute_angles_fixed).toBeGreaterThan(0);
    const newPts = glossed.patch.addTracks[0].pointsMm;
    expect(newPts[0]).toEqual([8, 42]);
    expect(newPts[newPts.length - 1]).toEqual([24, 42]);
  });

  // -------------------------------------------------------------------------
  // 7. RBAC Matrix Verification in defaultPolicy.ts
  // -------------------------------------------------------------------------
  test('7. RBAC enforces exact role matrix across all 10 new drafting rulers & route.edit_explicit', () => {
    const ws = makeTmp('eda-v34-rbac-');
    const { svc } = makeServiceWithSpy(makeScene(), ws);
    const { resolveToolsRunAllowedRoles } = createDefaultRoutePolicyResolver({
      blockFirst: svc,
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(),
      PCB_GATE_STATUS_ROLES: ['general'],
      PCB_CONSTRAINTS_READ_ROLES: ['general'],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });

    // pcb_layout allowed ONLY sandbox dry-run (apply=false) on place.relative, place.array, analyze.via_pockets, analyze.bundle_inspect, analyze.part_escape_hints
    for (const tid of [
      'place.relative',
      'place.array',
      'analyze.via_pockets',
      'analyze.bundle_inspect',
      'analyze.part_escape_hints',
    ]) {
      const dryRoles = resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: false });
      expect(dryRoles).toContain('pcb_layout');
      expect(dryRoles).toContain('pcb_floorplan');
      expect(dryRoles).toContain('general');

      const applyRoles = resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: true });
      expect(applyRoles).not.toContain('pcb_layout');
    }

    // pcb_review allowed ONLY read-only analyze.via_pockets, analyze.bundle_inspect, analyze.part_escape_hints (never apply=true or patch rulers)
    for (const tid of ['analyze.via_pockets', 'analyze.bundle_inspect', 'analyze.part_escape_hints']) {
      expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: false })).toContain('pcb_review');
      expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: false })).not.toContain('pcb_silkscreen');
      expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: true })).not.toContain('pcb_review');
    }
    for (const tid of ['place.relative', 'place.array', 'route.edit_explicit', 'route.qfn_escape']) {
      expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply: false })).not.toContain('pcb_review');
    }

    // Routing / explicit-edit rulers strictly owned by pcb_floorplan & general (NEVER pcb_layout / pcb_review / pcb_silkscreen)
    for (const tid of [
      'route.qfn_escape',
      'route.power_fanout',
      'route.bus_river',
      'route.prune_redundant',
      'route.gloss_45',
      'route.edit_explicit',
    ]) {
      for (const apply of [false, true]) {
        const roles = resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: tid, apply });
        expect(roles).toEqual(['pcb_floorplan', 'general']);
        expect(roles).not.toContain('pcb_layout');
        expect(roles).not.toContain('pcb_review');
        expect(roles).not.toContain('pcb_silkscreen');
      }
    }
  });

  // -------------------------------------------------------------------------
  // 8. C21 Scenario: analyze.part_escape_hints + Green-Box PNG + Auto-Attach
  // -------------------------------------------------------------------------
  test('8. analyze.part_escape_hints detects backwards C21 decap trapped by NFC_FD, finds rotate 180deg + P1 GND-pour pocket next to VSYS_3V0 via, renders PNG, and auto-attaches on unresolved route.rust_3d', async () => {
    const ws = makeTmp('eda-v34-c21-hints-');
    // Reproduces the exact C21 scenario:
    // - U4 has VSYS_3V0 (pin 10), NFC_FD (pin 11, unrouted/trapped), GND (pin 12) on its West edge.
    // - 2-pin 0402 decap C21 sits right next to U4.11(NFC_FD) facing BACKWARDS:
    //   Pin 1 (VSYS_3V0) is pointing AWAY (West) and Pin 2 (GND) is pointing EAST toward U4.10(VSYS_3V0),
    //   creating a direct ratline crossing!
    // - Just South/West sits an open Top-layer GND pour pocket directly adjacent to a VSYS_3V0 via!
    const scene = makeScene({
      widthMm: 45,
      heightMm: 35,
      parts: [
        makePart('U4', 24, 18, 4.0, 4.0, [
          { num: '10', net: 'VSYS_3V0', dx: -1.8, dy: 0.6, w: 0.45, h: 0.3 },
          { num: '11', net: 'NFC_FD', dx: -1.8, dy: 0.0, w: 0.45, h: 0.3 },
          { num: '12', net: 'GND', dx: -1.8, dy: -0.6, w: 0.45, h: 0.3 },
        ]),
        // C21 vertical & backwards: pad 1 (VSYS_3V0) at South (dy=-0.5) & pad 2 (GND) at North (dy=+0.5),
        // creating an X-crossing against U4.10(VSYS_3V0, North) & U4.12(GND, South) -> 180deg rotation untangles it!
        makePart('C21', 20.6, 18.0, 0.8, 1.6, [
          { num: '1', net: 'VSYS_3V0', dx: 0, dy: -0.5, w: 0.55, h: 0.45 },
          { num: '2', net: 'GND', dx: 0, dy: 0.5, w: 0.55, h: 0.45 },
        ]),
        // Unrouted NFC_FD destination on the far West
        makePart('U_MCU', 8, 18, 3.0, 3.0, [
          { num: '1', net: 'NFC_FD', dx: 1.2, dy: 0, w: 0.5, h: 0.5 },
          { num: '2', net: 'GND', dx: -1.2, dy: 0, w: 0.5, h: 0.5 },
        ]),
      ],
      vias: [
        // VSYS_3V0 via sitting just South-West of C21 near the open GND pour!
        makeVia('via_vsys_1', 'VSYS_3V0', 17.5, 15.6, 0.6, 0.3),
      ],
      pours: [
        {
          id: 'pour_gnd_top',
          net: 'GND',
          layer: 1,
          bounds: { minXNm: mm(14), minYNm: mm(12), maxXNm: mm(20), maxYNm: mm(16.8) },
        },
      ],
      tracks: [
        // Existing walls boxing in NFC_FD so single-layer route.rust_3d leaves NFC_FD unresolved
        makeTrack('c21_wall_n', 'OTHER_1', 1, 0.3, 19.0, 18.9, 23.0, 18.9),
        makeTrack('c21_wall_s', 'OTHER_2', 1, 0.3, 19.0, 17.1, 23.0, 17.1),
      ],
    });

    const { svc } = makeServiceWithSpy(scene, ws);

    // 8a. analyze.part_escape_hints finds C21 rotate 180deg + P1 empty pocket + renders ±5mm PNG
    const hintsRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'analyze.part_escape_hints',
      params: {
        nets: ['NFC_FD', 'VSYS_3V0'],
        radius_mm: 5.0,
        render_png: true,
      },
      workspaceDir: ws,
      sceneOverride: scene,
    });

    expect(hintsRes.ok).toBe(true);
    expect(hintsRes.result_kind).toBe('analyze');
    expect(hintsRes.analysis.count).toBeGreaterThan(0);
    const c21Hint = hintsRes.analysis.hints.find((h) => h.ref === 'C21');
    expect(c21Hint).toBeDefined();
    expect(c21Hint.rotateCandidate).toBeDefined();
    expect([90, 180, 270]).toContain(c21Hint.rotateCandidate.angleDeg);
    expect(c21Hint.rotateCandidate.crossingsAfter).toBeLessThanOrEqual(c21Hint.rotateCandidate.crossingsBefore);
    expect(c21Hint.rotateCandidate.ratlineAfterMm).toBeLessThan(c21Hint.rotateCandidate.ratlineBeforeMm);
    expect(c21Hint.pockets.length).toBeGreaterThan(0);
    expect(c21Hint.pockets[0].label).toBe('P1');
    expect(c21Hint.pockets.some((p) => p.gndInPour === true)).toBe(true);
    expect(String(c21Hint.summary)).toContain('C21');
    if (hintsRes.preview_png_base64) {
      expect(hintsRes.preview_png_base64.startsWith('iVBOR')).toBe(true);
    }

    // 8b. Auto-attach top-3 `single_part_escape_hints` onto route.rust_3d / place.rework_region receipts when unresolved > 0
    if (rustAvailable) {
      const routeRes = await svc.runTool({
        mode: 'tool',
        tool_id: 'route.rust_3d',
        params: {
          nets: ['NFC_FD'],
          layers: [1],
          allow_vias: false,
          track_width_mm: 0.2,
          clearance_mm: 0.15,
        },
        apply: false,
        workspaceDir: ws,
        sceneOverride: scene,
      });
      if ((routeRes.meta?.unresolved?.length ?? 0) > 0) {
        expect(Array.isArray(routeRes.single_part_escape_hints)).toBe(true);
        expect(routeRes.single_part_escape_hints.length).toBeGreaterThan(0);
        expect(routeRes.single_part_escape_hints.length).toBeLessThanOrEqual(3);
        expect(routeRes.single_part_escape_hints.some((h) => h.ref === 'C21')).toBe(true);
      }
    }
  });
});
