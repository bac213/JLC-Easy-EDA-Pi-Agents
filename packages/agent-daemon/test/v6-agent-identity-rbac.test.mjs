import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AgentIdentityRegistry,
  CANONICAL_AGENT_ROLES,
  ROLE_PROFILES,
  canonicalizeRole,
} from '../dist/runtime/agentIdentity.js';
import { startDaemon } from '../dist/server.js';
import { resetSubcircuitStore } from '../dist/tools/subcircuitStore.js';
import { resetLessonSkillStore } from '../dist/tools/lessonSkillStore.js';
import { resetPartsMemoryService } from '../dist/tools/partsMemoryService.js';
import { closeWorkflowResources } from '../dist/tools/workflowService.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // ignore cleanup error on Windows temp handles
  }
}

async function withDaemon(opts, fn) {
  const prevPort = process.env.EDA_PORT;
  const prevPiHome = process.env.PI_CODING_AGENT_DIR;
  const prevStrict = process.env.EDA_STRICT_AGENT_IDENTITY;
  const tmpWs = makeTmpDir('v6-rbac-ws-');
  const tmpPi = makeTmpDir('v6-rbac-pi-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  delete process.env.EDA_STRICT_AGENT_IDENTITY;
  closeWorkflowResources({ force: true });
  resetSubcircuitStore({ force: true });
  resetLessonSkillStore({ force: true });
  resetPartsMemoryService();

  let daemon;
  try {
    daemon = await startDaemon({
      workspaceDir: tmpWs,
      piAgentDir: tmpPi,
      autoOpenBrowser: false,
      ...opts,
    });
    const base = `http://127.0.0.1:${daemon.port}`;
    const requestJson = async (method, urlPath, body, headers = {}) => {
      const init = {
        method,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      };
      const res = await fetch(`${base}${urlPath}`, init);
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { raw: text };
      }
      return { status: res.status, data, rawText: text };
    };
    const registerRole = async (payload, secret = daemon.controlSecret) => {
      const res = await requestJson('POST', '/api/agent/identity/register', payload, {
        'x-eda-control-secret': secret,
      });
      assert.equal(res.status, 200, `registerRole failed: ${JSON.stringify(res.data)}`);
      return res.data;
    };
    await fn({ daemon, tmpWs, tmpPi, base, requestJson, registerRole });
  } finally {
    if (daemon) await daemon.close();
    closeWorkflowResources({ force: true });
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();
    if (prevPort === undefined) delete process.env.EDA_PORT;
    else process.env.EDA_PORT = prevPort;
    if (prevPiHome === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevPiHome;
    if (prevStrict === undefined) delete process.env.EDA_STRICT_AGENT_IDENTITY;
    else process.env.EDA_STRICT_AGENT_IDENTITY = prevStrict;
    rmDirSafe(tmpWs);
    rmDirSafe(tmpPi);
  }
}

const SAMPLE_I2C_VERIFY_BODY = {
  items: [
    {
      template: 'i2c_pullup',
      params: { vddV: 3.3, busSpeedKhz: 400, busCapPf: 80, pullupOhm: 2200 },
    },
  ],
};

test('1. AgentIdentityRegistry unit: canonicalizeRole, ROLE_PROFILES, .control-secret persistence, expiry & supersede', async () => {
  const piDir = makeTmpDir('v6-id-unit-');
  try {
    assert.equal(canonicalizeRole('pcb_orchestrator'), 'pcb_floorplan');
    assert.equal(canonicalizeRole('  PCB_ORCHESTRATOR '), 'pcb_floorplan');
    assert.equal(canonicalizeRole('Audit'), 'audit');
    assert.equal(canonicalizeRole('pcb_handoff'), 'pcb_handoff');
    assert.equal(canonicalizeRole('library'), 'library');
    assert.equal(canonicalizeRole('pcb_silkscreen'), 'pcb_silkscreen');
    assert.equal(canonicalizeRole('unknown_role'), null);
    assert.equal(canonicalizeRole(''), null);
    assert.equal(CANONICAL_AGENT_ROLES.length, 11);
    assert.equal(ROLE_PROFILES.library.stage, 'S2.5');
    assert.equal(ROLE_PROFILES.pcb_silkscreen.stage, 'P5');

    assert.equal(ROLE_PROFILES.pcb_handoff.stage, 'S4');
    assert.equal(ROLE_PROFILES.pcb_handoff.canonicalStageRole, 'audit');
    assert.equal(ROLE_PROFILES.pcb_handoff.role, 'pcb_handoff');
    assert.equal(ROLE_PROFILES.audit.stage, 'S4');

    const reg = new AgentIdentityRegistry({ piAgentDir: piDir });
    const secretFile = path.join(piDir, '.control-secret');
    assert.equal(fs.existsSync(secretFile), true);
    const persisted = fs.readFileSync(secretFile, 'utf8').trim();
    assert.equal(persisted, reg.getControlSecret());
    assert.equal(reg.verifyControlSecret(persisted), true);
    assert.equal(reg.verifyControlSecret(`${persisted}x`), false);
    assert.equal(reg.verifyControlSecret('wrong-secret'), false);
    assert.equal(reg.verifyControlSecret(''), false);
    assert.equal(reg.verifyControlSecret(null), false);

    // Re-registering same session supersedes old jti cleanly
    const first = reg.registerSession({ sessionId: 'sess-re', role: 'selection' });
    const second = reg.registerSession({ sessionId: 'sess-re', role: 'audit' });
    assert.notEqual(first.identity.jti, second.identity.jti);
    const oldResolved = reg.resolveRequestIdentity({ 'x-eda-identity-token': first.identityToken });
    assert.equal(oldResolved.ok, false);
    assert.equal(oldResolved.code, 'invalid_identity_token');
    const newResolved = reg.resolveRequestIdentity({ 'x-eda-identity-token': second.identityToken });
    assert.equal(newResolved.ok, true);
    assert.equal(newResolved.identity?.role, 'audit');

    // Short TTL expiration
    const shortLived = reg.registerSession({ sessionId: 'sess-exp', role: 'selection', ttlMs: 25 });
    await new Promise((r) => setTimeout(r, 60));
    const expiredResolved = reg.resolveRequestIdentity({ 'x-eda-identity-token': shortLived.identityToken });
    assert.equal(expiredResolved.ok, false);
    assert.equal(expiredResolved.code, 'invalid_identity_token');

    reg.clear();
  } finally {
    rmDirSafe(piDir);
  }
});

test('2. Control-plane secret enforcement, signed token whoami + runtimeHealth, tamper & revocation', async () => {
  await withDaemon({}, async ({ daemon, tmpWs, tmpPi, requestJson, registerRole }) => {
    // Control secret persisted to piAgentDir/.control-secret and never leaked over HTTP
    const persistedSecret = fs.readFileSync(path.join(tmpPi, '.control-secret'), 'utf8').trim();
    assert.equal(persistedSecret, daemon.controlSecret);

    const health = await requestJson('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.rawText.includes(daemon.controlSecret), false);

    // Missing or wrong x-eda-control-secret rejected with 403 control_secret_required
    const regNoSecret = await requestJson('POST', '/api/agent/identity/register', {
      sessionId: 'sess-unauth',
      role: 'selection',
    });
    assert.equal(regNoSecret.status, 403);
    assert.equal(regNoSecret.data.code, 'control_secret_required');

    const regWrongSecret = await requestJson(
      'POST',
      '/api/agent/identity/register',
      { sessionId: 'sess-unauth', role: 'selection' },
      { 'x-eda-control-secret': 'definitely-wrong' },
    );
    assert.equal(regWrongSecret.status, 403);
    assert.equal(regWrongSecret.data.code, 'control_secret_required');

    const revNoSecret = await requestJson('POST', '/api/agent/identity/revoke', {
      sessionId: 'sess-unauth',
    });
    assert.equal(revNoSecret.status, 403);
    assert.equal(revNoSecret.data.code, 'control_secret_required');

    // Valid registration using pcb_orchestrator alias canonicalizes to pcb_floorplan
    const issuedFp = await registerRole({
      sessionId: 'sess-fp-1',
      role: 'pcb_orchestrator',
      cwd: tmpWs,
      targetPage: 'Main',
    });
    assert.equal(issuedFp.identity.role, 'pcb_floorplan');
    assert.equal(issuedFp.identity.canonicalStage, 'P1-P3');
    assert.equal(JSON.stringify(issuedFp).includes(daemon.controlSecret), false);

    // GET /api/agent/whoami returns verified identity card + live runtimeHealth
    const whoami = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': issuedFp.identityToken,
    });
    assert.equal(whoami.status, 200);
    assert.equal(whoami.rawText.includes(daemon.controlSecret), false);
    assert.equal(whoami.data.ok, true);
    assert.equal(whoami.data.verified, true);
    assert.equal(whoami.data.authMode, 'signed_token');
    assert.equal(whoami.data.role, 'pcb_floorplan');
    assert.equal(whoami.data.canonicalStage, 'P1-P3');
    assert.equal(whoami.data.sessionId, 'sess-fp-1');
    assert.equal(whoami.data.cwd, tmpWs);
    assert.equal(whoami.data.targetPage, 'Main');
    assert.ok(Array.isArray(whoami.data.allowedCapabilities) && whoami.data.allowedCapabilities.length > 0);
    assert.ok(Array.isArray(whoami.data.forbiddenCapabilities) && whoami.data.forbiddenCapabilities.length > 0);
    assert.ok(whoami.data.runtimeHealth?.rustCore);
    assert.equal(typeof whoami.data.runtimeHealth.rustCore.available, 'boolean');
    assert.ok(whoami.data.runtimeHealth?.neuralModels);
    assert.equal(typeof whoami.data.runtimeHealth.neuralModels.manifestLoaded, 'boolean');
    assert.ok(whoami.data.runtimeHealth?.distilledRag);
    assert.equal(whoami.data.runtimeHealth.distilledRag.available, true);
    assert.ok(whoami.data.runtimeHealth.distilledRag.schemesCount > 0);
    assert.ok(whoami.data.runtimeHealth.distilledRag.submodulesCount > 0);
    assert.equal(whoami.data.runtimeHealth.distilledRag.verifiedZeroCompetitor, true);
    assert.equal(whoami.data.runtimeHealth.distilledRag.competitorHits, 0);

    // Tampered token signature -> 403 invalid_identity_token
    const parts = issuedFp.identityToken.split('.');
    const tamperedSig = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
    const whoTamperSig = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': tamperedSig,
    });
    assert.equal(whoTamperSig.status, 403);
    assert.equal(whoTamperSig.data.code, 'invalid_identity_token');

    // Tampered token payload -> 403 invalid_identity_token
    const fakePayload = Buffer.from(
      JSON.stringify({
        sid: 'sess-fp-1',
        role: 'script',
        iat: Date.now(),
        exp: Date.now() + 60000,
        jti: issuedFp.identity.jti,
      }),
      'utf8',
    ).toString('base64url');
    const whoTamperPayload = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': `v1.${fakePayload}.${parts[2]}`,
    });
    assert.equal(whoTamperPayload.status, 403);
    assert.equal(whoTamperPayload.data.code, 'invalid_identity_token');

    // Revoke token -> subsequent calls rejected with 403 invalid_identity_token
    const revoked = await requestJson(
      'POST',
      '/api/agent/identity/revoke',
      { sessionId: 'sess-fp-1' },
      { 'x-eda-control-secret': daemon.controlSecret },
    );
    assert.equal(revoked.status, 200);
    assert.equal(revoked.data.revoked, true);

    const whoRevoked = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': issuedFp.identityToken,
    });
    assert.equal(whoRevoked.status, 403);
    assert.equal(whoRevoked.data.code, 'invalid_identity_token');
  });
});

