import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'v12-block-copper-inheritance' });
const tsImport = (specifier) => loader.import(specifier, import.meta.url);

const {
  previewRouteToLocalCopper,
  transformBlockVariant,
  filterSafeInheritedCopper,
  compilePlacedBlocksToPcbPatch,
} = await tsImport('../src/pcb/moduleBlock.ts');
const {
  synthesizePassiveArrayBlock,
  applyNudgesToModuleBlock,
  runBlockPreviewRoute,
} = await tsImport('../src/pcb/blockSynthesizer.ts');
const { packNonRectModuleBlocks } = await tsImport('../src/pcb/blockMacroPacker.ts');
const { renderMacroPackColorPng } = await tsImport('../src/pcb/blockVisualRenderer.ts');
const {
  planIncrementalNetConnections,
  createBlockFirstService,
} = await tsImport('../src/pcb/blockFirstService.ts');
const { validatePcbPatchOffline, transformPartSubObbMm } = await tsImport('../src/pcb/pcbPatch.ts');
const { createPcbPatchService } = await tsImport('../src/pcb/pcbPatchService.ts');
const { readScene } = await tsImport('../src/pcb/scene.ts');
const { PcbToolLibraryStore } = await tsImport('../src/tools/toolLibraryStore.ts');
const { shutdownRustWorker } = await tsImport('../src/pcb/rustCoreBridge.ts');

const mm = (v) => Math.round(v * 1e6);

function makeTwoPinPart({ id, ref, xMm, yMm, net1, net2, layer = 1, rot = 0 }) {
  const xNm = mm(xMm);
  const yNm = mm(yMm);
  const frame = {
    minXNm: xNm - mm(1.0),
    minYNm: yNm - mm(0.55),
    maxXNm: xNm + mm(1.0),
    maxYNm: yNm + mm(0.55),
  };
  return {
    id,
    name: `RES_${ref}`,
    ref,
    layer,
    rotation: rot,
    xNm,
    yNm,
    fixed: false,
    frame,
    bounds: frame,
    pins: [
      {
        id: `${id}_p1`,
        number: '1',
        net: net1,
        layer,
        xNm: xNm - mm(0.7),
        yNm,
        bounds: {
          minXNm: xNm - mm(0.95),
          minYNm: yNm - mm(0.35),
          maxXNm: xNm - mm(0.45),
          maxYNm: yNm + mm(0.35),
        },
      },
      {
        id: `${id}_p2`,
        number: '2',
        net: net2,
        layer,
        xNm: xNm + mm(0.7),
        yNm,
        bounds: {
          minXNm: xNm + mm(0.45),
          minYNm: yNm - mm(0.35),
          maxXNm: xNm + mm(0.95),
          maxYNm: yNm + mm(0.35),
        },
      },
    ],
  };
}

function makeScene(parts, opts = {}) {
  const board = opts.board ?? {
    minXNm: mm(0),
    minYNm: mm(0),
    maxXNm: mm(40),
    maxYNm: mm(30),
  };
  return {
    target: { pcb: 'pcb-v12', tab: 'tab-v12', project: 'proj-v12' },
    selected: [],
    board,
    outlineId: 'out-1',
    ...(opts.boardPolygon ? { boardPolygon: opts.boardPolygon, boardOutlineKind: 'polygon' } : {}),
    ...(opts.boardHoles ? { boardHoles: opts.boardHoles } : {}),
    parts,
    silk: [],
    obstacles: opts.obstacles ?? [],
    ...(opts.tracks ? { tracks: opts.tracks } : {}),
  };
}

test('1. previewRouteToLocalCopper chains contiguous segments, simplifies collinear points, and drops unresolved nets atomically', () => {
  const bridged = previewRouteToLocalCopper({
    engine: 'rust-3d',
    routedConns: 2,
    totalConns: 3,
    viaCount: 2,
    totalWirelengthMm: 10,
    durationMs: 12,
    netWidthsMm: { NET_OK: 0.2, NET_PARTIAL: 0.2 },
    tracks: [
      // Three contiguous horizontal + 90-degree vertical segments on NET_OK
      { net: 'NET_OK', layer: 1, widthMm: 0.2, aMm: [0, 0], bMm: [2, 0] },
      { net: 'NET_OK', layer: 1, widthMm: 0.2, aMm: [2, 0], bMm: [5, 0] },
      { net: 'NET_OK', layer: 1, widthMm: 0.2, aMm: [5, 0], bMm: [5, 3] },
      // Partial net track MUST be excluded completely
      { net: 'NET_PARTIAL', layer: 1, widthMm: 0.2, aMm: [1, 1], bMm: [4, 1] },
    ],
    vias: [
      { net: 'NET_OK', xMm: 5, yMm: 3, holeMm: 0.25, diameterMm: 0.45 },
      { net: 'NET_OK', xMm: 5, yMm: 3, holeMm: 0.25, diameterMm: 0.45 }, // duplicate via
      { net: 'NET_PARTIAL', xMm: 4, yMm: 1, holeMm: 0.25, diameterMm: 0.45 },
    ],
    unresolved: [{ net: 'NET_PARTIAL', reason: 'blocked' }],
  });

  assert.equal(bridged.localTracks.length, 1, 'contiguous NET_OK segments should chain into 1 polyline');
  assert.equal(bridged.localTracks[0].net, 'NET_OK');
  // Collinear midpoint [2,0] simplified out, 90° bend [5,0] preserved!
  assert.deepEqual(bridged.localTracks[0].pointsMm, [
    [0, 0],
    [5, 0],
    [5, 3],
  ]);
  assert.equal(bridged.localVias.length, 1, 'duplicate via deduplicated & unresolved net via dropped');
  assert.equal(bridged.localVias[0].net, 'NET_OK');
});

