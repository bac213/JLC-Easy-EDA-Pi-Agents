import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Translation } from '../peripheralTypes.js';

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
    path.resolve(__dirname, '../../../bin', EXE_NAME),
    path.resolve(__dirname, '../../../../bin', EXE_NAME),
    path.resolve(__dirname, '../../../../eda-core/target/release', EXE_NAME),
    path.resolve(__dirname, '../../../../../packages/eda-core/target/release', EXE_NAME),
    path.resolve(process.cwd(), 'packages/eda-core/target/release', EXE_NAME),
    path.resolve(process.cwd(), 'release/agent/bin', EXE_NAME),
  ].filter((p): p is string => Boolean(p));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export interface GnnModelAssets {
  onnxPath: string;
  templatesJsonlPath: string | null;
  templateIndexBinPath: string | null;
}

/** Locate packaged ONNX subcircuit GNN + template index assets if present. */
export function findGnnModelAssets(explicitDir?: string): GnnModelAssets | null {
  const dirs = [
    explicitDir?.trim(),
    process.env.EDA_GNN_MODEL_DIR?.trim(),
    path.resolve(__dirname, '../../../../agent-assets/models/pcb-gnn'),
    path.resolve(__dirname, '../../../../../packages/agent-assets/models/pcb-gnn'),
    path.resolve(__dirname, '../../../pi-home/models/pcb-gnn'),
    path.resolve(__dirname, '../../../../pi-home/models/pcb-gnn'),
    path.resolve(process.cwd(), 'packages/agent-assets/models/pcb-gnn'),
    path.resolve(process.cwd(), 'release/agent/pi-home/models/pcb-gnn'),
    path.resolve(process.cwd(), 'tools/pcb-gnn-lab/artifacts'),
  ].filter((p): p is string => Boolean(p));

  for (const dir of dirs) {
    const onnxPath = path.join(dir, 'subcircuit_gnn.onnx');
    if (fs.existsSync(onnxPath)) {
      const tpl = path.join(dir, 'templates.jsonl');
      const idx = path.join(dir, 'template_index.bin');
      return {
        onnxPath,
        templatesJsonlPath: fs.existsSync(tpl) ? tpl : null,
        templateIndexBinPath: fs.existsSync(idx) ? idx : null,
      };
    }
  }
  return null;
}

export function getRustCoreStatus(explicitPath?: string): {
  available: boolean;
  binaryPath: string | null;
  workerAlive: boolean;
  gnnModelAvailable: boolean;
  gnnModelPath: string | null;
  gnnTemplatesAvailable: boolean;
} {
  const binaryPath = findEdaCoreBinary(explicitPath);
  const gnn = findGnnModelAssets();
  return {
    available: Boolean(binaryPath),
    binaryPath,
    workerAlive: Boolean(sharedWorker?.isAlive()),
    gnnModelAvailable: Boolean(gnn?.onnxPath),
    gnnModelPath: gnn?.onnxPath ?? null,
    gnnTemplatesAvailable: Boolean(gnn?.templatesJsonlPath && gnn?.templateIndexBinPath),
  };
}



