import type { BoundsNm } from '../padBounds.js';
import type { PointNm } from '../peripheralTypes.js';
import { sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, getSharedWorker } from './worker.js';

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
