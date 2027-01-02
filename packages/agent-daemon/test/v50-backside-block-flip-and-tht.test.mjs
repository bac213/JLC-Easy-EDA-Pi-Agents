import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildModuleBlockVariantFromPoses,
  buildPartCollisionRectsMm,
  computeAabbMm,
  computeNonRectPairOverlapMtv,
  computeRectsUnionAreaMm2,
} from '../dist/pcb/moduleBlock.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { flipBlockToLayer } from '../dist/pcb/blockSynthesizer.js';
import {
  analyzeBacksideBlockCandidates,
  packNonRectModuleBlocks,
} from '../dist/pcb/blockMacroPacker.js';
import {
  controlConfig,
  createControl,
  decide,
  failedTrial,
  nextTrial,
} from '../dist/pcb/block-first/sandboxController.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';

const nm = (mm) => Math.round(mm * 1e6);

function makeThtBatteryPart(ref, xMm, yMm, net1, net2) {
  // Asymmetric AA battery holder (58mm x 46mm) whose origin sits near the right edge,
  // with ONLY two 1.6x1.6mm THT pads (layer 12) at (xMm, yMm+7.5) and (xMm, yMm-7.5).
  return {
    id: `id_${ref}`,
    ref,
    name: 'BH-AA-1X',
    footprint: 'BATT_AA_THT',
    layer: 1,
    xNm: nm(xMm),
    yNm: nm(yMm),
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    bounds: {
      minXNm: nm(xMm - 55.5),
      maxXNm: nm(xMm + 2.5),
      minYNm: nm(yMm - 15.5),
      maxYNm: nm(yMm + 30.5),
    },
    frame: {
      minXNm: nm(xMm - 55.5),
      maxXNm: nm(xMm + 2.5),
      minYNm: nm(yMm - 15.5),
      maxYNm: nm(yMm + 30.5),
    },
    pins: [
      {
        id: `${ref}_p1`,
        number: '1',
        net: net1,
        layer: 12,
        xNm: nm(xMm),
        yNm: nm(yMm + 7.5),
        bounds: { minXNm: nm(xMm - 0.8), maxXNm: nm(xMm + 0.8), minYNm: nm(yMm + 6.7), maxYNm: nm(yMm + 8.3) },
      },
      {
        id: `${ref}_p2`,
        number: '2',
        net: net2,
        layer: 12,
        xNm: nm(xMm),
        yNm: nm(yMm - 7.5),
        bounds: { minXNm: nm(xMm - 0.8), maxXNm: nm(xMm + 0.8), minYNm: nm(yMm - 8.3), maxYNm: nm(yMm - 6.7) },
      },
    ],
    holes: [],
  };
}

function makeSmdPart(ref, xMm, yMm, wMm, hMm, net1, net2) {
  return {
    id: `id_${ref}`,
    ref,
    name: '74HC00',
    footprint: 'SOIC-14',
    layer: 1,
    xNm: nm(xMm),
    yNm: nm(yMm),
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    bounds: {
      minXNm: nm(xMm - wMm / 2),
      maxXNm: nm(xMm + wMm / 2),
      minYNm: nm(yMm - hMm / 2),
      maxYNm: nm(yMm + hMm / 2),
    },
    frame: {
      minXNm: nm(xMm - wMm / 2),
      maxXNm: nm(xMm + wMm / 2),
      minYNm: nm(yMm - hMm / 2),
      maxYNm: nm(yMm + hMm / 2),
    },
    pins: [
      {
        id: `${ref}_p1`,
        number: '1',
        net: net1,
        layer: 1,
        xNm: nm(xMm - wMm / 2 + 0.6),
        yNm: nm(yMm),
        bounds: {
          minXNm: nm(xMm - wMm / 2 + 0.2),
          maxXNm: nm(xMm - wMm / 2 + 1.0),
          minYNm: nm(yMm - 0.4),
          maxYNm: nm(yMm + 0.4),
        },
      },
      {
        id: `${ref}_p2`,
        number: '2',
        net: net2,
        layer: 1,
        xNm: nm(xMm + wMm / 2 - 0.6),
        yNm: nm(yMm),
        bounds: {
          minXNm: nm(xMm + wMm / 2 - 1.0),
          maxXNm: nm(xMm + wMm / 2 - 0.2),
          minYNm: nm(yMm - 0.4),
          maxYNm: nm(yMm + 0.4),
        },
      },
    ],
    holes: [],
  };
}

