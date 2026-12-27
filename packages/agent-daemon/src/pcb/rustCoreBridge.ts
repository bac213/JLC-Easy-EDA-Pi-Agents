import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BoundsNm } from './padBounds.js';
import { solvePeripherals } from './peripheralSolver.js';
import type { PlacementProblem, PointNm, Translation } from './peripheralTypes.js';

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
    path.resolve(__dirname, '../../bin', EXE_NAME),
    path.resolve(__dirname, '../../../bin', EXE_NAME),
    path.resolve(__dirname, '../../../eda-core/target/release', EXE_NAME),
    path.resolve(__dirname, '../../../../packages/eda-core/target/release', EXE_NAME),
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
    path.resolve(__dirname, '../../../agent-assets/models/pcb-gnn'),
    path.resolve(__dirname, '../../../../packages/agent-assets/models/pcb-gnn'),
    path.resolve(__dirname, '../../pi-home/models/pcb-gnn'),
    path.resolve(__dirname, '../../../pi-home/models/pcb-gnn'),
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

function sanitizeTabField(s: string | null | undefined): string {
  return String(s ?? '').replace(/[\r\n\t]/g, ' ');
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

function parseSingleMoveFrame(lines: readonly string[]): Translation[] {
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

// ---------------------------------------------------------------------------
// Persistent stdio Rust Worker (`eda-core-cli --serve`)
// ---------------------------------------------------------------------------

function normalizeBinaryPathForCompare(binPath: string): string {
  const resolved = path.resolve(binPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function getBinaryFingerprint(binPath: string): string | null {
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

function getSharedWorker(binPath: string): PersistentEdaCoreWorker {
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

// ---------------------------------------------------------------------------
// M2: 3D Voxel Materialized Multi-Layer Router API
// ---------------------------------------------------------------------------

// Same fallback for block synthesis, placement scoring, previews and full-board routing.
export const DEFAULT_VIA_SPEC_NM = { holeNm: 300_000, diameterNm: 600_000 } as const;

export interface Route3DObstacleInput {
  layer: number;
  net: string;
  bounds: BoundsNm;
}

export interface Route3DLineInput {
  layer: number;
  net: string;
  widthNm: number;
  a: PointNm;
  b: PointNm;
}

export interface Route3DPadInput {
  /** Optional inter-pad body region, sent once per two-terminal part. */
  bodyGap?: BoundsNm;
  id: string;
  net: string;
  layer: number;
  center: PointNm;
  bounds: BoundsNm;
}

export interface Route3DConnectionInput {
  id: string;
  net: string;
  fromLayer: number;
  toLayer: number;
  fromPt: PointNm;
  toPt: PointNm;
  fromBounds: BoundsNm;
  toBounds: BoundsNm;
  priority: number;
  /** Optional per-connection copper trace width in nm (defaults to ROUTE3D header width). */
  widthNm?: number;
  /** Optional per-connection copper clearance in nm (defaults to ROUTE3D header clearance). */
  clearanceNm?: number;
  /** Optional per-connection via drill hole diameter in nm (defaults to ROUTE3D header viaHoleNm). */
  viaHoleNm?: number;
  /** Optional per-connection via outer pad diameter in nm (defaults to ROUTE3D header viaDiameterNm). */
  viaDiameterNm?: number;
}

export type RouteHint3DInput =
  | { kind: 'corridor'; net: string; layer: number; bounds: BoundsNm }
  | { kind: 'via'; net: string; xNm: number; yNm: number }
  | { kind: 'keepout'; layer: number; bounds: BoundsNm; allowNet?: string };

export interface CoarsePartBoxInput {
  symbol: string;
  ref: string;
  layer: number;
  bounds: BoundsNm;
}

export interface CoarseLegendEntryOutput {
  symbol: string;
  ref: string;
  layer: number;
  col0: number;
  row0: number;
  col1: number;
  row1: number;
}

export interface CoarseViaPocketOutput {
  col: number;
  row: number;
  xNm: number;
  yNm: number;
}

export interface CoarseTraceLegendOutput {
  symbol: string;
  net: string;
  source: 'proposed' | 'existing';
  layers: number[];
}

export interface CoarseVoxelMapOutput {
  originXNm: number;
  originYNm: number;
  topYNm: number;
  cellNm: number;
  cols: number;
  rows: number;
  legend: CoarseLegendEntryOutput[];
  traceLegend: CoarseTraceLegendOutput[];
  viaPockets: CoarseViaPocketOutput[];
  layerGrids: Array<{ layerId: number; rows: string[] }>;
}

export interface Route3DRequestInput {
  window: BoundsNm;
  usable: BoundsNm;
  gridNm: number;
  layers: number[];
  trackWidthNm: number;
  clearanceNm: number;
  viaHoleNm: number;
  viaDiameterNm: number;
  allowVias: boolean;
  obstacles: Route3DObstacleInput[];
  existingLines: Route3DLineInput[];
  pads: Route3DPadInput[];
  connections: Route3DConnectionInput[];
  hints?: RouteHint3DInput[];
  mapSpec?: { cellNm: number; parts: CoarsePartBoxInput[] };
}

export interface Route3DTrackOutput {
  connId: string;
  net: string;
  layer: number;
  widthNm: number;
  a: PointNm;
  b: PointNm;
}

export interface Route3DViaOutput {
  connId: string;
  net: string;
  xNm: number;
  yNm: number;
  holeNm: number;
  diameterNm: number;
  fromLayer: number;
  toLayer: number;
}

export interface Route3DUnresolvedOutput {
  connId: string;
  net: string;
  reason: string;
}

export interface CongestionRunOutput {
  z: number;
  y: number;
  x0: number;
  len: number;
  overflow: number;
  history: number;
  age: number;
  endpointSeed?: number;
}

export interface CongestionHeatmapV2Output {
  originXNm: number;
  originYNm: number;
  pitchNm: number;
  shapeZyx: [number, number, number];
  layers: number[];
  round: number;
  totalRuns?: number;
  sentRuns?: number;
  complete?: boolean;
  runs: CongestionRunOutput[];
}

export interface CopperVerificationV1Output {
  expectedEdges: number;
  connectedEdges: number;
  complete: boolean;
  conflicts: number | null;
  conflictsLowerBound: number;
  spacingPass: boolean;
  checkedPairs: number;
  stopReason?: string;
}

export interface Route3DWorkerResult {
  tracks: Route3DTrackOutput[];
  vias: Route3DViaOutput[];
  unresolved: Route3DUnresolvedOutput[];
  memoryBytes: number;
  iterationsUsed: number;
  durationMs: number;
  coarseMap?: CoarseVoxelMapOutput;
  congestionV2?: CongestionHeatmapV2Output;
  verification?: CopperVerificationV1Output;
}

function serializeRoute3D(req: Route3DRequestInput): string {
  const lines: string[] = [
    `ROUTE3D ${req.gridNm} ${req.trackWidthNm} ${req.clearanceNm} ${req.viaHoleNm} ${req.viaDiameterNm} ${req.allowVias ? 1 : 0} ${req.layers.join(',')}`,
    `WINDOW ${req.window.minXNm} ${req.window.minYNm} ${req.window.maxXNm} ${req.window.maxYNm}`,
    `USABLE ${req.usable.minXNm} ${req.usable.minYNm} ${req.usable.maxXNm} ${req.usable.maxYNm}`,
  ];
  for (const o of req.obstacles) {
    lines.push(
      `OBS3D\t${o.layer}\t${sanitizeTabField(o.net)}\t${o.bounds.minXNm}\t${o.bounds.minYNm}\t${o.bounds.maxXNm}\t${o.bounds.maxYNm}`,
    );
  }
  for (const l of req.existingLines) {
    lines.push(
      `LINE3D\t${l.layer}\t${sanitizeTabField(l.net)}\t${l.widthNm}\t${l.a.xNm}\t${l.a.yNm}\t${l.b.xNm}\t${l.b.yNm}`,
    );
  }
  for (const p of req.pads) {
    // Trailing columns are ignored by older workers.
    const b = p.bodyGap;
    const gap = b ? `\t${b.minXNm}\t${b.minYNm}\t${b.maxXNm}\t${b.maxYNm}` : '';
    lines.push(
      `PAD3D\t${sanitizeTabField(p.id)}\t${sanitizeTabField(p.net)}\t${p.layer}\t${p.center.xNm}\t${p.center.yNm}\t${p.bounds.minXNm}\t${p.bounds.minYNm}\t${p.bounds.maxXNm}\t${p.bounds.maxYNm}${gap}`,
    );
  }
  for (const c of req.connections) {
    const hasWidth = typeof c.widthNm === 'number' && Number.isFinite(c.widthNm) && c.widthNm > 0;
    const hasClear = typeof c.clearanceNm === 'number' && Number.isFinite(c.clearanceNm) && c.clearanceNm > 0;
    const hasViaHole = typeof c.viaHoleNm === 'number' && Number.isFinite(c.viaHoleNm) && c.viaHoleNm > 0;
    const hasViaDiam = typeof c.viaDiameterNm === 'number' && Number.isFinite(c.viaDiameterNm) && c.viaDiameterNm > 0;
    let extraCols = '';
    if (hasViaHole || hasViaDiam) {
      const wCol = hasWidth ? Math.round(c.widthNm!) : req.trackWidthNm;
      const cCol = hasClear ? Math.round(c.clearanceNm!) : req.clearanceNm;
      const vhCol = hasViaHole ? Math.round(c.viaHoleNm!) : req.viaHoleNm;
      const vdCol = hasViaDiam ? Math.round(c.viaDiameterNm!) : req.viaDiameterNm;
      extraCols = `\t${wCol}\t${cCol}\t${vhCol}\t${vdCol}`;
    } else if (hasWidth || hasClear) {
      extraCols = `\t${hasWidth ? Math.round(c.widthNm!) : req.trackWidthNm}${hasClear ? `\t${Math.round(c.clearanceNm!)}` : ''}`;
    }
    lines.push(
      `CONN3D\t${sanitizeTabField(c.id)}\t${sanitizeTabField(c.net)}\t${c.fromLayer}\t${c.toLayer}\t` +
        `${c.fromPt.xNm}\t${c.fromPt.yNm}\t${c.toPt.xNm}\t${c.toPt.yNm}\t` +
        `${c.fromBounds.minXNm}\t${c.fromBounds.minYNm}\t${c.fromBounds.maxXNm}\t${c.fromBounds.maxYNm}\t` +
        `${c.toBounds.minXNm}\t${c.toBounds.minYNm}\t${c.toBounds.maxXNm}\t${c.toBounds.maxYNm}\t${c.priority}${extraCols}`,
    );
  }
  for (const h of req.hints ?? []) {
    if (h.kind === 'corridor') {
      lines.push(
        `HINT_CORRIDOR\t${sanitizeTabField(h.net)}\t${h.layer}\t${h.bounds.minXNm}\t${h.bounds.minYNm}\t${h.bounds.maxXNm}\t${h.bounds.maxYNm}`,
      );
    } else if (h.kind === 'via') {
      lines.push(`HINT_VIA\t${sanitizeTabField(h.net)}\t${h.xNm}\t${h.yNm}`);
    } else if (h.kind === 'keepout') {
      lines.push(
        `HINT_KEEPOUT\t${h.layer}\t${h.bounds.minXNm}\t${h.bounds.minYNm}\t${h.bounds.maxXNm}\t${h.bounds.maxYNm}\t${sanitizeTabField(h.allowNet ?? '')}`,
      );
    }
  }
  if (req.mapSpec) {
    lines.push(`WITH_MAP\t${req.mapSpec.cellNm}`);
    for (const mp of req.mapSpec.parts) {
      lines.push(
        `MPART\t${sanitizeTabField(mp.symbol.slice(0, 1) || '?')}\t${sanitizeTabField(mp.ref)}\t${mp.layer}\t` +
          `${mp.bounds.minXNm}\t${mp.bounds.minYNm}\t${mp.bounds.maxXNm}\t${mp.bounds.maxYNm}`,
      );
    }
  }
  lines.push('END');
  return lines.join('\n');
}

export function parseRoute3DFrame(lines: readonly string[], durationMs: number): Route3DWorkerResult {
  if (!lines.length) throw new Error('Empty ROUTE3D frame from eda-core');
  const header = lines[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_ROUTE3D ')) {
    throw new Error(`Unexpected ROUTE3D header: ${header}`);
  }
  const parts = header.slice('OK_ROUTE3D '.length).trim().split(/\s+/).map(Number);
  if (parts.length < 5 || parts.some((n) => !Number.isSafeInteger(n) || n < 0)) {
    throw new Error(`Malformed OK_ROUTE3D header: ${header}`);
  }
  const [declaredTracks, declaredVias, declaredUnresolved, memoryBytes, iterationsUsed] = parts;
  const tracks: Route3DTrackOutput[] = [];
  const vias: Route3DViaOutput[] = [];
  const unresolved: Route3DUnresolvedOutput[] = [];
  let mapMeta: {
    originXNm: number;
    originYNm: number;
    topYNm: number;
    cellNm: number;
    cols: number;
    rows: number;
  } | null = null;
  const mapLegend: CoarseLegendEntryOutput[] = [];
  const mapTraceLegend: CoarseTraceLegendOutput[] = [];
  const mapViaPockets: CoarseViaPocketOutput[] = [];
  const mapLayerGrids: Array<{ layerId: number; rows: string[] }> = [];
  let activeLayerGrid: { layerId: number; rows: string[] } | null = null;
  let congMeta: Omit<CongestionHeatmapV2Output, 'runs'> | null = null;
  const congRuns: CongestionRunOutput[] = [];
  let verification: CopperVerificationV1Output | undefined = undefined;

  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    const tag = cols[0];
    if (tag === 'TRACK' && cols.length >= 9) {
      tracks.push({
        connId: cols[1],
        net: cols[2],
        layer: Number(cols[3]),
        widthNm: Number(cols[4]),
        a: { xNm: Number(cols[5]), yNm: Number(cols[6]) },
        b: { xNm: Number(cols[7]), yNm: Number(cols[8]) },
      });
    } else if (tag === 'VIA' && cols.length >= 9) {
      vias.push({
        connId: cols[1],
        net: cols[2],
        xNm: Number(cols[3]),
        yNm: Number(cols[4]),
        holeNm: Number(cols[5]),
        diameterNm: Number(cols[6]),
        fromLayer: Number(cols[7]),
        toLayer: Number(cols[8]),
      });
    } else if (tag === 'UNRESOLVED' && cols.length >= 4) {
      unresolved.push({
        connId: cols[1],
        net: cols[2],
        reason: cols[3],
      });
    } else if (tag === 'MAP_META' && cols.length >= 7) {
      mapMeta = {
        originXNm: Number(cols[1]),
        originYNm: Number(cols[2]),
        topYNm: Number(cols[3]),
        cellNm: Number(cols[4]),
        cols: Number(cols[5]),
        rows: Number(cols[6]),
      };
    } else if (tag === 'MAP_LEGEND' && cols.length >= 8) {
      mapLegend.push({
        symbol: cols[1],
        ref: cols[2],
        layer: Number(cols[3]),
        col0: Number(cols[4]),
        row0: Number(cols[5]),
        col1: Number(cols[6]),
        row1: Number(cols[7]),
      });
    } else if (tag === 'MAP_TRACE' && cols.length >= 5) {
      mapTraceLegend.push({
        symbol: cols[1],
        net: cols[2],
        source: cols[3] === 'existing' ? 'existing' : 'proposed',
        layers: cols[4]
          .split(',')
          .filter(Boolean)
          .map(Number)
          .filter(Number.isSafeInteger),
      });
    } else if (tag === 'MAP_VIA' && cols.length >= 5) {
      mapViaPockets.push({
        col: Number(cols[1]),
        row: Number(cols[2]),
        xNm: Number(cols[3]),
        yNm: Number(cols[4]),
      });
    } else if (tag === 'MAP_LAYER' && cols.length >= 3) {
      activeLayerGrid = { layerId: Number(cols[1]), rows: [] };
      mapLayerGrids.push(activeLayerGrid);
    } else if (tag === 'MAP_ROW' && cols.length >= 2 && activeLayerGrid) {
      activeLayerGrid.rows.push(cols[1]);
    } else if (tag === 'VERIFY_V1' && cols.length >= 8) {
      const conflicts = cols[4] === '-' ? null : Number(cols[4]);
      verification = {
        expectedEdges: Number(cols[1]),
        connectedEdges: Number(cols[2]),
        complete: cols[3] === '1',
        conflicts: conflicts !== null && Number.isSafeInteger(conflicts) ? conflicts : null,
        conflictsLowerBound: Number(cols[5]),
        spacingPass: cols[6] === '1',
        checkedPairs: Number(cols[7]),
        ...(cols[8] && cols[8] !== '-' ? { stopReason: cols[8] } : {}),
      };
    } else if (tag === 'CONG_V2_META' && cols.length >= 9) {
      const hasCounts = cols.length >= 12;
      const totalRuns = hasCounts ? Number(cols[9]) : undefined;
      const sentRuns = hasCounts ? Number(cols[10]) : undefined;
      const complete = hasCounts ? cols[11] === '1' && totalRuns === sentRuns : undefined;
      congMeta = {
        originXNm: Number(cols[1]),
        originYNm: Number(cols[2]),
        pitchNm: Number(cols[3]),
        shapeZyx: [Number(cols[4]), Number(cols[5]), Number(cols[6])],
        round: Number(cols[7]),
        layers: cols[8]
          .split(',')
          .filter(Boolean)
          .map(Number)
          .filter(Number.isSafeInteger),
        ...(totalRuns !== undefined ? { totalRuns } : {}),
        ...(sentRuns !== undefined ? { sentRuns } : {}),
        ...(complete !== undefined ? { complete } : {}),
      };
    } else if (tag === 'CONG_V2_RUN' && cols.length >= 8) {
      congRuns.push({
        z: Number(cols[1]),
        y: Number(cols[2]),
        x0: Number(cols[3]),
        len: Number(cols[4]),
        overflow: Number(cols[5]),
        history: Number(cols[6]),
        age: Number(cols[7]),
        ...(cols.length >= 9 ? { endpointSeed: Number(cols[8]) } : {}),
      });
    }
  }
  // V3.2 fix (Wave-3 S4 实测 B): verify declared OK_ROUTE3D counts match parsed records exactly!
  if (
    tracks.length !== declaredTracks ||
    vias.length !== declaredVias ||
    unresolved.length !== declaredUnresolved
  ) {
    throw new Error(
      `Inconsistent ROUTE3D frame counts: header declared tracks=${declaredTracks}, vias=${declaredVias}, unresolved=${declaredUnresolved}; parsed tracks=${tracks.length}, vias=${vias.length}, unresolved=${unresolved.length}`,
    );
  }
  const coarseMap: CoarseVoxelMapOutput | undefined = mapMeta
    ? {
        ...mapMeta,
        legend: mapLegend,
        traceLegend: mapTraceLegend,
        viaPockets: mapViaPockets,
        layerGrids: mapLayerGrids,
      }
    : undefined;
  const congestionV2: CongestionHeatmapV2Output | undefined = congMeta
    ? {
        ...congMeta,
        ...(congMeta.sentRuns !== undefined && congMeta.sentRuns !== congRuns.length
          ? { complete: false }
          : {}),
        runs: congRuns,
      }
    : undefined;
  return {
    tracks,
    vias,
    unresolved,
    memoryBytes,
    iterationsUsed,
    durationMs,
    ...(coarseMap ? { coarseMap } : {}),
    ...(congestionV2 ? { congestionV2 } : {}),
    ...(verification ? { verification } : {}),
  };
}

/**
 * Route local multi-layer connections with materialized trace & via collision on the
 * persistent Rust `eda-core` 3D voxel worker. Returns `null` when binary is unavailable.
 */
export async function route3DWithRustWorker(
  req: Route3DRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<Route3DWorkerResult | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const payload = serializeRoute3D(req);
  const lines = await getSharedWorker(bin).sendFrame(payload, opts.timeoutMs ?? 15_000);
  return parseRoute3DFrame(lines, Date.now() - started);
}

// ---------------------------------------------------------------------------
// M3: Relaxed Routability-First Layout Engine & Fast Clearance Auditor API
// ---------------------------------------------------------------------------

export interface RelaxedExitPinInput {
  xNm: number;
  yNm: number;
  side: 'left' | 'right' | 'bottom' | 'top';
}

export interface RelaxedPartInput {
  id: string;
  net: string;
  bounds: BoundsNm;
  cxNm: number;
  cyNm: number;
  pin: PointNm;
  otherPin?: PointNm;
  target: PointNm;
  canTurn: boolean;
  canTurn180: boolean;
  isCap: boolean;
  priority: number;
}

export interface RelaxedRequestInput {
  usable: BoundsNm;
  anchor: BoundsNm;
  obstacles: BoundsNm[];
  exitPins: RelaxedExitPinInput[];
  parts: RelaxedPartInput[];
  pairs?: Array<[string, string]>;
  chains?: string[][];
  gapNm: number;
  comfortGapNm: number;
  corridorBufferNm: number;
  gridNm: number;
  maxReachNm: number;
  iterations?: number;
}

export interface RelaxedMoveOutput {
  id: string;
  dxNm: number;
  dyNm: number;
  turn?: 90 | 180 | 270;
}

export interface RelaxedWorkerResult {
  moves: RelaxedMoveOutput[];
  crossings: number;
  blockedExits: number;
  crowdedPairs: number;
  totalWireNm: number;
  durationMs: number;
}

function serializeRelaxed(req: RelaxedRequestInput): string {
  const lines: string[] = [
    `RELAXED ${req.gapNm} ${req.comfortGapNm} ${req.corridorBufferNm} ${req.gridNm} ${req.maxReachNm} ${req.iterations ?? 2400}`,
    `USABLE ${req.usable.minXNm} ${req.usable.minYNm} ${req.usable.maxXNm} ${req.usable.maxYNm}`,
    `ANCHOR ${req.anchor.minXNm} ${req.anchor.minYNm} ${req.anchor.maxXNm} ${req.anchor.maxYNm}`,
  ];
  for (const obs of req.obstacles) {
    lines.push(`OBS ${obs.minXNm} ${obs.minYNm} ${obs.maxXNm} ${obs.maxYNm}`);
  }
  for (const ex of req.exitPins) {
    lines.push(`EXIT\t${ex.xNm}\t${ex.yNm}\t${ex.side}`);
  }
  for (const p of req.parts) {
    const hasOther = p.otherPin ? 1 : 0;
    const ox = p.otherPin?.xNm ?? 0;
    const oy = p.otherPin?.yNm ?? 0;
    lines.push(
      `RPART\t${sanitizeTabField(p.id)}\t${sanitizeTabField(p.net)}\t` +
        `${p.bounds.minXNm}\t${p.bounds.minYNm}\t${p.bounds.maxXNm}\t${p.bounds.maxYNm}\t` +
        `${p.cxNm}\t${p.cyNm}\t${p.pin.xNm}\t${p.pin.yNm}\t${p.target.xNm}\t${p.target.yNm}\t` +
        `${hasOther}\t${ox}\t${oy}\t${p.canTurn ? 1 : 0}\t${p.canTurn180 ? 1 : 0}\t${p.isCap ? 1 : 0}\t${p.priority}`,
    );
  }
  for (const [idA, idB] of req.pairs ?? []) {
    lines.push(`RPAIR\t${sanitizeTabField(idA)}\t${sanitizeTabField(idB)}`);
  }
  for (const chain of req.chains ?? []) {
    if (chain.length >= 2) {
      lines.push(`RCHAIN\t${chain.map(sanitizeTabField).join('\t')}`);
    }
  }
  lines.push('END');
  return lines.join('\n');
}

export async function solveRelaxedWithRustWorker(
  req: RelaxedRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<RelaxedWorkerResult | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const lines = await getSharedWorker(bin).sendFrame(serializeRelaxed(req), opts.timeoutMs ?? 15_000);
  if (!lines.length) throw new Error('Empty RELAXED response from eda-core');
  const header = lines[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_RELAXED ')) throw new Error(`Unexpected RELAXED header: ${header}`);
  const nums = header.slice('OK_RELAXED '.length).trim().split(/\s+/).map(Number);
  const [, crossings = 0, blockedExits = 0, crowdedPairs = 0, totalWireNm = 0] = nums;
  const moves: RelaxedMoveOutput[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split('\t');
    if (cols[0] !== 'RMOVE' || cols.length < 5) continue;
    const dxNm = Number(cols[1]);
    const dyNm = Number(cols[2]);
    const rawTurn = Number(cols[3]);
    const id = cols[4];
    moves.push({
      id,
      dxNm,
      dyNm,
      ...(rawTurn === 90 || rawTurn === 180 || rawTurn === 270 ? { turn: rawTurn } : {}),
    });
  }
  return {
    moves,
    crossings,
    blockedExits,
    crowdedPairs,
    totalWireNm,
    durationMs: Date.now() - started,
  };
}

export interface RustClearanceRequestInput {
  usable: BoundsNm;
  gapNm: number;
  gridNm: number;
  fixed: Array<{ label: string; bounds: BoundsNm }>;
  obstacles: BoundsNm[];
  parts: Array<{ ref: string; envelope: BoundsNm; solid: BoundsNm }>;
}

export interface RustClearanceConflictOutput {
  ref: string;
  collidesWith: string[];
  nearestFreeOffsetsMm: Array<{ rightMm: number; upMm: number }>;
}

export async function auditClearanceWithRustWorker(
  req: RustClearanceRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<RustClearanceConflictOutput[] | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const lines: string[] = [
    `CLEARANCE ${req.gapNm} ${req.gridNm}`,
    `USABLE ${req.usable.minXNm} ${req.usable.minYNm} ${req.usable.maxXNm} ${req.usable.maxYNm}`,
  ];
  for (const o of req.obstacles) {
    lines.push(`OBS ${o.minXNm} ${o.minYNm} ${o.maxXNm} ${o.maxYNm}`);
  }
  for (const f of req.fixed) {
    lines.push(
      `FIXED\t${sanitizeTabField(f.label)}\t${f.bounds.minXNm}\t${f.bounds.minYNm}\t${f.bounds.maxXNm}\t${f.bounds.maxYNm}`,
    );
  }
  for (const p of req.parts) {
    lines.push(
      `APART\t${sanitizeTabField(p.ref)}\t` +
        `${p.envelope.minXNm}\t${p.envelope.minYNm}\t${p.envelope.maxXNm}\t${p.envelope.maxYNm}\t` +
        `${p.solid.minXNm}\t${p.solid.minYNm}\t${p.solid.maxXNm}\t${p.solid.maxYNm}`,
    );
  }
  lines.push('END');
  const out = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 10_000);
  if (!out.length) return [];
  const header = out[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_CLEARANCE ')) throw new Error(`Unexpected CLEARANCE header: ${header}`);
  const conflicts: RustClearanceConflictOutput[] = [];
  for (let i = 1; i < out.length; i++) {
    const cols = out[i].split('\t');
    if (cols[0] !== 'CONFLICT' || cols.length < 4) continue;
    const collidesWith = cols[2] ? cols[2].split(',').filter(Boolean) : [];
    const nearestFreeOffsetsMm = cols[3]
      ? cols[3]
          .split(',')
          .filter(Boolean)
          .map((pair) => {
            const [rx, uy] = pair.split(':').map(Number);
            return { rightMm: rx / 1000, upMm: uy / 1000 };
          })
          .filter((o) => Number.isFinite(o.rightMm) && Number.isFinite(o.upMm))
      : [];
    conflicts.push({ ref: cols[1], collidesWith, nearestFreeOffsetsMm });
  }
  return conflicts;
}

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

// ============================================================================
// V3.2 High-Speed Pure-Rust IPC (`TUNE_SINGLE`, `TUNE_DIFF`, `BUS_DIAG`)
// ============================================================================

export interface TuningZoneInput {
  bounds: BoundsNm;
  layer: number;
  refPlaneId: number;
  widthNm: number;
  selfGapNm: number;
  obstacleClearanceNm: number;
  miterNm: number;
  stepNm: number;
  heightStepNm: number;
  obstacles: BoundsNm[];
}

export interface TuneSingleRequestInput {
  net: string;
  start: PointNm;
  end: PointNm;
  fixedTailLenNm?: number;
  targetLenNm: number;
  tolNm: number;
  zone: TuningZoneInput;
  maxCandidates?: number;
}

export interface TuneSingleResultOutput {
  points: PointNm[];
  bumpsPlaced: number;
  candidatesChecked: number;
  totalLenLoNm: number;
  totalLenHiNm: number;
  totalLenMm: number;
  durationMs: number;
}

export interface TuneDiffRequestInput {
  pairName: string;
  posNet: string;
  negNet: string;
  posStart: PointNm;
  posEnd: PointNm;
  negStart: PointNm;
  negEnd: PointNm;
  posFixedTailNm?: number;
  negFixedTailNm?: number;
  targetLenNm: number;
  tolNm: number;
  maxSkewMm: number;
  minEdgeGapMm: number;
  maxEdgeGapMm: number;
  minParallelRatio: number;
  maxUncoupledSpanMm?: number;
  zone: TuningZoneInput;
  maxCandidates?: number;
}

export interface TuneDiffResultOutput {
  posPoints: PointNm[];
  negPoints: PointNm[];
  bumpsPlaced: number;
  candidatesChecked: number;
  deltaLenMm: number;
  parallelRatio: number;
  maxUncoupledSpanMm: number;
  commitReady: boolean;
  durationMs: number;
}

export interface BusLaneInput {
  id: string;
  net: string;
  startRank: number;
  endRank: number;
  startLayer: number;
  endLayer: number;
  isDiffPair?: boolean;
  startPolarityCw?: boolean;
  endPolarityCw?: boolean;
}

export interface BusCrossingDiagnosisOutput {
  laneCount: number;
  inversions: Array<[number, number]>;
  mandatoryPrecedences: Array<{ earlier: [number, number]; later: [number, number] }>;
  disjunctiveTriples: Array<{ middle: [number, number]; outerA: [number, number]; outerB: [number, number] }>;
  lisLength: number;
  allSameSide: boolean;
  twoLayerSameSideViaLowerBound: number | null;
  polaritySwapRequired: string[];
  planarBackboneLanes: string[];
  durationMs: number;
}

export async function tuneSingleWithRustWorker(
  req: TuneSingleRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneSingleResultOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const z = req.zone;
  const lines: string[] = [
    `TUNE_SINGLE ${z.layer} ${z.refPlaneId} ${z.widthNm} ${z.selfGapNm} ${z.obstacleClearanceNm} ${z.miterNm} ${z.stepNm} ${z.heightStepNm} ${req.maxCandidates ?? 6000}`,
    `ZONE ${z.bounds.minXNm} ${z.bounds.minYNm} ${z.bounds.maxXNm} ${z.bounds.maxYNm}`,
    `SPAN\t${sanitizeTabField(req.net)}\t${req.start.xNm}\t${req.start.yNm}\t${req.end.xNm}\t${req.end.yNm}\t${req.fixedTailLenNm ?? 0}\t${req.targetLenNm}\t${req.tolNm}`,
  ];
  for (const o of z.obstacles) {
    lines.push(`OBS ${o.minXNm} ${o.minYNm} ${o.maxXNm} ${o.maxYNm}`);
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  if (!frame.length) throw new Error('Empty TUNE_SINGLE frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_TUNE_SINGLE ')) throw new Error(`Unexpected TUNE_SINGLE header: ${frame[0]}`);
  const h = frame[0].slice('OK_TUNE_SINGLE '.length).trim().split(/\s+/).map(Number);
  const [declaredPts, bumpsPlaced, candidatesChecked, totalLenLoNm, totalLenHiNm, totalLenMm] = h;
  const points: PointNm[] = [];
  for (let i = 1; i < frame.length; i++) {
    if (frame[i].startsWith('PT ')) {
      const [xNm, yNm] = frame[i].slice(3).trim().split(/\s+/).map(Number);
      points.push({ xNm, yNm });
    }
  }
  if (points.length !== declaredPts) {
    throw new Error(`TUNE_SINGLE count mismatch: declared ${declaredPts}, parsed ${points.length}`);
  }
  return {
    points,
    bumpsPlaced,
    candidatesChecked,
    totalLenLoNm,
    totalLenHiNm,
    totalLenMm,
    durationMs: Date.now() - started,
  };
}

export async function tuneDiffPairWithRustWorker(
  req: TuneDiffRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneDiffResultOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const z = req.zone;
  const lines: string[] = [
    `TUNE_DIFF ${z.layer} ${z.refPlaneId} ${z.widthNm} ${z.selfGapNm} ${z.obstacleClearanceNm} ${z.miterNm} ${z.stepNm} ${z.heightStepNm} ${req.maxCandidates ?? 6000}`,
    `ZONE ${z.bounds.minXNm} ${z.bounds.minYNm} ${z.bounds.maxXNm} ${z.bounds.maxYNm}`,
    `PAIR\t${sanitizeTabField(req.pairName)}\t${sanitizeTabField(req.posNet)}\t${sanitizeTabField(req.negNet)}\t${req.posStart.xNm}\t${req.posStart.yNm}\t${req.posEnd.xNm}\t${req.posEnd.yNm}\t${req.negStart.xNm}\t${req.negStart.yNm}\t${req.negEnd.xNm}\t${req.negEnd.yNm}\t${req.posFixedTailNm ?? 0}\t${req.negFixedTailNm ?? 0}\t${req.targetLenNm}\t${req.tolNm}`,
    `LIMITS ${req.maxSkewMm} ${req.minEdgeGapMm} ${req.maxEdgeGapMm} ${req.minParallelRatio} ${req.maxUncoupledSpanMm ?? -1}`,
  ];
  for (const o of z.obstacles) {
    lines.push(`OBS ${o.minXNm} ${o.minYNm} ${o.maxXNm} ${o.maxYNm}`);
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  if (!frame.length) throw new Error('Empty TUNE_DIFF frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_TUNE_DIFF ')) throw new Error(`Unexpected TUNE_DIFF header: ${frame[0]}`);
  const h = frame[0].slice('OK_TUNE_DIFF '.length).trim().split(/\s+/).map(Number);
  const [decPos, decNeg, bumpsPlaced, candidatesChecked, deltaLenMm, parallelRatio, maxUncoupledSpanMm, commitInt] = h;
  const posPoints: PointNm[] = [];
  const negPoints: PointNm[] = [];
  for (let i = 1; i < frame.length; i++) {
    if (frame[i].startsWith('POS_PT ')) {
      const [xNm, yNm] = frame[i].slice(7).trim().split(/\s+/).map(Number);
      posPoints.push({ xNm, yNm });
    } else if (frame[i].startsWith('NEG_PT ')) {
      const [xNm, yNm] = frame[i].slice(7).trim().split(/\s+/).map(Number);
      negPoints.push({ xNm, yNm });
    }
  }
  if (posPoints.length !== decPos || negPoints.length !== decNeg) {
    throw new Error(`TUNE_DIFF count mismatch: declared (${decPos},${decNeg}), parsed (${posPoints.length},${negPoints.length})`);
  }
  return {
    posPoints,
    negPoints,
    bumpsPlaced,
    candidatesChecked,
    deltaLenMm,
    parallelRatio,
    maxUncoupledSpanMm,
    commitReady: commitInt === 1,
    durationMs: Date.now() - started,
  };
}

export async function diagnoseBusWindowWithRustWorker(
  lanes: readonly BusLaneInput[],
  availableLayers: readonly number[],
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<BusCrossingDiagnosisOutput> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) throw new Error('eda-core-cli binary unavailable');
  const lines: string[] = [`BUS_DIAG ${availableLayers.join(',')}`];
  for (const l of lanes) {
    lines.push(
      `LANE\t${sanitizeTabField(l.id)}\t${sanitizeTabField(l.net)}\t${l.startRank}\t${l.endRank}\t${l.startLayer}\t${l.endLayer}\t${l.isDiffPair ? 1 : 0}\t${l.startPolarityCw !== false ? 1 : 0}\t${l.endPolarityCw !== false ? 1 : 0}`,
    );
  }
  lines.push('END');
  const started = Date.now();
  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 10_000);
  if (!frame.length) throw new Error('Empty BUS_DIAG frame');
  if (frame[0].startsWith('ERR ')) throw new Error(frame[0].slice(4));
  if (!frame[0].startsWith('OK_BUS_DIAG ')) throw new Error(`Unexpected BUS_DIAG header: ${frame[0]}`);
  const h = frame[0].slice('OK_BUS_DIAG '.length).trim().split(/\s+/).map(Number);
  const [laneCount, decInv, decPrec, lisLength, sameSideInt, viaLbRaw, decPol, decPlanar, decDisjRaw] = h;
  const decDisj = h.length >= 9 ? decDisjRaw : 0;
  const inversions: Array<[number, number]> = [];
  const mandatoryPrecedences: Array<{ earlier: [number, number]; later: [number, number] }> = [];
  const disjunctiveTriples: Array<{ middle: [number, number]; outerA: [number, number]; outerB: [number, number] }> = [];
  const polaritySwapRequired: string[] = [];
  const planarBackboneLanes: string[] = [];
  for (let i = 1; i < frame.length; i++) {
    const line = frame[i];
    if (line.startsWith('INV ')) {
      const [a, b] = line.slice(4).trim().split(/\s+/).map(Number);
      inversions.push([a, b]);
    } else if (line.startsWith('PREC ')) {
      const [ei, ej, li, lj] = line.slice(5).trim().split(/\s+/).map(Number);
      mandatoryPrecedences.push({ earlier: [ei, ej], later: [li, lj] });
    } else if (line.startsWith('DISJ ')) {
      const [mi, mj, ai, aj, bi, bj] = line.slice(5).trim().split(/\s+/).map(Number);
      disjunctiveTriples.push({ middle: [mi, mj], outerA: [ai, aj], outerB: [bi, bj] });
    } else if (line.startsWith('POL_SWAP\t')) {
      polaritySwapRequired.push(line.slice('POL_SWAP\t'.length));
    } else if (line.startsWith('PLANAR\t')) {
      planarBackboneLanes.push(line.slice('PLANAR\t'.length));
    }
  }
  if (
    inversions.length !== decInv ||
    mandatoryPrecedences.length !== decPrec ||
    disjunctiveTriples.length !== decDisj ||
    polaritySwapRequired.length !== decPol ||
    planarBackboneLanes.length !== decPlanar
  ) {
    throw new Error('BUS_DIAG frame count mismatch');
  }
  return {
    laneCount,
    inversions,
    mandatoryPrecedences,
    disjunctiveTriples,
    lisLength,
    allSameSide: sameSideInt === 1,
    twoLayerSameSideViaLowerBound: viaLbRaw >= 0 ? viaLbRaw : null,
    polaritySwapRequired,
    planarBackboneLanes,
    durationMs: Date.now() - started,
  };
}

export async function solvePeripheralsWithRust(
  problem: PlacementProblem,
  opts: RustSolveOptions = {},
): Promise<{ engine: 'rust' | 'ts'; moves: Translation[]; durationMs: number }> {
  const { engine, solutions, durationMs } = await solvePeripheralsBatchWithRust([problem], opts);
  return { engine, moves: solutions[0] ?? [], durationMs };
}

// ---------------------------------------------------------------------------
// Rotation- & Layer-Aware Hard PCB Legalization (`LEGALIZE ... END` -> `pcb_legalize::project_pcb_layout`)
// ---------------------------------------------------------------------------

export interface RustLegalizePadInput {
  padId: string;
  net: string;
  offsetXNm: number;
  offsetYNm: number;
  isThroughHole?: boolean;
}

export interface RustLegalizeObstacleInput {
  id: string;
  bounds: BoundsNm;
  /** Bitmask: 1=Top, 2=Bottom, 3=Through */
  layerMask: number;
  blocksVia?: boolean;
}

export interface RustLegalizePartInput {
  id: string;
  proposedOrigin: PointNm;
  /** Discrete C_4 x Z_2 pose token `0..7` (`k + 4*b`) */
  proposedPose: number;
  /** Bitmask of statically legal poses (`bit z` allows pose `z`) */
  legalPoseMask: number;
  locked?: boolean;
  isThroughHole?: boolean;
  localCourtyard: BoundsNm;
  pads: RustLegalizePadInput[];
  allowBottomFlip?: boolean;
  targetPadId?: string;
  targetAnchorPt?: PointNm;
  /** 1=Top, 2=Bottom, 0=none */
  targetAnchorLayer?: number;
  maxTargetReachNm?: number;
}

export interface RustLegalizeRequestInput {
  usable: BoundsNm;
  /** Optional exact board outer polygon vertices in nm (for chamfered / rounded / irregular outlines). */
  outerPolygon?: PointNm[];
  /** Optional interior board cutouts / holes in nm. */
  holes?: PointNm[][];
  edgeClearanceNm: number;
  partClearanceNm: number;
  gridNm: number;
  gridOrigin?: PointNm;
  viaRadiusNm?: number;
  viaClearanceNm?: number;
  searchRadiusNm?: number;
  maxCandidatesPerPart?: number;
  maxTotalChecks?: number;
  obstacles: RustLegalizeObstacleInput[];
  parts: RustLegalizePartInput[];
}

export interface RustLegalizedPoseOutput {
  id: string;
  origin: PointNm;
  pose: number;
  worldCourtyard: BoundsNm;
  layerMask: number;
  viaWitness?: PointNm;
}

export interface RustLegalizeResultOutput {
  status: 'feasible' | 'no_legal' | 'budget_exceeded' | 'unsupported';
  checksUsed: number;
  placements: RustLegalizedPoseOutput[];
  violations: string[];
  durationMs: number;
}

/**
 * Run pure safe-Rust `pcb_legalize::project_pcb_layout` via the persistent `eda-core-cli` worker.
 * Returns `null` when the Rust binary is unavailable (caller may fall back to TS verifier/legalizer).
 */
export async function legalizePcbLayoutWithRustWorker(
  req: RustLegalizeRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<RustLegalizeResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const gox = req.gridOrigin?.xNm ?? 0;
  const goy = req.gridOrigin?.yNm ?? 0;
  const lines: string[] = [
    `LEGALIZE ${Math.round(req.edgeClearanceNm)} ${Math.round(req.partClearanceNm)} ${Math.round(req.gridNm)} ` +
      `${Math.round(gox)} ${Math.round(goy)} ${Math.round(req.viaRadiusNm ?? 225_000)} ${Math.round(req.viaClearanceNm ?? 150_000)} ` +
      `${Math.round(req.searchRadiusNm ?? 6_000_000)} ${Math.round(req.maxCandidatesPerPart ?? 512)} ${Math.round(req.maxTotalChecks ?? 40_000)}`,
    `USABLE ${Math.round(req.usable.minXNm)} ${Math.round(req.usable.minYNm)} ${Math.round(req.usable.maxXNm)} ${Math.round(req.usable.maxYNm)}`,
  ];
  if (req.outerPolygon && req.outerPolygon.length >= 3) {
    const validOuter = req.outerPolygon.every((pt) => Number.isFinite(pt.xNm) && Number.isFinite(pt.yNm));
    if (validOuter) {
      const coords = req.outerPolygon
        .flatMap((pt) => [String(Math.round(pt.xNm)), String(Math.round(pt.yNm))])
        .join('\t');
      lines.push(`BPOLY\t${coords}`);
    }
  }
  for (const hole of req.holes ?? []) {
    if (hole.length >= 3 && hole.every((pt) => Number.isFinite(pt.xNm) && Number.isFinite(pt.yNm))) {
      const coords = hole
        .flatMap((pt) => [String(Math.round(pt.xNm)), String(Math.round(pt.yNm))])
        .join('\t');
      lines.push(`BHOLE\t${coords}`);
    }
  }
  for (const o of req.obstacles) {
    lines.push(
      `LOBS\t${sanitizeTabField(o.id)}\t${Math.round(o.bounds.minXNm)}\t${Math.round(o.bounds.minYNm)}\t` +
        `${Math.round(o.bounds.maxXNm)}\t${Math.round(o.bounds.maxYNm)}\t${o.layerMask}\t${o.blocksVia ? 1 : 0}`,
    );
  }
  for (const p of req.parts) {
    lines.push(
      `LPART\t${sanitizeTabField(p.id)}\t${Math.round(p.proposedOrigin.xNm)}\t${Math.round(p.proposedOrigin.yNm)}\t` +
        `${p.proposedPose & 7}\t${p.legalPoseMask & 0xff}\t${p.locked ? 1 : 0}\t${p.isThroughHole ? 1 : 0}\t` +
        `${Math.round(p.localCourtyard.minXNm)}\t${Math.round(p.localCourtyard.minYNm)}\t` +
        `${Math.round(p.localCourtyard.maxXNm)}\t${Math.round(p.localCourtyard.maxYNm)}\t` +
        `${p.allowBottomFlip ? 1 : 0}\t${sanitizeTabField(p.targetPadId || '-')}\t` +
        `${p.targetAnchorPt ? Math.round(p.targetAnchorPt.xNm) : '-'}\t` +
        `${p.targetAnchorPt ? Math.round(p.targetAnchorPt.yNm) : '-'}\t` +
        `${p.targetAnchorLayer ?? 0}\t${p.maxTargetReachNm !== undefined ? Math.round(p.maxTargetReachNm) : '-'}`,
    );
    for (const pad of p.pads) {
      lines.push(
        `LPAD\t${sanitizeTabField(p.id)}\t${sanitizeTabField(pad.padId)}\t${sanitizeTabField(pad.net)}\t` +
          `${Math.round(pad.offsetXNm)}\t${Math.round(pad.offsetYNm)}\t${pad.isThroughHole ? 1 : 0}`,
      );
    }
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 10_000);
  if (!frame.length) throw new Error('Empty LEGALIZE response from eda-core');
  const header = frame[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_LEGALIZE ')) throw new Error(`Unexpected LEGALIZE header: ${header}`);
  const hParts = header.slice('OK_LEGALIZE '.length).trim().split(/\s+/);
  const rawSt = hParts[0];
  const status: RustLegalizeResultOutput['status'] =
    rawSt === 'feasible' || rawSt === 'no_legal' || rawSt === 'budget_exceeded' ? rawSt : 'unsupported';
  const checksUsed = Number(hParts[1] ?? 0);

  const placements: RustLegalizedPoseOutput[] = [];
  const violations: string[] = [];
  for (let i = 1; i < frame.length; i++) {
    const line = frame[i];
    if (line.startsWith('LPOSE\t')) {
      const c = line.split('\t');
      if (c.length < 10) continue;
      const vx = c[10]?.trim();
      const vy = c[11]?.trim();
      placements.push({
        id: c[1],
        origin: { xNm: Number(c[2]), yNm: Number(c[3]) },
        pose: Number(c[4]),
        worldCourtyard: {
          minXNm: Number(c[5]),
          minYNm: Number(c[6]),
          maxXNm: Number(c[7]),
          maxYNm: Number(c[8]),
        },
        layerMask: Number(c[9]),
        ...(vx && vy ? { viaWitness: { xNm: Number(vx), yNm: Number(vy) } } : {}),
      });
    } else if (line.startsWith('LVIOL\t')) {
      violations.push(line.slice('LVIOL\t'.length));
    }
  }
  return {
    status,
    checksUsed,
    placements,
    violations,
    durationMs: Date.now() - started,
  };
}

// ============================================================================
// Deep #1: Multi-Layer Bus Topological Planning (`BUS_PLAN`) & Stackup-Aware
// Femtosecond Group Length Tuning (`TUNE_BUS`)
// ============================================================================

export interface BusPlanFrameInput {
  originXNm: number;
  originYNm: number;
  /** Q30 unit direction vector along bus longitudinal axis (default 1073741824 = 1.0). */
  dirXQ30: number;
  dirYQ30: number;
  /** Q30 unit normal vector perpendicular to bus axis (default 1073741824 = 1.0). */
  normalXQ30: number;
  normalYQ30: number;
  uMinNm: number;
  uMaxNm: number;
  sourceEscapeBandNm: number;
  destinationEndMarginNm: number;
  pairPitchNm: number;
}

export type U64WireValue = number | bigint | string;

const U64_MAX_BIGINT = (1n << 64n) - 1n;

function formatU64WireValue(val: U64WireValue, fieldName: string): string {
  if (typeof val === 'bigint') {
    if (val < 0n || val > U64_MAX_BIGINT) {
      throw new Error(`${fieldName}: u64 out of range (${val.toString()})`);
    }
    return val.toString(10);
  }
  if (typeof val === 'string') {
    const t = val.trim();
    if (!/^\d+$/.test(t)) {
      throw new Error(`${fieldName}: invalid u64 decimal string "${val}"`);
    }
    const bi = BigInt(t);
    if (bi > U64_MAX_BIGINT) {
      throw new Error(`${fieldName}: u64 exceeds 2^64-1 (${t})`);
    }
    return bi.toString(10);
  }
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || !Number.isInteger(val) || val < 0 || !Number.isSafeInteger(val)) {
      throw new Error(`${fieldName}: number must be a non-negative safe integer (use bigint or decimal string for >2^53-1), got ${val}`);
    }
    return String(val);
  }
  throw new Error(`${fieldName}: unsupported u64 value type`);
}

function parseStrictFiniteNumber(tok: string | undefined, context: string): number {
  if (tok === undefined || tok.trim() === '') {
    throw new Error(`${context}: missing numeric token`);
  }
  const n = Number(tok);
  if (!Number.isFinite(n)) {
    throw new Error(`${context}: expected finite number, got "${tok}"`);
  }
  return n;
}

function parseStrictNonNegInt(tok: string | undefined, context: string): number {
  if (tok === undefined || !/^\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected strict non-negative integer, got "${tok ?? ''}"`);
  }
  const n = Number(tok.trim());
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${context}: integer out of safe range, got "${tok}"`);
  }
  return n;
}

const I128_MIN_BIGINT = -(1n << 127n);
const I128_MAX_BIGINT = (1n << 127n) - 1n;

function parseStrictI128Token(
  tok: string | undefined,
  context: string,
  opts: { nonNegative?: boolean } = {},
): { str: string; bigint: bigint; num: number; safeInteger: boolean } {
  if (tok === undefined || !/^-?\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected strict decimal integer (i128), got "${tok ?? ''}"`);
  }
  const bi = BigInt(tok.trim());
  if (bi < I128_MIN_BIGINT || bi > I128_MAX_BIGINT) {
    throw new Error(`${context}: i128 overflow "${tok}"`);
  }
  if (opts.nonNegative && bi < 0n) {
    throw new Error(`${context}: expected non-negative i128 integer, got "${tok}"`);
  }
  const safeInteger = bi >= BigInt(Number.MIN_SAFE_INTEGER) && bi <= BigInt(Number.MAX_SAFE_INTEGER);
  return {
    str: bi.toString(10),
    bigint: bi,
    num: Number(bi),
    safeInteger,
  };
}

function parseStrictU64Token(tok: string | undefined, context: string): { u64: string; num: number } {
  if (tok === undefined || !/^\d+$/.test(tok.trim())) {
    throw new Error(`${context}: expected unsigned decimal u64 integer, got "${tok ?? ''}"`);
  }
  const bi = BigInt(tok.trim());
  if (bi > U64_MAX_BIGINT) {
    throw new Error(`${context}: u64 overflow "${tok}"`);
  }
  return { u64: bi.toString(10), num: Number(bi) };
}

export interface BusPlanLaneInput {
  laneId: string;
  net: string;
  startRank: number;
  endRank: number;
  startLayer: number;
  endLayer: number;
  isDiffPair?: boolean;
  startPolarityCw?: boolean;
  endPolarityCw?: boolean;
  allowedLayerMask?: U64WireValue;
}

export interface BusPlanRequestInput {
  version?: number;
  gridNm: number;
  pitchNm: number;
  laneWidthNm: number;
  clearanceNm: number;
  viaDiameterNm: number;
  viaHoleNm: number;
  viaGapNm: number;
  maxCrossingStates?: number;
  maxLayerStates?: number;
  maxBackbones?: number;
  routerGridNm?: number;
  sameLaneViaGapNm?: number;
  availableLayers: number[];
  frame: BusPlanFrameInput;
  lanes: BusPlanLaneInput[];
  crossingWindows?: Array<{ i: number; j: number; uLoNm: number; uHiNm: number }>;
  fixedKeepouts?: Array<{ layer: number; bounds: BoundsNm }>;
  viaKeepouts?: BoundsNm[];
  maxChangesPerLane?: number;
  globalAllowedLayerMask?: U64WireValue;
}

export interface BusPlanRunOutput {
  ordinal: number;
  uLoNm: number;
  uHiNm: number;
  offsetNm: number;
  layer: number;
}

export interface BusPlanLaneOutput {
  laneId: string;
  backbone: boolean;
  allowedLayerMask: number;
  /** Exact decimal u64 representation (never loses precision above 2^53-1). */
  allowedLayerMaskU64?: string;
  runCount: number;
  viaCount: number;
  runs: BusPlanRunOutput[];
}

export interface BusPlanCrossingOutput {
  i: number;
  j: number;
  uNm: number;
  staticLane: number;
  movingLane: number;
  layerI: number;
  layerJ: number;
}

export interface BusPlanViaOutput {
  laneId: string;
  ordinal: number;
  uNm: number;
  xNm: number;
  yNm: number;
  fromLayer: number;
  toLayer: number;
  radiusNm: number;
  pairBarrelOffsetNm: number;
  hard: boolean;
}

export interface BusPlanCorridorHint {
  connectionId: string;
  layer: number;
  bounds: BoundsNm;
  hard: boolean;
  penalty: number;
}

export interface BusPlanMaskHint {
  connectionId: string;
  uLoNm: number;
  uHiNm: number;
  allowedMask: number;
  /** Exact decimal u64 representation (never loses precision above 2^53-1). */
  allowedMaskU64?: string;
  wrongLayerPenalty: number;
}

export interface BusPlanViaHint {
  connectionId: string;
  ordinal: number;
  xNm: number;
  yNm: number;
  fromLayer: number;
  toLayer: number;
  radiusNm: number;
  hard: boolean;
}

export interface BusPlanResultOutput {
  ok: true;
  laneCount: number;
  crossingCount: number;
  layerChanges: number;
  physicalBarrels: number;
  lowerBoundVias: number;
  objectiveValue: number;
  crossingStates: number;
  layerStates: number;
  optimalityProved: boolean;
  permutation: number[];
  planarBackbone: string[];
  lanes: BusPlanLaneOutput[];
  crossings: BusPlanCrossingOutput[];
  vias: BusPlanViaOutput[];
  planCorridors: BusPlanCorridorHint[];
  planMasks: BusPlanMaskHint[];
  planVias: BusPlanViaHint[];
  durationMs: number;
}

/**
 * Run pure safe-Rust Deep #1 multi-layer bus topological planner (`BUS_PLAN`).
 * Returns `null` when `eda-core-cli` is unavailable.
 */
export async function runBusPlanRust(
  req: BusPlanRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<BusPlanResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const ver = req.version ?? 2;
  const headerParts = [
    'BUS_PLAN',
    ver,
    Math.round(req.gridNm),
    Math.round(req.pitchNm),
    Math.round(req.laneWidthNm),
    Math.round(req.clearanceNm),
    Math.round(req.viaDiameterNm),
    Math.round(req.viaHoleNm),
    Math.round(req.viaGapNm),
    Math.round(req.maxCrossingStates ?? 10_000),
    Math.round(req.maxLayerStates ?? 50_000),
    Math.round(req.maxBackbones ?? 16),
  ];
  if (req.routerGridNm !== undefined || req.sameLaneViaGapNm !== undefined) {
    headerParts.push(Math.round(req.routerGridNm ?? 25_000));
    if (req.sameLaneViaGapNm !== undefined) {
      headerParts.push(Math.round(req.sameLaneViaGapNm));
    }
  }
  const f = req.frame;
  const lines: string[] = [
    headerParts.join(' '),
    `LAYERS\t${req.availableLayers.map((l) => Math.round(l)).join(',')}`,
    `FRAME\t${Math.round(f.originXNm)}\t${Math.round(f.originYNm)}\t${Math.round(f.dirXQ30)}\t${Math.round(f.dirYQ30)}\t` +
      `${Math.round(f.normalXQ30)}\t${Math.round(f.normalYQ30)}\t${Math.round(f.uMinNm)}\t${Math.round(f.uMaxNm)}\t` +
      `${Math.round(f.sourceEscapeBandNm)}\t${Math.round(f.destinationEndMarginNm)}\t${Math.round(f.pairPitchNm)}`,
  ];
  for (const lane of req.lanes) {
    const base =
      `LANE\t${sanitizeTabField(lane.laneId)}\t${sanitizeTabField(lane.net)}\t${Math.round(lane.startRank)}\t` +
      `${Math.round(lane.endRank)}\t${Math.round(lane.startLayer)}\t${Math.round(lane.endLayer)}\t` +
      `${lane.isDiffPair ? 1 : 0}\t${lane.startPolarityCw === false ? 0 : 1}\t${lane.endPolarityCw === false ? 0 : 1}`;
    lines.push(
      lane.allowedLayerMask !== undefined
        ? `${base}\t${formatU64WireValue(lane.allowedLayerMask, `lane(${lane.laneId}).allowedLayerMask`)}`
        : base,
    );
  }
  for (const w of req.crossingWindows ?? []) {
    lines.push(`WINDOW\t${Math.round(w.i)}\t${Math.round(w.j)}\t${Math.round(w.uLoNm)}\t${Math.round(w.uHiNm)}`);
  }
  for (const k of req.fixedKeepouts ?? []) {
    lines.push(
      `KEEP\t${Math.round(k.layer)}\t${Math.round(k.bounds.minXNm)}\t${Math.round(k.bounds.minYNm)}\t` +
        `${Math.round(k.bounds.maxXNm)}\t${Math.round(k.bounds.maxYNm)}`,
    );
  }
  for (const vk of req.viaKeepouts ?? []) {
    lines.push(
      `VIA_KEEP\t${Math.round(vk.minXNm)}\t${Math.round(vk.minYNm)}\t${Math.round(vk.maxXNm)}\t${Math.round(vk.maxYNm)}`,
    );
  }
  if (req.maxChangesPerLane !== undefined || req.globalAllowedLayerMask !== undefined) {
    const gMask =
      req.globalAllowedLayerMask !== undefined
        ? formatU64WireValue(req.globalAllowedLayerMask, 'globalAllowedLayerMask')
        : '0';
    lines.push(`VIA_RULE\t${Math.round(req.maxChangesPerLane ?? 3)}\t${gMask}`);
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  return parseBusPlanResponseFrame(frame, Date.now() - started);
}

/**
 * Strict parser for `OK_BUS_PLAN` frames (P2-05):
 * validates header width, exact column counts, u64 masks, unique lane IDs, no orphan RUNs, and declared record counts.
 */
export function parseBusPlanResponseFrame(frame: readonly string[], durationMs = 0): BusPlanResultOutput {
  if (!frame.length) throw new Error('Empty BUS_PLAN response from eda-core');
  const head = frame[0];
  if (head.startsWith('ERR ')) throw new Error(head.slice(4));
  if (!head.startsWith('OK_BUS_PLAN ')) throw new Error(`Unexpected BUS_PLAN header: ${head}`);
  const hTokens = head.slice('OK_BUS_PLAN '.length).trim().split(/\s+/).filter(Boolean);
  if (hTokens.length !== 9) {
    throw new Error(`Malformed OK_BUS_PLAN header (line 1): expected 9 fields, got ${hTokens.length}`);
  }
  const laneCount = parseStrictNonNegInt(hTokens[0], 'OK_BUS_PLAN.laneCount');
  const crossingCount = parseStrictNonNegInt(hTokens[1], 'OK_BUS_PLAN.crossingCount');
  const layerChanges = parseStrictNonNegInt(hTokens[2], 'OK_BUS_PLAN.layerChanges');
  const physicalBarrels = parseStrictNonNegInt(hTokens[3], 'OK_BUS_PLAN.physicalBarrels');
  const lowerBoundVias = parseStrictNonNegInt(hTokens[4], 'OK_BUS_PLAN.lowerBoundVias');
  const objectiveValue = parseStrictFiniteNumber(hTokens[5], 'OK_BUS_PLAN.objectiveValue');
  const crossingStates = parseStrictNonNegInt(hTokens[6], 'OK_BUS_PLAN.crossingStates');
  const layerStates = parseStrictNonNegInt(hTokens[7], 'OK_BUS_PLAN.layerStates');
  const optFlag = parseStrictNonNegInt(hTokens[8], 'OK_BUS_PLAN.optimalityProved');
  if (optFlag !== 0 && optFlag !== 1) {
    throw new Error(`Malformed OK_BUS_PLAN header (line 1): optimalityProved must be 0 or 1, got ${optFlag}`);
  }

  const permutation: number[] = [];
  const seenPermIdx = new Set<number>();
  const planarBackbone: string[] = [];
  const lanes: BusPlanLaneOutput[] = [];
  const laneMap = new Map<string, BusPlanLaneOutput>();
  const crossings: BusPlanCrossingOutput[] = [];
  const vias: BusPlanViaOutput[] = [];
  const planCorridors: BusPlanCorridorHint[] = [];
  const planMasks: BusPlanMaskHint[] = [];
  const planVias: BusPlanViaHint[] = [];

  for (let i = 1; i < frame.length; i++) {
    const lineNo = i + 1;
    const c = frame[i].split('\t');
    const tag = c[0];
    if (tag === 'PERM') {
      if (c.length !== 3) throw new Error(`BUS_PLAN line ${lineNo}: PERM expected 3 columns, got ${c.length}`);
      const idx = parseStrictNonNegInt(c[1], `line ${lineNo} PERM.idx`);
      const val = parseStrictNonNegInt(c[2], `line ${lineNo} PERM.val`);
      if (seenPermIdx.has(idx)) throw new Error(`BUS_PLAN line ${lineNo}: duplicate PERM index ${idx}`);
      seenPermIdx.add(idx);
      permutation[idx] = val;
    } else if (tag === 'BACKBONE') {
      if (c.length !== 2 || !c[1]) throw new Error(`BUS_PLAN line ${lineNo}: BACKBONE expected 2 columns`);
      planarBackbone.push(c[1]);
    } else if (tag === 'LANE_PLAN') {
      if (c.length !== 6) throw new Error(`BUS_PLAN line ${lineNo}: LANE_PLAN expected 6 columns, got ${c.length}`);
      if (!c[1]) throw new Error(`BUS_PLAN line ${lineNo}: empty LANE_PLAN laneId`);
      if (laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: duplicate LANE_PLAN laneId "${c[1]}"`);
      if (c[2] !== '0' && c[2] !== '1') throw new Error(`BUS_PLAN line ${lineNo}: invalid LANE_PLAN backbone flag "${c[2]}"`);
      const mask = parseStrictU64Token(c[3], `line ${lineNo} LANE_PLAN.allowedLayerMask`);
      const entry: BusPlanLaneOutput = {
        laneId: c[1],
        backbone: c[2] === '1',
        allowedLayerMask: mask.num,
        allowedLayerMaskU64: mask.u64,
        runCount: parseStrictNonNegInt(c[4], `line ${lineNo} LANE_PLAN.runCount`),
        viaCount: parseStrictNonNegInt(c[5], `line ${lineNo} LANE_PLAN.viaCount`),
        runs: [],
      };
      lanes.push(entry);
      laneMap.set(entry.laneId, entry);
    } else if (tag === 'RUN') {
      if (c.length !== 7) throw new Error(`BUS_PLAN line ${lineNo}: RUN expected 7 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`BUS_PLAN line ${lineNo}: orphan RUN for unknown laneId "${c[1]}"`);
      parent.runs.push({
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} RUN.ordinal`),
        uLoNm: parseStrictFiniteNumber(c[3], `line ${lineNo} RUN.uLoNm`),
        uHiNm: parseStrictFiniteNumber(c[4], `line ${lineNo} RUN.uHiNm`),
        offsetNm: parseStrictFiniteNumber(c[5], `line ${lineNo} RUN.offsetNm`),
        layer: parseStrictFiniteNumber(c[6], `line ${lineNo} RUN.layer`),
      });
    } else if (tag === 'CROSS') {
      if (c.length !== 8) throw new Error(`BUS_PLAN line ${lineNo}: CROSS expected 8 columns, got ${c.length}`);
      crossings.push({
        i: parseStrictNonNegInt(c[1], `line ${lineNo} CROSS.i`),
        j: parseStrictNonNegInt(c[2], `line ${lineNo} CROSS.j`),
        uNm: parseStrictFiniteNumber(c[3], `line ${lineNo} CROSS.uNm`),
        staticLane: parseStrictNonNegInt(c[4], `line ${lineNo} CROSS.staticLane`),
        movingLane: parseStrictNonNegInt(c[5], `line ${lineNo} CROSS.movingLane`),
        layerI: parseStrictFiniteNumber(c[6], `line ${lineNo} CROSS.layerI`),
        layerJ: parseStrictFiniteNumber(c[7], `line ${lineNo} CROSS.layerJ`),
      });
    } else if (tag === 'VIA') {
      if (c.length !== 11) throw new Error(`BUS_PLAN line ${lineNo}: VIA expected 11 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan VIA for unknown laneId "${c[1]}"`);
      vias.push({
        laneId: c[1],
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} VIA.ordinal`),
        uNm: parseStrictFiniteNumber(c[3], `line ${lineNo} VIA.uNm`),
        xNm: parseStrictFiniteNumber(c[4], `line ${lineNo} VIA.xNm`),
        yNm: parseStrictFiniteNumber(c[5], `line ${lineNo} VIA.yNm`),
        fromLayer: parseStrictFiniteNumber(c[6], `line ${lineNo} VIA.fromLayer`),
        toLayer: parseStrictFiniteNumber(c[7], `line ${lineNo} VIA.toLayer`),
        radiusNm: parseStrictFiniteNumber(c[8], `line ${lineNo} VIA.radiusNm`),
        pairBarrelOffsetNm: parseStrictFiniteNumber(c[9], `line ${lineNo} VIA.pairBarrelOffsetNm`),
        hard: c[10] === '1',
      });
    } else if (tag === 'PLAN_CORRIDOR') {
      if (c.length !== 9) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_CORRIDOR expected 9 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_CORRIDOR for unknown laneId "${c[1]}"`);
      planCorridors.push({
        connectionId: c[1],
        layer: parseStrictFiniteNumber(c[2], `line ${lineNo} PLAN_CORRIDOR.layer`),
        bounds: {
          minXNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_CORRIDOR.minXNm`),
          minYNm: parseStrictFiniteNumber(c[4], `line ${lineNo} PLAN_CORRIDOR.minYNm`),
          maxXNm: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_CORRIDOR.maxXNm`),
          maxYNm: parseStrictFiniteNumber(c[6], `line ${lineNo} PLAN_CORRIDOR.maxYNm`),
        },
        hard: c[7] === '1',
        penalty: parseStrictFiniteNumber(c[8], `line ${lineNo} PLAN_CORRIDOR.penalty`),
      });
    } else if (tag === 'PLAN_MASK') {
      if (c.length !== 6) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_MASK expected 6 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_MASK for unknown laneId "${c[1]}"`);
      const mask = parseStrictU64Token(c[4], `line ${lineNo} PLAN_MASK.allowedMask`);
      planMasks.push({
        connectionId: c[1],
        uLoNm: parseStrictFiniteNumber(c[2], `line ${lineNo} PLAN_MASK.uLoNm`),
        uHiNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_MASK.uHiNm`),
        allowedMask: mask.num,
        allowedMaskU64: mask.u64,
        wrongLayerPenalty: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_MASK.wrongLayerPenalty`),
      });
    } else if (tag === 'PLAN_VIA') {
      if (c.length !== 9) throw new Error(`BUS_PLAN line ${lineNo}: PLAN_VIA expected 9 columns, got ${c.length}`);
      if (!laneMap.has(c[1])) throw new Error(`BUS_PLAN line ${lineNo}: orphan PLAN_VIA for unknown laneId "${c[1]}"`);
      planVias.push({
        connectionId: c[1],
        ordinal: parseStrictNonNegInt(c[2], `line ${lineNo} PLAN_VIA.ordinal`),
        xNm: parseStrictFiniteNumber(c[3], `line ${lineNo} PLAN_VIA.xNm`),
        yNm: parseStrictFiniteNumber(c[4], `line ${lineNo} PLAN_VIA.yNm`),
        fromLayer: parseStrictFiniteNumber(c[5], `line ${lineNo} PLAN_VIA.fromLayer`),
        toLayer: parseStrictFiniteNumber(c[6], `line ${lineNo} PLAN_VIA.toLayer`),
        radiusNm: parseStrictFiniteNumber(c[7], `line ${lineNo} PLAN_VIA.radiusNm`),
        hard: c[8] === '1',
      });
    } else {
      throw new Error(`BUS_PLAN line ${lineNo}: unexpected tag "${tag}"`);
    }
  }

  if (lanes.length !== laneCount) {
    throw new Error(`BUS_PLAN frame count mismatch: header laneCount=${laneCount}, received ${lanes.length} LANE_PLAN rows`);
  }
  if (crossings.length !== crossingCount) {
    throw new Error(`BUS_PLAN frame count mismatch: header crossingCount=${crossingCount}, received ${crossings.length} CROSS rows`);
  }
  for (const lane of lanes) {
    if (lane.runs.length !== lane.runCount) {
      throw new Error(`BUS_PLAN lane "${lane.laneId}" runCount mismatch: declared ${lane.runCount}, received ${lane.runs.length} RUN rows`);
    }
  }

  return {
    ok: true,
    laneCount,
    crossingCount,
    layerChanges,
    physicalBarrels,
    lowerBoundVias,
    objectiveValue,
    crossingStates,
    layerStates,
    optimalityProved: optFlag === 1,
    permutation,
    planarBackbone,
    lanes,
    crossings,
    vias,
    planCorridors,
    planMasks,
    planVias,
    durationMs,
  };
}

export type JlcpcbStackupPresetName = 'jlc_2l' | 'jlc_4l_7628' | 'jlc_4l_3313' | 'jlc_6l_3313';
export type LayerPropagationKindName = 'microstrip' | 'stripline' | 'dual_stripline' | 'cpw';

export interface TuneBusStackupLayerInput {
  layerId: number;
  kind: LayerPropagationKindName;
  delayLoFsPerMm: number;
  delayHiFsPerMm: number;
  zElevationNm: number;
}

export interface TuneBusViaModelInput {
  barrelFsPerMm: number;
  padCapFs: number;
  stubExtraFsPerMm: number;
  maxStubNm: number;
}

export type TuneBusTargetInput =
  | { mode: 'explicit'; targetFs: U64WireValue; tolFs: U64WireValue }
  | { mode: 'auto_slowest'; headroomFs: U64WireValue; tolFs: U64WireValue }
  | { mode: 'ref_lane'; refLaneIndex: number; offsetFs: number; tolFs: U64WireValue };

export interface TuneBusRegionInput {
  regionId: number;
  layer: number;
  bounds: BoundsNm;
  neighborLanes: number[];
  obstacles?: BoundsNm[];
}

export interface TuneBusFixedRunInput {
  leg: 'S' | 'P' | 'N';
  layer: number;
  lenLoNm: number;
  lenHiNm: number;
}

export interface TuneBusFixedViaInput {
  leg: 'S' | 'P' | 'N';
  fromLayer: number;
  toLayer: number;
  unusedStubNm: number;
}

export type TuneBusLaneInput =
  | {
      kind: 'single';
      laneId: string;
      net: string;
      tuneLayer: number;
      refPlaneId: number;
      widthNm: number;
      selfGapNm: number;
      miterNm: number;
      stepNm: number;
      heightStepNm: number;
      start: PointNm;
      end: PointNm;
      fixedRuns?: TuneBusFixedRunInput[];
      fixedVias?: TuneBusFixedViaInput[];
    }
  | {
      kind: 'diff_pair';
      laneId: string;
      pairName: string;
      posNet: string;
      negNet: string;
      tuneLayer: number;
      refPlaneId: number;
      widthNm: number;
      selfGapNm: number;
      miterNm: number;
      stepNm: number;
      heightStepNm: number;
      posStart: PointNm;
      posEnd: PointNm;
      negStart: PointNm;
      negEnd: PointNm;
      maxIntraSkewFs: number;
      minEdgeGapMm: number;
      maxEdgeGapMm: number;
      minParallelRatio: number;
      maxUncoupledSpanMm?: number;
      fixedRuns?: TuneBusFixedRunInput[];
      fixedVias?: TuneBusFixedViaInput[];
    };

export interface TuneBusRequestInput {
  groupName: string;
  interLaneClearanceNm: number;
  obstacleClearanceNm: number;
  maxCandidatesPerLane?: number;
  stackupPreset?: JlcpcbStackupPresetName;
  stackupLayers?: TuneBusStackupLayerInput[];
  viaModel?: TuneBusViaModelInput;
  target: TuneBusTargetInput;
  regions: TuneBusRegionInput[];
  lanes: TuneBusLaneInput[];
}

export interface TuneBusSlotOutput {
  regionId: number;
  splitMode: 'exclusive' | 'y_fence' | 'x_fence';
  arg: number;
  guardNm: number;
  capacityFs: number;
  /** Exact decimal i128 string representation of `capacityFs` (V2-P2-04). */
  capacityFsStr: string;
}

export interface TuneBusLaneOutput {
  laneId: string;
  achievedDelayLoFs: number;
  /** Exact decimal i128 string representation of `achievedDelayLoFs`. */
  achievedDelayLoFsStr: string;
  achievedDelayHiFs: number;
  /** Exact decimal i128 string representation of `achievedDelayHiFs`. */
  achievedDelayHiFsStr: string;
  bumpsPlaced: number;
  posPoints: PointNm[];
  negPoints: PointNm[];
}

export interface TuneBusResultOutput {
  ok: true;
  laneCount: number;
  targetDelayFs: number;
  /** Exact decimal i128 string representation of `targetDelayFs` (never loses precision above 2^53-1). */
  targetDelayFsStr: string;
  tolFs: number;
  /** Exact decimal i128 string representation of `tolFs`. */
  toleranceFsStr: string;
  /** Alias for `toleranceFsStr`. */
  tolFsStr: string;
  maxGroupSkewFs: number;
  /** Exact decimal i128 string representation of `maxGroupSkewFs`. */
  maxSkewFsStr: string;
  /** Alias for `maxSkewFsStr`. */
  maxGroupSkewFsStr: string;
  peakUtilizationPermille: number;
  slots: TuneBusSlotOutput[];
  lanes: TuneBusLaneOutput[];
  durationMs: number;
}

/**
 * Run pure safe-Rust Deep #1 stackup-aware femtosecond group delay tuning (`TUNE_BUS`),
 * supporting JLCPCB 2L/4L/6L stackup presets (`jlc_2l`, `jlc_4l_7628`, `jlc_4l_3313`, `jlc_6l_3313`).
 */
export async function runTuneBusRust(
  req: TuneBusRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<TuneBusResultOutput | null> {
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return null;
  const started = Date.now();
  const groupSafe = sanitizeTabField(req.groupName).replace(/\s+/g, '_') || 'BUS_GROUP';
  const lines: string[] = [
    `TUNE_BUS ${groupSafe} ${Math.round(req.interLaneClearanceNm)} ${Math.round(req.obstacleClearanceNm)} ${Math.round(req.maxCandidatesPerLane ?? 8000)}`,
  ];
  if (req.stackupPreset) {
    lines.push(`STACKUP_PRESET\t${req.stackupPreset}`);
  }
  for (const sl of req.stackupLayers ?? []) {
    lines.push(
      `STACKUP_LAYER\t${Math.round(sl.layerId)}\t${sl.kind}\t${Math.round(sl.delayLoFsPerMm)}\t${Math.round(sl.delayHiFsPerMm)}\t${Math.round(sl.zElevationNm)}`,
    );
  }
  if (req.viaModel) {
    const vm = req.viaModel;
    lines.push(
      `VIA_MODEL\t${Math.round(vm.barrelFsPerMm)}\t${Math.round(vm.padCapFs)}\t${Math.round(vm.stubExtraFsPerMm)}\t${Math.round(vm.maxStubNm)}`,
    );
  }
  if (req.target.mode === 'explicit') {
    lines.push(
      `TARGET\texplicit\t${formatU64WireValue(req.target.targetFs, 'target.targetFs')}\t0\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  } else if (req.target.mode === 'auto_slowest') {
    lines.push(
      `TARGET\tauto_slowest\t0\t${formatU64WireValue(req.target.headroomFs, 'target.headroomFs')}\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  } else {
    lines.push(
      `TARGET\tref_lane\t${Math.round(req.target.refLaneIndex)}\t${Math.round(req.target.offsetFs)}\t${formatU64WireValue(req.target.tolFs, 'target.tolFs')}`,
    );
  }
  for (const r of req.regions) {
    lines.push(
      `REGION\t${Math.round(r.regionId)}\t${Math.round(r.layer)}\t${Math.round(r.bounds.minXNm)}\t` +
        `${Math.round(r.bounds.minYNm)}\t${Math.round(r.bounds.maxXNm)}\t${Math.round(r.bounds.maxYNm)}\t` +
        `${r.neighborLanes.map((n) => Math.round(n)).join(',')}`,
    );
    for (const obs of r.obstacles ?? []) {
      lines.push(
        `REGION_OBS\t${Math.round(r.regionId)}\t${Math.round(obs.minXNm)}\t${Math.round(obs.minYNm)}\t` +
          `${Math.round(obs.maxXNm)}\t${Math.round(obs.maxYNm)}`,
      );
    }
  }
  for (const l of req.lanes) {
    const lid = sanitizeTabField(l.laneId);
    if (l.kind === 'single') {
      lines.push(
        `LANE_SINGLE\t${lid}\t${sanitizeTabField(l.net)}\t${Math.round(l.tuneLayer)}\t${Math.round(l.refPlaneId)}\t` +
          `${Math.round(l.widthNm)}\t${Math.round(l.selfGapNm)}\t${Math.round(l.miterNm)}\t${Math.round(l.stepNm)}\t` +
          `${Math.round(l.heightStepNm)}\t${Math.round(l.start.xNm)}\t${Math.round(l.start.yNm)}\t` +
          `${Math.round(l.end.xNm)}\t${Math.round(l.end.yNm)}`,
      );
    } else {
      lines.push(
        `LANE_DIFF\t${lid}\t${sanitizeTabField(l.pairName)}\t${sanitizeTabField(l.posNet)}\t${sanitizeTabField(l.negNet)}\t` +
          `${Math.round(l.tuneLayer)}\t${Math.round(l.refPlaneId)}\t${Math.round(l.widthNm)}\t${Math.round(l.selfGapNm)}\t` +
          `${Math.round(l.miterNm)}\t${Math.round(l.stepNm)}\t${Math.round(l.heightStepNm)}\t` +
          `${Math.round(l.posStart.xNm)}\t${Math.round(l.posStart.yNm)}\t${Math.round(l.posEnd.xNm)}\t${Math.round(l.posEnd.yNm)}\t` +
          `${Math.round(l.negStart.xNm)}\t${Math.round(l.negStart.yNm)}\t${Math.round(l.negEnd.xNm)}\t${Math.round(l.negEnd.yNm)}\t` +
          `${Math.round(l.maxIntraSkewFs)}\t${l.minEdgeGapMm}\t${l.maxEdgeGapMm}\t${l.minParallelRatio}\t${l.maxUncoupledSpanMm ?? 0}`,
      );
    }
    for (const fr of l.fixedRuns ?? []) {
      lines.push(`FIXED_RUN\t${lid}\t${fr.leg}\t${Math.round(fr.layer)}\t${Math.round(fr.lenLoNm)}\t${Math.round(fr.lenHiNm)}`);
    }
    for (const fv of l.fixedVias ?? []) {
      lines.push(`FIXED_VIA\t${lid}\t${fv.leg}\t${Math.round(fv.fromLayer)}\t${Math.round(fv.toLayer)}\t${Math.round(fv.unusedStubNm)}`);
    }
  }
  lines.push('END');

  const frame = await getSharedWorker(bin).sendFrame(lines.join('\n'), opts.timeoutMs ?? 15_000);
  return parseTuneBusResponseFrame(frame, Date.now() - started);
}

/**
 * Strict parser for `OK_TUNE_BUS` frames (P2-05):
 * validates header width, finite values, unique lane IDs, no orphan POS_PT/NEG_PT, and exact declared point counts.
 */
export function parseTuneBusResponseFrame(frame: readonly string[], durationMs = 0): TuneBusResultOutput {
  if (!frame.length) throw new Error('Empty TUNE_BUS response from eda-core');
  const head = frame[0];
  if (head.startsWith('ERR ')) throw new Error(head.slice(4));
  if (!head.startsWith('OK_TUNE_BUS ')) throw new Error(`Unexpected TUNE_BUS header: ${head}`);
  const hTokens = head.slice('OK_TUNE_BUS '.length).trim().split(/\s+/).filter(Boolean);
  if (hTokens.length !== 5) {
    throw new Error(`Malformed OK_TUNE_BUS header (line 1): expected 5 fields, got ${hTokens.length}`);
  }
  const laneCount = parseStrictNonNegInt(hTokens[0], 'OK_TUNE_BUS.laneCount');
  const targetDelayParsed = parseStrictI128Token(hTokens[1], 'OK_TUNE_BUS.targetDelayFs');
  const tolParsed = parseStrictI128Token(hTokens[2], 'OK_TUNE_BUS.tolFs', { nonNegative: true });
  const maxGroupSkewParsed = parseStrictI128Token(hTokens[3], 'OK_TUNE_BUS.maxGroupSkewFs', { nonNegative: true });
  const peakUtilizationPermille = parseStrictNonNegInt(hTokens[4], 'OK_TUNE_BUS.peakUtilizationPermille');

  const slots: TuneBusSlotOutput[] = [];
  const lanes: TuneBusLaneOutput[] = [];
  const laneMap = new Map<string, { lane: TuneBusLaneOutput; expectedPos: number; expectedNeg: number }>();
  for (let i = 1; i < frame.length; i++) {
    const lineNo = i + 1;
    const c = frame[i].split('\t');
    const tag = c[0];
    if (tag === 'SLOT') {
      if (c.length !== 6) throw new Error(`TUNE_BUS line ${lineNo}: SLOT expected 6 columns, got ${c.length}`);
      if (c[2] !== 'exclusive' && c[2] !== 'y_fence' && c[2] !== 'x_fence') {
        throw new Error(`TUNE_BUS line ${lineNo}: invalid SLOT splitMode "${c[2]}"`);
      }
      const capParsed = parseStrictI128Token(c[5], `line ${lineNo} SLOT.capacityFs`);
      slots.push({
        regionId: parseStrictNonNegInt(c[1], `line ${lineNo} SLOT.regionId`),
        splitMode: c[2],
        arg: parseStrictFiniteNumber(c[3], `line ${lineNo} SLOT.arg`),
        guardNm: parseStrictFiniteNumber(c[4], `line ${lineNo} SLOT.guardNm`),
        capacityFs: capParsed.num,
        capacityFsStr: capParsed.str,
      });
    } else if (tag === 'LANE_OUT') {
      if (c.length !== 7) throw new Error(`TUNE_BUS line ${lineNo}: LANE_OUT expected 7 columns, got ${c.length}`);
      if (!c[1]) throw new Error(`TUNE_BUS line ${lineNo}: empty LANE_OUT laneId`);
      if (laneMap.has(c[1])) throw new Error(`TUNE_BUS line ${lineNo}: duplicate LANE_OUT laneId "${c[1]}"`);
      const loParsed = parseStrictI128Token(c[2], `line ${lineNo} LANE_OUT.achievedDelayLoFs`);
      const hiParsed = parseStrictI128Token(c[3], `line ${lineNo} LANE_OUT.achievedDelayHiFs`);
      const entry: TuneBusLaneOutput = {
        laneId: c[1],
        achievedDelayLoFs: loParsed.num,
        achievedDelayLoFsStr: loParsed.str,
        achievedDelayHiFs: hiParsed.num,
        achievedDelayHiFsStr: hiParsed.str,
        bumpsPlaced: parseStrictNonNegInt(c[4], `line ${lineNo} LANE_OUT.bumpsPlaced`),
        posPoints: [],
        negPoints: [],
      };
      const expectedPos = parseStrictNonNegInt(c[5], `line ${lineNo} LANE_OUT.posCount`);
      const expectedNeg = parseStrictNonNegInt(c[6], `line ${lineNo} LANE_OUT.negCount`);
      lanes.push(entry);
      laneMap.set(entry.laneId, { lane: entry, expectedPos, expectedNeg });
    } else if (tag === 'POS_PT') {
      if (c.length !== 4) throw new Error(`TUNE_BUS line ${lineNo}: POS_PT expected 4 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`TUNE_BUS line ${lineNo}: orphan POS_PT for unknown laneId "${c[1]}"`);
      parent.lane.posPoints.push({
        xNm: parseStrictFiniteNumber(c[2], `line ${lineNo} POS_PT.xNm`),
        yNm: parseStrictFiniteNumber(c[3], `line ${lineNo} POS_PT.yNm`),
      });
    } else if (tag === 'NEG_PT') {
      if (c.length !== 4) throw new Error(`TUNE_BUS line ${lineNo}: NEG_PT expected 4 columns, got ${c.length}`);
      const parent = laneMap.get(c[1]);
      if (!parent) throw new Error(`TUNE_BUS line ${lineNo}: orphan NEG_PT for unknown laneId "${c[1]}"`);
      parent.lane.negPoints.push({
        xNm: parseStrictFiniteNumber(c[2], `line ${lineNo} NEG_PT.xNm`),
        yNm: parseStrictFiniteNumber(c[3], `line ${lineNo} NEG_PT.yNm`),
      });
    } else {
      throw new Error(`TUNE_BUS line ${lineNo}: unexpected tag "${tag}"`);
    }
  }

  if (lanes.length !== laneCount) {
    throw new Error(`TUNE_BUS frame count mismatch: header laneCount=${laneCount}, received ${lanes.length} LANE_OUT rows`);
  }
  for (const { lane, expectedPos, expectedNeg } of laneMap.values()) {
    if (lane.posPoints.length !== expectedPos) {
      throw new Error(`TUNE_BUS lane "${lane.laneId}" POS_PT count mismatch: declared ${expectedPos}, received ${lane.posPoints.length}`);
    }
    if (lane.negPoints.length !== expectedNeg) {
      throw new Error(`TUNE_BUS lane "${lane.laneId}" NEG_PT count mismatch: declared ${expectedNeg}, received ${lane.negPoints.length}`);
    }
  }

  return {
    ok: true,
    laneCount,
    targetDelayFs: targetDelayParsed.num,
    targetDelayFsStr: targetDelayParsed.str,
    tolFs: tolParsed.num,
    toleranceFsStr: tolParsed.str,
    tolFsStr: tolParsed.str,
    maxGroupSkewFs: maxGroupSkewParsed.num,
    maxSkewFsStr: maxGroupSkewParsed.str,
    maxGroupSkewFsStr: maxGroupSkewParsed.str,
    peakUtilizationPermille,
    slots,
    lanes,
    durationMs,
  };
}

