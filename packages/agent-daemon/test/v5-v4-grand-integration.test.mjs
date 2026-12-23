import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import { register } from 'tsx/esm/api';

// Enforce pure CPU in all tests (VRAM ceiling invariant)
process.env.CUDA_VISIBLE_DEVICES = '-1';
process.env.EDA_ORT_PROVIDERS = 'cpu';

const loader = register({ namespace: 'v5-v4-grand-integration' });
const use = (rel) => loader.import(rel, import.meta.url);

const {
  NEURAL_MODEL_IDS,
  NeuralModelRegistry,
  getNeuralModelRegistry,
  shutdownNeuralModels,
} = await use('../src/ml/modelRegistry.ts');
const {
  buildMacroInputsFromScene,
  runMacroFloorplanAdvisor,
} = await use('../src/pcb/macroFloorplanAdvisor.ts');
const { buildMacroFloorplanDraft } = await use('../src/pcb/floorplanService.ts');
const { planModuleByWorkOrder } = await use('../src/pcb/layoutService.ts');
const { signedBoxGapMm } = await use('../src/pcb/macroWorkOrder.ts');
const {
  packDualRag,
  buildSignoffAndHandoffPacks,
} = await use('../src/tools/dualRagPacker.ts');
const { LessonSkillStore, resetLessonSkillStore } = await use('../src/tools/lessonSkillStore.ts');
const {
  SubcircuitStore,
  resetSubcircuitStore,
} = await use('../src/tools/subcircuitStore.ts');
const {
  harvestPassedSubcircuits,
  submitModuleArtifact,
} = await use('../src/tools/workflowService.ts');
const { resetPartsMemoryService } = await use('../src/tools/partsMemoryService.ts');
const {
  findEdaCoreBinary,
  runBusPlanRust,
  runTuneBusRust,
  runMnaSimRust,
  MNA_SCOPE_LIMITATIONS,
  shutdownRustWorker,
} = await use('../src/pcb/rustCoreBridge.ts');
const { startDaemon } = await use('../src/server.ts');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePart({ id, ref, name = '', xMm, yMm, wMm, hMm, rotation = 0, layer = 1, fixed = false, addIntoBom = true, pins }) {
  const xNm = Math.round(xMm * 1e6);
  const yNm = Math.round(yMm * 1e6);
  const hw = Math.round((wMm * 1e6) / 2);
  const hh = Math.round((hMm * 1e6) / 2);
  const bounds = { minXNm: xNm - hw, minYNm: yNm - hh, maxXNm: xNm + hw, maxYNm: yNm + hh };
  return {
    id,
    ref,
    name,
    xNm,
    yNm,
    layer,
    rotation,
    fixed,
    addIntoBom,
    frame: bounds,
    bounds,
    pins: pins.map((p, idx) => {
      const pxNm = xNm + Math.round((p.dxMm ?? 0) * 1e6);
      const pyNm = yNm + Math.round((p.dyMm ?? 0) * 1e6);
      return {
        id: `${id}_p${idx + 1}`,
        number: String(p.number),
        net: p.net,
        layer: p.layer ?? layer,
        xNm: pxNm,
        yNm: pyNm,
        bounds: { minXNm: pxNm - 250_000, minYNm: pyNm - 250_000, maxXNm: pxNm + 250_000, maxYNm: pyNm + 250_000 },
      };
    }),
  };
}

