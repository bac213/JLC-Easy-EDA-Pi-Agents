import fs from 'node:fs';
import path from 'node:path';
import {
  hasCachedOnnxModel,
  resolveBundledRagModelsDir,
  resolveMemoryEmbeddingApiKey,
  resolveMemoryRerankerApiKey,
  resolvePiHomeDir,
  type MemoryEmbeddingProvider,
  type MemoryRerankerProvider,
  type PartsMemoryConfig,
} from './toolsConfig.js';
/** P1-B5: GPU 显存探针结果（MiB）。null 表示无法探测（无 NVIDIA 设备 / nvidia-smi 缺失），此时放行。 */
export interface GpuMemorySnapshot {
  usedMiB: number;
  totalMiB?: number;
}
export type GpuMemoryProbe = () => Promise<GpuMemorySnapshot | null> | GpuMemorySnapshot | null;
export interface ProviderRuntimeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  modelsCacheDir?: string;
  /** 测试注入：替换 `@huggingface/transformers` 动态加载。 */
  transformersLoader?: () => Promise<Record<string, any>>;
  /** P1-B5: 显存 admission 探针（默认 nvidia-smi，3s TTL 缓存）。 */
  gpuMemoryProbe?: GpuMemoryProbe;
  /** P1-B5: 告警线 MiB（默认 12288 = 12 GB；env EDA_RAG_VRAM_WARN_MB）。 */
  vramWarnMiB?: number;
  /** P1-B5: 硬限 MiB（默认 13824 = 13.5 GB；env EDA_RAG_VRAM_HARD_MB）。 */
  vramHardMiB?: number;
  /** P1-B5: 空闲卸载毫秒（默认 90_000；env EDA_RAG_IDLE_UNLOAD_MS）。 */
  idleUnloadMs?: number;
  /** P1-B1/B3: 每个 Local ONNX driver 的最大排队深度（含执行中，默认 4；env EDA_RAG_MAX_QUEUE_DEPTH）。 */
  maxQueueDepth?: number;
}
/** P1-B1: 调用级可选项；`signal` 用于超时取消（完全向后兼容，可省略）。 */
export interface DriverCallOptions {
  signal?: AbortSignal;
}
export interface EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider;
  detectedDim: number | null;
  lastError: string | null;
  activeDevice?: string;
  activeDtype?: string;
  fallbackWarning?: string | null;
  /** P1-B4: 用户请求的 device（原值，如 auto/dml/webgpu/cpu）。 */
  requestedDevice?: string;
  /** P1-B4: 实际 ORT Execution Provider 名称（若未经核实则为按 device 推断的名称，需配合 providerVerified 判断）。 */
  activeProvider?: string;
  /** P1-B4: 仅当从 session/backend 元数据确凿读到 EP，或明确是 CPU 时为 true。 */
  providerVerified?: boolean;
  cpuFallbackReason?: string | null;
  dtypeFallbackWarning?: string | null;
  /** P1-B1/B5: 最近一次因背压/超时/显存 admission 导致降级的原因。 */
  lastDegradedReason?: string | null;
  embed(texts: string[], kind: 'query' | 'doc', callOpts?: DriverCallOptions): Promise<number[][] | null>;
  dispose(): void;
}
export interface RerankScore {
  index: number;
  score: number;
}
export interface RerankerDriver {
  readonly provider: MemoryRerankerProvider;
  lastError: string | null;
  activeDevice?: string;
  activeDtype?: string;
  fallbackWarning?: string | null;
  requestedDevice?: string;
  activeProvider?: string;
  providerVerified?: boolean;
  cpuFallbackReason?: string | null;
  dtypeFallbackWarning?: string | null;
  lastDegradedReason?: string | null;
  rerank(
    query: string,
    documents: string[],
    topN?: number,
    callOpts?: DriverCallOptions,
  ): Promise<RerankScore[] | null>;
  dispose(): void;
}
export interface ProviderTestResult {
  ok: boolean;
  latencyMs: number;
  detectedDim?: number;
  device?: string;
  dtype?: string;
  requestedDevice?: string;
  activeProvider?: string;
  providerVerified?: boolean;
  cpuFallbackReason?: string;
  dtypeFallbackWarning?: string;
  detail?: string;
  fallbackWarning?: string;
  error?: string;
}
const DEFAULT_TIMEOUT_MS = 15_000;
/** P1-B5: 默认空闲卸载 90s（原 5 分钟），可由 EDA_RAG_IDLE_UNLOAD_MS / opts.idleUnloadMs 覆盖。 */
export const DEFAULT_IDLE_UNLOAD_MS = 90_000;
/** P1-B1: 每个 Local ONNX driver 最大排队深度（含执行中），超限快速降级。 */
export const DEFAULT_MAX_QUEUE_DEPTH = 4;
const DEFAULT_VRAM_WARN_MIB = 12 * 1024;
const DEFAULT_VRAM_HARD_MIB = Math.round(13.5 * 1024);
const VRAM_PROBE_TTL_MS = 3_000;
const TRANSFORMERS_MODULE = '@huggingface/transformers';
const TRANSFORMERS_INSTALL_HINT =
  '未安装 @huggingface/transformers，无法启用本地 ONNX 模型。请执行: bun add --cwd packages/agent-daemon @huggingface/transformers 后重启守护进程。';
function createTimeoutSignal(
  timeoutMs: number,
  signal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => {
    const reason = signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? 'Aborted'));
    controller.abort(reason);
  };
  if (signal) {
    if (signal.aborted) {
      onParentAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, Math.max(1, timeoutMs));
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    },
  };
}
function formatError(err: unknown): string {
  if (err instanceof Error) return err.message || String(err);
  return String(err);
}
function l2Normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (!Number.isFinite(norm) || norm === 0) return vec.slice();
  return vec.map((v) => v / norm);
}
function truncateAndNormalize(vec: number[], dimensions?: number): number[] {
  if (dimensions && dimensions > 0 && vec.length > dimensions) {
    return l2Normalize(vec.slice(0, dimensions));
  }
  return vec;
}
/**
 * Normalize a user supplied base URL into a concrete API endpoint.
 * - keeps an explicit version suffix (`/v1`, `/v4`, ...)
 * - appends `/v1` when the base URL has no path at all
 * - tolerates base URLs that already end with the target suffix
 */
