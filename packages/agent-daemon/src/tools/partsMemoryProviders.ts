import fs from 'node:fs';
import path from 'node:path';
import {
  resolveMemoryEmbeddingApiKey,
  resolveMemoryRerankerApiKey,
  resolvePiHomeDir,
  type MemoryEmbeddingProvider,
  type MemoryRerankerProvider,
  type PartsMemoryConfig,
} from './toolsConfig.js';
export interface ProviderRuntimeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  modelsCacheDir?: string;
}
export interface EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider;
  detectedDim: number | null;
  lastError: string | null;
  activeDevice?: string;
  activeDtype?: string;
  fallbackWarning?: string | null;
  embed(texts: string[], kind: 'query' | 'doc'): Promise<number[][] | null>;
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
  rerank(
    query: string,
    documents: string[],
    topN?: number,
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
  detail?: string;
  fallbackWarning?: string;
  error?: string;
}
const DEFAULT_TIMEOUT_MS = 15_000;
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const TRANSFORMERS_MODULE = '@huggingface/transformers';
const TRANSFORMERS_INSTALL_HINT =
  '未安装 @huggingface/transformers，无法启用本地 ONNX 模型。请执行: pnpm --filter @eda-pi/agent-daemon add @huggingface/transformers 后重启守护进程。';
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
export function computeEmbeddingSpaceId(
  cfg: PartsMemoryConfig['embedding'],
  detectedDim?: number | null,
): string {
  const dim = detectedDim && detectedDim > 0 ? detectedDim : (cfg.dimensions ?? 256);
  return `${cfg.provider}:${cfg.modelId}:${dim}:${cfg.quantization}`;
}
async function loadTransformers(): Promise<Record<string, any>> {
  try {
    const modName = TRANSFORMERS_MODULE;
    const mod = (await import(modName)) as Record<string, any>;
    return mod;
  } catch (err) {
    throw new Error(`${TRANSFORMERS_INSTALL_HINT} (${formatError(err)})`);
  }
}
function applyTransformersEnv(
  mod: Record<string, any>,
  hfEndpoint: string | undefined,
  modelsCacheDir: string | undefined,
): string {
  const cacheDir = modelsCacheDir ?? path.join(resolvePiHomeDir(), 'models-cache');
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
function resolveLocalOnnxLoadOptions(
  cacheDir: string,
  modelId: string,
  role: 'embedding' | 'reranker',
  requestedDevice: string = 'cpu',
  forceCpu = false,
): {
  dtype: string;
  device: string;
  local_files_only?: boolean;
  config?: Record<string, unknown>;
} {
  const modelDir = path.join(cacheDir, ...modelId.split('/'));
  const onnxDir = path.join(modelDir, 'onnx');
  const normReq = forceCpu ? 'cpu' : String(requestedDevice || 'cpu').toLowerCase();
  const wantsGpu =
    normReq === 'webgpu' || normReq === 'dml' || normReq === 'cuda' || normReq === 'coreml';
  // GPU 加速优先选择 fp16 / fp32 权重；若仅缓存了 q4 权重，WebGPU 仍可直接用 MatMulNBits WGSL Shader 加速（实测快 5x）
  const candidates: Array<{ file: string; dtype: string; isFloat?: boolean }> = wantsGpu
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
  let matchedDtype: string | null = null;
  let matchedIsFloat = false;
  for (const c of candidates) {
    if (fs.existsSync(path.join(onnxDir, c.file))) {
      matchedDtype = c.dtype;
      matchedIsFloat = Boolean(c.isFloat);
      break;
    }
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
  const out: {
    dtype: string;
    device: string;
    local_files_only?: boolean;
    config?: Record<string, unknown>;
  } = matchedDtype
    ? { dtype: matchedDtype, device: effectiveDevice, local_files_only: true }
    : { dtype: wantsGpu ? 'fp16' : role === 'embedding' ? 'q4' : 'q8', device: effectiveDevice };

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
  return out;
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
  private async request(body: Record<string, unknown>): Promise<Response> {
    const fetchImpl = this.opts.fetchImpl ?? fetch;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    const apiKey = resolveMemoryEmbeddingApiKey(this.cfg);
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return await fetchImpl(resolveApiEndpoint(this.cfg.baseUrl, '/embeddings') as string, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  }
  async embed(texts: string[], kind: 'query' | 'doc'): Promise<number[][] | null> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const endpoint = resolveApiEndpoint(this.cfg.baseUrl, '/embeddings');
    if (!endpoint) {
      this.lastError = 'embedding.baseUrl 未配置';
      return null;
    }
    const prefix = (kind === 'query' ? this.cfg.queryPrefix : this.cfg.docPrefix) ?? '';
    const inputs = texts.map((t) => `${prefix}${t}`);
    try {
      let res = await this.request(this.buildBody(inputs, true));
      if (!res.ok && this.cfg.dimensions) {
        // Some OpenAI-compatible servers reject the `dimensions` field.
        res = await this.request(this.buildBody(inputs, false));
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
class LocalOnnxEmbeddingDriver implements EmbeddingDriver {
  readonly provider: MemoryEmbeddingProvider = 'local-onnx';
  detectedDim: number | null = null;
  lastError: string | null = null;
  activeDevice: string = 'cpu';
  activeDtype: string = '';
  fallbackWarning: string | null = null;
  private forceCpuFallback = false;
  private pipe: Promise<any> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly cfg: PartsMemoryConfig['embedding'],
    private readonly opts: ProviderRuntimeOptions,
  ) {}
  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.pipe = null;
    }, IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }
  private async load(): Promise<any> {
    if (!this.pipe) {
      this.pipe = (async () => {
        const mod = await loadTransformers();
        const cacheDir = applyTransformersEnv(mod, this.cfg.hfEndpoint, this.opts.modelsCacheDir);
        const requested = String(this.cfg.device ?? 'cpu').toLowerCase();
        const loadOpts = resolveLocalOnnxLoadOptions(
          cacheDir,
          this.cfg.modelId,
          'embedding',
          requested,
          this.forceCpuFallback,
        );
        try {
          const p = await mod.pipeline('feature-extraction', this.cfg.modelId, loadOpts);
          this.activeDevice = loadOpts.device;
          this.activeDtype = loadOpts.dtype;
          return p;
        } catch (gpuErr) {
          if (loadOpts.device !== 'cpu') {
            // auto 模式在 Windows 上 WebGPU 失败时先尝试 DirectML（仅 float 权重）再回退 CPU
            if (
              requested === 'auto' &&
              loadOpts.device === 'webgpu' &&
              process.platform === 'win32' &&
              (loadOpts.dtype === 'fp16' || loadOpts.dtype === 'fp32')
            ) {
              try {
                const dmlOpts = { ...loadOpts, device: 'dml' };
                const p = await mod.pipeline('feature-extraction', this.cfg.modelId, dmlOpts);
                this.activeDevice = 'dml';
                this.activeDtype = dmlOpts.dtype;
                this.fallbackWarning = `WebGPU 不可用，已切换 DirectML (${dmlOpts.dtype}): ${formatError(gpuErr)}`;
                return p;
              } catch {
                // fall through to CPU
              }
            }
            this.forceCpuFallback = true;
            const warn = `GPU (${loadOpts.device}) 加载失败，已自动回退 CPU: ${formatError(gpuErr)}`;
            this.fallbackWarning = warn;
            this.lastError = warn;
            const cpuOpts = resolveLocalOnnxLoadOptions(cacheDir, this.cfg.modelId, 'embedding', 'cpu', true);
            const p = await mod.pipeline('feature-extraction', this.cfg.modelId, cpuOpts);
            this.activeDevice = 'cpu';
            this.activeDtype = cpuOpts.dtype;
            return p;
          }
          throw gpuErr;
        }
      })();
    }
    return this.pipe;
  }
  async embed(texts: string[], kind: 'query' | 'doc'): Promise<number[][] | null> {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const prefix = (kind === 'query' ? this.cfg.queryPrefix : this.cfg.docPrefix) ?? '';
    const inputs = texts.map((t) => `${prefix}${t}`);
    const runOnce = async (): Promise<number[][] | null> => {
      const pipe = await this.load();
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
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback) {
        this.forceCpuFallback = true;
        this.pipe = null;
        const warn = `GPU (${this.activeDevice}) 推理失败，已自动回退 CPU: ${formatError(err)}`;
        this.fallbackWarning = warn;
        this.lastError = warn;
        try {
          const retryVecs = await runOnce();
          this.touchIdle();
          return retryVecs;
        } catch (cpuErr) {
          this.pipe = null;
          this.lastError = `本地 Embedding 失败: ${formatError(cpuErr)}`;
          return null;
        }
      }
      this.lastError = `本地 Embedding 失败: ${formatError(err)}`;
      this.pipe = null;
      return null;
    }
  }
  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.pipe = null;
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
  async rerank(query: string, documents: string[], topN?: number): Promise<RerankScore[] | null> {
    if (!Array.isArray(documents) || documents.length === 0) return [];
    const endpoint = resolveApiEndpoint(this.cfg.baseUrl, '/rerank');
    if (!endpoint) {
      this.lastError = 'reranker.baseUrl 未配置';
      return null;
    }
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
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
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
    }
  }
  dispose(): void {
    // stateless
  }
}
class LocalOnnxRerankerDriver implements RerankerDriver {
  readonly provider: MemoryRerankerProvider = 'local-onnx';
  lastError: string | null = null;
  activeDevice: string = 'cpu';
  activeDtype: string = '';
  fallbackWarning: string | null = null;
  private forceCpuFallback = false;
  private bundle: Promise<{ tokenizer: any; model: any }> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  constructor(
    private readonly cfg: PartsMemoryConfig['reranker'],
    private readonly opts: ProviderRuntimeOptions,
  ) {}
  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.bundle = null;
    }, IDLE_UNLOAD_MS);
    this.idleTimer.unref?.();
  }
  private async load(): Promise<{ tokenizer: any; model: any }> {
    if (!this.bundle) {
      this.bundle = (async () => {
        const mod = await loadTransformers();
        const cacheDir = applyTransformersEnv(mod, this.cfg.hfEndpoint, this.opts.modelsCacheDir);
        const loadOpts = resolveLocalOnnxLoadOptions(
          cacheDir,
          this.cfg.modelId,
          'reranker',
          this.cfg.device ?? 'cpu',
          this.forceCpuFallback,
        );
        const tokenizer = await mod.AutoTokenizer.from_pretrained(this.cfg.modelId, {
          local_files_only: loadOpts.local_files_only,
        });
        try {
          const model = await mod.AutoModelForSequenceClassification.from_pretrained(
            this.cfg.modelId,
            loadOpts,
          );
          this.activeDevice = loadOpts.device;
          this.activeDtype = loadOpts.dtype;
          return { tokenizer, model };
        } catch (gpuErr) {
          if (loadOpts.device !== 'cpu') {
            this.forceCpuFallback = true;
            const warn = `Reranker GPU (${loadOpts.device}) 加载失败，已自动回退 CPU: ${formatError(gpuErr)}`;
            this.fallbackWarning = warn;
            this.lastError = warn;
            const cpuOpts = resolveLocalOnnxLoadOptions(cacheDir, this.cfg.modelId, 'reranker', 'cpu', true);
            const model = await mod.AutoModelForSequenceClassification.from_pretrained(
              this.cfg.modelId,
              cpuOpts,
            );
            this.activeDevice = 'cpu';
            this.activeDtype = cpuOpts.dtype;
            return { tokenizer, model };
          }
          throw gpuErr;
        }
      })();
    }
    return this.bundle;
  }
  async rerank(query: string, documents: string[], topN?: number): Promise<RerankScore[] | null> {
    if (!Array.isArray(documents) || documents.length === 0) return [];
    const runOnce = async (): Promise<RerankScore[] | null> => {
      const { tokenizer, model } = await this.load();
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
      if (this.activeDevice !== 'cpu' && !this.forceCpuFallback) {
        this.forceCpuFallback = true;
        this.bundle = null;
        const warn = `Reranker GPU (${this.activeDevice}) 推理失败，已自动回退 CPU: ${formatError(err)}`;
        this.fallbackWarning = warn;
        this.lastError = warn;
        try {
          const retryScores = await runOnce();
          this.touchIdle();
          return retryScores;
        } catch (cpuErr) {
          this.bundle = null;
          this.lastError = `本地 Reranker 失败: ${formatError(cpuErr)}`;
          return null;
        }
      }
      this.lastError = `本地 Reranker 失败: ${formatError(err)}`;
      this.bundle = null;
      return null;
    }
  }
  dispose(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.bundle = null;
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
      ...(detail ? { detail } : {}),
      ...(fallbackWarning ? { fallbackWarning } : {}),
    };
  } catch (err) {
    return { ok: false, latencyMs: Date.now() - started, error: formatError(err) };
  } finally {
    driver.dispose();
  }
}