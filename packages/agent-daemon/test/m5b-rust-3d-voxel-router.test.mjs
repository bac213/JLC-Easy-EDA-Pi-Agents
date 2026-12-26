import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { register } from 'tsx/esm/api';
import { sample } from '../scripts/pcb-cases-v1.mjs';

const loader = register({ namespace: 'pcb-m5b' });
test.after(() => loader.unregister());
const use = (n) => loader.import('../src/pcb/' + n + '.ts', import.meta.url);

const {
  getRustCoreStatus,
  pingRustWorker,
  route3DWithRustWorker,
  shutdownRustWorker,
  solvePeripheralsBatchWithRust,
} = await use('rustCoreBridge');
const { applyCombined } = await use('pcbApplyCombined');
const { comparePeripherals } = await use('peripheralPlan');
const { NM } = await use('scene');

test.after(() => {
  shutdownRustWorker();
});

test('M2: persistent Rust eda-core --serve worker responds to PING and reuses live worker for multi-layer 3D routing', async () => {
  const statusBefore = getRustCoreStatus();
  assert.equal(statusBefore.available, true, 'expected compiled Rust eda-core-cli release binary');

  const ping1 = await pingRustWorker();
  assert.equal(ping1.ok, true);
  assert.equal(getRustCoreStatus().workerAlive, true);

  const ping2 = await pingRustWorker();
  assert.equal(ping2.ok, true);
  assert.ok(ping2.latencyMs < 200, `persistent ping should be fast, got ${ping2.latencyMs}ms`);

  const mkBox = (cx, cy, hw, hh) => ({
    minXNm: cx - hw,
    minYNm: cy - hh,
    maxXNm: cx + hw,
    maxYNm: cy + hh,
  });

  // Route SIG_X across a solid foreign TOP wall -> Rust 3D voxel router drops 2 vias to Inner/Bottom
  const res = await route3DWithRustWorker({
    window: mkBox(0, 0, 6_000_000, 6_000_000),
    usable: mkBox(0, 0, 5_800_000, 5_800_000),
    gridNm: 50_800,
    layers: [1, 15, 16, 2],
    trackWidthNm: 150_000,
    clearanceNm: 150_000,
    viaHoleNm: 250_000,
    viaDiameterNm: 450_000,
    allowVias: true,
    obstacles: [],
    existingLines: [
      {
        layer: 1,
        net: 'WALL_NET',
        widthNm: 250_000,
        a: { xNm: 0, yNm: -5_400_000 },
        b: { xNm: 0, yNm: 5_400_000 },
      },
    ],
    pads: [
      { id: 'p1', net: 'SIG_X', layer: 1, center: { xNm: -2_000_000, yNm: 0 }, bounds: mkBox(-2_000_000, 0, 200_000, 200_000) },
      { id: 'p2', net: 'SIG_X', layer: 1, center: { xNm: 2_000_000, yNm: 0 }, bounds: mkBox(2_000_000, 0, 200_000, 200_000) },
    ],
    connections: [
      {
        id: 'c1',
        net: 'SIG_X',
        fromLayer: 1,
        toLayer: 1,
        fromPt: { xNm: -2_000_000, yNm: 0 },
        toPt: { xNm: 2_000_000, yNm: 0 },
        fromBounds: mkBox(-2_000_000, 0, 200_000, 200_000),
        toBounds: mkBox(2_000_000, 0, 200_000, 200_000),
        priority: 10,
      },
    ],
  });

  assert.ok(res);
  assert.equal(res.unresolved.length, 0);
  assert.ok(res.vias.length >= 2, `expected at least 2 layer-switching vias, got ${res.vias.length}`);
  assert.ok(res.tracks.some((t) => t.layer !== 1), 'expected bridge segment on non-TOP signal layer');
  assert.ok(res.memoryBytes > 0 && res.memoryBytes < 16 * 1024 * 1024);

  // Batch solve also works over the persistent worker
  const problem = {
    usable: mkBox(0, 0, 20_000_000, 20_000_000),
    anchor: mkBox(0, 0, 2_000_000, 2_000_000),
    obstacles: [],
    parts: [
      {
        id: 'R1',
        bounds: mkBox(12_000_000, 0, 500_000, 250_000),
        pin: { xNm: 11_700_000, yNm: 0 },
        target: { xNm: 1_900_000, yNm: 0 },
      },
    ],
    gapNm: 300_000,
    gridNm: 50_800,
    maxReachNm: 8_000_000,
  };
  const batch = await solvePeripheralsBatchWithRust([problem]);
  assert.equal(batch.engine, 'rust');
  assert.equal(batch.solutions.length, 1);
  assert.equal(batch.solutions[0].length, 1);
});

