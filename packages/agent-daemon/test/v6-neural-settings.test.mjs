import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  DEFAULT_NEURAL_CONFIG,
  KNOWN_NEURAL_MODEL_IDS,
  clearToolsConfigCache,
  readNeuralModelsConfig,
  readToolsConfig,
  sanitizeNeuralConfig,
  writeToolsConfig,
} from '../dist/tools/toolsConfig.js';
import {
  NeuralModelRegistry,
  configureNeuralModelRegistry,
  deviceToProviders,
  getActiveNeuralRegistryCount,
  getNeuralModelRegistry,
  getNeuralModelStatus,
  registerNeuralExitHook,
  reloadNeuralModelRegistryFromConfig,
  shutdownNeuralModels,
  testNeuralRuntime,
  unregisterNeuralExitHook,
} from '../dist/ml/modelRegistry.js';
import { sha256File } from '../dist/ml/ortWorkerManager.js';
import { startDaemon } from '../dist/server.js';
import { resetSubcircuitStore } from '../dist/tools/subcircuitStore.js';
import { resetLessonSkillStore } from '../dist/tools/lessonSkillStore.js';
import { resetPartsMemoryService } from '../dist/tools/partsMemoryService.js';
import { closeWorkflowResources } from '../dist/tools/workflowService.js';
import { shutdownRustWorker } from '../dist/pcb/rustCoreBridge.js';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // ignore Windows temp-handle races
  }
}

function snapshotEnv(keys) {
  const saved = {};
  for (const k of keys) saved[k] = process.env[k];
  return () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
}

const NEURAL_ENV_KEYS = [
  'PI_CODING_AGENT_DIR',
  'EDA_ORT_PROVIDERS',
  'EDA_ORT_PYTHON',
  'EDA_NEURAL_DISABLED',
  'EDA_NEURAL_MODELS',
  'EDA_ORT_DISABLE',
  'EDA_PORT',
  'EDA_STRICT_AGENT_IDENTITY',
];

async function withDaemon(opts, fn) {
  const restoreEnv = snapshotEnv(NEURAL_ENV_KEYS);
  const tmpWs = makeTmpDir('v6-neural-ws-');
  const tmpPi = makeTmpDir('v6-neural-pi-');
  process.env.EDA_PORT = '0';
  process.env.PI_CODING_AGENT_DIR = tmpPi;
  delete process.env.EDA_STRICT_AGENT_IDENTITY;
  delete process.env.EDA_ORT_PROVIDERS;
  delete process.env.EDA_ORT_PYTHON;
  delete process.env.EDA_NEURAL_DISABLED;
  delete process.env.EDA_NEURAL_MODELS;
  delete process.env.EDA_ORT_DISABLE;
  clearToolsConfigCache();
  await shutdownNeuralModels({ force: true });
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
    await shutdownNeuralModels({ force: true });
    shutdownRustWorker();
    closeWorkflowResources({ force: true });
    resetSubcircuitStore({ force: true });
    resetLessonSkillStore({ force: true });
    resetPartsMemoryService();
    clearToolsConfigCache();
    restoreEnv();
    rmDirSafe(tmpWs);
    rmDirSafe(tmpPi);
  }
}

test.after(async () => {
  await shutdownNeuralModels({ force: true });
  shutdownRustWorker();
});

// ============================================================================
// 1. sanitizeNeuralConfig + read/writeToolsConfig sibling preservation
// ============================================================================