// ============================================================================
// Tier-2 Pure Safe-Rust MNA Linear AC / Transient Simulation (`MNA_SIM`)
// Strictly aligned with `mna_rust_rf_analog_benchmarks_kitty.md` §4.1 & §4.2
// ============================================================================

export const MNA_SCOPE_LIMITATIONS: readonly string[] = [
  'Linear MNA small-signal/transient kernel only: does NOT verify large-signal op-amp slew-rate limiting, rail clipping, ESD/input-clamp diode conduction, inductor core saturation, MOSFET thermal runaway, or nonlinear ADC switch THD.',
  'Passive component values must incorporate MLCC DC-bias derating (C_eff), inductor finite-Q/DCR, and PCB pad/via ESL externally before invocation; nominal-only inputs cannot sign off worst-case production corners.',
];

export type MnaSimMode = 'SPARAM2' | 'PDN_Z11' | 'TIAN_AC' | 'TRAN';

const VALID_MNA_MODES = new Set<string>(['SPARAM2', 'PDN_Z11', 'TIAN_AC', 'TRAN']);

export type MnaElementInput =
  | { kind: 'R'; id: string; n1: string; n2: string; ohm: number }
  | { kind: 'C'; id: string; n1: string; n2: string; farad: number; vInit?: number; esrOhm?: number; eslH?: number }
  | { kind: 'L'; id: string; n1: string; n2: string; henry: number; rSerOhm?: number; qFactor?: number }
  | { kind: 'V'; id: string; nPos: string; nNeg: string; dcV: number; acRe?: number; acIm?: number }
  | { kind: 'I'; id: string; nFrom: string; nTo: string; dcA: number; acRe?: number; acIm?: number }
  | { kind: 'VCCS'; id: string; outP: string; outN: string; ctrlP: string; ctrlN: string; gmS: number }
  | { kind: 'VCVS'; id: string; outP: string; outN: string; ctrlP: string; ctrlN: string; gain: number }
  | { kind: 'CCCS'; id: string; outP: string; outN: string; ctrlElemId: string; gain: number }
  | { kind: 'CCVS'; id: string; outP: string; outN: string; ctrlElemId: string; rmOhm: number }
  | { kind: 'K'; id: string; l1Id: string; l2Id: string; couplingK: number };

