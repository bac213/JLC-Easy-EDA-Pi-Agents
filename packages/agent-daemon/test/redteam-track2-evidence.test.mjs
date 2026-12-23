import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from '../dist/tools/sqliteCompat.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { register } from 'tsx/esm/api';

const loader = register({ namespace: 'redteam-track2-evidence' });
test.after(() => loader.unregister());

const useSrc = (rel) => loader.import('../src/' + rel, import.meta.url);

const {
  SubcircuitStore,
  computeCanonicalModuleContentHash,
  getSubcircuitStore,
  normalizeModuleSourceType,
  resetSubcircuitStore,
} = await useSrc('tools/subcircuitStore.ts');
const {
  acquireWorkflowResources,
  clearServerElectricalEvidence,
  harvestPassedSubcircuits,
  recordServerElectricalEvidence,
  submitModuleArtifact,
  closeWorkflowResources,
} = await useSrc('tools/workflowService.ts');
const {
  packDualRag,
  evaluateRagPackGate,
  evaluatePcbHandoffRagGate,
} = await useSrc('tools/dualRagPacker.ts');
const {
  runElectricalVerify,
  verifyLcFilter,
  verifyBuckPowerStage,
  verifyCrystalOscillator,
  verifyEsdStubOvershoot,
  verifyLogicLevels,
  verifyLedSeries,
} = await useSrc('tools/electricalVerify.ts');
const {
  serializeMnaSimRequest,
  parseMnaSimResponseFrame,
  parseBusPlanResponseFrame,
  parseTuneBusResponseFrame,
  runMnaSimRust,
  findEdaCoreBinary,
  pingRustWorker,
  drainAndShutdownRustWorker,
  shutdownRustWorker,
} = await useSrc('pcb/rustCoreBridge.ts');
const {
  isDistilledRagPackAvailable,
  searchDesignSchemes,
  resetDistilledRagCache,
} = await useSrc('tools/distilledRagPack.ts');
const {
  NeuralModelRegistry,
  acquireNeuralModelsLease,
  registerNeuralExitHook,
  resolvePythonCandidates,
  shutdownNeuralModels,
  validateNeuralTensorMetadata,
} = await useSrc('ml/modelRegistry.ts');
const { OrtWorkerManager } = await useSrc('ml/ortWorkerManager.ts');
const { EdaBridge } = await useSrc('bridge/edaBridge.ts');
const { resetPartsMemoryService } = await useSrc('tools/partsMemoryService.ts');
const { LessonSkillStore, resetLessonSkillStore } = await useSrc('tools/lessonSkillStore.ts');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows WAL retry once
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

test.after(() => {
  shutdownRustWorker();
  closeWorkflowResources();
});

// ============================================================================
// 1. P0-01: No Unverified Signoff / Harvest (workflowService.ts)
// ============================================================================

test('P0-01: 2-component demo without UUID/electrical/LCSC evidence strictly stays candidate & receipt_verified=false', async () => {
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const fakePi = makeTmpDir('rt2-p001-pi-');
  const projDir = makeTmpDir('rt2-p001-proj-');
  process.env.PI_CODING_AGENT_DIR = fakePi;
  closeWorkflowResources();

  try {
    const modDir = path.join(projDir, '.eda-agent', 'modules', 'T-demo');
    fs.mkdirSync(modDir, { recursive: true });
    // Exact P0-01 reproduction fixture from audit report
    fs.writeFileSync(
      path.join(modDir, 'circuit.yaml'),
      [
        'task_id: T-demo',
        'module: "Demo Power Block"',
        'ports:',
        '  - name: VIN',
        '    dir: power',
        'components:',
        '  - ref: U1',
        '    part: "DEMO_IC"',
        '    lcsc: "C12345"',
        '    pkg: "SOT-23-5"',
        '  - ref: C1',
        '    value: "100nF"',
        '    lcsc: "C67890"',
        '    pkg: "0402"',
        'nets:',
        '  VIN: ["U1.1", "C1.1"]',
      ].join('\n'),
      'utf8',
    );

    // 1a. No options at all (no default auditVerdict=pass, no fake electrical/LCSC)
    const r0 = await harvestPassedSubcircuits(projDir, 'T-demo');
    assert.equal(r0.harvested.length, 1);
    assert.equal(r0.harvested[0].trust_level, 'candidate');
    assert.equal(r0.harvested[0].receipt_verified, false);
    assert.ok(r0.harvested[0].missingEvidence.includes('audit_verdict_pass'));
    assert.ok(r0.harvested[0].missingEvidence.includes('electrical_report_missing'));
    assert.ok(r0.harvested[0].missingEvidence.some((m) => m.includes('lcsc_live_unverified')));
    assert.ok(r0.harvested[0].missingEvidence.some((m) => m.includes('eda_device_uuid_missing')));

    // 1b. Attempting to forge receipt_verified=true via bare boolean overrides MUST fail!
    const rForge = await harvestPassedSubcircuits(projDir, 'T-demo', {
      auditVerdict: 'pass',
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
      },
    });
    assert.equal(rForge.harvested[0].trust_level, 'candidate');
    assert.equal(rForge.harvested[0].receipt_verified, false);

    // 1c. Page audit without task_id MUST NOT blindly traverse the whole project!
    const pageNoScope = await submitModuleArtifact(projDir, {
      role: 'audit',
      audit_scope: 'page',
      target_page: 'Power',
      verdict: 'pass',
      report_md: 'Page looks fine.',
      finalize: true,
    });
    assert.equal(pageNoScope.ok, true);
    assert.equal(pageNoScope.modules_harvested, undefined);
    assert.ok(pageNoScope.missing_evidence?.includes('audit_task_scope'));
    assert.ok(pageNoScope.harvest_warnings?.some((w) => w.includes('未绑定 task_id')));

    // 1c-2. V2-P0-01 (V3 counterexample): Client-forged assertions:[{verdict:'PASS'}] WITHOUT server reportId MUST stay candidate!
    const validYaml100nF = [
      'task_id: T-demo',
      'module: "Demo Power Block"',
      'ports:',
      '  - name: VIN',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: "DEMO_IC"',
      '    lcsc: "C12345"',
      '    eda_device_uuid: "uuid-demo-ic-001"',
      '    pkg: "SOT-23-5"',
      '  - ref: C1',
      '    value: "100nF"',
      '    lcsc: "C67890"',
      '    pkg: "0402"',
      'nets:',
      '  VIN: ["U1.1", "C1.1"]',
    ].join('\n');
    fs.writeFileSync(path.join(modDir, 'circuit.yaml'), validYaml100nF, 'utf8');
    const yamlHash100nF = crypto.createHash('sha256').update(validYaml100nF).digest('hex');

    const liveParts100nF = [
      {
        lcsc: 'C12345',
        verified: true,
        eda_device_uuid: 'uuid-demo-ic-001',
        source: 'lcsc_api',
        contentHash: yamlHash100nF,
        stock: 500,
        verifiedAt: Date.now(),
      },
      {
        lcsc: 'C67890',
        verified: true,
        source: 'lcsc_api',
        mpn: 'CL05B104KO5NNNC',
        contentHash: yamlHash100nF,
        stock: 12000,
        verifiedAt: Date.now(),
      },
    ];

    const rClientForged = await harvestPassedSubcircuits(projDir, 'T-demo', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: {
        projectDir: projDir,
        taskId: 'T-demo',
        contentHash: yamlHash100nF,
        overallVerdict: 'PASS',
        assertions: [{ verdict: 'PASS' }],
        missingEvidence: [],
        verifiedAt: Date.now(),
      },
      lcsc_verified_parts: liveParts100nF,
    });
    assert.equal(rClientForged.harvested.length, 1);
    assert.equal(rClientForged.harvested[0].trust_level, 'candidate');
    assert.equal(rClientForged.harvested[0].receipt_verified, false);
    assert.ok(rClientForged.harvested[0].missingEvidence.includes('electrical_report_id_missing'));

    // 1d. With valid UUID + server-recorded content-bound electrical PASS reportId + sourced live LCSC evidence => promotes to verified!
    const serverElecRec = recordServerElectricalEvidence({
      projectDir: projDir,
      taskId: 'T-demo',
      contentHash: yamlHash100nF,
      report: {
        ok: true,
        overallVerdict: 'PASS',
        tier1: [
          {
            template: 'pdn_impedance',
            target: 'VIN',
            tier: 'TIER1_ANALYTICAL',
            verdict: 'PASS',
            assertions: [{ id: 'vin_decoupling', metric: 'pdn_zmax', unit: 'ohm', verdict: 'PASS', detail: 'Zmax <= 20' }],
            missingEvidence: [],
            scopeLimitations: [],
          },
        ],
        missingEvidence: [],
        scopeLimitations: [],
      },
    });
    const rPass = await harvestPassedSubcircuits(projDir, 'T-demo', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: {
        reportId: serverElecRec.reportId,
        projectDir: projDir,
        taskId: 'T-demo',
        contentHash: yamlHash100nF,
        overallVerdict: 'PASS',
      },
      lcsc_verified_parts: liveParts100nF,
    });
    assert.equal(rPass.harvested.length, 1);
    assert.equal(rPass.harvested[0].trust_level, 'verified');
    assert.equal(rPass.harvested[0].receipt_verified, true);
  } finally {
    clearServerElectricalEvidence();
    closeWorkflowResources();
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    rmDirSafe(fakePi);
    rmDirSafe(projDir);
  }
});

// ============================================================================
// 2. P0-02 + P1-01 + P1-02: Trust Gate, Unified Hash, Receipt Cascade & Concurrency
// ============================================================================

