import { spawn } from 'node:child_process';
import { solvePeripherals } from '../peripheralSolver.js';
import type { PlacementProblem, Translation } from '../peripheralTypes.js';
import { sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, findGnnModelAssets, getSharedWorker, parseSingleMoveFrame } from './worker.js';

// ---------------------------------------------------------------------------
// Subcircuit GNN ONNX Inference + Template Retrieval (`GNN_INFER ... END`)
// ---------------------------------------------------------------------------

export interface RustGnnPairInput {
  passiveIdx: number;
  icIdx: number;
  netIdx: number;
  feats: number[]; // length 16 (v1) or 20 (v2/v2.1 with 4-dim schematic proximity)
}

export interface RustGnnInferRequestInput {
  nodeFeats: number[][]; // N x 32
  edges: Array<[number, number, number]>; // [rel 0..R-1, u, v]
  pairs: RustGnnPairInput[];
  topK?: number;
}

export interface RustGnnTemplateHit {
  rank: number;
  score: number;
  embCos: number;
  histCos: number;
  rawJson: string;
}

export interface RustGnnPlacementPrior {
  nodeIdx: number;
  predDistMm: number;
  orientIdx: number; // 0 = radial_inward, 1 = radial_outward, 2 = tangential
  orientProbs: [number, number, number];
  chainRankNorm: number; // 0.0 innermost -> 1.0 outermost
  sameLayerProb: number;
  raw: number[];
}

export interface RustGnnModelInfo {
  arch: string; // 'mpnn_v1' | 'gps_v2' | 'gps_v2_1'
  numRelations: number;
  pairFeatDim: number;
  priorDim: number;
}

export interface RustGnnInferOutput {
  roles: Array<{ nodeIdx: number; classIdx: number; bestProb: number; probs: number[] }>;
  ownership: Array<{ pairIdx: number; logit: number; prob: number }>;
  placementPriors: RustGnnPlacementPrior[];
  templates: RustGnnTemplateHit[];
  modelInfo: RustGnnModelInfo;
  elapsedUs: number;
}

export async function inferSubcircuitGnnWithRustWorker(
  req: RustGnnInferRequestInput,
  opts: { binPath?: string; modelDir?: string; timeoutMs?: number } = {},
): Promise<RustGnnInferOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const assets = findGnnModelAssets(opts.modelDir);
  if (!assets) return null;

  const topK = Math.max(0, Math.min(20, Math.trunc(req.topK ?? 5)));
  const lines: string[] = [
    `GNN_INFER ${topK}`,
    `GMODEL\t${sanitizeTabField(assets.onnxPath)}\t${sanitizeTabField(assets.templatesJsonlPath ?? '')}\t${sanitizeTabField(assets.templateIndexBinPath ?? '')}`,
  ];
  for (const row of req.nodeFeats) {
    lines.push(`GNODE\t${row.map((v) => (Number.isFinite(v) ? Number(v).toFixed(6) : '0')).join('\t')}`);
  }
  for (const [rel, u, v] of req.edges) {
    lines.push(`GEDGE\t${rel}\t${u}\t${v}`);
  }
  for (const p of req.pairs) {
    lines.push(
      `GPAIR\t${p.passiveIdx}\t${p.icIdx}\t${p.netIdx}\t${p.feats.map((v) => (Number.isFinite(v) ? Number(v).toFixed(6) : '0')).join('\t')}`,
    );
  }
  lines.push('END');

  const out = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  if (!out.length) return null;
  const header = out[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_GNN ')) throw new Error(`Unexpected GNN_INFER header: ${header}`);

  const hdrParts = header.split(/\s+/);
  const elapsedUs = Number(hdrParts[4] ?? 0);
  const modelInfo: RustGnnModelInfo = {
    arch: hdrParts[5] ?? 'mpnn_v1',
    numRelations: Number(hdrParts[6] ?? 4),
    pairFeatDim: Number(hdrParts[7] ?? 16),
    priorDim: Number(hdrParts[8] ?? 0),
  };
  const roles: RustGnnInferOutput['roles'] = [];
  const ownership: RustGnnInferOutput['ownership'] = [];
  const placementPriors: RustGnnPlacementPrior[] = [];
  const templates: RustGnnTemplateHit[] = [];

  for (let i = 1; i < out.length; i++) {
    const cols = out[i].split('\t');
    const tag = cols[0];
    if (tag === 'GROLE' && cols.length >= 5) {
      roles.push({
        nodeIdx: Number(cols[1]),
        classIdx: Number(cols[2]),
        bestProb: Number(cols[3]),
        probs: cols[4].split(',').map(Number),
      });
    } else if (tag === 'GOWN' && cols.length >= 4) {
      ownership.push({
        pairIdx: Number(cols[1]),
        logit: Number(cols[2]),
        prob: Number(cols[3]),
      });
    } else if (tag === 'GPRIOR' && cols.length >= 8) {
      const op = cols[4].split(',').map(Number);
      placementPriors.push({
        nodeIdx: Number(cols[1]),
        predDistMm: Number(cols[2]),
        orientIdx: Number(cols[3]),
        orientProbs: [op[0] ?? 0, op[1] ?? 0, op[2] ?? 0],
        chainRankNorm: Number(cols[5]),
        sameLayerProb: Number(cols[6]),
        raw: cols[7].split(',').map(Number),
      });
    } else if (tag === 'GTPL' && cols.length >= 6) {
      templates.push({
        rank: Number(cols[1]),
        score: Number(cols[2]),
        embCos: Number(cols[3]),
        histCos: Number(cols[4]),
        rawJson: cols.slice(5).join('\t'),
      });
    }
  }

  return { roles, ownership, placementPriors, templates, modelInfo, elapsedUs };
}

