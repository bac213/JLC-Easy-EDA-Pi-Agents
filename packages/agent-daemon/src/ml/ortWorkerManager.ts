import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type OrtModelFamily =
  | 'subcircuit_gps_large'
  | 'subcircuit_flow_v3'
  | 'pcb_critic_v2'
  | 'pcb_critic_v3_verihgn'
  | 'sch_layout_gps_v3'
  | 'sch_critic_v3'
  | 'boardflow_hg';

export type OrtExecutionProvider = 'cuda' | 'directml' | 'cpu';

export interface OrtModelSpec {
  id: string;
  family: OrtModelFamily;
  onnxPath: string;
  expectedSha256?: string;
  preferredProviders?: OrtExecutionProvider[];
}

export interface OrtTensorInput {
  name: string;
  dtype: 'float32' | 'int64' | 'int32' | 'bool';
  shape: number[];
  data: Float32Array | BigInt64Array | Int32Array | Uint8Array;
}

export interface OrtTensorOutput {
  name: string;
  dtype: 'float32' | 'int64' | 'int32' | 'bool';
  shape: number[];
  bytes: Buffer;
}

export interface OrtInferResponse {
  ok: boolean;
  modelId: string;
  providerUsed: OrtExecutionProvider;
  latencyMs: number;
  outputs: Record<string, OrtTensorOutput>;
  warning?: string;
  error?: string;
  code?: string;
}

export interface OrtWorkerOptions {
  pythonBin?: string;
  workerScriptPath?: string;
  idleUnloadMs?: number;
  vramWarnBytes?: number;
  vramHardLimitBytes?: number;
  requestTimeoutMs?: number;
  probeVramUsedBytes?: () => Promise<number | null>;
  /** Optional process factory for deterministic testing (defaults to `child_process.spawn`). */
  spawnWorker?: (pythonBin: string, workerScriptPath: string) => ChildProcessWithoutNullStreams;
}

export const DEFAULT_VRAM_WARN_BYTES = 12_000_000_000; // 12.0 GB
export const DEFAULT_VRAM_HARD_LIMIT_BYTES = 13_500_000_000; // 13.5 GB
export const DEFAULT_IDLE_UNLOAD_MS = 60_000; // 60 s
/** P1-A3: estimated resident GPU bytes of a Session ~= ONNX file bytes * factor (weights + runtime/arena overhead). */
export const ORT_SESSION_VRAM_FACTOR = 2.5;
export const ORT_SESSION_VRAM_MIN_BYTES = 128 * 1024 * 1024; // 128 MB floor

export function estimateSessionVramBytes(onnxFileBytes: number): number {
  const size = Number.isFinite(onnxFileBytes) && onnxFileBytes > 0 ? onnxFileBytes : 0;
  return Math.max(ORT_SESSION_VRAM_MIN_BYTES, Math.round(size * ORT_SESSION_VRAM_FACTOR));
}

const VALID_ORT_OUTPUT_DTYPES: ReadonlySet<OrtTensorOutput['dtype']> = new Set([
  'float32',
  'int64',
  'int32',
  'bool',
]);

const ORT_DTYPE_BYTE_WIDTH: Record<OrtTensorOutput['dtype'], number> = {
  float32: 4,
  int64: 8,
  int32: 4,
  bool: 1,
};

/**
 * Binary-frame wire codec:
 * `[u32 BE headerLen][header JSON UTF-8 bytes][u32 BE payloadLen][raw binary payload bytes]`
 */
export function encodeBinaryFrame(header: Record<string, unknown>, payload?: Buffer): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const payBuf = payload ?? Buffer.alloc(0);
  const frame = Buffer.allocUnsafe(8 + headerBuf.length + payBuf.length);
  frame.writeUInt32BE(headerBuf.length, 0);
  headerBuf.copy(frame, 4);
  frame.writeUInt32BE(payBuf.length, 4 + headerBuf.length);
  if (payBuf.length > 0) payBuf.copy(frame, 8 + headerBuf.length);
  return frame;
}