test('P0-02 + P1-01 + P1-02: SubcircuitStore blocks unreceipted high-trust, unifies hash, cascades deletes & guards concurrent commits', () => {
  const dir = makeTmpDir('rt2-substore-');
  const dbPath = path.join(dir, 'subcircuits.db');
  const store = new SubcircuitStore({ dbPath, seedDefaults: false });
  const store2 = new SubcircuitStore({ dbPath, seedDefaults: false });

  try {
    const bp1 = {
      ports: [{ name: 'VIN', dir: 'power' }, { name: 'VOUT', dir: 'power' }],
      components: [
        { ref: 'U1', part: 'RT9013', lcsc: 'C47773', eda_device_uuid: 'u-rt9013', pkg: 'SOT-23-5', is_core: true },
        { ref: 'C1', value: '1uF', lcsc: 'C15849', pkg: '0402' },
      ],
      nets: { VIN: ['U1.1'], VOUT: ['U1.5', 'C1.1'] },
    };

    // P0-02: Generic upsert requesting verified/board_proven MUST stay candidate!
    const up = store.upsertModule({
      module_id: 'mod-p002',
      title: 'LDO 3V3',
      domain: 'power',
      summary: '5V to 3.3V LDO',
      input_rails: ['5V'],
      output_rails: ['3.3V'],
      interfaces: ['POWER'],
      blueprint: bp1,
      trust_level: 'board_proven',
      source_type: 'github_legacy_open',
    });
    assert.equal(up.module.trust_level, 'candidate');
    assert.equal(up.module.source_type, 'github_open_eda');
    assert.equal(up.module.content_hash.length, 64, 'unified content_hash must be full 64-hex SHA-256');
    assert.equal(normalizeModuleSourceType('github_legacy'), 'github_open_eda');

    // P0-02: Generic PATCH / promoteTrust cannot grant verified or board_proven
    const pEsc = store.patchModule('mod-p002', { trust_level: 'verified' });
    assert.equal(pEsc.trust_level, 'candidate');
    assert.equal(store.promoteTrust('mod-p002', 'verified'), false);
    assert.equal(store.promoteTrust('mod-p002', 'board_proven'), false);
    assert.equal(store.getModule('mod-p002').trust_level, 'candidate');

    // Promote to board_proven via atomic receipt: rejected without boardEvidence, succeeds WITH BOM-matched boardEvidence
    const baseReceipt = {
      moduleId: 'mod-p002',
      sourceContentHash: up.module.content_hash,
      verifierVersion: 'rt2-v4',
      checks: { yamlParsed: true, circuitValidated: true, electricalVerified: true, livePartsVerified: true, portsClosed: true },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    };
    const noBoardEv = store.commitVerifiedModule({ ...baseReceipt, targetTrust: 'board_proven' });
    assert.equal(noBoardEv.ok, false);
    assert.equal(noBoardEv.reason, 'missing_board_evidence');

    const bpOk = store.commitVerifiedModule({
      ...baseReceipt,
      targetTrust: 'board_proven',
      boardEvidenceContentHash: up.module.content_hash,
      checks: { ...baseReceipt.checks, boardEvidence: 'revA-board-bringup-passed-2026-12-19' },
    });
    assert.equal(bpOk.ok, true);
    assert.equal(bpOk.promoted, true);
    assert.equal(bpOk.trust_level, 'board_proven');
    assert.ok(store.getVerificationReceipt('mod-p002'));

    // P1-01: Empty PATCH MUST NOT mutate content_hash or trust_level!
    const emptyPatch = store.patchModule('mod-p002', {});
    assert.equal(emptyPatch.content_hash, up.module.content_hash);
    assert.equal(emptyPatch.trust_level, 'board_proven');
    assert.ok(store.getVerificationReceipt('mod-p002'));

    // P0-02 counterexample: board_proven BOM mutation passing trust_level='candidate' OR 'verified' MUST demote to candidate & wipe receipt!
    const bp2 = {
      ...bp1,
      components: [
        bp1.components[0],
        { ref: 'C1', value: '4.7uF', lcsc: 'C19666', pkg: '0603' },
      ],
    };
    const mutated = store.upsertModule({
      module_id: 'mod-p002',
      title: 'LDO 3V3',
      domain: 'power',
      summary: '5V to 3.3V LDO',
      input_rails: ['5V'],
      output_rails: ['3.3V'],
      interfaces: ['POWER'],
      blueprint: bp2,
      trust_level: 'verified',
    });
    assert.equal(mutated.module.trust_level, 'candidate');
    assert.notEqual(mutated.module.content_hash, up.module.content_hash);
    assert.equal(store.getVerificationReceipt('mod-p002'), null);

    // Re-verify mutated revision, then PATCH output_rails => MUST change hash (rails included!), demote to candidate, and clear receipt!
    const rev2Receipt = { ...baseReceipt, sourceContentHash: mutated.module.content_hash };
    assert.equal(store.commitVerifiedModule(rev2Receipt).ok, true);
    const railsPatched = store.patchModule('mod-p002', { output_rails: ['1.8V'], trust_level: 'verified' });
    assert.equal(railsPatched.trust_level, 'candidate');
    assert.notEqual(railsPatched.content_hash, mutated.module.content_hash);
    assert.equal(railsPatched.content_hash.length, 64);
    assert.equal(
      railsPatched.content_hash,
      computeCanonicalModuleContentHash({
        title: railsPatched.title,
        domain: railsPatched.domain,
        summary: railsPatched.summary,
        key_tradeoffs: railsPatched.key_tradeoffs,
        input_rails: railsPatched.input_rails,
        output_rails: railsPatched.output_rails,
        interfaces: railsPatched.interfaces,
        blueprint: railsPatched.blueprint,
      }),
    );
    assert.equal(store.getVerificationReceipt('mod-p002'), null);

    // P1-01: Delete & recreate with same ID + content => receipts cascaded, re-committing receipt actually promotes (NOT fake idempotent on candidate!)
    const rev3Receipt = { ...baseReceipt, sourceContentHash: railsPatched.content_hash };
    assert.equal(store.commitVerifiedModule(rev3Receipt).ok, true);
    assert.equal(store.deleteModule('mod-p002'), true);
    assert.equal(store.getVerificationReceipt('mod-p002'), null);

    const recreated = store.upsertModule({
      module_id: 'mod-p002',
      title: 'LDO 3V3',
      domain: 'power',
      summary: '5V to 3.3V LDO',
      input_rails: ['5V'],
      output_rails: ['1.8V'],
      interfaces: ['POWER'],
      blueprint: bp2,
    });
    assert.equal(recreated.module.trust_level, 'candidate');
    assert.equal(recreated.module.content_hash, railsPatched.content_hash);
    assert.equal(store.getVerificationReceipt('mod-p002'), null);

    const commitRecreated = store.commitVerifiedModule(rev3Receipt);
    assert.equal(commitRecreated.ok, true);
    assert.equal(commitRecreated.promoted, true);
    assert.equal(commitRecreated.idempotent, false);
    assert.equal(store.getModule('mod-p002').trust_level, 'verified');

    // P1-02: Two-connection stale commit guard inside BEGIN IMMEDIATE
    const conn1Snapshot = store.getModule('mod-p002');
    // Connection 2 mutates BOM in another connection
    const conn2Mut = store2.upsertModule({
      module_id: 'mod-p002',
      title: 'LDO 3V3 Rev3',
      domain: 'power',
      summary: '5V to 3.3V LDO updated on conn2',
      input_rails: ['5V'],
      output_rails: ['1.8V'],
      interfaces: ['POWER'],
      blueprint: bp1,
    });
    assert.equal(conn2Mut.module.trust_level, 'candidate');
    // Connection 1 tries to commit receipt for conn1Snapshot's old hash
    const staleCommit = store.commitVerifiedModule({
      ...baseReceipt,
      sourceContentHash: conn1Snapshot.content_hash,
    });
    assert.equal(staleCommit.ok, false);
    assert.equal(staleCommit.reason, 'content_hash_mismatch');
    assert.equal(store2.getModule('mod-p002').trust_level, 'candidate');
  } finally {
    store.close();
    store.close(); // idempotent close
    store2.close();
    rmDirSafe(dir);
  }
});

// ============================================================================
// 3. P0-07 + P1-16 + P1-20: Electrical Verifier (No Fake PASS, Buck, Xtal, ESD)
// ============================================================================

test('P0-07 + P1-16 + P1-20: electricalVerify rejects fake PASS, batch drop, negative Buck ripple, ESR=0 xtal, negative ESD L', async () => {
  // P0-07a: Batch checks MUST NOT silently drop items missing `template` (1:1 alignment!)
  const batchRes = await runElectricalVerify({
    checks: [
      {
        template: 'rc_filter',
        params: {
          target: 'RC_OK',
          resistorOhm: { min: 99, nom: 100, max: 101 },
          effectiveCapF: { min: 0.9e-9, nom: 1e-9, max: 1.1e-9 },
          targetCutoffHz: { min: 1.2e6, max: 2.0e6 },
        },
      },
      {},
    ],
  });
  assert.equal(batchRes.tier1.length, 2, 'batch output MUST keep 1:1 alignment with checks[]');
  assert.equal(batchRes.tier1[0].verdict, 'PASS');
  assert.equal(batchRes.tier1[1].verdict, 'FAIL');
  assert.equal(batchRes.overallVerdict, 'FAIL');
  assert.ok(batchRes.validationErrors?.some((e) => e.includes('checks[1].template')));

  // P0-07b: LC filter without design target specs MUST return UNKNOWN (never PASS)
  const lcNoSpec = verifyLcFilter({
    target: 'LC_MEAS_ONLY',
    inductanceH: 1e-5,
    capacitanceF: 1e-6,
    loadResistanceOhm: 2.0,
  });
  assert.equal(lcNoSpec.verdict, 'UNKNOWN');
  assert.ok(lcNoSpec.missingEvidence.length > 0);

  // P0-07c: 10-ohm PDN MNA without target spec & with missingEvidence MUST return UNKNOWN (NEVER PASS!)
  const pdnNoSpec = await runElectricalVerify({
    mna: {
      mode: 'PDN_Z11',
      p1: 1e4,
      p2: 1e7,
      p3: 20,
      elements: [{ kind: 'R', id: 'R1', n1: 'VDD', n2: '0', ohm: 10 }],
      ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
      missingEvidence: ['mlccDcBiasCurve'],
    },
  });
  assert.equal(pdnNoSpec.overallVerdict, 'UNKNOWN', 'MNA without spec must NEVER return PASS');
  if (pdnNoSpec.tier2Mna?.ok) {
    assert.equal(pdnNoSpec.tier2Evaluation?.measurementStatus, 'MEASURED_ONLY');
    assert.equal(pdnNoSpec.tier2Evaluation?.verdict, 'UNKNOWN');
  }

  // Even WITH spec, missingEvidence=['mlccDcBiasCurve'] MUST prevent PASS -> UNKNOWN!
  const pdnWithMissing = await runElectricalVerify({
    mna: {
      mode: 'PDN_Z11',
      p1: 1e4,
      p2: 1e7,
      p3: 10,
      elements: [{ kind: 'R', id: 'R1', n1: 'VDD', n2: '0', ohm: 10 }],
      ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
      missingEvidence: ['mlccDcBiasCurve'],
    },
    mnaSpecs: { pdnZ11: { maxImpedanceOhm: 20 } },
  });
  assert.equal(pdnWithMissing.overallVerdict, 'UNKNOWN');

  // WITH valid spec and zero missingEvidence on real compiled Rust binary => PASS!
  if (findEdaCoreBinary()) {
    const pdnRealPass = await runElectricalVerify({
      mna: {
        mode: 'PDN_Z11',
        p1: 1e4,
        p2: 1e7,
        p3: 10,
        elements: [{ kind: 'R', id: 'R1', n1: 'VDD', n2: '0', ohm: 10 }],
        ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
      },
      mnaSpecs: { pdnZ11: { maxImpedanceOhm: 20 } },
    });
    assert.equal(pdnRealPass.tier2Mna?.ok, true);
    assert.equal(pdnRealPass.overallVerdict, 'PASS');
  }

  // P1-16: Exact Buck 3.3V -> 5.0V infeasible operating point MUST FAIL (NEVER -8.5mV PASS!)
  const buckInfeasible = verifyBuckPowerStage({
    target: 'BUCK_3V3_TO_5V_BUG',
    vrefV: { min: 1.0, nom: 1.0, max: 1.0 },
    rTopOhm: { min: 4000, nom: 4000, max: 4000 },
    rBotOhm: { min: 1000, nom: 1000, max: 1000 },
    vinV: { min: 3.3, nom: 3.3, max: 3.3 },
    targetVoutV: { min: 4.9, max: 5.1 },
    inductanceH: { min: 10e-6, nom: 10e-6, max: 10e-6 },
    fswHz: { min: 500e3, nom: 500e3, max: 500e3 },
    ioutMaxA: 1.0,
    inductorIsatA: 3.0,
    coutEffectiveF: { min: 10e-6, nom: 10e-6, max: 10e-6 },
    maxRippleVpp: 0.05,
  });
  assert.equal(buckInfeasible.verdict, 'FAIL');
  assert.equal(buckInfeasible.assertions.find((a) => a.id === 'buck.vin_headroom')?.verdict, 'FAIL');
  assert.equal(buckInfeasible.assertions.find((a) => a.id === 'buck.output_ripple')?.verdict, 'FAIL');

  // P1-20a: Crystal ESR=0, R_ext=0 MUST FAIL (no gmcrit=0 / Infinity PASS!)
  const xtalZeroEsr = verifyCrystalOscillator({
    target: 'XTAL_ZERO_ESR',
    freqHz: 8e6,
    clSpecPf: 10,
    cl1Pf: 12,
    cl2Pf: 12,
    cStrayPf: { min: 4, max: 4 },
    c0Pf: 7,
    esrMaxOhm: 0,
    rExtOhm: 0,
    gmAV: 25e-3,
  });
  assert.equal(xtalZeroEsr.verdict, 'FAIL');
  assert.ok(xtalZeroEsr.validationErrors?.some((e) => e.includes('esrMaxOhm + rExtOhm')));

  // P1-20b: ESD stub negative parasitic inductance MUST FAIL (never subtract from overshoot to PASS!)
  const esdNegL = verifyEsdStubOvershoot({
    target: 'ESD_NEG_L',
    vbrTvsV: 6.0,
    rDynTvsOhm: 0.3,
    iEsdPeakA: 30,
    diDtAs: 4e10,
    lStubNh: -0.5,
    lGndNh: 0.25,
    protectedIcAbsMaxV: 25,
  });
  assert.equal(esdNegL.verdict, 'FAIL');
  assert.ok(esdNegL.validationErrors?.some((e) => e.includes('lStubNh')));

  // P1-20c: Missing required inputs in logic_levels / led_series return UNKNOWN (not NaN -> FAIL)
  const logicMissing = verifyLogicLevels({ target: 'LOGIC_MISS', vohMinV: 2.4 });
  assert.equal(logicMissing.verdict, 'UNKNOWN');
  assert.ok(logicMissing.missingEvidence.length >= 4);

  const ledMissing = verifyLedSeries({ target: 'LED_MISS', vsV: { min: 4.8, max: 5.2 } });
  assert.equal(ledMissing.verdict, 'UNKNOWN');
  assert.ok(ledMissing.missingEvidence.length >= 3);
});

