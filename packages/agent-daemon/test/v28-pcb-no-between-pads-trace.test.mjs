import { describe, expect, test } from 'bun:test';
import {
  collectSmdBodyGapKeepoutHints,
  computeTwoPinSmdBodyGapNm,
  findEdaCoreBinary,
} from '../dist/pcb/rustCoreBridge.js';
import { buildRoute3DPatchFromScene } from '../dist/pcb/block-first/patchBuilders.js';
import { runPcbDfmOnScene } from '../dist/pcb/pcbDfmService.js';
import {
  buildAddViasPatchFromScene,
  buildGlossTracksPatchFromScene,
} from '../dist/pcb/pcbTrackMicroOps.js';

const mm = (v) => Math.round(v * 1e6);

function makePin(id, number, net, xMm, yMm, wMm = 1.2, hMm = 1.0, layer = 1) {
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

function makeScene({ parts, tracks = [], vias = [], boardW = 40, boardH = 30 }) {
  return {
    target: { project: 'proj-nbp', pcb: 'pcb-nbp', tab: 'tab-nbp' },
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
    obstacles: [],
    tracks,
    vias,
    copperPours: [],
  };
}

function segIntersectsBoxNm(ax, ay, bx, by, box) {
  if (Math.max(ax, bx) < box.minXNm || Math.min(ax, bx) > box.maxXNm) return false;
  if (Math.max(ay, by) < box.minYNm || Math.min(ay, by) > box.maxYNm) return false;
  if (
    (ax >= box.minXNm && ax <= box.maxXNm && ay >= box.minYNm && ay <= box.maxYNm) ||
    (bx >= box.minXNm && bx <= box.maxXNm && by >= box.minYNm && by <= box.maxYNm)
  ) {
    return true;
  }
  const dx = bx - ax;
  const dy = by - ay;
  let t0 = 0;
  let t1 = 1;
  const checks = [
    [-dx, ax - box.minXNm],
    [dx, box.maxXNm - ax],
    [-dy, ay - box.minYNm],
    [dy, box.maxYNm - ay],
  ];
  for (const [p, q] of checks) {
    if (p === 0) {
      if (q < 0) return false;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

describe('No between-SMD-pads traces (禁止盘中线)', () => {
  test('1. computeTwoPinSmdBodyGapNm detects horizontal, vertical, and 45-deg 2-pin SMD gaps while skipping multi-pin & same-net', () => {
    // Vertical 0805/1206 resistor/cap matching screenshot: pad 1 ($2N14) above, pad 2 (GND) below
    const cVert = makePart('C9', 'C0805', 20, 15, 1.4, 3.2, [
      makePin('c9_1', 1, '$2N14', 20, 16.05, 1.2, 1.0, 1),
      makePin('c9_2', 2, 'GND', 20, 13.95, 1.2, 1.0, 1),
    ]);
    const gapV = computeTwoPinSmdBodyGapNm(cVert);
    expect(gapV).toBeDefined();
    expect(gapV.layer).toBe(1);
    expect(gapV.rawGap.minYNm).toBe(mm(14.45));
    expect(gapV.rawGap.maxYNm).toBe(mm(15.55));
    // Strictly inset from both pads so pad exits are never blocked
    expect(gapV.keepoutBox.minYNm).toBeGreaterThan(cVert.pins[1].bounds.maxYNm);
    expect(gapV.keepoutBox.maxYNm).toBeLessThan(cVert.pins[0].bounds.minYNm);

    // Horizontal 0603 resistor on Bottom layer
    const rHoriz = makePart('R12', 'R0603', 10, 10, 2.6, 1.0, [
      makePin('r12_1', 1, 'NET_A', 9.2, 10, 0.8, 0.9, 2),
      makePin('r12_2', 2, 'NET_B', 10.8, 10, 0.8, 0.9, 2),
    ], 2);
    const gapH = computeTwoPinSmdBodyGapNm(rHoriz);
    expect(gapH).toBeDefined();
    expect(gapH.layer).toBe(2);
    expect(gapH.keepoutBox.minXNm).toBeGreaterThan(rHoriz.pins[0].bounds.maxXNm);
    expect(gapH.keepoutBox.maxXNm).toBeLessThan(rHoriz.pins[1].bounds.minXNm);

    // 45-degree rotated LED/resistor (e.g. D5/R16 on a circular LED ring)
    const dDiag = makePart('D5', 'LED0805', 25, 15, 2.5, 2.5, [
      makePin('d5_1', 1, 'LED_A', 24.1, 15.9, 0.9, 0.9, 1),
      makePin('d5_2', 2, 'LED_K', 25.9, 14.1, 0.9, 0.9, 1),
    ]);
    const gapD = computeTwoPinSmdBodyGapNm(dDiag);
    expect(gapD).toBeDefined();
    expect(gapD.keepoutBox.minXNm).toBeLessThan(mm(25));
    expect(gapD.keepoutBox.maxXNm).toBeGreaterThan(mm(25));

    // Multi-pin IC / USB-C must NOT get a 2-pin body keepout
    const ic = makePart('J1', 'USB_C', 10, 5, 8, 6, [
      makePin('j1_1', 1, 'VBUS', 8, 7, 0.5, 1.0, 1),
      makePin('j1_2', 2, 'GND', 10, 7, 0.5, 1.0, 1),
      makePin('j1_3', 3, 'VBUS', 12, 7, 0.5, 1.0, 1),
    ]);
    expect(computeTwoPinSmdBodyGapNm(ic)).toBeUndefined();

    // Same-net 2-pin jumper / non-BOM part skipped
    const jumper = makePart('JP1', 'R0603', 5, 5, 2.6, 1.0, [
      makePin('jp_1', 1, 'GND', 4.2, 5, 0.8, 0.9, 1),
      makePin('jp_2', 2, 'GND', 5.8, 5, 0.8, 0.9, 1),
    ]);
    expect(computeTwoPinSmdBodyGapNm(jumper)).toBeUndefined();

    const hints = collectSmdBodyGapKeepoutHints([cVert, rHoriz, dDiag, ic, jumper]);
    expect(hints.length).toBe(3);
    expect(hints.every((h) => h.kind === 'keepout' && h.allowNet === '')).toBe(true);
  });

  test('2. Real Rust ROUTE3D (route.rust_3d) routes cleanly around a 2-pin SMD instead of slicing between its pads, without blocking pad exits', async () => {
    const bin = findEdaCoreBinary();
    expect(bin).toBeTruthy();

    // Vertical 2-pin SMD C9 positioned squarely across the straight path between U1.1 and U2.1!
    // Gap between C9.1 and C9.2 is 1.1 mm (y = 14.45..15.55), wide enough that WITHOUT HINT_KEEPOUT
    // a 0.20mm trace with 0.15mm clearance would shoot straight through y = 15.0!
    const c9 = makePart('C9', 'C1206', 20, 15, 1.6, 3.4, [
      makePin('c9_1', 1, '$2N14', 20, 16.05, 1.2, 1.0, 1),
      makePin('c9_2', 2, 'GND', 20, 13.95, 1.2, 1.0, 1),
    ]);
    const u1 = makePart('U1', 'TP', 13, 15, 1.4, 1.4, [
      makePin('u1_1', 1, 'SIG_PASS', 13, 15, 0.9, 0.9, 1),
    ]);
    const u2 = makePart('U2', 'TP', 27, 15, 1.4, 1.4, [
      makePin('u2_1', 1, 'SIG_PASS', 27, 15, 0.9, 0.9, 1),
    ]);
    const r11 = makePart('R11', 'R0603', 26, 17, 1.4, 2.6, [
      makePin('r11_1', 1, '$2N14', 26, 16.05, 0.9, 0.9, 1),
      makePin('r11_2', 2, 'NET_OTHER', 26, 17.95, 0.9, 0.9, 1),
    ]);

    const scene = makeScene({ parts: [c9, u1, u2, r11] });
    const c9Gap = computeTwoPinSmdBodyGapNm(c9);
    expect(c9Gap).toBeDefined();

    // Force single-layer L1 routing (no vias) so router MUST detour around C9 rather than cutting between pads
    const res = await buildRoute3DPatchFromScene(scene, {
      nets: ['SIG_PASS', '$2N14'],
      layers: [1],
      allow_vias: false,
      track_width_mm: 0.2,
      clearance_mm: 0.15,
    });

    expect(res.unresolved.length).toBe(0);
    const addTracks = res.patch.addTracks ?? [];
    expect(addTracks.length).toBeGreaterThan(0);

    const sigTracks = addTracks.filter((t) => t.net === 'SIG_PASS' && t.layer === 1);
    const net14Tracks = addTracks.filter((t) => t.net === '$2N14' && t.layer === 1);
    expect(sigTracks.length).toBeGreaterThan(0);
    expect(net14Tracks.length).toBeGreaterThan(0);

    // Verify ZERO segments cut through C9's inter-pad keepoutBox!
    for (const tr of addTracks) {
      if (tr.layer !== 1) continue;
      for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
        const [x1, y1] = tr.pointsMm[i];
        const [x2, y2] = tr.pointsMm[i + 1];
        const hitsGap = segIntersectsBoxNm(mm(x1), mm(y1), mm(x2), mm(y2), c9Gap.keepoutBox);
        expect(hitsGap).toBe(false);
      }
    }

    // And feed the routed tracks into JLC-DFM to prove zero `smd_between_pads_trace` violations!
    const routedSceneTracks = [];
    let tid = 0;
    for (const tr of addTracks) {
      for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
        routedSceneTracks.push(
          makeTrack(`tr_${++tid}`, tr.net, tr.layer, tr.pointsMm[i][0], tr.pointsMm[i][1], tr.pointsMm[i + 1][0], tr.pointsMm[i + 1][1], tr.widthMm),
        );
      }
    }
    const dfmClean = runPcbDfmOnScene(makeScene({ parts: [c9, u1, u2, r11], tracks: routedSceneTracks }), {
      scope: 'electrical',
    });
    const cleanBetweenPads = dfmClean.findings.filter((f) => f.code === 'smd_between_pads_trace');
    expect(cleanBetweenPads.length).toBe(0);
  });

  test('3. JLC-DFM #105 (smd_between_pads_trace) blocks same-layer between-pads trace and ignores opposite-layer trace', () => {
    const c9 = makePart('C9', 'C1206', 20, 15, 1.6, 3.4, [
      makePin('c9_1', 1, '$2N14', 20, 16.05, 1.2, 1.0, 1),
      makePin('c9_2', 2, 'GND', 20, 13.95, 1.2, 1.0, 1),
    ]);
    const u1 = makePart('U1', 'TP', 13, 15, 1.4, 1.4, [makePin('u1_1', 1, 'SIG_PASS', 13, 15, 0.9, 0.9, 1)]);
    const u2 = makePart('U2', 'TP', 27, 15, 1.4, 1.4, [makePin('u2_1', 1, 'SIG_PASS', 27, 15, 0.9, 0.9, 1)]);

    // Defective Top-layer trace passing straight between C9.1 and C9.2 (exact screenshot reproduction)
    const badReport = runPcbDfmOnScene(
      makeScene({
        parts: [c9, u1, u2],
        tracks: [makeTrack('t_bad', 'SIG_PASS', 1, 13, 15, 27, 15, 0.2)],
      }),
      { scope: 'electrical' },
    );
    expect(badReport.verdict).toBe('fail');
    const badFindings = badReport.findings.filter((f) => f.code === 'smd_between_pads_trace');
    expect(badFindings.length).toBe(1);
    expect(badFindings[0].severity).toBe('blocker');
    expect(badFindings[0].refs).toContain('C9');
    expect(badFindings[0].net).toBe('SIG_PASS');
    const ticket = badReport.repair_tickets.find((t) => t.code === 'smd_between_pads_trace');
    expect(ticket).toBeDefined();
    expect(ticket.repair_hint).toBe('live_micro');

    // Bottom-layer (L2) trace under Top-layer C9 is completely legal (no solder-bridge risk!)
    const okBottomReport = runPcbDfmOnScene(
      makeScene({
        parts: [c9, u1, u2],
        tracks: [makeTrack('t_bot', 'SIG_PASS', 2, 13, 15, 27, 15, 0.2)],
      }),
      { scope: 'electrical' },
    );
    const botFindings = okBottomReport.findings.filter((f) => f.code === 'smd_between_pads_trace');
    expect(botFindings.length).toBe(0);
  });

  test('4. Micro-ops (route.gloss_tracks & via.add) never cut across a 2-pin SMD inter-pad gap', () => {
    const c9 = makePart('C9', 'C1206', 20, 15, 1.6, 3.4, [
      makePin('c9_1', 1, '$2N14', 20, 16.05, 1.2, 1.0, 1),
      makePin('c9_2', 2, 'GND', 20, 13.95, 1.2, 1.0, 1),
    ]);
    const u1 = makePart('U1', 'TP', 16, 15, 1.4, 1.4, [makePin('u1_1', 1, 'SIG_PASS', 16, 15, 0.9, 0.9, 1)]);
    const u2 = makePart('U2', 'TP', 24, 15, 1.4, 1.4, [makePin('u2_1', 1, 'SIG_PASS', 24, 15, 0.9, 0.9, 1)]);

    // Clean detour around the top of C9 — glossing MUST NOT short-circuit this chord straight through C9's gap!
    const detourTracks = [
      makeTrack('g1', 'SIG_PASS', 1, 16, 15, 16, 18.5, 0.2),
      makeTrack('g2', 'SIG_PASS', 1, 16, 18.5, 24, 18.5, 0.2),
      makeTrack('g3', 'SIG_PASS', 1, 24, 18.5, 24, 15, 0.2),
    ];
    const scene = makeScene({ parts: [c9, u1, u2], tracks: detourTracks });
    const c9Gap = computeTwoPinSmdBodyGapNm(c9);
    const gloss = buildGlossTracksPatchFromScene(scene, { nets: ['SIG_PASS'] });
    for (const tr of gloss.patch.addTracks ?? []) {
      for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
        const [x1, y1] = tr.pointsMm[i];
        const [x2, y2] = tr.pointsMm[i + 1];
        expect(segIntersectsBoxNm(mm(x1), mm(y1), mm(x2), mm(y2), c9Gap.keepoutBox)).toBe(false);
      }
    }

    // via.add bridging from U1.1 (16, 15) to a via placed across C9 at (22.2, 15) MUST NOT cut through C9's gap!
    const viaRes = buildAddViasPatchFromScene(makeScene({ parts: [c9, u1, u2] }), {
      vias: [
        {
          net: 'SIG_PASS',
          x_mm: 22.2,
          y_mm: 15.0,
          connect_pad: 'U1.1',
          connect_layer: 1,
        },
      ],
    });
    for (const tr of viaRes.patch.addTracks ?? []) {
      for (let i = 0; i + 1 < tr.pointsMm.length; i++) {
        const [x1, y1] = tr.pointsMm[i];
        const [x2, y2] = tr.pointsMm[i + 1];
        expect(segIntersectsBoxNm(mm(x1), mm(y1), mm(x2), mm(y2), c9Gap.keepoutBox)).toBe(false);
      }
    }
  });
});
