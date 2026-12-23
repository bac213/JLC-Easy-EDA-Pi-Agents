#!/usr/bin/env node
/**
 * Persistent single-session built-in ONNX Runtime binary-frame IPC worker for `agent-daemon`.
 *
 * Uses the already-bundled `onnxruntime-node` (Windows DirectML GPU + CPU, zero Python required)
 * and speaks the exact same length-prefixed binary wire protocol as `scripts/ort_worker.py`:
 *   [u32 BE headerLen][header JSON UTF-8][u32 BE payloadLen][raw tensor payload bytes]
 *
 * Supports DmlExecutionProvider (DirectML GPU on Windows) -> CPUExecutionProvider cascade,
 * LRU Session cache with VRAM budget eviction + `session.release()`, and clean shutdown.
 */

import { statSync } from 'node:fs';
import { createRequire } from 'node:module';

// Protect binary IPC stdout from any accidental console output.
console.log = (...args) => process.stderr.write(`${args.join(' ')}\n`);
console.info = (...args) => process.stderr.write(`${args.join(' ')}\n`);
console.warn = (...args) => process.stderr.write(`${args.join(' ')}\n`);

const require = createRequire(import.meta.url);

let ort = null;
let ortLoadError = null;
try {
  ort = require('onnxruntime-node');
} catch (primaryErr) {
  // Fallback: resolve through @huggingface/transformers when running under strict isolated linkers.
  try {
    const tfPkgPath = require.resolve('@huggingface/transformers/package.json');
    const tfRequire = createRequire(tfPkgPath);
    ort = tfRequire('onnxruntime-node');
  } catch (fallbackErr) {
    ortLoadError =
      (primaryErr instanceof Error ? primaryErr.message : String(primaryErr)) +
      ' | fallback: ' +
      (fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr));
  }
}

if (ort?.env) {
  try {
    ort.env.logLevel = 'error';
  } catch {
    // ignore if read-only
  }
}

const DEFAULT_MAX_SESSIONS = 3;
const DEFAULT_VRAM_BUDGET_MB = 8192;
const VRAM_ESTIMATE_FACTOR = 2.5;
const VRAM_ESTIMATE_FLOOR_BYTES = 128 * 1024 * 1024;

function envInt(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const parsed = Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.trunc(parsed));
}

function estimateSessionVramBytes(onnxPath) {
  let size = 0;
  try {
    size = statSync(onnxPath).size;
  } catch {
    size = 0;
  }
  return Math.max(VRAM_ESTIMATE_FLOOR_BYTES, Math.trunc(size * VRAM_ESTIMATE_FACTOR));
}

const ORT_NODE_BACKEND_TO_EP = {
  cuda: 'CUDAExecutionProvider',
  dml: 'DmlExecutionProvider',
  cpu: 'CPUExecutionProvider',
};

const SHORT_TO_ORT_NODE = {
  cuda: 'cuda',
  directml: 'dml',
  cpu: 'cpu',
};

const ORT_NODE_TO_SHORT = {
  cuda: 'cuda',
  dml: 'directml',
  cpu: 'cpu',
};

function getAvailableProviders() {
  if (!ort) return [];
  const dmlDisabled = ['1', 'true', 'yes'].includes(
    String(process.env.EDA_ORT_DISABLE_DML ?? '').trim().toLowerCase(),
  );
  const providers = [];
  const addUnique = (ep) => {
    if (ep && !providers.includes(ep)) providers.push(ep);
  };
  try {
    const listed = typeof ort.listSupportedBackends === 'function' ? ort.listSupportedBackends() : [];
    for (const item of listed) {
      const name = typeof item?.name === 'string' ? item.name.toLowerCase() : '';
      if (name === 'dml' && (process.platform !== 'win32' || dmlDisabled)) continue;
      const mapped = ORT_NODE_BACKEND_TO_EP[name];
      if (mapped) addUnique(mapped);
    }
  } catch {
    // fall back to CPU below
  }
  addUnique('CPUExecutionProvider');
  // Put GPU EPs before CPU so availableProviders reflects preference order cleanly.
  const order = ['CUDAExecutionProvider', 'DmlExecutionProvider', 'CPUExecutionProvider'];
  providers.sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return providers;
}

function getOrtVersion() {
  if (!ort) return null;
  const v = ort.env?.versions?.node ?? ort.env?.versions?.common ?? null;
  return typeof v === 'string' && v.trim() ? v.trim() : 'node';
}

