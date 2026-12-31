import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildPlanarCoilPatchFromScene,
  PLANAR_COIL_SANDBOX_RECIPE_JS,
} from '../dist/pcb/coilGenerator.js';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { executePcbSandboxScript, staticAuditSandboxScript } from '../dist/pcb/pcbToolSandbox.js';
import { PcbToolLibraryStore } from '../dist/tools/toolLibraryStore.js';
import { BUILTIN_PCB_TOOLS, createBlockFirstService } from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';

const mm = (v) => Math.round(v * 1e6);

function makeScene(opts = {}) {
  const w = opts.widthMm ?? 70;
  const h = opts.heightMm ?? 60;
  const minX = opts.minXMm ?? 0;
  const minY = opts.minYMm ?? -h;
  const maxX = minX + w;
  const maxY = minY + h;
  return {
    target: { project: 'proj-coil', pcb: 'pcb-coil', tab: 'tab-coil' },
    selected: [],
    board: { minXNm: mm(minX), minYNm: mm(minY), maxXNm: mm(maxX), maxYNm: mm(maxY) },
    outlineId: 'outline-coil',
    boardOutlineKind: opts.holes?.length ? 'polygon' : 'rect',
    boardPolygon: [
      { xNm: mm(minX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(minY) },
      { xNm: mm(maxX), yNm: mm(maxY) },
      { xNm: mm(minX), yNm: mm(maxY) },
    ],
    boardHoles: (opts.holes ?? []).map((ring) => ring.map(([x, y]) => ({ xNm: mm(x), yNm: mm(y) }))),
    boardAreaMm2: w * h,
    silk: [],
    parts: opts.parts ?? [],
    obstacles: opts.obstacles ?? [],
    tracks: [],
    vias: [],
    pours: opts.pours ?? [],
  };
}

function makePart(ref, xMm, yMm, wMm, hMm, pins = [], layer = 1) {
  const xNm = mm(xMm);
  const yNm = mm(yMm);
  const hw = mm(wMm / 2);
  const hh = mm(hMm / 2);
  const bounds = { minXNm: xNm - hw, minYNm: yNm - hh, maxXNm: xNm + hw, maxYNm: yNm + hh };
  return {
    id: `id_${ref}`,
    ref,
    name: ref,
    layer,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    xNm,
    yNm,
    frame: { ...bounds },
    bounds,
    pins: pins.map((p, idx) => {
      const px = xNm + mm(p.dxMm ?? 0);
      const py = yNm + mm(p.dyMm ?? 0);
      return {
        id: `${ref}_p${idx + 1}`,
        number: String(p.number ?? idx + 1),
        net: p.net ?? '',
        layer,
        xNm: px,
        yNm: py,
        bounds: {
          minXNm: px - mm(0.35),
          minYNm: py - mm(0.35),
          maxXNm: px + mm(0.35),
          maxYNm: py + mm(0.35),
        },
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// 1. Exact 3D Neumann Inductance Accuracy & Series-Aiding Multi-Layer Physics
// ---------------------------------------------------------------------------
test('1. 3D Neumann partial-inductance matches Mohan IEEE JSSC reference and proves multi-layer series-aiding (M > 0)', async () => {
  const scene = makeScene({ widthMm: 80, heightMm: 80 });

  // 1a. 40x40mm 5-turn square coil (w=0.5, s=0.5, return_bridge=false for clean single-layer reference)
  const sq1L = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'rect',
    corner_style: 'sharp',
    outer_width_mm: 40,
    outer_height_mm: 40,
    turns: 5,
    track_width_mm: 0.5,
    track_spacing_mm: 0.5,
    layers: [1],
    return_bridge: false,
    lead_length_mm: 0,
    freq_mhz: 13.56,
  });
  assert.ok(sq1L.electrical.mohan_reference_uh && sq1L.electrical.mohan_reference_uh > 1.5);
  const relErrSq = Math.abs(sq1L.electrical.inductance_uh - sq1L.electrical.mohan_reference_uh) / sq1L.electrical.mohan_reference_uh;
  assert.ok(
    relErrSq < 0.12,
    `Square 1L Neumann (${sq1L.electrical.inductance_uh} uH) should closely track Mohan (${sq1L.electrical.mohan_reference_uh} uH), err=${(relErrSq * 100).toFixed(1)}%`,
  );

  // 1b. Circular 40mm 6-turn coil vs Mohan circle reference
  const cir1L = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'circle',
    outer_diameter_mm: 40,
    turns: 6,
    track_width_mm: 0.5,
    track_spacing_mm: 0.5,
    layers: [1],
    return_bridge: false,
    lead_length_mm: 0,
  });
  assert.ok(cir1L.electrical.mohan_reference_uh && cir1L.electrical.mohan_reference_uh > 1.5);
  const relErrCir = Math.abs(cir1L.electrical.inductance_uh - cir1L.electrical.mohan_reference_uh) / cir1L.electrical.mohan_reference_uh;
  assert.ok(
    relErrCir < 0.12,
    `Circle 1L Neumann (${cir1L.electrical.inductance_uh} uH) should closely track Mohan (${cir1L.electrical.mohan_reference_uh} uH), err=${(relErrCir * 100).toFixed(1)}%`,
  );

  // 1c. 2-Layer Series-Aiding MUST have L_2L > 2 * L_1L (positive mutual coupling k > 0.35!)
  const cir2L = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'circle',
    outer_diameter_mm: 40,
    turns: 6,
    track_width_mm: 0.5,
    track_spacing_mm: 0.5,
    layers: [1, 2],
    board_thickness_mm: 1.6,
    lead_length_mm: 1.5,
  });
  assert.ok(
    cir2L.electrical.inductance_uh > 2.2 * cir1L.electrical.inductance_uh,
    `2L series-aiding L (${cir2L.electrical.inductance_uh} uH) must exceed 2.2 * 1L L (${cir1L.electrical.inductance_uh} uH)`,
  );
  assert.ok(
    cir2L.electrical.coupling_factor_k !== null && cir2L.electrical.coupling_factor_k > 0.4,
    `Expected strong positive coupling factor k > 0.4 on 1.6mm FR4, got ${cir2L.electrical.coupling_factor_k}`,
  );
  assert.equal(cir2L.terminals[0].layer, 1);
  assert.equal(cir2L.terminals[1].layer, 2);

  // 1d. 4-Layer Series-Aiding ([1, 15, 16, 2]): L_4L > L_2L and all transition vias well-separated (no TH shorts!)
  const rect4L = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'rounded_rect',
    outer_width_mm: 42,
    outer_height_mm: 36,
    corner_radius_mm: 3,
    turns: 4,
    track_width_mm: 0.4,
    track_spacing_mm: 0.35,
    layers: [1, 15, 16, 2],
    via_hole_mm: 0.25,
    via_diameter_mm: 0.5,
  });
  const rect2L = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'rounded_rect',
    outer_width_mm: 42,
    outer_height_mm: 36,
    corner_radius_mm: 3,
    turns: 4,
    track_width_mm: 0.4,
    track_spacing_mm: 0.35,
    layers: [1, 2],
    via_hole_mm: 0.25,
    via_diameter_mm: 0.5,
  });
  assert.ok(
    rect4L.electrical.inductance_uh > rect2L.electrical.inductance_uh * 2.2,
    `4L series-aiding L (${rect4L.electrical.inductance_uh} uH) must greatly exceed 2L L (${rect2L.electrical.inductance_uh} uH)`,
  );
  const layersUsed4L = new Set((rect4L.patch.addTracks ?? []).map((t) => t.layer));
  assert.deepEqual([...layersUsed4L].sort((a, b) => a - b), [1, 2, 15, 16]);
  const vias4L = rect4L.patch.addVias ?? [];
  assert.equal(vias4L.length, 3, '4-layer single-via coil should place 3 staggered transition vias');
  for (let i = 0; i < vias4L.length; i++) {
    for (let j = i + 1; j < vias4L.length; j++) {
      const dist = Math.hypot(vias4L[i].xMm - vias4L[j].xMm, vias4L[i].yMm - vias4L[j].yMm);
      assert.ok(dist > 3.0, `4L transition vias #${i} and #${j} must be well-separated (dist=${dist.toFixed(2)}mm)`);
    }
  }
  // Prove ZERO unintended through-hole via shorts across all 4 copper layers:
  // Via 0 connects L1<->L15 (must clear L16 & L2); Via 1 connects L15<->L16 (must clear L1 & L2);
  // Via 2 connects L16<->L2 (must clear L1 & L15)!
  const ptSegDist = (px, py, ax, ay, bx, by) => {
    const vx = bx - ax;
    const vy = by - ay;
    const l2 = vx * vx + vy * vy;
    const t = l2 <= 1e-12 ? 0 : Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l2));
    return Math.hypot(px - (ax + t * vx), py - (ay + t * vy));
  };
  const expectedConnectedLayers = [
    new Set([1, 15]),
    new Set([15, 16]),
    new Set([16, 2]),
  ];
  for (let vi = 0; vi < vias4L.length; vi++) {
    const v = vias4L[vi];
    const allowed = expectedConnectedLayers[vi];
    for (const tr of rect4L.patch.addTracks ?? []) {
      if (allowed.has(tr.layer)) continue;
      for (let k = 1; k < tr.pointsMm.length; k++) {
        const [ax, ay] = tr.pointsMm[k - 1];
        const [bx, by] = tr.pointsMm[k];
        const dCenter = ptSegDist(v.xMm, v.yMm, ax, ay, bx, by);
        const edgeGap = dCenter - v.diameterMm * 0.5 - tr.widthMm * 0.5;
        assert.ok(
          edgeGap >= 0.25,
          `4L TH via #${vi} (${v.xMm},${v.yMm}) too close to non-connected L${tr.layer} winding (edgeGap=${edgeGap.toFixed(3)}mm)`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 2. All 7 Shapes, 4 Engineering Presets & Auto Turn-Count Solvers
// ---------------------------------------------------------------------------
test('2. All 7 coil shapes, presets (NFC/Qi Rx/Qi Tx/RFID), and auto-solvers (target_inductance_uh & chip_capacitance_pf)', async () => {
  const scene = makeScene({ widthMm: 80, heightMm: 70 });

  for (const shape of ['rect', 'rounded_rect', 'racetrack', 'circle', 'ellipse', 'octagon', 'hexagon']) {
    const res = await buildPlanarCoilPatchFromScene(scene, {
      preset: 'custom',
      shape,
      outer_width_mm: 40,
      outer_height_mm: 28,
      turns: 4,
      track_width_mm: 0.4,
      track_spacing_mm: 0.3,
      layers: [1],
    });
    const val = validatePcbPatchOffline(scene, res.patch);
    assert.equal(val.ok, true, `Shape "${shape}" patch must pass offline validation: ${val.errors.join('; ')}`);
    assert.ok((res.patch.addTracks?.length ?? 0) >= 2, `Shape "${shape}" single-layer with bridge should have >= 2 polylines`);
    assert.ok((res.patch.addVias?.length ?? 0) >= 1, `Shape "${shape}" should include return-bridge via`);
    assert.ok((res.patch.addRegions?.length ?? 0) === 1, `Shape "${shape}" should include prohibit-pour keepout region`);
    assert.equal(res.patch.addRegions[0].layer, 12);
    assert.deepEqual(res.patch.addRegions[0].ruleTypes, [6, 7, 8]);
    assert.equal(res.collisions.length, 0, `Shape "${shape}" on clean board should have 0 collisions`);
  }

  // NFC 13.56 MHz auto-solver for target_inductance_uh = 2.0 uH
  const nfcTarget = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'nfc_13m56',
    outer_width_mm: 42,
    outer_height_mm: 28,
    target_inductance_uh: 2.0,
    layers: [1],
  });
  assert.equal(nfcTarget.auto_solved?.mode, 'target_inductance_uh');
  assert.ok(
    Math.abs(nfcTarget.electrical.inductance_uh - 2.0) < 0.75,
    `NFC auto-solved L=${nfcTarget.electrical.inductance_uh} uH should converge near 2.0 uH`,
  );
  assert.ok(nfcTarget.electrical.resonant_capacitance_pf > 40 && nfcTarget.electrical.resonant_capacitance_pf < 120);

  // ST25DV NFC tag auto-solver using chip_capacitance_pf = 28.5 pF at 13.56 MHz (target L ≈ 4.5-4.8 uH)
  const nfcChip = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'nfc_13m56',
    outer_width_mm: 42,
    outer_height_mm: 30,
    chip_capacitance_pf: 28.5,
    layers: [1, 2],
  });
  assert.equal(nfcChip.auto_solved?.mode, 'chip_capacitance_pf');
  assert.ok(nfcChip.auto_solved.target_inductance_uh > 3.5 && nfcChip.auto_solved.target_inductance_uh < 5.0);
  assert.ok(nfcChip.electrical.suggested_external_cap_pf !== null);

  // Qi Tx WPC A11 preset: parallel 3-via bank + target ~6.3 uH
  const qiTx = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'qi_tx',
    outer_diameter_mm: 43,
    target_inductance_uh: 6.3,
    copper_oz: 2,
  });
  assert.equal(qiTx.via_spec.count_per_transition, 3);
  assert.equal(qiTx.via_spec.total_vias, 3);
  assert.ok(qiTx.electrical.inductance_uh > 4.0 && qiTx.electrical.inductance_uh < 9.0);
  assert.ok(qiTx.electrical.resonant_capacitance_nf > 150);

  // Hard silkscreenOnly lock MUST reject coil patches (tracks, vias, AND regions!)
  const silkGuard = validatePcbPatchOffline(scene, nfcTarget.patch, { silkscreenOnly: true });
  assert.equal(silkGuard.ok, false);
  assert.ok(silkGuard.errors.some((e) => /addRegions/.test(e) && /addTracks/.test(e) && /addVias/.test(e)));
});