test('2. filterSafeInheritedCopper enforces board containment, foreign pad clearance, Via-in-Pad ban, and cross-block copper clearance atomically', () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 5, yMm: 10, net1: 'NET_A', net2: 'SIG_1' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 10, yMm: 10, net1: 'NET_A', net2: 'SIG_2' });
  const r3 = makeTwoPinPart({ id: 'p3', ref: 'R3', xMm: 15, yMm: 10, net1: 'NET_B', net2: 'SIG_3' });
  const r4 = makeTwoPinPart({ id: 'p4', ref: 'R4', xMm: 20, yMm: 10, net1: 'NET_B', net2: 'SIG_4' });
  const scene = makeScene([r1, r2, r3, r4], {
    board: { minXNm: mm(0), minYNm: mm(0), maxXNm: mm(30), maxYNm: mm(20) },
  });

  const blockA = {
    blockId: 'B1',
    strategy: 'test',
    refs: ['R1', 'R2'],
    activeVariantId: 'v1',
    createdAt: new Date().toISOString(),
    variants: [
      {
        variantId: 'v1',
        label: 'v1',
        collisionRects: [
          { minX: -1, minY: -1, maxX: 6, maxY: 1, ref: 'R1' },
        ],
        aabb: { minX: -1, minY: -1, maxX: 6, maxY: 1, width: 7, height: 2 },
        realAreaMm2: 14,
        fillRatio: 1,
        ports: [],
        partsRel: [
          { ref: 'R1', id: 'p1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: -1, minY: -0.55, maxX: 1, maxY: 0.55 } },
          { ref: 'R2', id: 'p2', xMm: 5, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: 4, minY: -0.55, maxX: 6, maxY: 0.55 } },
        ],
        localTracks: [
          // Clean legal trace for NET_A
          { net: 'NET_A', layer: 1, widthMm: 0.2, pointsMm: [[-0.7, 0], [-0.7, 2], [4.3, 2], [4.3, 0]] },
          // Out-of-board trace for NET_OOB (y = 10 + 12 = 22 > board 20)
          { net: 'NET_OOB', layer: 1, widthMm: 0.2, pointsMm: [[0, 2], [0, 12]] },
          // Via-in-Pad violation on SIG_1 (clean track going down, via placed directly on R1 pin 2 at x=5+0.7=5.7, y=10)
          { net: 'SIG_1', layer: 1, widthMm: 0.2, pointsMm: [[0.7, 0], [0.7, -3]] },
        ],
        localVias: [
          { net: 'SIG_1', xMm: 0.7, yMm: 0, holeMm: 0.25, diameterMm: 0.45 }, // directly inside R1.2 pad!
        ],
        intraBlockCollisions: 0,
      },
    ],
  };

  const blockB = {
    blockId: 'B2',
    strategy: 'test',
    refs: ['R3', 'R4'],
    activeVariantId: 'v1',
    createdAt: new Date().toISOString(),
    variants: [
      {
        variantId: 'v1',
        label: 'v1',
        collisionRects: [{ minX: -1, minY: -1, maxX: 6, maxY: 1, ref: 'R3' }],
        aabb: { minX: -1, minY: -1, maxX: 6, maxY: 1, width: 7, height: 2 },
        realAreaMm2: 14,
        fillRatio: 1,
        ports: [],
        partsRel: [
          { ref: 'R3', id: 'p3', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: -1, minY: -0.55, maxX: 1, maxY: 0.55 } },
          { ref: 'R4', id: 'p4', xMm: 5, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: 4, minY: -0.55, maxX: 6, maxY: 0.55 } },
        ],
        localTracks: [
          // Crosses B1's accepted NET_A trace at world (6, 12) -> MUST be rejected atomically!
          { net: 'NET_B', layer: 1, widthMm: 0.2, pointsMm: [[-9, 1], [-9, 3]] },
        ],
        localVias: [],
        intraBlockCollisions: 0,
      },
    ],
  };

  const placedA = transformBlockVariant(blockA, blockA.variants[0], 5, 10, 0);
  const placedB = transformBlockVariant(blockB, blockB.variants[0], 15, 10, 0);

  const { placedBlocks, summary } = filterSafeInheritedCopper({
    scene,
    placedBlocks: [placedA, placedB],
    boardBoundsNm: scene.board,
    edgeClearanceMm: 0.3,
    clearanceMm: 0.15,
  });

  assert.deepEqual(
    summary.inheritedNets.map((n) => `${n.blockId}:${n.net}`),
    ['B1:NET_A'],
    `only B1:NET_A should survive; got inherited=${JSON.stringify(summary.inheritedNets)} dropped=${JSON.stringify(summary.droppedNets)}`,
  );
  const droppedMap = new Map(summary.droppedNets.map((d) => [`${d.blockId}:${d.net}`, d.reason]));
  assert.match(droppedMap.get('B1:NET_OOB') ?? '', /越出板框/);
  assert.match(droppedMap.get('B1:SIG_1') ?? '', /盘中孔|Via-in-Pad/);
  assert.match(droppedMap.get('B2:NET_B') ?? '', /异网导线/);
  // Atomicity check: SIG_1 track was ALSO dropped because its via violated Via-in-Pad!
  assert.equal(placedBlocks[0].localTracksWorld.length, 1);
  assert.equal(placedBlocks[0].localViasWorld.length, 0);
  assert.equal(placedBlocks[1].localTracksWorld.length, 0);
});

