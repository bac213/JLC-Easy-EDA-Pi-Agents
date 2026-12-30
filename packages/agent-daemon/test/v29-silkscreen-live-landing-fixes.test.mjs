import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readScene } from '../dist/pcb/scene.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import { buildAutoAnnotationsSilkPatch } from '../dist/pcb/silk/autoAnnotations.js';
import { renderSilkscreenPreviewPng } from '../dist/pcb/silk/silkVisualRenderer.js';
import { resolveTrustedPcbCwd } from '../dist/server/pcbRouteHelpers.js';

function makeMockOutlineCanvas({ corruptRowBbox = true, corruptApiBbox = false } = {}) {
  const outlinePoly = {
    getState_PrimitiveId: () => 'cb9fa8d603944b53',
    getState_Layer: () => 11,
    getState_LineWidth: () => 10,
    getState_Polygon: () => ({
      getSource: () => ['R', 0, 0, 1968.504, 1574.803, 0, 78.74],
      discretize: () => {
        throw new Error('Not implemented');
      },
    }),
  };
  const silkRingPoly = {
    getState_PrimitiveId: () => '5e7ed7f610c97696',
    getState_Layer: () => 3,
    getState_LineWidth: () => 7.874,
    getState_Polygon: () => ({
      getSource: () => [1169.291, -716.535, 'L', 1015.748, -562.992, 862.205, -716.535, 1015.748, -870.079, 1169.291, -716.535],
    }),
  };

  const docSource = [
    `${JSON.stringify({ type: 'DOCHEAD' })}||${JSON.stringify({ uuid: 'pcb_test', docType: 'PCB' })}|`,
  ].join('\n');

  const trueOutlineBbox = { left: -5, bottom: -1579.803, right: 1973.504, top: 5 };
  const wrongOutlineBbox = { left: 858, bottom: -874, right: 1173, top: -559 };

  return {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        documentType: 3,
        parentProjectUuid: 'proj_test',
        uuid: 'pcb_test',
        tabId: 'tab_test',
      }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({
        uuid: 'pcb_test',
        parentProjectUuid: 'proj_test',
      }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => [],
    },
    sys_FileManager: {
      getDocumentSource: async () => docSource,
    },
    pcb_Layer: {
      getAllLayers: async () => [
        { id: 1, name: 'TopLayer', layerStatus: 1 },
        { id: 2, name: 'BottomLayer', layerStatus: 1 },
      ],
    },
    pcb_Primitive: {
      findPrimitives: async () => ({
        total: 2,
        hasMore: false,
        nextCursor: undefined,
        items: [
          {
            primitiveId: 'cb9fa8d603944b53',
            type: 'Polyline',
            layerId: 11,
            net: '',
            locked: false,
            bbox: corruptRowBbox ? wrongOutlineBbox : trueOutlineBbox,
          },
          {
            primitiveId: '5e7ed7f610c97696',
            type: 'Polyline',
            layerId: 3,
            net: '',
            locked: false,
            bbox: wrongOutlineBbox,
          },
        ],
      }),
      getPrimitivesBBox: async (ids) => {
        if (ids[0] === 'cb9fa8d603944b53') {
          const b = corruptApiBbox ? wrongOutlineBbox : trueOutlineBbox;
          return { minX: b.left, minY: b.bottom, maxX: b.right, maxY: b.top };
        }
        return { minX: 858, minY: -874, maxX: 1173, maxY: -559 };
      },
    },
    pcb_PrimitivePolyline: {
      // Simulate EasyEDA Pro ignoring layer filter when net=undefined and returning Layer 3 silk polyline first!
      getAll: async () => [silkRingPoly, outlinePoly],
    },
    pcb_PrimitiveLine: { getAll: async () => [] },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveComponent: { getAll: async () => [] },
    pcb_PrimitiveVia: { getAll: async () => [] },
    pcb_PrimitiveString: { getAll: async () => [] },
    pcb_PrimitiveAttribute: { getAll: async () => [] },
  };
}

