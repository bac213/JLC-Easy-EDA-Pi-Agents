import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { register } from 'tsx/esm/api';

// Enforce pure CPU in all unit/integration tests (VRAM ceiling invariant)
process.env.CUDA_VISIBLE_DEVICES = '-1';
process.env.EDA_ORT_PROVIDERS = 'cpu';

const loader = register({ namespace: 'v5-neural-workflow' });
const use = (rel) => loader.import(rel, import.meta.url);

const {
  NEURAL_MODEL_IDS,
  NeuralModelRegistry,
  configureNeuralModelRegistry,
  getNeuralModelRegistry,
  shutdownNeuralModels,
} = await use('../src/ml/modelRegistry.ts');
const {
  runDraftAdvisor,
  runDraftJudgeAdvisor,
  planOrthogonalSlotsFromDraft,
  compileDraftBlueprintWithJudge,
  evaluateLiveDraftJudgeFeedback,
  checkManualPlacementPolarity,
  normalizeDraftNets,
  CRITIC_DEFECT_MODES,
  PIN_AXIS_CLASSES,
  NET_POLICY_CLASSES,
} = await use('../src/tools/schNeuralAdvisor.ts');
const {
  placeSchematicComponents,
  connectSchematicNets,
  clearDraftBlueprintCache,
} = await use('../src/tools/edaSchematicWriteService.ts');
const { auditSchematic, tidySchematic } = await use('../src/tools/edaAuditTidyService.ts');
const {
  buildMicroSampleFromScene,
  buildMicroHybridProposal,
  selectMicroTier,
  selectCorridorNmsTop2,
  sampleMicroFlowCtmc,
  scoreWithMicroJudge,
  comparePhysicalEval,
} = await use('../src/pcb/microLayoutPlacer.ts');
const { createPcbLayout } = await use('../src/pcb/layoutService.ts');
const { capture } = await use('../src/pcb/pcbCapture.ts');
const { apply } = await use('../src/pcb/pcbApply.ts');
const { legalizePcbLayoutWithRustWorker, shutdownRustWorker } = await use('../src/pcb/rustCoreBridge.ts');

test.after(async () => {
  await shutdownNeuralModels();
  shutdownRustWorker();
  await loader.unregister();
});

// ============================================================================
// 1. Manifest Integrity & SHA-256 Verification (All 6 Roster ONNX Models)
// ============================================================================

test('Manifest contains all 6 roster ONNX models on disk with strictly matching SHA-256 digests', async () => {
  const reg = getNeuralModelRegistry();
  assert.ok(reg.manifestPath && existsSync(reg.manifestPath), 'manifest.json must exist');
  const raw = JSON.parse(readFileSync(reg.manifestPath, 'utf8'));
  assert.equal(raw.schema, 'eda-pi.neural-models.v1');
  assert.ok(raw.models.length >= 6, 'manifest must declare all 6+ roster models (including macro)');

  const ids = raw.models.map((m) => m.id).sort();
  assert.deepEqual(ids, [...NEURAL_MODEL_IDS].sort());
  for (const requiredId of ['draft', 'draft_judge', 'micro_fast', 'micro_turbo', 'micro_judge_balanced', 'micro_judge_copper']) {
    assert.ok(ids.includes(requiredId), `manifest must retain original model ${requiredId}`);
  }

  for (const m of raw.models) {
    const absPath = path.resolve(path.dirname(reg.manifestPath), m.path);
    assert.ok(existsSync(absPath), `ONNX file must exist: ${m.id} -> ${absPath}`);
    const bytes = readFileSync(absPath);
    assert.equal(bytes.length, m.bytes, `Byte size mismatch for ${m.id}`);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    assert.equal(actualSha, m.sha256, `SHA-256 mismatch for ${m.id}`);
    const verify = await reg.verifyModel(m.id);
    assert.equal(verify.ok, true, `registry verifyModel failed for ${m.id}`);
  }
});

// ============================================================================
// 2. Graceful Degradation (Disabled / Missing Python / Missing Model / 0 Throws)
// ============================================================================

test('NeuralModelRegistry degrades gracefully with zero thrown exceptions when disabled or ORT unavailable', async () => {
  const disabledReg = new NeuralModelRegistry({ disabled: true });
  assert.equal(await disabledReg.isModelAvailable('draft'), false);
  const resDis = await disabledReg.inferModel('draft', [
    { name: 'node_feats', shape: [2, 44], data: new Float32Array(88) },
    { name: 'adj', shape: [8, 2, 2], data: new Float32Array(32) },
    { name: 'pin_side_feats', shape: [2, 12], data: new Float32Array(24) },
  ]);
  assert.equal(resDis.ok, false);
  assert.equal(resDis.code, 'NEURAL_DISABLED');

  const brokenPyReg = new NeuralModelRegistry({
    pythonBin: 'nonexistent-python-binary-xyz-999',
    providers: ['cpu'],
    probeTimeoutMs: 2000,
  });
  assert.equal(await brokenPyReg.isModelAvailable('micro_fast'), false);
  const resBroken = await brokenPyReg.inferModel('micro_fast', []);
  assert.equal(resBroken.ok, false);
  assert.equal(resBroken.code, 'ORT_UNAVAILABLE');

  const resUnknown = await disabledReg.inferModel('not_a_real_model', []);
  assert.equal(resUnknown.ok, false);
  await brokenPyReg.shutdown();
  await disabledReg.shutdown();
});

// ============================================================================
// 3. Task 2: Real Local CPU ONNX Inference for `Draft` + `Draft-Judge`
// ============================================================================

