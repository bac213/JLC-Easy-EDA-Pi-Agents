import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const jiti = require('jiti')(import.meta.url, { interopDefault: true });

const {
  PcbGateScheduler,
  PcbGateSchedulerRegistry,
  normalizeToGateWorkOrder,
  toMacroWorkOrder,
  validateSceneMatchesIdentity,
  normalizeBoardPartitionKey,
} = jiti('../src/scheduler/pcbGateScheduler.ts');

const {
  cleanNetName,
  isPowerRailNet,
  reconcileBriefVsPcb,
  validateWorkOrderPartition,
  runWorkOrderReconcileSuite,
} = jiti('../src/pcb/macroWorkOrder.ts');

const {
  buildMacroInputsFromScene,
  runMacroFloorplanAdvisorDetailed,
} = jiti('../src/pcb/macroFloorplanAdvisor.ts');

const { buildMacroFloorplanDraft } = jiti('../src/pcb/floorplanService.ts');
const { planPassiveArrayLayout } = jiti('../src/pcb/passiveArrayPlacer.ts');
const {
  createPcbLayout,
  planModuleByWorkOrder,
  executeWorkOrderWithGate,
  assertWorkOrderMatchesLocked,
  invalidateTicketsForBoard,
} = jiti('../src/pcb/layoutService.ts');
const {
  passiveArrayPlacementPolicy,
  validateProposalAgainstWorkOrder,
} = jiti('../src/pcb/peripheralPolicy.ts');
const { apply: applyPcbPlacement } = jiti('../src/pcb/pcbApply.ts');
const { NeuralModelRegistry } = jiti('../src/ml/modelRegistry.ts');

const MM = 1_000_000;

function makePin(partId, num, net, xMm, yMm, wMm = 0.6, hMm = 0.6, layer = 1) {
  return {
    id: `${partId}_p${num}`,
    number: String(num),
    net,
    layer,
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    bounds: {
      minXNm: Math.round((xMm - wMm / 2) * MM),
      minYNm: Math.round((yMm - hMm / 2) * MM),
      maxXNm: Math.round((xMm + wMm / 2) * MM),
      maxYNm: Math.round((yMm + hMm / 2) * MM),
    },
  };
}

function makeBody(opts) {
  const {
    id,
    ref,
    name = '',
    xMm,
    yMm,
    wMm,
    hMm,
    rotation = 0,
    layer = 1,
    fixed = false,
    addIntoBom = true,
    pins = [],
  } = opts;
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
    xNm: Math.round(xMm * MM),
    yNm: Math.round(yMm * MM),
    rotation,
    layer,
    fixed,
    addIntoBom,
    frame: { ...bounds },
    bounds,
    pins,
  };
}

function makeSwitchPlacerPart(ref, opts = {}) {
  const {
    xMm = 35,
    yMm = 50,
    rotationDeg = 0,
    fixed = false,
    commonNet = 'ANT',
    chNets = ['CH1_IN', 'CH2_IN'],
    vccNet = 'A5V',
  } = opts;
  return {
    ref,
    footprint: 'TSSOP-16',
    value: 'SN74CBT3253',
    widthMm: 6.4,
    heightMm: 5.2,
    role: 'switch',
    xMm,
    yMm,
    rotationDeg,
    fixed,
    pins: [
      { number: '7', net: commonNet, dxMm: 0, dyMm: 2.2 },
      { number: '1', net: chNets[0], dxMm: -2.6, dyMm: 1.0 },
      { number: '2', net: chNets[1], dxMm: 2.6, dyMm: 1.0 },
      { number: '16', net: vccNet, dxMm: 0, dyMm: -2.2 },
      { number: '8', net: 'AGND', dxMm: -2.6, dyMm: -1.0 },
    ],
  };
}

function makeTwoPinPlacerPart(ref, net1, net2, opts = {}) {
  const {
    widthMm = 2.0,
    heightMm = 1.2,
    isToroid = false,
    footprint = isToroid ? 'T50-2' : '0603',
    role = /^L/i.test(ref) ? 'inductor' : /^C/i.test(ref) ? 'capacitor' : 'resistor',
    dnp = false,
    fixed = false,
    xMm,
    yMm,
    rotationDeg = 0,
  } = opts;
  return {
    ref,
    footprint,
    widthMm,
    heightMm,
    isToroid,
    role,
    dnp,
    addIntoBom: !dnp,
    fixed,
    ...(xMm !== undefined ? { xMm } : {}),
    ...(yMm !== undefined ? { yMm } : {}),
    rotationDeg,
    pins: [
      { number: '1', net: net1, dxMm: -widthMm * 0.35, dyMm: 0 },
      { number: '2', net: net2, dxMm: widthMm * 0.35, dyMm: 0 },
    ],
  };
}

// ============================================================================
// 1. P0-03: Multi-Project Isolation, Board Revision Fencing & Disk Restart Recovery
// ============================================================================