test('M2: applyCombined atomically writes placement + multi-layer tracks + vias and verifies full readback', async () => {
  const scene = sample([
    [3.7, 1.7, 2, 1, -1],
    [3.7, -1.7, 2, 1, -1],
  ]);
  for (const p of scene.parts) p.addIntoBom ??= true;
  const pair = comparePeripherals(scene, []);
  const plan = pair.best;
  assert.ok(plan.moves.length > 0);
  const firstMove = plan.moves[0];

  let parts = structuredClone(scene.parts);
  let lines = [];
  let vias = [];
  let snapshot = null;
  const groups = { began: 0, committed: 0, rolledBack: 0 };
  const toMil = (nm) => nm / NM;
  let seq = 0;

  const docSource = () =>
    [
      `{"type":"DOCHEAD"}||{"uuid":"${scene.target.pcb}","docType":"PCB","seq":${++seq}}|`,
      ...parts.map(
        (p) =>
          `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":0,"partitionId":"","locked":${p.fixed},"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.name ?? p.ref}\\"}"}}|`,
      ),
    ].join('\n');

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: scene.target.project,
        uuid: scene.target.pcb,
        tabId: scene.target.tab,
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({ uuid: scene.target.pcb, parentProjectUuid: scene.target.project }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => scene.selected.slice(),
    },
    sys_FileManager: { getDocumentSource: async () => docSource() },
    pcb_Layer: {
      getAllLayers: async () => [
        { id: 1, name: 'TopLayer', type: 'SIGNAL' },
        { id: 15, name: 'Inner1', type: 'SIGNAL' },
        { id: 2, name: 'BottomLayer', type: 'SIGNAL' },
      ],
    },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => scene.outlineId,
          getState_LineWidth: () => 0,
          getState_Polygon: () => ({
            getSource: () => [
              'R',
              toMil(scene.board.minXNm),
              toMil(scene.board.maxYNm),
              toMil(scene.board.maxXNm - scene.board.minXNm),
              toMil(scene.board.maxYNm - scene.board.minYNm),
              0,
              0,
            ],
          }),
        },
      ],
    },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        parts.map((c) => ({
          getState_PrimitiveId: () => c.id,
          getState_Designator: () => c.ref,
          getState_PrimitiveLock: () => c.fixed,
          getState_Name: () => c.name ?? '',
          getState_Layer: () => c.layer,
          getState_Rotation: () => c.rotation,
          getState_X: () => toMil(c.xNm),
          getState_Y: () => toMil(c.yNm),
          getState_PrimitiveLock: () => c.fixed,
          getState_AddIntoBom: () => c.addIntoBom ?? true,
          getState_UniqueId: () => c.uniqueId ?? '',
          getState_Pads: () => c.pins.map((p) => ({ primitiveId: p.id.slice(c.id.length), padNumber: p.number, net: p.net })),
        })),
      get: async (id) => {
        const c = parts.find((p) => p.id === id);
        if (!c) return null;
        return {
          getState_PrimitiveId: () => c.id,
          getState_Designator: () => c.ref,
          getState_PrimitiveLock: () => c.fixed,
          getState_Layer: () => c.layer,
          getState_Rotation: () => c.rotation,
          getState_X: () => toMil(c.xNm),
          getState_Y: () => toMil(c.yNm),
        };
      },
      modify: async (id, patch) => {
        const idx = parts.findIndex((p) => p.id === id);
        const orig = parts[idx];
        const dxNm = Math.round(patch.x * NM) - orig.xNm;
        const dyNm = Math.round(patch.y * NM) - orig.yNm;
        const turn = patch.rotation !== undefined ? ((patch.rotation - orig.rotation) % 360 + 360) % 360 : 0;
        const { pose } = await use('pose');
        parts[idx] = pose(orig, { id, dxNm, dyNm, ...(turn ? { turn } : {}) });
      },
    },
    pcb_PrimitiveLine: {
      getAll: async () => [],
      create: async (net, layer, sx, sy, ex, ey, width) => {
        const id = `track_${lines.length + 1}`;
        const rec = { id, net, layer, sx, sy, ex, ey, width };
        lines.push(rec);
        return {
          getState_PrimitiveId: () => rec.id,
          getState_Net: () => rec.net,
          getState_Layer: () => rec.layer,
          getState_StartX: () => rec.sx,
          getState_StartY: () => rec.sy,
          getState_EndX: () => rec.ex,
          getState_EndY: () => rec.ey,
          getState_LineWidth: () => rec.width,
        };
      },
    },
    pcb_PrimitiveVia: {
      getAll: async () => [],
      create: async (net, x, y, holeDiameter, diameter) => {
        assert.equal(lines.length, 0, "vias must exist before tracks are written");
        const id = `via_${vias.length + 1}`;
        const rec = { id, net, x, y, holeDiameter, diameter };
        vias.push(rec);
        return {
          getState_PrimitiveId: () => rec.id,
          getState_Net: () => rec.net,
          getState_X: () => rec.x,
          getState_Y: () => rec.y,
          getState_HoleDiameter: () => rec.holeDiameter,
          getState_Diameter: () => rec.diameter,
        };
      },
    },
    pcb_Primitive: {
      findPrimitives: async () => {
        const items = [
          {
            primitiveId: scene.outlineId,
            type: 'Polyline',
            layerId: 11,
            net: '',
            locked: false,
            bbox: {
              left: toMil(scene.board.minXNm),
              right: toMil(scene.board.maxXNm),
              bottom: toMil(scene.board.minYNm),
              top: toMil(scene.board.maxYNm),
            },
          },
        ];
        for (const c of parts) {
          items.push({
            primitiveId: c.id,
            type: 'Component',
            layerId: c.layer,
            net: '',
            locked: c.fixed,
            bbox: { left: toMil(c.frame.minXNm), right: toMil(c.frame.maxXNm), bottom: toMil(c.frame.minYNm), top: toMil(c.frame.maxYNm) },
          });
          for (const p of c.pins) {
            items.push({
              primitiveId: p.id,
              componentId: c.id,
              type: 'ComponentPad',
              layerId: p.layer,
              net: p.net,
              locked: c.fixed,
              bbox: { left: toMil(p.bounds.minXNm), right: toMil(p.bounds.maxXNm), bottom: toMil(p.bounds.minYNm), top: toMil(p.bounds.maxYNm) },
            });
          }
        }
        for (const l of lines) {
          items.push({
            primitiveId: l.id,
            type: 'Line',
            layerId: l.layer,
            net: l.net,
            locked: false,
            bbox: {
              left: Math.min(l.sx, l.ex) - l.width / 2,
              right: Math.max(l.sx, l.ex) + l.width / 2,
              bottom: Math.min(l.sy, l.ey) - l.width / 2,
              top: Math.max(l.sy, l.ey) + l.width / 2,
            },
          });
        }
        for (const v of vias) {
          items.push({
            primitiveId: v.id,
            type: 'Via',
            layerId: 12,
            net: v.net,
            locked: false,
            bbox: {
              left: v.x - v.diameter / 2,
              right: v.x + v.diameter / 2,
              bottom: v.y - v.diameter / 2,
              top: v.y + v.diameter / 2,
            },
          });
        }
        return { total: items.length, items, hasMore: false };
      },
    },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({
        config: {
          Physics: {
            Track: { default: { isSetDefault: true, unit: 'mm', form: { status: 1, data: { 1: { minValue: 0.1, defaultValue: 0.15, maxValue: 1 } } } } },
          },
          Spacing: {
            'Safe Spacing': {
              default: {
                isSetDefault: true,
                unit: 'mm',
                status: 0,
                column: ['Track'],
                row: ['SMD Pad', 'Track', 'Board Outline'],
                tables: { 1: { status: 1, content: [[0.15], [0.12], [0.3]] } },
              },
            },
          },
        },
      }),
      getNetByNetRules: async () => ({ 'Safe Spacing': [], 'Creepage Distance': [] }),
      getRegionRules: async () => [],
      getAllNetClasses: async () => [],
      getAllEqualLengthNetGroups: async () => [],
      getAllPadPairGroups: async () => [],
      getAllDifferentialPairs: async () => [],
      getNetRules: async () => [
        { type: 'net', name: firstMove.net, Track: 'default', 'Safe Spacing': 'default' },
      ],
    },
    pcb_Document: {
      beginCommandGroup: async () => {
        groups.began += 1;
        snapshot = { parts: structuredClone(parts), lines: structuredClone(lines), vias: structuredClone(vias) };
        return { groupId: 'g-multi' };
      },
      commitCommandGroup: async () => {
        groups.committed += 1;
        return true;
      },
      rollbackCommandGroup: async () => {
        groups.rolledBack += 1;
        parts = snapshot.parts;
        lines = snapshot.lines;
        vias = snapshot.vias;
        return true;
      },
    },
  };

  const { capture } = await use('pcbCapture');
  const cap = await capture(eda, scene.target);
  const expires = Date.now() + 60_000;
  const strokes = [
    { net: firstMove.net, layer: 1, widthNm: 150_000, a: { xNm: 0, yNm: 0 }, b: { xNm: 508_000, yNm: 0 } },
    { net: firstMove.net, layer: 15, widthNm: 150_000, a: { xNm: 508_000, yNm: 0 }, b: { xNm: 1_016_000, yNm: 0 } },
  ];
  const approvedVias = [
    { net: firstMove.net, xNm: 508_000, yNm: 0, holeNm: 250_000, diameterNm: 450_000 },
  ];
  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify([cap.stamp, expires, plan, strokes, approvedVias, [], scene.selected]))
    .digest('hex');

  const receipt = await applyCombined(eda, {
    target: scene.target,
    stamp: cap.stamp,
    plan,
    strokes,
    vias: approvedVias,
    expires,
    toggled: [],
    digest,
    selected: scene.selected,
  });

  assert.equal(receipt.moved, plan.moves.length);
  assert.equal(receipt.addedTracks, 2);
  assert.equal(receipt.addedVias, 1);
  assert.equal(groups.began, 1);
  assert.equal(groups.committed, 1);
  assert.equal(groups.rolledBack, 0);
  assert.equal(vias.length, 1);
  assert.equal(lines.some((l) => l.layer === 15), true);
});