test('Task 2 (Draft): Real CPU ONNX forward pass predicts blocks, signal flow, pin axis, net policy & orthogonal slots', async () => {
  const reg = getNeuralModelRegistry();
  assert.equal(await reg.isModelAvailable('draft'), true, 'local python+onnxruntime must be available');

  const comps = [
    {
      ref: 'J1',
      value: 'USB-C',
      libId: 'Connector:USB_C',
      bodyWidthMm: 10.16,
      bodyHeightMm: 15.24,
      pins: [
        { number: '1', side: 'R', elecType: 'power_out', netName: 'VBUS' },
        { number: '2', side: 'R', elecType: 'bidirectional', netName: 'USB_DP' },
        { number: '3', side: 'R', elecType: 'bidirectional', netName: 'USB_DM' },
        { number: '4', side: 'B', elecType: 'power_in', netName: 'GND' },
      ],
    },
    {
      ref: 'U1',
      value: 'AMS1117-3.3',
      libId: 'Regulator_Linear:AMS1117-3.3',
      bodyWidthMm: 15.24,
      bodyHeightMm: 10.16,
      pins: [
        { number: '1', side: 'B', elecType: 'power_in', netName: 'GND' },
        { number: '2', side: 'R', elecType: 'power_out', netName: '+3V3' },
        { number: '3', side: 'L', elecType: 'power_in', netName: 'VBUS' },
      ],
    },
    {
      ref: 'C1',
      value: '10uF',
      libId: 'Device:C',
      bodyWidthMm: 2.54,
      bodyHeightMm: 5.08,
      pins: [
        { number: '1', side: 'T', elecType: 'passive', netName: 'VBUS' },
        { number: '2', side: 'B', elecType: 'passive', netName: 'GND' },
      ],
    },
    {
      ref: 'C2',
      value: '100nF',
      libId: 'Device:C',
      bodyWidthMm: 2.54,
      bodyHeightMm: 5.08,
      pins: [
        { number: '1', side: 'T', elecType: 'passive', netName: '+3V3' },
        { number: '2', side: 'B', elecType: 'passive', netName: 'GND' },
      ],
    },
    {
      ref: 'U2',
      value: 'STM32F103',
      libId: 'MCU_ST:STM32F103',
      bodyWidthMm: 25.4,
      bodyHeightMm: 30.48,
      pins: [
        { number: '1', side: 'T', elecType: 'power_in', netName: '+3V3' },
        { number: '2', side: 'B', elecType: 'power_in', netName: 'GND' },
        { number: '3', side: 'L', elecType: 'bidirectional', netName: 'USB_DP' },
        { number: '4', side: 'L', elecType: 'bidirectional', netName: 'USB_DM' },
        { number: '5', side: 'R', elecType: 'output', netName: 'LED_OUT' },
      ],
    },
    {
      ref: 'R1',
      value: '1k',
      libId: 'Device:R',
      bodyWidthMm: 5.08,
      bodyHeightMm: 2.54,
      pins: [
        { number: '1', side: 'L', elecType: 'passive', netName: 'LED_OUT' },
        { number: '2', side: 'R', elecType: 'passive', netName: 'LED_A' },
      ],
    },
    {
      ref: 'D1',
      value: 'LED_GREEN',
      libId: 'Device:LED',
      bodyWidthMm: 5.08,
      bodyHeightMm: 2.54,
      pins: [
        { number: '1', side: 'L', elecType: 'passive', netName: 'LED_A' },
        { number: '2', side: 'R', elecType: 'passive', netName: 'GND' },
      ],
    },
  ];

  const t0 = Date.now();
  const prior = await runDraftAdvisor(comps);
  const elapsed = Date.now() - t0;
  assert.ok(prior, 'Draft prior must succeed');
  assert.equal(prior.model, 'Draft');
  assert.equal(prior.provider, 'cpu');
  assert.equal(prior.components.length, comps.length);
  assert.ok(prior.blocks.length >= 1, 'must emit functional blocks');
  assert.equal(prior.flow_order.length, comps.length);
  assert.ok(prior.nets.length >= 5, 'must predict net policies');

  for (const cp of prior.components) {
    assert.ok(Number.isFinite(cp.flow_rank_x) && cp.flow_rank_x >= 0 && cp.flow_rank_x <= 1);
    assert.ok(Number.isFinite(cp.rail_level_y) && cp.rail_level_y >= -1 && cp.rail_level_y <= 1);
    assert.ok(PIN_AXIS_CLASSES.includes(cp.pin_axis_intent));
    assert.ok([0, 90, 180, 270].includes(cp.suggested_rotation_deg));
  }
  for (const np of prior.nets) {
    assert.ok(NET_POLICY_CLASSES.includes(np.policy));
  }

  // Deterministic orthogonal slot planner preserves grid snapping & zero overlap
  const safeArea = {
    has_sheet: true,
    recommended_main_area: { minX: 40, minY: 200, maxX: 1120, maxY: 780 },
  };
  const slots = planOrthogonalSlotsFromDraft(prior, safeArea, []);
  assert.equal(slots.length, comps.length);
  for (const s of slots) {
    assert.equal(s.x % 10, 0, `slot X must be on 10-unit grid: ${s.ref}`);
    assert.equal(s.y % 10, 0, `slot Y must be on 10-unit grid: ${s.ref}`);
  }

  // Graceful degradation with disabled registry
  const noPrior = await runDraftAdvisor(comps, undefined, {
    registry: new NeuralModelRegistry({ disabled: true }),
  });
  assert.equal(noPrior, null);
  console.log(`[bench] Draft CPU inference: ${prior.latency_ms}ms (wall ${elapsed}ms), blocks=${prior.blocks.length}, order=${prior.flow_order.join('->')}`);
});

test('Task 2 (Draft-Judge): Real CPU ONNX critic scores clean sheet higher than defective sheet and localizes Top-K worst components', async () => {
  const mkBox = (x, y, hw, hh) => ({ minX: x - hw, minY: y - hh, maxX: x + hw, maxY: y + hh });

  // Clean, left-to-right orthogonal schematic: J1 -> R1 -> U1, C1 vertical with +3V3 UP / GND DOWN
  const cleanPage = {
    components: [
      {
        ref: 'J1', value: 'CONN_2', libId: 'Connector:Conn_01x02', x: 160, y: 500,
        bodyBBox: mkBox(160, 500, 20, 30), fullBBox: mkBox(160, 500, 30, 35),
        pins: [
          { designator: 'J1', pinNumber: '1', x: 190, y: 510, rotation: 0, netName: 'SIG_IN', elecType: 'output' },
          { designator: 'J1', pinNumber: '2', x: 190, y: 490, rotation: 0, netName: 'GND', elecType: 'power_in' },
        ],
      },
      {
        ref: 'R1', value: '10k', libId: 'Device:R', x: 300, y: 510,
        bodyBBox: mkBox(300, 510, 15, 8), fullBBox: mkBox(300, 510, 25, 12),
        pins: [
          { designator: 'R1', pinNumber: '1', x: 275, y: 510, rotation: 180, netName: 'SIG_IN' },
          { designator: 'R1', pinNumber: '2', x: 325, y: 510, rotation: 0, netName: 'SIG_MID' },
        ],
      },
      {
        ref: 'C1', value: '100nF', libId: 'Device:C', x: 420, y: 580,
        bodyBBox: mkBox(420, 580, 10, 15), fullBBox: mkBox(420, 580, 15, 25),
        pins: [
          { designator: 'C1', pinNumber: '1', x: 420, y: 605, rotation: 90, netName: '+3V3' },
          { designator: 'C1', pinNumber: '2', x: 420, y: 555, rotation: 270, netName: 'GND' },
        ],
      },
      {
        ref: 'U1', value: 'OPAMP', libId: 'Amplifier:OPA333', x: 460, y: 510,
        bodyBBox: mkBox(460, 510, 30, 35), fullBBox: mkBox(460, 510, 45, 45),
        pins: [
          { designator: 'U1', pinNumber: '1', x: 415, y: 510, rotation: 180, netName: 'SIG_MID', elecType: 'input' },
          { designator: 'U1', pinNumber: '2', x: 460, y: 555, rotation: 90, netName: '+3V3', elecType: 'power_in' },
          { designator: 'U1', pinNumber: '3', x: 460, y: 465, rotation: 270, netName: 'GND', elecType: 'power_in' },
          { designator: 'U1', pinNumber: '4', x: 505, y: 510, rotation: 0, netName: 'SIG_OUT', elecType: 'output' },
        ],
      },
    ],
    wires: [
      { net: 'SIG_IN', segments: [[{ x: 190, y: 510 }, { x: 275, y: 510 }]] },
      { net: 'SIG_MID', segments: [[{ x: 325, y: 510 }, { x: 415, y: 510 }]] },
      { net: '+3V3', segments: [[{ x: 420, y: 605 }, { x: 420, y: 625 }]] },
      { net: 'GND', segments: [[{ x: 420, y: 555 }, { x: 420, y: 535 }]] },
    ],
    flagsAndPorts: [
      { kind: 'netflag', net: '+3V3', x: 420, y: 625, rotation: 0, componentName: 'Power-VCC' },
      { kind: 'netflag', net: 'GND', x: 420, y: 535, rotation: 0, componentName: 'Ground-GND' },
    ],
  };

  // Defective schematic: inverted +3V3/GND pins & flags on C1, R1 overlapping U1 body + slashing wire through U1 body!
  const uglyPage = {
    components: [
      cleanPage.components[0],
      {
        ref: 'R1', value: '10k', libId: 'Device:R', x: 455, y: 510, // overlaps U1 body!
        bodyBBox: mkBox(455, 510, 15, 8), fullBBox: mkBox(455, 510, 25, 12),
        pins: [
          { designator: 'R1', pinNumber: '1', x: 430, y: 510, rotation: 180, netName: 'SIG_IN' },
          { designator: 'R1', pinNumber: '2', x: 480, y: 510, rotation: 0, netName: 'SIG_MID' },
        ],
      },
      {
        ref: 'C1', value: '100nF', libId: 'Device:C', x: 420, y: 580,
        bodyBBox: mkBox(420, 580, 10, 15), fullBBox: mkBox(420, 580, 15, 25),
        pins: [
          // Inverted: GND on top, +3V3 on bottom!
          { designator: 'C1', pinNumber: '1', x: 420, y: 555, rotation: 270, netName: '+3V3' },
          { designator: 'C1', pinNumber: '2', x: 420, y: 605, rotation: 90, netName: 'GND' },
        ],
      },
      cleanPage.components[3],
    ],
    wires: [
      // Wire slashing straight through U1's body
      { net: 'SIG_IN', segments: [[{ x: 190, y: 510 }, { x: 520, y: 510 }]] },
      { net: '+3V3', segments: [[{ x: 420, y: 555 }, { x: 420, y: 535 }]] },
      { net: 'GND', segments: [[{ x: 420, y: 605 }, { x: 420, y: 625 }]] },
    ],
    flagsAndPorts: [
      { kind: 'netflag', net: '+3V3', x: 420, y: 535, rotation: 180, componentName: 'Power-VCC' }, // inverted down!
      { kind: 'netflag', net: 'GND', x: 420, y: 625, rotation: 180, componentName: 'Ground-GND' }, // inverted up!
    ],
  };

  const cleanReport = await runDraftJudgeAdvisor(cleanPage, { topK: 4 });
  const uglyReport = await runDraftJudgeAdvisor(uglyPage, { topK: 4 });
  assert.ok(cleanReport && uglyReport, 'Draft-Judge must return reports');
  assert.equal(cleanReport.model, 'Draft-Judge');
  assert.equal(cleanReport.provider, 'cpu');
  assert.equal(cleanReport.top_k_worst.length, 4);
  assert.ok(
    cleanReport.readability_score > uglyReport.readability_score,
    `expected clean score (${cleanReport.readability_score}) > ugly score (${uglyReport.readability_score})`,
  );
  for (const w of uglyReport.top_k_worst) {
    assert.ok(CRITIC_DEFECT_MODES.includes(w.primary_defect));
    assert.ok(w.defect_score >= 0 && w.defect_score <= 1);
  }
  // Top-2 worst in uglyPage must highlight C1/R1/U1 (defective nodes)
  const top2Refs = uglyReport.top_k_worst.slice(0, 2).map((w) => w.ref);
  assert.ok(
    top2Refs.some((r) => r === 'C1' || r === 'R1' || r === 'U1'),
    `expected defective component in Top-2, got ${top2Refs.join(', ')}`,
  );
  console.log(
    `[bench] Draft-Judge CPU inference: clean=${cleanReport.readability_score} (${cleanReport.latency_ms}ms) vs ugly=${uglyReport.readability_score} (${uglyReport.latency_ms}ms), worst=${uglyReport.top_k_worst[0].ref}:${uglyReport.top_k_worst[0].primary_defect}`,
  );
});

