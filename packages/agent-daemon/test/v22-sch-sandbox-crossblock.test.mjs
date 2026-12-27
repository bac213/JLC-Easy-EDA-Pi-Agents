import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  clearSchSandboxCache,
  commitSchBlockSandbox,
  getCommittedBlockComponents,
  recordCommittedBlockBBox,
  recordCommittedBlockComponents,
  sandboxSchBlock,
} from '../dist/tools/schBlockSandbox.js';
import { connectSchematicNets } from '../dist/tools/edaSchematicWriteService.js';
import { transformLocalPoint, normalizeRotation90, roundHalf } from '../dist/tools/edaGeometry.js';

// ---------------------------------------------------------------------------
// Reusable Symbol Geometries
// ---------------------------------------------------------------------------

// Representative MCU (e.g. GD32L233) with left LSE/VREF/VDD/VSS pins & right GPIO pins
const MCU_U2_GEOM = {
  symbolUuid: 'sym-u2',
  bodyBBox: { minX: -50, minY: -60, maxX: 50, maxY: 60 },
  fullBBox: { minX: -60, minY: -60, maxX: 60, maxY: 60 },
  pins: [
    { pinNumber: '1', pinName: 'VDD', x: -60, y: 50, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'VSS', x: -60, y: -50, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '3', pinName: 'PC14', x: -60, y: 20, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '4', pinName: 'PC15', x: -60, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '9', pinName: 'VREF+', x: -60, y: -30, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '10', pinName: 'PA0', x: 60, y: 20, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '11', pinName: 'PA1', x: 60, y: -20, rotation: 0, side: 'right', length: 10 },
  ],
};

// 2-pin passive / crystal (pin 1 left -20, pin 2 right +20 at rot=0; rot=270 -> pin1 top, pin2 bottom)
const PASSIVE_2PIN_GEOM = {
  symbolUuid: 'sym-2pin',
  bodyBBox: { minX: -10, minY: -10, maxX: 10, maxY: 10 },
  fullBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
  pins: [
    { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
  ],
};

// 3-pin P-MOSFET (Q2) with Gate left (180°), Source DOWN (270°), Drain right (0°)
const PMOS_DOWN_S_GEOM = {
  symbolUuid: 'sym-q2',
  bodyBBox: { minX: -20, minY: -20, maxX: 20, maxY: 20 },
  fullBBox: { minX: -30, minY: -30, maxX: 30, maxY: 20 },
  pins: [
    { pinNumber: '1', pinName: 'G', x: -30, y: 0, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '2', pinName: 'S', x: 0, y: -30, rotation: 270, side: 'bottom', length: 10 },
    { pinNumber: '3', pinName: 'D', x: 30, y: 0, rotation: 0, side: 'right', length: 10 },
  ],
};

// 5-pin Op-Amp with bottom VEE pin facing 270° DOWN
const OPAMP_VEE_GEOM = {
  symbolUuid: 'sym-u3',
  bodyBBox: { minX: -25, minY: -25, maxX: 25, maxY: 25 },
  fullBBox: { minX: -35, minY: -35, maxX: 35, maxY: 35 },
  pins: [
    { pinNumber: '1', pinName: 'OUT', x: 35, y: 0, rotation: 0, side: 'right', length: 10 },
    { pinNumber: '2', pinName: 'IN-', x: -35, y: -10, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '3', pinName: 'IN+', x: -35, y: 10, rotation: 180, side: 'left', length: 10 },
    { pinNumber: '4', pinName: 'VEE', x: 0, y: -35, rotation: 270, side: 'bottom', length: 10 },
    { pinNumber: '5', pinName: 'VCC', x: 0, y: 35, rotation: 90, side: 'top', length: 10 },
  ],
};

// Helper: check if two points are electrically connected through a set of wire polylines
function pointsConnectedByWires(wires, pA, pB, tol = 1.0) {
  const segs = [];
  for (const w of wires) {
    const raw = w.line;
    if (!Array.isArray(raw)) continue;
    const flat = raw.flatMap((v) => (Array.isArray(v) ? v.map(Number) : [Number(v)]));
    for (let i = 0; i + 3 < flat.length; i += 2) {
      const a = { x: flat[i], y: flat[i + 1] };
      const b = { x: flat[i + 2], y: flat[i + 3] };
      if (Math.hypot(b.x - a.x, b.y - a.y) >= 0.5) segs.push([a, b]);
    }
  }
  const ptOnSeg = (pt, a, b) => {
    if (
      pt.x < Math.min(a.x, b.x) - tol ||
      pt.x > Math.max(a.x, b.x) + tol ||
      pt.y < Math.min(a.y, b.y) - tol ||
      pt.y > Math.max(a.y, b.y) + tol
    ) {
      return false;
    }
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 0.01) return Math.hypot(pt.x - a.x, pt.y - a.y) <= tol;
    const cross = Math.abs((pt.x - a.x) * (b.y - a.y) - (pt.y - a.y) * (b.x - a.x)) / len;
    return cross <= tol;
  };
  const segsTouchAtEndpointOrTee = (s1, s2) =>
    ptOnSeg(s1[0], s2[0], s2[1]) ||
    ptOnSeg(s1[1], s2[0], s2[1]) ||
    ptOnSeg(s2[0], s1[0], s1[1]) ||
    ptOnSeg(s2[1], s1[0], s1[1]);
  const visited = new Set();
  const queue = [];
  for (let i = 0; i < segs.length; i++) {
    if (ptOnSeg(pA, segs[i][0], segs[i][1])) {
      if (ptOnSeg(pB, segs[i][0], segs[i][1])) return true;
      visited.add(i);
      queue.push(i);
    }
  }
  while (queue.length > 0) {
    const idx = queue.shift();
    const curSeg = segs[idx];
    for (let i = 0; i < segs.length; i++) {
      if (visited.has(i)) continue;
      if (segsTouchAtEndpointOrTee(curSeg, segs[i])) {
        if (ptOnSeg(pB, segs[i][0], segs[i][1])) return true;
        visited.add(i);
        queue.push(i);
      }
    }
  }
  return false;
}