// ---------------------------------------------------------------------------
// 3. Mock EasyEDA Pro Canvas Apply & Lossless Undo (`addRegions` / `deleteRegionIds`, Via-First Order)
// ---------------------------------------------------------------------------
test('3. applyPatch lands vias BEFORE tracks, creates prohibit-pour region [6,7,8], and lossless Undo deletes everything', async () => {
  const scene = makeScene({ widthMm: 70, heightMm: 60 });
  const coil = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'nfc_13m56',
    shape: 'rounded_rect',
    outer_width_mm: 36,
    outer_height_mm: 24,
    turns: 3,
    layers: [1, 2],
  });

  const opLog = [];
  let idSeq = 1;
  const createdRegions = new Map();
  const createdTracks = new Map();
  const createdVias = new Map();

  const mockEda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: 'proj-coil',
        uuid: 'pcb-coil',
        tabId: 'tab-coil',
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({
        uuid: 'pcb-coil',
        parentProjectUuid: 'proj-coil',
      }),
    },
    pcb_Document: {
      beginCommandGroup: async () => ({ groupId: 'grp-1' }),
      commitCommandGroup: async () => true,
      rollbackCommandGroup: async () => true,
    },
    pcb_PrimitiveComponent: { getAll: async () => [] },
    pcb_MathPolygon: {
      createPolygon: async (src) => ({ getSource: () => src }),
    },
    pcb_PrimitiveVia: {
      create: async (net, x, y, hole, diam) => {
        const id = `via_${idSeq++}`;
        opLog.push({ op: 'via.create', id, net });
        createdVias.set(id, {
          getState_PrimitiveId: () => id,
          getState_Net: () => net,
          getState_X: () => x,
          getState_Y: () => y,
          getState_HoleDiameter: () => hole,
          getState_Diameter: () => diam,
        });
        return { getState_PrimitiveId: () => id };
      },
      get: async (ids) => (Array.isArray(ids) ? ids : [ids]).map((i) => createdVias.get(i)).filter(Boolean),
      delete: async (ids) => {
        for (const i of ids) createdVias.delete(i);
        opLog.push({ op: 'via.delete', count: ids.length });
        return true;
      },
    },
    pcb_PrimitiveLine: {
      create: async (net, layer, x1, y1, x2, y2, w) => {
        const id = `trk_${idSeq++}`;
        opLog.push({ op: 'line.create', id, net, layer });
        createdTracks.set(id, {
          getState_PrimitiveId: () => id,
          getState_Net: () => net,
          getState_Layer: () => layer,
          getState_StartX: () => x1,
          getState_StartY: () => y1,
          getState_EndX: () => x2,
          getState_EndY: () => y2,
          getState_LineWidth: () => w,
        });
        return { getState_PrimitiveId: () => id };
      },
      get: async (ids) => (Array.isArray(ids) ? ids : [ids]).map((i) => createdTracks.get(i)).filter(Boolean),
      delete: async (ids) => {
        for (const i of ids) createdTracks.delete(i);
        opLog.push({ op: 'line.delete', count: ids.length });
        return true;
      },
    },
    pcb_PrimitiveRegion: {
      create: async (layer, poly, rules, name, lw) => {
        const id = `reg_${idSeq++}`;
        opLog.push({ op: 'region.create', id, layer, rules, name });
        createdRegions.set(id, {
          getState_PrimitiveId: () => id,
          getState_Layer: () => layer,
          getState_ComplexPolygon: () => poly,
          getState_RuleType: () => rules,
          getState_RegionName: () => name,
          getState_LineWidth: () => lw,
        });
        return { getState_PrimitiveId: () => id };
      },
      get: async (ids) => (Array.isArray(ids) ? ids : [ids]).map((i) => createdRegions.get(i)).filter(Boolean),
      delete: async (ids) => {
        for (const i of ids) createdRegions.delete(i);
        opLog.push({ op: 'region.delete', count: ids.length });
        return true;
      },
    },
    pcb_PrimitivePour: {
      rebuildAllCopperRegions: async () => true,
    },
  };

  const applied = await applyPatch(mockEda, { target: scene.target, patch: coil.patch });
  assert.equal(applied.ok, true);
  assert.ok(applied.createdViaIds.length >= 1);
  assert.ok(applied.createdTrackIds.length >= 10);
  assert.equal(applied.createdRegionIds.length, 1);

  // Verify EasyEDA Pro v4.1 connectivity invariant: ALL vias created strictly BEFORE ANY track!
  const lastViaIdx = opLog.findLastIndex((e) => e.op === 'via.create');
  const firstTrackIdx = opLog.findIndex((e) => e.op === 'line.create');
  assert.ok(lastViaIdx >= 0 && firstTrackIdx > lastViaIdx, 'Vias must be created strictly before tracks');

  const regOp = opLog.find((e) => e.op === 'region.create');
  assert.equal(regOp.layer, 12);
  assert.deepEqual(regOp.rules, [6, 7, 8]);

  // Apply lossless inverse patch -> deletes tracks, vias, AND keepout region cleanly!
  const undoPatch = {
    label: 'undo:coil',
    source: 'undo',
    deleteTrackIds: applied.createdTrackIds,
    deleteViaIds: applied.createdViaIds,
    deleteRegionIds: applied.createdRegionIds,
  };
  const undone = await applyPatch(mockEda, { target: scene.target, patch: undoPatch });
  assert.equal(undone.ok, true);
  assert.equal(undone.deletedRegions, 1);
  assert.equal(createdTracks.size, 0);
  assert.equal(createdVias.size, 0);
  assert.equal(createdRegions.size, 0);
});