export function tryDecodeBinaryFrame(
  buf: Buffer,
): { header: Record<string, unknown>; payload: Buffer; consumed: number } | null {
  if (buf.length < 4) return null;
  const headerLen = buf.readUInt32BE(0);
  if (buf.length < 8 + headerLen) return null;
  const payloadLen = buf.readUInt32BE(4 + headerLen);
  const total = 8 + headerLen + payloadLen;
  if (buf.length < total) return null;
  const headerStr = buf.subarray(4, 4 + headerLen).toString('utf8');
  const header = JSON.parse(headerStr) as Record<string, unknown>;
  const payload = Buffer.from(buf.subarray(8 + headerLen, total));
  return { header, payload, consumed: total };
}

export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const rs = createReadStream(filePath);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(h.digest('hex')));
  });
}

export async function defaultProbeVramUsedBytes(): Promise<number | null> {
  return new Promise((resolve) => {
    execFile(
      'nvidia-smi',
      ['--query-gpu=memory.used', '--format=csv,noheader,nounits'],
      { timeout: 2500 },
      (err, stdout) => {
        if (err) return resolve(null);
        const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim();
        const mib = Number(firstLine);
        if (!Number.isFinite(mib) || mib < 0) return resolve(null);
        resolve(Math.round(mib * 1024 * 1024));
      },
    );
  });
}

export interface VramAdmissionDecision {
  allowGpu: boolean;
  vramUsedBytes: number | null;
  warning?: string;
  forcedCpuReason?: string;
}

/**
 * Enforce V3 Constitution hardware memory ceiling:
 * - >= 13.5 GB used -> hard-reject GPU EP and force CPU fallback (prevents RTX 5060 Ti 16 GB OOM)
 * - >= 12.0 GB used -> allow with explicit warning
 */
export function evaluateVramAdmission(
  vramUsedBytes: number | null,
  warnBytes = DEFAULT_VRAM_WARN_BYTES,
  hardLimitBytes = DEFAULT_VRAM_HARD_LIMIT_BYTES,
  /** P1-A3: estimated bytes of a Session that is about to be created (0 when already resident / CPU-only). */
  estimatedNewSessionBytes = 0,
): VramAdmissionDecision {
  if (vramUsedBytes === null) {
    return { allowGpu: true, vramUsedBytes: null };
  }
  const reserve = Number.isFinite(estimatedNewSessionBytes) && estimatedNewSessionBytes > 0 ? estimatedNewSessionBytes : 0;
  if (vramUsedBytes >= hardLimitBytes) {
    return {
      allowGpu: false,
      vramUsedBytes,
      forcedCpuReason: `GPU VRAM used ${(vramUsedBytes / 1e9).toFixed(2)} GB >= hard limit ${(hardLimitBytes / 1e9).toFixed(2)} GB; forcing CPUExecutionProvider`,
    };
  }
  if (reserve > 0 && vramUsedBytes + reserve >= hardLimitBytes) {
    return {
      allowGpu: false,
      vramUsedBytes,
      forcedCpuReason: `GPU VRAM used ${(vramUsedBytes / 1e9).toFixed(2)} GB + estimated new session ${(reserve / 1e9).toFixed(2)} GB >= hard limit ${(hardLimitBytes / 1e9).toFixed(2)} GB; forcing CPUExecutionProvider`,
    };
  }
  if (vramUsedBytes + reserve >= warnBytes) {
    return {
      allowGpu: true,
      vramUsedBytes,
      warning: `GPU VRAM used ${(vramUsedBytes / 1e9).toFixed(2)} GB >= warn threshold ${(warnBytes / 1e9).toFixed(2)} GB`,
    };
  }
  return { allowGpu: true, vramUsedBytes };
}