test('1. sanitizeNeuralConfig normalizes dml->directml, clamps bounds, filters unknown models, and trims pythonBin', () => {
  const def = sanitizeNeuralConfig(undefined);
  assert.deepEqual(def, DEFAULT_NEURAL_CONFIG);
  assert.equal('pythonBin' in def, false);

  const normalized = sanitizeNeuralConfig({
    enabled: false,
    device: '  DML  ',
    vramWarnGb: 0.5,
    vramHardLimitGb: 1.0,
    idleUnloadSec: 3,
    pythonBin: '   ',
    models: {
      draft: true,
      macro: false,
      unknown_model: true,
      sense: false,
      micro_fast: 'yes',
      micro_turbo: 1,
    },
  });
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.device, 'directml');
  assert.equal(normalized.vramWarnGb, 2);
  assert.equal(normalized.vramHardLimitGb, 2);
  assert.equal(normalized.idleUnloadSec, 10);
  assert.equal('pythonBin' in normalized, false);
  assert.deepEqual(normalized.models, { draft: true, macro: false });

  const high = sanitizeNeuralConfig({
    device: 'bogus_device',
    vramWarnGb: 24,
    vramHardLimitGb: 18, // below vramWarnGb -> must clamp up to 24
    idleUnloadSec: 9999,
    pythonBin: '  C:\\Python312\\python.exe  ',
    models: Object.fromEntries(KNOWN_NEURAL_MODEL_IDS.map((id) => [id, true])),
  });
  assert.equal(high.device, 'auto');
  assert.equal(high.vramWarnGb, 24);
  assert.equal(high.vramHardLimitGb, 24);
  assert.equal(high.idleUnloadSec, 600);
  assert.equal(high.pythonBin, 'C:\\Python312\\python.exe');
  assert.equal(Object.keys(high.models).length, KNOWN_NEURAL_MODEL_IDS.length);

  const ceiling = sanitizeNeuralConfig({ vramWarnGb: 120, vramHardLimitGb: 200 });
  assert.equal(ceiling.vramWarnGb, 64);
  assert.equal(ceiling.vramHardLimitGb, 64);
});

test('2. writeToolsConfig persists neural section while preserving sibling vision/ocr/memory/unknown keys', () => {
  const restoreEnv = snapshotEnv(NEURAL_ENV_KEYS);
  const tmpPi = makeTmpDir('v6-tools-cfg-');
  try {
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    clearToolsConfigCache();

    const cfgPath = path.join(tmpPi, 'tools-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          search: { provider: 'tavily', tavilyApiKey: 'tv-secret' },
          vision: { enabled: true, provider: 'openai', modelId: 'gpt-4o' },
          ocr: { enabled: true, provider: 'zhipu', modelId: 'glm-ocr' },
          memory: { enabled: false, maxVectorSpaces: 6, reranker: { topK: 24 } },
          customExtension: { keepMe: 42 },
        },
        null,
        2,
      ),
      'utf8',
    );

    const before = readToolsConfig();
    assert.equal(before.vision.enabled, true);
    assert.equal(before.memory.enabled, false);
    assert.equal(before.memory.maxVectorSpaces, 6);
    assert.deepEqual(before.neural, DEFAULT_NEURAL_CONFIG);

    // Write updated neural config
    const saved = writeToolsConfig({
      ...before,
      neural: {
        enabled: true,
        device: 'dml',
        vramWarnGb: 10,
        vramHardLimitGb: 11.5,
        idleUnloadSec: 90,
        pythonBin: '  /opt/py/bin/python  ',
        models: { macro: false, bogus: true },
      },
    });
    assert.equal(saved.neural?.device, 'directml');
    assert.equal(saved.neural?.vramWarnGb, 10);
    assert.equal(saved.neural?.vramHardLimitGb, 11.5);
    assert.equal(saved.neural?.idleUnloadSec, 90);
    assert.equal(saved.neural?.pythonBin, '/opt/py/bin/python');
    assert.deepEqual(saved.neural?.models, { macro: false });

    // Verify raw file preserved vision, ocr, memory, search, AND unknown customExtension
    const rawDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(rawDisk.search.provider, 'tavily');
    assert.equal(rawDisk.vision.enabled, true);
    assert.equal(rawDisk.vision.modelId, 'gpt-4o');
    assert.equal(rawDisk.ocr.enabled, true);
    assert.equal(rawDisk.ocr.provider, 'zhipu');
    assert.equal(rawDisk.memory.enabled, false);
    assert.equal(rawDisk.memory.maxVectorSpaces, 6);
    assert.deepEqual(rawDisk.customExtension, { keepMe: 42 });

    // Calling writeToolsConfig WITHOUT neural must NOT clobber existing neural section
    const { neural: _omit, ...withoutNeural } = readToolsConfig();
    writeToolsConfig({
      ...withoutNeural,
      vision: { ...withoutNeural.vision, modelId: 'gpt-4.1' },
    });
    const afterSiblingWrite = readNeuralModelsConfig(tmpPi);
    assert.equal(afterSiblingWrite.device, 'directml');
    assert.equal(afterSiblingWrite.vramWarnGb, 10);
    assert.deepEqual(afterSiblingWrite.models, { macro: false });
    assert.equal(readToolsConfig().vision.modelId, 'gpt-4.1');
  } finally {
    clearToolsConfigCache();
    restoreEnv();
    rmDirSafe(tmpPi);
  }
});

