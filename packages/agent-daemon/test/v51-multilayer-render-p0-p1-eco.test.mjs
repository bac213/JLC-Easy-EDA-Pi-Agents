import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseRenderLayerFilter,
  renderCopperLayerViewPng,
  renderLocalBlockColorPng,
  renderRegionReworkPng,
  sortCopperLayersStackup,
} from '../dist/pcb/blockVisualRenderer.js';
import {
  auditBlockOrientationAndOrdering,
  synthesizeIcBusBankBlock,
} from '../dist/pcb/blockSynthesizer.js';
import { buildModuleBlockVariantFromPoses } from '../dist/pcb/moduleBlock.js';
import { executePcbSandboxScript } from '../dist/pcb/pcbToolSandbox.js';
import {
  analyzePinSwapCandidates,
  applyPinSwapToBlueprints,
  applyPinSwapToLiveSchematic,
  listPinSwapEcoProposals,
  loadPinSwapEcoProposal,
  savePinSwapEcoProposal,
  verifyPinSwapOnPcbScene,
} from '../dist/pcb/pinSwapEco.js';

const MM = 1_000_000;

function makeBox(cxMm, cyMm, wMm, hMm) {
  return {
    minXNm: Math.round((cxMm - wMm / 2) * MM),
    minYNm: Math.round((cyMm - hMm / 2) * MM),
    maxXNm: Math.round((cxMm + wMm / 2) * MM),
    maxYNm: Math.round((cyMm + hMm / 2) * MM),
  };
}

function makePin(id, number, net, xMm, yMm, wMm = 0.5, hMm = 0.8, layer = 1) {
  return {
    id,
    number: String(number),
    net,
    layer,
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    bounds: makeBox(xMm, yMm, wMm, hMm),
  };
}

/** Build a 4-element 8-pin isolated resistor array RN* at (cx, cy), rot=0:
 *  bottom row y-0.8: pins 1,2,3,4 left->right (x-1.2, x-0.4, x+0.4, x+1.2)
 *  top row    y+0.8: pins 8,7,6,5 left->right (opposite pairs 1-8, 2-7, 3-6, 4-5)
 */
function makeRnPart(ref, cx, cy, bottomNets, topNets, name = '4D03WGJ0471T5E') {
  const xs = [-1.2, -0.4, 0.4, 1.2];
  const pins = [];
  for (let i = 0; i < 4; i++) {
    pins.push(makePin(`${ref}_p${i + 1}`, i + 1, bottomNets[i], cx + xs[i], cy - 0.8, 0.5, 0.7, 1));
  }
  for (let i = 0; i < 4; i++) {
    // 8 opposite 1, 7 opposite 2, 6 opposite 3, 5 opposite 4
    pins.push(makePin(`${ref}_p${8 - i}`, 8 - i, topNets[i], cx + xs[i], cy + 0.8, 0.5, 0.7, 1));
  }
  return {
    id: `id_${ref}`,
    ref,
    name,
    layer: 1,
    rotation: 0,
    xNm: Math.round(cx * MM),
    yNm: Math.round(cy * MM),
    bounds: makeBox(cx, cy, 3.4, 2.4),
    frame: makeBox(cx, cy, 3.4, 2.4),
    pins,
    fixed: false,
    addIntoBom: true,
  };
}

/** Build a CD4511-like 16-pin IC (U55/U56/U60) at (cx, cy), rot=0:
 *  top row    y+2.8: pins 16..9 left->right
 *  bottom row y-2.8: pins 1..8 left->right
 */
function makeDriverIc(ref, cx, cy, topNets16to9, botNets1to8) {
  const pins = [];
  for (let i = 0; i < 8; i++) {
    const px = cx - 2.275 + i * 0.65;
    pins.push(makePin(`${ref}_t${16 - i}`, 16 - i, topNets16to9[i], px, cy + 2.8, 0.34, 1.5, 1));
    pins.push(makePin(`${ref}_b${i + 1}`, i + 1, botNets1to8[i], px, cy - 2.8, 0.34, 1.5, 1));
  }
  return {
    id: `id_${ref}`,
    ref,
    name: 'CD4511BM96',
    layer: 1,
    rotation: 0,
    xNm: Math.round(cx * MM),
    yNm: Math.round(cy * MM),
    bounds: makeBox(cx, cy, 5.2, 6.8),
    frame: makeBox(cx, cy, 5.2, 6.8),
    pins,
    fixed: false,
    addIntoBom: true,
  };
}

