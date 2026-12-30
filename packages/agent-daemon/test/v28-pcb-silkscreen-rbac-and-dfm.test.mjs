import { describe, expect, test } from 'bun:test';
import { validatePcbPatchOffline } from '../dist/pcb/pcbPatch.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { runPcbDfmOnScene } from '../dist/pcb/pcbDfmService.js';
import { createDefaultRoutePolicyResolver } from '../dist/server/defaultPolicy.js';
import { ROLE_PROFILES, canonicalizeRole } from '../dist/runtime/agentIdentity.js';

const MM = 1_000_000;
const boxNm = (x1, y1, x2, y2) => ({
  minXNm: Math.round(x1 * MM),
  minYNm: Math.round(y1 * MM),
  maxXNm: Math.round(x2 * MM),
  maxYNm: Math.round(y2 * MM),
});

function makeBaseScene() {
  return {
    target: { project: 'proj_rbac', pcb: 'pcb_rbac', tab: 'tab_rbac' },
    selected: [],
    board: boxNm(0, 0, 50, 40),
    outlineId: 'out_1',
    silk: [
      { id: 's_pad_hit', owner: 'comp_R1', type: 'Attribute', layer: 3, locked: false, bounds: boxNm(9.4, 9.6, 11.2, 10.4) },
      { id: 's_overlap_a', owner: '', type: 'String', layer: 3, locked: false, bounds: boxNm(20, 20, 24, 21.2) },
      { id: 's_overlap_b', owner: '', type: 'String', layer: 3, locked: false, bounds: boxNm(21, 20.2, 25, 21.4) },
      { id: 's_out_board', owner: '', type: 'String', layer: 3, locked: false, bounds: boxNm(49.5, 39.2, 52.5, 40.5) },
      { id: 's_hole_hit', owner: '', type: 'String', layer: 3, locked: false, bounds: boxNm(34.5, 19.5, 36.5, 20.5) },
      { id: 's_bot_unmirrored', owner: '', type: 'String', layer: 4, locked: false, bounds: boxNm(15, 30, 19, 31) },
      { id: 's_body_hit', owner: '', type: 'String', layer: 3, locked: false, bounds: boxNm(29.2, 29.5, 30.8, 30.5) },
      { id: 's_locked', owner: '', type: 'String', layer: 3, locked: true, bounds: boxNm(5, 35, 8, 36) },
    ],
    parts: [
      {
        id: 'comp_R1',
        ref: 'R1',
        name: 'R0603',
        layer: 1,
        rotation: 0,
        xNm: 10 * MM,
        yNm: 10 * MM,
        fixed: false,
        frame: boxNm(9, 9.5, 11, 10.5),
        bounds: boxNm(9, 9.5, 11, 10.5),
        pins: [
          { id: 'R1_1', number: '1', net: 'VCC', layer: 1, xNm: 9.4 * MM, yNm: 10 * MM, bounds: boxNm(9.0, 9.6, 9.8, 10.4) },
          { id: 'R1_2', number: '2', net: 'GND', layer: 1, xNm: 10.6 * MM, yNm: 10 * MM, bounds: boxNm(10.2, 9.6, 11.0, 10.4) },
        ],
      },
      {
        id: 'comp_U2',
        ref: 'U2',
        name: 'SOT-23',
        layer: 1,
        rotation: 0,
        xNm: 30 * MM,
        yNm: 30 * MM,
        fixed: false,
        frame: boxNm(28.5, 28.5, 31.5, 31.5),
        bounds: boxNm(28.5, 28.5, 31.5, 31.5),
        pins: [
          { id: 'U2_1', number: '1', net: 'VCC', layer: 1, xNm: 28.6 * MM, yNm: 29 * MM, bounds: boxNm(28.3, 28.7, 28.9, 29.3) },
        ],
      },
      {
        id: 'comp_H1',
        ref: 'H1',
        name: 'MOUNT-M3',
        layer: 1,
        rotation: 0,
        xNm: 35 * MM,
        yNm: 20 * MM,
        fixed: false,
        frame: boxNm(33, 18, 37, 22),
        bounds: boxNm(33, 18, 37, 22),
        pins: [
          {
            id: 'H1_1',
            number: '1',
            net: 'GND',
            layer: 12,
            xNm: 35 * MM,
            yNm: 20 * MM,
            holeWidthNm: 3.0 * MM,
            holeHeightNm: 3.0 * MM,
            metallized: true,
            bounds: boxNm(33.2, 18.2, 36.8, 21.8),
          },
        ],
      },
    ],
    obstacles: [],
    tracks: [],
    vias: [],
  };
}