// ============================================================================
// 2. NeuralModelRegistry config wiring, device mapping, per-model switch & hot-reload
// ============================================================================

test('3. NeuralModelRegistry honors tools-config.json neural settings, device mapping, MODEL_DISABLED & reload', async () => {
  const restoreEnv = snapshotEnv(NEURAL_ENV_KEYS);
  const tmpPi = makeTmpDir('v6-reg-cfg-');
  try {
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    delete process.env.EDA_ORT_PROVIDERS;
    delete process.env.EDA_ORT_PYTHON;
    delete process.env.EDA_NEURAL_DISABLED;
    delete process.env.EDA_NEURAL_MODELS;
    delete process.env.EDA_ORT_DISABLE;
    clearToolsConfigCache();

    // Device provider mapping unit check
    assert.deepEqual(deviceToProviders('auto'), ['cuda', 'directml', 'cpu']);
    assert.deepEqual(deviceToProviders('cuda'), ['cuda', 'cpu']);
    assert.deepEqual(deviceToProviders('directml'), ['directml', 'cpu']);
    assert.deepEqual(deviceToProviders('cpu'), ['cpu']);

    // A) Global enabled: false in tools-config.json
    writeToolsConfig({
      ...readToolsConfig(),
      neural: {
        enabled: false,
        device: 'cuda',
        vramWarnGb: 10,
        vramHardLimitGb: 12,
        idleUnloadSec: 45,
        models: {},
      },
    });
    const regDisabled = new NeuralModelRegistry();
    const stDisabled = regDisabled.status();
    assert.equal(stDisabled.enabled, false);
    assert.equal(stDisabled.config.enabled, false);
    assert.deepEqual(stDisabled.providers, ['cuda', 'cpu']);
    assert.equal(await regDisabled.isModelAvailable('macro'), false);
    const resDis = await regDisabled.inferModel('macro', []);
    assert.equal(resDis.ok, false);
    assert.equal(resDis.code, 'NEURAL_DISABLED');
    await regDisabled.shutdown();

    // B) Per-model switch: models.macro = false (no Python spawned!)
    writeToolsConfig({
      ...readToolsConfig(),
      neural: {
        enabled: true,
        device: 'directml',
        vramWarnGb: 11,
        vramHardLimitGb: 13,
        idleUnloadSec: 75,
        pythonBin: 'C:\\custom-py\\python.exe',
        models: { macro: false, draft: true },
      },
    });
    const regPerModel = new NeuralModelRegistry();
    const stPerModel = regPerModel.status();
    assert.equal(stPerModel.enabled, true);
    assert.deepEqual(stPerModel.providers, ['directml', 'cpu']);
    assert.equal(stPerModel.pythonCandidates[0], 'C:\\custom-py\\python.exe');
    assert.equal(stPerModel.config.pythonBin, 'C:\\custom-py\\python.exe');
    const macroEntry = stPerModel.models.find((m) => m.id === 'macro');
    const draftEntry = stPerModel.models.find((m) => m.id === 'draft');
    assert.ok(macroEntry && macroEntry.enabled === false);
    assert.ok(typeof macroEntry.bytes === 'number' && macroEntry.bytes > 0);
    assert.ok(draftEntry && draftEntry.enabled === true);

    assert.equal(await regPerModel.isModelAvailable('macro'), false);
    const resModelDisabled = await regPerModel.inferModel('macro', []);
    assert.equal(resModelDisabled.ok, false);
    assert.equal(resModelDisabled.modelId, 'macro');
    assert.equal(resModelDisabled.latencyMs, 0);
    assert.equal(resModelDisabled.providerUsed, 'none');
    assert.equal(resModelDisabled.code, 'MODEL_DISABLED');
    assert.equal(resModelDisabled.error, '该神经模型已在设置中禁用');
    // Confirm Python was never spawned
    assert.equal(regPerModel.status().runtimeReady, null);
    await regPerModel.shutdown();

    // C) Env overrides stay higher priority than tools-config.json
    process.env.EDA_ORT_PROVIDERS = 'cpu';
    process.env.EDA_NEURAL_DISABLED = '1';
    const regEnv = new NeuralModelRegistry();
    assert.deepEqual(regEnv.providers, ['cpu']);
    assert.equal(regEnv.status().enabled, false);
    await regEnv.shutdown();
    delete process.env.EDA_ORT_PROVIDERS;
    delete process.env.EDA_NEURAL_DISABLED;

    // D) reloadNeuralModelRegistryFromConfig() hot-reloads cleanly without leaking exit listeners
    writeToolsConfig({
      ...readToolsConfig(),
      neural: {
        enabled: true,
        device: 'cpu',
        vramWarnGb: 8,
        vramHardLimitGb: 10,
        idleUnloadSec: 30,
        models: { macro: false },
      },
    });
    const rel1 = await reloadNeuralModelRegistryFromConfig();
    assert.deepEqual(rel1.providers, ['cpu']);
    assert.equal(rel1.config.vramWarnGb, 8);
    assert.equal(rel1.models.find((m) => m.id === 'macro')?.enabled, false);

    const exitCountBefore = process.listenerCount('exit');
    writeToolsConfig({
      ...readToolsConfig(),
      neural: {
        enabled: true,
        device: 'auto',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 60,
        models: { macro: true },
      },
    });
    const rel2 = await reloadNeuralModelRegistryFromConfig();
    const rel3 = await reloadNeuralModelRegistryFromConfig();
    assert.deepEqual(rel2.providers, ['cuda', 'directml', 'cpu']);
    assert.equal(rel2.config.device, 'auto');
    assert.equal(rel2.models.find((m) => m.id === 'macro')?.enabled, true);
    assert.deepEqual(rel3.providers, ['cuda', 'directml', 'cpu']);
    assert.ok(process.listenerCount('exit') <= exitCountBefore + 1);
  } finally {
    await shutdownNeuralModels({ force: true });
    clearToolsConfigCache();
    restoreEnv();
    rmDirSafe(tmpPi);
  }
});