// ============================================================================
// 4. P1-17 + P1-18 + P2-05 + Track-1 Alignment: rustCoreBridge.ts
// ============================================================================

test('P1-17 + P1-18 + P2-05: rustCoreBridge validates MNA elements/frames, 0-probe TRAN, EVIDENCE/WARN, and u64 BUS_PLAN/TUNE_BUS', async () => {
  // P1-17a: C with esrOhm/eslH preserves empty vInit column; CCCS/CCVS/K serialize cleanly
  const ser = serializeMnaSimRequest({
    mode: 'PDN_Z11',
    p1: 1e3,
    p2: 1e6,
    p3: 5,
    elements: [
      { kind: 'C', id: 'C1', n1: 'VDD', n2: '0', farad: 1e-6, esrOhm: 0.02, eslH: 5e-10 },
      { kind: 'L', id: 'L1', n1: 'n1', n2: '0', henry: 1e-6 },
      { kind: 'L', id: 'L2', n1: 'n2', n2: '0', henry: 2e-6 },
      { kind: 'K', id: 'K1', l1Id: 'L1', l2Id: 'L2', couplingK: 0.5 },
      { kind: 'CCCS', id: 'F1', outP: 'VDD', outN: '0', ctrlElemId: 'L1', gain: 2.0 },
      { kind: 'CCVS', id: 'H1', outP: 'n3', outN: '0', ctrlElemId: 'L2', rmOhm: 10 },
    ],
    ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
  });
  assert.equal(ser.ok, true);
  assert.ok(ser.lines.includes('C\tC1\tVDD\t0\t0.000001\t\t0.02\t5e-10') || ser.lines.includes('C\tC1\tVDD\t0\t1e-6\t\t0.02\t5e-10'));
  assert.ok(ser.lines.includes('K\tK1\tL1\tL2\t0.5'));
  assert.ok(ser.lines.includes('CCCS\tF1\tVDD\t0\tL1\t2'));
  assert.ok(ser.lines.includes('CCVS\tH1\tn3\t0\tL2\t10'));

  // P1-17b: Unknown element kind OR unsupported field MUST return unsupported (never silently shrink!)
  const badKind = await runMnaSimRust({
    mode: 'PDN_Z11',
    p1: 1e3,
    p2: 1e6,
    p3: 5,
    elements: [{ kind: 'MOSFET', id: 'M1', d: 'VDD', g: 'G', s: '0' }],
    ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
  });
  assert.equal(badKind.ok, false);
  assert.equal(badKind.status, 'unsupported');
  assert.match(badKind.error, /Unsupported MNA element kind/);
  assert.match(badKind.error, /valid kinds:.*R.*C.*L/);

  const badProp = await runMnaSimRust({
    mode: 'TRAN',
    p1: 1e-6,
    p2: 1e-5,
    p3: 1,
    elements: [{ kind: 'V', id: 'V1', nPos: 'in', nNeg: '0', dcV: 5, pulse: [0, 5, 0, 1e-9] }],
  });
  assert.equal(badProp.ok, false);
  assert.equal(badProp.status, 'unsupported');
  assert.match(badProp.error, /Unsupported field "pulse"/);
  assert.match(badProp.error, /allowed fields for V:.*dcV/);

  // P1-18 / Track-1 P1-16: Synthetic bad frames MUST be rejected!
  const unknownMode = parseMnaSimResponseFrame('TRAN', ['OK_MNA_SIM FUTURE 2 3']);
  assert.equal(unknownMode.ok, false);
  assert.match(unknownMode.error, /unknown response mode/);

  const mismatchMode = parseMnaSimResponseFrame('TRAN', ['OK_MNA_SIM SPARAM2 17 1 2 3 4 5 6 7 8', 'SPT 1 2']);
  assert.equal(mismatchMode.ok, false);
  assert.match(mismatchMode.error, /mode mismatch/);

  const nanZpt = parseMnaSimResponseFrame('PDN_Z11', ['OK_MNA_SIM PDN_Z11 1 10 1000 0 0 5', 'ZPT ?? 10 0']);
  assert.equal(nanZpt.ok, false);
  assert.match(nanZpt.error, /line 2/);

  const nonMonoWpt = parseMnaSimResponseFrame(
    'TRAN',
    ['OK_MNA_SIM TRAN 2 10', 'WPT 0.01', 'WPT 0.01'],
    { expectedProbeCount: 0 },
  );
  assert.equal(nonMonoWpt.ok, false);
  assert.match(nonMonoWpt.error, /strictly increasing/);

  // Track-1 P0-04 + P1-18 alignment: STAT with NaN last 4 cols + EVIDENCE + WARN accepted cleanly!
  const statNanFrame = parseMnaSimResponseFrame(
    'TRAN',
    [
      'OK_MNA_SIM TRAN 2 12',
      'STAT\tVout\tNaN\tNaN\tNaN\tNaN',
      'WPT 0 0',
      'WPT 1e-6 1.5',
      'EVIDENCE capacitorEsrEsl',
      'WARN tran_steady_state_target_unavailable: no DC target',
    ],
    { expectedProbeCount: 1, callerMissingEvidence: ['mlccDcBiasCurve'] },
  );
  assert.equal(statNanFrame.ok, true);
  assert.deepEqual(statNanFrame.missingEvidence, ['mlccDcBiasCurve', 'capacitorEsrEsl']);
  assert.ok(statNanFrame.warnings?.some((w) => w.includes('tran_steady_state_target_unavailable')));
  assert.ok(statNanFrame.undefinedMetrics?.length >= 4);

  // Live Track-1 compiled eda-core-cli.exe tests (0-probe TRAN + ideal C EVIDENCE + flat SPARAM2 NaN edges)
  if (findEdaCoreBinary()) {
    const zeroProbeTran = await runMnaSimRust({
      mode: 'TRAN',
      p1: 1e-6,
      p2: 2e-6,
      p3: 1,
      elements: [{ kind: 'R', id: 'R1', n1: 'n1', n2: '0', ohm: 10 }],
    });
    assert.equal(zeroProbeTran.ok, true, `0-probe TRAN failed: ${zeroProbeTran.error}`);
    assert.equal(zeroProbeTran.tran.waveforms.length, zeroProbeTran.tran.nSamples);
    assert.ok(zeroProbeTran.tran.waveforms.length >= 2);
    assert.deepEqual(zeroProbeTran.tran.waveforms[0].values, []);
    assert.ok(zeroProbeTran.warnings?.some((w) => w.includes('tran_no_probe_nodes')));

    const idealCapPdn = await runMnaSimRust({
      mode: 'PDN_Z11',
      p1: 1e4,
      p2: 1e7,
      p3: 10,
      elements: [{ kind: 'C', id: 'C1', n1: 'VDD', n2: '0', farad: 1e-6 }],
      ports: [{ idx: 1, nPos: 'VDD', nNeg: '0', z0Ohm: 50 }],
    });
    assert.equal(idealCapPdn.ok, true, `idealCapPdn failed: ${idealCapPdn.error}`);
    assert.ok(
      idealCapPdn.missingEvidence.includes('capacitorEsrEsl'),
      `expected Rust EVIDENCE capacitorEsrEsl, got: ${JSON.stringify(idealCapPdn.missingEvidence)}`,
    );

    const flatSparam = await runMnaSimRust({
      mode: 'SPARAM2',
      p1: 1e3,
      p2: 1e5,
      p3: 5,
      elements: [{ kind: 'R', id: 'R1', n1: 'in', n2: 'out', ohm: 25 }],
      ports: [
        { idx: 1, nPos: 'in', nNeg: '0', z0Ohm: 25 },
        { idx: 2, nPos: 'out', nNeg: '0', z0Ohm: 100 },
      ],
    });
    assert.equal(flatSparam.ok, true, `flat SPARAM2 failed: ${flatSparam.error}`);
    assert.equal(flatSparam.sparam2.points.length, 5);
  }

  // P2-05: BUS_PLAN wide u64 mask preserved & corrupted frames rejected
  const wideMask = ((1n << 60n) | 3n).toString(10);
  const okBus = parseBusPlanResponseFrame([
    'OK_BUS_PLAN 1 0 0 0 0 100 1 1 1',
    `LANE_PLAN\tL1\t1\t${wideMask}\t1\t0`,
    'RUN\tL1\t0\t0\t1000\t0\t1',
    `PLAN_MASK\tL1\t0\t1000\t${wideMask}\t50`,
  ]);
  assert.equal(okBus.lanes[0].allowedLayerMaskU64, wideMask);
  assert.equal(okBus.planMasks[0].allowedMaskU64, wideMask);

  assert.throws(
    () =>
      parseBusPlanResponseFrame([
        'OK_BUS_PLAN 1 0 0 0 0 100 1 1 1',
        'LANE_PLAN\tL1\t1\t3\t2\t0',
        'RUN\tL_ORPHAN\t0\t0\t1000\t0\t1',
      ]),
    /orphan RUN/,
  );

  assert.throws(
    () =>
      parseTuneBusResponseFrame([
        'OK_TUNE_BUS 1 100000 1000 0 500',
        'LANE_OUT\tL1\t99900\t100100\t2\t3\t0',
        'POS_PT\tL1\t0\t0',
      ]),
    /POS_PT count mismatch/,
  );
});

// ============================================================================
// 5. P1-05 + P2-04: Standalone Release Scripts & Asset Cache Invalidation
// ============================================================================

