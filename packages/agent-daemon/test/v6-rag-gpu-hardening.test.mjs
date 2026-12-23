/**
 * v6 RAG / GPU hardening (Track B): P1-B1 ~ P1-B6 + P2-B7.
 * 全部使用可控 stub，不依赖真实 @huggingface/transformers / GPU / 网络。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from '../dist/tools/sqliteCompat.js';
import {
  BudgetExceededError,
  DEFAULT_IDLE_UNLOAD_MS,
  DEFAULT_MAX_QUEUE_DEPTH,
  FifoMutex,
  QueueSaturatedError,
  computeEmbeddingSpaceId,
  createEmbeddingDriver,
  createRerankerDriver,
  inspectActiveProvider,
  raceWithBudget,
  releaseOnnxHandles,
  resolveIdleUnloadMs,
  resolveLocalOnnxLoad,
  testEmbeddingProvider,
} from '../dist/tools/partsMemoryProviders.js';
import {
  resetDistilledRagCache,
  searchPairedSubmodulesHybrid,
} from '../dist/tools/distilledRagPack.js';
import { DistilledPackVectorStore } from '../dist/tools/partsVectorStore.js';
import { PartsMemoryService } from '../dist/tools/partsMemoryService.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACK_PATH = path.resolve(__dirname, '..', '..', 'agent-assets', 'subcircuits', 'distilled-rag-pack.json');

// 软超时计时器在生产里 unref（不阻止退出）；测试里有意构造永不 resolve 的 promise，需要 keep-alive 让事件循环等到超时触发。
const keepAlive = setInterval(() => {}, 250);
after(() => clearInterval(keepAlive));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkTmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `eda-v6-${label}-`));
const rmTmp = (dir) => {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // windows sqlite handle may linger; ignore
  }
};

/** 可控 transformers stub：记录并发 / 次数 / 设备 / release。 */
function makeStub(opts = {}) {
  const state = {
    inFlight: 0,
    maxInFlight: 0,
    runs: 0,
    order: [],
    pipelineCalls: [],
    released: 0,
    modelDisposed: 0,
    gate: null,
  };
  const loader = async () => ({
    env: {},
    async pipeline(_task, _modelId, loadOpts) {
      state.pipelineCalls.push({ ...loadOpts });
      if (opts.failDevice && loadOpts.device === opts.failDevice) {
        throw new Error(opts.failMessage ?? 'device init failed');
      }
      const session = {
        config: { device: loadOpts.device, dtype: loadOpts.dtype },
        release() {
          state.released += 1;
        },
        ...(opts.executionProviders ? { executionProviders: opts.executionProviders } : {}),
      };
      const pipe = async (inputs) => {
        state.inFlight += 1;
        state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
        state.runs += 1;
        state.order.push(inputs[0]);
        try {
          if (state.gate) await state.gate;
          if (opts.delayMs) await sleep(opts.delayMs);
        } finally {
          state.inFlight -= 1;
        }
        const data = new Float32Array(inputs.length * 4);
        for (let i = 0; i < inputs.length; i++) data[i * 4] = 1;
        return { dims: [inputs.length, 4], data };
      };
      pipe.model = { sessions: { model: session } };
      if (opts.modelDispose) {
        pipe.model.dispose = async () => {
          state.modelDisposed += 1;
        };
      }
      return pipe;
    },
  });
  return { state, loader };
}

const embCfg = (over = {}) => ({
  provider: 'local-onnx',
  modelId: 'test/emb',
  dimensions: 4,
  queryPrefix: '',
  docPrefix: '',
  quantization: 'int8',
  device: 'cpu',
  ...over,
});

/* ===================================================================== *
 * P1-B3: per-driver FIFO mutex
 * ===================================================================== */
test('P1-B3 LocalOnnxEmbeddingDriver 并发调用严格串行（maxInFlight === 1）且保持 FIFO 顺序', async () => {
  const { state, loader } = makeStub({ delayMs: 15 });
  const driver = createEmbeddingDriver(embCfg(), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b3'),
    maxQueueDepth: 32,
  });
  try {
    const texts = Array.from({ length: 8 }, (_, i) => `q${i}`);
    const results = await Promise.all(texts.map((t) => driver.embed([t], 'query')));
    assert.ok(results.every((r) => Array.isArray(r) && r.length === 1 && r[0].length === 4));
    assert.equal(state.maxInFlight, 1, 'ORT Session 绝不能并发 Run');
    assert.equal(state.runs, 8);
    assert.deepEqual(state.order, texts, 'FIFO 顺序');
    assert.equal(state.pipelineCalls.length, 1, '并发下仅加载一次 session');
    assert.equal(driver.mutex.maxInFlight, 1);
  } finally {
    driver.dispose();
  }
});

test('P1-B3 LocalOnnxRerankerDriver 同样 per-driver 串行', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const loader = async () => ({
    env: {},
    AutoTokenizer: { from_pretrained: async () => (queries, o) => ({ n: queries.length, pair: o.text_pair }) },
    AutoModelForSequenceClassification: {
      from_pretrained: async (_id, loadOpts) => {
        const model = async (inputs) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await sleep(10);
          inFlight -= 1;
          return { logits: { dims: [inputs.n, 1], data: Float32Array.from({ length: inputs.n }, (_, i) => i) } };
        };
        model.sessions = { model: { config: { device: loadOpts.device }, release() {} } };
        return model;
      },
    },
  });
  const driver = createRerankerDriver(
    { provider: 'local-onnx', modelId: 'test/rr', topK: 8, device: 'cpu' },
    { transformersLoader: loader, modelsCacheDir: mkTmp('b3rr'), maxQueueDepth: 16 },
  );
  try {
    const rs = await Promise.all(Array.from({ length: 5 }, () => driver.rerank('q', ['a', 'b', 'c'], 3)));
    assert.ok(rs.every((r) => Array.isArray(r) && r.length === 3));
    assert.equal(maxInFlight, 1);
  } finally {
    driver.dispose();
  }
});