const ALLOWED_MNA_KEYS: Record<MnaElementInput['kind'], ReadonlySet<string>> = {
  R: new Set(['kind', 'id', 'n1', 'n2', 'ohm']),
  C: new Set(['kind', 'id', 'n1', 'n2', 'farad', 'vInit', 'esrOhm', 'eslH']),
  L: new Set(['kind', 'id', 'n1', 'n2', 'henry', 'rSerOhm', 'qFactor']),
  V: new Set(['kind', 'id', 'nPos', 'nNeg', 'dcV', 'acRe', 'acIm']),
  I: new Set(['kind', 'id', 'nFrom', 'nTo', 'dcA', 'acRe', 'acIm']),
  VCCS: new Set(['kind', 'id', 'outP', 'outN', 'ctrlP', 'ctrlN', 'gmS']),
  VCVS: new Set(['kind', 'id', 'outP', 'outN', 'ctrlP', 'ctrlN', 'gain']),
  CCCS: new Set(['kind', 'id', 'outP', 'outN', 'ctrlElemId', 'gain']),
  CCVS: new Set(['kind', 'id', 'outP', 'outN', 'ctrlElemId', 'rmOhm']),
  K: new Set(['kind', 'id', 'l1Id', 'l2Id', 'couplingK']),
};

export interface MnaSimRequestInput {
  mode: MnaSimMode;
  /** SPARAM2 / PDN_Z11 / TIAN_AC: f_start_hz; TRAN: dt_s */
  p1: number;
  /** SPARAM2 / PDN_Z11 / TIAN_AC: f_stop_hz; TRAN: t_stop_s */
  p2: number;
  /** SPARAM2 / PDN_Z11 / TIAN_AC: n_pts; TRAN: out_stride */
  p3: number;
  elements: MnaElementInput[];
  ports?: Array<{ idx: 1 | 2; nPos: string; nNeg: string; z0Ohm: number }>;
  tianProbe?: { nodeE: string; nodeF: string };
  probeNodes?: Array<{ label: string; nodeName: string }>;
  /** Caller-declared missing evidence tags (propagated faithfully into the output). */
  missingEvidence?: string[];
}