test('Task 2 Service Integration: placeSchematicComponents preview_only emits draft_prior and audit/tidy integrate Draft-Judge with graceful degradation', async () => {
  // Minimal mock EdaBridge matching `edaSchematicWriteService` & `edaAuditTidyService` contracts
  const state = {
    comps: [
      { primitiveId: 'cmp_u1', designator: 'U1', name: 'STM32', componentType: 'part', x: 300, y: 500, rotation: 0 },
      { primitiveId: 'cmp_c1', designator: 'C1', name: '100nF', componentType: 'part', x: 305, y: 505, rotation: 0 }, // overlaps U1
      { primitiveId: 'cmp_r1', designator: 'R1', name: '10k', componentType: 'part', x: 520, y: 500, rotation: 0 },
    ],
    wires: [{ primitiveId: 'w1', net: 'SIG1', line: [330, 500, 495, 500] }],
  };
  const mockBridge = {
    supportsCli: () => false,
    async callEda(method, args = []) {
      if (method === 'dmt_SelectControl.getCurrentDocumentInfo') {
        return { documentType: 1, uuid: 'page-1', name: 'Main' };
      }
      if (method === 'dmt_Schematic.getAllSchematicPagesInfo') {
        return [{ uuid: 'page-1', name: 'Main' }];
      }
      if (method === 'sch_PrimitiveComponent.getAll') return state.comps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') {
        const pid = args[0];
        if (pid === 'cmp_u1') {
          return [
            { primitiveId: 'p1', pinNumber: '1', pinName: 'VDD', x: 300, y: 530, rotation: 90 },
            { primitiveId: 'p2', pinNumber: '2', pinName: 'GND', x: 300, y: 470, rotation: 270 },
            { primitiveId: 'p3', pinNumber: '3', pinName: 'IO1', x: 330, y: 500, rotation: 0 },
          ];
        }
        if (pid === 'cmp_c1') {
          return [
            { primitiveId: 'p4', pinNumber: '1', pinName: '1', x: 305, y: 490, rotation: 270 },
            { primitiveId: 'p5', pinNumber: '2', pinName: '2', x: 305, y: 520, rotation: 90 },
          ];
        }
        return [
          { primitiveId: 'p6', pinNumber: '1', pinName: '1', x: 495, y: 500, rotation: 180 },
          { primitiveId: 'p7', pinNumber: '2', pinName: '2', x: 545, y: 500, rotation: 0 },
        ];
      }
      if (method === 'sch_PrimitiveWire.getAll') return state.wires;
      if (method === 'sch_PrimitiveRectangle.getAll') return [];
      if (method === 'sch_PrimitiveText.getAll') return [];
      if (method === 'sch_PrimitivePolygon.getAll') return [];
      if (method === 'sch_PrimitiveAttribute.getAll') return [];
      if (method === 'sch_Netlist.getNetlist') return '';
      if (method === 'lib_Device.getByLcscIds') {
        return (args[0] ?? []).map((code) => ({
          uuid: `dev-${code}`,
          libraryUuid: 'lib-sys',
          supplierId: code,
          name: code === 'C111' ? 'AMS1117' : '100nF',
          symbolUuid: '',
        }));
      }
      return [];
    },
  };

  // 1. preview_only with Draft prior active
  const prev = await placeSchematicComponents(mockBridge, {
    preview_only: true,
    components: [
      { ref: 'U10', lcsc: 'C111', value: 'AMS1117-3.3' },
      { ref: 'C10', lcsc: 'C222', value: '100nF' },
    ],
    draft_nets: [
      { name: '+3V3', pins: [{ ref: 'U10', pin: '2' }, { ref: 'C10', pin: '1' }] },
      { name: 'GND', pins: [{ ref: 'U10', pin: '1' }, { ref: 'C10', pin: '2' }] },
    ],
  });
  assert.equal(prev.ok, true);
  assert.ok(prev.draft_prior, 'preview_only must include draft_prior when ORT is available');
  assert.equal(prev.draft_prior.model, 'Draft');
  assert.equal(prev.draft_prior.suggested_slots.length, 2);

  // 2. auditSchematic attaches Draft-Judge report
  const audit = await auditSchematic(mockBridge, { scope: 'page', run_drc: false, compare_blueprints: false });
  assert.equal(audit.ok, true);
  assert.ok(audit.draft_judge, 'auditSchematic must emit top-level draft_judge');
  assert.equal(audit.draft_judge.model, 'Draft-Judge');
  assert.ok(audit.draft_judge.top_k_worst.length >= 1);

  // 3. tidySchematic dry_run runs Draft-Judge prioritization cleanly
  const tidy = await tidySchematic(mockBridge, { operations: ['reflow_modules'], dry_run: true });
  assert.equal(tidy.ok, true);
  assert.ok(tidy.draft_judge, 'tidySchematic must emit draft_judge metadata');

  // 4. Disable ORT globally -> ALL three services degrade silently with ok=true and zero errors!
  await configureNeuralModelRegistry({ disabled: true });
  try {
    const prevOff = await placeSchematicComponents(mockBridge, {
      preview_only: true,
      components: [
        { ref: 'U10', lcsc: 'C111' },
        { ref: 'C10', lcsc: 'C222' },
      ],
    });
    assert.equal(prevOff.ok, true);
    assert.equal(prevOff.draft_prior, undefined);

    const auditOff = await auditSchematic(mockBridge, { scope: 'page', run_drc: false, compare_blueprints: false });
    assert.equal(auditOff.ok, true);
    assert.equal(auditOff.draft_judge, undefined);

    const tidyOff = await tidySchematic(mockBridge, { operations: ['home_to_sheet'], dry_run: true });
    assert.equal(tidyOff.ok, true);
    assert.equal(tidyOff.draft_judge, undefined);
  } finally {
    await configureNeuralModelRegistry({ providers: ['cpu'] });
  }
});