test('4. testNeuralRuntime emits Chinese CPU-only GPU hint deterministically when GPU requested on CPU-only ORT', async () => {
  const tmpDir = makeTmpDir('v6-mock-ort-');
  try {
    const fakeOnnx = path.join(tmpDir, 'macro.onnx');
    fs.writeFileSync(fakeOnnx, Buffer.from('FAKE_MACRO_ONNX'));
    const sha = await sha256File(fakeOnnx);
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
            version: 'mock-v1',
            path: 'macro.onnx',
            bytes: 15,
            sha256: sha,
            inputs: {
              node_feat: ['N', 28],
              edge_index: [2, 'E'],
              edge_attr: ['E', 5],
              batch: ['N'],
            },
            outputs: {
              pred: [3, 2],
            },
          },
        ],
      }),
      'utf8',
    );

    const mockWorker = path.join(tmpDir, 'mock_cpu_ort.py');
    fs.writeFileSync(
      mockWorker,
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
        '    h, _ = f',
        '    rid = h.get("request_id")',
        '    if h["op"] == "shutdown":',
        '        tx({"ok": True, "request_id": rid})',
        '        break',
        '    if h["op"] == "ping":',
        '        tx({"ok": True, "request_id": rid, "providers": ["CPUExecutionProvider"], "ort_version": "1.20.0-cpu-mock"})',
        '    elif h["op"] == "infer":',
        '        out_bytes = struct.pack("<6f", 0.1, 0.2, 0.3, 0.4, 0.5, 0.6)',
        '        tx({"ok": True, "request_id": rid, "provider_used": "cpu", "outputs": [{"name": "pred", "dtype": "float32", "shape": [3, 2], "byteOffset": 0, "byteLength": len(out_bytes)}]}, out_bytes)',
      ].join('\n'),
      'utf8',
    );

    await configureNeuralModelRegistry({
      manifestPath,
      workerScriptPath: mockWorker,
      providers: ['cuda', 'directml', 'cpu'],
      neuralConfig: {
        enabled: true,
        device: 'auto',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 60,
        models: {},
      },
    });

    const result = await testNeuralRuntime();
    assert.equal(result.ok, true);
    assert.equal(result.runtimeReady, true);
    assert.equal(result.ortVersion, '1.20.0-cpu-mock');
    assert.deepEqual(result.requestedProviders, ['cuda', 'directml', 'cpu']);
    assert.deepEqual(result.availableProviders, ['CPUExecutionProvider']);
    assert.ok(result.smokeInfer && result.smokeInfer.ok === true);
    assert.equal(result.smokeInfer.modelId, 'macro');
    assert.equal(result.smokeInfer.providerUsed, 'cpu');
    assert.ok(typeof result.hint === 'string' && result.hint.includes('CPUExecutionProvider'));
    assert.ok(result.hint.includes('onnxruntime-directml') && result.hint.includes('onnxruntime-gpu'));
    assert.deepEqual(getNeuralModelStatus().availableProviders, ['CPUExecutionProvider']);
  } finally {
    await shutdownNeuralModels({ force: true });
    rmDirSafe(tmpDir);
  }
});