// Helper: create a stateful live-canvas mock EdaBridge that supports placeSchematicComponents + commitSchBlockSandbox
function createStatefulCommitBridge(pageUuid, pageName, deviceCatalog) {
  const canvasParts = [];
  const pinsByPid = new Map();
  const createdPartLog = [];
  const createdWires = [];
  const createdFlags = [];
  const createdPorts = [];
  let seq = 1;

  const devByUuid = new Map();
  const devByLcsc = new Map();
  for (const d of deviceCatalog) {
    devByUuid.set(d.uuid, d);
    if (d.supplierId) devByLcsc.set(d.supplierId, d);
  }

  const computeWorldPins = (geom, x, y, storedRot, mirror) =>
    geom.pins.map((gp) => {
      const wp = transformLocalPoint(gp.x, gp.y, x, y, storedRot, mirror);
      let wRot = normalizeRotation90(gp.rotation + storedRot);
      if (mirror && (wRot === 0 || wRot === 180)) wRot = normalizeRotation90(wRot + 180);
      return {
        pinNumber: gp.pinNumber,
        pinName: gp.pinName,
        x: roundHalf(wp.x),
        y: roundHalf(wp.y),
        rotation: wRot,
      };
    });

  const bridge = {
    canvasParts,
    pinsByPid,
    createdPartLog,
    createdWires,
    createdFlags,
    createdPorts,
    async callEda(method, args = []) {
      switch (method) {
        case 'dmt_SelectControl.getCurrentDocumentInfo':
          return { documentType: 1, uuid: pageUuid, name: pageName };
        case 'dmt_Schematic.getCurrentSchematicPageInfo':
          return {
            uuid: pageUuid,
            name: pageName,
            schematicName: 'Main',
            showTitleBlock: false,
            titleBlockData: {
              Size: { value: 'A3' },
              Width: { value: 1655 },
              Height: { value: 1170 },
              Border: { value: '1' },
            },
          };
        case 'dmt_Schematic.getAllSchematicPagesInfo':
          return [{ uuid: pageUuid, name: pageName }];
        case 'sch_Document.getCurrentPageInfo':
          return { uuid: pageUuid, name: pageName, sheetSize: { width: 1655, height: 1170 } };
        case 'lib_Device.getByLcscIds': {
          const ids = Array.isArray(args[0]) ? args[0] : [];
          return ids
            .map((id) => devByLcsc.get(id))
            .filter(Boolean)
            .map((d) => ({
              uuid: d.uuid,
              libraryUuid: d.libraryUuid,
              name: d.name,
              supplierId: d.supplierId,
              symbol: { uuid: d.symbolUuid, libraryUuid: d.libraryUuid, name: d.name },
            }));
        }
        case 'lib_Device.get': {
          const d = devByUuid.get(args[0]);
          if (!d) return undefined;
          return {
            uuid: d.uuid,
            libraryUuid: d.libraryUuid,
            name: d.name,
            symbol: { uuid: d.symbolUuid, libraryUuid: d.libraryUuid, name: d.name },
          };
        }
        case 'lib_Symbol.getGeometry': {
          const symUuid = args[0];
          const d = deviceCatalog.find((x) => x.symbolUuid === symUuid);
          if (!d) return undefined;
          return { bodyBBox: d.geometry.bodyBBox, pins: d.geometry.pins };
        }
        case 'sch_PrimitiveComponent.getAll':
          return [
            {
              primitiveId: 'sheet-1',
              componentType: 'sheet',
              x: 0,
              y: 0,
              otherProperty: { Size: 'A3', Width: 1655, Height: 1170 },
            },
            ...canvasParts,
            ...createdFlags,
            ...createdPorts,
          ];
        case 'sch_PrimitiveComponent.getAllPinsByPrimitiveId':
          return pinsByPid.get(String(args[0] ?? '')) ?? [];
        case 'sch_PrimitiveComponent.create': {
          const devArg = args[0] ?? {};
          const dev = devByUuid.get(devArg.uuid) ?? deviceCatalog[0];
          const x = roundHalf(Number(args[1] ?? 0));
          const y = roundHalf(Number(args[2] ?? 0));
          // Faithful EasyEDA Pro CW create rotation -> stored CCW rotation
          const rawRot = Number(args[4] ?? 0);
          const storedRot = normalizeRotation90((360 - rawRot) % 360);
          const mirror = Boolean(args[5]);
          const pid = `live_part_${seq++}`;
          const part = {
            primitiveId: pid,
            componentType: 'part',
            designator: '',
            name: dev.name,
            x,
            y,
            rotation: storedRot,
            mirror,
            _geom: dev.geometry,
          };
          canvasParts.push(part);
          pinsByPid.set(pid, computeWorldPins(dev.geometry, x, y, storedRot, mirror));
          createdPartLog.push({ primitiveId: pid, uuid: dev.uuid, x, y, rotation: storedRot, ref: '' });
          return { primitiveId: pid, x, y, rotation: storedRot, mirror };
        }
        case 'sch_PrimitiveComponent.modify': {
          const pid = String(args[0] ?? '');
          const patch = args[1] ?? {};
          const part = canvasParts.find((p) => p.primitiveId === pid);
          if (part) {
            if (typeof patch.designator === 'string') {
              part.designator = patch.designator;
              const logHit = createdPartLog.find((l) => l.primitiveId === pid);
              if (logHit) logHit.ref = patch.designator;
            }
            if (typeof patch.name === 'string') part.name = patch.name;
            if (typeof patch.x === 'number') part.x = roundHalf(patch.x);
            if (typeof patch.y === 'number') part.y = roundHalf(patch.y);
            if (typeof patch.rotation === 'number') part.rotation = normalizeRotation90(patch.rotation);
            if (typeof patch.mirror === 'boolean') part.mirror = patch.mirror;
            pinsByPid.set(pid, computeWorldPins(part._geom, part.x, part.y, part.rotation, part.mirror));
            return part;
          }
          const flag = createdFlags.find((f) => f.primitiveId === pid);
          if (flag && typeof patch.rotation === 'number') {
            flag.rotation = normalizeRotation90(patch.rotation);
            return flag;
          }
          return { ok: true };
        }
        case 'sch_PrimitiveWire.getAll':
          return createdWires;
        case 'sch_PrimitiveWire.create': {
          const w = { primitiveId: `live_w_${seq++}`, line: args[0], net: typeof args[1] === 'string' ? args[1] : '' };
          createdWires.push(w);
          return w;
        }
        case 'sch_PrimitiveComponent.createNetFlag': {
          const storedRot = normalizeRotation90((360 - Number(args[4] ?? 0)) % 360);
          const f = {
            primitiveId: `live_f_${seq++}`,
            componentType: 'netflag',
            ident: args[0],
            net: args[1],
            name: args[1],
            x: roundHalf(Number(args[2] ?? 0)),
            y: roundHalf(Number(args[3] ?? 0)),
            rotation: storedRot,
          };
          createdFlags.push(f);
          return f;
        }
        case 'sch_PrimitiveComponent.createNetPort': {
          const storedRot = normalizeRotation90((360 - Number(args[4] ?? 0)) % 360);
          const pt = {
            primitiveId: `live_p_${seq++}`,
            componentType: 'netport',
            direction: args[0],
            net: args[1],
            name: args[1],
            x: roundHalf(Number(args[2] ?? 0)),
            y: roundHalf(Number(args[3] ?? 0)),
            rotation: storedRot,
          };
          createdPorts.push(pt);
          return pt;
        }
        case 'sch_PrimitiveRectangle.create':
          return { primitiveId: `live_rect_${seq++}` };
        case 'sch_PrimitiveText.create':
          return { primitiveId: `live_txt_${seq++}` };
        default:
          return undefined;
      }
    },
  };
  return bridge;
}