/** Build a simplified 7-segment display DS* with 7 LED pins on bottom edge (y-6) */
function makeDisplayPart(ref, cx, cy, ledNets) {
  const pins = ledNets.map((net, i) =>
    makePin(`${ref}_p${i + 1}`, i + 1, net, cx - 4.5 + i * 1.5, cy - 6.0, 1.4, 1.4, 12),
  );
  return {
    id: `id_${ref}`,
    ref,
    name: 'LED-SEG-TH',
    layer: 1,
    rotation: 0,
    xNm: Math.round(cx * MM),
    yNm: Math.round(cy * MM),
    bounds: makeBox(cx, cy, 12.7, 14.0),
    frame: makeBox(cx, cy, 12.7, 14.0),
    pins,
    fixed: false,
    addIntoBom: true,
  };
}

function makeScene(parts, tracks = [], vias = []) {
  return {
    target: { project: 'proj_test', pcb: 'pcb_test' },
    board: { minXNm: 0, minYNm: -120 * MM, maxXNm: 160 * MM, maxYNm: 0 },
    copperLayers: [1, 15, 16, 2],
    routingCopperLayers: [1, 15, 16, 2],
    parts,
    tracks,
    vias,
    pours: [],
  };
}

function buildDisplayFixtureScene() {
  // Mirrors real radio-clock U55/U56 + RN6/RN7/RN8 + DS1/DS2 topology!
  // U55 top pins left->right (16..9): VCC_RTC, DS1_F, DS1_G, DS1_A, DS1_B, DS1_C, DS1_D, DS1_E
  // U56 top pins left->right (16..9): VCC_RTC, DS2_F, DS2_G, DS2_A, DS2_B, DS2_C, DS2_D, DS2_E
  const u55 = makeDriverIc(
    'U55',
    30,
    -60,
    ['VCC_RTC', 'DS1_F', 'DS1_G', 'DS1_A', 'DS1_B', 'DS1_C', 'DS1_D', 'DS1_E'],
    ['B1', 'B2', 'VCC_RTC', 'PF', 'GND', 'B3', 'B0', 'GND'],
  );
  const u56 = makeDriverIc(
    'U56',
    52,
    -60,
    ['VCC_RTC', 'DS2_F', 'DS2_G', 'DS2_A', 'DS2_B', 'DS2_C', 'DS2_D', 'DS2_E'],
    ['C1', 'C2', 'VCC_RTC', 'PF', 'GND', 'C3', 'C0', 'GND'],
  );
  // Intentionally place RN6, RN8, RN7 (wrong RN8/RN7 order just like the real screenshot!)
  const rn6 = makeRnPart('RN6', 30, -45, ['DS1_A', 'DS1_B', 'DS1_C', 'DS1_D'], ['DS1_A_LED', 'DS1_B_LED', 'DS1_C_LED', 'DS1_D_LED']);
  const rn8 = makeRnPart('RN8', 41, -45, ['DS2_B', 'DS2_C', 'DS2_D', 'DS2_E'], ['DS2_B_LED', 'DS2_C_LED', 'DS2_D_LED', 'DS2_E_LED']);
  const rn7 = makeRnPart('RN7', 52, -45, ['DS1_E', 'DS1_F', 'DS1_G', 'DS2_A'], ['DS1_E_LED', 'DS1_F_LED', 'DS1_G_LED', 'DS2_A_LED']);

  const ds1 = makeDisplayPart('DS1', 30, -25, [
    'DS1_F_LED',
    'DS1_G_LED',
    'DS1_A_LED',
    'DS1_B_LED',
    'DS1_C_LED',
    'DS1_D_LED',
    'DS1_E_LED',
  ]);
  const ds2 = makeDisplayPart('DS2', 52, -25, [
    'DS2_F_LED',
    'DS2_G_LED',
    'DS2_A_LED',
    'DS2_B_LED',
    'DS2_C_LED',
    'DS2_D_LED',
    'DS2_E_LED',
  ]);
  return makeScene([u55, u56, rn6, rn8, rn7, ds1, ds2]);
}