test('P1-05 + P2-04: release scripts cover all manifest models (incl. macro) and caches invalidate on file repair/tamper', async () => {
  // P1-05a: Verify bundle-release.mjs parses manifest.json & checks SHA-256 (not hardcoded ['sch','micro'])
  const bundleSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'bundle-release.mjs'), 'utf8');
  assert.ok(!bundleSrc.includes("for (const sub of ['sch', 'micro'])"), 'hardcoded [sch,micro] loop must be removed');
  assert.ok(bundleSrc.includes('manifest.models') && bundleSrc.includes('sha256'));
  const launchSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'launch-release.mjs'), 'utf8');
  assert.ok(launchSrc.includes('EDA_NEURAL_MODEL_DIR') && launchSrc.includes('EDA_DISTILLED_RAG_PACK_PATH'));

  // P1-05b + P2-04a: Distilled RAG pack resolves runtime pi-home first AND reloads immediately after in-place repair!
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  const prevPackEnv = process.env.EDA_DISTILLED_RAG_PACK_PATH;
  const tmpPi = makeTmpDir('rt2-distilled-pi-');
  const subDir = path.join(tmpPi, 'subcircuits');
  fs.mkdirSync(subDir, { recursive: true });
  const packFile = path.join(subDir, 'distilled-rag-pack.json');

  delete process.env.EDA_DISTILLED_RAG_PACK_PATH;
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  resetDistilledRagCache();

  try {
    // Write corrupt pack first => unavailable
    fs.writeFileSync(packFile, '{CORRUPT JSON', 'utf8');
    assert.equal(isDistilledRagPackAvailable(), false);

    // Repair pack in-place WITHOUT calling resetDistilledRagCache() => MUST detect fingerprint change & load!
    const validPack = {
      meta: { schema_version: '4.0.0', generated_at: '2026-12-19', sanitization: { verified_zero_competitor: true, competitor_hits: 0, local_path_hits: 0 }, stats: { scheme_count: 1, submodule_count: 1 } },
      schemes: [
        {
          id: 'scheme-standalone-rt2',
          title: 'Standalone Pi-Home Buck Regulator',
          domain: 'power',
          l2_category: 'buck_converter',
          family: 'dcdc',
          fine_topology: 'sync_buck',
          core_ic_role: 'MP2315 3A buck',
          power_rails_and_strategy: '12V->5V',
          protection_and_filtering: 'TVS + LC',
          key_peripheral_bom_pattern: '10uH + 22uF',
          summary_zh: '独立发布验证用降压方案',
          summary_en: 'Standalone release verification buck scheme',
          applicable_scenarios: 'release check',
          key_ics: ['MP2315'],
          key_nets: ['VIN', 'VOUT'],
          engineering_grade: 'A',
          scores: { composite: 4.5, engineering_grade: 'A', pcb_tier: 'masterpiece' },
          tags: ['standalone-rt2-canary'],
        },
      ],
      submodules: [],
    };
    // Ensure distinct mtime/size
    fs.writeFileSync(packFile, JSON.stringify(validPack, null, 2), 'utf8');
    assert.equal(isDistilledRagPackAvailable(), true, 'repaired pack in pi-home must reload automatically');
    const hit = searchDesignSchemes('standalone-rt2-canary', { limit: 3 });
    assert.equal(hit.available, true);
    assert.equal(hit.hits[0]?.id, 'scheme-standalone-rt2');
  } finally {
    resetDistilledRagCache();
    if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPi;
    if (prevPackEnv === undefined) delete process.env.EDA_DISTILLED_RAG_PACK_PATH;
    else process.env.EDA_DISTILLED_RAG_PACK_PATH = prevPackEnv;
    rmDirSafe(tmpPi);
  }

  // P2-04b: ModelRegistry.verifyModel & OrtWorkerManager re-verify when ONNX file changes in-place!
  const modelDir = makeTmpDir('rt2-model-cache-');
  try {
    const onnxPath = path.join(modelDir, 'dummy.onnx');
    const goodBytes = Buffer.from('GOOD_MODEL_BYTES_V1');
    fs.writeFileSync(onnxPath, goodBytes);
    const goodSha = crypto.createHash('sha256').update(goodBytes).digest('hex');
    const manifestPath = path.join(modelDir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 'eda-pi.neural-models.v1',
        models: [
          {
            id: 'macro',
            roster_name: 'Macro',
            family: 'boardflow_hg',
            version: 'test',
            path: 'dummy.onnx',
            bytes: goodBytes.length,
            sha256: goodSha,
          },
        ],
      }),
    );

    const reg = new NeuralModelRegistry({ manifestPath, disabled: true });
    assert.equal((await reg.verifyModel('macro')).ok, true);
    assert.equal(reg.status().models[0].shaVerified, true);

    // Replace file in-place with tampered payload (different size -> different fingerprint)
    fs.writeFileSync(onnxPath, Buffer.from('TAMPERED_MODEL_PAYLOAD_LONGER'));
    assert.equal((await reg.verifyModel('macro')).ok, false, 'in-place tamper MUST invalidate verifyModel cache');
    assert.equal(reg.status().models[0].shaVerified, false);

    // OrtWorkerManager also re-verifies SHA-256 on in-place file replacement
    const mgr = new OrtWorkerManager({ pythonBin: 'nonexistent-py' });
    mgr.registerModel({ id: 'macro', family: 'boardflow_hg', onnxPath, expectedSha256: goodSha });
    const badRes = await mgr.infer('macro', []);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, 'SHA256_MISMATCH');
  } finally {
    rmDirSafe(modelDir);
  }
});

// ============================================================================
// 6. P1-14 + P2-01: DualRagPacker Overhead, Snapshot Completeness, Conflicts & Workflow Gate
// ============================================================================

test('P1-14 + P2-01: DualRagPacker counts render overhead, hashes full body/drops, flags conflicts, and gates audit signoff', async () => {
  // P2-01a: Exact rendering overhead (4-char body + wrapper = 40 chars > maxChars=30 -> dropped, NEVER overflows!)
  const tiny = packDualRag(
    [{ id: 'a1', source: 'lesson', stage: 'audit', score: 1, hard: true, text: 'ABCD' }],
    { maxItems: 4, maxChars: 30, headSlots: 2, tailSlots: 2 },
  );
  assert.equal(tiny.head.length, 0);
  assert.equal(tiny.needsHumanConfirm, true);
  assert.equal(tiny.dropped[0]?.reason, 'hard_anchor_char_budget_overflow');
  assert.ok(tiny.renderedText.length <= 30);

  // P2-01b: Equal-length body change without evidenceHash changes snapshotVersion!
  const pA = packDualRag(
    [{ id: 'a1', source: 'lesson', stage: 'audit', score: 1, hard: true, text: 'AAAA' }],
    { maxItems: 4, maxChars: 200, headSlots: 2, tailSlots: 2 },
  );
  const pB = packDualRag(
    [{ id: 'a1', source: 'lesson', stage: 'audit', score: 1, hard: true, text: 'BBBB' }],
    { maxItems: 4, maxChars: 200, headSlots: 2, tailSlots: 2 },
  );
  assert.notEqual(pA.snapshotVersion, pB.snapshotVersion);
  assert.equal(pA.totalChars, pA.renderedText.length);

  // P2-01c: Adding an overflowing blocker changes snapshotVersion!
  const pNoDrop = packDualRag(
    [{ id: 'b1', source: 'lesson', stage: 'audit', score: 1, hard: true, text: 'Blocker 1' }],
    { maxItems: 4, maxChars: 200, headSlots: 1, tailSlots: 0 },
  );
  const pWithDrop = packDualRag(
    [
      { id: 'b1', source: 'lesson', stage: 'audit', score: 1, hard: true, text: 'Blocker 1' },
      { id: 'b2', source: 'lesson', stage: 'audit', score: 0.9, hard: true, text: 'Blocker 2' },
    ],
    { maxItems: 4, maxChars: 200, headSlots: 1, tailSlots: 0 },
  );
  assert.notEqual(pNoDrop.snapshotVersion, pWithDrop.snapshotVersion);
  assert.equal(evaluateRagPackGate(pWithDrop).allowed, false);
  assert.equal(
    evaluateRagPackGate(pWithDrop, { humanConfirmed: true, confirmedSnapshotVersion: pWithDrop.snapshotVersion }).allowed,
    true,
  );

  // P2-01d: Same (stage, id) with conflicting text flags conflicts[] + needsHumanConfirm=true!
  const conflictPack = packDualRag(
    [
      { id: 'dup-1', source: 'lesson', stage: 'audit', score: 0.9, hard: true, text: 'Rule version A' },
      { id: 'dup-1', source: 'lesson', stage: 'audit', score: 0.8, hard: true, text: 'Rule version B' },
    ],
    { maxItems: 4, maxChars: 500, headSlots: 2, tailSlots: 2 },
  );
  assert.equal(conflictPack.conflicts.length, 1);
  assert.equal(conflictPack.needsHumanConfirm, true);
  assert.ok(conflictPack.warnings.length > 0);

  // P1-14: Audit workflow blocks verified harvest when Dual-RAG pack needs human confirmation, unlocks on exact snapshot confirm!
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  const fakePi = makeTmpDir('rt2-p114-pi-');
  const projDir = makeTmpDir('rt2-p114-proj-');
  process.env.PI_CODING_AGENT_DIR = fakePi;
  closeWorkflowResources();

  try {
    const modDir = path.join(projDir, '.eda-agent', 'modules', 'T-rag');
    fs.mkdirSync(modDir, { recursive: true });
    const ragYaml = [
      'task_id: T-rag',
      'module: "RAG Gated LDO"',
      'ports:',
      '  - name: VIN',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: "RT9013"',
      '    lcsc: "C47773"',
      '    eda_device_uuid: "uuid-rt9013"',
      '    pkg: "SOT-23-5"',
      '  - ref: C1',
      '    value: "1uF"',
      '    lcsc: "C15849"',
      '    pkg: "0402"',
      'nets:',
      '  VIN: ["U1.1", "C1.1"]',
    ].join('\n');
    fs.writeFileSync(path.join(modDir, 'circuit.yaml'), ragYaml, 'utf8');
    const ragYamlHash = crypto.createHash('sha256').update(ragYaml).digest('hex');

    const ragElecRec = recordServerElectricalEvidence({
      projectDir: projDir,
      taskId: 'T-rag',
      contentHash: ragYamlHash,
      report: {
        ok: true,
        overallVerdict: 'PASS',
        tier1: [
          {
            template: 'ldo_thermal',
            target: 'U1',
            tier: 'TIER1_ANALYTICAL',
            verdict: 'PASS',
            assertions: [{ id: 'ldo_margin', metric: 'dropout', unit: 'V', verdict: 'PASS', detail: 'ok' }],
            missingEvidence: [],
            scopeLimitations: [],
          },
        ],
        missingEvidence: [],
        scopeLimitations: [],
      },
    });
    const evidenceArgs = {
      role: 'audit',
      audit_scope: 'page',
      task_id: 'T-rag',
      verdict: 'pass',
      report_md: 'Audit passed.',
      audit_rag_pack: pWithDrop,
      electrical_report: {
        reportId: ragElecRec.reportId,
        projectDir: projDir,
        taskId: 'T-rag',
        contentHash: ragYamlHash,
        overallVerdict: 'PASS',
      },
      lcsc_verified_parts: [
        {
          lcsc: 'C47773',
          verified: true,
          eda_device_uuid: 'uuid-rt9013',
          source: 'lcsc_api',
          contentHash: ragYamlHash,
          stock: 100,
          verifiedAt: Date.now(),
        },
        {
          lcsc: 'C15849',
          verified: true,
          source: 'lcsc_api',
          mpn: 'CL05A105KA5NQNC',
          contentHash: ragYamlHash,
          stock: 5000,
          verifiedAt: Date.now(),
        },
      ],
    };

    const blocked = await submitModuleArtifact(projDir, evidenceArgs);
    assert.equal(blocked.needs_human_confirm, true);
    assert.equal(blocked.rag_pack.gateAllowed, false);
    assert.equal(blocked.modules_harvested[0].trust_level, 'candidate');
    assert.equal(blocked.modules_harvested[0].receipt_verified, false);
    assert.ok(fs.existsSync(blocked.rag_pack.packPath), 'RAG pack snapshot must be persisted');

    const confirmed = await submitModuleArtifact(projDir, {
      ...evidenceArgs,
      rag_human_confirmed: true,
      rag_confirmed_snapshot_version: pWithDrop.snapshotVersion,
    });
    assert.equal(confirmed.needs_human_confirm, undefined);
    assert.equal(confirmed.rag_pack.gateAllowed, true);
    assert.equal(confirmed.modules_harvested[0].trust_level, 'verified');
    assert.equal(confirmed.modules_harvested[0].receipt_verified, true);
  } finally {
    closeWorkflowResources();
    if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPi;
    rmDirSafe(fakePi);
    rmDirSafe(projDir);
  }
});

// ============================================================================
// 7. P1-19: EdaBridge.close() actively closes /ws/eext sockets & terminates hung peers
// ============================================================================

