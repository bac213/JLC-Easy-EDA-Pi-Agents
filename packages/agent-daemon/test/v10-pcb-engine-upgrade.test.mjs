import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBlockFirstService } from '../dist/pcb/blockFirstService.js';
import { createPcbPatchService } from '../dist/pcb/pcbPatchService.js';
import {
  resolveNetRoutingRule,
  upsertPcbConstraints,
  removePcbConstraints,
} from '../dist/pcb/localStageService.js';
import { buildMicroSampleForModule, isAutoBottomFlipEligible } from '../dist/pcb/microLayoutPlacer.js';
import { flipBlockSmdToLayer, runBlockPreviewRoute } from '../dist/pcb/blockSynthesizer.js';
import { applyPatch } from '../dist/pcb/pcbApplyPatch.js';
import { pose } from '../dist/pcb/pose.js';
import { renderLocalBlockColorPng, renderMacroPackColorPng } from '../dist/pcb/blockVisualRenderer.js';
import {
  computeObbPairCollisionMtvMm,
  validatePcbPatchOffline,
} from '../dist/pcb/pcbPatch.js';
import {
  buildModuleBlockVariantFromPoses,
  checkNonRectInsideBoard,
  computeNonRectPairOverlapMtv,
  transformBlockVariant,
} from '../dist/pcb/moduleBlock.js';
import {
  readScene,
  resolveDefaultGndPourLayers,
  resolveDefaultRoutingLayers,
} from '../dist/pcb/scene.js';
import { startDaemon } from '../dist/server.js';
import { drainAndShutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function mm(v) {
  return Math.round(v * 1e6);
}

function boxMm(cx, cy, w, h) {
  return {
    minXNm: mm(cx - w / 2),
    minYNm: mm(cy - h / 2),
    maxXNm: mm(cx + w / 2),
    maxYNm: mm(cy + h / 2),
  };
}

/**
 * Build a realistic Type-C power-input scene (`T1-power`) matching real EasyEDA Pro data:
 * - Real 16-char hex component IDs (`id !== ref`!)
 * - `J1` Type-C receptacle with 12 SMD pins + 4 PTH shell tabs + 2 NPTH positioning holes (`holes[]`)
 * - `F1` 1206 fuse, `D1` SMB TVS diode, `R1`/`R2` 0402 CC resistors, `C1` 0805 + `C2`/`C3` 0402 caps
 */
function makeRealisticTypeCPowerScene() {
  const j1Pins = [
    { num: 'A1B12', net: 'GND', x: -3.2, y: 2.8, w: 0.6, h: 1.15, layer: 1 },
    { num: 'A4B9', net: 'VBUS_IN', x: -2.4, y: 2.8, w: 0.55, h: 1.15, layer: 1 },
    { num: 'B8', net: '', x: -1.75, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'A5', net: 'CC1', x: -1.25, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'B7', net: '', x: -0.75, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'A6', net: '', x: -0.25, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'A7', net: '', x: 0.25, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'B6', net: '', x: 0.75, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'A8', net: '', x: 1.25, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'B5', net: 'CC2', x: 1.75, y: 2.8, w: 0.32, h: 1.15, layer: 1 },
    { num: 'B4A9', net: 'VBUS_IN', x: 2.4, y: 2.8, w: 0.55, h: 1.15, layer: 1 },
    { num: 'B1A12', net: 'GND', x: 3.2, y: 2.8, w: 0.6, h: 1.15, layer: 1 },
    // 4 PTH shield tabs
    { num: '13A', net: 'GND', x: -4.3, y: 2.6, w: 1.0, h: 1.8, layer: 12, holeW: 0.6, holeH: 1.2 },
    { num: '14A', net: 'GND', x: 4.3, y: 2.6, w: 1.0, h: 1.8, layer: 12, holeW: 0.6, holeH: 1.2 },
    { num: '13B', net: 'GND', x: -4.3, y: -1.6, w: 1.0, h: 1.8, layer: 12, holeW: 0.6, holeH: 1.2 },
    { num: '14B', net: 'GND', x: 4.3, y: -1.6, w: 1.0, h: 1.8, layer: 12, holeW: 0.6, holeH: 1.2 },
  ];

  const make2Pin = (id, ref, name, cx, cy, w, h, padOffX, padW, padH, net1, net2) => ({
    id,
    ref,
    name,
    layer: 1,
    xNm: mm(cx),
    yNm: mm(cy),
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    frame: boxMm(cx, cy, w, h),
    bounds: boxMm(cx, cy, w, h),
    pins: [
      {
        id: `${id}_p1`,
        number: '1',
        net: net1,
        layer: 1,
        xNm: mm(cx - padOffX),
        yNm: mm(cy),
        bounds: boxMm(cx - padOffX, cy, padW, padH),
      },
      {
        id: `${id}_p2`,
        number: '2',
        net: net2,
        layer: 1,
        xNm: mm(cx + padOffX),
        yNm: mm(cy),
        bounds: boxMm(cx + padOffX, cy, padW, padH),
      },
    ],
  });

  const j1 = {
    id: 'cec47ad8aa0071d1',
    ref: 'J1',
    name: 'TYPE-C-16P',
    layer: 1,
    xNm: mm(20),
    yNm: mm(15),
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    frame: boxMm(20, 15, 9.6, 7.6),
    bounds: boxMm(20, 15, 9.6, 7.6),
    pins: j1Pins.map((p, idx) => ({
      id: `cec47ad8_p${idx}`,
      number: p.num,
      net: p.net,
      layer: p.layer,
      xNm: mm(20 + p.x),
      yNm: mm(15 + p.y),
      bounds: boxMm(20 + p.x, 15 + p.y, p.w, p.h),
      ...(p.holeW ? { holeWidthNm: mm(p.holeW), holeHeightNm: mm(p.holeH), metallized: true } : {}),
    })),
    // Two real NPTH positioning pegs under Type-C body (leaving clean under-body corridor between pins & pegs!)
    holes: [
      { id: 'j1_npth_l', layer: 12, kind: 'npth', bounds: boxMm(20 - 2.89, 15 + 1.5, 0.7, 0.7) },
      { id: 'j1_npth_r', layer: 12, kind: 'npth', bounds: boxMm(20 + 2.89, 15 + 1.5, 0.7, 0.7) },
    ],
  };

  return {
    target: { project: 'proj-v10', pcb: 'pcb-v10', tab: 'tab-v10' },
    outlineId: 'outline-v10',
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(60), maxYNm: mm(40) },
    boardOutlineKind: 'rect',
    boardPolygon: [
      { xNm: 0, yNm: 0 },
      { xNm: mm(60), yNm: 0 },
      { xNm: mm(60), yNm: mm(40) },
      { xNm: 0, yNm: mm(40) },
    ],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    selected: [],
    obstacles: [],
    silk: [],
    parts: [
      j1,
      make2Pin('a1b2c3d400000002', 'F1', '500mA', 35, 25, 3.6, 1.8, 1.4, 0.9, 1.6, 'VBUS_IN', 'VBUS_5V'),
      make2Pin('a1b2c3d400000003', 'D1', 'SMBJ5.0A', 42, 25, 5.2, 3.6, 2.0, 1.3, 2.2, 'VBUS_5V', 'GND'),
      make2Pin('a1b2c3d400000004', 'R1', '5.1k', 32, 30, 1.6, 0.9, 0.5, 0.55, 0.65, 'CC1', 'GND'),
      make2Pin('a1b2c3d400000005', 'R2', '5.1k', 35, 30, 1.6, 0.9, 0.5, 0.55, 0.65, 'CC2', 'GND'),
      make2Pin('a1b2c3d400000006', 'C1', '10uF', 40, 32, 2.8, 1.6, 0.95, 0.85, 1.3, 'VBUS_5V', 'GND'),
      make2Pin('a1b2c3d400000007', 'C2', '100nF', 44, 32, 1.6, 0.9, 0.5, 0.55, 0.65, 'VBUS_5V', 'GND'),
      make2Pin('a1b2c3d400000008', 'C3', '100nF', 47, 32, 1.6, 0.9, 0.5, 0.55, 0.65, 'VBUS_5V', 'GND'),
      // External load part on VBUS_5V so VBUS_5V becomes a real external module port!
      make2Pin('a1b2c3d400000099', 'U1', 'NE555', 52, 10, 6.0, 5.0, 2.5, 0.8, 0.6, 'VBUS_5V', 'GND'),
    ],
  };
}