test('3. 90-degree block rotation preserves exact copper-to-pad alignment and passes offline PcbPatch validation', async () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 4, yMm: 4, net1: 'INTRA_1', net2: 'OUT_1' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 4, yMm: 8, net1: 'INTRA_1', net2: 'OUT_2' });
  const scene = makeScene([r1, r2]);

  const block = synthesizePassiveArrayBlock(scene, {
    blockId: 'B_ROT',
    refs: ['R1', 'R2'],
    cols: 1,
    gapMm: 0.8,
  });
  const preview = await runBlockPreviewRoute(scene, block, block.variants[0]);
  assert.ok(preview && preview.tracks.length > 0, 'Rust ROUTE3D should preview-route INTRA_1');
  const bridged = previewRouteToLocalCopper(preview);
  assert.ok(bridged.localTracks.length > 0);
  const variantWithCopper = {
    ...block.variants[0],
    localTracks: bridged.localTracks,
    localVias: bridged.localVias,
    localCopperSource: 'preview_route',
    previewRoute: preview,
  };

  // Rotate the entire block 90 degrees CCW and place at board center (20, 15)
  const placed90 = transformBlockVariant(block, variantWithCopper, 20, 15, 90);
  const filtered = filterSafeInheritedCopper({
    scene,
    placedBlocks: [placed90],
    boardBoundsNm: scene.board,
    edgeClearanceMm: 0.3,
  });
  assert.equal(filtered.summary.droppedNets.length, 0, `unexpected drops: ${JSON.stringify(filtered.summary.droppedNets)}`);
  assert.equal(filtered.summary.inheritedNets.length, 1);

  const patch = compilePlacedBlocksToPcbPatch(filtered.placedBlocks, { includeLocalCopper: true });
  assert.equal(patch.moveParts?.length, 2);
  assert.ok((patch.addTracks?.length ?? 0) >= 1);

  const val = validatePcbPatchOffline(scene, patch, { enforceBoardContainment: true, minClearanceMm: 0.15 });
  assert.equal(val.ok, true, `combined moveParts+addTracks patch must pass offline validation: ${val.errors.join('; ')}`);

  // Verify the rotated copper ACTUALLY connects the two rotated INTRA_1 pads on the post-move scene!
  const postMoveParts = patch.moveParts.map((m) => {
    const orig = scene.parts.find((p) => p.ref === m.ref);
    return makeTwoPinPart({
      id: orig.id,
      ref: orig.ref,
      xMm: m.xMm,
      yMm: m.yMm,
      net1: orig.pins[0].net,
      net2: orig.pins[1].net,
      layer: m.layer,
      rot: m.rotationDeg,
    });
  });
  // Rotate pad offsets accurately for 90 deg CCW (x' = -y, y' = x)
  for (const p of postMoveParts) {
    if (p.rotation === 90) {
      p.pins[0].xNm = p.xNm;
      p.pins[0].yNm = p.yNm - mm(0.7);
      p.pins[0].bounds = { minXNm: p.xNm - mm(0.35), maxXNm: p.xNm + mm(0.35), minYNm: p.yNm - mm(0.95), maxYNm: p.yNm - mm(0.45) };
      p.pins[1].xNm = p.xNm;
      p.pins[1].yNm = p.yNm + mm(0.7);
      p.pins[1].bounds = { minXNm: p.xNm - mm(0.35), maxXNm: p.xNm + mm(0.35), minYNm: p.yNm + mm(0.45), maxYNm: p.yNm + mm(0.95) };
    }
  }
  const postTracks = [];
  let tid = 0;
  for (const tr of patch.addTracks ?? []) {
    for (let i = 1; i < tr.pointsMm.length; i++) {
      postTracks.push({
        id: `tr_${++tid}`,
        net: tr.net,
        layer: tr.layer,
        widthNm: mm(tr.widthMm),
        a: { xNm: mm(tr.pointsMm[i - 1][0]), yNm: mm(tr.pointsMm[i - 1][1]) },
        b: { xNm: mm(tr.pointsMm[i][0]), yNm: mm(tr.pointsMm[i][1]) },
      });
    }
  }
  const postVias = (patch.addVias ?? []).map((v, i) => ({
    id: `via_${i}`,
    type: 'Via',
    net: v.net,
    layer: 12,
    bounds: {
      minXNm: mm(v.xMm - v.diameterMm / 2),
      minYNm: mm(v.yMm - v.diameterMm / 2),
      maxXNm: mm(v.xMm + v.diameterMm / 2),
      maxYNm: mm(v.yMm + v.diameterMm / 2),
    },
  }));
  const postScene = makeScene(postMoveParts, { tracks: postTracks, obstacles: postVias });
  const incPlan = planIncrementalNetConnections(postScene, ['INTRA_1'], {
    effectiveLayers: [1, 2],
    defaultWidthMm: 0.2,
    defaultClearanceMm: 0.15,
    usePowerSmartDefault: false,
  });
  assert.deepEqual(incPlan.alreadyRoutedNets, ['INTRA_1'], '90°-rotated inherited copper MUST electrically connect rotated pads');
  assert.equal(incPlan.connections.length, 0);
  assert.equal(incPlan.skippedIntraBlockEdges, 1);

  // Verify Macro PNG renders inherited copper cleanly without error
  const png = await renderMacroPackColorPng({
    boardBoundsNm: scene.board,
    placedBlocks: filtered.placedBlocks,
  });
  assert.ok(png && png.pngBase64.length > 500);
});

test('4. Nudge clears stale localTracks so pre-nudge copper never leaks', () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 4, yMm: 4, net1: 'N1', net2: 'N2' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 4, yMm: 8, net1: 'N1', net2: 'N3' });
  const scene = makeScene([r1, r2]);
  const block = synthesizePassiveArrayBlock(scene, { blockId: 'B_NUDGE', refs: ['R1', 'R2'], cols: 1 });
  block.variants[0].localTracks = [{ net: 'N1', layer: 1, widthMm: 0.2, pointsMm: [[0, 0], [0, 3]] }];
  block.variants[0].localVias = [{ net: 'N1', xMm: 0, yMm: 1.5, holeMm: 0.25, diameterMm: 0.45 }];

  const nudged = applyNudgesToModuleBlock(scene, block, [{ ref: 'R2', dxMm: 2, dyMm: 0 }]);
  const activeVar = nudged.variants.find((v) => v.variantId === nudged.activeVariantId);
  assert.equal(activeVar.localTracks, undefined, 'nudged block must clear stale pre-nudge localTracks');
  assert.equal(activeVar.localVias, undefined, 'nudged block must clear stale pre-nudge localVias');
});