function makeScene(parts, wMm = 140, hMm = 90) {
  return {
    board: { minXNm: 0, maxXNm: nm(wMm), minYNm: nm(-hMm), maxYNm: 0 },
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: nm(wMm), yNm: 0 },
      { xNm: nm(wMm), yNm: nm(-hMm) },
      { xNm: 0, yNm: nm(-hMm) },
    ],
    boardHoles: [],
    boardAreaMm2: wMm * hMm,
    copperLayers: [1, 2, 15, 16],
    parts,
    tracks: [],
    vias: [],
    obstacles: [],
    pours: [],
    silk: [],
  };
}

describe('V50: Whole-Block Backside Placement & Physical THT Opposite-Side Geometry', () => {
  test('T1. Pure THT part on Bottom exposes ONLY tiny THT pin keepouts on Top; Top SMD fits freely over plastic back yet is blocked on THT solder pads', () => {
    const bt1 = makeThtBatteryPart('BT1', 100, -45, 'VBAT_BK', 'GND');
    const u1 = makeSmdPart('U1', 70, -45, 10, 8, 'SIG1', 'GND');
    const scene = makeScene([bt1, u1]);

    // 1. Decomposed collision rects for Bottom-mounted THT BT1
    const btRects = buildPartCollisionRectsMm(bt1, 100, -45, 0, 2);
    const bodyRects = btRects.filter((r) => r.kind === 'part');
    const holeRects = btRects.filter((r) => r.kind === 'hole');
    expect(bodyRects.length).toBe(1);
    expect(bodyRects[0].layer).toBe(2); // Body sits ONLY on Bottom!
    expect(holeRects.length).toBe(2);
    expect(holeRects.every((r) => r.layer === 3)).toBe(true); // Only the 2 THT solder pads penetrate Top+Bottom!
    const topKeepoutArea = computeRectsUnionAreaMm2(btRects.filter((r) => (r.layer ?? 3) !== 2));
    const botArea = computeRectsUnionAreaMm2(btRects.filter((r) => (r.layer ?? 3) !== 1));
    expect(botArea).toBeGreaterThan(2600);
    expect(topKeepoutArea).toBeLessThan(10); // ~5.12 mm2 vs 2668 mm2!

    // 2. Top SMD U1 sitting over BT1's flat back (x=70, y=-45; BT1 pins are at x=100, y=-52.5 & -37.5) -> ZERO collision!
    const u1SafeRects = buildPartCollisionRectsMm(u1, 70, -45, 0, 1);
    const ovSafe = computeNonRectPairOverlapMtv(
      btRects,
      computeAabbMm(btRects),
      u1SafeRects,
      computeAabbMm(u1SafeRects),
      0.5,
      { layerAware: true },
    );
    expect(ovSafe.colliding).toBe(false);

    const valSafe = validatePcbPatchOffline(scene, {
      moveParts: [
        { ref: 'BT1', xMm: 100, yMm: -45, rotationDeg: 0, layer: 2 },
        { ref: 'U1', xMm: 70, yMm: -45, rotationDeg: 0, layer: 1 },
      ],
    });
    expect(valSafe.ok).toBe(true);

    // 3. Top SMD U1 sitting directly on top of BT1's THT pin at (100, -52.5) -> MUST COLLIDE!
    const u1BadRects = buildPartCollisionRectsMm(u1, 100, -52.5, 0, 1);
    const ovBad = computeNonRectPairOverlapMtv(
      btRects,
      computeAabbMm(btRects),
      u1BadRects,
      computeAabbMm(u1BadRects),
      0.15,
      { layerAware: true },
    );
    expect(ovBad.colliding).toBe(true);

    const valBad = validatePcbPatchOffline(scene, {
      moveParts: [
        { ref: 'BT1', xMm: 100, yMm: -45, rotationDeg: 0, layer: 2 },
        { ref: 'U1', xMm: 100, yMm: -52.5, rotationDeg: 0, layer: 1 },
      ],
    });
    expect(valBad.ok).toBe(false);
    expect(valBad.errors.some((e) => e.includes('穿板焊盘/过孔禁区'))).toBe(true);
  });

  test('T2. Rigid dihedral flipBlockToLayer flips entire THT battery block to Bottom with 0 intra-block collisions and mirrored local copper', () => {
    const bt1 = makeThtBatteryPart('BT1', 120, -45, 'VBAT_BK', '$1N90');
    const bt2 = makeThtBatteryPart('BT2', 60, -45, '$1N90', 'GND');
    const scene = makeScene([bt1, bt2], 140, 100);

    const v0 = buildModuleBlockVariantFromPoses({
      scene,
      variantId: 'v_base',
      label: 'Base',
      poses: [
        { ref: 'BT1', xMm: 120, yMm: -45, rotationDeg: 0, layer: 1 },
        { ref: 'BT2', xMm: 60, yMm: -45, rotationDeg: 0, layer: 1 },
      ],
      localTracks: [{ net: '$1N90', layer: 1, widthMm: 0.4, pointsMm: [[28, -7.5], [-32, 7.5]] }],
      localVias: [{ net: '$1N90', xMm: 0, yMm: 5, holeMm: 0.3, diameterMm: 0.5 }],
      localCopperSource: 'preview_route',
    });
    expect(v0.intraBlockCollisions).toBe(0);

    const block = {
      blockId: 'T1-batt',
      refs: ['BT1', 'BT2'],
      strategy: 'custom',
      activeVariantId: 'v_base',
      variants: [v0],
      createdAt: new Date().toISOString(),
    };

    const flipped = flipBlockToLayer(scene, block, 2);
    const fv = flipped.variants.find((v) => v.variantId === flipped.activeVariantId);
    expect(fv).toBeDefined();
    expect(fv.partsRel.every((p) => p.layer === 2)).toBe(true);
    expect(fv.intraBlockCollisions).toBe(0);
    // Local track flipped to layer 2 and Y mirrored identically relative to v0's normalized block-local coords
    expect(fv.localTracks?.[0].layer).toBe(2);
    expect(fv.localTracks?.[0].pointsMm[0][1]).toBeCloseTo(-v0.localTracks[0].pointsMm[0][1], 3);
    expect(fv.localVias?.[0].yMm).toBeCloseTo(-v0.localVias[0].yMm, 3);
  });

  test('T3. analyzeBacksideBlockCandidates flags bulky battery block (skipping Top HMI display) and sandboxController schedules flip_block_side before compare_outline', () => {
    const bt1 = makeThtBatteryPart('BT1', 100, -45, 'VBAT_BK', 'GND');
    const ds1 = makeSmdPart('DS1', 30, -20, 14, 20, 'SEG_A', 'GND');
    const u1 = makeSmdPart('U1', 30, -60, 10, 8, 'SIG1', 'GND');
    const scene = makeScene([bt1, ds1, u1], 140, 90);

    const battBlk = {
      blockId: 'T1-batt',
      title: 'Battery Holder',
      refs: ['BT1'],
      strategy: 'custom',
      activeVariantId: 'v0',
      variants: [
        buildModuleBlockVariantFromPoses({
          scene,
          variantId: 'v0',
          label: 'Base',
          poses: [{ ref: 'BT1', xMm: 100, yMm: -45, rotationDeg: 0, layer: 1 }],
        }),
      ],
      createdAt: new Date().toISOString(),
    };
    const dispBlk = {
      blockId: 'T4-display',
      title: 'Time Display',
      refs: ['DS1'],
      strategy: 'custom',
      activeVariantId: 'v0',
      variants: [
        buildModuleBlockVariantFromPoses({
          scene,
          variantId: 'v0',
          label: 'Base',
          poses: [{ ref: 'DS1', xMm: 30, yMm: -20, rotationDeg: 0, layer: 1 }],
        }),
      ],
      createdAt: new Date().toISOString(),
    };

    // Single-top -> NO backside candidates!
    expect(
      analyzeBacksideBlockCandidates({
        scene,
        blocks: [battBlk, dispBlk],
        boardAreaMm2: 140 * 90,
        assemblySides: 'single_top',
      }),
    ).toEqual([]);

    // Double-sided -> flags T1-batt as high priority and skips DS1 display block!
    const cands = analyzeBacksideBlockCandidates({
      scene,
      blocks: [battBlk, dispBlk],
      boardAreaMm2: 140 * 90,
      assemblySides: 'double_sided',
    });
    expect(cands.length).toBe(1);
    expect(cands[0].blockId).toBe('T1-batt');
    expect(cands[0].priority).toBe('high');
    expect(cands[0].freeTopMm2).toBeGreaterThan(2600);

    // Controller schedules flip_block_side FIRST on double_sided geometry failure (before compare_outline!)
    const cfg = controlConfig(
      {},
      { nets: ['SIG1'], layers: [1, 2] },
      { edgeClearanceMm: 2, assemblySides: 'double_sided' },
      [],
      ['T1-batt', 'T4-display'],
    );
    let ctrl = createControl('v50-flip-sim', cfg);
    const ctx = {
      board: scene.board,
      outlineMissing: false,
      boardOutlineKind: 'rect',
      assemblySides: 'double_sided',
      backsideCandidates: cands,
    };
    const actions = [];
    let flipPlan;
    for (let i = 0; i < 6; i++) {
      const p = nextTrial(ctrl, ctx);
      if (!p) break;
      actions.push(p.kind);
      if (p.kind === 'flip_block_side') flipPlan = p;
      ctrl = decide(ctrl, p, {
        ...failedTrial('geometry crowded', 'geometry'),
        reshape_target: { blockId: 'T4-display', mode: 'wider_street' },
      });
    }
    expect(actions[0]).toBe('baseline');
    expect(actions[1]).toBe('flip_block_side');
    expect(flipPlan?.block_sides).toEqual({ 'T1-batt': 2 });
    expect(actions.indexOf('flip_block_side')).toBeLessThan(actions.indexOf('compare_outline'));
  });

  test('T4. packBlocks(block_sides: {"T1-batt": "bottom"}) packs Top SMD cleanly over Bottom THT battery body and enforces single_top guard', async () => {
    const bt1 = makeThtBatteryPart('BT1', 62, -35, 'VBAT_BK', 'GND');
    const u1 = makeSmdPart('U1', 30, -35, 16, 12, 'VBAT_BK', 'GND');
    // Intentionally tight board (72 x 58 mm) where BT1 (58x46) + U1 (16x12) CANNOT fit side-by-side on Top alone,
    // yet fit effortlessly when T1-batt is flipped to Bottom!
    const scene = makeScene([bt1, u1], 72, 58);

    const battBlk = {
      blockId: 'T1-batt',
      refs: ['BT1'],
      strategy: 'custom',
      activeVariantId: 'v0',
      variants: [
        buildModuleBlockVariantFromPoses({
          scene,
          variantId: 'v0',
          label: 'Base',
          poses: [{ ref: 'BT1', xMm: 62, yMm: -35, rotationDeg: 0, layer: 1 }],
        }),
      ],
      createdAt: new Date().toISOString(),
    };
    const logicBlk = {
      blockId: 'T3-logic',
      refs: ['U1'],
      strategy: 'custom',
      activeVariantId: 'v0',
      variants: [
        buildModuleBlockVariantFromPoses({
          scene,
          variantId: 'v0',
          label: 'Base',
          poses: [{ ref: 'U1', xMm: 30, yMm: -35, rotationDeg: 0, layer: 1 }],
        }),
      ],
      createdAt: new Date().toISOString(),
    };

    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'v50-backside-'));
    try {
      fs.mkdirSync(path.join(tmpWs, '.eda-agent', 'pcb-blocks'), { recursive: true });
      fs.writeFileSync(path.join(tmpWs, '.eda-agent', 'pcb-blocks', 'T1-batt.json'), JSON.stringify(battBlk));
      fs.writeFileSync(path.join(tmpWs, '.eda-agent', 'pcb-blocks', 'T3-logic.json'), JSON.stringify(logicBlk));

      const svc = createBlockFirstService({ patchService: { resolveLockedRefs: () => new Set() } });

      // 1. Under single_top, flipping to bottom MUST be rejected cleanly
      fs.writeFileSync(
        path.join(tmpWs, '.eda-agent', 'pcb-constraints.yaml'),
        'schema_version: pcb-constraints/v1\nassembly_sides: single_top\n',
      );
      await expect(
        svc.packBlocks({
          workspaceDir: tmpWs,
          sceneOverride: scene,
          block_sides: { 'T1-batt': 'bottom' },
          options: { useMacroPrior: false, edgeClearanceMm: 1 },
        }),
      ).rejects.toThrow(/single_top/);

      // 2. Under double_sided, packing with T1-batt on Top surfaces high-priority backside candidate warning
      fs.writeFileSync(
        path.join(tmpWs, '.eda-agent', 'pcb-constraints.yaml'),
        'schema_version: pcb-constraints/v1\nassembly_sides: double_sided\n',
      );
      const topOnlyPack = await svc.packBlocks({
        workspaceDir: tmpWs,
        sceneOverride: scene,
        options: { useMacroPrior: false, edgeClearanceMm: 1 },
      });
      expect(topOnlyPack.diagnostics.side_utilization.backsideCandidates?.[0]?.blockId).toBe('T1-batt');
      expect(topOnlyPack.packed.warnings.some((w) => w.includes('block_sides') && w.includes('T1-batt'))).toBe(true);

      // 3. Flipping T1-batt to Bottom unlocks Top space -> passes BOTH packer AND offline patch validation!
      const dualPack = await svc.packBlocks({
        workspaceDir: tmpWs,
        sceneOverride: scene,
        block_sides: { 'T1-batt': 'bottom' },
        options: { useMacroPrior: false, edgeClearanceMm: 1, interBlockGapMm: 0.8 },
      });
      expect(dualPack.ok).toBe(true);
      expect(dualPack.validation_ok).toBe(true);
      expect(dualPack.diagnostics.side_utilization.bottomBlocks).toEqual(['T1-batt']);
      expect(dualPack.diagnostics.side_utilization.topBlocks).toEqual(['T3-logic']);
      expect(dualPack.diagnostics.side_utilization.topRealAreaMm2).toBeLessThan(250);
      expect(dualPack.diagnostics.side_utilization.bottomRealAreaMm2).toBeGreaterThan(2600);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });
});