test('P1-19: EdaBridge.close() closes active /ws/eext connections within graceMs and rejects pending RPCs', async () => {
  const srv = http.createServer();
  const wss = new WebSocketServer({ server: srv, path: '/ws/eext' });
  const bridge = new EdaBridge(() => {}, () => {}, { mode: 'ws' });

  wss.on('connection', (ws) => {
    bridge.attachSocket(ws, 'http://127.0.0.1:49630/');
  });

  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;

  const client = new WebSocket(`ws://127.0.0.1:${port}/ws/eext`);
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  // Wait briefly for server attach
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(bridge.getActiveSocketCount(), 1);

  const pendingRpc = bridge.callEda('sch.getNetlist', [], 10_000);
  const pendingRejection = assert.rejects(pendingRpc, /EdaBridge closed/);
  const t0 = Date.now();
  await bridge.close({ graceMs: 80 });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 500, `bridge.close() hung too long: ${elapsed}ms`);
  assert.equal(bridge.getActiveSocketCount(), 0);
  await pendingRejection;

  // Idempotent second close
  await bridge.close();

  try { client.terminate(); } catch { /* ignore */ }
  await new Promise((resolve) => wss.close(() => resolve()));
  await new Promise((resolve) => srv.close(() => resolve()));
});

// ============================================================================
// 8. V2-P0-01: Unbound Claim Rejection, 100nF->10nF Cross-Module Replay Block & board_proven Hash Binding
// ============================================================================

test('V2-P0-01: bare PASS claims, cross-module 100nF->10nF replay, and board_proven without boardEvidenceContentHash are strictly rejected', async () => {
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  const fakePi = makeTmpDir('rt2-v2p001-pi-');
  const projDir = makeTmpDir('rt2-v2p001-proj-');
  process.env.PI_CODING_AGENT_DIR = fakePi;
  closeWorkflowResources({ force: true });
  clearServerElectricalEvidence();

  try {
    const modDir = path.join(projDir, '.eda-agent', 'modules', 'T-demo');
    fs.mkdirSync(modDir, { recursive: true });
    const yaml100nF = [
      'task_id: T-demo',
      'module: "Demo Power Block"',
      'ports:',
      '  - name: VIN',
      '    dir: power',
      'components:',
      '  - ref: U1',
      '    part: "DEMO_IC"',
      '    lcsc: "C12345"',
      '    eda_device_uuid: "uuid-demo-ic-001"',
      '    pkg: "SOT-23-5"',
      '  - ref: C1',
      '    value: "100nF"',
      '    lcsc: "C67890"',
      '    pkg: "0402"',
      'nets:',
      '  VIN: ["U1.1", "C1.1"]',
    ].join('\n');
    fs.writeFileSync(path.join(modDir, 'circuit.yaml'), yaml100nF, 'utf8');

    // (a) Exact V2-P0-01 red-team counterexample: bare {"electrical_report":{"overallVerdict":"PASS"}} + bare lcsc_verified_parts MUST stay candidate!
    const bareSubmit = await submitModuleArtifact(projDir, {
      role: 'audit',
      audit_scope: 'project',
      task_id: 'T-demo',
      verdict: 'pass',
      report_md: 'Bare claim attempt',
      electrical_report: { overallVerdict: 'PASS' },
      lcsc_verified_parts: [
        { lcsc: 'C12345', verified: true },
        { lcsc: 'C67890', verified: true },
      ],
    });
    assert.equal(bareSubmit.ok, true);
    assert.equal(bareSubmit.modules_harvested.length, 1);
    assert.equal(bareSubmit.modules_harvested[0].trust_level, 'candidate');
    assert.equal(bareSubmit.modules_harvested[0].receipt_verified, false);
    assert.ok(bareSubmit.modules_harvested[0].missingEvidence.includes('electrical_report_missing_scope_binding'));
    assert.ok(bareSubmit.modules_harvested[0].missingEvidence.some((m) => m.includes('lcsc_missing_verified_at')));

    // (b) Server-recorded electrical evidence bound to 100nF succeeds, then replaying exact same claim on 10nF MUST FAIL!
    const hash100nF = crypto.createHash('sha256').update(yaml100nF).digest('hex');
    const serverElec = recordServerElectricalEvidence({
      projectDir: projDir,
      taskId: 'T-demo',
      contentHash: hash100nF,
      report: {
        ok: true,
        overallVerdict: 'PASS',
        tier1: [
          {
            template: 'pdn_impedance',
            target: 'VIN',
            tier: 'TIER1_ANALYTICAL',
            verdict: 'PASS',
            assertions: [{ id: 'pdn_z', metric: 'Zmax', unit: 'ohm', verdict: 'PASS', detail: 'Zmax=10 <= 20' }],
            missingEvidence: [],
            scopeLimitations: [],
          },
        ],
        missingEvidence: [],
        scopeLimitations: [],
      },
    });
    const bound100Parts = [
      {
        lcsc: 'C12345',
        verified: true,
        eda_device_uuid: 'uuid-demo-ic-001',
        source: 'lcsc_api',
        contentHash: hash100nF,
        stock: 500,
        verifiedAt: Date.now(),
      },
      {
        lcsc: 'C67890',
        verified: true,
        source: 'official_catalog',
        mpn: 'CL05B104KO5NNNC',
        contentHash: hash100nF,
        stock: 9000,
        verifiedAt: Date.now(),
      },
    ];
    const pass100 = await harvestPassedSubcircuits(projDir, 'T-demo', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: {
        reportId: serverElec.reportId,
        projectDir: projDir,
        taskId: 'T-demo',
        contentHash: hash100nF,
        overallVerdict: 'PASS',
      },
      lcsc_verified_parts: bound100Parts,
    });
    assert.equal(pass100.harvested[0].trust_level, 'verified');
    assert.equal(pass100.harvested[0].receipt_verified, true);

    // Mutate C1 from 100nF -> 10nF in a second module/revision and replay exact same 100nF server reportId -> MUST stay candidate!
    const modDir10 = path.join(projDir, '.eda-agent', 'modules', 'T-demo-10nF');
    fs.mkdirSync(modDir10, { recursive: true });
    const yaml10nF = yaml100nF.replace('task_id: T-demo', 'task_id: T-demo-10nF').replace('value: "100nF"', 'value: "10nF"');
    fs.writeFileSync(path.join(modDir10, 'circuit.yaml'), yaml10nF, 'utf8');
    const hash10nF = crypto.createHash('sha256').update(yaml10nF).digest('hex');

    const replay10 = await harvestPassedSubcircuits(projDir, 'T-demo-10nF', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: {
        reportId: serverElec.reportId,
        overallVerdict: 'PASS',
      },
      lcsc_verified_parts: bound100Parts,
    });
    assert.equal(replay10.harvested[0].trust_level, 'candidate');
    assert.equal(replay10.harvested[0].receipt_verified, false);
    assert.ok(replay10.harvested[0].missingEvidence.includes('electrical_report_content_hash_mismatch'));
    assert.ok(replay10.harvested[0].missingEvidence.some((m) => m.includes('lcsc_content_hash_mismatch')));

    // Exact V3 counterexample: no reportId + forged client assertions:[{verdict:"PASS"}] + current hash + valid LCSC -> MUST stay candidate!
    const bound10Parts = bound100Parts.map((p) => ({ ...p, contentHash: hash10nF, verifiedAt: Date.now() }));
    const clientForged10 = await harvestPassedSubcircuits(projDir, 'T-demo-10nF', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: {
        projectDir: projDir,
        taskId: 'T-demo-10nF',
        contentHash: hash10nF,
        verifiedAt: Date.now(),
        overallVerdict: 'PASS',
        assertions: [{ verdict: 'PASS' }],
      },
      lcsc_verified_parts: bound10Parts,
    });
    assert.equal(clientForged10.harvested[0].trust_level, 'candidate');
    assert.equal(clientForged10.harvested[0].receipt_verified, false);
    assert.ok(clientForged10.harvested[0].missingEvidence.includes('electrical_report_id_missing'));

    // Unknown/forged server reportId MUST also fail
    const forgedId = await harvestPassedSubcircuits(projDir, 'T-demo-10nF', {
      auditVerdict: 'pass',
      auditScope: 'page',
      electricalReport: { reportId: 'elec_forged_nonexistent', taskId: 'T-demo-10nF', overallVerdict: 'PASS' },
      lcsc_verified_parts: bound100Parts,
    });
    assert.equal(forgedId.harvested[0].trust_level, 'candidate');
    assert.ok(forgedId.harvested[0].missingEvidence.includes('electrical_report_id_not_found'));

    // (c) board_proven omitting boardEvidenceContentHash MUST be rejected!
    const store = getSubcircuitStore();
    const mod10 = store.getModule(replay10.harvested[0].module_id);
    assert.ok(mod10);
    const omitHashRes = store.commitVerifiedModule({
      moduleId: mod10.module_id,
      sourceContentHash: mod10.content_hash,
      verifierVersion: 'v2-test',
      targetTrust: 'board_proven',
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
        boardEvidence: 'bench-A',
      },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(omitHashRes.ok, false);
    assert.equal(omitHashRes.reason, 'missing_board_evidence_content_hash');
    assert.equal(store.getModule(mod10.module_id).trust_level, 'candidate');

    // Supplying matching checks.boardEvidenceContentHash === module.content_hash succeeds
    const boundBoardRes = store.recordVerificationReceipt({
      moduleId: mod10.module_id,
      sourceContentHash: mod10.content_hash,
      verifierVersion: 'v2-test',
      targetTrust: 'board_proven',
      checks: {
        yamlParsed: true,
        circuitValidated: true,
        electricalVerified: true,
        livePartsVerified: true,
        portsClosed: true,
        boardEvidence: 'bench-A',
        boardEvidenceContentHash: mod10.content_hash,
      },
      verdict: 'pass',
      attempts: 1,
      createdAt: Date.now(),
    });
    assert.equal(boundBoardRes.ok, true);
    assert.equal(boundBoardRes.trust_level, 'board_proven');
  } finally {
    clearServerElectricalEvidence();
    closeWorkflowResources({ force: true });
    if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPi;
    rmDirSafe(fakePi);
    rmDirSafe(projDir);
  }
});

// ============================================================================
// 9. V2-P1-02: Dropped Body SHA-256 in Snapshot Version, Recompute Authoritative Hash & PCB Handoff Gate
// ============================================================================

test('V2-P1-02: dropped 100A vs 100B produce distinct snapshotVersion, tampered snapshotVersion is ignored, and stage=pcb gate works', () => {
  const budget = { maxItems: 1, maxChars: 10, headSlots: 1, tailSlots: 0 };
  const packA = packDualRag(
    [{ id: 'K', stage: 'audit', source: 'lesson', score: 1, hard: true, severity: 'blocker', text: 'A'.repeat(100) }],
    budget,
  );
  const packB = packDualRag(
    [{ id: 'K', stage: 'audit', source: 'lesson', score: 1, hard: true, severity: 'blocker', text: 'B'.repeat(100) }],
    budget,
  );
  assert.equal(packA.dropped.length, 1);
  assert.equal(packB.dropped.length, 1);
  assert.equal(packA.dropped[0].textSha256.length, 64);
  assert.notEqual(packA.dropped[0].textSha256, packB.dropped[0].textSha256);
  assert.notEqual(packA.snapshotVersion, packB.snapshotVersion);

  // Confirming packB with packA's snapshotVersion MUST fail!
  const crossConfirm = evaluateRagPackGate(packB, {
    humanConfirmed: true,
    confirmedSnapshotVersion: packA.snapshotVersion,
  });
  assert.equal(crossConfirm.allowed, false);
  assert.equal(crossConfirm.snapshotVersion, packB.snapshotVersion);

  // Caller-supplied explicit budget.snapshotVersion MUST NOT override authoritative hash
  const explicitTry = packDualRag(
    [{ id: 'K', stage: 'audit', source: 'lesson', score: 1, hard: true, severity: 'blocker', text: 'B'.repeat(100) }],
    { ...budget, snapshotVersion: 'forged-fixed-tag' },
  );
  assert.equal(explicitTry.snapshotVersion, packB.snapshotVersion);
  assert.notEqual(explicitTry.snapshotVersion, 'forged-fixed-tag');

  // Forging pack.snapshotVersion directly on object passed to evaluateRagPackGate MUST fail even if confirmed matches forged value
  const tamperedPack = { ...packB, snapshotVersion: 'ragpack-forged0000' };
  const tamperedGate = evaluateRagPackGate(tamperedPack, {
    humanConfirmed: true,
    confirmedSnapshotVersion: 'ragpack-forged0000',
  });
  assert.equal(tamperedGate.allowed, false);
  assert.match(tamperedGate.reason, /snapshot_version_mismatch/);

  // Stage='pcb' handoff gate (exact V2-P1-02 counterexample: 7000-char pcb hard anchor with maxChars=1)
  const pcbBlocked = evaluatePcbHandoffRagGate({
    pcbRagCandidates: [
      { id: 'pcb-hard-1', stage: 'pcb', source: 'lesson', score: 1, hard: true, severity: 'blocker', text: 'P'.repeat(7000) },
      { id: 'audit-ignored', stage: 'audit', source: 'lesson', score: 1, hard: true, severity: 'blocker', text: 'ignored' },
    ],
    pcbRagBudget: { maxChars: 1 },
  });
  assert.equal(pcbBlocked.rejectedNonPcbCount, 1);
  assert.equal(pcbBlocked.gate.allowed, false);
  assert.equal(pcbBlocked.gate.status, 'needs_human_confirm');

  const pcbConfirmed = evaluatePcbHandoffRagGate({
    pcbRagPack: pcbBlocked.pack,
    ragHumanConfirmed: true,
    ragConfirmedSnapshotVersion: pcbBlocked.gate.snapshotVersion,
  });
  assert.equal(pcbConfirmed.gate.allowed, true);
  assert.equal(pcbConfirmed.gate.status, 'ready');
});