test('3. Role spoofing & registered-session token-omission downgrade attacks are blocked with 403 role_spoof_detected', async () => {
  await withDaemon({}, async ({ requestJson, registerRole }) => {
    const sel = await registerRole({ sessionId: 'sess-sel-spoof', role: 'selection' });

    // (a) selection token + x-eda-agent-role: script -> 403 role_spoof_detected
    const headerSpoofWhoami = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': sel.identityToken,
      'x-eda-agent-role': 'script',
    });
    assert.equal(headerSpoofWhoami.status, 403);
    assert.equal(headerSpoofWhoami.data.code, 'role_spoof_detected');

    // (b) selection token + body.role: 'script' on /api/eda/rpc (mutate) -> 403 role_spoof_detected
    const bodySpoofRpc = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', role: 'script', method: 'sch_PrimitiveWire.create', args: [] },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(bodySpoofRpc.status, 403);
    assert.equal(bodySpoofRpc.data.code, 'role_spoof_detected');

    // (c) selection token + body.role: 'script' on /api/eda/sch/place -> 403 role_spoof_detected
    const bodySpoofPlace = await requestJson(
      'POST',
      '/api/eda/sch/place',
      { role: 'script', components: [] },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(bodySpoofPlace.status, 403);
    assert.equal(bodySpoofPlace.data.code, 'role_spoof_detected');

    // (d) selection token + mismatched x-eda-session-id -> 403 role_spoof_detected
    const sidSpoof = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-identity-token': sel.identityToken,
      'x-eda-session-id': 'sess-someone-else',
    });
    assert.equal(sidSpoof.status, 403);
    assert.equal(sidSpoof.data.code, 'role_spoof_detected');

    // (e) Registered session omitting its signed token (downgrade attack) -> 403 role_spoof_detected
    const omitTokenWhoami = await requestJson('GET', '/api/agent/whoami', undefined, {
      'x-eda-session-id': 'sess-sel-spoof',
      'x-eda-agent-role': 'script',
    });
    assert.equal(omitTokenWhoami.status, 403);
    assert.equal(omitTokenWhoami.data.code, 'role_spoof_detected');

    const omitTokenRpc = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', role: 'script', method: 'sch_PrimitiveWire.create', args: [] },
      { 'x-eda-session-id': 'sess-sel-spoof' },
    );
    assert.equal(omitTokenRpc.status, 403);
    assert.equal(omitTokenRpc.data.code, 'role_spoof_detected');

    // (f) Unregistered request with conflicting x-eda-agent-role vs body.role -> 403 role_spoof_detected
    const headerVsBodyConflict = await requestJson(
      'POST',
      '/api/eda/sch/electrical-verify',
      { ...SAMPLE_I2C_VERIFY_BODY, role: 'audit' },
      { 'x-eda-agent-role': 'selection' },
    );
    assert.equal(headerVsBodyConflict.status, 403);
    assert.equal(headerVsBodyConflict.data.code, 'role_spoof_detected');

    // (g) Unknown role -> 403 invalid_agent_role
    const invalidRole = await requestJson(
      'POST',
      '/api/eda/sch/electrical-verify',
      SAMPLE_I2C_VERIFY_BODY,
      { 'x-eda-agent-role': 'root_superuser' },
    );
    assert.equal(invalidRole.status, 403);
    assert.equal(invalidRole.data.code, 'invalid_agent_role');
  });
});