test('5. 2.5D Union-Find distinguishes Top vs Bottom layers without via, bridges with via, and routes ONLY inter-block corridor', () => {
  // Block 1: R1.1 <-> R2.1 connected on Top (layer 1)
  // Block 2: R3.1 <-> R4.1 connected via Top + Via + Bottom (layer 1 -> 12 -> 2)
  // Separate net CROSS_NO_VIA: R1.2 (Top) and R3.2 (Bottom) overlap in XY without a via -> MUST NOT merge!
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 4, yMm: 10, net1: 'SHARED_NET', net2: 'CROSS_NO_VIA', layer: 1 });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 8, yMm: 10, net1: 'SHARED_NET', net2: 'NC_2', layer: 1 });
  const r3 = makeTwoPinPart({ id: 'p3', ref: 'R3', xMm: 22, yMm: 10, net1: 'SHARED_NET', net2: 'CROSS_NO_VIA', layer: 2 });
  const r4 = makeTwoPinPart({ id: 'p4', ref: 'R4', xMm: 26, yMm: 10, net1: 'SHARED_NET', net2: 'NC_4', layer: 1 });

  const scene = makeScene([r1, r2, r3, r4], {
    tracks: [
      // Block 1 intra-block on Layer 1
      { id: 't1', net: 'SHARED_NET', layer: 1, widthNm: mm(0.2), a: { xNm: mm(3.3), yNm: mm(10) }, b: { xNm: mm(7.3), yNm: mm(10) } },
      // Block 2 intra-block: R3.1 (layer 2) -> via @ (23.5, 10) -> R4.1 (layer 1)
      { id: 't2', net: 'SHARED_NET', layer: 2, widthNm: mm(0.2), a: { xNm: mm(21.3), yNm: mm(10) }, b: { xNm: mm(23.5), yNm: mm(10) } },
      { id: 't3', net: 'SHARED_NET', layer: 1, widthNm: mm(0.2), a: { xNm: mm(23.5), yNm: mm(10) }, b: { xNm: mm(25.3), yNm: mm(10) } },
      // CROSS_NO_VIA: Layer 1 trace crosses Layer 2 trace at (14, 10) with NO via!
      { id: 't4', net: 'CROSS_NO_VIA', layer: 1, widthNm: mm(0.2), a: { xNm: mm(4.7), yNm: mm(10) }, b: { xNm: mm(15), yNm: mm(10) } },
      { id: 't5', net: 'CROSS_NO_VIA', layer: 2, widthNm: mm(0.2), a: { xNm: mm(13), yNm: mm(10) }, b: { xNm: mm(22.7), yNm: mm(10) } },
    ],
    obstacles: [
      {
        id: 'v_bridge',
        type: 'Via',
        net: 'SHARED_NET',
        layer: 12,
        bounds: { minXNm: mm(23.25), minYNm: mm(9.75), maxXNm: mm(23.75), maxYNm: mm(10.25) },
      },
    ],
  });

  const plan = planIncrementalNetConnections(scene, ['SHARED_NET', 'CROSS_NO_VIA'], {
    effectiveLayers: [1, 2],
    defaultWidthMm: 0.2,
    defaultClearanceMm: 0.15,
    usePowerSmartDefault: false,
    incremental: true,
  });

  const sharedConns = plan.connections.filter((c) => c.net === 'SHARED_NET');
  const crossConns = plan.connections.filter((c) => c.net === 'CROSS_NO_VIA');

  // SHARED_NET has 4 pads in 2 routed islands -> MUST emit ONLY 1 inter-block bridge (skipping 2 intra-block edges)!
  assert.equal(sharedConns.length, 1, 'SHARED_NET must only emit 1 inter-block connection between the 2 routed islands');
  assert.equal(plan.skippedIntraBlockEdges, 2);
  // That 1 edge must connect closest cross-island pads: R2.1 (x=7.3) <-> R3.1 (x=21.3)
  const xs = [sharedConns[0].fromPt.xNm / 1e6, sharedConns[0].toPt.xNm / 1e6].sort((a, b) => a - b);
  assert.ok(Math.abs(xs[0] - 7.3) < 0.05 && Math.abs(xs[1] - 21.3) < 0.05, `expected R2.1<->R3.1 bridge, got ${JSON.stringify(xs)}`);

  // CROSS_NO_VIA has Top track overlapping Bottom track with NO via -> MUST NOT merge!
  assert.equal(crossConns.length, 1, 'Top and Bottom tracks without a via must stay disconnected');
});