test('1. scene.ts: Type-C footprint NPTH holes & Layer 11 lines are captured into body.holes[] without falsely locking J1', async () => {
  const projUuid = 'proj-typec-1';
  const pcbUuid = 'pcb-typec-1';
  const tabId = 'tab-typec-1';
  const j1Id = 'cec47ad8aa0071d1';
  const h1Id = 'locked_comp_0001';

  const items = [
    { primitiveId: 'outline_1', type: 'Polyline', layerId: 11, net: '', locked: false, bbox: { left: 0, bottom: 0, right: 2000, top: 1500 } },
    { primitiveId: j1Id, type: 'Component', layerId: 1, net: '', locked: false, bbox: { left: 620, bottom: 450, right: 980, top: 750 } },
    { primitiveId: `${j1Id}pad_vbus`, componentId: j1Id, type: 'ComponentPad', layerId: 1, net: 'VBUS_IN', locked: false, bbox: { left: 689, bottom: 687, right: 711, top: 733 } },
    { primitiveId: `${j1Id}pad_shell`, componentId: j1Id, type: 'ComponentPad', layerId: 12, net: 'GND', locked: false, bbox: { left: 615, bottom: 655, right: 655, top: 725 } },
    // Footprint-internal NPTH positioning pegs (Layer 12 non-ComponentPad, unlocked) + Layer 11 edge line!
    { primitiveId: `${j1Id}npth_1`, componentId: j1Id, type: 'Region', layerId: 12, net: '', locked: false, bbox: { left: 676, bottom: 646, right: 704, top: 674 } },
    { primitiveId: `${j1Id}npth_2`, componentId: j1Id, type: 'Region', layerId: 12, net: '', locked: false, bbox: { left: 896, bottom: 646, right: 924, top: 674 } },
    { primitiveId: `${j1Id}edge_line`, componentId: j1Id, type: 'Line', layerId: 11, net: '', locked: false, bbox: { left: 620, bottom: 450, right: 980, top: 452 } },
    // Genuinely locked component
    { primitiveId: h1Id, type: 'Component', layerId: 1, net: '', locked: true, bbox: { left: 140, bottom: 140, right: 260, top: 260 } },
    { primitiveId: `${h1Id}pad_1`, componentId: h1Id, type: 'ComponentPad', layerId: 12, net: 'GND', locked: true, bbox: { left: 160, bottom: 160, right: 240, top: 240 } },
  ];

  const docSource = [
    `${JSON.stringify({ type: 'DOCHEAD' })}||${JSON.stringify({ uuid: pcbUuid, docType: 'PCB' })}|`,
    `${JSON.stringify({ type: 'COMPONENT', id: j1Id })}||${JSON.stringify({
      groupId: 0,
      partitionId: '',
      locked: false,
      attrs: { 'Group ID': '', 'Reuse Block': '', DeviceName: JSON.stringify({ name: 'TYPE-C-16P' }) },
    })}|`,
    `${JSON.stringify({ type: 'COMPONENT', id: h1Id })}||${JSON.stringify({
      groupId: 0,
      partitionId: '',
      locked: true,
      attrs: { 'Group ID': '', 'Reuse Block': '', DeviceName: JSON.stringify({ name: 'M3_HOLE' }) },
    })}|`,
  ].join('\n');

  const fakeEda = {
    dmt_SelectControl: {
      async getCurrentDocumentInfo() {
        return { documentType: 3, parentProjectUuid: projUuid, uuid: pcbUuid, tabId };
      },
    },
    dmt_Pcb: {
      async getCurrentPcbInfo() {
        return { uuid: pcbUuid, parentProjectUuid: projUuid };
      },
    },
    pcb_SelectControl: {
      async getAllSelectedPrimitives_PrimitiveId() {
        return [];
      },
    },
    sys_FileManager: {
      async getDocumentSource() {
        return docSource;
      },
    },
    pcb_Primitive: {
      async findPrimitives() {
        return { total: items.length, items, hasMore: false, nextCursor: undefined };
      },
    },
    pcb_PrimitivePolyline: {
      async getAll() {
        return [
          {
            getState_PrimitiveId: () => 'outline_1',
            getState_LineWidth: () => 0,
            getState_Polygon: () => ({ getSource: () => ['R', 0, 1500, 2000, 1500, 0, 0] }),
          },
        ];
      },
    },
    pcb_PrimitiveComponent: {
      async getAll() {
        return [
          {
            getState_PrimitiveId: () => j1Id,
            getState_Designator: () => 'J1',
            getState_Name: () => 'TYPE-C-16P',
            getState_Layer: () => 1,
            getState_Rotation: () => 0,
            getState_X: () => 800,
            getState_Y: () => 600,
            getState_PrimitiveLock: () => false,
            getState_AddIntoBom: () => true,
            getState_Pads: () => [
              { primitiveId: 'pad_vbus', padNumber: 'A4B9', net: 'VBUS_IN' },
              { primitiveId: 'pad_shell', padNumber: '13', net: 'GND' },
            ],
            async getAllPins() {
              return [
                {
                  getState_PrimitiveId: () => 'pad_shell',
                  getState_Hole: () => ({ width: 24, height: 47 }),
                  getState_Metallization: () => true,
                },
              ];
            },
          },
          {
            getState_PrimitiveId: () => h1Id,
            getState_Designator: () => 'H1',
            getState_Name: () => 'M3_HOLE',
            getState_Layer: () => 1,
            getState_Rotation: () => 0,
            getState_X: () => 200,
            getState_Y: () => 200,
            getState_PrimitiveLock: () => true,
            getState_AddIntoBom: () => true,
            getState_Pads: () => [{ primitiveId: 'pad_1', padNumber: '1', net: 'GND' }],
          },
        ];
      },
    },
    pcb_Layer: {
      async getAllLayers() {
        return [
          { id: 1, name: 'TopLayer', type: 'SIGNAL', layerStatus: 1 },
          { id: 2, name: 'BottomLayer', type: 'SIGNAL', layerStatus: 1 },
        ];
      },
    },
  };

  const scene = await readScene(fakeEda, undefined, { ignoreSelection: true });
  const j1 = scene.parts.find((p) => p.ref === 'J1');
  const h1 = scene.parts.find((p) => p.ref === 'H1');
  assert.ok(j1, 'J1 must be captured');
  assert.equal(j1.fixed, false, 'Type-C J1 MUST NOT be falsely locked by footprint NPTH holes or Layer 11 lines!');
  assert.equal(j1.fixedReason, undefined);
  assert.ok(Array.isArray(j1.holes) && j1.holes.length === 2, `Expected 2 NPTH holes on J1, got ${j1.holes?.length}`);
  assert.equal(j1.holes[0].kind, 'npth');
  const shellPin = j1.pins.find((p) => p.number === '13');
  assert.ok(shellPin?.holeWidthNm && shellPin.holeWidthNm > 500_000, 'PTH pad drill hole width must be preserved in nm');
  assert.equal(shellPin?.metallized, true);

  assert.ok(h1, 'H1 must be captured');
  assert.equal(h1.fixed, true, 'Explicitly locked H1 must remain fixed=true');
  assert.equal(h1.fixedReason, 'primitive_lock');
});