// ===========================================================================
// 1. Cross-Block Committed External Anchors (T2 Block 2 U2 -> Block 3 Y1/C21/C22/C13)
// ===========================================================================

test('v22-1: Block 2 commit U2 -> Block 3 sandbox & commit mounts U2 as read-only anchor with 0 endpoint errors and never re-places U2', async () => {
  clearSchSandboxCache();
  const dir = mkdtempSync(path.join(tmpdir(), 'v22-crossblock-'));
  try {
    const devU2 = {
      uuid: 'dev-u2',
      libraryUuid: 'lib-sys',
      name: 'GD32L233C8T6',
      supplierId: 'C2935998',
      symbolUuid: 'sym-u2',
      geometry: MCU_U2_GEOM,
    };
    const devY1 = {
      uuid: 'dev-y1',
      libraryUuid: 'lib-sys',
      name: '32.768kHz',
      supplierId: 'C32346',
      symbolUuid: 'sym-2pin',
      geometry: PASSIVE_2PIN_GEOM,
    };
    const devCap = {
      uuid: 'dev-cap',
      libraryUuid: 'lib-sys',
      name: '12pF',
      supplierId: 'C1547',
      symbolUuid: 'sym-2pin',
      geometry: PASSIVE_2PIN_GEOM,
    };

    const bridge = createStatefulCommitBridge('pg-t2', 'T2_MCU', [devU2, devY1, devCap]);

    const cached = {
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
      normalizedNets: [
        { name: 'LSE_IN', pins: ['Y1.1', 'C21.1', 'U2.3'] },
        { name: 'LSE_OUT', pins: ['Y1.2', 'C22.1', 'U2.4'] },
        { name: 'MCU_VREF_FILT', pins: ['C13.1', 'U2.9'] },
      ],
      slotByRef: new Map([
        ['U2', { ref: 'U2', x: 800, y: 500, rotation: 0 }],
        // Deliberately placed right beside U2's left pins (inside Block 2's outer frame + gap margin!)
        ['Y1', { ref: 'Y1', x: 640, y: 510, rotation: 270 }],
        ['C21', { ref: 'C21', x: 560, y: 550, rotation: 270 }],
        ['C22', { ref: 'C22', x: 560, y: 470, rotation: 270 }],
        ['C13', { ref: 'C13', x: 640, y: 440, rotation: 270 }],
      ]),
      geomByRef: new Map([
        ['U2', MCU_U2_GEOM],
        ['Y1', PASSIVE_2PIN_GEOM],
        ['C21', PASSIVE_2PIN_GEOM],
        ['C22', PASSIVE_2PIN_GEOM],
        ['C13', PASSIVE_2PIN_GEOM],
      ]),
      specByRef: new Map([
        ['U2', { ref: 'U2', lcsc: 'C2935998', eda_device_uuid: 'dev-u2', library_uuid: 'lib-sys', value: 'GD32L233' }],
        ['Y1', { ref: 'Y1', lcsc: 'C32346', eda_device_uuid: 'dev-y1', library_uuid: 'lib-sys', value: '32.768kHz' }],
        ['C21', { ref: 'C21', lcsc: 'C1547', eda_device_uuid: 'dev-cap', library_uuid: 'lib-sys', value: '12pF' }],
        ['C22', { ref: 'C22', lcsc: 'C1547', eda_device_uuid: 'dev-cap', library_uuid: 'lib-sys', value: '12pF' }],
        ['C13', { ref: 'C13', lcsc: 'C1547', eda_device_uuid: 'dev-cap', library_uuid: 'lib-sys', value: '100nF' }],
      ]),
      deviceByRef: new Map([
        ['U2', devU2],
        ['Y1', devY1],
        ['C21', devCap],
        ['C22', devCap],
        ['C13', devCap],
      ]),
      pageName: 'T2_MCU',
      pageUuid: 'pg-t2',
      createdAt: Date.now(),
    };

    // --- Step 1: Block 2 sandbox & commit U2 ---
    const sb2 = await sandboxSchBlock({
      target_page: 'T2_MCU',
      block_id: 2,
      refs: ['U2'],
      work: [
        { name: 'VDD_SYS', kind: 'flags', pins: ['U2.1'] },
        { name: 'GND', kind: 'flags', pins: ['U2.2'] },
      ],
      cached_blueprint: cached,
      cwd: dir,
    });
    assert.equal(sb2.ok, true);
    assert.equal(sb2.clean, true, `Block 2 sandbox must be clean, got: ${JSON.stringify(sb2.issues)}`);

    const cm2 = await commitSchBlockSandbox(bridge, {
      target_page: 'T2_MCU',
      block_id: 2,
      refs: ['U2'],
      cwd: dir,
    });
    assert.equal(cm2.ok, true, `Block 2 commit failed: ${JSON.stringify(cm2)}`);
    assert.equal(cm2.placed_count, 1);
    assert.equal(cm2.committed_mode, 'exact_sandbox');

    // Committed component registry must record U2 with real world pin coordinates
    const committedBlock2 = getCommittedBlockComponents('pg-t2').get(2);
    assert.ok(committedBlock2 && committedBlock2.length === 1 && committedBlock2[0].ref === 'U2');
    const u2Pin3 = committedBlock2[0].pins.find((p) => p.pinNumber === '3');
    const u2Pin4 = committedBlock2[0].pins.find((p) => p.pinNumber === '4');
    const u2Pin9 = committedBlock2[0].pins.find((p) => p.pinNumber === '9');
    assert.deepEqual({ x: u2Pin3.x, y: u2Pin3.y }, { x: 740, y: 520 });
    assert.deepEqual({ x: u2Pin4.x, y: u2Pin4.y }, { x: 740, y: 500 });
    assert.deepEqual({ x: u2Pin9.x, y: u2Pin9.y }, { x: 740, y: 470 });

    // --- Step 2: Block 3 sandbox connecting Y1/C21/C22/C13 directly to U2.3 / U2.4 / U2.9 ---
    const sb3 = await sandboxSchBlock({
      target_page: 'T2_MCU',
      block_id: 3,
      refs: ['Y1', 'C21', 'C22', 'C13'],
      work: [
        { name: 'LSE_IN', kind: 'nets', pins: ['Y1.1', 'C21.1', 'U2.3'] },
        { name: 'LSE_OUT', kind: 'nets', pins: ['Y1.2', 'C22.1', 'U2.4'] },
        { name: 'MCU_VREF_FILT', kind: 'nets', pins: ['C13.1', 'U2.9'] },
        { name: 'GND', kind: 'flags', pins: ['C21.2', 'C22.2', 'C13.2'] },
      ],
      overrides: [
        { ref: 'Y1', x: 640, y: 510, rotation: 270 },
        { ref: 'C21', x: 520, y: 530, rotation: 270 },
        { ref: 'C22', x: 520, y: 450, rotation: 270 },
        { ref: 'C13', x: 640, y: 430, rotation: 270 },
      ],
      cached_blueprint: cached,
      cwd: dir,
    });

    assert.equal(sb3.ok, true);
    assert.ok(
      !sb3.issues.some((s) => s.includes('未找到端点')),
      `Must have 0 '未找到端点' errors, got: ${JSON.stringify(sb3.issues)}`,
    );
    assert.equal(sb3.clean, true, `Block 3 sandbox must be clean=true, got: ${JSON.stringify(sb3.issues)}`);
    assert.ok(
      Array.isArray(sb3.cross_block_warnings) && sb3.cross_block_warnings.length >= 1,
      `Cross-block exemption must surface non-blocking cross_block_warnings, got: ${JSON.stringify(sb3.cross_block_warnings)}`,
    );
    assert.deepEqual(sb3.external_anchors, ['U2']);
    assert.deepEqual(
      sb3.placements.map((p) => p.ref),
      ['Y1', 'C21', 'C22', 'C13'],
      'placements must contain ONLY Block 3 components (never U2)',
    );
    assert.equal(sb3.counts.components, 4);
    assert.ok(sb3.counts.wires >= 3, 'Must route cross-block wires to U2');

    // Block 3 must NOT be pushed far to the right of U2 by avoid_committed!
    const y1Pl = sb3.placements.find((p) => p.ref === 'Y1');
    assert.ok(y1Pl && y1Pl.x === 640, `Y1 should remain right beside U2.3/U2.4 at x=640, got x=${y1Pl?.x}`);

    // --- Step 3: Block 3 commit places ONLY Block 3 parts and lands all cross-block wires ---
    const cm3 = await commitSchBlockSandbox(bridge, {
      target_page: 'T2_MCU',
      block_id: 3,
      refs: ['Y1', 'C21', 'C22', 'C13'],
      cwd: dir,
    });
    assert.equal(cm3.ok, true, `Block 3 commit failed: ${JSON.stringify(cm3)}`);
    assert.notEqual(cm3.blocked_by_sandbox, true);
    assert.equal(cm3.placed_count, 4);
    assert.equal(cm3.committed_mode, 'exact_sandbox');
    assert.ok(cm3.wires_created >= 3);

    // U2 MUST NEVER be placed a second time!
    const u2Placements = bridge.createdPartLog.filter((p) => p.ref === 'U2');
    assert.equal(u2Placements.length, 1, `U2 must be placed exactly once across Block 2+3, got ${u2Placements.length}`);
    assert.equal(bridge.canvasParts.length, 5, 'Canvas must hold exactly 5 parts (U2 + Y1 + C21 + C22 + C13)');

    // Verify all 3 cross-block nets physically reach U2.3 / U2.4 / U2.9 on the live canvas!
    const y1Live = bridge.canvasParts.find((p) => p.designator === 'Y1');
    const c13Live = bridge.canvasParts.find((p) => p.designator === 'C13');
    const y1Pins = bridge.pinsByPid.get(y1Live.primitiveId);
    const c13Pins = bridge.pinsByPid.get(c13Live.primitiveId);
    const y1p1 = y1Pins.find((p) => p.pinNumber === '1');
    const y1p2 = y1Pins.find((p) => p.pinNumber === '2');
    const c13p1 = c13Pins.find((p) => p.pinNumber === '1');

    assert.equal(
      pointsConnectedByWires(bridge.createdWires, y1p1, u2Pin3),
      true,
      'Live canvas wires must physically connect Y1.1 <-> U2.3 (LSE_IN)',
    );
    assert.equal(
      pointsConnectedByWires(bridge.createdWires, y1p2, u2Pin4),
      true,
      'Live canvas wires must physically connect Y1.2 <-> U2.4 (LSE_OUT)',
    );
    assert.equal(
      pointsConnectedByWires(bridge.createdWires, c13p1, u2Pin9),
      true,
      'Live canvas wires must physically connect C13.1 <-> U2.9 (MCU_VREF_FILT)',
    );
  } finally {
    clearSchSandboxCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Cross-Block Edge Cases: Minimal Pin-Side Nudge, align.to, live_committed_components,
//    Uncommitted External Anchor Hint, and External Body Intrusion Guard
// ===========================================================================

test('v22-2: cross-block sandbox handles minimal nudge, align.to, live_committed_components, missing anchor hint & anchor body cross', async () => {
  clearSchSandboxCache();
  const dir = mkdtempSync(path.join(tmpdir(), 'v22-cross-edge-'));
  try {
    const u2Committed = {
      ref: 'U2',
      primitiveId: 'live_u2',
      x: 800,
      y: 500,
      rotation: 0,
      mirror: false,
      displayName: 'GD32L233',
      bodyBBox: { minX: 750, minY: 440, maxX: 850, maxY: 560 },
      fullBBox: { minX: 740, minY: 440, maxX: 860, maxY: 560 },
      pins: MCU_U2_GEOM.pins.map((p) => ({
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: 800 + p.x,
        y: 500 + p.y,
        rotation: p.rotation,
      })),
    };

    const makeCached = (slots) => ({
      blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
      normalizedNets: [
        { name: 'LSE_IN', pins: ['Y1.1', 'U2.3'] },
        { name: 'LSE_OUT', pins: ['Y1.2', 'U2.4'] },
      ],
      slotByRef: new Map(slots.map((s) => [s.ref, s])),
      geomByRef: new Map([
        ['U2', MCU_U2_GEOM],
        ['Y1', PASSIVE_2PIN_GEOM],
        ['C13', PASSIVE_2PIN_GEOM],
      ]),
      specByRef: new Map([
        ['Y1', { ref: 'Y1', value: '32.768kHz' }],
        ['C13', { ref: 'C13', value: '100nF' }],
      ]),
      deviceByRef: new Map(),
      pageName: 'T2_Edge',
      pageUuid: 'pg-edge',
      createdAt: Date.now(),
    });

    // (2a) Uncommitted U2 (not in committedComponentsByPage, no live_committed_components):
    //      must surface clear actionable 外部跨块锚点缺失 hint!
    const sbMissing = await sandboxSchBlock({
      target_page: 'T2_Edge',
      block_id: 3,
      refs: ['Y1'],
      work: [
        { name: 'LSE_IN', kind: 'nets', pins: ['Y1.1', 'U2.3'] },
        { name: 'LSE_OUT', kind: 'nets', pins: ['Y1.2', 'U2.4'] },
      ],
      cached_blueprint: makeCached([
        { ref: 'U2', x: 800, y: 500, rotation: 0 },
        { ref: 'Y1', x: 640, y: 510, rotation: 270 },
      ]),
      cwd: dir,
    });
    assert.equal(sbMissing.clean, false);
    assert.ok(
      sbMissing.issues.some((s) => s.includes('外部跨块锚点缺失') && s.includes('U2')),
      `Expected actionable 外部跨块锚点缺失 issue for U2, got: ${JSON.stringify(sbMissing.issues)}`,
    );

    // (2b) Legacy-placed U2 supplied via live_committed_components succeeds cleanly!
    const sbLiveFallback = await sandboxSchBlock({
      target_page: 'T2_Edge',
      block_id: 3,
      refs: ['Y1'],
      work: [
        { name: 'LSE_IN', kind: 'nets', pins: ['Y1.1', 'U2.3'] },
        { name: 'LSE_OUT', kind: 'nets', pins: ['Y1.2', 'U2.4'] },
      ],
      live_committed_components: [u2Committed],
      cached_blueprint: makeCached([{ ref: 'Y1', x: 640, y: 510, rotation: 270 }]),
      cwd: dir,
    });
    assert.equal(sbLiveFallback.clean, true, `live_committed_components should be clean, got: ${JSON.stringify(sbLiveFallback.issues)}`);
    assert.deepEqual(sbLiveFallback.external_anchors, ['U2']);

    // Now record Block 2 into committed registry
    recordCommittedBlockBBox('pg-edge', 2, { minX: 700, minY: 400, maxX: 900, maxY: 620 });
    recordCommittedBlockComponents('pg-edge', 2, [u2Committed]);

    // (2c) Draft slot overlapping U2 body (x=760) WITHOUT overrides -> nudges LEFT along U2.3/U2.4 exit side (NOT flung > 980!)
    const sbNudge = await sandboxSchBlock({
      target_page: 'T2_Edge',
      block_id: 4,
      refs: ['Y1'],
      work: [
        { name: 'LSE_IN', kind: 'nets', pins: ['Y1.1', 'U2.3'] },
        { name: 'LSE_OUT', kind: 'nets', pins: ['Y1.2', 'U2.4'] },
      ],
      cached_blueprint: makeCached([{ ref: 'Y1', x: 760, y: 510, rotation: 270 }]),
      cwd: dir,
    });
    assert.equal(sbNudge.clean, true, `Minimal pin-side nudge should be clean, got: ${JSON.stringify(sbNudge.issues)}`);
    assert.ok(sbNudge.shifted_from_committed && sbNudge.shifted_from_committed.dx < 0, `Expected leftward nudge, got ${JSON.stringify(sbNudge.shifted_from_committed)}`);
    assert.ok(sbNudge.placements[0].x < 750 && sbNudge.placements[0].x >= 600, `Y1 should nudge cleanly beside U2 left side, got x=${sbNudge.placements[0].x}`);

    // (2d) overrides[].align.to referencing U2.9 aligns C13 cleanly off U2.9!
    const sbAlign = await sandboxSchBlock({
      target_page: 'T2_Edge',
      block_id: 5,
      refs: ['C13'],
      work: [
        { name: 'MCU_VREF_FILT', kind: 'nets', pins: ['C13.1', 'U2.9'] },
        { name: 'GND', kind: 'flags', pins: ['C13.2'] },
      ],
      overrides: [{ ref: 'C13', rotation: 270, align: { my_pin: '1', to: 'U2.9', gap: 80 } }],
      cached_blueprint: makeCached([{ ref: 'C13', x: 200, y: 200, rotation: 270 }]),
      cwd: dir,
    });
    assert.equal(sbAlign.clean, true, `align.to U2.9 should be clean, got: ${JSON.stringify(sbAlign.issues)}`);
    const c13Pin1 = sbAlign.placements[0].pins.find((p) => p.number === '1');
    assert.deepEqual({ x: c13Pin1.x, y: c13Pin1.y }, { x: 660, y: 470 });

    // (2e) Manual wire slicing straight through external anchor U2 body MUST trigger body_cross!
    const sbBodyCross = await sandboxSchBlock({
      target_page: 'T2_Edge',
      block_id: 6,
      refs: ['C13'],
      work: [
        { name: 'MCU_VREF_FILT', kind: 'nets', pins: ['C13.1', 'U2.9'] },
        { name: 'GND', kind: 'flags', pins: ['C13.2'] },
      ],
      overrides: [{ ref: 'C13', x: 920, y: 450, rotation: 270 }],
      wire_paths: [
        {
          net: 'MCU_VREF_FILT',
          points: [
            [920, 470],
            [740, 470], // cuts straight across U2 bodyBBox [750..850, 440..560]!
          ],
        },
      ],
      cached_blueprint: makeCached([{ ref: 'C13', x: 920, y: 450, rotation: 270 }]),
      cwd: dir,
    });
    assert.equal(sbBodyCross.clean, false);
    assert.ok(
      sbBodyCross.issues.some((s) => s.includes('穿过器件 U2 本体')),
      `Expected wire body intrusion against external anchor U2, got: ${JSON.stringify(sbBodyCross.issues)}`,
    );
  } finally {
    clearSchSandboxCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. Downward 270° Pin VCC Flag Side-Hook Upright (rot=0°), Explicit orientation:'down',
//    Explicit rotation, Negative Rails (-5V/VEE), and Blocked Fallback
// ===========================================================================

test('v22-3: downward 270° pin (Q2.2) auto-hooks VCC upright rot=0° while respecting orientation:down, explicit rotation, negative rails & blocked fallback', async () => {
  clearSchSandboxCache();
  const dir = mkdtempSync(path.join(tmpdir(), 'v22-down-vcc-'));
  try {
    // (3a) Sandbox test on Q2 (3-pin P-MOSFET, S pin Q2.2 pointing 270° DOWN) with VDD_SYS:
    //      must side-hook UP to rot=0° with clean=true and ZERO 倒置电源符 warning!
    const sbQ2 = await sandboxSchBlock({
      target_page: 'T2_Power',
      block_id: 2,
      refs: ['Q2'],
      work: [
        { name: 'VDD_SYS', kind: 'flags', pins: ['Q2.2'] },
        { name: 'LOAD_EN', kind: 'ports', pins: ['Q2.1'], dir: 'IN' },
        { name: 'VDD_SENS', kind: 'ports', pins: ['Q2.3'], dir: 'OUT' },
      ],
      cached_blueprint: {
        blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
        normalizedNets: [],
        slotByRef: new Map([['Q2', { ref: 'Q2', x: 600, y: 500, rotation: 0 }]]),
        geomByRef: new Map([['Q2', PMOS_DOWN_S_GEOM]]),
        specByRef: new Map([['Q2', { ref: 'Q2', value: 'AO3401A' }]]),
        deviceByRef: new Map(),
        pageName: 'T2_Power',
        pageUuid: 'pg-q2',
        createdAt: Date.now(),
      },
      cwd: dir,
    });
    assert.equal(sbQ2.ok, true);
    assert.equal(
      sbQ2.clean,
      true,
      `Q2 downward S pin with VDD_SYS must auto side-hook upright with clean=true, got: ${JSON.stringify(sbQ2.issues)}`,
    );
    assert.ok(
      !sbQ2.issues.some((s) => s.includes('倒置电源符')),
      `Must have 0 倒置电源符 warnings, got: ${JSON.stringify(sbQ2.issues)}`,
    );

    // Helper for direct connectSchematicNets testing on custom mock bridge
    const makeFlagBridge = (parts, pinsMap) => {
      const wires = [];
      const flags = [];
      let seq = 1;
      return {
        wires,
        flags,
        async callEda(method, args = []) {
          if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') {
            return {
              uuid: 'pg-flag',
              name: 'FlagTest',
              showTitleBlock: false,
              titleBlockData: { Size: { value: 'A3' }, Width: { value: 1655 }, Height: { value: 1170 } },
            };
          }
          if (method === 'sch_PrimitiveComponent.getAll') return parts;
          if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return pinsMap[args[0]] ?? [];
          if (method === 'sch_PrimitiveWire.getAll') return wires;
          if (method === 'sch_PrimitiveWire.create') {
            const w = { primitiveId: `w${seq++}`, line: args[0], net: args[1] ?? '' };
            wires.push(w);
            return w;
          }
          if (method === 'sch_PrimitiveComponent.createNetFlag') {
            const storedRot = normalizeRotation90((360 - Number(args[4] ?? 0)) % 360);
            const f = {
              primitiveId: `f${seq++}`,
              ident: args[0],
              net: args[1],
              x: roundHalf(Number(args[2] ?? 0)),
              y: roundHalf(Number(args[3] ?? 0)),
              rotation: storedRot,
            };
            flags.push(f);
            return f;
          }
          return true;
        },
      };
    };

    const q2Parts = [{ primitiveId: 'pQ2', componentType: 'part', designator: 'Q2', x: 600, y: 500, rotation: 0 }];
    const q2Pins = {
      pQ2: [
        { pinNumber: '1', pinName: 'G', x: 570, y: 500, rotation: 180 },
        { pinNumber: '2', pinName: 'S', x: 600, y: 470, rotation: 270 },
        { pinNumber: '3', pinName: 'D', x: 630, y: 500, rotation: 0 },
      ],
    };

    // (3b) Direct connectSchematicNets: auto mode -> upright rot=0° VCC via orthogonal side-hook!
    const bAuto = makeFlagBridge(q2Parts, q2Pins);
    const rAuto = await connectSchematicNets(bAuto, {
      use_draft_judge: false,
      flags: [{ pin: 'Q2.2', net: 'VDD_SYS' }],
    });
    assert.equal(rAuto.ok, true, `Auto Q2.2 VDD_SYS failed: ${JSON.stringify(rAuto.errors)}`);
    assert.equal(bAuto.flags.length, 1);
    assert.equal(
      bAuto.flags[0].rotation,
      0,
      `Auto downward Q2.2 VDD_SYS must be upright rot=0°, got ${JSON.stringify(bAuto.flags[0])}`,
    );
    assert.notEqual(bAuto.flags[0].x, 600, 'Side-hook should shift horizontally clear of Q2 body');
    assert.equal(
      pointsConnectedByWires(bAuto.wires, { x: 600, y: 470 }, { x: bAuto.flags[0].x, y: bAuto.flags[0].y }),
      true,
      'Orthogonal side-hook wire must physically connect Q2.2 to upright VDD_SYS flag',
    );

    // (3c) Explicit orientation: 'down' MUST be strictly respected (rot=180° straight downward)!
    const bDown = makeFlagBridge(q2Parts, q2Pins);
    const rDown = await connectSchematicNets(bDown, {
      use_draft_judge: false,
      flags: [{ pin: 'Q2.2', net: 'VDD_SYS', orientation: 'down' }],
    });
    assert.equal(rDown.ok, true, `Explicit orientation:down failed: ${JSON.stringify(rDown.errors)}`);
    assert.equal(bDown.flags.length, 1);
    assert.equal(
      bDown.flags[0].rotation,
      180,
      `Explicit orientation:'down' must stay rot=180°, got ${JSON.stringify(bDown.flags[0])}`,
    );
    assert.equal(bDown.flags[0].x, 600, 'Explicit orientation:down must drop straight below pin');

    // (3d) Explicit rotation: 180 MUST also be strictly respected!
    const bExplicitRot = makeFlagBridge(q2Parts, q2Pins);
    const rExplicitRot = await connectSchematicNets(bExplicitRot, {
      use_draft_judge: false,
      flags: [{ pin: 'Q2.2', net: 'VDD_SYS', rotation: 180 }],
    });
    assert.equal(rExplicitRot.ok, true);
    assert.equal(bExplicitRot.flags[0].rotation, 180, 'Explicit rotation:180 must be preserved');

    // (3e) Negative power rails (-5V & VEE) on downward 270° pin MUST remain downward rot=180° (and clean in sandbox)!
    const u3Parts = [{ primitiveId: 'pU3', componentType: 'part', designator: 'U3', x: 600, y: 500, rotation: 0 }];
    const u3Pins = {
      pU3: OPAMP_VEE_GEOM.pins.map((p) => ({
        pinNumber: p.pinNumber,
        pinName: p.pinName,
        x: 600 + p.x,
        y: 500 + p.y,
        rotation: p.rotation,
      })),
    };
    for (const negNet of ['-5V', 'VEE']) {
      const bNeg = makeFlagBridge(u3Parts, u3Pins);
      const rNeg = await connectSchematicNets(bNeg, {
        use_draft_judge: false,
        flags: [{ pin: 'U3.4', net: negNet }],
      });
      assert.equal(rNeg.ok, true);
      assert.equal(
        bNeg.flags[0].rotation,
        180,
        `Negative rail ${negNet} on downward 270° pin must legally point DOWN (rot=180°), got ${bNeg.flags[0].rotation}`,
      );
    }

    const sbNeg = await sandboxSchBlock({
      target_page: 'T2_NegRail',
      block_id: 7,
      refs: ['U3'],
      work: [
        { name: '-5V', kind: 'flags', pins: ['U3.4'] },
        { name: '+5V', kind: 'flags', pins: ['U3.5'] },
      ],
      cached_blueprint: {
        blueprint: { wiring_guide: { power_flags: [], net_ports: [], direct_wires: [] } },
        normalizedNets: [],
        slotByRef: new Map([['U3', { ref: 'U3', x: 600, y: 500, rotation: 0 }]]),
        geomByRef: new Map([['U3', OPAMP_VEE_GEOM]]),
        specByRef: new Map([['U3', { ref: 'U3', value: 'OPA2376' }]]),
        deviceByRef: new Map(),
        pageName: 'T2_NegRail',
        pageUuid: 'pg-neg',
        createdAt: Date.now(),
      },
      cwd: dir,
    });
    assert.equal(sbNeg.clean, true, `Negative rail -5V downward must be clean in sandbox, got: ${JSON.stringify(sbNeg.issues)}`);

    // (3f) Blocked fallback: when left & right corridors below Q2.2 are walled off by foreign component bodies,
    //      placeSinglePinFlag falls back cleanly to straight downward rot=180° instead of failing!
    const walledParts = [
      ...q2Parts,
      // Giant wall immediately left (x=540..590, y=400..540) and immediately right (x=610..660, y=400..540)
      { primitiveId: 'pWallL', componentType: 'part', designator: 'U98', x: 565, y: 470, rotation: 0 },
      { primitiveId: 'pWallR', componentType: 'part', designator: 'U99', x: 635, y: 470, rotation: 0 },
    ];
    const walledPins = {
      ...q2Pins,
      pWallL: [
        { pinNumber: '1', pinName: 'A', x: 540, y: 530, rotation: 180 },
        { pinNumber: '2', pinName: 'B', x: 590, y: 400, rotation: 0 },
      ],
      pWallR: [
        { pinNumber: '1', pinName: 'A', x: 610, y: 530, rotation: 180 },
        { pinNumber: '2', pinName: 'B', x: 660, y: 400, rotation: 0 },
      ],
    };
    const bWall = makeFlagBridge(walledParts, walledPins);
    const rWall = await connectSchematicNets(bWall, {
      use_draft_judge: false,
      flags: [{ pin: 'Q2.2', net: 'VDD_SYS' }],
    });
    assert.equal(rWall.ok, true, `Blocked fallback should still succeed cleanly: ${JSON.stringify(rWall.errors)}`);
    assert.equal(bWall.flags.length, 1);
    assert.equal(bWall.flags[0].rotation, 180, 'When all U-hook paths are blocked, must cleanly fall back to rot=180°');
  } finally {
    clearSchSandboxCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
