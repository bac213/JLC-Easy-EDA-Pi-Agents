import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NEURAL_MODEL_IDS,
  NeuralModelRegistry,
  configureNeuralModelRegistry,
  resolveBuiltinNodeWorkerScript,
  shutdownNeuralModels,
  testNeuralRuntime,
} from '../dist/ml/modelRegistry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.resolve(__dirname, '../../agent-assets/models/manifest.json');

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

function buildInputs(id) {
  switch (id) {
    case 'draft':
      return [
        { name: 'node_feats', dtype: 'float32', shape: [3, 44], data: new Float32Array(3 * 44).fill(0.1) },
        { name: 'adj', dtype: 'float32', shape: [8, 3, 3], data: new Float32Array(8 * 3 * 3).fill(0.05) },
        { name: 'pin_side_feats', dtype: 'float32', shape: [3, 12], data: new Float32Array(3 * 12).fill(0.2) },
      ];
    case 'draft_judge':
      return [
        { name: 'geom_node_feats', dtype: 'float32', shape: [3, 36], data: new Float32Array(3 * 36).fill(0.1) },
        { name: 'geom_adj', dtype: 'float32', shape: [5, 3, 3], data: new Float32Array(5 * 3 * 3).fill(0.05) },
      ];
    case 'micro_fast':
    case 'micro_turbo':
      return [
        { name: 'cond_feats', dtype: 'float32', shape: [3, 72], data: new Float32Array(3 * 72).fill(0.1) },
        { name: 'fixed_pose', dtype: 'float32', shape: [3, 5], data: new Float32Array(3 * 5).fill(0) },
        { name: 'mov_xy_t', dtype: 'float32', shape: [1, 3, 2], data: new Float32Array(1 * 3 * 2).fill(0.1) },
        { name: 'mov_z_oh', dtype: 'float32', shape: [1, 3, 9], data: new Float32Array(1 * 3 * 9).fill(0.1) },
        { name: 'ts_embed', dtype: 'float32', shape: [1, 32], data: new Float32Array(32).fill(0.5) },
        { name: 'adj', dtype: 'float32', shape: [6, 3, 3], data: new Float32Array(6 * 3 * 3).fill(0.05) },
      ];
    case 'micro_judge_balanced':
    case 'micro_judge_copper':
      return [
        { name: 'cond_feats', dtype: 'float32', shape: [3, 66], data: new Float32Array(3 * 66).fill(0.1) },
        { name: 'pose', dtype: 'float32', shape: [3, 5], data: new Float32Array(3 * 5).fill(0.1) },
        { name: 'adj', dtype: 'float32', shape: [6, 3, 3], data: new Float32Array(6 * 3 * 3).fill(0.05) },
      ];
    case 'macro': {
      const V = 3, U = 2, P = 4, K = 2, M_nc = 4, M_nm = 3, E = 2;
      const Xv = new Float32Array(V * 32).fill(0.1);
      const b = new Float32Array(72);
      b[0] = 1.0;
      const padRole = new Float32Array(P * 3);
      for (let i = 0; i < P; i++) padRole[i * 3] = 1.0;
      return [
        { name: 'Xv', dtype: 'float32', shape: [V, 32], data: Xv },
        { name: 'Xu', dtype: 'float32', shape: [U, 16], data: new Float32Array(U * 16) },
        { name: 'Xp', dtype: 'float32', shape: [P, 16], data: new Float32Array(P * 16) },
        { name: 'b', dtype: 'float32', shape: [1, 72], data: b },
        { name: 'pad_comp', dtype: 'int64', shape: [P], data: new BigInt64Array([0n, 1n, 1n, 2n]) },
        { name: 'pad_role', dtype: 'float32', shape: [P, 3], data: padRole },
        { name: 'pad_to_nc', dtype: 'int64', shape: [P], data: new BigInt64Array([0n, 1n, 2n, 3n]) },
        { name: 'nc_comp', dtype: 'int64', shape: [M_nc], data: new BigInt64Array([0n, 1n, 1n, 2n]) },
        { name: 'nc_net', dtype: 'int64', shape: [M_nc], data: new BigInt64Array([0n, 0n, 1n, 1n]) },
        { name: 'nc_to_nm', dtype: 'int64', shape: [M_nc], data: new BigInt64Array([0n, 0n, 1n, 2n]) },
        { name: 'nm_net', dtype: 'int64', shape: [M_nm], data: new BigInt64Array([0n, 1n, 1n]) },
        { name: 'nc_same_mod_cnt', dtype: 'float32', shape: [M_nc], data: new Float32Array([2, 2, 1, 1]) },
        { name: 'net_type', dtype: 'int64', shape: [U], data: new BigInt64Array([0n, 0n]) },
        { name: 'net_deg_pad', dtype: 'float32', shape: [U], data: new Float32Array([2, 2]) },
        { name: 'net_deg_comp', dtype: 'float32', shape: [U], data: new Float32Array([2, 2]) },
        { name: 'net_deg_mod', dtype: 'float32', shape: [U], data: new Float32Array([1, 2]) },
        { name: 'group', dtype: 'int64', shape: [V], data: new BigInt64Array([0n, 0n, 1n]) },
        { name: 'mod_board_id', dtype: 'int64', shape: [K], data: new BigInt64Array([0n, 0n]) },
        { name: 'node_board_id', dtype: 'int64', shape: [V], data: new BigInt64Array([0n, 0n, 0n]) },
        { name: 'lock_mask', dtype: 'float32', shape: [V], data: new Float32Array([0, 0, 0]) },
        { name: 'q_lock', dtype: 'float32', shape: [V, 2], data: new Float32Array(V * 2) },
        { name: 'pose_lock', dtype: 'int64', shape: [V], data: new BigInt64Array([0n, 0n, 0n]) },
        { name: 'Xs', dtype: 'float32', shape: [V, 12], data: new Float32Array(V * 12) },
        { name: 'sch_valid', dtype: 'float32', shape: [V, 1], data: new Float32Array(V) },
        { name: 'sch_q', dtype: 'float32', shape: [V, 1], data: new Float32Array(V) },
        { name: 'sch_edge_index', dtype: 'int64', shape: [2, E], data: new BigInt64Array([0n, 1n, 1n, 2n]) },
        { name: 'sch_edge_attr', dtype: 'float32', shape: [E, 6], data: new Float32Array(E * 6) },
        { name: 'has_sch', dtype: 'float32', shape: [1, 1], data: new Float32Array([0]) },
      ];
    }
    default:
      throw new Error(`Unknown model id: ${id}`);
  }
}