class SessionCache {
  constructor() {
    this.maxSessions = envInt('EDA_ORT_MAX_SESSIONS', DEFAULT_MAX_SESSIONS, 1);
    this.vramBudgetBytes = envInt('EDA_ORT_SESSION_VRAM_BUDGET_MB', DEFAULT_VRAM_BUDGET_MB, 1) * 1024 * 1024;
    /** @type {Map<string, { session: any, providerShort: string, estVramBytes: number, onnxPath: string }>} */
    this.sessions = new Map();
    this.evictionsTotal = 0;
    this.lastEvicted = [];
  }

  get estimatedVramBytes() {
    let total = 0;
    for (const entry of this.sessions.values()) total += entry.estVramBytes;
    return total;
  }

  has(key) {
    return this.sessions.has(key);
  }

  get(key) {
    const entry = this.sessions.get(key);
    if (!entry) return undefined;
    // Mark most-recently used
    this.sessions.delete(key);
    this.sessions.set(key, entry);
    return entry;
  }

  async _evict(key, reason) {
    const entry = this.sessions.get(key);
    if (!entry) return;
    this.sessions.delete(key);
    this.evictionsTotal += 1;
    this.lastEvicted.push({
      onnx_path: entry.onnxPath,
      reason,
      est_vram_bytes: entry.estVramBytes,
    });
    try {
      await entry.session?.release?.();
    } catch {
      // ignore release failure
    }
  }

  async makeRoom(newEstVramBytes) {
    while (this.sessions.size >= this.maxSessions && this.sessions.size > 0) {
      const oldestKey = this.sessions.keys().next().value;
      await this._evict(oldestKey, 'max_sessions');
    }
    if (newEstVramBytes > 0) {
      while (this.sessions.size > 0 && this.estimatedVramBytes + newEstVramBytes > this.vramBudgetBytes) {
        let victimKey = null;
        for (const [k, v] of this.sessions.entries()) {
          if (v.estVramBytes > 0) {
            victimKey = k;
            break;
          }
        }
        if (victimKey === null) break;
        await this._evict(victimKey, 'vram_budget');
      }
      return this.estimatedVramBytes + newEstVramBytes <= this.vramBudgetBytes;
    }
    return true;
  }

  put(key, session, providerShort, estVramBytes, onnxPath) {
    this.sessions.delete(key);
    this.sessions.set(key, { session, providerShort, estVramBytes, onnxPath });
  }

  async clear() {
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) {
      try {
        await entry.session?.release?.();
      } catch {
        // ignore
      }
    }
  }

  takeEvicted() {
    const out = this.lastEvicted;
    this.lastEvicted = [];
    return out;
  }

  diagnostics() {
    return {
      loaded_sessions: this.sessions.size,
      max_sessions: this.maxSessions,
      estimated_vram_bytes: this.estimatedVramBytes,
      vram_budget_bytes: this.vramBudgetBytes,
      evictions_total: this.evictionsTotal,
    };
  }
}

function encodeFrame(header, payload = Buffer.alloc(0)) {
  const hdrBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const frame = Buffer.allocUnsafe(8 + hdrBuf.length + payload.length);
  frame.writeUInt32BE(hdrBuf.length, 0);
  hdrBuf.copy(frame, 4);
  frame.writeUInt32BE(payload.length, 4 + hdrBuf.length);
  if (payload.length > 0) payload.copy(frame, 8 + hdrBuf.length);
  return frame;
}

function tryDecodeFrame(buf) {
  if (buf.length < 4) return null;
  const hdrLen = buf.readUInt32BE(0);
  if (buf.length < 8 + hdrLen) return null;
  const payLen = buf.readUInt32BE(4 + hdrLen);
  const total = 8 + hdrLen + payLen;
  if (buf.length < total) return null;
  const header = JSON.parse(buf.subarray(4, 4 + hdrLen).toString('utf8'));
  const payload = Buffer.from(buf.subarray(8 + hdrLen, total));
  return { header, payload, consumed: total };
}