export interface MnaSparam2Summary {
  nPts: number;
  fLoHz: number;
  fHiHz: number;
  f0Hz: number;
  ilMinDb: number;
  ilF0Db: number;
  s11F0Db: number;
  rippleDb: number;
  solveUs: number;
  points: Array<{
    freqHz: number;
    s11Db: number;
    s11Deg: number;
    s21Db: number;
    s21Deg: number;
    s12Db: number;
    s22Db: number;
  }>;
}

export interface MnaTianAcSummary {
  nPts: number;
  f0dbHz: number;
  pmDeg: number;
  f180Hz: number;
  gmDb: number;
  pmMidDeg: number;
  maxRevDb: number;
  solveUs: number;
  points: Array<{ freqHz: number; tTrueDb: number; tTrueDeg: number; tNormDb: number; tRevDb: number }>;
}

export interface MnaPdnZ11Summary {
  nPts: number;
  zMaxOhm: number;
  fZmaxHz: number;
  nSrf: number;
  nAnti: number;
  solveUs: number;
  srfs: Array<{ freqHz: number; zMagOhm: number }>;
  antis: Array<{ freqHz: number; zMagOhm: number }>;
  points: Array<{ freqHz: number; zMagOhm: number; zDeg: number }>;
}

export interface MnaTranSummary {
  nSamples: number;
  solveUs: number;
  stats: Array<{
    label: string;
    vFinal: number;
    overshootPct: number;
    tSettle12bS: number;
    tSettle16bS: number;
  }>;
  waveforms: Array<{ tS: number; values: number[] }>;
}