export function resolveApiEndpoint(baseUrl: string | undefined, suffix: string): string | null {
  const raw = (baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  if (raw.endsWith(suffix)) return raw;
  const stripped = raw.replace(/\/(chat\/completions|embeddings|rerank)$/, '');
  if (/\/v\d+(?:beta\d*)?$/i.test(stripped)) return `${stripped}${suffix}`;
  try {
    const parsed = new URL(stripped);
    if (parsed.pathname === '' || parsed.pathname === '/') return `${stripped}/v1${suffix}`;
  } catch {
    // not a full URL, fall through
  }
  return `${stripped}${suffix}`;
}
/** 将配置量化值（fp16/int8，兼容 q4/q8/fp32 等别名）归一化为权重家族。 */
function quantFamily(q: unknown): 'fp16' | 'fp32' | 'int8' | 'q4' | null {
  const v = String(q ?? '').trim().toLowerCase();
  if (v === 'fp16' || v === 'f16' || v === 'float16') return 'fp16';
  if (v === 'fp32' || v === 'f32' || v === 'float32') return 'fp32';
  if (v === 'int8' || v === 'q8' || v === 'uint8' || v === 'i8') return 'int8';
  if (v === 'q4' || v === 'q4f16' || v === 'int4' || v === 'bnb4') return 'q4';
  return null;
}
/**
 * P1-B6: 向量空间中的量化标识 —— local-onnx 以**实际加载的 dtype** 为准。
 * 若实际 dtype 与配置量化同族（如 int8 配置加载了 q8），保持配置值以保证 spaceId 稳定；
 * 否则（如 int8 配置却加载了 q4 / fp16 配置只有 fp32 权重）使用实际 dtype，避免跨空间错配。
 */
export function resolveEmbeddingSpaceQuant(
  cfg: Pick<PartsMemoryConfig['embedding'], 'provider' | 'quantization'>,
  activeDtype?: string | null,
): string {
  const actual = String(activeDtype ?? '').trim().toLowerCase();
  if (cfg.provider !== 'local-onnx' || !actual) return cfg.quantization;
  const cfgFamily = quantFamily(cfg.quantization);
  const actualFamily = quantFamily(actual);
  if (cfgFamily && actualFamily && cfgFamily === actualFamily && actual !== 'q4f16') {
    return cfg.quantization;
  }
  return actual;
}
export function computeEmbeddingSpaceId(
  cfg: PartsMemoryConfig['embedding'],
  detectedDim?: number | null,
  activeDtype?: string | null,
): string {
  const dim = detectedDim && detectedDim > 0 ? detectedDim : (cfg.dimensions ?? 256);
  return `${cfg.provider}:${cfg.modelId}:${dim}:${resolveEmbeddingSpaceQuant(cfg, activeDtype)}`;
}

/* ------------------------------------------------------------------ *
 * P1-B3 / P1-B1: per-driver FIFO mutex + 取消联动超时预算
 * ------------------------------------------------------------------ */
export class QueueSaturatedError extends Error {
  readonly code = 'queue_saturated';
  constructor(depth: number, max: number) {
    super(`queue_saturated: local ONNX 队列已满 (${depth}/${max})，快速降级`);
    this.name = 'QueueSaturatedError';
  }
}
export class BudgetExceededError extends Error {
  readonly code = 'budget_exceeded';
  constructor(label: string, budgetMs: number) {
    super(`${label} exceeded ${budgetMs}ms budget`);
    this.name = 'BudgetExceededError';
  }
}
function abortReason(signal: AbortSignal): Error {
  const r = (signal as { reason?: unknown }).reason;
  if (r instanceof Error) return r;
  const err = new Error(typeof r === 'string' && r ? r : 'aborted');
  err.name = 'AbortError';
  return err;
}
function isAbortLike(err: unknown): boolean {
  if (err instanceof BudgetExceededError) return true;
  const e = err as { name?: string; code?: string } | null;
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR' || e?.code === 'budget_exceeded';
}
/**
 * 严格 FIFO 异步互斥锁：同一时刻至多执行 1 个任务（同一 ORT Session 绝不并发 Run）。
 * - 排队中的任务若在开始前被 abort，则直接移出队列并释放槽位（不执行）；
 * - 执行中的任务无法中断底层 ORT call：调用方 Promise 立即以 abort 原因 reject，槽位待底层结束后释放；
 * - `maxQueueDepth`（含执行中）限制背压：超限立刻抛 QueueSaturatedError，绝不无限堆积。
 */
export class FifoMutex {
  private readonly queue: Array<() => void> = [];
  private active = false;
  private idleWaiters: Array<() => void> = [];
  inFlight = 0;
  maxInFlight = 0;
  skippedAborted = 0;
  rejectedSaturated = 0;
  constructor(readonly maxQueueDepth: number = DEFAULT_MAX_QUEUE_DEPTH) {}
  get depth(): number {
    return this.queue.length + (this.active ? 1 : 0);
  }
  get busy(): boolean {
    return this.depth > 0;
  }
  whenIdle(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }
  private pump(): void {
    const next = this.queue.shift();
    if (next) {
      next();
      return;
    }
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }
  run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) {
        this.skippedAborted += 1;
        reject(abortReason(signal));
        return;
      }
      if (this.depth >= Math.max(1, this.maxQueueDepth)) {
        this.rejectedSaturated += 1;
        reject(new QueueSaturatedError(this.depth, this.maxQueueDepth));
        return;
      }
      let settled = false;
      let onAbort: (() => void) | null = null;
      const detach = (): void => {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        onAbort = null;
      };
      const start = (): void => {
        this.active = true;
        this.inFlight += 1;
        this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
        let p: Promise<T>;
        try {
          p = Promise.resolve(fn());
        } catch (err) {
          p = Promise.reject(err);
        }
        p.then(
          (v) => {
            if (settled) return;
            settled = true;
            detach();
            resolve(v);
          },
          (e) => {
            if (settled) return;
            settled = true;
            detach();
            reject(e);
          },
        ).then(() => undefined);
        p.then(
          () => undefined,
          () => undefined,
        ).then(() => {
          this.inFlight -= 1;
          this.active = false;
          this.pump();
        });
      };
      if (signal) {
        onAbort = (): void => {
          if (settled) return;
          settled = true;
          detach();
          const idx = this.queue.indexOf(start);
          if (idx >= 0) {
            this.queue.splice(idx, 1);
            this.skippedAborted += 1;
          }
          reject(abortReason(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (!this.active && this.queue.length === 0) start();
      else this.queue.push(start);
    });
  }
}
/**
 * P1-B1: 带取消联动的软超时。`task` 可为接收 AbortSignal 的工厂（推荐）或已创建的 Promise。
 * 超时时先 `controller.abort(BudgetExceededError)`（排队中的任务立即被跳过），再向调用方 reject。
 */
export async function raceWithBudget<T>(
  task: ((signal: AbortSignal) => Promise<T>) | Promise<T>,
  budgetMs: number,
  label: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onParentAbort: (() => void) | null = null;
  const taskPromise = typeof task === 'function' ? task(controller.signal) : task;
  taskPromise.catch(() => undefined);
  try {
    return await Promise.race([
      taskPromise,
      new Promise<never>((_, reject) => {
        const fire = (err: Error): void => {
          controller.abort(err);
          reject(err);
        };
        timer = setTimeout(() => fire(new BudgetExceededError(label, budgetMs)), budgetMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        if (parentSignal) {
          if (parentSignal.aborted) {
            fire(abortReason(parentSignal));
            return;
          }
          onParentAbort = (): void => fire(abortReason(parentSignal));
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onParentAbort) parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

/* ------------------------------------------------------------------ *
 * P1-B5: GPU 显存 admission（nvidia-smi，3s TTL 缓存）
 * ------------------------------------------------------------------ */
let defaultProbeCache: { at: number; value: GpuMemorySnapshot | null } | null = null;
async function defaultNvidiaSmiProbe(): Promise<GpuMemorySnapshot | null> {
  const now = Date.now();
  if (defaultProbeCache && now - defaultProbeCache.at < VRAM_PROBE_TTL_MS) return defaultProbeCache.value;
  let value: GpuMemorySnapshot | null = null;
  try {
    const { execFile } = await import('node:child_process');
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        'nvidia-smi',
        ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'],
        { timeout: 1500, windowsHide: true },
        (err, out) => (err ? reject(err) : resolve(String(out))),
      );
    });
    let best: GpuMemorySnapshot | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)$/);
      if (!m) continue;
      const snap = { usedMiB: Number(m[1]), totalMiB: Number(m[2]) };
      if (!best || snap.usedMiB > best.usedMiB) best = snap;
    }
    value = best;
  } catch {
    value = null;
  }
  defaultProbeCache = { at: Date.now(), value };
  return value;
}
/** 仅供测试：清空默认 nvidia-smi 探针缓存。 */
export function resetGpuAdmissionCache(): void {
  defaultProbeCache = null;
}
function envPositiveInt(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}
export function resolveIdleUnloadMs(opts: ProviderRuntimeOptions): number {
  if (typeof opts.idleUnloadMs === 'number' && opts.idleUnloadMs > 0) return Math.floor(opts.idleUnloadMs);
  return envPositiveInt('EDA_RAG_IDLE_UNLOAD_MS') ?? DEFAULT_IDLE_UNLOAD_MS;
}
function resolveMaxQueueDepth(opts: ProviderRuntimeOptions): number {
  if (typeof opts.maxQueueDepth === 'number' && opts.maxQueueDepth >= 1) return Math.floor(opts.maxQueueDepth);
  return envPositiveInt('EDA_RAG_MAX_QUEUE_DEPTH') ?? DEFAULT_MAX_QUEUE_DEPTH;
}
export interface GpuAdmission {
  blocked: boolean;
  warning?: string;
  reason?: string;
  usedMiB?: number;
}
class GpuAdmissionError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'GpuAdmissionError';
  }
}
function isGpuDevice(device: string): boolean {
  return device === 'webgpu' || device === 'dml' || device === 'cuda';
}
/** P1-B5: 超硬限 → blocked（调用方降级 CPU 并记录 cpuFallbackReason）；超告警线 → warning。 */
export async function checkGpuAdmission(opts: ProviderRuntimeOptions): Promise<GpuAdmission> {
  const warnMiB = opts.vramWarnMiB ?? envPositiveInt('EDA_RAG_VRAM_WARN_MB') ?? DEFAULT_VRAM_WARN_MIB;
  const hardMiB = opts.vramHardMiB ?? envPositiveInt('EDA_RAG_VRAM_HARD_MB') ?? DEFAULT_VRAM_HARD_MIB;
  let snap: GpuMemorySnapshot | null = null;
  try {
    snap = await (opts.gpuMemoryProbe ?? defaultNvidiaSmiProbe)();
  } catch {
    snap = null;
  }
  if (!snap || !Number.isFinite(snap.usedMiB)) return { blocked: false };
  const used = snap.usedMiB;
  if (used >= hardMiB) {
    return {
      blocked: true,
      usedMiB: used,
      reason: `vram_admission: GPU 显存已用 ${Math.round(used)} MiB ≥ 硬限 ${hardMiB} MiB，RAG 降级 CPU`,
    };
  }
  if (used >= warnMiB) {
    return {
      blocked: false,
      usedMiB: used,
      warning: `vram_warning: GPU 显存已用 ${Math.round(used)} MiB ≥ 告警线 ${warnMiB} MiB`,
    };
  }
  return { blocked: false, usedMiB: used };
}
function looksLikeGpuOom(err: unknown): boolean {
  return /out of memory|\bOOM\b|E_OUTOFMEMORY|DXGI_ERROR_DEVICE_(REMOVED|HUNG|RESET)|device (is )?lost|failed to allocate|memory allocation|allocation failed|cudaErrorMemoryAllocation/i.test(
    formatError(err),
  );
}
function classifyGpuFailure(err: unknown, device: string): string {
  if (err instanceof GpuAdmissionError) return err.reason;
  if (looksLikeGpuOom(err)) return `gpu_oom: GPU (${device}) 显存不足/设备丢失: ${formatError(err)}`;
  return `gpu_error: GPU (${device}) 失败: ${formatError(err)}`;
}