test('1b. scene.ts & pcbPatch.ts: WSON/QFN footprint thermal vias (e.g. U5 LP38798) and embedded copper do NOT falsely lock the component', async () => {
  const { validatePcbPatchOffline } = await import('../dist/pcb/pcbPatch.js');
  const projUuid = 'proj-wson-u5';
  const pcbUuid = 'pcb-wson-u5';
  const tabId = 'tab-wson-u5';
  const u5Id = '2995836675ac35fe';
  const antId = 'esp32_ant_000001';
  const childLockId = 'child_lock_00001';

  const items = [
    { primitiveId: 'outline_1', type: 'Polyline', layerId: 11, net: '', locked: false, bbox: { left: 0, bottom: 0, right: 3000, top: 2000 } },
    // U5: LP38798 WSON-12 with EP thermal pad + 4 built-in footprint thermal vias (e20..e23, unlocked, GND)
    { primitiveId: u5Id, type: 'Component', layerId: 1, net: '', locked: false, bbox: { left: 1000, bottom: 800, right: 1160, top: 960 } },
    { primitiveId: `${u5Id}e19`, componentId: u5Id, type: 'ComponentPad', layerId: 1, net: 'GND', locked: false, bbox: { left: 1030, bottom: 830, right: 1130, top: 930 } },
    { primitiveId: `${u5Id}e20`, componentId: u5Id, type: 'Via', layerId: 12, net: 'GND', locked: false, bbox: { left: 1050, bottom: 850, right: 1070, top: 870 } },
    { primitiveId: `${u5Id}e21`, componentId: u5Id, type: 'Via', layerId: 12, net: 'GND', locked: false, bbox: { left: 1090, bottom: 850, right: 1110, top: 870 } },
    { primitiveId: `${u5Id}e22`, componentId: u5Id, type: 'Via', layerId: 12, net: 'GND', locked: false, bbox: { left: 1050, bottom: 890, right: 1070, top: 910 } },
    { primitiveId: `${u5Id}e23`, componentId: u5Id, type: 'Via', layerId: 12, net: 'GND', locked: false, bbox: { left: 1090, bottom: 890, right: 1110, top: 910 } },
    // Module with footprint-embedded Layer 1 PCB antenna copper
    { primitiveId: antId, type: 'Component', layerId: 1, net: '', locked: false, bbox: { left: 1500, bottom: 800, right: 1800, top: 1100 } },
    { primitiveId: `${antId}p1`, componentId: antId, type: 'ComponentPad', layerId: 1, net: 'GND', locked: false, bbox: { left: 1510, bottom: 810, right: 1550, top: 850 } },
    { primitiveId: `${antId}ant`, componentId: antId, type: 'Polyline', layerId: 1, net: 'RF_ANT', locked: false, bbox: { left: 1520, bottom: 1020, right: 1780, top: 1080 } },
    // Component with an explicitly locked child primitive -> MUST remain fixed with child_lock
    { primitiveId: childLockId, type: 'Component', layerId: 1, net: '', locked: false, bbox: { left: 400, bottom: 400, right: 500, top: 500 } },
    { primitiveId: `${childLockId}p1`, componentId: childLockId, type: 'ComponentPad', layerId: 1, net: 'VDD', locked: true, bbox: { left: 420, bottom: 420, right: 480, top: 480 } },
  ];

  const docSource = [
    `${JSON.stringify({ type: 'DOCHEAD' })}||${JSON.stringify({ uuid: pcbUuid, docType: 'PCB' })}|`,
    ...[u5Id, antId, childLockId].map((cid) =>
      `${JSON.stringify({ type: 'COMPONENT', id: cid })}||${JSON.stringify({
        groupId: 0,
        partitionId: '',
        locked: false,
        attrs: { 'Group ID': '', 'Reuse Block': '', DeviceName: JSON.stringify({ name: cid }) },
      })}|`,
    ),
  ].join('\n');

  const fakeEda = {
    dmt_SelectControl: { async getCurrentDocumentInfo() { return { documentType: 3, parentProjectUuid: projUuid, uuid: pcbUuid, tabId }; } },
    dmt_Pcb: { async getCurrentPcbInfo() { return { uuid: pcbUuid, parentProjectUuid: projUuid }; } },
    pcb_SelectControl: { async getAllSelectedPrimitives_PrimitiveId() { return []; } },
    sys_FileManager: { async getDocumentSource() { return docSource; } },
    pcb_Primitive: { async findPrimitives() { return { total: items.length, items, hasMore: false, nextCursor: undefined }; } },
    pcb_PrimitivePolyline: {
      async getAll() {
        return [{ getState_PrimitiveId: () => 'outline_1', getState_LineWidth: () => 0, getState_Polygon: () => ({ getSource: () => ['R', 0, 2000, 3000, 2000, 0, 0] }) }];
      },
    },
    pcb_PrimitiveComponent: {
      async getAll() {
        return [
          {
            getState_PrimitiveId: () => u5Id,
            getState_Designator: () => 'U5',
            getState_Name: () => 'LP38798SDX-ADJ',
            getState_Layer: () => 1,
            getState_Rotation: () => 0,
            getState_X: () => 1080,
            getState_Y: () => 880,
            getState_PrimitiveLock: () => false,
            getState_AddIntoBom: () => true,
            getState_Pads: () => [
              { primitiveId: 'e19', padNumber: '13', net: 'GND' },
              { primitiveId: 'e20', padNumber: 'e20', net: 'GND' },
              { primitiveId: 'e21', padNumber: 'e21', net: 'GND' },
              { primitiveId: 'e22', padNumber: 'e22', net: 'GND' },
              { primitiveId: 'e23', padNumber: 'e23', net: 'GND' },
            ],
          },
          {
            getState_PrimitiveId: () => antId,
            getState_Designator: () => 'U7',
            getState_Name: () => 'ESP32-S3-WROOM',
            getState_Layer: () => 1,
            getState_Rotation: () => 0,
            getState_X: () => 1650,
            getState_Y: () => 950,
            getState_PrimitiveLock: () => false,
            getState_AddIntoBom: () => true,
            getState_Pads: () => [{ primitiveId: 'p1', padNumber: '1', net: 'GND' }],
          },
          {
            getState_PrimitiveId: () => childLockId,
            getState_Designator: () => 'U9',
            getState_Name: () => 'LOCKED_CHILD',
            getState_Layer: () => 1,
            getState_Rotation: () => 0,
            getState_X: () => 450,
            getState_Y: () => 450,
            getState_PrimitiveLock: () => false,
            getState_AddIntoBom: () => true,
            getState_Pads: () => [{ primitiveId: 'p1', padNumber: '1', net: 'VDD' }],
          },
        ];
      },
    },
    pcb_Layer: {
      async getAllLayers() {
        return [{ id: 1, name: 'TopLayer', type: 'SIGNAL', layerStatus: 1 }, { id: 2, name: 'BottomLayer', type: 'SIGNAL', layerStatus: 1 }];
      },
    },
  };

  const scene = await readScene(fakeEda, undefined, { ignoreSelection: true });
  const u5 = scene.parts.find((p) => p.ref === 'U5');
  const u7 = scene.parts.find((p) => p.ref === 'U7');
  const u9 = scene.parts.find((p) => p.ref === 'U9');

  assert.ok(u5, 'U5 must be captured');
  assert.equal(u5.fixed, false, 'WSON-12 U5 with built-in EP thermal vias MUST NOT be falsely locked!');
  assert.equal(u5.fixedReason, undefined);
  assert.equal(u5.holes?.filter((h) => h.kind === 'via').length, 4, 'All 4 footprint thermal vias must be captured in holes[]');
  assert.equal(u5.holes?.[0]?.net, 'GND', 'Footprint thermal via net must be preserved');

  assert.ok(u7, 'U7 must be captured');
  assert.equal(u7.fixed, false, 'Module U7 with embedded Layer 1 antenna copper MUST NOT be falsely locked!');
  assert.equal(u7.holes?.filter((h) => h.kind === 'copper' && h.layer === 1 && h.net === 'RF_ANT').length, 1);

  assert.ok(u9, 'U9 must be captured');
  assert.equal(u9.fixed, true, 'Component with explicitly locked child pad must stay fixed=true');
  assert.equal(u9.fixedReason, 'child_lock');

  // validatePcbPatchOffline must allow moving U5 and U7 cleanly
  const okMove = validatePcbPatchOffline(scene, {
    moveParts: [
      { ref: 'U5', xMm: 22, yMm: 22, rotationDeg: 90, layer: 1 },
      { ref: 'U7', xMm: 55, yMm: 25, rotationDeg: 0, layer: 1 },
    ],
  });
  assert.equal(okMove.ok, true, `Moving U5 and U7 should pass offline patch validation: ${okMove.errors.join('; ')}`);

  // Explicitly child-locked U9 must still be rejected with the exact child_lock reason (never mislabeled)
  const blockedU9 = validatePcbPatchOffline(scene, {
    moveParts: [{ ref: 'U9', xMm: 18, yMm: 18 }],
  });
  assert.equal(blockedU9.ok, false);
  assert.match(blockedU9.errors[0], /封装子图元 PrimitiveLock/);
});

