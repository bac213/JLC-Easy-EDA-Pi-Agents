import { describe, expect, test } from 'bun:test';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { runPcbDfmOnScene } from '../dist/pcb/pcbDfmService.js';
import {
  buildAddViasPatchFromScene,
  buildGlossTracksPatchFromScene,
  buildNudgeViaOffPadPatchFromScene,
  buildStitchGndViasPatchFromScene,
  collectAllDrillKeepouts,
  sampleQuadraticBezierCorner,
} from '../dist/pcb/pcbTrackMicroOps.js';
import { findEdaCoreBinary } from '../dist/pcb/rustCoreBridge.js';

const mm = (v) => Math.round(v * 1e6);

function makePin(id, number, net, xMm, yMm, wMm = 1.0, hMm = 1.0, layer = 1, extra = {}) {
  return {
    id,
    number: String(number),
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

function makeTrack(id, net, layer, axMm, ayMm, bxMm, byMm, widthMm = 0.25) {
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

function makeScene({ parts, tracks = [], vias = [], obstacles = [], boardW = 40, boardH = 30 }) {
  return {
    target: { project: 'proj-v28-ds', pcb: 'pcb-v28-ds', tab: 'tab-v28-ds' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(boardW), maxYNm: mm(boardH) },
    outlineId: 'outline_1',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: mm(boardW), yNm: 0 },
      { xNm: mm(boardW), yNm: mm(boardH) },
      { xNm: 0, yNm: mm(boardH) },
    ],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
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
    copperPours: [],
  };
}

function interiorAngleDegMm(a, c, b) {
  const ux = a[0] - c[0];
  const uy = a[1] - c[1];
  const vx = b[0] - c[0];
  const vy = b[1] - c[1];
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu < 1e-6 || lv < 1e-6) return 180;
  const cos = Math.max(-1, Math.min(1, (ux * vx + uy * vy) / (lu * lv)));
  return (Math.acos(cos) * 180) / Math.PI;
}