/* ------------------------------------------------------------------ *
 * P1-B5: 显式 Session release
 * ------------------------------------------------------------------ */
/**
 * 尽力显式释放 transformers/ORT 句柄：优先 `model.dispose()`（内部逐 session.release），
 * 其次 `pipe.dispose()`，最后遍历 `model.sessions` 逐个 `session.release()`；所有异常均吞掉。
 */
export function releaseOnnxHandles(root: any): Promise<void> {
  const pending: Array<Promise<unknown>> = [];
  const attempt = (fn: () => unknown): boolean => {
    try {
      const r = fn();
      if (r && typeof (r as Promise<unknown>).then === 'function') {
        pending.push((r as Promise<unknown>).then(undefined, () => undefined));
      }
      return true;
    } catch {
      return false;
    }
  };
  try {
    const model = root?.model;
    let released = false;
    if (typeof model?.dispose === 'function') released = attempt(() => model.dispose());
    if (!released && typeof root?.dispose === 'function') released = attempt(() => root.dispose());
    if (!released) {
      const sessions = model?.sessions;
      const values: any[] = sessions && typeof sessions === 'object' ? Object.values(sessions) : [];
      for (const s of values) {
        if (typeof s?.release === 'function') attempt(() => s.release());
      }
    }
  } catch {
    // best-effort
  }
  return Promise.all(pending).then(() => undefined);
}

/* ------------------------------------------------------------------ *
 * P1-B4: 诚实的 Provider 探测
 * ------------------------------------------------------------------ */
const DEVICE_TO_EP: Record<string, string> = {
  cpu: 'CPUExecutionProvider',
  dml: 'DmlExecutionProvider',
  webgpu: 'WebGpuExecutionProvider',
  cuda: 'CUDAExecutionProvider',
  coreml: 'CoreMLExecutionProvider',
};
function epToDevice(ep: string): string {
  const v = ep.toLowerCase();
  if (v.includes('dml')) return 'dml';
  if (v.includes('webgpu')) return 'webgpu';
  if (v.includes('cuda') || v.includes('tensorrt')) return 'cuda';
  if (v.includes('coreml')) return 'coreml';
  if (v.includes('cpu')) return 'cpu';
  return v;
}
export interface ProviderInspection {
  device: string;
  provider: string;
  verified: boolean;
}
/**
 * 从已加载 pipeline/bundle 的 session 元数据读取实际 EP。
 * - session 暴露 `executionProviders`（数组/函数）→ 确凿核实（verified=true）；
 * - 否则仅能读到 transformers 记录的 `session.config.device`（请求给 ORT 的 device，ORT 可能静默回退）：
 *   仅 CPU 视为已证实，其余 verified=false。
 */