// ============================================================================
// 4. Task 5: Pure Rust `pcb_legalize` + Corridor-NMS + Dual-Tier `Micro` + `Micro-Judge`
// ============================================================================

function makeSyntheticSubcircuitScene(extraParts = 0) {
  const mkBox = (cx, cy, hw, hh) => ({ minXNm: cx - hw, minYNm: cy - hh, maxXNm: cx + hw, maxYNm: cy + hh });
  const mkPad = (owner, num, net, xNm, yNm, hw = 250_000, hh = 250_000) => ({
    id: `${owner}.${num}`,
    number: String(num),
    net,
    layer: 1,
    xNm,
    yNm,
    bounds: mkBox(xNm, yNm, hw, hh),
  });

  const anchorPins = [
    mkPad('U1', 1, 'SIG1', -2_000_000, 1_000_000),
    mkPad('U1', 2, 'SIG2', -2_000_000, 0),
    mkPad('U1', 3, 'SIG3', -2_000_000, -1_000_000),
    mkPad('U1', 4, 'VDD_CORE', 2_000_000, 1_000_000),
    mkPad('U1', 5, 'SIG4', 2_000_000, 0),
    mkPad('U1', 6, 'GND', 2_000_000, -1_000_000),
  ];
  for (let i = 0; i < extraParts; i++) {
    anchorPins.push(mkPad('U1', 7 + i, `EXT_${i}`, -1_500_000 + i * 500_000, -2_000_000, 140_000, 300_000));
  }

  const anchor = {
    id: 'U1',
    ref: 'U1',
    name: 'STM32',
    layer: 1,
    rotation: 0,
    xNm: 0,
    yNm: 0,
    fixed: false,
    addIntoBom: true,
    frame: mkBox(0, 0, 2_400_000, 2_400_000),
    bounds: mkBox(0, 0, 2_400_000, 2_400_000),
    pins: anchorPins,
  };

  const parts = [anchor];
  const addTwoPin = (ref, name, n1, n2, idx, hw = 700_000, hh = 400_000) => {
    const cx = 22_000_000 + (idx % 4) * 3_200_000;
    const cy = -8_000_000 + Math.floor(idx / 4) * 2_500_000;
    parts.push({
      id: ref,
      ref,
      name,
      layer: 1,
      rotation: 0,
      xNm: cx,
      yNm: cy,
      fixed: false,
      addIntoBom: true,
      frame: mkBox(cx, cy, hw, hh),
      bounds: mkBox(cx, cy, hw, hh),
      pins: [
        mkPad(ref, 1, n1, cx - 450_000, cy, 180_000, 220_000),
        mkPad(ref, 2, n2, cx + 450_000, cy, 180_000, 220_000),
      ],
    });
  };

  addTwoPin('C1', '100nF', 'VDD_CORE', 'GND', 0);
  addTwoPin('C2', '10uF', 'VDD_CORE', 'GND', 1, 1_150_000, 650_000);
  addTwoPin('R1', '10k', 'SIG1', 'GND', 2);
  addTwoPin('R2', '4.7k', 'SIG2', 'GND', 3);
  addTwoPin('R3', '1k', 'SIG3', 'GND', 4);
  addTwoPin('C3', '22pF', 'SIG4', 'GND', 5);
  for (let i = 0; i < extraParts; i++) {
    addTwoPin(`R${10 + i}`, '1k', `EXT_${i}`, 'GND', 6 + i);
  }

  return {
    target: { project: 'p-v5', pcb: 'pcb-v5', tab: 'tab-v5' },
    selected: parts.map((p) => p.id),
    board: mkBox(0, 0, 18_000_000, 18_000_000),
    outlineId: 'outline-v5',
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    silk: [],
    obstacles: [],
    parts,
  };
}

test('Task 5 (Rust pcb_legalize): Pure safe-Rust LEGALIZE frame projects overlapping components to 100% zero collision', async () => {
  const res = await legalizePcbLayoutWithRustWorker({
    usable: { minXNm: -20_000_000, minYNm: -20_000_000, maxXNm: 20_000_000, maxYNm: 20_000_000 },
    edgeClearanceNm: 500_000,
    partClearanceNm: 300_000,
    gridNm: 50_800,
    obstacles: [
      {
        id: 'U1',
        bounds: { minXNm: -2_000_000, minYNm: -2_000_000, maxXNm: 2_000_000, maxYNm: 2_000_000 },
        layerMask: 1,
        blocksVia: true,
      },
    ],
    parts: [
      {
        id: 'C1',
        proposedOrigin: { xNm: 1_500_000, yNm: 0 }, // collides with U1!
        proposedPose: 0,
        legalPoseMask: 0b1111,
        localCourtyard: { minXNm: -600_000, minYNm: -350_000, maxXNm: 600_000, maxYNm: 350_000 },
        pads: [
          { padId: '1', net: 'VCC', offsetXNm: -400_000, offsetYNm: 0 },
          { padId: '2', net: 'GND', offsetXNm: 400_000, offsetYNm: 0 },
        ],
        targetPadId: '1',
        targetAnchorPt: { xNm: 2_000_000, yNm: 0 },
        targetAnchorLayer: 1,
      },
      {
        id: 'C2',
        proposedOrigin: { xNm: 1_500_000, yNm: 0 }, // collides with BOTH U1 and C1!
        proposedPose: 0,
        legalPoseMask: 0b1111,
        localCourtyard: { minXNm: -600_000, minYNm: -350_000, maxXNm: 600_000, maxYNm: 350_000 },
        pads: [
          { padId: '1', net: 'VCC', offsetXNm: -400_000, offsetYNm: 0 },
          { padId: '2', net: 'GND', offsetXNm: 400_000, offsetYNm: 0 },
        ],
        targetPadId: '1',
        targetAnchorPt: { xNm: 2_000_000, yNm: 0 },
        targetAnchorLayer: 1,
      },
    ],
  });
  assert.ok(res, 'Rust eda-core-cli LEGALIZE must be available');
  assert.equal(res.status, 'feasible');
  assert.equal(res.violations.length, 0);
  assert.equal(res.placements.length, 2);
  const [p1, p2] = res.placements;
  // Verify exact 300 um separation between C1 and C2
  const sep =
    p1.worldCourtyard.maxXNm + 300_000 <= p2.worldCourtyard.minXNm ||
    p2.worldCourtyard.maxXNm + 300_000 <= p1.worldCourtyard.minXNm ||
    p1.worldCourtyard.maxYNm + 300_000 <= p2.worldCourtyard.minYNm ||
    p2.worldCourtyard.maxYNm + 300_000 <= p1.worldCourtyard.minYNm;
  assert.equal(sep, true, 'legalized parts must satisfy >= 300 um clearance');
});