describe('V51 Multi-Layer Split-Panel & Single-Layer Rendering', () => {
  test('parseRenderLayerFilter and sortCopperLayersStackup normalize outer & inner layers cleanly', () => {
    expect(parseRenderLayerFilter(1)).toBe(1);
    expect(parseRenderLayerFilter('top')).toBe(1);
    expect(parseRenderLayerFilter('L2')).toBe(2);
    expect(parseRenderLayerFilter('bottom')).toBe(2);
    expect(parseRenderLayerFilter(15)).toBe(15);
    expect(parseRenderLayerFilter('inner1')).toBe(15);
    expect(parseRenderLayerFilter('Inner2')).toBe(16);
    expect(parseRenderLayerFilter('L18')).toBe(18);
    expect(parseRenderLayerFilter('split')).toBeNull();
    expect(parseRenderLayerFilter('all')).toBeNull();
    expect(parseRenderLayerFilter(undefined)).toBeNull();

    expect(sortCopperLayersStackup([2, 16, 1, 15, 16, 2])).toEqual([1, 15, 16, 2]);
  });

  test('renderRegionReworkPng defaults to 4-layer split-panel and supports single-layer rendering', async () => {
    const baseScene = buildDisplayFixtureScene();
    baseScene.tracks = [
      { id: 't1', net: 'DS1_A', layer: 1, widthNm: 150_000, a: { xNm: 28 * MM, yNm: -55 * MM }, b: { xNm: 28 * MM, yNm: -47 * MM } },
      { id: 't15', net: 'DS1_B', layer: 15, widthNm: 150_000, a: { xNm: 30 * MM, yNm: -55 * MM }, b: { xNm: 30 * MM, yNm: -47 * MM } },
      { id: 't16', net: 'DS1_C', layer: 16, widthNm: 150_000, a: { xNm: 32 * MM, yNm: -55 * MM }, b: { xNm: 32 * MM, yNm: -47 * MM } },
      { id: 't2', net: 'DS1_D', layer: 2, widthNm: 150_000, a: { xNm: 34 * MM, yNm: -55 * MM }, b: { xNm: 34 * MM, yNm: -47 * MM } },
    ];
    const visual = {
      virtualScene: baseScene,
      reworkBoxNm: { minXNm: 24 * MM, minYNm: -64 * MM, maxXNm: 58 * MM, maxYNm: -40 * MM },
      movableRefKeys: new Set(['RN6', 'RN7', 'RN8']),
      boundaryAnchors: [
        { net: 'DS1_B', layer: 15, pt: { xNm: 30 * MM, yNm: -55 * MM } },
        { net: 'DS1_C', layer: 16, pt: { xNm: 32 * MM, yNm: -55 * MM } },
      ],
      addedTracks: [
        { net: 'DS1_A', layer: 1, widthMm: 0.15, pointsMm: [[28, -56], [28, -46]] },
        { net: 'DS1_B', layer: 15, widthMm: 0.15, pointsMm: [[30, -56], [30, -46]] },
        { net: 'DS1_C', layer: 16, widthMm: 0.15, pointsMm: [[32, -56], [32, -46]] },
        { net: 'DS1_D', layer: 2, widthMm: 0.15, pointsMm: [[34, -56], [34, -46]] },
      ],
      addedVias: [{ net: 'DS1_B', xMm: 30, yMm: -46, holeMm: 0.2, diameterMm: 0.4 }],
      unresolvedRatlines: [],
      hotspots: [],
      collisionErrors: [],
    };

    const splitPng = await renderRegionReworkPng({ visual });
    expect(splitPng).not.toBeNull();
    expect(splitPng.renderMode).toBe('split');
    expect(splitPng.renderedLayers).toEqual([1, 15, 16, 2]);
    expect(splitPng.widthPx).toBe(1440);
    expect(splitPng.heightPx).toBeGreaterThan(950); // 2x2 grid rows!
    expect(splitPng.pngBase64.length).toBeGreaterThan(2000);

    const singleInner1 = await renderRegionReworkPng({ visual, renderLayer: 15 });
    expect(singleInner1).not.toBeNull();
    expect(singleInner1.renderMode).toBe('single_layer');
    expect(singleInner1.renderedLayers).toEqual([15]);
    expect(singleInner1.widthPx).toBe(960);
    expect(singleInner1.pngBase64.length).toBeGreaterThan(1500);
  });

  test('renderLocalBlockColorPng & renderCopperLayerViewPng render strict split-panel and single-layer views', async () => {
    const scene = buildDisplayFixtureScene();
    scene.tracks = [
      { id: 's1', net: 'DS1_A', layer: 1, widthNm: 150_000, a: { xNm: 28 * MM, yNm: -57 * MM }, b: { xNm: 28 * MM, yNm: -46 * MM } },
      { id: 's15', net: 'DS1_B', layer: 15, widthNm: 150_000, a: { xNm: 30 * MM, yNm: -57 * MM }, b: { xNm: 30 * MM, yNm: -46 * MM } },
      { id: 's16', net: 'DS1_C', layer: 16, widthNm: 150_000, a: { xNm: 32 * MM, yNm: -57 * MM }, b: { xNm: 32 * MM, yNm: -46 * MM } },
      { id: 's2', net: 'DS1_D', layer: 2, widthNm: 150_000, a: { xNm: 34 * MM, yNm: -57 * MM }, b: { xNm: 34 * MM, yNm: -46 * MM } },
    ];
    scene.vias = [{ id: 'v1', net: 'DS1_B', xNm: 30 * MM, yNm: -46 * MM, holeNm: 200_000, diameterNm: 400_000 }];

    const viewSplit = await renderCopperLayerViewPng({ scene, refs: ['U55', 'RN6'] });
    expect(viewSplit).not.toBeNull();
    expect(viewSplit.renderMode).toBe('split');
    expect(viewSplit.renderedLayers).toEqual([1, 15, 16, 2]);
    expect(viewSplit.widthPx).toBe(1440);

    const viewSingleL16 = await renderCopperLayerViewPng({ scene, refs: ['U55', 'RN6'], renderLayer: 16 });
    expect(viewSingleL16).not.toBeNull();
    expect(viewSingleL16.renderMode).toBe('single_layer');
    expect(viewSingleL16.renderedLayers).toEqual([16]);
    expect(viewSingleL16.widthPx).toBe(960);

    const variant = buildModuleBlockVariantFromPoses({
      scene,
      variantId: 'v_test',
      label: 'test',
      poses: scene.parts.map((p) => ({ ref: p.ref, xMm: p.xNm / MM, yMm: p.yNm / MM, rotationDeg: 0, layer: 1 })),
    });
    variant.previewRoute = {
      routedConns: 4,
      totalConns: 4,
      viaCount: 1,
      layersUsed: [1, 15, 16, 2],
      tracks: [
        { net: 'DS1_A', layer: 1, widthMm: 0.15, aMm: [0, 0], bMm: [0, 5] },
        { net: 'DS1_B', layer: 15, widthMm: 0.15, aMm: [1, 0], bMm: [1, 5] },
        { net: 'DS1_C', layer: 16, widthMm: 0.15, aMm: [2, 0], bMm: [2, 5] },
        { net: 'DS1_D', layer: 2, widthMm: 0.15, aMm: [3, 0], bMm: [3, 5] },
      ],
      vias: [{ net: 'DS1_B', xMm: 1, yMm: 5, holeMm: 0.2, diameterMm: 0.4 }],
      unresolved: [],
      netWidthsMm: { DS1_A: 0.15 },
    };
    const block = {
      blockId: 'T4-test',
      refs: scene.parts.map((p) => p.ref),
      anchorRef: 'U55',
      activeVariantId: 'v_test',
      variants: [variant],
      createdAt: new Date().toISOString(),
    };
    const blkSplit = await renderLocalBlockColorPng({ block, scene });
    expect(blkSplit.renderMode).toBe('split');
    expect(blkSplit.renderedLayers).toEqual([1, 15, 16, 2]);
    expect(blkSplit.widthPx).toBe(1440);

    const blkL15 = await renderLocalBlockColorPng({ block, scene, renderLayer: 15 });
    expect(blkL15.renderMode).toBe('single_layer');
    expect(blkL15.renderedLayers).toEqual([15]);
    expect(blkL15.widthPx).toBe(960);
  });
});