/* ===================================================================== *
 * P1-B1: raceBudget 超时 → AbortSignal + 跳过排队任务 + 背压上限
 * ===================================================================== */
test('P1-B1 raceWithBudget 超时 abort 透传的 signal（reason 为 BudgetExceededError）', async () => {
  let captured;
  await assert.rejects(
    raceWithBudget(
      (signal) => {
        captured = signal;
        return new Promise(() => {});
      },
      20,
      'unit_budget',
    ),
    (err) => err instanceof BudgetExceededError && /unit_budget exceeded 20ms budget/.test(err.message),
  );
  assert.equal(captured.aborted, true);
  assert.ok(captured.reason instanceof BudgetExceededError);
});

test('P1-B1 超时后排队中的任务被跳过并释放槽位，不再后台堆积推理', async () => {
  const { state, loader } = makeStub({ delayMs: 250 });
  const driver = createEmbeddingDriver(embCfg(), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b1a'),
    maxQueueDepth: 4,
  });
  try {
    const call = (t) =>
      raceWithBudget((signal) => driver.embed([t], 'query', { signal }), 40, `emb_${t}`).then(
        () => 'ok',
        (e) => (e instanceof BudgetExceededError ? 'timeout' : `err:${e.message}`),
      );
    const outcomes = await Promise.all([call('a'), call('b'), call('c')]);
    assert.deepEqual(outcomes, ['timeout', 'timeout', 'timeout']);
    await sleep(500);
    assert.equal(state.runs, 1, '只有已在执行的第一个 ORT call 会跑完；排队中的 b/c 必须被跳过');
    assert.equal(driver.mutex.skippedAborted, 2);
    assert.equal(driver.mutex.depth, 0, '槽位全部释放');
    // 之后新请求可正常执行
    const again = await driver.embed(['d'], 'query');
    assert.ok(Array.isArray(again));
    assert.equal(state.runs, 2);
  } finally {
    driver.dispose();
  }
});

test('P1-B1 队列深度背压：超过 maxQueueDepth 立即降级（null + queue_saturated），绝不无限堆积', async () => {
  const { state, loader } = makeStub();
  let release;
  state.gate = new Promise((r) => {
    release = r;
  });
  const driver = createEmbeddingDriver(embCfg(), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b1b'),
    maxQueueDepth: DEFAULT_MAX_QUEUE_DEPTH,
  });
  assert.equal(DEFAULT_MAX_QUEUE_DEPTH, 4);
  try {
    const accepted = [0, 1, 2, 3].map((i) => driver.embed([`x${i}`], 'doc'));
    await sleep(30);
    const t0 = Date.now();
    const rejected = await driver.embed(['overflow'], 'doc');
    assert.equal(rejected, null);
    assert.ok(Date.now() - t0 < 200, '背压必须快速失败，不等待队列');
    assert.match(driver.lastError ?? '', /queue_saturated/);
    assert.match(driver.lastDegradedReason ?? '', /queue_saturated/);
    assert.equal(driver.mutex.rejectedSaturated, 1);
    release();
    const done = await Promise.all(accepted);
    assert.ok(done.every((r) => Array.isArray(r)));
    assert.equal(state.runs, 4, '溢出的第 5 个请求绝不会进入 ORT');
    assert.equal(state.maxInFlight, 1);
  } finally {
    release?.();
    driver.dispose();
  }
});

test('P1-B1 FifoMutex 单元：已 abort 的 signal 直接拒绝；QueueSaturatedError 类型', async () => {
  const mu = new FifoMutex(1);
  const ac = new AbortController();
  ac.abort(new Error('pre-aborted'));
  await assert.rejects(mu.run(async () => 1, ac.signal), /pre-aborted/);
  let unblock;
  const first = mu.run(() => new Promise((r) => (unblock = r)));
  await assert.rejects(mu.run(async () => 2), (e) => e instanceof QueueSaturatedError);
  unblock('done');
  assert.equal(await first, 'done');
});

test('P1-B1 蒸馏包混合检索：query embed 超时 → signal 被 abort、degraded_reason 上报、仍返回 lexical 命中', async () => {
  resetDistilledRagCache();
  let seenSignal = null;
  const slowDriver = {
    provider: 'local-onnx',
    detectedDim: 4,
    lastError: null,
    async embed(_texts, _kind, callOpts) {
      seenSignal = callOpts?.signal ?? null;
      return new Promise(() => {});
    },
    dispose() {},
  };
  const res = await searchPairedSubmodulesHybrid('buck converter inductor layout', {
    packPath: PACK_PATH,
    limit: 3,
    embeddingDriver: slowDriver,
    useConfigDrivers: false,
    embedBudgetMs: 40,
    persistVectors: false,
  });
  assert.equal(res.available, true);
  assert.ok(res.hits.length > 0, '降级后 lexical 命中仍可用');
  assert.ok(seenSignal instanceof AbortSignal, 'embed 必须收到 AbortSignal');
  assert.equal(seenSignal.aborted, true);
  assert.ok((res.degraded_reason ?? []).some((r) => /vector_query.*exceeded 40ms budget/.test(r)), JSON.stringify(res.degraded_reason));
  resetDistilledRagCache();
});

/* ===================================================================== *
 * P1-B2: hybridRankEntities 12 / 10 限额 + 软超时降级
 * ===================================================================== */