export function parseSingleMoveFrame(lines: readonly string[]): Translation[] {
  if (!lines.length) throw new Error('Empty response frame from eda-core');
  const header = lines[0];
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
  for (let i = 1; i <= count; i++) {
    const line = lines[i];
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
  return moves;
}



// ---------------------------------------------------------------------------
// Persistent stdio Rust Worker (`eda-core-cli --serve`)
// ---------------------------------------------------------------------------

function normalizeBinaryPathForCompare(binPath: string): string {
  const resolved = path.resolve(binPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getBinaryFingerprint(binPath: string): string | null {
  try {
    const resolved = path.resolve(binPath);
    const st = fs.statSync(resolved);
    return `${normalizeBinaryPathForCompare(resolved)}:${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

interface PendingFrameRequest {
  epoch: number;
  resolve: (lines: string[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PersistentEdaCoreWorker {
  readonly binPath: string;
  readonly fingerprint: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private epoch = 0;
  private disposed = false;
  private retiring = false;
  private retireReason = 'eda-core worker shut down';
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private drainResolvers: Array<() => void> = [];
  private buffer = '';
  private currentFrame: string[] = [];
  private queue: Array<{ payload: string; timeoutMs: number; resolve: (lines: string[]) => void; reject: (err: Error) => void }> = [];
  private active: PendingFrameRequest | null = null;

  constructor(binPath: string, fingerprint?: string) {
    this.binPath = binPath;
    this.fingerprint = fingerprint ?? getBinaryFingerprint(binPath) ?? normalizeBinaryPathForCompare(binPath);
  }

  isAlive(): boolean {
    return Boolean(!this.disposed && this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  hasInFlight(): boolean {
    return Boolean(this.active !== null || this.queue.length > 0);
  }

  private resolveDrainWaiters(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    const waiters = this.drainResolvers.splice(0);
    for (const r of waiters) r();
  }

  private maybeFinishRetirement(): void {
    if (!this.retiring || this.disposed) return;
    if (!this.active && this.queue.length === 0) {
      this.shutdown(this.retireReason);
    }
  }

  private setRefState(ref: boolean) {
    const p = this.proc;
    if (!p) return;
    const toggle = (h: unknown) => {
      const handle = h as { ref?: () => void; unref?: () => void } | null | undefined;
      if (ref) handle?.ref?.();
      else handle?.unref?.();
    };
    toggle(p);
    toggle(p.stdin);
    toggle(p.stdout);
    toggle(p.stderr);
  }

  private ensureStarted(): { child: ChildProcessWithoutNullStreams; epoch: number } {
    if (this.disposed) throw new Error('eda-core worker has been shut down');
    if (this.isAlive() && this.proc) return { child: this.proc, epoch: this.epoch };
    const myEpoch = ++this.epoch;
    this.buffer = '';
    this.currentFrame = [];
    const child = spawn(this.binPath, ['--serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // V2-P1-03: Attach stdin error listener immediately so broken pipe / EPIPE NEVER causes uncaughtException!
    child.stdin.on('error', (err) => {
      this.handleCrash(myEpoch, child, err);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(myEpoch, child, chunk));
    child.stderr.setEncoding('utf8');
    child.on('error', (err) => this.handleCrash(myEpoch, child, err));
    child.on('close', (code) => {
      this.handleCrash(myEpoch, child, new Error(`eda-core-cli worker exited (${code ?? 'signal'})`));
    });
    this.proc = child;
    this.setRefState(false);
    return { child, epoch: myEpoch };
  }

  private handleCrash(myEpoch: number, child: ChildProcessWithoutNullStreams, err: Error) {
    // P2-06: Drop stale exit/error events from superseded process generations.
    if (myEpoch !== this.epoch || this.proc !== child) return;
    this.proc = null;
    this.buffer = '';
    this.currentFrame = [];
    if (this.active && this.active.epoch === myEpoch) {
      const a = this.active;
      this.active = null;
      clearTimeout(a.timer);
      a.reject(err);
    }
    if (this.retiring && !this.queue.length) {
      this.maybeFinishRetirement();
      return;
    }
    if (!this.disposed) this.pump();
  }

  private onStdout(myEpoch: number, child: ChildProcessWithoutNullStreams, chunk: string) {
    // P2-06: Ignore stdout from retired/superseded worker processes.
    if (myEpoch !== this.epoch || this.proc !== child) return;
    this.buffer += chunk;
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line === 'END') {
        const frame = this.currentFrame;
        this.currentFrame = [];
        if (this.active && this.active.epoch === myEpoch) {
          const a = this.active;
          this.active = null;
          clearTimeout(a.timer);
          if (!this.queue.length) this.setRefState(false);
          a.resolve(frame);
          if (this.retiring && !this.queue.length) {
            this.maybeFinishRetirement();
            return;
          }
          this.pump();
        }
      } else if (line.length > 0) {
        this.currentFrame.push(line);
      }
      nl = this.buffer.indexOf('\n');
    }
  }

  private pump() {
    if (this.disposed || this.active || !this.queue.length) return;
    const next = this.queue.shift()!;
    let started: { child: ChildProcessWithoutNullStreams; epoch: number };
    try {
      started = this.ensureStarted();
    } catch (err) {
      next.reject(err instanceof Error ? err : new Error(String(err)));
      this.maybeFinishRetirement();
      this.pump();
      return;
    }
    const { child, epoch: myEpoch } = started;
    const timer = setTimeout(() => {
      if (myEpoch !== this.epoch || this.proc !== child) return;
      const timedOut = this.active;
      this.active = null;
      this.epoch += 1;
      this.proc = null;
      this.buffer = '';
      this.currentFrame = [];
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      timedOut?.reject(new Error(`eda-core worker request timed out (${next.timeoutMs} ms)`));
      if (this.retiring && !this.queue.length) {
        this.maybeFinishRetirement();
        return;
      }
      if (!this.disposed) this.pump();
    }, next.timeoutMs);
    timer.unref?.();

    this.setRefState(true);
    this.active = { epoch: myEpoch, resolve: next.resolve, reject: next.reject, timer };
    try {
      const wire = next.payload.endsWith('\n') ? next.payload : next.payload + '\n';
      child.stdin.write(wire, (err) => {
        if (err) {
          this.handleCrash(myEpoch, child, err);
        }
      });
    } catch (err) {
      if (this.active?.epoch === myEpoch) {
        const a = this.active;
        this.active = null;
        clearTimeout(a.timer);
        a.reject(err instanceof Error ? err : new Error(String(err)));
      }
      this.maybeFinishRetirement();
      this.pump();
    }
  }

  sendFrame(payload: string, timeoutMs = 15_000): Promise<string[]> {
    if (this.disposed || this.retiring) {
      return Promise.reject(new Error('eda-core worker has been shut down'));
    }
    return new Promise<string[]>((resolve, reject) => {
      this.queue.push({ payload, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  /**
   * V2-P1-03: Stop accepting new requests and gracefully drain in-flight requests (up to `drainTimeoutMs`)
   * before sending QUIT and terminating the old child process.
   */
  retireAndDrain(drainTimeoutMs = 2_000, reason = 'eda-core worker retired'): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.retiring = true;
    this.retireReason = reason;
    if (!this.hasInFlight() || drainTimeoutMs <= 0) {
      this.shutdown(reason);
      return Promise.resolve();
    }
    retiringWorkers.add(this);
    return new Promise<void>((resolve) => {
      this.drainResolvers.push(resolve);
      if (!this.drainTimer) {
        this.drainTimer = setTimeout(() => {
          this.shutdown(reason);
        }, drainTimeoutMs);
        this.drainTimer.unref?.();
      }
    });
  }

  shutdown(reason = 'eda-core worker shut down') {
    if (this.disposed) {
      retiringWorkers.delete(this);
      this.resolveDrainWaiters();
      detachRustExitHookIfIdle();
      return;
    }
    this.disposed = true;
    this.retiring = true;
    this.epoch += 1;
    const proc = this.proc;
    this.proc = null;
    this.buffer = '';
    this.currentFrame = [];
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write('QUIT\n', () => {
            /* ignore EPIPE during teardown */
          });
          proc.stdin.end();
        }
      } catch {
        /* ignore */
      }
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active.reject(new Error(reason));
      this.active = null;
    }
    while (this.queue.length) {
      this.queue.shift()!.reject(new Error(reason));
    }
    retiringWorkers.delete(this);
    this.resolveDrainWaiters();
    detachRustExitHookIfIdle();
  }
}

let sharedWorker: PersistentEdaCoreWorker | null = null;
const retiringWorkers = new Set<PersistentEdaCoreWorker>();
let rustExitHandler: (() => void) | null = null;
let rustWorkerLeaseCount = 0;

function ensureRustExitHook(): void {
  if (rustExitHandler) return;
  rustExitHandler = () => {
    try {
      sharedWorker?.shutdown('process exit');
    } catch {
      /* ignore */
    }
    sharedWorker = null;
    for (const w of Array.from(retiringWorkers)) {
      try {
        w.shutdown('process exit');
      } catch {
        /* ignore */
      }
    }
    retiringWorkers.clear();
    rustExitHandler = null;
  };
  process.once('exit', rustExitHandler);
}

function detachRustExitHookIfIdle(): void {
  if (rustExitHandler && !sharedWorker && retiringWorkers.size === 0) {
    process.off('exit', rustExitHandler);
    rustExitHandler = null;
  }
}

export function acquireRustWorkerLease(): () => void {
  rustWorkerLeaseCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseRustWorkerLease();
  };
}

export function releaseRustWorkerLease(): void {
  rustWorkerLeaseCount = Math.max(0, rustWorkerLeaseCount - 1);
  if (rustWorkerLeaseCount === 0) {
    shutdownRustWorker({ force: false });
  }
}

export function getRustWorkerLeaseCount(): number {
  return rustWorkerLeaseCount;
}

export function getSharedWorker(binPath: string): PersistentEdaCoreWorker {
  ensureRustExitHook();
  const fp = getBinaryFingerprint(binPath) ?? normalizeBinaryPathForCompare(binPath);
  if (sharedWorker && sharedWorker.fingerprint === fp) return sharedWorker;
  const prev = sharedWorker;
  sharedWorker = new PersistentEdaCoreWorker(binPath, fp);
  if (prev) {
    // V2-P1-03: Drain in-flight requests on superseded worker (up to 2s) instead of abruptly killing!
    void prev.retireAndDrain(2_000, 'eda-core binary path or fingerprint changed (generation switch)');
  }
  return sharedWorker;
}

export function shutdownRustWorker(opts: { drainMs?: number; force?: boolean } = {}): void {
  if (!opts.force && rustWorkerLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    rustWorkerLeaseCount = 0;
  }
  const prev = sharedWorker;
  sharedWorker = null;
  const drainMs = opts.force ? 0 : Math.max(0, opts.drainMs ?? 2_000);
  if (prev) {
    if (drainMs > 0 && prev.hasInFlight()) {
      void prev.retireAndDrain(drainMs, 'eda-core worker shut down');
    } else {
      prev.shutdown('eda-core worker shut down');
    }
  }
  if (opts.force) {
    for (const w of Array.from(retiringWorkers)) {
      w.shutdown('eda-core worker force shut down');
    }
    retiringWorkers.clear();
  }
  detachRustExitHookIfIdle();
}

export async function drainAndShutdownRustWorker(opts: { drainMs?: number; force?: boolean } = {}): Promise<void> {
  if (!opts.force && rustWorkerLeaseCount > 0) {
    return;
  }
  if (opts.force) {
    rustWorkerLeaseCount = 0;
  }
  const prev = sharedWorker;
  sharedWorker = null;
  const drainMs = opts.force ? 0 : Math.max(0, opts.drainMs ?? 2_000);
  const waits: Array<Promise<void>> = [];
  if (prev) {
    waits.push(prev.retireAndDrain(drainMs, 'eda-core worker shut down'));
  }
  for (const w of Array.from(retiringWorkers)) {
    waits.push(w.retireAndDrain(drainMs, 'eda-core worker shut down'));
  }
  await Promise.all(waits);
  detachRustExitHookIfIdle();
}

export async function pingRustWorker(explicitBinPath?: string): Promise<{ ok: boolean; latencyMs: number }> {
  const bin = findEdaCoreBinary(explicitBinPath);
  if (!bin) return { ok: false, latencyMs: 0 };
  const t0 = Date.now();
  try {
    const lines = await getSharedWorker(bin).sendFrame('PING\n', 3000);
    return { ok: lines[0] === 'PONG', latencyMs: Date.now() - t0 };
  } catch {
    return { ok: false, latencyMs: Date.now() - t0 };
  }
}