function writeFrame(header, payload = Buffer.alloc(0)) {
  return new Promise((resolve, reject) => {
    const frame = encodeFrame(header, payload);
    process.stdout.write(frame, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/** Copy tensor slice into an aligned ArrayBuffer so Float32Array/BigInt64Array/Int32Array never fail on odd offsets. */
function unpackInputTensor(inp, payload) {
  const dtype = String(inp.dtype || 'float32');
  const shape = Array.isArray(inp.shape) ? inp.shape.map((d) => Number(d)) : [];
  const off = Number(inp.byteOffset ?? 0);
  const len = Number(inp.byteLength ?? 0);
  const copy = new Uint8Array(len);
  payload.copy(copy, 0, off, off + len);

  switch (dtype) {
    case 'float32':
      return new ort.Tensor('float32', new Float32Array(copy.buffer, 0, len / 4), shape);
    case 'int64':
      return new ort.Tensor('int64', new BigInt64Array(copy.buffer, 0, len / 8), shape);
    case 'int32':
      return new ort.Tensor('int32', new Int32Array(copy.buffer, 0, len / 4), shape);
    case 'bool':
      return new ort.Tensor('bool', copy, shape);
    default:
      throw new Error(`Unsupported input tensor dtype: ${dtype}`);
  }
}

function packOutputTensors(outputNames, rawOuts) {
  const outSpecs = [];
  const outChunks = [];
  let offset = 0;
  for (const name of outputNames) {
    const tensor = rawOuts[name];
    if (!tensor) {
      throw new Error(`Missing output tensor "${name}" from ONNX session run`);
    }
    const dtype = String(tensor.type || '');
    const shape = Array.isArray(tensor.dims) ? tensor.dims.map((d) => Number(d)) : [];
    const data = tensor.data;
    let rawBytes;
    if (dtype === 'bool') {
      if (data instanceof Uint8Array) {
        rawBytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
      } else {
        const arr = Uint8Array.from(data, (v) => (v ? 1 : 0));
        rawBytes = Buffer.from(arr.buffer);
      }
    } else if (ArrayBuffer.isView(data)) {
      rawBytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    } else {
      throw new Error(`Unexpected output tensor buffer type for "${name}" (dtype=${dtype})`);
    }
    // Copy before disposing native tensor memory.
    const owned = Buffer.from(rawBytes);
    outSpecs.push({
      name,
      dtype,
      shape,
      byteOffset: offset,
      byteLength: owned.length,
    });
    outChunks.push(owned);
    offset += owned.length;
    try {
      tensor.dispose?.();
    } catch {
      // ignore
    }
  }
  return {
    outSpecs,
    outPayload: outChunks.length > 0 ? Buffer.concat(outChunks, offset) : Buffer.alloc(0),
  };
}

const sessions = new SessionCache();
let shuttingDown = false;

async function handleFrame(header, payload) {
  const op = header.op;
  const reqId = header.request_id;
  const withReq = (obj) => (reqId !== undefined ? { ...obj, request_id: reqId } : obj);

  if (op === 'shutdown') {
    shuttingDown = true;
    await sessions.clear();
    await writeFrame(withReq({ ok: true, op: 'shutdown' }));
    process.exit(0);
    return;
  }

  if (op === 'ping' || op === 'status') {
    const avail = getAvailableProviders();
    await writeFrame(
      withReq({
        ok: true,
        runtime_backend: 'builtin-node',
        providers: avail,
        ort_version: getOrtVersion(),
        ...sessions.diagnostics(),
      }),
    );
    return;
  }

  if (op === 'infer') {
    if (!ort) {
      await writeFrame(
        withReq({
          ok: false,
          code: 'ORT_UNAVAILABLE',
          provider_used: 'cpu',
          error: `onnxruntime-node unavailable: ${ortLoadError ?? 'unknown error'}`,
        }),
      );
      return;
    }

    const onnxPath = String(header.onnx_path ?? '');
    const modelSha = String(header.model_sha256 ?? '');
    const reqProviders = Array.isArray(header.providers) ? header.providers.map((p) => String(p)) : ['cpu'];
    const availSet = new Set(getAvailableProviders());

    // Build ordered list of onnxruntime-node EPs that are actually available in this build.
    const resolvedShort = [];
    for (const p of reqProviders) {
      const nodeEp = SHORT_TO_ORT_NODE[p];
      if (!nodeEp) continue;
      const fullEp = ORT_NODE_BACKEND_TO_EP[nodeEp];
      if (availSet.has(fullEp) && !resolvedShort.includes(p)) {
        resolvedShort.push(p);
      }
    }
    if (resolvedShort.length === 0) {
      resolvedShort.push('cpu');
    }

    const cacheKey = `${onnxPath}|${modelSha}|${resolvedShort.join(',')}`;
    let warning = '';

    // Surface explicit warning if caller asked exclusively for CUDA (without DirectML) on built-in runtime.
    if (reqProviders[0] === 'cuda' && !reqProviders.includes('directml') && !availSet.has('CUDAExecutionProvider')) {
      warning = 'CUDAExecutionProvider is not bundled in built-in onnxruntime-node; using CPUExecutionProvider';
    }

    try {
      if (!sessions.has(cacheKey)) {
        const primaryShort = resolvedShort[0];
        const wantsGpu = primaryShort !== 'cpu';
        let estBytes = wantsGpu ? estimateSessionVramBytes(onnxPath) : 0;
        const fits = await sessions.makeRoom(estBytes);
        let tryShortOrder = resolvedShort.slice();
        if (wantsGpu && !fits) {
          warning =
            `estimated session VRAM ${Math.trunc(estBytes / (1024 * 1024))} MB cannot fit budget ` +
            `${Math.trunc(sessions.vramBudgetBytes / (1024 * 1024))} MB; using CPUExecutionProvider`;
          tryShortOrder = ['cpu'];
          estBytes = 0;
        }

        let createdSession = null;
        let usedShort = 'cpu';
        let lastGpuErr = null;
        for (const shortEp of tryShortOrder) {
          const nodeEp = SHORT_TO_ORT_NODE[shortEp] ?? 'cpu';
          try {
            createdSession = await ort.InferenceSession.create(onnxPath, {
              executionProviders: [nodeEp],
              logSeverityLevel: 3,
            });
            usedShort = ORT_NODE_TO_SHORT[nodeEp] ?? 'cpu';
            break;
          } catch (err) {
            if (shortEp !== 'cpu') {
              lastGpuErr = err instanceof Error ? err.message : String(err);
              continue;
            }
            throw err;
          }
        }
        if (!createdSession) {
          createdSession = await ort.InferenceSession.create(onnxPath, {
            executionProviders: ['cpu'],
            logSeverityLevel: 3,
          });
          usedShort = 'cpu';
        }
        if (lastGpuErr && usedShort === 'cpu') {
          warning = `GPU EP init failed (${lastGpuErr}); downgraded to CPUExecutionProvider`;
        }
        sessions.put(cacheKey, createdSession, usedShort, usedShort !== 'cpu' ? estBytes : 0, onnxPath);
      }

      const entry = sessions.get(cacheKey);
      const sess = entry.session;
      const usedShort = entry.providerShort;

      const feeds = {};
      for (const inp of Array.isArray(header.inputs) ? header.inputs : []) {
        feeds[String(inp.name)] = unpackInputTensor(inp, payload);
      }

      const rawOuts = await sess.run(feeds);
      const { outSpecs, outPayload } = packOutputTensors(sess.outputNames, rawOuts);

      const resp = withReq({
        ok: true,
        runtime_backend: 'builtin-node',
        provider_used: usedShort,
        outputs: outSpecs,
      });
      if (warning) resp.warning = warning;
      const evicted = sessions.takeEvicted();
      if (evicted.length > 0) resp.evicted = evicted;
      await writeFrame(resp, outPayload);
    } catch (err) {
      const resp = withReq({
        ok: false,
        code: 'INFER_EXCEPTION',
        provider_used: 'cpu',
        error: err instanceof Error ? err.message : String(err),
      });
      if (warning) resp.warning = warning;
      const evicted = sessions.takeEvicted();
      if (evicted.length > 0) resp.evicted = evicted;
      await writeFrame(resp);
    }
    return;
  }

  await writeFrame(withReq({ ok: false, code: 'UNKNOWN_OP', error: `Unsupported op: ${String(op)}` }));
}

let rxBuf = Buffer.alloc(0);
let chain = Promise.resolve();

process.stdin.on('data', (chunk) => {
  if (shuttingDown) return;
  rxBuf = Buffer.concat([rxBuf, chunk]);
  while (true) {
    let decoded;
    try {
      decoded = tryDecodeFrame(rxBuf);
    } catch (err) {
      process.stderr.write(`[ort_worker.mjs] frame decode error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
      return;
    }
    if (!decoded) break;
    rxBuf = rxBuf.subarray(decoded.consumed);
    const { header, payload } = decoded;
    chain = chain.then(() => handleFrame(header, payload)).catch((err) => {
      process.stderr.write(`[ort_worker.mjs] unhandled error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    });
  }
});

process.stdin.on('end', () => {
  chain = chain.finally(async () => {
    await sessions.clear();
    process.exit(0);
  });
});

process.stdin.on('error', () => {
  void sessions.clear().finally(() => process.exit(0));
});