test.after(async () => {
  await shutdownNeuralModels({ force: true });
});

test('1. Built-in ort_worker.mjs auto-activates by default with zero Python and runs all 7 flagship models (CPU + DirectML on win32)', async () => {
  const restore = snapshotEnv(['EDA_ORT_BACKEND', 'EDA_ORT_PYTHON', 'EDA_ORT_PROVIDERS', 'EDA_ORT_DISABLE']);
  delete process.env.EDA_ORT_BACKEND;
  delete process.env.EDA_ORT_PYTHON;
  delete process.env.EDA_ORT_PROVIDERS;
  delete process.env.EDA_ORT_DISABLE;

  try {
    const workerScript = resolveBuiltinNodeWorkerScript();
    assert.ok(workerScript && workerScript.endsWith('ort_worker.mjs'), `Expected ort_worker.mjs, got ${workerScript}`);

    // Default `auto` registry (no pythonBin configured) MUST pick builtin-node first!
    const regAuto = new NeuralModelRegistry({
      manifestPath: MANIFEST_PATH,
      neuralConfig: {
        enabled: true,
        device: 'auto',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 30,
        models: {},
      },
    });
    try {
      const probe = await regAuto.probeRuntime({ force: true });
      assert.equal(probe.runtimeReady, true, `probe failed: ${regAuto.status().lastError}`);
      assert.equal(probe.runtimeBackend, 'builtin-node');
      assert.equal(probe.pythonBin, null);
      assert.ok(probe.ortVersion && probe.ortVersion.length > 0);
      assert.ok(probe.availableProviders.includes('CPUExecutionProvider'));
      if (process.platform === 'win32') {
        assert.ok(
          probe.availableProviders.includes('DmlExecutionProvider'),
          `Expected DmlExecutionProvider on win32, got ${JSON.stringify(probe.availableProviders)}`,
        );
      }

      // Run ALL 7 flagship models on the default auto provider (DirectML on Windows, CPU elsewhere)
      for (const id of NEURAL_MODEL_IDS) {
        const res = await regAuto.inferModel(id, buildInputs(id));
        assert.equal(res.ok, true, `${id} failed: ${res.code} ${res.error}`);
        assert.ok(Object.keys(res.outputs).length > 0, `${id} returned empty outputs`);
        for (const [outName, tensor] of Object.entries(res.outputs)) {
          assert.equal(tensor.dtype, 'float32', `${id}.${outName} dtype`);
          assert.ok(tensor.data instanceof Float32Array && tensor.data.length > 0, `${id}.${outName} data`);
          assert.ok(Number.isFinite(tensor.data[0]), `${id}.${outName}[0] must be finite`);
        }
      }
      assert.equal(regAuto.status().runtimeBackend, 'builtin-node');
    } finally {
      await regAuto.shutdown();
      assert.equal(regAuto.liveChildCount(), 0);
    }

    // Also verify explicit CPU mode on built-in worker runs cleanly
    const regCpu = new NeuralModelRegistry({
      manifestPath: MANIFEST_PATH,
      neuralConfig: {
        enabled: true,
        device: 'cpu',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 30,
        models: {},
      },
    });
    try {
      const res = await regCpu.inferModel('draft_judge', buildInputs('draft_judge'));
      assert.equal(res.ok, true, `CPU draft_judge failed: ${res.error}`);
      assert.equal(res.providerUsed, 'cpu');
      assert.equal(regCpu.status().runtimeBackend, 'builtin-node');
    } finally {
      await regCpu.shutdown();
      assert.equal(regCpu.liveChildCount(), 0);
    }
  } finally {
    restore();
  }
});

