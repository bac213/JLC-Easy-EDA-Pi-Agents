import { describe, expect, test } from 'bun:test';
import {
  buildAddViasPatchFromScene,
  buildStitchGndViasPatchFromScene,
} from '../dist/pcb/pcbTrackMicroOps.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { BUILTIN_PCB_TOOLS } from '../dist/pcb/block-first/recipes.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';

const MM = 1_000_000;
const MM_TO_MIL = 39.37007874;
const boxNm = (x1, y1, x2, y2) => ({
  minXNm: Math.round(x1 * MM),
  minYNm: Math.round(y1 * MM),
  maxXNm: Math.round(x2 * MM),
  maxYNm: Math.round(y2 * MM),
});

function make2LayerPouredScene() {
  const mkPad = (id, num, net, x, y, w = 0.9, h = 0.9, layer = 1, holeMm = 0) => ({
    id,
    number: String(num),
    net,
    layer,
    xNm: Math.round(x * MM),
    yNm: Math.round(y * MM),
    bounds: boxNm(x - w / 2, y - h / 2, x + w / 2, y + h / 2),
    ...(holeMm > 0 ? { holeWidthNm: Math.round(holeMm * MM), holeHeightNm: Math.round(holeMm * MM), metallized: true } : {}),
  });

  const parts = [
    // Island 1: C10 & C11 at top-left (isolated top GND pads separated by signal trace)
    {
      id: 'comp_C11',
      ref: 'C11',
      name: 'C0603',
      layer: 1,
      rotation: 0,
      xNm: 12 * MM,
      yNm: 36 * MM,
      fixed: false,
      frame: boxNm(11, 34.5, 13, 37.5),
      bounds: boxNm(11, 34.5, 13, 37.5),
      pins: [
        mkPad('pad_C11_1', '1', 'VDD_SYS', 12, 36.8),
        mkPad('pad_C11_2', '2', 'GND', 12, 35.2),
      ],
    },
    {
      id: 'comp_C10',
      ref: 'C10',
      name: 'C0603',
      layer: 1,
      rotation: 0,
      xNm: 12 * MM,
      yNm: 31 * MM,
      fixed: false,
      frame: boxNm(11, 29.5, 13, 32.5),
      bounds: boxNm(11, 29.5, 13, 32.5),
      pins: [
        mkPad('pad_C10_1', '1', 'VDD_SYS', 12, 30.2),
        mkPad('pad_C10_2', '2', 'GND', 12, 31.8),
      ],
    },
    // Island 2: Adjacent pair R7 & Q1 at bottom-right (1.3mm apart -> can share 1 stitching via!)
    {
      id: 'comp_R7',
      ref: 'R7',
      name: 'R0603',
      layer: 1,
      rotation: 0,
      xNm: 41 * MM,
      yNm: 11 * MM,
      fixed: false,
      frame: boxNm(40, 10, 42, 12),
      bounds: boxNm(40, 10, 42, 12),
      pins: [
        mkPad('pad_R7_1', '1', 'DW01_CS', 40.3, 11),
        mkPad('pad_R7_2', '2', 'GND', 41.7, 11),
      ],
    },
    {
      id: 'comp_Q1',
      ref: 'Q1',
      name: 'FS8205A',
      layer: 1,
      rotation: 0,
      xNm: 44 * MM,
      yNm: 10 * MM,
      fixed: false,
      frame: boxNm(42.5, 8.5, 45.5, 11.5),
      bounds: boxNm(42.5, 8.5, 45.5, 11.5),
      pins: [
        mkPad('pad_Q1_1', '1', 'GND', 43.0, 11),
        mkPad('pad_Q1_2', '2', 'GND_BAT', 45.0, 9),
      ],
    },
    // PTH USB shell pin (already spans all layers -> should be treated as anchored when paired with SMD pad)
    {
      id: 'comp_J1',
      ref: 'J1',
      name: 'TYPE-C',
      layer: 1,
      rotation: 0,
      xNm: 10 * MM,
      yNm: 6 * MM,
      fixed: false,
      frame: boxNm(6, 3, 14, 9),
      bounds: boxNm(6, 3, 14, 9),
      pins: [
        mkPad('pad_J1_SH', '13', 'GND', 13, 6, 1.4, 1.4, 12, 0.9),
        mkPad('pad_J1_G', '1', 'GND', 10, 8.2, 0.6, 0.9, 1, 0),
      ],
    },
    // Mounting hole MH1 near top-left
    {
      id: 'comp_MH1',
      ref: 'MH1',
      name: 'M3_HOLE',
      layer: 1,
      rotation: 0,
      xNm: 4 * MM,
      yNm: 36 * MM,
      fixed: true,
      frame: boxNm(2.2, 34.2, 5.8, 37.8),
      bounds: boxNm(2.2, 34.2, 5.8, 37.8),
      pins: [],
      holes: [
        { id: 'hole_MH1', layer: 12, kind: 'npth', bounds: boxNm(2.4, 34.4, 5.6, 37.6) },
      ],
    },
  ];

  // Existing foreign signal track running right between C10/C11 and J1, plus an existing Bottom GND pour
  const tracks = [
    {
      id: 'tr_sig_1',
      net: 'LED_K',
      layer: 1,
      widthNm: Math.round(0.25 * MM),
      a: { xNm: 8 * MM, yNm: 33.5 * MM },
      b: { xNm: 22 * MM, yNm: 33.5 * MM },
    },
    // Opposing-layer (Bottom L2) foreign track running just south of R7/Q1 so stitch_gnd avoids it!
    {
      id: 'tr_bot_1',
      net: 'VBAT_1S',
      layer: 2,
      widthNm: Math.round(0.4 * MM),
      a: { xNm: 38 * MM, yNm: 9.2 * MM },
      b: { xNm: 47 * MM, yNm: 9.2 * MM },
    },
  ];

  const obstacles = [
    {
      id: 'pour_gnd_L2',
      type: 'Pour',
      net: 'GND',
      layer: 2,
      bounds: boxNm(0.5, 0.5, 49.5, 39.5),
    },
  ];

  return {
    target: { project: 'p555', pcb: 'pcb555', tab: 'tab555' },
    selected: [],
    board: boxNm(0, 0, 50, 40),
    outlineId: 'outline_1',
    silk: [],
    parts,
    obstacles,
    tracks,
    vias: [],
  };
}

