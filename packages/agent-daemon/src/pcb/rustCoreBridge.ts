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

interface PendingFrameRequest {
  resolve: (lines: string[]) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class PersistentEdaCoreWorker {
  readonly binPath: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private currentFrame: string[] = [];
  private queue: Array<{ payload: string; timeoutMs: number; resolve: (lines: string[]) => void; reject: (err: Error) => void }> = [];
  private active: PendingFrameRequest | null = null;

  constructor(binPath: string) {
    this.binPath = binPath;
  }

  isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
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

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.isAlive() && this.proc) return this.proc;
    this.buffer = '';
    this.currentFrame = [];
    const child = spawn(this.binPath, ['--serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.on('error', (err) => this.handleCrash(err));
    child.on('close', (code) => {
      if (this.proc === child) {
        this.proc = null;
        this.handleCrash(new Error(`eda-core-cli worker exited (${code ?? 'signal'})`));
      }
    });
    this.proc = child;
    this.setRefState(false);
    return child;
  }

  private handleCrash(err: Error) {
    this.proc = null;
    if (this.active) {
      const a = this.active;
      this.active = null;
      clearTimeout(a.timer);
      a.reject(err);
    }
    this.pump();
  }

  private onStdout(chunk: string) {
    this.buffer += chunk;
    let nl = this.buffer.indexOf('\n');
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line === 'END') {
        const frame = this.currentFrame;
        this.currentFrame = [];
        if (this.active) {
          const a = this.active;
          this.active = null;
          clearTimeout(a.timer);
          if (!this.queue.length) this.setRefState(false);
          a.resolve(frame);
          this.pump();
        }
      } else if (line.length > 0) {
        this.currentFrame.push(line);
      }
      nl = this.buffer.indexOf('\n');
    }
  }

  private pump() {
    if (this.active || !this.queue.length) return;
    const next = this.queue.shift()!;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = this.ensureStarted();
    } catch (err) {
      next.reject(err instanceof Error ? err : new Error(String(err)));
      this.pump();
      return;
    }
    const timer = setTimeout(() => {
      const timedOut = this.active;
      this.active = null;
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      this.proc = null;
      timedOut?.reject(new Error(`eda-core worker request timed out (${next.timeoutMs} ms)`));
      this.pump();
    }, next.timeoutMs);
    timer.unref?.();

    this.setRefState(true);
    this.active = { resolve: next.resolve, reject: next.reject, timer };
    child.stdin.write(next.payload.endsWith('\n') ? next.payload : next.payload + '\n');
  }

  sendFrame(payload: string, timeoutMs = 15_000): Promise<string[]> {
    return new Promise<string[]>((resolve, reject) => {
      this.queue.push({ payload, timeoutMs, resolve, reject });
      this.pump();
    });
  }

  shutdown() {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      try {
        proc.stdin.write('QUIT\n');
        proc.stdin.end();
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
      this.active.reject(new Error('eda-core worker shut down'));
      this.active = null;
    }
    while (this.queue.length) {
      this.queue.shift()!.reject(new Error('eda-core worker shut down'));
    }
  }
}

let sharedWorker: PersistentEdaCoreWorker | null = null;
let exitHookRegistered = false;

function getSharedWorker(binPath: string): PersistentEdaCoreWorker {
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once('exit', () => {
      try {
        sharedWorker?.shutdown();
      } catch {
        /* ignore */
      }
    });
  }
  if (sharedWorker && sharedWorker.binPath === binPath) return sharedWorker;
  sharedWorker?.shutdown();
  sharedWorker = new PersistentEdaCoreWorker(binPath);
  return sharedWorker;
}

export function shutdownRustWorker(): void {
  sharedWorker?.shutdown();
  sharedWorker = null;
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

export interface Route3DWorkerResult {
  tracks: Route3DTrackOutput[];
  vias: Route3DViaOutput[];
  unresolved: Route3DUnresolvedOutput[];
  memoryBytes: number;
  iterationsUsed: number;
  durationMs: number;
  coarseMap?: CoarseVoxelMapOutput;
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
    lines.push(
      `CONN3D\t${sanitizeTabField(c.id)}\t${sanitizeTabField(c.net)}\t${c.fromLayer}\t${c.toLayer}\t` +
        `${c.fromPt.xNm}\t${c.fromPt.yNm}\t${c.toPt.xNm}\t${c.toPt.yNm}\t` +
        `${c.fromBounds.minXNm}\t${c.fromBounds.minYNm}\t${c.fromBounds.maxXNm}\t${c.fromBounds.maxYNm}\t` +
        `${c.toBounds.minXNm}\t${c.toBounds.minYNm}\t${c.toBounds.maxXNm}\t${c.toBounds.maxYNm}\t${c.priority}`,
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

function parseRoute3DFrame(lines: readonly string[], durationMs: number): Route3DWorkerResult {
  if (!lines.length) throw new Error('Empty ROUTE3D frame from eda-core');
  const header = lines[0];
  if (header.startsWith('ERR ')) throw new Error(header.slice(4));
  if (!header.startsWith('OK_ROUTE3D ')) {
    throw new Error(`Unexpected ROUTE3D header: ${header}`);
  }
  const parts = header.slice('OK_ROUTE3D '.length).trim().split(/\s+/).map(Number);
  if (parts.length < 5 || parts.some((n) => !Number.isSafeInteger(n))) {
    throw new Error(`Malformed OK_ROUTE3D header: ${header}`);
  }
  const [, , , memoryBytes, iterationsUsed] = parts;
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
    }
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
  return {
    tracks,
    vias,
    unresolved,
    memoryBytes,
    iterationsUsed,
    durationMs,
    ...(coarseMap ? { coarseMap } : {}),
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

export async function solvePeripheralsWithRust(
  problem: PlacementProblem,
  opts: RustSolveOptions = {},
): Promise<{ engine: 'rust' | 'ts'; moves: Translation[]; durationMs: number }> {
  const { engine, solutions, durationMs } = await solvePeripheralsBatchWithRust([problem], opts);
  return { engine, moves: solutions[0] ?? [], durationMs };
}
