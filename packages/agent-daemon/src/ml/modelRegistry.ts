/**
 * Unified neural model registry (`packages/agent-assets/models/manifest.json`).
 *
 * Wraps the persistent ORT binary-frame worker (`OrtWorkerManager` + `scripts/ort_worker.py`) behind a
 * lazy singleton and the packaged `packages/agent-assets/models/manifest.json`:
 *
 *   draft                 -> Draft        (SchLayoutGPS v3.5 52-dim, Apache-2.0 clean-room)
 *   draft_judge           -> Draft-Judge  (SchCriticGNN v4, Apache-2.0 clean-room)
 *   macro                 -> Macro        (BoardFlow-HG v2.5, Apache-2.0 clean-room)
 *   micro_fast            -> Micro v4.2   (Apache-2.0 clean-room, fast tier, K=12, NMS Top-2)
 *   micro_turbo           -> Micro v4.2   (Apache-2.0 clean-room, turbo tier, K=12, NMS Top-4)
 *   micro_judge_balanced  -> Micro-Judge v4 VeriHGN Balanced (Apache-2.0 clean-room)
 *   micro_judge_copper    -> Micro-Judge v4 VeriHGN Copper (Apache-2.0 clean-room)
 *
 * Contract (graceful degradation, never throws): every public call resolves; callers receive
 * `{ ok: false, code, error }` when Python / onnxruntime / the model file is missing, disabled, times out
 * or fails SHA-256 verification, and must fall back to their deterministic path.
 *
 * Python resolution order: `EDA_ORT_PYTHON` -> repo lab venvs (pcb-layout-gen-lab, pcb-gnn-lab,
 * pcb-sch-lab) -> `python`. The first candidate whose worker answers `ping` with a real onnxruntime wins.
 *
 * Execution providers default to CPU only (`EDA_ORT_PROVIDERS=cuda,directml,cpu` opts into GPU with the
 * existing 12 GB warn / 13.5 GB hard VRAM admission guard). CPU mode spawns the worker with
 * `CUDA_VISIBLE_DEVICES=-1`.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearToolsConfigCache,
  readNeuralModelsConfig,
  resolvePiHomeDir,
  sanitizeNeuralConfig,
  type NeuralExecutionDevice,
  type NeuralModelsConfig,
} from '../tools/toolsConfig.js';
import {
  OrtWorkerManager,
  defaultProbeVramUsedBytes,
  sha256File,
  type OrtExecutionProvider,
  type OrtModelFamily,
  type OrtTensorInput,
  type OrtTensorOutput,
} from './ortWorkerManager.js';

export const NEURAL_MODEL_IDS = [
  'draft',
  'draft_judge',
  'macro',
  'micro_fast',
  'micro_turbo',
  'micro_judge_balanced',
  'micro_judge_copper',
] as const;
export type NeuralModelId = (typeof NEURAL_MODEL_IDS)[number];

export type NeuralInputTensor = {
  name: string;
  shape: number[];
  dtype?: OrtTensorInput['dtype'];
  data: OrtTensorInput['data'];
};

export interface NeuralModelManifestEntry {
  id: NeuralModelId;
  roster_name: string;
  family: OrtModelFamily;
  version: string;
  contract?: string;
  edition?: string;
  license_spdx?: string;
  training_lineage?: string;
  research_ref?: string;
  tier?: 'fast' | 'turbo';
  path: string;
  bytes: number;
  sha256: string;
  source?: string;
  inputs?: Record<string, Array<string | number>>;
  outputs?: Record<string, Array<string | number>>;
}

export interface NeuralModelManifest {
  schema: string;
  suite_version?: string;
  edition?: string;
  license_spdx?: string;
  training_lineage?: string;
  permissive_only?: boolean;
  models: NeuralModelManifestEntry[];
}

export type NeuralTensorDtype = OrtTensorOutput['dtype'];

export interface NeuralTensor {
  name: string;
  dtype: NeuralTensorDtype;
  shape: number[];
  data: Float32Array;
}

export interface NeuralInferResult {
  ok: boolean;
  modelId: string;
  latencyMs: number;
  providerUsed: OrtExecutionProvider | 'none';
  outputs: Record<string, NeuralTensor>;
  code?: string;
  error?: string;
  warning?: string;
}

// ORT CPU can propagate [0,2] through the empty distance reduction, feeding
// ten features to BoardFlow's nine-column Gemm. Only retry that exact failure
// when every schematic node is masked. A zero-confidence self edge then
// contributes nothing and stays entirely inside the inference adapter.
export function maskedMacroRetry(inputs:readonly OrtTensorInput[],error:string) {
  if (!/cross_prop\/l[12]_edge\/Gemm/.test(error) ||
      !/Dimension mismatch,\s*W:\s*\{\d+,9\}\s*K:\s*10\s*N:\s*\d+/.test(error)) return;
  const byName=new Map(inputs.map(t=>[t.name,t]));
  const idx=byName.get('sch_edge_index'),attr=byName.get('sch_edge_attr');
  const valid=byName.get('sch_valid'),has=byName.get('has_sch'),v=byName.get('Xv')?.shape[0];
  if (!v || !valid || valid.data.length!==v || !has || has.data.length!==1 || has.data[0]!==0 ||
      !(valid.data instanceof Float32Array) || valid.data.some(x=>x!==0) ||
      idx?.dtype!=='int64' || idx.shape.join(',')!=='2,0' || idx.data.length ||
      attr?.dtype!=='float32' || attr.shape.join(',')!=='0,6' || attr.data.length) return;
  return inputs.map(t=>t===idx?{...t,shape:[2,1],data:new BigInt64Array(2)}:
    t===attr?{...t,shape:[1,6],data:new Float32Array(6)}:t);
}

export type OrtRuntimeBackend = 'builtin-node' | 'python';

export interface NeuralRuntimeStatus {
  enabled: boolean;
  disabledReason?: string;
  manifestPath: string | null;
  modelsDir: string | null;
  pythonCandidates: string[];
  pythonBin: string | null;
  runtimeBackend?: OrtRuntimeBackend | null;
  runtimeReady: boolean | null;
  ortVersion: string | null;
  providers: OrtExecutionProvider[];
  availableProviders?: string[];
  config: {
    enabled: boolean;
    device: NeuralExecutionDevice;
    vramWarnGb: number;
    vramHardLimitGb: number;
    idleUnloadSec: number;
    pythonBin: string | null;
    models: Record<string, boolean>;
  };
  models: Array<{
    id: string;
    roster: string;
    version: string;
    path: string;
    exists: boolean;
    enabled: boolean;
    bytes?: number;
    shaVerified?: boolean | null;
    fileFingerprint?: string | null;
  }>;
  lastInfer?: {
    modelId: string;
    ok: boolean;
    at: number;
    code?: string;
    providerUsed?: OrtExecutionProvider | 'none';
  };
  lastError?: string;
}

export interface NeuralRuntimeTestResult {
  ok: boolean;
  runtimeReady: boolean;
  runtimeBackend?: OrtRuntimeBackend | null;
  ortVersion: string | null;
  pythonBin: string | null;
  requestedProviders: OrtExecutionProvider[];
  availableProviders: string[];
  vramUsedMb: number | null;
  smokeInfer?: {
    modelId: string;
    ok: boolean;
    providerUsed: OrtExecutionProvider | 'none';
    latencyMs: number;
    warning?: string;
    error?: string;
    code?: string;
  };
  hint?: string;
  status: NeuralRuntimeStatus;
}

export interface NeuralModelRegistryOptions {
  /** Explicit manifest.json path (default: auto-discovered `agent-assets/models/manifest.json`). */
  manifestPath?: string;
  /** Explicit python interpreter (skips candidate scan). */
  pythonBin?: string;
  /** Python candidates to try in order (default: env -> configured pythonBin -> lab venvs -> `python`). */
  pythonCandidates?: string[];
  providers?: OrtExecutionProvider[];
  requestTimeoutMs?: number;
  idleUnloadMs?: number;
  vramWarnBytes?: number;
  vramHardLimitBytes?: number;
  /** Optional explicit neural config override (default: `readNeuralModelsConfig(piHome)`). */
  neuralConfig?: NeuralModelsConfig;
  /** Optional pi-home directory override for reading `tools-config.json`. */
  piHome?: string;
  /** Force-disable all neural inference (graceful no-op registry). */
  disabled?: boolean;
  /** Ping timeout for runtime probe (default 15 s: cold numpy + onnxruntime import). */
  probeTimeoutMs?: number;
  /** Cooldown before retrying a failed runtime probe (default 5 s, P2-04). */
  probeFailureRetryMs?: number;
  workerScriptPath?: string;
}