// ============================================================================
// 3. HTTP Endpoints + RBAC + Strict Health Path Redaction + Real Smoke Test
// ============================================================================

test('5. HTTP /api/eda/neural/{reload,test,status} enforces strict RBAC, redacts anonymous paths, and passes real smoke inference', async () => {
  await withDaemon({ strictAgentIdentity: true }, async ({ daemon, tmpPi, requestJson, registerRole }) => {
    const humanHeaders = {
      'x-eda-caller': 'human_ui',
      'x-eda-control-secret': daemon.controlSecret,
    };
    const sel = await registerRole({ sessionId: 'sess-neural-sel', role: 'selection' });
    const selHeaders = { 'x-eda-identity-token': sel.identityToken };

    // A) Anonymous callers MUST be rejected with 403 missing_agent_identity on reload & test
    for (const ep of ['/api/eda/neural/reload', '/api/eda/neural/test']) {
      const anon = await requestJson('POST', ep, {});
      assert.equal(anon.status, 403, `Anonymous POST ${ep} must return 403`);
      assert.equal(anon.data?.code, 'missing_agent_identity');

      // Non-human agent token (selection) MUST be rejected with 403 role_forbidden
      const agentRes = await requestJson('POST', ep, {}, selHeaders);
      assert.equal(agentRes.status, 403, `Selection agent POST ${ep} must return 403`);
      assert.equal(agentRes.data?.code, 'role_forbidden');
    }

    // B) Write tools-config.json with auto GPU preference and hot-reload as human_ui
    writeToolsConfig({
      ...readToolsConfig(),
      neural: {
        enabled: true,
        device: 'auto',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 60,
        models: {},
      },
    });
    const reloadRes = await requestJson('POST', '/api/eda/neural/reload', {}, humanHeaders);
    assert.equal(reloadRes.status, 200, `human_ui reload failed: ${JSON.stringify(reloadRes.data)}`);
    assert.equal(reloadRes.data?.ok, true);
    assert.equal(reloadRes.data?.enabled, true);
    assert.deepEqual(reloadRes.data?.providers, ['cuda', 'directml', 'cpu']);
    assert.equal(reloadRes.data?.config?.device, 'auto');
    assert.equal(typeof reloadRes.data?.senseRustReady, 'boolean');
    assert.ok(Array.isArray(reloadRes.data?.models) && reloadRes.data.models.length >= 7);
    assert.ok(reloadRes.data.models.every((m) => typeof m.enabled === 'boolean' && typeof m.bytes === 'number'));

    // C) Run real self-test via POST /api/eda/neural/test as human_ui
    const testRes = await requestJson('POST', '/api/eda/neural/test', {}, humanHeaders);
    assert.equal(testRes.status, 200, `human_ui test failed: ${JSON.stringify(testRes.data)}`);
    assert.equal(testRes.data?.ok, true, `neural self-test failed: ${JSON.stringify(testRes.data)}`);
    assert.equal(testRes.data?.runtimeReady, true);
    assert.ok(typeof testRes.data?.ortVersion === 'string' && testRes.data.ortVersion.length > 0);
    assert.ok(Array.isArray(testRes.data?.availableProviders) && testRes.data.availableProviders.length >= 1);
    assert.deepEqual(testRes.data?.requestedProviders, ['cuda', 'directml', 'cpu']);
    assert.ok(testRes.data?.smokeInfer, 'smokeInfer must be present');
    assert.equal(testRes.data.smokeInfer.modelId, 'macro');
    assert.equal(testRes.data.smokeInfer.ok, true, `macro smokeInfer failed: ${JSON.stringify(testRes.data.smokeInfer)}`);
    assert.ok(['cuda', 'directml', 'cpu'].includes(testRes.data.smokeInfer.providerUsed));
    assert.equal(typeof testRes.data.smokeInfer.latencyMs, 'number');

    const hasGpuEp = testRes.data.availableProviders.some(
      (p) => p === 'CUDAExecutionProvider' || p === 'DmlExecutionProvider',
    );
    if (!hasGpuEp) {
      assert.ok(
        typeof testRes.data.hint === 'string' &&
          testRes.data.hint.includes('onnxruntime-directml') &&
          testRes.data.hint.includes('onnxruntime-gpu'),
        `Expected helpful CPU-only Chinese hint, got: ${JSON.stringify(testRes.data.hint)}`,
      );
    }

    // Invalid modelId returns 400
    const badModelRes = await requestJson('POST', '/api/eda/neural/test', { modelId: 'does_not_exist' }, humanHeaders);
    assert.equal(badModelRes.status, 400);

    // D) Anonymous GET /api/eda/neural/status under strict mode MUST strip ALL filesystem paths
    const anonStatus = await requestJson('GET', '/api/eda/neural/status');
    assert.equal(anonStatus.status, 200);
    assert.equal(anonStatus.data?.ok, true);
    assert.equal(anonStatus.data?.mode, 'health_summary');
    assert.equal(anonStatus.data?.authenticated, false);
    assert.equal(typeof anonStatus.data?.senseRustReady, 'boolean');
    assert.equal('pythonBin' in anonStatus.data, false);
    assert.equal('pythonCandidates' in anonStatus.data, false);
    assert.equal('manifestPath' in anonStatus.data, false);
    assert.equal('modelsDir' in anonStatus.data, false);
    assert.equal('pythonBin' in (anonStatus.data?.config ?? {}), false);
    for (const m of anonStatus.data?.models ?? []) {
      assert.equal('path' in m, false, `Anonymous model ${m.id} leaked path field`);
    }
    const rawAnon = JSON.stringify(anonStatus.data);
    assert.equal(/[A-Za-z]:\\\\/.test(rawAnon), false, `Anonymous /api/eda/neural/status leaked Windows path: ${rawAnon}`);

    // Authenticated human_ui receives full status including availableProviders and senseRustReady
    const authStatus = await requestJson('GET', '/api/eda/neural/status', undefined, humanHeaders);
    assert.equal(authStatus.status, 200);
    assert.notEqual(authStatus.data?.mode, 'health_summary');
    assert.equal(typeof authStatus.data?.senseRustReady, 'boolean');
    assert.ok(Array.isArray(authStatus.data?.availableProviders));
    assert.ok(typeof authStatus.data?.manifestPath === 'string');

    // Verify temp pi-home didn't leak out
    assert.equal(rawAnon.includes(tmpPi), false);
  });
});