export function inspectActiveProvider(root: any, selectedDevice: string): ProviderInspection {
  const sessions: any[] = (() => {
    const s = root?.model?.sessions;
    return s && typeof s === 'object' ? Object.values(s) : [];
  })();
  for (const s of sessions) {
    let eps: unknown = s?.executionProviders ?? s?.handler?.executionProviders ?? s?.getExecutionProviders;
    try {
      if (typeof eps === 'function') eps = (eps as () => unknown).call(s);
    } catch {
      eps = null;
    }
    if (Array.isArray(eps) && eps.length > 0) {
      const first = eps[0] as unknown;
      const name = typeof first === 'string' ? first : String((first as { name?: unknown })?.name ?? '');
      if (name) return { device: epToDevice(name), provider: name, verified: true };
    }
  }
  const cfgDevice = typeof sessions[0]?.config?.device === 'string' ? String(sessions[0].config.device) : '';
  const device = (cfgDevice || selectedDevice || 'cpu').toLowerCase();
  return {
    device,
    provider: DEVICE_TO_EP[device] ?? device,
    verified: device === 'cpu',
  };
}
async function loadTransformers(opts?: ProviderRuntimeOptions): Promise<Record<string, any>> {
  if (opts?.transformersLoader) return await opts.transformersLoader();
  try {
    const modName = TRANSFORMERS_MODULE;
    const mod = (await import(modName)) as Record<string, any>;
    return mod;
  } catch (err) {
    throw new Error(`${TRANSFORMERS_INSTALL_HINT} (${formatError(err)})`);
  }
}
export function resolveEffectiveModelsCacheDir(
  modelId: string,
  explicitModelsCacheDir?: string,
): string {
  if (explicitModelsCacheDir) return explicitModelsCacheDir;
  const userCacheDir = path.join(resolvePiHomeDir(), 'models-cache');
  if (hasCachedOnnxModel(userCacheDir, modelId)) return userCacheDir;
  const bundledDir = resolveBundledRagModelsDir();
  if (bundledDir && hasCachedOnnxModel(bundledDir, modelId)) return bundledDir;
  return userCacheDir;
}
function applyTransformersEnv(
  mod: Record<string, any>,
  hfEndpoint: string | undefined,
  modelsCacheDir: string | undefined,
  modelId?: string,
): string {
  const cacheDir = modelId
    ? resolveEffectiveModelsCacheDir(modelId, modelsCacheDir)
    : (modelsCacheDir ?? path.join(resolvePiHomeDir(), 'models-cache'));
  const env = mod?.env;
  if (env) {
    if (hfEndpoint && hfEndpoint.trim()) {
      env.remoteHost = hfEndpoint.trim().replace(/\/+$/, '');
    }
    env.cacheDir = cacheDir;
    env.localModelPath = cacheDir;
    env.allowLocalModels = true;
  }
  return cacheDir;
}
export interface LocalOnnxLoadOptions {
  dtype: string;
  device: string;
  local_files_only?: boolean;
  config?: Record<string, unknown>;
}
export interface LocalOnnxLoadResolution {
  options: LocalOnnxLoadOptions;
  /** P1-B6: 配置量化 → 实际 dtype 的回退告警（目标量化权重缺失时）。 */
  dtypeFallbackWarning?: string;
  requestedQuantization?: string;
}
interface OnnxWeightCandidate {
  file: string;
  dtype: string;
  isFloat?: boolean;
}
const WEIGHT_FP16: OnnxWeightCandidate = { file: 'model_fp16.onnx', dtype: 'fp16', isFloat: true };
const WEIGHT_FP32: OnnxWeightCandidate = { file: 'model.onnx', dtype: 'fp32', isFloat: true };
const WEIGHT_Q4F16: OnnxWeightCandidate = { file: 'model_q4f16.onnx', dtype: 'q4f16' };
const WEIGHT_Q4: OnnxWeightCandidate = { file: 'model_q4.onnx', dtype: 'q4' };
const WEIGHT_Q8: OnnxWeightCandidate = { file: 'model_quantized.onnx', dtype: 'q8' };
const WEIGHT_INT8: OnnxWeightCandidate = { file: 'model_int8.onnx', dtype: 'int8' };
const WEIGHT_UINT8: OnnxWeightCandidate = { file: 'model_uint8.onnx', dtype: 'uint8' };
/** P1-B6: 严格按配置量化排序候选权重；primary 为“目标量化”，其余为带告警的回退。 */
function quantizedCandidates(family: 'fp16' | 'fp32' | 'int8' | 'q4'): {
  primary: OnnxWeightCandidate[];
  fallback: OnnxWeightCandidate[];
} {
  switch (family) {
    case 'fp16':
      return {
        primary: [WEIGHT_FP16],
        fallback: [WEIGHT_FP32, WEIGHT_Q4F16, WEIGHT_Q4, WEIGHT_Q8, WEIGHT_INT8, WEIGHT_UINT8],
      };
    case 'fp32':
      return {
        primary: [WEIGHT_FP32],
        fallback: [WEIGHT_FP16, WEIGHT_Q4F16, WEIGHT_Q4, WEIGHT_Q8, WEIGHT_INT8, WEIGHT_UINT8],
      };
    case 'int8':
      return {
        primary: [WEIGHT_Q8, WEIGHT_INT8, WEIGHT_UINT8],
        fallback: [WEIGHT_Q4, WEIGHT_Q4F16, WEIGHT_FP16, WEIGHT_FP32],
      };
    case 'q4':
      return {
        primary: [WEIGHT_Q4, WEIGHT_Q4F16],
        fallback: [WEIGHT_Q8, WEIGHT_INT8, WEIGHT_UINT8, WEIGHT_FP16, WEIGHT_FP32],
      };
  }
}
/** 兼容旧调用：仅返回 transformers load options。 */
function resolveLocalOnnxLoadOptions(
  cacheDir: string,
  modelId: string,
  role: 'embedding' | 'reranker',
  requestedDevice: string = 'cpu',
  forceCpu = false,
  quantization?: string,
): LocalOnnxLoadOptions {
  return resolveLocalOnnxLoad(cacheDir, modelId, role, requestedDevice, forceCpu, quantization).options;
}
/**
 * P1-B6: 解析本地 ONNX 加载参数。传入 `quantization`（fp16 | int8，兼容 q4/q8）时
 * 配置严格决定 dtype；目标权重缺失才回退并产出 `dtypeFallbackWarning`。
 */