// ============================================================================
// 10. V2-P1-03: Shared Resource Leases, Exit Listener Cleanup, .exe/.EXE Normalization & Zero-EPIPE Drain
// ============================================================================

test('V2-P1-03: multi-instance leases prevent premature DB close, exit listeners stay flat, and concurrent Rust PINGs drain with 0 EPIPE', async () => {
  // (a) Multi-instance workflow resource lease safety
  const prevPi = process.env.PI_CODING_AGENT_DIR;
  const fakePi = makeTmpDir('rt2-v2p103-pi-');
  process.env.PI_CODING_AGENT_DIR = fakePi;
  closeWorkflowResources({ force: true });

  try {
    const releaseA = acquireWorkflowResources();
    const releaseB = acquireWorkflowResources();
    const storeB = getSubcircuitStore();
    const up = storeB.upsertModule({
      module_id: 'mod-lease-b',
      title: 'Shared Store B Module',
      domain: 'power',
      summary: 'Lease safety check',
      blueprint: {
        ports: [{ name: 'VIN', dir: 'power' }],
        components: [{ ref: 'U1', part: 'IC1', lcsc: 'C1' }, { ref: 'C1', value: '100nF', lcsc: 'C2' }],
        nets: { VIN: ['U1.1', 'C1.1'] },
      },
    });
    // Closing instance A (even calling closeWorkflowResources()) MUST NOT close storeB's DB!
    releaseA();
    closeWorkflowResources();
    assert.equal(storeB.isClosed(), false);
    assert.equal(storeB.getModule(up.module.module_id)?.module_id, 'mod-lease-b');

    // Closing last instance B MUST close DB cleanly
    releaseB();
    assert.equal(storeB.isClosed(), true);
  } finally {
    closeWorkflowResources({ force: true });
    if (prevPi === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPi;
    rmDirSafe(fakePi);
  }

  // (b) Neural exit hook repeated register/shutdown does NOT leak process exit listeners
  await shutdownNeuralModels({ force: true });
  const exitBeforeNeural = process.listenerCount('exit');
  for (let i = 0; i < 4; i++) {
    const rel = acquireNeuralModelsLease();
    registerNeuralExitHook();
    rel();
    await shutdownNeuralModels();
  }
  assert.equal(process.listenerCount('exit'), exitBeforeNeural, 'neural exit listeners must not leak across cycles');

  // (c) Rust worker: exit listener cleanup, Windows .exe vs .EXE normalization, concurrent PING + drain with 0 EPIPE
  const rustBin = findEdaCoreBinary();
  if (rustBin) {
    let uncaughtEpipe = null;
    const onUncaught = (err) => { uncaughtEpipe = err; };
    process.on('uncaughtException', onUncaught);
    try {
      await drainAndShutdownRustWorker({ force: true });
      const exitBeforeRust = process.listenerCount('exit');

      // 3 start/stop cycles must keep exit listener count completely flat
      for (let i = 0; i < 3; i++) {
        const pong = await pingRustWorker(rustBin);
        assert.equal(pong.ok, true);
        await drainAndShutdownRustWorker();
      }
      assert.equal(process.listenerCount('exit'), exitBeforeRust, 'rust worker exit listeners must not leak');

      // Warm up, then fire two original-path PINGs + one uppercase .EXE PING concurrently
      assert.equal((await pingRustWorker(rustBin)).ok, true);
      const upperExtBin = process.platform === 'win32' && rustBin.toLowerCase().endsWith('.exe')
        ? rustBin.slice(0, -4) + '.EXE'
        : rustBin;
      const caseResults = await Promise.all([
        pingRustWorker(rustBin),
        pingRustWorker(rustBin),
        pingRustWorker(upperExtBin),
      ]);
      assert.deepEqual(caseResults.map((r) => r.ok), [true, true, true]);

      // Concurrent 3 PINGs + immediate graceful shutdown MUST drain all 3 with ok=true and zero EPIPE!
      const p1 = pingRustWorker(rustBin);
      const p2 = pingRustWorker(rustBin);
      const p3 = pingRustWorker(rustBin);
      const shutDone = drainAndShutdownRustWorker({ drainMs: 2000 });
      const drainResults = await Promise.all([p1, p2, p3]);
      await shutDone;
      assert.deepEqual(drainResults.map((r) => r.ok), [true, true, true]);

      // True generation switch to a copied binary while in-flight PINGs run MUST drain old gen with 0 EPIPE!
      const tmpBinDir = makeTmpDir('rt2-rust-gen-');
      const binCopy = path.join(tmpBinDir, path.basename(rustBin));
      try {
        fs.copyFileSync(rustBin, binCopy);
        assert.equal((await pingRustWorker(rustBin)).ok, true);
        const genResults = await Promise.all([
          pingRustWorker(rustBin),
          pingRustWorker(rustBin),
          pingRustWorker(binCopy),
        ]);
        assert.deepEqual(genResults.map((r) => r.ok), [true, true, true]);
        await drainAndShutdownRustWorker({ force: true });
      } finally {
        rmDirSafe(tmpBinDir);
      }

      assert.equal(uncaughtEpipe, null, `unexpected uncaught error: ${uncaughtEpipe?.message}`);
    } finally {
      process.off('uncaughtException', onUncaught);
      await drainAndShutdownRustWorker({ force: true });
    }
  }
});

// ============================================================================
// 11. V2-P2-01: Legacy 40/16-char Short content_hash Startup Migration & Normalization
// ============================================================================

test('V2-P2-01: SubcircuitStore migrates legacy 40/16-char content_hash to canonical 64-hex, invalidates stale receipts & keeps empty PATCH side-effect-free', () => {
  const dir = makeTmpDir('rt2-v2p201-');
  const dbPath = path.join(dir, 'legacy.db');
  const bp1 = {
    ports: [{ name: 'VIN', dir: 'power' }, { name: 'VOUT', dir: 'power' }],
    components: [
      { ref: 'U1', part: 'RT9013', lcsc: 'C47773', eda_device_uuid: 'u-rt9013', pkg: 'SOT-23-5', is_core: true },
      { ref: 'C1', value: '1uF', lcsc: 'C15849', pkg: '0402' },
    ],
    nets: { VIN: ['U1.1'], VOUT: ['U1.5', 'C1.1'] },
  };
  let store = null;
  let migratedStore = null;
  try {
    store = new SubcircuitStore({ dbPath, seedDefaults: false });
    const m40 = store.upsertModule({
      module_id: 'mod-legacy-40',
      title: 'Legacy 40',
      domain: 'power',
      summary: '40-char legacy row',
      output_rails: ['3.3V'],
      blueprint: bp1,
    });
    const m16 = store.upsertModule({
      module_id: 'mod-legacy-16',
      title: 'Legacy 16',
      domain: 'power',
      summary: '16-char legacy row',
      output_rails: ['1.8V'],
      blueprint: bp1,
    });
    assert.equal(m40.module.module_id, 'mod-legacy-40');
    assert.equal(m16.module.module_id, 'mod-legacy-16');
    const expectedHash40 = m40.module.content_hash;
    const expectedHash16 = m16.module.content_hash;
    store.close();
    store = null;

    // Simulate legacy database rows with 40-char & 16-char short hashes plus a stale receipt on mod-legacy-16
    const rawDb = new DatabaseSync(dbPath);
    rawDb.prepare("UPDATE subcircuit_modules SET content_hash = ?, trust_level = 'verified' WHERE module_id = 'mod-legacy-40'").run('a'.repeat(40));
    rawDb.prepare("UPDATE subcircuit_modules SET content_hash = ?, trust_level = 'verified' WHERE module_id = 'mod-legacy-16'").run('a'.repeat(16));
    rawDb.prepare(
      `INSERT INTO module_verification_receipts (module_id, source_content_hash, verifier_version, receipt_json, created_at)
       VALUES ('mod-legacy-16', ?, 'old-v1', '{"verdict":"pass"}', ?)`,
    ).run('a'.repeat(16), Date.now());
    rawDb.close();

    // Reopen -> startup migration MUST normalize both to canonical 64-hex SHA-256 and demote unreceipted rows to candidate!
    migratedStore = new SubcircuitStore({ dbPath, seedDefaults: false });
    const r40 = migratedStore.getModule('mod-legacy-40');
    const r16 = migratedStore.getModule('mod-legacy-16');
    assert.equal(r40.content_hash.length, 64);
    assert.equal(r40.content_hash, expectedHash40);
    assert.equal(r40.trust_level, 'candidate');
    assert.equal(r16.content_hash.length, 64);
    assert.equal(r16.content_hash, expectedHash16);
    assert.equal(r16.trust_level, 'candidate');
    assert.equal(migratedStore.getVerificationReceipt('mod-legacy-16'), null);

    // Empty PATCH must keep canonical 64-hex hash & updated_at untouched (zero side effects)
    const emptyPatch40 = migratedStore.patchModule('mod-legacy-40', {});
    assert.equal(emptyPatch40.content_hash, expectedHash40);
    assert.equal(emptyPatch40.updated_at, r40.updated_at);

    // Same-content upsert must preserve canonical 64-hex hash
    const sameUp16 = migratedStore.upsertModule({
      module_id: 'mod-legacy-16',
      title: 'Legacy 16',
      domain: 'power',
      summary: '16-char legacy row',
      output_rails: ['1.8V'],
      blueprint: bp1,
    });
    assert.equal(sameUp16.module.content_hash, expectedHash16);
    assert.equal(sameUp16.module.content_hash.length, 64);
  } finally {
    try { store?.close(); } catch { /* ignore */ }
    try { migratedStore?.close(); } catch { /* ignore */ }
    rmDirSafe(dir);
  }
});

// ============================================================================
// 12. V2-P2-02: Preserve Raw dtype & shape Metadata (Reject Missing Metadata & Silent Int32->Float32 Cast)
// ============================================================================

test('V2-P2-02: OrtWorkerManager & NeuralModelRegistry reject missing dtype/shape and non-float32 Int32 outputs without silent cast', async () => {
  // (a) Direct metadata validator rejects bare Int32Array lacking dtype/shape (exact V2-P2-02 counterexample)
  const bareInt32Check = validateNeuralTensorMetadata('q_pred', { data: new Int32Array(20) });
  assert.equal(bareInt32Check.ok, false);
  assert.match(bareInt32Check.error, /inference_error/);

  const typedInt32Check = validateNeuralTensorMetadata('q_pred', {
    dtype: 'int32',
    shape: [10, 2],
    data: new Int32Array(20),
  });
  assert.equal(typedInt32Check.ok, false);
  assert.match(typedInt32Check.error, /inference_error/);

  const validF32Check = validateNeuralTensorMetadata('q_pred', {
    dtype: 'float32',
    shape: [10, 2],
    data: new Float32Array(20),
  });
  assert.equal(validF32Check.ok, true);

  // (b) End-to-end mock Python ORT worker testing: int32 output, missing dtype, missing shape, and valid float32 preserving dtype & shape
  const py = resolvePythonCandidates().find((cand) => {
    try {
      execFileSync(cand, ['-c', 'import sys; print(sys.version_info[0])'], { stdio: 'pipe', timeout: 3000 });
      return true;
    } catch {
      return false;
    }
  });
  if (!py) return;

  const tmpDir = makeTmpDir('rt2-v2p202-');
  try {
    const dummyOnnx = path.join(tmpDir, 'macro.onnx');
    const dummyBytes = Buffer.from('DUMMY_MACRO_ONNX_V2');
    fs.writeFileSync(dummyOnnx, dummyBytes);
    const sha = crypto.createHash('sha256').update(dummyBytes).digest('hex');
    const manifestPath = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        schema: 'eda-pi.neural-models.v1',
        models: [
          {
            id: 'macro',
            roster_name: 'Macro',
            family: 'boardflow_hg',
            version: 'test',
            path: 'macro.onnx',
            bytes: dummyBytes.length,
            sha256: sha,
            outputs: { q_pred: ['V', 2] },
          },
        ],
      }),
    );

    const makeMockWorker = (name, outHeaderJson, payloadExpr) => {
      const scriptPath = path.join(tmpDir, `${name}.py`);
      fs.writeFileSync(
        scriptPath,
        [
          'import json, struct, sys',
          'si, so = sys.stdin.buffer, sys.stdout.buffer',
          'def rx():',
          '    b = si.read(4)',
          '    if not b: return None',
          '    hl = struct.unpack(">I", b)[0]',
          '    h = json.loads(si.read(hl).decode())',
          '    pl = struct.unpack(">I", si.read(4))[0]',
          '    p = si.read(pl) if pl else b""',
          '    return h, p',
          'def tx(h, p=b""):',
          '    hb = json.dumps(h).encode()',
          '    so.write(struct.pack(">I", len(hb)) + hb + struct.pack(">I", len(p)) + p)',
          '    so.flush()',
          'while True:',
          '    f = rx()',
          '    if f is None: break',
          '    h, p = f',
          '    if h["op"] == "shutdown":',
          '        tx({"ok": True})',
          '        break',
          '    if h["op"] == "ping":',
          '        tx({"ok": True, "providers": ["CPUExecutionProvider"], "ort_version": "mock-v2"})',
          '    elif h["op"] == "infer":',
          `        pay = ${payloadExpr}`,
          `        tx({"ok": True, "provider_used": "cpu", "outputs": [${outHeaderJson}]}, pay)`,
        ].join('\n'),
        'utf8',
      );
      return scriptPath;
    };

    // Case 1: Worker emits dtype="int32" -> NeuralModelRegistry MUST reject with INFERENCE_ERROR (no silent cast to Float32Array!)
    const int32Worker = makeMockWorker(
      'int32_worker',
      '{"name": "q_pred", "dtype": "int32", "shape": [2, 2], "byteOffset": 0, "byteLength": 16}',
      'struct.pack("<4i", 1, 2, 3, 4)',
    );
    const regInt32 = new NeuralModelRegistry({ manifestPath, pythonBin: py, workerScriptPath: int32Worker, providers: ['cpu'] });
    const resInt32 = await regInt32.inferModel('macro', []);
    await regInt32.shutdown();
    assert.equal(resInt32.ok, false);
    assert.equal(resInt32.code, 'INFERENCE_ERROR');
    assert.match(resInt32.error, /inference_error.*int32/i);

    // Case 2: Worker omits dtype -> OrtWorkerManager MUST reject with INVALID_OUTPUT_DTYPE (NEVER default to float32!)
    const noDtypeWorker = makeMockWorker(
      'nodtype_worker',
      '{"name": "q_pred", "shape": [2, 2], "byteOffset": 0, "byteLength": 16}',
      'bytes(16)',
    );
    const mgrNoDtype = new OrtWorkerManager({ pythonBin: py, workerScriptPath: noDtypeWorker, probeVramUsedBytes: async () => null });
    mgrNoDtype.registerModel({ id: 'macro', family: 'boardflow_hg', onnxPath: dummyOnnx, expectedSha256: sha, preferredProviders: ['cpu'] });
    const resNoDtype = await mgrNoDtype.infer('macro', []);
    await mgrNoDtype.unload('test');
    assert.equal(resNoDtype.ok, false);
    assert.equal(resNoDtype.code, 'INVALID_OUTPUT_DTYPE');

    // Case 3: Worker omits shape -> OrtWorkerManager MUST reject with INVALID_OUTPUT_SHAPE!
    const noShapeWorker = makeMockWorker(
      'noshape_worker',
      '{"name": "q_pred", "dtype": "float32", "byteOffset": 0, "byteLength": 16}',
      'bytes(16)',
    );
    const mgrNoShape = new OrtWorkerManager({ pythonBin: py, workerScriptPath: noShapeWorker, probeVramUsedBytes: async () => null });
    mgrNoShape.registerModel({ id: 'macro', family: 'boardflow_hg', onnxPath: dummyOnnx, expectedSha256: sha, preferredProviders: ['cpu'] });
    const resNoShape = await mgrNoShape.infer('macro', []);
    await mgrNoShape.unload('test');
    assert.equal(resNoShape.ok, false);
    assert.equal(resNoShape.code, 'INVALID_OUTPUT_SHAPE');

    // Case 4: Valid float32 output preserves exact dtype & shape on returned NeuralTensor
    const goodWorker = makeMockWorker(
      'good_worker',
      '{"name": "q_pred", "dtype": "float32", "shape": [2, 2], "byteOffset": 0, "byteLength": 16}',
      'struct.pack("<4f", 0.25, 0.5, 0.75, 1.0)',
    );
    const regGood = new NeuralModelRegistry({ manifestPath, pythonBin: py, workerScriptPath: goodWorker, providers: ['cpu'] });
    const resGood = await regGood.inferModel('macro', []);
    await regGood.shutdown();
    assert.equal(resGood.ok, true);
    assert.equal(resGood.outputs.q_pred.dtype, 'float32');
    assert.deepEqual(resGood.outputs.q_pred.shape, [2, 2]);
    assert.ok(resGood.outputs.q_pred.data instanceof Float32Array);
  } finally {
    rmDirSafe(tmpDir);
  }
});