export interface MnaSimResultOutput {
  ok: boolean;
  status: 'ok' | 'unsupported' | 'error';
  mode: MnaSimMode;
  sparam2?: MnaSparam2Summary;
  tianAc?: MnaTianAcSummary;
  pdnZ11?: MnaPdnZ11Summary;
  tran?: MnaTranSummary;
  error?: string;
  warnings?: string[];
  undefinedMetrics?: Array<{ metric: string; reason: 'no_crossing' | 'not_settled' | 'non_finite'; raw: string }>;
  scopeLimitations: string[];
  missingEvidence: string[];
  durationMs: number;
}

interface MnaCapabilityCacheEntry {
  status: 'supported' | 'unsupported' | 'transient_error';
  checkedAt: number;
}

const MNA_TRANSIENT_PROBE_TTL_MS = 3_000;
const mnaCapabilityCache = new Map<string, MnaCapabilityCacheEntry>();

export function resetMnaCapabilityCache(): void {
  mnaCapabilityCache.clear();
}

async function probeMnaSimCapability(
  binPath: string,
  timeoutMs = 2000,
): Promise<'supported' | 'unsupported' | 'transient_error'> {
  const key = getBinaryFingerprint(binPath);
  if (!key) return 'unsupported';
  const cached = mnaCapabilityCache.get(key);
  if (cached) {
    if (cached.status === 'supported' || cached.status === 'unsupported') return cached.status;
    if (Date.now() - cached.checkedAt < MNA_TRANSIENT_PROBE_TTL_MS) return cached.status;
  }

  const outcome = await new Promise<'supported' | 'unsupported' | 'transient_error'>((resolve) => {
    let settled = false;
    const finish = (val: 'supported' | 'unsupported' | 'transient_error') => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    try {
      const child = spawn(binPath, ['--serve'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        // P2-06: Timeout is transient, NEVER permanently cached as unsupported!
        finish('transient_error');
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8');
        if (out.includes('PONG')) {
          clearTimeout(timer);
          try { child.kill(); } catch { /* ignore */ }
          const first = out.trim().split(/\r?\n/)[0]?.trim() ?? '';
          finish(first.startsWith('ERR ') || first.startsWith('OK_MNA_SIM') ? 'supported' : 'unsupported');
        }
      });
      child.on('error', () => {
        clearTimeout(timer);
        finish('transient_error');
      });
      child.on('exit', () => {
        clearTimeout(timer);
        const first = out.trim().split(/\r?\n/)[0]?.trim() ?? '';
        if (!first) {
          finish('transient_error');
        } else {
          finish(first.startsWith('ERR ') || first.startsWith('OK_MNA_SIM') ? 'supported' : 'unsupported');
        }
      });
      child.stdin.write('MNA_SIM PROBE 0 0 0\nEND\nPING\nQUIT\n');
      child.stdin.end();
    } catch {
      finish('transient_error');
    }
  });

  mnaCapabilityCache.set(key, { status: outcome, checkedAt: Date.now() });
  return outcome;
}