export function resolveLocalOnnxLoad(
  cacheDir: string,
  modelId: string,
  role: 'embedding' | 'reranker',
  requestedDevice: string = 'cpu',
  forceCpu = false,
  quantization?: string,
): LocalOnnxLoadResolution {
  const modelDir = path.join(cacheDir, ...modelId.split('/'));
  const onnxDir = path.join(modelDir, 'onnx');
  const normReq = forceCpu ? 'cpu' : String(requestedDevice || 'cpu').toLowerCase();
  const wantsGpu =
    normReq === 'webgpu' || normReq === 'dml' || normReq === 'cuda' || normReq === 'coreml';
  // GPU 加速优先选择 fp16 / fp32 权重；若仅缓存了 q4 权重，WebGPU 仍可直接用 MatMulNBits WGSL Shader 加速（实测快 5x）
  const quantFam = quantization ? quantFamily(quantization) : null;
  const quantPlan = quantFam ? quantizedCandidates(quantFam) : null;
  const legacyCandidates: OnnxWeightCandidate[] = wantsGpu
    ? [
        { file: 'model_fp16.onnx', dtype: 'fp16', isFloat: true },
        { file: 'model.onnx', dtype: 'fp32', isFloat: true },
        { file: 'model_q4f16.onnx', dtype: 'q4f16' },
        { file: 'model_q4.onnx', dtype: 'q4' },
        { file: 'model_quantized.onnx', dtype: 'q8' },
        { file: 'model_int8.onnx', dtype: 'int8' },
        { file: 'model_uint8.onnx', dtype: 'uint8' },
      ]
    : [
        { file: 'model_q4.onnx', dtype: 'q4' },
        { file: 'model_q4f16.onnx', dtype: 'q4f16' },
        { file: 'model_quantized.onnx', dtype: 'q8' },
        { file: 'model_int8.onnx', dtype: 'int8' },
        { file: 'model_uint8.onnx', dtype: 'uint8' },
        { file: 'model_fp16.onnx', dtype: 'fp16', isFloat: true },
        { file: 'model.onnx', dtype: 'fp32', isFloat: true },
      ];
  const candidates: OnnxWeightCandidate[] = quantPlan
    ? [...quantPlan.primary, ...quantPlan.fallback]
    : legacyCandidates;
  let matchedDtype: string | null = null;
  let matchedIsFloat = false;
  for (const c of candidates) {
    if (fs.existsSync(path.join(onnxDir, c.file))) {
      matchedDtype = c.dtype;
      matchedIsFloat = Boolean(c.isFloat);
      break;
    }
  }
  let dtypeFallbackWarning: string | undefined;
  if (quantPlan && matchedDtype && !quantPlan.primary.some((c) => c.dtype === matchedDtype)) {
    dtypeFallbackWarning = `配置量化 ${quantization} 的目标权重 (${quantPlan.primary.map((c) => c.file).join(' / ')}) 缺失，已回退本地实际存在的 ${matchedDtype} 权重；向量空间将标记为 ${matchedDtype}`;
  }
  // auto 模式：
  // - Windows Embedding：fp16/fp32 与 q4/q4f16 均优先走 WebGPU（原生 Dawn MatMulNBits 实测比 CPU 快 5x），失败自动降级
  // - Windows Reranker：fp16/fp32 走 DirectML，q8 量化权重保持 CPU（实测 AVX/VNNI 最快）
  // - macOS：fp16/fp32 走 CoreML
  let effectiveDevice = 'cpu';
  if (!forceCpu) {
    if (wantsGpu) {
      effectiveDevice = normReq;
    } else if (normReq === 'auto') {
      if (process.platform === 'win32') {
        const webgpuFriendly =
          matchedIsFloat || matchedDtype === 'q4' || matchedDtype === 'q4f16' || !matchedDtype;
        if (role === 'embedding' && webgpuFriendly) {
          effectiveDevice = 'webgpu';
        } else if (role === 'reranker' && matchedIsFloat) {
          effectiveDevice = 'dml';
        }
      } else if (process.platform === 'darwin' && matchedIsFloat) {
        effectiveDevice = 'coreml';
      }
    }
  }
  const noLocalDtype = quantFam
    ? quantFam === 'int8'
      ? 'q8'
      : quantFam
    : wantsGpu
      ? 'fp16'
      : role === 'embedding'
        ? 'q4'
        : 'q8';
  const out: LocalOnnxLoadOptions = matchedDtype
    ? { dtype: matchedDtype, device: effectiveDevice, local_files_only: true }
    : { dtype: noLocalDtype, device: effectiveDevice };

  const cfgPath = path.join(modelDir, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try {
      const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
      let mutated = false;
      if (role === 'embedding') {
        const hasVisionFile =
          fs.existsSync(onnxDir) &&
          fs.readdirSync(onnxDir).some((f) => f.startsWith('vision_encoder') && f.endsWith('.onnx'));
        const hasAudioFile =
          fs.existsSync(onnxDir) &&
          fs.readdirSync(onnxDir).some((f) => f.startsWith('audio_encoder') && f.endsWith('.onnx'));
        if (rawCfg.vision_config && !hasVisionFile) {
          delete rawCfg.vision_config;
          mutated = true;
        }
        if (rawCfg.audio_config && !hasAudioFile) {
          delete rawCfg.audio_config;
          mutated = true;
        }
      } else if (role === 'reranker' && rawCfg.model_type === 'new') {
        rawCfg.model_type = 'xlm-roberta';
        mutated = true;
      }
      if (mutated) out.config = rawCfg;
    } catch {
      // ignore malformed config.json and let transformers report it
    }
  }
  return {
    options: out,
    ...(dtypeFallbackWarning ? { dtypeFallbackWarning } : {}),
    ...(quantization ? { requestedQuantization: String(quantization) } : {}),
  };
}
/* ------------------------------------------------------------------ *
 * Embedding drivers
 * ------------------------------------------------------------------ */
class DisabledEmbeddingDriver implements EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider = 'disabled';
  detectedDim: number | null = null;
  lastError: string | null = 'embedding provider is disabled';
  async embed(): Promise<number[][] | null> {
    return null;
  }
  dispose(): void {
    // nothing to release
  }
}
class OpenAiCompatibleEmbeddingDriver implements EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider = 'openai-compatible';
  detectedDim: number | null = null;
  lastError: string | null = null;
  constructor(
    private readonly cfg: PartsMemoryConfig['embedding'],
    private readonly opts: ProviderRuntimeOptions,
  ) {}
  private isMistralEndpoint(): boolean {
    return (
      String(this.cfg.apiProvider ?? '').toLowerCase() === 'mistral' ||
      /mistral\.ai/i.test(this.cfg.baseUrl ?? '')
    );
  }
  private buildBody(inputs: string[], withDimensions: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.cfg.modelId,
      input: inputs,
    };
    if (withDimensions && this.cfg.dimensions && this.cfg.dimensions > 0) {
      if (this.isMistralEndpoint()) {
        // Mistral uses `output_dimension` (supported on codestral-embed; mistral-embed is fixed 1024d)
        if (/codestral-embed/i.test(this.cfg.modelId)) {
          body.output_dimension = this.cfg.dimensions;
        }
      } else {
        body.dimensions = this.cfg.dimensions;
      }
    }
    return body;
  }
  private async request(body: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = resolveMemoryEmbeddingApiKey(this.cfg);
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const sig = createTimeoutSignal(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal);
    try {
      return await fetchImpl(resolveApiEndpoint(this.cfg.baseUrl, '/embeddings') as string, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: sig.signal,
      });
    } finally {
      sig.cleanup();
    }
  }
  async embed(texts: string[], kind: 'query' | 'doc', callOpts?: DriverCallOptions): Promise<number[][] | null> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const endpoint = resolveApiEndpoint(this.cfg.baseUrl, '/embeddings');
    if (!endpoint) {
      this.lastError = 'embedding.baseUrl 未配置';
      return null;
    }
    const prefix = (kind === 'query' ? this.cfg.queryPrefix : this.cfg.docPrefix) ?? '';
    const inputs = texts.map((t) => `${prefix}${t}`);
    try {
      let res = await this.request(this.buildBody(inputs, true), callOpts?.signal);
      if (!res.ok && this.cfg.dimensions) {
        // Some OpenAI-compatible servers reject the `dimensions` field.
        res = await this.request(this.buildBody(inputs, false), callOpts?.signal);
      }
      if (!res.ok) {
        this.lastError = `embeddings HTTP ${res.status}`;
        return null;
      }
      const payload = (await res.json()) as { data?: Array<{ embedding?: unknown }> };
      const items = Array.isArray(payload?.data) ? payload.data : null;
      if (!items || items.length !== inputs.length) {
        this.lastError = 'embeddings 返回结构异常（data 数量与输入不一致）';
        return null;
      }
      const vectors: number[][] = [];
      for (const item of items) {
        const raw = item?.embedding;
        if (!Array.isArray(raw)) {
          this.lastError = 'embeddings 返回结构异常（缺少 embedding 数组）';
          return null;
        }
        vectors.push(raw.map((v) => Number(v)));
      }
      this.detectedDim = vectors[0]?.length ?? null;
      this.lastError = null;
      return vectors;
    } catch (err) {
      this.lastError = `embeddings 请求失败: ${formatError(err)}`;
      return null;
    }
  }
  dispose(): void {
    // stateless
  }
}
/**
 * P1-B3/B4/B5 共享运行时基类：per-driver FIFO mutex、诚实 provider 元数据、显存 admission、
 * 可配置空闲卸载与显式 Session release。
 */