test('6. Non-strict dev mode allows POST /api/eda/neural/reload without control headers', async () => {
  await withDaemon({ strictAgentIdentity: false }, async ({ requestJson }) => {
    const res = await requestJson('POST', '/api/eda/neural/reload', {});
    assert.equal(res.status, 200);
    assert.equal(res.data?.ok, true);
    assert.equal(typeof res.data?.senseRustReady, 'boolean');
  });
});

// ============================================================================
// P1-A2: hot-reload shutdown window, active-registry exit hook, serialized reload
// ============================================================================
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('7. P1-A2: reload shuts the OLD registry down first and only then publishes the new singleton', async () => {
  const restoreEnv = snapshotEnv(NEURAL_ENV_KEYS);
  const tmpPi = makeTmpDir('v6-reload-order-');
  const proto = NeuralModelRegistry.prototype;
  const origShutdown = proto.shutdown;
  try {
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    delete process.env.EDA_ORT_PROVIDERS;
    delete process.env.EDA_ORT_PYTHON;
    delete process.env.EDA_NEURAL_DISABLED;
    delete process.env.EDA_NEURAL_MODELS;
    delete process.env.EDA_ORT_DISABLE;
    clearToolsConfigCache();
    await shutdownNeuralModels({ force: true });

    const first = await configureNeuralModelRegistry({ disabled: true });
    assert.equal(getNeuralModelRegistry(), first);
    const baselineActive = getActiveNeuralRegistryCount();

    const events = [];
    let seq = 0;
    let singletonDuringWindow = null;
    proto.shutdown = async function patchedShutdown() {
      const id = ++seq;
      events.push(`start:${id}`);
      if (id === 1) singletonDuringWindow = getNeuralModelRegistry();
      await delay(80);
      await origShutdown.call(this);
      events.push(`end:${id}`);
    };

    // Two concurrent reloads must be serialized (no interleaved shutdown/swap pairs).
    const r1 = reloadNeuralModelRegistryFromConfig();
    const r2 = reloadNeuralModelRegistryFromConfig();
    await delay(20);
    // Inside the await window the OLD registry is still the published singleton (exit hook / callers see it).
    assert.equal(getNeuralModelRegistry(), first);
    const [s1, s2] = await Promise.all([r1, r2]);
    assert.equal(singletonDuringWindow, first);
    assert.deepEqual(events, ['start:1', 'end:1', 'start:2', 'end:2']);
    assert.equal(typeof s1.enabled, 'boolean');
    assert.equal(typeof s2.enabled, 'boolean');
    assert.notEqual(getNeuralModelRegistry(), first);
    // superseded instances are untracked once shut down: no unbounded growth of the active set
    assert.equal(getActiveNeuralRegistryCount(), baselineActive);
  } finally {
    proto.shutdown = origShutdown;
    await shutdownNeuralModels({ force: true });
    clearToolsConfigCache();
    restoreEnv();
    rmDirSafe(tmpPi);
  }
});