// ============================================================================
// 13. V2-P2-03: LessonSkillStore.searchLessons Rejects Any Invalid Stage Even When Mixed with Valid Stages
// ============================================================================

test('V2-P2-03: LessonSkillStore.searchLessons throws RangeError when invalid stage is mixed with valid stages', () => {
  const dir = makeTmpDir('rt2-v2p203-');
  const store = new LessonSkillStore({ memoryDir: dir });
  try {
    assert.throws(
      () => store.searchLessons('', { stage: 'bad', stages: ['audit'] }),
      (err) => err instanceof RangeError && /bad/.test(err.message),
      'mixing invalid stage="bad" with valid stages=["audit"] MUST throw RangeError',
    );
    assert.throws(
      () => store.searchLessons('', { stages: ['bad_a', 'audit', 'bad_b'] }),
      (err) => err instanceof RangeError && /bad_a/.test(err.message) && /bad_b/.test(err.message),
      'invalid members inside stages[] MUST throw RangeError listing all invalid stage names',
    );
    // Valid union continues working cleanly
    const validRes = store.searchLessons('', { stages: ['audit', 'pcb'], limit: 5 });
    assert.ok(Array.isArray(validRes));
  } finally {
    store.close();
    rmDirSafe(dir);
  }
});

// ============================================================================
// 14. V2-P2-04: Rust TUNE_BUS Wide i128 Precision + Float Rejection & BUS_PLAN Parent ID Validation
// ============================================================================

test('V2-P2-04: parseTuneBusResponseFrame preserves exact i128 strings & rejects floats; parseBusPlanResponseFrame rejects unknown parent IDs', () => {
  // Exact V2-P2-04 wide i128 counterexample: 9007199254740993 (> Number.MAX_SAFE_INTEGER) MUST NOT silently round!
  const wideTune = parseTuneBusResponseFrame([
    'OK_TUNE_BUS 1 9007199254740993 1000 0 500',
    'LANE_OUT\tL1\t99900\t100100\t0\t2\t0',
    'POS_PT\tL1\t0\t0',
    'POS_PT\tL1\t100\t0',
  ]);
  assert.equal(wideTune.targetDelayFsStr, '9007199254740993');
  assert.equal(wideTune.toleranceFsStr, '1000');
  assert.equal(wideTune.maxSkewFsStr, '0');
  assert.equal(wideTune.lanes[0].achievedDelayLoFsStr, '99900');
  assert.equal(wideTune.lanes[0].achievedDelayHiFsStr, '100100');

  // Decimal/float values like 100.5 MUST be rejected!
  assert.throws(
    () =>
      parseTuneBusResponseFrame([
        'OK_TUNE_BUS 1 100.5 1000 0 500',
        'LANE_OUT\tL1\t99900\t100100\t0\t2\t0',
        'POS_PT\tL1\t0\t0',
        'POS_PT\tL1\t100\t0',
      ]),
    /strict decimal integer/i,
  );
  assert.throws(
    () =>
      parseTuneBusResponseFrame([
        'OK_TUNE_BUS 1 100000 10.5 0 500',
        'LANE_OUT\tL1\t99900\t100100\t0\t2\t0',
        'POS_PT\tL1\t0\t0',
        'POS_PT\tL1\t100\t0',
      ]),
    /strict decimal integer/i,
  );

  // Exact V2-P2-04 BUS_PLAN counterexample: PLAN_MASK / PLAN_CORRIDOR / PLAN_VIA with unknown parent laneId "L2" MUST throw!
  const wideMask = ((1n << 60n) | 3n).toString(10);
  assert.throws(
    () =>
      parseBusPlanResponseFrame([
        'OK_BUS_PLAN 1 0 0 0 0 100 1 1 1',
        `LANE_PLAN\tL1\t1\t${wideMask}\t1\t0`,
        'RUN\tL1\t0\t0\t1000\t0\t1',
        `PLAN_MASK\tL2\t0\t1000\t${wideMask}\t50`,
      ]),
    /orphan PLAN_MASK.*L2/,
  );
  assert.throws(
    () =>
      parseBusPlanResponseFrame([
        'OK_BUS_PLAN 1 0 0 0 0 100 1 1 1',
        `LANE_PLAN\tL1\t1\t${wideMask}\t1\t0`,
        'RUN\tL1\t0\t0\t1000\t0\t1',
        'PLAN_CORRIDOR\tL2\t1\t0\t0\t1000\t1000\t0\t40',
      ]),
    /orphan PLAN_CORRIDOR.*L2/,
  );
  assert.throws(
    () =>
      parseBusPlanResponseFrame([
        'OK_BUS_PLAN 1 0 0 0 0 100 1 1 1',
        `LANE_PLAN\tL1\t1\t${wideMask}\t1\t0`,
        'RUN\tL1\t0\t0\t1000\t0\t1',
        'PLAN_VIA\tL2\t0\t500\t500\t1\t2\t150\t0',
      ]),
    /orphan PLAN_VIA.*L2/,
  );
});

// ============================================================================
// 15. V2-P1-04: Isolated Standalone Bundle Build (--out-dir) & Subprocess CPU Macro + Distilled RAG Verification
// ============================================================================