test('4. Cross-role RBAC enforcement across SCH, PCB & Knowledge endpoints (including S4 unified audit role)', async () => {
  await withDaemon({}, async ({ daemon, tmpWs, requestJson, registerRole }) => {
    const sel = await registerRole({ sessionId: 'sess-sel', role: 'selection' });
    const aud = await registerRole({ sessionId: 'sess-aud', role: 'audit' });
    const handoff = await registerRole({ sessionId: 'sess-ho', role: 'pcb_handoff' });
    const fp = await registerRole({ sessionId: 'sess-fp', role: 'pcb_floorplan' });
    const lay = await registerRole({
      sessionId: 'sess-lay',
      role: 'pcb_layout',
      moduleId: 'mod_buck',
      dispatchEpoch: 1,
    });
    const rev = await registerRole({ sessionId: 'sess-rev', role: 'pcb_review' });

    // --- selection forbidden from mutate / floorplan / lessons feedback / handoff ---
    const selMutate = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', method: 'sch_PrimitiveWire.create', args: [] },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selMutate.status, 403);
    assert.equal(selMutate.data.code, 'role_forbidden');

    const selFloorplan = await requestJson(
      'POST',
      '/api/eda/pcb/floorplan/draft',
      { cwd: tmpWs },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selFloorplan.status, 403);
    assert.equal(selFloorplan.data.code, 'role_forbidden');

    const selFeedback = await requestJson(
      'POST',
      '/api/knowledge/lessons/feedback',
      { lesson_id: 'pitfall-i2c-pullup-open-drain', kind: 'adopted' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selFeedback.status, 403);
    assert.equal(selFeedback.data.code, 'role_forbidden');

    const selHandoff = await requestJson(
      'POST',
      '/api/eda/pcb/handoff/save',
      { cwd: tmpWs, brief: {} },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selHandoff.status, 403);
    assert.equal(selHandoff.data.code, 'role_forbidden');

    // selection IS allowed on electrical-verify & schemes/search
    const selVerify = await requestJson(
      'POST',
      '/api/eda/sch/electrical-verify',
      SAMPLE_I2C_VERIFY_BODY,
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selVerify.status, 200);

    const selSchemes = await requestJson(
      'POST',
      '/api/knowledge/schemes/search',
      { query: 'buck converter', limit: 2, hybrid: false },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selSchemes.status, 200);
    assert.equal(selSchemes.data.ok, true);

    // --- pcb_layout forbidden from lock_floorplan / floorplan/save / start_review / lessons feedback ---
    const layLock = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { action: 'lock_floorplan', workOrders: [] },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layLock.status, 403);
    assert.equal(layLock.data.code, 'role_forbidden');

    const layFpSave = await requestJson(
      'POST',
      '/api/eda/pcb/floorplan/save',
      { cwd: tmpWs, floorplan: {} },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layFpSave.status, 403);
    assert.equal(layFpSave.data.code, 'role_forbidden');

    const layStartReview = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { action: 'start_review' },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layStartReview.status, 403);
    assert.equal(layStartReview.data.code, 'role_forbidden');

    const layFeedback = await requestJson(
      'POST',
      '/api/knowledge/lessons/feedback',
      { lesson_id: 'pitfall-i2c-pullup-open-drain', kind: 'adopted' },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layFeedback.status, 403);
    assert.equal(layFeedback.data.code, 'role_forbidden');

    // --- audit (S4 unified role) allowed on electrical-verify, handoff/save, workorder/reconcile, lessons/feedback, mark_brief_ready ---
    const audVerify = await requestJson(
      'POST',
      '/api/eda/sch/electrical-verify',
      SAMPLE_I2C_VERIFY_BODY,
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.equal(audVerify.status, 200);

    const audHandoff = await requestJson(
      'POST',
      '/api/eda/pcb/handoff/save',
      {
        cwd: tmpWs,
        brief: {
          version: 1,
          board: { width_mm: 50, height_mm: 40, layers: 2 },
          modules: [],
        },
      },
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.notEqual(audHandoff.status, 403, `audit should pass RBAC on handoff/save, got ${JSON.stringify(audHandoff.data)}`);

    const audReconcile = await requestJson(
      'POST',
      '/api/eda/pcb/workorder/reconcile',
      {},
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.notEqual(audReconcile.status, 403, `audit should pass RBAC on workorder/reconcile, got ${JSON.stringify(audReconcile.data)}`);

    const audFeedback = await requestJson(
      'POST',
      '/api/knowledge/lessons/feedback',
      { lesson_id: 'pitfall-i2c-pullup-open-drain', kind: 'adopted' },
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.notEqual(audFeedback.status, 403, `audit should pass RBAC on lessons/feedback, got ${JSON.stringify(audFeedback.data)}`);

    const audBriefReady = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      {
        cwd: tmpWs,
        action: 'mark_brief_ready',
        payload: { briefReady: true, blockingDriftCount: 0 },
      },
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.equal(audBriefReady.status, 200);

    // audit still blocked from raw eda_mutate & floorplan/draft
    const audMutate = await requestJson(
      'POST',
      '/api/eda/rpc',
      { mode: 'mutate', method: 'sch_PrimitiveWire.create', args: [] },
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.equal(audMutate.status, 403);
    assert.equal(audMutate.data.code, 'role_forbidden');

    // pcb_handoff shares S4 stage and can call mark_brief_ready / workorder/reconcile, but not floorplan/draft
    const hoFp = await requestJson(
      'POST',
      '/api/eda/pcb/floorplan/draft',
      { cwd: tmpWs },
      { 'x-eda-identity-token': handoff.identityToken },
    );
    assert.equal(hoFp.status, 403);
    assert.equal(hoFp.data.code, 'role_forbidden');

    // pcb_floorplan allowed on start_floorplan, forbidden on start_review
    const fpStart = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'start_floorplan' },
      { 'x-eda-identity-token': fp.identityToken },
    );
    assert.equal(fpStart.status, 200);

    const fpReview = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'start_review' },
      { 'x-eda-identity-token': fp.identityToken },
    );
    assert.equal(fpReview.status, 403);
    assert.equal(fpReview.data.code, 'role_forbidden');

    // pcb_review allowed on start_review (reaches gate logic 409, not RBAC 403), forbidden on lock_floorplan
    const revStart = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'start_review' },
      { 'x-eda-identity-token': rev.identityToken },
    );
    assert.equal(revStart.status, 409);

    const revLock = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'lock_floorplan', workOrders: [] },
      { 'x-eda-identity-token': rev.identityToken },
    );
    assert.equal(revLock.status, 403);
    assert.equal(revLock.data.code, 'role_forbidden');

    // Unconditional 403 forbidden_internal_action preserved for record_verified_workorders even for human_ui & pcb_floorplan
    const internalForFp = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'record_verified_workorders', workOrders: [] },
      { 'x-eda-identity-token': fp.identityToken },
    );
    assert.equal(internalForFp.status, 403);
    assert.equal(internalForFp.data.code, 'forbidden_internal_action');

    const internalForHuman = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'record_verified_workorders', workOrders: [] },
      { 'x-eda-caller': 'human_ui', 'x-eda-control-secret': daemon.controlSecret },
    );
    assert.equal(internalForHuman.status, 403);
    assert.equal(internalForHuman.data.code, 'forbidden_internal_action');
  });
});