test('P0-03: PcbGateSchedulerRegistry isolates A/B projects, enforces boardRevision, single-board reset, and disk restart recovery', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb-gate-reg-'));
  const persistPath = path.join(tmpDir, 'pcb-gate-state.json');
  try {
    const idA = { workspacePath: path.join(tmpDir, 'projA'), projectUuid: 'proj-a', pcbUuid: 'pcb-a', boardRevision: 'rev-a1' };
    const idB = { workspacePath: path.join(tmpDir, 'projB'), projectUuid: 'proj-b', pcbUuid: 'pcb-b', boardRevision: 'rev-b1' };

    const reg1 = new PcbGateSchedulerRegistry({ persistPath });
    const schedA = reg1.getOrCreate(idA);
    const schedB = reg1.getOrCreate(idB);

    // Advance Board A with A.yaml (V2-P0-03: Registry requires verified reconcile digest before lock!)
    const ordersA = [
      {
        moduleId: 'mod_a1',
        archetype: 'ic_star',
        refs: ['U1', 'C1'],
        dnpRefs: [],
        regionBox: { minXMm: 0, minYMm: 0, maxXMm: 30, maxYMm: 30 },
        boundaryPorts: [{ net: 'SIG1', edge: 'E', direction: 'out', signalClass: 'misc' }],
        subUnits: [],
        layoutGuidelines: [{ lessonId: 'lesson-a1', ruleSummary: 'keep short', severity: 'must', stage: 'layout' }],
      },
    ];
    assert.equal(
      schedA.markBriefReady({ briefReady: true, blockingDriftCount: 0, briefPath: 'A.yaml', boardRevision: 'rev-a1' }).ok,
      true,
    );
    assert.equal(schedA.startFloorplan({ boardRevision: 'rev-a1' }).ok, true);
    // Unverified raw lock MUST be blocked on Registry!
    const unverifiedLock = schedA.lockMacroWorkOrders(ordersA, { boardRevision: 'rev-a1' });
    assert.equal(unverifiedLock.ok, false);
    assert.equal(unverifiedLock.code, 'unverified_work_orders');
    // Register verified reconcile hash -> now lock succeeds!
    assert.equal(
      reg1.recordVerifiedWorkOrders(idA, ordersA, { boardRevision: 'rev-a1', source: 'workorder_reconcile' }).ok,
      true,
    );
    assert.equal(
      schedA.lockMacroWorkOrders(ordersA, { boardRevision: 'rev-a1' }).ok,
      true,
    );
    const dispA = schedA.dispatchLocalLayout('mod_a1', { boardRevision: 'rev-a1' });
    assert.equal(dispA.ok, true);

    // Board B MUST be completely isolated (still awaiting_brief, briefPath=null)
    assert.equal(schedB.getSnapshot().phase, 'awaiting_brief');
    assert.equal(schedB.getSnapshot().briefPath, null);
    assert.equal(schedB.getSnapshot().modules.length, 0);

    // Advance Board B independently
    assert.equal(
      schedB.markBriefReady({ briefReady: true, blockingDriftCount: 0, briefPath: 'B.yaml', boardRevision: 'rev-b1' }).ok,
      true,
    );
    assert.equal(schedB.getSnapshot().phase, 'p1_ready');
    assert.equal(schedB.getSnapshot().briefPath, 'B.yaml');

    // Stale boardRevision write on Board A is hard-rejected
    const staleWrite = schedA.completeLocalLayout('mod_a1', {
      digestPath: '.eda-agent/pcb-modules/mod_a1.yaml',
      digestExported: true,
      blockedExitPorts: 0,
      boardRevision: 'rev-a0-STALE',
    });
    assert.equal(staleWrite.ok, false);
    assert.match(staleWrite.error ?? '', /过期/);

    // Simulate daemon restart: load from disk into brand new registry
    const reg2 = new PcbGateSchedulerRegistry({ persistPath });
    const recA = reg2.get(idA);
    const recB = reg2.get(idB);
    assert.ok(recA && recB);
    assert.equal(recA.getSnapshot().phase, 'p2_local_layout');
    assert.equal(recA.getSnapshot().briefPath, 'A.yaml');
    // Running P2 job before crash safely recovers to needs_rework (no phantom running lock!)
    assert.equal(recA.getSnapshot().modules[0].status, 'needs_rework');
    assert.equal(recB.getSnapshot().phase, 'p1_ready');
    assert.equal(recB.getSnapshot().briefPath, 'B.yaml');

    // Board revision change on A invalidates A's stale lock without touching B
    const revChange = reg2.syncBoardRevision(idA, 'rev-a2');
    assert.equal(revChange.changed, true);
    assert.equal(revChange.invalidated, true);
    assert.equal(recA.getSnapshot().phase, 'awaiting_brief');
    assert.equal(recA.getSnapshot().floorplanLocked, false);
    assert.equal(recB.getSnapshot().phase, 'p1_ready');

    // Reset ONLY Board A -> Board B stays untouched
    reg2.resetBoard(idA, { boardRevision: 'rev-a3' });
    assert.equal(reg2.get(idA).getSnapshot().boardRevision, 'rev-a3');
    assert.equal(reg2.get(idB).getSnapshot().phase, 'p1_ready');
    assert.equal(reg2.get(idB).getSnapshot().briefPath, 'B.yaml');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. P0-04 + P1-03 + P1-04: Strict Validation, Source-Phase Whitelist & Anti-Deadlock
// ============================================================================

test('P1-03 + P1-04: rejects string "false", brief revocation invalidates lock, blocks phase re-entry, prevents digest deadlock & empty P3 bounceback, enforces strict DRC', () => {
  const sched = new PcbGateScheduler();

  // P1-03: String "false" MUST NOT coerce via Boolean("false") === true!
  const strFalse = sched.markBriefReady({ briefReady: 'false', blockingDriftCount: 0 });
  assert.equal(strFalse.ok, false);
  assert.equal(sched.getSnapshot().briefReady, false);
  assert.equal(sched.getSnapshot().phase, 'awaiting_brief');

  // Negative or non-integer blockingDriftCount rejected
  assert.equal(sched.markBriefReady({ briefReady: true, blockingDriftCount: -1 }).ok, false);
  assert.equal(sched.markBriefReady({ briefReady: true, blockingDriftCount: 1.5 }).ok, false);

  // Start P1 then revoke brief -> lockFloorplan MUST fail and drop back to awaiting_brief!
  assert.equal(sched.markBriefReady({ briefReady: true, blockingDriftCount: 0 }).ok, true);
  assert.equal(sched.startFloorplan().ok, true);
  assert.equal(sched.markBriefReady({ briefReady: false, blockingDriftCount: 0 }).ok, false);
  assert.equal(sched.getSnapshot().phase, 'awaiting_brief');
  assert.equal(
    sched.lockMacroWorkOrders([
      {
        moduleId: 'm1',
        archetype: 'ic_star',
        refs: ['U1'],
        dnpRefs: [],
        regionBox: { minXMm: 0, minYMm: 0, maxXMm: 20, maxYMm: 20 },
        boundaryPorts: [],
        subUnits: [],
        layoutGuidelines: [],
      },
    ]).ok,
    false,
  );

  // Proper start & lock
  assert.equal(sched.markBriefReady({ briefReady: true, blockingDriftCount: 0 }).ok, true);
  assert.equal(sched.startFloorplan().ok, true);
  const lockOk = sched.lockMacroWorkOrders([
    {
      moduleId: 'm1',
      archetype: 'ic_star',
      refs: ['U1', 'C1'],
      dnpRefs: [],
      regionBox: { minXMm: 0, minYMm: 0, maxXMm: 25, maxYMm: 25 },
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
    {
      moduleId: 'm2',
      archetype: 'power_loop',
      refs: ['U2', 'L1'],
      dnpRefs: [],
      regionBox: { minXMm: 26, minYMm: 0, maxXMm: 50, maxYMm: 25 },
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
  ]);
  assert.equal(lockOk.ok, true);

  // P1-03: Cannot re-open P1 from P2!
  assert.equal(sched.startFloorplan().ok, false);
  assert.equal(sched.canStartFloorplan().allowed, false);

  // P1-04: Completing P2 without digest MUST NOT deadlock (marks needs_rework, allows submitModuleDigest!)
  assert.equal(sched.dispatchLocalLayout('m1').ok, true);
  const missingDigest = sched.completeLocalLayout('m1', {
    digestPath: '',
    digestExported: false,
    blockedExitPorts: 0,
  });
  assert.equal(missingDigest.ok, false);
  assert.equal(missingDigest.needsDigest, true);
  assert.equal(missingDigest.status, 'needs_rework');
  // Recover cleanly via submitModuleDigest!
  const recovered = sched.submitModuleDigest('m1', {
    digestPath: '.eda-agent/pcb-modules/m1.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.status, 'completed');

  assert.equal(sched.dispatchLocalLayout('m2').ok, true);
  assert.equal(
    sched.completeLocalLayout('m2', {
      digestPath: '.eda-agent/pcb-modules/m2.yaml',
      digestExported: true,
      blockedExitPorts: 0,
    }).ok,
    true,
  );

  // P1-04: P3 reporting blockedExitPorts > 0 WITHOUT valid blockedModuleIds MUST freeze for human attribution (NO empty bounceback!)
  const schedFreeze = new PcbGateScheduler();
  schedFreeze.markBriefReady({ briefReady: true, blockingDriftCount: 0 });
  schedFreeze.startFloorplan();
  schedFreeze.lockMacroWorkOrders([
    {
      moduleId: 'm1',
      archetype: 'ic_star',
      refs: ['U1'],
      dnpRefs: [],
      regionBox: { minXMm: 0, minYMm: 0, maxXMm: 25, maxYMm: 25 },
      boundaryPorts: [],
      subUnits: [],
      layoutGuidelines: [],
    },
  ]);
  schedFreeze.dispatchLocalLayout('m1');
  schedFreeze.completeLocalLayout('m1', {
    digestPath: '.eda-agent/pcb-modules/m1.yaml',
    digestExported: true,
    blockedExitPorts: 0,
  });
  assert.equal(schedFreeze.startTrunkRouting().ok, true);
  const unattributed = schedFreeze.completeTrunkRouting({
    trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml',
    blockedExitPorts: 2,
  });
  assert.equal(unattributed.ok, false);
  assert.equal(unattributed.phase, 'manual_intervention_required');
  assert.equal(unattributed.escalatedToHuman, true);
  assert.equal(unattributed.requiresHumanAttribution, true);

  // Continue clean path on `sched` -> P3 -> P4
  assert.equal(sched.startTrunkRouting().ok, true);
  assert.equal(
    sched.completeTrunkRouting({
      trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml',
      blockedExitPorts: 0,
    }).ok,
    true,
  );
  assert.equal(sched.startFinalReview().ok, true);

  // P1-03: Strict DRC gate rejects missing officialDrcPassed or missing officialDrcErrorCount!
  assert.equal(sched.submitFinalReview({ verdict: 'pass', officialDrcRan: true }).ok, false);
  assert.equal(
    sched.submitFinalReview({ verdict: 'pass', officialDrcRan: true, officialDrcPassed: true }).ok,
    false,
  );
  assert.equal(
    sched.submitFinalReview({ verdict: 'pass', officialDrcRan: true, officialDrcPassed: true, officialDrcErrorCount: 1 }).ok,
    false,
  );

  // Full verified official DRC PASS succeeds
  const passed = sched.submitFinalReview({
    verdict: 'pass',
    officialDrcRan: true,
    officialDrcPassed: true,
    officialDrcErrorCount: 0,
  });
  assert.equal(passed.ok, true);
  assert.equal(passed.phase, 'passed');

  // P1-03: Once passed, re-entering P1 / P3 / P4 is strictly blocked!
  assert.equal(sched.startFloorplan().ok, false);
  assert.equal(sched.startTrunkRouting().ok, false);
  assert.equal(sched.startFinalReview().ok, false);

  // Unknown executeAction rejected cleanly
  assert.equal(sched.executeAction('totally_unknown_action', {}).ok, false);
});

// ============================================================================
// 3. P0-05 + P0-06 + P1-15 + P2-07: Unified WorkOrder End-to-End & Strict Reconcile Baselines
// ============================================================================

test('P0-05 + P0-06 + P1-15 + P2-07: same hybrid ModuleWorkOrder flows from buildMacroFloorplanDraft -> validate -> lockMacroWorkOrders -> P2 -> P3 -> P4, and invalid baselines fail', async () => {
  const scene = {
    target: { project: 'p-e2e', pcb: 'pcb-e2e', tab: 'tab-1' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: 140 * MM, maxYNm: 100 * MM },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    parts: [
      makeBody({
        id: 'u9', ref: 'U9', name: 'SN74CBT3253 TSSOP-16', xMm: 35, yMm: 78, wMm: 6.4, hMm: 5.2,
        pins: [
          makePin('u9', 7, 'ANT', 35, 80.2),
          makePin('u9', 1, 'CH1_IN', 32.4, 79),
          makePin('u9', 2, 'CH2_IN', 37.6, 79),
          makePin('u9', 16, 'A5V', 35, 75.8),
          makePin('u9', 8, 'AGND', 32.4, 77),
        ],
      }),
      makeBody({
        id: 'u10', ref: 'U10', name: 'SN74CBT3253 TSSOP-16', xMm: 35, yMm: 52, wMm: 6.4, hMm: 5.2,
        pins: [
          makePin('u10', 7, 'BPF_OUT', 35, 49.8),
          makePin('u10', 1, 'CH1_OUT', 32.4, 51),
          makePin('u10', 2, 'CH2_OUT', 37.6, 51),
          makePin('u10', 16, 'A5V', 35, 54.2),
          makePin('u10', 8, 'AGND', 32.4, 53),
        ],
      }),
      makeBody({
        id: 'l2', ref: 'L2', name: 'T50-2', xMm: 18, yMm: 65, wMm: 13.0, hMm: 7.0,
        pins: [makePin('l2', 1, 'CH1_IN', 13, 65), makePin('l2', 2, 'CH1_OUT', 23, 65)],
      }),
      makeBody({
        id: 'l4', ref: 'L4', name: 'T50-2', xMm: 52, yMm: 65, wMm: 13.0, hMm: 7.0,
        pins: [makePin('l4', 1, 'CH2_IN', 47, 65), makePin('l4', 2, 'CH2_OUT', 57, 65)],
      }),
      makeBody({
        id: 'u2', ref: 'U2', name: 'TPS5430 Buck', xMm: 105, yMm: 22, wMm: 6.0, hMm: 6.0,
        pins: [
          makePin('u2', 1, 'VIN_12V', 103, 22),
          makePin('u2', 2, 'SW_5V', 107, 22),
          makePin('u2', 3, 'GND', 105, 20),
        ],
      }),
      makeBody({
        id: 'l1', ref: 'L1', name: 'Buck Inductor', xMm: 118, yMm: 22, wMm: 5.0, hMm: 5.0,
        pins: [makePin('l1', 1, 'SW_5V', 116, 22), makePin('l1', 2, 'A5V', 120, 22)],
      }),
      makeBody({
        id: 'u1', ref: 'U1', name: 'STM32F407', xMm: 105, yMm: 72, wMm: 10.0, hMm: 10.0,
        pins: [
          makePin('u1', 1, 'BPF_OUT', 100, 72),
          makePin('u1', 2, 'A5V', 105, 67),
          makePin('u1', 3, 'GND', 105, 77),
        ],
      }),
      makeBody({
        id: 'r24', ref: 'R24', name: '0603', xMm: 60, yMm: 80, wMm: 2.0, hMm: 1.2, addIntoBom: false,
        pins: [makePin('r24', 1, 'A5V', 59.3, 80), makePin('r24', 2, 'A3V3', 60.7, 80)],
      }),
    ],
  };

  const moduleMap = {
    U9: 'mod_bpf', U10: 'mod_bpf', L2: 'mod_bpf', L4: 'mod_bpf', R24: 'mod_bpf',
    U2: 'mod_psu', L1: 'mod_psu',
    U1: 'mod_mcu',
  };

  // Run deterministic fallback (disabled ORT) -> MUST preserve moduleMap grouping, non-hardcoded archetypes, boundaryPorts, subUnits, layoutGuidelines!
  const disabledReg = new NeuralModelRegistry({ disabled: true });
  const draft = await buildMacroFloorplanDraft(scene, null, {
    moduleMap,
    registry: disabledReg,
    layoutGuidelines: [{ lessonId: 'lesson-rf-ortho', ruleSummary: 'toroids 90 deg', severity: 'must', stage: 'layout' }],
  });
  await disabledReg.shutdown();

  assert.equal(draft.usedMacroNeural, false);
  assert.equal(draft.advisorStatus, 'unavailable');
  assert.equal(draft.baselineStatus, 'unverified_no_brief');
  assert.equal(draft.lockable, false, 'V2-P0-03: unverified_no_brief MUST NEVER be lockable=true');
  assert.equal(draft.feasible, true, `feasibility issues: ${JSON.stringify(draft.feasibilityIssues)}`);
  assert.equal(draft.workOrders.length, 3, 'Fallback MUST preserve all 3 moduleMap groups!');
  assert.equal(draft.partitionReport.valid, true, `partition issues: ${JSON.stringify(draft.partitionReport.issues)}`);

  const bpfOrder = draft.workOrders.find((w) => w.moduleId === 'mod_bpf');
  const psuOrder = draft.workOrders.find((w) => w.moduleId === 'mod_psu');
  const mcuOrder = draft.workOrders.find((w) => w.moduleId === 'mod_mcu');
  assert.equal(bpfOrder.archetype, 'hybrid_bank');
  assert.equal(psuOrder.archetype, 'power_loop');
  assert.equal(mcuOrder.archetype, 'ic_star');
  assert.ok(bpfOrder.boundaryPorts.length > 0, 'Must preserve inter-module boundaryPorts');
  assert.ok(bpfOrder.subUnits.length >= 2, 'Must preserve hybrid_bank subUnits');
  assert.ok(bpfOrder.layoutGuidelines.some((g) => g.lessonId === 'lesson-rf-ortho'));
  assert.deepEqual(bpfOrder.dnpRefs, ['R24']);

  // P0-05: Feed THAT EXACT SAME Macro ModuleWorkOrder[] straight into PcbGateScheduler.lockMacroWorkOrders -> 100% lossless!
  const sched = new PcbGateScheduler();
  assert.equal(sched.markBriefReady({ briefReady: true, blockingDriftCount: 0 }).ok, true);
  assert.equal(sched.startFloorplan().ok, true);
  const locked = sched.lockMacroWorkOrders(draft.workOrders);
  assert.equal(locked.ok, true, `lock failed: ${locked.error}`);
  assert.equal(locked.phase, 'p2_local_layout');

  const restoredBpf = sched.getLockedMacroWorkOrder('mod_bpf');
  assert.equal(restoredBpf.archetype, 'hybrid_bank');
  assert.deepEqual(restoredBpf.dnpRefs, ['R24']);
  assert.equal(restoredBpf.subUnits.length, bpfOrder.subUnits.length);
  assert.equal(restoredBpf.boundaryPorts.length, bpfOrder.boundaryPorts.length);
  assert.equal(restoredBpf.layoutGuidelines.length, bpfOrder.layoutGuidelines.length);

  // Full P2 -> P3 -> P4 flow via executeAction / methods
  for (const modId of locked.lockedModuleIds) {
    assert.equal(sched.executeAction('dispatch_local', { moduleId: modId }).ok, true);
    assert.equal(
      sched.executeAction('complete_local', {
        moduleId: modId,
        digestPath: `.eda-agent/pcb-modules/${modId}.yaml`,
        digestExported: true,
        blockedExitPorts: 0,
      }).ok,
      true,
    );
  }
  assert.equal(sched.executeAction('start_trunk').ok, true);
  assert.equal(
    sched.executeAction('complete_trunk', {
      trunkSummaryPath: '.eda-agent/pcb-trunk-summary.yaml',
      blockedExitPorts: 0,
    }).ok,
    true,
  );
  assert.equal(sched.executeAction('start_review').ok, true);
  const p4 = sched.executeAction('submit_review', {
    verdict: 'pass',
    officialDrcRan: true,
    officialDrcPassed: true,
    officialDrcErrorCount: 0,
  });
  assert.equal(p4.ok, true);
  assert.equal(sched.getSnapshot().phase, 'passed');

  // P1-15: Empty baselines, empty boardOutline {}, duplicate PCB refs MUST ALL FAIL!
  const emptyRec = reconcileBriefVsPcb([], []);
  assert.equal(emptyRec.readyForFloorplan, false);
  assert.equal(emptyRec.status, 'no_baseline');

  const dupPcbRec = reconcileBriefVsPcb(
    [{ moduleId: 'm1', refs: ['U1'] }],
    [{ ref: 'U1', footprint: 'SOIC-8' }, { ref: 'U1', footprint: 'QFN-16' }],
  );
  assert.equal(dupPcbRec.readyForFloorplan, false);
  assert.equal(dupPcbRec.status, 'failed');
  assert.equal(dupPcbRec.duplicatePcbRefs.length, 1);

  const emptyOutlinePart = validateWorkOrderPartition(draft.workOrders, ['U9', 'U10', 'L2', 'L4', 'U2', 'L1', 'U1'], {});
  assert.equal(emptyOutlinePart.valid, false);
  assert.ok(emptyOutlinePart.issues.some((i) => i.code === 'invalid_board_outline'));

  const emptyBaselinePart = validateWorkOrderPartition(draft.workOrders, [], { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 });
  assert.equal(emptyBaselinePart.valid, false);
  assert.equal(emptyBaselinePart.status, 'no_baseline');
  assert.ok(emptyBaselinePart.issues.some((i) => i.code === 'missing_board_baseline'));

  const dupBoardRefPart = validateWorkOrderPartition(
    draft.workOrders,
    ['U9', 'U9', 'U10', 'L2', 'L4', 'U2', 'L1', 'U1'],
    { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 },
  );
  assert.equal(dupBoardRefPart.valid, false);
  assert.ok(dupBoardRefPart.issues.some((i) => i.code === 'duplicate_board_ref'));

  const suiteEmpty = runWorkOrderReconcileSuite({ briefModules: [] });
  assert.equal(suiteEmpty.ok, false);
  assert.equal(suiteEmpty.status, 'no_baseline');

  // P2-07: Misspelled boundary port net rejected against real netlist!
  const badPortOrders = draft.workOrders.map((w) =>
    w.moduleId === 'mod_mcu'
      ? {
          ...w,
          boundaryPorts: [
            { net: 'NON_EXISTENT_NET_TYPO', edge: 'W', direction: 'in', signalClass: 'rf' },
          ],
        }
      : w,
  );
  const badPortReport = validateWorkOrderPartition(
    badPortOrders,
    ['U9', 'U10', 'L2', 'L4', 'U2', 'L1', 'U1', { ref: 'R24', dnp: true }],
    { minXMm: 0, minYMm: 0, maxXMm: 140, maxYMm: 100 },
    { pcbNets: [{ name: 'BPF_OUT', refs: ['U10', 'U1'] }, { name: 'A5V', refs: ['U9', 'U10', 'L1', 'U1'] }] },
  );
  assert.equal(badPortReport.valid, false);
  assert.ok(badPortReport.issues.some((i) => i.code === 'invalid_boundary_port'));
});

// ============================================================================
// 4. P1-09 + P1-10 + P1-11 + P1-12 + P1-13: Macro 28-Tensor Training-Parity Golden Checks
// ============================================================================

test('P1-09 + P1-10 + P1-11 + P1-12 + P1-13: Macro 28-tensor parity (90° local geom, layer 12 THT, 4-layer planes, 5-pin anchor, /Power/+3V3, half-matched sch priors, all-fixed & ONNX error diagnostics)', async () => {
  // Build a 10-part 4-layer board with:
  // - 90°-rotated non-square 10x4mm IC U1 (world AABB is 4x10mm) with 2.0x0.6mm rotated pad
  // - 5-pin non-IC/non-CONN device Q1 (must be anchor: Xv[9]=1)
  // - Bottom-layer THT connector J1 with Multi-Layer pad layer=12 (must set Xv[16]=1 and Xp[12]=1)
  // - Hierarchical power net '/Power/+3V3' (must classify as power: net_type=1)
  // - 4 copper layers: 2 signal + 2 internal planes (must set b[71]=4/8=0.5)
  const parts = [
    makeBody({
      id: 'u1', ref: 'U1', name: 'STM32', xMm: 30, yMm: 30, wMm: 4, hMm: 10, rotation: 90, layer: 1,
      pins: [
        makePin('u1', 1, '/Power/+3V3', 30, 34, 0.6, 2.0, 1), // world 0.6x2.0 rotated 90° -> local 2.0x0.6!
        makePin('u1', 2, 'SIG_A', 30, 26, 0.6, 0.6, 1),
        makePin('u1', 3, 'GND', 29, 30, 0.6, 0.6, 1),
        makePin('u1', 4, 'SIG_B', 31, 30, 0.6, 0.6, 1),
      ],
    }),
    makeBody({
      id: 'q1', ref: 'Q1', name: 'MOSFET_5PIN', xMm: 50, yMm: 30, wMm: 4, hMm: 4, rotation: 0, layer: 1,
      pins: [
        makePin('q1', 1, 'SIG_A', 49, 31),
        makePin('q1', 2, 'SIG_Q', 51, 31),
        makePin('q1', 3, 'GND', 49, 29),
        makePin('q1', 4, '/Power/+3V3', 51, 29),
        makePin('q1', 5, 'SIG_Q2', 50, 30),
      ],
    }),
    makeBody({
      id: 'j1', ref: 'J1', name: 'USB_CONN', xMm: 2, yMm: 30, wMm: 6, hMm: 8, rotation: 0, layer: 2, fixed: true,
      pins: [
        makePin('j1', 1, '/Power/+3V3', 2, 32, 1.4, 1.4, 12), // layer 12 = Multi-Layer THT!
        makePin('j1', 2, 'GND', 2, 28, 1.4, 1.4, 12),
        makePin('j1', 3, 'SIG_B', 4, 30, 1.4, 1.4, 12),
      ],
    }),
    makeBody({
      id: 'r1', ref: 'R1', name: '10k', xMm: 38, yMm: 30, wMm: 2, hMm: 1,
      pins: [makePin('r1', 1, 'SIG_A', 37.3, 30), makePin('r1', 2, 'GND', 38.7, 30)],
    }),
    makeBody({
      id: 'c1', ref: 'C1', name: '100nF', xMm: 33, yMm: 35, wMm: 2, hMm: 1,
      pins: [makePin('c1', 1, '/Power/+3V3', 32.3, 35), makePin('c1', 2, 'GND', 33.7, 35)],
    }),
    makeBody({
      id: 'r2', ref: 'R2', name: '1k', xMm: 56, yMm: 30, wMm: 2, hMm: 1,
      pins: [makePin('r2', 1, 'SIG_Q', 55.3, 30), makePin('r2', 2, 'SIG_Q2', 56.7, 30)],
    }),
    makeBody({
      id: 'r3', ref: 'R3', name: '1k', xMm: 58, yMm: 33, wMm: 2, hMm: 1,
      pins: [makePin('r3', 1, 'SIG_Q2', 57.3, 33), makePin('r3', 2, 'GND', 58.7, 33)],
    }),
    makeBody({
      id: 'c2', ref: 'C2', name: '10uF', xMm: 15, yMm: 30, wMm: 2, hMm: 1,
      pins: [makePin('c2', 1, 'SIG_B', 14.3, 30), makePin('c2', 2, 'GND', 15.7, 30)],
    }),
    makeBody({
      id: 'r4', ref: 'R4', name: '4.7k', xMm: 25, yMm: 20, wMm: 2, hMm: 1,
      pins: [makePin('r4', 1, 'SIG_B', 24.3, 20), makePin('r4', 2, '/Power/+3V3', 25.7, 20)],
    }),
    makeBody({
      id: 'r5', ref: 'R5', name: '4.7k', xMm: 62, yMm: 20, wMm: 2, hMm: 1,
      pins: [makePin('r5', 1, 'SIG_Q', 61.3, 20), makePin('r5', 2, 'GND', 62.7, 20)],
    }),
  ];

  const scene = {
    target: { project: 'p-macro', pcb: 'pcb-macro', tab: 'tab-1' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: 80 * MM, maxYNm: 60 * MM },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    copperLayers: [
      { id: 1, name: 'TopLayer', signal: true },
      { id: 15, name: 'Inner1_GND', signal: false },
      { id: 16, name: 'Inner2_PWR', signal: false },
      { id: 2, name: 'BottomLayer', signal: true },
    ],
    parts,
  };

  // Half-matched schematic priors (5 / 10 = 0.50 >= 0.45), 2 sheets, directed pinEtypes U1 -> Q1
  const schematicCoords = {
    U1: { x: 100, y: 100, w: 20, h: 15, sheetId: 'sheetA', paperSize: 'a4', pinEtypes: { '2': 'output' } },
    Q1: { x: 160, y: 100, w: 10, h: 10, sheetId: 'sheetA', paperSize: 'a4', pinEtypes: { '1': 'input' } },
    R1: { x: 130, y: 120, w: 5.08, h: 2.54, sheetId: 'sheetA', paperSize: 'a4' },
    C1: { x: 110, y: 135, w: 5.08, h: 2.54, sheetId: 'sheetA', paperSize: 'a4' },
    J1: { x: 40, y: 80, w: 12, h: 16, sheetId: 'sheetB', paperSize: 'a4' },
  };

  // No moduleMap -> exercises P1-09 topology-only partitioning!
  const built = buildMacroInputsFromScene(scene, { schematicCoords });
  assert.ok(built);
  assert.equal(built.tensors.length, 28);
  const byName = Object.fromEntries(built.tensors.map((t) => [t.name, t]));

  // P1-09: hierarchical power net '/Power/+3V3' -> power
  assert.equal(cleanNetName('/Power/+3V3'), '+3V3');
  assert.equal(isPowerRailNet('/Power/+3V3'), true);
  assert.ok(Array.from(byName.net_type.data).includes(1n), 'Hierarchical /Power/+3V3 must map to net_type=1 (power)');

  // P1-09: 5-pin Q1 (index 1) is an anchor (Xv[1*32 + 9] === 1), and R2/R3/R5 group with Q1 via non-GND topology!
  const Xv = byName.Xv.data;
  assert.equal(Xv[1 * 32 + 9], 1, '5-pin device Q1 MUST have is_anchor = 1');
  assert.equal(built.meta.moduleIndexByComp[5], built.meta.moduleIndexByComp[1], 'R2 must topology-group with Q1');
  assert.notEqual(built.meta.moduleIndexByComp[1], built.meta.moduleIndexByComp[0], 'U1 and Q1 must form distinct topology modules');

  // P1-10: 90°-rotated U1 (index 0) preserves local w=10, h=4 (NOT world 4x10!)
  assert.ok(Math.abs(Xv[0 * 32 + 10] - Math.log1p(10) / 4.0) < 1e-4, `Expected local w=10 for 90°-rotated U1, got Xv[10]=${Xv[10]}`);
  assert.ok(Math.abs(Xv[0 * 32 + 11] - Math.log1p(4) / 4.0) < 1e-4, `Expected local h=4 for 90°-rotated U1, got Xv[11]=${Xv[11]}`);
  // P1-10: layer 12 Multi-Layer pad on J1 (index 2) sets Xv[16]=1 and Xp[12]=1
  assert.equal(Xv[2 * 32 + 16], 1, 'Layer-12 Multi-Layer pad on J1 MUST set Xv[16]=1');
  const padComp = byName.pad_comp.data;
  const Xp = byName.Xp.data;
  let foundJ1ThtPad = false;
  let foundU1RotatedPad = false;
  for (let p = 0; p < padComp.length; p++) {
    if (Number(padComp[p]) === 2 && Xp[p * 16 + 12] === 1) foundJ1ThtPad = true;
    if (Number(padComp[p]) === 0 && Math.abs(Xp[p * 16 + 6] - Math.log1p(2.0) / 3.0) < 1e-4 && Math.abs(Xp[p * 16 + 7] - Math.log1p(0.6) / 3.0) < 1e-4) {
      foundU1RotatedPad = true;
    }
  }
  assert.equal(foundJ1ThtPad, true, 'Layer-12 pad on J1 MUST set Xp[12]=1');
  assert.equal(foundU1RotatedPad, true, '90°-rotated 2.0x0.6mm pad on U1 MUST preserve local padSx=2.0, padSy=0.6');

  // P1-10: 4 copper layers (2 signal + 2 plane) -> b[71] = 4/8 = 0.5
  assert.ok(Math.abs(byName.b.data[71] - 0.5) < 1e-6, `Expected b[71]=0.5 for 4-layer board, got ${byName.b.data[71]}`);

  // P1-11: Half-matched (5/10 = 0.5) schematic priors exact column verification
  assert.equal(byName.has_sch.data[0], 1);
  assert.ok(Math.abs(byName.sch_q.data[0] - 0.5) < 1e-6, `Expected sch_q[0]=0.5 (real match_ratio), got ${byName.sch_q.data[0]}`);
  assert.equal(byName.sch_q.data[5], 0, 'Unmatched component R2 must have sch_q=0');
  const Xs = byName.Xs.data;
  const a4Diag = Math.hypot(297, 210);
  // U1 symbol w=20, h=15 normalized by A4 paper diag
  assert.ok(Math.abs(Xs[0 * 12 + 2] - 20 / a4Diag) < 1e-5);
  assert.ok(Math.abs(Xs[0 * 12 + 3] - 15 / a4Diag) < 1e-5);
  // U1 -> Q1 directed flow edge: U1 depth=0, out=1; Q1 depth=1, in=1, dirConf=1
  assert.equal(Xs[0 * 12 + 4], 0);
  assert.ok(Math.abs(Xs[0 * 12 + 6] - Math.log1p(1) / 4.0) < 1e-5);
  assert.equal(Xs[1 * 12 + 4], 1);
  assert.ok(Math.abs(Xs[1 * 12 + 5] - Math.log1p(1) / 4.0) < 1e-5);
  assert.equal(Xs[1 * 12 + 9], 1);
  assert.equal(Xs[0 * 12 + 10], 1);
  assert.ok(Math.abs(Xs[0 * 12 + 11] - 0.5) < 1e-6);

  // Verify sch_edge_attr [same_cl, a_near, fwd, rev, same_sh, econf] on directed edge (0 -> 1) and cross-sheet edge (0 -> 2)
  const E = byName.sch_edge_index.shape[1];
  const eIdx = byName.sch_edge_index.data;
  const eAttr = byName.sch_edge_attr.data;
  let checkedFwd = false;
  let checkedCrossSheet = false;
  for (let e = 0; e < E; e++) {
    const u = Number(eIdx[e]);
    const v = Number(eIdx[E + e]);
    if (u === 0 && v === 1) {
      assert.equal(eAttr[e * 6 + 2], 1, 'Edge U1->Q1 must have fwd=1');
      assert.equal(eAttr[e * 6 + 3], 0, 'Edge U1->Q1 must have rev=0');
      assert.equal(eAttr[e * 6 + 4], 1, 'Edge U1->Q1 is same sheet -> same_sh=1');
      assert.ok(Math.abs(eAttr[e * 6 + 5] - 0.5) < 1e-5, 'econf must equal match_ratio=0.5');
      checkedFwd = true;
    }
    if (u === 0 && v === 2) {
      assert.equal(eAttr[e * 6 + 4], 0, 'Edge U1(sheetA)->J1(sheetB) must have same_sh=0');
      checkedCrossSheet = true;
    }
  }
  assert.equal(checkedFwd, true);
  assert.equal(checkedCrossSheet, true);

  // Degenerate schematic coords (all collapsed to (0,0), no directed pins) -> has_sch = 0
  const collapsedSch = {
    U1: { x: 0, y: 0 }, Q1: { x: 0, y: 0 }, R1: { x: 0, y: 0 }, C1: { x: 0, y: 0 }, R2: { x: 0, y: 0 },
  };
  const builtNoSch = buildMacroInputsFromScene(scene, { schematicCoords: collapsedSch });
  assert.equal(builtNoSch.meta.hasSch, false);

  // P1-12: ALL-FIXED board preserves lock_mask = all 1s and exact original positions!
  const allFixedScene = {
    ...scene,
    parts: parts.map((p) => ({ ...p, fixed: true })),
  };
  const disjointModuleMap = {
    J1: 'mod_j1', C2: 'mod_j1', R4: 'mod_j1',
    U1: 'mod_u1', C1: 'mod_u1', R1: 'mod_u1',
    Q1: 'mod_q1', R2: 'mod_q1', R3: 'mod_q1', R5: 'mod_q1',
  };
  const builtAllFixed = buildMacroInputsFromScene(allFixedScene, { moduleMap: disjointModuleMap });
  assert.equal(builtAllFixed.meta.allExplicitlyLocked, true);
  assert.ok(Array.from(builtAllFixed.tensors.find((t) => t.name === 'lock_mask').data).every((v) => v === 1));
  const allFixedRes = await runMacroFloorplanAdvisorDetailed(allFixedScene, {
    moduleMap: disjointModuleMap,
    legalizeWithRust: false,
  });
  assert.equal(allFixedRes.ok, true, `all-fixed failed: ${allFixedRes.reason}`);
  assert.ok(allFixedRes.advice.componentPredictions.every((p) => p.locked === true));
  const j1FixedPred = allFixedRes.advice.componentPredictions.find((p) => p.ref === 'J1');
  assert.equal(j1FixedPred.xMm, 2);
  assert.equal(j1FixedPred.yMm, 30);

  // Interleaved fixed modules (where fixed U1 sits inside mod_j1's fixed hull) MUST honestly report geometry_infeasible!
  const trappedFixedRes = await runMacroFloorplanAdvisorDetailed(allFixedScene, { legalizeWithRust: false });
  assert.equal(trappedFixedRes.ok, false);
  assert.equal(trappedFixedRes.status, 'geometry_infeasible');

  // P1-12: Explicit fixed part at x=0.1mm is NEVER clamped to edgeMarginMm=0.8mm!
  const edgeFixedScene = {
    ...scene,
    parts: parts.map((p) => (p.ref === 'J1' ? { ...p, xNm: Math.round(0.1 * MM), fixed: true } : p)),
  };
  const mockValidRegistry = {
    async isModelAvailable() { return true; },
    async inferModel() {
      const V = parts.length;
      const q = new Float32Array(V * 2);
      const pose = new Float32Array(V * 8);
      const halo = new Float32Array(V * 4);
      for (let i = 0; i < V; i++) {
        q[i * 2] = -0.1 + i * 0.02;
        q[i * 2 + 1] = -0.1 + (i % 3) * 0.05;
        pose[i * 8] = 1.0;
      }
      return {
        ok: true,
        latencyMs: 1,
        providerUsed: 'cpu',
        outputs: {
          q_pred: { dtype: 'float32', shape: [V, 2], data: q },
          pose_logits: { dtype: 'float32', shape: [V, 8], data: pose },
          halo_log_pred: { dtype: 'float32', shape: [V, 4], data: halo },
        },
      };
    },
  };
  const edgeFixedRes = await runMacroFloorplanAdvisorDetailed(edgeFixedScene, {
    moduleMap: disjointModuleMap,
    registry: mockValidRegistry,
    edgeMarginMm: 0.8,
    legalizeWithRust: false,
  });
  assert.equal(edgeFixedRes.ok, true, `edge-fixed failed: ${edgeFixedRes.reason}`);
  const predEdgeJ1 = edgeFixedRes.advice.componentPredictions.find((p) => p.ref === 'J1');
  assert.equal(predEdgeJ1.locked, true);
  assert.equal(predEdgeJ1.xMm, 0.1, 'Explicit fixed part at x=0.1mm must NOT be clamped to 0.8mm!');

  // P1-13: Distinguish unavailable vs inference_error (NaN halo / bad shape) vs geometry_infeasible (tiny board)
  const disabledReg = new NeuralModelRegistry({ disabled: true });
  const unavailRes = await runMacroFloorplanAdvisorDetailed(scene, { registry: disabledReg });
  await disabledReg.shutdown();
  assert.equal(unavailRes.ok, false);
  assert.equal(unavailRes.status, 'unavailable');

  const nanRegistry = {
    async isModelAvailable() { return true; },
    async inferModel() {
      const V = parts.length;
      const halo = new Float32Array(V * 4);
      halo[0] = Number.NaN;
      return {
        ok: true,
        latencyMs: 1,
        providerUsed: 'cpu',
        outputs: {
          q_pred: { dtype: 'float32', shape: [V, 2], data: new Float32Array(V * 2) },
          pose_logits: { dtype: 'float32', shape: [V, 8], data: new Float32Array(V * 8) },
          halo_log_pred: { dtype: 'float32', shape: [V, 4], data: halo },
        },
      };
    },
  };
  const nanRes = await runMacroFloorplanAdvisorDetailed(scene, { registry: nanRegistry });
  assert.equal(nanRes.ok, false);
  assert.equal(nanRes.status, 'inference_error');

  // Tiny 3x3mm board with 10x4mm component -> geometry_infeasible and draft lockable=false!
  const tinyScene = {
    ...scene,
    board: { minXNm: 0, minYNm: 0, maxXNm: 3 * MM, maxYNm: 3 * MM },
  };
  const tinyRes = await runMacroFloorplanAdvisorDetailed(tinyScene, {
    registry: mockValidRegistry,
    edgeMarginMm: 0.8,
    legalizeWithRust: false,
  });
  assert.equal(tinyRes.ok, false);
  assert.equal(tinyRes.status, 'geometry_infeasible');

  const tinyDraft = await buildMacroFloorplanDraft(tinyScene, null, {
    registry: mockValidRegistry,
    edgeMarginMm: 0.8,
    legalizeWithRust: false,
  });
  assert.equal(tinyDraft.feasible, false);
  assert.equal(tinyDraft.lockable, false);
});

// ============================================================================
// 5. P1-07 + P2-07: Passive Array Missing Parts, Empty Scope, Fixed U10 Immutability & Toroid Diagnostics
// ============================================================================

test('P1-07 + P2-07: passiveArrayPlacer rejects empty refs & 6-expected-4-supplied, keeps fixed U10 immutable as obstacle, enforces clearance & toroid diagnostics', () => {
  const workOrder = {
    moduleId: 'mod_bpf_6',
    archetype: 'hybrid_bank',
    refs: ['U9', 'U10', 'L2', 'L4', 'C20', 'C21'],
    dnpRefs: [],
    regionBox: { minXMm: 0, minYMm: 0, maxXMm: 90, maxYMm: 90 },
    boundaryPorts: [
      { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
      { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
    ],
    subUnits: [],
    layoutGuidelines: [],
  };

  const fullParts = [
    makeSwitchPlacerPart('U9', { xMm: 45, yMm: 78, commonNet: 'ANT', chNets: ['CH1_IN', 'CH2_IN'] }),
    makeSwitchPlacerPart('U10', { xMm: 45, yMm: 50, rotationDeg: 0, fixed: true, commonNet: 'BPF_OUT', chNets: ['CH1_OUT', 'CH2_OUT'] }),
    makeTwoPinPlacerPart('L2', 'CH1_IN', 'CH1_MID', { widthMm: 12, heightMm: 6, isToroid: true }),
    makeTwoPinPlacerPart('C20', 'CH1_MID', 'CH1_OUT', { widthMm: 2.0, heightMm: 1.2 }),
    makeTwoPinPlacerPart('L4', 'CH2_IN', 'CH2_MID', { widthMm: 12, heightMm: 6, isToroid: true }),
    makeTwoPinPlacerPart('C21', 'CH2_MID', 'CH2_OUT', { widthMm: 2.0, heightMm: 1.2 }),
  ];

  // Reject empty workOrder.refs!
  const emptyRes = planPassiveArrayLayout({ ...workOrder, refs: [] }, fullParts, []);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.failureCode, 'empty_workorder_scope');

  // Reject 6 expected vs 4 supplied!
  const missingRes = planPassiveArrayLayout(workOrder, fullParts.slice(0, 4), []);
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.failureCode, 'missing_expected_parts');
  assert.deepEqual(missingRes.missingExpectedRefs.sort(), ['C21', 'L4']);

  // Reject duplicate supplied parts!
  const dupRes = planPassiveArrayLayout(workOrder, [...fullParts, fullParts[0]], []);
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.failureCode, 'duplicate_ref');

  // Reject netlist mismatch between part pins and external nets!
  const conflictRes = planPassiveArrayLayout(workOrder, fullParts, [
    { name: 'WRONG_NET', pins: [{ ref: 'L2', pin: '1' }] },
  ]);
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.failureCode, 'netlist_mismatch');

  // Fixed U10 at y=50 MUST stay at EXACT (45, 50, rot=0) without moving, with 100% coverage & 0 collisions/clearance violations!
  const fixedU10Res = planPassiveArrayLayout(workOrder, fullParts, []);
  assert.equal(fixedU10Res.ok, true, `fixed U10 layout failed: ${fixedU10Res.message}`);
  assert.equal(fixedU10Res.metrics.placedActiveCount, 6);
  assert.equal(fixedU10Res.metrics.activeCoverageRatio, 1);
  assert.equal(fixedU10Res.metrics.collisionCount, 0);
  assert.equal(fixedU10Res.metrics.clearanceViolationCount, 0);
  const placedU10 = fixedU10Res.placements.find((p) => p.ref === 'U10');
  assert.equal(placedU10.xMm, 45);
  assert.equal(placedU10.yMm, 50, 'Fixed U10 yMm MUST remain strictly 50 (never shifted to 52.15!)');
  assert.equal(placedU10.rotationDeg, 0);
  assert.equal(placedU10.fixed, true);
  // P2-07 diagnostic lists non-grid-adjacent toroid pair (L2 <-> L4 across wings)
  assert.ok(Array.isArray(fixedU10Res.uncoveredToroidPairs));
  assert.ok(fixedU10Res.uncoveredToroidPairs.length >= 1);
});

// ============================================================================
// 6. P1-06 + P1-08: Local Layout ic_star WorkOrder Constraints & Dedicated Passive Array Confirm Ticket
// ============================================================================

test('P1-06: ic_star workOrder restricts active whitelist, excludes DNP, preserves out-of-order obstacle, and rejects rotated out-of-regionBox moves', async () => {
  const u1 = makeBody({
    id: 'u1', ref: 'U1', name: 'MCU', xMm: 25, yMm: 25, wMm: 6, hMm: 6,
    pins: [
      makePin('u1', 1, 'SIG1', 28, 25),
      makePin('u1', 2, 'SIG2', 28, 27),
      makePin('u1', 3, 'GND', 22, 25),
    ],
  });
  // Active passive in workOrder (staged outside board as peripheralScope expects)
  const r1 = makeBody({
    id: 'r1', ref: 'R1', name: '10k', xMm: 110, yMm: 25, wMm: 2, hMm: 1,
    pins: [makePin('r1', 1, 'SIG1', 109.2, 25), makePin('r1', 2, 'GND', 110.8, 25)],
  });
  // Out-of-order passive on another net of U1 (NOT in workOrder.refs!)
  const r99 = makeBody({
    id: 'r99', ref: 'R99', name: '10k', xMm: 115, yMm: 28, wMm: 2, hMm: 1,
    pins: [makePin('r99', 1, 'SIG2', 114.2, 28), makePin('r99', 2, 'GND', 115.8, 28)],
  });
  // DNP part listed in dnpRefs
  const cDnp = makeBody({
    id: 'cdnp', ref: 'C99', name: '100nF', xMm: 120, yMm: 25, wMm: 2, hMm: 1, addIntoBom: false,
    pins: [makePin('cdnp', 1, 'SIG1', 119.2, 25), makePin('cdnp', 2, 'GND', 120.8, 25)],
  });

  const scene = {
    target: { project: 'p-ic', pcb: 'pcb-ic', tab: 'tab-1' },
    // Polluted selection includes out-of-order R99 and DNP C99!
    selected: ['u1', 'r1', 'r99', 'cdnp'],
    board: { minXNm: 0, minYNm: 0, maxXNm: 100 * MM, maxYNm: 80 * MM },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    parts: [u1, r1, r99, cDnp],
  };

  const workOrder = {
    moduleId: 'mod_mcu',
    archetype: 'ic_star',
    refs: ['U1', 'R1'],
    dnpRefs: ['C99'],
    regionBox: { minXMm: 10, minYMm: 10, maxXMm: 45, maxYMm: 45 },
    boundaryPorts: [],
    subUnits: [],
    layoutGuidelines: [],
  };

  const dispatched = await planModuleByWorkOrder(scene, workOrder, { microConfig: { enabled: false } });
  assert.equal(dispatched.engine, 'micro_relaxed');
  const movedRefs = dispatched.plan.moves.map((m) => m.ref);
  assert.ok(!movedRefs.includes('R99'), 'Out-of-order ref R99 MUST NEVER be moved');
  assert.ok(!movedRefs.includes('C99'), 'DNP ref C99 MUST NEVER be moved');
  validateProposalAgainstWorkOrder(scene, dispatched.plan, workOrder);

  // Moving R1 with 90° rotation outside regionBox (to x=50mm > maxX=45mm) MUST be rejected!
  assert.throws(() => {
    validateProposalAgainstWorkOrder(
      scene,
      {
        anchor: 'u1',
        moves: [{ id: 'r1', ref: 'R1', net: 'SIG1', pin: '1', target: '1', dxNm: -60 * MM, dyNm: 0, turn: 90 }],
        skipped: [],
      },
      workOrder,
    );
  }, /越界|regionBox/);
});

test('P1-08: passive_array preview issues dedicated confirmation ticket ONLY on ok=true, rejects failures without ticket, and confirms dual-IC + toroids with empty selection inside canvas lock', async () => {
  const stamp = createHash('sha256').update('array-scene-v1').digest('hex');
  const makeArrayScene = () => ({
    target: { project: 'p-arr', pcb: 'pcb-arr-001', tab: 'tab-arr' },
    selected: [], // Empty editor selection (previously rejected by peripheralScope!)
    board: { minXNm: 0, minYNm: 0, maxXNm: 120 * MM, maxYNm: 100 * MM },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    parts: [
      makeBody({
        id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 10, yMm: 10, wMm: 6.4, hMm: 5.2,
        pins: [
          makePin('u9', 7, 'ANT', 10, 12.2),
          makePin('u9', 1, 'CH1_IN', 7.4, 11),
          makePin('u9', 2, 'CH2_IN', 12.6, 11),
          makePin('u9', 16, 'A5V', 10, 7.8),
          makePin('u9', 8, 'AGND', 7.4, 9),
        ],
      }),
      makeBody({
        id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 20, yMm: 10, wMm: 6.4, hMm: 5.2,
        pins: [
          makePin('u10', 7, 'BPF_OUT', 20, 7.8),
          makePin('u10', 1, 'CH1_OUT', 17.4, 9),
          makePin('u10', 2, 'CH2_OUT', 22.6, 9),
          makePin('u10', 16, 'A5V', 20, 12.2),
          makePin('u10', 8, 'AGND', 17.4, 11),
        ],
      }),
      makeBody({
        id: 'l2', ref: 'L2', name: 'T50-2', xMm: 35, yMm: 10, wMm: 12.0, hMm: 6.0,
        pins: [makePin('l2', 1, 'CH1_IN', 30.8, 10), makePin('l2', 2, 'CH1_MID', 39.2, 10)],
      }),
      makeBody({
        id: 'c20', ref: 'C20', name: '0603', xMm: 50, yMm: 10, wMm: 2.0, hMm: 1.2,
        pins: [makePin('c20', 1, 'CH1_MID', 49.3, 10), makePin('c20', 2, 'CH1_OUT', 50.7, 10)],
      }),
      makeBody({
        id: 'l4', ref: 'L4', name: 'T50-2', xMm: 65, yMm: 10, wMm: 12.0, hMm: 6.0,
        pins: [makePin('l4', 1, 'CH2_IN', 60.8, 10), makePin('l4', 2, 'CH2_MID', 69.2, 10)],
      }),
      makeBody({
        id: 'c21', ref: 'C21', name: '0603', xMm: 80, yMm: 10, wMm: 2.0, hMm: 1.2,
        pins: [makePin('c21', 1, 'CH2_MID', 79.3, 10), makePin('c21', 2, 'CH2_OUT', 80.7, 10)],
      }),
    ],
  });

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
  const canvasState = structuredClone(makeArrayScene());
  let docRev = 1;
  let activeGroupSnapshot = null;
  let groupSeq = 0;
  let captureCalls = 0;
  let applyCalls = 0;
  let modifyCalls = 0;
  let commitCalls = 0;
  const appliedPayloads = [];
  let lockCalls = 0;

  const makeCompHandle = (p) => ({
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
    getState_Pads: () =>
      p.pins.map((pin) => ({
        primitiveId: pin.id,
        padNumber: pin.number,
        net: pin.net,
      })),
  });

  const mockEda = {
    dmt_SelectControl: {
      async getCurrentDocumentInfo() {
        return {
          documentType: 3,
          parentProjectUuid: canvasState.target.project,
          uuid: canvasState.target.pcb,
          tabId: canvasState.target.tab,
        };
      },
    },
    dmt_Pcb: {
      async getCurrentPcbInfo() {
        return { uuid: canvasState.target.pcb, parentProjectUuid: canvasState.target.project };
      },
    },
    pcb_SelectControl: {
      async getAllSelectedPrimitives_PrimitiveId() {
        return canvasState.selected.slice();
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
    sys_FileManager: {
      async getDocumentSource() {
        const lines = [
          `{"type":"DOCHEAD"}||${JSON.stringify({ uuid: canvasState.target.pcb, docType: 'PCB', rev: docRev })}|`,
        ];
        for (const p of canvasState.parts) {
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
        const b = canvasState.board;
        return [
          {
            getState_PrimitiveId: () => canvasState.outlineId,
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
            primitiveId: canvasState.outlineId,
            type: 'Polyline',
            layerId: 11,
            locked: false,
            bbox: toBbox(canvasState.board),
          },
        ];
        for (const p of canvasState.parts) {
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
      async getAll() {
        return canvasState.parts.map(makeCompHandle);
      },
      async get(id) {
        const found = canvasState.parts.find((p) => p.id === id);
        return found ? makeCompHandle(found) : null;
      },
      async modify(id, patch) {
        const p = canvasState.parts.find((item) => item.id === id);
        if (!p) throw new Error(`Component not found: ${id}`);
        const newXNm = Math.round(patch.x * NM);
        const newYNm = Math.round(patch.y * NM);
        const dx = newXNm - p.xNm;
        const dy = newYNm - p.yNm;
        const turn =
          patch.rotation !== undefined ? (((patch.rotation - p.rotation) % 360) + 360) % 360 : 0;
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
        docRev += 1;
        modifyCalls += 1;
        return true;
      },
    },
    pcb_Document: {
      async beginCommandGroup() {
        activeGroupSnapshot = structuredClone(canvasState.parts);
        groupSeq += 1;
        return { groupId: `grp-${groupSeq}` };
      },
      async commitCommandGroup() {
        activeGroupSnapshot = null;
        commitCalls += 1;
        return true;
      },
      async rollbackCommandGroup() {
        if (activeGroupSnapshot) {
          canvasState.parts = activeGroupSnapshot;
          activeGroupSnapshot = null;
        }
        return true;
      },
    },
  };

  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const mockCli = {
    async callCliCommand(cmd, input) {
      if (cmd === 'session.list') {
        return [{ sessionId: 'sess-1', status: 'alive', headless: false, title: 'JLCEDA' }];
      }
      if (cmd === 'invoke') {
        const code = String(input.code ?? '');
        if (code.includes('piLayout.capture')) captureCalls += 1;
        if (code.includes('piLayout.apply')) {
          applyCalls += 1;
          appliedPayloads.push(input.args);
        }
        const fn = new AsyncFunction('eda', '__CLI__', code);
        return await fn(mockEda, { args: input.args });
      }
      throw new Error(`Unexpected cli command: ${cmd}`);
    },
  };

  const lock = async (fn) => {
    lockCalls += 1;
    return await fn();
  };

  const layout = createPcbLayout(mockCli, lock);

  // Case 1: Undersized regionBox -> preview returns diagnostics and ticket: null (NEVER issues ticket on failure!)
  const badOrder = {
    moduleId: 'mod_bpf_fail',
    archetype: 'hybrid_bank',
    refs: ['U9', 'U10', 'L2', 'L4', 'C20', 'C21'],
    dnpRefs: [],
    regionBox: { minXMm: 10, minYMm: 10, maxXMm: 20, maxYMm: 20 }, // way too small!
    boundaryPorts: [
      { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
      { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
    ],
    subUnits: [],
    layoutGuidelines: [],
  };
  const failPreview = await layout({ action: 'preview', session: 'sess-1', workOrder: badOrder });
  assert.equal(failPreview.ticket, null, 'Failed passive_array preview MUST NOT issue a confirmation ticket');
  assert.equal(failPreview.ok, false);
  assert.equal(failPreview.arrayDiagnostics.failureCode, 'region_too_small');

  // Case 2: Valid 2B hybrid_bank workOrder (dual ICs U9/U10 + toroids L2/L4 + caps C20/C21, empty selection!)
  const goodOrder = {
    ...badOrder,
    moduleId: 'mod_bpf_ok',
    regionBox: { minXMm: 5, minYMm: 5, maxXMm: 115, maxYMm: 95 },
  };
  const okPreview = await layout({ action: 'preview', session: 'sess-1', workOrder: goodOrder });
  assert.ok(okPreview.ticket, 'Valid passive_array preview MUST issue a dedicated confirmation ticket');
  assert.equal(okPreview.ticketKind, 'passive_array');
  assert.equal(okPreview.arrayMeta.geometrySummary.ok, true);
  assert.match(okPreview.arrayMeta.stamp, /^[0-9a-f]{64}$/);
  assert.equal(okPreview.review.moves.length, 6);

  // Confirm inside canvas lock -> executes REAL apply.iife.js against simulated EDA canvas!
  const beforeConfirmLocks = lockCalls;
  const confirmRes = await layout({ action: 'confirm', ticket: okPreview.ticket });
  assert.equal(confirmRes.count, 6);
  assert.equal(confirmRes.ticketKind, 'passive_array');
  assert.equal(confirmRes.moduleId, 'mod_bpf_ok');
  assert.ok(lockCalls > beforeConfirmLocks, 'Confirm MUST execute inside canvas lock');
  assert.equal(appliedPayloads.length, 1);
  assert.equal(applyCalls, 1, 'Real apply.iife.js MUST execute once');
  assert.equal(modifyCalls, 6, 'Simulated EDA canvas MUST receive 6 real component modifications');
  assert.equal(commitCalls, 1, 'Simulated EDA canvas MUST commit 1 command group with pre/post readback');
  assert.ok(captureCalls >= 2, 'Capture IIFE MUST execute for preview and confirm readback');

  // Replay of already-retired ticket MUST fail
  await assert.rejects(() => layout({ action: 'confirm', ticket: okPreview.ticket }), /过期|使用/);

  // Direct verification that pcbApply exports the array mode signature cleanly
  assert.equal(typeof applyPcbPlacement, 'function');
});


// ============================================================================
// 8. V2-P0-02: Nested identity.boardRevision, Cross-Board Scene, Strict dispatchEpoch
// ============================================================================

test('V2-P0-02: rejects nested stale identity.boardRevision, conflicting revisions, cross-board scene.target, and stale dispatchEpoch on complete/submitDigest/fail', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p0-02-'));
  try {
    const idA = { workspacePath: path.join(tmpDir, 'wsA'), projectUuid: 'proj-A', pcbUuid: 'pcb-A', boardRevision: 'rev-A1' };
    const reg = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });

    // Initialize Board A at rev-A1 -> p1_ready
    const briefOk = reg.executeAction(idA, 'mark_brief_ready', {
      identity: idA,
      payload: { briefReady: true, blockingDriftCount: 0 },
    });
    assert.equal(briefOk.ok, true);
    assert.equal(briefOk.snapshot.phase, 'p1_ready');
    assert.equal(briefOk.snapshot.boardRevision, 'rev-A1');

    // Counterexample 1: Stale rev-A0 ONLY in nested identity.boardRevision (no top-level boardRevision) -> MUST reject!
    const idAStale = { ...idA, boardRevision: 'rev-A0' };
    const nestedStale = reg.executeAction(idAStale, 'start_floorplan', {
      identity: idAStale,
    });
    assert.equal(nestedStale.ok, false, 'Stale nested identity.boardRevision MUST be rejected');
    assert.equal(nestedStale.actionResult.code, 'board_revision_mismatch');
    assert.equal(nestedStale.snapshot.phase, 'p1_ready', 'Phase must NOT advance on stale nested boardRevision');

    // Counterexample 2: Top-level rev-A1 conflicts with nested identity.boardRevision=rev-A0 -> MUST reject!
    const conflictRev = reg.executeAction(idA, 'start_floorplan', {
      boardRevision: 'rev-A1',
      identity: idAStale,
    });
    assert.equal(conflictRev.ok, false, 'Conflicting top-level vs nested boardRevision MUST be rejected');
    assert.equal(conflictRev.actionResult.code, 'board_revision_mismatch');

    // Advance cleanly with rev-A1 and lock a verified work order
    assert.equal(reg.executeAction(idA, 'start_floorplan', { identity: idA }).ok, true);
    const ordersA = [
      {
        moduleId: 'mod_a',
        archetype: 'ic_star',
        refs: ['U1', 'C1'],
        dnpRefs: [],
        regionBox: { minXMm: 0, minYMm: 0, maxXMm: 40, maxYMm: 40 },
        boundaryPorts: [{ net: 'SIG1', edge: 'E', direction: 'out', signalClass: 'misc' }],
        subUnits: [],
        layoutGuidelines: [],
      },
    ];
    assert.equal(reg.recordVerifiedWorkOrders(idA, ordersA, { boardRevision: 'rev-A1' }).ok, true);
    assert.equal(reg.executeAction(idA, 'lock_floorplan', { identity: idA, workOrders: ordersA }).ok, true);

    // Counterexample 3: Cross-board scene.target = proj-B/pcb-B sent to Board A -> MUST reject!
    const crossBoardScene = {
      target: { project: 'proj-B', pcb: 'pcb-B', tab: 'tab-B' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: 60 * MM, maxYNm: 60 * MM },
      outlineId: 'outline',
      silk: [],
      obstacles: [],
      parts: [
        makeBody({ id: 'u1', ref: 'U1', name: 'STM32', xMm: 20, yMm: 20, wMm: 6, hMm: 6, pins: [makePin('u1', 1, 'SIG1', 23, 20)] }),
        makeBody({ id: 'c1', ref: 'C1', name: '0603', xMm: 26, yMm: 20, wMm: 2, hMm: 1, pins: [makePin('c1', 1, 'SIG1', 25, 20)] }),
      ],
    };
    const sceneCheck = validateSceneMatchesIdentity(crossBoardScene, idA);
    assert.equal(sceneCheck.ok, false);
    assert.equal(sceneCheck.code, 'scene_identity_mismatch');

    const schedA = reg.get(idA);
    const crossExec = await executeWorkOrderWithGate({
      scheduler: schedA,
      scene: crossBoardScene,
      moduleId: 'mod_a',
      boardRevision: 'rev-A1',
    });
    assert.equal(crossExec.ok, false, 'Cross-board scene MUST be blocked by executeWorkOrderWithGate');
    assert.equal(crossExec.code, 'scene_identity_mismatch');
    assert.equal(schedA.getModuleGateState('mod_a').status, 'pending', 'Rejected cross-board call must NOT dispatch');

    // Counterexample 4: Omitting dispatchEpoch AND stale dispatchEpoch=1 rejected across complete_local, submit_module_digest, and fail_local!
    const d1 = reg.executeAction(idA, 'dispatch_local', { identity: idA, moduleId: 'mod_a' });
    assert.equal(d1.ok, true);
    assert.equal(d1.actionResult.dispatchEpoch, 1);

    // V3 V2-P0-02: Omitting dispatchEpoch on fail_local MUST be rejected!
    const omitEpochFail = reg.executeAction(idA, 'fail_local', { identity: idA, moduleId: 'mod_a', reason: 'omit_epoch' });
    assert.equal(omitEpochFail.ok, false, 'Omitting dispatchEpoch on fail_local MUST be rejected');
    assert.equal(omitEpochFail.actionResult.code, 'dispatch_epoch_mismatch');
    assert.equal(schedA.getModuleGateState('mod_a').status, 'running', 'Module must stay running after rejected fail_local');

    assert.equal(
      reg.executeAction(idA, 'fail_local', { identity: idA, moduleId: 'mod_a', dispatchEpoch: 1, reason: 'retry_test' }).ok,
      true,
    );
    const d2 = reg.executeAction(idA, 'dispatch_local', { identity: idA, moduleId: 'mod_a' });
    assert.equal(d2.ok, true);
    assert.equal(d2.actionResult.dispatchEpoch, 2);

    const digestFile = path.join(tmpDir, 'wsA', 'prev.yaml');
    fs.mkdirSync(path.dirname(digestFile), { recursive: true });
    fs.writeFileSync(digestFile, 'moduleId: mod_a\nboardRevision: rev-A1\ndispatchEpoch: 2\nplacedRefs: [U1, C1]\n', 'utf8');

    const omitEpochComplete = reg.executeAction(idA, 'complete_local', {
      identity: idA,
      moduleId: 'mod_a',
      digestExported: true,
      digestPath: 'prev.yaml',
      blockedExitPorts: 0,
    });
    assert.equal(omitEpochComplete.ok, false, 'Omitting dispatchEpoch on complete_local MUST be rejected');
    assert.equal(omitEpochComplete.actionResult.code, 'dispatch_epoch_mismatch');

    const staleComplete = reg.executeAction(idA, 'complete_local', {
      identity: idA,
      moduleId: 'mod_a',
      dispatchEpoch: 1,
      digestExported: true,
      digestPath: 'prev.yaml',
      blockedExitPorts: 0,
    });
    assert.equal(staleComplete.ok, false);
    assert.equal(staleComplete.actionResult.code, 'dispatch_epoch_mismatch');

    const staleSubmit = reg.executeAction(idA, 'submit_module_digest', {
      identity: idA,
      moduleId: 'mod_a',
      dispatchEpoch: 1,
      digestExported: true,
      digestPath: 'prev.yaml',
      blockedExitPorts: 0,
    });
    assert.equal(staleSubmit.ok, false, 'Stale epoch=1 submit_module_digest MUST be rejected');
    assert.equal(staleSubmit.actionResult.code, 'dispatch_epoch_mismatch');

    const staleFail = reg.executeAction(idA, 'fail_local', {
      identity: idA,
      moduleId: 'mod_a',
      dispatchEpoch: 1,
      reason: 'stale_fail',
    });
    assert.equal(staleFail.ok, false, 'Stale epoch=1 fail_local MUST be rejected');
    assert.equal(staleFail.actionResult.code, 'dispatch_epoch_mismatch');

    const nonIntEpoch = reg.executeAction(idA, 'fail_local', {
      identity: idA,
      moduleId: 'mod_a',
      dispatchEpoch: '2',
      reason: 'bad_type',
    });
    assert.equal(nonIntEpoch.ok, false, 'Non-integer string dispatchEpoch MUST be rejected');
    assert.equal(nonIntEpoch.actionResult.code, 'dispatch_epoch_mismatch');

    // V3 V2-P0-02: sync_board_revision with invalidateOnChange:false MUST STILL invalidate old state & survive reload!
    const syncNoInv = reg.executeAction(idA, 'sync_board_revision', {
      identity: idA,
      boardRevision: 'rev-A2',
      invalidateOnChange: false,
    });
    assert.equal(syncNoInv.ok, true);
    assert.equal(syncNoInv.actionResult.invalidated, true);
    assert.equal(syncNoInv.snapshot.boardRevision, 'rev-A2');
    assert.equal(syncNoInv.snapshot.phase, 'awaiting_brief');
    assert.equal(syncNoInv.snapshot.modules.length, 0);
    const regReload = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });
    const reloadedA = regReload.get(idA);
    assert.equal(reloadedA.getSnapshot().boardRevision, 'rev-A2');
    assert.equal(reloadedA.getSnapshot().phase, 'awaiting_brief');
    assert.equal(reloadedA.getSnapshot().modules.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. V2-P0-03: No-Brief lockable=false, Drifted U99 Bare Lock Blocked, Preview Cannot Replace Locked Box
// ============================================================================

test('V2-P0-03: unverified_no_brief is lockable=false, U99 drifted draft cannot be bare-locked, and preview/executeWorkOrder reject wider box replacement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p0-03-'));
  try {
    const stamp = createHash('sha256').update('v2-p0-03-scene').digest('hex');
    const scene = {
      target: { project: 'proj-p03', pcb: 'pcb-p03', tab: 'tab-p03' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: 120 * MM, maxYNm: 100 * MM },
      outlineId: 'outline',
      silk: [],
      obstacles: [],
      parts: [
        makeBody({
          id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 10, yMm: 10, wMm: 6.4, hMm: 5.2,
          pins: [makePin('u9', 7, 'ANT', 10, 12.2), makePin('u9', 1, 'CH1_IN', 7.4, 11), makePin('u9', 16, 'A5V', 10, 7.8)],
        }),
        makeBody({
          id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 20, yMm: 10, wMm: 6.4, hMm: 5.2,
          pins: [makePin('u10', 7, 'BPF_OUT', 20, 7.8), makePin('u10', 1, 'CH1_OUT', 17.4, 9), makePin('u10', 16, 'A5V', 20, 12.2)],
        }),
        makeBody({
          id: 'l2', ref: 'L2', name: 'T50-2', xMm: 35, yMm: 10, wMm: 12.0, hMm: 6.0,
          pins: [makePin('l2', 1, 'CH1_IN', 30.8, 10), makePin('l2', 2, 'CH1_OUT', 39.2, 10)],
        }),
      ],
    };

    const disabledReg = new NeuralModelRegistry({ disabled: true });
    // 1. No brief -> baselineStatus='unverified_no_brief' AND lockable===false!
    const noBriefDraft = await buildMacroFloorplanDraft(scene, null, {
      moduleMap: { U9: 'mod_bpf', U10: 'mod_bpf', L2: 'mod_bpf' },
      registry: disabledReg,
    });
    assert.equal(noBriefDraft.baselineStatus, 'unverified_no_brief');
    assert.equal(noBriefDraft.lockable, false, 'unverified_no_brief MUST strictly set lockable=false');

    // 2. Drifted brief with missing U99 -> baselineStatus='failed', lockable=false
    const driftedBrief = {
      schema_version: 'pcb-brief/v1',
      source: 'human_schematic',
      project_name: 'DriftTest',
      modules: [
        { id: 'mod_bpf', name: 'BPF', role: 'rf', anchor_refs: ['U9', 'U10'], power_domains: ['A5V'] },
        { id: 'mod_missing', name: 'Missing', role: 'mcu', anchor_refs: ['U99'], power_domains: ['A5V'] },
      ],
      nets: [],
      decoupling_and_peripherals: [],
      pin_functions: [],
      uncertain_items: [],
    };
    const driftedDraft = await buildMacroFloorplanDraft(scene, driftedBrief, {
      moduleMap: { U9: 'mod_bpf', U10: 'mod_bpf', L2: 'mod_bpf' },
      registry: disabledReg,
    });
    await disabledReg.shutdown();
    assert.equal(driftedDraft.baselineStatus, 'failed');
    assert.equal(driftedDraft.lockable, false);

    // 3. Bare lock_floorplan on Registry with driftedDraft.workOrders (without lockable:false) -> MUST reject!
    const id = { workspacePath: tmpDir, projectUuid: 'proj-p03', pcbUuid: 'pcb-p03', boardRevision: 'rev-1' };
    const reg = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });
    assert.equal(reg.executeAction(id, 'mark_brief_ready', { identity: id, payload: { briefReady: true, blockingDriftCount: 0 } }).ok, true);
    assert.equal(reg.executeAction(id, 'start_floorplan', { identity: id }).ok, true);

    const bareLock = reg.executeAction(id, 'lock_floorplan', {
      identity: id,
      workOrders: driftedDraft.workOrders,
    });
    assert.equal(bareLock.ok, false, 'Bare lock of unverified drifted workOrders MUST be rejected');
    assert.equal(bareLock.actionResult.code, 'unverified_work_orders');
    assert.equal(bareLock.snapshot.phase, 'p1_floorplan');

    // Even supplying drifted inline reconcileBaseline (with missing U99) MUST reject!
    const inlineDriftedLock = reg.executeAction(id, 'lock_floorplan', {
      identity: id,
      workOrders: driftedDraft.workOrders,
      reconcileBaseline: {
        briefModules: [
          { moduleId: 'mod_bpf', refs: ['U9', 'U10', 'L2'] },
          { moduleId: 'mod_missing', refs: ['U99'] },
        ],
        pcbParts: [
          { ref: 'U9', footprint: 'TSSOP-16' },
          { ref: 'U10', footprint: 'TSSOP-16' },
          { ref: 'L2', footprint: 'T50-2' },
        ],
        boardOutline: { minXMm: 0, minYMm: 0, maxXMm: 120, maxYMm: 100 },
      },
    });
    assert.equal(inlineDriftedLock.ok, false);
    assert.equal(inlineDriftedLock.actionResult.code, 'reconcile_verification_failed');

    // 4. Lock narrow box [10,10]-[20,20] cleanly via recordVerifiedWorkOrders -> preview with wider box [5,5]-[115,95] MUST be rejected!
    const lockedNarrow = {
      moduleId: 'mod_bpf_fail',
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
    const widerSpoof = {
      ...lockedNarrow,
      regionBox: { minXMm: 5, minYMm: 5, maxXMm: 115, maxYMm: 95 },
    };

    // V3 V2-P0-03: Public executeAction('record_verified_workorders') MUST BE FORBIDDEN (cannot self-certify failed U99 draft)!
    const selfCertifyAttempt = reg.executeAction(id, 'record_verified_workorders', {
      identity: id,
      workOrders: [lockedNarrow],
    });
    assert.equal(selfCertifyAttempt.ok, false, 'Public record_verified_workorders action MUST be hard-rejected');
    assert.equal(selfCertifyAttempt.actionResult.code, 'forbidden_internal_action');

    // Tampered order after internal server recordVerifiedWorkOrders MUST also be rejected by lock_floorplan!
    assert.equal(reg.recordVerifiedWorkOrders(id, [lockedNarrow], { boardRevision: 'rev-1' }).ok, true);
    const tamperedLock = reg.executeAction(id, 'lock_floorplan', { identity: id, workOrders: [widerSpoof] });
    assert.equal(tamperedLock.ok, false);
    assert.equal(tamperedLock.actionResult.code, 'unverified_work_orders');

    // Lock the authentic narrow order
    assert.equal(reg.executeAction(id, 'lock_floorplan', { identity: id, workOrders: [lockedNarrow] }).ok, true);

    const directMatch = assertWorkOrderMatchesLocked(widerSpoof, lockedNarrow);
    assert.equal(directMatch.ok, false);
    assert.equal(directMatch.code, 'work_order_mismatch_locked');

    const sched = reg.get(id);
    const mockCli = {
      async callCliCommand(cmd, input) {
        if (cmd === 'session.list') return [{ sessionId: 'sess-1', status: 'alive', headless: false, title: 'JLCEDA' }];
        if (cmd === 'invoke' && input.code.includes('piLayout.capture')) return { scene, stamp };
        throw new Error(`Unexpected cli command: ${cmd}`);
      },
    };
    const layout = createPcbLayout(mockCli, (fn) => fn(), undefined, undefined, undefined, undefined, undefined, { gateRegistry: reg });

    await assert.rejects(
      () =>
        layout.previewWithGate({
          scheduler: sched,
          identity: id,
          moduleId: 'mod_bpf_fail',
          boardRevision: 'rev-1',
          body: { session: 'sess-1', workOrder: widerSpoof },
        }),
      /work_order_mismatch_locked/,
      'Preview MUST reject custom workOrder expanding locked narrow regionBox!',
    );

    const spoofExec = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_bpf_fail',
      workOrder: widerSpoof,
      boardRevision: 'rev-1',
    });
    assert.equal(spoofExec.ok, false);
    assert.equal(spoofExec.code, 'work_order_mismatch_locked');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 10. V2-P0-04: Reset & Rev-Change Immediately Revoke Tickets + In-Lock Pre-Apply Gate Check => 0 CLI Applies
// ============================================================================

test('V2-P0-04: resetBoard & syncBoardRevision immediately revoke tickets and in-lock preApplyGateCheck ensures 0 CLI apply calls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p0-04-'));
  try {
    const stamp = createHash('sha256').update('v2-p0-04-unchanged-stamp').digest('hex');
    const makeArrScene = () => ({
      target: { project: 'p-arr-v2', pcb: 'pcb-arr-v2', tab: 'tab-arr-v2' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: 120 * MM, maxYNm: 100 * MM },
      outlineId: 'outline',
      silk: [],
      obstacles: [],
      parts: [
        makeBody({
          id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 10, yMm: 10, wMm: 6.4, hMm: 5.2,
          pins: [
            makePin('u9', 7, 'ANT', 10, 12.2),
            makePin('u9', 1, 'CH1_IN', 7.4, 11),
            makePin('u9', 2, 'CH2_IN', 12.6, 11),
            makePin('u9', 16, 'A5V', 10, 7.8),
            makePin('u9', 8, 'AGND', 7.4, 9),
          ],
        }),
        makeBody({
          id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 20, yMm: 10, wMm: 6.4, hMm: 5.2,
          pins: [
            makePin('u10', 7, 'BPF_OUT', 20, 7.8),
            makePin('u10', 1, 'CH1_OUT', 17.4, 9),
            makePin('u10', 2, 'CH2_OUT', 22.6, 9),
            makePin('u10', 16, 'A5V', 20, 12.2),
            makePin('u10', 8, 'AGND', 17.4, 11),
          ],
        }),
        makeBody({ id: 'l2', ref: 'L2', name: 'T50-2', xMm: 35, yMm: 10, wMm: 12.0, hMm: 6.0, pins: [makePin('l2', 1, 'CH1_IN', 30.8, 10), makePin('l2', 2, 'CH1_MID', 39.2, 10)] }),
        makeBody({ id: 'c20', ref: 'C20', name: '0603', xMm: 50, yMm: 10, wMm: 2.0, hMm: 1.2, pins: [makePin('c20', 1, 'CH1_MID', 49.3, 10), makePin('c20', 2, 'CH1_OUT', 50.7, 10)] }),
        makeBody({ id: 'l4', ref: 'L4', name: 'T50-2', xMm: 65, yMm: 10, wMm: 12.0, hMm: 6.0, pins: [makePin('l4', 1, 'CH2_IN', 60.8, 10), makePin('l4', 2, 'CH2_MID', 69.2, 10)] }),
        makeBody({ id: 'c21', ref: 'C21', name: '0603', xMm: 80, yMm: 10, wMm: 2.0, hMm: 1.2, pins: [makePin('c21', 1, 'CH2_MID', 79.3, 10), makePin('c21', 2, 'CH2_OUT', 80.7, 10)] }),
      ],
    });

    const goodOrder = {
      moduleId: 'mod_bpf_ok',
      archetype: 'hybrid_bank',
      refs: ['U9', 'U10', 'L2', 'L4', 'C20', 'C21'],
      dnpRefs: [],
      regionBox: { minXMm: 5, minYMm: 5, maxXMm: 115, maxYMm: 95 },
      boundaryPorts: [
        { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
        { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
      ],
      subUnits: [],
      layoutGuidelines: [],
    };

    let applyCalls = 0;
    const mockCli = {
      async callCliCommand(cmd, input) {
        if (cmd === 'session.list') return [{ sessionId: 'sess-1', status: 'alive', headless: false, title: 'JLCEDA' }];
        if (cmd === 'invoke') {
          if (input.code.includes('piLayout.capture')) return { scene: makeArrScene(), stamp };
          if (input.code.includes('piLayout.apply')) {
            applyCalls += 1;
            return input.args.plan.moves.length;
          }
        }
        throw new Error(`Unexpected cli command: ${cmd}`);
      },
    };

    const idV1 = { workspacePath: tmpDir, projectUuid: 'p-arr-v2', pcbUuid: 'pcb-arr-v2', boardRevision: 'v1' };
    const reg = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });
    const layout = createPcbLayout(mockCli, (fn) => fn(), undefined, undefined, undefined, undefined, undefined, { gateRegistry: reg });

    const lockBoard = (identity, rev) => {
      assert.equal(reg.executeAction(identity, 'mark_brief_ready', { identity, payload: { briefReady: true, blockingDriftCount: 0 } }).ok, true);
      assert.equal(reg.executeAction(identity, 'start_floorplan', { identity }).ok, true);
      assert.equal(reg.recordVerifiedWorkOrders(identity, [goodOrder], { boardRevision: rev }).ok, true);
      assert.equal(reg.executeAction(identity, 'lock_floorplan', { identity, workOrders: [goodOrder] }).ok, true);
    };

    // Case A: Issue v1 ticket -> resetBoard to v2 (same mock canvas stamp!) -> confirm old v1 ticket MUST trigger 0 CLI apply!
    lockBoard(idV1, 'v1');
    const prev1 = await layout.previewWithGate({
      scheduler: reg.get(idV1),
      identity: idV1,
      moduleId: 'mod_bpf_ok',
      boardRevision: 'v1',
      body: { session: 'sess-1' },
    });
    assert.ok(prev1.ticket);
    assert.equal(prev1.ticketKind, 'passive_array');
    assert.equal(layout.getTicketGateContext(prev1.ticket)?.boardRevision, 'v1');

    // Reset board to v2 -> automatically revokes v1 ticket via registerBoardInvalidationListener!
    reg.resetBoard(idV1, { boardRevision: 'v2' });
    assert.equal(layout.getTicketGateContext(prev1.ticket), null, 'resetBoard MUST immediately retire old tickets');

    await assert.rejects(
      () =>
        layout.confirmWithGate({
          scheduler: reg.get(idV1),
          boardRevision: 'v1',
          body: { action: 'confirm', ticket: prev1.ticket },
        }),
      /过期|使用/,
    );
    assert.equal(applyCalls, 0, 'Old ticket after reset MUST trigger strictly 0 CLI apply calls!');

    // Case B: Issue v2 ticket -> syncBoardRevision to v3 -> confirm old v2 ticket MUST trigger 0 CLI apply!
    const idV2 = { ...idV1, boardRevision: 'v2' };
    lockBoard(idV2, 'v2');
    const prev2 = await layout.previewWithGate({
      scheduler: reg.get(idV2),
      identity: idV2,
      moduleId: 'mod_bpf_ok',
      boardRevision: 'v2',
      body: { session: 'sess-1' },
    });
    assert.ok(prev2.ticket);

    reg.syncBoardRevision(idV2, 'v3');
    await assert.rejects(
      () => layout({ action: 'confirm', ticket: prev2.ticket }),
      /过期|使用/,
    );
    assert.equal(applyCalls, 0, 'Old ticket after syncBoardRevision MUST trigger strictly 0 CLI apply calls!');

    // Case C: Defense-in-depth inside canvas lock — preApplyGateCheck rejects stale epoch/hook BEFORE apply -> STILL 0 CLI apply!
    const idV3 = { ...idV1, boardRevision: 'v3' };
    lockBoard(idV3, 'v3');
    const prev3 = await layout.previewWithGate({
      scheduler: reg.get(idV3),
      identity: idV3,
      moduleId: 'mod_bpf_ok',
      boardRevision: 'v3',
      body: { session: 'sess-1' },
    });
    assert.ok(prev3.ticket);

    // Fail & re-dispatch mod_bpf_ok to next epoch while ticket still holds prev3's epoch!
    const schedV3 = reg.get(idV3);
    const prev3Epoch = prev3.gate.dispatchEpoch;
    assert.equal(schedV3.failLocalLayout('mod_bpf_ok', 'force_epoch_bump', { boardRevision: 'v3', dispatchEpoch: prev3Epoch }).ok, true);
    assert.equal(schedV3.dispatchLocalLayout('mod_bpf_ok', { boardRevision: 'v3' }).dispatchEpoch, prev3Epoch + 1);

    let hookRanInsideLock = false;
    await assert.rejects(
      () =>
        layout.confirmWithGate({
          scheduler: schedV3,
          boardRevision: 'v3',
          preApplyGateCheck: () => {
            hookRanInsideLock = true;
            return { ok: true };
          },
          body: { action: 'confirm', ticket: prev3.ticket },
        }),
      /dispatch_epoch_mismatch/,
      'In-lock preApplyGateCheck MUST reject stale dispatchEpoch BEFORE apply!',
    );
    assert.equal(applyCalls, 0, 'Stale dispatchEpoch ticket MUST trigger strictly 0 CLI apply calls!');
    assert.equal(hookRanInsideLock, false, 'Built-in gate pre-check rejects before even custom hook / apply');

    // Also verify custom preApplyGateCheck hook inside canvas lock blocks apply when returning { ok: false }!
    let customHookInvoked = false;
    const schedFresh = reg.resetBoard(idV3, { boardRevision: 'v4' });
    const idV4 = { ...idV1, boardRevision: 'v4' };
    lockBoard(idV4, 'v4');
    const prev5 = await layout.previewWithGate({
      scheduler: reg.get(idV4),
      identity: idV4,
      moduleId: 'mod_bpf_ok',
      boardRevision: 'v4',
      body: { session: 'sess-1' },
    });
    assert.ok(prev5.ticket);
    await assert.rejects(
      () =>
        layout.confirmWithGate({
          scheduler: reg.get(idV4),
          boardRevision: 'v4',
          preApplyGateCheck: () => {
            customHookInvoked = true;
            return { ok: false, code: 'custom_gate_blocked', error: '自定义门禁钩子在锁内拦截写入，未写入' };
          },
          body: { action: 'confirm', ticket: prev5.ticket },
        }),
      /自定义门禁钩子在锁内拦截写入/,
    );
    assert.equal(customHookInvoked, true);
    assert.equal(applyCalls, 0, 'Custom preApplyGateCheck rejection MUST trigger strictly 0 CLI apply calls!');
    assert.ok(typeof invalidateTicketsForBoard === 'function');
    assert.ok(schedFresh);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


// ============================================================================
// 11. V2-P0-05: No Planning-Only P2 Completion, No Absent YAML/DRC Artifacts Passing P2/P3/P4
// ============================================================================

test('V2-P0-05: rejects planning-only autoCompleteDigest & absent/*.yaml at P2/P3/P4, passes ONLY with real confirm/readback + real non-empty files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p0-05-'));
  try {
    const idA = { workspacePath: tmpDir, projectUuid: 'proj-p05', pcbUuid: 'pcb-p05', boardRevision: 'rev-A1' };
    const scene = {
      target: { project: 'proj-p05', pcb: 'pcb-p05', tab: 'tab-p05' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: 140 * MM, maxYNm: 100 * MM },
      outlineId: 'outline',
      silk: [],
      obstacles: [],
      parts: [
        makeBody({
          id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 20, yMm: 70, wMm: 6.4, hMm: 5.2,
          pins: [makePin('u9', 7, 'ANT', 20, 72.2), makePin('u9', 1, 'CH1_IN', 17.4, 71), makePin('u9', 16, 'A5V', 20, 67.8)],
        }),
        makeBody({
          id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 20, yMm: 50, wMm: 6.4, hMm: 5.2,
          pins: [makePin('u10', 7, 'BPF_OUT', 20, 47.8), makePin('u10', 1, 'CH1_OUT', 17.4, 49), makePin('u10', 16, 'A5V', 20, 52.2)],
        }),
        makeBody({
          id: 'l2', ref: 'L2', name: 'T50-2', xMm: 45, yMm: 60, wMm: 12.0, hMm: 6.0,
          pins: [makePin('l2', 1, 'CH1_IN', 40.8, 60), makePin('l2', 2, 'CH1_OUT', 49.2, 60)],
        }),
        makeBody({
          id: 'u1', ref: 'U1', name: 'STM32F407', xMm: 110, yMm: 50, wMm: 10.0, hMm: 10.0,
          pins: [
            makePin('u1', 1, 'BPF_OUT', 105, 50),
            makePin('u1', 2, 'A5V', 110, 45),
            makePin('u1', 3, 'GND', 110, 55),
          ],
        }),
        makeBody({
          id: 'c1', ref: 'C1', name: '100nF 0402', xMm: 100, yMm: 50, wMm: 1.0, hMm: 0.5,
          pins: [makePin('c1', 1, 'A5V', 99.6, 50), makePin('c1', 2, 'GND', 100.4, 50)],
        }),
      ],
    };

    const orders = [
      {
        moduleId: 'mod_bpf',
        archetype: 'hybrid_bank',
        refs: ['U9', 'U10', 'L2'],
        dnpRefs: [],
        regionBox: { minXMm: 5, minYMm: 5, maxXMm: 85, maxYMm: 95 },
        boundaryPorts: [
          { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
          { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
        ],
        subUnits: [],
        layoutGuidelines: [],
      },
      {
        moduleId: 'mod_mcu',
        archetype: 'ic_star',
        refs: ['U1', 'C1'],
        dnpRefs: [],
        regionBox: { minXMm: 90, minYMm: 5, maxXMm: 135, maxYMm: 95 },
        boundaryPorts: [{ net: 'BPF_OUT', edge: 'W', direction: 'in', signalClass: 'rf' }],
        subUnits: [],
        layoutGuidelines: [],
      },
    ];

    const reg = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });
    assert.equal(reg.executeAction(idA, 'mark_brief_ready', { identity: idA, payload: { briefReady: true, blockingDriftCount: 0 } }).ok, true);
    assert.equal(reg.executeAction(idA, 'start_floorplan', { identity: idA }).ok, true);
    assert.equal(reg.recordVerifiedWorkOrders(idA, orders, { boardRevision: 'rev-A1' }).ok, true);
    assert.equal(reg.executeAction(idA, 'lock_floorplan', { identity: idA, workOrders: orders }).ok, true);
    const sched = reg.get(idA);

    // 1. Planning-only autoCompleteDigest=true with nonexistent absent/mod_bpf.yaml (moves > 0) -> MUST REJECT!
    const fakeBpf = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_bpf',
      boardRevision: 'rev-A1',
      digestPath: 'absent/mod_bpf.yaml',
      autoCompleteDigest: true,
    });
    assert.equal(fakeBpf.ok, false, 'Planning-only executeWorkOrderWithGate MUST NOT complete mod_bpf');
    assert.equal(fakeBpf.code, 'confirm_required_before_complete');
    assert.notEqual(sched.getModuleGateState('mod_bpf').status, 'completed');

    // 2. Planning-only autoCompleteDigest=true on 0-move module mod_mcu without readback verification -> MUST REJECT!
    const fakeMcu = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_mcu',
      boardRevision: 'rev-A1',
      digestPath: 'absent/mod_mcu.yaml',
      autoCompleteDigest: true,
    });
    assert.equal(fakeMcu.ok, false, 'Zero-move module without live readback verification MUST NOT complete');
    assert.equal(fakeMcu.code, 'zero_move_readback_required');
    assert.notEqual(sched.getModuleGateState('mod_mcu').status, 'completed');

    // 3a. V3 V2-P0-05 counterexample: Planning-only mod_bpf (moves > 0) MUST reject zeroMoveVerified, client confirmVerified, and placeholder files!
    const planOnlyBpf = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_bpf',
      boardRevision: 'rev-A1',
      autoCompleteDigest: false,
    });
    assert.equal(planOnlyBpf.ok, true);
    assert.ok(planOnlyBpf.dispatchResult.plan.moves.length > 0);
    const placeholderRel = '.eda-agent/digests/placeholder.yaml';
    fs.mkdirSync(path.dirname(path.join(tmpDir, placeholderRel)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, placeholderRel), 'placeholder\n', 'utf8');

    // Client claiming zeroMoveVerified on nonzero-move module -> REJECTED!
    const fakeZeroOnMove = reg.executeAction(idA, 'complete_local', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: planOnlyBpf.dispatchEpoch,
      payload: { zeroMoveVerified: true, digestExported: true, digestPath: placeholderRel, blockedExitPorts: 0 },
    });
    assert.equal(fakeZeroOnMove.ok, false);
    assert.equal(fakeZeroOnMove.actionResult.code, 'zero_move_not_allowed');
    assert.equal(sched.getModuleGateState('mod_bpf').zeroMoveVerified, false);

    // Client claiming confirmVerified with absent file -> REJECTED AND MUST NOT leak confirmation into next call!
    const leakTry1 = reg.executeAction(idA, 'complete_local', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: planOnlyBpf.dispatchEpoch,
      payload: { confirmVerified: true, digestExported: true, digestPath: 'absent/mod_bpf.yaml', blockedExitPorts: 0 },
    });
    assert.equal(leakTry1.ok, false);
    assert.equal(sched.getModuleGateState('mod_bpf').confirmVerified, false, 'Failed complete_local MUST NOT persist confirmVerified');
    const leakTry2 = reg.executeAction(idA, 'complete_local', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: planOnlyBpf.dispatchEpoch,
      payload: { digestExported: true, digestPath: placeholderRel, blockedExitPorts: 0 },
    });
    assert.equal(leakTry2.ok, false);
    assert.equal(leakTry2.actionResult.code, 'unconfirmed_layout_execution');
    assert.equal(
      reg.executeAction(idA, 'fail_local', { identity: idA, moduleId: 'mod_bpf', dispatchEpoch: planOnlyBpf.dispatchEpoch, reason: 'reset_for_real_apply' }).ok,
      true,
    );

    // 3b. Even WITH confirmApply, nonexistent absent/mod_bpf.yaml MUST REJECT (missing_digest_artifact) and NOT mark completed!
    const absentFileBpf = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_bpf',
      boardRevision: 'rev-A1',
      digestPath: 'absent/mod_bpf.yaml',
      autoCompleteDigest: true,
      confirmApply: async ({ dispatchResult }) => ({
        ok: true,
        appliedMoveCount: dispatchResult.plan.moves.length,
        readbackStamp: 'a'.repeat(64),
      }),
    });
    assert.equal(absentFileBpf.ok, false);
    assert.equal(absentFileBpf.code, 'missing_digest_artifact');
    assert.equal(sched.getModuleGateState('mod_bpf').status, 'needs_rework');
    assert.equal(sched.getModuleGateState('mod_bpf').needsReworkReason, 'missing_digest');

    // Direct submit_module_digest with absent/mod_bpf.yaml OR placeholder text MUST BE REJECTED!
    const absentDirectSubmit = reg.executeAction(idA, 'submit_module_digest', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: absentFileBpf.dispatchEpoch,
      digestExported: true,
      digestPath: 'absent/mod_bpf.yaml',
      blockedExitPorts: 0,
    });
    assert.equal(absentDirectSubmit.ok, false, 'Nonexistent absent/mod_bpf.yaml MUST be rejected by submitModuleDigest');

    const placeholderDirectSubmit = reg.executeAction(idA, 'submit_module_digest', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: absentFileBpf.dispatchEpoch,
      digestExported: true,
      digestPath: placeholderRel,
      blockedExitPorts: 0,
    });
    assert.equal(placeholderDirectSubmit.ok, false, 'Placeholder text digest MUST be rejected');
    assert.equal(placeholderDirectSubmit.actionResult.code, 'invalid_artifact_content');

    // 4. Write REAL structured YAML digest file (moduleId + boardRevision + dispatchEpoch + payload) -> succeeds cleanly!
    const realBpfRel = '.eda-agent/digests/mod_bpf.yaml';
    const realBpfAbs = path.join(tmpDir, realBpfRel);
    fs.mkdirSync(path.dirname(realBpfAbs), { recursive: true });
    fs.writeFileSync(
      realBpfAbs,
      [
        'moduleId: mod_bpf',
        'boardRevision: rev-A1',
        `dispatchEpoch: ${absentFileBpf.dispatchEpoch}`,
        'placedRefs: [U9, U10, L2]',
        'blockedExitPorts: 0',
        '',
      ].join('\n'),
      'utf8',
    );
    const realBpfSubmit = reg.executeAction(idA, 'submit_module_digest', {
      identity: idA,
      moduleId: 'mod_bpf',
      dispatchEpoch: absentFileBpf.dispatchEpoch,
      digestExported: true,
      digestPath: realBpfRel,
      blockedExitPorts: 0,
    });
    assert.equal(realBpfSubmit.ok, true);
    assert.equal(sched.getModuleGateState('mod_bpf').status, 'completed');

    // 5. Complete 0-move mod_mcu with REAL verifyZeroMoveReadback + REAL structured writeDigestFile -> succeeds!
    const realMcuRel = '.eda-agent/digests/mod_mcu.yaml';
    const realMcu = await executeWorkOrderWithGate({
      scheduler: sched,
      scene,
      moduleId: 'mod_mcu',
      boardRevision: 'rev-A1',
      digestPath: realMcuRel,
      autoCompleteDigest: true,
      verifyZeroMoveReadback: async () => ({ ok: true, readbackStamp: 'b'.repeat(64) }),
      writeDigestFile: async ({ digestPath, dispatchEpoch }) => {
        const abs = path.join(tmpDir, digestPath);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(
          abs,
          [
            'moduleId: mod_mcu',
            'boardRevision: rev-A1',
            `dispatchEpoch: ${dispatchEpoch}`,
            'placedRefs: [U1, C1]',
            'moves: 0',
            'verified: true',
            '',
          ].join('\n'),
          'utf8',
        );
        return { ok: true, digestPath };
      },
    });
    assert.equal(realMcu.ok, true, `real zero-move failed: ${realMcu.error}`);
    assert.equal(sched.getModuleGateState('mod_mcu').status, 'completed');

    // 6. P3: nonexistent absent/trunk.yaml AND placeholder trunk file MUST REJECT (stays in p3_trunk_routing)!
    assert.equal(reg.executeAction(idA, 'start_trunk', { identity: idA }).ok, true);
    const absentTrunk = reg.executeAction(idA, 'complete_trunk', {
      identity: idA,
      payload: { trunkDigestPath: 'absent/trunk.yaml', blockedExitPorts: 0 },
    });
    assert.equal(absentTrunk.ok, false, 'Nonexistent absent/trunk.yaml MUST be rejected');
    assert.equal(absentTrunk.snapshot.phase, 'p3_trunk_routing');

    const placeholderTrunk = reg.executeAction(idA, 'complete_trunk', {
      identity: idA,
      payload: { trunkDigestPath: placeholderRel, blockedExitPorts: 0 },
    });
    assert.equal(placeholderTrunk.ok, false, 'Placeholder trunk digest MUST be rejected');
    assert.equal(placeholderTrunk.actionResult.code, 'invalid_artifact_content');
    assert.equal(placeholderTrunk.snapshot.phase, 'p3_trunk_routing');

    // Write real structured trunk YAML -> P3 passes cleanly to p4_review!
    const realTrunkRel = '.eda-agent/pcb-trunk-summary.yaml';
    fs.writeFileSync(path.join(tmpDir, realTrunkRel), 'boardRevision: rev-A1\ntrunks: 2\nblockedExitPorts: 0\n', 'utf8');
    const realTrunk = reg.executeAction(idA, 'complete_trunk', {
      identity: idA,
      payload: { trunkDigestPath: realTrunkRel, blockedExitPorts: 0 },
    });
    assert.equal(realTrunk.ok, true);
    assert.equal(realTrunk.snapshot.phase, 'p4_review');

    // 7. P4: PASS without report, absent file, placeholder file, failing 17-error file, empty-shell inline object, or wrong-rev MUST ALL REJECT!
    assert.equal(reg.executeAction(idA, 'start_review', { identity: idA }).ok, true);
    const noReportPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: { verdict: 'pass', officialDrcRan: true, officialDrcPassed: true, officialDrcErrorCount: 0 },
    });
    assert.equal(noReportPass.ok, false, 'PASS without DRC report file/object MUST stay in p4_review');
    assert.equal(noReportPass.snapshot.phase, 'p4_review');

    const absentDrcPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: 'absent/drc.json',
      },
    });
    assert.equal(absentDrcPass.ok, false, 'PASS with absent/drc.json MUST be rejected');
    assert.equal(absentDrcPass.snapshot.phase, 'p4_review');

    const placeholderDrcPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: placeholderRel,
      },
    });
    assert.equal(placeholderDrcPass.ok, false, 'PASS with placeholder DRC file MUST be rejected');
    assert.equal(placeholderDrcPass.actionResult.code, 'invalid_drc_report_content');
    assert.equal(placeholderDrcPass.snapshot.phase, 'p4_review');

    // V3 counterexample 2a: Same-revision DRC JSON explicitly declaring 17 errors while request lies passed=true, errors=0!
    const failingDrcRel = '.eda-agent/failing-drc-17.json';
    fs.writeFileSync(
      path.join(tmpDir, failingDrcRel),
      JSON.stringify({
        boardRevision: 'rev-A1',
        officialDrcPassed: false,
        officialDrcErrorCount: 17,
        passed: false,
        errorCount: 17,
      }),
      'utf8',
    );
    const failingFileDrcPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: failingDrcRel,
      },
    });
    assert.equal(failingFileDrcPass.ok, false, 'DRC file with 17 errors MUST be rejected even when request claims 0 errors');
    assert.equal(failingFileDrcPass.actionResult.code, 'drc_report_failed_or_mismatch');
    assert.equal(failingFileDrcPass.snapshot.phase, 'p4_review');

    // V3 counterexample 2b: Empty-shell inline drcReport:{boardRevision:"rev-A1"} lacking passed/errorCount!
    const shellInlineDrcPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReport: { boardRevision: 'rev-A1' },
      },
    });
    assert.equal(shellInlineDrcPass.ok, false, 'Empty-shell inline drcReport:{boardRevision} MUST be rejected');
    assert.equal(shellInlineDrcPass.actionResult.code, 'invalid_drc_report_content');
    assert.equal(shellInlineDrcPass.snapshot.phase, 'p4_review');

    const wrongRevDrcPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReport: { passed: true, errorCount: 0, boardRevision: 'rev-OLD' },
      },
    });
    assert.equal(wrongRevDrcPass.ok, false, 'PASS with mismatched drcReport.boardRevision MUST be rejected');
    assert.equal(wrongRevDrcPass.snapshot.phase, 'p4_review');

    // Write real non-empty same-revision DRC report file -> P4 PASS succeeds!
    const realDrcRel = '.eda-agent/official-drc-report.json';
    fs.writeFileSync(
      path.join(tmpDir, realDrcRel),
      JSON.stringify({ boardRevision: 'rev-A1', passed: true, errorCount: 0, tool: 'JLCEDA-DRC' }),
      'utf8',
    );
    const realPass = reg.executeAction(idA, 'submit_review', {
      identity: idA,
      payload: {
        verdict: 'pass',
        officialDrcRan: true,
        officialDrcPassed: true,
        officialDrcErrorCount: 0,
        drcReportPath: realDrcRel,
      },
    });
    assert.equal(realPass.ok, true, `real P4 pass failed: ${realPass.actionResult.error}`);
    assert.equal(realPass.snapshot.phase, 'passed');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 12. V2-P1-01: Ticketless Preview Failure Releases P2 Slot + Ordinary Failure Cannot Complete via submitModuleDigest