abstract class LocalOnnxRuntimeBase {
  lastError: string | null = null;
  activeDevice: string = 'cpu';
  activeDtype: string = '';
  requestedDevice: string;
  activeProvider: string | undefined = undefined;
  providerVerified = false;
  cpuFallbackReason: string | null = null;
  dtypeFallbackWarning: string | null = null;
  fallbackWarning: string | null = null;
  lastDegradedReason: string | null = null;
  readonly mutex: FifoMutex;
  protected forceCpuFallback = false;
  protected admissionForcedCpu = false;
  protected handlePromise: Promise<any> | null = null;
  protected loadedHandle: any = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    protected readonly opts: ProviderRuntimeOptions,
    requestedDevice: string | undefined,
  ) {
    this.requestedDevice = String(requestedDevice ?? 'cpu').toLowerCase();
    this.mutex = new FifoMutex(resolveMaxQueueDepth(opts));
  }

  protected touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // 队列仍有任务（含执行中）时绝不卸载，顺延一个周期。
      if (this.mutex.busy) {
        this.touchIdle();
        return;
      }
      if (this.admissionForcedCpu) {
        // admission 触发的 CPU 降级是临时的：卸载后下一次加载重新评估显存。
        this.forceCpuFallback = false;
        this.admissionForcedCpu = false;
      }
      this.detachAndRelease(false);
    }, resolveIdleUnloadMs(this.opts));
    this.idleTimer.unref?.();
  }

  /**
   * 摘除当前句柄并显式 release（P1-B5，不再纯靠 GC）。
   * deferIfBusy：mutex 非空闲时延迟到空闲后再释放，避免释放正在 Run 的 Session。
   */
  protected detachAndRelease(deferIfBusy = true): void {
    const loaded = this.loadedHandle;
    const pending = this.handlePromise;
    this.loadedHandle = null;
    this.handlePromise = null;
    if (!loaded && !pending) return;
    const doRelease = (): void => {
      if (loaded) void releaseOnnxHandles(loaded);
      else if (pending) {
        pending.then(
          (h) => releaseOnnxHandles(h),
          () => undefined,
        );
      }
    };
    if (deferIfBusy && this.mutex.busy) void this.mutex.whenIdle().then(doRelease);
    else doRelease();
  }

  /** 加载 GPU Session 前的显存 admission；返回 false 表示必须降级 CPU。 */
  protected async admitLoad(device: string): Promise<boolean> {
    if (!isGpuDevice(device)) return true;
    const adm = await checkGpuAdmission(this.opts);
    if (adm.warning) {
      this.fallbackWarning = this.fallbackWarning ? `${this.fallbackWarning}; ${adm.warning}` : adm.warning;
    }
    if (adm.blocked) {
      this.noteAdmissionBlock(adm.reason ?? 'vram_admission');
      return false;
    }
    return true;
  }

  protected noteAdmissionBlock(reason: string): void {
    this.forceCpuFallback = true;
    this.admissionForcedCpu = true;
    this.cpuFallbackReason = reason;
    this.fallbackWarning = reason;
    this.lastDegradedReason = reason;
  }

  /** P1-B4: 记录实际加载结果（EP 仅在确凿核实或明确 CPU 时标记 verified）。 */
  protected recordLoaded(root: any, loadOpts: LocalOnnxLoadOptions, resolution: LocalOnnxLoadResolution): void {
    const insp = inspectActiveProvider(root, loadOpts.device);
    this.activeDevice = insp.device;
    this.activeProvider = insp.provider;
    this.providerVerified = insp.verified;
    this.activeDtype = loadOpts.dtype;
    this.dtypeFallbackWarning = resolution.dtypeFallbackWarning ?? null;
    if (insp.verified && insp.device === 'cpu' && loadOpts.device !== 'cpu' && !this.cpuFallbackReason) {
      this.cpuFallbackReason = `ORT 实际使用 CPU EP（请求 ${loadOpts.device}）`;
    }
  }

  protected noteGpuFailure(err: unknown, device: string): string {
    const reason = classifyGpuFailure(err, device);
    this.cpuFallbackReason = reason;
    this.lastDegradedReason = reason;
    if (err instanceof GpuAdmissionError) this.noteAdmissionBlock(reason);
    else this.forceCpuFallback = true;
    return reason;
  }

  /** 排队/取消/背压导致的降级：返回 null，不抛错。 */
  protected degradeOnQueueError(err: unknown, label: string): null {
    if (err instanceof QueueSaturatedError) {
      this.lastError = err.message;
      this.lastDegradedReason = err.message;
    } else if (isAbortLike(err)) {
      const msg = `${label}已取消: ${formatError(err)}`;
      this.lastError = msg;
      this.lastDegradedReason = msg;
    } else {
      this.lastError = `${label}失败: ${formatError(err)}`;
    }
    return null;
  }

  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.detachAndRelease(true);
  }
}
class LocalOnnxEmbeddingDriver extends LocalOnnxRuntimeBase implements EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider = 'local-onnx';
  detectedDim: number | null = null;
  constructor(
    private readonly cfg: PartsMemoryConfig['embedding'],
    opts: ProviderRuntimeOptions,
  ) {
    super(opts, cfg.device);
  }
  private load(): Promise<any> {
    if (!this.handlePromise) {
      const attempt = (async () => {
        const mod = await loadTransformers(this.opts);
        const cacheDir = applyTransformersEnv(mod, this.cfg.hfEndpoint, this.opts.modelsCacheDir, this.cfg.modelId);
        const requested = this.requestedDevice;
        const resolve = (device: string, force: boolean): LocalOnnxLoadResolution =>
          resolveLocalOnnxLoad(cacheDir, this.cfg.modelId, 'embedding', device, force, this.cfg.quantization);
        let resolution = resolve(requested, this.forceCpuFallback);
        if (!this.forceCpuFallback && !(await this.admitLoad(resolution.options.device))) {
          resolution = resolve('cpu', true);
        }
        const loadOpts = resolution.options;
        try {
          const p = await mod.pipeline('feature-extraction', this.cfg.modelId, loadOpts);
          this.recordLoaded(p, loadOpts, resolution);
          return p;
        } catch (gpuErr) {
          if (loadOpts.device !== 'cpu') {
            // auto 模式在 Windows 上 WebGPU 失败时先尝试 DirectML（仅 float 权重）再回退 CPU
            if (
              requested === 'auto' &&
              loadOpts.device === 'webgpu' &&
              process.platform === 'win32' &&
              (loadOpts.dtype === 'fp16' || loadOpts.dtype === 'fp32') &&
              (await this.admitLoad('dml'))
            ) {
              try {
                const dmlOpts = { ...loadOpts, device: 'dml' };
                const p = await mod.pipeline('feature-extraction', this.cfg.modelId, dmlOpts);
                this.recordLoaded(p, dmlOpts, resolution);
                this.fallbackWarning = `WebGPU 不可用，已切换 DirectML (${dmlOpts.dtype}): ${formatError(gpuErr)}`;
                return p;
              } catch {
                // fall through to CPU
              }
            }
            const reason = this.noteGpuFailure(gpuErr, loadOpts.device);
            const warn = `GPU (${loadOpts.device}) 加载失败，已自动回退 CPU: ${formatError(gpuErr)}`;
            this.fallbackWarning = warn;
            this.lastError = warn;
            void reason;
            const cpuRes = resolve('cpu', true);
            const p = await mod.pipeline('feature-extraction', this.cfg.modelId, cpuRes.options);
            this.recordLoaded(p, cpuRes.options, cpuRes);
            return p;
          }
          throw gpuErr;
        }
      })();
      this.handlePromise = attempt;
      attempt.then(
        (p) => {
          if (this.handlePromise === attempt) this.loadedHandle = p;
        },
        () => undefined,
      );
    }
    return this.handlePromise;
  }
  async embed(texts: string[], kind: 'query' | 'doc', callOpts?: DriverCallOptions): Promise<number[][] | null> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const prefix = (kind === 'query' ? this.cfg.queryPrefix : this.cfg.docPrefix) ?? '';
    const inputs = texts.map((t) => `${prefix}${t}`);
    const signal = callOpts?.signal;
    try {
      return await this.mutex.run(() => this.embedSerialized(inputs, signal), signal);
    } catch (err) {
      return this.degradeOnQueueError(err, '本地 Embedding ');
    }
  }
  /** 仅在持有 FIFO mutex 时调用：同一 ORT Session 绝不并发 Run。 */
  private async embedSerialized(inputs: string[], signal?: AbortSignal): Promise<number[][] | null> {
    const runOnce = async (): Promise<number[][] | null> => {
      const pipe = await this.load();
      if (signal?.aborted) throw abortReason(signal);
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback && isGpuDevice(this.activeDevice)) {
        const adm = await checkGpuAdmission(this.opts);
        if (adm.blocked) throw new GpuAdmissionError(adm.reason ?? 'vram_admission');
      }
      const output = await pipe(inputs, { pooling: 'mean', normalize: true });
      const dims: number[] = Array.isArray(output?.dims) ? output.dims : [];
      const dim = dims.length > 0 ? Number(dims[dims.length - 1]) : 0;
      const data = output?.data as ArrayLike<number> | undefined;
      if (!dim || !data) {
        this.lastError = '本地 Embedding 模型返回结构异常';
        return null;
      }
      const vectors: number[][] = [];
      for (let i = 0; i < inputs.length; i++) {
        const raw: number[] = [];
        for (let j = 0; j < dim; j++) raw.push(Number(data[i * dim + j]));
        vectors.push(truncateAndNormalize(raw, this.cfg.dimensions));
      }
      this.detectedDim = vectors[0]?.length ?? null;
      return vectors;
    };
    try {
      const vectors = await runOnce();
      if (vectors && !this.forceCpuFallback) this.lastError = null;
      this.touchIdle();
      return vectors;
    } catch (err) {
      if (signal?.aborted) {
        this.touchIdle();
        throw err;
      }
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback) {
        const failedDevice = this.activeDevice;
        this.noteGpuFailure(err, failedDevice);
        this.detachAndRelease(false);
        const warn = `GPU (${failedDevice}) 推理失败，已自动回退 CPU: ${formatError(err)}`;
        this.fallbackWarning = warn;
        this.lastError = warn;
        try {
          const retryVecs = await runOnce();
          this.touchIdle();
          return retryVecs;
        } catch (cpuErr) {
          this.detachAndRelease(false);
          if (signal?.aborted) throw cpuErr;
          this.lastError = `本地 Embedding 失败: ${formatError(cpuErr)}`;
          return null;
        }
      }
      this.lastError = `本地 Embedding 失败: ${formatError(err)}`;
      this.detachAndRelease(false);
      return null;
    }
  }
}
export function createEmbeddingDriver(
  cfg: PartsMemoryConfig['embedding'],
  opts: ProviderRuntimeOptions = {},
): EmbeddingDriver {
  if (cfg.provider === 'openai-compatible') return new OpenAiCompatibleEmbeddingDriver(cfg, opts);
  if (cfg.provider === 'local-onnx') return new LocalOnnxEmbeddingDriver(cfg, opts);
  return new DisabledEmbeddingDriver();
}
/* ------------------------------------------------------------------ *
 * Reranker drivers
 * ------------------------------------------------------------------ */