// ---------------------------------------------------------------------------
// 4. Library 5 RAG Recall, Sandbox Teaching Script, L3 Run & PNG Preview
// ---------------------------------------------------------------------------
test('4. Library 5 RAG recalls coil.planar_spiral on CN/EN queries, runs via L3 with PNG preview, and sandbox recipe executes cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-coil-lib5-'));
  let toolStore = null;
  try {
    toolStore = new PcbToolLibraryStore(path.join(tmpDir, 'tool-library.db'));
    const patchService = createPcbPatchService(
      { callCliCommand: async () => ({ ok: true }) },
      async (fn) => fn(),
    );
    const svc = createBlockFirstService({ patchService, toolStore });

    assert.ok(BUILTIN_PCB_TOOLS.some((t) => t.tool_id === 'coil.planar_spiral'));

    for (const q of ['NFC 线圈', '无线充电', 'Qi coil', 'spiral inductor']) {
      const hits = svc.searchTools({ query: q, limit: 5 });
      assert.ok(
        hits.some((h) => h.tool_id === 'coil.planar_spiral'),
        `Query "${q}" must recall coil.planar_spiral, got: ${hits.map((h) => h.tool_id).join(', ')}`,
      );
    }

    // L2 spec with include_source=true exposes valid sandbox teaching recipe
    const spec = svc.getToolSpec('coil.planar_spiral', true);
    assert.ok(spec && spec.script_source === PLANAR_COIL_SANDBOX_RECIPE_JS);
    assert.equal(staticAuditSandboxScript(spec.script_source).ok, true);

    // Run teaching recipe inside real isolated VM Worker sandbox!
    const scene = makeScene({ widthMm: 70, heightMm: 60 });
    const sb = await executePcbSandboxScript({
      scriptSource: spec.script_source,
      scene,
      params: { outer_width_mm: 36, outer_height_mm: 24, turns: 4, net: 'NFC_CUSTOM' },
    });
    assert.equal(sb.ok, true, `Sandbox teaching recipe failed: ${sb.error}`);
    assert.equal(sb.resultKind, 'patch');
    assert.ok((sb.patchDraft?.addTracks?.length ?? 0) === 2);
    assert.ok((sb.patchDraft?.addVias?.length ?? 0) === 1);
    assert.ok((sb.patchDraft?.addRegions?.length ?? 0) === 1);
    assert.equal(validatePcbPatchOffline(scene, sb.patchDraft).ok, true);

    // L3 runTool(mode="tool", tool_id="coil.planar_spiral") stages patch & returns valid PNG preview
    const runRes = await svc.runTool({
      mode: 'tool',
      tool_id: 'coil.planar_spiral',
      params: { preset: 'qi_rx', outer_diameter_mm: 36, target_inductance_uh: 10 },
      workspaceDir: tmpDir,
      sceneOverride: scene,
    });
    assert.equal(runRes.ok, true);
    assert.equal(runRes.result_kind, 'patch');
    assert.ok(typeof runRes.staged_id === 'string' && runRes.staged_id.startsWith('stg_'));
    assert.ok(typeof runRes.preview_png_base64 === 'string' && runRes.preview_png_base64.startsWith('iVBORw0KGgo'));
    assert.ok(runRes.meta && runRes.meta.electrical && runRes.meta.electrical.inductance_uh > 5);
  } finally {
    toolStore?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Obstacle / Out-of-Board Collision Audit & Two-Net DRC Short Guardrail
// ---------------------------------------------------------------------------
test('5. Detects pad/board collisions and warns on 2-net differential DC short risk', async () => {
  const parts = [
    makePart('C1', 33, -45, 2.0, 1.2, [{ number: '1', net: 'ANT_P' }, { number: '2', net: 'TX1', dxMm: 1 }]),
    makePart('C2', 37, -45, 2.0, 1.2, [{ number: '1', net: 'ANT_N' }, { number: '2', net: 'TX2', dxMm: 1 }]),
    // Blocker sitting right on the coil winding ring!
    makePart('U_BLOCK', 49, -30, 4.0, 4.0, [{ number: '1', net: 'VCC_3V3' }]),
  ];
  const scene = makeScene({ widthMm: 70, heightMm: 60, parts });

  // Coil with 2 different-net feed pads + U_BLOCK obstructing the right edge of the coil
  const res = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'nfc_13m56',
    shape: 'rounded_rect',
    center_x_mm: 35,
    center_y_mm: -30,
    outer_width_mm: 32,
    outer_height_mm: 24,
    turns: 4,
    layers: [1],
    connect_start_pad: { ref: 'C1', pin: '1' },
    connect_end_pad: { ref: 'C2', pin: '1' },
  });
  assert.equal(res.net, 'ANT_P');
  assert.ok(
    res.warnings.some((w) => w.includes('ANT_P') && w.includes('ANT_N') && w.includes('DRC 短路')),
    `Expected explicit 2-net DC short DRC warning, got: ${JSON.stringify(res.warnings)}`,
  );
  assert.ok(
    res.collisions.some((c) => c.kind === 'pad_overlap' && c.ref === 'U_BLOCK'),
    `Expected pad_overlap collision against U_BLOCK, got: ${JSON.stringify(res.collisions)}`,
  );

  // Oversized coil exceeding board outline triggers board_outline collision
  const oversized = await buildPlanarCoilPatchFromScene(scene, {
    preset: 'custom',
    shape: 'circle',
    outer_diameter_mm: 68, // exceeds 60mm board height!
    turns: 3,
    layers: [1],
  });
  assert.ok(
    oversized.collisions.some((c) => c.kind === 'board_outline'),
    `Expected board_outline collision for oversized coil, got: ${JSON.stringify(oversized.collisions)}`,
  );
});