test('Task 5 (Corridor-NMS & Auto-Tier): Enforces >= 1.5 mm diversity deduplication and auto-upgrades dense ICs to turbo', () => {
  // Corridor-NMS: cand 0 is Top-1 (score 10), cand 1 is near-duplicate (0.3mm away, score 9.5), cand 2 is diverse (2.2mm away, score 8.5)
  const y0 = new Float32Array([0.2, 0.0, 1, 0, 1, -0.2, 0.0, -1, 0, 1]);
  const y1 = new Float32Array([0.23, 0.0, 1, 0, 1, -0.23, 0.0, -1, 0, 1]); // 0.3 mm away -> suppressed!
  const y2 = new Float32Array([0.42, 0.0, 1, 0, 1, -0.42, 0.0, -1, 0, 1]); // 2.2 mm away -> selected!
  const nms = selectCorridorNmsTop2([y0, y1, y2], [10.0, 9.5, 8.5], 2, 1.5);
  assert.equal(nms.firstIdx, 0);
  assert.equal(nms.secondIdx, 2);
  assert.equal(nms.nmsTriggered, true);
  assert.ok(nms.pairDistanceMm >= 1.5);

  // Auto-tier escalation: unified K=12 model -> fast (NMS Top-2) vs dense fine-pitch IC -> turbo (NMS Top-4)
  const simpleScene = makeSyntheticSubcircuitScene(0);
  const simpleSample = buildMicroSampleFromScene(simpleScene);
  assert.ok(simpleSample);
  const tSimple = selectMicroTier(simpleSample, 'auto');
  assert.equal(tSimple.tier, 'fast');
  assert.equal(tSimple.k, 12);
  assert.equal(tSimple.routeTopK, 2);
  assert.equal(tSimple.flowModelId, 'micro_fast');

  const denseScene = makeSyntheticSubcircuitScene(5);
  const denseSample = buildMicroSampleFromScene(denseScene);
  assert.ok(denseSample);
  const tDense = selectMicroTier(denseSample, 'auto');
  assert.equal(tDense.tier, 'turbo');
  assert.equal(tDense.k, 12);
  assert.equal(tDense.routeTopK, 4);
  assert.equal(tDense.flowModelId, 'micro_turbo');

  // Strict physical comparator order: zero collision > routedConns > fewer vias > shorter wire
  assert.ok(
    comparePhysicalEval(
      { collisionFree: true, routedConns: 6, totalConns: 6, routedRatio: 1, numVias: 2, wirelengthMm: 40, routeEngine: 'rust-3d', routeMs: 1 },
      { collisionFree: true, routedConns: 5, totalConns: 6, routedRatio: 0.83, numVias: 0, wirelengthMm: 20, routeEngine: 'rust-3d', routeMs: 1 },
    ) > 0,
  );
  assert.ok(
    comparePhysicalEval(
      { collisionFree: true, routedConns: 6, totalConns: 6, routedRatio: 1, numVias: 0, wirelengthMm: 35, routeEngine: 'rust-3d', routeMs: 1 },
      { collisionFree: true, routedConns: 6, totalConns: 6, routedRatio: 1, numVias: 1, wirelengthMm: 20, routeEngine: 'rust-3d', routeMs: 1 },
    ) > 0,
  );
});

test('Task 5 (All 4 Micro/Micro-Judge ONNX Models): Real CPU end-to-end fast (K=8 v3.5+v2.6) and turbo (K=12 v3.6+v2.7) closed loop with RELAXED bumper & Rust ROUTE3D', async () => {
  const scene = makeSyntheticSubcircuitScene(0);
  const sample = buildMicroSampleFromScene(scene);
  assert.ok(sample);

  // Direct real CPU inference check across ALL 4 Micro ONNX models
  const batchV35 = await sampleMicroFlowCtmc(sample, 'micro_fast', { k: 8, steps: 16, unmaskSteps: 12, seed: 42 });
  assert.ok(batchV35 && batchV35.candidatesY5.length === 8);
  const batchV36 = await sampleMicroFlowCtmc(sample, 'micro_turbo', { k: 12, steps: 16, unmaskSteps: 12, seed: 42 });
  assert.ok(batchV36 && batchV36.candidatesY5.length === 12);

  const judgeV26 = await scoreWithMicroJudge(sample, batchV35.candidatesY5[0], 'micro_judge_balanced');
  assert.ok(judgeV26 && Number.isFinite(judgeV26.layoutScore) && Number.isFinite(judgeV26.prefScore));
  const judgeV27 = await scoreWithMicroJudge(sample, batchV36.candidatesY5[0], 'micro_judge_copper');
  assert.ok(judgeV27 && Number.isFinite(judgeV27.layoutScore) && Number.isFinite(judgeV27.prefScore));

  console.log(
    `[bench] Micro direct CPU: v3.5(K=8,16step)=${batchV35.totalFlowMs}ms | v3.6(K=12,16step)=${batchV36.totalFlowMs}ms | ` +
      `Judge v2.6=${judgeV26.latencyMs}ms (score=${judgeV26.layoutScore.toFixed(3)}) | Judge v2.7=${judgeV27.latencyMs}ms (score=${judgeV27.layoutScore.toFixed(3)})`,
  );

  // Full closed-loop P3 run: FAST tier (K=8, v3.5 + v2.6 + NMS Top-2 + RELAXED bumper + Rust ROUTE3D)
  const fastRes = await buildMicroHybridProposal(scene, undefined, {
    tier: 'fast',
    judgeMode: 'balanced',
    seed: 101,
  });
  assert.ok(fastRes, 'fast closed loop must succeed');
  assert.equal(fastRes.micro.tier, 'fast');
  assert.equal(fastRes.micro.flowModelId, 'micro_fast');
  assert.equal(fastRes.micro.judgeModelId, 'micro_judge_balanced');
  assert.equal(fastRes.micro.kSampled, 12);
  assert.ok(fastRes.micro.kLegalized >= 1);
  assert.ok(fastRes.micro.candidates.length >= 2 && fastRes.micro.candidates.length <= 3, 'fast compares NMS Top-2 + relaxed bumper');
  assert.ok(['micro_fast', 'relaxed_bumper'].includes(fastRes.micro.winnerSource));
  assert.ok(fastRes.micro.candidates.every((c) => c.physical.collisionFree), '100% zero collision');
  assert.ok(fastRes.micro.candidates.some((c) => c.source === 'relaxed_bumper'), 'RELAXED bumper must participate');
  assert.ok(fastRes.micro.candidates.every((c) => c.physical.routeEngine === 'rust-3d'), 'must use real Rust ROUTE3D');

  // Full closed-loop P3 run: TURBO tier (K=12, v3.6 DoMinO + v2.7-ListCal + NMS Top-2 + RELAXED bumper + Rust ROUTE3D)
  const turboRes = await buildMicroHybridProposal(scene, undefined, {
    tier: 'turbo',
    judgeMode: 'copper',
    seed: 102,
  });
  assert.ok(turboRes, 'turbo closed loop must succeed');
  assert.equal(turboRes.micro.tier, 'turbo');
  assert.equal(turboRes.micro.flowModelId, 'micro_turbo');
  assert.equal(turboRes.micro.judgeModelId, 'micro_judge_copper');
  assert.equal(turboRes.micro.kSampled, 12);
  assert.ok(turboRes.micro.kLegalized >= 1);
  assert.ok(turboRes.micro.candidates.length >= Math.min(4, turboRes.micro.kLegalized) + 1, 'turbo compares NMS Top-4 + relaxed bumper');
  assert.ok(['micro_turbo', 'relaxed_bumper'].includes(turboRes.micro.winnerSource));
  assert.ok(turboRes.micro.candidates.every((c) => c.physical.collisionFree), '100% zero collision');

  console.log(
    `[bench] P3 Closed-Loop: FAST winner=${fastRes.micro.winnerSource} (${fastRes.micro.timingsMs.total}ms, legal=${fastRes.micro.kLegalized}/8) | ` +
      `TURBO winner=${turboRes.micro.winnerSource} (${turboRes.micro.timingsMs.total}ms, legal=${turboRes.micro.kLegalized}/12)`,
  );

  // Graceful degradation when ORT disabled -> 100% falls back to deterministic RELAXED bumper
  const fallbackRes = await buildMicroHybridProposal(scene, undefined, {
    tier: 'fast',
    registry: new NeuralModelRegistry({ disabled: true }),
  });
  assert.ok(fallbackRes, 'must gracefully fall back to RELAXED when ORT is disabled');
  assert.equal(fallbackRes.engine, 'rust-relaxed-fallback');
  assert.equal(fallbackRes.micro.winnerSource, 'relaxed_bumper');
  assert.ok(fallbackRes.plan.moves.length >= 4);
});