class DisabledRerankerDriver implements RerankerDriver {
  readonly provider: MemoryRerankerProvider = 'disabled';
  lastError: string | null = 'reranker provider is disabled';
  async rerank(): Promise<RerankScore[] | null> {
    return null;
  }
  dispose(): void {
    // nothing to release
  }
}
function parseRerankPayload(payload: unknown, docCount: number): RerankScore[] | null {
  const rec = payload as Record<string, unknown> | null;
  const list = Array.isArray(rec?.results)
    ? (rec.results as unknown[])
    : Array.isArray(rec?.data)
      ? (rec.data as unknown[])
      : Array.isArray(rec?.rankings)
        ? (rec.rankings as unknown[])
        : null;
  if (!list) return null;
  const out: RerankScore[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const index = Number(entry.index ?? entry.document_index ?? entry.id);
    if (!Number.isFinite(index) || index < 0 || index >= docCount) continue;
    const score = Number(
      entry.relevance_score ?? entry.score ?? entry.relevance ?? entry.logit ?? 0,
    );
    out.push({ index: Math.round(index), score: Number.isFinite(score) ? score : 0 });
  }
  if (out.length === 0) return null;
  out.sort((a, b) => b.score - a.score);
  return out;
}
class RerankApiDriver implements RerankerDriver {
  readonly provider: MemoryRerankerProvider = 'rerank-api';
  lastError: string | null = null;
  constructor(
    private readonly cfg: PartsMemoryConfig['reranker'],
    private readonly opts: ProviderRuntimeOptions,
  ) {}
  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    callOpts?: DriverCallOptions,
  ): Promise<RerankScore[] | null> {
    if (!Array.isArray(documents) || documents.length === 0) return [];
    const endpoint = resolveApiEndpoint(this.cfg.baseUrl, '/rerank');
    if (!endpoint) {
      this.lastError = 'reranker.baseUrl 未配置';
      return null;
    }
    const sig = createTimeoutSignal(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, callOpts?.signal);
    try {
      const fetchImpl = this.opts.fetchImpl ?? fetch;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const apiKey = resolveMemoryRerankerApiKey(this.cfg);
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.cfg.modelId,
          query,
          documents,
          top_n: Math.min(topN ?? documents.length, documents.length),
        }),
        signal: sig.signal,
      });
      if (!res.ok) {
        this.lastError = `rerank HTTP ${res.status}`;
        return null;
      }
      const payload = await res.json();
      const parsed = parseRerankPayload(payload, documents.length);
      if (!parsed) {
        this.lastError = 'rerank 返回结构异常（缺少 results[].index/relevance_score）';
        return null;
      }
      this.lastError = null;
      return parsed;
    } catch (err) {
      this.lastError = `rerank 请求失败: ${formatError(err)}`;
      return null;
    } finally {
      sig.cleanup();
    }
  }
  dispose(): void {
    // stateless
  }
}
class LocalOnnxRerankerDriver extends LocalOnnxRuntimeBase implements RerankerDriver {
  readonly provider: MemoryRerankerProvider = 'local-onnx';
  constructor(
    private readonly cfg: PartsMemoryConfig['reranker'],
    opts: ProviderRuntimeOptions,
  ) {
    super(opts, cfg.device);
  }
  private load(): Promise<{ tokenizer: any; model: any }> {
    if (!this.handlePromise) {
      const attempt = (async () => {
        const mod = await loadTransformers(this.opts);
        const cacheDir = applyTransformersEnv(mod, this.cfg.hfEndpoint, this.opts.modelsCacheDir, this.cfg.modelId);
        const resolve = (device: string, force: boolean): LocalOnnxLoadResolution =>
          resolveLocalOnnxLoad(cacheDir, this.cfg.modelId, 'reranker', device, force);
        let resolution = resolve(this.requestedDevice, this.forceCpuFallback);
        if (!this.forceCpuFallback && !(await this.admitLoad(resolution.options.device))) {
          resolution = resolve('cpu', true);
        }
        const loadOpts = resolution.options;
        const tokenizer = await mod.AutoTokenizer.from_pretrained(this.cfg.modelId, {
          local_files_only: loadOpts.local_files_only,
        });
        try {
          const model = await mod.AutoModelForSequenceClassification.from_pretrained(
            this.cfg.modelId,
            loadOpts,
          );
          const bundle = { tokenizer, model };
          this.recordLoaded(bundle, loadOpts, resolution);
          return bundle;
        } catch (gpuErr) {
          if (loadOpts.device !== 'cpu') {
            this.noteGpuFailure(gpuErr, loadOpts.device);
            const warn = `Reranker GPU (${loadOpts.device}) 加载失败，已自动回退 CPU: ${formatError(gpuErr)}`;
            this.fallbackWarning = warn;
            this.lastError = warn;
            const cpuRes = resolve('cpu', true);
            const model = await mod.AutoModelForSequenceClassification.from_pretrained(
              this.cfg.modelId,
              cpuRes.options,
            );
            const bundle = { tokenizer, model };
            this.recordLoaded(bundle, cpuRes.options, cpuRes);
            return bundle;
          }
          throw gpuErr;
        }
      })();
      this.handlePromise = attempt;
      attempt.then(
        (b) => {
          if (this.handlePromise === attempt) this.loadedHandle = b;
        },
        () => undefined,
      );
    }
    return this.handlePromise as Promise<{ tokenizer: any; model: any }>;
  }
  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    callOpts?: DriverCallOptions,
  ): Promise<RerankScore[] | null> {
    if (!Array.isArray(documents) || documents.length === 0) return [];
    const signal = callOpts?.signal;
    try {
      return await this.mutex.run(() => this.rerankSerialized(query, documents, topN, signal), signal);
    } catch (err) {
      return this.degradeOnQueueError(err, '本地 Reranker ');
    }
  }
  /** 仅在持有 FIFO mutex 时调用：同一 ORT Session 绝不并发 Run。 */
  private async rerankSerialized(
    query: string,
    documents: string[],
    topN: number | undefined,
    signal?: AbortSignal,
  ): Promise<RerankScore[] | null> {
    const runOnce = async (): Promise<RerankScore[] | null> => {
      const { tokenizer, model } = await this.load();
      if (signal?.aborted) throw abortReason(signal);
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback && isGpuDevice(this.activeDevice)) {
        const adm = await checkGpuAdmission(this.opts);
        if (adm.blocked) throw new GpuAdmissionError(adm.reason ?? 'vram_admission');
      }
      const queries = documents.map(() => query);
      const inputs = tokenizer(queries, {
        text_pair: documents,
        padding: true,
        truncation: true,
      });
      const output = await model(inputs);
      const logits = output?.logits;
      const data = logits?.data as ArrayLike<number> | undefined;
      if (!data) {
        this.lastError = '本地 Reranker 返回结构异常';
        return null;
      }
      const dims: number[] = Array.isArray(logits?.dims) ? logits.dims : [];
      const stride = dims.length > 1 && Number(dims[dims.length - 1]) > 0 ? Number(dims[dims.length - 1]) : 1;
      const scores: RerankScore[] = [];
      for (let i = 0; i < documents.length; i++) {
        const idx = i * stride + (stride > 1 ? 1 : 0);
        scores.push({ index: i, score: Number(data[idx] ?? 0) });
      }
      scores.sort((a, b) => b.score - a.score);
      return typeof topN === 'number' && topN > 0 ? scores.slice(0, topN) : scores;
    };
    try {
      const scores = await runOnce();
      if (scores && !this.forceCpuFallback) this.lastError = null;
      this.touchIdle();
      return scores;
    } catch (err) {
      if (signal?.aborted) {
        this.touchIdle();
        throw err;
      }
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback) {
        const failedDevice = this.activeDevice;
        this.noteGpuFailure(err, failedDevice);
        this.detachAndRelease(false);
        const warn = `Reranker GPU (${failedDevice}) 推理失败，已自动回退 CPU: ${formatError(err)}`;
        this.fallbackWarning = warn;
        this.lastError = warn;
        try {
          const retryScores = await runOnce();
          this.touchIdle();
          return retryScores;
        } catch (cpuErr) {
          this.detachAndRelease(false);
          if (signal?.aborted) throw cpuErr;
          this.lastError = `本地 Reranker 失败: ${formatError(cpuErr)}`;
          return null;
        }
      }
      this.lastError = `本地 Reranker 失败: ${formatError(err)}`;
      this.detachAndRelease(false);
      return null;
    }
  }
}
export function createRerankerDriver(
  cfg: PartsMemoryConfig['reranker'],
  opts: ProviderRuntimeOptions = {},
): RerankerDriver {
  if (cfg.provider === 'rerank-api') return new RerankApiDriver(cfg, opts);
  if (cfg.provider === 'local-onnx') return new LocalOnnxRerankerDriver(cfg, opts);
  return new DisabledRerankerDriver();
}
/* ------------------------------------------------------------------ *
 * Connectivity tests
 * ------------------------------------------------------------------ */