describe('Via-to-drill avoidance & Auto-45 / Bezier track smoothing', () => {
  test('1. JLC-DFM #106 catches same-net GND via crowding Type-C plated slot J1.14 and passes once clear', () => {
    // Exact geometry mirroring the screenshot: Type-C shell plated slot pad J1.14 (GND) + SMD pin B1A12 (GND)
    const j1 = makePart('J1', 'TYPE_C_16P', 15, 6, 9, 6, [
      makePin('j1_14', '14', 'GND', 15, 6, 1.2, 2.2, 12, {
        holeWidthNm: mm(0.6),
        holeHeightNm: mm(1.6),
        metallized: true,
      }),
      makePin('j1_b1a12', 'B1A12', 'GND', 13.0, 6.4, 0.7, 1.0, 1),
    ]);

    // Defective same-net GND via right on top of J1.14 slot edge (cu gap = 0.05 mm, wall gap = 0.50 mm)
    const badVia = makeVia('via_bad_slot', 'GND', 15.0, 7.45, 0.3, 0.6);
    const badDfm = runPcbDfmOnScene(makeScene({ parts: [j1], vias: [badVia] }), { scope: 'electrical' });
    expect(badDfm.verdict).toBe('fail');
    const drillFindings = badDfm.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance');
    expect(drillFindings.length).toBeGreaterThanOrEqual(1);
    expect(drillFindings[0].severity).toBe('blocker');
    expect(drillFindings[0].refs).toContain('J1');
    const tkt = badDfm.repair_tickets.find((t) => t.code === 'jlc_via_to_drill_clearance');
    expect(tkt).toBeDefined();
    expect(tkt.repair_hint).toBe('live_micro');

    // Clean GND via placed safely clear of J1.14 (y=8.2 -> wall gap 1.25mm, copper gap 0.80mm)
    const okVia = makeVia('via_ok_slot', 'GND', 15.0, 8.2, 0.3, 0.6);
    const okDfm = runPcbDfmOnScene(makeScene({ parts: [j1], vias: [okVia] }), { scope: 'electrical' });
    const okDrillFindings = okDfm.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance');
    expect(okDrillFindings.length).toBe(0);
  });

  test('2. via.add, via.stitch_gnd & via.nudge_off_pad enforce mechanical drill/slot clearance even for same-net GND', () => {
    const j1 = makePart('J1', 'TYPE_C_16P', 15, 6, 9, 6, [
      makePin('j1_14', '14', 'GND', 15, 6, 1.2, 2.2, 12, {
        holeWidthNm: mm(0.6),
        holeHeightNm: mm(1.6),
        metallized: true,
      }),
      makePin('j1_b1a12', 'B1A12', 'GND', 12.8, 6.4, 0.7, 1.0, 1),
    ]);
    const scene = makeScene({ parts: [j1] });
    const keepouts = collectAllDrillKeepouts(scene);
    expect(keepouts.length).toBe(1);
    expect(keepouts[0].isSlotOrLarge).toBe(true);

    // 2a. via.add at (15.0, 7.45) with auto_nudge_mm=0 MUST refuse even when allow_via_in_pad=true
    const strictReject = buildAddViasPatchFromScene(scene, {
      net: 'GND',
      x_mm: 15.0,
      y_mm: 7.45,
      auto_nudge_mm: 0,
      allow_via_in_pad: true,
    });
    expect(strictReject.placedVias.length).toBe(0);
    expect(strictReject.skippedVias.length).toBe(1);
    expect(strictReject.skippedVias[0].reason).toContain('J1.14');

    // 2b. via.add with auto_nudge_mm=1.5 automatically shifts clear of J1.14 slot
    const nudgedAdd = buildAddViasPatchFromScene(scene, {
      net: 'GND',
      x_mm: 15.0,
      y_mm: 7.45,
      auto_nudge_mm: 1.5,
    });
    expect(nudgedAdd.placedVias.length).toBe(1);
    const [vx, vy] = nudgedAdd.placedVias[0].pos_mm;
    const dfmAfterAdd = runPcbDfmOnScene(
      makeScene({ parts: [j1], vias: [makeVia('v_added', 'GND', vx, vy, 0.3, 0.6)] }),
      { scope: 'electrical' },
    );
    expect(dfmAfterAdd.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance').length).toBe(0);

    // 2c. via.nudge_off_pad automatically detects and moves the slot-crowding GND via + reconnects incident traces
    const badScene = makeScene({
      parts: [j1],
      vias: [makeVia('via_bad', 'GND', 15.0, 7.45, 0.3, 0.6)],
      tracks: [makeTrack('t_gnd1', 'GND', 1, 12.8, 6.4, 15.0, 7.45, 0.25)],
    });
    const nudgeRes = buildNudgeViaOffPadPatchFromScene(badScene, { max_shift_mm: 1.8 });
    expect(nudgeRes.nudgedVias.length).toBe(1);
    expect(nudgeRes.nudgedVias[0].offending_pad).toContain('J1.14');
    expect(nudgeRes.nudgedVias[0].reconnected_tracks).toBe(1);
    const [nx, ny] = nudgeRes.nudgedVias[0].to_mm;
    const dfmAfterNudge = runPcbDfmOnScene(
      makeScene({ parts: [j1], vias: [makeVia('v_nudged', 'GND', nx, ny, 0.3, 0.6)] }),
      { scope: 'electrical' },
    );
    expect(dfmAfterNudge.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance').length).toBe(0);

    // 2d. via.stitch_gnd for J1.B1A12 places a via safely clear of J1.14
    const stitchRes = buildStitchGndViasPatchFromScene(scene, { pads: ['J1.B1A12'] });
    expect(stitchRes.viasPlaced).toBe(1);
    const [sx, sy] = stitchRes.stitchedPads[0].via_pos_mm;
    const dfmAfterStitch = runPcbDfmOnScene(
      makeScene({ parts: [j1], vias: [makeVia('v_stitch', 'GND', sx, sy, 0.3, 0.6)] }),
      { scope: 'electrical' },
    );
    expect(dfmAfterStitch.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance').length).toBe(0);
  });

  test('3. route.gloss_tracks supports both crisp auto-45 chamfer and idempotent obstacle-safe quadratic Bezier curves', () => {
    const p1 = makePart('U1', 'TP', 6, 6, 1.4, 1.4, [makePin('u1_1', 1, 'SIG_L', 6, 6, 0.9, 0.9, 1)]);
    const p2 = makePart('U2', 'TP', 20, 18, 1.4, 1.4, [makePin('u2_1', 1, 'SIG_L', 20, 18, 0.9, 0.9, 1)]);
    // Raw 90-degree L-corner trace
    const rawTracks = [
      makeTrack('t1', 'SIG_L', 1, 6, 6, 6, 18, 0.3),
      makeTrack('t2', 'SIG_L', 1, 6, 18, 20, 18, 0.3),
    ];
    const scene = makeScene({ parts: [p1, p2], tracks: rawTracks });

    // 3a. chamfer45 mode
    const c45 = buildGlossTracksPatchFromScene(scene, { corner_style: 'chamfer45', chamfer_mm: 0.6 });
    expect(c45.cornerStyle).toBe('chamfer45');
    expect(c45.chamferedCorners).toBe(1);
    const pts45 = c45.patch.addTracks[0].pointsMm;
    expect(pts45.length).toBe(4);
    for (let i = 1; i + 1 < pts45.length; i++) {
      const ang = interiorAngleDegMm(pts45[i - 1], pts45[i], pts45[i + 1]);
      expect(ang).toBeGreaterThan(130);
      expect(ang).toBeLessThan(140);
    }

    // 3b. bezier mode: tangent-continuous quadratic Bezier curve with zero acute angles & idempotent re-run
    const sample = sampleQuadraticBezierCorner({ xNm: 0, yNm: 0 }, { xNm: 0, yNm: mm(1) }, { xNm: mm(1), yNm: mm(1) }, 6);
    expect(sample.length).toBe(7);
    expect(sample[3].xNm).toBe(mm(0.25));
    expect(sample[3].yNm).toBe(mm(0.75));

    const bez = buildGlossTracksPatchFromScene(scene, {
      corner_style: 'bezier',
      bezier_radius_mm: 0.9,
      bezier_segments: 6,
    });
    expect(bez.cornerStyle).toBe('bezier');
    expect(bez.smoothedCurves).toBe(1);
    const ptsBez = bez.patch.addTracks[0].pointsMm;
    expect(ptsBez.length).toBeGreaterThanOrEqual(7);
    for (let i = 1; i + 1 < ptsBez.length; i++) {
      const ang = interiorAngleDegMm(ptsBez[i - 1], ptsBez[i], ptsBez[i + 1]);
      expect(ang).toBeGreaterThan(150);
    }

    // Convert Bezier polyline to SceneTracks -> re-running bezier gloss MUST be idempotent (0 changes) and pass DFM!
    const bezSceneTracks = [];
    for (let i = 0; i + 1 < ptsBez.length; i++) {
      bezSceneTracks.push(
        makeTrack(`bt_${i}`, 'SIG_L', 1, ptsBez[i][0], ptsBez[i][1], ptsBez[i + 1][0], ptsBez[i + 1][1], 0.3),
      );
    }
    const bezScene = makeScene({ parts: [p1, p2], tracks: bezSceneTracks });
    const bezSecond = buildGlossTracksPatchFromScene(bezScene, {
      corner_style: 'bezier',
      bezier_radius_mm: 0.9,
      bezier_segments: 6,
    });
    expect(bezSecond.glossedChains).toBe(0);
    expect(bezSecond.smoothedCurves).toBe(0);

    const dfmBez = runPcbDfmOnScene(bezScene, { scope: 'electrical' });
    expect(dfmBez.findings.filter((f) => f.code === 'jlc_acute_angle').length).toBe(0);
  });

  test('4. Real Rust ROUTE3D (route.rust_3d) avoids PTH slot drills for vias AND auto-smooths tracks in both chamfer45 & bezier modes', async () => {
    const bin = findEdaCoreBinary();
    expect(bin).toBeTruthy();

    // Scene with a plated slot J1.14 (GND) and a Top-layer foreign copper wall forcing SIG_X to drop a via
    const j1 = makePart('J1', 'TYPE_C_16P', 18, 12, 5, 5, [
      makePin('j1_14', '14', 'GND', 18, 12, 1.2, 2.2, 12, {
        holeWidthNm: mm(0.6),
        holeHeightNm: mm(1.6),
        metallized: true,
      }),
    ]);
    const u1 = makePart('U1', 'TP', 10, 12, 1.4, 1.4, [makePin('u1_1', 1, 'SIG_X', 10, 12, 0.9, 0.9, 1)]);
    const u2 = makePart('U2', 'TP', 26, 20, 1.4, 1.4, [makePin('u2_1', 1, 'SIG_X', 26, 20, 0.9, 0.9, 1)]);
    // Foreign Top-layer blocker wall between x=15 and x=16 spanning full Y so SIG_X MUST place a via to cross on Bottom
    const wall = {
      id: 'wall_top',
      type: 'Line',
      net: 'OTHER_NET',
      layer: 1,
      bounds: { minXNm: mm(15.2), minYNm: mm(2), maxXNm: mm(15.8), maxYNm: mm(28) },
    };
    const scene = makeScene({ parts: [j1, u1, u2], obstacles: [wall] });

    // 4a. Default auto-smooth (`chamfer45`) + Rust via drill-avoidance
    const routed45 = await buildRoute3DPatchFromScene(scene, {
      nets: ['SIG_X'],
      layers: [1, 2],
      allow_vias: true,
      track_width_mm: 0.25,
      clearance_mm: 0.15,
    });
    expect(routed45.unresolved.length).toBe(0);
    expect(routed45.cornerStyle).toBe('chamfer45');
    expect((routed45.patch.addVias ?? []).length).toBeGreaterThanOrEqual(1);

    // Every via placed by Rust ROUTE3D must respect JLC-DFM #106 drill-to-drill clearance around J1.14!
    const routedVias = (routed45.patch.addVias ?? []).map((v, i) =>
      makeVia(`rv_${i}`, v.net, v.xMm, v.yMm, v.holeMm, v.diameterMm),
    );
    const dfm45 = runPcbDfmOnScene(makeScene({ parts: [j1, u1, u2], vias: routedVias }), { scope: 'electrical' });
    expect(dfm45.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance').length).toBe(0);

    // 4b. Bezier auto-smooth directly from `route.rust_3d(corner_style="bezier")`
    const routedBez = await buildRoute3DPatchFromScene(scene, {
      nets: ['SIG_X'],
      layers: [1, 2],
      allow_vias: true,
      track_width_mm: 0.25,
      clearance_mm: 0.15,
      corner_style: 'bezier',
      bezier_radius_mm: 0.7,
      bezier_segments: 6,
    });
    expect(routedBez.unresolved.length).toBe(0);
    expect(routedBez.cornerStyle).toBe('bezier');
    expect(routedBez.smoothedCurves).toBeGreaterThanOrEqual(1);

    // Feed all Bezier tracks + vias into JLC-DFM -> zero acute angles, zero via-to-drill blockers!
    const bezTracks = [];
    let tid = 0;
    for (const tr of routedBez.patch.addTracks ?? []) {
      for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
        bezTracks.push(
          makeTrack(`rbt_${++tid}`, tr.net, tr.layer, tr.pointsMm[i][0], tr.pointsMm[i][1], tr.pointsMm[i + 1][0], tr.pointsMm[i + 1][1], tr.widthMm),
        );
      }
    }
    const bezVias = (routedBez.patch.addVias ?? []).map((v, i) =>
      makeVia(`rbv_${i}`, v.net, v.xMm, v.yMm, v.holeMm, v.diameterMm),
    );
    const dfmBez = runPcbDfmOnScene(makeScene({ parts: [j1, u1, u2], tracks: bezTracks, vias: bezVias }), {
      scope: 'electrical',
    });
    expect(dfmBez.findings.filter((f) => f.code === 'jlc_acute_angle').length).toBe(0);
    expect(dfmBez.findings.filter((f) => f.code === 'jlc_via_to_drill_clearance').length).toBe(0);
  });
});