test('2. net_rules persistence, wildcard priority & pcb_floorplan RBAC isolation', async () => {
  const tmpWs = makeTmpDir('v10-netrules-');
  const tmpPi = makeTmpDir('v10-pi-');
  try {
    upsertPcbConstraints(tmpWs, {
      net_rules: [
        { net: 'VBUS*', width_mm: 0.5, clearance_mm: 0.2, source: 'agent', reason: '5V bus' },
        { net: 'VBUS_IN', width_mm: 0.6, clearance_mm: 0.22, source: 'human', reason: 'Human override' },
        { net: 'USB_D*', width_mm: 0.22, impedance_ohm: 90, diff_gap_mm: 0.15, source: 'agent' },
      ],
    });

    const saved = upsertPcbConstraints(tmpWs, {}).constraints;
    assert.equal(saved.net_rules.length, 3);

    // Exact match beats prefix wildcard
    const rExact = resolveNetRoutingRule('VBUS_IN', { constraints: saved });
    assert.equal(rExact.widthMm, 0.6);
    assert.equal(rExact.clearanceMm, 0.22);
    assert.equal(rExact.source, 'net_rule');

    // Wildcard prefix match
    const rGlob = resolveNetRoutingRule('VBUS_5V', { constraints: saved });
    assert.equal(rGlob.widthMm, 0.5);
    assert.equal(rGlob.clearanceMm, 0.2);

    // Call-level override beats persisted rule
    const rOv = resolveNetRoutingRule('VBUS_IN', {
      constraints: saved,
      overrideWidthsMm: { 'VBUS*': 0.45 },
    });
    assert.equal(rOv.widthMm, 0.45);
    assert.equal(rOv.source, 'override');

    // Smart power default (0.30 mm) vs general signal default (0.15 mm)
    const rPwrDef = resolveNetRoutingRule('+3V3', { constraints: saved });
    assert.equal(rPwrDef.widthMm, 0.3);
    assert.equal(rPwrDef.source, 'power_default');
    const rSigDef = resolveNetRoutingRule('CC1', { constraints: saved });
    assert.equal(rSigDef.widthMm, 0.15);
    assert.equal(rSigDef.source, 'default');

    // Remove non-human net rule
    const afterRm = removePcbConstraints(tmpWs, { net_rules: ['USB_D*'] }).constraints;
    assert.equal(afterRm.net_rules.length, 2);

    // Verify HTTP RBAC: pcb_floorplan can upsert net_rules ONLY, blocked on locked_refs and source=human net_rules
    const prevPort = process.env.EDA_PORT;
    process.env.EDA_PORT = '0';
    const srv = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      strictAgentIdentity: true,
      autoOpenBrowser: false,
    });
    try {
      const regRes = await fetch(`http://127.0.0.1:${srv.port}/api/agent/identity/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-eda-control-secret': srv.controlSecret },
        body: JSON.stringify({ sessionId: 'sess-fp-v10', role: 'pcb_floorplan' }),
      });
      const fp = await regRes.json();
      assert.equal(regRes.status, 200);
      const post = async (urlPath, body) => {
        const res = await fetch(`http://127.0.0.1:${srv.port}${urlPath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-eda-identity-token': fp.identityToken },
          body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json() };
      };

      const okNetRule = await post('/api/eda/pcb/constraints', {
        cwd: tmpWs,
        action: 'upsert',
        net_rules: [{ net: 'CC*', width_mm: 0.18, source: 'agent', reason: 'CC pull-down' }],
      });
      assert.equal(okNetRule.status, 200, `pcb_floorplan net_rules upsert failed: ${JSON.stringify(okNetRule.data)}`);
      assert.ok(okNetRule.data.constraints.net_rules.some((r) => r.net === 'CC*'));

      // Human-authored net_rule MUST be protected (403)
      const blockedHumanRule = await post('/api/eda/pcb/constraints', {
        cwd: tmpWs,
        action: 'upsert',
        net_rules: [{ net: 'VBUS_IN', width_mm: 0.2, source: 'agent' }],
      });
      assert.equal(blockedHumanRule.status, 403);
      assert.equal(blockedHumanRule.data.code, 'human_net_rule_protected');

      // pcb_floorplan MUST still be 403-blocked from modifying locked_refs
      const blockedLock = await post('/api/eda/pcb/constraints', {
        cwd: tmpWs,
        action: 'upsert',
        locked_refs: [{ ref: 'J1', reason: 'forbidden' }],
      });
      assert.equal(blockedLock.status, 403);
      assert.equal(blockedLock.data.code, 'role_forbidden');
    } finally {
      await srv.close();
      if (prevPort === undefined) delete process.env.EDA_PORT;
      else process.env.EDA_PORT = prevPort;
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test('3. Generic Micro + Micro-Judge + Rust ROUTE3D sandbox preview + CAM PNG on realistic J1 Type-C module (id !== ref)', async () => {
  const tmpWs = makeTmpDir('v10-typec-');
  try {
    const scene = makeRealisticTypeCPowerScene();
    const refs = ['J1', 'F1', 'D1', 'R1', 'R2', 'C1', 'C2', 'C3'];

    // Verify buildMicroSampleForModule captures ALL 7 movable parts (even non-U* J1 & 2-hop D1/C1..C3!)
    const sample = buildMicroSampleForModule(scene, { anchorRef: 'J1', refs });
    assert.ok(sample, 'buildMicroSampleForModule must succeed for J1 Type-C module');
    assert.equal(sample.anchor.ref, 'J1');
    assert.equal(sample.nMov, 7, `Expected all 7 movable parts (F1,D1,R1,R2,C1,C2,C3), got ${sample.nMov}`);
    assert.equal(sample.isModuleScope, true);

    const patchService = createPcbPatchService({ bridge: {} });
    const svc = createBlockFirstService({ bridge: {}, patchService });

    const built = await svc.buildBlock({
      block_id: 'T1-power',
      refs,
      anchor_ref: 'J1',
      strategy: 'block.ic_star_micro',
      edge_preference: 'W',
      domain: 'power',
      params: {
        net_widths_mm: { 'VBUS*': 0.5, 'CC*': 0.18 },
        net_clearances_mm: { 'VBUS*': 0.18 },
      },
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });

    assert.equal(built.ok, true);
    assert.equal(
      built.block.micro_status,
      'neural_winner',
      `Micro v4.0 MUST win on real J1 Type-C module (fallback=${built.block.micro_fallback_reason})`,
    );
    assert.equal(built.block.active_variant_id, 'v_micro_best');
    assert.equal(built.block.active_variant.intra_block_collisions, 0);
    assert.equal(
      typeof built.block.active_variant.judge_score,
      'number',
      'Micro-Judge v3.1 MUST return a numeric judge_score',
    );
    assert.ok(built.block.active_variant.preview_route, 'Sandbox preview_route MUST be attached');
    assert.ok(
      built.block.active_variant.preview_route.routed_conns > 0,
      `Expected preview_route to route module connections, got ${JSON.stringify(built.block.active_variant.preview_route)}`,
    );
    assert.equal(built.block.active_variant.preview_route.net_widths_mm.VBUS_IN, 0.5);
    assert.equal(built.block.active_variant.preview_route.net_widths_mm.VBUS_5V, 0.5);
    assert.equal(built.block.active_variant.preview_route.net_widths_mm.CC1, 0.18);
    assert.ok(built.preview_png_base64 && built.preview_png_base64.length > 500, 'CAM preview PNG must be generated');
    const pngBuf = Buffer.from(built.preview_png_base64, 'base64');
    assert.equal(pngBuf[0], 0x89);
    assert.equal(pngBuf[1], 0x50);
    assert.equal(pngBuf[2], 0x4e);
    assert.equal(pngBuf[3], 0x47);

    // UX Fix A: `nudges` MUST preserve untouched components' local coordinates (zero origin drift!)
    const storedBefore = svc.getBlock(tmpWs, 'T1-power');
    const activeBefore = storedBefore.variants.find((v) => v.variantId === storedBefore.activeVariantId);
    const j1Before = activeBefore.partsRel.find((p) => p.ref === 'J1');
    const c3Before = activeBefore.partsRel.find((p) => p.ref === 'C3');

    await svc.buildBlock({
      block_id: 'T1-power',
      nudges: [{ ref: 'C3', dxMm: 1.5, dyMm: 0.5 }],
      auto_polish: false,
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });
    const storedAfter = svc.getBlock(tmpWs, 'T1-power');
    const activeAfter = storedAfter.variants.find((v) => v.variantId === storedAfter.activeVariantId);
    const j1After = activeAfter.partsRel.find((p) => p.ref === 'J1');
    const c3After = activeAfter.partsRel.find((p) => p.ref === 'C3');
    assert.equal(j1After.xMm, j1Before.xMm, 'Untouched J1 X MUST NOT drift during nudges');
    assert.equal(j1After.yMm, j1Before.yMm, 'Untouched J1 Y MUST NOT drift during nudges');
    assert.ok(Math.abs(c3After.xMm - (c3Before.xMm + 1.5)) < 1e-3, 'Nudged C3 X must move by exact dxMm');
    assert.ok(Math.abs(c3After.yMm - (c3Before.yMm + 0.5)) < 1e-3, 'Nudged C3 Y must move by exact dyMm');

    // UX Fix B: Rebuilding with BOTH `strategy` AND `select_variant` MUST activate `select_variant`!
    const rebuiltAlt = await svc.buildBlock({
      block_id: 'T1-power',
      refs,
      anchor_ref: 'J1',
      strategy: 'block.ic_star_micro',
      select_variant: 'v_alt_1',
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });
    assert.equal(rebuiltAlt.block.active_variant_id, 'v_alt_1');

    // UX Fix C: `ephemeral_script` custom `ports` MUST be preserved + under-body VBUS_IN bridge routes cleanly with 0 vias!
    const scriptRes = await svc.buildBlock({
      block_id: 'T1-script',
      refs: ['J1', 'F1', 'D1', 'R1', 'R2', 'C2'],
      anchor_ref: 'J1',
      script: `
        blockBuilder.place('J1', 0, 0, 0, 1);
        blockBuilder.place('F1', -2.4, 6.2, 90, 1);
        blockBuilder.place('D1', 0.0, 10.5, 0, 1);
        blockBuilder.place('R1', 1.8, 7.2, 0, 1);
        blockBuilder.place('R2', 1.8, 5.4, 0, 1);
        blockBuilder.place('C2', -0.8, 13.8, 0, 1);
        return blockBuilder.build({
          title: 'Hand-routed Type-C topology',
          ports: [{ net: 'VBUS_5V', side: 'N', localXMm: -0.9, localYMm: 14.5, signalClass: 'power_rail' }],
        });
      `,
      params: { net_widths_mm: { 'VBUS*': 0.45, 'CC*': 0.2 } },
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });
    const vbusPort = scriptRes.block.active_variant.ports.find((p) => p.net === 'VBUS_5V');
    assert.ok(vbusPort, 'Custom script port VBUS_5V must exist');
    assert.equal(vbusPort.side, 'N', 'Custom script port side=N must be preserved');
    assert.ok(scriptRes.block.active_variant.preview_route?.routed_conns >= 4);

    // Verify per-net physical trace widths in preview tracks & CAM PNG output
    const scriptStored = svc.getBlock(tmpWs, 'T1-script');
    const scriptVar = scriptStored.variants[0];
    const pv = await runBlockPreviewRoute(scene, scriptStored, scriptVar, {
      netWidthsMm: { 'VBUS*': 0.45, 'CC*': 0.2 },
    });
    assert.ok(pv && pv.tracks.length > 0);
    assert.ok(
      pv.tracks.some((t) => t.net === 'VBUS_IN' && Math.abs(t.widthMm - 0.45) < 0.02),
      `VBUS_IN must route with 0.45mm width, got widths=${[...new Set(pv.tracks.filter((t) => t.net === 'VBUS_IN').map((t) => t.widthMm))]}`,
    );
    assert.ok(
      pv.tracks.some((t) => t.net === 'CC1' && Math.abs(t.widthMm - 0.2) < 0.02),
      'CC1 must route with 0.2mm width',
    );
    const pngRendered = await renderLocalBlockColorPng({
      block: scriptStored,
      variant: { ...scriptVar, previewRoute: pv },
      scene,
    });
    assert.ok(pngRendered?.pngBase64);

    if (process.env.V10_DUMP_PNG_DIR) {
      fs.mkdirSync(process.env.V10_DUMP_PNG_DIR, { recursive: true });
      fs.writeFileSync(path.join(process.env.V10_DUMP_PNG_DIR, 't1-micro.png'), pngBuf);
      fs.writeFileSync(
        path.join(process.env.V10_DUMP_PNG_DIR, 't1-hand-topology.png'),
        Buffer.from(pngRendered.pngBase64, 'base64'),
      );
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    await drainAndShutdownRustWorker().catch(() => {});
    await shutdownNeuralModels().catch(() => {});
  }
});

test('4. route.rust_3d enforces per-net widths (0.5mm VBUS + 0.18mm CC) and avoids footprint NPTH holes', async () => {
  const tmpWs = makeTmpDir('v10-route3d-');
  try {
    const scene = makeRealisticTypeCPowerScene();
    // Place F1/R1/R2 nicely above J1 (20, 15) on the real board
    const byRef = new Map(scene.parts.map((p) => [p.ref, p]));
    const movePart = (ref, cx, cy, padOffX, padOffY) => {
      const p = byRef.get(ref);
      const dx = mm(cx) - p.xNm;
      const dy = mm(cy) - p.yNm;
      p.xNm += dx;
      p.yNm += dy;
      p.bounds = { minXNm: p.bounds.minXNm + dx, minYNm: p.bounds.minYNm + dy, maxXNm: p.bounds.maxXNm + dx, maxYNm: p.bounds.maxYNm + dy };
      p.frame = { ...p.bounds };
      for (const pin of p.pins) {
        pin.xNm += dx;
        pin.yNm += dy;
        pin.bounds = { minXNm: pin.bounds.minXNm + dx, minYNm: pin.bounds.minYNm + dy, maxXNm: pin.bounds.maxXNm + dx, maxYNm: pin.bounds.maxYNm + dy };
      }
      if (padOffX || padOffY) {
        // noop
      }
    };
    movePart('F1', 15.6, 22.0);
    movePart('R1', 19.3, 21.8);
    movePart('R2', 22.4, 21.8);

    const patchService = createPcbPatchService({ bridge: {} });
    const svc = createBlockFirstService({ bridge: {}, patchService });
    const out = await svc.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      include_patch: true,
      params: {
        nets: ['VBUS_IN', 'CC1', 'CC2'],
        net_widths_mm: { VBUS_IN: 0.5, CC1: 0.18, CC2: 0.18 },
        allow_vias: true,
      },
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });

    assert.equal(out.ok, true);
    const tracks = out.patch?.addTracks ?? [];
    assert.ok(tracks.length > 0, 'route.rust_3d must produce tracks');
    assert.ok(
      tracks.some((t) => t.net === 'VBUS_IN' && Math.abs(t.widthMm - 0.5) < 0.02),
      `Expected VBUS_IN width ~0.5mm, got ${JSON.stringify(tracks.filter((t) => t.net === 'VBUS_IN').map((t) => t.widthMm))}`,
    );
    assert.ok(
      tracks.some((t) => t.net === 'CC1' && Math.abs(t.widthMm - 0.18) < 0.02),
      `Expected CC1 width ~0.18mm, got ${JSON.stringify(tracks.filter((t) => t.net === 'CC1').map((t) => t.widthMm))}`,
    );
    // Verify ZERO segments overlap either NPTH hole of J1!
    const j1 = byRef.get('J1');
    for (const t of tracks) {
      const [[x1, y1], [x2, y2]] = t.pointsMm;
      for (const h of j1.holes) {
        const hx0 = h.bounds.minXNm / 1e6;
        const hx1 = h.bounds.maxXNm / 1e6;
        const hy0 = h.bounds.minYNm / 1e6;
        const hy1 = h.bounds.maxYNm / 1e6;
        // Sample 10 points along segment to verify none enter hole interior
        for (let s = 0; s <= 10; s++) {
          const px = x1 + ((x2 - x1) * s) / 10;
          const py = y1 + ((y2 - y1) * s) / 10;
          const inside = px > hx0 + 0.02 && px < hx1 - 0.02 && py > hy0 + 0.02 && py < hy1 - 0.02;
          assert.equal(inside, false, `Track ${t.net} (${x1},${y1})->(${x2},${y2}) cut through J1 NPTH hole!`);
        }
      }
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    await drainAndShutdownRustWorker().catch(() => {});
    await shutdownNeuralModels().catch(() => {});
  }
});

test('5. True OBB collision (SAT + Euclidean gap), non-inflated area, and rotated OBB inside circular board polygon', async () => {
  const makePart = (id, ref, w, h, net1, net2) => ({
    id,
    ref,
    name: 'LED_1206',
    layer: 1,
    xNm: 0,
    yNm: 0,
    rotation: 0,
    fixed: false,
    addIntoBom: true,
    frame: boxMm(0, 0, w, h),
    bounds: boxMm(0, 0, w, h),
    pins: [
      { id: `${id}_p1`, number: '1', net: net1, layer: 1, xNm: mm(-w * 0.35), yNm: 0, bounds: boxMm(-w * 0.35, 0, 0.9, h * 0.75) },
      { id: `${id}_p2`, number: '2', net: net2, layer: 1, xNm: mm(w * 0.35), yNm: 0, bounds: boxMm(w * 0.35, 0, 0.9, h * 0.75) },
    ],
  });

  // Circular 60 mm diameter board polygon centered at (30, 30)
  const boardCircle = [];
  for (let i = 0; i < 48; i++) {
    const a = (2 * Math.PI * i) / 48;
    boardCircle.push({ xNm: mm(30 + 30 * Math.cos(a)), yNm: mm(30 + 30 * Math.sin(a)) });
  }

  const scene = {
    target: { project: 'proj-obb', pcb: 'pcb-obb', tab: 'tab-obb' },
    outlineId: 'out-circle',
    board: { minXNm: 0, minYNm: 0, maxXNm: mm(60), maxYNm: mm(60) },
    boardOutlineKind: 'polygon',
    boardPolygon: boardCircle,
    boardHoles: [],
    selected: [],
    obstacles: [],
    silk: [],
    parts: [
      makePart('led_a', 'LED1', 4.4, 1.8, 'N1', 'GND'),
      makePart('led_b', 'LED2', 4.4, 1.8, 'N2', 'GND'),
    ],
  };

  // Two slim 4.4x1.8 mm LEDs parallel at 45°, separated 2.2 mm along normal (-1, 1)/sqrt(2):
  // Fat AABBs (4.38x4.38 mm) overlap heavily (> 2.8 mm!), while true OBB edge-to-edge gap is 2.2 - 1.8 = 0.40 mm!
  const step = 2.2 / Math.SQRT2;
  const vClear = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_clear',
    label: '45deg parallel clear',
    poses: [
      { ref: 'LED1', xMm: 0, yMm: 0, rotationDeg: 45, layer: 1 },
      { ref: 'LED2', xMm: -step, yMm: step, rotationDeg: 45, layer: 1 },
    ],
    intraGapMm: 0.15,
  });
  assert.equal(vClear.intraBlockCollisions, 0, 'Tilted 45° LEDs with 0.40mm OBB gap MUST have 0 intra-block collisions');
  assert.ok(vClear.collisionRects[0].obb && vClear.collisionRects[1].obb, 'Tilted collisionRects must carry exact OBB');
  assert.ok(Math.abs(vClear.realAreaMm2 - 2 * 4.4 * 1.8) < 0.05, `realAreaMm2 must use exact OBB area (15.84), got ${vClear.realAreaMm2}`);

  // Cross-block Macro MTV check MUST also report non-colliding when gap=0.30 mm (< 0.40 mm true OBB clearance)
  const ovClear = computeNonRectPairOverlapMtv(
    [vClear.collisionRects[0]],
    vClear.aabb,
    [vClear.collisionRects[1]],
    vClear.aabb,
    0.3,
    { layerAware: true },
  );
  assert.equal(ovClear.colliding, false, 'Macro OBB MTV must not falsely collide when OBB gap=0.40mm > 0.30mm');

  // Offline PcbPatch validator MUST accept the tilted pair at 0.40mm true OBB gap
  const patchOk = validatePcbPatchOffline(
    scene,
    {
      moveParts: [
        { ref: 'LED1', xMm: 30, yMm: 30, rotationDeg: 45, layer: 1 },
        { ref: 'LED2', xMm: 30 - step, yMm: 30 + step, rotationDeg: 45, layer: 1 },
      ],
    },
    { minClearanceMm: 0.2 },
  );
  assert.equal(patchOk.ok, true, `validatePcbPatchOffline must pass OBB-clear tilted parts: ${patchOk.errors.join('; ')}`);

  // Pushing them to 1.90 mm center spacing (0.10 mm true OBB gap < 0.15 mm) MUST trigger exact OBB collision!
  const tightStep = 1.9 / Math.SQRT2;
  const vTight = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_tight',
    label: '45deg too close',
    poses: [
      { ref: 'LED1', xMm: 0, yMm: 0, rotationDeg: 45, layer: 1 },
      { ref: 'LED2', xMm: -tightStep, yMm: tightStep, rotationDeg: 45, layer: 1 },
    ],
    intraGapMm: 0.15,
  });
  assert.equal(vTight.intraBlockCollisions, 1, 'Tilted 45° LEDs with 0.10mm OBB gap (<0.15mm) MUST detect collision');
  const mtvTight = computeObbPairCollisionMtvMm(vTight.collisionRects[0].obb, vTight.collisionRects[1].obb, 0.15);
  assert.equal(mtvTight.colliding, true);
  assert.ok(Math.abs(mtvTight.distanceMm - 0.1) < 0.02, `Expected exact Euclidean OBB distance ~0.10mm, got ${mtvTight.distanceMm}`);

  // Circular board edge containment: place a 4.4x1.8 mm LED tangent at 45° near (30+20, 30+20) -> R=28.28mm!
  // Tangent orientation at 45° radial ray is angleDeg = 135° (long 4.4mm side tangent, short 1.8mm radial -> max R ≈ 29.27mm < 29.5mm!).
  // Meanwhile its fat AABB upper-right corner sticks out to (50+2.19, 50+2.19) -> R = 31.38mm > 30mm (OUTSIDE circle!).
  const tangentObbRect = {
    minX: 50 - 2.2,
    minY: 50 - 2.2,
    maxX: 50 + 2.2,
    maxY: 50 + 2.2,
    obb: { cx: 50, cy: 50, halfW: 2.2, halfH: 0.9, angleDeg: 135 },
    ref: 'LED1',
    layer: 1,
  };
  const circChk = checkNonRectInsideBoard([tangentObbRect], scene.board, boardCircle, [], 0.3);
  assert.equal(circChk.inside, true, 'Tangent OBB inside circular board must pass even when its fat AABB corner pokes outside');

  const patchEdgeOk = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'LED1', xMm: 50, yMm: 50, rotationDeg: 135, layer: 1 }] },
    { enforceBoardContainment: true, edgeClearanceMm: 0.3, skipCollisionCheck: true },
  );
  assert.equal(patchEdgeOk.ok, true, `validatePcbPatchOffline must accept tangent OBB inside circular board: ${patchEdgeOk.errors.join('; ')}`);
});