test('M5+: previewCopperMaterialized enforces RC power-filter daisy chain (CODER -> C85 -> C83 -> C84 -> R30) and exports 3D LLM voxel map + hint translation', async () => {
  const { previewCopperMaterialized } = await use('copperPreview3D');
  const { formatVoxelMapForLlm, translateGridPartMoves, translateGridRouteHints } = await use('voxelPlanService');

  const mkBox = (cx, cy, hw, hh) => ({
    minXNm: cx - hw,
    minYNm: cy - hh,
    maxXNm: cx + hw,
    maxYNm: cy + hh,
  });
  const mkPart = (id, ref, name, cx, cy, hw, hh, p1x, p1y, n1, p2x, p2y, n2) => ({
    id,
    ref,
    name,
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: cx,
    yNm: cy,
    frame: mkBox(cx, cy, hw, hh),
    bounds: mkBox(cx, cy, hw, hh),
    pins: [
      { id: `${id}-1`, number: '1', net: n1, layer: 1, xNm: p1x, yNm: p1y, bounds: mkBox(p1x, p1y, 200_000, 200_000) },
      { id: `${id}-2`, number: '2', net: n2, layer: 1, xNm: p2x, yNm: p2y, bounds: mkBox(p2x, p2y, 200_000, 200_000) },
    ],
  });

  // Inline RC filter chain: A5V_QSD -> R30 (10R) -> C84 (bulk) -> C83 (bulk) -> C85 (HF small) -> CODER
  const anchor = {
    id: 'ic1',
    ref: 'CODER',
    name: 'CODER',
    layer: 1,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm: 0,
    yNm: 0,
    frame: mkBox(0, 0, 2_500_000, 2_500_000),
    bounds: mkBox(0, 0, 2_500_000, 2_500_000),
    pins: [
      { id: 'ic1-1', number: '1', net: '$2N45', layer: 1, xNm: -1_000_000, yNm: -2_300_000, bounds: mkBox(-1_000_000, -2_300_000, 125_000, 300_000) },
      { id: 'ic1-2', number: '2', net: 'ADJ_A', layer: 1, xNm: -1_500_000, yNm: -2_300_000, bounds: mkBox(-1_500_000, -2_300_000, 125_000, 300_000) },
      { id: 'ic1-3', number: '3', net: 'ADJ_B', layer: 1, xNm: -500_000, yNm: -2_300_000, bounds: mkBox(-500_000, -2_300_000, 125_000, 300_000) },
    ],
  };

  const c85 = mkPart('c85', 'C85', '100nF', -1_000_000, -4_200_000, 400_000, 700_000, -1_000_000, -3_800_000, '$2N45', -1_000_000, -4_600_000, 'AGND');
  const c83 = mkPart('c83', 'C83', '10uF', -3_200_000, -4_200_000, 700_000, 1_100_000, -3_200_000, -3_600_000, '$2N45', -3_200_000, -4_800_000, 'AGND');
  const c84 = mkPart('c84', 'C84', '10uF', -5_400_000, -4_200_000, 700_000, 1_100_000, -5_400_000, -3_600_000, '$2N45', -5_400_000, -4_800_000, 'AGND');
  const r30 = mkPart('r30', 'R30', '10R', -7_600_000, -3_600_000, 700_000, 400_000, -7_100_000, -3_600_000, '$2N45', -8_100_000, -3_600_000, 'A5V_QSD');

  const scene = {
    target: { project: 'p1', pcb: 'b1', tab: 't1' },
    selected: ['ic1', 'c85', 'c83', 'c84', 'r30'],
    board: mkBox(0, 0, 15_000_000, 15_000_000),
    outlineId: 'out',
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: [],
    obstacles: [],
    parts: [anchor, c85, c83, c84, r30],
  };
  const plan = {
    anchor: 'ic1',
    moves: [
      { id: 'c85', ref: 'C85', net: '$2N45', pin: '1', target: '1', dxNm: 0, dyNm: 0 },
      { id: 'c83', ref: 'C83', net: '$2N45', pin: '1', target: '1', dxNm: 0, dyNm: 0 },
      { id: 'c84', ref: 'C84', net: '$2N45', pin: '1', target: '1', dxNm: 0, dyNm: 0 },
      { id: 'r30', ref: 'R30', net: '$2N45', pin: '1', target: '1', dxNm: 0, dyNm: 0 },
    ],
    skipped: [],
  };
  const evidence = {
    stamp: '0'.repeat(64),
    rules: { width: 200_000, minWidth: 150_000, maxWidth: 500_000, pad: 150_000, track: 150_000, edge: 300_000, other: 150_000 },
    nets: ['$2N45'],
    pads: ['ic1-1', 'c85-1', 'c83-1', 'c84-1', 'r30-1'],
    lines: [],
    vias: [],
  };

  const res = await previewCopperMaterialized(scene, plan, { routes: [] }, evidence, {
    withMap: true,
    coarseCellNm: 500_000,
  });
  assert.equal(res.engine, 'rust-3d');
  assert.deepEqual([res.viaDiameterMm, res.viaHoleMm], [0.6, 0.3]);
  const custom = await previewCopperMaterialized(scene, plan, { routes: [] }, {
    ...evidence, viaSpec: { diameterNm: 800_000, holeNm: 400_000 },
  });
  assert.deepEqual([custom.viaDiameterMm, custom.viaHoleMm], [0.8, 0.4]);
  const proposed = res.segments.filter((s) => s.status === 'proposed');
  const unsupported = res.segments.filter((s) => s.status === 'unsupported');
  assert.equal(unsupported.length, 0, 'all 4 RC daisy-chain hops must route with 0 unresolved');

  // Verify strict inline daisy-chain hops: CODER->C85, C85->C83, C83->C84, C84->R30 (NO T-stub!)
  const hops = proposed.map((s) => `${s.fromRef}->${s.toRef}`);
  assert.ok(hops.includes('CODER->C85'), `expected CODER->C85, got ${hops.join(', ')}`);
  assert.ok(hops.includes('C85->C83'), `expected C85->C83, got ${hops.join(', ')}`);
  assert.ok(hops.includes('C83->C84'), `expected C83->C84, got ${hops.join(', ')}`);
  assert.ok(hops.includes('C84->R30'), `expected C84->R30, got ${hops.join(', ')}`);

  // Verify coarse 3D character matrix + per-wire net symbols (`1` for `$2N45`, `+`/`-` + real names for `ADC_Q+`/`ADC_Q-`)
  assert.ok(res.coarseMap, 'coarse 3D voxel map exported');
  const llmPayload = formatVoxelMapForLlm(res.coarseMap, {
    proposedTracks: proposed.length,
    proposedVias: res.vias.length,
    unresolved: [],
    proposedNets: ['$2N45'],
    activeHintsCount: 0,
    segments: res.segments,
    vias: res.vias,
  });
  assert.equal(llmPayload.layers.length, 2);
  assert.ok(llmPayload.layers[0].ascii.includes('@'));
  assert.ok(llmPayload.layers[0].ascii.includes('1'), 'auto-net $2N45 uses digit 1 on the grid');
  assert.ok(llmPayload.layers[0].ascii.includes('1=$2N45'), 'row suffix annotates 1=$2N45');
  assert.ok(llmPayload.trace_legend.some((t) => t.symbol === '1' && t.net === '$2N45'));
  assert.ok(llmPayload.routing_summary.tracks?.some((t) => t.net === '$2N45' && t.path_cells.length >= 2));
  assert.ok(llmPayload.legend.some((l) => l.ref === 'R30'));

  // Verify named differential nets (`ADC_Q+`, `ADC_Q-`) use `+`/`-` symbols + real net names directly on the row & legend
  const namedPayload = formatVoxelMapForLlm(
    {
      ...res.coarseMap,
      traceLegend: [
        { symbol: '+', net: 'ADC_Q+', source: 'proposed', layers: [1] },
        { symbol: '-', net: 'ADC_Q-', source: 'proposed', layers: [1] },
        { symbol: '1', net: '$2N45', source: 'proposed', layers: [1] },
      ],
      layerGrids: [{ layerId: 1, rows: ['..++--..11..'] }],
    },
    {
      proposedTracks: 3,
      proposedVias: 0,
      unresolved: [],
      proposedNets: ['ADC_Q+', 'ADC_Q-', '$2N45'],
      activeHintsCount: 0,
    },
  );
  assert.ok(namedPayload.layers[0].ascii.includes('+=ADC_Q+'));
  assert.ok(namedPayload.layers[0].ascii.includes('-=ADC_Q-'));
  assert.ok(namedPayload.layers[0].ascii.includes('1=$2N45'));
  assert.equal(namedPayload.trace_legend[0].display_label, 'ADC_Q+');
  assert.equal(namedPayload.trace_legend[1].display_label, 'ADC_Q-');
  assert.equal(namedPayload.trace_legend[2].display_label, '1($2N45)');

  const edit = translateGridPartMoves(
    res.coarseMap,
    [{ ref: 'R30', dcol: -2, drow: 1 }],
    new Map([['R30', { xNm: r30.xNm, yNm: r30.yNm }]]),
  );
  assert.ok(edit && edit.kind === 'move' && edit.ref === 'R30' && edit.rightMm < 0 && edit.upMm < 0);

  const hints = translateGridRouteHints(res.coarseMap, [
    { kind: 'corridor', net: '$2N45', layer: 1, rect: [2, 2, 6, 4] },
    { kind: 'via', net: '$2N45', col: 5, row: 5 },
    { kind: 'keepout', layer: 1, rect: [8, 8, 9, 9], allow_net: '$2N45' },
  ]);
  assert.equal(hints.length, 3);
  assert.equal(hints[0].kind, 'corridor');
  assert.equal(hints[1].kind, 'via');
  assert.equal(hints[2].kind, 'keepout');
});