test('Task 5 Service Integration: createPcbLayout supports microTier/microJudgeMode/microEnabled and gracefully degrades to RELAXED', async () => {
  const state = {
    project: 'p-micro-svc',
    pcb: 'pcb-micro-svc',
    tab: 't-micro-svc',
    selection: ['U1'],
    parts: [
      { id: 'U1', x: 0, y: 0, rot: 0, n1: 'SIG1', n2: 'SIG2', w: 220, h: 220, locked: false, group: 0 },
      { id: 'C1', x: 1850, y: 0, rot: 0, n1: 'SIG1', n2: 'GND', w: 50, h: 26, locked: false, group: 0 },
      { id: 'R1', x: 1850, y: 120, rot: 0, n1: 'SIG2', n2: 'GND', w: 60, h: 30, locked: false, group: 0 },
    ],
  };
  let seq = 0;
  const partBox = (p) => {
    const hw = (p.rot % 180 ? p.h : p.w) / 2;
    const hh = (p.rot % 180 ? p.w : p.h) / 2;
    return { left: p.x - hw, right: p.x + hw, bottom: p.y - hh, top: p.y + hh };
  };
  const pinPos = (p, i) => {
    const off = i === 0 ? -p.w * 0.35 : p.w * 0.35;
    const rad = (p.rot * Math.PI) / 180;
    return { x: p.x + Math.round(off * Math.cos(rad)), y: p.y + Math.round(off * Math.sin(rad)), net: i === 0 ? p.n1 : p.n2 };
  };
  const eda = {
    dmt_SelectControl: { getCurrentDocumentInfo: async () => ({ documentType: 3, parentProjectUuid: state.project, uuid: state.pcb, tabId: state.tab }) },
    dmt_Pcb: { getCurrentPcbInfo: async () => ({ uuid: state.pcb, parentProjectUuid: state.project }) },
    pcb_SelectControl: { getAllSelectedPrimitives_PrimitiveId: async () => state.selection.slice() },
    sys_FileManager: {
      getDocumentSource: async () =>
        [
          `{"type":"DOCHEAD"}||{"uuid":"${state.pcb}","docType":"PCB","seq":${++seq}}|`,
          ...state.parts.map(
            (p) => `{"type":"COMPONENT","id":"${p.id}"}||{"groupId":0,"partitionId":"","locked":false,"attrs":{"Group ID":"","Reuse Block":"","DeviceName":"{\\"name\\":\\"${p.id}\\"}"}}|`,
          ),
        ].join('\n'),
    },
    pcb_PrimitivePolyline: {
      getAll: async () => [{ getState_PrimitiveId: () => 'edge', getState_LineWidth: () => 10, getState_Polygon: () => ({ getSource: () => ['R', -1500, 1500, 3000, 3000, 0, 0] }) }],
    },
    pcb_PrimitiveComponent: {
      getAll: async () =>
        state.parts.map((p) => ({
          getState_PrimitiveId: () => p.id, getState_Designator: () => p.id, getState_Name: () => p.id,
          getState_Layer: () => 1, getState_Rotation: () => p.rot, getState_X: () => p.x, getState_Y: () => p.y,
          getState_PrimitiveLock: () => false, getState_AddIntoBom: () => true, getState_UniqueId: () => p.id,
          getState_Pads: () => [{ primitiveId: 'p1', padNumber: '1', net: p.n1 }, { primitiveId: 'p2', padNumber: '2', net: p.n2 }],
        })),
    },
    pcb_Primitive: {
      findPrimitives: async () => {
        const items = [{ primitiveId: 'edge', type: 'Polyline', layerId: 11, net: '', locked: false, bbox: { left: -1505, right: 1505, bottom: -1505, top: 1505 } }];
        for (const p of state.parts) {
          items.push({ primitiveId: p.id, type: 'Component', layerId: 1, net: '', locked: false, bbox: partBox(p) });
          for (const i of [0, 1]) {
            const pin = pinPos(p, i);
            items.push({ primitiveId: `${p.id}p${i + 1}`, componentId: p.id, type: 'ComponentPad', layerId: 1, net: pin.net, locked: false, bbox: { left: pin.x - 10, right: pin.x + 10, bottom: pin.y - 10, top: pin.y + 10 } });
          }
        }
        return { total: items.length, items, hasMore: false };
      },
    },
  };
  const cli = {
    async callCliCommand(cmd, args) {
      if (cmd === 'session.list') return [{ sessionId: 'gui', status: 'alive', headless: false, title: 'Board' }];
      if (cmd === 'invoke' && args.code.includes('piLayout.capture(')) return capture(eda, args.args);
      if (cmd === 'invoke' && args.code.includes('piLayout.apply(')) return apply(eda, args.args);
      throw new Error(`Unexpected cmd: ${cmd}`);
    },
  };

  const service = createPcbLayout(cli, (fn) => fn());

  // 1. Preview with Micro fast tier enabled
  const prevMicro = await service({
    action: 'preview',
    session: 'gui',
    compare: true,
    discover: true,
    layoutMode: 'relaxed',
    microEnabled: true,
    microTier: 'fast',
    microJudgeMode: 'balanced',
  });
  assert.equal(prevMicro.layoutMode, 'relaxed');
  assert.ok(prevMicro.microMetrics, 'microMetrics must be returned when microEnabled=true');
  assert.equal(prevMicro.microMetrics.tier, 'fast');
  assert.equal(prevMicro.microMetrics.kSampled, 12);
  assert.equal(prevMicro.review.moves.length, 2);

  // 2. Preview with microEnabled: false skips neural loop cleanly
  const prevOff = await service({
    action: 'preview',
    session: 'gui',
    compare: true,
    discover: true,
    layoutMode: 'relaxed',
    microEnabled: false,
  });
  assert.equal(prevOff.layoutMode, 'relaxed');
  assert.equal(prevOff.microMetrics, undefined);
  assert.equal(prevOff.review.moves.length, 2);
});