const thisDir = path.dirname(fileURLToPath(import.meta.url));

function uniq(list: Array<string | undefined | null>): string[] {
  const out: string[] = [];
  for (const v of list) {
    const t = v?.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Locate the packaged neural model manifest.
 * - Explicit env overrides (`EDA_NEURAL_MODEL_DIR`, `EDA_PI_HOME`, `PI_CODING_AGENT_DIR`) always win first
 *   (so standalone `release/` launchers and test fixtures bind cleanly to their own `pi-home/models`).
 * - In monorepo source checkouts without explicit env overrides, prefer live `packages/agent-assets/models`
 *   ahead of `release/agent/pi-home/models` (matching `findGnnModelAssets()` in `rustCoreBridge.ts` and
 *   preventing split-brain between new Sense weights and stale release ORT weights).
 */
export function findNeuralModelManifest(explicit?: string): string | null {
  const explicitPiHome = process.env.EDA_PI_HOME?.trim() || process.env.PI_CODING_AGENT_DIR?.trim();
  let fallbackPiHomeModels: string | undefined;
  try {
    const piHome = resolvePiHomeDir();
    if (piHome) fallbackPiHomeModels = path.resolve(piHome, 'models');
  } catch {
    // ignore
  }
  const dirs = uniq([
    process.env.EDA_NEURAL_MODEL_DIR,
    explicitPiHome ? path.resolve(explicitPiHome, 'models') : undefined,
    path.resolve(thisDir, '../../../agent-assets/models'),
    path.resolve(thisDir, '../../../../packages/agent-assets/models'),
    path.resolve(process.cwd(), 'packages/agent-assets/models'),
    path.resolve(thisDir, '../../pi-home/models'),
    path.resolve(thisDir, '../../../pi-home/models'),
    fallbackPiHomeModels,
    path.resolve(process.cwd(), 'release/agent/pi-home/models'),
  ]);
  const files = uniq([explicit, ...dirs.map((d) => path.join(d, 'manifest.json'))]);
  for (const f of files) if (existsSync(f)) return f;
  return null;
}

/**
 * Ordered python interpreter candidates: `EDA_ORT_PYTHON` -> configured `pythonBin` -> lab venvs -> `python`.
 */
export function resolvePythonCandidates(configuredPythonBin?: string): string[] {
  const exe = process.platform === 'win32' ? path.join('Scripts', 'python.exe') : path.join('bin', 'python');
  const roots = uniq([path.resolve(thisDir, '../../../..'), process.cwd(), path.resolve(process.cwd(), '../..')]);
  const venvs: string[] = [];
  for (const root of roots) {
    for (const localVenv of ['.venv-ort', '.venv']) {
      const p = path.join(root, localVenv, exe);
      if (existsSync(p)) venvs.push(p);
    }
    for (const lab of ['pcb-layout-gen-lab', 'pcb-gnn-lab', 'pcb-sch-lab', 'pcb-macro-lab']) {
      const p = path.join(root, 'tools', lab, '.venv', exe);
      if (existsSync(p)) venvs.push(p);
    }
  }
  return uniq([
    process.env.EDA_ORT_PYTHON,
    configuredPythonBin,
    ...venvs,
    process.platform === 'win32' ? 'python' : 'python3',
    'python',
  ]);
}

export function deviceToProviders(device: NeuralExecutionDevice): OrtExecutionProvider[] {
  switch (device) {
    case 'auto':
      return ['cuda', 'directml', 'cpu'];
    case 'cuda':
      return ['cuda', 'cpu'];
    case 'directml':
      return ['directml', 'cpu'];
    case 'cpu':
      return ['cpu'];
  }
}

function parseProviders(raw: string | undefined): OrtExecutionProvider[] | null {
  if (!raw?.trim()) return null;
  const list = raw
    .split(',')
    .map((s) => {
      const norm = s.trim().toLowerCase();
      return norm === 'dml' ? 'directml' : norm;
    })
    .filter((s): s is OrtExecutionProvider => s === 'cuda' || s === 'directml' || s === 'cpu');
  return list.length ? [...new Set(list)] : null;
}

function envDisabled(): string | undefined {
  const v = (process.env.EDA_NEURAL_MODELS ?? '').trim().toLowerCase();
  if (v === '0' || v === 'off' || v === 'false' || v === 'disabled') return 'EDA_NEURAL_MODELS disabled';
  const d = (process.env.EDA_ORT_DISABLE ?? '').trim().toLowerCase();
  if (d === '1' || d === 'true' || d === 'yes') return 'EDA_ORT_DISABLE set';
  const nd = (process.env.EDA_NEURAL_DISABLED ?? '').trim().toLowerCase();
  if (nd === '1' || nd === 'true' || nd === 'yes') return 'EDA_NEURAL_DISABLED set';
  return undefined;
}

const VALID_NEURAL_DTYPES: ReadonlySet<NeuralTensorDtype> = new Set([
  'float32',
  'int64',
  'int32',
  'bool',
]);

const DTYPE_BYTE_WIDTH: Record<NeuralTensorDtype, number> = {
  float32: 4,
  int64: 8,
  int32: 4,
  bool: 1,
};

/**
 * V2-P2-02: Validate raw ONNX output tensor metadata BEFORE any typed-array view creation.
 * Never silently widens/casts non-float32 tensors (e.g. Int32Array) into Float32Array or drops dtype/shape.
 */
export function decodeVerifiedFloat32Output(
  name: string,
  out: Partial<OrtTensorOutput> | undefined | null,
  manifestShapeSpec?: ReadonlyArray<string | number>,
): { ok: true; tensor: NeuralTensor } | { ok: false; error: string } {
  if (!out || typeof out !== 'object') {
    return { ok: false, error: `inference_error: output "${name}" is missing` };
  }
  if (typeof out.dtype !== 'string' || !VALID_NEURAL_DTYPES.has(out.dtype as NeuralTensorDtype)) {
    return {
      ok: false,
      error: `inference_error: output "${name}" missing or invalid dtype (${String(out.dtype)})`,
    };
  }
  const dtype = out.dtype as NeuralTensorDtype;
  if (
    !Array.isArray(out.shape) ||
    !out.shape.every((d) => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0)
  ) {
    return {
      ok: false,
      error: `inference_error: output "${name}" missing or invalid shape (${JSON.stringify(out.shape)})`,
    };
  }
  const shape = out.shape.slice();
  if (manifestShapeSpec) {
    if (shape.length !== manifestShapeSpec.length) {
      return {
        ok: false,
        error: `inference_error: output "${name}" rank mismatch: expected ${manifestShapeSpec.length} (${JSON.stringify(manifestShapeSpec)}), got [${shape.join(', ')}]`,
      };
    }
    for (let i = 0; i < manifestShapeSpec.length; i++) {
      const expectedDim = manifestShapeSpec[i];
      if (typeof expectedDim === 'number' && shape[i] !== expectedDim) {
        return {
          ok: false,
          error: `inference_error: output "${name}" dim[${i}] mismatch: expected ${expectedDim}, got ${shape[i]} (shape=[${shape.join(', ')}])`,
        };
      }
    }
  }
  if (dtype !== 'float32') {
    return {
      ok: false,
      error: `inference_error: output "${name}" has non-float32 dtype "${dtype}" (expected float32; refusing silent cast)`,
    };
  }
  if (!out.bytes || !Buffer.isBuffer(out.bytes)) {
    return { ok: false, error: `inference_error: output "${name}" missing raw byte payload` };
  }
  const elemCount = shape.reduce((a, b) => a * b, 1);
  const expectedBytes = elemCount * DTYPE_BYTE_WIDTH[dtype];
  if (out.bytes.byteLength !== expectedBytes) {
    return {
      ok: false,
      error: `inference_error: output "${name}" byteLength ${out.bytes.byteLength} != expected ${expectedBytes} for shape [${shape.join(', ')}]`,
    };
  }
  const ab = out.bytes.buffer.slice(out.bytes.byteOffset, out.bytes.byteOffset + out.bytes.byteLength) as ArrayBuffer;
  return {
    ok: true,
    tensor: {
      name,
      dtype,
      shape,
      data: new Float32Array(ab),
    },
  };
}

/**
 * Strict validator for tensor objects returned by custom/mock registries (V2-P2-02):
 * rejects missing `dtype`, missing/invalid `shape`, `dtype !== 'float32'`, or non-`Float32Array` buffers (e.g. `Int32Array`).
 */
export function validateNeuralTensorMetadata(
  name: string,
  tensor: { dtype?: unknown; shape?: unknown; data?: unknown } | undefined | null,
): { ok: true } | { ok: false; error: string } {
  if (!tensor || typeof tensor !== 'object') {
    return { ok: false, error: `inference_error: output "${name}" is missing` };
  }
  if (typeof tensor.dtype !== 'string' || tensor.dtype !== 'float32') {
    return {
      ok: false,
      error: `inference_error: output "${name}" missing or non-float32 dtype (${String(tensor.dtype)})`,
    };
  }
  if (
    !Array.isArray(tensor.shape) ||
    tensor.shape.length === 0 ||
    !tensor.shape.every((d) => typeof d === 'number' && Number.isSafeInteger(d) && d >= 0)
  ) {
    return {
      ok: false,
      error: `inference_error: output "${name}" missing or invalid shape (${JSON.stringify(tensor.shape)})`,
    };
  }
  if (!(tensor.data instanceof Float32Array)) {
    const ctorName = (tensor.data as { constructor?: { name?: string } } | null | undefined)?.constructor?.name ?? typeof tensor.data;
    return {
      ok: false,
      error: `inference_error: output "${name}" expected Float32Array data, got ${ctorName}`,
    };
  }
  const expectedLen = (tensor.shape as number[]).reduce((a, b) => a * b, 1);
  if (tensor.data.length !== expectedLen) {
    return {
      ok: false,
      error: `inference_error: output "${name}" data length ${tensor.data.length} != shape product ${expectedLen}`,
    };
  }
  return { ok: true };
}

/** Locate the built-in JS/Bun `onnxruntime-node` worker script (zero Python required). */
export function resolveBuiltinNodeWorkerScript(): string | null {
  const candidates = uniq([
    path.resolve(thisDir, '../../scripts/ort_worker.mjs'),
    path.resolve(process.cwd(), 'packages/agent-daemon/scripts/ort_worker.mjs'),
    path.resolve(process.cwd(), 'scripts/ort_worker.mjs'),
  ]);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

interface OrtRuntimeCandidate {
  backend: OrtRuntimeBackend;
  executable: string;
  scriptPath: string;
  label: string;
}

export class NeuralModelRegistry {
  readonly manifestPath: string | null;
  readonly modelsDir: string | null;
  readonly providers: OrtExecutionProvider[];
  private readonly entries = new Map<string, NeuralModelManifestEntry>();
  private readonly opts: NeuralModelRegistryOptions;
  private readonly neuralConfig: NeuralModelsConfig;
  private readonly disabledModels: Set<string>;
  private readonly candidates: string[];
  private readonly runtimeCandidates: OrtRuntimeCandidate[];
  private disabledReason: string | undefined;
  private manager: OrtWorkerManager | null = null;
  private activePython: string | null = null;
  private activeBackend: OrtRuntimeBackend | null = null;
  private ortVersion: string | null = null;
  private availableProviders: string[] | undefined;
  private runtimeProbe: Promise<boolean> | null = null;
  private runtimeProbeFailedAt: number | null = null;
  private runtimeReady: boolean | null = null;
  private lastError: string | undefined;
  private lastInfer: NeuralRuntimeStatus['lastInfer'] | undefined;
  private readonly liveChildren = new Set<ChildProcessWithoutNullStreams>();
  /** P2-04: SHA-256 verification cache keyed by file fingerprint + expected digest, not bare model id. */
  private readonly shaOk = new Map<string, { fingerprint: string; expectedSha256: string; ok: boolean; actual?: string }>();

  constructor(opts: NeuralModelRegistryOptions = {}) {
    this.opts = opts;
    // P1-A2: every live instance is tracked so the process `exit` hook can kill ALL of their workers
    // (including a superseded instance that is still inside `await prev.shutdown()`).
    activeRegistries.add(this);
    this.neuralConfig = opts.neuralConfig
      ? sanitizeNeuralConfig(opts.neuralConfig)
      : readNeuralModelsConfig(opts.piHome);
    this.disabledModels = new Set<string>(
      Object.entries(this.neuralConfig.models)
        .filter(([, enabled]) => enabled === false)
        .map(([id]) => id),
    );
    this.manifestPath = findNeuralModelManifest(opts.manifestPath);
    this.modelsDir = this.manifestPath ? path.dirname(this.manifestPath) : null;
    this.providers =
      opts.providers ??
      parseProviders(process.env.EDA_ORT_PROVIDERS) ??
      deviceToProviders(this.neuralConfig.device);
    this.candidates = opts.pythonBin
      ? [opts.pythonBin]
      : (opts.pythonCandidates ?? resolvePythonCandidates(this.neuralConfig.pythonBin));
    this.runtimeCandidates = this.buildRuntimeCandidates();
    this.disabledReason =
      opts.disabled === true
        ? 'disabled by options'
        : (envDisabled() ??
          (opts.disabled === false
            ? undefined
            : !this.neuralConfig.enabled
              ? 'disabled in tools-config.json'
              : undefined));
    if (this.manifestPath) {
      try {
        const parsed = JSON.parse(readFileSync(this.manifestPath, 'utf8')) as NeuralModelManifest;
        for (const m of parsed.models ?? []) {
          if (m && typeof m.id === 'string' && typeof m.path === 'string') this.entries.set(m.id, m);
        }
      } catch (err) {
        this.lastError = `manifest parse failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      this.lastError = 'neural model manifest.json not found';
    }
  }

  getManifestEntry(id: string): NeuralModelManifestEntry | undefined {
    return this.entries.get(id);
  }

  modelPath(id: string): string | null {
    const e = this.entries.get(id);
    return e && this.modelsDir ? path.resolve(this.modelsDir, e.path) : null;
  }

  private modelFileFingerprint(p: string | null): string | null {
    if (!p) return null;
    try {
      const st = statSync(p);
      if (!st.isFile()) return null;
      return `${path.resolve(p)}:${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  /** Verify a model's on-disk SHA-256 against the manifest (cached by file path + mtime + size + expected digest). */
  async verifyModel(id: string): Promise<{ ok: boolean; actual?: string; expected?: string; error?: string }> {
    const e = this.entries.get(id);
    const p = this.modelPath(id);
    if (!e || !p) return { ok: false, error: `model ${id} not in manifest` };
    const fp = this.modelFileFingerprint(p);
    if (!fp) {
      this.shaOk.delete(id);
      return { ok: false, expected: e.sha256, error: `missing file ${p}` };
    }
    const expectedLower = e.sha256.toLowerCase();
    const cached = this.shaOk.get(id);
    if (cached && cached.fingerprint === fp && cached.expectedSha256 === expectedLower) {
      return { ok: cached.ok, actual: cached.actual, expected: e.sha256 };
    }
    const actual = await sha256File(p);
    const ok = actual.toLowerCase() === expectedLower;
    this.shaOk.set(id, { fingerprint: fp, expectedSha256: expectedLower, ok, actual });
    return { ok, actual, expected: e.sha256 };
  }

  private buildRuntimeCandidates(): OrtRuntimeCandidate[] {
    const defaultPyScript = path.resolve(thisDir, '../../scripts/ort_worker.py');
    const explicitScript = this.opts.workerScriptPath;
    const hasExplicitPythonOverride = Boolean(
      this.opts.pythonBin || this.opts.pythonCandidates || explicitScript,
    );
    if (hasExplicitPythonOverride) {
      const script = explicitScript ?? defaultPyScript;
      const backend: OrtRuntimeBackend = /\.(?:m?js|cjs)$/i.test(script) ? 'builtin-node' : 'python';
      return this.candidates.map((bin) => ({
        backend,
        executable: bin,
        scriptPath: script,
        label: backend === 'builtin-node' ? `builtin-node (${bin})` : bin,
      }));
    }

    const builtinScript = resolveBuiltinNodeWorkerScript();
    const builtinCandidate: OrtRuntimeCandidate | null = builtinScript
      ? {
          backend: 'builtin-node',
          executable: process.execPath,
          scriptPath: builtinScript,
          label: 'builtin-node (onnxruntime-node)',
        }
      : null;
    const pythonCandidates: OrtRuntimeCandidate[] = this.candidates.map((py) => ({
      backend: 'python',
      executable: py,
      scriptPath: defaultPyScript,
      label: py,
    }));

    const forcedBackend = (process.env.EDA_ORT_BACKEND ?? '').trim().toLowerCase();
    if (forcedBackend === 'python') {
      return pythonCandidates;
    }
    if (forcedBackend === 'builtin-node' || forcedBackend === 'node' || forcedBackend === 'bun') {
      return builtinCandidate ? [builtinCandidate] : [];
    }

    // Prefer Python first ONLY when the user explicitly configured a Python interpreter/env
    // or explicitly asked for NVIDIA CUDA (without DirectML). Otherwise prefer the bundled
    // zero-Python `onnxruntime-node` worker (DirectML GPU + CPU out of the box), with Python
    // kept as an automatic fallback.
    const explicitUserPython = Boolean(
      process.env.EDA_ORT_PYTHON?.trim() || this.neuralConfig.pythonBin?.trim(),
    );
    const wantsCudaOnly =
      this.providers.includes('cuda') && !this.providers.includes('directml');
    if (explicitUserPython || wantsCudaOnly) {
      return builtinCandidate ? [...pythonCandidates, builtinCandidate] : pythonCandidates;
    }
    return builtinCandidate ? [builtinCandidate, ...pythonCandidates] : pythonCandidates;
  }

  private spawnFactory() {
    const cpuOnly = this.providers.length === 1 && this.providers[0] === 'cpu';
    return (bin: string, script: string): ChildProcessWithoutNullStreams => {
      const isJsScript = /\.(?:m?js|cjs)$/i.test(script);
      const child = spawn(bin, isJsScript ? [script] : ['-u', script], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          ...(cpuOnly ? { CUDA_VISIBLE_DEVICES: '-1' } : {}),
          PYTHONIOENCODING: 'utf-8',
          OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? '4',
        },
      });
      // Never let an idle ORT worker pin the daemon / test event loop: pending requests keep their own
      // (ref'd) timeout timer alive, so unref'ing the child and its pipes is safe.
      child.stdin?.on?.('error', () => {
        /* ignore async EPIPE on shutdown/exit */
      });
      child.unref();
      for (const s of [child.stdin, child.stdout, child.stderr] as unknown as Array<{ unref?: () => void }>) {
        s?.unref?.();
      }
      activeRegistries.add(this); // re-track if a worker is (re)spawned after a completed shutdown()
      this.liveChildren.add(child);
      child.once('exit', () => this.liveChildren.delete(child));
      child.once('error', () => this.liveChildren.delete(child));
      registerNeuralExitHook();
      return child;
    };
  }

  private buildManager(
    executable: string,
    timeoutMs?: number,
    workerScriptPath?: string,
  ): OrtWorkerManager {
    const vramWarnBytes = this.opts.vramWarnBytes ?? Math.round(this.neuralConfig.vramWarnGb * 1e9);
    const vramHardLimitBytes =
      this.opts.vramHardLimitBytes ?? Math.round(this.neuralConfig.vramHardLimitGb * 1e9);
    const idleUnloadMs =
      this.opts.idleUnloadMs ?? Math.round(this.neuralConfig.idleUnloadSec * 1000);
    const effectiveScript = workerScriptPath ?? this.opts.workerScriptPath;
    const mgr = new OrtWorkerManager({
      pythonBin: executable,
      ...(effectiveScript ? { workerScriptPath: effectiveScript } : {}),
      idleUnloadMs,
      vramWarnBytes,
      vramHardLimitBytes,
      requestTimeoutMs: timeoutMs ?? this.opts.requestTimeoutMs ?? 20_000,
      spawnWorker: this.spawnFactory(),
      // CPU-only: skip the per-request nvidia-smi probe entirely.
      ...(this.providers.every((p) => p === 'cpu') ? { probeVramUsedBytes: async () => null } : {}),
    });
    for (const e of this.entries.values()) {
      const p = this.modelPath(e.id);
      if (!p) continue;
      mgr.registerModel({
        id: e.id,
        family: e.family,
        onnxPath: p,
        expectedSha256: e.sha256,
        preferredProviders: this.providers,
      });
    }
    return mgr;
  }

  /** Probe runtime candidates in order (built-in onnxruntime-node / Python ORT) until one answers `ping` cleanly. */
  private ensureRuntime(): Promise<boolean> {
    if (this.disabledReason) return Promise.resolve(false);
    if (this.runtimeReady && this.manager) return Promise.resolve(true);
    if (this.runtimeProbe) return this.runtimeProbe;
    const retryMs = Math.max(0, this.opts.probeFailureRetryMs ?? 5_000);
    if (this.runtimeProbeFailedAt !== null && Date.now() - this.runtimeProbeFailedAt < retryMs) {
      return Promise.resolve(false);
    }
    this.runtimeProbe = (async () => {
      const errors: string[] = [];
      for (const cand of this.runtimeCandidates) {
        if (path.isAbsolute(cand.executable) && !existsSync(cand.executable)) continue;
        if (!existsSync(cand.scriptPath)) {
          errors.push(`${cand.label}: worker script missing (${cand.scriptPath})`);
          continue;
        }
        const probe = this.buildManager(cand.executable, this.opts.probeTimeoutMs ?? 15_000, cand.scriptPath);
        try {
          const pong = await probe.ping();
          if (pong.ok && pong.ortVersion) {
            await probe.unload('probe_done');
            const backend = pong.runtimeBackend ?? cand.backend;
            this.activeBackend = backend;
            this.activePython = backend === 'python' ? cand.executable : null;
            this.ortVersion = pong.ortVersion;
            this.availableProviders = pong.providers.slice();
            this.manager = this.buildManager(cand.executable, undefined, cand.scriptPath);
            this.runtimeReady = true;
            this.runtimeProbeFailedAt = null;
            return true;
          }
          errors.push(`${cand.label}: onnxruntime unavailable`);
        } catch (err) {
          errors.push(`${cand.label}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
        }
        await probe.unload('probe_failed');
      }
      this.runtimeReady = false;
      this.runtimeProbeFailedAt = Date.now();
      this.runtimeProbe = null;
      this.lastError = `no onnxruntime runtime available (${errors.join(' | ').slice(0, 600)})`;
      return false;
    })();
    return this.runtimeProbe;
  }

  isModelDisabled(id: string): boolean {
    return this.disabledModels.has(id);
  }

  /** Explicitly probe/ping the active ORT runtime and refresh `availableProviders` & `ortVersion`. */
  async probeRuntime(opts: { force?: boolean } = {}): Promise<{
    runtimeReady: boolean;
    runtimeBackend: OrtRuntimeBackend | null;
    ortVersion: string | null;
    pythonBin: string | null;
    availableProviders: string[];
  }> {
    if (this.disabledReason) {
      return {
        runtimeReady: false,
        runtimeBackend: null,
        ortVersion: null,
        pythonBin: null,
        availableProviders: [],
      };
    }
    if (opts.force) {
      this.runtimeProbeFailedAt = null;
    }
    const ready = await this.ensureRuntime();
    if (ready && this.manager && (!this.availableProviders || opts.force)) {
      try {
        const pong = await this.manager.ping();
        if (pong.ok) {
          this.availableProviders = pong.providers.slice();
          if (pong.ortVersion) this.ortVersion = pong.ortVersion;
          if (pong.runtimeBackend) this.activeBackend = pong.runtimeBackend;
        }
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      runtimeReady: Boolean(ready && this.runtimeReady),
      runtimeBackend: this.activeBackend,
      ortVersion: this.ortVersion,
      pythonBin: this.activePython,
      availableProviders: this.availableProviders?.slice() ?? [],
    };
  }

  /** True when the model is in the manifest, enabled, its file exists, and a python+onnxruntime worker is reachable. */
  async isModelAvailable(id: string): Promise<boolean> {
    try {
      if (this.disabledReason) return false;
      if (this.disabledModels.has(id)) return false;
      const p = this.modelPath(id);
      if (!p || !existsSync(p)) return false;
      return await this.ensureRuntime();
    } catch {
      return false;
    }
  }

  /**
   * Run one forward pass. Never throws; supports float32 / int64 / int32 / bool inputs (dtype defaults from typed array).
   */
  async inferModel(
    id: NeuralModelId | string,
    inputs: ReadonlyArray<NeuralInputTensor>,
  ): Promise<NeuralInferResult> {
    const started = Date.now();
    const fail = (code: string, error: string): NeuralInferResult => ({
      ok: false,
      modelId: String(id),
      latencyMs: Date.now() - started,
      providerUsed: 'none',
      outputs: {},
      code,
      error,
    });
    try {
      if (this.disabledReason) return fail('NEURAL_DISABLED', this.disabledReason);
      if (this.disabledModels.has(String(id))) {
        return {
          ok: false,
          modelId: String(id),
          latencyMs: 0,
          providerUsed: 'none',
          outputs: {},
          code: 'MODEL_DISABLED',
          error: '该神经模型已在设置中禁用',
        };
      }
      const p = this.modelPath(id);
      if (!p) return fail('MODEL_NOT_IN_MANIFEST', `model ${id} not present in manifest`);
      if (!existsSync(p)) return fail('MODEL_FILE_MISSING', `ONNX file missing: ${p}`);
      for (const t of inputs) {
        const n = t.shape.reduce((a, b) => a * b, 1);
        if (n !== t.data.length) return fail('BAD_INPUT_SHAPE', `${t.name}: shape ${t.shape} != ${t.data.length}`);
      }
      if (!(await this.ensureRuntime()) || !this.manager) {
        return fail('ORT_UNAVAILABLE', this.lastError ?? 'onnxruntime unavailable');
      }
      const tensors: OrtTensorInput[] = inputs.map((t) => {
        const inferredDtype: OrtTensorInput['dtype'] =
          t.dtype ??
          (t.data instanceof BigInt64Array
            ? 'int64'
            : t.data instanceof Int32Array
              ? 'int32'
              : t.data instanceof Uint8Array
                ? 'bool'
                : 'float32');
        return {
          name: t.name,
          dtype: inferredDtype,
          shape: t.shape,
          data: t.data,
        };
      });
      let res = await this.manager.infer(String(id), tensors);
      if (!res.ok && id==='macro' && res.providerUsed==='cpu') {
        const retry=maskedMacroRetry(tensors,res.error??'');
        if (retry) {
          const warning=res.warning;
          res=await this.manager.infer('macro',retry);
          res.warning=[warning,res.warning,'macro_empty_schematic_cpu_retry'].filter(Boolean).join(' | ');
        }
      }
      if (!res.ok) {
        this.lastError = `${res.code}: ${res.error}`;
        this.lastInfer = { modelId: String(id), ok: false, at: Date.now(), code: res.code, providerUsed: res.providerUsed };
        return {
          ...fail(res.code ?? 'INFER_FAILED', res.error ?? 'inference failed'),
          providerUsed: res.providerUsed,
          ...(res.warning ? { warning: res.warning } : {}),
        };
      }
      const entry = this.entries.get(String(id));
      const outputs: Record<string, NeuralTensor> = {};
      for (const [name, o] of Object.entries(res.outputs)) {
        const decoded = decodeVerifiedFloat32Output(name, o, entry?.outputs?.[name]);
        if (!decoded.ok) {
          this.lastError = `INFERENCE_ERROR: ${decoded.error}`;
          this.lastInfer = {
            modelId: String(id),
            ok: false,
            at: Date.now(),
            code: 'INFERENCE_ERROR',
            providerUsed: res.providerUsed,
          };
          return { ...fail('INFERENCE_ERROR', decoded.error), providerUsed: res.providerUsed };
        }
        outputs[name] = decoded.tensor;
      }
      this.lastInfer = { modelId: String(id), ok: true, at: Date.now(), providerUsed: res.providerUsed };
      return {
        ok: true,
        modelId: String(id),
        latencyMs: Date.now() - started,
        providerUsed: res.providerUsed,
        outputs,
        ...(res.warning ? { warning: res.warning } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      const code = /timed out/i.test(msg) ? 'INFER_TIMEOUT' : 'INFER_EXCEPTION';
      this.lastInfer = { modelId: String(id), ok: false, at: Date.now(), code, providerUsed: 'none' };
      return fail(code, msg);
    }
  }

  status(): NeuralRuntimeStatus {
    return {
      enabled: !this.disabledReason,
      ...(this.disabledReason ? { disabledReason: this.disabledReason } : {}),
      manifestPath: this.manifestPath,
      modelsDir: this.modelsDir,
      pythonCandidates: this.candidates.slice(),
      pythonBin: this.activePython,
      runtimeBackend: this.activeBackend,
      runtimeReady: this.runtimeReady,
      ortVersion: this.ortVersion,
      providers: this.providers.slice(),
      ...(this.availableProviders ? { availableProviders: this.availableProviders.slice() } : {}),
      config: {
        enabled: this.neuralConfig.enabled,
        device: this.neuralConfig.device,
        vramWarnGb: this.neuralConfig.vramWarnGb,
        vramHardLimitGb: this.neuralConfig.vramHardLimitGb,
        idleUnloadSec: this.neuralConfig.idleUnloadSec,
        pythonBin: this.neuralConfig.pythonBin ?? null,
        models: { ...this.neuralConfig.models },
      },
      models: [...this.entries.values()].map((e) => {
        const p = this.modelPath(e.id) ?? e.path;
        const fp = this.modelFileFingerprint(p);
        const cachedSha = this.shaOk.get(e.id);
        const shaVerified =
          cachedSha && fp && cachedSha.fingerprint === fp && cachedSha.expectedSha256 === e.sha256.toLowerCase()
            ? cachedSha.ok
            : null;
        return {
          id: e.id,
          roster: e.roster_name,
          version: e.version,
          path: p,
          exists: fp !== null,
          enabled: !this.disabledModels.has(e.id),
          ...(typeof e.bytes === 'number' && Number.isFinite(e.bytes) ? { bytes: e.bytes } : {}),
          shaVerified,
          fileFingerprint: fp,
        };
      }),
      ...(this.lastInfer ? { lastInfer: this.lastInfer } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async shutdown(): Promise<void> {
    try {
      await this.manager?.unload('shutdown');
    } catch {
      /* ignore */
    }
    this.shutdownSync();
    // Workers are gone now: stop tracking (a later spawn re-adds this registry).
    activeRegistries.delete(this);
  }

  /** Test/diagnostic hook: number of live ORT worker child processes owned by this registry. */
  liveChildCount(): number {
    return this.liveChildren.size;
  }

  /** Synchronous teardown (usable from `process.on('exit')`). */
  shutdownSync(): void {
    try {
      void this.manager?.unload('shutdown');
    } catch {
      /* ignore */
    }
    for (const child of this.liveChildren) {
      try {
        if (child.exitCode === null) child.kill();
      } catch {
        /* ignore */
      }
    }
    this.liveChildren.clear();
  }
}

let singleton: NeuralModelRegistry | null = null;
/** P1-A2: all registries that may own live ORT workers (singleton + superseded instances mid-shutdown). */
const activeRegistries = new Set<NeuralModelRegistry>();
/** P1-A2: serializes `reload`/`configure` so concurrent swaps never interleave. */
let registrySwapChain: Promise<unknown> = Promise.resolve();
let neuralExitHook: (() => void) | null = null;

export function getActiveNeuralRegistryCount(): number {
  return activeRegistries.size;
}

function killAllActiveRegistriesSync(): void {
  for (const reg of [...activeRegistries]) {
    try {
      reg.shutdownSync();
    } catch {
      /* ignore */
    }
  }
  try {
    singleton?.shutdownSync();
  } catch {
    /* ignore */
  }
}
let neuralModelsLeaseCount = 0;

/**
 * V2-P1-03: Register a single deduplicated process `exit` handler for neural ORT workers.
 * Repeated daemon start/stop cycles never leak extra `exit` listeners; `shutdownNeuralModels()`
 * actively removes the hook via `process.off('exit', ...)`.
 */
export function registerNeuralExitHook(): void {
  if (neuralExitHook) return;
  neuralExitHook = () => {
    killAllActiveRegistriesSync();
    neuralExitHook = null;
  };
  process.once('exit', neuralExitHook);
}

export function unregisterNeuralExitHook(): void {
  if (!neuralExitHook) return;
  process.off('exit', neuralExitHook);
  neuralExitHook = null;
}

export function acquireNeuralModelsLease(): () => void {
  neuralModelsLeaseCount += 1;
  registerNeuralExitHook();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseNeuralModelsLease();
  };
}

export function releaseNeuralModelsLease(): void {
  neuralModelsLeaseCount = Math.max(0, neuralModelsLeaseCount - 1);
  if (neuralModelsLeaseCount === 0) {
    shutdownNeuralModelsSync({ force: true });
  }
}

export function getNeuralModelsLeaseCount(): number {
  return neuralModelsLeaseCount;
}

/** Lazy process-wide registry singleton (no python spawned until the first inference/availability probe). */
export function getNeuralModelRegistry(): NeuralModelRegistry {
  if (!singleton) singleton = new NeuralModelRegistry();
  return singleton;
}

/** Replace the singleton (tests / custom deployments). Shuts down the previous instance. */
export function configureNeuralModelRegistry(opts: NeuralModelRegistryOptions): Promise<NeuralModelRegistry> {
  return serializeRegistrySwap(async () => {
    const prev = singleton;
    // Shut the old workers down BEFORE exposing the replacement (no orphan window).
    if (prev) await prev.shutdown();
    const next = new NeuralModelRegistry(opts);
    singleton = next;
    return next;
  });
}

function serializeRegistrySwap<T>(fn: () => Promise<T>): Promise<T> {
  const run = registrySwapChain.then(fn, fn);
  registrySwapChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Hot-reload the singleton registry from `tools-config.json` (shutting down the previous instance cleanly
 * while preserving process exit hook deduplication and active leases).
 */
export function reloadNeuralModelRegistryFromConfig(): Promise<NeuralRuntimeStatus> {
  // P1-A2: serialized; old workers are fully shut down BEFORE the new singleton is published. If building
  // the replacement throws, the previous registry stays the singleton (its worker simply respawns lazily).
  return serializeRegistrySwap(async () => {
    clearToolsConfigCache();
    const prev = singleton;
    if (prev) await prev.shutdown();
    const next = new NeuralModelRegistry();
    singleton = next;
    return next.status();
  });
}

function buildSmokeInputsForModel(
  id: NeuralModelId,
  entry?: NeuralModelManifestEntry,
): NeuralInputTensor[] {
  switch (id) {
    case 'macro': {
      // Support simplified 4-tensor mock manifests if provided in custom tests
      if (entry?.inputs && 'node_feat' in entry.inputs && !('Xv' in entry.inputs)) {
        return [
          { name: 'node_feat', dtype: 'float32', shape: [3, 28], data: new Float32Array(3 * 28) },
          { name: 'edge_index', dtype: 'int64', shape: [2, 2], data: new BigInt64Array([0n, 1n, 1n, 2n]) },
          { name: 'edge_attr', dtype: 'float32', shape: [2, 5], data: new Float32Array(2 * 5) },
          { name: 'batch', dtype: 'int64', shape: [3], data: new BigInt64Array([0n, 0n, 0n]) },
        ];
      }
      // Tiny deterministic 3-node (V=3, U=2, P=4, K=2, M_nc=4, M_nm=3, E=2, B=1) synthetic hypergraph for BoardFlow-HG
      const V = 3;
      const U = 2;
      const P = 4;
      const K = 2;
      const M_nc = 4;
      const M_nm = 3;
      const E = 2;
      const Xv = new Float32Array(V * 32);
      Xv[0] = 0.25;
      Xv[32] = 0.25;
      Xv[64] = 0.25;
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
    case 'draft': {
      const dim = typeof entry?.inputs?.node_feats?.[1] === 'number' ? entry.inputs.node_feats[1] : 52;
      return [
        { name: 'node_feats', dtype: 'float32', shape: [3, dim], data: new Float32Array(3 * dim) },
        { name: 'adj', dtype: 'float32', shape: [8, 3, 3], data: new Float32Array(8 * 3 * 3) },
        { name: 'pin_side_feats', dtype: 'float32', shape: [3, 12], data: new Float32Array(3 * 12) },
      ];
    }
    case 'draft_judge':
      return [
        { name: 'geom_node_feats', dtype: 'float32', shape: [3, 36], data: new Float32Array(3 * 36) },
        { name: 'geom_adj', dtype: 'float32', shape: [5, 3, 3], data: new Float32Array(5 * 3 * 3) },
      ];
    case 'micro_fast':
    case 'micro_turbo':
      return [
        { name: 'cond_feats', dtype: 'float32', shape: [3, 72], data: new Float32Array(3 * 72) },
        { name: 'fixed_pose', dtype: 'float32', shape: [3, 5], data: new Float32Array(3 * 5) },
        { name: 'mov_xy_t', dtype: 'float32', shape: [1, 3, 2], data: new Float32Array(1 * 3 * 2) },
        { name: 'mov_z_oh', dtype: 'float32', shape: [1, 3, 9], data: new Float32Array(1 * 3 * 9) },
        { name: 'ts_embed', dtype: 'float32', shape: [1, 32], data: new Float32Array(32) },
        { name: 'adj', dtype: 'float32', shape: [6, 3, 3], data: new Float32Array(6 * 3 * 3) },
      ];
    case 'micro_judge_balanced':
    case 'micro_judge_copper':
      return [
        { name: 'cond_feats', dtype: 'float32', shape: [3, 66], data: new Float32Array(3 * 66) },
        { name: 'pose', dtype: 'float32', shape: [3, 5], data: new Float32Array(3 * 5) },
        { name: 'adj', dtype: 'float32', shape: [6, 3, 3], data: new Float32Array(6 * 3 * 3) },
      ];
  }
}

/**
 * Self-test the active neural runtime: probes GPU VRAM, verifies Python ORT `ping` (`availableProviders`
 * & `ortVersion`), and runs a tiny deterministic synthetic smoke inference when the target model is enabled & present.
 */
export async function testNeuralRuntime(
  opts?: { modelId?: NeuralModelId },
): Promise<NeuralRuntimeTestResult> {
  const reg = getNeuralModelRegistry();
  const initialStatus = reg.status();
  const requestedProviders = reg.providers.slice();
  const vramUsedBytes = await defaultProbeVramUsedBytes();
  const vramUsedMb = vramUsedBytes !== null ? Math.round(vramUsedBytes / (1024 * 1024)) : null;

  if (!initialStatus.enabled) {
    return {
      ok: false,
      runtimeReady: false,
      ortVersion: null,
      pythonBin: null,
      requestedProviders,
      availableProviders: [],
      vramUsedMb,
      hint: '神经模型推理已在设置中关闭或被环境变量禁用，请先开启「启用神经模型」后再测试。',
      status: reg.status(),
    };
  }

  const probe = await reg.probeRuntime({ force: true });
  if (!probe.runtimeReady) {
    return {
      ok: false,
      runtimeReady: false,
      runtimeBackend: probe.runtimeBackend,
      ortVersion: probe.ortVersion,
      pythonBin: probe.pythonBin,
      requestedProviders,
      availableProviders: probe.availableProviders,
      vramUsedMb,
      hint: '未检测到可用的 ONNX Runtime（内置 onnxruntime-node 与 Python 均不可用），请检查安装完整性或在设置中指定 Python 路径。',
      status: reg.status(),
    };
  }

  let smokeInfer: NeuralRuntimeTestResult['smokeInfer'];
  const candidateIds: NeuralModelId[] = opts?.modelId
    ? [opts.modelId]
    : ['macro', 'draft_judge', 'draft', 'micro_judge_balanced', 'micro_fast', 'micro_turbo', 'micro_judge_copper'];

  let smokeTarget: NeuralModelId | undefined;
  for (const cid of candidateIds) {
    const p = reg.modelPath(cid);
    if (p && existsSync(p) && !reg.isModelDisabled(cid)) {
      smokeTarget = cid;
      break;
    }
  }

  if (smokeTarget) {
    const entry = reg.getManifestEntry(smokeTarget);
    const inputs = buildSmokeInputsForModel(smokeTarget, entry);
    const res = await reg.inferModel(smokeTarget, inputs);
    smokeInfer = {
      modelId: res.modelId,
      ok: res.ok,
      providerUsed: res.providerUsed,
      latencyMs: res.latencyMs,
      ...(res.warning ? { warning: res.warning } : {}),
      ...(res.error ? { error: res.error } : {}),
      ...(res.code ? { code: res.code } : {}),
    };
  }

  const wantsGpu = requestedProviders.some((p) => p === 'cuda' || p === 'directml');
  const hasCuda = probe.availableProviders.includes('CUDAExecutionProvider');
  const hasDirectMl = probe.availableProviders.includes('DmlExecutionProvider');
  const hasGpuProvider = hasCuda || hasDirectMl;
  const isBuiltinNode = probe.runtimeBackend === 'builtin-node';
  let hint: string | undefined;
  if (wantsGpu && !hasGpuProvider) {
    hint = isBuiltinNode
      ? '当前内置 onnxruntime-node 运行时仅包含 CPUExecutionProvider（非 Windows 平台或已禁用 DirectML），推理已使用 CPU；如需 NVIDIA CUDA 加速可在设置中配置安装有 onnxruntime-gpu 的 Python 路径。'
      : '当前 Python 环境中的 onnxruntime 仅为 CPU-only（仅包含 CPUExecutionProvider），无法启用 GPU 加速；如需 GPU 推理，请安装 onnxruntime-directml（Windows 通用 GPU）或 onnxruntime-gpu（NVIDIA CUDA），保存配置后重新加载。';
  } else if (requestedProviders.includes('cuda') && !requestedProviders.includes('directml') && !hasCuda) {
    hint = isBuiltinNode
      ? '当前正使用内置 onnxruntime-node 运行时（无需 Python，默认支持 Windows DirectML GPU / CPU），不含 CUDAExecutionProvider；如需 NVIDIA CUDA 请在设置中指定安装有 onnxruntime-gpu 的 Python 路径，或将执行后端切换为 auto / directml。'
      : '当前 Python onnxruntime 未包含 CUDAExecutionProvider，推理已自动回退；如需 CUDA 加速请安装 onnxruntime-gpu，或将推理设备改为 directml / auto。';
  } else if (requestedProviders.includes('directml') && !requestedProviders.includes('cuda') && !hasDirectMl) {
    hint =
      '当前 onnxruntime 运行时未包含 DmlExecutionProvider，推理已自动回退；如需 DirectML 加速请安装 onnxruntime-directml，或将推理设备改为 cuda / auto。';
  } else if (wantsGpu && smokeInfer?.ok && smokeInfer.providerUsed === 'cpu') {
    hint = isBuiltinNode
      ? '当前内置 onnxruntime-node 运行时在冒烟推理时已回退至 CPU（可能缺少可用 GPU / CUDA 驱动）；如需 NVIDIA CUDA 加速请在设置中检查驱动或配置安装有 onnxruntime-gpu 的 Python 路径。'
      : '当前 Python onnxruntime 在冒烟推理时已回退至 CPU（可能缺少可用 GPU / CUDA 驱动），请检查驱动与 onnxruntime-gpu 安装或切换为 directml / auto。';
  } else if (!smokeInfer && opts?.modelId && reg.isModelDisabled(opts.modelId)) {
    hint = `指定测试模型 ${opts.modelId} 已在设置中禁用，跳过冒烟推理。`;
  }

  const ok = probe.runtimeReady && (smokeInfer ? smokeInfer.ok : true);
  return {
    ok,
    runtimeReady: probe.runtimeReady,
    runtimeBackend: probe.runtimeBackend,
    ortVersion: probe.ortVersion,
    pythonBin: probe.pythonBin,
    requestedProviders,
    availableProviders: probe.availableProviders,
    vramUsedMb,
    ...(smokeInfer ? { smokeInfer } : {}),
    ...(hint ? { hint } : {}),
    status: reg.status(),
  };
}

export function inferModel(
  id: NeuralModelId | string,
  inputs: ReadonlyArray<NeuralInputTensor>,
): Promise<NeuralInferResult> {
  return getNeuralModelRegistry().inferModel(id, inputs);
}

export function isModelAvailable(id: NeuralModelId | string): Promise<boolean> {
  return getNeuralModelRegistry().isModelAvailable(id);
}

/** Stop the ORT worker (idempotent; respects multi-instance leases unless `force: true` and unbinds exit hook). */
export async function shutdownNeuralModels(opts: { force?: boolean } = {}): Promise<void> {
  shutdownNeuralModelsSync(opts);
}

/** Synchronous variant for `process.on('exit')` hooks. */
export function shutdownNeuralModelsSync(opts: { force?: boolean } = {}): void {
  if (!opts.force && neuralModelsLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    neuralModelsLeaseCount = 0;
  }
  killAllActiveRegistriesSync();
  unregisterNeuralExitHook();
}

/** Status snapshot without spawning python (reports `runtimeReady: null` until first probe). */
export function getNeuralModelStatus(): NeuralRuntimeStatus {
  return getNeuralModelRegistry().status();
}