export async function testEmbeddingProvider(
  cfg: PartsMemoryConfig['embedding'],
  opts: ProviderRuntimeOptions = {},
): Promise<ProviderTestResult> {
  const started = Date.now();
  const driver = createEmbeddingDriver(cfg, opts);
  try {
    const vectors = await driver.embed(['立创物料记忆库连接测试 100nF 0402'], 'query');
    const latencyMs = Date.now() - started;
    if (!vectors || vectors.length === 0 || !Array.isArray(vectors[0])) {
      return { ok: false, latencyMs, error: driver.lastError ?? '未返回向量' };
    }
    const dev = driver.activeDevice;
    const dtype = driver.activeDtype;
    const fallbackWarning = driver.fallbackWarning ?? undefined;
    const detail = dev ? `${dev}${dtype ? ` (${dtype})` : ''}` : undefined;
    return {
      ok: true,
      latencyMs,
      detectedDim: vectors[0].length,
      ...(dev ? { device: dev } : {}),
      ...(dtype ? { dtype } : {}),
      ...(cfg.provider === 'local-onnx' ? { requestedDevice: cfg.device ?? 'cpu' } : {}),
      ...(driver.activeProvider ? { activeProvider: driver.activeProvider } : {}),
      ...(typeof driver.providerVerified === 'boolean' ? { providerVerified: driver.providerVerified } : {}),
      ...(driver.cpuFallbackReason ? { cpuFallbackReason: driver.cpuFallbackReason } : {}),
      ...(driver.dtypeFallbackWarning ? { dtypeFallbackWarning: driver.dtypeFallbackWarning } : {}),
      ...(detail ? { detail } : {}),
      ...(fallbackWarning ? { fallbackWarning } : {}),
    };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: formatError(err) };
  } finally {
    driver.dispose();
  }
}
export async function testRerankerProvider(
  cfg: PartsMemoryConfig['reranker'],
  opts: ProviderRuntimeOptions = {},
): Promise<ProviderTestResult> {
  const started = Date.now();
  const driver = createRerankerDriver(cfg, opts);
  try {
    const scores = await driver.rerank('3.3V 低压差稳压器', [
      'AMS1117-3.3 SOT-223 低压差线性稳压器',
      '100nF 0402 X7R 贴片电容',
    ]);
    const latencyMs = Date.now() - started;
    if (!scores || scores.length === 0) {
      return { ok: false, latencyMs, error: driver.lastError ?? '未返回重排结果' };
    }
    const dev = driver.activeDevice;
    const dtype = driver.activeDtype;
    const fallbackWarning = driver.fallbackWarning ?? undefined;
    const detail = dev ? `${dev}${dtype ? ` (${dtype})` : ''}` : undefined;
    return {
      ok: true,
      latencyMs,
      ...(dev ? { device: dev } : {}),
      ...(dtype ? { dtype } : {}),
      ...(cfg.provider === 'local-onnx' ? { requestedDevice: cfg.device ?? 'cpu' } : {}),
      ...(driver.activeProvider ? { activeProvider: driver.activeProvider } : {}),
      ...(typeof driver.providerVerified === 'boolean' ? { providerVerified: driver.providerVerified } : {}),
      ...(driver.cpuFallbackReason ? { cpuFallbackReason: driver.cpuFallbackReason } : {}),
      ...(driver.dtypeFallbackWarning ? { dtypeFallbackWarning: driver.dtypeFallbackWarning } : {}),
      ...(detail ? { detail } : {}),
      ...(fallbackWarning ? { fallbackWarning } : {}),
    };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: formatError(err) };
  } finally {
    driver.dispose();
  }
}