describe('V51 P0 Orientation, Row-Order Audit, and Sandbox Helpers', () => {
  test('auditBlockOrientationAndOrdering flags RN8<->RN7 row inversion AND flipped RN orientation', () => {
    const scene = buildDisplayFixtureScene();
    const block = {
      blockId: 'T4-time-display',
      refs: scene.parts.map((p) => p.ref),
      anchorRef: 'U55',
      activeVariantId: 'v_bad',
      variants: [],
      createdAt: new Date().toISOString(),
    };
    // Variant with RN6 rotated 180° backwards + RN8/RN7 swapped!
    const badVariant = buildModuleBlockVariantFromPoses({
      scene,
      variantId: 'v_bad',
      label: 'bad',
      poses: scene.parts.map((p) => ({
        ref: p.ref,
        xMm: p.xNm / MM,
        yMm: p.yNm / MM,
        rotationDeg: p.ref === 'RN6' ? 180 : 0,
        layer: 1,
      })),
    });
    const audit = auditBlockOrientationAndOrdering(scene, block, badVariant);
    expect(audit.orientationIssues.some((i) => i.ref === 'RN6' && i.recommendedRotDeg === 0)).toBe(true);
    expect(
      audit.rowOrderSwaps.some(
        (s) => (s.refA === 'RN8' && s.refB === 'RN7') || (s.refA === 'RN7' && s.refB === 'RN8'),
      ),
    ).toBe(true);
    expect(audit.alerts.some((a) => a.code === 'pad_polarity_flipped' && a.ref === 'RN6')).toBe(true);
    expect(audit.alerts.some((a) => a.code === 'row_order_inverted')).toBe(true);
  });

  test('synthesizeIcBusBankBlock orients IC & East-flank RN facing each other (zero back-to-back)', () => {
    const u60 = makeDriverIc(
      'U60',
      0,
      0,
      ['VCC_RTC', 'DS6_F', 'DS6_G', 'DS6_A', 'DS6_B', 'DS6_C', 'DS6_D', 'DS6_E'],
      ['SSu1', 'SSu2', 'VCC_RTC', 'PF', 'GND', 'SSu3', 'SSu0', 'GND'],
    );
    const rn15 = makeRnPart(
      'RN15',
      8,
      0,
      ['DS6_B', 'DS6_C', 'DS6_D', 'DS6_E'],
      ['DS6_B_LED', 'DS6_C_LED', 'DS6_D_LED', 'DS6_E_LED'],
    );
    const scene = makeScene([u60, rn15]);
    const blk = synthesizeIcBusBankBlock(scene, {
      blockId: 'T4-mini',
      refs: ['U60', 'RN15'],
      anchorRef: 'U60',
    });
    const v0 = blk.variants[0];
    expect(v0.intraBlockCollisions).toBe(0);
    // Verify RN15 is NOT flagged as flipped against U60!
    const audit = auditBlockOrientationAndOrdering(scene, blk, v0);
    expect(audit.orientationIssues.some((i) => i.ref === 'RN15')).toBe(false);
    expect(audit.orientationIssues.some((i) => i.ref === 'U60')).toBe(false);
  });

  test('blockBuilder.sortRowByConnectivity & optimizeOrientations fix RN8/RN7 swap and RN6 flip in sandbox', async () => {
    const scene = buildDisplayFixtureScene();
    const res = await executePcbSandboxScript({
      scene,
      scriptSource: `
        blockBuilder.place("U55", 30, -60, 0);
        blockBuilder.place("U56", 52, -60, 0);
        blockBuilder.place("DS1", 30, -25, 0);
        blockBuilder.place("DS2", 52, -25, 0);
        // Intentionally inverted order & flipped RN6
        blockBuilder.place("RN6", 30, -45, 180);
        blockBuilder.place("RN8", 41, -45, 0);
        blockBuilder.place("RN7", 52, -45, 0);
        blockBuilder.sortRowByConnectivity(["RN6", "RN8", "RN7"], { axis: "x" });
        blockBuilder.optimizeOrientations(["RN6", "RN7", "RN8"]);
        return blockBuilder.build({ kind: "block" });
      `,
    });
    expect(res.ok).toBe(true);
    const parts = res.blockDraft.parts;
    const byRef = new Map(parts.map((p) => [p.ref, p]));
    expect(byRef.get('RN6').rotationDeg).toBe(0);
    // After barycenter sort, RN6(left) < RN7(middle) < RN8(right)!
    expect(byRef.get('RN6').xMm).toBeLessThan(byRef.get('RN7').xMm);
    expect(byRef.get('RN7').xMm).toBeLessThan(byRef.get('RN8').xMm);
  });
});

