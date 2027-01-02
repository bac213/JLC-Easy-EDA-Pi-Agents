import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveAdaptiveRoutingGridNm,
} from '../dist/pcb/block-first/patchBuilders.js';
import {
  parseRoute3DFrame,
  route3DWithRustWorker,
} from '../dist/pcb/rust-bridge/route3d.js';
import { readScene } from '../dist/pcb/scene.js';
import {
  clearPcbGuiSessionCache,
  resolvePcbGuiSession,
} from '../dist/pcb/guiSessions.js';
import { runLocalPatchDifftest } from '../dist/pcb/localDifftest.js';
import { packNonRectModuleBlocks } from '../dist/pcb/blockMacroPacker.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';
import { createBlockFirstService } from '../dist/pcb/block-first/service.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import {
  CanvasLockBusyError,
  createCanvasMutex,
} from '../dist/tools/edaInspectService.js';

const schBlocksMod = await import('../../agent-assets/extensions/eda-tools/schBlocks.ts');
const schBlocks = schBlocksMod.default ?? schBlocksMod;

const mm = (v) => Math.round(v * 1e6);

const tmpDirs = [];
const openStores = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  clearPcbGuiSessionCache();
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

function makePin(ref, number, net, xMm, yMm, wMm = 0.6, hMm = 0.6, layer = 1) {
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

function makeScene(opts = {}) {
  const w = opts.widthMm ?? 60;
  const h = opts.heightMm ?? 50;
  const minX = opts.minXMm ?? 0;
  const minY = opts.minYMm ?? 0;
  const maxX = minX + w;
  const maxY = minY + h;
  return {
    target: { project: 'proj-v35', pcb: 'pcb-v35', tab: 'tab-v35' },
    selected: [],
    board: { minXNm: mm(minX), minYNm: mm(minY), maxXNm: mm(maxX), maxYNm: mm(maxY) },
    outlineId: 'outline-v35',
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

describe('WS1: Adaptive routing grid & Rust soft time_budget_ms', () => {
  test('1a. resolveAdaptiveRoutingGridNm adapts by span while protecting fine-pitch IC pins', () => {
    const coarseParts = [
      makePart('R1', 20, 20, 2, 1.2, [
        makePin('R1', 1, 'NET_A', 19, 20, 0.8, 0.8),
        makePin('R1', 2, 'NET_B', 21, 20, 0.8, 0.8),
      ]),
    ];

    // Explicit override always wins
    expect(
      resolveAdaptiveRoutingGridNm({
        parts: coarseParts,
        window: { minXNm: 0, minYNm: 0, maxXNm: mm(160), maxYNm: mm(100) },
        explicitGridMm: 0.075,
      }).gridNm,
    ).toBe(75_000);

    // Small window <= 75 mm -> 2 mil (50.8 um)
    expect(
      resolveAdaptiveRoutingGridNm({
        parts: coarseParts,
        window: { minXNm: 0, minYNm: 0, maxXNm: mm(70), maxYNm: mm(50) },
      }).gridNm,
    ).toBe(50_800);

    // Medium window (> 75 mm, <= 130 mm) without fine-pitch IC -> 4 mil (101.6 um)
    expect(
      resolveAdaptiveRoutingGridNm({
        parts: coarseParts,
        window: { minXNm: 0, minYNm: 0, maxXNm: mm(100), maxYNm: mm(60) },
      }).gridNm,
    ).toBe(101_600);

    // Large window (> 130 mm) without fine-pitch IC -> 5 mil (127 um)
    expect(
      resolveAdaptiveRoutingGridNm({
        parts: coarseParts,
        window: { minXNm: 0, minYNm: 0, maxXNm: mm(150), maxYNm: mm(90) },
      }).gridNm,
    ).toBe(127_000);

    // Large window WITH fine-pitch 8+ pin IC inside window (0.25 mm pads @ 0.5 mm pitch) -> stays 2 mil (50.8 um)!
    const fineQfn = makePart(
      'U1',
      60,
      40,
      5,
      5,
      Array.from({ length: 8 }, (_, idx) =>
        makePin('U1', idx + 1, `S${idx + 1}`, 57.5, 38.25 + idx * 0.5, 0.25, 0.6),
      ),
    );
    const fineRes = resolveAdaptiveRoutingGridNm({
      parts: [fineQfn],
      window: { minXNm: 0, minYNm: 0, maxXNm: mm(150), maxYNm: mm(90) },
    });
    expect(fineRes.hasFinePitchIcPads).toBe(true);
    expect(fineRes.gridNm).toBe(50_800);
  });

  test('1b. parseRoute3DFrame decodes BUDGET_STOPPED flag while preserving routed tracks', () => {
    const parsed = parseRoute3DFrame(
      [
        'OK_ROUTE3D 1 0 1 4096 2',
        'TRACK\tc0\tNET_A\t1\t200000\t0\t0\t5000000\t0',
        'UNRESOLVED\tc1\tNET_B\ttime_budget_exceeded',
        'BUDGET_STOPPED\t1',
      ],
      123,
    );
    expect(parsed.budgetStopped).toBe(true);
    expect(parsed.tracks.length).toBe(1);
    expect(parsed.unresolved.length).toBe(1);
    expect(parsed.unresolved[0].reason).toBe('time_budget_exceeded');
  });

  test('1c. Rust worker accepts trailing time_budget_ms cleanly on live ROUTE3D call', async () => {
    const res = await route3DWithRustWorker(
      {
        gridNm: 50_800,
        trackWidthNm: 200_000,
        clearanceNm: 150_000,
        viaHoleNm: 300_000,
        viaDiameterNm: 600_000,
        allowVias: true,
        layers: [1, 2],
        timeBudgetMs: 2_000,
        window: { minXNm: 0, minYNm: 0, maxXNm: mm(20), maxYNm: mm(10) },
        usable: { minXNm: 0, minYNm: 0, maxXNm: mm(20), maxYNm: mm(10) },
        obstacles: [],
        existingLines: [],
        pads: [
          {
            id: 'p1',
            net: 'SIG1',
            layer: 1,
            center: { xNm: mm(2), yNm: mm(5) },
            bounds: { minXNm: mm(1.7), minYNm: mm(4.7), maxXNm: mm(2.3), maxYNm: mm(5.3) },
          },
          {
            id: 'p2',
            net: 'SIG1',
            layer: 1,
            center: { xNm: mm(18), yNm: mm(5) },
            bounds: { minXNm: mm(17.7), minYNm: mm(4.7), maxXNm: mm(18.3), maxYNm: mm(5.3) },
          },
        ],
        connections: [
          {
            id: 'c0',
            net: 'SIG1',
            fromLayer: 1,
            toLayer: 1,
            fromPt: { xNm: mm(2), yNm: mm(5) },
            toPt: { xNm: mm(18), yNm: mm(5) },
            fromBounds: { minXNm: mm(1.7), minYNm: mm(4.7), maxXNm: mm(2.3), maxYNm: mm(5.3) },
            toBounds: { minXNm: mm(17.7), minYNm: mm(4.7), maxXNm: mm(18.3), maxYNm: mm(5.3) },
            priority: 1,
          },
        ],
      },
      { timeoutMs: 8_000 },
    );
    expect(res).not.toBeNull();
    expect(res.tracks.length).toBeGreaterThan(0);
    expect(res.unresolved.length).toBe(0);
  });
});

describe('WS2: D2 self-sealing refinement (qfn_escape exemption + multi-layer via-pocket downgrade)', () => {
  test('2a. Multi-layer SMD pad sealed on TopLayer with open via-pocket downgrades to d2Warnings when allowViaEscape=true, and hard-blocks when allowViaEscape=false', () => {
    // U5 pin 1 (NET_S) is an SMD pad on TopLayer (layer 1) surrounded by a TopLayer ring at 1.6 mm radius:
    // the ring closes horizontal escape on TopLayer, YET leaves ample 1.1 mm clear interior space inside the ring
    // where a legal 0.60 mm via stub can drop to BottomLayer (layer 2)!
    const u5 = makePart('U5', 25, 25, 0.8, 0.8, [
      makePin('U5', 1, 'NET_S', 25.0, 25.0, 0.4, 0.4, 1),
    ]);
    const rFar = makePart('R9', 45, 25, 1.0, 1.0, [
      makePin('R9', 1, 'NET_S', 45.0, 25.0, 0.5, 0.5, 1),
    ]);
    const scene = makeScene({ parts: [u5, rFar] });

    // An octagonal copper wall on TopLayer at apothem 1.45 mm around U5.1:
    // - Blocks ALL 8 escape rays (length 1.7 mm > 1.45 mm) and doglegs on TopLayer!
    // - Yet leaves interior clear radius 1.35 mm -> fits a legal 0.60 mm via pocket at (25.85, 25.0)
    //   clear of both own pad and ring wall, with a DRC-clean TopLayer stub!
    const R = 1.45 / Math.cos(Math.PI / 8); // circumradius for apothem 1.45 mm
    const octPts = Array.from({ length: 9 }, (_, i) => {
      const a = (i % 8) * (Math.PI / 4) + Math.PI / 8;
      return [
        Math.round((25 + R * Math.cos(a)) * 1000) / 1000,
        Math.round((25 + R * Math.sin(a)) * 1000) / 1000,
      ];
    });
    const wallPatch = {
      label: 'ring-wall',
      addTracks: [
        { net: 'OTHER', layer: 1, widthMm: 0.2, pointsMm: octPts },
      ],
    };

    // With allowViaEscape: false -> MUST hard-block on D2
    const strictDiff = runLocalPatchDifftest({
      scene,
      patch: wallPatch,
      allowViaEscape: false,
    });
    expect(strictDiff.ok).toBe(false);
    expect(strictDiff.d2SelfSealing.some((p) => p.padKey === 'U5.1')).toBe(true);

    // With allowViaEscape: true (2-layer board) -> downgrades to warning because legal via pocket exists inside the ring!
    const multiLayerDiff = runLocalPatchDifftest({
      scene,
      patch: wallPatch,
      allowViaEscape: true,
    });
    expect(multiLayerDiff.ok).toBe(true);
    expect(multiLayerDiff.d2SelfSealing.length).toBe(0);
    expect(multiLayerDiff.d2Warnings.some((p) => p.padKey === 'U5.1')).toBe(true);

    // With skipD2HardBlock: true (e.g. route.qfn_escape) -> skips D2 hard block entirely
    const qfnSkipDiff = runLocalPatchDifftest({
      scene,
      patch: wallPatch,
      allowViaEscape: false,
      skipD2HardBlock: true,
    });
    expect(qfnSkipDiff.ok).toBe(true);
    expect(qfnSkipDiff.d2SelfSealing.length).toBe(0);
  });
});

describe('WS3: Scene mechanical pad tolerance & multi-window session matching', () => {
  test('3a. readScene turns unnumbered/NPTH ComponentPad into part.holes and normalizes missing net instead of throwing', async () => {
    const outlinePoly = {
      getState_PrimitiveId: () => 'outline_ws3',
      getState_Layer: () => 11,
      getState_LineWidth: () => 10,
      getState_Polygon: () => ({
        getSource: () => ['R', 0, 0, 1968.504, 1574.803, 0, 0],
      }),
    };
    const padSummary1 = { primitiveId: '_sig1', padNumber: '1', net: '' };
    const padSummaryNpth = { primitiveId: '_mech_npth', padNumber: '', net: '' };
    const detailedPin1 = {
      getState_PrimitiveId: () => 'comp_usb1_sig1',
      getState_Hole: () => undefined,
      getState_Metallization: () => true,
    };
    const detailedPinNpth = {
      getState_PrimitiveId: () => 'comp_usb1_mech_npth',
      getState_Hole: () => 39.37,
      getState_Metallization: () => false,
    };
    const compObj = {
      getState_PrimitiveId: () => 'comp_usb1',
      getState_Designator: () => 'J1',
      getState_Name: () => 'USB_C',
      getState_Layer: () => 1,
      getState_Rotation: () => 0,
      getState_X: () => 500,
      getState_Y: () => -500,
      getState_PrimitiveLock: () => false,
      getState_AddIntoBom: () => true,
      getState_Pads: () => [padSummary1, padSummaryNpth],
      getAllPins: async () => [detailedPin1, detailedPinNpth],
    };
    const eda = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({
          documentType: 3,
          parentProjectUuid: 'proj_ws3',
          uuid: 'pcb_ws3',
          tabId: 'tab_ws3',
        }),
      },
      dmt_Pcb: {
        getCurrentPcbInfo: async () => ({ uuid: 'pcb_ws3', parentProjectUuid: 'proj_ws3' }),
      },
      pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => [] },
      sys_FileManager: {
        getDocumentSource: async () =>
          `${JSON.stringify({ type: 'DOCHEAD' })}||${JSON.stringify({ uuid: 'pcb_ws3', docType: 'PCB' })}|`,
      },
      pcb_Layer: {
        getAllLayers: async () => [
          { id: 1, name: 'TopLayer', layerStatus: 1 },
          { id: 2, name: 'BottomLayer', layerStatus: 1 },
        ],
      },
      pcb_Primitive: {
        findPrimitives: async () => ({
          total: 4,
          hasMore: false,
          items: [
            {
              primitiveId: 'outline_ws3',
              type: 'Polyline',
              layerId: 11,
              net: '',
              locked: false,
              bbox: { left: -5, bottom: -1579.803, right: 1973.504, top: 5 },
            },
            {
              primitiveId: 'comp_usb1',
              type: 'Component',
              layerId: 1,
              net: '',
              locked: false,
              bbox: { left: 400, bottom: -600, right: 600, top: -400 },
            },
            {
              primitiveId: 'comp_usb1_sig1',
              type: 'ComponentPad',
              componentId: 'comp_usb1',
              layerId: 1,
              net: undefined, // missing net -> must normalize to ''
              locked: false,
              bbox: { left: 440, bottom: -520, right: 470, top: -480 },
            },
            {
              primitiveId: 'comp_usb1_mech_npth',
              type: 'ComponentPad',
              componentId: 'comp_usb1',
              layerId: 12,
              net: undefined, // unnumbered mechanical NPTH pad -> must become owner.holes, NOT throw!
              locked: false,
              bbox: { left: 530, bottom: -520, right: 570, top: -480 },
            },
          ],
        }),
        getPrimitivesBBox: async () => ({ minX: -5, minY: -1579.803, maxX: 1973.504, maxY: 5 }),
      },
      pcb_PrimitivePolyline: { getAll: async () => [outlinePoly] },
      pcb_PrimitiveLine: { getAll: async () => [] },
      pcb_PrimitiveArc: { getAll: async () => [] },
      pcb_PrimitiveComponent: { getAll: async () => [compObj] },
      pcb_PrimitiveVia: { getAll: async () => [] },
      pcb_PrimitiveString: { getAll: async () => [] },
      pcb_PrimitiveAttribute: { getAll: async () => [] },
    };

    const scene = await readScene(eda, undefined, { ignoreSelection: true });
    expect(scene.parts.length).toBe(1);
    const j1 = scene.parts[0];
    expect(j1.ref).toBe('J1');
    expect(j1.pins.length).toBe(1);
    expect(j1.pins[0].number).toBe('1');
    expect(j1.pins[0].net).toBe('');
    expect(j1.holes?.length).toBe(1);
    expect(j1.holes[0].id).toBe('comp_usb1_mech_npth');
    expect(j1.holes[0].kind).toBe('npth');
  });

  test('3b. resolvePcbGuiSession matches multi-window GUI sessions against .eda-project.json UUID & name', async () => {
    const ws = makeTmp('ws3-multiwin-');
    fs.writeFileSync(
      path.join(ws, '.eda-project.json'),
      JSON.stringify({ uuid: 'proj-clock-999', name: '电波钟' }),
      'utf8',
    );

    const fakeCli = {
      callCliCommand: async (command, params) => {
        if (command === 'session.list') {
          return [
            { sessionId: 'sess-a', title: 'JLCEDA Pro - A', status: 'alive', headless: false },
            { sessionId: 'sess-b', title: 'JLCEDA Pro - B', status: 'alive', headless: false },
          ];
        }
        if (command === 'invoke') {
          return params?.session === 'sess-a'
            ? { uuid: 'proj-other-111', name: '测试板A' }
            : { uuid: 'proj-clock-999', name: '电波钟' };
        }
        throw new Error(`unexpected cli command: ${command}`);
      },
    };

    // Match by UUID
    const matched = await resolvePcbGuiSession(fakeCli, { workspaceDir: ws });
    expect(matched.picked?.id).toBe('sess-b');
    expect(matched.matchedBy).toBe('project_uuid');

    // Match by project name when UUID differs
    clearPcbGuiSessionCache();
    fs.writeFileSync(
      path.join(ws, '.eda-project.json'),
      JSON.stringify({ uuid: 'other-id', name: '测试板A' }),
      'utf8',
    );
    const matchedByName = await resolvePcbGuiSession(fakeCli, { workspaceDir: ws });
    expect(matchedByName.picked?.id).toBe('sess-a');
    expect(matchedByName.matchedBy).toBe('project_name');

    // Ambiguous when neither matches
    clearPcbGuiSessionCache();
    fs.writeFileSync(
      path.join(ws, '.eda-project.json'),
      JSON.stringify({ uuid: 'unrelated-000', name: '完全不匹配工程' }),
      'utf8',
    );
    const ambiguous = await resolvePcbGuiSession(fakeCli, { workspaceDir: ws });
    expect(ambiguous.picked).toBeUndefined();
    expect(ambiguous.alive.map((s) => s.id)).toEqual(['sess-a', 'sess-b']);
  });
});

