import { spawn } from 'node:child_process';
import { parseStrictNonNegInt, sanitizeTabField } from './wireCodec.js';
import { findEdaCoreBinary, getBinaryFingerprint, getSharedWorker } from './worker.js';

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
