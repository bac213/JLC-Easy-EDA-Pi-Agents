import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import {
  inferBlockStrategy,
  synthesizeIcBusBankBlock,
} from '../dist/pcb/blockSynthesizer.js';
import { packNonRectModuleBlocks } from '../dist/pcb/blockMacroPacker.js';
import { detectParallelBusGroups } from '../dist/pcb/briefStore.js';
import { planIncrementalNetConnections } from '../dist/pcb/block-first/patchBuilders.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';

const mm = (v) => Math.round(v * 1e6);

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

function makePin(ref, number, net, xMm, yMm, wMm = 0.6, hMm = 1.2, layer = 1) {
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
    holes: opts.holes ?? [],
  };
}

/** Realistic horizontal SOP-16 IC: 8 North pins (1..8) at y+2.5, 8 South pins (9..16) at y-2.5, 1.27 mm pitch. */
function makeSop16(ref, cx, cy, northNets, southNets, rot = 0) {
  const pitch = 1.27;
  const pins = [];
  for (let i = 0; i < 8; i++) {
    const px = cx + (i - 3.5) * pitch;
    pins.push(makePin(ref, i + 1, northNets[i] ?? '', px, cy + 2.5, 0.6, 1.2, 1));
  }
  for (let i = 0; i < 8; i++) {
    const px = cx + (i - 3.5) * pitch;
    pins.push(makePin(ref, i + 9, southNets[i] ?? '', px, cy - 2.5, 0.6, 1.2, 1));
  }
  return makePart(ref, cx, cy, 10.2, 6.2, pins, { rotation: rot });
}