test('5. pcb_layout module work-order & dispatchEpoch scope isolation returns 403 module_scope_violation', async () => {
  await withDaemon({}, async ({ tmpWs, requestJson, registerRole }) => {
    const buck = await registerRole({
      sessionId: 'sess-layout-buck',
      role: 'pcb_layout',
      moduleId: 'mod_buck',
      dispatchEpoch: 1,
    });
    const headers = { 'x-eda-identity-token': buck.identityToken };

    // (a) passive-array/plan targeting wrong moduleId -> 403 module_scope_violation
    const planWrongMod = await requestJson(
      'POST',
      '/api/eda/pcb/passive-array/plan',
      {
        workOrder: {
          moduleId: 'mod_bpf',
          title: 'BPF',
          layoutStrategy: 'passive_array',
          regionBox: { minXMm: 0, minYMm: 0, maxXMm: 20, maxYMm: 20 },
          refs: ['C1', 'L1'],
        },
        parts: [],
      },
      headers,
    );
    assert.equal(planWrongMod.status, 403);
    assert.equal(planWrongMod.data.code, 'module_scope_violation');

    // (b) passive-array/plan targeting right moduleId but wrong dispatchEpoch -> 403 module_scope_violation
    const planWrongEpoch = await requestJson(
      'POST',
      '/api/eda/pcb/passive-array/plan',
      {
        moduleId: 'mod_buck',
        dispatchEpoch: 2,
        workOrder: { moduleId: 'mod_buck' },
        parts: [],
      },
      headers,
    );
    assert.equal(planWrongEpoch.status, 403);
    assert.equal(planWrongEpoch.data.code, 'module_scope_violation');

    // (c) passive-array/plan targeting bound moduleId + epoch passes RBAC (reaches business validation, not 403)
    const planInScope = await requestJson(
      'POST',
      '/api/eda/pcb/passive-array/plan',
      {
        moduleId: 'mod_buck',
        dispatchEpoch: 1,
        workOrder: {
          moduleId: 'mod_buck',
          title: 'Buck',
          layoutStrategy: 'passive_array',
          regionBox: { minXMm: 0, minYMm: 0, maxXMm: 20, maxYMm: 20 },
          refs: [],
        },
        parts: [],
      },
      headers,
    );
    assert.notEqual(planInScope.status, 403);

    // (d) ticket-context (GET & POST) targeting wrong moduleId or wrong dispatchEpoch -> 403 module_scope_violation
    const tcGetWrong = await requestJson(
      'GET',
      '/api/eda/pcb/ticket-context?ticket=t1&moduleId=mod_bpf',
      undefined,
      headers,
    );
    assert.equal(tcGetWrong.status, 403);
    assert.equal(tcGetWrong.data.code, 'module_scope_violation');

    const tcPostWrong = await requestJson(
      'POST',
      '/api/eda/pcb/ticket-context',
      { ticket: 't1', moduleId: 'mod_buck', dispatchEpoch: 2 },
      headers,
    );
    assert.equal(tcPostWrong.status, 403);
    assert.equal(tcPostWrong.data.code, 'module_scope_violation');

    const tcInScope = await requestJson(
      'POST',
      '/api/eda/pcb/ticket-context',
      { ticket: 'nonexistent-t1', moduleId: 'mod_buck', dispatchEpoch: 1 },
      headers,
    );
    assert.equal(tcInScope.status, 404); // passed RBAC & scope check, reached ticket lookup

    // (e) trial-edit & export-module-digest targeting wrong module -> 403 module_scope_violation
    const trialWrong = await requestJson(
      'POST',
      '/api/eda/pcb/trial-edit',
      { ticket: 't1', moduleId: 'mod_bpf', edit: {} },
      headers,
    );
    assert.equal(trialWrong.status, 403);
    assert.equal(trialWrong.data.code, 'module_scope_violation');

    const digestWrong = await requestJson(
      'POST',
      '/api/eda/pcb/export-module-digest',
      { cwd: tmpWs, module_id: 'mod_bpf' },
      headers,
    );
    assert.equal(digestWrong.status, 403);
    assert.equal(digestWrong.data.code, 'module_scope_violation');

    // (f) gate/status complete_local / fail_local / submit_module_digest targeting wrong moduleId or epoch -> 403 module_scope_violation
    const completeWrongMod = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'complete_local', moduleId: 'mod_bpf', dispatchEpoch: 1 },
      headers,
    );
    assert.equal(completeWrongMod.status, 403);
    assert.equal(completeWrongMod.data.code, 'module_scope_violation');

    const completeWrongEpoch = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'complete_local', moduleId: 'mod_buck', dispatchEpoch: 2 },
      headers,
    );
    assert.equal(completeWrongEpoch.status, 403);
    assert.equal(completeWrongEpoch.data.code, 'module_scope_violation');

    const failWrongMod = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'fail_local', payload: { moduleId: 'mod_bpf', dispatchEpoch: 1 } },
      headers,
    );
    assert.equal(failWrongMod.status, 403);
    assert.equal(failWrongMod.data.code, 'module_scope_violation');

    const submitWrongEpoch = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'submit_module_digest', payload: { moduleId: 'mod_buck', dispatchEpoch: 2 } },
      headers,
    );
    assert.equal(submitWrongEpoch.status, 403);
    assert.equal(submitWrongEpoch.data.code, 'module_scope_violation');

    // (g) gate/status complete_local with matching moduleId & epoch passes RBAC (reaches gate state 409)
    const completeInScope = await requestJson(
      'POST',
      '/api/eda/pcb/gate/status',
      { cwd: tmpWs, action: 'complete_local', moduleId: 'mod_buck', dispatchEpoch: 1 },
      headers,
    );
    assert.equal(completeInScope.status, 409);
  });
});

