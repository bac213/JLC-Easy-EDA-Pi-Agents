/**
 * V7 PCB Macro Refiner (`ref4_damped`), Polygon/Chamfered Board Outlines,
 * `has_sch` Schematic Priors, Out-of-Board Pseudo-Lock Recovery, and
 * APM32F4 Elongated Header (`J2` 61.3×5.4mm) Real-ONNX Integration Tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  boxInsideBoardPolygonNm,
  buildBoardVoidObstaclesNm,
  buildOutlinePolygonSourceMil,
  estimateRecommendedBoardSizesMm,
  parseEasyEdaArcSegmentNm,
  parseEasyEdaLineSegmentNm,
  parseEasyEdaPolygonSourceNm,
  rasterizeBoardOccupancyGrid,
  stitchOutlinePathsToLoopsNm,
} from '../dist/pcb/boardGeometry.js';
import {
  buildMacroFloorplanDraft,
  loadSchematicLayoutHints,
  saveSchematicLayoutHints,
} from '../dist/pcb/floorplanService.js';
import { buildGuillotinePartition } from '../dist/pcb/macroRefiner.js';
import { buildBriefModulesFromPcbBrief, reconcileBriefVsPcb } from '../dist/pcb/macroWorkOrder.js';
import { PcbGateSchedulerRegistry } from '../dist/scheduler/pcbGateScheduler.js';
import { legalizePcbLayoutWithRustWorker } from '../dist/pcb/rustCoreBridge.js';

const MM = 1_000_000;

function makePin(compId, number, net, xMm, yMm, layer = 1) {
  return {
    id: `${compId}_p${number}`,
    number: String(number),
    net,
    layer,
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    bounds: {
      minXNm: Math.round((xMm - 0.3) * MM),
      minYNm: Math.round((yMm - 0.3) * MM),
      maxXNm: Math.round((xMm + 0.3) * MM),
      maxYNm: Math.round((yMm + 0.3) * MM),
    },
  };
}

function makePart({ id, ref, name, xMm, yMm, wMm, hMm, rotation = 0, fixed = false, addIntoBom = true, pins = [] }) {
  const bounds = {
    minXNm: Math.round((xMm - wMm / 2) * MM),
    minYNm: Math.round((yMm - hMm / 2) * MM),
    maxXNm: Math.round((xMm + wMm / 2) * MM),
    maxYNm: Math.round((yMm + hMm / 2) * MM),
  };
  return {
    id,
    ref,
    name,
    layer: 1,
    rotation,
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    fixed,
    addIntoBom,
    frame: bounds,
    bounds,
    pins,
  };
}

test('1. boardGeometry: rounded_rect, chamfered_rect, stitched L-shaped polygon + hole, 8x8 occupancy grid & BoardVoid obstacles', () => {
  // Rounded rectangle 80x45mm with R=3mm
  const roundSrc = buildOutlinePolygonSourceMil({
    shape: 'rounded_rect',
    widthMm: 80,
    heightMm: 45,
    originXMm: 0,
    originYMm: 0,
    cornerMm: 3.0,
  });
  assert.equal(roundSrc[0], 'R');
  const parsedRound = parseEasyEdaPolygonSourceNm(roundSrc);
  assert.ok(parsedRound && parsedRound.closed);
  assert.equal(parsedRound.kind, 'rounded_rect');
  assert.ok(parsedRound.points.length >= 16);

  // 45° Chamfered rectangle 80x45mm with C=5mm -> 8 vertices + corner void obstacles
  const chamSrc = buildOutlinePolygonSourceMil({
    shape: 'chamfered_rect',
    widthMm: 80,
    heightMm: 45,
    originXMm: 0,
    originYMm: 0,
    cornerMm: 5.0,
  });
  const parsedCham = parseEasyEdaPolygonSourceNm(chamSrc);
  assert.ok(parsedCham && parsedCham.closed);
  assert.equal(parsedCham.kind, 'polygon');
  assert.equal(parsedCham.points.length, 8);
  const stitchedCham = stitchOutlinePathsToLoopsNm([parsedCham]);
  assert.ok(stitchedCham && stitchedCham.allClosed);
  // Area = 80*45 - 4 * (0.5 * 5 * 5) = 3600 - 50 = 3550 mm²
  assert.ok(Math.abs(stitchedCham.areaMm2 - 3550) < 5, `expected ~3550 mm², got ${stitchedCham.areaMm2}`);

  // Stitched L-shaped irregular polygon from 6 separate Line segments + interior circular hole
  const mm2mil = (m) => m / 0.0254;
  const lSegs = [
    parseEasyEdaLineSegmentNm(mm2mil(0), mm2mil(0), mm2mil(40), mm2mil(0)),
    parseEasyEdaLineSegmentNm(mm2mil(40), mm2mil(0), mm2mil(40), mm2mil(-20)),
    parseEasyEdaLineSegmentNm(mm2mil(40), mm2mil(-20), mm2mil(80), mm2mil(-20)),
    parseEasyEdaLineSegmentNm(mm2mil(80), mm2mil(-20), mm2mil(80), mm2mil(-45)),
    parseEasyEdaLineSegmentNm(mm2mil(80), mm2mil(-45), mm2mil(0), mm2mil(-45)),
    parseEasyEdaLineSegmentNm(mm2mil(0), mm2mil(-45), mm2mil(0), mm2mil(0)),
  ];
  const holeCircle = parseEasyEdaPolygonSourceNm(['CIRCLE', mm2mil(20), mm2mil(-30), mm2mil(4)]);
  const stitchedL = stitchOutlinePathsToLoopsNm([...lSegs, holeCircle]);
  assert.ok(stitchedL && stitchedL.allClosed);
  assert.equal(stitchedL.kind, 'polygon');
  assert.equal(stitchedL.holes.length, 1);
  // L-shape bbox is [0..80] x [-45..0]; top-right quadrant [40..80] x [-20..0] is exterior void!
  const grid8 = rasterizeBoardOccupancyGrid(stitchedL.bbox, stitchedL.outer, stitchedL.holes, 8);
  assert.equal(grid8.length, 64);
  // Top-right corner cell (row 7 = near maxY=0, col 7 = near maxX=80) MUST be 0.0 (void)
  assert.equal(grid8[7 * 8 + 7], 0.0, 'Top-right notch cell of L-shape must have 0 occupancy');
  // Bottom-left cell (row 0 = near minY=-45, col 0 = near minX=0) MUST be 1.0 (inside board)
  assert.equal(grid8[0 * 8 + 0], 1.0, 'Bottom-left cell of L-shape must be 1.0 occupancy');

  // Box inside notch must FAIL boxInsideBoardPolygonNm; box inside lower wing must PASS
  const notchBox = { minXNm: 50 * MM, minYNm: -15 * MM, maxXNm: 70 * MM, maxYNm: -5 * MM };
  assert.equal(boxInsideBoardPolygonNm(notchBox, stitchedL.outer, stitchedL.holes, 0), false);
  const validBox = { minXNm: 50 * MM, minYNm: -40 * MM, maxXNm: 70 * MM, maxYNm: -25 * MM };
  assert.equal(boxInsideBoardPolygonNm(validBox, stitchedL.outer, stitchedL.holes, 0), true);

  // Void obstacles cover the L-shape notch & interior hole without blocking valid interior
  const voids = buildBoardVoidObstaclesNm(stitchedL.bbox, stitchedL.outer, stitchedL.holes);
  assert.ok(voids.length > 0, 'L-shape board must synthesize non-empty void keepout obstacles');
  // Ensure none of the void boxes overlap validBox
  for (const v of voids) {
    const overlapsValid = !(v.maxXNm <= validBox.minXNm || validBox.maxXNm <= v.minXNm || v.maxYNm <= validBox.minYNm || validBox.maxYNm <= v.minYNm);
    assert.equal(overlapsValid, false, 'BoardVoid obstacle must never encroach on valid board interior');
  }

  // Arc segment parsing
  const arcSeg = parseEasyEdaArcSegmentNm(mm2mil(0), mm2mil(0), mm2mil(10), mm2mil(10), 90);
  assert.ok(arcSeg && arcSeg.points.length >= 4);

  // Recommended board sizes
  const recs = estimateRecommendedBoardSizesMm(1058, 61.3);
  assert.equal(recs.length, 3);
  assert.ok(recs.every((r) => r.widthMm >= 75 && r.heightMm >= 25));
});

test('2. Rust eda-core-cli LEGALIZE natively enforces BPOLY/BHOLE on L-shaped irregular polygon', async () => {
  // L-shaped board: [0,0]->[40,0]->[40,-20]->[80,-20]->[80,-45]->[0,-45] (CCW)
  const outerPolygon = [
    { xNm: 0, yNm: -45 * MM },
    { xNm: 80 * MM, yNm: -45 * MM },
    { xNm: 80 * MM, yNm: -20 * MM },
    { xNm: 40 * MM, yNm: -20 * MM },
    { xNm: 40 * MM, yNm: 0 },
    { xNm: 0, yNm: 0 },
  ];
  // 2a. Negative check: an unlocked part at (60, -10) with small search radius (5mm) is INSIDE usable rect
  // [0..80, -45..0], so ONLY BPOLY rejects it as no_legal (nearest valid L-interior is 14.5mm away)!
  const trappedInNotch = await legalizePcbLayoutWithRustWorker({
    usable: { minXNm: 0, minYNm: -45 * MM, maxXNm: 80 * MM, maxYNm: 0 },
    outerPolygon,
    edgeClearanceNm: 500_000,
    partClearanceNm: 500_000,
    gridNm: 1_000_000,
    searchRadiusNm: 5 * MM,
    obstacles: [],
    parts: [
      {
        id: 'U_trapped_notch',
        proposedOrigin: { xNm: 60 * MM, yNm: -10 * MM },
        proposedPose: 0,
        legalPoseMask: 1,
        locked: false,
        isThroughHole: false,
        localCourtyard: { minXNm: -4 * MM, minYNm: -4 * MM, maxXNm: 4 * MM, maxYNm: 4 * MM },
        allowBottomFlip: false,
        pads: [],
      },
    ],
  });
  assert.ok(trappedInNotch, 'Rust eda-core-cli binary must be available');
  assert.equal(trappedInNotch.status, 'no_legal', 'Part trapped inside exterior L-notch MUST be rejected by BPOLY');

  // 2b. Positive check: an unlocked part proposed inside the exterior notch is pushed into valid L interior
  const rustRes = await legalizePcbLayoutWithRustWorker({
    usable: { minXNm: 0, minYNm: -45 * MM, maxXNm: 80 * MM, maxYNm: 0 },
    outerPolygon,
    edgeClearanceNm: 500_000,
    partClearanceNm: 500_000,
    gridNm: 1_000_000,
    searchRadiusNm: 25 * MM,
    obstacles: [],
    parts: [
      {
        id: 'U_notch',
        // Proposed inside exterior L-shape notch (48, -16) -> Rust MUST push it into valid L interior!
        proposedOrigin: { xNm: 48 * MM, yNm: -16 * MM },
        proposedPose: 0,
        legalPoseMask: 1,
        locked: false,
        isThroughHole: false,
        localCourtyard: { minXNm: -4 * MM, minYNm: -4 * MM, maxXNm: 4 * MM, maxYNm: 4 * MM },
        allowBottomFlip: false,
        pads: [],
      },
    ],
  });
  assert.ok(rustRes, 'Rust eda-core-cli binary must be available');
  assert.equal(rustRes.status, 'feasible', `Rust polygon legalize failed: ${rustRes.violations?.join('; ')}`);
  const placed = rustRes.placements[0];
  assert.ok(placed, 'U_notch must be placed');
  assert.equal(
    boxInsideBoardPolygonNm(placed.worldCourtyard, outerPolygon, [], 400_000),
    true,
    `Placed box (${placed.worldCourtyard.minXNm/MM}..${placed.worldCourtyard.maxXNm/MM}, ${placed.worldCourtyard.minYNm/MM}..${placed.worldCourtyard.maxYNm/MM}) must lie inside L-shaped polygon!`,
  );
});

test('3. Real ONNX Macro + ref4_damped + has_sch + edgePreferences succeeds on APM32F4 80x45mm unplaced board with 61.3mm J2 outside board', async () => {
  // Exact regression of real smoke-test failure:
  // - Board 80x45mm (minX=0, maxX=80, minY=-45, maxY=0)
  // - ALL parts start OUTSIDE the board at X = 90..150mm (freshly SCH->PCB converted)
  // - J2 is 61.3 x 5.4 mm pin header (originally vertical 5.4 x 61.3mm AND marked fixed=true!)
  // - SW1/SW2/SW3 are 4-pin tactile pushbuttons (must NOT trigger RF switch / rfKeepout!)
  // - Y2 is DNP (addIntoBom=false)
  const parts = [
    makePart({
      id: 'j1', ref: 'J1', name: 'USB-C-16P', xMm: 95, yMm: -10, wMm: 9.0, hMm: 7.5, fixed: true,
      pins: [makePin('j1', 1, 'VBUS_5V', 92, -10), makePin('j1', 2, 'GND', 95, -10), makePin('j1', 3, 'USB_DP', 97, -10), makePin('j1', 4, 'USB_DM', 98, -10)],
    }),
    makePart({
      id: 'u2', ref: 'U2', name: 'USBLC6-2SC6', xMm: 105, yMm: -10, wMm: 3.0, hMm: 3.0,
      pins: [makePin('u2', 1, 'USB_DP', 104, -9), makePin('u2', 2, 'GND', 105, -10), makePin('u2', 3, 'USB_DM', 106, -9), makePin('u2', 5, 'VBUS_5V', 105, -11)],
    }),
    makePart({
      id: 'u1', ref: 'U1', name: 'AMS1117-3.3', xMm: 112, yMm: -15, wMm: 6.7, hMm: 6.5,
      pins: [makePin('u1', 1, 'GND', 110, -15), makePin('u1', 2, 'VDD_3V3', 112, -15), makePin('u1', 3, 'VBUS_5V', 114, -15)],
    }),
    makePart({
      id: 'c2', ref: 'C2', name: '10uF', xMm: 110, yMm: -20, wMm: 2.0, hMm: 1.25,
      pins: [makePin('c2', 1, 'VBUS_5V', 109.2, -20), makePin('c2', 2, 'GND', 110.8, -20)],
    }),
    makePart({
      id: 'c4', ref: 'C4', name: '22uF', xMm: 116, yMm: -20, wMm: 3.2, hMm: 1.6,
      pins: [makePin('c4', 1, 'VDD_3V3', 115, -20), makePin('c4', 2, 'GND', 117, -20)],
    }),
    makePart({
      id: 'u3', ref: 'U3', name: 'APM32F407RGT6', xMm: 125, yMm: -25, wMm: 12.0, hMm: 12.0,
      pins: [
        makePin('u3', 1, 'VDD_3V3', 120, -22), makePin('u3', 2, 'GND', 120, -24),
        makePin('u3', 5, 'OSC_IN', 120, -26), makePin('u3', 6, 'OSC_OUT', 120, -28),
        makePin('u3', 7, 'NRST', 125, -30), makePin('u3', 44, 'USB_DM', 125, -20),
        makePin('u3', 45, 'USB_DP', 127, -20), makePin('u3', 46, 'SWDIO', 130, -24),
        makePin('u3', 49, 'SWCLK', 130, -26), makePin('u3', 60, 'BOOT0', 130, -28),
        makePin('u3', 10, 'PA0', 128, -30),
      ],
    }),
    makePart({
      id: 'y1', ref: 'Y1', name: '8MHz-XTAL', xMm: 136, yMm: -25, wMm: 3.2, hMm: 2.5,
      pins: [makePin('y1', 1, 'OSC_IN', 135, -25), makePin('y1', 2, 'GND', 136, -24), makePin('y1', 3, 'OSC_OUT', 137, -25)],
    }),
    makePart({
      id: 'y2', ref: 'Y2', name: '32.768kHz', xMm: 138, yMm: -30, wMm: 3.2, hMm: 1.5, addIntoBom: false,
      pins: [makePin('y2', 1, 'OSC32_IN', 137, -30), makePin('y2', 2, 'OSC32_OUT', 139, -30)],
    }),
    makePart({
      id: 'c6', ref: 'C6', name: '100nF', xMm: 125, yMm: -34, wMm: 1.6, hMm: 0.8,
      pins: [makePin('c6', 1, 'VDD_3V3', 124.5, -34), makePin('c6', 2, 'GND', 125.5, -34)],
    }),
    makePart({
      id: 'c7', ref: 'C7', name: '100nF', xMm: 128, yMm: -34, wMm: 1.6, hMm: 0.8,
      pins: [makePin('c7', 1, 'VDD_3V3', 127.5, -34), makePin('c7', 2, 'GND', 128.5, -34)],
    }),
    // Long vertical 2x24 pin header sitting OUTSIDE the board at X=145mm, fixed=true!
    makePart({
      id: 'j2', ref: 'J2', name: 'HDR-2x24-2.54', xMm: 145, yMm: -22, wMm: 5.4, hMm: 61.3, fixed: true,
      pins: [
        makePin('j2', 1, 'PA0', 145, -10), makePin('j2', 44, 'VDD_3V3', 145, -20),
        makePin('j2', 45, 'VBUS_5V', 145, -25), makePin('j2', 46, 'GND', 145, -30),
      ],
    }),
    makePart({
      id: 'j3', ref: 'J3', name: 'SWD-1x5', xMm: 152, yMm: -12, wMm: 12.7, hMm: 2.54, fixed: true,
      pins: [makePin('j3', 1, 'SWDIO', 148, -12), makePin('j3', 2, 'SWCLK', 150, -12), makePin('j3', 3, 'NRST', 152, -12), makePin('j3', 4, 'VDD_3V3', 154, -12), makePin('j3', 5, 'GND', 156, -12)],
    }),
    makePart({
      id: 'sw1', ref: 'SW1', name: 'TS-6x6-4P', xMm: 152, yMm: -20, wMm: 6.0, hMm: 6.0,
      pins: [makePin('sw1', 1, 'GND', 150, -20), makePin('sw1', 3, 'NRST', 154, -20)],
    }),
    makePart({
      id: 'sw2', ref: 'SW2', name: 'TS-6x6-4P', xMm: 152, yMm: -28, wMm: 6.0, hMm: 6.0,
      pins: [makePin('sw2', 1, 'VDD_3V3', 150, -28), makePin('sw2', 3, 'BOOT0', 154, -28)],
    }),
    makePart({
      id: 'sw3', ref: 'SW3', name: 'TS-6x6-4P', xMm: 152, yMm: -36, wMm: 6.0, hMm: 6.0,
      pins: [makePin('sw3', 1, 'GND', 150, -36), makePin('sw3', 3, 'PA0', 154, -36)],
    }),
    makePart({
      id: 'r9', ref: 'R9', name: '1k', xMm: 158, yMm: -20, wMm: 1.6, hMm: 0.8,
      pins: [makePin('r9', 1, 'PA0', 157.5, -20), makePin('r9', 2, '$3N117', 158.5, -20)],
    }),
    makePart({
      id: 'd2', ref: 'D2', name: 'LED-0603', xMm: 158, yMm: -24, wMm: 1.6, hMm: 0.8,
      pins: [makePin('d2', 1, '$3N117', 157.5, -24), makePin('d2', 2, 'GND', 158.5, -24)],
    }),
  ];

  const brief = {
    schema_version: 'pcb-brief/v1',
    source: 'agent_contract',
    project_name: 'APM32F4',
    dnp_refs: ['Y2'],
    modules: [
      { id: 'T1-power', name: 'USB电源模块', role: 'power_loop', anchor_refs: ['J1', 'U1', 'U2', 'C2', 'C4'], power_domains: ['VBUS_5V', 'VDD_3V3', 'GND'] },
      { id: 'T2-mcu', name: 'APM32主控模块', role: 'ic_star', anchor_refs: ['U3', 'Y1', 'Y2', 'C6', 'C7'], power_domains: ['VDD_3V3', 'GND'] },
      { id: 'T3-io', name: '双排针与按键模块', role: 'hybrid_bank', anchor_refs: ['J2', 'J3', 'SW1', 'SW2', 'SW3', 'R9', 'D2'], power_domains: ['VDD_3V3', 'VBUS_5V', 'GND'] },
    ],
    nets: [
      { name: 'VBUS_5V', signal_class: 'power_rail', priority: 'high', module_ids: ['T1-power', 'T3-io'], source_pin: 'J1.1', sink_pins: ['U1.3', 'U2.5', 'C2.1', 'J2.45'] },
      { name: 'VDD_3V3', signal_class: 'power_rail', priority: 'high', module_ids: ['T1-power', 'T2-mcu', 'T3-io'], source_pin: 'U1.2', sink_pins: ['C4.1', 'U3.1', 'C6.1', 'C7.1', 'J2.44', 'J3.4', 'SW2.1'] },
      { name: 'USB_DP', signal_class: 'diff_pair', priority: 'critical', module_ids: ['T1-power', 'T2-mcu'], sink_pins: ['J1.3', 'U2.1', 'U3.45'] },
      { name: 'USB_DM', signal_class: 'diff_pair', priority: 'critical', module_ids: ['T1-power', 'T2-mcu'], sink_pins: ['J1.4', 'U2.3', 'U3.44'] },
    ],
    decoupling_and_peripherals: [
      { ref: 'C6', target_ic: 'U3', role: 'decoupling', value: '100nF', net: 'VDD_3V3', return_net: 'GND' },
      { ref: 'C7', target_ic: 'U3', role: 'decoupling', value: '100nF', net: 'VDD_3V3', return_net: 'GND' },
      // Deliberately cross-module peripheral with slash net (the exact trigger of the old 16 false-positive blockers!)
      { ref: 'U2', target_ic: 'U3', role: 'protection', net: 'USB_DP/USB_DM/VBUS_5V' },
      { ref: 'SW1', target_ic: 'U3', role: 'button', net: 'NRST/GND' },
      { ref: 'Y2', target_ic: 'U3', role: 'crystal', dnp: true, net: 'OSC32_IN/OSC32_OUT' },
    ],
    pin_functions: [],
    uncertain_items: [],
  };

  // Schematic layout hints persisted & reloaded via `.eda-agent/sch-layout-hints.json`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v7-macro-sch-'));
  try {
    const schHints = {
      J1: { x: 200, y: 500, sheetId: 'P1', sheetDiagMm: 450 },
      U2: { x: 420, y: 500, sheetId: 'P1', sheetDiagMm: 450 },
      U1: { x: 750, y: 500, sheetId: 'P1', sheetDiagMm: 450 },
      C2: { x: 640, y: 460, sheetId: 'P1', sheetDiagMm: 450 },
      C4: { x: 860, y: 460, sheetId: 'P1', sheetDiagMm: 450 },
      U3: { x: 500, y: 500, sheetId: 'P2', sheetDiagMm: 450 },
      Y1: { x: 260, y: 420, sheetId: 'P2', sheetDiagMm: 450 },
      C6: { x: 440, y: 380, sheetId: 'P2', sheetDiagMm: 450 },
      C7: { x: 520, y: 380, sheetId: 'P2', sheetDiagMm: 450 },
      J2: { x: 300, y: 500, sheetId: 'P3', sheetDiagMm: 450 },
      J3: { x: 600, y: 500, sheetId: 'P3', sheetDiagMm: 450 },
      SW1: { x: 750, y: 450, sheetId: 'P3', sheetDiagMm: 450 },
      SW2: { x: 750, y: 350, sheetId: 'P3', sheetDiagMm: 450 },
      SW3: { x: 750, y: 250, sheetId: 'P3', sheetDiagMm: 450 },
      R9: { x: 860, y: 300, sheetId: 'P3', sheetDiagMm: 450 },
      D2: { x: 920, y: 300, sheetId: 'P3', sheetDiagMm: 450 },
    };
    const savedHintPath = saveSchematicLayoutHints(tmpDir, schHints);
    assert.ok(savedHintPath && fs.existsSync(savedHintPath));
    const reloadedHints = loadSchematicLayoutHints(tmpDir);
    assert.ok(reloadedHints && Object.keys(reloadedHints).length === 16);

    const scene = {
      target: { project: 'proj-apm', pcb: 'pcb-apm', tab: 'tab-1' },
      selected: [],
      board: { minXNm: 0, minYNm: -45 * MM, maxXNm: 80 * MM, maxYNm: 0 },
      outlineId: 'o1',
      boardOutlineKind: 'rounded_rect',
      copperLayers: [{ id: 1, name: 'Top', signal: true }, { id: 2, name: 'Bottom', signal: true }],
      parts,
      silk: [],
      obstacles: [],
    };

    const draft = await buildMacroFloorplanDraft(scene, brief, {
      lockedRefs: ['J1', 'J2', 'J3'], // Out-of-board pseudo-locks -> MUST be auto-ignored, NOT crash geometry!
      edgePreferences: { J1: 'W', J2: 'S', 'T1-power': 'W', 'T3-io': 'S' },
      schematicCoords: reloadedHints,
      edgeMarginMm: 0.8,
      minModuleGapMm: 1.0,
      legalizeWithRust: true,
    });

    assert.equal(draft.usedMacroNeural, true, `Macro ONNX must succeed! advisorReason=${draft.advisorReason}`);
    assert.equal(draft.usedSchematicPriors, true, 'has_sch=1 must be active when schematic hints are provided');
    assert.equal(draft.feasible, true, `Draft must be feasible: ${draft.feasibilityIssues.join('; ')}`);
    assert.equal(draft.baselineStatus, 'verified', `Brief reconcile must verify with 0 false blockers: ${JSON.stringify(draft.briefReconcile?.netDrifts)}`);
    assert.equal(draft.lockable, true, 'Draft must be lockable on first call!');
    assert.ok(draft.macroAdvice?.metrics?.refinerSteps === 25, 'ref4_damped 25-step refiner must run');
    assert.ok(Array.isArray(draft.warnings) && draft.warnings.some((w) => w.includes('板框外')), 'Out-of-board lock warning must be surfaced');

    // Verify T1-power strictly respects West edge preference (minXMm <= 2.0 mm)!
    const t1 = draft.workOrders.find((w) => w.moduleId === 'T1-power');
    assert.ok(t1, 'T1-power workOrder must exist');
    assert.ok(
      t1.regionBox.minXMm <= 2.0,
      `T1-power must hug West edge per edgePreferences (got minXMm=${t1.regionBox.minXMm})`,
    );

    // Verify J2 (61.3mm) fits horizontally inside T3-io on the South edge!
    const t3 = draft.workOrders.find((w) => w.moduleId === 'T3-io');
    assert.ok(t3, 'T3-io workOrder must exist');
    const t3W = t3.regionBox.maxXMm - t3.regionBox.minXMm;
    assert.ok(t3W >= 61.3, `T3-io width (${t3W}mm) must hold 61.3mm J2`);
    assert.ok(t3.regionBox.minYMm <= -40, `T3-io must hug South edge (minYMm=${t3.regionBox.minYMm})`);
    assert.notEqual(t3.archetype, 'hybrid_bank', 'Tactile pushbutton bank T3-io must NOT be misclassified as RF hybrid_bank');
    assert.notEqual(t3.rfKeepout, true, 'T3-io must NOT be stamped rfKeepout=true');

    // Verify synthesized suggestedFloorplan + asciiMap!
    assert.ok(draft.suggestedFloorplan, 'suggestedFloorplan must be synthesized');
    assert.equal(draft.floorplanQuality?.valid, true, `suggestedFloorplan must pass preview: ${JSON.stringify(draft.floorplanQuality?.issues)}`);
    assert.ok(draft.asciiMap && draft.asciiMap.includes('T3-io'), 'asciiMap visualization must be present');

    console.log('[v7-macro-probe] OK:', {
      strategy: draft.macroAdvice.metrics.strategy,
      refinerSteps: draft.macroAdvice.metrics.refinerSteps,
      meanDecoupMm: draft.macroAdvice.metrics.meanDecoupMm,
      overlapRatio: draft.macroAdvice.metrics.overlapRatio,
      macroCrossings: draft.floorplanQuality.proposed_macro_crossings,
      weightedManhattanMm: draft.floorplanQuality.weighted_manhattan_mm,
      t1Box: draft.workOrders.find((w) => w.moduleId === 'T1-power')?.regionBox,
      t2Box: draft.workOrders.find((w) => w.moduleId === 'T2-mcu')?.regionBox,
      t3Box: t3.regionBox,
    });
    console.log(draft.asciiMap);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Red-Team Geometry regressions: CARC/Bezier parsing, Shewchuk hole/notch counterexamples, duplicate outline rejection & rounded_rect corner BoardVoids', () => {
  // 4a. CARC 3-tuple and C 6-tuple cubic Bezier parse cleanly
  const carcParsed = parseEasyEdaPolygonSourceNm([0, 0, 'CARC', 90, 1000, 0, 'L', 1000, -1000, 0, -1000, 0, 0]);
  assert.ok(carcParsed && carcParsed.closed && carcParsed.points.length >= 6, 'CARC 3-tuple must parse cleanly');
  const cubicParsed = parseEasyEdaPolygonSourceNm([0, 0, 'C', 300, 200, 700, 200, 1000, 0, 'L', 1000, -1000, 0, -1000, 0, 0]);
  assert.ok(cubicParsed && cubicParsed.closed && cubicParsed.points.length >= 10, 'Cubic C 6-tuple must parse cleanly');

  // 4b. Shewchuk counterexamples on boxInsideBoardPolygonNm
  const outer100 = [
    { xNm: 0, yNm: 0 },
    { xNm: 100 * MM, yNm: 0 },
    { xNm: 100 * MM, yNm: 100 * MM },
    { xNm: 0, yNm: 100 * MM },
  ];
  const flushHole = [
    { xNm: 10 * MM, yNm: 10 * MM },
    { xNm: 12 * MM, yNm: 10 * MM },
    { xNm: 12 * MM, yNm: 20 * MM },
    { xNm: 10 * MM, yNm: 20 * MM },
  ];
  const triHole = [
    { xNm: 10 * MM, yNm: 10 * MM },
    { xNm: 15 * MM, yNm: 20 * MM },
    { xNm: 10 * MM, yNm: 20 * MM },
  ];
  const box10to20 = { minXNm: 10 * MM, minYNm: 10 * MM, maxXNm: 20 * MM, maxYNm: 20 * MM };
  assert.equal(boxInsideBoardPolygonNm(box10to20, outer100, [flushHole], 0), false, 'Flush hole MUST be rejected');
  assert.equal(boxInsideBoardPolygonNm(box10to20, outer100, [triHole], 0), false, 'Triangular corner hole MUST be rejected');

  // Concave outer U-notch bridged by box [10,20]x[10,20]
  const uNotchOuter = [
    { xNm: 0, yNm: 0 },
    { xNm: 100 * MM, yNm: 0 },
    { xNm: 100 * MM, yNm: 100 * MM },
    { xNm: 14 * MM, yNm: 100 * MM },
    { xNm: 14 * MM, yNm: 10 * MM },
    { xNm: 12 * MM, yNm: 10 * MM },
    { xNm: 12 * MM, yNm: 100 * MM },
    { xNm: 0, yNm: 100 * MM },
  ];
  assert.equal(boxInsideBoardPolygonNm(box10to20, uNotchOuter, [], 0), false, 'Bridged U-notch MUST be rejected');

  // 4c. Duplicate coincident outer outlines MUST be rejected (never turned into a 100% hole)
  const rect1 = parseEasyEdaPolygonSourceNm(['R', 0, 0, 2000, 1500, 0, 0]);
  const rect2 = parseEasyEdaPolygonSourceNm(['R', 0, 0, 2000, 1500, 0, 0]);
  assert.equal(stitchOutlinePathsToLoopsNm([rect1, rect2]), null, 'Duplicate coincident outlines must return null');

  // 4d. Default 100x60mm rounded_rect (r=2.5mm) generates zero-bleed corner BoardVoids via adaptive subdivision
  const rSrc = buildOutlinePolygonSourceMil({ shape: 'rounded_rect', widthMm: 100, heightMm: 60, cornerMm: 2.5 });
  const rParsed = parseEasyEdaPolygonSourceNm(rSrc);
  const rStitched = stitchOutlinePathsToLoopsNm([rParsed]);
  assert.ok(rStitched);
  const voids = buildBoardVoidObstaclesNm(rStitched.bbox, rStitched.outer, rStitched.holes);
  assert.ok(voids.length >= 4, `100x60mm R2.5 rounded_rect must emit corner BoardVoids (got ${voids.length})`);
  for (const v of voids) {
    assert.equal(
      boxInsideBoardPolygonNm(v, rStitched.outer, [], 0),
      false,
      'BoardVoid obstacle must NEVER lie inside valid board interior',
    );
  }
});

test('5. Red-Team Macro, Reconcile & Gate Split-Brain regressions: overhanging connector lock, real drift detection, multi-West prefs & bare-ws gate upgrade', async () => {
  // 5a. Conflicting same-edge edgePreferences: TWO modules wanting West both touch West edge!
  const multiW = buildGuillotinePartition(
    [
      { moduleId: 'm_usb', label: 'USB', refs: ['J1'], targetCx: 10, targetCy: -10, footprintAreaMm2: 80, desiredAreaMm2: 180, minPartDimMm: 8, maxPartDimMm: 10, requiredMinWMm: 10, requiredMinHMm: 8, preferredEdge: 'W', fixedPoints: [] },
      { moduleId: 'm_can', label: 'CAN', refs: ['J2'], targetCx: 10, targetCy: -35, footprintAreaMm2: 80, desiredAreaMm2: 180, minPartDimMm: 8, maxPartDimMm: 10, requiredMinWMm: 10, requiredMinHMm: 8, preferredEdge: 'W', fixedPoints: [] },
      { moduleId: 'm_mcu', label: 'MCU', refs: ['U1'], targetCx: 55, targetCy: -22, footprintAreaMm2: 200, desiredAreaMm2: 400, minPartDimMm: 12, maxPartDimMm: 12, requiredMinWMm: 12, requiredMinHMm: 12, preferredEdge: null, fixedPoints: [] },
    ],
    { minXMm: 0.8, minYMm: -44.2, maxXMm: 79.2, maxYMm: -0.8 },
    1.0,
    'auto',
  );
  assert.ok(multiW && multiW.length === 3);
  assert.ok(multiW.find((b) => b.moduleId === 'm_usb').regionBox.minXMm <= 1.0, 'm_usb must touch West');
  assert.ok(multiW.find((b) => b.moduleId === 'm_can').regionBox.minXMm <= 1.0, 'm_can must ALSO touch West');

  // 5b. buildBriefModulesFromPcbBrief preserves expectedNets & duplicate cross-module declarations for real drift detection
  const driftedBrief = {
    schema_version: 'pcb-brief/v1',
    source: 'agent_contract',
    modules: [
      { id: 'm1', name: 'M1', role: 'power', anchor_refs: ['U1'], power_domains: ['VDD'] },
      { id: 'm2', name: 'M2', role: 'mcu', anchor_refs: ['U1', 'U2'], power_domains: ['VDD'] }, // U1 duplicated!
    ],
    nets: [{ name: 'MISSING_CLK_NET', signal_class: 'clock', priority: 'critical', module_ids: ['m2'], sink_pins: ['U2.1'] }],
    decoupling_and_peripherals: [],
    pin_functions: [],
    uncertain_items: [],
  };
  const bMods = buildBriefModulesFromPcbBrief(driftedBrief);
  const rec = reconcileBriefVsPcb(
    bMods,
    [{ ref: 'U1', nets: ['VDD'] }, { ref: 'U2', nets: ['VDD'] }],
    [{ name: 'VDD', refs: ['U1', 'U2'] }],
  );
  assert.equal(rec.readyForFloorplan, false, 'Duplicate U1 & missing MISSING_CLK_NET MUST block reconcile');
  assert.ok(
    rec.duplicateBriefRefs.some((d) => (typeof d === 'string' ? d === 'U1' : d?.ref === 'U1')),
    `Duplicate cross-module ref U1 must be flagged (got ${JSON.stringify(rec.duplicateBriefRefs)})`,
  );
  assert.ok(
    rec.netDrifts.some((d) => d.expectedNet === 'MISSING_CLK_NET'),
    `Missing module net must be flagged (got ${JSON.stringify(rec.netDrifts)})`,
  );

  // 5c. Overhanging edge-mounted USB-C connector (xMm = -0.3 with pads inside board) stays locked with ZERO deadlock!
  const usbScene = {
    target: { project: 'proj-oh', pcb: 'pcb-oh', tab: 'tab-1' },
    selected: [],
    board: { minXNm: 0, minYNm: -45 * MM, maxXNm: 80 * MM, maxYNm: 0 },
    outlineId: 'o1',
    boardOutlineKind: 'rect',
    copperLayers: [{ id: 1, name: 'Top', signal: true }, { id: 2, name: 'Bottom', signal: true }],
    parts: [
      makePart({
        id: 'usb1', ref: 'USB1', name: 'USB-C-16P', xMm: -0.3, yMm: -20, wMm: 9.0, hMm: 7.5, fixed: true,
        pins: [makePin('usb1', 1, 'VBUS', 2.0, -20), makePin('usb1', 2, 'GND', 2.0, -22)],
      }),
      makePart({
        id: 'swd1', ref: 'SWD1', name: 'PinHeader-2x5', xMm: 20, yMm: -10, wMm: 12.7, hMm: 5.0,
        pins: Array.from({ length: 10 }, (_, k) => makePin('swd1', k + 1, k === 0 ? 'VDD' : 'GND', 15 + k, -10)),
      }),
      makePart({
        id: 'led1', ref: 'LED1', name: 'LED-0603', xMm: 25, yMm: -15, wMm: 1.6, hMm: 0.8,
        pins: [makePin('led1', 1, 'VBUS', 24.5, -15), makePin('led1', 2, 'GND', 25.5, -15)],
      }),
      makePart({
        id: 'led2', ref: 'LED2', name: 'LED-0603', xMm: 28, yMm: -15, wMm: 1.6, hMm: 0.8,
        pins: [makePin('led2', 1, 'VDD', 27.5, -15), makePin('led2', 2, 'GND', 28.5, -15)],
      }),
      makePart({
        id: 'u1', ref: 'U1', name: 'AMS1117-3.3', xMm: 45, yMm: -20, wMm: 6.7, hMm: 6.5,
        pins: [makePin('u1', 1, 'GND', 43, -20), makePin('u1', 2, 'VDD', 45, -20), makePin('u1', 3, 'VBUS', 47, -20)],
      }),
      makePart({
        id: 'c1', ref: 'C1', name: '10uF', xMm: 55, yMm: -20, wMm: 2.0, hMm: 1.25,
        pins: [makePin('c1', 1, 'VDD', 54.5, -20), makePin('c1', 2, 'GND', 55.5, -20)],
      }),
    ],
    silk: [],
    obstacles: [],
  };
  const usbBrief = {
    schema_version: 'pcb-brief/v1',
    source: 'agent_contract',
    modules: [
      { id: 'M_IO', name: 'USB & SWD IO', role: 'io', anchor_refs: ['USB1', 'SWD1', 'LED1', 'LED2'], power_domains: ['VBUS', 'VDD'] },
      { id: 'M_PWR', name: 'LDO Power', role: 'power_loop', anchor_refs: ['U1', 'C1'], power_domains: ['VBUS', 'VDD'] },
    ],
    nets: [
      { name: 'VBUS', signal_class: 'power_rail', priority: 'high', module_ids: ['M_IO', 'M_PWR'], sink_pins: ['U1.3'] },
      { name: 'VDD', signal_class: 'power_rail', priority: 'high', module_ids: ['M_IO', 'M_PWR'], sink_pins: ['C1.1'] },
    ],
    decoupling_and_peripherals: [],
    pin_functions: [],
    uncertain_items: [],
  };
  const usbDraft = await buildMacroFloorplanDraft(usbScene, usbBrief, { legalizeWithRust: true });
  assert.equal(usbDraft.feasible, true, `Overhanging fixed USB1 must NOT deadlock feasibility: ${usbDraft.feasibilityIssues.join('; ')}`);
  assert.equal(usbDraft.lockable, true);
  const mIo = usbDraft.workOrders.find((w) => w.moduleId === 'M_IO');
  assert.notEqual(mIo?.archetype, 'hybrid_bank', 'USB1+SWD1+LED1+LED2 must NOT be misclassified as RF hybrid_bank');

  // 5d. PcbGateSchedulerRegistry bare-workspace upgrade eliminates P1 split-brain 409 deadlock!
  const reg = new PcbGateSchedulerRegistry();
  const ws = 'E:/fake-split-brain-ws';
  const r1 = reg.executeAction({ workspacePath: ws }, 'mark_brief_ready', { payload: { briefReady: true, blockingDriftCount: 0 } });
  assert.equal(r1.ok, true);
  const r2 = reg.executeAction({ workspacePath: ws }, 'start_floorplan', {});
  assert.equal(r2.ok, true);
  assert.equal(r2.snapshot.phase, 'p1_floorplan');
  // Now floorplan/draft resolves scene.target -> full (ws, proj, pcb) and records verified workOrders + locks!
  const fullId = { workspacePath: ws, projectUuid: 'proj-oh', pcbUuid: 'pcb-oh' };
  const recWo = reg.recordVerifiedWorkOrders(fullId, usbDraft.workOrders, { source: 'floorplan_draft' });
  assert.equal(recWo.ok, true, `recordVerifiedWorkOrders failed: ${recWo.error}`);
  const r3 = reg.executeAction(fullId, 'lock_floorplan', { workOrders: usbDraft.workOrders });
  assert.equal(r3.ok, true, `Bare-ws partition must upgrade seamlessly without split-brain 409: ${r3.actionResult?.error}`);
  assert.equal(r3.snapshot.phase, 'p2_local_layout');
});