function makeService(tmp, drivers) {
  const memory = {
    enabled: true,
    autoIngestOnSelectionFinalize: true,
    defaultTrustOnIngest: 'candidate',
    rerankSearchParts: true,
    maxVectorSpaces: 2,
    embedding: embCfg(),
    reranker: { provider: 'local-onnx', modelId: 'test/rr', topK: 16, device: 'cpu' },
    summarizer: { enabled: false, provider: 'deepseek', modelId: '' },
  };
  return new PartsMemoryService({
    memoryDir: tmp,
    seedVectors: false,
    readConfig: () => ({ memory }),
    embeddingDriver: drivers.embedding,
    rerankerDriver: drivers.reranker,
  });
}
const makeCorpus = (n) =>
  Array.from({ length: n }, (_, i) => ({
    id: `doc-${i}`,
    contentHash: `h-${i}`,
    docText: `document number ${i} about ldo regulators`,
    item: { i },
  }));

test('P1-B2 hybridRankEntities local-onnx 默认懒 embedding=12、精排=10，显式选项可覆盖', async () => {
  const tmp = mkTmp('b2a');
  const docBatches = [];
  const rerankBatches = [];
  const embedding = {
    provider: 'local-onnx',
    detectedDim: 4,
    lastError: null,
    async embed(texts, kind) {
      if (kind === 'doc') docBatches.push(texts.length);
      return texts.map(() => [1, 0, 0, 0]);
    },
    dispose() {},
  };
  const reranker = {
    provider: 'local-onnx',
    lastError: null,
    async rerank(_q, docs, topN) {
      rerankBatches.push(docs.length);
      return docs.map((_, index) => ({ index, score: docs.length - index })).slice(0, topN);
    },
    dispose() {},
  };
  const svc = makeService(tmp, { embedding, reranker });
  try {
    const corpus = makeCorpus(40);
    const ftsHits = corpus.slice(0, 20).map((d, i) => ({ id: d.id, score: 1 - i * 0.01 }));
    const r1 = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: 'ldo regulators',
      corpus,
      ftsHits,
      limit: 5,
    });
    assert.equal(docBatches[0], 12, '默认懒 embedding 上限由 48 降为 12');
    assert.equal(rerankBatches[0], 10, '默认精排上限 10');
    assert.equal(r1.embedded_count, 12);
    assert.equal(r1.applied_limits.max_lazy_embed, 12);
    assert.equal(r1.applied_limits.rerank_top_m, 10);
    assert.equal(r1.applied_limits.embed_budget_ms, 10_000);
    assert.equal(r1.applied_limits.rerank_budget_ms, 8_000);
    assert.equal(r1.reranked, true);

    const r2 = await svc.hybridRankEntities({
      entityType: 'module',
      query: 'ldo regulators',
      corpus,
      ftsHits,
      limit: 5,
      maxLazyEmbed: 20,
      rerankTopM: 6,
    });
    assert.equal(docBatches[1], 20, '显式 maxLazyEmbed 优先');
    assert.equal(rerankBatches[1], 6, '显式 rerankTopM 优先');
    assert.equal(r2.applied_limits.max_lazy_embed, 20);
  } finally {
    svc.close();
    rmTmp(tmp);
  }
});

test('P1-B2 非 local-onnx（远端）provider 保持原默认 48 条懒 embedding', async () => {
  const tmp = mkTmp('b2b');
  let docBatch = 0;
  const embedding = {
    provider: 'openai-compatible',
    detectedDim: 4,
    lastError: null,
    async embed(texts, kind) {
      if (kind === 'doc') docBatch = texts.length;
      return texts.map(() => [1, 0, 0, 0]);
    },
    dispose() {},
  };
  const svc = makeService(tmp, { embedding, reranker: undefined });
  try {
    const corpus = makeCorpus(80);
    const r = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: 'ldo',
      corpus,
      ftsHits: [{ id: 'doc-0', score: 0.9 }],
      limit: 5,
    });
    assert.equal(docBatch, 48);
    assert.equal(r.applied_limits.max_lazy_embed, 48);
    assert.equal(r.applied_limits.embed_budget_ms, 15_000);
  } finally {
    svc.close();
    rmTmp(tmp);
  }
});

test('P1-B2 软超时：懒 embedding / 精排超时 → 透传 AbortSignal、优雅降级并上报 degraded_reason', async () => {
  const tmp = mkTmp('b2c');
  const signals = { doc: null, rerank: null };
  const embedding = {
    provider: 'local-onnx',
    detectedDim: 4,
    lastError: null,
    async embed(texts, kind, callOpts) {
      if (kind === 'query') return texts.map(() => [1, 0, 0, 0]);
      signals.doc = callOpts?.signal ?? null;
      return new Promise(() => {});
    },
    dispose() {},
  };
  const reranker = {
    provider: 'local-onnx',
    lastError: null,
    async rerank(_q, _docs, _topN, callOpts) {
      signals.rerank = callOpts?.signal ?? null;
      return new Promise(() => {});
    },
    dispose() {},
  };
  const svc = makeService(tmp, { embedding, reranker });
  try {
    const corpus = makeCorpus(20);
    const t0 = Date.now();
    const r = await svc.hybridRankEntities({
      entityType: 'part_series',
      partitionKey: 'C1',
      query: 'ldo regulators',
      corpus,
      ftsHits: corpus.slice(0, 6).map((d, i) => ({ id: d.id, score: 0.9 - i * 0.05 })),
      limit: 4,
      embedBudgetMs: 60,
      rerankBudgetMs: 60,
    });
    assert.ok(Date.now() - t0 < 2_000, '软超时必须及时返回');
    assert.equal(r.reranked, false);
    assert.ok(r.results.length > 0, '降级到 lexical/RRF 仍返回结果');
    const reasons = (r.degraded_reason ?? []).join(' | ');
    assert.match(reasons, /vector_sync: vector_docs exceeded \d+ms budget/);
    assert.match(reasons, /rerank: rerank exceeded 60ms budget/);
    assert.ok(signals.doc instanceof AbortSignal && signals.doc.aborted);
    assert.ok(signals.rerank instanceof AbortSignal && signals.rerank.aborted);
  } finally {
    svc.close();
    rmTmp(tmp);
  }
});