test('6. strictAgentIdentity=true rejects anonymous calls with 403 missing_agent_identity while allowing human_ui with control secret', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, tmpWs, requestJson, registerRole }) => {
    // Anonymous requests rejected on gated endpoints
    const anonVerify = await requestJson('POST', '/api/eda/sch/electrical-verify', SAMPLE_I2C_VERIFY_BODY);
    assert.equal(anonVerify.status, 403);
    assert.equal(anonVerify.data.code, 'missing_agent_identity');

    const anonGateGet = await requestJson('GET', '/api/eda/pcb/gate/status');
    assert.equal(anonGateGet.status, 403);
    assert.equal(anonGateGet.data.code, 'missing_agent_identity');

    const anonSchemes = await requestJson('POST', '/api/knowledge/schemes/search', {
      query: 'ldo',
      hybrid: false,
    });
    assert.equal(anonSchemes.status, 403);
    assert.equal(anonSchemes.data.code, 'missing_agent_identity');

    const anonFloorplan = await requestJson('POST', '/api/eda/pcb/floorplan/draft', { cwd: tmpWs });
    assert.equal(anonFloorplan.status, 403);
    assert.equal(anonFloorplan.data.code, 'missing_agent_identity');

    // Spoofed human_ui with wrong control secret is treated as anonymous -> 403 missing_agent_identity
    const fakeHuman = await requestJson('POST', '/api/eda/sch/electrical-verify', SAMPLE_I2C_VERIFY_BODY, {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': 'bad-secret',
    });
    assert.equal(fakeHuman.status, 403);
    assert.equal(fakeHuman.data.code, 'missing_agent_identity');

    // Authenticated human_ui with valid x-eda-control-secret is allowed
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };
    const humanWhoami = await requestJson('GET', '/api/agent/whoami', undefined, humanHeaders);
    assert.equal(humanWhoami.status, 200);
    assert.equal(humanWhoami.data.verified, true);
    assert.equal(humanWhoami.data.authMode, 'human_ui');

    const humanVerify = await requestJson('POST', '/api/eda/sch/electrical-verify', SAMPLE_I2C_VERIFY_BODY, humanHeaders);
    assert.equal(humanVerify.status, 200);

    const humanGate = await requestJson('GET', '/api/eda/pcb/gate/status', undefined, humanHeaders);
    assert.equal(humanGate.status, 200);

    // Signed selection token also works cleanly under strict mode
    const sel = await registerRole({ sessionId: 'sess-strict-sel', role: 'selection' });
    const selVerify = await requestJson('POST', '/api/eda/sch/electrical-verify', SAMPLE_I2C_VERIFY_BODY, {
      'x-eda-identity-token': sel.identityToken,
    });
    assert.equal(selVerify.status, 200);
  });
});

test('7. P0-1: strictAgentIdentity=true deny-by-default blocks anonymous probes on ALL mutating routes with zero side effects', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ base, tmpWs, tmpPi, requestJson }) => {
    assert.ok(
      path.resolve(tmpPi).startsWith(path.resolve(os.tmpdir())),
      `tmpPi must be isolated inside system temp dir, got: ${tmpPi}`,
    );

    const mutatingProbes = [
      ['POST', '/api/eda/pcb/constraints', { cwd: tmpWs, action: 'upsert', locked_refs: [{ ref: 'U99', reason: 'anon' }] }],
      ['POST', '/api/eda/pcb/constraints', { cwd: tmpWs, locked_refs: [{ ref: 'U99', reason: 'omitted-action' }] }],
      ['POST', '/api/workflow/plan', { cwd: tmpWs, plan_yaml: 'tasks:\n  - id: anon\n' }],
      ['POST', '/api/workflow/artifact', { cwd: tmpWs, task_id: 'm1', summary: 'anon-no-role' }],
      // Self-asserted unsigned body.role MUST NOT bypass strictAgentIdentity=true!
      ['POST', '/api/workflow/artifact', { cwd: tmpWs, task_id: 'm1', role: 'selection', summary: 'anon-body-role' }],
      ['POST', '/api/workflow/task-status', { cwd: tmpWs, task_id: 'm1', status: 'completed' }],
      [
        'POST',
        '/api/knowledge/lessons/record',
        { kind: 'pitfall', title: 'anon-verified', pitfall: 'p', remedy: 'r', trust_level: 'verified' },
      ],
      [
        'POST',
        '/api/knowledge/modules/ingest',
        { module_id: 'mod-anon-probe', title: 'Anon Mod', domain: 'power', summary: 'x' },
      ],
      ['POST', '/api/knowledge/modules/mod-anon-probe/verify', { moduleId: 'mod-anon-probe', promoted: true }],
      ['PATCH', '/api/knowledge/modules/mod-anon-probe', { title: 'hijack' }],
      ['DELETE', '/api/knowledge/modules/mod-anon-probe', undefined],
      ['PATCH', '/api/knowledge/lessons/lesson-anon-probe', { trust_level: 'verified' }],
      ['DELETE', '/api/knowledge/lessons/lesson-anon-probe', undefined],
      ['POST', '/api/knowledge/modules/seed', {}],
      ['POST', '/api/knowledge/modules/instantiate', { module_id: 'mod-anon-probe' }],
      ['POST', '/api/memory/parts', { lcsc_id: 'C999999', mpn: 'ANON-PART' }],
      ['PATCH', '/api/memory/parts/C999999', { trust_level: 'verified' }],
      ['DELETE', '/api/memory/parts/C999999', undefined],
      ['POST', '/api/parts/datasheet-facts', { lcsc_id: 'C999999', facts: {} }],
      ['POST', '/api/memory/unified-reindex', { force: true }],
      ['POST', '/api/memory/compact', {}],
      ['POST', '/api/memory/reindex', {}],
      ['POST', '/api/memory/catalog-reindex', { force: true }],
      ['POST', '/api/memory/delete-space', { space: 'default' }],
      ['POST', '/api/memory/prune-spaces', {}],
      ['POST', '/api/memory/restore-seed', {}],
      ['POST', '/api/memory/export-private', {}],
      ['POST', '/api/memory/merge-package', { path: 'nonexistent.db' }],
      ['POST', '/api/eda/pcb/proposals/dismiss', { id: 'p1' }],
      ['POST', '/api/eda/pcb/layout', { action: 'preview' }],
      ['POST', '/api/eda/workspace/git-init', { projectDir: tmpWs }],
      ['POST', '/api/eda/workspace/checkpoint', { projectDir: tmpWs }],
      ['POST', '/api/eda/worktrees', { projectDir: tmpWs, action: 'create', name: 'anon' }],
      ['DELETE', '/api/eda/migration/staging', { clearAll: true }],
      ['POST', '/api/eda/migration/export-online', { projects: [] }],
      // Deny-by-default fallback for any unlisted /api/* mutating route
      ['POST', '/api/future/unlisted-mutation', { hack: true }],
      ['PUT', '/api/future/unlisted-put', { hack: true }],
      ['DELETE', '/api/future/unlisted-delete', undefined],
    ];

    for (const [method, urlPath, body] of mutatingProbes) {
      const res = await requestJson(method, urlPath, body);
      assert.equal(
        res.status,
        403,
        `Expected 403 for anonymous ${method} ${urlPath}, got ${res.status}: ${JSON.stringify(res.data)}`,
      );
      assert.equal(
        res.data?.code,
        'missing_agent_identity',
        `Expected missing_agent_identity for anonymous ${method} ${urlPath}, got ${JSON.stringify(res.data)}`,
      );
    }

    // Binary application/octet-stream upload to /api/memory/merge-package must also be rejected before reading stream
    const binRes = await fetch(`${base}/api/memory/merge-package`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('SQLite format 3\0dummy'),
    });
    assert.equal(binRes.status, 403);
    const binJson = await binRes.json();
    assert.equal(binJson.code, 'missing_agent_identity');

    // Unsigned x-eda-agent-role header (without signed token) MUST also be rejected under strictAgentIdentity=true
    const unsignedHeaderRes = await requestJson(
      'POST',
      '/api/workflow/plan',
      { cwd: tmpWs, plan_yaml: 'tasks: []\n' },
      { 'x-eda-agent-role': 'orchestrator' },
    );
    assert.equal(unsignedHeaderRes.status, 403);
    assert.equal(unsignedHeaderRes.data?.code, 'missing_agent_identity');

    // Verify zero disk side effects from anonymous probes
    assert.equal(fs.existsSync(path.join(tmpWs, '.eda-agent', 'pcb-constraints.yaml')), false);
    assert.equal(fs.existsSync(path.join(tmpWs, '.eda-agent', 'plan.yaml')), false);
  });
});