function makeScene(opts = {}) {
  const w = opts.widthMm ?? 120;
  const h = opts.heightMm ?? 90;
  const minX = opts.minXMm ?? 0;
  const minY = opts.minYMm ?? -h;
  const maxX = minX + w;
  const maxY = minY + h;
  return {
    target: { project: 'proj-v36', pcb: 'pcb-v36', tab: 'tab-v36' },
    selected: [],
    board: { minXNm: mm(minX), minYNm: mm(minY), maxXNm: mm(maxX), maxYNm: mm(maxY) },
    outlineId: 'outline-v36',
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: mm(minX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(maxY) },
      { xNm: mm(minX), yNm: mm(maxY) },
    ],
    boardHoles: [],
    boardAreaMm2: w * h,
    copperLayers: opts.copperLayers ?? [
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

describe('Item 4: checkPadEscape ±90° L-turn parallel corridor escape (D2 false-positive elimination)', () => {
  // Existing under-body track across U50's belly so U50.11 starts with ONLY 1 open direction (South),
  // matching the exact real-world SOP-16 fanout state (`开放方向 1 → 0`).
  const bellyTrack = {
    id: 'tr_belly',
    net: 'EXISTING_BELLY',
    layer: 1,
    widthNm: mm(0.2),
    a: { xNm: mm(98), yNm: mm(-47.6) },
    b: { xNm: mm(112), yNm: mm(-47.6) },
  };

  test('1a. Horizontal bus trace 1.2 mm in front of SOP-16 pin row does NOT false-block via D2 (even with allowViaEscape=false)', () => {
    // Reproduces the exact real-world U50.11(L2_N) vs horizontal D7_W highway geometry:
    // U50 South pins at y = -48.5 (pad bottom edge at -49.1); D7_W runs horizontally at y = -50.14.
    // Gap between pad bottom edge (-49.1) and D7_W top copper (-50.065) = 0.965 mm -> wide open L1 corridor!
    const u50 = makeSop16(
      'U50',
      105,
      -46.0,
      ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'],
      ['S9', 'S10', 'L2_N', 'S12', 'S13', 'D7_W', 'S15', 'S16'],
    );
    const farTarget = makePart('R99', 80, -60, 1.6, 0.8, [
      makePin('R99', 1, 'L2_N', 79.4, -60, 0.6, 0.8, 1),
      makePin('R99', 2, 'D7_W', 80.6, -60, 0.6, 0.8, 1),
    ]);
    const scene = makeScene({ parts: [u50, farTarget], tracks: [bellyTrack] });

    const busPatch = {
      label: 'parallel-highway-D7_W',
      addTracks: [
        {
          net: 'D7_W',
          layer: 1,
          widthMm: 0.15,
          pointsMm: [
            [95.0, -50.14],
            [118.0, -50.14],
          ],
        },
      ],
    };

    const diff = runLocalPatchDifftest({
      scene,
      patch: busPatch,
      allowViaEscape: false,
      defaultClearanceMm: 0.15,
    });
    expect(diff.ok).toBe(true);
    expect(diff.d2SelfSealing.length).toBe(0);
  });

  test('1b. Trace cutting right across SOP-16 pin mouth (< 0.30 mm from pad tip) STILL hard-blocks via D2', () => {
    const u50 = makeSop16(
      'U50',
      105,
      -46.0,
      ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8'],
      ['S9', 'S10', 'L2_N', 'S12', 'S13', 'D7_W', 'S15', 'S16'],
    );
    const farTarget = makePart('R99', 80, -60, 1.6, 0.8, [
      makePin('R99', 1, 'L2_N', 79.4, -60, 0.6, 0.8, 1),
      makePin('R99', 2, 'D7_W', 80.6, -60, 0.6, 0.8, 1),
    ]);
    const scene = makeScene({ parts: [u50, farTarget], tracks: [bellyTrack] });

    // South pad bottom edge is -49.1; placing trace at -49.35 leaves only 0.175 mm gap (cannot fit 0.15 trace + 2*0.15 clr = 0.45 mm!)
    const chokingPatch = {
      label: 'choking-D7_W',
      addTracks: [
        {
          net: 'D7_W',
          layer: 1,
          widthMm: 0.15,
          pointsMm: [
            [95.0, -49.35],
            [118.0, -49.35],
          ],
        },
      ],
    };

    const diff = runLocalPatchDifftest({
      scene,
      patch: chokingPatch,
      allowViaEscape: false,
      defaultClearanceMm: 0.15,
    });
    expect(diff.ok).toBe(false);
    expect(diff.d2SelfSealing.some((e) => e.padKey === 'U50.11')).toBe(true);
  });
});

describe('Item 1: block.ic_bus_bank multi-IC topology synthesizer', () => {
  test('2a. inferBlockStrategy auto-selects block.ic_bus_bank for >=3 multi-pin ICs and keeps block.ic_star_micro for 1-2 ICs', () => {
    const u1 = makeSop16('U1', 10, -10, ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'], ['B0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7']);
    const u2 = makeSop16('U2', 30, -10, ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'], ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7']);
    const u3 = makeSop16('U3', 50, -10, ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7'], ['D0', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6', 'D7']);
    const c1 = makePart('C1', 10, -20, 1.6, 0.8, [
      makePin('C1', 1, 'VCC_5V', 9.4, -20, 0.6, 0.8),
      makePin('C1', 2, 'GND', 10.6, -20, 0.6, 0.8),
    ]);
    const scene = makeScene({ parts: [u1, u2, u3, c1] });

    expect(inferBlockStrategy(scene, ['U1', 'C1'])).toBe('block.ic_star_micro');
    expect(inferBlockStrategy(scene, ['U1', 'U2', 'C1'])).toBe('block.ic_star_micro');
    expect(inferBlockStrategy(scene, ['U1', 'U2', 'U3', 'C1'])).toBe('block.ic_bus_bank');
    // Explicit single-IC anchor overrides back to star
    expect(inferBlockStrategy(scene, ['U1', 'U2', 'U3', 'C1'], 'U1')).toBe('block.ic_star_micro');
  });

  test('2b. synthesizeIcBusBankBlock allocates >=3.5mm routing street, keeps passives off-street, aligns columns via barycenter & flips upside-down IC pins', () => {
    // 2-row logic stage:
    // Upper row (hinted North via UP_*): U1 -> U6 (4 nets), U2 -> U5 (4 nets), U3 -> U4 (4 nets)
    // Lower row (hinted South via DN_*): U4, U5, U6 deliberately have their U1..U3 links on their SOUTH edge at rot=0
    // so they MUST flip to rot=180° to face North toward U1..U3, AND reorder columns so U6 sits under U1, U5 under U2, U4 under U3!
    const u1 = makeSop16('U1', 0, 0, ['UP_0', 'UP_1', 'UP_2', 'UP_3', 'VCC_5V', 'GND', '', ''], ['L1_0', 'L1_1', 'L1_2', 'L1_3', 'SB_0', 'SB_1', '', '']);
    const u2 = makeSop16('U2', 15, 0, ['UP_4', 'UP_5', 'UP_6', 'UP_7', 'VCC_5V', 'GND', '', ''], ['L2_0', 'L2_1', 'L2_2', 'L2_3', 'SB_0', 'SB_1', '', '']);
    const u3 = makeSop16('U3', 30, 0, ['UP_8', 'UP_9', 'UP_10', 'UP_11', 'VCC_5V', 'GND', '', ''], ['L3_0', 'L3_1', 'L3_2', 'L3_3', 'SB_0', 'SB_1', '', '']);

    // Lower stage: initially upside-down (L*_0..3 are on SOUTH edge while DN_* are on NORTH edge!)
    const u4 = makeSop16('U4', 0, -10, ['DN_8', 'DN_9', 'DN_10', 'DN_11', 'VCC_5V', 'GND', '', ''], ['L3_0', 'L3_1', 'L3_2', 'L3_3', 'SB_0', 'SB_1', '', '']);
    const u5 = makeSop16('U5', 15, -10, ['DN_4', 'DN_5', 'DN_6', 'DN_7', 'VCC_5V', 'GND', '', ''], ['L2_0', 'L2_1', 'L2_2', 'L2_3', 'SB_0', 'SB_1', '', '']);
    const u6 = makeSop16('U6', 30, -10, ['DN_0', 'DN_1', 'DN_2', 'DN_3', 'VCC_5V', 'GND', '', ''], ['L1_0', 'L1_1', 'L1_2', 'L1_3', 'SB_0', 'SB_1', '', '']);

    const caps = ['U1', 'U2', 'U3', 'U4', 'U5', 'U6'].map((uRef, idx) =>
      makePart(`C${idx + 1}`, idx * 4, -30, 1.6, 0.8, [
        makePin(`C${idx + 1}`, 1, idx < 3 ? `L${idx + 1}_0` : `DN_${idx}`, idx * 4 - 0.5, -30, 0.5, 0.8),
        makePin(`C${idx + 1}`, 2, 'GND', idx * 4 + 0.5, -30, 0.5, 0.8),
      ]),
    );

    const scene = makeScene({ parts: [u1, u2, u3, u4, u5, u6, ...caps] });
    const block = synthesizeIcBusBankBlock(scene, {
      blockId: 'T3-logic-bank',
      refs: ['U1', 'U2', 'U3', 'U4', 'U5', 'U6', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6'],
      allowBottomFlip: true,
      params: {
        rows: 2,
        port_side_hints: { north: ['UP_*'], south: ['DN_*'] },
      },
    });

    expect(block.strategy).toBe('block.ic_bus_bank');
    expect(block.variants.length).toBeGreaterThanOrEqual(2);
    const v = block.variants[0];
    expect(v.intraBlockCollisions).toBe(0);

    const byRef = new Map(v.partsRel.map((p) => [p.ref, p]));
    const upperYs = ['U1', 'U2', 'U3'].map((r) => byRef.get(r).yMm);
    const lowerYs = ['U4', 'U5', 'U6'].map((r) => byRef.get(r).yMm);
    const upperMinY = Math.min(...['U1', 'U2', 'U3'].map((r) => byRef.get(r).localBoundsMm.minY));
    const lowerMaxY = Math.max(...['U4', 'U5', 'U6'].map((r) => byRef.get(r).localBoundsMm.maxY));

    // 1. Inter-row routing street MUST be wide open (>= 4.0 mm for 14 cross-row bus nets!)
    const streetMm = upperMinY - lowerMaxY;
    expect(streetMm).toBeGreaterThanOrEqual(4.0);
    expect(Math.min(...upperYs)).toBeGreaterThan(Math.max(...lowerYs));

    // 2. Off-street passives: NO cap may intrude into the North-South inter-row routing street!
    for (const cRef of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6']) {
      const cb = byRef.get(cRef).localBoundsMm;
      const intrudesStreet = cb.maxY > lowerMaxY + 0.05 && cb.minY < upperMinY - 0.05;
      expect(intrudesStreet).toBe(false);
    }

    // 3. Barycenter column alignment: U6 aligned under U1, U5 under U2, U4 under U3!
    const upperOrder = ['U1', 'U2', 'U3'].sort((a, b) => byRef.get(a).xMm - byRef.get(b).xMm);
    const lowerOrder = ['U4', 'U5', 'U6'].sort((a, b) => byRef.get(a).xMm - byRef.get(b).xMm);
    const expectedPartner = { U1: 'U6', U2: 'U5', U3: 'U4' };
    expect(lowerOrder).toEqual(upperOrder.map((u) => expectedPartner[u]));

    // 4. Pin-side 0° vs 180° flip: U4/U5/U6 rotated to 180° so their L*_0..3 pins face North (+Y) toward U1..U3!
    expect(byRef.get('U1').rotationDeg).toBe(0);
    expect(byRef.get('U4').rotationDeg).toBe(180);
    expect(byRef.get('U5').rotationDeg).toBe(180);
    expect(byRef.get('U6').rotationDeg).toBe(180);
  });

  test('2c. block.ic_bus_bank is registered in Library 5 tool store', () => {
    const dir = makeTmp('v36-lib5-');
    const store = new PcbToolLibraryStore(path.join(dir, 'tools.sqlite'));
    openStores.push(store);
    const svc = createBlockFirstService({
      toolStore: store,
      patchService: {
        captureLiveScene: async () => { throw new Error('unused'); },
        applyPatch: async () => { throw new Error('unused'); },
        runNativeOp: async () => { throw new Error('unused'); },
        runCliScript: async () => { throw new Error('unused'); },
        runCliDoc: async () => ({ ok: true }),
        resolveLockedRefs: () => new Set(),
      },
    });
    const spec = svc.getToolSpec('block.ic_bus_bank');
    expect(spec).not.toBeNull();
    expect(spec.kind).toBe('block');
  });
});

describe('Item 2: Dynamic bus-demand inter-block routing streets in blockMacroPacker', () => {
  function mkBusBlock(blockId, ref, wMm, hMm, portNets) {
    return {
      blockId,
      strategy: 'block.ic_bus_bank',
      refs: [ref],
      activeVariantId: 'v0',
      variants: [
        {
          variantId: 'v0',
          label: 'rect',
          collisionRects: [
            { ref, kind: 'body', layer: 1, minX: -wMm / 2, maxX: wMm / 2, minY: -hMm / 2, maxY: hMm / 2 },
          ],
          aabb: { minX: -wMm / 2, maxX: wMm / 2, minY: -hMm / 2, maxY: hMm / 2, width: wMm, height: hMm },
          realAreaMm2: wMm * hMm,
          fillRatio: 1,
          ports: portNets.map((net, i) => ({
            net,
            side: 'S',
            localXMm: -wMm / 2 + 1 + (i % 8),
            localYMm: -hMm / 2,
          })),
          partsRel: [
            {
              ref,
              xMm: 0,
              yMm: 0,
              rotationDeg: 0,
              layer: 1,
              localBoundsMm: { minX: -wMm / 2, maxX: wMm / 2, minY: -hMm / 2, maxY: hMm / 2 },
            },
          ],
          intraBlockCollisions: 0,
        },
      ],
      createdAt: new Date().toISOString(),
    };
  }

  test('3a. Spacious board dynamically expands routing street (>=3.5 mm) between blocks sharing 16 bus nets', () => {
    const shared16 = Array.from({ length: 16 }, (_, i) => `DEC1_B${i}`);
    const pA = makePart('UA', 30, -30, 24, 14, []);
    const pB = makePart('UB', 30, -45, 24, 14, []);
    const scene = makeScene({ widthMm: 120, heightMm: 90, parts: [pA, pB] });
    const blkA = mkBusBlock('blk_counter', 'UA', 24, 14, shared16);
    const blkB = mkBusBlock('blk_decoder', 'UB', 24, 14, shared16);

    const res = packNonRectModuleBlocks(scene, [blkA, blkB], {
      interBlockGapMm: 1.0,
      edgeClearanceMm: 1.0,
      allowRotation: false,
      dynamicStreets: true,
    });
    expect(res.ok).toBe(true);
    expect(res.metrics.interBlockCollisions).toBe(0);
    expect(res.allocatedStreets?.length).toBe(1);
    expect(res.allocatedStreets[0].sharedNets).toBe(16);
    expect(res.allocatedStreets[0].streetMm).toBeGreaterThanOrEqual(3.5);

    const a = res.placedBlocks.find((b) => b.blockId === 'blk_counter').aabb;
    const b = res.placedBlocks.find((b) => b.blockId === 'blk_decoder').aabb;
    const dx = Math.max(0, Math.max(a.minX - b.maxX, b.minX - a.maxX));
    const dy = Math.max(0, Math.max(a.minY - b.maxY, b.minY - a.maxY));
    expect(Math.hypot(dx, dy)).toBeGreaterThanOrEqual(3.4);
  });

  test('3b. Tight board gracefully relaxes dynamic streets back to physical interBlockGapMm without failing pack', () => {
    const shared16 = Array.from({ length: 16 }, (_, i) => `DEC1_B${i}`);
    const pA = makePart('UA', 15, -10, 24, 14, []);
    const pB = makePart('UB', 15, -26, 24, 14, []);
    // Board height = 31 mm: two 14 mm tall blocks + 2*0.5 mm edge + 1.0 mm gap = 30 mm (fits 1 mm gap, cannot fit 4 mm street!)
    const scene = makeScene({ widthMm: 27, heightMm: 31, parts: [pA, pB] });
    const blkA = mkBusBlock('blk_counter', 'UA', 24, 14, shared16);
    const blkB = mkBusBlock('blk_decoder', 'UB', 24, 14, shared16);

    const res = packNonRectModuleBlocks(scene, [blkA, blkB], {
      interBlockGapMm: 1.0,
      edgeClearanceMm: 0.5,
      allowRotation: false,
      dynamicStreets: true,
    });
    expect(res.ok).toBe(true);
    expect(res.metrics.interBlockCollisions).toBe(0);
    expect(res.metrics.boardViolations).toBe(0);
  });
});

describe('Item 3: Parallel bus-group detection & contiguous bit-order priority promotion', () => {
  test('4a. detectParallelBusGroups clusters >=3-bit numeric & alpha buses in natural order while ignoring pairs/power/$auto', () => {
    const groups = detectParallelBusGroups([
      'DEC1_B10',
      'DEC1_B2',
      'DEC1_B0',
      'DEC1_B1',
      'DEC1_B12',
      'SEG_G',
      'SEG_A',
      'SEG_B',
      'SEG_C',
      'I2C_SDA',
      'I2C_SCL',
      'LED1',
      'LED2',
      'VCC_5V',
      'GND',
      '$1N1',
      '$1N2',
      '$1N3',
    ]);
    expect(groups.length).toBe(2);
    expect(groups[0].prefix).toBe('DEC1_B');
    expect(groups[0].members.map((m) => m.net)).toEqual([
      'DEC1_B0',
      'DEC1_B1',
      'DEC1_B2',
      'DEC1_B10',
      'DEC1_B12',
    ]);
    expect(groups[1].prefix).toBe('SEG_');
    expect(groups[1].members.map((m) => m.net)).toEqual(['SEG_A', 'SEG_B', 'SEG_C', 'SEG_G']);
  });

  test('4b. planIncrementalNetConnections promotes parallel buses to P3 bit-order ahead of P4 stray nets and below P0 XTAL', () => {
    const nets = ['CTRL_EN', 'DEC1_B10', 'I2C_SCL', 'DEC1_B2', 'DEC1_B0', 'DEC1_B1', 'XTAL_IN'];
    const p1 = makePart(
      'U1',
      10,
      -10,
      4,
      10,
      nets.map((n, i) => makePin('U1', i + 1, n, 10, -6 - i * 1.27, 0.5, 0.5)),
    );
    const p2 = makePart(
      'U2',
      45,
      -10,
      4,
      10,
      nets.map((n, i) => makePin('U2', i + 1, n, 45, -6 - i * 1.27, 0.5, 0.5)),
    );
    const scene = makeScene({ parts: [p1, p2] });

    const plan = planIncrementalNetConnections(scene, nets, {
      effectiveLayers: [1, 2],
      constraints: null,
      defaultWidthMm: 0.15,
      defaultClearanceMm: 0.15,
    });

    expect(plan.parallelBusGroups.length).toBe(1);
    expect(plan.parallelBusGroups[0].prefix).toBe('DEC1_B');

    const orderedNets = plan.connections.map((c) => c.net);
    // P0 XTAL_IN first!
    expect(orderedNets[0]).toBe('XTAL_IN');
    // Then DEC1_B0 -> B1 -> B2 -> B10 contiguously in bit order!
    expect(orderedNets.slice(1, 5)).toEqual(['DEC1_B0', 'DEC1_B1', 'DEC1_B2', 'DEC1_B10']);
    // Then P4 stray nets (I2C_SCL / CTRL_EN) last!
    expect(new Set(orderedNets.slice(5))).toEqual(new Set(['I2C_SCL', 'CTRL_EN']));
  });
});