test('6. Radial 10-LED + 10-R ring renders true tilted OBBs, tilted pads & routed preview copper with 0 false collisions', async () => {
  const tmpWs = makeTmpDir('v10-ledring-');
  try {
    const parts = [];
    for (let i = 1; i <= 10; i++) {
      const aNet = `LED${i}_A`;
      const qNet = `Q${i - 1}`;
      parts.push({
        id: `led_hex_${i}`,
        ref: `LED${i}`,
        name: 'LED_1206',
        layer: 1,
        xNm: mm(i * 5),
        yNm: mm(5),
        rotation: 0,
        fixed: false,
        addIntoBom: true,
        frame: boxMm(i * 5, 5, 3.6, 2.0),
        bounds: boxMm(i * 5, 5, 3.6, 2.0),
        pins: [
          { id: `led_${i}_1`, number: '1', net: aNet, layer: 1, xNm: mm(i * 5 - 1.35), yNm: mm(5), bounds: boxMm(i * 5 - 1.35, 5, 0.9, 1.5) },
          { id: `led_${i}_2`, number: '2', net: 'GND', layer: 1, xNm: mm(i * 5 + 1.35), yNm: mm(5), bounds: boxMm(i * 5 + 1.35, 5, 0.9, 1.5) },
        ],
      });
      parts.push({
        id: `res_hex_${i}`,
        ref: `R${i + 5}`,
        name: '330R',
        layer: 1,
        xNm: mm(i * 5),
        yNm: mm(12),
        rotation: 0,
        fixed: false,
        addIntoBom: true,
        frame: boxMm(i * 5, 12, 2.4, 1.4),
        bounds: boxMm(i * 5, 12, 2.4, 1.4),
        pins: [
          { id: `res_${i}_1`, number: '1', net: qNet, layer: 1, xNm: mm(i * 5 - 0.85), yNm: mm(12), bounds: boxMm(i * 5 - 0.85, 12, 0.65, 1.0) },
          { id: `res_${i}_2`, number: '2', net: aNet, layer: 1, xNm: mm(i * 5 + 0.85), yNm: mm(12), bounds: boxMm(i * 5 + 0.85, 12, 0.65, 1.0) },
        ],
      });
    }
    // External CD4017 IC so Q0..Q9 become external ports
    parts.push({
      id: 'u2_cd4017',
      ref: 'U2',
      name: 'CD4017',
      layer: 1,
      xNm: mm(30),
      yNm: mm(30),
      rotation: 0,
      fixed: false,
      addIntoBom: true,
      frame: boxMm(30, 30, 6.0, 6.0),
      bounds: boxMm(30, 30, 6.0, 6.0),
      pins: Array.from({ length: 10 }, (_, k) => ({
        id: `u2_p${k}`,
        number: String(k + 1),
        net: `Q${k}`,
        layer: 1,
        xNm: mm(27.5 + (k % 5) * 1.25),
        yNm: mm(k < 5 ? 27.5 : 32.5),
        bounds: boxMm(27.5 + (k % 5) * 1.25, k < 5 ? 27.5 : 32.5, 0.5, 0.9),
      })),
    });

    const scene = {
      target: { project: 'proj-ring', pcb: 'pcb-ring', tab: 'tab-ring' },
      outlineId: 'out-ring',
      board: { minXNm: 0, minYNm: 0, maxXNm: mm(65), maxYNm: mm(65) },
      boardOutlineKind: 'rect',
      copperLayers: [
        { id: 1, name: 'TopLayer', signal: true },
        { id: 2, name: 'BottomLayer', signal: true },
      ],
      selected: [],
      obstacles: [],
      silk: [],
      parts,
    };

    const ringRefs = [];
    for (let i = 1; i <= 10; i++) ringRefs.push(`LED${i}`, `R${i + 5}`);

    const patchService = createPcbPatchService({ bridge: {} });
    const svc = createBlockFirstService({ bridge: {}, patchService });
    const built = await svc.buildBlock({
      block_id: 'T3-led-ring',
      refs: ringRefs,
      anchor_ref: 'LED1',
      script: `
        for (let i = 0; i < 10; i++) {
          const deg = 90 - i * 36;
          const rad = (deg * Math.PI) / 180;
          const rot = ((deg % 360) + 360) % 360;
          // LED outward (pin1 anode faces inward toward R, pin2 cathode faces outward)
          blockBuilder.place('LED' + (i + 1), +(22.5 * Math.cos(rad)).toFixed(3), +(22.5 * Math.sin(rad)).toFixed(3), rot, 1);
          // R inward (pin2 LED_A faces outward toward LED anode)
          blockBuilder.place('R' + (i + 6), +(17.8 * Math.cos(rad)).toFixed(3), +(17.8 * Math.sin(rad)).toFixed(3), rot, 1);
        }
        return blockBuilder.build({ title: '10-LED Radial OBB Ring' });
      `,
      workspaceDir: tmpWs,
      sceneOverride: scene,
    });

    assert.equal(built.ok, true);
    assert.equal(built.block.active_variant.intra_block_collisions, 0);
    assert.equal(built.block.active_variant.preview_route?.routed_conns, 10, 'All 10 radial LED-R traces must route cleanly');
    assert.ok(built.preview_png_base64 && built.preview_png_base64.length > 500);

    const stored = svc.getBlock(tmpWs, 'T3-led-ring');
    const activeVar = stored.variants[0];
    const tiltedRects = activeVar.collisionRects.filter((r) => Boolean(r.obb));
    assert.equal(tiltedRects.length, 16, `Expected 16 non-cardinal tilted OBBs (all except top/bottom 90°/270°), got ${tiltedRects.length}`);

    // Also render Macro view with tilted OBBs
    const placed = transformBlockVariant(stored, activeVar, 32.5, 32.5, 0);
    const macroPng = await renderMacroPackColorPng({
      boardBoundsNm: scene.board,
      placedBlocks: [placed],
      headerNote: 'Radial LED Ring OBB Check',
    });
    assert.ok(macroPng?.pngBase64);

    if (process.env.V10_DUMP_PNG_DIR) {
      fs.mkdirSync(process.env.V10_DUMP_PNG_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(process.env.V10_DUMP_PNG_DIR, 't3-led-ring-obb.png'),
        Buffer.from(built.preview_png_base64, 'base64'),
      );
      fs.writeFileSync(
        path.join(process.env.V10_DUMP_PNG_DIR, 't3-macro-obb.png'),
        Buffer.from(macroPng.pngBase64, 'base64'),
      );
    }
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    await drainAndShutdownRustWorker().catch(() => {});
  }
});