// ============================================================================

test('V2-P1-01: ticketless region_too_small preview synchronously releases P2 slot (no 409 on retry) and geometry-failed module cannot complete via submitModuleDigest', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-p1-01-'));
  try {
    const stamp = createHash('sha256').update('v2-p1-01-scene').digest('hex');
    const scene = {
      target: { project: 'proj-p101', pcb: 'pcb-p101', tab: 'tab-p101' },
      selected: [],
      board: { minXNm: 0, minYNm: 0, maxXNm: 120 * MM, maxYNm: 100 * MM },
      outlineId: 'outline',
      silk: [],
      obstacles: [],
      parts: [
        makeBody({ id: 'u9', ref: 'U9', name: 'SN74CBT3253', xMm: 10, yMm: 10, wMm: 6.4, hMm: 5.2, pins: [makePin('u9', 7, 'ANT', 10, 12.2), makePin('u9', 1, 'CH1_IN', 7.4, 11)] }),
        makeBody({ id: 'u10', ref: 'U10', name: 'SN74CBT3253', xMm: 20, yMm: 10, wMm: 6.4, hMm: 5.2, pins: [makePin('u10', 7, 'BPF_OUT', 20, 7.8), makePin('u10', 1, 'CH1_OUT', 17.4, 9)] }),
        makeBody({ id: 'l2', ref: 'L2', name: 'T50-2', xMm: 35, yMm: 10, wMm: 12.0, hMm: 6.0, pins: [makePin('l2', 1, 'CH1_IN', 30.8, 10), makePin('l2', 2, 'CH1_OUT', 39.2, 10)] }),
      ],
    };

    const smallBoxOrder = {
      moduleId: 'mod_bpf_fail',
      archetype: 'hybrid_bank',
      refs: ['U9', 'U10', 'L2'],
      dnpRefs: [],
      regionBox: { minXMm: 10, minYMm: 10, maxXMm: 20, maxYMm: 20 }, // triggers region_too_small!
      boundaryPorts: [
        { net: 'ANT', edge: 'N', direction: 'in', signalClass: 'rf' },
        { net: 'BPF_OUT', edge: 'S', direction: 'out', signalClass: 'rf' },
      ],
      subUnits: [],
      layoutGuidelines: [],
    };

    const id = { workspacePath: tmpDir, projectUuid: 'proj-p101', pcbUuid: 'pcb-p101', boardRevision: 'rev-1' };
    const reg = new PcbGateSchedulerRegistry({ persistPath: path.join(tmpDir, 'gate.json') });
    assert.equal(reg.executeAction(id, 'mark_brief_ready', { identity: id, payload: { briefReady: true, blockingDriftCount: 0 } }).ok, true);
    assert.equal(reg.executeAction(id, 'start_floorplan', { identity: id }).ok, true);
    assert.equal(reg.recordVerifiedWorkOrders(id, [smallBoxOrder], { boardRevision: 'rev-1' }).ok, true);
    assert.equal(reg.executeAction(id, 'lock_floorplan', { identity: id, workOrders: [smallBoxOrder] }).ok, true);
    const sched = reg.get(id);

    const mockCli = {
      async callCliCommand(cmd, input) {
        if (cmd === 'session.list') return [{ sessionId: 'sess-1', status: 'alive', headless: false, title: 'JLCEDA' }];
        if (cmd === 'invoke' && input.code.includes('piLayout.capture')) return { scene, stamp };
        throw new Error(`Unexpected cli command: ${cmd}`);
      },
    };
    const layout = createPcbLayout(mockCli, (fn) => fn(), undefined, undefined, undefined, undefined, undefined, { gateRegistry: reg });

    // Consecutive preview #1 -> ok=false, ticket=null, region_too_small -> MUST release P2 slot immediately!
    const try1 = await layout.previewWithGate({
      scheduler: sched,
      identity: id,
      moduleId: 'mod_bpf_fail',
      boardRevision: 'rev-1',
      body: { session: 'sess-1' },
    });
    assert.equal(try1.ok, false);
    assert.equal(try1.ticket, null);
    assert.equal(try1.arrayDiagnostics.failureCode, 'region_too_small');
    assert.equal(sched.getModuleGateState('mod_bpf_fail').status, 'needs_rework', 'Failed ticketless preview MUST NOT stay stuck in running');
    assert.equal(sched.getModuleGateState('mod_bpf_fail').needsReworkReason, 'failed');

    // Consecutive preview #2 -> MUST NOT throw 409 "正在局部布局中"!
    const try2 = await layout.previewWithGate({
      scheduler: sched,
      identity: id,
      moduleId: 'mod_bpf_fail',
      boardRevision: 'rev-1',
      body: { session: 'sess-1' },
    });
    assert.equal(try2.ok, false);
    assert.equal(try2.ticket, null);
    assert.equal(try2.arrayDiagnostics.failureCode, 'region_too_small');
    assert.equal(sched.getModuleGateState('mod_bpf_fail').status, 'needs_rework');

    // Part 2: Dispatch -> fail_local("geometry failed") -> submit_module_digest MUST BE REJECTED!
    const d = reg.executeAction(id, 'dispatch_local', { identity: id, moduleId: 'mod_bpf_fail' });
    assert.equal(d.ok, true);
    const f = reg.executeAction(id, 'fail_local', {
      identity: id,
      moduleId: 'mod_bpf_fail',
      dispatchEpoch: d.actionResult.dispatchEpoch,
      reason: 'geometry failed',
    });
    assert.equal(f.ok, true);

    const realDigestRel = 'm.yaml';
    fs.writeFileSync(
      path.join(tmpDir, realDigestRel),
      `moduleId: mod_bpf_fail\nboardRevision: rev-1\ndispatchEpoch: ${d.actionResult.dispatchEpoch}\nplacedRefs: [U9, U10, L2]\n`,
      'utf8',
    );

    const badRecover = reg.executeAction(id, 'submit_module_digest', {
      identity: id,
      moduleId: 'mod_bpf_fail',
      dispatchEpoch: d.actionResult.dispatchEpoch,
      digestExported: true,
      digestPath: realDigestRel,
      blockedExitPorts: 0,
    });
    assert.equal(badRecover.ok, false, 'Ordinary geometry-failed module MUST NOT become completed via submit_module_digest!');
    assert.equal(badRecover.actionResult.code, 'module_not_awaiting_digest');
    assert.match(badRecover.actionResult.error ?? '', /dispatchLocalLayout/);
    assert.equal(sched.getModuleGateState('mod_bpf_fail').status, 'needs_rework');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 13. V2-P2-02 + V2-P2-05: Strict Macro ONNX dtype/shape/Float32Array + BoundaryPort signalClass Whitelist
// ============================================================================

test('V2-P2-02 + V2-P2-05: macroFloorplanAdvisor rejects missing dtype/shape or Int32Array with inference_error, and validateWorkOrderPartition rejects signalClass="bogus"', async () => {
  // V2-P2-02: 10-part board with mock outputs containing all-zero Int32Array WITHOUT dtype/shape -> MUST return inference_error!
  const parts = [];
  for (let i = 0; i < 10; i++) {
    parts.push(
      makeBody({
        id: `p${i}`,
        ref: `R${i + 1}`,
        name: '0603',
        xMm: 10 + i * 8,
        yMm: 20 + (i % 2) * 15,
        wMm: 2.0,
        hMm: 1.2,
        pins: [
          makePin(`p${i}`, 1, i === 0 ? 'VIN' : `N${i}`, 9.3 + i * 8, 20 + (i % 2) * 15),
          makePin(`p${i}`, 2, `N${i + 1}`, 10.7 + i * 8, 20 + (i % 2) * 15),
        ],
      }),
    );
  }
  const boardScene = {
    target: { project: 'proj-p202', pcb: 'pcb-p202', tab: 'tab-p202' },
    selected: [],
    board: { minXNm: 0, minYNm: 0, maxXNm: 100 * MM, maxYNm: 60 * MM },
    outlineId: 'outline',
    silk: [],
    obstacles: [],
    parts,
  };
  const modMap = {
    R1: 'm1', R2: 'm1', R3: 'm1',
    R4: 'm2', R5: 'm2', R6: 'm2',
    R7: 'm3', R8: 'm3', R9: 'm3', R10: 'm3',
  };

  // Counterexample A: Int32Array with NO dtype and NO shape (exact V2-P2-02 audit repro!)
  const bareInt32Reg = {
    async isModelAvailable() { return true; },
    async inferModel() {
      return {
        ok: true,
        latencyMs: 1,
        providerUsed: 'cpu',
        outputs: {
          q_pred: { data: new Int32Array(20) },
          pose_logits: { data: new Int32Array(80) },
          halo_log_pred: { data: new Int32Array(40) },
        },
      };
    },
  };
  const resBareInt32 = await runMacroFloorplanAdvisorDetailed(boardScene, {
    moduleMap: modMap,
    registry: bareInt32Reg,
    legalizeWithRust: false,
  });
  assert.equal(resBareInt32.ok, false, 'Bare Int32Array outputs without dtype/shape MUST fail');
  assert.equal(resBareInt32.status, 'inference_error');

  // Counterexample B: Int32Array WITH forged dtype='float32' and valid shape -> STILL inference_error!
  const forgedInt32Reg = {
    async isModelAvailable() { return true; },
    async inferModel() {
      return {
        ok: true,
        latencyMs: 1,
        providerUsed: 'cpu',
        outputs: {
          q_pred: { dtype: 'float32', shape: [10, 2], data: new Int32Array(20) },
          pose_logits: { dtype: 'float32', shape: [10, 8], data: new Int32Array(80) },
          halo_log_pred: { dtype: 'float32', shape: [10, 4], data: new Int32Array(40) },
        },
      };
    },
  };
  const resForgedInt32 = await runMacroFloorplanAdvisorDetailed(boardScene, {
    moduleMap: modMap,
    registry: forgedInt32Reg,
    legalizeWithRust: false,
  });
  assert.equal(resForgedInt32.ok, false);
  assert.equal(resForgedInt32.status, 'inference_error');

  // Counterexample C: Float32Array missing shape -> STILL inference_error!
  const missingShapeReg = {
    async isModelAvailable() { return true; },
    async inferModel() {
      return {
        ok: true,
        latencyMs: 1,
        providerUsed: 'cpu',
        outputs: {
          q_pred: { dtype: 'float32', data: new Float32Array(20) },
          pose_logits: { dtype: 'float32', shape: [10, 8], data: new Float32Array(80) },
          halo_log_pred: { dtype: 'float32', shape: [10, 4], data: new Float32Array(40) },
        },
      };
    },
  };
  const resMissingShape = await runMacroFloorplanAdvisorDetailed(boardScene, {
    moduleMap: modMap,
    registry: missingShapeReg,
    legalizeWithRust: false,
  });
  assert.equal(resMissingShape.ok, false);
  assert.equal(resMissingShape.status, 'inference_error');

  // V2-P2-05: 50x50 mm board, single U1, box [1,1]-[30,30], VIN->U1, signalClass='bogus' MUST be rejected with invalid_port_signal_class!
  const bogusOrder = [
    {
      moduleId: 'mod_u1',
      archetype: 'ic_star',
      refs: ['U1'],
      dnpRefs: [],
      regionBox: { minXMm: 1, minYMm: 1, maxXMm: 30, maxYMm: 30 },
      boundaryPorts: [{ net: 'VIN', edge: 'N', direction: 'in', signalClass: 'bogus' }],
      subUnits: [],
      layoutGuidelines: [],
    },
  ];
  const bogusReport = validateWorkOrderPartition(
    bogusOrder,
    [{ ref: 'U1', widthMm: 5, heightMm: 5 }],
    { minXMm: 0, minYMm: 0, maxXMm: 50, maxYMm: 50 },
    { pcbNets: [{ name: 'VIN', refs: ['U1'] }] },
  );
  assert.equal(bogusReport.valid, false, 'signalClass="bogus" MUST cause validateWorkOrderPartition valid=false');
  assert.ok(
    bogusReport.issues.some((i) => i.code === 'invalid_port_signal_class'),
    `Expected invalid_port_signal_class, got: ${JSON.stringify(bogusReport.issues)}`,
  );

  // Valid protocol enum ('power_rail') AND valid extension ('rf') MUST pass cleanly!
  for (const validCls of ['power_rail', 'rf']) {
    const okOrder = [
      {
        ...bogusOrder[0],
        boundaryPorts: [{ net: 'VIN', edge: 'N', direction: 'in', signalClass: validCls }],
      },
    ];
    const okReport = validateWorkOrderPartition(
      okOrder,
      [{ ref: 'U1', widthMm: 5, heightMm: 5 }],
      { minXMm: 0, minYMm: 0, maxXMm: 50, maxYMm: 50 },
      { pcbNets: [{ name: 'VIN', refs: ['U1'] }] },
    );
    assert.equal(okReport.valid, true, `Valid signalClass='${validCls}' should pass, got: ${JSON.stringify(okReport.issues)}`);
    assert.equal(okReport.issues.length, 0);
  }
});