test('6. Full end-to-end Block-First Stage 1 -> Stage 2 (inherit copper) -> Stage 3 incremental route.rust_3d skips already-routed intra-block net and bridges inter-block net', async () => {
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v12-copper-'));
  try {
    // 2 blocks: B1 (R1, R2 sharing INTRA_1 + CROSS_NET), B2 (R3, R4 sharing INTRA_2 + CROSS_NET)
    let liveParts = [
      makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 5, yMm: 5, net1: 'INTRA_1', net2: 'CROSS_NET' }),
      makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 9, yMm: 5, net1: 'INTRA_1', net2: 'NC_A' }),
      makeTwoPinPart({ id: 'p3', ref: 'R3', xMm: 22, yMm: 5, net1: 'INTRA_2', net2: 'CROSS_NET' }),
      makeTwoPinPart({ id: 'p4', ref: 'R4', xMm: 26, yMm: 5, net1: 'INTRA_2', net2: 'NC_B' }),
    ];
    let liveTracks = [];
    let liveVias = [];

    const makeLiveScene = () =>
      makeScene(liveParts, {
        tracks: liveTracks,
        obstacles: liveVias,
      });

    // Mock patchService that applies moveParts + addTracks + addVias into live state
    const patchSvc = {
      captureLiveScene: async () => ({ scene: makeLiveScene() }),
      resolveLockedRefs: () => new Set(),
      applyPatch: async ({ patch }) => {
        for (const m of patch.moveParts ?? []) {
          const orig = liveParts.find((p) => p.ref === m.ref);
          if (!orig) continue;
          const rot = ((m.rotationDeg ?? 0) % 360 + 360) % 360;
          const rad = (rot * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const rotPt = (dx, dy) => [dx * c - dy * s, dx * s + dy * c];
          const [p1dx, p1dy] = rotPt(-0.7, 0);
          const [p2dx, p2dy] = rotPt(0.7, 0);
          const hw = rot === 90 || rot === 270 ? 0.35 : 0.25;
          const hh = rot === 90 || rot === 270 ? 0.25 : 0.35;
          orig.xNm = mm(m.xMm);
          orig.yNm = mm(m.yMm);
          orig.rotation = rot;
          orig.layer = m.layer ?? orig.layer;
          orig.pins[0].xNm = mm(m.xMm + p1dx);
          orig.pins[0].yNm = mm(m.yMm + p1dy);
          orig.pins[0].bounds = { minXNm: mm(m.xMm + p1dx - hw), maxXNm: mm(m.xMm + p1dx + hw), minYNm: mm(m.yMm + p1dy - hh), maxYNm: mm(m.yMm + p1dy + hh) };
          orig.pins[1].xNm = mm(m.xMm + p2dx);
          orig.pins[1].yNm = mm(m.yMm + p2dy);
          orig.pins[1].bounds = { minXNm: mm(m.xMm + p2dx - hw), maxXNm: mm(m.xMm + p2dx + hw), minYNm: mm(m.yMm + p2dy - hh), maxYNm: mm(m.yMm + p2dy + hh) };
        }
        let tid = liveTracks.length;
        for (const tr of patch.addTracks ?? []) {
          for (let i = 1; i < tr.pointsMm.length; i++) {
            liveTracks.push({
              id: `lt_${++tid}`,
              net: tr.net,
              layer: tr.layer,
              widthNm: mm(tr.widthMm),
              a: { xNm: mm(tr.pointsMm[i - 1][0]), yNm: mm(tr.pointsMm[i - 1][1]) },
              b: { xNm: mm(tr.pointsMm[i][0]), yNm: mm(tr.pointsMm[i][1]) },
            });
          }
        }
        for (const v of patch.addVias ?? []) {
          liveVias.push({
            id: `lv_${liveVias.length + 1}`,
            type: 'Via',
            net: v.net,
            layer: 12,
            bounds: {
              minXNm: mm(v.xMm - v.diameterMm / 2),
              maxXNm: mm(v.xMm + v.diameterMm / 2),
              minYNm: mm(v.yMm - v.diameterMm / 2),
              maxYNm: mm(v.yMm + v.diameterMm / 2),
            },
          });
        }
        return { ok: true, checkpointId: 'cp-1', validation: { ok: true, errors: [], warnings: [], summary: {} }, canvasResult: { ok: true } };
      },
    };

    const dbPath = path.join(wsDir, 'tool-lib.db');
    const toolStore = new PcbToolLibraryStore(dbPath);
    const blockSvc = createBlockFirstService({ patchService: patchSvc, toolStore });
    try {
      // Stage 1: build B1 & B2 (auto runs Rust previewRoute + bridges into localTracks/localVias!)
      const b1Res = await blockSvc.buildBlock({
        workspaceDir: wsDir,
        block_id: 'B1',
        refs: ['R1', 'R2'],
        strategy: 'passive_array',
        params: { cols: 2, gap_mm: 0.8 },
      });
      const b2Res = await blockSvc.buildBlock({
        workspaceDir: wsDir,
        block_id: 'B2',
        refs: ['R3', 'R4'],
        strategy: 'passive_array',
        params: { cols: 2, gap_mm: 0.8 },
      });
      assert.equal(b1Res.ok, true);
      assert.equal(b2Res.ok, true);
      assert.ok(b1Res.block.active_variant.local_copper.track_segments > 0, 'Stage 1 B1 must bridge previewRoute into local_copper');
      assert.ok(b2Res.block.active_variant.local_copper.track_segments > 0, 'Stage 1 B2 must bridge previewRoute into local_copper');

      // Stage 2: pack & apply (inherits block copper by default!)
      const packRes = await blockSvc.packBlocks({
        workspaceDir: wsDir,
        block_ids: ['B1', 'B2'],
        options: { useMacroPrior: false, allowRotation: false, interBlockGapMm: 2.0 },
        apply: true,
      });
      assert.equal(packRes.ok, true, `pack failed: ${JSON.stringify(packRes.validation_errors)}`);
      assert.ok(packRes.packed.inheritedCopper.totalTrackSegments > 0, 'Stage 2 pack must inherit verified intra-block copper');
      assert.equal(packRes.packed.inheritedCopper.droppedNets.length, 0);
      assert.ok(liveTracks.length > 0, 'Inherited intra-block tracks must be written to live board');

      // Stage 3a: route.rust_3d on INTRA_1 & INTRA_2 -> BOTH must be detected as already_routed (0 new tracks)!
      const intraOnly = await blockSvc.runTool({
        workspaceDir: wsDir,
        mode: 'library',
        tool_id: 'route.rust_3d',
        params: { nets: ['INTRA_1', 'INTRA_2'] },
      });
      assert.equal(intraOnly.ok, true);
      assert.equal(intraOnly.result_kind, 'analyze');
      assert.equal(intraOnly.analysis.status, 'already_routed');
      assert.deepEqual(intraOnly.meta.already_routed_nets.sort(), ['INTRA_1', 'INTRA_2']);

      // Stage 3b: route.rust_3d on ALL nets (INTRA_1, INTRA_2, CROSS_NET) -> routes ONLY CROSS_NET!
      const allNets = await blockSvc.runTool({
        workspaceDir: wsDir,
        mode: 'library',
        tool_id: 'route.rust_3d',
        params: { nets: ['INTRA_1', 'INTRA_2', 'CROSS_NET'] },
        include_patch: true,
      });
      assert.equal(allNets.ok, true);
      assert.equal(allNets.result_kind, 'patch');
      assert.deepEqual(allNets.meta.already_routed_nets.sort(), ['INTRA_1', 'INTRA_2']);
      assert.ok(allNets.meta.routed_segments > 0);
      assert.ok(
        allNets.patch.addTracks.every((t) => t.net === 'CROSS_NET'),
        `Stage 3 incremental route must ONLY emit tracks for CROSS_NET, got nets=${[...new Set(allNets.patch.addTracks.map((t) => t.net))].join(',')}`,
      );
    } finally {
      toolStore.close();
      shutdownRustWorker({ force: true });
    }
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('7. scene.ts capture extracts exact free signal-layer tracks via pcb_PrimitiveLine.getAll() without touching Layer 11 outlines', async () => {
  const mkRow = (primitiveId, type, layerId, net, bbox, componentId) => ({
    primitiveId,
    type,
    layerId,
    net,
    locked: false,
    bbox,
    ...(componentId ? { componentId } : {}),
  });
  const outlinePoly = {
    getState_PrimitiveId: () => 'out-1',
    getState_LineWidth: () => 10,
    getState_Polygon: () => ({
      getSource: () => ['R', 0, 1000, 1000, 1000, 0, 0],
    }),
  };
  const diagLine = {
    getState_PrimitiveId: () => 'ln-diag-1',
    getState_StartX: () => 100,
    getState_StartY: () => 100,
    getState_EndX: () => 300,
    getState_EndY: () => 300,
    getState_LineWidth: () => 8,
    getState_Net: () => 'SIG_DIAG',
    getState_Layer: () => 1,
  };
  const outlineLine = {
    getState_PrimitiveId: () => 'out-1',
    getState_StartX: () => 0,
    getState_StartY: () => 0,
    getState_EndX: () => 1000,
    getState_EndY: () => 0,
    getState_LineWidth: () => 10,
    getState_Net: () => '',
    getState_Layer: () => 11,
  };

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, uuid: 'pcb-1', tabId: 'tab-1', parentProjectUuid: 'proj-1' }),
    },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb-1', parentProjectUuid: 'proj-1', name: 'PCB1' }) },
    dmt_Project: { getCurrentProjectInfo: async () => ({ uuid: 'proj-1', name: 'Proj1' }) },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => [] },
    pcb_Primitive: {
      findPrimitives: async () => ({
        total: 2,
        hasMore: false,
        nextCursor: undefined,
        items: [
          mkRow('out-1', 'Polyline', 11, '', { left: -5, bottom: -5, right: 1005, top: 1005 }),
          mkRow('ln-diag-1', 'Line', 1, 'SIG_DIAG', { left: 96, bottom: 96, right: 304, top: 304 }),
        ],
      }),
    },
    pcb_PrimitivePolyline: { getAll: async () => [outlinePoly] },
    pcb_PrimitiveLine: {
      getAll: async (_net, layer) => (layer === 11 ? [] : [diagLine, outlineLine]),
    },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveComponent: { getAll: async () => [] },
    sys_FileManager: {
      getDocumentSource: async () => '{"type":"DOCHEAD"}||{"uuid":"pcb-1","docType":"PCB"}|\n',
    },
  };

  const captured = await readScene(eda, undefined, { ignoreSelection: true });
  assert.equal(captured.tracks?.length, 1, 'only free signal-layer copper track should be captured');
  assert.equal(captured.tracks[0].id, 'ln-diag-1');
  assert.equal(captured.tracks[0].net, 'SIG_DIAG');
  assert.equal(captured.tracks[0].layer, 1);
  assert.equal(captured.tracks[0].a.xNm, 2_540_000); // 100 mil = 2.54 mm
  assert.equal(captured.tracks[0].b.xNm, 7_620_000); // 300 mil = 7.62 mm
  assert.equal(captured.tracks[0].widthNm, 203_200); // 8 mil = 0.2032 mm
});