describe('v29 Silkscreen Live Landing Fixes (Outline Capture, 10x Expansion, Undo Recovery, Real Date)', () => {
  test('1. readScene ignores Layer 3 silkscreen polyline and recovers from stale findPrimitives Polyline bbox via getPrimitivesBBox', async () => {
    const eda = makeMockOutlineCanvas({ corruptRowBbox: true, corruptApiBbox: false });
    const scene = await readScene(eda, undefined, { ignoreSelection: true });

    expect(scene.outlineId).toBe('cb9fa8d603944b53');
    expect(scene.boardOutlineKind).toBe('rounded_rect');
    expect(Math.round(scene.board.minXNm / 1e6)).toBe(0);
    expect(Math.round(scene.board.maxXNm / 1e6)).toBe(50);
    expect(Math.round(scene.board.minYNm / 1e6)).toBe(-40);
    expect(Math.round(scene.board.maxYNm / 1e6)).toBe(0);
    // Layer 3 silk polyline stays cleanly inside scene.silk
    expect(scene.silk.some((s) => s.id === '5e7ed7f610c97696' && s.type === 'Polyline' && s.layer === 3)).toBe(true);

    // When BOTH findPrimitives and getPrimitivesBBox genuinely mismatch, error includes rich diagnostic bounds
    const brokenEda = makeMockOutlineCanvas({ corruptRowBbox: true, corruptApiBbox: true });
    let errMsg = '';
    try {
      await readScene(brokenEda, undefined, { ignoreSelection: true });
    } catch (e) {
      errMsg = e instanceof Error ? e.message : String(e);
    }
    expect(errMsg).toContain('边框层多边形解析包络与嘉立创图元 bbox 不一致');
    expect(errMsg).toContain('id=cb9fa8d603944b53');
    expect(errMsg).toContain('parsedMm=');
  });

  test('2. applyPatch auto-calibrates EasyEDA Pro 10x reverse-text expansion quirk across create/modify and warns if hard-clamped', async () => {
    const runScenario = async (mode) => {
      const store = new Map();
      let seq = 0;
      const makeObj = (rec) => ({
        getState_PrimitiveId: () => rec.id,
        getState_Expansion: () => rec.exp,
        getState_Reverse: () => rec.rev,
        getState_Text: () => rec.text,
      });
      const eda = {
        dmt_SelectControl: {
          getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p', uuid: 'b', tabId: 't' }),
        },
        dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'b', parentProjectUuid: 'p' }) },
        pcb_Document: {
          beginCommandGroup: async () => ({ groupId: 'g1' }),
          commitCommandGroup: async () => true,
          rollbackCommandGroup: async () => true,
        },
        pcb_PrimitiveComponent: { getAll: async () => [] },
        pcb_Primitive: {
          getPrimitivesBBox: async ([id]) => {
            const rec = store.get(id);
            const pad = rec && rec.rev ? rec.exp : 0;
            return { minX: 900 - pad, maxX: 1100 + pad, minY: -80 - pad, maxY: -45 + pad };
          },
        },
        pcb_PrimitiveString: {
          create: async (_l, _x, _y, text, _ff, _fs, _lw, _am, _rot, rev, exp) => {
            const id = `str_${++seq}`;
            const storedExp =
              mode === 'clamped'
                ? 78.74
                : mode === 'create_and_modify_10x' || mode === 'create_only_10x' || mode === 'lying_created_obj_10x'
                  ? exp * 10
                  : exp;
            const rec = { id, text, rev, exp: storedExp };
            store.set(id, rec);
            // Simulate EasyEDA Pro v4.1.128 bug: returned `created` object lies about getState_Expansion()
            // and echoes raw `exp` while the real bbox & refetched `get(id)` reflect 10x inflated slab!
            if (mode === 'lying_created_obj_10x') {
              return {
                getState_PrimitiveId: () => id,
                getState_Expansion: () => exp,
                getState_Reverse: () => rev,
                getState_Text: () => text,
              };
            }
            return makeObj(rec);
          },
          modify: async (id, prop) => {
            const rec = store.get(id);
            if (rec) {
              if (prop.reverse !== undefined) rec.rev = prop.reverse;
              if (prop.expansion !== undefined) {
                rec.exp =
                  prop.reverse === false
                    ? 0
                    : mode === 'clamped'
                      ? 78.74
                      : mode === 'create_and_modify_10x' || mode === 'lying_created_obj_10x'
                        ? prop.expansion * 10
                        : prop.expansion;
              }
            }
            return rec ? makeObj(rec) : undefined;
          },
          get: async (id) => {
            const rec = store.get(id);
            if (!rec) return undefined;
            if (mode === 'lying_created_obj_10x') {
              // Even if get() still lags inside the same command group, live getPrimitivesBBox exposes the 10x slab!
              return {
                getState_PrimitiveId: () => rec.id,
                getState_Expansion: () => (rec.rev ? rec.exp / 10 : 0),
                getState_Reverse: () => rec.rev,
                getState_Text: () => rec.text,
              };
            }
            return makeObj(rec);
          },
        },
      };

      const res = await applyPatch(eda, {
        target: { project: 'p', pcb: 'b', tab: 't' },
        patch: {
          label: 'rev-test',
          addSilkTexts: [
            { layer: 3, xMm: 25.65, yMm: -1.75, text: '555 Breath LED', fontSizeMm: 1.3, reverse: true, expansionMm: 0.2 },
          ],
        },
      });
      return { res, stored: store.get('str_1') };
    };

    // Case A: both create() and modify() multiply expansion by 10 -> auto-calibrated to ~7.87 mil (0.20 mm)
    const both10x = await runScenario('create_and_modify_10x');
    expect(both10x.res.ok).toBe(true);
    expect(Math.abs(both10x.stored.exp - 7.874)).toBeLessThan(0.15);
    expect(both10x.res.silkWarnings).toBeUndefined();
    expect(both10x.res.actualSilkTextBboxesMm?.length).toBe(1);

    // Case B: only create() multiplies by 10 while modify() takes true mil -> 2-step calibration restores 7.874 mil
    const createOnly10x = await runScenario('create_only_10x');
    expect(createOnly10x.res.ok).toBe(true);
    expect(Math.abs(createOnly10x.stored.exp - 7.874)).toBeLessThan(0.05);
    expect(createOnly10x.res.silkWarnings).toBeUndefined();

    // Case C: EasyEDA hard-clamps expansion to 78.74 mil (2.0 mm yellow slab) -> auto-downgrades to reverse=false + warns!
    const clamped = await runScenario('clamped');
    expect(clamped.res.ok).toBe(true);
    expect(clamped.stored.rev).toBe(false);
    expect(clamped.stored.exp).toBe(0);
    expect(clamped.res.silkWarnings?.length).toBe(1);
    expect(clamped.res.silkWarnings?.[0]).toContain('已自动降级为普通正向丝印');

    // Case D (Exact HuNao live bug): created & get() lie about expansion (echo 0.2mm) while getPrimitivesBBox
    // shows a 10x bloated yellow slab -> live bbox short-side detects bloat and auto-calibrates!
    const lyingObj = await runScenario('lying_created_obj_10x');
    expect(lyingObj.res.ok).toBe(true);
    expect(lyingObj.stored.exp).toBeLessThan(16);
  });

  test('3. undoCheckpoint recovery escape hatch unwinds silkscreen checkpoint even if scene capture throws', async () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v29-undo-'));
    try {
      let captureBroken = false;
      const deletedIds = [];
      const createdIds = [];
      const cli = {
        callCliCommand: async (cmd, input = {}) => {
          if (cmd === 'session.list') {
            return [{ sessionId: 'sess-1', status: 'alive', headless: false, title: 'Mock PCB' }];
          }
          if (cmd === 'invoke') {
            const code = String(input.code || '');
            if (code.includes('piLayout.capture')) {
              if (captureBroken) {
                throw new Error('边框层多边形解析包络与嘉立创图元 bbox 不一致');
              }
              return {
                scene: {
                  target: { project: 'proj_u', pcb: 'pcb_u', tab: 'tab_u' },
                  selected: [],
                  board: { minXNm: 0, minYNm: -40_000_000, maxXNm: 50_000_000, maxYNm: 0 },
                  outlineId: 'out_1',
                  silk: [],
                  parts: [],
                  obstacles: [],
                },
                stamp: 'a'.repeat(64),
              };
            }
            if (code.includes('getCurrentDocumentInfo') && !code.includes('piLayout.applyPatch')) {
              return { project: 'proj_u', pcb: 'pcb_u', tab: 'tab_u' };
            }
            if (code.includes('piLayout.applyPatch')) {
              const p = input.args?.patch || {};
              if (Array.isArray(p.addSilkPolylines) && p.addSilkPolylines.length > 0) {
                createdIds.push('poly_bad_1');
                return { ok: true, createdSilkPolylineIds: ['poly_bad_1'] };
              }
              if (Array.isArray(p.deleteSilkPolylineIds) && p.deleteSilkPolylineIds.length > 0) {
                deletedIds.push(...p.deleteSilkPolylineIds);
                return { ok: true, deletedSilkPolylines: p.deleteSilkPolylineIds.length };
              }
              return { ok: true };
            }
          }
          throw new Error(`Unexpected CLI cmd: ${cmd}`);
        },
      };

      const svc = createPcbPatchService(cli, async (fn) => fn(), { defaultWorkspaceDir: tmpWs });
      const applied = await svc.applyPatch({
        workspaceDir: tmpWs,
        patch: {
          label: 'silk-ring',
          addSilkPolylines: [{ layer: 3, pointsMm: [[20, -15], [30, -15], [25, -25]], closed: true, lineWidthMm: 0.2 }],
        },
        options: { silkscreenOnly: true },
      });
      expect(applied.ok).toBe(true);
      expect(applied.checkpointId).toBeTruthy();

      // Simulate scene capture breaking after applying the polyline
      captureBroken = true;
      const undone = await svc.undoCheckpoint({
        workspaceDir: tmpWs,
        checkpointId: applied.checkpointId,
        silkscreenOnly: true,
      });
      expect(undone.ok).toBe(true);
      expect(deletedIds).toEqual(['poly_bad_1']);
      expect(undone.validation.warnings.some((w) => w.includes('撤销恢复模式'))).toBe(true);
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
    }
  });

  test('4. autoAnnotations dateText="auto" resolves to real local YYYY-MM and preview reflects CJK + modified/deleted texts + existing silk graphics', async () => {
    const now = new Date();
    const expectedYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const scene = {
      target: { project: 'p', pcb: 'b', tab: 't' },
      selected: [],
      board: { minXNm: 0, minYNm: -40_000_000, maxXNm: 50_000_000, maxYNm: 0 },
      outlineId: 'out_1',
      parts: [],
      obstacles: [],
      silk: [
        {
          id: 'txt_old',
          owner: '',
          type: 'String',
          layer: 3,
          locked: false,
          text: 'OLD_TITLE',
          bounds: { minXNm: 10_000_000, minYNm: -10_000_000, maxXNm: 18_000_000, maxYNm: -8_000_000 },
        },
        {
          id: 'txt_del',
          owner: '',
          type: 'String',
          layer: 3,
          locked: false,
          text: 'REMOVE_ME',
          bounds: { minXNm: 20_000_000, minYNm: -10_000_000, maxXNm: 28_000_000, maxYNm: -8_000_000 },
        },
        {
          id: 'poly_ring',
          owner: '',
          type: 'Polyline',
          layer: 3,
          locked: false,
          bounds: { minXNm: 22_000_000, minYNm: -22_000_000, maxXNm: 30_000_000, maxYNm: -14_000_000 },
        },
      ],
    };

    const ann = buildAutoAnnotationsSilkPatch(scene, {
      boardTitle: '555 Breath LED',
      revision: 'V1.0',
      dateText: 'auto',
      includeNameplate: true,
      nameplateSide: 'top',
    });
    const subText = (ann.patch.addSilkTexts ?? []).find((t) => t.text.includes('V1.0'));
    expect(subText?.text).toBe(`V1.0  ${expectedYm}`);

    const preview = await renderSilkscreenPreviewPng(scene, {
      label: 'preview-mod',
      modifySilkTexts: [{ id: 'txt_old', text: '充电时请关闭', xMm: 14, yMm: -9, fontSizeMm: 0.9 }],
      deleteSilkTextIds: ['txt_del'],
    });
    expect(preview.counts.topTexts).toBe(1);
    expect(preview.counts.topGraphics).toBe(1);
    expect(preview.pngBase64.length).toBeGreaterThan(2000);
  });

  test('5. readScene recovers from EasyEDA v4.1.128 foreign silkscreen polyline leak onto Layer 11 getState_Polygon()', async () => {
    // Exact HuNao live failure: Layer 11 outline `956027ccd20bdd62` (52x80mm rounded rect) has BOTH rowBbox and
    // apiBbox = [-5, -3154.6, 2052.2, 5] mil ([-0.13,-80.13,52.13,0.13]mm), while EasyEDA Pro's `getState_Polygon()`
    // leaks the newly added Layer 4 silkscreen line [10,-35]..[20,-35]mm!
    const buildLeakingEda = ({ withDocSourcePoly = true, withSingleGet = false } = {}) => {
      const outlineTrueBbox = { left: -5, bottom: -3154.6, right: 2052.2, top: 5 };
      const silkLineBbox = { left: 390, bottom: -1382, right: 791, top: -1374 };
      const leakedSilkSrc = [393.7, -1377.95, 'L', 787.4, -1377.95];
      const realOutlineSrc = ['R', 0, 0, 2047.244, 3149.606, 0, 78.74];
      const docLines = [
        `${JSON.stringify({ type: 'DOCHEAD' })}||${JSON.stringify({ uuid: 'pcb_leak', docType: 'PCB' })}|`,
      ];
      if (withDocSourcePoly) {
        docLines.push(
          `${JSON.stringify({ type: 'POLY', id: '956027ccd20bdd62' })}||${JSON.stringify({ layerId: 11, path: realOutlineSrc })}|`,
        );
      }
      return {
        dmt_SelectControl: {
          getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p_l', uuid: 'pcb_leak', tabId: 't_l' }),
        },
        dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: 'pcb_leak', parentProjectUuid: 'p_l' }) },
        pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => [] },
        sys_FileManager: { getDocumentSource: async () => docLines.join('\n') },
        pcb_Layer: { getAllLayers: async () => [{ id: 1, name: 'TopLayer', layerStatus: 1 }, { id: 2, name: 'BottomLayer', layerStatus: 1 }] },
        pcb_Primitive: {
          findPrimitives: async () => ({
            total: 2,
            hasMore: false,
            nextCursor: undefined,
            items: [
              { primitiveId: '956027ccd20bdd62', type: 'Polyline', layerId: 11, net: '', locked: false, bbox: outlineTrueBbox },
              { primitiveId: 'silk_line_1', type: 'Polyline', layerId: 4, net: '', locked: false, bbox: silkLineBbox },
            ],
          }),
          getPrimitivesBBox: async ([id]) => {
            const b = id === '956027ccd20bdd62' ? outlineTrueBbox : silkLineBbox;
            return { minX: b.left, minY: b.bottom, maxX: b.right, maxY: b.top };
          },
        },
        pcb_PrimitivePolyline: {
          getAll: async () => [
            {
              getState_PrimitiveId: () => '956027ccd20bdd62',
              getState_Layer: () => 11,
              getState_LineWidth: () => 10,
              // CORRUPTED: returns the Layer 4 silkscreen line instead of Layer 11 outline!
              getState_Polygon: () => ({ getSource: () => leakedSilkSrc }),
            },
          ],
          get: async () =>
            withSingleGet
              ? {
                  getState_PrimitiveId: () => '956027ccd20bdd62',
                  getState_Layer: () => 11,
                  getState_LineWidth: () => 10,
                  getState_Polygon: () => ({ getSource: () => realOutlineSrc }),
                }
              : {
                  getState_PrimitiveId: () => '956027ccd20bdd62',
                  getState_Layer: () => 11,
                  getState_LineWidth: () => 10,
                  getState_Polygon: () => ({ getSource: () => leakedSilkSrc }),
                },
        },
        pcb_PrimitiveLine: { getAll: async () => [] },
        pcb_PrimitiveArc: { getAll: async () => [] },
        pcb_PrimitiveComponent: { getAll: async () => [] },
        pcb_PrimitiveVia: { getAll: async () => [] },
        pcb_PrimitiveString: { getAll: async () => [] },
        pcb_PrimitiveAttribute: { getAll: async () => [] },
      };
    };

    // Case A: recovers exact rounded_rect from `.epcb` docSource POLY record
    const scDoc = await readScene(buildLeakingEda({ withDocSourcePoly: true, withSingleGet: false }), undefined, { ignoreSelection: true });
    expect(scDoc.outlineId).toBe('956027ccd20bdd62');
    expect(scDoc.boardOutlineKind).toBe('rounded_rect');
    expect(Math.round(scDoc.board.maxXNm / 1e6)).toBe(52);
    expect(Math.round(scDoc.board.minYNm / 1e6)).toBe(-80);

    // Case B: recovers via agreed rowBbox + apiBbox fallback even if docSource POLY schema differs
    const scFallback = await readScene(buildLeakingEda({ withDocSourcePoly: false, withSingleGet: false }), undefined, { ignoreSelection: true });
    expect(scFallback.outlineId).toBe('956027ccd20bdd62');
    expect(Math.round(scFallback.board.maxXNm / 1e6)).toBe(52);
    expect(Math.round(scFallback.board.minYNm / 1e6)).toBe(-80);

    // Case C: recovers via single-ID `pcb_PrimitivePolyline.get(polyId)`
    const scSingle = await readScene(buildLeakingEda({ withDocSourcePoly: false, withSingleGet: true }), undefined, { ignoreSelection: true });
    expect(scSingle.boardOutlineKind).toBe('rounded_rect');
  });

  test('6. resolveTrustedPcbCwd prioritizes cryptographically signed session cwd over stale cached project workspace', () => {
    const staleOtherWs = path.resolve(os.tmpdir(), 'stale-rk3399-ws');
    const signedSessionWs = path.resolve(os.tmpdir(), 'active-555-ws');
    const resolved = resolveTrustedPcbCwd(
      {
        resolveWorkspaceForProject: () => staleOtherWs,
        options: { workspaceDir: staleOtherWs },
      },
      { cwd: staleOtherWs },
      { authMode: 'agent_token', identity: { cwd: signedSessionWs } },
    );
    expect(resolved).toBe(signedSessionWs);
  });
});