test('8. P0-1: Cross-role least-privilege, lesson trust_level escalation guard, constraints/layout scope & human_ui control plane', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, tmpWs, requestJson, registerRole }) => {
    const sel = await registerRole({ sessionId: 'sess-p0-sel', role: 'selection' });
    const orch = await registerRole({ sessionId: 'sess-p0-orch', role: 'orchestrator' });
    const aud = await registerRole({ sessionId: 'sess-p0-aud', role: 'audit' });
    const rev = await registerRole({ sessionId: 'sess-p0-rev', role: 'pcb_review' });
    const fp = await registerRole({ sessionId: 'sess-p0-fp', role: 'pcb_floorplan' });
    const lay = await registerRole({
      sessionId: 'sess-p0-lay',
      role: 'pcb_layout',
      moduleId: 'mod_buck',
      dispatchEpoch: 1,
    });
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };

    // --- Trust-level escalation guard on /api/knowledge/lessons/record ---
    const selVerifiedSnake = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'sel-try-verified', pitfall: 'p', remedy: 'r', trust_level: 'verified' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selVerifiedSnake.status, 403);
    assert.equal(selVerifiedSnake.data.code, 'role_forbidden');

    const selVerifiedCamel = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'sel-try-camel', pitfall: 'p', remedy: 'r', trustLevel: 'verified' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selVerifiedCamel.status, 403);
    assert.equal(selVerifiedCamel.data.code, 'role_forbidden');

    const selImplicitGuideline = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'guideline', title: 'sel-try-guideline', body: 'rule' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selImplicitGuideline.status, 403);
    assert.equal(selImplicitGuideline.data.code, 'role_forbidden');

    const selCandidate = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'sel-candidate-ok', pitfall: 'p', remedy: 'r', trust_level: 'candidate' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selCandidate.status, 200);
    assert.equal(selCandidate.data.lesson?.trust_level, 'candidate');

    const audVerified = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'aud-verified-ok', pitfall: 'p', remedy: 'r', trust_level: 'verified' },
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.equal(audVerified.status, 200);
    assert.equal(audVerified.data.lesson?.trust_level, 'verified');

    const revVerified = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'rev-verified-ok', pitfall: 'p', remedy: 'r', trust_level: 'verified' },
      { 'x-eda-identity-token': rev.identityToken },
    );
    assert.equal(revVerified.status, 200);
    assert.equal(revVerified.data.lesson?.trust_level, 'verified');

    // --- Cross-role denials for selection & orchestrator on restricted mutating routes ---
    const selForbiddenRoutes = [
      ['POST', '/api/workflow/plan', { cwd: tmpWs, plan_yaml: 'tasks: []\n' }],
      ['POST', '/api/eda/pcb/constraints', { cwd: tmpWs, action: 'upsert', locked_refs: [] }],
      ['POST', '/api/memory/compact', {}],
      ['POST', '/api/memory/unified-reindex', { force: false }],
      ['POST', '/api/knowledge/modules/seed', {}],
      ['POST', '/api/knowledge/modules/mod_x/verify', { moduleId: 'mod_x' }],
      ['PATCH', '/api/knowledge/modules/mod_x', { title: 'nope' }],
      ['DELETE', '/api/knowledge/modules/mod_x', undefined],
      ['POST', '/api/eda/pcb/proposals/dismiss', { id: 'p1' }],
      ['POST', '/api/eda/workspace/checkpoint', { projectDir: tmpWs }],
    ];
    for (const [method, urlPath, body] of selForbiddenRoutes) {
      const res = await requestJson(method, urlPath, body, { 'x-eda-identity-token': sel.identityToken });
      assert.equal(
        res.status,
        403,
        `selection should get 403 on ${method} ${urlPath}, got ${res.status}: ${JSON.stringify(res.data)}`,
      );
      assert.equal(res.data.code, 'role_forbidden');
    }

    // Pure admin routes reject even orchestrator (human_ui only)
    const orchCompact = await requestJson(
      'POST',
      '/api/memory/compact',
      {},
      { 'x-eda-identity-token': orch.identityToken },
    );
    assert.equal(orchCompact.status, 403);
    assert.equal(orchCompact.data.code, 'role_forbidden');

    // Role spoof detection on /api/workflow/artifact when body.role mismatches token role
    const artSpoof = await requestJson(
      'POST',
      '/api/workflow/artifact',
      { cwd: tmpWs, task_id: 'm1', role: 'audit', summary: 'spoof' },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(artSpoof.status, 403);
    assert.equal(artSpoof.data.code, 'role_spoof_detected');

    // --- /api/eda/pcb/constraints action split & pcb_layout scope binding ---
    const fpReadConstraints = await requestJson(
      'POST',
      '/api/eda/pcb/constraints',
      { cwd: tmpWs, action: 'read' },
      { 'x-eda-identity-token': fp.identityToken },
    );
    assert.equal(fpReadConstraints.status, 200);

    const fpUpsertConstraints = await requestJson(
      'POST',
      '/api/eda/pcb/constraints',
      { cwd: tmpWs, action: 'upsert', locked_refs: [] },
      { 'x-eda-identity-token': fp.identityToken },
    );
    assert.equal(fpUpsertConstraints.status, 403);
    assert.equal(fpUpsertConstraints.data.code, 'role_forbidden');

    const layConstraintsWrongMod = await requestJson(
      'POST',
      '/api/eda/pcb/constraints',
      { cwd: tmpWs, action: 'upsert', moduleId: 'mod_bpf', locked_refs: [] },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layConstraintsWrongMod.status, 403);
    assert.equal(layConstraintsWrongMod.data.code, 'module_scope_violation');

    const layConstraintsWrongEpoch = await requestJson(
      'POST',
      '/api/eda/pcb/constraints',
      { cwd: tmpWs, action: 'upsert', moduleId: 'mod_buck', dispatchEpoch: 2, locked_refs: [] },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layConstraintsWrongEpoch.status, 403);
    assert.equal(layConstraintsWrongEpoch.data.code, 'module_scope_violation');

    const layConstraintsOk = await requestJson(
      'POST',
      '/api/eda/pcb/constraints',
      { cwd: tmpWs, action: 'upsert', moduleId: 'mod_buck', dispatchEpoch: 1, locked_refs: [{ ref: 'U1', reason: 'anchor' }] },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layConstraintsOk.status, 200);

    // /api/eda/pcb/layout enforces role + pcb_layout moduleId scope
    const selLayout = await requestJson(
      'POST',
      '/api/eda/pcb/layout',
      { action: 'preview', moduleId: 'mod_buck' },
      { 'x-pinion-pcb': '1', 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selLayout.status, 403);
    assert.equal(selLayout.data.code, 'role_forbidden');

    const layLayoutWrongMod = await requestJson(
      'POST',
      '/api/eda/pcb/layout',
      { action: 'preview', moduleId: 'mod_bpf', dispatchEpoch: 1 },
      { 'x-pinion-pcb': '1', 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layLayoutWrongMod.status, 403);
    assert.equal(layLayoutWrongMod.data.code, 'module_scope_violation');

    // --- human_ui + valid x-eda-control-secret succeeds on admin, workflow, constraints & verified lessons ---
    const humanCompact = await requestJson('POST', '/api/memory/compact', {}, humanHeaders);
    assert.equal(humanCompact.status, 200);

    const humanSeed = await requestJson('POST', '/api/knowledge/modules/seed', {}, humanHeaders);
    assert.equal(humanSeed.status, 200);

    const humanPlan = await requestJson(
      'POST',
      '/api/workflow/plan',
      {
        cwd: tmpWs,
        plan_yaml: 'project: human-test\ntasks:\n  - id: mod_pwr\n    title: Power\n    status: pending\n',
      },
      humanHeaders,
    );
    assert.equal(humanPlan.status, 200);

    const humanLesson = await requestJson(
      'POST',
      '/api/knowledge/lessons/record',
      { kind: 'pitfall', title: 'human-verified-ok', pitfall: 'p', remedy: 'r', trust_level: 'verified' },
      humanHeaders,
    );
    assert.equal(humanLesson.status, 200);
    assert.equal(humanLesson.data.lesson?.trust_level, 'verified');
  });
});