test('8. Red-Team P0-1: dynamic Pour/Poured planes and same-net Fill copper never wipe out inherited Layer-2 tracks or vias, and auto-set rebuildCopper', () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 5, yMm: 10, net1: 'SIG_L2', net2: 'GND' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 12, yMm: 10, net1: 'SIG_L2', net2: 'GND' });
  const scene = makeScene([r1, r2], {
    board: { minXNm: mm(0), minYNm: mm(0), maxXNm: mm(30), maxYNm: mm(20) },
    obstacles: [
      // Full-board Bottom-layer GND Pour
      { id: 'pour_gnd', type: 'Pour', net: 'GND', layer: 2, bounds: { minXNm: mm(0.5), minYNm: mm(0.5), maxXNm: mm(29.5), maxYNm: mm(19.5) } },
      // Same-net Fill on GND near via
      { id: 'fill_gnd', type: 'Fill', net: 'GND', layer: 1, bounds: { minXNm: mm(7), minYNm: mm(12), maxXNm: mm(10), maxYNm: mm(15) } },
    ],
  });

  const block = {
    blockId: 'B_POUR',
    strategy: 'test',
    refs: ['R1', 'R2'],
    activeVariantId: 'v1',
    createdAt: new Date().toISOString(),
    variants: [
      {
        variantId: 'v1',
        label: 'v1',
        collisionRects: [
          { minX: -1, minY: -0.6, maxX: 1, maxY: 0.6, ref: 'R1' },
          { minX: 6, minY: -0.6, maxX: 8, maxY: 0.6, ref: 'R2' },
        ],
        aabb: { minX: -1, minY: -0.6, maxX: 8, maxY: 0.6, width: 9, height: 1.2 },
        realAreaMm2: 4.8,
        fillRatio: 0.44,
        ports: [],
        partsRel: [
          { ref: 'R1', id: 'p1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: -1, minY: -0.55, maxX: 1, maxY: 0.55 } },
          { ref: 'R2', id: 'p2', xMm: 7, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: 6, minY: -0.55, maxX: 8, maxY: 0.55 } },
        ],
        localTracks: [
          // Layer-2 non-GND trace passing directly through the Pour region
          { net: 'SIG_L2', layer: 2, widthMm: 0.2, pointsMm: [[-0.7, 2.5], [6.3, 2.5]] },
        ],
        localVias: [
          { net: 'SIG_L2', xMm: -0.7, yMm: 2.5, holeMm: 0.25, diameterMm: 0.45 },
          // Same-net GND via inside same-net Fill (non-pad!) -> MUST survive (not false Via-in-Pad!)
          { net: 'GND', xMm: 3.5, yMm: 3.5, holeMm: 0.25, diameterMm: 0.45 },
        ],
        intraBlockCollisions: 0,
      },
    ],
  };

  const packed = packNonRectModuleBlocks(scene, [block], {
    legalizeOnly: true,
    allowRotation: false,
    seedOriginsMm: { B_POUR: { xMm: 5, yMm: 10 } },
  });
  assert.equal(packed.inheritedCopper.droppedNets.length, 0, `Pour/Fill must not drop valid copper: ${JSON.stringify(packed.inheritedCopper.droppedNets)}`);
  assert.equal(packed.inheritedCopper.totalTrackSegments, 1);
  assert.equal(packed.inheritedCopper.totalVias, 2);
  assert.equal(packed.patch.rebuildCopper, true, 'scene with existing Pour must set rebuildCopper=true');
});