describe('WS4: Rework sandbox policy & block_pack auto_nudge', () => {
  test('4a. defaultPolicy grants pcb_layout sandbox (apply=false) access to route.joint_reroute while blocking apply=true', () => {
    const dbDir = makeTmp('ws4-policy-');
    const store = new PcbToolLibraryStore(path.join(dbDir, 'tools.sqlite'));
    openStores.push(store);
    const blockFirst = createBlockFirstService({
      toolStore: store,
      patchService: {
        captureLiveScene: async () => {
          throw new Error('unused');
        },
        applyPatch: async () => {
          throw new Error('unused');
        },
        runNativeOp: async () => {
          throw new Error('unused');
        },
        runCliScript: async () => {
          throw new Error('unused');
        },
        runCliDoc: async () => ({ ok: true }),
        resolveLockedRefs: () => new Set(),
      },
    });
    const resolver = createDefaultRoutePolicyResolver({
      blockFirst,
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(),
      PCB_GATE_STATUS_ROLES: ['general'],
      PCB_CONSTRAINTS_READ_ROLES: ['general'],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });

    const sandboxPolicy = resolver.resolveDefaultRoutePolicy(
      'POST',
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'route.joint_reroute', apply: false },
      new URLSearchParams(),
    );
    expect(sandboxPolicy.allowedRoles).toContain('pcb_layout');
    expect(sandboxPolicy.allowedRoles).toContain('pcb_floorplan');

    const applyPolicy = resolver.resolveDefaultRoutePolicy(
      'POST',
      '/api/eda/pcb/tools/run',
      { mode: 'tool', tool_id: 'route.joint_reroute', apply: true },
      new URLSearchParams(),
    );
    expect(applyPolicy.allowedRoles).not.toContain('pcb_layout');
    expect(applyPolicy.allowedRoles).toEqual(['pcb_floorplan', 'general']);
  });

  test('4b. packNonRectModuleBlocks autoNudge resolves a tight slot that coarse grid jumps over', () => {
    // 100x80 mm board -> Phase B coarse tryRepairBlock stepMm = min(2.5, 80/24) = 2.5 mm.
    // Two pinned blocks sit at x=[0..44] and x=[56..100], leaving a 12 mm gap [44..56] along X.
    // With interBlockGapMm=1.0, an unpinned 9.5 mm wide block fits ONLY around center x=50.0 (margin 0.25 mm each side!).
    // Seeded at x=49.3 (0.7 mm overlap with left pinned block) with legalizeOnly=true + pinned neighbors:
    const mkBlock = (blockId, ref, wMm, hMm, pinnedPos) => ({
      blockId,
      strategy: 'custom',
      refs: [ref],
      activeVariantId: 'v0',
      ...(pinnedPos ? { pinnedWorldPosMm: pinnedPos } : {}),
      variants: [
        {
          variantId: 'v0',
          label: 'rect',
          collisionRects: [
            {
              ref,
              kind: 'body',
              layer: 1,
              minX: -wMm / 2,
              maxX: wMm / 2,
              minY: -hMm / 2,
              maxY: hMm / 2,
            },
          ],
          aabb: {
            minX: -wMm / 2,
            maxX: wMm / 2,
            minY: -hMm / 2,
            maxY: hMm / 2,
            width: wMm,
            height: hMm,
          },
          realAreaMm2: wMm * hMm,
          fillRatio: 1,
          ports: [],
          partsRel: [
            {
              ref,
              xMm: 0,
              yMm: 0,
              rotationDeg: 0,
              layer: 1,
              localBoundsMm: {
                minX: -wMm / 2,
                maxX: wMm / 2,
                minY: -hMm / 2,
                maxY: hMm / 2,
              },
            },
          ],
          intraBlockCollisions: 0,
        },
      ],
      createdAt: new Date().toISOString(),
    });

    const pL = makePart('UL', 22.5, 40, 43, 70, [], { fixed: false });
    const pR = makePart('UR', 77.5, 40, 43, 70, [], { fixed: false });
    const pM = makePart('UM', 49.3, 40, 9.5, 70, [], { fixed: false });
    const scene = makeScene({ widthMm: 100, heightMm: 80, parts: [pL, pR, pM] });

    const blocks = [
      mkBlock('blk_left', 'UL', 43, 70, { xMm: 22.5, yMm: 40, rotationDeg: 0 }),
      mkBlock('blk_right', 'UR', 43, 70, { xMm: 77.5, yMm: 40, rotationDeg: 0 }),
      mkBlock('blk_mid', 'UM', 9.5, 70, null),
    ];

    // With autoNudge=true (default) -> resolves cleanly inside the narrow [44..56] slot (legal center [49.75..50.25])!
    const res = packNonRectModuleBlocks(scene, blocks, {
      legalizeOnly: true,
      interBlockGapMm: 1.0,
      edgeClearanceMm: 0.5,
      allowRotation: false,
      seedOriginsMm: { blk_mid: { xMm: 49.3, yMm: 40 } },
      autoNudge: true,
    });
    expect(res.ok).toBe(true);
    expect(res.metrics.interBlockCollisions).toBe(0);
    const mid = res.placedBlocks.find((b) => b.blockId === 'blk_mid');
    expect(Math.abs(mid.originXMm - 50.0)).toBeLessThanOrEqual(0.35);
    // Pinned blocks must stay untouched!
    const left = res.placedBlocks.find((b) => b.blockId === 'blk_left');
    const right = res.placedBlocks.find((b) => b.blockId === 'blk_right');
    expect(left.originXMm).toBe(22.5);
    expect(right.originXMm).toBe(77.5);
  });
});