test('9. P1-3: /api/eda/sch/audit and /api/eda/inspect/* enforce RBAC BEFORE ensureEdaConnected() (403, never 503 leak)', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, tmpWs, requestJson, registerRole }) => {
    const sel = await registerRole({ sessionId: 'sess-p13-sel', role: 'selection' });
    const lay = await registerRole({ sessionId: 'sess-p13-lay', role: 'pcb_layout', moduleId: 'mod_buck', dispatchEpoch: 1 });
    const aud = await registerRole({ sessionId: 'sess-p13-aud', role: 'audit' });
    const scr = await registerRole({ sessionId: 'sess-p13-scr', role: 'script' });
    const orch = await registerRole({ sessionId: 'sess-p13-orch', role: 'orchestrator' });
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };

    // Without JLC EDA connected, anonymous MUST get 403 missing_agent_identity (NEVER 503)
    const anonAudit = await requestJson('POST', '/api/eda/sch/audit', { cwd: tmpWs });
    assert.equal(anonAudit.status, 403);
    assert.equal(anonAudit.data.code, 'missing_agent_identity');

    // Disallowed roles MUST get 403 role_forbidden (NEVER 503)
    const selAudit = await requestJson(
      'POST',
      '/api/eda/sch/audit',
      { cwd: tmpWs },
      { 'x-eda-identity-token': sel.identityToken },
    );
    assert.equal(selAudit.status, 403);
    assert.equal(selAudit.data.code, 'role_forbidden');

    const layAudit = await requestJson(
      'POST',
      '/api/eda/sch/audit',
      { cwd: tmpWs },
      { 'x-eda-identity-token': lay.identityToken },
    );
    assert.equal(layAudit.status, 403);
    assert.equal(layAudit.data.code, 'role_forbidden');

    // Authorized roles & human_ui pass RBAC and reach ensureEdaConnected() (503 when EDA offline, 200/500 when live EDA connected)
    for (const [label, headers] of [
      ['audit', { 'x-eda-identity-token': aud.identityToken }],
      ['script', { 'x-eda-identity-token': scr.identityToken }],
      ['orchestrator', { 'x-eda-identity-token': orch.identityToken }],
      ['human_ui', humanHeaders],
    ]) {
      const res = await requestJson('POST', '/api/eda/sch/audit', { cwd: tmpWs }, headers);
      assert.ok(
        res.status === 503 || res.status === 500 || res.status === 200,
        `${label} should pass RBAC on /api/eda/sch/audit (never 403), got ${res.status}: ${JSON.stringify(res.data)}`,
      );
    }

    // /api/eda/inspect/* also runs RBAC BEFORE ensureEdaConnected()
    const anonInspect = await requestJson('POST', '/api/eda/inspect/overview', {});
    assert.equal(anonInspect.status, 403);
    assert.equal(anonInspect.data.code, 'missing_agent_identity');

    const audInspect = await requestJson(
      'POST',
      '/api/eda/inspect/overview',
      {},
      { 'x-eda-identity-token': aud.identityToken },
    );
    assert.ok(
      audInspect.status === 503 || audInspect.status === 500 || audInspect.status === 200,
      `audit should pass RBAC on /api/eda/inspect/overview (never 403), got ${audInspect.status}`,
    );
  });
});