test('8. P1-A2: exit hook is idempotent (no listener leak) and kills live workers of ALL active registries, not just the singleton', async (t) => {
  const restoreEnv = snapshotEnv(NEURAL_ENV_KEYS);
  const tmpPi = makeTmpDir('v6-exit-hook-');
  try {
    process.env.PI_CODING_AGENT_DIR = tmpPi;
    delete process.env.EDA_ORT_PROVIDERS;
    delete process.env.EDA_ORT_PYTHON;
    delete process.env.EDA_NEURAL_DISABLED;
    delete process.env.EDA_NEURAL_MODELS;
    delete process.env.EDA_ORT_DISABLE;
    clearToolsConfigCache();
    await shutdownNeuralModels({ force: true });
    unregisterNeuralExitHook();

    // --- idempotency: repeated registration never adds more than one `exit` listener ---
    const before = process.listenerCount('exit');
    for (let i = 0; i < 6; i += 1) registerNeuralExitHook();
    assert.equal(process.listenerCount('exit'), before + 1);
    unregisterNeuralExitHook();
    assert.equal(process.listenerCount('exit'), before);

    // --- multi-instance kill: a registry that is NOT the singleton still gets its worker killed ---
    const pyProbe = spawnSync('python', ['--version'], { encoding: 'utf8', windowsHide: true });
    if (pyProbe.status !== 0) {
      t.skip('python not available for the live-worker part');
      return;
    }
    const mockDir = makeTmpDir('v6-exit-hook-worker-');
    try {
      const pidFile = path.join(mockDir, 'pid.txt');
      const mockWorker = path.join(mockDir, 'mock_worker.py');
      fs.writeFileSync(
        mockWorker,
        [
          'import json, os, struct, sys',
          `open(${JSON.stringify(pidFile)}, "w").write(str(os.getpid()))`,
          'si, so = sys.stdin.buffer, sys.stdout.buffer',
          'def rx():',
          '    b = si.read(4)',
          '    if not b: return None',
          '    hl = struct.unpack(">I", b)[0]',
          '    h = json.loads(si.read(hl).decode())',
          '    pl = struct.unpack(">I", si.read(4))[0]',
          '    p = si.read(pl) if pl else b""',
          '    return h, p',
          'def tx(h):',
          '    hb = json.dumps(h).encode()',
          '    so.write(struct.pack(">I", len(hb)) + hb + struct.pack(">I", 0))',
          '    so.flush()',
          'while True:',
          '    f = rx()',
          '    if f is None: break',
          '    h, _ = f',
          '    if h["op"] == "shutdown":',
          '        tx({"ok": True, "request_id": h.get("request_id")})',
          '        break',
          '    tx({"ok": True, "request_id": h.get("request_id"), "providers": ["CPUExecutionProvider"], "ort_version": "mock-1.0"})',
        ].join('\n'),
      );

      const singletonReg = await configureNeuralModelRegistry({ disabled: true });
      const orphanCandidate = new NeuralModelRegistry({
        disabled: false,
        neuralConfig: { ...DEFAULT_NEURAL_CONFIG, enabled: true },
        providers: ['cpu'],
        pythonBin: 'python',
        workerScriptPath: mockWorker,
      });
      assert.notEqual(getNeuralModelRegistry(), orphanCandidate);

      const listenersBefore = new Set(process.listeners('exit'));
      const probe = await orphanCandidate.probeRuntime({ force: true });
      assert.equal(probe.runtimeReady, true);
      assert.equal(orphanCandidate.liveChildCount(), 1);
      const hooks = process.listeners('exit').filter((l) => !listenersBefore.has(l));
      assert.equal(hooks.length, 1, 'worker spawn must register exactly one exit hook');
      const hook = hooks[0];
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(Number.isInteger(pid) && pid > 0);
      assert.equal(pidAlive(pid), true);

      // Simulate process exit (invoke the registered listener directly; never emit a real `exit`).
      hook();
      process.off('exit', hook);
      assert.equal(orphanCandidate.liveChildCount(), 0);
      let alive = true;
      for (let i = 0; i < 40 && alive; i += 1) {
        alive = pidAlive(pid);
        if (alive) await delay(50);
      }
      assert.equal(alive, false, 'orphan-candidate registry worker must be killed by the exit hook');
      assert.ok(singletonReg);
    } finally {
      rmDirSafe(mockDir);
    }
  } finally {
    unregisterNeuralExitHook();
    await shutdownNeuralModels({ force: true });
    clearToolsConfigCache();
    restoreEnv();
    rmDirSafe(tmpPi);
  }
});
