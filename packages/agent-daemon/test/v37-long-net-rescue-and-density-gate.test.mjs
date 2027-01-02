import { describe, expect, test } from 'bun:test';

import {
  auditIcStreetDensity,
  auditSceneIcStreetDensity,
} from '../dist/pcb/blockSynthesizer.js';
import {
  buildJointReroutePatchFromScene,
  runCongestionProbeOnScene,
} from '../dist/pcb/regionRework.js';
import { route3DWithRustWorker } from '../dist/pcb/rust-bridge/route3d.js';

const mm = (v) => Math.round(v * 1e6);

function makePin(ref, number, net, xMm, yMm, wMm = 0.6, hMm = 1.0, layer = 1) {
  return {
    id: `${ref}_p${number}`,
    number: String(number),
    net,
    layer,
    xNm: mm(xMm),
    yNm: mm(yMm),
    bounds: {
      minXNm: mm(xMm - wMm / 2),
      maxXNm: mm(xMm + wMm / 2),
      minYNm: mm(yMm - hMm / 2),
      maxYNm: mm(yMm + hMm / 2),
    },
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
    pins,
    holes: [],
  };
}

function makeSop16(ref, cx, cy, prefix) {
  const pitch = 1.27;
  const pins = [];
  for (let i = 0; i < 8; i++) {
    const px = cx + (i - 3.5) * pitch;
    pins.push(makePin(ref, i + 1, `${prefix}_N${i}`, px, cy + 2.5, 0.55, 1.0, 1));
    pins.push(makePin(ref, i + 9, `${prefix}_S${i}`, px, cy - 2.5, 0.55, 1.0, 1));
  }
  return makePart(ref, cx, cy, 10.2, 6.0, pins);
}

function makeScene(opts = {}) {
  const w = opts.widthMm ?? 140;
  const h = opts.heightMm ?? 80;
  return {
    target: { project: 'proj-v37', pcb: 'pcb-v37', tab: 'tab-v37' },
    selected: [],
    board: { minXNm: 0, minYNm: mm(-h), maxXNm: mm(w), maxYNm: 0 },
    outlineId: 'outline-v37',
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: 0, yNm: mm(-h) },
      { xNm: mm(w), yNm: mm(-h) },
      { xNm: mm(w), yNm: 0 },
      { xNm: 0, yNm: 0 },
    ],
    boardHoles: [],
    boardAreaMm2: w * h,
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: [],
    parts: opts.parts ?? [],
    obstacles: opts.obstacles ?? [],
    tracks: opts.tracks ?? [],
    vias: opts.vias ?? [],
    pours: [],
  };
}