// ---------------------------------------------------------------------------
// Batch Peripheral Placement API (Persistent Worker + AbortSignal One-Shot)
// ---------------------------------------------------------------------------

export interface RustSolveOptions {
  binPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fallbackToTs?: boolean;
}

/**
 * Batch-solve 1..N `PlacementProblem`s in Rust `eda-core-cli`.
 * Uses the persistent `--serve` worker (< 1 ms overhead) when no caller AbortSignal
 * is provided, and isolated process spawn when AbortSignal cancellation is requested.
 */
export async function solvePeripheralsBatchWithRust(
  problems: readonly PlacementProblem[],
  opts: RustSolveOptions = {},
): Promise<{ engine: 'rust' | 'ts'; solutions: Translation[][]; durationMs: number }> {
  const started = Date.now();
  if (!problems.length) {
    return { engine: 'ts', solutions: [], durationMs: 0 };
  }
  const fallbackToTs = opts.fallbackToTs !== false;
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) {
    if (!fallbackToTs) throw new Error('未找到已编译的 Rust eda-core-cli 可执行文件');
    return {
      engine: 'ts',
      solutions: problems.map((p) => solvePeripherals(p)),
      durationMs: Date.now() - started,
    };
  }
  if (opts.signal?.aborted) {
    throw new Error('求解已取消');
  }

  const timeoutMs = opts.timeoutMs ?? 15_000;

  try {
    // Fast path: reuse persistent Rust worker when caller doesn't pass a custom AbortSignal
    if (!opts.signal) {
      const worker = getSharedWorker(bin);
      const solutions: Translation[][] = [];
      for (const problem of problems) {
        const frame = await worker.sendFrame(serializeProblem(problem), timeoutMs);
        solutions.push(parseSingleMoveFrame(frame));
      }
      return { engine: 'rust', solutions, durationMs: Date.now() - started };
    }

    const payload = problems.map(serializeProblem).join('\n') + '\n';
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(bin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      let err = '';
      let settled = false;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        fn();
      };

      const onAbort = () => {
        child.kill();
        finish(() => reject(new Error('Rust 求解已取消')));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        child.kill();
        finish(() => reject(new Error(`Rust 求解超时 (${timeoutMs} ms)`)));
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        out += chunk;
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        err += chunk;
      });
      child.on('error', (e) => finish(() => reject(e)));
      child.on('close', (code) => {
        if (code !== 0) {
          finish(() => reject(new Error(`eda-core-cli exited with code ${code}: ${err.trim()}`)));
        } else {
          finish(() => resolve(out));
        }
      });

      child.stdin.end(payload);
    });

    const solutions = parseBatchResponse(stdout, problems.length);
    return { engine: 'rust', solutions, durationMs: Date.now() - started };
  } catch (error) {
    if (opts.signal?.aborted || !fallbackToTs) {
      throw error;
    }
    return {
      engine: 'ts',
      solutions: problems.map((p) => solvePeripherals(p)),
      durationMs: Date.now() - started,
    };
  }
}


function serializeProblem(problem: PlacementProblem): string {
  const lines: string[] = [
    `PROBLEM ${problem.gapNm} ${problem.gridNm} ${problem.maxReachNm}`,
    `USABLE ${problem.usable.minXNm} ${problem.usable.minYNm} ${problem.usable.maxXNm} ${problem.usable.maxYNm}`,
    `ANCHOR ${problem.anchor.minXNm} ${problem.anchor.minYNm} ${problem.anchor.maxXNm} ${problem.anchor.maxYNm}`,
  ];
  for (const obs of problem.obstacles) {
    lines.push(`OBS ${obs.minXNm} ${obs.minYNm} ${obs.maxXNm} ${obs.maxYNm}`);
  }
  for (const part of problem.parts) {
    if (/[\r\n]/.test(part.id)) {
      throw new Error('Rust solver wire format rejects newline in part id');
    }
    lines.push(
      `PART ${part.bounds.minXNm} ${part.bounds.minYNm} ${part.bounds.maxXNm} ${part.bounds.maxYNm} ` +
        `${part.pin.xNm} ${part.pin.yNm} ${part.target.xNm} ${part.target.yNm} ${part.id}`,
    );
  }
  lines.push('END');
  return lines.join('\n');
}

function parseBatchResponse(stdout: string, expectedCount: number): Translation[][] {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  const results: Translation[][] = [];
  let frame: string[] = [];
  for (const line of lines) {
    if (line === 'END') {
      results.push(parseSingleMoveFrame(frame));
      frame = [];
    } else {
      frame.push(line);
    }
  }
  if (results.length !== expectedCount) {
    throw new Error(`eda-core returned ${results.length} results, expected ${expectedCount}`);
  }
  return results;
}


export async function solvePeripheralsWithRust(
  problem: PlacementProblem,
  opts: RustSolveOptions = {},
): Promise<{ engine: 'rust' | 'ts'; moves: Translation[]; durationMs: number }> {
  const { engine, solutions, durationMs } = await solvePeripheralsBatchWithRust([problem], opts);
  return { engine, moves: solutions[0] ?? [], durationMs };
}