/* ===================================================================== *
 * P1-B4: 诚实 provider 元数据
 * ===================================================================== */
test('P1-B4 请求 dml 但运行库未暴露 EP：activeProvider 仅为推断，providerVerified=false', async () => {
  const { loader } = makeStub();
  const driver = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b4a'),
    gpuMemoryProbe: () => null,
  });
  try {
    await driver.embed(['hello'], 'query');
    assert.equal(driver.requestedDevice, 'dml');
    assert.equal(driver.activeDevice, 'dml');
    assert.equal(driver.activeProvider, 'DmlExecutionProvider');
    assert.equal(driver.providerVerified, false, '未经 EP 查询的 GPU 不得冒充已证实');
    assert.equal(driver.cpuFallbackReason, null);
  } finally {
    driver.dispose();
  }
});

test('P1-B4 session 暴露 executionProviders → providerVerified=true；显式 CPU 也为 true', async () => {
  const a = makeStub({ executionProviders: ['DmlExecutionProvider', 'CPUExecutionProvider'] });
  const dml = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: a.loader,
    modelsCacheDir: mkTmp('b4b'),
    gpuMemoryProbe: () => null,
  });
  const b = makeStub();
  const cpu = createEmbeddingDriver(embCfg({ device: 'cpu' }), {
    transformersLoader: b.loader,
    modelsCacheDir: mkTmp('b4c'),
  });
  try {
    await dml.embed(['x'], 'query');
    assert.equal(dml.providerVerified, true);
    assert.equal(dml.activeProvider, 'DmlExecutionProvider');
    assert.equal(dml.activeDevice, 'dml');
    await cpu.embed(['x'], 'query');
    assert.equal(cpu.providerVerified, true);
    assert.equal(cpu.activeProvider, 'CPUExecutionProvider');
    assert.equal(cpu.requestedDevice, 'cpu');
  } finally {
    dml.dispose();
    cpu.dispose();
  }
  const insp = inspectActiveProvider({ model: { sessions: { m: { executionProviders: [{ name: 'CPUExecutionProvider' }] } } } }, 'dml');
  assert.deepEqual(insp, { device: 'cpu', provider: 'CPUExecutionProvider', verified: true });
});

test('P1-B4 GPU 加载失败自动回退 CPU：cpuFallbackReason 说明原因，testEmbeddingProvider 暴露诚实字段', async () => {
  const { state, loader } = makeStub({ failDevice: 'dml', failMessage: 'DmlExecutionProvider init error' });
  const cfg = embCfg({ device: 'dml' });
  const result = await testEmbeddingProvider(cfg, {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b4d'),
    gpuMemoryProbe: () => null,
  });
  assert.equal(result.ok, true);
  assert.equal(result.requestedDevice, 'dml');
  assert.equal(result.device, 'cpu');
  assert.equal(result.activeProvider, 'CPUExecutionProvider');
  assert.equal(result.providerVerified, true);
  assert.match(result.cpuFallbackReason ?? '', /gpu_error: GPU \(dml\)/);
  assert.match(result.fallbackWarning ?? '', /已自动回退 CPU/);
  assert.deepEqual(
    state.pipelineCalls.map((c) => c.device),
    ['dml', 'cpu'],
  );
});

/* ===================================================================== *
 * P1-B5: 显存 admission + 显式 release + 可配置 idle unload
 * ===================================================================== */
test('P1-B5 显存越过硬限：加载前 admission 直接降级 CPU 并记录 cpuFallbackReason', async () => {
  const { state, loader } = makeStub();
  let probes = 0;
  const driver = createEmbeddingDriver(embCfg({ device: 'webgpu' }), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b5a'),
    gpuMemoryProbe: () => {
      probes += 1;
      return { usedMiB: 14_500, totalMiB: 16_384 };
    },
  });
  try {
    const vecs = await driver.embed(['hello'], 'query');
    assert.ok(Array.isArray(vecs));
    assert.deepEqual(
      state.pipelineCalls.map((c) => c.device),
      ['cpu'],
      '超硬限时不应尝试创建 GPU Session',
    );
    assert.equal(driver.activeDevice, 'cpu');
    assert.match(driver.cpuFallbackReason ?? '', /vram_admission/);
    assert.ok(probes >= 1);
  } finally {
    driver.dispose();
  }
});

test('P1-B5 显存在告警线与硬限之间：允许 GPU，但记录 vram_warning；低于告警线无警告', async () => {
  const warn = makeStub();
  const dWarn = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: warn.loader,
    modelsCacheDir: mkTmp('b5b'),
    gpuMemoryProbe: () => ({ usedMiB: 12_800 }),
  });
  const ok = makeStub();
  const dOk = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: ok.loader,
    modelsCacheDir: mkTmp('b5c'),
    gpuMemoryProbe: () => ({ usedMiB: 4_000 }),
  });
  try {
    await dWarn.embed(['x'], 'query');
    await dOk.embed(['x'], 'query');
    assert.equal(warn.state.pipelineCalls[0].device, 'dml');
    assert.match(dWarn.fallbackWarning ?? '', /vram_warning/);
    assert.equal(dWarn.cpuFallbackReason, null);
    assert.equal(ok.state.pipelineCalls[0].device, 'dml');
    assert.equal(dOk.fallbackWarning, null);
  } finally {
    dWarn.dispose();
    dOk.dispose();
  }
});