test('10. Board-edge interface overhang DFM & pitfall-pcb-edge-connector-flush-orientation skill seed', async () => {
  const { validatePcbPatchOffline, isBoardEdgeOverhangPart } = await import('../dist/pcb/pcbPatch.js');
  const { checkNonRectInsideBoard, buildModuleBlockVariantFromPoses } = await import('../dist/pcb/moduleBlock.js');
  const { LessonSkillStore } = await import('../dist/tools/lessonSkillStore.js');

  // 10a. Verify built-in pitfall skill seeds cleanly & matches USB / 耳机座 / 板边 queries
  const tmpMem = makeTmpDir('v10-edge-skill-');
  const seedDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../agent-assets/lessons');
  let store;
  try {
    store = new LessonSkillStore({
      dbPath: path.join(tmpMem, 'lessons.db'),
      lessonsDir: path.join(tmpMem, 'lessons'),
      seedDir,
    });
    const card = store.getLesson('pitfall-pcb-edge-connector-flush-orientation');
    assert.ok(card, 'pitfall-pcb-edge-connector-flush-orientation must seed automatically');
    assert.equal(card.pinned, true);
    assert.equal(card.severity, 'blocker');
    assert.ok(card.stages.includes('pcb'));
    const hits = store.searchLessons('USB Type-C 板边 贴外框 耳机座 朝向', { stage: 'pcb', limit: 5 });
    assert.ok(
      hits.some((h) => h.lesson.lesson_id === 'pitfall-pcb-edge-connector-flush-orientation'),
      'Edge connector pitfall skill must be retrievable via PCB search',
    );
  } finally {
    try { store?.close?.(); } catch { /* ignore */ }
    try { fs.rmSync(tmpMem, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  // 10b. Verify USB-C (J1) & 3.5mm Jack (J5) flush/overhanging board outline pass while pads stay inside >=0.2mm
  const board = { minXNm: 0, minYNm: -58_000_000, maxXNm: 95_000_000, maxYNm: 0 };
  const boardPolygon = [
    { xNm: 0, yNm: -58_000_000 },
    { xNm: 95_000_000, yNm: -58_000_000 },
    { xNm: 95_000_000, yNm: 0 },
    { xNm: 0, yNm: 0 },
  ];
  // Top-left M2.5 mounting hole centered at (4, -4), 3mm square keepout
  const holeMH1 = [
    { xNm: 2_500_000, yNm: -5_500_000 },
    { xNm: 5_500_000, yNm: -5_500_000 },
    { xNm: 5_500_000, yNm: -2_500_000 },
    { xNm: 2_500_000, yNm: -2_500_000 },
  ];
  const j1 = {
    id: 'p_j1',
    ref: 'J1',
    name: 'TYPE-C-16P',
    layer: 1,
    rotation: 0,
    fixed: false,
    xNm: 20_000_000,
    yNm: -10_000_000,
    // Body extends +3.5mm toward +Y (front lip) and -3.5mm toward -Y (rear pins)
    frame: { minXNm: 15_500_000, minYNm: -13_500_000, maxXNm: 24_500_000, maxYNm: -6_500_000 },
    bounds: { minXNm: 15_500_000, minYNm: -13_500_000, maxXNm: 24_500_000, maxYNm: -6_500_000 },
    pins: [
      // Rear SMD pins at y - 2.6mm (5.1mm behind front lip!)
      { id: 'j1_vbus', number: 'A4B9', net: 'VBUS_5V', layer: 1, xNm: 18_000_000, yNm: -12_600_000, bounds: { minXNm: 17_700_000, minYNm: -13_100_000, maxXNm: 18_300_000, maxYNm: -12_100_000 } },
      // Front shell PTH pad at y + 1.0mm (2.5mm behind front lip!)
      { id: 'j1_sh1', number: 'SH1', net: 'GND', layer: 12, xNm: 16_000_000, yNm: -9_000_000, bounds: { minXNm: 15_600_000, minYNm: -9_500_000, maxXNm: 16_400_000, maxYNm: -8_500_000 } },
    ],
  };
  const r1 = {
    id: 'p_r1',
    ref: 'R1',
    name: '5.1k',
    layer: 1,
    rotation: 0,
    fixed: false,
    xNm: 40_000_000,
    yNm: -10_000_000,
    frame: { minXNm: 39_000_000, minYNm: -10_500_000, maxXNm: 41_000_000, maxYNm: -9_500_000 },
    bounds: { minXNm: 39_000_000, minYNm: -10_500_000, maxXNm: 41_000_000, maxYNm: -9_500_000 },
    pins: [
      { id: 'r1_1', number: '1', net: 'CC1', layer: 1, xNm: 39_500_000, yNm: -10_000_000, bounds: { minXNm: 39_200_000, minYNm: -10_300_000, maxXNm: 39_800_000, maxYNm: -9_700_000 } },
    ],
  };
  const scene = {
    target: { project: 'p', pcb: 'b', tab: 't' },
    selected: [],
    board,
    boardOutlineKind: 'polygon',
    boardPolygon,
    boardHoles: [holeMH1],
    outlineId: 'o1',
    silk: [],
    obstacles: [],
    parts: [j1, r1],
  };

  assert.equal(isBoardEdgeOverhangPart(j1), true);
  assert.equal(isBoardEdgeOverhangPart(r1), false);

  // Move J1 to y = -2.3mm -> front lip at +1.2mm (overhanging North edge by 1.2mm!), front shell pad top at -0.8mm (safely inside >= 0.2mm!)
  const overhangOk = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'J1', xMm: 20, yMm: -2.3, rotationDeg: 0, layer: 1 }] },
    { enforceBoardContainment: true, edgeClearanceMm: 0.5 },
  );
  assert.equal(overhangOk.ok, true, `USB-C with 1.2mm front-lip overhang & pads >=0.8mm inside MUST pass: ${overhangOk.errors.join('; ')}`);

  // Push J1 too far north (y = -1.4mm -> front shell pad top at +0.1mm OUTSIDE board) -> MUST reject!
  const padOut = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'J1', xMm: 20, yMm: -1.4, rotationDeg: 0, layer: 1 }] },
    { enforceBoardContainment: true, edgeClearanceMm: 0.5 },
  );
  assert.equal(padOut.ok, false, 'USB-C whose copper pad crosses board edge MUST still be rejected');

  // Move J1 onto interior mounting hole MH1 (x = 4, y = -4) -> MUST reject!
  const hitHole = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'J1', xMm: 4, yMm: -4, rotationDeg: 0, layer: 1 }] },
    { enforceBoardContainment: true, edgeClearanceMm: 0.5 },
  );
  assert.equal(hitHole.ok, false, 'Board-edge connector intruding into interior mounting hole MUST still be rejected');

  // Regular resistor R1 poking past 0.5mm edge clearance (y = -0.7mm -> top at -0.2mm < 0.5mm) -> MUST still reject!
  const r1TooClose = validatePcbPatchOffline(
    scene,
    { moveParts: [{ ref: 'R1', xMm: 40, yMm: -0.7, rotationDeg: 0, layer: 1 }] },
    { enforceBoardContainment: true, edgeClearanceMm: 0.5 },
  );
  assert.equal(r1TooClose.ok, false, 'Regular resistor violating 0.5mm edge clearance MUST still be rejected');

  // ModuleBlockVariant marks J1 collisionRect with allowEdgeOverhang=true so pinned block passes checkNonRectInsideBoard
  const variant = buildModuleBlockVariantFromPoses({
    scene,
    variantId: 'v_j1_edge',
    label: 'J1 Flush Edge',
    poses: [{ ref: 'J1', xMm: 20, yMm: -2.3, rotationDeg: 0, layer: 1 }],
    preserveOrigin: true,
  });
  assert.equal(variant.collisionRects[0].allowEdgeOverhang, true);
  assert.equal(
    checkNonRectInsideBoard(variant.collisionRects, board, boardPolygon, [holeMH1], 0.5, { allowPinnedOverhangMm: 4.0 }).inside,
    true,
    'Pinned USB-C overhanging outer edge by 1.2mm must pass checkNonRectInsideBoard',
  );
});