test('9. Red-Team P0-2: 0.05mm air gap and diagonal Line outer AABB never falsely merge disconnected pads', () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 5, yMm: 10, net1: 'AIR_GAP', net2: 'DIAG_NET' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 12, yMm: 10, net1: 'AIR_GAP', net2: 'NC_1' });
  const r3 = makeTwoPinPart({ id: 'p3', ref: 'R3', xMm: 15, yMm: 12, net1: 'DIAG_NET', net2: 'NC_2' });
  const scene = makeScene([r1, r2, r3], {
    tracks: [
      // Stops 0.05mm (50 µm) short of R2.1 left pad edge (12 - 0.95 = 11.05; track half-width 0.10 -> copper edge 11.00!)
      { id: 't_gap', net: 'AIR_GAP', layer: 1, widthNm: mm(0.2), a: { xNm: mm(4.3), yNm: mm(10) }, b: { xNm: mm(10.90), yNm: mm(10) } },
    ],
    obstacles: [
      // Diagonal Line obstacle (10mm x 10mm AABB) with NO exact `scene.tracks` entry — covers R3.1 inside its bounding box!
      { id: 'diag_box', type: 'Line', net: 'DIAG_NET', layer: 1, bounds: { minXNm: mm(5), minYNm: mm(9), maxXNm: mm(16), maxYNm: mm(14) } },
    ],
  });

  const plan = planIncrementalNetConnections(scene, ['AIR_GAP', 'DIAG_NET'], {
    effectiveLayers: [1, 2],
    defaultWidthMm: 0.2,
    defaultClearanceMm: 0.15,
    usePowerSmartDefault: false,
  });
  assert.equal(plan.alreadyRoutedNets.length, 0, 'neither air-gapped net nor diagonal-AABB net may be falsely marked already_routed');
  assert.equal(plan.connections.filter((c) => c.net === 'AIR_GAP').length, 1);
  assert.equal(plan.connections.filter((c) => c.net === 'DIAG_NET').length, 1);
});

test('10. Red-Team P0-3: recoverLocalBoxAtPartZeroNm preserves full pad OBB on 100°-tilted components (catches Via-in-Pad)', () => {
  // Real pad 1.2mm x 0.4mm centered at part origin, originally rotated 100° CCW
  const W = 1.2;
  const H = 0.4;
  const rad = (100 * Math.PI) / 180;
  const bw = W * Math.abs(Math.cos(rad)) + H * Math.abs(Math.sin(rad));
  const bh = W * Math.abs(Math.sin(rad)) + H * Math.abs(Math.cos(rad));
  const tiltedPart = {
    id: 'p_tilt',
    name: 'LED_TILT',
    ref: 'D1',
    layer: 1,
    rotation: 100,
    xNm: mm(10),
    yNm: mm(10),
    fixed: false,
    frame: { minXNm: mm(10 - bw / 2), minYNm: mm(10 - bh / 2), maxXNm: mm(10 + bw / 2), maxYNm: mm(10 + bh / 2) },
    bounds: { minXNm: mm(10 - bw / 2), minYNm: mm(10 - bh / 2), maxXNm: mm(10 + bw / 2), maxYNm: mm(10 + bh / 2) },
    pins: [
      {
        id: 'p_tilt_1',
        number: '1',
        net: 'LED_A',
        layer: 1,
        xNm: mm(10),
        yNm: mm(10),
        bounds: { minXNm: mm(10 - bw / 2), minYNm: mm(10 - bh / 2), maxXNm: mm(10 + bw / 2), maxYNm: mm(10 + bh / 2) },
      },
    ],
  };

  // Unrotate to 0° at (20, 20): full pad halfW MUST be 0.60mm (NOT shrunk to 0.301mm!)
  const obb0 = transformPartSubObbMm(tiltedPart, tiltedPart.pins[0].bounds, 20, 20, 0, 1);
  assert.ok(Math.abs(obb0.halfW - 0.6) < 0.02, `expected full halfW≈0.60mm, got ${obb0.halfW}`);
  assert.ok(Math.abs(obb0.halfH - 0.2) < 0.02, `expected full halfH≈0.20mm, got ${obb0.halfH}`);

  // Via placed at x=20.55 (inside real 0.60mm pad halfW!) MUST be rejected as Via-in-Pad
  const scene = makeScene([tiltedPart]);
  const val = validatePcbPatchOffline(scene, {
    moveParts: [{ ref: 'D1', xMm: 20, yMm: 20, rotationDeg: 0, layer: 1 }],
    addVias: [{ net: 'LED_A', xMm: 20.55, yMm: 20, holeMm: 0.25, diameterMm: 0.45 }],
  });
  assert.equal(val.ok, false);
  assert.ok(val.errors.some((e) => /盘中孔|Via-in-Pad/.test(e)), `expected Via-in-Pad rejection, got: ${val.errors.join('; ')}`);
});