test('P1-B5 捕获 GPU/DML OOM 异常：自动降级 CPU，cpuFallbackReason 标注 gpu_oom', async () => {
  const { state, loader } = makeStub({
    failDevice: 'dml',
    failMessage: 'DXGI_ERROR_DEVICE_REMOVED: out of memory while allocating tensor',
  });
  const driver = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b5d'),
    gpuMemoryProbe: () => ({ usedMiB: 1_000 }),
  });
  try {
    const vecs = await driver.embed(['x'], 'query');
    assert.ok(Array.isArray(vecs));
    assert.match(driver.cpuFallbackReason ?? '', /^gpu_oom:/);
    assert.equal(driver.activeDevice, 'cpu');
    assert.deepEqual(
      state.pipelineCalls.map((c) => c.device),
      ['dml', 'cpu'],
    );
  } finally {
    driver.dispose();
  }
});

test('P1-B5 运行期显存越限（推理前 admission）：释放 GPU session 并以 CPU 重试', async () => {
  const { state, loader } = makeStub();
  let used = 1_000;
  const driver = createEmbeddingDriver(embCfg({ device: 'dml' }), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b5e'),
    gpuMemoryProbe: () => ({ usedMiB: used }),
  });
  try {
    await driver.embed(['first'], 'query');
    assert.equal(driver.activeDevice, 'dml');
    used = 15_000;
    const vecs = await driver.embed(['second'], 'query');
    assert.ok(Array.isArray(vecs));
    assert.equal(driver.activeDevice, 'cpu');
    assert.match(driver.cpuFallbackReason ?? '', /vram_admission/);
    assert.equal(state.released, 1, '被废弃的 GPU session 必须显式 release');
  } finally {
    driver.dispose();
  }
});

test('P1-B5 dispose() 显式调用 session.release()（无 model.dispose 时遍历 sessions），不再纯靠 GC', async () => {
  const { state, loader } = makeStub();
  const driver = createEmbeddingDriver(embCfg(), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b5f'),
  });
  await driver.embed(['x'], 'query');
  assert.equal(state.released, 0);
  driver.dispose();
  assert.equal(state.released, 1);
  // 再次使用会重新加载，且 dispose 幂等
  driver.dispose();
  assert.equal(state.released, 1);
  await driver.embed(['y'], 'query');
  assert.equal(state.pipelineCalls.length, 2);
  driver.dispose();
  assert.equal(state.released, 2);
});

test('P1-B5 releaseOnnxHandles：优先 model.dispose()，失败回退 sessions.release()，异常全部吞掉', async () => {
  let disposed = 0;
  let released = 0;
  await releaseOnnxHandles({ model: { dispose: async () => void (disposed += 1), sessions: { a: { release: () => void (released += 1) } } } });
  assert.deepEqual([disposed, released], [1, 0]);
  await releaseOnnxHandles({
    model: {
      dispose: () => {
        throw new Error('boom');
      },
      sessions: { a: { release: () => void (released += 1) }, b: { release: () => Promise.reject(new Error('async boom')) } },
    },
  });
  assert.equal(released, 1);
  await releaseOnnxHandles(null);
  await releaseOnnxHandles({ model: { sessions: { a: { release() { throw new Error('x'); } } } } });
});

test('P1-B5 空闲卸载默认 90s、环境变量 EDA_RAG_IDLE_UNLOAD_MS 可覆盖；到期后显式 release 并可重新加载', async () => {
  assert.equal(DEFAULT_IDLE_UNLOAD_MS, 90_000);
  const prev = process.env.EDA_RAG_IDLE_UNLOAD_MS;
  try {
    delete process.env.EDA_RAG_IDLE_UNLOAD_MS;
    assert.equal(resolveIdleUnloadMs({}), 90_000);
    process.env.EDA_RAG_IDLE_UNLOAD_MS = '1234';
    assert.equal(resolveIdleUnloadMs({}), 1234);
    assert.equal(resolveIdleUnloadMs({ idleUnloadMs: 77 }), 77, '注入选项优先于环境变量');
    process.env.EDA_RAG_IDLE_UNLOAD_MS = 'abc';
    assert.equal(resolveIdleUnloadMs({}), 90_000);
  } finally {
    if (prev === undefined) delete process.env.EDA_RAG_IDLE_UNLOAD_MS;
    else process.env.EDA_RAG_IDLE_UNLOAD_MS = prev;
  }

  const { state, loader } = makeStub({ modelDispose: true });
  const driver = createEmbeddingDriver(embCfg(), {
    transformersLoader: loader,
    modelsCacheDir: mkTmp('b5g'),
    idleUnloadMs: 40,
  });
  try {
    await driver.embed(['x'], 'query');
    assert.equal(state.modelDisposed, 0);
    await sleep(160);
    assert.equal(state.modelDisposed, 1, '空闲到期后显式 model.dispose()');
    await driver.embed(['y'], 'query');
    assert.equal(state.pipelineCalls.length, 2, '卸载后下一次调用重新加载');
  } finally {
    driver.dispose();
  }
});

/* ===================================================================== *
 * P1-B6: quantization 严格决定 dtype / spaceId
 * ===================================================================== */
