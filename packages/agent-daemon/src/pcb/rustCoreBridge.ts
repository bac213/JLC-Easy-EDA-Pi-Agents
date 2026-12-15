import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { solvePeripherals } from './peripheralSolver.js';
import type { PlacementProblem, Translation } from './peripheralTypes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXE_NAME = process.platform === 'win32' ? 'eda-core-cli.exe' : 'eda-core-cli';

/** Locate compiled Rust `eda-core-cli` binary if present. */
export function findEdaCoreBinary(explicitPath?: string): string | null {
  if (explicitPath !== undefined) {
    const trimmed = explicitPath.trim();
    return trimmed && fs.existsSync(trimmed) ? trimmed : null;
  }
  const candidates = [
    process.env.EDA_CORE_BIN?.trim(),
    path.resolve(__dirname, '../../../eda-core/target/release', EXE_NAME),
    path.resolve(__dirname, '../../../../packages/eda-core/target/release', EXE_NAME),
    path.resolve(process.cwd(), 'packages/eda-core/target/release', EXE_NAME),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function getRustCoreStatus(explicitPath?: string): {
  available: boolean;
  binaryPath: string | null;
} {
  const binaryPath = findEdaCoreBinary(explicitPath);
  return { available: Boolean(binaryPath), binaryPath };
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
  let idx = 0;

  while (idx < lines.length) {
    const header = lines[idx++];
    if (header.startsWith('ERR ')) {
      throw new Error(header.slice(4));
    }
    if (!header.startsWith('OK ')) {
      throw new Error(`Unexpected eda-core header: ${header}`);
    }
    const count = Number(header.slice(3).trim());
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new Error(`Invalid eda-core move count: ${header}`);
    }
    const moves: Translation[] = [];
    for (let i = 0; i < count; i++) {
      const line = lines[idx++];
      if (!line?.startsWith('MOVE ')) {
        throw new Error(`Expected MOVE line from eda-core, got: ${line ?? 'EOF'}`);
      }
      const rest = line.slice(5);
      const firstSpace = rest.indexOf(' ');
      const secondSpace = firstSpace >= 0 ? rest.indexOf(' ', firstSpace + 1) : -1;
      if (firstSpace < 0 || secondSpace < 0) {
        throw new Error(`Malformed MOVE line: ${line}`);
      }
      const dxNm = Number(rest.slice(0, firstSpace));
      const dyNm = Number(rest.slice(firstSpace + 1, secondSpace));
      const id = rest.slice(secondSpace + 1);
      if (!Number.isSafeInteger(dxNm) || !Number.isSafeInteger(dyNm) || !id) {
        throw new Error(`Invalid MOVE values: ${line}`);
      }
      moves.push({ id, dxNm, dyNm });
    }
    const endLine = lines[idx++];
    if (endLine !== 'END') {
      throw new Error(`Expected END marker from eda-core, got: ${endLine ?? 'EOF'}`);
    }
    results.push(moves);
  }

  if (results.length !== expectedCount) {
    throw new Error(`eda-core returned ${results.length} results, expected ${expectedCount}`);
  }
  return results;
}

export interface RustSolveOptions {
  binPath?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  fallbackToTs?: boolean;
}

/**
 * Batch-solve 1..N `PlacementProblem`s in ONE native Rust `eda-core-cli` process
 * with AbortSignal cancellation and optional automatic fallback to TS `solvePeripherals`.
 * Every result must still be verified independently by `placementPolicy.check(...)`.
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

  const payload = problems.map(serializeProblem).join('\n') + '\n';
  const timeoutMs = opts.timeoutMs ?? 15_000;

  try {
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

export async function solvePeripheralsWithRust(
  problem: PlacementProblem,
  opts: RustSolveOptions = {},
): Promise<{ engine: 'rust' | 'ts'; moves: Translation[]; durationMs: number }> {
  const { engine, solutions, durationMs } = await solvePeripheralsBatchWithRust([problem], opts);
  return { engine, moves: solutions[0] ?? [], durationMs };
}