function packInputTensors(inputs: readonly OrtTensorInput[]): {
  specs: Array<{ name: string; dtype: string; shape: number[]; byteOffset: number; byteLength: number }>;
  payload: Buffer;
} {
  const chunks: Buffer[] = [];
  const specs: Array<{ name: string; dtype: string; shape: number[]; byteOffset: number; byteLength: number }> = [];
  let offset = 0;
  for (const t of inputs) {
    const view = Buffer.from(t.data.buffer, t.data.byteOffset, t.data.byteLength);
    specs.push({
      name: t.name,
      dtype: t.dtype,
      shape: t.shape,
      byteOffset: offset,
      byteLength: view.byteLength,
    });
    chunks.push(view);
    offset += view.byteLength;
  }
  return { specs, payload: Buffer.concat(chunks, offset) };
}

/**
 * Single-session persistent ORT Worker manager for `agent-daemon`.
 * Serializes frames over stdin/stdout binary protocol, verifies SHA-256 model manifests,
 * applies VRAM admission guard (CUDA/DirectML -> CPU), and auto-unloads after idle timeout.
 */
export class OrtWorkerManager {
  private readonly pythonBin: string;
  private readonly workerScriptPath: string;
  private readonly idleUnloadMs: number;
  private readonly vramWarnBytes: number;
  private readonly vramHardLimitBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly probeVram: () => Promise<number | null>;
  private readonly spawnWorker: (
    pythonBin: string,
    workerScriptPath: string,
  ) => ChildProcessWithoutNullStreams;

  private readonly registry = new Map<string, OrtModelSpec>();
  /** P2-04: Cache SHA-256 verification per file fingerprint (`resolvedPath:mtimeMs:size`) + expected digest. */
  private readonly verifiedSha = new Map<string, { fingerprint: string; expectedSha256: string }>();
  private proc: ChildProcessWithoutNullStreams | null = null;
  /** P1-A3: `onnxPath|sha` of models believed resident on a GPU EP in the current worker process. */
  private readonly gpuResidentModels = new Set<string>();
  private workerEpoch = 0;
  private nextRequestId = 1;
  private queuedCount = 0;
  private pending: {
    epoch: number;
    requestId: number;
    resolve: (msg: { header: Record<string, unknown>; payload: Buffer }) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  } | null = null;
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private unloadCount = 0;
  private stderrTail = '';