describe('v37: Long-Net A* Rescue, Joint-Reroute Priority Pinning & IC Street Density Bail-Out Gate', () => {
  test('1. route.joint_reroute pins long target_net ahead of ripped-up short blocking net (no whack-a-mole inversion)', async () => {
    // Long P4 victim net `TM_MMU2` spans 60 mm horizontally across Layer 1, blocked directly in the middle
    // by a short 3 mm jumper `SHORT_BLK` sitting right across the only Layer-1 gap between two keepout walls!
    // Without priority pinning, `SHORT_BLK` (<=3.5mm -> priority 95) would route FIRST again and reclaim the gap;
    // with `targetNets` pinned into `priority_nets` (priority >= 150), `TM_MMU2` claims the corridor first and
    // `SHORT_BLK` cleanly hops via Layer 2 -> both converge with 0 unresolved!
    const uLeft = makePart('U1', 10, -20, 4, 4, [makePin('U1', 1, 'TM_MMU2', 10, -20, 0.8, 0.8, 1)]);
    const uRight = makePart('U2', 70, -20, 4, 4, [makePin('U2', 1, 'TM_MMU2', 70, -20, 0.8, 0.8, 1)]);
    const rTop = makePart('R1', 40, -18.5, 1.4, 1.0, [makePin('R1', 1, 'SHORT_BLK', 40, -18.5, 0.6, 0.6, 1)]);
    const rBot = makePart('R2', 40, -21.5, 1.4, 1.0, [makePin('R2', 1, 'SHORT_BLK', 40, -21.5, 0.6, 0.6, 1)]);

    // Existing vertical track of SHORT_BLK cutting right through y=-20 on Layer 1
    const existingBlockingTrack = {
      id: 'tr_short_blk',
      net: 'SHORT_BLK',
      layer: 1,
      widthNm: mm(0.2),
      a: { xNm: mm(40), yNm: mm(-18.5) },
      b: { xNm: mm(40), yNm: mm(-21.5) },
    };

    const scene = makeScene({
      widthMm: 90,
      heightMm: 45,
      parts: [uLeft, uRight, rTop, rBot],
      tracks: [existingBlockingTrack],
    });

    const jr = await buildJointReroutePatchFromScene(
      scene,
      { target_nets: ['TM_MMU2'], search_radius_mm: 5.0 },
      { lockedRefs: [] },
    );
    expect(jr.ok).toBe(true);
    expect(jr.improved).toBe(true);
    expect(jr.afterUnresolved).toBe(0);
    expect(jr.regressedBlockingNets.length).toBe(0);
    expect(jr.rippedBlockingNets).toContain('SHORT_BLK');
  });

  test('2. Rust ROUTE3D multi-stage weighted A* (w=1.0 -> 1.4 -> 2.2) routes 85 mm cross-board detour through concave maze without BudgetExceeded', async () => {
    // 100x40 mm window on 2 mil (50.8 um) grid (~1968 x 787 cells!) with a deep U-shaped concave trap
    // blocking the direct horizontal path from x=6 to x=94, forcing a long multi-bend detour around the pocket!
    const res = await route3DWithRustWorker(
      {
        gridNm: 50_800,
        trackWidthNm: 150_000,
        clearanceNm: 150_000,
        viaHoleNm: 300_000,
        viaDiameterNm: 600_000,
        allowVias: true,
        layers: [1, 2],
        window: { minXNm: 0, minYNm: mm(-40), maxXNm: mm(100), maxYNm: 0 },
        usable: { minXNm: mm(1), minYNm: mm(-39), maxXNm: mm(99), maxYNm: mm(-1) },
        obstacles: [
          // Deep U-shaped pocket on BOTH layers at x=55, y=[-32..-8] with open mouth facing left
          { layer: 12, net: 'WALL', bounds: { minXNm: mm(54), minYNm: mm(-32), maxXNm: mm(56), maxYNm: mm(-8) } },
          { layer: 12, net: 'WALL', bounds: { minXNm: mm(32), minYNm: mm(-10), maxXNm: mm(56), maxYNm: mm(-8) } },
          { layer: 12, net: 'WALL', bounds: { minXNm: mm(32), minYNm: mm(-32), maxXNm: mm(56), maxYNm: mm(-30) } },
        ],
        existingLines: [],
        pads: [
          {
            id: 'p_start',
            net: 'LONG_NET',
            layer: 1,
            center: { xNm: mm(6), yNm: mm(-20) },
            bounds: { minXNm: mm(5.6), minYNm: mm(-20.4), maxXNm: mm(6.4), maxYNm: mm(-19.6) },
          },
          {
            id: 'p_end',
            net: 'LONG_NET',
            layer: 1,
            center: { xNm: mm(94), yNm: mm(-20) },
            bounds: { minXNm: mm(93.6), minYNm: mm(-20.4), maxXNm: mm(94.4), maxYNm: mm(-19.6) },
          },
        ],
        connections: [
          {
            id: 'c_long',
            net: 'LONG_NET',
            fromLayer: 1,
            toLayer: 1,
            fromPt: { xNm: mm(6), yNm: mm(-20) },
            toPt: { xNm: mm(94), yNm: mm(-20) },
            fromBounds: { minXNm: mm(5.6), minYNm: mm(-20.4), maxXNm: mm(6.4), maxYNm: mm(-19.6) },
            toBounds: { minXNm: mm(93.6), minYNm: mm(-20.4), maxXNm: mm(94.4), maxYNm: mm(-19.6) },
            priority: 20,
          },
        ],
      },
      { timeoutMs: 15_000 },
    );
    expect(res).not.toBeNull();
    expect(res.unresolved.length).toBe(0);
    expect(res.tracks.length).toBeGreaterThan(0);
  });

  test('3. auditSceneIcStreetDensity flags crammed IC rows + street-blocking passives on spacious board, and stays quiet when streets >= 4.0 mm', () => {
    // Crammed layout on 140x80 mm spacious board: 2 rows of SOP-16 ICs only 1.8 mm apart vertically
    // with 2 decoupling caps stuffed straight inside the 1.8 mm gap!
    const crammedParts = [
      makeSop16('U28', 50, -20, 'A'),
      makeSop16('U29', 64, -20, 'B'),
      makeSop16('U35', 50, -27.8, 'C'), // vertical gap = (-20 - 3) - (-27.8 + 3) = 1.8 mm!
      makeSop16('U36', 64, -27.8, 'D'),
      makePart('C10', 50, -23.9, 1.6, 0.8, [
        makePin('C10', 1, 'VCC', 49.4, -23.9, 0.5, 0.8),
        makePin('C10', 2, 'GND', 50.6, -23.9, 0.5, 0.8),
      ]),
      makePart('C11', 64, -23.9, 1.6, 0.8, [
        makePin('C11', 1, 'VCC', 63.4, -23.9, 0.5, 0.8),
        makePin('C11', 2, 'GND', 64.6, -23.9, 0.5, 0.8),
      ]),
    ];
    const crammedScene = makeScene({ widthMm: 140, heightMm: 80, parts: crammedParts });
    const badAudit = auditSceneIcStreetDensity(crammedScene);
    expect(badAudit.shouldRelaxLayout).toBe(true);
    expect(badAudit.tightStreetCount).toBeGreaterThanOrEqual(2);
    expect(badAudit.passivesBlockingStreetCount).toBe(2);
    expect(badAudit.warning).toContain('过密布线走廊预警');

    // Properly spaced layout (`block.ic_bus_bank` style): 5.0 mm open row street, passives placed on East flank!
    const spacedParts = [
      makeSop16('U28', 50, -20, 'A'),
      makeSop16('U29', 66, -20, 'B'),
      makeSop16('U35', 50, -31.0, 'C'), // vertical gap = 5.0 mm!
      makeSop16('U36', 66, -31.0, 'D'),
      makePart('C10', 56.5, -20, 0.8, 1.6, [
        makePin('C10', 1, 'VCC', 56.5, -19.4, 0.8, 0.5),
        makePin('C10', 2, 'GND', 56.5, -20.6, 0.8, 0.5),
      ]),
      makePart('C11', 72.5, -20, 0.8, 1.6, [
        makePin('C11', 1, 'VCC', 72.5, -19.4, 0.8, 0.5),
        makePin('C11', 2, 'GND', 72.5, -20.6, 0.8, 0.5),
      ]),
    ];
    const spacedScene = makeScene({ widthMm: 140, heightMm: 80, parts: spacedParts });
    const goodAudit = auditSceneIcStreetDensity(spacedScene);
    expect(goodAudit.shouldRelaxLayout).toBe(false);
    expect(goodAudit.tightStreetCount).toBe(0);
    expect(goodAudit.passivesBlockingStreetCount).toBe(0);
  });

  test('4. analyze.congestion_probe escalates to layout relaxation warning when dense IC rows fail routing on spacious board', async () => {
    const crammedParts = [
      makeSop16('U28', 50, -20, 'S'),
      makeSop16('U29', 64, -20, 'T'),
      makeSop16('U35', 50, -27.8, 'S'), // shares S_N0..7 and S_S0..7 with U28 across 1.8 mm gap!
      makeSop16('U36', 64, -27.8, 'T'),
      makePart('C10', 50, -23.9, 1.6, 0.8, [
        makePin('C10', 1, 'VCC', 49.4, -23.9, 0.5, 0.8),
        makePin('C10', 2, 'GND', 50.6, -23.9, 0.5, 0.8),
      ]),
    ];
    const scene = makeScene({ widthMm: 140, heightMm: 80, parts: crammedParts });
    const probe = await runCongestionProbeOnScene(scene, {}, { lockedRefs: [] });
    expect(probe.ok).toBe(true);
    expect(probe.icStreetAudit?.shouldRelaxLayout).toBe(true);
    expect(probe.recommendation).toContain('过密布线走廊预警');
  });
});