function makeModelDir(files) {
  const cache = mkTmp('b6');
  const onnx = path.join(cache, 'test', 'emb', 'onnx');
  fs.mkdirSync(onnx, { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(onnx, f), '');
  return cache;
}

test('P1-B6 quantization=int8 优先 q8/int8 权重（即使 q4 存在）且无回退警告', () => {
  const cache = makeModelDir(['model_q4.onnx', 'model_quantized.onnx', 'model_fp16.onnx']);
  const r = resolveLocalOnnxLoad(cache, 'test/emb', 'embedding', 'cpu', false, 'int8');
  assert.equal(r.options.dtype, 'q8');
  assert.equal(r.dtypeFallbackWarning, undefined);
  const cache2 = makeModelDir(['model_q4.onnx', 'model_int8.onnx']);
  assert.equal(resolveLocalOnnxLoad(cache2, 'test/emb', 'embedding', 'cpu', false, 'int8').options.dtype, 'int8');
  // 兼容别名
  assert.equal(resolveLocalOnnxLoad(cache, 'test/emb', 'embedding', 'cpu', false, 'q8').options.dtype, 'q8');
});

test('P1-B6 int8 权重缺失才回退到 q4，并产出 dtypeFallbackWarning；spaceId 反映真实 dtype', async () => {
  const cache = makeModelDir(['model_q4.onnx']);
  const r = resolveLocalOnnxLoad(cache, 'test/emb', 'embedding', 'cpu', false, 'int8');
  assert.equal(r.options.dtype, 'q4');
  assert.match(r.dtypeFallbackWarning ?? '', /int8.*缺失.*q4/);

  const { state, loader } = makeStub();
  const cfg = embCfg({ quantization: 'int8' });
  const driver = createEmbeddingDriver(cfg, { transformersLoader: loader, modelsCacheDir: cache });
  try {
    await driver.embed(['x'], 'query');
    assert.equal(state.pipelineCalls[0].dtype, 'q4');
    assert.equal(driver.activeDtype, 'q4');
    assert.match(driver.dtypeFallbackWarning ?? '', /q4/);
    assert.equal(computeEmbeddingSpaceId(cfg, 4, driver.activeDtype), 'local-onnx:test/emb:4:q4');
    // 配置值（无实际 dtype 信息）与实际 dtype 空间不可混用
    assert.equal(computeEmbeddingSpaceId(cfg, 4), 'local-onnx:test/emb:4:int8');
  } finally {
    driver.dispose();
  }

  // 目标权重存在 → spaceId 保持配置值（稳定），无警告
  const cache2 = makeModelDir(['model_q4.onnx', 'model_quantized.onnx']);
  const { loader: loader2 } = makeStub();
  const d2 = createEmbeddingDriver(cfg, { transformersLoader: loader2, modelsCacheDir: cache2 });
  try {
    await d2.embed(['x'], 'query');
    assert.equal(d2.activeDtype, 'q8');
    assert.equal(d2.dtypeFallbackWarning, null);
    assert.equal(computeEmbeddingSpaceId(cfg, 4, d2.activeDtype), 'local-onnx:test/emb:4:int8');
  } finally {
    d2.dispose();
  }
});

test('P1-B6 quantization=fp16：fp16 -> fp32 优先链；仅 q4 时带警告回退；PartsMemory 服务 spaceId 使用真实 dtype', async () => {
  const c1 = makeModelDir(['model_fp16.onnx', 'model.onnx', 'model_q4.onnx']);
  assert.equal(resolveLocalOnnxLoad(c1, 'test/emb', 'embedding', 'cpu', false, 'fp16').options.dtype, 'fp16');
  const c2 = makeModelDir(['model.onnx', 'model_q4.onnx']);
  const r2 = resolveLocalOnnxLoad(c2, 'test/emb', 'embedding', 'cpu', false, 'fp16');
  assert.equal(r2.options.dtype, 'fp32');
  assert.ok(r2.dtypeFallbackWarning);
  const c3 = makeModelDir(['model_q4.onnx']);
  const r3 = resolveLocalOnnxLoad(c3, 'test/emb', 'embedding', 'cpu', false, 'fp16');
  assert.equal(r3.options.dtype, 'q4');
  assert.ok(r3.dtypeFallbackWarning);
  // 无 quantization → 兼容旧行为（CPU 优先 q4）
  assert.equal(resolveLocalOnnxLoad(c1, 'test/emb', 'embedding', 'cpu', false).options.dtype, 'q4');

  // 服务层：hybridRankEntities 写入的 space_id 必须带实际 dtype
  const tmp = mkTmp('b6svc');
  const { loader } = makeStub();
  const embedding = createEmbeddingDriver(embCfg({ quantization: 'int8' }), {
    transformersLoader: loader,
    modelsCacheDir: c3,
  });
  const svc = makeService(tmp, { embedding, reranker: undefined });
  try {
    const corpus = makeCorpus(5);
    const out = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: 'ldo',
      corpus,
      ftsHits: [{ id: 'doc-0', score: 0.9 }],
      limit: 3,
    });
    assert.equal(out.space_id, 'local-onnx:test/emb:4:q4');
  } finally {
    svc.close();
    embedding.dispose();
    rmTmp(tmp);
  }
});

