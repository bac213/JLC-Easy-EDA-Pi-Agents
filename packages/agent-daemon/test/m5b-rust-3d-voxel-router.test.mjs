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