// ============================================================================
// 8. SCH Draft + Draft-Judge Co-Pilot Regression Suite (String Nets, G5 Pose,
//    Virtual Sandbox Judge, Page Cache Auto-Adoption, Live Micro-Critic)
// ============================================================================

test('SCH Draft Co-Pilot: string-format draft_nets, anchor-first left->right order, G5 polarity, virtual Draft-Judge & page cache adoption', async () => {
  clearDraftBlueprintCache();

  // 1. normalizeDraftNets accepts BOTH tool-schema string arrays ("U1.5") and object pairs ({ ref, pin })
  const normalized = normalizeDraftNets([
    { name: 'VBUS_5V', pins: ['J1.A4B9', 'U1.3', { ref: 'C1', pin: '1' }] },
    { name: 'GND', pins: ['J1:A1B12', 'C1.2', 'U1.1'] },
  ]);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0].pins, [
    { ref: 'J1', pin: 'A4B9' },
    { ref: 'U1', pin: '3' },
    { ref: 'C1', pin: '1' },
  ]);

  const mk2Pin = (id) => ({
    symbolUuid: id,
    bodyBBox: { minX: -10, minY: -5, maxX: 10, maxY: 5 },
    fullBBox: { minX: -20, minY: -10, maxX: 20, maxY: 10 },
    twoPinOrientation: 'horizontal',
    pins: [
      { pinNumber: '1', pinName: '1', x: -20, y: 0, rotation: 180, side: 'left', length: 10 },
      { pinNumber: '2', pinName: '2', x: 20, y: 0, rotation: 0, side: 'right', length: 10 },
    ],
  });
  const j1Geom = {
    symbolUuid: 'j1',
    bodyBBox: { minX: -30, minY: -60, maxX: 30, maxY: 60 },
    fullBBox: { minX: -30, minY: -60, maxX: 50, maxY: 60 },
    pins: [
      { pinNumber: 'A4B9', pinName: 'VBUS', x: 50, y: 40, rotation: 0, side: 'right', length: 20, direction: 'power_out' },
      { pinNumber: 'A6', pinName: 'DP', x: 50, y: 10, rotation: 0, side: 'right', length: 20, direction: 'bidirectional' },
      { pinNumber: 'A7', pinName: 'DM', x: 50, y: 0, rotation: 0, side: 'right', length: 20, direction: 'bidirectional' },
      { pinNumber: 'A5', pinName: 'CC1', x: 50, y: -20, rotation: 0, side: 'right', length: 20, direction: 'passive' },
      { pinNumber: 'B5', pinName: 'CC2', x: 50, y: -30, rotation: 0, side: 'right', length: 20, direction: 'passive' },
      { pinNumber: 'A1B12', pinName: 'GND', x: 50, y: -50, rotation: 0, side: 'right', length: 20, direction: 'power_in' },
    ],
  };
  const u1Geom = {
    symbolUuid: 'u1',
    bodyBBox: { minX: -30, minY: -20, maxX: 30, maxY: 20 },
    fullBBox: { minX: -50, minY: -40, maxX: 50, maxY: 20 },
    pins: [
      { pinNumber: '3', pinName: 'VIN', x: -50, y: 0, rotation: 180, side: 'left', length: 20, direction: 'power_in' },
      { pinNumber: '2', pinName: 'VOUT', x: 50, y: 0, rotation: 0, side: 'right', length: 20, direction: 'power_out' },
      { pinNumber: '1', pinName: 'GND', x: 0, y: -40, rotation: 270, side: 'bottom', length: 20, direction: 'power_in' },
    ],
  };
  const geomMap = new Map([
    ['J1', j1Geom],
    ['U1', u1Geom],
    ['R1', mk2Pin('r1')],
    ['R2', mk2Pin('r2')],
    ['C1', mk2Pin('c1')],
    ['C4', mk2Pin('c4')],
    ['R3', mk2Pin('r3')],
    ['D2', mk2Pin('d2')],
  ]);
  const comps = [
    { ref: 'J1', value: 'USB-C', libId: 'USB-C', geometry: j1Geom },
    { ref: 'R1', value: '5.1k', libId: 'R', geometry: geomMap.get('R1') },
    { ref: 'R2', value: '5.1k', libId: 'R', geometry: geomMap.get('R2') },
    { ref: 'U1', value: 'AMS1117-3.3', libId: 'LDO', geometry: u1Geom },
    { ref: 'C1', value: '10uF', libId: 'C', geometry: geomMap.get('C1') },
    { ref: 'C4', value: '22uF', libId: 'C', geometry: geomMap.get('C4') },
    { ref: 'R3', value: '1k', libId: 'R', geometry: geomMap.get('R3') },
    { ref: 'D2', value: 'LED_GREEN', libId: 'LED', geometry: geomMap.get('D2') },
  ];
  const netsStr = [
    { name: 'VBUS_5V', pins: ['J1.A4B9', 'C1.1', 'U1.3'] },
    { name: 'VDD_3V3', pins: ['U1.2', 'C4.1', 'R3.1'] },
    { name: 'GND', pins: ['J1.A1B12', 'R1.2', 'R2.2', 'C1.2', 'U1.1', 'C4.2', 'D2.2'] },
    { name: 'USB_CC1', pins: ['J1.A5', 'R1.1'] },
    { name: 'USB_CC2', pins: ['J1.B5', 'R2.1'] },
    { name: 'LED_A', pins: ['R3.2', 'D2.1'] },
    { name: 'MCU_USB_DP', pins: ['J1.A6'] },
  ];

  // 2. Full pre-write Draft + Virtual Draft-Judge blueprint compiler
  const bp = await compileDraftBlueprintWithJudge({
    components: comps,
    nets: netsStr,
    safeArea: { has_sheet: true, show_title_block: false, recommended_main_area: { minX: 40, minY: 40, maxX: 1615, maxY: 1130 } },
    existingObstacles: [],
    geomByRef: geomMap,
  });
  assert.ok(bp, 'compileDraftBlueprintWithJudge must succeed on string-format draft_nets');
  assert.equal(bp.model, 'Draft+Draft-Judge');
  assert.ok(bp.virtual_judge && bp.virtual_judge.candidates_evaluated >= 2, 'virtual Draft-Judge must score >=2 candidates');
  assert.ok(bp.micro_blocks.every((mb) => mb.refs.length <= 8), 'every micro_block must respect MAX_MICRO_BLOCK_BATCH');

  const slotOf = (r) => bp.suggested_slots.find((s) => s.ref === r);
  const sJ1 = slotOf('J1');
  const sU1 = slotOf('U1');
  const sR3 = slotOf('R3');
  const sD2 = slotOf('D2');
  const sC1 = slotOf('C1');
  const sC4 = slotOf('C4');
  assert.ok(sJ1 && sU1 && sR3 && sD2 && sC1 && sC4);
  // Strict left -> right signal flow: USB-C inlet -> LDO -> LED indicator!
  assert.ok(sJ1.x < sU1.x, `J1 (${sJ1.x}) must be strictly LEFT of U1 (${sU1.x})`);
  assert.ok(sU1.x < sR3.x, `U1 (${sU1.x}) must be strictly LEFT of LED chain R3 (${sR3.x})`);
  // LED vertical stack: R3 above D2 on same X!
  assert.equal(sR3.x, sD2.x, 'R3 and D2 must share X column');
  assert.ok(sR3.y > sD2.y, `R3 (${sR3.y}) must sit ABOVE D2 (${sD2.y})`);
  // G5 polarity invariant: horizontal pin1(-20,0)/pin2(+20,0) -> rot=270 puts pin1 TOP (+Y) & pin2 BOTTOM (-Y)
  assert.equal(sC1.rotation, 270, 'C1 must rotate 270° so pin 1 (VBUS_5V) is TOP and pin 2 (GND) is BOTTOM');
  assert.equal(sC4.rotation, 270, 'C4 must rotate 270° so pin 1 (VDD_3V3) is TOP and pin 2 (GND) is BOTTOM');
  // Wiring guide separates power flags, direct wires, and cross-page NetPorts
  assert.ok(bp.wiring_guide.power_flags.some((p) => p.net === 'VBUS_5V'));
  assert.ok(bp.wiring_guide.direct_wires.some((d) => d.net === 'USB_CC1'));
  assert.ok(bp.wiring_guide.net_ports.some((p) => p.net === 'MCU_USB_DP'));

  // 3. Instant manual polarity check catches upside-down 2-pin cap (rot=90 puts pin1 BOTTOM, pin2 TOP!)
  const badPol = checkManualPlacementPolarity('C1', geomMap.get('C1'), 90, false, netsStr);
  assert.ok(badPol && badPol.includes('电源脚朝下倒立'), `expected polarity inversion warning, got: ${badPol}`);
  const goodPol = checkManualPlacementPolarity('C1', geomMap.get('C1'), 270, false, netsStr);
  assert.equal(goodPol, null);
});