test('11. Red-Team P1-1 & P2-1: PTH Layer-12 stays Layer 12 (routes to Bottom SMD with allow_vias=false), duplicate nets deduped, skipped nets do not shrink clearance', () => {
  const j1 = makeTwoPinPart({ id: 'j1', ref: 'J1', xMm: 5, yMm: 10, net1: 'PTH_BOT', net2: 'DONE_NARROW', layer: 1 });
  j1.pins[0].layer = 12; // Through-hole pin!
  const rBot = makeTwoPinPart({ id: 'rb', ref: 'R_BOT', xMm: 14, yMm: 10, net1: 'PTH_BOT', net2: 'DONE_NARROW', layer: 2 });
  rBot.pins[1].layer = 1;
  const scene = makeScene([j1, rBot], {
    tracks: [
      { id: 't_done', net: 'DONE_NARROW', layer: 1, widthNm: mm(0.15), a: { xNm: mm(5.7), yNm: mm(10) }, b: { xNm: mm(14.7), yNm: mm(10) } },
    ],
  });

  const plan = planIncrementalNetConnections(scene, ['DONE_NARROW', 'PTH_BOT', 'PTH_BOT'], {
    effectiveLayers: [1, 2],
    overrideClearancesMm: { DONE_NARROW: 0.12, PTH_BOT: 0.25 },
    defaultWidthMm: 0.2,
    defaultClearanceMm: 0.15,
    usePowerSmartDefault: false,
  });

  assert.deepEqual(plan.alreadyRoutedNets, ['DONE_NARROW']);
  assert.equal(plan.connections.length, 1, 'duplicate PTH_BOT must be deduplicated');
  const layers = [plan.connections[0].fromLayer, plan.connections[0].toLayer].sort((a, b) => a - b);
  assert.deepEqual(layers, [2, 12], 'PTH pin must preserve layer 12 rather than downgrading to layer 1');
  assert.equal(plan.minConnClearNm, mm(0.25), 'skipped DONE_NARROW must not shrink minConnClearNm below active PTH_BOT 0.25mm');
});

test('12. Red-Team P1-2, P1-4, P2-2: per-net clearance rule, segment budget cap, same-net drill breakout, and board hole without polygon', () => {
  const r1 = makeTwoPinPart({ id: 'p1', ref: 'R1', xMm: 5, yMm: 10, net1: 'HV_NET', net2: 'NET_HOLE' });
  const r2 = makeTwoPinPart({ id: 'p2', ref: 'R2', xMm: 15, yMm: 10, net1: 'NET_DRILL', net2: 'NET_OK' });
  const scene = makeScene([r1, r2], {
    board: { minXNm: mm(0), minYNm: mm(0), maxXNm: mm(30), maxYNm: mm(20) },
    obstacles: [
      // Pre-existing same-net via on NET_DRILL at (20, 15)
      { id: 'v_exist', type: 'Via', net: 'NET_DRILL', layer: 12, bounds: { minXNm: mm(19.75), minYNm: mm(14.75), maxXNm: mm(20.25), maxYNm: mm(15.25) } },
    ],
  });

  const block = {
    blockId: 'B_RT',
    strategy: 'test',
    refs: ['R1', 'R2'],
    activeVariantId: 'v1',
    createdAt: new Date().toISOString(),
    variants: [
      {
        variantId: 'v1',
        label: 'v1',
        collisionRects: [{ minX: -1, minY: -1, maxX: 11, maxY: 1, ref: 'R1' }],
        aabb: { minX: -1, minY: -1, maxX: 11, maxY: 1, width: 12, height: 2 },
        realAreaMm2: 24,
        fillRatio: 1,
        ports: [],
        partsRel: [
          { ref: 'R1', id: 'p1', xMm: 0, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: -1, minY: -0.55, maxX: 1, maxY: 0.55 } },
          { ref: 'R2', id: 'p2', xMm: 10, yMm: 0, rotationDeg: 0, layer: 1, localBoundsMm: { minX: 9, minY: -0.55, maxX: 11, maxY: 0.55 } },
        ],
        localTracks: [
          // HV_NET trace passes 0.25mm above R1.2 pad (pad top is y=0.35 -> trace at y=0.70, hw=0.10 => edge gap 0.25mm < HV 0.40mm!)
          { net: 'HV_NET', layer: 1, widthMm: 0.2, pointsMm: [[-0.7, 0.7], [1.5, 0.7]] },
          // NET_HOLE passes directly through board hole at world [24..26, 14..16] (local [19..21, 4..6])
          { net: 'NET_HOLE', layer: 1, widthMm: 0.2, pointsMm: [[18, 5], [22, 5]] },
          // NET_OK clean legal trace
          { net: 'NET_OK', layer: 1, widthMm: 0.2, pointsMm: [[10.7, 0], [10.7, -3]] },
        ],
        localVias: [
          // Same-net via 0.15mm away from existing NET_DRILL via at world (20, 15) -> drill breakout!
          { net: 'NET_DRILL', xMm: 15.15, yMm: 5.0, holeMm: 0.25, diameterMm: 0.45 },
        ],
        intraBlockCollisions: 0,
      },
    ],
  };

  const placed = transformBlockVariant(block, block.variants[0], 5, 10, 0);
  const hole = [
    { xNm: mm(24), yNm: mm(14) },
    { xNm: mm(26), yNm: mm(14) },
    { xNm: mm(26), yNm: mm(16) },
    { xNm: mm(24), yNm: mm(16) },
  ];
  const res = filterSafeInheritedCopper({
    scene,
    placedBlocks: [placed],
    boardBoundsNm: scene.board,
    // Deliberately OMIT boardPolygonNm while supplying boardHolesNm (P2-2)
    boardHolesNm: [hole],
    resolveNetClearanceMm: (net) => (net === 'HV_NET' ? 0.4 : 0.135),
  });

  assert.deepEqual(res.summary.inheritedNets.map((n) => n.net), ['NET_OK']);
  const dropMap = new Map(res.summary.droppedNets.map((d) => [d.net, d.reason]));
  assert.match(dropMap.get('HV_NET') ?? '', /间距不足/);
  assert.match(dropMap.get('NET_HOLE') ?? '', /安装孔|挖槽|板框/);
  assert.match(dropMap.get('NET_DRILL') ?? '', /连孔|孔壁间距/);
});