test('V2-P1-04: bundle-release.mjs --out-dir stages isolated standalone bundle without touching repo release/lockfile and verifies cold HTTP daemon boot + CPU Macro + distilled RAG from root cwd', async () => {
  const tmpOutDir = path.join(os.tmpdir(), `rt2-standalone-bundle-${Date.now()}-${process.pid}`);
  const lockfilePath = path.join(REPO_ROOT, 'bun.lock');
  const lockBefore = fs.existsSync(lockfilePath) ? fs.readFileSync(lockfilePath) : null;
  assert.ok(lockBefore, 'expected root bun.lock to exist');

  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'bundle-release.mjs'), '--out-dir', tmpOutDir, '--agent-only'],
      { cwd: REPO_ROOT, stdio: 'pipe', timeout: 180_000 },
    );

    // Repo lockfile MUST remain byte-for-byte untouched!
    const lockAfter = fs.readFileSync(lockfilePath);
    assert.equal(Buffer.compare(lockBefore, lockAfter), 0, 'bundle-release --out-dir must never modify bun.lock');

    // Verify all critical runtime files physically exist inside the isolated bundle
    const agentDir = path.join(tmpOutDir, 'agent');
    const piHome = path.join(agentDir, 'pi-home');
    const requiredFiles = [
      path.join(agentDir, 'dist', 'server.js'),
      path.join(agentDir, 'dist', 'ml', 'modelRegistry.js'),
      path.join(agentDir, 'dist', 'tools', 'distilledRagPack.js'),
      path.join(agentDir, 'dist', 'pcb', 'macroFloorplanAdvisor.js'),
      path.join(agentDir, 'scripts', 'ort_worker.py'),
      path.join(piHome, 'models', 'manifest.json'),
      path.join(piHome, 'models', 'macro', 'boardflow_hg_v21_sch_compact.onnx'),
      path.join(piHome, 'subcircuits', 'distilled-rag-pack.json'),
      path.join(tmpOutDir, 'scripts', 'launch.mjs'),
    ];
    for (const f of requiredFiles) {
      assert.ok(fs.existsSync(f), `isolated bundle missing required artifact: ${f}`);
    }

    // Pick a real local ORT python if installed on this machine (strictly passed via EDA_ORT_PYTHON, while clearing dev asset overrides!)
    const ortPython = resolvePythonCandidates().find((cand) => {
      try {
        execFileSync(cand, ['-c', 'import onnxruntime, numpy'], { stdio: 'pipe', timeout: 10_000 });
        return true;
      } catch {
        return false;
      }
    });

    // Spawn an isolated child process with cwd = drive root (e.g. E:\) and dev path overrides CLEARED!
    const isolatedCwd = path.parse(REPO_ROOT).root;
    const childEnv = { ...process.env };
    delete childEnv.EDA_NEURAL_MODEL_DIR;
    delete childEnv.EDA_DISTILLED_RAG_PACK_PATH;
    childEnv.EDA_PI_HOME = piHome;
    childEnv.PI_CODING_AGENT_DIR = piHome;
    childEnv.EDA_ORT_PROVIDERS = 'cpu';
    if (ortPython) childEnv.EDA_ORT_PYTHON = ortPython;

    const ragUrl = pathToFileURL(path.join(agentDir, 'dist', 'tools', 'distilledRagPack.js')).href;
    const regUrl = pathToFileURL(path.join(agentDir, 'dist', 'ml', 'modelRegistry.js')).href;
    const macroUrl = pathToFileURL(path.join(agentDir, 'dist', 'pcb', 'macroFloorplanAdvisor.js')).href;

    const verifyScript = `
      const { searchDesignSchemes, resetDistilledRagCache } = await import(${JSON.stringify(ragUrl)});
      const { NeuralModelRegistry, shutdownNeuralModels } = await import(${JSON.stringify(regUrl)});
      const { buildMacroInputsFromScene, runMacroFloorplanAdvisorDetailed } = await import(${JSON.stringify(macroUrl)});
      resetDistilledRagCache();
      const rag = searchDesignSchemes('buck converter', { limit: 3 });
      const reg = new NeuralModelRegistry({ providers: ['cpu'] });
      const shaRes = await reg.verifyModel('macro');
      let macroRes = null;
      let rawOutMeta = null;
      if (${JSON.stringify(Boolean(ortPython))}) {
        const MM = 1_000_000;
        const mkPin = (id, num, net, xMm, yMm) => ({
          id: id + '_p' + num, number: String(num), net, layer: 1,
          xNm: Math.round(xMm * MM), yNm: Math.round(yMm * MM),
          bounds: {
            minXNm: Math.round((xMm - 0.3) * MM), minYNm: Math.round((yMm - 0.3) * MM),
            maxXNm: Math.round((xMm + 0.3) * MM), maxYNm: Math.round((yMm + 0.3) * MM),
          },
        });
        const mkPart = (id, ref, name, xMm, yMm, wMm, hMm, pins) => ({
          id, ref, name, layer: 1, rotation: 0, fixed: false,
          xNm: Math.round(xMm * MM), yNm: Math.round(yMm * MM),
          frame: {
            minXNm: Math.round((xMm - wMm / 2) * MM), minYNm: Math.round((yMm - hMm / 2) * MM),
            maxXNm: Math.round((xMm + wMm / 2) * MM), maxYNm: Math.round((yMm + hMm / 2) * MM),
          },
          bounds: {
            minXNm: Math.round((xMm - wMm / 2) * MM), minYNm: Math.round((yMm - hMm / 2) * MM),
            maxXNm: Math.round((xMm + wMm / 2) * MM), maxYNm: Math.round((yMm + hMm / 2) * MM),
          },
          pins,
        });
        const scene = {
          target: { project: 'p-isolated', pcb: 'pcb-isolated', tab: 'tab-1' },
          selected: [],
          board: { minXNm: 0, minYNm: 0, maxXNm: 60 * MM, maxYNm: 50 * MM },
          outlineId: 'outline',
          silk: [],
          obstacles: [],
          copperLayers: [
            { id: 1, name: 'TopLayer', signal: true },
            { id: 2, name: 'BottomLayer', signal: true },
          ],
          parts: [
            mkPart('u1', 'U1', 'BUCK_IC', 20, 25, 5, 5, [
              mkPin('u1', 1, 'VIN', 18, 25),
              mkPin('u1', 2, 'SW', 22, 25),
              mkPin('u1', 3, 'GND', 20, 23),
            ]),
            mkPart('l1', 'L1', '10uH', 30, 25, 4, 4, [
              mkPin('l1', 1, 'SW', 28, 25),
              mkPin('l1', 2, 'VOUT', 32, 25),
            ]),
            mkPart('c1', 'C1', '22uF', 38, 25, 2, 1.2, [
              mkPin('c1', 1, 'VOUT', 37, 25),
              mkPin('c1', 2, 'GND', 39, 25),
            ]),
          ],
        };
        const built = buildMacroInputsFromScene(scene, { groups: [{ moduleId: 'buck_power', refs: ['U1', 'L1', 'C1'] }] });
        const rawInfer = await reg.inferModel('macro', built.tensors);
        rawOutMeta = {
          ok: rawInfer.ok,
          providerUsed: rawInfer.providerUsed,
          qDtype: rawInfer.outputs?.q_pred?.dtype ?? null,
          qShape: rawInfer.outputs?.q_pred?.shape ?? null,
          poseDtype: rawInfer.outputs?.pose_logits?.dtype ?? null,
          haloDtype: rawInfer.outputs?.halo_log_pred?.dtype ?? null,
        };
        macroRes = await runMacroFloorplanAdvisorDetailed(scene, {
          registry: reg,
          useRustLegalizer: false,
          groups: [{ moduleId: 'buck_power', refs: ['U1', 'L1', 'C1'] }],
        });
      }
      await reg.shutdown();
      await shutdownNeuralModels({ force: true });
      process.stdout.write(JSON.stringify({
        cwd: process.cwd(),
        ragAvailable: rag.available,
        ragTopId: rag.hits[0]?.id ?? null,
        ragTopDomain: rag.hits[0]?.domain ?? null,
        manifestPath: reg.manifestPath,
        macroShaOk: shaRes.ok,
        rawOutMeta,
        macroRes: macroRes ? {
          ok: macroRes.ok,
          status: macroRes.status,
          providerUsed: macroRes.advice?.providerUsed ?? null,
          compCount: macroRes.advice?.componentPredictions?.length ?? 0,
          reason: macroRes.reason ?? null,
        } : null,
      }));
    `;

    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', verifyScript], {
      cwd: isolatedCwd,
      env: childEnv,
      encoding: 'utf8',
      timeout: 45_000,
    });
    const out = JSON.parse(stdout);
    assert.equal(out.ragAvailable, true);
    assert.equal(out.ragTopId, 'dcdc_buck_boost_0627');
    assert.equal(out.ragTopDomain, 'power');
    assert.ok(
      out.manifestPath && path.resolve(out.manifestPath).toLowerCase().startsWith(path.resolve(piHome).toLowerCase()),
      `neural manifest must resolve from isolated bundle pi-home, got: ${out.manifestPath}`,
    );
    assert.equal(out.macroShaOk, true);
    if (ortPython) {
      assert.ok(out.rawOutMeta && out.rawOutMeta.ok === true, `raw CPU Macro infer failed: ${JSON.stringify(out.rawOutMeta)}`);
      assert.equal(out.rawOutMeta.providerUsed, 'cpu');
      assert.equal(out.rawOutMeta.qDtype, 'float32');
      assert.deepEqual(out.rawOutMeta.qShape, [3, 2]);
      assert.equal(out.rawOutMeta.poseDtype, 'float32');
      assert.equal(out.rawOutMeta.haloDtype, 'float32');
      assert.ok(out.macroRes, 'CPU Macro advisor result must be present');
      assert.equal(out.macroRes.ok, true, `CPU Macro inference failed in isolated bundle: ${out.macroRes.reason}`);
      assert.equal(out.macroRes.providerUsed, 'cpu');
      assert.equal(out.macroRes.compCount, 3);
    }

    // V2-P1-04 (V3 cold-start check): Truly boot `node <tmp>/agent/dist/index.js --port 0` from root cwd with EMPTY env
    // and verify HTTP GET /health returns 200 and shuts down cleanly!
    const daemonEntry = path.join(agentDir, 'dist', 'index.js');
    assert.ok(fs.existsSync(daemonEntry), `isolated bundle missing entrypoint: ${daemonEntry}`);
    const daemonProc = spawn(process.execPath, [daemonEntry, '--port', '0'], {
      cwd: isolatedCwd,
      env: {},
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let daemonStdout = '';
    let daemonStderr = '';
    daemonProc.stdout.on('data', (chunk) => {
      daemonStdout += chunk.toString();
    });
    daemonProc.stderr.on('data', (chunk) => {
      daemonStderr += chunk.toString();
    });
    try {
      const deadline = Date.now() + 20_000;
      let listeningPort = null;
      while (Date.now() < deadline && listeningPort === null) {
        const m = daemonStdout.match(/Listening on http:\/\/127\.0\.0\.1:(\d+)/);
        if (m) {
          listeningPort = Number(m[1]);
          break;
        }
        if (daemonProc.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(
        listeningPort && listeningPort > 0,
        `Standalone agent-only cold boot failed (exit=${daemonProc.exitCode}): stdout=${daemonStdout} stderr=${daemonStderr}`,
      );
      const healthRes = await fetch(`http://127.0.0.1:${listeningPort}/health`);
      assert.equal(healthRes.status, 200, `GET /health returned ${healthRes.status}`);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, 'eda-pi-agent');
      assert.ok(
        healthJson.piAgentDir &&
          path.resolve(healthJson.piAgentDir).toLowerCase().startsWith(path.resolve(piHome).toLowerCase()),
        `Cold-booted daemon piAgentDir must resolve inside isolated bundle, got: ${healthJson.piAgentDir}`,
      );
    } finally {
      if (daemonProc.exitCode === null) {
        daemonProc.kill();
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 3000);
          daemonProc.once('exit', () => {
            clearTimeout(t);
            resolve();
          });
        });
      }
    }
  } finally {
    rmDirSafe(tmpOutDir);
  }
});
