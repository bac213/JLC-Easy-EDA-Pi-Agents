import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildMicroHybridProposal,
  buildMicroJudgeReport,
  buildMicroSampleFromScene,
  diffMicroJudgeReports,
  evaluateProposalWithMicroJudge,
  MICRO_COND_DIM_FLOW,
  MICRO_DEFECT_CLASSES,
  proposalToCanonicalY5,
  scoreWithMicroJudge,
} from '../dist/pcb/microLayoutPlacer.js';
import { createPcbLayout } from '../dist/pcb/layoutService.js';
import { validateProposalAgainstWorkOrder } from '../dist/pcb/peripheralPolicy.js';
import { capture } from '../dist/pcb/pcbCapture.js';
import { apply } from '../dist/pcb/pcbApply.js';
import { copper } from '../dist/pcb/pcbCopperCapture.js';
import { startDaemon } from '../dist/server.js';
import { shutdownNeuralModels } from '../dist/ml/modelRegistry.js';
import { drainAndShutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function mkBox(cxNm, cyNm, wNm, hNm) {
  return {
    minXNm: cxNm - Math.round(wNm / 2),
    minYNm: cyNm - Math.round(hNm / 2),
    maxXNm: cxNm + Math.round(wNm / 2),
    maxYNm: cyNm + Math.round(hNm / 2),
  };
}

function makeRichSubcircuitScene() {
  const anchorPins = [
    { id: 'u1-1', number: '1', net: 'VDD_CORE', layer: 1, xNm: -2_400_000, yNm: 1_200_000, bounds: mkBox(-2_400_000, 1_200_000, 400_000, 300_000) },
    { id: 'u1-2', number: '2', net: 'SIG_SPI_CLK', layer: 1, xNm: -2_400_000, yNm: 0, bounds: mkBox(-2_400_000, 0, 400_000, 300_000) },
    { id: 'u1-3', number: '3', net: 'SIG_DATA', layer: 1, xNm: -2_400_000, yNm: -1_200_000, bounds: mkBox(-2_400_000, -1_200_000, 400_000, 300_000) },
    { id: 'u1-4', number: '4', net: 'XTAL_IN', layer: 1, xNm: 2_400_000, yNm: 1_200_000, bounds: mkBox(2_400_000, 1_200_000, 400_000, 300_000) },
    { id: 'u1-5', number: '5', net: 'SW_OUT', layer: 1, xNm: 2_400_000, yNm: 0, bounds: mkBox(2_400_000, 0, 400_000, 300_000) },
    { id: 'u1-6', number: '6', net: 'GND', layer: 1, xNm: 2_400_000, yNm: -1_200_000, bounds: mkBox(2_400_000, -1_200_000, 400_000, 300_000) },
    { id: 'u1-7', number: '7', net: 'MCLK_OUT', layer: 1, xNm: 0, yNm: 2_400_000, bounds: mkBox(0, 2_400_000, 300_000, 400_000) },
  ];
  const anchor = {
    id: 'U1',
    ref: 'U1',
    name: 'STM32F405 LQFP-64',
    xNm: 0,
    yNm: 0,
    rotation: 0,
    layer: 1,
    fixed: false,
    addIntoBom: true,
    frame: mkBox(0, 0, 4_800_000, 4_800_000),
    bounds: mkBox(0, 0, 5_200_000, 5_200_000),
    pins: anchorPins,
  };

  const parts = [anchor];
  const addTwoPin = (ref, name, n1, n2, idx, wNm = 1_200_000, hNm = 650_000) => {
    // Stage movable passives outside board.maxXNm (18 mm) just like fresh schematic-to-PCB handoff
    const cx = 22_000_000 + (idx % 3) * 2_800_000;
    const cy = -5_000_000 + Math.floor(idx / 3) * 2_200_000;
    const dx = Math.round(wNm * 0.35);
    parts.push({
      id: ref,
      ref,
      name,
      xNm: cx,
      yNm: cy,
      rotation: 0,
      layer: 1,
      fixed: false,
      addIntoBom: true,
      frame: mkBox(cx, cy, wNm, hNm),
      bounds: mkBox(cx, cy, wNm, hNm),
      pins: [
        { id: `${ref}-1`, number: '1', net: n1, layer: 1, xNm: cx - dx, yNm: cy, bounds: mkBox(cx - dx, cy, 350_000, 420_000) },
        { id: `${ref}-2`, number: '2', net: n2, layer: 1, xNm: cx + dx, yNm: cy, bounds: mkBox(cx + dx, cy, 350_000, 420_000) },
      ],
    });
  };

  addTwoPin('C1', '100nF', 'VDD_CORE', 'GND', 0);
  addTwoPin('C2', '10uF', 'VDD_CORE', 'GND', 1, 2_200_000, 1_250_000);
  addTwoPin('R1', '22R', 'SIG_SPI_CLK', 'EXT_CLK', 2);
  addTwoPin('R2', '10k', 'SIG_DATA', 'GND', 3);
  // Fixed L1 (4.7uH) and Y1 (16MHz) inside board within 15 mm (fixed obstacles verifying [20..23] L/Freq encoding)
  parts.push({
    id: 'L1',
    ref: 'L1',
    name: '4.7uH',
    xNm: 9_000_000,
    yNm: 0,
    rotation: 0,
    layer: 1,
    fixed: true,
    addIntoBom: true,
    frame: mkBox(9_000_000, 0, 2_000_000, 1_200_000),
    bounds: mkBox(9_000_000, 0, 2_000_000, 1_200_000),
    pins: [
      { id: 'l1-1', number: '1', net: 'SW_OUT', layer: 1, xNm: 8_300_000, yNm: 0, bounds: mkBox(8_300_000, 0, 400_000, 400_000) },
      { id: 'l1-2', number: '2', net: 'VOUT_3V3', layer: 1, xNm: 9_700_000, yNm: 0, bounds: mkBox(9_700_000, 0, 400_000, 400_000) },
    ],
  });
  parts.push({
    id: 'Y1',
    ref: 'Y1',
    name: '16MHz',
    xNm: 8_000_000,
    yNm: 5_000_000,
    rotation: 0,
    layer: 1,
    fixed: true,
    addIntoBom: true,
    frame: mkBox(8_000_000, 5_000_000, 2_000_000, 1_600_000),
    bounds: mkBox(8_000_000, 5_000_000, 2_000_000, 1_600_000),
    pins: [
      { id: 'y1-1', number: '1', net: 'XTAL_IN', layer: 1, xNm: 7_300_000, yNm: 5_000_000, bounds: mkBox(7_300_000, 5_000_000, 400_000, 400_000) },
      { id: 'y1-2', number: '2', net: 'GND', layer: 1, xNm: 8_700_000, yNm: 5_000_000, bounds: mkBox(8_700_000, 5_000_000, 400_000, 400_000) },
    ],
  });

  // Far signal-connected CONN at 28 mm (should be prioritized as fixed signal-context obstacle!)
  parts.push({
    id: 'J_SIG',
    ref: 'J1',
    name: 'USB-C Header',
    xNm: -28_000_000,
    yNm: 0,
    rotation: 0,
    layer: 1,
    fixed: true,
    addIntoBom: true,
    frame: mkBox(-28_000_000, 0, 6_000_000, 4_000_000),
    bounds: mkBox(-28_000_000, 0, 6_000_000, 4_000_000),
    pins: [
      { id: 'j1-1', number: '1', net: 'EXT_CLK', layer: 1, xNm: -27_000_000, yNm: 0, bounds: mkBox(-27_000_000, 0, 500_000, 500_000) },
      { id: 'j1-2', number: '2', net: 'GND', layer: 1, xNm: -29_000_000, yNm: 0, bounds: mkBox(-29_000_000, 0, 500_000, 500_000) },
    ],
  });

  // Unrelated distant capacitor at 20 mm (should NOT be included in fixed obstacles since > 15 mm & non-signal-ctx)
  parts.push({
    id: 'C_FAR',
    ref: 'C99',
    name: '100nF',
    xNm: 0,
    yNm: -20_000_000,
    rotation: 0,
    layer: 1,
    fixed: true,
    addIntoBom: true,
    frame: mkBox(0, -20_000_000, 1_000_000, 600_000),
    bounds: mkBox(0, -20_000_000, 1_000_000, 600_000),
    pins: [
      { id: 'c99-1', number: '1', net: 'OTHER_RAIL', layer: 1, xNm: -300_000, yNm: -20_000_000, bounds: mkBox(-300_000, -20_000_000, 300_000, 400_000) },
      { id: 'c99-2', number: '2', net: 'GND', layer: 1, xNm: 300_000, yNm: -20_000_000, bounds: mkBox(300_000, -20_000_000, 300_000, 400_000) },
    ],
  });

  return {
    target: { project: 'p-v8', pcb: 'pcb-v8', tab: 'tab-v8' },
    selected: ['U1', 'C1', 'C2', 'R1', 'R2'],
    board: { minXNm: -35_000_000, minYNm: -25_000_000, maxXNm: 18_000_000, maxYNm: 20_000_000 },
    outlineId: 'outline-v8',
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: [],
    obstacles: [],
    decoupling: [
      { ref: 'C1', targetIc: 'U1', targetPin: '1', net: 'VDD_CORE' },
      { ref: 'C2', targetIc: 'U1', targetPin: '1', net: 'VDD_CORE' },
    ],
    parts,
  };
}

function makeFakeEdaCanvas() {
  // EasyEDA Pro mock matching `pcbCapture.ts::capture()` & `pcbApply.ts::apply()` (10 mil = 0.254 mm)
  const state = {
    project: 'p-v8-http',
    pcb: 'pcb-v8-http',
    tab: 'tab-v8-http',
    selection: ['U1'],
    parts: [
      { id: 'U1', ref: 'U1', name: 'STM32F405', x: 0, y: 0, rot: 0, n1: 'SIG1', n2: 'SIG2', n3: 'SIG3', w: 220, h: 220 },
      { id: 'C1', ref: 'C1', name: '100nF', x: 1850, y: 0, rot: 0, n1: 'SIG1', n2: 'GND', w: 50, h: 26 },
      { id: 'C2', ref: 'C2', name: '10uF', x: 1850, y: 120, rot: 0, n1: 'SIG2', n2: 'GND', w: 70, h: 36 },
      { id: 'R1', ref: 'R1', name: '10k', x: 1850, y: 240, rot: 0, n1: 'SIG3', n2: 'GND', w: 60, h: 30 },
    ],
  };
  let seq = 0;
  const partBox = (p) => {
    const hw = (p.rot % 180 ? p.h : p.w) / 2;
    const hh = (p.rot % 180 ? p.w : p.h) / 2;
    return { left: p.x - hw, right: p.x + hw, bottom: p.y - hh, top: p.y + hh };
  };
  const pinPos = (p, i) => {
    if (p.n3 && i === 2) {
      return { x: p.x, y: p.y + Math.round(p.h * 0.35), net: p.n3 };
    }
    const mag = Math.round(p.w * 0.35);
    const off = i === 0 ? -mag : mag;
    const rad = (p.rot * Math.PI) / 180;
    return { x: p.x + Math.round(off * Math.cos(rad)), y: p.y + Math.round(off * Math.sin(rad)), net: i === 0 ? p.n1 : p.n2 };
  };

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: state.project, uuid: state.pcb, tabId: state.tab }),
    },
    dmt_Pcb: {
      getCurrentPcbInfo: async () => ({ uuid: state.pcb, parentProjectUuid: state.project }),
    },
    pcb_SelectControl: {
      getAllSelectedPrimitives_PrimitiveId: async () => state.selection.slice(),
    },
    sys_FileManager: {
      getDocumentSource: async () =>
        [
          `{"type":"DOCHEAD"}||{"uuid":"${state.pcb}","docType":"PCB","seq":${++seq}}|`,
          ...state.parts.map(
            (p) =>
              `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":0,"partitionId":"","locked":false,"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.name}\\"}"}}|`,
          ),
        ].join('\n'),
    },
    pcb_PrimitivePolyline: {
      getAll: async () => [
        {
          getState_PrimitiveId: () => 'edge',
          getState_LineWidth: () => 10,
          getState_Polygon: () => ({ getSource: () => ['R', -1500, 1500, 3000, 3000, 0, 0] }),
        },
      ],
    },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        state.parts.map((p) => ({
          getState_PrimitiveId: () => p.id,
          getState_Designator: () => p.ref,
          getState_Name: () => p.name,
          getState_Layer: () => 1,
          getState_Rotation: () => p.rot,
          getState_X: () => p.x,
          getState_Y: () => p.y,
          getState_PrimitiveLock: () => false,
          getState_AddIntoBom: () => true,
          getState_UniqueId: () => p.id,
          getState_Pads: () => [
            { primitiveId: 'p1', padNumber: '1', net: p.n1 },
            { primitiveId: 'p2', padNumber: '2', net: p.n2 },
            ...(p.n3 ? [{ primitiveId: 'p3', padNumber: '3', net: p.n3 }] : []),
          ],
        })),
      getAllPinsByPrimitiveId: async (id) => {
        const p = state.parts.find((x) => x.id === id);
        if (!p) return [];
        return (p.n3 ? [0, 1, 2] : [0, 1]).map((i) => {
          const pin = pinPos(p, i);
          return {
            getState_PrimitiveId: () => `${p.id}p${i + 1}`,
            getState_PadNumber: () => String(i + 1),
            getState_Net: () => pin.net,
            getState_Layer: () => 1,
            getState_X: () => pin.x,
            getState_Y: () => pin.y,
            getState_Rotation: () => p.rot,
            getState_Hole: () => null,
            getState_SpecialPad: () => [],
            getState_Pad: () => ['RECT', 20, 20],
          };
        });
      },
      modify: async (id, patch) => {
        const p = state.parts.find((x) => x.id === id);
        if (!p) return false;
        if (typeof patch.x === 'number') p.x = patch.x;
        if (typeof patch.y === 'number') p.y = patch.y;
        if (typeof patch.rotation === 'number') p.rot = patch.rotation;
        return true;
      },
    },
    pcb_Drc: {
      getCurrentRuleConfiguration: async () => ({
        config: {
          Physics: {
            Track: {
              default: {
                isSetDefault: true,
                unit: 'mm',
                form: { status: 1, data: { 1: { minValue: 0.15, defaultValue: 0.2, maxValue: 2.0 } } },
              },
            },
          },
          Spacing: {
            'Safe Spacing': {
              default: {
                isSetDefault: true,
                unit: 'mm',
                status: 0,
                column: ['Track'],
                row: ['Track', 'SMD Pad', 'Board Outline'],
                tables: { 1: { status: 1, content: [[0.15], [0.15], [0.3]] } },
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
      getNetRules: async () =>
        ['SIG1', 'SIG2', 'SIG3', 'GND'].map((name) => ({
          type: 'net',
          name,
          Track: 'default',
          'Safe Spacing': 'default',
        })),
    },
    pcb_PrimitiveLine: { getAll: async () => [] },
    pcb_PrimitiveArc: { getAll: async () => [] },
    pcb_PrimitiveVia: { getAll: async () => [] },
    pcb_Primitive: {
      findPrimitives: async () => {
        const items = [
          { primitiveId: 'edge', type: 'Polyline', layerId: 11, net: '', locked: false, bbox: { left: -1505, right: 1505, bottom: -1505, top: 1505 } },
        ];
        for (const p of state.parts) {
          items.push({ primitiveId: p.id, type: 'Component', layerId: 1, net: '', locked: false, bbox: partBox(p) });
          for (const i of p.n3 ? [0, 1, 2] : [0, 1]) {
            const pin = pinPos(p, i);
            items.push({
              primitiveId: `${p.id}p${i + 1}`,
              componentId: p.id,
              type: 'ComponentPad',
              layerId: 1,
              net: pin.net,
              locked: false,
              bbox: { left: pin.x - 10, right: pin.x + 10, bottom: pin.y - 10, top: pin.y + 10 },
            });
          }
        }
        return { total: items.length, items, hasMore: false };
      },
    },
  };

  const cli = {
    async callCliCommand(cmd, args) {
      if (cmd === 'session.list') return [{ sessionId: 'gui-v8', status: 'alive', headless: false, title: 'BoardV8' }];
      if (cmd === 'invoke' && args.code.includes('piLayout.capture(')) return capture(eda, args.args);
      if (cmd === 'invoke' && args.code.includes('piLayout.copper(')) return copper(eda, args.args);
      if (cmd === 'invoke' && args.code.includes('piLayout.apply(')) return apply(eda, args.args);
      throw new Error(`Unexpected CLI cmd: ${cmd}`);
    },
  };
  return { state, eda, cli };
}

test('1. Micro 72-dim feature parity: deterministic pin-angle order, full 16-dim Sense priors, L/Freq + net degrees, signal-context obstacles', () => {
  const sceneA = makeRichSubcircuitScene();
  // Reversed movable part order in sceneB must produce identical canonical ordering & condFeats72
  const sceneB = { ...sceneA, parts: [sceneA.parts[0], ...sceneA.parts.slice(1).reverse()] };

  const customProbs = [0.75, 0.1, 0.05, 0.02, 0.01, 0.01, 0.01, 0.02, 0.02, 0.01];
  const customRawPrior = [1.45, 2.2, -1.1, -0.8, -1.35, 3.1];
  const gnnPrior = {
    engine: 'rust_onnx_zero_dep',
    arch: 'SubcircuitGPS-v2.1',
    schematic_used: false,
    anchor_ref: 'U1',
    latency_ms: 2,
    nodes: 10,
    candidate_pairs: 6,
    roles: [
      {
        ref: 'C1',
        role: 'hf_decoupling',
        confidence: 0.75,
        source: 'gnn',
        role_probs: customProbs,
        placement_prior: {
          pred_dist_mm: 3.26,
          orient: 'radial_inward',
          chain_rank: 0.2,
          same_layer_prob: 0.96,
          raw_prior: customRawPrior,
        },
      },
      {
        // Fallback path without raw_prior: verify [60] = log1p(dist) and [64] = logit(chain_rank) (NOT [61]!)
        ref: 'C2',
        role: 'bulk_decoupling',
        confidence: 0.85,
        source: 'gnn',
        placement_prior: {
          pred_dist_mm: 6.0,
          orient: 'tangential',
          chain_rank: 0.8,
          same_layer_prob: 0.9,
        },
      },
    ],
    shared_rail_suggestions: [],
    top_templates: [],
  };

  const sampleA = buildMicroSampleFromScene(sceneA, undefined, null, gnnPrior);
  const sampleB = buildMicroSampleFromScene(sceneB, undefined, null, gnnPrior);
  assert.ok(sampleA && sampleB);
  assert.deepEqual(
    sampleA.movParts.map((m) => m.body.ref),
    sampleB.movParts.map((m) => m.body.ref),
    'movable parts must be deterministically sorted by (pin_angle, ref) regardless of input scene order',
  );

  // Verify C1 got exact 10-dim role_probs[50..59] and exact 6-dim raw_prior[60..65]
  const c1Idx = sampleA.movParts.findIndex((m) => m.body.ref === 'C1');
  assert.ok(c1Idx >= 0);
  const c1Base = (1 + c1Idx) * MICRO_COND_DIM_FLOW;
  for (let r = 0; r < 10; r++) {
    assert.ok(Math.abs(sampleA.condFeats72[c1Base + 50 + r] - customProbs[r]) < 1e-5);
  }
  for (let d = 0; d < 6; d++) {
    assert.ok(Math.abs(sampleA.condFeats72[c1Base + 60 + d] - customRawPrior[d]) < 1e-5);
  }

  // Verify C2 fallback writes log1p(6.0) to [60], tangential orient to [61..63], logit(0.8) to [64], logit(0.9) to [65]
  const c2Idx = sampleA.movParts.findIndex((m) => m.body.ref === 'C2');
  assert.ok(c2Idx >= 0);
  const c2Base = (1 + c2Idx) * MICRO_COND_DIM_FLOW;
  assert.ok(Math.abs(sampleA.condFeats72[c2Base + 60] - Math.log1p(6.0)) < 1e-4, '[60] must be log1p(pred_dist_mm)');
  assert.ok(sampleA.condFeats72[c2Base + 63] > 0 && sampleA.condFeats72[c2Base + 61] < 0, '[61..63] must encode orient logits');
  assert.ok(Math.abs(sampleA.condFeats72[c2Base + 64] - Math.log(0.8 / 0.2)) < 1e-3, '[64] must be logit(chain_rank)');
  assert.ok(Math.abs(sampleA.condFeats72[c2Base + 65] - Math.log(0.9 / 0.1)) < 1e-3, '[65] must be logit(same_layer_prob)');

  // Verify fixed obstacles include J1 (28 mm signal-ctx CONN), L1 (4.7uH), Y1 (16MHz) and EXCLUDE unrelated C99 (20 mm)!
  assert.equal(sampleA.nObs, 3, 'J1 (signal-ctx 28mm) + L1 (9mm) + Y1 (9.4mm) kept; unrelated C99 (20mm) excluded');
  let sawInd = false;
  let sawFreq = false;
  for (let j = 0; j < sampleA.nObs; j++) {
    const obBase = (1 + sampleA.nMov + sampleA.nExit + j) * MICRO_COND_DIM_FLOW;
    if (sampleA.condFeats72[obBase + 20] === 1.0) sawInd = true;
    if (sampleA.condFeats72[obBase + 22] === 1.0) sawFreq = true;
  }
  assert.equal(sawInd, true, 'L1 obstacle must encode inductance [20..21]');
  assert.equal(sawFreq, true, 'Y1 obstacle must encode frequency [22..23]');
  assert.ok(sampleA.condFeats72[26] > 0 && sampleA.condFeats72[28] > 0, 'Anchor IC must populate real net degrees [26..28]');
  assert.ok(sampleA.condFeats72[c1Base + 26] > 0 && sampleA.condFeats72[c1Base + 27] > 0, 'Movables must populate real net degrees [26..27]');
});

test('2. Work-order regionBox legalization + DoMinO turbo damped projection + 8-class Micro-Judge defect decode & diff', async () => {
  const scene = makeRichSubcircuitScene();
  const workOrder = {
    moduleId: 'M1-mcu',
    name: 'MCU Core',
    archetype: 'ic_star',
    anchorRefs: ['U1'],
    refs: ['U1', 'C1', 'C2', 'R1', 'R2'],
    dnpRefs: [],
    regionBox: { minXMm: -10, minYMm: -10, maxXMm: 10, maxYMm: 10 },
    boundaryPorts: [],
    layoutGuidelines: [],
  };

  const res = await buildMicroHybridProposal(scene, undefined, {
    tier: 'turbo',
    judgeMode: 'copper',
    workOrder,
    seed: 77,
  });
  assert.ok(res, 'turbo + workOrder closed loop must succeed');
  assert.equal(res.micro.tier, 'turbo');
  assert.equal(res.micro.flowModelId, 'micro_turbo');
  assert.equal(res.micro.judgeModelId, 'micro_judge_copper');
  assert.ok(res.sample, 'sample must be cached for downstream live Micro-Judge');
  assert.ok(res.winnerJudge, 'winnerJudge must be decoded and returned');
  assert.ok(Array.isArray(res.alternates) && res.alternates.length >= 2, 'alternates must preserve showdown finalists');
  assert.ok(['clean', 'warnings', 'defects'].includes(res.winnerJudge.status));

  // Every move in winning plan AND every neural alternate must strictly obey workOrder.regionBox!
  validateProposalAgainstWorkOrder(scene, res.plan, workOrder);
  for (const alt of res.alternates) {
    if (alt.source !== 'relaxed_bumper') {
      validateProposalAgainstWorkOrder(scene, alt.plan, workOrder);
    }
  }

  // Raw scoreWithMicroJudge must expose 8-class nodeDefectProbs in [0, 1]
  const yWin = proposalToCanonicalY5(scene, res.sample, res.plan);
  const rawScore = await scoreWithMicroJudge(res.sample, yWin, 'micro_judge_balanced');
  assert.ok(rawScore);
  assert.equal(rawScore.nodeDefectProbs.length, res.sample.nMov * MICRO_DEFECT_CLASSES.length);
  for (let i = 0; i < rawScore.nodeDefectProbs.length; i++) {
    assert.ok(rawScore.nodeDefectProbs[i] >= 0 && rawScore.nodeDefectProbs[i] <= 1, 'defect prob must be in [0, 1]');
  }

  // Build synthetic degraded plan (push C1 far away & flip polarity) and verify live evaluateProposalWithMicroJudge + diffMicroJudgeReports
  const degradedPlan = {
    ...res.plan,
    moves: res.plan.moves.map((m) =>
      m.ref === 'C1' ? { ...m, dxNm: m.dxNm - 4_064_000, dyNm: m.dyNm + 4_064_000, turn: 180 } : m,
    ),
  };
  const evalBefore = await evaluateProposalWithMicroJudge(scene, res.plan, { sample: res.sample });
  const evalAfter = await evaluateProposalWithMicroJudge(scene, degradedPlan, { sample: res.sample });
  assert.ok(evalBefore && evalAfter);
  const diff = diffMicroJudgeReports(evalBefore.report, evalAfter.report);
  assert.equal(typeof diff.score_delta, 'number');
  assert.equal(typeof diff.pref_delta, 'number');
  assert.ok(Array.isArray(diff.resolved_alerts) && Array.isArray(diff.new_alerts));

  // Deterministic unit check on buildMicroJudgeReport alert formatting & sorting
  const fakeProbs = new Float32Array(res.sample.nMov * 8);
  fakeProbs[0 * 8 + 4] = 0.89; // pad_polarity_flipped (high)
  fakeProbs[1 * 8 + 1] = 0.56; // decoupling_order_inverted (warn)
  const syntheticReport = buildMicroJudgeReport(
    res.sample,
    { layoutScore: 1.25, prefScore: 0.4, physAux: [0.95, Math.log1p(2)], nodeDefectProbs: fakeProbs, latencyMs: 3 },
    'micro_judge_balanced',
  );
  assert.equal(syntheticReport.status, 'defects');
  assert.equal(syntheticReport.alerts.length, 2);
  assert.equal(syntheticReport.alerts[0].defect, 'pad_polarity_flipped');
  assert.equal(syntheticReport.alerts[0].severity, 'high');
  assert.equal(syntheticReport.alerts[1].defect, 'decoupling_order_inverted');
  assert.equal(syntheticReport.alerts[1].severity, 'warn');
  assert.ok(syntheticReport.pred_vias >= 1.9 && syntheticReport.pred_vias <= 2.1);
});

test('3. Service & Live HTTP closed loop: inspect-selection defaults to Micro+Judge, candidate_label swap, voxel-map/voxel-plan/trial-edit live Micro-Judge diff', async () => {
  const { cli } = makeFakeEdaCanvas();
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v8-micro-ws-'));
  const tmpPi = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v8-micro-pi-'));
  let daemon = null;

  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: false,
      pcbCliOverride: cli,
    });
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const post = async (p, body) => {
      const r = await fetch(`${baseUrl}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: await r.json() };
    };

    // (a) Default /api/eda/pcb/inspect-selection WITHOUT layout_mode MUST now run relaxed + Micro + Micro-Judge!
    const insp = await post('/api/eda/pcb/inspect-selection', {});
    assert.equal(insp.status, 200, JSON.stringify(insp.json));
    assert.equal(insp.json.ok, true);
    assert.equal(insp.json.layout_mode, 'relaxed', 'inspect-selection must default to relaxed (Micro enabled)');
    assert.ok(insp.json.ticket, 'must issue live ticket');
    assert.ok(
      insp.json.micro_summary,
      `must return micro_summary by default, got: ${JSON.stringify({
        layout_mode: insp.json.layout_mode,
        moves: insp.json.moves?.length,
        skipped: insp.json.skipped,
        micro_judge: insp.json.micro_judge,
        keys: Object.keys(insp.json),
      })}`,
    );
    assert.ok(insp.json.micro_summary.k_sampled >= 8);
    assert.ok(insp.json.micro_summary.candidates.length >= 2);
    assert.ok(insp.json.micro_judge, 'must return decoded micro_judge report');
    assert.ok(['clean', 'warnings', 'defects'].includes(insp.json.micro_judge.status));
    // Verify raw internal tensor fields are NOT leaked into HTTP gnn_prior
    if (insp.json.gnn_prior?.roles?.length) {
      for (const role of insp.json.gnn_prior.roles) {
        assert.equal(role.role_probs, undefined, 'raw role_probs must not bloat HTTP payload');
        assert.equal(role.placement_prior?.raw_prior, undefined, 'raw_prior must not bloat HTTP payload');
      }
    }

    let ticket = insp.json.ticket;
    const altCandidate = insp.json.micro_summary.candidates.find(
      (c) => c.label !== insp.json.micro_summary.winner_label,
    );
    assert.ok(altCandidate, 'must have an alternate candidate to switch to');

    // (b) Zero-recompute candidate switch via candidate_label atomically mints a fresh ticket ID
    const swapped = await post('/api/eda/pcb/inspect-selection', {
      ticket,
      candidate_label: altCandidate.label,
    });
    assert.equal(swapped.status, 200, JSON.stringify(swapped.json));
    assert.ok(swapped.json.ticket && swapped.json.ticket !== ticket, 'candidate switch must mint fresh ticket ID');
    assert.equal(swapped.json.switched_candidate, altCandidate.label);
    assert.equal(swapped.json.micro_summary.winner_label, altCandidate.label);
    assert.ok(swapped.json.micro_judge);
    // Calling candidate_label WITHOUT ticket must return 400 (never silently resample)
    const missingTicketSwap = await post('/api/eda/pcb/inspect-selection', {
      candidate_label: altCandidate.label,
    });
    assert.equal(missingTicketSwap.status, 400, 'candidate_label without ticket must fail with 400');
    // Old retired ticket must also fail with 400
    const retiredTicketSwap = await post('/api/eda/pcb/inspect-selection', {
      ticket,
      candidate_label: altCandidate.label,
    });
    assert.equal(retiredTicketSwap.status, 400, 'retired ticket must fail with 400');
    ticket = swapped.json.ticket;

    // (c) /api/eda/pcb/voxel-map returns micro_judge alongside ASCII layers
    const vmap = await post('/api/eda/pcb/voxel-map', { ticket });
    assert.equal(vmap.status, 200, JSON.stringify(vmap.json));
    assert.ok(vmap.json.micro_judge, 'voxel-map must include micro_judge');

    // (d) /api/eda/pcb/voxel-plan part move returns live micro_judge with score_delta
    const vplan = await post('/api/eda/pcb/voxel-plan', {
      ticket,
      part_moves: [{ ref: 'C1', dcol: 1, drow: 0, turn: 180 }],
      reason: '旋转 C1 改善走线',
    });
    assert.equal(vplan.status, 200, JSON.stringify(vplan.json));
    assert.ok(vplan.json.micro_judge, 'voxel-plan part_moves must return live micro_judge');
    assert.equal(typeof vplan.json.micro_judge.score_delta, 'number');

    // (e) /api/eda/pcb/trial-edit returns live micro_judge with score_delta
    const trial = await post('/api/eda/pcb/trial-edit', {
      ticket,
      edit: { kind: 'rotate', ref: 'C1', turn: 180 },
      reason: '测试旋转微裁判',
    });
    assert.equal(trial.status, 200, JSON.stringify(trial.json));
    assert.ok(trial.json.micro_judge, 'trial-edit must return live micro_judge');
    assert.equal(typeof trial.json.micro_judge.score_delta, 'number');

    // (f) Explicit micro_tier/judge_mode on existing ticket triggers clean Micro resample
    const turbo = await post('/api/eda/pcb/inspect-selection', {
      ticket,
      micro_tier: 'turbo',
      judge_mode: 'copper',
    });
    assert.equal(turbo.status, 200, JSON.stringify(turbo.json));
    assert.equal(turbo.json.micro_summary.tier, 'turbo');
    assert.equal(turbo.json.micro_summary.judge_model_id, 'micro_judge_copper');
    assert.equal(turbo.json.micro_judge.judge_model_id, 'micro_judge_copper');

    // (g) Invalid micro_tier returns 400 cleanly
    const bad = await post('/api/eda/pcb/inspect-selection', { micro_tier: 'ultra_invalid' });
    assert.equal(bad.status, 400);
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test('4. Service helper createPcbLayout.evaluateTicketMicroJudge & switchTicketMicroCandidate direct check', async () => {
  const { cli } = makeFakeEdaCanvas();
  const service = createPcbLayout(cli, (fn) => fn());
  const prev = await service({
    action: 'preview',
    session: 'gui-v8',
    compare: true,
    discover: true,
    layoutMode: 'relaxed',
    microTier: 'fast',
  });
  assert.ok(prev.ticket);
  assert.ok(prev.microMetrics);
  assert.ok(prev.microJudge);
  const eval1 = await service.evaluateTicketMicroJudge(prev.ticket);
  assert.ok(eval1 && eval1.report.layout_score === prev.microJudge.layout_score);
  const ctx = service.getTicketContext(prev.ticket);
  assert.ok(ctx?.microAlternates && ctx.microAlternates.length >= 2);
  const switched = service.switchTicketMicroCandidate(prev.ticket, ctx.microAlternates[1]);
  assert.equal(switched.switchedTo, ctx.microAlternates[1]);
  assert.ok(switched.ticket && switched.ticket !== prev.ticket, 'switchTicketMicroCandidate must mint a fresh ticket');
  assert.equal(service.getTicketContext(prev.ticket), null, 'previous ticket must be retired');
  assert.ok(service.getTicketContext(switched.ticket), 'new switched ticket must be live');
});

test('5. Red-Team regressions: FB impedance slot, workOrder sample scoping, truncation-free diffMicroJudgeReports, NaN guard & strict RBAC', async () => {
  const scene = makeRichSubcircuitScene();
  // Add a ferrite bead obstacle (FB1 600R@100MHz) within 10 mm and verify [18..19] resistance slot (NOT [20..21] inductance!)
  scene.parts.push({
    id: 'FB1',
    ref: 'FB1',
    name: '600R@100MHz Ferrite Bead',
    xNm: -7_000_000,
    yNm: 0,
    rotation: 0,
    layer: 1,
    fixed: true,
    addIntoBom: true,
    frame: mkBox(-7_000_000, 0, 1_600_000, 800_000),
    bounds: mkBox(-7_000_000, 0, 1_600_000, 800_000),
    pins: [
      { id: 'fb1-1', number: '1', net: 'VDD_CORE', layer: 1, xNm: -7_500_000, yNm: 0, bounds: mkBox(-7_500_000, 0, 300_000, 400_000) },
      { id: 'fb1-2', number: '2', net: 'VDD_FILT', layer: 1, xNm: -6_500_000, yNm: 0, bounds: mkBox(-6_500_000, 0, 300_000, 400_000) },
    ],
  });
  // Narrow workOrder excluding R2 -> buildMicroSampleFromScene MUST exclude R2 so policy.checkEdits succeeds!
  const narrowWo = {
    moduleId: 'M-narrow',
    name: 'Narrow MCU',
    archetype: 'ic_star',
    anchorRefs: ['U1'],
    refs: ['U1', 'C1', 'C2', 'R1'],
    dnpRefs: ['R2'],
    regionBox: { minXMm: -10, minYMm: -10, maxXMm: 10, maxYMm: 10 },
    boundaryPorts: [],
    layoutGuidelines: [],
  };
  const scopedSample = buildMicroSampleFromScene(scene, undefined, null, null, narrowWo);
  assert.ok(scopedSample);
  assert.equal(scopedSample.movParts.some((m) => m.body.ref === 'R2'), false, 'workOrder DNP/excluded R2 must be filtered out of sample');
  // Verify FB1 obstacle populated [18]=1 (resHas) and [20]=0 (indHas)
  let foundFb = false;
  for (let j = 0; j < scopedSample.nObs; j++) {
    const obBase = (1 + scopedSample.nMov + scopedSample.nExit + j) * MICRO_COND_DIM_FLOW;
    if (scopedSample.condFeats72[obBase + 4] === 1.0) { // FB category idx = 4
      foundFb = true;
      assert.equal(scopedSample.condFeats72[obBase + 18], 1.0, 'FB must encode impedance in resistance slot [18]');
      assert.equal(scopedSample.condFeats72[obBase + 20], 0.0, 'FB must NOT encode in inductance slot [20]');
    }
  }
  assert.equal(foundFb, true, 'FB1 obstacle must be present in sample');

  // Truncation-free diffMicroJudgeReports + maxAlerts=0 status preservation + NaN guard
  const probsA = new Float32Array(scopedSample.nMov * 8);
  const probsB = new Float32Array(scopedSample.nMov * 8);
  for (let i = 0; i < scopedSample.nMov; i++) {
    probsA[i * 8 + 0] = 0.7;
    probsA[i * 8 + 1] = 0.65;
    probsB[i * 8 + 0] = 0.7;
    probsB[i * 8 + 1] = 0.65;
  }
  probsB[0 * 8 + 4] = 0.95; // add 1 new high defect pushing another past maxAlerts=2!
  const repZeroCap = buildMicroJudgeReport(
    scopedSample,
    { layoutScore: NaN, prefScore: Infinity, physAux: [NaN, Infinity], nodeDefectProbs: probsA, latencyMs: NaN },
    'micro_judge_balanced',
    { maxAlerts: 0 },
  );
  assert.equal(repZeroCap.status, 'defects', 'maxAlerts=0 must still report defects status');
  assert.equal(repZeroCap.layout_score, 0, 'NaN layout_score must be guarded');
  assert.equal(repZeroCap.pred_routed_ratio, 0, 'NaN phys_aux[0] must be guarded');

  const repA = buildMicroJudgeReport(
    scopedSample,
    { layoutScore: 1.0, prefScore: 0.2, physAux: [0.9, 0.5], nodeDefectProbs: probsA, latencyMs: 2 },
    'micro_judge_balanced',
    { maxAlerts: 2 },
  );
  const repB = buildMicroJudgeReport(
    scopedSample,
    { layoutScore: 0.8, prefScore: 0.1, physAux: [0.85, 0.6], nodeDefectProbs: probsB, latencyMs: 2 },
    'micro_judge_balanced',
    { maxAlerts: 2 },
  );
  const diffAB = diffMicroJudgeReports(repA, repB);
  assert.deepEqual(diffAB.resolved_alerts, [], 'eviction past maxAlerts must NOT emit false resolved_alerts');
  assert.equal(diffAB.new_alerts.length, 1);
  assert.equal(diffAB.new_alerts[0].defect, 'pad_polarity_flipped');

  // Strict RBAC check: pcb_review must be blocked (403) from mutating a live ticket via voxel-plan or inspect-selection candidate_label
  const { cli } = makeFakeEdaCanvas();
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v8-rbac-ws-'));
  const tmpPi = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-v8-rbac-pi-'));
  let daemon = null;
  try {
    process.env.EDA_PORT = '0';
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      strictAgentIdentity: true,
      pcbCliOverride: cli,
    });
    const baseUrl = `http://127.0.0.1:${daemon.port}`;
    const mintReviewRes = await fetch(`${baseUrl}/api/agent/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eda-control-secret': daemon.controlSecret,
      },
      body: JSON.stringify({ role: 'pcb_review', sessionId: 'sess-review-rt', cwd: tmpWs }),
    });
    const mintReview = await mintReviewRes.json();
    assert.ok(mintReview.identityToken, `must mint pcb_review identity token: ${JSON.stringify(mintReview)}`);

    const mintLayoutRes = await fetch(`${baseUrl}/api/agent/identity/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eda-control-secret': daemon.controlSecret,
      },
      body: JSON.stringify({ role: 'pcb_layout', sessionId: 'sess-layout-rt', cwd: tmpWs }),
    });
    const mintLayout = await mintLayoutRes.json();
    assert.ok(mintLayout.identityToken, `must mint pcb_layout identity token: ${JSON.stringify(mintLayout)}`);

    // pcb_layout creates a live ticket
    const layoutInspRes = await fetch(`${baseUrl}/api/eda/pcb/inspect-selection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-eda-identity-token': mintLayout.identityToken },
      body: JSON.stringify({}),
    });
    const layoutInsp = await layoutInspRes.json();
    assert.equal(layoutInspRes.status, 200, `pcb_layout inspect failed: ${JSON.stringify(layoutInsp)}`);
    assert.ok(layoutInsp.ticket);

    // pcb_review calling /api/eda/pcb/voxel-plan MUST be denied 403!
    const vpRes = await fetch(`${baseUrl}/api/eda/pcb/voxel-plan`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eda-identity-token': mintReview.identityToken,
      },
      body: JSON.stringify({ ticket: layoutInsp.ticket, clear_hints: true }),
    });
    assert.equal(vpRes.status, 403, 'pcb_review must be 403-blocked on /api/eda/pcb/voxel-plan');

    // pcb_review attempting to mutate pcb_layout ticket via candidate_label MUST be denied 403!
    const swapRes = await fetch(`${baseUrl}/api/eda/pcb/inspect-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eda-identity-token': mintReview.identityToken,
      },
      body: JSON.stringify({ ticket: layoutInsp.ticket, candidate_label: 'relaxed_bumper' }),
    });
    assert.equal(swapRes.status, 403, 'pcb_review must be 403-blocked from mutating ticket via candidate_label');

    // pcb_review attempting to resample ticket via micro_tier MUST also be denied 403!
    const resampleRes = await fetch(`${baseUrl}/api/eda/pcb/inspect-selection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-eda-identity-token': mintReview.identityToken,
      },
      body: JSON.stringify({ ticket: layoutInsp.ticket, micro_tier: 'turbo' }),
    });
    assert.equal(resampleRes.status, 403, 'pcb_review must be 403-blocked from resampling ticket via micro_tier');
  } finally {
    if (daemon) await daemon.close();
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

test.after(async () => {
  await shutdownNeuralModels();
  await drainAndShutdownRustWorker();
});