test('P1-B6 复审：旧 activeSpaceId（int8）存在且兼容时，真实 dtype（q4）空间仍为 primary', async () => {
  const c3 = makeModelDir(['model_q4.onnx']);
  const tmp = mkTmp('b6active');
  const { loader } = makeStub();
  const embedding = createEmbeddingDriver(embCfg({ quantization: 'int8' }), {
    transformersLoader: loader,
    modelsCacheDir: c3,
  });
  const memory = {
    enabled: true,
    autoIngestOnSelectionFinalize: true,
    defaultTrustOnIngest: 'candidate',
    rerankSearchParts: true,
    maxVectorSpaces: 2,
    embedding: embCfg({ quantization: 'int8' }),
    activeSpaceId: 'local-onnx:test/emb:4:int8',
    reranker: { provider: 'local-onnx', modelId: 'test/rr', topK: 16, device: 'cpu' },
    summarizer: { enabled: false, provider: 'deepseek', modelId: '' },
  };
  const svc = new PartsMemoryService({
    memoryDir: tmp,
    seedVectors: false,
    readConfig: () => ({ memory }),
    embeddingDriver: embedding,
    rerankerDriver: undefined,
  });
  try {
    svc.store.touchSpace('local-onnx:test/emb:4:int8', {
      provider: 'local-onnx',
      modelId: 'test/emb',
      dim: 4,
      quant: 'int8',
    });
    const out = await svc.hybridRankEntities({
      entityType: 'lesson',
      query: 'ldo',
      corpus: makeCorpus(5),
      ftsHits: [{ id: 'doc-0', score: 0.9 }],
      limit: 3,
    });
    assert.equal(out.space_id, 'local-onnx:test/emb:4:q4');
  } finally {
    svc.close();
    embedding.dispose();
    rmTmp(tmp);
  }
});

test('P1-A 复审：ort_worker.py 缓存命中静默 CPU 回退时每次响应都补 warning', () => {
  const src = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'ort_worker.py'),
    'utf8',
  );
  const getIdx = src.indexOf('sess, used_short, _est = sessions.get(cache_key)');
  assert.ok(getIdx > 0);
  const after = src.slice(getIdx, getIdx + 600);
  assert.match(after, /used_short == "cpu"/);
  assert.match(after, /cached session is running on CPUExecutionProvider/);
});

/* ===================================================================== *
 * P2-B7: 蒸馏包向量 SQLite 持久化
 * ===================================================================== */
function makeCountingDriver() {
  const seen = { docTexts: [], docCalls: 0, queryCalls: 0 };
  const driver = {
    provider: 'local-onnx',
    detectedDim: 4,
    lastError: null,
    async embed(texts, kind) {
      if (kind === 'query') {
        seen.queryCalls += 1;
        return texts.map(() => [1, 0, 0, 0]);
      }
      seen.docCalls += 1;
      seen.docTexts.push(...texts);
      return texts.map((_, i) => [0.5, 0.5 + (i % 7) * 0.05, 0.1, 0]);
    },
    dispose() {},
  };
  return { driver, seen };
}

function distinctFingerprints(memDir) {
  const db = new DatabaseSync(path.join(memDir, 'parts-vectors.db'));
  try {
    return db.prepare('SELECT DISTINCT pack_fingerprint AS fp FROM distilled_pack_vectors').all().map((r) => r.fp);
  } finally {
    db.close();
  }
}

test('P2-B7 蒸馏包向量跨"重启"从 SQLite 命中；space_id / pack_fingerprint 变更自动失效；旧指纹被清理', async () => {
  const work = mkTmp('b7');
  const packCopy = path.join(work, 'pack.json');
  fs.copyFileSync(PACK_PATH, packCopy);
  const memDir = path.join(work, 'memory');
  const baseOpts = (driver, spaceId) => ({
    packPath: packCopy,
    domain: 'rf',
    limit: 5,
    embeddingDriver: driver,
    useConfigDrivers: false,
    spaceId,
    maxLazyEmbed: 400,
    vectorMemoryDir: memDir,
  });
  try {
    resetDistilledRagCache();
    const a = makeCountingDriver();
    const first = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', baseOpts(a.driver, 'sp:v1'));
    assert.ok(first.embedded_count > 12, `rf domain 应全量懒嵌入 (${first.embedded_count})`);
    assert.equal(first.persisted_hits, undefined);
    assert.ok(fs.existsSync(path.join(memDir, 'parts-vectors.db')), '复用 parts-vectors.db');
    const embeddedFirst = first.embedded_count;

    // 模拟 daemon 重启：清空全部内存缓存并关闭持久库句柄
    resetDistilledRagCache();
    const b = makeCountingDriver();
    const second = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', baseOpts(b.driver, 'sp:v1'));
    assert.equal(second.embedded_count, 0, '重启后不应再重新嵌入文档');
    assert.equal(b.seen.docCalls, 0);
    assert.equal(second.persisted_hits, embeddedFirst, '全部向量从 SQLite 命中');
    assert.ok(second.cache_hits >= embeddedFirst);
    assert.equal(b.seen.queryCalls, 1, '查询向量仍需计算');
    assert.ok(second.hits.length > 0);

    // space_id 变更 → 失效
    resetDistilledRagCache();
    const c = makeCountingDriver();
    const third = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', baseOpts(c.driver, 'sp:v2'));
    assert.equal(third.persisted_hits, undefined);
    assert.equal(third.embedded_count, embeddedFirst);

    // pack_fingerprint 变更（mtime 改变）→ 失效，并清理旧指纹
    resetDistilledRagCache();
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(packCopy, future, future);
    const d = makeCountingDriver();
    const fourth = await searchPairedSubmodulesHybrid('zephyr phantom impedance island', baseOpts(d.driver, 'sp:v1'));
    assert.equal(fourth.persisted_hits, undefined);
    assert.equal(fourth.embedded_count, embeddedFirst);
    resetDistilledRagCache();
    assert.equal(distinctFingerprints(memDir).length, 1, '旧 pack_fingerprint 行已清理');
  } finally {
    resetDistilledRagCache();
    rmTmp(work);
  }
});