test('2. testNeuralRuntime succeeds out-of-the-box via built-in runtime and handles CUDA-without-Python fallback gracefully', async () => {
  const restore = snapshotEnv(['EDA_ORT_BACKEND', 'EDA_ORT_PYTHON', 'EDA_ORT_PROVIDERS', 'EDA_ORT_DISABLE']);
  delete process.env.EDA_ORT_BACKEND;
  delete process.env.EDA_ORT_PYTHON;
  delete process.env.EDA_ORT_PROVIDERS;
  delete process.env.EDA_ORT_DISABLE;

  try {
    await configureNeuralModelRegistry({
      manifestPath: MANIFEST_PATH,
      neuralConfig: {
        enabled: true,
        device: 'auto',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 30,
        models: {},
      },
    });
    const res = await testNeuralRuntime({ modelId: 'macro' });
    assert.equal(res.ok, true, `testNeuralRuntime failed: ${JSON.stringify(res)}`);
    assert.equal(res.runtimeReady, true);
    assert.equal(res.runtimeBackend, 'builtin-node');
    assert.equal(res.smokeInfer?.ok, true);
    assert.equal(res.smokeInfer?.modelId, 'macro');

    // Explicit bogus Python + CUDA must gracefully fall back to built-in runtime (never silently dead!)
    await configureNeuralModelRegistry({
      manifestPath: MANIFEST_PATH,
      neuralConfig: {
        enabled: true,
        device: 'cuda',
        pythonBin: 'C:\\definitely-missing-python\\python.exe',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 30,
        models: {},
      },
    });
    process.env.EDA_ORT_BACKEND = 'builtin-node';
    await configureNeuralModelRegistry({
      manifestPath: MANIFEST_PATH,
      neuralConfig: {
        enabled: true,
        device: 'cuda',
        vramWarnGb: 12,
        vramHardLimitGb: 13.5,
        idleUnloadSec: 30,
        models: {},
      },
    });
    const cudaFallback = await testNeuralRuntime({ modelId: 'draft_judge' });
    assert.equal(cudaFallback.ok, true);
    assert.equal(cudaFallback.runtimeBackend, 'builtin-node');
    assert.equal(cudaFallback.smokeInfer?.providerUsed, 'cpu');
    assert.ok(cudaFallback.hint && cudaFallback.hint.includes('onnxruntime-node'));
  } finally {
    await shutdownNeuralModels({ force: true });
    restore();
  }
});