describe('V51 P1 Equivalent Pin/Channel Swap ECO Closed Loop', () => {
  test('solves cross-package 4-resistor array channel assignment with dramatic crossing elimination & 100% graph isomorphism', async () => {
    const scene = buildDisplayFixtureScene();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-eco-'));
    try {
      const modDir = path.join(tmpDir, '.eda-agent', 'modules', 'T4-display');
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(
        path.join(modDir, 'circuit.yaml'),
        `task_id: T4-display
module: T4-display
components:
  - ref: U55
    part: CD4511BM96
    value: CD4511
    lcsc: C5593
    pkg: SOP-16
  - ref: U56
    part: CD4511BM96
    value: CD4511
    lcsc: C5593
    pkg: SOP-16
  - ref: DS1
    part: LED-SEG-TH
    value: 7SEG
    lcsc: C10001
    pkg: DIP-10
  - ref: DS2
    part: LED-SEG-TH
    value: 7SEG
    lcsc: C10001
    pkg: DIP-10
  - ref: RN6
    part: 4D03WGJ0471T5E
    value: "470"
    lcsc: C25510
    eda_device_uuid: 6502842be01047f3a4760a7e29cb3e82
    pkg: 0603x4
  - ref: RN7
    part: 4D03WGJ0471T5E
    value: "470"
    lcsc: C25510
    eda_device_uuid: 6502842be01047f3a4760a7e29cb3e82
    pkg: 0603x4
  - ref: RN8
    part: 4D03WGJ0471T5E
    value: "470"
    lcsc: C25510
    eda_device_uuid: 6502842be01047f3a4760a7e29cb3e82
    pkg: 0603x4
ports: []
nets:
  DS1_A: [U55.13, RN6.1]
  DS1_B: [U55.12, RN6.2]
  DS1_C: [U55.11, RN6.3]
  DS1_D: [U55.10, RN6.4]
  DS1_E: [U55.9, RN7.1]
  DS1_F: [U55.15, RN7.2]
  DS1_G: [U55.14, RN7.3]
  DS2_A: [U56.13, RN7.4]
  DS2_B: [U56.12, RN8.1]
  DS2_C: [U56.11, RN8.2]
  DS2_D: [U56.10, RN8.3]
  DS2_E: [U56.9, RN8.4]
  DS1_A_LED: [RN6.8, DS1.3]
  DS1_B_LED: [RN6.7, DS1.4]
  DS1_C_LED: [RN6.6, DS1.5]
  DS1_D_LED: [RN6.5, DS1.6]
  DS1_E_LED: [RN7.8, DS1.7]
  DS1_F_LED: [RN7.7, DS1.1]
  DS1_G_LED: [RN7.6, DS1.2]
  DS2_A_LED: [RN7.5, DS2.3]
  DS2_B_LED: [RN8.8, DS2.4]
  DS2_C_LED: [RN8.7, DS2.5]
  DS2_D_LED: [RN8.6, DS2.6]
  DS2_E_LED: [RN8.5, DS2.7]
`,
        'utf8',
      );

      const eco = analyzePinSwapCandidates(scene, {
        workspaceDir: tmpDir,
        allowCrossPackage: true,
      });

      expect(eco.equivalenceProof.verified).toBe(true);
      expect(eco.groups.length).toBe(1);
      expect(eco.totals.crossingsBefore).toBeGreaterThan(20);
      expect(eco.totals.crossingsAfter).toBe(0); // 100% ZERO CROSSINGS ACHIEVED!
      expect(eco.totals.hpwlSavedMm).toBeGreaterThan(40);
      expect(eco.blueprintPatches.length).toBe(1);

      // Save -> Load -> List -> Apply Blueprint -> Verify PCB
      savePinSwapEcoProposal(tmpDir, eco);
      expect(loadPinSwapEcoProposal(tmpDir, eco.ecoId)?.ecoId).toBe(eco.ecoId);
      expect(listPinSwapEcoProposals(tmpDir).length).toBe(1);

      // Verify BOM-locked blueprint patch succeeds cleanly!
      const bpRes = await applyPinSwapToBlueprints(tmpDir, eco);
      expect(bpRes.ok).toBe(true);
      expect(bpRes.eco.status).toBe('blueprint_applied');

      // Before PCB sync: verify fails cleanly with mismatches
      const beforeVerify = verifyPinSwapOnPcbScene(scene, tmpDir, bpRes.eco);
      expect(beforeVerify.ok).toBe(false);
      expect(beforeVerify.mismatches.length).toBe(eco.pinRemaps.length);

      // Simulate EasyEDA importChanges updating PCB pads to new nets
      const remapMap = new Map(eco.pinRemaps.map((r) => [`${r.ref}.${r.pin}`, r.newNet]));
      for (const p of scene.parts) {
        for (const pin of p.pins) {
          const nn = remapMap.get(`${p.ref}.${pin.number}`);
          if (nn) pin.net = nn;
        }
      }
      const afterVerify = verifyPinSwapOnPcbScene(scene, tmpDir, bpRes.eco);
      expect(afterVerify.ok).toBe(true);
      expect(afterVerify.mismatches.length).toBe(0);
      expect(afterVerify.eco.status).toBe('synced_to_pcb');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('fail-closed: refuses to cross-merge RN packages with DIFFERENT resistor values', () => {
    const scene = buildDisplayFixtureScene();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-eco-diffval-'));
    try {
      const modDir = path.join(tmpDir, '.eda-agent', 'modules', 'T4-display');
      fs.mkdirSync(modDir, { recursive: true });
      fs.writeFileSync(
        path.join(modDir, 'circuit.yaml'),
        `task_id: T4-display
module: T4-display
components:
  - ref: RN6
    part: 4D03WGJ0471T5E
    value: "470"
    lcsc: C25510
    eda_device_uuid: uuid_470
    pkg: 0603x4
  - ref: RN7
    part: 4D03WGJ0103T5E
    value: "10k"
    lcsc: C99999
    eda_device_uuid: uuid_10k
    pkg: 0603x4
  - ref: RN8
    part: 4D03WGJ0471T5E
    value: "470"
    lcsc: C25510
    eda_device_uuid: uuid_470
    pkg: 0603x4
ports: []
nets:
  DS1_A: [U55.13, RN6.1]
`,
        'utf8',
      );
      const eco = analyzePinSwapCandidates(scene, { workspaceDir: tmpDir, allowCrossPackage: true });
      // RN7 (10k) MUST stay isolated in its own equivalence group, NEVER merged with RN6/RN8 (470)!
      const grpWithRn7 = eco.groups.find((g) => g.refs.includes('RN7'));
      expect(grpWithRn7).toBeDefined();
      expect(grpWithRn7.refs).toEqual(['RN7']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('applyPinSwapToLiveSchematic swaps exclusive net-labeled wires atomically and fails closed on hard-wired pins', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v51-eco-sch-'));
    try {
      const eco = {
        ecoId: 'eco_test_sch',
        status: 'proposed',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        scope: { allowCrossPackage: false, includeTwoPinPassives: false },
        groups: [],
        assignments: [],
        pinRemaps: [
          { ref: 'RN6', pin: '1', oldNet: 'DS1_A', newNet: 'DS1_B' },
          { ref: 'RN6', pin: '2', oldNet: 'DS1_B', newNet: 'DS1_A' },
        ],
        blueprintPatches: [],
        totals: {
          eligibleGroups: 1,
          changedChannels: 2,
          changedPins: 2,
          crossingsBefore: 2,
          crossingsAfter: 0,
          crossingsEliminated: 2,
          hpwlBeforeMm: 10,
          hpwlAfterMm: 6,
          hpwlSavedMm: 4,
        },
        equivalenceProof: { verified: true, classesChecked: 1, edgeCountPreserved: 2 },
        summary: 'test',
        schHandoffBrief: 'brief',
      };

      // Case A: Exclusive net-labeled stub wires -> atomic swap succeeds!
      const modifiedWires = [];
      const mockBridgeSafe = {
        async callEda(method, args) {
          if (method === 'sch_PrimitiveComponent.getAll') {
            return [{ primitiveId: 'comp_rn6', designator: 'RN6', componentType: 'part' }];
          }
          if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
            return [
              { pinNumber: '1', x: 100, y: 100 },
              { pinNumber: '2', x: 100, y: 120 },
            ];
          }
          if (method === 'sch_PrimitiveWire.getAll') {
            return [
              { primitiveId: 'w1', net: 'DS1_A', line: [100, 100, 80, 100] },
              { primitiveId: 'w2', net: 'DS1_B', line: [100, 120, 80, 120] },
            ];
          }
          if (method === 'sch_PrimitiveWire.modify') {
            modifiedWires.push(args);
            return true;
          }
          return null;
        },
      };
      const safeRes = await applyPinSwapToLiveSchematic(mockBridgeSafe, tmpDir, eco);
      expect(safeRes.ok).toBe(true);
      expect(safeRes.swappedWires).toBe(2);
      expect(safeRes.eco.status).toBe('schematic_applied');
      expect(modifiedWires).toEqual([
        ['w1', { net: 'DS1_B' }],
        ['w2', { net: 'DS1_A' }],
      ]);

      // Case B: Pin 1 hard-wired directly to U55.13 -> fail-closed with ZERO writes!
      const hardWrites = [];
      const mockBridgeHard = {
        async callEda(method, args) {
          if (method === 'sch_PrimitiveComponent.getAll') {
            return [
              { primitiveId: 'comp_rn6', designator: 'RN6', componentType: 'part' },
              { primitiveId: 'comp_u55', designator: 'U55', componentType: 'part' },
            ];
          }
          if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
            if (args[0] === 'comp_rn6') {
              return [
                { pinNumber: '1', x: 100, y: 100 },
                { pinNumber: '2', x: 100, y: 120 },
              ];
            }
            return [{ pinNumber: '13', x: 80, y: 100 }];
          }
          if (method === 'sch_PrimitiveWire.getAll') {
            return [
              { primitiveId: 'w1', net: 'DS1_A', line: [100, 100, 80, 100] },
              { primitiveId: 'w2', net: 'DS1_B', line: [100, 120, 80, 120] },
            ];
          }
          if (method === 'sch_PrimitiveWire.modify') {
            hardWrites.push(args);
            return true;
          }
          return null;
        },
      };
      const hardRes = await applyPinSwapToLiveSchematic(mockBridgeHard, tmpDir, eco);
      expect(hardRes.ok).toBe(false);
      expect(hardRes.eco.status).toBe('needs_sch_rewire');
      expect(hardRes.blockedPins.length).toBe(1);
      expect(hardRes.blockedPins[0].reason).toContain('U55.13');
      expect(hardWrites.length).toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