describe('v28 pcb_silkscreen RBAC, Copper Immutability, Apply/Undo & JLC-DFM Scope', () => {
  test('1. Copper-immutable silkscreenOnly validator hard-blocks ALL electrical/part ops & locked silk', () => {
    const scene = makeBaseScene();

    const badCopper = validatePcbPatchOffline(
      scene,
      {
        moveParts: [{ ref: 'R1', xMm: 12, yMm: 12 }],
        addTracks: [{ net: 'VCC', layer: 1, widthMm: 0.2, pointsMm: [[10, 10], [15, 10]] }],
        addVias: [{ net: 'GND', xMm: 15, yMm: 15, holeMm: 0.3, diameterMm: 0.6 }],
        rebuildCopper: true,
      },
      { silkscreenOnly: true },
    );
    expect(badCopper.ok).toBe(false);
    expect(badCopper.errors.some((e) => e.includes('silkscreenOnly'))).toBe(true);

    // Rejects writing silkscreen fill onto copper layer 1
    const badLayer = validatePcbPatchOffline(
      scene,
      {
        addSilkFills: [{ layer: 1, polygonsMm: [[[2, 2], [4, 2], [4, 4]]] }],
      },
      { silkscreenOnly: true },
    );
    expect(badLayer.ok).toBe(false);

    // Rejects deleting locked silkscreen primitive
    const badLocked = validatePcbPatchOffline(
      scene,
      { deleteSilkTextIds: ['s_locked'] },
      { silkscreenOnly: true },
    );
    expect(badLocked.ok).toBe(false);

    // Accepts pure silkscreen patch
    const goodSilk = validatePcbPatchOffline(
      scene,
      {
        moveDesignators: [{ ref: 'R1', xMm: 10, yMm: 12, rotationDeg: 0, fontSizeMm: 1.0, lineWidthMm: 0.15, alignMode: 5, layer: 3 }],
        addSilkTexts: [{ layer: 3, xMm: 20, yMm: 10, text: 'REV 1.0', fontSizeMm: 1.2, lineWidthMm: 0.18, reverse: true }],
        addSilkPolylines: [{ layer: 3, pointsMm: [[18, 9], [22, 9]], lineWidthMm: 0.15 }],
        addSilkFills: [{ layer: 3, polygonsMm: [[[1, 1], [2, 1], [1.5, 2]]] }],
      },
      { silkscreenOnly: true },
    );
    expect(goodSilk.ok).toBe(true);
    expect(goodSilk.summary.totalOps).toBe(4);
  });

  test('2. applyPatch executes full silkscreen primitives with Arial reverse auto-switch & lossless undo snapshots', async () => {
    const attrModCalls = [];
    const strCreateCalls = [];
    const polyCreateCalls = [];
    const fillCreateCalls = [];
    const objCreateCalls = [];

    const mockEda = {
      dmt_SelectControl: {
        getCurrentDocumentInfo: async () => ({
          documentType: 3,
          parentProjectUuid: 'proj_rbac',
          uuid: 'pcb_rbac',
          tabId: 'tab_rbac',
        }),
      },
      dmt_Pcb: {
        getCurrentPcbInfo: async () => ({
          uuid: 'pcb_rbac',
          parentProjectUuid: 'proj_rbac',
        }),
      },
      pcb_Document: {
        beginCommandGroup: async () => ({ groupId: 'grp_1' }),
        commitCommandGroup: async () => true,
        rollbackCommandGroup: async () => true,
      },
      pcb_PrimitiveComponent: {
        getAll: async () => [
          {
            getState_PrimitiveId: () => 'comp_R1',
            getState_Designator: () => 'R1',
            getState_PrimitiveLock: () => false,
            getState_X: () => 393.7,
            getState_Y: () => 393.7,
            getState_Rotation: () => 0,
            getState_Layer: () => 1,
          },
        ],
      },
      pcb_PrimitiveAttribute: {
        getAll: async () => [
          {
            getState_PrimitiveId: () => 'attr_R1_des',
            getState_ParentPrimitiveId: () => 'comp_R1',
            getState_Key: () => 'Designator',
            getState_PrimitiveLock: () => false,
            getState_X: () => 393.7,
            getState_Y: () => 433.07,
            getState_Rotation: () => 0,
            getState_FontSize: () => 45,
            getState_LineWidth: () => 6,
            getState_AlignMode: () => 3,
            getState_Mirror: () => false,
            getState_ValueVisible: () => true,
            getState_Layer: () => 3,
          },
        ],
        modify: async (id, prop) => {
          attrModCalls.push({ id, prop });
          return true;
        },
      },
      pcb_PrimitiveString: {
        create: async (...args) => {
          strCreateCalls.push(args);
          return { getState_PrimitiveId: () => `str_${strCreateCalls.length}` };
        },
      },
      pcb_MathPolygon: {
        createPolygon: (src) => ({ getSource: () => src }),
        createComplexPolygon: (src) => ({ getSource: () => src }),
      },
      pcb_PrimitivePolyline: {
        create: async (...args) => {
          polyCreateCalls.push(args);
          return { getState_PrimitiveId: () => `poly_${polyCreateCalls.length}` };
        },
      },
      pcb_PrimitiveFill: {
        create: async (...args) => {
          fillCreateCalls.push(args);
          return { getState_PrimitiveId: () => `fill_${fillCreateCalls.length}` };
        },
      },
      pcb_PrimitiveObject: {
        create: async (...args) => {
          objCreateCalls.push(args);
          return { getState_PrimitiveId: () => `obj_${objCreateCalls.length}` };
        },
      },
    };

    const res = await applyPatch(mockEda, {
      target: { project: 'proj_rbac', pcb: 'pcb_rbac', tab: 'tab_rbac' },
      patch: {
        label: 'silk-test',
        moveDesignators: [{ ref: 'R1', xMm: 10, yMm: 12, rotationDeg: 90, fontSizeMm: 0.9, lineWidthMm: 0.15, alignMode: 5, mirror: false, layer: 9 }],
        addSilkTexts: [{ layer: 3, xMm: 20, yMm: 15, text: '3V3', reverse: true, fontSizeMm: 1.0, lineWidthMm: 0.15 }],
        addSilkPolylines: [{ layer: 3, pointsMm: [[1, 1], [5, 1], [5, 4]], closed: true, lineWidthMm: 0.15 }],
        addSilkFills: [{ layer: 3, polygonsMm: [[[2, 2], [4, 2], [3, 4]]] }],
        addSilkObjects: [{
          layer: 3,
          topLeftXMm: 10,
          topLeftYMm: 30,
          widthMm: 8,
          heightMm: 8,
          dataUri: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          fileName: 'pelican.png',
        }],
      },
    });

    expect(res.ok).toBe(true);
    expect(res.movedDesignators).toBe(1);
    expect(attrModCalls[0].prop.alignMode).toBe(5);
    expect(attrModCalls[0].prop.layer).toBe(9);
    // Previous designator snapshot preserves original layer/align/fontSize for 100% lossless undo
    expect(res.previousDesignators[0].alignMode).toBe(3);
    expect(res.previousDesignators[0].layer).toBe(3);
    // Reverse text automatically switched fontFamily to Arial (arg index 4)
    expect(strCreateCalls[0][4]).toBe('Arial');
    expect(strCreateCalls[0][9]).toBe(true);
    expect(res.createdSilkTextIds).toEqual(['str_1']);
    expect(res.createdSilkPolylineIds).toEqual(['poly_1']);
    expect(res.createdSilkFillIds).toEqual(['fill_1']);
    expect(res.createdSilkObjectIds).toEqual(['obj_1']);
  });

  test('3. JLC-DFM scope="electrical" defers silkscreen; scope="silkscreen" catches ss2pad, ss2pth, ssl_w, comp_body_has_ss, overlap, double-mirror & out-of-board, while tagging footprint outline as info', () => {
    const scene = makeBaseScene();
    // Add an immutable footprint-owned silkscreen outline over R1.1 pad (must classify as info footprint_silk, NOT warn string!)
    scene.silk.push({
      id: 'fp_outline_R1',
      owner: 'comp_R1',
      type: 'Polyline',
      layer: 3,
      locked: false,
      bounds: boxNm(9.05, 9.65, 9.75, 10.35),
    });
    const liveMetadata = {
      silkTexts: [
        // EasyEDA Layer 4 natively mirrors when mirror=false; mirror=true is double-mirrored backwards in 3D!
        { id: 's_bot_unmirrored', xMm: 17, yMm: 30.5, fontSizeMm: 1.0, lineWidthMm: 0.15, text: 'BOT', layer: 4, mirror: true, visible: true, kind: 'string' },
      ],
      silkLines: [
        { id: 'sl_thin', layer: 3, lineWidthMm: 0.08, xMm: 12, yMm: 12 },
      ],
    };

    // P4 Electrical signoff: silkscreen is deferred and does NOT fail or warn
    const elecReport = runPcbDfmOnScene(scene, {
      scope: 'electrical',
      include_smt: false,
      liveMetadata,
    });
    expect(elecReport.scope).toBe('electrical');
    expect(elecReport.silkscreen_deferred).toBe(true);
    const elecSilkCheck = elecReport.pcb_checks.find((c) => c.code === 'jlc_pcb_silkscreen');
    expect(elecSilkCheck?.result).toBe('success');
    expect(elecSilkCheck?.actualValue).toContain('deferred');

    // P5 Silkscreen DFM: catches EVERY calibrated JLC-DFM & readability defect!
    const silkReport = runPcbDfmOnScene(scene, {
      scope: 'silkscreen',
      liveMetadata,
    });
    expect(silkReport.scope).toBe('silkscreen');
    expect(silkReport.verdict).toBe('fail');
    const codes = new Set(silkReport.findings.map((f) => f.code));
    expect(codes.has('jlc_pcb_silkscreen')).toBe(true);
    expect(codes.has('jlc_silk_line_width')).toBe(true);
    expect(codes.has('jlc_silk_to_hole')).toBe(true);
    expect(codes.has('silk_text_overlap')).toBe(true);
    expect(codes.has('silk_bottom_mirror')).toBe(true);
    expect(codes.has('silk_out_of_board')).toBe(true);
    expect(codes.has('comp_body_has_ss')).toBe(true);
    // Immutable footprint outline over pad is tagged `footprint_silk` with severity `info` (never misleads agent as movable text!)
    const fpFinding = silkReport.findings.find((f) => f.primitive_id === 'fp_outline_R1');
    expect(fpFinding).toBeDefined();
    expect(fpFinding?.severity).toBe('info');
    expect(fpFinding?.message).toContain('封装自带不可改丝印框线');
  });

  test('4. Daemon RBAC enforces copper-immutable isolation for pcb_silkscreen & strips silk.* from pcb_floorplan', () => {
    expect(canonicalizeRole('pcb_silkscreen')).toBe('pcb_silkscreen');
    expect(ROLE_PROFILES.pcb_silkscreen.stage).toBe('P5');

    const mockSpecs = {
      'silk.auto_designators': { kind: 'patch' },
      'silk.draw_svg': { kind: 'patch' },
      'silk.preview': { kind: 'analyze' },
      'route.rust_3d': { kind: 'patch' },
      'pour.gnd_plane': { kind: 'patch' },
      'cli.open_or_switch_pcb': { kind: 'cli_script' },
      'cli.import_changes': { kind: 'cli_script' },
    };

    const { resolveToolsRunAllowedRoles, resolveDefaultRoutePolicy } = createDefaultRoutePolicyResolver({
      blockFirst: { getToolSpec: (id) => mockSpecs[id] ?? null },
      PUBLIC_READ_ONLY_HEALTH_ENDPOINTS: new Set(['/health']),
      PCB_GATE_STATUS_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_CONSTRAINTS_READ_ROLES: ['pcb_floorplan', 'pcb_review', 'pcb_silkscreen', 'general'],
      PCB_GATE_ACTION_POLICIES: {},
      AUTHENTICATED_GET_ROUTES: new Set(),
      READ_ONLY_POST_ROUTES: new Set(),
      KNOWLEDGE_MODULE_RESERVED_PATHS: new Set(),
      KNOWLEDGE_LESSON_RESERVED_PATHS: new Set(),
    });

    // silk.* strictly owned by pcb_silkscreen + general (NOT pcb_floorplan, NOT pcb_review)
    expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'silk.draw_svg', apply: true })).toEqual(['pcb_silkscreen', 'general']);
    expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'silk.auto_designators', apply: true })).toEqual(['pcb_silkscreen', 'general']);

    // Copper routing & cli_script strictly forbidden for pcb_silkscreen
    expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'route.rust_3d', apply: true })).not.toContain('pcb_silkscreen');
    expect(resolveToolsRunAllowedRoles({ mode: 'cli_script', script: 'return 1;' })).not.toContain('pcb_silkscreen');
    expect(resolveToolsRunAllowedRoles({ mode: 'sandbox', script: 'return {};' })).not.toContain('pcb_silkscreen');
    expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'cli.import_changes' })).not.toContain('pcb_silkscreen');
    // Read-only tab switch IS allowed for pcb_silkscreen
    expect(resolveToolsRunAllowedRoles({ mode: 'tool', tool_id: 'cli.open_or_switch_pcb' })).toContain('pcb_silkscreen');

    // /api/eda/pcb/patch: only screenshot / list_undo / undo allowed for pcb_silkscreen
    const q = new URLSearchParams();
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/patch', { action: 'screenshot' }, q).allowedRoles).toContain('pcb_silkscreen');
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/patch', { action: 'undo' }, q).allowedRoles).toContain('pcb_silkscreen');
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/patch', { action: 'apply' }, q).allowedRoles).not.toContain('pcb_silkscreen');
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/patch', { action: 'export' }, q).allowedRoles).not.toContain('pcb_silkscreen');

    // /api/eda/pcb/dfm: ONLY scope='silkscreen' without external launcher allowed for pcb_silkscreen
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/dfm', { scope: 'silkscreen' }, q).allowedRoles).toContain('pcb_silkscreen');
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/dfm', { scope: 'electrical' }, q).allowedRoles).not.toContain('pcb_silkscreen');
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/dfm', { scope: 'silkscreen', open_in_external_dfm: 'jlc' }, q).allowedRoles).not.toContain('pcb_silkscreen');

    // /api/eda/pcb/simulate strictly blocked for pcb_silkscreen
    expect(resolveDefaultRoutePolicy('POST', '/api/eda/pcb/simulate', {}, q).allowedRoles).not.toContain('pcb_silkscreen');
  });
});