  constructor(opts: OrtWorkerOptions = {}) {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    this.pythonBin = opts.pythonBin ?? process.env.EDA_ORT_PYTHON ?? 'python';
    this.workerScriptPath =
      opts.workerScriptPath ?? path.resolve(thisDir, '../../scripts/ort_worker.py');
    this.idleUnloadMs = Math.max(50, opts.idleUnloadMs ?? DEFAULT_IDLE_UNLOAD_MS);
    this.vramWarnBytes = opts.vramWarnBytes ?? DEFAULT_VRAM_WARN_BYTES;
    this.vramHardLimitBytes = opts.vramHardLimitBytes ?? DEFAULT_VRAM_HARD_LIMIT_BYTES;
    this.requestTimeoutMs = Math.max(50, opts.requestTimeoutMs ?? 20_000);
    this.probeVram = opts.probeVramUsedBytes ?? defaultProbeVramUsedBytes;
    this.spawnWorker =
      opts.spawnWorker ??
      ((py, script) => {
        const isJsScript = /\.(?:m?js|cjs)$/i.test(script);
        return spawn(py, isJsScript ? [script] : ['-u', script], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      });
  }

  registerModel(spec: OrtModelSpec): void {
    this.registry.set(spec.id, { ...spec });
    this.verifiedSha.delete(spec.id);
  }

  getStats(): {
    running: boolean;
    registeredModels: string[];
    unloadCount: number;
    gpuResidentModels: number;
  } {
    return {
      running: this.proc !== null && !this.proc.killed,
      registeredModels: [...this.registry.keys()].sort(),
      unloadCount: this.unloadCount,
      gpuResidentModels: this.gpuResidentModels.size,
    };
  }

  private static sessionKey(spec: OrtModelSpec): string {
    return `${spec.onnxPath}|${spec.expectedSha256 ?? ''}`;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private resetIdleTimer(): void {
    this.clearIdleTimer();
    if (this.queuedCount > 0 || this.pending !== null) return;
    this.idleTimer = setTimeout(() => {
      if (this.queuedCount === 0 && this.pending === null) {
        void this.unload('idle_timeout');
      }
    }, this.idleUnloadMs);
    this.idleTimer.unref();
  }

  private ensureWorker(): { child: ChildProcessWithoutNullStreams; epoch: number } {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return { child: this.proc, epoch: this.workerEpoch };
    }
    const myEpoch = ++this.workerEpoch;
    this.gpuResidentModels.clear(); // a fresh worker process holds no Sessions
    let rxBuf: Buffer = Buffer.alloc(0);
    this.stderrTail = '';
    const child = this.spawnWorker(this.pythonBin, this.workerScriptPath);
    // V2-P1-03: Guard stdin against async EPIPE / broken-pipe uncaughtException.
    child.stdin?.on?.('error', (err) => {
      if (myEpoch !== this.workerEpoch || this.proc !== child) return;
      const p = this.pending;
      if (p && p.epoch === myEpoch) {
        this.pending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
    });
    child.stdout.on('data', (chunk: Buffer) => {
      // V3.2 fix (Wave-3 S4 实测 F): drop ALL events from superseded worker epochs!
      if (myEpoch !== this.workerEpoch || this.proc !== child) return;
      rxBuf = Buffer.concat([rxBuf, chunk]);
      try {
        while (true) {
          const decoded = tryDecodeBinaryFrame(rxBuf);
          if (!decoded) break;
          rxBuf = rxBuf.subarray(decoded.consumed);
          const p = this.pending;
          if (!p || p.epoch !== myEpoch) continue;
          const respReqId = decoded.header.request_id;
          if (respReqId !== undefined && respReqId !== p.requestId) {
            // Mismatched request_id (stale response) — drop cleanly!
            continue;
          }
          this.pending = null;
          clearTimeout(p.timer);
          p.resolve({ header: decoded.header, payload: decoded.payload });
        }
      } catch (err) {
        const p = this.pending;
        if (p && p.epoch === myEpoch) {
          this.pending = null;
          clearTimeout(p.timer);
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (myEpoch !== this.workerEpoch || this.proc !== child) return;
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    child.on('exit', (code, signal) => {
      if (myEpoch !== this.workerEpoch || this.proc !== child) return;
      this.proc = null;
      this.gpuResidentModels.clear();
      const p = this.pending;
      if (p && p.epoch === myEpoch) {
        this.pending = null;
        clearTimeout(p.timer);
        p.reject(
          new Error(
            `ORT worker exited unexpectedly (code=${code}, signal=${signal}): ${this.stderrTail.trim()}`,
          ),
        );
      }
    });
    child.on('error', (err) => {
      if (myEpoch !== this.workerEpoch || this.proc !== child) return;
      this.proc = null;
      const p = this.pending;
      if (p && p.epoch === myEpoch) {
        this.pending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
    });
    this.proc = child;
    return { child, epoch: myEpoch };
  }

  private sendFrameRaw(
    header: Record<string, unknown>,
    payload?: Buffer,
  ): Promise<{ header: Record<string, unknown>; payload: Buffer }> {
    // Cancel any armed idle timer immediately on enqueue & bind total deadline from enqueue time!
    this.clearIdleTimer();
    this.queuedCount += 1;
    const deadlineMs = Date.now() + this.requestTimeoutMs;
    const requestId = this.nextRequestId++;

    const run = async () => {
      try {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          throw new Error(`ORT worker request timed out in queue after ${this.requestTimeoutMs}ms`);
        }
        const { child, epoch } = this.ensureWorker();
        const frame = encodeBinaryFrame({ ...header, request_id: requestId }, payload);
        return await new Promise<{ header: Record<string, unknown>; payload: Buffer }>((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.pending?.timer === timer) {
              this.pending = null;
              void this.unload('timeout');
              reject(new Error(`ORT worker request timed out after ${this.requestTimeoutMs}ms`));
            }
          }, remainingMs);
          this.pending = { epoch, requestId, resolve, reject, timer };
          child.stdin.write(frame, (err) => {
            if (err && this.pending?.timer === timer) {
              this.pending = null;
              clearTimeout(timer);
              reject(err);
            }
          });
        });
      } finally {
        this.queuedCount = Math.max(0, this.queuedCount - 1);
      }
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async ping(): Promise<{
    ok: boolean;
    providers: string[];
    ortVersion: string | null;
    runtimeBackend?: 'builtin-node' | 'python';
    /** P1-A3 worker session diagnostics (absent for legacy workers). */
    sessions?: {
      loadedSessions: number;
      maxSessions: number;
      estimatedVramBytes: number;
      vramBudgetBytes: number | null;
      evictionsTotal: number | null;
    };
  }> {
    const res = await this.sendFrameRaw({ op: 'ping' });
    this.resetIdleTimer();
    const h = res.header;
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const loaded = num(h.loaded_sessions);
    const maxS = num(h.max_sessions);
    const runtimeBackend =
      h.runtime_backend === 'builtin-node' || h.runtime_backend === 'python'
        ? h.runtime_backend
        : undefined;
    return {
      ok: Boolean(h.ok),
      providers: Array.isArray(h.providers) ? (h.providers as string[]) : [],
      ortVersion: typeof h.ort_version === 'string' ? h.ort_version : null,
      ...(runtimeBackend ? { runtimeBackend } : {}),
      ...(loaded !== null && maxS !== null
        ? {
            sessions: {
              loadedSessions: loaded,
              maxSessions: maxS,
              estimatedVramBytes: num(h.estimated_vram_bytes) ?? 0,
              vramBudgetBytes: num(h.vram_budget_bytes),
              evictionsTotal: num(h.evictions_total),
            },
          }
        : {}),
    };
  }

  async infer(modelId: string, inputs: readonly OrtTensorInput[]): Promise<OrtInferResponse> {
    const started = Date.now();
    const spec = this.registry.get(modelId);
    if (!spec) {
      return {
        ok: false,
        modelId,
        providerUsed: 'cpu',
        latencyMs: 0,
        outputs: {},
        code: 'MODEL_NOT_REGISTERED',
        error: `Model "${modelId}" is not registered in OrtWorkerManager`,
      };
    }
    if (!existsSync(spec.onnxPath)) {
      this.verifiedSha.delete(modelId);
      return {
        ok: false,
        modelId,
        providerUsed: 'cpu',
        latencyMs: 0,
        outputs: {},
        code: 'MODEL_FILE_MISSING',
        error: `ONNX model file not found: ${spec.onnxPath}`,
      };
    }
    if (spec.expectedSha256) {
      let fp = '';
      try {
        const st = statSync(spec.onnxPath);
        fp = `${path.resolve(spec.onnxPath)}:${st.mtimeMs}:${st.size}`;
      } catch {
        this.verifiedSha.delete(modelId);
        return {
          ok: false,
          modelId,
          providerUsed: 'cpu',
          latencyMs: 0,
          outputs: {},
          code: 'MODEL_FILE_MISSING',
          error: `ONNX model file not accessible: ${spec.onnxPath}`,
        };
      }
      const expectedLower = spec.expectedSha256.toLowerCase();
      const cached = this.verifiedSha.get(modelId);
      if (!cached || cached.fingerprint !== fp || cached.expectedSha256 !== expectedLower) {
        const actual = await sha256File(spec.onnxPath);
        if (actual.toLowerCase() !== expectedLower) {
          this.verifiedSha.delete(modelId);
          return {
            ok: false,
            modelId,
            providerUsed: 'cpu',
            latencyMs: Date.now() - started,
            outputs: {},
            code: 'SHA256_MISMATCH',
            error: `SHA-256 mismatch for "${modelId}": expected ${spec.expectedSha256}, got ${actual}`,
          };
        }
        this.verifiedSha.set(modelId, { fingerprint: fp, expectedSha256: expectedLower });
      }
    }

    const vramBytes = await this.probeVram();
    // P1-A3: reserve the estimated footprint of a Session that is not yet resident on a GPU EP, so a
    // probe just below the hard limit cannot be pushed over it by creating the new Session.
    const sessKey = OrtWorkerManager.sessionKey(spec);
    const gpuCapable = (spec.preferredProviders ?? ['cuda', 'directml', 'cpu']).some((p) => p !== 'cpu');
    let estimatedNewSessionBytes = 0;
    if (gpuCapable && !this.gpuResidentModels.has(sessKey)) {
      let fileBytes = 0;
      try {
        fileBytes = statSync(spec.onnxPath).size;
      } catch {
        fileBytes = 0;
      }
      estimatedNewSessionBytes = estimateSessionVramBytes(fileBytes);
    }
    const admission = evaluateVramAdmission(
      vramBytes,
      this.vramWarnBytes,
      this.vramHardLimitBytes,
      estimatedNewSessionBytes,
    );
    const requestedProviders: OrtExecutionProvider[] = admission.allowGpu
      ? (spec.preferredProviders ?? ['cuda', 'directml', 'cpu'])
      : ['cpu'];

    const { specs, payload } = packInputTensors(inputs);
    const res = await this.sendFrameRaw(
      {
        op: 'infer',
        model_id: spec.id,
        family: spec.family,
        onnx_path: spec.onnxPath,
        model_sha256: spec.expectedSha256 ?? '',
        providers: requestedProviders,
        inputs: specs,
      },
      payload,
    );
    this.resetIdleTimer();

    const h = res.header;
    const providerUsed =
      h.provider_used === 'cuda' || h.provider_used === 'directml' ? h.provider_used : 'cpu';

    // P1-A3: mirror the worker's LRU state (evictions drop residency, successful GPU sessions add it).
    if (Array.isArray(h.evicted)) {
      for (const ev of h.evicted as Array<{ onnx_path?: unknown }>) {
        if (typeof ev?.onnx_path !== 'string') continue;
        for (const k of [...this.gpuResidentModels]) {
          if (k.startsWith(`${ev.onnx_path}|`)) this.gpuResidentModels.delete(k);
        }
      }
    }
    if (h.ok && providerUsed !== 'cpu') this.gpuResidentModels.add(sessKey);

    if (!h.ok) {
      return {
        ok: false,
        modelId,
        providerUsed,
        latencyMs: Date.now() - started,
        outputs: {},
        ...(admission.warning || admission.forcedCpuReason
          ? { warning: admission.forcedCpuReason ?? admission.warning }
          : {}),
        code: typeof h.code === 'string' ? h.code : 'INFER_FAILED',
        error: typeof h.error === 'string' ? h.error : 'Unknown ORT worker error',
      };
    }

    const outputs: Record<string, OrtTensorOutput> = {};
    const outSpecs = Array.isArray(h.outputs)
      ? (h.outputs as Array<{ name?: unknown; dtype?: unknown; shape?: unknown; byteOffset?: unknown; byteLength?: unknown }>)
      : [];
    for (const os of outSpecs) {
      const outName = typeof os?.name === 'string' ? os.name : '';
      if (!outName || outputs[outName] !== undefined) {
        return {
          ok: false,
          modelId,
          providerUsed,
          latencyMs: Date.now() - started,
          outputs: {},
          code: 'INVALID_OUTPUT_FRAME',
          error: `Invalid or duplicate output tensor name "${outName || 'unknown'}"`,
        };
      }
      // V2-P2-02: Require explicit valid dtype (NEVER default missing dtype to float32!)
      if (
        typeof os.dtype !== 'string' ||
        !VALID_ORT_OUTPUT_DTYPES.has(os.dtype as OrtTensorOutput['dtype'])
      ) {
        return {
          ok: false,
          modelId,
          providerUsed,
          latencyMs: Date.now() - started,
          outputs: {},
          code: 'INVALID_OUTPUT_DTYPE',
          error: `inference_error: output tensor "${outName}" missing or unsupported dtype (${String(os.dtype)})`,
        };
      }
      const dtype = os.dtype as OrtTensorOutput['dtype'];
      // V2-P2-02: Require explicit valid integer shape array (cannot omit shape!)
      if (
        !Array.isArray(os.shape) ||
        !os.shape.every((d) => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0)
      ) {
        return {
          ok: false,
          modelId,
          providerUsed,
          latencyMs: Date.now() - started,
          outputs: {},
          code: 'INVALID_OUTPUT_SHAPE',
          error: `inference_error: output tensor "${outName}" missing or invalid shape (${JSON.stringify(os.shape)})`,
        };
      }
      const shape = (os.shape as number[]).slice();
      const byteOffset = os.byteOffset;
      const byteLength = os.byteLength;
      if (
        typeof byteOffset !== 'number' ||
        typeof byteLength !== 'number' ||
        !Number.isSafeInteger(byteOffset) ||
        !Number.isSafeInteger(byteLength) ||
        byteOffset < 0 ||
        byteLength < 0 ||
        byteOffset + byteLength > res.payload.length
      ) {
        return {
          ok: false,
          modelId,
          providerUsed,
          latencyMs: Date.now() - started,
          outputs: {},
          code: 'INVALID_OUTPUT_FRAME',
          error: `Invalid or truncated output tensor frame for "${outName}"`,
        };
      }
      const elemCount = shape.reduce((a, b) => a * b, 1);
      const expectedBytes = elemCount * ORT_DTYPE_BYTE_WIDTH[dtype];
      if (byteLength !== expectedBytes) {
        return {
          ok: false,
          modelId,
          providerUsed,
          latencyMs: Date.now() - started,
          outputs: {},
          code: 'INVALID_OUTPUT_FRAME',
          error: `inference_error: output tensor "${outName}" byteLength ${byteLength} != expected ${expectedBytes} for dtype=${dtype} shape=[${shape.join(',')}]`,
        };
      }
      outputs[outName] = {
        name: outName,
        dtype,
        shape,
        bytes: Buffer.from(res.payload.subarray(byteOffset, byteOffset + byteLength)),
      };
    }

    const warnings = [admission.forcedCpuReason, admission.warning, typeof h.warning === 'string' ? h.warning : undefined]
      .filter(Boolean)
      .join('; ');

    return {
      ok: true,
      modelId,
      providerUsed,
      latencyMs: Date.now() - started,
      outputs,
      ...(warnings ? { warning: warnings } : {}),
    };
  }

  /** Alias of `unload('shutdown')` (explicit lifecycle name for registry teardown). */
  shutdown(): Promise<void> {
    return this.unload('shutdown');
  }

  async unload(reason = 'manual'): Promise<void> {
    this.clearIdleTimer();
    // P2-04: Clear verified SHA cache on worker unload so reloads re-check modified files.
    this.verifiedSha.clear();
    this.gpuResidentModels.clear();
    // P1-A2: snapshot + clear `pending` FIRST and reject it right away (no waiting for the 20 s timer).
    const stalePending = this.pending;
    this.pending = null;
    const child = this.proc;
    // Immediately invalidate workerEpoch so any late stdout/exit from `child` is dropped!
    if (child || stalePending) this.workerEpoch += 1;
    if (stalePending) {
      clearTimeout(stalePending.timer);
      try {
        stalePending.reject(new Error(`ORT worker unloaded/reloaded (${reason})`));
      } catch {
        // ignore
      }
    }
    if (!child) return;
    this.proc = null;
    this.unloadCount += 1;
    if (stalePending) {
      // A worker busy on an in-flight request cannot read the shutdown frame: kill it right away.
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(encodeBinaryFrame({ op: 'shutdown' }), () => {
          // ignore broken pipe on shutdown
        });
        child.stdin.end();
      }
    } catch {
      // ignore broken pipe on shutdown
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 300).unref();
  }
}