const MNA_MAX_TRAN_STRIDE = 200_000;

function parseIpcFloatStrict(
  tok: string | undefined,
  context: string,
  allowNonFinite = false,
): { value: number; raw: string; nonFinite: boolean } {
  if (tok === undefined || tok.trim() === '') {
    throw new Error(`${context}: missing float token`);
  }
  const raw = tok.trim();
  if (raw === 'NaN' || raw === 'Infinity' || raw === '-Infinity') {
    if (!allowNonFinite) {
      throw new Error(`${context}: non-finite value "${raw}" is forbidden`);
    }
    const v = raw === 'NaN' ? Number.NaN : raw === 'Infinity' ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
    return { value: v, raw, nonFinite: true };
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`${context}: invalid float token "${raw}"`);
  }
  return { value: n, raw, nonFinite: false };
}

/**
 * Validate and serialize an `MNA_SIM` request frame (P1-17, Track-1 P2-10/P2-11).
 * NEVER silently strips unsupported element kinds or extra properties.
 */
export function serializeMnaSimRequest(
  req: MnaSimRequestInput,
): { ok: true; lines: string[]; probeCount: number } | { ok: false; status: 'unsupported' | 'error'; error: string } {
  if (!req || typeof req !== 'object') {
    return { ok: false, status: 'error', error: 'MNA_SIM request must be an object' };
  }
  if (!VALID_MNA_MODES.has(req.mode)) {
    return { ok: false, status: 'error', error: `Unsupported or invalid MNA_SIM mode: "${String(req.mode)}"` };
  }
  if (!Number.isFinite(req.p1) || !Number.isFinite(req.p2) || !Number.isFinite(req.p3)) {
    return { ok: false, status: 'error', error: `MNA_SIM parameters p1/p2/p3 must be finite numbers` };
  }
  if (!Number.isInteger(req.p3) || req.p3 < 1) {
    return { ok: false, status: 'error', error: `MNA_SIM p3 must be an integer >= 1, got ${req.p3}` };
  }
  if (req.mode === 'TRAN') {
    if (req.p1 <= 0 || req.p2 <= 0) {
      return { ok: false, status: 'error', error: `MNA_SIM TRAN requires dt_s > 0 and t_stop_s > 0` };
    }
    if (req.p3 > MNA_MAX_TRAN_STRIDE) {
      return {
        ok: false,
        status: 'error',
        error: `MNA_SIM TRAN out_stride (${req.p3}) exceeds supported limit ${MNA_MAX_TRAN_STRIDE}`,
      };
    }
  } else {
    if (req.p1 <= 0 || req.p2 <= 0 || req.p2 < req.p1) {
      return { ok: false, status: 'error', error: `MNA_SIM ${req.mode} requires 0 < f_start_hz <= f_stop_hz` };
    }
  }

  if (!Array.isArray(req.elements)) {
    return { ok: false, status: 'error', error: 'MNA_SIM elements must be an array' };
  }

  const lines: string[] = [`MNA_SIM ${req.mode} ${req.p1} ${req.p2} ${req.p3}`];
  for (let idx = 0; idx < req.elements.length; idx++) {
    const rawEl = req.elements[idx] as unknown as Record<string, unknown> | null | undefined;
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) {
      return { ok: false, status: 'error', error: `MNA_SIM elements[${idx}] must be an object` };
    }
    const kind = String(rawEl.kind ?? '');
    if (!(kind in ALLOWED_MNA_KEYS)) {
      return {
        ok: false,
        status: 'unsupported',
        error: `Unsupported MNA element kind "${kind}" at elements[${idx}] (never silently dropped; valid kinds: ${Object.keys(ALLOWED_MNA_KEYS).join(', ')})`,
      };
    }
    const allowed = ALLOWED_MNA_KEYS[kind as MnaElementInput['kind']];
    for (const k of Object.keys(rawEl)) {
      if (rawEl[k] !== undefined && !allowed.has(k)) {
        return {
          ok: false,
          status: 'unsupported',
          error: `Unsupported field "${k}" on MNA element ${String(rawEl.id ?? idx)} (${kind}); allowed fields for ${kind}: ${Array.from(allowed).join(', ')}`,
        };
      }
    }
    const el = rawEl as unknown as MnaElementInput;
    if (typeof el.id !== 'string' || !el.id.trim()) {
      return { ok: false, status: 'error', error: `MNA_SIM elements[${idx}] requires non-empty id` };
    }
    const id = sanitizeTabField(el.id);

    const checkFin = (v: unknown, name: string): string | null =>
      typeof v === 'number' && Number.isFinite(v) ? null : `MNA_SIM element ${id} (${kind}): ${name} must be a finite number`;
    const checkStr = (v: unknown, name: string): string | null =>
      typeof v === 'string' && v.trim() ? null : `MNA_SIM element ${id} (${kind}): ${name} must be a non-empty string`;

    if (el.kind === 'R') {
      const err = checkStr(el.n1, 'n1') ?? checkStr(el.n2, 'n2') ?? checkFin(el.ohm, 'ohm');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(`R\t${id}\t${sanitizeTabField(el.n1)}\t${sanitizeTabField(el.n2)}\t${el.ohm}`);
    } else if (el.kind === 'C') {
      const err =
        checkStr(el.n1, 'n1') ??
        checkStr(el.n2, 'n2') ??
        checkFin(el.farad, 'farad') ??
        (el.vInit !== undefined ? checkFin(el.vInit, 'vInit') : null) ??
        (el.esrOhm !== undefined ? checkFin(el.esrOhm, 'esrOhm') : null) ??
        (el.eslH !== undefined ? checkFin(el.eslH, 'eslH') : null);
      if (err) return { ok: false, status: 'error', error: err };
      const base = `C\t${id}\t${sanitizeTabField(el.n1)}\t${sanitizeTabField(el.n2)}\t${el.farad}`;
      if (el.esrOhm !== undefined || el.eslH !== undefined) {
        // P1-17 / Track-1 P2-11: ALWAYS preserve col[5] vInit placeholder so esrOhm/eslH never shift into vInit!
        const vInitCol = el.vInit !== undefined ? String(el.vInit) : '';
        const esrCol = String(el.esrOhm ?? 0);
        lines.push(el.eslH !== undefined ? `${base}\t${vInitCol}\t${esrCol}\t${el.eslH}` : `${base}\t${vInitCol}\t${esrCol}`);
      } else {
        lines.push(el.vInit !== undefined ? `${base}\t${el.vInit}` : base);
      }
    } else if (el.kind === 'L') {
      const err =
        checkStr(el.n1, 'n1') ??
        checkStr(el.n2, 'n2') ??
        checkFin(el.henry, 'henry') ??
        (el.rSerOhm !== undefined ? checkFin(el.rSerOhm, 'rSerOhm') : null) ??
        (el.qFactor !== undefined ? checkFin(el.qFactor, 'qFactor') : null);
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `L\t${id}\t${sanitizeTabField(el.n1)}\t${sanitizeTabField(el.n2)}\t${el.henry}\t${el.rSerOhm ?? 0}\t${el.qFactor ?? 0}`,
      );
    } else if (el.kind === 'V') {
      const err =
        checkStr(el.nPos, 'nPos') ??
        checkStr(el.nNeg, 'nNeg') ??
        checkFin(el.dcV, 'dcV') ??
        (el.acRe !== undefined ? checkFin(el.acRe, 'acRe') : null) ??
        (el.acIm !== undefined ? checkFin(el.acIm, 'acIm') : null);
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `V\t${id}\t${sanitizeTabField(el.nPos)}\t${sanitizeTabField(el.nNeg)}\t${el.dcV}\t${el.acRe ?? 0}\t${el.acIm ?? 0}`,
      );
    } else if (el.kind === 'I') {
      const err =
        checkStr(el.nFrom, 'nFrom') ??
        checkStr(el.nTo, 'nTo') ??
        checkFin(el.dcA, 'dcA') ??
        (el.acRe !== undefined ? checkFin(el.acRe, 'acRe') : null) ??
        (el.acIm !== undefined ? checkFin(el.acIm, 'acIm') : null);
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `I\t${id}\t${sanitizeTabField(el.nFrom)}\t${sanitizeTabField(el.nTo)}\t${el.dcA}\t${el.acRe ?? 0}\t${el.acIm ?? 0}`,
      );
    } else if (el.kind === 'VCCS') {
      const err =
        checkStr(el.outP, 'outP') ??
        checkStr(el.outN, 'outN') ??
        checkStr(el.ctrlP, 'ctrlP') ??
        checkStr(el.ctrlN, 'ctrlN') ??
        checkFin(el.gmS, 'gmS');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `VCCS\t${id}\t${sanitizeTabField(el.outP)}\t${sanitizeTabField(el.outN)}\t${sanitizeTabField(el.ctrlP)}\t${sanitizeTabField(el.ctrlN)}\t${el.gmS}`,
      );
    } else if (el.kind === 'VCVS') {
      const err =
        checkStr(el.outP, 'outP') ??
        checkStr(el.outN, 'outN') ??
        checkStr(el.ctrlP, 'ctrlP') ??
        checkStr(el.ctrlN, 'ctrlN') ??
        checkFin(el.gain, 'gain');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `VCVS\t${id}\t${sanitizeTabField(el.outP)}\t${sanitizeTabField(el.outN)}\t${sanitizeTabField(el.ctrlP)}\t${sanitizeTabField(el.ctrlN)}\t${el.gain}`,
      );
    } else if (el.kind === 'CCCS') {
      const err =
        checkStr(el.outP, 'outP') ??
        checkStr(el.outN, 'outN') ??
        checkStr(el.ctrlElemId, 'ctrlElemId') ??
        checkFin(el.gain, 'gain');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `CCCS\t${id}\t${sanitizeTabField(el.outP)}\t${sanitizeTabField(el.outN)}\t${sanitizeTabField(el.ctrlElemId)}\t${el.gain}`,
      );
    } else if (el.kind === 'CCVS') {
      const err =
        checkStr(el.outP, 'outP') ??
        checkStr(el.outN, 'outN') ??
        checkStr(el.ctrlElemId, 'ctrlElemId') ??
        checkFin(el.rmOhm, 'rmOhm');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(
        `CCVS\t${id}\t${sanitizeTabField(el.outP)}\t${sanitizeTabField(el.outN)}\t${sanitizeTabField(el.ctrlElemId)}\t${el.rmOhm}`,
      );
    } else if (el.kind === 'K') {
      const err = checkStr(el.l1Id, 'l1Id') ?? checkStr(el.l2Id, 'l2Id') ?? checkFin(el.couplingK, 'couplingK');
      if (err) return { ok: false, status: 'error', error: err };
      lines.push(`K\t${id}\t${sanitizeTabField(el.l1Id)}\t${sanitizeTabField(el.l2Id)}\t${el.couplingK}`);
    }
  }

  const seenPortIdx = new Set<number>();
  for (const p of req.ports ?? []) {
    if (p.idx !== 1 && p.idx !== 2) {
      return { ok: false, status: 'error', error: `MNA_SIM PORT idx must be 1 or 2, got ${String(p.idx)}` };
    }
    if (seenPortIdx.has(p.idx)) {
      return { ok: false, status: 'error', error: `MNA_SIM duplicate PORT idx ${p.idx}` };
    }
    seenPortIdx.add(p.idx);
    if (!Number.isFinite(p.z0Ohm) || p.z0Ohm <= 0) {
      return { ok: false, status: 'error', error: `MNA_SIM PORT ${p.idx} z0Ohm must be positive finite` };
    }
    lines.push(`PORT\t${p.idx}\t${sanitizeTabField(p.nPos)}\t${sanitizeTabField(p.nNeg)}\t${p.z0Ohm}`);
  }
  if (req.tianProbe) {
    lines.push(`TIAN_PROBE\t${sanitizeTabField(req.tianProbe.nodeE)}\t${sanitizeTabField(req.tianProbe.nodeF)}`);
  }
  const probes = req.probeNodes ?? [];
  for (const pn of probes) {
    lines.push(`PROBE_NODE\t${sanitizeTabField(pn.label)}\t${sanitizeTabField(pn.nodeName)}`);
  }
  lines.push('END');
  return { ok: true, lines, probeCount: probes.length };
}