test('P2-B7 content_hash 不一致不命中；表结构与 parts-vectors.db 兼容', () => {
  const dir = mkTmp('b7store');
  const store = DistilledPackVectorStore.open(dir);
  assert.ok(store);
  try {
    const key = { packFingerprint: 'fp1', collection: 'submodules', spaceId: 'sp' };
    assert.equal(store.saveVectors(key, [
      { docId: 'a', contentHash: 'h1', vector: [1, 0, 0, 0] },
      { docId: 'b', contentHash: 'h2', vector: [0, 1, 0, 0] },
    ]), true);
    const hit = store.loadVectors(key, new Map([['a', 'h1'], ['b', 'h2']]));
    assert.deepEqual(hit.map((h) => h.docId).sort(), ['a', 'b']);
    assert.deepEqual(hit.find((h) => h.docId === 'b').vector, [0, 1, 0, 0]);
    // content_hash 变更 → 仅该条失效
    const stale = store.loadVectors(key, new Map([['a', 'h1'], ['b', 'CHANGED']]));
    assert.deepEqual(stale.map((h) => h.docId), ['a']);
    // pack_fingerprint / space_id / collection 任一不同 → 全部失效
    assert.equal(store.loadVectors({ ...key, packFingerprint: 'fp2' }, new Map([['a', 'h1']])).length, 0);
    assert.equal(store.loadVectors({ ...key, spaceId: 'other' }, new Map([['a', 'h1']])).length, 0);
    assert.equal(store.loadVectors({ ...key, collection: 'schemes' }, new Map([['a', 'h1']])).length, 0);
  } finally {
    store.close();
  }
  const db = new DatabaseSync(path.join(dir, 'parts-vectors.db'));
  try {
    const cols = db.prepare('PRAGMA table_info(distilled_pack_vectors)').all().map((c) => c.name);
    assert.deepEqual(cols, [
      'pack_fingerprint',
      'collection',
      'space_id',
      'doc_id',
      'content_hash',
      'vector_blob',
      'updated_at',
    ]);
  } finally {
    db.close();
    rmTmp(dir);
  }
});

test('P2-B7 磁盘 DB 不可用 / 持久层抛错时自动回退纯内存缓存，绝不阻断检索', async () => {
  const work = mkTmp('b7ro');
  try {
    // 1) memory 目录路径被一个普通文件占用 → 无法创建 DB
    const blocker = path.join(work, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    resetDistilledRagCache();
    const a = makeCountingDriver();
    const r1 = await searchPairedSubmodulesHybrid('antenna matching network', {
      packPath: PACK_PATH,
      domain: 'rf',
      limit: 3,
      embeddingDriver: a.driver,
      useConfigDrivers: false,
      spaceId: 'sp:ro',
      maxLazyEmbed: 24,
      vectorMemoryDir: path.join(blocker, 'memory'),
    });
    assert.equal(r1.available, true);
    assert.ok(r1.embedded_count > 0);
    assert.ok(r1.hits.length > 0);
    assert.equal(r1.degraded_reason, undefined);
    // 同进程内存缓存仍然生效
    const r2 = await searchPairedSubmodulesHybrid('antenna matching network', {
      packPath: PACK_PATH,
      domain: 'rf',
      limit: 3,
      embeddingDriver: a.driver,
      useConfigDrivers: false,
      spaceId: 'sp:ro',
      maxLazyEmbed: 24,
      vectorMemoryDir: path.join(blocker, 'memory'),
    });
    assert.ok(r2.cache_hits >= r1.embedded_count);

    // 2) 注入的 store 每个方法都抛错
    resetDistilledRagCache();
    const throwing = {
      loadVectors() {
        throw new Error('disk I/O error');
      },
      saveVectors() {
        throw new Error('readonly database');
      },
      close() {},
    };
    const b = makeCountingDriver();
    const r3 = await searchPairedSubmodulesHybrid('antenna matching network', {
      packPath: PACK_PATH,
      domain: 'rf',
      limit: 3,
      embeddingDriver: b.driver,
      useConfigDrivers: false,
      spaceId: 'sp:throw',
      maxLazyEmbed: 24,
      vectorStore: throwing,
    });
    assert.ok(r3.embedded_count > 0);
    assert.ok(r3.hits.length > 0);
    assert.equal(r3.degraded_reason, undefined);

    // 3) persistVectors:false 完全不触碰磁盘
    const memDir = path.join(work, 'never');
    resetDistilledRagCache();
    const c = makeCountingDriver();
    await searchPairedSubmodulesHybrid('antenna matching network', {
      packPath: PACK_PATH,
      domain: 'rf',
      limit: 3,
      embeddingDriver: c.driver,
      useConfigDrivers: false,
      spaceId: 'sp:none',
      maxLazyEmbed: 24,
      vectorMemoryDir: memDir,
      persistVectors: false,
    });
    assert.equal(fs.existsSync(memDir), false);
  } finally {
    resetDistilledRagCache();
    rmTmp(work);
  }
});

test('生产代码改动不含竞品字面量（嘉立创 EDA 零竞品铁律）', () => {
  const files = ['partsMemoryProviders.ts', 'partsMemoryService.ts', 'distilledRagPack.ts', 'partsVectorStore.ts'];
  const re = new RegExp([['ki', 'cad'].join(''), ['ng', 'spice'].join('')].join('|'), 'i');
  for (const f of files) {
    const content = fs.readFileSync(path.resolve(__dirname, '..', 'src', 'tools', f), 'utf8');
    assert.equal(re.test(content), false, `${f} contains forbidden competitor literal`);
  }
});