test('SCH Live Draft-Judge: unnamed wire-to-flag net propagation, top-edge 180° GND guard & connectSchematicNets micro-critic', async () => {
  clearDraftBlueprintCache();

  // 1. Live Draft-Judge catches upside-down 2-pin cap connected ONLY via unnamed wires to VCC/GND flags (no netPins!)
  const invertedCapPage = {
    components: [
      {
        ref: 'U1', value: 'LDO', libId: 'LDO', x: 200, y: 500,
        bodyBBox: { minX: 170, minY: 480, maxX: 230, maxY: 520 },
        fullBBox: { minX: 150, minY: 460, maxX: 250, maxY: 520 },
        pins: [
          { designator: 'U1', pinNumber: '3', x: 150, y: 500, rotation: 180 },
          { designator: 'U1', pinNumber: '2', x: 250, y: 500, rotation: 0 },
          { designator: 'U1', pinNumber: '1', x: 200, y: 460, rotation: 270 },
        ],
      },
      {
        ref: 'C1', value: '100nF', libId: 'C', x: 320, y: 480,
        bodyBBox: { minX: 315, minY: 470, maxX: 325, maxY: 490 },
        fullBBox: { minX: 310, minY: 460, maxX: 330, maxY: 500 },
        pins: [
          // Upside-down: top pin goes to GND, bottom pin goes to +3V3!
          { designator: 'C1', pinNumber: '2', x: 320, y: 500, rotation: 90 },
          { designator: 'C1', pinNumber: '1', x: 320, y: 460, rotation: 270 },
        ],
      },
    ],
    wires: [
      // Unnamed wires connecting pins to netflags!
      { segments: [[{ x: 320, y: 500 }, { x: 320, y: 520 }]] },
      { segments: [[{ x: 320, y: 460 }, { x: 320, y: 440 }]] },
      { segments: [[{ x: 200, y: 460 }, { x: 200, y: 440 }]] },
      { segments: [[{ x: 250, y: 500 }, { x: 270, y: 500 }]] },
    ],
    flagsAndPorts: [
      { kind: 'netflag', net: 'GND', x: 320, y: 520, rotation: 180, componentName: 'GND' },
      { kind: 'netflag', net: '+3V3', x: 320, y: 440, rotation: 180, componentName: 'VCC' },
      { kind: 'netflag', net: 'GND', x: 200, y: 440, rotation: 0, componentName: 'GND' },
      { kind: 'netflag', net: '+3V3', x: 270, y: 500, rotation: 0, componentName: 'VCC' },
    ],
  };
  const invFb = await evaluateLiveDraftJudgeFeedback(invertedCapPage, { alertThreshold: 0.5 });
  assert.ok(invFb, 'evaluateLiveDraftJudgeFeedback must return feedback');
  assert.ok(
    invFb.alerts.some((a) => a.ref === 'C1' && a.defect === 'power_gnd_inverted' && a.suggested_rotation_delta === 180),
    `expected C1 power_gnd_inverted alert with 180° hint, got: ${JSON.stringify(invFb.alerts)}`,
  );

  // 2. End-to-end connectSchematicNets emits compact live draft_judge feedback and degrades cleanly when ORT disabled
  const liveComps = [
    { primitiveId: 'cJ1', componentType: 'part', designator: 'J1', name: 'CONN_2', x: 200, y: 500, rotation: 0 },
    { primitiveId: 'cR1', componentType: 'part', designator: 'R1', name: '10k', x: 320, y: 500, rotation: 0 },
  ];
  const livePins = {
    cJ1: [
      { primitiveId: 'p1', pinNumber: '1', pinName: 'SIG', x: 230, y: 510, rotation: 0 },
      { primitiveId: 'p2', pinNumber: '2', pinName: 'GND', x: 230, y: 490, rotation: 0 },
    ],
    cR1: [
      { primitiveId: 'p3', pinNumber: '1', pinName: '1', x: 300, y: 510, rotation: 180 },
      { primitiveId: 'p4', pinNumber: '2', pinName: '2', x: 340, y: 510, rotation: 0 },
    ],
  };
  const liveWires = [];
  let wSeq = 0;
  const mockBridge = {
    async callEda(method, args) {
      if (method === 'dmt_Schematic.getCurrentSchematicPageInfo') return { uuid: 'pg_live', name: 'P1_Live' };
      if (method === 'sch_PrimitiveComponent.getAll') return liveComps;
      if (method === 'sch_PrimitiveComponent.getAllPinsByPrimitiveId') return livePins[args[0]] ?? [];
      if (method === 'sch_PrimitiveWire.getAll') return liveWires;
      if (method === 'sch_PrimitiveWire.create') {
        const w = { primitiveId: `w${++wSeq}`, line: args[0], net: args[1] ?? '' };
        liveWires.push(w);
        return w;
      }
      return true;
    },
  };

  const connRes = await connectSchematicNets(mockBridge, {
    wires: [{ from: 'J1.1', to: 'R1.1' }],
  });
  assert.equal(connRes.ok, true);
  assert.ok(connRes.draft_judge, 'connectSchematicNets must attach live draft_judge micro-critic feedback');
  assert.ok(typeof connRes.draft_judge.readability_index === 'number');
  assert.ok(['clean', 'minor', 'needs_attention'].includes(connRes.draft_judge.status));

  // Graceful degradation when ORT disabled
  await configureNeuralModelRegistry({ disabled: true });
  try {
    const connOff = await connectSchematicNets(mockBridge, {
      wires: [{ from: 'J1.1', to: 'R1.1' }],
    });
    assert.equal(connOff.ok, true);
    assert.equal(connOff.draft_judge, undefined);
  } finally {
    await configureNeuralModelRegistry({ disabled: false });
  }
});