describe('v28 Built-in via.add & via.stitch_gnd Tools', () => {
  test('1. BUILTIN_PCB_TOOLS registers via.add and via.stitch_gnd cleanly with valid schemas', () => {
    const byId = new Map(BUILTIN_PCB_TOOLS.map((t) => [t.tool_id, t]));
    expect(byId.has('via.add')).toBe(true);
    expect(byId.has('via.stitch_gnd')).toBe(true);
    expect(byId.get('via.add')?.kind).toBe('patch');
    expect(byId.get('via.stitch_gnd')?.kind).toBe('patch');
  });

  test('2. via.add places single shorthand via, auto-nudges off pads/tracks, adds octilinear pad bridge, and triggers rebuildCopper', () => {
    const scene = make2LayerPouredScene();

    // 2a. Exact placement in clean open area
    const exact = buildAddViasPatchFromScene(scene, {
      net: 'GND',
      x_mm: 25,
      y_mm: 20,
      hole_mm: 0.3,
      diameter_mm: 0.6,
    });
    expect(exact.placedVias.length).toBe(1);
    expect(exact.placedVias[0].pos_mm).toEqual([25, 20]);
    expect(exact.placedVias[0].shifted_mm).toBe(0);
    expect(exact.patch.addVias?.length).toBe(1);
    expect(exact.patch.rebuildCopper).toBe(true);
    expect(validatePcbPatchOffline(scene, exact.patch).ok).toBe(true);

    // 2b. Anchored to pad C11.2 without coords -> auto-finds legal off-pad via + octilinear Top bridge!
    const bridged = buildAddViasPatchFromScene(scene, {
      net: 'GND',
      ref: 'C11',
      pin: '2',
      hole_mm: 0.3,
      diameter_mm: 0.6,
    });
    expect(bridged.placedVias.length).toBe(1);
    expect(bridged.placedVias[0].bridged_from).toBe('C11.2');
    expect(bridged.placedVias[0].pad_gap_mm).toBeGreaterThanOrEqual(0.15 - 1e-3);
    expect(bridged.patch.addVias?.length).toBe(1);
    expect(bridged.patch.addTracks?.length).toBe(1);
    expect(bridged.patch.addTracks?.[0].layer).toBe(1);
    expect(bridged.patch.rebuildCopper).toBe(true);
    // Track endpoint must land EXACTLY on the new via center (v4.1 connectivity rule!)
    const viaPos = [bridged.patch.addVias[0].xMm, bridged.patch.addVias[0].yMm];
    const trackPts = bridged.patch.addTracks[0].pointsMm;
    expect(trackPts[trackPts.length - 1]).toEqual(viaPos);
    expect(validatePcbPatchOffline(scene, bridged.patch).ok).toBe(true);

    // 2c. Rejects invalid annular ring (< 0.10mm diameter - hole)
    expect(() =>
      buildAddViasPatchFromScene(scene, { net: 'GND', x_mm: 25, y_mm: 20, hole_mm: 0.3, diameter_mm: 0.35 }),
    ).toThrow(/规格非法/);
  });

  test('3. via.stitch_gnd auto-stitches isolated GND islands from live ratlines, skips anchored PTH, shares via across R7+Q1, avoids bottom trace & rebuilds copper', () => {
    const scene = make2LayerPouredScene();
    const liveRatlines = [
      // Island C11.2 <-> C10.2 (separated by LED_K trace at y=33.5 -> needs 2 separate vias, one per side!)
      {
        net: 'GND',
        startId: 'pad_C11_2',
        endId: 'pad_C10_2',
        start: { x: 12 * MM_TO_MIL, y: 35.2 * MM_TO_MIL },
        end: { x: 12 * MM_TO_MIL, y: 31.8 * MM_TO_MIL },
      },
      // Island R7.2 <-> Q1.1 (1.3mm apart on same side -> shares 1 via with 2 short bridges!)
      {
        net: 'GND',
        startId: 'pad_R7_2',
        endId: 'pad_Q1_1',
        start: { x: 41.7 * MM_TO_MIL, y: 11 * MM_TO_MIL },
        end: { x: 43.0 * MM_TO_MIL, y: 11 * MM_TO_MIL },
      },
      // J1.1 (SMD) <-> J1.13 (PTH shell) -> skips PTH J1.13, stitches only SMD J1.1!
      {
        net: 'GND',
        startId: 'pad_J1_G',
        endId: 'pad_J1_SH',
        start: { x: 10 * MM_TO_MIL, y: 8.2 * MM_TO_MIL },
        end: { x: 13 * MM_TO_MIL, y: 6 * MM_TO_MIL },
      },
    ];

    const res = buildStitchGndViasPatchFromScene(scene, {}, null, liveRatlines);
    expect(res.net).toBe('GND');
    expect(res.skippedPads.length).toBe(0);
    // 5 SMD isolated pads stitched (C11.2, C10.2, R7.2, Q1.1, J1.1); J1.13 (PTH) skipped!
    expect(res.stitchedPads.map((s) => s.pad).sort()).toEqual(['C10.2', 'C11.2', 'J1.1', 'Q1.1', 'R7.2']);
    expect(res.stitchedPads.some((s) => s.pad === 'J1.13')).toBe(false);
    // R7.2 and Q1.1 share 1 via -> total vias <= 4 for 5 pads!
    expect(res.stitchedPads.some((s) => s.reused_via)).toBe(true);
    expect(res.viasPlaced).toBeLessThan(res.stitchedPads.length);
    expect(res.bridgesAdded).toBe(5);
    expect(res.patch.rebuildCopper).toBe(true);

    // Every placed via stays strictly clear of the Bottom VBAT_1S trace at y=9.2 (width 0.4 -> half 0.2 + via 0.3 + clr 0.15 = 0.65mm)
    for (const v of res.patch.addVias ?? []) {
      if (v.xMm >= 37 && v.xMm <= 48) {
        expect(Math.abs(v.yMm - 9.2)).toBeGreaterThanOrEqual(0.64);
      }
    }

    // Must pass full offline patch validation
    const val = validatePcbPatchOffline(scene, res.patch);
    expect(val.ok).toBe(true);
  });

  test('4. BlockFirstService executes via.stitch_gnd via runNativeOp ratlines for pcb_floorplan and RBAC-blocks it for pcb_silkscreen', async () => {
    const scene = make2LayerPouredScene();
    let nativeRatlineCalls = 0;
    const mockPatchService = {
      resolveLockedRefs: () => new Set(),
      captureLiveScene: async () => ({ scene, stamp: 's1' }),
      stagePatch: async ({ patch }) => ({ staged_id: 'stg_test_via', validation: { ok: true, errors: [], warnings: [] }, patch }),
      runNativeOp: async ({ op }) => {
        if (op.action === 'ratlines') {
          nativeRatlineCalls++;
          return {
            ok: true,
            unroutedCount: 1,
            ratlines: [
              {
                net: 'GND',
                startId: 'pad_R7_2',
                endId: 'pad_Q1_1',
                start: { x: 41.7 * MM_TO_MIL, y: 11 * MM_TO_MIL },
                end: { x: 43.0 * MM_TO_MIL, y: 11 * MM_TO_MIL },
              },
            ],
          };
        }
        return { ok: true };
      },
    };

    const svc = createBlockFirstService({ patchService: mockPatchService });

    // pcb_floorplan succeeds and pulls live ratlines automatically!
    const runRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'via.stitch_gnd',
      params: {},
      callerRole: 'pcb_floorplan',
      sceneOverride: scene,
    });
    expect(runRes.ok).toBe(true);
    expect(nativeRatlineCalls).toBe(1);
    expect(runRes.meta?.vias_placed).toBeGreaterThanOrEqual(1);
    expect(runRes.meta?.bridges_added).toBe(2);

    // Daemon RBAC: via.add & via.stitch_gnd allowed for pcb_floorplan/general, strictly blocked for pcb_silkscreen & pcb_review!
    const { resolveToolsRunAllowedRoles } = createDefaultRoutePolicyResolver({
      blockFirst: {
        getToolSpec: (id) => (id === 'via.add' || id === 'via.stitch_gnd' ? { kind: 'patch' } : null),
      },
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(['/health']),
      PCB_GATE_STATUS_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_CONSTRAINTS_READ_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });
    const addRoles = resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'via.add', apply: true });
    const stitchRoles = resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'via.stitch_gnd', apply: true });
    expect(addRoles).toContain('pcb_floorplan');
    expect(addRoles).not.toContain('pcb_silkscreen');
    expect(addRoles).not.toContain('pcb_review');
    expect(stitchRoles).toContain('pcb_floorplan');
    expect(stitchRoles).not.toContain('pcb_silkscreen');
    expect(stitchRoles).not.toContain('pcb_review');
  });
});