test('10. P2-1: Strict mode read-route disclosure policy keeps 4 public health probes open and gates workspace/board reads', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, tmpWs, requestJson, registerRole }) => {
    const aud = await registerRole({ sessionId: 'sess-p21-aud', role: 'audit' });
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };

    // Documented public read-only health probes remain 200 anonymously
    for (const healthPath of [
      '/health',
      '/api/eda/environment',
      '/api/eda/pcb/rust-core/status',
      '/api/eda/neural/status',
    ]) {
      const res = await requestJson('GET', healthPath);
      assert.equal(
        res.status,
        200,
        `Public health probe GET ${healthPath} must return 200, got ${res.status}: ${JSON.stringify(res.data)}`,
      );
    }

    // Protected workspace/board/knowledge/memory GET endpoints reject anonymous callers in strict mode
    const protectedGets = [
      '/api/eda/pcb/brief',
      '/api/workflow/plan',
      '/api/workflow/module?task_id=m1',
      '/api/eda/pcb/proposals',
      '/api/eda/pcb/constraints',
      '/api/eda/pcb/layout',
      '/api/eda/pcb/gate/status',
      '/api/eda/pcb/ticket-context?ticket=t1',
      '/api/eda/projects',
      `/api/eda/eprj3/tree?projectDir=${encodeURIComponent(tmpWs)}`,
      '/api/memory/stats',
      '/api/memory/parts',
      '/api/knowledge/modules',
      '/api/knowledge/lessons',
      `/api/eda/worktrees?projectDir=${encodeURIComponent(tmpWs)}`,
      '/api/eda/migration/state',
    ];
    for (const p of protectedGets) {
      const res = await requestJson('GET', p);
      assert.equal(
        res.status,
        403,
        `Anonymous GET ${p} must return 403 in strict mode, got ${res.status}: ${JSON.stringify(res.data)}`,
      );
      assert.equal(res.data?.code, 'missing_agent_identity');
    }

    // Read-only POST queries also reject anonymous callers in strict mode
    for (const p of [
      '/api/knowledge/modules/search',
      '/api/knowledge/lessons/search',
      '/api/knowledge/dispatch-recall',
      '/api/memory/parts/search',
      '/api/eda/pcb/overview',
      '/api/eda/pcb/module-digests/load',
    ]) {
      const res = await requestJson('POST', p, { cwd: tmpWs, query: 'ldo' });
      assert.equal(
        res.status,
        403,
        `Anonymous POST ${p} must return 403 in strict mode, got ${res.status}: ${JSON.stringify(res.data)}`,
      );
      assert.equal(res.data?.code, 'missing_agent_identity');
    }

    // Valid signed agent token & human_ui CAN access protected read routes
    for (const headers of [{ 'x-eda-identity-token': aud.identityToken }, humanHeaders]) {
      const briefRes = await requestJson('GET', `/api/eda/pcb/brief?cwd=${encodeURIComponent(tmpWs)}`, undefined, headers);
      assert.equal(briefRes.status, 200);
      const planRes = await requestJson('GET', `/api/workflow/plan?cwd=${encodeURIComponent(tmpWs)}`, undefined, headers);
      assert.equal(planRes.status, 200);
      const statsRes = await requestJson('GET', '/api/memory/stats', undefined, headers);
      assert.equal(statsRes.status, 200);
    }
  });
});

test('11. Static route-coverage invariant: centralized pre-dispatch RBAC guard sits before all /api/* handlers and all ensureEdaConnected() calls', () => {
  const serverPath = path.resolve(import.meta.dirname, '../src/server.ts');
  const src = fs.readFileSync(serverPath, 'utf8');
  const lines = src.split(/\r?\n/);

  const createServerLine = lines.findIndex((l) => l.includes('const server = http.createServer('));
  const guardLine = lines.findIndex((l) =>
    l.includes("if (urlPath.startsWith('/api/') && !(await enforceDefaultRouteRbac()))"),
  );
  assert.ok(createServerLine > 0, 'http.createServer must exist in src/server.ts');
  assert.ok(guardLine > createServerLine, 'centralized enforceDefaultRouteRbac guard must sit inside http.createServer');

  // Verify ONLY the 3 control-plane identity routes (/register, /revoke, /whoami) appear as top-level handlers before the centralized guard
  const allowedPreGuardApiRoutes = new Set([
    '/api/agent/identity/register',
    '/api/agent/identity/revoke',
    '/api/agent/whoami',
  ]);
  for (let i = createServerLine; i < guardLine; i++) {
    const exactMatch = lines[i].match(/^ {4}if\s*\(\s*urlPath\s*===\s*'(\/api\/[^']+)'/);
    if (exactMatch) {
      assert.ok(
        allowedPreGuardApiRoutes.has(exactMatch[1]),
        `Unexpected /api/* handler before centralized enforceDefaultRouteRbac guard at line ${i + 1}: ${exactMatch[1]}`,
      );
    }
    const prefixMatch = lines[i].match(/^ {4}if\s*\(\s*urlPath\.startsWith\(\s*'(\/api\/[^']+)'/);
    assert.equal(
      prefixMatch,
      null,
      `Unexpected /api/* prefix handler before centralized enforceDefaultRouteRbac guard at line ${i + 1}: ${lines[i]}`,
    );
  }

  // Verify PUBLIC_READ_ONLY_HEALTH_ENDPOINTS contains ONLY the 4 documented public health probes
  const healthSetMatch = src.match(/const PUBLIC_READ_ONLY_HEALTH_ENDPOINTS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(healthSetMatch, 'PUBLIC_READ_ONLY_HEALTH_ENDPOINTS must be explicitly defined in src/server.ts');
  const healthPaths = [...healthSetMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(healthPaths.sort(), [
    '/api/eda/environment',
    '/api/eda/neural/status',
    '/api/eda/pcb/rust-core/status',
    '/health',
  ]);

  // Verify every ensureEdaConnected() call inside route handlers is below the centralized guard AND preceded by enforceAgentRbac
  const handlerStartLine = guardLine + 1;
  let checkedEdaCalls = 0;
  for (let i = handlerStartLine; i < lines.length; i++) {
    if (lines[i].includes('ensureEdaConnected()')) {
      checkedEdaCalls += 1;
      const windowBefore = lines.slice(Math.max(handlerStartLine, i - 25), i).join('\n');
      assert.ok(
        windowBefore.includes('enforceAgentRbac('),
        `ensureEdaConnected() at src/server.ts:${i + 1} must be preceded by enforceAgentRbac()`,
      );
    }
  }
  assert.ok(checkedEdaCalls >= 6, `Expected at least 6 ensureEdaConnected() handler guards, found ${checkedEdaCalls}`);
});

test('12. N1: strictAgentIdentity=true minimizes anonymous public health payloads (no project lists or absolute paths)', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, requestJson, registerRole }) => {
    const anonEnv = await requestJson('GET', '/api/eda/environment');
    assert.equal(anonEnv.status, 200);
    assert.equal(anonEnv.data?.mode, 'health_summary');
    assert.equal(anonEnv.data?.authenticated, false);
    assert.equal('localEprj3Projects' in (anonEnv.data ?? {}), false);
    assert.equal('onlineBackups' in (anonEnv.data ?? {}), false);
    assert.equal('configPaths' in (anonEnv.data ?? {}), false);
    const anonEnvJson = JSON.stringify(anonEnv.data);
    assert.equal(/[A-Za-z]:\\\\/.test(anonEnvJson), false, `Anonymous /api/eda/environment leaked Windows path: ${anonEnvJson}`);

    for (const p of ['/api/eda/pcb/rust-core/status', '/api/eda/neural/status']) {
      const r = await requestJson('GET', p);
      assert.equal(r.status, 200);
      assert.equal(r.data?.mode, 'health_summary');
      assert.equal(r.data?.authenticated, false);
      const raw = JSON.stringify(r.data);
      assert.equal(/[A-Za-z]:\\\\/.test(raw), false, `Anonymous ${p} leaked Windows path: ${raw}`);
    }

    // Authenticated signed token & human_ui still receive full environment details
    const orch = await registerRole({ sessionId: 'sess-n1-orch', role: 'orchestrator' });
    const humanHeaders = { 'x-eda-caller': 'human_ui', 'x-eda-control-secret': daemon.controlSecret };
    for (const headers of [{ 'x-eda-identity-token': orch.identityToken }, humanHeaders]) {
      const fullEnv = await requestJson('GET', '/api/eda/environment', undefined, headers);
      assert.equal(fullEnv.status, 200);
      assert.notEqual(fullEnv.data?.mode, 'health_summary');
      assert.ok('configPaths' in (fullEnv.data ?? {}) || 'localEprj3Projects' in (fullEnv.data ?? {}));
    }
  });
});