test('M2: readScene filters out NOT_USED (layerStatus=0) and PLANE inner layers from EasyEDA 32-layer stackup', async () => {
  const { readScene } = await use('scene');
  const { previewCopperMaterialized } = await use('copperPreview3D');
  const baseScene = sample([[3.7, 1.7, 2, 1, -1]]);
  for (const p of baseScene.parts) p.addIntoBom ??= true;
  const toMil = (nm) => nm / NM;
  const parts = structuredClone(baseScene.parts);
  const docSource = [
    `{"type":"DOCHEAD"}||{"uuid":"${baseScene.target.pcb}","docType":"PCB","seq":1}|`,
    ...parts.map(
      (p) =>
        `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":0,"partitionId":"","locked":${p.fixed},"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.name ?? p.ref}\\"}"}}|`,
    ),
  ].join('\n');

  // Real EasyEDA Pro `pcb_Layer.getAllLayers()` returns ALL 32 copper layer slots (1, 2, 15..44)
  // with `layerStatus === 0` (`NOT_USED`) on inactive inner layers and `type === 'PLANE'` on internal planes.
  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: baseScene.target.project,
        uuid: baseScene.target.pcb,
        tabId: baseScene.target.tab,
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({ uuid: baseScene.target.pcb, parentProjectUuid: baseScene.target.project }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => baseScene.selected.slice(),
    },
    sys_FileManager: { getDocumentSource: async () => docSource },
    pcb_Layer: {
      getAllLayers: async () => [
        { id: 1, name: 'TopLayer', type: 'SIGNAL', layerStatus: 1 },
        { id: 2, name: 'BottomLayer', type: 'SIGNAL', layerStatus: 1 },
        { id: 15, name: 'Inner1', type: 'PLANE', layerStatus: 1 },
        { id: 16, name: 'Inner2', type: 'SIGNAL', layerStatus: 2 },
        ...Array.from({ length: 28 }, (_, i) => ({
          id: 17 + i,
          name: `Inner${3 + i}`,
          type: 'SIGNAL',
          layerStatus: 0,
        })),
      ],
    },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => baseScene.outlineId,
          getState_LineWidth: () => 0,
          getState_Polygon: () => ({
            getSource: () => [
              'R',
              toMil(baseScene.board.minXNm),
              toMil(baseScene.board.maxYNm),
              toMil(baseScene.board.maxXNm - baseScene.board.minXNm),
              toMil(baseScene.board.maxYNm - baseScene.board.minYNm),
              0,
              0,
            ],
          }),
        },
      ],
    },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        parts.map((c) => ({
          getState_PrimitiveId: () => c.id,
          getState_Designator: () => c.ref,
          getState_PrimitiveLock: () => c.fixed,
          getState_Name: () => c.name ?? '',
          getState_Layer: () => c.layer,
          getState_Rotation: () => c.rotation,
          getState_X: () => toMil(c.xNm),
          getState_Y: () => toMil(c.yNm),
          getState_AddIntoBom: () => true,
          getState_UniqueId: () => c.uniqueId ?? '',
          getState_Pads: () =>
            c.pins.map((p) => ({
              primitiveId: p.id.slice(c.id.length),
              padNumber: p.number,
              net: p.net,
            })),
        })),
    },
    pcb_Primitive: {
      findPrimitives: async () => {
        const items = [
          {
            primitiveId: baseScene.outlineId,
            type: 'Polyline',
            layerId: 11,
            net: '',
            locked: false,
            bbox: {
              left: toMil(baseScene.board.minXNm),
              right: toMil(baseScene.board.maxXNm),
              bottom: toMil(baseScene.board.minYNm),
              top: toMil(baseScene.board.maxYNm),
            },
          },
          ...parts.flatMap((c) => [
            {
              primitiveId: c.id,
              type: 'Component',
              layerId: c.layer,
              net: '',
              locked: c.fixed,
              bbox: { left: toMil(c.frame.minXNm), right: toMil(c.frame.maxXNm), bottom: toMil(c.frame.minYNm), top: toMil(c.frame.maxYNm) },
            },
            ...c.pins.map((p) => ({
              primitiveId: p.id,
              componentId: c.id,
              type: 'ComponentPad',
              layerId: p.layer,
              net: p.net,
              locked: c.fixed,
              bbox: { left: toMil(p.bounds.minXNm), right: toMil(p.bounds.maxXNm), bottom: toMil(p.bounds.minYNm), top: toMil(p.bounds.maxYNm) },
            })),
          ]),
        ];
        return { items, total: items.length, hasMore: false };
      },
    },
  };

  const captured = await readScene(eda, baseScene.target);
  assert.deepEqual(
    captured.copperLayers?.map((l) => ({ id: l.id, signal: l.signal })),
    [
      { id: 1, signal: true },
      { id: 2, signal: true },
      { id: 15, signal: false },
      { id: 16, signal: true },
    ],
  );

  // Verify Rust 3D voxel router + coarse map export succeed cleanly on the captured 4-layer stackup (3 signal layers)
  const plan = comparePeripherals(captured, []).best;
  assert.ok(plan.moves.length > 0);
  const allPads = captured.parts.flatMap((c) => c.pins.map((p) => p.id));
  const allNets = [...new Set(plan.moves.map((m) => m.net))];
  const evidence = {
    stamp: '0'.repeat(64),
    rules: { width: 200_000, minWidth: 150_000, maxWidth: 500_000, pad: 150_000, track: 150_000, edge: 300_000, other: 150_000 },
    nets: allNets,
    pads: allPads,
    lines: [],
    vias: [],
  };
  const res = await previewCopperMaterialized(captured, plan, { routes: [] }, evidence, {
    withMap: true,
    coarseCellNm: 500_000,
  });
  assert.equal(res.engine, 'rust-3d', `expected rust-3d, got ${res.engine} (${res.note})`);
  assert.ok(res.coarseMap, 'coarseMap must be returned');
  assert.deepEqual(
    res.coarseMap.layerGrids.map((g) => g.layerId),
    [1, 2, 16],
    'only active non-PLANE signal layers (Top, Bottom, Inner2) enter the 3D voxel grid',
  );
});