describe('WS5: Schematic reviewed() error pass-through & canvas lock busy surfacing', () => {
  test('5a. schBlocks.reviewed preserves real timeout / CANVAS_BUSY error instead of swallowing it', () => {
    const q = schBlocks.schedule(
      {
        ok: true,
        preview_only: true,
        page: 'P1',
        draft_plan: { micro_blocks: [{ logical_block_id: 1, refs: ['U42'] }] },
      },
      [{ ref: 'U42', lcsc: 'C123' }],
      [{ name: 'GND', pins: ['U42.7'] }],
    );
    schBlocks.recordPlace(q, { ok: true, placed: [{ ref: 'U42' }] });

    // Case 1: CANVAS_BUSY structured error
    const okBusy = schBlocks.reviewed(
      q,
      {
        ok: false,
        code: 'CANVAS_BUSY',
        error: '[CANVAS_BUSY] EasyEDA 画布事务锁正被「sch_tidy:P1」占用（已耗时 45000 ms）',
      },
      'P1',
      'uuid-p1',
    );
    expect(okBusy).toBe(false);
    expect(q.progress.review).toContain('CANVAS_BUSY');
    expect(q.progress.review).toContain('sch_tidy:P1');
    expect(q.progress.review).not.toContain('无法确认专属原理图页');

    // Case 2: Raw fetch timeout error
    const okTimeout = schBlocks.reviewed(
      q,
      { ok: false, error: '请求超时（90000 ms）' },
      'P1',
      'uuid-p1',
    );
    expect(okTimeout).toBe(false);
    expect(q.progress.review).toContain('请求超时（90000 ms）');

    // Case 3: ok=true but missing physical payload -> keeps original structural message
    const okMalformed = schBlocks.reviewed(q, { ok: true, components: [] }, 'P1', 'uuid-p1');
    expect(okMalformed).toBe(false);
    expect(q.progress.review).toContain('无法确认专属原理图页、网表或线段回读');
  });

  test('5b. createCanvasMutex exposes holderOperation and throws CanvasLockBusyError on acquireTimeoutMs', async () => {
    const withLock = createCanvasMutex();
    let releaseHolder;
    const holderReady = new Promise((resolve) => {
      releaseHolder = resolve;
    });

    const holderTask = withLock(
      async () => {
        await holderReady;
        return 'done';
      },
      { operation: 'sch_tidy:P_MCU' },
    );

    // Wait a tick so holder enters the mutex
    await new Promise((r) => setTimeout(r, 15));
    expect(withLock.getStatus().busy).toBe(true);
    expect(withLock.getStatus().holderOperation).toBe('sch_tidy:P_MCU');

    let caught = null;
    try {
      await withLock(async () => 'never-runs', {
        operation: 'sch_netlist_physical:P_MCU',
        acquireTimeoutMs: 40,
      });
    } catch (err) {
      caught = err;
    } finally {
      releaseHolder();
      await holderTask;
    }

    expect(caught).toBeInstanceOf(CanvasLockBusyError);
    expect(caught.code).toBe('CANVAS_BUSY');
    expect(caught.holderOperation).toBe('sch_tidy:P_MCU');
    expect(caught.message).toContain('sch_tidy:P_MCU');
    expect(caught.message).toContain('sch_netlist_physical:P_MCU');
  });
});