/**
 * Strict response frame parser for `OK_MNA_SIM` (P1-18, Track-1 P1-16/17/18):
 * verifies exact mode equality, header width, per-row width & finiteness whitelist, total row counts,
 * 0-probe TRAN time-axis retention, and optional Rust `EVIDENCE` / `WARN` lines.
 */
export function parseMnaSimResponseFrame(
  reqMode: MnaSimMode,
  frame: readonly string[],
  opts: {
    expectedProbeCount?: number;
    callerMissingEvidence?: string[];
    scopeLimitations?: string[];
    durationMs?: number;
  } = {},
): MnaSimResultOutput {
  const scopeLimitations = [...(opts.scopeLimitations ?? MNA_SCOPE_LIMITATIONS)];
  const missingEvidenceSet = new Set<string>(opts.callerMissingEvidence ?? []);
  const warningsSet = new Set<string>();
  const undefinedMetrics: NonNullable<MnaSimResultOutput['undefinedMetrics']> = [];
  const durationMs = opts.durationMs ?? 0;

  const fail = (error: string): MnaSimResultOutput => ({
    ok: false,
    status: 'error',
    mode: reqMode,
    error,
    ...(warningsSet.size > 0 ? { warnings: Array.from(warningsSet) } : {}),
    scopeLimitations,
    missingEvidence: Array.from(missingEvidenceSet),
    durationMs,
  });

  try {
    if (!frame.length) return fail('Empty MNA_SIM response from eda-core');
    const head = frame[0];
    if (head.startsWith('ERR ')) return fail(head.slice(4));
    if (!head.startsWith('OK_MNA_SIM ')) return fail(`Unexpected MNA_SIM header (line 1): ${head}`);

    const parts = head.slice('OK_MNA_SIM '.length).trim().split(/\s+/).filter(Boolean);
    const respMode = parts[0] ?? '';
    if (!VALID_MNA_MODES.has(respMode)) {
      return fail(`MNA_SIM line 1: unknown response mode "${respMode}" (expected "${reqMode}")`);
    }
    if (respMode !== reqMode) {
      return fail(`MNA_SIM line 1: mode mismatch (requested "${reqMode}", received "${respMode}")`);
    }

    const consumeMetaLine = (line: string): boolean => {
      if (line.startsWith('EVIDENCE ') || line.startsWith('EVIDENCE\t')) {
        const tag = line.slice('EVIDENCE'.length).trim();
        if (tag) missingEvidenceSet.add(tag);
        return true;
      }
      if (line.startsWith('WARN ') || line.startsWith('WARN\t')) {
        const msg = line.slice('WARN'.length).trim();
        if (msg) warningsSet.add(msg);
        return true;
      }
      return false;
    };

    const rawNums = parts.slice(1);

    if (respMode === 'SPARAM2') {
      if (rawNums.length !== 9) {
        return fail(`MNA_SIM SPARAM2 line 1: expected 9 header numeric fields, got ${rawNums.length}`);
      }
      const nPts = parseStrictNonNegInt(rawNums[0], 'line 1 SPARAM2.nPts');
      const fLo = parseIpcFloatStrict(rawNums[1], 'line 1 SPARAM2.fLoHz', true);
      const fHi = parseIpcFloatStrict(rawNums[2], 'line 1 SPARAM2.fHiHz', true);
      const f0 = parseIpcFloatStrict(rawNums[3], 'line 1 SPARAM2.f0Hz', true);
      const ilMin = parseIpcFloatStrict(rawNums[4], 'line 1 SPARAM2.ilMinDb', true);
      const ilF0 = parseIpcFloatStrict(rawNums[5], 'line 1 SPARAM2.ilF0Db', true);
      const s11F0 = parseIpcFloatStrict(rawNums[6], 'line 1 SPARAM2.s11F0Db', true);
      const ripple = parseIpcFloatStrict(rawNums[7], 'line 1 SPARAM2.rippleDb', true);
      const solveUs = parseStrictNonNegInt(rawNums[8], 'line 1 SPARAM2.solveUs');
      for (const [mName, item] of [
        ['fLoHz', fLo],
        ['fHiHz', fHi],
        ['f0Hz', f0],
        ['ilMinDb', ilMin],
        ['ilF0Db', ilF0],
        ['s11F0Db', s11F0],
        ['rippleDb', ripple],
      ] as const) {
        if (item.nonFinite) undefinedMetrics.push({ metric: mName, reason: 'non_finite', raw: item.raw });
      }

      const points: MnaSparam2Summary['points'] = [];
      for (let i = 1; i < frame.length; i++) {
        const line = frame[i];
        const lineNo = i + 1;
        if (consumeMetaLine(line)) continue;
        if (!line.startsWith('SPT ')) {
          return fail(`MNA_SIM SPARAM2 line ${lineNo}: unexpected directive "${line.split(/\s+/)[0]}"`);
        }
        const cols = line.slice(4).trim().split(/\s+/).filter(Boolean);
        if (cols.length !== 7) {
          return fail(`MNA_SIM SPARAM2 line ${lineNo}: SPT expected 7 fields, got ${cols.length}`);
        }
        points.push({
          freqHz: parseIpcFloatStrict(cols[0], `line ${lineNo} SPT.freqHz`).value,
          s11Db: parseIpcFloatStrict(cols[1], `line ${lineNo} SPT.s11Db`).value,
          s11Deg: parseIpcFloatStrict(cols[2], `line ${lineNo} SPT.s11Deg`).value,
          s21Db: parseIpcFloatStrict(cols[3], `line ${lineNo} SPT.s21Db`).value,
          s21Deg: parseIpcFloatStrict(cols[4], `line ${lineNo} SPT.s21Deg`).value,
          s12Db: parseIpcFloatStrict(cols[5], `line ${lineNo} SPT.s12Db`).value,
          s22Db: parseIpcFloatStrict(cols[6], `line ${lineNo} SPT.s22Db`).value,
        });
      }
      if (points.length !== nPts) {
        return fail(`MNA_SIM SPARAM2 count mismatch: header nPts=${nPts}, received ${points.length} SPT rows`);
      }
      return {
        ok: true,
        status: 'ok',
        mode: 'SPARAM2',
        sparam2: {
          nPts,
          fLoHz: fLo.value,
          fHiHz: fHi.value,
          f0Hz: f0.value,
          ilMinDb: ilMin.value,
          ilF0Db: ilF0.value,
          s11F0Db: s11F0.value,
          rippleDb: ripple.value,
          solveUs,
          points,
        },
        ...(warningsSet.size > 0 ? { warnings: Array.from(warningsSet) } : {}),
        ...(undefinedMetrics.length > 0 ? { undefinedMetrics } : {}),
        scopeLimitations,
        missingEvidence: Array.from(missingEvidenceSet),
        durationMs,
      };
    }

    if (respMode === 'TIAN_AC') {
      if (rawNums.length !== 8) {
        return fail(`MNA_SIM TIAN_AC line 1: expected 8 header numeric fields, got ${rawNums.length}`);
      }
      const nPts = parseStrictNonNegInt(rawNums[0], 'line 1 TIAN_AC.nPts');
      const f0db = parseIpcFloatStrict(rawNums[1], 'line 1 TIAN_AC.f0dbHz', true);
      const pm = parseIpcFloatStrict(rawNums[2], 'line 1 TIAN_AC.pmDeg', true);
      const f180 = parseIpcFloatStrict(rawNums[3], 'line 1 TIAN_AC.f180Hz', true);
      const gm = parseIpcFloatStrict(rawNums[4], 'line 1 TIAN_AC.gmDb', true);
      const pmMid = parseIpcFloatStrict(rawNums[5], 'line 1 TIAN_AC.pmMidDeg', true);
      const maxRev = parseIpcFloatStrict(rawNums[6], 'line 1 TIAN_AC.maxRevDb', true);
      const solveUs = parseStrictNonNegInt(rawNums[7], 'line 1 TIAN_AC.solveUs');
      for (const [mName, item] of [
        ['f0dbHz', f0db],
        ['pmDeg', pm],
        ['f180Hz', f180],
        ['gmDb', gm],
        ['pmMidDeg', pmMid],
      ] as const) {
        if (item.nonFinite) undefinedMetrics.push({ metric: mName, reason: 'no_crossing', raw: item.raw });
      }

      const points: MnaTianAcSummary['points'] = [];
      for (let i = 1; i < frame.length; i++) {
        const line = frame[i];
        const lineNo = i + 1;
        if (consumeMetaLine(line)) continue;
        if (!line.startsWith('TPT ')) {
          return fail(`MNA_SIM TIAN_AC line ${lineNo}: unexpected directive "${line.split(/\s+/)[0]}"`);
        }
        const cols = line.slice(4).trim().split(/\s+/).filter(Boolean);
        if (cols.length !== 5) {
          return fail(`MNA_SIM TIAN_AC line ${lineNo}: TPT expected 5 fields, got ${cols.length}`);
        }
        points.push({
          freqHz: parseIpcFloatStrict(cols[0], `line ${lineNo} TPT.freqHz`).value,
          tTrueDb: parseIpcFloatStrict(cols[1], `line ${lineNo} TPT.tTrueDb`).value,
          tTrueDeg: parseIpcFloatStrict(cols[2], `line ${lineNo} TPT.tTrueDeg`).value,
          tNormDb: parseIpcFloatStrict(cols[3], `line ${lineNo} TPT.tNormDb`).value,
          tRevDb: parseIpcFloatStrict(cols[4], `line ${lineNo} TPT.tRevDb`).value,
        });
      }
      if (points.length !== nPts) {
        return fail(`MNA_SIM TIAN_AC count mismatch: header nPts=${nPts}, received ${points.length} TPT rows`);
      }
      return {
        ok: true,
        status: 'ok',
        mode: 'TIAN_AC',
        tianAc: {
          nPts,
          f0dbHz: f0db.value,
          pmDeg: pm.value,
          f180Hz: f180.value,
          gmDb: gm.value,
          pmMidDeg: pmMid.value,
          maxRevDb: maxRev.value,
          solveUs,
          points,
        },
        ...(warningsSet.size > 0 ? { warnings: Array.from(warningsSet) } : {}),
        ...(undefinedMetrics.length > 0 ? { undefinedMetrics } : {}),
        scopeLimitations,
        missingEvidence: Array.from(missingEvidenceSet),
        durationMs,
      };
    }

    if (respMode === 'PDN_Z11') {
      if (rawNums.length !== 6) {
        return fail(`MNA_SIM PDN_Z11 line 1: expected 6 header numeric fields, got ${rawNums.length}`);
      }
      const nPts = parseStrictNonNegInt(rawNums[0], 'line 1 PDN_Z11.nPts');
      const zMax = parseIpcFloatStrict(rawNums[1], 'line 1 PDN_Z11.zMaxOhm');
      const fZmax = parseIpcFloatStrict(rawNums[2], 'line 1 PDN_Z11.fZmaxHz');
      const nSrf = parseStrictNonNegInt(rawNums[3], 'line 1 PDN_Z11.nSrf');
      const nAnti = parseStrictNonNegInt(rawNums[4], 'line 1 PDN_Z11.nAnti');
      const solveUs = parseStrictNonNegInt(rawNums[5], 'line 1 PDN_Z11.solveUs');

      const srfs: MnaPdnZ11Summary['srfs'] = [];
      const antis: MnaPdnZ11Summary['antis'] = [];
      const points: MnaPdnZ11Summary['points'] = [];
      for (let i = 1; i < frame.length; i++) {
        const line = frame[i];
        const lineNo = i + 1;
        if (consumeMetaLine(line)) continue;
        if (line.startsWith('SRF ')) {
          const cols = line.slice(4).trim().split(/\s+/).filter(Boolean);
          if (cols.length !== 2) return fail(`MNA_SIM PDN_Z11 line ${lineNo}: SRF expected 2 fields, got ${cols.length}`);
          srfs.push({
            freqHz: parseIpcFloatStrict(cols[0], `line ${lineNo} SRF.freqHz`).value,
            zMagOhm: parseIpcFloatStrict(cols[1], `line ${lineNo} SRF.zMagOhm`).value,
          });
        } else if (line.startsWith('ANTI ')) {
          const cols = line.slice(5).trim().split(/\s+/).filter(Boolean);
          if (cols.length !== 2) return fail(`MNA_SIM PDN_Z11 line ${lineNo}: ANTI expected 2 fields, got ${cols.length}`);
          antis.push({
            freqHz: parseIpcFloatStrict(cols[0], `line ${lineNo} ANTI.freqHz`).value,
            zMagOhm: parseIpcFloatStrict(cols[1], `line ${lineNo} ANTI.zMagOhm`).value,
          });
        } else if (line.startsWith('ZPT ')) {
          const cols = line.slice(4).trim().split(/\s+/).filter(Boolean);
          if (cols.length !== 3) return fail(`MNA_SIM PDN_Z11 line ${lineNo}: ZPT expected 3 fields, got ${cols.length}`);
          points.push({
            freqHz: parseIpcFloatStrict(cols[0], `line ${lineNo} ZPT.freqHz`).value,
            zMagOhm: parseIpcFloatStrict(cols[1], `line ${lineNo} ZPT.zMagOhm`).value,
            zDeg: parseIpcFloatStrict(cols[2], `line ${lineNo} ZPT.zDeg`).value,
          });
        } else {
          return fail(`MNA_SIM PDN_Z11 line ${lineNo}: unexpected directive "${line.split(/\s+/)[0]}"`);
        }
      }
      if (points.length !== nPts) {
        return fail(`MNA_SIM PDN_Z11 count mismatch: header nPts=${nPts}, received ${points.length} ZPT rows`);
      }
      if (srfs.length !== nSrf) {
        return fail(`MNA_SIM PDN_Z11 count mismatch: header nSrf=${nSrf}, received ${srfs.length} SRF rows`);
      }
      if (antis.length !== nAnti) {
        return fail(`MNA_SIM PDN_Z11 count mismatch: header nAnti=${nAnti}, received ${antis.length} ANTI rows`);
      }
      return {
        ok: true,
        status: 'ok',
        mode: 'PDN_Z11',
        pdnZ11: {
          nPts,
          zMaxOhm: zMax.value,
          fZmaxHz: fZmax.value,
          nSrf,
          nAnti,
          solveUs,
          srfs,
          antis,
          points,
        },
        ...(warningsSet.size > 0 ? { warnings: Array.from(warningsSet) } : {}),
        scopeLimitations,
        missingEvidence: Array.from(missingEvidenceSet),
        durationMs,
      };
    }

    // TRAN (strictly matched by respMode === 'TRAN')
    if (rawNums.length !== 2) {
      return fail(`MNA_SIM TRAN line 1: expected 2 header numeric fields, got ${rawNums.length}`);
    }
    const nSamples = parseStrictNonNegInt(rawNums[0], 'line 1 TRAN.nSamples');
    const solveUs = parseStrictNonNegInt(rawNums[1], 'line 1 TRAN.solveUs');
    const stats: MnaTranSummary['stats'] = [];
    const waveforms: MnaTranSummary['waveforms'] = [];
    let inferredProbeWidth: number | undefined = opts.expectedProbeCount;
    let prevWptT: number | null = null;

    for (let i = 1; i < frame.length; i++) {
      const line = frame[i];
      const lineNo = i + 1;
      if (consumeMetaLine(line)) continue;
      if (line.startsWith('STAT\t')) {
        const c = line.split('\t');
        if (c.length !== 6) return fail(`MNA_SIM TRAN line ${lineNo}: STAT expected 6 tab columns, got ${c.length}`);
        // Track-1 P0-04 alignment: all 4 numeric STAT fields allow NaN when steady-state target is unavailable.
        const vFinal = parseIpcFloatStrict(c[2], `line ${lineNo} STAT.vFinal`, true);
        const overshoot = parseIpcFloatStrict(c[3], `line ${lineNo} STAT.overshootPct`, true);
        const t12 = parseIpcFloatStrict(c[4], `line ${lineNo} STAT.tSettle12bS`, true);
        const t16 = parseIpcFloatStrict(c[5], `line ${lineNo} STAT.tSettle16bS`, true);
        if (vFinal.nonFinite) undefinedMetrics.push({ metric: `${c[1]}.vFinal`, reason: 'non_finite', raw: vFinal.raw });
        if (overshoot.nonFinite) undefinedMetrics.push({ metric: `${c[1]}.overshootPct`, reason: 'non_finite', raw: overshoot.raw });
        if (t12.nonFinite) undefinedMetrics.push({ metric: `${c[1]}.tSettle12bS`, reason: 'not_settled', raw: t12.raw });
        if (t16.nonFinite) undefinedMetrics.push({ metric: `${c[1]}.tSettle16bS`, reason: 'not_settled', raw: t16.raw });
        stats.push({
          label: c[1],
          vFinal: vFinal.value,
          overshootPct: overshoot.value,
          tSettle12bS: t12.value,
          tSettle16bS: t16.value,
        });
      } else if (line.startsWith('WPT ')) {
        const cols = line.slice(4).trim().split(/\s+/).filter(Boolean);
        // Track-1 P1-17: Support 0-probe TRAN (WPT <tS> has 1 column, retaining time axis with values: [])!
        if (cols.length < 1) {
          return fail(`MNA_SIM TRAN line ${lineNo}: WPT requires at least time column`);
        }
        if (inferredProbeWidth === undefined) {
          inferredProbeWidth = cols.length - 1;
        } else if (cols.length !== 1 + inferredProbeWidth) {
          return fail(
            `MNA_SIM TRAN line ${lineNo}: WPT expected ${1 + inferredProbeWidth} columns (1 + ${inferredProbeWidth} probes), got ${cols.length}`,
          );
        }
        const tS = parseIpcFloatStrict(cols[0], `line ${lineNo} WPT.tS`).value;
        // Track-1 P1-15: IEEE-754 shortest round-trip format guarantees strictly increasing WPT timestamps.
        if (prevWptT !== null && !(tS > prevWptT)) {
          return fail(`MNA_SIM TRAN line ${lineNo}: WPT timestamps must be strictly increasing (${tS} <= ${prevWptT})`);
        }
        prevWptT = tS;
        const values: number[] = [];
        for (let k = 1; k < cols.length; k++) {
          values.push(parseIpcFloatStrict(cols[k], `line ${lineNo} WPT.val[${k - 1}]`).value);
        }
        waveforms.push({ tS, values });
      } else {
        return fail(`MNA_SIM TRAN line ${lineNo}: unexpected directive "${line.split(/\s+/)[0]}"`);
      }
    }
    if (waveforms.length !== nSamples) {
      return fail(`MNA_SIM TRAN count mismatch: header nSamples=${nSamples}, received ${waveforms.length} WPT rows`);
    }
    if (opts.expectedProbeCount !== undefined && stats.length !== opts.expectedProbeCount) {
      return fail(`MNA_SIM TRAN STAT count mismatch: expected ${opts.expectedProbeCount}, received ${stats.length}`);
    }
    return {
      ok: true,
      status: 'ok',
      mode: 'TRAN',
      tran: { nSamples, solveUs, stats, waveforms },
      ...(warningsSet.size > 0 ? { warnings: Array.from(warningsSet) } : {}),
      ...(undefinedMetrics.length > 0 ? { undefinedMetrics } : {}),
      scopeLimitations,
      missingEvidence: Array.from(missingEvidenceSet),
      durationMs,
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Run pure safe-Rust Tier-2 `MNA_SIM` linear AC/transient verification via `eda-core-cli`.
 * Always validates elements/properties before IPC (never silently shrinking circuits),
 * injects mandatory `scopeLimitations` & `missingEvidence`, and strictly validates responses.
 */
export async function runMnaSimRust(
  req: MnaSimRequestInput,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<MnaSimResultOutput> {
  const started = Date.now();
  const scopeLimitations = [...MNA_SCOPE_LIMITATIONS];
  const missingEvidence = [...(req?.missingEvidence ?? [])];

  // P1-17: Validate request & reject unsupported element kinds / fields BEFORE touching binary/IPC.
  const serialized = serializeMnaSimRequest(req);
  if (!serialized.ok) {
    return {
      ok: false,
      status: serialized.status,
      mode: (VALID_MNA_MODES.has(req?.mode) ? req.mode : 'PDN_Z11') as MnaSimMode,
      error: serialized.error,
      scopeLimitations,
      missingEvidence,
      durationMs: Date.now() - started,
    };
  }

  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) {
    return {
      ok: false,
      status: 'unsupported',
      mode: req.mode,
      error: 'eda-core-cli binary not found',
      scopeLimitations,
      missingEvidence,
      durationMs: Date.now() - started,
    };
  }

  const cap = await probeMnaSimCapability(bin);
  if (cap === 'unsupported') {
    return {
      ok: false,
      status: 'unsupported',
      mode: req.mode,
      error: 'current eda-core-cli binary does not yet support MNA_SIM frame (awaiting Track-1 release build)',
      scopeLimitations,
      missingEvidence,
      durationMs: Date.now() - started,
    };
  }
  if (cap === 'transient_error') {
    return {
      ok: false,
      status: 'error',
      mode: req.mode,
      error: 'eda-core-cli capability probe timed out or failed transiently (will retry on next call)',
      scopeLimitations,
      missingEvidence,
      durationMs: Date.now() - started,
    };
  }

  try {
    const frame = await getSharedWorker(bin).sendFrame(serialized.lines.join('\n'), opts.timeoutMs ?? 10_000);
    return parseMnaSimResponseFrame(req.mode, frame, {
      expectedProbeCount: serialized.probeCount,
      callerMissingEvidence: missingEvidence,
      scopeLimitations,
      durationMs: Date.now() - started,
    });
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      mode: req.mode,
      error: err instanceof Error ? err.message : String(err),
      scopeLimitations,
      missingEvidence,
      durationMs: Date.now() - started,
    };
  }
}

// ---------------------------------------------------------------------------
// Pure Safe-Rust Deterministic SI/PI Geometry Audits (`SIPI_AUDIT ... END`)
// ---------------------------------------------------------------------------

export type SiPiAuditVerdict = 'Pass' | 'Fail' | 'Unknown' | 'Na' | 'Waived';

export type SiPiAuditRequest =
  | {
      mode: 'DECOUPLE_LOOP';
      ruleId: string;
      icRef: string;
      capRef: string;
      maxLoopAreaMm2: number;
      hasReferencePlaneGeometry: boolean;
      hasContinuousReturnCopper: boolean;
      loopVertices: Array<{ xNm: number; yNm: number; zNm: number }>;
    }
  | {
      mode: 'DIFF_PAIR';
      ruleId: string;
      pairName: string;
      maxSkewMm: number;
      minEdgeGapMm: number;
      maxEdgeGapMm: number;
      minParallelRatio: number;
      cosAngleMin?: number;
      maxUncoupledSpanMm?: number | null;
      posViaHeightNm?: number;
      negViaHeightNm?: number;
      posSegments: Array<{ a: PointNm; b: PointNm; layer: number; widthNm: number; refPlaneId: number }>;
      negSegments: Array<{ a: PointNm; b: PointNm; layer: number; widthNm: number; refPlaneId: number }>;
      posVias?: Array<{ center: PointNm; layers: number[]; heightNm: number }>;
      negVias?: Array<{ center: PointNm; layers: number[]; heightNm: number }>;
    }
  | {
      mode: 'CRYSTAL_GUARD';
      ruleId: string;
      crystalRef: string;
      sensitiveLayer: number;
      keepoutClearanceMm: number;
      requireClosedGuardRing?: boolean;
      guardRingConnectedToGnd?: boolean;
      maxGuardViaSpacingMm?: number;
      sensitivePoints: PointNm[];
      foreignSegments: Array<{ id: string; net: string; layer: number; a: PointNm; b: PointNm; widthNm: number }>;
      guardRingPoly?: PointNm[];
      guardViaPoints?: PointNm[];
    }
  | {
      mode: 'MISSING_COMP';
      ruleId: string;
      slots: Array<{
        slotId: string;
        railNet: string;
        returnNet: string;
        anchorPt: PointNm;
        minValue: number;
        maxValue: number;
        maxDistanceMm: number;
      }>;
      installed: Array<{
        refDes: string;
        netA: string;
        netB: string;
        center: PointNm;
        value: number | null;
        dnp?: boolean;
        shareCapacity?: number;
      }>;
    }
  | {
      mode: 'REF_RETURN';
      ruleId: string;
      minVoidClearanceMm: number;
      minPlaneEdgeMm: number;
      maxReturnViaDistMm: number;
      maxViaStubMm?: number | null;
      refPlaneBounds?: BoundsNm | null;
      refPlaneVoids?: BoundsNm[];
      signalTraces: Array<{ id: string; layer: number; a: PointNm; b: PointNm; widthNm: number }>;
      transitions?: Array<{ id: string; center: PointNm; fromLayer: number; toLayer: number; viaStubMm?: number | null }>;
      gndReturnVias?: PointNm[] | null;
    }
  | {
      mode: 'THERMAL_PAD';
      ruleId: string;
      epadBounds: BoundsNm;
      minInPadVias: number;
      minDensityPerMm2: number;
      maxCoverageRadiusMm: number;
      requireSolidConnection: boolean;
      vias: Array<{ id: string; center: PointNm; drillNm: number; solidConnected?: boolean | null }>;
    };

export interface SiPiAuditResponse {
  ok: boolean;
  mode: SiPiAuditRequest['mode'];
  status: SiPiAuditVerdict;
  ruleId: string;
  observedLo: number | null;
  observedHi: number | null;
  limit: number | null;
  unit: string;
  witness: string;
  entityIds: string[];
  missing: string[];
  metrics: Record<string, string>;
  durationMs: number;
  error?: string;
}

function serializeSiPiAuditRequest(req: SiPiAuditRequest): string {
  const lines: string[] = [];
  const f = (v: number) => (Number.isFinite(v) ? String(v) : '0');
  const i = (v: number) => String(Math.round(Number.isFinite(v) ? v : 0));
  switch (req.mode) {
    case 'DECOUPLE_LOOP':
      lines.push(
        `SIPI_AUDIT DECOUPLE_LOOP\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.icRef)}\t${sanitizeTabField(req.capRef)}\t${f(req.maxLoopAreaMm2)}\t${req.hasReferencePlaneGeometry ? 1 : 0}\t${req.hasContinuousReturnCopper ? 1 : 0}`,
      );
      for (const pt of req.loopVertices) {
        lines.push(`PT3\t${i(pt.xNm)}\t${i(pt.yNm)}\t${i(pt.zNm)}`);
      }
      break;
    case 'DIFF_PAIR':
      lines.push(
        `SIPI_AUDIT DIFF_PAIR\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.pairName)}\t${f(req.maxSkewMm)}\t${f(req.minEdgeGapMm)}\t${f(req.maxEdgeGapMm)}\t${f(req.minParallelRatio)}\t${f(req.cosAngleMin ?? 0.95)}\t${req.maxUncoupledSpanMm != null ? f(req.maxUncoupledSpanMm) : '-1'}\t${i(req.posViaHeightNm ?? 0)}\t${i(req.negViaHeightNm ?? 0)}`,
      );
      for (const s of req.posSegments) {
        lines.push(`POS_SEG\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.layer)}\t${i(s.widthNm)}\t${i(s.refPlaneId)}`);
      }
      for (const s of req.negSegments) {
        lines.push(`NEG_SEG\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.layer)}\t${i(s.widthNm)}\t${i(s.refPlaneId)}`);
      }
      for (const v of req.posVias ?? []) {
        lines.push(`POS_VIA\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${v.layers.map(i).join(',')}\t${i(v.heightNm)}`);
      }
      for (const v of req.negVias ?? []) {
        lines.push(`NEG_VIA\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${v.layers.map(i).join(',')}\t${i(v.heightNm)}`);
      }
      break;
    case 'CRYSTAL_GUARD':
      lines.push(
        `SIPI_AUDIT CRYSTAL_GUARD\t${sanitizeTabField(req.ruleId)}\t${sanitizeTabField(req.crystalRef)}\t${i(req.sensitiveLayer)}\t${f(req.keepoutClearanceMm)}\t${req.requireClosedGuardRing ? 1 : 0}\t${req.guardRingConnectedToGnd ? 1 : 0}\t${f(req.maxGuardViaSpacingMm ?? 2.0)}`,
      );
      for (const pt of req.sensitivePoints) {
        lines.push(`SENS_PT\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      for (const s of req.foreignSegments) {
        lines.push(`FOREIGN_SEG\t${sanitizeTabField(s.id)}\t${sanitizeTabField(s.net)}\t${i(s.layer)}\t${i(s.a.xNm)}\t${i(s.a.yNm)}\t${i(s.b.xNm)}\t${i(s.b.yNm)}\t${i(s.widthNm)}`);
      }
      for (const pt of req.guardRingPoly ?? []) {
        lines.push(`RING_PT\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      for (const pt of req.guardViaPoints ?? []) {
        lines.push(`GUARD_VIA\t${i(pt.xNm)}\t${i(pt.yNm)}`);
      }
      break;
    case 'MISSING_COMP':
      lines.push(`SIPI_AUDIT MISSING_COMP\t${sanitizeTabField(req.ruleId)}`);
      for (const sl of req.slots) {
        lines.push(
          `SLOT\t${sanitizeTabField(sl.slotId)}\t${sanitizeTabField(sl.railNet)}\t${sanitizeTabField(sl.returnNet)}\t${i(sl.anchorPt.xNm)}\t${i(sl.anchorPt.yNm)}\t${f(sl.minValue)}\t${f(sl.maxValue)}\t${f(sl.maxDistanceMm)}`,
        );
      }
      for (const p of req.installed) {
        lines.push(
          `PASSIVE\t${sanitizeTabField(p.refDes)}\t${sanitizeTabField(p.netA)}\t${sanitizeTabField(p.netB)}\t${i(p.center.xNm)}\t${i(p.center.yNm)}\t${p.value != null && Number.isFinite(p.value) ? String(p.value) : 'NaN'}\t${p.dnp ? 1 : 0}\t${Math.max(1, Math.round(p.shareCapacity ?? 1))}`,
        );
      }
      break;
    case 'REF_RETURN':
      lines.push(
        `SIPI_AUDIT REF_RETURN\t${sanitizeTabField(req.ruleId)}\t${f(req.minVoidClearanceMm)}\t${f(req.minPlaneEdgeMm)}\t${f(req.maxReturnViaDistMm)}\t${req.maxViaStubMm != null ? f(req.maxViaStubMm) : '-1'}`,
      );
      if (req.refPlaneBounds) {
        const b = req.refPlaneBounds;
        lines.push(`PLANE\t${i(b.minXNm)}\t${i(b.minYNm)}\t${i(b.maxXNm)}\t${i(b.maxYNm)}`);
      }
      for (const v of req.refPlaneVoids ?? []) {
        lines.push(`VOID\t${i(v.minXNm)}\t${i(v.minYNm)}\t${i(v.maxXNm)}\t${i(v.maxYNm)}`);
      }
      for (const t of req.signalTraces) {
        lines.push(`TRACE\t${sanitizeTabField(t.id)}\t${i(t.layer)}\t${i(t.a.xNm)}\t${i(t.a.yNm)}\t${i(t.b.xNm)}\t${i(t.b.yNm)}\t${i(t.widthNm)}`);
      }
      for (const tr of req.transitions ?? []) {
        lines.push(`TRANS\t${sanitizeTabField(tr.id)}\t${i(tr.center.xNm)}\t${i(tr.center.yNm)}\t${i(tr.fromLayer)}\t${i(tr.toLayer)}\t${tr.viaStubMm != null && Number.isFinite(tr.viaStubMm) ? f(tr.viaStubMm) : 'NaN'}`);
      }
      if (req.gndReturnVias !== undefined && req.gndReturnVias !== null) {
        lines.push('GND_VIA_LIST_KNOWN');
        for (const g of req.gndReturnVias) {
          lines.push(`GND_VIA\t${i(g.xNm)}\t${i(g.yNm)}`);
        }
      }
      break;
    case 'THERMAL_PAD':
      lines.push(
        `SIPI_AUDIT THERMAL_PAD\t${sanitizeTabField(req.ruleId)}\t${i(req.epadBounds.minXNm)}\t${i(req.epadBounds.minYNm)}\t${i(req.epadBounds.maxXNm)}\t${i(req.epadBounds.maxYNm)}\t${Math.max(0, Math.round(req.minInPadVias))}\t${f(req.minDensityPerMm2)}\t${f(req.maxCoverageRadiusMm)}\t${req.requireSolidConnection ? 1 : 0}`,
      );
      for (const v of req.vias) {
        const sFlag = v.solidConnected === true ? '1' : v.solidConnected === false ? '0' : '-1';
        lines.push(`TVIA\t${sanitizeTabField(v.id)}\t${i(v.center.xNm)}\t${i(v.center.yNm)}\t${i(v.drillNm)}\t${sFlag}`);
      }
      break;
  }
  lines.push('END');
  return lines.join('\n');
}

export async function runSiPiAuditWithRustWorker(
  req: SiPiAuditRequest,
  opts: { binPath?: string; timeoutMs?: number } = {},
): Promise<SiPiAuditResponse> {
  const started = Date.now();
  const makeErr = (msg: string): SiPiAuditResponse => ({
    ok: false,
    mode: req.mode,
    status: 'Unknown',
    ruleId: req.ruleId,
    observedLo: null,
    observedHi: null,
    limit: null,
    unit: '',
    witness: msg,
    entityIds: [],
    missing: ['rust_sipi_audit_worker'],
    metrics: {},
    durationMs: Date.now() - started,
    error: msg,
  });
  const bin = findEdaCoreBinary(opts.binPath);
  if (!bin) return makeErr('eda-core-cli binary not found');
  try {
    const payload = serializeSiPiAuditRequest(req);
    const frame = await getSharedWorker(bin).sendFrame(payload, opts.timeoutMs ?? 8000);
    if (!frame.length) return makeErr('empty SIPI_AUDIT response');
    const hdr = frame[0];
    if (hdr.startsWith('ERR ')) return makeErr(hdr.slice(4));
    const cols = hdr.split('\t');
    if (cols[0] !== 'OK_SIPI_AUDIT' || cols.length < 8) {
      return makeErr(`unexpected SIPI_AUDIT header: ${hdr}`);
    }
    const parseOptNum = (s: string): number | null => {
      if (!s || s === 'NaN') return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    };
    const status = (['Pass', 'Fail', 'Unknown', 'Na', 'Waived'].includes(cols[2]) ? cols[2] : 'Unknown') as SiPiAuditVerdict;
    let witness = '';
    const entityIds: string[] = [];
    const missing: string[] = [];
    const metrics: Record<string, string> = {};
    for (let idx = 1; idx < frame.length; idx++) {
      const line = frame[idx];
      const parts = line.split('\t');
      if (parts[0] === 'WITNESS' && parts.length >= 2) witness = parts.slice(1).join('\t');
      else if (parts[0] === 'ENTITY' && parts.length >= 2) entityIds.push(parts.slice(1).join('\t'));
      else if (parts[0] === 'MISSING' && parts.length >= 2) missing.push(parts.slice(1).join('\t'));
      else if (parts[0] === 'METRIC' && parts.length >= 3) metrics[parts[1]] = parts.slice(2).join('\t');
    }
    return {
      ok: true,
      mode: req.mode,
      status,
      ruleId: cols[3],
      observedLo: parseOptNum(cols[4]),
      observedHi: parseOptNum(cols[5]),
      limit: parseOptNum(cols[6]),
      unit: cols[7] ?? '',
      witness,
      entityIds,
      missing,
      metrics,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return makeErr(err instanceof Error ? err.message : String(err));
  }
}