function makeMultiModuleMacroScene() {
  return {
    target: { project: 'proj-v4', pcb: 'pcb-macro-test-001', tab: 'tab-1' },
    selected: [],
    outlineId: 'board-1',
    board: { minXNm: 0, minYNm: 0, maxXNm: 80_000_000, maxYNm: 60_000_000 },
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
      { id: 3, name: 'Inner1_GND', signal: false },
      { id: 4, name: 'Inner2_PWR', signal: false },
    ],
    silk: [],
    obstacles: [],
    parts: [
      makePart({
        id: 'p_j1', ref: 'J1', name: 'USB-C-16P', xMm: 4, yMm: 30, wMm: 8, hMm: 9, fixed: true,
        pins: [
          { number: '1', net: 'VBUS_5V', dxMm: 3, dyMm: 2 },
          { number: '2', net: 'USB_DP', dxMm: 3, dyMm: 0.5 },
          { number: '3', net: 'USB_DM', dxMm: 3, dyMm: -0.5 },
          { number: '4', net: 'GND', dxMm: 3, dyMm: -2 },
        ],
      }),
      makePart({
        id: 'p_u1', ref: 'U1', name: 'AMS1117-3.3 LDO', xMm: 20, yMm: 42, wMm: 6.5, hMm: 3.5,
        pins: [
          { number: '1', net: 'GND', dxMm: -2, dyMm: -1 },
          { number: '2', net: 'VDD_3V3', dxMm: 2, dyMm: 0 },
          { number: '3', net: 'VBUS_5V', dxMm: -2, dyMm: 1 },
        ],
      }),
      makePart({
        id: 'p_c1', ref: 'C1', name: '10uF 0603', xMm: 15, yMm: 44, wMm: 1.6, hMm: 0.8,
        pins: [
          { number: '1', net: 'VBUS_5V', dxMm: -0.6, dyMm: 0 },
          { number: '2', net: 'GND', dxMm: 0.6, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_c2', ref: 'C2', name: '10uF 0603', xMm: 25, yMm: 44, wMm: 1.6, hMm: 0.8,
        pins: [
          { number: '1', net: 'VDD_3V3', dxMm: -0.6, dyMm: 0 },
          { number: '2', net: 'GND', dxMm: 0.6, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_u2', ref: 'U2', name: 'STM32F405RGT6 MCU', xMm: 42, yMm: 30, wMm: 12, hMm: 12,
        pins: [
          { number: '1', net: 'VDD_3V3', dxMm: -5, dyMm: 4 },
          { number: '2', net: 'GND', dxMm: -5, dyMm: -4 },
          { number: '3', net: 'USB_DP', dxMm: -5, dyMm: 1 },
          { number: '4', net: 'USB_DM', dxMm: -5, dyMm: -1 },
          { number: '5', net: 'HSE_IN', dxMm: 0, dyMm: -5 },
          { number: '6', net: 'HSE_OUT', dxMm: 2, dyMm: -5 },
          { number: '7', net: 'ADC_IN0', dxMm: 5, dyMm: 1 },
        ],
      }),
      makePart({
        id: 'p_c3', ref: 'C3', name: '100nF 0402', xMm: 36, yMm: 35, wMm: 1.0, hMm: 0.5,
        pins: [
          { number: '1', net: 'VDD_3V3', dxMm: -0.4, dyMm: 0 },
          { number: '2', net: 'GND', dxMm: 0.4, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_y1', ref: 'Y1', name: '8MHz XTAL 3225', xMm: 44, yMm: 16, wMm: 3.2, hMm: 2.5,
        pins: [
          { number: '1', net: 'HSE_IN', dxMm: -1, dyMm: 0 },
          { number: '2', net: 'HSE_OUT', dxMm: 1, dyMm: 0 },
          { number: '3', net: 'GND', dxMm: 0, dyMm: -1 },
        ],
      }),
      makePart({
        id: 'p_u3', ref: 'U3', name: 'OPA350 Analog Amp', xMm: 64, yMm: 28, wMm: 5, hMm: 4,
        pins: [
          { number: '1', net: 'ADC_IN0', dxMm: -2, dyMm: 0 },
          { number: '2', net: 'AIN_EXT', dxMm: 2, dyMm: 0 },
          { number: '3', net: 'VDD_3V3', dxMm: 0, dyMm: 1.5 },
          { number: '4', net: 'GND', dxMm: 0, dyMm: -1.5 },
        ],
      }),
      makePart({
        id: 'p_r1', ref: 'R1', name: '100R 0402', xMm: 56, yMm: 28, wMm: 1.0, hMm: 0.5,
        pins: [
          { number: '1', net: 'ADC_IN0', dxMm: -0.4, dyMm: 0 },
          { number: '2', net: 'AIN_EXT', dxMm: 0.4, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'p_j2', ref: 'J2', name: 'SMA-EDGE', xMm: 76, yMm: 28, wMm: 6, hMm: 6, fixed: true,
        pins: [
          { number: '1', net: 'AIN_EXT', dxMm: -2, dyMm: 0 },
          { number: '2', net: 'GND', dxMm: -2, dyMm: -2 },
        ],
      }),
    ],
  };
}

test.after(async () => {
  await shutdownNeuralModels();
  shutdownRustWorker();
  await loader.unregister();
});

// ============================================================================
// 1. Macro (BoardFlow-HG v2.1) SHA-256 + Real Pure-CPU ONNX + Graceful Degrade
// ============================================================================

test('1. Macro (BoardFlow-HG v2.1) SHA-256, real pure-CPU ONNX inference (PCB-only & Sch-priors), legalization & graceful degradation', async () => {
  assert.ok(NEURAL_MODEL_IDS.includes('macro'), 'NEURAL_MODEL_IDS must include macro');
  const reg = getNeuralModelRegistry();
  const entry = reg.getManifestEntry('macro');
  assert.ok(entry, 'macro entry must exist in manifest.json');
  assert.equal(entry.family, 'boardflow_hg');
  assert.equal(entry.bytes, 6852854);
  assert.equal(entry.sha256, '5880a55dbb3f5f8488c039f0a34dfc2d622c8b11158471e48219cd781d18ee98');

  const absPath = reg.modelPath('macro');
  assert.ok(absPath && fs.existsSync(absPath), `macro ONNX file missing: ${absPath}`);
  const actualSha = createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  assert.equal(actualSha, entry.sha256);
  const ver = await reg.verifyModel('macro');
  assert.equal(ver.ok, true);

  assert.equal(await reg.isModelAvailable('macro'), true, 'local python+onnxruntime must be available for Macro');

  const scene = makeMultiModuleMacroScene();
  const moduleMap = {
    J1: 'mod_io',
    U1: 'mod_pwr', C1: 'mod_pwr', C2: 'mod_pwr',
    U2: 'mod_mcu', C3: 'mod_mcu', Y1: 'mod_mcu',
    U3: 'mod_analog', R1: 'mod_analog', J2: 'mod_analog',
  };

  // Verify exact 28-tensor feature construction
  const built = buildMacroInputsFromScene(scene, { moduleMap });
  assert.ok(built);
  assert.equal(built.tensors.length, 28, 'Macro ONNX expects exact 28 input tensors');

  // Real CPU ONNX inference (cold, PCB-only has_sch=0, E=0)
  const adviceCold = await runMacroFloorplanAdvisor(scene, { moduleMap });
  assert.ok(adviceCold, 'Macro ONNX advisor must succeed on local CPU');
  assert.equal(adviceCold.modelId, 'macro');
  assert.equal(adviceCold.providerUsed, 'cpu');
  assert.equal(adviceCold.usedSchematicPriors, false);
  assert.equal(adviceCold.componentPredictions.length, 10);
  assert.equal(adviceCold.modules.length, 4);

  // Verify zero lock drift on fixed connectors J1/J2 and all predictions inside board bounds
  const predJ1 = adviceCold.componentPredictions.find((p) => p.ref === 'J1');
  assert.ok(predJ1 && predJ1.locked);
  assert.ok(Math.abs(predJ1.xMm - 4) < 0.05 && Math.abs(predJ1.yMm - 30) < 0.05, `locked J1 drifted: ${JSON.stringify(predJ1)}`);
  for (const p of adviceCold.componentPredictions) {
    assert.ok(p.xMm >= 0 && p.xMm <= 80 && p.yMm >= 0 && p.yMm <= 60, `pred out of board: ${p.ref}`);
  }
  // Verify legalized module regionBoxes have ZERO overlap
  for (let i = 0; i < adviceCold.modules.length; i++) {
    for (let j = i + 1; j < adviceCold.modules.length; j++) {
      const gap = signedBoxGapMm(adviceCold.modules[i].regionBox, adviceCold.modules[j].regionBox);
      assert.ok(gap >= -1e-3, `module boxes overlap (${adviceCold.modules[i].moduleId} vs ${adviceCold.modules[j].moduleId}): gap=${gap}`);
    }
  }

  // Real CPU ONNX inference (warm, with schematic weak relations has_sch=1, E>0)
  const schHints = {
    J1: { x: 10, y: 50 }, U1: { x: 35, y: 70 }, C1: { x: 25, y: 72 }, C2: { x: 45, y: 72 },
    U2: { x: 80, y: 50 }, C3: { x: 70, y: 62 }, Y1: { x: 82, y: 25 },
    U3: { x: 120, y: 50 }, R1: { x: 105, y: 50 }, J2: { x: 145, y: 50 },
  };
  const adviceWarmSch = await runMacroFloorplanAdvisor(scene, { moduleMap, schematicCoords: schHints });
  assert.ok(adviceWarmSch && adviceWarmSch.usedSchematicPriors === true);
  console.log(
    `[bench] Macro (BoardFlow-HG v2.1, V=10) CPU: cold(no-sch)=${adviceCold.latencyMs}ms | warm(with-sch)=${adviceWarmSch.latencyMs}ms | rustLegalized=${adviceCold.legalizedByRust}`,
  );

  // Floorplan integration: buildMacroFloorplanDraft + workOrder validation
  const draft = await buildMacroFloorplanDraft(scene, null, { moduleMap });
  assert.equal(draft.usedMacroNeural, true);
  assert.equal(draft.workOrders.length, 4);
  assert.equal(draft.partitionReport.valid, true, `partitionReport issues: ${JSON.stringify(draft.partitionReport.issues)}`);

  // Graceful degradation: disabled ORT registry returns null with zero throw
  const disabledReg = new NeuralModelRegistry({ disabled: true });
  const degraded = await runMacroFloorplanAdvisor(scene, { moduleMap, registry: disabledReg });
  assert.equal(degraded, null);
  const draftFallback = await buildMacroFloorplanDraft(scene, null, { moduleMap, registry: disabledReg });
  assert.equal(draftFallback.usedMacroNeural, false);
  assert.ok(draftFallback.workOrders.length >= 1);
  await disabledReg.shutdown();
});

// ============================================================================
// 2. DualRagSerialPacker + matchAuditChecklist Sorting Fix + Multi-stage Search
// ============================================================================

test('2. DualRagSerialPacker pins #19/#20 hard blockers head/tail, reports overflow, isolates audit vs pcb, and matchAuditChecklist sorts by severity', () => {
  // 20 candidates where #19 is verified blocker and #20 is tail checklist hard anchor
  const candidates = [];
  for (let i = 1; i <= 18; i++) {
    candidates.push({
      id: `soft-${String(i).padStart(2, '0')}`,
      source: i % 2 === 0 ? 'subcircuit' : 'lesson',
      stage: 'audit',
      score: 0.9 - i * 0.01,
      hard: false,
      trustLevel: 'verified',
      severity: 'caution',
      text: `Soft supporting item #${i}`,
    });
  }
  // Exact duplicate soft item to verify deduplication by (stage, id) without conflict
  candidates.push({
    id: 'soft-01',
    source: 'lesson',
    stage: 'audit',
    score: 0.2,
    hard: false,
    trustLevel: 'verified',
    severity: 'caution',
    text: 'Soft supporting item #1',
  });
  candidates.push({
    id: 'hard-19-blocker',
    source: 'lesson',
    stage: 'audit',
    score: 0.5,
    hard: true,
    trustLevel: 'verified',
    severity: 'blocker',
    text: 'CRITICAL verified blocker #19: USB-C CC 5.1k pulldown mandatory',
  });
  candidates.push({
    id: 'hard-20-tail-check',
    source: 'lesson',
    stage: 'audit',
    score: 0.5,
    hard: true,
    preferTail: true,
    trustLevel: 'board_proven',
    severity: 'blocker',
    text: 'TAIL CHECKLIST #20: Verify waiver table and ERC=0 before signoff',
  });

  const packed = packDualRag(candidates, { maxItems: 8, maxChars: 4000, headSlots: 2, tailSlots: 2 });
  assert.equal(packed.needsHumanConfirm, false);
  assert.ok(packed.head.some((c) => c.id === 'hard-19-blocker'), '#19 blocker must be pinned in head');
  assert.ok(packed.tail.some((c) => c.id === 'hard-20-tail-check'), '#20 tail checklist must be pinned in tail');
  assert.ok(!packed.middle.some((c) => c.hard), 'middle must contain soft evidence only');
  const allIds = [...packed.head, ...packed.middle, ...packed.tail].map((c) => c.id);
  assert.equal(new Set(allIds).size, allIds.length, 'dedup must prevent duplicate ids');
  assert.equal(allIds.length, 8);
  assert.ok(packed.snapshotVersion.startsWith('ragpack-'));
  assert.equal(packed.conflicts.length, 0);

  // Conflicting duplicate (same stage+id, different text) MUST surface conflicts[] + needsHumanConfirm=true (P2-01)
  const conflictPack = packDualRag(
    [
      ...candidates,
      { id: 'soft-01', source: 'lesson', stage: 'audit', score: 0.2, hard: false, text: 'Conflicting soft-01 body' },
    ],
    { maxItems: 8, maxChars: 4000, headSlots: 2, tailSlots: 2 },
  );
  assert.equal(conflictPack.needsHumanConfirm, true);
  assert.equal(conflictPack.conflicts.length, 1);
  assert.equal(conflictPack.conflicts[0].reason, 'conflicting_evidence_for_same_id');

  // Hard-anchor overflow MUST NOT silently drop: must return dropped[] + needsHumanConfirm=true
  const overflowCands = [1, 2, 3, 4, 5].map((k) => ({
    id: `blocker-${k}`,
    source: 'lesson',
    stage: 'audit',
    score: 1.0 - k * 0.05,
    hard: true,
    trustLevel: 'verified',
    severity: 'blocker',
    text: `Hard blocker #${k}`,
  }));
  const overPack = packDualRag(overflowCands, { maxItems: 6, maxChars: 2000, headSlots: 2, tailSlots: 1 });
  assert.equal(overPack.needsHumanConfirm, true);
  assert.equal(overPack.head.length + overPack.tail.length, 3);
  const droppedHard = overPack.dropped.filter((d) => d.hard);
  assert.equal(droppedHard.length, 2, '2 overflowing hard anchors must be explicitly reported in dropped[]');
  assert.ok(droppedHard.every((d) => d.reason === 'hard_anchor_slot_overflow'));

  // Mutually exclusive S4 scopes: auditPack (audit only) vs handoffPack (pcb only)
  const mixedForAudit = [
    { id: 'aud-1', source: 'lesson', stage: 'audit', score: 0.9, hard: true, severity: 'blocker', text: 'Audit rule 1' },
    { id: 'pcb-leak', source: 'lesson', stage: 'pcb', score: 0.99, hard: true, severity: 'blocker', text: 'PCB rule must NOT leak into auditPack' },
  ];
  const mixedForHandoff = [
    { id: 'pcb-1', source: 'lesson', stage: 'pcb', score: 0.8, hard: true, severity: 'blocker', text: 'PCB isolation rule 1' },
    { id: 'aud-leak', source: 'lesson', stage: 'audit', score: 0.99, hard: true, severity: 'blocker', text: 'Audit rule must NOT leak into handoffPack' },
  ];
  const split = buildSignoffAndHandoffPacks({ auditCandidates: mixedForAudit, handoffCandidates: mixedForHandoff });
  assert.equal(split.scopeIsolated, true);
  assert.equal(split.rejectedFromAuditCount, 1);
  assert.equal(split.rejectedFromHandoffCount, 1);
  assert.ok(split.auditPack.head.every((c) => c.stage === 'audit'));
  assert.ok(split.handoffPack.head.every((c) => c.stage === 'pcb'));

  // LessonSkillStore.matchAuditChecklist severity sorting fix + multi-stage `stages[]` query
  const dir = makeTmpDir('lesson-sort-');
  const lStore = new LessonSkillStore({ memoryDir: dir, seedDefaults: false });
  try {
    for (let i = 1; i <= 4; i++) {
      lStore.recordLesson({
        lesson_id: `audit-caution-${i}`,
        title: `Caution ${i} on I2C`,
        stages: ['audit'],
        severity: 'caution',
        trust_level: 'candidate',
        net_patterns: ['I2C_SDA'],
        pitfall: `Minor caution ${i}`,
        remedy: `Check ${i}`,
      });
    }
    // Inserted LAST in store/cache, but verified blocker + exact LCSC+net match => MUST sort FIRST!
    lStore.recordLesson({
      lesson_id: 'audit-blocker-exact',
      title: 'Verified Blocker Exact Hit',
      stages: ['audit'],
      severity: 'blocker',
      trust_level: 'verified',
      lcsc_ids: ['C82942'],
      net_patterns: ['I2C_SDA'],
      pitfall: 'Fatal pin conflict',
      remedy: 'Fix pull-up and pin map',
    });
    lStore.recordLesson({
      lesson_id: 'pcb-rf-only',
      title: 'RF Toroid Spacing',
      stages: ['pcb'],
      severity: 'caution',
      trust_level: 'verified',
      tags: ['rf', 'toroid'],
      pitfall: 'Toroid mutual coupling',
      remedy: 'Keep >= 3mm spacing',
    });

    const checklist = lStore.matchAuditChecklist(
      {
        components: [{ ref: 'U1', part: 'ME6211', lcsc: 'C82942' }],
        nets: { I2C_SDA: ['U1.1', 'R1.1'] },
      },
      3,
    );
    assert.equal(checklist.length, 3);
    assert.equal(checklist[0].lesson_id, 'audit-blocker-exact', 'verified blocker must rank #1 instead of cache order');
    assert.equal(checklist[0].effective_severity, 'blocker');

    // Multi-stage search `stages: ['audit', 'pcb']` vs single `stage: 'pcb'`
    const multi = lStore.searchLessons('', { stages: ['audit', 'pcb'], limit: 20 });
    assert.ok(multi.some((h) => h.lesson.lesson_id === 'audit-blocker-exact'));
    assert.ok(multi.some((h) => h.lesson.lesson_id === 'pcb-rf-only'));
    const pcbOnly = lStore.searchLessons('', { stage: 'pcb', limit: 20 });
    assert.ok(pcbOnly.every((h) => h.lesson.stages.includes('pcb')));
    // P2-02: Explicit all-invalid stage/stages MUST throw RangeError instead of degenerating to unfiltered
    assert.throws(() => lStore.searchLessons('', { stage: 'not_a_stage' }), RangeError);
    assert.throws(() => lStore.searchLessons('', { stages: ['bogus1', 'bogus2'] }), RangeError);
  } finally {
    lStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Voyager VerificationReceipt Gate (SubcircuitStore + workflowService)
// ============================================================================

test('3. Voyager VerificationReceipt rejects incomplete checks or stale content_hash, promotes idempotently, and surfaces harvest warnings', async () => {
  const dir = makeTmpDir('voyager-receipt-');
  const sub = new SubcircuitStore({ memoryDir: dir });
  try {
    const bp1 = {
      ports: [
        { name: 'VIN_5V', dir: 'power' },
        { name: 'VOUT_3V3', dir: 'power' },
        { name: 'GND', dir: 'power' },
      ],
      components: [
        { ref: 'U1', part: 'ME6211C33', lcsc: 'C82942', pkg: 'SOT-23-5', is_core: true },
        { ref: 'C1', value: '1uF', lcsc: 'C52923', pkg: '0402' },
      ],
      nets: { VIN_5V: ['U1.1', 'C1.1'], GND: ['U1.2', 'C1.2'], VOUT_3V3: ['U1.5'] },
    };

    const up = sub.upsertModule({
      title: 'Voyager Gate LDO',
      domain: 'power',
      summary: '5V to 3.3V LDO',
      output_rails: ['3.3V'],
      blueprint: bp1,
      trust_level: 'candidate',
    });
    assert.equal(up.module.trust_level, 'candidate');

    // Missing livePartsVerified => rejected
    const rNoLive = sub.commitVerifiedModule({
      moduleId: up.module.module_id,
      sourceContentHash: up.module.content_hash,
      verifierVersion: 'v4-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: true, livePartsVerified: false, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(rNoLive.ok, false);
    assert.match(rNoLive.reason, /livePartsVerified/);
    assert.equal(sub.getModule(up.module.module_id).trust_level, 'candidate');

    // Missing electricalVerified => rejected
    const rNoElec = sub.commitVerifiedModule({
      moduleId: up.module.module_id,
      sourceContentHash: up.module.content_hash,
      verifierVersion: 'v4-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: false, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(rNoElec.ok, false);
    assert.match(rNoElec.reason, /electricalVerified/);

    // Exceeds max attempts (> 4) => rejected
    const rTooMany = sub.commitVerifiedModule({
      moduleId: up.module.module_id,
      sourceContentHash: up.module.content_hash,
      verifierVersion: 'v4-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: true, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 5,
      createdAt: Date.now(),
    });
    assert.equal(rTooMany.ok, false);

    // Valid receipt => promoted to verified
    const validReceipt = {
      moduleId: up.module.module_id,
      sourceContentHash: up.module.content_hash,
      verifierVersion: 'v4-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: true, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    };
    const rOk = sub.commitVerifiedModule(validReceipt);
    assert.equal(rOk.ok, true);
    assert.equal(rOk.promoted, true);
    assert.equal(sub.getModule(up.module.module_id).trust_level, 'verified');

    // Repeat commit => idempotent, use_count unchanged
    const useBefore = sub.getModule(up.module.module_id).use_count;
    const rAgain = sub.commitVerifiedModule(validReceipt);
    assert.equal(rAgain.ok, true);
    assert.equal(rAgain.idempotent, true);
    assert.equal(sub.getModule(up.module.module_id).use_count, useBefore);

    // Mutating a BOM part LCSC changes content_hash => auto-demotes to candidate & rejects stale receipt!
    const bp2 = {
      ...bp1,
      components: [
        bp1.components[0],
        { ref: 'C1', value: '2.2uF', lcsc: 'C15849', pkg: '0402' },
      ],
    };
    const upChanged = sub.upsertModule({
      module_id: up.module.module_id,
      title: 'Voyager Gate LDO',
      domain: 'power',
      summary: '5V to 3.3V LDO',
      output_rails: ['3.3V'],
      blueprint: bp2,
    });
    assert.notEqual(upChanged.module.content_hash, up.module.content_hash);
    assert.equal(upChanged.module.trust_level, 'candidate', 'content change must auto-demote verified -> candidate');
    const rStale = sub.commitVerifiedModule(validReceipt);
    assert.equal(rStale.ok, false);
    assert.equal(rStale.reason, 'content_hash_mismatch');
  } finally {
    sub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // workflowService.harvestPassedSubcircuits surfaces parse errors (no silent swallow) & enforces candidate when checks fail
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const fakePi = makeTmpDir('pi-home-wf-');
  const projDir = makeTmpDir('proj-wf-');
  process.env.PI_CODING_AGENT_DIR = fakePi;
  resetSubcircuitStore();
  resetPartsMemoryService();
  try {
    const brokenDir = path.join(projDir, '.eda-agent', 'modules', 'T-broken');
    const noLcscDir = path.join(projDir, '.eda-agent', 'modules', 'T-nolcsc');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.mkdirSync(noLcscDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'circuit.yaml'), ':::INVALID_YAML::: [\n', 'utf8');
    fs.writeFileSync(
      path.join(noLcscDir, 'circuit.yaml'),
      [
        'task_id: T-nolcsc',
        'module: "无 LCSC 模块"',
        'ports:',
        '  - name: VIN',
        '    dir: power',
        'components:',
        '  - ref: U1',
        '    part: "UNKNOWN_IC"',
        '    pkg: "SOT-23-5"',
        '  - ref: C1',
        '    value: "100nF"',
        '    pkg: "0402"',
        'nets:',
        '  VIN: ["U1.1", "C1.1"]',
      ].join('\n'),
      'utf8',
    );
    const res = await harvestPassedSubcircuits(projDir, undefined, { auditVerdict: 'pass' });
    assert.ok(res.warnings.some((w) => w.includes('T-broken')), 'parse failure must be surfaced in warnings');
    assert.equal(res.harvested.length, 1);
    assert.equal(res.harvested[0].trust_level, 'candidate', 'missing LCSC parts must remain candidate');
    assert.equal(res.harvested[0].receipt_verified, false);
  } finally {
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    fs.rmSync(fakePi, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Real `eda-core-cli.exe` Deep #1 `BUS_PLAN` + `TUNE_BUS` (JLCPCB 4L) + `MNA_SIM`
// ============================================================================

test('4. rustCoreBridge executes real eda-core-cli.exe BUS_PLAN, TUNE_BUS (jlc_4l_7628), and graceful MNA_SIM', async () => {
  const bin = findEdaCoreBinary();
  assert.ok(bin && fs.existsSync(bin), `eda-core-cli binary must exist: ${bin}`);

  // 4a. Real BUS_PLAN (Deep #1 multi-layer bus topological planning)
  const busPlan = await runBusPlanRust({
    version: 2,
    gridNm: 50_400,
    pitchNm: 252_000,
    laneWidthNm: 127_000,
    clearanceNm: 105_000,
    viaDiameterNm: 250_000,
    viaHoleNm: 150_000,
    viaGapNm: 380_000,
    maxCrossingStates: 10_000,
    maxLayerStates: 50_000,
    maxBackbones: 16,
    availableLayers: [1, 2],
    frame: {
      originXNm: 0,
      originYNm: 0,
      dirXQ30: 1_073_741_824,
      dirYQ30: 0,
      normalXQ30: 0,
      normalYQ30: 1_073_741_824,
      uMinNm: 0,
      uMaxNm: 4_032_000,
      sourceEscapeBandNm: 650_000,
      destinationEndMarginNm: 650_000,
      pairPitchNm: 252_000,
    },
    lanes: [
      { laneId: 'L1', net: 'L1', startRank: 0, endRank: 1, startLayer: 1, endLayer: 1, allowedLayerMask: 0 },
      { laneId: 'L2', net: 'L2', startRank: 1, endRank: 3, startLayer: 1, endLayer: 1, allowedLayerMask: 0 },
      { laneId: 'L3', net: 'L3', startRank: 2, endRank: 0, startLayer: 1, endLayer: 1, allowedLayerMask: 0 },
      { laneId: 'L4', net: 'L4', startRank: 3, endRank: 2, startLayer: 1, endLayer: 1, allowedLayerMask: 0 },
    ],
    maxChangesPerLane: 3,
    globalAllowedLayerMask: 0,
  });
  assert.ok(busPlan && busPlan.ok);
  assert.equal(busPlan.laneCount, 4);
  assert.equal(busPlan.crossingCount, 3);
  assert.ok(busPlan.planCorridors.length > 0, 'BUS_PLAN must emit PLAN_CORRIDOR hints');
  assert.ok(busPlan.planMasks.length > 0, 'BUS_PLAN must emit PLAN_MASK hints');
  assert.ok(busPlan.planVias.length > 0, 'BUS_PLAN must emit PLAN_VIA hints');

  // 4b. Real TUNE_BUS with JLCPCB 4-layer stackup preset `jlc_4l_7628`
  const tuneBus = await runTuneBusRust({
    groupName: 'DDR3_BYTE0',
    interLaneClearanceNm: 200_000,
    obstacleClearanceNm: 150_000,
    maxCandidatesPerLane: 8000,
    stackupPreset: 'jlc_4l_7628',
    stackupLayers: [
      { layerId: 1, kind: 'microstrip', delayLoFsPerMm: 5873, delayHiFsPerMm: 5873, zElevationNm: 0 },
    ],
    viaModel: { barrelFsPerMm: 9500, padCapFs: 6250, stubExtraFsPerMm: 0, maxStubNm: 0 },
    target: { mode: 'explicit', targetFs: 107_130, tolFs: 1000 },
    regions: [
      { regionId: 0, layer: 1, bounds: { minXNm: 0, minYNm: -1_400_000, maxXNm: 12_000_000, maxYNm: 0 }, neighborLanes: [0] },
      { regionId: 1, layer: 1, bounds: { minXNm: 0, minYNm: 0, maxXNm: 12_000_000, maxYNm: 1_400_000 }, neighborLanes: [0, 1] },
      { regionId: 2, layer: 1, bounds: { minXNm: 0, minYNm: 1_400_000, maxXNm: 12_000_000, maxYNm: 2_800_000 }, neighborLanes: [1, 2] },
      {
        regionId: 3,
        layer: 1,
        bounds: { minXNm: 0, minYNm: 2_800_000, maxXNm: 12_000_000, maxYNm: 4_200_000 },
        neighborLanes: [2],
        obstacles: [{ minXNm: 0, minYNm: 3_100_000, maxXNm: 12_000_000, maxYNm: 5_000_000 }],
      },
    ],
    lanes: [
      {
        kind: 'single', laneId: 'DQ0', net: 'DQ0', tuneLayer: 1, refPlaneId: 15,
        widthNm: 200_000, selfGapNm: 200_000, miterNm: 150_000, stepNm: 250_000, heightStepNm: 100_000,
        start: { xNm: 1_000_000, yNm: 0 }, end: { xNm: 11_000_000, yNm: 0 },
      },
      {
        kind: 'single', laneId: 'DQ1', net: 'DQ1', tuneLayer: 1, refPlaneId: 15,
        widthNm: 200_000, selfGapNm: 200_000, miterNm: 150_000, stepNm: 250_000, heightStepNm: 100_000,
        start: { xNm: 1_000_000, yNm: 1_400_000 }, end: { xNm: 11_000_000, yNm: 1_400_000 },
      },
      {
        kind: 'single', laneId: 'DQ2', net: 'DQ2', tuneLayer: 1, refPlaneId: 15,
        widthNm: 200_000, selfGapNm: 200_000, miterNm: 150_000, stepNm: 250_000, heightStepNm: 100_000,
        start: { xNm: 1_000_000, yNm: 2_800_000 }, end: { xNm: 11_000_000, yNm: 2_800_000 },
      },
    ],
  });
  assert.ok(tuneBus && tuneBus.ok);
  assert.equal(tuneBus.laneCount, 3);
  assert.equal(tuneBus.targetDelayFs, 107_130);
  assert.equal(tuneBus.tolFs, 1000);
  assert.equal(tuneBus.lanes.length, 3);
  assert.ok(tuneBus.lanes.every((l) => l.posPoints.length >= 2));

  // 4c. MNA_SIM protocol call (supports BOTH live Track-1 MNA_SIM binary AND graceful `unsupported` on older binary!)
  const mnaRes = await runMnaSimRust({
    mode: 'PDN_Z11',
    p1: 1e4,
    p2: 1e8,
    p3: 60,
    elements: [
      { kind: 'C', id: 'C1', n1: 'VDD', n2: 'n1', farad: 10e-6 },
      { kind: 'R', id: 'ESR1', n1: 'n1', n2: 'n2', ohm: 0.005 },
      { kind: 'L', id: 'ESL1', n1: 'n2', n2: '0', henry: 1e-9 },
      { kind: 'C', id: 'C2', n1: 'VDD', n2: 'n3', farad: 100e-9 },
      { kind: 'R', id: 'ESR2', n1: 'n3', n2: 'n4', ohm: 0.02 },
      { kind: 'L', id: 'ESL2', n1: 'n4', n2: '0', henry: 0.5e-9 },
    ],
    ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
    missingEvidence: ['mlccDcBiasCurve'],
  });
  assert.equal(mnaRes.mode, 'PDN_Z11');
  assert.deepEqual(mnaRes.scopeLimitations, [...MNA_SCOPE_LIMITATIONS]);
  assert.ok(mnaRes.missingEvidence.includes('mlccDcBiasCurve'), `expected caller missingEvidence preserved: ${JSON.stringify(mnaRes.missingEvidence)}`);
  // V2-P1-05: Strict real MNA_SIM assertion — NEVER tolerate 'unsupported' on the live eda-core-cli.exe!
  assert.equal(mnaRes.status, 'ok', `live eda-core-cli.exe MNA_SIM MUST succeed with status='ok', got: ${mnaRes.status} (${mnaRes.error})`);
  assert.ok(mnaRes.pdnZ11 && mnaRes.pdnZ11.zMaxOhm > 0.2 && mnaRes.pdnZ11.nAnti >= 1, `unexpected PDN_Z11: ${JSON.stringify(mnaRes.pdnZ11)}`);
  assert.ok(mnaRes.missingEvidence.includes('capacitorEsrEsl'), 'live MNA_SIM should report capacitorEsrEsl evidence gap');
  const mnaMissing = await runMnaSimRust(
    { mode: 'PDN_Z11', p1: 1e4, p2: 1e8, p3: 10, elements: [] },
    { binPath: 'Z:/nonexistent/eda-core-cli.exe' },
  );
  assert.equal(mnaMissing.ok, false);
  assert.equal(mnaMissing.status, 'unsupported');
  assert.deepEqual(mnaMissing.scopeLimitations, [...MNA_SCOPE_LIMITATIONS]);

  console.log(
    `[bench] eda-core-cli.exe: BUS_PLAN=${busPlan.durationMs}ms (4 lanes, ${busPlan.crossingCount} crossings) | ` +
      `TUNE_BUS(jlc_4l_7628)=${tuneBus.durationMs}ms (skew=${tuneBus.maxGroupSkewFs}fs) | MNA_SIM status=${mnaRes.status} (${mnaRes.durationMs}ms)`,
  );
});

// ============================================================================
// 5. End-to-End Integration: HTTP Daemon APIs + Passive Array Dispatch + RAG + Gate
// ============================================================================

test('5. End-to-end daemon HTTP APIs: electrical-verify, workorder/reconcile, passive-array/plan, gate/status, schemes/search, modules/search + layoutService workOrder dispatch', async () => {
  // 5a. Direct layoutService.planModuleByWorkOrder branching for `passive_array`
  const arrayScene = {
    target: { project: 'proj-rf', pcb: 'pcb-rf-01', tab: 't1' },
    selected: [],
    outlineId: 'o1',
    board: { minXNm: 0, minYNm: 0, maxXNm: 80_000_000, maxYNm: 60_000_000 },
    silk: [],
    obstacles: [],
    parts: [
      makePart({
        id: 'sw1', ref: 'U10', name: 'PE4259_RF_SW', xMm: 40, yMm: 50, wMm: 4, hMm: 4,
        pins: [
          { number: '1', net: 'RF_IN', dxMm: 0, dyMm: 1.5 },
          { number: '2', net: 'CH1_IN', dxMm: -1.5, dyMm: -1.5 },
          { number: '3', net: 'CH2_IN', dxMm: 1.5, dyMm: -1.5 },
          { number: '4', net: 'GND', dxMm: 0, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'sw2', ref: 'U11', name: 'PE4259_RF_SW', xMm: 40, yMm: 10, wMm: 4, hMm: 4,
        pins: [
          { number: '1', net: 'RF_OUT', dxMm: 0, dyMm: -1.5 },
          { number: '2', net: 'CH1_OUT', dxMm: -1.5, dyMm: 1.5 },
          { number: '3', net: 'CH2_OUT', dxMm: 1.5, dyMm: 1.5 },
          { number: '4', net: 'GND', dxMm: 0, dyMm: 0 },
        ],
      }),
      makePart({
        id: 'l1', ref: 'L1', name: '1.5uH_0805', xMm: 20, yMm: 30, wMm: 2.2, hMm: 1.4,
        pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.9, dyMm: 0 }, { number: '2', net: 'CH1_OUT', dxMm: 0.9, dyMm: 0 }],
      }),
      makePart({
        id: 'c1', ref: 'C10', name: '100pF_0402', xMm: 20, yMm: 25, wMm: 1.2, hMm: 0.7,
        pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.5, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.5, dyMm: 0 }],
      }),
      makePart({
        id: 'l2', ref: 'L2', name: '470nH_0805', xMm: 60, yMm: 30, wMm: 2.2, hMm: 1.4,
        pins: [{ number: '1', net: 'CH2_IN', dxMm: -0.9, dyMm: 0 }, { number: '2', net: 'CH2_OUT', dxMm: 0.9, dyMm: 0 }],
      }),
      makePart({
        id: 'c2', ref: 'C11', name: '47pF_0402', xMm: 60, yMm: 25, wMm: 1.2, hMm: 0.7,
        pins: [{ number: '1', net: 'CH2_IN', dxMm: -0.5, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.5, dyMm: 0 }],
      }),
    ],
  };
  const workOrder = {
    moduleId: 'rf_bpf_bank',
    name: '2-Ch RF BPF Bank',
    archetype: 'passive_array',
    refs: ['U10', 'U11', 'L1', 'C10', 'L2', 'C11'],
    dnpRefs: [],
    regionBox: { minXMm: 5, minYMm: 5, maxXMm: 75, maxYMm: 55 },
    boundaryPorts: [
      { net: 'RF_IN', edge: 'N', direction: 'in', signalClass: 'rf' },
      { net: 'RF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
    ],
    subUnits: [],
    layoutGuidelines: [],
  };
  const dispatched = await planModuleByWorkOrder(arrayScene, workOrder);
  assert.equal(dispatched.engine, 'passive_array');
  assert.equal(dispatched.archetype, 'passive_array');
  assert.ok(dispatched.passiveArrayResult);
  assert.equal(dispatched.passiveArrayResult.metrics.collisionCount, 0);
  assert.equal(dispatched.passiveArrayResult.metrics.outOfBoundsCount, 0);

  // 5b. Live daemon HTTP endpoints on ephemeral port (EDA_PORT=0)
  const prevPort = process.env.EDA_PORT;
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const tmpWs = makeTmpDir('daemon-ws-');
  const tmpPi = makeTmpDir('daemon-pi-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  resetSubcircuitStore();
  resetPartsMemoryService();
  let daemon;
  try {
    daemon = await startDaemon({ workspaceDir: tmpWs, piAgentDir: tmpPi, autoOpenBrowser: false });
    const base = `http://127.0.0.1:${daemon.port}`;
    const postJson = async (p, body) => {
      const r = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    const getJson = async (p) => {
      const r = await fetch(`${base}${p}`);
      return { status: r.status, data: await r.json() };
    };

    // (i) /api/eda/sch/electrical-verify (Tier-1 I2C pull-up + P0-07 Tier-2 MNA without/with specs + invalid batch item)
    const evList = await getJson('/api/eda/sch/electrical-verify');
    assert.equal(evList.status, 200);
    assert.equal(evList.data.templates.length, 13);

    const i2cParams = {
      net: 'I2C_SDA',
      vpuV: { min: 3.135, nom: 3.3, max: 3.465 },
      pullupResistorsOhm: [{ min: 4465, nom: 4700, max: 4935 }],
      busCapacitancePf: { min: 20, nom: 40, max: 60 },
      maxRiseTimeNs: 300,
      volMaxV: 0.4,
      iolGuaranteedMa: 3.0,
    };
    const pdn10OhmMna = {
      mode: 'PDN_Z11',
      p1: 1e5,
      p2: 1e7,
      p3: 20,
      elements: [{ kind: 'R', id: 'R1', n1: 'VDD', n2: '0', ohm: 10 }],
      ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
    };

    // P0-07: 10 Ohm PDN WITHOUT mnaSpecs MUST return UNKNOWN (NEVER fake PASS!)
    const evRes = await postJson('/api/eda/sch/electrical-verify', {
      template: 'i2c_pullup',
      params: i2cParams,
      mna: pdn10OhmMna,
    });
    assert.equal(evRes.status, 200);
    assert.equal(evRes.data.ok, true);
    assert.equal(evRes.data.tier1.length, 1);
    assert.equal(evRes.data.tier1[0].tier, 'TIER1_ANALYTICAL');
    assert.equal(evRes.data.tier1[0].verdict, 'PASS');
    assert.ok(evRes.data.tier2Mna && Array.isArray(evRes.data.tier2Mna.scopeLimitations));
    assert.equal(evRes.data.tier2Evaluation?.verdict, 'UNKNOWN', 'Un-specced 10 Ohm PDN must be UNKNOWN');
    assert.equal(evRes.data.tier2Evaluation?.measurementStatus, 'MEASURED_ONLY');
    assert.equal(evRes.data.overallVerdict, 'UNKNOWN', 'Overall verdict MUST be UNKNOWN (never PASS) when Tier-2 has no spec');

    // P0-07: Explicit mnaSpecs evaluates 10 Ohm PDN strictly (0.5 Ohm limit -> FAIL; 20 Ohm limit -> PASS)
    const evFailSpec = await postJson('/api/eda/sch/electrical-verify', {
      mna: pdn10OhmMna,
      mnaSpecs: { pdnZ11: { maxImpedanceOhm: 0.5 } },
    });
    assert.equal(evFailSpec.status, 200);
    assert.equal(evFailSpec.data.tier2Evaluation?.verdict, 'FAIL');
    assert.equal(evFailSpec.data.overallVerdict, 'FAIL');

    const evPassSpec = await postJson('/api/eda/sch/electrical-verify', {
      template: 'i2c_pullup',
      params: i2cParams,
      mna: pdn10OhmMna,
      mnaSpecs: { pdnZ11: { maxImpedanceOhm: 20 } },
    });
    assert.equal(evPassSpec.status, 200);
    assert.equal(evPassSpec.data.tier2Evaluation?.verdict, 'PASS');
    assert.equal(evPassSpec.data.overallVerdict, 'PASS');

    // P0-07: Batch request with illegal item returns HTTP 400 + ok:false + 1:1 tier1 alignment (never drops or fakes PASS)
    const evBadBatch = await postJson('/api/eda/sch/electrical-verify', {
      checks: [
        { template: 'i2c_pullup', params: i2cParams },
        { params: { foo: 1 } },
      ],
    });
    assert.equal(evBadBatch.status, 400);
    assert.equal(evBadBatch.data.ok, false);
    assert.equal(evBadBatch.data.overallVerdict, 'FAIL');
    assert.equal(evBadBatch.data.tier1.length, 2);
    assert.equal(evBadBatch.data.tier1[1].verdict, 'FAIL');
    assert.ok(Array.isArray(evBadBatch.data.validationErrors) && evBadBatch.data.validationErrors.length >= 1);

    // (ii) /api/eda/pcb/workorder/reconcile (P1-15: not_run & no_baseline -> 400 ok:false; valid -> 200 passed)
    const recEmpty = await postJson('/api/eda/pcb/workorder/reconcile', {});
    assert.equal(recEmpty.status, 400);
    assert.equal(recEmpty.data.ok, false);
    assert.equal(recEmpty.data.status, 'not_run');

    const recNoBase = await postJson('/api/eda/pcb/workorder/reconcile', {
      briefModules: [{ moduleId: 'pwr', refs: ['U1'], dnpRefs: [] }],
    });
    assert.equal(recNoBase.status, 400);
    assert.equal(recNoBase.data.ok, false);
    assert.equal(recNoBase.data.status, 'no_baseline');

    const recRes = await postJson('/api/eda/pcb/workorder/reconcile', {
      briefModules: [{ moduleId: 'pwr', refs: ['U1', 'C1'], dnpRefs: [] }],
      pcbParts: [
        { ref: 'U1', footprint: 'SOT-23-5', pins: [{ number: '1', net: 'VIN' }, { number: '2', net: 'GND' }] },
        { ref: 'C1', footprint: '0402', pins: [{ number: '1', net: 'VIN' }, { number: '2', net: 'GND' }] },
      ],
      workOrders: [
        {
          moduleId: 'pwr', archetype: 'power_loop', refs: ['U1', 'C1'], dnpRefs: [],
          regionBox: { minXMm: 2, minYMm: 2, maxXMm: 30, maxYMm: 30 },
          boundaryPorts: [], subUnits: [], layoutGuidelines: [],
        },
      ],
      boardRefs: [
        { ref: 'U1', widthMm: 3, heightMm: 3 },
        { ref: 'C1', widthMm: 1, heightMm: 0.5 },
      ],
      boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 50, maxYMm: 50 },
    });
    assert.equal(recRes.status, 200);
    assert.equal(recRes.data.ok, true);
    assert.equal(recRes.data.status, 'passed');
    assert.equal(recRes.data.reconcile.readyForFloorplan, true);
    assert.equal(recRes.data.partition.valid, true);

    // (iii) /api/eda/pcb/passive-array/plan (P1-07: missing parts -> HTTP 422 ok:false; full 6 parts -> 200 ok:true)
    const paMissing = await postJson('/api/eda/pcb/passive-array/plan', {
      workOrder,
      parts: [
        { ref: 'U10', role: 'switch', widthMm: 4, heightMm: 4, pins: [{ number: '1', net: 'RF_IN', dxMm: 0, dyMm: 1.5 }, { number: '2', net: 'CH1_IN', dxMm: -1.5, dyMm: -1.5 }, { number: '3', net: 'GND', dxMm: 0, dyMm: 0 }] },
        { ref: 'U11', role: 'switch', widthMm: 4, heightMm: 4, pins: [{ number: '1', net: 'RF_OUT', dxMm: 0, dyMm: -1.5 }, { number: '2', net: 'CH1_OUT', dxMm: -1.5, dyMm: 1.5 }, { number: '3', net: 'GND', dxMm: 0, dyMm: 0 }] },
        { ref: 'L1', role: 'inductor', widthMm: 2.2, heightMm: 1.4, pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.9, dyMm: 0 }, { number: '2', net: 'CH1_OUT', dxMm: 0.9, dyMm: 0 }] },
        { ref: 'C10', role: 'capacitor', widthMm: 1.2, heightMm: 0.7, pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.5, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.5, dyMm: 0 }] },
      ],
      nets: [],
    });
    assert.equal(paMissing.status, 422);
    assert.equal(paMissing.data.ok, false);
    assert.equal(paMissing.data.result?.failureCode, 'missing_expected_parts');

    const paRes = await postJson('/api/eda/pcb/passive-array/plan', {
      workOrder,
      parts: [
        { ref: 'U10', role: 'switch', widthMm: 4, heightMm: 4, pins: [{ number: '1', net: 'RF_IN', dxMm: 0, dyMm: 1.5 }, { number: '2', net: 'CH1_IN', dxMm: -1.5, dyMm: -1.5 }, { number: '3', net: 'CH2_IN', dxMm: 1.5, dyMm: -1.5 }, { number: '4', net: 'GND', dxMm: 0, dyMm: 0 }] },
        { ref: 'U11', role: 'switch', widthMm: 4, heightMm: 4, pins: [{ number: '1', net: 'RF_OUT', dxMm: 0, dyMm: -1.5 }, { number: '2', net: 'CH1_OUT', dxMm: -1.5, dyMm: 1.5 }, { number: '3', net: 'CH2_OUT', dxMm: 1.5, dyMm: 1.5 }, { number: '4', net: 'GND', dxMm: 0, dyMm: 0 }] },
        { ref: 'L1', role: 'inductor', widthMm: 2.2, heightMm: 1.4, pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.9, dyMm: 0 }, { number: '2', net: 'CH1_OUT', dxMm: 0.9, dyMm: 0 }] },
        { ref: 'C10', role: 'capacitor', widthMm: 1.2, heightMm: 0.7, pins: [{ number: '1', net: 'CH1_IN', dxMm: -0.5, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.5, dyMm: 0 }] },
        { ref: 'L2', role: 'inductor', widthMm: 2.2, heightMm: 1.4, pins: [{ number: '1', net: 'CH2_IN', dxMm: -0.9, dyMm: 0 }, { number: '2', net: 'CH2_OUT', dxMm: 0.9, dyMm: 0 }] },
        { ref: 'C11', role: 'capacitor', widthMm: 1.2, heightMm: 0.7, pins: [{ number: '1', net: 'CH2_IN', dxMm: -0.5, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.5, dyMm: 0 }] },
      ],
      nets: [],
    });
    assert.equal(paRes.status, 200);
    assert.equal(paRes.data.ok, true);
    assert.equal(paRes.data.result.ok, true);
    assert.equal(paRes.data.result.metrics.collisionCount, 0);

    // (iv) /api/eda/pcb/gate/status (P0-03: unknown action -> 400 ok:false; phase error -> 409 ok:false)
    const gateRes = await getJson('/api/eda/pcb/gate/status');
    assert.equal(gateRes.status, 200);
    assert.equal(gateRes.data.snapshot.phase, 'awaiting_brief');
    assert.equal(gateRes.data.gates.floorplan.allowed, false);

    const gateUnknown = await postJson('/api/eda/pcb/gate/status', { action: 'nonexistent_gate_op' });
    assert.equal(gateUnknown.status, 400);
    assert.equal(gateUnknown.data.ok, false);

    const gateSkipP1 = await postJson('/api/eda/pcb/gate/status', { action: 'start_floorplan' });
    assert.equal(gateSkipP1.status, 409);
    assert.equal(gateSkipP1.data.ok, false);

    const gateReady = await postJson('/api/eda/pcb/gate/status', {
      action: 'mark_brief_ready',
      payload: { briefReady: true, blockingDriftCount: 0, briefPath: '.eda-agent/pcb-brief.yaml' },
    });
    assert.equal(gateReady.status, 200);
    assert.equal(gateReady.data.ok, true);
    assert.equal(gateReady.data.snapshot.phase, 'p1_ready');
    assert.equal(gateReady.data.gates.floorplan.allowed, true);

    // (v) /api/knowledge/* (P0-02, P2-02, P2-03: malformed JSON -> 400, limit clamp -> 12, invalid stage -> 400, detail vs injectable, /verify gate)
    const postRaw = async (p, raw) => {
      const r = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: raw,
      });
      return { status: r.status, data: await r.json() };
    };
    for (const badRoute of [
      '/api/knowledge/schemes/search',
      '/api/knowledge/modules/search',
      '/api/knowledge/lessons/search',
      '/api/knowledge/dispatch-recall',
    ]) {
      const badJsonRes = await postRaw(badRoute, '{malformed_json');
      assert.equal(badJsonRes.status, 400, `${badRoute} must return 400 on malformed JSON, got ${badJsonRes.status}`);
      assert.equal(badJsonRes.data.ok, false);
    }

    const schRes = await postJson('/api/knowledge/schemes/search', {
      query: 'STM32 USB-C buck power',
      limit: 99,
      hybrid: false,
      compact_context: true,
    });
    assert.equal(schRes.status, 200);
    assert.equal(schRes.data.ok, true);
    assert.equal(schRes.data.limit, 12, 'schemes/search must clamp limit to 12 and expose effective limit');
    assert.equal(schRes.data.available, true);
    assert.ok(schRes.data.hits.length >= 1 && schRes.data.hits.length <= 12);
    assert.ok(typeof schRes.data.compact_context === 'string' && schRes.data.compact_context.length > 0);

    const modRes = await postJson('/api/knowledge/modules/search', {
      query: 'LDO 3.3V',
      limit: 50,
      include_distilled: true,
      distilled_limit: 50,
      distilled_hybrid: false,
    });
    assert.equal(modRes.status, 200);
    assert.equal(modRes.data.ok, true);
    assert.equal(modRes.data.limit, 12, 'modules/search must clamp limit to 12');
    assert.equal(modRes.data.distilled_limit, 12, 'modules/search must clamp distilled_limit to 12');
    assert.ok(Array.isArray(modRes.data.results));
    assert.ok(Array.isArray(modRes.data.distilled_modules) && modRes.data.distilled_modules.length >= 1 && modRes.data.distilled_modules.length <= 12);

    // P2-02: Invalid stage/stages MUST return 400 (never degenerate to unfiltered) + distinguish lesson_id detail vs injectable_only
    const badStageSingle = await postJson('/api/knowledge/lessons/search', { stage: 'invalid_stage_xyz', query: '' });
    assert.equal(badStageSingle.status, 400);
    assert.equal(badStageSingle.data.ok, false);

    const badStageArr = await postJson('/api/knowledge/lessons/search', { stages: ['foo', 'bar'], query: '' });
    assert.equal(badStageArr.status, 400);
    assert.equal(badStageArr.data.ok, false);

    const recLesson = await postJson('/api/knowledge/lessons/record', {
      lesson_id: 'stale-test-pitfall',
      kind: 'pitfall',
      title: 'Stale test pitfall card',
      stages: ['audit'],
      severity: 'caution',
      pitfall: 'Old pitfall',
      remedy: 'Old remedy',
    });
    assert.equal(recLesson.status, 200);
    const patchStale = await fetch(`${base}/api/knowledge/lessons/stale-test-pitfall`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stale: true }),
    });
    assert.equal(patchStale.status, 200);

    const detailLookup = await postJson('/api/knowledge/lessons/search', { lesson_id: 'stale-test-pitfall' });
    assert.equal(detailLookup.status, 200);
    assert.equal(detailLookup.data.lookup_mode, 'detail');
    assert.equal(detailLookup.data.total, 1);
    assert.equal(detailLookup.data.lessons[0].injectable, false);
    assert.ok(detailLookup.data.lessons[0].non_injectable_reasons.includes('stale'));

    const injectableLookup = await postJson('/api/knowledge/lessons/search', {
      lesson_id: 'stale-test-pitfall',
      injectable_only: true,
    });
    assert.equal(injectableLookup.status, 200);
    assert.equal(injectableLookup.data.lookup_mode, 'injectable_filter');
    assert.equal(injectableLookup.data.total, 0);
    assert.ok(injectableLookup.data.filtered_out.reasons.includes('stale'));

    // P0-02: HTTP ingest/PATCH blocks unreceipted high trust & bad source_type; /verify commits valid receipt
    const sampleBp = {
      ports: [
        { name: 'VIN_5V', dir: 'power' },
        { name: 'VOUT_3V3', dir: 'power' },
        { name: 'GND', dir: 'power' },
      ],
      components: [
        { ref: 'U1', part: 'ME6211C33', lcsc: 'C82942', pkg: 'SOT-23-5', is_core: true },
        { ref: 'C1', value: '1uF', lcsc: 'C52923', pkg: '0402' },
      ],
      nets: { VIN_5V: ['U1.1', 'C1.1'], GND: ['U1.2', 'C1.2'], VOUT_3V3: ['U1.5'] },
    };
    const badSrcIngest = await postJson('/api/knowledge/modules/ingest', {
      title: 'Bad Source Mod',
      domain: 'power',
      source_type: 'unlisted_external_vendor',
      blueprint: sampleBp,
    });
    assert.equal(badSrcIngest.status, 400);

    const unreceiptedIngest = await postJson('/api/knowledge/modules/ingest', {
      title: 'Unreceipted High Trust Mod',
      domain: 'power',
      source_type: 'github_open_eda',
      trust_level: 'verified',
      blueprint: sampleBp,
    });
    assert.equal(unreceiptedIngest.status, 409);
    assert.equal(unreceiptedIngest.data.code, 'unreceipted_trust_escalation');

    const okIngest = await postJson('/api/knowledge/modules/ingest', {
      title: 'HTTP Receipt Verified LDO',
      domain: 'power',
      source_type: 'github_open_eda',
      trust_level: 'candidate',
      output_rails: ['3.3V'],
      blueprint: sampleBp,
    });
    assert.equal(okIngest.status, 200);
    const modId = okIngest.data.module.module_id;
    const modHash = okIngest.data.module.content_hash;

    const badPatch = await fetch(`${base}/api/knowledge/modules/${encodeURIComponent(modId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ trust_level: 'board_proven' }),
    });
    assert.equal(badPatch.status, 409);

    const badVerify = await postJson(`/api/knowledge/modules/${encodeURIComponent(modId)}/verify`, {
      sourceContentHash: modHash,
      verifierVersion: 'v4-http-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: false, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(badVerify.status, 400);
    assert.equal(badVerify.data.ok, false);

    const goodVerify = await postJson(`/api/knowledge/modules/${encodeURIComponent(modId)}/verify`, {
      sourceContentHash: modHash,
      verifierVersion: 'v4-http-test',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: true, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(goodVerify.status, 200);
    assert.equal(goodVerify.data.ok, true);
    assert.equal(goodVerify.data.promoted, true);
    assert.equal(goodVerify.data.module.trust_level, 'verified');

    // (vi) /api/eda/neural/status includes Macro
    const nnStatus = await getJson('/api/eda/neural/status');
    assert.equal(nnStatus.status, 200);
    assert.ok(nnStatus.data.models.some((m) => m.id === 'macro' && m.exists === true));
  } finally {
    if (daemon) await daemon.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. P1-21 Release Checklist: A/B Dual-Project Gate Isolation + Restart Recovery
//    + Single Hybrid WorkOrder Full HTTP Lifecycle (Draft -> Reconcile -> Lock -> P2 -> P3 -> P4)
// ============================================================================

test('6. HTTP A/B dual-project gate isolation, single-board reset, restart recovery & full hybrid workOrder P1->P2->P3->P4 lifecycle', async () => {
  const prevPort = process.env.EDA_PORT;
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const tmpWsA = makeTmpDir('daemon-ws-a-');
  const tmpWsB = makeTmpDir('daemon-ws-b-');
  const tmpPi = makeTmpDir('daemon-pi-ab-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  resetSubcircuitStore();
  resetLessonSkillStore();
  resetPartsMemoryService();

  const idA = { workspacePath: tmpWsA, projectUuid: 'proj-A', pcbUuid: 'pcb-A', boardRevision: 'rev-A1' };
  const idB = { workspacePath: tmpWsB, projectUuid: 'proj-B', pcbUuid: 'pcb-B', boardRevision: 'rev-B1' };

  const hybridScene = {
    target: { project: 'proj-A', pcb: 'pcb-A', tab: 'tab-A' },
    selected: [],
    outlineId: 'outline-hybrid',
    board: { minXNm: 0, minYNm: 0, maxXNm: 140_000_000, maxYNm: 100_000_000 },
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 2, name: 'BottomLayer', signal: true },
      { id: 3, name: 'Inner1_GND', signal: false },
      { id: 4, name: 'Inner2_PWR', signal: false },
    ],
    silk: [],
    obstacles: [],
    parts: [
      makePart({
        id: 'u9', ref: 'U9', name: 'SN74CBT3253 TSSOP-16', xMm: 35, yMm: 78, wMm: 6.4, hMm: 5.2,
        pins: [
          { number: '7', net: 'ANT', dxMm: 0, dyMm: 2.2 },
          { number: '1', net: 'CH1_IN', dxMm: -2.6, dyMm: 1 },
          { number: '2', net: 'CH2_IN', dxMm: 2.6, dyMm: 1 },
          { number: '16', net: 'A5V', dxMm: 0, dyMm: -2.2 },
          { number: '8', net: 'AGND', dxMm: -2.6, dyMm: -1 },
        ],
      }),
      makePart({
        id: 'u10', ref: 'U10', name: 'SN74CBT3253 TSSOP-16', xMm: 35, yMm: 52, wMm: 6.4, hMm: 5.2,
        pins: [
          { number: '7', net: 'BPF_OUT', dxMm: 0, dyMm: -2.2 },
          { number: '1', net: 'CH1_OUT', dxMm: -2.6, dyMm: -1 },
          { number: '2', net: 'CH2_OUT', dxMm: 2.6, dyMm: -1 },
          { number: '16', net: 'A5V', dxMm: 0, dyMm: 2.2 },
          { number: '8', net: 'AGND', dxMm: -2.6, dyMm: 1 },
        ],
      }),
      makePart({
        id: 'l2', ref: 'L2', name: 'T50-2', xMm: 18, yMm: 65, wMm: 13.0, hMm: 7.0,
        pins: [{ number: '1', net: 'CH1_IN', dxMm: -5, dyMm: 0 }, { number: '2', net: 'CH1_OUT', dxMm: 5, dyMm: 0 }],
      }),
      makePart({
        id: 'l4', ref: 'L4', name: 'T50-2', xMm: 52, yMm: 65, wMm: 13.0, hMm: 7.0,
        pins: [{ number: '1', net: 'CH2_IN', dxMm: -5, dyMm: 0 }, { number: '2', net: 'CH2_OUT', dxMm: 5, dyMm: 0 }],
      }),
      makePart({
        id: 'u2', ref: 'U2', name: 'TPS5430 Buck', xMm: 105, yMm: 22, wMm: 6.0, hMm: 6.0,
        pins: [
          { number: '1', net: 'VIN_12V', dxMm: -2, dyMm: 0 },
          { number: '2', net: 'SW_5V', dxMm: 2, dyMm: 0 },
          { number: '3', net: 'GND', dxMm: 0, dyMm: -2 },
        ],
      }),
      makePart({
        id: 'l1', ref: 'L1', name: 'Buck Inductor', xMm: 118, yMm: 22, wMm: 5.0, hMm: 5.0,
        pins: [{ number: '1', net: 'SW_5V', dxMm: -2, dyMm: 0 }, { number: '2', net: 'A5V', dxMm: 2, dyMm: 0 }],
      }),
      makePart({
        id: 'u1', ref: 'U1', name: 'STM32F407', xMm: 105, yMm: 72, wMm: 10.0, hMm: 10.0,
        pins: [
          { number: '1', net: 'BPF_OUT', dxMm: -5, dyMm: 0 },
          { number: '2', net: 'A5V', dxMm: 0, dyMm: -5 },
          { number: '3', net: 'GND', dxMm: 0, dyMm: 5 },
        ],
      }),
      makePart({
        id: 'c1', ref: 'C1', name: '100nF 0402', xMm: 95, yMm: 72, wMm: 1.0, hMm: 0.5,
        pins: [{ number: '1', net: 'A5V', dxMm: -0.4, dyMm: 0 }, { number: '2', net: 'GND', dxMm: 0.4, dyMm: 0 }],
      }),
      makePart({
        id: 'r24', ref: 'R24', name: '0603', xMm: 60, yMm: 80, wMm: 2.0, hMm: 1.2, addIntoBom: false,
        pins: [{ number: '1', net: 'A5V', dxMm: -0.7, dyMm: 0 }, { number: '2', net: 'A3V3', dxMm: 0.7, dyMm: 0 }],
      }),
    ],
  };

  const hybridBrief = {
    schema_version: 1,
    project: 'hybrid-e2e',
    modules: [
      { id: 'mod_bpf', name: 'RF BPF Hybrid Bank', role: 'hybrid_bank', anchor_refs: ['U9', 'U10'], power_domains: ['A5V'] },
      { id: 'mod_psu', name: 'Buck Power Stage', role: 'power', anchor_refs: ['U2'], power_domains: ['VIN_12V', 'A5V'] },
      { id: 'mod_mcu', name: 'MCU Core', role: 'mcu', anchor_refs: ['U1'], power_domains: ['A5V'] },
    ],
    decoupling_and_peripherals: [
      { ref: 'L2', target_ic: 'U9', role: 'inductor', net: 'CH1_IN', return_net: 'CH1_OUT' },
      { ref: 'L4', target_ic: 'U9', role: 'inductor', net: 'CH2_IN', return_net: 'CH2_OUT' },
      { ref: 'R24', target_ic: 'U9', role: 'dnp_option', dnp: true, net: 'A5V', return_net: 'A3V3' },
      { ref: 'L1', target_ic: 'U2', role: 'inductor', net: 'SW_5V', return_net: 'A5V' },
      { ref: 'C1', target_ic: 'U1', role: 'decoupling', value: '100nF', net: 'A5V', return_net: 'GND' },
    ],
    nets: [
      { name: 'BPF_OUT', module_ids: ['mod_bpf', 'mod_mcu'] },
      { name: 'A5V', module_ids: ['mod_psu', 'mod_bpf', 'mod_mcu'] },
    ],
  };

  const moduleMap = {
    U9: 'mod_bpf', U10: 'mod_bpf', L2: 'mod_bpf', L4: 'mod_bpf', R24: 'mod_bpf',
    U2: 'mod_psu', L1: 'mod_psu',
    U1: 'mod_mcu', C1: 'mod_mcu',
  };

  let daemon1;
  let daemon2;
  try {
    daemon1 = await startDaemon({ workspaceDir: tmpWsA, piAgentDir: tmpPi, autoOpenBrowser: false });
    const post1 = async (p, body, extraHeaders = {}) => {
      const r = await fetch(`http://127.0.0.1:${daemon1.port}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    const get1 = async (p) => {
      const r = await fetch(`http://127.0.0.1:${daemon1.port}${p}`);
      return { status: r.status, data: await r.json() };
    };

    // 6a. Interleaved A/B board gate operations -> zero cross-contamination
    const aBrief = await post1('/api/eda/pcb/gate/status', {
      identity: idA,
      action: 'mark_brief_ready',
      payload: { briefReady: true, blockingDriftCount: 0, briefPath: '.eda-agent/pcb-brief.yaml' },
    });
    assert.equal(aBrief.status, 200);
    assert.equal(aBrief.data.snapshot.phase, 'p1_ready');

    const bCheck0 = await get1(
      `/api/eda/pcb/gate/status?workspacePath=${encodeURIComponent(tmpWsB)}&projectUuid=proj-B&pcbUuid=pcb-B`,
    );
    assert.equal(bCheck0.status, 200);
    assert.equal(bCheck0.data.snapshot.phase, 'awaiting_brief', 'Project A advancing must NOT affect Project B');

    const bBrief = await post1('/api/eda/pcb/gate/status', {
      identity: idB,
      action: 'mark_brief_ready',
      payload: { briefReady: true, blockingDriftCount: 0 },
    });
    assert.equal(bBrief.status, 200);
    const bStart = await post1('/api/eda/pcb/gate/status', { identity: idB, action: 'start_floorplan' });
    assert.equal(bStart.status, 200);
    assert.equal(bStart.data.snapshot.phase, 'p1_floorplan');

    // Reset ONLY board A -> board B stays in p1_floorplan!
    const aReset = await post1('/api/eda/pcb/gate/status', { identity: idA, action: 'reset' });
    assert.equal(aReset.status, 200);
    assert.equal(aReset.data.snapshot.phase, 'awaiting_brief');
    const bAfterResetA = await post1('/api/eda/pcb/gate/status', { identity: idB });
    assert.equal(bAfterResetA.status, 200);
    assert.equal(bAfterResetA.data.snapshot.phase, 'p1_floorplan', 'Resetting board A must NOT reset board B');

    // 6b. Floorplan Draft with drifted brief -> baselineStatus='failed', lockable=false, lock=true MUST be rejected (409)
    const driftedBrief = {
      ...hybridBrief,
      modules: [
        ...hybridBrief.modules,
        { id: 'mod_missing_ic', name: 'Missing IC Module', role: 'mcu', anchor_refs: ['U99'], power_domains: ['A5V'] },
      ],
    };
    const draftDrifted = await post1('/api/eda/pcb/floorplan/draft', {
      identity: idA,
      scene: hybridScene,
      brief: driftedBrief,
      moduleMap,
      lock: true,
    });
    assert.equal(draftDrifted.status, 409);
    assert.equal(draftDrifted.data.ok, false);
    assert.equal(draftDrifted.data.lockable, false);
    assert.equal(draftDrifted.data.baselineStatus, 'failed');

    // Also verify no-brief draft reports baselineStatus='unverified_no_brief'
    const draftNoBrief = await post1('/api/eda/pcb/floorplan/draft', {
      identity: idA,
      scene: hybridScene,
      moduleMap,
    });
    assert.equal(draftNoBrief.status, 200);
    assert.equal(draftNoBrief.data.baselineStatus, 'unverified_no_brief');

    // 6c. Floorplan Draft WITH matching brief -> lockable=true, baselineStatus='verified'
    const draftWithBrief = await post1('/api/eda/pcb/floorplan/draft', {
      identity: idA,
      scene: hybridScene,
      brief: hybridBrief,
      moduleMap,
      densityFactor: 5.5,
      layoutGuidelines: [{ lessonId: 'lesson-rf-ortho', ruleSummary: 'toroids 90 deg', severity: 'must', stage: 'layout' }],
    });
    assert.equal(draftWithBrief.status, 200);
    assert.equal(draftWithBrief.data.ok, true);
    assert.equal(draftWithBrief.data.lockable, true, `draft not lockable: ${JSON.stringify(draftWithBrief.data.feasibilityIssues)}`);
    assert.equal(draftWithBrief.data.baselineStatus, 'verified');
    assert.equal(draftWithBrief.data.workOrders.length, 3);
    const bpfOrder = draftWithBrief.data.workOrders.find((w) => w.moduleId === 'mod_bpf');
    assert.equal(bpfOrder?.archetype, 'hybrid_bank');
    assert.ok(!bpfOrder?.refs.includes('R24'), 'DNP part R24 must NEVER be placed in active refs');
    if (!draftWithBrief.data.usedMacroNeural) {
      assert.deepEqual(bpfOrder?.dnpRefs, ['R24']);
    }

    // 6d. Reconcile THAT SAME draft workOrders via /api/eda/pcb/workorder/reconcile -> passed
    const recHybrid = await post1('/api/eda/pcb/workorder/reconcile', {
      workOrders: draftWithBrief.data.workOrders,
      boardRefs: hybridScene.parts.map((p) => ({
        ref: p.ref,
        widthMm: (p.bounds.maxXNm - p.bounds.minXNm) / 1e6,
        heightMm: (p.bounds.maxYNm - p.bounds.minYNm) / 1e6,
        dnp: p.addIntoBom === false,
        isToroid: p.name.includes('T50-2'),
      })),
      boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 },
    });
    assert.equal(recHybrid.status, 200);
    assert.equal(recHybrid.data.ok, true);
    assert.equal(recHybrid.data.status, 'passed');

    // 6e. Advance Board A: mark_brief_ready -> start_floorplan -> lock_floorplan(draft.workOrders)
    assert.equal(
      (await post1('/api/eda/pcb/gate/status', {
        identity: idA,
        action: 'mark_brief_ready',
        payload: { briefReady: true, blockingDriftCount: 0 },
      })).status,
      200,
    );
    assert.equal(
      (await post1('/api/eda/pcb/gate/status', { identity: idA, action: 'start_floorplan' })).status,
      200,
    );
    const lockA = await post1('/api/eda/pcb/gate/status', {
      identity: idA,
      action: 'lock_floorplan',
      workOrders: draftWithBrief.data.workOrders,
    });
    assert.equal(lockA.status, 200, `lock_floorplan failed: ${JSON.stringify(lockA.data)}`);
    assert.equal(lockA.data.snapshot.phase, 'p2_local_layout');

    // 6f. Restart daemon and verify BOTH Board A (p2_local_layout + 3 locked workOrders) & Board B (p1_floorplan) survived!
    await daemon1.close();
    daemon1 = undefined;
    assert.ok(fs.existsSync(path.join(tmpPi, 'pcb-gate-state.json')), 'pcb-gate-state.json must be persisted');

    // Real simulated EDA canvas executing the ACTUAL disk capture.iife.js & apply.iife.js bundles!
    const NM = 25400;
    const toBbox = (b) => ({ left: b.minXNm / NM, right: b.maxXNm / NM, bottom: b.minYNm / NM, top: b.maxYNm / NM });
    const rotPt = (pt, origin, dx, dy, turn) => {
      const x = pt.xNm - origin.xNm;
      const y = pt.yNm - origin.yNm;
      const u = origin.xNm + dx;
      const v = origin.yNm + dy;
      if (turn === 90) return { xNm: u - y, yNm: v + x };
      if (turn === 180) return { xNm: u - x, yNm: v - y };
      if (turn === 270) return { xNm: u + y, yNm: v - x };
      return { xNm: pt.xNm + dx, yNm: pt.yNm + dy };
    };
    const rotBox = (b, origin, dx, dy, turn) => {
      const a = rotPt({ xNm: b.minXNm, yNm: b.minYNm }, origin, dx, dy, turn);
      const z = rotPt({ xNm: b.maxXNm, yNm: b.maxYNm }, origin, dx, dy, turn);
      return {
        minXNm: Math.min(a.xNm, z.xNm),
        maxXNm: Math.max(a.xNm, z.xNm),
        minYNm: Math.min(a.yNm, z.yNm),
        maxYNm: Math.max(a.yNm, z.yNm),
      };
    };
    const simCanvas = structuredClone(hybridScene);
    let simDocRev = 1;
    let simGroupSnap = null;
    let simGroupSeq = 0;
    let captureCalls = 0;
    let applyCalls = 0;
    let modifyCalls = 0;
    let commitCalls = 0;
    const makeHandle = (p) => ({
      getState_PrimitiveId: () => p.id,
      getState_Designator: () => p.ref,
      getState_Name: () => p.name ?? '',
      getState_ManufacturerId: () => p.name ?? '',
      getState_Layer: () => p.layer,
      getState_Rotation: () => p.rotation,
      getState_PrimitiveLock: () => Boolean(p.fixed),
      getState_X: () => p.xNm / NM,
      getState_Y: () => p.yNm / NM,
      getState_AddIntoBom: () => (typeof p.addIntoBom === 'boolean' ? p.addIntoBom : true),
      getState_UniqueId: () => p.uniqueId ?? '',
      getState_Pads: () => p.pins.map((pin) => ({ primitiveId: pin.id, padNumber: pin.number, net: pin.net })),
    });
    const simEda = {
      dmt_SelectControl: {
        async getCurrentDocumentInfo() {
          return {
            documentType: 3,
            parentProjectUuid: simCanvas.target.project,
            uuid: simCanvas.target.pcb,
            tabId: simCanvas.target.tab,
          };
        },
      },
      dmt_Pcb: {
        async getCurrentPcbInfo() {
          return { uuid: simCanvas.target.pcb, parentProjectUuid: simCanvas.target.project };
        },
      },
      pcb_SelectControl: { async getAllSelectedPrimitives_PrimitiveId() { return simCanvas.selected.slice(); } },
      pcb_Layer: {
        async getAllLayers() {
          return (simCanvas.copperLayers ?? []).map((l) => ({
            id: l.id,
            name: l.name,
            type: l.signal ? 'SIGNAL' : 'PLANE',
            layerStatus: 1,
          }));
        },
      },
      sys_FileManager: {
        async getDocumentSource() {
          const lines = [
            `{"type":"DOCHEAD"}||${JSON.stringify({ uuid: simCanvas.target.pcb, docType: 'PCB', rev: simDocRev })}|`,
          ];
          for (const p of simCanvas.parts) {
            lines.push(
              `{"type":"COMPONENT","id":${JSON.stringify(p.id)}}||${JSON.stringify({
                groupId: 0,
                partitionId: '',
                locked: Boolean(p.fixed),
                x: p.xNm,
                y: p.yNm,
                rot: p.rotation,
                attrs: { 'Group ID': '', 'Reuse Block': '', DeviceName: JSON.stringify({ name: p.name ?? '' }) },
              })}|`,
            );
          }
          return lines.join('\n');
        },
      },
      pcb_PrimitivePolyline: {
        async getAll(_net, layerId) {
          if (layerId !== 11) return [];
          const b = simCanvas.board;
          return [
            {
              getState_PrimitiveId: () => simCanvas.outlineId,
              getState_LineWidth: () => 0,
              getState_Polygon: () => ({
                getSource: () => [
                  'R',
                  b.minXNm / NM,
                  b.maxYNm / NM,
                  (b.maxXNm - b.minXNm) / NM,
                  (b.maxYNm - b.minYNm) / NM,
                  0,
                  0,
                ],
              }),
            },
          ];
        },
      },
      pcb_Primitive: {
        async findPrimitives() {
          const items = [
            {
              primitiveId: simCanvas.outlineId,
              type: 'Polyline',
              layerId: 11,
              locked: false,
              bbox: toBbox(simCanvas.board),
            },
          ];
          for (const p of simCanvas.parts) {
            items.push({
              primitiveId: p.id,
              type: 'Component',
              layerId: p.layer,
              locked: Boolean(p.fixed),
              bbox: toBbox(p.frame),
            });
            for (const pin of p.pins) {
              items.push({
                primitiveId: p.id + pin.id,
                componentId: p.id,
                type: 'ComponentPad',
                layerId: pin.layer,
                locked: false,
                net: pin.net,
                bbox: toBbox(pin.bounds),
              });
            }
          }
          return { total: items.length, items, hasMore: false, nextCursor: undefined };
        },
      },
      pcb_PrimitiveComponent: {
        async getAll() { return simCanvas.parts.map(makeHandle); },
        async get(id) {
          const found = simCanvas.parts.find((p) => p.id === id);
          return found ? makeHandle(found) : null;
        },
        async modify(id, patch) {
          const p = simCanvas.parts.find((item) => item.id === id);
          if (!p) throw new Error(`Component not found: ${id}`);
          const newXNm = Math.round(patch.x * NM);
          const newYNm = Math.round(patch.y * NM);
          const dx = newXNm - p.xNm;
          const dy = newYNm - p.yNm;
          const turn = patch.rotation !== undefined ? (((patch.rotation - p.rotation) % 360) + 360) % 360 : 0;
          const origin = { xNm: p.xNm, yNm: p.yNm };
          p.frame = rotBox(p.frame, origin, dx, dy, turn);
          p.bounds = rotBox(p.bounds, origin, dx, dy, turn);
          p.pins = p.pins.map((pin) => ({
            ...pin,
            ...rotPt(pin, origin, dx, dy, turn),
            bounds: rotBox(pin.bounds, origin, dx, dy, turn),
          }));
          p.xNm = newXNm;
          p.yNm = newYNm;
          if (patch.rotation !== undefined) p.rotation = ((patch.rotation % 360) + 360) % 360;
          simDocRev += 1;
          modifyCalls += 1;
          return true;
        },
      },
      pcb_Document: {
        async beginCommandGroup() {
          simGroupSnap = structuredClone(simCanvas.parts);
          simGroupSeq += 1;
          return { groupId: `sim-grp-${simGroupSeq}` };
        },
        async commitCommandGroup() {
          simGroupSnap = null;
          commitCalls += 1;
          return true;
        },
        async rollbackCommandGroup() {
          if (simGroupSnap) {
            simCanvas.parts = simGroupSnap;
            simGroupSnap = null;
          }
          return true;
        },
      },
    };
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const realIifeCli = {
      async callCliCommand(cmd, input) {
        if (cmd === 'session.list') {
          return [{ sessionId: 'sess-hybrid', status: 'alive', headless: false, title: 'JLCEDA Pro' }];
        }
        if (cmd === 'invoke') {
          const code = String(input?.code ?? '');
          if (code.includes('piLayout.capture')) captureCalls += 1;
          if (code.includes('piLayout.apply')) applyCalls += 1;
          const fn = new AsyncFunction('eda', '__CLI__', code);
          return await fn(simEda, { args: input?.args });
        }
        throw new Error(`Unexpected CLI command: ${cmd}`);
      },
    };

    daemon2 = await startDaemon({
      workspaceDir: tmpWsA,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      pcbCliOverride: realIifeCli,
    });
    const post2 = async (p, body, extraHeaders = {}) => {
      const r = await fetch(`http://127.0.0.1:${daemon2.port}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };

    const aRestored = await post2('/api/eda/pcb/gate/status', { identity: idA });
    assert.equal(aRestored.status, 200);
    assert.equal(aRestored.data.snapshot.phase, 'p2_local_layout', 'Board A p2_local_layout must survive restart');
    assert.equal(aRestored.data.snapshot.modules.length, 3);
    const bRestored = await post2('/api/eda/pcb/gate/status', { identity: idB });
    assert.equal(bRestored.status, 200);
    assert.equal(bRestored.data.snapshot.phase, 'p1_floorplan', 'Board B p1_floorplan must survive restart');

    // 6g. V2-P0-05 + V2-P1-05: Planning-only autoCompleteDigest, placeholder files, client self-confirm, and 0-move spoof on 4-move module MUST ALL return 409!
    const firstWo = draftWithBrief.data.workOrders[0];
    const fakeAutoComplete = await post2(
      '/api/eda/pcb/layout',
      {
        action: 'executeWorkOrder',
        identity: idA,
        boardRevision: 'rev-A1',
        moduleId: firstWo.moduleId,
        scene: hybridScene,
        digestPath: `absent/${firstWo.moduleId}.yaml`,
        autoCompleteDigest: true,
      },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(fakeAutoComplete.status, 409, `Planning-only autoCompleteDigest MUST return 409: ${JSON.stringify(fakeAutoComplete.data)}`);
    assert.equal(fakeAutoComplete.data.ok, false);

    const placeholderRel = '.eda-agent/digests/placeholder.yaml';
    fs.mkdirSync(path.dirname(path.join(tmpWsA, placeholderRel)), { recursive: true });
    fs.writeFileSync(path.join(tmpWsA, placeholderRel), 'placeholder\n', 'utf8');

    // Execute EVERY locked module via REAL canvas-backed preview -> confirm (executing apply.iife.js) or live 0-move capture readback!
    for (const wo of draftWithBrief.data.workOrders) {
      const prevRes = await post2(
        '/api/eda/pcb/layout',
        {
          action: 'preview',
          session: 'sess-hybrid',
          identity: idA,
          boardRevision: 'rev-A1',
          moduleId: wo.moduleId,
        },
        { 'x-pinion-pcb': '1' },
      );
      assert.equal(prevRes.status, 200, `P2 canvas preview failed for ${wo.moduleId}: ${JSON.stringify(prevRes.data)}`);
      assert.equal(prevRes.data.ok, true);
      const dispatchEpoch = prevRes.data.gate?.dispatchEpoch;
      assert.ok(Number.isInteger(dispatchEpoch) && dispatchEpoch >= 1);
      const plannedMoves = prevRes.data.review?.moves?.length ?? 0;

      let appliedMoves = 0;
      if (prevRes.data.ticket) {
        // Negative check BEFORE confirm: client-forged zeroMoveVerified / confirmVerified on 4-move module MUST return 409!
        const spoofZero = await post2('/api/eda/pcb/gate/status', {
          identity: idA,
          boardRevision: 'rev-A1',
          action: 'complete_local',
          moduleId: wo.moduleId,
          dispatchEpoch,
          payload: { zeroMoveVerified: true, digestExported: true, digestPath: placeholderRel, blockedExitPorts: 0 },
        });
        assert.equal(spoofZero.status, 409, `zeroMoveVerified spoof on ${wo.moduleId} MUST return 409`);

        const spoofConfirm = await post2('/api/eda/pcb/gate/status', {
          identity: idA,
          boardRevision: 'rev-A1',
          action: 'complete_local',
          moduleId: wo.moduleId,
          dispatchEpoch,
          payload: { confirmVerified: true, digestExported: true, digestPath: `absent/${wo.moduleId}.yaml`, blockedExitPorts: 0 },
        });
        assert.equal(spoofConfirm.status, 409, `client confirmVerified spoof MUST return 409`);

        // REAL canvas confirm executing apply.iife.js!
        const confRes = await post2(
          '/api/eda/pcb/layout',
          {
            action: 'confirm',
            ticket: prevRes.data.ticket,
            identity: idA,
            boardRevision: 'rev-A1',
          },
          { 'x-pinion-pcb': '1' },
        );
        assert.equal(confRes.status, 200, `Real apply.iife.js confirm failed for ${wo.moduleId}: ${JSON.stringify(confRes.data)}`);
        assert.equal(confRes.data.ok, true);
        appliedMoves = confRes.data.count;
        assert.equal(appliedMoves, plannedMoves);
      } else {
        // Genuine 0-move module verified by server-side live canvas readback!
        assert.equal(plannedMoves, 0);
        assert.equal(prevRes.data.zeroMoveVerified, true);
        assert.match(String(prevRes.data.readbackStamp ?? ''), /^[0-9a-f]{64}$/);
      }

      // Negative test: nonexistent absent/*.yaml AND placeholder text MUST be rejected with 409!
      const absentDigest = await post2('/api/eda/pcb/gate/status', {
        identity: idA,
        boardRevision: 'rev-A1',
        action: 'complete_local',
        moduleId: wo.moduleId,
        dispatchEpoch,
        payload: { digestExported: true, digestPath: `absent/${wo.moduleId}.yaml`, blockedExitPorts: 0 },
      });
      assert.equal(absentDigest.status, 409, `absent/${wo.moduleId}.yaml MUST return 409: ${JSON.stringify(absentDigest.data)}`);

      const placeholderDigest = await post2('/api/eda/pcb/gate/status', {
        identity: idA,
        boardRevision: 'rev-A1',
        action: 'complete_local',
        moduleId: wo.moduleId,
        dispatchEpoch,
        payload: { digestExported: true, digestPath: placeholderRel, blockedExitPorts: 0 },
      });
      assert.equal(placeholderDigest.status, 409, `placeholder digest MUST return 409: ${JSON.stringify(placeholderDigest.data)}`);
      assert.equal(placeholderDigest.data.code, 'invalid_artifact_content');

      // Write REAL structured YAML digest file on disk (moduleId + boardRevision + dispatchEpoch + payload)
      const relDigest = `.eda-agent/digests/${wo.moduleId}.yaml`;
      const absDigest = path.join(tmpWsA, relDigest);
      fs.mkdirSync(path.dirname(absDigest), { recursive: true });
      fs.writeFileSync(
        absDigest,
        [
          `moduleId: ${wo.moduleId}`,
          `boardRevision: rev-A1`,
          `dispatchEpoch: ${dispatchEpoch}`,
          `placedRefs: [${wo.refs.join(', ')}]`,
          `appliedMoveCount: ${appliedMoves}`,
          `blockedExitPorts: 0`,
          '',
        ].join('\n'),
        'utf8',
      );

      // Complete WITHOUT any client-forged confirmVerified/zeroMoveVerified flags!
      const realComplete = await post2('/api/eda/pcb/gate/status', {
        identity: idA,
        boardRevision: 'rev-A1',
        action: 'complete_local',
        moduleId: wo.moduleId,
        dispatchEpoch,
        payload: { digestExported: true, digestPath: relDigest, blockedExitPorts: 0 },
      });
      assert.equal(realComplete.status, 200, `real P2 complete_local failed for ${wo.moduleId}: ${JSON.stringify(realComplete.data)}`);
      assert.equal(realComplete.data.ok, true);
    }

    assert.ok(captureCalls > 0, `Simulated EDA canvas MUST have executed capture.iife.js (got ${captureCalls})`);
    assert.ok(applyCalls > 0, `Simulated EDA canvas MUST have executed apply.iife.js (got ${applyCalls})`);
    assert.ok(commitCalls > 0, `Simulated EDA canvas MUST have committed command groups (got ${commitCalls})`);
    assert.ok(modifyCalls > 0, `Simulated EDA canvas MUST have modified component poses (got ${modifyCalls})`);

    // 6h. P3 Trunk Routing (reject absent/*.yaml & placeholder text first, then pass with real structured trunk summary)
    const p3Start = await post2('/api/eda/pcb/gate/status', { identity: idA, action: 'start_trunk' });
    assert.equal(p3Start.status, 200, `start_trunk failed: ${JSON.stringify(p3Start.data)}`);
    assert.equal(p3Start.data.snapshot.phase, 'p3_trunk_routing');

    const p3Absent = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'complete_trunk',
      payload: { trunkSummaryPath: 'absent/pcb-trunk-summary.yaml', blockedExitPorts: 0 },
    });
    assert.equal(p3Absent.status, 409, `absent trunkSummaryPath MUST return 409: ${JSON.stringify(p3Absent.data)}`);

    const p3Placeholder = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'complete_trunk',
      payload: { trunkSummaryPath: placeholderRel, blockedExitPorts: 0 },
    });
    assert.equal(p3Placeholder.status, 409, `placeholder trunkSummaryPath MUST return 409`);
    assert.equal(p3Placeholder.data.code, 'invalid_artifact_content');

    const relTrunkPath = '.eda-agent/pcb-trunk-summary.yaml';
    const absTrunkPath = path.join(tmpWsA, relTrunkPath);
    fs.mkdirSync(path.dirname(absTrunkPath), { recursive: true });
    fs.writeFileSync(
      absTrunkPath,
      ['boardRevision: rev-A1', 'blockedExitPorts: 0', 'trunks:', '  - net: BPF_OUT', '    status: routed', ''].join('\n'),
      'utf8',
    );
    const p3Done = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'complete_trunk',
      payload: { trunkSummaryPath: relTrunkPath, blockedExitPorts: 0 },
    });
    assert.equal(p3Done.status, 200, `complete_trunk failed: ${JSON.stringify(p3Done.data)}`);
    assert.equal(p3Done.data.snapshot.phase, 'p4_review');

    // P4 Final Review: reject absent, placeholder, 17-error DRC file, and empty-shell inline drcReport!
    const p4Absent = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'submit_review',
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: 'absent/pcb-drc-report.yaml',
        reportPath: 'absent/pcb-review.md',
      },
    });
    assert.equal(p4Absent.status, 409, `absent DRC report MUST return 409: ${JSON.stringify(p4Absent.data)}`);

    const p4Placeholder = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'submit_review',
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: placeholderRel,
      },
    });
    assert.equal(p4Placeholder.status, 409, `placeholder DRC report MUST return 409`);
    assert.equal(p4Placeholder.data.code, 'invalid_drc_report_content');

    const failDrcRel = '.eda-agent/pcb-drc-17errors.json';
    fs.writeFileSync(
      path.join(tmpWsA, failDrcRel),
      JSON.stringify({ boardRevision: 'rev-A1', officialDrcPassed: false, officialDrcErrorCount: 17, passed: false, errorCount: 17 }),
      'utf8',
    );
    const p4FailingFile = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'submit_review',
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: failDrcRel,
      },
    });
    assert.equal(p4FailingFile.status, 409, `17-error DRC report MUST return 409`);
    assert.equal(p4FailingFile.data.code, 'drc_report_failed_or_mismatch');

    const p4EmptyInline = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'submit_review',
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReport: { boardRevision: 'rev-A1' },
      },
    });
    assert.equal(p4EmptyInline.status, 409, `empty-shell inline drcReport MUST return 409`);
    assert.equal(p4EmptyInline.data.code, 'invalid_drc_report_content');

    const relDrcPath = '.eda-agent/pcb-drc-report.json';
    const absDrcPath = path.join(tmpWsA, relDrcPath);
    fs.writeFileSync(
      absDrcPath,
      JSON.stringify(
        {
          boardRevision: 'rev-A1',
          officialDrcRan: true,
          officialDrcPassed: true,
          officialDrcErrorCount: 0,
          passed: true,
          errorCount: 0,
          warningCount: 0,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    const p4Pass = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      boardRevision: 'rev-A1',
      action: 'submit_review',
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: relDrcPath,
        reportPath: relDrcPath,
      },
    });
    assert.equal(p4Pass.status, 200, `submit_review failed: ${JSON.stringify(p4Pass.data)}`);
    assert.equal(p4Pass.data.snapshot.phase, 'passed');

    // 6i. V3 V2-P0-02: sync_board_revision to rev-A2 with invalidateOnChange:false MUST STILL clear passed & modules, even across restart!
    const syncFalseAttempt = await post2('/api/eda/pcb/gate/status', {
      identity: idA,
      action: 'sync_board_revision',
      boardRevision: 'rev-A2',
      invalidateOnChange: false,
    });
    assert.equal(syncFalseAttempt.status, 200);
    assert.equal(syncFalseAttempt.data.snapshot.boardRevision, 'rev-A2');
    assert.equal(syncFalseAttempt.data.snapshot.phase, 'awaiting_brief', 'sync_board_revision(invalidateOnChange:false) MUST reset passed -> awaiting_brief');
    assert.equal(syncFalseAttempt.data.snapshot.modules.length, 0);

    // Confirm Board B is STILL untouched in p1_floorplan!
    const bFinal = await post2('/api/eda/pcb/gate/status', { identity: idB });
    assert.equal(bFinal.data.snapshot.phase, 'p1_floorplan');

    // Restart into daemon3 and verify Board A stays rev-A2/awaiting_brief with 0 modules!
    await daemon2.close();
    daemon2 = undefined;
    const daemon3 = await startDaemon({ workspaceDir: tmpWsA, piAgentDir: tmpPi, autoOpenBrowser: false });
    try {
      const r3 = await fetch(`http://127.0.0.1:${daemon3.port}/api/eda/pcb/gate/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identity: idA }),
      });
      const d3 = await r3.json();
      assert.equal(r3.status, 200);
      assert.equal(d3.snapshot.boardRevision, 'rev-A2');
      assert.equal(d3.snapshot.phase, 'awaiting_brief');
      assert.equal(d3.snapshot.modules.length, 0);
    } finally {
      await daemon3.close();
    }
  } finally {
    if (daemon1) await daemon1.close();
    if (daemon2) await daemon2.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    fs.rmSync(tmpWsA, { recursive: true, force: true });
    fs.rmSync(tmpWsB, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. P1-21 Release Checklist: P0-01 HTTP /api/workflow/artifact No-Evidence Gate
//    + P1-19 Hung /ws/eext Shutdown < 1500 ms + Strict Windows Temp Dir Cleanup
// ============================================================================

test('7. HTTP /api/workflow/artifact keeps no-evidence 2-part sample candidate (receipt_verified=false) & hung /ws/eext closes in <1500ms with clean Windows cleanup', async () => {
  const prevPort = process.env.EDA_PORT;
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const tmpWs = makeTmpDir('daemon-ws-p001-');
  const tmpPi = makeTmpDir('daemon-pi-p001-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  resetSubcircuitStore();
  resetLessonSkillStore();
  resetPartsMemoryService();

  let daemon;
  let hungWs;
  try {
    daemon = await startDaemon({ workspaceDir: tmpWs, piAgentDir: tmpPi, autoOpenBrowser: false });
    const base = `http://127.0.0.1:${daemon.port}`;

    // Write minimal plan.yaml so submitModuleArtifact works cleanly
    fs.mkdirSync(path.join(tmpWs, '.eda-agent'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, '.eda-agent', 'plan.yaml'),
      [
        'project: p001-http-test',
        'tasks:',
        '  - id: T-demo-2part',
        '    title: "2-Part Demo Without Evidence"',
        '    status: in_progress',
      ].join('\n'),
      'utf8',
    );

    const twoPartYaml = [
      'task_id: T-demo-2part',
      'module: "2-Part No-Evidence LDO Demo"',
      'ports:',
      '  - name: VIN_5V',
      '    dir: power',
      '  - name: VOUT_3V3',
      '    dir: power',
      '  - name: GND',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: "ME6211C33"',
      '    lcsc: "C82942"',
      '    pkg: "SOT-23-5"',
      '  - ref: C1',
      '    value: "1uF"',
      '    lcsc: "C52923"',
      '    pkg: "0402"',
      'nets:',
      '  VIN_5V: ["U1.1", "C1.1"]',
      '  GND: ["U1.2", "C1.2"]',
      '  VOUT_3V3: ["U1.5"]',
    ].join('\n');

    // Submit selection artifact via HTTP
    const selResp = await fetch(`${base}/api/workflow/artifact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: tmpWs,
        task_id: 'T-demo-2part',
        role: 'selection',
        circuit_yaml: twoPartYaml,
        design_md: '# 2-Part Demo',
        summary: 'Submitted 2-part demo without verification evidence',
      }),
    });
    assert.equal(selResp.status, 200);
    const selData = await selResp.json();
    assert.equal(selData.ok, true);

    // Submit audit pass WITHOUT real electrical_report or lcsc_verified_parts (even passing fake verification_checks!)
    const auditResp = await fetch(`${base}/api/workflow/artifact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        cwd: tmpWs,
        task_id: 'T-demo-2part',
        task_ids: ['T-demo-2part'],
        role: 'audit',
        audit_scope: 'project',
        verdict: 'pass',
        report_md: '# Audit Pass Without Real Evidence',
        summary: 'Attempting harvest without electrical/LCSC evidence',
        verification_checks: {
          yamlParsed: true,
          circuitValidated: true,
          electricalVerified: true,
          livePartsVerified: true,
          portsClosed: true,
        },
      }),
    });
    assert.equal(auditResp.status, 200);
    const auditData = await auditResp.json();
    assert.equal(auditData.ok, true);
    assert.ok(Array.isArray(auditData.modules_harvested) && auditData.modules_harvested.length === 1);
    assert.equal(
      auditData.modules_harvested[0].trust_level,
      'candidate',
      'P0-01: 2-part demo without real evidence MUST stay candidate',
    );
    assert.equal(
      auditData.modules_harvested[0].receipt_verified,
      false,
      'P0-01: receipt_verified MUST be false without real electrical/LCSC evidence',
    );

    // Verify stored module via HTTP GET is indeed candidate
    const harvestedId = auditData.modules_harvested[0].module_id;
    const modGet = await fetch(`${base}/api/knowledge/modules/${encodeURIComponent(harvestedId)}`);
    assert.equal(modGet.status, 200);
    const modGetData = await modGet.json();
    assert.equal(modGetData.module.trust_level, 'candidate');

    // Open a real /ws/eext connection and keep it hung (pause underlying TCP socket so close handshake cannot finish)
    hungWs = new WebSocket(`ws://127.0.0.1:${daemon.port}/ws/eext`);
    await new Promise((resolve, reject) => {
      hungWs.once('open', resolve);
      hungWs.once('error', reject);
    });
    hungWs.send(
      JSON.stringify({
        type: 'handshake',
        shellVersion: '1.0.0',
        protocolVersion: '1.0.0',
        projectName: 'hung-ws-test',
        documentType: 'pcb',
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    // Simulate unresponsive/hung peer by pausing socket reads so server close frame isn't answered
    hungWs._socket?.pause?.();

    const t0 = Date.now();
    await daemon.close();
    const closeElapsedMs = Date.now() - t0;
    daemon = undefined;
    assert.ok(
      closeElapsedMs < 1500,
      `daemon.close() with hung /ws/eext took ${closeElapsedMs}ms (must be < 1500ms)`,
    );
    console.log(`[bench] daemon.close() with hung /ws/eext + SQLite teardown: ${closeElapsedMs}ms`);
  } finally {
    try { hungWs?.terminate(); } catch { /* ignore */ }
    if (daemon) await daemon.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    // STRICT Windows cleanup assertion: NO try/catch swallowing EBUSY/WAL locks!
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. V2-P1-05: Full HTTP End-to-End V2-P0-01..05 + V2-P1-01/02/03 + V2-P2-03 Regression
// ============================================================================

test('8. V2-P1-05 HTTP E2E: V2-P0-01..05 + V2-P1-01/02/03 + V2-P2-03 negative & multi-instance regressions', async () => {
  const prevPort = process.env.EDA_PORT;
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const tmpWs = makeTmpDir('v2-e2e-ws-');
  const tmpPi = makeTmpDir('v2-e2e-pi-');
  const handoffDir = makeTmpDir('v2-e2e-handoff-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  resetSubcircuitStore({ force: true });
  resetLessonSkillStore({ force: true });
  resetPartsMemoryService();

  const stampZ = createHash('sha256').update('v2-e2e-scene-z').digest('hex');
  const stampY = createHash('sha256').update('v2-e2e-scene-y').digest('hex');
  const makeArrayScene = (project, pcb, tab) => ({
    target: { project, pcb, tab },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: 120 * 1e6, maxYNm: 100 * 1e6 },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    parts: [
      makePart({
        id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 10, yMm: 10, wMm: 6.4, hMm: 5.2,
        pins: [
          { number: '7', net: 'ANT', dxMm: 0, dyMm: 2.2 },
          { number: '1', net: 'CH1_IN', dxMm: -2.6, dyMm: 1 },
        ],
      }),
      makePart({
        id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 25, yMm: 10, wMm: 6.4, hMm: 5.2,
        pins: [
          { number: '7', net: 'BPF_OUT', dxMm: 0, dyMm: -2.2 },
          { number: '1', net: 'CH1_OUT', dxMm: -2.6, dyMm: -1 },
        ],
      }),
      makePart({
        id: 'l2', ref: 'L2', name: 'T50-2', xMm: 42, yMm: 10, wMm: 12.0, hMm: 6.0,
        pins: [
          { number: '1', net: 'CH1_IN', dxMm: -4.2, dyMm: 0 },
          { number: '2', net: 'CH1_OUT', dxMm: 4.2, dyMm: 0 },
        ],
      }),
    ],
  });

  const sceneZ = makeArrayScene('proj-v2z', 'pcb-v2z', 'tab-v2z');
  const sceneY = makeArrayScene('proj-v2y', 'pcb-v2y', 'tab-v2y');
  let activeScene = sceneZ;
  let activeStamp = stampZ;
  let cliApplyCount = 0;

  const mockCli = {
    async callCliCommand(cmd, input) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'sess-v2', status: 'alive', headless: false, title: 'JLCEDA Pro' }];
      }
      if (cmd === 'invoke') {
        const code = String(input?.code ?? '');
        if (code.includes('piLayout.capture')) {
          return { scene: structuredClone(activeScene), stamp: activeStamp };
        }
        if (code.includes('piLayout.apply')) {
          cliApplyCount += 1;
          return input?.args?.plan?.moves?.length ?? 0;
        }
      }
      throw new Error(`Unexpected mock CLI call: ${cmd}`);
    },
  };

  let daemonA;
  let daemonB;
  try {
    daemonA = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      pcbCliOverride: mockCli,
    });
    const req = async (port, method, p, body, extraHeaders = {}) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, {
        method,
        headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...extraHeaders },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, data: await r.json() };
    };
    const postA = (p, body, extraHeaders = {}) => req(daemonA.port, 'POST', p, body, extraHeaders);
    const getA = (p) => req(daemonA.port, 'GET', p);

    // ------------------------------------------------------------------------
    // (1) V2-P0-01: Unbound PASS + bare LCSC stays candidate; 100nF->10nF reuse
    //     rejected; /verify omitting boardEvidenceContentHash returns 400
    // ------------------------------------------------------------------------
    fs.mkdirSync(path.join(tmpWs, '.eda-agent'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpWs, '.eda-agent', 'plan.yaml'),
      [
        'project: v2-p01-http-test',
        'tasks:',
        '  - id: T-v2-p01',
        '    title: "V2 Gate LDO 3V3"',
        '    status: in_progress',
      ].join('\n'),
      'utf8',
    );
    const makeLdoYaml = (capVal) => [
      'task_id: T-v2-p01',
      'module: "V2 Gate LDO 3V3"',
      'ports:',
      '  - name: VIN_5V',
      '    dir: power',
      '    spec: "5V"',
      '  - name: VDD_3V3',
      '    dir: power',
      '    spec: "3.3V"',
      '  - name: GND',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: "AMS1117-3.3"',
      '    lcsc: "C6186"',
      '    pkg: "SOT-223"',
      '  - ref: C1',
      `    value: "${capVal}"`,
      '    lcsc: "C1525"',
      '    pkg: "0402"',
      'nets:',
      '  VIN_5V: ["U1.3"]',
      '  VDD_3V3: ["U1.2", "C1.1"]',
      '  GND: ["U1.1", "C1.2"]',
    ].join('\n');

    const sel100 = await postA('/api/workflow/artifact', {
      cwd: tmpWs,
      task_id: 'T-v2-p01',
      role: 'selection',
      circuit_yaml: makeLdoYaml('100nF'),
      design_md: '# V2 Gate LDO 3V3 (100nF)',
      summary: 'Submitted 100nF BOM',
      finalize: true,
    });
    assert.equal(sel100.status, 200, `sel100 failed: ${JSON.stringify(sel100.data)}`);

    // Unbound { overallVerdict: 'PASS' } + bare LCSC (no source / eda_device_uuid) -> MUST stay candidate!
    const unboundAudit = await postA('/api/workflow/artifact', {
      cwd: tmpWs,
      role: 'audit',
      audit_scope: 'page',
      task_ids: ['T-v2-p01'],
      target_page: 'Power',
      verdict: 'pass',
      summary: 'Unbound claim attempt',
      report_md: '# Audit\nUnbound claim',
      electrical_report: { overallVerdict: 'PASS' },
      lcsc_verified_parts: [
        { lcsc: 'C6186', verified: true },
        { lcsc: 'C1525', verified: true },
      ],
      finalize: true,
    });
    assert.equal(unboundAudit.status, 200);
    assert.equal(unboundAudit.data.modules_harvested?.length, 1);
    assert.equal(unboundAudit.data.modules_harvested[0].trust_level, 'candidate');
    assert.equal(unboundAudit.data.modules_harvested[0].receipt_verified, false);

    const modId = unboundAudit.data.modules_harvested[0].module_id;
    const mod100 = await getA(`/api/knowledge/modules/${encodeURIComponent(modId)}`);
    assert.equal(mod100.status, 200);
    const hash100 = mod100.data.module.content_hash;

    // Issue real server electrical-verify evidence bound to 100nF contentHash
    const ev100 = await postA('/api/eda/sch/electrical-verify', {
      projectDir: tmpWs,
      taskId: 'T-v2-p01',
      moduleId: modId,
      contentHash: hash100,
      template: 'i2c_pullup',
      params: {
        net: 'I2C_SDA',
        vpuV: { min: 3.135, nom: 3.3, max: 3.465 },
        pullupResistorsOhm: [{ min: 4465, nom: 4700, max: 4935 }],
        busCapacitancePf: { min: 20, nom: 40, max: 60 },
        maxRiseTimeNs: 300,
        volMaxV: 0.4,
        iolGuaranteedMa: 3.0,
      },
    });
    assert.equal(ev100.status, 200);
    assert.equal(ev100.data.overallVerdict, 'PASS');
    assert.ok(typeof ev100.data.reportId === 'string' && ev100.data.reportId.startsWith('elec_'));
    assert.ok(typeof ev100.data.verifiedAt === 'number' && typeof ev100.data.expiresAt === 'number');

    // Mutate C1 100nF -> 10nF, then try to reuse the 100nF reportId -> MUST be rejected (remains candidate)!
    const sel10 = await postA('/api/workflow/artifact', {
      cwd: tmpWs,
      task_id: 'T-v2-p01',
      role: 'selection',
      circuit_yaml: makeLdoYaml('10nF'),
      design_md: '# V2 Gate LDO 3V3 (10nF mutated)',
      summary: 'Mutated C1 to 10nF',
      finalize: true,
    });
    assert.equal(sel10.status, 200, `sel10 failed: ${JSON.stringify(sel10.data)}`);
    const reuseAudit = await postA('/api/workflow/artifact', {
      cwd: tmpWs,
      role: 'audit',
      audit_scope: 'page',
      task_ids: ['T-v2-p01'],
      target_page: 'Power',
      verdict: 'pass',
      summary: 'Reusing 100nF electrical report on 10nF BOM',
      report_md: '# Audit\nReuse attempt',
      electrical_report: { reportId: ev100.data.reportId, overallVerdict: 'PASS' },
      lcsc_verified_parts: [
        { lcsc: 'C6186', verified: true, source: 'lcsc_api', eda_device_uuid: 'dev-c6186', in_stock: true, verifiedAt: Date.now() },
        { lcsc: 'C1525', verified: true, source: 'lcsc_api', eda_device_uuid: 'dev-c1525', in_stock: true, verifiedAt: Date.now() },
      ],
      finalize: true,
    });
    assert.equal(reuseAudit.status, 200);
    assert.equal(reuseAudit.data.modules_harvested[0].trust_level, 'candidate', '100nF->10nF evidence reuse MUST stay candidate');
    assert.equal(reuseAudit.data.modules_harvested[0].receipt_verified, false);

    // /verify board_proven omitting boardEvidenceContentHash -> 400; mismatched -> 409
    const mod10Id = reuseAudit.data.modules_harvested[0].module_id;
    const mod10 = await getA(`/api/knowledge/modules/${encodeURIComponent(mod10Id)}`);
    assert.equal(mod10.status, 200);
    const hash10 = mod10.data.module.content_hash;

    // V3 V2-P0-01 counterexample: Client-forged assertions:[{verdict:'PASS'}] WITHOUT server reportId MUST stay candidate!
    const forgedAssertionsAudit = await postA('/api/workflow/artifact', {
      cwd: tmpWs,
      role: 'audit',
      audit_scope: 'page',
      task_ids: ['T-v2-p01'],
      target_page: 'Power',
      verdict: 'pass',
      summary: 'Client-forged assertions without reportId',
      report_md: '# Audit\nForged assertions',
      electrical_report: {
        projectDir: tmpWs,
        taskId: 'T-v2-p01',
        contentHash: hash10,
        verifiedAt: Date.now(),
        overallVerdict: 'PASS',
        assertions: [{ verdict: 'PASS' }],
      },
      lcsc_verified_parts: [
        { lcsc: 'C6186', verified: true, source: 'lcsc_api', eda_device_uuid: 'dev-c6186', contentHash: hash10, in_stock: true, verifiedAt: Date.now() },
        { lcsc: 'C1525', verified: true, source: 'lcsc_api', eda_device_uuid: 'dev-c1525', contentHash: hash10, in_stock: true, verifiedAt: Date.now() },
      ],
      finalize: true,
    });
    assert.equal(forgedAssertionsAudit.status, 200);
    assert.equal(forgedAssertionsAudit.data.modules_harvested[0].trust_level, 'candidate');
    assert.equal(forgedAssertionsAudit.data.modules_harvested[0].receipt_verified, false);
    const mod10Check = await getA(`/api/knowledge/modules/${encodeURIComponent(mod10Id)}`);
    assert.equal(mod10Check.data.module.trust_level, 'candidate');
    assert.notEqual(hash10, hash100);
    const verifyMissingHash = await postA(`/api/knowledge/modules/${encodeURIComponent(mod10Id)}/verify`, {
      sourceContentHash: hash10,
      verifierVersion: 'v2-test',
      targetTrust: 'board_proven',
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
        boardEvidence: 'REV1-PROTO-PASS',
      },
    });
    assert.equal(verifyMissingHash.status, 400);
    assert.equal(verifyMissingHash.data.reason, 'missing_board_evidence_content_hash');

    const verifyMismatchHash = await postA(`/api/knowledge/modules/${encodeURIComponent(mod10Id)}/verify`, {
      sourceContentHash: hash10,
      verifierVersion: 'v2-test',
      targetTrust: 'board_proven',
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
        boardEvidence: 'REV1-PROTO-PASS',
        boardEvidenceContentHash: hash100,
      },
    });
    assert.equal(verifyMismatchHash.status, 409);
    assert.equal(verifyMismatchHash.data.reason, 'board_evidence_content_hash_mismatch');

    // ------------------------------------------------------------------------
    // (2) V2-P0-02: Nested old identity.boardRevision -> 409; cross-board
    //     scene.target -> 409; stale dispatchEpoch=1 submit_module_digest -> 409
    // ------------------------------------------------------------------------
    const idX = { workspacePath: tmpWs, projectUuid: 'proj-v2x', pcbUuid: 'pcb-v2x', boardRevision: 'rev-2' };
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idX,
        action: 'mark_brief_ready',
        payload: { briefReady: true, blockingDriftCount: 0 },
      })).status,
      200,
    );
    assert.equal((await postA('/api/eda/pcb/gate/status', { identity: idX, action: 'start_floorplan' })).status, 200);

    // Nested old identity.boardRevision='rev-1' (no top-level boardRevision) -> MUST return 409!
    const nestedStaleRev = await postA('/api/eda/pcb/gate/status', {
      identity: { ...idX, boardRevision: 'rev-1' },
      action: 'start_floorplan',
    });
    assert.equal(nestedStaleRev.status, 409);
    assert.equal(nestedStaleRev.data.ok, false);
    assert.equal(nestedStaleRev.data.code, 'board_revision_mismatch');

    // Cross-board scene.target on /floorplan/draft -> MUST return 409!
    const crossBoardDraft = await postA('/api/eda/pcb/floorplan/draft', {
      identity: idX,
      scene: sceneY,
    });
    assert.equal(crossBoardDraft.status, 409);
    assert.equal(crossBoardDraft.data.ok, false);
    assert.equal(crossBoardDraft.data.code, 'scene_identity_mismatch');

    // Stale dispatchEpoch=1 on submit_module_digest -> MUST return 409!
    const orderX = {
      moduleId: 'mod_x1',
      archetype: 'ic_star',
      refs: ['U9', 'U10'],
      dnpRefs: [],
      regionBox: { minXMm: 5, minYMm: 5, maxXMm: 60, maxYMm: 60 },
      boundaryPorts: [{ net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' }],
      subUnits: [],
      layoutGuidelines: [],
    };
    // Register orderX authoritatively via /api/eda/pcb/workorder/reconcile (public record_verified_workorders is FORBIDDEN!)
    assert.equal(
      (await postA('/api/eda/pcb/workorder/reconcile', {
        identity: idX,
        workOrders: [orderX],
        boardRefs: ['U9', 'U10'],
        boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 120, maxYMm: 100 },
      })).status,
      200,
    );
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idX,
        action: 'lock_floorplan',
        workOrders: [orderX],
      })).status,
      200,
    );
    const d1 = await postA('/api/eda/pcb/gate/status', { identity: idX, action: 'dispatch_local', moduleId: 'mod_x1' });
    assert.equal(d1.status, 200);
    assert.equal(d1.data.actionResult.dispatchEpoch, 1);

    // V3 V2-P0-02: Omitting dispatchEpoch on fail_local MUST return 409 dispatch_epoch_mismatch!
    const omitEpochFail = await postA('/api/eda/pcb/gate/status', {
      identity: idX,
      action: 'fail_local',
      moduleId: 'mod_x1',
      reason: 'omit_epoch_attempt',
    });
    assert.equal(omitEpochFail.status, 409);
    assert.equal(omitEpochFail.data.code, 'dispatch_epoch_mismatch');

    // Client-forged zeroMoveVerified over HTTP MUST return 409!
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idX,
        action: 'complete_local',
        moduleId: 'mod_x1',
        dispatchEpoch: 1,
        payload: { zeroMoveVerified: true, digestExported: false, digestPath: '' },
      })).status,
      409,
    );
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idX,
        action: 'fail_local',
        moduleId: 'mod_x1',
        dispatchEpoch: 1,
        reason: 'requeue_for_epoch2',
      })).status,
      200,
    );
    const d2 = await postA('/api/eda/pcb/gate/status', { identity: idX, action: 'dispatch_local', moduleId: 'mod_x1' });
    assert.equal(d2.status, 200);
    assert.equal(d2.data.actionResult.dispatchEpoch, 2);
    const realDigestX = '.eda-agent/digests/mod_x1.yaml';
    fs.mkdirSync(path.dirname(path.join(tmpWs, realDigestX)), { recursive: true });
    fs.writeFileSync(path.join(tmpWs, realDigestX), 'moduleId: mod_x1\nboardRevision: rev-2\ndispatchEpoch: 2\nplacedRefs: [U9, U10]\n', 'utf8');
    const staleEpochSubmit = await postA('/api/eda/pcb/gate/status', {
      identity: idX,
      action: 'submit_module_digest',
      moduleId: 'mod_x1',
      dispatchEpoch: 1,
      payload: { digestExported: true, digestPath: realDigestX, blockedExitPorts: 0 },
    });
    assert.equal(staleEpochSubmit.status, 409);
    assert.equal(staleEpochSubmit.data.code, 'dispatch_epoch_mismatch');

    // ------------------------------------------------------------------------
    // (3) V2-P0-03 + V2-P1-01: U99 failed draft bare lock -> 409; locked narrow
    //     box preview with wide box -> 409; ticketless narrow-box preview releases
    //     P2 slot (2nd preview != 409); geometry failed -> submit_module_digest 409
    // ------------------------------------------------------------------------
    const idZ = { workspacePath: tmpWs, projectUuid: 'proj-v2z', pcbUuid: 'pcb-v2z', boardRevision: 'rev-1' };
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idZ,
        action: 'mark_brief_ready',
        payload: { briefReady: true, blockingDriftCount: 0 },
      })).status,
      200,
    );
    assert.equal((await postA('/api/eda/pcb/gate/status', { identity: idZ, action: 'start_floorplan' })).status, 200);

    const u99Draft = await postA('/api/eda/pcb/floorplan/draft', {
      identity: idZ,
      scene: sceneZ,
      brief: {
        source: 'sch',
        project_name: 'V2-U99',
        modules: [
          { id: 'mod_bpf', name: 'BPF', role: 'rf', anchor_refs: ['U9', 'U10'], power_domains: [] },
          { id: 'mod_u99', name: 'Missing U99', role: 'mcu', anchor_refs: ['U99'], power_domains: [] },
        ],
        nets: [],
        decoupling_and_peripherals: [],
        pin_functions: [],
        uncertain_items: [],
      },
      moduleMap: { U9: 'mod_bpf', U10: 'mod_bpf', L2: 'mod_bpf' },
    });
    assert.equal(u99Draft.status, 200);
    assert.equal(u99Draft.data.lockable, false);
    const bareLockU99 = await postA('/api/eda/pcb/gate/status', {
      identity: idZ,
      action: 'lock_floorplan',
      workOrders: u99Draft.data.workOrders,
    });
    assert.equal(bareLockU99.status, 409);
    assert.equal(bareLockU99.data.code, 'unverified_work_orders');

    // V3 V2-P0-03 counterexample: Client MUST NOT self-certify failed U99 workOrders via public record_verified_workorders (403)!
    const selfCertifyU99 = await postA('/api/eda/pcb/gate/status', {
      identity: idZ,
      action: 'record_verified_workorders',
      workOrders: u99Draft.data.workOrders,
    });
    assert.equal(selfCertifyU99.status, 403, `Public record_verified_workorders MUST return 403: ${JSON.stringify(selfCertifyU99.data)}`);
    assert.equal(selfCertifyU99.data.ok, false);
    assert.equal(selfCertifyU99.data.code, 'forbidden_internal_action');
    const relockU99 = await postA('/api/eda/pcb/gate/status', {
      identity: idZ,
      action: 'lock_floorplan',
      workOrders: u99Draft.data.workOrders,
    });
    assert.equal(relockU99.status, 409);
    assert.equal(relockU99.data.code, 'unverified_work_orders');

    const smallBoxOrder = {
      moduleId: 'mod_bpf_small',
      archetype: 'hybrid_bank',
      refs: ['U9', 'U10', 'L2'],
      dnpRefs: [],
      regionBox: { minXMm: 10, minYMm: 10, maxXMm: 20, maxYMm: 20 },
      boundaryPorts: [
        { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
        { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
      ],
      subUnits: [],
      layoutGuidelines: [],
    };
    const wideBoxOrder = {
      ...smallBoxOrder,
      regionBox: { minXMm: 5, minYMm: 5, maxXMm: 115, maxYMm: 95 },
    };
    assert.equal(
      (await postA('/api/eda/pcb/workorder/reconcile', {
        identity: idZ,
        workOrders: [smallBoxOrder],
        boardRefs: ['U9', 'U10', 'L2'],
        boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 120, maxYMm: 100 },
      })).status,
      200,
    );
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idZ,
        action: 'lock_floorplan',
        workOrders: [smallBoxOrder],
      })).status,
      200,
    );

    activeScene = sceneZ;
    activeStamp = stampZ;
    // Preview attempting to replace locked small box with wide box -> MUST return 409!
    const wideReplace = await postA(
      '/api/eda/pcb/layout',
      {
        action: 'preview',
        session: 'sess-v2',
        identity: idZ,
        moduleId: 'mod_bpf_small',
        workOrder: wideBoxOrder,
      },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(wideReplace.status, 409);
    assert.equal(wideReplace.data.code, 'work_order_mismatch_locked');

    // Ticketless small-box preview #1 fails region_too_small and synchronously releases P2 slot
    const smallPrev1 = await postA(
      '/api/eda/pcb/layout',
      { action: 'preview', session: 'sess-v2', identity: idZ, moduleId: 'mod_bpf_small' },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(smallPrev1.status, 200);
    assert.equal(smallPrev1.data.ok, false);
    assert.equal(smallPrev1.data.ticket, null);
    assert.equal(smallPrev1.data.arrayDiagnostics?.failureCode, 'region_too_small');

    // Consecutive small-box preview #2 MUST NOT return 409!
    const smallPrev2 = await postA(
      '/api/eda/pcb/layout',
      { action: 'preview', session: 'sess-v2', identity: idZ, moduleId: 'mod_bpf_small' },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(smallPrev2.status, 200, `2nd narrow-box preview MUST NOT 409: ${JSON.stringify(smallPrev2.data)}`);
    assert.equal(smallPrev2.data.ok, false);
    assert.equal(smallPrev2.data.ticket, null);

    // geometry failed -> submit_module_digest MUST return 409 (module_not_awaiting_digest)!
    const dGeo = await postA('/api/eda/pcb/gate/status', { identity: idZ, action: 'dispatch_local', moduleId: 'mod_bpf_small' });
    assert.equal(dGeo.status, 200);
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idZ,
        action: 'fail_local',
        moduleId: 'mod_bpf_small',
        dispatchEpoch: dGeo.data.actionResult.dispatchEpoch,
        reason: 'geometry failed',
      })).status,
      200,
    );
    const realDigestZ = '.eda-agent/digests/mod_bpf_small.yaml';
    fs.writeFileSync(path.join(tmpWs, realDigestZ), 'moduleId: mod_bpf_small\nboardRevision: rev-1\n', 'utf8');
    const digestAfterGeoFail = await postA('/api/eda/pcb/gate/status', {
      identity: idZ,
      action: 'submit_module_digest',
      moduleId: 'mod_bpf_small',
      dispatchEpoch: dGeo.data.actionResult.dispatchEpoch,
      payload: { digestExported: true, digestPath: realDigestZ, blockedExitPorts: 0 },
    });
    assert.equal(digestAfterGeoFail.status, 409);
    assert.equal(digestAfterGeoFail.data.code, 'module_not_awaiting_digest');

    // ------------------------------------------------------------------------
    // (4) V2-P0-04: Valid array preview issues ticket -> reset to v2 ->
    //     old ticket confirm MUST return 409 & mock CLI receives strictly 0 apply!
    // ------------------------------------------------------------------------
    const idY = { workspacePath: tmpWs, projectUuid: 'proj-v2y', pcbUuid: 'pcb-v2y', boardRevision: 'rev-1' };
    const validOrderY = {
      ...wideBoxOrder,
      moduleId: 'mod_bpf_valid',
    };
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idY,
        action: 'mark_brief_ready',
        payload: { briefReady: true, blockingDriftCount: 0 },
      })).status,
      200,
    );
    assert.equal((await postA('/api/eda/pcb/gate/status', { identity: idY, action: 'start_floorplan' })).status, 200);
    assert.equal(
      (await postA('/api/eda/pcb/workorder/reconcile', {
        identity: idY,
        workOrders: [validOrderY],
        boardRefs: ['U9', 'U10', 'L2'],
        boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 120, maxYMm: 100 },
      })).status,
      200,
    );
    assert.equal(
      (await postA('/api/eda/pcb/gate/status', {
        identity: idY,
        action: 'lock_floorplan',
        workOrders: [validOrderY],
      })).status,
      200,
    );

    activeScene = sceneY;
    activeStamp = stampY;
    const validPrev = await postA(
      '/api/eda/pcb/layout',
      { action: 'preview', session: 'sess-v2', identity: idY, moduleId: 'mod_bpf_valid' },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(validPrev.status, 200, `valid preview failed: ${JSON.stringify(validPrev.data)}`);
    assert.equal(typeof validPrev.data.ticket, 'string');
    assert.ok(validPrev.data.ticket.length > 0);

    // Reset Board Y to rev-2 -> revokes old ticket immediately!
    const resetY = await postA('/api/eda/pcb/gate/status', {
      identity: { ...idY, boardRevision: 'rev-2' },
      action: 'reset',
    });
    assert.equal(resetY.status, 200);
    assert.equal(resetY.data.snapshot.boardRevision, 'rev-2');

    cliApplyCount = 0;
    const staleConfirm = await postA(
      '/api/eda/pcb/layout',
      { action: 'confirm', ticket: validPrev.data.ticket },
      { 'x-pinion-pcb': '1' },
    );
    assert.equal(staleConfirm.status, 409, `Stale ticket confirm after reset MUST return 409: ${JSON.stringify(staleConfirm.data)}`);
    assert.equal(cliApplyCount, 0, 'Mock CLI MUST receive strictly 0 apply calls for revoked ticket');

    // ------------------------------------------------------------------------
    // (5) V2-P1-02: /api/eda/pcb/handoff/save 7000-char pcb hard anchor maxChars=1
    //     -> 409 (blocks brief save); same-snapshot human confirm -> 200 & writes rag-pack.json
    // ------------------------------------------------------------------------
    const handoffBrief = {
      source: 'agent_contract',
      project_name: 'HandoffGateTest',
      modules: [{ id: 'mod_pwr', name: 'Power', role: 'power', anchor_refs: ['U1'], power_domains: ['3V3'] }],
      nets: [],
      decoupling_and_peripherals: [],
      pin_functions: [],
      uncertain_items: [],
    };
    const overflowCandidates = [
      {
        id: 'pcb-hard-7000',
        source: 'lesson',
        stage: 'pcb',
        score: 0.99,
        hard: true,
        text: 'H'.repeat(7000),
      },
    ];
    const handoffBlocked = await postA('/api/eda/pcb/handoff/save', {
      cwd: handoffDir,
      brief: handoffBrief,
      pcb_rag_candidates: overflowCandidates,
      pcb_rag_budget: { maxChars: 1, maxItems: 5, headSlots: 2, tailSlots: 2 },
    });
    assert.equal(handoffBlocked.status, 409);
    assert.equal(handoffBlocked.data.ok, false);
    assert.equal(handoffBlocked.data.needs_human_confirm, true);
    assert.equal(handoffBlocked.data.rag_pack?.gateAllowed, false);
    assert.ok(handoffBlocked.data.rag_pack?.droppedIds?.includes('pcb-hard-7000'));
    assert.equal(
      fs.existsSync(path.join(handoffDir, '.eda-agent', 'pcb-brief.yaml')),
      false,
      'Blocked handoff save MUST NOT write pcb-brief.yaml',
    );

    const confirmedSnapVer = handoffBlocked.data.rag_pack.snapshotVersion;
    const handoffConfirmed = await postA('/api/eda/pcb/handoff/save', {
      cwd: handoffDir,
      brief: handoffBrief,
      pcb_rag_candidates: overflowCandidates,
      pcb_rag_budget: { maxChars: 1, maxItems: 5, headSlots: 2, tailSlots: 2 },
      rag_human_confirmed: true,
      rag_confirmed_snapshot_version: confirmedSnapVer,
    });
    assert.equal(handoffConfirmed.status, 200, `Confirmed handoff save failed: ${JSON.stringify(handoffConfirmed.data)}`);
    assert.equal(handoffConfirmed.data.ok, true);
    assert.equal(handoffConfirmed.data.rag_pack?.gateAllowed, true);
    assert.equal(handoffConfirmed.data.rag_pack?.snapshotVersion, confirmedSnapVer);
    const ragPackDiskPath = path.join(handoffDir, '.eda-agent', 'pcb-handoff.rag-pack.json');
    assert.ok(fs.existsSync(ragPackDiskPath), 'Confirmed handoff MUST persist .eda-agent/pcb-handoff.rag-pack.json');
    const persistedRag = JSON.parse(fs.readFileSync(ragPackDiskPath, 'utf8'));
    assert.equal(persistedRag.snapshotVersion, confirmedSnapVer);

    // ------------------------------------------------------------------------
    // (7) V2-P2-03: Mixed invalid stage + valid stages -> 400 with invalid_stages
    // ------------------------------------------------------------------------
    const badStageMix = await postA('/api/knowledge/lessons/search', {
      query: 'LDO',
      stage: 'bad',
      stages: ['audit'],
    });
    assert.equal(badStageMix.status, 400);
    assert.equal(badStageMix.data.ok, false);
    assert.ok(badStageMix.data.invalid_stages?.includes('bad'));

    // ------------------------------------------------------------------------
    // (6) V2-P1-03: Multi-instance daemon A & B -> close A -> B still queries
    //     knowledge DB + Rust cleanly; 3 consecutive start/stop cycles leak 0 exit listeners!
    // ------------------------------------------------------------------------
    daemonB = await startDaemon({ workspaceDir: tmpWs, piAgentDir: tmpPi, autoOpenBrowser: false });
    await daemonA.close();
    daemonA = undefined;

    const bModSearch = await req(daemonB.port, 'POST', '/api/knowledge/modules/search', { query: 'LDO' });
    assert.equal(bModSearch.status, 200, `Daemon B module search failed after closing A: ${JSON.stringify(bModSearch.data)}`);
    assert.equal(bModSearch.data.ok, true);
    const bLessonSearch = await req(daemonB.port, 'POST', '/api/knowledge/lessons/search', { query: 'LDO', stage: 'audit' });
    assert.equal(bLessonSearch.status, 200);
    assert.equal(bLessonSearch.data.ok, true);
    const bRustStatus = await req(daemonB.port, 'GET', '/api/eda/pcb/rust-core/status');
    assert.equal(bRustStatus.status, 200);
    assert.equal(bRustStatus.data.available, true);
    const bMnaLive = await runMnaSimRust({
      mode: 'PDN_Z11',
      p1: 1e5,
      p2: 1e7,
      p3: 10,
      elements: [{ kind: 'R', id: 'R1', n1: 'VDD', n2: '0', ohm: 10 }],
      ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
    });
    assert.equal(bMnaLive.status, 'ok', 'Rust worker MUST stay healthy for Daemon B after closing Daemon A');

    await daemonB.close();
    daemonB = undefined;

    const exitCountBefore = process.listenerCount('exit');
    for (let i = 0; i < 3; i += 1) {
      const d = await startDaemon({ workspaceDir: tmpWs, piAgentDir: tmpPi, autoOpenBrowser: false });
      await d.close();
    }
    const exitCountAfter = process.listenerCount('exit');
    assert.ok(
      exitCountAfter <= exitCountBefore,
      `process exit listeners leaked across 3 start/stop cycles: before=${exitCountBefore}, after=${exitCountAfter}`,
    );
  } finally {
    if (daemonA) await daemonA.close();
    if (daemonB) await daemonB.close();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(tmpPi, { recursive: true, force: true });
    fs.rmSync(handoffDir, { recursive: true, force: true });
  }
});