test('11. 2~8 layer auto-stackup routing, fat power neck-down, async pour await, and dual-sided bottom placement/packing', async () => {
  // 1) Layer stackup resolution up to 8 copper layers (Top=1, Bottom=2, Inner1..Inner6=15..20)
  const scene2L = {
    copperLayers: [
      { id: 1, name: 'Top Layer', signal: true },
      { id: 2, name: 'Bottom Layer', signal: true },
    ],
    obstacles: [],
  };
  assert.deepEqual(resolveDefaultRoutingLayers(scene2L), [1, 2]);
  assert.deepEqual(resolveDefaultGndPourLayers(scene2L), [2]);

  const scene4L = {
    copperLayers: [
      { id: 1, name: 'Top Layer', signal: true },
      { id: 2, name: 'Bottom Layer', signal: true },
      { id: 15, name: 'GND', signal: true },
      { id: 16, name: 'PWR', signal: true },
    ],
    obstacles: [],
  };
  // 4-layer Top/GND(15)/PWR(16)/Bottom preserves dedicated GND plane L15 and opens L16 for routing!
  assert.deepEqual(resolveDefaultRoutingLayers(scene4L), [1, 2, 16]);
  assert.deepEqual(resolveDefaultGndPourLayers(scene4L), [15]);

  const scene8L = {
    copperLayers: [
      { id: 1, name: 'Top Layer', signal: true },
      { id: 2, name: 'Bottom Layer', signal: true },
      { id: 15, name: 'GND1', signal: true },
      { id: 16, name: 'Inner2', signal: true },
      { id: 17, name: 'Inner3', signal: true },
      { id: 18, name: 'GND2', signal: false },
      { id: 19, name: 'Inner5', signal: true },
      { id: 20, name: 'PWR', signal: true },
      { id: 21, name: 'Inner7', signal: true }, // > 8L capped out
    ],
    obstacles: [],
  };
  assert.deepEqual(resolveDefaultRoutingLayers(scene8L), [1, 2, 16, 17, 19, 20]);
  assert.deepEqual(resolveDefaultGndPourLayers(scene8L), [15, 18]);

  // 2) Async createPolygon await in applyPcbPatch (regression for pour.gnd_plane primitiveId crash)
  let receivedPolyObj = null;
  const mockEda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: 'p', uuid: 'b', tabId: 't' }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({ parentProjectUuid: 'p', uuid: 'b' }),
    },
    pcb_PrimitiveComponent: {
      getAll: async () => [],
    },
    pcb_MathPolygon: {
      createPolygon: async (src) => ({ __resolvedPoly: true, src }),
    },
    pcb_PrimitivePour: {
      create: async (_net, _layer, poly) => {
        receivedPolyObj = poly;
        if (!poly || poly.__resolvedPoly !== true) {
          throw new Error("Cannot read properties of undefined (reading 'primitiveId')");
        }
        return { getState_PrimitiveId: () => 'pour_ok_1' };
      },
      rebuildAllCopperRegions: async () => true,
    },
  };
  const pourApplyRes = await applyPatch(mockEda, {
    target: { project: 'p', pcb: 'b', tab: 't' },
    patch: {
      label: 'test-async-pour',
      addPours: [{ net: 'GND', layer: 15, polygonMm: [[1, -1], [20, -1], [20, -20], [1, -20]], fillMethod: 'solid' }],
      rebuildCopper: true,
    },
  });
  assert.equal(pourApplyRes.ok, true);
  assert.equal(receivedPolyObj?.__resolvedPoly, true, 'applyPcbPatch MUST await createPolygon() before pcb_PrimitivePour.create()');
  assert.deepEqual(pourApplyRes.createdPourIds, ['pour_ok_1']);

  // 3) Live route.rust_3d on 8L board + single fat 1.2mm VSYS net escaping fine-pitch pad + 4L pour default
  const tmpWs = makeTmpDir('v10-8layer-dual-');
  try {
    const up = upsertPcbConstraints(tmpWs, {
      assembly_sides: 'double_sided',
      net_rules: [{ net: 'VSYS', width_mm: 1.2, clearance_mm: 0.15, source: 'agent' }],
    });
    assert.equal(up.constraints.assembly_sides, 'double_sided');

    const padAt = (cx, cy, w, h) => boxMm(cx, cy, w, h);
    const u1 = {
      id: 'u1',
      ref: 'U1',
      name: 'QFN_PWR',
      layer: 1,
      xNm: mm(10),
      yNm: mm(-10),
      rotation: 0,
      fixed: false,
      addIntoBom: true,
      frame: boxMm(10, -10, 4, 4),
      bounds: boxMm(10, -10, 4, 4),
      pins: [
        { id: 'u1_1', number: '1', net: 'SIG_L', layer: 1, xNm: mm(9.35), yNm: mm(-10), bounds: padAt(9.35, -10, 0.3, 0.6) },
        { id: 'u1_2', number: '2', net: 'VSYS', layer: 1, xNm: mm(10.0), yNm: mm(-10), bounds: padAt(10.0, -10, 0.3, 0.6) },
        { id: 'u1_3', number: '3', net: 'SIG_R', layer: 1, xNm: mm(10.65), yNm: mm(-10), bounds: padAt(10.65, -10, 0.3, 0.6) },
      ],
    };
    const c1 = {
      id: 'c1',
      ref: 'C1',
      name: '100nF_0402',
      layer: 1,
      xNm: mm(20),
      yNm: mm(-10),
      rotation: 0,
      fixed: false,
      addIntoBom: true,
      frame: boxMm(20, -10, 1.4, 0.8),
      bounds: boxMm(20, -10, 1.4, 0.8),
      pins: [
        { id: 'c1_1', number: '1', net: 'VSYS', layer: 1, xNm: mm(19.5), yNm: mm(-10), bounds: padAt(19.5, -10, 0.5, 0.7) },
        { id: 'c1_2', number: '2', net: 'GND', layer: 1, xNm: mm(20.5), yNm: mm(-10), bounds: padAt(20.5, -10, 0.5, 0.7) },
      ],
    };
    const j1 = {
      id: 'j1',
      ref: 'J1',
      name: 'TYPE-C-16P',
      layer: 1,
      xNm: mm(30),
      yNm: mm(-5),
      rotation: 0,
      fixed: false,
      addIntoBom: true,
      frame: boxMm(30, -5, 9, 7),
      bounds: boxMm(30, -5, 9, 7),
      pins: [{ id: 'j1_1', number: '1', net: 'VBUS', layer: 1, xNm: mm(30), yNm: mm(-7), bounds: padAt(30, -7, 0.4, 0.8) }],
    };

    assert.equal(isAutoBottomFlipEligible(c1), true, 'Compact 0402 cap must be eligible for auto bottom flip');
    assert.equal(isAutoBottomFlipEligible(u1), false, 'IC U1 must NOT be auto-flipped to bottom');
    assert.equal(isAutoBottomFlipEligible(j1), false, 'USB-C connector J1 must NOT be auto-flipped to bottom');

    // Verify EasyEDA Pro native Y-mirror (M_y) & layer flip in pose():
    // At rot=0, horizontal pads keep X while vertical offset (dy) mirrors across origin Y.
    const c1Bot = pose(c1, { dxNm: 0, dyNm: 0, layer: 2 });
    assert.equal(c1Bot.layer, 2);
    assert.equal(c1Bot.pins[0].layer, 2);
    assert.equal(c1Bot.pins[0].xNm, mm(19.5), 'EasyEDA native M_y keeps pad X at rot=0');
    assert.equal(c1Bot.pins[1].xNm, mm(20.5));
    const c1Bot90 = pose(c1, { dxNm: 0, dyNm: 0, turn: 90, layer: 2 });
    assert.equal(c1Bot90.pins[0].yNm, mm(-10.5), 'R(90) * M_y rotates (dx=-0.5, dy=0) to (0, -0.5)');
    assert.equal(c1Bot90.pins[1].yNm, mm(-9.5));

    // Block L1 and L2 across x=15mm so VSYS MUST escape via neck-down and cross via inner L16(PWR)!
    const sceneRoutable4L = {
      target: { project: 'p4', pcb: 'b4', tab: 't4' },
      outlineId: 'o4',
      board: { minXNm: 0, minYNm: mm(-25), maxXNm: mm(40), maxYNm: 0 },
      boardOutlineKind: 'rect',
      copperLayers: scene4L.copperLayers,
      selected: [],
      silk: [],
      obstacles: [
        { id: 'wall_l1', type: 'Line', layer: 1, net: 'WALL', bounds: { minXNm: mm(14.5), minYNm: mm(-24), maxXNm: mm(15.5), maxYNm: mm(-1) } },
        { id: 'wall_l2', type: 'Line', layer: 2, net: 'WALL', bounds: { minXNm: mm(14.5), minYNm: mm(-24), maxXNm: mm(15.5), maxYNm: mm(-1) } },
      ],
      parts: [u1, c1],
    };

    const patchSvc = createPcbPatchService(null, async (_s, fn) => fn());
    const bf = createBlockFirstService({ patchService: patchSvc });

    // route.rust_3d with NO explicit layers on 4L board must auto-pick [1, 2, 16], neck down 1.2mm VSYS, and cross on L16!
    const routeRes = await bf.runTool({
      mode: 'tool',
      tool_id: 'route.rust_3d',
      params: { nets: ['VSYS'] },
      apply: false,
      workspaceDir: tmpWs,
      sceneOverride: sceneRoutable4L,
    });
    assert.equal(routeRes.ok, true, `4L auto-layer + 1.2mm neck-down route.rust_3d failed: ${JSON.stringify(routeRes)}`);
    assert.deepEqual(routeRes.meta.layers_used, [1, 2, 16]);
    assert.equal(routeRes.meta.unresolved.length, 0, `VSYS must resolve with 0 unresolved: ${JSON.stringify(routeRes.meta.unresolved)}`);
    const routeStaged = JSON.parse(fs.readFileSync(path.join(tmpWs, '.eda-agent/pcb-staged', `${routeRes.staged_id}.json`), 'utf8'));
    assert.ok(
      routeStaged.patch.addTracks.some((t) => t.layer === 16),
      'VSYS must route through Inner2 PWR layer (16) when L1 & L2 are blocked',
    );

    // pour.gnd_plane with NO explicit layers on 4L board must target Layer 15 (GND plane), NOT Bottom L2!
    const pourRes = await bf.runTool({
      mode: 'tool',
      tool_id: 'pour.gnd_plane',
      params: {},
      apply: false,
      workspaceDir: tmpWs,
      sceneOverride: sceneRoutable4L,
    });
    assert.equal(pourRes.ok, true);
    const pourStaged = JSON.parse(fs.readFileSync(path.join(tmpWs, '.eda-agent/pcb-staged', `${pourRes.staged_id}.json`), 'utf8'));
    assert.deepEqual(pourStaged.patch.addPours.map((p) => p.layer), [15]);

    // 4) Dual-sided block build (`default_layer: 2`) + Top/Bottom overlapping Macro pack = 0 collisions!
    const dualScene = {
      ...sceneRoutable4L,
      obstacles: [],
      parts: [u1, c1],
    };
    const bTop = await bf.buildBlock({
      block_id: 'blk_top_ic',
      refs: ['U1'],
      strategy: 'block.passive_array',
      pinned_world_pos_mm: { xMm: 20, yMm: -12, rotationDeg: 0 },
      workspaceDir: tmpWs,
      sceneOverride: dualScene,
    });
    assert.equal(bTop.ok, true);

    const bBot = await bf.buildBlock({
      block_id: 'blk_bot_cap',
      refs: ['C1'],
      strategy: 'block.passive_array',
      default_layer: 2,
      pinned_world_pos_mm: { xMm: 20, yMm: -12, rotationDeg: 0 },
      workspaceDir: tmpWs,
      sceneOverride: dualScene,
    });
    assert.equal(bBot.ok, true);

    const packed = await bf.packBlocks({
      block_ids: ['blk_top_ic', 'blk_bot_cap'],
      options: { legalizeOnly: true, interBlockGapMm: 0.3, edgeClearanceMm: 0.5 },
      apply: false,
      workspaceDir: tmpWs,
      sceneOverride: dualScene,
    });
    assert.equal(packed.ok, true, `Top IC + Bottom Cap overlapping at same XY MUST pass packing: ${JSON.stringify(packed.validation_errors)}`);
    assert.equal(packed.packed.metrics.interBlockCollisions, 0);
    assert.equal(packed.validation_ok, true);
    const movedC1 = packed.patch.moveParts.find((m) => m.ref === 'C1');
    assert.equal(movedC1?.layer, 2, 'C1 must be staged on Bottom Layer 2');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    await drainAndShutdownRustWorker().catch(() => {});
    await shutdownNeuralModels().catch(() => {});
  }
});
